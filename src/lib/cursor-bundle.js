import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  lstatSync,
  rmSync,
  copyFileSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Bundled Electric Maybe AI rules, skills, and subagents (shipped under src/cursor/). */
const BUNDLE_ROOT = join(__dirname, '..', 'cursor');

const SKIP_NAMES = new Set(['.DS_Store']);

/** Single source of truth for AI/editor config inside the target repo. */
export const AI_CONFIG_DIR = '.config/ai';

/** Canonical entry doc that the flat editor files (AGENTS.md, CLAUDE.md, …) point at. */
export const AI_RULES_ENTRY = `${AI_CONFIG_DIR}/rules.md`;

/** Shared skills folder that agent skill links point at. */
export const AI_SKILLS_DIR = `${AI_CONFIG_DIR}/skills`;

/**
 * Skill folders that coding agents look in (Claude Code, Codex and other AGENTS.md agents).
 * The harness links each one to {@link AI_SKILLS_DIR}.
 */
export const HARNESS_SKILL_LINKS = ['.claude/skills', '.agents/skills'];

/** When harness is enabled, Claude/AGENTS bridges point at the constitution file. */
export const HARNESS_AGENTS_ENTRY = 'AGENTS.md';

/**
 * Editor "bridges" — each maps an editor's expected path to the shared source of truth.
 * `kind: 'dir'` links a folder (the editor reads rules/skills/agents from it);
 * `kind: 'file'` links a single instructions file to the combined rules entry doc.
 */
export const EDITOR_BRIDGES = {
  cursor: { label: 'Cursor', bridges: [{ link: '.cursor', target: AI_CONFIG_DIR, kind: 'dir' }] },
  windsurf: { label: 'Windsurf', bridges: [{ link: '.windsurf', target: AI_CONFIG_DIR, kind: 'dir' }] },
  cline: { label: 'Cline / Roo Code', bridges: [{ link: '.clinerules', target: AI_CONFIG_DIR, kind: 'dir' }] },
  claude: { label: 'Claude Code', bridges: [{ link: 'CLAUDE.md', target: AI_RULES_ENTRY, kind: 'file' }] },
  copilot: {
    label: 'GitHub Copilot / VS Code',
    bridges: [{ link: '.github/copilot-instructions.md', target: AI_RULES_ENTRY, kind: 'file' }],
  },
  agents: { label: 'Other editors (AGENTS.md)', bridges: [{ link: 'AGENTS.md', target: AI_RULES_ENTRY, kind: 'file' }] },
};

/**
 * Resolve bridge target path, redirecting Claude/AGENTS bridges to AGENTS.md when harness is on.
 * @param {{ link: string, target: string, kind: string }} bridge
 * @param {{ harness?: boolean }} [opts]
 */
export function resolveBridgeTarget(bridge, { harness = false } = {}) {
  if (
    harness &&
    bridge.kind === 'file' &&
    (bridge.link === 'CLAUDE.md' || bridge.link === 'AGENTS.md')
  ) {
    return HARNESS_AGENTS_ENTRY;
  }
  return bridge.target;
}

function isHarnessConfigEnabled(cwd) {
  try {
    const configPath = join(cwd, 'climaybe.config.json');
    if (!existsSync(configPath)) return false;
    const cfg = JSON.parse(readFileSync(configPath, 'utf-8'));
    return cfg?.harness === true;
  } catch {
    return false;
  }
}

const RULES_ENTRY_CONTENT = `# Electric Maybe — AI ruleset

This file is the shared entry point for AI/editor assistants working in this repo.
The real content lives in \`${AI_CONFIG_DIR}/\`; every editor reads it through a bridge
file or symlink, so there is a single source of truth and nothing to duplicate.

- **Rules:** \`${AI_CONFIG_DIR}/rules/\` — start with \`00-rule-index.mdc\`
- **Skills:** \`${AI_CONFIG_DIR}/skills/\`
- **Agents / subagents:** \`${AI_CONFIG_DIR}/agents/\`

Edit files under \`${AI_CONFIG_DIR}/\` only. Bridges (\`.cursor\`, \`.windsurf\`,
\`.clinerules\`, \`AGENTS.md\`, \`CLAUDE.md\`, \`.github/copilot-instructions.md\`) point back
here, so a change is picked up by every editor at once. With the harness on,
\`.claude/skills\` and \`.agents/skills\` link to \`${AI_CONFIG_DIR}/skills/\` too.
`;

