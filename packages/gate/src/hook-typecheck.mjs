// @ts-check
// The project's eslint and tsc, run on touched files and diffed against HEAD.
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { norm } from './engine.mjs';
import { isTestPath } from './checks/test-weakening.mjs';
import { hasCode } from './file-state.mjs';
import { readIfSmall, findUp, tail, runNode } from './hook-io.mjs';
import { countViolations, freshAgainst, gitHead, baselineCacheFile, readBaselineCache, writeBaselineCache, formatFresh } from './hook-baseline.mjs';

/** A module tsc type-checks; a declaration file only describes others. @param {string} path */
export const isTypeScriptSource = (path) => /\.(?:tsx?|mts|cts)$/.test(path) && !/\.d\.(?:ts|mts|cts)$/.test(path);

/**
 * Removes leftover smugan temp files (.smugan-tsc-*.json / .smugan-tscbase-*)
 * older than 10 minutes. The finally-cleanup in runTsc never runs when the
 * harness kills the whole hook process at its timeout, and the orphans then
 * pollute the project's git status (seen twice in production sessions).
 * @param {string} dir @param {RegExp} nameRe
 */
function sweepStaleTemp(dir, nameRe) {
  try {
    for (const name of readdirSync(dir)) {
      if (!nameRe.test(name)) continue;
      const abs = join(dir, name);
      try {
        if (Date.now() - statSync(abs).mtimeMs > 10 * 60_000) unlinkSync(abs);
      } catch { /* smugan-ignore empty-catch: another process may have removed it first */ }
    }
  } catch { /* smugan-ignore empty-catch: sweep is best-effort housekeeping */ }
}
const TSBUILD_DIR = join(tmpdir(), 'smugan-tsbuild');

/** Stable per-file .tsbuildinfo path so incremental tsc survives across edits. */
/** @param {string} abs */
function buildInfoFile(abs) {
  try {
    mkdirSync(TSBUILD_DIR, { recursive: true });
  } catch { /* smugan-ignore empty-catch: cache dir is best-effort; tsc just runs cold */ }
  return norm(join(TSBUILD_DIR, createHash('sha256').update(norm(abs)).digest('hex').slice(0, 40) + '.tsbuildinfo'));
}

/**
 * `eslint --format json` stdout → violations (rule|message is the identity;
 * line is kept only for display). Empty output → no messages; unparseable →
 * null so the caller fails open instead of blocking on garbage.
 * @param {string} stdout @returns {import('./engine.mjs').Violation[] | null}
 */
export function parseEslintMessages(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return [];
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    const at = text.indexOf('[');
    if (at >= 0) {
      try { data = JSON.parse(text.slice(at)); } catch { return null; }
    }
  }
  if (!Array.isArray(data)) return null;
  /** @type {import('./engine.mjs').Violation[]} */
  const out = [];
  for (const file of data) {
    const messages = file && Array.isArray(file.messages) ? file.messages : [];
    for (const m of messages) {
      // A warning is advice the project chose NOT to make blocking; only
      // errors (and fatal parses, which come without a severity) gate here.
      if (m && m.severity === 1) continue;
      out.push({
        file: '', severity: 'error',
        rule: m && m.ruleId ? String(m.ruleId) : 'syntax',
        message: String((m && m.message) ?? '').replace(/\s+/g, ' ').trim(),
        line: Number(m && m.line) || 0,
      });
    }
  }
  return out;
}

/**
 * tsc output → violations. Identity for the diff is code+message (positions
 * shift as lines move), but the reported path is KEPT so the caller can drop
 * errors tsc surfaced in OTHER files of the compile closure — an edited file
 * cannot break the files it imports, yet their pre-existing errors used to be
 * relayed under the edited file's name at impossible line numbers (production app:
 * a 50-line test "at line 616"). Errors that name the temp tsconfig mean the
 * single-file trick didn't fit the project → null (caller fails open).
 * @param {string} output @returns {import('./engine.mjs').Violation[] | null}
 */
