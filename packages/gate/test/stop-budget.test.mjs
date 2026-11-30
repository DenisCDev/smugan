// @ts-check
// The end of turn inside its budget: slow checks go on in the background and
// hold the next turn, an unchanged red result is reused, a check that could
// not run is incomplete, and a screen that reaches a stub handler is listed.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHook } from '../src/hook.mjs';
import { environmentFailure } from '../src/hook-stop-scripts.mjs';
import { listJobs } from '../src/stop-background.mjs';
import { stubsIn } from '../src/not-ported.mjs';
import { runWhy } from '../src/why.mjs';

let counter = 0;
/** @type {string[]} */
const sessions = [];
const session = () => {
  const id = `smuganbudgettest${process.pid}n${++counter}`;
  sessions.push(id);
  return id;
};
after(() => {
  const own = new RegExp(`^smugan-(?:turn|stopdebt|report|events|session|job)-smuganbudgettest${process.pid}n`);
  for (const name of readdirSync(tmpdir())) if (own.test(name)) rmSync(join(tmpdir(), name), { force: true });
});

/** @param {(dir: string) => Promise<void>} body @param {Record<string, string>} scripts */
async function withProject(scripts, body) {
  const dir = mkdtempSync(join(tmpdir(), 'smugan-budget-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', private: true, scripts }));
  mkdirSync(join(dir, 'src'));
  try {
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

/** @param {string} id @param {string} file */
const touch = (id, file) => runHook('post', { tool_name: 'Write', session_id: id, tool_input: { file_path: file } });

/** @param {string} id */
async function jobsDone(id) {
  const until = Date.now() + 30_000;
  while (listJobs(id).some(({ job }) => !job.result && !job.crashed)) {
    assert.ok(Date.now() < until, 'the background check finishes');
    await new Promise((done) => setTimeout(done, 100));
  }
}

test('a check past the end-of-turn budget goes on in the background and holds the next turn with its result', async () => {
  const id = session();
  const saved = process.env.SMUGAN_STOP_BUDGET_MS;
  // 1.5 s of waiting: the budget less the quarter the Stop keeps for its verdict.
  process.env.SMUGAN_STOP_BUDGET_MS = '2000';
  try {
    await withProject({ test: 'node slow.cjs' }, async (dir) => {
      writeFileSync(join(dir, 'slow.cjs'), "setTimeout(() => { console.error('SLOW_RED'); process.exit(1); }, 12000);\n");
      const file = join(dir, 'src', 'a.ts');
      writeFileSync(file, 'export const x = 1;\n');
      await touch(id, file);

      const began = Date.now();
      const first = await runHook('stop', { session_id: id });
      assert.equal(first.exitCode, 0, first.stderr);
      assert.ok(Date.now() - began < 12000, 'the Stop does not wait for the slow check');
      assert.match(first.stderr, /tests \(npm test\): still running after the 2 s end-of-turn budget/);
      // Running, or on a loaded machine already finished and waiting for the next end of turn.
      assert.match(runWhy(['--session', id]).output, /Background checks[^\n]*\n\s+\S tests \(npm test\) in .* — (?:running since|finished)/);

      await jobsDone(id);
      const next = await runHook('stop', { session_id: id, stop_hook_active: false });
      assert.equal(next.exitCode, 2, 'the red result holds the next turn');
      assert.match(next.stderr, /in the background after an earlier end of turn finished red/);
      assert.match(next.stderr, /SLOW_RED/);
      assert.equal(listJobs(id).length, 0, 'a delivered result is not delivered again');
      assert.equal((await runHook('stop', { session_id: id, stop_hook_active: true })).exitCode, 0);
    });
  } finally {
    if (saved === undefined) delete process.env.SMUGAN_STOP_BUDGET_MS;
    else process.env.SMUGAN_STOP_BUDGET_MS = saved;
  }
});

test('a run of the same check at the next end of turn answers for a background result it covers', async () => {
  const id = session();
  const saved = process.env.SMUGAN_STOP_BUDGET_MS;
  process.env.SMUGAN_STOP_BUDGET_MS = '2000';
  try {
    await withProject({ test: 'node suite.cjs' }, async (dir) => {
      // Red and slow until the next turn's fix lands, then green at once.
      writeFileSync(join(dir, 'suite.cjs'), "if (require('node:fs').existsSync(require('node:path').join(__dirname, 'fixed'))) process.exit(0);\nsetTimeout(() => { console.error('OLD_RED'); process.exit(1); }, 4000);\n");
      writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
      await touch(id, join(dir, 'src', 'a.ts'));
      assert.equal((await runHook('stop', { session_id: id })).exitCode, 0);
      await jobsDone(id);

      writeFileSync(join(dir, 'fixed'), '');
      writeFileSync(join(dir, 'src', 'b.ts'), 'export const b = 1;\n');
      await touch(id, join(dir, 'src', 'b.ts'));
      // Room for the fast green run to finish inside this Stop, also on a loaded machine.
      process.env.SMUGAN_STOP_BUDGET_MS = '60000';
      const next = await runHook('stop', { session_id: id, stop_hook_active: false });
      assert.equal(next.exitCode, 0, next.stderr);
      assert.doesNotMatch(next.stderr, /OLD_RED/);
    });
  } finally {
    if (saved === undefined) delete process.env.SMUGAN_STOP_BUDGET_MS;
    else process.env.SMUGAN_STOP_BUDGET_MS = saved;
  }
});

test('a background result on files that changed after it started is listed, not held on', async () => {
  const id = session();
  const saved = process.env.SMUGAN_STOP_BUDGET_MS;
  process.env.SMUGAN_STOP_BUDGET_MS = '2000';
  try {
    await withProject({ test: 'node slow.cjs' }, async (dir) => {
      writeFileSync(join(dir, 'slow.cjs'), "setTimeout(() => { console.error('STALE_RED'); process.exit(1); }, 4000);\n");
      const file = join(dir, 'src', 'a.ts');
      writeFileSync(file, 'export const x = 1;\n');
      await touch(id, file);
      assert.equal((await runHook('stop', { session_id: id })).exitCode, 0);
      await jobsDone(id);
      writeFileSync(file, 'export const x = 2;\n');
      const next = await runHook('stop', { session_id: id, stop_hook_active: false });
      assert.equal(next.exitCode, 0, next.stderr);
      assert.match(next.stderr, /failed on files that changed after it started; it does not hold the turn[\s\S]*STALE_RED/);
    });
  } finally {
    if (saved === undefined) delete process.env.SMUGAN_STOP_BUDGET_MS;
    else process.env.SMUGAN_STOP_BUDGET_MS = saved;
  }
});

test('a new run of a check stops the older background run it covers', async () => {
  const id = session();
  const saved = process.env.SMUGAN_STOP_BUDGET_MS;
  process.env.SMUGAN_STOP_BUDGET_MS = '2000';
  try {
    await withProject({ test: 'node slow.cjs' }, async (dir) => {
      writeFileSync(join(dir, 'slow.cjs'), 'setTimeout(() => process.exit(0), 8000);\n');
      const file = join(dir, 'src', 'a.ts');
      writeFileSync(file, 'export const x = 1;\n');
      await touch(id, file);
      assert.equal((await runHook('stop', { session_id: id })).exitCode, 0);
      const [older] = listJobs(id);
      assert.ok(older && !older.job.result, 'the first run is still going');
      writeFileSync(file, 'export const x = 2;\n');
      await touch(id, file);
      await runHook('stop', { session_id: id });
      const files = listJobs(id).map((j) => j.file);
      assert.ok(!files.includes(older.file), 'the older run is gone');
      assert.equal(files.length, 1, 'one run of the check, not two');
      await jobsDone(id);
    });
  } finally {
    if (saved === undefined) delete process.env.SMUGAN_STOP_BUDGET_MS;
    else process.env.SMUGAN_STOP_BUDGET_MS = saved;
  }
});

test('a config change runs the checks again on files that read the same', async () => {
  const id = session();
  await withProject({ test: 'node count.cjs' }, async (dir) => {
    writeFileSync(join(dir, 'count.cjs'), "require('node:fs').appendFileSync(require('node:path').join(__dirname, 'runs.txt'), 'x'); console.error('RED_SUITE'); process.exit(1);\n");
    const file = join(dir, 'src', 'auth.ts');
    writeFileSync(file, 'export const x = 1;\n');
    await touch(id, file);
    assert.equal((await runHook('stop', { session_id: id })).exitCode, 2);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', private: true, version: '0.0.2', scripts: { test: 'node count.cjs' } }));
    assert.equal((await runHook('stop', { session_id: id, stop_hook_active: true })).exitCode, 2);
    assert.equal(readFileSync(join(dir, 'runs.txt'), 'utf8'), 'xx', 'the suite ran again');
  });
});

test('a Stop on unchanged files reuses the last red result instead of re-running the checks', async () => {
  const id = session();
  await withProject({ test: 'node count.cjs' }, async (dir) => {
    writeFileSync(join(dir, 'count.cjs'), "require('node:fs').appendFileSync(require('node:path').join(__dirname, 'runs.txt'), 'x'); console.error('RED_SUITE'); process.exit(1);\n");
    // Critical, so the turn has a second hold to spend.
    const file = join(dir, 'src', 'auth.ts');
    writeFileSync(file, 'export const x = 1;\n');
    await touch(id, file);
    const first = await runHook('stop', { session_id: id });
    assert.equal(first.exitCode, 2);
    assert.match(first.stderr, /attempt 1\/2/);

    const second = await runHook('stop', { session_id: id, stop_hook_active: true });
    assert.equal(second.exitCode, 2);
    assert.match(second.stderr, /RED_SUITE/);
    assert.match(second.stderr, /last hold \(2\/2\)/);
    assert.equal(readFileSync(join(dir, 'runs.txt'), 'utf8'), 'x', 'the suite ran once');
  });
});

test('a script that could not run is an incomplete check, not a hold', async () => {
  const id = session();
  await withProject({ test: 'node missing.cjs' }, async (dir) => {
    writeFileSync(join(dir, 'missing.cjs'), "console.error(\"'vitest' is not recognized as an internal or external command,\"); process.exit(1);\n");
    const file = join(dir, 'src', 'a.ts');
    writeFileSync(file, 'export const x = 1;\n');
    await touch(id, file);
    const result = await runHook('stop', { session_id: id });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stderr, /tests \(npm test\): not verified, the command is not installed or not on PATH/);
  });
});

