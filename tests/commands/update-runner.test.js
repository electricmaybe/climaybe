import '../clear-git-env.js';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import assert from 'node:assert';
import prompts from 'prompts';
import { updateRunnerCommand } from '../../src/commands/update-runner.js';

describe('update:runner command', () => {
  let cwd;
  let origCwd;

  function setup(config = { project_type: 'theme', stores: { demo: 'demo.myshopify.com' } }) {
    cwd = mkdtempSync(join(tmpdir(), 'climaybe-runner-'));
    origCwd = process.cwd();
    process.chdir(cwd);
    writeFileSync(join(cwd, 'climaybe.config.json'), JSON.stringify(config), 'utf-8');
  }

  function teardown() {
    if (origCwd) process.chdir(origCwd);
    if (cwd && existsSync(cwd)) rmSync(cwd, { recursive: true });
  }

  function deps(current = '') {
    const calls = [];
    return {
      calls,
      isGhAvailable: () => true,
      hasGitHubRemote: () => true,
      get: () => current,
      set: (name, value) => calls.push(['set', name, value]),
      remove: (name) => calls.push(['delete', name]),
    };
  }

  it('sets CLIMAYBE_RUNNER from the positional label', async () => {
    setup();
    try {
      const d = deps('');
      const result = await updateRunnerCommand('em-railway', {}, d);
      assert.strictEqual(result.action, 'set');
      assert.deepStrictEqual(d.calls, [['set', 'CLIMAYBE_RUNNER', 'em-railway']]);
    } finally {
      teardown();
    }
  });

  it('--clear removes the variable', async () => {
    setup();
    try {
      const d = deps('em-railway');
      const result = await updateRunnerCommand(undefined, { clear: true }, d);
      assert.strictEqual(result.action, 'cleared');
      assert.deepStrictEqual(d.calls, [['delete', 'CLIMAYBE_RUNNER']]);
    } finally {
      teardown();
    }
  });

  it('prompts when no label is given; blank answer means GitHub-hosted', async () => {
    setup();
    try {
      const d = deps('em-railway');
      prompts.inject(['']);
      const result = await updateRunnerCommand(undefined, {}, d);
      assert.strictEqual(result.action, 'cleared');
    } finally {
      teardown();
    }
  });

  it('does not touch GitHub without a GitHub remote', async () => {
    setup();
    try {
      const d = { ...deps(''), hasGitHubRemote: () => false };
      const result = await updateRunnerCommand('em-railway', {}, d);
      assert.strictEqual(result, null);
      assert.deepStrictEqual(d.calls, []);
    } finally {
      teardown();
    }
  });

  it('refuses to run on app projects', async () => {
    setup({ project_type: 'app' });
    try {
      const d = deps('');
      const result = await updateRunnerCommand('em-railway', {}, d);
      assert.strictEqual(result, null);
      assert.deepStrictEqual(d.calls, []);
    } finally {
      teardown();
    }
  });
});
