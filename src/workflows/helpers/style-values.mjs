#!/usr/bin/env node
// climaybe — "Style values" check: stops new arbitrary Tailwind values in theme code.
// Managed by climaybe: installed and updated with the build workflows
// (`climaybe update-workflows`), removed with them. Do not edit in the theme repo.
//
// Order for any size, color, gap or other style value (tailwindcss-rules.mdc):
//   1. the theme's own token class from `_styles/`
//   2. else the default Tailwind class (`gap-y-2`)
//   3. an arbitrary value (`gap-y-[8px]`) only if neither exists, with a reason.
//
// Usage (in CI and locally, before a push):
//   node .github/climaybe/style-values.mjs --base origin/staging [--head HEAD] [--root .]
//
// What it checks: the lines added between the merge base of --base and --head in
// `*.liquid`, `_scripts/**/*.js` and `_styles/**/*.css` (only `@apply` lines). Never
// `assets/` (compiled). It fails only when the PR raises the count of an arbitrary value
// in a file: a moved or re-indented line is not new.
//
// Allowed without a reason: values with `env()` or `calc()`, and selector variants
// (`data-[…]`, `has-[…]`, `aria-[…]`, `group-*`, `peer-*`, `supports-[…]`, `[&…]:`).
// The value behind such a variant is still checked.
// Allowed with a reason: `arbitrary-ok: <reason>` in a comment on the same line or the
// line directly above. An empty reason does not count.
//
// Suggestions: first the theme's own classes (`@utility`, plain classes and `@theme`
// values in `_styles/`), then Tailwind's `canonicalizeCandidates` from the theme's own
// installed `tailwindcss` (`__unstable__loadDesignSystem`, rem 16). If Tailwind cannot be
// loaded, the values are still listed and the check still fails.
//
// Safe by design: plain Node, no dependencies, git runs without a shell, no network,
// no token. `@plugin` and `@config` modules of the theme are never run.
// Output: the job log, error annotations and the job summary ($GITHUB_STEP_SUMMARY).
// Exit codes: 0 = no new arbitrary value, 1 = new values found or the check could not run.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const NO_MATCH =
  'No token or default class has this value. Check the design first. If it is right, add a reason.';
export const PX_NOTE = 'same at 16 px root size, check the look';
export const MARKER = 'arbitrary-ok:';

const MAX_FILE_BYTES = 1024 * 1024;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Files

/** True for the files this check reads. Paths use "/" (git). */
export function isCheckedFile(path) {
  if (typeof path !== 'string' || !path) return false;
  if (path.startsWith('assets/') || path.includes('/node_modules/') || path.startsWith('node_modules/')) return false;
  if (path.endsWith('.liquid')) return true;
  if (path.startsWith('_scripts/') && path.endsWith('.js')) return true;
  if (path.startsWith('_styles/') && path.endsWith('.css')) return true;
  return false;
}

const kindOf = (path) => (path.endsWith('.css') ? 'css' : path.endsWith('.js') ? 'js' : 'liquid');

// ---------------------------------------------------------------------------
// Tokens and arbitrary values

const SEPARATORS = new Set([' ', '\t', '\r', '\n', '"', "'", '`', '<', '>', '{', '}', '(', ')', '=', ',', ';']);

/** Class-like tokens of one line: [{ text, col }]. Brackets may hold quotes and commas. */
export function tokensOf(line) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    if (SEPARATORS.has(line[i])) {
      i++;
      continue;
    }
    const start = i;
    let depth = 0;
    let balanced = true;
    while (i < line.length) {
      const c = line[i];
      if (c === '[') depth++;
      else if (c === ']') {
        if (depth === 0) {
          balanced = false;
        } else depth--;
      } else if (depth > 0 && /\s/.test(c)) break;
      else if (depth === 0 && SEPARATORS.has(c)) break;
      i++;
    }
    if (depth !== 0) balanced = false;
    if (balanced && i > start) out.push({ text: line.slice(start, i), col: start });
    if (i === start) i++;
  }
  return out;
}

