import { mkdtempSync, rmSync, existsSync, readFileSync, lstatSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { scaffoldAiConfig, scaffoldCursorBundle } from '../../src/lib/cursor-bundle.js';

const RULES_SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'cursor', 'rules');

const FIGMA_COLLECTION_CATALOG = [
  '01.01 Theme/Primitives',
  '01.02 Theme/Brand',
  '02.01 Base/Sizes',
  '02.02 Base/Colors',
  '02.03 Base/Alphacolors',
  '03.01 Components/Sizes',
  '03.02 Components/Colors',
];

function assertDiscoveryContract(text, label) {
  assert.ok(!text.includes('7-collection'), `${label} must not treat 7-collection as SSOT`);
  assert.ok(!text.includes('Alphacolors'), `${label} must not bake Alphacolors`);
  assert.ok(!text.includes('brand-educational'), `${label} must not prescribe brand-educational`);
  assert.ok(!text.includes('brand-industrial'), `${label} must not prescribe brand-industrial`);
  assert.doesNotMatch(
    text,
    /primary\s*\|\s*secondary\s*\|\s*muted\s*\|\s*accent\s*\|\s*contrast\s*\|\s*elevated/,
    `${label} must not lock a six-tone list`
  );
  for (const collection of FIGMA_COLLECTION_CATALOG) {
    assert.ok(!text.includes(collection), `${label} must not bake ${collection}`);
  }
}

