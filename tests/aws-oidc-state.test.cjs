'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validate, read, publish, verifyEnvelope, statePath } = require('../.github/scripts/aws-oidc-state.cjs');

const oidc = 'synthetic-oidc';
const token = 'synthetic-app-token';
const endpoint = 'https://api.github.com';
const install = endpoint + '/orgs/aletheia-works/installation?client_id=fixture';
const mint = endpoint + '/app/installations/42/access_tokens?client_id=fixture';
const revoke = endpoint + '/installation/token';
const repos = endpoint + '/installation/repositories?per_page=100';

function fixture(repo = 'formicarium', mode = 'read', overrides = {}) {
  const context = { repo: { owner: 'aletheia-works', repo }, ref: 'refs/heads/main', runId: 300, eventName: 'workflow_dispatch', payload: { inputs: { operation: mode === 'backup' ? 'backup' : 'verify-apply' } } };
  const env = { AWS_STATE_OPERATION: mode, GITHUB_WORKFLOW_REF: 'aletheia-works/' + repo + '/.github/workflows/aws-terraform-apply.yml@refs/heads/main',
    CLIENT_ID: 'fixture', GITHUB_RUN_ATTEMPT: '1', EXPECTED_RUN_ID: mode === 'publish' ? '200' : '', BACKUP_SOURCE: '200' };
  const calls = [], outputs = {}, logs = [], masked = [];
  const f = { context, env, calls, outputs, logs, masked, live: '200', artifact: true, ...overrides };
  let issuedAccess;
  const variable = endpoint + '/repos/aletheia-works/' + repo + '/actions/variables/LATEST_AWS_APPLY_RUN_ID';
  const access = mode === 'read' ? 'read' : mode === 'publish' ? 'write' : null;
  const fetch = async (url, { method, body, headers }) => {
    const data = body ? JSON.parse(body) : undefined;
    calls.push({ url, method, data });
    assert.equal(headers.Authorization, 'Bearer ' + ([install, mint].includes(url) ? oidc : token));
    const res = (status, value) => ({ status, json: async () => value });
    if (url === install) return res(200, { id: 42, account: { login: 'aletheia-works' } });
    if (url === mint) {
      issuedAccess = data.permissions.actions_variables;
      assert.deepEqual(data, { repositories: [repo], permissions: { actions_variables: issuedAccess } });
      assert.ok(!access || access === issuedAccess);
      return res(201, { token, permissions: f.broadScope ? { actions_variables: issuedAccess, contents: 'write' } : { actions_variables: issuedAccess, metadata: 'read' } });
    }
    if (url === repos) return res(200, { total_count: f.broadRepo ? 2 : 1, repositories: [{ full_name: 'aletheia-works/' + repo }] });
    if (url === variable && method === 'GET') return f.live ? res(200, { name: 'LATEST_AWS_APPLY_RUN_ID', value: f.live }) : res(404);
    if (url === variable && method === 'PATCH') {
      assert.equal(issuedAccess, 'write');
      assert.deepEqual(data, { name: 'LATEST_AWS_APPLY_RUN_ID', value: '300' });
      f.live = f.noUpdate ? f.live : data.value;
      return res(204);
    }
    if (url === revoke) return res(204);
    throw new Error('unexpected synthetic endpoint');
  };
  const github = { rest: { actions: { listWorkflowRunArtifacts: async ({ owner, repo: actual, run_id, name }) => {
    assert.equal(owner, 'aletheia-works'); assert.equal(actual, repo);
    assert.equal(name, 'terraform-state-aws');
    calls.push({ method: 'ARTIFACT', run_id });
    return { data: { total_count: f.artifact ? 1 : 0, artifacts: f.artifact ? [{ name, expired: !!f.expired }] : [] } };
  } } } };
  const core = { getIDToken: async aud => { assert.equal(aud, 'https://github.com/login/oauth'); return oidc; },
    setSecret: v => masked.push(v), setOutput: (key, value) => { outputs[key] = value; }, info: m => logs.push(m) };
  f.args = { context, env, github, core, fetch };
  return f;
}

test('only exact fresh AWS caller and correct operation are accepted', () => {
  for (const repo of ['formicarium', 'vivarium']) {
    const f = fixture(repo);
    assert.equal(validate(f.args), repo);
    for (const [change, message] of [
      [{ ref: 'refs/heads/feature' }, /exact fresh/],
      [{ repo: { owner: 'fork', repo } }, /exact fresh/],
      [{ eventName: 'pull_request_target' }, /operation or event/],
      [{ eventName: 'schedule' }, /operation or event/],
      [{ payload: { inputs: { operation: 'backup' } } }, /operation or event/],
    ]) assert.throws(() => validate({ ...f.args, context: { ...f.context, ...change } }), message);
    for (const change of [{ GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_WORKFLOW_REF: 'wrong' }, { AWS_STATE_OPERATION: 'probe' }]) {
      assert.throws(() => validate({ ...f.args, env: { ...f.env, ...change } }), /exact fresh/);
    }
    const b = fixture(repo, 'backup');
    b.context.eventName = 'schedule';
    b.context.payload = { schedule: repo === 'formicarium' ? '30 3 * * 1' : '45 3 * * 1' };
    assert.equal(validate(b.args), repo);
    b.context.payload.schedule = '0 3 * * 1';
    assert.throws(() => validate(b.args), /operation or event/);
  }
});

