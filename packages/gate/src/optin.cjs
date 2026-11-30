// @ts-check
'use strict';
// House rules a user opts into (SMUGAN_ENABLE at install time, the plugin's
// enable option): conventions of one team, not quality rules every project
// shares, so they start off.
// - db-naming: the check that blocks non-English (Portuguese) SQL identifiers,
//   and the steering line that asks for them.
// - git-provenance: the commit and PR rules against citing the process (AI,
//   agents, review feedback) and against AI co-author trailers.
// A steering line ending in `<!-- opt-in: name -->` ships only when that name
// is on.

const { existsSync, readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { dirname, join } = require('node:path');

const OPT_INS = ['db-naming', 'git-provenance'];
const MARK = /[ \t]*<!-- opt-in: ([a-z-]+) -->[ \t]*$/;

/**
 * The environment wins; "none" clears; otherwise the previous install's list
 * is kept. A previous install that saved no list predates the opt-in and had
 * every house rule on, so it keeps them all. Unknown names throw, so the
 * installer fails before writing anything.
 * @param {string | undefined} value
 * @param {Record<string, unknown> | null | undefined} previous the previous smugan.paths.json
 * @returns {string[]}
 */
function resolveEnable(value, previous) {
  const raw = (value ?? '').trim();
  if (!raw) {
    if (!previous || typeof previous !== 'object') return [];
    if (previous.enable === undefined) return [...OPT_INS];
    return Array.isArray(previous.enable) ? [...new Set(previous.enable.filter((n) => OPT_INS.includes(n)))].sort() : [];
  }
  if (raw.toLowerCase() === 'none') return [];
  const names = [...new Set(raw.split(',').map((n) => n.trim().toLowerCase()).filter(Boolean))];
  const unknown = names.filter((n) => !OPT_INS.includes(n));
  if (unknown.length) throw new Error(`SMUGAN_ENABLE does not know ${unknown.join(', ')}. Valid names: ${OPT_INS.join(', ')} (or "none" to clear the list)`);
  return names.sort();
}

/**
 * Drops each opt-in line whose name is off and strips the mark from the rest.
 * @param {string} text @param {string[]} enabled
 */
function applyOptIns(text, enabled) {
  return text
    .split('\n')
    .flatMap((line) => {
      const cr = line.endsWith('\r') ? '\r' : '';
      const body = cr ? line.slice(0, -1) : line;
      const mark = MARK.exec(body);
      if (!mark) return [line];
      return enabled.includes(mark[1]) ? [body.slice(0, mark.index) + cr] : [];
    })
    .join('\n');
}

/** @type {Map<string, string[]>} */
const installed = new Map();

/**
 * The house rules this machine's install turned on, for the hooks and the CLI
 * alike. SMUGAN_ENABLE wins when set (the launchers and the plugin export it;
 * empty means none). Otherwise the install's smugan.paths.json is read
 * directly, so a launcher written before SMUGAN_ENABLE existed still gets the
 * install's choice: a file without `enable` predates the list and keeps every
 * house rule; no install at all keeps them off. The install is the one whose
 * launcher runs this process: every adapter's launcher is the node entry
 * script and keeps its paths file beside it (OpenCode's runner, in ../hooks).
 * The CLI runs from no launcher and reads Claude Code's.
 * @param {Record<string, string | undefined>} [env]
 * @param {string | undefined} [entry] the process's entry script
 * @returns {string[]}
 */
function installedOptIns(env = process.env, entry = process.argv[1]) {
  if (env.SMUGAN_ENABLE !== undefined) return env.SMUGAN_ENABLE.split(',').map((n) => n.trim().toLowerCase()).filter((n) => OPT_INS.includes(n));
  const beside = entry ? [join(dirname(entry), 'smugan.paths.json'), join(dirname(entry), '..', 'hooks', 'smugan.paths.json')] : [];
  const file = beside.find((candidate) => existsSync(candidate)) ?? join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'hooks', 'smugan.paths.json');
  const cached = installed.get(file);
  if (cached) return cached;
  /** @type {string[]} */
  let enabled;
  try {
    enabled = resolveEnable(undefined, JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')));
  } catch (error) {
    // No install, or a paths file smugan doctor reports as broken: the house rules stay off.
    if (!(error instanceof SyntaxError) && /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
    enabled = [];
  }
  installed.set(file, enabled);
  return enabled;
}

/** Whether the install turned `name` on. @param {string} name */
const enabledByInstall = (name) => installedOptIns().includes(name);

module.exports = { OPT_INS, resolveEnable, applyOptIns, installedOptIns, enabledByInstall };
