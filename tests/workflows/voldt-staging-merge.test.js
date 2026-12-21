import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import assert from 'node:assert/strict';

const workflow = readFileSync(new URL('../../src/workflows/multi/voldt-staging-merge.yml', import.meta.url), 'utf8');
const script = workflow.split("<<'NODE'\n")[1].split('\n          NODE')[0];
const { eligible, reconcile, readBuild } = Function(script.split('// Release interlock')[0] + 'return { eligible, reconcile, readBuild }')();
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const merged = 'c'.repeat(40);
const repo = 'electricmaybe/voldt';
const policy = {
  holdCleared: true, efeId: 'user-id',
  repositoryId: 123, appId: 'trusted', reviewedRevision: 'd'.repeat(40),
  requiredChecks: [{ name: 'unit-tests', appId: 'trusted' }],
};
const connection = (...nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
const names = ['build / build', 'unit-tests'];
const jobUrl = name => 'https://github.com/' + repo + '/actions/runs/50/job/' + (names.indexOf(name) + 10);
const check = name => ({
  __typename: 'CheckRun', name, detailsUrl: jobUrl(name), status: 'COMPLETED', conclusion: 'SUCCESS',
  checkSuite: { app: { id: 'trusted' }, workflowRun: { id: 'run', runAttempt: 2, workflow: { databaseId: 205929168 } } },
});
const caller = '.github/workflows/build-pipeline.yml';
const reusable = '.github/workflows/reusable-build.yml';
function build() {
  const repository = { full_name: repo, id: 123 };
  const success = { status: 'completed', conclusion: 'success', head_sha: head, run_attempt: 2 };
  const run = {
    ...success, id: 50, node_id: 'run', workflow_id: 205929168, run_number: 4, name: 'Build Pipeline',
    path: caller, event: 'push', head_branch: 'feature', repository, head_repository: { ...repository },
    pull_requests: [{ number: 443, head: { sha: head, ref: 'feature', repo: { id: 123 } },
      base: { ref: 'staging', repo: { id: 123 } } }],
  };
  const files = {};
  for (const path of [caller, reusable]) {
    const file = { type: 'file', path, sha: path === caller ? base : merged };
    files[path] = { reviewed: file, head: { ...file } };
  }
  return {
    revision: policy.reviewedRevision, files, runs: { total_count: 1, workflow_runs: [run] },
    attempt: { total_count: 2, jobs: names.map(name => ({ ...success, name, run_id: 50, html_url: jobUrl(name) })) },
  };
}
function fixture() {
  return {
    id: 'pr', number: 443, build: build(), state: 'OPEN', isDraft: false, baseRefName: 'staging', headRefName: 'feature',
    baseRefOid: base, headRefOid: head, baseRepository: { nameWithOwner: repo }, headRepository: { nameWithOwner: repo },
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
    labels: { totalCount: 0 }, reviewThreads: connection({ isResolved: true }),
    timelineItems: { nodes: [] },
    latestOpinionatedReviews: connection({
      submittedAt: "2026-01-01T10:00:00Z",
      author: { login: 'efekurnaz', id: policy.efeId }, state: 'APPROVED', commit: { oid: head },
    }),
    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: {
      state: 'SUCCESS', contexts: connection(...names.map(check)),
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
  'VOL-217 #443': p => { p.isDraft = true; checks(p).push({ ...check('PR Update'), conclusion: 'ACTION_REQUIRED' }); },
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
  'missing build': p => checks(p).shift(),
  spoof: p => checks(p)[0].checkSuite.app.id = 'other',
  duplicate: p => checks(p).push(check(names[0])),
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
  for (const override of [{ holdCleared: false }, { efeId: null }, { appId: null }, { reviewedRevision: 'main' }, { requiredChecks: null }]) {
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

it('loads source pairs and jobs for the newest attempt even if runs arrive out of order', async () => {
  const pr = fixture();
  const { runs, files, attempt } = pr.build;
  runs.workflow_runs.unshift({ ...runs.workflow_runs[0], id: 49, run_number: 3, run_attempt: 8 });
  runs.total_count++;
  const responses = new Map([
    ['actions/workflows/205929168/runs?per_page=100&event=push&head_sha=' + head + '&branch=feature', runs],
    ['actions/runs/50/attempts/2/jobs?per_page=100', attempt],
  ]);
  for (const path of [caller, reusable]) {
    responses.set('contents/' + path + '?ref=' + head, files[path].head);
    responses.set('contents/' + path + '?ref=' + policy.reviewedRevision, files[path].reviewed);
  }
  pr.build = await readBuild(pr, policy.reviewedRevision, url => {
    assert.ok(url.startsWith('repos/electricmaybe/voldt/'));
    const key = url.slice('repos/electricmaybe/voldt/'.length);
    const response = responses.get(key);
    assert.ok(responses.delete(key), url);
    return response;
  });
  assert.equal(responses.size, 0);
  assert.equal(eligible(pr, policy), true);
});

for (const [reason, change] of Object.entries({
  'same app and job names from another workflow': (p, r) => r.workflow_id++,
  'same app and name on a foreign check suite': p => checks(p)[1].checkSuite.workflowRun.workflow.databaseId++,
  'another run of the right workflow': p => checks(p)[0].checkSuite.workflowRun.id = 'different',
  'another workflow path': (p, r) => r.path = '.github/workflows/pr-update.yml',
  'renamed workflow': (p, r) => r.name = 'PR Update',
  'unreviewed revision': p => p.build.revision = head,
  'modified caller': p => p.build.files[caller].head.sha = head,
  'modified reusable build': p => p.build.files[reusable].head.sha = head,
  'unavailable source': p => delete p.build.files[caller],
  'wrong event': (p, r) => r.event = 'pull_request',
  'wrong repository': (p, r) => r.repository.full_name = 'other/voldt',
  'different repository ID': (p, r) => r.repository.id++,
  'fork run': (p, r) => r.head_repository.full_name = 'fork/voldt',
  'different branch': (p, r) => r.head_branch = 'other',
  'previous run SHA': (p, r) => r.head_sha = base,
  'no PR linkage': (p, r) => r.pull_requests = [],
  'another PR': (p, r) => r.pull_requests[0].number++,
  'stale PR link': (p, r) => r.pull_requests[0].head.sha = base,
  'retargeted PR link': (p, r) => r.pull_requests[0].base.ref = 'main',
  'incomplete run list': p => p.build.runs.total_count++,
  'newer pending run': (p, r) => {
    p.build.runs.total_count++;
    p.build.runs.workflow_runs.push({ ...r, run_number: 5, status: 'queued' });
  },
  'failed rerun': (p, r) => r.conclusion = 'failure',
  'incomplete rerun': (p, r) => r.status = 'in_progress',
  'previous attempt check': p => checks(p)[1].checkSuite.workflowRun.runAttempt--,
  'previous attempt job': (p, r, job) => job.run_attempt--,
  'other run job': (p, r, job) => job.run_id++,
  'other job URL': (p, r, job) => job.html_url += '1',
  'stale job': (p, r, job) => job.head_sha = base,
  'skipped unit tests': (p, r, job) => job.conclusion = 'skipped',
  'unfinished unit tests': (p, r, job) => job.status = 'queued',
  'failed build': p => p.build.attempt.jobs[0].conclusion = 'failure',
  'missing unit tests': p => { p.build.attempt.jobs.pop(); p.build.attempt.total_count--; },
  'incomplete jobs page': p => p.build.attempt.total_count++,
})) {
  it('rejects ' + reason, () => {
    const pr = fixture();
    change(pr, pr.build.runs.workflow_runs[0], pr.build.attempt.jobs[1]);
    assert.equal(eligible(pr, policy), false);
  });
}

it('separates unrelated neutral checks from mandatory successful jobs', () => {
  const pr = fixture();
  checks(pr).push({ ...check('unrelated'), conclusion: 'NEUTRAL' });
  assert.equal(eligible(pr, policy), true);
  checks(pr)[1].conclusion = 'NEUTRAL';
  assert.equal(eligible(pr, policy), false);
});

it('does not infer Euro preview from two-store PR Update or skipped uploads', () => {
  const pr = fixture();
  const requireEuro = { ...policy, requiredChecks: [{ name: 'Euro preview', appId: policy.appId }] };
  checks(pr).push(check('PR Update / UK'), check('PR Update / Norway'));
  assert.equal(eligible(pr, requireEuro), false);
  checks(pr).push({ ...check('Euro preview'), conclusion: 'SKIPPED' });
  assert.equal(eligible(pr, requireEuro), false);
  assert.equal(eligible(pr, policy), false);
});
