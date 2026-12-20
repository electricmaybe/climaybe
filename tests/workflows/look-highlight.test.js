import '../clear-git-env.js';
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, copyFileSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  liquidRefs,
  loadThemeForStore,
  linksFromFiles,
  computeLookHere,
  sectionKeysFor,
  safeJsonForScript,
  pageData,
  lookScript,
  lookSnippet,
  lastBodyClose,
  lookRenderLine,
  injectLook,
  mainInject,
  LOOK_MARKER,
  LOOK_NOTE,
} from '../../src/workflows/helpers/look-here.mjs';

const HELPER = join(process.cwd(), 'src', 'workflows', 'helpers', 'look-here.mjs');
const WORKFLOWS_DIR = join(process.cwd(), 'src', 'workflows');
const PREVIEW_DIR = join(WORKFLOWS_DIR, 'preview');

const LAYOUT = "<html><head></head><body>{% sections 'header-group' %}{% section 'announcement' %}{{ content_for_layout }}</body></html>";

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

function theme(files) {
  return writeTree(mkdtempSync(join(tmpdir(), 'climaybe-look-hl-')), { 'layout/theme.liquid': LAYOUT, ...files });
}

const changed = (...names) => names.map((filename) => ({ filename, status: 'modified' }));
const silent = () => {};

const LOOK_DATA = {
  version: 1,
  alias: 'store-a',
  domain: '',
  links: [{ path: '/products/sample', label: 'Product page', what: 'x', needs: '', source: 'files', sections: [{ t: 'template', k: 'main' }] }],
};

// ---------------------------------------------------------------------------

describe('look-highlight: part 1 helper fixes', () => {
  it('content_for "block" finds type: also after other arguments', () => {
    assert.deepStrictEqual(liquidRefs(`{% content_for "block", type: "a", id: "x" %}`), ['block:a']);
    assert.deepStrictEqual(liquidRefs(`{% content_for "block", id: "x", type: "b" %}`), ['block:b']);
    assert.deepStrictEqual(liquidRefs(`{% content_for 'block', id: 'x', closest.product: product, type: 'c' %}`), ['block:c']);
    assert.deepStrictEqual(liquidRefs(`{% content_for "blocks" %}`), []);
  });

  it('a block used with id: before type: leads to the page', () => {
    const root = theme({
      'templates/product.json': { sections: { main: { type: 'main-product' } }, order: ['main'] },
      'sections/main-product.liquid': `{% content_for "block", id: "price", type: "price-line" %}`,
      'blocks/price-line.liquid': 'x',
    });
    const out = linksFromFiles(loadThemeForStore(root, 'store-a'), changed('blocks/price-line.liquid'), 'store-a', { samples: { product: '/products/sample' } });
    assert.deepStrictEqual(out.map((l) => [l.path, l.sections]), [['/products/sample', [{ t: 'template', k: 'main' }]]]);
    rmSync(root, { recursive: true, force: true });
  });

  it('a disabled section gives no link and no highlight key', () => {
    const root = theme({
      'templates/index.json': { sections: { hero: { type: 'hero', disabled: true }, list: { type: 'list' } }, order: ['hero', 'list'] },
      'templates/product.json': { sections: { a: { type: 'hero' }, b: { type: 'hero', disabled: true } }, order: ['a', 'b'] },
      'sections/header-group.json': { type: 'header', sections: { bar: { type: 'hero', disabled: true } }, order: ['bar'] },
      'sections/hero.liquid': 'x',
    });
    const t = loadThemeForStore(root, 'store-a');
    const out = linksFromFiles(t, changed('sections/hero.liquid'), 'store-a', { samples: { product: '/products/sample' } });
    assert.deepStrictEqual(out.map((l) => l.path), ['/products/sample']);
    assert.deepStrictEqual(out[0].sections, [{ t: 'template', k: 'a' }]);
    assert.deepStrictEqual(sectionKeysFor(t, changed('sections/hero.liquid'), 'store-a', 'index'), []);
    rmSync(root, { recursive: true, force: true });
  });
});

