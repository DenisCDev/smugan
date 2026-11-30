// @ts-check
// One background check of the end of turn: `node stop-job.mjs <job file>`.
// Runs the step the job file names and writes its result back into the file,
// where the Stop waiting for it, or the next Stop of the session, reads it.
import { alive, JOB_STEPS, MAX_QUEUE_WAIT_MS, readJob, updateJob } from './stop-background.mjs';

const file = process.argv[2];

/** @param {number} ms */
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function main() {
  if (!file || !updateJob(file, (job) => { job.pid = process.pid; })) return;
  const job = readJob(file);
  if (!job) return;
  // Background checks of one Stop run one at a time: two suites at once on a
  // machine short of memory make both slower than one after the other.
  const queuedUntil = Date.now() + MAX_QUEUE_WAIT_MS;
  for (let ahead = job.after ? readJob(job.after) : null; ahead && !ahead.result && !ahead.crashed && Date.now() < queuedUntil; ahead = readJob(/** @type {string} */ (job.after))) {
    if (ahead.pid && !alive(ahead.pid)) break; // the job ahead is gone; the Stop that reads it reports that
    await sleep(500);
  }
  const step = Object.hasOwn(JOB_STEPS, job.fn) ? JOB_STEPS[job.fn] : null;
  if (!step) {
    updateJob(file, (j) => { j.crashed = `unknown step ${String(job.fn)}`; });
    return;
  }
  try {
    const mod = await import(step);
    const result = await mod[job.fn](...job.args);
    updateJob(file, (j) => { j.result = result; j.finishedAt = Date.now(); });
  } catch (error) {
    updateJob(file, (j) => { j.crashed = `it failed (${error instanceof Error ? error.message : String(error)})`; });
  }
}

await main();
