import { describe, it } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { pickPreviewUrlFromComment } from '../../src/qa/lib/preview-url.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PREVIEW_DIR = join(ROOT, 'src', 'workflows', 'preview');
const REDEPLOY_YML = readFileSync(join(PREVIEW_DIR, 'pr-preview-redeploy.yml'), 'utf8');
const PUBLISH_YML = readFileSync(join(PREVIEW_DIR, 'reusable-publish-pr-preview-store.yml'), 'utf8');
const COMMENT_YML = readFileSync(join(PREVIEW_DIR, 'reusable-comment-on-pr.yml'), 'utf8');

const hasJq = spawnSync('jq', ['--version']).status === 0;
const hasBash = spawnSync('bash', ['--version']).status === 0;

const HEAD_SHA_A = '1111111111111111111111111111111111111111';
const HEAD_SHA_B = '2222222222222222222222222222222222222222';

function extractBlock(yml, stepName, key) {
  const lines = yml.split('\n');
  const start = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  assert.ok(start >= 0, `step not found: ${stepName}`);
  const re = new RegExp(`^\\s+${key}: \\|\\s*$`);
  const blockIdx = lines.findIndex((l, i) => i > start && re.test(l));
  assert.ok(blockIdx > start, `${key}: | not found in step ${stepName}`);
  const indent = lines[blockIdx].match(/^(\s*)/)[1].length + 2;
  const body = [];
  for (let i = blockIdx + 1; i < lines.length; i += 1) {
    const l = lines[i];
    if (l.trim() !== '' && l.match(/^(\s*)/)[1].length < indent) break;
    body.push(l.slice(indent));
  }
  return body.join('\n');
}

function extractNodeHeredoc(script) {
  const lines = script.split('\n');
  const start = lines.findIndex((l) => l.trim().startsWith("node <<'NODE'"));
  const end = lines.findIndex((l, i) => i > start && l.trim() === 'NODE');
  assert.ok(start >= 0 && end > start, 'expected a node heredoc');
  return lines.slice(start + 1, end).join('\n');
}

function parseGithubOutput(raw) {
  const out = {};
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const multi = line.match(/^([^=<]+)<<(.+)$/);
    if (multi) {
      const [, k, delim] = multi;
      const buf = [];
      for (i += 1; i < lines.length && lines[i] !== delim; i += 1) buf.push(lines[i]);
      out[k] = buf.join('\n');
      continue;
    }
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function runGithubScript(scriptSource, { github, context, env = {}, cwd }) {
  const outputs = {};
  const failed = [];
  const core = {
    setOutput: (k, v) => {
      outputs[k] = String(v);
    },
    setFailed: (msg) => {
      failed.push(String(msg));
    },
  };
  const prevCwd = process.cwd();
  const prevEnv = { ...process.env };
  const req = createRequire(import.meta.url);
  try {
    if (cwd) process.chdir(cwd);
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = String(v);
    }
    const fn = new AsyncFunction('require', 'github', 'context', 'core', scriptSource);
    await fn(req, github, context, core);
    return { outputs, failed };
  } finally {
    process.chdir(prevCwd);
    for (const k of Object.keys(process.env)) {
      if (!(k in prevEnv)) delete process.env[k];
    }
    Object.assign(process.env, prevEnv);
  }
}

