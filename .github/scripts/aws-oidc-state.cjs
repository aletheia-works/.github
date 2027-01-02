'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { mintAwsStateToken, revokeVariablesToken } = require('./opentofu-oidc-variables.cjs');
const schedules = { formicarium: '30 3 * * 1', vivarium: '45 3 * * 1' };
const pointer = 'LATEST_AWS_APPLY_RUN_ID';
const artifact = 'terraform-state-aws';
const validRun = /^[1-9][0-9]*$/;

function validate({ context, env }) {
  const repo = context.repo.repo;
  const mode = env.AWS_STATE_OPERATION;
  if (context.repo.owner !== 'aletheia-works' || !Object.hasOwn(schedules, repo) ||
      context.ref !== 'refs/heads/main' || env.GITHUB_RUN_ATTEMPT !== '1' ||
      env.GITHUB_WORKFLOW_REF !== 'aletheia-works/' + repo + '/.github/workflows/aws-terraform-apply.yml@refs/heads/main' ||
      !validRun.test(String(context.runId)) || !['read', 'publish', 'backup'].includes(mode)) {
    throw new Error('AWS state requires the exact fresh trusted main caller');
  }
  const operation = context.payload?.inputs?.operation;
  const applyEvent = context.eventName === 'push' ||
    context.eventName === 'workflow_dispatch' && ['apply', 'verify-apply'].includes(operation);
  const backupEvent = context.eventName === 'schedule' && context.payload?.schedule === schedules[repo] ||
    context.eventName === 'workflow_dispatch' && operation === 'backup';
  if (mode === 'backup' ? !backupEvent : !applyEvent) throw new Error('Unexpected AWS state operation or event');
  if (mode === 'publish') {
    if (!validRun.test(env.EXPECTED_RUN_ID ?? '') || env.EXPECTED_RUN_ID === String(context.runId)) {
      throw new Error('Publication requires the previous recorded run ID');
    }
  } else if (env.EXPECTED_RUN_ID) throw new Error('Unexpected state source input');
  return repo;
}

// The installed token must never be exported to another step. Mask and
// capture even a token rejected by the existing scope verifier, then revoke.
async function withToken({ core, context, env, fetch }, access, work) {
  validate({ context, env });
  let token;
  const localCore = {
    getIDToken: audience => core.getIDToken(audience),
    setSecret: value => core.setSecret(value),
    setOutput: (key, value) => {
      if (key !== 'token') throw new Error('Unexpected token output');
      token = value;
    },
    info: text => core.info(text),
  };
  try {
    const scoped = await mintAwsStateToken({ core: localCore, context, env, fetch, access });
    return await work(scoped);
  } finally {
    if (token) await revokeVariablesToken({ core, token, fetch });
  }
}

async function variable({ context, fetch }, token, method = 'GET', value) {
  const url = 'https://api.github.com/repos/aletheia-works/' + context.repo.repo + '/actions/variables/' + pointer;
  const response = await fetch(url, {
    method, redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10',
      ...(method === 'PATCH' ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(method === 'PATCH' ? { body: JSON.stringify({ name: pointer, value }) } : {}),
  }).catch(() => { throw new Error('AWS state pointer API transport failure'); });
  if (response.status !== (method === 'PATCH' ? 204 : 200)) throw new Error('AWS state pointer API HTTP ' + response.status);
  if (method === 'PATCH') return;
  const data = await response.json();
  if (data?.name !== pointer || typeof data.value !== 'string' || !validRun.test(data.value)) throw new Error('Missing or invalid AWS state pointer');
  return data.value;
}

async function verifyArtifact({ github, context }, runId) {
  if (!validRun.test(runId)) throw new Error('Invalid AWS artifact run ID');
  const { data } = await github.rest.actions.listWorkflowRunArtifacts({
    ...context.repo, run_id: runId, name: artifact, per_page: 100,
  });
  if (data.total_count !== 1 || data.artifacts?.length !== 1 ||
      data.artifacts[0].name !== artifact || data.artifacts[0].expired !== false) {
    throw new Error('Recorded AWS encrypted state artifact is missing or ambiguous');
  }
}

async function read(args) {
  const { context, core, env } = args;
  validate(args);
  if (!['read', 'backup'].includes(env.AWS_STATE_OPERATION)) throw new Error('Unexpected AWS read mode');
  const source = await withToken(args, 'read', token => variable(args, token));
  if (source === String(context.runId)) throw new Error('State already recorded for this run; start a fresh run');
  await verifyArtifact(args, source);
  core.setOutput('run-id', source);
  core.info('PASS: current AWS state pointer and artifact verified');
}

function verifyEnvelope(file) {
  // Never print or decrypt the recorded state. Accept only the encrypted
  // OpenTofu envelope, with no plaintext state keys.
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error('Missing or malformed AWS encrypted state'); }
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      typeof data.encryption_version !== 'string' || !data.encryption_version ||
      typeof data.encrypted_data !== 'string' || !data.encrypted_data ||
      !data.meta || typeof data.meta !== 'object' || Array.isArray(data.meta) ||
      ['version', 'resources', 'outputs'].some(key => Object.hasOwn(data, key))) {
    throw new Error('Expected encrypted OpenTofu state; refusing to upload');
  }
}

function statePath(args) {
  validate(args);
  const { context, env, core } = args;
  const file = env.AWS_STATE_OPERATION === 'backup'
    ? path.join(env.RUNNER_TEMP, 'aws-state-backup-' + context.runId, 'terraform.tfstate')
    : path.join(env.GITHUB_WORKSPACE, 'infra', 'aws', 'terraform.tfstate');
  verifyEnvelope(file);
  core.setOutput('file', file);
}

async function publish(args) {
  const { core, context, env } = args;
  validate(args);
  if (!['backup', 'publish'].includes(env.AWS_STATE_OPERATION)) throw new Error('Unexpected AWS publish mode');
  const source = env.AWS_STATE_OPERATION === 'backup' ? env.BACKUP_SOURCE : env.EXPECTED_RUN_ID;
  if (!validRun.test(source ?? '') || source === String(context.runId)) throw new Error('Missing previous AWS state run ID');
  await verifyArtifact(args, String(context.runId));
  await withToken(args, 'write', async token => {
    if (await variable(args, token) !== source) throw new Error('AWS state pointer changed; refusing publication');
    await variable(args, token, 'PATCH', String(context.runId));
    if (await variable(args, token) !== String(context.runId)) throw new Error('AWS state pointer readback mismatch');
    core.setOutput('published', 'true');
    core.info('PASS: AWS state pointer published and verified');
  });
}

module.exports = { validate, read, statePath, publish, verifyEnvelope };
