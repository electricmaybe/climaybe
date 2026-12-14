#!/usr/bin/env node
// climaybe — "Look here" helper for the PR preview comment.
// Managed by climaybe: installed and updated with the preview workflows
// (`climaybe update-workflows`), removed with them. Do not edit in the theme repo.
//
// Finds the pages a PR changed, per store, and writes one JSON file per store:
//   <LOOK_HERE_OUT>/look-here-<alias>.json
//   { version: 1, alias, domain, links: [{ path, label, what, needs, domain?, source }] }
// The preview publish step adds that data to its fragment-*.json and
// reusable-comment-on-pr.yml renders it as "Look here (<alias>)" lines.
//
// Sources, per store:
//   1. A ```look-here block in the PR description (read through the GitHub API at run time):
//        store-a | /pages/contact?view=quick-order | The heading is now translated | Only with a B2B login
//        store-a@example.com | /products/sample | New stock line under the price |
//   2. Fallback: the changed files of the PR (templates, sections, snippets, blocks).
//
// Runs WITHOUT store secrets. Plain Node, no dependencies. Never fails the job:
// on any error it writes nothing and exits 0, so the preview works as before.
//
// Environment:
//   LOOK_HERE_TARGETS   JSON array of { alias } (or one alias string)
//   LOOK_HERE_OUT       output directory
//   PR_NUMBER           pull request number
//   GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_API_URL  (read the PR body and file list)
//   LOOK_HERE_PR_JSON   optional local file { body, files: [{ filename, status }] } instead of the API

import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MAX_LINKS_PER_STORE = 3;
export const MAX_PATH_LENGTH = 200;
export const MAX_TEXT_LENGTH = 140;

const SAFE_DEFAULT_SAMPLES = {
  index: '/',
  cart: '/cart',
  search: '/search?q=a',
  collection: '/collections/all',
};

const REFUSED_PATH_PREFIXES = [
  '/admin',
  '/account/logout',
  '/cart/add',
  '/cart/clear',
  '/cart/change',
  '/cart/update',
  '/checkout',
];

const DUMMY_HOST = 'look-here.invalid';

// ---------------------------------------------------------------------------
// Validation of untrusted input
// ---------------------------------------------------------------------------

/**
 * Check a storefront path from the PR text (or config).
 * @param {unknown} raw
 * @returns {{ ok: true, path: string } | { ok: false, reason: string }}
 */
export function validatePath(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'path is not text' };
  const path = raw.trim();
  if (!path) return { ok: false, reason: 'empty path' };
  if (path.length > MAX_PATH_LENGTH) return { ok: false, reason: `path longer than ${MAX_PATH_LENGTH} characters` };
  if (!path.startsWith('/')) return { ok: false, reason: 'path must start with /' };
  if (path.startsWith('//')) return { ok: false, reason: 'path must not start with //' };
  if (!/^[A-Za-z0-9/_\-.=&?%]+$/.test(path)) return { ok: false, reason: 'path has characters outside A-Z a-z 0-9 / _ - . = & ? %' };
  let decoded;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return { ok: false, reason: 'path has a broken % escape' };
  }
  for (const p of [path, decoded]) {
    if (p.includes('..')) return { ok: false, reason: 'path contains ..' };
    if (p.includes('\\')) return { ok: false, reason: 'path contains a backslash' };
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(p)) return { ok: false, reason: 'path contains control characters' };
    if (p.includes('//')) return { ok: false, reason: 'path contains // (scheme or host)' };
    if (/preview_theme_id/i.test(p)) return { ok: false, reason: 'path must not set preview_theme_id' };
  }
  const pathname = decoded.split(/[?#]/)[0].toLowerCase();
  // Also catch the same paths behind a locale prefix (/en/checkout, /en-us/admin).
  const withoutLocale = pathname.replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/)/, '');
  for (const p of [pathname, withoutLocale]) {
    for (const refused of REFUSED_PATH_PREFIXES) {
      if (p === refused || p.startsWith(`${refused}/`) || p.startsWith(refused)) {
        return { ok: false, reason: `path ${refused} is not allowed` };
      }
    }
  }
  let url;
  try {
    url = new URL(path, `https://${DUMMY_HOST}`);
  } catch {
    return { ok: false, reason: 'path is not a valid URL path' };
  }
  if (url.host !== DUMMY_HOST || url.protocol !== 'https:') return { ok: false, reason: 'path changes the host' };
  return { ok: true, path };
}

