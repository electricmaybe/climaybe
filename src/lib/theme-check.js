import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import pc from 'picocolors';
import { HARNESS_MIN_NODE } from './harness.js';

export const THEME_CHECK_BASELINE_PATH = 'docs/harness/theme-check-baseline.json';

/**
 * @param {string} [version]
 * @returns {{ ok: boolean, major: number, minor: number, version: string }}
 */
export function parseNodeVersion(version = process.versions.node) {
  const parts = String(version).split('.').map((p) => Number.parseInt(p, 10));
  const major = Number.isFinite(parts[0]) ? parts[0] : 0;
  const minor = Number.isFinite(parts[1]) ? parts[1] : 0;
  const ok =
    major > HARNESS_MIN_NODE.major ||
    (major === HARNESS_MIN_NODE.major && minor >= HARNESS_MIN_NODE.minor);
  return { ok, major, minor, version: String(version) };
}

/**
 * Path of a Theme Check offense, relative to the theme folder with forward slashes.
 * Accepts `file://` URIs and absolute paths. A path outside the theme folder (or a
 * relative path) is kept as it is, apart from using forward slashes.
 * @param {unknown} file
 * @param {string} [cwd] - theme folder
 * @returns {string}
 */
export function themeRelativePath(file, cwd = process.cwd()) {
  let path = String(file ?? '').trim();
  if (!path) return '';
  if (path.startsWith('file://')) {
    try {
      path = fileURLToPath(path);
    } catch {
      path = path.replace(/^file:\/\//, '');
    }
  }
  if (isAbsolute(path)) {
    const rel = relative(cwd, path);
    if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      path = rel;
    }
  }
  return path.replace(/\\/g, '/');
}

function rawOffensePath(o) {
  return o.filePath ?? o.file_path ?? o.path ?? o.Path ?? o.uri ?? o.Uri ?? '';
}

function rawOffenseRow(o) {
  return o.start_row ?? o.startRow ?? o.line ?? o.Line ?? null;
}

function rawOffenseCol(o) {
  return o.start_col ?? o.start_column ?? o.startCol ?? o.startColumn ?? o.column ?? o.Column ?? null;
}

/**
 * Fingerprint used to match an error with a known one: check, file and message.
 * Row and column are left out, so an error that only moved stays known. Equal errors in
 * one file share a key; `findNewErrors` counts them.
 * @param {object} offense
 * @param {{ cwd?: string }} [options] - theme folder used to relativize absolute paths
 */
export function offenseKey(offense, { cwd = process.cwd() } = {}) {
  const check = String(offense.check || offense.Check || '');
  const message = String(offense.message || offense.Message || '');
  const path = themeRelativePath(rawOffensePath(offense), cwd);
  return [check, path, message].join('\u0001');
}

/**
 * Shopify CLI 4.x `--output json` prints one entry per file:
 * `{ path, offenses: [...], errorCount, warningCount, infoCount }`.
 * @param {unknown} item
 */
function isPerFileEntry(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const o = /** @type {Record<string, unknown>} */ (item);
  return Array.isArray(o.offenses) && o.check == null && o.severity == null;
}

/**
 * Flatten per-file entries into plain offenses (each with its file's path).
 * Also sums per-file `errorCount` when every entry has one.
 * @param {unknown[]} list
 * @returns {{ offenses: object[], errorCount: number | undefined }}
 */
function flattenOffenseList(list) {
  const offenses = [];
  let errorCount = 0;
  let countsComplete = list.length > 0;
  for (const item of list) {
    if (isPerFileEntry(item)) {
      const entry = /** @type {Record<string, any>} */ (item);
      for (const offense of entry.offenses) {
        if (offense && typeof offense === 'object' && rawOffensePath(offense) === '') {
          offenses.push({ ...offense, path: entry.path ?? '' });
        } else {
          offenses.push(offense);
        }
      }
      if (typeof entry.errorCount === 'number') errorCount += entry.errorCount;
      else countsComplete = false;
    } else {
      offenses.push(item);
      countsComplete = false;
    }
  }
  return { offenses, errorCount: countsComplete ? errorCount : undefined };
}

/**
 * Extract a recognized Theme Check offense list from parsed JSON.
 * Rejects unknown object shapes so we never treat garbage as "0 errors".
 *
 * Known shapes:
 * - Shopify CLI 5.x: `{ valid, issues: [{ filePath, check, severity, startRow, startColumn, message }], errorCount, ... }`
 * - Shopify CLI 4.x: `[{ path, offenses: [{ check, severity, start_row, start_column, message }], errorCount, ... }]`
 * - A plain offense array, or `Offenses` / `offenses` / `results` / `Errors` wrappers.
 *
 * `errorCount` is the error total the CLI reported, when it reported one.
 * @param {unknown} raw
 * @returns {{ recognized: true, offenses: object[], errorCount?: number } | { recognized: false }}
 */
