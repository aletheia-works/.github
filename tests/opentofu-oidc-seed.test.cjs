'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { current, validate, owner, resolve, artifact, unchanged, publish } = require('../.github/scripts/opentofu-oidc-seed.cjs');

function fixture() {
  const sha = 'a'.repeat(40);
  const context = { repo: { owner: 'aletheia-works', repo: '.github' }, ref: 'refs/heads/main', eventName: 'workflow_dispatch', actor: 'Owner', runId: 24, sha };
  const env = { MODULE: 'github-org', OPERATION: 'verify', GITHUB_WORKFLOW_REF: 'aletheia-works/.github/.github/workflows/opentofu-seed.yml@refs/heads/main', GITHUB_RUN_ATTEMPT: '1',
    POINTER: 'LATEST_APPLY_RUN_ID', SOURCE_RUN_ID: '12', RUN_ID: '12', ARTIFACT: 'terraform-state' };
  const output = {}, writes = [];
  const core = { setOutput(k, v) { output[k] = v; }, info() {} };
  const missing = () => Object.assign(new Error('not found'), { status: 404 });
  const f = { context, env, output, writes, core, sha, tip: sha, pointer: '12', marker: false, live: true, disabled: true, pending: false, admin: true };
  const github = { rest: {
    git: { async getRef() { return { data: { object: { sha: f.tip } } }; } },
    orgs: { async getMembershipForUser() { return { data: { state: 'active', role: f.admin ? 'admin' : 'member', user: { login: 'Owner' } } }; } },
    actions: {
      async getRepoVariable({ name }) {
        if (name.endsWith('_PENDING_APPLY')) { if (f.marker) return { data: { name, value: '19' } }; throw missing(); }
        if (!f.pointer) throw missing();
        return { data: { name, value: f.pointer } };
      },
      async listRepoVariables() { return { data: {} }; },
      async updateRepoVariable({ value }) { writes.push(['update', value]); f.pointer = value; },
      async createRepoVariable({ value }) { writes.push(['create', value]); f.pointer = value; },
      async listWorkflowRunArtifacts({ run_id, name }) { const found = (String(run_id) === '12' && f.live || String(run_id) === '24' && f.ownArtifact) ? [{ name, expired: false }] : []; return { data: { total_count: found.length, artifacts: found } }; },
      async getWorkflow() { return { data: { state: f.disabled ? 'disabled_manually' : 'active' } }; },
      async listWorkflowRuns() { return { data: { total_count: f.pending ? 1 : 0 } }; },
    },
  }};
  f.args = { github, context, core, env }; return f;
}

test('Seed validates exact fresh main entrypoint and verify mode', async () => {
  const f = fixture(); await validate(f.args); assert.equal(f.output.artifact, 'terraform-state');
  for (const [change, reason] of [[{ GITHUB_RUN_ATTEMPT: '2' }, /fresh manual/], [{ MODULE: 'other' }, /Invalid Seed target/], [{ IMPORT_ADDRESS: 'github_team.x' }, /Verification does not accept/], [{ GITHUB_WORKFLOW_REF: 'other' }, /fresh manual/]]) {
    await assert.rejects(validate({ ...f.args, env: { ...f.env, ...change } }), reason);
  }
  for (const change of [{ repo: { owner: 'fork', repo: '.github' } }, { ref: 'refs/heads/other' }, { eventName: 'pull_request_target' }]) {
    await assert.rejects(validate({ ...f.args, context: { ...f.context, ...change } }), /fresh manual/);
  }
  const importEnv = { ...f.env, OPERATION: 'import', IMPORT_ADDRESS: 'github_team.x', IMPORT_ID: '123' };
  await validate({ ...f.args, env: importEnv });
  for (const change of [{ IMPORT_ADDRESS: '-var=x' }, { IMPORT_ID: '' }, { IMPORT_ID: '-flag' }]) {
    await assert.rejects(validate({ ...f.args, env: { ...importEnv, ...change } }), /explicit resource address/);
  }
  f.tip = 'b'.repeat(40); await assert.rejects(current(f.args), /Main changed/);
  f.admin = false; await assert.rejects(owner(f.args), /Owner/);
});

