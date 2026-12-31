import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  validatePath,
  cleanText,
  normalizeDomain,
  extractLookHereBlock,
  computeLookHere,
  loadThemeForStore,
  linksFromFiles,
  resolveSamplePath,
  labelForKey,
  parseYamlLite,
  main,
} from '../../src/workflows/helpers/look-here.mjs';
import { pickPreviewUrlFromComment } from '../../src/qa/lib/preview-url.js';
import { scaffoldWorkflows } from '../../src/lib/workflows.js';

const HELPER = join(process.cwd(), 'src', 'workflows', 'helpers', 'look-here.mjs');
const PREVIEW_DIR = join(process.cwd(), 'src', 'workflows', 'preview');

function theme(files) {
  const root = mkdtempSync(join(tmpdir(), 'climaybe-look-here-'));
  const all = { 'layout/theme.liquid': "{% sections 'header-group' %}{{ content_for_layout }}{% sections 'footer-group' %}", ...files };
  for (const [rel, content] of Object.entries(all)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

const tpl = (...types) => ({ sections: Object.fromEntries(types.map((t, i) => [`s${i}`, { type: t }])), order: [] });

function links(root, alias, files, sources = {}) {
  return linksFromFiles(loadThemeForStore(root, alias), files, alias, sources);
}

const changed = (...names) => names.map((filename) => ({ filename, status: 'modified' }));

/** The renderer that reusable-comment-on-pr.yml runs (no checkout), taken from the workflow file itself. */
function loadRenderer() {
  const yml = readFileSync(join(PREVIEW_DIR, 'reusable-comment-on-pr.yml'), 'utf8');
  const start = yml.indexOf('// look-here-render:start');
  const end = yml.indexOf('// look-here-render:end');
  assert.ok(start > 0 && end > start, 'renderer markers present');
  // eslint-disable-next-line no-new-func
  return new Function(`${yml.slice(start, end)}\nreturn renderLookHere;`)();
}

describe('look-here: path rules (text from the PR)', () => {
  it('accepts plain storefront paths', () => {
    for (const p of ['/', '/pages/contact?view=quick-order', '/products/sample', '/search?q=a&type=product', '/collections/all%20x']) {
      assert.ok(validatePath(p).ok, p);
    }
  });

  it('refuses everything from the rules', () => {
    const refused = [
      '',
      'pages/contact',
      '//evil.example/x',
      'https://evil.example/',
      '/pages/../admin',
      '/pages/%2e%2e/admin',
      '/pages\\x',
      '/pages/a b',
      '/pages/a\nb',
      '/pages/a\u0000',
      '/pages/a;rm -rf /',
      '/pages/$(whoami)',
      '/pages/`id`',
      '/pages/a|b',
      "/pages/a'b",
      '/pages/x"y',
      '/pages/<script>',
      '/admin',
      '/admin/themes',
      '/en/admin',
      '/account/logout',
      '/cart/add?id=1',
      '/cart/clear',
      '/checkout',
      '/checkouts/abc',
      '/?preview_theme_id=1',
      '/pages/x?a=1&preview_theme_id=2',
      '/pages/%70review_theme_id',
      '/pages/%zz',
      '/pages/%2f%2fevil.example',
      `/${'a'.repeat(200)}`,
      '/pages/@evil.example',
      '/pages/x#frag',
    ];
    for (const p of refused) assert.strictEqual(validatePath(p).ok, false, JSON.stringify(p));
  });

  const moreRefused = [
    '/cart/./add?id=1',
    '/./admin',
    '/%2e/checkout',
    '/cart/%2e/clear',
    '/cart/%2E/clear',
    '/zh-hant/cart/add?id=1',
    '/es-419/checkout',
    '/en-us/admin',
    '/cart/1%3A1',
    '/cart/1:1',
    '/en/cart/1%3A1',
    '/cart%2fadd?id=1',
    '/cart%252fadd',
    '/%63heckout',
    '/CART/Add',
    '/cart//add',
    '//cart/add',
    '/pages//x',
    '/pages%2f%2fx',
    '/../admin',
    '/pages/../cart/add',
    '/pages/%2e%2e/admin',
    '/pages/.%2e/admin',
    '/pages/..',
    '/.',
    '/pages/a/.',
    '/cart/change',
    '/cart/update',
    '/cart/anything',
    '/admin%3fx',
    '/en-europe/cart/clear',
    '/EN-Europe/cart/add?id=1',
    '/zh-hant-tw/cart/change',
    '/pt_br/cart/update',
    '/fil/cart/clear',
    '/en-europe/checkout',
    '/en-europe/admin',
    '/en-europe/account/logout',
    '/customer_authentication/login',
    '/customer_authentication/redirect?locale=en',
    '/en-europe/customer_authentication/logout',
    '/customer%5fauthentication/logout',
    '/discount/CODE?redirect=/cart/clear',
    '/discount/CODE?a=1&redirect=/products/x',
    '/discount/CODE?%72edirect=%2Fcart%2Fclear',
    '/discount/CODE?Redirect=/x',
    '/discount/CODE?return_to=/x',
    '/en-europe/discount/CODE?redirect=/x',
  ];
  const stillAccepted = ['/cart', '/cart/', '/en/cart', '/zh-hant/pages/x', '/products/v1.5-cable', '/pages/cart-help', '/search?q=1.5', '/collections/all?page=2', '/en-europe/cart', '/en-europe/products/x', '/discount/CODE', '/pages/discount?redirect=x', '/collections/checkout', '/blogs/cart/post', '/pages/admin-help'];

  it('checks the address the browser opens: helper and comment agree on every path', () => {
    const render = loadRenderer();
    const inComment = (path) =>
      render([{ alias: 'a', theme_id: '1', store_host: 'a.example.com', look_here: { links: [{ path, label: 'x', what: 'x' }] } }]).some((l) => l.startsWith('- ['));
    for (const p of moreRefused) {
      assert.strictEqual(validatePath(p).ok, false, `helper: ${p}`);
      assert.strictEqual(inComment(p), false, `comment: ${p}`);
    }
    for (const p of stillAccepted) {
      assert.strictEqual(validatePath(p).ok, true, `helper: ${p}`);
      assert.strictEqual(inComment(p), true, `comment: ${p}`);
    }
  });

  it('helper and comment have the same rule set, word for word', () => {
    const rules = (file) => {
      const text = readFileSync(file, 'utf8');
      const m = text.match(/^( *)\/\/ path-rules:start\n([\s\S]*?)^ *\/\/ path-rules:end$/m);
      assert.ok(m, `path-rules markers in ${file}`);
      assert.strictEqual(text.split('path-rules:start').length, 2);
      return m[2].split('\n').map((l) => (l.startsWith(m[1]) ? l.slice(m[1].length) : l)).join('\n');
    };
    const helper = rules(HELPER);
    assert.match(helper, /customer_authentication/);
    assert.strictEqual(rules(join(PREVIEW_DIR, 'reusable-comment-on-pr.yml')), helper);
  });

  it('long text is cut before any pattern runs on it', () => {
    const long = '<'.repeat(65536);
    const started = Date.now();
    cleanText(long);
    extractLookHereBlock(`\`\`\`look-here\n${long}\n\`\`\``);
    normalizeDomain('a-'.repeat(32768));
    validatePath(`/${long}`);
    loadRenderer()([{ alias: long, theme_id: '1', store_host: 'a.example.com', look_here: { domain: 'a-'.repeat(32768), links: [{ path: '/cart', label: long, what: long, needs: long }] } }]);
    assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
  });

  it('cleanText keeps one plain line, max 140 characters', () => {
    assert.strictEqual(cleanText('a\n<b>bold</b>\tc'), 'a bold c');
    assert.ok(cleanText('x'.repeat(500)).length <= 140);
  });
});

describe('look-here: the PR description block', () => {
  const root = theme({
    'templates/page.quick-order.json': tpl('quick-order'),
    'templates/product.json': tpl('main-product'),
    'climaybe.config.json': {
      stores: { 'store-a': 'store-a.myshopify.com', 'store-b': 'store-b.myshopify.com' },
      preview_links: { 'store-a': { domains: ['example.com', 'example.no'] } },
    },
  });
  const body = [
    'Intro',
    '```look-here',
    'store-a | /pages/contact?view=quick-order | The heading is now translated | Only with a B2B login',
    'store-a@example.no | /products/sample | New stock line under the price |',
    'store-a@evil.example | /products/sample | Wrong domain |',
    'store-c | /products/sample | Unknown store |',
    'store-a | /checkout | Refused path |',
    'store-a | /pages/contact?view=missing | View without template |',
    'store-a | /products/sample | Text with [a link](https://evil.example) and `$(rm -rf /)` @someone |',
    'store-a | /collections/all | Fourth valid line is too many |',
    '```',
  ].join('\n');

  it('reads valid lines, skips refused ones with a note', () => {
    const notes = [];
    const result = computeLookHere({ root, targets: ['store-a', 'store-b'], body, files: [], log: (m) => notes.push(m) });
    const a = result.get('store-a');
    assert.strictEqual(a.domain, 'example.com');
    assert.deepStrictEqual(
      a.links.map((l) => [l.path, l.domain || '', l.label]),
      [
        ['/pages/contact?view=quick-order', '', 'Quick order page'],
        ['/products/sample', 'example.no', 'Product page'],
        ['/products/sample', '', 'Product page'],
      ]
    );
    assert.strictEqual(a.links[0].what, 'The heading is now translated');
    assert.strictEqual(a.links[0].needs, 'Only with a B2B login');
    assert.ok(!result.has('store-b'), 'no block line and no changed file for store-b');
    const text = notes.join('\n');
    assert.match(text, /line 3 skipped: domain is not in preview_links/);
    assert.match(text, /line 4 skipped: unknown store alias/);
    assert.match(text, /line 5 skipped: path \/checkout is not allowed/);
    assert.match(text, /line 6 skipped: no template for view=missing/);
    assert.match(text, /line 8 skipped: more than 3 lines/);
    rmSync(root, { recursive: true, force: true });
  });

  it('only the fenced look-here block counts', () => {
    assert.strictEqual(extractLookHereBlock('store-a | /x | y'), null);
    assert.deepStrictEqual(extractLookHereBlock('~~~look-here\na | /b | c\n~~~\n```look-here\nx | /y | z\n```'), ['a | /b | c']);
  });
});

describe('look-here: changed files fallback', () => {
  it('template → that page type', () => {
    const root = theme({ 'templates/index.json': tpl('hero'), 'templates/cart.json': tpl('main-cart') });
    const out = links(root, 'store-a', changed('templates/cart.json'));
    assert.deepStrictEqual(out.map((l) => [l.path, l.what]), [['/cart', 'Changed here: template cart']]);
    rmSync(root, { recursive: true, force: true });
  });

  it('alternate template → sample page with ?view=<suffix>', () => {
    const root = theme({ 'templates/collection.featured.json': tpl('grid') });
    const out = links(root, 'store-a', changed('templates/collection.featured.json'));
    assert.deepStrictEqual(out.map((l) => [l.path, l.label]), [['/collections/all?view=featured', 'Featured collection page']]);
    rmSync(root, { recursive: true, force: true });
  });

  it('section used in two templates → both pages, sentence names the section', () => {
    const root = theme({ 'templates/index.json': tpl('promo'), 'templates/search.json': tpl('promo'), 'templates/cart.json': tpl('main-cart'), 'sections/promo.liquid': 'x' });
    const out = links(root, 'store-a', changed('sections/promo.liquid'));
    assert.deepStrictEqual(out.map((l) => l.path), ['/', '/search?q=a']);
    assert.ok(out.every((l) => l.what === 'Changed here: section promo'));
    rmSync(root, { recursive: true, force: true });
  });

  it('snippet → the section that renders it (also through another snippet) → template', () => {
    const root = theme({
      'templates/cart.json': tpl('main-cart'),
      'templates/index.json': tpl('hero'),
      'sections/main-cart.liquid': "{% render 'cart-lines' %}",
      'snippets/cart-lines.liquid': "{%- render \"price\" -%}",
      'snippets/price.liquid': 'x',
    });
    const out = links(root, 'store-a', changed('snippets/price.liquid'));
    assert.deepStrictEqual(out.map((l) => [l.path, l.what]), [['/cart', 'Changed here: section main-cart']]);
    rmSync(root, { recursive: true, force: true });
  });

  it('theme block used in a template JSON → that template', () => {
    const root = theme({
      'templates/search.json': { sections: { s: { type: 'results', blocks: { b: { type: 'badge' } } } } },
      'blocks/badge.liquid': 'x',
    });
    assert.deepStrictEqual(links(root, 'store-a', changed('blocks/badge.liquid')).map((l) => l.path), ['/search?q=a']);
    rmSync(root, { recursive: true, force: true });
  });

  it('section in a section group → home page, on every page', () => {
    const root = theme({
      'templates/index.json': tpl('hero'),
      'sections/header-group.json': { type: 'header', name: 'Header', sections: { h: { type: 'header' } }, order: ['h'] },
      'sections/header.liquid': "{% render 'menu' %}",
      'snippets/menu.liquid': 'x',
    });
    const out = links(root, 'store-a', changed('snippets/menu.liquid'));
    assert.deepStrictEqual(out.map((l) => [l.path, l.what]), [['/', 'Changed here: section header (header/footer, on every page)']]);
    rmSync(root, { recursive: true, force: true });
  });

  it('store overlay → only that store; a root change is hidden where the store has its own copy', () => {
    const root = theme({
      'templates/cart.json': tpl('main-cart'),
      'stores/store-a/templates/cart.json': tpl('main-cart'),
      'templates/search.json': tpl('results'),
    });
    const files = changed('stores/store-a/templates/cart.json', 'templates/search.json');
    assert.deepStrictEqual(links(root, 'store-a', files).map((l) => l.path), ['/cart', '/search?q=a']);
    assert.deepStrictEqual(links(root, 'store-b', files).map((l) => l.path), ['/search?q=a']);
    assert.deepStrictEqual(links(root, 'store-a', changed('templates/cart.json')), []);
    assert.deepStrictEqual(links(root, 'store-b', changed('templates/cart.json')).map((l) => l.path), ['/cart']);
    rmSync(root, { recursive: true, force: true });
  });

  it('deleted files, locales, config and assets → no line', () => {
    const root = theme({ 'templates/index.json': tpl('hero'), 'sections/hero.liquid': 'x' });
    const files = [
      { filename: 'sections/hero.liquid', status: 'removed' },
      ...changed('locales/en.default.json', 'config/settings_data.json', 'assets/app.css'),
    ];
    assert.deepStrictEqual(links(root, 'store-a', files), []);
    rmSync(root, { recursive: true, force: true });
  });

  it('snippet render loop does not hang', () => {
    const root = theme({
      'templates/cart.json': tpl('main-cart'),
      'sections/main-cart.liquid': "{% render 'a' %}",
      'snippets/a.liquid': "{% render 'b' %}",
      'snippets/b.liquid': "{% render 'a' %}",
    });
    assert.deepStrictEqual(links(root, 'store-a', changed('snippets/b.liquid')).map((l) => l.path), ['/cart']);
    rmSync(root, { recursive: true, force: true });
  });

  it('a file on almost every template gives one link, not three', () => {
    const root = theme({
      'templates/index.json': tpl('main'),
      'templates/cart.json': tpl('main'),
      'templates/search.json': tpl('main'),
      'templates/collection.json': tpl('main'),
      'sections/main.liquid': 'x',
    });
    assert.deepStrictEqual(links(root, 'store-a', changed('sections/main.liquid')).map((l) => l.path), ['/']);
    rmSync(root, { recursive: true, force: true });
  });

  it('no known sample → no link; never guesses a handle', () => {
    const root = theme({ 'templates/product.json': tpl('main-product') });
    assert.deepStrictEqual(links(root, 'store-a', changed('templates/product.json')), []);
    assert.strictEqual(resolveSamplePath('page.faq', {}), null);
    assert.strictEqual(resolveSamplePath('product', { samples: { product: '/admin/products' } }), null);
    rmSync(root, { recursive: true, force: true });
  });

  it('real case: two sections + page.quick-order + product, two stores → quick-order page first', () => {
    const root = theme({
      'climaybe.config.json': {
        stores: { 'store-a': 'store-a.myshopify.com', 'store-b': 'store-b.myshopify.com' },
        preview_links: {
          'store-a': { domains: ['example.com'], samples: { 'page.quick-order': '/pages/contact', product: '/products/sample' } },
        },
      },
      'qa/config.yml': 'products:\n  sample: /products/qa-sample\nstores:\n  - alias: store-b\n    pages:\n      sample: /pages/about\n',
      'templates/index.json': tpl('hero'),
      'templates/page.json': tpl('main-page'),
      'templates/page.quick-order.json': tpl('quick-order-heading', 'quick-order-table'),
      'templates/product.json': tpl('main-product', 'stock-line'),
      'sections/quick-order-heading.liquid': 'x',
      'sections/stock-line.liquid': 'x',
    });
    const files = changed('sections/quick-order-heading.liquid', 'sections/stock-line.liquid', 'templates/page.quick-order.json', 'templates/product.json');
    const result = computeLookHere({ root, targets: ['store-a', 'store-b'], body: 'No block here.', files });
    const a = result.get('store-a');
    assert.strictEqual(a.domain, 'example.com');
    assert.deepStrictEqual(a.links.map((l) => l.path), ['/pages/contact?view=quick-order', '/products/sample']);
    assert.strictEqual(a.links[0].label, 'Quick order page');
    assert.match(a.links[0].what, /^Changed here: /);
    assert.match(a.links[0].what, /template page\.quick-order/);
    assert.match(a.links[0].what, /section quick-order-heading/);
    const b = result.get('store-b');
    assert.strictEqual(b.domain, '');
    assert.deepStrictEqual(b.links.map((l) => l.path), ['/pages/about?view=quick-order', '/products/qa-sample']);
    rmSync(root, { recursive: true, force: true });
  });

  it('labels and the qa yaml reader', () => {
    assert.strictEqual(labelForKey('index'), 'Home page');
    assert.strictEqual(labelForKey('page.quick-order'), 'Quick order page');
    assert.strictEqual(labelForKey('product.bundle'), 'Bundle product page');
    assert.deepStrictEqual(parseYamlLite('stores:\n  - alias: a\n    products:\n      sample: /products/x\n'), {
      stores: [{ alias: 'a', products: { sample: '/products/x' } }],
    });
  });
});

describe('look-here: CLI', () => {
  it('writes one JSON file per store and never fails', async () => {
    const root = theme({ 'templates/cart.json': tpl('main-cart'), 'sections/main-cart.liquid': 'x' });
    const out = join(root, 'out');
    const prFile = join(root, 'pr.json');
    writeFileSync(prFile, JSON.stringify({ body: '', files: changed('sections/main-cart.liquid') }));
    const res = spawnSync(process.execPath, [HELPER], {
      cwd: root,
      env: { PATH: process.env.PATH, LOOK_HERE_TARGETS: JSON.stringify([{ alias: 'store-a', alias_secret: 'STORE_A' }]), LOOK_HERE_OUT: out, LOOK_HERE_PR_JSON: prFile },
      encoding: 'utf8',
    });
    assert.strictEqual(res.status, 0, res.stderr);
    const data = JSON.parse(readFileSync(join(out, 'look-here-store-a.json'), 'utf8'));
    assert.deepStrictEqual(data.links.map((l) => l.path), ['/cart']);

    // Broken input: no crash, nothing written.
    const bad = spawnSync(process.execPath, [HELPER], {
      cwd: root,
      env: { PATH: process.env.PATH, LOOK_HERE_TARGETS: '"store-a"', LOOK_HERE_OUT: join(root, 'out2'), PR_NUMBER: '1', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: 'http://127.0.0.1:9' },
      encoding: 'utf8',
    });
    assert.strictEqual(bad.status, 0);
    assert.match(bad.stdout, /look-here: skipped/);
    assert.ok(!existsSync(join(root, 'out2', 'look-here-store-a.json')));
    assert.strictEqual(await main({}, root), 0);
    rmSync(root, { recursive: true, force: true });
  });
});

describe('look-here: comment rendering (reusable-comment-on-pr.yml)', () => {
  const render = loadRenderer();
  const frag = (look_here) => ({ alias: 'store-a', theme_id: '123', store_host: 'store-a.myshopify.com', look_here });

  it('renders per store above the general links', () => {
    const lines = render([
      frag({
        domain: 'example.com',
        links: [
          { path: '/pages/contact?view=quick-order', label: 'Quick order page', what: 'The heading is now translated', needs: 'Only with a B2B login' },
          { path: '/products/sample', domain: 'example.no', label: 'Product page', what: 'New stock line under the price', needs: '' },
        ],
      }),
    ]);
    const text = lines.join('\n');
    assert.match(text, /<!-- climaybe-look-here:start -->/);
    assert.match(text, /\*\*Look here \(store-a\)\*\*/);
    // Two domains in one store: the domain is part of the link text.
    assert.ok(text.includes('- [Quick order page (example.com)](https://example.com/pages/contact?view=quick-order&preview_theme_id=123#climaybe-look) : The heading is now translated. Only with a B2B login.'));
    assert.ok(text.includes('- [Product page (example.no)](https://example.no/products/sample?preview_theme_id=123#climaybe-look) : New stock line under the price.'));
  });

  it('same label on two domains → the domain tells them apart; one domain → label unchanged', () => {
    const two = render([
      frag({
        domain: 'example.com',
        links: [
          { path: '/pages/contact?view=quick-order', label: 'Quick order page', what: 'x' },
          { path: '/pages/contact?view=quick-order', domain: 'example.no', label: 'Quick order page', what: 'x' },
        ],
      }),
    ]).filter((l) => l.startsWith('- ['));
    assert.strictEqual(two.length, 2);
    assert.ok(two[0].startsWith('- [Quick order page (example.com)](https://example.com/pages/contact?'), two[0]);
    assert.ok(two[1].startsWith('- [Quick order page (example.no)](https://example.no/pages/contact?'), two[1]);
    // Exactly one Markdown link per line: the domain does not break the link text.
    for (const l of two) assert.strictEqual((l.match(/\]\(https:/g) || []).length, 1);

    const one = render([
      frag({
        domain: 'example.com',
        links: [
          { path: '/pages/contact?view=quick-order', label: 'Quick order page', what: 'x' },
          { path: '/products/sample', domain: 'example.com', label: 'Product page', what: 'x' },
        ],
      }),
    ]).filter((l) => l.startsWith('- ['));
    assert.ok(one[0].startsWith('- [Quick order page](https://example.com/'), one[0]);
    assert.ok(one[1].startsWith('- [Product page](https://example.com/'), one[1]);
    // A dropped link (bad path) does not count as a second domain.
    const dropped = render([frag({ domain: 'example.com', links: [{ path: '/products/sample', label: 'Product page' }, { path: '/admin', domain: 'example.no', label: 'x' }] })]);
    assert.ok(dropped.some((l) => l.startsWith('- [Product page](https://example.com/')));
  });

  it('without data → nothing', () => {
    assert.deepStrictEqual(render([]), []);
    assert.deepStrictEqual(render([{ alias: 'store-a', theme_id: '1', store_host: 'h.example.com' }]), []);
    assert.deepStrictEqual(render([frag({ links: [] })]), []);
  });

  it('uses the store host when no domain is configured; max 3 lines', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ path: `/pages/p${i}`, label: 'Page', what: 'x' }));
    const lines = render([frag({ domain: '', links: many })]).filter((l) => l.startsWith('- ['));
    assert.strictEqual(lines.length, 3);
    assert.ok(lines[0].includes('](https://store-a.myshopify.com/pages/p0?preview_theme_id=123#climaybe-look)'));
  });

  it('checks the data again: bad paths, hosts and theme ids are dropped; text is made harmless', () => {
    const lines = render([
      frag({
        domain: 'evil.example/x@y',
        links: [
          { path: '//evil.example/', label: 'x', what: 'x' },
          { path: '/admin', label: 'x', what: 'x' },
          { path: '/?preview_theme_id=9', label: 'x', what: 'x' },
          { path: '/cart', domain: 'a b', label: '[x](https://evil.example)', what: '<img src=x onerror=alert(1)> **bold** [link](https://evil.example) `$(id)` @someone www.evil.example', needs: '|' },
        ],
      }),
      { alias: 'store-b', theme_id: '1; rm -rf /', store_host: 'b.example.com', look_here: { links: [{ path: '/cart', what: 'x' }] } },
    ]);
    const bullets = lines.filter((l) => l.startsWith('- ['));
    assert.strictEqual(bullets.length, 1);
    const line = bullets[0];
    // The host falls back to the store host when the domain is not a plain host name.
    assert.ok(line.includes('](https://store-a.myshopify.com/cart?preview_theme_id=123#climaybe-look)'), line);
    // Exactly one real Markdown link (the one we built); everything else is escaped text.
    assert.strictEqual((line.match(/(?<!\\)\]\(/g) || []).length, 1, line);
    assert.ok(!/<img/i.test(line), line);
    assert.ok(!/(?<!\\)\*\*/.test(line), line);
    assert.ok(!/@someone/.test(line), line);
    assert.ok(!/https:\/\/evil/.test(line), line);
    assert.ok(!/www\.evil/.test(line), line);
  });
});

