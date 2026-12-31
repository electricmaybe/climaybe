import pc from 'picocolors';
import { requireThemeProject } from '../lib/theme-guard.js';
import { runThemeCheckGate } from '../lib/theme-check.js';
import { runThemeCheckAgainstBase } from '../lib/theme-check-base.js';

/**
 * `climaybe check` — Theme Check vs the committed baseline, or vs a base commit with `--base`
 * (new errors only).
 * @param {{ base?: string, writeBaseline?: boolean, quiet?: boolean }} opts
 */
export async function checkCommand(opts = {}) {
  const quiet = opts.quiet === true;
  if (!quiet) console.log(pc.bold('\n  climaybe — Check\n'));

  if (!requireThemeProject()) {
    process.exitCode = 1;
    return;
  }

  if (opts.base !== undefined && opts.writeBaseline === true) {
    console.log(pc.red('  Use either --base or --write-baseline, not both.'));
    process.exitCode = 1;
    return;
  }

  const code =
    opts.base !== undefined
      ? runThemeCheckAgainstBase({ cwd: process.cwd(), base: opts.base, quiet })
      : runThemeCheckGate({ cwd: process.cwd(), writeBaseline: opts.writeBaseline === true, quiet });
  process.exitCode = code;
  if (!quiet) console.log('');
}
