// @ts-check
// What the Rust checks share: stripping that knows lifetimes, the paths that
// hold only tests, and the spans of inline items compiled only for tests.
import { stripCode } from '../strip.mjs';

// Test modules also live as their own files next to the code (`src/http/tests.rs`,
// declared by `#[cfg(test)] mod tests;` in the parent, or deno's `tests_full.rs`).
export const RUST_TEST_PATH_RE = /(^|\/)(tests|benches|examples)\/|(?:^|\/|_)tests?\.rs$|(?:^|\/)tests?_\w+\.rs$|(^|\/)build\.rs$/;

// One left-to-right pass, so each token is read where it starts and never
// inside another (`"use r"` is a string, not the start of a raw one). Groups:
// 1 line comment, 2 block comment opener, 3-4 raw string, 5 string, 6
// lifetime; char and byte literals follow without a group of their own.
const RUST_TOKEN_RE = /(\/\/[^\n]*)|(\/\*)|(\b[bc]?r(#*)"[\s\S]*?"\4)|((?:\b[bc])?"(?:[^"\\]|\\[\s\S])*")|('[A-Za-z_]\w*\b(?!'))|(?:\bb)?'(?:[^'\\\n]|\\(?:x[0-9A-Fa-f]{2}|u\{[0-9A-Fa-f]{1,6}\}|[^\n]))'/gu;

/**
 * Hands the JS stripper only what it reads the same way in Rust. It would take
 * a lifetime ('a) or a byte literal (b'{') for an apostrophe followed by a
 * string, end a string at its first line break, and read the quotes and braces
 * of a raw string (`r#"{"a":1}"#`) as code. It would also end a block comment
 * at the first closer, while Rust block comments nest, so code commented out
 * with a comment inside came back as code. Line comments stay for it to blank,
 * and an empty string stays as is, the empty value swallowed-error reads
 * (`Err(_) => ""`). Any other literal leaves a `0` in its place: still a
 * value, so `Err(_) => "unknown"` or `'?'` does not read as an arm that
 * answers nothing or nothing but `""`.
 * @param {string} code
 */
export function stripRust(code) {
  const src = code.replace(/\r\n/g, '\n');
  const blank = (/** @type {string} */ m) => m.replace(/[^\n]/g, ' ');
  let out = '';
  let done = 0;
  RUST_TOKEN_RE.lastIndex = 0;
  for (let m; (m = RUST_TOKEN_RE.exec(src)); ) {
    const [tok, lineComment, block, raw, hashes, str, lifetime] = m;
    let end = m.index + tok.length;
    let kept = tok;
    if (block) {
      end = blockCommentEnd(src, m.index);
      kept = blank(src.slice(m.index, end));
      RUST_TOKEN_RE.lastIndex = end;
    } else if (lifetime) {
      kept = blank(tok);
    } else if (raw && raw.endsWith(`r${hashes}""${hashes}`)) {
      // An empty raw string (`r#""#`) is still the empty value swallowed-error flags.
      kept = `""${blank(tok.slice(2))}`;
    } else if (!lineComment && !(str && /^[bc]?""$/.test(str))) {
      kept = `0${blank(tok.slice(1))}`;
    }
    out += src.slice(done, m.index) + kept;
    done = end;
  }
  return stripCode(out + src.slice(done));
}

/** Index just past the end of the block comment opened at `start`, counting nested ones. @param {string} s @param {number} start */
function blockCommentEnd(s, start) {
  let depth = 0;
  for (let i = start; i < s.length - 1; i++) {
    if (s[i] === '/' && s[i + 1] === '*') {
      depth++;
      i++;
    } else if (s[i] === '*' && s[i + 1] === '/') {
      i++;
      if (--depth === 0) return i + 1;
    }
  }
  return s.length;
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

// An item with a body: a module, a function, an impl block or a macro_rules!.
// A signature never crosses a `}`: in a macro template (`fn t() $body`) the
// next `{` belongs to the production item after the macro. A name can be a
// metavariable (`fn $name()`), as in macros that generate one test per case.
const ITEM_RE = /((?:#\[[^\]]*\]\s*)+)(?:pub(?:\([^)]*\))?\s+)?(?:mod\s+\$?\w+|(?:(?:const|async|unsafe)\s+)*fn\s+\$?\w+[^{;}]*|(?:unsafe\s+)?impl\b[^{;}]*|macro_rules!\s*\w+)\s*\{/g;
// `#[test]`, `#[tokio::test]`, `#[tokio::test(flavor = "multi_thread")]`.
const TEST_ATTR_RE = /#\[\s*(?:\w+\s*::\s*)*test\s*(?:\(|\])/;

/**
 * Whether an offset sits inside an item compiled only for tests: a module,
 * function, impl block or macro under `#[cfg(test)]` or `#[cfg(all(test, ...))]`
 * such as `all(test, not(miri))`, or a `#[test]` function. Test helpers often
 * sit next to the code they build (`#[cfg(test)] fn new_for_test()`,
 * `#[cfg(test)] impl Arbitrary for T`), and a `#[test]` can sit in a module
 * that fuzzing builds also compile (`#[cfg(any(test, fuzzing))]`).
 * A `#[cfg(test)] mod tests;` or `use` near the top says nothing about the rest.
 * @param {string} stripped @returns {(at: number) => boolean}
 */
export function inTestCode(stripped) {
  /** @type {[number, number][]} */
  const spans = [];
  for (const t of stripped.matchAll(ITEM_RE)) {
    // Stacked attributes all have to hold, so one cfg that needs `test` is enough.
    const testOnly = TEST_ATTR_RE.test(t[1]) || [...t[1].matchAll(/#\[\s*cfg\s*\(([^\]]*)\)\s*\]/g)].some((c) => requiresTest(c[1]));
    if (!testOnly) continue;
    const open = /** @type {number} */ (t.index) + t[0].length - 1;
    spans.push([open, closingBrace(stripped, open)]);
  }
  return (at) => spans.some(([from, to]) => at > from && at < to);
}

/**
 * Whether a cfg predicate holds only in a test build. `any(test, x)` and
 * `not(...)` can also hold in a release build, so they stay production code.
 * @param {string} predicate @returns {boolean}
 */
function requiresTest(predicate) {
  const p = predicate.trim();
  if (p === 'test') return true;
  const all = /^all\s*\(([\s\S]*)\)$/.exec(p);
  return all !== null && topLevelArgs(all[1]).some(requiresTest);
}

/** The comma-separated arguments of a cfg list, nested lists kept whole. @param {string} s */
function topLevelArgs(s) {
  const args = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') depth--;
    else if (s[i] === ',' && depth === 0) {
      args.push(s.slice(from, i));
      from = i + 1;
    }
  }
  args.push(s.slice(from));
  return args;
}

/** @param {string} stripped @param {number} at */
export const lineAt = (stripped, at) => stripped.slice(0, at).split('\n').length;
