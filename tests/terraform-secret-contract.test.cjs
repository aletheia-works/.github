const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const workflow = name => readFileSync(join(__dirname, '..', '.github', 'workflows', name + '.yml'), 'utf8').replace(/\r\n/g, '\n');
const token = 'TF_TOKEN_GITHUB';
const passphrase = 'TF_STATE_PASSPHRASE';
const contracts = { plan: [token, passphrase], apply: [token, passphrase], autofix: [token] };

function declaredSecrets(yaml) {
  const block = yaml.match(/^    secrets:\n((?:^      .+\n|^\n)+)/m);
  assert.ok(block, 'workflow_call must declare the secret contract');
  const names = [...block[1].matchAll(/^      ([A-Z_]+):\n((?:^        .+\n)+)/gm)];
  for (const [, name, declaration] of names) {
    assert.match(declaration, /^        required: false$/m,
      name + ' must remain optional for legacy inherited and environment-gated callers');
  }
  return names.map(([, name]) => name).sort();
}

function usedSecrets(yaml) {
  return [...new Set([...yaml.matchAll(/\bsecrets\.([A-Z_]+)/g)]
    .map(([, name]) => name).filter(name => name !== 'GITHUB_TOKEN'))].sort();
}

for (const [kind, contract] of Object.entries(contracts)) {
  test(kind + ' declares exactly its referenced caller secrets', () => {
    const yaml = workflow('terraform-' + kind);
    assert.deepEqual(declaredSecrets(yaml), [...contract].sort());
    assert.deepEqual(usedSecrets(yaml), [...contract].sort());
  });
  for (const module of ['dotgithub', 'org']) {
    test(module + ' ' + kind + ' passes precisely the declared names', () => {
      const caller = workflow(module + '-terraform-' + kind);
      assert.doesNotMatch(caller, /^    secrets: inherit$/m);
      const mappings = [...caller.matchAll(/^      ([A-Z_]+): \$\{\{ secrets\.([A-Z_]+) \}\}$/gm)];
      assert.deepEqual(mappings.map(([, name]) => name).sort(), [...contract].sort());
      assert.ok(mappings.every(([, name, value]) => name === value));
      assert.doesNotMatch(caller, /^      GITHUB_TOKEN:/m);
    });
  }
}

test('apply retains a job environment and the production default', () => {
  const yaml = workflow('terraform-apply');
  assert.match(yaml, /^      environment:\n(?:^        .+\n)*^        default: production$/m);
  assert.match(yaml, /^    environment: \$\{\{ inputs\.environment \}\}$/m);
});
