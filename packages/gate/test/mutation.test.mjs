// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runHook } from '../src/hook.mjs';
import { changedLines, lineFingerprints, mutationCandidates } from '../src/mutation.mjs';

const NOTE = 'export function touch(note) {\n  note.updatedAt = Date.now();\n  return note;\n}\n';

let counter = 0;
const STATE = ['smugan-turn-', 'smugan-stopdebt-', 'smugan-report-', 'smugan-events-', 'smugan-session-', 'smugan-mutation-'];

/**
 * A project whose fake vitest runs `runner` (an ES module body), and a turn
 * that created src/note.js through the edit hooks.
 * @param {string} runner @param {Record<string, unknown> | null} config
 * @param {(dir: string, session: string, file: string) => Promise<void>} body
 */
async function withTurn(runner, config, body) {
  counter += 1;
  const session = `smuganmutationtest${process.pid}n${counter}`;
  const dir = mkdtempSync(join(tmpdir(), 'smugan-mutation-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{"name":"fixture","private":true}');
    if (config) writeFileSync(join(dir, 'smugan.config.json'), JSON.stringify(config));
    mkdirSync(join(dir, 'node_modules', 'vitest'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'vitest', 'vitest.mjs'), runner);
    mkdirSync(join(dir, 'src'));
    const file = join(dir, 'src', 'note.js');
    const input = { tool_name: 'Write', session_id: session, tool_input: { file_path: file, content: NOTE } };
    await runHook('pre', input);
    writeFileSync(file, NOTE);
    await runHook('post', input);
    await body(dir, session, file);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    for (const prefix of STATE) for (const ext of ['.json', '.bak']) rmSync(join(tmpdir(), prefix + session + ext), { force: true });
  }
}

/** A fake vitest that passes on the original file and does `onMutated` otherwise. @param {string} onMutated */
const runnerFor = (onMutated) => `import { readFileSync } from 'node:fs';\nif (readFileSync('src/note.js', 'utf8') !== ${JSON.stringify(NOTE)}) { ${onMutated} }\n`;

test('a mutation the related tests leave green is a note listed once, never a hold, and none when the check is off', async () => {
  await withTurn(runnerFor('process.exit(0);'), null, async (dir, session, file) => {
    const result = await runHook('stop', { session_id: session });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(String(JSON.parse(result.stdout ?? '{}').systemMessage), /src\/note\.js:2: deleting `note\.updatedAt = Date\.now\(\);` left `vitest related --run src\/note\.js` green.*A note, not a hold/);
    assert.equal(readFileSync(file, 'utf8'), NOTE);

    // Two more turns take the line out and put it back: changed again, same mutation.
    for (const content of [NOTE.replace('  note.updatedAt = Date.now();\n', ''), NOTE]) {
      const input = { tool_name: 'Write', session_id: session, tool_input: { file_path: file, content } };
      await runHook('pre', input);
      writeFileSync(file, content);
      await runHook('post', input);
      const again = await runHook('stop', { session_id: session });
      assert.equal(again.exitCode, 0, again.stderr);
      assert.doesNotMatch(String(again.stdout ?? ''), /note\.updatedAt/, 'a survivor already listed this session is not listed again');
    }
  });
  await withTurn(runnerFor('process.exit(0);'), { hook: { stop: { mutation: false } } }, async (dir, session) => {
    const result = await runHook('stop', { session_id: session });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.doesNotMatch(String(result.stdout ?? ''), /A note, not a hold/);
  });
});

test('logging, telemetry, env and bootstrap lines are never mutated', () => {
  const code = [
    'export function handle(req, res) {',
    '  console.error("failed", req.id, req.retries > 0);',
    '  logger.info({ id: req.id });',
    '  this.logger.warn("slow");',
    '  metrics.increment("hits");',
    '  if (process.env.DEBUG === "1") debug(req);',
    '  app.listen(port);',
    '  res.status(404).json({ error: "missing" });',
    '  req.seen = true;',
    '  notifyAdmins(req);',
    '}',
  ].join('\n');
  const found = mutationCandidates(code, new Set([2, 3, 4, 5, 6, 7, 8, 9, 10]));
  assert.deepEqual(found.map((m) => [m.line, m.kind]), [[8, 'delete'], [9, 'delete']]);
});

test('a killed mutation puts back the original bytes and modification time', async () => {
  await withTurn(runnerFor("console.error('FAIL src/note.test.js'); process.exit(1);"), null, async (dir, session, file) => {
    const before = statSync(file).mtimeMs;
    const result = await runHook('stop', { session_id: session });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(readFileSync(file, 'utf8'), NOTE);
    assert.ok(Math.abs(statSync(file).mtimeMs - before) < 1, "the restored file keeps its modification time, to the millisecond");
    assert.ok(!existsSync(join(tmpdir(), `smugan-mutation-${session}.json`)), 'the journal is gone after a clean restore');
  });
});