test('a failure that ran the code stays a failure when its output also names a missing file or module', () => {
  assert.equal(environmentFailure("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/app/src/gone.js' imported from /app/src/a.js"), null);
  assert.equal(environmentFailure(" FAIL  src/a.test.ts\nError: EPERM: operation not permitted, open 'x'\n Tests  1 failed"), null);
  const app = mkdtempSync(join(tmpdir(), 'smugan-budget-pkg-'));
  try {
    writeFileSync(join(app, 'package.json'), JSON.stringify({ devDependencies: { vitest: '3.0.0' } }));
    assert.match(environmentFailure("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'vitest' imported from /app/x.mjs", app) ?? '', /vitest, which the project declares, is not installed/);
    // A name the project never declared is a typo in the code, not a missing install.
    assert.equal(environmentFailure("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'slugifyy' imported from /app/src.mjs", app), null);
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
  assert.match(environmentFailure('npm error Missing script: "typecheck"') ?? '', /script does not exist/);
});

test('a screen that calls a handler answering "not implemented" is listed once', async () => {
  const id = session();
  await withProject({}, async (dir) => {
    const git = (/** @type {string[]} */ ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd: dir, stdio: 'ignore', timeout: 15_000 });
    mkdirSync(join(dir, 'src-tauri', 'src'), { recursive: true });
    writeFileSync(join(dir, 'src-tauri', 'src', 'ipc.rs'), [
      'pub fn dispatch(channel: &str) -> Result<Value, IpcError> {',
      '    match channel {',
      '        "settings:list" => Ok(json!([])),',
      '        "settings:export" => Err(IpcError::not_ported()),',
      '        _ => Err(IpcError::not_ported()),',
      '    }',
      '}',
      '',
    ].join('\n'));
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'backend');
    const page = join(dir, 'src', 'Settings.tsx');
    writeFileSync(page, "import { invoke } from '@tauri-apps/api/core';\nexport const list = () => invoke('settings:list');\nexport const save = () => invoke<string>('settings:export');\n");
    await touch(id, page);
    const held = await runHook('stop', { session_id: id });
    assert.equal(held.exitCode, 2, held.stderr);
    assert.match(held.stderr, /src\/Settings\.tsx:3 {2}\[not-ported\] {2}calls "settings:export", and its handler at src-tauri\/src\/ipc\.rs:4/);
    assert.doesNotMatch(held.stderr, /settings:list/);
  });
});

test('only a handler whose whole body is a stub counts as not implemented', () => {
  const rust = stubsIn([
    '"a" | "b" => Err(IpcError::not_ported()),',
    '"c" => todo!(),',
    '"d" => {',
    '    unimplemented!()',
    '}',
    '"e" => Ok(json!([])),',
    '"f" => if ready { run() } else { Err(IpcError::not_ported()) },',
    '#[tauri::command]',
    'pub async fn export_all() -> Result<(), String> {',
    '    Err("not implemented yet".into())',
    '}',
    '#[tauri::command]',
    'fn import_all() -> Result<(), String> {',
    '    prepare();',
    '    todo!()',
    '}',
  ].join('\n'), true);
  assert.deepEqual([...rust.keys()].sort(), ['a', 'b', 'c', 'd', 'export_all']);
  const js = stubsIn([
    "ipcMain.handle('files:open', async () => { throw new Error('Not implemented'); });",
    "ipcMain.handle('files:save', async (_e, data) => save(data));",
    "  case 'sync': throw new Error('not ported yet');",
    "  case 'load': return load();",
  ].join('\n'), false);
  assert.deepEqual([...js.keys()].sort(), ['files:open', 'sync']);
});