export function parseTscMessages(output) {
  const text = String(output ?? '');
  if (/\.smugan-tsc-[\w-]*\.json/.test(text)) return null;
  /** @type {import('./engine.mjs').Violation[]} */
  const out = [];
  const re = /(?:^|\n)(.*?)\((\d+),\d+\):\s*error\s+(TS\d+):\s*([^\n]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    out.push({
      file: norm(m[1].trim()), severity: 'error',
      rule: m[3], message: m[4].replace(/\s+/g, ' ').trim(), line: Number(m[2]) || 0,
    });
  }
  return out;
}

/**
 * Keeps only the errors tsc reported IN the checked file itself — errors in
 * the rest of the compile closure are those files' pre-existing debt, and
 * relaying them under the edited file's name produced impossible reports
 * ("line 616" of a 50-line file). tsc prints paths relative to its cwd
 * (baseDir); comparison is normalized and case-insensitive for Windows.
 * File is blanked afterwards: the diff identity is rule+message.
 * @param {import('./engine.mjs').Violation[]} parsed
 * @param {string} baseDir @param {string} target
 * @returns {import('./engine.mjs').Violation[]}
 */
export function ownFileErrors(parsed, baseDir, target) {
  const want = norm(target).toLowerCase();
  return parsed
    .filter((v) => !v.file || norm(resolve(baseDir, v.file)).toLowerCase() === want)
    .map((v) => ({ ...v, file: '' }));
}

const TEST_TSCONFIGS = ['tsconfig.spec.json', 'tsconfig.test.json', 'tsconfig.vitest.json'];

/**
 * The tsconfig an edited file is type-checked against: the nearest
 * tsconfig.json, except for a test that a test config includes. Projects
 * often keep the test runner's globals out of tsconfig.json: Nest's package
 * tsconfig.json lists no files, and only the root tsconfig.spec.json adds
 * vitest/globals. Checked against the nearest one, every it/vi/expect of a
 * new test came back as an unknown name. Going up to the repository root,
 * a test config that covers the test wins at any level, and so does the
 * nearest tsconfig.json when it covers it; otherwise the nearest
 * tsconfig.json, as for production code.
 * @param {string} abs @param {string} rel path relative to the project root
 * @returns {Promise<{ dir: string, name: string } | null>}
 */
export async function typecheckConfig(abs, rel) {
  const fileDir = dirname(abs);
  if (isTestPath(rel)) {
    let nearest = true;
    for (let dir = fileDir; ; dir = dirname(dir)) {
      for (const name of TEST_TSCONFIGS) {
        if (existsSync(join(dir, name)) && await tsconfigCovers(join(dir, name), abs)) return { dir, name };
      }
      // Only the nearest tsconfig.json: one further up is usually a base that
      // packages extend, without their paths, jsx or types.
      if (nearest && existsSync(join(dir, 'tsconfig.json'))) {
        if (await tsconfigCovers(join(dir, 'tsconfig.json'), abs)) return { dir, name: 'tsconfig.json' };
        nearest = false;
      }
      if (existsSync(join(dir, '.git')) || dirname(dir) === dir) break;
    }
  }
  const dir = findUp(fileDir, (d) => existsSync(join(d, 'tsconfig.json')));
  return dir ? { dir, name: 'tsconfig.json' } : null;
}

/**
 * Whether a tsconfig's own files/include take in `target`, the way tsc reads
 * them: each of files, include and exclude comes from the nearest config in
 * the relative `extends` chain that sets it, relative to that config; no
 * files and no include means everything under the config. A config that
 * cannot be read covers nothing.
 * @param {string} configPath @param {string} target
 */
