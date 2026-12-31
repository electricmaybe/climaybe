import { existsSync, mkdirSync, readdirSync, copyFileSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pc from 'picocolors';
import { ensureBuildWorkflowDefaults } from './build-workflows.js';
import {
  isLanguageCheckWorkflowEnabled,
  isNightlyHotfixEnabled,
  isStagingThemeSyncCheckEnabled,
  isThemeCheckWorkflowEnabled,
} from './config.js';
import { PRESERVE_CUSTOM_JOBS_FILES, mergeCustomJobs } from './workflow-custom-jobs.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = join(__dirname, '..', 'workflows');

/**
 * Get the path to the target repo's .github/workflows/ directory.
 */
function ghWorkflowsDir(cwd = process.cwd()) {
  return join(cwd, '.github', 'workflows');
}

/**
 * Helper scripts installed next to the preview workflows (`.github/climaybe/`).
 * Plain Node files without dependencies, so a theme repo runs them without an npm release.
 * Installed, updated and removed together with the preview workflows.
 */
export const PREVIEW_HELPER_FILES = ['look-here.mjs'];

/**
 * Helper scripts installed with the build workflows (`.github/climaybe/`).
 * `style-values.mjs` is the check behind style-values.yml; it also runs locally.
 */
export const BUILD_HELPER_FILES = ['style-values.mjs'];

/**
 * Helper scripts of the workflows that every theme repo gets (`.github/climaybe/`).
 * `script-syntax.mjs` stops a release with a broken script; `climaybe check` runs the same file.
 */
export const SHARED_HELPER_FILES = ['script-syntax.mjs'];

function copyHelpers(files, cwd = process.cwd()) {
  const helpersDest = ghHelpersDir(cwd);
  mkdirSync(helpersDest, { recursive: true });
  for (const f of files) {
    copyWorkflow(join(TEMPLATES_DIR, 'helpers'), f, helpersDest);
  }
}

function ghHelpersDir(cwd = process.cwd()) {
  return join(cwd, '.github', 'climaybe');
}

function cleanHelpers(cwd = process.cwd()) {
  const dir = ghHelpersDir(cwd);
  if (!existsSync(dir)) return;
  for (const f of [...SHARED_HELPER_FILES, ...PREVIEW_HELPER_FILES, ...BUILD_HELPER_FILES]) {
    const p = join(dir, f);
    if (existsSync(p)) rmSync(p);
  }
  if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
}

/**
 * Collect all .yml files in a directory (non-recursive).
 */
function listYmls(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.yml'));
}

/**
 * Copy a single workflow template to the target repo.
 */
function copyWorkflow(srcDir, fileName, destDir) {
  const src = join(srcDir, fileName);
  const dest = join(destDir, fileName);
  copyFileSync(src, dest);
}

/**
 * Remove all climaybe-managed workflow files.
 * We prefix a comment header in each workflow so we can identify them,
 * but for simplicity we track known filenames instead.
 */
function getKnownWorkflowFiles() {
  const dirs = ['shared', 'single', 'multi', 'preview', 'build', 'profile', 'linear', 'qa', 'sync', 'check'];
  const files = new Set();
  for (const dir of dirs) {
    const dirPath = join(TEMPLATES_DIR, dir);
    for (const f of listYmls(dirPath)) {
      files.add(f);
    }
  }
  return files;
}

/**
 * Deprecated workflow filenames to remove when scaffolding (renamed or replaced).
 * The legacy theme workflows below predate climaybe and are superseded by
 * lighthouse.yml (staging->main only), build-pipeline.yml and pr-update.yml.
 * They run on every push (e.g. aisle `Shopify Lighthouse CI`: 238 runs, 222
 * failed in 30 days) and burn billable Actions minutes.
 */
const DEPRECATED_WORKFLOW_FILES = [
  'hotfix-backport.yml',
  'lighthouse-ci.yml',
  'tailwind-build.yml',
  'scripts-build.yml',
  'theme-preview.yml',
];

/**
 * Remove previously scaffolded climaybe workflows from target.
 */
function cleanWorkflows(cwd = process.cwd()) {
  const dest = ghWorkflowsDir(cwd);
  if (!existsSync(dest)) return;

  const known = getKnownWorkflowFiles();
  for (const file of readdirSync(dest)) {
    if (known.has(file) || DEPRECATED_WORKFLOW_FILES.includes(file)) {
      rmSync(join(dest, file));
    }
  }
}

/**
 * Scaffold the correct set of GitHub Actions workflows based on mode.
 * - Always copies shared/ workflows.
 * - Copies single/ or multi/ (+ single/) based on mode.
 */
export function scaffoldWorkflows(mode = 'single', options = {}, cwd = process.cwd()) {
  const {
    includePreview = false,
    includeBuild = false,
    includeProfile = false,
    includeLinear = false,
    includeStoreQa = false,
    includeNightlyHotfix = isNightlyHotfixEnabled(cwd),
    includeStagingThemeSyncCheck = isStagingThemeSyncCheckEnabled(cwd),
    includeThemeCheck = isThemeCheckWorkflowEnabled(cwd),
    includeLanguageCheck = isLanguageCheckWorkflowEnabled(cwd),
  } = options;
  const dest = ghWorkflowsDir(cwd);
  mkdirSync(dest, { recursive: true });

  // Remember existing workflows whose repo-specific jobs must survive regeneration.
  const previous = {};
  for (const f of PRESERVE_CUSTOM_JOBS_FILES) {
    const p = join(dest, f);
    if (existsSync(p)) previous[f] = readFileSync(p, 'utf-8');
  }

  // Clean previously scaffolded files
  cleanWorkflows(cwd);
  cleanHelpers(cwd);

  // Always copy shared workflows
  const sharedDir = join(TEMPLATES_DIR, 'shared');
  for (const f of listYmls(sharedDir)) {
    copyWorkflow(sharedDir, f, dest);
  }
  copyHelpers(SHARED_HELPER_FILES, cwd);

  // Single-store workflows (used in both modes)
  const singleDir = join(TEMPLATES_DIR, 'single');
  for (const f of listYmls(singleDir)) {
    // Scheduled nightly hotfix tagging is opt-in (config: nightly_hotfix: true).
    if (f === 'nightly-hotfix.yml' && !includeNightlyHotfix) continue;
    copyWorkflow(singleDir, f, dest);
  }

  if (mode === 'multi') {
    const multiDir = join(TEMPLATES_DIR, 'multi');
    for (const f of listYmls(multiDir)) {
      copyWorkflow(multiDir, f, dest);
    }
  }

  if (includePreview) {
    const previewDir = join(TEMPLATES_DIR, 'preview');
    for (const f of listYmls(previewDir)) {
      copyWorkflow(previewDir, f, dest);
    }
    copyHelpers(PREVIEW_HELPER_FILES, cwd);
  }

  if (includeBuild) {
    const buildDir = join(TEMPLATES_DIR, 'build');
    for (const f of listYmls(buildDir)) {
      copyWorkflow(buildDir, f, dest);
    }
    copyHelpers(BUILD_HELPER_FILES, cwd);
    ensureBuildWorkflowDefaults(cwd);
  }

  if (includeProfile) {
    const profileDir = join(TEMPLATES_DIR, 'profile');
    for (const f of listYmls(profileDir)) {
      copyWorkflow(profileDir, f, dest);
    }
  }

  if (includeLinear) {
    const linearDir = join(TEMPLATES_DIR, 'linear');
    for (const f of listYmls(linearDir)) {
      copyWorkflow(linearDir, f, dest);
    }
  }

  if (includeStoreQa) {
    const qaDir = join(TEMPLATES_DIR, 'qa');
    for (const f of listYmls(qaDir)) {
      copyWorkflow(qaDir, f, dest);
    }
  }

  // Check of the theme that follows staging is opt-in (config: staging_theme_sync_check: true).
  // It starts when the Build Pipeline has completed.
  if (includeStagingThemeSyncCheck) {
    copyWorkflow(join(TEMPLATES_DIR, 'sync'), 'staging-theme-sync-check.yml', dest);
    if (!includeBuild) {
      console.log(pc.yellow('  Staging theme sync check: without the build workflows it starts only by hand.'));
    }
  }

  // Theme Check on pull requests is opt-in (config: theme_check_workflow: true).
  if (includeThemeCheck) {
    copyWorkflow(join(TEMPLATES_DIR, 'check'), 'theme-check-pr.yml', dest);
  }

  // Language check on pull requests is opt-in (config: language_check_workflow: true).
  if (includeLanguageCheck) {
    copyWorkflow(join(TEMPLATES_DIR, 'check'), 'language-check-pr.yml', dest);
  }

  // Re-attach repo-specific jobs (e.g. a custom unit-tests job) to regenerated workflows.
  for (const [f, old] of Object.entries(previous)) {
    const p = join(dest, f);
    if (!existsSync(p)) continue;
    const { content, preserved } = mergeCustomJobs(old, readFileSync(p, 'utf-8'));
    if (!preserved.length) continue;
    writeFileSync(p, content, 'utf-8');
    console.log(pc.dim(`  Kept custom job(s) in ${f}: ${preserved.join(', ')}`));
  }

  const total = readdirSync(dest).filter((f) => f.endsWith('.yml')).length;
  console.log(pc.green(`  Scaffolded ${total} workflow(s) → .github/workflows/`));
  console.log(pc.dim(`  Mode: ${mode}-store`));
  console.log(pc.dim(`  Preview workflows: ${includePreview ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Build workflows: ${includeBuild ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Profile workflows: ${includeProfile ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Nightly hotfix tag: ${includeNightlyHotfix ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Staging theme sync check: ${includeStagingThemeSyncCheck ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Theme Check on pull requests: ${includeThemeCheck ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Language check on pull requests: ${includeLanguageCheck ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Linear workflows: ${includeLinear ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Store QA workflows: ${includeStoreQa ? 'enabled' : 'disabled'}`));
}
