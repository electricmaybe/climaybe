// Guards against tests touching the real repo when `npm test` runs inside a
// git hook (which exports GIT_DIR, GIT_INDEX_FILE, ...). See EM-4519.
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { testEnv, GIT_REPO_ENV_VARS } from '../../scripts/test-env.js';

const RUN_TESTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'run-tests.js');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(cwd, env, ...args) {
  return spawnSync('git', args, { cwd, env, encoding: 'utf-8' });
}

describe('testEnv', () => {
  it('drops git repository variables and keeps the rest', () => {
    const env = testEnv({
      PATH: '/bin',
      HOME: '/home/x',
      GIT_DIR: '/real/.git',
      GIT_INDEX_FILE: '/real/.git/index',
      GIT_WORK_TREE: '/real',
      GIT_COMMON_DIR: '/real/.git',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'x',
      GIT_AUTHOR_NAME: 'kept',
      GIT_CONFIG_GLOBAL: '/dev/null',
    });
    for (const name of GIT_REPO_ENV_VARS) assert.ok(!(name in env), `${name} should be removed`);
    assert.ok(!('GIT_CONFIG_KEY_0' in env));
    assert.ok(!('GIT_CONFIG_VALUE_0' in env));
    assert.strictEqual(env.PATH, '/bin');
    assert.strictEqual(env.HOME, '/home/x');
    assert.strictEqual(env.GIT_AUTHOR_NAME, 'kept');
    assert.strictEqual(env.GIT_CONFIG_GLOBAL, '/dev/null');
  });
});

describe('run-tests.js with a hook-style GIT_DIR', () => {
  let root;
  let realRepo;
  let project;
  let sandbox;

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'climaybe-test-env-'));
    realRepo = join(root, 'real');
    project = join(root, 'project');
    sandbox = join(root, 'sandbox');
    mkdirSync(realRepo);
    mkdirSync(join(project, 'tests'), { recursive: true });
    const env = { ...process.env, ...IDENTITY };
    for (const k of GIT_REPO_ENV_VARS) delete env[k];
    assert.strictEqual(git(realRepo, env, 'init', '-q').status, 0);
    writeFileSync(join(realRepo, 'README.md'), 'real\n');
    git(realRepo, env, 'add', 'README.md');
    assert.strictEqual(git(realRepo, env, 'commit', '-q', '-m', 'real').status, 0);

    // A test that does what the leaking tests did: init + commit in its own temp dir.
    writeFileSync(
      join(project, 'tests', 'leak.test.js'),
      `import { it } from 'node:test';
import assert from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const dir = ${JSON.stringify(sandbox)};
it('commits in its own repo', () => {
  mkdirSync(dir, { recursive: true });
  const run = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf-8' });
  assert.strictEqual(run('init', '-q').status, 0);
  writeFileSync(dir + '/f.txt', 'x');
  assert.strictEqual(run('add', 'f.txt').status, 0);
  const c = run('commit', '-q', '-m', 'first');
  assert.strictEqual(c.status, 0, c.stderr);
});
`
    );
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('leaves the repo named by GIT_DIR untouched', () => {
    const hookEnv = {
      ...process.env,
      ...IDENTITY,
      GIT_DIR: join(realRepo, '.git'),
      GIT_INDEX_FILE: join(realRepo, '.git', 'index'),
      GIT_WORK_TREE: realRepo,
    };
    // Run as a top-level test runner, not as a child of this one.
    delete hookEnv.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, [RUN_TESTS], { cwd: project, env: hookEnv, encoding: 'utf-8' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);

    const clean = { ...process.env, ...IDENTITY };
    for (const k of GIT_REPO_ENV_VARS) delete clean[k];
    const log = git(realRepo, clean, 'log', '--format=%s').stdout.trim();
    assert.strictEqual(log, 'real', 'real repo must keep only its own commit');
    assert.strictEqual(git(realRepo, clean, 'status', '--porcelain').stdout.trim(), '');
    assert.ok(existsSync(join(sandbox, '.git')), 'the test should get its own repo');
    assert.strictEqual(git(sandbox, clean, 'log', '--format=%s').stdout.trim(), 'first');
  });
});