export async function tsconfigCovers(configPath, target) {
  /** @type {Partial<Record<'files' | 'include' | 'exclude', { dir: string, list: string[] }>>} */
  const found = {};
  /** @type {string | null} */
  let current = configPath;
  for (let depth = 0; current && depth < 5; depth++) {
    const json = await readTsconfig(current);
    if (!json) return false;
    for (const key of /** @type {const} */ (['files', 'include', 'exclude'])) {
      if (!found[key] && Array.isArray(json[key])) found[key] = { dir: dirname(current), list: json[key].filter((/** @type {unknown} */ p) => typeof p === 'string') };
    }
    const base = Array.isArray(json.extends) ? json.extends[json.extends.length - 1] : json.extends;
    current = typeof base === 'string' && base.startsWith('.') ? resolve(dirname(current), base.endsWith('.json') ? base : base + '.json') : null;
  }
  const fold = (/** @type {string} */ p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const want = norm(target);
  const { files, exclude } = found;
  if (files && files.list.some((f) => fold(norm(resolve(files.dir, f))) === fold(want))) return true;
  const include = found.include ?? (files ? null : { dir: dirname(configPath), list: ['**/*'] });
  if (!include || !include.list.some((p) => tsconfigGlob(include.dir, p).test(want))) return false;
  return !exclude || !exclude.list.some((p) => tsconfigGlob(exclude.dir, p).test(want));
}

/**
 * A tsconfig include/exclude pattern as a regex over normalized absolute
 * paths: `*` and `?` stay inside one segment, `**` spans folders, and a last
 * segment with no wildcard and no extension names a folder.
 * @param {string} dir @param {string} pattern
 */
function tsconfigGlob(dir, pattern) {
  let full = norm(resolve(dir, pattern));
  const last = full.slice(full.lastIndexOf('/') + 1);
  if (!/[*?]/.test(last) && !/\.[^./]+$/.test(last)) full += '/**/*';
  const segments = full.split('/');
  const source = segments.map((segment, i) => {
    const end = i === segments.length - 1;
    if (segment === '**') return end ? '.*' : '(?:[^/]+/)*';
    const body = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
    return end ? body : body + '/';
  }).join('');
  return new RegExp('^' + source + '$', process.platform === 'win32' ? 'i' : '');
}

/** @type {typeof import('jsonc-parser').parse | null | undefined} */
let parseJsonc;

/**
 * tsconfig files are JSONC. The parser is one of the gate's dependencies; a
 * gate installed without them still reads comment-free configs.
 * @param {string} file @returns {Promise<Record<string, any> | null>}
 */
async function readTsconfig(file) {
  if (parseJsonc === undefined) {
    try {
      parseJsonc = (await import('jsonc-parser')).parse;
    } catch (error) {
      if (!hasCode(error, 'ERR_MODULE_NOT_FOUND')) throw error;
      parseJsonc = null;
    }
  }
  const raw = readIfSmall(file);
  if (raw === null) return null;
  const text = raw.replace(/^﻿/, '');
  try {
    const json = parseJsonc ? parseJsonc(text, [], { allowTrailingComma: true }) : JSON.parse(text);
    return json && typeof json === 'object' && !Array.isArray(json) ? json : null;
  } catch {
    return null; // an unparseable config is one tsc rejects as well
  }
}

/** @typedef {{ dir: string, name: string, bin: string }} TscProgram */

// "Cannot find name 'process'. Do you need to install type definitions for
// node / jQuery / a test runner?": a global the program lacks, not a fault of
// the file that names it.
const MISSING_GLOBALS = new Set(['TS2580', 'TS2581', 'TS2582', 'TS2591', 'TS2592', 'TS2593']);

/**
 * The tsconfig and the project's own tsc an edited file is checked with, or
 * null when the project has either missing or the file is not one it checks.
 * @param {string} abs @param {string} rel @returns {Promise<TscProgram | null>}
 */
export async function tscProgram(abs, rel) {
  if (!isTypeScriptSource(abs)) return null;
  const tsconfig = await typecheckConfig(abs, rel);
  // An .mts or .cts file is often there because the project compiles to the
  // other module system (vitest.config.mts beside "module": "commonjs"):
  // checked alone against a tsconfig that does not include it, valid code fails.
  if (tsconfig && /\.[mc]ts$/.test(abs) && !(await tsconfigCovers(join(tsconfig.dir, tsconfig.name), abs))) return null;
  const tsRoot = tsconfig && findUp(tsconfig.dir, (d) => existsSync(join(d, 'node_modules', 'typescript', 'bin', 'tsc')));
  return tsconfig && tsRoot ? { ...tsconfig, bin: join(tsRoot, 'node_modules', 'typescript', 'bin', 'tsc') } : null;
}

let tscSeq = 0;

/**
 * One tsc program over `targets` through a temp tsconfig that extends the
 * project's, so paths, jsx and types still apply; null targets keep the
 * project's own files and include, the whole program.
 * @param {TscProgram} program @param {string[] | null} targets
 * @param {string | null} buildInfo .tsbuildinfo for an incremental program, or null for a one-off
 * @param {number} timeoutMs
 * @returns {Promise<{ errors: import('./engine.mjs').Violation[] | null, timedOut: boolean, crash: string | null, global: string | null }>}
 *   `errors` null: timed out, the project's config does not fit a per-file
 *   check, or one of the two below. `crash`: tsc exited non-zero with no
 *   diagnostic at all. `global`: only diagnostics without a file, which come
 *   from the config.
 */
async function runTsc(program, targets, buildInfo, timeoutMs) {
  const tempConfig = join(program.dir, `.smugan-tsc-${process.pid}-${tscSeq++}.json`);
  try {
    writeFileSync(tempConfig, JSON.stringify({
      extends: `./${program.name}`,
      // Ambient declarations (declare module ...) live in .d.ts files the
      // project pulls in via its own include; dropping them made tsc
      // re-report every ambient-typed import as TS7016 (production app, sql.js FP).
      ...(targets ? { include: ['**/*.d.ts'], files: targets.map(norm) } : {}),
      // A reused .tsbuildinfo keeps unchanged dependencies from being
      // re-checked every run (production paid a cold ~16s tsc per save).
      // Baseline runs check a temp sibling, a different program, and stay
      // non-incremental.
      compilerOptions: { noEmit: true, composite: false, incremental: buildInfo !== null, ...(buildInfo ? { tsBuildInfoFile: buildInfo } : {}) },
    }));
    const result = await runNode([program.bin, '-p', tempConfig], program.dir, timeoutMs);
    if (result.timedOut) return { errors: null, timedOut: true, crash: null, global: null };
    const errors = parseTscMessages(result.output);
    // Non-zero with no file error: either a global diagnostic (a missing
    // `types` entry, a bad option) or, with no diagnostic at all, tsc itself
    // failing (out of memory, broken install). Neither is a pass.
    if (errors && errors.length === 0 && result.status !== 0) {
      const output = tail(result.output, 12) || `exit ${result.status}`;
      return /\berror TS\d+:/.test(result.output)
        ? { errors: null, timedOut: false, crash: null, global: output }
        : { errors: null, timedOut: false, crash: output, global: null };
    }
    return { errors, timedOut: false, crash: null, global: null };
  } finally {
    try { unlinkSync(tempConfig); } catch { /* smugan-ignore empty-catch: temp tsconfig cleanup is best-effort */ }
  }
}

/**
 * Diff-aware typecheck of files that share one tsconfig: a single tsc program
 * for all of them, then each file's own errors minus those its committed
 * version already had. Errors elsewhere in the compile closure are those
 * files' debt and never reported here. At most two tsc programs: the touched
 * files, then the committed versions of those with errors whose baseline is
 * not cached yet, all in one.
 * @param {TscProgram} program @param {{ abs: string, rel: string }[]} files @param {number} timeoutMs
 * @returns {Promise<{ failures: string[], unverified: 'timeout' | 'config' | 'baseline' | null }>}
 */
export async function typecheckFiles(program, files, timeoutMs, configTouched = false) {
  sweepStaleTemp(program.dir, /^\.smugan-tsc-[\w.-]+\.json$/);
  const key = files.length === 1 ? files[0].abs : join(program.dir, program.name);
  const current = await runTsc(program, files.map((f) => f.abs), buildInfoFile(key), timeoutMs);
  if (current.crash) return { failures: [`typecheck (tsc) failed without reporting a type error:\n${current.crash}`], unverified: null };
  if (current.global) {
    // A global diagnostic is the config's: the turn's when it changed the
    // tsconfig against git HEAD, debt when the committed one already has it.
    const configPath = join(program.dir, program.name);
    const head = gitHead(configPath);
    const changed = configTouched || head !== null && head.content.replace(/\r\n/g, '\n') !== (readIfSmall(configPath) ?? '').replace(/\r\n/g, '\n');
    return changed
      ? { failures: [`typecheck (tsc) — ${program.name} changed this turn and tsc rejects it:\n${current.global}`], unverified: null }
      : { failures: [], unverified: 'config' };
  }
  const currentErrors = current.errors;
  if (!currentErrors) return { failures: [], unverified: current.timedOut ? 'timeout' : 'config' };
  let withErrors = files.map((f) => ({ ...f, own: ownFileErrors(currentErrors, program.dir, f.abs) })).filter((f) => f.own.length > 0);
  /** @type {'timeout' | 'config' | 'baseline' | null} */
  let unverified = null;
  if (withErrors.some((f) => f.own.some((v) => MISSING_GLOBALS.has(v.rule)))) {
    // The per-file program lacks globals the whole one gets through another
    // file's import (pnpm keeps @types/node out of node_modules/@types, and a
    // vitest.config.ts brings it in): what `tsc -p` says about them decides.
    const whole = await runTsc(program, null, null, timeoutMs);
    const wholeErrors = whole.errors;
    if (!wholeErrors) unverified = whole.timedOut ? 'timeout' : 'config';
    withErrors = withErrors.map((f) => {
      const kept = wholeErrors ? ownFileErrors(wholeErrors, program.dir, f.abs) : [];
      return { ...f, own: f.own.filter((v) => !MISSING_GLOBALS.has(v.rule) || kept.some((k) => k.rule === v.rule && k.message === v.message)) };
    }).filter((f) => f.own.length > 0);
  }
  // 'tsc2': the severity/attribution semantics changed in 0.13; a baseline
  // measured under the old rules must not be subtracted here.
  /** @type {Map<string, Map<string, number>>} committed error counts; empty for a file outside git (full check) */
  const baselines = new Map();
  /** @type {{ abs: string, content: string, cacheFile: string }[]} */
  const misses = [];
  for (const f of withErrors) {
    const head = gitHead(f.abs);
    if (!head) { baselines.set(f.abs, new Map()); continue; }
    const cacheFile = baselineCacheFile(f.abs, 'tsc2', head.sha);
    const cached = readBaselineCache(cacheFile);
    if (cached) baselines.set(f.abs, new Map(cached));
    else misses.push({ abs: f.abs, content: head.content, cacheFile });
  }
  if (misses.length > 0) {
    // Temp siblings, so the committed content's relative imports resolve.
    const temps = misses.map((m) => {
      sweepStaleTemp(dirname(m.abs), /^\.smugan-tscbase-/);
      return join(dirname(m.abs), `.smugan-tscbase-${process.pid}-${tscSeq++}${extname(m.abs)}`);
    });
    try {
      misses.forEach((m, i) => writeFileSync(temps[i], m.content));
      const base = await runTsc(program, temps, null, timeoutMs);
      const baseErrors = base.errors;
      if (!baseErrors) unverified = base.timedOut ? 'timeout' : 'baseline';
      else {
        misses.forEach((m, i) => {
          const entries = [...countViolations(ownFileErrors(baseErrors, program.dir, temps[i]))];
          writeBaselineCache(m.cacheFile, entries);
          baselines.set(m.abs, new Map(entries));
        });
      }
    } finally {
      for (const temp of temps) {
        try { unlinkSync(temp); } catch { /* smugan-ignore empty-catch: temp baseline cleanup is best-effort */ }
      }
    }
  }
  /** @type {string[]} */
  const failures = [];
  for (const f of withErrors) {
    // No baseline measured: legacy debt smugan could not separate never blocks.
    const baseline = baselines.get(f.abs);
    const fresh = baseline ? freshAgainst(baseline, f.own) : [];
    if (fresh.length > 0) failures.push(`typecheck (${f.rel}) — ${fresh.length} new:\n${formatFresh(fresh)}`);
  }
  return { failures, unverified };
}
