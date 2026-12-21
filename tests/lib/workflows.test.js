import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { scaffoldWorkflows } from '../../src/lib/workflows.js';
import { RUNNER_RUNS_ON } from '../../src/lib/runner.js';

describe('workflows', () => {
  let cwd;

  function setup() {
    cwd = mkdtempSync(join(tmpdir(), 'climaybe-wf-'));
    return cwd;
  }

  function teardown() {
    if (cwd && existsSync(cwd)) rmSync(cwd, { recursive: true });
  }

  describe('scaffoldWorkflows', () => {
    it('creates .github/workflows and copies shared + single by default', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', {}, dir);
        const workflowsDir = join(dir, '.github', 'workflows');
        assert.ok(existsSync(workflowsDir));
        const files = readdirSync(workflowsDir).filter((f) => f.endsWith('.yml'));
        assert.ok(files.length >= 1);
        const content = readFileSync(join(workflowsDir, files[0]), 'utf-8');
        assert.ok(content.length > 0);
      } finally {
        teardown();
      }
    });

    it('includes multi workflows when mode is multi', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('multi', {}, dir);
        const workflowsDir = join(dir, '.github', 'workflows');
        const files = readdirSync(workflowsDir).filter((f) => f.endsWith('.yml'));
        const hasMulti = files.some((f) =>
          ['main-to-staging-stores.yml', 'pr-to-live.yml', 'root-to-stores.yml', 'stores-to-root.yml', 'multistore-hotfix-to-main.yml'].includes(f)
        );
        assert.ok(hasMulti, 'expected at least one multi-store workflow');
      } finally {
        teardown();
      }
    });

    it('keeps live hotfixes eligible for same-store staging sync', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('multi', {}, dir);
        const workflowPath = join(dir, '.github', 'workflows', 'main-to-staging-stores.yml');
        const workflow = readFileSync(workflowPath, 'utf-8');

        assert.match(workflow, /hotfix_skip_alias/);
        assert.match(workflow, /\$SOURCE_BRANCH" == staging-\*/);
        assert.doesNotMatch(workflow, /Hotfix came from staging-\$ALIAS or live-\$ALIAS, skipping/);
      } finally {
        teardown();
      }
    });

    it('skips no-op main-to-staging sync when trees are identical', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('multi', {}, dir);
        const workflowPath = join(dir, '.github', 'workflows', 'main-to-staging-stores.yml');
        const workflow = readFileSync(workflowPath, 'utf-8');

        assert.match(workflow, /is already in sync with main \(no-op\), skipping\./);
        assert.match(workflow, /git rev-parse HEAD\^\{tree\}/);
        assert.match(workflow, /git rev-parse origin\/main\^\{tree\}/);
      } finally {
        teardown();
      }
    });

    it('skips no-op hotfix backports when source and main trees match', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('multi', {}, dir);
        const workflowPath = join(dir, '.github', 'workflows', 'multistore-hotfix-to-main.yml');
        const workflow = readFileSync(workflowPath, 'utf-8');

        assert.match(workflow, /No-op backport: origin\/main and origin\/\$SOURCE trees are identical\./);
        assert.match(workflow, /git rev-parse origin\/main\^\{tree\}/);
        assert.match(workflow, /git rev-parse origin\/\$SOURCE\^\{tree\}/);
      } finally {
        teardown();
      }
    });

    it('backports store sync commits without waiting for next root edit', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('multi', {}, dir);
        const workflowPath = join(dir, '.github', 'workflows', 'multistore-hotfix-to-main.yml');
        const workflow = readFileSync(workflowPath, 'utf-8');

        assert.match(workflow, /STORE_CHANGED/);
        assert.match(workflow, /git diff --quiet "\$MERGE_BASE" "origin\/\$SOURCE" -- "stores\/\$\{SOURCE_ALIAS\}\/"/);
        assert.match(workflow, /\[ -n "\$COMMITS" \] \|\| \[ -n "\$STORE_CHANGED" \]/);
      } finally {
        teardown();
      }
    });

    it('keeps live minified assets out of main hotfix backports', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('multi', {}, dir);
        const workflowPath = join(dir, '.github', 'workflows', 'multistore-hotfix-to-main.yml');
        const workflow = readFileSync(workflowPath, 'utf-8');

        assert.match(workflow, /':!assets\/'/);
        assert.match(workflow, /grep -v "chore\(assets\)"/);
      } finally {
        teardown();
      }
    });

    it('ignores no-op commits in nightly hotfix tagging', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeNightlyHotfix: true }, dir);
        const workflowPath = join(dir, '.github', 'workflows', 'nightly-hotfix.yml');
        const workflow = readFileSync(workflowPath, 'utf-8');

        assert.match(workflow, /git diff-tree --quiet --no-commit-id -r "\$SHA"/);
        assert.match(workflow, /Skipping no-op commit \(empty tree diff\): \$SHA/);
      } finally {
        teardown();
      }
    });

    it('runs hotfix tagging weekly behind a cheap API-only gate', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeNightlyHotfix: true }, dir);
        const workflow = readFileSync(join(dir, '.github', 'workflows', 'nightly-hotfix.yml'), 'utf-8');
        assert.match(workflow, /cron: '0 7 \* \* 1'/);
        assert.doesNotMatch(workflow, /cron: '0 7 \* \* \*'/);
        assert.match(workflow, /workflow_dispatch:/);
        // Name kept so create-release / main-to-staging-stores workflow_run triggers still match.
        assert.match(workflow, /^name: Nightly Hotfix Tag$/m);
        const gate = workflow.slice(workflow.indexOf('  gate:'), workflow.indexOf('  check:'));
        assert.match(gate, /git\/matching-refs\/tags\/v/);
        assert.match(gate, /compare\/\$\{LATEST_TAG\}\.\.\.\$\{HEAD_SHA\}/);
        assert.doesNotMatch(gate, /actions\/checkout|npm (ci|install)/);
        assert.match(workflow, /check:\n    needs: gate\n    if: needs\.gate\.outputs\.proceed == 'true'/);
      } finally {
        teardown();
      }
    });

    it('skips nightly hotfix by default (opt-in)', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', {}, dir);
        assert.equal(existsSync(join(dir, '.github', 'workflows', 'nightly-hotfix.yml')), false);
      } finally {
        teardown();
      }
    });

    it('pr-update skips drafts, listens to ready_for_review, and cancels in-progress', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includePreview: true }, dir);
        const wf = readFileSync(join(dir, '.github', 'workflows', 'pr-update.yml'), 'utf-8');
        assert.match(wf, /ready_for_review/);
        assert.match(wf, /github\.event\.pull_request\.draft == false/);
        assert.match(wf, /cancel-in-progress: true/);
        const close = readFileSync(join(dir, '.github', 'workflows', 'pr-close.yml'), 'utf-8');
        assert.match(close, /cleanup-theme:[\s\S]*?actions: write/);
      } finally {
        teardown();
      }
    });

    it('lighthouse runs only on staging -> main PRs, not in build-pipeline', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeBuild: true }, dir);
        const lh = readFileSync(join(dir, '.github', 'workflows', 'lighthouse.yml'), 'utf-8');
        assert.match(lh, /branches: \[main\]/);
        assert.match(lh, /head\.ref == 'staging'/);
        const bp = readFileSync(join(dir, '.github', 'workflows', 'build-pipeline.yml'), 'utf-8');
        assert.doesNotMatch(bp, /lighthouse/i);
      } finally {
        teardown();
      }
    });

    it('lighthouse picks one Shopify auth mode and falls back to the Theme Access token', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeBuild: true }, dir);
        const lh = readFileSync(join(dir, '.github', 'workflows', 'lighthouse.yml'), 'utf-8');
        // Manual runs on staging; concurrency works without a PR number.
        assert.match(lh, /^  workflow_dispatch:/m);
        assert.match(lh, /github\.event_name == 'workflow_dispatch' && github\.ref_name == 'staging'/);
        assert.match(lh, /group: lighthouse-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}/);
        // Gate accepts the Theme Access token and no longer requires LHCI_GITHUB_APP_TOKEN.
        assert.match(lh, /elif \[ -n "\$SHOPIFY_THEME_ACCESS_TOKEN" \]; then\n\s*HAS_SHOP_AUTH=true/);
        assert.doesNotMatch(lh, /-z "\$LHCI_GITHUB_APP_TOKEN"/);
        // The repo's own .lighthouserc.* must not override the action's config.
        assert.match(lh, /name: Remove local Lighthouse CI config\n\s*run: rm -f \.lighthouserc\.\* lighthouserc\.\*/);
        assert.ok(
          lh.indexOf('Remove local Lighthouse CI config') < lh.indexOf('uses: shopify/lighthouse-ci-action@v1'),
          'config removal must run before the Lighthouse step'
        );
        // Auth step tests the client pair silently and falls through in order.
        assert.match(lh, /id: auth/);
        assert.match(lh, /curl -s -o "\$RESP"[\s\S]*admin\/oauth\/access_token[\s\S]*grant_type=client_credentials/);
        assert.match(lh, /MODE=client[\s\S]*MODE=legacy[\s\S]*MODE=theme/);
        assert.match(
          lh,
          /access_token: \$\{\{ \(steps\.auth\.outputs\.mode == 'legacy' && secrets\.SHOP_ACCESS_TOKEN\) \|\| \(steps\.auth\.outputs\.mode == 'theme' && secrets\.SHOPIFY_THEME_ACCESS_TOKEN\) \|\| '' \}\}/
        );
        // Theme mode reads handles from vars or the storefront.
        assert.match(lh, /vars\.LHCI_PRODUCT_HANDLE/);
        assert.match(lh, /vars\.LHCI_COLLECTION_HANDLE/);
        assert.match(lh, /\/products\.json\?limit=1/);
        assert.match(lh, /\/collections\.json/);
        assert.match(lh, /form_type=storefront_password/);
        assert.match(lh, /product_handle: \$\{\{ steps\.handles\.outputs\.product \}\}/);
        assert.match(lh, /collection_handle: \$\{\{ steps\.handles\.outputs\.collection \}\}/);
        // Kept: thresholds, opt-out, password, optional LHCI token.
        assert.match(lh, /lhci_min_score_performance: 0\.9/);
        assert.match(lh, /lhci_min_score_accessibility: 0\.9/);
        assert.match(lh, /lighthouse_workflows===false/);
        assert.match(lh, /password: \$\{\{ secrets\.SHOP_PASSWORD \}\}/);
        assert.match(lh, /lhci_github_app_token: \$\{\{ secrets\.LHCI_GITHUB_APP_TOKEN \}\}/);
      } finally {
        teardown();
      }
    });

    it('includes preview workflows when includePreview is true', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includePreview: true }, dir);
        const workflowsDir = join(dir, '.github', 'workflows');
        const files = readdirSync(workflowsDir).filter((f) => f.endsWith('.yml'));
        const hasPreview = files.some((f) => f.includes('pr-update') || f.includes('preview'));
        assert.ok(hasPreview, 'expected at least one preview workflow');
        const hasMulti = files.includes('cleanup-orphan-preview-themes.yml');
        const hasPublish = files.includes('reusable-publish-pr-preview-store.yml');
        const prUpdate = readFileSync(join(workflowsDir, 'pr-update.yml'), 'utf-8');
        const prClose = readFileSync(join(workflowsDir, 'pr-close.yml'), 'utf-8');
        const orphanCleanup = readFileSync(join(workflowsDir, 'cleanup-orphan-preview-themes.yml'), 'utf-8');
        const publishPreview = readFileSync(join(workflowsDir, 'reusable-publish-pr-preview-store.yml'), 'utf-8');
        const commentWorkflow = readFileSync(join(workflowsDir, 'reusable-comment-on-pr.yml'), 'utf-8');
        // Single preview job: filter + resolve + per-store push in one runner.
        assert.match(prUpdate, /^  preview:\s*$/m);
        assert.doesNotMatch(prUpdate, /^  (filter|extract-pr-number|validate-environment|validate-secrets-per-store|publish-preview-store):/m);
        assert.doesNotMatch(prUpdate, /cleanup-themes:/);
        assert.match(prUpdate, /comment-on-pr:\s*\n\s*needs:\s*\[preview\]/m);
        assert.match(prUpdate, /SHOPIFY_STORE_URL_\$\{ALIAS_SECRET\}/);
        // Previews are unpublished themes (development themes give random 422s on ?preview_theme_id=).
        assert.doesNotMatch(prUpdate, /--development/);
        assert.match(prUpdate, /PREVIEW_THEME_NAME="climaybe-pr-\$\(\(10#\$\{PR_NUMBER\}\)\)"/);
        assert.match(prUpdate, /shopify theme list --store "\$SHOPIFY_STORE_URL" --password "\$CLI_TOKEN" --json/);
        assert.match(prUpdate, /select\(\.name == \$n and \(\(\.role \/\/ ""\) \| ascii_downcase\) == "unpublished"\)/);
        assert.match(prUpdate, /--theme "\$EXISTING_ID" --json/);
        assert.match(prUpdate, /--unpublished --theme "\$PREVIEW_THEME_NAME" --json/);
        assert.match(prUpdate, /Overlaying stores\/\$\{ALIAS\}\//);
        assert.match(prUpdate, /name: preview-fragment-all/);
        assert.match(prUpdate, /pull-requests: read/);
        assert.match(commentWorkflow, /process\.env\.HEAD_SHA_INPUT \|\| context\.payload\.pull_request\?\.head\?\.sha/);
        const redeployWf = readFileSync(join(workflowsDir, 'pr-preview-redeploy.yml'), 'utf-8');
        assert.match(redeployWf, /head_sha: \$\{\{ needs\.prepare\.outputs\.head_sha \}\}/);
        assert.match(prUpdate, /types:\s*\[opened,\s*synchronize,\s*reopened,\s*ready_for_review,\s*labeled,\s*unlabeled\]/);
        assert.match(prUpdate, /contains\(github\.event\.pull_request\.labels\.\*\.name,\s*'skip-preview'\)/);
        assert.match(prUpdate, /\\\[skip-preview\\\]/);
        assert.match(prUpdate, /Detect skip-preview opt-out/);
        assert.match(prUpdate, /github\.event\.label\.name\s*==\s*'skip-preview'/);
        assert.match(prUpdate, /HEAD_REF:\s*\$\{\{\s*github\.event\.pull_request\.head\.ref\s*\}\}/);
        assert.match(prUpdate, /const branchRef = headRef \|\| baseRef;/);
        assert.match(prClose, /HEAD_REF:\s*\$\{\{\s*github\.event\.pull_request\.head\.ref\s*\}\}/);
        assert.match(prClose, /const branchRef = headRef \|\| baseRef;/);
        assert.match(orphanCleanup, /actions:\s*write/);
        const cleanup = readFileSync(join(workflowsDir, 'reusable-cleanup-themes.yml'), 'utf-8');
        assert.doesNotMatch(cleanup, /\*"climaybe-pr-\$\{UNPADDED\}"\*/);
        assert.match(cleanup, /climaybe-pr-\$\{UNPADDED\}\(\\\$\|-\[a-z\]\)/);
        assert.match(orphanCleanup, /pull_request:\s*\n\s*types:\s*\[closed\]/m);
        assert.match(publishPreview, /path:\s*fragment-\*\.json/);
        assert.match(publishPreview, /Sync stores\/<alias>\/ JSON to root for preview/);
        assert.match(publishPreview, /Overlaying stores\/\$\{ALIAS\}\//);
        assert.match(publishPreview, /theme push/);
        assert.doesNotMatch(publishPreview, /--development/);
        assert.match(publishPreview, /PREVIEW_THEME_NAME="climaybe-pr-\$\{UNPADDED\}"/);
        assert.match(publishPreview, /select\(\.name == \$n and \(\(\.role \/\/ ""\) \| ascii_downcase\) == "unpublished"\)/);
        assert.match(publishPreview, /--theme "\$EXISTING_ID"/);
        assert.match(publishPreview, /--unpublished \\\s*\n\s*--theme "\$PREVIEW_THEME_NAME"/);
        // Cleanup deletes unpublished previews and leftover development previews, never main/live.
        assert.match(cleanup, /unpublished\|development\) ;;/);
        assert.match(cleanup, /\*\) continue ;;/);
        // PR comment describes the unpublished theme and its theme-limit cost.
        assert.match(commentWorkflow, /Unpublished theme/);
        assert.match(commentWorkflow, /counts against the store's theme limit/);
        assert.doesNotMatch(commentWorkflow, /Expires after ~7 days/);
        assert.match(publishPreview, /SHOP_CLIENT_ID/);
        assert.match(commentWorkflow, /climaybe-preview-comment/);
        assert.match(commentWorkflow, /\$\{alias\} editor preview/);
        assert.match(commentWorkflow, /issues\.updateComment/);
        assert.match(commentWorkflow, /issues\.deleteComment/);
        assert.match(commentWorkflow, /\/redeploy/);
        assert.doesNotMatch(prUpdate, /reusable-publish-pr-preview-store\.yml/);
        assert.ok(files.includes('pr-preview-redeploy.yml'), 'expected pr-preview-redeploy.yml');
        const redeploy = readFileSync(join(workflowsDir, 'pr-preview-redeploy.yml'), 'utf-8');
        assert.match(redeploy, /issue_comment:/);
        assert.match(redeploy, /\/redeploy/);
        assert.ok(hasMulti, 'expected cleanup-orphan-preview-themes.yml');
        assert.ok(hasPublish, 'expected reusable-publish-pr-preview-store.yml');
      } finally {
        teardown();
      }
    });

    it('includes profile workflows when includeProfile is true', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeProfile: true }, dir);
        const workflowsDir = join(dir, '.github', 'workflows');
        const files = readdirSync(workflowsDir).filter((f) => f.endsWith('.yml'));
        const hasProfile = files.some((f) => f.includes('liquid-performance') || f.includes('liquid-profile'));
        assert.ok(hasProfile, 'expected at least one profile workflow');
      } finally {
        teardown();
      }
    });

    it('does not include profile workflows by default', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', {}, dir);
        const workflowsDir = join(dir, '.github', 'workflows');
        const files = readdirSync(workflowsDir).filter((f) => f.endsWith('.yml'));
        const hasProfile = files.some((f) => f.includes('liquid-performance') || f.includes('liquid-profile'));
        assert.ok(!hasProfile, 'expected no profile workflows when not opted in');
      } finally {
        teardown();
      }
    });

    it('includes linear-status-sync when includeLinear is true', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeLinear: true }, dir);
        const workflowPath = join(dir, '.github', 'workflows', 'linear-status-sync.yml');
        assert.ok(existsSync(workflowPath), 'expected linear-status-sync.yml');
        const workflow = readFileSync(workflowPath, 'utf-8');
        assert.match(workflow, /climaybe — Linear Issue Status Sync/);
        assert.match(workflow, /LINEAR_API_KEY/);
        assert.match(workflow, /Staged @staging-<alias>/);
        assert.match(workflow, /issueUpdate/);
        assert.match(workflow, /\[skip-store-sync\]/);
        assert.match(workflow, /\[stores-to-root\]/);
        assert.match(workflow, /\[root-to-stores\]/);
        assert.match(workflow, /\[hotfix-backport\]/);
        assert.match(workflow, /chore\(release\)/);
        assert.match(workflow, /staging-\*/);
        assert.match(workflow, /live-\*/);
        assert.match(workflow, /github\.event\.before/);
      } finally {
        teardown();
      }
    });

    it('does not include linear workflows by default and removes them on rescaffold', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeLinear: true }, dir);
        assert.ok(existsSync(join(dir, '.github', 'workflows', 'linear-status-sync.yml')));
        scaffoldWorkflows('single', {}, dir);
        const files = readdirSync(join(dir, '.github', 'workflows')).filter((f) => f.endsWith('.yml'));
        assert.ok(!files.includes('linear-status-sync.yml'), 'expected linear workflow removed when disabled');
      } finally {
        teardown();
      }
    });

    it('includes store QA workflows when includeStoreQa is true', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeStoreQa: true }, dir);
        const workflowsDir = join(dir, '.github', 'workflows');
        assert.ok(existsSync(join(workflowsDir, 'store-qa.yml')), 'expected store-qa.yml');
        assert.ok(existsSync(join(workflowsDir, 'store-qa-manual.yml')), 'expected store-qa-manual.yml');
        const wf = readFileSync(join(workflowsDir, 'store-qa.yml'), 'utf-8');
        assert.match(wf, /name: qa-auto/);
        assert.match(wf, /CURSOR_API_KEY/);
        assert.match(wf, /workflow_run/);
        assert.match(wf, /PR Update/);
        assert.match(wf, /climaybe-qa-autofix-attempted/);
        assert.match(wf, /resolve-preview/);
        assert.match(wf, /store_qa_workflows/);
        // Security: same-repo + pull_request event on job if; base filter in resolve (not pull_requests[0])
        assert.match(wf, /head_repository\.full_name == github\.repository/);
        assert.match(wf, /workflow_run\.event == 'pull_request'/);
        assert.doesNotMatch(wf, /pull_requests\[0\]\.base\.ref/);
        assert.match(wf, /wrong-base/);
        assert.match(wf, /Close checks for non-target base/);
        assert.match(wf, /Close checks when gate skips/);
        assert.match(wf, /npm ci --ignore-scripts/);
        assert.match(wf, /Exact SHA only/);
        assert.match(wf, /stale-head/);
        assert.match(wf, /skipped: no theme changes, no preview/);
        // Fail closed on select: true release full suite (not funnel-only stub / not green skip)
        assert.match(wf, /failing closed: running true release full suite/);
        assert.match(wf, /--release/);
        assert.match(wf, /--files "layout\/theme\.liquid"/);
        assert.match(wf, /buildFailClosedFullSuiteSelection/);
        assert.match(wf, /selectionFailed = true|selectionFailed: true/);
        assert.match(wf, /skipBrowser = false|skipBrowser: false/);
        // Must not hardcode a funnel-only grep while claiming fullSuite
        assert.doesNotMatch(wf, /grep:\s*"@funnel\|@purchase"/);
        assert.doesNotMatch(wf, /tags:\s*\["@funnel",\s*"@purchase"\]/);
        // Old fail-open green-skip synthesis must stay gone
        assert.doesNotMatch(wf, /"skipBrowser":true,"themeFileCount":0/);
        assert.doesNotMatch(
          wf,
          /echo '\{"scope":"small"[^']*"skipBrowser":true,"themeFileCount":0\}'/
        );
        // Empty grep last resort omits --grep so all specs run
        assert.match(wf, /runAllSpecs: true/);
        assert.match(wf, /if \[ -n "\$GREP" \]; then/);
        assert.match(wf, /playwright test -c "\$CONFIG" --grep "\$GREP"/);
        assert.match(wf, /playwright test -c "\$CONFIG"$/m);
        // Preview resolve failure must close qa-manual (not leave required check pending)
        assert.match(wf, /Close checks when preview URL cannot be resolved/);
        assert.match(wf, /preview\.outcome == 'failure'/);
        assert.match(wf, /failed: preview URL unresolved/);
        assert.match(wf, /conclusion: 'neutral'/);
        // Theme specs via dual projects — do not pass qa/specs as CLI path
        assert.doesNotMatch(wf, /EXTRA="qa\/specs"/);
        assert.match(wf, /Do not pass qa\/specs as a CLI path/);
        assert.match(wf, /dual projects/);
        // CURSOR_API_KEY must not be job-level env (only autofix step)
        assert.doesNotMatch(wf, /^ {4}env:\n {6}CURSOR_API_KEY:/m);
        assert.match(wf, /# Secret only on this step[\s\S]*CURSOR_API_KEY: \$\{\{ secrets\.CURSOR_API_KEY \}\}/);
        const manual = readFileSync(join(workflowsDir, 'store-qa-manual.yml'), 'utf-8');
        assert.match(manual, /types: \[edited\]/);
        assert.doesNotMatch(manual, /types: \[edited, created\]/);
        assert.match(manual, /github-actions\[bot\]/);
        assert.match(manual, /climaybe-qa-manual-sha/);
      } finally {
        teardown();
      }
    });

    it('omits store QA workflows by default and removes them on rescaffold', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeStoreQa: true }, dir);
        assert.ok(existsSync(join(dir, '.github', 'workflows', 'store-qa.yml')));
        scaffoldWorkflows('single', {}, dir);
        const files = readdirSync(join(dir, '.github', 'workflows')).filter((f) => f.endsWith('.yml'));
        assert.ok(!files.includes('store-qa.yml'), 'expected store-qa.yml removed when disabled');
      } finally {
        teardown();
      }
    });

    it('profile workflow measures 4 templates with TTFB averaging', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeProfile: true }, dir);
        const reusable = readFileSync(join(dir, '.github', 'workflows', 'reusable-liquid-profile.yml'), 'utf-8');
        assert.match(reusable, /index/);
        assert.match(reusable, /collection/);
        assert.match(reusable, /product/);
        assert.match(reusable, /cart/);
        assert.match(reusable, /iterations/);
        assert.match(reusable, /warm-up/);
        assert.match(reusable, /shopify theme push/);
        assert.match(reusable, /--development/);
        assert.match(reusable, /climaybe-liquid-profile/);
        // Retries Shopify's intermittent 422 for ?preview_theme_id=<development theme>.
        assert.match(reusable, /"\$HTTP_CODE" = "422" \] && grep -q "Theme cannot be previewed" "\$BODY_FILE"/);
        assert.match(reusable, /\[ "\$ATTEMPT" -lt 5 \]/);
        assert.match(reusable, /curl -s -o "\$BODY_FILE"/);
        assert.match(reusable, /shopify theme delete/);
        assert.match(reusable, /GITHUB_STEP_SUMMARY/);
        assert.match(reusable, /SHOP_CLIENT_ID/);

        const pipeline = readFileSync(join(dir, '.github', 'workflows', 'liquid-performance.yml'), 'utf-8');
        assert.match(pipeline, /push:/);
        assert.match(pipeline, /branches:.*main/);
        assert.match(pipeline, /reusable-liquid-profile\.yml/);
        assert.match(pipeline, /hotfix-backport/);
      } finally {
        teardown();
      }
    });

    it('includes build workflows when includeBuild is true', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeBuild: true }, dir);
        const workflowsDir = join(dir, '.github', 'workflows');
        const files = readdirSync(workflowsDir).filter((f) => f.endsWith('.yml'));
        const hasBuild = files.some((f) => f.includes('build') || f.includes('release'));
        assert.ok(hasBuild, 'expected at least one build workflow');
        const reusableBuild = readFileSync(join(workflowsDir, 'reusable-build.yml'), 'utf-8');
        assert.match(reusableBuild, /Detect build entrypoints/);
        assert.match(reusableBuild, /Install dependencies from lockfile/);
        assert.match(reusableBuild, /npm ci/);
        assert.match(reusableBuild, /npx --no-install climaybe build-scripts/);
        assert.doesNotMatch(reusableBuild, /scripts_minify=true/);
        assert.doesNotMatch(reusableBuild, /build-scripts --minify/);
        assert.match(reusableBuild, /dorny\/paths-filter/);
        assert.match(reusableBuild, /Decide which build steps to run/);
        assert.match(reusableBuild, /Finalize success/);
        assert.match(reusableBuild, /git add -f assets\/\*\.js/);
        const buildPipeline = readFileSync(join(workflowsDir, 'build-pipeline.yml'), 'utf-8');
        assert.match(buildPipeline, /startsWith\(github\.ref_name, 'live-'\)/);
        assert.match(buildPipeline, /contains\(github\.actor, '\[bot\]'\)/);
        const lighthouse = readFileSync(join(workflowsDir, 'lighthouse.yml'), 'utf-8');
        assert.match(lighthouse, /client_id:\s*\$\{\{\s*steps\.auth\.outputs\.mode == 'client' && secrets\.SHOP_CLIENT_ID/);
        assert.match(lighthouse, /client_secret:\s*\$\{\{\s*steps\.auth\.outputs\.mode == 'client' && secrets\.SHOP_CLIENT_SECRET/);
        assert.match(lighthouse, /SHOP_CLIENT_ID\+SHOP_CLIENT_SECRET/);
        assert.match(buildPipeline, /paths-ignore:[\s\S]*init\.sh/);
        assert.match(buildPipeline, /paths-ignore:[\s\S]*feature_list\.json/);
      } finally {
        teardown();
      }
    });

    it('reads head commit message safely in post-merge-tag detect step', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', {}, dir);
        const workflowPath = join(dir, '.github', 'workflows', 'post-merge-tag.yml');
        const workflow = readFileSync(workflowPath, 'utf-8');
        assert.match(workflow, /COMMIT_MESSAGE:\s*\$\{\{\s*github\.event\.head_commit\.message\s*\}\}/);
        assert.match(workflow, /COMMIT_MSG=\$\(printf '%s\\n' "\$COMMIT_MESSAGE" \| head -1\)/);
      } finally {
        teardown();
      }
    });

    it('reads head commit message safely in multi-store sync gate steps', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('multi', {}, dir);
        const workflowsDir = join(dir, '.github', 'workflows');
        const files = [
          'main-to-staging-stores.yml',
          'root-to-stores.yml',
          'stores-to-root.yml',
        ];
        for (const file of files) {
          const workflow = readFileSync(join(workflowsDir, file), 'utf-8');
          assert.match(
            workflow,
            /COMMIT_MESSAGE:\s*\$\{\{\s*github\.event\.head_commit\.message\s*\}\}/,
            `${file} should set COMMIT_MESSAGE under env`
          );
          assert.match(
            workflow,
            /COMMIT_MSG=\$\(printf '%s\\n' "\$COMMIT_MESSAGE"\)/,
            `${file} should read COMMIT_MSG via printf from env`
          );
          assert.doesNotMatch(
            workflow,
            /COMMIT_MSG="\$\{\{\s*github\.event\.head_commit\.message\s*\}\}"/,
            `${file} must not interpolate head_commit.message into the shell script`
          );
        }
      } finally {
        teardown();
      }
    });

    it('gates create-release on an existing release without checkout', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeBuild: true }, dir);
        const wf = readFileSync(join(dir, '.github', 'workflows', 'create-release.yml'), 'utf-8');
        const gate = wf.slice(wf.indexOf('  gate:'), wf.indexOf('  build:'));
        assert.match(gate, /releases\/tags\/\$TAG_NAME/);
        assert.match(gate, /workflow_run\.conclusion == 'success'/);
        assert.doesNotMatch(gate, /actions\/checkout/);
        assert.match(wf, /build:\n    needs: gate\n    if: needs\.gate\.outputs\.proceed == 'true'/);
      } finally {
        teardown();
      }
    });

    it('wires create-release to tagging workflow completion', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeBuild: true }, dir);
        const releaseWorkflow = readFileSync(join(dir, '.github', 'workflows', 'create-release.yml'), 'utf-8');
        assert.match(releaseWorkflow, /workflow_run:/);
        assert.match(releaseWorkflow, /Post-Merge Tag/);
        assert.match(releaseWorkflow, /Nightly Hotfix Tag/);
        assert.match(releaseWorkflow, /tag_name:\s*\$\{\{\s*steps\.tag\.outputs\.tag_name\s*\}\}/);
        assert.match(releaseWorkflow, /FILTERED_COMMITS=/);
        assert.match(releaseWorkflow, /\^Sync main → staging-/);
        assert.match(releaseWorkflow, /\\\[root-to-stores\\\]/);
      } finally {
        teardown();
      }
    });

    it('does not install per-repo build script shims', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeBuild: true }, dir);
        scaffoldWorkflows('single', { includeBuild: false }, dir);
        assert.ok(!existsSync(join(dir, '.climaybe', 'build-scripts.js')));
        assert.ok(!existsSync(join(dir, 'build-scripts.js')));
      } finally {
        teardown();
      }
    });

    it('overwrites existing workflows on second scaffold', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', {}, dir);
        const first = readdirSync(join(dir, '.github', 'workflows')).filter((f) => f.endsWith('.yml')).length;
        scaffoldWorkflows('single', {}, dir);
        const second = readdirSync(join(dir, '.github', 'workflows')).filter((f) => f.endsWith('.yml')).length;
        assert.strictEqual(first, second);
      } finally {
        teardown();
      }
    });
  });

  describe('runs-on (CLIMAYBE_RUNNER)', () => {
    const ALL = {
      includePreview: true,
      includeBuild: true,
      includeProfile: true,
      includeLinear: true,
      includeStoreQa: true,
      includeNightlyHotfix: true,
    };
    // Jobs that must stay GitHub-hosted: Playwright browser deps.
    const HOSTED_ONLY = new Set(['store-qa.yml:qa-auto']);

    /** Return [{ file, job, runsOn }] for every job in every generated workflow. */
    function collectRunsOn(dir) {
      const workflowsDir = join(dir, '.github', 'workflows');
      const out = [];
      for (const file of readdirSync(workflowsDir).filter((f) => f.endsWith('.yml'))) {
        const lines = readFileSync(join(workflowsDir, file), 'utf-8').split('\n');
        let inJobs = false;
        let job = null;
        for (const line of lines) {
          if (/^jobs:\s*$/.test(line)) {
            inJobs = true;
            continue;
          }
          if (!inJobs) continue;
          if (/^\S/.test(line)) {
            inJobs = false;
            continue;
          }
          const jobMatch = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
          if (jobMatch) job = jobMatch[1];
          const runsOn = line.match(/^ {4}runs-on:\s*(.+?)\s*$/);
          if (runsOn && job) out.push({ file, job, runsOn: runsOn[1] });
        }
      }
      return out;
    }

    for (const mode of ['single', 'multi']) {
      it(`uses vars.CLIMAYBE_RUNNER with ubuntu-latest fallback for every ${mode} job except the exceptions`, () => {
        const dir = setup();
        try {
          scaffoldWorkflows(mode, ALL, dir);
          const entries = collectRunsOn(dir);
          assert.ok(entries.length > 20, `expected many jobs, got ${entries.length}`);
          for (const { file, job, runsOn } of entries) {
            const key = `${file}:${job}`;
            if (HOSTED_ONLY.has(key)) {
              assert.strictEqual(runsOn, 'ubuntu-latest', `${key} must stay on ubuntu-latest`);
            } else {
              assert.strictEqual(runsOn, RUNNER_RUNS_ON, `${key} should read CLIMAYBE_RUNNER`);
            }
          }
        } finally {
          teardown();
        }
      });
    }

    it('emits the exact runs-on line used by Voldt (voldt#382)', () => {
      assert.strictEqual(RUNNER_RUNS_ON, "${{ vars.CLIMAYBE_RUNNER || 'ubuntu-latest' }}");
    });

    it('runs lighthouse-ci (Docker action) and the gate on the runner', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeBuild: true }, dir);
        const entries = collectRunsOn(dir).filter((e) => e.file === 'lighthouse.yml');
        const byJob = Object.fromEntries(entries.map((e) => [e.job, e.runsOn]));
        assert.strictEqual(byJob['lighthouse-ci'], RUNNER_RUNS_ON);
        assert.strictEqual(byJob['lighthouse-gate'], RUNNER_RUNS_ON);
      } finally {
        teardown();
      }
    });

    it('keeps the Store QA Playwright job (qa-auto) on ubuntu-latest', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('single', { includeStoreQa: true }, dir);
        const entries = collectRunsOn(dir);
        const qaAuto = entries.find((e) => e.file === 'store-qa.yml' && e.job === 'qa-auto');
        assert.ok(qaAuto, 'store-qa.yml qa-auto job should exist');
        assert.strictEqual(qaAuto.runsOn, 'ubuntu-latest');
        const qaManual = entries.find((e) => e.file === 'store-qa-manual.yml' && e.job === 'qa-manual');
        assert.strictEqual(qaManual?.runsOn, RUNNER_RUNS_ON);
      } finally {
        teardown();
      }
    });

    it('leaves no bare runs-on: ubuntu-latest outside the two exceptions', () => {
      const dir = setup();
      try {
        scaffoldWorkflows('multi', ALL, dir);
        const bare = collectRunsOn(dir).filter(
          (e) => e.runsOn === 'ubuntu-latest' && !HOSTED_ONLY.has(`${e.file}:${e.job}`)
        );
        assert.deepStrictEqual(bare, []);
      } finally {
        teardown();
      }
    });
  });

  describe('Shopify client-credentials token request', () => {
    const TOKEN_FILES = [
      'pr-update.yml',
      'reusable-publish-pr-preview-store.yml',
      'reusable-cleanup-themes.yml',
      'reusable-liquid-profile.yml',
    ];

    // Each copy of the helpers starts at SHOPIFY_TOKEN_ERROR_FILE="$(mktemp)" and ends with the
    // closing brace of report_shopify_token_failure(). Returns dedented shell snippets.
    function extractTokenHelpers(content) {
      const lines = content.split('\n');
      const snippets = [];
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^( *)SHOPIFY_TOKEN_ERROR_FILE="\$\(mktemp\)"$/);
        if (!m) continue;
        const indent = m[1];
        let j = lines.findIndex((l, k) => k > i && l === `${indent}report_shopify_token_failure() {`);
        assert.ok(j > i, 'report_shopify_token_failure() follows resolve_shopify_cli_token()');
        while (lines[j] !== `${indent}}`) j++;
        snippets.push(lines.slice(i, j + 1).map((l) => l.slice(indent.length)).join('\n'));
        i = j;
      }
      return snippets;
    }

    function scaffoldAll(dir) {
      scaffoldWorkflows('multi', { includePreview: true, includeProfile: true }, dir);
      const workflowsDir = join(dir, '.github', 'workflows');
      return Object.fromEntries(TOKEN_FILES.map((f) => [f, readFileSync(join(workflowsDir, f), 'utf-8')]));
    }

    // Runs the extracted helpers with a fake curl that answers FAKE_CODE / FAKE_BODY.
    function runHelpers(dir, snippet, env) {
      const bin = join(dir, 'fakebin');
      if (!existsSync(bin)) {
        mkdirSync(bin, { recursive: true });
        writeFileSync(
          join(bin, 'curl'),
          [
            '#!/usr/bin/env bash',
            'out=""; hdr=""',
            'while [ $# -gt 0 ]; do case "$1" in',
            '  -o) out="$2"; shift;;',
            '  -D) hdr="$2"; shift;;',
            '  -H) [ -n "${FAKE_HDR_LOG:-}" ] && echo "$2" >> "$FAKE_HDR_LOG"; shift;;',
            'esac; shift; done',
            '[ -n "$hdr" ] && printf \'HTTP/2 %s\\r\\ncontent-type: text/html\\r\\nset-cookie: _fake_session=cookie-value\\r\\nx-request-id: %s\\r\\n\\r\\n\' "$FAKE_CODE" "${FAKE_REQID:-}" > "$hdr"',
            'printf \'%s\' "$FAKE_BODY" > "$out"',
            'printf \'%s\' "$FAKE_CODE"',
            '',
          ].join('\n')
        );
        chmodSync(join(bin, 'curl'), 0o755);
      }
      const summary = join(dir, 'summary.md');
      writeFileSync(summary, '');
      const script = `set -euo pipefail\nSTORE_HOST=store.invalid\n${snippet}\nrc=0\nT="$(resolve_shopify_cli_token)" || rc=$?\necho "rc=$rc"\nif [ "$rc" -ne 0 ]; then report_shopify_token_failure "$rc" store-a; fi\n`;
      const res = spawnSync('bash', ['-c', script], {
        encoding: 'utf-8',
        env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_STEP_SUMMARY: summary, ...env },
      });
      return { out: res.stdout + res.stderr, summary: readFileSync(summary, 'utf-8') };
    }

    it('does not use curl -f and keeps every copy of the helpers identical', () => {
      const dir = setup();
      try {
        const files = scaffoldAll(dir);
        const all = [];
        for (const [name, content] of Object.entries(files)) {
          assert.ok(!/curl\s[^\n]*-f\s[^\n]*oauth\/access_token/.test(content), `${name}: token request must not use curl -f`);
          assert.match(content, /-w '%\{http_code\}' -X POST "https:\/\/\$\{STORE_HOST\}\/admin\/oauth\/access_token"/);
          assert.match(content, /oauth\/access_token" \\\n\s+-H "Content-Type: application\/x-www-form-urlencoded" \\\n\s+-H "Accept: application\/json" \\/);
          assert.ok(!/^\s*set -x/m.test(content), `${name}: no set -x`);
          const snippets = extractTokenHelpers(content);
          assert.ok(snippets.length >= 1, `${name}: has token helpers`);
          all.push(...snippets);
        }
        assert.ok(all.every((s) => s === all[0]), 'all copies of the token helpers are the same');
      } finally {
        teardown();
      }
    });

    it('prints HTTP status and redacted Shopify error body when the request is refused', () => {
      const dir = setup();
      try {
        const [snippet] = extractTokenHelpers(scaffoldAll(dir)['reusable-cleanup-themes.yml']);
        const { out, summary } = runHelpers(dir, snippet, {
          SHOP_CLIENT_ID: 'cid-123',
          SHOP_CLIENT_SECRET: 'secret-xyz',
          FAKE_CODE: '400',
          FAKE_BODY:
            '{"error":"invalid_client","error_description":"bad secret-xyz","access_token":"tok-leak","refresh_token":"ref-leak"}',
        });
        assert.match(out, /rc=1/);
        assert.match(out, /Shopify refused the client-credentials token request \(HTTP 400\)/);
        assert.match(out, /Shopify error body: .*invalid_client/);
        assert.ok(!/Missing Shopify auth/.test(out), 'refused request is not reported as missing auth');
        for (const leak of ['secret-xyz', 'cid-123', 'tok-leak', 'ref-leak']) {
          assert.ok(!out.includes(leak), `log must not contain ${leak}`);
          assert.ok(!summary.includes(leak), `summary must not contain ${leak}`);
        }
        assert.match(summary, /HTTP 400/);
        assert.match(summary, /invalid_client/);
      } finally {
        teardown();
      }
    });

    it('cuts the error body to about 500 characters', () => {
      const dir = setup();
      try {
        const [snippet] = extractTokenHelpers(scaffoldAll(dir)['pr-update.yml']);
        const { out } = runHelpers(dir, snippet, {
          SHOP_CLIENT_ID: 'fake-client-id-0000',
          SHOP_CLIENT_SECRET: 'fake-client-secret-0000',
          FAKE_CODE: '503',
          FAKE_BODY: 'x'.repeat(5000),
        });
        const line = out.split('\n').find((l) => l.startsWith('Shopify error body: '));
        assert.ok(line, 'error body line printed');
        assert.ok(line.length <= 'Shopify error body: '.length + 500);
      } finally {
        teardown();
      }
    });

    it('never prints the body of a successful answer', () => {
      const dir = setup();
      try {
        const [snippet] = extractTokenHelpers(scaffoldAll(dir)['reusable-publish-pr-preview-store.yml']);
        const ok = runHelpers(dir, snippet, {
          SHOP_CLIENT_ID: 'fake-client-id-0000',
          SHOP_CLIENT_SECRET: 'fake-client-secret-0000',
          FAKE_CODE: '200',
          FAKE_BODY: '{"access_token":"shpat_secret_token","scope":"write_themes"}',
        });
        assert.match(ok.out, /rc=0/);
        assert.ok(!ok.out.includes('shpat_secret_token'));
        assert.ok(!ok.out.includes('write_themes'));
        assert.strictEqual(ok.summary, '');

        const noToken = runHelpers(dir, snippet, {
          SHOP_CLIENT_ID: 'fake-client-id-0000',
          SHOP_CLIENT_SECRET: 'fake-client-secret-0000',
          FAKE_CODE: '200',
          FAKE_BODY: '{"scope":"write_themes","refresh":"private-value"}',
        });
        assert.match(noToken.out, /rc=1/);
        assert.match(noToken.out, /HTTP 200 but without an access_token/);
        assert.ok(!noToken.out.includes('private-value'));
        assert.ok(!noToken.summary.includes('private-value'));
      } finally {
        teardown();
      }
    });

    it('keeps "Missing Shopify auth" only for the case where no credential is set', () => {
      const dir = setup();
      try {
        const [snippet] = extractTokenHelpers(scaffoldAll(dir)['reusable-liquid-profile.yml']);
        const { out } = runHelpers(dir, snippet, {});
        assert.match(out, /rc=2/);
        assert.match(out, /Missing Shopify auth for store-a/);
      } finally {
        teardown();
      }
    });

    it('sends Accept: application/json on the token request', () => {
      const dir = setup();
      try {
        const [snippet] = extractTokenHelpers(scaffoldAll(dir)['pr-update.yml']);
        const hdrLog = join(dir, 'headers.log');
        runHelpers(dir, snippet, {
          SHOP_CLIENT_ID: 'fake-client-id-0000',
          SHOP_CLIENT_SECRET: 'fake-client-secret-0000',
          FAKE_CODE: '200',
          FAKE_BODY: '{"access_token":"shpat_fake"}',
          FAKE_HDR_LOG: hdrLog,
        });
        const headers = readFileSync(hdrLog, 'utf-8').split('\n');
        assert.ok(headers.includes('Accept: application/json'), `headers sent: ${headers.join(', ')}`);
      } finally {
        teardown();
      }
    });

    it('prints error and error_description of a JSON refusal, with the api_key redacted', () => {
      const dir = setup();
      try {
        const [snippet] = extractTokenHelpers(scaffoldAll(dir)['reusable-cleanup-themes.yml']);
        const { out, summary } = runHelpers(dir, snippet, {
          SHOP_CLIENT_ID: '0a1b2c3d4e5f60718293a4b5c6d7e8f9',
          SHOP_CLIENT_SECRET: 'fake-client-secret-0000',
          FAKE_CODE: '400',
          FAKE_REQID: 'fake-req-1234',
          FAKE_BODY:
            '{"error":"application_cannot_be_found","error_description":"Could not find Shopify API application with api_key 0a1b2c3d4e5f60718293a4b5c6d7e8f9"}',
        });
        assert.match(out, /"error":"application_cannot_be_found"/);
        assert.match(out, /"error_description":"Could not find Shopify API application with api_key \[REDACTED\]"/);
        assert.ok(!out.includes('0a1b2c3d4e5f60718293a4b5c6d7e8f9'));
        assert.ok(!summary.includes('0a1b2c3d4e5f60718293a4b5c6d7e8f9'));
        assert.match(out, /Shopify x-request-id: fake-req-1234/);
        assert.match(summary, /Shopify x-request-id: fake-req-1234/);
        // Only x-request-id is taken from the response headers.
        assert.ok(!out.includes('cookie-value') && !out.includes('content-type'));
      } finally {
        teardown();
      }
    });

    it('turns an HTML refusal into text so the message after a long <style> block survives', () => {
      const dir = setup();
      try {
        const [snippet] = extractTokenHelpers(scaffoldAll(dir)['reusable-publish-pr-preview-store.yml']);
        const css = Array.from({ length: 60 }, (_, i) => `.rule-${i} { color: #333; margin: 0 auto; }`).join('\n');
        assert.ok(css.length > 500);
        const html = [
          '<!DOCTYPE html>',
          '<html lang="en"><head><meta charset="utf-8">',
          '<title>400 - Oauth error application_cannot_be_found</title>',
          `<style type="text/css">\n${css}\n</style>`,
          '<script>window.fakeTracking = "<b>not a tag</b>";</script>',
          '</head><body><h1>Oauth error application_cannot_be_found</h1>',
          '<p>What happened? Could not find Shopify API application with api_key fake-client-id-0000</p>',
          '<p>Request ID: fake-req-5678</p>',
          '</body></html>',
        ].join('\n');
        const { out, summary } = runHelpers(dir, snippet, {
          SHOP_CLIENT_ID: 'fake-client-id-0000',
          SHOP_CLIENT_SECRET: 'fake-client-secret-0000',
          FAKE_CODE: '400',
          FAKE_BODY: html,
        });
        const line = out.split('\n').find((l) => l.startsWith('Shopify error body: '));
        assert.ok(line, 'error body line printed');
        assert.match(line, /400 - Oauth error application_cannot_be_found/);
        assert.match(line, /What happened\? Could not find Shopify API application with api_key \[REDACTED\]/);
        assert.match(line, /Request ID: fake-req-5678/);
        assert.ok(!/color|margin|rule-|fakeTracking|<[a-z]/i.test(line), `no CSS, script or tags: ${line}`);
        assert.ok(!out.includes('fake-client-id-0000') && !summary.includes('fake-client-id-0000'));
        assert.match(summary, /What happened\?/);
      } finally {
        teardown();
      }
    });

    it('cleanup reports a refused token request as an error, not as skipped', () => {
      const dir = setup();
      try {
        const cleanup = scaffoldAll(dir)['reusable-cleanup-themes.yml'];
        assert.match(cleanup, /skipped_reason=token_request_failed/);
        assert.match(cleanup, /- \*\*Error\*\*: Shopify token request failed/);
        assert.match(cleanup, /if \[ "\$TOKEN_RC" -eq 2 \]; then\n\s+echo "Missing Shopify secrets; skipping theme cleanup/);
      } finally {
        teardown();
      }
    });
  });
});

