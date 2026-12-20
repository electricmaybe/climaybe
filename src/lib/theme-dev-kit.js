import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import pc from 'picocolors';
import { readConfig, readPkg, writePkg, writeClimaybeConfig } from './config.js';
import { getLatestTagVersion } from './git.js';

const DEFAULT_PORT = 9295;
const LIGHTHOUSERC_FILE = '.lighthouserc.js';

// .lighthouserc.js as releases up to 3.20.4 wrote it. Kept only so an unchanged
// copy can be told apart from one that was edited by hand.
const LEGACY_LIGHTHOUSERC = `module.exports = {
  ci: {
    collect: {
      url: ['http://localhost:9292'],
      startServerCommand: 'shopify theme serve',
      startServerReadyPattern: 'Preview your theme',
      startServerReadyTimeout: 60000,
      settings: {
        chromeFlags: '--no-sandbox --disable-dev-shm-usage',
      },
    },
    assert: {
      assertions: {
        'categories:performance': ['warn', { minScore: 0.9 }],
        'categories:accessibility': ['warn', { minScore: 0.9 }],
        'categories:best-practices': ['warn', { minScore: 0.9 }],
        'categories:seo': ['warn', { minScore: 0.9 }],
      },
    },
    upload: {
      target: 'temporary-public-storage',
    },
  },
};
`;

// The first dev kit release had no `settings` block.
const LEGACY_LIGHTHOUSERC_V1 = LEGACY_LIGHTHOUSERC.replace(/      settings: \{\n.*\n      \},\n/, '');

const DEV_KIT_FILES = {
  '.theme-check.yml': `root: .

extends: theme-check:recommended

ignore:
  - node_modules/*
  - _styles/
`,
  '.shopifyignore': `_styles
_scripts
.cursor
.cursorrules
.config
.windsurf
.clinerules
AGENTS.md
CLAUDE.md
init.sh
feature_list.json
.backups
.github
.vscode
tools
stores
node_modules
.gitignore
LICENSE
package.json
package-lock.json
yarn-error.log
yarn.lock
*.md
`,
  '.prettierrc': `{
  "tabWidth": 2,
  "useTabs": false,
  "plugins": ["@shopify/prettier-plugin-liquid"]
}
`,
  [LIGHTHOUSERC_FILE]: `// Local Lighthouse run: \`lhci autorun\` starts the theme dev server and audits it.
// Not used in CI: lighthouse.yml removes it so the Lighthouse CI action's own config is loaded.
const { port = 9295, default_store: store } = require('./climaybe.config.json');

module.exports = {
  ci: {
    collect: {
      url: [\`http://localhost:\${port}\`],
      startServerCommand: \`shopify theme dev --port=\${port}\${store ? \` --store=\${store}\` : ''}\`,
      startServerReadyPattern: 'Preview your theme',
      startServerReadyTimeout: 60000,
      settings: {
        chromeFlags: '--no-sandbox --disable-dev-shm-usage',
      },
    },
    assert: {
      assertions: {
        'categories:performance': ['warn', { minScore: 0.9 }],
        'categories:accessibility': ['warn', { minScore: 0.9 }],
        'categories:best-practices': ['warn', { minScore: 0.9 }],
        'categories:seo': ['warn', { minScore: 0.9 }],
      },
    },
    upload: {
      target: 'temporary-public-storage',
    },
  },
};
`,
};

const VSCODE_TASKS_FILE = '.vscode/tasks.json';
const VSCODE_TASKS_CONTENT = `{
  "version": "2.0.0",
  "tasks": [
    {
      "label": "Climaybe Serve",
      "type": "shell",
      "command": "climaybe serve",
      "isBackground": true,
      "presentation": {
        "echo": true,
        "reveal": "always",
        "focus": true,
        "panel": "shared",
        "group": "develop",
        "showReuseMessage": false,
        "clear": true
      },
      "problemMatcher": []
    }
  ]
}
`;

const GITIGNORE_BLOCK = `# climaybe: theme dev kit (managed)
.vscode
node_modules/
.DS_Store
**/.DS_Store
assets/style.css
assets/critical.css
assets/index.js
.shopify
.vercel
`;

function ensureParent(path) {
  mkdirSync(dirname(path), { recursive: true });
}

function mergeGitignore(cwd = process.cwd()) {
  const path = join(cwd, '.gitignore');
  if (!existsSync(path)) {
    writeFileSync(path, GITIGNORE_BLOCK, 'utf-8');
    return;
  }
  const current = readFileSync(path, 'utf-8');
  const marker = '# climaybe: theme dev kit (managed)';
  if (current.includes(marker)) {
    const lines = current.split('\n');
    const start = lines.findIndex((line) => line.trim() === marker);
    if (start >= 0) {
      let end = start + 1;
      while (end < lines.length && lines[end].trim() !== '') end += 1;
      const before = lines.slice(0, start).join('\n').trimEnd();
      const after = lines.slice(end).join('\n').trim();
      const segments = [before, GITIGNORE_BLOCK.trimEnd(), after].filter(Boolean);
      writeFileSync(path, `${segments.join('\n\n')}\n`, 'utf-8');
      return;
    }
  }
  const next = `${current.trimEnd()}\n\n${GITIGNORE_BLOCK.trimEnd()}`;
  writeFileSync(path, `${next}\n`, 'utf-8');
}

