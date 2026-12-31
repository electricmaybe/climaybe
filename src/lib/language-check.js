import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import pc from 'picocolors';
import { readConfig } from './config.js';
import { resolvePrBaseBranch } from './harness.js';
import { findNewErrors } from './theme-check.js';
import {
  SUMMARY_LIMIT,
  addedLineLookup,
  cell,
  copyOfCommit,
  mergeBaseOf,
  renamedFiles,
  writeSummary,
} from './theme-check-base.js';

/**
 * A finding has the shape `findNewErrors` compares: check, path and message (here: the key and
 * what is wrong). `key` and `problem` are for the reader. No finding holds a text of the theme.
 * @typedef {{ check: string, path: string, message: string, key?: string, start_row?: number, problem: string }} Finding
 */

const LOG_LIMIT = 50;
const PLURAL_FORMS = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);
/** Forms that may say the number in words ("One item"), so `{{ count }}` can be left out. */
const FORMS_WITHOUT_COUNT = new Set(['zero', 'one', 'two']);
const SAMPLE_DIRS = ['templates', 'sections', 'blocks'];

const GAP = String.raw`(?:\s|&nbsp;|<[^<>]*>)+`;
const SAMPLE_TEXT = new RegExp(String.raw`\blorem${GAP}ipsum\b|\bdolor${GAP}sit${GAP}amet\b`, 'gi');
const hasSampleText = (text) => text.search(SAMPLE_TEXT) >= 0;

const isObject = (v) => v !== null && typeof v === 'object';
const child = (node, key) => (isObject(node) && Object.hasOwn(node, key) ? node[key] : undefined);
const isPlural = (v) =>
  isObject(v) &&
  typeof v.other === 'string' &&
  Object.entries(v).every(([form, text]) => PLURAL_FORMS.has(form) && typeof text === 'string');

const JSON_STRING = String.raw`"[^"\\]*(?:\\[\s\S][^"\\]*)*"`;
const COMMENTS = new RegExp(String.raw`${JSON_STRING}|/\*[\s\S]*?\*/|//[^\n]*`, 'g');
const TRAILING_COMMAS = new RegExp(String.raw`${JSON_STRING}|,(?=\s*[}\]])`, 'g');

/** Theme JSON: may have comments and trailing commas. Returns null when it is not a JSON object. */
export function parseThemeJson(text) {
  const keepStrings = (m) => (m[0] === '"' ? m : ' ');
  try {
    const json = text.replace(/^\uFEFF/, '').replace(COMMENTS, keepStrings).replace(TRAILING_COMMAS, keepStrings);
    const data = JSON.parse(json);
    return isObject(data) && !Array.isArray(data) ? data : null;
  } catch {
    // The message of JSON.parse quotes the file, so it is not passed on.
    return null;
  }
}

