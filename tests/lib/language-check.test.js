import '../clear-git-env.js';
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import { languageSummary, parseThemeJson, runLanguageCheck } from '../../src/lib/language-check.js';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'cli.js');
const COMMENT = '/*\n * Written by the "theme editor". // Do not edit.\n */\n';
const EN = 'locales/en.default.json';
const DE = 'locales/de.json';
const FR = 'locales/fr.json';

let dir;
let base;

const git = (...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: dir,
    encoding: 'utf-8',
  }).trim();

function write(files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
}

function commit(files, message = 'change') {
  write(files);
  git('add', '-A');
  git('commit', '-qm', message, '--allow-empty');
  return git('rev-parse', 'HEAD');
}

/** Base commit of a theme; every test then commits a change and compares. */
function theme(files) {
  base = commit({ 'climaybe.config.json': { project_type: 'theme', stores: { a: 'a.myshopify.com' } }, ...files }, 'base');
}

function check(ref = base) {
  const summaryFile = join(dir, '.git', 'summary.md');
  rmSync(summaryFile, { force: true });
  const lines = [];
  const log = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    const code = runLanguageCheck({ cwd: dir, base: ref, env: { GITHUB_STEP_SUMMARY: summaryFile } });
    const summary = existsSync(summaryFile) ? readFileSync(summaryFile, 'utf-8') : '';
    // Above the list of findings that do not block.
    return { code, out: lines.join('\n'), summary, blocking: summary.split('do not block')[0] };
  } finally {
    console.log = log;
  }
}

function assertBlocks(result, ...rows) {
  assert.strictEqual(result.code, 1, result.out);
  assert.match(result.summary, new RegExp(`${rows.length} new problem\\(s\\)`), result.out);
  for (const row of rows) assert.ok(result.blocking.includes(row), `${row}\n---\n${result.summary}`);
}

const assertPasses = (result) => assert.strictEqual(result.code, 0, result.out);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'climaybe-lang-'));
  git('init', '-q');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('language check: missing keys', () => {
  it('blocks a new key that another language does not have; an old gap is only listed', () => {
    theme({ [EN]: { a: { old: 'Old', both: 'Both' } }, [DE]: { a: { both: 'Beide' } } });
    commit({ [EN]: { a: { old: 'Old', both: 'Both', fresh: 'Fresh text' } } });
    const r = check();
    assertBlocks(r, '| locales/de.json | a.fresh | Key is missing in this language |');
    assert.doesNotMatch(r.blocking, /a\.old/);
    assert.match(r.summary, /locales\/de\.json \| a\.old/);
    assert.doesNotMatch(r.summary + r.out, /Fresh text|Beide/, 'no texts');
  });

  it('passes with an old gap and with a key that only another language has', () => {
    theme({ [EN]: { a: 'A', b: 'B' }, [DE]: { a: 'A' } });
    commit({ [DE]: { a: 'Ah', only: { here: 'Hier' } } });
    const r = check();
    assertPasses(r);
    assert.match(r.summary, /only\.here \| Key exists only in this language/);
  });

  it('blocks a translation that is removed, and a new language file with gaps', () => {
    theme({ [EN]: { a: 'A', b: 'B' }, [DE]: { a: 'A', b: 'B' } });
    commit({ [DE]: { a: 'A' }, [FR]: { b: 'B' } });
    assertBlocks(check(), '| locales/de.json | b |', '| locales/fr.json | a |');
  });

  it('compares the schema files as a group of their own', () => {
    const files = { [EN]: { a: 'A' }, [DE]: { a: 'A' }, 'locales/en.default.schema.json': { s: 'S' }, 'locales/de.schema.json': { s: 'S' } };
    theme(files);
    commit({ 'locales/en.default.schema.json': { s: 'S', t: 'T' } });
    assertBlocks(check(), '| locales/de.schema.json | t |');
  });

  it('does not block a language that the theme does not maintain, and still blocks the others', () => {
    const config = { project_type: 'theme', languages_not_maintained: ['FR'] };
    theme({ 'climaybe.config.json': config, [EN]: { a: 'A' }, [DE]: { a: 'A' }, [FR]: { a: 'A' } });
    commit({ [EN]: { a: 'A', b: 'B {{ x }}' }, [DE]: { a: 'A', b: 'B {{ x }}' } });
    const r = check();
    assertPasses(r);
    assert.match(r.summary, /locales\/fr\.json \| b/);
    commit({ [EN]: { a: 'A', b: 'B {{ x }}', c: 'C' } });
    assertBlocks(check(), '| locales/de.json | c |');
  });

  it('keeps old gaps of a renamed file known', () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, `Text ${i}`]));
    theme({ [EN]: { ...many, gap: 'Gap' }, [DE]: many });
    renameSync(join(dir, DE), join(dir, 'locales/de-CH.json'));
    commit({});
    assertPasses(check());
  });
});

