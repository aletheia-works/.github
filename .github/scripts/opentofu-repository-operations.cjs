// Reviewed main registry: add a root only after its initial OIDC Apply
// and automatic backup have been independently verified.
const active = Object.freeze({
  'coi-serviceworker': '52825582031',
  paludarium: '52839756129',
  formicarium: '52840361827',
  vivarium: '52724427701',
});

function activeModules() { return Object.keys(active); }

function sourceRun(module) {
  if (!Object.hasOwn(active, module) || !/^[1-9][0-9]*$/.test(active[module])) {
    throw new Error('Repository state has not completed the central cutover.');
  }
  return active[module];
}

function select({ event, module, operation, changed = [] }) {
  if (event === 'schedule') return { modules: activeModules(), operation: 'backup' };
  if (event === 'workflow_dispatch') {
    sourceRun(module);
    if (!['apply', 'backup'].includes(operation)) throw new Error('Invalid central operation.');
    return { modules: [module], operation };
  }
  if (event === 'push') {
    if (!Array.isArray(changed) || changed.some(p => typeof p !== 'string')) throw new Error('Invalid changed paths.');
    return { modules: activeModules().filter(root => changed.some(p => p.startsWith('infra/repositories/' + root + '/'))), operation: 'apply' };
  }
  throw new Error('Unexpected central operation event.');
}
module.exports = { activeModules, sourceRun, select };
