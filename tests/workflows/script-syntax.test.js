import '../clear-git-env.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import yaml from 'js-yaml';
import { scaffoldWorkflows } from '../../src/lib/workflows.js';
import { parseNodeVersion } from '../../src/lib/theme-check.js';
import { checkScripts, runScriptCheck, scriptError } from '../../src/workflows/helpers/script-syntax.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HELPER = join(ROOT, 'src', 'workflows', 'helpers', 'script-syntax.mjs');
const CLI = join(ROOT, 'bin', 'cli.js');
const load = (file) => yaml.load(readFileSync(join(ROOT, 'src', 'workflows', file), 'utf-8'));
const TWICE = 'const a = 1;\nfunction f() {}\nconst a = 2;\n';

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'climaybe-script-syntax-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

describe('script-syntax: what parses', () => {
  it('a name declared twice fails with file, line and message', async () => {
    write({ 'assets/index.js': TWICE });
    assert.deepStrictEqual(await checkScripts(dir), {
      checked: 1,
      skipped: 0,
      errors: [{ path: 'assets/index.js', line: 3, column: 7, message: "Identifier 'a' has already been declared" }],
    });
  });

  it('a name declared twice inside a function fails too', async () => {
    const error = await scriptError('function f() {\n  let a;\n  let a;\n}\n');
    assert.strictEqual(error.line, 3);
  });

  it('leftover conflict lines fail', async () => {
    const error = await scriptError('let x = 1;\n<<<<<<< HEAD\nx = 2;\n=======\nx = 3;\n>>>>>>> staging\n');
    assert.strictEqual(error.line, 2);
    assert.match(error.message, /Unexpected token '<<'/);
  });

  it('a valid module, a valid classic script and a minified file pass', async () => {
    assert.strictEqual(await scriptError('import a from "./a.js";\nexport const b = await a();\nimport.meta.url;\n'), null);
    // `with` and a variable called `await` are only valid outside modules.
    assert.strictEqual(await scriptError('with (Math) { var y = PI; }\nvar await = 1;\n'), null);
    const minified = `!function(){${'var a=1,b=()=>a?.b??`${a}`;for(const c of[1,2])b(c);'.repeat(4000)}}();`;
    assert.strictEqual(await scriptError(minified), null);
    // The same file with an error far along its one line: message and line, but no column.
    const twice = { line: 1, column: null, message: "Identifier 'q' has already been declared" };
    assert.deepStrictEqual(await scriptError(`${minified}let q;let q;`), twice);
    assert.deepStrictEqual(await scriptError(`import"./x.js";${minified}let q;let q;`), twice);
  });

  it('a broken module is reported at its own error, not at its first import', async () => {
    assert.deepStrictEqual(await scriptError(`import x from "./x.js";\n${TWICE}`), {
      line: 4,
      column: 7,
      message: "Identifier 'a' has already been declared",
    });
  });

  it('a script is only parsed, never run', async () => {
    assert.strictEqual(await scriptError('process.exit(7);\n'), null);
    assert.strictEqual(await scriptError('export {};\nprocess.exit(7);\n'), null);
  });

  it('.liquid files are skipped and counted; an empty or missing folder passes', async () => {
    assert.deepStrictEqual(await checkScripts(dir), { checked: 0, skipped: 0, errors: [] });
    mkdirSync(join(dir, 'assets'));
    assert.deepStrictEqual(await checkScripts(dir), { checked: 0, skipped: 0, errors: [] });
    write({ 'assets/theme.js.liquid': 'const a = {{ settings.a | json }};', 'assets/ok.js': '', 'assets/style.css': 'a{' });
    assert.deepStrictEqual(await checkScripts(dir), { checked: 1, skipped: 1, errors: [] });
  });

  it('a file that cannot be read is not a pass', async () => {
    mkdirSync(join(dir, 'assets', 'folder.js'), { recursive: true });
    assert.strictEqual((await checkScripts(dir)).errors.length, 1);
  });

  it('takes under 10 seconds for 100 modules, the slowest kind', async () => {
    const body = 'export function f() { return [1, 2, 3].map((x) => x * 2); }\n';
    const lines = Array.from({ length: 1000 }, (_, i) => body.replace('f()', `f${i}()`)).join('');
    write(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`assets/m${i}.js`, lines])));
    const start = performance.now();
    assert.strictEqual((await checkScripts(dir)).checked, 100);
    assert.ok(performance.now() - start < 10_000);
  });
});

describe('script-syntax: output', () => {
  it('writes annotations and a job summary on GitHub, with theme text as plain text', async () => {
    write({ 'assets/a|b.js': TWICE });
    const summary = join(dir, 'summary.md');
    const lines = [];
    const code = await runScriptCheck({ cwd: dir, env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary }, log: (l) => lines.push(l) });
    assert.strictEqual(code, 1);
    assert.ok(lines.some((l) => l.startsWith('::error file=assets/a|b.js,line=3,col=7,')));
    assert.match(readFileSync(summary, 'utf-8'), /\| assets\/a&#124;b\.js \| 3 \|/);
  });

  it('runs as a command', () => {
    write({ 'assets/index.js': 'let a;\n' });
    const run = () => spawnSync(process.execPath, [HELPER], { cwd: dir, encoding: 'utf-8' });
    assert.strictEqual(run().status, 0);
    write({ 'assets/index.js': TWICE });
    assert.strictEqual(run().status, 1);
    assert.match(run().stdout, /assets\/index\.js:3:7 — Identifier 'a'/);
  });
});

