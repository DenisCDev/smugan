// @ts-check
// Claude Code hook enforcement.
//   pre  (PreToolUse, exit 2 blocks the tool call): runs the smugan checks on
//         the content a Write/Edit is about to produce; only NEW violations
//         block, so touching a legacy file doesn't punish unrelated lines.
//   post (PostToolUse, exit 2 feeds stderr back to Claude): runs the project's
//         own eslint on the touched file, time-boxed, and reports only
//         problems NEW vs the committed (git HEAD) version — pre-existing debt
//         in a file you merely edited never blocks (measured once per blob sha,
//         cached). Also records the touched file so the stop hook knows what
//         this turn did.
//   stop (Stop, exit 2 keeps the turn alive): mechanical Definition of Done —
//         re-runs the gate on files touched this turn plus the project's
//         typecheck/tests scripts; with no typecheck script, tsc on the
//         touched files, diff-aware like post; with Vitest, up to 3 one-line
//         mutations of the changed lines. Never a build. One block per
//         turn, two when the turn touched a critical file.
// Internal smugan failures always fail open — never block the session.
// "mode": "warn" (config.mjs) runs the same checks and reports the same
// findings, but every event exits 0: nothing blocks and no Stop holds.
import { dirname, resolve, relative } from 'node:path';
import { norm } from './engine.mjs';
import { isIgnored, loadConfig } from './config.mjs';
import { clip } from './session-log.mjs';
import { updateTurn } from './turn-state.mjs';
import { hasCode } from './file-state.mjs';
import { riskOverrideDir } from './risk.mjs';
import { OK, ownTurn, note, turnMarkerPath, isAssistantState, isScratchpad, lowerRefused, MANIFEST_RE, withNote, readIfSmall, userNote } from './hook-io.mjs';
import { bashHook } from './hook-shell.mjs';
import { buildSpeedHint, contractHint, aiHint, docsHint, sessionHook, testHint } from './hook-context.mjs';
import { recoverMutation } from './mutation.mjs';
import { preHook, editedContent } from './hook-pre.mjs';
import { postHook } from './hook-post.mjs';
import { stopHook } from './hook-stop.mjs';
export { longPath } from './hook-io.mjs';
export { gitHead } from './hook-baseline.mjs';
export { parseEslintMessages, parseTscMessages, ownFileErrors, typecheckConfig, tsconfigCovers } from './hook-typecheck.mjs';
export { packageManager, cargoCrates } from './hook-stop-scripts.mjs';

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

/**
 * @param {'pre' | 'post' | 'stop' | 'session' | 'bash'} kind
 * @param {any} input parsed hook JSON from stdin
 * @returns {Promise<{ exitCode: number, stderr: string, stdout?: string, context?: string, warned?: boolean }>}
 *   `context` is text for the model; only the Claude Code launcher delivers
 *   it (PreToolUse and SessionStart additionalContext), except that `warned`
 *   marks warn-mode findings, which every adapter with a non-blocking channel
 *   delivers (PostToolUse included).
 */
export async function runHook(kind, input) {
  try {
    // A file an end-of-turn mutation run left mutated goes back before
    // anything reads it: the host killed that Stop past its deadline.
    /** @type {string | null} */
    let recovered = null;
    try {
      recovered = recoverMutation(input?.session_id);
    } catch (error) {
      note(input?.session_id, { hook: kind, outcome: 'mutation-recovery-failed', detail: clip(error instanceof Error ? error.message : String(error)) });
    }
    // `await` keeps the fail-open catch in force for async rejections too —
    // without it a rejected promise escapes runHook and the contract lies.
    const result = await route(kind, input);
    if (!recovered) return result;
    return result.exitCode === 0 ? withNote(result, recovered) : { ...result, stderr: result.stderr + recovered + '\n' };
  } catch (error) {
    const code = ['EEXIST', 'EPERM', 'EACCES', 'ENOENT', 'EBUSY'].find((value) => hasCode(error, value));
    const message = 'smugan: gate unavailable — an internal check or state update failed' + (code ? ` (${code})` : '') + '. This event was not verified; check the installation or the session state and run the checks again.';
    note(input?.session_id, { hook: kind, outcome: 'gate-unavailable', code: code ?? null, detail: clip(error instanceof Error ? error.message : String(error)) });
    return { exitCode: 0, stderr: message + '\n', stdout: userNote(message) };
  }
}

