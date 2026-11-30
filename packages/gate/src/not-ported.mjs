// @ts-check
// not-ported: a screen that calls a backend handler whose whole answer is
// "not implemented". The UI compiles, the tests of each side pass, and the
// user meets an error on a screen that looks finished.
//
// Only one shape is defined precisely enough to check without running the app:
// a call with a literal channel name (`invoke('x')`, `ipcRenderer.invoke|send|
// sendSync('x')`) and a handler for that same literal whose body is a stub:
//   Rust match arm      "x" => Err(IpcError::not_ported()),   "x" => todo!(),
//   Tauri command       #[tauri::command] fn x(..) { unimplemented!() }
//   Electron main       ipcMain.handle('x', () => { throw new Error('not implemented') })
//   JS/TS switch        case 'x': throw new Error('Not implemented yet');
// It reports a pair only when the turn added one of its two sides.
//
// Not found (false negatives): a channel with no handler of its own that falls
// to a catch-all arm (`_ => Err(not_ported())`), which needs the list of
// channels to tell from a typo; channel names built at run time or passed
// through a typed endpoint table instead of a literal call; a stub that returns
// a placeholder value (`Ok(vec![])`); a handler whose stub is one branch of
// several; files outside git.
import { execFile } from 'node:child_process';
import { relative } from 'node:path';
import { norm, parseSuppressions } from './engine.mjs';
import { gitHead } from './hook-baseline.mjs';
import { readIfSmall } from './hook-io.mjs';

