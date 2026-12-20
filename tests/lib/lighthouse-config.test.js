import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import { updateCommand } from '../../src/commands/update-workflows.js';
import { readClimaybeConfig } from '../../src/lib/config.js';
import { getDevKitExistingFiles, scaffoldThemeDevKit } from '../../src/lib/theme-dev-kit.js';
import { scaffoldWorkflows } from '../../src/lib/workflows.js';

const require = createRequire(import.meta.url);
// Keep on 0.13.x: shopify/lighthouse-ci-action@v1 installs @lhci/cli@0.13.x.
const LHCI_CONFIG_LOADER = require.resolve('@lhci/utils/src/lighthouserc.js');

const PREVIEW_URL = 'https://example.myshopify.com/?preview_theme_id=1&_fd=0&pb=0';
const ACTION_CONFIG = `ci:
  collect:
    url:
      - "${PREVIEW_URL}"
`;

// Exactly what releases up to 3.20.4 generated.
const OLD_GENERATED = `module.exports = {
  ci: {
    collect: {
      url: ['http://localhost:9292'],
      startServerCommand: 'shopify theme serve',
      startServerReadyPattern: 'Preview your theme',
      startServerReadyTimeout: 60000,
      settings: {
        chromeFlags: '--no-sandbox --disable-dev-shm-usage',
      },
    },
    assert: {
      assertions: {
        'categories:performance': ['warn', { minScore: 0.9 }],
        'categories:accessibility': ['warn', { minScore: 0.9 }],
        'categories:best-practices': ['warn', { minScore: 0.9 }],
        'categories:seo': ['warn', { minScore: 0.9 }],
      },
    },
    upload: {
      target: 'temporary-public-storage',
    },
  },
};
`;
const OLD_GENERATED_V1 = OLD_GENERATED.replace(
  `      settings: {
        chromeFlags: '--no-sandbox --disable-dev-shm-usage',
      },
`,
  ''
);
const CHANGED_BY_HAND = OLD_GENERATED.replace("['http://localhost:9292']", "['http://localhost:9292/pages/about']");

