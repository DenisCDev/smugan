// @ts-check
// End of turn: up to three one-line mutations of the lines the turn changed,
// each followed by the related tests, so a test that cannot fail is named
// before the turn ends, in a note that never holds it. The original bytes go back after every run, and a
// journal in the temp folder restores them if the hook process dies mid-run.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { norm, parseSuppressions } from './engine.mjs';
import { stripCode } from './strip.mjs';
import { writeAtomicJson } from './file-state.mjs';

export const MAX_MUTATIONS = 3;
// Below this, a related run of a real project rarely finishes.
export const MIN_MUTATION_MS = 10_000;
// A journal older than any Stop deadline belongs to a hook that is gone, even
// if the operating system reused its pid.
const JOURNAL_STALE_MS = 10 * 60_000;
const JOURNAL_RE = /^smugan-mutation-([A-Za-z0-9-]{1,64})\.json$/;

/** @param {Buffer | string} data */
const sha = (data) => createHash('sha256').update(data).digest('hex');

/**
 * What a file's lines looked like, as short hashes of each distinct trimmed
 * line: enough to tell later which lines are new, without keeping the text.
 * @param {string} content @returns {string[]}
 */
export function lineFingerprints(content) {
  const seen = new Set();
  for (const line of content.split(/\r?\n/)) {
    const text = line.trim();
    if (text) seen.add(sha(text).slice(0, 12));
  }
  return [...seen];
}

/**
 * @typedef {{ line: number, kind: 'delete' | 'negate' | 'operator', text: string, mutated: string, detail: string }} Mutation
 * `text`: the line as written; `mutated`: what replaces it.
 */