const isWindows = process.platform === 'win32';

/**
 * Recursively copy directory tree; skips junk files (e.g. .DS_Store).
 * @param {string} src
 * @param {string} dest
 */
function copyTree(src, dest) {
  if (!existsSync(src)) return;
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(src)) {
    if (SKIP_NAMES.has(name)) continue;
    const from = join(src, name);
    const to = join(dest, name);
    if (statSync(from).isDirectory()) {
      copyTree(from, to);
    } else {
      copyFileSync(from, to);
    }
  }
}

/**
 * Remove an existing bridge path only when it is safe (symlink or missing).
 * Never deletes a regular file or non-symlink directory.
 * @returns {'absent' | 'removed-symlink' | 'skipped-regular'}
 */
function removeBridgeIfSafe(path) {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      rmSync(path, { recursive: true, force: true });
      return 'removed-symlink';
    }
    return 'skipped-regular';
  } catch {
    return 'absent';
  }
}

/**
 * Create one editor bridge to the shared source of truth.
 * Prefers a symlink (so there is zero duplication); falls back to copying when the
 * platform refuses symlinks (e.g. Windows without privilege).
 * Never deletes or replaces a regular file — skips and warns instead.
 * @returns {{ link: string, mode: 'symlink' | 'copy' | 'skipped', warning?: string }}
 */
export function createBridge(cwd, { link, target, kind }) {
  const linkPath = join(cwd, link);
  const absTarget = join(cwd, target);
  mkdirSync(dirname(linkPath), { recursive: true });

  const removal = removeBridgeIfSafe(linkPath);
  if (removal === 'skipped-regular') {
    const warning = `Skipped bridge ${link}: a regular file/directory already exists (will not overwrite).`;
    return { link, mode: 'skipped', warning };
  }

  try {
    if (kind === 'dir') {
      // Junctions on Windows need an absolute target and no privilege; POSIX uses a
      // relative symlink so the repo stays portable when moved or cloned.
      const symType = isWindows ? 'junction' : 'dir';
      const symTarget = isWindows ? absTarget : relative(dirname(linkPath), absTarget);
      symlinkSync(symTarget, linkPath, symType);
    } else {
      const symTarget = relative(dirname(linkPath), absTarget);
      symlinkSync(symTarget, linkPath, 'file');
    }
    return { link, mode: 'symlink' };
  } catch {
    // Fallback: copy so the file/folder still exists even without symlink support.
    // Only reached when the path is absent (we never overwrite regular files above).
    if (kind === 'dir') {
      copyTree(absTarget, linkPath);
    } else {
      copyFileSync(absTarget, linkPath);
    }
    return { link, mode: 'copy' };
  }
}

/**
 * Link `.claude/skills` and `.agents/skills` to `.config/ai/skills`.
 * Symlink first; copy where the platform blocks symlinks.
 * Never touches a path that already exists (file, folder or any symlink).
 *
 * @param {string} [cwd]
 * @param {{ dryRun?: boolean }} [opts]
 * @returns {Array<{ link: string, mode: 'symlink' | 'copy' | 'would-create' | 'exists' | 'pending' }>}
 *   `pending` = `.config/ai/skills` is not installed yet, so nothing was linked.
 */
export function linkHarnessSkills(cwd = process.cwd(), { dryRun = false } = {}) {
  const targetExists = existsSync(join(cwd, AI_SKILLS_DIR));
  return HARNESS_SKILL_LINKS.map((link) => {
    try {
      lstatSync(join(cwd, link));
      return { link, mode: 'exists' };
    } catch {
      // absent — safe to create
    }
    if (!targetExists) return { link, mode: 'pending' };
    if (dryRun) return { link, mode: 'would-create' };
    const { mode } = createBridge(cwd, { link, target: AI_SKILLS_DIR, kind: 'dir' });
    return { link, mode };
  });
}

