import '../clear-git-env.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import yaml from 'js-yaml';
import {
  NO_MATCH,
  PX_NOTE,
  arbitraryValuesInToken,
  isCheckedFile,
  isOddStep,
  run,
  scanContent,
} from '../../src/workflows/helpers/style-values.mjs';
import { scaffoldWorkflows } from '../../src/lib/workflows.js';
import { updateCommand } from '../../src/commands/update-workflows.js';

const HELPER = join(process.cwd(), 'src', 'workflows', 'helpers', 'style-values.mjs');
const WORKFLOW = join(process.cwd(), 'src', 'workflows', 'build', 'style-values.yml');
const TAILWIND = join(process.cwd(), 'node_modules', 'tailwindcss');

const STYLES = {
  '_styles/main.css': '@import "tailwindcss" source(none);\n@plugin "@tailwindcss/typography";\n@import "./02_base/sizes.css";\n',
  '_styles/02_base/sizes.css': [
    '@theme { --spacing-hero: 48vw; --spacing-xs: 8px; }',
    '@utility leading-120 { line-height: 1.2; }',
    '.gap-tight { row-gap: 6px; }',
    '.pad-card { padding: --spacing(5); }',
    '',
  ].join('\n'),
};

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const dirs = [];

function write(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    if (content === null) {
      if (existsSync(p)) unlinkSync(p);
      continue;
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}

/** A theme repo with `base` on main and `head` on branch feat. */
function repo(baseFiles, headFiles, { tailwind = true, styles = STYLES, rename } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'climaybe-style-values-'));
  dirs.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  write(dir, { ...styles, ...baseFiles });
  if (tailwind) {
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    symlinkSync(TAILWIND, join(dir, 'node_modules', 'tailwindcss'));
  }
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-qb', 'feat');
  if (rename) renameSync(join(dir, rename[0]), join(dir, rename[1]));
  write(dir, headFiles);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'head', '--allow-empty');
  return dir;
}

async function check(dir, extra = [], env = {}) {
  const lines = [];
  const code = await run(['--base', 'main', '--root', dir, ...extra], { log: (l) => lines.push(String(l)), env });
  return { code, out: lines.join('\n'), lines };
}

const findings = (out) => out.split('\n').filter((l) => /^\S.*:\d+ {2}/.test(l));

