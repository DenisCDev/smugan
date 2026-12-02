// @ts-check
// A fixed wait in a test is either too short on a slow machine, and the test
// flakes, or too long everywhere else, and every run pays it. Waiting on an
// asynchronous event is the largest cause of flaky UI tests (Romano et al.,
// ICSE 2021: 45%). Caught: waitForTimeout and browser.pause, and sleep or a
// setTimeout used as a pause the text bounds at 1000 ms or more, through
// literals or a sum or product with names (`(IDLE_S + 5) * 1000`). A short
// pause inside a polling loop with a deadline is how a condition is waited
// for, and passes; a pause whose length or role the text does not show passes too.
import { CODE_FILE_RE } from '../functions.mjs';
import { stripCode } from '../strip.mjs';

const SCOPE_RE = /(?:^|\/)[^/]+\.(?:spec|test)\.[^/]+$|-e2e\.ts$|(?:^|\/)tests\/e2e\//;
const LONG_MS = 1000;
const CALL_RE = /(?:\bwaitForTimeout|\bbrowser\.pause|\bsleep|(?<![.\w$])setTimeout)\s*\(/g;
// What a loop or a polling helper shows when it has a deadline or a bound.
// A name that holds one (timeoutMs, maxAttempts), not a call such as waitForTimeout(.
const DEADLINE_RE = /Date\.now\s*\(|performance\.now\s*\(|\b(?:deadline|timeout|expires?|until|elapsed|attempts?|tries|retries|maxWait)\w*|[a-z](?:Deadline|Timeout|Attempts?|Tries|Retries|Elapsed)\w*(?!\w|\s*\()/i;
const POLL_HELPER_RE = /(?:expect\.poll|\bwaitFor\w*|\bwaitUntil|\bpoll\w*|\bretry\w*)\s*\(\s*(?:async\s*)?(?:\([^()]*\)|[\w$]+)\s*=>\s*$/;

/** @param {string} text */
function literalMs(text) {
  const t = text.trim();
  return /^\d[\d_]*(?:\.\d+)?(?:e\d+)?$/i.test(t) ? Number(t.replace(/_/g, '')) : null;
}

/**
 * The least length, in ms, that a pause argument made of literals, names,
 * `+`, `*` and parentheses can have, counting each name as 0: a duration and
 * its parts are not negative, so `(IDLE_SECONDS + 5) * 1000` is at least 5000.
 * Null when the text shows no positive bound or holds anything else.
 * @param {string} text @returns {{ ms: number, exact: boolean } | null}
 */
function leastMs(text) {
  const tokens = text.match(/\d[\d_]*(?:\.\d+)?(?:e\d+)?|[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*|\S/gi) ?? [];
  let at = 0;
  let exact = true;
  /** @returns {number | null} */
  const factor = () => {
    const t = tokens[at++];
    if (t === undefined) return null;
    if (/^\d/.test(t)) return Number(t.replace(/_/g, ''));
    if (/^[A-Za-z_$]/.test(t)) {
      exact = false;
      return 0;
    }
    if (t !== '(') return null;
    const inner = sum();
    return tokens[at++] === ')' ? inner : null;
  };
  /** @param {() => number | null} operand @param {string} op @param {(a: number, b: number) => number} fold */
  const chain = (operand, op, fold) => {
    let value = operand();
    while (value !== null && tokens[at] === op) {
      at++;
      const next = operand();
      value = next === null ? null : fold(value, next);
    }
    return value;
  };
  /** @returns {number | null} */
  const sum = () => chain(() => chain(factor, '*', (a, b) => a * b), '+', (a, b) => a + b);
  const ms = sum();
  if (ms === null || at !== tokens.length) return null;
  return exact || ms > 0 ? { ms, exact } : null;
}

/** The index of the bracket that closes the one at `open`, or -1. @param {string} s @param {number} open */
function closing(s, open) {
  const pairs = /** @type {Record<string, string>} */ ({ '(': ')', '{': '}', '[': ']' });
  const want = [pairs[s[open]]];
  for (let i = open + 1; i < s.length; i++) {
    const c = s[i];
    if (c in pairs) want.push(pairs[c]);
    else if (c === want[want.length - 1]) {
      want.pop();
      if (want.length === 0) return i;
    }
  }
  return -1;
}

/** The arguments of the call whose `(` is at `open`, split at top-level commas. @param {string} s @param {number} open */
function args(s, open) {
  const end = closing(s, open);
  if (end < 0) return null;
  const parts = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open + 1; i < end; i++) {
    if ('([{'.includes(s[i])) depth++;
    else if (')]}'.includes(s[i])) depth--;
    else if (s[i] === ',' && depth === 0) {
      parts.push(s.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(s.slice(from, end));
  return parts;
}

/**
 * The condition of the `while (…)` or `for (…)` header that ends at `k` (its
 * closing parenthesis), or null when `k` ends no loop header.
 * @param {string} s @param {number} k
 */
function loopCondition(s, k) {
  if (s[k] !== ')') return null;
  let depth = 0;
  let p = k;
  for (; p >= 0; p--) {
    if (s[p] === ')') depth++;
    else if (s[p] === '(' && --depth === 0) break;
  }
  return p > 0 && /\b(?:while|for)\s*$/.test(s.slice(Math.max(0, p - 10), p)) ? s.slice(p, k) : null;
}

/** The last index before `i` that is not white space. @param {string} s @param {number} i */
function previous(s, i) {
  let k = i - 1;
  while (k >= 0 && /\s/.test(s[k])) k--;
  return k;
}

/**
 * Whether the call at `at` waits for a condition: it sits in a loop whose
 * condition or body has a deadline or a bound, braced or not, or in the
 * callback of a polling helper (expect.poll, toPass, waitFor…).
 * @param {string} s @param {number} at
 */
function inPolling(s, at) {
  // `while (cond) await page.waitForTimeout(100);`
  const statement = /(?:\bawait\s+)?(?:[\w$]+\s*\.\s*)*$/.exec(s.slice(Math.max(0, at - 80), at));
  const bare = loopCondition(s, previous(s, at - (statement?.[0].length ?? 0)));
  if (bare !== null && DEADLINE_RE.test(bare)) return true;
  const stack = [];
  for (let i = 0; i < at; i++) {
    if (s[i] === '{') stack.push(i);
    else if (s[i] === '}') stack.pop();
  }
  return stack.some((brace) => {
    const end = closing(s, brace);
    const body = s.slice(brace, end < 0 ? s.length : end);
    const after = end < 0 ? '' : s.slice(end + 1, end + 200);
    const k = previous(s, brace);
    const before = s.slice(Math.max(0, k - 200), k + 1);
    if (POLL_HELPER_RE.test(before) || /^\s*\)\s*\.toPass\s*\(/.test(after)) return true;
    if (/\bdo$/.test(before)) return DEADLINE_RE.test(body + (/^\s*while\s*\(([^)]*)\)/.exec(after)?.[1] ?? ''));
    const condition = loopCondition(s, k);
    return condition !== null && DEADLINE_RE.test(condition + body);
  });
}

/**
 * How long the call at `index` pauses, when it is a pause: null when it is
 * not one (a setTimeout that schedules work) or when the text cannot say.
 * @param {string} s @param {number} index @param {number} open
 * @returns {{ kind: string, ms: number | null, exact?: boolean } | null}
 */
function pauseAt(s, index, open) {
  const name = s.slice(index, open).replace(/\s+/g, '');
  const list = args(s, open);
  if (!list) return null;
  // A helper's own definition (`function sleep(ms) {`, a method) pauses nobody.
  if (/\bfunction\s*\*?\s*$/.test(s.slice(Math.max(0, index - 20), index)) || /^\s*[{:]/.test(s.slice(closing(s, open) + 1, closing(s, open) + 20))) return null;
  /** @param {string} kind @param {string | undefined} arg */
  const pause = (kind, arg) => {
    const least = leastMs(arg ?? '');
    return { kind, ms: least?.ms ?? null, exact: least?.exact };
  };
  if (name === 'waitForTimeout' || name === 'browser.pause' || name === 'sleep') return pause(name, list[0]);
  // node:timers/promises: `await setTimeout(2000)`.
  if (literalMs(list[0] ?? '') !== null && /\bawait\s*$/.test(s.slice(Math.max(0, index - 20), index))) return pause('setTimeout', list[0]);
  // `new Promise((resolve) => setTimeout(resolve, 2000))`: the callback only resolves.
  const executor = /new\s+Promise\s*\(\s*(?:async\s*)?\(?\s*([\w$]+)[^()]*?\)?\s*=>\s*\{?\s*(?:return\s+)?$/.exec(s.slice(Math.max(0, index - 120), index));
  const callback = (list[0] ?? '').trim();
  if (executor && list.length >= 2 && (callback === executor[1] || new RegExp(`^\\(\\s*\\)\\s*=>\\s*${executor[1].replace(/\$/g, '\\$')}\\s*\\(\\s*\\)$`).test(callback))) {
    return pause('setTimeout', list[1]);
  }
  return null;
}

export default {
  name: 'fixed-wait',
  /** @param {string} path */
  appliesTo(path) {
    return CODE_FILE_RE.test(path) && SCOPE_RE.test(path);
  },
  /** @param {{ content: string }} ctx */
  run({ content }) {
    const s = stripCode(content);
    const lineOf = (/** @type {number} */ i) => s.slice(0, i).split('\n').length;
    /** @type {{ line: number, message: string }[]} */
    const found = [];
    for (const m of s.matchAll(CALL_RE)) {
      const index = /** @type {number} */ (m.index);
      const pause = pauseAt(s, index, index + m[0].length - 1);
      if (!pause) continue;
      const fixedApi = pause.kind === 'waitForTimeout' || pause.kind === 'browser.pause';
      const long = pause.ms !== null && pause.ms >= LONG_MS;
      const polling = inPolling(s, index);
      // In a polling loop only a long pause is dead time; elsewhere sleep and
      // setTimeout need their text to show they pause that long.
      if (polling ? !long : !fixedApi && !long) continue;
      const what = `${pause.kind}${pause.ms !== null ? ` of ${pause.exact ? '' : 'at least '}${pause.ms} ms` : ''}`;
      found.push({
        line: lineOf(index),
        message: polling
          ? `${what} between polls — poll every 100 to 500 ms inside the deadline: a long pause is dead time once the condition holds`
          : `fixed wait (${what}) in a test — wait for the condition instead: a locator or event (await expect(locator).toBeVisible(), page.waitForResponse) or polling with a deadline`,
      });
    }
    return found;
  },
};
