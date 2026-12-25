import '../clear-git-env.js';
// Runs the two jobs of staging-theme-sync-check.yml step by step against throwaway git
// repositories, with a stand-in `shopify` and `curl`. All stores, ids and keys are made up.
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, cpSync, readdirSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import yaml from 'js-yaml';
import { scaffoldWorkflows } from '../../src/lib/workflows.js';

const SRC = join(process.cwd(), 'src', 'workflows');
const SOURCE = readFileSync(join(SRC, 'sync', 'staging-theme-sync-check.yml'), 'utf8');
const WF = yaml.load(SOURCE);
const { prepare: PREPARE, compare: COMPARE } = WF.jobs;
const THEME_ID = '1000000001';
const TOKEN = 'made-up-store-token';
const ASSETS = 'chore(assets): update compiled javascript and css';

const root = mkdtempSync(join(tmpdir(), 'climaybe-sync-'));
after(() => rmSync(root, { recursive: true, force: true }));

const stepOf = (job, name) => {
  const s = job?.steps.find((x) => String(x.name).startsWith(name));
  assert.ok(s, `step "${name}"`);
  return s;
};

function write(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    rmSync(p, { force: true });
    if (content === null) continue;
    mkdirSync(dirname(p), { recursive: true });
    if (typeof content === 'function') content(p);
    else writeFileSync(p, content);
  }
}

const bin = join(root, 'bin');
write(bin, {
  // The theme is the folder $CASE/theme. roles: one role per `theme list` call, the last one repeats.
  shopify: `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$CASE/calls"
sub="$2"; shift 2
path=""; theme=""; only=()
while [ $# -gt 0 ]; do
  case "$1" in --path) path="$2"; shift ;; --theme) theme="$2"; shift ;; --only) only+=("$2"); shift ;; esac
  shift
done
if [ -e "$CASE/fail-$sub" ]; then echo "made-up error"; exit 1; fi
case "$sub" in
  list)
    role="$(head -n 1 "$CASE/roles")"
    if [ "$(grep -c . "$CASE/roles")" -gt 1 ]; then sed -i 1d "$CASE/roles"; fi
    echo '[{"id":${THEME_ID},"name":"staging","role":"'"$role"'"},{"id":2,"name":"other","role":"live"}]' ;;
  pull)
    [ "$theme" = ${THEME_ID} ]
    # The sync of Shopify arrives before pull number N.
    if [ -e "$CASE/arrives" ] && [ "$(grep -c '^theme pull' "$CASE/calls")" -ge "$(cat "$CASE/arrives")" ]; then cp -R "$CASE/arrived/." "$CASE/theme/"; fi
    cp -R "$CASE/theme/." "$path/" ;;
  push)
    [ "$theme" = ${THEME_ID} ]
    (cd "$path" && find . -type f | sed 's|^\\./||' | sort) > "$CASE/pushed"
    if [ ! -e "$CASE/push-lost" ]; then cp -R "$path/." "$CASE/theme/"; fi ;;
esac
`,
  // Token request of the store, and the head commit of staging from the GitHub API.
  curl: `#!/usr/bin/env bash
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift ;; -D) : > "$2"; shift ;; http*) url="$1" ;; esac
  shift
done
case "$url" in
  *access_token) printf '{"access_token":"${TOKEN}"}' > "$out"; printf 200 ;;
  */git/ref/heads/staging) cat > "$CASE/api-header"; printf '{"object":{"sha":"%s"}}' "$(cat "$CASE/api-tip")" ;;
esac
`,
});
for (const f of ['shopify', 'curl']) chmodSync(join(bin, f), 0o755);

const BASE = {
  'climaybe.config.json': JSON.stringify({ staging_theme_sync_check: true }),
  'layout/theme.liquid': '<html>{{ content_for_layout }}</html>\n',
  'sections/hero.liquid': 'hero 1\n',
  'sections/header-group.json': '{"type":"header"}',
  'assets/style.css': 'a{}\n',
  'templates/index.json': '{"sections":{}}',
  'config/settings_schema.json': '[{"name":"theme_info"}]',
  'config/settings_data.json': '{"current":"Default"}',
  'locales/en.default.json': '{"a":"A"}',
  'snippets/.gitkeep': '',
  'README.md': 'x',
};
const CHANGE = { 'sections/hero.liquid': 'hero 2\n', 'assets/style.css': 'b{}\n' };