/** Splits `a:b:[&>x]:c` at the colons outside brackets and parentheses. */
function splitVariants(token) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const c of token) {
    if (c === '[' || c === '(') depth++;
    else if (c === ']' || c === ')') depth--;
    if (c === ':' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += c;
  }
  parts.push(cur);
  return parts;
}

const UTILITY_ARBITRARY = /^(-?)([a-z][a-z0-9-]*?)-\[(.+)\](\/[\w.%-]+|\/\[[^\]]+\])?$/;
const PROPERTY_ARBITRARY = /^\[([a-z-]+):(.+)\]$/;
const MODIFIER_ARBITRARY = /^(-?)([a-z][a-z0-9-]*)\/\[(.+)\]$/;
// min-[…] / max-[…] are breakpoint values, not selectors: they are checked.
const VALUE_VARIANT = /^(min|max)-\[(.+)\]$/;

/** Values that are allowed without a reason. */
export function isExemptValue(value) {
  return /\b(?:env|calc)\(/i.test(value);
}

/**
 * The arbitrary values in one class token. Variants that are selectors are skipped;
 * the utility behind them is checked.
 * Returns [{ token, utility, variants, important, value, key }].
 */
export function arbitraryValuesInToken(token) {
  if (!token.includes('[')) return [];
  const parts = splitVariants(token);
  if (parts.some((p) => p === '')) return [];
  let utility = parts.pop();
  const variants = parts;
  // '!w-4' (prefix, v3 style) or 'w-4!' (suffix, v4 style): the suggestion keeps the same style.
  let important = '';
  if (utility.startsWith('!')) {
    important = 'prefix';
    utility = utility.slice(1);
  } else if (utility.endsWith('!')) {
    important = 'suffix';
    utility = utility.slice(0, -1);
  }
  const out = [];
  let m = utility.match(UTILITY_ARBITRARY);
  let value = null;
  if (m) value = m[3];
  else if ((m = utility.match(PROPERTY_ARBITRARY))) value = `${m[1]}:${m[2]}`;
  else if ((m = utility.match(MODIFIER_ARBITRARY))) value = m[3];
  if (value !== null && !isExemptValue(value)) {
    // Key: variants + utility (not the "!"): `lg:gap-y-[8px]` is another value than `gap-y-[8px]`.
    out.push({ token, utility, variants, important, value, key: [...variants, utility].join(':') });
  }
  for (const v of variants) {
    const vm = v.match(VALUE_VARIANT);
    if (vm && !isExemptValue(vm[2])) {
      out.push({ token, utility: v, variants: [], important: '', value: vm[2], key: `${v}:` });
      // Breakpoint values are reported once per token, under the variant.
    }
  }
  return out;
}

/** The text of a line that holds classes: for CSS only what follows `@apply`. */
function classTextOf(line, kind) {
  if (kind !== 'css') return line;
  const at = line.indexOf('@apply');
  if (at < 0) return '';
  const rest = line.slice(at + '@apply'.length);
  const end = rest.indexOf(';');
  return end < 0 ? rest : rest.slice(0, end);
}

/** `arbitrary-ok:` on a line: null, or { reason } (reason may be ''). */
export function markerOf(line) {
  const at = line.indexOf(MARKER);
  if (at < 0) return null;
  let reason = line.slice(at + MARKER.length);
  reason = reason
    .replace(/\{%-?\s*endcomment\s*-?%\}.*$/i, '')
    .replace(/-?%\}.*$/, '')
    .replace(/-->.*$/, '')
    .replace(/\*\/.*$/, '')
    .trim();
  return { reason };
}

function valuesInLine(line, kind) {
  const text = classTextOf(line, kind);
  if (!text || !text.includes('[')) return [];
  const found = [];
  for (const t of tokensOf(text)) found.push(...arbitraryValuesInToken(t.text));
  return found;
}

const lineHasValues = (line, kind) => valuesInLine(line, kind).length > 0;

