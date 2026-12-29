const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const yaml = readFileSync(join(__dirname, '..', '.github', 'workflows', 'terraform-autofix.yml'), 'utf8').replace(/\r\n/g, '\n');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function script(name) {
  const start = yaml.indexOf('      - name: ' + name + '\n');
  assert.notEqual(start, -1);
  const block = yaml.slice(start).split(/\n      - name: /)[0];
  const lines = block.split('          script: |\n')[1].split('\n');
  const source = [];
  for (const line of lines) {
    if (line.startsWith('            ')) source.push(line.slice(12));
    else if (line === '') source.push('');
    else break;
  }
  return new AsyncFunction('github', 'context', 'core', source.join('\n'));
}

const event = { number: 118, head: { sha: 'abc', repo: { full_name: 'org/repo' } } };
const current = { state: 'open', head: event.head };
const closed = { ...current, state: 'closed' };
const newHead = { ...current, head: { ...event.head, sha: 'new' } };
const gone = { ...current, head: { ...event.head, repo: null } };

async function run(name, pr) {
  const outputs = {};
  const notices = [];
  await script(name)(
    { rest: { pulls: { get: async args => {
      assert.equal(args.pull_number, 118);
      if (pr instanceof Error) throw pr;
      return { data: pr };
    } } } },
    { repo: { owner: 'org', repo: 'repo' }, payload: { pull_request: event } },
    {
      setOutput: (key, value) => { outputs[key] = value; },
      notice: value => notices.push(value),
      setFailed: value => { throw new Error(value); },
    },
  );
  return { outputs, notices };
}

test('current PR permits autofix', async () => {
  assert.equal((await run('Check PR is still current', current)).outputs.current, 'true');
});
for (const [name, pr] of [['closed', closed], ['updated', newHead], ['deleted fork', gone]]) {
  test(name + ' PR skips checkout', async () => {
    const result = await run('Check PR is still current', pr);
    assert.equal(result.outputs.current, 'false');
    assert.equal(result.notices.length, 1);
  });
  test(name + ' PR makes stale checkout failure harmless', async () => {
    assert.equal((await run('Check checkout failure', pr)).notices.length, 1);
  });
}
test('checkout failure for current PR is a real failure', async () => {
  await assert.rejects(run('Check checkout failure', current), /current open PR/);
});
test('API failures are not hidden', async () => {
  await assert.rejects(run('Check PR is still current', new Error('403')), /403/);
  await assert.rejects(run('Check checkout failure', new Error('403')), /403/);
});
test('checkout and push are bound to the exact PR head, with guarded failure', () => {
  assert.ok(yaml.includes('ref: ${{ github.event.pull_request.head.sha }}'));
  assert.ok(yaml.includes('git merge-base --is-ancestor "$PR_HEAD_SHA" HEAD'));
  assert.ok(yaml.includes('git push --force-with-lease="refs/heads/$PR_HEAD_REF:$PR_HEAD_SHA"'));
  assert.equal((yaml.match(/current="\$\(current_pr\)"/g) || []).length, 2);
  assert.ok(yaml.includes('Autofix push failed for the current open PR.'));
  assert.ok(yaml.includes('set -euo pipefail'));
});
