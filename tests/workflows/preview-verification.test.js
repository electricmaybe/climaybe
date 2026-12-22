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
  return { calls, result: verify(fetch, start, sha, '42', domains) };
}

it('checks the exact revision in a separate anonymous job with an origin-scoped cookie jar', async () => {
  assert.deepEqual(job.permissions, {});
  assert.doesNotMatch(JSON.stringify(job), /secrets\.|checkout|console\./);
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
