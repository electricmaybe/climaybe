import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { watchTree } from './watch.js';
import { join } from 'node:path';
import pc from 'picocolors';
import { readConfig, getStoreDomainFromBranch } from './config.js';
import { prepareMultiStoreForServe } from './serve-multi-store.js';
import { buildScripts } from './build-scripts.js';
import { buildSchemas } from './schema-builder.js';
import { runShopify } from './shopify-cli.js';
import { themeRelativePath } from './theme-check.js';

function tagLabel(tag, color = (s) => s) {
  return color(`[${tag}]`);
}

function writeTaggedLine(tag, color, line, stream = process.stdout) {
  const text = String(line || '').trimEnd();
  if (!text) return;
  stream.write(`${tagLabel(tag, color)} ${text}\n`);
}

function writeTaggedChunk(tag, color, chunk, stream = process.stdout) {
  for (const line of String(chunk || '').split('\n')) {
    if (!line) continue;
    writeTaggedLine(tag, color, line, stream);
  }
}

function printServeStartupHeader() {
  console.log(pc.bold('\n  climaybe — serve startup\n'));
}

function getPackageDir() {
  return process.env.CLIMAYBE_PACKAGE_DIR || process.cwd();
}

function binPath(binName) {
  // Resolve to this package's bundled .bin (works for npx + installed package).
  return join(getPackageDir(), 'node_modules', '.bin', binName);
}

function spawnLogged(
  command,
  args,
  { name, cwd = process.cwd(), env = process.env, stdio = 'inherit', tag = null, color = (s) => s } = {}
) {
  const child = spawn(command, args, {
    cwd,
    env,
    stdio,
    shell: process.platform === 'win32',
  });
  if (stdio === 'pipe') {
    if (child.stdout) child.stdout.on('data', (buf) => writeTaggedChunk(tag || name, color, String(buf), process.stdout));
    if (child.stderr) child.stderr.on('data', (buf) => writeTaggedChunk(tag || name, color, String(buf), process.stderr));
  }

  child.on('exit', (code, signal) => {
    if (signal) {
      writeTaggedLine(tag || name, color, `exited with signal ${signal}`);
      return;
    }
    if (code && code !== 0) {
      writeTaggedLine(tag || name, color, `exited with code ${code}`, process.stderr);
    }
  });

  return child;
}

export const CSS_ENTRYPOINTS = [
  { input: '_styles/main.css', output: 'assets/style.css' },
  { input: '_styles/critical.css', output: 'assets/critical.css' },
];

export function getPresentCssEntrypoints(cwd = process.cwd()) {
  return CSS_ENTRYPOINTS.filter(({ input }) => existsSync(join(cwd, input)));
}

function runTailwind(args, { cwd = process.cwd(), env = process.env, name = 'tailwind' } = {}) {
  return spawnLogged(
    'npx',
    ['-y', '--package', '@tailwindcss/cli@latest', '--package', 'tailwindcss@latest', 'tailwindcss', ...args],
    { name, cwd, env, stdio: 'pipe', tag: 'tailwind', color: pc.blue }
  );
}

function runTailwindForEntrypoints({ cwd = process.cwd(), env = process.env, watch = false, minify = false } = {}) {
  const entrypoints = getPresentCssEntrypoints(cwd);
  const processes = [];

  for (const { input, output } of entrypoints) {
    const args = ['-i', input, '-o', output];
    if (watch) args.push('--watch');
    if (minify) args.push('--minify');
    processes.push(runTailwind(args, { cwd, env, name: 'tailwind' }));
    writeTaggedLine(
      'tailwind',
      pc.blue,
      watch ? `watching ${input} -> ${output}` : `building ${input} -> ${output}`
    );
  }

  if (entrypoints.length === 0) {
    writeTaggedLine('tailwind', pc.blue, 'skipped (no _styles/main.css or _styles/critical.css)');
  }

  return processes;
}

function safeClose(w) {
  if (!w) return;
  try {
    w.close?.();
  } catch {
    // ignore
  }
}

function safeKill(child) {
  if (!child || typeof child.kill !== 'function') return;
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
}

