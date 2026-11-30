// @ts-check
// What the end of turn checks and how it cleans up: only the files of the
// session's own turn, a stopped check whose whole process tree is gone, and
// Smugan's old temp state.
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runHook } from '../src/hook.mjs';
import { processTree } from '../src/stop-policy.mjs';
import { recordScriptResult, runShell } from '../src/hook-stop-scripts.mjs';
import { hasCode } from '../src/file-state.mjs';

const realTree = { ...processTree };
/** @type {string[]} */
const cleanup = [];
let counter = 0;
const session = () => {
  const id = `smuganpolicytest${process.pid}n${++counter}`;
  for (const prefix of ['smugan-turn-', 'smugan-session-', 'smugan-report-', 'smugan-events-', 'smugan-stopdebt-']) cleanup.push(join(tmpdir(), `${prefix}${id}.json`));
  return id;
};
afterEach(() => {
  Object.assign(processTree, realTree);
});
after(() => {
  for (const file of cleanup) rmSync(file, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

// Each script appends its name to calls.log, so a test sees what ran.
const LOG = "require('node:fs').appendFileSync(require('node:path').join(__dirname, 'calls.log'), process.argv[2] + '\\n')";

/**
 * A project whose scripts log their runs. @param {Record<string, string>} scripts
 * @param {Record<string, string>} [files]
 */
function project(scripts, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'smugan-policy-'));
  cleanup.push(dir);
  writeFileSync(join(dir, 'log.cjs'), LOG);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', private: true, scripts }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

/** @param {string} dir */
const calls = (dir) => (existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n') : []);

/**
 * A check run the way the Stop's background process runs it, in this process
 * so a replaced taskkill applies. @param {string} command @param {string} dir
 */
async function deadlineRun(command, dir) {
  const result = await runShell(command, dir, 7000);
  /** @type {string[]} */
  const failures = [];
  /** @type {string[]} */
  const incomplete = [];
  recordScriptResult('tests (npm test)', result, 7000, failures, incomplete, []);
  return { failures, text: incomplete.join('\n') };
}

/** @param {string} id @param {string} file @param {Record<string, unknown>} [extra] */
async function write(id, file, extra = {}) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'export const x = 1;\n');
  return runHook('post', { tool_name: 'Write', session_id: id, tool_input: { file_path: file }, ...extra });
}

test('files a subagent writes are not the turn\'s: the Stop checks only the session\'s own', async () => {
  const dir = project({ typecheck: 'node log.cjs typecheck' });
  const id = session();
  await runHook('bash', { session_id: id, agent_id: 'a1b2', cwd: dir, tool_name: 'Bash', tool_input: { command: 'git status' } });
  await runHook('pre', { tool_name: 'Write', session_id: id, agent_id: 'a1b2', tool_input: { file_path: join(dir, 'src', 'a.ts'), content: 'export const x = 1;\n' } });
  await write(id, join(dir, 'src', 'a.ts'), { agent_id: 'a1b2' });
  assert.deepEqual(await runHook('stop', { session_id: id }), { exitCode: 0, stderr: '' });
  assert.deepEqual(calls(dir), [], 'nothing of the subagent\'s ran at the coordinator\'s Stop');
  await write(id, join(dir, 'src', 'b.ts'));
  assert.equal((await runHook('stop', { session_id: id })).exitCode, 0);
  assert.deepEqual(calls(dir), ['typecheck'], 'the session\'s own write is checked');
});

test('a check past its deadline is stopped by its tree; a survivor is named and the result is unverified, not failed', { skip: process.platform !== 'win32' && 'taskkill and the tree listing are Windows-only' }, async () => {
  const dir = project({ test: 'node runner.cjs' }, {
    'runner.cjs': [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });",
      "require('node:fs').writeFileSync('pids.json', JSON.stringify([process.pid, child.pid]));",
      'setTimeout(() => {}, 60000);',
    ].join('\n'),
  });
  /** @type {number[]} */
  let pids = [];
  // The first taskkill spares the grandchild: the listing after it must find it.
  let spared = 0;
  processTree.taskkill = async (pid) => {
    pids = JSON.parse(readFileSync(join(dir, 'pids.json'), 'utf8'));
    if (spared++ === 0) {
      process.kill(pids[0]);
      return;
    }
    return realTree.taskkill(pid);
  };
  try {
    const result = await deadlineRun('npm test', dir);
    assert.deepEqual(result.failures, [], 'a timeout never holds the turn');
    assert.match(result.text, /tests \(npm test\): 7000 ms deadline exceeded; result not verified\./);
    assert.doesNotMatch(result.text, /could not terminate|still running after/, 'the second round stopped the survivor');
    for (const pid of pids) {
      assert.throws(() => process.kill(pid, 0), (error) => hasCode(error, 'ESRCH'), `pid ${pid} is gone`);
    }
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid);
      } catch (error) {
        if (!hasCode(error, 'ESRCH')) throw error;
      }
    }
  }
});

