import { Command } from 'commander';
import { initCommand, reinitCommand } from './commands/init.js';
import { addStoreCommand } from './commands/add-store.js';
import { switchCommand } from './commands/switch.js';
import { syncCommand } from './commands/sync.js';
import { updateCommand } from './commands/update-workflows.js';
import { updateLinearKeyCommand } from './commands/update-linear-key.js';
import { updateRunnerCommand } from './commands/update-runner.js';
import { ensureBranchesCommand } from './commands/ensure-branches.js';
import { ensureQaRulesetCommand } from './commands/ensure-qa-ruleset.js';
import { setupCommitlintCommand } from './commands/setup-commitlint.js';
import { addCursorSkillCommand } from './commands/add-cursor-skill.js';
import { addDevKitCommand } from './commands/add-dev-kit.js';
import { appInitCommand } from './commands/app-init.js';
import { migrateLegacyConfigCommand } from './commands/migrate-legacy-config.js';
import { buildScriptsCommand } from './commands/build-scripts.js';
import { createEntrypointsCommand } from './commands/create-entrypoints.js';
import { buildSchemasCommand } from './commands/build-schemas.js';
import { harnessCommand } from './commands/harness.js';
import { checkCommand } from './commands/check.js';
import { checkLanguagesCommand } from './commands/check-languages.js';
import {
  storeQaAutofixCommand,
  storeQaGateCommand,
  storeQaManualCommand,
  storeQaParseManualCommand,
  storeQaReportCommand,
  storeQaResolvePreviewCommand,
  storeQaSelectCommand,
} from './commands/store-qa.js';
import { serveAll, serveAssets, serveShopify, lintAll, buildAll } from './lib/dev-runtime.js';

/**
 * Register theme CI/CD commands on a Commander instance (root or `theme` subgroup).
 * @param {import('commander').Command} cmd
 */