test('Seed refuses missing, stale and unresolved state; verify cannot publish', async () => {
  const f = fixture(); await resolve(f.args); assert.equal(f.output.run_id, '12');
  await artifact(f.args); assert.equal(f.output.download, 'true');
  await assert.rejects(publish(f.args), /Verification/); assert.deepEqual(f.writes, []);
  f.marker = true; await assert.rejects(resolve(f.args), /Unresolved/); f.marker = false;
  f.pointer = '13'; await assert.rejects(unchanged(f.args), /changed/);
  f.pointer = ''; await assert.rejects(resolve(f.args), /existing recorded state/);
  f.env.QUEUED_ORG_ID = '12'; await assert.rejects(resolve(f.args), /Recorded pointer is missing/);
  delete f.env.QUEUED_ORG_ID;
  f.pointer = '24'; await assert.rejects(resolve(f.args), /reused state pointer/);
  f.pointer = 'invalid'; await assert.rejects(resolve(f.args), /Invalid or reused/);
  f.ownArtifact = true; await assert.rejects(artifact(f.args), /already exists/);
});

test('Lost-state recovery requires exact pointer, absent artifact and disabled drained writers', async () => {
  const f = fixture(); Object.assign(f.env, { OPERATION: 'import', EXPECTED_RECOVERY_SOURCE: '12' });
  await resolve(f.args);
  await assert.rejects(artifact(f.args), /still exists/);
  f.live = false; f.disabled = false; await assert.rejects(artifact(f.args), /Disable/);
  f.disabled = true; f.pending = true; await assert.rejects(artifact(f.args), /Drain/);
  f.pending = false; await artifact(f.args); assert.equal(f.output.download, 'false');
  f.env.EXPECTED_RECOVERY_SOURCE = '13'; await assert.rejects(resolve(f.args), /changed/);
  f.env.EXPECTED_RECOVERY_SOURCE = ''; await assert.rejects(artifact(f.args), /unavailable/);
});

test('lost-state recovery checks only the correct combined caller and all active run statuses', async () => {
  for (const [artifactName, caller] of [['terraform-state', 'org-terraform-apply.yml'], ['terraform-state-dotgithub', 'dotgithub-terraform-apply.yml']]) {
    const f = fixture();
    Object.assign(f.env, { ARTIFACT: artifactName, EXPECTED_RECOVERY_SOURCE: '12', OPERATION: 'import' });
    f.live = false;
    const seen = [];
    f.args.github.rest.actions.getWorkflow = async ({ workflow_id }) => {
      assert.equal(workflow_id, caller);
      return { data: { state: 'disabled_manually' } };
    };
    f.args.github.rest.actions.listWorkflowRuns = async ({ workflow_id, status }) => {
      assert.equal(workflow_id, caller);
      seen.push(status);
      return { data: { total_count: 0 } };
    };
    await artifact(f.args);
    assert.deepEqual(seen, ['queued', 'in_progress', 'waiting', 'pending', 'requested']);
    assert.equal(f.output.download, 'false');
    f.args.github.rest.actions.getWorkflow = async () => { throw new Error('workflow unavailable'); };
    await assert.rejects(artifact(f.args), /workflow unavailable/);
  }
});

test('Import publication checks live state and only advances the matching pointer', async () => {
  const f = fixture(); f.env.OPERATION = 'import';
  await publish(f.args); assert.deepEqual(f.writes, [['update', '24']]);
  await assert.rejects(publish(f.args), /changed/);
  const empty = fixture(); empty.pointer = ''; Object.assign(empty.env, { OPERATION: 'import', SOURCE_RUN_ID: '' });
  await publish(empty.args); assert.deepEqual(empty.writes, [['create', '24']]);
});

