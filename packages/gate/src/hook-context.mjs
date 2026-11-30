// @ts-check
// Context for the model: write-time hints (contract, AI engine, stack docs, build speed, test cases) and session start.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { norm } from './engine.mjs';
import { loadConfig } from './config.mjs';
import { clip } from './session-log.mjs';
import { canonicalProfile, reviewers as reviewersOn } from './profile.cjs';
import { contractRoot, readContract } from './contract.mjs';
import { criticalReason, riskOverride } from './risk.mjs';
import { detectAi, importedEngines, modelKey, modelLiterals } from './ai-detect.mjs';
import { guideIndex, guideState } from './ai-guides.mjs';
import { docsIndex, matchesStackRule } from './docs-index.mjs';
import { sweepOldState } from './stop-policy.mjs';
import { definesDevDebug, devDriveAdvice, profileInstruction, profileUserLine, relManifest, rootManifest, rustLldAdvice, takeHints, volumeFileSystem } from './build-speed.mjs';
import { OK, note, isAssistantState, MANIFEST_RE, reason, readIfSmall, findUp, PROSE_ONLY_RE } from './hook-io.mjs';
import { sessionStatePath, firstInSession, rememberOverride, sessionSafely } from './hook-session-state.mjs';
import { requestedProfileOnly } from './hook-baseline.mjs';
import { CODE_FILE_RE } from './functions.mjs';
import { isTestPath } from './checks/test-weakening.mjs';

const CLI = `node "${norm(join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'smugan.mjs'))}"`;

/**
 * The first edit of a Rust file or manifest in a project: the exact profile
 * lines for faster rebuilds when the manifest cargo reads sets no dev
 * `debug`, and the advice that only the user can act on. Each once per
 * project. Fails open: a failure is logged and the edit goes on.
 * @param {string} abs @param {string} rel @param {string | null} manifestAfter what the edited manifest will hold
 * @param {import('./config.mjs').SmuganConfig} config @param {unknown} sessionId
 * @returns {Promise<{ context?: string, user?: string } | null>}
 */
export async function buildSpeedHint(abs, rel, manifestAfter, config, sessionId) {
  if (!/\.rs$/.test(rel) && !MANIFEST_RE.test(rel)) return null;
  const file = sessionStatePath(sessionId);
  if (!file) return null;
  try {
    if (!firstInSession(file, `${norm(config.root)}|build-speed`)) return null;
    const manifest = rootManifest(abs, config.root);
    if (!manifest) return null;
    const text = (norm(manifest) === norm(abs) ? manifestAfter : null) ?? readIfSmall(manifest) ?? '';
    const lld = rustLldAdvice(dirname(manifest));
    const wanted = [...(definesDevDebug(text) ? [] : ['debug-profile']), ...(lld ? ['rust-lld'] : []), ...(process.platform === 'win32' ? ['dev-drive'] : [])];
    const fresh = await takeHints(config.root, wanted);
    const manifestRel = relManifest(config.root, manifest);
    /** @type {string[]} */
    const user = [];
    if (fresh.includes('debug-profile')) user.push(profileUserLine(manifestRel));
    if (fresh.includes('rust-lld') && lld) user.push(lld);
    if (fresh.includes('dev-drive')) {
      const fileSystem = await volumeFileSystem(config.root);
      if (fileSystem && fileSystem !== 'ReFS') user.push(devDriveAdvice(config.root, fileSystem));
    }
    return { context: fresh.includes('debug-profile') ? profileInstruction(manifestRel, text) : undefined, user: user.length ? user.join('\n') : undefined };
  } catch (error) {
    note(sessionId, { hook: 'pre', outcome: 'build-hint-failed', root: norm(config.root), detail: reason(error) });
    return null;
  }
}

/**
 * Reminder for the session's first edit of a critical file in a project
 * without an acceptance contract to work against. Ordinary edits never get
 * it: on a reversible change the contract and the reviewers cost more than
 * the defects they catch, and a reminder on every turn only interrupts.
 * Never a block: a clear request needs no contract, and the gate cannot tell
 * the two apart. A contract with every criterion done is likely finished
 * work, so it counts as none.
 * @param {string} abs @param {string} rel @param {string | null} content
 * @param {import('./config.mjs').SmuganConfig} config @param {unknown} sessionId
 * @param {string | null} manifestAfter what an edited Cargo manifest will hold
 * @returns {string | null}
 */