/**
 * All arbitrary values in a file, with line numbers (1-based).
 * Returns [{ line, key, token, value, utility, variants, important, reason, emptyReason }].
 * `reason` set = allowed by a comment; it is not counted.
 */
export function scanContent(content, kind) {
  const lines = content.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const found = valuesInLine(lines[i], kind);
    if (!found.length) continue;
    // The line above counts only when it holds no arbitrary value of its own.
    const above = i > 0 && !lineHasValues(lines[i - 1], kind) ? markerOf(lines[i - 1]) : null;
    const marker = markerOf(lines[i]) ?? above;
    const reason = marker && /[\p{L}\p{N}]/u.test(marker.reason) ? marker.reason : '';
    for (const f of found) {
      out.push({ ...f, line: i + 1, reason, emptyReason: Boolean(marker) && !reason });
    }
  }
  return out;
}

/** Counts of the values that need a reason and have none, per key. */
export function countValues(scan) {
  const counts = new Map();
  for (const s of scan) {
    if (s.reason) continue;
    counts.set(s.key, (counts.get(s.key) ?? 0) + 1);
  }
  return counts;
}

/**
 * The values a change adds to one file.
 * base/head: file text ('' when the file is new); added: Set of added line numbers in head.
 */
export function newValuesInFile({ path, base, head, added }) {
  const kind = kindOf(path);
  const before = countValues(scanContent(base, kind));
  const headScan = scanContent(head, kind);
  const after = countValues(headScan);
  const findings = [];
  for (const [key, n] of after) {
    const was = before.get(key) ?? 0;
    if (n <= was) continue;
    const open = headScan.filter((s) => s.key === key && !s.reason);
    let shown = open.filter((s) => added.has(s.line));
    if (!shown.length) shown = open;
    for (const s of shown) findings.push({ ...s, path, before: was, after: n });
  }
  findings.sort((a, b) => a.line - b.line);
  return findings;
}

// ---------------------------------------------------------------------------
// Git (never through a shell)

function git(root, args) {
  return execFileSync('git', ['--literal-pathspecs', '-c', 'core.quotepath=off', ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitOk(root, args) {
  try {
    git(root, args);
    return true;
  } catch {
    return false;
  }
}

function showFile(root, rev, path) {
  try {
    const size = Number(git(root, ['cat-file', '-s', `${rev}:${path}`]).trim());
    if (!Number.isFinite(size) || size > MAX_FILE_BYTES) return '';
    return git(root, ['show', `${rev}:${path}`]);
  } catch {
    return '';
  }
}

/** Changed files from `git diff -z --name-status -M`: [{ status, path, oldPath }]. */
export function parseNameStatus(out) {
  const parts = out.split('\0');
  const files = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (!status) continue;
    if (status[0] === 'R' || status[0] === 'C') {
      const oldPath = parts[i++];
      const path = parts[i++];
      files.push({ status: status[0], path, oldPath });
    } else {
      const path = parts[i++];
      files.push({ status: status[0], path, oldPath: path });
    }
  }
  return files;
}

/** Added line numbers in the new file, from `git diff -U0` hunks. */
export function addedLinesFromDiff(diff) {
  const added = new Set();
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let n = 0; n < count; n++) added.add(start + n);
  }
  return added;
}

/** The files to check between the merge base and head: [{ path, base, head, added }]. */
export function changedFiles(root, baseRef, headRef) {
  const mergeBase = git(root, ['merge-base', baseRef, headRef]).trim();
  const list = parseNameStatus(
    git(root, ['diff', '--no-color', '--no-ext-diff', '-z', '--name-status', '-M', mergeBase, headRef]),
  );
  const out = [];
  for (const f of list) {
    if (f.status === 'D') continue;
    if (!isCheckedFile(f.path)) continue;
    const base = f.status === 'A' ? '' : showFile(root, mergeBase, f.oldPath);
    const head = showFile(root, headRef, f.path);
    const paths = f.oldPath !== f.path ? [f.oldPath, f.path] : [f.path];
    const diff = git(root, ['diff', '--no-color', '--no-ext-diff', '-U0', '-M', mergeBase, headRef, '--', ...paths]);
    out.push({ path: f.path, base, head, added: addedLinesFromDiff(diff) });
  }
  return { mergeBase, files: out };
}

