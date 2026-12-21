import { existsSync, mkdirSync, readdirSync, copyFileSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pc from 'picocolors';
import { ensureBuildWorkflowDefaults } from './build-workflows.js';
import { readClimaybeConfig, isNightlyHotfixEnabled } from './config.js';
import { PRESERVE_CUSTOM_JOBS_FILES, mergeCustomJobs } from './workflow-custom-jobs.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = join(__dirname, '..', 'workflows');

/**
 * Get the path to the target repo's .github/workflows/ directory.
 */
function ghWorkflowsDir(cwd = process.cwd()) {
  return join(cwd, '.github', 'workflows');
}

/**
 * Collect all .yml files in a directory (non-recursive).
 */
function listYmls(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.yml'));
}

/**
 * Copy a single workflow template to the target repo.
 */
function copyWorkflow(srcDir, fileName, destDir) {
  const src = join(srcDir, fileName);
  const dest = join(destDir, fileName);
  copyFileSync(src, dest);
}

/**
 * Remove all climaybe-managed workflow files.
 * We prefix a comment header in each workflow so we can identify them,
 * but for simplicity we track known filenames instead.
 */
function getKnownWorkflowFiles() {
  const dirs = ['shared', 'single', 'multi', 'preview', 'build', 'profile', 'linear', 'qa'];
  const files = new Set();
  for (const dir of dirs) {
    const dirPath = join(TEMPLATES_DIR, dir);
    for (const f of listYmls(dirPath)) {
      files.add(f);
    }
  }
  return files;
}

/**
 * Deprecated workflow filenames to remove when scaffolding (renamed or replaced).
 * The legacy theme workflows below predate climaybe and are superseded by
 * lighthouse.yml (staging->main only), build-pipeline.yml and pr-update.yml.
 * They run on every push (e.g. aisle `Shopify Lighthouse CI`: 238 runs, 222
 * failed in 30 days) and burn billable Actions minutes.
 */
const DEPRECATED_WORKFLOW_FILES = [
  'hotfix-backport.yml',
  'lighthouse-ci.yml',
  'tailwind-build.yml',
  'scripts-build.yml',
  'theme-preview.yml',
];

/**
 * Remove previously scaffolded climaybe workflows from target.
 */
function cleanWorkflows(cwd = process.cwd()) {
  const dest = ghWorkflowsDir(cwd);
  if (!existsSync(dest)) return;

  const known = getKnownWorkflowFiles();
  for (const file of readdirSync(dest)) {
    if (known.has(file) || DEPRECATED_WORKFLOW_FILES.includes(file)) {
      rmSync(join(dest, file));
    }
  }
}

/**
 * Scaffold the correct set of GitHub Actions workflows based on mode.
 * - Always copies shared/ workflows.
 * - Copies single/ or multi/ (+ single/) based on mode.
 */
export function scaffoldWorkflows(mode = 'single', options = {}, cwd = process.cwd()) {
  const {
    includePreview = false,
    includeBuild = false,
    includeProfile = false,
    includeLinear = false,
    includeStoreQa = false,
    includeNightlyHotfix = isNightlyHotfixEnabled(cwd),
  } = options;
  const config = includePreview && readClimaybeConfig(cwd);
  const euro = config?.voldt_euro_preview === true;
  if (euro && config.stores?.euro !== 'voldt-staging.myshopify.com') {
    throw Error('Voldt preview requires the Euro staging store');
  }
  const dest = ghWorkflowsDir(cwd);
  mkdirSync(dest, { recursive: true });

  // Remember existing workflows whose repo-specific jobs must survive regeneration.
  const previous = {};
  for (const f of PRESERVE_CUSTOM_JOBS_FILES) {
    const p = join(dest, f);
    if (existsSync(p)) previous[f] = readFileSync(p, 'utf-8');
  }

  // Clean previously scaffolded files
  cleanWorkflows(cwd);

  // Always copy shared workflows
  const sharedDir = join(TEMPLATES_DIR, 'shared');
  for (const f of listYmls(sharedDir)) {
    copyWorkflow(sharedDir, f, dest);
  }

  // Single-store workflows (used in both modes)
  const singleDir = join(TEMPLATES_DIR, 'single');
  for (const f of listYmls(singleDir)) {
    // Scheduled nightly hotfix tagging is opt-in (config: nightly_hotfix: true).
    if (f === 'nightly-hotfix.yml' && !includeNightlyHotfix) continue;
    copyWorkflow(singleDir, f, dest);
  }

  if (mode === 'multi') {
    const multiDir = join(TEMPLATES_DIR, 'multi');
    for (const f of listYmls(multiDir)) {
      copyWorkflow(multiDir, f, dest);
    }
  }

  if (includePreview) {
    const previewDir = join(TEMPLATES_DIR, 'preview');
    for (const f of listYmls(previewDir)) {
      if (euro && f === 'cleanup-orphan-preview-themes.yml') continue;
      writePreviewTemplate(join(previewDir, f), join(dest, f), euro);
    }
  }

  if (includeBuild) {
    const buildDir = join(TEMPLATES_DIR, 'build');
    for (const f of listYmls(buildDir)) {
      copyWorkflow(buildDir, f, dest);
    }
    ensureBuildWorkflowDefaults(cwd);
  }

  if (includeProfile) {
    const profileDir = join(TEMPLATES_DIR, 'profile');
    for (const f of listYmls(profileDir)) {
      copyWorkflow(profileDir, f, dest);
    }
  }

  if (includeLinear) {
    const linearDir = join(TEMPLATES_DIR, 'linear');
    for (const f of listYmls(linearDir)) {
      copyWorkflow(linearDir, f, dest);
    }
  }

  if (includeStoreQa) {
    const qaDir = join(TEMPLATES_DIR, 'qa');
    for (const f of listYmls(qaDir)) {
      copyWorkflow(qaDir, f, dest);
    }
  }

  // Re-attach repo-specific jobs (e.g. a custom unit-tests job) to regenerated workflows.
  for (const [f, old] of Object.entries(previous)) {
    const p = join(dest, f);
    if (!existsSync(p)) continue;
    const { content, preserved } = mergeCustomJobs(old, readFileSync(p, 'utf-8'));
    if (!preserved.length) continue;
    writeFileSync(p, content, 'utf-8');
    console.log(pc.dim(`  Kept custom job(s) in ${f}: ${preserved.join(', ')}`));
  }

  const total = readdirSync(dest).filter((f) => f.endsWith('.yml')).length;
  console.log(pc.green(`  Scaffolded ${total} workflow(s) → .github/workflows/`));
  console.log(pc.dim(`  Mode: ${mode}-store`));
  console.log(pc.dim(`  Preview workflows: ${includePreview ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Build workflows: ${includeBuild ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Profile workflows: ${includeProfile ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Nightly hotfix tag: ${includeNightlyHotfix ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Linear workflows: ${includeLinear ? 'enabled' : 'disabled'}`));
  console.log(pc.dim(`  Store QA workflows: ${includeStoreQa ? 'enabled' : 'disabled'}`));
}

// These functions run in actions/github-script on the trusted default branch.
// Pass dependencies explicitly so no code or modules are loaded from the PR.
async function currentDelivery({ github, context }) {
  const { pr, sha, issue, verified } = context.payload.client_payload;
  if (context.payload.sender.login !== 'boilerroom-em[bot]' ||
      context.payload.action !== 'voldt-build-delivered' || verified !== true ||
      !Number.isSafeInteger(pr) || pr < 1 || typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) ||
      typeof issue !== 'string' || !/^VOL-[1-9]\d*$/.test(issue)) throw Error('Invalid Build delivery');

  const args = { ...context.repo, pull_number: pr };
  const { data } = await github.rest.pulls.get(args);
  const keys = new Set((data.head.ref + ' ' + data.title).toUpperCase().match(/\bVOL-\d+\b/g));
  if (data.state !== 'open' || data.base.ref !== 'staging' || data.head.sha !== sha ||
      data.head.repo?.full_name !== 'electricmaybe/voldt' || data.base.repo.full_name !== 'electricmaybe/voldt' ||
      /^(live|staging)(-|$)/.test(data.head.ref) || keys.size !== 1 || !keys.has(issue)) {
    throw Error('Stale or mismatched Voldt delivery');
  }
  return { pr, sha, issue };
}