test('reads live pointer after queueing and revokes read-only token without exporting it', async () => {
  const f = fixture();
  f.live = '201'; // runner snapshot was 200, but earlier writer published 201.
  await read(f.args);
  assert.equal(f.outputs['run-id'], '201');
  assert.deepEqual(f.calls.filter(c => c.method === 'ARTIFACT').map(c => c.run_id), ['201']);
  assert.ok(f.calls.some(c => c.url === revoke));
  assert.ok(!Object.hasOwn(f.outputs, 'token'));
  assert.ok(f.logs.every(m => !m.includes(token) && !m.includes(oidc)));
  assert.ok(f.masked.includes(token) && f.masked.includes(oidc));
});
for (const [name, overrides, reason] of [
  ['missing pointer', { live: '' }, /HTTP 404/],
  ['bad pointer', { live: 'not-a-run' }, /invalid AWS state pointer/],
  ['same run', { live: '300' }, /already recorded/],
  ['missing artifact', { artifact: false }, /missing or ambiguous/],
  ['expired artifact', { expired: true }, /missing or ambiguous/],
  ['broader permissions', { broadScope: true }, /refusing to write/],
  ['broader repo', { broadRepo: true }, /repository scope/],
]) test(name + ' fails closed and revokes', async () => {
  const f = fixture('formicarium', 'read', overrides);
  await assert.rejects(read(f.args), reason);
  assert.ok(f.calls.some(c => c.url === revoke));
  assert.ok(!f.calls.some(c => c.method === 'PATCH'));
  assert.ok(!Object.hasOwn(f.outputs, 'run-id'));
});

test('publishes only after current artifact exists and the original pointer still matches; readback and revoke', async () => {
  for (const mode of ['publish', 'backup']) {
    const f = fixture('vivarium', mode);
    await publish(f.args);
    assert.equal(f.live, '300');
    assert.equal(f.outputs.published, 'true');
    assert.equal(f.calls[0].method, 'ARTIFACT');
    assert.equal(f.calls.at(-1).url, revoke);
    assert.ok(!Object.hasOwn(f.outputs, 'token'));
  }
});
for (const [name, overrides, reason] of [
  ['missing upload', { artifact: false }, /missing or ambiguous/],
  ['stale source', { live: '201' }, /pointer changed/],
  ['readback mismatch', { noUpdate: true }, /readback mismatch/],
  ['overbroad token', { broadScope: true }, /refusing to write/],
]) test(name + ' cannot report publication', async () => {
  const f = fixture('vivarium', 'publish', overrides);
  await assert.rejects(publish(f.args), reason);
  assert.ok(!f.outputs.published);
  if (overrides.artifact === false || overrides.live || overrides.broadScope) assert.ok(!f.calls.some(c => c.method === 'PATCH'));
  if (overrides.artifact !== false) assert.equal(f.calls.at(-1).url, revoke);
});

test('only encrypted envelopes are accepted, and state paths are fixed by the operation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aws-state-test-'));
  try {
    const source = path.join(dir, 'infra', 'aws', 'terraform.tfstate');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    for (const body of [{ version: 4, resources: [] }, { encryption_version: 'v0', encrypted_data: 'x', meta: {}, outputs: {} }, { encryption_version: 'v0', encrypted_data: '', meta: {} }]) {
      fs.writeFileSync(source, JSON.stringify(body));
      assert.throws(() => verifyEnvelope(source), /encrypted OpenTofu state/);
    }
    const encrypted = { encryption_version: 'v0', encrypted_data: 'fixture-data', meta: {} };
    fs.writeFileSync(source, JSON.stringify(encrypted));
    const f = fixture('formicarium', 'publish');
    f.env.GITHUB_WORKSPACE = dir;
    statePath(f.args);
    assert.equal(f.outputs.file, source);
    const b = fixture('formicarium', 'backup');
    b.env.RUNNER_TEMP = dir;
    const backup = path.join(dir, 'aws-state-backup-300', 'terraform.tfstate');
    fs.mkdirSync(path.dirname(backup));
    fs.writeFileSync(backup, JSON.stringify(encrypted));
    statePath(b.args);
    assert.equal(b.outputs.file, backup);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