describe('look-here: text in the comment stays text', () => {
  const what = (text) =>
    loadRenderer()([{ alias: 'a', theme_id: '1', store_host: 'a.example.com', look_here: { links: [{ path: '/cart', label: 'x', what: text }] } }])
      .find((l) => l.startsWith('- ['))
      .split(' : ')[1];

  it('issue numbers, ids, commit ids and dollar signs do not become links or math', () => {
    const sha = '0123456789abcdef0123456789abcdef01234567';
    const out = what(`GH-12 #64 a/b#64 EM-12 ${sha} $x^2$ and $$y$$`);
    assert.ok(!/GH-12/.test(out), out);
    assert.strictEqual((out.match(/\\#&#8203;64/g) || []).length, 2, out);
    assert.ok(!/[0-9a-f]{7,}/i.test(out), out);
    assert.strictEqual((out.match(/\$/g) || []).length, (out.match(/<span>\$<\/span>/g) || []).length, out);
    // What the reader sees is unchanged.
    const seen = out.replace(/&#8203;/g, '').replace(/<\/?span>/g, '').replace(/\\/g, '');
    assert.strictEqual(seen, `GH-12 #64 a/b#64 EM-12 ${sha} $x^2$ and $$y$$.`);
  });
});

describe('look-here: files outside the theme', () => {
  it('symbolic links in the checkout are not read', () => {
    const outside = theme({ 'templates/page.json': tpl('main-page') });
    const root = theme({ 'templates/product.json': tpl('main-product') });
    symlinkSync(join(outside, 'templates', 'page.json'), join(root, 'templates', 'page.json'));
    mkdirSync(join(root, 'stores'));
    symlinkSync(outside, join(root, 'stores', 'store-a'));
    assert.deepStrictEqual([...loadThemeForStore(root, 'store-a').templates.keys()], ['product']);
  });

  it('preview_links come from LOOK_HERE_CONFIG, not from the checkout', async () => {
    const root = theme({
      'templates/product.json': tpl('main-product'),
      'climaybe.config.json': { preview_links: { 'store-a': { domains: ['changed.example.com'], samples: { product: '/products/changed' } } } },
    });
    const base = theme({ 'c.json': { preview_links: { 'store-a': { domains: ['shop.example.com'], samples: { product: '/products/sample' } } } }, 'pr.json': { body: '', files: changed('templates/product.json') } });
    const out = join(base, 'out');
    const log = console.log;
    console.log = () => {};
    try {
      await main({ LOOK_HERE_TARGETS: 'store-a', LOOK_HERE_OUT: out, LOOK_HERE_ROOT: root, LOOK_HERE_CONFIG: join(base, 'c.json'), LOOK_HERE_PR_JSON: join(base, 'pr.json') });
    } finally {
      console.log = log;
    }
    const d = JSON.parse(readFileSync(join(out, 'look-here-store-a.json'), 'utf8'));
    assert.strictEqual(d.domain, 'shop.example.com');
    assert.strictEqual(d.links[0].path, '/products/sample');
  });
});

describe('look-here: Store QA picks the general preview link', () => {
  it('pickPreviewUrlFromComment ignores the Look here part', () => {
    const sha = 'a'.repeat(40);
    const render = loadRenderer();
    const look = render([
      { alias: 'store-a', theme_id: '123', store_host: 'store-a.myshopify.com', look_here: { links: [{ path: '/pages/contact?view=quick-order', label: 'Quick order page', what: 'x' }] } },
    ]);
    const body = [
      '<!-- climaybe-preview-comment -->',
      `<!-- climaybe-preview-sha:${sha} -->`,
      `**Commit:** ${sha}`,
      ...look,
      '',
      '### Preview links (per store)',
      '',
      '- [store-a preview](https://store-a.myshopify.com?preview_theme_id=123) · [store-a editor preview](https://store-a.myshopify.com/admin/themes/123/editor)',
    ].join('\n');
    assert.ok(body.indexOf('view=quick-order') < body.indexOf('[store-a preview]'));
    assert.strictEqual(pickPreviewUrlFromComment(body, { headSha: sha }), 'https://store-a.myshopify.com?preview_theme_id=123');
    assert.strictEqual(pickPreviewUrlFromComment(body, { headSha: sha, storeAlias: 'store-a' }), 'https://store-a.myshopify.com?preview_theme_id=123');
  });
});

describe('look-here: workflow files', () => {
  const stepBlock = (yml, name) => {
    const start = yml.indexOf(`- name: ${name}`);
    assert.ok(start > 0, `step "${name}" present`);
    const rest = yml.slice(start + 1);
    const next = rest.search(/\n\s*- (name|uses): /);
    return next >= 0 ? rest.slice(0, next) : rest;
  };

  it('reusable-prepare-pr-preview.yml: the helper step has no secrets and runs the helper of the base branch', () => {
    const yml = readFileSync(join(PREVIEW_DIR, 'reusable-prepare-pr-preview.yml'), 'utf8');
    assert.ok(!/\$\{\{[^}]*secrets|SHOPIFY_|SHOP_/.test(yml));
    const step = stepBlock(yml, 'Find the changed pages (look here)');
    assert.ok(!/\$\{\{[^}]*(body|title|head_ref|comment)[^}]*\}\}/.test(step), 'no PR text in expressions');
    assert.match(step, /continue-on-error: true/);
    assert.match(step, /node "\$RUNNER_TEMP\/climaybe-base\/look-here\.mjs"/);
    assert.match(step, /-u GITHUB_ENV/);
  });

  it('reusable-comment-on-pr.yml renders the block without a checkout', () => {
    const yml = readFileSync(join(PREVIEW_DIR, 'reusable-comment-on-pr.yml'), 'utf8');
    assert.ok(!/actions\/checkout/.test(yml));
    assert.match(yml, /renderLookHere\(current\)[\s\S]*### Preview links/);
  });

  it('scaffold installs the helper with the preview workflows and removes it without them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'climaybe-wf-lh-'));
    const log = console.log;
    console.log = () => {};
    try {
      scaffoldWorkflows('single', { includePreview: true }, dir);
      const helper = join(dir, '.github', 'climaybe', 'look-here.mjs');
      assert.strictEqual(readFileSync(helper, 'utf8'), readFileSync(HELPER, 'utf8'));
      scaffoldWorkflows('single', { includePreview: false }, dir);
      assert.ok(!existsSync(helper));
      assert.deepStrictEqual(readdirSync(join(dir, '.github', 'climaybe')), ['script-syntax.mjs'], 'only the shared helper');
    } finally {
      console.log = log;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
