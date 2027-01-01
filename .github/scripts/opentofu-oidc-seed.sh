#!/usr/bin/env bash
set -euo pipefail
# Only an approved, fresh main Seed job may call this script. Import reads
# remote resources and writes an isolated state; it never runs Apply.
export TF_IN_AUTOMATION=true TF_LOG=OFF
fail() { printf '::error::%s (raw response withheld).\n' "$1"; exit 1; }
case "${MODULE:-}" in
  github-org)
    dir=infra/github-org
    repos="$(printf '%s\n' aletheia-works/{.github,coi-serviceworker,formicarium,paludarium,vivarium} | sort)"
    ;;
  dotgithub) dir=infra/dotgithub; repos=aletheia-works/.github ;;
  *) fail 'Unknown Seed module' ;;
esac
[[ "${MODULE_DIR:-}" == "$dir" && -n "${GH_TOKEN:-}" ]] || fail 'Unexpected module or token'
[[ "${TF_STATE_PASSPHRASE:-}" =~ ^[0-9a-f]{64}$ ]] || fail 'Invalid state passphrase'
[[ "${IMPORT_ADDRESS:-}" =~ ^[A-Za-z_] && -n "${IMPORT_ID:-}" && "$IMPORT_ID" != -* ]] || fail 'Missing import address or ID'
[[ "${HAS_STATE:-}" == true || "${HAS_STATE:-}" == false ]] || fail 'Missing state decision'
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
if ! gh api --method GET installation/repositories --paginate --jq '.repositories[].full_name' > "$tmp/repos" 2>/dev/null; then
  fail 'Could not verify provider scope'
fi
[[ "$(sort "$tmp/repos")" == "$repos" ]] || fail 'Unexpected provider token scope'
encrypted() {
  [[ -f "$1" && ! -L "$1" ]] && jq -es 'length == 1 and (.[0] | type == "object" and
    (.encryption_version | type == "string" and length > 0) and
    (.encrypted_data | type == "string" and length > 0) and
    (.meta | type == "object") and
    ((has("version") or has("resources") or has("outputs")) | not))' "$1" >/dev/null 2>&1
}
mkdir "$tmp/module"
cp -R "$dir/." "$tmp/module/"
[[ ! -e "$tmp/module/terraform.tfstate" ]] || fail 'Unexpected checked-in state'
if [[ "$HAS_STATE" == true ]]; then
  encrypted "$RUNNER_TEMP/seed-source/terraform.tfstate" || fail 'Expected encrypted recorded state'
  cp "$RUNNER_TEMP/seed-source/terraform.tfstate" "$tmp/module/terraform.tfstate"
fi
export GITHUB_TOKEN="$GH_TOKEN" REST_API_BEARER="$GH_TOKEN"
TF_ENCRYPTION="$(cat <<EOF
key_provider "pbkdf2" "state" {
  passphrase = "$TF_STATE_PASSPHRASE"
}
method "aes_gcm" "state" {
  keys = key_provider.pbkdf2.state
}
state {
  method = method.aes_gcm.state
}
EOF
)"
export TF_ENCRYPTION
unset TF_STATE_PASSPHRASE
cd "$tmp/module"
tofu init -input=false -lockfile=readonly -no-color > "$tmp/init.log" 2>&1 || fail 'OpenTofu initialization failed'
tofu import -input=false -no-color -var=github_owner=aletheia-works "$IMPORT_ADDRESS" "$IMPORT_ID" > "$tmp/import.log" 2>&1 || fail 'OpenTofu import failed'
encrypted terraform.tfstate || fail 'Expected encrypted imported state'
mkdir "$RUNNER_TEMP/seed-result"
cp terraform.tfstate "$RUNNER_TEMP/seed-result/terraform.tfstate"
echo 'PASS: isolated import produced encrypted state'
