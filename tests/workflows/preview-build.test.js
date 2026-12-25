import '../clear-git-env.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import yaml from 'js-yaml';

// Compiled files: committed on long-lived branches only, built for every PR preview. The steps run
// here with a stand-in `npm` and `npx`.

const load = (file) => yaml.load(readFileSync(join(process.cwd(), 'src', 'workflows', file), 'utf8'));
const on = (wf) => wf.on || wf[true];
const BRANCH_BUILD = load('build/reusable-build.yml').jobs.build;
const PREPARE_WF = load('preview/reusable-prepare-pr-preview.yml');
const { prepare: PREPARE, build: BUILD } = PREPARE_WF.jobs;
const UPDATE = load('preview/pr-update.yml');
const REDEPLOY = load('preview/pr-preview-redeploy.yml');
const PUBLISH = load('preview/reusable-publish-pr-preview-store.yml').jobs.publish;
const SHARE = load('preview/reusable-share-theme.yml').jobs;

const tmp = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'climaybe-build-'));
  tmp.push(d);
  return d;
};
after(() => tmp.forEach((d) => rmSync(d, { recursive: true, force: true })));
const stepOf = (job, name) => {
  const s = job?.steps?.find((x) => String(x.name).startsWith(name));
  assert.ok(s, `step "${name}"`);
  return s;
};
const write = (root, files) => {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
};

function run(step, dir, env = {}, path = process.env.PATH) {
  for (const f of ['out', 'env', 'path', 'summary']) writeFileSync(join(dir, f), '');
  mkdirSync(join(dir, 'temp'), { recursive: true });
  const r = spawnSync('bash', ['-e', '-c', step.run], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: path, HOME: dir, RUNNER_TEMP: join(dir, 'temp'), GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: join(dir, 'out'), GITHUB_ENV: join(dir, 'env'),
      GITHUB_PATH: join(dir, 'path'), GITHUB_STEP_SUMMARY: join(dir, 'summary'), ...env,
    },
  });
  const outputs = Object.fromEntries(readFileSync(join(dir, 'out'), 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  return { status: r.status, log: `${r.stdout}${r.stderr}`, outputs, summary: readFileSync(join(dir, 'summary'), 'utf8') };
}

describe('compiled files are committed on long-lived branches and on PRs into main only', () => {
  const decide = (branch) => run(stepOf(BRANCH_BUILD, 'Decide whether to commit'), tempDir(), { BRANCH_NAME: branch }).outputs.commit;

  it('the branches are the base branches of pr-update.yml', () => {
    const list = on(UPDATE).pull_request.branches;
    assert.deepStrictEqual(list, ['main', 'staging', 'develop', 'staging-*', 'live-*']);
    const text = stepOf(BRANCH_BUILD, 'Decide whether to commit').run;
    assert.deepStrictEqual(/^\s*(\S+)\) COMMIT=true/m.exec(text)[1].split('|'), list);
    for (const pattern of list) assert.strictEqual(decide(pattern.replace('*', 'store-a')), 'true', pattern);
  });

  it('every other branch is a check without a commit', () => {
    for (const b of ['feature', 'feature/main', 'em-1-fix', 'hotfix-x', 'mainline', 'main-2', 'staging/x', 'staging-a/b', 'live', 'x-live-a', 'Staging', '']) assert.strictEqual(decide(b), 'false', b);
  });

  it('the commit step needs that decision, the build steps do not', () => {
    const names = BRANCH_BUILD.steps.map((s) => s.name);
    const commit = stepOf(BRANCH_BUILD, 'Commit and push changes');
    assert.match(commit.if, /&& steps\.commit\.outputs\.commit == 'true'$/);
    assert.ok(names.indexOf('Decide whether to commit the compiled files') < names.indexOf(commit.name));
    for (const name of ['Install dependencies', 'Build scripts', 'Run Tailwind build']) assert.doesNotMatch(stepOf(BRANCH_BUILD, name).if, /commit/);
    assert.strictEqual(BRANCH_BUILD.steps.filter((s) => /git (push|commit)/.test(s.run || '')).length, 1);
  });

  it('staging-<alias> gets the compiled files of main after the build there', () => {
    const sync = on(load('multi/main-to-staging-stores.yml')).workflow_run;
    assert.ok(sync.workflows.includes(load('build/build-pipeline.yml').name));
    assert.deepStrictEqual(sync.branches, ['main']);
  });
});

