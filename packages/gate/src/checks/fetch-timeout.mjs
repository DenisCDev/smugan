// @ts-check
// A server-side `fetch(` with no deadline hangs the process: slow is worse
// than a fast error. Wrappers (`api.get()`, `client.fetch()`) and a `fetch`
// whose timeout lives in a variable are false negatives on purpose —
// precision over recall; the critic checklist owns the rest.
import { CODE_FILE_RE } from '../functions.mjs';
import { stripCode } from '../strip.mjs';

const EXCLUDED_PATH_RE = /(^|\/)(scripts?|tests?|__tests__|e2e|bin)\/|\.(test|spec)\.|\.config\./;
// `globalThis.fetch` is the platform fetch by another name. `self.fetch` is
// left out: `self` is also what code calls an alias of `this`.
const FETCH_RE = /(?<!\.)\b(?:globalThis\s*\.\s*)?fetch\s*\(/g;
const DIRECTIVE_RE = /^['"]use client['"]/;
const MEMBER_START_RE = /(?:^|[{;,])\s*(?:(?:export|default|declare|async|static|public|private|protected|abstract|override|readonly)\s+)*$/;

/**
 * True when the module directive is `"use client"`, ignoring leading comments
 * and blank lines (the Next.js compiler does the same).
 * @param {string} content
 */
export function isClientModule(content) {
  let s = content.replace(/^\uFEFF/, '');
  for (;;) {
    const trimmed = s.replace(/^\s+/, '');
    if (trimmed.startsWith('//')) {
      const nl = trimmed.indexOf('\n');
      s = nl === -1 ? '' : trimmed.slice(nl + 1);
      continue;
    }
    if (trimmed.startsWith('/*')) {
      const end = trimmed.indexOf('*/');
      s = end === -1 ? '' : trimmed.slice(end + 2);
      continue;
    }
    s = trimmed;
    break;
  }
  return DIRECTIVE_RE.test(s);
}

// Code that only runs in a browser, where a hung request blocks no server:
// React state hooks, a module that exports a React hook (`useAuth`) and a
// Pages Router page without server data functions. An App Router server
// component is async and uses none of these hooks, so it stays checked, and so
// does a server module that is merely named `useCases.ts`.
const CLIENT_HOOK_RE = /\buse(?:State|Effect|LayoutEffect|Reducer|Callback|Memo|Ref|SWR|SWRMutation|Query|Mutation|InfiniteQuery)\s*[(<]/;
const EXPORTS_HOOK_RE = /\bexport\s+(?:default\s+)?(?:async\s+)?function\s+use[A-Z]\w*\s*\(|\bexport\s+const\s+use[A-Z]\w*\s*=/;
// Only .jsx/.tsx: an Astro endpoint such as `src/pages/rss.xml.ts` runs on the server.
const PAGES_RE = /(?:^|\/)pages\/(?!api\/).*\.[jt]sx$/;
const SERVER_DATA_RE = /\b(?:getServerSideProps|getStaticProps|getStaticPaths|getInitialProps)\b/;
// electron-vite's renderer root: a Chromium window, whatever UI library it uses.
// Vike also has a `renderer/` folder, whose `+onRenderHtml.ts`, older
// `_default.page.server.ts` and a `server.ts` beside them run on the server.
const ELECTRON_RENDERER_RE = /(?:^|\/)src\/renderer\/(?:[^/]+\/)*(?!(?:[^/]*\.)?server\.)[^+/][^/]*$/;

/** @param {string} path @param {string} stripped */
function runsInBrowser(path, stripped) {
  // Nuxt/Nitro server utilities export `useX()` too, and run on the server.
  if (SERVER_DATA_RE.test(stripped) || /(?:^|\/)(?:server|api)\//.test(path)) return false;
  return CLIENT_HOOK_RE.test(stripped) || EXPORTS_HOOK_RE.test(stripped) || PAGES_RE.test(path) ||
    ELECTRON_RENDERER_RE.test(path);
}

/**
 * Options that reach the call from outside (`fetch(url, init)`, `{ ...init }`):
 * a name in a function's parameter list that no const/let/var redeclares. A
 * local `const opts = {…}` or an imported default is this code's own call and
 * stays checked.
 * @param {string} arg the second argument @param {string} stripped
 */
function callerOptions(arg, stripped) {
  const name = /^([A-Za-z_$][\w$]*)$/.exec(arg)?.[1] ?? /^\{\s*\.\.\.\s*([A-Za-z_$][\w$]*)\s*[,}]/.exec(arg)?.[1];
  if (!name) return false;
  const n = name.replace(/\$/g, '\\$');
  // `if (opts) {` and the like open a block too, but declare nothing.
  const parameter = new RegExp(`(?<!\\b(?:if|while|for|switch|catch|with)\\s*)\\([^()]*\\b${n}\\b[^()]*\\)\\s*(?::[^={;]+)?(?:=>|\\{)`).test(stripped);
  return parameter && !new RegExp(`\\b(?:const|let|var)\\s+(?:\\{[^}]*\\b)?${n}\\b`).test(stripped);
}

/** The second argument of a `(…)` call slice, trimmed, or '' without one. @param {string} call */
function secondArgument(call) {
  let depth = 0;
  for (let i = 0; i < call.length; i++) {
    const c = call[i];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 1) return call.slice(i + 1, call.length - 1).trim();
  }
  return '';
}

/**
 * Slice from the opening `(` of `fetch(` to its matching `)`.
 * @param {string} src
 * @param {number} openParen
 */
function callSlice(src, openParen) {
  let depth = 0;
  for (let i = openParen; i < src.length; i++) {
    const c = src[i];
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') {
      depth--;
      if (depth === 0) return src.slice(openParen, i + 1);
    }
  }
  return src.slice(openParen, Math.min(src.length, openParen + 400));
}

/**
 * `fetch(` that declares instead of calling: `function fetch(`, a method with
 * a body (`fetch(request) {`, the entry point Workers and Bun export) or a
 * signature where a member starts (`fetch(input: string): Promise<Response>`).
 * A call can also be followed by `:`, in a ternary, but there it does not open
 * a member with its type on the same line.
 * @param {string} src stripped code @param {number} at index of `fetch` @param {number} end index after the closing `)`
 */
function declaresFetch(src, at, end) {
  if (/\bfunction\s*\*?\s*$/.test(src.slice(Math.max(0, at - 24), at))) return true;
  const after = src.slice(end, end + 200);
  if (/^\s*\{/.test(after)) return true;
  return /^[ \t]*:[ \t]*\S/.test(after) && MEMBER_START_RE.test(src.slice(src.lastIndexOf('\n', at - 1) + 1, at));
}

/**
 * Property names of the 2nd-arg options object: `{ signal }` and `{ timeout: n }`
 * are read; the `timeout` in `{ body: JSON.stringify({ timeout: 1 }) }` is not.
 * @param {string} call
 * @returns {string[]}
 */
function optionKeys(call) {
  let depth = 0;
  let comma = -1;
  for (let i = 0; i < call.length; i++) {
    const c = call[i];
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') depth--;
    else if (c === ',' && depth === 1) {
      comma = i;
      break;
    }
  }
  if (comma < 0) return [];
  const rest = call.slice(comma + 1).trimStart();
  if (!rest.startsWith('{')) return [];
  /** @type {string[]} */
  const keys = [];
  depth = 0;
  let expectKey = true;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (c === '{' || c === '(' || c === '[') {
      depth++;
      if (c !== '{') expectKey = false;
      continue;
    }
    if (c === '}' || c === ')' || c === ']') {
      depth--;
      if (depth === 0) break;
      continue;
    }
    if (c === ',' && depth === 1) {
      expectKey = true;
      continue;
    }
    if (!expectKey || depth !== 1 || /\s/.test(c)) continue;
    const ident = /^[A-Za-z_$][\w$]*/.exec(rest.slice(i));
    if (!ident) {
      expectKey = false;
      continue;
    }
    keys.push(ident[0]);
    i += ident[0].length - 1;
    expectKey = false;
  }
  return keys;
}

// `timeout:` belongs to node-fetch 2 and ofetch's `$fetch`; the platform fetch
// (Node, undici, browsers, Next.js) ignores it and the call can still hang.
const FETCH_SOURCE_RES = [
  /\bimport\s+fetch\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\{[^}]*\bfetch\b[^}]*\}\s*from\s*['"]([^'"]+)['"]/g,
  /\bfetch\s*=\s*require\s*\(\s*['"]([^'"]+)['"]/g,
];

/**
 * True when `fetch` is bound to a library whose `timeout` option may be real.
 * The module name is read from the original text; the `fetch` binding must be
 * code in the stripped copy, so a commented-out import, or a `// fetch,` entry
 * inside a live one, binds nothing.
 * @param {string} content @param {string} stripped
 */
function libraryFetch(content, stripped) {
  return FETCH_SOURCE_RES.some((re) => [...content.matchAll(re)].some((m) =>
    m[1] !== 'undici' && stripped[m.index] !== ' ' && /\bfetch\b/.test(stripped.slice(m.index, m.index + m[0].length))));
}

// A `fetch` the file binds itself is its own function, not the platform's: a
// `const fetch = async () =>` that reads a config, a parameter typed as a
// loader (`fetch: (fields: string[]) => Promise<Row>`), an untyped
// `(fetch) =>` parameter or a wrapper imported from the project. A binding to
// a library (`require('node-fetch')`, `globalThis.fetch`) is still the network call.
const LOCAL_FETCH_RE = /\b(?:const|let|var)\s+fetch\s*(?::[^=;]+)?=(?!\s*(?:require\b|globalThis\b|window\b|self\b|\(?\s*await\s+import\b))|\bfunction\s*\*?\s*fetch\s*\(|(?:^|[(,])\s*fetch\s*\??\s*:\s*(?:\([^()]*\)\s*=>\s*(?:Promise\b|void\b|[A-Z])|typeof\b|[A-Z])|\(\s*fetch\s*(?:[,:][^()]*)?\)\s*(?::[^={;]+)?(?:=>|\{)/m;
const LOCAL_IMPORT_RE = /\bimport\s*(?:fetch\b|\{[^}]*\bfetch\b[^}]*\})\s*from\s*['"](?:\.|@\/|~\/)/g;

/** @param {string} content @param {string} stripped */
function localFetch(content, stripped) {
  return LOCAL_FETCH_RE.test(stripped) || [...content.matchAll(LOCAL_IMPORT_RE)].some((m) => stripped[m.index] !== ' ');
}

/**
 * Options built in the file that set their own signal:
 * `const init = { ...options, signal: controller.signal }; fetch(url, init)`.
 * @param {string} arg the second argument @param {string} stripped
 */
function localSignal(arg, stripped) {
  if (!/^[A-Za-z_$][\w$]*$/.test(arg)) return false;
  const decl = new RegExp(`\\b(?:const|let|var)\\s+${arg.replace(/\$/g, '\\$')}\\s*(?::[^=;]+)?=\\s*\\{`).exec(stripped);
  return decl !== null && optionKeys(`(x,${callSlice(stripped, decl.index + decl[0].length - 1)})`).includes('signal');
}

export default {
  name: 'fetch-timeout',
  /** @param {string} path */
  appliesTo(path) {
    return CODE_FILE_RE.test(path) && !EXCLUDED_PATH_RE.test(path);
  },
  /** @param {{ path: string, content: string }} ctx */
  run({ path, content }) {
    if (isClientModule(content)) return [];
    const stripped = stripCode(content);
    if (runsInBrowser(path, stripped) || localFetch(content, stripped)) return [];
    const library = libraryFetch(content, stripped);
    /** @type {{ line: number, message: string }[]} */
    const violations = [];
    let m;
    FETCH_RE.lastIndex = 0;
    while ((m = FETCH_RE.exec(stripped)) !== null) {
      const open = m.index + m[0].length - 1;
      const call = callSlice(stripped, open);
      if (declaresFetch(stripped, m.index, open + call.length)) continue;
      if (/\bAbortSignal\b|\bAbortController\b/.test(call)) continue;
      // A file next to the module (fonts for an OG image), not a peer that can hang.
      if (/^\(\s*new\s+URL\s*\([^]*\bimport\s*\.\s*meta\s*\.\s*url\b/.test(call)) continue;
      // Options the caller passed in may already carry its signal; the
      // deadline belongs to the caller then.
      if (callerOptions(secondArgument(call), stripped) || localSignal(secondArgument(call), stripped)) continue;
      const keys = optionKeys(call);
      if (keys.includes('signal')) continue;
      const timeout = keys.includes('timeout');
      if (timeout && (library || stripped[m.index - 1] === '$')) continue;
      violations.push({
        line: stripped.slice(0, m.index).split('\n').length,
        message: timeout
          ? 'fetch() ignores the timeout: option, so this call has no deadline — pass signal: AbortSignal.timeout(...) instead'
          : 'server fetch() has no deadline — pass AbortSignal.timeout(...) or signal: so a hang dies fast; ' +
            'a slow peer is worse than a fast error',
      });
    }
    return violations;
  },
};
