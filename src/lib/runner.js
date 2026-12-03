import pc from 'picocolors';
import {
  RUNNER_VARIABLE,
  deleteGitHubVariable,
  getGitHubVariable,
  setGitHubVariable,
  validateRunnerLabel,
} from './github-secrets.js';

/**
 * Expression used by every generated job that may run on a self-hosted runner.
 * Unset CLIMAYBE_RUNNER → GitHub-hosted ubuntu-latest.
 */
export const RUNNER_RUNS_ON = `\${{ vars.${RUNNER_VARIABLE} || 'ubuntu-latest' }}`;

/**
 * Apply a runner label to the repository variable CLIMAYBE_RUNNER.
 * - non-empty label → `gh variable set CLIMAYBE_RUNNER`
 * - empty label → delete the variable if it exists (GitHub-hosted runners)
 *
 * @param {string} label Desired label ('' = GitHub-hosted)
 * @param {{ cwd?: string, current?: string | null, set?: Function, remove?: Function, get?: Function }} [opts]
 * @returns {{ action: 'set' | 'cleared' | 'unchanged' | 'invalid' | 'failed', label: string, error?: string }}
 */
export function applyRunnerLabel(label, opts = {}) {
  const {
    cwd = process.cwd(),
    set = setGitHubVariable,
    remove = deleteGitHubVariable,
    get = getGitHubVariable,
  } = opts;
  const next = typeof label === 'string' ? label.trim() : '';
  const valid = validateRunnerLabel(next);
  if (valid !== true) return { action: 'invalid', label: next, error: valid };

  const current = 'current' in opts ? opts.current : get(RUNNER_VARIABLE, cwd);
  const prev = typeof current === 'string' ? current.trim() : '';

  if (next === prev) return { action: 'unchanged', label: next };

  try {
    if (next) {
      set(RUNNER_VARIABLE, next, cwd);
      return { action: 'set', label: next };
    }
    remove(RUNNER_VARIABLE, cwd);
    return { action: 'cleared', label: '' };
  } catch (err) {
    return { action: 'failed', label: next, error: err?.message || String(err) };
  }
}

/**
 * Print a one-line summary of applyRunnerLabel's result.
 */
export function logRunnerResult(result) {
  switch (result.action) {
    case 'set':
      console.log(pc.green(`  Set repository variable ${RUNNER_VARIABLE}=${result.label}.`));
      console.log(pc.dim('  Jobs now run on that self-hosted runner (Lighthouse CI and Store QA stay on ubuntu-latest).'));
      break;
    case 'cleared':
      console.log(pc.green(`  Removed repository variable ${RUNNER_VARIABLE}. Jobs run on GitHub-hosted ubuntu-latest.`));
      break;
    case 'unchanged':
      console.log(
        pc.dim(
          result.label
            ? `  ${RUNNER_VARIABLE} already set to ${result.label}; no change.`
            : `  ${RUNNER_VARIABLE} not set; jobs run on GitHub-hosted ubuntu-latest.`
        )
      );
      break;
    case 'invalid':
      console.log(pc.red(`  Invalid runner label: ${result.error}`));
      break;
    default:
      console.log(pc.red(`  Failed to update ${RUNNER_VARIABLE}: ${result.error}`));
      console.log(pc.dim('  Set it in the repo: Settings → Secrets and variables → Actions → Variables.'));
  }
}
