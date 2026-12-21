import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import assert from 'node:assert/strict';

const workflow = readFileSync(new URL('../../src/workflows/multi/voldt-staging-merge.yml', import.meta.url), 'utf8');
const script = workflow.split("<<'NODE'\n")[1].split('\n          NODE')[0];
const { eligible, reconcile } = Function(script.split('// Release interlock')[0] + 'return { eligible, reconcile }')();
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const merged = 'c'.repeat(40);
const repo = 'electricmaybe/voldt';
const policy = {
  holdCleared: true, efeId: 'user-id',
  checks: [{ name: 'preview', appId: 'trusted' }],
  requiredChecks: [{ name: 'lint', appId: 'ci' }],
};
const connection = (...nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
const check = (name, id) => ({
  __typename: 'CheckRun', name, checkSuite: { app: { id } }, status: 'COMPLETED', conclusion: 'SUCCESS',
});
function fixture() {
  return {
    id: 'pr', state: 'OPEN', isDraft: false, baseRefName: 'staging', headRefName: 'feature',
    baseRefOid: base, headRefOid: head, baseRepository: { nameWithOwner: repo }, headRepository: { nameWithOwner: repo },
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
    labels: { totalCount: 0 }, reviewThreads: connection({ isResolved: true }),
    timelineItems: { nodes: [] },
    latestOpinionatedReviews: connection({
      submittedAt: "2026-01-01T10:00:00Z",
      author: { login: 'efekurnaz', id: policy.efeId }, state: 'APPROVED', commit: { oid: head },
    }),
    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: {
      state: 'SUCCESS', contexts: connection(check('preview', 'trusted'), check('lint', 'ci')),
    } } }] },
  };
}
const checks = pr => pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes;
const review = pr => pr.latestOpinionatedReviews.nodes[0];

