// Runs the generated "Compare the connected theme with staging" step of
// staging-theme-sync-check.yml against throwaway git repos and a fake `shopify`
// CLI that serves a theme from a local folder, so check / repair are exercised end to end.
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { scaffoldWorkflows } from '../../src/lib/workflows.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

const THEME_ID = '194293235896';
const TOKEN = 'shptka_never-print-this-0000';
const BOT_SUBJECT = 'chore(assets): update compiled javascript and css';

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf-8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    if (content === null) {
      rmSync(full, { force: true });
      continue;
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function commit(repo, files, message) {
  write(repo, files);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/** Extract the bash body of the compare step (its `run: |` block, dedented). */
function extractStep(workflow) {
  const lines = workflow.split('\n');
  const start = lines.findIndex((l) => l.includes('- name: Compare the connected theme with staging'));
  assert.ok(start >= 0, 'compare step not found');
  const runIdx = lines.findIndex((l, i) => i > start && /^\s+run: \|\s*$/.test(l));
  const body = [];
  for (let i = runIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() !== '' && !l.startsWith('          ')) break;
    body.push(l.slice(10));
  }
  return body.join('\n');
}

// Fake Shopify CLI. Theme files live in $FAKE_THEME; every call is appended to $FAKE_LOG.
const FAKE_SHOPIFY = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$FAKE_LOG"
sub="$1 $2"; shift 2
path=""; theme=""; only=()
while [ $# -gt 0 ]; do
  case "$1" in
    --path) path="$2"; shift;;
    --theme) theme="$2"; shift;;
    --only) only+=("$2"); shift;;
    --store|--password) shift;;
  esac
  shift
done
case "$sub" in
  "theme list")
    echo '[{"id":${THEME_ID},"name":"eisco/staging","role":"live"},{"id":111,"name":"Other","role":"unpublished"}]';;
  "theme pull")
    [ "$theme" = "${THEME_ID}" ] || { echo "unknown theme $theme" >&2; exit 1; }
    if [ \${#only[@]} -eq 0 ]; then cp -R "$FAKE_THEME/." "$path/"; else
      for f in "\${only[@]}"; do
        if [ -f "$FAKE_THEME/$f" ]; then mkdir -p "$path/$(dirname "$f")"; cp "$FAKE_THEME/$f" "$path/$f"; fi
      done
    fi;;
  "theme push")
    [ "$theme" = "${THEME_ID}" ] || { echo "unknown theme $theme" >&2; exit 1; }
    for f in "\${only[@]}"; do mkdir -p "$FAKE_THEME/$(dirname "$f")"; cp "$path/$f" "$FAKE_THEME/$f"; done;;
  *) echo "unexpected: $sub" >&2; exit 1;;
esac
`;

// Fake gh: answers the Build Pipeline state for each call from $FAKE_GH_STATES
// (one state per line; the last one repeats). Every call is appended to $FAKE_GH_LOG.
const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_GH_LOG"
n=$(grep -c . "$FAKE_GH_LOG")
total=$(grep -c . "$FAKE_GH_STATES")
[ "$n" -le "$total" ] || n=$total
sed -n "\${n}p" "$FAKE_GH_STATES"
`;

const BASE_FILES = {
  'layout/theme.liquid': '<html>{{ content_for_layout }}</html>\n',
  'sections/hero.liquid': '<div>hero v1</div>\n',
  'assets/style.css': '.a{color:red}\n',
  'assets/critical.css': '.c{}\n',
  'templates/index.json': '{\n  "sections": { "hero": { "type": "hero" } },\n  "order": ["hero"]\n}\n',
  'config/settings_data.json': '{"current":"Default"}\n',
  'README.md': '# theme\n',
};