export function extractThemeCheckOffenses(raw) {
  /** @param {unknown[]} list @param {unknown} [topCount] */
  const fromList = (list, topCount) => {
    const flat = flattenOffenseList(list);
    const errorCount = typeof topCount === 'number' ? topCount : flat.errorCount;
    return errorCount === undefined
      ? { recognized: /** @type {const} */ (true), offenses: flat.offenses }
      : { recognized: /** @type {const} */ (true), offenses: flat.offenses, errorCount };
  };
  if (Array.isArray(raw)) {
    return fromList(raw);
  }
  if (raw && typeof raw === 'object') {
    const obj = /** @type {Record<string, unknown>} */ (raw);
    for (const key of ['issues', 'Offenses', 'offenses', 'results', 'Errors']) {
      if (Array.isArray(obj[key])) {
        return fromList(/** @type {unknown[]} */ (obj[key]), obj.errorCount);
      }
    }
  }
  return { recognized: false };
}

/**
 * Normalize a recognized offense list into a sorted list of error-level offenses.
 * Prefer `extractThemeCheckOffenses` first when parsing CLI output; this helper also
 * accepts a bare offense array (e.g. baseline `errors`) or a recognized wrapper object.
 * Paths are stored relative to the theme folder (`cwd`) with forward slashes.
 * @param {unknown} raw
 * @param {{ cwd?: string }} [options]
 * @returns {object[]}
 */
export function normalizeThemeCheckErrors(raw, { cwd = process.cwd() } = {}) {
  const extracted = extractThemeCheckOffenses(raw);
  const offenses = extracted.recognized ? extracted.offenses : [];

  const errors = offenses.filter((o) => {
    if (!o || typeof o !== 'object') return false;
    const sev = String(o.severity || o.Severity || '').toLowerCase();
    return sev === 'error' || sev === '';
  });

  const normalized = errors.map((o) => {
    const check = String(o.check || o.Check || '');
    const severity = String(o.severity || o.Severity || 'error').toLowerCase() || 'error';
    const message = String(o.message || o.Message || '');
    const path = themeRelativePath(rawOffensePath(o), cwd);
    const start_row = rawOffenseRow(o);
    const start_col = rawOffenseCol(o);
    return {
      check,
      severity,
      path,
      message,
      start_row: start_row == null ? null : Number(start_row),
      start_col: start_col == null ? null : Number(start_col),
    };
  });

  normalized.sort(
    (a, b) =>
      offenseKey(a, { cwd }).localeCompare(offenseKey(b, { cwd })) ||
      (a.start_row ?? 0) - (b.start_row ?? 0) ||
      (a.start_col ?? 0) - (b.start_col ?? 0)
  );
  return normalized;
}

/**
 * @param {string} cwd
 * @returns {{ errors: object[], missing: boolean }}
 */
export function readBaseline(cwd = process.cwd()) {
  const path = join(cwd, THEME_CHECK_BASELINE_PATH);
  if (!existsSync(path)) return { errors: [], missing: true };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8'));
    const list = Array.isArray(raw) ? raw : raw?.errors;
    return { errors: normalizeThemeCheckErrors(list || [], { cwd }), missing: false };
  } catch (err) {
    throw new Error(`Failed to parse ${THEME_CHECK_BASELINE_PATH}: ${err.message}`);
  }
}

/**
 * Deterministic baseline document (paths relative to the theme folder).
 * @param {object[]} errors
 * @param {{ cwd?: string }} [options]
 */
export function formatBaseline(errors, { cwd = process.cwd() } = {}) {
  const sorted = normalizeThemeCheckErrors(errors, { cwd });
  return `${JSON.stringify({ version: 1, errors: sorted }, null, 2)}\n`;
}

/**
 * Errors that are not in the baseline. Equal errors (same check, file and message) are
 * counted: two now and one in the baseline means one new error.
 *
 * Which of several equal errors is the new one cannot be read from Theme Check. Errors on
 * added lines (`isAddedLine`, when given) are reported first, then those on a row the
 * baseline does not have.
 * @param {object[]} current
 * @param {object[]} baseline
 * @param {{ cwd?: string, isAddedLine?: (error: object) => boolean }} [options]
 * @returns {object[]}
 */
