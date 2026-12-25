import '../clear-git-env.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { pickPreviewUrlFromComment } from '../../src/qa/lib/preview-url.js';

// The rules of /redeploy on top of the job layout (see preview-jobs.test.js). Made-up stores and
// keys, a stand-in `shopify` command and a stand-in GitHub client only.

const load = (file) => yaml.load(readFileSync(join(process.cwd(), 'src', 'workflows', 'preview', file), 'utf8'));
const REDEPLOY = load('pr-preview-redeploy.yml');
const UPDATE = load('pr-update.yml');
const PREPARE = load('reusable-prepare-pr-preview.yml').jobs.prepare;
const PUBLISH = load('reusable-publish-pr-preview-store.yml').jobs.publish;
const COMMENT = load('reusable-comment-on-pr.yml').jobs.comment;
const CLOSE = load('pr-close.yml');

const json = (o) => JSON.stringify(o);
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const AsyncFunction = (async () => {}).constructor;
const require = createRequire(import.meta.url);
const tmp = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'climaybe-redeploy-'));
  tmp.push(d);
  return d;
};
after(() => tmp.forEach((d) => rmSync(d, { recursive: true, force: true })));

const stepOf = (job, name) => {
  const s = job?.steps?.find((x) => String(x.name).startsWith(name));
  assert.ok(s, `step "${name}"`);
  return s;
};

/** Value of a GitHub expression. Covers what these workflows use; unknown names are ''. */
function evaluate(text, ctx = {}) {
  const blank = (o) => new Proxy(o || {}, { get: (t, k) => (k in t ? (t[k] && typeof t[k] === 'object' && !Array.isArray(t[k]) ? blank(t[k]) : t[k]) : '') });
  const names = {
    needs: blank(ctx.needs), secrets: blank(ctx.secrets), matrix: blank(ctx.matrix), github: blank(ctx.github), inputs: blank(ctx.inputs), steps: blank(ctx.steps),
    format: (f, ...a) => f.replace(/\{(\d)\}/g, (_, i) => a[i]),
    startsWith: (s, p) => String(s).toLowerCase().startsWith(p.toLowerCase()),
    contains: (list, v) => list.includes(v),
    fromJSON: JSON.parse,
    cancelled: () => false,
  };
  const value = (code) => new Function(...Object.keys(names), `return (${code.replace(/\\/g, '\\\\').replace(/\.(\w+(?:-\w+)+)/g, '["$1"]')});`)(...Object.values(names));
  const t = String(text).trim();
  if (!t.includes('${{')) return value(t);
  const whole = /^\$\{\{((?:(?!\}\}).)*)\}\}$/s.exec(t);
  return whole ? value(whole[1]) : t.replace(/\$\{\{(.*?)\}\}/gs, (_, code) => value(code));
}
/** Does a job start? Without a status function in `if`, not after a job that failed or was skipped. */
const starts = (job, needs) => {
  const own = /\b(?:always|cancelled|failure|success)\(\)/.test(job.if || '');
  if (!own && [job.needs].flat().some((n) => needs[n].result !== 'success')) return false;
  return Boolean(evaluate(job.if ?? 'true', { needs }));
};
const envOf = (step, ctx) => Object.fromEntries(Object.entries(step.env || {}).map(([k, v]) => [k, String(evaluate(v, ctx))]));

/** Runs an actions/github-script step with the given env. */
async function runScript(step, env, { pr, comments = [], commits = [], commentBody = '/redeploy' } = {}) {
  const r = { outputs: {}, failed: [], created: [], updated: [], reactions: [] };
  const github = {
    // The API lists at most 250 commits of a PR, the oldest ones.
    paginate: async (method) => (method === github.rest.pulls.listCommits ? commits.slice(0, 250) : comments),
    rest: {
      git: {
        getCommit: async ({ commit_sha }) => {
          const i = commits.findIndex((c) => c.sha === commit_sha);
          if (i < 0) return { data: { sha: commit_sha, message: 'work', parents: [] } };
          const parents = commits[i].parents ?? (i ? [commits[i - 1].sha] : []);
          return { data: { sha: commit_sha, message: commits[i].commit.message, parents: parents.map((sha) => ({ sha })) } };
        },
      },
      repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: 'write' } }) },
      pulls: { get: async () => ({ data: pr }), listCommits() {} },
      reactions: { createForIssueComment: async (a) => r.reactions.push(a.content) },
      issues: {
        listComments() {},
        createComment: async (a) => r.created.push(a.body),
        updateComment: async (a) => r.updated.push([a.comment_id, a.body]),
        deleteComment: async () => {},
      },
    },
  };
  const core = { info() {}, notice() {}, warning() {}, setOutput: (k, v) => { r.outputs[k] = v; }, setFailed: (m) => r.failed.push(String(m)) };
  const context = {
    repo: { owner: 'o', repo: 'r' },
    issue: { number: 7 },
    ref: 'refs/heads/main',
    payload: { comment: { id: 1, body: commentBody, author_association: 'MEMBER', user: { login: 'someone' } } },
  };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    await new AsyncFunction('github', 'context', 'core', 'require', step.with.script)(github, context, core, require);
  } finally {
    for (const k of Object.keys(env)) if (k in saved) process.env[k] = saved[k]; else delete process.env[k];
  }
  return r;
}

