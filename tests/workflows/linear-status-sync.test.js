import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOW = readFileSync(join(ROOT, 'src', 'workflows', 'linear', 'linear-status-sync.yml'), 'utf8');

const APP_VIEWER = { id: 'app-viewer-0001', app: true };
const PERSON_VIEWER = { id: 'person-viewer-0001', app: false };
const NO_APP_FIELD_VIEWER = { id: 'viewer-without-app-field' };
const PERSONAL_KEY = 'lin_api_personal_test_key';
const CLIENT_ID = 'openbot-client-id-test';
const CLIENT_SECRET = 'openbot-client-secret-test';
const APP_TOKEN = 'lin_oauth_app_token_test';

/** Body of the `node <<'NODE' … NODE` heredoc in the sync job, dedented. */
function extractNodeScript(yml) {
  const lines = yml.split('\n');
  const start = lines.findIndex((l) => l.trim() === "node <<'NODE'");
  const end = lines.findIndex((l, i) => i > start && l.trim() === 'NODE');
  assert.ok(start >= 0 && end > start, 'expected a node heredoc in the workflow');
  const indent = lines[start].match(/^\s*/)[0].length;
  return lines
    .slice(start + 1, end)
    .map((l) => l.slice(Math.min(indent, l.match(/^\s*/)[0].length)))
    .join('\n');
}

/** The `run:` script of the gate job's check step, dedented. */
function extractGateScript(yml) {
  const lines = yml.split('\n');
  const step = lines.findIndex((l) => l.includes('id: check'));
  const run = lines.findIndex((l, i) => i > step && l.trim() === 'run: |');
  const bodyIndent = lines[run + 1].match(/^\s*/)[0].length;
  const out = [];
  for (let i = run + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.match(/^\s*/)[0].length < bodyIndent) break;
    out.push(l.slice(bodyIndent));
  }
  return out.join('\n');
}

// Preload that replaces fetch: logs every request and answers from a scenario file.
const FETCH_MOCK = `
const { readFileSync, appendFileSync } = require('node:fs');
const scenario = JSON.parse(readFileSync(process.env.MOCK_SCENARIO, 'utf8'));
Date.now = () => scenario.now;
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
globalThis.fetch = async (url, init = {}) => {
  const body = typeof init.body === 'string' ? init.body : '';
  appendFileSync(process.env.MOCK_LOG, JSON.stringify({ at: Date.now(), url: String(url), method: init.method, headers: init.headers || {}, body }) + '\\n');
  if (String(url) === 'https://api.linear.app/oauth/token') {
    return json(scenario.mintStatus || 200, scenario.mintStatus ? { error: 'invalid_client', echo: body } : { access_token: scenario.token, expires_in: 3600 });
  }
  if (String(url) === 'https://api.linear.app/graphql') {
    const { query, variables } = JSON.parse(body);
    if (/viewer/.test(query)) return json(200, { data: { viewer: scenario.viewer } });
    if (/issueUpdate/.test(query)) return json(200, { data: { issueUpdate: { success: true } } });
    const issue = scenario.issues[variables.id];
    if (!issue) return json(200, { errors: [{ message: 'Entity not found: Issue' }], data: null });
    return json(200, { data: { issue: {
      id: 'uuid-' + variables.id,
      identifier: variables.id,
      state: { id: 's-cur', name: issue.state },
      team: { id: 't', key: variables.id.split('-')[0], states: { nodes: [
        { id: 's-staging', name: 'Staged @staging' },
        { id: 's-store', name: 'Staged @staging-<alias>' },
        { id: 's-done', name: 'Done' },
      ] } },
    } } });
  }
  if (String(url).startsWith('https://api.github.com/') && scenario.pulls) {
    return json(200, scenario.pulls);
  }
  throw new Error('unexpected fetch ' + url);
};
`;

