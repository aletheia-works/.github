'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const sources = {
  "paludarium": {
    "terraform-plan.yml": "4ca7eda1072e47847877c40f3aa661fcf92e6a0e",
    "terraform-apply.yml": "0a378ed57a0a42dd5794005ba0b5644e99be2b04",
    "terraform-state-backup.yml": "9a655ee9fdbcb37063221b068693fd4f145bfb90"
  },
  "formicarium": {
    "terraform-plan.yml": "61eccc5a0b8d31da4a9742512c136ce65970f109",
    "terraform-apply.yml": "5f3c0b108b013f17321d749e058be6c4e3a21585",
    "terraform-state-backup.yml": "722d6c1be97deb8aba921b3dba5bb3307c4bb5dc"
  },
  "vivarium": {
    "terraform-plan.yml": "d0a8dc1fd8b47bacf5566951cf72738a90f73496",
    "terraform-apply.yml": "6c6d47a75d455891dbeff95a216d955c6fa4186b",
    "terraform-state-backup.yml": "aa45f86cbb69d49bd109ab3c6278f131d2f601f3"
  },
  "coi-serviceworker": {
    "terraform-plan.yml": "43e6dd0f603554c55bc75cc7a14aa92031d32c44",
    "terraform-apply.yml": "9b6f6851aacf178bb84aa16c6a299fd45e025efc",
    "terraform-state-backup.yml": "a08c9a26eb163b5f5dc6f69ca788273fe5b5369a"
  }
};
const repoName = 'aletheia-works/.github';
const validRun = /^[1-9][0-9]*$/;
const validSha = /^[0-9a-f]{64}$/;

function target(repository) {
  if (!Object.hasOwn(sources, repository)) throw new Error('Unknown migration source.');
  return {
    directory: 'infra/repositories/' + repository,
    pointer: 'LATEST_APPLY_RUN_ID_' + repository.toUpperCase().replaceAll('-', '_'),
    artifact: 'terraform-state-' + repository,
    source: { owner: 'aletheia-works', repo: repository },
  };
}

function validate({ context, core, env, operationsReady = fs.existsSync('.github/workflows/opentofu-operations.yml') }) {
  if (context.repo.owner + '/' + context.repo.repo !== repoName ||
      context.ref !== 'refs/heads/main' || context.eventName !== 'workflow_dispatch' ||
      env.GITHUB_WORKFLOW_REF !== repoName + '/.github/workflows/opentofu-seed.yml@refs/heads/main' ||
      env.GITHUB_RUN_ATTEMPT !== '1') throw new Error('Migration must be a fresh trusted main dispatch.');
  if (!['verify-source', 'adopt-source'].includes(env.OPERATION)) throw new Error('Unknown migration operation.');
  if (env.IMPORT_ADDRESS || env.IMPORT_ID || env.EXPECTED_RECOVERY_SOURCE) throw new Error('Migration does not accept import or recovery parameters.');
  if (env.OPERATION === 'adopt-source') {
    if (!validRun.test(env.EXPECTED_SOURCE_RUN ?? '') || !validSha.test(env.EXPECTED_STATE_SHA256 ?? '')) {
      throw new Error('Adoption requires the exact verified source run and state hash.');
    }
    if (!operationsReady) {
      throw new Error('Central state operations must be deployed before adoption.');
    }
  } else if (env.EXPECTED_SOURCE_RUN || env.EXPECTED_STATE_SHA256) {
    throw new Error('Verification does not accept adoption inputs.');
  }
  const t = target(env.SOURCE_REPOSITORY);
  for (const key of ['directory', 'pointer', 'artifact']) core.setOutput(key, t[key]);
}

const isConfig = name => /\.(?:tf|tofu)(?:\.json)?$|^\.terraform\.lock\.hcl$|\.tfvars(?:\.json)?$/.test(name);
const canonical = bytes => bytes.toString('utf8').replace(/\r\n/g, '\n').trimEnd();

async function verifySource({ github, core, env, root = process.cwd() }) {
  const t = target(env.SOURCE_REPOSITORY);
  const { data: reference } = await github.rest.git.getRef({ ...t.source, ref: 'heads/main' });
  const ref = reference.object?.sha;
  if (!/^[0-9a-f]{40}$/.test(ref ?? '')) throw new Error('Invalid source main reference.');
  const { data: listing } = await github.rest.repos.getContent({ ...t.source, path: 'infra/github', ref });
  if (!Array.isArray(listing)) throw new Error('Source configuration directory unavailable.');
  const sourceFiles = listing.filter(f => isConfig(f.name));
  if (sourceFiles.some(f => f.type !== 'file' || !/^[A-Za-z0-9_.-]+$/.test(f.name))) throw new Error('Unexpected source configuration entry.');
  const directory = path.join(root, t.directory);
  const files = fs.readdirSync(directory, { withFileTypes: true }).filter(f => isConfig(f.name));
  if (files.some(f => !f.isFile())) throw new Error('Unexpected central configuration entry.');
  const extra = env.SOURCE_REPOSITORY === 'vivarium' ? ['repository.auto.tfvars'] : [];
  const expected = [...sourceFiles.map(f => f.name), ...extra].sort();
  if (JSON.stringify(files.map(f => f.name).sort()) !== JSON.stringify(expected)) throw new Error('Source and central configuration file sets differ.');
  for (const f of sourceFiles) {
    const { data } = await github.rest.repos.getContent({ ...t.source, path: 'infra/github/' + f.name, ref });
    if (data.sha !== f.sha || data.encoding !== 'base64') throw new Error('Source configuration content cannot be verified.');
    if (canonical(Buffer.from(data.content, 'base64')) !== canonical(fs.readFileSync(path.join(directory, f.name)))) {
      throw new Error('Source and central configuration contents differ; update the reviewed migration copy.');
    }
  }
  if (extra.length && canonical(fs.readFileSync(path.join(directory, extra[0]))) !== 'create_phase_milestones = true') throw new Error('Vivarium effective input differs.');
  for (const [name, sha] of Object.entries(sources[env.SOURCE_REPOSITORY])) {
    const { data } = await github.rest.repos.getContent({ ...t.source, path: '.github/workflows/' + name, ref });
    if (data.sha !== sha) throw new Error('Source workflow or effective inputs changed; review the migration copy.');
  }
  core.info('PASS: current source configuration and caller inputs match migration copy');
}

