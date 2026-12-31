# climaybe

Shopify CLI for **theme CI/CD** (GitHub Actions, branches, multi-store config) and light **app repo** setup. Same install works in theme or app repositories.

Built by [Electric Maybe](https://electricmaybe.com) — a Shopify-focused product and development studio.

**Commit linting and AI ruleset (optional in both flows):**

- **Conventional commit linting:** During `climaybe theme init` or `climaybe app init`, you can install [commitlint](https://commitlint.js.org/) and [Husky](https://typicode.github.io/husky) for [Conventional Commits](https://www.conventionalcommits.org/).
- **AI ruleset (rules + skills + subagents):** Opt in to Electric Maybe’s bundled rules, skills, and subagents (themes, JS, a11y, commits, changelog, Linear, **theme-translator** for locale sync, etc.). They install into a single `.config/ai/` source of truth and are bridged to the editors you pick (Cursor, Claude, Copilot, Windsurf, Cline, …). See [AI ruleset](#ai-ruleset).
- **Coding-agent harness (themes):** Opt in to `AGENTS.md`, `init.sh`, and session state files so Claude / Cursor / Grok Bot share one constitution. See [Coding-agent harness](#coding-agent-harness).

## Command layout (Shopify CLI–style)

- **`climaybe theme <command>`** — canonical commands for theme repos (workflows, stores, branches).
- **Same commands at the top level** — `climaybe init` is the same as `climaybe theme init` (backward compatible).
- **`climaybe app init`** — app repos only: writes `project_type: "app"` in `climaybe.config.json`, optional commitlint + AI ruleset. Does **not** install theme GitHub Actions or store/branch setup.
- **`climaybe setup-commitlint`** and **`climaybe add-cursor`** — always at the top level (stack-agnostic).

Theme-only commands refuse to run when `climaybe.config.json` → `project_type` is **`app`**.

## Install

```bash
cd your-shopify-theme-repo   # or app repo
npm install -D climaybe
```

Run commands with `npx climaybe` (or add scripts to your `package.json`).

When a newer `climaybe` is available, the CLI can prompt at startup to update. Press **Enter** to accept the update (`npm install -g climaybe@latest`) or type `n` to skip.

## Quick Start (theme)

```bash
cd your-shopify-theme-repo
npm install -D climaybe
npx climaybe init
# equivalent: npx climaybe theme init
```

The interactive setup will ask for your store URL(s) and configure everything automatically.

## Quick Start (app)

```bash
cd your-shopify-app-repo
npm install -D climaybe
npx climaybe app init
```

Installs optional commitlint/Husky and the [AI ruleset](#ai-ruleset) (rules, skills, agents). Use [Shopify CLI](https://shopify.dev/docs/api/shopify-cli) for app development and deployment.

## Commands

### `climaybe init` / `climaybe theme init`

Interactive setup that configures your repo for CI/CD. Each question shows a one-line
hint (and a docs link where it helps) so you know what you're choosing. Defaults are
shown in the prompt; press Enter to accept.

1. Prompts for your store URL (e.g., `acme-staging.myshopify.com`)
2. Extracts subdomain as alias, lets you override
3. Asks if you want to add more stores (two or more → multi-store mode)
4. Asks whether to enable **[preview + cleanup workflows](#preview-and-cleanup-workflows)** (default: yes)
5. Asks whether to enable **[build workflows](#build-and-lighthouse-workflows)** (default: yes)
6. If build is on, asks separately whether to run **[Lighthouse CI](#build-and-lighthouse-workflows)** on staging (default: yes)
7. Asks whether to enable **[Liquid performance profiling](#optional-liquid-performance-profiling-package)** (default: yes)
8. Asks whether to enable **[Linear issue status sync](#linear-issue-status-sync)** (default: yes), and if so the Linear team key (e.g. `ENG`)
9. Asks whether to install the **[theme dev kit](#theme-dev-kit)** (default: yes), and if so whether to add VS Code tasks
10. Asks whether to enable **commitlint + Husky** (enforce [conventional commits](https://www.conventionalcommits.org/) on `git commit`)
11. Asks whether to set up **[branch protection](#branch-protection)** (default: yes)
12. Asks whether to install the **[AI ruleset](#ai-ruleset)**, and if so which editors to bridge
13. Asks whether to scaffold the **[coding-agent harness](#coding-agent-harness)** (`AGENTS.md`, `init.sh`, state files)
14. Writes `climaybe.config.json`, scaffolds workflows, and creates branches/store directories
15. When Store QA is enabled, creates/updates the repo-level **[QA ruleset](#qa-ruleset-climaybe-qa-gate)** (`qa-auto` + `qa-manual`)
16. Optionally configures CI secrets (and can add a GitHub/GitLab remote if the folder has none). When Linear sync is enabled, `LINEAR_API_KEY` is in the skippable secret list.
17. On GitHub, asks for a self-hosted **Actions runner label** (`CLIMAYBE_RUNNER` repository variable, e.g. `em-railway`). Blank keeps GitHub-hosted `ubuntu-latest`. See [`climaybe update:runner`](#climaybe-updaterunner--climaybe-theme-updaterunner).

### `climaybe app init`

Interactive setup for a **Shopify app** repository: optional commitlint + Husky, optional [AI ruleset](#ai-ruleset), and `project_type: "app"` in `package.json` `config`. No theme workflows, stores, or staging/live branches.

### `climaybe add-store` / `climaybe theme add-store`

Add a new store to an existing setup.

```bash
npx climaybe add-store
```

- Prompts for new store URL + alias
- Creates `staging-<alias>` and `live-<alias>` branches
- Creates `stores/<alias>/` directory structure
- If store count goes from 1 to 2+, automatically migrates from single to multi-store mode

### `climaybe switch <alias>` / `climaybe theme switch`

Switch your local dev environment to a specific store (multi-store only).

```bash
npx climaybe switch acme-south
```

Copies `stores/<alias>/` JSON files to the repo root so you can preview that store locally, and sets `default_store` in `climaybe.config.json` so `climaybe serve` / `shopify theme dev` targets that store. If your current git branch is `staging-<alias>` or `live-<alias>`, `climaybe serve` still passes that branch’s store to Shopify for `--store` (even if `default_store` differs), matching CI preview behavior.

### `climaybe serve` / `climaybe theme serve`

Runs Tailwind/scripts/schema watchers and `shopify theme dev` (see the theme dev kit section for flags). In **multi-store** mode, the first step asks **which store to serve** (interactive terminal); the default choice is the store matching `default_store` (same as after `climaybe switch`). If you pick a **different** store, the CLI saves the current root `config/`, `templates/`, and `sections/` JSON files into `stores/<previous-alias>/` (same paths as `climaybe sync`), then copies the selected store’s JSONs to the root and updates `default_store`, so work in progress is not lost. In **CI** or when **stdin is not a TTY**, there is no prompt: it uses `default_store` unless you set **`CLIMAYBE_SERVE_STORE=<alias>`** to a configured alias.

### `climaybe sync [alias]` / `climaybe theme sync`

Sync root JSON files back to a store directory (multi-store only).

```bash
npx climaybe sync acme-south
```

If no alias is given, syncs to the default store.

### `climaybe ensure-branches` / `climaybe theme ensure-branches`

Create missing branches from your current branch (usually `main`). In single-store mode, this creates `staging` only. In multi-store mode, this creates `staging` plus per-store branches (`staging-<alias>`, `live-<alias>`). Use when the repo only has `main` (e.g. after a fresh clone) so the configured sync flow can run.

When a GitHub remote and authenticated `gh` CLI are available, this command also reconciles branch protection to match current mode:
- single-store: protect `main` (PR required)
- multi-store: protect `live-<alias>` (PR required; bypass users: `shopify[bot]`, `github-actions[bot]`, `actions-user`)

When `store_qa_workflows` is enabled, it also reconciles the **[QA ruleset](#qa-ruleset-climaybe-qa-gate)**.

```bash
npx climaybe ensure-branches
git push origin --all
```

### `climaybe ensure-qa-ruleset` / `climaybe theme ensure-qa-ruleset`

Create or update the idempotent repo-level GitHub ruleset **`climaybe QA gate`**, which requires status checks `qa-auto` and `qa-manual` on release targets:
- **single-store:** `main`
- **multi-store:** `live-*`

Does **not** modify other rulesets or classic branch protection. Uses the GitHub Rulesets REST API via authenticated `gh`. Needs repo **admin** (or rulesets write); otherwise exits with a clear message.

```bash
# Preview (no writes)
npx climaybe ensure-qa-ruleset --dry-run

# Apply on an existing theme repo (e.g. after enabling store_qa_workflows)
npx climaybe ensure-qa-ruleset
```

Also runs automatically from `init` / `reinit`, `update`, `add-store`, and `ensure-branches` when Store QA is enabled.

### `climaybe update` / `climaybe theme update`

Refresh all climaybe-managed project files from your installed CLI version:
- GitHub workflows
- root dev-kit files (`.theme-check.yml`, `.shopifyignore`, `.prettierrc`, `.lighthouserc.js`, `.gitignore`); a `.lighthouserc.js` you changed by hand is kept and reported
- `package.json` managed deps (`climaybe`, `tailwindcss`)
- optional `.vscode/tasks.json` (if enabled)
- optional commitlint + Husky files (if enabled)
- optional AI ruleset in `.config/ai/` + editor bridges (if enabled)
- optional coding-agent harness files (if `harness: true` — creates **missing** files only; never overwrites)
- when `store_qa_workflows` is enabled: the **[QA ruleset](#qa-ruleset-climaybe-qa-gate)**

```bash
npx climaybe update
```

`update-workflows` still works as a backward-compatible alias.

### `climaybe harness` / `climaybe theme harness`

Scaffold the [coding-agent harness](#coding-agent-harness) into an existing theme repo. Skips any file that already exists (lists them). Sets `harness: true` in `climaybe.config.json`.

```bash
npx climaybe harness
npx climaybe harness --dry-run
npx climaybe harness --yes
```

### `climaybe check` / `climaybe theme check`

Run `shopify theme check --fail-level error` (falls back to `npx @shopify/cli`) and compare against `docs/harness/theme-check-baseline.json`. Exits `1` when there are **new** errors not in the baseline, when a script in `assets/` does not parse, or when a check cannot run. Requires Node.js ≥ 22.12 (Shopify CLI floor).

The command also parses every `.js` file in `assets/`: as a classic script, else as a module. It fails when neither works. This always blocks: it is never written to the baseline and never compared with the base commit. `.liquid` files are skipped and counted. The scripts are only parsed, never run. See [Script syntax check](docs/CI_CD_REFERENCE.md#script-syntax-check).

```bash
npx climaybe check
npx climaybe check --write-baseline   # deterministic, sorted baseline JSON
npx climaybe check --base origin/staging   # compare with a commit instead of the baseline file
```

Known errors are matched by check, file and message, not by line, so an old error that moves stays known. Equal errors are counted: two where the baseline has one means one new error. Baseline files written by older versions keep working.

`--base <ref>` compares your files with the merge base of `<ref>` and `HEAD`, and needs no baseline file. It fails when Theme Check gives no usable result for either side. The same check runs on pull requests when you [switch it on](#theme-check-on-pull-requests-optional).

### `climaybe check-languages` / `climaybe theme check-languages`

Compare each language file in `locales/` with the default language, and look for lorem ipsum. Exits `1` for what is new since the merge base of `--base` and `HEAD`, and when the languages cannot be compared.

```bash
npx climaybe check-languages                         # base: origin/<base_branch>, usually origin/staging
npx climaybe check-languages --base origin/develop
```

It needs no Shopify CLI. What blocks and what is only listed: [Language check on pull requests](#language-check-on-pull-requests-optional).

### `climaybe update:linear-key` / `climaybe theme update:linear-key`

Set or rotate the GitHub secret `LINEAR_API_KEY` (or GitLab CI/CD variable), optionally the OpenBot app secrets `LINEAR_OPENBOT_CLIENT_ID` + `LINEAR_OPENBOT_CLIENT_SECRET`, and enable Linear issue status sync. Hyphen form `update-linear-key` works as an alias. This is a one-shot command: it does not re-run the rest of init.

```bash
npx climaybe update:linear-key
npx climaybe update:linear-key --team ENG
```

- Prompts (hidden) for a Linear personal API key; leave blank to skip uploading the secret
- Then prompts (hidden, optional) for `LINEAR_OPENBOT_CLIENT_ID` and `LINEAR_OPENBOT_CLIENT_SECRET`; leave blank to keep writing with the personal key
- Optionally updates `linear_team` in `climaybe.config.json` (or pass `--team`)
- Sets `linear_workflows: true` and scaffolds `.github/workflows/linear-status-sync.yml`
- Never prints or writes a key or secret to git/config

Get a key at [Linear → Settings → Account → Security & access → Personal API keys](https://linear.app/settings/account/security).

### `climaybe update:runner` / `climaybe theme update:runner`

Set, change or clear the GitHub Actions repository variable `CLIMAYBE_RUNNER` (hyphen alias `update-runner`). Generated workflows use `runs-on: ${{ vars.CLIMAYBE_RUNNER || 'ubuntu-latest' }}`, so this never edits workflow files and survives `climaybe update`.

```bash
npx climaybe update:runner              # prompt (shows current value; blank = GitHub-hosted)
npx climaybe update:runner em-railway   # use the self-hosted runner labelled em-railway
npx climaybe update:runner --clear      # back to ubuntu-latest
```

- Needs a GitHub `origin` remote and an authenticated `gh` CLI
- Store QA `qa-auto` (Playwright) and `autofix` always stay on `ubuntu-latest`
- The runner must be registered for the repo with that label. Details: [CI/CD reference → Actions runner](docs/CI_CD_REFERENCE.md#actions-runner-climaybe_runner)

### `climaybe setup-commitlint`

Set up **only** commitlint + Husky (conventional commits enforced on `git commit`). Use this if you skipped it at init or want to add it later.

```bash
npx climaybe setup-commitlint
```

### `climaybe add-cursor`

Install the Electric Maybe **AI ruleset** (rules, skills, and subagents — including **theme-translator** for `theme/locales/`) into `.config/ai/`, then bridge it to the editors you select. Use this if you skipped it at init or want to refresh from the version of climaybe you have installed. See [AI ruleset](#ai-ruleset) for the layout and editor bridges.

```bash
npx climaybe add-cursor
```

The previous command name `add-cursor-skill` still works as an alias. Re-running replaces the bundled rules, skills, and subagent files (and refreshes editor bridges) with the copies shipped by your installed climaybe version (same idea as `update`).

## Configuration

The CLI writes config into `climaybe.config.json`:

```json
{
  "port": 9295,
  "default_store": "acme-staging.myshopify.com",
  "preview_workflows": true,
  "build_workflows": true,
  "profile_workflows": true,
  "linear_workflows": true,
  "linear_team": "ENG",
  "linear_statuses": {
    "staging": "Staged @staging",
    "store": "Staged @staging-<alias>",
    "live": "Done"
  },
  "lighthouse_workflows": true,
  "store_qa_workflows": false,
  "commitlint": true,
  "cursor_skills": true,
  "ai_editors": ["cursor", "claude"],
  "harness": true,
  "base_branch": "staging",
  "stores": {
    "acme-staging": "acme-staging.myshopify.com",
    "acme-south": "acme-south.myshopify.com"
  }
}
```

`linear_team` is the Linear team key (from IDs like `ENG-77`). `linear_statuses.store` is a **literal** Linear workflow state name (angle brackets included), not interpolated with a store alias. Do **not** put `LINEAR_API_KEY` in this file.

`theme_check_workflow: true` adds Theme Check on pull requests (off by default). `language_check_workflow: true` adds the [language check](#language-check-on-pull-requests-optional) on pull requests (off by default); `languages_not_maintained` (for example `["fr", "pt-BR"]`) lists languages whose gaps never block. `lighthouse_workflows` gates the `lighthouse.yml` workflow, which runs only on non-draft pull requests from `staging` into `main` (with the right secrets). `store_qa_workflows: true` opts into change-aware Playwright store QA on non-draft PRs into `main` (single-store) or `live-*` (multi-store); see [Store QA](#store-qa-optional). `nightly_hotfix: true` opts into the scheduled Nightly Hotfix Tag workflow (off by default). `staging_theme_sync_check: true` opts into `staging-theme-sync-check.yml`, which compares the theme that follows `staging` through Shopify's GitHub integration (repository variable `STAGING_THEME_ID`) with the branch, with an opt-in repair (see [WORKFLOW_UPDATES.md](WORKFLOW_UPDATES.md)). `ai_editors` records which editors are bridged to `.config/ai/`. `harness` opts into the coding-agent harness (and lets `update` create only missing harness files). Optional `base_branch` defaults to `staging`. Optional `dev_store` overrides which domain AGENTS.md labels as the default/dev store (falls back to `default_store`). Older configs without these keys keep working: Lighthouse defaults to on when build workflows exist.

Optional `preview_stores` selects which aliases get PR previews. For example, `"preview_stores": ["store-a"]` selects one configured store. Both PR Update and `/redeploy` read the list from the PR base commit. An empty list or unknown alias stops the run before upload. Omit the list to use the usual branch rules. Closing the PR checks every configured store.

Optional `preview_links` sets, per store alias, the domains and sample pages for the ["Look here" links](#look-here-links-changed-pages) in the PR preview comment. The first domain is the default for that store (without `domains`, the store host is used); `samples` maps a template key (`product`, `page.quick-order`, …) to a real storefront path:

```json
"preview_links": {
  "store-a": {
    "domains": ["example.com", "example.no"],
    "samples": { "page.quick-order": "/pages/contact", "product": "/products/sample" }
  }
}
```

Workflows read this config at runtime — no hardcoded values in YAML files.

## Branch Strategy

### Single-store

```
staging → main
```

- `staging` — development branch
- `main` — production branch
- branch protection: `main` requires PR (no direct pushes)

### Multi-store

```
staging → main → staging-<store> → live-<store>
```

- `staging` — development branch
- `main` — shared codebase (not live)
- `staging-<store>` — per-store staging with store-specific JSON data
- `live-<store>` — per-store production
- branch protection: each `live-<store>` requires PR; bypass users: `shopify[bot]`, `github-actions[bot]`, `actions-user`

Direct pushes to `staging-<store>` or `live-<store>` are automatically synced back to `main` (no PR; multistore-hotfix-to-main merges the branch into main).

### Branch protection

`init` (with the prompt accepted, default **yes**), `add-store`, and `ensure-branches` reconcile GitHub branch protection to match your mode:

- **single-store:** protect `main` — pull requests required, no direct pushes.
- **multi-store:** protect each `live-<alias>` — PRs required, with bypass for the automation users `shopify[bot]`, `github-actions[bot]`, and `actions-user`; `main` is left unprotected so the sync workflows can push to it.
- switching single → multi removes the old `main` protection and applies `live-<alias>` protection instead.

It is **best-effort**: it only runs when `origin` is GitHub and the `gh` CLI is installed and authenticated. Otherwise it skips cleanly and prints why — it never fails the command.

### QA ruleset (`climaybe QA gate`)

Separate from classic branch protection. When Store QA is enabled, climaybe manages **one** repository ruleset named **`climaybe QA gate`** via the Rulesets API:

| Mode | Branch pattern | Required checks |
|------|----------------|-----------------|
| single-store | `refs/heads/main` | `qa-auto`, `qa-manual` |
| multi-store | `refs/heads/live-*` | `qa-auto`, `qa-manual` |

Idempotent: create if missing, update if drift, no-op if already correct. Never edits other rulesets. Repository admins always bypass (`RepositoryRole` id 5). `do_not_enforce_on_create` is on so new `live-*` branches can be created before checks exist. Auto-runs from `init` / `update` / `add-store` / `ensure-branches` when `store_qa_workflows: true`; or run `climaybe ensure-qa-ruleset` (with `--dry-run` to preview) on existing repos.

## Workflows

### Shared (both modes)

| Workflow | Purpose |
|----------|---------|
| `ai-changelog.yml` | Reusable workflow. Sends commits to Gemini API, returns classified changelog. |
| `version-bump.yml` | Reusable workflow. Bumps version in `settings_schema.json`, creates git tag. First parses the scripts in `assets/`; when one does not parse, there is no version commit and no tag ([script syntax check](docs/CI_CD_REFERENCE.md#script-syntax-check)). |

### Single-store

| Workflow | Trigger | What it does |
|----------|---------|-------------|
| `release-pr-check.yml` | PR from `staging` to `main` | Finds latest tag on main, AI changelog to PR head, creates pre-release patch tag (e.g. v3.1.13) to lock state; posts changelog comment. Before the tag it parses the scripts in `assets/` of the merge result; when one does not parse, there is no tag and no changelog comment ([script syntax check](docs/CI_CD_REFERENCE.md#script-syntax-check)) |
| `post-merge-tag.yml` | Push to `main` (merged PR) | Staging→main only: minor bump from latest tag (e.g. v3.1.13 → v3.2.0). No version in PR title |
| `nightly-hotfix.yml` | Weekly cron, Mondays 02:00 US Eastern (opt-in `nightly_hotfix`) | API-only `gate` job exits in seconds when nothing relevant landed since the latest tag; otherwise collects commits since latest tag (incl. hotfix backports), ignores no-op/empty-tree commits, generates AI changelog, patch bump and tag |
| `staging-theme-sync-check.yml` | Build Pipeline completed on `staging` + `workflow_dispatch` (opt-in `staging_theme_sync_check`) | Compares the theme `STAGING_THEME_ID` with the branch and fails with the file list when they differ, or when nothing could be compared. Opt-in repair (input `repair` or `STAGING_THEME_SYNC_REPAIR=true`) pushes only those files, only to that theme while it is unpublished |
| `theme-check-pr.yml` | Pull request opened / synchronize / reopened, when theme files changed (opt-in `theme_check_workflow`) | Fails when the PR adds a Theme Check error that the base commit does not have, and when a script in `assets/` does not parse. See [Theme Check on pull requests](#theme-check-on-pull-requests-optional) |
| `language-check-pr.yml` | Pull request opened / synchronize / reopened, when `locales/`, `templates/`, `sections/`, `blocks/`, `stores/` or `climaybe.config.json` changed (opt-in `language_check_workflow`) | Fails when the PR adds a gap in a shop language, or lorem ipsum. See [Language check on pull requests](#language-check-on-pull-requests-optional) |

### Multi-store (additional)

| Workflow | Trigger | What it does |
|----------|---------|-------------|
| `main-to-staging-stores.yml` (main-to-staging-&lt;store&gt;) | Push to `main` | Merges main into each `staging-<alias>`; root JSONs ignored. Skips no-op sync when branch tree already matches main. For hotfix-backport: if source is `staging-<alias>`, that same staging branch is skipped; if source is `live-<alias>`, `staging-<alias>` is also synced. Skips only on pure store-sync. After the merge it parses the scripts in `assets/`; when one does not parse, that store branch is not pushed ([script syntax check](docs/CI_CD_REFERENCE.md#script-syntax-check)). |
| `stores-to-root.yml` | Push to `staging-*` | From main merge: stores→root. From elsewhere (e.g. Shopify): root→stores |
| `pr-to-live.yml` | After stores-to-root | Opens PR from `staging-<alias>` to `live-<alias>` |
| `root-to-stores.yml` | Push to `live-*` | From main merge: stores→root. From elsewhere: root→stores (same as stores-to-root on staging-*) |
| `multistore-hotfix-to-main.yml` | Push to `staging-*` or `live-*` (and after root-to-stores) | Merges store branch into main (no PR). Skips when push is a merge from main (avoids loop) and skips no-op backports when source and main trees are identical |

### Preview and cleanup workflows

Optional package, enabled via the `climaybe init` prompt (`Enable preview + cleanup workflows?`; default: yes). These publish a per-PR preview theme, post storefront and editor links, and clean the theme up when the PR closes.

| Workflow | Trigger | What it does |
|----------|---------|-------------|
| `pr-update.yml` | Same-repository PR opened, updated or reopened on main, staging, develop, staging-* or live-* | Builds drafts too. Updates one unpublished theme per selected store and one managed PR comment. Adding or removing `skip-preview` rechecks the opt-out. Marking ready alone does not upload again. |
| `pr-preview-redeploy.yml` | PR comment `/redeploy` | Builds and re-pushes the PR's unpublished preview theme(s) (same build and publish path as `pr-update`). Open PRs of the same repository; one at a time per PR. With several stores, each needs its own `SHOPIFY_STORE_URL_<ALIAS>`. A failure shows in the preview comment. |
| `pr-close.yml` | PR closed (same branch set) | Deletes this PR’s preview themes across all configured stores; PR comment shows **total** deleted count across stores. |
| `cleanup-orphan-preview-themes.yml` | PR closed (same branch set) + weekly (Mon 06:00 UTC) + `workflow_dispatch` | Per store: deletes themes ending with `-PR<n>` when PR `#n` is **not** open (merged/closed without cleanup). Uses `gh pr list` (limit 1000 open PRs). |
| `reusable-prepare-pr-preview.yml` | workflow_call | Resolves the stores from the base branch config, copies the theme files (store JSON, highlight) and uploads them for the publish jobs. With the build package, a second job builds `assets/*.js`, `assets/style.css` and `assets/critical.css` from the PR head. No store secret. |
| `reusable-publish-pr-preview-store.yml` | workflow_call | Pushes the prepared copy and uploads the comment fragment for **one** store (matrix in `pr-update` and `/redeploy`). |
| `reusable-share-theme.yml` | workflow_call | Shares Shopify draft theme and returns `theme_id` (still available if you call it elsewhere) |
| `reusable-rename-theme.yml` | workflow_call | Renames shared theme to include `PR<number>` (still available for custom flows) |
| `reusable-comment-on-pr.yml` | workflow_call | Upserts one bot preview comment; aggregates `preview-fragment-*` artifacts when `use_preview_fragments` is true and removes older bot preview comments |
| `reusable-cleanup-themes.yml` | workflow_call | `cleanup_mode: by_pr` deletes names ending with `-PR{padded}`; `orphan_pr` deletes `-PR<n>` when PR `n` is not open. Optional `result_artifact_prefix` for matrix fan-in on `pr-close` |
| `reusable-extract-pr-number.yml` | workflow_call | Extracts padded/unpadded PR number outputs for naming and API-safe usage |

#### How a preview is made

For each eligible commit, the workflow prepares a clean theme copy, builds compiled assets when needed and updates `climaybe-pr-<n>[-<alias>]` in place. The upload waits for a successful build. PR code runs without store credentials. Only the job for that store receives its keys.

The managed PR comment contains one stable link labeled `<alias> preview` per store. Linear reads those links directly. The preview workflows need no Linear key. Editor and changed-page links use distinct labels. A signed-out check reports whether the page shows the exact theme and commit, asks for a password, or could not be verified.

If a build or upload fails, the comment keeps each previous link, identifies the last complete commit and failed commit, and links to the run. A partial upload can leave the theme incomplete. When a store has no free slot, the workflow reports it and leaves other themes alone. Use `/redeploy` on an open PR to retry, including drafts.

**Existing repositories** should regenerate the workflows and helper together with `npx climaybe@latest update-workflows` after release. Review the [one-time migration steps](docs/CI_CD_REFERENCE.md#pr-preview-jobs) before adopting them.

#### "Look here" links (changed pages)

Above the general preview links, the preview comment shows up to 3 links per store that open the exact page the PR changed:

> **Look here (store-a)**
>
> - **Quick order page** — The heading is now translated. Only with a B2B login.

The managed helper `.github/climaybe/look-here.mjs` (plain Node, no dependencies; installed, updated and removed with the preview workflows) finds the pages in the prepare job, **without any store secret**. The helper and `preview_links` are read from the base branch of the PR, so a change to them works after it is merged:

1. **A `look-here` block in the PR description** (read at run time, so `/redeploy` takes a later edit). One line per place: store alias (optional `@domain` from `preview_links`), path, what to look at, what is needed to see it (may be empty):

   ````
   ```look-here
   store-a | /pages/contact?view=quick-order | The heading is now translated | Only with a B2B login
   store-a@example.com | /products/sample | New stock line under the price |
   ```
   ````

2. **Fallback: the changed files.** `templates/<type>[.<suffix>].json|liquid` (also `stores/<alias>/templates/…` for that store only), and sections, snippets and theme blocks through the templates that use them. A section in a section group (header, footer) or in the layout gives the home page ("header/footer, on every page"). Deleted files, locales, config and assets give no link.

Sample pages per page type, in this order: `preview_links.<alias>.samples` in `climaybe.config.json`, then `qa/config.yml` (`products.sample`, `collections.sample`, `pages.sample`, per store under `stores:`), then safe defaults (`/`, `/cart`, `/search?q=a`, `/collections/all`). Without a known sample, a product or page gets no link (handles are never guessed). Paths from the PR text are checked on the address the browser opens (no host, no `.` or `..` segments, no `/admin`, `/checkout`, `/customer_authentication` or anything below `/cart/`, no discount link with a redirect, …), texts become plain text, refused lines are skipped with a note in the job log. If the helper fails or finds nothing, the comment is the same as before.

**Highlight on the preview page.** A "Look here" link ends in `#climaybe-look`. On that page the preview scrolls to the first changed section (below a fixed header), outlines each changed section with a small "Changed" label and shows a highlight on/off button at the bottom. A changed section that is not on the page gives a note ("The changed part is not visible here. It may need a login, or it is empty.") plus the "what is needed" text. The general preview links do not have `#climaybe-look`, so they show a clean page. The script is added only to the temporary copy that is pushed to the preview theme (a snippet plus one render line before `</body>`, guarded by `theme.role != 'main'` and `request.design_mode`); it is never in your repository, so there is nothing to remove on merge.

### Optional Liquid performance profiling package

Enabled via `climaybe init` prompt (`Enable Liquid performance profiling workflows?`; default: yes).

Runs on every push to `main` (skipping store-sync and hotfix-backport commits). Creates a shared preview theme, measures TTFB for four core templates (index, collection, product, cart) over 4 iterations each, discards the first (warm-up) run, and reports the average of the last 3 in the GitHub Actions job summary.

Requires `SHOPIFY_STORE_URL` and Shopify auth (`SHOP_CLIENT_ID`+`SHOP_CLIENT_SECRET` preferred, or legacy theme/Admin token). When secrets are missing, the workflow skips gracefully.

| Workflow | Trigger | What it does |
|----------|---------|-------------|
| `liquid-performance.yml` | Push to `main` | Gate check for secrets, then calls reusable profiler |
| `reusable-liquid-profile.yml` | workflow_call | Shares theme, measures TTFB per template × 4 iterations, reports avg of last 3, cleans up theme |

### Linear issue status sync

Optional. Enabled via `climaybe init` (`Enable Linear issue status sync?`; default: **yes**) or later with `climaybe update:linear-key`.

Linear’s native git automations do not fire on climaybe’s second hop: `main-to-staging-stores` pushes directly to `staging-<alias>`, and live deploys are generic “Deploy to {alias}” PRs that do not re-mention Linear IDs. This Action scans commits on `staging`, `main`, `staging-*`, and `live-*` for IDs like `ENG-77` and moves those issues:

| Branch | Linear status (defaults) |
|--------|--------------------------|
| `staging` (exact) | `Staged @staging` |
| `staging-<alias>` **or** `main` in multi-store | `Staged @staging-<alias>` (literal name) |
| `live-<alias>` | `Done` |
| `main` in single-store | `Done` (main is production) |

Status names are overridable via `linear_statuses` in `climaybe.config.json`. Issues are never moved backward (for example `Done` will not return to a Staged state). Loop commits (`[skip-store-sync]`, `[stores-to-root]`, `[root-to-stores]`, `[hotfix-backport]`, `chore(release)`) are skipped. If no Linear credentials are set, the job succeeds as a no-op. Linear problems never fail the GitHub job: a failed app token, a refused viewer check or an unreachable issue shows as one `::warning::`, and the other issues still move.

**Who writes to Linear.** When both secrets `LINEAR_OPENBOT_CLIENT_ID` and `LINEAR_OPENBOT_CLIENT_SECRET` are set, the job writes as the OpenBot app: it mints one OAuth `client_credentials` token per run (scope `read,write`), masks it in the log and sends it as `Bearer`. If the token cannot be minted, or its viewer is a person's account, nothing is written and the job does **not** fall back to `LINEAR_API_KEY`. If only one of the two is set, or neither, the personal `LINEAR_API_KEY` is used exactly as before. The app can only reach Linear teams it has access to; other issues answer "Entity not found" and are reported as a warning.

Configure Linear team workflow **regexes** in the Linear UI as usual; this Action only covers the store-alias hops Linear cannot see.

| Workflow | Trigger | What it does |
|----------|---------|-------------|
| `linear-status-sync.yml` | Push to `staging`, `main`, `staging-*`, `live-*` | Gate on `LINEAR_OPENBOT_CLIENT_ID` + `LINEAR_OPENBOT_CLIENT_SECRET` or `LINEAR_API_KEY`, scan `git log` (+ associated PR titles) for Linear IDs, `issueUpdate` to the mapped workflow state |

Requires secret `LINEAR_API_KEY` (Linear personal API key), or both `LINEAR_OPENBOT_CLIENT_ID` and `LINEAR_OPENBOT_CLIENT_SECRET` (OpenBot app). Do not store any of them in `climaybe.config.json`.

### Store QA (optional)

Opt-in change-aware Playwright store QA. Enabled via `climaybe init` (`Enable store QA workflows?`; default **no**) or by setting `"store_qa_workflows": true` then `npx climaybe update`. Requires preview workflows and a theme-repo `qa/` folder (contract: [`src/qa/README.md`](src/qa/README.md)).

| Workflow | Trigger | What it does |
|----------|---------|-------------|
| `store-qa.yml` | `workflow_run` after **PR Update** succeeds | Resolves the non-draft PR, pins preview URL to the **full** head SHA (fail closed), selects at-risk tests, always runs the purchase funnel, posts/updates `qa-auto` + manual checklist (preserving ticks), uploads artifacts. Optional one-shot Cursor auto-fix via `CURSOR_API_KEY` (**once per PR**). |
| `store-qa-manual.yml` | Edit of bot-managed checklist comment | Forge-safe re-eval (bot author + head-SHA marker); `qa-manual` stays pending until all boxes are ticked |

**Theme contract:** `qa/config.yml` (stores, sample products/variants/collections, viewports, flags), optional `qa/manual.yml`, optional `qa/specs/`. Shared core (selection rules, funnel journey, universal checks, shared manual list) ships inside climaybe.

**Secrets:** `CURSOR_API_KEY` (optional) — Cursor Cloud Agents API key for one auto-fix round **per PR**; step no-ops when unset. Never auto-merges.

**Multi-store `live-*` pilot:** set `store_qa_workflows: true`, keep `preview_workflows: true`, add `qa/config.yml` with `base_branches: [live-*]`, install `@playwright/test`, run `npx climaybe update` (also applies the [QA ruleset](#qa-ruleset-climaybe-qa-gate)). On existing repos: `npx climaybe ensure-qa-ruleset --dry-run` then `npx climaybe ensure-qa-ruleset`.

### Build and Lighthouse workflows

Optional package. `climaybe init` asks two separate questions: **build workflows** (bundle `_scripts` JS + compile Tailwind in CI; default: yes) and, if build is on, **Lighthouse CI** (performance + a11y budget on the `staging` branch; default: yes, stored as `lighthouse_workflows`). Lighthouse runs inside the build pipeline, so it requires build workflows.

When enabled, builds are **resilient**:
- If `_scripts/*.js` or CSS entrypoints (`_styles/main.css`, `_styles/critical.css`) are missing, the build workflow **skips** those steps and continues.
- `init` may offer to create entrypoints; **default answer is No**.
- Script bundling preserves comments/spacing and emits bundles only for root entry files (files imported by other top-level `_scripts/*.js` are inlined, not emitted separately).
- Script bundles are written to `assets/*.js` (readable by default; use `climaybe build-scripts --minify` if you want minified output).
- `assets/*.js`, `assets/style.css`, `assets/critical.css` (when used), and the injected `{% schema %}` blocks are **generated outputs** — edit the source in `_scripts/`, `_styles/`, and `_schemas/` instead, since the watcher/build regenerate (and overwrite) the outputs on save and in CI.
- **Orphan cleanup:** when `_scripts/` is in use, a full build (`climaybe build`, `climaybe build-scripts`, and the `serve` watcher) deletes any `assets/*.js` that no longer has a matching `_scripts/` source. Add new JS via a top-level `_scripts/<name>.js` entry, not by hand-editing `assets/`. Liquid-processed `*.js.liquid` assets and non-JS files are left untouched; targeted single-entry builds (`build-scripts <entry>`) skip pruning.
- Live minified `assets/*` changes are intentionally excluded from hotfix backports to `main` (no branch-specific `.gitignore` split required).

Build workflows install deps with `npm ci` and run `npx --no-install climaybe build-scripts` plus `npx --no-install climaybe build`, so CI uses lockfile-pinned versions (no `@latest` drift).

| Workflow | Trigger | What it does |
|----------|---------|-------------|
| `build-pipeline.yml` | Push to any branch (ignores docs-only/tooling-only paths; see CI/CD reference) | Runs reusable build; skips entirely on **`live-*`** when the pusher is a GitHub **`[bot]`** user; Lighthouse only on branch **`staging`**, when a build ran, and secrets allow |
| `reusable-build.yml` | workflow_call | Path-filtered `build-scripts` / Tailwind (`climaybe build`). Commits changed compiled assets on `main`, `staging`, `develop`, `staging-*` and `live-*` only; on any other branch it is a build check. On those branches, and on PRs into `main`, every step that has source files runs, whatever changed. PR previews build these files themselves |
| `main-pr-build.yml` | Pull request into `main` opened, updated, reopened or moved to `main` | Commits the compiled assets on the PR branch, so a protected `main` gets them with the merge. Not for PRs from forks. See [Compiled files on a protected `main`](#compiled-files-on-a-protected-main) |
| `create-release.yml` | Push tag `v*`, or **workflow_run** after Post-Merge Tag / Nightly Hotfix Tag succeed on `main` | Builds the release archive from the tag (the one that run made or completed) and creates GitHub Release notes from commits since the previous tag. It filters repetitive automation subjects (main→staging syncs, store/root sync chores, bot merge noise) before generating notes. If remaining subjects are low-signal and `GEMINI_API_KEY` exists, it uses Gemini to generate cleaner merchant-facing notes. Also covers tags created by workflows with `GITHUB_TOKEN`, which may not trigger tag-push workflows. An API-only `gate` job skips everything when the tag already has a release. Before the archive it parses the scripts in `assets/` of the tag; when one does not parse, there is no archive and no release ([script syntax check](docs/CI_CD_REFERENCE.md#script-syntax-check)). |
| `style-values.yml` | Pull request opened / synchronize / reopened, when `*.liquid`, `_scripts/**` or `_styles/**` changed | Fails when the PR adds a new arbitrary Tailwind value (`gap-y-[8px]`) without `arbitrary-ok: <reason>`, and names the matching class: the theme's own token first, then the default Tailwind class. Read-only, no secrets, no PR comment; result in the job log and summary. See [Style values check](#style-values-check) |

#### Compiled files on a protected `main`

In single-store mode `main` needs a pull request, so GitHub can refuse the push that the build makes after a merge. The pull request therefore carries the compiled files itself:

- `main-pr-build.yml` (check **Main PR Build**) builds every PR into `main` and commits `assets/*.js`, `assets/style.css` and `assets/critical.css` on its branch when they changed. Merge when this check is green, and pull before you push to that branch again.
- PRs into other branches get no compiled files.
- When `main` moved on, update the PR branch before the merge. The files are built from the PR branch only.
- The commit is made with the workflow token, so GitHub starts no new PR checks for it. If a check is required on the newest commit (for example `qa-auto` of Store QA) and is missing there, push one more commit to the PR; an empty one is enough.

**If the build on `main` stops with "Compiled files not pushed to main"**, `main` still has the old CSS and JS. This happens for example after a merge before the check was done, or after a PR from a fork. Keep the protection as it is and bring the files in with a pull request:

```bash
git fetch origin
git switch -c rebuild-compiled-files origin/main
git commit --allow-empty -m "chore: rebuild compiled files"
git push -u origin rebuild-compiled-files
```

Open a pull request from this branch into `main`, wait until **Main PR Build** is green, and merge it.

#### Theme Check on pull requests (optional)

Independent of the build package. Switch it on:

1. Set `"theme_check_workflow": true` in `climaybe.config.json`.
2. Run `npm install climaybe@latest` and `npx climaybe update-workflows`, and commit the result with `package-lock.json`. The workflow uses the climaybe version from the lockfile and stops with a message when it is too old.

The job summary lists only the new errors, with file, line and message. The job has no secrets, no store access and writes no PR comment. It is not a required check.

- **A script in `assets/` that does not parse always blocks**, also when the base commit already has it ([script syntax check](docs/CI_CD_REFERENCE.md#script-syntax-check)).
- **Of Theme Check, only errors block.** It also has warnings; they are not listed. An unknown object (`UndefinedObject`) is a warning in Theme Check's recommended config. To let it block, set it in `.theme-check.yml`:

  ```yaml
  UndefinedObject:
    enabled: true
    severity: 0 # error
  ```

- **Not caught by Theme Check:** a wrong property on a known value (for example `value.url` where the value has no `url`), and links to routes that do not exist.

#### Language check on pull requests (optional)

Independent of the build package. Switch it on:

1. Set `"language_check_workflow": true` in `climaybe.config.json`.
2. List the languages the theme has but does not maintain, if any: `"languages_not_maintained": ["fr", "pt-BR"]`. An entry covers the shop file and the schema file of that language (`fr.json` and `fr.schema.json`).
3. Run `npm install climaybe@latest` and `npx climaybe update-workflows`, and commit the result with `package-lock.json`. The workflow uses the climaybe version from the lockfile and stops with a message when it is too old.

Each file in `locales/` is compared with the default language; the `*.schema.json` files are a group of their own.

| Blocks, when the PR adds it | Listed, does not block |
|---|---|
| A key of the default language that another language does not have | The same gaps when the base commit already has them |
| A translation without a `{{ variable }}` or a link that the default text has | Every gap in a language from `languages_not_maintained` |
| Lorem ipsum in `templates/`, `sections/` and `blocks/` (with their schema), the same folders below `stores/<alias>/`, or a language file | Keys that only another language has |
| A language file that cannot be read (empty or not valid JSON) | A language file that the base commit could not read either; the other files are compared as usual |

- **The default language file must always be readable**, and each group needs exactly one. Otherwise the check fails, also when the problem is old, because nothing in that group can be compared.
- **A new default text needs its translations in the same PR**, and a new language file must be complete, unless the language is in `languages_not_maintained`. Sample text blocks in every language file.
- **Plural forms:** languages need different forms, so only `other` is required. `zero`, `one` and `two` may leave out `{{ count }}` ("One item").
- **Comments** at the top of a language file and trailing commas are fine.
- The job summary names file and key (for Liquid the line), never the text. No secrets, no store access, no PR comment. Not a required check.
- **Not checked:** empty translations, sample text in `snippets/` and `layout/`, the quality of a translation, and English text written directly in Liquid.

#### Style values check

Theme code uses style values in this order: the theme's own token class from `_styles/` → the default Tailwind class → an arbitrary value only when neither exists, with a reason (rule: `tailwindcss-rules.mdc` §2). The managed helper `.github/climaybe/style-values.mjs` (plain Node, no dependencies; installed, updated and removed with the build workflows) checks it in CI and locally:

```bash
node .github/climaybe/style-values.mjs --base origin/staging
```

- **What counts:** added lines between the merge base and the PR head in `*.liquid`, `_scripts/**/*.js` and `_styles/**/*.css` (`@apply` only); never `assets/`. It fails only when the PR raises the count of a value in a file, so existing, moved or re-indented values pass. Variants and signs count (`lg:gap-y-[8px]`, `-ml-[1.375rem]`, `!w-[4rem]`).
- **Allowed without a reason:** `env()` / `calc()` in the value; selector variants `data-[…]`, `has-[…]`, `aria-[…]`, `group-*`, `peer-*`, `supports-[…]`, `[&…]:` (the value behind them is still checked).
- **Allowed with a reason:** `arbitrary-ok: <reason>` in a Liquid, HTML, JS or CSS comment on the same line or the line directly above. An empty reason fails.
- **Suggestions:** the theme's own `@utility` / plain classes and `@theme` values (with `var()` and `--spacing()` resolved), then Tailwind's `canonicalizeCandidates` from the theme's installed `tailwindcss` (rem 16). Only whole or half steps; `h-38.25` gets "check the design first". A px value matched to a rem class says "same at 16 px root size, check the look". Without Tailwind the values are still listed and the check still fails. Theme `@plugin` / `@config` modules are never run.
- Not a required check; climaybe does not change repository settings for it.

### Theme dev kit

Optional local-development bundle, enabled during `climaybe init` (default: yes). It installs the config files that make local theme work and CI consistent:

| File | What it's for |
|------|---------------|
| `.theme-check.yml` | Theme Check defaults (`theme-check:recommended`); ignores `node_modules/` and generated `_styles/` output |
| `.shopifyignore` | Keeps dev-only files out of theme uploads (`_scripts`, `_styles`, `stores`, editor/AI config, `init.sh`, `feature_list.json`, docs, package files, …) |
| `.prettierrc` | Prettier with the Shopify Liquid plugin |
| `.lighthouserc.js` | Lighthouse config for **local** runs (`lhci autorun`): starts `shopify theme dev` on `port` from `climaybe.config.json` and warns below the score thresholds. CI does not use it: `lighthouse.yml` removes it in the runner so the Lighthouse action's own config is loaded. A copy you changed by hand is never replaced |
| `.vscode/tasks.json` *(optional)* | One background task that runs `climaybe serve` (added only if you opt in) |
| `.gitignore` | A managed block is merged in (editor dirs, `node_modules`, generated `assets/index.js` + `assets/style.css` + `assets/critical.css`, `.shopify`, `.vercel`) |
| `package.json` | Ensures the `climaybe` dependency and `tailwindcss` devDependency exist; fills default name/description/author if missing |
| `climaybe.config.json` | The local source-of-truth config (`port`, `default_store`, `dev_kit`, `vscode_tasks`, `project_type`) |

Existing files are reported before they're replaced. Install or refresh later with `climaybe add-dev-kit` (or `climaybe theme add-dev-kit`).

Local serve commands keep Theme Check disabled by default for faster startup. Enable it explicitly with
`climaybe serve --theme-check` or `climaybe serve:assets --theme-check`.

You can create optional build entrypoints later with `climaybe create-entrypoints`. The scaffolded `_scripts/main.js` and `_styles/main.css` include a commented sample import showing how to pull in other files (`import './foo.js';` and `@import "./foo.css";`).

### AI ruleset

Optional. Electric Maybe ships a bundle of editor rules, skills, and subagents (themes, JS, a11y, commits, changelog, Linear task creation, **theme-translator** for locale sync, …). To avoid duplicating prompt content per editor, it installs into **one** source of truth and bridges every editor to it:

```
your-repo/
├── .config/
│   └── ai/                <-- the only real files (rules/, skills/, agents/, rules.md)
├── .cursor               --> bridge to .config/ai            (Cursor)
├── .windsurf             --> bridge to .config/ai            (Windsurf)
├── .clinerules           --> bridge to .config/ai            (Cline / Roo Code)
├── AGENTS.md             --> bridge to .config/ai/rules.md   (or real constitution when harness is on)
├── CLAUDE.md             --> bridge to .config/ai/rules.md   (or AGENTS.md when harness is on)
└── .github/
    └── copilot-instructions.md --> bridge to .config/ai/rules.md  (Copilot / VS Code)
```

- `climaybe init` (and `add-cursor` / `app init`) asks **which editors** to bridge. Only the bridges you pick are created.
- Bridges are **symlinks** where the OS allows (relative symlinks on macOS/Linux, directory junctions on Windows), so there is zero duplication — edit a rule once under `.config/ai/` and every editor sees it. If a platform blocks symlinks, climaybe falls back to copying the file so the bridge still works.
- **Regular files are never overwritten.** If `AGENTS.md` / `CLAUDE.md` already exist as real files (for example from the coding-agent harness), bridges skip them and warn.
- When `harness: true`, Claude/AGENTS bridges target `AGENTS.md` instead of `.config/ai/rules.md`.
- The chosen editors are recorded as `ai_editors` in `climaybe.config.json`. `.config/ai/` and the bridges are kept out of theme uploads via `.shopifyignore`.

Install or refresh anytime with `climaybe add-cursor` (alias `add-cursor-skill`).

### Coding-agent harness

Optional (theme repos). Scaffolds a shared constitution and verification gate so Claude, Cursor, and Grok Bot boot from the same files. Shape follows [walkinglabs/learn-harness-engineering](https://github.com/walkinglabs/learn-harness-engineering) (`skills/harness-creator/templates`, commit `38ddcd2`) adapted for Climaybe themes.

| File | Role |
|------|------|
| `AGENTS.md` | Canonical constitution (boot order, WIP=1, branch rules, theme conventions) |
| `CLAUDE.md` | Pointer to `AGENTS.md` |
| `.config/ai/rules/agent-harness.mdc` | Always-on Cursor rule pointing at `AGENTS.md` |
| `init.sh` | Quiet verification gate (≈10–15 lines): Node ≥ 22.12, lockfile-aware install skip, `climaybe check --quiet`, unit tests. Flags: `--skip-install`, `--verbose` |
| `feature_list.json` | Feature state (+ snapshot metadata) |
| `progress.md` / `session-handoff.md` | Session continuity |
| `docs/harness/DIGEST.md` | Course digest + theme TODO |
| `docs/harness/theme-check-baseline.json` | Written by `climaybe check --write-baseline` |

Re-runs **never overwrite** existing harness files (they are reported as skipped). Opt in at `climaybe init`, or later with `climaybe harness`. With `harness: true`, `climaybe update` only creates missing harness files.

### Section schema builder

Build Shopify section schemas dynamically from JavaScript or JSON files using `climaybe build-schemas`. Works directly in `sections/` — no separate source folder, no sync issues with the theme editor.

**How it works:** Add an inline-comment marker at the end of any `sections/*.liquid` or `blocks/*.liquid` file. Shopify treats `{% # ... %}` as a comment and ignores it. The builder finds the marker, resolves the schema from `_schemas/`, and writes the generated `{% schema %}...{% endschema %}` block below it. The marker is never removed, so rebuilds always work — even after Shopify theme editor edits.

```liquid
<section class="hero">{{ section.settings.title }}</section>

{% # schema 'hero-banner' %}
{% schema %}
{
  "name": "Hero Banner",
  "settings": [...]
}
{% endschema %}
```

On rebuild, only the generated `{% schema %}` block is replaced. Everything above the marker (including theme editor changes) is preserved.

**Supported patterns:**

- **Shared schemas** — one schema file reused across multiple sections
- **Partials** — `require()` shared settings arrays into multiple schemas
- **Common fieldsets** — spread partial arrays into settings (`...linkSettings`)
- **Looping fieldsets** — factory functions that generate repeated field groups
- **Section-specific overrides** — export a function receiving `(filename, inlineContent)` to customise per section
- **Inline JSON overrides** — add `{% # { "name": "Custom" } %}` below the marker

```bash
npx climaybe build-schemas              # generate schemas in sections/
npx climaybe build-schemas --dry-run    # preview without writing files
npx climaybe build-schemas --list       # list schema files and markers
```

Schemas also rebuild automatically during `climaybe serve` and `climaybe serve:assets` — the watcher monitors `_schemas/` for changes and rebuilds on save, tagged `[schema]` in green. `climaybe build` includes schemas alongside scripts and Tailwind.

Example `_schemas/hero-banner.js`:

```js
const createLinks = require('./partials/create-links');

module.exports = {
  name: 'Hero Banner',
  settings: [
    { label: 'Title', id: 'title', type: 'text' },
    ...createLinks(2)
  ]
};
```

**Full examples:** See **[Schema Builder Examples](docs/SCHEMA_BUILDER_EXAMPLES.md)** for working code covering every pattern.

You can install/update this later with:

`climaybe add-dev-kit` (or `climaybe theme add-dev-kit`)

## Versioning

- **Version format**: Always three-part (e.g. `v3.2.0`). No version in code or PR title; the system infers from tags.
- **No tags yet?** The system uses `theme_version` from `config/settings_schema.json` (`theme_info`), creates that tag on main (e.g. `v1.0.0`), and continues from there.
- **Staging → main**: On PR, a pre-release patch tag (e.g. v3.1.13) locks the current minor line; on merge, **minor** bump (e.g. v3.1.13 → v3.2.0).
- **Non-staging to main** (hotfix backports, direct commits): **Patch** bump only, via the **weekly hotfix workflow** (Mondays 02:00 US Eastern, opt-in; not at commit time). No-op/empty-tree commits are ignored.
- **Version bump runs only on main** (post-merge-tag and nightly-hotfix). Main-to-staging-stores merges main into each `staging-<alias>` on every push (version bumps and hotfixes). For hotfix-backport, only a `staging-<alias> -> main` source skips syncing back to the same staging branch; a `live-<alias> -> main` source still syncs into `staging-<alias>`.
- Version bumps update `config/settings_schema.json` and, when present, `package.json` `version`.
- **Safety**: The version-bump workflow fails if the new tag would not be **strictly higher** than the latest merged release tag (semver), so the release line cannot step backward. The version commit and tag are pushed together or not at all, and a failed run can be re-run without a second bump.

**Full specification:** For detailed versioning rules, local dev flow, hotfix behavior, and alignment with the external CI/CD doc, see **[CI/CD Reference](docs/CI_CD_REFERENCE.md)**.

## File Sync Rules (Multi-store)

**Synced between root and `stores/<alias>/`:**
- `config/settings_data.json`
- `templates/*.json`
- `sections/*.json`

**NOT synced (travels via branch history):**
- `config/settings_schema.json`
- `locales/*.json`

## Recursive Trigger Prevention

- Hotfix sync merge commits (multistore-hotfix-to-main) contain `[hotfix-backport]` in the message
- Store sync commits contain `[stores-to-root]` or `[root-to-stores]`
- Version bump commits contain `chore(release): bump version`
- All workflows check for these flags and skip accordingly

## Skip PR preview theme push

When you do not need a Shopify preview for a change (docs/CI-only PRs that still touch theme paths, WIP, etc.), opt out without disabling preview workflows globally:

| Signal | Scope |
|--------|--------|
| PR label **`skip-preview`** | Whole PR (add/remove re-runs the gate) |
| **`[skip-preview]`** in PR title or body | Whole PR while the marker remains |
| **`[skip-preview]`** in the head commit message | That synchronize only |

Example commit: `chore: tweak CI config [skip-preview]`. Close still runs preview cleanup if a theme was published earlier.

## GitHub Secrets

Add the following secrets to your GitHub repository (or use **GitLab CI/CD variables** if you use GitLab). You can configure them during `climaybe init` via the GitHub or GitLab CLI.

| Secret | Required | Description |
|--------|----------|-------------|
| `GEMINI_API_KEY` | Optional | Google Gemini API key for AI-generated release notes fallback |
| `LINEAR_API_KEY` | Optional* | Linear personal API key for issue status sync (needed when `linear_workflows` is enabled). Create one at Linear → Settings → Account → Security & access → Personal API keys. Rotate with `climaybe update:linear-key`. |
| `LINEAR_OPENBOT_CLIENT_ID` | Optional | OpenBot app OAuth client ID. With `LINEAR_OPENBOT_CLIENT_SECRET`, status sync writes as the app instead of the personal key. Set with `climaybe update:linear-key`. |
| `LINEAR_OPENBOT_CLIENT_SECRET` | Optional | OpenBot app OAuth client secret. Used only when `LINEAR_OPENBOT_CLIENT_ID` is set too. |
| `SHOPIFY_STORE_URL` | Set from config | Store URL is set automatically from the store domain(s) you add during init (no prompt). |
| `SHOPIFY_THEME_ACCESS_TOKEN` | Optional* | Legacy Theme Access password for preview (prefer `SHOP_CLIENT_ID` / `SHOP_CLIENT_SECRET`) |
| `SHOP_CLIENT_ID` | Optional* | Dev Dashboard / agency app client ID for **preview + Lighthouse** (with `SHOP_CLIENT_SECRET`) |
| `SHOP_CLIENT_SECRET` | Optional* | Dev Dashboard / agency app client secret |
| `SHOP_ACCESS_TOKEN` | Optional* | Legacy Admin custom-app access token (pre-2026 apps only; prefer client ID/secret) |
| `LHCI_GITHUB_APP_TOKEN` | Optional* | Required only when Lighthouse is enabled |
| `SHOP_PASSWORD` | Optional | Storefront password for Lighthouse when the shop is password-protected (not available via Admin API) |
| `CURSOR_API_KEY` | Optional | Cursor Cloud Agents API key for store QA auto-fix (one attempt per head SHA; no-op when unset) |

**Shopify auth (preview + Lighthouse):** Prefer your Dev Dashboard / agency app (e.g. Trafo) client credentials. CI exchanges `SHOP_CLIENT_ID` + `SHOP_CLIENT_SECRET` for a short-lived Admin API token (`write_themes`; also `read_products` for Lighthouse). Install the app on each CI store. Theme Access passwords remain a legacy fallback via `SHOPIFY_THEME_ACCESS_TOKEN`.

**PR previews** are **unpublished** themes named `climaybe-pr-<n>[-<alias>]` (one per PR and store; a new push updates the same theme). They **show in Online Store → Themes and count against the store's theme limit** (development themes did neither, but their `?preview_theme_id=` links failed at random with "Theme cannot be previewed"). PR close and the orphan cleanup delete them. Comment `/redeploy` on the PR to push again without a new commit. Keep `SHOP_PASSWORD` as a normal secret when needed; Shopify does not expose storefront passwords via the API.

**Prompting behavior:** During `climaybe init` (or `add-store`), every GitHub/GitLab secret prompt is skippable. Add values later in CI settings if you prefer.

**Store URL:** During `climaybe init` (or `add-store`), store URL secret(s) are set from your configured store domain(s); theme tokens are optional prompts.

**Multi-store:** Supply `SHOPIFY_STORE_URL_<ALIAS>` and the per-store token or installed app credentials. Without `preview_stores`, a source branch named `staging-<alias>` or `live-<alias>` selects that configured store. Other branches preview every store.

## Directory Structure (Multi-store)

```
├── assets/
├── config/
├── layout/
├── locales/
├── sections/
├── snippets/
├── templates/
├── stores/
│   ├── acme-staging/
│   │   ├── config/settings_data.json
│   │   ├── templates/*.json
│   │   └── sections/*.json
│   └── acme-south/
│       ├── config/settings_data.json
│       ├── templates/*.json
│       └── sections/*.json
├── _schemas/            (optional: JS/JSON schema definitions for build-schemas)
│   ├── hero-banner.js
│   └── partials/
│       └── link.js
├── package.json
└── .github/workflows/
```

## Releases and versioning

- **Branch:** Single default branch `main`. Feature branches open as PRs into `main`.
- **Versioning:** [SemVer](https://semver.org/). Versions are **bumped automatically** when PRs are merged to `main` using [conventional commits](https://www.conventionalcommits.org/): `fix:` → patch, `feat:` → minor, `BREAKING CHANGE` or `feat!:` → major.
- **Flow:** Merge to `main` → [Release version](.github/workflows/release-version.yml) runs semantic-release (bumps `package.json`, creates GitHub Release notes, publishes to npm, pushes tag). Optional: tag push runs [Verify release tag](.github/workflows/verify-release-tag.yml) for an extra test pass and tag vs `package.json` check (no publish). We publish to **npmjs.com** only (not GitHub Packages). Prefer [npm Trusted Publisher](https://docs.npmjs.com/trusted-publishers) (workflow file `release-version.yml`) so no long-lived `NPM_TOKEN` is needed for CI; see [CONTRIBUTING.md](CONTRIBUTING.md). Do not create tags manually; only the Release version workflow creates tags so that tag and package version stay in sync.
- **CI:** Every PR and push to `main` runs tests on Node 20 and 22 ([CI workflow](.github/workflows/ci.yml)).

See [CONTRIBUTING.md](CONTRIBUTING.md) for branch, PR, and conventional-commit details.

## License

MIT — Electric Maybe