let dir;
let scriptPath;
let mockPath;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'climaybe-linear-sync-'));
  scriptPath = join(dir, 'sync.cjs');
  mockPath = join(dir, 'fetch-mock.cjs');
  const commitsPath = join(dir, 'commits.txt');
  const script = extractNodeScript(WORKFLOW).replaceAll('/tmp/linear-commits.txt', commitsPath);
  writeFileSync(scriptPath, script);
  writeFileSync(mockPath, FETCH_MOCK);
});

after(() => {
  if (dir && existsSync(dir)) rmSync(dir, { recursive: true });
});

let runCount = 0;

/**
 * Run the sync script with the given secrets, commits and Linear state.
 * @returns {{ status: number, stdout: string, requests: object[] }}
 */
function runSync({ now = Date.UTC(2026, 0, 1), env = {}, commits = 'feat: thing EM-1\n', issues = { 'EM-1': { state: 'In Review' } }, viewer = APP_VIEWER, mintStatus = 0, pulls = null } = {}) {
  runCount += 1;
  const scenarioPath = join(dir, `scenario-${runCount}.json`);
  const logPath = join(dir, `requests-${runCount}.log`);
  writeFileSync(scenarioPath, JSON.stringify({ now, issues, viewer, mintStatus, token: APP_TOKEN, pulls }));
  writeFileSync(join(dir, 'commits.txt'), commits);
  writeFileSync(logPath, '');
  const res = spawnSync(process.execPath, ['--require', mockPath, scriptPath], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      BRANCH: 'staging',
      HEAD_SHA: 'abc123',
      MOCK_SCENARIO: scenarioPath,
      MOCK_LOG: logPath,
      ...env,
    },
  });
  const requests = readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return { status: res.status, stdout: res.stdout + res.stderr, requests };
}

const warnings = (stdout) => stdout.split('\n').filter((l) => l.startsWith('::warning'));
const updates = (requests) => requests.filter((r) => r.body.includes('issueUpdate'));
const APP_ENV = { LINEAR_OPENBOT_CLIENT_ID: CLIENT_ID, LINEAR_OPENBOT_CLIENT_SECRET: CLIENT_SECRET };

