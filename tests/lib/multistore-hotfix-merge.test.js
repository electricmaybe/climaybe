import '../clear-git-env.js';
// Runs the generated "Merge into main and push" step of
// multistore-hotfix-to-main.yml against throwaway git repos, so the
// version-conflict auto-resolution is exercised end to end (not just grepped).
import { chmodSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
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

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf-8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    if (content === null) { rmSync(full); continue; }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

const pkg = (version, extra = '') => `{\n  "name": "theme",\n  "version": "${version}",\n  "private": true${extra}\n}\n`;
const schema = (version, extra = '') =>
  `[\n  {\n    "name": "theme_info",\n    "theme_name": "Theme",\n    "theme_version": "${version}",\n    "theme_author": "EM"${extra}\n  }\n]\n`;

/** Extract a generated bash step. */
function extractStep(workflow, name) {
  const lines = workflow.split('\n');
  const start = lines.findIndex((l) => l.includes('- name: ' + name));
  assert.ok(start >= 0, name + ' step not found');
  const runIdx = lines.findIndex((l, i) => i > start && /^\s+run: \|\s*$/.test(l));
  const body = [];
  for (let i = runIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() !== '' && !l.startsWith('          ')) break;
    body.push(l.slice(10));
  }
  return body.join('\n');
}