// ---------------------------------------------------------------------------
// Theme CSS: own tokens

function listCss(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) listCss(p, out);
    else if (name.endsWith('.css') && st.size <= MAX_FILE_BYTES) out.push(p);
  }
  return out;
}

const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** Declarations `prop: value;` of a rule body (no nested rules). Later ones win. */
export function declarationsOf(body) {
  const decls = new Map();
  for (const part of body.split(';')) {
    const m = part.match(/^\s*([a-zA-Z-][\w-]*)\s*:\s*([\s\S]+?)\s*$/);
    if (!m) continue;
    decls.set(m[1].toLowerCase(), m[2].replace(/\s*!important\s*$/i, ''));
  }
  return decls;
}

/**
 * The theme's own names from `_styles/`:
 * { utilities: [name], classes: [{ name, decls }], themeVars: [name] }.
 */
export function readOwnTokens(root) {
  const utilities = new Set();
  const classes = [];
  const themeVars = new Set();
  for (const file of listCss(join(root, '_styles'))) {
    const css = stripComments(readFileSync(file, 'utf8'));
    for (const m of css.matchAll(/@theme\b[^{]*\{([^}]*)\}/g)) {
      for (const v of m[1].matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) themeVars.add(v[1]);
    }
    for (const m of css.matchAll(/@utility\s+([a-zA-Z_][\w-]*)\s*\{/g)) utilities.add(m[1]);
    for (const m of css.matchAll(/(?:^|[\s,}])\.([a-zA-Z_][\w-]*)\s*\{([^{}]*)\}/g)) {
      const decls = declarationsOf(m[2]);
      if (decls.size) classes.push({ name: m[1], decls });
    }
  }
  return { utilities: [...utilities], classes, themeVars: [...themeVars] };
}

// ---------------------------------------------------------------------------
// Tailwind (the theme's own install)

function packageCss(id, fromDir) {
  const m = id.match(/^((?:@[^/]+\/)?[^/]+)(\/.*)?$/);
  if (!m) throw new Error(`cannot resolve ${id}`);
  const req = createRequire(join(fromDir, 'noop.js'));
  const pkgJson = req.resolve(`${m[1]}/package.json`);
  const pkgDir = dirname(pkgJson);
  const pkg = JSON.parse(readFileSync(pkgJson, 'utf8'));
  const sub = m[2] ? `.${m[2]}` : '.';
  const exp = pkg.exports && (typeof pkg.exports === 'string' && sub === '.' ? pkg.exports : pkg.exports[sub]);
  let rel = null;
  if (typeof exp === 'string') rel = exp;
  else if (exp && typeof exp === 'object') rel = exp.style ?? (typeof exp.default === 'string' && exp.default.endsWith('.css') ? exp.default : null);
  if (!rel && sub === '.') rel = pkg.style ?? 'index.css';
  if (!rel) rel = sub;
  return join(pkgDir, rel);
}

/**
 * Loads Tailwind's design system from the theme's own `tailwindcss` and its CSS entry.
 * Returns { ds } or { error }. Never throws.
 */