describe('a branch that commits compiled files builds everything it has sources for', () => {
  const plan = (env) => run(stepOf(BRANCH_BUILD, 'Decide which build steps'), tempDir(), { COMMIT: 'false', SCRIPTS: 'false', TW: 'false', HAS_SCR: 'true', HAS_STY: 'true', ...env }).outputs;

  it('there, a push without a script change still builds the scripts', () => {
    assert.deepStrictEqual(plan({ COMMIT: 'true' }), { build_ran: 'true', run_scripts: 'true', run_tailwind: 'true' });
    assert.deepStrictEqual(plan({ COMMIT: 'true', TW: 'true' }), { build_ran: 'true', run_scripts: 'true', run_tailwind: 'true' });
  });

  it('a step without source files stays off', () => {
    assert.deepStrictEqual(plan({ COMMIT: 'true', HAS_SCR: 'false' }), { build_ran: 'true', run_scripts: 'false', run_tailwind: 'true' });
    assert.deepStrictEqual(plan({ COMMIT: 'true', HAS_SCR: 'false', HAS_STY: 'false' }), { build_ran: 'false', run_scripts: 'false', run_tailwind: 'false' });
  });

  it('on any other branch the changed files decide, as before', () => {
    assert.deepStrictEqual(plan({ TW: 'true' }), { build_ran: 'true', run_scripts: 'false', run_tailwind: 'true' });
    assert.deepStrictEqual(plan({}), { build_ran: 'false', run_scripts: 'false', run_tailwind: 'false' });
  });

  it('the decision to commit comes first, and always', () => {
    const names = BRANCH_BUILD.steps.map((s) => s.name);
    const commit = stepOf(BRANCH_BUILD, 'Decide whether to commit');
    assert.ok(!commit.if);
    for (const later of ['Detect changed paths', 'Decide which build steps to run']) assert.ok(names.indexOf(commit.name) < names.indexOf(later), later);
    assert.strictEqual(stepOf(BRANCH_BUILD, 'Decide which build steps').env.COMMIT, '${{ steps.commit.outputs.commit }}');
    // The filter asks the API on a PR and has no permission for that; it is not needed there.
    assert.strictEqual(stepOf(BRANCH_BUILD, 'Detect changed paths').if, "steps.commit.outputs.commit != 'true'");
  });

  it('a bot push to live-*, which builds nothing, does not cancel a running build', () => {
    const cancel = load('build/build-pipeline.yml').concurrency['cancel-in-progress'];
    assert.strictEqual(cancel, "${{ !(startsWith(github.ref_name, 'live-') && contains(github.actor, '[bot]')) }}");
    assert.ok(load('build/build-pipeline.yml').jobs.build.if.includes("!(startsWith(github.ref_name, 'live-') && contains(github.actor, '[bot]'))"), 'the same condition skips the build');
  });
});

