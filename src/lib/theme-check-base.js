import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pc from 'picocolors';
import { HARNESS_MIN_NODE } from './harness.js';
import {
  describeThemeCheckFailure,
  findNewErrors,
  parseNodeVersion,
  printErrors,
  runThemeCheckJson,
} from './theme-check.js';

const CONFIG_FILE = '.theme-check.yml';
export const SUMMARY_LIMIT = 200;

/** Runs git without a shell, so refs and file names are never command text. */
function git(cwd, args, env = process.env) {
  return execFileSync('git', ['--literal-pathspecs', '-c', 'core.quotepath=off', ...args], {
    cwd,
    env,
    encoding: 'utf-8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Merge base of `base` and HEAD. Throws when there is none. */
export function mergeBaseOf(cwd, base) {
  // `--end-of-options`: a ref that starts with "-" is never read as an option.
  const commit = git(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`]).trim();
  return git(cwd, ['merge-base', commit, 'HEAD']).trim();
}

/** Writes the files of `commit` to `dir`, without touching the repository or its index. */
function exportCommit(cwd, commit, dir, indexFile) {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  git(root, ['read-tree', commit], env);
  git(root, ['checkout-index', '--all', '--force', `--prefix=${dir}/`], env);
}

/**
 * A temporary copy of the theme folder `cwd` as it was in `commit`. Call `remove()` when done.
 * @returns {{ dir: string, remove: () => void }}
 */
export function copyOfCommit(cwd, commit) {
  const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'climaybe-base-check-')));
  const remove = () => rmSync(tempDir, { recursive: true, force: true });
  try {
    const exportDir = join(tempDir, 'base');
    mkdirSync(exportDir);
    exportCommit(cwd, commit, exportDir, join(tempDir, 'index'));
    const dir = join(exportDir, git(cwd, ['rev-parse', '--show-prefix']).trim());
    mkdirSync(dir, { recursive: true });
    return { dir, remove };
  } catch (err) {
    remove();
    throw err;
  }
}

/** Files renamed since `commit`: old path → new path, relative to `cwd`. */
export function renamedFiles(cwd, commit) {
  const fields = git(cwd, [
    'diff', '--no-color', '--no-ext-diff', '--relative', '-z', '--name-status', '-M', '--diff-filter=R', commit,
  ]).split('\0');
  const renamed = new Map();
  for (let i = 0; i + 2 < fields.length; i += 3) renamed.set(fields[i + 1], fields[i + 2]);
  return renamed;
}

/** `(error) => boolean`: is the error on a line added since `commit`? Reads each file's diff once. */
export function addedLineLookup(cwd, commit, oldPathOf) {
  const cache = new Map();
  return (error) => {
    if (!cache.has(error.path)) {
      const oldPath = oldPathOf.get(error.path);
      const paths = oldPath ? [oldPath, error.path] : [error.path];
      const diff = git(cwd, ['diff', '--no-color', '--no-ext-diff', '--relative', '-U0', '-M', commit, '--', ...paths]);
      const added = new Set();
      for (const m of diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
        for (let n = 0; n < Number(m[2] ?? 1); n++) added.add(Number(m[1]) + n);
      }
      cache.set(error.path, added);
    }
    return cache.get(error.path).has(error.start_row);
  };
}

/** Packages are installed on one side only, so their files are never part of the comparison. */
const themeErrors = (check) => check.errors.filter((e) => !/(^|\/)node_modules\//.test(e.path));

/** Text from the theme as plain table text: no Markdown, HTML, links or mentions. */
export function cell(text) {
  return String(text)
    .replace(/\s+/g, ' ')
    .replace(/[&<>|`*_[\]\\~@#]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** @param {object[]} newErrors @param {number} knownCount */
export function themeCheckSummary(newErrors, knownCount) {
  const known = `${knownCount} known error(s) from the base commit do not block.`;
  if (newErrors.length === 0) return `### Theme Check: no new errors\n\n${known}\n`;
  const rows = newErrors
    .slice(0, SUMMARY_LIMIT)
    .map((e) => `| ${cell(e.path)} | ${e.start_row ?? ''} | ${cell(`${e.check}: ${e.message}`)} |`);
  const more = newErrors.length > SUMMARY_LIMIT ? `\n… and ${newErrors.length - SUMMARY_LIMIT} more.\n` : '';
  return `### Theme Check: ${newErrors.length} new error(s)\n\n| File | Line | Message |\n| --- | --- | --- |\n${rows.join('\n')}\n${more}\n${known}\n`;
}

export function writeSummary(env, text) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  try {
    appendFileSync(env.GITHUB_STEP_SUMMARY, text);
  } catch (err) {
    console.log(`job summary not written (${err.message}).`);
  }
}

/**
 * Theme Check on the working tree against the merge base of `base` and HEAD. Fails on new
 * errors only, and always when one of the two runs gives no usable result. Both runs use
 * the Theme Check config of the working tree, so a changed config does not make old errors new.
 *
 * @param {object} options
 * @param {string} options.base - git ref or commit
 * @param {string} [options.cwd] - theme folder
 * @param {boolean} [options.quiet]
 * @param {string} [options.nodeVersion] - override process.versions.node for tests
 * @param {Parameters<typeof runThemeCheckJson>[0]['runner']} [options.runner]
 * @param {Record<string, string | undefined>} [options.env]
 * @returns {number} process exit code
 */
export function runThemeCheckAgainstBase({
  base,
  cwd = process.cwd(),
  quiet = false,
  nodeVersion = process.versions.node,
  runner,
  env = process.env,
}) {
  const fail = (message, detail = '') => {
    console.log(quiet ? `theme check: FAILED (${message})` : pc.red(`  ${message}`));
    if (detail) console.log(pc.dim(`  ${detail.trim()}`));
    writeSummary(env, `### Theme Check could not run\n\n${cell(message)}\n\nThis is not a pass. See the job log.\n`);
    return 1;
  };

  const node = parseNodeVersion(nodeVersion);
  if (!node.ok) {
    return fail(`Node.js >= ${HARNESS_MIN_NODE.major}.${HARNESS_MIN_NODE.minor} required, found v${node.version}`);
  }

  // realpath: Theme Check reports real paths, also where the temp folder is a symlink.
  const themeDir = realpathSync(cwd);
  let baseCopy;
  try {
    let mergeBase;
    try {
      mergeBase = mergeBaseOf(themeDir, base);
    } catch (err) {
      return fail(`No common commit found for base "${base}". Fetch it with its history first.`, String(err.stderr || ''));
    }

    const current = runThemeCheckJson({ cwd: themeDir, runner, strict: true });
    const currentFailure = describeThemeCheckFailure(current);
    if (currentFailure) return fail(currentFailure.message, currentFailure.detail);

    const errors = themeErrors(current);
    let newErrors = [];
    // Without errors now, nothing can be new; the base does not have to be checked.
    if (errors.length > 0) {
      baseCopy = copyOfCommit(themeDir, mergeBase);
      const baseDir = baseCopy.dir;
      rmSync(join(baseDir, CONFIG_FILE), { force: true });
      if (existsSync(join(themeDir, CONFIG_FILE))) {
        copyFileSync(join(themeDir, CONFIG_FILE), join(baseDir, CONFIG_FILE));
      }

      const before = runThemeCheckJson({ cwd: baseDir, runner, strict: true });
      const beforeFailure = describeThemeCheckFailure(before);
      if (beforeFailure) return fail(`On the base commit: ${beforeFailure.message}`, beforeFailure.detail);

      const renamed = renamedFiles(themeDir, mergeBase);
      const oldPathOf = new Map([...renamed].map(([from, to]) => [to, from]));
      const known = themeErrors(before).map((e) => ({ ...e, path: renamed.get(e.path) ?? e.path }));
      newErrors = findNewErrors(errors, known, {
        cwd: themeDir,
        isAddedLine: addedLineLookup(themeDir, mergeBase, oldPathOf),
      });
    }

    const knownCount = errors.length - newErrors.length;
    const line = `theme check: ${newErrors.length} new errors (${knownCount} known from base ${mergeBase.slice(0, 7)})`;
    console.log(quiet ? line : (newErrors.length ? pc.red : pc.green)(`  ${line}`));
    printErrors(newErrors, { quiet });
    writeSummary(env, themeCheckSummary(newErrors, knownCount));
    return newErrors.length ? 1 : 0;
  } catch (err) {
    return fail('The comparison with the base commit failed.', String(err.stderr || err.message));
  } finally {
    baseCopy?.remove();
  }
}
