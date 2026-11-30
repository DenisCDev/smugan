// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHook } from '../src/hook.mjs';

test('writing a test of parsing or clock code asks once for invalid input and a pinned clock', async () => {
  const session = `smugantesthint${process.pid}`;
  const dir = mkdtempSync(join(tmpdir(), 'smugan-test-hint-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{"name":"fixture","private":true}');
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'note.ts'), 'export function parseNote(body: string) {\n  const note = JSON.parse(body);\n  return { ...note, updatedAt: new Date() };\n}\n');
    writeFileSync(join(dir, 'src', 'sum.ts'), 'export const sum = (a: number, b: number) => a + b;\n');
    const write = (/** @type {string} */ name, /** @type {string} */ content) => {
      const file = join(dir, 'src', name);
      writeFileSync(file, content);
      return runHook('post', { tool_name: 'Write', session_id: session, tool_input: { file_path: file } });
    };
    const noteTest = "import { expect, it } from 'vitest';\nimport { parseNote } from './note.js';\nit('parses', () => {\n  expect(parseNote('{}')).toBeTruthy();\n});\n";
    const first = await write('note.test.ts', noteTest);
    assert.equal(first.exitCode, 0);
    assert.match(String(first.context), /validates input and reads the clock: .*empty and whitespace-only, wrong type, null, over the limit, malformed JSON.*pin the clock/);
    assert.equal((await write('note.test.ts', noteTest)).context, undefined, 'once per file');
    const sumTest = "import { expect, it } from 'vitest';\nimport { sum } from './sum';\nit('adds', () => {\n  expect(sum(1, 2)).toBe(3);\n});\n";
    assert.equal((await write('sum.test.ts', sumTest)).context, undefined, 'no hint for code that neither parses nor reads the clock');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    for (const prefix of ['smugan-session-', 'smugan-turn-', 'smugan-events-']) rmSync(join(tmpdir(), prefix + session + '.json'), { force: true });
  }
});