/**
 * Hostname from config (never from free text).
 * @param {unknown} raw
 */
export function normalizeDomain(raw) {
  const v = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(v)) return '';
  if (v.length > 253) return '';
  return v;
}

/**
 * Plain text from the PR: no control characters, no HTML tags, one line, max length.
 * Markdown escaping happens when the comment is rendered.
 * @param {unknown} raw
 * @param {number} [max]
 */
export function cleanText(raw, max = MAX_TEXT_LENGTH) {
  let t = String(raw ?? '');
  // eslint-disable-next-line no-control-regex
  t = t.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, ' ');
  t = t.replace(/<[^>]*>/g, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  if (t.length > max) t = `${t.slice(0, max - 1).trimEnd()}\u2026`;
  return t;
}

// ---------------------------------------------------------------------------
// The ```look-here block
// ---------------------------------------------------------------------------

/**
 * Raw lines of the first ```look-here block in a PR description.
 * @param {string} body
 * @returns {string[] | null} null when there is no block
 */
export function extractLookHereBlock(body) {
  const lines = String(body || '').split(/\r?\n/);
  let inBlock = false;
  let fence = '';
  const out = [];
  for (const line of lines) {
    if (!inBlock) {
      const m = line.match(/^\s{0,3}(`{3,}|~{3,})\s*look-here\s*$/i);
      if (m) {
        inBlock = true;
        fence = m[1];
      }
      continue;
    }
    const close = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
    if (close && close[1][0] === fence[0] && close[1].length >= fence.length) return out;
    if (line.trim()) out.push(line);
  }
  return inBlock ? out : null;
}

/**
 * Parse and check the block lines against the known stores.
 * @param {string[]} rawLines
 * @param {{ targets: string[], previewLinks?: object, templateExists?: (alias: string, type: string, view: string) => boolean, log?: (msg: string) => void }} ctx
 * @returns {Map<string, Array<{ path: string, label: string, what: string, needs: string, domain?: string, source: 'block' }>>}
 */
export function parseLookHereLines(rawLines, ctx) {
  const log = ctx.log || (() => {});
  const byAlias = new Map();
  const targets = new Set(ctx.targets || []);
  (rawLines || []).forEach((raw, idx) => {
    const n = idx + 1;
    const refuse = (reason) => log(`look-here line ${n} skipped: ${reason}`);
    const fields = String(raw).split('|').map((f) => f.trim());
    if (fields.length < 3 || fields.length > 4) return refuse('expected "store | path | what to look at | what is needed"');
    const [storeField, pathField, whatField, needsField = ''] = fields;
    const at = storeField.indexOf('@');
    const alias = (at >= 0 ? storeField.slice(0, at) : storeField).trim();
    const domainRaw = at >= 0 ? storeField.slice(at + 1).trim().toLowerCase() : '';
    if (!targets.has(alias)) return refuse('unknown store alias');
    let domain = '';
    if (at >= 0) {
      const allowed = configuredDomains(ctx.previewLinks, alias);
      if (!allowed.includes(domainRaw)) return refuse('domain is not in preview_links for this store');
      domain = domainRaw;
    }
    const checked = validatePath(pathField);
    if (!checked.ok) return refuse(checked.reason);
    const url = new URL(checked.path, `https://${DUMMY_HOST}`);
    const type = pageTypeForPath(url.pathname);
    const view = url.searchParams.get('view');
    if (view !== null) {
      if (!/^[A-Za-z0-9_-]{1,60}$/.test(view)) return refuse('view has invalid characters');
      const exists = ctx.templateExists ? ctx.templateExists(alias, type, view) : false;
      if (!exists) return refuse(`no template for view=${view} in this PR`);
    }
    const what = cleanText(whatField);
    if (!what) return refuse('empty "what to look at"');
    const list = byAlias.get(alias) || [];
    if (list.length >= MAX_LINKS_PER_STORE) return refuse(`more than ${MAX_LINKS_PER_STORE} lines for this store`);
    const link = {
      path: checked.path,
      label: labelForKey(view ? `${type}.${view}` : type),
      what,
      needs: cleanText(needsField),
      source: 'block',
    };
    if (domain) link.domain = domain;
    list.push(link);
    byAlias.set(alias, list);
  });
  return byAlias;
}

// ---------------------------------------------------------------------------
// Page types and labels
// ---------------------------------------------------------------------------

/** Shopify template type for a storefront path (best effort). */
export function pageTypeForPath(pathname) {
  const p = String(pathname || '/').replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/)/i, '');
  if (p === '/' || p === '') return 'index';
  if (/^\/products\/[^/]+/.test(p)) return 'product';
  if (/^\/collections\/?$/.test(p)) return 'list-collections';
  if (/^\/collections\/[^/]+\/products\/[^/]+/.test(p)) return 'product';
  if (/^\/collections\/[^/]+/.test(p)) return 'collection';
  if (/^\/pages\/[^/]+/.test(p)) return 'page';
  if (/^\/blogs\/[^/]+\/[^/]+/.test(p)) return 'article';
  if (/^\/blogs\/[^/]+/.test(p)) return 'blog';
  if (/^\/cart\/?$/.test(p)) return 'cart';
  if (/^\/search\/?$/.test(p)) return 'search';
  if (/^\/account(\/|$)/.test(p)) return 'customers';
  return '';
}

