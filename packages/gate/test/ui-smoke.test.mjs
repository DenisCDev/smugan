// @ts-check
// The end-of-turn UI smoke: the project's smoke command runs when the turn
// changed a UI file, holds the turn when red and is incomplete when it could
// not run; and the hit test the smoke can run in its page.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHook } from '../src/hook.mjs';
import { unclickableControls } from '../src/ui-hit-test.mjs';
import { environmentFailure } from '../src/hook-stop-scripts.mjs';

let counter = 0;
const session = () => `smuganuismoketest${process.pid}n${++counter}`;
after(() => {
  const own = new RegExp(`^smugan-(?:turn|stopdebt|report|events|session|job)-smuganuismoketest${process.pid}n`);
  for (const name of readdirSync(tmpdir())) if (own.test(name)) rmSync(join(tmpdir(), name), { force: true });
});

// Records each run, then fails with a marker the hold must show.
const RED_SMOKE = "require('node:fs').appendFileSync(require('node:path').join(__dirname, 'runs.txt'), 'x'); console.error('SMOKE_RED'); process.exit(1);\n";

/** @param {Record<string, string>} scripts @param {(dir: string) => Promise<void>} body @param {object} [config] */
async function withProject(scripts, body, config) {
  const dir = mkdtempSync(join(tmpdir(), 'smugan-uismoke-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', private: true, scripts }));
  if (config) writeFileSync(join(dir, 'smugan.config.json'), JSON.stringify(config));
  writeFileSync(join(dir, 'smoke.cjs'), RED_SMOKE);
  mkdirSync(join(dir, 'src'));
  try {
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

/** @param {string} id @param {string} dir @param {string} rel @param {string} content */
async function edit(id, dir, rel, content) {
  const file = join(dir, rel);
  writeFileSync(file, content);
  await runHook('post', { tool_name: 'Write', session_id: id, tool_input: { file_path: file } });
}

/** @param {string} dir */
const runs = (dir) => (existsSync(join(dir, 'runs.txt')) ? readFileSync(join(dir, 'runs.txt'), 'utf8') : '');

test('a red smoke:ui script holds a turn that changed a stylesheet, and only a UI change runs it', async () => {
  await withProject({ 'smoke:ui': 'node smoke.cjs' }, async (dir) => {
    const quiet = session();
    await edit(quiet, dir, 'src/util.ts', 'export const x = 1;\n');
    await edit(quiet, dir, 'src/button.test.tsx', 'export const y = 1;\n');
    assert.equal((await runHook('stop', { session_id: quiet })).exitCode, 0);
    assert.equal(runs(dir), '', 'no UI file outside the tests: the smoke does not run');

    const id = session();
    await edit(id, dir, 'src/app.css', '.overlay { position: fixed; inset: 0; }\n');
    const held = await runHook('stop', { session_id: id });
    assert.equal(held.exitCode, 2, held.stderr);
    assert.match(held.stderr, /ui-smoke \(smoke:ui\):[\s\S]*SMOKE_RED/);
    assert.equal(runs(dir), 'x');
  });
});

test('checks["ui-smoke"] names the command, and false turns the smoke off', async () => {
  await withProject({}, async (dir) => {
    const id = session();
    await edit(id, dir, 'src/page.html', '<button>ok</button>\n');
    const held = await runHook('stop', { session_id: id });
    assert.equal(held.exitCode, 2, held.stderr);
    assert.match(held.stderr, /ui-smoke \(node smoke\.cjs\):[\s\S]*SMOKE_RED/);
  }, { checks: { 'ui-smoke': 'node smoke.cjs' } });

  await withProject({ 'test:smoke': 'node smoke.cjs' }, async (dir) => {
    const id = session();
    await edit(id, dir, 'src/page.html', '<button>ok</button>\n');
    assert.equal((await runHook('stop', { session_id: id })).exitCode, 0);
    assert.equal(runs(dir), '', 'the declared script does not run');
  }, { checks: { 'ui-smoke': false } });
});

test('a smoke whose browser is not installed is an incomplete check, not a hold', async () => {
  await withProject({ 'test:smoke': 'node nobrowser.cjs' }, async (dir) => {
    writeFileSync(join(dir, 'nobrowser.cjs'), "console.error(\"Error: browserType.launch: Executable doesn't exist at /ms-playwright/chromium-1140/chrome\"); process.exit(1);\n");
    const id = session();
    await edit(id, dir, 'src/view.tsx', 'export const View = () => null;\n');
    const result = await runHook('stop', { session_id: id });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stderr, /ui-smoke \(test:smoke\): not verified, the browser the check drives is not installed/);
  });
});

/**
 * A stand-in for the few DOM calls the hit test makes.
 * @param {{ tag: string, box: [number, number, number, number], disabled?: boolean, ariaDisabled?: boolean, hidden?: boolean, children?: any[], labelOf?: string, id?: string }[]} specs
 * @param {(x: number, y: number) => string | null} at the id `elementFromPoint` answers for a point
 */