function euroStore({ require, env }) {
  const store = 'voldt-staging.myshopify.com';
  if (env.STORE?.replace(/^https:\/\//, '').replace(/\/$/, '') !== store || !env.THEME_TOKEN) {
    throw Error('Expected Euro staging credentials');
  }
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs');
  const path = require('node:path');
  const cwd = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'euro-'));
  function cli(command, ...args) {
    const result = spawnSync('shopify', ['theme', command, '--store', store, ...args], {
      cwd, encoding: 'utf8',
      env: { PATH: env.PATH, HOME: env.HOME, CI: 'true', SHOPIFY_CLI_THEME_TOKEN: env.THEME_TOKEN },
    });
    if (result.status !== 0) throw Error('Euro theme ' + command + ' failed');
    if (command !== 'delete') return JSON.parse(result.stdout);
  }
  return {
    store,
    list() {
      const result = cli('list', '--json');
      return result.themes ?? result;
    },
    remove(id) { cli('delete', '--theme', id, '--force'); },
    push(name, id, sha) {
      // Only regular theme files. Never copy git metadata, CLI configuration,
      // symlinks, dependencies, scripts or any other store's overlay.
      const root = path.resolve('source');
      const target = path.join(cwd, 'theme');
      function copy(src, dest, overlay = false) {
        if (!fs.existsSync(src)) return;
        if (!fs.lstatSync(src).isDirectory()) throw Error('Invalid theme directory');
        fs.mkdirSync(dest, { recursive: true });
        for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
          const file = entry.name;
          if (file.startsWith('.')) continue;
          const from = path.join(src, file);
          const to = path.join(dest, file);
          if (entry.isDirectory()) copy(from, to, overlay);
          else if (!entry.isFile()) throw Error('Invalid theme file');
          else if (!overlay || (file.endsWith('.json') && file !== 'settings_schema.json')) {
            fs.copyFileSync(from, to);
          }
        }
      }
      for (const dir of ['assets','blocks','config','layout','locales','sections','snippets','templates']) {
        copy(path.join(root, dir), path.join(target, dir));
      }
      const stores = path.join(root, 'stores');
      const euro = path.join(stores, 'euro');
      if (![stores, euro].every(p => fs.lstatSync(p).isDirectory())) throw Error('Missing Euro overlay');
      for (const dir of ['config','sections','templates']) {
        copy(path.join(euro, dir), path.join(target, dir), true);
      }
      const layout = path.join(target, 'layout/theme.liquid');
      if (!fs.statSync(layout).isFile()) throw Error('Missing theme layout');
      fs.appendFileSync(layout,
        '\n<!-- euro:' + sha + ':{{ theme.id }} -->\n');
      const args = id ? ['--theme', id] : ['--unpublished', '--theme', name];
      return String(cli('push', '--path', target, ...args, '--json').theme.id);
    },
  };
}

