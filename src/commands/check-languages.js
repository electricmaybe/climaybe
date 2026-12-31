import pc from 'picocolors';
import { requireThemeProject } from '../lib/theme-guard.js';
import { runLanguageCheck } from '../lib/language-check.js';

/**
 * `climaybe check-languages` — language files vs the default language, and sample text.
 * Fails only on what is new since the merge base with `--base`.
 * @param {{ base?: string }} opts
 */
export async function checkLanguagesCommand(opts = {}) {
  console.log(pc.bold('\n  climaybe — Check languages\n'));
  process.exitCode = requireThemeProject() ? runLanguageCheck({ base: opts.base }) : 1;
  console.log('');
}