export function findNewErrors(current, baseline, { cwd = process.cwd(), isAddedLine = () => false } = {}) {
  const groupByKey = (errors) => {
    const groups = new Map();
    for (const e of errors) {
      const key = offenseKey(e, { cwd });
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    return groups;
  };
  const known = groupByKey(baseline);
  const fresh = new Set();
  for (const [key, errors] of groupByKey(current)) {
    const knownErrors = known.get(key) ?? [];
    const extra = errors.length - knownErrors.length;
    if (extra <= 0) continue;
    const knownRows = new Set(knownErrors.map(rawOffenseRow));
    const score = (e) => (isAddedLine(e) ? 2 : 0) + (knownRows.has(rawOffenseRow(e)) ? 0 : 1);
    const ranked = extra === errors.length ? errors : [...errors].sort((a, b) => score(b) - score(a));
    for (const e of ranked.slice(0, extra)) fresh.add(e);
  }
  return current.filter((e) => fresh.has(e));
}

const KNOWN_SEVERITIES = new Set(['error', 'warning', 'info', 'suggestion', 'style']);

/**
 * Why a parsed result cannot be trusted as a full list, or '' when it can.
 * Only for callers that must never pass by mistake (`strict`).
 */
function strictProblem(offenses, errors, status) {
  const odd = offenses.filter(
    (o) =>
      !o ||
      typeof o !== 'object' ||
      !(o.check || o.Check) ||
      !(o.message || o.Message) ||
      !rawOffensePath(o) ||
      !KNOWN_SEVERITIES.has(String(o.severity || o.Severity || '').toLowerCase())
  ).length;
  if (odd > 0) return `${odd} entr${odd === 1 ? 'y' : 'ies'} in the Theme Check JSON could not be read.`;
  if (status !== 0 && errors.length === 0) {
    return `Theme Check ended with exit code ${status ?? 'unknown'} but listed no errors.`;
  }
  return '';
}

/**
 * @param {unknown} parsed
 * @param {{ stdout: string, stderr: string, status: number|null|undefined }} meta
 */
function successFromParsed(parsed, meta, cwd, strict) {
  const extracted = extractThemeCheckOffenses(parsed);
  if (!extracted.recognized) {
    return {
      ok: false,
      errors: [],
      stdout: meta.stdout,
      stderr: meta.stderr || 'Theme Check JSON was not a recognized offense payload.',
      missingCli: false,
      emptyOutput: false,
      unrecognizedShape: true,
      status: meta.status ?? null,
    };
  }
  const errors = normalizeThemeCheckErrors(extracted.offenses, { cwd });
  if (typeof extracted.errorCount === 'number' && extracted.errorCount !== errors.length) {
    return {
      ok: false,
      errors: [],
      stdout: meta.stdout,
      stderr: `Theme Check reported errorCount ${extracted.errorCount}, but ${errors.length} error(s) were read from its JSON.`,
      missingCli: false,
      emptyOutput: false,
      errorCountMismatch: true,
      reportedErrorCount: extracted.errorCount,
      readErrorCount: errors.length,
      status: meta.status ?? null,
    };
  }
  const problem = strict ? strictProblem(extracted.offenses, errors, meta.status) : '';
  if (problem) {
    return {
      ok: false,
      errors: [],
      stdout: meta.stdout,
      stderr: [problem, meta.stderr].filter(Boolean).join('\n'),
      missingCli: false,
      emptyOutput: false,
      executionError: true,
      status: meta.status ?? null,
    };
  }
  return {
    ok: true,
    errors,
    stdout: meta.stdout,
    stderr: meta.stderr,
    missingCli: false,
    emptyOutput: false,
    status: meta.status ?? null,
  };
}

/**
 * Run `shopify theme check --fail-level error --output json` (fall back to npx).
 * Injectable for tests.
 *
 * Fail closed when the CLI exits without a recognized offense payload (empty stdout
 * on non-zero/null status, network/CLI stderr with no JSON, unrecognized JSON shapes).
 * A clean exit (status 0) with empty stdout is treated as zero offenses. A non-zero
 * exit with valid offense JSON is success for parsing — baseline comparison decides
 * whether those errors are new.
 *
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {boolean} [options.strict] - also fail on empty output, unreadable entries, and a
 *   non-zero exit without errors
 * @param {(args: string[], opts: {cwd: string}) => {status: number|null, stdout: string, stderr: string, error?: NodeJS.ErrnoException}} [options.runner]
 * @returns {{ ok: boolean, errors: object[], stdout: string, stderr: string, missingCli: boolean, emptyOutput?: boolean, parseError?: boolean, unrecognizedShape?: boolean, errorCountMismatch?: boolean, reportedErrorCount?: number, readErrorCount?: number, executionError?: boolean, status?: number|null }}
 */
export function runThemeCheckJson({ cwd = process.cwd(), strict = false, runner = defaultThemeCheckRunner } = {}) {
  const args = ['theme', 'check', '--fail-level', 'error', '--output', 'json'];
  const result = runner(args, { cwd });

  if (result.error?.code === 'ENOENT' || result.missingCli) {
    return {
      ok: false,
      errors: [],
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      missingCli: true,
      status: result.status ?? null,
    };
  }

  // Non-ENOENT spawn failures (e.g. killed before start) — fail closed.
  if (result.error) {
    return {
      ok: false,
      errors: [],
      stdout: result.stdout || '',
      stderr: result.stderr || result.error.message || 'Theme Check failed to start.',
      missingCli: false,
      executionError: true,
      status: result.status ?? null,
    };
  }

  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  const status = result.status ?? null;
  const trimmed = stdout.trim();
  if (!trimmed) {
    // Only a clean exit may mean "0 offenses with no JSON body".
    // Non-zero / signal (null) / missing status with empty stdout is an execution failure
    // (network error, crash, etc.) — never treat as a clean theme.
    if (status === 0 && !strict) {
      return {
        ok: true,
        errors: [],
        stdout,
        stderr,
        missingCli: false,
        emptyOutput: true,
        status,
      };
    }
    return {
      ok: false,
      errors: [],
      stdout,
      stderr: stderr || 'Theme Check produced no JSON output.',
      missingCli: false,
      emptyOutput: true,
      executionError: true,
      status,
    };
  }

  try {
    const parsed = JSON.parse(trimmed);
    return successFromParsed(parsed, { stdout, stderr, status }, cwd, strict);
  } catch {
    // Some CLI versions wrap JSON among log lines — try last JSON object/array.
    const match = trimmed.match(/(\{[\s\S]*\}|\[[\s\S]*\])\s*$/);
    if (match) {
      try {
        const parsed = JSON.parse(match[1]);
        return successFromParsed(parsed, { stdout, stderr, status }, cwd, strict);
      } catch {
        // fall through
      }
    }
    return {
      ok: false,
      errors: [],
      stdout,
      stderr: stderr || 'Theme Check did not return valid JSON.',
      missingCli: false,
      emptyOutput: false,
      parseError: true,
      status,
    };
  }
}

function defaultThemeCheckRunner(args, { cwd }) {
  let result = spawnSync('shopify', args, {
    cwd,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error?.code === 'ENOENT') {
    result = spawnSync('npx', ['-y', '@shopify/cli@latest', ...args], {
      cwd,
      encoding: 'utf-8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error?.code === 'ENOENT') {
      return {
        status: null,
        stdout: '',
        stderr: 'Shopify CLI not found (tried `shopify` and `npx @shopify/cli@latest`).',
        error: result.error,
        missingCli: true,
      };
    }
  }
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error,
    missingCli: false,
  };
}

/**
 * Why a Theme Check run gave no usable result, or null when it did.
 * @param {ReturnType<typeof runThemeCheckJson>} check
 * @returns {{ short: string, message: string, detail: string } | null}
 */
export function describeThemeCheckFailure(check) {
  const detail = check.stderr || '';
  if (check.missingCli) {
    return { short: 'Shopify CLI missing', message: 'Shopify CLI is missing.', detail };
  }
  if (check.parseError) {
    return {
      short: 'invalid JSON from Theme Check',
      message: 'Theme Check returned output that is not valid JSON.',
      detail,
    };
  }
  if (check.unrecognizedShape) {
    return {
      short: 'unrecognized Theme Check JSON shape',
      message:
        'Theme Check JSON was not a recognized offense payload (expected issues/Offenses/offenses/results/Errors or an array).',
      detail,
    };
  }
  if (check.errorCountMismatch) {
    return {
      short: `Theme Check reported ${check.reportedErrorCount} errors, read ${check.readErrorCount}`,
      message: `Theme Check reported errorCount ${check.reportedErrorCount}, but ${check.readErrorCount} error(s) were read from its JSON. The output format may have changed; not trusting it.`,
      detail: '',
    };
  }
  if (check.executionError || !check.ok) {
    return {
      short: 'Theme Check did not return a usable result',
      message: 'Theme Check failed without a usable offense payload (empty output, crash, or network/CLI error).',
      detail,
    };
  }
  return null;
}

/**
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {boolean} [options.writeBaseline]
 * @param {boolean} [options.quiet] - one-line agent-friendly summary (for init.sh)
 * @param {string} [options.nodeVersion] - override process.versions.node for tests
 * @param {(args: string[], opts: {cwd: string}) => object} [options.runner]
 * @returns {number} process exit code
 */
export function runThemeCheckGate({
  cwd = process.cwd(),
  writeBaseline = false,
  quiet = false,
  nodeVersion = process.versions.node,
  runner,
} = {}) {
  const say = (msg, colorFn) => {
    if (quiet) {
      console.log(msg);
      return;
    }
    console.log(colorFn ? colorFn(msg) : msg);
  };

  const node = parseNodeVersion(nodeVersion);
  if (!node.ok) {
    say(
      quiet
        ? `theme check: FAILED (Node.js >= ${HARNESS_MIN_NODE.major}.${HARNESS_MIN_NODE.minor} required, found v${node.version})`
        : `  Node.js >= ${HARNESS_MIN_NODE.major}.${HARNESS_MIN_NODE.minor} required for Theme Check / Shopify CLI (found v${node.version}).`,
      quiet ? null : pc.red
    );
    return 1;
  }

  const check = runThemeCheckJson({ cwd, runner });
  const failure = describeThemeCheckFailure(check);
  if (failure) {
    if (quiet) {
      console.log(`theme check: FAILED (${failure.short})`);
    } else {
      console.log(pc.red(`  ${failure.message}`));
      if (check.missingCli) console.log(pc.dim('  Install Shopify CLI, or ensure npx can run @shopify/cli.'));
      if (failure.detail) console.log(pc.dim(`  ${failure.detail}`));
    }
    return 1;
  }

  // Only write a baseline after a recognized successful parse — never on failure.
  if (writeBaseline) {
    const body = formatBaseline(check.errors, { cwd });
    const outPath = join(cwd, THEME_CHECK_BASELINE_PATH);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, body, 'utf-8');
    say(
      quiet
        ? `theme check: wrote baseline (${check.errors.length} errors)`
        : `  Wrote ${THEME_CHECK_BASELINE_PATH} (${check.errors.length} error${check.errors.length === 1 ? '' : 's'}).`,
      quiet ? null : pc.green
    );
    return 0;
  }

  if (check.emptyOutput && !quiet) {
    console.log(pc.dim('  Theme Check produced empty JSON output — treating as 0 errors.'));
  }

  const baseline = readBaseline(cwd);
  if (baseline.missing) {
    if (check.errors.length === 0) {
      say(
        quiet ? 'theme check: 0 new errors (baseline 0)' : '  Theme Check: 0 errors (no baseline file).',
        quiet ? null : pc.green
      );
      return 0;
    }
    if (quiet) {
      console.log(`theme check: ${check.errors.length} new errors (baseline 0)`);
      printErrors(check.errors, { quiet: true });
    } else {
      console.log(
        pc.red(
          `  No baseline at ${THEME_CHECK_BASELINE_PATH} — treating all ${check.errors.length} error(s) as new.`
        )
      );
      console.log(pc.dim('  Hint: run `climaybe check --write-baseline` after reviewing Theme Check output.'));
      printErrors(check.errors);
    }
    return 1;
  }

  const neu = findNewErrors(check.errors, baseline.errors, { cwd });
  if (neu.length === 0) {
    say(
      quiet
        ? `theme check: 0 new errors (baseline ${baseline.errors.length})`
        : `  Theme Check: ${check.errors.length} error(s) all known in baseline (${baseline.errors.length}).`,
      quiet ? null : pc.green
    );
    return 0;
  }

  if (quiet) {
    console.log(`theme check: ${neu.length} new errors (baseline ${baseline.errors.length})`);
    printErrors(neu, { quiet: true });
  } else {
    console.log(pc.red(`  Theme Check: ${neu.length} new error(s) not in baseline.`));
    printErrors(neu);
  }
  return 1;
}

export function printErrors(errors, { quiet = false } = {}) {
  for (const e of errors.slice(0, 50)) {
    const loc =
      e.start_row != null ? `:${e.start_row}${e.start_col != null ? `:${e.start_col}` : ''}` : '';
    const line = `    - [${e.check}] ${e.path}${loc} — ${e.message}`.replace(/[\r\n]+/g, ' ');
    console.log(quiet ? line : pc.red(line));
  }
  if (errors.length > 50) {
    const more = `    … and ${errors.length - 50} more`;
    console.log(quiet ? more : pc.dim(more));
  }
}