const DECLARATION_RE = /^(?:export\b|import\b|const\b|let\b|var\b|function\b|async\s+function\b|class\b|type\b|interface\b|enum\b|declare\b|namespace\b|module\b|abstract\b)/;
// Vitest strips types without checking them: an interface or type member, a
// class field or a method signature runs nothing, so deleting it proves nothing.
const TYPE_ONLY_RE = /^(?:(?:private|public|protected|readonly|static|abstract|override|declare)\b|[\w$#'"[\]]+[?!]?\s*:|[\w$]+\??\s*(?:<[^>]*>)?\s*\([^)]*\)\s*:[^=]*;$)/;
// A deleted statement must change what the code returns, stores or answers:
// an assignment or update, a jump, or a call that writes state or a response.
// A bare call of anything else (a notification, a cache warm-up) may rightly
// go untested.
const EFFECT_RE = /^(?:return|throw|break|continue|yield|delete)\b|=(?![=>])|\+\+|--|\.(?:push|pop|shift|unshift|splice|sort|reverse|fill|set|add|delete|clear|assign|insert|update|upsert|remove|save|create|destroy|commit|rollback|send|json|status|end|write|redirect|header|setHeader|cookie|render)\s*\(|\b(?:set[A-Z]\w*|dispatch)\s*\(/;
// Logging, telemetry, process and env setup and server bootstrap show only
// through a side channel: a test that ignores them is not weak, and chasing
// one sends the agent after slow tests outside the task.
const SIDE_CHANNEL_RE = /\b(?:console|logger|log|tracer|telemetry|metrics|analytics|Sentry|posthog|statsd)\s*\??\.|\b(?:debug|trace)\s*\(|\b(?:process|Deno)\s*\.|\bimport\.meta\.env\b|\bdotenv\b|\.listen\s*\(|\b(?:createServer|serve)\s*\(/;
const OPERATOR_RE = /\s(===|!==|==|!=|<=|>=|&&|\|\||<|>)\s/;
/** @type {Record<string, string>} */
const OPPOSITE = { '===': '!==', '!==': '===', '==': '!=', '!=': '==', '<=': '>', '>=': '<', '<': '>=', '>': '<=', '&&': '||', '||': '&&' };

/** Brackets open and close within the line, never going below zero. @param {string} s */
function balanced(s) {
  let depth = 0;
  for (const c of s) {
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    if (depth < 0) return false;
  }
  return depth === 0 && (s.split('`').length - 1) % 2 === 0;
}

/**
 * One mutation per changed line at most, chosen so the file still parses:
 * the condition of an `if`/`while` negated, a whole statement deleted, or a
 * comparison or logical operator flipped. Lines marked
 * `smugan-ignore mutation: <reason>` are left alone.
 * @param {string} content @param {Set<number>} changed 1-based line numbers
 * @returns {Mutation[]}
 */
export function mutationCandidates(content, changed) {
  const raw = content.split(/\r?\n/);
  const stripped = stripCode(content).split(/\r?\n/);
  const { suppressed } = parseSuppressions(raw);
  /** @type {Mutation[]} */
  const found = [];
  for (const line of [...changed].sort((a, b) => a - b)) {
    const r = raw[line - 1];
    const s = stripped[line - 1];
    if (r === undefined || s === undefined || !s.trim() || SIDE_CHANNEL_RE.test(s) || suppressed('mutation', line)) continue;
    const shown = r.trim().length > 80 ? r.trim().slice(0, 77) + '...' : r.trim();
    const condition = /\b(?:if|while)\s*\(/.exec(s);
    if (condition) {
      const open = condition.index + condition[0].length - 1;
      let depth = 0;
      let close = -1;
      for (let i = open; i < s.length; i++) {
        if (s[i] === '(') depth++;
        else if (s[i] === ')' && --depth === 0) { close = i; break; }
      }
      if (close > open + 1) {
        found.push({ line, kind: 'negate', text: r, mutated: r.slice(0, open + 1) + '!(' + r.slice(open + 1, close) + ')' + r.slice(close), detail: `negating the condition of \`${shown}\`` });
        continue;
      }
    }
    const statement = s.trim();
    const previous = line > 1 ? stripped[line - 2].trim() : '';
    const operator = OPERATOR_RE.exec(s);
    // A statement on a line of its own: deleting it cannot pull the next
    // line under an `if` without braces or leave half an expression. A
    // returned comparison says more flipped than gone.
    if (statement.endsWith(';') && !(operator && statement.startsWith('return ')) && !DECLARATION_RE.test(statement) && !TYPE_ONLY_RE.test(statement) && EFFECT_RE.test(statement) && balanced(statement) && (previous === '' || /[;{}]$/.test(previous))) {
      found.push({ line, kind: 'delete', text: r, mutated: '', detail: `deleting \`${shown}\`` });
      continue;
    }
    if (operator) {
      const at = operator.index + 1;
      const flipped = OPPOSITE[operator[1]];
      found.push({ line, kind: 'operator', text: r, mutated: r.slice(0, at) + flipped + r.slice(at + operator[1].length), detail: `changing \`${operator[1]}\` to \`${flipped}\` in \`${shown}\`` });
    }
  }
  return found;
}

/**
 * Lines of `content` whose trimmed text the turn-start fingerprints lack.
 * @param {string} content @param {string[]} before
 */
export function changedLines(content, before) {
  const had = new Set(before);
  const changed = new Set();
  content.split(/\r?\n/).forEach((line, i) => {
    const text = line.trim();
    if (text && !had.has(sha(text).slice(0, 12))) changed.add(i + 1);
  });
  return changed;
}

/**
 * At most `limit` mutations over the files, a deleted statement and a negated
 * condition first, since those are the ones a weak test lets through most
 * (a missing field update, a validation that never rejects).
 * @template {{ abs: string, mutations: Mutation[] }} F
 * @param {F[]} files
 */
export function orderMutations(files) {
  const all = files.flatMap((f) => f.mutations.map((m) => ({ ...f, mutation: m })));
  const first = ['delete', 'negate', 'operator'].map((kind) => all.find((c) => c.mutation.kind === kind)).filter((c) => c !== undefined);
  return [...first, ...all.filter((c) => !first.includes(c))];
}

/** @param {unknown} sessionId */
function journalPaths(sessionId) {
  const safe = String(sessionId ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
  return safe ? { journal: join(tmpdir(), `smugan-mutation-${safe}.json`), backup: join(tmpdir(), `smugan-mutation-${safe}.bak`) } : null;
}

/** @param {string} file */
function removeQuietly(file) {
  try {
    unlinkSync(file);
  } catch { /* smugan-ignore empty-catch: the journal is already gone, which is the goal */ }
}

/**
 * Writes `original` back with its old times and checks the bytes, twice at
 * most. False when the file still differs.
 * @param {string} abs @param {Buffer} original @param {{ atimeMs: number, mtimeMs: number }} times
 */
function putBack(abs, original, times) {
  const want = sha(original);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(abs, original);
      // The old mtime keeps the Stop's own "did anything change" print stable.
      utimesSync(abs, times.atimeMs / 1000, times.mtimeMs / 1000);
      if (sha(readFileSync(abs)) === want) return true;
    } catch (error) {
      if (attempt === 1) throw error;
    }
  }
  return false;
}

/** Whether the process that wrote a journal may still be running. @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

/**
 * Restores a file an interrupted mutation run left mutated: the host killed
 * the hook at its deadline, or the machine stopped. Only when the file still
 * holds the mutated bytes; a file written since is left alone and the backup
 * kept, because writing the original back would lose that write.
 * Every session's journal is checked, not only this one's: a killed session
 * may never run again, and its file would stay mutated until a commit took it.
 * @param {unknown} sessionId @returns {string | null} lines for the user, null when nothing was pending
 */
export function recoverMutation(sessionId) {
  const own = journalPaths(sessionId);
  const lines = [];
  const mine = own ? recoverJournal(own) : null;
  if (mine) lines.push(mine);
  for (const name of readdirSync(tmpdir())) {
    const match = JOURNAL_RE.exec(name);
    if (!match || own?.journal === join(tmpdir(), name)) continue;
    const paths = /** @type {{ journal: string, backup: string }} */ (journalPaths(match[1]));
    try {
      const line = recoverJournal(paths);
      if (line) lines.push(line);
    } catch (error) {
      // Another session's journal must not cost this one its own recovery.
      lines.push(`smugan: could not check the interrupted mutation journal ${norm(paths.journal)} (${error instanceof Error ? error.message : String(error)}); compare the file it names with ${norm(paths.backup)}.`);
    }
  }
  return lines.length ? lines.join('\n') : null;
}

/**
 * One journal: restores its file when its owner is gone or stale.
 * @param {{ journal: string, backup: string }} paths @returns {string | null}
 */
function recoverJournal(paths) {
  if (!existsSync(paths.journal)) return null;
  /** @type {any} JSON this module wrote; each field is checked below */
  const entry = JSON.parse(readFileSync(paths.journal, 'utf8'));
  const file = typeof entry?.file === 'string' ? entry.file : null;
  if (!file) {
    removeQuietly(paths.journal);
    return null;
  }
  const at = Number(entry.at);
  if (Number.isInteger(entry.pid) && entry.pid !== process.pid && alive(entry.pid) && Date.now() - at < JOURNAL_STALE_MS) return null;
  const current = existsSync(file) ? sha(readFileSync(file)) : null;
  if (current === entry.mutated) {
    const restored = putBack(file, readFileSync(paths.backup), { atimeMs: Number(entry.atimeMs), mtimeMs: Number(entry.mtimeMs) });
    if (!restored) return `smugan: ${norm(file)} is still mutated by an interrupted end-of-turn mutation check and could not be restored; its original bytes are in ${norm(paths.backup)}. Copy them back before editing it.`;
    removeQuietly(paths.journal);
    removeQuietly(paths.backup);
    return `smugan: restored ${norm(file)}, which an interrupted end-of-turn mutation check had left mutated.`;
  }
  removeQuietly(paths.journal);
  if (current === entry.original) {
    removeQuietly(paths.backup);
    return null;
  }
  return `smugan: ${norm(file)} changed after an interrupted end-of-turn mutation check, so it was not restored; the version from before the check is in ${norm(paths.backup)}.`;
}

/**
 * @typedef {{ status: number, output: string, timedOut: boolean }} RunResult
 * @typedef {{ failures: string[], incomplete: string[], survived: { key: string, text: string }[], ran: { label: string, status: string }[] }} MutationOutcome
 * `survived`: mutations the tests let through, a note each, never a hold.
 */

/**
 * The same mutation of the same line text, wherever the line moves.
 * @param {string} abs @param {Mutation} mutation
 */
export function mutationKey(abs, mutation) {
  return `mutation|${norm(abs)}|${mutation.kind}|${sha(mutation.text.trim()).slice(0, 12)}`;
}

/**
 * Applies each mutation in turn, runs the file's related tests, and puts the
 * original bytes back on every exit path before the next one.
 * @param {{ abs: string, rel: string, content: string, mutations: Mutation[] }[]} files
 * @param {{ sessionId: unknown, limit: number, budget: () => number, run: (rel: string, timeoutMs: number) => Promise<RunResult>, command: (rel: string) => string }} options
 *   `budget`: ms one run may take now, 0 when there is no time left.
 * @returns {Promise<MutationOutcome & { used: number }>}
 */
export async function runMutations(files, { sessionId, limit, budget, run, command }) {
  /** @type {MutationOutcome} */
  const out = { failures: [], incomplete: [], survived: [], ran: [] };
  const paths = journalPaths(sessionId);
  if (!paths || limit <= 0) return { ...out, used: 0 };
  const queue = orderMutations(files);
  /** Files with no related test, or whose bytes moved since the checks read them. */
  const dropped = new Set();
  let used = 0;
  let notRun = 0;
  for (const [index, { abs, rel, content, mutation }] of queue.entries()) {
    if (used >= limit) break;
    if (dropped.has(abs)) continue;
    const timeoutMs = budget();
    if (timeoutMs <= 0) {
      notRun = Math.min(limit - used, queue.slice(index).filter((c) => !dropped.has(c.abs)).length);
      break;
    }
    const original = readFileSync(abs);
    if (original.toString('utf8') !== content) {
      dropped.add(abs);
      continue;
    }
    const lines = content.split(/\r?\n/);
    lines[mutation.line - 1] = mutation.mutated;
    const mutated = Buffer.from(lines.join(content.includes('\r\n') ? '\r\n' : '\n'), 'utf8');
    const stats = statSync(abs);
    const label = `mutation (${rel}:${mutation.line} ${mutation.kind})`;
    writeFileSync(paths.backup, original);
    writeAtomicJson(paths.journal, { file: abs, original: sha(original), mutated: sha(mutated), pid: process.pid, at: Date.now(), atimeMs: stats.atimeMs, mtimeMs: stats.mtimeMs });
    used++;
    /** @type {RunResult | null} */
    let result = null;
    /** @type {unknown} */
    let runError = null;
    let restored = false;
    try {
      writeFileSync(abs, mutated);
      result = await run(rel, timeoutMs);
    } catch (error) {
      runError = error;
    } finally {
      const now = existsSync(abs) ? sha(readFileSync(abs)) : null;
      // Something else wrote the file while the tests ran: keep that write.
      if (now === sha(mutated)) restored = putBack(abs, original, stats);
      if (restored) {
        removeQuietly(paths.journal);
        removeQuietly(paths.backup);
      } else {
        removeQuietly(paths.journal);
        out.failures.push(`${rel}  [mutation]  the file was not restored after a mutation (${now === sha(mutated) ? 'its bytes still differ after writing them back' : 'it changed while the tests ran'}); the version from before the check is in ${norm(paths.backup)}. Compare and copy it back before going on`);
        out.ran.push({ label, status: 'failed' });
      }
    }
    if (!restored) return { ...out, used };
    if (runError || !result) {
      out.incomplete.push(`${label}: the related tests did not run (${runError instanceof Error ? runError.message : String(runError)}); result not verified.`);
      out.ran.push({ label, status: 'unverified' });
    } else if (result.timedOut) {
      out.incomplete.push(`${label}: ${timeoutMs} ms deadline exceeded; result not verified.`);
      out.ran.push({ label, status: 'timeout' });
    } else if (/No test files found/i.test(result.output)) {
      // vitest's own words when `related` reaches no test file, whatever the
      // exit code (`passWithNoTests` makes it 0): the file has no test to
      // judge, so this run spent no mutation.
      used--;
      dropped.add(abs);
      out.ran.push({ label: `${label}: no related test`, status: 'skipped' });
    } else if (result.status === 0) {
      out.survived.push({ key: mutationKey(abs, mutation), text: `smugan: ${rel}:${mutation.line}: ${mutation.detail} left \`${command(rel)}\` green, so no test fails when this line breaks. A note, not a hold: add a test if the line carries the requested behavior, or mark it \`// smugan-ignore mutation: <reason>\`.` });
      out.ran.push({ label, status: 'survived' });
    } else {
      out.ran.push({ label, status: 'passed' });
    }
  }
  if (notRun > 0) out.incomplete.push(`mutation check: ${Math.min(notRun, limit - used)} mutation${notRun === 1 ? '' : 's'} not run, the end-of-turn deadline had no time left; the tests were not checked against them.`);
  return { ...out, used };
}