after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('style-values: what counts as new', () => {
  it('passes when an existing value is untouched', async () => {
    const r = await check(repo({ 'sections/a.liquid': '<div class="w-[123px]"></div>\n' }, { 'sections/a.liquid': '<div class="w-[123px]"></div>\n<p class="p-4"></p>\n' }));
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /no new arbitrary values/);
  });

  it('passes when the same value is moved or re-indented', async () => {
    const r = await check(
      repo(
        { 'sections/a.liquid': '<div class="w-[123px] p-4">\n</div>\n' },
        { 'sections/a.liquid': '<section>\n    <div class="p-4\n      w-[123px]">\n    </div>\n</section>\n' },
      ),
    );
    assert.strictEqual(r.code, 0, r.out);
  });

  it('fails on one more use of the same value in the same file', async () => {
    const r = await check(
      repo({ 'sections/a.liquid': '<div class="w-[123px]"></div>\n' }, { 'sections/a.liquid': '<div class="w-[123px]"></div>\n<div class="w-[123px]"></div>\n' }),
    );
    assert.strictEqual(r.code, 1);
    const f = findings(r.out);
    assert.strictEqual(f.length, 1, r.out);
    assert.match(f[0], /^sections\/a\.liquid:2 {2}w-\[123px\] {2}\(in this file: 1 → 2\)/);
  });

  it('checks classes with variants, a minus sign and !important', async () => {
    const r = await check(repo({}, { 'sections/a.liquid': '<div class="lg:gap-y-[8px] -ml-[1.375rem] !w-[4rem] w-[3rem]!"></div>\n' }));
    assert.strictEqual(r.code, 1);
    for (const v of ['lg:gap-y-[8px]', '-ml-[1.375rem]', '!w-[4rem]', 'w-[3rem]!']) assert.ok(r.out.includes(`  ${v}  `), `${v}\n${r.out}`);
    assert.match(r.out, /Use `!w-16`/);
    assert.match(r.out, /Use `w-12!`/);
    assert.match(r.out, /Use `-ml-5\.5`/);
  });

  it('a variant is part of the value: lg:gap-y-[8px] next to gap-y-[8px] is new', async () => {
    const r = await check(repo({ 'sections/a.liquid': '<div class="gap-y-[8px]"></div>\n' }, { 'sections/a.liquid': '<div class="gap-y-[8px] lg:gap-y-[8px]"></div>\n' }));
    assert.deepStrictEqual(findings(r.out).map((l) => l.split('  ')[1]), ['lg:gap-y-[8px]']);
  });

  it('reads `@apply` lines in _styles and class strings in _scripts', async () => {
    const r = await check(
      repo(
        {},
        {
          '_styles/03_components/card.css': '.card {\n  @apply p-[13px] text-sm;\n  width: calc(100% - 13px);\n  grid-template-columns: [full-start] 1fr;\n}\n',
          '_scripts/modules/menu.js': "export const cls = 'top-[13px] hidden';\nconst items = list[i - 1];\n",
        },
      ),
    );
    assert.strictEqual(r.code, 1);
    const f = findings(r.out);
    assert.strictEqual(f.length, 2, r.out);
    assert.ok(f.some((l) => l.startsWith('_styles/03_components/card.css:2  p-[13px]')));
    assert.ok(f.some((l) => l.startsWith('_scripts/modules/menu.js:1  top-[13px]')));
  });
});

