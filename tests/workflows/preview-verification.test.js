import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

const workflow = yaml.load(readFileSync('src/workflows/preview/reusable-comment-on-pr.yml', 'utf8'));
const job = workflow.jobs.verify;
const script = job.steps.find(s => s.id === 'verify').run;
const code = script.slice(script.indexOf('async function verifyPreview'), script.indexOf('async function checkStores'));
const verify = new Function(code + 'return verifyPreview;')();
const sha = 'a'.repeat(40);
const start = 'https://store.example/?preview_theme_id=42';
const target = 'https://shop.example/?preview_theme_id=42';
const proof = `<!-- climaybe-revision:${sha}:42 -->`;

function check(responses, domains = ['shop.example']) {
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push({ url, ...opts });
    const { status = 200, location, cookie, html = proof } = responses.shift();
    const headers = new Headers();
    if (location) headers.set('location', location);
    if (cookie) headers.append('set-cookie', cookie);
    return { status, url, headers, text: () => html };
  };
  return { calls, result: verify(fetch, start, sha, '42', domains, { deadline: Infinity }) };
}

it('checks the exact revision in a separate anonymous job with an origin-scoped cookie jar', async () => {
  assert.deepEqual(job.permissions, {});
  assert.doesNotMatch(JSON.stringify(job), /secrets\.|checkout/);
  assert.equal(script.match(/console\./g).length, 1);
  for (let i = 0; i < 2; i++) {
    const { calls, result } = check([
      { status: 301, location: target, cookie: '_shopify_essential=initial; Secure' },
      { status: 302, location: '/', cookie: '_shopify_essential=fixture; Path=/; Secure; HttpOnly' },
      {},
    ]);
    assert.equal(await result, 'verified');
    assert.deepEqual(calls.map(c => c.headers), [{}, {}, { cookie: '_shopify_essential=fixture' }]);
    assert.ok(calls.every(c => c.credentials === 'omit' && c.redirect === 'manual'));
  }
});

it('refuses foreign cookie domains and keeps the preview cookie on the issuing origin', async () => {
  const { calls, result } = check([
    { status: 301, location: target },
    { status: 302, location: '/', cookie: '_shopify_essential=fixture; Domain=example' },
    { status: 302, location: 'https://store.example/', cookie: '_shopify_essential=fixture' },
    { html: 'missing' },
  ]);
  assert.equal(await result, 'proof');
  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => !c.headers.cookie));
});

it('distinguishes a password page from wrong or missing proof', async () => {
  for (const [html, expected] of [
    [proof.replace(':42', ':43'), 'theme'], [proof.replace(sha, 'b'.repeat(40)), 'revision'],
    [proof + proof, 'proof'], ['missing', 'proof'], ['<form action="/password">' + proof, 'password'],
  ]) assert.equal(await check([{ html }]).result, expected);
  assert.equal(await check([{ status: 302, location: '/password' }]).result, 'password');
});

it('rejects unsafe hops and loops before fetching them and caps the redirect count', async () => {
  for (const location of ['https://shop.example.invalid/', 'http://shop.example/', 'https://user@shop.example/',
    'https://shop.example:444/', start, '/?preview_theme_id=43']) {
    const { calls, result } = check([{ status: 301, location: target }, { status: 302, location }]);
    assert.equal(await result, 'unreachable');
    assert.equal(calls.length, 2);
  }
  const { calls, result } = check(Array.from({ length: 10 }, (_, i) => ({ status: 302, location: '/go' + i })));
  assert.equal(await result, 'unreachable');
  assert.equal(calls.length, 6);
  assert.equal(await check([{ status: 301, location: target }, {}], []).result, 'unreachable');
});