describe('linear-status-sync.yml sync script', () => {
  it('only the old key: requests are identical to before (raw key, no Bearer, no token mint)', () => {
    const { status, requests, stdout } = runSync({ env: { LINEAR_API_KEY: PERSONAL_KEY } });
    assert.strictEqual(status, 0);
    assert.strictEqual(requests.length, 2, 'issue lookup + update only');
    for (const r of requests) {
      assert.strictEqual(r.url, 'https://api.linear.app/graphql');
      assert.strictEqual(r.method, 'POST');
      assert.deepStrictEqual(r.headers, { Authorization: PERSONAL_KEY, 'Content-Type': 'application/json' });
    }
    assert.deepStrictEqual(JSON.parse(requests[0].body).variables, { id: 'EM-1' });
    assert.deepStrictEqual(JSON.parse(requests[1].body).variables, { id: 'uuid-EM-1', stateId: 's-staging' });
    assert.deepStrictEqual(warnings(stdout), []);
    assert.ok(!stdout.includes(PERSONAL_KEY));
  });

  it('both new secrets: mints one read,write token, sends Bearer, never the personal key', () => {
    const { status, requests, stdout } = runSync({
      env: { ...APP_ENV, LINEAR_API_KEY: PERSONAL_KEY },
      commits: 'feat: EM-1 and EM-2\n',
      issues: { 'EM-1': { state: 'Todo' }, 'EM-2': { state: 'Todo' } },
    });
    assert.strictEqual(status, 0);
    const mints = requests.filter((r) => r.url === 'https://api.linear.app/oauth/token');
    assert.strictEqual(mints.length, 1, 'one token per run');
    const form = new URLSearchParams(mints[0].body);
    assert.strictEqual(form.get('grant_type'), 'client_credentials');
    assert.strictEqual(form.get('scope'), 'read,write');
    assert.strictEqual(form.get('client_id'), CLIENT_ID);
    assert.strictEqual(form.get('client_secret'), CLIENT_SECRET);

    const gql = requests.filter((r) => r.url === 'https://api.linear.app/graphql');
    assert.match(JSON.parse(gql[0].body).query, /viewer\s*\{\s*id\s+app\s*\}/, 'viewer { id app } is checked first');
    for (const r of gql) assert.strictEqual(r.headers.Authorization, `Bearer ${APP_TOKEN}`);
    for (const r of requests) assert.ok(!JSON.stringify(r).includes(PERSONAL_KEY), 'personal key never sent');
    assert.strictEqual(updates(requests).length, 2);
    assert.deepStrictEqual(warnings(stdout), []);
  });

  it('masks the token before any other output mentions it and never prints the secret', () => {
    const { stdout } = runSync({ env: APP_ENV });
    const lines = stdout.split('\n');
    assert.ok(lines.includes(`::add-mask::${APP_TOKEN}`));
    const others = lines.filter((l) => l !== `::add-mask::${APP_TOKEN}`);
    assert.ok(!others.some((l) => l.includes(APP_TOKEN)), 'token only appears in the mask command');
    assert.ok(!stdout.includes(CLIENT_SECRET));
    assert.ok(!stdout.includes(CLIENT_ID));
  });

  for (const [label, env] of [
    ['only client id', { LINEAR_OPENBOT_CLIENT_ID: CLIENT_ID }],
    ['only client secret', { LINEAR_OPENBOT_CLIENT_SECRET: CLIENT_SECRET }],
    ['client secret blank', { LINEAR_OPENBOT_CLIENT_ID: CLIENT_ID, LINEAR_OPENBOT_CLIENT_SECRET: '  ' }],
  ]) {
    it(`one of two new secrets (${label}): old key path runs unchanged`, () => {
      const { status, requests } = runSync({ env: { ...env, LINEAR_API_KEY: PERSONAL_KEY } });
      assert.strictEqual(status, 0);
      assert.ok(!requests.some((r) => r.url.includes('oauth')));
      assert.strictEqual(requests.length, 2);
      for (const r of requests) assert.strictEqual(r.headers.Authorization, PERSONAL_KEY);
    });
  }

  it('maps the mentions flag from repository variables into the sync job', () => {
    const sync = WORKFLOW.split('\n  sync:')[1].split('\n    steps:')[0];
    assert.ok(sync.includes('LINEAR_OPENBOT_MENTIONS: ${{ vars.LINEAR_OPENBOT_MENTIONS }}'));
  });

  for (const [flag, scope] of [
    [undefined, 'read,write'],
    ['', 'read,write'],
    ['0', 'read,write'],
    ['1', 'read,write,app:mentionable'],
  ]) {
    const env = { ...APP_ENV, LINEAR_API_KEY: PERSONAL_KEY };
    if (flag !== undefined) env.LINEAR_OPENBOT_MENTIONS = flag;

    it(`mentions=${JSON.stringify(flag)} requests exactly ${scope} in each fresh job`, () => {
      const start = Date.UTC(2026, 0, 1);
      for (const now of [start, start + 3_601_000]) {
        const { status, requests, stdout } = runSync({ env, now });
        assert.strictEqual(status, 0);
        const [mint, ...graphql] = requests;
        assert.strictEqual(mint.at, now);
        assert.strictEqual(mint.url, 'https://api.linear.app/oauth/token');
        assert.deepStrictEqual(new URLSearchParams(mint.body).getAll('scope'), [scope]);
        assert.strictEqual(updates(graphql).length, 1);
        for (const r of graphql) assert.strictEqual(r.headers.Authorization, `Bearer ${APP_TOKEN}`);
        const mask = `::add-mask::${APP_TOKEN}`;
        assert.ok(stdout.includes(mask));
        const visible = stdout.replace(mask, '');
        for (const secret of [CLIENT_ID, CLIENT_SECRET, PERSONAL_KEY, APP_TOKEN]) {
          assert.ok(!visible.includes(secret));
        }
      }
    });

    it(`denied mint with mentions=${JSON.stringify(flag)} never retries or switches identity`, () => {
      const { status, requests, stdout } = runSync({ env, mintStatus: 401 });
      assert.strictEqual(status, 0);
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(requests[0].url, 'https://api.linear.app/oauth/token');
      assert.deepStrictEqual(new URLSearchParams(requests[0].body).getAll('scope'), [scope]);
      assert.strictEqual(warnings(stdout).length, 1);
      assert.match(warnings(stdout)[0], /HTTP 401/);
      assert.ok(!stdout.includes(CLIENT_SECRET));
      assert.ok(!stdout.includes(PERSONAL_KEY));
    });
  }

  it('rejects malformed mentions settings before any HTTP request without echoing them', () => {
    for (const flag of ['true', '2', ' 1', '0 ', 'read,write,admin']) {
      const { status, requests, stdout } = runSync({
        env: {
          ...APP_ENV, LINEAR_API_KEY: PERSONAL_KEY, LINEAR_OPENBOT_MENTIONS: flag,
          GH_TOKEN: 'gh-test-token', GITHUB_REPOSITORY: 'owner/repo',
        },
      });
      assert.strictEqual(status, 0);
      assert.deepStrictEqual(requests, []);
      assert.match(stdout, /Invalid LINEAR_OPENBOT_MENTIONS/);
      assert.strictEqual(stdout.trim(), '::warning title=Linear status sync::Invalid LINEAR_OPENBOT_MENTIONS. Expected 0, 1 or unset. Skipping Linear sync.');
    }
  });

  for (const [label, viewer] of [
    ['viewer is a person (app: false)', PERSON_VIEWER],
    ['viewer has no app field', NO_APP_FIELD_VIEWER],
  ]) {
    it(`${label}: refuses, no write, one warning, success`, () => {
      const { status, requests, stdout } = runSync({
        env: { ...APP_ENV, LINEAR_API_KEY: PERSONAL_KEY },
        viewer,
      });
      assert.strictEqual(status, 0);
      assert.strictEqual(requests.length, 2, 'mint + viewer only');
      assert.strictEqual(updates(requests).length, 0);
      assert.ok(!requests.some((r) => r.headers.Authorization === PERSONAL_KEY), 'no fallback to the personal key');
      const w = warnings(stdout);
      assert.strictEqual(w.length, 1);
      assert.match(w[0], /the Linear token is not an app token/);
    });
  }

  it('viewer is an app (app: true): writes', () => {
    const { status, requests, stdout } = runSync({ env: APP_ENV, viewer: APP_VIEWER });
    assert.strictEqual(status, 0);
    assert.strictEqual(updates(requests).length, 1);
    assert.strictEqual(updates(requests)[0].headers.Authorization, `Bearer ${APP_TOKEN}`);
    assert.deepStrictEqual(warnings(stdout), []);
  });

  it('unreachable issue: one warning, the other issues still move', () => {
    const { status, requests, stdout } = runSync({
      env: APP_ENV,
      commits: 'feat: EM-1 VOL-77 EM-2\n',
      issues: { 'EM-1': { state: 'Todo' }, 'EM-2': { state: 'Todo' } },
    });
    assert.strictEqual(status, 0);
    const moved = updates(requests).map((r) => JSON.parse(r.body).variables.id);
    assert.deepStrictEqual(moved, ['uuid-EM-1', 'uuid-EM-2']);
    const w = warnings(stdout);
    assert.strictEqual(w.length, 1);
    assert.match(w[0], /VOL-77 could not be reached/);
    assert.match(w[0], /Entity not found/);
  });

  it('nothing set: no request, success', () => {
    const { status, requests } = runSync();
    assert.strictEqual(status, 0);
    assert.strictEqual(requests.length, 0);
  });

  it('keeps never-backward: Done is not moved back to staging', () => {
    const { requests } = runSync({ env: APP_ENV, issues: { 'EM-1': { state: 'Done' } } });
    assert.strictEqual(updates(requests).length, 0);
  });
});

