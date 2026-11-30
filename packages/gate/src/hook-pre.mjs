// @ts-check
// PreToolUse: smugan checks on the content a Write/Edit is about to produce.
import { existsSync } from 'node:fs';
import { relative } from 'node:path';
import { analyzeContent, norm, parseSuppressions } from './engine.mjs';
import { checkEnabled } from './config.mjs';
import { assertionProfile, testCounts } from './assertion-weakening.mjs';
import { isTestPath } from './checks/test-weakening.mjs';
import { readTurn, updateTurn } from './turn-state.mjs';
import { criticalReason, riskOverride } from './risk.mjs';
import { CODE_FILE_RE, functionNames } from './functions.mjs';
import { driftCounts, driftFindings } from './contract-drift.mjs';
import awaitInLoop from './checks/await-in-loop.mjs';
import { lineFingerprints } from './mutation.mjs';
import { OK, BLOCK, note, turnMarkerPath, isAssistantState, MANIFEST_RE, readIfSmall, warned } from './hook-io.mjs';
import { requestedProfileOnly, countViolations, freshAgainst } from './hook-baseline.mjs';

/**
 * Snapshots a file's violation counts the first time this turn touches it —
 * the turn-start state that pre already computed as `before`. First touch
 * wins: later edits never overwrite it, so the baseline stays anchored to how
 * the file arrived. The stop hook subtracts this, blocking only what the turn
 * introduced, never legacy violations in a file the turn merely edited. A test
 * file that already existed also keeps its per-test assertion profile, so stop
 * can tell an assertion this turn removed from one that never existed.
 * @param {unknown} sessionId @param {string} abs @param {string} rel @param {Map<string, number>} counts
 * @param {[string, number][] | null} assertions
 * @param {string | null} before the file at this first touch; null when absent or too large
 */
function recordBaseline(sessionId, abs, rel, counts, assertions, before) {
  const marker = turnMarkerPath(sessionId);
  if (!marker || isAssistantState(abs)) return;
  const tests = assertions && before !== null ? testCounts(before) : null;
  updateTurn(marker, (state) => {
    if (abs in state.baselines) return; // first touch wins
    state.baselines[abs] = [...counts];
    if (assertions) state.assertions[abs] = assertions;
    if (tests) state.tests[abs] = tests;
    if (!existsSync(abs)) state.created.push(abs);
    else if (before !== null && CODE_FILE_RE.test(abs)) {
      state.functions[abs] = functionNames(before);
      state.drift[abs] = driftCounts(driftFindings(rel, before));
      if (!isTestPath(rel)) state.lines[abs] = lineFingerprints(before);
    }
  });
}

/**
 * @param {string | null} content
 * @param {{ old_string?: string, new_string?: string, replace_all?: boolean }[]} edits
 */
function applyEdits(content, edits) {
  // EOL-normalized on both sides: patch-derived edits arrive LF while autocrlf
  // checkouts keep CRLF on disk — a raw includes() then never matches, the
  // judgment silently failed open, and the gate was OFF for every Update File
  // on a CRLF working tree. The result only feeds analyzeContent (which
  // normalizes anyway), never the disk, so this costs nothing.
  let result = content === null ? null : content.replace(/\r\n/g, '\n');
  for (const edit of edits) {
    const oldStr = (edit.old_string ?? '').replace(/\r\n/g, '\n');
    const newStr = (edit.new_string ?? '').replace(/\r\n/g, '\n');
    if (result === null || oldStr === '' || !result.includes(oldStr)) return null;
    // A function, never the string: as a replacement string, `$'`, `$&`, `$$`
    // and "$`" in the new text are patterns, and 'R$' or a plpgsql `$$` body
    // judged a text the tool never writes.
    result = edit.replace_all ? result.split(oldStr).join(newStr) : result.replace(oldStr, () => newStr);
  }
  return result;
}

/**
 * @param {string} abs @param {string} rel @param {string} tool
 * @param {any} toolInput @param {import('./config.mjs').SmuganConfig} config
 * @param {unknown} sessionId @param {boolean} own the session's own turn, not a subagent's
 * @returns {{ exitCode: number, stderr: string, stdout?: string, context?: string, warned?: boolean }}
 */