/** Runs a shell step; outputs also has multi-line values. */
function runShell(step, env, { dir = tempDir(), cwd = dir, path = process.env.PATH } = {}) {
  const out = join(dir, 'step-output');
  writeFileSync(out, '');
  const r = spawnSync('bash', ['-e', '-c', step.run], { cwd, encoding: 'utf8', env: { PATH: path, HOME: dir, RUNNER_TEMP: dir, GITHUB_OUTPUT: out, ...env } });
  const outputs = {};
  const lines = readFileSync(out, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const multi = /^(\w+)<<(\w+)$/.exec(lines[i]);
    if (multi) {
      const end = lines.indexOf(multi[2], i);
      outputs[multi[1]] = lines.slice(i + 1, end).join('\n');
      i = end;
    } else if (/^\w+=/.test(lines[i])) outputs[lines[i].slice(0, lines[i].indexOf('='))] = lines[i].slice(lines[i].indexOf('=') + 1);
  }
  return { status: r.status, log: `${r.stdout}${r.stderr}`, outputs };
}

const CONFIG = (...aliases) => json({ stores: Object.fromEntries(aliases.map((a) => [a, `${a}.myshopify.com`])), default_store: `${aliases[0]}.myshopify.com` });

/** The stores that prepare resolves from a config of the base commit. */
function resolveStores(config, headRef = 'feature') {
  const dir = tempDir();
  mkdirSync(join(dir, 'climaybe-base'));
  writeFileSync(join(dir, 'climaybe-base', 'climaybe.config.json'), config);
  const r = runShell(stepOf(PREPARE, 'Resolve preview store targets'), { HEAD_REF: headRef, BASE_REF: 'main', STORE_MODE: 'branch', STORE_ALIAS: '' }, { dir });
  assert.strictEqual(r.status, 0, r.log);
  return { ...r.outputs, targets: JSON.parse(r.outputs.preview_targets_json) };
}

describe('/redeploy: one fixed commit of an open PR of this repository', () => {
  const gate = async (over = {}) => {
    const pr = { number: 7, state: 'open', head: { sha: A, ref: 'feature', repo: { full_name: 'o/r' } }, base: { sha: B, ref: 'main' }, ...over };
    const first = await runScript(stepOf(REDEPLOY.jobs.gate, 'Gate /redeploy'), {}, { pr });
    const steps = { gate: { outputs: first.outputs }, target: { outputs: {} } };
    let second = { created: [], failed: [] };
    const step = REDEPLOY.jobs.gate.steps[1];
    if (step && evaluate(step.if, { steps })) {
      second = await runScript(step, envOf(step, { steps }), { pr });
      steps.target.outputs = second.outputs;
    }
    const outputs = Object.fromEntries(Object.entries(REDEPLOY.jobs.gate.outputs).map(([k, v]) => [k, evaluate(v, { steps })]));
    return { outputs, created: [...first.created, ...second.created], failed: second.failed };
  };

  it('prepares draft opens and pushes, skips forks and does not upload on ready', () => {
    const actions = UPDATE.on.pull_request.types;
    for (const action of ['opened', 'synchronize']) {
      assert.ok(actions.includes(action));
      const event = { action, pull_request: { draft: true, head: { repo: { full_name: 'o/r' } } } };
      assert.equal(evaluate(UPDATE.jobs.prepare.if, { github: { event, repository: 'o/r' } }), true);
      assert.equal(evaluate(UPDATE.jobs.prepare.if, { github: { event, repository: 'fork/r' } }), false);
    }
    assert.ok(!actions.includes('ready_for_review'));
  });

  it('an open PR passes; every later job gets the same commit', async () => {
    const { outputs, failed } = await gate({ draft: true });
    assert.deepStrictEqual([outputs.allowed, outputs.head_sha, outputs.base_sha, failed], ['true', A, B, []]);
    const needs = { gate: { outputs } };
    assert.strictEqual(evaluate(REDEPLOY.jobs.prepare.with.head_sha, { needs }), A);
    assert.strictEqual(evaluate(REDEPLOY.jobs['comment-on-pr'].with.head_sha, { needs }), A);
    assert.strictEqual(stepOf(PREPARE, 'Check out the PR').with.ref, '${{ inputs.head_sha }}');
  });

  it('a closed PR is refused with a short answer', async () => {
    const { outputs, created } = await gate({ state: 'closed' });
    assert.strictEqual(outputs.allowed, 'false');
    assert.deepStrictEqual(created, ['⚠️ `/redeploy` only supports open pull requests.']);
  });

  it('a PR of another repository is refused', async () => {
    for (const repo of [{ full_name: 'x/r' }, null]) assert.strictEqual((await gate({ head: { sha: A, ref: 'feature', repo } })).outputs.allowed, 'false');
  });

  it('a head that is not a full commit id is refused, and the run fails', async () => {
    for (const sha of ['', 'abc1234', 'main', `${A}0`, `${A}\n`]) {
      const { outputs, failed } = await gate({ head: { sha, ref: 'feature', repo: { full_name: 'o/r' } } });
      assert.strictEqual(outputs.allowed, 'false', json(sha));
      assert.strictEqual(failed.length, 1);
    }
  });
});

