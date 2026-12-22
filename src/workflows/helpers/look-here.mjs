#!/usr/bin/env node
// climaybe — "Look here" helper for the PR preview comment.
// Managed by climaybe: installed and updated with the preview workflows
// (`climaybe update-workflows`), removed with them. Do not edit in the theme repo.
//
// Finds the pages a PR changed, per store, and writes one JSON file per store:
//   <LOOK_HERE_OUT>/look-here-<alias>.json
//   { version: 1, alias, domain, links: [{ path, label, what, needs, domain?, source, sections }] }
//   sections: [{ t: "template" | "group" | "static", k }] = the changed sections on that page.
// The preview publish step adds that data to its fragment-*.json and
// reusable-comment-on-pr.yml renders it as "Look here (<alias>)" lines (ending in #climaybe-look).
//
// `node look-here.mjs inject <theme-copy> <look-here-<alias>.json>` adds the highlight
// (snippets/climaybe-look.liquid + one render line before </body> in layout/theme.liquid)
// to the temporary copy that is pushed to the PR preview theme. Never to the checkout:
// the copy is never committed, so there is nothing to remove on merge.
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
//   LOOK_HERE_ROOT      checkout of the PR, only read (default: the current folder)
//   LOOK_HERE_CONFIG    climaybe.config.json of the base branch: preview_links (domains, samples)
//                       come from there (default: the one in the checkout)
//   LOOK_HERE_PR_JSON   optional local file { body, files: [{ filename, status }] } instead of the API

import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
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

/** Text is cut to this length before any regular expression runs on it. */
const MAX_RAW_TEXT = 2000;
/** GitHub's own limit for a PR description. */
const MAX_BODY_LENGTH = 65536;
const MAX_BLOCK_LINES = 100;
const FETCH_TIMEOUT_MS = 15000;
/** Larger theme files are not read (Shopify's own limit for a Liquid file is 256 KB). */
const MAX_FILE_BYTES = 512 * 1024;

// path-rules:start
// The same text is in look-here.mjs and in reusable-comment-on-pr.yml (a job without a checkout).
// A test compares the two.
// Locale folder in front of a storefront path: /en/, /en-us/, /zh-hant-tw/, /en-europe/, /fil/.
const PATH_LOCALE = /^\/[a-z]{2,3}(?:[-_][a-z0-9]+)*(?=\/)/i;
// "/cart/" covers every page below the cart: add, clear, change, update and cart permalinks.
const PATH_REFUSED = ['/admin', '/account/logout', '/cart/', '/checkout', '/customer_authentication'];
// The rule that refuses a page, or ''. pathname: decoded and in lower case; query: URLSearchParams.
const refusedPath = (pathname, query) => {
  for (const p of [pathname, pathname.replace(PATH_LOCALE, '')]) {
    // "/cart/" alone is the cart page itself.
    const hit = p !== '/cart/' && PATH_REFUSED.find((r) => p.startsWith(r));
    if (hit) return hit;
    // A discount link may not lead on to another page.
    if (p.startsWith('/discount/') && [...query.keys()].some((k) => /^\s*(?:redirect|return)/i.test(k))) {
      return '/discount/ with a redirect';
    }
  }
  return '';
};
// path-rules:end

const DUMMY_HOST = 'look-here.invalid';

// ---------------------------------------------------------------------------
// Checks on text from the PR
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
  // The rules look at the address the browser will open, not at the text: new URL() resolves
  // "." and ".." (also written as %2e), so a path that changes there is refused.
  let url;
  try {
    url = new URL(path, `https://${DUMMY_HOST}`);
  } catch {
    return { ok: false, reason: 'path is not a valid URL path' };
  }
  if (url.host !== DUMMY_HOST || url.protocol !== 'https:') return { ok: false, reason: 'path changes the host' };
  if (url.pathname !== path.split('?')[0]) return { ok: false, reason: 'path contains . or .. segments' };
  const pathname = decodeURIComponent(url.pathname).toLowerCase();
  if (/%[0-9a-f]{2}/.test(pathname)) return { ok: false, reason: 'path is escaped twice' };
  if (/[?#:]/.test(pathname)) return { ok: false, reason: 'path has an escaped ? # or :' };
  if (pathname.split('/').some((part) => part === '.' || part === '..')) return { ok: false, reason: 'path contains . or .. segments' };
  // Also the same paths behind a locale folder (/en/checkout, /zh-hant/cart/add).
  const refused = refusedPath(pathname, url.searchParams);
  if (refused) return { ok: false, reason: `path ${refused} is not allowed` };
  return { ok: true, path };
}

/**
 * Hostname from config (never from free text).
 * @param {unknown} raw
 */
export function normalizeDomain(raw) {
  const v = String(raw || '')
    .slice(0, MAX_RAW_TEXT)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (v.length > 253) return '';
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(v)) return '';
  return v;
}