describe('language check: lost parts', () => {
  it('blocks a translation that lost a variable, also when the default text got a new one', () => {
    theme({ [EN]: { a: 'Hi {{ name }}', b: 'Hi' }, [DE]: { a: 'Hallo {{name}}', b: 'Hallo' } });
    commit({ [EN]: { a: 'Hi {{ name }}', b: 'Hi {{ shop }}' }, [DE]: { a: 'Hallo', b: 'Hallo' } });
    assertBlocks(check(), '| locales/de.json | a | Variable {{ name }} is missing |', '| locales/de.json | b | Variable {{ shop }} is missing |');
  });

  it('blocks a translation that lost a link: HTML, Markdown and plain address', () => {
    const source = {
      html: 'See <a href="{{ link }}">terms</a>',
      md: '[Docs](https://example.com/a)',
      plain: 'Go to https://example.com',
    };
    theme({ [EN]: source, [DE]: source });
    commit({ [DE]: { html: 'Siehe <b>{{ link }}</b>', md: 'Doku', plain: 'Los' } });
    const row = (key) => `| locales/de.json | ${key} | A link is missing |`;
    assertBlocks(check(), row('html'), row('md'), row('plain'));
  });

  it('accepts another address and other attributes', () => {
    theme({ [EN]: { a: 'See <a href="/en">x</a>' }, [DE]: {} });
    commit({ [DE]: { a: "Siehe <a class='l' href='/de'>x</a>" } });
    assertPasses(check());
  });

  it('an old loss does not block', () => {
    theme({ [EN]: { a: '{{ x }} <a href="/a">a</a>', b: 'B' }, [DE]: { a: 'a', b: 'B' } });
    commit({ [DE]: { a: 'anders', b: 'B' } });
    assertPasses(check());
  });
});

describe('language check: plural forms', () => {
  const items = { one: '{{ count }} item', other: '{{ count }} items' };

  it('accepts fewer and more forms than the default language', () => {
    theme({ [EN]: {}, [DE]: {} });
    commit({
      [EN]: { items },
      'locales/ja.json': { items: { other: '{{ count }}' } },
      'locales/pl.json': { items: { one: 'Jeden', few: '{{ count }} a', many: '{{ count }} b', other: '{{ count }} c' } },
      [DE]: { items: { one: 'Ein Artikel', other: '{{ count }} Artikel' } },
    });
    const r = check();
    assertPasses(r);
    assert.doesNotMatch(r.summary, /items/);
  });

  it('blocks a missing plural text once, a missing `other`, and a lost count', () => {
    theme({ [EN]: {}, [DE]: {} });
    commit({
      [EN]: { items },
      [FR]: { items: { one: '{{ count }} a' } },
      'locales/pl.json': { items: { few: 'kilka', other: '{{ count }}' } },
    });
    assertBlocks(
      check(),
      '| locales/de.json | items |',
      '| locales/fr.json | items.other |',
      '| locales/pl.json | items.few | Variable {{ count }} is missing |'
    );
  });
});