describe('/redeploy: one at a time per PR', () => {
  const group = (body, { number = 7, run_id = 100, association = 'MEMBER', pull = {} } = {}) =>
    evaluate(REDEPLOY.concurrency?.group ?? "'none'", { github: { run_id, event: { issue: { number, pull_request: pull }, comment: { body, author_association: association } } } });

  it('every form of the command on one PR shares a group; another PR has its own', () => {
    for (const body of ['/redeploy', '/redeploy please', '/redeploy\nthanks', '/redeploy\r\nthanks', '/redeploy\tnow', '/Redeploy now']) assert.strictEqual(group(body), 'pr-preview-redeploy-7', json(body));
    assert.strictEqual(group('/redeploy', { number: 8 }), 'pr-preview-redeploy-8');
  });

  it('every other comment has a group of its own, so it neither cancels nor waits', () => {
    for (const body of ['hello', 'please /redeploy', '/redeployment notes', '/redeploy-later', '']) {
      assert.strictEqual(group(body, { run_id: 1 }), 'pr-preview-redeploy-other-1', json(body));
      assert.strictEqual(group(body, { run_id: 2 }), 'pr-preview-redeploy-other-2', json(body));
    }
    assert.strictEqual(group('/redeploy', { association: 'NONE', run_id: 3 }), 'pr-preview-redeploy-other-3');
    assert.strictEqual(group('/redeploy', { pull: null, run_id: 4 }), 'pr-preview-redeploy-other-4');
    assert.strictEqual(REDEPLOY.concurrency['cancel-in-progress'], false);
  });

  it('a PR update and /redeploy never push to the same theme at the same time', () => {
    const matrix = { alias: 'store-a' };
    const a = UPDATE.jobs.publish.concurrency;
    const b = REDEPLOY.jobs.publish.concurrency;
    assert.strictEqual(evaluate(a.group, { matrix, github: { event: { pull_request: { number: 7 } } } }), 'pr-preview-theme-7-store-a');
    assert.strictEqual(evaluate(b.group, { matrix, needs: { gate: { outputs: { pr_number: '7' } } } }), 'pr-preview-theme-7-store-a');
    assert.deepStrictEqual([a['cancel-in-progress'], b['cancel-in-progress']], [false, false]);
  });
});

describe('/redeploy: the check before the push', () => {
  const URL_B = { SHOPIFY_STORE_URL_STORE_B: 'https://store-b.myshopify.com' };
  const DEFAULTS = { SHOPIFY_STORE_URL: 'https://store-a.myshopify.com', SHOPIFY_THEME_ACCESS_TOKEN: 'fake-default', SHOP_ACCESS_TOKEN: 'fake-legacy' };
  const APP = { SHOP_CLIENT_ID: 'fake-id', SHOP_CLIENT_SECRET: 'fake-secret' };
  const check = async (secrets, { config = CONFIG('store-a', 'store-b'), headRef = 'staging-store-b', pr = { state: 'open', head: { sha: A } } } = {}) => {
    const prepared = resolveStores(config, headRef);
    const step = stepOf(REDEPLOY.jobs['check-store'], 'Check the head commit');
    const matrix = prepared.targets.at(-1);
    const env = envOf(step, { secrets, matrix, needs: { gate: { outputs: { pr_number: '7', head_sha: A } }, prepare: { outputs: prepared } } });
    for (const v of Object.values(secrets)) assert.ok(!Object.values(env).some((e) => e.includes(v)), 'no value of a secret in this job');
    return runScript(step, env, { pr });
  };

  it('a multi-store repository needs the secrets of the store; the default ones do not count', async () => {
    for (const headRef of ['staging-store-b', 'feature']) {
      const none = await check(DEFAULTS, { headRef });
      assert.match(none.failed[0], /SHOPIFY_STORE_URL_STORE_B, SHOPIFY_THEME_ACCESS_TOKEN_STORE_B/);
      assert.match((await check({ ...DEFAULTS, ...APP }, { headRef })).failed[0], /SHOPIFY_STORE_URL_STORE_B\./);
      assert.match((await check({ ...DEFAULTS, ...URL_B }, { headRef })).failed[0], /^Not set for this store: SHOPIFY_THEME_ACCESS_TOKEN_STORE_B/);
      assert.match((await check({ ...DEFAULTS, ...URL_B, SHOP_CLIENT_ID: 'fake-id' }, { headRef })).failed[0], /SHOPIFY_THEME_ACCESS_TOKEN_STORE_B/);
      for (const own of [APP, { SHOPIFY_THEME_ACCESS_TOKEN_STORE_B: 'fake-b' }]) assert.deepStrictEqual((await check({ ...DEFAULTS, ...URL_B, ...own }, { headRef })).failed, []);
    }
  });

  it('a repository with one store keeps the unscoped names', async () => {
    assert.deepStrictEqual((await check(DEFAULTS, { config: CONFIG('store-a'), headRef: 'feature' })).failed, []);
  });

  it('only a clear "false" counts as one store', async () => {
    const step = stepOf(REDEPLOY.jobs['check-store'], 'Check the head commit');
    const failed = async (MULTI_STORE) => {
      const env = { PR_NUMBER: '7', HEAD_SHA: A, ALIAS_SECRET: 'STORE_B', MULTI_STORE, HAS_STORE_URL: 'false', HAS_STORE_TOKEN: 'false', HAS_APP: 'false' };
      return (await runScript(step, env, { pr: { state: 'open', head: { sha: A } } })).failed.length;
    };
    assert.strictEqual(await failed('false'), 0);
    for (const v of ['true', '', 'undefined', 'False', '0']) assert.strictEqual(await failed(v), 1, json(v));
    assert.strictEqual(step.env.MULTI_STORE, '${{ needs.prepare.outputs.multi_store }}');
    assert.deepStrictEqual([resolveStores(CONFIG('store-a')).multi_store, resolveStores(CONFIG('store-a', 'store-b')).multi_store], ['false', 'true']);
  });

  it('publish runs after this check, and not for a commit that is no longer the head', async () => {
    const secrets = { ...URL_B, ...APP };
    assert.deepStrictEqual((await check(secrets)).outputs, {});
    for (const pr of [{ state: 'open', head: { sha: B } }, { state: 'closed', head: { sha: A } }]) assert.deepStrictEqual((await check(secrets, { pr })).outputs, { superseded: 'true' });
    assert.ok(REDEPLOY.jobs.publish.needs.includes('check-store'));
    assert.doesNotMatch(REDEPLOY.jobs.publish.if, /always|cancelled|failure/, 'not after a failed check');
    const runs = (superseded) => evaluate(REDEPLOY.jobs.publish.if, { needs: { prepare: { outputs: { theme: 'true' } }, 'check-store': { outputs: { superseded } } } });
    assert.deepStrictEqual([runs(''), runs('true')], [true, false]);
  });
});

