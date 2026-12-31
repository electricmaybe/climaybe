#!/usr/bin/env node
// climaybe — "Script syntax" check: stops when a script in `assets/` cannot be read.
// Managed by climaybe: installed and updated with the workflows
// (`climaybe update-workflows`). Do not edit in the theme repo.
//
// A browser refuses a whole file for one syntax error (a name declared twice, leftover
// conflict lines), and the page stays blank. This check parses every `.js` file in
// `assets/` the way a browser does: as a classic script, else as a module. A file fails
// only when both fail. Files that end in `.liquid` are skipped and counted.
//
// Usage: node .github/climaybe/script-syntax.mjs [theme folder]
// Also part of `climaybe check`.
//
// Plain Node, no dependencies, no network. The scripts are only parsed, never run.
// Exit codes: 0 = every script parses, 1 = a script does not parse or could not be checked.

import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const LIMIT = 50;

/**
 * Position and message from Node's text for a syntax error:
 * `<name>:<line>`, the source line, a line with `^`, and `SyntaxError: <message>`.
 * Node cuts the `^` line after about 1000 characters; the column is null then.
 */
function readSyntaxError(text, name) {
  const lines = String(text).split('\n');
  const start = lines.findIndex((l) => l.startsWith(`${name}:`));
  const message = lines.find((l) => l.startsWith('SyntaxError: '))?.slice('SyntaxError: '.length);
  if (start < 0 || !message) return null;
  const line = Number.parseInt(lines[start].slice(name.length + 1), 10);
  const caret = (lines[start + 2] ?? '').match(/^(\s*)\^+\s*$/);
  return { line, column: caret ? caret[1].length + 1 : null, message };
}

/** @returns {{ line: number, column: number | null, message: string } | null} null when it parses */
function classicScriptError(source) {
  try {
    new vm.Script(source, { filename: 'script.js' });
    return null;
  } catch (err) {
    return readSyntaxError(err.stack, 'script.js') ?? { line: 1, column: null, message: err.message };
  }
}

/** Node has no stable in-process module parser, so this asks `node --check`. */
async function moduleError(source) {
  // Into a file: a pipe can lose the end of the text when it quotes a long minified line.
  const dir = mkdtempSync(join(tmpdir(), 'climaybe-script-'));
  const file = join(dir, 'stderr');
  const fd = openSync(file, 'w');
  try {
    const status = await new Promise((done, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '--check'], { stdio: ['pipe', 'ignore', fd] });
      child.stdin.on('error', () => {}); // The exit code decides.
      child.on('error', reject);
      child.on('close', done);
      child.stdin.end(source);
    });
    if (status === 0) return null;
    const error = readSyntaxError(readFileSync(file, 'utf8'), '[stdin]');
    if (!error) throw new Error(`Node could not check the file as a module (exit code ${status}).`);
    return error;
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Why a source text cannot be read, or null when it is a valid classic script or module. */
export async function scriptError(source) {
  const classic = classicScriptError(source);
  if (!classic) return null;
  const asModule = await moduleError(source);
  if (!asModule) return null;
  // Report the reading that got further: the other one stopped at the first `import`, or at
  // something that only modules forbid.
  const column = (e) => e.column ?? Number.MAX_SAFE_INTEGER;
  const further = asModule.line - classic.line || column(asModule) - column(classic);
  return further > 0 ? asModule : classic;
}

/**
 * Parses every `.js` file in `<cwd>/assets`.
 * @param {string} [cwd] - theme folder
 * @returns {Promise<{ checked: number, skipped: number, errors: { path: string, line: number, column: number | null, message: string }[] }>}
 */
export async function checkScripts(cwd = process.cwd()) {
  let names;
  try {
    names = readdirSync(join(cwd, 'assets'), { recursive: true }).map((n) => n.replace(/\\/g, '/')).sort();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    names = [];
  }
  const scripts = names.filter((n) => n.endsWith('.js'));
  const errors = [];
  let next = 0;
  const worker = async () => {
    while (next < scripts.length) {
      const path = `assets/${scripts[next++]}`;
      try {
        const error = await scriptError(readFileSync(join(cwd, path), 'utf8'));
        if (error) errors.push({ path, ...error });
      } catch (err) {
        // Not checked is not a pass.
        errors.push({ path, line: 1, column: null, message: err.message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), 8) }, worker));
  errors.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { checked: scripts.length, skipped: names.filter((n) => n.endsWith('.liquid')).length, errors };
}

const oneLine = (text) => String(text).replace(/\s+/g, ' ');
const escapeData = (s) => oneLine(s).replace(/%/g, '%25');
const escapeProp = (s) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
/** Text as plain Markdown: no formatting, HTML, links or mentions. */
const escapeMarkdown = (s) => oneLine(s).replace(/[&<>|`*_[\]\\~@#]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Runs the check and prints the result: log, and on GitHub annotations and the job summary.
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, log?: (line: string) => void }} [options]
 * @returns {Promise<number>} exit code
 */
export async function runScriptCheck({ cwd = process.cwd(), env = process.env, log = console.log } = {}) {
  const { checked, skipped, errors } = await checkScripts(cwd);
  const counts = `${checked} checked, ${skipped} .liquid file(s) skipped`;
  if (errors.length === 0) {
    log(`script check: every script in assets/ parses (${counts})`);
    return 0;
  }
  log(`script check: FAILED, ${errors.length} script(s) in assets/ do not parse (${counts})`);
  for (const e of errors.slice(0, LIMIT)) {
    log(`    - ${oneLine(e.path)}:${e.line}${e.column ? `:${e.column}` : ''} — ${oneLine(e.message)}`);
    if (env.GITHUB_ACTIONS === 'true') {
      log(`::error file=${escapeProp(e.path)},line=${e.line}${e.column ? `,col=${e.column}` : ''},title=Script does not parse::${escapeData(e.message)}`);
    }
  }
  const more = errors.length > LIMIT ? `… and ${errors.length - LIMIT} more` : '';
  if (more) log(`    ${more}`);
  if (env.GITHUB_STEP_SUMMARY) {
    const rows = errors.slice(0, LIMIT).map((e) => `| ${escapeMarkdown(e.path)} | ${e.line} | ${escapeMarkdown(e.message)} |`);
    try {
      appendFileSync(
        env.GITHUB_STEP_SUMMARY,
        `### ${errors.length} script(s) do not parse\n\nA browser refuses the whole file.\n\n| File | Line | Message |\n| --- | --- | --- |\n${rows.join('\n')}\n\n${more}\n`,
      );
    } catch {
      /* the log has everything */
    }
  }
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runScriptCheck({ cwd: resolve(process.argv[2] ?? '.') }).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.log(`script check: FAILED, the check could not run (${err.message})`);
      process.exitCode = 1;
    },
  );
}