/**
 * Plain text from the PR: no control characters, no HTML tags, one line, max length.
 * Markdown escaping happens when the comment is rendered.
 * @param {unknown} raw
 * @param {number} [max]
 */
export function cleanText(raw, max = MAX_TEXT_LENGTH) {
  let t = String(raw ?? '').slice(0, MAX_RAW_TEXT);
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
  const lines = String(body || '')
    .slice(0, MAX_BODY_LENGTH)
    .split(/\r?\n/)
    .map((l) => l.slice(0, MAX_RAW_TEXT));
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
    if (line.trim() && out.length < MAX_BLOCK_LINES) out.push(line);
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
  const p = String(pathname || '/').replace(PATH_LOCALE, '');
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

/** True for a real file or folder inside root: no symbolic link in any part of the path. */
function isInside(root, p) {
  try {
    return realpathSync(p) === join(realpathSync(root), relative(root, p));
  } catch {
    return false;
  }
}

/** Regular files below dir, relative to root. Symbolic links are skipped. */
function listFiles(dir, root) {
  const out = [];
  if (!existsSync(dir) || !isInside(root, dir)) return out;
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
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) stack.push(p);
      else if (st.isFile()) out.push(relative(root, p).split(sep).join('/'));
    }
  }
  return out.sort();
}