describe('preview theme: the answers of the store are checked', () => {
  const NAME = 'climaybe-pr-7-store-a';
  const theme = (id, role, name = NAME) => ({ id, name, role });
  const LIVE = theme('1', 'live', 'shop');
  const push = (list, pushed = { theme: theme('42', 'unpublished') }, exit = 0) => {
    const dir = tempDir();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(dir, 'list'), typeof list === 'string' ? list : json(list));
    writeFileSync(join(dir, 'push'), typeof pushed === 'string' ? pushed : JSON.stringify(pushed, null, 2));
    writeFileSync(join(bin, 'shopify'), `#!/bin/sh\necho "$@" >> "${dir}/calls"\ncat "${dir}/$2"\nif [ "$2" = push ]; then exit ${exit}; fi\n`);
    chmodSync(join(bin, 'shopify'), 0o755);
    const r = runShell(stepOf(PUBLISH, 'Push unpublished preview theme'), {
      SHOPIFY_STORE_URL: 'https://store-a.myshopify.com', SHOPIFY_THEME_ACCESS_TOKEN: 'fake-key', PR_NUMBER: '7', STORE_ALIAS: 'store-a',
    }, { dir, path: `${bin}:${process.env.PATH}` });
    const call = (readFileSync(join(dir, 'calls'), 'utf8').match(/^theme push.*/m) || [''])[0];
    if (r.status !== 0) return { ...r, call };
    const step = stepOf(PUBLISH, 'Check the pushed theme');
    const checked = runShell(step, envOf(step, { steps: { push: { outputs: r.outputs } } }));
    return { status: r.status, log: r.log, call, checked: checked.status, id: checked.outputs.theme_id };
  };

  it('reuses only an unpublished theme with the exact name (both list formats)', () => {
    for (const wrap of [(x) => x, (x) => ({ themes: x })]) {
      const r = push(wrap([LIVE, theme('41', 'unpublished', `${NAME}-x`), theme('42', 'unpublished')]));
      assert.match(r.call, / --theme 42 --json$/);
      assert.deepStrictEqual([r.checked, r.id], [0, '42']);
    }
    for (const role of ['live', 'main', 'development', 'demo']) {
      const refused = push({ themes: [LIVE, theme('41', role)] });
      assert.notEqual(refused.status, 0);
      assert.equal(refused.call, '');
      assert.equal(refused.outputs.problem, 'role');
    }
  });

  it('reports exhausted theme capacity without deleting anything', () => {
    const r = push([], 'You have reached the theme limit', 1);
    assert.notEqual(r.status, 0);
    assert.equal(r.outputs.problem, 'limit');
    assert.doesNotMatch(stepOf(PUBLISH, 'Push unpublished').run, /theme delete/);
  });

  it('an answer that is no valid theme list: nothing is reused, created or pushed', () => {
    const bad = [
      '', 'null', '{}', '"x"', '<html>busy</html>', '{"themes":null}', '{"error":"x"}', '[] []', { themes: {} }, { themes: ['x'] },
      { themes: [{ name: NAME, role: 'unpublished' }] }, { themes: [{ id: '42', role: 'unpublished' }] }, { themes: [{ id: '42', name: NAME }] },
      { themes: [LIVE, theme('4x', 'unpublished')] }, { themes: [theme('1', 'unpublished'), LIVE] }, { environments: [{ environment: 'a', error: 'x' }] },
    ];
    for (const list of bad) {
      const r = push(list);
      assert.notStrictEqual(r.status, 0, json(list));
      assert.match(r.log, /no valid list of themes/, json(list));
      assert.strictEqual(r.call, '', json(list));
    }
  });

  it('after the push: id, name and role must be those of the expected theme, else no link', () => {
    const reuse = { themes: [LIVE, theme('42', 'unpublished')] };
    const create = { themes: [LIVE] };
    assert.strictEqual(push(create, { theme: theme(77, 'unpublished') }).id, '77');
    for (const [list, pushed] of [
      [reuse, theme('43', 'unpublished')], [reuse, theme('42', 'live')], [reuse, theme('42', 'development')], [create, theme('1', 'live', 'shop')],
      [create, theme('77', 'main')], [create, { id: '77', name: NAME }], [create, theme('77', 'unpublished', 'other')], [create, theme('gid', 'unpublished')],
    ]) {
      // A stray number after "id" must not count as the theme id.
      const r = push(list, json({ theme: pushed, other: { id: 5 } }));
      assert.notStrictEqual(r.checked ?? r.status, 0, json(pushed));
      assert.strictEqual(r.id, undefined);
    }
    assert.strictEqual(PUBLISH.outputs.theme_id, '${{ steps.check.outputs.theme_id }}');
    assert.strictEqual(stepOf(PUBLISH, 'Write preview fragment').env.THEME_ID, '${{ steps.check.outputs.theme_id }}');
  });
});

