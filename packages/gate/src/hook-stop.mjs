// @ts-check
// Stop: the mechanical Definition of Done for the files the turn touched.
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { analyzeContent, norm, parseSuppressions } from './engine.mjs';
import { checkEnabled, checkOptions, globToRegExp, isIgnored, loadConfig } from './config.mjs';
import { assertionProfile, removedTests, testCounts, testInventory, weakenedTests } from './assertion-weakening.mjs';
import { isTestPath, TEST_PATH_RE } from './checks/test-weakening.mjs';
import { clip, writeReport } from './session-log.mjs';
import { readTurn, retireTurn, updateTurn } from './turn-state.mjs';
import { hasCode } from './file-state.mjs';
import { contractRoot, readContract } from './contract.mjs';
import { fileLevel, higher, LEVELS, riskOverride } from './risk.mjs';
import { CODE_FILE_RE } from './functions.mjs';
import { explorationResidue, recentUserPrompts } from './residue.mjs';
import { introducedDrift } from './contract-drift.mjs';
import { MIN_TOKENS, newClones } from './clones.mjs';
import { contentAt } from './shell-writes.mjs';
import { ANALYZER_TARGET_ADVICE, takeHints } from './build-speed.mjs';
import { OK, BLOCK, note, turnMarkerPath, isAssistantState, MANIFEST_RE, reason, readIfSmall, warned, PROSE_ONLY_RE, userNote, tail } from './hook-io.mjs';
import { rootKey, trackOverrides, takeVanished } from './hook-session-state.mjs';
import { requestedProfileOnly, freshAgainst, gitHead, findingsKind, freshVsHead } from './hook-baseline.mjs';
import { shellChanges, deletedTestFiles, baselineOf, SHELL_HISTORY_BUDGET_MS, turnFindings } from './hook-shell.mjs';
import { isTypeScriptSource } from './hook-typecheck.mjs';
import { packageManager, recordScriptResult, scriptPlan, runnable, cargoCheck, runTests, tscGroups, typecheckTouched, mutateTouched, inBudget, recordJob, PENDING_MARK, STOP_MARGIN_MS } from './hook-stop-scripts.mjs';
import { lineFingerprints, MAX_MUTATIONS } from './mutation.mjs';
import { covers, dropJob, inputsPrint, listJobs } from './stop-background.mjs';
import { notPorted } from './not-ported.mjs';

// --- stop hook: mechanical Definition of Done for the whole turn ---

// A hold re-runs every check and costs the session a round trip. A turn that
// touched a critical file keeps two tries; any other turn gets one: the
// model sees the failures once and shows its own passing run, instead of the
// hook re-proving each fix.
const MAX_STOP_BLOCKS = 2;
const ROUTINE_STOP_BLOCKS = 1;
// Every project root can spend typecheck + tests inside one shared Stop
// deadline, so a turn spanning many projects only scripts the first few.
const MAX_SCRIPT_ROOTS = 2;
// As many packages as a workspace test run scopes to.
const MAX_SMOKES = 3;

/** @param {string} marker */
function tryUnlink(marker) {
  try {
    unlinkSync(marker);
  } catch { /* smugan-ignore empty-catch: marker cleanup is best-effort */ }
}

// --- cross-turn debt: failures that already spent a turn's block budget ---
//
// The per-turn cap stops infinite loops inside ONE turn, but the counter died
// with the turn marker: a persistently red suite (usually debt the turn never
// caused) re-blocked EVERY turn 3×, re-running the whole suite each time.
// The debt file remembers the fingerprint of what was still failing when a
// turn spent its budget; a later turn failing with the SAME fingerprint ends
// quietly. Any change in the failure set — progress or a new break — blocks
// again with a fresh budget, and a green run deletes the debt so a future
// regression gets the full treatment.

/** @param {unknown} sessionId */
function stopDebtPath(sessionId) {
  const safe = String(sessionId ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
  return safe ? join(tmpdir(), 'smugan-stopdebt-' + safe + '.json') : null;
}

/**
 * Identity of ONE failure — a gate line, or one check/package's script run.
 * Runner output is full of run-to-run noise that made identical failures look
 * new every round: the 0.12.1 dedup never fired once in production because the
 * fingerprint kept ISO log-prefix timestamps and tail-truncation counts
 * (production app, jul/2026). Masks are deliberately NARROW — durations, BRACKETED
 * log-prefix timestamps, and smugan's own truncation counter — so two failures
 * differing in an asserted VALUE (a bare date in an expect diff) stay
 * distinct: when masking errs, it must err toward re-blocking, never toward
 * absorbing a new regression as known debt.
 * @param {string} failure
 */
function failureUnit(failure) {
  return failure
    .replace(/duration_ms[:=\s]\s*[\d.]+/gi, 'duration_ms #')
    .replace(/\bduration\s+[\d.]+\s*m?s\b/gi, 'duration #')
    .replace(/\b\d+(?:\.\d+)?\s*m?s\b/gi, '# ms')
    .replace(/\[\d{4}-\d{2}-\d{2}T[^\]\n]*\]/g, '[#ts]')
    .replace(/\(\d+ (?:more lines|lines omitted)\)/g, '(# lines)')
    .trim();
}

/** @param {string | null} debtFile @returns {Set<string>} */
function readDebt(debtFile) {
  if (!debtFile) return new Set();
  try {
    const data = JSON.parse(readFileSync(debtFile, 'utf8'));
    if (Array.isArray(data.prints)) {
      return new Set(data.prints.filter((/** @type {unknown} */ p) => typeof p === 'string'));
    }
    // pre-0.13 debt files carried one concatenated print
    return new Set(typeof data.print === 'string' ? [data.print] : []);
  } catch {
    return new Set();
  }
}

/**
 * Claude Code (observed in the 2.1.220 binary, still present in 2.1.299) DEMOTES a Stop hook's exit 2 to
 * a non-blocking "hook script appears to be missing" when stdout is empty AND
 * stderr matches /no such file|can't open/i — which raw runner output
 * ("ENOENT: no such file or directory") matches all the time. In production
 * that silently killed the DoD hold: the model was never re-invoked. Rewording
 * keeps the meaning; the non-empty stdout retires the heuristic's other half.
 * Accepted cost: the rewrite also touches SNIFFED PHRASES QUOTED INSIDE test
 * output (an assertion on an ENOENT message reads "file does not exist" in the
 * relay) — a wrong literal in a diff beats a hold that silently dies.
 * @param {string} text
 */