describe('a PR into main carries the compiled files', () => {
  const MESSAGE = 'chore(assets): update compiled javascript and css';
  const mainPr = () => load('build/main-pr-build.yml');

  it('runs when such a PR is opened, updated or moved to main', () => {
    const wf = mainPr();
    assert.deepStrictEqual(Object.keys(on(wf)), ['pull_request']);
    assert.deepStrictEqual(on(wf).pull_request, { types: ['opened', 'synchronize', 'reopened', 'edited'], branches: ['main'] });
    const { build } = wf.jobs;
    assert.strictEqual(build.uses, './.github/workflows/reusable-build.yml');
    assert.deepStrictEqual(build.permissions, { contents: 'write' });
    assert.deepStrictEqual(wf.permissions, {});
    assert.ok(!build.secrets);
    assert.match(build.if, /head\.repo\.full_name == github\.repository/);
    // An edited title starts nothing and cancels nothing.
    assert.match(build.if, /github\.event\.action != 'edited' \|\| github\.event\.changes\.base/);
    assert.match(wf.concurrency.group, /github\.event\.action == 'edited' && !github\.event\.changes\.base && github\.run_id/);
  });

  it('only a PR of this repository into main gets a commit', () => {
    const decide = (env) => run(stepOf(BRANCH_BUILD, 'Decide whether to commit'), tempDir(), { GITHUB_REPOSITORY: 'o/r', HEAD_REPO: 'o/r', BRANCH_NAME: 'hotfix/x', ...env }).outputs.commit;
    assert.strictEqual(decide({ BASE_REF: 'main' }), 'true');
    for (const base of ['staging', 'develop', 'live-a', 'staging-a', 'main-2', '']) assert.strictEqual(decide({ BASE_REF: base }), 'false', base);
    for (const branch of ['hotfix/x', 'main']) assert.strictEqual(decide({ BASE_REF: 'main', HEAD_REPO: 'fork/r', BRANCH_NAME: branch }), 'false', `fork ${branch}`);
    const { env } = stepOf(BRANCH_BUILD, 'Decide whether to commit');
    assert.strictEqual(env.BASE_REF, '${{ github.base_ref }}');
    assert.strictEqual(env.HEAD_REPO, '${{ github.event.pull_request.head.repo.full_name }}');
  });

  it('builds the PR commit, not the merge with main', () => {
    assert.strictEqual(BRANCH_BUILD.steps[0].with.ref, "${{ github.base_ref == 'main' && github.event.pull_request.head.sha || '' }}");
  });

  /** A bare origin and a shallow clone at the built commit, with fresh compiled files. */
  function repo(branch) {
    const dir = tempDir();
    const sh = (script, cwd = dir) => {
      const r = spawnSync('bash', ['-ec', script], { cwd, encoding: 'utf8', env: { ...process.env, B: branch, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.email', GIT_CONFIG_VALUE_0: 't@example.com', GIT_CONFIG_KEY_1: 'user.name', GIT_CONFIG_VALUE_1: 't' } });
      assert.strictEqual(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    sh(`git init -q --bare origin.git
git init -q dev && cd dev && mkdir assets
echo old > assets/style.css && echo old > assets/index.js && git add . && git commit -q -m base
git commit -q --allow-empty -m work && cd ..
git --git-dir origin.git fetch -q "$PWD/dev" "+HEAD:refs/heads/$B"
git clone -q --depth 1 --branch "$B" "file://$PWD/origin.git" work
echo new > work/assets/style.css && echo new > work/assets/index.js`);
    const step = stepOf(BRANCH_BUILD, 'Commit and push changes');
    return {
      dir,
      sh,
      // Fetched, not pushed: a pre-push hook of the machine plays no part.
      dev: (script) => sh(`${script}\ngit --git-dir ../origin.git fetch -q "$PWD" "+HEAD:refs/heads/$B"`, join(dir, 'dev')),
      commit: (env = {}) => run(step, join(dir, 'work'), { BRANCH_NAME: branch, GITHUB_REPOSITORY: 'o/r', ...env }),
      show: (what) => sh(`git --git-dir origin.git show "$B:${what}"`),
      log: () => sh('git --git-dir origin.git log --format=%s "$B"').split('\n'),
      refuse: () => {
        const hook = join(dir, 'origin.git', 'hooks', 'pre-receive');
        write(dir, { 'origin.git/hooks/pre-receive': '#!/bin/sh\necho "GH006: Protected branch update failed" >&2\nexit 1\n' });
        chmodSync(hook, 0o755);
      },
    };
  }
  const PR = { BASE_REF: 'main' };

  it('the files are committed on the PR branch', () => {
    const r = repo('hotfix/x');
    const out = r.commit(PR);
    assert.strictEqual(out.status, 0, out.log);
    assert.strictEqual(r.show('assets/style.css'), 'new');
    assert.deepStrictEqual(r.log(), [MESSAGE, 'work', 'base']);
  });

  it('the branch build was faster with the same files: nothing to do', () => {
    const r = repo('staging');
    r.dev(`echo new > assets/style.css; echo new > assets/index.js; git commit -qam '${MESSAGE}'`);
    for (const env of [PR, {}]) {
      const out = r.commit(env);
      assert.strictEqual(out.status, 0, out.log);
      assert.deepStrictEqual(r.log(), [MESSAGE, 'work', 'base']);
    }
  });

  it('the PR has a newer commit: its own run does it', () => {
    const r = repo('hotfix/x');
    r.dev('git commit -q --allow-empty -m newer');
    const out = r.commit(PR);
    assert.strictEqual(out.status, 0, out.log);
    assert.deepStrictEqual(r.log(), ['newer', 'work', 'base']);
  });

  it('the PR branch was rewritten: nothing is pushed', () => {
    const r = repo('hotfix/x');
    r.dev('git commit -q --amend --allow-empty -m rewritten');
    const out = r.commit(PR);
    assert.strictEqual(out.status, 0, out.log);
    assert.deepStrictEqual(r.log(), ['rewritten', 'base']);
  });

  it('a merged and deleted branch is not created again', () => {
    const r = repo('hotfix/x');
    r.sh('git --git-dir origin.git update-ref -d "refs/heads/$B"');
    const out = r.commit(PR);
    assert.strictEqual(out.status, 0, out.log);
    assert.strictEqual(r.sh('git --git-dir origin.git for-each-ref'), '');
  });

  it('a push to a long-lived branch adds the files on top of a newer commit', () => {
    const r = repo('staging');
    r.dev('echo docs > README.md; echo other > assets/style.css; git add .; git commit -q -m docs');
    const out = r.commit();
    assert.strictEqual(out.status, 0, out.log);
    assert.deepStrictEqual(r.log(), [MESSAGE, 'docs', 'work', 'base']);
    assert.strictEqual(r.show('assets/style.css'), 'new');
    assert.strictEqual(r.show('README.md'), 'docs');
  });

  it('main refuses the push: the job stops and says what to do', () => {
    const r = repo('main');
    r.refuse();
    const out = r.commit();
    assert.strictEqual(out.status, 1, out.log);
    const error = out.log.split('\n').find((l) => l.startsWith('::error'));
    assert.match(error, /main still has the old CSS and JS/);
    assert.match(error, /pull request into main/);
    assert.match(error, /--allow-empty/);
    assert.match(error, /Keep the branch protection/);
    assert.strictEqual((out.log.match(/GH006/g) || []).length, 1, 'no second try');
    assert.deepStrictEqual(r.log(), ['work', 'base']);
    const readme = readFileSync(join(process.cwd(), 'README.md'), 'utf8');
    assert.match(readme, /^#+ Compiled files on a protected `main`$/m);
  });

  it('another branch refuses the push: the message names it', () => {
    for (const [branch, env] of [['live-a', {}], ['hotfix/x', PR]]) {
      const r = repo(branch);
      r.refuse();
      const out = r.commit(env);
      assert.strictEqual(out.status, 1, out.log);
      assert.ok(out.log.split('\n').some((l) => l.startsWith('::error') && l.includes(branch)), out.log);
    }
  });
});

describe('preview build: when', () => {
  const SOURCES = { '_styles/main.css': 'x', '_scripts/main.js': 'x', 'package-lock.json': '{}', '.github/workflows/reusable-build.yml': 'x' };
  const look = (files) => {
    const dir = tempDir();
    write(join(dir, 'pr-head'), { 'layout/theme.liquid': 'x', ...files });
    return run(stepOf(PREPARE, 'Look for theme source files'), dir).outputs;
  };
  const without = (...keys) => Object.fromEntries(Object.entries(SOURCES).filter(([k]) => !keys.includes(k)));

  it('with the build package, a lock file and source files', () => {
    assert.deepStrictEqual(look(SOURCES), { theme_build: 'true', scripts: 'true', styles: 'true' });
    assert.deepStrictEqual(look(without('_scripts/main.js')), { theme_build: 'true', scripts: 'false', styles: 'true' });
    assert.deepStrictEqual(look(without('_styles/main.css')), { theme_build: 'true', scripts: 'true', styles: 'false' });
    assert.strictEqual(look({ ...without('_styles/main.css', '_scripts/main.js'), '_styles/critical.css': 'x' }).theme_build, 'true');
  });

  it('a repository without one of them has no build job and publishes as before', () => {
    for (const keys of [['package-lock.json'], ['.github/workflows/reusable-build.yml'], ['_styles/main.css', '_scripts/main.js']]) assert.strictEqual(look(without(...keys)).theme_build, 'false', keys.join());
    assert.strictEqual(PREPARE.outputs.theme_build, "${{ steps.source.outputs.theme_build || 'false' }}");
    assert.strictEqual(BUILD.if, "needs.prepare.outputs.theme_build == 'true'");
    assert.strictEqual(stepOf(PREPARE, 'Look for theme source files').if, "steps.resolve.outputs.theme == 'true'", 'no build without a preview');
  });

  it('a PR that changes only the Tailwind or PostCSS config gets a preview', () => {
    assert.ok(!PREPARE.steps.some(s => s.id === 'paths'));
    assert.match(stepOf(PREPARE, 'Decide whether').run, /go=true/);
  });
});

describe('preview build: the job that runs code of the PR', () => {
  it('has a read-only token, no secret, no saved credentials, no outputs, and builds the given commit', () => {
    assert.deepStrictEqual(BUILD.permissions, { contents: 'read' });
    assert.ok(!('outputs' in BUILD), 'no output that another job could read');
    assert.doesNotMatch(JSON.stringify(BUILD), /secrets|github\.token|GITHUB_TOKEN/);
    for (const job of [PREPARE, BUILD]) {
      const checkout = job.steps.filter((s) => s.uses?.startsWith('actions/checkout'));
      assert.strictEqual(checkout.length, 1);
      assert.strictEqual(checkout[0].with['persist-credentials'], false);
      assert.strictEqual(checkout[0].with.ref, '${{ inputs.head_sha }}');
    }
    for (const wf of [UPDATE, REDEPLOY]) {
      assert.strictEqual(wf.jobs.prepare.uses, './.github/workflows/reusable-prepare-pr-preview.yml');
      assert.ok(!wf.jobs.prepare.secrets);
      assert.strictEqual(wf.jobs.prepare.permissions.contents, 'read');
      assert.ok(!Object.values(wf.jobs.prepare.permissions).includes('write'));
    }
  });

  it('no npm or build cache is restored or saved', () => {
    for (const wf of [PREPARE_WF, REDEPLOY]) {
      for (const job of Object.values(wf.jobs)) {
        for (const s of job.steps || []) {
          assert.doesNotMatch(s.uses || '', /cache/i, s.name);
          for (const k of Object.keys(s.with || {})) assert.doesNotMatch(k, /cache/i, s.name);
        }
      }
    }
    assert.ok(BUILD.steps.some((s) => s.uses === 'actions/setup-node@v4'), 'newer versions cache on their own; then set package-manager-cache: false');
  });

  it('is the only one that runs it; every value for later jobs comes from prepare', () => {
    const runs = (job) => (job.steps || []).some((s) => /\bnpm ci\b|\bnpx\b/.test((s.run || '').replace(/^\s*#.*$/gm, '')));
    assert.deepStrictEqual([runs(PREPARE), runs(BUILD)], [false, true]);
    for (const job of [PUBLISH, SHARE.share, ...Object.values(REDEPLOY.jobs), ...Object.values(UPDATE.jobs)]) assert.strictEqual(runs(job), false);
    for (const [name, { value }] of Object.entries(on(PREPARE_WF).workflow_call.outputs)) {
      assert.strictEqual(value, `\${{ jobs.prepare.outputs.${name} }}`);
    }
    assert.strictEqual(PREPARE.outputs.prepared, "${{ steps.upload.outcome == 'success' }}");
    assert.strictEqual(PREPARE.steps.at(-1).id, 'upload', 'the last step of the job');
    assert.strictEqual(stepOf(BUILD, 'Upload the compiled files').with.name, '${{ needs.prepare.outputs.artifact_name }}-build');
  });
});

const GOOD = 'case "$*" in *build-scripts) echo new > assets/index.js ;; *"climaybe build") echo new > assets/style.css ;; esac';
/** The build job after the checkout. npm and npx are short shell scripts; cwd is the checkout. */
function build({ npm = ':', npx = GOOD, files = {}, scripts = 'true', styles = 'true', prep = () => {} } = {}) {
  const dir = tempDir();
  const root = join(dir, 'pr-head');
  write(root, { '_scripts/main.js': 'x', '_styles/main.css': 'x', 'assets/index.js': 'old', 'assets/style.css': 'old', 'assets/logo.svg': 'x', ...files });
  prep(root);
  const bin = join(dir, 'bin');
  for (const [name, body] of Object.entries({ npm, npx })) {
    write(bin, { [name]: `#!/bin/bash\necho "${name} $* NODE_ENV=\${NODE_ENV:-} files=\${GITHUB_OUTPUT:-}\${GITHUB_ENV:-}\${GITHUB_PATH:-}\${GITHUB_STEP_SUMMARY:-} home=$HOME cache=$npm_config_cache" >> "${dir}/calls"\n${body}\n` });
    chmodSync(join(bin, name), 0o755);
  }
  const first = run(stepOf(BUILD, 'Build the theme files'), dir, { HAS_SCRIPTS: scripts, HAS_STYLES: styles }, `${bin}:${process.env.PATH}`);
  const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : [];
  if (first.status !== 0) return { ok: false, ...first, calls };
  const pack = run(stepOf(BUILD, 'Pack the compiled files'), dir);
  const archive = join(dir, 'temp', 'preview-build', 'build.tar.gz');
  const list = pack.status === 0 ? spawnSync('tar', ['-tzf', archive], { encoding: 'utf8' }).stdout.trim().split('\n').sort() : [];
  return { ok: pack.status === 0, log: first.log + pack.log, calls, archive, list, root };
}

describe('preview build: the steps', () => {
  it('npm ci, build-scripts, then build with NODE_ENV=production; the runner files are out of reach', () => {
    const r = build();
    assert.ok(r.ok, r.log);
    assert.deepStrictEqual(r.calls.map((c) => c.replace(/ files=.*/, '')), ['npm ci NODE_ENV=', 'npx --no-install climaybe build-scripts NODE_ENV=', 'npx --no-install climaybe build NODE_ENV=production']);
    for (const c of r.calls) assert.match(c, / files= home=\S+\/temp\/theme-build\.\w+\/home cache=\S+\/temp\/theme-build\.\w+\/npm-cache$/);
    assert.deepStrictEqual(r.list, ['./', './assets/', './assets/index.js', './assets/style.css'], 'compiled files only');
  });

  it('runs only the parts that the theme has', () => {
    const onlyStyles = build({ scripts: 'false' });
    assert.deepStrictEqual([onlyStyles.ok, onlyStyles.calls.filter((c) => c.includes('build-scripts')).length], [true, 0]);
    const onlyScripts = build({ styles: 'false', prep: (root) => rmSync(join(root, '_styles'), { recursive: true }) });
    assert.deepStrictEqual([onlyScripts.ok, onlyScripts.calls.length], [true, 2]);
  });

  it('a failed command, or one that writes nothing, fails with a clear message', () => {
    const cases = {
      'npm ci failed.': { npm: 'exit 1' },
      'climaybe build-scripts failed.': { npx: 'case "$*" in *build-scripts) exit 1 ;; esac' },
      'climaybe build failed.': { npx: `case "$*" in *"climaybe build") exit 3 ;; esac; ${GOOD}` },
      // Exit code 0 and the old copies in the repository: not a good build.
      'The build wrote no assets/style.css.': { npx: 'case "$*" in *build-scripts) echo new > assets/index.js ;; esac' },
      'The build wrote no assets/critical.css.': { files: { '_styles/critical.css': 'x', 'assets/critical.css': 'old' } },
      'The build wrote no script into assets/.': { npx: 'case "$*" in *"climaybe build") echo new > assets/style.css ;; esac' },
    };
    for (const [text, over] of Object.entries(cases)) {
      const r = build(over);
      assert.strictEqual(r.ok, false, text);
      assert.ok(r.log.includes(`::error title=Theme build failed::${text} Nothing is published.`), `${text}\n${r.log}`);
      assert.ok(r.summary.includes(text));
    }
  });

  it('a link that the build leaves in assets/ is refused', () => {
    for (const bad of ['ln -s /etc/hostname assets/x.js', 'rm assets/style.css; ln -s /etc/hostname assets/style.css', 'mv assets a2; ln -s a2 assets', 'mkdir assets/x.js']) {
      const r = build({ npx: `${GOOD}; case "$*" in *"climaybe build") ${bad} ;; esac` });
      assert.strictEqual(r.ok, false, bad);
      assert.match(r.log, /not a regular file|not a folder/, bad);
    }
  });

  it('packs what the branch build commits', () => {
    const files = (step) => /for FILE in (assets\/.*); do/.exec(step.run)[1].split(' ');
    const commits = files(stepOf(BRANCH_BUILD, 'Commit and push changes'));
    const packs = files(stepOf(BUILD, 'Pack the compiled files'));
    assert.deepStrictEqual(packs, commits);
  });
});

describe('preview build: the check after the build, in a job the PR cannot reach', () => {
  const tar = (file, script) => {
    const d = tempDir();
    const r = spawnSync('bash', ['-ec', `${script}\ntar -czf "$OUT" \${LIST:-.}`], { cwd: d, encoding: 'utf8', env: { PATH: process.env.PATH, OUT: file } });
    assert.strictEqual(r.status, 0, r.stderr);
  };
  const THEME = 'mkdir -p assets layout; echo old > assets/style.css; echo x > layout/theme.liquid; echo x > .shopifyignore; echo x > AGENTS.md';
  const CSS = 'mkdir assets; echo new > assets/style.css';
  const unpack = (job, { built = CSS, theme = THEME, overlay = 'mkdir config; echo {} > config/a.json', flag = 'true' } = {}) => {
    const dir = tempDir();
    for (const d of ['temp/preview-in/store-a', 'temp/preview-in-build']) mkdirSync(join(dir, d), { recursive: true });
    tar(join(dir, 'temp/preview-in/theme.tar.gz'), theme);
    tar(join(dir, 'temp/preview-in/store-a/overlay.tar.gz'), overlay);
    if (built) tar(join(dir, 'temp/preview-in-build/build.tar.gz'), built);
    const r = run(stepOf(job, 'Unpack the theme copy'), dir, { STORE_ALIAS: 'store-a', THEME_BUILD: flag });
    return { ...r, read: (f) => readFileSync(join(dir, 'temp/preview-theme', f), 'utf8').trim(), dir: join(dir, 'temp/preview-theme') };
  };

  for (const [label, job] of Object.entries({ publish: PUBLISH, share: SHARE.share })) {
    it(`${label}: the fresh files replace the old ones`, () => {
      const r = unpack(job);
      assert.strictEqual(r.status, 0, r.log);
      assert.deepStrictEqual([r.read('assets/style.css'), r.read('layout/theme.liquid'), r.read('config/a.json')], ['new', 'x', '{}']);
      assert.deepStrictEqual(readdirSync(r.dir).sort(), ['.shopifyignore', 'AGENTS.md', 'assets', 'config', 'layout']);
      const many = unpack(job, { built: 'mkdir assets; for i in $(seq 3000); do echo new > "assets/file-$i.js"; done' });
      assert.strictEqual(many.status, 0, many.log);
      const plain = unpack(job, { built: '', flag: 'false' });
      assert.deepStrictEqual([plain.status, plain.read('assets/style.css')], [0, 'old'], 'no build: as before');
    });

    it(`${label}: no compiled files, or no answer about the build: nothing is published`, () => {
      assert.match(unpack(job, { built: '' }).log, /compiled files of the theme build are missing/);
      for (const empty of [':', 'mkdir assets']) assert.match(unpack(job, { built: empty }).log, /gave no compiled file/);
      for (const flag of ['', 'yes']) assert.match(unpack(job, { flag }).log, /not known whether/);
      for (const over of [{ built: '' }, { built: ':' }, { flag: '' }]) assert.notStrictEqual(unpack(job, over).status, 0);
    });

    it(`${label}: links, other folders, node_modules and other names are refused`, () => {
      const built = {
        'symbolic link': `${CSS}; ln -s /etc/hostname assets/x.js`,
        'hard link': `${CSS}; echo 1 > assets/a.js; ln assets/a.js assets/b.js`,
        'linked folder': 'ln -s /etc assets',
        'other theme folder': `${CSS}; mkdir layout; echo x > layout/theme.liquid`,
        'no theme folder': `${CSS}; echo x > package.json`,
        'CLI config': `${CSS}; echo x > shopify.theme.toml`,
        'node_modules': `${CSS}; mkdir -p node_modules/a; echo x > node_modules/a/index.js`,
        'folder in assets': `${CSS}; mkdir assets/node_modules; echo x > assets/node_modules/a.js`,
        'other file type': `${CSS}; echo x > assets/theme.liquid`,
        'parent path': `echo x > up.js; mkdir in; cd in; ${CSS}; LIST="-P . ../up.js"`,
        'full path': `${CSS}; echo x > up.js; LIST="-P . $PWD/up.js"`,
      };
      for (const [what, script] of Object.entries(built)) {
        const r = unpack(job, { built: script });
        assert.notStrictEqual(r.status, 0, what);
        assert.match(r.log, /not a regular file|outside the theme folders/, what);
      }
      for (const extra of ['mkdir node_modules; echo x > node_modules/a.js', 'mkdir sections/node_modules; echo x > sections/node_modules/a', 'echo x > package.json', 'mkdir _scripts; echo x > _scripts/a.js']) {
        assert.match(unpack(job, { theme: `${THEME}; mkdir sections; ${extra}` }).log, /outside the theme folders/, extra);
        assert.match(unpack(job, { overlay: `mkdir sections; ${extra}` }).log, /outside the theme folders/, extra);
      }
    });
  }

  it('each caller gives the answer of the prepare job, and loads the files of the build', () => {
    for (const wf of [UPDATE, REDEPLOY]) assert.strictEqual(wf.jobs.publish.with.theme_build, '${{ needs.prepare.outputs.theme_build }}');
    assert.strictEqual(stepOf(PUBLISH, 'Unpack').env.THEME_BUILD, '${{ inputs.theme_build }}');
    assert.strictEqual(stepOf(SHARE.share, 'Unpack').env.THEME_BUILD, '${{ needs.prepare.outputs.theme_build }}');
    for (const job of [PUBLISH, SHARE.share]) {
      const copy = stepOf(job, 'Download the prepared');
      const built = stepOf(job, 'Download the compiled files');
      assert.strictEqual(built.with.name, `${copy.with.name}-build`);
      assert.match(built.if, /theme_build == 'true'$/);
      assert.ok(!built['continue-on-error']);
    }
  });

  it('what the real build steps pack is accepted', () => {
    const r = build();
    const dir = tempDir();
    for (const d of ['temp/preview-in/store-a', 'temp/preview-in-build']) mkdirSync(join(dir, d), { recursive: true });
    tar(join(dir, 'temp/preview-in/theme.tar.gz'), THEME);
    tar(join(dir, 'temp/preview-in/store-a/overlay.tar.gz'), ':');
    writeFileSync(join(dir, 'temp/preview-in-build/build.tar.gz'), readFileSync(r.archive));
    const u = run(stepOf(PUBLISH, 'Unpack the theme copy'), dir, { STORE_ALIAS: 'store-a', THEME_BUILD: 'true' });
    assert.strictEqual(u.status, 0, u.log);
    assert.strictEqual(readFileSync(join(dir, 'temp/preview-theme/assets/style.css'), 'utf8').trim(), 'new');
  });
});

describe('preview build: a failed build', () => {
  it('stops the publish jobs', () => {
    for (const wf of [UPDATE, REDEPLOY]) {
      assert.ok([wf.jobs.publish.needs].flat().includes('prepare'));
      // Without one of these functions a job does not start after a failed one.
      assert.doesNotMatch(wf.jobs.publish.if, /always|cancelled|failure/);
    }
    assert.ok(![...PREPARE.steps, ...BUILD.steps].some((s) => /npm ci|Pack|Upload/.test(`${s.run}${s.name}`) && s['continue-on-error']));
    assert.ok(!BUILD['continue-on-error']);
  });
});