// Exercise the workflow's fragment handling, concurrent checks and output together.
async function runChecks(respond, aliases = ['one']) {
  const calls = [];
  const logs = [];
  const timers = [];
  let now = 0;
  let output;
  const url = new URL(start);
  const fragment = { store_host: url.hostname, theme_id: url.searchParams.get('preview_theme_id') };
  const fs = {
    existsSync: () => true,
    readFileSync: () => JSON.stringify(fragment),
    appendFileSync: (_, line) => { output = JSON.parse(line.slice('checks='.length)); },
  };
  const env = { SHA: sha, SITES: JSON.stringify(Object.fromEntries(aliases.map(a => [a, []]))) };
  const fetch = async (url, opts) => {
    calls.push({ url, ...opts, now });
    const { html = proof, status = 200, headers = {}, elapsed = 0 } = respond(calls.length);
    now += elapsed;
    return { url, status, headers: new Headers(headers), text: () => html };
  };
  const run = new Function('fs', 'process', 'fetch', 'console', 'performance', 'setTimeout', 'AbortSignal',
    script.slice(script.indexOf('async function verifyPreview'), script.indexOf('checkStores().catch')) +
    'return checkStores();');
  const done = run(fs, { env }, fetch, { log: line => logs.push(line) }, { now: () => now },
    (resolve, ms) => timers.push({ resolve, at: now + ms }), { timeout: ms => ms });
  // Drain promise continuations before advancing to the next scheduled wakeup.
  for (;;) {
    await new Promise(resolve => setImmediate(resolve));
    if (!timers.length) break;
    now = Math.min(...timers.map(t => t.at));
    assert.ok(now <= 90000);
    for (const timer of timers.filter(t => t.at === now)) {
      timers.splice(timers.indexOf(timer), 1);
      timer.resolve();
    }
  }
  await done;
  return { calls, logs, output };
}

it('starts fresh after a stale page and stops on the first verified response', async () => {
  const { calls, logs, output } = await runChecks(n => [
    { status: 302, headers: { location: '/old', 'set-cookie': 'preview_theme=private; Path=/' } },
    { html: 'old page' },
    {},
  ][n - 1]);
  assert.deepEqual(output, { one: 'verified' });
  assert.deepEqual(calls.map(c => c.headers), [{}, { cookie: 'preview_theme=private' }, {}]);
  assert.equal(calls[2].url, start);
  assert.deepEqual(logs, [
    'store=one attempt=1 result=proof status=200',
    'store=one attempt=2 result=verified status=200',
  ]);
});

it('reports the last failure when no further attempt fits in 90 seconds', async () => {
  const { calls, logs, output } = await runChecks(n => {
    if (n === 1) return { status: 503 };
    if (n === 9) return { html: proof.replace(sha, 'b'.repeat(40)) };
    return { html: proof.replace(' -->', '1 -->') };
  });
  assert.deepEqual(calls.map(c => c.now), Array.from({ length: 9 }, (_, i) => i * 10000));
  assert.equal(calls.at(-1).signal, 10000);
  assert.equal(logs[0], 'store=one attempt=1 result=unreachable status=503');
  assert.equal(logs[1], 'store=one attempt=2 result=theme status=200');
  assert.deepEqual(output, { one: 'revision' });
});

it('counts request time against the deadline and caps the final redirect', async () => {
  const { calls, output } = await runChecks(n => {
    if (n <= 4) return { html: 'stale', elapsed: 11000 };
    if (n === 5) return { status: 302, headers: { location: '/next' }, elapsed: 4000 };
    throw new Error('private network details');
  });
  assert.deepEqual(calls.map(c => c.signal), [15000, 15000, 15000, 15000, 6000, 2000]);
  assert.deepEqual(output, { one: 'unreachable' });
});

it('stops immediately on a password page', async () => {
  const { calls, output } = await runChecks(() => ({ html: 'template-password' }));
  assert.equal(calls.length, 1);
  assert.deepEqual(output, { one: 'password' });
});

it('checks stores concurrently and retries only the stale store', async () => {
  const { calls, output } = await runChecks(n =>
    n === 1 ? { html: proof.replace(sha, 'b'.repeat(40)) } : {}, ['one', 'two']);
  assert.deepEqual(calls.map(c => c.now), [0, 0, 10000]);
  assert.deepEqual(output, { one: 'verified', two: 'verified' });
});
