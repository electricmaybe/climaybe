import { spawnSync } from 'node:child_process';
import { readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { testEnv } from './test-env.js';

const TESTS_DIR = join(process.cwd(), 'tests');

function findTestFiles(dir, files = []) {
  if (!existsSync(dir)) return files;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      findTestFiles(full, files);
    } else if (name.endsWith('.test.js')) {
      files.push(full);
    }
  }
  return files;
}

const testFiles = findTestFiles(TESTS_DIR);
if (testFiles.length === 0) {
  console.error('No *.test.js files found under tests/');
  process.exit(1);
}

// A git hook (pre-commit, pre-push) exports these for the repository it runs in. With them set,
// the git calls of the tests would work on this repository instead of their temporary ones.
const env = { ...process.env };
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[name];

// Run each test file in its own process, one after another. Command tests
// chdir() into temp dirs and use process.cwd(); parallel file execution
// caused cwd races and flaky failures in CI.
// testEnv() drops GIT_DIR & co. so tests run from a git hook cannot touch this repo.
const env = testEnv();
let failed = 0;
for (const file of testFiles) {
  const result = spawnSync(process.execPath, ['--test', file], {
    stdio: 'inherit',
    cwd: process.cwd(),
    env,
  });
  if (result.status !== 0) failed = result.status ?? 1;
}
process.exit(failed);
