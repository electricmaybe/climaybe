# Voldt staging merge

## Install (future release only)

Keep the Voldt hold in place. This build ships no verified policy and no live
writer. No repository variable can override those interlocks.

1. Obtain explicit Voldt hold clearance. Independently confirm that GitHub user
   `efekurnaz` belongs to Efe and pin the immutable User node ID in reviewed
   default-branch policy. Review permissions and verify the automation identity
   has no bypass rights. Use no personal token.
2. Select a nonempty list of trusted head checks by exact name and GitHub App
   node ID. Verify their producers cannot be impersonated by PR workflows.
   Inventory all required checks, status contexts, rulesets and protections for
   staging. Verify these requirements on each attempt and block on unknowns.
   The policy accepts `efeId`, `holdCleared`, `checks` and `requiredChecks`.
   Both lists use `{name, appId}`. Unsupported requirements block activation.
3. Require a reviewed server-side implementation of `guardedSquash`. It must
   atomically enforce PR identity, staging target, base and head SHAs, current
   approval, holds, checks and all repository rules at the write. It must
   squash exactly once and return the resulting commit OID. GitHub's
   [merge endpoint](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request)
   accepts a head SHA but lacks an expected base ref. A second read alone
   cannot close that race. Keep the writer absent until enforcement is proven.
4. Only after separate release approval, set `voldt_staging_merge` to boolean
   `true` in the multi-store `climaybe.config.json` with origin
   `electricmaybe/voldt`. Run `climaybe update-workflows`, review the diff,
   and install via the trusted default branch. The repository variable
   `VOLDT_STAGING_MERGE` must equal `enabled` for the job to start.

A scheduled sweep checks open staging PRs every 15 minutes, serially. Any label,
incomplete connection, non-successful check, or unverified review blocks merging.
A force push or retarget requires renewed approval. Verification checks that the
single-parent squash is the staging tip. Investigate verification failures
manually before resuming. No branch is deleted or draft marked ready.

## Rollback

Disable the workflow, cancel outstanding runs and unset `VOLDT_STAGING_MERGE`.
Remove the config opt-in, regenerate workflows and review removal of the
managed file. Audit staging for in-flight merges. Revert any unwanted squash
through a separately reviewed PR.