describe('style-values: exceptions and reasons', () => {
  it('allows env(), calc() and selector variants without a reason', async () => {
    const classes = [
      'pt-[env(safe-area-inset-top)]',
      'w-[calc(100%-1rem)]',
      'data-[state=open]:block',
      'has-[>img]:flex',
      'aria-[expanded=true]:rotate-180',
      'group-hover:underline',
      'group-[.is-open]:block',
      'peer-checked:block',
      'peer-[:checked]:hidden',
      'supports-[display:grid]:grid',
      '[&>li]:p-2',
      '[&_svg]:size-4',
    ];
    const r = await check(repo({}, { 'sections/a.liquid': `<div class="${classes.join(' ')}"></div>\n` }));
    assert.strictEqual(r.code, 0, r.out);
  });

  it('checks a normal arbitrary value behind such a variant', async () => {
    const r = await check(repo({}, { 'sections/a.liquid': '<div class="data-[state=open]:p-[13px] [&>li]:w-[13px]"></div>\n' }));
    assert.strictEqual(r.code, 1);
    assert.strictEqual(findings(r.out).length, 2, r.out);
  });

  const reasons = {
    'liquid, same line': ['sections/a.liquid', '<div class="w-[317px]">{% # arbitrary-ok: logo crop from the brand file %}</div>\n'],
    'liquid tag comment, line above': ['sections/a.liquid', '{% comment %}arbitrary-ok: logo crop{% endcomment %}\n<div class="w-[317px]"></div>\n'],
    'liquid inline comment, line above': ['sections/a.liquid', '{%- # arbitrary-ok: logo crop -%}\n<div class="w-[317px]"></div>\n'],
    'html comment, line above': ['sections/a.liquid', '<!-- arbitrary-ok: logo crop -->\n<div class="w-[317px]"></div>\n'],
    'js, same line': ['_scripts/a.js', "const c = 'w-[317px]'; // arbitrary-ok: logo crop\n"],
    'js block comment, line above': ['_scripts/a.js', "/* arbitrary-ok: logo crop */\nconst c = 'w-[317px]';\n"],
    'css, same line': ['_styles/a.css', '.x { @apply w-[317px]; /* arbitrary-ok: logo crop */ }\n'],
    'css, line above': ['_styles/a.css', '.x {\n  /* arbitrary-ok: logo crop */\n  @apply w-[317px];\n}\n'],
  };
  for (const [name, [file, content]] of Object.entries(reasons)) {
    it(`accepts a reason: ${name}`, async () => {
      const r = await check(repo({}, { [file]: content }));
      assert.strictEqual(r.code, 0, r.out);
    });
  }

  for (const content of [
    '<div class="w-[317px]">{% # arbitrary-ok: %}</div>\n',
    '{% comment %}arbitrary-ok:   {% endcomment %}\n<div class="w-[317px]"></div>\n',
    '<!-- arbitrary-ok: -->\n<div class="w-[317px]"></div>\n',
  ]) {
    it(`fails on an empty reason: ${JSON.stringify(content.slice(0, 40))}`, async () => {
      const r = await check(repo({}, { 'sections/a.liquid': content }));
      assert.strictEqual(r.code, 1, r.out);
      assert.match(r.out, /reason is empty/);
    });
  }

  it('a reason two lines above does not count', async () => {
    const r = await check(repo({}, { 'sections/a.liquid': '<!-- arbitrary-ok: logo crop -->\n<p></p>\n<div class="w-[317px]"></div>\n' }));
    assert.strictEqual(r.code, 1);
  });

  it('a reason on a line with its own value does not cover the next line', async () => {
    const r = await check(repo({}, { 'sections/a.liquid': '<div class="w-[317px]"><!-- arbitrary-ok: logo crop --></div>\n<div class="h-[317px]"></div>\n' }));
    assert.deepStrictEqual(findings(r.out).map((l) => l.split('  ')[1]), ['h-[317px]']);
  });

  it('removing the reason of an existing value fails', async () => {
    const r = await check(
      repo({ 'sections/a.liquid': '<!-- arbitrary-ok: logo crop -->\n<div class="w-[317px]"></div>\n' }, { 'sections/a.liquid': '<div class="w-[317px]"></div>\n' }),
    );
    assert.strictEqual(r.code, 1);
  });
});