describe('pr-preview-redeploy.yml contract and gates', () => {
  it('cancels duplicate /redeploy runs per PR without cancelling on unrelated comments, keeps permissions, and never touches Linear', () => {
    assert.match(REDEPLOY_YML, /concurrency:/);
    assert.match(REDEPLOY_YML, /startsWith\(github\.event\.comment\.body, '\/redeploy'\)/);
    assert.match(REDEPLOY_YML, /pr-preview-redeploy-\{0\}/);
    assert.match(REDEPLOY_YML, /pr-preview-redeploy-ignore-\{0\}/);
    assert.match(REDEPLOY_YML, /cancel-in-progress: true/);
    // Permissions stay unchanged.
    assert.match(
      REDEPLOY_YML,
      /^permissions:\n  contents: read\n  pull-requests: write\n  actions: write$/m
    );
    // Trusted config checkout uses default branch github.sha, never PR head.
    assert.match(
      REDEPLOY_YML,
      /- name: Checkout trusted repo config[\s\S]*?ref: \$\{\{ github\.sha \}\}/
    );
    // Failure status updates the same comment job cleanly.
    assert.match(REDEPLOY_YML, /if: always\(\) && needs\.prepare\.outputs\.allowed == 'true' && !cancelled\(\)/);
    // No Linear status updates from preview runner workflows.
    for (const yml of [REDEPLOY_YML, PUBLISH_YML, COMMENT_YML]) {
      assert.doesNotMatch(yml, /LINEAR_API_KEY|api\.linear\.app|issueUpdate/);
    }
  });

  const gateScript = extractBlock(REDEPLOY_YML, 'Gate /redeploy command', 'script');

  function makeGateHarness({ body = '/redeploy', assoc = 'COLLABORATOR', pr } = {}) {
    const createdComments = [];
    const reactions = [];
    const defaultPr = {
      number: 77,
      state: 'open',
      head: {
        sha: HEAD_SHA_A,
        ref: 'feat/synth-change',
        repo: { id: 101, full_name: 'acme/synth-theme' },
      },
      base: {
        ref: 'staging',
        repo: { id: 101, full_name: 'acme/synth-theme' },
      },
    };
    const github = {
      rest: {
        pulls: { get: async () => ({ data: pr || defaultPr }) },
        issues: {
          createComment: async (args) => {
            createdComments.push(args);
            return { data: { id: createdComments.length } };
          },
        },
        reactions: {
          createForIssueComment: async (args) => {
            reactions.push(args);
          },
        },
      },
    };
    const context = {
      repo: { owner: 'acme', repo: 'synth-theme' },
      issue: { number: 77 },
      payload: {
        comment: { id: 500, body, author_association: assoc },
      },
    };
    return { github, context, createdComments, reactions };
  }

  it('allows an open same-repo PR from a collaborator and outputs the immutable head SHA', async () => {
    const h = makeGateHarness();
    const { outputs, failed } = await runGithubScript(gateScript, h);
    assert.deepStrictEqual(failed, []);
    assert.strictEqual(outputs.allowed, 'true');
    assert.strictEqual(outputs.pr_number, '77');
    assert.strictEqual(outputs.head_sha, HEAD_SHA_A);
    assert.strictEqual(outputs.head_ref, 'feat/synth-change');
    assert.strictEqual(outputs.base_ref, 'staging');
    assert.strictEqual(h.reactions.length, 1);
    assert.strictEqual(h.reactions[0].content, 'eyes');
    assert.strictEqual(h.createdComments.length, 0);
  });

  it('rejects fork PRs, closed PRs, non-collaborators, and non-40-char SHAs', async () => {
    const fork = makeGateHarness({
      pr: {
        number: 77,
        state: 'open',
        head: { sha: HEAD_SHA_A, ref: 'feat/fork', repo: { id: 202, full_name: 'forker/synth-theme' } },
        base: { ref: 'staging', repo: { id: 101, full_name: 'acme/synth-theme' } },
      },
    });
    const rFork = await runGithubScript(gateScript, fork);
    assert.strictEqual(rFork.outputs.allowed, 'false');
    assert.strictEqual(fork.reactions.length, 0);
    assert.match(fork.createdComments[0].body, /not forks/);

    const closed = makeGateHarness({
      pr: {
        number: 77,
        state: 'closed',
        head: { sha: HEAD_SHA_A, ref: 'feat/closed', repo: { id: 101, full_name: 'acme/synth-theme' } },
        base: { ref: 'staging', repo: { id: 101, full_name: 'acme/synth-theme' } },
      },
    });
    const rClosed = await runGithubScript(gateScript, closed);
    assert.strictEqual(rClosed.outputs.allowed, 'false');
    assert.strictEqual(closed.reactions.length, 0);
    assert.match(closed.createdComments[0].body, /open pull requests/);

    const outsider = makeGateHarness({ assoc: 'NONE' });
    const rOutsider = await runGithubScript(gateScript, outsider);
    assert.strictEqual(rOutsider.outputs.allowed, 'false');
    assert.strictEqual(outsider.reactions.length, 0);
    assert.match(outsider.createdComments[0].body, /write access/);

    const badSha = makeGateHarness({
      pr: {
        number: 77,
        state: 'open',
        head: { sha: 'not-a-sha', ref: 'feat/bad', repo: { id: 101, full_name: 'acme/synth-theme' } },
        base: { ref: 'staging', repo: { id: 101, full_name: 'acme/synth-theme' } },
      },
    });
    const rBadSha = await runGithubScript(gateScript, badSha);
    assert.strictEqual(rBadSha.outputs.allowed, 'false');
    assert.strictEqual(rBadSha.failed.length, 1);
  });
});