/** Run a step the way Actions does: own output file, only the given env. */
function runStep(step, dir, env = {}) {
  for (const f of ['output', 'env', 'path']) writeFileSync(join(dir, f), '');
  const r = spawnSync('bash', ['-e', '-c', step.run], {
    cwd: join(dir, 'workspace'),
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`, HOME: dir, CASE: dir, RUNNER_TEMP: join(dir, 'temp'), GITHUB_WORKSPACE: join(dir, 'workspace'),
      GITHUB_OUTPUT: join(dir, 'output'), GITHUB_ENV: join(dir, 'env'), GITHUB_PATH: join(dir, 'path'), GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      GITHUB_API_URL: 'https://api.github.example', GITHUB_REPOSITORY: 'o/r', ...env,
    },
  });
  const outputs = Object.fromEntries(readFileSync(join(dir, 'output'), 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { status: r.status, log: r.stdout + r.stderr, outputs };
}

let n = 0;
/**
 * main and staging with `files`; a push with `change`, then `later` commits [message, files].
 * theme: 'old' (before the push), 'new' (tip of staging), or a function (folder) => void on 'new'.
 */
function run({
  files = {}, change = CHANGE, later = [], theme = 'new', event = 'workflow_run', result = 'success', buildSha,
  repair = false, roles = ['unpublished'], tries = '1', themeId = THEME_ID, keys, config, before, apiTip,
} = {}) {
  const dir = join(root, `case-${n++}`);
  const repo = join(dir, 'origin');
  for (const d of ['origin', 'workspace', 'temp', 'theme']) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, 'summary'), '');
  writeFileSync(join(dir, 'calls'), '');
  writeFileSync(join(dir, 'roles'), `${roles.join('\n')}\n`);
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (message, f) => {
    write(repo, f);
    git('add', '-A', '-f');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const snapshot = (ref, to) => {
    const r = spawnSync('bash', ['-c', `git archive "$REF" $(git ls-tree --name-only "$REF" | grep -xE 'assets|config|layout|locales|sections|snippets|templates') | tar -x -C "$TO"`], { cwd: repo, env: { ...process.env, REF: ref, TO: to }, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    rmSync(join(to, 'snippets', '.gitkeep'), { force: true });
  };
  git('init', '-q', '-b', 'main');
  const base = commit('base', { ...BASE, ...files });
  if (config !== undefined) commit('config', { 'climaybe.config.json': config });
  git('checkout', '-q', '-b', 'staging', base);
  const head = commit('change', change);
  for (const [message, f] of later) commit(message, f);
  const tip = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'api-tip'), apiTip || tip);
  snapshot(theme === 'old' ? base : 'staging', join(dir, 'theme'));
  mkdirSync(join(dir, 'arrived'));
  snapshot('staging', join(dir, 'arrived'));
  if (typeof theme === 'function') theme(join(dir, 'theme'));
  before?.(dir);
  // What actions/checkout leaves behind.
  git('clone', '-q', '--no-local', '-b', 'staging', repo, join(dir, 'workspace', 'branch'));

  let log = '';
  const done = (status, job) => {
    // For every case in this file: green only after a real comparison, with its number in the summary.
    if (status === 0) {
      assert.strictEqual(job, 'compare', log);
      assert.match(readFileSync(join(dir, 'summary'), 'utf8'), /Compared [1-9]\d* file\(s\) of the branch/);
    }
    return {
      status, job, log, head, tip, dir,
      summary: readFileSync(join(dir, 'summary'), 'utf8'),
      calls: readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean),
      pushed: existsSync(join(dir, 'pushed')) ? readFileSync(join(dir, 'pushed'), 'utf8').split('\n').filter(Boolean) : null,
      onTheme: (f) => (existsSync(join(dir, 'theme', f)) ? readFileSync(join(dir, 'theme', f), 'utf8') : null),
    };
  };
  const decide = runStep(stepOf(PREPARE, 'Decide what to compare'), dir, {
    EVENT_NAME: event, BUILD_RESULT: event === 'workflow_run' ? result : '', BUILD_SHA: event === 'workflow_run' ? buildSha ?? head : '', DEFAULT_BRANCH: 'main', THEME_ID: themeId,
  });
  log += decide.log;
  if (decide.status !== 0 || decide.outputs.compare !== 'true') return { ...done(decide.status, 'prepare'), outputs: decide.outputs };
  const copy = runStep(stepOf(PREPARE, 'Copy the theme files'), dir, { COMMIT: decide.outputs.commit });
  log += copy.log;
  if (copy.status !== 0) return { ...done(copy.status, 'prepare'), outputs: decide.outputs };
  // upload-artifact → download-artifact; the compare job never sees the checkout.
  cpSync(join(dir, 'temp', 'sync-out', 'pack'), join(dir, 'temp', 'sync-in'), { recursive: true });
  rmSync(join(dir, 'workspace', 'branch'), { recursive: true });
  const unpack = runStep(stepOf(COMPARE, 'Unpack the theme files'), dir);
  log += unpack.log;
  assert.strictEqual(unpack.status, 0, unpack.log);
  const compare = runStep(stepOf(COMPARE, 'Compare the connected theme'), dir, {
    COMMIT: decide.outputs.commit, BRANCH_TIP: decide.outputs.tip, REPAIR: String(repair), SYNC_TRIES: tries, SYNC_WAIT_SECONDS: '0', THEME_ID: themeId, GH_TOKEN: 'made-up-job-token',
    ...(keys || { SHOPIFY_STORE_URL: 'https://store-a.myshopify.com', SHOP_CLIENT_ID: 'made-up-id', SHOP_CLIENT_SECRET: 'made-up-secret' }),
  });
  log += compare.log;
  return { ...done(compare.status, 'compare'), outputs: decide.outputs };
}
const count = (r, sub) => r.calls.filter((c) => c.startsWith(`theme ${sub}`)).length;

describe('staging theme sync check: opt-in', () => {
  it('is scaffolded only with staging_theme_sync_check: true, and needs the Build Pipeline', () => {
    const dir = join(root, 'scaffold');
    const file = join(dir, '.github', 'workflows', 'staging-theme-sync-check.yml');
    const lines = [];
    const log = console.log;
    console.log = (l) => lines.push(String(l));
    const scaffold = (config, options) => {
      write(dir, { 'climaybe.config.json': JSON.stringify(config) });
      lines.length = 0;
      scaffoldWorkflows('single', options, dir);
      return [existsSync(file), lines.some((l) => /starts only by hand/.test(l))];
    };
    try {
      assert.deepStrictEqual(scaffold({}, {}), [false, false]);
      assert.deepStrictEqual(scaffold({ staging_theme_sync_check: true }, { includeBuild: true }), [true, false]);
      assert.deepStrictEqual(scaffold({ staging_theme_sync_check: true }, {}), [true, true]);
      assert.deepStrictEqual(scaffold({}, {}), [false, false], 'removed again');
    } finally {
      console.log = log;
    }
  });
});

describe('staging theme sync check: (1) starts after the build, waits for no workflow', () => {
  const build = yaml.load(readFileSync(join(SRC, 'build', 'build-pipeline.yml'), 'utf8'));

  it('workflow_run of the Build Pipeline on staging; no job polls another run', () => {
    assert.deepStrictEqual(WF.on.workflow_run, { workflows: [build.name], types: ['completed'], branches: ['staging'] });
    assert.doesNotMatch(SOURCE, /actions\/runs|gh run|actions: read/);
    // One runner: the jobs run one after another, and the check never holds up or cancels the build.
    assert.strictEqual(PREPARE.needs, undefined);
    assert.deepStrictEqual(COMPARE.needs, ['prepare']);
    assert.notStrictEqual(WF.concurrency.group.split('$')[0], build.concurrency.group.split('$')[0]);
    for (const part of ["workflow_run.event == 'push'", "workflow_run.head_branch == 'staging'", 'workflow_run.head_repository.full_name == github.repository', "workflow_run.conclusion != 'cancelled'"]) assert.ok(PREPARE.if.includes(part), part);
  });

  it('a newer push cancels an older check, and runs no job itself', () => {
    assert.deepStrictEqual(WF.concurrency, { group: 'staging-theme-sync-check', 'cancel-in-progress': true });
    assert.deepStrictEqual(WF.on.push.branches, ['staging']);
    assert.deepStrictEqual(WF.on.push['paths-ignore'], build.on.push['paths-ignore'], 'every push that cancels a check also has a build');
    assert.doesNotMatch(PREPARE.if, /event_name == 'push'/);
    assert.strictEqual(COMPARE.if, "needs.prepare.outputs.compare == 'true'");
  });

  it('compares the commit the build ran on, with the asset commit of the build', () => {
    const plain = run();
    assert.strictEqual(plain.status, 0, plain.log);
    assert.strictEqual(plain.outputs.commit, plain.head);
    const later = [[ASSETS, { 'assets/style.css': 'compiled{}\n' }]];
    const r = run({ later, theme: (t) => write(t, { 'assets/style.css': 'b{}\n' }) });
    assert.strictEqual(r.outputs.commit, r.tip);
    assert.strictEqual(r.status, 1, r.log);
    assert.match(r.log, /differs\s+assets\/style\.css/);
  });

  it('newer theme changes on staging: not compared, red; newer docs or editor files do not matter', () => {
    for (const later of [
      [['newer', { 'sections/hero.liquid': 'hero 3\n' }]],
      [[ASSETS, { 'assets/style.css': 'c{}\n', 'sections/hero.liquid': 'not only assets\n' }]],
    ]) {
      const r = run({ later });
      assert.deepStrictEqual([r.status, r.job], [1, 'prepare'], r.log);
      assert.match(r.summary, /Not compared:\*\* staging has newer theme changes/);
    }
    const docs = run({ later: [['docs', { 'README.md': 'y', 'templates/index.json': '{"sections":{"x":{}}}' }]] });
    assert.deepStrictEqual([docs.status, docs.outputs.commit], [0, docs.head], docs.log);
  });

  it('a theme that matches ends at once; one that is late is pulled again, a limited number of times', () => {
    assert.strictEqual(count(run({ tries: '5' }), 'pull'), 1);
    const late = run({ theme: 'old', tries: '5', before: (d) => writeFileSync(join(d, 'arrives'), '3') });
    assert.deepStrictEqual([late.status, count(late, 'pull')], [0, 3], late.log);
    const never = run({ theme: 'old', tries: '5' });
    assert.deepStrictEqual([never.status, count(never, 'pull')], [1, 5], never.log);
    const env = stepOf(COMPARE, 'Compare the connected theme').env;
    assert.deepStrictEqual([env.SYNC_TRIES, env.SYNC_WAIT_SECONDS], ["${{ github.event_name == 'workflow_run' && '5' || '1' }}", '30']);
  });

  it('by hand: the current staging', () => {
    const r = run({ event: 'workflow_dispatch', later: [['newer', { 'sections/hero.liquid': 'hero 3\n' }]] });
    assert.deepStrictEqual([r.status, r.outputs.commit], [0, r.tip], r.log);
  });
});

describe('staging theme sync check: (2) nothing compared is never green', () => {
  const red = (name, options, text) => it(name, () => {
    const r = run(options);
    assert.strictEqual(r.status, 1, r.log);
    assert.match(r.summary, text);
    assert.match(r.log, /::error::/);
    assert.doesNotMatch(r.summary, /✅/);
    assert.strictEqual(count(r, 'push'), 0);
  });
  red('no theme id', { themeId: '' }, /Not compared:\*\* the repository variable STAGING_THEME_ID is not set/);
  red('a theme id that is not a number', { themeId: '1 --live' }, /must be a number/);
  red('no store secret', { keys: {} }, /missing SHOPIFY_STORE_URL secret/);
  red('no key', { keys: { SHOPIFY_STORE_URL: 'store-a.myshopify.com' } }, /Not compared: no access to the store/);
  red('theme list fails', { before: (d) => writeFileSync(join(d, 'fail-list'), '') }, /cannot be read/);
  red('theme is not on the store', { themeId: '77' }, /was not found/);
  red('pull fails', { before: (d) => writeFileSync(join(d, 'fail-pull'), '') }, /Not compared: shopify theme pull failed/);
  red('pull returns nothing', { theme: (t) => readdirSync(t).forEach((f) => rmSync(join(t, f), { recursive: true })) }, /returned no files/);
  red('only files that are not compared', {
    files: Object.fromEntries(Object.keys(BASE).filter((f) => !/climaybe|index\.json/.test(f)).map((f) => [f, null])), change: {},
  }, /the list of files is empty/);
  red('no theme files at all', { files: Object.fromEntries(Object.keys(BASE).filter((f) => f.includes('/')).map((f) => [f, null])), change: {} }, /the commit has no theme files/);
  red('a link in a theme folder', { change: { 'assets/a.css': (p) => symlinkSync('style.css', p) } }, /not a regular file/);
  for (const result of ['failure', 'timed_out', '']) red(`build ended with "${result}"`, { result }, /the Build Pipeline run ended with/);
  red('the commit of the build is gone', { buildSha: 'a'.repeat(40) }, /no longer contains/);
  red('config is not valid JSON', { config: '{' }, /climaybe\.config\.json on the default branch is missing or is not valid/);

  it('a build that was skipped is compared', () => {
    const r = run({ result: 'skipped', theme: 'old' });
    assert.deepStrictEqual([r.status, r.job], [1, 'compare'], r.log);
  });

  for (const config of ['{}', '{"staging_theme_sync_check":false}', '{"staging_theme_sync_check":"true"}']) {
    red(`switched off, but the file is still there: ${config}`, { config, theme: 'old' }, /Not compared:\*\* staging_theme_sync_check is not true/);
  }

  it('compare is the only job that can end a run green: prepare passes only when it hands over files', () => {
    const decide = stepOf(PREPARE, 'Decide what to compare').run;
    assert.doesNotMatch(decide, /exit 0/);
    assert.match(decide.trimEnd(), /echo "compare=true"[\s\S]*>> "\$GITHUB_OUTPUT"$/);
    assert.ok([PREPARE, COMPARE].every((j) => !j['continue-on-error'] && j.steps.every((s) => !s['continue-on-error'])));
    assert.strictEqual(stepOf(PREPARE, 'Upload the theme files').with['if-no-files-found'], 'error');
  });
});

describe('staging theme sync check: (3) numbers and file list', () => {
  it('prints how many files were compared, differ, are missing and are extra', () => {
    const r = run({ theme: (t) => write(t, { 'sections/hero.liquid': 'old\n', 'layout/theme.liquid': null, 'snippets/a.liquid': 'x', 'snippets/b.liquid': 'x' }) });
    assert.strictEqual(r.status, 1, r.log);
    for (const text of [r.log, r.summary]) {
      assert.match(text, /Compared 5 file\(s\) of the branch: 1 differ, 1 missing on the theme, 2 extra on the theme\./);
      assert.match(text, /Not compared: 3 theme editor file\(s\) .* and 1 file\(s\) Shopify does not take/);
    }
    for (const [s, f] of [['differs', 'sections/hero.liquid'], ['missing', 'layout/theme.liquid'], ['extra', 'snippets/a.liquid'], ['extra', 'snippets/b.liquid']]) {
      assert.ok(r.summary.includes(`| ${s} | \`${f}\` |`), f);
      assert.match(r.log, new RegExp(`${s}\\s+${f}`));
    }
  });

  it('also when everything matches', () => {
    const r = run();
    assert.strictEqual(r.status, 0, r.log);
    assert.match(r.summary, /Compared 5 file\(s\) of the branch: 0 differ, 0 missing on the theme, 0 extra/);
    assert.match(r.summary, /✅ The theme matches staging/);
  });

  it('finds a file that an earlier push changed', () => {
    const r = run({ change: { 'assets/style.css': 'b{}\n' }, theme: (t) => write(t, { 'layout/theme.liquid': 'old\n' }) });
    assert.match(r.log, /differs\s+layout\/theme\.liquid/);
  });

  it('formatting by Shopify is no difference', () => {
    const r = run({ theme: (t) => write(t, {
      'config/settings_schema.json': '/*\n * auto-generated\n */\n[ { "name": "theme_info" } ]',
      'sections/hero.liquid': 'hero 2\r\n\n',
    }) });
    assert.strictEqual(r.status, 0, r.log);
  });
});