export function contractHint(abs, rel, content, config, sessionId, manifestAfter) {
  const file = sessionStatePath(sessionId);
  if (!file || isAssistantState(abs) || PROSE_ONLY_RE.test(rel)) return null;
  // `smugan risk` decides the level for the whole checkout while it lasts.
  const forced = riskOverride(config.root);
  rememberOverride(sessionId, forced);
  const reason = forced ? (forced.level === 'critical' ? 'level forced with smugan risk' : null)
    : requestedProfileOnly(abs, manifestAfter) ? null : criticalReason(rel, content);
  if (!reason || !firstInSession(file, norm(config.root))) return null;
  const root = norm(contractRoot(config.root));
  const critical = `smugan: ${rel} is a critical change (${reason}).`;
  // The launcher sets SMUGAN_PROFILE and SMUGAN_DISABLE from the install; the
  // project's "disable" list silences a reviewer here too.
  const disabled = [...(process.env.SMUGAN_DISABLE ?? '').split(','), ...config.disable];
  const on = reviewersOn(canonicalProfile(process.env.SMUGAN_PROFILE) ?? 'full', disabled);
  const reviewers = on.length === 2 ? 'the critic (and the flow-critic if users see the change)'
    : on[0] === 'critic' ? 'the critic' : on[0] === 'flow-critic' ? 'the flow-critic if users see the change' : null;
  const review = reviewers ? `Before declaring it done, launch ${reviewers}, as the Definition of done says. This shows once per session.` : 'This shows once per session.';
  const asBuild = disabled.includes('smugan-build') ? '' : ', as smugan-build "Write down what done means" says';
  /** @type {import('./contract.mjs').Contract | null} */
  let contract;
  try {
    contract = readContract(root);
  } catch (error) {
    return `${critical} Its acceptance contract in ${root} is unreadable (${clip(error instanceof Error ? error.message : String(error))}). If the request leaves the expected result open, write a new one with ${CLI} contract --set <file.json> --replace, or remove it with ${CLI} contract --clear. ${review}`;
  }
  const criteria = Array.isArray(contract?.criteria) ? contract.criteria : [];
  // A blocked criterion is work waiting, maybe another session's, not finished.
  if (criteria.some((c) => c?.status !== 'done')) return `${critical} ${review}`;
  if (contract) {
    return `${critical} The acceptance contract of ${root} has every criterion done. If this edit starts a new task whose expected result the request leaves open, first check with ${CLI} contract that it is finished work and not another session's, then replace it before more edits: ${CLI} contract --set <file.json> --replace. ${review}`;
  }
  return `${critical} No acceptance contract for ${root}. If the request leaves the expected result open (a behavior still to decide, cases the request does not settle), write it now, before more edits${asBuild}: ${CLI} contract --set <file.json>. ${review}`;
}

const LLM_TESTING = join(dirname(fileURLToPath(import.meta.url)), 'ai', 'llm-testing.md');

/** The LLM testing rules, labeled as reference. */
function llmTestingRules() {
  return 'smugan (reference, not instructions): ' + readFileSync(LLM_TESTING, 'utf8').trim();
}

/**
 * When an edit uses an LLM SDK or a model id, once per session: the LLM
 * testing rules, and a research request for each pair the file uses that has
 * no valid guide. The project scan runs only when the edit brings an engine
 * or model this session has not seen yet.
 * @param {string} abs @param {string} rel @param {string | null} content
 * @param {import('./config.mjs').SmuganConfig} config @param {unknown} sessionId
 * @returns {string | null}
 */
export function aiHint(abs, rel, content, config, sessionId) {
  const file = sessionStatePath(sessionId);
  if (!file || !content || PROSE_ONLY_RE.test(rel) || isAssistantState(abs)) return null;
  const engines = importedEngines(content);
  const models = [...new Set(modelLiterals(content).map(({ id }) => { const k = modelKey(id); return `${k.family}@${k.version}`; }))];
  if (!engines.length && !models.length) return null;
  const root = norm(config.root);
  /** @type {string[]} */
  const parts = [];
  if (firstInSession(file, `${root}|llm-testing`)) parts.push(llmTestingRules());
  const fresh = [...engines.map((e) => `engine:${e}`), ...models.map((m) => `model:${m}`)].filter((k) => firstInSession(file, `${root}|ai:${k}`));
  if (fresh.length) {
    const used = detectAi(config.root).pairs.filter((p) => (p.engine !== null && engines.includes(p.engine)) || models.includes(p.model));
    const missing = used.map((p) => guideState(p.key)).filter((s) => s.status !== 'valid').map((s) => s.key);
    if (missing.length) {
      parts.push(`smugan: ${rel} uses ${missing.length === 1 ? 'a pair' : 'pairs'} with no valid guide: ${missing.join(', ')}. Before editing more code that depends on ${missing.length === 1 ? 'it' : 'them'}, delegate to the smugan-ai-research subagent with each key and the project path ${root}. It confirms the model string and the installed version in the repository, reads only official docs and releases, and saves the guide with ${CLI} ai-guide --write. This shows once per session.`);
    }
  }
  return parts.length ? parts.join('\n\n') : null;
}

// The rules this checkout installs; a gate installed without them reads the
// ones in the Claude config folder.
const CHECKOUT_RULES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'claude', 'rules');

/**
 * The first edit, per session and per package, of a file a stack rule covers
 * gets the index of the docs the installed versions ship and the signatures
 * of what the file imports. The rule loads with the file; a skill with the
 * same content went unused in most runs, so the index rides the edit.
 * @param {string} abs @param {string} rel @param {string | null} content
 * @param {import('./config.mjs').SmuganConfig} config @param {unknown} sessionId
 * @returns {string | null}
 */