describe('multistore-hotfix-to-main merge step', () => {
  let workflow;
  let tmp;

  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'climaybe-hotfix-'));
    const scaffold = join(tmp, 'scaffold');
    mkdirSync(scaffold);
    scaffoldWorkflows('multi', {}, scaffold);
    workflow = readFileSync(join(scaffold, '.github', 'workflows', 'multistore-hotfix-to-main.yml'), 'utf-8');
  });

  after(() => rmSync(tmp, { recursive: true, force: true }));

  let n = 0;
  /**
   * Build origin with main + source branch diverged from a common base,
   * run the step in a fresh clone, return { status, output, origin }.
   */
  function scenario({ source, isDefault, base, mainChanges, sourceChanges, latest }) {
    const root = join(tmp, `case-${n++}`);
    const seed = join(root, 'seed');
    const origin = join(root, 'origin.git');
    const work = join(root, 'work');
    mkdirSync(seed, { recursive: true });
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(seed, 'init', '-q', '-b', 'main');
    write(seed, base);
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'base');
    git(seed, 'checkout', '-q', '-b', source);
    write(seed, sourceChanges);
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'fix: hotfix on store branch');
    if (latest) {
      write(seed, latest);
      git(seed, 'commit', '-qam', 'fix: newer live edit');
    }
    git(seed, 'checkout', '-q', 'main');
    write(seed, mainChanges);
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'chore(release): bump');
    git(seed, 'remote', 'add', 'origin', origin);
    git(seed, 'push', '-q', 'origin', 'main', source);
    git(root, 'clone', '-q', origin, work);

    const script = extractStep(workflow, 'Merge into main and push');
    const env = {
      ...GIT_ENV, SOURCE: source, IS_DEFAULT: String(isDefault),
      RUNNER_TEMP: root, GITHUB_OUTPUT: join(root, 'output'),
    };
    const before = git(origin, 'rev-parse', 'main');
    const r = spawnSync('bash', ['-e', '-c', script], { cwd: work, env, encoding: 'utf-8' });
    return { status: r.status, output: r.stdout + r.stderr, origin, before, env, work, seed };
  }

  const show = (origin, path) => git(origin, 'show', `main:${path}`);

  const base = {
    'package.json': pkg('2.45.0'),
    'config/settings_schema.json': schema('2.45.0'),
    'templates/index.json': '{ "sections": { "a": 1 } }\n',
    'snippets/card.liquid': 'card v1\n',
  };

  it('default store: resolves version-only conflicts to main and keeps the hotfix', () => {
    const r = scenario({
      source: 'live-north',
      isDefault: true,
      base,
      mainChanges: { 'package.json': pkg('2.46.0'), 'config/settings_schema.json': schema('2.46.0') },
      sourceChanges: {
        'package.json': pkg('2.45.1'),
        'config/settings_schema.json': schema('2.45.1'),
        'snippets/card.liquid': 'card v2 (hotfix)\n',
      },
    });
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /Resolved version-only conflict in package\.json/);
    assert.match(r.output, /Resolved version-only conflict in config\/settings_schema\.json/);
    assert.match(show(r.origin, 'package.json'), /"version": "2\.46\.0"/);
    assert.match(show(r.origin, 'config/settings_schema.json'), /"theme_version": "2\.46\.0"/);
    assert.equal(show(r.origin, 'snippets/card.liquid'), 'card v2 (hotfix)');
    assert.match(git(r.origin, 'log', '-1', '--format=%s', 'main'), /Merge live-north into main \[hotfix-backport\]/);
    assert.equal(git(r.origin, 'rev-list', '--parents', '-n', '1', 'main').split(' ').length, 3, 'expected a merge commit');
  });

  it('default store: keeps non-conflicting source edits in a version-conflicted file', () => {
    const r = scenario({
      source: 'staging-north',
      isDefault: true,
      base: { ...base, 'package.json': pkg('2.45.0', ',\n  "a": 1,\n  "b": 2,\n  "c": 3,\n  "d": 4') },
      mainChanges: { 'package.json': pkg('2.46.0', ',\n  "a": 1,\n  "b": 2,\n  "c": 3,\n  "d": 4') },
      sourceChanges: { 'package.json': pkg('2.45.1', ',\n  "a": 1,\n  "b": 2,\n  "c": 3,\n  "d": 40') },
    });
    assert.equal(r.status, 0, r.output);
    const merged = show(r.origin, 'package.json');
    assert.match(merged, /"version": "2\.46\.0"/);
    assert.match(merged, /"d": 40/);
  });

  it('default store: fails on a non-version conflict in package.json and leaves main untouched', () => {
    const r = scenario({
      source: 'live-north',
      isDefault: true,
      base,
      mainChanges: { 'package.json': pkg('2.45.0', ',\n  "x": "main"') },
      sourceChanges: { 'package.json': pkg('2.45.0', ',\n  "x": "live"') },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.output, /Non-version conflict in package\.json/);
    assert.match(git(r.origin, 'log', '-1', '--format=%s', 'main'), /chore\(release\): bump/);
  });

  it('default store: fails on a conflict outside the version files', () => {
    const r = scenario({
      source: 'live-north',
      isDefault: true,
      base,
      mainChanges: { 'snippets/card.liquid': 'card main\n' },
      sourceChanges: { 'snippets/card.liquid': 'card live\n' },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.output, /Unexpected merge conflict in snippets\/card\.liquid/);
    assert.match(git(r.origin, 'log', '-1', '--format=%s', 'main'), /chore\(release\): bump/);
  });

  it('default live store: resolves root template JSON conflicts to live', () => {
    const r = scenario({
      source: 'live-north',
      isDefault: true,
      base,
      mainChanges: { 'templates/index.json': '{ "sections": { "a": 2 } }\n' },
      sourceChanges: { 'templates/index.json': '{ "sections": { "a": 3 } }\n' },
    });
    assert.equal(r.status, 0, r.output);
    assert.equal(show(r.origin, 'templates/index.json'), '{ "sections": { "a": 3 } }');
  });

  it('non-default store: keeps main for config/templates/sections conflicts and backports stores/<alias>/', () => {
    const r = scenario({
      source: 'live-south',
      isDefault: false,
      base: { ...base, 'stores/south/templates/index.json': '{ "no": 1 }\n' },
      mainChanges: {
        'package.json': pkg('2.46.0'),
        'config/settings_schema.json': schema('2.46.0'),
        'templates/index.json': '{ "sections": { "a": 2 } }\n',
      },
      sourceChanges: {
        'package.json': pkg('2.45.1'),
        'config/settings_schema.json': schema('2.45.1'),
        'templates/index.json': '{ "sections": { "a": "south" } }\n',
        'stores/south/templates/index.json': '{ "no": 2 }\n',
      },
    });
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /Non-default store: kept main's templates\/index\.json/);
    assert.match(r.output, /Resolved version-only conflict in config\/settings_schema\.json/);
    assert.equal(show(r.origin, 'templates/index.json'), '{ "sections": { "a": 2 } }');
    assert.match(show(r.origin, 'config/settings_schema.json'), /"theme_version": "2\.46\.0"/);
    assert.match(show(r.origin, 'package.json'), /"version": "2\.46\.0"/);
    assert.equal(show(r.origin, 'stores/south/templates/index.json'), '{ "no": 2 }');
  });

  it('clean merge still produces a [hotfix-backport] merge commit', () => {
    const r = scenario({
      source: 'staging-north',
      isDefault: true,
      base,
      mainChanges: { 'package.json': pkg('2.46.0') },
      sourceChanges: { 'snippets/card.liquid': 'card v2\n' },
    });
    assert.equal(r.status, 0, r.output);
    assert.equal(show(r.origin, 'snippets/card.liquid'), 'card v2');
    assert.match(git(r.origin, 'log', '-1', '--format=%s', 'main'), /\[hotfix-backport\]/);
  });
  const settings = 'stores/alpha/config/settings_data.json';
  const theme = (value, other) =>
    `/*\n Generated theme data\n*/\n{\n  "value": ${value},\n  "stable": true,\n  "other": ${other}\n}\n`;

  for (const paths of [[settings], ['templates/index.json', 'stores/alpha/templates/index.json']]) {
    it(`live JSON keeps main edits outside the conflict in ${paths.join(' and ')}`, () => {
      const copies = (content) => Object.fromEntries(paths.map(path => [path, content]));
      const r = scenario({
        source: 'live-alpha', isDefault: true,
        base: copies(theme(1, 1)),
        mainChanges: copies(theme(2, 2)),
        sourceChanges: copies(theme(3, 1)),
      });
      assert.equal(r.status, 0, r.output);
      for (const path of paths) assert.equal(show(r.origin, path), theme(3, 2).trim());
    });
  }

  it('mirrors a default live root conflict before the store sync arrives', () => {
    const root = 'sections/header.json';
    const store = 'stores/alpha/' + root;
    const r = scenario({
      source: 'live-alpha', isDefault: true,
      base: { [root]: theme(1, 1), [store]: theme(1, 1) },
      mainChanges: { [root]: theme(2, 1), [store]: theme(2, 2) },
      sourceChanges: { [root]: theme(3, 1) },
    });
    assert.equal(r.status, 0, r.output);
    assert.equal(show(r.origin, root), theme(3, 2).trim());
    assert.equal(show(r.origin, store), show(r.origin, root));
  });

  it('keeps main edits in the conflicted store file when the root copy is stale', () => {
    const root = 'config/settings_data.json';
    const r = scenario({
      source: 'live-alpha', isDefault: true,
      base: { [root]: theme(1, 1), [settings]: theme(1, 1) },
      mainChanges: { [settings]: theme(2, 2) },
      sourceChanges: { [settings]: theme(3, 1) },
    });
    assert.equal(r.status, 0, r.output);
    assert.equal(show(r.origin, root), theme(3, 2).trim());
    assert.equal(show(r.origin, settings), show(r.origin, root));
  });

  function advance(r, changes, message) {
    git(r.seed, 'checkout', '-q', r.env.SOURCE);
    write(r.seed, changes);
    git(r.seed, 'add', '-A');
    git(r.seed, 'commit', '-qm', message);
    git(r.seed, 'push', '-q', 'origin', 'HEAD');
    git(r.work, 'fetch', 'origin');
  }

  function checkBackport(r) {
    const script = extractStep(workflow, 'Check if backport is needed')
      .replace('${{ steps.default_store.outputs.alias }}', 'alpha');
    writeFileSync(r.env.GITHUB_OUTPUT, '');
    const check = spawnSync('bash', ['-e', '-c', script], { cwd: r.work, env: r.env, encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    return readFileSync(r.env.GITHUB_OUTPUT, 'utf8').includes('needs_backport=true');
  }

  it('keeps the newest live root before and after the store catches up', () => {
    const root = 'config/settings_data.json';
    const r = scenario({
      source: 'live-alpha', isDefault: true,
      base: { [root]: theme(1, 1), [settings]: theme(1, 1) },
      mainChanges: { [root]: theme(1, 1), [settings]: theme(2, 2) },
      sourceChanges: { [root]: theme(3, 1), [settings]: theme(3, 1) },
      latest: { [root]: theme(4, 1) },
    });
    assert.equal(r.status, 0, r.output);
    const pair = () => [show(r.origin, root), show(r.origin, settings)];
    const first = pair();
    advance(r, { [settings]: theme(4, 1) }, 'chore: copy root [root-to-stores]');
    assert.equal(checkBackport(r), true);
    const second = spawnSync('bash', ['-e', '-c', extractStep(workflow, 'Merge into main and push')],
      { cwd: r.work, env: r.env, encoding: 'utf8' });
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual([...first, ...pair()], Array(4).fill(theme(4, 2).trim()));
  });

  it('stops when both live copies changed differently without a known synchronized revision', () => {
    const root = 'config/settings_data.json';
    const r = scenario({
      source: 'live-alpha', isDefault: true,
      base: { [root]: theme(1, 1), [settings]: theme(1, 1) },
      mainChanges: { [settings]: theme(2, 1) },
      sourceChanges: { [root]: theme(4, 1), [settings]: theme(3, 1) },
    });
    assert.notEqual(r.status, 0);
    assert.equal(git(r.origin, 'rev-parse', 'main'), r.before);
    assert.match(r.output, /Ambiguous/);
  });

  it('refuses to choose between competing independent edits on main', () => {
    const root = 'config/settings_data.json';
    const r = scenario({
      source: 'live-alpha', isDefault: true,
      base: { [root]: theme(1, 1), [settings]: theme(1, 1) },
      mainChanges: { [root]: theme(1, 2), [settings]: theme(1, 3) },
      sourceChanges: { [root]: theme(4, 1), [settings]: theme(4, 1) },
    });
    assert.notEqual(r.status, 0);
    assert.equal(git(r.origin, 'rev-parse', 'main'), r.before);
    assert.match(r.output, /Ambiguous/);
  });

  it('keeps shared Liquid and schema edits through a later main to live merge', () => {
    const edited = 'sections/header.liquid';
    const added = 'sections/banner.liquid';
    const shared = 'config/settings_schema.json';
    const sharedSchema = (version, label) =>
      schema(version, ',\n    "stable": true,\n    "label": "' + label + '"');
    const r = scenario({
      source: 'live-alpha', isDefault: false,
      base: { ...base, [shared]: sharedSchema('2.45.0', 'old'), [settings]: '1', [edited]: 'old' },
      mainChanges: { [shared]: sharedSchema('2.46.0', 'old') },
      sourceChanges: {
        [settings]: '2', [edited]: 'new', [added]: 'banner',
        [shared]: sharedSchema('2.45.1', 'new'),
        'sections/group.json': '{}', 'stores/beta/x.json': '{}',
      },
    });
    assert.equal(r.status, 0, r.output);
    git(r.seed, 'fetch', 'origin');
    git(r.seed, 'merge', '--ff-only', 'origin/main');
    write(r.seed, { 'package.json': pkg('2.47.0') });
    git(r.seed, 'commit', '-qam', 'chore: simulate subsequent release');
    git(r.seed, 'checkout', 'live-alpha');
    git(r.seed, 'merge', '--no-ff', '--no-edit', 'main');
    for (const [path, value] of [[edited, 'new'], [added, 'banner'], [shared, sharedSchema('2.46.0', 'new').trim()]]) {
      assert.equal(show(r.origin, path), value);
      assert.equal(git(r.seed, 'show', 'HEAD:' + path), value);
    }
    assert.equal(show(r.origin, settings), '2');
    assert.doesNotMatch(git(r.origin, 'ls-tree', '-r', '--name-only', 'main'), /group.json|beta/);
  });

  for (const path of ['sections/header.liquid', 'config/settings_schema.json']) {
    it(`blocks non-default shared conflicts in ${path}`, () => {
      const r = scenario({
        source: 'live-alpha', isDefault: false,
        base: { [settings]: '1', [path]: '"base"' },
        mainChanges: { [path]: '"main"' },
        sourceChanges: { [settings]: '2', [path]: '"live"' },
      });
      assert.notEqual(r.status, 0);
      assert.equal(git(r.origin, 'rev-parse', 'main'), r.before);
    });
  }

  function liquidFailure() {
    const copies = value => ({ 'sections/a.liquid': value, 'stores/alpha/sections/b.liquid': value });
    return scenario({
      source: 'live-alpha', isDefault: true, base: copies('base'),
      mainChanges: copies('main'), sourceChanges: copies('live'),
    });
  }

  it('lists every Liquid conflict and leaves main untouched', () => {
    const r = liquidFailure();
    assert.notEqual(r.status, 0);
    assert.match(r.output, /::error::.*sections\/a\.liquid.*stores\/alpha\/sections\/b\.liquid/);
    assert.equal(git(r.origin, 'rev-parse', 'main'), r.before);
  });

  it('staging stops on store JSON conflicts', () => {
    const r = scenario({
      source: 'staging-alpha', isDefault: true,
      base: { [settings]: '{}' }, mainChanges: { [settings]: '{"a":1}' },
      sourceChanges: { [settings]: '{"a":2}' },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.output, /Unexpected merge conflict in stores\/alpha/);
    assert.equal(git(r.origin, 'rev-parse', 'main'), r.before);
  });

  for (const isDefault of [true, false]) {
    it(`preserves the entire other store tree (default=${isDefault})`, () => {
      const r = scenario({
        source: 'live-alpha', isDefault,
        base: { [settings]: '{}', 'stores/beta/a.json': '1', 'stores/beta/b.json': '2', 'stores/beta/c.json': '3' },
        mainChanges: { 'stores/beta/c.json': '4' },
        sourceChanges: {
          [settings]: '{"a":2}', 'stores/beta/a.json': '5', 'stores/beta/b.json': null,
          'stores/beta/c.json': '6', 'stores/beta/d.json': '7',
        },
      });
      assert.equal(r.status, 0, r.output);
      assert.equal(git(r.origin, 'rev-parse', 'main:stores/beta'), git(r.origin, 'rev-parse', r.before + ':stores/beta'));
      assert.equal(show(r.origin, settings), '{"a":2}');
    });
  }

  it('rejects invalid JSON even when Git merges cleanly', () => {
    const r = scenario({
      source: 'live-alpha', isDefault: true, base,
      mainChanges: { 'package.json': pkg('3.0.0') },
      sourceChanges: { [settings]: '/* generated */\n{"broken":}' },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.output, /Invalid JSON in stores\/alpha/);
    assert.equal(git(r.origin, 'rev-parse', 'main'), r.before);
  });

  it('opens, updates and closes one issue for the failing branch', () => {
    const r = liquidFailure();
    const root = r.env.RUNNER_TEMP;
    write(root, { gh: `#!/bin/bash
set -eu
if [ "$1" = api ]; then
  echo '[{"title":"Hotfix backport failed for live-beta","number":9}]'
  if [ -f "$RUNNER_TEMP/title" ]; then
    jq -n --arg title "$(cat "$RUNNER_TEMP/title")" '[{title:$title, number:42}]'
  fi
  exit 0
fi
echo "$@" >> "$RUNNER_TEMP/calls"
if [ "$2" = create ]; then echo "$6" > "$RUNNER_TEMP/title"; fi
` });
    chmodSync(join(root, 'gh'), 0o755);
    const script = extractStep(workflow, 'Track backport failures');
    const sha = git(r.origin, 'rev-parse', 'live-alpha');
    function track(i, result, outcome) {
      const run = spawnSync('bash', ['-e', '-c', script], {
        cwd: r.work, encoding: 'utf8',
        env: {
          ...r.env, PATH: root + ':' + process.env.PATH, COMMIT: sha, RESULT: result, BACKPORT_RESULT: outcome,
          GITHUB_REPOSITORY: 'example/theme', GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: String(i),
        },
      });
      assert.equal(run.status, 0, run.stderr);
    }
    track(0, 'failure', 'failure');
    track(1, 'failure', 'failure');
    git(r.seed, 'checkout', 'live-alpha');
    git(r.seed, 'merge', '--no-edit', '-Xours', 'main');
    git(r.seed, 'push', 'origin', 'HEAD');
    git(r.work, 'fetch', 'origin');
    assert.equal(checkBackport(r), false);
    track(2, 'success', 'skipped');
    assert.doesNotMatch(readFileSync(join(root, 'calls'), 'utf8'), /issue close/);
    git(r.seed, 'checkout', 'main');
    git(r.seed, 'merge', '--ff-only', 'live-alpha');
    git(r.seed, 'push', 'origin', 'HEAD');
    git(r.work, 'fetch', 'origin');
    assert.equal(checkBackport(r), false);
    track(3, 'success', 'skipped');
    const calls = readFileSync(join(root, 'calls'), 'utf8');
    assert.deepEqual(calls.match(/^issue (create|edit \d+|close \d+)/gm), ['issue create', 'issue edit 42', 'issue close 42']);
    assert.ok(calls.includes('Branch: live-alpha\nCommit: ' + sha));
    assert.ok(calls.includes('https://github.com/example/theme/actions/runs/1'));
    assert.ok(calls.includes('sections/a.liquid\nstores/alpha/sections/b.liquid'));
  });
});