async function postPreview(api, issue, url, sha, pr) {
  const { env, fetch } = api;
  async function request(endpoint, body, headers) {
    const res = await fetch('https://api.linear.app/' + endpoint, {
      method: 'POST', redirect: 'error', body, headers,
    });
    if (!res.ok) throw Error('Linear request failed');
    const json = await res.json();
    if (json.errors?.length) throw Error('Linear operation failed');
    return json;
  }
  if (!env.CLIENT || !env.SECRET) throw Error('Missing OpenBot credentials');
  const token = await request('oauth/token', new URLSearchParams({
    grant_type: 'client_credentials', client_id: env.CLIENT, client_secret: env.SECRET, scope: 'read,write',
  }));
  if (!token.access_token) throw Error('OpenBot authentication failed');
  const graph = async (query, variables) => (await request('graphql', JSON.stringify({ query, variables }), {
    'Content-Type': 'application/json', Authorization: 'Bearer ' + token.access_token,
  })).data;
  const body = 'Verified Euro preview for [PR #' + pr + '](https://github.com/electricmaybe/voldt/pull/' +
    pr + ') at ' + sha + '\n\n' + url;
  let after = null;
  let issueId;
  do {
    const data = await graph(`query($key:String!, $after:String) {
      viewer { id app }
      issue(id:$key) { id identifier comments(first:50, after:$after) {
        nodes { body user { id } } pageInfo { hasNextPage endCursor }
      } }
    }`, { key: issue, after });
    if (data.viewer.app !== true || data.issue.identifier !== issue) throw Error('Unexpected bot or issue');
    issueId = data.issue.id;
    const { nodes, pageInfo } = data.issue.comments;
    if (nodes.some(c => c.user?.id === data.viewer.id && c.body.includes(sha) && c.body.includes(url))) return;
    after = pageInfo.hasNextPage && pageInfo.endCursor;
  } while (after);
  await currentDelivery(api);
  const result = await graph(`mutation($input:CommentCreateInput!) {
    commentCreate(input:$input) { success comment { id } }
  }`, { input: { issueId, body } });
  if (!result.commentCreate.success || !result.commentCreate.comment?.id) throw Error('Preview comment failed');
}

