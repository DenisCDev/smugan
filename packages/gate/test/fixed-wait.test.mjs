// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, ofRule } from './helpers.mjs';
import { runHook } from '../src/hook.mjs';

const R = 'fixed-wait';
const hits = (/** @type {string} */ path, /** @type {string} */ code) => ofRule(run(path, code), R);

test('a fixed wait in an E2E or test file is flagged with its line', () => {
  for (const [path, code] of [
    ['tests/e2e/login.spec.ts', 'test("login", async ({ page }) => {\n  await page.click("text=Entrar");\n  await page.waitForTimeout(3000);\n});'],
    ['src/cart.test.ts', 'it("x", async () => { await browser.pause(500); });'],
    ['app-e2e.ts', 'await sleep(2000);'],
    ['tests/e2e/flow.ts', 'await new Promise((resolve) => setTimeout(resolve, 1500));'],
    ['src/a.spec.mjs', 'await new Promise(r => setTimeout(r, 1_000));'],
    ['src/a.test.js', "import { setTimeout } from 'node:timers/promises';\nawait setTimeout(5000);"],
    ['src/a.test.ts', 'for (const url of urls) { await page.goto(url); await page.waitForTimeout(2000); }'],
  ]) {
    const found = hits(path, code);
    assert.equal(found.length, 1, `${path}: ${code}`);
    assert.match(found[0].message, /wait for the condition instead/);
  }
  assert.equal(hits('tests/e2e/login.spec.ts', 'test("login", async ({ page }) => {\n  await page.click("x");\n  await page.waitForTimeout(3000);\n});')[0].line, 3);
});

test('a pause whose length the text bounds at 1000 ms or more is flagged, even through constants', () => {
  for (const [code, ms] of [
    ['await new Promise((settle) => setTimeout(settle, (IDLE_SECONDS + 5) * 1000));', 5000],
    ['await sleep(LIMIT_MS + 2_000);', 2000],
    ['await new Promise((done) => setTimeout(done, RENEW_SECONDS * 2 * 1_000 + 1_000));', 1000],
  ]) {
    const found = hits('scripts/idle-e2e.ts', String(code));
    assert.equal(found.length, 1, String(code));
    assert.match(found[0].message, new RegExp(`of at least ${ms} ms`));
  }
  for (const code of [
    'await sleep(seconds * 1000);',
    'await sleep(STALL_MS * 3);',
    'await sleep(LIMIT_MS - 2000);',
    'await sleep(LIMIT_MS / 2 + 500);',
    'await sleep(ready() + 2000);',
  ]) {
    assert.equal(hits('scripts/idle-e2e.ts', code).length, 0, code);
  }
  // waitForTimeout is flagged whatever its length; an unknown one names no bound.
  const unknown = hits('tests/e2e/a.spec.ts', 'await page.waitForTimeout(seconds * 1000);');
  assert.equal(unknown.length, 1);
  assert.match(unknown[0].message, /\(waitForTimeout\)/);
});

test('a short pause inside a polling loop with a deadline passes; a long one there is dead time', () => {
  const polling = [
    'const deadline = Date.now() + 10_000;\nwhile (Date.now() < deadline) {\n  if (await ready()) break;\n  await sleep(100);\n}',
    'for (let attempt = 0; attempt < 20; attempt++) {\n  if (await ready()) return;\n  await page.waitForTimeout(250);\n}',
    'do {\n  await new Promise((r) => setTimeout(r, 200));\n} while (!(await ready()) && Date.now() < deadline);',
    'await expect.poll(async () => { await page.waitForTimeout(100); return count(); }).toBe(3);',
    'await expect(async () => { await page.waitForTimeout(200); await check(); }).toPass({ timeout: 5000 });',
    'while (Date.now() < deadline && !(await ready())) await page.waitForTimeout(100);',
  ];
  for (const code of polling) assert.equal(hits('tests/e2e/a.spec.ts', code).length, 0, code);
  const long = hits('tests/e2e/a.spec.ts', 'while (Date.now() < deadline) {\n  if (await ready()) break;\n  await sleep(3000);\n}');
  assert.equal(long.length, 1);
  assert.match(long[0].message, /between polls/);
});

test('waits outside test files, ambiguous pauses and timers that schedule work pass', () => {
  assert.equal(hits('src/retry.ts', 'await sleep(5000);').length, 0, 'production code is not in scope');
  assert.equal(hits('src/a.test.py', 'page.wait_for_timeout(3000)').length, 0, 'only JS and TS files');
  for (const code of [
    'await sleep(ms);',
    'await sleep(200);',
    'const timer = setTimeout(() => controller.abort(), 5000);',
    'setTimeout(() => { state.aborted = true; }, 2000);',
    'test.setTimeout(60_000);',
    'jest.setTimeout(30000);',
    "const run = 'await page.waitForTimeout(3000)';",
    '// await page.waitForTimeout(3000)',
    'export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }',
    'async function waitForTimeout(page, ms) { await page.evaluate(() => 1); }',
  ]) {
    assert.equal(hits('tests/e2e/a.spec.ts', code).length, 0, code);
  }
});

test('the hook blocks a Write that adds a fixed wait to an E2E test and lets a polling one through', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smugan-fixed-wait-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{"name":"fixture","private":true}');
    mkdirSync(join(dir, 'tests', 'e2e'), { recursive: true });
    const file = join(dir, 'tests', 'e2e', 'checkout.spec.ts');
    const write = (/** @type {string} */ content) => runHook('pre', { tool_name: 'Write', session_id: `smuganfixedwait${process.pid}`, tool_input: { file_path: file, content } });
    const blocked = await write('import { expect, test } from "@playwright/test";\ntest("pays", async ({ page }) => {\n  await page.click("text=Pagar");\n  await page.waitForTimeout(3000);\n  await expect(page.getByText("Pago")).toBeVisible();\n});\n');
    assert.equal(blocked.exitCode, 2);
    assert.match(blocked.stderr, /line 4 {2}\[fixed-wait\] {2}fixed wait \(waitForTimeout of 3000 ms\)/);
    const polling = await write('import { expect, test } from "@playwright/test";\nconst sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));\ntest("pays", async ({ page }) => {\n  const deadline = Date.now() + 10_000;\n  while (Date.now() < deadline && !(await page.isVisible("text=Pago"))) await sleep(100);\n  await expect(page.getByText("Pago")).toBeVisible();\n});\n');
    assert.equal(polling.exitCode, 0, polling.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    for (const prefix of ['smugan-turn-', 'smugan-session-', 'smugan-events-']) rmSync(join(tmpdir(), `${prefix}smuganfixedwait${process.pid}.json`), { force: true });
  }
});
