// @ts-check
// Shell tool calls: the snapshot before a command and the files it changed, for the stop event.
import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { analyzeContent, norm } from './engine.mjs';
import { isIgnored, loadConfig } from './config.mjs';
import { assertionProfile, testCounts } from './assertion-weakening.mjs';
import { isTestPath } from './checks/test-weakening.mjs';
import { readTurn, updateTurn } from './turn-state.mjs';
import { lowersRisk, riskOverride } from './risk.mjs';
import { CHECKS } from './checks/index.mjs';
import { contentAt, dirtyFiles, gitRoot, headCommit, headReflog, MAX_DIRTY_FILES, turnCommits } from './shell-writes.mjs';
import { OK, ownTurn, note, turnMarkerPath, lowerRefused, reason, readIfSmall } from './hook-io.mjs';
import { rememberOverride, sessionSafely, rootKey } from './hook-session-state.mjs';
import { countViolations, freshAgainst } from './hook-baseline.mjs';

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/**
 * PreToolUse for the shell tools: refuses commands that may lower the risk
 * level, and before the turn's first command in a repository records what
 * was already changed there.
 * @param {any} input
 */
export function bashHook(input) {
  const command = input?.tool_input?.command;
  if (!SHELL_TOOLS.has(input?.tool_name) || typeof command !== 'string') return OK;
  // The refusal is pure text, decided before any I/O: nothing the remembering
  // below can fail on may let a lowering command through.
  const why = lowersRisk(command);
  if (why) return lowerRefused(input?.session_id, why);
  const cwd = typeof input?.cwd === 'string' ? input.cwd : process.cwd();
  // Seen before every shell command, the one that deletes it included.
  rememberOverride(input?.session_id, () => riskOverride(cwd));
  if (ownTurn(input)) sessionSafely(input?.session_id, 'shell-snapshot', undefined, () => snapshotShell(input?.session_id, cwd));
  return OK;
}

/** Files shell commands changed that one end of turn checks, at most; the rest is reported unchecked. */
const SHELL_FILE_CAP = 100;
/** Time the snapshot spends on findings, well inside the 10 s the host gives a shell hook. */
const SHELL_SNAPSHOT_BUDGET_MS = 3000;

/**
 * The turn's first shell command in a repository records the commit HEAD
 * points at, what git already lists as changed, and each such code file's
 * findings as its baseline, so the end of the turn checks what a command
 * writes without blaming what the file carried before the turn. The record is
 * kept even when unusable, so the turn's next commands do not pay for it again.
 * @param {unknown} sessionId @param {string} cwd
 */
function snapshotShell(sessionId, cwd) {
  const marker = turnMarkerPath(sessionId);
  if (!marker) return;
  const inside = (/** @type {string} */ root) => rootKey(cwd + '/').startsWith(rootKey(root + '/'));
  if (Object.keys(readTurn(marker).shells).some(inside)) return;
  const root = gitRoot(cwd);
  if (!root) return;
  const stop = loadConfig(root).hook.stop;
  if (stop === false || stop.shell === false) return;
  /** @type {import('./turn-state.mjs').ShellSnapshot} */
  const snapshot = { head: '', at: Date.now(), reflog: null, files: {}, deleted: [], unrecorded: [], skipped: '' };
  /** @type {ReturnType<typeof dirtyFiles>} */
  let dirty = null;
  try {
    snapshot.head = headCommit(root);
    const moves = headReflog(root);
    snapshot.reflog = { count: moves.length, line: moves[0] ?? '' };
    dirty = dirtyFiles(root);
    if (dirty) snapshot.deleted = dirty.deleted;
    else snapshot.skipped = `more than ${MAX_DIRTY_FILES} files were already changed`;
  } catch (error) {
    snapshot.skipped = `git status did not answer (${reason(error)})`;
  }
  /** @type {Record<string, [string, number][]>} */
  const baselines = {};
  /** A test's assertions as they were, so an older weakening is not this turn's. @type {Record<string, [string, number][]>} */
  const assertions = {};
  /** @type {Record<string, import('./assertion-weakening.mjs').TestCounts>} */
  const tests = {};
  const deadline = Date.now() + SHELL_SNAPSHOT_BUDGET_MS;
  /** @type {Map<string, import('./config.mjs').SmuganConfig>} */
  const configs = new Map();
  for (const [rel, entry] of Object.entries(dirty?.files ?? {})) {
    snapshot.files[rel] = entry.print;
    const abs = join(root, rel);
    const config = configs.get(dirname(abs)) ?? loadConfig(dirname(abs));
    configs.set(dirname(abs), config);
    const own = norm(relative(config.root, abs));
    if (own.startsWith('..') || isIgnored(own, config) || !CHECKS.some((check) => check.appliesTo(own))) continue;
    // Past the budget the file is known as changed, but not what it carried.
    if (Date.now() > deadline) {
      snapshot.unrecorded.push(rel);
      continue;
    }
    const content = readIfSmall(abs);
    if (content === null) continue;
    baselines[abs] = [...countViolations(analyzeContent(own, content, config))];
    if (isTestPath(own)) {
      assertions[abs] = assertionProfile(content);
      tests[abs] = testCounts(content);
    }
  }
  if (snapshot.skipped) note(sessionId, { hook: 'bash', outcome: 'shell-snapshot-skipped', root: norm(root), detail: snapshot.skipped });
  updateTurn(marker, (state) => {
    if (norm(root) in state.shells) return;
    state.shells[norm(root)] = snapshot;
    for (const [abs, profile] of Object.entries(assertions)) {
      // A file the turn already wrote has its start recorded by that write:
      // profiled here, a test the turn itself created would count as one that
      // existed before it.
      if (abs in state.assertions || baselineOf(state, abs)) continue;
      state.assertions[abs] = profile;
      state.tests[abs] = tests[abs];
    }
    for (const [abs, counts] of Object.entries(baselines)) if (!(abs in state.baselines)) state.baselines[abs] = counts;
  });
}