function writeThemeCheckErrorsOnly(chunk, stream = process.stdout) {
  for (const line of String(chunk || '').split('\n')) {
    if (!line) continue;
    if (/warning/i.test(line)) continue;
    writeTaggedLine('theme-check', pc.red, line, stream);
  }
}

export function collectThemeCheckOffenses(payload) {
  const out = [];
  const visit = (value, inheritedPath = '') => {
    if (!value) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, inheritedPath);
      return;
    }
    if (typeof value !== 'object') return;

    const localPath =
      value.filePath ||
      value.path ||
      value.file ||
      value.file_path ||
      value.relative_path ||
      value.source ||
      inheritedPath ||
      '';

    if (typeof value.severity === 'string' && typeof value.message === 'string') {
      out.push({ ...value, __path: localPath || inheritedPath || '' });
      return;
    }

    if (Array.isArray(value.offenses)) {
      for (const offense of value.offenses) visit(offense, localPath || inheritedPath);
    }
    if (Array.isArray(value.checks)) {
      for (const check of value.checks) visit(check, localPath || inheritedPath);
    }

    for (const [key, nested] of Object.entries(value)) {
      if (key === 'offenses' || key === 'checks') continue;
      visit(nested, localPath || inheritedPath);
    }
  };
  visit(payload);
  return out;
}

function themeCheckOffenseFile(offense) {
  return (
    offense.__path ||
    offense.filePath ||
    offense.path ||
    offense.file ||
    offense.file_path ||
    offense.relative_path ||
    ''
  );
}

function themeCheckOffenseLine(offense) {
  const line =
    offense.start_line ??
    offense.startLine ??
    offense.startRow ??
    offense.start_row ??
    offense.line ??
    offense.line_number ??
    offense.row;
  return line == null || line === '' ? '' : String(line);
}

export function formatThemeCheckError(offense, { cwd = process.cwd() } = {}) {
  const file = themeCheckOffenseFile(offense);
  const line = themeCheckOffenseLine(offense) || '?';
  const check = offense.check || offense.check_name || 'theme-check';
  const message = offense.message || '';
  const safeFile = themeRelativePath(file, cwd) || 'unknown';
  return `${pc.cyan(safeFile)}:${pc.yellow(String(line))} ${pc.magenta(`[${check}]`)} ${pc.white(message)}`;
}

function runThemeCheckFiltered({ cwd = process.cwd() } = {}) {
  let stdout = '';
  let stderr = '';
  const child = runShopify(['theme', 'check', '--fail-level', 'error', '--output', 'json'], {
    cwd,
    name: 'theme-check',
    stdio: 'pipe',
    onStdout: (chunk) => {
      stdout += String(chunk || '');
    },
    onStderr: (chunk) => {
      stderr += String(chunk || '');
    },
  });
  child.on('exit', () => {
    const trimmed = stdout.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        const offenses = collectThemeCheckOffenses(parsed).filter(
          (offense) => String(offense.severity || '').toLowerCase() === 'error'
        );
        const seen = new Set();
        for (const offense of offenses) {
          const key = JSON.stringify([
            themeCheckOffenseFile(offense),
            themeCheckOffenseLine(offense),
            offense.check || offense.check_name || '',
            offense.message || '',
          ]);
          if (seen.has(key)) continue;
          seen.add(key);
          writeTaggedLine('theme-check', pc.red, formatThemeCheckError(offense, { cwd }), process.stderr);
        }
      } catch {
        writeThemeCheckErrorsOnly(stdout, process.stdout);
      }
    }
    if (stderr.trim()) {
      writeThemeCheckErrorsOnly(stderr, process.stderr);
    }
  });
  return child;
}

/**
 * @param {{ cwd?: string; skipMultiStorePrep?: boolean }} [opts]
 * @returns {Promise<import('node:child_process').ChildProcess | null>} Null when multi-store prep failed or was cancelled.
 */
export async function serveShopify({ cwd = process.cwd(), skipMultiStorePrep = false } = {}) {
  if (!skipMultiStorePrep) {
    const ok = await prepareMultiStoreForServe(cwd);
    if (!ok) return null;
  }
  const config = readConfig(cwd) || {};
  const branchStore = getStoreDomainFromBranch(cwd);
  const store = branchStore || config.default_store || config.store || '';
  const args = ['theme', 'dev', '--theme-editor-sync'];
  if (store) args.push(`--store=${store}`);
  // Keep Shopify on inherited stdio so reconciliation prompts remain interactive.
  return runShopify(args, { cwd, name: 'shopify' });
}