export async function loadDesignSystem(root) {
  try {
    const entry = ['_styles/main.css', '_styles/critical.css'].map((p) => join(root, p)).find((p) => existsSync(p));
    if (!entry) return { error: 'no _styles/main.css' };
    const req = createRequire(join(resolve(root), 'noop.js'));
    let modPath;
    try {
      modPath = req.resolve('tailwindcss');
    } catch {
      return { error: 'tailwindcss is not installed in this repository (npm ci)' };
    }
    const mod = await import(pathToFileURL(modPath).href);
    const load = mod.__unstable__loadDesignSystem ?? mod.default?.__unstable__loadDesignSystem;
    if (typeof load !== 'function') return { error: 'this tailwindcss has no __unstable__loadDesignSystem' };
    const css = readFileSync(entry, 'utf8');
    const ds = await load(css, {
      base: dirname(entry),
      loadStylesheet: async (id, base) => {
        const path = id.startsWith('.') || id.startsWith('/') ? resolve(base, id) : packageCss(id, base);
        return { path, base: dirname(path), content: readFileSync(path, 'utf8') };
      },
      // Theme plugins and JS configs are never run: they are not needed for values.
      loadModule: async (id, base, hint) => ({ path: id, base, module: hint === 'config' ? {} : () => {} }),
    });
    if (typeof ds?.canonicalizeCandidates !== 'function' || typeof ds?.candidatesToCss !== 'function') {
      return { error: 'this tailwindcss has no canonicalizeCandidates' };
    }
    return { ds };
  } catch (e) {
    return { error: `Tailwind could not be loaded (${String(e?.message ?? e).split('\n')[0].slice(0, 200)})` };
  }
}

// ---------------------------------------------------------------------------
// Value comparison

function toPx(num, unit) {
  if (unit === 'rem' || unit === 'em') return `${+(num * 16).toFixed(4)}px`;
  if (unit === 'px') return `${+num.toFixed(4)}px`;
  return `${+num.toFixed(4)}${unit}`;
}

/** Normalised CSS value: var() resolved through the theme, simple calc() evaluated, rem → px. */
export function normalizeValue(value, resolveVar = () => null, depth = 0) {
  let v = String(value).trim().toLowerCase().replace(/\s+/g, ' ');
  if (depth > 8) return v;
  v = v.replace(/--spacing\(\s*(-?[\d.]+)\s*\)/g, 'calc(var(--spacing) * $1)');
  v = v.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/g, (all, name, fallback) => {
    const r = resolveVar(name);
    if (r != null) return normalizeValue(r, resolveVar, depth + 1);
    return fallback != null ? normalizeValue(fallback, resolveVar, depth + 1) : all;
  });
  v = v.replace(/calc\(\s*(-?[\d.]+)(px|rem|em|%|vw|vh|)?\s*\*\s*(-?[\d.]+)(px|rem|em|%|vw|vh|)?\s*\)/g, (all, a, ua = '', b, ub = '') => {
    if (ua && ub) return all;
    return toPx(Number(a) * Number(b), ua || ub);
  });
  v = v.replace(/(-?\d*\.?\d+)(rem|px)\b/g, (all, n, unit) => toPx(Number(n), unit));
  v = v.replace(/(^|[\s(,])-?0px\b/g, '$10');
  return v;
}

/** Declarations of the first rule in compiled CSS, without `--tw-*` and `@property`. */
export function declarationsFromCss(css) {
  if (!css) return null;
  const decls = new Map();
  const cleaned = stripComments(css).replace(/@property[^{]*\{[^}]*\}/g, '');
  // Innermost blocks hold the declarations (rules may be nested in @media / @supports).
  for (const m of cleaned.matchAll(/\{([^{}]*)\}/g)) {
    for (const [k, val] of declarationsOf(m[1])) {
      if (k.startsWith('--tw-')) continue;
      decls.set(k, val);
    }
  }
  return decls.size ? decls : null;
}

function sameDecls(a, b, resolveVar) {
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (!b.has(k)) return false;
    if (normalizeValue(v, resolveVar) !== normalizeValue(b.get(k), resolveVar)) return false;
  }
  return true;
}