describe('Voldt staging merge generation', () => {
  for (const [mode, origin, enabled, expected] of [
    ['multi', 'git@github.com:electricmaybe/voldt.git', true, true],
    ['multi', 'https://github.com/electricmaybe/voldt', true, true],
    ['multi', 'https://github.com/electricmaybe/voldt', undefined, false],
    ['multi', 'https://github.com/electricmaybe/voldt', 'true', false],
    ['single', 'https://github.com/electricmaybe/voldt', true, false],
    ['multi', 'https://github.com/other/voldt', true, false],
    ['multi', 'https://github.com/electricmaybe/other', true, false],
    ['multi', 'https://fakegithub.com/electricmaybe/voldt', true, false],
    ['multi', null, true, false],
  ]) {
    it(`${mode} ${origin} opt-in ${JSON.stringify(enabled)} => ${expected}`, t => {
      const dir = mkdtempSync(join(tmpdir(), 'voldt-'));
      t.after(() => rmSync(dir, { recursive: true }));
      const git = (...args) => assert.equal(spawnSync('git', args, { cwd: dir }).status, 0);
      git('init');
      if (origin) git('remote', 'add', 'origin', origin);
      const config = join(dir, 'climaybe.config.json');
      const file = join(dir, '.github/workflows/voldt-staging-merge.yml');
      writeFileSync(config, JSON.stringify({ voldt_staging_merge: enabled }));
      scaffoldWorkflows(mode, {}, dir);
      assert.equal(existsSync(file), expected);
      if (expected) {
        writeFileSync(config, '{}');
        scaffoldWorkflows(mode, {}, dir);
        assert.equal(existsSync(file), false);
      } else {
        writeFileSync(file, 'customer workflow');
        scaffoldWorkflows(mode, {}, dir);
        assert.equal(readFileSync(file, 'utf8'), 'customer workflow');
      }
    });
  }
});

