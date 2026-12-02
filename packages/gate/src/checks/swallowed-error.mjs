// @ts-check
// Rust's empty catch: a match arm that discards the error (`Err(_)`) and
// answers with nothing or a default value, so a failure reads as "no data".
// The JS checks never read .rs files, and in recent Rust sessions this was the
// shape reviewers kept finding (`Err(_) => Vec::new()`, `_ => continue` on a
// read). Only the discarded binding counts: `Err(e) => { log(e); ... }` is
// handled, and a named binding left unused is critic territory (precision >
// recall), as in empty-catch.
import { closingBrace, inTestCode, lineAt, RUST_TEST_PATH_RE, stripRust } from './rust.mjs';

const ARM_RE = /\bErr\s*\(\s*_\s*\)\s*=>\s*/g;
// What the arm answers with, once braces, `return` and `;` are peeled off:
// nothing, or an empty value that the caller cannot tell from real empty data.
// `None`, `false`, numbers and `continue` stay out: in tokio, serde_json and
// reqwest they were deliberate control flow (a parser's `return None`, a
// predicate's `false`), never a hidden failure.
const QUIET_RE = /^(?:|""|\(\s*\)|vec!\[\s*\]|(?:[A-Z][\w]*(?:::<[^>]*>)?::)?(?:new|default)\(\s*\))$/;

// An arm that binds the error under a guard: `Err(e) if !ignore_errors =>`.
const GUARDED_ARM_RE = /\bErr\s*\(\s*([A-Za-z_]\w*)\s*\)\s*if\b[\s\S]*?=>\s*/g;

/** Index of the `{` that opens the block holding `at`, or -1. @param {string} s @param {number} at */
function enclosingOpen(s, at) {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    if (s[i] === '}') depth++;
    else if (s[i] === '{' && depth-- === 0) return i;
  }
  return -1;
}

/**
 * Whether an earlier arm of the same match takes the error under a guard and
 * hands it on (`return Err(e)`, `first_err = Some(e)`, `errors.push(e)`): the
 * `Err(_)` is then the deliberate other side of that guard, as in cssparser's
 * `ignore_errors` and time's first-error-wins. A guard whose arm drops the
 * error (`Err(e) if retryable(&e) => continue`), even after reading it,
 * excuses nothing.
 * @param {string} s @param {number} at
 */
function restOfGuardedArm(s, at) {
  const open = enclosingOpen(s, at);
  if (open === -1) return false;
  const arms = s.slice(open + 1, at);
  for (const g of arms.matchAll(GUARDED_ARM_RE)) {
    const from = /** @type {number} */ (g.index);
    if (enclosingOpen(arms, from) !== -1) continue;
    const body = armBody(arms, from + g[0].length);
    // Handed on whole: wrapped in Err/Some or given to a method (`.push(e)`).
    // Reading it (`e.retry_after()`, `debug!("{}", e)`, `drop(e)`) is not.
    if (body !== null && new RegExp(`(?:\\b(?:Err|Some)|\\.\\w+)\\s*\\(\\s*${g[1]}\\s*\\)`).test(body)) return true;
  }
  return false;
}

/**
 * Whether the match holding `at` reads a borrow of a named Result that the
 * function body then hands on whole, unconditionally (`match &result { … }
 * result`, `result?`, `return result`): an arm that answers with nothing then
 * leaves the error with the function's caller. A borrowed temporary
 * (`match &fs::write(..)`), a binding never handed on, one converted
 * (`result.ok()`), shadowed or reassigned, handed on only inside a branch or
 * closure, or by a block that is not a function body (a spawned task, a
 * `let _ = { … }`) drops the error on some path, so it stays flagged.
 * @param {string} s @param {number} at
 */
function matchesBorrow(s, at) {
  const open = enclosingOpen(s, at);
  if (open === -1) return false;
  const m = /\bmatch\s+&\s*(?:mut\s+)?([A-Za-z_]\w*)\s*$/.exec(s.slice(0, open));
  if (!m) return false;
  const block = enclosingOpen(s, m.index);
  if (block === -1 || !/\bfn\b[^{};]*$/.test(s.slice(0, block))) return false;
  const name = m[1];
  const rest = s.slice(open, closingBrace(s, block) + 1);
  // A later `let name = …` or `name = …` drops the borrowed Result.
  if (new RegExp(String.raw`(?<![.\w])${name}\s*=(?![=>])`).test(rest)) return false;
  // Only the block's own level counts: every nested `{ … }` (the match's arms,
  // a branch, a closure body) is emptied first.
  let level = '';
  let depth = 0;
  for (const c of rest.slice(0, -1)) {
    if (c === '{' && depth++ === 0) level += '{';
    else if (c === '}' && --depth === 0) level += '}';
    else if (depth === 0) level += c;
  }
  return new RegExp(String.raw`(?:\breturn\s+${name}\s*;|(?<![.\w])${name}\s*\?|[;}]\s*${name}\s*$)`).test(level);
}

/** The arm's body: a braced block, or the expression up to `,` or the closing brace. @param {string} s @param {number} at */
function armBody(s, at) {
  if (s[at] === '{') {
    const end = closingBrace(s, at);
    return end === s.length ? null : s.slice(at + 1, end);
  }
  let depth = 0;
  for (let i = at; i < s.length; i++) {
    const c = s[i];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) {
      if (depth === 0) return s.slice(at, i);
      depth--;
    } else if ((c === ',' || c === '\n') && depth === 0) return s.slice(at, i);
  }
  return s.slice(at);
}

export default {
  name: 'swallowed-error',
  /** @param {string} path */
  appliesTo(path) {
    return path.endsWith('.rs') && !RUST_TEST_PATH_RE.test(path);
  },
  /** @param {{ content: string }} ctx */
  run({ content }) {
    const stripped = stripRust(content);
    const isTest = inTestCode(stripped);
    /** @type {{ line: number, message: string }[]} */
    const violations = [];
    for (const m of stripped.matchAll(ARM_RE)) {
      const at = /** @type {number} */ (m.index);
      if (isTest(at)) continue;
      const body = armBody(stripped, at + m[0].length);
      if (body === null) continue;
      const expr = body.trim().replace(/;$/, '').trim();
      // A bare `return` leaves the function; that is control flow, not a value.
      if (expr === 'return') continue;
      const answer = expr.replace(/^return\s+/, '').trim();
      if (!QUIET_RE.test(answer) || restOfGuardedArm(stripped, at)) continue;
      if (/^(?:|\(\s*\))$/.test(answer) && matchesBorrow(stripped, at)) continue;
      violations.push({
        line: lineAt(stripped, at),
        message: `\`Err(_)\` answers with ${answer ? `\`${answer}\`` : 'nothing'} — the failure reads as "no data"; return the error with \`?\`, or log it (\`Err(e) => { tracing::warn!(...); ... }\`) and say why the default is right`,
      });
    }
    return violations;
  },
};
