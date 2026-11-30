// @ts-check
// Faster Rust rebuilds, once per project. Full debuginfo is a large share of
// what a dev build writes and links, and line tables keep file and line in
// panics and backtraces (Kobzol 2025: 30-40% faster rebuilds), so the agent is
// asked to apply that profile. What needs the user's machine or judgment, a
// linker, a Dev Drive or a second target folder for rust-analyzer, is only
// told to the user.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { withFileLock, writeAtomicJson } from './file-state.mjs';
import { runBounded } from './stop-policy.mjs';

/** The Cargo config files cargo reads for a crate, nearest first, CARGO_HOME's last. @param {string} crate */
function cargoConfigFiles(crate) {
  /** @type {string[]} */
  const files = [];
  for (let dir = crate; ; dir = dirname(dir)) {
    files.push(join(dir, '.cargo', 'config.toml'), join(dir, '.cargo', 'config'));
    if (dirname(dir) === dir) break;
  }
  const home = process.env.CARGO_HOME || join(homedir(), '.cargo');
  return [...files, join(home, 'config.toml'), join(home, 'config')];
}

/** A file's text, or null when it is absent or unreadable. @param {string} file */
function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null; // most files asked about here do not exist
  }
}

/**
 * The workspace root cargo uses for a crate: the nearest folder at or above it
 * whose Cargo.toml has [workspace], or the crate itself. It can sit above the
 * project root.
 * @param {string} crate
 */
function workspaceRoot(crate) {
  for (let dir = crate; ; dir = dirname(dir)) {
    if (/^\s*\[workspace\]/m.test(readText(join(dir, 'Cargo.toml')) ?? '')) return dir;
    if (dirname(dir) === dir) return crate;
  }
}

/** What the agent is asked to add, line by line; nothing else in the manifest. */
export const PROFILE_LINES = ['[profile.dev]', 'debug = "line-tables-only"', '', '[profile.dev.package."*"]', 'debug = false'];
const REQUESTED = new Set(PROFILE_LINES.filter(Boolean));

/** @param {string} path */
const fwd = (path) => path.replace(/\\/g, '/');

/**
 * The manifest whose profiles cargo uses for the crate that holds `file`: its
 * workspace root's, or its own. Null outside a crate, and when that manifest
 * sits outside the project: the agent is never sent to edit another one.
 * @param {string} file @param {string} projectRoot
 */
export function rootManifest(file, projectRoot) {
  let crate = dirname(resolve(file));
  while (!existsSync(join(crate, 'Cargo.toml'))) {
    if (fwd(crate).toLowerCase() === fwd(resolve(projectRoot)).toLowerCase() || dirname(crate) === crate) return null;
    crate = dirname(crate);
  }
  const manifest = join(workspaceRoot(crate), 'Cargo.toml');
  const rel = relative(resolve(projectRoot), manifest);
  return rel.startsWith('..') || isAbsolute(rel) ? null : manifest;
}

/**
 * Each key of a TOML text with the table it sits in, read as text: the forms
 * Cargo manifests use, `[a.b]` headers and `key = value` lines.
 * @param {string} text @returns {{ table: string, key: string, line: string }[]}
 */
function entries(text) {
  let table = '';
  /** @type {{ table: string, key: string, line: string }[]} */
  const found = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[\s*([^\]]+?)\s*\]/.exec(line);
    if (header) {
      table = header[1].replace(/\s+/g, '');
      found.push({ table, key: '', line });
      continue;
    }
    const key = /^([\w."*-]+?)\s*=/.exec(line)?.[1];
    if (key) found.push({ table, key: key.replace(/\s+/g, ''), line });
  }
  return found;
}

/** Whether the manifest sets `debug` for the dev profile in any form. @param {string} text */
export function definesDevDebug(text) {
  return entries(text).some(({ table, key, line }) => {
    const full = [table, key].filter(Boolean).join('.');
    return full === 'profile.dev.debug' || (full === 'profile.dev' && /\bdebug\s*=/.test(line));
  });
}

/** @param {string} text @param {string} table */
const hasTable = (text, table) => entries(text).some((e) => e.key === '' && e.table === table);

/**
 * The instruction for the agent: the exact lines to add to the manifest. A
 * manifest that already has a [profile.dev] table gets the key inside it,
 * since TOML refuses the same table twice.
 * @param {string} rel the manifest, relative to the project root @param {string} text
 */
export function profileInstruction(rel, text) {
  const devTable = hasTable(text, 'profile.dev');
  const starTable = hasTable(text, 'profile.dev.package."*"');
  const add = [
    ...(devTable ? [] : ['[profile.dev]', 'debug = "line-tables-only"']),
    ...(starTable ? [] : [...(devTable ? [] : ['']), '[profile.dev.package."*"]', 'debug = false']),
  ];
  const inside = devTable ? `Add the line \`debug = "line-tables-only"\` inside the existing [profile.dev] table${add.length ? ', and append these lines' : ''}` : 'Append these lines';
  return `smugan: ${rel} sets no \`debug\` for [profile.dev], so every dev build writes full debuginfo for the crate and all its dependencies. ${inside} to ${rel} now, exactly, and change nothing else in the file:${add.length ? '\n\n' + add.join('\n') + '\n\n' : ' '}Rebuilds get faster and panics and backtraces still show file and line. The user was told what changes and how to revert it. This shows once per project.`;
}