const TYPE_LABELS = {
  index: 'Home',
  product: 'Product',
  collection: 'Collection',
  'list-collections': 'Collections list',
  page: '',
  blog: 'Blog',
  article: 'Article',
  cart: 'Cart',
  search: 'Search',
  password: 'Password',
  gift_card: 'Gift card',
  '404': 'Not found',
  customers: 'Account',
};

function humanize(s) {
  const t = String(s || '').replace(/[-_]+/g, ' ').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : '';
}

/** "page.quick-order" → "Quick order page", "product" → "Product page". */
export function labelForKey(key) {
  const k = String(key || '');
  const dot = k.indexOf('.');
  const type = dot >= 0 ? k.slice(0, dot) : k;
  const suffix = dot >= 0 ? k.slice(dot + 1) : '';
  if (type.startsWith('customers/')) return `Account ${humanize(type.slice('customers/'.length)).toLowerCase()} page`.trim();
  const base = type in TYPE_LABELS ? TYPE_LABELS[type] : humanize(type);
  if (suffix) {
    const s = humanize(suffix);
    return base ? `${s} ${base.toLowerCase()} page` : `${s} page`;
  }
  return base ? `${base} page` : 'Page';
}

// ---------------------------------------------------------------------------
// Config: preview_links and qa/config.yml
// ---------------------------------------------------------------------------

function configuredDomains(previewLinks, alias) {
  const entry = previewLinks && typeof previewLinks === 'object' ? previewLinks[alias] : null;
  const list = Array.isArray(entry?.domains) ? entry.domains : [];
  return list.map(normalizeDomain).filter(Boolean);
}

/** The default domain for a store: first entry of preview_links.<alias>.domains, or '' (use the store host). */
export function defaultDomain(previewLinks, alias) {
  return configuredDomains(previewLinks, alias)[0] || '';
}

/**
 * Sample path for a template key, or null. Never guesses a handle.
 * Order: preview_links samples (exact key, then type) → qa/config.yml → safe defaults.
 * @param {string} key e.g. "page.quick-order"
 * @param {{ samples?: object, qa?: object }} sources
 */
export function resolveSamplePath(key, sources = {}) {
  const dot = key.indexOf('.');
  const type = dot >= 0 ? key.slice(0, dot) : key;
  const suffix = dot >= 0 ? key.slice(dot + 1) : '';
  const samples = sources.samples && typeof sources.samples === 'object' ? sources.samples : {};
  const qa = sources.qa && typeof sources.qa === 'object' ? sources.qa : {};
  const candidates = [samples[key], samples[type], qa[key], qa[type], SAFE_DEFAULT_SAMPLES[type]];
  for (const c of candidates) {
    if (typeof c !== 'string' || !c) continue;
    const checked = validatePath(c);
    if (!checked.ok) continue;
    if (!suffix) return checked.path;
    const url = new URL(checked.path, `https://${DUMMY_HOST}`);
    if (!url.searchParams.has('view')) url.searchParams.set('view', suffix);
    const out = `${url.pathname}${url.search}`;
    return validatePath(out).ok ? out : null;
  }
  return null;
}