const SOURCE_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|rs)$/i;
const CALL_RE = /\b(?:invoke|ipcRenderer\s*\.\s*(?:invoke|send|sendSync))\s*(?:<[^>()]*>)?\s*\(\s*(['"`])([^'"`\s$]+)\1/g;
const STUB_TEXT_RE = /not[ _]?(?:yet[ _]?)?(?:ported|implemented)/i;
// git grep -E: lines that may hold a stub, and lines that may hold a call.
const STUB_GREP = 'not[ _]?(yet[ _]?)?(ported|implemented)|unimplemented!|todo!';
const CALL_GREP = 'invoke[[:space:]]*(<[^>]*>)?[[:space:]]*\\(|ipcRenderer';
const MAX_FILES = 200;
const GREP_MS = 5000;

/** A body that is a stub and nothing else. @param {string} body */
function stubBody(body) {
  const code = body.trim().replace(/^\{\s*/, '').replace(/^return\s+/, '');
  if (/^(?:unimplemented|todo)!\s*\(/.test(code)) return true;
  if (/^Err\s*\(/.test(code) || /^throw\s+new\s+\w*Error\s*\(\s*['"`]/.test(code)) return STUB_TEXT_RE.test(code);
  return /^\w*not_?(?:yet_?)?(?:implemented|ported)\w*\s*\(/i.test(code);
}

/**
 * Channel name → line of each call with a literal channel.
 * @param {string} text @returns {Map<string, number>}
 */
export function callsIn(text) {
  /** @type {Map<string, number>} */
  const calls = new Map();
  for (const match of text.matchAll(CALL_RE)) {
    if (!calls.has(match[2])) calls.set(match[2], text.slice(0, match.index).split('\n').length);
  }
  return calls;
}

/**
 * Channel name → line of each handler whose body is a stub.
 * @param {string} text @param {boolean} rust @returns {Map<string, number>}
 */
export function stubsIn(text, rust) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  /** @type {Map<string, number>} */
  const stubs = new Map();
  /** @param {string[]} names @param {number} at */
  const add = (names, at) => { for (const name of names) if (!stubs.has(name)) stubs.set(name, at + 1); };
  /** The arm's body: the rest of its line, or the next line when it opens a block. @param {string} rest @param {number} at */
  const body = (rest, at) => (/^\{?\s*$/.test(rest.trim()) ? (lines.slice(at + 1).find((l) => l.trim() !== '') ?? '') : rest);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (rust) {
      const arm = /^\s*((?:"[^"\s]+"\s*\|\s*)*"[^"\s]+")\s*=>\s*(.*)$/.exec(line);
      if (arm && stubBody(body(arm[2], i))) add([...arm[1].matchAll(/"([^"\s]+)"/g)].map((m) => m[1]), i);
      const command = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/.exec(line);
      if (command && lines.slice(Math.max(0, i - 3), i).some((l) => /#\[\s*tauri::command/.test(l))) {
        const from = lines.slice(i, i + 40).join('\n');
        const open = from.indexOf('{');
        let depth = 0;
        let end = -1;
        for (let k = open; open >= 0 && k < from.length; k++) {
          if (from[k] === '{') depth++;
          else if (from[k] === '}' && --depth === 0) { end = k; break; }
        }
        // One expression and nothing else: a body that does work before failing is no stub.
        const inner = end > open ? from.slice(open + 1, end).replace(/\/\/[^\n]*/g, '').trim().replace(/;$/, '') : '';
        if (inner && !inner.includes(';') && stubBody(inner)) add([command[1]], i);
      }
      continue;
    }
    const handler = /\bipcMain\s*\.\s*(?:handle|handleOnce|on|once)\s*\(\s*(['"`])([^'"`\s]+)\1\s*,\s*(.*)$/.exec(line);
    if (handler) {
      const rest = [handler[3], ...lines.slice(i + 1, i + 3)].join(' ');
      const fn = /^(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>\s*(.*)$/.exec(rest.trim());
      if ((fn && stubBody(fn[1])) || /^\w*not_?(?:yet_?)?(?:implemented|ported)\w*\s*[,)]/i.test(rest.trim())) add([handler[2]], i);
    }
    const kase = /^\s*case\s+(['"`])([^'"`\s]+)\1\s*:\s*(.*)$/.exec(line);
    if (kase && stubBody(body(kase[3], i))) add([kase[2]], i);
  }
  return stubs;
}

/**
 * Files under `root` with a line matching `pattern`, tracked or untracked
 * (ignored ones left out); null when git did not answer in time.
 * @param {string} root @param {string} pattern @returns {Promise<string[] | null>}
 */
function grep(root, pattern) {
  return new Promise((done) => {
    execFile('git', ['-C', root, 'grep', '-l', '-I', '-i', '-E', '--untracked', '-e', pattern, '--', '*.js', '*.jsx', '*.ts', '*.tsx', '*.mjs', '*.cjs', '*.mts', '*.cts', '*.vue', '*.svelte', '*.rs'],
      { timeout: GREP_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        // git grep exits 1 when nothing matches; anything else (no git, past the deadline) is no answer.
        if (error) return done(error.code === 1 ? [] : null);
        done(stdout.split('\n').filter(Boolean).slice(0, MAX_FILES).map((rel) => `${norm(root)}/${rel}`));
      });
  });
}

/**
 * The calls and stub handlers of `root` that the turn's files added, paired.
 * @param {string} root @param {string[]} touched absolute paths of the turn's files under root
 * @returns {Promise<{ key: string, line: string }[]>}
 */
export async function notPorted(root, touched) {
  /** @type {{ abs: string, text: string, calls: Map<string, number>, stubs: Map<string, number> }[]} */
  const changed = [];
  for (const abs of touched.filter((f) => SOURCE_RE.test(f))) {
    const text = readIfSmall(abs);
    if (text === null) continue;
    const rust = abs.endsWith('.rs');
    const now = { calls: callsIn(text), stubs: stubsIn(text, rust) };
    // Most files have neither side: they cost no git call.
    if (now.calls.size === 0 && now.stubs.size === 0) continue;
    const before = gitHead(abs)?.content ?? '';
    const was = { calls: callsIn(before), stubs: stubsIn(before, rust) };
    const calls = new Map([...now.calls].filter(([name]) => !was.calls.has(name)));
    const stubs = new Map([...now.stubs].filter(([name]) => !was.stubs.has(name)));
    if (calls.size || stubs.size) changed.push({ abs, text, calls, stubs });
  }
  if (changed.length === 0) return [];
  /** @type {Map<string, { abs: string, line: number }>} */
  const stubAt = new Map();
  /** @type {Map<string, { abs: string, line: number, text: string }>} */
  const callAt = new Map();
  const wantStubs = changed.some((c) => c.calls.size);
  const wantCalls = changed.some((c) => c.stubs.size);
  const [stubFiles, callFiles] = await Promise.all([wantStubs ? grep(root, STUB_GREP) : [], wantCalls ? grep(root, CALL_GREP) : []]);
  for (const abs of new Set([...(stubFiles ?? []), ...changed.map((c) => norm(c.abs))])) {
    const text = readIfSmall(abs);
    if (text) for (const [name, line] of stubsIn(text, abs.endsWith('.rs'))) if (!stubAt.has(name)) stubAt.set(name, { abs, line });
  }
  for (const abs of new Set([...(callFiles ?? []), ...changed.map((c) => norm(c.abs))])) {
    const text = readIfSmall(abs);
    if (text) for (const [name, line] of callsIn(text)) if (!callAt.has(name)) callAt.set(name, { abs, line, text });
  }
  /** @type {Map<string, { key: string, line: string }>} */
  const found = new Map();
  /** @param {string} name @param {{ abs: string, line: number, text: string }} call @param {{ abs: string, line: number }} stub */
  const report = (name, call, stub) => {
    const key = `${norm(call.abs)}|${name}`;
    if (found.has(key) || parseSuppressions(call.text.replace(/\r\n/g, '\n').split('\n')).suppressed('not-ported', call.line)) return;
    const rel = (/** @type {string} */ abs) => norm(relative(root, abs));
    found.set(key, { key, line: `${rel(call.abs)}:${call.line}  [not-ported]  calls "${name}", and its handler at ${rel(stub.abs)}:${stub.line} only answers that it is not implemented — the screen reaches a backend that is not there. Implement the handler, or keep the screen from reaching it` });
  };
  for (const { abs, text, calls, stubs } of changed) {
    for (const [name, line] of calls) {
      const stub = stubAt.get(name);
      if (stub) report(name, { abs, line, text }, stub);
    }
    for (const [name, line] of stubs) {
      const call = callAt.get(name);
      if (call) report(name, call, { abs, line });
    }
  }
  return [...found.values()];
}
