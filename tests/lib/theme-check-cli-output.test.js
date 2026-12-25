import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert';
import {
  extractThemeCheckOffenses,
  findNewErrors,
  normalizeThemeCheckErrors,
  readBaseline,
  runThemeCheckGate,
  runThemeCheckJson,
  themeRelativePath,
  THEME_CHECK_BASELINE_PATH,
} from '../../src/lib/theme-check.js';
import { collectThemeCheckOffenses, formatThemeCheckError } from '../../src/lib/dev-runtime.js';
import { writeConfig } from '../../src/lib/config.js';

const NODE_OK = '22.14.0';
const ANSI = /\x1b\[[0-9;]*m/g;

/** Output of `shopify theme check --output json` on Shopify CLI 5.x (one error). */
function cli5OneError(themeDir) {
  return JSON.stringify({
    valid: false,
    issues: [
      {
        filePath: join(themeDir, 'layout', 'theme.liquid'),
        check: 'MissingTemplate',
        severity: 'error',
        startRow: 1,
        startColumn: 11,
        endRow: 1,
        endColumn: 17,
        message: "'templates/missing.liquid' does not exist",
      },
    ],
    errorCount: 1,
    warningCount: 0,
    infoCount: 0,
  });
}

/** Output on Shopify CLI 5.x for a clean theme. */
const CLI5_CLEAN = JSON.stringify({ valid: true, issues: [], errorCount: 0, warningCount: 0, infoCount: 0 });

/**
 * Output on Shopify CLI 4.x (checked against @shopify/cli 4.8.5): one entry per file,
 * `{ path, offenses: [{ check, severity, start_row, start_column, end_row, end_column, message }], errorCount, warningCount, infoCount }`.
 */
function cli4PerFile(themeDir) {
  return JSON.stringify([
    {
      path: join(themeDir, 'sections', 'header.liquid'),
      offenses: [
        {
          check: 'UnknownFilter',
          severity: 'error',
          start_row: 4,
          start_column: 2,
          end_row: 4,
          end_column: 9,
          message: 'Unknown filter',
        },
        {
          check: 'ImgWidthAndHeight',
          severity: 'warning',
          start_row: 8,
          start_column: 0,
          end_row: 8,
          end_column: 5,
          message: 'Missing width and height',
        },
      ],
      errorCount: 1,
      warningCount: 1,
      infoCount: 0,
    },
    {
      path: join(themeDir, 'locales', 'de.json'),
      offenses: [
        {
          check: 'MatchingTranslations',
          severity: 'error',
          start_row: 0,
          start_column: 0,
          end_row: 0,
          end_column: 1,
          message: 'Missing key',
        },
      ],
      errorCount: 1,
      warningCount: 0,
      infoCount: 0,
    },
  ]);
}

function runner(stdout, status = 1) {
  return () => ({ status, stdout, stderr: '', missingCli: false });
}

function captureLog(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...args) => lines.push(args.join(' ').replace(ANSI, ''));
  try {
    return { result: fn(), out: lines.join('\n') };
  } finally {
    console.log = orig;
  }
}

