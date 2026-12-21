# Voldt staging merge

## Install (future release only)

Keep the Voldt hold in place. This build ships no verified policy and no live
writer. No repository variable can override those interlocks.

1. Obtain explicit Voldt hold clearance. Independently confirm that GitHub user
   `efekurnaz` belongs to Efe and pin the immutable User node ID in reviewed
   default-branch policy. Review permissions and verify the automation identity
   has no bypass rights. Use no personal token.
2. Pin the numeric Voldt repository ID (`repositoryId`), GitHub Actions App
   node ID (`appId`), and a reviewed full Voldt commit SHA (`reviewedRevision`)
   alongside `efeId` and `holdCleared`. Inspect both `build-pipeline.yml` and
   `reusable-build.yml` at that revision, including Voldt's custom unit tests.
   Re-review source changes before updating the pin. Review Actions read access
   before activation. It is absent from the disabled template.
   Inventory staging rules, including `requiredChecks` entries with `name` and
   `appId`. Unsupported requirements block activation.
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

## Build evidence

The scheduled sweep would check open staging PRs serially every 15 minutes.
Only Build Pipeline (205929168) push runs linked to this repository, PR,
branch and head qualify. Both workflow blobs must match the reviewed revision.
The newest run's latest attempt must contain successful `build / build` and
`unit-tests` jobs linked to the corresponding GitHub checks. Missing linkage,
incomplete pages, partial reruns and mismatched producers block merging.
Unrelated completed neutral checks supply no evidence and do not veto the build.
Two-store PR Update results and skipped uploads cannot establish Euro preview.
If Euro preview is required, keep the gate closed until it has a verified producer.

Any label, incomplete connection or unverified review blocks merging.
A force push or retarget requires renewed approval. Verification checks that the
single-parent squash is the staging tip. Investigate verification failures
manually before resuming. No branch is deleted or draft marked ready.

## Rollback

Disable the workflow, cancel outstanding runs and unset `VOLDT_STAGING_MERGE`.
Remove the config opt-in, regenerate workflows and review removal of the
managed file. Audit staging for in-flight merges. Revert any unwanted squash
through a separately reviewed PR.