/** The line the user sees with it. @param {string} rel */
export function profileUserLine(rel) {
  return `smugan: asked the agent to set debug = "line-tables-only" in [profile.dev] of ${rel} (and debug = false for dependencies): faster Rust rebuilds, backtraces keep file and line. To revert, delete those lines.`;
}

/** @param {string} line */
const canonical = (line) => line.trim().replace(/\s*=\s*/, ' = ');

/**
 * Whether `after` is `before` plus only the lines Smugan asked for (and
 * comments): every line `before` had is still there, in order, and nothing
 * else was added. Such a change touches no dependency, so it does not make
 * the manifest a critical change.
 * @param {string} before @param {string} after
 */
export function onlyRequestedLines(before, after) {
  const lines = (/** @type {string} */ text) => text.replace(/\r\n/g, '\n').split('\n').map(canonical).filter(Boolean);
  const was = lines(before);
  let kept = 0;
  let added = 0;
  for (const line of lines(after)) {
    if (kept < was.length && line === was[kept]) kept++;
    else if (REQUESTED.has(line) || line.startsWith('#')) added++;
    else return false;
  }
  return kept === was.length && added > 0;
}

/**
 * On Windows with the MSVC toolchain and no linker chosen anywhere cargo
 * looks, the advice to try rust-lld, measured: its gain varies too much by
 * project to apply it unmeasured.
 * @param {string} crate
 */
export function rustLldAdvice(crate) {
  if (process.platform !== 'win32') return null;
  if (/linker|rust-lld|fuse-ld/i.test(process.env.RUSTFLAGS ?? '') || Object.keys(process.env).some((k) => /^CARGO_TARGET_.+_LINKER$/i.test(k))) return null;
  if (cargoConfigFiles(crate).some((file) => /\blinker\s*=|rust-lld|fuse-ld|windows-gnu/i.test(readText(file) ?? ''))) return null;
  return 'smugan: this Rust project links with the default MSVC linker. rust-lld often links faster on Windows: to try it, add `[target.x86_64-pc-windows-msvc]` with `linker = "rust-lld.exe"` to .cargo/config.toml, time a rebuild before and after, and keep it only if it is faster.';
}

/**
 * The file system of the volume that holds `root` on Windows ('NTFS', 'ReFS'),
 * or null when unknown. PowerShell's start takes about 2 s; this runs once
 * per project.
 * @param {string} root
 */
export async function volumeFileSystem(root) {
  const drive = /^([A-Za-z]):/.exec(resolve(root))?.[1]?.toUpperCase();
  if (process.platform !== 'win32' || !drive) return null;
  const out = await runBounded('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${drive}:'").FileSystem`], 3000);
  const name = out?.trim();
  return name && /^\w+$/.test(name) ? name : null;
}

/** @param {string} root @param {string} fileSystem */
export function devDriveAdvice(root, fileSystem) {
  const drive = /^([A-Za-z]):/.exec(resolve(root))?.[1]?.toUpperCase();
  return `smugan: this repository is on ${drive}:, a ${fileSystem} volume. A Dev Drive (ReFS, with Defender's performance mode) speeds up builds that write many files; creating one is your call: Settings > System > Storage > Advanced storage settings > Disks & volumes > Create dev drive.`;
}

/** Told once, when the end of turn saw cargo wait for its build folder. */
export const ANALYZER_TARGET_ADVICE = 'smugan: cargo waited for the lock on the build folder during this end of turn, which another cargo held, usually rust-analyzer. Giving rust-analyzer its own target folder ("rust-analyzer.cargo.targetDir": true in the editor) ends the wait and costs a second build folder on disk.';

/**
 * Where the project keeps the hints it was already given: beside the context
 * cache, in .smugan.local/ when git hides it there, otherwise in the private
 * cache. Loaded on demand: the cache module reads the manifest parsers, which
 * the plugin installs at its first session.
 * @param {string} root
 */
async function hintsFile(root) {
  const { cacheLocation } = await import('./context-cache.mjs');
  const location = cacheLocation(root, []);
  return location ? join(dirname(location), 'hints.json') : null;
}

/**
 * The hints of `wanted` this project was never given, marked as given now:
 * each is shown once per project, whichever session sees it first.
 * @param {string} root @param {string[]} wanted @returns {Promise<string[]>}
 */
export async function takeHints(root, wanted) {
  if (!wanted.length) return [];
  const file = await hintsFile(root);
  if (!file) return [];
  mkdirSync(dirname(file), { recursive: true });
  return withFileLock(file, () => {
    /** @type {Record<string, string>} */
    let given = {};
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) given = parsed;
    } catch (error) {
      if (existsSync(file) && !(error instanceof SyntaxError)) throw error;
    }
    const fresh = wanted.filter((key) => typeof given[key] !== 'string');
    if (fresh.length) writeAtomicJson(file, { ...given, ...Object.fromEntries(fresh.map((key) => [key, new Date().toISOString()])) });
    return fresh;
  });
}

/** @param {string} root @param {string} manifest */
export const relManifest = (root, manifest) => fwd(relative(root, manifest)) || 'Cargo.toml';
