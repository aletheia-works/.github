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
      async updateRepoVariable({ value }) { writes.push(value); f.pointer = value; },
      async createRepoVariable({ value }) { writes.push(value); f.pointer = value; },
      async listWorkflowRunArtifacts({ run_id, name }) { const found = String(run_id) === '12' && f.live ? [{ name, expired: false }] : []; return { data: { total_count: found.length, artifacts: found } }; },
      async getWorkflow() { return { data: { state: f.disabled ? 'disabled_manually' : 'active' } }; },
      async listWorkflowRuns() { return { data: { total_count: f.pending ? 1 : 0 } }; },
    },
  }};
  f.args = { github, context, core, env }; return f;
}

test('Seed validates exact fresh main entrypoint and verify mode', async () => {
  const f = fixture(); await validate(f.args); assert.equal(f.output.artifact, 'terraform-state');
  for (const change of [{ GITHUB_RUN_ATTEMPT: '2' }, { MODULE: 'other' }, { IMPORT_ADDRESS: 'github_team.x' }, { GITHUB_WORKFLOW_REF: 'other' }]) {
    await assert.rejects(validate({ ...f.args, env: { ...f.env, ...change } }));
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

test('Import publication checks live state and only advances the matching pointer', async () => {
  const f = fixture(); f.env.OPERATION = 'import';
  await publish(f.args); assert.deepEqual(f.writes, ['24']);
  await assert.rejects(publish(f.args), /changed/);
  const empty = fixture(); empty.pointer = ''; Object.assign(empty.env, { OPERATION: 'import', SOURCE_RUN_ID: '' });
  await publish(empty.args); assert.deepEqual(empty.writes, ['24']);
});
