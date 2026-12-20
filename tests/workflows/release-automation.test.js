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
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  /** Run steps like the runner does: no `shell:` means `bash -e {0}`. Stops at the first failure. */
  function runJob(cwd, steps, { context = {}, env = {} } = {}) {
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
        env: { ...ENV, ...env, ...stepEnv, GITHUB_OUTPUT: out, PATH: `${bin}${delimiter}${process.env.PATH}` },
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
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(seed, 'init', '-q', '-b', 'main');
    git(seed, 'remote', 'add', 'origin', origin);
    writeFileSync(join(seed, 'config', 'settings_schema.json'), schema('3.1.4'));
    writeFileSync(join(seed, 'package.json'), '{\n  "name": "theme",\n  "version": "3.1.4"\n}\n');
    writeFileSync(join(seed, '.github', 'workflows', 'ci.yml'), 'name: CI\n');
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
  function versionBump(r, sha, { type = 'minor', changelog = '- a change', version = '' } = {}) {
    return runJob(checkout(r, 'refs/heads/main', sha), runSteps(BUMP_YML), {
      context: { 'inputs.bump_type': type, 'inputs.version': version, 'inputs.changelog': changelog },
    });
  }

  /** Run resolve + notes of Create Release and return tag, notes and status. */
  function createRelease(r, event, tag) {
    const sha = git(r.origin, 'rev-parse', event === 'push' ? `${tag}^{commit}` : 'main');
    const work = checkout(r, event === 'push' ? `refs/tags/${tag}` : 'refs/heads/main', sha);
    const steps = runSteps(RELEASE_YML).filter((s) =>
      ['Resolve release tag', 'Generate release notes from commits'].includes(s.name));
    assert.strictEqual(steps.length, 2);
    const res = runJob(work, steps, {
      context: { 'github.event_name': event },
      env: { GITHUB_REF: event === 'push' ? `refs/tags/${tag}` : 'refs/heads/main' },
    });
    const file = res.ctx['steps.notes.outputs.notes_file'];
    return { ...res, tag: res.ctx['steps.tag.outputs.tag_name'], notes: file ? readFileSync(join(work, file), 'utf-8') : '' };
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

  const mainSha = (r) => git(r.origin, 'rev-parse', 'main');
  const tags = (r) => git(r.origin, 'tag', '--sort=v:refname').split('\n').filter(Boolean);
  const bumps = (r) => git(r.origin, 'log', '--format=%s', 'main').split('\n').filter((s) => s.startsWith('chore(release): bump'));
  const versionAt = (r, ref) => JSON.parse(git(r.origin, 'show', `${ref}:config/settings_schema.json`))[0].theme_version;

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
      // GitHub's documented rule for the built-in token: a ref may not bring
      // workflow files that no branch tip has. Enforce it on origin.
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

    it('half-done release with later workflow changes on main: tags the tip, which GitHub accepts', () => {
      const r = repo();
      const { merge } = halfDone(r);
      const tip = commit(r, 'ci: update workflows', { '.github/workflows/ci.yml': 'name: CI 3\n' });
      const res = versionBump(r, merge);
      assert.strictEqual(res.status, 0, res.log);
      assert.strictEqual(git(r.origin, 'rev-parse', 'v3.2.0^{commit}'), tip);
      assert.strictEqual(versionAt(r, 'v3.2.0'), '3.2.0');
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
      git(r.seed, 'checkout', '-q', '--orphan', 'other');
      git(r.seed, 'commit', '-q', '-m', 'unrelated');
      git(r.seed, 'tag', 'v3.2.0');
      git(r.seed, 'push', '-q', 'origin', 'v3.2.0');
      git(r.seed, 'checkout', '-q', 'main');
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

  describe('create release', () => {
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