function defuseHarnessSniff(text) {
  return text
    .replace(/no such file or directory/gi, 'file or directory does not exist')
    .replace(/no such file/gi, 'file does not exist')
    .replace(/can't open/gi, 'cannot open');
}

const STOP_BLOCK_STDOUT = 'smugan stop: turn held — Definition of Done report on stderr.\n';

/**
 * checkTurn's answer when files changed while it checked them: what it saw is
 * already stale, so Stop checks the newer state right away instead of
 * holding the turn. Only a failed check holds a turn.
 */
const STALE = Object.freeze({ exitCode: 0, stderr: '' });
// How long a Stop may keep the session waiting. A check still running at the
// end of it goes on in the background and its result comes with the next
// Stop: in real sessions, Stops that ran into the host's 300 s timeout were
// cancelled with every result lost. A host with a shorter timeout sets
// SMUGAN_STOP_DEADLINE_MS below its own; SMUGAN_STOP_BUDGET_MS changes the budget.
const STOP_BUDGET_MS = 90_000;

/** The Stop's budget in ms: the shorter of the budget and a host's deadline. */
export function stopBudget() {
  return Math.min(Number(process.env.SMUGAN_STOP_BUDGET_MS) || STOP_BUDGET_MS, Number(process.env.SMUGAN_STOP_DEADLINE_MS) || Infinity);
}

/** @param {number} ms */
const clockAt = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/**
 * @typedef {{ failures: string[], incomplete: string[], ran: import('./hook-stop-scripts.mjs').RanStep[], roots: string[] }} Delivered
 * @typedef {Delivered & { root: string, key: string, files: string[] }} CarriedEntry
 * @typedef {{ entries: CarriedEntry[], done: string[] }} Carried
 * What background checks of earlier Stops left for this one, one entry per
 * job. `done`: their job files, removed once this Stop has written its verdict.
 */

/** @param {CarriedEntry[]} entries @returns {Delivered} */
function merged(entries) {
  return {
    failures: entries.flatMap((e) => e.failures),
    incomplete: entries.flatMap((e) => e.incomplete),
    ran: entries.flatMap((e) => e.ran),
    roots: entries.flatMap((e) => e.roots),
  };
}

/**
 * The background checks of earlier Stops that finished. A result on files
 * that still read the same counts as this Stop's own check; one on files that
 * changed since is listed without holding the turn, since the next run on the
 * current files decides. Checks still running stay where they are.
 * @param {unknown} sessionId @returns {Carried}
 */
function backgroundResults(sessionId) {
  /** @type {Carried} */
  const carried = { entries: [], done: [] };
  for (const { file, job } of listJobs(sessionId)) {
    if (!job.result && !job.crashed) continue;
    carried.done.push(file);
    /** @type {CarriedEntry} */
    const entry = { root: job.root, key: job.key, files: job.files, failures: [], incomplete: [], ran: [], roots: [job.root] };
    carried.entries.push(entry);
    // Failures keep the check's own label, so a known failure matches its debt.
    const label = `${job.label} (background run from ${clockAt(job.startedAt)})`;
    if (!job.result) {
      entry.incomplete.push(`${label}: not verified, ${job.crashed}.`);
      entry.ran.push({ label, status: 'unverified' });
      continue;
    }
    /** @type {import('./hook-stop-scripts.mjs').RanStep[]} */
    const ran = [];
    /** @type {string[]} */
    const failures = [];
    /** @type {string[]} */
    const incomplete = [];
    recordJob(job, job.label, failures, incomplete, ran);
    const status = ran.length === 1 ? ran[0].status : failures.length ? 'failed' : 'passed';
    if (inputsPrint(job.files) === job.inputs) {
      entry.failures.push(...failures);
      entry.incomplete.push(...incomplete);
      entry.ran.push({ label, status });
    } else {
      entry.ran.push({ label, status: 'stale' });
      if (failures.length) entry.incomplete.push(`${label}: failed on files that changed after it started; it does not hold the turn, and a run on the current files decides:\n${tail(failures.join('\n'), 8)}`);
    }
  }
  return carried;
}

/**
 * The verdict of a Stop that has no turn files to check: only what background
 * checks of earlier Stops found. A red one holds once; its job is gone after
 * this Stop, so the next one does not hold again.
 * @param {Delivered} carried @param {StopReport} report @param {unknown} sessionId
 * @returns {{ exitCode: number, stderr: string, stdout?: string }}
 */
function carriedVerdict(carried, report, sessionId) {
  report.scripts.push(...carried.ran);
  report.failures = carried.failures.slice(0, 20).map((f) => clip(f));
  report.incomplete = carried.incomplete.map((f) => clip(f));
  const incompleteNote = carried.incomplete.length ? 'smugan stop: incomplete checks:\n' + carried.incomplete.join('\n') + '\n' : '';
  if (carried.failures.length === 0) {
    if (!incompleteNote) return OK;
    report.outcome = 'incomplete';
    return { exitCode: 0, stderr: incompleteNote, stdout: userNote(incompleteNote) };
  }
  const debt = readDebt(stopDebtPath(sessionId));
  const lead = `smugan stop: a check that went on in the background after an earlier end of turn finished red (${carried.failures.length} issue${carried.failures.length === 1 ? '' : 's'}):\n\n` + carried.failures.map((f) => '  ' + f).join('\n') + '\n\n' + incompleteNote;
  if (carried.failures.map(failureUnit).every((u) => debt.has(u))) {
    report.outcome = 'known-failures';
    return { exitCode: 0, stderr: lead, stdout: userNote(lead) };
  }
  if (carried.roots.every((root) => loadConfig(root).mode === 'warn')) {
    report.outcome = 'warned';
    return warned(lead + 'The turn ended without a hold.\n');
  }
  report.outcome = 'blocked';
  report.attempt = 1;
  report.maxAttempts = 1;
  return { exitCode: BLOCK, stderr: defuseHarnessSniff(lead + 'Fix these before finishing, or tell the user why they stay. This result holds the turn once.\n'), stdout: STOP_BLOCK_STDOUT };
}

/** The newest edits stayed unchecked: files kept changing, or no time was left. @param {boolean} rechecked */
function stillChanging(rechecked) {
  const message = rechecked
    ? 'smugan stop: files changed during the checks twice in a row; the latest edits were not verified. Run the checks again before declaring the work done.'
    : 'smugan stop: files changed during the checks, and re-checking would not fit in the hook deadline; the latest edits were not verified. Run the checks again before declaring the work done.';
  return { exitCode: 0, stderr: message + '\n', stdout: userNote(message) };
}

/**
 * What one Stop decided and why, for `smugan why`: filled while the checks run,
 * written whatever the outcome.
 * @typedef {{ outcome: string, attempt: number, maxAttempts: number, cwd: string | null,
 *   files: { path: string, status: string, violations?: number }[],
 *   scripts: import('./hook-stop-scripts.mjs').RanStep[], skipped: { root: string, reason: string }[],
 *   failures: string[], incomplete: string[], level?: string, lowered?: string[], vanished?: string[],
 *   notes?: string[] }} StopReport
 * `notes`: lines for the user, added to the verdict whatever it is.
 */

/**
 * The turn's level, the highest of its files, and each project's own. While
 * `smugan risk` forces a level on a checkout, its files take it; the files it
 * lowered are listed, because the user must see what skipped the stricter
 * path even when the agent ran the command.
 * @param {string[]} files @param {unknown} sessionId
 */
function turnLevels(files, sessionId) {
  /** @type {Map<string, ReturnType<typeof riskOverride>>} */
  const forced = new Map();
  /** @type {Map<string, import('./risk.mjs').Level>} */
  const byRoot = new Map();
  /** @type {string[]} */
  const lowered = [];
  /** @type {import('./risk.mjs').Level} */
  let level = 'trivial';
  for (const file of files) {
    const { root } = loadConfig(dirname(file));
    if (!forced.has(root)) forced.set(root, riskOverride(root));
    const rel = norm(relative(root, file));
    let own = fileLevel(rel, file.endsWith('.rs') ? readIfSmall(file) : null);
    if (own === 'critical' && MANIFEST_RE.test(file) && requestedProfileOnly(file, readIfSmall(file))) own = 'normal';
    const override = forced.get(root);
    const effective = override ? override.level : own;
    if (override && LEVELS.indexOf(override.level) < LEVELS.indexOf(own)) lowered.push(`${rel} (${own})`);
    byRoot.set(root, higher(byRoot.get(root) ?? 'trivial', effective));
    level = higher(level, effective);
  }
  trackOverrides(sessionId, forced);
  return { level, byRoot, lowered };
}

/**
 * Adds a line for the user to a Stop result. On exit 0 it rides only the
 * systemMessage: adapters read exit-0 stderr as an unfinished turn and would
 * hold a green one.
 * @param {{ exitCode: number, stderr: string, stdout?: string }} result @param {string} text
 */
function withUserLine(result, text) {
  if (result.exitCode === BLOCK) return { ...result, stderr: result.stderr + text + '\n' };
  const previous = result.stdout ? JSON.parse(result.stdout).systemMessage : null;
  return { ...result, stdout: userNote(typeof previous === 'string' ? `${previous}\n${text}` : text) };
}

/** @param {any} input @returns {Promise<{ exitCode: number, stderr: string, stdout?: string }>} */
export async function stopHook(input) {
  /** @type {StopReport} */
  const report = { outcome: 'nothing-touched', attempt: 0, maxAttempts: MAX_STOP_BLOCKS, cwd: typeof input?.cwd === 'string' ? norm(input.cwd) : null, files: [], scripts: [], skipped: [], failures: [], incomplete: [] };
  /** @param {number} exitCode */
  const save = (exitCode) => {
    try {
      writeReport(input?.session_id, { ...report, exitCode });
    } catch { /* smugan-ignore empty-catch: the report only explains a decision already taken; it never changes it */ }
  };
  try {
    const started = Date.now();
    const deadline = stopBudget();
    const carried = backgroundResults(input?.session_id);
    let result = await checkTurn(input, report, started + deadline, carried);
    // A second pass takes about as long as the first: run it only when both
    // fit the Stop's deadline, or the host kills the hook mid-check.
    let rechecked = false;
    if (result === STALE && (Date.now() - started) * 2 < deadline) {
      Object.assign(report, { files: [], scripts: [], skipped: [], failures: [], incomplete: [], lowered: [], notes: [] });
      result = await checkTurn(input, report, started + deadline, carried);
      rechecked = true;
    }
    if (result === STALE) {
      report.outcome = 'changed-during-stop';
      result = stillChanging(rechecked);
    }
    // Only a Stop that lets the turn end shows the user a line; a held one
    // leaves the notice pending for the next.
    if (result.exitCode !== BLOCK) report.vanished = takeVanished(input?.session_id);
    for (const root of report.vanished ?? []) {
      result = withUserLine(result, `smugan: the level forced on ${root} disappeared before it expired, without \`smugan risk auto\`: its file was deleted. Check with \`smugan risk\` and force it again if it still applies.`);
    }
    if (report.lowered?.length) {
      const shown = report.lowered.slice(0, 5).join(', ') + (report.lowered.length > 5 ? ` and ${report.lowered.length - 5} more` : '');
      result = withUserLine(result, `smugan: level ${report.level} was forced with \`smugan risk\` and downgraded ${shown}; this end of turn followed the forced level. Return to automatic with \`smugan risk auto\`.`);
    }
    for (const line of report.notes ?? []) result = withUserLine(result, line);
    save(result.exitCode);
    // Delivered in this verdict; a Stop that verified nothing leaves them for the next.
    if (report.outcome !== 'changed-during-stop') for (const file of carried.done) dropJob(file);
    if (result.exitCode === BLOCK) note(input?.session_id, { hook: 'stop', outcome: 'blocked', root: report.cwd, attempt: report.attempt, failures: report.failures.length });
    return result;
  } catch (error) {
    // runHook fails open on this; the report must not keep the previous verdict.
    report.outcome = 'error';
    report.incomplete.push(clip(error instanceof Error ? error.message : String(error)));
    save(0);
    throw error;
  }
}

/**
 * What the turn was asked to do: the active acceptance contract and the
 * user's recent requests. Null when neither is readable, and then the checks
 * that compare against it stay quiet.
 * @param {string} root @param {unknown} transcriptPath @param {unknown} sessionId
 * @returns {string | null}
 */
function turnScope(root, transcriptPath, sessionId) {
  /** @type {string[]} */
  const parts = [];
  try {
    const contract = readContract(contractRoot(root));
    // A contract with every criterion done is finished work, not this turn's scope.
    if (contract && contract.criteria.some((c) => c.status !== 'done')) {
      parts.push(contract.request, ...contract.criteria.map((c) => `${c.behavior} ${c.verify}`), ...contract.decisions.map((d) => `${d.decision} ${d.reason}`));
    }
  } catch (error) {
    note(sessionId, { hook: 'stop', outcome: 'scope-contract-unreadable', detail: clip(error instanceof Error ? error.message : String(error)) });
  }
  try {
    const prompts = recentUserPrompts(transcriptPath);
    if (prompts) parts.push(prompts);
  } catch (error) {
    note(sessionId, { hook: 'stop', outcome: 'scope-transcript-unreadable', detail: clip(error instanceof Error ? error.message : String(error)) });
  }
  return parts.length ? parts.join('\n') : null;
}

/**
 * What the files a Stop checks look like: each path with its size and the
 * time it was written. The next Stop compares it with what it finds, to know
 * whether anything was written since.
 * @param {string[]} files
 */
function filesPrint(files) {
  const lines = files.map((file) => {
    try {
      const stats = statSync(file);
      return `${rootKey(file)}\0${stats.size}\0${stats.mtimeMs}`;
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      return `${rootKey(file)}\0gone`; // deleted between the listing and here
    }
  });
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex').slice(0, 32);
}

/**
 * @param {any} input @param {StopReport} report @param {number} endsAt when the Stop's deadline runs out
 * @param {Carried} carried what background checks of earlier Stops found
 * @returns {Promise<{ exitCode: number, stderr: string, stdout?: string }>}
 */
async function checkTurn(input, report, endsAt, carried) {
  const marker = turnMarkerPath(input?.session_id);
  // A turn that edited nothing runs nothing; it only hands over what earlier
  // background checks found.
  if (!marker || !existsSync(marker)) return carriedVerdict(merged(carried.entries), report, input?.session_id);
  const state = readTurn(marker);
  report.attempt = state.blocks;
  for (const f of new Set(state.files)) if (!existsSync(f)) report.files.push({ path: norm(f), status: 'missing' });
  const shell = shellChanges(state);
  const edited = new Set(state.files.map(rootKey));
  /** The turn's files that exist, each once: Windows may spell one path in two cases. @param {string[]} fromShell */
  const listed = (fromShell) => {
    const seen = new Set();
    return [...state.files, ...fromShell].filter((f) => {
      const key = rootKey(f);
      if (seen.has(key)) return false;
      seen.add(key);
      return existsSync(f) && !isAssistantState(f);
    });
  };
  const files = listed(shell.files);
  const created = [...state.created, ...shell.created];
  /** Each version a file had in the turn's commits, read and checked once. @type {Map<string, { text: string | null, counts: Map<string, number> }>} */
  const versions = new Map();
  const historyDeadline = Date.now() + SHELL_HISTORY_BUDGET_MS;
  let historyLate = 0;
  if (files.length === 0) {
    if (!retireTurn(marker, state.revision)) return STALE;
    // Nothing to check is not the same as nothing checked: say what was not read.
    const all = merged(carried.entries);
    return carriedVerdict({ ...all, incomplete: [...shell.notes, ...all.incomplete] }, report, input?.session_id);
  }
  const levels = turnLevels(files, input?.session_id);
  const cap = levels.level === 'critical' ? MAX_STOP_BLOCKS : ROUTINE_STOP_BLOCKS;
  report.maxAttempts = cap;
  report.level = levels.level;
  report.lowered = levels.lowered;
  // A hold counts against the turn it held. A Stop the host does not call a
  // continuation ends another turn: the held one never reached its second
  // Stop, because it was interrupted or because the host cannot hold a turn
  // and delivers the verdict later. When that turn wrote something, releasing
  // it here would end it with nothing checked, so its budget starts over;
  // what the spent hold listed is debt by now, and only a failure it did not
  // list holds again. With nothing written since the hold there is nothing
  // new to check and the turn is released: a red suite whose output differs
  // on every run would otherwise hold every later turn.
  const print = filesPrint(files);
  const renewed = state.blocks >= cap && input?.stop_hook_active === false && state.held !== print;
  if (renewed) report.attempt = state.blocks = 0;
  if (state.blocks >= cap) {
    report.outcome = 'released-after-cap';
    retireTurn(marker, state.revision);
    // The cap counts this turn's own checks; a background result is new.
    const all = merged(carried.entries);
    if (all.failures.length > 0) return carriedVerdict(all, report, input?.session_id);
    report.scripts.push(...all.ran);
    report.notes = all.incomplete.map((line) => `smugan: ${line}`);
    // No re-check ran here, so don't assert the state as fact — the model may
    // have fixed things after the last blocked attempt (seen in production).
    // stderr stays for the adapters (antigravity/opencode DO deliver exit-0
    // stderr and hold their caps on it); stdout systemMessage is the channel
    // Claude Code shows the user. Claude Code drops exit-0 stderr, so keeping
    // both costs nothing there.
    const spent = `${cap} blocked attempt${cap === 1 ? '' : 's'} spent`;
    // A hold that only listed residue, drift or clones had every check green.
    if (state.listedOnly) {
      return {
        exitCode: 0,
        stderr: `smugan stop: ${spent} — the last hold only listed items for you to review, with every check green; letting the turn end. Tell the user what you kept and why.
`,
        stdout: userNote('smugan: the last hold only listed items for the agent to review (residue, contract drift, clones or removed tests), with every check green; the turn ends without re-running them.'),
      };
    }
    return {
      exitCode: 0,
      stderr: `smugan stop: ${spent} — letting the turn end without re-running the checks. The LAST check was still red; if you fixed it since, show the passing run, otherwise tell the user exactly what remains broken.\n`,
      stdout: userNote(`smugan: ${cap === 1 ? '1 hold used' : `${cap} holds used`} — the turn ends without the hook re-running the checks. Its last check was red; trust "done" only with a green run the agent showed.`),
    };
  }

  // Same files, same config: a re-run would read what the last hold read, so
  // its result stands. Only a write, or a config change, runs the checks again.
  const inputs = inputsPrint(files);
  if (state.red && state.red.inputs === inputs) {
    /** @type {Map<string, import('./config.mjs').SmuganConfig>} */
    const roots = new Map(files.map((f) => {
      const config = loadConfig(dirname(f));
      return [config.root, config];
    }));
    const all = merged(carried.entries);
    report.scripts.push({ label: `result of ${clockAt(state.red.at)} reused: the turn's files and config read the same`, status: 'reused' }, ...all.ran);
    const failures = [...state.red.failures, ...all.failures];
    return verdict({
      input, report, marker, state, cap, renewed, listed, roots, failures, incomplete: [...state.red.incomplete, ...all.incomplete], once: new Set(), shownNow: [], pending: [],
      red: { inputs, at: state.red.at },
      counts: { gate: failures.filter((f) => /^\S+:\d+ {2}\[/.test(f)).length, residue: 0, removed: 0, listedBeforeTests: 0, ported: 0 },
    });
  }

  /** @type {string[]} */
  const failures = [];
  /** @type {Map<string, import('./config.mjs').SmuganConfig>} */
  const roots = new Map();
  /** Roots where the turn touched something a script can react to. @type {Set<string>} */
  const codeRoots = new Set();
  /** @type {{ abs: string, rel: string, content: string }[]} */
  const touchedTests = [];
  /** TypeScript files per root, for the per-file typecheck. @type {Map<string, { abs: string, rel: string }[]>} */
  const touchedTs = new Map();
  let productionTouched = false;
  // Once-per-turn findings (contract drift, residue): each is listed in one
  // hold and never again, since the agent may keep it for a reason the gate
  // cannot see.
  /** @type {string[]} */
  const shownNow = [];
  /** The lines of those findings, which a reused result leaves out. @type {Set<string>} */
  const once = new Set();
  /** @param {string} key @param {string} line */
  const listOnce = (key, line) => {
    shownNow.push(key);
    failures.push(line);
    once.add(line);
  };
  /** Code files per root whose new functions the clone check compares. @type {Map<string, { abs: string, rel: string, content: string, existed: string[] }[]>} */
  const codeByRoot = new Map();
  /** Production code files per root, for the mutation check. @type {Map<string, { abs: string, rel: string, content: string }[]>} */
  const productionByRoot = new Map();
  /** @type {string[]} */
  const notes = [];
  report.notes = notes;

  for (const abs of files) {
    const config = loadConfig(dirname(abs));
    if (!roots.has(config.root)) roots.set(config.root, config);
    if (!PROSE_ONLY_RE.test(abs)) codeRoots.add(config.root);
    const rel = norm(relative(config.root, abs));
    const ignored = rel.startsWith('..') || isIgnored(rel, config);
    if (!ignored && config.hook.typecheck && isTypeScriptSource(abs)) {
      touchedTs.set(config.root, [...(touchedTs.get(config.root) ?? []), { abs, rel }]);
    }
    if (config.hook.stop === false || config.hook.stop.smugan === false) {
      report.files.push({ path: norm(abs), status: config.hook.stop === false ? 'stop-off' : 'recheck-off' });
      continue;
    }
    if (ignored) {
      report.files.push({ path: norm(abs), status: 'ignored' });
      continue;
    }
    if (!PROSE_ONLY_RE.test(rel) && !TEST_PATH_RE.test(rel)) productionTouched = true;
    const content = readIfSmall(abs);
    if (content === null) {
      report.files.push({ path: norm(abs), status: 'too-large' });
      continue;
    }
    if (isTestPath(rel) && checkEnabled(config, 'assertion-weakening')) touchedTests.push({ abs, rel, content });
    // Diff-aware: block only what this turn introduced, using the baseline pre
    // captured at first touch. No in-turn baseline (pre failed open, or the
    // file arrived another way) → the committed (git HEAD) version becomes the
    // baseline, the same treatment eslint/tsc already get: legacy debt in a
    // merely-touched file never blocks, and a file reverted to HEAD zeroes out.
    // Untracked / no git keeps the full check — new code meets the full bar.
    // A file a shell command changed while it still matched the snapshot's
    // commit takes that version as its baseline, whatever a later edit
    // recorded; one that commit did not have is new this turn.
    const violations = analyzeContent(rel, content, config);
    const revision = shell.atCommit.get(rootKey(abs));
    /** @type {import('./engine.mjs').Violation[] | null} */
    let fromShell = null;
    if (revision && Date.now() > historyDeadline) {
      historyLate++;
    } else if (revision) {
      try {
        const { fresh: brought, before } = turnFindings(revision, rel, config, violations, versions);
        // Absent before the turn's first commit to it, or from HEAD: new this turn.
        if (before === null) created.push(abs);
        fromShell = brought;
      } catch (error) {
        shell.notes.push(`${rel}: its versions in the turn's commits were not read (${reason(error)}); compared with HEAD instead.`);
      }
    }
    const baseline = revision ? undefined : baselineOf(state, abs);
    const fresh = fromShell
      ?? (baseline
        ? freshAgainst(new Map(baseline), violations)
        : await freshVsHead(abs, findingsKind(config, rel), violations, (headContent) => analyzeContent(rel, headContent, config)));
    report.files.push({ path: norm(abs), status: 'checked', violations: fresh.length });
    if (CODE_FILE_RE.test(rel) && !isTestPath(rel)) productionByRoot.set(config.root, [...(productionByRoot.get(config.root) ?? []), { abs, rel, content }]);
    // Named, so the agent can tell a change of its own commands from someone else's.
    const origin = edited.has(rootKey(abs)) ? '' : '  (changed outside Write/Edit during this turn)';
    for (const v of fresh.slice(0, 20)) {
      failures.push(`${rel}:${v.line}  [${v.rule}]  ${v.message}${origin}`);
    }
    // Only functions the file had when this turn first touched it, and only
    // shapes that were not there then.
    if (abs in state.functions && abs in state.drift && checkEnabled(config, 'contract-drift')) {
      const { suppressed } = parseSuppressions(content.replace(/\r\n/g, '\n').split('\n'));
      for (const d of introducedDrift(rel, content, state.functions[abs], state.drift[abs]).slice(0, 10)) {
        const key = `drift:${norm(abs)}|${d.key}`;
        if (state.shown.includes(key) || suppressed('contract-drift', d.line)) continue;
        listOnce(key, `${rel}:${d.line}  [contract-drift]  ${d.message}`);
      }
    }
    // Which of its functions are this turn's: all of a new file's, and the
    // names a file did not have at its first touch. No snapshot, no judgment.
    const existed = abs in state.functions ? state.functions[abs] : created.includes(abs) ? [] : null;
    if (existed && CODE_FILE_RE.test(rel) && checkEnabled(config, 'clone')) {
      codeByRoot.set(config.root, [...(codeByRoot.get(config.root) ?? []), { abs, rel, content, existed }]);
    }
  }
  for (const [root, touchedCode] of codeByRoot) {
    const config = /** @type {import('./config.mjs').SmuganConfig} */ (roots.get(root));
    const minTokens = Number(checkOptions(config, 'clone').minTokens) || MIN_TOKENS;
    const { clones, complete } = newClones(root, touchedCode, minTokens);
    if (!complete) report.skipped.push({ root: norm(root), reason: 'clone-index-partial' });
    for (const c of clones) {
      const file = /** @type {{ abs: string, content: string }} */ (touchedCode.find((t) => t.rel === c.rel));
      const key = `clone:${norm(file.abs)}|${c.name}|${c.other.rel}|${c.other.name}`;
      const { suppressed } = parseSuppressions(file.content.replace(/\r\n/g, '\n').split('\n'));
      if (state.shown.includes(key) || suppressed('clone', c.line)) continue;
      listOnce(key, `${c.rel}:${c.line}  [clone]  \`${c.name}\` repeats \`${c.other.name}\` up to names and literals — reuse \`${c.other.name}\` at ${c.other.rel}:${c.other.line}, or extract what differs into a parameter`);
    }
  }
  // Editing only tests is a task of its own; a test that loses assertions in
  // the same turn that changed production code is the shape of a test bent to
  // agree with the code. Turn-start profile first; HEAD when pre never saw it.
  const listedBeforeTests = shownNow.length;
  if (productionTouched) {
    // Each touched test with how it stood when the turn started. Same rule as
    // the findings: a test the shell changed while it matched HEAD starts from
    // before the turn's first commit to it, or from HEAD.
    const tests = touchedTests.map(({ abs, rel, content }) => {
      const revision = shell.atCommit.get(rootKey(abs));
      const known = abs in state.assertions && !revision;
      /** @type {string | null} */
      let previous = null;
      if (revision) {
        try {
          const start = revision.commits.length ? revision.commits[0].from : 'HEAD';
          previous = start ? contentAt(revision.root, start, revision.rel) : null;
        } catch (error) {
          shell.notes.push(`${rel}: its tests at the turn's first shell command were not read (${reason(error)}).`);
        }
      } else if (!known) {
        previous = gitHead(abs)?.content ?? null;
      }
      const before = known ? state.assertions[abs] : previous !== null ? assertionProfile(previous) : null;
      const was = known ? state.tests[abs] : previous !== null ? testCounts(previous) : undefined;
      // The tests this file gained in the turn, by title: where a test gone
      // from another file may have moved to. A title it always had, as many
      // times as it has it now, is no move.
      /** @type {Map<string, number>} */
      const had = new Map(Array.isArray(was?.titles) ? was.titles.map(([title, count]) => [title, count]) : (before ?? []).map(([title]) => [title, 1]));
      const inventory = testInventory(content);
      const gained = [...inventory.titles].map(([title, { count }]) => /** @type {[string, number]} */ ([title, count - (had.get(title) ?? 0)])).filter(([, more]) => more > 0);
      // A table or a test with a computed title has no title to match: those move by count.
      return { abs, rel, content, before, was, gained, unnamedGained: Math.max(0, inventory.unnamed - (was?.unnamed ?? 0)) };
    });
    // One test moved in takes one test gone, whichever file lost it, so a
    // second copy deleted for good is still listed. No file loses and gains
    // the same title, or tests with none: its own gains never offset its losses.
    const landed = { titles: /** @type {Map<string, number>} */ (new Map()), unnamed: 0 };
    for (const test of tests) {
      for (const [title, more] of test.gained) landed.titles.set(title, (landed.titles.get(title) ?? 0) + more);
      landed.unnamed += test.unnamedGained;
    }
    // Listed once, like drift and clones: the request may have retired the
    // behavior, and a test that is gone has no line left to carry a reason.
    const listRemoved = (/** @type {string} */ abs, /** @type {string} */ rel, /** @type {{ lost: number, titles: string[], untitled?: number }} */ gone, /** @type {boolean} */ fileDeleted) => {
      const key = `removed:${norm(abs)}|${gone.titles.join('|')}${gone.untitled ? `|+${gone.untitled}` : ''}`;
      if (gone.lost === 0 || state.shown.includes(key)) return;
      const named = gone.titles.slice(0, 5).map((title) => `"${title}"`).join(', ') + (gone.titles.length > 5 ? ` and ${gone.titles.length - 5} more` : '');
      // A table and a test with a computed title have no name to quote.
      const names = [named, gone.untitled ? `${gone.untitled} with no title of its own (a table or a computed title)` : ''].filter(Boolean).join(', and ');
      const tests = `${gone.lost} test${gone.lost === 1 ? '' : 's'}`;
      listOnce(key, `${rel}  [assertion-weakening]  ` + (fileDeleted
        ? `test file deleted this turn while production code changed, with ${tests} that asserted behavior: ${names}`
        : `${tests} removed this turn while production code changed; no longer in the file: ${names}`)
        + ' — a removed test stops guarding what it pinned. Restore it, or tell the user why it had to go');
    };
    for (const { abs, rel, content, before, was } of tests) {
      if (!before) continue;
      const { suppressed } = parseSuppressions(content.replace(/\r\n/g, '\n').split('\n'));
      for (const v of weakenedTests(before, content).filter((w) => !suppressed('assertion-weakening', w.line)).slice(0, 20)) {
        failures.push(`${rel}:${v.line}  [assertion-weakening]  ${v.message}`);
      }
      if (was && !suppressed('assertion-weakening', 1)) listRemoved(abs, rel, removedTests(before, was, content, landed), false);
    }
    for (const { abs, before, was } of deletedTestFiles(state, shell)) {
      const config = loadConfig(dirname(abs));
      const rel = norm(relative(config.root, abs));
      const stop = config.hook.stop;
      if (stop === false || stop.smugan === false || rel.startsWith('..') || isIgnored(rel, config) || !isTestPath(rel) || !checkEnabled(config, 'assertion-weakening')) continue;
      listRemoved(abs, rel, removedTests(before, was, null, landed), true);
    }
  }
  const removedTestCount = shownNow.length - listedBeforeTests;
  // No line can carry a smugan-ignore for a test that is gone.
  const gateFailureCount = failures.length - removedTestCount;
  const residueStart = shownNow.length;
  for (const [root, config] of roots) {
    if (config.hook.stop === false || config.hook.stop.smugan === false || !checkEnabled(config, 'exploration-residue')) continue;
    const createdHere = created.filter((f) => files.includes(f));
    const scope = turnScope(root, input?.transcript_path, input?.session_id);
    for (const r of explorationResidue({ root, created: createdHere, touched: files, startedAt: state.startedAt, scope, isTest: isTestPath })) {
      const key = `residue:${norm(join(root, r.file))}`;
      // The project's own ignore list counts; the gate's defaults skip lockfiles, which this check reads.
      if (state.shown.includes(key) || config.ignore.some((g) => globToRegExp(g).test(r.file))) continue;
      listOnce(key, `${r.file}  [exploration-residue]  ${r.message}`);
    }
  }
  const residueCount = shownNow.length - residueStart;
  // Screens that call a backend handler answering "not implemented": cheap,
  // and only when the turn changed a file on either side of the call.
  const portedStart = shownNow.length;
  for (const [root, config] of roots) {
    if (config.hook.stop === false || config.hook.stop.smugan === false || !checkEnabled(config, 'not-ported')) continue;
    const mine = files.filter((f) => {
      const rel = norm(relative(root, f));
      return !rel.startsWith('..') && !isIgnored(rel, config);
    });
    for (const finding of await notPorted(root, mine)) {
      const key = `not-ported:${finding.key}`;
      if (state.shown.includes(key)) continue;
      listOnce(key, finding.line);
    }
  }
  const portedCount = shownNow.length - portedStart;
  /** @type {string[]} */
  const incomplete = [...shell.notes];
  if (historyLate > 0) incomplete.push(`${historyLate} files the turn changed outside Write/Edit were compared with HEAD only: reading their versions in the turn's commits ran past ${SHELL_HISTORY_BUDGET_MS / 1000} s.`);

  // Per-file checks above still ran on every touched file, whatever its
  // extension. The project's SCRIPTS only run when the turn touched something
  // that can actually change their outcome — see PROSE_ONLY_RE — and only in
  // roots that have a script to run. A root past the cap is reported as
  // unverified, never passed in silence.
  const plans = [];
  const skip = (/** @type {string} */ root, /** @type {string} */ reason) => report.skipped.push({ root: norm(root), reason });
  for (const [root, config] of roots) {
    const stopCfg = config.hook.stop;
    if (stopCfg === false) { skip(root, 'stop-off'); continue; }
    if (!codeRoots.has(root)) { skip(root, 'prose-only'); continue; }
    // A stray package.json in the home directory does not make $HOME a project.
    if (norm(root).toLowerCase() === norm(homedir()).toLowerCase()) { skip(root, 'home'); continue; }
    const plan = scriptPlan(root, stopCfg, files, config.checks['ui-smoke']);
    // Styles, assets and translations cannot change what a test sees: a
    // trivial project keeps the gate and the typecheck, not the suite. The
    // UI smoke stays: a style change is what can cover a control.
    if (plan.tests && levels.byRoot.get(root) === 'trivial') {
      plan.tests = false;
      report.scripts.push({ label: `tests (${norm(root)}: trivial level)`, status: 'skipped' });
    }
    // The project's own typecheck covers every file; without one, tsc checks
    // the files this turn touched, as the post hook did on each edit before.
    const tsGroups = plan.typecheck ? [] : await tscGroups(touchedTs.get(root) ?? []);
    if (plan.typecheck || plan.tests || tsGroups.length > 0 || plan.cargo.length > 0 || plan.smoke.length > 0) plans.push({ root, stopCfg, tsGroups, ...plan });
    else skip(root, 'no-scripts');
  }
  const ran = report.scripts;
  // The margin is for what comes after the checks; a short budget keeps a share of it.
  /** @type {import('./hook-stop-scripts.mjs').StopBudget} */
  const budget = { sessionId: input?.session_id, waitUntil: endsAt - Math.min(STOP_MARGIN_MS, stopBudget() / 4), files, inputs, after: null, pending: [], completed: [], total: stopBudget() };
  let mutationsLeft = MAX_MUTATIONS;
  /**
   * The fingerprints a file had when the turn started: from its first edit,
   * none for a file the turn created, HEAD for one only a shell command
   * changed; null when nothing tells which lines are the turn's.
   * @param {string} abs @returns {string[] | null}
   */
  const turnStartLines = (abs) => {
    if (abs in state.lines) return state.lines[abs];
    if (created.includes(abs)) return [];
    const head = gitHead(abs);
    return head ? lineFingerprints(head.content) : null;
  };
  for (const { root } of plans.slice(MAX_SCRIPT_ROOTS)) {
    skip(root, 'cap');
    incomplete.push(`${norm(root)}: project scripts not run; the turn touched more than ${MAX_SCRIPT_ROOTS} projects with scripts.`);
  }
  for (const { root, stopCfg, scripts, typecheck: declared, tests: wanted, tsGroups, cargo, smoke: smokePlan } of plans.slice(0, MAX_SCRIPT_ROOTS)) {
    let typecheck = declared;
    let tests = wanted;
    let smoke = smokePlan;
    // A bun lockfile on a machine without bun: the scripts cannot run, which
    // is an unverified check, never a failing one.
    const bunMissing = (typecheck || tests || smoke.some((s) => s.script)) && packageManager(root) === 'bun' ? await runnable('bun', root) : null;
    if (bunMissing) {
      incomplete.push(`${norm(root)}: the project uses bun and bun did not run (${bunMissing}); its project scripts were not run.`);
      ran.push({ label: 'scripts (bun)', status: 'unverified' });
      typecheck = undefined;
      tests = false;
      smoke = smoke.filter((s) => !s.script);
    }
    for (const { label } of smoke.slice(MAX_SMOKES)) incomplete.push(`${label}: not run; the turn changed screens in more than ${MAX_SMOKES} packages with a UI smoke.`);
    if (typecheck) {
      const label = `typecheck (${typecheck})`;
      const result = await inBudget(budget, { root, key: label, label, fn: 'runShell', args: [`${packageManager(root)} run ${typecheck}`, root, stopCfg.timeoutMs], timeoutMs: stopCfg.timeoutMs }, incomplete, ran);
      if (result) recordScriptResult(label, result, stopCfg.timeoutMs, failures, incomplete, ran, {}, root);
    }
    // A tsconfig the turn created or edited, the extended base included, makes a global diagnostic the turn's.
    if (tsGroups.length > 0) await typecheckTouched(root, tsGroups, stopCfg.timeoutMs, budget, failures, incomplete, ran, files.some((f) => /(?:^|[\\/])tsconfig[^\\/]*\.json$/i.test(f)));
    if (tests) {
      const began = Date.now();
      const before = ran.length;
      await runTests(root, scripts, files, stopCfg.timeoutMs, budget, failures, incomplete, ran);
      // Mutating code whose tests are already red tells nothing new.
      const green = ran.slice(before).some((s) => s.label === 'tests (vitest related)' && s.status === 'passed');
      if (green && stopCfg.mutation !== false && mutationsLeft > 0) {
        const outcome = await mutateTouched(root, (productionByRoot.get(root) ?? []).map((f) => ({ ...f, before: turnStartLines(f.abs) })), {
          sessionId: input?.session_id, endsAt, testsMs: Date.now() - began, timeoutMs: stopCfg.timeoutMs, limit: mutationsLeft,
        });
        failures.push(...outcome.failures);
        incomplete.push(...outcome.incomplete);
        notes.push(...outcome.notes);
        ran.push(...outcome.ran);
        mutationsLeft -= outcome.used;
      }
    }
    for (const { label, command, cwd } of smoke.slice(0, MAX_SMOKES)) {
      const result = await inBudget(budget, { root, key: label, label, fn: 'runShell', args: [command, cwd, stopCfg.timeoutMs], timeoutMs: stopCfg.timeoutMs }, incomplete, ran);
      if (result) recordScriptResult(label, result, stopCfg.timeoutMs, failures, incomplete, ran, {}, cwd);
    }
    if (cargo.length > 0) await cargoCheck(root, cargo, stopCfg.timeoutMs, budget, failures, incomplete, ran);
    // A wait for the build folder's lock is the cost of a second cargo on the same target.
    if (ran.some((s) => s.lockWait)) {
      try {
        if ((await takeHints(root, ['analyzer-target'])).length) notes.push(ANALYZER_TARGET_ADVICE);
      } catch (error) {
        note(input?.session_id, { hook: 'stop', outcome: 'build-hint-failed', root: norm(root), detail: reason(error) });
      }
    }
  }

  // A check this Stop ran again on what an earlier background run read answers for it.
  const superseded = (/** @type {CarriedEntry} */ e) => budget.completed.some((c) => c.root === e.root && c.key === e.key && covers(c.fn, files, e.files));
  const delivered = merged(carried.entries.filter((e) => !superseded(e)));
  failures.push(...delivered.failures);
  incomplete.push(...delivered.incomplete);
  ran.push(...delivered.ran, ...carried.entries.filter(superseded).flatMap((e) => e.ran.map((r) => ({ label: r.label, status: 'stale' }))));
  return verdict({
    input, report, marker, state, cap, renewed, listed, roots, failures, incomplete, once, shownNow, pending: budget.pending,
    red: { inputs, at: Date.now() },
    counts: { gate: gateFailureCount, residue: residueCount, removed: removedTestCount, listedBeforeTests, ported: portedCount },
  });
}

/**
 * @typedef {{ input: any, report: StopReport, marker: string, state: import('./turn-state.mjs').TurnState, cap: number, renewed: boolean,
 *   listed: (fromShell: string[]) => string[], roots: Map<string, import('./config.mjs').SmuganConfig>, failures: string[], incomplete: string[],
 *   once: Set<string>, shownNow: string[], pending: string[], red: { inputs: string, at: number },
 *   counts: { gate: number, residue: number, removed: number, listedBeforeTests: number, ported: number } }} Verdict
 * `once`: the lines of findings listed once, which a reused result leaves out.
 * `pending`: the job files of checks this Stop left in the background.
 */

/**
 * What the turn's checks add up to: pass, release, or hold.
 * @param {Verdict} v @returns {{ exitCode: number, stderr: string, stdout?: string }}
 */
function verdict({ input, report, marker, state, cap, renewed, listed, roots, failures, incomplete, once, shownNow, pending, red, counts }) {
  // Checks earlier Stops left running that this one did not wait for.
  for (const { file, job } of listJobs(input?.session_id)) {
    if (job.result || job.crashed || pending.includes(file)) continue;
    incomplete.push(`${job.label}: still running in the background since ${clockAt(job.startedAt)}; its result comes with a later end of turn.`);
    report.scripts.push({ label: `${job.label} (background run from ${clockAt(job.startedAt)})`, status: 'background' });
  }
  const { gate: gateFailureCount, residue: residueCount, removed: removedTestCount, listedBeforeTests, ported: portedCount } = counts;
  const debtFile = stopDebtPath(input?.session_id);
  const incompleteNote = incomplete.length > 0
    ? 'smugan stop: incomplete checks:\n' + incomplete.join('\n') + '\nRun the checks again before declaring the work done.\n'
    : '';
  report.failures = failures.slice(0, 20).map((f) => clip(f));
  report.incomplete = incomplete.map((f) => clip(f));
  if (failures.length === 0) {
    if (!retireTurn(marker, state.revision)) {
      return STALE;
    }
    if (incompleteNote) {
      report.outcome = 'incomplete';
      return { exitCode: 0, stderr: incompleteNote, stdout: userNote(incompleteNote) };
    }
    report.outcome = 'passed';
    if (debtFile) tryUnlink(debtFile); // green clears the debt — a future regression blocks again
    return OK;
  }
  const units = failures.map(failureUnit).filter(Boolean);
  const debt = readDebt(debtFile);
  // Debt binds per FAILURE, not per whole list: a bail-early runner (pnpm -r
  // stops at the first red package) reshuffles the list every round, so the
  // old all-or-nothing comparison never matched in production. A single NEW
  // failure among known debt still blocks with a fresh budget.
  if (units.length > 0 && units.every((u) => debt.has(u))) {
    if (!retireTurn(marker, state.revision)) {
      return STALE;
    }
    report.outcome = 'known-failures';
    return {
      exitCode: 0,
      stderr: `smugan stop: Definition of Done still red only with failures that already used up an earlier turn's holds — not re-blocking.\n` + incompleteNote,
      stdout: userNote(`smugan: Definition of Done still red only with failures that already used up an earlier turn's holds — not re-blocking.\n` + incompleteNote),
    };
  }
  // A turn holds when any project it touched blocks: one warn-mode checkout
  // must not switch the Definition of Done off for the others.
  if ([...roots.values()].every((c) => c.mode === 'warn')) {
    if (!retireTurn(marker, state.revision)) return STALE;
    report.outcome = 'warned';
    note(input?.session_id, { hook: 'stop', outcome: 'warned', root: report.cwd, failures: failures.length });
    return warned(
      `smugan stop (warn mode, nothing blocked): the Definition of Done fails (${failures.length} issue${failures.length === 1 ? '' : 's'}):\n\n` +
      failures.map((f) => '  ' + f).join('\n') + '\n\n' + incompleteNote +
      'The turn ended without a hold.\n',
    );
  }
  // Taken again, after the checks and over what the next Stop will list: one
  // that rewrites a file of the turn (a test script with a codegen or copy
  // step) or leaves a file behind (a report git sees as untracked) wrote
  // nothing the next turn has to answer for. A write that lands while the
  // checks run is taken for theirs.
  const checked = filesPrint(listed(shellChanges(state).files));
  state.blocks = updateTurn(marker, (current) => {
    current.blocks = (renewed ? 0 : current.blocks) + 1;
    current.held = checked;
    current.shown.push(...shownNow);
    current.listedOnly = shownNow.length === failures.length;
    // What a re-run on the same inputs would find again: not the lines listed
    // once, and not the checks still running, whose results come on their own.
    const again = failures.filter((f) => !once.has(f));
    current.red = again.length ? { ...red, failures: again, incomplete: incomplete.filter((line) => !line.includes(PENDING_MARK) && !line.includes('still running in the background')) } : null;
  }).blocks;
  report.outcome = 'blocked';
  report.attempt = state.blocks;
  if (debtFile && state.blocks >= cap) {
    try {
      writeFileSync(debtFile, JSON.stringify({ prints: [...new Set([...debt, ...units])] }));
    } catch { /* smugan-ignore empty-catch: debt memory is best-effort; worst case the old re-block behavior returns */ }
  }
  // A connection-refused test failure is usually missing infrastructure, not
  // broken code — still a real DoD gap, but the fix lives elsewhere: say so.
  const infraNote = failures.some((f) => f.includes('ECONNREFUSED'))
    ? 'note: a connection-refused failure usually means a required local service is down — start it, or guard the suite with a runner-native conditional (e.g. vitest describe.skipIf(!serviceUp)) for when the service is absent. Do not reach for a bare .skip — that weakens the test permanently.\n'
    : '';
  // The smugan-ignore valve only exists for [rule] gate lines; suggesting it
  // for script failures (tests/typecheck) sent models writing directives the
  // hook can't honor — dead comments got committed (production app, jul/2026).
  const hint = (gateFailureCount > 0
    ? 'False positive in a [rule] line? // smugan-ignore <rule>: <reason (6+ chars)>. '
    : residueCount + removedTestCount + portedCount === failures.length ? ''
      : 'Pre-existing or environmental failure? Once this exact failure set has spent the block budget it stops re-blocking on its own. ')
    + (listedBeforeTests > 0 ? 'The [contract-drift] and [clone] lines are listed once: for drift, if the request asked for the new behavior, tell the user the contract changed, otherwise keep the old one; for a clone, reuse the existing function. ' : '')
    + (removedTestCount > 0 ? 'The removed-test lines are listed once and nothing was restored: bring the test back, or tell the user which behavior it pinned and why it went. ' : '')
    + (residueCount > 0 ? 'The [exploration-residue] lines are listed once and nothing was deleted: remove what the task does not need, or tell the user why it stays. ' : '')
    + (portedCount > 0 ? 'The [not-ported] lines are listed once: implement the handler, keep the screen from reaching it, or tell the user which screen still fails. ' : '');
  const stderr =
    `smugan stop: this turn modified code but the Definition of Done fails (${failures.length} issue${failures.length === 1 ? '' : 's'}):\n\n` +
    failures.map((f) => '  ' + f).join('\n') +
    `\n\n` + infraNote + incompleteNote +
    (state.blocks >= cap
      ? `Fix these before finishing. This is the turn's last hold (${state.blocks}/${cap}): after the fix, run the failing check yourself and show its result — the hook will not run it again. `
      : `Fix these before finishing (attempt ${state.blocks}/${cap}). `) + hint + '\n';
  return { exitCode: BLOCK, stderr: defuseHarnessSniff(stderr), stdout: STOP_BLOCK_STDOUT };
}