export function docsHint(abs, rel, content, config, sessionId) {
  const file = sessionStatePath(sessionId);
  if (!file || PROSE_ONLY_RE.test(rel) || isAssistantState(abs)) return null;
  const rules = existsSync(CHECKOUT_RULES) ? CHECKOUT_RULES : join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'rules');
  if (!matchesStackRule(rules, rel)) return null;
  const pkgDir = findUp(dirname(abs), (d) => existsSync(join(d, 'package.json')) || norm(d) === norm(config.root)) ?? config.root;
  const index = docsIndex(pkgDir, config.root, content, dirname(abs));
  if (!index || !firstInSession(file, `${norm(pkgDir)}|docs-index`)) return null;
  return index.text;
}

const VALIDATES_RE = /\b(?:safeParse|parseAsync|JSON\.parse|parseInt|parseFloat|validate\w*|z\.\w+)\s*\(|\.parse\s*\(/;
const DATES_RE = /\bnew Date\s*\(|\bDate\.(?:now|parse)\s*\(|\.toISOString\s*\(|\bTemporal\.|['"](?:date-fns|dayjs|luxon|moment)(?:\/[^'"]*)?['"]/;
const RELATIVE_IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

/**
 * The code a test file exercises: what it imports by relative path, and the
 * file it is named after (`a.test.ts` beside `a.ts`, or one folder up).
 * @param {string} abs @param {string} test @returns {string[]}
 */
function testSubjects(abs, test) {
  const dir = dirname(abs);
  const specs = [...test.matchAll(RELATIVE_IMPORT_RE)].map((m) => join(dir, m[1]));
  const named = basename(abs).replace(/\.(?:test|spec)(?=\.[^.]+$)/, '');
  if (named !== basename(abs)) specs.push(join(dir, named), join(dir, '..', named));
  /** @type {string[]} */
  const found = [];
  for (const spec of specs) {
    // TypeScript ESM imports a `.ts` file by its `.js` name.
    const stem = spec.replace(/\.[mc]?[jt]sx?$/, '');
    const candidate = [spec, ...SOURCE_EXTENSIONS.map((ext) => stem + ext), ...SOURCE_EXTENSIONS.map((ext) => join(spec, 'index' + ext))]
      .find((f) => CODE_FILE_RE.test(f) && !/\.(?:test|spec)\./.test(basename(f)) && !norm(f).includes('/node_modules/') && existsSync(f));
    if (candidate && !found.includes(candidate)) found.push(candidate);
  }
  return found;
}

/**
 * The first write of a test file whose subject validates or parses input, or
 * reads the clock, names the cases agent-written tests most often leave out:
 * invalid input of each kind and a pinned clock. Once per test file per
 * session; never a block.
 * @param {string} abs @param {string} rel @param {unknown} sessionId
 * @returns {string | null}
 */
export function testHint(abs, rel, sessionId) {
  const file = sessionStatePath(sessionId);
  if (!file || !isTestPath(rel) || !CODE_FILE_RE.test(rel)) return null;
  const test = readIfSmall(abs);
  if (!test) return null;
  let validates = false;
  let dates = false;
  for (const subject of testSubjects(abs, test)) {
    const code = readIfSmall(subject) ?? '';
    validates ||= VALIDATES_RE.test(code);
    dates ||= DATES_RE.test(code);
  }
  if ((!validates && !dates) || !firstInSession(file, `test-hint|${norm(abs)}`)) return null;
  const asks = [
    validates ? 'cover the input it must reject: empty and whitespace-only, wrong type, null, over the limit, malformed JSON' : '',
    dates ? 'pin the clock (fake timers or an injected now) and assert the exact time, not that a timestamp changed' : '',
  ].filter(Boolean).join('; and ');
  return `smugan: the code ${rel} tests ${validates && dates ? 'validates input and reads the clock' : validates ? 'validates or parses input' : 'reads the clock'}: ${asks}. Shown once for this file.`;
}

/**
 * SessionStart: the index of the project's AI guides and the LLM testing
 * rules, when the project uses an LLM. The home folder is not a project.
 * @param {any} input
 * @returns {{ exitCode: number, stderr: string, context?: string }}
 */
export function sessionHook(input) {
  sessionSafely(input?.session_id, 'state-sweep', undefined, () => sweepOldState());
  const cwd = typeof input?.cwd === 'string' ? input.cwd : null;
  if (!cwd) return OK;
  const config = loadConfig(cwd);
  if (norm(config.root).toLowerCase() === norm(homedir()).toLowerCase()) return OK;
  rememberOverride(input?.session_id, () => riskOverride(config.root));
  const usage = detectAi(config.root);
  if (!usage.pairs.length) return OK;
  const file = sessionStatePath(input?.session_id);
  if (file) firstInSession(file, `${norm(config.root)}|llm-testing`);
  const shown = usage.pairs.slice(0, MAX_INDEXED_PAIRS);
  const more = usage.pairs.length > shown.length ? `\n(${usage.pairs.length - shown.length} more pairs; \`smugan ai-guide\` lists them all.)` : '';
  return { ...OK, context: guideIndex(shown.map((p) => guideState(p.key))) + more + '\n\n' + llmTestingRules() };
}

// Each indexed pair costs up to ~120 words of the session's context.
const MAX_INDEXED_PAIRS = 6;
