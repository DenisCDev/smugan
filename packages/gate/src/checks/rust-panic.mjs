// @ts-check
// A new way for production Rust to panic without saying why. Cloudflare's
// global outage of 18 Nov 2025 was a `Result::unwrap()` in a new proxy, on a
// config file over a limit nobody had written down; Google Cloud's of 12 Jun
// 2025 was a new feature that "did not have appropriate error handling". Both
// were new code, and the gate only judges what a write adds, so existing
// unwraps never block. `.expect("...")` passes: it states the invariant, which is what a
// reviewer needs. `todo!()`/`unimplemented!()` compile and panic only when the
// path runs, the shape of a feature left unwired.
import { inTestModule, lineAt, RUST_TEST_PATH_RE, stripRust } from './rust.mjs';

const PATTERNS = [
  {
    // A lock's unwrap panics only on a poisoned lock, after another thread
    // already panicked holding it: the idiom, not a hidden failure.
    re: /(?<!\.\s*(?:lock|read|write)\(\s*\)\s*)\.unwrap\(\s*\)/g,
    message: '`.unwrap()` panics with no reason when this fails — return the error with `?`, handle it, or use `.expect("why this cannot fail")` so the invariant is written down',
  },
  {
    re: /\b(?:todo|unimplemented)!\s*\(/g,
    message: 'stub that compiles and panics when the path runs — implement it, or return an error the caller handles',
  },
];

export default {
  name: 'rust-panic',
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
    for (const { re, message } of PATTERNS) {
      for (const m of stripped.matchAll(re)) {
        const at = /** @type {number} */ (m.index);
        if (!isTest(at)) violations.push({ line: lineAt(stripped, at), message });
      }
    }
    return violations;
  },
};