export function preHook(abs, rel, tool, toolInput, config, sessionId, own) {
  const before = readIfSmall(abs);
  const after = editedContent(tool, toolInput, before);
  const beforeCounts = countViolations(before === null ? [] : analyzeContent(rel, before, config));
  // Anchor the stop hook's diff to how this file arrived at the turn's start —
  // even when the edit itself fails (old_string mismatch): a failed attempt is
  // often the turn's FIRST touch, and skipping it left stop without a baseline,
  // punishing legacy debt with a full check.
  if (own) recordBaseline(sessionId, abs, rel, beforeCounts, before !== null && isTestPath(rel) ? assertionProfile(before) : null, before);
  if (after === null) return OK; // nothing to judge — the tool will error or it's not ours

  // dead-imports never blocks an Edit: a multi-step change legitimately passes
  // through import-without-usage (or usage-without-import), and gating either
  // ordering only trained workarounds — in production (jul/2026, 15+
  // blocks) every single pre-block was such an intermediate state, while the
  // one real orphaned import was caught by the stop hook, which stays the
  // backstop for the turn's FINAL state. A Write hands over the whole file —
  // that IS a final state, so there the check still applies.
  const judged = freshAgainst(beforeCounts, analyzeContent(rel, after, config)).filter(
    (v) => tool === 'Write' || v.rule !== 'dead-imports',
  );
  // Performance is checked only in a critical turn: an ordinary edit pays
  // nothing for it, and only the loops this edit adds count.
  if (checkEnabled(config, 'await-in-loop') && awaitInLoop.appliesTo(rel) && turnIsCritical(sessionId, config, rel, after)) {
    const loops = (/** @type {string} */ code) => awaitInLoop.run({ content: code }).map((f) => ({ file: rel, rule: awaitInLoop.name, severity: 'error', ...f }));
    const { suppressed } = parseSuppressions(after.replace(/\r\n/g, '\n').split('\n'));
    judged.push(...freshAgainst(countViolations(before === null ? [] : loops(before)), loops(after)).filter((v) => !suppressed(v.rule, v.line)));
  }
  if (judged.length === 0) return OK;

  const warn = config.mode === 'warn';
  const count = `${judged.length} violation${judged.length === 1 ? '' : 's'} in ${rel}`;
  let stderr = warn
    ? `smugan gate (warn mode, nothing blocked): this ${tool} introduces ${count}:\n`
    : `smugan gate: blocked — this ${tool} would introduce ${count}:\n`;
  for (const v of judged) stderr += `  line ${v.line}  [${v.rule}]  ${v.message}\n`;
  stderr += (warn ? 'Fix them in this change when you can.' : 'Fix the content and retry.') + ' False positive? Add: // smugan-ignore <rule>: <reason (6+ chars)>\n';
  note(sessionId, { hook: 'pre', outcome: warn ? 'warned' : 'blocked', root: norm(config.root), file: rel, rules: [...new Set(judged.map((v) => v.rule))] });
  return warn ? warned(stderr) : { exitCode: BLOCK, stderr };
}

/**
 * What the file will hold once the tool runs; null when the edit cannot apply.
 * @param {string} tool @param {any} toolInput @param {string | null} before
 * @returns {string | null}
 */
export function editedContent(tool, toolInput, before) {
  if (tool === 'Write') return typeof toolInput.content === 'string' ? toolInput.content : null;
  if (tool === 'Edit') return applyEdits(before, [toolInput]);
  if (tool === 'MultiEdit' && Array.isArray(toolInput.edits)) return applyEdits(before, toolInput.edits);
  return null;
}

/**
 * Whether the turn is critical so far: a forced level, this file, or a file
 * the turn already touched, as the Stop will judge it.
 * @param {unknown} sessionId @param {import('./config.mjs').SmuganConfig} config @param {string} rel @param {string} content
 */
function turnIsCritical(sessionId, config, rel, content) {
  const forced = riskOverride(config.root);
  if (forced) return forced.level === 'critical';
  if (criticalReason(rel, content)) return true;
  const marker = turnMarkerPath(sessionId);
  if (!marker || !existsSync(marker)) return false;
  return readTurn(marker).files.some((f) => {
    const other = norm(relative(config.root, f));
    return !other.startsWith('..') && criticalReason(other) !== null && !(MANIFEST_RE.test(f) && requestedProfileOnly(f, readIfSmall(f)));
  });
}