test('read-only verify cannot enter the writer group or execute import publication', () => {
  const wf = require('node:fs').readFileSync(require('node:path').join(__dirname, '../.github/workflows/opentofu-seed.yml'), 'utf8').replace(/\r\n/g, '\n');
  const group = wf.slice(wf.indexOf('concurrency:'), wf.indexOf('jobs:'));
  assert.equal(group.replace(/\s+/g, ' ').trim(),
    "concurrency: group: >- ${{ github.repository == 'aletheia-works/.github' && github.ref == 'refs/heads/main' && github.run_attempt == 1 && " +
    "(inputs.operation == 'import' && inputs.import_address != '' && inputs.import_id != '' && inputs.expected_source_run == '' && inputs.expected_state_sha256 == '' && " +
    "(inputs.module == 'github-org' && 'terraform-state' || inputs.module == 'dotgithub' && 'terraform-state-dotgithub') || " +
    "inputs.operation == 'adopt-source' && inputs.import_address == '' && inputs.import_id == '' && inputs.expected_recovery_source == '' && inputs.expected_source_run != '' && inputs.expected_state_sha256 != '' && " +
    "contains(fromJSON('[\"paludarium\",\"formicarium\",\"vivarium\",\"coi-serviceworker\"]'), inputs.module) && format('terraform-state-{0}', inputs.module)) || " +
    "format('opentofu-seed-dispatch-{0}', github.run_id) }} cancel-in-progress: false");
  assert.match(wf, /ACCESS: \$\{\{ inputs\.operation == 'verify' && 'read' \|\| 'write' \}\}/);
  for (const step of ['Import existing resource', 'Upload encrypted imported state', 'Publish imported state pointer']) {
    const block = wf.slice(wf.indexOf('name: ' + step));
    assert.match(block.split('\n')[1], /if: inputs\.operation == 'import'/);
  }
  const recheck = wf.indexOf('name: Recheck active Owner before publication');
  const publish = wf.indexOf('name: Publish imported state pointer');
  assert.ok(recheck >= 0 && publish > recheck);
  assert.match(wf.slice(recheck, publish), /\.owner\(/);
  assert.match(wf, /access: process\.env\.ACCESS/);
});

test('GHQR uses only its weekly schedule or a fresh trusted manual dispatch with a read-only App token', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/opentofu-seed.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(fs.existsSync(path.join(__dirname, '../.github/workflows/ghqr-weekly.yml')), false);
  const probe = workflow.split('\n  ghqr:\n')[1];
  const routine = workflow.split('\n  routine:\n')[1].split('\n  ghqr:\n')[0];
  assert.match(workflow, /schedule:\n    #[^\n]*\n    - cron: '0 0 \* \* 1'\n    - cron: '15 3 \* \* 1'/);
  assert.match(routine, /github.event_name == 'schedule' && github.event.schedule == '15 3 \* \* 1'/);
  assert.doesNotMatch(routine, /'0 0 \* \* 1'|inputs.operation == 'ghqr'/);
  assert.match(probe, /github.event_name == 'schedule' && github.event.schedule == '0 0 \* \* 1' \|\|/);
  assert.doesNotMatch(probe, /'15 3 \* \* 1'|github.event_name == 'push'/);
  assert.match(probe, /concurrency:\n      group: ghqr-weekly\n      cancel-in-progress: false/);
  assert.ok(probe);
  for (const guard of ["github.repository == 'aletheia-works/.github'", "github.ref == 'refs/heads/main'", "github.event_name == 'workflow_dispatch'", 'github.run_attempt == 1', "inputs.operation == 'ghqr'", "inputs.module == 'github-org'", "inputs.import_address == ''", "inputs.import_id == ''", "inputs.expected_recovery_source == ''", "inputs.expected_source_run == ''", "inputs.expected_state_sha256 == ''"]) {
    assert.ok(probe.includes(guard), guard);
  }
  assert.match(probe, /permissions:\n      contents: read\n      id-token: write/);
  assert.doesNotMatch(probe, /permission-[\w-]+: write|TF_TOKEN_GITHUB|TF_STATE_PASSPHRASE|LATEST_APPLY_RUN_ID|private-key:/);
  assert.match(probe, /GITHUB_TOKEN: \$\{\{ steps\.scan_token\.outputs\.token \}\}/);
  assert.match(probe, /test -n "\$GITHUB_TOKEN"/);
  assert.match(probe, /name: ghqr-report/);
  for (const scope of ['secret-scanning-alerts', 'security-events', 'vulnerability-alerts']) {
    assert.ok(probe.includes('permission-' + scope + ': read'));
    assert.equal(workflow.split('permission-' + scope + ':').length, 2);
  }
  const statusCheck = probe.split('name: Check alert endpoint availability (status only)')[1].split('name: Run GHQR scan')[0];
  assert.match(statusCheck, /--output \/dev\/null --write-out '%\{http_code\}'/);
  assert.match(statusCheck, /for endpoint in dependabot code-scanning secret-scanning/);
  assert.match(statusCheck, /printf '%s alerts: HTTP %s\\n'/);
  assert.match(probe, /retention-days: 90/);
  assert.match(probe, /sha256='[a-f0-9]{64}'/);
  assert.match(probe, /version='v\.\d+\.\d+\.\d+'/);
  assert.match(probe, /sha256sum -c -/);
  assert.match(statusCheck, /if \[\[ "\$status" != 200 \]\]; then\n +unavailable=1/);
  assert.match(statusCheck, /if \[\[ "\$unavailable" != 0 \]\]; then[\s\S]*exit 1/);
});