/**
 * Minimal YAML subset reader (maps, lists, scalars), same as climaybe's src/qa/lib/yaml-lite.js.
 * @param {string} text
 */
export function parseYamlLite(text) {
  const parseScalar = (raw) => {
    const v = raw.trim();
    if (v === '' || v === '~' || v === 'null') return null;
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
    if (v.startsWith('[') && v.endsWith(']')) {
      const inner = v.slice(1, -1).trim();
      return inner ? inner.split(',').map((p) => parseScalar(p)) : [];
    }
    const hash = v.indexOf(' #');
    return hash >= 0 ? v.slice(0, hash).trim() : v;
  };
  const indentOf = (line) => (line.match(/^ */) || [''])[0].length;
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => {
      const cut = l.replace(/\t/g, '  ');
      return cut.trimStart().startsWith('#') ? '' : cut;
    })
    .filter((l) => l.trim() !== '');
  if (lines.length === 0) return {};
  let i = 0;
  const parseKeyLine = (obj, line, ind) => {
    const colon = line.indexOf(':');
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    i += 1;
    obj[key] = val === '' ? parseBlock(ind + 2) : parseScalar(val);
  };
  function parseBlock(minIndent) {
    const first = lines[i];
    if (!first) return {};
    const firstIndent = indentOf(first);
    if (firstIndent < minIndent) return {};
    if (first.trimStart().startsWith('- ')) {
      const list = [];
      while (i < lines.length) {
        const line = lines[i];
        const ind = indentOf(line);
        if (ind !== firstIndent || !line.trimStart().startsWith('- ')) break;
        const rest = line.trimStart().slice(2);
        if (rest.includes(':') && !/^["']/.test(rest.trimStart())) {
          const obj = {};
          parseKeyLine(obj, ' '.repeat(ind + 2) + rest, ind);
          while (i < lines.length) {
            const next = lines[i];
            const nInd = indentOf(next);
            if (nInd <= ind || next.trimStart().startsWith('- ') || next.indexOf(':') < 0) break;
            parseKeyLine(obj, next, nInd);
          }
          list.push(obj);
        } else if (rest === '') {
          i += 1;
          list.push(parseBlock(ind + 2));
        } else {
          i += 1;
          list.push(parseScalar(rest));
        }
      }
      return list;
    }
    const obj = {};
    while (i < lines.length) {
      const line = lines[i];
      const ind = indentOf(line);
      if (ind !== firstIndent || line.trimStart().startsWith('- ')) break;
      if (line.indexOf(':') < 0) {
        i += 1;
        continue;
      }
      parseKeyLine(obj, line, ind);
    }
    return obj;
  }
  return parseBlock(0);
}

/**
 * Sample paths per page type for one store from qa/config.yml (store entry over root defaults).
 * @param {object | null} qaConfig
 * @param {string} alias
 */
export function qaSamplesForStore(qaConfig, alias) {
  if (!qaConfig || typeof qaConfig !== 'object') return {};
  const stores = Array.isArray(qaConfig.stores) ? qaConfig.stores : [];
  const store = stores.find((s) => s && s.alias === alias) || {};
  const pick = (group) => {
    const merged = { ...(qaConfig[group] || {}), ...(store[group] || {}) };
    return merged.sample || merged.default || null;
  };
  const features = { ...(qaConfig.features || {}), ...(store.features || {}) };
  const out = {};
  const product = pick('products');
  const collection = pick('collections');
  const page = pick('pages') || features.contact_path || null;
  const blog = pick('blogs');
  const article = pick('articles');
  if (product) out.product = product;
  if (collection) out.collection = collection;
  if (page) out.page = page;
  if (blog) out.blog = blog;
  if (article) out.article = article;
  return out;
}

// ---------------------------------------------------------------------------
// Theme graph (fallback from changed files)
// ---------------------------------------------------------------------------

function listFiles(dir, root) {
  const out = [];
  if (!existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries = [];
    try {
      entries = readdirSync(d);
    } catch {
      continue;
    }
    for (const name of entries) {
      const p = join(d, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) stack.push(p);
      else out.push(relative(root, p).split(sep).join('/'));
    }
  }
  return out.sort();
}

