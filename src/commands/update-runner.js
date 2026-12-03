import pc from 'picocolors';
import { requireThemeProject } from '../lib/theme-guard.js';
import { promptRunnerLabel } from '../lib/prompts.js';
import {
  RUNNER_VARIABLE,
  getGitHubVariable,
  hasGitHubRemote,
  isGhAvailable,
} from '../lib/github-secrets.js';
import { applyRunnerLabel, logRunnerResult } from '../lib/runner.js';

/**
 * Set, change or clear the CLIMAYBE_RUNNER repository variable for an existing repo.
 * Workflow files are not touched: they already read `vars.CLIMAYBE_RUNNER`.
 *
 * @param {string} [label] Runner label; omitted → interactive prompt
 * @param {{ clear?: boolean }} [opts]
 * @param {{ isGhAvailable?: Function, hasGitHubRemote?: Function, get?: Function, set?: Function, remove?: Function }} [deps]
 */
export async function updateRunnerCommand(label, opts = {}, deps = {}) {
  console.log(pc.bold('\n  climaybe — Update Actions runner\n'));

  if (!requireThemeProject()) return null;

  const ghAvailable = deps.isGhAvailable || isGhAvailable;
  const githubRemote = deps.hasGitHubRemote || hasGitHubRemote;
  const get = deps.get || getGitHubVariable;

  if (!githubRemote()) {
    console.log(pc.yellow('  No GitHub "origin" remote found. CLIMAYBE_RUNNER is a GitHub Actions variable.'));
    console.log(pc.dim('  Add the remote, then re-run "climaybe update:runner".\n'));
    return null;
  }
  if (!ghAvailable()) {
    console.log(pc.yellow('  GitHub CLI is not available (tried gh and npx gh) or not logged in.'));
    console.log(pc.dim(`  Set ${RUNNER_VARIABLE} in the repo: Settings → Secrets and variables → Actions → Variables.\n`));
    return null;
  }

  const current = get(RUNNER_VARIABLE) || '';
  console.log(pc.dim(`  Current ${RUNNER_VARIABLE}: ${current || '(not set — GitHub-hosted ubuntu-latest)'}`));

  let next;
  if (opts.clear) {
    next = '';
  } else if (typeof label === 'string' && label.trim()) {
    next = label.trim();
  } else {
    next = await promptRunnerLabel({ initial: current });
    if (next === null) {
      console.log(pc.dim('  Cancelled; no change.\n'));
      return null;
    }
  }

  const result = applyRunnerLabel(next, { current, set: deps.set, remove: deps.remove });
  logRunnerResult(result);
  console.log('');
  return result;
}