describe('pr-preview-redeploy.yml store resolution and secret scoping', () => {
  const resolveNode = extractNodeHeredoc(extractBlock(REDEPLOY_YML, 'Resolve preview store targets', 'run'));
  const validateBash = extractBlock(REDEPLOY_YML, 'Require Shopify URL + auth for this store', 'run');

  function runResolve(config, { headRef = 'feat/synth', baseRef = 'staging' } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'climaybe-redeploy-resolve-'));
    try {
      if (config !== null) {
        writeFileSync(join(dir, 'climaybe.config.json'), JSON.stringify(config, null, 2));
      }
      const scriptPath = join(dir, 'resolve.cjs');
      writeFileSync(scriptPath, resolveNode);
      const res = spawnSync(process.execPath, [scriptPath], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, HEAD_REF: headRef, BASE_REF: baseRef },
      });
      assert.strictEqual(res.status, 0, res.stderr);
      return parseGithubOutput(res.stdout);
    } finally {
      rmSync(dir, { recursive: true });
    }
  }

  it('resolves only the single authorized store on a single-store staging PR', () => {
    const out = runResolve(
      { default_store: 'synth-staging.myshopify.com', stores: { synth: 'synth-staging.myshopify.com' } },
      { headRef: 'feat/banner', baseRef: 'staging' }
    );
    assert.strictEqual(out.resolve_ok, 'true');
    assert.deepStrictEqual(JSON.parse(out.preview_targets_json), [
      { alias: 'synth', alias_secret: 'SYNTH', require_scoped_secret: 'false' },
    ]);
    assert.strictEqual(out.store_alias, 'synth');
  });

  it('does not invent a bogus store alias when a feature branch starts with staging-', () => {
    const out = runResolve(
      { default_store: 'synth-staging.myshopify.com', stores: { synth: 'synth-staging.myshopify.com' } },
      { headRef: 'staging-hero-tweak', baseRef: 'staging' }
    );
    assert.strictEqual(out.resolve_ok, 'true');
    assert.deepStrictEqual(JSON.parse(out.preview_targets_json), [
      { alias: 'synth', alias_secret: 'SYNTH', require_scoped_secret: 'false' },
    ]);
  });

  it('resolves only the targeted store on a multi-store PR targeting staging-<alias> or live-<alias>', () => {
    const cfg = {
      default_store: 'alpha-store.myshopify.com',
      stores: { alpha: 'alpha-store.myshopify.com', beta: 'beta-store.myshopify.com' },
    };
    const toStagingBeta = runResolve(cfg, { headRef: 'feat/card', baseRef: 'staging-beta' });
    assert.strictEqual(toStagingBeta.resolve_ok, 'true');
    assert.deepStrictEqual(JSON.parse(toStagingBeta.preview_targets_json), [
      { alias: 'beta', alias_secret: 'BETA', require_scoped_secret: 'true' },
    ]);

    const releaseAlpha = runResolve(cfg, { headRef: 'staging-alpha', baseRef: 'live-alpha' });
    assert.strictEqual(releaseAlpha.resolve_ok, 'true');
    assert.deepStrictEqual(JSON.parse(releaseAlpha.preview_targets_json), [
      { alias: 'alpha', alias_secret: 'ALPHA', require_scoped_secret: 'true' },
    ]);
  });

  it('fails closed on unknown target store alias, mismatched store branches, or missing config', () => {
    const cfg = {
      default_store: 'alpha-store.myshopify.com',
      stores: { alpha: 'alpha-store.myshopify.com', beta: 'beta-store.myshopify.com' },
    };
    const unknown = runResolve(cfg, { headRef: 'feat/card', baseRef: 'staging-rogue' });
    assert.strictEqual(unknown.resolve_ok, 'false');
    assert.match(unknown.error_reason, /unknown store alias "rogue"/);

    const mismatch = runResolve(cfg, { headRef: 'staging-alpha', baseRef: 'staging-beta' });
    assert.strictEqual(mismatch.resolve_ok, 'false');
    assert.match(mismatch.error_reason, /different stores/);

    const missing = runResolve(null, { headRef: 'feat/card', baseRef: 'staging' });
    assert.strictEqual(missing.resolve_ok, 'false');
    assert.match(missing.error_reason, /climaybe\.config\.json/);
  });

  it('refuses default store fallback when REQUIRE_SCOPED_SECRET=true in validate-secrets-per-store', { skip: !hasBash }, () => {
    const script = validateBash.replace(/\$\{\{\s*matrix\.alias\s*\}\}/g, 'beta');
    const refused = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        REQUIRE_SCOPED_SECRET: 'true',
        SHOPIFY_STORE_URL_SCOPED: '',
        SHOPIFY_STORE_URL_DEFAULT: 'alpha-store.myshopify.com',
        SHOP_CLIENT_ID: 'fake-client-id',
        SHOP_CLIENT_SECRET: 'fake-client-secret',
      },
    });
    assert.notStrictEqual(refused.status, 0);

    const singleAllowed = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        REQUIRE_SCOPED_SECRET: 'false',
        SHOPIFY_STORE_URL_SCOPED: '',
        SHOPIFY_STORE_URL_DEFAULT: 'synth-staging.myshopify.com',
        SHOP_CLIENT_ID: 'fake-client-id',
        SHOP_CLIENT_SECRET: 'fake-client-secret',
      },
    });
    assert.strictEqual(singleAllowed.status, 0);
  });
});

