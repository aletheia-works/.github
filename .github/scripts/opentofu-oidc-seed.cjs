'use strict';

const repository = 'aletheia-works/.github';
const workflow = repository + '/.github/workflows/opentofu-seed.yml@refs/heads/main';
const validRun = /^[1-9][0-9]*$/;
const targets = {
  'github-org': { directory: 'infra/github-org', pointer: 'LATEST_APPLY_RUN_ID', artifact: 'terraform-state' },
  dotgithub: { directory: 'infra/dotgithub', pointer: 'LATEST_APPLY_RUN_ID_DOTGITHUB', artifact: 'terraform-state-dotgithub' },
};

async function current({ github, context }) {
  const { data } = await github.rest.git.getRef({ ...context.repo, ref: 'heads/main' });
  if (data.object?.sha !== context.sha) throw new Error('Main changed; start a fresh Seed run.');
}

async function validate({ github, context, core, env }) {
  if (context.repo.owner + '/' + context.repo.repo !== repository ||
      context.ref !== 'refs/heads/main' || context.eventName !== 'workflow_dispatch' ||
      env.GITHUB_WORKFLOW_REF !== workflow || env.GITHUB_RUN_ATTEMPT !== '1') {
    throw new Error('Seed requires a fresh manual run on trusted main.');
  }
  if (!Object.hasOwn(targets, env.MODULE) || !['verify', 'import'].includes(env.OPERATION) || env.EXPECTED_SOURCE_RUN || env.EXPECTED_STATE_SHA256) throw new Error('Invalid Seed target or operation.');
  if (env.OPERATION === 'verify') {
    if (env.IMPORT_ADDRESS || env.IMPORT_ID || env.EXPECTED_RECOVERY_SOURCE) throw new Error('Verification does not accept import or recovery inputs.');
  } else if (!/^[A-Za-z_][^\r\n]*$/.test(env.IMPORT_ADDRESS ?? '') || !env.IMPORT_ID || /^-|[\r\n]/.test(env.IMPORT_ID)) {
    throw new Error('Import needs an explicit resource address and ID.');
  }
  await current({ github, context });
  for (const [key, value] of Object.entries(targets[env.MODULE])) core.setOutput(key, value);
}

async function owner({ github, context }) {
  const username = context.actor;
  if (!username) throw new Error('Seed actor missing.');
  const { data } = await github.rest.orgs.getMembershipForUser({ org: 'aletheia-works', username });
  if (data.state !== 'active' || data.role !== 'admin' || data.user?.login?.toLowerCase() !== username.toLowerCase()) {
    throw new Error('Seed requires an active organization Owner.');
  }
}

function assertPointer(pointer) {
  if (!Object.values(targets).some(target => target.pointer === pointer)) throw new Error('Unexpected state pointer.');
}

async function read({ github, context, env }) {
  assertPointer(env.POINTER);
  const params = { ...context.repo, name: env.POINTER };
  try {
    await github.rest.actions.getRepoVariable({ ...params, name: params.name + '_PENDING_APPLY' });
    throw new Error('Unresolved Apply; reconcile state and marker before Seed.');
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  await github.rest.actions.listRepoVariables({ ...context.repo, per_page: 1 });
  let value = '';
  try {
    const { data } = await github.rest.actions.getRepoVariable(params);
    if (data.name !== env.POINTER || typeof data.value !== 'string' || !data.value) throw new Error('Invalid state pointer.');
    value = data.value;
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  return value;
}

async function resolve({ github, context, core, env }) {
  const value = await read({ github, context, env });
  const expected = env.EXPECTED_RECOVERY_SOURCE || '';
  const queued = env.POINTER === targets['github-org'].pointer ? env.QUEUED_ORG_ID : env.QUEUED_DOT_ID;
  if (!value && queued) throw new Error('Recorded pointer is missing; verify before starting from empty state.');
  if (expected && value !== expected) throw new Error('Lost-state recovery pointer changed.');
  if (value === String(context.runId) || (value && !validRun.test(value) && !expected)) throw new Error('Invalid or reused state pointer.');
  if (env.OPERATION === 'verify' && !validRun.test(value)) throw new Error('Verification requires existing recorded state.');
  core.setOutput('run_id', value);
  core.info('PASS: recorded state and pending marker checked');
}

async function artifact({ github, context, core, env }) {
  if (!Object.values(targets).some(t => t.artifact === env.ARTIFACT)) throw new Error('Unexpected artifact name.');
  const own = await github.rest.actions.listWorkflowRunArtifacts({ ...context.repo, run_id: context.runId, name: env.ARTIFACT });
  if (own.data.total_count !== 0) throw new Error('State artifact already exists; start a fresh run.');
  if (env.EXPECTED_RECOVERY_SOURCE) {
    // Apply and Backup now share the same caller. The old backup callers
    // were drained and their federation policies revoked before retirement.
    const workflow_id = (env.ARTIFACT === 'terraform-state' ? 'org' : 'dotgithub') + '-terraform-apply.yml';
    const { data: workflowInfo } = await github.rest.actions.getWorkflow({ ...context.repo, workflow_id });
    if (workflowInfo.state !== 'disabled_manually') throw new Error('Disable the module Apply and backup before lost-state recovery.');
    for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) {
      const { data } = await github.rest.actions.listWorkflowRuns({ ...context.repo, workflow_id, status, per_page: 1 });
      if (data.total_count !== 0) throw new Error('Drain module state writers before lost-state recovery.');
    }
  }
  if (!validRun.test(env.RUN_ID ?? '')) {
    if (env.RUN_ID && env.EXPECTED_RECOVERY_SOURCE !== env.RUN_ID) throw new Error('Unconfirmed invalid state pointer.');
    core.setOutput('download', 'false');
    return;
  }
  const { data } = await github.rest.actions.listWorkflowRunArtifacts({ ...context.repo, run_id: env.RUN_ID, name: env.ARTIFACT });
  const artifacts = data.artifacts.filter(a => a.name === env.ARTIFACT && !a.expired);
  if (artifacts.length === 1) {
    if (env.EXPECTED_RECOVERY_SOURCE) throw new Error('Recorded artifact still exists; refusing empty-state recovery.');
    core.setOutput('download', 'true');
    return;
  }
  if (artifacts.length !== 0 || env.EXPECTED_RECOVERY_SOURCE !== env.RUN_ID) throw new Error('Recorded artifact unavailable; confirm recovery before retrying.');
  // Only a successful API read showing absence/expiry is evidence.
  core.setOutput('download', 'false');
}

async function unchanged({ github, context, env }) {
  if (await read({ github, context, env }) !== env.SOURCE_RUN_ID) throw new Error('Recorded state changed; refusing publication.');
}

async function publish({ github, context, core, env }) {
  if (env.OPERATION !== 'import') throw new Error('Verification cannot publish state.');
  await unchanged({ github, context, env });
  const variable = { ...context.repo, name: env.POINTER, value: String(context.runId) };
  if (env.SOURCE_RUN_ID) await github.rest.actions.updateRepoVariable(variable);
  else await github.rest.actions.createRepoVariable(variable);
  const { data } = await github.rest.actions.getRepoVariable({ ...context.repo, name: env.POINTER });
  if (data.value !== variable.value) throw new Error('Seed pointer publication could not be verified.');
  core.info('PASS: encrypted imported state pointer published');
}

module.exports = { current, validate, owner, resolve, artifact, unchanged, publish };