async function inspectSourceArtifact({ github, core, env }) {
  const t = target(env.SOURCE_REPOSITORY);
  if (!validRun.test(env.SOURCE_RUN_ID ?? '')) throw new Error('Invalid source run.');
  const { data: run } = await github.rest.actions.getWorkflowRun({ ...t.source, run_id: env.SOURCE_RUN_ID });
  if (run.conclusion !== 'success' || run.head_branch !== 'main' ||
      !['.github/workflows/terraform-apply.yml', '.github/workflows/terraform-state-backup.yml'].includes(run.path)) {
    throw new Error('Source pointer does not identify a successful main state writer.');
  }
  const { data } = await github.rest.actions.listWorkflowRunArtifacts({ ...t.source, run_id: env.SOURCE_RUN_ID, name: 'terraform-state' });
  const matches = data.artifacts.filter(a => a.name === 'terraform-state' && !a.expired);
  if (matches.length !== 1 || data.total_count !== 1) throw new Error('Expected one valid source state artifact.');
  core.setOutput('artifact_id', String(matches[0].id));
  core.info('PASS: exact successful source state artifact verified');
}

async function drained({ github, env }) {
  if (env.OPERATION !== 'adopt-source') return;
  const t = target(env.SOURCE_REPOSITORY);
  for (const workflow_id of ['terraform-apply.yml', 'terraform-state-backup.yml']) {
    const { data: workflow } = await github.rest.actions.getWorkflow({ ...t.source, workflow_id });
    if (workflow.state !== 'disabled_manually') throw new Error('Disable source state writers before adoption.');
    for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) {
      const { data } = await github.rest.actions.listWorkflowRuns({ ...t.source, workflow_id, status, per_page: 1 });
      if (data.total_count !== 0) throw new Error('Drain source state writers before adoption.');
    }
  }
}

function fingerprint({ core, env, runnerTemp = process.env.RUNNER_TEMP }) {
  const state = path.join(runnerTemp, 'migration-source', 'terraform.tfstate');
  const files = fs.readdirSync(path.dirname(state), { withFileTypes: true });
  if (files.length !== 1 || files[0].name !== 'terraform.tfstate' || !files[0].isFile()) throw new Error('Unexpected source artifact contents.');
  const bytes = fs.readFileSync(state);
  const data = JSON.parse(bytes);
  if (!data.encryption_version || !data.encrypted_data || !data.meta ||
      ['version', 'resources', 'outputs'].some(k => Object.hasOwn(data, k))) throw new Error('Expected encrypted-only recorded state.');
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (env.OPERATION === 'adopt-source' && hash !== env.EXPECTED_STATE_SHA256) throw new Error('Source state hash changed.');
  core.setOutput('sha256', hash);
  core.info('Encrypted source state SHA-256: ' + hash);
}

function requireAdoptedBytes({core, env, root = process.cwd(), runnerTemp = process.env.RUNNER_TEMP}) {
  const t = target(env.SOURCE_REPOSITORY);
  const source = path.join(runnerTemp, 'migration-source', 'terraform.tfstate');
  const adopted = path.join(root, t.directory, 'terraform.tfstate');
  for (const file of [source, adopted]) {
    if (!fs.lstatSync(file).isFile()) throw new Error('Expected recorded encrypted state file.');
  }
  if (!fs.readFileSync(source).equals(fs.readFileSync(adopted))) {
    core.setOutput('bytes_mismatch', 'true');
    throw new Error('Initial-only Apply refused: source and central encrypted state bytes differ. If initial publication is already verified, use backup-central instead of repeating Apply. Otherwise inspect both states and reconcile before the initial Apply. No mutation started.');
  }
  core.info('PASS: source and adopted encrypted state bytes match');
}

async function requireEmptyDestination({ github, context, env }) {
  const t = target(env.SOURCE_REPOSITORY);
  await github.rest.actions.listRepoVariables({ ...context.repo, per_page: 1 });
  for (const name of [t.pointer, t.pointer + '_PENDING_APPLY']) {
    try {
      await github.rest.actions.getRepoVariable({ ...context.repo, name });
      throw new Error('Destination state pointer or pending marker already exists; refusing adoption.');
    } catch (e) { if (e.status !== 404) throw e; }
  }
}

async function publish({ github, context, core, env }) {
  if (env.OPERATION !== 'adopt-source') throw new Error('Verification cannot publish a migration state.');
  await requireEmptyDestination({ github, context, env });
  const t = target(env.SOURCE_REPOSITORY);
  // Create rather than update; concurrent or prior adoption must fail closed.
  await github.rest.actions.createRepoVariable({ ...context.repo, name: t.pointer, value: String(context.runId) });
  const { data } = await github.rest.actions.getRepoVariable({ ...context.repo, name: t.pointer });
  if (data.value !== String(context.runId)) throw new Error('Destination pointer readback failed; inspect before retrying.');
  core.info('PASS: migrated encrypted state pointer published');
}

module.exports = { target, validate, verifySource, inspectSourceArtifact, drained, fingerprint, requireAdoptedBytes, requireEmptyDestination, publish };
