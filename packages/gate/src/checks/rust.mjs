// @ts-check
// What the Rust checks share: stripping that knows lifetimes, the paths that
// hold only tests, and the spans of inline #[cfg(test)] modules.
import { stripCode } from '../strip.mjs';

// Test modules also live as their own files next to the code (`src/http/tests.rs`,
// declared by `#[cfg(test)] mod tests;` in the parent, or deno's `tests_full.rs`).
export const RUST_TEST_PATH_RE = /(^|\/)(tests|benches|examples)\/|(?:^|\/|_)tests?\.rs$|(?:^|\/)tests?_\w+\.rs$|(^|\/)build\.rs$/;

/**
 * Lifetimes ('a) are not char literals; the JS stripper would read one as the
 * start of a string and blank real code up to the next quote.
 * @param {string} code
 */
export function stripRust(code) {
  const blank = (/** @type {string} */ m) => m.replace(/[^\n]/g, ' ');
  return stripCode(code.replace(/\r\n/g, '\n')
    // Raw strings (`r#"{"a":1}"#`) have no escapes, and their quotes and
    // braces would read as code to the JS stripper.
    .replace(/\bb?r(#*)"[\s\S]*?"\1/g, blank)
    .replace(/'([A-Za-z_]\w*)\b(?!')/g, blank));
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