describe('language check: file format', () => {
  it('reads files with a comment at the top, a byte order mark and trailing commas', () => {
    theme({ [EN]: `${COMMENT}{ "a": "A" }`, [DE]: `\uFEFF${COMMENT}{ "a": "A", }` });
    commit({ [EN]: `${COMMENT}{ "a": "A", "url": "https://example.com/*x*/", // note\n }` });
    assertBlocks(check(), '| locales/de.json | url |');
  });

  it('leaves comment marks and commas inside texts alone', () => {
    const data = { a: 'x // y /* z */', b: 'say \\"hi\\", }', c: '\\' };
    assert.deepStrictEqual(parseThemeJson(`// c\n${JSON.stringify(data)}`), data);
    assert.strictEqual(parseThemeJson('[]'), null);
  });

  it('fails when a language file cannot be read, and does not quote it', () => {
    theme({ [EN]: { a: 'A' }, [DE]: { a: 'A' } });
    commit({ [DE]: '{ "a": secret words }' });
    const r = check();
    assert.strictEqual(r.code, 1);
    assert.match(r.summary, /could not run[\s\S]*locales\/de\.json: not valid JSON[\s\S]*not a pass/);
    assert.doesNotMatch(r.summary + r.out, /secret/);
  });

  it('fails without exactly one default language file', () => {
    theme({ [EN]: { a: 'A' }, [DE]: { a: 'A' } });
    commit({ 'locales/nl.default.json': { a: 'A' } });
    const r = check();
    assert.strictEqual(r.code, 1);
    assert.match(r.summary, /2 default language files, expected 1/);
  });

  it('an old empty schema file does not block, and a new missing key in the shop texts still does', () => {
    const files = { [EN]: { a: 'A' }, [DE]: { a: 'A' }, 'locales/en.default.schema.json': { s: 'S' }, 'locales/de.schema.json': '' };
    theme(files);
    commit({ 'layout/theme.liquid': 'x' });
    const r = check();
    assertPasses(r);
    const note = /Not compared \(already unreadable in the base commit\): locales\/de\.schema\.json: empty file/;
    assert.match(r.summary, note);
    assert.match(r.out, note);
    commit({ [EN]: { a: 'A', b: 'B' } });
    const blocked = check();
    assertBlocks(blocked, '| locales/de.json | b |');
    assert.match(blocked.summary, note);
  });

  it('an old unreadable file does not block, also when it is renamed', () => {
    theme({ [EN]: { a: 'A' }, [DE]: '{ broken', [FR]: '' });
    commit({ 'layout/theme.liquid': 'x' });
    assert.match(check().summary, /locales\/de\.json: not valid JSON\n- [^\n]*locales\/fr\.json: empty file/);
    renameSync(join(dir, DE), join(dir, 'locales/de-CH.json'));
    renameSync(join(dir, FR), join(dir, 'locales/fr-CA.json'));
    commit({});
    const r = check();
    assertPasses(r);
    assert.match(r.summary, /locales\/fr-CA\.json: empty file/);
  });

  it('blocks a file that the pull request empties, and a new empty file', () => {
    theme({ [EN]: { a: 'A' }, [DE]: { a: 'A' } });
    commit({ [DE]: '', [FR]: '\n' });
    const r = check();
    assert.strictEqual(r.code, 1);
    assert.match(r.summary, /could not run[\s\S]*locales\/de\.json: empty file\n- locales\/fr\.json: empty file/);
  });

  it('blocks an old problem with a default language file: unreadable, none, or more than one', () => {
    const problems = [
      [{ 'locales/en.default.schema.json': '', 'locales/de.schema.json': '' }, /locales\/en\.default\.schema\.json: empty file \(default language\)/],
      [{ 'locales/de.schema.json': { s: 'S' } }, /schema\.json: 0 default language files, expected 1/],
      [{ 'locales/nl.default.json': { a: 'A' } }, /json: 2 default language files, expected 1/],
    ];
    for (const [files, message] of problems) {
      rmSync(join(dir, 'locales'), { recursive: true, force: true });
      theme({ [EN]: { a: 'A' }, [DE]: { a: 'A' }, ...files });
      commit({ 'layout/theme.liquid': 'x' });
      const r = check();
      assert.strictEqual(r.code, 1, r.out);
      assert.match(r.summary, message);
    }
  });

  it('lets a pull request repair a file that the base commit could not read', () => {
    theme({ [EN]: { a: 'A', b: 'B' }, [DE]: '{ broken' });
    commit({ [DE]: { a: 'A' } });
    const r = check();
    assertPasses(r);
    assert.match(r.summary, /base commit could not be read/);
  });

  it('passes in a theme without language files', () => {
    theme({ 'layout/theme.liquid': 'x' });
    assertPasses(check());
  });
});

