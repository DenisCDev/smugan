// @ts-check
// What the Rust checks share: stripping that knows lifetimes, the paths that
// hold only tests, and the spans of inline #[cfg(test)] modules.
import { stripCode } from '../strip.mjs';

// Test modules also live as their own files next to the code (`src/http/tests.rs`,
// declared by `#[cfg(test)] mod tests;` in the parent, or deno's `tests_full.rs`).
export const RUST_TEST_PATH_RE = /(^|\/)(tests|benches|examples)\/|(?:^|\/|_)tests?\.rs$|(?:^|\/)tests?_\w+\.rs$|(^|\/)build\.rs$/;

// One left-to-right pass, so each token is read where it starts and never
// inside another (`"use r"` is a string, not the start of a raw one). Groups:
// 1 comment, 2-3 raw string, 4 string, 5 lifetime; char and byte literals
// follow without a group of their own.
const RUST_TOKEN_RE = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(\b[bc]?r(#*)"[\s\S]*?"\3)|((?:\b[bc])?"(?:[^"\\]|\\[\s\S])*")|('[A-Za-z_]\w*\b(?!'))|(?:\bb)?'(?:[^'\\\n]|\\(?:x[0-9A-Fa-f]{2}|u\{[0-9A-Fa-f]{1,6}\}|[^\n]))'/gu;

/**
 * Hands the JS stripper only what it reads the same way in Rust. It would take
 * a lifetime ('a) or a byte literal (b'{') for an apostrophe followed by a
 * string, end a string at its first line break, and read the quotes and braces
 * of a raw string (`r#"{"a":1}"#`) as code. Comments and one-line strings stay
 * for it to blank; a one-line string keeps its quotes, which swallowed-error
 * reads (`Err(_) => ""`). Any other literal leaves a `0` in its place: still a
 * value, so `Err(_) => '?'` does not read as an arm that answers nothing.
 * @param {string} code
 */
export function stripRust(code) {
  const blank = (/** @type {string} */ m) => m.replace(/[^\n]/g, ' ');
  return stripCode(code.replace(/\r\n/g, '\n').replace(RUST_TOKEN_RE, (m, comment, raw, hashes, str, lifetime) => {
    if (comment || (str && !str.includes('\n'))) return m;
    if (lifetime) return blank(m);
    // An empty raw string (`r#""#`) is still the empty value swallowed-error flags.
    if (raw && raw.endsWith(`r${hashes}""${hashes}`)) return `""${blank(m.slice(2))}`;
    return `0${blank(m.slice(1))}`;
  }));
}

/** Index of the `}` closing the `{` at `open`, or the end of the text. @param {string} s @param {number} open */
export function closingBrace(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) return i;
  }
  return s.length;
}

/**
 * Whether an offset sits inside an inline #[cfg(test)] module. A
 * `#[cfg(test)] mod tests;` or `use` near the top says nothing about the rest.
 * @param {string} stripped @returns {(at: number) => boolean}
 */
export function inTestModule(stripped) {
  /** @type {[number, number][]} */
  const spans = [];
  for (const t of stripped.matchAll(/#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/g)) {
    const open = /** @type {number} */ (t.index) + t[0].length - 1;
    spans.push([open, closingBrace(stripped, open)]);
  }
  return (at) => spans.some(([from, to]) => at > from && at < to);
}

/** @param {string} stripped @param {number} at */
export const lineAt = (stripped, at) => stripped.slice(0, at).split('\n').length;
