#!/usr/bin/env bash
set -euo pipefail
# Real built-in provider only; no GitHub credentials, API or live state.
root="$(cd "$(dirname "$0")/.." && pwd)"
script="$root/.github/scripts/opentofu-oidc-seed.sh"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/infra/dotgithub" "$tmp/runner/seed-source" "$tmp/fixture"
export PATH="$tmp/bin:$PATH"
export MODULE=dotgithub MODULE_DIR=infra/dotgithub HAS_STATE=false
export IMPORT_ADDRESS=terraform_data.fixture IMPORT_ID=synthetic-id
export GH_TOKEN=synthetic-token RUNNER_TEMP="$tmp/runner" CHECKPOINT_DISABLE=1
TF_STATE_PASSPHRASE="$(printf 'a%.0s' {1..64})"
export TF_STATE_PASSPHRASE
cat > "$tmp/bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ "$*" == "api --method GET installation/repositories --paginate --jq .repositories[].full_name" ]] || exit 99
echo aletheia-works/.github
if [[ "${BROAD_SCOPE:-false}" == true ]]; then echo aletheia-works/other; fi
EOF
chmod +x "$tmp/bin/gh"
cd "$tmp"
cat > infra/dotgithub/main.tf <<'EOF'
variable "github_owner" {
  type = string
}
resource "terraform_data" "fixture" {
  input = var.github_owner
}
resource "terraform_data" "second" {
  input = var.github_owner
}
EOF
expect_fail() {
  local reason="$1"; shift
  if "$@" > "$tmp/rejected.log" 2>&1; then
    echo 'FAIL: unexpectedly accepted invalid Seed fixture'
    exit 1
  fi
  grep -Fq "$reason" "$tmp/rejected.log"
  [[ ! -e "$RUNNER_TEMP/seed-result" ]]
}
expect_fail 'Unexpected provider token scope' env BROAD_SCOPE=true bash "$script"
expect_fail 'Invalid state passphrase' env TF_STATE_PASSPHRASE=nonhex-nonhex-nonhex-nonhex bash "$script"
expect_fail 'Expected encrypted recorded state' env HAS_STATE=true bash "$script"
printf '{"version":4,"resources":[]}\n' > "$RUNNER_TEMP/seed-source/terraform.tfstate"
expect_fail 'Expected encrypted recorded state' env HAS_STATE=true bash "$script"
bash "$script"
jq -e '.encryption_version and .encrypted_data and (has("resources") | not)' "$RUNNER_TEMP/seed-result/terraform.tfstate" >/dev/null
mv "$RUNNER_TEMP/seed-result/terraform.tfstate" "$RUNNER_TEMP/seed-source/terraform.tfstate"
rmdir "$RUNNER_TEMP/seed-result"
HAS_STATE=true IMPORT_ADDRESS=terraform_data.second IMPORT_ID=synthetic-second bash "$script"
jq -e '.encryption_version and .encrypted_data and (has("resources") | not)' "$RUNNER_TEMP/seed-result/terraform.tfstate" >/dev/null
# Inspect only the synthetic fixture to prove the prior resource survived.
cp "$RUNNER_TEMP/seed-result/terraform.tfstate" infra/dotgithub/terraform.tfstate
fixture_encryption="$(cat <<EOF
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
cd infra/dotgithub
TF_ENCRYPTION="$fixture_encryption" tofu init -input=false -no-color >/dev/null
TF_ENCRYPTION="$fixture_encryption" tofu state list > "$tmp/list"
grep -Fxq terraform_data.fixture "$tmp/list"
grep -Fxq terraform_data.second "$tmp/list"
echo 'PASS: real synthetic empty-state and incremental imports; unsafe cases refused'