export function serveAssets({ cwd = process.cwd(), includeThemeCheck = false } = {}) {
  printServeStartupHeader();
  const env = { ...process.env, NODE_ENV: 'production' };
  const tailwind = runTailwindForEntrypoints({ cwd, env, watch: true });

  // Optional dev MCP (non-blocking if missing). @shopify/dev-mcp pulls hydrogen (peers react-router 7.12)
  // alongside react-router 7.13 — npm warns with ERESOLVE unless legacy peer resolution is enabled.
  const devMcpEnv = { ...process.env, npm_config_legacy_peer_deps: 'true' };
  const devMcp = spawnLogged('npx', ['-y', '@shopify/dev-mcp@latest'], {
    name: 'dev-mcp',
    cwd,
    env: devMcpEnv,
  });

  const scriptsDir = join(cwd, '_scripts');
  if (existsSync(scriptsDir)) {
    try {
      const { removed } = buildScripts({ cwd });
      writeTaggedLine('scripts', pc.yellow, 'built (initial)');
      if (removed?.length) {
        writeTaggedLine('scripts', pc.yellow, `removed ${removed.length} orphan asset(s): ${removed.join(', ')}`);
      }
    } catch (err) {
      writeTaggedLine('scripts', pc.yellow, `initial build failed: ${err.message}`, process.stderr);
    }
  } else {
    writeTaggedLine('scripts', pc.yellow, 'skipped (missing _scripts/)');
  }
  const scriptsWatch = existsSync(scriptsDir)
    ? watchTree({
        rootDir: scriptsDir,
        ignore: (p) => p.includes('node_modules') || p.includes('/assets/') || p.includes('/.git/'),
        debounceMs: 300,
        onChange: () => {
          try {
            const { removed } = buildScripts({ cwd });
            writeTaggedLine('scripts', pc.yellow, 'rebuilt');
            if (removed?.length) {
              writeTaggedLine('scripts', pc.yellow, `removed ${removed.length} orphan asset(s): ${removed.join(', ')}`);
            }
          } catch (err) {
            writeTaggedLine('scripts', pc.yellow, `build failed: ${err.message}`, process.stderr);
          }
        },
      })
    : null;

  const schemasDir = join(cwd, '_schemas');
  const hasSchemas = existsSync(schemasDir);
  if (hasSchemas) {
    try {
      const result = buildSchemas({ cwd });
      if (result.processed.length > 0) {
        writeTaggedLine('schema', pc.green, `built ${result.processed.length} file(s) (initial)`);
      }
      if (result.errors.length > 0) {
        for (const e of result.errors) {
          writeTaggedLine('schema', pc.green, `error: ${e.section} — ${e.error}`, process.stderr);
        }
      }
    } catch (err) {
      writeTaggedLine('schema', pc.green, `initial build failed: ${err.message}`, process.stderr);
    }
  } else {
    writeTaggedLine('schema', pc.green, 'skipped (missing _schemas/)');
  }

  const schemasWatch = hasSchemas
    ? watchTree({
        rootDir: schemasDir,
        ignore: (p) => p.includes('node_modules') || p.includes('/.git/'),
        debounceMs: 300,
        onChange: () => {
          try {
            const result = buildSchemas({ cwd });
            if (result.processed.length > 0) {
              writeTaggedLine('schema', pc.green, `rebuilt ${result.processed.length} file(s)`);
            }
            if (result.errors.length > 0) {
              for (const e of result.errors) {
                writeTaggedLine('schema', pc.green, `error: ${e.section} — ${e.error}`, process.stderr);
              }
            }
          } catch (err) {
            writeTaggedLine('schema', pc.green, `build failed: ${err.message}`, process.stderr);
          }
        },
      })
    : null;

  let themeCheckRunning = false;
  let themeCheckQueued = false;
  const runThemeCheck = () => {
    if (themeCheckRunning) {
      themeCheckQueued = true;
      return;
    }
    themeCheckRunning = true;
    const child = runThemeCheckFiltered({ cwd });
    child.on('exit', () => {
      themeCheckRunning = false;
      if (themeCheckQueued) {
        themeCheckQueued = false;
        runThemeCheck();
      }
    });
  };

  const themeCheckWatch =
    includeThemeCheck
      ? watchTree({
          rootDir: cwd,
          ignore: (p) =>
            p.includes('/node_modules/') ||
            p.includes('/assets/') ||
            p.includes('/.git/') ||
            p.includes('/_scripts/') ||
            p.includes('/_styles/') ||
            p.includes('/_schemas/'),
          debounceMs: 800,
          onChange: () => {
            runThemeCheck();
          },
        })
      : null;

  if (includeThemeCheck) {
    writeTaggedLine('theme-check', pc.red, 'running initial scan (errors only)');
    runThemeCheck();
  } else {
    writeTaggedLine('theme-check', pc.red, 'disabled');
  }

  const cleanup = () => {
    safeClose(scriptsWatch);
    safeClose(schemasWatch);
    safeClose(themeCheckWatch);
    for (const proc of tailwind) safeKill(proc);
    safeKill(devMcp);
  };

  return { tailwind, devMcp, scriptsWatch, schemasWatch, themeCheckWatch, cleanup };
}

