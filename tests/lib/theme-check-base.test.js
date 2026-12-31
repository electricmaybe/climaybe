import '../clear-git-env.js';
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import { findNewErrors, parseNodeVersion } from '../../src/lib/theme-check.js';
import { runThemeCheckAgainstBase, themeCheckSummary } from '../../src/lib/theme-check-base.js';

// These tests use a stand-in `shopify` that prints the JSON shape of Shopify CLI 5.x.
// To run the theme scenarios with the installed Shopify CLI instead:
//   CLIMAYBE_REAL_THEME_CHECK=1 node --test tests/lib/theme-check-base.test.js
const REAL = process.env.CLIMAYBE_REAL_THEME_CHECK === '1';
const NODE_OK = '22.14.0';
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'cli.js');
const OLD_ERRORS = 60;

const FAKE_SHOPIFY = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const mode = process.env.FAKE_MODE || '';
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, process.cwd() + '\\n');
const onBase = !fs.existsSync('.git');
if (mode === 'garbage' || (mode === 'garbage-base' && onBase)) { console.log('Something went wrong'); process.exit(0); }
if (mode === 'empty') process.exit(0);
if (mode === 'crash') { console.error('boom'); process.exit(1); }
if (mode === 'odd') { console.log('["x"]'); process.exit(0); }
if (mode === 'exit-only') { console.log('{"valid":false,"issues":[],"errorCount":0}'); process.exit(1); }
const issues = [];
const add = (filePath, check, severity, row, message) => issues.push({
  filePath, check, severity, startRow: row, startColumn: 1, endRow: row, endColumn: 2, message });
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
  d.name === '.git' ? [] : d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]);
