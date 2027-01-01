'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { target, validate, inspectSourceArtifact, drained, requireEmptyDestination, publish } = require('../.github/scripts/opentofu-state-migration.cjs');
const { readMigrationPointer } = require('../.github/scripts/opentofu-oidc-variables.cjs');

function fixture() {
  const context = { repo: { owner: 'aletheia-works', repo: '.github' }, ref: 'refs/heads/main', eventName: 'workflow_dispatch', runId: 99 };
  const env = { SOURCE_REPOSITORY: 'vivarium', OPERATION: 'verify-source', SOURCE_RUN_ID: '42', GITHUB_WORKFLOW_REF: 'aletheia-works/.github/.github/workflows/opentofu-seed.yml@refs/heads/main', GITHUB_RUN_ATTEMPT: '1' };
  const output = {}, writes = [];
  const core = { setOutput(k, v) { output[k] = v; }, info() {} };
  let pointer = '', pending = false, active = true, waiting = false, failed = false;
  const missing = () => Object.assign(new Error('missing'), { status: 404 });
  const github = { rest: { actions: {
    getWorkflowRun: async () => ({ data: { conclusion: failed ? 'failure' : 'success', head_branch: 'main', path: '.github/workflows/terraform-state-backup.yml' } }),
    listWorkflowRunArtifacts: async () => ({ data: { total_count: 1, artifacts: [{ id: 7, name: 'terraform-state', expired: false }] } }),
    getWorkflow: async () => ({ data: { state: active ? 'active' : 'disabled_manually' } }),
    listWorkflowRuns: async () => ({ data: { total_count: waiting ? 1 : 0 } }),
    listRepoVariables: async () => ({ data: { variables: [] } }),
    getRepoVariable: async ({ name }) => {
      if (name.endsWith('_PENDING_APPLY')) { if (pending) return { data: { value: '1' } }; throw missing(); }
      if (!pointer) throw missing();
      return { data: { value: pointer } };
    },
    createRepoVariable: async ({ name, value }) => { writes.push({ name, value }); pointer = value; },
  } } };
  return { args: { github, context, core, env }, env, output, writes,
    active: v => { active = v; }, waiting: v => { waiting = v; }, failed: v => { failed = v; }, pending: v => { pending = v; } };
}

test('migration only accepts a known source and fresh trusted main; adopt requires proof', () => {
  const f = fixture(); validate(f.args);
  assert.deepEqual(target('vivarium'), { directory: 'infra/repositories/vivarium', artifact: 'terraform-state-vivarium', pointer: 'LATEST_APPLY_RUN_ID_VIVARIUM', source: { owner: 'aletheia-works', repo: 'vivarium' } });
  assert.throws(() => target('../other'), /Unknown/);
  assert.throws(() => validate({ ...f.args, env: { ...f.env, GITHUB_RUN_ATTEMPT: '2' } }), /fresh/);
  f.env.OPERATION = 'adopt-source';
  assert.throws(() => validate(f.args), /exact verified/);
  Object.assign(f.env, { EXPECTED_SOURCE_RUN: '42', EXPECTED_STATE_SHA256: 'a'.repeat(64) });
  assert.throws(() => validate({ ...f.args, operationsReady: false }), /Central state operations must be deployed/);
  validate({ ...f.args, operationsReady: true });
  assert.throws(() => validate({ ...f.args, operationsReady: true, env: { ...f.env, IMPORT_ADDRESS: 'unexpected' } }), /does not accept/);
});

test('only a successful main state artifact is selectable; adoption requires disabled drained writers', async () => {
  const f = fixture(); await inspectSourceArtifact(f.args); assert.equal(f.output.artifact_id, '7');
  f.failed(true); await assert.rejects(inspectSourceArtifact(f.args), /successful main/);
  await drained(f.args);
  f.env.OPERATION = 'adopt-source';
  await assert.rejects(drained(f.args), /Disable/);
  f.active(false); f.waiting(true); await assert.rejects(drained(f.args), /Drain/);
  f.waiting(false); await drained(f.args);
});

test('verify cannot publish and adoption creates only an empty matching destination', async () => {
  const f = fixture(); await assert.rejects(publish(f.args), /Verification/);
  f.env.OPERATION = 'adopt-source';
  f.pending(true); await assert.rejects(requireEmptyDestination(f.args), /already exists/);
  f.pending(false); await publish(f.args);
  assert.deepEqual(f.writes, [{ name: 'LATEST_APPLY_RUN_ID_VIVARIUM', value: '99' }]);
  await assert.rejects(publish(f.args), /already exists/);
});