describe('cursor-bundle (AI config)', () => {
  let cwd;

  function setup() {
    cwd = mkdtempSync(join(tmpdir(), 'climaybe-ai-config-'));
    return cwd;
  }

  function teardown() {
    if (cwd && existsSync(cwd)) rmSync(cwd, { recursive: true });
  }

  it('installs rules, skills, agents, and rules.md into .config/ai (source of truth)', () => {
    const dir = setup();
    try {
      const result = scaffoldAiConfig(dir, { editors: ['cursor'] });
      assert.strictEqual(result.ok, true);

      const indexPath = join(dir, '.config', 'ai', 'rules', '00-rule-index.mdc');
      const skillPath = join(dir, '.config', 'ai', 'skills', 'commit', 'SKILL.md');
      const agentPath = join(dir, '.config', 'ai', 'agents', 'theme-translator.md');
      assert.ok(existsSync(indexPath));
      assert.ok(existsSync(skillPath));
      assert.ok(existsSync(agentPath));
      assert.ok(existsSync(join(dir, '.config', 'ai', 'rules.md')));
      assert.ok(readFileSync(indexPath, 'utf-8').includes('Rule Index'));
      const skill = readFileSync(skillPath, 'utf-8');
      assert.ok(skill.includes('name: commit'));
      assert.ok(skill.includes('conventional'));
      assert.ok(readFileSync(agentPath, 'utf-8').includes('name: theme-translator'));
      assert.ok(existsSync(join(dir, '.config', 'ai', 'rules', 'examples', 'section-example.liquid')));
    } finally {
      teardown();
    }
  });

  it('creates editor bridges that resolve back to the shared source of truth', () => {
    const dir = setup();
    try {
      const result = scaffoldAiConfig(dir, { editors: ['cursor', 'claude', 'copilot'] });
      assert.strictEqual(result.ok, true);
      assert.deepStrictEqual(
        result.bridges.map((b) => b.link).sort(),
        ['.cursor', '.github/copilot-instructions.md', 'CLAUDE.md'].sort()
      );

      // Dir bridge: .cursor -> .config/ai (rules reachable through it).
      assert.ok(existsSync(join(dir, '.cursor', 'rules', '00-rule-index.mdc')));
      // File bridges resolve to the combined rules entry doc.
      assert.ok(readFileSync(join(dir, 'CLAUDE.md'), 'utf-8').includes('AI ruleset'));
      assert.ok(
        readFileSync(join(dir, '.github', 'copilot-instructions.md'), 'utf-8').includes('AI ruleset')
      );

      // On this platform bridges should be symlinks (zero duplication).
      if (process.platform !== 'win32') {
        assert.ok(lstatSync(join(dir, '.cursor')).isSymbolicLink());
        assert.ok(lstatSync(join(dir, 'CLAUDE.md')).isSymbolicLink());
      }
    } finally {
      teardown();
    }
  });

  it('only creates bridges for the selected editors', () => {
    const dir = setup();
    try {
      scaffoldAiConfig(dir, { editors: ['windsurf'] });
      assert.ok(existsSync(join(dir, '.windsurf', 'rules', '00-rule-index.mdc')));
      assert.ok(!existsSync(join(dir, '.cursor')));
      assert.ok(!existsSync(join(dir, 'CLAUDE.md')));
    } finally {
      teardown();
    }
  });

  it('ships every bundled .mdc rule, including always-on theme-color-modes', () => {
    const dir = setup();
    try {
      assert.strictEqual(scaffoldAiConfig(dir, { editors: ['cursor'] }).ok, true);

      const shippedDir = join(dir, '.config', 'ai', 'rules');
      const srcRules = readdirSync(RULES_SRC).filter((name) => name.endsWith('.mdc'));
      assert.ok(srcRules.includes('theme-color-modes.mdc'));
      for (const name of srcRules) {
        assert.ok(existsSync(join(shippedDir, name)), `missing shipped rule ${name}`);
      }

      const modeRule = readFileSync(join(shippedDir, 'theme-color-modes.mdc'), 'utf-8');
      const index = readFileSync(join(shippedDir, '00-rule-index.mdc'), 'utf-8');
      const figma = readFileSync(join(shippedDir, 'figma-design-system.mdc'), 'utf-8');
      const tailwind = readFileSync(join(shippedDir, 'tailwindcss-rules.mdc'), 'utf-8');
      const sectionSkill = readFileSync(
        join(dir, '.config', 'ai', 'skills', 'section-from-spec', 'SKILL.md'),
        'utf-8'
      );

      assertDiscoveryContract(modeRule, 'theme-color-modes.mdc');
      assertDiscoveryContract(figma, 'figma-design-system.mdc');
      assertDiscoveryContract(tailwind, 'tailwindcss-rules.mdc');
      assertDiscoveryContract(index, '00-rule-index.mdc');
      assertDiscoveryContract(sectionSkill, 'section-from-spec SKILL.md');

      assert.match(modeRule, /alwaysApply:\s*true/);
      assert.ok(modeRule.includes('illustrative'));
      assert.match(modeRule, /[Dd]iscover first/);
      assert.ok(modeRule.includes('_styles/'));
      assert.ok(modeRule.includes('color-schema'));
      assert.match(modeRule, /text-\[#d1d1d1\]/);
      assert.ok(modeRule.includes('text-{{ color }}') || modeRule.includes('Liquid-built'));
      assert.match(modeRule, /[Aa]xes are optional/);
      assert.match(modeRule, /only if/);
      assert.ok(modeRule.includes('<html'));
      assert.ok(modeRule.includes('intersection'));
      assert.ok(
        modeRule.includes('color-schema-accent-1') || modeRule.includes('accent-1|2|3'),
        'must teach color-schema-accent-1|2|3 as a valid discovered pattern'
      );
      assert.doesNotMatch(modeRule, /[Oo]lder[\s\S]{0,80}accent-1/);
      assert.ok(modeRule.includes('max-w-'));
      assert.ok(modeRule.includes('stock Tailwind'));
      assert.ok(modeRule.includes('a--button'));
      assert.ok(modeRule.includes('does **not** scaffold') || modeRule.includes('does not scaffold'));

      assert.ok(index.includes('theme-color-modes.mdc'));
      assert.ok(index.includes('tailwindcss-rules.mdc'));
      assert.ok(index.includes('figma-design-system.mdc'));
      assert.ok(index.includes('ios-safari-memory.mdc'));
      assert.match(index, /must read.*theme-color-modes\.mdc[\s\S]*tailwindcss-rules\.mdc/);
      assert.match(index, /design-to-theme[\s\S]*figma-design-system\.mdc[\s\S]*must read.*theme-color-modes\.mdc/);
      assert.match(
        index,
        /^- \*\*Paper or Figma → code.*figma-design-system\.mdc/m,
        'index line must name Paper and Figma'
      );
      assert.ok(index.includes('<html>') || index.includes('`<html>`'));
      assert.ok(index.includes('discover') || index.includes('Discover'));

      const iosMemory = readFileSync(join(shippedDir, 'ios-safari-memory.mdc'), 'utf-8');
      assert.ok(iosMemory.includes('data-viewport-zoomed'));
      assert.ok(iosMemory.includes('visualViewport'));
      assert.match(iosMemory, /[Nn]o visible regression/);
      assert.ok(iosMemory.includes('user-scalable'));
      assert.match(iosMemory, /[Nn]ever.*downgrad(?:e|ed)|must \*\*never\*\* be downgraded/);
      assert.ok(/pinch-zoomed/i.test(iosMemory));
      assert.ok(iosMemory.includes('other slider slides') || iosMemory.includes('other slider'));
      assert.ok(srcRules.includes('ios-safari-memory.mdc'));

      // figma-design-system.mdc is now a short pointer to the shared design-to-theme skill.
      assert.ok(figma.includes('design-to-theme'));
      assert.ok(figma.includes('theme-color-modes.mdc'));
      assert.match(figma, /^description:.*Paper.*Figma/m, 'pointer description must name Paper and Figma');
      assert.match(figma, /^Design work.*Paper.*Figma/m, 'pointer first paragraph must name Paper and Figma');
      assert.ok(figma.split('\n').length < 40, 'figma-design-system.mdc should stay a short pointer');

      assert.ok(tailwind.includes('theme-color-modes.mdc'));
      assert.ok(!tailwind.includes('--color-dune-'));
      assert.ok(!tailwind.includes('--color-abbey-'));
      assert.ok(tailwind.includes('accent-1'));
      assert.doesNotMatch(tailwind, /[Oo]lder[\s\S]{0,80}accent-1/);
      assert.ok(tailwind.includes('max-w-'));
      assert.ok(tailwind.includes('<html'));
      assert.ok(tailwind.includes('a--button'));
      assert.ok(tailwind.includes('optional') || tailwind.includes('only if'));
    } finally {
      teardown();
    }
  });

  it('back-compat wrapper installs the Cursor bridge and returns true', () => {
    const dir = setup();
    try {
      assert.strictEqual(scaffoldCursorBundle(dir), true);
      assert.ok(existsSync(join(dir, '.cursor', 'rules', '00-rule-index.mdc')));
      assert.ok(existsSync(join(dir, '.config', 'ai', 'rules', '00-rule-index.mdc')));
    } finally {
      teardown();
    }
  });
});

describe('shipped bundle stays generic', () => {
  const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

  function listFiles(dir, out = []) {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (lstatSync(full).isDirectory()) listFiles(full, out);
      else out.push(full);
    }
    return out;
  }

  it('has no hard-coded workspace IDs, GTM IDs or personal paths in rules, skills, agents or harness templates', () => {
    const files = [...listFiles(join(SRC_ROOT, 'cursor')), ...listFiles(join(SRC_ROOT, 'harness'))];
    assert.ok(files.length > 10);
    for (const file of files) {
      const text = readFileSync(file, 'utf-8');
      assert.doesNotMatch(
        text,
        /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
        `${file} must not hard-code UUIDs (Linear team/label/user IDs)`
      );
      assert.doesNotMatch(text, /\/Users\/[a-z]|\/home\/[a-z]/, `${file} must not contain a personal path`);
      assert.doesNotMatch(text, /\bGTM-[A-Z0-9]{6,}\b/, `${file} must not hard-code a store's GTM container ID`);
    }
  });

  it('linear-create-task only drafts issue text and names no project or people', () => {
    const skill = readFileSync(join(SRC_ROOT, 'cursor', 'skills', 'linear-create-task', 'SKILL.md'), 'utf-8');
    const rule = readFileSync(join(SRC_ROOT, 'cursor', 'rules', 'linear-task-creation.mdc'), 'utf-8');
    for (const [label, text] of [['SKILL.md', skill], ['linear-task-creation.mdc', rule]]) {
      assertDiscoveryContract(text, label);
      assert.match(text, /[Cc]oding sessions do not write to Linear/, `${label} says drafts only`);
      assert.doesNotMatch(text, /save_issue|create_attachment|create_issue/, `${label} must not call Linear write tools`);
      assert.doesNotMatch(text, /[Aa]ssign(?:ee)? (?:to )?\*\*[A-Z]/, `${label} must not assign named people`);
      assert.doesNotMatch(text, /\bRedesign\b/, `${label} must not name a project`);
    }
    assert.match(skill, /^name: linear-create-task$/m);
  });
});
