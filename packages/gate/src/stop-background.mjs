// @ts-check
// Checks that outlive the end-of-turn budget. Each project check runs in a
// detached process (stop-job.mjs) that writes its result to a job file in the
// temp folder; the Stop waits for it while its budget lasts, and a check still
// running past it goes on in the background. The next Stop of the session
// delivers what it found, so a slow check costs one turn of delay, never its
// finding.
import { readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasCode, withFileLock, writeAtomicJson } from './file-state.mjs';
import { loadConfig } from './config.mjs';
import { listProcesses, stopTree, treeOf } from './stop-policy.mjs';

const JOB_SCRIPT = fileURLToPath(new URL('./stop-job.mjs', import.meta.url));
const POLL_MS = 100;
// How long a job may wait for the one ahead of it.
export const MAX_QUEUE_WAIT_MS = 30 * 60_000;

/**
 * A job past its queue wait, its own timeout and a minute more has no live
 * wrapper, whatever its pid says: the OS may have given the pid to another process.
 * @param {Job} job
 */
const overdue = (job) => Date.now() - job.startedAt > MAX_QUEUE_WAIT_MS + (Number(job.timeoutMs) || 0) + 60_000;

/** The only steps a job file may name, with the module that exports each. */
export const JOB_STEPS = Object.freeze({
  runShell: './hook-stop-scripts.mjs',
  runNode: './hook-io.mjs',
  typecheckFiles: './hook-typecheck.mjs',
});

/**
 * One step of a check: `key` names the check within its root, so a later run
 * of the same check finds this one.
 * @typedef {{ root: string, key: string, label: string, fn: keyof typeof JOB_STEPS, args: unknown[], timeoutMs: number }} Step
 */
/**
 * @typedef {Step & { session: string, files: string[], inputs: string, startedAt: number, after: string | null,
 *   pid?: number, result?: any, crashed?: string, finishedAt?: number }} Job
 * `files` and `inputs`: what the check ran on, so the Stop that delivers it can
 * tell whether the result still describes the files. `after`: the job file this
 * one waits for, so background checks run one at a time. `result`: what the
 * step returned, in the shape its record function reads.
 */

/** @param {unknown} id */
const safeId = (id) => String(id ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
/** @param {unknown} sessionId */
const jobPrefix = (sessionId) => `smugan-job-${safeId(sessionId)}-`;

/** @param {string} file @returns {Job | null} */
export function readJob(file) {
  try {
    const job = JSON.parse(readFileSync(file, 'utf8'));
    return job && typeof job === 'object' && typeof job.label === 'string' && typeof job.root === 'string' ? job : null;
  } catch (error) {
    if (hasCode(error, 'ENOENT') || error instanceof SyntaxError) return null;
    throw error;
  }
}

/**
 * Changes a job file under its lock; a file already removed (delivered, or
 * superseded by a newer run) stays removed. @param {string} file @param {(job: Job) => void} change
 */
export function updateJob(file, change) {
  return withFileLock(file, () => {
    const job = readJob(file);
    if (!job) return false;
    change(job);
    writeAtomicJson(file, job);
    return true;
  });
}

/** @param {string} file */
export function dropJob(file) {
  try {
    unlinkSync(file);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
}

/** @param {number | undefined} pid */
export function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !hasCode(error, 'ESRCH');
  }
}

/**
 * The session's job files, oldest first. A job with no result whose process is
 * gone gets `crashed`: it will never write one, and saying so is its result.
 * @param {unknown} sessionId @returns {{ file: string, job: Job }[]}
 */
export function listJobs(sessionId) {
  if (!safeId(sessionId)) return [];
  const prefix = jobPrefix(sessionId);
  /** @type {{ file: string, job: Job }[]} */
  const jobs = [];
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
    const file = join(tmpdir(), name);
    const job = readJob(file);
    if (!job) continue;
    // The wrapper writes its pid first thing; a few seconds without one is a start that failed.
    const gone = overdue(job) || (job.pid ? !alive(job.pid) : Date.now() - job.startedAt > 10_000);
    if (!job.result && !job.crashed && gone) {
      // Read again: the result may have landed between the two reads.
      const again = readJob(file);
      if (!again || again.result) {
        if (again) jobs.push({ file, job: again });
        continue;
      }
      job.crashed = job.pid ? 'its process ended without writing a result' : 'its process did not start';
    }
    jobs.push({ file, job });
  }
  return jobs.sort((a, b) => a.job.startedAt - b.job.startedAt);
}

// Config a check reads besides the files the turn touched: a change to one of
// these can change the result on the same files.
const CONFIG_FILES = [
  'smugan.config.json', 'package.json', 'tsconfig.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'Cargo.toml', 'Cargo.lock', 'vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs', 'jest.config.js', 'jest.config.ts',
];

/** @param {string} file */
function contentHash(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'EISDIR')) return 'absent';
    throw error;
  }
}

