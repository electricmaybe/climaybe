import { spawn, spawnSync, execSync } from 'node:child_process';
import pc from 'picocolors';

function resolveGhInvocation(cwd = process.cwd()) {
  const direct = spawnSync('gh', ['--version'], { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
  if (direct.status === 0) return { command: 'gh', prefix: [] };

  const viaNpx = spawnSync('npx', ['--yes', 'gh', '--version'], {
    cwd,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (viaNpx.status === 0) return { command: 'npx', prefix: ['--yes', 'gh'] };

  return null;
}

/**
 * Secret/variable definitions for CI (GitHub Actions or GitLab CI).
 * condition: 'always' = prompted for core workflows; 'preview' | 'build' | 'linear' = only when that feature is enabled.
 */
export const SECRET_DEFINITIONS = [
  {
    name: 'GEMINI_API_KEY',
    required: false,
    condition: 'always',
    description: 'Google Gemini API key for AI-generated changelogs on release',
    whereToGet:
      'Google AI Studio: https://aistudio.google.com/apikey — create an API key, then paste it here.',
  },
  {
    name: 'LINEAR_API_KEY',
    required: false,
    condition: 'linear',
    description: 'Linear personal API key for issue status sync from staging / store / live branch pushes',
    whereToGet:
      'Linear → Settings → Account → Security & access → Personal API keys: https://linear.app/settings/account/security',
  },
  {
    name: 'LINEAR_OPENBOT_CLIENT_ID',
    required: false,
    condition: 'linear',
    description:
      'OpenBot app OAuth client ID — with LINEAR_OPENBOT_CLIENT_SECRET, Linear status sync writes as the app instead of LINEAR_API_KEY',
    whereToGet:
      'Linear → Settings → API → OAuth applications → OpenBot (client ID). Leave blank to keep using LINEAR_API_KEY.',
  },
  {
    name: 'LINEAR_OPENBOT_CLIENT_SECRET',
    required: false,
    condition: 'linear',
    description:
      'OpenBot app OAuth client secret — used only together with LINEAR_OPENBOT_CLIENT_ID; both must be set',
    whereToGet:
      'Linear → Settings → API → OAuth applications → OpenBot (client secret). Leave blank to keep using LINEAR_API_KEY.',
  },
  {
    name: 'SHOPIFY_STORE_URL',
    required: false,
    condition: 'preview_or_build',
    description: 'Shopify store URL (e.g. your-store.myshopify.com) — preview themes and/or Lighthouse',
    whereToGet:
      'Your theme’s store URL in Shopify Admin → Settings → Domains, or use the .myshopify.com URL.',
  },
  {
    name: 'SHOPIFY_THEME_ACCESS_TOKEN',
    required: false,
    condition: 'preview',
    description: 'Legacy Theme Access password for preview (prefer SHOP_CLIENT_ID + SHOP_CLIENT_SECRET)',
    whereToGet:
      'Prefer Dev Dashboard / agency app client credentials. Legacy: Theme Access app password for this store.',
  },
  {
    name: 'SHOP_CLIENT_ID',
    required: false,
    condition: 'preview_or_build',
    description: 'Dev Dashboard / agency app client ID (Trafo etc.) for preview + Lighthouse',
    whereToGet:
      'Shopify Dev Dashboard (dev.shopify.com) → your app (e.g. Trafo) → Settings → Client credentials → Client ID. App needs write_themes (and read_products for Lighthouse). Install on the CI store(s).',
  },
  {
    name: 'SHOP_CLIENT_SECRET',
    required: false,
    condition: 'preview_or_build',
    description: 'Dev Dashboard / agency app client secret (pair with SHOP_CLIENT_ID)',
    whereToGet:
      'Same Dev Dashboard app → Client secret. CI exchanges these for a short-lived Admin API token (client credentials grant).',
  },
  {
    name: 'SHOP_ACCESS_TOKEN',
    required: false,
    condition: 'build',
    description: 'Legacy Admin API access token for Lighthouse (only if you still have a pre-2026 Admin custom app)',
    whereToGet:
      'Prefer SHOP_CLIENT_ID + SHOP_CLIENT_SECRET. Legacy only: Admin-created custom apps (before Jan 2026) → API credentials → Admin API access token. New apps cannot be created in Admin.',
  },
  {
    name: 'LHCI_GITHUB_APP_TOKEN',
    required: false,
    condition: 'build',
    description: 'Lighthouse CI GitHub App token for posting results as PR comments',
    whereToGet:
      'Lighthouse CI GitHub App: https://github.com/apps/lighthouse-ci — install and create a token, or use a Personal Access Token with repo scope.',
  },
  {
    name: 'SHOP_PASSWORD',
    required: false,
    condition: 'build',
    description: 'Store password if your storefront is password-protected (optional)',
    whereToGet: 'The password visitors enter to access your store (Storefront password in Shopify Admin).',
  },
];

/**
 * Check if GitHub CLI is installed and authenticated.
 */
export function isGhAvailable() {
  try {
    const gh = resolveGhInvocation();
    if (!gh) return false;
    const result = spawnSync(gh.command, [...gh.prefix, 'auth', 'status'], {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Check if the current repo has a GitHub remote (origin pointing to github.com).
 */
export function hasGitHubRemote(cwd = process.cwd()) {
  try {
    const url = execSync('git remote get-url origin', { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
    return /github\.com/i.test(url);
  } catch {
    return false;
  }
}

/**
 * Get GitHub repo as "owner/repo" from origin remote. Returns null if not a GitHub URL or parse fails.
 * Used to pass -R to gh when the repo has multiple remotes.
 */
export function getGitHubRepoSpec(cwd = process.cwd()) {
  try {
    const url = execSync('git remote get-url origin', { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
    // https://github.com/owner/repo[.git] or git@github.com:owner/repo[.git]
    const m = url.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/i);
    return m ? `${m[1]}/${m[2]}` : null;
  } catch {
    return null;
  }
}

/**
 * List repository secret names (GitHub). Returns [] on error or if none.
 */
export function listGitHubSecrets(cwd = process.cwd()) {
  try {
    const gh = resolveGhInvocation(cwd);
    if (!gh) return [];
    const repo = getGitHubRepoSpec(cwd);
    const args = [...gh.prefix, 'secret', 'list', '--json', 'name'];
    if (repo) args.push('-R', repo);
    const result = spawnSync(gh.command, args, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
    const out = (result.stdout || '').trim();
    const data = JSON.parse(out || '[]');
    return Array.isArray(data) ? data.map((s) => s.name).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/**
 * List project CI/CD variable names (GitLab). Returns [] on error or if none.
 */
export function listGitLabVariables(cwd = process.cwd()) {
  try {
    const out = execSync('glab variable list -F json', { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
    const data = JSON.parse(out || '[]');
    if (!Array.isArray(data)) return [];
    return data.map((v) => v.key ?? v.name ?? v.Key).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Set a repository secret via gh CLI. Value is passed via stdin to avoid argv exposure.
 * Uses -R owner/repo from origin when available so gh works with multiple remotes.
 */
export function setSecret(name, value, cwd = process.cwd()) {
  return new Promise((resolve, reject) => {
    const gh = resolveGhInvocation(cwd);
    if (!gh) {
      reject(new Error('GitHub CLI is not available (tried gh and npx gh)'));
      return;
    }
    const repo = getGitHubRepoSpec(cwd);
    const args = [...gh.prefix, 'secret', 'set', name];
    if (repo) args.push('-R', repo);
    const child = spawn(gh.command, args, {
      stdio: ['pipe', 'inherit', 'inherit'],
      cwd,
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`gh secret set exited with ${code}`))));
    child.stdin.write(value, (err) => {
      if (err) reject(err);
      else child.stdin.end();
    });
  });
}

/**
 * GitHub Actions repository variable that selects the runner for climaybe workflows.
 * Generated workflows use `runs-on: ${{ vars.CLIMAYBE_RUNNER || 'ubuntu-latest' }}`,
 * so an unset variable means GitHub-hosted runners.
 */
export const RUNNER_VARIABLE = 'CLIMAYBE_RUNNER';

/**
 * Validate a self-hosted runner label (e.g. em-railway).
 * Returns true, or an error message string (prompts-style validate result).
 */
export function validateRunnerLabel(label) {
  const v = typeof label === 'string' ? label.trim() : '';
  if (!v) return true; // empty = GitHub-hosted runners
  if (v.length > 100) return 'Runner label must be 100 characters or fewer.';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v)) {
    return 'Use a single runner label: letters, digits, ".", "_" or "-" (e.g. em-railway).';
  }
  return true;
}

/**
 * Read a repository Actions variable value (GitHub). Returns null when unset or on error.
 */
export function getGitHubVariable(name, cwd = process.cwd()) {
  try {
    const gh = resolveGhInvocation(cwd);
    if (!gh) return null;
    const repo = getGitHubRepoSpec(cwd);
    const args = [...gh.prefix, 'variable', 'list', '--json', 'name,value'];
    if (repo) args.push('-R', repo);
    const result = spawnSync(gh.command, args, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
    if (result.status !== 0) return null;
    const data = JSON.parse((result.stdout || '').trim() || '[]');
    if (!Array.isArray(data)) return null;
    const found = data.find((v) => v && v.name === name);
    return found && typeof found.value === 'string' ? found.value : null;
  } catch {
    return null;
  }
}

function runGhVariable(args, cwd) {
  const gh = resolveGhInvocation(cwd);
  if (!gh) throw new Error('GitHub CLI is not available (tried gh and npx gh)');
  const repo = getGitHubRepoSpec(cwd);
  const full = [...gh.prefix, 'variable', ...args];
  if (repo) full.push('-R', repo);
  const result = spawnSync(gh.command, full, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`gh variable ${args[0]} exited with ${result.status}${detail ? `: ${detail}` : ''}`);
  }
}

/**
 * Set a repository Actions variable (not a secret) via gh CLI.
 */
export function setGitHubVariable(name, value, cwd = process.cwd()) {
  runGhVariable(['set', name, '--body', String(value)], cwd);
}

/**
 * Delete a repository Actions variable via gh CLI.
 */
export function deleteGitHubVariable(name, cwd = process.cwd()) {
  runGhVariable(['delete', name], cwd);
}

/**
 * Check if GitLab CLI is installed and authenticated.
 */
export function isGlabAvailable() {
  try {
    execSync('glab auth status', { encoding: 'utf-8', stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if the current repo has a GitLab remote (origin pointing to gitlab.com or common self-hosted hosts).
 */
export function hasGitLabRemote(cwd = process.cwd()) {
  try {
    const url = execSync('git remote get-url origin', { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
    return /gitlab\.com|gitlab\./i.test(url);
  } catch {
    return false;
  }
}

/**
 * Set a project CI/CD variable via glab CLI. Value is passed via stdin to avoid argv exposure.
 */
export function setGitLabVariable(name, value) {
  return new Promise((resolve, reject) => {
    const child = spawn('glab', ['variable', 'set', name, '--masked'], {
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`glab variable set exited with ${code}`))
    );
    child.stdin.write(value, (err) => {
      if (err) reject(err);
      else child.stdin.end();
    });
  });
}

/**
 * Convert store alias to secret suffix (e.g. voldt-norway → VOLDT_NORWAY).
 */
export function aliasToSecretSuffix(alias) {
  return String(alias).replace(/-/g, '_').toUpperCase();
}

/**
 * Get store domain for a theme token secret name (single or SHOPIFY_THEME_ACCESS_TOKEN_<ALIAS>).
 * Returns store domain or null if not found.
 */
export function getStoreUrlForThemeTokenSecret(secretName, stores = []) {
  if (!stores.length) return null;
  if (secretName === 'SHOPIFY_THEME_ACCESS_TOKEN') return stores[0]?.domain ?? null;
  if (!secretName.startsWith('SHOPIFY_THEME_ACCESS_TOKEN_')) return null;
  const suffix = secretName.replace('SHOPIFY_THEME_ACCESS_TOKEN_', '');
  const store = stores.find((s) => aliasToSecretSuffix(s.alias) === suffix);
  return store?.domain ?? null;
}

/**
 * Test theme access token against the store (read-only list). Never logs or persists the token.
 * Returns { ok: true } or { ok: false, error: string }. Safe to call; token only sent to Shopify CLI.
 */
export function validateThemeAccessToken(storeUrl, token) {
  if (!storeUrl || !token) return { ok: false, error: 'Missing store URL or token' };
  return new Promise((resolve) => {
    const child = spawn('shopify', ['theme', 'list', '--store', storeUrl, '--password', token], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      resolve({ ok: false, error: err.code === 'ENOENT' ? 'Shopify CLI not installed (npm install -g @shopify/cli @shopify/theme)' : err.message });
    });
    child.on('close', (code) => {
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, error: stderr.trim() || `Exit code ${code}` });
    });
  });
}

/**
 * Store URL secrets are set from config (store domains added during init), not prompted.
 * Returns [{ name, value }] for SHOPIFY_STORE_URL and/or SHOPIFY_STORE_URL_<ALIAS>.
 */
export function getStoreUrlSecretsFromConfig({ enablePreviewWorkflows, enableBuildWorkflows, mode = 'single', stores = [] }) {
  if (stores.length === 0) return [];
  const isMulti = mode === 'multi' && stores.length > 1;
  const out = [];

  if (isMulti && enablePreviewWorkflows) {
    for (const store of stores) {
      out.push({ name: `SHOPIFY_STORE_URL_${aliasToSecretSuffix(store.alias)}`, value: store.domain });
    }
  }
  if (!isMulti && (enablePreviewWorkflows || enableBuildWorkflows)) {
    out.push({ name: 'SHOPIFY_STORE_URL', value: stores[0].domain });
  }
  if (isMulti && enableBuildWorkflows) {
    const defaultDomain = stores[0]?.domain;
    if (defaultDomain && !out.some((s) => s.name === 'SHOPIFY_STORE_URL')) {
      out.push({ name: 'SHOPIFY_STORE_URL', value: defaultDomain });
    }
  }
  return out;
}

/**
 * Get secrets we need to prompt for (excludes store URLs; those are set from config).
 * Theme token(s) are required when preview is enabled. In multi-store, all Shopify tokens are per-store.
 */
export function getSecretsToPrompt({
  enablePreviewWorkflows,
  enableBuildWorkflows,
  enableLinearWorkflows = false,
  mode = 'single',
  stores = [],
}) {
  const isMulti = mode === 'multi' && stores.length > 1;

  const base = SECRET_DEFINITIONS.filter((s) => {
    if (s.name === 'SHOPIFY_STORE_URL') return false; // set from config
    if (s.condition === 'always') return true;
    if (s.condition === 'preview_or_build') return enablePreviewWorkflows || enableBuildWorkflows;
    if (s.condition === 'preview' && enablePreviewWorkflows) return true;
    if (s.condition === 'build' && enableBuildWorkflows) return true;
    if (s.condition === 'linear' && enableLinearWorkflows) return true;
    return false;
  });

  // Multi-store: theme tokens are optional legacy per-store; client credentials are repo-level
  // (same agency app installed on each store in the org).
  const dropForMulti = isMulti
    ? (s) => s.name !== 'SHOPIFY_THEME_ACCESS_TOKEN'
    : () => true;

  let list = base.filter(dropForMulti);

  // Multi-store: optional legacy Theme Access password per store
  if (isMulti && enablePreviewWorkflows) {
    for (const store of stores) {
      const suffix = aliasToSecretSuffix(store.alias);
      list.push({
        name: `SHOPIFY_THEME_ACCESS_TOKEN_${suffix}`,
        required: false,
        description: `Store ${store.alias}: Legacy Theme Access password (optional if SHOP_CLIENT_ID/SECRET set)`,
        whereToGet:
          'Prefer repo SHOP_CLIENT_ID + SHOP_CLIENT_SECRET. Legacy: Theme Access app password for this store.',
      });
    }
  }

  return list;
}

/**
 * Store URL for a new store (set from store.domain, no prompt).
 */
export function getStoreUrlSecretForNewStore(store) {
  return { name: `SHOPIFY_STORE_URL_${aliasToSecretSuffix(store.alias)}`, value: store.domain };
}

/**
 * Per-store secrets to prompt for when adding a store (URL is set from store.domain).
 */
export function getSecretsToPromptForNewStore(store) {
  const suffix = aliasToSecretSuffix(store.alias);
  return [
    {
      name: `SHOPIFY_THEME_ACCESS_TOKEN_${suffix}`,
      required: false,
      description: `Store ${store.alias}: Legacy Theme Access password (optional if SHOP_CLIENT_ID/SECRET set)`,
      whereToGet:
        'Prefer repo SHOP_CLIENT_ID + SHOP_CLIENT_SECRET when Trafo/your app is installed on this store. Legacy: Theme Access password.',
    },
  ];
}