describe('staging-theme-sync-check workflow', () => {
  let tmp;
  let step;
  let workflow;

  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'climaybe-sync-'));
    const scaffold = join(tmp, 'scaffold');
    mkdirSync(scaffold);
    scaffoldWorkflows('single', { includeStagingThemeSyncCheck: true }, scaffold);
    workflow = readFileSync(join(scaffold, '.github', 'workflows', 'staging-theme-sync-check.yml'), 'utf-8');
    step = extractStep(workflow);
    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'shopify'), FAKE_SHOPIFY);
    chmodSync(join(bin, 'shopify'), 0o755);
    writeFileSync(join(bin, 'gh'), FAKE_GH);
    chmodSync(join(bin, 'gh'), 0o755);
  });

  after(() => rmSync(tmp, { recursive: true, force: true }));

  let n = 0;
  /**
   * origin with `staging`: base commit, then a "PR merge" commit (`change`),
   * then optional extra commits. The fake theme starts as a copy of `themeFrom`
   * ('base' | 'tip') plus `themeEdits`.
   */
  function scenario({ change = {}, extra = [], themeFrom = 'tip', themeEdits = {}, env = {}, buildStates = ['completed success'] }) {
    const root = join(tmp, `case-${n++}`);
    const seed = join(root, 'seed');
    const origin = join(root, 'origin.git');
    const clone = join(root, 'clone');
    const theme = join(root, 'theme');
    mkdirSync(seed, { recursive: true });
    git(root, 'init', '-q', '--bare', origin);
    git(seed, 'init', '-q', '-b', 'staging');
    commit(seed, BASE_FILES, 'base');
    const base = git(seed, 'rev-parse', 'HEAD');
    const merge = commit(seed, change, 'Merge pull request #101');
    for (const e of extra) commit(seed, e.files, e.message);
    git(seed, 'remote', 'add', 'origin', origin);
    git(seed, 'push', '-q', 'origin', 'staging');
    git(root, 'clone', '-q', '-b', 'staging', origin, clone);

    // Theme = snapshot of base or tip (theme folders only), then edits.
    git(seed, 'checkout', '-q', themeFrom === 'base' ? base : 'staging');
    mkdirSync(theme);
    for (const d of ['assets', 'config', 'layout', 'sections', 'templates', 'snippets']) {
      if (existsSync(join(seed, d))) cpSync(join(seed, d), join(theme, d), { recursive: true });
    }
    write(theme, themeEdits);

    const summary = join(root, 'summary.md');
    writeFileSync(summary, '');
    const log = join(root, 'shopify.log');
    writeFileSync(log, '');
    const ghStates = join(root, 'gh-states');
    writeFileSync(ghStates, `${buildStates.join('\n')}\n`);
    const ghLog = join(root, 'gh.log');
    writeFileSync(ghLog, '');
    const runnerTemp = join(root, 'runner-temp');
    mkdirSync(runnerTemp);
    const res = spawnSync('bash', ['-c', step], {
      cwd: clone,
      encoding: 'utf-8',
      env: {
        ...GIT_ENV,
        PATH: `${join(tmp, 'bin')}:${process.env.PATH}`,
        GITHUB_STEP_SUMMARY: summary,
        RUNNER_TEMP: runnerTemp,
        FAKE_THEME: theme,
        FAKE_LOG: log,
        SYNC_BRANCH: 'staging',
        FAKE_GH_STATES: ghStates,
        FAKE_GH_LOG: ghLog,
        REPO: 'electricmaybe/eisco',
        GH_TOKEN: 'gh-token',
        POLL_SECONDS: '0',
        BUILD_APPEAR_SECONDS: '0',
        BUILD_TIMEOUT_SECONDS: '60',
        EVENT_NAME: 'push',
        RUN_HEAD_SHA: merge,
        WAIT_SECONDS: '0',
        SCOPE: 'changed',
        SINCE: '',
        REPAIR: 'false',
        THEME_ID_VAR: THEME_ID,
        THEME_ID_INPUT: '',
        SHOPIFY_STORE_URL: 'https://eisco.myshopify.com',
        SHOPIFY_THEME_ACCESS_TOKEN: TOKEN,
        SHOP_CLIENT_ID: '',
        SHOP_CLIENT_SECRET: '',
        SHOP_ACCESS_TOKEN: '',
        ...env,
      },
    });
    const output = res.stdout + res.stderr;
    return {
      status: res.status,
      output,
      // ::add-mask:: is consumed by the runner and never shown in the log.
      visible: output
        .split('\n')
        .filter((l) => !l.startsWith('::add-mask::'))
        .join('\n'),
      summary: readFileSync(summary, 'utf-8'),
      calls: readFileSync(log, 'utf-8').split('\n').filter(Boolean),
      ghCalls: readFileSync(ghLog, 'utf-8').split('\n').filter(Boolean),
      theme,
    };
  }

  const PR_101 = { 'sections/hero.liquid': '<div>hero v2</div>\n', 'assets/style.css': '.a{color:blue}\n' };

  it('is opt-in and keeps the token helpers, runner variable and staging-only scope', () => {
    const dir = join(tmp, 'optin');
    mkdirSync(dir);
    scaffoldWorkflows('single', {}, dir);
    assert.ok(!existsSync(join(dir, '.github', 'workflows', 'staging-theme-sync-check.yml')));
    writeFileSync(join(dir, 'climaybe.config.json'), JSON.stringify({ staging_theme_sync_check: true }));
    scaffoldWorkflows('single', {}, dir);
    assert.ok(existsSync(join(dir, '.github', 'workflows', 'staging-theme-sync-check.yml')));
    writeFileSync(join(dir, 'climaybe.config.json'), JSON.stringify({}));
    scaffoldWorkflows('single', {}, dir);
    assert.ok(!existsSync(join(dir, '.github', 'workflows', 'staging-theme-sync-check.yml')), 'removed on opt-out');

    assert.match(workflow, /on:\n  push:\n    branches: \[staging\]\n    paths-ignore:/);
    assert.ok(!/workflow_run:/.test(workflow), 'workflow_run only fires from the default branch');
    assert.match(workflow, /workflow_dispatch:/);
    assert.match(workflow, /ref: staging\n/);
    assert.match(workflow, /THEME_ID_VAR: \$\{\{ vars\.STAGING_THEME_ID \}\}/);
    const code = workflow
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    assert.ok(!/live-|refs\/heads\/main|ref: main|branches: \[main/.test(code), 'never targets main / live-*');
    assert.ok(!/^\s*set -x/m.test(workflow), 'no set -x');
  });

  it('passes when the theme matches staging and only asks for the changed files', () => {
    const r = scenario({ change: PR_101 });
    assert.strictEqual(r.status, 0, r.output);
    assert.match(r.summary, /matches `staging`/);
    const pull = r.calls.find((c) => c.startsWith('theme pull'));
    assert.ok(pull.includes(`--theme ${THEME_ID}`));
    for (const f of ['sections/hero.liquid', 'assets/style.css', 'assets/critical.css']) {
      assert.ok(pull.includes(`--only ${f}`), `pulls ${f}`);
    }
    assert.ok(!pull.includes('settings_data.json') && !pull.includes('README.md') && !pull.includes('layout/theme.liquid'));
    assert.ok(!r.calls.some((c) => c.startsWith('theme push')), 'check never pushes');
    assert.ok(!r.visible.includes(TOKEN), 'token is never printed');
    assert.ok(!r.summary.includes(TOKEN));
  });

  it('fails with the file list when Shopify missed the push (theme still on the old commit)', () => {
    const r = scenario({ change: PR_101, themeFrom: 'base' });
    assert.strictEqual(r.status, 1, r.output);
    assert.match(r.output, /differs\s+assets\/style\.css/);
    assert.match(r.output, /differs\s+sections\/hero\.liquid/);
    assert.ok(!/^\s+\w+\s+assets\/critical\.css$/m.test(r.output), 'unchanged file not listed');
    assert.match(r.summary, /\| differs \| `assets\/style\.css` \|/);
    assert.match(r.summary, /out of sync with staging/);
    assert.ok(!r.calls.some((c) => c.startsWith('theme push')), 'no repair unless asked');
    assert.ok(!r.visible.includes(TOKEN));
  });

  it('repairs only the differing files on the one theme with --nodelete, then re-checks', () => {
    const r = scenario({ change: PR_101, themeFrom: 'base', env: { REPAIR: 'true' } });
    assert.strictEqual(r.status, 0, r.output);
    const pushes = r.calls.filter((c) => c.startsWith('theme push'));
    assert.strictEqual(pushes.length, 1);
    const push = pushes[0];
    assert.ok(push.includes(`--theme ${THEME_ID}`));
    assert.ok(push.includes('--nodelete'));
    assert.ok(push.includes('--allow-live'), 'the connected theme is live here');
    assert.ok(push.includes('--only assets/style.css') && push.includes('--only sections/hero.liquid'));
    assert.ok(!push.includes('critical.css'), 'files already in sync are not pushed');
    assert.strictEqual(readFileSync(join(r.theme, 'assets/style.css'), 'utf-8'), '.a{color:blue}\n');
    assert.strictEqual(r.calls.filter((c) => c.startsWith('theme pull')).length, 2, 'pulls again to verify');
    assert.match(r.output, /::warning::Theme \d+ was out of sync with staging; repaired 2 file\(s\)/);
    assert.match(r.summary, /Repaired/);
    assert.ok(!r.visible.includes(TOKEN));
  });

  it('waits for the Build Pipeline run of the pushed commit before comparing', () => {
    const r = scenario({ change: PR_101, buildStates: ['none', 'queued ', 'in_progress ', 'completed success'] });
    assert.strictEqual(r.status, 0, r.output);
    assert.strictEqual(r.ghCalls.length, 4);
    assert.ok(r.ghCalls[0].includes('actions/runs?head_sha='));
    assert.match(r.output, /Build Pipeline finished/);
  });

  it('skips when the Build Pipeline run failed or was cancelled', () => {
    const r = scenario({ change: PR_101, themeFrom: 'base', buildStates: ['in_progress ', 'completed cancelled'] });
    assert.strictEqual(r.status, 0, r.output);
    assert.match(r.summary, /ended with "cancelled"/);
    assert.deepStrictEqual(r.calls, []);
  });

  it('does not wait for Build Pipeline on a manual run', () => {
    const r = scenario({ change: PR_101, env: { EVENT_NAME: 'workflow_dispatch', RUN_HEAD_SHA: '' } });
    assert.strictEqual(r.status, 0, r.output);
    assert.deepStrictEqual(r.ghCalls, []);
  });

  it('includes the bot asset commit pushed by Build Pipeline', () => {
    const r = scenario({
      change: { 'sections/hero.liquid': '<div>hero v2</div>\n' },
      extra: [{ files: { 'assets/style.css': '.a{color:green}\n' }, message: BOT_SUBJECT }],
      themeEdits: { 'assets/style.css': '.a{color:red}\n' },
    });
    assert.strictEqual(r.status, 1, r.output);
    assert.match(r.output, /differs\s+assets\/style\.css/);
  });

  it('skips when a newer human push landed (its own run checks it)', () => {
    const r = scenario({
      change: PR_101,
      extra: [{ files: { 'sections/hero.liquid': '<div>hero v3</div>\n' }, message: 'Merge pull request #103' }],
      themeFrom: 'base',
    });
    assert.strictEqual(r.status, 0, r.output);
    assert.match(r.summary, /newer commits landed/);
    assert.deepStrictEqual(r.calls, []);
  });

  it('compares JSON templates by value (Shopify header comment and formatting)', () => {
    const r = scenario({
      change: { 'templates/index.json': '{\n  "sections": { "hero": { "type": "hero", "settings": {} } },\n  "order": ["hero"]\n}\n' },
      themeEdits: {
        'templates/index.json':
          '/*\n * ------------------------------------------------------------\n * IMPORTANT: The contents of this file are auto-generated.\n * ------------------------------------------------------------\n */\n{"order":["hero"],"sections":{"hero":{"settings":{},"type":"hero"}}}',
      },
    });
    assert.strictEqual(r.status, 0, r.output);
  });

  it('reports a file deleted in staging but still on the theme, and never deletes it', () => {
    const r = scenario({ change: { 'sections/hero.liquid': null }, themeFrom: 'base', env: { REPAIR: 'true' } });
    assert.strictEqual(r.status, 1, r.output);
    assert.match(r.output, /deleted\s+sections\/hero\.liquid/);
    assert.ok(existsSync(join(r.theme, 'sections/hero.liquid')), 'theme file kept');
    assert.match(r.output, /never deleted by this job/);
  });

  it('scope=all compares every theme file and only reports theme-only files', () => {
    const r = scenario({
      change: PR_101,
      themeEdits: { 'snippets/old.liquid': 'x\n', 'layout/theme.liquid': '<html>stale</html>\n' },
      env: { SCOPE: 'all', EVENT_NAME: 'workflow_dispatch', RUN_HEAD_SHA: '' },
    });
    assert.strictEqual(r.status, 1, r.output);
    assert.match(r.output, /differs\s+layout\/theme\.liquid/);
    assert.match(r.output, /extra\s+snippets\/old\.liquid/);
    const pull = r.calls.find((c) => c.startsWith('theme pull'));
    assert.ok(!pull.includes('--only'), 'full pull');
  });

  it('refuses a theme_id that is not STAGING_THEME_ID and skips when no theme is configured', () => {
    const wrong = scenario({ change: PR_101, env: { THEME_ID_INPUT: '111', REPAIR: 'true' } });
    assert.strictEqual(wrong.status, 1, wrong.output);
    assert.match(wrong.output, /Refusing to touch another theme/);
    assert.deepStrictEqual(wrong.calls, []);

    const unset = scenario({ change: PR_101, env: { THEME_ID_VAR: '' } });
    assert.strictEqual(unset.status, 0, unset.output);
    assert.match(unset.summary, /STAGING_THEME_ID/);
    assert.deepStrictEqual(unset.calls, []);

    const viaInput = scenario({ change: PR_101, env: { THEME_ID_VAR: '', THEME_ID_INPUT: THEME_ID } });
    assert.strictEqual(viaInput.status, 0, viaInput.output);
  });

  it('fails clearly without credentials', () => {
    const r = scenario({ change: PR_101, env: { SHOPIFY_THEME_ACCESS_TOKEN: '' } });
    assert.strictEqual(r.status, 1, r.output);
    assert.match(r.output, /Missing Shopify auth/);
    assert.deepStrictEqual(r.calls, []);
  });
});
