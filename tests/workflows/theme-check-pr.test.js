import '../clear-git-env.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import yaml from 'js-yaml';
import { scaffoldWorkflows } from '../../src/lib/workflows.js';

const SOURCE = readFileSync(new URL('../../src/workflows/check/theme-check-pr.yml', import.meta.url), 'utf-8');

describe('theme-check-pr.yml', () => {
  const wf = yaml.load(SOURCE);
  const job = wf.jobs['theme-check'];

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

  it('pins the same Shopify CLI version as the preview workflows', () => {
    const pin = (text) => text.match(/PIN="(\d+\.\d+\.\d+)"/)[1];
    const preview = readFileSync(new URL('../../src/workflows/preview/reusable-share-theme.yml', import.meta.url), 'utf-8');
    assert.strictEqual(pin(SOURCE), pin(preview));
  });
});

describe('theme-check-pr.yml: opt-in', () => {
  let dir;
  const log = console.log;
  const file = () => join(dir, '.github', 'workflows', 'theme-check-pr.yml');
  const config = (extra) =>
    writeFileSync(join(dir, 'climaybe.config.json'), JSON.stringify({ project_type: 'theme', stores: { a: 'a.myshopify.com' }, ...extra }));
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'climaybe-theme-check-pr-'));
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

  it('is installed with theme_check_workflow: true, and removed when switched off', () => {
    config({ theme_check_workflow: true });
    scaffoldWorkflows('single', {}, dir);
    assert.strictEqual(readFileSync(file(), 'utf-8'), SOURCE);
    config({ theme_check_workflow: false });
    scaffoldWorkflows('single', {}, dir);
    assert.ok(!existsSync(file()));
  });

  it("leaves a repo's own theme-check.yml alone", () => {
    config({});
    scaffoldWorkflows('single', {}, dir);
    const own = join(dir, '.github', 'workflows', 'theme-check.yml');
    writeFileSync(own, 'name: own\n');
    scaffoldWorkflows('single', {}, dir);
    assert.strictEqual(readFileSync(own, 'utf-8'), 'name: own\n');
  });
});
