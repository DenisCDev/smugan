// @ts-check
// Shared helpers of the hook events: results, logging, turn-marker paths, bounded file reads and child processes.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { norm } from './engine.mjs';
import { clip, logEvent } from './session-log.mjs';
import { hasCode } from './file-state.mjs';
import { stopTree } from './stop-policy.mjs';

export const OK = { exitCode: 0, stderr: '' };
export const BLOCK = 2;
export const MAX_FILE_BYTES = 1024 * 1024;

/**
 * Whether the event belongs to the session's own turn. A subagent's tool
 * calls carry the session's id plus an `agent_id` (Claude Code 2.1.332 hook
 * input); counted as the turn's, a subagent working in another worktree made
 * the coordinator's Stop type-check and compile code its turn never changed.
 * The subagent's edits still get the pre and post checks.
 * @param {any} input
 */
export const ownTurn = (input) => !(typeof input?.agent_id === 'string' && input.agent_id !== '');

/**
 * Records a block or a fail-open for `smugan why`. Never changes the decision
 * being explained: a failed write is dropped.
 * @param {unknown} sessionId @param {Record<string, unknown>} event
 */
export function note(sessionId, event) {
  try {
    logEvent(sessionId, event);
  } catch { /* smugan-ignore empty-catch: the log only explains a decision already taken */ }
}

// --- turn state: which files did this turn modify (written by post, read by stop) ---