describe('staging theme sync check: (4) repair', () => {
  it('without repair nothing is pushed', () => {
    const r = run({ theme: 'old' });
    assert.deepStrictEqual([r.status, count(r, 'push')], [1, 0], r.log);
  });

  it('pushes only the changed files to the configured theme, deletes nothing, compares again', () => {
    const r = run({ theme: 'old', repair: true });
    assert.strictEqual(r.status, 0, r.log);
    assert.deepStrictEqual(r.pushed, ['assets/style.css', 'sections/hero.liquid']);
    const subs = r.calls.map((c) => c.split(' ')[1]);
    assert.deepStrictEqual(subs, ['list', 'pull', 'list', 'push', 'pull'], 'role right before the push, pull after it');
    const push = r.calls[3];
    assert.ok(push.includes(`--theme ${THEME_ID} `) && push.includes('--nodelete'));
    assert.match(push, /--only assets\/style\.css --only sections\/hero\.liquid$/);
    assert.doesNotMatch(push, /allow-live|--live|--force/);
    assert.strictEqual(r.onTheme('sections/hero.liquid'), 'hero 2\n');
    assert.match(r.summary, /🔧 Repaired/);
    assert.strictEqual(r.summary.match(/Compared 5 file/g).length, 2);
  });

  it('refuses a main or live theme, also one that became live during the run', () => {
    for (const roles of [['live'], ['main'], ['unpublished', 'live'], ['unpublished', 'MAIN'], ['unpublished', 'unknown-role']]) {
      const r = run({ theme: 'old', repair: true, roles });
      assert.deepStrictEqual([r.status, count(r, 'push')], [1, 0], r.log);
      assert.match(r.summary, /Repair refused, nothing was pushed/);
    }
    const unreadable = run({ theme: 'old', repair: true, roles: ['unpublished', ' '] });
    assert.deepStrictEqual([unreadable.status, count(unreadable, 'push')], [1, 0]);
    assert.doesNotMatch(SOURCE, /--allow-live/);
  });

  it('is red when the second comparison still differs', () => {
    const r = run({ theme: 'old', repair: true, before: (d) => writeFileSync(join(d, 'push-lost'), '') });
    assert.deepStrictEqual([r.status, count(r, 'push')], [1, 1], r.log);
    assert.match(r.summary, /still differs after the repair/);
  });

  it('extra files stay on the theme and keep the run red', () => {
    const r = run({ change: { ...CHANGE, 'layout/theme.liquid': null }, theme: 'old', repair: true });
    assert.strictEqual(r.status, 1, r.log);
    assert.strictEqual(r.onTheme('layout/theme.liquid'), BASE['layout/theme.liquid']);
    assert.deepStrictEqual(r.pushed, ['assets/style.css', 'sections/hero.liquid']);
  });

  it('stops when staging has a newer commit, and when a name would be a pattern', () => {
    const newer = run({ theme: 'old', repair: true, apiTip: 'b'.repeat(40) });
    assert.deepStrictEqual([newer.status, count(newer, 'push')], [1, 0], newer.log);
    assert.match(newer.summary, /staging has a newer commit/);
    assert.strictEqual(readFileSync(join(newer.dir, 'api-header'), 'utf8'), 'Authorization: Bearer made-up-job-token\n');
    const pattern = run({ change: { 'assets/a*.css': 'x' }, theme: 'old', repair: true });
    assert.deepStrictEqual([pattern.status, count(pattern, 'push')], [1, 0], pattern.log);
  });

  it('is opt-in: the input by hand, the repository variable for automatic runs; no other theme can be given', () => {
    const step = stepOf(COMPARE, 'Compare the connected theme');
    assert.strictEqual(step.env.REPAIR, "${{ (github.event_name == 'workflow_dispatch' && inputs.repair) || (github.event_name == 'workflow_run' && vars.STAGING_THEME_SYNC_REPAIR == 'true') }}");
    assert.strictEqual(step.env.THEME_ID, '${{ vars.STAGING_THEME_ID }}');
    assert.deepStrictEqual(WF.on.workflow_dispatch.inputs.repair.default, false);
    assert.deepStrictEqual(Object.keys(WF.on.workflow_dispatch.inputs), ['repair']);
  });
});

