import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import yaml from 'js-yaml';
import { scaffoldWorkflows } from '../../src/lib/workflows.js';

const require = createRequire(import.meta.url);
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const store = 'voldt-staging.myshopify.com';
const sha = 'a'.repeat(40);
const repo = { full_name: 'electricmaybe/voldt' };

function scaffold(t, config) {
  const root = fs.mkdtempSync(join(tmpdir(), 'euro-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(join(root, 'climaybe.config.json'), JSON.stringify(config));
  scaffoldWorkflows('multi', { includePreview: true }, root);
  return (file) => fs.readFileSync(join(root, '.github/workflows', file + '.yml'), 'utf8');
}

// Execute the actual generated github-script steps. Only the filesystem inside
// this fixture is real. Neither a network request nor a child process can run.
function fixture(t) {
  const read = scaffold(t, { voldt_euro_preview: true, stores: { euro: store } });
  const steps = yaml.load(read('pr-preview-redeploy')).jobs.deliver.steps;
  const cleanup = yaml.load(read('pr-close')).jobs.cleanup.steps.at(-1);
  const root = fs.mkdtempSync(join(tmpdir(), 'voldt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['layout', 'stores/euro/config', 'stores/norway/config']) {
    fs.mkdirSync(join(root, dir), { recursive: true });
  }
  fs.writeFileSync(join(root, 'layout/theme.liquid'), 'theme');
  fs.writeFileSync(join(root, 'stores/euro/config/settings_data.json'), 'Euro');
  fs.writeFileSync(join(root, 'stores/norway/config/settings_data.json'), 'Norway');
  const env = { STORE: store, RUNNER_TEMP: root, THEME_TOKEN: 'theme', CLIENT: 'bot', SECRET: 'secret' };
  const payload = {
    sender: { login: 'boilerroom-em[bot]' },
    action: 'voldt-build-delivered',
    client_payload: { verified: true, pr: 7, issue: 'VOL-42', sha },
  };
  const pr = {
    number: 7,
    draft: true,
    state: 'open',
    title: 'VOL-42',
    node_id: 'node',
    head: { repo, ref: 'vol-42-test', sha },
    base: { repo, ref: 'staging' },
  };
  const state = { env, payload, pr, root, calls: [], records: [], themes: [], comments: [], reviews: [] };
  const issues = {
    listComments: () => state.records,
    createComment: ({ body }) => state.records.push({ user: { login: 'github-actions[bot]' }, body, id: 1 }),
    updateComment: ({ body }) => {
      state.records[0].body = body;
    },
  };
  const github = {
    rest: { issues, pulls: { get: () => ({ data: pr }), listReviews: () => state.reviews } },
    paginate: (fn) => fn(),
    graphql: () => {
      state.calls.push('ready');
      pr.draft = false;
    },
  };
  function spawnSync(command, args, options) {
    assert.equal(command, 'shopify');
    assert.equal(args[3], store);
    assert.equal(options.env.SECRET, undefined);
    const action = args[1];
    let result;
    if (action === 'list') result = { themes: state.themes };
    else if (action === 'push') {
      state.calls.push('push');
      const path = args[args.indexOf('--path') + 1];
      assert.equal(fs.readFileSync(join(path, 'config/settings_data.json'), 'utf8'), 'Euro');
      state.html = fs
        .readFileSync(join(path, 'layout/theme.liquid'), 'utf8')
        .replace('{{ theme.id }}', '123');
      if (!state.themes.length) {
        assert.ok(args.includes('--unpublished'));
        state.themes.push({ name: args[args.indexOf('--theme') + 1], id: 123, role: 'unpublished' });
      } else assert.equal(args.at(-2), '123');
      result = { theme: state.themes[0] };
    } else {
      assert.equal(action, 'delete');
      assert.equal(args[args.indexOf('--theme') + 1], '123');
      state.calls.push('delete');
    }
    return { status: 0, stdout: JSON.stringify(result) };
  }
  const modules = {
    'node:fs': fs,
    'node:path': { ...require('node:path'), resolve: () => root },
    'node:child_process': { spawnSync },
  };
  async function fetch(url, opts) {
    assert.equal(opts.redirect, 'error');
    if (url === 'https://' + store + '/?preview_theme_id=123') {
      assert.equal(opts.credentials, 'omit');
      assert.equal(opts.headers, undefined);
      state.calls.push('verify');
      state.onVerify?.();
      return { ok: true, url, text: () => state.page ?? state.html };
    }
    if (url === 'https://api.linear.app/oauth/token')
      return { ok: true, json: () => ({ access_token: 'bot' }) };
    assert.equal(url, 'https://api.linear.app/graphql');
    const { query, variables } = JSON.parse(opts.body);
    let data;
    if (query.startsWith('query')) {
      assert.equal(variables.key, 'VOL-42');
      data = {
        viewer: { app: !state.personal, id: 'bot' },
        issue: {
          id: 'issue',
          identifier: 'VOL-42',
          comments: { nodes: state.comments, pageInfo: {} },
        },
      };
    } else {
      state.calls.push('post');
      assert.equal(variables.input.issueId, 'issue');
      if (!state.fail) state.comments.push({ user: { id: 'bot' }, body: variables.input.body });
      data = { commentCreate: { success: !state.fail, comment: { id: 'preview' } } };
    }
    return { ok: true, json: () => ({ data }) };
  }
  function run(step) {
    const script = new AsyncFunction(
      'github',
      'context',
      'require',
      'process',
      'fetch',
      'core',
      step.with.script,
    );
    return script(
      github,
      { payload, repo: { owner: 'electricmaybe', repo: 'voldt' } },
      (name) => modules[name],
      { env },
      fetch,
      { setOutput() {} },
    );
  }
  state.deliver = () => run(steps.at(-1));
  state.gate = () => run(steps[0]);
  state.close = () => {
    payload.pull_request = pr;
    return run(cleanup);
  };
  return state;
}

describe('Voldt Euro delivery', () => {
  it('leaves default and other client workflows unchanged', (t) => {
    const read = scaffold(t, { stores: { other: 'other.myshopify.com' } });
    for (const file of ['pr-update', 'pr-preview-redeploy', 'pr-close']) {
      assert.equal(
        read(file),
        fs.readFileSync('src/workflows/preview/' + file + '.yml', 'utf8').split('\n# Voldt Euro variant')[0],
      );
    }
    const opted = scaffold(t, { stores: { euro: store }, voldt_euro_preview: true });
    assert.deepEqual(yaml.load(opted('pr-update')).on, {
      repository_dispatch: { types: ['voldt-build-delivered'] },
    });
    assert.doesNotMatch(opted('pr-preview-redeploy'), /toJSON\(secrets\)|issue_comment|ready_for_review/);
    assert.throws(() => opted('cleanup-orphan-preview-themes'));
  });
  it('rejects wrong store, fork, stale head, wrong issue and untrusted sender', async (t) => {
    const f = fixture(t);
    await f.gate();
    for (const [obj, key, value] of [
      [f.env, 'STORE', 'norway.myshopify.com'],
      [f.pr.head, 'repo', {}],
      [f.pr.head, 'sha', 'b'.repeat(40)],
      [f.payload.client_payload, 'issue', 'VOL-41'],
      [f.payload.client_payload, 'verified', false],
      [f.payload.sender, 'login', 'other'],
      [f.pr.base, 'ref', 'main'],
    ]) {
      const old = obj[key];
      obj[key] = value;
      await assert.rejects(f.deliver());
      obj[key] = old;
    }
    assert.deepEqual(f.calls, []);
  });
  it('rejects symlinks before the CLI receives theme files', async (t) => {
    const f = fixture(t);
    fs.symlinkSync('../stores/norway', join(f.root, 'layout/bad'));
    await assert.rejects(f.deliver(), /Invalid theme file/);
    assert.deepEqual(f.calls, []);
  });
  it('does not gate an approved revision again', async (t) => {
    const f = fixture(t);
    f.reviews.push({ state: 'APPROVED', commit_id: sha });
    await f.deliver();
    assert.deepEqual(f.calls, []);
  });
  it('posts before ready and deduplicates delivery, updating only that ID for a new revision', async (t) => {
    const f = fixture(t);
    await f.deliver();
    await f.deliver();
    assert.deepEqual(f.calls, ['push', 'verify', 'post', 'ready', 'verify']);
    f.pr.head.sha = f.payload.client_payload.sha = 'b'.repeat(40);
    await f.deliver();
    assert.equal(f.themes.length, 1);
    assert.equal(f.records.length, 1);
    assert.equal(f.comments.length, 2);
  });
  it('rejects a password wall, wrong theme, stale response and personal token', async (t) => {
    const f = fixture(t);
    for (const page of [
      '<form action="/password"><!-- euro:' + sha + ':123 -->',
      '<!-- euro:' + sha + ':124 -->',
      'login',
    ]) {
      f.page = page;
      await assert.rejects(f.deliver(), /Signed-out/);
    }
    f.page = null;
    f.personal = true;
    await assert.rejects(f.deliver(), /Unexpected bot/);
    f.onVerify = () => {
      f.pr.head.sha = 'c'.repeat(40);
    };
    await assert.rejects(f.deliver(), /Stale/);
    assert.equal(f.comments.length, 0);
    assert.equal(f.pr.draft, true);
  });
  it('retries failed Linear writes without republishing or requesting early review', async (t) => {
    const f = fixture(t);
    f.fail = true;
    await assert.rejects(f.deliver(), /comment failed/);
    assert.equal(f.pr.draft, true);
    f.fail = false;
    await f.deliver();
    assert.deepEqual(f.calls, ['push', 'verify', 'post', 'verify', 'post', 'ready']);
  });
  it('ignores forged ownership and refuses to adopt a same-name theme', async (t) => {
    const f = fixture(t);
    await f.deliver();
    f.records[0].user.login = 'someone-else';
    await assert.rejects(f.deliver(), /Unowned/);
    f.pr.merged = true;
    await f.close();
    assert.ok(!f.calls.includes('delete'));
  });
  it('only removes the exact recorded unpublished theme on merge', async (t) => {
    const f = fixture(t);
    await f.deliver();
    await f.close();
    f.pr.merged = true;
    f.themes[0].role = 'live';
    await assert.rejects(f.close(), /Unverified/);
    f.themes[0].role = 'unpublished';
    f.themes[0].id = 124;
    await assert.rejects(f.close(), /Unverified/);
    f.themes[0].id = 123;
    await f.close();
    assert.equal(f.calls.filter((c) => c === 'delete').length, 1);
  });
});
