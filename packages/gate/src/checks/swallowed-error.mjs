// @ts-check
// Rust's empty catch: a match arm that discards the error (`Err(_)`) and
// answers with nothing or a default value, so a failure reads as "no data".
// The JS checks never read .rs files, and in recent Rust sessions this was the
// shape reviewers kept finding (`Err(_) => Vec::new()`, `_ => continue` on a
// read). Only the discarded binding counts: `Err(e) => { log(e); ... }` is
// handled, and a named binding left unused is critic territory (precision >
// recall), as in empty-catch.
import { closingBrace, inTestModule, lineAt, RUST_TEST_PATH_RE, stripRust } from './rust.mjs';

const ARM_RE = /\bErr\s*\(\s*_\s*\)\s*=>\s*/g;
// What the arm answers with, once braces, `return` and `;` are peeled off:
// nothing, or an empty value that the caller cannot tell from real empty data.
// `None`, `false`, numbers and `continue` stay out: in tokio, serde_json and
// reqwest they were deliberate control flow (a parser's `return None`, a
// predicate's `false`), never a hidden failure.
const QUIET_RE = /^(?:|""|\(\s*\)|vec!\[\s*\]|(?:[A-Z][\w]*(?:::<[^>]*>)?::)?(?:new|default)\(\s*\))$/;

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
    const isTest = inTestModule(stripped);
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
      const answer = expr.replace(/^return\s+/, '').trim().replace(/^"\s*"$/, '""');
      if (!QUIET_RE.test(answer)) continue;
      violations.push({
        line: lineAt(stripped, at),
        message: `\`Err(_)\` answers with ${answer ? `\`${answer}\`` : 'nothing'} — the failure reads as "no data"; return the error with \`?\`, or log it (\`Err(e) => { tracing::warn!(...); ... }\`) and say why the default is right`,
      });
    }
    return violations;
  },
};