describe('staging theme sync check: files that merchants edit', () => {
  const edits = {
    'templates/index.json': '{"sections":{"mine":{}}}', 'templates/page.mine.json': '{}', 'sections/header-group.json': '{"type":"header","mine":1}',
    'config/settings_data.json': '{"current":"Mine"}', 'config/markets.json': '{}',
  };
  const same = (r) => { for (const [f, v] of Object.entries(edits)) assert.strictEqual(r.onTheme(f), v, f); };

  it('are not reported', () => {
    const r = run({ theme: (t) => write(t, edits) });
    assert.strictEqual(r.status, 0, r.log);
  });

  it('are not overwritten by a repair, also when the push changed them', () => {
    const change = { ...CHANGE, 'templates/index.json': '{"sections":{"dev":{}}}', 'config/settings_data.json': '{"current":"Dev"}' };
    const r = run({ change, repair: true, theme: (t) => write(t, { ...edits, 'sections/hero.liquid': 'hero 1\n' }) });
    assert.strictEqual(r.status, 0, r.log);
    assert.deepStrictEqual(r.pushed, ['sections/hero.liquid']);
    same(r);
  });

  it('changed store texts are reported, but not overwritten', () => {
    const texts = '{"a":"Mine"}';
    const r = run({ repair: true, theme: (t) => write(t, { 'locales/en.default.json': texts, 'sections/hero.liquid': 'hero 1\n' }) });
    assert.strictEqual(r.status, 1, r.log);
    assert.match(r.log, /differs\s+locales\/en\.default\.json/);
    assert.deepStrictEqual(r.pushed, ['sections/hero.liquid']);
    assert.strictEqual(r.onTheme('locales/en.default.json'), texts);
  });
});

