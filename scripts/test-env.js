// Environment for test processes.
//
// Git hooks (e.g. husky pre-commit running `npm test`) export repository
// variables such as GIT_DIR and GIT_INDEX_FILE. Test processes inherit them,
// so a test's `git init && git commit && git push` in a temp dir would act on
// the real repo instead. Drop every repo-local GIT_* variable before spawning.

// From `git rev-parse --local-env-vars`.
export const GIT_REPO_ENV_VARS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_INTERNAL_SUPER_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
];

/** Copy of `env` without git repository variables (incl. GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n). */
export function testEnv(env = process.env) {
  const out = { ...env };
  for (const name of Object.keys(out)) {
    if (GIT_REPO_ENV_VARS.includes(name) || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)) {
      delete out[name];
    }
  }
  return out;
}