test('a mutation run past its deadline is restored and reported as not verified, never as a pass', async () => {
  await withTurn(runnerFor('setTimeout(() => {}, 60_000);'), { hook: { stop: { timeoutMs: 3000 } } }, async (dir, session, file) => {
    const result = await runHook('stop', { session_id: session });
    assert.equal(result.exitCode, 0);
    assert.equal(readFileSync(file, 'utf8'), NOTE);
    assert.match(String(JSON.parse(result.stdout ?? '{}').systemMessage), /mutation \(src\/note\.js:2 delete\): 3000 ms deadline exceeded; result not verified/);
  });
});

test('a file left mutated by a killed hook is restored at the next hook event', async () => {
  await withTurn(runnerFor('process.exit(1);'), null, async (dir, session, file) => {
    const mutated = NOTE.replace('  note.updatedAt = Date.now();', '');
    const sha = (/** @type {string} */ text) => createHash('sha256').update(text).digest('hex');
    writeFileSync(join(tmpdir(), `smugan-mutation-${session}.bak`), NOTE);
    writeFileSync(join(tmpdir(), `smugan-mutation-${session}.json`), JSON.stringify({ file, original: sha(NOTE), mutated: sha(mutated), pid: 1, at: 0, atimeMs: Date.now(), mtimeMs: Date.now() }));
    writeFileSync(file, mutated);
    const result = await runHook('bash', { session_id: session, tool_name: 'Bash', tool_input: { command: 'git status' } });
    assert.equal(readFileSync(file, 'utf8'), NOTE);
    assert.match(String(JSON.parse(result.stdout ?? '{}').systemMessage), /restored .*note\.js/);
  });
});

test('a file left mutated by a killed session is restored by the next hook of any other session', async () => {
  await withTurn(runnerFor('process.exit(1);'), null, async (dir, session, file) => {
    const mutated = NOTE.replace('  note.updatedAt = Date.now();', '');
    const sha = (/** @type {string} */ text) => createHash('sha256').update(text).digest('hex');
    const dead = `${session}dead`;
    try {
      writeFileSync(join(tmpdir(), `smugan-mutation-${dead}.bak`), NOTE);
      writeFileSync(join(tmpdir(), `smugan-mutation-${dead}.json`), JSON.stringify({ file, original: sha(NOTE), mutated: sha(mutated), pid: 1, at: 0, atimeMs: Date.now(), mtimeMs: Date.now() }));
      writeFileSync(file, mutated);
      await runHook('bash', { session_id: session, tool_name: 'Bash', tool_input: { command: 'git status' } });
      assert.equal(readFileSync(file, 'utf8'), NOTE);
      assert.ok(!existsSync(join(tmpdir(), `smugan-mutation-${dead}.json`)), 'the dead session\'s journal is gone after the restore');
    } finally {
      for (const ext of ['.json', '.bak']) rmSync(join(tmpdir(), `smugan-mutation-${dead}${ext}`), { force: true });
    }
  });
});

test('mutations target only the lines the turn changed and keep the file parseable', () => {
  const before = 'export function check(input) {\n  if (input.length > 10) throw new Error("long");\n  return input;\n}\n';
  const after = before.replace('  return input;', '  input.checked = true;\n  return input.trim() === "" ? null : input;');
  const found = mutationCandidates(after, changedLines(after, lineFingerprints(before)));
  assert.deepEqual(found.map((m) => [m.line, m.kind, m.mutated.trim()]), [
    [3, 'delete', ''],
    [4, 'operator', 'return input.trim() !== "" ? null : input;'],
  ]);
  const negated = mutationCandidates(before, new Set([2]));
  assert.equal(negated[0].mutated, '  if (!(input.length > 10)) throw new Error("long");');
});

test('type-only TypeScript lines are never deleted: vitest strips them, so no test could fail', () => {
  const code = 'export interface Note {\n  id: string;\n  title?: string;\n}\nexport class Store {\n  private items: Note[];\n  abstract load(): void;\n  save(note: Note): void;\n}\nexport type Opts = {\n  limit: number;\n};\n';
  assert.deepEqual(mutationCandidates(code, new Set([2, 3, 6, 7, 8, 11])), []);
});

test('a file whose related run finds no test file is skipped, even when passWithNoTests exits 0', async () => {
  await withTurn(runnerFor("console.log('No test files found, exiting with code 0'); process.exit(0);"), null, async (dir, session, file) => {
    const result = await runHook('stop', { session_id: session });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(readFileSync(file, 'utf8'), NOTE);
  });
});