describe('language check: sample text', () => {
  const schema = (text) => `<h2>{{ section.settings.t }}</h2>\n{% schema %}\n{ "settings": [{ "id": "t",\n "default": "${text}" }] }\n{% endschema %}\n`;

  it('blocks it in a JSON template, a Liquid template, a schema default and a language file', () => {
    theme({ [EN]: { a: 'A' }, 'sections/hero.liquid': schema('Title') });
    commit({
      [EN]: { a: '<p>LOREM&nbsp;<b>ipsum</b></p>' },
      'templates/index.json': `${COMMENT}{ "sections": { "main": { "settings": { "text": "Lorem ipsum words" } } } }`,
      'templates/page.liquid': '<p>\nLorem ipsum</p>',
      'sections/hero.liquid': schema('Dolor sit amet'),
      'stores/a/templates/index.json': { x: 'lorem ipsum' },
    });
    const r = check();
    assertBlocks(
      r,
      '| locales/en.default.json | a | Sample text',
      '| templates/index.json | sections.main.settings.text | Sample text',
      '| templates/page.liquid | line 2 | Sample text',
      '| sections/hero.liquid | line 4 | Sample text',
      '| stores/a/templates/index.json | x | Sample text'
    );
    assert.doesNotMatch(r.summary, /words/);
  });

  it('does not block old sample text that moves or is edited; a second one is new', () => {
    theme({ 'sections/hero.liquid': '<p>lorem ipsum</p>\n', 'templates/index.json': { a: 'lorem ipsum' } });
    commit({ 'sections/hero.liquid': '<p>1</p>\n<p class="x">lorem ipsum</p>\n', 'templates/index.json': { a: 'lorem ipsum dolor' } });
    assertPasses(check());
    commit({ 'sections/hero.liquid': '<p>lorem ipsum</p>\n<p>1</p>\n<p>lorem ipsum 2</p>\n', 'templates/index.json': { b: 'lorem ipsum' } });
    assertBlocks(check(), '| sections/hero.liquid | line 3 |', '| templates/index.json | b |');
  });

  it('ignores comments in Liquid', () => {
    theme({});
    commit({ 'blocks/a.liquid': '{% comment %}\nlorem ipsum\n{% endcomment %}\n{%- doc -%} lorem ipsum {%- enddoc -%}\n<!-- lorem ipsum -->\n{% # lorem ipsum %}' });
    assertPasses(check());
  });
});

describe('language check: base commit and command line', () => {
  it('compares with the merge base, and changes nothing in the repository', () => {
    theme({ [EN]: { a: 'A' }, [DE]: { a: 'A' } });
    git('branch', 'target');
    git('checkout', '-q', '-b', 'pr');
    commit({ 'layout/theme.liquid': 'x' });
    git('checkout', '-q', 'target');
    commit({ [EN]: { a: 'A', b: 'B' }, [DE]: { a: 'A', b: 'B' } });
    git('checkout', '-q', 'pr');
    const copies = () => readdirSync(tmpdir()).filter((f) => f.startsWith('climaybe-base-check-'));
    const earlier = new Set(copies());
    assertPasses(check('target'));
    assert.strictEqual(git('status', '--porcelain'), '');
    assert.deepStrictEqual(copies().filter((f) => !earlier.has(f)), []);
  });

  it('fails on an unknown base and on a wrong list of languages', () => {
    theme({ [EN]: { a: 'A' } });
    for (const ref of ['nope', '--all', '']) assert.match(check(ref).summary, /No common commit found/);
    write({ 'climaybe.config.json': { languages_not_maintained: 'fr' } });
    const r = check();
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /must be a list/);
  });

  it('returns the exit code, with origin/staging as the default base', () => {
    theme({ [EN]: { a: 'A' }, [DE]: { a: 'A' } });
    git('update-ref', 'refs/remotes/origin/staging', base);
    const run = (...args) => spawnSync(process.execPath, [CLI, 'check-languages', ...args], { cwd: dir, encoding: 'utf-8', env: { ...process.env, CI: 'true' } });
    assert.strictEqual(run().status, 0);
    commit({ [EN]: { a: 'A', b: 'B' } });
    const r = run();
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /locales\/de\.json › b: Key is missing/);
    assert.match(run('--help').stdout, /check-languages/, 'the workflow looks for the name in the help text');
  });

  it('shows keys as plain text, and cuts a long list', () => {
    const f = (key) => ({ check: 'missing-key', path: DE, key, message: key, problem: 'p' });
    assert.match(languageSummary([f('x | <b>\n@team')], []), /\| x &#124; &#60;b&#62; &#64;team \|/);
    assert.match(languageSummary(Array.from({ length: 250 }, (_, i) => f(`k${i}`)), []), /… and 50 more/);
  });
});
