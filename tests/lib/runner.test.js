import '../clear-git-env.js';
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { applyRunnerLabel } from '../../src/lib/runner.js';
import { RUNNER_VARIABLE, validateRunnerLabel } from '../../src/lib/github-secrets.js';

function fakeGh() {
  const calls = [];
  return {
    calls,
    set: (name, value) => calls.push(['set', name, value]),
    remove: (name) => calls.push(['delete', name]),
  };
}

describe('runner (CLIMAYBE_RUNNER)', () => {
  it('validates runner labels', () => {
    assert.strictEqual(validateRunnerLabel(''), true);
    assert.strictEqual(validateRunnerLabel('em-railway'), true);
    assert.strictEqual(validateRunnerLabel('self_hosted.1'), true);
    assert.notStrictEqual(validateRunnerLabel('two labels'), true);
    assert.notStrictEqual(validateRunnerLabel("x' || 'y"), true);
    assert.notStrictEqual(validateRunnerLabel('-leading'), true);
  });

  it('sets the repository variable when a label is given', () => {
    const gh = fakeGh();
    const result = applyRunnerLabel(' em-railway ', { current: '', ...gh });
    assert.deepStrictEqual(result, { action: 'set', label: 'em-railway' });
    assert.deepStrictEqual(gh.calls, [['set', RUNNER_VARIABLE, 'em-railway']]);
  });

  it('does nothing when the label is unchanged or both are empty', () => {
    const gh = fakeGh();
    assert.strictEqual(applyRunnerLabel('em-railway', { current: 'em-railway', ...gh }).action, 'unchanged');
    assert.strictEqual(applyRunnerLabel('', { current: null, ...gh }).action, 'unchanged');
    assert.deepStrictEqual(gh.calls, []);
  });

  it('deletes the variable when cleared (back to ubuntu-latest)', () => {
    const gh = fakeGh();
    const result = applyRunnerLabel('', { current: 'em-railway', ...gh });
    assert.strictEqual(result.action, 'cleared');
    assert.deepStrictEqual(gh.calls, [['delete', RUNNER_VARIABLE]]);
  });

  it('rejects invalid labels without calling gh', () => {
    const gh = fakeGh();
    const result = applyRunnerLabel('bad label', { current: '', ...gh });
    assert.strictEqual(result.action, 'invalid');
    assert.deepStrictEqual(gh.calls, []);
  });

  it('reports gh failures', () => {
    const result = applyRunnerLabel('em-railway', {
      current: '',
      set: () => {
        throw new Error('HTTP 403');
      },
    });
    assert.strictEqual(result.action, 'failed');
    assert.match(result.error, /403/);
  });
});