export async function serveAll({ cwd = process.cwd(), includeThemeCheck = false } = {}) {
  const prepOk = await prepareMultiStoreForServe(cwd);
  if (!prepOk) {
    const noop = () => {};
    return { cleanup: noop };
  }

  // Start assets first, then bring up Shopify after a short delay.
  const assets = serveAssets({ cwd, includeThemeCheck });
  let shopify = null;
  const shopifyStartDelayMs = 2500;
  const shopifyTimer = setTimeout(() => {
    void (async () => {
      shopify = await serveShopify({ cwd, skipMultiStorePrep: true });
      if (shopify) {
        shopify.on('exit', () => {
          cleanup();
        });
      } else {
        cleanup();
      }
    })();
  }, shopifyStartDelayMs);
  console.log(pc.dim(`  Waiting ${shopifyStartDelayMs}ms before starting Shopify...`));

  const cleanup = () => {
    clearTimeout(shopifyTimer);
    assets?.cleanup?.();
    safeKill(shopify);
  };

  const handleSignal = () => cleanup();
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  return { cleanup };
}

export function lintAll({ cwd = process.cwd() } = {}) {
  // Keep these intentionally simple wrappers; users can run the underlying tools directly if desired.
  const eslint = spawnLogged(binPath('eslint'), ['./assets/*.js', '--config', '.config/eslint.config.mjs'], {
    name: 'eslint',
    cwd,
  });
  const stylelint = spawnLogged(
    binPath('stylelint'),
    ['./assets/*.css', '--config', '.config/.stylelintrc.json'],
    { name: 'stylelint', cwd }
  );
  const themeCheck = runThemeCheckFiltered({ cwd });
  return { eslint, stylelint, themeCheck };
}

export function buildAll({ cwd = process.cwd() } = {}) {
  const env = { ...process.env, NODE_ENV: 'production' };

  let schemasOk = true;
  try {
    const schemaResult = buildSchemas({ cwd });
    if (schemaResult.processed.length > 0) {
      writeTaggedLine('schema', pc.green, `built ${schemaResult.processed.length} section(s)`);
    }
    if (schemaResult.errors.length > 0) {
      for (const e of schemaResult.errors) {
        writeTaggedLine('schema', pc.green, `error: ${e.section} — ${e.error}`, process.stderr);
      }
      schemasOk = false;
    }
  } catch (err) {
    console.log(pc.red(`\n  build-schemas failed: ${err.message}\n`));
    schemasOk = false;
  }

  let scriptsOk = true;
  try {
    const { removed } = buildScripts({ cwd });
    if (removed?.length) {
      writeTaggedLine('scripts', pc.yellow, `removed ${removed.length} orphan asset(s): ${removed.join(', ')}`);
    }
  } catch (err) {
    console.log(pc.red(`\n  build-scripts failed: ${err.message}\n`));
    scriptsOk = false;
  }
  const tailwind = runTailwindForEntrypoints({ cwd, env, minify: true });
  return { schemasOk, scriptsOk, tailwind };
}