const variablesOf = (text) => new Set([...text.matchAll(/\{\{-?\s*([^\s{}|]+)/g)].map((m) => m[1].replace(/-$/, '')));

/** Links in HTML, in Markdown (schema texts) and as plain addresses. */
function countLinks(text) {
  let count = 0;
  const take = (pattern) => (rest) => rest.replace(pattern, () => (count++, ' '));
  const withoutAnchors = take(/<a\s[^>]*?\bhref\s*=\s*(?:"[^"]+"|'[^']+'|[^\s"'>]+)/gi)(text).replace(/<[^>]*>/g, ' ');
  const withoutMarkdown = take(/\[[^\]]*\]\([^)]+\)/g)(withoutAnchors);
  take(/https?:\/\/\S+|\bwww\.\S+/gi)(withoutMarkdown);
  return count;
}

/** What the translation at `key` lost, compared with the default text or its plural forms. */
function lostParts(key, source, translation) {
  const forms = isObject(translation)
    ? Object.entries(translation).filter(([form, text]) => PLURAL_FORMS.has(form) && typeof text === 'string')
    : [['', String(translation)]];
  return forms.flatMap(([form, text]) => {
    const reference = String(isObject(source) ? (child(source, form) ?? source.other) : source);
    const formKey = form ? `${key}.${form}` : key;
    const has = variablesOf(text);
    const lost = [...variablesOf(reference)]
      .filter((name) => !has.has(name) && !(name === 'count' && FORMS_WITHOUT_COUNT.has(form)))
      .map((name) => ({ check: 'lost-variable', key: formKey, problem: `Variable {{ ${name} }} is missing` }));
    if (countLinks(text) < countLinks(reference)) {
      lost.push({ check: 'lost-link', key: formKey, problem: 'A link is missing' });
    }
    return lost;
  });
}

/** Gaps in one language, compared with the default language. */
function gapsIn(source, translation, prefix = '') {
  return Object.entries(source).flatMap(([name, value]) => {
    const key = prefix + name;
    const other = child(translation, name) ?? undefined;
    const missing = (k) => ({ check: 'missing-key', key: k, problem: 'Key is missing in this language' });
    if (value === null) return [];
    if (isObject(value) && !isPlural(value)) return gapsIn(value, other, `${key}.`);
    if (other === undefined) return [missing(key)];
    if (isObject(other) && typeof child(other, 'other') !== 'string') {
      // Which other plural forms a language needs differs, so only `other` is required.
      return [missing(isPlural(value) ? `${key}.other` : key), ...(isPlural(value) ? lostParts(key, value, other) : [])];
    }
    return lostParts(key, value, other);
  });
}

/** Keys that only the other language has. Extra plural forms are normal and not listed. */
function extraKeys(source, translation, prefix = '') {
  return Object.entries(translation).flatMap(([name, value]) => {
    const key = prefix + name;
    const known = child(source, name) ?? undefined;
    if (value === null) return [];
    if (isObject(value) && !isPlural(value) && !isPlural(known)) return extraKeys(known, value, `${key}.`);
    return known === undefined ? [{ check: 'extra-key', key, problem: 'Key exists only in this language' }] : [];
  });
}

const asFinding = (path, f) => ({ ...f, path, message: `${f.key ?? ''}\u0001${f.problem}` });

const languageOf = (path) => path.replace(/^.*\//, '').replace(/(\.default)?(\.schema)?\.json$/, '');

/** Files of `dir` below `folder`, relative to `dir`. Symbolic links are not followed. */
function filesIn(dir, folder, { recursive = true } = {}) {
  if (!existsSync(join(dir, folder))) return [];
  return readdirSync(join(dir, folder), { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const path = `${folder}/${entry.name}`;
      if (entry.isDirectory()) return recursive ? filesIn(dir, path) : [];
      return entry.isFile() ? [path] : [];
    });
}

/**
 * Compares every language file with the default language: shop texts, and `*.schema.json` as a
 * group of its own.
 * @param {string} dir - theme folder
 * @returns {{ gaps: Finding[], extra: Finding[], unreadable: Map<string, string>, defaultProblems: string[], notCompared: Set<string> }}
 *   `unreadable`: translations that cannot be read, with the reason. `defaultProblems`: why a whole
 *   group has nothing to compare with. `notCompared`: every translation left out for either reason
 */
export function compareLanguages(dir) {
  const gaps = [];
  const extra = [];
  const unreadable = new Map();
  const defaultProblems = [];
  const notCompared = new Set();
  const read = (path) => {
    const text = readFileSync(join(dir, path), 'utf-8');
    return { data: parseThemeJson(text), reason: text.trim() === '' ? 'empty file' : 'not valid JSON' };
  };
  const files = filesIn(dir, 'locales', { recursive: false }).filter((f) => f.endsWith('.json'));
  const isSchema = (f) => f.endsWith('.schema.json');
  for (const [name, group] of [
    ['locales/*.json', files.filter((f) => !isSchema(f))],
    ['locales/*.schema.json', files.filter(isSchema)],
  ]) {
    if (group.length === 0) continue;
    const defaults = group.filter((f) => /\.default(\.schema)?\.json$/.test(f));
    const source = defaults.length === 1 ? read(defaults[0]) : null;
    if (!source) defaultProblems.push(`${name}: ${defaults.length} default language files, expected 1`);
    else if (!source.data) defaultProblems.push(`${defaults[0]}: ${source.reason} (default language)`);
    for (const path of group.filter((f) => !defaults.includes(f))) {
      const translation = read(path);
      if (!translation.data) unreadable.set(path, translation.reason);
      if (!translation.data || !source?.data) {
        notCompared.add(path);
        continue;
      }
      gaps.push(...gapsIn(source.data, translation.data).map((f) => asFinding(path, f)));
      extra.push(...extraKeys(source.data, translation.data).map((f) => asFinding(path, f)));
    }
  }
  return { gaps, extra, unreadable, defaultProblems, notCompared };
}

/** Liquid without comments, documentation and HTML comments. Line numbers stay the same. */
const withoutComments = (liquid) =>
  liquid.replace(
    /\{%-?\s*(comment|doc)\s*-?%\}[\s\S]*?\{%-?\s*end\1\s*-?%\}|\{%-?\s*#[\s\S]*?%\}|<!--[\s\S]*?-->/g,
    (m) => m.replace(/[^\n]/g, ' ')
  );

function sampleKeys(node, prefix = '') {
  return Object.entries(node).flatMap(([name, value]) => {
    const key = prefix + name;
    if (isObject(value)) return sampleKeys(value, `${key}.`);
    return typeof value === 'string' && hasSampleText(value) ? [key] : [];
  });
}

function sampleLines(text) {
  const rows = [...text.matchAll(SAMPLE_TEXT)].map((m) => text.slice(0, m.index).split('\n').length);
  return [...new Set(rows)];
}

/**
 * Lorem ipsum in templates, sections, blocks (with their schema) and language files, also below
 * `stores/<alias>/`. JSON files are read by key; Liquid files, and JSON that cannot be read, by line.
 * @param {string} dir - theme folder
 * @returns {Map<string, { byKey: Finding[] | null, byLine: Finding[] }>} per file with sample text
 */
export function findSampleText(dir) {
  const stores = existsSync(join(dir, 'stores'))
    ? readdirSync(join(dir, 'stores'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => `stores/${e.name}/`)
    : [];
  const folders = ['locales', ...['', ...stores].flatMap((prefix) => SAMPLE_DIRS.map((d) => prefix + d))];
  const problem = 'Sample text (lorem ipsum)';
  const found = new Map();
  for (const path of folders.flatMap((f) => filesIn(dir, f)).filter((f) => /\.(json|liquid)$/.test(f))) {
    const raw = readFileSync(join(dir, path), 'utf-8');
    const isJson = path.endsWith('.json');
    const text = isJson ? raw : withoutComments(raw);
    const data = isJson && hasSampleText(text) ? parseThemeJson(text) : null;
    const byLine = sampleLines(text).map((start_row) => asFinding(path, { check: 'sample-text', problem, start_row }));
    const byKey = data && sampleKeys(data).map((key) => asFinding(path, { check: 'sample-text', key, problem }));
    if (byLine.length > 0) found.set(path, { byKey, byLine });
  }
  return found;
}

/** Sample text of both sides, per file read the same way (by key, or by line). */
function sampleTextOnBothSides(themeDir, baseDir, newPathOf) {
  const now = findSampleText(themeDir);
  const before = new Map([...findSampleText(baseDir)].map(([path, found]) => [newPathOf(path), found]));
  const current = [];
  const known = [];
  for (const [path, found] of now) {
    const old = before.get(path);
    const way = found.byKey && (!old || old.byKey) ? 'byKey' : 'byLine';
    current.push(...found[way]);
    if (old) known.push(...old[way].map((f) => ({ ...f, path })));
  }
  return { current, known };
}

const where = (f) => f.key ?? `line ${f.start_row}`;
const oneLine = (text) => String(text).replace(/\s+/g, ' ');

function table(findings) {
  const rows = findings.slice(0, SUMMARY_LIMIT).map((f) => `| ${cell(f.path)} | ${cell(where(f))} | ${cell(f.problem)} |`);
  const more = findings.length > SUMMARY_LIMIT ? `\n… and ${findings.length - SUMMARY_LIMIT} more.\n` : '';
  return `| File | Key or line | Problem |\n| --- | --- | --- |\n${rows.join('\n')}\n${more}`;
}

const countPerFile = (findings) => {
  const counts = new Map();
  for (const f of findings) counts.set(f.path, (counts.get(f.path) ?? 0) + 1);
  return [...counts];
};

/** @param {Finding[]} blocking @param {Finding[]} reported @param {string[]} notes */
export function languageSummary(blocking, reported, notes = []) {
  const parts = [`### Language check: ${blocking.length === 0 ? 'nothing new' : `${blocking.length} new problem(s)`}\n`];
  if (blocking.length > 0) parts.push(table(blocking));
  if (notes.length > 0) parts.push(`${notes.map((n) => `- ${cell(n)}`).join('\n')}\n`);
  if (reported.length > 0) {
    const files = countPerFile(reported).map(([path, n]) => `- ${cell(path)}: ${n}`);
    parts.push(
      `${reported.length} other finding(s) do not block: they are old, in a language that is not maintained, or a key that only one language has.\n`,
      `${files.join('\n')}\n`,
      `<details><summary>Files and keys</summary>\n\n${table(reported)}\n</details>\n`
    );
  }
  return `${parts.join('\n')}\n`;
}

function printFindings(findings, color) {
  for (const f of findings.slice(0, LOG_LIMIT)) {
    console.log(color(`    - ${oneLine(`${f.path} › ${where(f)}: ${f.problem}`)}`));
  }
  if (findings.length > LOG_LIMIT) console.log(pc.dim(`    … and ${findings.length - LOG_LIMIT} more`));
}

/**
 * Compares the languages in the working tree and looks for sample text. Fails only on what the
 * merge base of `base` and HEAD does not have. A language file that cannot be read fails too, unless
 * the merge base could not read it either. A problem with a default language file always fails.
 *
 * @param {object} [options]
 * @param {string} [options.base] - git ref or commit (default: `origin/<base_branch>`)
 * @param {string} [options.cwd] - theme folder
 * @param {Record<string, string | undefined>} [options.env]
 * @returns {number} process exit code
 */
export function runLanguageCheck({ base, cwd = process.cwd(), env = process.env } = {}) {
  const fail = (message, details = []) => {
    console.log(pc.red(`  language check: FAILED (${message})`));
    for (const d of details) console.log(`    - ${oneLine(d)}`);
    const list = details.map((d) => `- ${cell(d)}\n`).join('');
    writeSummary(env, `### Language check could not run\n\n${cell(message)}\n\n${list}\nThis is not a pass.\n`);
    return 1;
  };

  const themeDir = realpathSync(cwd);
  let baseCopy;
  try {
    const config = readConfig(themeDir) ?? {};
    const notMaintained = config.languages_not_maintained ?? [];
    if (!Array.isArray(notMaintained) || !notMaintained.every((l) => typeof l === 'string')) {
      return fail('languages_not_maintained in climaybe.config.json must be a list, for example ["fr", "pt-BR"]');
    }
    const skipped = new Set(notMaintained.map((l) => l.toLowerCase()));
    const isMaintained = (path) => !skipped.has(languageOf(path).toLowerCase());

    const ref = base ?? `origin/${resolvePrBaseBranch(themeDir, config)}`;
    let mergeBase;
    try {
      mergeBase = mergeBaseOf(themeDir, ref);
    } catch {
      return fail(`No common commit found for base "${ref}". Fetch it with its history first.`);
    }

    const now = compareLanguages(themeDir);
    baseCopy = copyOfCommit(themeDir, mergeBase);
    const renamed = renamedFiles(themeDir, mergeBase);
    const newPathOf = (path) => renamed.get(path) ?? path;
    const before = compareLanguages(baseCopy.dir);

    const describe = ([path, reason]) => `${path}: ${reason}`;
    const unreadableBefore = new Set([...before.unreadable.keys()].map(newPathOf));
    const newlyUnreadable = [...now.unreadable].filter(([path]) => isMaintained(path) && !unreadableBefore.has(path));
    // Without its default language nothing in a group can be compared, so that is never an old gap.
    const problems = [...now.defaultProblems, ...newlyUnreadable.map(describe)];
    if (problems.length > 0) return fail('Language files could not be compared', problems);

    const unknownBefore = new Set([...before.notCompared].map(newPathOf));
    const samples = sampleTextOnBothSides(themeDir, baseCopy.dir, newPathOf);

    const gaps = now.gaps.filter((f) => isMaintained(f.path) && !unknownBefore.has(f.path));
    const current = [...gaps, ...samples.current];
    const known = [...before.gaps.map((f) => ({ ...f, path: newPathOf(f.path) })), ...samples.known];
    const oldPathOf = new Map([...renamed].map(([from, to]) => [to, from]));
    const blocking = findNewErrors(current, known, {
      cwd: themeDir,
      isAddedLine: addedLineLookup(themeDir, mergeBase, oldPathOf),
    });
    const isNew = new Set(blocking);
    const reported = [...now.gaps, ...samples.current, ...now.extra].filter((f) => !isNew.has(f));
    const notes = [
      ...[...now.unreadable].map((entry) => {
        const why = unreadableBefore.has(entry[0]) ? 'already unreadable in the base commit' : 'language is not maintained';
        return `Not compared (${why}): ${describe(entry)}`;
      }),
      ...(now.gaps.some((f) => unknownBefore.has(f.path))
        ? [`The base commit could not be read for ${[...unknownBefore].join(', ')}, so gaps there count as old.`]
        : []),
    ];

    console.log(
      (blocking.length ? pc.red : pc.green)(
        `  language check: ${blocking.length} new problem(s), ${reported.length} that do not block (base ${mergeBase.slice(0, 7)})`
      )
    );
    printFindings(blocking, pc.red);
    for (const note of notes) console.log(pc.yellow(`  ${oneLine(note)}`));
    if (reported.length > 0) {
      console.log(pc.dim('  Not blocking (old, language not maintained, or key only in one language):'));
      printFindings(reported, pc.dim);
    }
    writeSummary(env, languageSummary(blocking, reported, notes));
    return blocking.length ? 1 : 0;
  } catch (err) {
    return fail('The comparison with the base commit failed.', [String(err.stderr || err.message)]);
  } finally {
    baseCopy?.remove();
  }
}
