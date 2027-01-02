const { randomUUID } = require('node:crypto');
const base = 'https://api.github.com';
const variables = '/repos/aletheia-works/.github/actions/variables';

async function request(fetch, method, endpoint, bearer, statuses, body) {
  let response;
  try {
    response = await fetch(base + endpoint, {
      method, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: 'Bearer ' + bearer,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2026-03-10',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new Error('GitHub API request failed: ' + method + ' (transport)');
  }
  if (!statuses.includes(response.status)) {
    throw new Error('GitHub API request failed: ' + method + ' (HTTP ' + response.status + ')');
  }
  if ([204, 404].includes(response.status) || (method === 'POST' && endpoint === variables)) return { status: response.status };
  try {
    return { status: response.status, data: await response.json() };
  } catch {
    throw new Error('Unexpected GitHub API response');
  }
}

function identity(env, context) {
  const runId = String(context.runId);
  const attempt = env.GITHUB_RUN_ATTEMPT;
  if (!/^\d+$/.test(runId) || !/^\d+$/.test(attempt ?? '')) throw new Error('Missing probe identity');
  return 'OIDC_STATE_POINTER_PROBE_' + runId + '_' + attempt;
}

function probeValues(env, context) {
  const name = identity(env, context);
  if (env.PROBE_NAME !== name || !/^[0-9a-f-]{36}$/.test(env.PROBE_MARKER ?? '')) throw new Error('Unexpected probe identity');
  return { name, path: variables + '/' + name, created: 'probe-created:' + env.PROBE_MARKER, updated: 'probe-updated:' + env.PROBE_MARKER };
}

async function mintVariablesToken({ core, env, fetch, access = 'write', repository = '.github' }) {
  if (!['read', 'write'].includes(access)) throw new Error('Invalid Variables permission');
  const sourceRepositories = ['paludarium', 'formicarium', 'vivarium', 'coi-serviceworker'];
  if (repository !== '.github' && (!sourceRepositories.includes(repository) || access !== 'read')) {
    throw new Error('Only read access to a known migration source repository is allowed');
  }
  const token = await mintScopedRepositoryToken({ core, env, fetch, repository, permissions: { actions_variables: access } });
  core.info('PASS: token restricted to ' + repository + ' and Variables ' + access);
  return token;
}

async function mintAwsStateToken({ core, context, env, fetch, access }) {
  // Keep the migration-source token API read-only. AWS state has a separate
  // exact caller identity and only Variables access within that repository.
  const repository = context.repo.repo;
  if (context.repo.owner !== 'aletheia-works' || !['formicarium', 'vivarium'].includes(repository) ||
      context.ref !== 'refs/heads/main' || env.GITHUB_RUN_ATTEMPT !== '1' ||
      env.GITHUB_WORKFLOW_REF !== 'aletheia-works/' + repository + '/.github/workflows/aws-terraform-apply.yml@refs/heads/main' ||
      !['read', 'write'].includes(access)) {
    throw new Error('Invalid AWS state token scope');
  }
  return mintScopedRepositoryToken({ core, env, fetch, repository, permissions: { actions_variables: access } });
}

async function mintRepositoryProviderToken({ core, env, fetch, repository, access = 'read' }) {
  if (!['paludarium', 'formicarium', 'vivarium', 'coi-serviceworker'].includes(repository) || !['read', 'write'].includes(access)) {
    throw new Error('Invalid repository provider scope');
  }
  const permissions = { administration: 'write', actions: 'read', contents: 'read', issues: access };
  if (repository !== 'coi-serviceworker') permissions.pages = access;
  if (repository === 'formicarium') permissions.actions_variables = access;
  const token = await mintScopedRepositoryToken({ core, env, fetch, repository, permissions });
  core.info('PASS: repository provider token restricted to ' + repository + ' and required permissions');
  return token;
}

async function mintScopedRepositoryToken({ core, env, fetch, repository, permissions }) {
  if (!env.CLIENT_ID) throw new Error('Missing App client ID');
  const query = '?client_id=' + encodeURIComponent(env.CLIENT_ID);
  let oidc;
  try {
    oidc = await core.getIDToken('https://github.com/login/oauth');
  } catch {
    throw new Error('Could not obtain GitHub Actions OIDC token');
  }
  if (typeof oidc !== 'string' || !oidc) throw new Error('Missing OIDC token');
  core.setSecret(oidc);
  const { data: installation } = await request(fetch, 'GET', '/orgs/aletheia-works/installation' + query, oidc, [200]);
  if (!Number.isSafeInteger(installation?.id) || installation.id <= 0 ||
      installation.account?.login !== 'aletheia-works') throw new Error('Unexpected app installation');
  const { data: issued } = await request(fetch, 'POST', '/app/installations/' + installation.id + '/access_tokens' + query, oidc, [201], {
    repositories: [repository],
    permissions,
  });
  const token = issued?.token;
  if (typeof token !== 'string' || !token) throw new Error('Missing installation token');
  core.setSecret(token);
  // Export immediately so the separate always-run cleanup can revoke even
  // when validation below fails. Never export an unmasked credential.
  core.setOutput('token', token);
  if (!issued.permissions ||
      Object.entries(permissions).some(([key, value]) => issued.permissions[key] !== value) ||
      Object.entries(issued.permissions).some(([key, value]) =>
        !Object.hasOwn(permissions, key) && !(key === 'metadata' && value === 'read'))) {
    throw new Error('Unexpected installation token permissions; refusing to write');
  }
  const { data: repos } = await request(fetch, 'GET', '/installation/repositories?per_page=100', token, [200]);
  if (repos?.total_count !== 1 || repos.repositories?.length !== 1 ||
      repos.repositories[0].full_name !== 'aletheia-works/' + repository) {
    throw new Error('Unexpected installation token repository scope; refusing to write');
  }
  return token;
}

async function mint({ core, context, env, fetch }) {
  const name = identity(env, context);
  const marker = randomUUID();
  await mintVariablesToken({ core, env, fetch });
  core.setOutput('name', name);
  core.setOutput('marker', marker);
  core.setOutput('scoped', 'true');
}

async function revokeVariablesToken({ core, token, fetch }) {
  core.setSecret(token);
  await request(fetch, 'DELETE', '/installation/token', token, [204]);
  core.info('PASS: installation token revoked');
}

async function readPlanPointer({ core, env, fetch, requireExpected = false }) {
  if (requireExpected && !/^[1-9][0-9]*$/.test(env.EXPECTED_RUN_ID ?? '')) throw new Error('Missing expected Plan state pointer');
  const target = {
    'plan-github-org': { variable: 'LATEST_APPLY_RUN_ID', artifact: 'terraform-state', directory: 'infra/github-org' },
    'plan-dotgithub': { variable: 'LATEST_APPLY_RUN_ID_DOTGITHUB', artifact: 'terraform-state-dotgithub', directory: 'infra/dotgithub' },
  };
  for (const module of ['paludarium', 'formicarium', 'vivarium', 'coi-serviceworker']) {
    target['plan-' + module] = {
      variable: 'LATEST_APPLY_RUN_ID_' + module.toUpperCase().replaceAll('-', '_'),
      artifact: 'terraform-state-' + module, directory: 'infra/repositories/' + module,
    };
  }
  if (!Object.hasOwn(target, env.PLAN_OPERATION) || !env.VARIABLES_TOKEN) throw new Error('Unexpected Plan target');
  if (!['plan-github-org', 'plan-dotgithub'].includes(env.PLAN_OPERATION)) {
    require('./opentofu-repository-operations.cjs').sourceRun(env.PLAN_OPERATION.slice(5));
  }
  const { variable, artifact, directory } = target[env.PLAN_OPERATION];
  const marker = await request(fetch, 'GET', variables + '/' + variable + '_PENDING_APPLY', env.VARIABLES_TOKEN, [200, 404]);
  if (marker.status !== 404) throw new Error('Unresolved apply; refusing to plan');
  // A missing marker is meaningful only when repository variables are readable.
  await request(fetch, 'GET', variables + '?per_page=1', env.VARIABLES_TOKEN, [200]);
  const { data } = await request(fetch, 'GET', variables + '/' + variable, env.VARIABLES_TOKEN, [200]);
  if (data?.name !== variable || typeof data.value !== 'string' || !/^[1-9][0-9]*$/.test(data.value)) {
    throw new Error('Missing or invalid recorded state pointer');
  }
  if (env.EXPECTED_RUN_ID && data.value !== env.EXPECTED_RUN_ID) throw new Error('Recorded state changed during plan; discard result');
  const latestMarker = await request(fetch, 'GET', variables + '/' + variable + '_PENDING_APPLY', env.VARIABLES_TOKEN, [200, 404]);
  if (latestMarker.status !== 404) throw new Error('Unresolved apply; refusing to plan');
  core.setOutput('run_id', data.value);
  core.setOutput('artifact', artifact);
  core.setOutput('directory', directory);
  core.info('PASS: recorded state pointer and pending marker checked');
}

async function readMigrationPointer({ core, env, fetch, requireExpected = false }) {
  const source = env.SOURCE_REPOSITORY;
  if (!['paludarium', 'formicarium', 'vivarium', 'coi-serviceworker'].includes(source) || !env.VARIABLES_TOKEN) {
    throw new Error('Unexpected migration source');
  }
  const endpoint = '/repos/aletheia-works/' + source + '/actions/variables';
  const marker = endpoint + '/LATEST_APPLY_RUN_ID_PENDING_APPLY';
  const token = env.VARIABLES_TOKEN;
  if (requireExpected && !/^[1-9][0-9]*$/.test(env.EXPECTED_RUN_ID ?? '')) throw new Error('Missing expected migration source run');
  if ((await request(fetch, 'GET', marker, token, [200, 404])).status !== 404) throw new Error('Unresolved source Apply');
  await request(fetch, 'GET', endpoint + '?per_page=1', token, [200]);
  const { data } = await request(fetch, 'GET', endpoint + '/LATEST_APPLY_RUN_ID', token, [200]);
  if (data?.name !== 'LATEST_APPLY_RUN_ID' || typeof data.value !== 'string' || !/^[1-9][0-9]*$/.test(data.value)) throw new Error('Invalid source state pointer');
  if (env.EXPECTED_RUN_ID && data.value !== env.EXPECTED_RUN_ID) throw new Error('Source state pointer changed');
  if ((await request(fetch, 'GET', marker, token, [200, 404])).status !== 404) throw new Error('Unresolved source Apply');
  core.setOutput('run_id', data.value);
  core.info('PASS: migration source pointer and pending marker checked');
}

async function probe({ core, context, env, fetch }) {
  if (env.PROBE_SCOPED !== 'true' || !env.PROBE_TOKEN) throw new Error('Missing verified token');
  const token = env.PROBE_TOKEN;
  core.setSecret(token);
  const { name, path, created, updated } = probeValues(env, context);
  core.info('Probe variable: ' + name + ' (non-secret ownership marker: ' + env.PROBE_MARKER + ')');
  // POST never overwrites an existing variable. A random marker also
  // lets cleanup reconcile an ambiguous create without deleting others.
  await request(fetch, 'POST', variables, token, [201], { name, value: created });
  const { data: read } = await request(fetch, 'GET', path, token, [200]);
  if (read?.name !== name || read.value !== created) throw new Error('Probe create readback mismatch');
  await request(fetch, 'PATCH', path, token, [204], { name, value: updated });
  const { data: changed } = await request(fetch, 'GET', path, token, [200]);
  if (changed?.name !== name || changed.value !== updated) throw new Error('Probe update readback mismatch');
  core.info('PASS: isolated variable create, read and update');
}

// Best effort on normal failure/cancellation. Force-cancel or runner loss
// can prevent cleanup; installation tokens expire automatically.
async function cleanup({ core, context, env, fetch }) {
  const token = env.PROBE_TOKEN;
  if (!token) return;
  core.setSecret(token);
  try {
    if (env.PROBE_SCOPED === 'true') {
      const { name, path, created, updated } = probeValues(env, context);
      core.info('Checking disposable variable: ' + name);
      const current = await request(fetch, 'GET', path, token, [200, 404]);
      if (current.status === 404) {
        core.info('PASS: isolated variable absent');
      } else {
        if (current.data?.name !== name || ![created, updated].includes(current.data.value)) {
          throw new Error('Probe variable ownership could not be verified; refusing deletion');
        }
        await request(fetch, 'DELETE', path, token, [204]);
        core.info('PASS: isolated variable deleted');
      }
    }
  } finally {
    await revokeVariablesToken({ core, token, fetch });
  }
}

module.exports = { mint, probe, cleanup, mintVariablesToken, mintRepositoryProviderToken, revokeVariablesToken, readPlanPointer, readMigrationPointer, mintAwsStateToken };