function mergePackageJson({ packageName = 'shopify-theme', cwd = process.cwd() } = {}) {
  let pkg = readPkg(cwd);
  if (!pkg) {
    let version = '0.1.0';
    try {
      const fromTags = getLatestTagVersion(cwd);
      if (fromTags) version = fromTags;
    } catch {
      // not a git repo or no semver tags found
    }
    pkg = { name: packageName, version, private: true };
  }
  if (!pkg.description) {
    pkg.description = 'Customizable modular development environment for blazing-fast Shopify theme creation';
  }
  if (!pkg.author) {
    pkg.author = 'Electric Maybe <hello@electricmaybe.com>';
  }
  pkg.dependencies = { ...(pkg.dependencies || {}) };
  pkg.devDependencies = { ...(pkg.devDependencies || {}) };

  // Ensure teammates can run climaybe + Tailwind after plain npm install.
  const cliVersion = process.env.CLIMAYBE_PACKAGE_VERSION;
  const climaybeRange = /^\d+\.\d+\.\d+/.test(String(cliVersion || '')) ? `^${cliVersion}` : 'latest';
  if (!pkg.dependencies.climaybe) pkg.dependencies.climaybe = climaybeRange;
  if (pkg.devDependencies.climaybe) delete pkg.devDependencies.climaybe;
  if (!pkg.devDependencies.tailwindcss) pkg.devDependencies.tailwindcss = 'latest';

  writePkg(pkg, cwd);
}

/**
 * True when .lighthouserc.js exists and is not a version climaybe generated.
 * Such a file is never overwritten. Line endings and trailing blank lines are ignored.
 */
function hasCustomLighthouserc(cwd) {
  const path = join(cwd, LIGHTHOUSERC_FILE);
  if (!existsSync(path)) return false;
  const normalize = (text) => text.replace(/\r\n/g, '\n').trimEnd();
  const current = normalize(readFileSync(path, 'utf-8'));
  const generated = [DEV_KIT_FILES[LIGHTHOUSERC_FILE], LEGACY_LIGHTHOUSERC, LEGACY_LIGHTHOUSERC_V1];
  return !generated.some((text) => normalize(text) === current);
}

/** Existing dev kit files that scaffoldThemeDevKit() will replace. */
export function getDevKitExistingFiles({ includeVSCodeTasks = true, cwd = process.cwd() } = {}) {
  const paths = Object.keys(DEV_KIT_FILES);
  if (includeVSCodeTasks) paths.push(VSCODE_TASKS_FILE);
  const keepLighthouserc = hasCustomLighthouserc(cwd);
  return paths.filter((p) => existsSync(join(cwd, p)) && !(p === LIGHTHOUSERC_FILE && keepLighthouserc));
}

export function scaffoldThemeDevKit({
  includeVSCodeTasks = true,
  defaultStoreDomain = '',
  packageName = 'shopify-theme',
  cwd = process.cwd(),
} = {}) {
  const keepLighthouserc = hasCustomLighthouserc(cwd);
  if (keepLighthouserc) {
    console.log(pc.yellow(`  Kept ${LIGHTHOUSERC_FILE}: it was changed by hand, so it was not updated.`));
    console.log(pc.dim('  The Lighthouse CI workflow ignores it. For the current default, delete it and run "climaybe update".'));
  }
  for (const [rel, content] of Object.entries(DEV_KIT_FILES)) {
    if (rel === LIGHTHOUSERC_FILE && keepLighthouserc) continue;
    const dest = join(cwd, rel);
    ensureParent(dest);
    writeFileSync(dest, content, 'utf-8');
  }
  if (includeVSCodeTasks) {
    const dest = join(cwd, VSCODE_TASKS_FILE);
    ensureParent(dest);
    writeFileSync(dest, VSCODE_TASKS_CONTENT, 'utf-8');
  }
  mergeGitignore(cwd);
  mergePackageJson({ packageName, cwd });

  // New source-of-truth config file for climaybe (local dev + CI).
  // We intentionally keep package.json changes minimal (no script injection).
  writeClimaybeConfig(
    {
      port: readConfig(cwd)?.port ?? DEFAULT_PORT,
      default_store: defaultStoreDomain || undefined,
      dev_kit: true,
      vscode_tasks: includeVSCodeTasks,
      project_type: 'theme',
    },
    cwd
  );
}