// The storefront sets its preview cookie on the canonical domain before
// redirecting to /. Never share a jar with another delivery or an API request.
async function verifyEuroPreview(fetch, start, sha, id) {
  const hosts = new Set(['voldt-staging.myshopify.com', 'voldt.eu']);
  const visited = new Set();
  const jar = new Map();

  function remember(url, header) {
    const [pair, ...fields] = header.split(';');
    // Accept only RFC 6265 cookie octets in the anonymous cookie allowlist.
    const match = /^(preview_theme|preview_theme_id|_shopify_essential)=([\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*)$/.exec(pair.trim());
    if (!match) return;
    const [, name, value] = match;
    // Only the canonical Euro storefront may establish this anonymous session.
    if (name === '_shopify_essential' && url.origin !== 'https://voldt.eu') return;
    const attrs = new Map();
    for (const field of fields) {
      const [key, ...parts] = field.trim().split('=');
      attrs.set(key.toLowerCase(), parts.join('='));
    }
    // Even domain cookies are restricted to the exact issuing host.
    if (attrs.has('domain') && attrs.get('domain').toLowerCase().replace(/^\./, '') !== url.hostname) return;
    const path = attrs.get('path') ?? (url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/');
    if (!path.startsWith('/')) return;
    let expires = Infinity;
    if (attrs.has('max-age')) {
      if (!/^-?\d+$/.test(attrs.get('max-age'))) return;
      expires = Date.now() + Number(attrs.get('max-age')) * 1000;
    } else if (attrs.has('expires')) {
      expires = Date.parse(attrs.get('expires'));
    }
    const key = [url.origin, path, name].join('\n');
    if (!value || !(expires > Date.now())) jar.delete(key);
    else jar.set(key, { origin: url.origin, path, expires, pair: name + '=' + value });
  }

  try {
    let url = new URL(start);
    for (let hop = 0; hop <= 5; hop++) {
      url.hash = '';
      if (url.protocol !== 'https:' || !hosts.has(url.hostname) || url.port || url.username || url.password ||
          visited.has(url.href) || /(^|\/)password(\/|$)/i.test(decodeURIComponent(url.pathname)) ||
          url.searchParams.getAll('preview_theme_id').some(value => value !== id)) break;
      visited.add(url.href);
      const cookie = [...jar.values()]
        .filter(c => c.origin === url.origin && c.expires > Date.now() &&
          (url.pathname === c.path || url.pathname.startsWith(c.path.endsWith('/') ? c.path : c.path + '/')))
        .sort((a, b) => b.path.length - a.path.length)
        .map(c => c.pair).join('; ');
      const response = await fetch(url.href, {
        credentials: 'omit', redirect: 'manual', headers: cookie ? { cookie } : {},
        signal: AbortSignal.timeout(15000),
      });
      if (response.url !== url.href) break;
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location) break;
        for (const header of response.headers.getSetCookie()) remember(url, header);
        url = new URL(location, url);
        continue;
      }
      if (response.status !== 200) break;
      const html = await response.text();
      const passwordWall = /shopify-section-password|storefront_password|action\s*=\s*["']?(?:https?:\/\/[^/]+)?\/password|template-password/i;
      const proof = html.match(/<!-- euro:[^>]*-->/g) ?? [];
      if (proof.length === 1 && proof[0] === '<!-- euro:' + sha + ':' + id + ' -->' && !passwordWall.test(html)) return;
      break;
    }
  } catch {
    // Network and parsing errors can contain private redirect URLs or cookie values.
  }
  throw Error('Signed-out preview failed');
}

async function managePreview(api, delivery, shop, post) {
  const { context, github } = api;
  const closed = context.payload.pull_request;
  const pr = delivery?.pr ?? closed.number;
  const owner = 'electricmaybe/voldt';
  if (!delivery && (!closed.merged || closed.base.ref !== 'staging' ||
      closed.base.repo.full_name !== owner || closed.head.repo?.full_name !== owner)) return;
  const args = { ...context.repo, issue_number: pr };
  const issues = github.rest.issues;
  const prefix = 'Voldt Euro preview record\n';
  const records = (await github.paginate(issues.listComments, args)).filter(c =>
    c.user.login === 'github-actions[bot]' && c.body.startsWith(prefix));
  if (records.length > 1) throw Error('Ambiguous preview ownership');
  const comment = records[0];
  const store = shop.store;
  const role = 'unpublished';
  const name = 'em-euro-pr-' + pr;
  let record;
  function verify(id) {
    const matches = shop.list().filter(t => t.name === name || String(t.id) === id);
    if (matches.length !== 1 || matches[0].name !== name || matches[0].role !== role ||
        String(matches[0].id) !== id) throw Error('Unverified Euro theme');
  }
  if (comment) {
    record = JSON.parse(comment.body.slice(prefix.length));
    if (record.owner !== owner || record.store !== store || record.role !== role || record.pr !== pr ||
        !/^[a-f0-9]{40}$/.test(record.sha) || typeof record.id !== 'string' || !/^[1-9]\d*$/.test(record.id)) {
      throw Error('Invalid preview record');
    }
    verify(record.id);
  }
  if (!delivery) {
    if (record) shop.remove(record.id);
    return;
  }
  const { sha, issue } = delivery;
  if (record?.sha === sha && record.issue !== issue) throw Error('Issue changed for this revision');
  if (record?.sha !== sha) {
    if (!record && shop.list().some(t => t.name === name)) throw Error('Unowned preview');
    const id = shop.push(name, record?.id, sha);
    if (!/^[1-9]\d*$/.test(id) || (record && id !== record.id)) throw Error('Unexpected theme ID');
    verify(id);
    record = { owner, store, role, pr, sha, id, issue };
    const body = prefix + JSON.stringify(record);
    if (comment) await issues.updateComment({ ...context.repo, comment_id: comment.id, body });
    else await issues.createComment({ ...args, body });
  }
  const url = 'https://' + store + '/?preview_theme_id=' + record.id;
  await verifyEuroPreview(api.fetch, url, sha, record.id);
  await currentDelivery(api);
  verify(record.id);
  await post(api, issue, url, sha, pr);
}

// Keep default generated workflows byte-for-byte unchanged. Only the opted-in
// scaffold gets the trusted dispatch and merge handlers, never both paths.
function writePreviewTemplate(src, dest, enabled) {
  const [standard, variant] = readFileSync(src, 'utf8').split('\n# Voldt Euro variant\n');
  if (!enabled || !variant) return writeFileSync(dest, standard);
  const scripts = {
    GATE: [currentDelivery, 'const delivery = await currentDelivery(api);',
      "core.setOutput('sha', delivery.sha);"],
    DELIVER: [currentDelivery, euroStore, postPreview, verifyEuroPreview, managePreview,
      'const delivery = await currentDelivery(api);',
      'await managePreview(api, delivery, euroStore(api), postPreview);'],
    CLEANUP: [euroStore, managePreview, 'await managePreview(api, null, euroStore(api));'],
  };
  const rendered = variant.replace(/^#\| ?/gm, '').replace(/^( +)\/\/ VOLDT_(\w+)$/gm, (_, indent, key) =>
    ['const api = { github, context, core, require, env: process.env, fetch };', ...scripts[key]]
      .join('\n').replace(/^(?=.)/gm, indent));
  writeFileSync(dest, rendered);
}