describe('linear-status-sync.yml PR titles of the pushed commit', () => {
  const GH_ENV = { ...APP_ENV, GH_TOKEN: 'gh-test-token', GITHUB_REPOSITORY: 'owner/repo' };
  const OPEN_PR = { number: 1, title: 'feat: still open EM-1', state: 'open', merged_at: null };
  const MERGED_PR = { number: 2, title: 'feat: merged EM-2', state: 'closed', merged_at: '2026-12-13T10:00:00Z' };
  const ISSUES = { 'EM-1': { state: 'Todo' }, 'EM-2': { state: 'Todo' } };
  const moved = (requests) => updates(requests).map((r) => JSON.parse(r.body).variables.id);

  function runWithPulls(pulls) {
    const res = runSync({ env: GH_ENV, commits: 'chore: no issue id here\n', issues: ISSUES, pulls });
    const gh = res.requests.filter((r) => r.url.startsWith('https://api.github.com/'));
    assert.deepStrictEqual(gh.map((r) => r.url), ['https://api.github.com/repos/owner/repo/commits/abc123/pulls']);
    assert.strictEqual(res.status, 0);
    return res;
  }

  it('an open PR on the commit gives no issue id', () => {
    const { requests, stdout } = runWithPulls([OPEN_PR]);
    assert.deepStrictEqual(moved(requests), []);
    assert.ok(!requests.some((r) => r.url === 'https://api.linear.app/graphql'), 'Linear is not contacted');
    assert.match(stdout, /No Linear issue IDs found/);
  });

  it('a merged PR on the commit gives its issue id', () => {
    const { requests } = runWithPulls([MERGED_PR]);
    assert.deepStrictEqual(moved(requests), ['uuid-EM-2']);
  });

  it('open and merged PR together: only the merged one counts', () => {
    const { requests } = runWithPulls([OPEN_PR, MERGED_PR]);
    assert.deepStrictEqual(moved(requests), ['uuid-EM-2']);
    assert.ok(!requests.some((r) => r.body.includes('"EM-1"')), 'the open PR issue is never looked up');
  });
});