/** A numeric class step other than a whole or half step (`h-38.25`). */
export function isOddStep(cls) {
  for (const m of cls.matchAll(/-(\d+)\.(\d+)(?=$|[/!:])/g)) {
    if (m[2] !== '5') return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Suggestions

/**
 * Builds a function that suggests a class for one finding.
 * Returns (finding) => { cls, source: 'own' | 'tailwind' | null, pxNote, missing }.
 */
export function makeSuggester({ ds, own, error }) {
  if (!ds) return () => ({ cls: null, source: null, pxNote: false, missing: error || 'Tailwind is not loaded' });
  const resolveVar = (name) => {
    try {
      return ds.resolveThemeValue(name) ?? null;
    } catch {
      return null;
    }
  };
  const cssOf = (cls) => {
    try {
      return ds.candidatesToCss([cls])[0] ?? null;
    } catch {
      return null;
    }
  };
  const declsCache = new Map();
  const declsOf = (cls) => {
    if (!declsCache.has(cls)) declsCache.set(cls, declarationsFromCss(cssOf(cls)));
    return declsCache.get(cls);
  };

  const themeSuffixes = [];
  for (const name of own.themeVars) {
    const segs = name.slice(2).split('-');
    for (let i = 1; i < segs.length; i++) themeSuffixes.push(segs.slice(i).join('-'));
  }

  const ownFor = (f) => {
    const want = declsOf(f.utility);
    if (!want) return null;
    for (const name of own.utilities) {
      if (sameDecls(want, declsOf(name), resolveVar)) return name;
    }
    for (const c of own.classes) {
      if (sameDecls(want, c.decls, resolveVar)) return c.name;
    }
    const m = f.utility.match(UTILITY_ARBITRARY);
    if (m) {
      for (const suffix of themeSuffixes) {
        const cls = `${m[1]}${m[2]}-${suffix}`;
        if (sameDecls(want, declsOf(cls), resolveVar)) return cls;
      }
    }
    return null;
  };

  const tailwindFor = (f) => {
    let out;
    try {
      out = ds.canonicalizeCandidates([f.utility], { rem: 16 })?.[0];
    } catch {
      return null;
    }
    if (!out || out === f.utility || out.includes('[')) return null;
    return out.replace(/^!|!$/g, '');
  };

  return (f) => {
    if (f.key.endsWith(':')) return { cls: null, source: null, pxNote: false, missing: '' };
    let cls = ownFor(f);
    let source = cls ? 'own' : null;
    if (!cls) {
      cls = tailwindFor(f);
      if (cls) source = 'tailwind';
    }
    if (cls && isOddStep(cls)) {
      cls = null;
      source = null;
    }
    if (!cls) return { cls: null, source: null, pxNote: false, missing: '' };
    const util = f.important === 'prefix' ? `!${cls}` : f.important === 'suffix' ? `${cls}!` : cls;
    const full = [...f.variants, util].join(':');
    const plain = own.classes.find((c) => c.name === cls);
    const clsCss = cssOf(cls) ?? (plain ? [...plain.decls.values()].join(';') : '');
    const pxNote = /\d(?:\.\d+)?px\b/i.test(f.value) && !/\dpx\b/.test(clsCss);
    return { cls: full, source, pxNote, missing: '' };
  };
}

/** One message line for a finding. */
export function messageFor(f, s) {
  const parts = [];
  if (s.cls) {
    parts.push(`Use \`${s.cls}\` (${s.source === 'own' ? "the theme's own class" : 'default Tailwind class'})${s.pxNote ? `, ${PX_NOTE}` : ''}.`);
  } else if (s.missing) {
    parts.push(`No suggestion: ${s.missing}.`);
  } else {
    parts.push(NO_MATCH);
  }
  if (f.emptyReason) parts.push('The `arbitrary-ok:` reason is empty.');
  return parts.join(' ');
}

// ---------------------------------------------------------------------------
// Output

const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProp = (s) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
const cell = (s) => String(s).replace(/[|\\`<>]/g, (c) => `\\${c}`).replace(/\r?\n/g, ' ');

export function summaryMarkdown(results, note) {
  const lines = ['## Style values', ''];
  if (!results.length) {
    lines.push('No new arbitrary values. ✅');
  } else {
    lines.push(`${results.length} new arbitrary value(s). Use the theme's token class or a default Tailwind class, or add \`arbitrary-ok: <reason>\` in a comment on the same line or the line above.`, '');
    lines.push('| File | Line | Value | Suggestion |', '|---|---|---|---|');
    for (const r of results) lines.push(`| ${cell(r.path)} | ${r.line} | ${cell(r.token)} | ${cell(r.message)} |`);
  }
  if (note) lines.push('', `> ${cell(note)}`);
  lines.push('', 'Rule: `tailwindcss-rules.mdc` (own token → default Tailwind class → arbitrary value with a reason).', '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main

function parseArgs(argv) {
  const opts = { base: null, head: 'HEAD', root: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--base') opts.base = next();
    else if (a === '--head') opts.head = next();
    else if (a === '--root') opts.root = resolve(next());
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown option ${a}`);
  }
  return opts;
}

function defaultBase(root) {
  for (const ref of ['origin/staging', 'origin/main']) {
    if (gitOk(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) return ref;
  }
  return null;
}

export async function run(argv = process.argv.slice(2), { log = console.log, env = process.env } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    log(`style-values: ${e.message}`);
    return 1;
  }
  if (opts.help) {
    log('Usage: node .github/climaybe/style-values.mjs --base <ref> [--head <ref>] [--root <dir>]');
    return 0;
  }
  const root = opts.root;
  const base = opts.base ?? defaultBase(root);
  if (!base) {
    log('style-values: no base branch found. Pass --base, for example --base origin/staging.');
    return 1;
  }
  for (const ref of [base, opts.head]) {
    if (!/^[\w./@^~-]+$/.test(ref) || ref.startsWith('-')) {
      log(`style-values: not a valid git ref: ${ref}`);
      return 1;
    }
  }

  let changed;
  try {
    changed = changedFiles(root, base, opts.head);
  } catch (e) {
    log(`style-values: git failed, the check could not run (${String(e?.stderr || e?.message || e).trim().split('\n')[0]}).`);
    return 1;
  }

  const findings = changed.files.flatMap((f) => newValuesInFile(f));
  let note = '';
  let results = [];
  if (findings.length) {
    const loaded = await loadDesignSystem(root);
    let own = { utilities: [], classes: [], themeVars: [] };
    try {
      own = readOwnTokens(root);
    } catch {
      /* own tokens are optional */
    }
    if (loaded.error) note = `Suggestions are missing: ${loaded.error}. The new values are still listed.`;
    const suggest = makeSuggester({ ds: loaded.ds, own, error: loaded.error });
    results = findings.map((f) => {
      let s;
      try {
        s = suggest(f);
      } catch {
        s = { cls: null, source: null, pxNote: false, missing: 'the suggestion failed' };
      }
      return { ...f, suggestion: s, message: messageFor(f, s) };
    });
  }

  log(`style-values: ${changed.files.length} checked file(s) changed since ${base} (merge base ${changed.mergeBase.slice(0, 12)}).`);
  if (note) log(`style-values: ${note}`);
  for (const r of results) {
    log(`${r.path}:${r.line}  ${r.token}  (in this file: ${r.before} → ${r.after})  ${r.message}`);
    if (env.GITHUB_ACTIONS === 'true') {
      log(`::error file=${escapeProp(r.path)},line=${r.line},title=${escapeProp('New arbitrary value')}::${escapeData(`${r.token}: ${r.message}`)}`);
    }
  }
  if (!results.length) log('style-values: no new arbitrary values.');
  else log(`style-values: ${results.length} new arbitrary value(s). See tailwindcss-rules.mdc.`);

  if (env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(env.GITHUB_STEP_SUMMARY, summaryMarkdown(results, note));
    } catch {
      /* the log has everything */
    }
  }
  return results.length ? 1 : 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  run().then(
    (code) => process.exit(code),
    (e) => {
      console.log(`style-values: the check failed to run (${e?.message ?? e}).`);
      process.exit(1);
    },
  );
}
