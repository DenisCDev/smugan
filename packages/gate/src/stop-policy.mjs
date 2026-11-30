// @ts-check
// How the end of turn stops a check past its deadline, by its own process
// tree and never by a name, and the sweep of Smugan's old temp state.
import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { hasCode } from './file-state.mjs';

/** @typedef {{ pid: number, ppid: number, rss: number, name: string, command: string }} Proc */

/** @param {string} path */
const fwd = (path) => path.replace(/\\/g, '/');

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !hasCode(error, 'ESRCH');
  }
}

/** The executable's name without folder or .exe, lower case. @param {string} path */
const exeName = (path) => basename(fwd(path)).replace(/\.exe$/i, '').toLowerCase();

/**
 * Every process with its parent, resident memory and command line, in one
 * query: /proc on Linux, one `ps` on macOS, one CIM query on Windows. Null when
 * it did not finish within the budget, or failed: a partial list could miss
 * part of a process tree.
 * @param {number} budgetMs @returns {Promise<Proc[] | null>}
 */
export async function listProcesses(budgetMs) {
  if (process.platform === 'linux') return procList(budgetMs);
  if (process.platform === 'win32') {
    const script = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,Name,CommandLine | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.WorkingSetSize)`t$($_.Name)`t$($_.CommandLine)" }';
    const out = await runBounded('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], budgetMs);
    return out === null ? null : out.split(/\r?\n/).filter(Boolean).map((line) => {
      const [pid, ppid, rss, name, ...command] = line.split('\t');
      return { pid: Number(pid), ppid: Number(ppid), rss: Number(rss) || 0, name: exeName(name ?? ''), command: command.join('\t') };
    }).filter((p) => Number.isInteger(p.pid));
  }
  const out = await runBounded('ps', ['-axo', 'pid=,ppid=,rss=,command='], budgetMs);
  return out === null ? null : out.split('\n').map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter((m) => m !== null).map((m) => {
    const match = /** @type {RegExpExecArray} */ (m);
    return { pid: Number(match[1]), ppid: Number(match[2]), rss: Number(match[3]) * 1024, name: exeName(match[4].split(' ')[0]), command: match[4] };
  });
}

/** @param {number} budgetMs @returns {Proc[] | null} */
function procList(budgetMs) {
  const endsAt = Date.now() + budgetMs;
  /** @type {Proc[]} */
  const list = [];
  let names;
  try {
    names = readdirSync('/proc').filter((n) => /^\d+$/.test(n));
  } catch {
    return null;
  }
  for (const name of names) {
    if (Date.now() > endsAt) return null;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      const argv = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').filter(Boolean);
      const pages = Number(readFileSync(`/proc/${name}/statm`, 'utf8').split(' ')[1]) || 0;
      list.push({ pid: Number(name), ppid, rss: pages * 4096, name: exeName(argv[0] ?? ''), command: argv.join(' ') });
    } catch { /* smugan-ignore empty-catch: a process that ended between the listing and the read is not running */ }
  }
  return list;
}

/**
 * stdout of a command that must answer within `budgetMs`, or null.
 * @param {string} command @param {string[]} args @param {number} budgetMs @returns {Promise<string | null>}
 */
export function runBounded(command, args, budgetMs) {
  return new Promise((done) => {
    let out = '';
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: budgetMs, killSignal: 'SIGKILL' });
    } catch {
      done(null);
      return;
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (out.length < 16 * 1024 * 1024) out += chunk; });
    child.on('error', () => done(null));
    child.on('close', (code, signal) => done(code === 0 && !signal ? out : null));
  });
}

// Per-session state and the clone index of each project, kept in the temp
// folder; nothing removed them, and they piled up across sessions.
const STATE_FILE_RE = /^smugan-(?:turn|session|report|events|stopdebt|clones|job)-[\w-]+\.json$/;
const ATOMIC_TEMP_RE = /^smugan-[\w-]+\.json\.[\w-]+\.tmp$/;
export const STATE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * Removes Smugan's own temp files that no session has written for 7 days,
 * and atomic-write leftovers older than an hour. Returns how many it removed.
 * @param {string} [dir] @param {number} [now]
 */
export function sweepOldState(dir = tmpdir(), now = Date.now()) {
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const maxAge = STATE_FILE_RE.test(name) ? STATE_MAX_AGE_MS : ATOMIC_TEMP_RE.test(name) ? 60 * 60_000 : null;
    if (maxAge === null) continue;
    try {
      const file = join(dir, name);
      if (now - statSync(file).mtimeMs <= maxAge) continue;
      unlinkSync(file);
      removed++;
    } catch (error) {
      // Another session removed or still holds it: its owner decides.
      if (!hasCode(error, 'ENOENT') && !hasCode(error, 'EPERM') && !hasCode(error, 'EBUSY')) throw error;
    }
  }
  return removed;
}

/** How the tree is listed and stopped. Tests replace these. */
export const processTree = {
  /** @param {number} budgetMs */
  list: (budgetMs) => listProcesses(budgetMs),
  /** @param {number} pid @returns {Promise<void>} */
  taskkill: (pid) => new Promise((done) => {
    // Its exit code is no answer: it fails when one process of the tree ends
    // between its listing and its kill. What survives is read afterwards.
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 15_000, windowsHide: true }, () => done());
  }),
};

const LIST_BUDGET_MS = 5000;

/**
 * `root` and its descendants by parent pid, from one listing.
 * @param {Proc[]} list @param {number} root
 */
export function treeOf(list, root) {
  const found = list.filter((p) => p.pid === root);
  for (let i = 0; i < list.length && found.length <= list.length; i++) {
    const parents = new Set(found.map((p) => p.pid));
    const more = list.filter((p) => parents.has(p.ppid) && !found.includes(p) && p.pid !== p.ppid);
    if (more.length === 0) break;
    found.push(...more);
  }
  if (found.length === 0) found.push({ pid: root, ppid: 0, rss: 0, name: '', command: '' });
  return found;
}

/**
 * Stops the process tree of a child this module's caller started, by its pid
 * only. Windows: the tree is listed first, taskkill stops it, and a second
 * listing names what survived, which is stopped by pid once more.
 * @param {number} pid
 * @returns {Promise<string | null>} null when nothing of the tree survives; else the survivors
 */
export async function stopTree(pid) {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if (!hasCode(error, 'ESRCH')) return `pid ${pid} (${error instanceof Error ? error.message : String(error)})`;
    }
    return null;
  }
  const before = await processTree.list(LIST_BUDGET_MS);
  const tree = before ? treeOf(before, pid) : [{ pid, ppid: 0, rss: 0, name: '', command: '' }];
  /** @type {typeof tree} */
  let left = tree;
  for (let round = 0; round < 2 && left.length > 0; round++) {
    for (const p of round === 0 ? [left[0]] : left) await processTree.taskkill(p.pid);
    const after = await processTree.list(LIST_BUDGET_MS);
    left = after
      ? tree.filter((p) => after.some((q) => q.pid === p.pid && (!p.name || q.name === p.name)))
      : tree.filter((p) => alive(p.pid));
  }
  return left.length ? left.slice(0, 5).map((p) => `${p.name || 'process'} pid ${p.pid}`).join(', ') : null;
}