it('preserves Voldt unit tests when installing the merge template with or without build regeneration', t => {
  const dir = mkdtempSync(join(tmpdir(), 'voldt-build-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: dir }).status, 0);
  git('init');
  git('remote', 'add', 'origin', 'git@github.com:electricmaybe/voldt.git');
  writeFileSync(join(dir, 'climaybe.config.json'), '{"voldt_staging_merge": true}');
  const workflows = join(dir, '.github/workflows');
  mkdirSync(workflows, { recursive: true });
  const pipeline = join(workflows, 'build-pipeline.yml');
  const reusable = join(workflows, 'reusable-build.yml');
  const unitTests = '  unit-tests:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n';
  const original = 'jobs:\n  build:\n    uses: ./.github/workflows/reusable-build.yml\n' + unitTests;
  writeFileSync(pipeline, original);
  writeFileSync(reusable, 'existing reusable workflow');
  scaffoldWorkflows('multi', {}, dir);
  assert.ok(existsSync(join(workflows, 'voldt-staging-merge.yml')));
  assert.equal(readFileSync(pipeline, 'utf8'), original);
  assert.equal(readFileSync(reusable, 'utf8'), 'existing reusable workflow');
  scaffoldWorkflows('multi', { includeBuild: true }, dir);
  const regenerated = readFileSync(pipeline, 'utf8');
  assert.equal(regenerated.split(unitTests).length, 2);
  writeFileSync(join(dir, 'climaybe.config.json'), '{}');
  scaffoldWorkflows('multi', {}, dir);
  assert.equal(existsSync(join(workflows, 'voldt-staging-merge.yml')), false);
  assert.equal(readFileSync(pipeline, 'utf8'), regenerated);
});
