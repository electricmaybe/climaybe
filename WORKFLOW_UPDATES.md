# Workflow Updates (Changelog)

> **Current specification:** For the full CI/CD workflow and versioning reference (and how to keep the external doc in sync), see **[docs/CI_CD_REFERENCE.md](docs/CI_CD_REFERENCE.md)**. This file is a historical changelog of workflow hardening changes.

---

## Language check on pull requests (opt-in, EM-4999)

New optional workflow `language-check-pr.yml` and command `climaybe check-languages`. They compare each file in `locales/` with the default language, and look for lorem ipsum. Only what the pull request adds blocks.

**Switch it on**

1. Set `"language_check_workflow": true` in `climaybe.config.json`.
2. List languages the theme does not maintain, if any: `"languages_not_maintained": ["fr", "pt-BR"]`. Their gaps are listed and never block. An entry covers the shop file and the schema file of that language.
3. Run `npm install climaybe@latest` and `npx climaybe update-workflows`, and merge the result with `package-lock.json`.

Existing repositories get no new workflow until they do this. The command also works locally: `npx climaybe check-languages --base origin/staging`.

**What blocks**

- A key of the default language that another language does not have. `*.schema.json` files are compared as a group of their own.
- A translation that lost a `{{ variable }}` or a link of the default text.
- Lorem ipsum in templates, sections, blocks (with their schema) or language files.
- A language file that cannot be read (empty or not valid JSON), when the base commit could read it or did not have it.
- Any problem with a default language file (unreadable, missing, more than one), also an old one.

**What is only listed**

- Old gaps, and keys that only another language has.
- A language file that the base commit could not read either. The other files are compared as usual.

The summary names file and key, never the text. `contents: read`, no secrets, no store access, no PR comment. Not a required check.

**Not checked:** empty translations, sample text in `snippets/` and `layout/`, the quality of a translation.

Covered by `tests/lib/language-check.test.js` and `tests/workflows/language-check-pr.test.js`.

## Script syntax check before a release and a store sync (EM-5002)

**This one is not optional.** It arrives with the next `climaybe update-workflows`. A theme repository that already has a broken script in `assets/` **cannot release until the script is fixed**.

**Before you update**

1. Run `npm install climaybe@latest` and then `npx climaybe check`. Older versions of `check` do not look at the scripts. Fix every script it reports.
2. Run `npx climaybe update-workflows`.
3. Commit `.github/climaybe/script-syntax.mjs` together with the workflows. Without this file the workflows below fail.

**What it does**

- Parses every `.js` file in `assets/`, as a classic script, else as a module. It fails when neither works. Scripts are never run; `.liquid` files are skipped and counted.
- `release-pr-check.yml`: before the pre-release tag, on the result of the merge into `main`.
- `version-bump.yml`: before the version commit and tag.
- `create-release.yml`: on the files of the tag, before the archive and the GitHub release.
- `main-to-staging-stores.yml`: after the merge of `main`, before the push to `staging-<alias>`. A store branch with a broken script stays behind `main`; the other stores go on.
- `climaybe check`, and with it the optional `theme-check-pr.yml`: always blocks, also for a script that was already broken.