/** @param {unknown} sessionId */
export function turnMarkerPath(sessionId) {
  const safe = String(sessionId ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
  return safe ? join(tmpdir(), 'smugan-turn-' + safe + '.json') : null;
}

/**
 * Files inside the Claude config dir (memory, settings, installed rules) are
 * assistant state, not project code — they never count toward the turn's DoD.
 * @param {string} abs
 */
export function isAssistantState(abs) {
  const claudeDir = norm(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
  return norm(abs).toLowerCase().startsWith(claudeDir.toLowerCase() + '/');
}

/**
 * The Claude scratchpad (<tmpdir>/claude/**) holds throwaway session tooling —
 * probe scripts, extractors, one-off fixtures. Printing IS their purpose and
 * they never ship, so gating them only forces contortions of disposable code.
 * @param {string} abs
 */
export function isScratchpad(abs) {
  const root = norm(join(tmpdir(), 'claude'));
  return norm(abs).toLowerCase().startsWith(root.toLowerCase() + '/');
}

/**
 * Lowering the risk level skips tests and reviews, so it is the user's call:
 * the agent's Bash and edit tools are refused, and the user runs the command
 * in a terminal or with `!` in Claude Code, which no hook sees.
 * @param {unknown} sessionId @param {string} why
 */
export function lowerRefused(sessionId, why) {
  note(sessionId, { hook: 'pre', outcome: 'blocked', rules: ['risk-override'], detail: why });
  return { exitCode: BLOCK, stderr: `smugan gate: blocked — ${why}. Lowering the risk level skips tests and reviews, so only the user does it. Ask the user to run it in their own terminal or with \`!\` in Claude Code; raising it (\`smugan risk critical\`) and reading it (\`smugan risk\`) stay open to you.\n` };
}

/**
 * A Windows 8.3 short path (`...\RUNNER~1\AppData\...`, what some machines hand
 * out as TEMP) spelled out in full. Git always answers with the long form, so
 * a file the tools named short counted as a second file next to the one git
 * listed. A path that does not exist yet keeps its own last parts.
 * @param {string} abs
 */
export function longPath(abs) {
  if (process.platform !== 'win32' || !abs.includes('~')) return abs;
  /** @type {string[]} */
  const rest = [];
  let dir = abs;
  for (;;) {
    try {
      return join(realpathSync.native(dir), ...rest);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) return abs;
      const parent = dirname(dir);
      if (parent === dir) return abs;
      rest.unshift(basename(dir));
      dir = parent;
    }
  }
}

/** A Cargo manifest, whose dependencies make it critical. */
export const MANIFEST_RE = /(?:^|[\\/])cargo\.toml$/i;

/**
 * Adds a line for the user to a result that lets the event through, beside a
 * line it may already carry.
 * @param {{ exitCode: number, stderr: string, stdout?: string, context?: string, warned?: boolean }} result @param {string} text
 */
export function withNote(result, text) {
  const previous = result.stdout ? JSON.parse(result.stdout).systemMessage : null;
  return { ...result, stdout: userNote(typeof previous === 'string' ? `${previous}\n${text}` : text) };
}

/** @param {unknown} error */
export const reason = (error) => clip(error instanceof Error ? error.message : String(error));

/** @param {string} abs */
export function readIfSmall(abs) {
  try {
    const stats = statSync(abs);
    if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return null;
    return readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

/**
 * A finding under "mode": "warn": exit 0 with an empty stderr, because the
 * adapters read exit-0 stderr as a hold (Antigravity, OpenCode) or as debt
 * that denies the next call (Grok). The findings ride the channels that do
 * not block: `context` for the model, the systemMessage for the user.
 * @param {string} text
 */
export function warned(text) {
  return { exitCode: 0, stderr: '', stdout: userNote(text.trimEnd()), context: text.trimEnd(), warned: true };
}

/**
 * @param {string} startDir @param {(dir: string) => boolean} predicate
 * @returns {string | null}
 */
export function findUp(startDir, predicate) {
  let dir = startDir;
  for (;;) {
    if (predicate(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Truncates runner output keeping BOTH ends: the head carries the command
 * echo/context, the tail carries what actually matters — test runners print
 * the failure names and the summary LAST. The old head-only cut spent its 40
 * lines on "running test … ok" noise and dropped the FAIL lines entirely
 * (measured on a realistic 55-line run: zero failure names survived).
 * @param {string} out @param {number} max
 */
export function tail(out, max = 30) {
  const lines = out.trim().split('\n');
  if (lines.length <= max) return out.trim();
  const head = 8;
  // keeps head + last (max - head); with lines.length > max the two slices
  // can never overlap, and the marker reports exactly what was dropped.
  return [
    ...lines.slice(0, head),
    `… (${lines.length - max} lines omitted) …`,
    ...lines.slice(head - max),
  ].join('\n');
}

/**
 * Non-blocking node run: eslint and tsc are independent single-file checks,
 * and running them concurrently turns the post-hook's wall-clock from their
 * SUM into their MAX (production measured ~16s tsc + eslint per edit,
 * "dezenas de vezes por hora" — production app, ago/2026).
 * @param {string[]} args @param {string} cwd @param {number} timeoutMs @param {string} [input]
 * @returns {Promise<{ status: number, output: string, stdout: string, stderr: string, timedOut: boolean }>}
 */
export function runNode(args, cwd, timeoutMs, input) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    /** @type {import('node:child_process').ChildProcess} */
    let child;
    try {
      child = spawn(process.execPath, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      resolve({ status: 1, output: '', stdout: '', stderr: '', timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      // On Windows a killed node leaves its own children (vitest's forks) running.
      if (process.platform === 'win32' && child.pid) {
        stopTree(child.pid).catch((error) => { stderr += `\nsmugan: process tree not confirmed stopped (${reason(error)})\n`; });
        return;
      }
      try {
        child.kill();
      } catch { /* smugan-ignore empty-catch: already-dead child */ }
    }, timeoutMs);
    // setEncoding: without it a multi-byte UTF-8 char split across chunks
    // decodes as U+FFFD, and a pt-BR eslint message would differ between the
    // current and baseline runs — corrupting the rule+message diff identity.
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const MAX_CAPTURE = 16 * 1024 * 1024; // parity with the old execFileSync maxBuffer
    child.stdout?.on('data', (d) => { if (stdout.length < MAX_CAPTURE) stdout += d; });
    child.stderr?.on('data', (d) => { if (stderr.length < MAX_CAPTURE) stderr += d; });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ status: 1, output: stdout + stderr, stdout, stderr, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: typeof code === 'number' ? code : 1, output: stdout + stderr, stdout, stderr, timedOut });
    });
    child.stdin?.on('error', () => { /* smugan-ignore empty-catch: EPIPE when the child exits before reading stdin */ });
    if (input !== undefined) child.stdin?.write(input);
    child.stdin?.end();
  });
}

/**
 * Prose. Editing it cannot change what typecheck, tests or a build produce, so
 * running the project's scripts for a docs-only turn pays full price (in a
 * monorepo, the whole suite) for a guaranteed-unchanged answer — and then
 * reports "this turn modified code" about a turn that modified none.
 * `runTests`'s vitest path already worked this way (no code file → nothing
 * related to run); the plain-script path did not.
 *
 * Deliberately narrow — everything not listed here still counts as code: .mdx
 * compiles in MDX-aware frameworks, and JSON/YAML/SQL feed builds, fixtures
 * and migrations. Only files nothing can execute belong here.
 */
export const PROSE_ONLY_RE = /\.(?:md|markdown|txt|rst|adoc)$/i;

/**
 * A user-facing note on the exit-0 paths: Claude Code delivers exit-0 stderr
 * to NOBODY (verified in production — give-up messages were dead text the
 * model never saw and the user never read). The documented channel that still
 * works on exit 0 is stdout JSON `systemMessage`, which surfaces in the UI at
 * zero model-token cost.
 * @param {string} text
 */
export function userNote(text) {
  return JSON.stringify({ systemMessage: text }) + '\n';
}