const dirs = [];
function themeDir() {
  const dir = mkdtempSync(join(tmpdir(), 'climaybe-tc-out-'));
  writeConfig({ project_type: 'theme', stores: { a: 'a.myshopify.com' } }, dir);
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('theme check: Shopify CLI 5.x output (issues / filePath / startColumn)', () => {
  it('reads one error with a theme-relative path, row and column', () => {
    const dir = themeDir();
    const parsed = runThemeCheckJson({ cwd: dir, runner: runner(cli5OneError(dir)) });
    assert.strictEqual(parsed.ok, true);
    assert.deepStrictEqual(parsed.errors, [
      {
        check: 'MissingTemplate',
        severity: 'error',
        path: 'layout/theme.liquid',
        message: "'templates/missing.liquid' does not exist",
        start_row: 1,
        start_col: 11,
      },
    ]);
  });

  it('gate fails on the error and names file, line and column', () => {
    const dir = themeDir();
    const { result, out } = captureLog(() =>
      runThemeCheckGate({ cwd: dir, quiet: true, nodeVersion: NODE_OK, runner: runner(cli5OneError(dir)) })
    );
    assert.strictEqual(result, 1);
    assert.match(out, /theme check: 1 new errors \(baseline 0\)/);
    assert.match(out, /\[MissingTemplate\] layout\/theme\.liquid:1:11/);
    assert.doesNotMatch(out, /unrecognized/);
  });

  it('clean theme passes with 0 errors', () => {
    const dir = themeDir();
    const parsed = runThemeCheckJson({ cwd: dir, runner: runner(CLI5_CLEAN, 0) });
    assert.strictEqual(parsed.ok, true);
    assert.deepStrictEqual(parsed.errors, []);
    const { result, out } = captureLog(() =>
      runThemeCheckGate({ cwd: dir, quiet: true, nodeVersion: NODE_OK, runner: runner(CLI5_CLEAN, 0) })
    );
    assert.strictEqual(result, 0);
    assert.match(out, /theme check: 0 new errors \(baseline 0\)/);
  });

  it('ignores warnings and info in the issues list', () => {
    const dir = themeDir();
    const stdout = JSON.stringify({
      valid: true,
      issues: [
        { filePath: join(dir, 'a.liquid'), check: 'W', severity: 'warning', startRow: 1, startColumn: 0, message: 'w' },
        { filePath: join(dir, 'b.liquid'), check: 'I', severity: 'info', startRow: 1, startColumn: 0, message: 'i' },
      ],
      errorCount: 0,
      warningCount: 1,
      infoCount: 1,
    });
    const parsed = runThemeCheckJson({ cwd: dir, runner: runner(stdout, 0) });
    assert.strictEqual(parsed.ok, true);
    assert.deepStrictEqual(parsed.errors, []);
  });
});

describe('theme check: Shopify CLI 4.x per-file output', () => {
  it('flattens per-file entries and gives each offense its file path', () => {
    const dir = themeDir();
    const extracted = extractThemeCheckOffenses(JSON.parse(cli4PerFile(dir)));
    assert.strictEqual(extracted.recognized, true);
    assert.strictEqual(extracted.offenses.length, 3);
    assert.strictEqual(extracted.errorCount, 2);

    const errors = normalizeThemeCheckErrors(extracted.offenses, { cwd: dir });
    assert.deepStrictEqual(
      errors.map((e) => [e.check, e.path, e.start_row, e.start_col]),
      [
        ['MatchingTranslations', 'locales/de.json', 0, 0],
        ['UnknownFilter', 'sections/header.liquid', 4, 2],
      ]
    );
  });

  it('gate counts only the real errors, not one per file entry', () => {
    const dir = themeDir();
    const { result, out } = captureLog(() =>
      runThemeCheckGate({ cwd: dir, quiet: true, nodeVersion: NODE_OK, runner: runner(cli4PerFile(dir)) })
    );
    assert.strictEqual(result, 1);
    assert.match(out, /theme check: 2 new errors \(baseline 0\)/);
    assert.match(out, /\[UnknownFilter\] sections\/header\.liquid:4:2/);
  });

  it('a clean 4.x theme prints [] and passes', () => {
    const dir = themeDir();
    const parsed = runThemeCheckJson({ cwd: dir, runner: runner('[]', 0) });
    assert.strictEqual(parsed.ok, true);
    assert.deepStrictEqual(parsed.errors, []);
  });
});

describe('theme check: unknown shapes and count mismatches fail closed', () => {
  for (const [label, body] of [
    ['object without a known list', { valid: true, problems: [] }],
    ['issues that is not a list', { valid: false, issues: 'oops', errorCount: 1 }],
    ['bare number', 0],
  ]) {
    it(`fails on ${label}`, () => {
      const dir = themeDir();
      const stdout = JSON.stringify(body);
      const parsed = runThemeCheckJson({ cwd: dir, runner: runner(stdout, 0) });
      assert.strictEqual(parsed.ok, false);
      assert.deepStrictEqual(parsed.errors, []);
      const { result, out } = captureLog(() =>
        runThemeCheckGate({ cwd: dir, quiet: true, nodeVersion: NODE_OK, runner: runner(stdout, 0) })
      );
      assert.strictEqual(result, 1);
      assert.match(out, /FAILED/);
    });
  }

  it('fails with a clear message when errorCount differs from the errors read', () => {
    const dir = themeDir();
    const stdout = JSON.stringify({
      valid: false,
      issues: [{ filePath: join(dir, 'a.liquid'), check: 'X', severity: 'error', startRow: 1, startColumn: 1, message: 'm' }],
      errorCount: 3,
      warningCount: 0,
      infoCount: 0,
    });
    const parsed = runThemeCheckJson({ cwd: dir, runner: runner(stdout) });
    assert.strictEqual(parsed.ok, false);
    assert.strictEqual(parsed.errorCountMismatch, true);

    const quiet = captureLog(() =>
      runThemeCheckGate({ cwd: dir, quiet: true, nodeVersion: NODE_OK, runner: runner(stdout) })
    );
    assert.strictEqual(quiet.result, 1);
    assert.match(quiet.out, /theme check: FAILED \(Theme Check reported 3 errors, read 1\)/);

    const loud = captureLog(() => runThemeCheckGate({ cwd: dir, nodeVersion: NODE_OK, runner: runner(stdout) }));
    assert.strictEqual(loud.result, 1);
    assert.match(loud.out, /reported errorCount 3, but 1 error\(s\) were read/);
  });

  it('a count mismatch never writes a baseline', () => {
    const dir = themeDir();
    const stdout = JSON.stringify({ valid: false, issues: [], errorCount: 2 });
    const { result } = captureLog(() =>
      runThemeCheckGate({ cwd: dir, writeBaseline: true, nodeVersion: NODE_OK, runner: runner(stdout) })
    );
    assert.strictEqual(result, 1);
    assert.strictEqual(existsSync(join(dir, THEME_CHECK_BASELINE_PATH)), false);
  });
});

describe('theme check: baseline paths are relative to the theme folder', () => {
  it('a baseline written under one absolute path matches the same theme under another', () => {
    const machineA = themeDir();
    const write = captureLog(() =>
      runThemeCheckGate({
        cwd: machineA,
        writeBaseline: true,
        nodeVersion: NODE_OK,
        runner: runner(cli5OneError(machineA)),
      })
    );
    assert.strictEqual(write.result, 0);
    const body = readFileSync(join(machineA, THEME_CHECK_BASELINE_PATH), 'utf-8');
    assert.ok(!body.includes(machineA), 'baseline must not contain the absolute theme path');
    assert.match(body, /"path": "layout\/theme\.liquid"/);

    // Same theme checked out somewhere else, with the baseline file copied over.
    const machineB = themeDir();
    const copy = captureLog(() =>
      runThemeCheckGate({
        cwd: machineB,
        writeBaseline: true,
        nodeVersion: NODE_OK,
        runner: runner(cli5OneError(machineB)),
      })
    );
    assert.strictEqual(copy.result, 0);
    assert.strictEqual(readFileSync(join(machineB, THEME_CHECK_BASELINE_PATH), 'utf-8'), body);

    const check = captureLog(() =>
      runThemeCheckGate({ cwd: machineB, quiet: true, nodeVersion: NODE_OK, runner: runner(cli5OneError(machineB)) })
    );
    assert.strictEqual(check.result, 0);
    assert.match(check.out, /theme check: 0 new errors \(baseline 1\)/);
  });

  it('an older baseline with absolute paths of this theme folder still matches', () => {
    const dir = themeDir();
    const abs = normalizeThemeCheckErrors(JSON.parse(cli5OneError(dir)), { cwd: '/elsewhere' });
    assert.strictEqual(abs[0].path, join(dir, 'layout', 'theme.liquid'));
    const baseline = normalizeThemeCheckErrors(abs, { cwd: dir });
    const current = runThemeCheckJson({ cwd: dir, runner: runner(cli5OneError(dir)) }).errors;
    assert.deepStrictEqual(findNewErrors(current, baseline, { cwd: dir }), []);
  });

  it('finds a new error next to known ones', () => {
    const dir = themeDir();
    captureLog(() =>
      runThemeCheckGate({ cwd: dir, writeBaseline: true, nodeVersion: NODE_OK, runner: runner(cli4PerFile(dir)) })
    );
    assert.strictEqual(readBaseline(dir).errors.length, 2);

    const withNew = JSON.parse(cli4PerFile(dir));
    withNew[0].offenses.push({
      check: 'LiquidHTMLSyntaxError',
      severity: 'error',
      start_row: 12,
      start_column: 3,
      end_row: 12,
      end_column: 8,
      message: 'Unclosed tag',
    });
    withNew[0].errorCount = 2;

    const { result, out } = captureLog(() =>
      runThemeCheckGate({ cwd: dir, quiet: true, nodeVersion: NODE_OK, runner: runner(JSON.stringify(withNew)) })
    );
    assert.strictEqual(result, 1);
    assert.match(out, /theme check: 1 new errors \(baseline 2\)/);
    assert.match(out, /\[LiquidHTMLSyntaxError\] sections\/header\.liquid:12:3/);
    assert.doesNotMatch(out, /UnknownFilter|MatchingTranslations/);
  });

  it('themeRelativePath: inside, outside, URI and backslashes', () => {
    const dir = themeDir();
    assert.strictEqual(themeRelativePath(join(dir, 'snippets', 'x.liquid'), dir), 'snippets/x.liquid');
    assert.strictEqual(themeRelativePath(pathToFileURL(join(dir, 'a b.liquid')).href, dir), 'a b.liquid');
    assert.strictEqual(themeRelativePath('/outside/theme/x.liquid', dir), '/outside/theme/x.liquid');
    assert.strictEqual(themeRelativePath('sections\\header.liquid', dir), 'sections/header.liquid');
    assert.strictEqual(themeRelativePath('', dir), '');
  });
});

describe('dev-runtime theme check output', () => {
  it('names file and line for Shopify CLI 5.x issues', () => {
    const dir = themeDir();
    const offenses = collectThemeCheckOffenses(JSON.parse(cli5OneError(dir)));
    assert.strictEqual(offenses.length, 1);
    const line = formatThemeCheckError(offenses[0], { cwd: dir }).replace(ANSI, '');
    assert.strictEqual(line, "layout/theme.liquid:1 [MissingTemplate] 'templates/missing.liquid' does not exist");
  });

  it('names file and line for Shopify CLI 4.x per-file entries', () => {
    const dir = themeDir();
    const offenses = collectThemeCheckOffenses(JSON.parse(cli4PerFile(dir))).filter((o) => o.severity === 'error');
    const lines = offenses.map((o) => formatThemeCheckError(o, { cwd: dir }).replace(ANSI, ''));
    assert.deepStrictEqual(lines.sort(), [
      'locales/de.json:0 [MatchingTranslations] Missing key',
      'sections/header.liquid:4 [UnknownFilter] Unknown filter',
    ]);
  });
});
