# CI/CD Reference

Full workflow and versioning specification for climaybe. For a quick overview, see [README](../README.md).

## CLI entrypoints (v2+)

- **Theme CI/CD** (workflows, stores, branches): `climaybe theme <command>` or the same command at the top level (e.g. `climaybe init` = `climaybe theme init`).
- **App repos**: `climaybe app init` sets `config.project_type: "app"` and optional commitlint/Cursor only; theme workflows and store commands are disabled when `project_type` is `app`.
- **Shared**: `climaybe setup-commitlint`, `climaybe add-cursor` (top level only). Theme also has `climaybe update:linear-key` (alias `update-linear-key`) to set `LINEAR_API_KEY` (and optionally `LINEAR_OPENBOT_CLIENT_ID` + `LINEAR_OPENBOT_CLIENT_SECRET`) and enable Linear status sync, and `climaybe update:runner` (alias `update-runner`) to set or clear the `CLIMAYBE_RUNNER` repository variable (see [Actions runner](#actions-runner-climaybe_runner)).
- **Coding-agent harness (themes)**: `climaybe harness` / `climaybe theme harness` scaffolds `AGENTS.md`, `init.sh`, and session state (never overwrites existing files). Generated `init.sh` is token-cheap by default (lockfile stamp skip, quiet install/check/test; `--verbose` for full logs). `climaybe check` / `climaybe theme check` runs Theme Check against `docs/harness/theme-check-baseline.json` and fails on **new** errors and on a script in `assets/` that does not parse (`--write-baseline` refreshes the baseline; `--quiet` prints a one-line summary for agents). Config keys: `harness`, optional `base_branch` (default `staging`), optional `dev_store`.

## Versioning

- **Release artifacts**: `release-version.yml` (semantic-release) creates the git tag + GitHub Release and publishes the npm package to **npmjs.com**. GitHub Packages is not used.
- **Theme release notes**: Optional build workflow `create-release.yml` writes GitHub Release notes from commits between tags. It first removes repetitive automation subjects (main→staging syncs, root/store sync chores, merge noise) so the list stays readable. If remaining commit subjects are mostly non-conventional and `GEMINI_API_KEY` is available, it summarizes them via Gemini; otherwise it falls back to a filtered commit list.
- **Format**: Always three-part (e.g. `v3.2.0`). No version is written in code or PR title; the system infers from tags.
- **“Latest” tag**: The workflows take the **highest** `vMAJOR.MINOR.PATCH` tag among tags **merged into** the checked-out ref (`git tag --merged` + version sort), not `git describe`. After a staging→main merge, `git describe` can incorrectly pick an older tag that is graph-closer on the staging side than the real latest release on main.
- **Monotonic releases**: The reusable **version-bump** job fails if the computed tag is not **strictly greater** (semver) than the highest merged release tag, so a bad base or explicit version cannot move the line backward or sideways.
- **Atomic and re-runnable**: **version-bump** pushes the version commit and the tag in one atomic push, so main gets both or neither. On a re-run it starts from the current tip of main, adds a missing tag to an existing version commit without a second bump, and does nothing when the release is already complete. Each push attempt fetches and decides again. It fails if the version's tag points to an unrelated commit.
- **Staging merge during a hotfix run**: A **nightly-hotfix** run releases only the commit it started on. If main moves meanwhile, it makes no patch, so the staging merge stays a minor release made by **post-merge-tag**. Hotfixes that arrive during the run wait for the next one.
- **When there are no git tags**: The system reads `theme_version` from `config/settings_schema.json` (inside the `theme_info` object), creates that version as a tag on main (e.g. `v1.0.0`), and uses it as the base for pre-release and bump logic. So you can set the starting version in the theme’s schema and the first run will tag it.
- **Staging → main (release)**:
  - On PR open/sync: **release-pr-check** finds latest tag on main (e.g. `v3.1.12`), generates AI changelog from that tag to PR head, and creates a **pre-release patch tag** (e.g. `v3.1.13`) on main to lock “last v3.1.x” before merge.
  - On merge: **post-merge-tag** does **minor** bump from latest tag (e.g. `v3.1.13` → `v3.2.0`). Changelog from last tag to HEAD.
- **Non-staging to main** (hotfix backports, direct commits): **Patch** bump only. Not at commit time; the opt-in **weekly hotfix workflow** (Mondays 02:00 US Eastern; API-only early-exit gate) collects commits since latest tag, ignores no-op/empty-tree commits, generates AI changelog, and creates one patch tag.
- **Where version bump runs**: Only on **main**. It is triggered by **post-merge-tag** (after a staging → main merge) or **nightly-hotfix** (weekly cron on main, opt-in). Branches `staging`, `staging-<alias>`, and `live-<alias>` do **not** run version bump themselves.
- **Main → staging-<alias>**: After any push to main (except pure store-sync commits), **main-to-staging-stores** merges main into each `staging-<alias>` so store branches stay in sync: **version bumps**, **hotfixes**, and normal staging→main releases. If a staging branch already has the same git tree as main, that sync is skipped as a no-op. Version-bump commits are pushed by the workflow using `GITHUB_TOKEN`, which does not trigger push-based workflows; therefore **main-to-staging-stores** also runs when **Post-Merge Tag** or **Nightly Hotfix Tag** complete successfully, so the new version reaches all `staging-<alias>`. For **hotfix-backport** commits, only a `staging-<alias> → main` source skips syncing back into the same `staging-<alias>` branch. If the source is `live-<alias> → main`, that same store’s `staging-<alias>` branch is still synced so staging receives the live hotfix too. Only purely store-sync commits are skipped to avoid loops.
- **What gets updated**: Every version bump updates `config/settings_schema.json` (`theme_info.theme_version`). If `package.json` exists, its `version` field is updated to match (e.g. `3.2.0`).

## Local dev (multi-store)

- **Select store**: `climaybe theme switch <alias>` or `climaybe switch <alias>` (e.g. `climaybe switch acme-staging`). Copies `stores/<alias>/` JSONs to repo root and updates `default_store` for local `shopify theme dev` / `climaybe serve`. On a `staging-<alias>` or `live-<alias>` branch, `climaybe serve` / `serve:shopify` still pass that branch’s store domain to Shopify as `--store` (even if `default_store` differs), matching CI preview behavior.
- **Serve (multi-store)**: In an interactive terminal, `climaybe serve` and `climaybe serve:shopify` prompt once for which store’s JSON layout to use (default: `default_store`). Choosing another store runs the same root ↔ `stores/<alias>/` copies as `sync` then `switch`: current root JSONs go to the previous store folder, then the chosen store’s JSONs replace the root and `default_store` is updated. In CI or non-interactive environments there is no prompt; use `default_store` or set **`CLIMAYBE_SERVE_STORE=<alias>`** to pick a store without prompting.
- **Edit**: Change root JSONs as needed.
- **Write back**: `climaybe theme sync [alias]` or `climaybe sync [alias]`. If no alias, syncs to the default store. There is no file watcher; sync is manual.
- **AI ruleset (optional)**: `climaybe theme init` / `climaybe init` or `climaybe app init` can install the bundled rules, skills, and subagents (e.g. **theme-translator** for syncing `theme/locales/` from English defaults) into a single `.config/ai/` source of truth, bridged to the editors you pick (Cursor, Claude, Copilot, Windsurf, Cline, …). Add or refresh later with `climaybe add-cursor` (alias: `add-cursor-skill`). Bridges never overwrite regular `AGENTS.md` / `CLAUDE.md` files; with `harness: true` those bridges target `AGENTS.md`.
- **Coding-agent harness (optional)**: `climaybe init` can set `harness: true` and scaffold constitution + `init.sh`. Later: `climaybe harness` (missing files only) and `climaybe check` for the Theme Check baseline gate. `init.sh` / `feature_list.json` are listed in `.shopifyignore` and in `build-pipeline.yml` `paths-ignore`.

## Liquid performance profiling (optional)

When enabled (`profile_workflows: true`), the `liquid-performance.yml` workflow runs on every push to `main` (excluding store-sync and hotfix-backport commits). It:

1. **Pushes a development theme** via `shopify theme push --development` using Dev Dashboard / agency app client credentials (or legacy Theme Access).
2. **Measures TTFB** (time to first byte) for four core Shopify templates: `index` (`/`), `collection` (`/collections`), `product` (`/products`), `cart` (`/cart`).
3. **Runs 4 iterations** per template. The first iteration is treated as a warm-up and discarded.
4. **Reports the average of the last 3 iterations** in the GitHub Actions job summary as a markdown table.
5. **Cleans up** the development theme after profiling (even if profiling fails).

Required secrets: `SHOPIFY_STORE_URL` and Shopify auth (`SHOP_CLIENT_ID`+`SHOP_CLIENT_SECRET` preferred). When either is missing, the workflow skips gracefully (no failure).

## Linear issue status sync (optional)

When enabled (`linear_workflows: true`), `linear-status-sync.yml` runs on pushes to `staging`, `main`, `staging-*`, and `live-*` (excluding climaybe loop commits). It:

1. **Skips** when neither both `LINEAR_OPENBOT_CLIENT_ID` + `LINEAR_OPENBOT_CLIENT_SECRET` nor `LINEAR_API_KEY` is set (success, no failure).
2. **Reads** `climaybe.config.json` for store count (single vs multi), optional `linear_team`, and optional `linear_statuses` (defaults: `Staged @staging`, literal `Staged @staging-<alias>`, `Done`).
3. **Scans** `git log ${{ github.event.before }}..${{ github.sha }}` (new branches fall back to recent commits on the SHA) plus associated PR titles for Linear IDs (`\b[A-Z]{2,10}-\d+\b`).
4. **Maps** the branch to a Linear workflow state: exact `staging` → staging status; `staging-*` or multi-store `main` → store status; `live-*` or single-store `main` → live status (`Done`).
5. **Updates** each issue via Linear GraphQL (`issue` lookup + `issueUpdate`). Never moves backward (`Done` stays `Done`). Soft-fails per issue with one `::warning::` per unreachable issue; the job still succeeds.

**Auth.** Both `LINEAR_OPENBOT_CLIENT_ID` and `LINEAR_OPENBOT_CLIENT_SECRET` set (non-empty) → the `sync` job's Node step mints one OAuth `client_credentials` token on `https://api.linear.app/oauth/token` with scope exactly `read,write` (another scope set would revoke the app tokens other services use), masks it with `::add-mask::`, reads `viewer { id app }` and continues only when `app` is `true` (any person's account, or a missing field, is refused with the warning "the Linear token is not an app token"), then sends the token as `Bearer`. The token never leaves the step (no job output, file or `$GITHUB_OUTPUT`). A failed mint or refused viewer writes nothing, logs one `::warning::` and never falls back to `LINEAR_API_KEY`. Otherwise (one or none of the two set) the personal `LINEAR_API_KEY` is sent as before, without `Bearer`. The app only reaches teams it has access to; other teams answer "Entity not found".

Linear team workflow regexes remain configured in the Linear UI. This Action covers store-alias hops Linear’s native git automations cannot see (`main-to-staging-stores` and generic live deploy PRs). Do not store the API key or the OpenBot secrets in git or `climaybe.config.json`. Set or rotate them with `climaybe update:linear-key`.

## PR preview jobs

**Once per theme repository after release** run `npx climaybe@latest update-workflows` with previews enabled. Commit the generated workflows together with `.github/climaybe/look-here.mjs` to the base and default branches through the normal PR process. Check custom callers against the new reusable inputs. Restore any CI-generated bundles on existing feature PRs from their target branch once, keeping intentional source edits. Configure `preview_stores` only if a subset is needed, and list canonical redirect domains in `preview_links.<alias>.domains` on the base branch.

Drafts and ready PRs share the same pipeline. Opening, reopening or pushing an eligible same-repository PR runs it. Changing draft status alone does not. A manual `/redeploy` also works while a PR is a draft.

The publish job stamps only the temporary layout with the full commit and the Liquid theme ID. A separate job uses a fresh cookie jar per store and follows at most five HTTPS redirects to the store or exact configured domains. Cookies remain on their issuing origin. Only the outcome reaches the comment. A password page is informational. Wrong themes, wrong revisions, missing proof and unreachable pages are reported next to the storefront link.

Linear reads only labels ending in `preview` from the managed comment. Store QA checks the full `climaybe-preview-sha` before using a link. A stale or mixed result has no hidden fallback URL. QA refuses stale comments even if the failed commit is mentioned elsewhere.

`pr-update.yml` (PR events) and `pr-preview-redeploy.yml` (`/redeploy`) call the same workflows:

| Job | Workflow | Has | Does |
|-----|----------|-----|------|
| `prepare` | `reusable-prepare-pr-preview.yml` | `contents: read`, `pull-requests: read`; no secret | Opt-out check, stores, theme copies, look-here data; uploads the artifact `preview-themes` |
| `prepare` / `build` (only with theme source files and the build package) | `reusable-prepare-pr-preview.yml` | `contents: read`; no secret, no cache, no outputs | Runs code of the PR: `npm ci`, `climaybe build-scripts`, `climaybe build` on the head commit; uploads the compiled files as `preview-themes-build` |
| `publish` (one per store) | `reusable-publish-pr-preview-store.yml` | the secrets of that store; `contents: read`, `pull-requests: read` | Reads the state and newest commit of the PR, pushes the copy, uploads `preview-fragment-<alias>` |
| `verify` | `reusable-comment-on-pr.yml` | No permissions or secrets | Opens each uploaded storefront anonymously and checks its revision and theme |
| `comment-on-pr` | `reusable-comment-on-pr.yml` | `contents: read`, `pull-requests: write`; no secret | One updated comment |

- **The PR is data, except in the `build` job.** The prepare job reads and copies files of the PR checkout and runs none of them. The publish job has no checkout. `build` is a job of its own, so code of the PR cannot change the stores, names and flags that `prepare` decides. Build and test jobs (`build-pipeline.yml`, custom jobs, `qa-auto`) are separate jobs and pass nothing but commits, outputs and artifacts on.
- **From the base commit:** `climaybe.config.json` (`stores`, `default_store`, `preview_stores`, `preview_links`) and the helper `.github/climaybe/look-here.mjs`. `/redeploy` takes the config from the PR's base and the helper from the default branch.
- **Compiled files:** built when the PR head has `_scripts/*.js`, `_styles/main.css` or `_styles/critical.css`, a `package-lock.json` and `.github/workflows/reusable-build.yml`. The old copies are removed first and fresh ones must exist after the build (`climaybe build` can end with exit code 0 when Tailwind failed). `publish` takes only plain files named `assets/*.js`, `assets/style.css` and `assets/critical.css` from that job, and publishes nothing when they are missing. A failed build shows in the preview comment and the run fails.
- **Store alias:** `^[a-z0-9-]+$` and a key of `stores` in that config. Optional `preview_stores` must be a non-empty array of known aliases. It selects the stores for both automatic and manual previews. Without it, a `staging-` / `live-` branch selects one store only when the rest of its name is such a key; otherwise it is handled like any other branch.
- **Secrets per store:** `publish` is a matrix over the resolved stores. The caller looks up `SHOPIFY_STORE_URL_<ALIAS>` / `SHOPIFY_THEME_ACCESS_TOKEN_<ALIAS>` with `secrets[format(...)]` (then the unscoped names) and passes five named secrets to the job. A step cannot look up a secret by a shell value, and a matrix can, so a job gets one store's values and no others. A single-store repository is a matrix of one.
- **Theme copy:** regular files from `assets`, `blocks`, `config`, `layout`, `locales`, `sections`, `snippets`, `templates`, plus `.shopifyignore`, `AGENTS.md`, `DESIGN.md`. From `stores/<alias>/`: JSON below `config`, `templates`, `sections` (not `config/settings_schema.json`). Symbolic links are refused, in the copy and again when the publish job unpacks it. `shopify.theme.toml` is left out.
- **Artifact size:** one compressed theme per run plus a few files per store, kept for 1 day. `reusable-share-theme.yml` sets `unique_artifact: true` and gets a name of its own per call.
- **`/redeploy`:** for commenters with write permission on the repository (and the association owner, member or collaborator). It works for an open PR of this repository and publishes the head commit of the moment it starts. One runs at a time per PR, a later one waits.
- **Secrets for `/redeploy` in a multi-store repository:** each store needs `SHOPIFY_STORE_URL_<ALIAS>`, and `SHOPIFY_THEME_ACCESS_TOKEN_<ALIAS>` or the app credentials (`SHOP_CLIENT_ID` + `SHOP_CLIENT_SECRET`). The unscoped names are not used instead; the job `check-store` says which name is missing.
- **Theme checks in `publish`:** the theme list must be a valid list before a theme is reused or created, and the pushed theme must have the expected id and name and the role `unpublished`. A duplicate name or any other role stops the push. When the theme limit is reached, the workflow reports that the store has no free slot. It never removes another theme to make space.
- **One comment, newest result:** the head of the PR is read again before the comment is written. The comment stays as it is when the PR has a newer commit or a newer run wrote it. A failed build or upload keeps the last links. Each failed store shows the last complete commit if available, the failed commit, a reason and a run link. Interrupted uploads can leave a theme incomplete. A first failure has no storefront link.
- **Right before the push**, `publish` reads the PR again and pushes nothing when the PR was closed or has a newer commit. A commit that the branch build adds with compiled files only (PRs from `staging`, `staging-*`, ...) does not count as newer; no PR run follows it, and the preview has built these files already.
- **"Re-run failed jobs"** takes the results of the earlier attempt, with the commit of that time. `publish` compares the attempt and fails with "comment /redeploy again" or, for a PR update, "re-run all jobs". A failed old run does not replace the comment of a newer one.
- **`/redeploy` and a newer commit:** when the PR gets a newer commit during the run, the command gets a confused reaction and a short note. A new commit on a draft also starts PR Update unless the PR opts out.
- **PR close:** checks every store from the base commit, even if the selection changed. The cleanup of a theme and a push to it share one concurrency group (PR number and alias), so the cleanup waits for a push that is running.
- **Shopify CLI:** installed per job into `runner.temp`, with its own npm cache and home folder; no Actions cache. To save that time on a self-hosted runner, install the pinned version so that the runner user cannot change it (e.g. as root); the job then uses it. `node` and `npm` must work with a fresh home folder.
- **On a self-hosted runner**, jobs share one machine and one user. The workflows keep files, caches and the home folder of the jobs apart. The machine itself (its `node`, `git` and system tools, background processes, the runner program, who can log in) is up to its setup. A runner that starts fresh for every job, or separate runners for build and publish, gives full separation.

## PR preview comment: "Look here" links

The preview comment (`reusable-comment-on-pr.yml`) shows, above the general `[<alias> preview]` / `[open in theme editor]` links, up to 3 links per store to the exact page the PR changed.

1. **Helper:** `.github/climaybe/look-here.mjs`, a plain Node file without dependencies. climaybe installs, updates and removes it together with the preview workflows (`src/workflows/helpers/`, copied by `scaffoldWorkflows`).
2. **Where it runs:** its own step `Find the changed pages (look here)` in the prepare job (see [PR preview jobs](#pr-preview-jobs)), which has no store secret, only `github.token` to read the PR. The helper file comes from the base commit of the PR (default branch for `/redeploy`), not from the PR. It runs with `GITHUB_ENV`, `GITHUB_PATH`, `GITHUB_OUTPUT` and `GITHUB_STEP_SUMMARY` unset, `continue-on-error: true` and a 2 minute limit.
3. **Data flow:** the helper writes `$RUNNER_TEMP/look-here/look-here-<alias>.json`; it travels in the `preview-themes` artifact and the publish job adds it as `look_here` to `fragment-*.json` (through `JSON.parse`, never a shell expression). The comment job (no checkout) renders it and checks every value again: path rules, plain host name, numeric theme id, text escaped (Markdown, HTML, links, `@`, issue numbers, ids, commit ids, `$`). The block sits between `<!-- climaybe-look-here:start -->` and `<!-- climaybe-look-here:end -->`; Store QA's `pickPreviewUrlFromComment` ignores it.
4. **Sources:** a ```` ```look-here ```` block in the PR description (read through the GitHub API at run time, so `/redeploy` takes a later edit), else the changed files (templates, sections, snippets, theme blocks → the templates that use them; section groups and layout → home page). Samples: `preview_links.<alias>.samples` → `qa/config.yml` → `/`, `/cart`, `/search?q=a`, `/collections/all`. No known sample → no link.
5. **Text from the PR:** path starts with one `/`; only `A-Z a-z 0-9 / _ - . = & ? %`; no `..`, `//`, backslash, control characters; max 200 characters. The rules look at the path after `new URL()` and decoding: `.` and `..` segments, `/admin`, `/account/logout`, `/checkout`, `/customer_authentication`, `/discount/...` with a redirect, everything below `/cart/` and `preview_theme_id` are refused, also behind a locale folder (`/en/`, `/en-us/`, `/zh-hant/`, `/en-europe/`). Helper and comment have the same rule set (`path-rules` block, compared by a test). Text is cut before the patterns run. Domain only from `preview_links.<alias>.domains` of the base branch config; store alias only from the publish targets; `view` only when that template exists in the PR. Text: plain, max 140 characters. Refused lines are skipped with a note in the job log.
6. **Failure:** helper missing on the base branch, failing or finding nothing → the comment is exactly as before.
7. **Highlight on the preview page:** the "Look here" links end in `#climaybe-look` (the general links do not). Only then does the page outline the changed sections (`sections` in the helper data: template, section group and fixed section keys), scroll to the first one and show an on/off button; a section that is not on the page gives a note plus the "what is needed" text. The script is added by `look-here.mjs inject "$DIR" <data>` **only to the temporary copy that is pushed**, after the `stores/<alias>/` overlay and before `shopify theme push --path`. The checkout is never changed and nothing is committed. Render line wrapped in `{% if theme.role != 'main' %}` and `{% unless request.design_mode %}`. Layout without `</body>` → skipped with a log line. Outlines are fixed overlays (layout does not move); no outside files, no tracking, only `sessionStorage` for the on/off choice; keyboard usable, respects reduced motion.

## Staging theme sync check (optional)

When enabled (`staging_theme_sync_check: true`), `staging-theme-sync-check.yml` compares the theme that follows `staging` through Shopify's GitHub integration (repository variable `STAGING_THEME_ID`) with the branch. It starts when the **Build Pipeline** run of a push to `staging` has completed, or by hand; the file must be on the default branch. It fails with the list of files that differ, are missing or are extra, and also when nothing could be compared. Files of the theme editor (JSON templates, section groups, settings) are not compared. Repair is opt-in (input `repair`, or `STAGING_THEME_SYNC_REPAIR=true`): it pushes only the changed files to that theme, only while it is unpublished, deletes nothing and compares again. Details: [WORKFLOW_UPDATES.md](../WORKFLOW_UPDATES.md).

## Theme Check on pull requests (optional)

| | |
|---|---|
| Switch on | `theme_check_workflow: true` in `climaybe.config.json`, then `climaybe update-workflows`. Off by default; `update-workflows` removes the file when it is off. |
| Trigger | `theme-check-pr.yml`: `pull_request` types `opened`, `synchronize`, `reopened`; paths: `*.liquid`, theme folders, `stores/**`, `.theme-check.yml`. |
| Permissions | `contents: read`. No secrets, no store access, no PR comment. Result: job log and job summary. |
| Steps | Checkout PR head (`fetch-depth: 0`, `persist-credentials: false`) → `npm ci --ignore-scripts` → pinned Shopify CLI in its own folder → `climaybe check --base "$BASE_SHA"`. |
| Required | No. climaybe does not add it to branch protection or the QA ruleset. |

1. **Comparison:** Theme Check runs on the PR head and on the merge base, which is written to a temporary folder. When the head has no errors, the base is not checked. No saved list is needed; `docs/harness/theme-check-baseline.json` is only for `climaybe check` without `--base`.
2. **Matching:** check, file and message, without row and column. Equal errors are counted; when some of them are new, those on added lines are reported first. A renamed file keeps its old errors.
3. **Config:** both runs use `.theme-check.yml` of the PR, so switching on a check does not make old errors new. A PR that switches off a check or ignores a file also hides its errors; that shows in the diff of the config.
4. **Failure modes:** CLI missing or not installable, empty output, invalid or unknown JSON, unreadable entries, an error count that does not match, a non-zero exit without errors, no common commit → message in log and summary, exit 1. Never a silent pass.
5. **Levels:** only errors block. With Shopify CLI 5.2.1 and `theme-check:recommended`, a filter in a render argument (`UnsupportedFilterArguments`), an unknown filter (`UnknownFilter`) and a syntax error (`LiquidHTMLSyntaxError`) are errors. An unknown object (`UndefinedObject`) is a warning and does not block, unless `.theme-check.yml` sets it to `severity: 0` (error).
6. **Not caught by Theme Check:** wrong properties on a known value, such as `value.url`, and routes that do not exist.
7. **Known limit:** a file with a syntax error cannot be read further. When a PR fixes the syntax error, other old errors in that file can show up as new.

## Language check on pull requests (optional)

| | |
|---|---|
| Switch on | `language_check_workflow: true` in `climaybe.config.json`, then `climaybe update-workflows`. Off by default; `update-workflows` removes the file when it is off. |
| Trigger | `language-check-pr.yml`: `pull_request` types `opened`, `synchronize`, `reopened`; paths: `locales/**`, `templates/**`, `sections/**`, `blocks/**`, `stores/**`, `climaybe.config.json`. |
| Permissions | `contents: read`. No secrets, no store access, no PR comment. Result: job log and job summary. |
| Steps | Checkout PR head (`fetch-depth: 0`, `persist-credentials: false`) → `npm ci --ignore-scripts` → `climaybe check-languages --base "$BASE_SHA"`. |
| Required | No. climaybe does not add it to branch protection or the QA ruleset. |

1. **Comparison:** the same check reads the PR head and the merge base (in a temporary folder). Only findings that the base does not have block. A renamed file keeps its old gaps.
2. **Findings:** missing key, lost `{{ variable }}`, fewer links than the default text (HTML, Markdown or plain address), lorem ipsum. JSON is compared by key; sample text in Liquid is counted per file, so an old one that moves stays known.
3. **Not maintained:** gaps in a language from `languages_not_maintained` never block. An entry covers the shop file and the schema file of that language. The list of the PR counts, so a PR that adds a language to it also stops the blocking; that shows in its diff. Sample text still blocks.
4. **Unreadable files** (empty or not valid JSON): a file that the base commit could not read either is listed as "Not compared (already unreadable in the base commit)" and does not block; all other files are compared as usual. A file that the base commit could read, or a new one, fails the check. When a PR repairs a file, the gaps left in it count as old.
5. **Default language file:** unreadable, missing or more than one in a group always fails the check, also when the problem is old, because nothing in that group can be compared.
6. **Other failure modes:** no common commit, a wrong `languages_not_maintained` value → message in log and summary, exit 1.
7. **Not checked:** empty translations, sample text in `snippets/` and `layout/`, the quality of a translation.

## Script syntax check

Every theme repository gets the helper `.github/climaybe/script-syntax.mjs` with the workflows (plain Node, no dependencies). It parses every `.js` file in `assets/` as a classic script, else as a module, and fails when neither works. It never runs a script. `.liquid` files are skipped and counted. `climaybe check` runs the same check. There is no baseline: a broken script always stops the step.

| Workflow | Checks | When it fails |
|---|---|---|
| `release-pr-check.yml` | The result of merging `staging` into `main`, before the pre-release tag | No pre-release tag and no changelog comment |
| `version-bump.yml` | `main`, before the version commit and tag | No version commit, no tag |
| `create-release.yml` (build package) | The files of the tag, before the archive and the GitHub release | No archive, no GitHub release |
| `main-to-staging-stores.yml` (multi-store) | `staging-<alias>` after the merge of `main`, before the push | Nothing is pushed to that `staging-<alias>` |

**Not covered:** the hotfix backport to `main` (`multistore-hotfix-to-main.yml`) does not run the check. A script that is broken there is found at the next version bump, release PR or store sync.

**When it stops:** the log and the job summary name file, line and message.

- Fix the script, or rebuild it with `npx climaybe build-scripts`, and push it the way the branch rules allow.
- For a store branch: merge `main` into `staging-<alias>` by hand, rebuild, and push. Until then that store branch stays behind `main`; the other stores go on.

## Store QA (optional)

When enabled (`store_qa_workflows: true`), climaybe scaffolds `store-qa.yml` and `store-qa-manual.yml`. Theme repos also add a `qa/` folder — see `src/qa/README.md` for the contract (`config.yml`, optional `manual.yml`, optional `specs/`).

1. **Trigger:** `workflow_run` after **PR Update** succeeds (no polling). Job `if:` requires conclusion success + same-repo head + `event == pull_request` (never forks; does not use often-empty `pull_requests[0]`). Base `main` / `live-*` filtering is in the pre-checkout resolve step. Override bases with `qa/config.yml` → `base_branches` or `climaybe.config.json` → `store_qa_base_branches`.
2. **Pinning:** PR lookup is exact `workflow_run.head_sha` only (no `pulls[0]` fallback); stale heads skip. Checkout + preview resolution use that SHA.
3. **Preview gate:** preview comment must carry the **full** head SHA; URL extraction fails closed on SHA mismatch or empty URL. Multi-store selects by `QA_STORE_ALIAS` / `[alias preview](url)`.
4. **Selection:** `git diff` base…head → `src/qa/selection-rules.json` → Playwright `--grep` across dual projects (packaged journeys/universal + theme `qa/specs`; shared `testDir` stays in the climaybe package so `node_modules` skip does not hide specs). No theme changes → `qa-auto` passes with `skipped: no theme changes, no preview`. If selection fails, CI fails closed with the true release tag union from `buildFailClosedFullSuiteSelection` (never a funnel-only stub / never a green skip; last resort omits `--grep`). Theme-changing PRs always run the purchase funnel. Scope scales small / medium / release.
5. **Checks:** `qa-auto` fails the job on test failure (blocks merge when required); `qa-manual` stays pending until the bot-managed checklist boxes are ticked (`store-qa-manual.yml` on forge-safe comment edit). If the preview URL cannot be resolved, both checks are closed immediately (`qa-auto` failure, `qa-manual` neutral) so required checks never hang. **Require `qa-auto` / `qa-manual` only on release targets** via the repo ruleset **`climaybe QA gate`** (single-store: `main`; multi-store: `live-*`) — not on staging/other bases. Climaybe creates/updates that ruleset from `init` / `update` / `add-store` / `ensure-branches` when Store QA is enabled, or via `climaybe ensure-qa-ruleset` (`--dry-run` supported). Free-org private repos that cannot use rulesets get a plan-limitation message (checks still run; not merge-enforced). Non-target bases **and** gate skips (not opted in / missing `qa/config.yml`) post terminal success checks so required-check lists do not hang.
6. **Auto-fix:** optional `CURSOR_API_KEY` (only in the `autofix` job, on its one step) launches one Cursor Cloud Agent **per PR**; after the fix push, still-failing leaves an owner note and launches no further agents. Install uses `--ignore-scripts`. Never auto-merges.
7. **Jobs:** `resolve` (finds the PR), `qa-auto` (npm packages and specs of the PR; no secret, read-only token, no Actions cache), `report` (comments and checks), `autofix` (only with failed tests; no checkout, no npm). The last two read the uploaded report files as data.
8. **Cost:** selected tests only, `workflow_run` trigger, short `resolve` and `report` jobs.

## Build workflows (optional)

- Build workflows install dependencies via `npm ci` and run `npx --no-install climaybe build-scripts` (scripts) and `npx --no-install climaybe build` (Tailwind), so CI uses versions pinned in `package-lock.json`.
- **Where compiled files are committed:** `reusable-build.yml` commits `assets/*.js`, `assets/style.css` and `assets/critical.css` on `main`, `staging`, `develop`, `staging-*` and `live-*` only (the base branches of `pr-update.yml`). On any other branch the build is a check and nothing is committed, so PRs get no compiled files from CI, except PRs into `main` (next point). After a merge the target branch has its compiled files 1 to 2 minutes later, from the build on that branch. `main-to-staging-stores` also runs after that build and brings them to `staging-<alias>`.
- **PRs into `main`:** `main-pr-build.yml` runs on `pull_request` `opened`, `synchronize`, `reopened` and on `edited` when the base changed. It builds the head commit of the PR and commits the compiled files on the PR branch, because a protected `main` refuses the push after the merge. PRs from forks are skipped. If the branch has a newer commit, or no longer exists, nothing is pushed. A refused push ends the build with an error that says what to do; see the README, "Compiled files on a protected `main`".
- **Every step with source files** runs on the branches that commit compiled files and on PRs into `main`, whatever changed. The path filters below apply to all other branches only: a newer push cancels a running build, and the filter sees only the last push. A bot push to `live-<alias>`, which builds nothing, does not cancel a running build.
- **Path filters (Actions usage):** On branches where nothing is committed, the reusable build uses `dorny/paths-filter` so **`climaybe build-scripts` runs when `_scripts/**/*.js` or `assets/**/*.js` changed** (and `_scripts/*.js` entrypoints exist). Edits under `assets/*.js` are usually the compiled output (including from this workflow); matching `assets/**/*.js` lets manual or out-of-band changes to bundles trigger a script rebuild. Pushes whose only change is the workflow’s own `chore(assets): update compiled javascript and css` commit from **`github-actions[bot]`** skip the build job to avoid redundant runs. On branches **`live-<alias>`**, any push where **`github.actor`** contains **`[bot]`** (e.g. `github-actions[bot]`, `dependabot[bot]`) skips the entire **Build Pipeline** job so automated commits do not run script/Tailwind compilation. **`climaybe build` (Tailwind) runs when** `**/*.liquid`, `**/*.css`, `_scripts/**/*.js`, or `tailwind.config.*` / `postcss.config.*` changed (and `_styles/main.css` and/or `_styles/critical.css` exists); compiled `assets/**/*.js` alone does **not** force Tailwind (use the script build for bundle changes). If neither filter matches, the job skips `npm ci` and build steps; **Lighthouse** runs only when the build job actually ran (`build_ran`), **secrets are set**, and the branch is exactly **`staging`** (not `staging-*`, `main`, `live-*`, or feature branches). **`build-pipeline.yml`** also ignores pushes that touch only docs, Markdown, `.github/`, `.cursor/`, `.config/`, `.windsurf/`, `.clinerules/`, `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.eser/`, or common readme/license filenames so those edits do not start the pipeline.
- **PR preview (`pr-update.yml`)** runs on every eligible revision. The `skip-preview` label or `[skip-preview]` in the title, description or head commit opts out. Closing still cleans up unpublished and legacy development previews for this PR. See [PR preview jobs](#pr-preview-jobs).
- **Lighthouse + preview Shopify auth:** Prefer Dev Dashboard / agency app credentials (`SHOP_CLIENT_ID` + `SHOP_CLIENT_SECRET`) with Admin API scopes `write_themes` (and `read_products` for Lighthouse), installed on the CI store(s). CI uses the client credentials grant. Legacy `SHOPIFY_THEME_ACCESS_TOKEN` / `SHOP_ACCESS_TOKEN` still work. `SHOP_PASSWORD` stays a manual secret (Admin API does not return storefront passwords). **Lighthouse** (`lighthouse.yml`) picks one auth mode per run: the client pair if Shopify accepts it (a rejected pair only logs a warning), else `SHOP_ACCESS_TOKEN`, else `SHOPIFY_THEME_ACCESS_TOKEN`. With the Theme Access token there is no Admin API, so product and collection handles come from repo variables `LHCI_PRODUCT_HANDLE` / `LHCI_COLLECTION_HANDLE`, or from the storefront `/products.json` and `/collections.json` (using `SHOP_PASSWORD` for password-protected stores). `LHCI_GITHUB_APP_TOKEN` is optional (adds the PR status check). Before the Lighthouse step, `lighthouse-ci` deletes any `.lighthouserc.*` / `lighthouserc.*` from the CI workspace (not from the repo), because Lighthouse CI would otherwise use a repo's local config (e.g. `shopify theme serve` on localhost) instead of the store URLs, password and 0.9 limits the action sets. Lighthouse runs on `staging` → `main` PRs or by hand (`workflow_dispatch`) on `staging`. When auth or those secrets are missing, jobs skip gracefully.
- If `_scripts/*.js` or CSS entrypoints (`_styles/main.css`, `_styles/critical.css`) are missing, the build workflow **skips** the missing step(s) and continues (so builds don’t block other workflows on repos that don’t use these entrypoints yet).
- Script bundling preserves comments/spacing and only emits root bundles; top-level `_scripts/*.js` files imported by other top-level scripts are inlined instead of emitted as separate assets.
- Script builds write readable bundles to `assets/*.js` (use `climaybe build-scripts --minify` locally or in a custom job if you want minified output in-repo).
- Hotfix backport logic excludes `assets/` commits (including `chore(assets)` minify commits) from `live-*` backports to `main`.

### Style values check (`style-values.yml`)

| | |
|---|---|
| Trigger | `pull_request` types `opened`, `synchronize`, `reopened`; paths `**/*.liquid`, `_scripts/**`, `_styles/**`. No run for `ready_for_review` or `edited`, so an approved commit keeps its result. |
| Permissions | `contents: read`. No secrets, no write token, no PR comment, no network service. Result: job log, `::error` annotations, job summary. |
| Steps | Checkout PR head (`fetch-depth: 0`, `persist-credentials: false`) → `npm ci --ignore-scripts` when `package-lock.json` exists (only for suggestions; a failure is a warning) → `node .github/climaybe/style-values.mjs --base "$BASE_SHA" --head "$HEAD_SHA"` (SHAs via `env`, never inline). |
| Required | No. climaybe does not add it to branch protection or the QA ruleset. |

1. **Helper:** `.github/climaybe/style-values.mjs`, plain Node without dependencies, from `src/workflows/helpers/`; `scaffoldWorkflows` installs, updates and removes it with the build package. git runs through `execFileSync` with `--literal-pathspecs`, never a shell, so file names are never command text.
2. **What it reads:** `git diff -M` between `merge-base(base, head)` and head. Files: `*.liquid`, `_scripts/**/*.js`, `_styles/**/*.css` (only `@apply` text); never `assets/`; deleted files skipped; a renamed file is compared with its old path.
3. **When it fails:** per file and value (variants + utility, e.g. `lg:gap-y-[8px]`), when the head count is higher than the merge-base count. Reported lines are the added ones holding the value. Removing a reason from an existing value also raises the count.
4. **Exceptions:** `env()` / `calc()` in the value; selector variants (`data-[…]`, `has-[…]`, `aria-[…]`, `group-*`, `peer-*`, `supports-[…]`, `[&…]:`), while the utility behind them is checked; `min-[…]` / `max-[…]` breakpoint values are checked. `arbitrary-ok: <reason>` on the same line or the line directly above (when that line holds no value of its own); an empty reason does not count and the message says so.
5. **Suggestions:** (1) the theme's own `@utility` classes, plain single-class rules and `@theme` values from `_styles/`, compared by compiled declarations with `var()` and `--spacing()` resolved; (2) `canonicalizeCandidates(…, { rem: 16 })` from the theme's own `tailwindcss` (`__unstable__loadDesignSystem` on `_styles/main.css`); (3) none: "No token or default class has this value. Check the design first. If it is right, add a reason." Numeric classes only in whole or half steps. A px value matched to a class without px adds "same at 16 px root size, check the look". `@plugin` / `@config` modules are replaced by empty ones, never run.
6. **Failure modes:** Tailwind missing or its API changed → values listed, "Suggestions are missing: …", exit 1. git error or bad ref → message, exit 1. Never a silent pass.

## Hotfix flow (multi-store)

- Direct pushes to **`staging-<store>`** or **`live-<store>`** are synced back to `main` automatically by **multistore-hotfix-to-main**.
- **No PR**: The workflow merges the store branch into `main` and pushes. Merge commit message contains `[hotfix-backport]`.
- **No-op guard**: If `origin/main` and the source store branch have the same git tree, the backport is skipped (no empty merge commit).
- **Store boundaries** apply to both branch types. The merge keeps every other store's tree exactly as it was on main, including additions and deletions. For a non-default store it also keeps main's store-specific root JSON in `config/`, `templates/` and `sections/`. Shared Liquid and `config/settings_schema.json` merge normally. Changes under `stores/<alias>/` trigger a backport even for sync commits. Unresolved shared code conflicts block the push.
- **Live JSON conflicts** under `stores/<alias>/` take the live value in conflicting hunks and retain independent edits from main. For the default store the same rule applies to matching root JSON in `config/`, `templates/` and `sections/`. Both the initial push and the later root-to-stores sync reconcile existing pairs, including clean merges. When both live copies changed differently, the workflow uses the newer root only if the last store edit matched the root at that revision. It combines independent main edits from both copies and stops if their changes conflict or the live history is ambiguous. The default comes from `default_store` or the first configured store.
- **Release versions** in `package.json` and `config/settings_schema.json` keep main's version when every conflicting line is a version field. The root schema is excluded from store copying.
- **Before pushing**, the workflow stops on remaining conflicts, including Liquid conflicts and staging store conflicts, and lists all unresolved files. Every changed JSON file must parse after removing an optional leading block comment. Failures leave remote main untouched.
- **Failure tracking** requires GitHub Issues and grants the job `issues: write` alongside `contents: write`. A failure opens an issue with the branch, source commit, affected files and run link. Further failures update that branch's open issue. A successful backport closes it if the source has not advanced. A skipped run closes it only when the remote source and main trees match. Merging main into live with outstanding edits leaves the issue open.
- **live-***: Same as staging-*: **root-to-stores** detects source (main vs elsewhere). From main → stores→root; from elsewhere → root→stores, then **multistore-hotfix-to-main** merges to main (skips when push was merge from main).
- **main-to-staging-stores** runs on every push to main except pure store-sync commits. Version bumps and normal releases are merged into all `staging-<alias>`. For hotfix-backports, the merge commit message is parsed to get the source branch. If source is `staging-<alias>`, that same `staging-<alias>` is skipped (already has the hotfix). If source is `live-<alias>`, main is still merged into `staging-<alias>` so staging gets the live fix.
- **Root JSON files** (config/settings_data.json, templates/*.json, sections/*.json) are **ignored** between main and staging-&lt;alias&gt;: when main is synced to a store branch, the workflow merges main then restores root from `stores/<alias>/`, so main’s root JSONs never overwrite store-specific data.

## Actions runner (`CLIMAYBE_RUNNER`)

Generated jobs choose their runner from a GitHub Actions **repository variable** (not a secret):

```yaml
runs-on: ${{ vars.CLIMAYBE_RUNNER || 'ubuntu-latest' }}
```

- **Unset** (default): every job runs on GitHub-hosted `ubuntu-latest`.
- **Set** to a self-hosted runner label (e.g. `em-railway`): jobs run on that runner. Self-hosted minutes are not billed; GitHub rounds every hosted job up to a full minute.
- **Exceptions that always stay on `ubuntu-latest`:** `qa-auto` and `autofix` in `store-qa.yml`. Both Lighthouse jobs (`lighthouse-gate`, `lighthouse-ci`) and `qa-manual` use the variable; `lighthouse-ci` runs a Docker action, so the runner needs Docker.
- **Set it:** `climaybe init` asks for the runner label after the CI secrets (GitHub only; blank = GitHub-hosted) and runs `gh variable set CLIMAYBE_RUNNER`. On an existing repo use `climaybe update:runner [label]` (prompts when no label is given; `--clear` removes the variable). Or set it by hand: repo → Settings → Secrets and variables → Actions → Variables.
- **Requirements:** the runner must be registered for the repo (or its org) with that label, and must provide Node, npm, git, jq and `gh`. Use a repository variable: organization variables are not available to private repos on GitHub Free.
- `climaybe update` regenerates workflows with the same `runs-on` lines, so the runner choice lives only in the variable and survives updates.

## Workflow names and roles

| Concept | File | Trigger | What it does |
|--------|------|---------|--------------|
| main-to-staging-<store> | `main-to-staging-stores.yml` | Push to `main`; or **workflow_run** when Post-Merge Tag / Nightly Hotfix Tag / Build Pipeline complete on `main` | Merges main into each `staging-<alias>` (local merge + push). Root JSONs ignored (restored from `stores/<alias>/`). Skips no-op sync when branch tree already matches main, and skips only pure store-sync commits for loop prevention. Runs after version-bump workflows so the version-bump commit (pushed with GITHUB_TOKEN) reaches staging. For hotfix-backport: if source is `staging-<alias>`, that same staging branch is skipped; if source is `live-<alias>`, `staging-<alias>` is also synced. |
| stores-to-root | `stores-to-root.yml` | Push to `staging-*` | **From main** (merge): copies `stores/<alias>/` → root. **From elsewhere** (Shopify, direct, feature): copies root → `stores/<alias>/`. |
| pr-to-live | `pr-to-live.yml` | After stores-to-root | Opens PR from `staging-<alias>` to `live-<alias>`. |
| root-to-stores | `root-to-stores.yml` | Push to `live-*` | **From main** (merge): copies `stores/<alias>/` → root. **From elsewhere**: copies root → `stores/<alias>/`. Same logic as stores-to-root on staging-*. |
| multistore-hotfix-to-main | `multistore-hotfix-to-main.yml` | Push to `staging-*` or `live-*`; also after Root to Stores (live-*) | Merges store branch into main (no PR). **Skips** when push is a merge from main (avoids loop) and when source/main trees are identical (no-op backport). See [Hotfix flow](#hotfix-flow-multi-store) for store isolation, conflict handling, validation and issue tracking. |

- **main-to-staging-stores** reads the store list from `climaybe.config.json` → `stores` (matrix). Other multi-store workflows derive the alias from the branch name (`staging-<alias>`, `live-<alias>`).
- Adding a new store: update `climaybe.config.json` (or run `climaybe add-store`) (creates branches and `stores/<alias>/`).

## Recursive trigger prevention

- **Hotfix sync** merge commits: `[hotfix-backport]` in the message.
- **Store sync** commits: `[stores-to-root]` or `[root-to-stores]`.
- **Version bump** commits: `chore(release): bump version`.
- Workflows check for these and skip to avoid loops.

## File sync (multi-store)

**Synced between root and `stores/<alias>/`:**  
`config/settings_data.json`, `templates/*.json`, `sections/*.json`.

**Not synced (branch history only):**  
`config/settings_schema.json`, `locales/*.json`.

## Branch setup

- **main** is the default branch (created by Git when you init or by the host when you create a repo).
- **Single-store**: `climaybe init` / `climaybe ensure-branches` creates `staging` (no `staging-<alias>` / `live-<alias>` branches).
- **Multi-store**: `climaybe init` / `climaybe ensure-branches` creates `staging` and per-store branches (`staging-<alias>`, `live-<alias>`).
- If the repo only has `main` (e.g. after clone), run `climaybe ensure-branches` then `git push origin --all` so the mode-appropriate sync workflows can run.
- Branch protection reconciliation (GitHub): when `gh` is authenticated and `origin` is GitHub, `init`, `add-store`, and `ensure-branches` align protection with mode. `init` asks first (prompt defaults to **yes**); `add-store` and `ensure-branches` reconcile automatically:
  - single-store: protect `main` (PR required)
  - multi-store: protect `live-<alias>` (PR required; bypass users: `shopify[bot]`, `github-actions[bot]`, `actions-user`)
  - on single→multi migration, old `main` protection is removed and `live-<alias>` protections are applied

## Custom steps and optional paths

If you add a step that uses `git checkout` with a pathspec (e.g. `locales/**/*.json`), Git fails when no files match: `pathspec 'locales/**/*.json' did not match any file(s) known to git`. To avoid that, only run the checkout when the path exists, or use a shell loop so the command is a no-op when there are no files:

```bash
# Safe: only run when directory exists
if [ -d "locales" ]; then
  git checkout main -- locales/
fi
```

Or with a glob that might match nothing:

```bash
# Safe: loop over existing files (no-op if none)
find locales -name "*.json" 2>/dev/null | while read -r f; do
  git checkout main -- "$f"
done
```

---

## Updating the external CI/CD doc

When the implementation changes, update the external “CI/CD – Developer Communication Standard” doc (e.g. Notion) as follows so it stays aligned with this codebase:

| Topic | Doc change |
|-------|------------|
| **Versiyonlama** | Version always three-part (e.g. `v3.2.0`). No version in code or PR title; system infers from tags. Staging→main: pre-release patch tag on PR (e.g. v3.1.13), then minor on merge (v3.2.0). Non-staging (hotfix): patch only via nightly 02:00 US Eastern. |
| **§2.2 Local preview** | Replace `--stores=` with `climaybe switch <alias>`. Build steps: (1) `climaybe switch <alias>`, (2) edit root, (3) `climaybe sync [alias]` (no watch). |
| **§2.4** | Use workflow name “main-to-staging-<store>” and note climaybe file: `main-to-staging-stores.yml`. |
| **§2.6 Hotfixler** | Hotfixes from both `staging-<store>` and `live-<store>` are synced to main automatically (no PR; branch is merged into main). Replace “main’e commit atılır” with “main’e merge edilir (otomatik senkronizasyon).” For live-*: root-to-stores runs first, then multistore-hotfix-to-main merges into main. |
| **§2.7 Versiyon bump** | “Staging→main merge: minor bump (anında). Staging dışı (hotfix): patch bump sadece gece 02:00 US Eastern nightly workflow ile; commit anında tag yok.” |
| **Yapılacaklar – komut** | Use `climaybe add-store` (not “setup add-store”). |
| **Yapılacaklar – prompt** | Optional: “Store URL” and “Alias” as prompt labels; alias default from subdomain. |
| **Yapılacaklar – workflow/store list** | main-to-staging-<store> uses `climaybe.config.json` `stores` for matrix; other workflows derive alias from branch name. New store = config update + `climaybe add-store` (branch + dir creation). |
| **Linear status sync** | Optional `linear-status-sync.yml` moves Linear issues on staging / store / live pushes. Status names default to `Staged @staging`, literal `Staged @staging-<alias>`, and `Done`. Secret `LINEAR_API_KEY` (or OpenBot app secrets `LINEAR_OPENBOT_CLIENT_ID` + `LINEAR_OPENBOT_CLIENT_SECRET`) is not stored in config. Linear UI regexes still apply for the first hop; this Action covers store-alias hops. |
| **Lighthouse auth** | Prefer Dev Dashboard `SHOP_CLIENT_ID` + `SHOP_CLIENT_SECRET` (`read_products`, `write_themes`); legacy `SHOP_ACCESS_TOKEN` only for pre-2026 Admin custom apps; `SHOPIFY_THEME_ACCESS_TOKEN` as the last fallback (handles from `LHCI_PRODUCT_HANDLE` / `LHCI_COLLECTION_HANDLE` or the storefront). |
| **PR preview themes** | Unpublished themes `climaybe-pr-<n>[-<alias>]` (one per PR and store, updated in place; count against the theme limit and show in the admin theme list); `/redeploy` comment to push again; prefer same client credentials as Lighthouse. |
| **Coding-agent harness** | Optional `climaybe harness` / `climaybe check`; config `harness`, `base_branch`, `dev_store`. Never overwrite existing harness files. Theme Check baseline at `docs/harness/theme-check-baseline.json`. |