/**
 * What shell commands changed since each repository's snapshot: files with
 * another fingerprint, files git did not list then, and files the turn's own
 * commits changed. A file git did not list then is judged by what the turn
 * brought to it (its own commits, then what is uncommitted over HEAD), even
 * if an edit recorded a baseline after the command.
 * @param {import('./turn-state.mjs').TurnState} state
 */
export function shellChanges(state) {
  /** @type {string[]} */
  const files = [];
  /** @type {Map<string, { root: string, rel: string, head: string, commits: { from: string, to: string }[] }>} */
  const atCommit = new Map();
  /** @type {string[]} */
  const created = [];
  /** Tracked files gone since the snapshot, each with the commit that still had it. @type {{ abs: string, root: string, rel: string, rev: string }[]} */
  const deleted = [];
  /** @type {string[]} */
  const notes = [];
  for (const [root, snapshot] of Object.entries(state.shells)) {
    if (snapshot.skipped) {
      notes.push(`${root}: what shell commands changed was not checked; at the turn's first shell command, ${snapshot.skipped}.`);
      continue;
    }
    let now;
    let head;
    try {
      now = dirtyFiles(root);
      head = headCommit(root);
    } catch (error) {
      notes.push(`${root}: the files shell commands changed were not read (${reason(error)}).`);
      continue;
    }
    if (!now) {
      notes.push(`${root}: more than ${MAX_DIRTY_FILES} changed files; what shell commands changed was not checked.`);
      continue;
    }
    const current = now.files;
    const changed = new Set(Object.keys(current).filter((rel) => current[rel].print !== snapshot.files[rel]));
    // A commit the turn makes leaves its files clean; they changed all the same.
    // What a pull, merge or checkout brings is someone else's and stays out.
    /** @type {Map<string, { from: string, to: string }[]>} */
    const committedBy = new Map();
    if (snapshot.head && snapshot.at && head && head !== snapshot.head) {
      try {
        for (const commit of turnCommits(root, snapshot)) {
          for (const rel of commit.files) {
            committedBy.set(rel, [...(committedBy.get(rel) ?? []), { from: commit.from, to: commit.to }]);
            if (existsSync(join(root, rel))) changed.add(rel);
          }
        }
      } catch (error) {
        notes.push(`${root}: the files the turn's commits changed were not read (${reason(error)}).`);
      }
    }
    // Gone by a command, or by a commit of the turn. The file as it was comes
    // from before the turn's first commit to it, or from the snapshot's HEAD.
    // A path only untracked (`git rm --cached`) is listed as deleted and is still there.
    // A path already gone at the snapshot was deleted before the turn, also
    // when the turn is the one that commits the deletion.
    const gone = new Set([...now.deleted, ...committedBy.keys()].filter((rel) => !snapshot.deleted.includes(rel) && !existsSync(join(root, rel))));
    for (const rel of gone) {
      const rev = committedBy.get(rel)?.[0].from ?? snapshot.head;
      if (rev) deleted.push({ abs: join(root, rel), root, rel, rev });
    }
    const unrecorded = new Set(snapshot.unrecorded);
    const listed = [...changed];
    let unknown = 0;
    for (const rel of listed.slice(0, SHELL_FILE_CAP)) {
      if (unrecorded.has(rel)) {
        unknown++;
        continue;
      }
      const abs = join(root, rel);
      files.push(abs);
      if (rel in snapshot.files) continue;
      atCommit.set(rootKey(abs), { root, rel, head, commits: committedBy.get(rel) ?? [] });
      if (current[rel]?.untracked) created.push(abs);
    }
    if (unknown > 0) notes.push(`${root}: ${unknown} files were already changed before the turn's first shell command and did not fit its time budget; what the turn changed in them was not checked.`);
    if (listed.length > SHELL_FILE_CAP) notes.push(`${root}: ${listed.length - SHELL_FILE_CAP} more files changed outside Write/Edit were not checked.`);
  }
  return { files, atCommit, created, deleted, notes };
}