function registerThemeCommands(cmd) {
  cmd
    .command('init')
    .description('Initialize CI/CD setup for a Shopify theme repo')
    .action(initCommand);

  cmd
    .command('reinit')
    .description('Reinitialize theme CI/CD (re-scaffold workflows from templates)')
    .action(reinitCommand);

  cmd
    .command('add-store')
    .description('Add a new store to an existing multi-store config')
    .action(addStoreCommand);

  cmd
    .command('switch')
    .argument('<alias>', 'Store alias to switch to')
    .description('Switch local dev environment to a specific store')
    .action(switchCommand);

  cmd
    .command('sync')
    .argument('[alias]', 'Store alias to sync to (defaults to active store)')
    .description('Sync root JSON files back to a store directory')
    .action(syncCommand);

  cmd
    .command('add-dev-kit')
    .description('Install/update local theme dev kit files (configs, ignores, optional VS Code tasks)')
    .action(addDevKitCommand);

  cmd
    .command('migrate-legacy-config')
    .description('Migrate legacy package.json config to climaybe.config.json (optional workflow refresh)')
    .option('--overwrite', 'Overwrite existing climaybe.config.json')
    .option('-y, --yes', 'Non-interactive; assume "yes" for prompts')
    .option('--no-update-workflows', 'Do not refresh workflows after migrating')
    .action(migrateLegacyConfigCommand);

  cmd
    .command('serve')
    .description('Run local theme dev (Shopify + assets; Theme Check off by default)')
    .option('--theme-check', 'Enable Theme Check watcher')
    .action(async (opts) => {
      await serveAll({ includeThemeCheck: opts.themeCheck === true });
    });
  cmd.command('serve:shopify').description('Run Shopify theme dev server').action(async () => {
    await serveShopify();
  });
  cmd
    .command('serve:assets')
    .description('Run assets watch (Tailwind + scripts; Theme Check off by default)')
    .option('--theme-check', 'Enable Theme Check watcher')
    .action((opts) => serveAssets({ includeThemeCheck: opts.themeCheck === true }));

  cmd.command('lint').description('Run theme linting (liquid, js, css)').action(() => lintAll());

  cmd.command('build').description('Build assets (Tailwind + scripts build)').action(() => buildAll());
  cmd
    .command('build-scripts')
    .description('Build _scripts → assets/*.js')
    .option('--minify', 'Minify output bundles')
    .action(buildScriptsCommand);
  cmd
    .command('create-entrypoints')
    .description('Create _scripts/main.js and _styles/main.css (optional)')
    .action(createEntrypointsCommand);

  cmd
    .command('build-schemas')
    .description('Generate schemas from _schemas/ JS/JSON into sections/ and blocks/ (uses inline-comment markers)')
    .option('--dry-run', 'Show what would be injected without writing files')
    .option('--list', 'List available schema files and section references')
    .action(buildSchemasCommand);

  cmd
    .command('update')
    .alias('update-workflows')
    .description('Refresh workflows and all climaybe-managed project files')
    .action(updateCommand);

  cmd
    .command('update:linear-key')
    .alias('update-linear-key')
    .description('Set or rotate LINEAR_API_KEY (and optional OpenBot app secrets) and enable Linear issue status sync')
    .option('--team <key>', 'Linear team key (e.g. ENG)')
    .action(updateLinearKeyCommand);

  cmd
    .command('update:runner [label]')
    .alias('update-runner')
    .description(
      'Set, change or clear the CLIMAYBE_RUNNER repo variable (self-hosted Actions runner label; blank = ubuntu-latest)'
    )
    .option('--clear', 'Remove CLIMAYBE_RUNNER so jobs run on GitHub-hosted ubuntu-latest')
    .action((label, opts) => updateRunnerCommand(label, opts));

  cmd
    .command('ensure-branches')
    .description('Create missing staging and per-store branches from current HEAD (then push)')
    .action(ensureBranchesCommand);

  cmd
    .command('ensure-qa-ruleset')
    .description(
      'Create or update the repo-level "climaybe QA gate" ruleset (requires qa-auto + qa-manual on main or live-*)'
    )
    .option('--dry-run', 'Print the intended ruleset change without calling the GitHub write API')
    .action(ensureQaRulesetCommand);

  cmd
    .command('harness')
    .description('Scaffold coding-agent harness files (AGENTS.md, init.sh, state) without overwriting')
    .option('--dry-run', 'List files that would be created without writing')
    .option('-y, --yes', 'Non-interactive; accepted for CI (scaffold never overwrites)')
    .action(harnessCommand);

  cmd
    .command('check')
    .description('Run Theme Check and fail only on errors not in the harness baseline (or, with --base, not in a base commit), and on any script in assets/ that does not parse')
    .option('--base <ref>', 'Compare with the merge base of this ref (e.g. origin/staging) instead of the baseline file')
    .option('--write-baseline', 'Write docs/harness/theme-check-baseline.json from current Theme Check errors')
    .option('--quiet', 'One-line summary for agent harness (init.sh)')
    .action(checkCommand);

  cmd
    .command('check-languages')
    .description('Compare the language files in locales/ with the default language; fail on new gaps and new sample text')
    .option('--base <ref>', 'Compare with the merge base of this ref (default: origin/<base_branch>)')
    .action(checkLanguagesCommand);

  const storeQa = cmd
    .command('store-qa')
    .description('Store QA helpers (selection, manual checklist, report, autofix)');

  storeQa
    .command('gate')
    .description('Exit 0 when store QA should run for this PR base')
    .option('--base-branch <branch>', 'PR base branch')
    .action(storeQaGateCommand);

  storeQa
    .command('select')
    .description('Diff vs base and print at-risk Playwright tag selection JSON')
    .option('--base <ref>', 'Git base ref (e.g. origin/live-north)')
    .option('--base-branch <branch>', 'PR base branch name')
    .option('--head-branch <branch>', 'PR head branch name')
    .option('--files <list>', 'Newline-separated file list (skip git diff)')
    .option('--release', 'Force release scope')
    .action(storeQaSelectCommand);

  storeQa
    .command('manual')
    .description('Merge shared + qa/manual.yml and print the PR checklist markdown')
    .option('--selection <path>', 'Path to selection.json')
    .option('--head-sha <sha>', 'PR head SHA')
    .option('--preview-url <url>', 'Preview URL')
    .option('--previous-body <text>', 'Existing checklist comment body (preserve ticks)')
    .action(storeQaManualCommand);

  storeQa
    .command('resolve-preview')
    .description('Pick preview URL from PR comments pinned to full head SHA (fail closed)')
    .option('--comments <json>', 'PR comments JSON array')
    .option('--head-sha <sha>', 'PR head SHA')
    .option('--store-alias <alias>', 'Store alias for multi-store preview link')
    .action(storeQaResolvePreviewCommand);

  storeQa
    .command('report')
    .description('Build the qa-auto PR comment from Playwright results.json')
    .option('--results <path>', 'Playwright JSON report path')
    .option('--selection <path>', 'selection.json path')
    .option('--head-sha <sha>', 'PR head SHA')
    .option('--preview-url <url>', 'Preview URL')
    .option('--run-url <url>', 'Actions run URL')
    .option('--autofix <status>', 'Autofix status annotation')
    .action(storeQaReportCommand);

  storeQa
    .command('autofix')
    .description('Launch one Cursor cloud agent for failing tests (no-op without CURSOR_API_KEY)')
    .option('--results <path>', 'normalized-results.json path')
    .option('--head-sha <sha>', 'PR head SHA')
    .option('--repo-url <url>', 'Repository HTTPS URL')
    .option('--pr-url <url>', 'Pull request URL')
    .option('--branch <name>', 'PR head branch')
    .option('--preview-url <url>', 'Preview URL')
    .option('--already-ran', 'Force skip (marker already present)')
    .action(storeQaAutofixCommand);

  storeQa
    .command('parse-manual')
    .description('Parse checklist comment body; exit 0 when complete')
    .option('--body <text>', 'Comment markdown body')
    .action(storeQaParseManualCommand);
}

