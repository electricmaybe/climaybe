import pc from 'picocolors';
import { requireThemeProject } from '../lib/theme-guard.js';
import { runThemeCheckGate } from '../lib/theme-check.js';
import { runThemeCheckAgainstBase } from '../lib/theme-check-base.js';
import { runScriptCheck } from '../workflows/helpers/script-syntax.mjs';

/**
 * `climaybe check` — Theme Check vs the committed baseline, or vs a base commit with `--base`
 * (new errors only). Also parses every script in assets/: a syntax error always fails, it is
 * never compared with the baseline or the base commit.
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

  // First and on its own: it needs no Shopify CLI, and Theme Check still runs after a failure.
  const scriptCode = await runScriptCheck({ log: quiet ? console.log : (line) => console.log(`  ${line}`) });

  const code =
    opts.base !== undefined
      ? runThemeCheckAgainstBase({ cwd: process.cwd(), base: opts.base, quiet })
      : runThemeCheckGate({ cwd: process.cwd(), writeBaseline: opts.writeBaseline === true, quiet });
  process.exitCode = code || scriptCode;
  if (!quiet) console.log('');
}