describe('staging theme sync check: (5) same rules as the preview workflows', () => {
  const steps = [PREPARE, COMPARE].flatMap((j) => j?.steps || []);

  it('the token is masked in the line after it is made, before its first use, and is nowhere else', () => {
    const lines = SOURCE.split('\n').map((l) => l.trim());
    const at = lines.findIndex((l) => l.includes('$(resolve_shopify_cli_token)'));
    assert.strictEqual(lines[at + 1], '[ -z "$CLI_TOKEN" ] || echo "::add-mask::$CLI_TOKEN"');
    const r = run({ theme: 'old', repair: true });
    assert.ok(r.calls.every((c) => c.includes(`--password ${TOKEN}`)));
    assert.ok(r.log.split('\n').includes(`::add-mask::${TOKEN}`));
    assert.strictEqual(r.log.split(TOKEN).length, 2, 'only in the mask line');
    for (const secret of [TOKEN, 'made-up-secret', 'made-up-job-token']) assert.ok(!r.summary.includes(secret));
    assert.doesNotMatch(r.log, /made-up-(secret|id|job-token)/);
  });

  it('secrets by name, in one step of one job', () => {
    assert.doesNotMatch(SOURCE, /secrets: inherit|toJSON\(\s*secrets/);
    assert.doesNotMatch(JSON.stringify(PREPARE), /\bsecrets\./);
    const keyed = COMPARE.steps.filter((s) => /\bsecrets\./.test(JSON.stringify(s)));
    assert.deepStrictEqual(keyed.map((s) => s.name), ['Compare the connected theme with staging']);
    for (const [k, v] of Object.entries(keyed[0].env)) if (/secrets/.test(v)) assert.strictEqual(v, `\${{ secrets.${k} }}`);
    assert.deepStrictEqual([WF.permissions, PREPARE.permissions, COMPARE.permissions], [{}, { contents: 'read' }, { contents: 'read' }]);
  });

  it('no expression in a script: every value comes through env', () => {
    for (const s of steps) assert.doesNotMatch(s.run || '', /\$\{\{/, s.name);
  });

  it('the job with the token has no checkout and runs nothing of the branch', () => {
    assert.ok(COMPARE.steps.every((s) => !/checkout|cache/.test(s.uses || '')));
    const code = COMPARE.steps.map((s) => s.run || '').join('\n');
    assert.doesNotMatch(code, /\bnpx\b|npm (ci|test|run)|GITHUB_WORKSPACE/);
    const checkout = PREPARE.steps.filter((s) => /checkout/.test(s.uses || ''));
    assert.deepStrictEqual(checkout.map((s) => s.with['persist-credentials']), [false]);
    const publish = yaml.load(readFileSync(join(SRC, 'preview', 'reusable-publish-pr-preview-store.yml'), 'utf8')).jobs.publish;
    assert.strictEqual(stepOf(COMPARE, 'Shopify CLI for this job').run, stepOf(publish, 'Shopify CLI for this job').run);
  });

  it('a file name is only a name', () => {
    const name = 'assets/$(touch ran)`touch ran`;|x.css';
    const r = run({ change: { [name]: 'x' }, theme: 'old', repair: true });
    assert.deepStrictEqual([r.status, count(r, 'push')], [1, 0], r.log);
    assert.ok(r.log.includes(`missing  ${name}`));
    const found = spawnSync('find', [r.dir, '-name', 'ran'], { encoding: 'utf8' });
    assert.strictEqual(found.stdout, '');
  });
});