/**
 * Install the Electric Maybe AI bundle into `.config/ai/` (single source of truth) and
 * create bridge files/symlinks for the chosen editors.
 *
 * @param {string} [cwd] - Working directory (default process.cwd())
 * @param {{ editors?: string[], harness?: boolean }} [opts] - Editor keys from EDITOR_BRIDGES (default: ['cursor'])
 * @returns {{ ok: boolean, editors: string[], bridges: Array<{link: string, mode: string, warning?: string}>, warnings: string[] }}
 */
export function scaffoldAiConfig(cwd = process.cwd(), { editors = ['cursor'], harness } = {}) {
  const rulesSrc = join(BUNDLE_ROOT, 'rules');
  const skillsSrc = join(BUNDLE_ROOT, 'skills');
  const agentsSrc = join(BUNDLE_ROOT, 'agents');
  if (!existsSync(rulesSrc) || !existsSync(skillsSrc) || !existsSync(agentsSrc)) {
    return { ok: false, editors: [], bridges: [], warnings: [] };
  }

  const harnessEnabled = harness ?? isHarnessConfigEnabled(cwd);

  const aiRoot = join(cwd, AI_CONFIG_DIR);
  copyTree(rulesSrc, join(aiRoot, 'rules'));
  copyTree(skillsSrc, join(aiRoot, 'skills'));
  copyTree(agentsSrc, join(aiRoot, 'agents'));
  writeFileSync(join(cwd, AI_RULES_ENTRY), RULES_ENTRY_CONTENT, 'utf-8');

  const selected = editors.filter((key) => EDITOR_BRIDGES[key]);
  const bridges = [];
  const warnings = [];
  for (const key of selected) {
    for (const bridge of EDITOR_BRIDGES[key].bridges) {
      const target = resolveBridgeTarget(bridge, { harness: harnessEnabled });
      const result = createBridge(cwd, { ...bridge, target });
      bridges.push(result);
      if (result.warning) warnings.push(result.warning);
    }
  }
  if (harnessEnabled) {
    for (const result of linkHarnessSkills(cwd)) {
      if (result.mode === 'symlink' || result.mode === 'copy') bridges.push(result);
    }
  }
  return { ok: true, editors: selected, bridges, warnings };
}

/**
 * Pretty-print the outcome of scaffoldAiConfig() with picocolors. Lazily imported so
 * this module stays usable in non-CLI contexts (tests) without color deps.
 * @param {ReturnType<typeof scaffoldAiConfig>} result
 * @param {{ pc: import('picocolors').Picocolors }} deps
 */
export function logAiConfigResult(result, { pc }) {
  if (!result.ok) {
    console.log(pc.yellow('  AI ruleset not found in this climaybe install (skipped).'));
    return;
  }
  console.log(pc.green(`  Electric Maybe AI ruleset → ${AI_CONFIG_DIR}/ (rules, skills, agents)`));
  if (result.bridges.length > 0) {
    const active = result.bridges.filter((b) => b.mode !== 'skipped');
    if (active.length > 0) {
      const links = active.map((b) => (b.mode === 'copy' ? `${b.link} (copy)` : b.link));
      console.log(pc.dim(`  Editor bridges: ${links.join(', ')}`));
    }
    if (result.bridges.some((b) => b.mode === 'copy')) {
      console.log(pc.dim('  (Some bridges were copied because this platform blocked symlinks.)'));
    }
    for (const b of result.bridges) {
      if (b.mode === 'skipped' && b.warning) console.log(pc.yellow(`  ${b.warning}`));
    }
  }
  console.log(pc.dim(`  Edit rules in ${AI_CONFIG_DIR}/ — every bridged editor reads the same files.`));
}

/**
 * Back-compat wrapper for callers that only want the Cursor bridge.
 * @param {string} [cwd]
 * @returns {boolean} false if bundle source is missing (broken install)
 */
export function scaffoldCursorBundle(cwd = process.cwd()) {
  return scaffoldAiConfig(cwd, { editors: ['cursor'] }).ok;
}