for (const file of walk(process.cwd()).filter((f) => f.endsWith('.liquid'))) {
  fs.readFileSync(file, 'utf8').split('\\n').forEach((line, i) => {
    if (/{%-? *render [^%]*\\|/.test(line)) add(file, 'UnsupportedFilterArguments', 'error', i + 1, "Filters cannot be used on arguments passed to the 'render' tag.");
    const filter = line.match(/{{[^}]*\\| *(made_up_\\w+)/);
    if (filter) add(file, 'UnknownFilter', 'error', i + 1, "Unknown filter '" + filter[1] + "' used.");
    if (/{{ *unknown_thing/.test(line)) add(file, 'UndefinedObject', 'warning', i + 1, "Unknown object 'unknown_thing' used.");
  });
}
const count = (s) => issues.filter((i) => i.severity === s).length;
console.log(JSON.stringify({ valid: !count('error'), issues, errorCount: count('error'), warningCount: count('warning'), infoCount: 0 }));
process.exit(count('error') ? 1 : 0);
`;

let binDir;
let dir;
let savedPath;

const git = (...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: dir,
    encoding: 'utf-8',
  }).trim();

function write(files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

function commit(message) {
  git('add', '-A');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

const oldLines = Array.from({ length: OLD_ERRORS }, (_, i) => `<p>{{ 'a' | made_up_${i % 20} }}</p>`);

/** A theme with many old errors; returns the base commit. */
function theme() {
  write({
    'climaybe.config.json': JSON.stringify({ project_type: 'theme', stores: { a: 'a.myshopify.com' } }),
    'layout/theme.liquid': '<html><head>{{ content_for_header }}</head><body>{{ content_for_layout }}</body></html>\n',
    'sections/old.liquid': `${oldLines.join('\n')}\n`,
    'snippets/card.liquid': "<p>{{ title }}</p>\n",
    'locales/en.default.json': '{}\n',
    'config/settings_schema.json': '[]\n',
  });
  return commit('base');
}

function check(base, env = {}) {
  const summaryFile = join(binDir, 'summary.md');
  rmSync(summaryFile, { force: true });
  const lines = [];
  const log = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    const code = runThemeCheckAgainstBase({
      cwd: dir,
      base,
      quiet: true,
      nodeVersion: NODE_OK,
      env: { GITHUB_STEP_SUMMARY: summaryFile },
    });
    const summary = existsSync(summaryFile) ? readFileSync(summaryFile, 'utf-8') : '';
    return { code, out: lines.join('\n'), summary };
  } finally {
    for (const k of Object.keys(env)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    console.log = log;
  }
}

before(() => {
  binDir = mkdtempSync(join(tmpdir(), 'climaybe-tc-bin-'));
  savedPath = process.env.PATH;
  if (REAL) return;
  // CommonJS, whatever the package type around it.
  writeFileSync(join(binDir, 'package.json'), '{"type":"commonjs"}');
  writeFileSync(join(binDir, 'shopify'), FAKE_SHOPIFY);
  chmodSync(join(binDir, 'shopify'), 0o755);
  process.env.PATH = `${binDir}${delimiter}${savedPath}`;
});

after(() => {
  process.env.PATH = savedPath;
  rmSync(binDir, { recursive: true, force: true });
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'climaybe-tc-theme-'));
  git('init', '-q');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('climaybe check --base: synthetic theme with many old errors', () => {
  it('passes when nothing new is added, and fails after one new error', () => {
    const base = theme();
    write({ 'snippets/card.liquid': "<p>{{ title }}</p>\n<p>ok</p>\n" });
    commit('harmless');
    const pass = check(base);
    assert.strictEqual(pass.code, 0, pass.out);
    assert.match(pass.out, new RegExp(`0 new errors \\(${OLD_ERRORS} known`));
    assert.match(pass.summary, /no new errors/);

    write({ 'sections/new.liquid': "<p>fine</p>\n{{ 'a' | made_up_new }}\n" });
    commit('one new error');
    const fail = check(base);
    assert.strictEqual(fail.code, 1);
    assert.match(fail.out, /theme check: 1 new errors/);
    assert.match(fail.summary, /\| sections\/new\.liquid \| 2 \| UnknownFilter: /);
    assert.doesNotMatch(fail.summary, /sections\/old\.liquid/, 'the summary lists only the new error');
  });

  it('an old error that moves down stays known', () => {
    const base = theme();
    write({ 'sections/old.liquid': `<p>one more line</p>\n<p>and one more</p>\n${oldLines.join('\n')}\n` });
    commit('move');
    assert.strictEqual(check(base).code, 0);
  });

  it('a second copy of an old error is new, and the added line is reported', () => {
    write({ 'sections/one.liquid': "<p>1</p>\n{{ 'a' | made_up_x }}\n" });
    const base = theme();
    write({ 'sections/one.liquid': "{{ 'a' | made_up_x }}\n<p>1</p>\n<p>2</p>\n{{ 'a' | made_up_x }}\n" });
    commit('copy above');
    const r = check(base);
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /1 new errors/);
    assert.match(r.summary, /\| sections\/one\.liquid \| 1 \|/);
  });

  it('a filter inside a render argument is caught', () => {
    const base = theme();
    write({ 'sections/new.liquid': "<p>x</p>\n{% render 'card', title: product.title | upcase %}\n" });
    commit('filter in render');
    const r = check(base);
    assert.strictEqual(r.code, 1);
    assert.match(r.summary, /\| sections\/new\.liquid \| 2 \| UnsupportedFilterArguments: /);
  });

  it('an unknown object is a warning and does not block', () => {
    const base = theme();
    write({ 'sections/new.liquid': '{{ unknown_thing.title }}\n' });
    commit('unknown object');
    assert.strictEqual(check(base).code, 0);
  });

  it('a renamed file keeps its old errors', () => {
    const base = theme();
    renameSync(join(dir, 'sections/old.liquid'), join(dir, 'sections/renamed.liquid'));
    commit('rename');
    assert.strictEqual(check(base).code, 0);
  });

  it('compares with the merge base, so a later fix on the base branch does not block', () => {
    theme();
    git('branch', 'target');
    write({ 'snippets/card.liquid': '<p>changed</p>\n' });
    commit('pr');
    git('checkout', '-q', '-b', 'pr');
    git('checkout', '-q', 'target');
    write({ 'sections/old.liquid': '<p>fixed</p>\n' });
    commit('fix old errors');
    git('checkout', '-q', 'pr');
    assert.strictEqual(check('target').code, 0);
  });

  it('changes nothing in the repository and removes its temporary folder', () => {
    const base = theme();
    write({ 'sections/uncommitted.liquid': "{{ 'a' | made_up_u }}\n" });
    const status = git('status', '--porcelain');
    const mine = () => readdirSync(tmpdir()).filter((f) => f.startsWith('climaybe-base-check-'));
    const earlier = new Set(mine());
    assert.strictEqual(check(base).code, 1, 'uncommitted files are checked too');
    assert.strictEqual(git('status', '--porcelain'), status);
    assert.deepStrictEqual(mine().filter((f) => !earlier.has(f)), []);
  });
});

describe('climaybe check --base: never passes by mistake', { skip: REAL }, () => {
  for (const mode of ['garbage', 'garbage-base', 'empty', 'crash', 'odd', 'exit-only']) {
    it(`fails with a message when Theme Check gives no usable result (${mode})`, () => {
      const base = theme();
      const r = check(base, { FAKE_MODE: mode });
      assert.strictEqual(r.code, 1);
      assert.match(r.out, /theme check: FAILED \(/);
      assert.match(r.summary, /could not run/);
      assert.match(r.summary, /not a pass/);
      if (mode === 'garbage-base') assert.match(r.out, /On the base commit/);
    });
  }

  it('fails on an unknown base and on a base that looks like an option', () => {
    theme();
    for (const base of ['nope', '--all', '']) {
      const r = check(base);
      assert.strictEqual(r.code, 1, base);
      assert.match(r.out, /No common commit found/);
    }
  });

  it('checks the base with the config of the pull request', () => {
    write({ '.theme-check.yml': 'extends: theme-check:recommended\n' });
    const base = theme();
    write({ '.theme-check.yml': 'extends: theme-check:all\n' });
    commit('config');
    // The stand-in lists every folder it ran in; the base copy is gone afterwards, so read it in place.
    const seen = [];
    const code = runThemeCheckAgainstBase({
      cwd: dir,
      base,
      quiet: true,
      nodeVersion: NODE_OK,
      env: {},
      runner: (_args, { cwd }) => {
        seen.push(readFileSync(join(cwd, '.theme-check.yml'), 'utf-8'));
        const issues = [{ filePath: join(cwd, 'a.liquid'), check: 'C', severity: 'error', startRow: 1, startColumn: 1, message: 'm' }];
        return { status: 1, stdout: JSON.stringify({ valid: false, issues, errorCount: 1 }), stderr: '' };
      },
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(seen, ['extends: theme-check:all\n', 'extends: theme-check:all\n']);
  });

  it('ignores files of installed packages', () => {
    const base = theme();
    write({ 'node_modules/pkg/example.liquid': "{{ 'a' | made_up_pkg }}\n" });
    assert.strictEqual(check(base).code, 0);
  });

  it('runs Theme Check only once when there are no errors now', () => {
    const base = theme();
    write({ 'sections/old.liquid': '<p>fixed</p>\n' });
    commit('fix all');
    const log = join(binDir, 'runs.log');
    assert.strictEqual(check(base, { FAKE_LOG: log }).code, 0);
    assert.strictEqual(readFileSync(log, 'utf-8').trim().split('\n').length, 1);
  });
});

describe('climaybe check --base: command line', { skip: REAL || !parseNodeVersion().ok }, () => {
  const run = (...args) =>
    spawnSync(process.execPath, [CLI, 'check', ...args], { cwd: dir, encoding: 'utf-8', env: { ...process.env, CI: 'true' } });

  it('returns the exit code, and refuses --base with --write-baseline', () => {
    const base = theme();
    assert.strictEqual(run('--base', base).status, 0);
    write({ 'sections/new.liquid': "{{ 'a' | made_up_new }}\n" });
    commit('new');
    const r = run('--base', base);
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /sections\/new\.liquid:1/);
    const both = run('--base', base, '--write-baseline');
    assert.strictEqual(both.status, 1);
    assert.match(both.stdout, /not both/);
    assert.match(run('--help').stdout, /--base <ref>/, 'the workflow looks for this option in the help text');
  });
});

describe('findNewErrors: counts equal errors', () => {
  const at = (start_row, extra = {}) => ({ check: 'C', severity: 'error', path: 'a.liquid', message: 'm', start_row, start_col: 1, ...extra });

  it('a moved error is known; an extra copy is new; fewer copies are fine', () => {
    assert.deepStrictEqual(findNewErrors([at(9)], [at(2)]), []);
    assert.deepStrictEqual(findNewErrors([at(2), at(9)], [at(2)]).map((e) => e.start_row), [9]);
    assert.deepStrictEqual(findNewErrors([at(2)], [at(2), at(9)]), []);
    assert.strictEqual(findNewErrors([at(2, { path: 'b.liquid' })], [at(2)]).length, 1);
  });

  it('works with entries of an old baseline file, with or without rows', () => {
    const { start_row, start_col, ...bare } = at(1);
    assert.deepStrictEqual(findNewErrors([at(5)], [bare]), []);
  });
});

describe('themeCheckSummary', () => {
  it('shows text from the theme as plain text', () => {
    const md = themeCheckSummary([{ check: 'C', path: 'a.liquid', start_row: 3, message: 'x | <img src=x>\n@team `y`' }], 2);
    const row = md.split('\n').find((l) => l.startsWith('| a.liquid'));
    assert.strictEqual(row, '| a.liquid | 3 | C: x &#124; &#60;img src=x&#62; &#64;team &#96;y&#96; |');
  });

  it('cuts a very long list and says so', () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ check: 'C', path: 'a.liquid', start_row: i, message: 'm' }));
    assert.match(themeCheckSummary(many, 0), /… and 50 more/);
  });
});