describe('linear-status-sync.yml gate', () => {
  const gate = extractGateScript(WORKFLOW);

  function runGate(env) {
    const out = join(dir || tmpdir(), `gate-${++runCount}.out`);
    writeFileSync(out, '');
    const res = spawnSync('bash', ['-c', gate], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ...env },
    });
    assert.strictEqual(res.status, 0);
    return { output: readFileSync(out, 'utf8').trim(), stdout: res.stdout };
  }

  it('passes with both new secrets', () => {
    assert.strictEqual(runGate(APP_ENV).output, 'should_run=true');
  });

  it('passes with only the old key', () => {
    assert.strictEqual(runGate({ LINEAR_API_KEY: PERSONAL_KEY }).output, 'should_run=true');
  });

  it('skips with only one new secret and no old key', () => {
    assert.strictEqual(runGate({ LINEAR_OPENBOT_CLIENT_ID: CLIENT_ID }).output, 'should_run=false');
  });

  it('skips (success) when nothing is set', () => {
    const { output, stdout } = runGate({});
    assert.strictEqual(output, 'should_run=false');
    assert.match(stdout, /skipped/);
  });

  it('passes all three secrets to gate and sync, and the token never leaves the Node step', () => {
    for (const name of ['LINEAR_API_KEY', 'LINEAR_OPENBOT_CLIENT_ID', 'LINEAR_OPENBOT_CLIENT_SECRET']) {
      assert.strictEqual(WORKFLOW.split(`${name}: \${{ secrets.${name} }}`).length - 1, 2, name);
    }
    const script = extractNodeScript(WORKFLOW);
    assert.ok(!/GITHUB_OUTPUT|GITHUB_ENV|writeFileSync|appendFileSync/.test(script));
  });
});