describe('Lighthouse config: dev kit and generated workflow', () => {
  let dir;
  let origCwd;
  let origLog;
  let logs;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'climaybe-lighthouse-'));
    origCwd = process.cwd();
    origLog = console.log;
    logs = [];
    console.log = (...args) => logs.push(args.join(' '));
  });

  afterEach(() => {
    console.log = origLog;
    process.chdir(origCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (name, content) => writeFileSync(join(dir, name), content, 'utf-8');
  const read = (name) => readFileSync(join(dir, name), 'utf-8');
  const lighthouseYml = () => read('.github/workflows/lighthouse.yml');

  function writeOldRepo(lighthouserc, config = {}) {
    write(
      'climaybe.config.json',
      JSON.stringify({
        project_type: 'theme',
        port: 9295,
        default_store: 'example.myshopify.com',
        stores: { example: 'example.myshopify.com' },
        build_workflows: true,
        ...config,
      })
    );
    write('package.json', JSON.stringify({ name: 'theme', version: '1.0.0' }));
    write('.lighthouserc.js', lighthouserc);
  }

  async function update() {
    process.chdir(dir);
    await updateCommand();
    process.chdir(origCwd);
  }

  /** Run the cleanup step exactly as the generated workflow has it. */
  function runCleanupStep() {
    const step = lighthouseYml().match(/- name: Remove repository Lighthouse configs\n\s+run: (.+)\n/);
    assert.ok(step, 'cleanup step not found in lighthouse.yml');
    execFileSync('bash', ['-e', '-c', step[1]], { cwd: dir });
  }

  /** Ask lhci itself which config it loads in the folder. */
  function lhciLookup() {
    const script = `
      const rc = require(process.argv[1]);
      const file = rc.findRcFile();
      process.stdout.write(JSON.stringify({ file, collect: rc.loadRcFile(file).ci.collect }));
    `;
    const out = execFileSync(process.execPath, ['-e', script, LHCI_CONFIG_LOADER], { cwd: dir, encoding: 'utf-8' });
    const { file, collect } = JSON.parse(out);
    return { file: basename(file), collect };
  }

  function assertActionConfigWins() {
    runCleanupStep();
    write('lighthouserc.yml', ACTION_CONFIG); // what the action does next
    assert.deepStrictEqual(lhciLookup(), { file: 'lighthouserc.yml', collect: { url: [PREVIEW_URL] } });
  }

  it('removes the configs after checkout and before the action, with unchanged thresholds', () => {
    scaffoldWorkflows('single', { includeBuild: true }, dir);
    const job = lighthouseYml().split('\n  lighthouse-ci:\n')[1];
    const order = ['uses: actions/checkout@', 'Remove repository Lighthouse configs', 'uses: shopify/lighthouse-ci-action@v1'];
    const positions = order.map((text) => job.indexOf(text));
    assert.ok(positions.every((p) => p >= 0));
    assert.deepStrictEqual(positions, [...positions].sort((a, b) => a - b));
    assert.match(job, /lhci_min_score_performance: 0\.9\n/);
    assert.match(job, /lhci_min_score_accessibility: 0\.9\n/);
  });

  it("without the dev kit, lhci loads the action's config and the cleanup step does not fail", () => {
    scaffoldWorkflows('single', { includeBuild: true }, dir);
    assert.ok(!existsSync(join(dir, '.lighthouserc.js')));
    assertActionConfigWins();
  });

  it("with the dev kit, lhci loads the action's config only after the cleanup step", () => {
    scaffoldThemeDevKit({ cwd: dir });
    scaffoldWorkflows('single', { includeBuild: true }, dir);
    write('lighthouserc.yml', ACTION_CONFIG);
    assert.strictEqual(lhciLookup().file, '.lighthouserc.js', 'without the step the dev kit config wins');
    assertActionConfigWins();
  });

  it('removes every config name lhci looks for and nothing else', () => {
    scaffoldWorkflows('single', { includeBuild: true }, dir);
    write('lighthouse-notes.md', 'keep');
    const before = readdirSync(dir);
    for (const ext of ['cjs', 'js', 'json', 'yml', 'yaml']) {
      write(`.lighthouserc.${ext}`, '');
      write(`lighthouserc.${ext}`, '');
    }
    runCleanupStep();
    assert.deepStrictEqual(readdirSync(dir), before);
  });

  it('local config uses the default port and the current CLI command', () => {
    scaffoldThemeDevKit({ cwd: dir });
    const { file, collect } = lhciLookup();
    assert.strictEqual(file, '.lighthouserc.js');
    assert.deepStrictEqual(collect.url, ['http://localhost:9295']);
    assert.strictEqual(collect.startServerCommand, 'shopify theme dev --port=9295');
  });

  it('local config follows a custom port, and scaffolding keeps that port', () => {
    write('climaybe.config.json', JSON.stringify({ port: 9400 }));
    scaffoldThemeDevKit({ defaultStoreDomain: 'example.myshopify.com', cwd: dir });
    assert.strictEqual(readClimaybeConfig(dir).port, 9400);
    const { collect } = lhciLookup();
    assert.deepStrictEqual(collect.url, ['http://localhost:9400']);
    assert.strictEqual(collect.startServerCommand, 'shopify theme dev --port=9400 --store=example.myshopify.com');
  });

  for (const [label, content] of [
    ['the last release', OLD_GENERATED],
    ['the first dev kit release', OLD_GENERATED_V1],
    ['the last release with CRLF line endings', OLD_GENERATED.replace(/\n/g, '\r\n')],
  ]) {
    it(`update replaces an unchanged file from ${label}`, async () => {
      writeOldRepo(content, { port: 9400 });
      assert.ok(getDevKitExistingFiles({ cwd: dir }).includes('.lighthouserc.js'));
      await update();
      assert.doesNotMatch(read('.lighthouserc.js'), /theme serve|9292/);
      assert.deepStrictEqual(lhciLookup().collect.url, ['http://localhost:9400']);
      assert.doesNotMatch(logs.join('\n'), /changed by hand/);

      // A second update sees the new file as generated, too.
      const updated = read('.lighthouserc.js');
      await update();
      assert.strictEqual(read('.lighthouserc.js'), updated);
      assert.doesNotMatch(logs.join('\n'), /changed by hand/);
      assertActionConfigWins();
    });
  }

  it('update keeps and reports a file changed by hand, and the gate still works', async () => {
    writeOldRepo(CHANGED_BY_HAND);
    assert.ok(!getDevKitExistingFiles({ cwd: dir }).includes('.lighthouserc.js'));
    await update();
    assert.strictEqual(read('.lighthouserc.js'), CHANGED_BY_HAND);
    assert.match(logs.join('\n'), /Kept \.lighthouserc\.js: it was changed by hand/);
    assertActionConfigWins();
  });
});