it('ships disabled with trusted scheduled code and read-only permissions', async () => {
  assert.match(workflow, /github.repository == 'electricmaybe\/voldt' && vars.VOLDT_STAGING_MERGE == 'enabled'/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.doesNotMatch(workflow, /checkout|pull_request_target|: write|secrets\.|--admin|delete-branch/);
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  await assert.rejects(new AsyncFunction('fetch', script)(assert.fail), /merges disabled/);
});

for (const branch of ['main', 'staging-euro', 'live', 'live-euro']) {
  it('rejects ' + branch + ' on either side', () => {
    for (const field of ['baseRefName', 'headRefName']) {
      assert.equal(eligible({ ...fixture(), [field]: branch }, policy), false);
    }
  });
}

for (const [reason, change] of Object.entries({
  'VOL-217 #443': p => { p.isDraft = true; checks(p)[0].conclusion = 'ACTION_REQUIRED'; },
  draft: p => p.isDraft = true,
  closed: p => p.state = 'CLOSED',
  fork: p => p.headRepository.nameWithOwner = 'fork/voldt',
  customer: p => p.baseRepository.nameWithOwner = 'electricmaybe/other',
  hold: p => p.labels.totalCount++,
  conflict: p => p.mergeable = 'CONFLICTING',
  unknown: p => p.mergeStateStatus = 'UNKNOWN',
  blocked: p => p.mergeStateStatus = 'BLOCKED',
  'missing decision': p => p.reviewDecision = null,
  unresolved: p => p.reviewThreads.nodes[0].isResolved = false,
  incomplete: p => p.reviewThreads.pageInfo.hasNextPage = true,
  'changes requested': p => p.latestOpinionatedReviews.nodes.push({ author: { id: 'other' }, state: 'CHANGES_REQUESTED' }),
  dismissal: p => review(p).state = 'DISMISSED',
  impersonation: p => review(p).author.id = 'different',
  renamed: p => review(p).author.login = 'different',
  'force push back to approved SHA': p => p.timelineItems.nodes.push({ createdAt: '2026-01-01T11:00:00Z' }),
  'previous head': p => review(p).commit.oid = base,
  'missing approval': p => p.latestOpinionatedReviews.nodes = [],
  'stale checks': p => p.commits.nodes[0].commit.oid = base,
  'missing required check': p => checks(p).pop(),
  'missing preview': p => checks(p).shift(),
  spoof: p => checks(p)[0].checkSuite.app.id = 'other',
  duplicate: p => checks(p).push(check('preview', 'trusted')),
  pending: p => checks(p)[0].status = 'IN_PROGRESS',
  'pending status': p => checks(p).push({ __typename: 'StatusContext', state: 'PENDING' }),
})) {
  it('rejects ' + reason, () => {
    const pr = fixture();
    change(pr);
    assert.equal(eligible(pr, policy), false);
  });
}

for (const conclusion of ['SKIPPED', 'ACTION_REQUIRED', 'FAILURE', 'STALE', 'CANCELLED', 'NEUTRAL', null]) {
  it('rejects check conclusion ' + conclusion, () => {
    const pr = fixture();
    checks(pr)[0].conclusion = conclusion;
    assert.equal(eligible(pr, policy), false);
  });
}

it('fails closed without verified policy, writer, or trusted checks', async () => {
  for (const override of [{ holdCleared: false }, { efeId: null }, { checks: [] }, { requiredChecks: null }]) {
    assert.equal(eligible(fixture(), { ...policy, ...override }), false);
  }
  await reconcile(443, fixture, policy, null);
});

for (const change of [
  p => p.baseRefName = 'main',
  p => p.baseRefOid = merged,
  p => review(p).state = 'DISMISSED',
  p => checks(p)[0].conclusion = 'FAILURE',
  p => p.headRefOid = review(p).commit.oid = p.commits.nodes[0].commit.oid = merged,
]) {
  it('rechecks before writing: ' + change, async () => {
    const second = fixture();
    change(second);
    const reads = [fixture(), second];
    await reconcile(443, () => reads.shift(), policy, assert.fail);
    assert.equal(reads.length, 0);
  });
}

// Simulate a server that compares both refs and policy atomically with the write.
function server(pr, race = () => {}) {
  const writes = [];
  const run = () => reconcile(443, () => structuredClone(pr), policy, request => {
    race(pr);
    if (request.base !== pr.baseRefName || request.expectedHead !== pr.headRefOid ||
        request.expectedBase !== pr.baseRefOid || !eligible(pr, request.policy)) throw Error('guard refused');
    writes.push(request);
    pr.state = 'MERGED';
    pr.baseRef = { target: { oid: merged } };
    pr.mergeCommit = { oid: merged, parents: { totalCount: 1, nodes: [{ oid: base }] } };
    return { oid: merged };
  });
  return { writes, run };
}

for (const last of ['approval', 'checks', 'ready']) {
  it('squashes once with ' + last + ' last and repeated reconciliation', async () => {
    const pr = fixture();
    const { run, writes } = server(pr);
    if (last === 'approval') review(pr).state = 'DISMISSED';
    if (last === 'checks') checks(pr)[0].status = 'QUEUED';
    if (last === 'ready') pr.isDraft = true;
    await run();
    assert.equal(writes.length, 0);
    Object.assign(pr, fixture());
    await run();
    await run();
    assert.deepEqual(writes, [{ repo, number: 443, method: 'squash', expectedBase: base,
      expectedHead: head, base: 'staging', pullRequestId: 'pr', policy }]);
  });
}

it('refuses retarget, withdrawal and push after the final read', async () => {
  for (const race of [p => p.baseRefName = 'main', p => review(p).state = 'DISMISSED', p => p.headRefOid = merged]) {
    const { run, writes } = server(fixture(), race);
    await assert.rejects(run(), /guard refused/);
    assert.equal(writes.length, 0);
  }
});

it('reports a squash absent from staging', async () => {
  await assert.rejects(reconcile(443, fixture, policy, () => ({ oid: merged })), /Unverified/);
});
