import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createProgram } from '../src/index.js';

describe('CLI', () => {
  it('registers theme subgroup with init', () => {
    const program = createProgram();
    const theme = program.commands.find((c) => c.name() === 'theme');
    assert.ok(theme);
    const themeInit = theme.commands.find((c) => c.name() === 'init');
    assert.ok(themeInit);
    assert.strictEqual(themeInit.name(), 'init');
  });

  it('registers root init as shorthand for theme init', () => {
    const program = createProgram();
    const initCmd = program.commands.find((c) => c.name() === 'init');
    assert.ok(initCmd);
    assert.strictEqual(initCmd.name(), 'init');
  });

  it('registers theme reinit and root reinit', () => {
    const program = createProgram();
    const theme = program.commands.find((c) => c.name() === 'theme');
    assert.ok(theme.commands.find((c) => c.name() === 'reinit'));
    assert.ok(program.commands.find((c) => c.name() === 'reinit'));
  });

  it('registers theme and root add-store, switch, sync, add-dev-kit, ensure-branches, ensure-qa-ruleset, update', () => {
    const program = createProgram();
    const theme = program.commands.find((c) => c.name() === 'theme');
    const themeNames = theme.commands.map((c) => c.name());
    const rootNames = program.commands.map((c) => c.name());
    for (const name of [
      'add-store',
      'switch',
      'sync',
      'add-dev-kit',
      'ensure-branches',
      'ensure-qa-ruleset',
      'update',
    ]) {
      assert.ok(themeNames.includes(name), `theme ${name}`);
      assert.ok(rootNames.includes(name), `root ${name}`);
    }
    const ensureQa = theme.commands.find((c) => c.name() === 'ensure-qa-ruleset');
    assert.ok(ensureQa?.options.some((o) => o.long === '--dry-run'));
    const themeUpdate = theme.commands.find((c) => c.name() === 'update');
    const rootUpdate = program.commands.find((c) => c.name() === 'update');
    assert.ok(themeUpdate?.aliases().includes('update-workflows'));
    assert.ok(rootUpdate?.aliases().includes('update-workflows'));
  });

  it('registers update:linear-key on theme and root with hyphen alias', () => {
    const program = createProgram();
    const theme = program.commands.find((c) => c.name() === 'theme');
    const themeCmd = theme.commands.find((c) => c.name() === 'update:linear-key');
    const rootCmd = program.commands.find((c) => c.name() === 'update:linear-key');
    assert.ok(themeCmd);
    assert.ok(rootCmd);
    assert.ok(themeCmd.aliases().includes('update-linear-key'));
    assert.ok(rootCmd.aliases().includes('update-linear-key'));
    const flags = themeCmd.options.map((o) => o.long);
    assert.ok(flags.includes('--team'));
  });

  it('registers update:runner on theme and root with hyphen alias and --clear', () => {
    const program = createProgram();
    const theme = program.commands.find((c) => c.name() === 'theme');
    const themeCmd = theme.commands.find((c) => c.name() === 'update:runner');
    const rootCmd = program.commands.find((c) => c.name() === 'update:runner');
    assert.ok(themeCmd);
    assert.ok(rootCmd);
    assert.ok(themeCmd.aliases().includes('update-runner'));
    assert.ok(rootCmd.aliases().includes('update-runner'));
    assert.ok(themeCmd.options.map((o) => o.long).includes('--clear'));
  });

  it('registers migrate-legacy-config on theme and root', () => {
    const program = createProgram();
    const theme = program.commands.find((c) => c.name() === 'theme');
    assert.ok(theme.commands.some((c) => c.name() === 'migrate-legacy-config'));
    assert.ok(program.commands.some((c) => c.name() === 'migrate-legacy-config'));
  });

  it('registers build-scripts on theme and root', () => {
    const program = createProgram();
    const theme = program.commands.find((c) => c.name() === 'theme');
    assert.ok(theme.commands.some((c) => c.name() === 'build-scripts'));
    assert.ok(program.commands.some((c) => c.name() === 'build-scripts'));
  });

  it('registers create-entrypoints on theme and root', () => {
    const program = createProgram();
    const theme = program.commands.find((c) => c.name() === 'theme');
    assert.ok(theme.commands.some((c) => c.name() === 'create-entrypoints'));
    assert.ok(program.commands.some((c) => c.name() === 'create-entrypoints'));
  });

  it('registers build-schemas on theme and root with --dry-run and --list options', () => {
    const program = createProgram();
    const theme = program.commands.find((c) => c.name() === 'theme');
    const themeBuildSchemas = theme.commands.find((c) => c.name() === 'build-schemas');
    const rootBuildSchemas = program.commands.find((c) => c.name() === 'build-schemas');
    assert.ok(themeBuildSchemas);
    assert.ok(rootBuildSchemas);
    const themeFlags = themeBuildSchemas.options.map((o) => o.long);
    assert.ok(themeFlags.includes('--dry-run'));
    assert.ok(themeFlags.includes('--list'));
  });

  it('registers app init', () => {
    const program = createProgram();
    const app = program.commands.find((c) => c.name() === 'app');
    assert.ok(app);
    const appInit = app.commands.find((c) => c.name() === 'init');
    assert.ok(appInit);
  });

  it('registers setup-commitlint and add-cursor at root only', () => {
    const program = createProgram();
    const names = program.commands.map((c) => c.name());
    assert.ok(names.includes('setup-commitlint'));
    assert.ok(names.includes('add-cursor'));
    const theme = program.commands.find((c) => c.name() === 'theme');
    assert.ok(!theme.commands.some((c) => c.name() === 'setup-commitlint'));
    const addCursor = program.commands.find((c) => c.name() === 'add-cursor');
    assert.ok(addCursor.aliases().includes('add-cursor-skill'));
  });

  it('registers serve flags with theme-check opt-in', () => {
    const program = createProgram();
    const theme = program.commands.find((c) => c.name() === 'theme');
    const serve = theme.commands.find((c) => c.name() === 'serve');
    const serveAssets = theme.commands.find((c) => c.name() === 'serve:assets');
    const serveFlags = serve.options.map((o) => o.long);
    const serveAssetsFlags = serveAssets.options.map((o) => o.long);

    assert.ok(serveFlags.includes('--theme-check'));
    assert.ok(!serveFlags.includes('--no-theme-check'));
    assert.ok(serveAssetsFlags.includes('--theme-check'));
    assert.ok(!serveAssetsFlags.includes('--no-theme-check'));
  });

  it('registers harness and check on theme and root with expected options', () => {
    const program = createProgram();
    const theme = program.commands.find((c) => c.name() === 'theme');
    for (const root of [program, theme]) {
      const harness = root.commands.find((c) => c.name() === 'harness');
      const check = root.commands.find((c) => c.name() === 'check');
      assert.ok(harness, 'harness');
      assert.ok(check, 'check');
      const harnessFlags = harness.options.map((o) => o.long);
      const checkFlags = check.options.map((o) => o.long);
      assert.ok(harnessFlags.includes('--dry-run'));
      assert.ok(harnessFlags.includes('--yes'));
      assert.ok(checkFlags.includes('--write-baseline'));
      assert.ok(checkFlags.includes('--quiet'));
    }
  });
});
