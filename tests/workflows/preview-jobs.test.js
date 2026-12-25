import '../clear-git-env.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import yaml from 'js-yaml';
import { scaffoldWorkflows } from '../../src/lib/workflows.js';
import { buildAutofixPackage, renderAutofixPrompt } from '../../src/qa/lib/report.js';
import { pickPreviewUrlFromComment } from '../../src/qa/lib/preview-url.js';

const SRC = join(process.cwd(), 'src', 'workflows');
const HELPER = readFileSync(join(SRC, 'helpers', 'look-here.mjs'), 'utf8');
const load = (file) => yaml.load(readFileSync(join(SRC, file), 'utf8'));
const tmp = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'climaybe-jobs-'));
  tmp.push(d);
  return d;
};
after(() => tmp.forEach((d) => rmSync(d, { recursive: true, force: true })));

const PREPARE = load('preview/reusable-prepare-pr-preview.yml').jobs.prepare;
const PUBLISH = load('preview/reusable-publish-pr-preview-store.yml').jobs.publish;
const COMMENT = load('preview/reusable-comment-on-pr.yml').jobs.comment;
const AsyncFunction = (async () => {}).constructor;
const stepOf = (job, name) => {
  const s = job.steps.find((x) => String(x.name).startsWith(name));
  assert.ok(s, `step "${name}"`);
  return s;
};

const LAYOUT = '<html><body>{{ content_for_layout }}</body></html>';
const json = (o) => JSON.stringify(o);
const THEME = {
  'layout/theme.liquid': LAYOUT,
  'sections/main-product.liquid': 'x',
  'templates/product.json': json({ sections: { main: { type: 'main-product' } }, order: ['main'] }),
  'config/settings_schema.json': '[]',
  'package.json': json({ scripts: { postinstall: 'exit 1' } }),
};
const CONFIG = (...aliases) => json({
  stores: Object.fromEntries(aliases.map((a) => [a, `${a}.myshopify.com`])),
  default_store: `${aliases[0]}.myshopify.com`,
  preview_links: Object.fromEntries(aliases.map((a) => [a, { domains: [`${a}.example.com`], samples: { product: '/products/sample' } }])),
});

function write(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    if (typeof content === 'function') content(p);
    else writeFileSync(p, content);
  }
}
const link = (target) => (p) => symlinkSync(target, p);

/** Base commit, PR commit, and the runner folders as actions/checkout leaves them. */
function setup({ base, pr, body = '', headRef = 'feature', files = ['sections/main-product.liquid'] }) {
  const dir = tempDir();
  const repo = join(dir, 'origin');
  const workspace = join(dir, 'workspace');
  const runnerTemp = join(dir, 'temp');
  for (const d of [repo, workspace, runnerTemp]) mkdirSync(d);
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q');
  write(repo, base);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  for (const rel of Object.keys(pr)) rmSync(join(repo, rel), { recursive: true, force: true });
  write(repo, pr);
  git('add', '-A', '-f');
  git('commit', '-q', '--allow-empty', '-m', 'pr');
  const headSha = git('rev-parse', 'HEAD');
  git('clone', '-q', '--no-local', repo, join(workspace, 'pr-head'));
  write(dir, { 'pr.json': json({ body, files: files.map((filename) => ({ filename, status: 'modified' })) }) });
  return { dir, workspace, runnerTemp, baseSha, headSha, headRef };
}

function runStep(step, ctx, env = {}, shell = ['-e']) {
  const out = join(ctx.dir, 'step-output');
  for (const f of ['step-output', 'step-env', 'step-path', 'step-summary']) writeFileSync(join(ctx.dir, f), '');
  const r = spawnSync('bash', [...shell, '-c', step.run], {
    cwd: ctx.workspace,
    encoding: 'utf8',
    env: {
      PATH: ctx.path || process.env.PATH,
      HOME: ctx.dir,
      RUNNER_TEMP: ctx.runnerTemp,
      GITHUB_WORKSPACE: ctx.workspace,
      GITHUB_SERVER_URL: 'https://github.example',
      GITHUB_OUTPUT: out,
      GITHUB_ENV: join(ctx.dir, 'step-env'),
      GITHUB_PATH: join(ctx.dir, 'step-path'),
      GITHUB_STEP_SUMMARY: join(ctx.dir, 'step-summary'),
      ...env,
    },
  });
  const outputs = {};
  for (const l of readFileSync(out, 'utf8').split('\n')) if (/^\w+=/.test(l)) outputs[l.slice(0, l.indexOf('='))] = l.slice(l.indexOf('=') + 1);
  return { status: r.status, log: `${r.stdout}${r.stderr}`, outputs };
}

/** The prepare job, step by step. Stops at the first failing step like Actions does. */
function prepare(ctx, { helperSha = ctx.baseSha, storeMode = 'branch', storeAlias = '' } = {}) {
  let log = '';
  const run = (name, env) => {
    const r = runStep(stepOf(PREPARE, name), ctx, env);
    log += r.log;
    return r;
  };
  const base = run('Read the store config and the helper', { CONFIG_SHA: ctx.baseSha, HELPER_SHA: helperSha });
  assert.strictEqual(base.status, 0, base.log);
  if (base.outputs.config !== 'true') return { ok: true, theme: 'false', log };
  const resolve = run('Resolve preview store targets', { HEAD_REF: ctx.headRef, BASE_REF: 'main', STORE_MODE: storeMode, STORE_ALIAS: storeAlias });
  if (resolve.status !== 0) return { ok: false, log };
  const targets = JSON.parse(resolve.outputs.preview_targets_json);
  const withHelper = base.outputs.helper === 'true';
  if (withHelper) {
    run('Find the changed pages', {
      LOOK_HERE_TARGETS: resolve.outputs.preview_targets_json,
      LOOK_HERE_OUT: join(ctx.runnerTemp, 'look-here'),
      LOOK_HERE_ROOT: join(ctx.workspace, 'pr-head'),
      LOOK_HERE_CONFIG: join(ctx.runnerTemp, 'climaybe-base', 'climaybe.config.json'),
      LOOK_HERE_PR_JSON: join(ctx.dir, 'pr.json'),
      PR_NUMBER: '7',
    });
  }
  const copy = run('Copy the theme files', { TARGETS_JSON: resolve.outputs.preview_targets_json });
  if (copy.status !== 0) return { ok: false, log, targets };
  if (withHelper) run('Add the highlight to the copies');
  const pack = run('Pack the copies');
  assert.strictEqual(pack.status, 0, pack.log);
  // upload-artifact → download-artifact
  cpSync(join(ctx.runnerTemp, 'preview-out', 'pack'), join(ctx.dir, 'artifact'), { recursive: true });
  return { ok: true, theme: resolve.outputs.theme, targets, log, withHelper };
}