describe('climaybe check: scripts', { skip: !parseNodeVersion().ok }, () => {
  // A stand-in Shopify CLI without any finding: only the scripts can fail the command.
  function check(...args) {
    write({
      'climaybe.config.json': JSON.stringify({ project_type: 'theme', stores: { a: 'a.myshopify.com' } }),
      'bin/shopify': '#!/bin/sh\necho \'{"valid":true,"issues":[],"errorCount":0}\'\n',
    });
    chmodSync(join(dir, 'bin', 'shopify'), 0o755);
    return spawnSync(process.execPath, [CLI, 'check', ...args], {
      cwd: dir,
      encoding: 'utf-8',
      env: { ...process.env, CI: 'true', PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}` },
    });
  }

  it('fails on a syntax error, and still runs Theme Check', () => {
    write({ 'assets/index.js': 'let a;\n' });
    assert.strictEqual(check('--quiet').status, 0);
    write({ 'assets/index.js': TWICE });
    const r = check('--quiet');
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /assets\/index\.js:3:7/);
    assert.match(r.stdout, /theme check: 0 new errors/);
  });

  it('a syntax error never goes into the baseline', () => {
    write({ 'assets/index.js': TWICE });
    assert.strictEqual(check('--write-baseline').status, 1);
    assert.deepStrictEqual(JSON.parse(readFileSync(join(dir, 'docs', 'harness', 'theme-check-baseline.json'), 'utf-8')).errors, []);
    assert.strictEqual(check().status, 1);
  });

  it('--base: a syntax error blocks also when the base commit has it', () => {
    write({ 'assets/index.js': TWICE });
    const git = (...a) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: dir });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'base');
    const r = check('--base', 'HEAD');
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /0 new errors/);
  });
});

describe('script-syntax: workflows', () => {
  it('every theme repo gets the helper', () => {
    const log = console.log;
    console.log = () => {};
    try {
      scaffoldWorkflows('single', {}, dir);
    } finally {
      console.log = log;
    }
    assert.strictEqual(readFileSync(join(dir, '.github', 'climaybe', 'script-syntax.mjs'), 'utf-8'), readFileSync(HELPER, 'utf-8'));
  });

  it('release PR: the tag waits for a read-only check of the merge result', () => {
    const { jobs } = load('single/release-pr-check.yml');
    assert.deepStrictEqual(jobs.scripts.permissions, { contents: 'read' });
    assert.strictEqual(jobs.scripts.steps[0].with.ref, undefined, 'default checkout: the merge into main');
    assert.ok(jobs.scripts.steps[1].run.includes('script-syntax.mjs'));
    assert.ok(jobs['pre-release-tag'].needs.includes('scripts'));
    assert.doesNotMatch(jobs['pre-release-tag'].if, /always|failure|cancelled/);
  });

  it('store sync: a merge that breaks a script is not pushed to the store branch', () => {
    const ENV = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
      HOTFIX_SKIP_ALIAS: '',
      RUNNER_TEMP: dir,
      PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`,
    };
    const repo = join(dir, 'repo');
    const origin = join(dir, 'origin.git');
    const git = (...a) => execFileSync('git', a, { cwd: repo, env: ENV, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const commit = (files) => {
      write(Object.fromEntries(Object.entries(files).map(([k, v]) => [`repo/${k}`, v])));
      git('add', '-A');
      git('commit', '-qm', 'change');
    };
    write({ 'bin/gh': '#!/bin/sh\nexit 0\n' });
    chmodSync(join(dir, 'bin', 'gh'), 0o755);
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env: ENV });
    git('init', '-q', '-b', 'main');
    git('remote', 'add', 'origin', origin);
    const middle = 'one();\ntwo();\nthree();\nfour();\nfive();\n';
    commit({ 'assets/index.js': middle });
    git('branch', 'staging-a');
    commit({ 'assets/index.js': `const a = 1;\n${middle}`, '.github/climaybe/script-syntax.mjs': readFileSync(HELPER, 'utf-8') });
    git('checkout', '-q', 'staging-a');
    commit({ 'assets/index.js': `${middle}const a = 1;\n` });
    git('push', '-q', 'origin', 'main', 'staging-a');
    git('checkout', '-q', 'main');

    const step = load('multi/main-to-staging-stores.yml').jobs.sync.steps.find((s) => s.run?.includes('git merge'));
    const sync = () => {
      const r = spawnSync('bash', ['-e', '-c', step.run.replaceAll('${{ matrix.store }}', 'a')], { cwd: repo, env: ENV, encoding: 'utf-8' });
      return { status: r.status, out: r.stdout + r.stderr };
    };
    const tip = () => git('ls-remote', 'origin', 'refs/heads/staging-a').split('\t')[0];

    const before = tip();
    const broken = sync();
    assert.strictEqual(broken.status, 1, broken.out);
    assert.match(broken.out, /Store branch not updated/);
    assert.strictEqual(tip(), before);

    // The store branch no longer has its own copy of the line: the same merge is fine.
    git('checkout', '-q', '-B', 'staging-a', 'origin/staging-a');
    commit({ 'assets/index.js': middle });
    git('push', '-q', 'origin', 'staging-a');
    git('checkout', '-q', 'main');
    const fixed = sync();
    assert.strictEqual(fixed.status, 0, fixed.out);
    assert.notStrictEqual(tip(), before);
  });
});
