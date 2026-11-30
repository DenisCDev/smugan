// @ts-check
// Faster Rust rebuilds: the profile lines asked for once per project, and the
// advice the end of turn gives when cargo waited for its build folder's lock.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runHook } from '../src/hook.mjs';
import { onlyRequestedLines } from '../src/build-speed.mjs';
import { readJsonFile, reportPath } from '../src/session-log.mjs';

const CACHE = mkdtempSync(join(tmpdir(), 'smugan-build-speed-cache-'));
process.env.SMUGAN_CACHE_DIR = CACHE;
// The machine's own Cargo config would decide whether rust-lld is advised.
const CARGO_HOME = mkdtempSync(join(tmpdir(), 'smugan-build-speed-cargo-home-'));
process.env.CARGO_HOME = CARGO_HOME;

/** @type {string[]} */
const cleanup = [];
let counter = 0;
const session = () => {
  const id = `smuganbuildtest${process.pid}n${++counter}`;
  for (const prefix of ['smugan-turn-', 'smugan-session-', 'smugan-report-', 'smugan-events-', 'smugan-stopdebt-']) cleanup.push(join(tmpdir(), `${prefix}${id}.json`));
  return id;
};
afterEach(() => {
  for (const file of cleanup.splice(0)) rmSync(file, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
test.after(() => {
  for (const dir of [CACHE, CARGO_HOME]) rmSync(dir, { recursive: true, force: true });
});

/** A project folder, removed after the test. @param {Record<string, string>} [files] */
function project(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'smugan-build-speed-'));
  cleanup.push(dir);
  writeFileSync(join(dir, 'package.json'), '{"name":"fixture","private":true}');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

const CRATE = '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n';

/**
 * A fake cargo first on PATH that records its arguments and, for a check,
 * prints the line cargo prints while another cargo holds the build folder.
 * @param {string} dir @returns {{ log: string, restore: () => void }}
 */
function fakeCargo(dir) {
  const bin = join(dir, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  const log = join(bin, 'cargo.log');
  writeFileSync(join(bin, 'fake-cargo.mjs'), [
    "import { appendFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    'appendFileSync(process.env.FAKE_CARGO_LOG, JSON.stringify(args) + "\\n");',
    'if (!args.includes("--version")) process.stderr.write("    Blocking waiting for file lock on build directory\\n");',
  ].join('\n'));
  writeFileSync(join(bin, 'cargo.cmd'), '@node "%~dp0fake-cargo.mjs" %*\r\n');
  writeFileSync(join(bin, 'cargo'), '#!/bin/sh\nexec node "$(dirname "$0")/fake-cargo.mjs" "$@"\n');
  chmodSync(join(bin, 'cargo'), 0o755);
  const saved = { path: process.env.PATH, log: process.env.FAKE_CARGO_LOG };
  process.env.PATH = bin + (process.platform === 'win32' ? ';' : ':') + saved.path;
  process.env.FAKE_CARGO_LOG = log;
  return {
    log,
    restore: () => {
      process.env.PATH = saved.path;
      if (saved.log === undefined) delete process.env.FAKE_CARGO_LOG;
      else process.env.FAKE_CARGO_LOG = saved.log;
    },
  };
}

test('the Rust check names the package, and a wait for the build folder\'s lock brings the analyzer advice once', async () => {
  const dir = project({ 'Cargo.toml': CRATE + '\n[profile.dev]\ndebug = 1\n', 'src/lib.rs': 'pub fn x() {}\n' });
  const cargo = fakeCargo(dir);
  try {
    const turn = async () => {
      const id = session();
      await runHook('post', { tool_name: 'Write', session_id: id, tool_input: { file_path: join(dir, 'src', 'lib.rs') } });
      const result = await runHook('stop', { session_id: id });
      assert.equal(result.exitCode, 0, result.stderr);
      return JSON.parse(result.stdout ?? '{}').systemMessage ?? '';
    };
    assert.match(await turn(), /cargo waited for the lock on the build folder .*\("rust-analyzer\.cargo\.targetDir": true/);
    const runs = readFileSync(cargo.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((args) => !args.includes('--version'));
    assert.deepEqual(runs[0], ['clippy', '-p', 'fixture', '--all-targets', '--message-format', 'short'], 'the package by name, on the dev target');
    assert.doesNotMatch(await turn(), /rust-analyzer/, 'once per project');
  } finally {
    cargo.restore();
  }
});

// --- faster Rust builds ---


/** @param {string} dir @param {string[]} args */
const git = (dir, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd: dir, stdio: 'ignore', timeout: 10_000 });

test('a Rust project without a dev debug setting gets the exact profile lines once', async () => {
  const dir = project({ 'Cargo.toml': CRATE, 'src/lib.rs': 'pub fn x() {}\n', 'src/main.rs': 'fn main() {}\n' });
  const id = session();
  const edit = (/** @type {string} */ sid, /** @type {string} */ file) => runHook('pre', { tool_name: 'Write', session_id: sid, tool_input: { file_path: join(dir, 'src', file), content: 'pub fn y() {}\n' } });
  const first = await edit(id, 'lib.rs');
  assert.equal(first.exitCode, 0, first.stderr);
  assert.ok((first.context ?? '').includes('\n\n[profile.dev]\ndebug = "line-tables-only"\n\n[profile.dev.package."*"]\ndebug = false\n\n'), first.context);
  assert.match(first.context ?? '', /Append these lines to Cargo\.toml now, exactly, and change nothing else/);
  assert.match(JSON.parse(first.stdout ?? '{}').systemMessage, /asked the agent to set debug = "line-tables-only" in \[profile\.dev\] of Cargo\.toml .* To revert, delete those lines\./);
  const second = await edit(id, 'main.rs');
  assert.doesNotMatch(second.context ?? '', /profile\.dev/, 'once per session');
  const otherSession = await edit(session(), 'lib.rs');
  assert.doesNotMatch(otherSession.context ?? '', /profile\.dev/, 'and once per project');
  const tuned = project({ 'Cargo.toml': CRATE + '\n[profile.dev]\ndebug = 1\n', 'src/lib.rs': '' });
  const set = await runHook('pre', { tool_name: 'Write', session_id: session(), tool_input: { file_path: join(tuned, 'src', 'lib.rs'), content: 'pub fn z() {}\n' } });
  assert.doesNotMatch(set.context ?? '', /profile\.dev/, 'a debug the project chose stays');
});

test('a crate whose workspace root sits outside the project gets no profile lines to apply elsewhere', async () => {
  const outer = project({ 'Cargo.toml': '[workspace]\nmembers = ["app"]\n', 'app/Cargo.toml': CRATE, 'app/src/lib.rs': '', 'app/smugan.config.json': '{}' });
  const result = await runHook('pre', { tool_name: 'Write', session_id: session(), tool_input: { file_path: join(outer, 'app', 'src', 'lib.rs'), content: 'pub fn x() {}\n' } });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.doesNotMatch(result.context ?? '', /profile\.dev/);
});

test('a [profile.dev] table already there gets the key inside it, not a second table', async () => {
  const dir = project({ 'Cargo.toml': CRATE + '\n[profile.dev]\nopt-level = 1\n', 'src/lib.rs': '' });
  const result = await runHook('pre', { tool_name: 'Write', session_id: session(), tool_input: { file_path: join(dir, 'src', 'lib.rs'), content: 'pub fn x() {}\n' } });
  assert.match(result.context ?? '', /Add the line `debug = "line-tables-only"` inside the existing \[profile\.dev\] table, and append these lines/);
  assert.ok(!(result.context ?? '').includes('\n[profile.dev]\n'), result.context);
});

test('the requested profile lines alone keep Cargo.toml out of the critical level; any other line does not', async () => {
  const dir = project({ 'Cargo.toml': CRATE, 'src/lib.rs': 'pub fn x() {}\n', 'smugan.config.json': JSON.stringify({ hook: { stop: { typecheck: false, tests: false } } }) });
  git(dir, ['init', '-q']);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
  const manifest = join(dir, 'Cargo.toml');
  const profile = CRATE + '\n[profile.dev]\ndebug = "line-tables-only"\n\n[profile.dev.package."*"]\ndebug = false\n';
  assert.equal(onlyRequestedLines(CRATE, profile), true);
  assert.equal(onlyRequestedLines(CRATE, profile + '# faster rebuilds\n'), true);
  assert.equal(onlyRequestedLines(CRATE, profile + '[dependencies]\nserde = "1"\n'), false);
  assert.equal(onlyRequestedLines(CRATE, profile.replace('edition = "2021"\n', '')), false);
  const id = session();
  const write = await runHook('pre', { tool_name: 'Write', session_id: id, tool_input: { file_path: manifest, content: profile } });
  assert.doesNotMatch(write.context ?? '', /critical change/);
  writeFileSync(manifest, profile);
  await runHook('post', { tool_name: 'Write', session_id: id, tool_input: { file_path: manifest } });
  assert.equal((await runHook('stop', { session_id: id })).exitCode, 0);
  const report = readJsonFile(/** @type {string} */ (reportPath(id)));
  assert.equal(report.level, 'normal');
  assert.ok(!report.failures.some((/** @type {string} */ f) => f.includes('exploration-residue')), 'and it is not residue');

  const other = session();
  const dependency = profile + '[dependencies]\nserde = "1"\n';
  const critical = await runHook('pre', { tool_name: 'Write', session_id: other, tool_input: { file_path: manifest, content: dependency } });
  assert.match(critical.context ?? '', /Cargo\.toml is a critical change \(dependencies\)/);
  writeFileSync(manifest, dependency);
  await runHook('post', { tool_name: 'Write', session_id: other, tool_input: { file_path: manifest } });
  await runHook('stop', { session_id: other });
  assert.equal(readJsonFile(/** @type {string} */ (reportPath(other))).level, 'critical');
});