describe('preview comment', () => {
  const FRAGMENT = { alias: 'store-a', theme_id: '42', store_host: 'store-a.myshopify.com' };
  const bot = (id, body) => ({ id, body: `<!-- climaybe-preview-comment -->\n${body}`, user: { type: 'Bot' } });
  /** The comment job: the head is read first, then the comment is written. */
  const comment = async ({ sites = {}, checks = {}, head = A, prState = 'open', commits = [], fragments = [FRAGMENT], reason = '', runId = 100, attempt = 1, comments = [bot(5, 'old')] } = {}) => {
    const dir = tempDir();
    for (const f of fragments) {
      mkdirSync(join(dir, 'preview-fragments'), { recursive: true });
      writeFileSync(join(dir, 'preview-fragments', `fragment-${f.alias}.json`), json(f));
    }
    const ctx = {
      needs: { verify: { outputs: { checks: json(checks) } } },
      inputs: { preview_sites: json(sites), head_sha: A, head_ref: 'feature', pr_number: '7', use_preview_fragments: 'true', failure_reason: reason },
      github: { run_id: runId, run_attempt: attempt, server_url: 'https://github.example', repository: 'o/r' },
      steps: {},
    };
    const first = COMMENT.steps.find((s) => s.id === 'head');
    const outputs = {};
    if (first) ctx.steps.head = { outputs: (await runScript(first, envOf(first, ctx), { pr: { state: prState, head: { sha: head } }, commits })).outputs };
    const step = stepOf(COMMENT, 'Post preview comment');
    let r = { created: [], updated: [], failed: [] };
    if (!step.if || evaluate(step.if, ctx)) {
      r = await runScript(step, { ...envOf(step, ctx), RUNNER_TEMP: dir }, { comments });
      ctx.steps.comment = { outputs: r.outputs };
    }
    outputs.superseded = String(evaluate(COMMENT.outputs?.superseded ?? "'none'", ctx));
    return { ...r, outputs };
  };

  it('is left as it is when the PR has a newer commit', async () => {
    for (const reason of ['', 'The theme could not be published.']) {
      const r = await comment({ head: B, reason });
      assert.deepStrictEqual([r.created, r.updated, r.outputs.superseded], [[], [], 'true']);
    }
    const same = await comment();
    assert.deepStrictEqual([same.updated[0][0], same.outputs.superseded, same.failed], [5, 'false', []]);
    assert.match(same.updated[0][1], /store-a\.myshopify\.com\?preview_theme_id=42/);
  });

  it('is left as it is when the PR was closed', async () => {
    for (const reason of ['', 'The theme could not be published.']) {
      const r = await comment({ prState: 'closed', reason });
      assert.deepStrictEqual([r.created, r.updated, r.failed, r.outputs.superseded], [[], [], [], 'true']);
    }
  });

  it('serializes comment creation for manual and automatic uploads', () => {
    assert.equal(COMMENT.concurrency, 'pr-preview-comment-${{ inputs.pr_number }}');
    assert.equal(UPDATE.jobs['comment-on-pr'].uses, REDEPLOY.jobs['comment-on-pr'].uses);
  });

  it('a failure of an old run that was started again does not replace the result of a newer run', async () => {
    const newer = (await comment({ runId: 200 })).updated[0][1];
    const r = await comment({ runId: 100, attempt: 2, reason: 'An old run was started again.', comments: [bot(5, newer)] });
    assert.deepStrictEqual([r.created, r.updated, r.outputs.superseded], [[], [], 'true']);
  });

  it('is left as it is when a newer run wrote it, for a result and for a failure', async () => {
    const newer = (await comment({ runId: 200 })).updated[0][1];
    for (const reason of ['', 'The theme could not be published.']) {
      const r = await comment({ runId: 100, reason, comments: [bot(5, newer)] });
      assert.deepStrictEqual([r.created, r.updated, r.outputs.superseded], [[], [], 'true']);
    }
    assert.strictEqual((await comment({ runId: 300, comments: [bot(5, newer)] })).updated.length, 1);
    assert.strictEqual((await comment({ runId: 100, attempt: 2, comments: [bot(5, newer)] })).updated.length, 1, 'a run started again');
  });

  it('retains the last good link on build and upload failures but never hands it to QA for a failed head', async () => {
    const good = (await comment({ comments: [] })).created[0].replaceAll(A, B);
    for (const [fragments, reason, message] of [
      [[], 'The theme build failed.', /theme build failed/],
      [[{ alias: 'store-a', problem: 'upload' }], '', /may be incomplete/],
    ]) {
      const r = await comment({ fragments, reason, comments: [bot(5, good)] });
      assert.equal(r.failed.length, 1);
      const body = r.updated[0][1];
      assert.match(body, message);
      assert.ok(body.includes('climaybe-preview-sha:' + B));
      assert.ok(body.includes(A.slice(0, 12)) && !body.includes(A));
      assert.match(body, /Open the run/);
      assert.match(body, /store-a preview/);
      assert.doesNotMatch(body, /climaybe-preview-url/);
      assert.equal(pickPreviewUrlFromComment(body, { headSha: A }), null);
    }
  });
  it('reports the first failure without a preview link and preserves per-store status', async () => {
    const sites = { 'store-a': [], 'store-b': [] };
    const limited = { alias: 'store-b', problem: 'limit' };
    const first = (await comment({ fragments: [limited], comments: [] })).created[0];
    assert.match(first, /No preview has been published/);
    assert.match(first, /no free theme slot/);
    assert.doesNotMatch(first, /preview_theme_id|climaybe-preview-sha/);
    const good = (await comment({ comments: [], fragments: [FRAGMENT, { ...FRAGMENT, alias: 'store-b' }] })).created[0].replaceAll(A, B);
    const partial = await comment({ sites, comments: [bot(5, good)], fragments: [FRAGMENT, limited] });
    const body = partial.updated[0][1];
    assert.match(body, /store-a preview/);
    assert.match(body, /store-b preview/);
    assert.ok(body.includes(B.slice(0, 12)));
    assert.equal(pickPreviewUrlFromComment(body, { headSha: A, storeAlias: 'store-b' }), null);
  });
  it('only general store links end in preview and a password is informational', async () => {
    const look_here = { links: [{ label: 'Product preview', path: '/products/item' }] };
    const r = await comment({ comments: [], fragments: [{ ...FRAGMENT, look_here }], checks: { 'store-a': 'password' } });
    assert.deepEqual(r.failed, []);
    assert.match(r.created[0], /store asks for a password/);
    assert.deepEqual([...r.created[0].matchAll(/\[([^\]]*preview)\]\(/gi)].map(m => m[1]), ['store-a preview']);
  });
});

