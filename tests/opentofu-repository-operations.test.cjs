const test = require('node:test');
const assert = require('node:assert/strict');
const { activeModules, sourceRun, select } = require('../.github/scripts/opentofu-repository-operations.cjs');

test('routine operations select only roots with a verified cutover', () => {
  assert.deepEqual(activeModules(), ['coi-serviceworker']);
  assert.equal(sourceRun('coi-serviceworker'), '52825582031');
  for (const module of ['paludarium', 'formicarium', 'vivarium', '../dotgithub', '__proto__']) {
    assert.throws(() => sourceRun(module), /not completed/);
    assert.throws(() => select({event: 'workflow_dispatch', operation: 'apply', module}), /not completed/);
  }
  assert.deepEqual(select({event:'schedule'}), {modules:['coi-serviceworker'], operation:'backup'});
  assert.deepEqual(select({event:'workflow_dispatch', operation:'apply', module:'coi-serviceworker'}), {modules:['coi-serviceworker'], operation:'apply'});
  assert.throws(() => select({event:'workflow_dispatch', operation:'import', module:'coi-serviceworker'}), /Invalid/);
  assert.throws(() => select({event:'pull_request_target'}), /Unexpected/);
});

test('push selects changed active roots only; unrelated and dormant roots do not apply', () => {
  assert.deepEqual(select({event:'push', changed:['infra/repositories/README.md', 'infra/repositories/paludarium/main.tf']}), {modules:[], operation:'apply'});
  assert.deepEqual(select({event:'push', changed:['infra/repositories/coi-serviceworker/main.tf', 'infra/repositories/vivarium/main.tf']}), {modules:['coi-serviceworker'], operation:'apply'});
  assert.deepEqual(select({event:'push', changed:['infra/repositories/coi-serviceworker-other/main.tf']}), {modules:[], operation:'apply'});
  assert.throws(() => select({event:'push', changed:[42]}), /Invalid/);
});

test('routine workflows queue fresh operations rather than cancel pending applies', () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const workflow = readFileSync(join(__dirname, '../.github/workflows/opentofu-repositories.yml'), 'utf8').replace(/\r\n/g, '\n');
  const seed = readFileSync(join(__dirname, '../.github/workflows/opentofu-seed.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(workflow, /on:\n  workflow_call:/);
  assert.doesNotMatch(workflow, /^  (push|schedule|workflow_dispatch):/m);
  assert.match(seed, /on:\n  push:[\s\S]*?schedule:[\s\S]*?workflow_dispatch:/);
  assert.match(seed, /routine:[\s\S]*?uses: \.\/\.github\/workflows\/opentofu-repositories.yml/);
  assert.match(seed, /seed:\n    if:.*github.event_name == 'workflow_dispatch'/);
  assert.ok(workflow.includes("github.run_attempt == 1 && 'opentofu-repositories-caller' || format('opentofu-repositories-rerun-{0}', github.run_id)"));
  assert.match(workflow, /queue: max/);
  assert.match(workflow, /github.run_attempt == 1/);
  assert.doesNotMatch(workflow, /cancel-in-progress: true/);
});