/**
 * Create the CLI program (for testing and for run).
 * @param {string} [version] - Version string (from bin/cli.js when run as CLI; from package.json in tests).
 * @param {string} [packageDir] - Package root dir (shown with --version so user can see which install is running).
 */
export function createProgram(version = '0.0.0', packageDir = '') {
  const program = new Command();
  const versionDisplay = packageDir ? `${version}\n  from: ${packageDir}` : version;

  program
    .name('climaybe')
    .description(
      'Shopify CLI — theme CI/CD (workflows, branches, stores) and app repo helpers (commitlint, AI ruleset)'
    )
    .version(versionDisplay);

  const theme = program
    .command('theme')
    .description('Shopify theme CI/CD: workflows, branches, and multi-store config');

  registerThemeCommands(theme);
  registerThemeCommands(program);

  const app = program.command('app').description('Shopify app repo helpers (no theme workflows)');
  app
    .command('init')
    .description('Set up commitlint, AI ruleset (rules/skills/agents), and project_type: app in climaybe.config.json')
    .action(appInitCommand);

  program
    .command('setup-commitlint')
    .description('Set up only commitlint + Husky (conventional commits on git commit)')
    .action(setupCommitlintCommand);

  program
    .command('add-cursor')
    .alias('add-cursor-skill')
    .description(
      'Install Electric Maybe AI ruleset into .config/ai/ and bridge it to your editors',
    )
    .action(addCursorSkillCommand);

  return program;
}

export function run(argv, version, packageDir = '') {
  if (packageDir) process.env.CLIMAYBE_PACKAGE_DIR = packageDir;
  if (version) process.env.CLIMAYBE_PACKAGE_VERSION = version;
  createProgram(version, packageDir).parse(argv);
}