describe('/redeploy: a failure is written and keeps the run red', () => {
  const state = (over = {}) => ({
    gate: { result: 'success', outputs: { allowed: 'true' } },
    prepare: { result: 'success', outputs: { theme: 'true' } },
    'check-store': { result: 'success', outputs: {} },
    publish: { result: 'success', outputs: {} },
    'comment-on-pr': { result: 'success', outputs: { superseded: 'false' } },
    ...over,
  });
  const failed = { result: 'failure', outputs: {} };
  const skipped = { result: 'skipped', outputs: {} };
  const CASES = {
    'theme build failed': { prepare: { result: 'failure', outputs: { theme: 'true', prepared: 'true' } }, 'check-store': skipped, publish: skipped },
    'could not be prepared': { prepare: failed, 'check-store': skipped, publish: skipped },
    'no climaybe.config.json': { prepare: { result: 'success', outputs: { theme: 'false' } }, 'check-store': skipped, publish: skipped },
    'secrets of a store are not set': { 'check-store': failed, publish: skipped },
    'could not be published': { publish: failed },
  };
  const reason = (needs) => evaluate(REDEPLOY.jobs['comment-on-pr'].with.failure_reason ?? "'none'", { needs });
  const acknowledge = (needs, pr) => {
    const step = stepOf(REDEPLOY.jobs.acknowledge, 'React to /redeploy');
    const filled = { ...step, with: { script: step.with.script.replace(/\$\{\{(.*?)\}\}/g, (_, code) => evaluate(code, { needs })) } };
    return runScript(filled, envOf(step, { needs }), { pr });
  };

  it('each failing job gives a status and a failed run', async () => {
    for (const [text, over] of Object.entries(CASES)) {
      const needs = state({ ...over, 'comment-on-pr': failed });
      for (const id of ['comment-on-pr', 'acknowledge']) assert.strictEqual(starts(REDEPLOY.jobs[id], needs), true, `${id}: ${text}`);
      assert.ok(reason(needs).includes(text), text);
      const r = await acknowledge(needs);
      assert.deepStrictEqual([r.reactions, r.failed.length], [['confused'], 1], text);
    }
    for (const id of ['comment-on-pr', 'acknowledge']) for (const n of ['prepare', 'check-store', 'publish']) assert.ok(REDEPLOY.jobs[id].needs.includes(n), `${id} needs ${n}`);
  });

  it('a PR update writes a status when the theme could not be prepared or built, and only then', () => {
    const job = UPDATE.jobs['comment-on-pr'];
    const at = (needs) => [starts(job, needs), evaluate(job.with.failure_reason, { needs })];
    const published = { result: 'success', outputs: { theme_id: '42' } };
    const built = { result: 'failure', outputs: { theme: 'true', prepared: 'true' } };
    const broken = at({ prepare: built, publish: skipped });
    assert.strictEqual(broken[0], true);
    assert.match(broken[1], /^The theme build failed \(npm ci or climaybe build\)\. Nothing was published\.$/);
    const other = at({ prepare: failed, publish: skipped });
    assert.strictEqual(other[0], true);
    assert.match(other[1], /could not be prepared or built/);
    for (const [prepare, publish, runs] of [
      [{ result: 'success', outputs: { theme: 'true', prepared: 'true' } }, published, true],
      [{ result: 'success', outputs: { theme: 'true', prepared: 'true' } }, { ...published, result: 'failure' }, true],
      [{ result: 'success', outputs: { theme: 'false' } }, skipped, false],
    ]) assert.deepStrictEqual(at({ prepare, publish }), [runs, '']);
    assert.strictEqual(at({ prepare: skipped, publish: skipped })[0], false, 'a skipped run');
    const late = at({ prepare: { ...built, result: 'cancelled' }, publish: skipped });
    assert.strictEqual(late[0], true, 'the build ran into its time limit');
    assert.match(late[1], /^The theme build failed/);
  });

  it('a good run has no status text and gets the rocket; a refused command writes nothing', async () => {
    assert.strictEqual(reason(state()), '');
    const r = await acknowledge(state());
    assert.deepStrictEqual([r.reactions, r.failed], [['rocket'], []]);
    const refused = state({ gate: { result: 'success', outputs: { allowed: 'false' } } });
    for (const id of ['comment-on-pr', 'acknowledge']) assert.strictEqual(evaluate(REDEPLOY.jobs[id].if, { needs: refused }), false, id);
  });

  it('a newer commit: confused reaction and a short note; a closed PR or a newer run: nothing', async () => {
    const taken = { result: 'success', outputs: { superseded: 'true' } };
    const states = {
      'check-store': state({ 'check-store': taken, publish: skipped, 'comment-on-pr': skipped }),
      publish: state({ publish: taken, 'comment-on-pr': skipped }),
      'comment-on-pr': state({ 'comment-on-pr': taken }),
    };
    for (const [at, needs] of Object.entries(states)) {
      needs.gate.outputs = { allowed: 'true', pr_number: '7', head_sha: A };
      if (at !== 'comment-on-pr') assert.strictEqual(starts(REDEPLOY.jobs['comment-on-pr'], needs), false, at);
      assert.strictEqual(starts(REDEPLOY.jobs.acknowledge, needs), true, at);
      const note = await acknowledge(needs, { state: 'open', draft: true, head: { sha: B } });
      assert.deepStrictEqual([note.reactions, note.created.length, note.failed], [['confused'], 1, []], at);
      assert.match(note.created[0], /newer commit .*comment `\/redeploy` again\.$/);
      assert.ok(note.created[0].includes(A) && !note.created[0].includes('climaybe-preview-comment'));
      for (const pr of [{ state: 'closed', head: { sha: B } }, { state: 'open', head: { sha: A } }]) {
        const r = await acknowledge(needs, pr);
        assert.deepStrictEqual([r.reactions, r.created, r.failed], [[], [], []], at);
      }
    }
  });
});