function readText(root, rel) {
  try {
    const p = join(root, rel);
    if (!isInside(root, p) || lstatSync(p).size > MAX_FILE_BYTES) return '';
    return readFileSync(p, 'utf8');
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

/**
 * Section and block types used by a JSON template or section group, plus the section
 * instances (key in "sections", type, block types inside). A section with
 * "disabled": true is not on the page, so it is left out completely.
 */
export function typesInJson(json) {
  const sections = new Set();
  const blocks = new Set();
  const instances = [];
  const walkBlocks = (obj, depth, into) => {
    if (!obj || typeof obj !== 'object' || depth > 20) return;
    for (const b of Object.values(obj)) {
      if (!b || typeof b !== 'object') continue;
      if (typeof b.type === 'string' && !b.type.startsWith('@') && !b.type.includes('://')) {
        blocks.add(b.type);
        into.add(b.type);
      }
      walkBlocks(b.blocks, depth + 1, into);
    }
  };
  const secs = json && typeof json === 'object' ? json.sections : null;
  if (secs && typeof secs === 'object') {
    for (const [key, s] of Object.entries(secs)) {
      if (!s || typeof s !== 'object' || s.disabled === true) continue;
      const own = new Set();
      if (typeof s.type === 'string') sections.add(s.type);
      walkBlocks(s.blocks, 0, own);
      if (typeof s.type === 'string') instances.push({ key, type: s.type, blocks: own });
    }
  }
  return { sections, blocks, instances };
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
  // Static theme blocks: `type:` may come after other arguments (id: "x", type: "y").
  add(/\bcontent_for\s+['"]block['"]\s*,(?:[^%}'"]|'[^']{0,200}'|"[^"]{0,200}"){0,500}?\btype\s*:\s*['"]([^'"]+)['"]/g, 'block');
  return refs;
}

/** Sections placed with {% section 'name' %} (fixed sections: id="shopify-section-<name>"). */
export function staticSectionRefs(text) {
  return [...String(text || '').matchAll(/\bsection\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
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
    const entry = { key, rel, own, sections: new Set(), blocks: new Set(), instances: [], refs: [], staticSections: [] };
    if (rel.endsWith('.json')) {
      const t = typesInJson(parseThemeJson(text));
      entry.sections = t.sections;
      entry.blocks = t.blocks;
      entry.instances = t.instances;
    } else {
      entry.refs = liquidRefs(text);
      entry.staticSections = staticSectionRefs(text);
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
    groups.set(m[1], { rel, sections: t.sections, blocks: t.blocks, instances: t.instances });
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
  // Fixed sections in a layout ({% section 'x' %}) are on every page that uses it.
  const layoutStatic = new Set();
  for (const [dir, kind] of [['sections', 'section'], ['snippets', 'snippet'], ['blocks', 'block'], ['layout', 'layout']]) {
    for (const rel of listFiles(join(root, dir), root)) {
      const m = rel.match(/^[^/]+\/(.+)\.liquid$/);
      if (!m) continue;
      const text = readText(root, rel);
      for (const ref of liquidRefs(text)) link(`${kind}:${m[1]}`, ref);
      if (kind === 'layout') for (const s of staticSectionRefs(text)) layoutStatic.add(s);
    }
  }
  for (const t of templates.values()) {
    for (const ref of t.refs) link(`template:${t.key}`, ref);
  }
  return { templates, groups, usedBy, layoutStatic };
}

/**
 * Pages reached from one changed node ("section:x", "snippet:y", "block:z").
 * Follows renders through other snippets; guards against loops.
 * @returns {{ templates: Map<string, string>, global: string }} template key → name shown; global = name when on every page
 */
export function pagesForNode(theme, node) {
  const reached = reachedFrom(theme, node);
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

/** All nodes that use `node`, directly or through others (node itself first). Loop safe. */
function reachedFrom(theme, node) {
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
  return reached;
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
    out.push({ path, label: labelForKey(key), what, needs: '', source: 'files', sections: sectionKeysFor(theme, files, alias, key) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Section keys for the preview highlight
// ---------------------------------------------------------------------------

export const MAX_SECTION_KEYS = 20;
const SECTION_KEY_RE = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * What the PR changed, as graph nodes: every section/block reached from a changed
 * section, snippet or block file, and the changed section groups.
 */
export function changedNodes(theme, files, alias) {
  const nodes = new Set();
  const groups = new Set();
  const storePrefix = `stores/${alias}/`;
  for (const f of files || []) {
    if (String(f?.status || 'modified') === 'removed') continue;
    let rel = String(f?.filename || '');
    let own = false;
    if (rel.startsWith('stores/')) {
      if (!rel.startsWith(storePrefix)) continue;
      rel = rel.slice(storePrefix.length);
      own = true;
    }
    let m;
    if ((m = rel.match(/^sections\/([^/]+)\.json$/))) {
      const g = theme.groups.get(m[1]);
      if (g && g.rel === (own ? `${storePrefix}${rel}` : rel)) groups.add(m[1]);
      continue;
    }
    if (own) continue;
    let node = '';
    if ((m = rel.match(/^sections\/(.+)\.liquid$/))) node = `section:${m[1]}`;
    else if ((m = rel.match(/^snippets\/(.+)\.liquid$/))) node = `snippet:${m[1]}`;
    else if ((m = rel.match(/^blocks\/(.+)\.liquid$/))) node = `block:${m[1]}`;
    else continue;
    for (const n of reachedFrom(theme, node)) {
      if (n.startsWith('section:') || n.startsWith('block:')) nodes.add(n);
    }
  }
  return { nodes, groups };
}

/**
 * The sections to outline on one page: [{ t, k }] where
 *   t = "template" → id="shopify-section-template--<n>__<k>"
 *   t = "group"    → id="shopify-section-sections--<n>__<k>"
 *   t = "static"   → id="shopify-section-<k>"
 * A changed template file alone gives no key (it is not known which section changed).
 * @param {{ templates: Map, groups: Map, layoutStatic?: Set<string> }} theme
 * @param {string} templateKey e.g. "product" or "page.quick-order"
 */
export function sectionKeysFor(theme, files, alias, templateKey) {
  const { nodes, groups } = changedNodes(theme, files, alias);
  const out = [];
  const seen = new Set();
  const push = (t, k) => {
    if (!SECTION_KEY_RE.test(String(k)) || out.length >= MAX_SECTION_KEYS) return;
    const id = `${t}:${k}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ t, k });
  };
  const hit = (inst) => nodes.has(`section:${inst.type}`) || [...inst.blocks].some((b) => nodes.has(`block:${b}`));
  const t = theme.templates.get(templateKey);
  if (t) {
    for (const inst of t.instances || []) if (hit(inst)) push('template', inst.key);
    for (const name of t.staticSections || []) if (nodes.has(`section:${name}`)) push('static', name);
  }
  for (const [name, g] of theme.groups) {
    for (const inst of g.instances || []) if (groups.has(name) || hit(inst)) push('group', inst.key);
  }
  for (const name of theme.layoutStatic || []) if (nodes.has(`section:${name}`)) push('static', name);
  return out;
}

/** Template key for a storefront path ("/pages/x?view=quick-order" → "page.quick-order"). */
export function templateKeyForPath(theme, path) {
  let url;
  try {
    url = new URL(path, `https://${DUMMY_HOST}`);
  } catch {
    return '';
  }
  const type = pageTypeForPath(url.pathname);
  if (!type) return '';
  const view = url.searchParams.get('view');
  if (view && theme.templates.has(`${type}.${view}`)) return `${type}.${view}`;
  return type;
}

// ---------------------------------------------------------------------------
// Highlight on the preview page (only in the copy that is pushed to the preview theme)
// ---------------------------------------------------------------------------

export const LOOK_HASH = '#climaybe-look';
export const LOOK_SNIPPET = 'climaybe-look';
export const LOOK_MARKER = 'climaybe-look:render';
export const LOOK_NOTE = 'The changed part is not visible here. It may need a login, or it is empty.';
const SNIPPET_HEADER = '{%- comment -%}climaybe-look: preview theme only, added at push time, never committed.{%- endcomment -%}';

/**
 * JSON that is safe inside <script> and inside a Liquid file: in strings, < > & { } %
 * and U+2028/U+2029 become \u escapes, so "</script>", "<!--", "{{" and "{%" cannot appear.
 * Outside strings JSON only has `{"` and `{}`, never `{{` or `{%`.
 */
export function safeJsonForScript(value) {
  const str = (s) =>
    JSON.stringify(String(s)).replace(/[<>&{}%\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const ser = (v, depth) => {
    if (depth > 20) return 'null';
    if (v === null || typeof v === 'boolean') return JSON.stringify(v);
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
    if (typeof v === 'string') return str(v);
    if (Array.isArray(v)) return `[${v.map((x) => ser(x, depth + 1)).join(',')}]`;
    if (typeof v === 'object') {
      return `{${Object.entries(v)
        .filter(([, x]) => x !== undefined && typeof x !== 'function')
        .map(([k, x]) => `${str(k)}:${ser(x, depth + 1)}`)
        .join(',')}}`;
    }
    return 'null';
  };
  return ser(value, 0);
}

/**
 * Only what the page needs, checked again: path, the "what is needed" text, section keys.
 * @param {{ links?: Array<{ path?: string, needs?: string, sections?: Array<{ t: string, k: string }> }> }} lookHere
 * `host` is the host name of the link; left out when the store host is used.
 * @returns {{ links: Array<{ path: string, host?: string, needs: string, sections: Array<{ t: string, k: string }> }> }}
 */
export function pageData(lookHere) {
  const links = [];
  for (const l of Array.isArray(lookHere?.links) ? lookHere.links.slice(0, MAX_LINKS_PER_STORE) : []) {
    if (!l || typeof l !== 'object') continue;
    const checked = validatePath(l.path);
    if (!checked.ok) continue;
    const sections = (Array.isArray(l.sections) ? l.sections : [])
      .filter((s) => s && ['template', 'group', 'static'].includes(s.t) && SECTION_KEY_RE.test(String(s.k)))
      .slice(0, MAX_SECTION_KEYS)
      .map((s) => ({ t: s.t, k: String(s.k) }));
    const host = normalizeDomain(l.domain) || normalizeDomain(lookHere.domain);
    links.push({ path: checked.path, ...(host ? { host } : {}), needs: cleanText(l.needs), sections });
  }
  return { links };
}

/**
 * Runs in the browser (serialized into the snippet). Plain DOM, no outside files, no tracking.
 * Starts only when the address ends with #climaybe-look. Outlines are fixed overlays, so the
 * page layout never moves. The only storage is the on/off choice for this tab.
 * A section without visible size counts as missing (the note shows). Outlines follow the page
 * (scroll, resize, load, ResizeObserver). Without a path match (e.g. a redirect to a translated
 * handle) the links with the same ?view= are used, and the note shows only when nothing is visible.
 * @returns {null | { found: Element[], missing: object[], setOn: (on: boolean) => void, isOn: () => boolean }}
 */
export function lookScript(data, win, doc) {
  var HASH = '#climaybe-look';
  var STORE_KEY = 'climaybe-look';
  var NOTE = 'The changed part is not visible here. It may need a login, or it is empty.';
  if (!data || !Array.isArray(data.links) || !win || !doc || !doc.body) return null;
  if (String(win.location.hash) !== HASH) return null;

  var norm = function (p) {
    var x = String(p || '/').toLowerCase().replace(/^\/[a-z]{2}(?:-[a-z0-9]{2,4})?(?=\/)/, '');
    if (x.length > 1) x = x.replace(/\/+$/, '');
    return x || '/';
  };
  var viewOf = function (search) {
    var m = /[?&]view=([^&#]*)/.exec(String(search || ''));
    return m ? m[1] : '';
  };
  var here = norm(win.location.pathname);
  var hereView = viewOf(win.location.search);
  var hereHost = String(win.location.hostname || '').toLowerCase();
  // Of several links, the ones of this host. A link without a host is for the store host, so it
  // comes second. No link of either kind (the store sent the reader to another host): all of them.
  var forHost = function (list) {
    var same = [];
    var plain = [];
    for (var h = 0; h < list.length; h += 1) {
      if (!list[h].host) plain.push(list[h]);
      else if (String(list[h].host).toLowerCase() === hereHost) same.push(list[h]);
    }
    return same.length ? same : plain.length ? plain : list;
  };
  var matched = [];
  var sameView = [];
  for (var i = 0; i < data.links.length; i += 1) {
    var l = data.links[i];
    var q = String(l.path).indexOf('?');
    var p = q >= 0 ? String(l.path).slice(0, q) : String(l.path);
    var lv = viewOf(q >= 0 ? String(l.path).slice(q) : '');
    if (lv === hereView && norm(p) === here) matched.push(l);
    if (hereView && lv === hereView) sameView.push(l);
  }
  // No path matches (redirect to a translated handle, locale, other page): prefer the links with
  // the same non-empty ?view=, else all links. Their keys may belong to another page.
  var link = matched.length > 0;
  var pool = link ? forHost(matched) : sameView.length ? sameView : data.links;
  var keys = [];
  var seenKey = {};
  for (var j = 0; j < pool.length; j += 1) {
    var ks = pool[j].sections || [];
    for (var jk = 0; jk < ks.length; jk += 1) {
      var id0 = ks[jk].t + ':' + ks[jk].k;
      if (seenKey[id0]) continue;
      seenKey[id0] = true;
      keys.push(ks[jk]);
    }
  }
  // "What is needed": only when every link that can be meant here says the same.
  var said = forHost(pool);
  var needs = said.length ? said[0].needs || '' : '';
  for (var jn = 1; jn < said.length; jn += 1) {
    if ((said[jn].needs || '') !== needs) needs = '';
  }
  if (!keys.length) return null;

  var sectionEls = doc.querySelectorAll('[id^="shopify-section-"]');
  var matches = function (el, s) {
    var id = String(el.id || '');
    var m = /^shopify-section-(template|sections)--\d+__(.+)$/.exec(id);
    if (s.t === 'template') return !!m && m[1] === 'template' && m[2] === s.k;
    if (s.t === 'group') return !!m && m[1] === 'sections' && m[2] === s.k;
    return !m && id === 'shopify-section-' + s.k;
  };
  // Every section element of the keys (also empty ones), per key. Whether it counts as found
  // depends on its size, decided again on load and when a size changes.
  var targets = [];
  var all = [];
  var seen = {};
  for (var k = 0; k < keys.length; k += 1) {
    var els = [];
    for (var n = 0; n < sectionEls.length; n += 1) {
      if (!matches(sectionEls[n], keys[k])) continue;
      els.push(sectionEls[n]);
      if (!seen[sectionEls[n].id]) {
        seen[sectionEls[n].id] = true;
        all.push(sectionEls[n]);
      }
    }
    targets.push({ key: keys[k], els: els });
  }
  var found = [];
  var missing = [];

  var store = null;
  try {
    store = win.sessionStorage || null;
  } catch (e) {
    store = null;
  }
  var on = true;
  try {
    if (store && store.getItem(STORE_KEY) === 'off') on = false;
  } catch (e) {
    on = true;
  }
  var reduced = false;
  try {
    reduced = !!(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (e) {
    reduced = false;
  }

  var COLOR = '#c2185b';
  var style = doc.createElement('style');
  // The ui sits above Shopify's preview bar (fixed at the bottom, 68px, in the top layer).
  style.textContent =
    '.climaybe-look-box{position:fixed;pointer-events:none;box-sizing:border-box;outline:3px solid ' + COLOR + ';outline-offset:-3px;z-index:2147483000}' +
    '.climaybe-look-tag{position:absolute;top:3px;left:3px;background:' + COLOR + ';color:#fff;font:600 12px/1.4 system-ui,sans-serif;padding:2px 6px;border-radius:0 0 4px 0}' +
    '.climaybe-look-ui{position:fixed;left:8px;right:8px;bottom:calc(80px + env(safe-area-inset-bottom, 0px));z-index:2147483001;display:flex;flex-direction:column;align-items:center;gap:6px;pointer-events:none;font:14px/1.4 system-ui,sans-serif}' +
    '.climaybe-look-note{pointer-events:auto;max-width:420px;background:#fff;color:#111;border:2px solid ' + COLOR + ';border-radius:6px;padding:8px 10px;box-shadow:0 2px 8px rgba(0,0,0,.2)}' +
    '.climaybe-look-btn{pointer-events:auto;min-height:44px;background:#111;color:#fff;border:0;border-radius:22px;padding:8px 16px;font:600 14px/1.2 system-ui,sans-serif;cursor:pointer}' +
    '.climaybe-look-btn:focus-visible{outline:3px solid ' + COLOR + ';outline-offset:2px}' +
    '[hidden].climaybe-look-box,[hidden].climaybe-look-note{display:none}';
  (doc.head || doc.body).appendChild(style);

  var boxes = [];
  for (var b = 0; b < all.length; b += 1) {
    var box = doc.createElement('div');
    box.className = 'climaybe-look-box';
    box.setAttribute('aria-hidden', 'true');
    box.hidden = true;
    var tag = doc.createElement('span');
    tag.className = 'climaybe-look-tag';
    tag.textContent = 'Changed';
    box.appendChild(tag);
    doc.body.appendChild(box);
    boxes.push(box);
  }

  var ui = doc.createElement('div');
  ui.className = 'climaybe-look-ui';
  var note = doc.createElement('p');
  note.className = 'climaybe-look-note';
  note.setAttribute('role', 'status');
  note.textContent = needs ? NOTE + ' ' + needs : NOTE;
  note.hidden = true;
  ui.appendChild(note);
  var btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = 'climaybe-look-btn';
  ui.appendChild(btn);
  doc.body.appendChild(ui);

  // An element without visible size (empty section, closed drawer) counts as missing.
  var rects = [];
  var update = function () {
    found.length = 0;
    missing.length = 0;
    rects.length = 0;
    var shown = {};
    for (var a = 0; a < all.length; a += 1) {
      var r = all[a].getBoundingClientRect();
      rects.push(r);
      shown[all[a].id] = !!r && r.width > 0 && r.height > 0;
    }
    for (var t = 0; t < targets.length; t += 1) {
      var any = false;
      for (var e = 0; e < targets[t].els.length; e += 1) {
        var el = targets[t].els[e];
        if (!shown[el.id]) continue;
        any = true;
        if (found.indexOf(el) < 0) found.push(el);
      }
      if (!any) missing.push(targets[t].key);
    }
    for (var x = 0; x < boxes.length; x += 1) {
      var vis = shown[all[x].id];
      boxes[x].hidden = !on || !vis;
      if (!on || !vis) continue;
      var s = boxes[x].style;
      s.top = rects[x].top + 'px';
      s.left = rects[x].left + 'px';
      s.width = rects[x].width + 'px';
      s.height = rects[x].height + 'px';
    }
    // On a matched page every key should be there; otherwise the keys may be of another page.
    var needNote = link ? missing.length > 0 : found.length === 0;
    note.hidden = !on || !needNote;
  };
  var queued = false;
  var scrolledTo = null;
  var schedule = function () {
    if (queued || !on) return;
    queued = true;
    var run = function () {
      queued = false;
      update();
      // A section that fills after the page load: go there once, unless the reader moved on.
      if (!scrolledTo && !readerScrolled) scrollToFirst();
    };
    if (win.requestAnimationFrame) win.requestAnimationFrame(run);
    else run();
  };
  var setOn = function (value) {
    on = !!value;
    btn.textContent = on ? 'Highlight: on' : 'Highlight: off';
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    try {
      if (store) store.setItem(STORE_KEY, on ? 'on' : 'off');
    } catch (e) {
      /* storage blocked: the choice lasts until reload */
    }
    update();
  };
  // Height that a sticky or fixed header covers at the top of the window once `el` is up there.
  var headerHeight = function (el) {
    if (!win.getComputedStyle || !doc.body.querySelectorAll) return 0;
    var vh = win.innerHeight || 0;
    var vw = win.innerWidth || 0;
    var elTop = el.getBoundingClientRect().top;
    var list = doc.body.querySelectorAll('*');
    var most = 0;
    for (var c = 0; c < list.length && c < 5000; c += 1) {
      var node = list[c];
      if (node === el || (el.contains && el.contains(node)) || String(node.className).indexOf('climaybe-look') === 0) continue;
      var cs = win.getComputedStyle(node);
      if (!cs || (cs.position !== 'fixed' && cs.position !== 'sticky')) continue;
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      var nr = node.getBoundingClientRect();
      // A bar over the page: wide, not tall (no drawers, overlays or small buttons).
      if (!nr.height || nr.width < vw / 2 || nr.height > vh / 2) continue;
      var bottom = 0;
      if (cs.position === 'fixed') {
        if (nr.top < vh / 2 && nr.bottom > 0) bottom = nr.bottom;
      } else {
        // Sticky: it stays at `top` as long as its parent is in view, so the parent must reach `el`.
        var stickAt = parseFloat(cs.top);
        var parent = node.parentElement;
        var reaches = !parent || parent.getBoundingClientRect().bottom > elTop;
        if (!isNaN(stickAt) && nr.top <= elTop && reaches) bottom = stickAt + nr.height;
      }
      if (bottom > most && bottom <= vh / 2) most = bottom;
    }
    return Math.ceil(most);
  };
  var scrollToFirst = function () {
    if (!on || !found.length || !found[0].scrollIntoView) return;
    scrolledTo = found[0];
    // Room for the header. scroll-margin changes where the scroll stops, never the layout;
    // a scroll-padding of the theme already counts, so only the rest is added.
    var pad = 0;
    try {
      pad = win.getComputedStyle ? parseFloat(win.getComputedStyle(doc.documentElement).scrollPaddingTop) || 0 : 0;
      scrolledTo.style.scrollMarginTop = Math.max(0, headerHeight(scrolledTo) - pad) + 'px';
    } catch (e) {
      /* unknown header: scroll without extra room */
    }
    scrolledTo.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
    if (!win.setTimeout) return;
    // Some headers only become fixed after a scroll: look once more when the page is at rest.
    var target = scrolledTo;
    win.setTimeout(function () {
      if (!on || readerScrolled || target !== scrolledTo) return;
      var before = target.style.scrollMarginTop;
      var after = Math.max(0, headerHeight(target) - pad) + 'px';
      if (after === before) return;
      target.style.scrollMarginTop = after;
      target.scrollIntoView({ block: 'start', behavior: 'auto' });
    }, 900);
  };
  // The reader scrolled by hand: never scroll for them again. (Our own scrollIntoView also fires
  // "scroll", so only input events count.)
  var readerScrolled = false;
  var byReader = function () {
    readerScrolled = true;
  };
  win.addEventListener('wheel', byReader, { passive: true });
  win.addEventListener('touchmove', byReader, { passive: true });
  win.addEventListener('keydown', byReader);
  // A press on the page itself, not on an element in it, is the scroll bar.
  win.addEventListener('mousedown', function (ev) {
    if (ev && ev.target && ev.target === doc.documentElement) byReader();
  });
  btn.addEventListener('click', function () {
    setOn(!on);
  });
  win.addEventListener('scroll', schedule, { passive: true });
  win.addEventListener('resize', schedule, { passive: true });
  win.addEventListener('load', function () {
    update();
    // Late images move the page: scroll once more, unless the reader already scrolled.
    if (!readerScrolled) scrollToFirst();
  });
  if (typeof win.ResizeObserver === 'function') {
    try {
      var ro = new win.ResizeObserver(schedule);
      for (var o = 0; o < all.length; o += 1) ro.observe(all[o]);
      ro.observe(doc.body);
    } catch (e) {
      /* no observer: scroll, resize and load still place the outline */
    }
  }
  setOn(on);
  scrollToFirst();
  return {
    found: found,
    missing: missing,
    setOn: setOn,
    isOn: function () {
      return on;
    },
  };
}

/** The snippet file put into the preview copy. Data and code only; no Liquid tags inside {% raw %}. */
export function lookSnippet(lookHere) {
  const data = safeJsonForScript(pageData(lookHere));
  const code = `(function(){var run=${lookScript.toString()};try{var d=document.getElementById('climaybe-look-data');run(JSON.parse(d.textContent),window,document);}catch(e){}})();`;
  return [
    SNIPPET_HEADER,
    '{%- raw -%}',
    `<script type="application/json" id="climaybe-look-data">${data}</script>`,
    `<script>${code}</script>`,
    '{%- endraw -%}',
    '',
  ].join('\n');
}

/**
 * Position of the last real </body> of a layout, or -1. One inside a Liquid comment, raw or
 * other literal block, an HTML comment, or a <script>/<style>/<template>/<textarea> is text.
 * Plain forward scans (indexOf), so the time grows with the length of the file only.
 * @param {string} layout
 */
export function lastBodyClose(layout) {
  // Liquid first (Shopify renders it before the browser sees HTML): blank out tags, outputs and
  // literal blocks with spaces, so that all positions stay the same.
  const src = String(layout);
  const parts = [];
  let pos = 0;
  while (pos < src.length) {
    const open = src.indexOf('{', pos);
    if (open < 0) break;
    const kind = src[open + 1];
    if (kind !== '%' && kind !== '{') {
      parts.push(src.slice(pos, open + 1));
      pos = open + 1;
      continue;
    }
    const close = src.indexOf(kind === '%' ? '%}' : '}}', open + 2);
    let end = close < 0 ? src.length : close + 2;
    const tag = kind === '%' && close >= 0 ? /^\{%-?\s*(comment|raw|doc|schema|javascript|stylesheet|style)\b/.exec(src.slice(open, open + 200)) : null;
    if (tag) {
      // Comments can be nested, the other blocks cannot.
      const edge = new RegExp(`\\{%-?\\s{0,20}(end)?${tag[1]}\\s{0,20}-?%\\}`, 'g');
      edge.lastIndex = end;
      let depth = 1;
      let m;
      while (depth > 0 && (m = edge.exec(src))) {
        if (m[1]) depth -= 1;
        else if (tag[1] === 'comment') depth += 1;
      }
      end = m ? m.index + m[0].length : src.length;
    }
    parts.push(src.slice(pos, open), ' '.repeat(end - open));
    pos = end;
  }
  parts.push(src.slice(pos));
  const html = parts.join('').replace(/[A-Z]+/g, (c) => c.toLowerCase());
  let at = -1;
  pos = 0;
  while (pos < html.length) {
    const lt = html.indexOf('<', pos);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end < 0) break;
      pos = end + 3;
      continue;
    }
    const block = /^<(script|style|template|textarea|title|iframe|noscript)(?=[\s/>])/.exec(html.slice(lt, lt + 12));
    if (block) {
      const end = html.indexOf(`</${block[1]}`, lt + 1);
      if (end < 0) break;
      pos = end + 2;
      continue;
    }
    if (/^<\/body\s*>/.test(html.slice(lt, lt + 100))) at = lt;
    pos = lt + 1;
  }
  return at;
}

/** Render line before </body>: never on the live theme, never in the theme editor. */
export function lookRenderLine() {
  return `{%- comment -%}${LOOK_MARKER}{%- endcomment -%}{%- if theme.role != 'main' -%}{%- unless request.design_mode -%}{%- render '${LOOK_SNIPPET}' -%}{%- endunless -%}{%- endif -%}`;
}

/**
 * Put the highlight into a theme COPY (the directory that is pushed to the preview theme).
 * Refuses a git checkout. Never throws.
 * @returns {{ injected: boolean, reason: string }}
 */
export function injectLook(dir, lookHere, log = () => {}) {
  const done = (injected, reason) => {
    log(`look-here inject: ${injected ? 'added' : 'skipped'} (${reason})`);
    return { injected, reason };
  };
  try {
    if (!dir || !existsSync(dir)) return done(false, 'no theme copy');
    if (existsSync(join(dir, '.git'))) return done(false, 'this is a git checkout, not the preview copy');
    const data = pageData(lookHere);
    if (!data.links.some((l) => l.sections.length)) return done(false, 'no changed section to outline');
    const layoutPath = join(dir, 'layout', 'theme.liquid');
    if (!existsSync(layoutPath)) return done(false, 'layout/theme.liquid not found');
    const layout = readFileSync(layoutPath, 'utf8');
    if (layout.includes(LOOK_MARKER)) return done(false, 'already added');
    const at = lastBodyClose(layout);
    if (at < 0) return done(false, 'layout/theme.liquid has no </body>; the preview goes out without the highlight');
    const snippetPath = join(dir, 'snippets', `${LOOK_SNIPPET}.liquid`);
    if (existsSync(snippetPath) && !readFileSync(snippetPath, 'utf8').startsWith(SNIPPET_HEADER)) {
      return done(false, `snippets/${LOOK_SNIPPET}.liquid exists and is not ours`);
    }
    mkdirSync(join(dir, 'snippets'), { recursive: true });
    writeFileSync(snippetPath, lookSnippet(lookHere));
    writeFileSync(layoutPath, `${layout.slice(0, at)}${lookRenderLine()}\n${layout.slice(at)}`);
    return done(true, `${data.links.reduce((n, l) => n + l.sections.length, 0)} section key(s)`);
  } catch (err) {
    return done(false, `error: ${err?.message || err}`);
  }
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
 * @param {{ root: string, configFile?: string, targets: string[], body: string, files: Array<{filename:string,status?:string}>, log?: (m:string)=>void }} input
 * @returns {Map<string, { version: 1, alias: string, domain: string, links: object[] }>}
 */
export function computeLookHere({ root, configFile = join(root, 'climaybe.config.json'), targets, body, files, log = () => {} }) {
  const config = readJsonFile(configFile) || {};
  const previewLinks = config.preview_links && typeof config.preview_links === 'object' ? config.preview_links : {};
  let qaConfig = null;
  for (const name of ['config.yml', 'config.yaml']) {
    const p = join(root, 'qa', name);
    if (!existsSync(p)) continue;
    try {
      qaConfig = parseYamlLite(readText(root, `qa/${name}`));
    } catch (err) {
      log(`look-here: qa/${name} could not be read (${err.message}); using defaults`);
    }
    break;
  }
  if (!qaConfig && existsSync(join(root, 'qa', 'config.json'))) qaConfig = parseThemeJson(readText(root, 'qa/config.json'));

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
    if (links.length) {
      const theme = themeFor(alias);
      links = links.map((l) => ({ ...l, sections: sectionKeysFor(theme, files, alias, templateKeyForPath(theme, l.path)) }));
    }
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
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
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

export async function main(env = process.env, root = env.LOOK_HERE_ROOT || process.cwd()) {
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
  const result = computeLookHere({ root, configFile: env.LOOK_HERE_CONFIG || undefined, targets, body: pr.body, files: pr.files, log });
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

/**
 * `node look-here.mjs inject <theme-copy-dir> <look-here-<alias>.json>`
 * Only for the preview copy; a missing data file means nothing to add. Always exits 0.
 */
export function mainInject(args, log = (m) => console.log(m)) {
  const [dir, dataFile] = args;
  if (!dir) {
    log('look-here inject: skipped (no theme copy given)');
    return 0;
  }
  const data = dataFile && existsSync(dataFile) && statSync(dataFile).size <= 65536 ? readJsonFile(dataFile) : null;
  if (!data) {
    log('look-here inject: skipped (no look-here data for this store)');
    return 0;
  }
  injectLook(dir, data, log);
  return 0;
}

if (isCli && process.argv[2] === 'inject') {
  try {
    mainInject(process.argv.slice(3));
  } catch (err) {
    console.log(`look-here inject: skipped (${err?.message || err})`);
  }
  process.exitCode = 0;
} else if (isCli) {
  main().catch((err) => {
    console.log(`look-here: skipped (${err?.message || err})`);
    process.exitCode = 0;
  });
}