describe('style-values: suggestions', () => {
  it("the theme's own token wins over the default class", async () => {
    // --spacing-xs: 8px → gap-y-xs, and the default gap-y-2 is also 8px.
    const r = await check(repo({}, { 'sections/a.liquid': '<div class="gap-y-[8px]"></div>\n' }));
    assert.match(r.out, /Use `gap-y-xs` \(the theme's own class\)/);
  });

  it('finds own @utility classes and plain classes by value', async () => {
    const r = await check(repo({}, { 'sections/a.liquid': '<div class="leading-[1.2] gap-y-[6px] lg:h-[48vw]"></div>\n' }));
    assert.match(r.out, /leading-\[1\.2\] .*Use `leading-120` \(the theme's own class\)\./);
    assert.match(r.out, /gap-y-\[6px\] .*Use `gap-tight` \(the theme's own class\)\./);
    assert.match(r.out, /lg:h-\[48vw\] .*Use `lg:h-hero` \(the theme's own class\)\./);
  });

  it('resolves --spacing() in plain classes', async () => {
    const r = await check(repo({}, { 'sections/a.liquid': '<div class="p-[20px]"></div>\n' }));
    assert.match(r.out, /Use `pad-card` \(the theme's own class\), same at 16 px root size/);
  });

  it('suggests the default Tailwind class when there is no own token', async () => {
    const r = await check(repo({}, { 'sections/a.liquid': '<div class="gap-x-[16px] p-[1rem]"></div>\n' }));
    assert.match(r.out, /gap-x-\[16px\] .*Use `gap-x-4` \(default Tailwind class\), same at 16 px root size, check the look\./);
    assert.match(r.out, /p-\[1rem\] .*Use `p-4` \(default Tailwind class\)\.$/m);
  });

  it('says so when nothing matches', async () => {
    const r = await check(repo({}, { 'sections/a.liquid': '<div class="text-[#d1d1d1]"></div>\n' }));
    assert.ok(r.out.includes(NO_MATCH), r.out);
  });

  it('never suggests a quarter step (h-[153px] → not h-38.25)', async () => {
    const r = await check(repo({}, { 'sections/a.liquid': '<div class="h-[153px]"></div>\n<div class="w-[318px]"></div>\n' }));
    assert.match(r.out, new RegExp(`h-\\[153px\\] .*${NO_MATCH.replace(/[.]/g, '\\.')}`));
    assert.ok(!r.out.includes('38.25'));
    assert.match(r.out, /Use `w-79\.5`/);
  });

  it('without Tailwind: still lists the values, says suggestions are missing and fails', async () => {
    const r = await check(repo({}, { 'sections/a.liquid': '<div class="gap-y-[8px]"></div>\n' }, { tailwind: false }));
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /Suggestions are missing: tailwindcss is not installed/);
    assert.match(r.out, /sections\/a\.liquid:1 {2}gap-y-\[8px\]/);
  });

  it('without a _styles/main.css: still lists the values and fails', async () => {
    const r = await check(repo({}, { 'sections/a.liquid': '<div class="gap-y-[8px]"></div>\n' }, { styles: {} }));
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /Suggestions are missing/);
  });
});

describe('style-values: files', () => {
  it('ignores compiled assets/ and other file types', async () => {
    const r = await check(
      repo({}, { 'assets/a.liquid': '<div class="w-[5px]"></div>\n', 'assets/app.js': "'w-[5px]'\n", 'assets/style.css': '.x{@apply w-[5px];}\n', 'config/x.json': '"w-[5px]"\n' }),
    );
    assert.strictEqual(r.code, 0, r.out);
  });

  it('handles a file name with a space', async () => {
    const r = await check(repo({}, { 'snippets/my card.liquid': '<div class="w-[13px]"></div>\n' }));
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /^snippets\/my card\.liquid:1 {2}w-\[13px\]/m);
  });

  it('passes a deleted file', async () => {
    const r = await check(repo({ 'sections/a.liquid': '<div class="w-[13px]"></div>\n' }, { 'sections/a.liquid': null }));
    assert.strictEqual(r.code, 0, r.out);
  });

  it('a renamed file keeps its values; a new value in it fails', async () => {
    const body = '<div class="w-[13px]"></div>\n<p class="p-4">Some text that keeps the rename detection happy.</p>\n';
    const same = await check(repo({ 'sections/old.liquid': body }, {}, { rename: ['sections/old.liquid', 'sections/new.liquid'] }));
    assert.strictEqual(same.code, 0, same.out);
    const more = await check(repo({ 'sections/old.liquid': body }, { 'sections/new.liquid': `${body}<div class="w-[13px]"></div>\n` }, { rename: ['sections/old.liquid', 'sections/new.liquid'] }));
    assert.strictEqual(more.code, 1, more.out);
    assert.strictEqual(findings(more.out).length, 1, more.out);
    assert.match(more.out, /^sections\/new\.liquid:3 {2}w-\[13px\] {2}\(in this file: 1 → 2\)/m);
  });

  it('isCheckedFile', () => {
    assert.ok(isCheckedFile('sections/a.liquid'));
    assert.ok(isCheckedFile('_scripts/a/b.js'));
    assert.ok(isCheckedFile('_styles/02_base/x.css'));
    assert.ok(!isCheckedFile('assets/a.liquid'));
    assert.ok(!isCheckedFile('_scripts/a.ts'));
    assert.ok(!isCheckedFile('styles/a.css'));
  });
});

describe('style-values: output', () => {
  it('writes annotations and a job summary in GitHub Actions', async () => {
    const dir = repo({}, { 'sections/a b.liquid': '<div class="gap-y-[8px] text-[#d1d1d1]"></div>\n' });
    const summary = join(dir, '..', `${dir.split('/').pop()}-summary.md`);
    const r = await check(dir, [], { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary });
    assert.match(r.out, /^::error file=sections\/a b\.liquid,line=1,title=New arbitrary value::gap-y-\[8px\]: /m);
    const md = readFileSync(summary, 'utf8');
    rmSync(summary);
    assert.match(md, /## Style values/);
    assert.match(md, /\| sections\/a b\.liquid \| 1 \| gap-y-\[8px\] \| Use \\`gap-y-xs\\`/);
  });

  it('fails with a message on a bad base ref, never passes silently', async () => {
    const dir = repo({}, {});
    const r = await check(dir, ['--base', 'no-such-branch']);
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /git failed/);
    const bad = await check(dir, ['--base', '--evil']);
    assert.strictEqual(bad.code, 1);
  });

  it('runs as a command: node style-values.mjs --base main', () => {
    const dir = repo({}, { 'sections/a.liquid': '<div class="gap-y-[8px]"></div>\n' });
    let code = 0;
    let out = '';
    try {
      out = execFileSync(process.execPath, [HELPER, '--base', 'main'], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH } });
    } catch (e) {
      code = e.status;
      out = e.stdout;
    }
    assert.strictEqual(code, 1);
    assert.match(out, /gap-y-\[8px\]/);
  });
});

describe('style-values: units', () => {
  it('parses tokens', () => {
    assert.deepStrictEqual(arbitraryValuesInToken('p-4'), []);
    assert.deepStrictEqual(arbitraryValuesInToken('[&>li]:block'), []);
    assert.strictEqual(arbitraryValuesInToken('[mask-type:luminance]').length, 1);
    assert.strictEqual(arbitraryValuesInToken('bg-black/[0.35]').length, 1);
    assert.strictEqual(arbitraryValuesInToken('min-[900px]:block')[0].key, 'min-[900px]:');
    assert.strictEqual(arbitraryValuesInToken('md:-mt-[3px]')[0].key, 'md:-mt-[3px]');
  });

  it('does not read Liquid output inside brackets as a value', () => {
    assert.deepStrictEqual(scanContent('<div class="w-[{{ size }}px]"></div>', 'liquid'), []);
  });

  it('isOddStep', () => {
    assert.ok(isOddStep('h-38.25'));
    assert.ok(isOddStep('lg:w-1.75'));
    assert.ok(!isOddStep('w-79.5'));
    assert.ok(!isOddStep('leading-120'));
    assert.ok(!isOddStep('w-1/2'));
  });

  it('PX_NOTE text', () => {
    assert.strictEqual(PX_NOTE, 'same at 16 px root size, check the look');
  });
});

describe('style-values: workflow and install', () => {
  let wf;
  before(() => {
    wf = yaml.load(readFileSync(WORKFLOW, 'utf8'));
  });

  it('runs only on opened, synchronize and reopened, for theme source paths', () => {
    assert.deepStrictEqual(Object.keys(wf.on), ['pull_request']);
    assert.deepStrictEqual(wf.on.pull_request.types, ['opened', 'synchronize', 'reopened']);
    assert.deepStrictEqual(wf.on.pull_request.paths, ['**/*.liquid', '_scripts/**', '_styles/**']);
  });

  it('is read-only: contents read, no secrets, no write token, no comment', () => {
    const text = readFileSync(WORKFLOW, 'utf8');
    assert.deepStrictEqual(wf.permissions, { contents: 'read' });
    assert.deepStrictEqual(wf.jobs['style-values'].permissions, { contents: 'read' });
    assert.ok(!/secrets\./.test(text));
    assert.ok(!/GITHUB_TOKEN|github\.token/.test(text));
    assert.ok(!/gh pr comment|issues\/\d|\/comments/.test(text));
    const checkout = wf.jobs['style-values'].steps.find((s) => String(s.uses).startsWith('actions/checkout'));
    assert.strictEqual(checkout.with['persist-credentials'], false);
  });

  it('installs with --ignore-scripts and never puts expressions into a shell line', () => {
    const steps = wf.jobs['style-values'].steps.filter((s) => s.run);
    assert.ok(steps.some((s) => s.run.includes('npm ci --ignore-scripts')));
    const npmLines = steps.flatMap((s) => s.run.split('\n')).filter((l) => /^\s*npm (ci|install)\b/.test(l));
    assert.ok(npmLines.length > 0);
    for (const l of npmLines) assert.ok(l.includes('--ignore-scripts'), l);
    for (const s of steps) assert.ok(!s.run.includes('${{'), `${s.name}: no \${{ }} in run`);
    assert.ok(steps.some((s) => s.run.includes('node .github/climaybe/style-values.mjs --base "$BASE_SHA" --head "$HEAD_SHA"')));
  });

  it('scaffoldWorkflows installs, updates and removes both files with the build package', () => {
    const dir = mkdtempSync(join(tmpdir(), 'climaybe-style-values-scaffold-'));
    dirs.push(dir);
    const log = console.log;
    console.log = () => {};
    try {
      const helper = join(dir, '.github', 'climaybe', 'style-values.mjs');
      const yml = join(dir, '.github', 'workflows', 'style-values.yml');
      scaffoldWorkflows('single', { includeBuild: true }, dir);
      assert.strictEqual(readFileSync(helper, 'utf8'), readFileSync(HELPER, 'utf8'));
      assert.strictEqual(readFileSync(yml, 'utf8'), readFileSync(WORKFLOW, 'utf8'));
      writeFileSync(helper, '// old');
      writeFileSync(yml, 'name: old\n');
      scaffoldWorkflows('single', { includeBuild: true, includePreview: true }, dir);
      assert.strictEqual(readFileSync(helper, 'utf8'), readFileSync(HELPER, 'utf8'));
      assert.strictEqual(readFileSync(yml, 'utf8'), readFileSync(WORKFLOW, 'utf8'));
      scaffoldWorkflows('single', { includeBuild: false, includePreview: true }, dir);
      assert.ok(!existsSync(helper));
      assert.ok(!existsSync(yml));
      assert.ok(existsSync(join(dir, '.github', 'climaybe', 'look-here.mjs')), 'preview helper stays');
      scaffoldWorkflows('single', {}, dir);
      assert.deepStrictEqual(readdirSync(join(dir, '.github', 'climaybe')), ['script-syntax.mjs'], 'only the shared helper');
    } finally {
      console.log = log;
    }
  });

  it('update-workflows installs and removes both files from the config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'climaybe-style-values-update-'));
    dirs.push(dir);
    const cwd = process.cwd();
    const log = console.log;
    console.log = () => {};
    const config = (build) =>
      writeFileSync(
        join(dir, 'climaybe.config.json'),
        JSON.stringify({ project_type: 'theme', default_store: 'demo.myshopify.com', stores: { demo: 'demo.myshopify.com' }, preview_workflows: false, build_workflows: build, vscode_tasks: false }),
      );
    try {
      process.chdir(dir);
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'theme', version: '1.0.0' }));
      config(true);
      await updateCommand();
      assert.ok(existsSync(join(dir, '.github', 'climaybe', 'style-values.mjs')));
      assert.ok(existsSync(join(dir, '.github', 'workflows', 'style-values.yml')));
      config(false);
      await updateCommand();
      assert.ok(!existsSync(join(dir, '.github', 'climaybe', 'style-values.mjs')));
      assert.ok(!existsSync(join(dir, '.github', 'workflows', 'style-values.yml')));
    } finally {
      process.chdir(cwd);
      console.log = log;
    }
  });
});
