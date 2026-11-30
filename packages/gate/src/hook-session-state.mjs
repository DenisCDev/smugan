// @ts-check
// Per-session state file: first-time notices, forced levels and the checkouts they cover.
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { norm } from './engine.mjs';
import { clip } from './session-log.mjs';
import { hasCode, withFileLock, writeAtomicJson } from './file-state.mjs';
import { contractRoot } from './contract.mjs';
import { riskCleared } from './risk.mjs';
import { note, longPath } from './hook-io.mjs';

/** Session-scoped state that outlives each turn's marker. @param {unknown} sessionId */
export function sessionStatePath(sessionId) {
  const safe = String(sessionId ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
  return safe ? join(tmpdir(), 'smugan-session-' + safe + '.json') : null;
}

/**
 * True exactly once per session and key; later calls, and concurrent ones
 * that lose the lock race, get false.
 * @param {string} file @param {string} key
 */
export function firstInSession(file, key) {
  return updateSession(file, (data) => {
    const hinted = Array.isArray(data.hinted) ? data.hinted.filter((/** @type {unknown} */ k) => typeof k === 'string') : [];
    if (hinted.includes(key)) return false;
    data.hinted = [...hinted, key];
    return true;
  });
}

/**
 * The session state as last written, without taking its lock; {} when absent.
 * @param {string} file @returns {Record<string, any>} JSON this module wrote; each field is checked where it is read
 */
export function readSession(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    if (hasCode(error, 'ENOENT') || error instanceof SyntaxError) return {};
    throw error;
  }
}

/**
 * Read-modify-write of the session state file under its lock.
 * @template T @param {string} file @param {(data: Record<string, any>) => T} change
 * @returns {T}
 */
export function updateSession(file, change) {
  return withFileLock(file, () => {
    /** @type {Record<string, any>} JSON this module wrote; each field is checked where it is read */
    let data = {};
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') data = parsed;
    } catch (error) {
      if (!hasCode(error, 'ENOENT') && !(error instanceof SyntaxError)) throw error;
    }
    const result = change(data);
    writeAtomicJson(file, data);
    return result;
  });
}

/**
 * Remembers a forced level this session saw, so a later Stop notices it
 * vanishing. Called wherever the hooks read one: session start, every edit
 * and every Stop.
 * @param {unknown} sessionId @param {ReturnType<typeof import('./risk.mjs').riskOverride> | (() => ReturnType<typeof import('./risk.mjs').riskOverride>)} read
 */
export function rememberOverride(sessionId, read) {
  sessionSafely(sessionId, 'remember', undefined, () => {
    const override = typeof read === 'function' ? read() : read;
    const file = sessionStatePath(sessionId);
    if (!file || !override) return;
    updateSession(file, (data) => {
      data.overrides = { ...(data.overrides && typeof data.overrides === 'object' ? data.overrides : {}), [levelKey(override.root)]: override.expiresAt };
    });
  });
}

/**
 * The vanish notice is a convenience: a failure in its state (a held lock,
 * an unreadable file) is logged and never stops a hook from deciding.
 * @template T @param {unknown} sessionId @param {string} step @param {T} fallback @param {() => T} run
 * @returns {T}
 */
export function sessionSafely(sessionId, step, fallback, run) {
  try {
    return run();
  } catch (error) {
    note(sessionId, { hook: 'session-state', outcome: `${step}-failed`, detail: clip(error instanceof Error ? error.message : String(error)) });
    return fallback;
  }
}

/** One key per checkout, whatever the case the host spelled it in on Windows. @param {string} root */
const levelKey = (root) => (process.platform === 'win32' ? norm(root).toLowerCase() : norm(root));
/**
 * The same key for a file, spelled out in full first: git names files in the
 * long form, the tools may hand out an 8.3 short one.
 * @param {string} path
 */
export const rootKey = (path) => levelKey(process.platform === 'win32' ? longPath(path) : path);

/**
 * Compares the forced levels this session saw with what is on disk now. A
 * level gone before it lapsed, without `smugan risk auto`, was deleted, which
 * no command check catches in every form; its root waits in `pending` until
 * a Stop that the user sees reports it.
 * @param {unknown} sessionId @param {Map<string, ReturnType<typeof import('./risk.mjs').riskOverride>>} forced
 */
export function trackOverrides(sessionId, forced) {
  sessionSafely(sessionId, 'track', undefined, () => trackOverridesUnsafe(sessionId, forced));
}

/** @param {unknown} sessionId @param {Map<string, ReturnType<typeof import('./risk.mjs').riskOverride>>} forced */
function trackOverridesUnsafe(sessionId, forced) {
  const file = sessionStatePath(sessionId);
  // Nothing forced now and nothing remembered: no state to touch, no git call.
  if (!file || ([...forced.values()].every((o) => !o) && !existsSync(file))) return;
  updateSession(file, (data) => {
    /** @type {Record<string, string>} */
    const seen = data.overrides && typeof data.overrides === 'object' ? data.overrides : {};
    const pending = new Set(Array.isArray(data.pendingVanished) ? data.pendingVanished : []);
    for (const [dir, override] of forced) {
      if (!override && Object.keys(seen).length === 0) continue;
      const key = levelKey(override?.root ?? contractRoot(dir));
      if (override) seen[key] = override.expiresAt;
      else if (typeof seen[key] === 'string') {
        if (Date.parse(seen[key]) > Date.now() && !riskCleared(key)) pending.add(key);
        delete seen[key];
      }
    }
    data.overrides = seen;
    data.pendingVanished = [...pending];
  });
}

/** The vanished levels not yet shown to the user, cleared as they are taken. @param {unknown} sessionId @returns {string[]} */
export function takeVanished(sessionId) {
  const file = sessionStatePath(sessionId);
  if (!file || !existsSync(file)) return [];
  return sessionSafely(sessionId, 'take', [], () => updateSession(file, (data) => {
    const pending = Array.isArray(data.pendingVanished) ? data.pendingVanished.filter((/** @type {unknown} */ k) => typeof k === 'string') : [];
    data.pendingVanished = [];
    return pending;
  }));
}