describe('"Re-run failed jobs" of an old run', () => {
  const step = stepOf(PUBLISH, 'Check that this run is current');
  const WHERE = { 'pr-update.yml': UPDATE, 'pr-preview-redeploy.yml': REDEPLOY };

  it('publish refuses results of an earlier attempt, before it does anything else', () => {
    assert.strictEqual(PUBLISH.steps[0], step);
    assert.ok(!step.if && !step['continue-on-error']);
    const at = (checked, attempt) => {
      const ctx = { inputs: { checked_attempt: checked, how_to_repeat: 'comment /redeploy again' }, github: { run_attempt: attempt } };
      return runShell(step, envOf(step, ctx));
    };
    for (const [checked, attempt] of [['1', 1], ['2', 2]]) assert.strictEqual(at(checked, attempt).status, 0);
    for (const [checked, attempt] of [['1', 2], ['2', 3], ['', 1], ['', '']]) {
      const r = at(checked, attempt);
      assert.strictEqual(r.status, 1, `${checked}/${attempt}`);
      assert.match(r.log, /::error title=Old run::.*Nothing is published: comment \/redeploy again\./);
    }
  });

  it('the attempt comes from the job that chose the commit', () => {
    assert.strictEqual(REDEPLOY.jobs['check-store'].outputs.attempt, '${{ github.run_attempt }}');
    assert.strictEqual(PREPARE.outputs.attempt, '${{ github.run_attempt }}');
    assert.strictEqual(REDEPLOY.jobs.publish.with.checked_attempt, '${{ needs.check-store.outputs.attempt }}');
    assert.strictEqual(UPDATE.jobs.publish.with.checked_attempt, '${{ needs.prepare.outputs.attempt }}');
    assert.strictEqual(REDEPLOY.jobs.publish.with.how_to_repeat, 'comment /redeploy again');
    assert.strictEqual(UPDATE.jobs.publish.with.how_to_repeat, 're-run all jobs');
    for (const [f, wf] of Object.entries(WHERE)) assert.ok(!wf.jobs.publish['continue-on-error'], f);
  });

  it('/redeploy says so in the comment; a comment job alone can be started again', () => {
    const reason = (publish) => evaluate(REDEPLOY.jobs['comment-on-pr'].with.failure_reason, {
      github: { run_attempt: 2 },
      needs: { prepare: { result: 'success', outputs: { theme: 'true' } }, 'check-store': { result: 'success', outputs: { attempt: '1' } }, publish: { result: publish, outputs: {} } },
    });
    assert.strictEqual(reason('failure'), 'An old run was started again. Nothing was published.');
    assert.strictEqual(reason('success'), '');
  });
});