function fakePage(specs, at) {
  /** @type {Map<string, any>} */
  const byId = new Map();
  const nodes = specs.map((spec) => {
    const node = {
      id: spec.id ?? '', tagName: spec.tag.toUpperCase(), className: '', textContent: '', kids: /** @type {any[]} */ ([]), labels: /** @type {any[]} */ ([]),
      matches: () => Boolean(spec.disabled || spec.ariaDisabled),
      checkVisibility: () => !spec.hidden,
      getClientRects: () => [{ left: spec.box[0], top: spec.box[1], width: spec.box[2], height: spec.box[3] }],
      /** @param {any} other @returns {boolean} */
      contains(other) { return other === this || this.kids.some((/** @type {any} */ k) => k.contains(other)); },
    };
    byId.set(node.id, node);
    return { node, spec };
  });
  for (const { node, spec } of nodes) {
    for (const kid of spec.children ?? []) node.kids.push(byId.get(kid));
    if (spec.labelOf) byId.get(spec.labelOf).labels.push(node);
  }
  const controls = nodes.filter(({ spec }) => spec.tag !== 'label' && spec.tag !== 'div' && spec.tag !== 'span').map(({ node }) => node);
  return /** @type {any} */ ({
    defaultView: { innerWidth: 800, innerHeight: 600 },
    querySelectorAll: () => controls,
    /** @param {number} x @param {number} y */
    elementFromPoint: (x, y) => { const id = at(x, y); return id === null ? null : byId.get(id); },
  });
}

test('the hit test reports a covered control and passes one reached through itself, a child or its label', () => {
  const page = fakePage([
    { id: 'covered', tag: 'button', box: [0, 0, 100, 40] },
    { id: 'overlay', tag: 'div', box: [0, 0, 800, 600] },
    { id: 'self', tag: 'button', box: [200, 0, 100, 40] },
    { id: 'icon', tag: 'span', box: [240, 10, 20, 20] },
    { id: 'parent', tag: 'button', box: [400, 0, 100, 40], children: ['icon'] },
    { id: 'check', tag: 'input', box: [600, 0, 10, 10] },
    { id: 'caption', tag: 'label', box: [600, 0, 100, 20], labelOf: 'check' },
    { id: 'off', tag: 'button', box: [0, 100, 100, 40], disabled: true },
    { id: 'aria-off', tag: 'button', box: [0, 200, 100, 40], ariaDisabled: true },
    { id: 'gone', tag: 'button', box: [0, 300, 100, 40], hidden: true },
    { id: 'below', tag: 'button', box: [0, 900, 100, 40] },
  ], (x, y) => {
    if (x === 250 && y === 20) return 'self';
    if (x === 450 && y === 20) return 'icon';
    if (x === 605 && y === 5) return 'caption';
    return 'overlay';
  });
  assert.deepEqual(unclickableControls(page), [{ control: 'button#covered', x: 50, y: 20, hit: 'div#overlay' }]);
});

test('a browser that could not launch does not hide a real failure in the same run', () => {
  const missing = "Error: browserType.launch: Executable doesn't exist at /ms-playwright/chromium/chrome\n";
  assert.match(environmentFailure(missing) ?? '', /browser the check drives is not installed/);
  assert.equal(environmentFailure(`FAIL src/cart.test.ts > total\nAssertionError: expected 3 to be 4\n${missing} Tests  2 failed | 10 passed\n`), null);
  // A runner's count may include a test another browser failed for real, with no marker of its own.
  assert.equal(environmentFailure(`  1) [firefox] › a.spec.ts:3:1 › a\n${missing}    Retry #1\n${missing}  2) [chromium] › b.spec.ts:3:1 › b\n    Test timeout of 30000ms exceeded.\n  2 failed\n`), null);
  assert.equal(environmentFailure(`  Could not find Chrome (ver. 131.0.6778.204)\n  5 passing\n  2 failing\n  1) cart\n     Error: total is NaN\n`), null);
});

test("a workspace package's own smoke script runs for a UI change in that package", async () => {
  await withProject({}, async (dir) => {
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
    const app = join(dir, 'apps', 'web');
    mkdirSync(join(app, 'src'), { recursive: true });
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'web', private: true, scripts: { 'smoke:ui': 'node smoke.cjs' } }));
    writeFileSync(join(app, 'smoke.cjs'), RED_SMOKE);
    const id = session();
    await edit(id, dir, 'apps/web/src/app.css', '.x { color: red; }\n');
    const held = await runHook('stop', { session_id: id });
    assert.equal(held.exitCode, 2, held.stderr);
    assert.match(held.stderr, /ui-smoke \(apps\/web smoke:ui\):[\s\S]*SMOKE_RED/);
    assert.equal(runs(app), 'x');
  }, { checks: {} });
});