test('a tree that outlives every taskkill is named as still running', { skip: process.platform !== 'win32' && 'taskkill and the tree listing are Windows-only' }, async () => {
  const dir = project({ test: 'node -e "setTimeout(() => {}, 60000)"' });
  /** @type {number[]} */
  const asked = [];
  processTree.taskkill = async (pid) => { asked.push(pid); };
  try {
    const result = await deadlineRun('npm test', dir);
    assert.deepEqual(result.failures, []);
    assert.match(result.text, /deadline exceeded; result not verified\. smugan: still running after the check was stopped: \S+ pid \d+/);
    assert.ok(asked.length >= 2, 'stopped by pid again after the first round');
  } finally {
    for (const pid of asked) await realTree.taskkill(pid);
  }
});

test('session start removes Smugan state no session wrote for 7 days, and keeps the rest', async () => {
  const old = join(tmpdir(), `smugan-session-smuganpolicyold${process.pid}.json`);
  const leftover = join(tmpdir(), `smugan-turn-smuganpolicyold${process.pid}.json.0a1b2c3d-1111-2222-3333-444455556666.tmp`);
  const fresh = join(tmpdir(), `smugan-clones-smuganpolicyfresh${process.pid}.json`);
  const foreign = join(tmpdir(), `other-tool-smuganpolicy${process.pid}.json`);
  for (const file of [old, leftover, fresh, foreign]) {
    writeFileSync(file, '{}');
    cleanup.push(file);
  }
  const eightDays = (Date.now() - 8 * 24 * 60 * 60_000) / 1000;
  utimesSync(old, eightDays, eightDays);
  utimesSync(leftover, eightDays, eightDays);
  utimesSync(foreign, eightDays, eightDays);
  await runHook('session', { session_id: session(), cwd: project({}) });
  assert.equal(existsSync(old), false, 'state older than 7 days is removed');
  assert.equal(existsSync(leftover), false, 'an atomic-write leftover is removed');
  assert.equal(existsSync(fresh), true, 'recent state stays');
  assert.equal(existsSync(foreign), true, 'another tool\'s file is never touched');
});

test('a parallel typecheck, hook.stop.narrow and a build lock no longer change what the Stop runs', async () => {
  const dir = project({
    typecheck: 'node log.cjs typecheck && run-p "typecheck:*"',
    'typecheck:a': 'cd packages/a && node ../../log.cjs typecheck:a',
  }, {
    'build.lock': '',
    'smugan.config.json': JSON.stringify({ hook: { stop: { narrow: true, buildLocks: ['build.lock'] } } }),
  });
  const saved = process.env.SMUGAN_BUILD_LOCKS;
  process.env.SMUGAN_BUILD_LOCKS = join(dir, 'build.lock');
  try {
    const id = session();
    await write(id, join(dir, 'packages', 'a', 'src', 'x.ts'));
    await runHook('stop', { session_id: id });
    assert.equal(calls(dir)[0], 'typecheck', 'the project\'s own typecheck ran, not a sub-script');
  } finally {
    if (saved === undefined) delete process.env.SMUGAN_BUILD_LOCKS;
    else process.env.SMUGAN_BUILD_LOCKS = saved;
  }
});