What to do when it stops: [docs/CI_CD_REFERENCE.md](docs/CI_CD_REFERENCE.md#script-syntax-check).

Covered by `tests/workflows/script-syntax.test.js`.

## Theme Check on pull requests, new errors only (opt-in, EM-4998)

New optional workflow `theme-check-pr.yml`. It fails a pull request that adds a Theme Check error. Errors that the base commit already has do not block.

**Switch it on**

1. Set `"theme_check_workflow": true` in `climaybe.config.json`.
2. Run `npm install climaybe@latest` and `npx climaybe update-workflows`, and merge the result with `package-lock.json`.

Existing repositories get no new workflow until they do this. A repository's own `theme-check.yml` is not touched.

**What it does**

- Runs `climaybe check --base <base commit>` with Shopify CLI 5.2.1. The command also works locally, for example with `--base origin/staging`.
- The job summary lists only the new errors, with file, line and message.
- If Theme Check cannot run or its output is not understood, the job fails and says so.
- `contents: read`, no secrets, no store access, no PR comment. Not a required check.

**What it does not catch**

- Wrong properties on a known value, such as `value.url`, and routes that do not exist. Theme Check does not look for them.
- Warnings do not block. An unknown object (`UndefinedObject`) is a warning in the recommended config; set `severity: 0` (error) for it in `.theme-check.yml` to let it block.

**Also changed for `climaybe check` without `--base`:** known errors are matched by check, file and message, no longer by row and column. An old error that moves stays known, and a second copy of it is new. Existing baseline files keep working.

Covered by `tests/lib/theme-check-base.test.js` and `tests/workflows/theme-check-pr.test.js`.

## Compiled files on a protected main, and two preview fixes (EM-4690)

- **New build workflow `main-pr-build.yml`:** a PR into `main` gets its compiled files committed on the PR branch, also when it is opened or moved to `main` after the last push. Before, only the build after the merge made them, and a protected `main` (single-store) can refuse that push. PRs into other branches stay without compiled files. PRs from forks are skipped.
- **A refused push** ends the build with an error that says what to do. The protection stays as it is, and there is no new token or secret. See the README, "Compiled files on a protected `main`".
- **The commit step** puts the files on top of the newest commit of the branch and tries again when somebody else pushed meanwhile. It does not push to a PR that has a newer commit and does not create a deleted branch again.
- **All build steps on branches with compiled files:** `reusable-build.yml` no longer uses the path filter there. A script change whose build was cancelled by a quick Liquid-only merge left the old JS. A bot push to `live-<alias>`, which builds nothing, no longer cancels a running build. More pushes to these branches now run a full build.
- **Newest commit of a PR:** `pr-preview-redeploy.yml`, `reusable-publish-pr-preview-store.yml` and `reusable-comment-on-pr.yml` read the head commit directly. The list of PR commits ends at 250. These jobs now have `contents: read`.
- **Existing repositories:** run `npx climaybe@latest update-workflows` and merge the result. Own workflows that call `reusable-publish-pr-preview-store.yml` or `reusable-comment-on-pr.yml` must give that job `contents: read`; without it GitHub does not start the run.
- **Known limit:** the commit with the compiled files starts no PR checks (GitHub rule for the workflow token). A required check such as `qa-auto` can be missing on it until the next push.
- Covered by `tests/workflows/preview-build.test.js` and `pr-preview-redeploy.test.js`.

## Staging theme sync check (opt-in)

New optional workflow `staging-theme-sync-check.yml` for repositories whose store theme follows `staging` through Shopify's GitHub integration. It compares that theme with the branch and fails with a list of files when they differ.

**Switch it on**

1. Set `"staging_theme_sync_check": true` in `climaybe.config.json` and the repository variable `STAGING_THEME_ID` to the id of the connected theme. Secrets: `SHOPIFY_STORE_URL` and the same Shopify keys as the preview workflows.
2. Run `npx climaybe@latest update-workflows` and merge the result to `staging` and to the default branch. GitHub starts the automatic check only when the file is on the default branch.
3. Optional: the repository variable `STAGING_THEME_SYNC_REPAIR=true` lets the automatic runs repair.

**When it runs**

- After the **Build Pipeline** run of a push to `staging` has completed (`workflow_run`). No job waits for another workflow, so one runner is enough. GitHub runs the version of the default branch.
- A newer push cancels an older check. For this the workflow also has a `push` trigger; that run has no job and is shown as skipped.
- By hand (`workflow_dispatch`, input `repair`): the current `staging`. Without the build workflows this is the only way.
- It compares the commit the build ran on, plus the asset commit the build pushed. When the theme differs, it is pulled again every 30 seconds for up to 2 minutes, because Shopify needs some time after a push.

**Jobs.** `prepare` reads the files of that commit and has no store secret. `compare` has the store token and no checkout; it gets the files as data.

**What is compared.** All theme files, so an earlier push that did not arrive is found too. `differs`, `missing` (not on the theme) and `extra` (only on the theme) all fail the run. The summary has the number of files compared and each count. JSON is compared by value.

**Files that merchants edit** are not compared and never pushed: JSON templates, section groups (`sections/*.json`), `config/settings_data.json`, `config/markets.json`. The summary says how many there are. A missed sync that touches only these files is not found. Store texts (`locales/*.json` without `.schema.json`) are compared, but a repair does not overwrite them.

**Results**

| Case | Result |
| --- | --- |
| Compared and the same | green |
| Different files | red, with the list |
| Nothing compared: no theme id, missing secret, theme not readable, pull failed, no files, build failed, newer theme changes on `staging` | red, with the reason |
| The workflow file is there, but `staging_theme_sync_check` is not `true` on the default branch | red, with the reason; `update-workflows` removes the file |
| Build cancelled (a newer push replaced it) | the whole run is skipped |

**Repair (opt-in).** Pushes only the differing and missing files to `STAGING_THEME_ID`, with `--nodelete`. Right before the push it checks that `staging` has no newer commit and reads the role of the theme: only an unpublished theme is repaired. Then it compares again. Extra files stay and keep the run red.

Covered by `tests/lib/staging-theme-sync-check.test.js`.

## Lighthouse: dev kit config is for local runs (EM-4369)

- `shopify/lighthouse-ci-action@v1` writes `lighthouserc.yml` with the store preview URLs and runs a bare `lhci autorun`. lhci loads the first config name it finds, and the dev kit's `.lighthouserc.js` comes before `lighthouserc.yml`. `lighthouse.yml` already removes every local config from the runner workspace before the action; a test now runs that step and checks the result with lhci's own config lookup.
- The dev kit's `.lighthouserc.js` now starts `shopify theme dev` (was `shopify theme serve`, which no longer exists) and reads `port` and `default_store` from `climaybe.config.json`. Thresholds are unchanged.
- `climaybe update` replaces an unchanged generated `.lighthouserc.js`; one changed by hand is kept and reported. `update` also no longer resets a custom `port` to 9295.
- Covered by `tests/lib/lighthouse-config.test.js`.

## Release tagging and Create Release are safe to re-run (EM-4370)

- `version-bump.yml` pushes the version commit and its tag with one `git push --atomic` (up to 3 attempts). If the tag is refused, main does not get the version commit either. Before, these were two pushes, so a refused tag left a version commit without a tag.
- A re-run starts from the current tip of the branch. If this run's version commit is already on main without its tag, only the tag is added (no second bump). If the release is already complete, nothing changes. A new release never goes below a version commit made after the current release tag whose own tag is missing. Older or merged-in version commits (e.g. inherited from another theme) are ignored.
- Each of the 3 attempts fetches and decides again, so a commit that reaches main meanwhile no longer makes every attempt fail.
- The nightly hotfix run releases only the commit it started on. If main has moved, it makes no patch and shows a warning: a staging merge is released as a minor by Post-Merge Tag, other commits by the next hotfix run (or one started by hand).
- If the version commit exists but its tag points to another commit, the job fails and names both commits. Before, it ended green.
- The bump always makes a version commit, even when the files already contain the version, because a re-run uses that commit to see what was released. If the version tag already exists somewhere else, the job fails before it pushes.
- `create-release.yml` and `version-bump.yml` fetch tags with `--force`. On a tag event, `actions/checkout@v4` replaces an annotated tag locally with the commit, and a plain `git fetch --tags` then stops with `would clobber existing tag`.
- `create-release.yml` no longer stops without a message when no commit subject is conventional, or when every commit is filtered out as noise. "Changes since" now uses the previous tag contained in the release, never a newer one.
- After a tagging workflow, `create-release.yml` releases the tag of exactly that run, found from the commit the run started on, not the highest tag. So a v3.2.0 completed after v3.3.0 gets its release, and v3.3.0 stays marked as latest. The archive is built from the tag, not from the tip of main.
- No new secret or permission. A repository gets this with `climaybe update`. GitHub re-runs a workflow with the files of its original commit, so runs from before the update keep the old behaviour.
- Covered by `tests/workflows/release-automation.test.js` (runs the real steps against throwaway git repositories).

## Theme code uses tokens first; a check stops new arbitrary values (EM-4771)

- **Rule:** `tailwindcss-rules.mdc` §2 now sets the order for any style value: the theme's own token class → the default Tailwind class → an arbitrary value only with `arbitrary-ok: <reason>`. `figma-design-system.mdc`, `project-overview.mdc`, `00-rule-index.mdc` and the harness `AGENTS.md` point there. The old "good" example (`w-32` for `w-[123px]`) is corrected: a close class is not the same value.
- **New build workflow `style-values.yml`** and managed helper **`.github/climaybe/style-values.mjs`** (plain Node, no dependencies), installed, updated and removed with the build workflows. Runs on `pull_request` `opened`, `synchronize`, `reopened` only (not `ready_for_review` / `edited`), when `*.liquid`, `_scripts/**` or `_styles/**` changed.
- Fails only when a PR raises the count of an arbitrary value in a file (added lines between merge base and head; `@apply` in `_styles/`; never `assets/`). Message: file, line, value and the matching class (own token first, then Tailwind's `canonicalizeCandidates`), or "No token or default class has this value. Check the design first. If it is right, add a reason."
- `permissions: contents: read`, no secrets, no write token, no PR comment; `npm ci --ignore-scripts`; refs only through `env`. Not a required check.
- Same command locally: `node .github/climaybe/style-values.mjs --base origin/staging`.
- Covered by `tests/workflows/style-values.test.js`.

## One managed preview comment for drafts and ready PRs (EM-4730)

- Every same-repository PR update builds the current revision, including drafts. Becoming ready alone does not repeat the upload. The existing `skip-preview` opt-out and manual `/redeploy` remain available.
- Optional `preview_stores` selects aliases from the base config. Missing keeps branch selection, while invalid or empty lists stop uploads. Close checks all stores.
- Only a uniquely named unpublished theme can be reused. Its ID stays stable. A separate signed-out job checks the theme and commit using the configured storefront domains.
- Linear reads the storefront links from the managed PR comment. Only those labels end in `preview`. Build or upload failures retain previous links and show per-store warnings. Store QA refuses stale results.

Follow the [one-time theme repository steps](docs/CI_CD_REFERENCE.md#pr-preview-jobs) after release.

## Compiled files: no commits on PR branches, built for every preview (EM-4430)

**Cause.** `reusable-build.yml` committed `assets/style.css`, `assets/critical.css` and `assets/*.js` on every branch. After one merge, the other open PRs conflicted in these files. That commit was also a newer head commit without a preview run, so the preview stayed on the commit before the build.

**Branch build.** It commits on `main`, `staging`, `develop`, `staging-*` and `live-*` only. On any other branch it is a check. After a merge the target branch has its compiled files 1 to 2 minutes later, from the build on that branch. `main-to-staging-stores.yml` also runs after the build on `main`, so `staging-<alias>` gets them too.

**Preview build.** `reusable-prepare-pr-preview.yml` has a second job `build`, for PR updates and `/redeploy`. It builds the exact head commit with a read-only token, without a secret, a cache or outputs. The publish job takes only the compiled files from it, checks them, and publishes nothing when they are missing. A failed build gives a red run and a status in the preview comment.

**Old runs, closed PRs and newer commits**

- "Re-run failed jobs" of an old run publishes nothing: it fails with "comment /redeploy again" or, for a PR update, "re-run all jobs".
- Right before the push the publish job checks that the PR is open and has no newer commit. It now has `pull-requests: read` for that.
- The cleanup of a closed PR waits for a push to the same theme, and the comment of a closed PR is left as it is.
- `/redeploy` answers with a confused reaction and a short note when the PR got a newer commit meanwhile.
- The check for the named store secrets is skipped only when the repository clearly has one store.

**No change** for repositories without the build package, without `package-lock.json` or without theme source files.

**Existing repositories, once per repository**

- Run `npx climaybe@latest update-workflows` and merge the result.
- An open PR that already has compiled files from CI: take the version of the target branch once (`git checkout origin/<target> -- assets/style.css assets/critical.css` and the bundles in `assets/`) and push.
- Own workflows that call `reusable-publish-pr-preview-store.yml` pass its new required inputs (see `pr-update.yml`).

Covered by `tests/workflows/preview-build.test.js` and `pr-preview-redeploy.test.js`.

## PR previews: a prepare job, then one publish job per store (EM-4677)

**Jobs.** `pr-update.yml` and `/redeploy` (`pr-preview-redeploy.yml`) now run the same three parts:

1. `prepare` (new `reusable-prepare-pr-preview.yml`, no store secret): decides whether a preview is needed, resolves the stores, copies the theme files, adds the store JSON and the highlight, and uploads one artifact `preview-themes` (kept 1 day). The PR checkout is only read and copied; nothing in it is run.
2. `publish` (`reusable-publish-pr-preview-store.yml`, one job per store): has the secrets of its own store, takes the artifact and pushes it. No checkout, no helper call.
3. `comment-on-pr`: renders the comment from the fragments of the publish jobs. No store secret.

**From the base branch.** The store list, `preview_links` (domains, samples) and the helper `.github/climaybe/look-here.mjs` are read from the base commit of the PR; `/redeploy` takes the helper from the default branch. If the base has no helper yet, the preview goes out without "Look here" lines and highlight. If the base has no `climaybe.config.json` yet, there is no preview and the run stays green.

**Store alias.** Letters `a-z`, digits and `-` only, and it must be in `stores` of the base config. A `staging-<alias>` / `live-<alias>` branch selects that one store when `<alias>` is in the config; any other name after the dash (`staging-header-fix`) is a normal branch. Close cleanup now covers all stores.

**Theme copy.** Regular files from the theme folders, `.shopifyignore`, `AGENTS.md` and `DESIGN.md` (what `shopify theme push` uploads). A symbolic link in a theme folder stops the preparation; one in `stores/<alias>/` leaves out that store only, and the other stores are published. `shopify.theme.toml` is not part of the copy.

**Shopify CLI.** The publish, share, rename and cleanup jobs install the pinned CLI into `runner.temp` with their own npm cache and home folder. A CLI on the runner is used when its version matches and the runner user cannot change it (for example installed by root). These jobs no longer use the Actions cache `shopify-cli-*` or `~/shopify-cli`.

**Secrets.** `pr-close.yml` passes the five named values of one store to the cleanup job, like the publish jobs. Tokens made at run time are masked in the line after they are made.

**`/redeploy`.** The commenter needs write permission on the repository, in addition to the author association. It works for open PRs, one at a time per PR, and publishes one fixed commit. In a multi-store repository each store needs `SHOPIFY_STORE_URL_<ALIAS>`, plus `SHOPIFY_THEME_ACCESS_TOKEN_<ALIAS>` or the app credentials; the unscoped names are not used instead. A failure is written into the preview comment and the run fails.

**Preview comment and theme.** An older run never replaces the comment of a newer one. The theme list is checked before a push, and id, name and role of the theme after it.

**PR close.** The stores come from the config of the PR's base commit, so the cleanup covers the stores that were published.

**Share.** `reusable-share-theme.yml` uses an artifact name of its own per call (`unique_artifact` and the output `artifact_name` of the prepare workflow), so it can be called more than once in a run.

**Permissions.** Every preview and Store QA job names its own permissions. `actions: write` is gone from the preview jobs.

**Store QA** (`store-qa.yml`) has four jobs: `resolve`, `qa-auto` (installs the packages and runs the tests; read-only token, no secret, no Actions cache), `report` (comments and checks) and `autofix` (the only job with `CURSOR_API_KEY`; no checkout, no npm). Check names, comments and the one-round rule are the same.

**"Look here" links and highlight**

- Paths are checked on the address the browser opens (after `new URL()`), with the same rules in the helper and in the comment: no `.` or `..` segments, nothing below `/cart/`, no `/checkout`, `/admin` or `/customer_authentication`, no `/discount/...` with a redirect, also behind a locale folder (`/en/`, `/en-us/`, `/zh-hant/`, `/en-europe/`). The rule set is the same text in both files; a test compares them.
- Text stays text: `#64`, `GH-12`, commit ids and `$...$` do not become links or math.
- Long input is cut before the patterns run; the helper steps stop after 2 minutes and each API request after 15 seconds.
- The scroll leaves room for a fixed or sticky header. A section that fills after the page load is scrolled to once, unless the reader already scrolled. With the same path on two hosts, the note shows the text of the host that is open.
- The render line goes before the last real `</body>`; one in a comment, script or raw block is skipped.
- The preview comment starts with a hidden copy of the first general preview address, so every Store QA version without a store alias takes that one.

**Existing repositories**

- Run `npx climaybe@latest update-workflows` and merge the result. The PR that brings the update still gets a normal preview; "Look here" lines and highlight start when the helper is on the base branch of a PR (`main`, and `staging` where PRs go there). `/redeploy` uses the default branch, so it changes when the update is on that branch.
- Check names changed: `preview` is now `prepare / prepare` and `publish (<alias>, <ALIAS>) / publish`. Only a repository that requires `preview` in its branch rules has to change that. `qa-auto` and `qa-manual` are the same.
- Own workflows that call `reusable-publish-pr-preview-store.yml` need the prepare job first, pass the store's secrets by name, and no longer pass `store_alias_secret` or `checkout_ref` (see `pr-update.yml`).
- Secret names, theme names, the comment, the cleanup workflows and custom jobs in `build-pipeline.yml` are the same.

Covered by `tests/workflows/preview-jobs.test.js`, `look-here.test.js` and `look-highlight.test.js`.

## Highlight the changed sections on PR previews (EM-4621)

- "Look here" links now end in `#climaybe-look`. On that page the preview scrolls to the first changed section and outlines each changed section with a small "Changed" label. A button at the bottom turns the highlight on or off (remembered for the browser tab). A changed section that is not on the page shows a note: "The changed part is not visible here. It may need a login, or it is empty." plus the "what is needed" text, when there is one. The general preview links have no `#climaybe-look`, so clients and Store QA see a clean page.
- **Only in the preview copy, never committed.** `look-here.mjs inject <copy> <data>` adds `snippets/climaybe-look.liquid` and one render line before the last `</body>` of `layout/theme.liquid`, in the temporary copy that is pushed, after the `stores/<alias>/` overlay. It refuses a directory with `.git`. No `</body>` → skipped with a log line; the preview still goes out. A second run does not add it twice.
- The checkout is never changed: overlay and highlight go into a copy, and every `shopify theme push` uses `--path` on it.
- Second lock: the render line is wrapped in `{% if theme.role != 'main' %}` and `{% unless request.design_mode %}`, so it stays silent if the preview theme is published by hand and in the theme editor.
- The helper data has `sections: [{ t, k }]` per link: section keys from the JSON template (`shopify-section-template--<n>__<k>`), section groups (`shopify-section-sections--<n>__<k>`) and fixed sections (`shopify-section-<k>`). Data goes into the page as JSON with `< > & { } %` escaped in strings.
- The on/off button and the note sit above Shopify's preview bar (`bottom: calc(80px + env(safe-area-inset-bottom, 0px))`).
- A section without visible size (empty, closed drawer) counts as missing, so the note shows. This is decided again on `load` and when a size changes (sections filled by script). Outlines follow the page: scroll, resize, load and a `ResizeObserver` on the sections and `body` (when the browser has it). On `load` the scroll to the section is repeated once, only when the reader has not scrolled yet.
- After a redirect (e.g. to a translated handle on a second domain) no path matches: the links with the same non-empty `?view=` are used, else all links. Their "what is needed" text is used only when they all have the same one, and the note shows only when none of the sections is visible.
- When one store's "Look here" links go to more than one domain, the link text gets the domain: `[Quick order page (example.no)](...)`.
- Helper fixes: `content_for "block"` is found also when other arguments come before `type:`; a section with `"disabled": true` gives no link and no highlight key.
- No workflow for staging, main, live or release calls the inject step. Covered by `tests/workflows/look-highlight.test.js`.

## Preview comment links to the changed page (EM-4620)

- The PR preview comment now shows, per store, up to 3 **"Look here"** links that open the exact page the PR changed (with `?view=<suffix>` for alternate templates), above the general preview links. The general `[<alias> preview]` and `[<alias> editor preview]` links are unchanged.
- New managed helper **`.github/climaybe/look-here.mjs`** (plain Node, no dependencies). It is installed, updated and removed together with the preview workflows. It runs in its own step **without any store secret**; the publish job only adds its data to `fragment-*.json`, and `reusable-comment-on-pr.yml` renders it.
- Source 1: a ```` ```look-here ```` block in the PR description (`store | path | what to look at | what is needed`). Source 2 (fallback): the changed templates, sections, snippets and blocks.
- New optional `climaybe.config.json` key **`preview_links`** (per store: `domains`, `samples`). Without it, sample pages come from `qa/config.yml` or safe defaults (`/`, `/cart`, `/search?q=a`, `/collections/all`).
- Store QA: `pickPreviewUrlFromComment` ignores the "Look here" block.
- Agent rule (`branch-and-pr-rules.mdc`): every theme PR with a visible change has a `look-here` block.
- A theme repo gets this with `climaybe update-workflows`. Without the new key, nothing changes except better links. If the helper fails or finds nothing, the comment is the same as before.
- Covered by `tests/workflows/look-here.test.js`.

## Linear status sync writes as the OpenBot app (EM-4534)

- `linear-status-sync.yml` accepts two new optional secrets: `LINEAR_OPENBOT_CLIENT_ID` and `LINEAR_OPENBOT_CLIENT_SECRET`. With both set, a client repo's Linear moves show the OpenBot app instead of a person. The `sync` job mints one OAuth `client_credentials` token per run (scope exactly `read,write`), masks it, reads `viewer { id app }` and continues only when `app` is `true` (a person's account is refused), and sends it as `Bearer`.
- **Nothing changes until both secrets are set.** With one or none, the job uses `LINEAR_API_KEY` exactly as before. A failed mint or refused viewer check writes nothing, never falls back to the personal key, and shows one `::warning::`; the job still succeeds. Unreachable issues (e.g. "Entity not found" for a team the app cannot access) are a warning each; the others still move.
- A client repo gets this with `climaybe update` (refreshes the workflow). Set the secrets with `climaybe update:linear-key` (both optional; values never printed or written to config).
- Covered by `tests/workflows/linear-status-sync.test.js` (runs the workflow's gate and Node step against a mocked Linear).

## Self-hosted runner via `CLIMAYBE_RUNNER`

- Every generated job now uses `runs-on: ${{ vars.CLIMAYBE_RUNNER || 'ubuntu-latest' }}`. With the repository variable unset, nothing changes: jobs run on `ubuntu-latest`.
- Exceptions stay on `ubuntu-latest`: `lighthouse-ci` in `lighthouse.yml` (Docker action) and `qa-auto` in `store-qa.yml` (Playwright browser packages). The self-hosted runner has no Docker.
- `climaybe init` asks for the runner label (GitHub only; blank = GitHub-hosted) and sets the variable with `gh variable set CLIMAYBE_RUNNER`. Existing repos: `climaybe update:runner [label]` / `--clear`. No workflow edits needed, and `climaybe update` keeps the lines (they were previously hand-edited in theme repos).
- Why: GitHub rounds every hosted job up to a full minute (one store repo: ~600 jobs / 30 days ≈ 99 real minutes billed as ≈ 605). Self-hosted minutes are not billed.
- Covered by `tests/lib/workflows.test.js` (every generated `runs-on` + the two exceptions), `tests/lib/runner.test.js`, `tests/commands/update-runner.test.js`.

## Store QA (change-aware Playwright, opt-in)

- New optional package (`store_qa_workflows: true`): scaffolds `store-qa.yml` + `store-qa-manual.yml`.
- Shared core under `src/qa/` (selection rules, purchase funnel, universal checks, shared manual list, Cursor auto-fix helper). Theme repos add `qa/config.yml` (+ optional `manual.yml` / `specs/`) — contract in `src/qa/README.md`.
- Triggered via `workflow_run` after **PR Update** (no busy-wait). Job `if:` requires success + same-repo head + `event == pull_request` (not `pull_requests[0]`). Base `main`/`live-*` filtered in resolve; non-target bases close `qa-auto`/`qa-manual` checks so nothing hangs. Pins to `workflow_run.head_sha` (exact PR match; stale heads skip). Preview URL fail-closed on full head SHA. Non-theme PRs pass green (`skipped: no theme changes, no preview`). `npm ci --ignore-scripts`; `CURSOR_API_KEY` scoped only to autofix. Forge-safe `qa-manual`. Escalate-once autofix per PR. Gatekeeper blocked steps + console aggregation in the auto report. Require `qa-auto`/`qa-manual` only on main/`live-*` branch protection.
- **Fail-closed selection:** if `store-qa select` fails, the workflow runs the **true release full suite** from `selection.js` (`buildFailClosedFullSuiteSelection` / `--release --files layout/theme.liquid` — all rule tags, three viewports; never a funnel-only `@funnel|@purchase` stub, never a green skip). Absolute last resort omits `--grep` so Playwright runs all discovered specs.
- **Preview resolve failure:** always upserts terminal `qa-auto` (failure) + `qa-manual` (neutral) checks so a required `qa-manual` check cannot stay pending forever when the preview URL is missing.
- **Ruleset plan gating:** free-org private repos that get `Upgrade to GitHub Pro or make this repository public…` are reported as a plan limitation (checks still run, not enforced), not as a missing admin token; `ensure-qa-ruleset` exits non-zero only for real errors.
- Covered by `tests/qa/*.test.js` and scaffolding asserts in `tests/lib/workflows.test.js` / `tests/lib/qa-ruleset.test.js`.

## Hotfix tagging weekly with an early-exit gate; Create Release gate

- `nightly-hotfix.yml` (opt-in via `nightly_hotfix: true`) now runs **weekly** (Mondays 07:00 UTC / 02:00 US Eastern) instead of nightly; `workflow_dispatch` is kept. The workflow name stays `Nightly Hotfix Tag` so `workflow_run` listeners (`create-release.yml`, `main-to-staging-stores.yml`) keep matching.
- New first job `gate`: API calls only (no checkout, no npm). It finds the latest `vX.Y(.Z)` tag via `git/matching-refs/tags/v` and compares it to the head with `compare/<tag>...<sha>`. When no commits remain after removing release-bump / store-sync noise, it ends in seconds and `check`, `changelog` and `bump` skip. With no tag yet, or if the compare call fails, it falls back to the full check.
- `create-release.yml`: new API-only `gate` job skips the checkout/zip/notes build when the target tag (pushed tag, or latest version tag for `workflow_run`) already has a GitHub release.
- Covered by `tests/lib/workflows.test.js`.

## Build pipeline: keep repo-specific jobs on update

`climaybe update` used to overwrite `build-pipeline.yml` and delete any job a theme repo had added (for example a `unit-tests` job running `npm test`). Regeneration now keeps every top-level job whose id is not defined by the climaybe template, copied verbatim (including the comments above it) after the generated jobs. Jobs climaybe owns (`build`) are always replaced by the template version. Covered by `tests/lib/workflow-custom-jobs.test.js`.

## Multistore hotfix to main: auto-resolve version conflicts

`multistore-hotfix-to-main.yml` used to fail whenever a `live-*` / `staging-*` branch lagged main's release version, because `package.json` and `config/settings_schema.json` conflicted on `version` / `theme_version`. The merge now runs with `--no-commit` and:

- resolves a conflict in `package.json` or `config/settings_schema.json` to main's side **only** when every conflicting line is a `version` / `theme_version` field (`git merge-file --ours`, so non-conflicting edits from the store branch are kept);
- for a **non-default** store, keeps main's copy of conflicted files under `config/`, `templates/`, `sections/` (those paths are restored from main right after the merge anyway); the default store gets no such shortcut;
- aborts the merge and fails the job on any other conflict, or if the merge fails without conflicts.

Covered end to end by `tests/lib/multistore-hotfix-merge.test.js`, which runs the generated step against throwaway git repos.

## Lighthouse release gate and opt-in nightly

- **Lighthouse** moved out of `build-pipeline.yml` into `build/lighthouse.yml`. Runs **only** on pull requests `staging` → `main` (not drafts), with concurrency cancel-in-progress. Previously ran on every push to `staging`.
- **`pr-update.yml`** cancels superseded runs. Drafts now use the same preview path as ready PRs.
- **`pr-update.yml` single job**: filter, store-target resolution, credential checks and the dev-theme push for every store (e.g. north + south) now run sequentially in one `preview` job, each store in an isolated copy so `stores/<alias>/` overlays don't leak. Previously it was ~5 + 2N jobs, each billed at least 1 minute. Scoped secrets (`SHOPIFY_STORE_URL_<ALIAS>`, …) are read by name at runtime. A failing store does not stop the others, but it still fails the run. `comment-on-pr` is unchanged (one comment from all fragments). `pr-preview-redeploy.yml` still uses `reusable-publish-pr-preview-store.yml`.
- **`nightly-hotfix.yml`** is now **opt-in** (`"nightly_hotfix": true` in `climaybe.config.json`). `climaybe update` removes it from repos that do not opt in.
- **`pr-close.yml`**: the `cleanup-theme` job grants `contents: read`, `pull-requests: read`, `actions: write` (required by `reusable-cleanup-themes.yml`; without it every PR Close run was `startup_failure`).

## Coding-agent harness (`climaybe harness` / `climaybe check`)

Theme repos can opt into a shared agent constitution (`AGENTS.md`, `init.sh`, session state). `build-pipeline.yml` `paths-ignore` and `.shopifyignore` now include `init.sh` and `feature_list.json`. `climaybe check` gates Theme Check against `docs/harness/theme-check-baseline.json` (new errors only).

## Skip PR preview theme push (`skip-preview`)

`pr-update.yml` can skip Shopify theme share/push per PR or commit without turning off preview workflows in config:

- PR label **`skip-preview`** (listens to `labeled` / `unlabeled` only for that label)
- **`[skip-preview]`** in PR title, PR body, or head commit message

When skipped, path-filter publish/comment jobs do not run; job summary records the reason. `pr-close` cleanup is unchanged.

## Linear issue status sync

Optional `linear-status-sync.yml` (scaffolded when `linear_workflows` is true) updates Linear issues from pushes to `staging`, `main`, `staging-*`, and `live-*`. Mapping (overridable via `linear_statuses`): exact `staging` → `Staged @staging`; `staging-*` or multi-store `main` → literal `Staged @staging-<alias>`; `live-*` or single-store `main` → `Done`. Covers store-alias hops Linear’s native git automations cannot see. Secret: `LINEAR_API_KEY`, or both `LINEAR_OPENBOT_CLIENT_ID` + `LINEAR_OPENBOT_CLIENT_SECRET` to write as the OpenBot app (never stored in config). Command: `climaybe update:linear-key`.

## Orphan script asset cleanup

`climaybe build-scripts` (and `build` / the `serve` watcher) now prune stale outputs: on a **full build**, any `assets/*.js` that the current `_scripts/` build does not produce is deleted. This keeps `assets/` in sync when a `_scripts/` entry is renamed or removed. Guardrails: only plain `*.js` files are affected (Liquid-processed `*.js.liquid` and non-JS files are preserved), builds with no `_scripts/` entrypoints prune nothing, and targeted single-entry builds (`build-scripts <entry>`) skip pruning so sibling bundles survive. `buildScripts()` now returns `{ bundles, removed }`.

## Path filters (reduce Actions minutes)

Scaffolded **build** workflows use `dorny/paths-filter` (and `build-pipeline.yml` uses `paths-ignore`) so script/Tailwind builds skip when changes are limited to docs, tooling, or paths outside the theme. Script builds also match `assets/**/*.js`; Tailwind does not use a blanket `**/*.js` so compiled asset edits trigger `build-scripts` only. **`github-actions[bot]`** pushes with the standard `chore(assets): …` message skip the build job. On **`live-*`** branches, pushes where **`github.actor`** contains **`[bot]`** skip the whole build job so automated commits do not compile JS/CSS. **Lighthouse** runs only on the **`staging`** branch (not `staging-*`). The **climaybe** repo’s own **CI** workflow runs tests only when `src/`, `tests/`, `scripts/`, lockfile, or `ci.yml` change; **commitlint** still runs on every PR. See [docs/CI_CD_REFERENCE.md](docs/CI_CD_REFERENCE.md) for the exact globs.

## Latest tag = max semver merged into HEAD (not `git describe`)

`post-merge-tag`, `version-bump`, `nightly-hotfix`, and `release-pr-check` now resolve the base tag as the **highest** `vMAJOR.MINOR.PATCH` among `git tag --merged HEAD` (with `sort -V`), instead of `git describe --tags --abbrev=0`. After a staging→main merge, `git describe` could pick an **older** tag that was fewer commits away on the staging parent than `v2.0.0` on main, producing an incorrect bump (e.g. toward `v1.0.1` instead of `v2.1.0`).

**version-bump** also runs a **monotonic check** after computing the new tag: it `git fetch --tags origin`, finds the highest merged semver tag, and **fails the job** unless the new tag is strictly greater (so releases never go down or duplicate an existing merged tag line incorrectly).

## Updated files

- `src/workflows/shared/ai-changelog.yml`
- `src/workflows/single/release-pr-check.yml`
- `src/workflows/single/post-merge-tag.yml`
- `src/workflows/single/nightly-hotfix.yml`
- `src/workflows/shared/version-bump.yml`
- `src/workflows/preview/*` (new optional package)
- `src/workflows/build/*` (new optional package)

## 1) `ai-changelog.yml` improvements

- Switched commit payload handling to multiline plain text output (instead of JSON-encoded string output).
- Writes commits to workspace file `commits-for-ai.txt` and uses `jq --rawfile commits ...` so large histories avoid env size limits and raw log lines are never passed to `jq --argjson` (which requires valid JSON and fails on plain `git log` text).
- Step output `has_commits` (`true` / `false`) gates the AI step instead of a multiline `commits` output blob.
- Added provider fallback chain stability:
  - Gemini (when `GEMINI_API_KEY` is available; model via `gemini_model` input, default `gemini-flash-latest`; key sent in the `x-goog-api-key` header)
  - Static markdown fallback from commit subjects (grouped by conventional-commit type)
  - Any curl/network error (e.g. DNS exit 6), timeout, non-200 response or empty/malformed JSON now falls through to the static fallback instead of failing the job.
  - The GitHub Models fallback was removed: `models.inference.ai.azure.com` no longer resolves and GitHub Models was retired on 2026-07-30.
- Added provider visibility logs:
  - `gemini`
  - `static-fallback`
- Added safer `jq` extraction behavior so parse failures fall through to fallback logic instead of crashing the step.

## 2) Initial version from `settings_schema.json`

When the repo has **no git tags**, versioning workflows now use `theme_version` from `config/settings_schema.json` (the `theme_info` object):

- **release-pr-check**: Reads schema on main; creates and pushes tag `v{theme_version}` (e.g. `v1.0.0`) so pre-release and changelog have a real base. PR comment then shows that tag instead of `v0.0.0`.
- **post-merge-tag**: Same: if no tags, create and push initial tag from schema so changelog and version-bump have a base.
- **version-bump** (reusable): If no tags, uses schema’s `theme_version` as the numeric base for the next bump (no push; caller ensures the tag exists or bump is from that base).
- **nightly-hotfix**: If no tags, creates and pushes initial tag from schema; does not run patch bump on that same run (no untagged commits yet).

Version is normalized to three parts (e.g. `1.0` → `v1.0.0`). If schema is missing or has no `theme_info.theme_version`, fallback remains `v0.0.0`.

## 3) `release-pr-check.yml` improvements

- Fixed `github-script` interpolation risk by passing values via environment variables:
  - `PRE_RELEASE_TAG`
  - `CHANGELOG_TEXT`
- Updated script to read from `process.env` instead of embedding raw `${{ ... }}` output in JavaScript source.
- Added changelog guard:
  - Uses `No changes detected.` when changelog is empty/whitespace.
- Added duplicate pre-release tag protection:
  - If the computed tag already exists locally, reuse it instead of re-creating/re-pushing.

## 4) `post-merge-tag.yml` observability improvements

- Added explicit skip-reason logs for easier debugging, including:
  - hotfix backport commit skip
  - version bump commit skip
  - staging PR title missing a release version
  - push that is not a merged staging release PR

## 5) Optional preview + cleanup workflows package

- Added `init` prompt: `Enable preview + cleanup workflows?`
- Persisted selection in `package.json` config via `preview_workflows` flag.
- Updated workflow scaffolding so `update-workflows` and `add-store` preserve this flag.
- Added optional template workflows under `src/workflows/preview`:
  - `pr-update.yml`
  - `pr-close.yml`
  - `reusable-share-theme.yml`
  - `reusable-rename-theme.yml`
  - `reusable-comment-on-pr.yml`
  - `reusable-cleanup-themes.yml`
  - `reusable-extract-pr-number.yml`
- Included requested hardening behaviors from testing:
  - Preview comment includes `Customize URL` before preview URL.
  - Cleanup comment reports deleted theme count and names.
  - Rename failure fails job (no silent success).
  - PR comment waits for rename completion.
  - PR numbering is standardized via padded/unpadded outputs to avoid cleanup name collisions.

## 6) Optional build + Lighthouse workflows package

- Added `init` prompt: `Enable build + Lighthouse workflows?`
- Persisted selection in `package.json` config via `build_workflows` flag.
- Updated workflow scaffolding so `update-workflows` and `add-store` preserve this flag.
- Added optional template workflows under `src/workflows/build`:
  - `build-pipeline.yml`
  - `reusable-build.yml`
  - `create-release.yml`
- Lighthouse job remains conditionally active via secret checks to avoid hard failures on repos that do not use Lighthouse credentials.

## 7) Preview theme upload fix

- Updated `src/workflows/preview/reusable-share-theme.yml`:
  - Added `actions/checkout@v4` before `shopify theme share`.
  - Added repository root validation (`layout/theme.liquid`) to fail fast on misconfigured runs.
- This prevents empty/404 preview themes caused by sharing from an empty runner workspace.

## 8) Multi-store downstream trigger hardening

- Updated `src/workflows/multi/stores-to-root.yml`:
  - Added `workflow_dispatch` trigger support.
  - Made commit-message gate push-only, so dispatch runs are not incorrectly skipped.
- Updated `src/workflows/multi/main-to-staging-stores.yml`:
  - Added `actions: write` permission.
  - After successful auto-merge to each `staging-<alias>`, explicitly triggers `Stores to Root` via `gh workflow run --ref staging-<alias>`.
- Added deterministic ordering in `main-to-staging-stores.yml`:
  - waits for `Stores to Root` completion on each `staging-<alias>`
  - triggers `PR to Live` only after `Stores to Root` succeeds
- Updated `src/workflows/multi/pr-to-live.yml`:
  - Added `workflow_dispatch` support.
  - Added dual event handling for alias extraction (`workflow_run` and `workflow_dispatch`).
- Kept `PR to Live` sequencing through `Stores to Root` completion to avoid opening deploy PRs before root sync commits land.
- This avoids missing chains while preserving correct run order (`stores-to-root` first, `pr-to-live` second).

## 9) Version bump exclusion hardening for store backports

- Updated `src/workflows/single/nightly-hotfix.yml` commit filtering to exclude:
  - `[skip-store-sync]`
  - `[stores-to-root]`
  - `[root-to-stores]`
  - commits associated with PRs whose source branch is `staging-*` (queried by commit SHA)
- Added fail-safe behavior: commits with missing PR metadata are skipped from bump candidates and logged.
- This prevents `staging-<store> -> main` sync/backport activity from being treated as hotfix input even when merge message formats differ.

## 10) Deploy PR body links for store branches

- Updated `src/workflows/multi/pr-to-live.yml` to resolve the store domain from `climaybe.config.json` (`stores[alias]`).
- Hardened store domain parsing to strip protocol/path segments before URL generation.
- Added support for store-scoped secrets in `pr-to-live.yml`:
  - `SHOPIFY_STORE_URL_<ALIAS>`
  - `SHOPIFY_THEME_ACCESS_TOKEN_<ALIAS>`
  - Alias transformation: uppercase + hyphen to underscore.
- PR body for `staging-<alias> -> live-<alias>` now targets staging/non-live themes:
  - resolves a non-main theme ID via `shopify theme list --json` when possible
  - prioritizes exact branch naming (`<repo>/<staging-branch>`) to avoid generic staging themes
  - includes staging-theme-specific `Customize URL` and `Preview URL`
  - no generic fallback: if branch-specific staging theme is not found, PR body includes a clear warning instead of live/admin links

## 11) Store URL normalization hardening

- Updated `src/lib/prompts.js` `normalizeDomain()` to sanitize user input by stripping:
  - `http://` / `https://`
  - path segments after the host
  - whitespace
- Added strict Shopify domain validation (`<subdomain>.myshopify.com`) at prompt-time.
- This prevents malformed values like `*.myshopify.com/.myshopify.com` from entering `package.json` config.

## 12) Version tag collision guard

- Updated `src/workflows/shared/version-bump.yml` to avoid duplicate tag failures.
- Workflow now:
  - reuses existing tags when found on remote/local
  - creates a new tag only when missing
  - pushes `HEAD` and only pushes tag when a new tag is created

## 13) Preview secret fallback hardening

- Updated preview workflows to support scoped secrets without requiring defaults:
  - `pr-update.yml` resolves default alias from `package.json` and validates scoped/default credential fallback.
  - `reusable-share-theme.yml`, `reusable-rename-theme.yml`, and `reusable-comment-on-pr.yml` now accept `store_alias_secret`.
  - Secret resolution order: `SHOPIFY_*_<ALIAS>` first, then default `SHOPIFY_*`.
- Hardened reusable secret passing:
  - `pr-update.yml` now resolves scoped/default secrets once and passes them explicitly to called reusable workflows.
  - Reusable preview workflows now consume mapped `workflow_call` secrets directly, avoiding runtime dynamic secret lookup gaps.
  - Fixed job dependency graph so `rename-theme` and `comment-on-pr` can safely access resolved alias outputs from `validate-environment`.

## 14) Init prompt defaults: preview and build workflows

- `Enable preview + cleanup workflows?` now defaults to **yes** (was no).
- `Enable build + Lighthouse workflows?` now defaults to **yes** (was no).
- Users can still press `n` to opt out; hitting Enter accepts the default and enables both packages.

## 15) climaybe: npm publish in Release version only

- **Release version** (`.github/workflows/release-version.yml`): semantic-release now publishes to npm in the same job as the version bump (`@semantic-release/npm` with default `npmPublish`, plus `publishConfig.provenance` / `access` in `package.json`). Uses `registry-url` and `id-token: write` for [Trusted Publisher](https://docs.npmjs.com/trusted-publishers) / provenance; installs `npm@^11.5.1` before `npm ci` because OIDC publish requires npm CLI ≥ 11.5.1.
- **Verify release tag** (`.github/workflows/verify-release-tag.yml`, formerly `release.yml`): no `npm publish` on tag push; runs tests and verifies the tag matches `package.json`.

## 16) version-bump: multiline AI changelog in annotated tag

- **Problem:** Passing `inputs.changelog` into the shell via `CHANGELOG="${{ inputs.changelog }}"` expanded multiline markdown into the script body. Newlines broke the assignment; lines starting with `-` ran as commands; stray tokens (e.g. a heading word) could invoke bogus binaries (`markdown: command not found`).
- **Fix:** Set `env: CHANGELOG: ${{ inputs.changelog }}` on the commit/tag step and pipe the message into `git tag -a "$NEW_VERSION" -F -` so the annotation is read from stdin. Empty changelog still uses `git tag -m "Release …"`.

## 17) Preview cleanup: actionable job summaries

- Updated `reusable-cleanup-themes.yml` to write a clear **Job Summary** including PR number, selected store alias (default vs scoped), store host (best-effort), total themes found, matched themes for `PR<number>`, and deleted count.
- Stopped swallowing CLI errors (previously `2>/dev/null`) so failures show actionable stderr snippets in both logs and the job summary.
- Added reusable outputs for diagnosis and chaining:
  - `matched_count`, `matched_themes`, `skipped_reason`, `store_hint`
- Updated `pr-close.yml` PR comment to include the resolved store alias.

## 18) Preview themes: multi-store matrix, orphan cleanup, stricter `-PR` matching

- **`pr-update.yml` / `pr-close.yml`:** If `climaybe.config.json` has **multiple** stores and the PR base is **not** `staging-<alias>` or `live-<alias>`, preview **publish** and **cleanup** run in a **matrix over all stores**; `pr-update` posts one comment with links per store (via `preview-fragment-*` artifacts). Staging/live base PRs still target a single store.
- **`reusable-publish-pr-preview-store.yml`:** Share + rename + fragment upload per store (replaces matrix-chaining `share` → `rename`, which cannot pass outputs per leg reliably).
- **`reusable-cleanup-themes.yml`:** `cleanup_mode: by_pr` matches theme names ending with `-PR{padded}` only; `cleanup_mode: orphan_pr` deletes `-PR<n>` themes when PR `n` is not in the open list (`gh pr list`, limit 1000). Optional `result_artifact_prefix` uploads deleted counts for `pr-close` fan-in.
- **`cleanup-orphan-preview-themes.yml`:** Weekly + manual orphan cleanup per configured store.

## 19) Optional Liquid performance profiling workflows package

- Added `init` prompt: `Enable Liquid performance profiling workflows?` (default: yes).
- Persisted selection in `climaybe.config.json` via `profile_workflows` flag.
- Updated workflow scaffolding so `update` and `add-store` preserve this flag.
- Added optional template workflows under `src/workflows/profile`:
  - `liquid-performance.yml` — gate job on `main` push; checks for required secrets.
  - `reusable-liquid-profile.yml` — reusable workflow: shares a preview theme, measures TTFB for index/collection/product/cart templates (4 iterations each), reports average of last 3 (first is warm-up), cleans up preview theme.
- Report is posted to GitHub Actions job summary as a markdown table.
- Workflow skips gracefully when `SHOPIFY_STORE_URL` or `SHOPIFY_THEME_ACCESS_TOKEN` secrets are missing.
- Preview theme is always cleaned up via `shopify theme delete` in an `if: always()` step.

## 20) Lighthouse: Dev Dashboard client credentials (post–Admin custom apps)

- Shopify no longer allows creating new Admin “Develop apps” / custom apps (Jan 2026+). Lighthouse auth should use a **Dev Dashboard** app:
  - Create app → scopes `read_products` + `write_themes` → install on the CI store → copy client ID/secret.
- **`build-pipeline.yml`:** Passes `client_id` / `client_secret` to `shopify/lighthouse-ci-action@v1`; still accepts legacy `access_token`. Gate accepts either pair of client credentials **or** `SHOP_ACCESS_TOKEN`.
- **`github-secrets.js` / init prompts:** Prompt for `SHOP_CLIENT_ID` + `SHOP_CLIENT_SECRET` (and optional legacy `SHOP_ACCESS_TOKEN`). Multi-store Lighthouse credentials stay repo-level (Lighthouse only runs on `staging` against `SHOPIFY_STORE_URL`).

## 21) Preview: development themes + Trafo/client credentials + `/redeploy`

- PR previews use `shopify theme push --development --development-context climaybe-pr-<n>[-alias]` (hidden from Online Store → Themes; reused per PR).
- Auth prefers `SHOP_CLIENT_ID` + `SHOP_CLIENT_SECRET` (agency Dev Dashboard app such as Trafo); legacy Theme Access / Admin tokens still work.
- `SHOP_PASSWORD` remains a manual secret (Admin API does not expose storefront passwords).
- **`pr-preview-redeploy.yml`:** PR comment `/redeploy` (owner/member/collaborator) re-pushes and updates the preview comment — covers ~7-day development-theme inactivity.
- Cleanup matches `climaybe-pr-<n>` and legacy `-PR{padded}` names on PR close / orphan cleanup.

## 22) Preview: unpublished themes instead of development themes

- **Why:** Shopify's storefront answers `?preview_theme_id=<development theme>` with HTTP 422 "Theme cannot be previewed because it's missing one of these required files…" on a share of requests, even when the theme is complete. The editor link was not affected.
- **`pr-update.yml` / `reusable-publish-pr-preview-store.yml`:** PR previews are pushed as an **unpublished** theme named `climaybe-pr-<n>[-<alias>]` (default; no option). One theme per PR and store: the workflow looks the theme up by exact name (`shopify theme list`, role `unpublished`) and pushes to its id (`--theme <id>`); it creates it with `--unpublished --theme <name>` only when none exists.
- **Trade-off:** unpublished themes **count against the store's theme limit** and **show in Online Store → Themes**; development themes did neither. If a push fails because the store is full, delete unused themes. Unpublished themes do not expire, so `/redeploy` is now only needed to push without a new commit.
- **`reusable-cleanup-themes.yml`:** deletes only roles `unpublished` and `development` (the latter covers leftover development previews from older climaybe versions with the same names). `main`/`live` and other roles are never touched.
- **`reusable-liquid-profile.yml`:** still uses a development theme (it is deleted at the end of the run), but each profiling request retries up to 5 times on HTTP 422 with the "Theme cannot be previewed" body, so the timings are not taken from Shopify's error page.

## 23) Shopify token request: show Shopify's status and error body

- **Problem:** The client-credentials token request used `curl -f`, which drops Shopify's answer. A refused request logged only `curl: (22) ... error: 400` followed by "Missing Shopify auth", although the secrets were set.
- **Fix:** `resolve_shopify_cli_token` (in `pr-update.yml`, `reusable-publish-pr-preview-store.yml`, `reusable-cleanup-themes.yml`, `reusable-liquid-profile.yml`) sends `Accept: application/json` and reads the HTTP status and body separately. When Shopify refuses the request, the job log and step summary show the HTTP status, Shopify's `x-request-id` header (no other header) and Shopify's error body (an HTML error page is reduced to text without `<style>`/`<script>` blocks first; cut to 500 characters, with `access_token`, `refresh_token`, `client_secret`, `client_id` values and the secrets themselves redacted). The body of a 2xx answer is never printed. "Missing Shopify auth" is only used when no credential is set; a refused request does not fall back to the legacy token.
- **Cleanup:** `reusable-cleanup-themes.yml` reports a refused request as an error (`skipped_reason=token_request_failed`, job fails) instead of "Skipped: missing Shopify secrets".

## Why these changes were made

- Prevent recurring CI failures caused by unsafe output interpolation and shell parsing edge cases.
- Improve fallback resilience when AI providers return unexpected payloads.
- Make release/tag workflow behavior more transparent and easier to debug.
- Align Lighthouse CI with Shopify’s Dev Dashboard custom-app flow after Admin Develop apps went away.
- Keep PR previews out of the merchant theme library and refresh them without Theme Access pollution.
