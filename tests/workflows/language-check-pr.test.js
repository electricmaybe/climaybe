import '../clear-git-env.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import yaml from 'js-yaml';
import { scaffoldWorkflows } from '../../src/lib/workflows.js';

const SOURCE = readFileSync(new URL('../../src/workflows/check/language-check-pr.yml', import.meta.url), 'utf-8');

describe('language-check-pr.yml', () => {
  const wf = yaml.load(SOURCE);
  const job = wf.jobs['language-check'];

  it('is read-only: contents: read, no secrets, no kept credentials', () => {
    assert.deepStrictEqual(wf.permissions, { contents: 'read' });
    assert.deepStrictEqual(job.permissions, { contents: 'read' });
    assert.doesNotMatch(SOURCE, /secrets\.|github\.token|GITHUB_TOKEN|pull_request_target/);
    assert.strictEqual(job.steps[0].with['persist-credentials'], false);
    assert.strictEqual(job.steps[0].with['fetch-depth'], 0);
  });

  it('puts no event value into a shell line, and never hides a failure', () => {
    for (const step of job.steps) {
      assert.doesNotMatch(step.run ?? '', /\$\{\{/);
      assert.strictEqual(step['continue-on-error'], undefined);
    }
  });

  it('stops when the installed climaybe does not have the command yet', () => {
    const { run } = job.steps.find((s) => s.name.startsWith('Install climaybe'));
    assert.match(run, /\*check-languages\*\) ;;/);
    assert.match(job.steps.at(-1).run, /climaybe check-languages --base "\$BASE_SHA"$/);
  });
});

describe('language-check-pr.yml: opt-in', () => {
  let dir;
  const log = console.log;
  const file = () => join(dir, '.github', 'workflows', 'language-check-pr.yml');
  const config = (extra) =>
    writeFileSync(join(dir, 'climaybe.config.json'), JSON.stringify({ project_type: 'theme', stores: { a: 'a.myshopify.com' }, ...extra }));
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'climaybe-language-check-pr-'));
    console.log = () => {};
  });
  afterEach(() => {
    console.log = log;
    rmSync(dir, { recursive: true, force: true });
  });

  it('is not installed by default, also with every other package on', () => {
    config({});
    scaffoldWorkflows('multi', { includePreview: true, includeBuild: true, includeProfile: true, includeLinear: true, includeStoreQa: true }, dir);
    assert.ok(!existsSync(file()));
  });

  it('is installed with language_check_workflow: true, and removed when switched off', () => {
    config({ language_check_workflow: true });
    scaffoldWorkflows('single', {}, dir);
    assert.strictEqual(readFileSync(file(), 'utf-8'), SOURCE);
    config({ language_check_workflow: false });
    scaffoldWorkflows('single', {}, dir);
    assert.ok(!existsSync(file()));
  });
});