/**
 * @param {'pre' | 'post' | 'stop' | 'session' | 'bash'} kind @param {any} input
 * @returns {Promise<{ exitCode: number, stderr: string, stdout?: string, context?: string, warned?: boolean }>}
 */
async function route(kind, input) {
  if (kind === 'stop') return await stopHook(input);
  if (kind === 'session') return await sessionHook(input);
  if (kind === 'bash') return bashHook(input);

  const toolInput = input?.tool_input ?? {};
  const filePath = toolInput.file_path;
  if (!EDIT_TOOLS.has(input?.tool_name) || typeof filePath !== 'string') return OK;

  const abs = resolve(filePath);
  if (kind === 'pre' && norm(abs).toLowerCase().startsWith(norm(riskOverrideDir()).toLowerCase() + '/')) {
    return lowerRefused(input?.session_id, 'it writes where forced levels are kept');
  }
  if (isScratchpad(abs)) return OK;
  const config = loadConfig(dirname(abs));
  const rel = norm(relative(config.root, abs));
  if (rel.startsWith('..') || isIgnored(rel, config)) return OK;

  if (kind === 'pre') {
    const result = preHook(abs, rel, input.tool_name, toolInput, config, input?.session_id, ownTurn(input));
    if (result.exitCode !== 0) return result;
    const current = readIfSmall(abs);
    // What the file holds plus what the edit writes: an Edit's new_string
    // rarely repeats the import or the model id the file already has.
    const text = [current, writtenText(toolInput)].filter((t) => typeof t === 'string').join('\n');
    // A manifest is judged by what it will hold: the profile lines Smugan asks for are not a dependency change.
    const manifest = MANIFEST_RE.test(rel) ? editedContent(input.tool_name, toolInput, current) : null;
    const speed = await buildSpeedHint(abs, rel, manifest, config, input?.session_id);
    const context = [result.context, contractHint(abs, rel, text, config, input?.session_id, manifest), aiHint(abs, rel, text, config, input?.session_id), docsHint(abs, rel, text, config, input?.session_id), speed?.context].filter(Boolean).join('\n\n');
    const told = speed?.user ? withNote(result, speed.user) : result;
    return context ? { ...told, context } : told;
  }
  if (ownTurn(input)) recordTouch(input?.session_id, abs);
  /** @type {{ exitCode: number, stderr: string, stdout?: string, context?: string, warned?: boolean }} */
  const result = await postHook(abs, rel, config, input?.session_id);
  const hint = testHint(abs, rel, input?.session_id);
  if (!hint) return result;
  return result.exitCode === 0 ? { ...result, context: [result.context, hint].filter(Boolean).join('\n\n') } : { ...result, stderr: result.stderr + hint + '\n' };
}

/** @param {unknown} sessionId @param {string} abs */
function recordTouch(sessionId, abs) {
  const marker = turnMarkerPath(sessionId);
  if (!marker || isAssistantState(abs)) return;
  updateTurn(marker, (state) => {
    if (!state.files.includes(abs)) state.files.push(abs);
  });
}

/** What a Write/Edit/MultiEdit puts in the file, for content-based risk. @param {any} toolInput */
function writtenText(toolInput) {
  if (typeof toolInput.content === 'string') return toolInput.content;
  if (typeof toolInput.new_string === 'string') return toolInput.new_string;
  if (Array.isArray(toolInput.edits)) return toolInput.edits.map((/** @type {any} */ e) => String(e?.new_string ?? '')).join('\n');
  return null;
}
