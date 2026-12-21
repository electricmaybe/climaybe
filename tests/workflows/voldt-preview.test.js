import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  if (config.voldt_staging_merge) {
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:electricmaybe/voldt.git'], { cwd: root });
  }
  fs.writeFileSync(join(root, 'climaybe.config.json'), JSON.stringify(config));
  scaffoldWorkflows('multi', { includePreview: true }, root);
  return (file) => fs.readFileSync(join(root, '.github/workflows', file + '.yml'), 'utf8');
}

// Execute the actual generated github-script steps. Only the filesystem inside
// this fixture is real. Neither a network request nor a child process can run.
function fixture(t, read = scaffold(t, { voldt_euro_preview: true, stores: { euro: store } })) {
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
  const state = {
    requests: [],
    env,
    payload,
    pr,
    root,
    calls: [],
    records: [],
    themes: [],
    comments: [],
    reviews: [],
  };
  const issues = {
    listComments: () => state.records,
    createComment: ({ body }) => state.records.push({ user: { login: 'github-actions[bot]' }, body, id: 1 }),
    updateComment: ({ body }) => {
      state.records[0].body = body;
    },
  };
  const github = {
    rest: {
      issues,
      pulls: {
        get: () => ({ data: pr }),
        listReviews: () => {
          state.calls.push('reviews');
          return state.reviews;
        },
      },
    },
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
    if (opts.credentials === 'omit') {
      state.requests.push([url, opts.headers ?? {}]);
      state.calls.push('verify');
      state.onVerify?.();
      const {
        status,
        location,
        cookies = [],
      } = state.respond?.(url, opts.headers?.cookie) ?? { status: 200 };
      const headers = new Headers();
      if (location) headers.set('location', location);
      for (const cookie of cookies) headers.append('set-cookie', cookie);
      if (opts.redirect !== 'manual' && status !== 200) throw Error('Redirect refused');
      return { status, headers, ok: status === 200, url, text: () => state.page ?? state.html };
    }
    assert.equal(opts.redirect, 'error');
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
  it('generates Euro delivery alongside the staging merge opt-in without taking over review policy', async (t) => {
    const read = scaffold(t, {
      voldt_euro_preview: true,
      voldt_staging_merge: true,
      stores: { euro: store },
    });
    // #106 supplies this template independently. When present, both workflows must be generated intact.
    const merge = new URL('../../src/workflows/multi/voldt-staging-merge.yml', import.meta.url);
    if (fs.existsSync(merge)) {
      assert.equal(read('voldt-staging-merge'), fs.readFileSync(merge, 'utf8'));
    }
    assert.equal(
      yaml.load(read('pr-update')).jobs.preview.uses,
      './.github/workflows/pr-preview-redeploy.yml',
    );
    for (const file of ['pr-update', 'pr-preview-redeploy', 'pr-close']) {
      assert.doesNotMatch(
        read(file),
        /listReviews|markPullRequestReadyForReview|requestReviewers|ready_for_review/,
      );
    }
    const f = fixture(t, read);
    f.reviews.push(
      { state: 'APPROVED', commit_id: sha, user: { login: 'unrelated-reviewer' } },
      { state: 'APPROVED', commit_id: 'b'.repeat(40), user: { login: 'previous-reviewer' } },
    );
    await f.gate();
    await f.deliver();
    assert.deepEqual(f.calls, ['push', 'verify', 'post']);
    assert.ok(f.comments[0].body.includes(sha));
    assert.ok(f.comments[0].body.includes('https://' + store + '/?preview_theme_id=123'));
    assert.equal(f.pr.draft, true);
  });
  it('deduplicates delivery, updating only that ID for a new revision', async (t) => {
    const f = fixture(t);
    await f.deliver();
    await f.deliver();
    assert.deepEqual(f.calls, ['push', 'verify', 'post', 'verify']);
    f.pr.head.sha = f.payload.client_payload.sha = 'b'.repeat(40);
    await f.deliver();
    assert.equal(f.themes.length, 1);
    assert.equal(f.records.length, 1);
    assert.equal(f.comments.length, 2);
  });
  it('follows the Euro 301 and 302 anonymously with only the scoped preview cookie', async (t) => {
    const f = fixture(t);
    const start = 'https://' + store + '/?preview_theme_id=123';
    const euro = 'https://voldt.eu/?preview_theme_id=123';
    f.respond = (url) => {
      if (url === start) return { status: 301, location: euro, cookies: ['preview_theme=store; Secure'] };
      if (url === euro)
        return {
          status: 302,
          location: '/',
          cookies: [
            'preview_theme=opaque%3D; Secure; HttpOnly; Domain=.voldt.eu; Path=/',
            'session=secret; Secure; Path=/',
            'preview_theme_id=invalid; Domain=eu; Path=/',
            'preview_theme_id=elsewhere; Path=/private',
            'preview_theme_id=stale; Max-Age=0',
            'preview_theme_id=past; Expires=Wed, 21 Oct 2015 07:28:00 GMT',
          ],
        };
      return { status: 200 };
    };
    await f.deliver();
    await f.deliver();
    const chain = [
      [start, {}],
      [euro, {}],
      ['https://voldt.eu/', { cookie: 'preview_theme=opaque%3D' }],
    ];
    assert.deepEqual(f.requests, [...chain, ...chain]);
    assert.equal(f.comments.length, 1);
    assert.ok(f.comments[0].body.includes(start));
    assert.ok(!f.comments[0].body.includes('opaque'));
    assert.equal(f.pr.draft, true);
  });
  it('renders the intended Euro theme only with the anonymous essential cookie from the 302', async (t) => {
    const f = fixture(t);
    const euro = 'https://voldt.eu/?preview_theme_id=123';
    const essential = '_shopify_essential=fixture%3D';
    f.respond = (url, cookie) => {
      if (url.includes(store)) return { status: 301, location: euro };
      if (url === euro)
        return { status: 302, location: '/', cookies: [essential + '; Secure; HttpOnly; Path=/'] };
      f.page = cookie === essential ? f.html : f.html.replace(':123 -->', ':456 -->');
      return { status: 200 };
    };
    await f.deliver();
    await f.deliver();
    assert.deepEqual(
      f.requests.map(([, headers]) => Boolean(headers.cookie)),
      [false, false, true, false, false, true],
    );
    assert.equal(f.comments.length, 1);
    assert.ok(!JSON.stringify([f.records, f.comments]).includes('fixture%3D'));
    assert.equal(f.pr.draft, true);
  });
  it('rejects essential cookies from the store or a foreign domain and never forwards them to the store', async (t) => {
    const f = fixture(t);
    const cookie = '_shopify_essential=fixture; Secure; Path=/';
    const responses = [
      { status: 301, location: '/next', cookies: [cookie, cookie + '; Domain=voldt.eu'] },
      { status: 302, location: 'https://voldt.eu/start' },
      {
        status: 302,
        location: '/check',
        cookies: [cookie + '; Domain=eu', cookie + '; Domain=other.example'],
      },
      { status: 302, location: 'https://' + store + '/end', cookies: [cookie + '; Domain=.voldt.eu'] },
      { status: 200 },
    ];
    f.respond = () => responses.shift();
    f.page = '<!-- euro:' + sha + ':456 -->';
    await assert.rejects(f.deliver(), /Signed-out preview failed/);
    assert.equal(f.requests.length, 5);
    assert.ok(f.requests.every(([, headers]) => !headers.cookie));
    assert.equal(f.comments.length, 0);
  });
  it('respects cookie path boundaries and removal during the anonymous session', async (t) => {
    const f = fixture(t);
    const responses = [
      { status: 301, location: 'https://voldt.eu/start' },
      { status: 302, location: '/preview-other', cookies: ['preview_theme_id=123; Path=/preview'] },
      { status: 303, location: '/preview/show' },
      { status: 308, location: '/preview/end', cookies: ['preview_theme_id=; Max-Age=0; Path=/preview'] },
      { status: 200 },
    ];
    f.respond = () => responses.shift();
    await f.deliver();
    assert.deepEqual(
      f.requests.map(([, headers]) => headers),
      [{}, {}, {}, { cookie: 'preview_theme_id=123' }, {}],
    );
  });
  it('blocks unsafe redirect destinations before making a request', async (t) => {
    const f = fixture(t);
    for (const location of [
      'http://voldt.eu/',
      '//voldt.eu.example/',
      'https://www.voldt.eu/',
      'https://voldt-norway.myshopify.com/',
      'https://user:secret@voldt.eu/',
      'https://voldt.eu:8443/',
      '/password',
      '/?preview_theme_id=456',
      '/?preview_theme_id=123#loop',
      'https://[bad',
      null,
    ]) {
      f.requests.length = 0;
      f.respond = () => ({ status: 302, location });
      await assert.rejects(f.deliver(), /^Error: Signed-out preview failed$/);
      assert.equal(f.requests.length, 1, location);
    }
    assert.equal(f.comments.length, 0);
  });
  it('checks later hops, detects loops and caps redirect chains', async (t) => {
    const f = fixture(t);
    for (const target of ['https://foreign.invalid/', 'https://' + store + '/?preview_theme_id=123']) {
      f.requests.length = 0;
      f.respond = () => ({ status: 301, location: f.requests.length === 1 ? 'https://voldt.eu/' : target });
      await assert.rejects(f.deliver(), /Signed-out/);
      assert.equal(f.requests.length, 2);
    }
    f.requests.length = 0;
    f.respond = () => ({ status: 307, location: '/hop' + f.requests.length });
    await assert.rejects(f.deliver(), /Signed-out/);
    assert.equal(f.requests.length, 6);
    assert.equal(f.comments.length, 0);
  });
  it('requires unambiguous theme and revision proof on the final 200, even after a redirect', async (t) => {
    const f = fixture(t);
    f.respond = (url) =>
      url.includes(store) ? { status: 302, location: 'https://voldt.eu/' } : { status: 200 };
    const proof = '<!-- euro:' + sha + ':123 -->';
    for (const page of [
      'no proof',
      proof.replace('123', '124'),
      proof.replace(sha, 'b'.repeat(40)),
      proof + proof.replace('123', '124'),
      '<form action="/password">' + proof,
    ]) {
      f.page = page;
      await assert.rejects(f.deliver(), /Signed-out/);
    }
    f.page = proof;
    f.respond = () => ({ status: 403 });
    await assert.rejects(f.deliver(), /Signed-out/);
    f.respond = () => {
      throw Error('private-cookie-value');
    };
    await assert.rejects(f.deliver(), /^Error: Signed-out preview failed$/);
    assert.equal(f.comments.length, 0);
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
  it('retries failed Linear writes without republishing or changing readiness', async (t) => {
    const f = fixture(t);
    f.fail = true;
    await assert.rejects(f.deliver(), /comment failed/);
    assert.equal(f.pr.draft, true);
    f.fail = false;
    await f.deliver();
    assert.deepEqual(f.calls, ['push', 'verify', 'post', 'verify', 'post']);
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