/** The publish job of one store on a runner of its own, with a fake Shopify CLI and fake keys. */
function publish(ctx, alias, { themes = [], keys: given, curl } = {}) {
  const dir = tempDir();
  const job = { dir, workspace: join(dir, 'workspace'), runnerTemp: join(dir, 'temp') };
  mkdirSync(job.workspace);
  mkdirSync(job.runnerTemp);
  cpSync(join(ctx.dir, 'artifact'), join(job.runnerTemp, 'preview-in'), { recursive: true });
  const unpack = runStep(stepOf(PUBLISH, 'Unpack the theme copy'), job, { STORE_ALIAS: alias, THEME_BUILD: 'false' });
  if (unpack.status !== 0) return { ok: false, log: unpack.log };
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'shopify'), `#!/bin/sh
echo "$@" >> "${dir}/calls"
case "$2" in
  list) echo '${json(themes)}' ;;
  push) echo '{"theme":{"id":4242,"name":"x"}}' ;;
esac
`);
  chmodSync(join(bin, 'shopify'), 0o755);
  if (curl) {
    writeFileSync(join(bin, 'curl'), curl);
    chmodSync(join(bin, 'curl'), 0o755);
  }
  job.path = `${bin}:${process.env.PATH}`;
  const keys = given || { SHOPIFY_STORE_URL: `https://${alias}.myshopify.com`, SHOPIFY_THEME_ACCESS_TOKEN: `fake-key-${alias}` };
  const push = runStep(stepOf(PUBLISH, 'Push unpublished preview theme'), job, { ...keys, PR_NUMBER: '7', STORE_ALIAS: alias });
  assert.strictEqual(push.status, 0, push.log);
  const frag = runStep(stepOf(PUBLISH, 'Write preview fragment'), job, { STORE_ALIAS: alias, THEME_ID: push.outputs.theme_id, SHOPIFY_STORE_URL: keys.SHOPIFY_STORE_URL });
  assert.strictEqual(frag.status, 0, frag.log);
  const theme = join(job.runnerTemp, 'preview-theme');
  return {
    ok: true,
    theme,
    read: (rel) => readFileSync(join(theme, rel), 'utf8'),
    calls: readFileSync(join(dir, 'calls'), 'utf8'),
    fragment: JSON.parse(readFileSync(join(job.runnerTemp, 'fragments', `fragment-${alias}.json`), 'utf8')),
    log: unpack.log + push.log,
  };
}

/** The script of reusable-comment-on-pr.yml with a fake GitHub client. */
async function comment(fragments, existing = []) {
  const dir = tempDir();
  for (const f of fragments) write(dir, { [`preview-fragments/fragment-${f.alias}.json`]: json(f) });
  const calls = { created: [], updated: [], deleted: [] };
  const github = {
    paginate: async () => existing,
    rest: { issues: {
      listComments: () => {},
      createComment: async (a) => calls.created.push(a.body),
      updateComment: async (a) => calls.updated.push([a.comment_id, a.body]),
      deleteComment: async (a) => calls.deleted.push(a.comment_id),
    } },
  };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { head: { sha: 'a'.repeat(40), ref: 'feature' } } }, ref: 'refs/heads/x' };
  const { createRequire } = await import('node:module');
  const env = { RUNNER_TEMP: dir, PR_NUMBER: '7', USE_PREVIEW_FRAGMENTS: 'true' };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    await new AsyncFunction('github', 'context', 'core', 'require', stepOf(COMMENT, 'Post preview comment').with.script)(github, context, { info() {} }, createRequire(import.meta.url));
  } finally {
    for (const k of Object.keys(env)) if (k in saved) process.env[k] = saved[k]; else delete process.env[k];
  }
  return calls;
}

const base = (config, extra = {}) => ({ ...THEME, 'climaybe.config.json': config, '.github/climaybe/look-here.mjs': HELPER, ...extra });