describe('reusable-publish-pr-preview-store.yml unpublished theme reuse and verification', () => {
  const verifyScript = extractBlock(PUBLISH_YML, 'Validate theme root and checked-out head', 'run');
  const pushScript = extractBlock(PUBLISH_YML, 'Push unpublished preview theme', 'run');
  const fragmentNode = extractNodeHeredoc(extractBlock(PUBLISH_YML, 'Write preview fragment for PR comment', 'run'));

  function runPush({ listJson, pushJson, pushStatus = 0, env = {} }) {
    const dir = mkdtempSync(join(tmpdir(), 'climaybe-redeploy-push-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const callsLog = join(dir, 'shopify-calls.log');
      const ghOut = join(dir, 'github-output.txt');
      const summary = join(dir, 'summary.md');
      writeFileSync(callsLog, '');
      writeFileSync(ghOut, '');
      writeFileSync(summary, '');
      writeFileSync(join(dir, 'list.json'), listJson);
      writeFileSync(join(dir, 'push.json'), pushJson);

      writeFileSync(
        join(bin, 'curl'),
        [
          '#!/usr/bin/env bash',
          'out=""; hdr=""',
          'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; -D) hdr="$2"; shift;; esac; shift; done',
          '[ -n "$hdr" ] && printf \'HTTP/2 200\\r\\n\\r\\n\' > "$hdr"',
          'printf \'{"access_token":"shpat_synth_minted_token"}\' > "$out"',
          'printf 200',
          '',
        ].join('\n')
      );
      chmodSync(join(bin, 'curl'), 0o755);

      writeFileSync(
        join(bin, 'shopify'),
        [
          '#!/usr/bin/env bash',
          `printf '%s\\n' "$*" >> "${callsLog}"`,
          'if [ "$1" = "theme" ] && [ "$2" = "list" ]; then',
          `  cat "${join(dir, 'list.json')}"`,
          '  exit 0',
          'fi',
          'if [ "$1" = "theme" ] && [ "$2" = "push" ]; then',
          `  cat "${join(dir, 'push.json')}"`,
          `  exit ${pushStatus}`,
          'fi',
          'exit 1',
          '',
        ].join('\n')
      );
      chmodSync(join(bin, 'shopify'), 0o755);

      const res = spawnSync('bash', ['-c', pushScript], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: ghOut,
          GITHUB_STEP_SUMMARY: summary,
          SHOPIFY_STORE_URL_SCOPED: '',
          SHOPIFY_STORE_URL_DEFAULT: 'synth-staging.myshopify.com',
          SHOPIFY_THEME_ACCESS_TOKEN_SCOPED: '',
          SHOPIFY_THEME_ACCESS_TOKEN_DEFAULT: '',
          REQUIRE_SCOPED_SECRET: 'false',
          SHOP_CLIENT_ID: 'fake-client-id-0000',
          SHOP_CLIENT_SECRET: 'fake-client-secret-0000',
          SHOP_ACCESS_TOKEN: '',
          PR_NUMBER: '42',
          STORE_ALIAS: 'synth',
          ...env,
        },
      });
      return {
        status: res.status,
        log: res.stdout + res.stderr,
        calls: readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean),
        outputs: parseGithubOutput(readFileSync(ghOut, 'utf8')),
      };
    } finally {
      rmSync(dir, { recursive: true });
    }
  }

  it('verifies the checked-out commit matches EXPECTED_REF and rejects mismatches', { skip: !hasBash }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'climaybe-verify-head-'));
    try {
      mkdirSync(join(dir, 'layout'));
      writeFileSync(join(dir, 'layout', 'theme.liquid'), '<html></html>');
      spawnSync('git', ['init', '-q'], { cwd: dir });
      spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
      spawnSync('git', ['add', '.'], { cwd: dir });
      spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
      const actualSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
      const ghOut = join(dir, 'out');
      writeFileSync(ghOut, '');

      const ok = spawnSync('bash', ['-c', verifyScript], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_OUTPUT: ghOut, EXPECTED_REF: actualSha },
      });
      assert.strictEqual(ok.status, 0, ok.stderr);
      assert.strictEqual(parseGithubOutput(readFileSync(ghOut, 'utf8')).head_sha, actualSha);

      const mismatch = spawnSync('bash', ['-c', verifyScript], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_OUTPUT: ghOut, EXPECTED_REF: HEAD_SHA_B },
      });
      assert.notStrictEqual(mismatch.status, 0);
      assert.match(mismatch.stdout + mismatch.stderr, /does not match expected head/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('reuses only the verified unpublished PR theme and ignores development/live themes', { skip: !(hasBash && hasJq) }, () => {
    const r = runPush({
      listJson: JSON.stringify({
        themes: [
          { id: '900001', name: 'Live Store', role: 'live' },
          { id: '900002', name: 'climaybe-pr-42-synth', role: 'development' },
          { id: '900003', name: 'climaybe-pr-42-synth', role: 'unpublished' },
        ],
      }),
      pushJson: JSON.stringify({
        theme: { id: 900003, name: 'climaybe-pr-42-synth', role: 'unpublished' },
      }),
    });
    assert.strictEqual(r.status, 0, r.log);
    assert.match(r.log, /::add-mask::shpat_synth_minted_token/);
    const pushCall = r.calls.find((c) => c.startsWith('theme push'));
    assert.ok(pushCall, 'expected shopify theme push');
    assert.match(pushCall, /--theme 900003/);
    assert.doesNotMatch(pushCall, /--development/);
    assert.doesNotMatch(pushCall, /--unpublished/);
    assert.strictEqual(r.outputs.theme_id, '900003');
    assert.strictEqual(r.outputs.theme_name, 'climaybe-pr-42-synth');
  });

  it('creates an unpublished PR theme when only a development theme exists for that PR', { skip: !(hasBash && hasJq) }, () => {
    const r = runPush({
      listJson: JSON.stringify({
        themes: [
          { id: '900001', name: 'Live Store', role: 'live' },
          { id: '900002', name: 'climaybe-pr-42-synth', role: 'development' },
        ],
      }),
      pushJson: JSON.stringify({
        theme: { id: 900009, name: 'climaybe-pr-42-synth', role: 'unpublished' },
      }),
    });
    assert.strictEqual(r.status, 0, r.log);
    const pushCall = r.calls.find((c) => c.startsWith('theme push'));
    assert.match(pushCall, /--unpublished --theme climaybe-pr-42-synth/);
    assert.doesNotMatch(pushCall, /--development/);
    assert.strictEqual(r.outputs.theme_id, '900009');
  });

  it('fails closed on invalid theme list JSON, non-unpublished push role, or mismatched theme ID', { skip: !(hasBash && hasJq) }, () => {
    const badList = runPush({
      listJson: 'not-json-warning-output',
      pushJson: JSON.stringify({ theme: { id: 900010, name: 'climaybe-pr-42-synth', role: 'unpublished' } }),
    });
    assert.notStrictEqual(badList.status, 0);
    assert.strictEqual(badList.calls.filter((c) => c.startsWith('theme push')).length, 0);

    const wrongRole = runPush({
      listJson: JSON.stringify({ themes: [] }),
      pushJson: JSON.stringify({ theme: { id: 900011, name: 'climaybe-pr-42-synth', role: 'development' } }),
    });
    assert.notStrictEqual(wrongRole.status, 0);
    assert.match(wrongRole.log, /Refusing non-unpublished preview theme role/);

    const wrongId = runPush({
      listJson: JSON.stringify({
        themes: [{ id: '900003', name: 'climaybe-pr-42-synth', role: 'unpublished' }],
      }),
      pushJson: JSON.stringify({ theme: { id: 900099, name: 'climaybe-pr-42-synth', role: 'unpublished' } }),
    });
    assert.notStrictEqual(wrongId.status, 0);
    assert.match(wrongId.log, /did not match expected unpublished theme id/);

    const scopedMissing = runPush({
      listJson: JSON.stringify({ themes: [] }),
      pushJson: JSON.stringify({ theme: { id: 900010, name: 'climaybe-pr-42-synth', role: 'unpublished' } }),
      env: { REQUIRE_SCOPED_SECRET: 'true', SHOPIFY_STORE_URL_SCOPED: '' },
    });
    assert.notStrictEqual(scopedMissing.status, 0);
    assert.strictEqual(scopedMissing.calls.length, 0);
  });

  it('writes head_sha, store_host, theme_id, and theme_name into the preview fragment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'climaybe-frag-'));
    try {
      const scriptPath = join(dir, 'frag.cjs');
      writeFileSync(scriptPath, fragmentNode);
      const res = spawnSync(process.execPath, [scriptPath], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          STORE_ALIAS: 'synth',
          THEME_ID: '900003',
          THEME_NAME: 'climaybe-pr-42-synth',
          HEAD_SHA: HEAD_SHA_A,
          SHOPIFY_STORE_URL_SCOPED: '',
          SHOPIFY_STORE_URL_DEFAULT: 'https://synth-staging.myshopify.com/',
          REQUIRE_SCOPED_SECRET: 'false',
        },
      });
      assert.strictEqual(res.status, 0, res.stderr);
      const frag = JSON.parse(readFileSync(join(dir, 'fragment-synth.json'), 'utf8'));
      assert.deepStrictEqual(frag, {
        alias: 'synth',
        theme_id: '900003',
        theme_name: 'climaybe-pr-42-synth',
        store_host: 'synth-staging.myshopify.com',
        head_sha: HEAD_SHA_A,
      });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('reusable-comment-on-pr.yml single comment, head superseding, and failure status', () => {
  const commentScript = extractBlock(COMMENT_YML, 'Post preview comment', 'script');

  async function runComment({
    currentHeadSha = HEAD_SHA_A,
    headShaInput = HEAD_SHA_A,
    headRefInput = 'feat/synth-change',
    status = 'success',
    failureReason = '',
    fragments = [],
    existingComments = [],
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'climaybe-comment-'));
    const created = [];
    const updated = [];
    const deleted = [];
    try {
      if (fragments.length > 0) {
        mkdirSync(join(dir, 'preview-fragments'), { recursive: true });
        fragments.forEach((f, idx) => {
          writeFileSync(join(dir, 'preview-fragments', `fragment-${idx}.json`), JSON.stringify(f));
        });
      }
      const github = {
        paginate: async () => existingComments,
        rest: {
          pulls: {
            get: async () => ({ data: { number: 42, head: { sha: currentHeadSha } } }),
          },
          issues: {
            listComments: async () => ({ data: existingComments }),
            createComment: async (args) => {
              created.push(args);
              return { data: { id: 900 + created.length } };
            },
            updateComment: async (args) => {
              updated.push(args);
              return { data: { id: args.comment_id } };
            },
            deleteComment: async (args) => {
              deleted.push(args);
            },
          },
        },
      };
      const context = {
        repo: { owner: 'acme', repo: 'synth-theme' },
        sha: '0000000000000000000000000000000000000000',
        ref: 'refs/heads/main',
        payload: {},
      };
      const result = await runGithubScript(commentScript, {
        github,
        context,
        cwd: dir,
        env: {
          PR_NUMBER: '42',
          USE_PREVIEW_FRAGMENTS: 'true',
          HEAD_SHA_INPUT: headShaInput,
          HEAD_REF_INPUT: headRefInput,
          PREVIEW_STATUS: status,
          FAILURE_REASON: failureReason,
          WORKFLOW_RUN_URL: 'https://github.com/acme/synth-theme/actions/runs/12345',
        },
      });
      return { ...result, created, updated, deleted };
    } finally {
      if (existsSync(dir)) rmSync(dir, { recursive: true });
    }
  }

  it('posts one preview comment bound to the exact PR head and updates it in place (deduping older bot comments)', async () => {
    const res = await runComment({
      currentHeadSha: HEAD_SHA_A,
      headShaInput: HEAD_SHA_A,
      fragments: [
        {
          alias: 'synth',
          theme_id: '900003',
          store_host: 'synth-staging.myshopify.com',
          head_sha: HEAD_SHA_A,
        },
      ],
      existingComments: [
        { id: 10, user: { type: 'Bot' }, body: '<!-- climaybe-preview-comment -->\nold 1' },
        { id: 20, user: { type: 'Bot' }, body: '<!-- climaybe-preview-comment -->\nold 2' },
        { id: 25, user: { type: 'User' }, body: '/redeploy' },
      ],
    });
    assert.deepStrictEqual(res.failed, []);
    assert.strictEqual(res.outputs.superseded, 'false');
    assert.strictEqual(res.created.length, 0);
    assert.strictEqual(res.updated.length, 1);
    assert.strictEqual(res.updated[0].comment_id, 20);
    assert.deepStrictEqual(
      res.deleted.map((d) => d.comment_id),
      [10]
    );
    const body = res.updated[0].body;
    assert.match(body, new RegExp(`<!-- climaybe-preview-sha:${HEAD_SHA_A} -->`));
    assert.match(body, /https:\/\/synth-staging\.myshopify\.com\?preview_theme_id=900003/);
    assert.strictEqual(
      pickPreviewUrlFromComment(body, { headSha: HEAD_SHA_A, storeAlias: 'synth' }),
      'https://synth-staging.myshopify.com?preview_theme_id=900003'
    );
    assert.strictEqual(
      pickPreviewUrlFromComment(body, { headSha: HEAD_SHA_B, storeAlias: 'synth' }),
      null
    );
  });

  it('skips overwriting the PR comment when a newer PR head has superseded this run', async () => {
    const staleSuccess = await runComment({
      currentHeadSha: HEAD_SHA_B,
      headShaInput: HEAD_SHA_A,
      status: 'success',
      fragments: [
        {
          alias: 'synth',
          theme_id: '900003',
          store_host: 'synth-staging.myshopify.com',
          head_sha: HEAD_SHA_A,
        },
      ],
    });
    assert.deepStrictEqual(staleSuccess.failed, []);
    assert.strictEqual(staleSuccess.outputs.superseded, 'true');
    assert.strictEqual(staleSuccess.created.length, 0);
    assert.strictEqual(staleSuccess.updated.length, 0);

    const staleFailure = await runComment({
      currentHeadSha: HEAD_SHA_B,
      headShaInput: HEAD_SHA_A,
      status: 'failure',
      failureReason: 'Preview theme publish failed.',
    });
    assert.strictEqual(staleFailure.outputs.superseded, 'true');
    assert.strictEqual(staleFailure.created.length, 0);
    assert.strictEqual(staleFailure.updated.length, 0);
  });

  it('posts one concise failure status in the same comment without a preview link, then recovers on next success', async () => {
    const failRes = await runComment({
      currentHeadSha: HEAD_SHA_A,
      headShaInput: HEAD_SHA_A,
      status: 'failure',
      failureReason: 'Preview theme publish failed.',
      existingComments: [
        { id: 30, user: { type: 'Bot' }, body: '<!-- climaybe-preview-comment -->\n## 🎨 Theme Preview Generated' },
      ],
    });
    assert.deepStrictEqual(failRes.failed, []);
    assert.strictEqual(failRes.updated.length, 1);
    assert.strictEqual(failRes.updated[0].comment_id, 30);
    const failBody = failRes.updated[0].body;
    assert.match(failBody, /<!-- climaybe-preview-comment -->/);
    assert.match(failBody, /## ⚠️ Theme Preview Failed/);
    assert.match(failBody, new RegExp(`\\*\\*Commit:\\*\\* ${HEAD_SHA_A}`));
    assert.match(failBody, /Preview theme publish failed\./);
    assert.doesNotMatch(failBody, /preview_theme_id=/);
    assert.doesNotMatch(failBody, /climaybe-preview-sha:/);
    assert.strictEqual(pickPreviewUrlFromComment(failBody, { headSha: HEAD_SHA_A, storeAlias: 'synth' }), null);

    // Next newer head succeeds and updates the exact same comment in place.
    const okRes = await runComment({
      currentHeadSha: HEAD_SHA_B,
      headShaInput: HEAD_SHA_B,
      status: 'success',
      fragments: [
        {
          alias: 'synth',
          theme_id: '900003',
          store_host: 'synth-staging.myshopify.com',
          head_sha: HEAD_SHA_B,
        },
      ],
      existingComments: [{ id: 30, user: { type: 'Bot' }, body: failBody }],
    });
    assert.deepStrictEqual(okRes.failed, []);
    assert.strictEqual(okRes.updated.length, 1);
    assert.strictEqual(okRes.updated[0].comment_id, 30);
    assert.strictEqual(
      pickPreviewUrlFromComment(okRes.updated[0].body, { headSha: HEAD_SHA_B, storeAlias: 'synth' }),
      'https://synth-staging.myshopify.com?preview_theme_id=900003'
    );
  });

  it('fails and posts concise failure status when fragments are missing or bound to the wrong head SHA', async () => {
    const res = await runComment({
      currentHeadSha: HEAD_SHA_B,
      headShaInput: HEAD_SHA_B,
      status: 'success',
      fragments: [
        {
          alias: 'synth',
          theme_id: '900003',
          store_host: 'synth-staging.myshopify.com',
          head_sha: HEAD_SHA_A,
        },
      ],
    });
    assert.strictEqual(res.failed.length, 1);
    assert.strictEqual(res.created.length, 1);
    assert.match(res.created[0].body, /## ⚠️ Theme Preview Failed/);
    assert.doesNotMatch(res.created[0].body, /preview_theme_id=/);
  });
});