describe('look-highlight: section keys per page', () => {
  it('template sections, section groups and fixed sections', () => {
    const root = theme({
      'templates/product.json': { sections: { main: { type: 'main-product' }, 'rec-1': { type: 'recs' } }, order: ['main', 'rec-1'] },
      'sections/header-group.json': { type: 'header', sections: { header: { type: 'header' } }, order: ['header'] },
      'sections/main-product.liquid': "{% render 'price' %}",
      'sections/header.liquid': "{% render 'price' %}",
      'sections/announcement.liquid': "{% render 'price' %}",
      'sections/recs.liquid': 'x',
      'snippets/price.liquid': 'x',
    });
    const t = loadThemeForStore(root, 'store-a');
    assert.deepStrictEqual(sectionKeysFor(t, changed('snippets/price.liquid'), 'store-a', 'product'), [
      { t: 'template', k: 'main' },
      { t: 'group', k: 'header' },
      { t: 'static', k: 'announcement' },
    ]);
    // A changed section group outlines its sections; a changed template alone gives no key.
    assert.deepStrictEqual(sectionKeysFor(t, changed('sections/header-group.json'), 'store-a', 'product'), [{ t: 'group', k: 'header' }]);
    assert.deepStrictEqual(sectionKeysFor(t, changed('templates/product.json'), 'store-a', 'product'), []);
    rmSync(root, { recursive: true, force: true });
  });

  it('links from the PR description get the keys of their page too', () => {
    const root = theme({
      'templates/page.quick-order.json': { sections: { form: { type: 'quick-order' } }, order: ['form'] },
      'templates/page.json': { sections: { main: { type: 'main-page' } }, order: ['main'] },
      'sections/quick-order.liquid': 'x',
    });
    const body = '```look-here\nstore-a | /pages/order?view=quick-order | The form | Only with a B2B login\n```';
    const out = computeLookHere({ root, targets: ['store-a'], body, files: changed('sections/quick-order.liquid'), log: silent });
    const link = out.get('store-a').links[0];
    assert.strictEqual(link.source, 'block');
    assert.deepStrictEqual(link.sections, [{ t: 'template', k: 'form' }]);
    rmSync(root, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------

describe('look-highlight: inject into the preview copy', () => {
  const copy = (layout) => writeTree(mkdtempSync(join(tmpdir(), 'climaybe-look-copy-')), layout === null ? {} : { 'layout/theme.liquid': layout });

  it('adds the snippet and one render line before </body>; a second run does not add it twice', () => {
    const dir = copy('<html><body><main></main></body>\n</html>');
    assert.strictEqual(injectLook(dir, LOOK_DATA, silent).injected, true);
    assert.strictEqual(injectLook(dir, LOOK_DATA, silent).injected, false);
    const layout = readFileSync(join(dir, 'layout', 'theme.liquid'), 'utf8');
    assert.strictEqual(layout.split(LOOK_MARKER).length - 1, 1);
    assert.ok(layout.indexOf(LOOK_MARKER) < layout.indexOf('</body>'));
    assert.ok(layout.startsWith('<html><body><main></main>'));
    assert.ok(existsSync(join(dir, 'snippets', 'climaybe-look.liquid')));
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses the last </body> (any case)', () => {
    const dir = copy("<body>{% comment %}</body>{% endcomment %}<p></p></BODY >");
    injectLook(dir, LOOK_DATA, silent);
    const layout = readFileSync(join(dir, 'layout', 'theme.liquid'), 'utf8');
    assert.ok(layout.indexOf(LOOK_MARKER) > layout.indexOf('<p></p>'));
    rmSync(dir, { recursive: true, force: true });
  });

  it('the line goes before the last real </body>, not into text that looks like one', () => {
    const real = '<main></main></body>';
    const layouts = [
      `${real}{% comment %}</body>{% endcomment %}`,
      `${real}{%- comment -%}{% comment %}a{% endcomment %}</body>{%- endcomment -%}`,
      `${real}<!-- </body> -->`,
      `${real}<script>var a = "</body>";</script>`,
      `${real}<SCRIPT type="x">var a = "</body>";</SCRIPT>`,
      `${real}{% raw %}</body>{% endraw %}`,
      `${real}{% # </body> %}`,
      `${real}{{ '</body>' }}`,
      `<!-- </body> --><script>"</body>"</script>${real}</html>`,
    ];
    for (const l of layouts) assert.strictEqual(lastBodyClose(l), l.indexOf(real) + '<main></main>'.length, l);
    for (const l of ['<!-- </body> -->', '<script>"</body>"</script>', '{% comment %}</body>{% endcomment %}', '<!-- </body>']) assert.strictEqual(lastBodyClose(l), -1, l);
    const started = Date.now();
    lastBodyClose('{'.repeat(300000) + '<'.repeat(300000));
    lastBodyClose('{% comment %}'.repeat(30000));
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  });

  it('a layout without </body> is skipped with a log line; nothing is written', () => {
    const dir = copy('<html>{{ content_for_layout }}</html>');
    const logs = [];
    const r = injectLook(dir, LOOK_DATA, (m) => logs.push(m));
    assert.strictEqual(r.injected, false);
    assert.match(logs.join('\n'), /no <\/body>.*without the highlight/);
    assert.strictEqual(readFileSync(join(dir, 'layout', 'theme.liquid'), 'utf8'), '<html>{{ content_for_layout }}</html>');
    assert.ok(!existsSync(join(dir, 'snippets')));
    rmSync(dir, { recursive: true, force: true });
  });

  it('no data, no section key, no layout, a git checkout, or a theme snippet with the same name → skipped', () => {
    const dir = copy('<body></body>');
    assert.strictEqual(mainInject([dir, join(dir, 'missing.json')], silent), 0);
    assert.strictEqual(injectLook(dir, { links: [{ path: '/', sections: [] }] }, silent).injected, false);
    assert.strictEqual(injectLook(copy(null), LOOK_DATA, silent).injected, false);
    mkdirSync(join(dir, '.git'));
    assert.strictEqual(injectLook(dir, LOOK_DATA, silent).injected, false);
    rmSync(join(dir, '.git'), { recursive: true });
    writeTree(dir, { 'snippets/climaybe-look.liquid': 'theme file' });
    assert.strictEqual(injectLook(dir, LOOK_DATA, silent).injected, false);
    assert.strictEqual(readFileSync(join(dir, 'snippets', 'climaybe-look.liquid'), 'utf8'), 'theme file');
    assert.strictEqual(readFileSync(join(dir, 'layout', 'theme.liquid'), 'utf8'), '<body></body>');
    rmSync(dir, { recursive: true, force: true });
  });

  it('the render line has both locks: not on the live theme, not in the theme editor', () => {
    const line = lookRenderLine();
    assert.match(line, /\{%-? if theme\.role != 'main' -?%\}/);
    assert.match(line, /\{%-? unless request\.design_mode -?%\}/);
    assert.ok(line.indexOf("theme.role != 'main'") < line.indexOf("render 'climaybe-look'"));
    assert.ok(line.indexOf('request.design_mode') < line.indexOf("render 'climaybe-look'"));
  });

  it('text with </script>, <!-- and Liquid tags stays harmless', () => {
    const evil = 'a </script><script>alert(1)</script> <!-- {{ shop.name }} {% render "x" %} \u2028 \\ "q" & b';
    const json = safeJsonForScript({ needs: evil, [evil]: 1 });
    assert.ok(!/<|>|&|\{\{|\{%|%\}|\u2028/.test(json), json);
    assert.deepStrictEqual(JSON.parse(json), { needs: evil, [evil]: 1 });

    const snippet = lookSnippet({ links: [{ path: '/products/a', needs: evil, sections: [{ t: 'template', k: 'main' }, { t: 'x', k: 'y' }, { t: 'static', k: 'a b' }] }] });
    assert.strictEqual((snippet.match(/<\/script/gi) || []).length, 2, 'only the two closing tags of the snippet itself');
    assert.ok(!/<!--/.test(snippet));
    const raw = snippet.slice(snippet.indexOf('{%- raw -%}') + '{%- raw -%}'.length, snippet.indexOf('{%- endraw -%}'));
    assert.ok(!/\{\{|\{%/.test(raw), 'no Liquid inside the raw part');
    const data = JSON.parse(raw.match(/<script type="application\/json" id="climaybe-look-data">(.*)<\/script>\n<script>/)[1]);
    assert.deepStrictEqual(data.links[0].sections, [{ t: 'template', k: 'main' }]);
    assert.ok(!/<script|<\/script/i.test(data.links[0].needs), 'tags are removed from the text before it is stored');
  });

  it('pageData checks the data again', () => {
    const d = pageData({
      links: [
        { path: 'https://evil.example/x', sections: [{ t: 'template', k: 'a' }] },
        { path: '/checkout', sections: [{ t: 'template', k: 'a' }] },
        { path: '/cart', needs: 'x'.repeat(500), sections: [{ t: 'template', k: '"><img>' }, { t: 'group', k: 'ok-1' }] },
      ],
    });
    assert.deepStrictEqual(d.links.map((l) => [l.path, l.sections]), [['/cart', [{ t: 'group', k: 'ok-1' }]]]);
    assert.ok(d.links[0].needs.length <= 140);
  });
});

// ---------------------------------------------------------------------------
// The proof: the checkout never changes; only the preview copy has the highlight.
// The shell below is taken from the workflow files themselves and run in a temp git repo.
// ---------------------------------------------------------------------------

/** The `run: |` body of a step, dedented. */
function stepRun(yml, name) {
  const start = yml.indexOf(`- name: ${name}`);
  assert.ok(start > 0, `step "${name}" present`);
  const lines = yml.slice(start).split('\n');
  const runAt = lines.findIndex((l) => /^\s+run: \|\s*$/.test(l));
  assert.ok(runAt > 0, 'run block');
  const indent = lines[runAt + 1].match(/^ */)[0].length;
  const out = [];
  for (const l of lines.slice(runAt + 1)) {
    if (l.trim() && l.match(/^ */)[0].length < indent) break;
    out.push(l.slice(indent));
  }
  return out.join('\n');
}

function gitThemeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'climaybe-look-repo-'));
  writeTree(repo, {
    'layout/theme.liquid': LAYOUT,
    'templates/product.json': { sections: { main: { type: 'main-product' } }, order: ['main'] },
    'sections/main-product.liquid': 'x',
    'stores/store-a/templates/product.json': { sections: { main: { type: 'main-product' }, extra: { type: 'main-product' } }, order: ['main', 'extra'] },
  });
  mkdirSync(join(repo, '.github', 'climaybe'), { recursive: true });
  copyFileSync(HELPER, join(repo, '.github', 'climaybe', 'look-here.mjs'));
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'add', '-A');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
  const runnerTemp = mkdtempSync(join(tmpdir(), 'climaybe-look-rt-'));
  writeTree(runnerTemp, { 'look-here/look-here-store-a.json': LOOK_DATA });
  return { repo, runnerTemp, status: () => git('status', '--porcelain').stdout };
}

function runBash(script, cwd, env) {
  const r = spawnSync('bash', ['-c', script], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

describe('look-highlight: the checkout never changes', () => {
  it('reusable-publish-pr-preview-store.yml: overlay + inject only in the copy; the push uses that copy', () => {
    const yml = readFileSync(join(PREVIEW_DIR, 'reusable-publish-pr-preview-store.yml'), 'utf8');
    const { repo, runnerTemp, status } = gitThemeRepo();
    assert.strictEqual(status(), '');
    const out = runBash(stepRun(yml, 'Prepare the preview copy (stores/<alias>/ overlay, highlight)'), repo, { RUNNER_TEMP: runnerTemp, STORE_ALIAS: 'store-a' });
    assert.match(out, /look-here inject: added/);
    assert.strictEqual(status(), '', 'git status --porcelain is empty');
    assert.ok(!existsSync(join(repo, 'snippets')));
    const dir = join(runnerTemp, 'preview-theme');
    assert.ok(readFileSync(join(dir, 'layout', 'theme.liquid'), 'utf8').includes(LOOK_MARKER));
    assert.ok(existsSync(join(dir, 'snippets', 'climaybe-look.liquid')));
    assert.ok(readFileSync(join(dir, 'templates', 'product.json'), 'utf8').includes('extra'), 'overlay is in the copy');
    assert.ok(!existsSync(join(dir, '.git')));
    // Every push of this workflow uses the copy.
    const pushes = yml.match(/shopify theme push[\s\S]*?--json/g);
    assert.strictEqual(pushes.length, 2);
    for (const p of pushes) assert.match(p, /--path "\$RUNNER_TEMP\/preview-theme"/);
    assert.ok(yml.indexOf('- name: Prepare the preview copy') < yml.indexOf('- name: Push unpublished preview theme'));
    rmSync(repo, { recursive: true, force: true });
    rmSync(runnerTemp, { recursive: true, force: true });
  });

  it('pr-update.yml: copy, overlay and inject (the real loop body) leave the checkout clean', () => {
    const yml = readFileSync(join(PREVIEW_DIR, 'pr-update.yml'), 'utf8');
    const run = stepRun(yml, 'Push unpublished preview theme per store');
    const from = run.indexOf('DIR="$RUNNER_TEMP/theme-${i}"');
    const to = run.indexOf('# One unpublished theme per PR and store');
    assert.ok(from > 0 && to > from);
    const body = run.slice(from, to);
    const inject = body.indexOf('look-here.mjs inject "$DIR"');
    assert.ok(inject > body.indexOf('Overlaying stores/'), 'inject after the overlay');
    assert.ok(run.indexOf('look-here.mjs inject') < run.indexOf('shopify theme push'), 'inject before the push');
    for (const p of run.match(/shopify theme push --path "\$DIR"/g) || []) assert.ok(p);
    assert.strictEqual((run.match(/shopify theme push/g) || []).length, (run.match(/shopify theme push --path "\$DIR"/g) || []).length);
    assert.match(body, /env -u SECRETS_JSON/);

    const { repo, runnerTemp, status } = gitThemeRepo();
    const out = runBash(`set -euo pipefail\ni=0\nALIAS=store-a\nPR_NUMBER=7\n${body}\necho "DIR=$DIR"`, repo, { RUNNER_TEMP: runnerTemp, SECRETS_JSON: '{}' });
    assert.match(out, /look-here inject: added/);
    assert.strictEqual(status(), '', 'git status --porcelain is empty');
    const dir = join(runnerTemp, 'theme-0');
    assert.ok(readFileSync(join(dir, 'layout', 'theme.liquid'), 'utf8').includes(LOOK_MARKER));
    assert.ok(existsSync(join(dir, 'snippets', 'climaybe-look.liquid')));
    rmSync(repo, { recursive: true, force: true });
    rmSync(runnerTemp, { recursive: true, force: true });
  });

  it('only the two preview publish workflows call the inject step; nothing outside preview/ names it', () => {
    const files = [];
    const walk = (d) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else files.push(relative(WORKFLOWS_DIR, p).split('\\').join('/'));
      }
    };
    walk(WORKFLOWS_DIR);
    const callers = files.filter((f) => /\.ya?ml$/.test(f) && /look-here\.mjs inject/.test(readFileSync(join(WORKFLOWS_DIR, f), 'utf8')));
    assert.deepStrictEqual(callers.sort(), ['preview/pr-update.yml', 'preview/reusable-publish-pr-preview-store.yml']);
    // helpers/look-here.mjs is the helper itself (installed only with the preview workflows).
    const outside = files.filter((f) => !f.startsWith('preview/') && f !== 'helpers/look-here.mjs');
    assert.ok(outside.some((f) => /staging|main|live|release/.test(f)), 'the staging/main/live/release workflows are checked');
    for (const f of outside) {
      const text = readFileSync(join(WORKFLOWS_DIR, f), 'utf8');
      assert.ok(!/climaybe-look|look-here|inject/.test(text), `${f} must not name the highlight`);
    }
  });

  it('only the "Look here" links end in #climaybe-look; the general preview links do not', () => {
    const yml = readFileSync(join(PREVIEW_DIR, 'reusable-comment-on-pr.yml'), 'utf8');
    const start = yml.indexOf('// look-here-render:start');
    const end = yml.indexOf('// look-here-render:end');
    const outside = yml.slice(0, start) + yml.slice(end);
    assert.match(yml.slice(start, end), /url\.hash = 'climaybe-look'/);
    assert.ok(!/#climaybe-look|hash = 'climaybe-look'/.test(outside));
  });
});

// ---------------------------------------------------------------------------
// A small DOM test of the page script (fake DOM, no browser).
// ---------------------------------------------------------------------------

class El {
  constructor(tag, id = '') {
    this.tagName = tag;
    this.id = id;
    this.children = [];
    this.attrs = {};
    this.style = {};
    this.hidden = false;
    this.textContent = '';
    this.className = '';
    this.listeners = {};
    this.scrolled = null;
    this.rect = { top: 10, left: 0, width: 100, height: 50 };
  }
  appendChild(c) {
    this.children.push(c);
    return c;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  addEventListener(t, f) {
    (this.listeners[t] ||= []).push(f);
  }
  click() {
    for (const f of this.listeners.click || []) f();
  }
  getBoundingClientRect() {
    return { ...this.rect };
  }
  scrollIntoView(o) {
    this.scrolled = o;
  }
}

function page({ path = '/products/sample', search = '', hash = '#climaybe-look', ids = [], storage = {}, reduced = false, observer = true } = {}) {
  const body = new El('body');
  const head = new El('head');
  const sections = ids.map((id) => body.appendChild(new El('div', id)));
  const doc = {
    body,
    head,
    createElement: (t) => new El(t),
    querySelectorAll: (sel) => (sel === '[id^="shopify-section-"]' ? sections : []),
    getElementById: () => null,
  };
  const listeners = {};
  const observers = [];
  const win = {
    location: { pathname: path, search, hash },
    sessionStorage: { getItem: (k) => (k in storage ? storage[k] : null), setItem: (k, v) => (storage[k] = v) },
    matchMedia: () => ({ matches: reduced }),
    addEventListener(t, f) {
      (listeners[t] ||= []).push(f);
    },
    requestAnimationFrame: (f) => f(),
  };
  if (observer) {
    win.ResizeObserver = class {
      constructor(cb) {
        this.cb = cb;
        this.targets = [];
        observers.push(this);
      }
      observe(el) {
        this.targets.push(el);
      }
    };
  }
  const fire = (t) => {
    for (const f of listeners[t] || []) f({ type: t });
  };
  /** The browser tells the observer that sizes changed. */
  const resized = () => {
    for (const o of observers) o.cb([]);
  };
  const ui = () => body.children.find((c) => c.className === 'climaybe-look-ui');
  const boxes = () => body.children.filter((c) => c.className === 'climaybe-look-box');
  const note = () => ui().children.find((c) => c.className === 'climaybe-look-note');
  const shownBoxes = () => boxes().filter((b) => !b.hidden);
  return { win, doc, body, sections, storage, ui, boxes, note, shownBoxes, fire, resized, observers, listeners };
}

const data = (sections, needs = '', path = '/products/sample') => ({ links: [{ path, needs, sections }] });

describe('look-highlight: page script (DOM)', () => {
  it('section present → outlined with "Changed", scrolled to, no note', () => {
    const p = page({ ids: ['shopify-section-template--123__main', 'shopify-section-template--123__other'] });
    const api = lookScript(data([{ t: 'template', k: 'main' }]), p.win, p.doc);
    assert.deepStrictEqual(api.found.map((e) => e.id), ['shopify-section-template--123__main']);
    assert.strictEqual(p.boxes().length, 1);
    assert.strictEqual(p.boxes()[0].children[0].textContent, 'Changed');
    assert.strictEqual(p.boxes()[0].style.height, '50px');
    assert.deepStrictEqual(p.sections[0].scrolled, { block: 'start', behavior: 'smooth' });
    assert.ok(p.note().hidden, 'no note');
    const btn = p.ui().children.find((c) => c.tagName === 'button');
    assert.strictEqual(btn.textContent, 'Highlight: on');
    assert.strictEqual(btn.attrs['aria-pressed'], 'true');
    assert.strictEqual(btn.type, 'button');
  });

  it('section missing → a note with the "what is needed" text', () => {
    const p = page({ ids: ['shopify-section-template--1__main'] });
    const api = lookScript(data([{ t: 'template', k: 'quick-order' }], 'Only with a B2B login.'), p.win, p.doc);
    assert.strictEqual(api.found.length, 0);
    assert.strictEqual(api.missing.length, 1);
    const note = p.ui().children.find((c) => c.className === 'climaybe-look-note');
    assert.strictEqual(note.textContent, `${LOOK_NOTE} Only with a B2B login.`);
    assert.strictEqual(note.attrs.role, 'status');
  });

  it('two sections (template + section group + fixed section), first one scrolled to; reduced motion respected', () => {
    const p = page({
      reduced: true,
      ids: ['shopify-section-sections--9__header', 'shopify-section-template--1__main', 'shopify-section-announcement', 'shopify-section-template--1__header'],
    });
    const api = lookScript(data([{ t: 'template', k: 'main' }, { t: 'group', k: 'header' }, { t: 'static', k: 'announcement' }]), p.win, p.doc);
    assert.deepStrictEqual(api.found.map((e) => e.id), ['shopify-section-template--1__main', 'shopify-section-sections--9__header', 'shopify-section-announcement']);
    assert.strictEqual(p.boxes().length, 3);
    assert.deepStrictEqual(p.sections[1].scrolled, { block: 'start', behavior: 'auto' });
  });

  it('off switch: hides the outlines and the note, remembered for the tab', () => {
    const p = page({ ids: ['shopify-section-template--1__main'] });
    const api = lookScript(data([{ t: 'template', k: 'main' }, { t: 'template', k: 'gone' }]), p.win, p.doc);
    const btn = p.ui().children.find((c) => c.tagName === 'button');
    btn.click();
    assert.strictEqual(api.isOn(), false);
    assert.ok(p.boxes().every((b) => b.hidden));
    assert.ok(p.ui().children.find((c) => c.className === 'climaybe-look-note').hidden);
    assert.strictEqual(btn.textContent, 'Highlight: off');
    assert.strictEqual(btn.attrs['aria-pressed'], 'false');
    assert.strictEqual(p.storage['climaybe-look'], 'off');
    // Reload in the same tab: stays off, no scrolling.
    const again = page({ ids: ['shopify-section-template--1__main'], storage: p.storage });
    assert.strictEqual(lookScript(data([{ t: 'template', k: 'main' }]), again.win, again.doc).isOn(), false);
    assert.strictEqual(again.sections[0].scrolled, null);
  });

  it('off by default: without #climaybe-look nothing happens', () => {
    const p = page({ hash: '', ids: ['shopify-section-template--1__main'] });
    assert.strictEqual(lookScript(data([{ t: 'template', k: 'main' }]), p.win, p.doc), null);
    assert.strictEqual(p.body.children.length, 1);
    assert.strictEqual(p.doc.head.children.length, 0);
  });

  it('matches the page by path and ?view=; another page uses all keys', () => {
    const d = { links: [{ path: '/pages/x?view=quick-order', needs: '', sections: [{ t: 'template', k: 'a' }] }, { path: '/', needs: '', sections: [{ t: 'template', k: 'b' }] }] };
    const p = page({ path: '/en/pages/x/', search: '?view=quick-order', ids: ['shopify-section-template--1__a', 'shopify-section-template--1__b'] });
    assert.deepStrictEqual(lookScript(d, p.win, p.doc).found.map((e) => e.id), ['shopify-section-template--1__a']);
    const other = page({ path: '/collections/all', ids: ['shopify-section-template--1__b'] });
    assert.deepStrictEqual(lookScript(d, other.win, other.doc).found.map((e) => e.id), ['shopify-section-template--1__b']);
  });

  it('point 1: the on/off button and the note sit above the preview bar (68px, fixed at the bottom)', () => {
    const p = page({ ids: ['shopify-section-template--1__main'] });
    lookScript(data([{ t: 'template', k: 'main' }]), p.win, p.doc);
    const css = p.doc.head.children[0].textContent;
    const rule = css.match(/\.climaybe-look-ui\{([^}]*)\}/)[1];
    assert.match(rule, /bottom:calc\(80px \+ env\(safe-area-inset-bottom, 0px\)\)/);
    assert.ok(!/bottom:8px/.test(rule));
    const px = Number(rule.match(/bottom:calc\((\d+)px/)[1]);
    assert.ok(px > 68, 'clears the 68px preview bar');
  });

  it('point 2: a section without visible size counts as missing; decided again on load and on size change', () => {
    const p = page({ ids: ['shopify-section-template--1__main'] });
    p.sections[0].rect = { top: 0, left: 0, width: 0, height: 0 }; // empty section / closed drawer
    const api = lookScript(data([{ t: 'template', k: 'main' }], 'Open the drawer.'), p.win, p.doc);
    assert.strictEqual(api.found.length, 0);
    assert.deepStrictEqual(api.missing, [{ t: 'template', k: 'main' }]);
    assert.strictEqual(p.shownBoxes().length, 0);
    assert.ok(!p.note().hidden);
    assert.strictEqual(p.note().textContent, `${LOOK_NOTE} Open the drawer.`);
    assert.strictEqual(p.sections[0].scrolled, null, 'nothing to scroll to');

    // Width without height is still not visible.
    p.sections[0].rect = { top: 0, left: 0, width: 300, height: 0 };
    p.fire('load');
    assert.strictEqual(api.found.length, 0);

    // A script fills the section: the size change makes it found, outlined, and the note goes.
    p.sections[0].rect = { top: 40, left: 0, width: 300, height: 120 };
    p.resized();
    assert.deepStrictEqual(api.found.map((e) => e.id), ['shopify-section-template--1__main']);
    assert.strictEqual(api.missing.length, 0);
    assert.strictEqual(p.shownBoxes().length, 1);
    assert.strictEqual(p.boxes()[0].style.height, '120px');
    assert.ok(p.note().hidden);

    // And emptied again (closed): missing again.
    p.sections[0].rect = { top: 0, left: 0, width: 0, height: 0 };
    p.fire('load');
    assert.strictEqual(p.shownBoxes().length, 0);
    assert.ok(!p.note().hidden);
  });

  it('point 2: the turned-off highlight keeps the note hidden after a size change', () => {
    const p = page({ ids: ['shopify-section-template--1__main'], storage: { 'climaybe-look': 'off' } });
    p.sections[0].rect = { top: 0, left: 0, width: 0, height: 0 };
    lookScript(data([{ t: 'template', k: 'main' }]), p.win, p.doc);
    p.resized();
    p.fire('load');
    assert.ok(p.note().hidden);
    assert.strictEqual(p.shownBoxes().length, 0);
  });

  it('point 3: after a redirect to a translated handle, the links with the same ?view= are used', () => {
    const d = {
      links: [
        { path: '/pages/contact?view=quick-order', needs: 'Only with a B2B login.', sections: [{ t: 'template', k: 'form' }] },
        { path: '/products/sample', needs: 'Other text.', sections: [{ t: 'template', k: 'main' }] },
      ],
    };
    // The path does not match (translated handle, trailing slash); the view does.
    const p = page({ path: '/nb/pages/kontakt/', search: '?view=quick-order', ids: ['shopify-section-template--1__main'] });
    const api = lookScript(d, p.win, p.doc);
    assert.deepStrictEqual(api.missing, [{ t: 'template', k: 'form' }], 'only the keys of the quick-order link');
    assert.strictEqual(api.found.length, 0, 'the product key is not used here');
    assert.ok(!p.note().hidden, 'nothing visible → note');
    assert.strictEqual(p.note().textContent, `${LOOK_NOTE} Only with a B2B login.`);

    const shown = page({ path: '/nb/pages/kontakt/', search: '?view=quick-order', ids: ['shopify-section-template--1__form'] });
    assert.deepStrictEqual(lookScript(d, shown.win, shown.doc).found.map((e) => e.id), ['shopify-section-template--1__form']);
    assert.ok(shown.note().hidden);
  });

  it('point 3: no path and no view match → all links; same "what is needed" text only; note only when none is visible', () => {
    const same = {
      links: [
        { path: '/pages/a', needs: 'Only with a B2B login.', sections: [{ t: 'template', k: 'a' }] },
        { path: '/pages/b', needs: 'Only with a B2B login.', sections: [{ t: 'template', k: 'b' }, { t: 'template', k: 'a' }] },
      ],
    };
    const p = page({ path: '/nb/pages/oversatt', ids: ['shopify-section-template--1__other'] });
    const api = lookScript(same, p.win, p.doc);
    assert.deepStrictEqual(api.missing, [{ t: 'template', k: 'a' }, { t: 'template', k: 'b' }], 'keys of all links, once each');
    assert.strictEqual(p.note().textContent, `${LOOK_NOTE} Only with a B2B login.`);
    assert.ok(!p.note().hidden);

    const differ = { links: [{ ...same.links[0] }, { ...same.links[1], needs: 'Something else.' }] };
    const q = page({ path: '/nb/pages/oversatt', ids: [] });
    lookScript(differ, q.win, q.doc);
    assert.strictEqual(q.note().textContent, LOOK_NOTE, 'different texts → no text');

    // One key visible, the other not: the keys may be of another page, so no note.
    const r = page({ path: '/nb/pages/oversatt', ids: ['shopify-section-template--1__b'] });
    const apiR = lookScript(same, r.win, r.doc);
    assert.strictEqual(apiR.found.length, 1);
    assert.strictEqual(apiR.missing.length, 1);
    assert.ok(r.note().hidden);

    // A view that no link has → all links.
    const s = page({ path: '/nb/pages/oversatt', search: '?view=other', ids: ['shopify-section-template--1__a'] });
    assert.deepStrictEqual(lookScript(same, s.win, s.doc).found.map((e) => e.id), ['shopify-section-template--1__a']);
  });

  it('point 3: a matched page still shows the note when one of its keys is missing', () => {
    const p = page({ ids: ['shopify-section-template--1__main'] });
    lookScript(data([{ t: 'template', k: 'main' }, { t: 'template', k: 'gone' }]), p.win, p.doc);
    assert.ok(!p.note().hidden);
  });

  it('point 4: a ResizeObserver on the sections and on body moves the outline with the page', () => {
    const p = page({ ids: ['shopify-section-template--1__main', 'shopify-section-template--1__x'] });
    lookScript(data([{ t: 'template', k: 'main' }]), p.win, p.doc);
    assert.strictEqual(p.observers.length, 1);
    assert.deepStrictEqual(p.observers[0].targets.map((e) => e.id || e.tagName), ['shopify-section-template--1__main', 'body']);
    // A late image above pushes the section down.
    p.sections[0].rect = { top: 400, left: 0, width: 100, height: 50 };
    p.resized();
    assert.strictEqual(p.boxes()[0].style.top, '400px');
  });

  it('point 4: without ResizeObserver it still works (scroll, resize, load)', () => {
    const p = page({ observer: false, ids: ['shopify-section-template--1__main'] });
    assert.strictEqual(lookScript(data([{ t: 'template', k: 'main' }]), p.win, p.doc).found.length, 1);
    p.sections[0].rect = { top: 200, left: 0, width: 100, height: 50 };
    p.fire('scroll');
    assert.strictEqual(p.boxes()[0].style.top, '200px');
    p.sections[0].rect = { top: 250, left: 0, width: 100, height: 50 };
    p.fire('resize');
    assert.strictEqual(p.boxes()[0].style.top, '250px');
  });

  it('point 4: on load the scroll to the section is repeated once, only when the reader has not scrolled', () => {
    const p = page({ ids: ['shopify-section-template--1__main'] });
    lookScript(data([{ t: 'template', k: 'main' }]), p.win, p.doc);
    p.sections[0].scrolled = null;
    p.fire('scroll'); // our own scrollIntoView also fires "scroll": that is not the reader
    p.fire('load');
    assert.deepStrictEqual(p.sections[0].scrolled, { block: 'start', behavior: 'smooth' });

    for (const input of ['wheel', 'touchmove', 'keydown']) {
      const q = page({ ids: ['shopify-section-template--1__main'] });
      lookScript(data([{ t: 'template', k: 'main' }]), q.win, q.doc);
      q.sections[0].scrolled = null;
      q.fire(input);
      q.fire('load');
      assert.strictEqual(q.sections[0].scrolled, null, `${input}: the reader scrolled, so no jump`);
    }

    // Filled only by load (empty at first): scrolled to on load.
    const r = page({ ids: ['shopify-section-template--1__main'] });
    r.sections[0].rect = { top: 0, left: 0, width: 0, height: 0 };
    lookScript(data([{ t: 'template', k: 'main' }]), r.win, r.doc);
    assert.strictEqual(r.sections[0].scrolled, null);
    r.sections[0].rect = { top: 900, left: 0, width: 100, height: 50 };
    r.fire('load');
    assert.ok(r.sections[0].scrolled);

    // Highlight off: no scroll on load either.
    const s = page({ ids: ['shopify-section-template--1__main'], storage: { 'climaybe-look': 'off' } });
    lookScript(data([{ t: 'template', k: 'main' }]), s.win, s.doc);
    s.fire('load');
    assert.strictEqual(s.sections[0].scrolled, null);
  });

  it('leaves room for a fixed or sticky header above the section', () => {
    const withHeader = (style, rect, parentBottom = 5000) => {
      const p = page({ ids: ['shopify-section-template--1__main'] });
      p.sections[0].rect = { top: 900, left: 0, width: 1000, height: 300, bottom: 1200 };
      const bar = new El('header');
      bar.rect = rect;
      bar.parentElement = { getBoundingClientRect: () => ({ bottom: parentBottom }) };
      p.body.querySelectorAll = () => [bar, p.sections[0]];
      p.win.innerHeight = 800;
      p.win.innerWidth = 1000;
      p.win.getComputedStyle = (n) => (n === bar ? style : { position: 'static', scrollPaddingTop: 'auto' });
      lookScript(data([{ t: 'template', k: 'main' }]), p.win, p.doc);
      assert.ok(p.sections[0].scrolled);
      return p.sections[0].style.scrollMarginTop;
    };
    assert.strictEqual(withHeader({ position: 'fixed' }, { top: 0, bottom: 90, width: 1000, height: 90 }), '90px');
    // Sticky, still below an announcement bar: it sticks at top: 0 after the scroll.
    assert.strictEqual(withHeader({ position: 'sticky', top: '0px' }, { top: 40, bottom: 110, width: 1000, height: 70 }), '70px');
    // Sticky only inside a short wrapper: it has scrolled away by then.
    assert.strictEqual(withHeader({ position: 'sticky', top: '0px' }, { top: 0, bottom: 70, width: 1000, height: 70 }, 70), '0px');
    // A drawer and a small button are no header.
    assert.strictEqual(withHeader({ position: 'fixed' }, { top: 0, bottom: 800, width: 1000, height: 800 }), '0px');
    assert.strictEqual(withHeader({ position: 'fixed' }, { top: 0, bottom: 40, width: 40, height: 40 }), '0px');
  });

  it('a header that becomes fixed after the scroll gets its room too', () => {
    const p = page({ ids: ['shopify-section-template--1__main'] });
    const bar = new El('header');
    bar.rect = { top: 0, bottom: 60, width: 1000, height: 60 };
    let position = 'static';
    const timers = [];
    p.body.querySelectorAll = () => [bar];
    Object.assign(p.win, { innerHeight: 800, innerWidth: 1000, getComputedStyle: (n) => ({ position: n === bar ? position : 'static' }), setTimeout: (f) => timers.push(f) });
    lookScript(data([{ t: 'template', k: 'main' }]), p.win, p.doc);
    assert.strictEqual(p.sections[0].style.scrollMarginTop, '0px');
    position = 'fixed';
    timers.shift()();
    assert.strictEqual(p.sections[0].style.scrollMarginTop, '60px');
  });

  it('a section that fills after the page load is scrolled to once, unless the reader already scrolled', () => {
    for (const input of ['', 'wheel']) {
      const p = page({ ids: ['shopify-section-template--1__main'] });
      p.sections[0].rect = { top: 0, left: 0, width: 300, height: 0 };
      lookScript(data([{ t: 'template', k: 'main' }]), p.win, p.doc);
      p.fire('load');
      if (input) p.fire(input);
      p.sections[0].rect = { top: 900, left: 0, width: 300, height: 120 };
      p.resized();
      assert.strictEqual(!!p.sections[0].scrolled, !input, input || 'no input');
      p.sections[0].scrolled = null;
      p.resized();
      assert.strictEqual(p.sections[0].scrolled, null, 'only once');
    }
  });

  it('the same path on two hosts: the text and the sections of this host are used', () => {
    const look = {
      domain: 'example.com',
      links: [
        { path: '/cart', needs: 'Login A.', sections: [{ t: 'template', k: 'a' }] },
        { path: '/cart', domain: 'example.no', needs: 'Login B.', sections: [{ t: 'template', k: 'b' }] },
      ],
    };
    const d = pageData(look);
    assert.deepStrictEqual(d.links.map((l) => l.host), ['example.com', 'example.no']);
    const textOn = (hostname) => {
      const p = page({ path: '/cart', ids: [] });
      p.win.location.hostname = hostname;
      const api = lookScript(d, p.win, p.doc);
      return [p.note().textContent.slice(LOOK_NOTE.length).trim(), api.missing.map((m) => m.k).join()];
    };
    assert.deepStrictEqual(textOn('example.com'), ['Login A.', 'a']);
    assert.deepStrictEqual(textOn('example.no'), ['Login B.', 'b']);
    assert.deepStrictEqual(textOn('other.example'), ['', 'a,b'], 'unknown host: no text, because the two differ');
  });

  it('the serialized snippet script runs and reads its own data', () => {
    const snippet = lookSnippet(data([{ t: 'template', k: 'main' }], 'Needs </script> a login'));
    const json = snippet.match(/<script type="application\/json" id="climaybe-look-data">(.*)<\/script>/)[1];
    const code = snippet.match(/<script>([\s\S]*)<\/script>\n\{%- endraw -%\}/)[1];
    const p = page({ ids: ['shopify-section-template--1__other'] });
    p.doc.getElementById = (id) => (id === 'climaybe-look-data' ? { textContent: json } : null);
    // eslint-disable-next-line no-new-func
    new Function('window', 'document', code)(p.win, p.doc);
    const note = p.ui().children.find((c) => c.className === 'climaybe-look-note');
    assert.strictEqual(note.textContent, `${LOOK_NOTE} Needs a login`);
  });
});
