// @ts-check
// Findings measured against the committed (git HEAD) version, cached per blob sha.
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { norm } from './engine.mjs';
import { checkEnabled, houseRuleOn } from './config.mjs';
import { CHECKS } from './checks/index.mjs';
import { onlyRequestedLines } from './build-speed.mjs';
import { MAX_FILE_BYTES, MANIFEST_RE } from './hook-io.mjs';

/**
 * Whether a Cargo manifest differs from its committed version only by the
 * profile lines Smugan asks for: then it changes no dependency and is not a
 * critical change. Any other line keeps it critical; so does a manifest git
 * does not track.
 * @param {string} abs @param {string | null} content
 */
export function requestedProfileOnly(abs, content) {
  if (content === null || !MANIFEST_RE.test(abs)) return false;
  const head = gitHead(abs);
  return head !== null && onlyRequestedLines(head.content, content);
}

/**
 * Multiset of violations keyed by rule+message.
 * @param {import('./engine.mjs').Violation[]} list @returns {Map<string, number>}
 */
export function countViolations(list) {
  /** @type {Map<string, number>} */
  const map = new Map();
  for (const v of list) {
    const key = v.rule + '|' + v.message;
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return map;
}

/**
 * Violations present beyond a baseline multiset — the ones actually
 * introduced. Legacy violations already in `baseline` are spent against it
 * and never reported, so touching a file never punishes lines it didn't add.
 * @param {Map<string, number>} baseline
 * @param {import('./engine.mjs').Violation[]} violations
 * @returns {import('./engine.mjs').Violation[]}
 */
export function freshAgainst(baseline, violations) {
  const budget = new Map(baseline);
  return violations.filter((v) => {
    const key = v.rule + '|' + v.message;
    const left = budget.get(key) ?? 0;
    if (left > 0) {
      budget.set(key, left - 1);
      return false;
    }
    return true;
  });
}

// --- diff-aware external checks: only NEW eslint/tsc problems block ---
//
// The categorical smugan checks already spare legacy lines (freshAgainst). The
// project's own eslint/tsc did not: touching a file that carried pre-existing
// debt blocked on ALL of it, every session from scratch. These helpers give
// those tools the same treatment — diff the current file's messages against the
// committed (git HEAD) version and surface only what this change introduced.
// The HEAD baseline is linted once per blob sha and cached, so an unchanged
// legacy file is never re-measured across sessions. No git / untracked file →
// full check (new code meets the full bar); a baseline that won't compute →
// fail open, never punishing debt smugan couldn't measure.

const BASELINE_CACHE_DIR = join(tmpdir(), 'smugan-baseline');

/**
 * Committed content + blob sha of a file, or null when it isn't tracked / no git.
 * @param {string} abs @returns {{ sha: string, content: string } | null}
 */
export function gitHead(abs) {
  const dir = dirname(abs);
  const run = (/** @type {string[]} */ args) => {
    try {
      return execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: MAX_FILE_BYTES,
      });
    } catch {
      return null;
    }
  };
  const root = run(['rev-parse', '--show-toplevel']);
  if (!root) return null;
  let rel;
  try {
    // Git can expand a Windows 8.3 temp path while Node preserves its alias.
    // Compare canonical filesystem paths before deriving the Git object path.
    rel = norm(relative(realpathSync.native(root.trim()), realpathSync.native(abs)));
  } catch { return null; } // A vanished/unreadable file has no usable baseline.
  const sha = run(['rev-parse', `HEAD:${rel}`]);
  if (!sha || !/^[0-9a-f]{7,64}$/.test(sha.trim())) return null;
  const content = run(['show', `HEAD:${rel}`]);
  return content === null ? null : { sha: sha.trim(), content };
}

/** @param {string} abs @param {string} kind @param {string} sha @returns {string} */
export function baselineCacheFile(abs, kind, sha) {
  const hash = createHash('sha256').update(`${norm(abs)}\0${kind}\0${sha}`).digest('hex').slice(0, 40);
  return join(BASELINE_CACHE_DIR, `${hash}.json`);
}

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
/** @type {string | null} */
let engineStamp = null;

/**
 * Cache kind for a HEAD baseline of smugan's own findings, which depend on the
 * engine's sources, the check options and which checks run on the file (the
 * config, the UI language, Supabase detection): a baseline left by other rules
 * (an update, a check turned on, a project that became Supabase) would make
 * legacy code look newly introduced and hold the turn.
 * @param {import('./config.mjs').SmuganConfig} config @param {string} rel
 */
export function findingsKind(config, rel) {
  engineStamp ??= createHash('sha256')
    .update(readdirSync(SRC_DIR, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((file) => readFileSync(file, 'utf8'))
      .join('\0'))
    .digest('hex')
    .slice(0, 16);
  const running = CHECKS.map((check) => (checkEnabled(config, check.name, rel) ? 1 : 0)).join('');
  return `smugan:${engineStamp}:${running}${houseRuleOn(config, 'db-naming') ? 1 : 0}:${JSON.stringify(config.checks)}`;
}

/** @param {string} file @returns {[string, number][] | null} */
export function readBaselineCache(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(data.entries) ? data.entries : null;
  } catch {
    return null;
  }
}

/** @param {string} file @param {[string, number][]} entries */
export function writeBaselineCache(file, entries) {
  try {
    mkdirSync(BASELINE_CACHE_DIR, { recursive: true });
    writeFileSync(file, JSON.stringify({ v: 1, entries }));
  } catch { /* smugan-ignore empty-catch: baseline cache is best-effort; a miss just recomputes */ }
}

/**
 * Current messages minus the git-HEAD baseline (cached per blob sha), leaving
 * only what this change introduced. No git baseline → all current (full check);
 * a baseline that won't lint → [] (fail open, legacy debt never blocks).
 * @param {string} abs @param {string} kind
 * @param {import('./engine.mjs').Violation[]} current
 * @param {(content: string) => import('./engine.mjs').Violation[] | null | Promise<import('./engine.mjs').Violation[] | null>} lintBaseline
 * @returns {Promise<import('./engine.mjs').Violation[]>}
 */
export async function freshVsHead(abs, kind, current, lintBaseline) {
  if (current.length === 0) return [];
  const head = gitHead(abs);
  if (!head) return current;
  const cacheFile = baselineCacheFile(abs, kind, head.sha);
  let entries = readBaselineCache(cacheFile);
  if (!entries) {
    const baseline = await lintBaseline(head.content);
    if (baseline === null) return [];
    entries = [...countViolations(baseline)];
    writeBaselineCache(cacheFile, entries);
  }
  return freshAgainst(new Map(entries), current);
}

/** @param {import('./engine.mjs').Violation[]} fresh @returns {string} */
export function formatFresh(fresh) {
  return fresh.slice(0, 25).map((v) => `  line ${v.line}  [${v.rule}]  ${v.message}`).join('\n');
}