describe('preview jobs: normal previews', () => {
  it('single store: theme name, overlay-free copy, highlight, comment', async () => {
    const ctx = setup({ base: base(CONFIG('store-a')), pr: { 'sections/main-product.liquid': 'y' } });
    const p = prepare(ctx);
    assert.ok(p.ok, p.log);
    assert.deepStrictEqual(p.targets, [{ alias: 'store-a', alias_secret: 'STORE_A' }]);
    const r = publish(ctx, 'store-a');
    assert.ok(r.ok, r.log);
    assert.match(r.calls, /theme push --path \S+\/preview-theme .*--unpublished --theme climaybe-pr-7-store-a --json/);
    assert.strictEqual(r.read('sections/main-product.liquid'), 'y', 'the PR content is published');
    assert.match(r.read('layout/theme.liquid'), /climaybe-look:render/);
    assert.ok(existsSync(join(r.theme, 'snippets', 'climaybe-look.liquid')));
    assert.deepStrictEqual(readdirSync(r.theme).sort(), ['config', 'layout', 'sections', 'snippets', 'templates'], 'theme folders only');

    const c = await comment([r.fragment]);
    assert.strictEqual(c.created.length, 1);
    const body = c.created[0];
    assert.match(body, /\*\*Look here \(store-a\)\*\*/);
    assert.match(body, /https:\/\/store-a\.example\.com\/products\/sample\?preview_theme_id=4242#climaybe-look/);
    assert.ok(body.includes('- [store-a preview](https://store-a.myshopify.com?preview_theme_id=4242) · [open in theme editor](https://store-a.myshopify.com/admin/themes/4242/editor)'));
  });

  it('an existing theme with the same name is updated in place', () => {
    const ctx = setup({ base: base(CONFIG('store-a')), pr: {} });
    prepare(ctx);
    const r = publish(ctx, 'store-a', { themes: [{ id: 99, name: 'climaybe-pr-7-store-a', role: 'unpublished' }] });
    assert.match(r.calls, /theme push .*--theme 99 --json/);
    assert.doesNotMatch(r.calls, /--unpublished/);
  });

  it('multi-store: every store of the base config, each with its own JSON', async () => {
    const own = (v) => ({ 'stores/store-a/templates/product.json': json({ own: v }), 'stores/store-a/config/settings_schema.json': '["no"]', 'stores/store-a/sections/x.liquid': 'no' });
    const ctx = setup({ base: base(CONFIG('store-a', 'store-b'), own('old')), pr: own('new') });
    const p = prepare(ctx);
    assert.deepStrictEqual(p.targets.map((t) => t.alias), ['store-a', 'store-b']);
    const a = publish(ctx, 'store-a');
    const b = publish(ctx, 'store-b');
    assert.strictEqual(a.read('templates/product.json'), json({ own: 'new' }));
    assert.strictEqual(a.read('config/settings_schema.json'), '[]');
    assert.ok(!existsSync(join(a.theme, 'sections', 'x.liquid')), 'only JSON comes from stores/<alias>/');
    assert.strictEqual(b.read('templates/product.json'), THEME['templates/product.json']);
    assert.match(b.calls, /climaybe-pr-7-store-b/);
    const bot = { user: { type: 'Bot' }, body: '<!-- climaybe-preview-comment -->' };
    const c = await comment([a.fragment, b.fragment], [{ id: 1, ...bot }, { id: 2, ...bot }]);
    assert.deepStrictEqual([c.created.length, c.updated.map((u) => u[0]), c.deleted], [0, [2], [1]], 'one comment, updated');
    assert.ok(c.updated[0][1].includes('[store-a preview]') && c.updated[0][1].includes('[store-b preview]'));
  });

  it('uses only preview_stores from the base, rejecting empty and unknown selections before publish', () => {
    const run = preview_stores => prepare(setup({
      base: base(json({ ...JSON.parse(CONFIG('store-a', 'store-b')), preview_stores })),
      pr: { 'climaybe.config.json': CONFIG('store-b') },
    }));
    assert.deepEqual(run(['store-a']).targets.map(t => t.alias), ['store-a']);
    for (const value of [[], ['missing'], 'store-a']) {
      const result = run(value);
      assert.equal(result.ok, false);
      assert.match(result.log, /preview_stores/);
    }
  });

  it('staging-<alias> and live-<alias> branches preview that store only', () => {
    for (const headRef of ['staging-store-b', 'live-store-b']) {
      const p = prepare(setup({ base: base(CONFIG('store-a', 'store-b')), pr: {}, headRef }));
      assert.deepStrictEqual(p.targets, [{ alias: 'store-b', alias_secret: 'STORE_B' }]);
    }
  });

  it('a staging- or live- branch whose suffix is no store gets the same stores as any other branch', () => {
    const second = json({ ...JSON.parse(CONFIG('store-a', 'store-b')), default_store: 'store-b.myshopify.com' });
    for (const config of [CONFIG('store-a'), CONFIG('store-a', 'store-b'), second]) {
      const targets = (headRef) => prepare(setup({ base: base(config), pr: {}, headRef })).targets;
      const other = targets('feature');
      assert.ok(other.length > 0);
      for (const headRef of ['staging-header-fix', 'live-chat', 'staging-', 'staging-store-a-fix', 'live-STORE-A']) assert.deepStrictEqual(targets(headRef), other, headRef);
      assert.deepStrictEqual(targets('staging-store-a'), [{ alias: 'store-a', alias_secret: 'STORE_A' }]);
    }
  });

  it('a config without stores uses the default store name; a base without config gives no preview', () => {
    const p = prepare(setup({ base: base(json({ default_store: 'https://my-shop.myshopify.com' })), pr: {} }));
    assert.deepStrictEqual(p.targets, [{ alias: 'my-shop', alias_secret: 'MY_SHOP' }]);
    const none = prepare(setup({ base: THEME, pr: { 'climaybe.config.json': CONFIG('store-a') } }));
    assert.deepStrictEqual([none.ok, none.theme], [true, 'false']);
    assert.match(none.log, /no climaybe\.config\.json yet/);
  });

  it('/redeploy: config from the PR base, helper from the default branch', () => {
    const noHelper = base(CONFIG('store-a'));
    delete noHelper['.github/climaybe/look-here.mjs'];
    const ctx = setup({ base: noHelper, pr: { '.github/climaybe/look-here.mjs': HELPER } });
    // Here the second commit stands for the default branch.
    const p = prepare(ctx, { helperSha: ctx.headSha });
    assert.ok(p.withHelper);
    assert.match(publish(ctx, 'store-a').read('layout/theme.liquid'), /climaybe-look:render/);

    const wf = load('preview/pr-preview-redeploy.yml');
    assert.strictEqual(wf.jobs.prepare.with.helper_sha, '${{ github.sha }}');
    assert.strictEqual(wf.jobs.prepare.with.config_sha, '${{ needs.gate.outputs.base_sha }}');
    assert.strictEqual(wf.jobs.prepare.with.head_sha, '${{ needs.gate.outputs.head_sha }}');
    assert.match(stepOf(wf.jobs.gate, 'Gate /redeploy').with.script, /setOutput\('base_sha', pr\.base\.sha\)/);
  });

  it('base without the helper: normal preview, no look-here lines, no highlight', async () => {
    const files = base(CONFIG('store-a'));
    delete files['.github/climaybe/look-here.mjs'];
    const ctx = setup({ base: files, pr: {} });
    const p = prepare(ctx);
    assert.strictEqual(p.withHelper, false);
    const r = publish(ctx, 'store-a');
    assert.strictEqual(r.read('layout/theme.liquid'), LAYOUT);
    assert.ok(!('look_here' in r.fragment));
    assert.doesNotMatch((await comment([r.fragment])).created[0], /Look here/);
    for (const name of ['Find the changed pages', 'Add the highlight']) assert.match(stepOf(PREPARE, name).if, /steps\.base\.outputs\.helper == 'true'/);
  });

  it('layout without </body>: the preview goes out unchanged, with the look-here lines', () => {
    const layout = '<html>{{ content_for_layout }}';
    const ctx = setup({ base: base(CONFIG('store-a')), pr: { 'layout/theme.liquid': layout } });
    const p = prepare(ctx);
    assert.match(p.log, /no <\/body>/);
    const r = publish(ctx, 'store-a');
    assert.strictEqual(r.read('layout/theme.liquid'), layout);
    assert.ok(r.fragment.look_here.links.length > 0);
  });

  it('the checkout is not changed', () => {
    const ctx = setup({ base: base(CONFIG('store-a'), { 'stores/store-a/templates/product.json': '{}' }), pr: {} });
    prepare(ctx);
    const r = spawnSync('git', ['status', '--porcelain'], { cwd: join(ctx.workspace, 'pr-head'), encoding: 'utf8' });
    assert.strictEqual(r.stdout, '');
  });
});

describe('preview jobs: the PR is data', () => {
  it('a helper changed in the PR is not run; the one of the base is', () => {
    const ctx = setup({ base: base(CONFIG('store-a')), pr: {} });
    const marker = join(ctx.dir, 'ran');
    const other = `import { writeFileSync } from 'node:fs'; writeFileSync(${json(marker)}, 'x');`;
    const ctx2 = setup({ base: base(CONFIG('store-a')), pr: { '.github/climaybe/look-here.mjs': other, 'node_modules/fs/index.js': other } });
    const p = prepare(ctx2);
    assert.ok(p.ok, p.log);
    assert.ok(!existsSync(marker));
    assert.match(publish(ctx2, 'store-a').read('layout/theme.liquid'), /climaybe-look:render/);
    assert.ok(!existsSync(marker));
  });

  it('a symbolic link in the store folder: that store has no copy, the others go out', () => {
    const outside = join(tempDir(), 'note.json');
    writeFileSync(outside, '"outside"');
    const links = {
      file: { 'stores/store-a/templates/product.json': link(outside) },
      'link to a parent folder': { 'stores/store-a/templates': link('../../..') },
      'store folder itself': { 'stores/store-a': link('../config') },
      'link next to the JSON folders': { 'stores/store-a/config/settings_data.json': '{}', 'stores/store-a/x': link('/') },
    };
    for (const [label, pr] of Object.entries(links)) {
      const ctx = setup({ base: base(CONFIG('store-a', 'store-b')), pr });
      const p = prepare(ctx);
      assert.ok(p.ok, p.log);
      assert.match(p.log, /Theme copy for store store-a refused: .*symbolic link/, label);
      const a = publish(ctx, 'store-a');
      assert.strictEqual(a.ok, false, label);
      assert.match(a.log, /No prepared theme copy for store store-a/);
      assert.ok(publish(ctx, 'store-b').ok, label);
    }
  });

  it('a stores folder that is a link, or a link in the theme folders: no copy is made', () => {
    for (const [pr, pattern] of [
      [{ 'assets/a.txt': link('/etc/hostname') }, /Theme copy refused: .*symbolic link/],
      [{ snippets: link('..') }, /Theme copy refused: .*symbolic link/],
      [{ '.shopifyignore': link('/etc/hostname') }, /Theme copy refused: .*symbolic link/],
    ]) {
      const p = prepare(setup({ base: base(CONFIG('store-a')), pr }));
      assert.strictEqual(p.ok, false);
      assert.match(p.log, pattern);
    }
    const p = prepare(setup({ base: base(CONFIG('store-a')), pr: { 'other/store-a/config/settings_data.json': '{}', stores: link('other') } }));
    assert.match(p.log, /Theme copy for store store-a refused: .*through a symbolic link/);
  });

  it('links outside the theme folders do not matter', () => {
    const ctx = setup({ base: base(CONFIG('store-a')), pr: { 'AGENTS.md': link('README.md'), docs: link('..'), 'DESIGN.md': 'doc' } });
    assert.ok(prepare(ctx).ok);
    const r = publish(ctx, 'store-a');
    assert.ok(!existsSync(join(r.theme, 'AGENTS.md')));
    assert.strictEqual(r.read('DESIGN.md'), 'doc');
  });

  it('store aliases: only a-z, 0-9 and "-", and only from the base config', () => {
    const odd = ['a b', 'a;id', "a'b", 'a"b', '../x', 'a/../../x', '$(id)', 'A', 'a\nb', '', 'a`id`'];
    for (const alias of odd.filter(Boolean)) {
      const inConfig = prepare(setup({ base: base(json({ stores: { ok: 'ok.myshopify.com', [alias]: 'x.myshopify.com' } })), pr: {} }));
      assert.strictEqual(inConfig.ok, false, json(alias));
      assert.match(inConfig.log, /may only have a-z, 0-9/);
      const given = prepare(setup({ base: base(CONFIG('store-a')), pr: {} }), { storeMode: 'given', storeAlias: alias });
      assert.strictEqual(given.ok, false, json(alias));
    }
    const ctx = setup({ base: base(CONFIG('store-a')), pr: {} });
    prepare(ctx);
    for (const alias of odd) assert.strictEqual(publish(ctx, alias).ok, false, json(alias));
    // A branch name is an alias only when the base config has it.
    assert.deepStrictEqual(prepare(setup({ base: base(CONFIG('store-a')), pr: {}, headRef: 'staging-$(id)' })).targets.map((t) => t.alias), ['store-a']);
  });

  it('a store that only the PR adds to the config is not used', () => {
    const pr = { 'climaybe.config.json': CONFIG('store-a', 'store-new') };
    assert.deepStrictEqual(prepare(setup({ base: base(CONFIG('store-a')), pr })).targets.map((t) => t.alias), ['store-a']);
    for (const alias of ['store-new', 'constructor', '__proto__']) {
      const p = prepare(setup({ base: base(CONFIG('store-a')), pr, headRef: `staging-${alias}` }));
      assert.deepStrictEqual(p.targets.map((t) => t.alias), ['store-a'], alias);
    }
    const given = prepare(setup({ base: base(CONFIG('store-a')), pr }), { storeMode: 'given', storeAlias: 'store-new' });
    assert.strictEqual(given.ok, false);
    assert.match(given.log, /"store-new" is not in climaybe\.config\.json of the base branch/);
  });

  it('domains and samples come from the base config', () => {
    const pr = { 'climaybe.config.json': CONFIG('store-a').replace('store-a.example.com', 'changed.example.com').replace('/products/sample', '/products/changed') };
    const ctx = setup({ base: base(CONFIG('store-a')), pr });
    prepare(ctx);
    const { look_here } = publish(ctx, 'store-a').fragment;
    assert.strictEqual(look_here.domain, 'store-a.example.com');
    assert.strictEqual(look_here.links[0].path, '/products/sample');
  });

  it('shopify.theme.toml is never in the pushed copy', () => {
    const toml = '[environments.default]\nstore = "other"\n';
    const ctx = setup({ base: base(CONFIG('store-a'), { 'shopify.theme.toml': toml }), pr: { 'shopify.theme.toml': `${toml}#`, 'stores/store-a/shopify.theme.toml': toml } });
    assert.ok(prepare(ctx).ok);
    assert.ok(!existsSync(join(publish(ctx, 'store-a').theme, 'shopify.theme.toml')));
  });

  it('the publish job accepts archives with regular files only', () => {
    for (const make of ['ln -s /etc/hostname "$D/link"', 'echo a > "$D/a" && ln "$D/a" "$D/b"', 'mkfifo "$D/pipe"']) {
      const ctx = setup({ base: base(CONFIG('store-a')), pr: {} });
      prepare(ctx);
      const d = tempDir();
      // Many entries, so that the check also holds for a long list.
      const r = spawnSync('bash', ['-ec', `${make}; for i in $(seq 1 3000); do : > "$D/z-a-rather-long-file-name-$i"; done; tar -czf "$OUT" -C "$D" .`], { env: { ...process.env, D: d, OUT: join(ctx.dir, 'artifact', 'theme.tar.gz') }, encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
      const p = publish(ctx, 'store-a');
      assert.strictEqual(p.ok, false, make);
      assert.match(p.log, /not a regular file/);
    }
  });
});

describe('preview jobs: the Shopify CLI step', () => {
  const step = stepOf(PUBLISH, 'Shopify CLI for this job');

  it('is the same in every preview workflow that talks to a store, and uses no shared folder or cache', () => {
    const files = ['preview/reusable-publish-pr-preview-store.yml', 'preview/reusable-share-theme.yml', 'preview/reusable-cleanup-themes.yml', 'preview/reusable-rename-theme.yml', 'sync/staging-theme-sync-check.yml'];
    for (const f of files) {
      const jobs = Object.values(load(f).jobs);
      const steps = jobs.flatMap((j) => j.steps || []).filter((s) => String(s.name).startsWith('Shopify CLI'));
      assert.deepStrictEqual(steps.map((s) => s.run), [step.run], f);
      assert.ok(!readFileSync(join(SRC, f), 'utf8').includes('actions/cache'), f);
    }
  });

  it('a CLI in a folder the runner user can write is not used; the pinned one is installed for the job', () => {
    const dir = tempDir();
    const ctx = { dir, workspace: dir, runnerTemp: join(dir, 'temp') };
    const bin = join(dir, 'bin');
    mkdirSync(ctx.runnerTemp);
    mkdirSync(bin);
    writeFileSync(join(bin, 'shopify'), `#!/bin/sh\ntouch "${dir}/planted-ran"\necho 5.2.1\n`);
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "$HOME $*" > "${dir}/npm-call"\nwhile [ "$1" != "--prefix" ]; do shift; done\nmkdir -p "$2/bin"\nprintf '#!/bin/sh\\necho 5.2.1\\n' > "$2/bin/shopify"\nchmod +x "$2/bin/shopify"\n`);
    for (const f of ['shopify', 'npm']) chmodSync(join(bin, f), 0o755);
    ctx.path = `${bin}:${process.env.PATH}`;
    const r = runStep(step, ctx);
    assert.strictEqual(r.status, 0, r.log);
    assert.ok(!existsSync(join(dir, 'planted-ran')));
    const call = readFileSync(join(dir, 'npm-call'), 'utf8');
    assert.match(call, /@shopify\/cli@5\.2\.1/);
    assert.ok(call.startsWith(ctx.runnerTemp), 'its own home folder');
    assert.ok(readFileSync(join(dir, 'step-path'), 'utf8').startsWith(ctx.runnerTemp));
    assert.ok(readFileSync(join(dir, 'step-env'), 'utf8').includes(`HOME=${ctx.runnerTemp}`));
  });
});

// ---------------------------------------------------------------------------
// The generated YAML
// ---------------------------------------------------------------------------

function generated(mode) {
  const dir = tempDir();
  const log = console.log;
  console.log = () => {};
  try {
    write(dir, { '.github/workflows/build-pipeline.yml': 'name: x\njobs:\n  unit-tests:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n' });
    scaffoldWorkflows(mode, { includePreview: true, includeBuild: true, includeStoreQa: true, includeProfile: true, includeLinear: true, includeStagingThemeSyncCheck: true }, dir);
  } finally {
    console.log = log;
  }
  const wf = join(dir, '.github', 'workflows');
  return Object.fromEntries(readdirSync(wf).map((f) => [f, yaml.load(readFileSync(join(wf, f), 'utf8'))]));
}

const PREVIEW_AND_QA = [
  'pr-update.yml', 'pr-preview-redeploy.yml', 'reusable-prepare-pr-preview.yml', 'reusable-publish-pr-preview-store.yml',
  'reusable-share-theme.yml', 'reusable-comment-on-pr.yml', 'store-qa.yml', 'store-qa-manual.yml',
];
const secretsIn = (v) => /\$\{\{[^}]*\bsecrets\b/.test(json(v));

describe('preview jobs: generated workflows', () => {
  for (const mode of ['single', 'multi']) {
    const all = generated(mode);
    const jobs = [...PREVIEW_AND_QA, 'build-pipeline.yml', 'reusable-build.yml', 'staging-theme-sync-check.yml'].flatMap((f) => Object.entries(all[f].jobs).map(([id, job]) => ({ at: `${f} / ${id}`, file: f, id, job })));

    it(`${mode}: every workflow is valid YAML with jobs; the custom job is kept`, () => {
      for (const [f, wf] of Object.entries(all)) assert.ok(wf && wf.jobs, f);
      assert.ok(all['build-pipeline.yml'].jobs['unit-tests']);
    });

    it(`${mode}: a job with a key has no checkout, no PR package, no helper`, () => {
      const keyed = jobs.filter(({ job }) => secretsIn(job) || job.secrets);
      const names = keyed.map((j) => j.at);
      for (const n of ['pr-update.yml / publish', 'pr-preview-redeploy.yml / publish', 'reusable-publish-pr-preview-store.yml / publish', 'reusable-share-theme.yml / share', 'store-qa.yml / autofix']) assert.ok(names.includes(n), n);
      for (const { at, job } of keyed) {
        assert.notStrictEqual(job.secrets, 'inherit', at);
        for (const s of job.steps || []) {
          assert.ok(!/actions\/(checkout|cache|setup-node)/.test(s.uses || ''), `${at}: ${s.uses}`);
          const run = `${s.run || ''}${s.with?.script || ''}`.split('\n').filter((l) => !/^\s*(#|\/\/)/.test(l)).join('\n');
          assert.ok(!/look-here\.mjs|pr-head|climaybe-base|\bnpx\b|npm (ci|test|run)|child_process/.test(run), `${at}: ${s.name}`);
          for (const m of run.match(/npm install.*/g) || []) assert.match(m, /^npm install -g --prefix "\$CLI_DIR\/cli" --cache "\$CLI_DIR\/npm-cache"/, at);
        }
      }
    });

    it(`${mode}: a job that reads or runs the PR has no key`, () => {
      const reads = jobs.filter(({ job }) => (job.steps || []).some((s) => /actions\/checkout/.test(s.uses || '') || /npm (ci|test)|npx /.test(s.run || '')));
      assert.ok(reads.length >= 4);
      for (const { at, job } of reads) assert.ok(!secretsIn(job), at);
    });

    it(`${mode}: keys are passed per store by name, never all of them`, () => {
      for (const f of PREVIEW_AND_QA) assert.ok(!/toJSON\(\s*secrets|SECRETS_JSON|secrets: inherit/i.test(readFileSync(join(SRC, existsSync(join(SRC, 'preview', f)) ? 'preview' : 'qa', f), 'utf8')), f);
      for (const f of ['pr-update.yml', 'pr-preview-redeploy.yml']) {
        const job = all[f].jobs.publish;
        assert.deepStrictEqual(Object.keys(job.secrets).sort(), ['SHOPIFY_STORE_URL', 'SHOPIFY_THEME_ACCESS_TOKEN', 'SHOP_ACCESS_TOKEN', 'SHOP_CLIENT_ID', 'SHOP_CLIENT_SECRET']);
        assert.strictEqual(job.secrets.SHOPIFY_STORE_URL, "${{ secrets[format('SHOPIFY_STORE_URL_{0}', matrix.alias_secret)] || secrets.SHOPIFY_STORE_URL }}");
        assert.strictEqual(job.secrets.SHOPIFY_THEME_ACCESS_TOKEN, "${{ secrets[format('SHOPIFY_THEME_ACCESS_TOKEN_{0}', matrix.alias_secret)] || secrets.SHOPIFY_THEME_ACCESS_TOKEN }}");
      }
    });

    it(`${mode}: every preview and QA job names its permissions, at most what it needs`, () => {
      const max = {
        'pr-update.yml / prepare': { contents: 'read', 'pull-requests': 'read' },
        'pr-update.yml / publish': { contents: 'read', 'pull-requests': 'read' },
        'pr-update.yml / comment-on-pr': { contents: 'read', 'pull-requests': 'write' },
        'pr-preview-redeploy.yml / gate': { 'pull-requests': 'write' },
        'pr-preview-redeploy.yml / prepare': { contents: 'read', 'pull-requests': 'read' },
        'pr-preview-redeploy.yml / publish': { contents: 'read', 'pull-requests': 'read' },
        'pr-preview-redeploy.yml / comment-on-pr': { contents: 'read', 'pull-requests': 'write' },
        'pr-preview-redeploy.yml / acknowledge': { 'pull-requests': 'write' },
        'reusable-prepare-pr-preview.yml / build': { contents: 'read' },
        'reusable-publish-pr-preview-store.yml / publish': { contents: 'read', 'pull-requests': 'read' },
        'reusable-comment-on-pr.yml / comment': { contents: 'read', 'pull-requests': 'write' },
        'reusable-share-theme.yml / prepare': { contents: 'read' },
        'reusable-share-theme.yml / share': {},
        'store-qa.yml / resolve': { 'pull-requests': 'read', checks: 'write' },
        'store-qa.yml / qa-auto': { contents: 'read', 'pull-requests': 'read' },
        'store-qa.yml / report': { 'pull-requests': 'write', checks: 'write' },
        'store-qa.yml / autofix': { 'pull-requests': 'write' },
      };
      for (const [at, want] of Object.entries(max)) assert.deepStrictEqual(jobs.find((j) => j.at === at)?.job.permissions, want, at);
    });

    it(`${mode}: no text of the PR is put into a shell script by an expression`, () => {
      for (const { at, job } of jobs.filter((j) => PREVIEW_AND_QA.includes(j.file))) {
        for (const s of job.steps || []) {
          const exprs = `${s.run || ''}\n${s.with?.script || ''}`.match(/\$\{\{.*?\}\}/g) || [];
          for (const e of exprs) assert.match(e, /^\$\{\{ needs\.[\w-]+\.result \}\}$/, `${at}: ${s.name}: ${e}`);
        }
      }
    });
  }

  it('called workflows get every required input, and only known ones', () => {
    const all = generated('multi');
    for (const [f, wf] of Object.entries(all)) {
      for (const [id, job] of Object.entries(wf.jobs)) {
        if (!job.uses?.startsWith('./.github/workflows/')) continue;
        const called = all[job.uses.split('/').pop()];
        assert.ok(called, `${f} / ${id}: ${job.uses}`);
        const call = (called.on || called[true]).workflow_call || {};
        for (const k of Object.keys(job.with || {})) assert.ok(k in (call.inputs || {}), `${f} / ${id}: unknown input ${k}`);
        for (const [k, v] of Object.entries(call.inputs || {})) if (v.required) assert.ok(k in (job.with || {}), `${f} / ${id}: missing input ${k}`);
        if (job.secrets && job.secrets !== 'inherit') assert.deepStrictEqual(Object.keys(job.secrets).sort(), Object.keys(call.secrets || {}).sort(), `${f} / ${id}`);
      }
    }
  });

  it('every output that a job reads from another one is there at each level', () => {
    const all = generated('multi');
    const seen = new Set();
    for (const f of PREVIEW_AND_QA.concat('pr-close.yml')) {
      for (const [id, job] of Object.entries(all[f].jobs)) {
        for (const [, dep, key] of json(job).matchAll(/needs\.([\w-]+)\.outputs\.(\w+)/g)) {
          const at = `${f} / ${id}: needs.${dep}.outputs.${key}`;
          let wf = all[f];
          let source = dep;
          let name = key;
          assert.ok([job.needs].flat().includes(dep), at);
          while (wf.jobs[source].uses) {
            wf = all[wf.jobs[source].uses.split('/').pop()];
            const out = (wf.on || wf[true]).workflow_call.outputs?.[name];
            assert.ok(out, `${at}: no workflow output`);
            [, source, name] = /jobs\.([\w-]+)\.outputs\.(\w+)/.exec(out.value);
          }
          const value = wf.jobs[source].outputs?.[name];
          assert.ok(value, `${at}: no job output`);
          for (const [, stepId, out] of value.matchAll(/steps\.([\w-]+)\.outputs\.(\w+)/g)) {
            const s = wf.jobs[source].steps.find((x) => x.id === stepId);
            assert.ok(s, `${at}: no step ${stepId}`);
            assert.ok(new RegExp(`\\b${out}=|setOutput\\('${out}'`).test(`${s.run || ''}${s.with?.script || ''}`), `${at}: step ${stepId} does not set ${out}`);
          }
          seen.add(`${f}:${dep}.${key}`);
        }
      }
    }
    for (const want of ['pr-preview-redeploy.yml:prepare.multi_store', 'pr-preview-redeploy.yml:comment-on-pr.superseded', 'pr-preview-redeploy.yml:publish.superseded', 'pr-preview-redeploy.yml:check-store.attempt', 'pr-update.yml:prepare.attempt']) assert.ok(seen.has(want), want);
  });

  it('the helper steps have a short time limit', () => {
    for (const name of ['Find the changed pages', 'Add the highlight']) {
      const s = stepOf(PREPARE, name);
      assert.ok(s['timeout-minutes'] <= 2);
      assert.strictEqual(s['continue-on-error'], true);
    }
  });
});

describe('Store QA: jobs and preview link', () => {
  it('an older Store QA without a store alias takes the general preview link', async () => {
    const look_here = { domain: 'shop.example.com', links: [{ path: '/products/sample', label: 'Product page', what: 'x' }] };
    const c = await comment([{ alias: 'store-a', theme_id: '1', store_host: 'store-a.myshopify.com', look_here }]);
    const body = c.created[0];
    // The rule of every earlier version: the first address with preview_theme_id.
    const first = (body.match(/https?:\/\/[^\s)]+/g) || []).find((u) => /preview_theme_id=/i.test(u));
    assert.strictEqual(first, 'https://store-a.myshopify.com?preview_theme_id=1');
    assert.ok(body.startsWith('<!-- climaybe-preview-comment -->'));
    assert.strictEqual(pickPreviewUrlFromComment(body, { headSha: 'a'.repeat(40) }), 'https://store-a.myshopify.com?preview_theme_id=1');
    assert.strictEqual(pickPreviewUrlFromComment(body, { headSha: 'a'.repeat(40), storeAlias: 'store-a' }), 'https://store-a.myshopify.com?preview_theme_id=1');
  });

  it('the auto-fix request has the same text as climaybe store-qa autofix', () => {
    const script = stepOf(load('qa/store-qa.yml').jobs.autofix, 'Auto-fix round').with.script;
    const code = script.slice(script.indexOf('// autofix-prompt:start'), script.indexOf('// autofix-prompt:end'));
    const render = new Function(`${code}\nreturn renderPrompt;`)();
    const rows = [{ id: 'U01', title: 'smoke', status: 'failed', error: 'no', viewport: 'mobile' }];
    const env = { QA_PR_URL: 'u', QA_HEAD_BRANCH: 'b', QA_HEAD_SHA: 's', QA_PREVIEW_URL: 'p' };
    assert.strictEqual(render(rows, env), renderAutofixPrompt(buildAutofixPackage({ headSha: 's', previewUrl: 'p', prUrl: 'u', branch: 'b', results: rows })));
  });

  it('the auto-fix job: one request per PR, then the report comment with that status', async () => {
    const script = stepOf(load('qa/store-qa.yml').jobs.autofix, 'Auto-fix round').with.script;
    const { createRequire } = await import('node:module');
    const run = async ({ key, comments }) => {
      const dir = tempDir();
      for (const s of ['triggered', 'failed-still', 'skipped-missing-secret']) write(dir, { [`qa-report/auto-comment.${s}.md`]: `<!-- climaybe-qa-auto -->\n<!-- climaybe-preview-comment -->\n${s}` });
      write(dir, { 'qa-report/normalized-results.json': json([{ id: 'U01', title: 't', status: 'failed' }]) });
      const env = { RUNNER_TEMP: dir, QA_PR_NUMBER: '7', QA_HEAD_SHA: 'b'.repeat(40), CURSOR_API_KEY: key };
      const saved = { ...process.env };
      const sent = [];
      const posted = [];
      const masked = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (url, o) => (sent.push([url, o]), { ok: true, status: 200 });
      Object.assign(process.env, env);
      try {
        await new AsyncFunction('github', 'context', 'core', 'require', script)(
          { paginate: async () => comments, rest: { issues: { listComments() {}, createComment: async (a) => posted.push(a.body), updateComment: async (a) => posted.push(a.body) } } },
          { repo: { owner: 'o', repo: 'r' } },
          { info() {}, warning() {}, setSecret: (v) => masked.push([v, sent.length]) },
          createRequire(import.meta.url)
        );
      } finally {
        globalThis.fetch = realFetch;
        for (const k of Object.keys(env)) if (k in saved) process.env[k] = saved[k]; else delete process.env[k];
      }
      return { sent, posted, masked };
    };
    const first = await run({ key: 'fake-key', comments: [] });
    assert.strictEqual(first.sent.length, 1);
    const header = first.sent[0][1].headers.Authorization;
    assert.deepStrictEqual(first.masked, [[header.replace('Basic ', ''), 0]], 'masked before the request');
    assert.match(first.posted[0], /climaybe-qa-autofix-attempted/);
    assert.match(first.posted[1], /triggered$/);
    assert.ok(!first.posted[1].includes('climaybe-preview-comment'), 'no marker of another comment');
    const again = await run({ key: 'fake-key', comments: [{ body: '<!-- climaybe-qa-autofix-attempted -->' }] });
    assert.strictEqual(again.sent.length, 0);
    assert.match(again.posted[0], /owner action required/);
    const without = await run({ key: '', comments: [] });
    assert.strictEqual(without.sent.length, 0);
    assert.match(without.posted[0], /skipped-missing-secret$/);
  });
});

// ---------------------------------------------------------------------------
// Tokens made at run time
// ---------------------------------------------------------------------------

describe('preview jobs: tokens made at run time are masked', () => {
  const MADE = 'made-at-run-time';

  it('publish masks the store token before it is used, and prints it nowhere else', () => {
    const ctx = setup({ base: base(CONFIG('store-a')), pr: {} });
    prepare(ctx);
    const curl = `#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do [ "$1" = "-o" ] && printf '{"access_token":"${MADE}"}' > "$2"; shift; done\nprintf 200\n`;
    const keys = { SHOPIFY_STORE_URL: 'https://store-a.myshopify.com', SHOP_CLIENT_ID: 'fake-id', SHOP_CLIENT_SECRET: 'fake-secret' };
    const r = publish(ctx, 'store-a', { keys, curl });
    assert.ok(r.calls.includes(`--password ${MADE}`));
    const lines = r.log.split('\n');
    const at = lines.indexOf(`::add-mask::${MADE}`);
    assert.ok(at >= 0, 'mask line');
    assert.ok(at < lines.findIndex((l) => l.startsWith('Creating unpublished theme')));
    assert.strictEqual(r.log.split(MADE).length, 2, 'only in the mask line');
  });

  it('every workflow masks the store token in the line after it is made', () => {
    const seen = [];
    for (const { name: dir } of readdirSync(SRC, { withFileTypes: true }).filter((d) => d.isDirectory())) {
      for (const f of readdirSync(join(SRC, dir)).filter((x) => x.endsWith('.yml'))) {
        const lines = readFileSync(join(SRC, dir, f), 'utf8').split('\n').map((l) => l.trim());
        lines.forEach((l, i) => {
          if (!l.includes('$(resolve_shopify_cli_token)')) return;
          seen.push(f);
          assert.strictEqual(lines[i + 1], '[ -z "$CLI_TOKEN" ] || echo "::add-mask::$CLI_TOKEN"', `${f}:${i + 1}`);
        });
      }
    }
    assert.deepStrictEqual(seen.sort(), ['reusable-cleanup-themes.yml', 'reusable-liquid-profile.yml', 'reusable-liquid-profile.yml', 'reusable-publish-pr-preview-store.yml', 'staging-theme-sync-check.yml']);
  });

  it('prepare masks the header value it makes from the job token', () => {
    const ctx = setup({ base: base(CONFIG('store-a')), pr: {} });
    const r = runStep(stepOf(PREPARE, 'Read the store config'), ctx, { CONFIG_SHA: ctx.baseSha, HELPER_SHA: ctx.baseSha, GITHUB_TOKEN: 'fake-job-token' });
    assert.strictEqual(r.status, 0, r.log);
    const value = Buffer.from('x-access-token:fake-job-token').toString('base64');
    assert.ok(r.log.split('\n').includes(`::add-mask::${value}`));
    assert.strictEqual(r.log.split(value).length, 2);
  });
});

// ---------------------------------------------------------------------------
// PR close, /redeploy, share, build
// ---------------------------------------------------------------------------

describe('PR close', () => {
  const wf = load('preview/pr-close.yml');
  const resolve = (config, headRef) => {
    const dir = tempDir();
    write(dir, { 'climaybe.config.json': config });
    const r = runStep(stepOf(wf.jobs['resolve-store'], 'Resolve preview store targets'), { dir, workspace: dir, runnerTemp: dir }, { HEAD_REF: headRef, BASE_REF: 'main' });
    const list = /^PT_JSON$|^\[.*\]$/m.test(readFileSync(join(dir, 'step-output'), 'utf8')) ? JSON.parse(readFileSync(join(dir, 'step-output'), 'utf8').split('\n')[1]) : null;
    return { ...r, aliases: list?.map((t) => t.alias) };
  };

  it('cleans every store regardless of branch or preview_stores', () => {
    for (const config of [CONFIG('store-a'), CONFIG('store-a', 'store-b')]) {
      for (const headRef of ['feature', 'staging-store-a', 'live-store-a', 'staging-header-fix', 'live-chat', "staging-'+x+'", 'staging-constructor']) {
        const cfg = JSON.parse(config);
        assert.deepStrictEqual(resolve(json({ ...cfg, preview_stores: ['store-a'] }), headRef).aliases, Object.keys(cfg.stores), headRef);
      }
    }
  });

  it('refuses an alias with other characters', () => {
    const r = resolve(json({ stores: { ok: 'ok.myshopify.com', "a'b": 'x.myshopify.com' } }), 'feature');
    assert.notStrictEqual(r.status, 0);
    assert.deepStrictEqual(r.outputs, {});
  });

  it('the comment script has no expressions; it reads the alias and the count from env', async () => {
    const step = stepOf(wf.jobs['comment-on-pr'], 'Comment on PR about cleanup');
    assert.ok(!step.with.script.includes('${{'));
    assert.deepStrictEqual(step.env, {
      STORE_ALIAS: '${{ needs.resolve-store.outputs.store_alias }}',
      DELETED_COUNT: '${{ needs.cleanup-totals.outputs.deleted_count }}',
    });
    const run = async (env) => {
      const bodies = [];
      Object.assign(process.env, env);
      try {
        await new AsyncFunction('github', 'context', step.with.script)(
          { rest: { issues: { createComment: async (a) => bodies.push(a.body) } } },
          { repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { number: 7, state: 'closed', head: { ref: 'feature' } } } }
        );
      } finally {
        for (const k of Object.keys(env)) delete process.env[k];
      }
      return bodies[0];
    };
    const body = await run({ STORE_ALIAS: 'store-a', DELETED_COUNT: '2' });
    assert.match(body, /\*\*Primary store \(config\):\*\* store-a/);
    assert.match(body, /\*\*Deleted themes \(all preview stores\):\*\* 2/);
    const empty = await run({ STORE_ALIAS: '', DELETED_COUNT: '' });
    assert.doesNotMatch(empty, /Primary store/);
    assert.match(empty, /preview stores\):\*\* 0/);
  });

  it('passes the named secrets of the store to the cleanup, like publish', () => {
    assert.deepStrictEqual(wf.jobs['cleanup-theme'].secrets, load('preview/pr-update.yml').jobs.publish.secrets);
    const call = load('preview/reusable-cleanup-themes.yml');
    const declared = (call.on || call[true]).workflow_call.secrets;
    assert.deepStrictEqual(Object.keys(declared).sort(), Object.keys(wf.jobs['cleanup-theme'].secrets).sort());
    const used = readFileSync(join(SRC, 'preview', 'reusable-cleanup-themes.yml'), 'utf8').match(/secrets\.\w+/g).map((x) => x.slice(8));
    for (const name of used) assert.ok(name in declared, name);
  });
});

describe('/redeploy: who may use it', () => {
  const script = stepOf(load('preview/pr-preview-redeploy.yml').jobs.gate, 'Gate /redeploy').with.script;
  const gate = async ({ association = 'COLLABORATOR', permission }) => {
    const outputs = {};
    const comments = [];
    const asked = [];
    const github = { rest: {
      repos: { getCollaboratorPermissionLevel: async (a) => {
        asked.push(a);
        if (permission instanceof Error) throw permission;
        return { data: { permission } };
      } },
      issues: { createComment: async (a) => comments.push(a.body) },
      pulls: { get: async () => ({ data: { number: 7, head: { sha: 'h', ref: 'feature', repo: { full_name: 'o/r' } }, base: { sha: 'b', ref: 'main' } } }) },
      reactions: { createForIssueComment: async () => {} },
    } };
    const context = { repo: { owner: 'o', repo: 'r' }, issue: { number: 7 }, payload: { comment: { id: 1, body: '/redeploy', author_association: association, user: { login: 'someone' } } } };
    await new AsyncFunction('github', 'context', 'core', script)(github, context, { setOutput: (k, v) => { outputs[k] = v; }, info() {}, warning() {} });
    return { outputs, comments, asked };
  };

  it('needs write permission on the repository', async () => {
    for (const permission of ['write', 'admin']) {
      const r = await gate({ permission });
      assert.strictEqual(r.outputs.allowed, 'true', permission);
      assert.deepStrictEqual(r.asked, [{ owner: 'o', repo: 'r', username: 'someone' }]);
    }
    for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
      for (const permission of ['read', 'none', undefined, new Error('404')]) {
        const r = await gate({ association, permission });
        assert.deepStrictEqual(r.outputs, { allowed: 'false' }, `${association} ${permission}`);
        assert.match(r.comments[0], /limited to users with write access/);
      }
    }
  });

  it('still needs the author association', async () => {
    assert.deepStrictEqual((await gate({ association: 'NONE', permission: 'write' })).outputs, { allowed: 'false' });
  });
});

describe('artifact name of the theme copies', () => {
  const share = load('preview/reusable-share-theme.yml').jobs;
  const nameFor = (unique) => {
    const dir = tempDir();
    const r = runStep(stepOf(PREPARE, 'Name the artifact'), { dir, workspace: dir, runnerTemp: dir }, { UNIQUE: unique });
    assert.strictEqual(r.status, 0, r.log);
    return r.outputs.name;
  };

  it('share asks for a name of its own; every call gets another one', () => {
    assert.strictEqual(share.prepare.with.unique_artifact, true);
    const names = [nameFor('true'), nameFor('true')];
    for (const n of names) assert.match(n, /^preview-themes-[0-9a-f-]{36}$/);
    assert.notStrictEqual(names[0], names[1]);
  });

  it('upload and download use that name', () => {
    assert.strictEqual(stepOf(PREPARE, 'Upload the copies').with.name, '${{ steps.artifact.outputs.name }}');
    assert.strictEqual(PREPARE.outputs.artifact_name, '${{ steps.artifact.outputs.name }}');
    assert.strictEqual(stepOf(share.share, 'Download the prepared').with.name, '${{ needs.prepare.outputs.artifact_name }}');
  });

  it('the preview jobs keep the fixed name', () => {
    assert.strictEqual(nameFor('false'), 'preview-themes');
    assert.strictEqual(stepOf(PUBLISH, 'Download the prepared').with.name, 'preview-themes');
  });
});

describe('branch names reach the scripts through env', () => {
  const FILES = ['build/reusable-build.yml', 'single/release-pr-check.yml', 'preview/pr-close.yml', 'sync/staging-theme-sync-check.yml'];
  it('no branch name expression in a script', () => {
    for (const f of FILES) {
      for (const job of Object.values(load(f).jobs)) {
        for (const s of job.steps || []) assert.doesNotMatch(`${s.run || ''}${s.with?.script || ''}`, /\$\{\{[^}]*(head_ref|ref_name|head\.ref|base_ref|store_alias)/, `${f}: ${s.name || s.id}`);
      }
    }
  });

  it('release check: only the branch "staging" counts', () => {
    const step = load('single/release-pr-check.yml').jobs['check-source'].steps[0];
    const [name] = Object.entries(step.env || {}).find(([, v]) => v === '${{ github.head_ref }}') || [];
    assert.ok(name);
    const dir = tempDir();
    const isStaging = (ref) => runStep(step, { dir, workspace: dir, runnerTemp: dir }, { [name]: ref }).outputs.is_staging;
    assert.strictEqual(isStaging('staging'), 'true');
    for (const ref of ['staging-x', 'feature', '', '"$(touch${IFS}ran)"']) assert.strictEqual(isStaging(ref), 'false', ref);
    assert.ok(!existsSync(join(dir, 'ran')));
  });

  it('build: the assets go to the branch of the PR', () => {
    const step = stepOf(load('build/reusable-build.yml').jobs.build, 'Commit and push changes');
    assert.strictEqual(step.env.BRANCH_NAME, '${{ github.head_ref || github.ref_name }}');
    for (const branch of ['feature/a', 'fix-$(touch${IFS}ran)']) {
      const dir = tempDir();
      const workspace = join(dir, 'work');
      const r = spawnSync('bash', ['-ec', `git init -q --bare origin.git
git init -q work && cd work && git remote add origin ../origin.git
git -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m x
git push -q origin "HEAD:refs/heads/$BRANCH" && mkdir assets && echo 1 > assets/a.js`], { cwd: dir, encoding: 'utf8', env: { ...process.env, BRANCH: branch } });
      assert.strictEqual(r.status, 0, r.stderr);
      const run = runStep(step, { dir, workspace, runnerTemp: dir }, { BRANCH_NAME: branch });
      assert.strictEqual(run.status, 0, run.log);
      const files = spawnSync('git', ['--git-dir', join(dir, 'origin.git'), 'ls-tree', '-r', '--name-only', `refs/heads/${branch}`], { encoding: 'utf8' });
      assert.strictEqual(files.stdout.trim(), 'assets/a.js');
      assert.ok(!existsSync(join(workspace, 'ran')));
    }
  });
});