test('source pointer is read-only and must remain current with no pending Apply marker', async () => {
  let marker = false, value = '42';
  const calls = [], env = { SOURCE_REPOSITORY: 'vivarium', VARIABLES_TOKEN: 'fixture' };
  const core = { setOutput(k, v) { assert.equal(k, 'run_id'); assert.equal(v, '42'); }, info() {} };
  const fetch = async (url, opts) => {
    calls.push([url, opts.method]);
    assert.ok(url.startsWith('https://api.github.com/repos/aletheia-works/vivarium/actions/variables'));
    assert.equal(opts.method, 'GET');
    if (url.endsWith('_PENDING_APPLY')) return { status: marker ? 200 : 404, json: async () => ({}) };
    return { status: 200, json: async () => ({ name: 'LATEST_APPLY_RUN_ID', value }) };
  };
  await readMigrationPointer({ core, env, fetch });
  assert.equal(calls.length, 4);
  marker = true; await assert.rejects(readMigrationPointer({ core, env, fetch }), /Unresolved/);
  marker = false; value = '43'; env.EXPECTED_RUN_ID = '42';
  await assert.rejects(readMigrationPointer({ core, env, fetch, requireExpected: true }), /changed/);
  await assert.rejects(readMigrationPointer({ core, env: { ...env, SOURCE_REPOSITORY: 'other' }, fetch }), /Unexpected/);
});

test('migration compares all current configuration files and exact effective caller inputs', async (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { verifySource } = require('../.github/scripts/opentofu-state-migration.cjs');
  const checkout = path.resolve(__dirname, '..');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'migration-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const relative = 'infra/repositories/vivarium';
  const directory = path.join(root, relative);
  fs.mkdirSync(directory, { recursive: true });
  const tracked = require('node:child_process').execFileSync('git', ['ls-files', relative], { cwd: checkout, encoding: 'utf8' }).trim().split(/\r?\n/);
  for (const file of tracked) fs.copyFileSync(path.join(checkout, file), path.join(root, file));
  const config = fs.readdirSync(directory).filter(name => name.endsWith('.tf') || name === '.terraform.lock.hcl');
  const caller = { 'terraform-plan.yml': 'd0a8dc1fd8b47bacf5566951cf72738a90f73496',
    'terraform-apply.yml': '6c6d47a75d455891dbeff95a216d955c6fa4186b',
    'terraform-state-backup.yml': 'aa45f86cbb69d49bd109ab3c6278f131d2f601f3' };
  let mismatch = false, callerMismatch = false, extra = false;
  const github = { rest: {
    git: { getRef: async () => ({ data: { object: { sha: 'a'.repeat(40) } } }) },
    repos: { getContent: async ({ path: p, ref }) => {
      assert.equal(ref, 'a'.repeat(40));
      if (p === 'infra/github') return { data: [...config, ...(extra ? ['unexpected.tofu'] : [])].map(name => ({ name, type: 'file', sha: name })) };
      const name = p.split('/').at(-1);
      if (p.startsWith('.github/workflows/')) return { data: { sha: callerMismatch ? 'wrong' : caller[name] } };
      return { data: { sha: name, encoding: 'base64', content: mismatch ? Buffer.from('different').toString('base64') : fs.readFileSync(path.join(directory, name)).toString('base64') } };
    } }
  }};
  const args = { github, root, core: { info() {} }, env: { SOURCE_REPOSITORY: 'vivarium' } };
  await verifySource(args);
  mismatch = true; await assert.rejects(verifySource(args), /contents differ/);
  mismatch = false; callerMismatch = true; await assert.rejects(verifySource(args), /workflow or effective inputs changed/);
  callerMismatch = false; extra = true; await assert.rejects(verifySource(args), /file sets differ/);
});

test('initial central Apply requires byte-identical adopted state, not just a no-change Plan', (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { requireAdoptedBytes } = require('../.github/scripts/opentofu-state-migration.cjs');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'adopted-bytes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'migration-source');
  const dest = path.join(root, 'infra/repositories/vivarium');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(source, 'terraform.tfstate'), 'encrypted fixture A');
  fs.writeFileSync(path.join(dest, 'terraform.tfstate'), 'encrypted fixture A');
  const outputs = {};
  const args = { root, runnerTemp: root, env: { SOURCE_REPOSITORY: 'vivarium' }, core: { info() {}, setOutput(k, v) { outputs[k] = v; } } };
  requireAdoptedBytes(args);
  fs.writeFileSync(path.join(source, 'terraform.tfstate'), 'encrypted fixture B');
  assert.throws(() => requireAdoptedBytes(args), /Initial-only Apply refused.*use backup-central.*reconcile/);
  assert.equal(outputs.bytes_mismatch, 'true');
  delete outputs.bytes_mismatch;
  fs.unlinkSync(path.join(source, 'terraform.tfstate'));
  assert.throws(() => requireAdoptedBytes(args), /ENOENT/);
  assert.equal(outputs.bytes_mismatch, undefined);
});
