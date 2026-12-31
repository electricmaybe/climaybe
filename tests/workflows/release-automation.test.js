// Runs the real steps of version-bump.yml and create-release.yml against
// throwaway git repositories: origin (bare) + a checkout that is in the same
// state actions/checkout@v4 leaves behind. Nothing here talks to GitHub.
import { mkdtempSync, rmSync, readFileSync, writeFileSync, chmodSync, mkdirSync, existsSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';

const SRC = join(process.cwd(), 'src', 'workflows');
const BUMP_YML = readFileSync(join(SRC, 'shared', 'version-bump.yml'), 'utf-8');
const HELPER = readFileSync(join(SRC, 'helpers', 'script-syntax.mjs'), 'utf-8');
const RELEASE_YML = readFileSync(join(SRC, 'build', 'create-release.yml'), 'utf-8');

// Started from a git hook, GIT_DIR & co. point at the real repository and win
// over cwd. Drop every inherited GIT_* variable so only the temp repos are touched.
const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const ENV = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GEMINI_API_KEY: '',
};

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env: ENV, encoding: 'utf-8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** One job of a workflow, as text. */
function job(yml, name) {
  const lines = yml.split('\n');
  const start = lines.indexOf(`  ${name}:`);
  assert.ok(start > 0, `job ${name} not found`);
  const end = lines.findIndex((l, i) => i > start && /^ {2}\w[\w-]*:$/.test(l));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

/** Steps of a workflow that have a `run: |` body, in file order. */
function runSteps(yml) {
  const lines = yml.split('\n');
  const steps = [];
  for (let i = 0; i < lines.length; i += 1) {
    const name = lines[i].match(/^ {6}- name: (.*)$/);
    if (!name) continue;
    let end = lines.findIndex((l, j) => j > i && /^ {0,6}\S/.test(l) && !/^ *#/.test(l));
    if (end < 0) end = lines.length;
    const block = lines.slice(i, end);
    const run = block.findIndex((l) => /^ {8}run: \|\s*$/.test(l));
    if (run < 0) continue;
    const bodyEnd = block.findIndex((l, j) => j > run && l.trim() !== '' && !l.startsWith(' '.repeat(10)));
    const body = block.slice(run + 1, bodyEnd < 0 ? undefined : bodyEnd);
    const head = block.slice(0, run);
    const env = {};
    const envAt = head.findIndex((l) => /^ {8}env:\s*$/.test(l));
    for (let j = envAt + 1; envAt >= 0 && j < head.length; j += 1) {
      const m = head[j].match(/^ {10}(\w+): (.*)$/);
      if (!m) break;
      env[m[1]] = m[2];
    }
    steps.push({
      name: name[1],
      id: head.map((l) => l.match(/^ {8}id: (\S+)/)?.[1]).find(Boolean),
      if: head.map((l) => l.match(/^ {8}if: (.+)$/)?.[1]).find(Boolean),
      env,
      script: body.map((l) => l.slice(10)).join('\n'),
    });
  }
  return steps;
}

/** Parse single-line `key=value` step outputs. */
function outputs(file) {
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, 'utf-8')
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
}

describe('release automation steps', () => {
  let tmp;
  let bin;
  let n = 0;

  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'climaybe-release-'));
    bin = join(tmp, 'bin');
    mkdirSync(bin);
    // No real waiting between push attempts.
    writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'sleep'), 0o755);
    // Same arguments as the real one, but a tar file: `zip` is not installed everywhere.
    writeFileSync(join(bin, 'zip'), '#!/bin/sh\nshift\nout=$1\nshift\nexec tar -cf "$out" "$@"\n');
    chmodSync(join(bin, 'zip'), 0o755);
    // The few gh calls of create-release.yml, answered from the bare origin and a list of released tags.
    writeFileSync(join(bin, 'gh'), `#!/bin/sh
[ "$2" = --paginate ] && { shift; set -- api "$2"; }
case "$1 $2" in
  "api "*/commits/*) git --git-dir="$FAKE_ORIGIN" log -1 --format=%s "\${2##*/}" ;;
  "api "*/compare/*...main) RANGE=\${2##*/}; git --git-dir="$FAKE_ORIGIN" log --reverse --format=%s "\${RANGE%...main}..main" ;;
  "api "*/git/matching-refs/tags/v) git --git-dir="$FAKE_ORIGIN" for-each-ref --format='%(refname)' 'refs/tags/v*' ;;
  "api "*/releases/tags/*) grep -Fxq "\${2##*/}" "$FAKE_RELEASES" ;;
  "release view") grep -Fxq "$3" "$FAKE_RELEASES" ;;
  "release list") cat "$FAKE_RELEASES" ;;
  "release edit") echo "$3 $4" >> "$FAKE_RELEASES.edits" ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
`);
    chmodSync(join(bin, 'gh'), 0o755);
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  /** Run steps like the runner does: no `shell:` means `bash -e {0}`. Stops at the first failure. */
  function runJob(cwd, steps, { context = {}, env = {}, path = '' } = {}) {
    const ctx = { ...context };
    const fill = (text) =>
      text.replace(/\$\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => ctx[key] ?? '');
    const truthy = (cond) => {
      const m = cond.match(/^([\w.]+) (==|!=) '([^']*)'$/);
      assert.ok(m, `unsupported step condition: ${cond}`);
      return m[2] === '==' ? (ctx[m[1]] ?? '') === m[3] : (ctx[m[1]] ?? '') !== m[3];
    };
    let log = '';
    for (const step of steps) {
      if (step.if && !truthy(step.if)) continue;
      const dir = mkdtempSync(join(tmp, 'step-'));
      const script = join(dir, 'step.sh');
      const out = join(dir, 'output');
      writeFileSync(script, fill(step.script));
      const stepEnv = Object.fromEntries(Object.entries(step.env).map(([k, v]) => [k, fill(v)]));
      const r = spawnSync('bash', ['-e', script], {
        cwd,
        encoding: 'utf-8',
        env: { ...ENV, ...env, ...stepEnv, GITHUB_OUTPUT: out, RUNNER_TEMP: tmp, GITHUB_STEP_SUMMARY: '', PATH: [path, bin, process.env.PATH].filter(Boolean).join(delimiter) },
      });
      log += `--- ${step.name}\n${r.stdout}${r.stderr}`;
      for (const [k, v] of Object.entries(outputs(out))) ctx[`steps.${step.id}.outputs.${k}`] = v;
      if (r.status !== 0) return { status: r.status, failedStep: step.name, log, ctx };
    }
    return { status: 0, log, ctx };
  }

  const schema = (v) => `${JSON.stringify([{ name: 'theme_info', theme_version: v }], null, 2)}\n`;

  /** origin + seed clone with one commit on main at version 3.1.4. */
  function repo({ tag = 'annotated' } = {}) {
    const root = join(tmp, `case-${(n += 1)}`);
    const seed = join(root, 'seed');
    const origin = join(root, 'origin.git');
    mkdirSync(join(seed, 'config'), { recursive: true });
    mkdirSync(join(seed, '.github', 'workflows'), { recursive: true });
    mkdirSync(join(seed, '.github', 'climaybe'));
    writeFileSync(join(seed, '.github', 'climaybe', 'script-syntax.mjs'), HELPER);
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    writeFileSync(join(root, 'releases'), '');
    git(seed, 'init', '-q', '-b', 'main');
    git(seed, 'remote', 'add', 'origin', origin);
    writeFileSync(join(seed, 'config', 'settings_schema.json'), schema('3.1.4'));
    writeFileSync(join(seed, 'package.json'), '{\n  "name": "theme",\n  "version": "3.1.4"\n}\n');
    writeFileSync(join(seed, '.github', 'workflows', 'ci.yml'), 'name: CI\n');
    for (const dir of ['assets', 'layout', 'locales', 'sections', 'snippets', 'templates']) {
      mkdirSync(join(seed, dir));
      writeFileSync(join(seed, dir, 'first.txt'), 'first\n');
    }
    const r = { root, seed, origin };
    commit(r, 'feat: first version');
    if (tag === 'annotated') git(seed, 'tag', '-a', 'v3.1.4', '-m', 'Release v3.1.4');
    if (tag === 'lightweight') git(seed, 'tag', 'v3.1.4');
    git(seed, 'push', '-q', 'origin', 'main', '--tags');
    return r;
  }

  /** Commit on the current branch of the seed clone and push it. */
  function commit(r, message, files = { 'notes.txt': message }) {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(r.seed, f), text);
    git(r.seed, 'add', '-A');
    git(r.seed, 'commit', '-q', '--allow-empty', '-m', message);
    git(r.seed, 'push', '-q', 'origin', 'HEAD');
    return git(r.seed, 'rev-parse', 'HEAD');
  }

  /** Merge staging into main with a merge commit; returns the merge sha (GITHUB_SHA of the run). */
  function mergeStaging(r, files = { 'section.liquid': `${n}` }, subject = 'feat: new section') {
    git(r.seed, 'checkout', '-q', '-B', 'staging');
    commit(r, subject, files);
    return mergeStagingAsIs(r);
  }

  function mergeStagingAsIs(r) {
    git(r.seed, 'checkout', '-q', 'main');
    git(r.seed, 'merge', '-q', '--no-ff', 'staging', '-m', 'Merge pull request #12 from example/staging');
    git(r.seed, 'push', '-q', 'origin', 'main');
    return git(r.seed, 'rev-parse', 'HEAD');
  }

  /** What actions/checkout@v4 (fetch-depth: 0) does for a ref + sha. */
  function checkout(r, ref, sha) {
    const work = join(r.root, `work-${(n += 1)}`);
    mkdirSync(work);
    git(work, 'init', '-q', '-b', 'unused');
    git(work, 'remote', 'add', 'origin', r.origin);
    const fetch = (...specs) => git(work, 'fetch', '-q', '--no-tags', 'origin', ...specs);
    fetch('+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*');
    if (ref.startsWith('refs/tags/')) {
      // ref-helper.ts testRef(): an annotated tag object never equals the commit,
      // so checkout fetches `+<commit>:refs/tags/<name>` over the real tag.
      if (git(work, 'rev-parse', ref) !== sha) fetch(`+${sha}:${ref}`);
      git(work, 'checkout', '-q', '--detach', ref);
    } else {
      const branch = ref.slice('refs/heads/'.length);
      if (git(work, 'rev-parse', `refs/remotes/origin/${branch}`) !== sha) fetch(`+${sha}:refs/remotes/origin/${branch}`);
      git(work, 'checkout', '-q', '-B', branch, `refs/remotes/origin/${branch}`);
    }
    return work;
  }

  /** Run every step of the version-bump job for a run whose GITHUB_SHA is `sha`. */
  function versionBump(r, sha, { type = 'minor', changelog = '- a change', version = '', path = '' } = {}) {
    return runJob(checkout(r, 'refs/heads/main', sha), runSteps(BUMP_YML), {
      path,
      context: { 'inputs.bump_type': type, 'inputs.version': version, 'inputs.changelog': changelog },
    });
  }

  /**
   * Run Create Release: the gate, then the build job.
   * `runSha` and `workflow` describe the run that triggered it (workflow_run only).
   */
  function createRelease(r, event, tag, { runSha = mainSha(r), workflow = 'Post-Merge Tag' } = {}) {
    const ref = event === 'push' ? `refs/tags/${tag}` : 'refs/heads/main';
    const sha = git(r.origin, 'rev-parse', `${ref}^{commit}`);
    const releases = join(r.root, 'releases');
    const options = {
      context: {
        'github.event_name': event,
        'github.repository': 'example/theme',
        'github.event.workflow_run.name': workflow,
        'github.event.workflow_run.head_sha': runSha,
      },
      env: { GITHUB_EVENT_NAME: event, GITHUB_REF: ref, FAKE_ORIGIN: r.origin, FAKE_RELEASES: releases },
    };
    const gate = runJob(checkout(r, ref, sha), runSteps(job(RELEASE_YML, 'gate')), options);
    if (gate.status !== 0 || gate.ctx['steps.gate.outputs.proceed'] !== 'true') return { ...gate, tag: '', notes: '' };

    const build = job(RELEASE_YML, 'build');
    const work = checkout(r, ref, sha);
    // Creating the release is an action, not a script; take it as done before the steps after it.
    const at = build.indexOf('      - name: Create Release\n');
    const res = runJob(work, runSteps(build.slice(0, at)), options);
    const exists = res.ctx['steps.release_check.outputs.release_exists'] === 'true';
    if (res.status !== 0 || exists) return { ...res, log: gate.log + res.log, tag: '', notes: '' };
    const released = res.ctx['steps.tag.outputs.tag_name'];
    writeFileSync(releases, `${readFileSync(releases, 'utf-8')}${released}\n`);
    const end = runJob(work, runSteps(build.slice(at)), { ...options, context: res.ctx });
    return {
      ...end,
      log: gate.log + res.log + end.log,
      tag: released,
      notes: readFileSync(join(work, res.ctx['steps.notes.outputs.notes_file']), 'utf-8'),
      archived: (file) => {
        const out = spawnSync('tar', ['-xOf', join(work, 'release.zip'), `./${file}`], { encoding: 'utf-8' });
        return out.status === 0 ? out.stdout : null;
      },
    };
  }

  /** Make origin refuse tag updates; `times` limits it to the first attempts. */
  function refuseTags(r, times = Infinity) {
    const count = join(r.root, 'refusals');
    writeFileSync(count, '');
    const hook = join(r.origin, 'hooks', 'update');
    writeFileSync(hook, `#!/bin/sh
case "$1" in refs/tags/*) ;; *) exit 0 ;; esac
[ "$(wc -l < "${count}")" -lt ${times === Infinity ? 999 : times} ] || exit 0
echo x >> "${count}"
exit 1
`);
    chmodSync(hook, 0o755);
    return { allow: () => rmSync(hook), count: () => readFileSync(count, 'utf-8').split('x').length - 1 };
  }

  /**
   * Move origin's main right before the first push of a job, so after its fetch.
   * Returns the PATH entry for runJob. `sha` must already exist on origin.
   */
  function moveMainBeforePush(r, sha) {
    const dir = join(r.root, 'git-wrapper');
    mkdirSync(dir);
    const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    writeFileSync(join(dir, 'git'), `#!/bin/sh
if [ "$1" = push ] && [ ! -e "${dir}/moved" ]; then
  touch "${dir}/moved"
  "${real}" --git-dir="${r.origin}" update-ref refs/heads/main ${sha}
fi
exec "${real}" "$@"
`);
    chmodSync(join(dir, 'git'), 0o755);
    return dir;
  }

  /** Put origin's main back to `sha`; the commits after it stay available as branch `later`. */
  function rewindMain(r, sha) {
    git(r.origin, 'update-ref', 'refs/heads/later', 'main');
    git(r.origin, 'update-ref', 'refs/heads/main', sha);
  }

  /** Tag something that shares no history with main. */
  function unrelatedTag(r, name) {
    git(r.seed, 'checkout', '-q', '--orphan', 'other');
    git(r.seed, 'commit', '-q', '--allow-empty', '-m', 'unrelated');
    git(r.seed, 'tag', name);
    git(r.seed, 'push', '-q', 'origin', name);
    git(r.seed, 'checkout', '-q', 'main');
  }

  const mainSha = (r) => git(r.origin, 'rev-parse', 'main');
  const tags = (r) => git(r.origin, 'tag', '--sort=v:refname').split('\n').filter(Boolean);
  const bumps = (r) => git(r.origin, 'log', '--format=%s', 'main').split('\n').filter((s) => s.startsWith('chore(release): bump'));
  const versionAt = (r, ref) => JSON.parse(git(r.origin, 'show', `${ref}:config/settings_schema.json`))[0].theme_version;

  const BROKEN = { 'assets/index.js': 'const a = 1;\nconst b = 2;\nconst a = 3;\n' };

  it('a script that does not parse stops the version bump: no commit, no tag', () => {
    const r = repo();
    const sha = mergeStaging(r, BROKEN);
    const res = versionBump(r, sha);
    assert.strictEqual(res.failedStep, 'Check that the theme scripts parse', res.log);
    assert.match(res.log, /assets\/index\.js:3:7 — Identifier 'a' has already been declared/);
    assert.strictEqual(mainSha(r), sha);
    assert.deepStrictEqual(tags(r), ['v3.1.4']);
  });

  it('a tag with a script that does not parse gets no release, also when main is fixed', () => {
    const r = repo();
    commit(r, 'feat: broken', BROKEN);
    git(r.seed, 'tag', '-a', 'v3.2.0', '-m', 'Release v3.2.0');
    git(r.seed, 'push', '-q', 'origin', 'v3.2.0');
    commit(r, 'chore(release): bump version to v3.2.0', { 'assets/index.js': 'const a = 1;\n' });
    const res = createRelease(r, 'workflow_run');
    assert.strictEqual(res.failedStep, 'Check that the theme scripts parse', res.log);
    assert.strictEqual(readFileSync(join(r.root, 'releases'), 'utf-8'), '');
  });

  /** The state the old workflow left: version commit on main, tag missing. */
  function halfDone(r) {
    const merge = mergeStaging(r);
    const bump = commit(r, 'chore(release): bump version to v3.2.0', { 'config/settings_schema.json': schema('3.2.0') });
    return { merge, bump };
  }

  describe('version bump', () => {
    it('ends a staging → main merge with version commit, annotated tag and release notes', () => {
      const r = repo();
      const res = versionBump(r, mergeStaging(r));
      assert.strictEqual(res.status, 0, res.log);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.0']);
      assert.strictEqual(git(r.origin, 'cat-file', '-t', 'v3.2.0'), 'tag');
      assert.strictEqual(git(r.origin, 'rev-parse', 'v3.2.0^{commit}'), mainSha(r));
      assert.strictEqual(versionAt(r, 'main'), '3.2.0');
      const rel = createRelease(r, 'workflow_run');
      assert.strictEqual(rel.status, 0, rel.log);
      assert.strictEqual(rel.tag, 'v3.2.0');
      assert.match(rel.notes, /- feat: new section/);
    });

    it('does the same when the merge adds and changes workflow files', () => {
      const r = repo();
      const merge = mergeStaging(r, { '.github/workflows/new.yml': 'name: New\n', '.github/workflows/ci.yml': 'name: CI 2\n' });
      // A refusal described in a public report, not a documented rule: a ref may
      // not bring workflow files that no branch tip has. Enforce it on origin.
      const hook = join(r.origin, 'hooks', 'update');
      writeFileSync(hook, `#!/bin/sh
for b in $(git for-each-ref --format='%(refname)' refs/heads); do
  git diff --quiet "$b" "$3^{commit}" -- .github/workflows && exit 0
done
echo "refusing to allow a GitHub App to create or update workflow"
exit 1
`);
      chmodSync(hook, 0o755);
      const res = versionBump(r, merge);
      assert.strictEqual(res.status, 0, res.log);
      assert.strictEqual(git(r.origin, 'rev-parse', 'v3.2.0^{commit}'), mainSha(r));
      const rel = createRelease(r, 'workflow_run');
      assert.strictEqual(rel.status, 0, rel.log);
      assert.strictEqual(rel.tag, 'v3.2.0');
    });

    it('leaves main untouched when the tag push is refused, and a re-run finishes', () => {
      const r = repo();
      const merge = mergeStaging(r);
      const refusal = refuseTags(r);
      const res = versionBump(r, merge);
      assert.notStrictEqual(res.status, 0);
      assert.strictEqual(mainSha(r), merge, 'version commit must not reach main without its tag');
      assert.deepStrictEqual(tags(r), ['v3.1.4']);
      refusal.allow();
      const again = versionBump(r, merge);
      assert.strictEqual(again.status, 0, again.log);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.0']);
      assert.strictEqual(bumps(r).length, 1);
    });

    it('retries a refusal that goes away', () => {
      const r = repo();
      const merge = mergeStaging(r);
      const refusal = refuseTags(r, 1);
      const res = versionBump(r, merge);
      assert.strictEqual(res.status, 0, res.log);
      assert.strictEqual(refusal.count(), 1);
      assert.strictEqual(git(r.origin, 'rev-parse', 'v3.2.0^{commit}'), mainSha(r));
    });

    it('re-run after a half-done release adds the missing tag without a second bump', () => {
      const r = repo();
      const { merge, bump } = halfDone(r);
      const res = versionBump(r, merge);
      assert.strictEqual(res.status, 0, res.log);
      assert.strictEqual(mainSha(r), bump);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.0']);
      assert.strictEqual(git(r.origin, 'rev-parse', 'v3.2.0^{commit}'), bump);
      assert.match(git(r.origin, 'tag', '-l', '--format=%(contents)', 'v3.2.0'), /- a change/);
      assert.strictEqual(createRelease(r, 'workflow_run').tag, 'v3.2.0');
    });

    it('a new run that starts on the half-done version commit finishes it too', () => {
      const r = repo();
      const { bump } = halfDone(r);
      const res = versionBump(r, bump, { type: 'patch' });
      assert.strictEqual(res.status, 0, res.log);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.0']);
      assert.strictEqual(mainSha(r), bump);
    });

    it('half-done release with later commits on main: tags the version commit', () => {
      const r = repo();
      const { merge, bump } = halfDone(r);
      const later = commit(r, 'fix: later hotfix');
      const res = versionBump(r, merge);
      assert.strictEqual(res.status, 0, res.log);
      assert.strictEqual(git(r.origin, 'rev-parse', 'v3.2.0^{commit}'), bump);
      assert.strictEqual(mainSha(r), later);
    });

    it('half-done release with later workflow changes on main: tags the tip', () => {
      const r = repo();
      const { merge } = halfDone(r);
      const tip = commit(r, 'ci: update workflows', { '.github/workflows/ci.yml': 'name: CI 3\n' });
      const res = versionBump(r, merge);
      assert.strictEqual(res.status, 0, res.log);
      assert.strictEqual(git(r.origin, 'rev-parse', 'v3.2.0^{commit}'), tip);
      assert.strictEqual(versionAt(r, 'v3.2.0'), '3.2.0');
      // That tag is not on the version commit, but a re-run must still take it as complete.
      const again = versionBump(r, merge);
      assert.strictEqual(again.status, 0, again.log);
      assert.strictEqual(mainSha(r), tip);
    });

    it('re-run of a finished release changes nothing', () => {
      const r = repo();
      const merge = mergeStaging(r);
      assert.strictEqual(versionBump(r, merge).status, 0);
      const done = mainSha(r);
      const res = versionBump(r, merge);
      assert.strictEqual(res.status, 0, res.log);
      assert.strictEqual(mainSha(r), done);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.0']);
    });

    it('re-run of a finished release changes nothing when the files already had the version', () => {
      const r = repo();
      const merge = mergeStaging(r, {
        'config/settings_schema.json': schema('3.2.0'),
        'package.json': '{\n  "name": "theme",\n  "version": "3.2.0"\n}\n',
      });
      assert.strictEqual(versionBump(r, merge).status, 0);
      assert.strictEqual(versionBump(r, merge).status, 0);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.0']);
    });

    it('the next release never goes below an older version commit without a tag', () => {
      const r = repo();
      halfDone(r);
      const res = versionBump(r, commit(r, 'fix: later hotfix'), { type: 'patch' });
      assert.strictEqual(res.status, 0, res.log);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.1']);
      assert.strictEqual(versionAt(r, 'main'), '3.2.1');
    });

    it('refuses before pushing when the version tag already exists somewhere else', () => {
      const r = repo();
      unrelatedTag(r, 'v3.2.0');
      const merge = mergeStaging(r);
      assert.notStrictEqual(versionBump(r, merge).status, 0);
      assert.strictEqual(mainSha(r), merge);
    });

    it('works with lightweight earlier tags and an explicit version', () => {
      const r = repo({ tag: 'lightweight' });
      const res = versionBump(r, mergeStaging(r), { version: '4.0', changelog: '' });
      assert.strictEqual(res.status, 0, res.log);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v4.0.0']);
    });

    it('works when there is no earlier tag', () => {
      const r = repo({ tag: 'none' });
      const res = versionBump(r, mergeStaging(r));
      assert.strictEqual(res.status, 0, res.log);
      assert.deepStrictEqual(tags(r), ['v3.2.0']);
      const rel = createRelease(r, 'workflow_run');
      assert.strictEqual(rel.status, 0, rel.log);
      assert.doesNotMatch(rel.notes, /Changes since/);
      assert.match(rel.notes, /- feat: first version/);
    });

    it('fetches tags even when a local tag differs from origin', () => {
      const r = repo();
      const work = checkout(r, 'refs/heads/main', mergeStaging(r));
      git(work, 'tag', '-f', 'v3.1.4', 'v3.1.4^{commit}');
      const res = runJob(work, runSteps(BUMP_YML), { context: { 'inputs.bump_type': 'minor' } });
      assert.strictEqual(res.status, 0, res.log);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.0']);
    });
  });

  describe('version bump while main moves', () => {
    it('a staging merge during the nightly run stays a minor release', () => {
      const r = repo();
      const start = commit(r, 'fix: hotfix');
      const merge = mergeStaging(r);
      const nightly = versionBump(r, start, { type: 'patch' });
      assert.strictEqual(nightly.status, 0, nightly.log);
      assert.strictEqual(mainSha(r), merge, 'the nightly run must leave the merge alone');
      assert.deepStrictEqual(tags(r), ['v3.1.4']);
      const res = versionBump(r, merge);
      assert.strictEqual(res.status, 0, res.log);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.0']);
    });

    it('the same when staging is merged between the fetch and the push of the nightly run', () => {
      const r = repo();
      const start = commit(r, 'fix: hotfix');
      const merge = mergeStaging(r);
      rewindMain(r, start);
      const nightly = versionBump(r, start, { type: 'patch', path: moveMainBeforePush(r, merge) });
      assert.strictEqual(nightly.status, 0, nightly.log);
      assert.strictEqual(mainSha(r), merge);
      assert.deepStrictEqual(tags(r), ['v3.1.4']);
      assert.strictEqual(versionBump(r, merge).status, 0);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.0']);
    });

    it('a nightly run that starts on the staging merge does not replace its minor release', () => {
      const r = repo();
      const merge = mergeStaging(r);
      assert.strictEqual(versionBump(r, merge, { type: 'patch' }).status, 0);
      const res = versionBump(r, merge);
      assert.strictEqual(res.status, 0, res.log);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.1.5', 'v3.2.0']);
      assert.strictEqual(versionAt(r, 'main'), '3.2.0');
      assert.strictEqual(createRelease(r, 'workflow_run', '', { runSha: merge }).tag, 'v3.2.0');
    });

    it('fetches again for the next attempt when main moves after the fetch', () => {
      const r = repo();
      const merge = mergeStaging(r);
      const later = commit(r, 'fix: later hotfix');
      rewindMain(r, merge);
      const res = versionBump(r, merge, { path: moveMainBeforePush(r, later) });
      assert.strictEqual(res.status, 0, res.log);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.0']);
      assert.strictEqual(git(r.origin, 'rev-parse', 'main^'), later);
      assert.strictEqual(git(r.origin, 'rev-parse', 'v3.2.0^{commit}'), mainSha(r));
      assert.strictEqual(bumps(r).length, 1);
    });
  });

  describe('version bump and existing history', () => {
    it('ignores a version commit from before the current release tag', () => {
      const r = repo({ tag: 'none' });
      commit(r, 'chore(release): bump version to v8.0.0');
      commit(r, 'feat: start of this theme');
      git(r.seed, 'tag', '-a', 'v3.1.5', '-m', 'Release v3.1.5');
      git(r.seed, 'push', '-q', 'origin', 'v3.1.5');
      const res = versionBump(r, mergeStaging(r));
      assert.strictEqual(res.status, 0, res.log);
      assert.deepStrictEqual(tags(r), ['v3.1.5', 'v3.2.0']);
    });

    it('ignores a version commit that came in through the merged branch', () => {
      const r = repo();
      git(r.seed, 'checkout', '-q', '-B', 'staging');
      commit(r, 'chore(release): bump version to v8.0.0');
      git(r.seed, 'checkout', '-q', 'main');
      const res = versionBump(r, mergeStagingAsIs(r));
      assert.strictEqual(res.status, 0, res.log);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.0']);
    });

    it('fails when the tag of the version commit points to an unrelated commit', () => {
      const r = repo();
      const { merge, bump } = halfDone(r);
      unrelatedTag(r, 'v3.2.0');
      const res = versionBump(r, merge);
      assert.notStrictEqual(res.status, 0, res.log);
      assert.match(res.log, /::error::Tag v3\.2\.0 points to [0-9a-f]{40}, but its version commit is/);
      assert.ok(res.log.includes(bump));
      assert.strictEqual(mainSha(r), bump);
    });

    it('fails when the tag of the version commit is on another commit of main', () => {
      const r = repo();
      const { merge } = halfDone(r);
      commit(r, 'fix: later hotfix');
      git(r.seed, 'tag', 'v3.2.0');
      git(r.seed, 'push', '-q', 'origin', 'v3.2.0');
      assert.notStrictEqual(versionBump(r, merge).status, 0);
    });

    it('a re-run with an explicit version finds its own version commit', () => {
      const r = repo();
      const merge = mergeStaging(r);
      assert.strictEqual(versionBump(r, merge, { version: '4.0' }).status, 0);
      const done = mainSha(r);
      const res = versionBump(r, merge, { version: '4.0' });
      assert.strictEqual(res.status, 0, res.log);
      assert.strictEqual(mainSha(r), done);
    });

    it('calls the workflow-file refusal a possible cause from a public report', () => {
      assert.doesNotMatch(BUMP_YML, /built-in token may not/);
      assert.match(BUMP_YML, /not a documented rule: one public report[\s\S]{0,250}possible cause/);
    });
  });

  describe('create release', () => {
    it('releases the tag that a re-run completed, not a newer one', () => {
      const r = repo();
      const { merge } = halfDone(r);
      const next = mergeStaging(r, { 'sections/next.txt': 'next\n' }, 'feat: next section');
      assert.strictEqual(versionBump(r, next).status, 0);
      assert.strictEqual(createRelease(r, 'workflow_run', '', { runSha: next }).tag, 'v3.3.0');
      assert.strictEqual(versionBump(r, merge).status, 0);
      assert.deepStrictEqual(tags(r), ['v3.1.4', 'v3.2.0', 'v3.3.0']);
      const rel = createRelease(r, 'workflow_run', '', { runSha: merge });
      assert.strictEqual(rel.status, 0, rel.log);
      assert.strictEqual(rel.tag, 'v3.2.0');
      assert.strictEqual(rel.archived('sections/next.txt'), null);
      assert.strictEqual(readFileSync(join(r.root, 'releases.edits'), 'utf-8'), 'v3.3.0 --latest\n');
    });

    it('builds the archive from the tag, not from the tip of main', () => {
      const r = repo();
      const merge = mergeStaging(r, { 'sections/new.txt': 'released\n' });
      assert.strictEqual(versionBump(r, merge).status, 0);
      git(r.seed, 'pull', '-q', '--ff-only', 'origin', 'main');
      commit(r, 'fix: after the release', { 'sections/new.txt': 'later\n' });
      const rel = createRelease(r, 'workflow_run', '', { runSha: merge });
      assert.strictEqual(rel.status, 0, rel.log);
      assert.strictEqual(rel.tag, 'v3.2.0');
      assert.strictEqual(rel.archived('sections/new.txt'), 'released\n');
    });

    it('does nothing when the tag already has a release', () => {
      const r = repo();
      const merge = mergeStaging(r);
      assert.strictEqual(versionBump(r, merge).status, 0);
      assert.strictEqual(createRelease(r, 'workflow_run', '', { runSha: merge }).tag, 'v3.2.0');
      const again = createRelease(r, 'workflow_run', '', { runSha: merge });
      assert.strictEqual(again.status, 0, again.log);
      assert.strictEqual(again.tag, '');
    });

    /** Tag the tip of main as v3.2.0 with the given commits since v3.1.4. */
    function release(kind, subjects) {
      const r = repo();
      for (const s of subjects) commit(r, s);
      git(r.seed, 'tag', ...(kind === 'annotated' ? ['-a', 'v3.2.0', '-m', 'Release v3.2.0'] : ['v3.2.0']));
      git(r.seed, 'push', '-q', 'origin', 'v3.2.0');
      return r;
    }

    for (const kind of ['annotated', 'lightweight']) {
      for (const event of ['push', 'workflow_run']) {
        it(`writes notes for a tag (${kind}) on ${event}`, () => {
          const rel = createRelease(release(kind, ['feat: add a thing']), event, 'v3.2.0');
          assert.strictEqual(rel.status, 0, rel.log);
          assert.strictEqual(rel.tag, 'v3.2.0');
          assert.match(rel.notes, /_Changes since v3\.1\.4_[\s\S]*- feat: add a thing/);
          assert.doesNotMatch(rel.notes, /first version/);
        });
      }
    }

    it('writes notes when no commit subject is conventional', () => {
      const rel = createRelease(release('annotated', ['Add a thing', 'Tidy up']), 'workflow_run', 'v3.2.0');
      assert.strictEqual(rel.status, 0, rel.log);
      assert.match(rel.notes, /- Add a thing/);
    });

    it('writes notes when every commit is automation noise', () => {
      const rel = createRelease(release('annotated', ['Merge pull request #7 from example/fix']), 'workflow_run', 'v3.2.0');
      assert.strictEqual(rel.status, 0, rel.log);
      assert.match(rel.notes, /No notable merchant-facing changes/);
    });

    it('compares an older tag with the tag before it, not with a newer one', () => {
      const r = release('annotated', ['feat: add a thing']);
      commit(r, 'feat: much later');
      git(r.seed, 'tag', '-a', 'v3.3.0', '-m', 'Release v3.3.0');
      git(r.seed, 'push', '-q', 'origin', 'v3.3.0');
      const rel = createRelease(r, 'push', 'v3.2.0');
      assert.strictEqual(rel.status, 0, rel.log);
      assert.match(rel.notes, /_Changes since v3\.1\.4_/);
      assert.doesNotMatch(rel.notes, /first version|much later/);
    });
  });
});