describe('right before the push: the PR is open and has no newer commit', () => {
  const step = stepOf(PUBLISH, 'Check that the PR is open');
  const commit = (sha, message) => ({ sha, commit: { message } });
  const BUILT = 'chore(assets): update compiled javascript and css';
  const at = (pr, commits) => runScript(step, { PR_NUMBER: '7', HEAD_SHA: A }, { pr: { number: 7, ...pr }, commits });

  it('only then is anything pushed', async () => {
    assert.deepStrictEqual((await at({ state: 'open', head: { sha: A } })).outputs, { current: 'true' });
    assert.deepStrictEqual((await at({ state: 'closed', head: { sha: A } })).outputs, { superseded: 'true' });
    assert.deepStrictEqual((await at({ state: 'open', head: { sha: B } }, [commit(A, 'x'), commit(B, 'y')])).outputs, { superseded: 'true' });
    const names = PUBLISH.steps.map((s) => s.name);
    const i = PUBLISH.steps.indexOf(step);
    assert.match(names[i + 1], /^Push unpublished preview theme/);
    for (const s of PUBLISH.steps.slice(i + 1)) assert.strictEqual(s.if,
      (s.name.includes('fragment') ? '!cancelled() && ' : '') + "steps.pr.outputs.current == 'true'", s.name);
    assert.ok(!step.if && !step['continue-on-error']);
    assert.deepStrictEqual(step.env, { PR_NUMBER: '${{ inputs.pr_number }}', HEAD_SHA: '${{ inputs.head_sha }}' });
    assert.strictEqual(UPDATE.jobs.publish.with.head_sha, UPDATE.jobs.prepare.with.head_sha);
    assert.strictEqual(REDEPLOY.jobs.publish.with.head_sha, REDEPLOY.jobs.prepare.with.head_sha);
  });

  it('a commit with compiled files that the build adds to a long-lived branch is not a newer one', async () => {
    const C = 'c'.repeat(40);
    const newest = async (commits, head = B) => (await at({ state: 'open', head: { sha: head } }, commits)).outputs.current === 'true';
    assert.strictEqual(await newest([commit(C, 'x'), commit(A, 'y'), commit(B, `${BUILT}\n`)]), true);
    assert.strictEqual(await newest([commit(A, 'y'), commit(C, 'work'), commit(B, BUILT)]), false);
    assert.strictEqual(await newest([commit(A, 'y'), commit(B, `${BUILT} and more`)]), false);
    assert.strictEqual(await newest([commit(C, 'x'), commit(B, BUILT)]), false, 'the commit is no longer in the PR');
    assert.strictEqual(await newest([commit(A, 'y'), commit(C, BUILT), commit(B, BUILT)]), true, 'two builds');
    assert.strictEqual(await newest([commit(C, 'x'), commit(A, 'y'), { ...commit(B, BUILT), parents: [A, C] }]), false, 'a merge is not a build');
    const build = readFileSync(join(process.cwd(), 'src/workflows/build/reusable-build.yml'), 'utf8');
    assert.ok(build.includes(`MESSAGE="${BUILT}"`) && build.includes('git commit -m "$MESSAGE"'), 'the message of the branch build');
  });

  it('works on a PR with more than 250 commits', async () => {
    const old = Array.from({ length: 300 }, (_, i) => commit(String(i).padStart(40, '0'), 'work'));
    const outputs = async (...last) => (await at({ state: 'open', head: { sha: B } }, [...old, ...last])).outputs;
    assert.deepStrictEqual(await outputs(commit(A, 'y'), commit(B, BUILT)), { current: 'true' });
    assert.deepStrictEqual(await outputs(commit(A, 'y'), commit(B, 'work')), { superseded: 'true' });
  });

  it('every job that asks may read a commit, also through its caller', () => {
    const jobs = { publish: PUBLISH, comment: COMMENT, 'check-store': REDEPLOY.jobs['check-store'] };
    for (const [name, job] of Object.entries(jobs)) assert.strictEqual(job.permissions.contents, 'read', name);
    for (const wf of [UPDATE, REDEPLOY]) for (const name of ['publish', 'comment-on-pr']) assert.strictEqual(wf.jobs[name].permissions.contents, 'read', name);
  });

  it('the three places that ask have the same text', () => {
    const block = (s) => /\/\/ newest-head:start[\s\S]*\/\/ newest-head:end/.exec(s.with.script)?.[0];
    const texts = [step, stepOf(REDEPLOY.jobs['check-store'], 'Check the head commit'), stepOf(COMMENT, 'Read the current head')].map(block);
    assert.ok(texts[0]);
    assert.strictEqual(new Set(texts).size, 1);
  });

  it('closing the PR waits for a push to the same theme', () => {
    const matrix = { alias: 'store-a' };
    const github = { event: { pull_request: { number: 7 } } };
    const clean = CLOSE.jobs['cleanup-theme'];
    assert.strictEqual(evaluate(clean.concurrency?.group ?? "'none'", { matrix, github }), 'pr-preview-theme-7-store-a');
    assert.strictEqual(clean.concurrency['cancel-in-progress'], false);
    assert.strictEqual(evaluate(UPDATE.jobs.publish.concurrency.group, { matrix, github }), 'pr-preview-theme-7-store-a');
    assert.strictEqual(evaluate(REDEPLOY.jobs.publish.concurrency.group, { matrix, needs: { gate: { outputs: { pr_number: '7' } } } }), 'pr-preview-theme-7-store-a');
  });
});

describe('PR close cleans the stores that were published', () => {
  /** A repository with a base and a PR commit. Returns the stores that publish and close use. */
  const stores = (baseConfig, prConfig, headRef) => {
    const dir = tempDir();
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    const git = (...args) => {
      const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    const commit = (config) => {
      rmSync(join(repo, 'climaybe.config.json'), { force: true });
      if (config) writeFileSync(join(repo, 'climaybe.config.json'), config);
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', 'x');
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    const baseSha = commit(baseConfig);
    const headSha = commit(prConfig);
    const github = { event: { pull_request: { base: { sha: baseSha, ref: 'main' }, head: { sha: headSha, ref: headRef } } } };
    const job = CLOSE.jobs['resolve-store'];
    const checkout = job.steps.find((s) => s.uses?.startsWith('actions/checkout'));
    // Without a ref, actions/checkout takes the PR side.
    git('checkout', '-q', checkout.with?.ref ? evaluate(checkout.with.ref, { github }) : headSha);
    const step = stepOf(job, 'Resolve preview store targets');
    const r = runShell(step, envOf(step, { github }), { dir, cwd: repo });
    assert.strictEqual(r.status, 0, r.log);
    const names = (text) => JSON.parse(text).map((t) => t.alias);
    return { published: baseConfig ? names(resolveStores(baseConfig, headRef).preview_targets_json) : [], cleaned: names(r.outputs.preview_targets_json) };
  };

  it('the PR removes a store: its theme is cleaned too', () => {
    const r = stores(CONFIG('store-a', 'store-b'), CONFIG('store-a'), 'feature');
    assert.deepStrictEqual(r, { published: ['store-a', 'store-b'], cleaned: ['store-a', 'store-b'] });
  });

  it('the PR adds a store on a branch named for it: the stores of the base are cleaned', () => {
    const r = stores(CONFIG('store-a', 'store-b'), CONFIG('store-a', 'store-b', 'store-new'), 'staging-store-new');
    assert.deepStrictEqual(r, { published: ['store-a', 'store-b'], cleaned: ['store-a', 'store-b'] });
  });

  it('the PR adds the config: nothing was published, nothing is cleaned', () => {
    assert.deepStrictEqual(stores('', CONFIG('store-a'), 'feature'), { published: [], cleaned: [] });
    const runs = (list) => evaluate(CLOSE.jobs['cleanup-theme'].if ?? 'true', { needs: { 'resolve-store': { outputs: { preview_targets_json: list } } } });
    assert.deepStrictEqual([runs('[]'), runs('[{"alias":"store-a"}]')], [false, true]);
  });
});