/**
 * The content of everything a check's verdict depends on: each file, the
 * config files of each project root, and the SMUGAN_* environment. Equal
 * prints mean a re-run would read the same inputs.
 * @param {string[]} files
 */
export function inputsPrint(files) {
  const roots = new Set(files.map((file) => loadConfig(dirname(file)).root));
  const lines = [
    ...files.map((file) => `f\0${file}\0${contentHash(file)}`),
    ...[...roots].flatMap((root) => CONFIG_FILES.map((name) => `c\0${join(root, name)}\0${contentHash(join(root, name))}`)),
    ...Object.entries(process.env).filter(([key]) => key.startsWith('SMUGAN_') && !key.startsWith('SMUGAN_STOP_')).map(([key, value]) => `e\0${key}\0${value}`),
  ];
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex').slice(0, 32);
}

/**
 * What one Stop needs to run its checks inside its budget.
 * @typedef {{ sessionId: unknown, waitUntil: number, files: string[], inputs: string, after: string | null, pending: string[],
 *   completed: { root: string, key: string, fn: Step['fn'] }[] }} Budget
 * `after`: the newest job of this Stop still running, which the next one waits
 * for. `pending`: the job files this Stop left running. `completed`: the steps
 * that finished within the budget.
 */

/**
 * Whether a run of a check on `files` answers for an earlier run of it on
 * `earlier`: a project command reads the whole project, a per-file one only
 * the files it was given.
 * @param {Step['fn']} fn @param {string[]} files @param {string[]} earlier
 */
export function covers(fn, files, earlier) {
  return fn === 'runShell' || earlier.every((file) => files.includes(file));
}

/**
 * Stops a job's wrapper and everything under it. Windows walks the tree; on
 * other systems the check runs in a process group of its own, which killing
 * the wrapper's group would leave running with no timer left to end it.
 * @param {import('./stop-policy.mjs').Proc[]} list @param {number} pid
 */
async function stopJobTree(list, pid) {
  if (process.platform === 'win32') {
    await stopTree(pid);
    return;
  }
  for (const p of treeOf(list, pid)) {
    for (const target of [-p.pid, p.pid]) {
      try {
        process.kill(target, 'SIGKILL');
      } catch (error) {
        // Not a group leader, or already gone.
        if (!hasCode(error, 'ESRCH') && !hasCode(error, 'EPERM')) throw error;
      }
    }
  }
}

/** @param {string} file @param {number} waitUntil @returns {Promise<Job | null>} */
async function waitFor(file, waitUntil) {
  for (;;) {
    const job = readJob(file);
    if (!job) return null;
    if (job.result || job.crashed) return job;
    if ((job.pid && !alive(job.pid)) || overdue(job)) {
      const last = readJob(file);
      return last && !last.result ? { ...last, crashed: 'its process ended without writing a result' } : last;
    }
    if (Date.now() + POLL_MS > waitUntil) return null;
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}

/**
 * Runs one step of a check in a detached process and waits for it while the
 * Stop's budget lasts. A run of the same check in the same root still going
 * from an earlier Stop is joined when it reads the same inputs, and stopped
 * when this run covers what it reads: its result would describe files that are
 * gone. One that reads files this run does not is left to finish.
 * @param {Budget} budget @param {Step} step
 * @returns {Promise<{ result: any } | { pending: string } | { crashed: string }>}
 */
export async function runInBudget(budget, step) {
  /** @type {string | null} */
  let file = null;
  for (const { file: other, job } of listJobs(budget.sessionId)) {
    if (job.root !== step.root || job.key !== step.key || job.result || job.crashed) continue;
    if (job.inputs === budget.inputs && !file) {
      file = other;
      continue;
    }
    if (!covers(step.fn, budget.files, job.files)) continue;
    // Only a process that is still this job's wrapper: a pid can be reused.
    const list = job.pid ? await listProcesses(5000) : null;
    if (list?.some((p) => p.pid === job.pid && p.command.includes(basename(other)))) await stopJobTree(list, /** @type {number} */ (job.pid));
    dropJob(other);
  }
  if (!file) {
    file = join(tmpdir(), `${jobPrefix(budget.sessionId)}${randomUUID()}.json`);
    /** @type {Job} */
    const job = { ...step, session: safeId(budget.sessionId), files: budget.files, inputs: budget.inputs, startedAt: Date.now(), after: budget.after };
    writeAtomicJson(file, job);
    const child = spawn(process.execPath, [JOB_SCRIPT, file], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', (error) => { updateJob(/** @type {string} */ (file), (j) => { j.crashed = `its process did not start (${error.message})`; }); });
    child.unref();
  }
  const done = await waitFor(file, budget.waitUntil);
  if (!done) {
    budget.after = file;
    budget.pending.push(file);
    return { pending: file };
  }
  dropJob(file);
  if (done.crashed && !done.result) return { crashed: done.crashed };
  budget.completed.push({ root: step.root, key: step.key, fn: step.fn });
  return { result: done.result };
}