function readText(root, rel) {
  try {
    return readFileSync(join(root, rel), 'utf8');
  } catch {
    return '';
  }
}

/** JSON with Shopify's leading /* ... *\/ comment. */
export function parseThemeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(String(text).replace(/^\s*\/\*[\s\S]*?\*\/\s*/, ''));
    } catch {
      return null;
    }
  }
}

/** Section and block types used by a JSON template or section group. */
export function typesInJson(json) {
  const sections = new Set();
  const blocks = new Set();
  const walkBlocks = (obj, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 20) return;
    for (const b of Object.values(obj)) {
      if (!b || typeof b !== 'object') continue;
      if (typeof b.type === 'string' && !b.type.startsWith('@') && !b.type.includes('://')) blocks.add(b.type);
      walkBlocks(b.blocks, depth + 1);
    }
  };
  const secs = json && typeof json === 'object' ? json.sections : null;
  if (secs && typeof secs === 'object') {
    for (const s of Object.values(secs)) {
      if (!s || typeof s !== 'object') continue;
      if (typeof s.type === 'string') sections.add(s.type);
      walkBlocks(s.blocks, 0);
    }
  }
  return { sections, blocks };
}

/** Static references in a Liquid file. */
export function liquidRefs(text) {
  const t = String(text || '');
  const refs = [];
  const add = (re, kind) => {
    for (const m of t.matchAll(re)) refs.push(`${kind}:${m[1]}`);
  };
  add(/\b(?:render|include)\s+['"]([^'"]+)['"]/g, 'snippet');
  add(/\bsection\s+['"]([^'"]+)['"]/g, 'section');
  add(/\bsections\s+['"]([^'"]+)['"]/g, 'group');
  add(/\bcontent_for\s+['"]block['"]\s*,\s*type\s*:\s*['"]([^'"]+)['"]/g, 'block');
  return refs;
}

function templateKeyOf(rel, prefix) {
  const m = rel.slice(prefix.length).match(/^(.+)\.(json|liquid)$/);
  return m ? m[1] : null;
}

/**
 * Everything needed to map changed files to pages for one store.
 * The store's own templates/sections (stores/<alias>/...) replace the root ones.
 * @param {string} root theme repo root
 * @param {string} alias
 */
export function loadThemeForStore(root, alias) {
  const templates = new Map(); // key -> { rel, own, sections:Set, blocks:Set, refs:[] }
  const groups = new Map(); // group name -> { rel, sections:Set, blocks:Set }
  const addTemplate = (rel, prefix, own) => {
    const key = templateKeyOf(rel, prefix);
    if (!key) return;
    const prev = templates.get(key);
    // A JSON template wins over a Liquid one with the same key (Shopify uses one of them).
    if (prev && prev.own === own && prev.rel.endsWith('.json') && rel.endsWith('.liquid')) return;
    const text = readText(root, rel);
    const entry = { key, rel, own, sections: new Set(), blocks: new Set(), refs: [] };
    if (rel.endsWith('.json')) {
      const t = typesInJson(parseThemeJson(text));
      entry.sections = t.sections;
      entry.blocks = t.blocks;
    } else {
      entry.refs = liquidRefs(text);
    }
    templates.set(key, entry);
  };
  for (const rel of listFiles(join(root, 'templates'), root)) addTemplate(rel, 'templates/', false);
  const storeRoot = `stores/${alias}/`;
  if (alias && /^[A-Za-z0-9_-]+$/.test(alias)) {
    for (const rel of listFiles(join(root, 'stores', alias, 'templates'), root)) addTemplate(rel, `${storeRoot}templates/`, true);
  }
  const addGroup = (rel, prefix) => {
    const m = rel.slice(prefix.length).match(/^([^/]+)\.json$/);
    if (!m) return;
    const t = typesInJson(parseThemeJson(readText(root, rel)));
    groups.set(m[1], { rel, sections: t.sections, blocks: t.blocks });
  };
  for (const rel of listFiles(join(root, 'sections'), root)) addGroup(rel, 'sections/');
  if (alias && /^[A-Za-z0-9_-]+$/.test(alias)) {
    for (const rel of listFiles(join(root, 'stores', alias, 'sections'), root)) addGroup(rel, `${storeRoot}sections/`);
  }

  // Reverse edges of the Liquid render graph: node -> Set(nodes that use it)
  const usedBy = new Map();
  const link = (from, to) => {
    if (!usedBy.has(to)) usedBy.set(to, new Set());
    usedBy.get(to).add(from);
  };
  for (const [dir, kind] of [['sections', 'section'], ['snippets', 'snippet'], ['blocks', 'block'], ['layout', 'layout']]) {
    for (const rel of listFiles(join(root, dir), root)) {
      const m = rel.match(/^[^/]+\/(.+)\.liquid$/);
      if (!m) continue;
      for (const ref of liquidRefs(readText(root, rel))) link(`${kind}:${m[1]}`, ref);
    }
  }
  for (const t of templates.values()) {
    for (const ref of t.refs) link(`template:${t.key}`, ref);
  }
  return { templates, groups, usedBy };
}

/**
 * Pages reached from one changed node ("section:x", "snippet:y", "block:z").
 * Follows renders through other snippets; guards against loops.
 * @returns {{ templates: Map<string, string>, global: string }} template key → name shown; global = name when on every page
 */
export function pagesForNode(theme, node) {
  const seen = new Set([node]);
  const queue = [node];
  const reached = [];
  while (queue.length) {
    const cur = queue.shift();
    reached.push(cur);
    for (const parent of theme.usedBy.get(cur) || []) {
      if (seen.has(parent)) continue;
      seen.add(parent);
      queue.push(parent);
    }
  }
  const templates = new Map();
  let global = '';
  const nameOf = (n) => n.replace(':', ' ');
  for (const n of reached) {
    const [kind, name] = [n.slice(0, n.indexOf(':')), n.slice(n.indexOf(':') + 1)];
    if (kind === 'layout' || kind === 'group') {
      if (!global) global = nameOf(node);
      continue;
    }
    if (kind === 'template') {
      if (theme.templates.has(name) && !templates.has(name)) templates.set(name, nameOf(node.startsWith('snippet:') ? firstContainer(reached) || node : node));
      continue;
    }
    if (kind !== 'section' && kind !== 'block') continue;
    for (const g of theme.groups.values()) {
      if ((kind === 'section' && g.sections.has(name)) || (kind === 'block' && g.blocks.has(name))) {
        if (!global) global = nameOf(n);
      }
    }
    for (const t of theme.templates.values()) {
      const uses = kind === 'section' ? t.sections.has(name) : t.blocks.has(name);
      if (uses && !templates.has(t.key)) templates.set(t.key, nameOf(n));
    }
  }
  return { templates, global };
}

function firstContainer(reached) {
  return reached.find((n) => n.startsWith('section:') || n.startsWith('block:')) || '';
}

/**
 * Candidate pages for one store from the PR's changed files.
 * @param {{ templates: Map, groups: Map, usedBy: Map }} theme
 * @param {Array<{ filename: string, status?: string }>} files
 * @param {string} alias
 * @returns {Array<{ key: string, priority: number, specificity: number, names: string[], global?: boolean }>}
 */
export function candidatesFromFiles(theme, files, alias) {
  const cands = new Map();
  const total = Math.max(theme.templates.size, 1);
  const add = (key, priority, specificity, name, extra = {}) => {
    const existing = cands.get(key);
    const c = existing || { key, priority, specificity, names: [], ...extra };
    // Only a page reached by broad files alone stays "broad only".
    if (existing && !extra.broadOnly) delete c.broadOnly;
    c.priority = Math.min(c.priority, priority);
    c.specificity = Math.min(c.specificity, specificity);
    if (name && !c.names.includes(name)) c.names.push(name);
    cands.set(key, c);
  };
  const storePrefix = `stores/${alias}/`;
  for (const f of files || []) {
    const status = String(f?.status || 'modified');
    if (status === 'removed') continue;
    let rel = String(f?.filename || '');
    let own = false;
    if (rel.startsWith('stores/')) {
      if (!rel.startsWith(storePrefix)) continue;
      rel = rel.slice(storePrefix.length);
      own = true;
    }
    let m;
    if ((m = rel.match(/^templates\/(.+)\.(json|liquid)$/))) {
      const key = m[1];
      const t = theme.templates.get(key);
      // A root template change is not visible in a store that has its own copy.
      if (!t || t.own !== own) continue;
      add(key, 0, 1, `template ${key}`);
      continue;
    }
    if ((m = rel.match(/^sections\/([^/]+)\.json$/))) {
      const g = theme.groups.get(m[1]);
      if (!g || g.rel !== (own ? `${storePrefix}${rel}` : rel)) continue;
      add('__global__', 3, total, `section group ${m[1]}`, { global: true });
      continue;
    }
    if (own) continue; // stores/<alias>/ only overlays JSON
    let node = '';
    if ((m = rel.match(/^sections\/(.+)\.liquid$/))) node = `section:${m[1]}`;
    else if ((m = rel.match(/^snippets\/(.+)\.liquid$/))) node = `snippet:${m[1]}`;
    else if ((m = rel.match(/^blocks\/(.+)\.liquid$/))) node = `block:${m[1]}`;
    else if ((m = rel.match(/^layout\/(.+)\.liquid$/))) {
      add('__global__', 3, total, `layout ${m[1]}`, { global: true });
      continue;
    } else continue;
    const { templates, global } = pagesForNode(theme, node);
    if (global) add('__global__', 3, total, global, { global: true });
    const n = templates.size;
    if (n === 0) continue;
    const broad = n >= 4 && n >= 0.75 * total;
    const entries = [...templates.entries()].sort(([a], [b]) => (a === 'index' ? -1 : b === 'index' ? 1 : a.localeCompare(b)));
    for (const [key, name] of entries) {
      add(key, key.includes('.') ? 1 : 2, n, name, broad ? { broadOnly: node } : {});
    }
  }
  // Order: changed template (alternate first), alternate template, then the page types with
  // the fewest other matches; "on every page" last. linksFromFiles keeps one link per broad file.
  const alt = (c) => (c.key.includes('.') ? 0 : 1);
  return [...cands.values()].sort(
    (a, b) =>
      a.priority - b.priority ||
      alt(a) - alt(b) ||
      a.specificity - b.specificity ||
      (a.key === 'index' ? -1 : b.key === 'index' ? 1 : a.key.localeCompare(b.key))
  );
}

/**
 * Links for one store from changed files.
 * @returns {Array<{ path: string, label: string, what: string, needs: string, source: 'files' }>}
 */
export function linksFromFiles(theme, files, alias, sources = {}) {
  const out = [];
  const seenPaths = new Set();
  const broadUsed = new Set();
  for (const c of candidatesFromFiles(theme, files, alias)) {
    if (out.length >= MAX_LINKS_PER_STORE) break;
    const key = c.global ? 'index' : c.key;
    const path = resolveSamplePath(key, sources);
    if (!path) continue;
    if (c.broadOnly) {
      if (broadUsed.has(c.broadOnly)) continue;
    }
    if (seenPaths.has(path)) continue;
    if (c.broadOnly) broadUsed.add(c.broadOnly);
    seenPaths.add(path);
    const names = c.names.slice(0, 3).join(', ');
    const what = cleanText(c.global ? `Changed here: ${names} (header/footer, on every page)` : `Changed here: ${names}`);
    out.push({ path, label: labelForKey(key), what, needs: '', source: 'files' });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/** "store-a" → "store-a" (same rule as ALIAS_SAFE in the publish workflows). */
export function safeAliasName(alias) {
  return String(alias || '').toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'store';
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Compute the look-here data for every target store.
 * @param {{ root: string, targets: string[], body: string, files: Array<{filename:string,status?:string}>, log?: (m:string)=>void }} input
 * @returns {Map<string, { version: 1, alias: string, domain: string, links: object[] }>}
 */
export function computeLookHere({ root, targets, body, files, log = () => {} }) {
  const config = readJsonFile(join(root, 'climaybe.config.json')) || {};
  const previewLinks = config.preview_links && typeof config.preview_links === 'object' ? config.preview_links : {};
  let qaConfig = null;
  for (const name of ['config.yml', 'config.yaml']) {
    const p = join(root, 'qa', name);
    if (!existsSync(p)) continue;
    try {
      qaConfig = parseYamlLite(readFileSync(p, 'utf8'));
    } catch (err) {
      log(`look-here: qa/${name} could not be read (${err.message}); using defaults`);
    }
    break;
  }
  if (!qaConfig && existsSync(join(root, 'qa', 'config.json'))) qaConfig = readJsonFile(join(root, 'qa', 'config.json'));

  const themes = new Map();
  const themeFor = (alias) => {
    if (!themes.has(alias)) themes.set(alias, loadThemeForStore(root, alias));
    return themes.get(alias);
  };
  const templateExists = (alias, type, view) => {
    const theme = themeFor(alias);
    for (const key of theme.templates.keys()) {
      const dot = key.indexOf('.');
      if (dot < 0 || key.slice(dot + 1) !== view) continue;
      if (!type || key.slice(0, dot) === type) return true;
    }
    return false;
  };

  const blockLines = extractLookHereBlock(body);
  const fromBlock = blockLines ? parseLookHereLines(blockLines, { targets, previewLinks, templateExists, log }) : new Map();

  const result = new Map();
  for (const alias of targets) {
    const entry = previewLinks[alias] && typeof previewLinks[alias] === 'object' ? previewLinks[alias] : {};
    const sources = { samples: entry.samples, qa: qaSamplesForStore(qaConfig, alias) };
    let links = fromBlock.get(alias) || [];
    if (links.length === 0) links = linksFromFiles(themeFor(alias), files, alias, sources);
    if (links.length === 0) continue;
    result.set(alias, { version: 1, alias, domain: defaultDomain(previewLinks, alias), links: links.slice(0, MAX_LINKS_PER_STORE) });
  }
  return result;
}

async function fetchPr({ repo, pr, token, api }) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'climaybe-look-here',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const get = async (url) => {
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`GitHub API ${res.status} for ${url.replace(api, '')}`);
    return res.json();
  };
  const prJson = await get(`${api}/repos/${repo}/pulls/${pr}`);
  const files = [];
  for (let page = 1; page <= 30; page += 1) {
    const batch = await get(`${api}/repos/${repo}/pulls/${pr}/files?per_page=100&page=${page}`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const f of batch) files.push({ filename: f.filename, status: f.status });
    if (batch.length < 100) break;
  }
  return { body: prJson?.body || '', files };
}

function parseTargets(raw) {
  const v = String(raw || '').trim();
  if (!v) return [];
  let list;
  try {
    list = JSON.parse(v);
  } catch {
    list = v.split(',');
  }
  if (!Array.isArray(list)) list = [list];
  return [...new Set(list.map((t) => String(typeof t === 'object' && t ? t.alias : t).trim()).filter((a) => /^[A-Za-z0-9_-]{1,64}$/.test(a)))];
}

export async function main(env = process.env, root = process.cwd()) {
  const log = (m) => console.log(m);
  const outDir = env.LOOK_HERE_OUT;
  const targets = parseTargets(env.LOOK_HERE_TARGETS);
  if (!outDir || targets.length === 0) {
    log('look-here: no output directory or no store targets; nothing to do');
    return 0;
  }
  let pr;
  if (env.LOOK_HERE_PR_JSON) {
    pr = readJsonFile(env.LOOK_HERE_PR_JSON) || { body: '', files: [] };
  } else {
    const repo = String(env.GITHUB_REPOSITORY || '');
    const num = String(env.PR_NUMBER || '');
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !/^\d+$/.test(num)) {
      log('look-here: missing GITHUB_REPOSITORY or PR_NUMBER; nothing to do');
      return 0;
    }
    const api = String(env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
    pr = await fetchPr({ repo, pr: num, token: env.GITHUB_TOKEN, api });
  }
  const result = computeLookHere({ root, targets, body: pr.body, files: pr.files, log });
  mkdirSync(outDir, { recursive: true });
  for (const [alias, data] of result) {
    const file = join(outDir, `look-here-${safeAliasName(alias)}.json`);
    writeFileSync(file, JSON.stringify(data));
    log(`look-here (${alias}): ${data.links.length} link(s) from ${data.links[0].source === 'block' ? 'the PR description' : 'the changed files'}`);
  }
  if (result.size === 0) log('look-here: no page to point at; the comment keeps the general links only');
  return 0;
}

const isCli = (() => {
  try {
    return process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
})();

if (isCli) {
  main().catch((err) => {
    console.log(`look-here: skipped (${err?.message || err})`);
    process.exitCode = 0;
  });
}