/**
 * Test files that existed when the turn started and are gone: the ones an
 * edit or the shell snapshot profiled at their first touch, and the ones a
 * command deleted or a commit of the turn removed.
 * @param {import('./turn-state.mjs').TurnState} state @param {ReturnType<typeof shellChanges>} shell
 * @returns {{ abs: string, before: [string, number][], was: import('./assertion-weakening.mjs').TestCounts }[]}
 */
export function deletedTestFiles(state, shell) {
  /** @type {ReturnType<typeof deletedTestFiles>} */
  const found = [];
  const seen = new Set();
  // A feature removed together with its tests looks the same from here, and
  // telling the two apart by file names missed real deletions: the removal is
  // listed once either way, and the agent says which one it was.
  for (const [abs, before] of Object.entries(state.assertions)) {
    const was = state.tests[abs];
    if (!was || existsSync(abs)) continue;
    seen.add(rootKey(abs));
    found.push({ abs, before, was });
  }
  for (const gone of shell.deleted.filter((d) => isTestPath(norm(d.rel))).slice(0, SHELL_FILE_CAP)) {
    if (seen.has(rootKey(gone.abs))) continue;
    seen.add(rootKey(gone.abs));
    try {
      const text = contentAt(gone.root, gone.rev, gone.rel);
      if (text !== null) found.push({ abs: gone.abs, before: assertionProfile(text), was: testCounts(text) });
    } catch (error) {
      shell.notes.push(`${norm(gone.rel)}: deleted this turn, and its tests before the turn were not read (${reason(error)}).`);
    }
  }
  return found;
}

/**
 * The turn-start baseline of a file, also when the edit and the shell
 * snapshot spelled its path in different cases (Windows).
 * @param {import('./turn-state.mjs').TurnState} state @param {string} abs
 */
export function baselineOf(state, abs) {
  return state.baselines[abs] ?? Object.entries(state.baselines).find(([path]) => rootKey(path) === rootKey(abs))?.[1];
}

/** Time one end of turn spends reading the turn's commits; past it, files compare with HEAD. */
export const SHELL_HISTORY_BUDGET_MS = 30_000;

/**
 * The findings a file holds now that the turn brought to it: what each run of
 * its own commits added over the move before the run, plus what is uncommitted
 * over HEAD, at most what the file holds now. Commits in a row with nothing
 * else between them are one run, so committing after every step costs one
 * comparison; a pull or rebase between runs adds what someone else wrote,
 * which is in neither side, so it stays out. Each version is read and checked
 * once per end of turn.
 * @param {{ root: string, rel: string, head: string, commits: { from: string, to: string }[] }} revision
 * @param {string} rel @param {import('./config.mjs').SmuganConfig} config
 * @param {import('./engine.mjs').Violation[]} violations the file's findings now
 * @param {Map<string, { text: string | null, counts: Map<string, number> }>} versions per end of turn
 */
export function turnFindings(revision, rel, config, violations, versions) {
  const version = (/** @type {string} */ rev) => {
    const key = `${revision.root}\0${rev}\0${revision.rel}`;
    let entry = versions.get(key);
    if (!entry) {
      const text = rev ? contentAt(revision.root, rev, revision.rel) : null;
      entry = { text, counts: countViolations(text === null ? [] : analyzeContent(rel, text, config)) };
      versions.set(key, entry);
    }
    return entry;
  };
  /** @type {Map<string, number>} */
  const brought = new Map();
  const add = (/** @type {Map<string, number>} */ after, /** @type {Map<string, number>} */ before) => {
    for (const [key, n] of after) {
      const more = n - (before.get(key) ?? 0);
      if (more > 0) brought.set(key, (brought.get(key) ?? 0) + more);
    }
  };
  /** @type {{ from: string, to: string }[]} */
  const runs = [];
  for (const commit of revision.commits) {
    const last = runs[runs.length - 1];
    if (last && last.to === commit.from) last.to = commit.to;
    else runs.push({ ...commit });
  }
  for (const { from, to } of runs) add(version(to).counts, version(from).counts);
  const now = countViolations(violations);
  add(now, version(revision.head).counts);
  /** @type {Map<string, number>} */
  const legacy = new Map();
  for (const [key, n] of now) legacy.set(key, n - Math.min(n, brought.get(key) ?? 0));
  return { fresh: freshAgainst(legacy, violations), before: runs.length ? version(runs[0].from).text : version(revision.head).text };
}
