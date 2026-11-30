// @ts-check
// Project scripts the stop event runs: typecheck/test scripts, related vitest, the mutation check, cargo check.
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, relative } from 'node:path';
import { norm } from './engine.mjs';
import { CODE_FILE_RE } from './functions.mjs';
import { stopTree } from './stop-policy.mjs';
import { reason, readIfSmall, findUp, tail, runNode } from './hook-io.mjs';
import { tscProgram } from './hook-typecheck.mjs';
import { changedLines, MIN_MUTATION_MS, mutationCandidates, mutationKey, runMutations } from './mutation.mjs';
import { firstInSession, readSession, sessionStatePath } from './hook-session-state.mjs';
import { runInBudget } from './stop-background.mjs';
import { TEST_PATH_RE } from './checks/test-weakening.mjs';

/** @param {string} root @returns {Record<string, string>} */
function readScripts(root) {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  } catch {
    return {};
  }
}

/** @param {string} root */
export function packageManager(root) {
  // Under npm, a bun project's scripts ran through cmd.exe on Windows, which
  // passes single quotes through: "bun run --parallel 'typecheck:*'" matched no
  // script and held every turn of a green project, until agents learned to
  // dismiss the hold, and with it a real failure.
  if (existsSync(join(root, 'bun.lock')) || existsSync(join(root, 'bun.lockb'))) return 'bun';
  if (existsSync(join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(root, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

/**
 * Runs a shell command (project scripts only), time-boxed, CI env.
 * @param {string} command @param {string} cwd @param {number} timeoutMs
 * @returns {Promise<{ status: number, output: string, timedOut: boolean, cleanupFailed: boolean }>}
 */
export function runShell(command, cwd, timeoutMs) {
  // A DoD child suite must run as if invoked fresh: when the hook itself runs
  // under node:test (the gate's and the adapters' own suites do), an inherited
  // NODE_TEST_CONTEXT makes a `node --test` project skip every file and exit 0
  // — a false green.
  /** @type {Record<string, string | undefined>} */
  const env = { ...process.env, CI: '1' };
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolveResult) => {
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let cleanupFailed = false;
    const captureLimit = 64 * 1024;
    // Keep draining the pipes: a capture limit must not terminate the check.
    const child = spawn(command, {
      cwd, env, shell: true, windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    /** @param {number | null} code */
    const finish = (code) => {
      clearTimeout(timer);
      const note = truncated ? '\nsmugan: earlier output omitted by the capture limit.\n' : '';
      resolveResult({ status: code ?? 1, output: stdout + stderr + note, timedOut, cleanupFailed });
    };
    const timer = setTimeout(async () => {
      timedOut = true;
      try {
        // Judged by what survives, not by taskkill's exit code, which fails
        // whenever one process of the tree ended while it was being stopped.
        const left = child.pid ? await stopTree(child.pid) : null;
        if (left) {
          cleanupFailed = true;
          stderr += `\nsmugan: still running after the check was stopped: ${left}; result not verified.\n`;
        }
      } catch (error) {
        cleanupFailed = true;
        stderr += `\nsmugan: the check's process tree was not confirmed stopped (${reason(error)}); result not verified.\n`;
      } finally {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(1);
      }
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > captureLimit) {
        truncated = true;
        stdout = stdout.slice(-captureLimit);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > captureLimit) {
        truncated = true;
        stderr = stderr.slice(-captureLimit);
      }
    });
    child.on('error', (error) => {
      stderr += '\n' + error.message;
    });
    // Past the deadline the result waits for what stopping the tree found.
    child.on('close', (code) => { if (!timedOut) finish(code); });
  });
}

/**
 * One step the end of turn ran: its result, and whether it waited for cargo's
 * lock on the build folder.
 * @typedef {{ label: string, status: string, lockWait?: boolean }} RanStep
 */

/**
 * @param {string} label
 * @param {{ status: number, output: string, timedOut: boolean, cleanupFailed?: boolean }} result
 * @param {number} timeoutMs
 * @param {string[]} failures
 * @param {string[]} incomplete
 * @param {RanStep[]} ran
 * @param {{ lockWait?: boolean }} [extra]
 * @param {string} [cwd] where the command ran, for the packages it declares
 */
export function recordScriptResult(label, result, timeoutMs, failures, incomplete, ran, extra = {}, cwd) {
  const environment = result.status !== 0 && !result.timedOut ? environmentFailure(result.output, cwd) : null;
  if (environment) {
    // The command never reached the code: holding the turn on it only made
    // the agent re-run a check that could not run.
    incomplete.push(`${label}: not verified, ${environment}:\n${tail(result.output, 6)}`);
    ran.push({ label, status: 'unverified', ...extra });
  } else if (result.status !== 0 && !result.timedOut) {
    failures.push(label + ':\n' + tail(result.output));
    ran.push({ label, status: 'failed', ...extra });
  } else if (result.timedOut) {
    // A timeout is unverified, never a failure: holding the turn on it made
    // the agent run the same heavy check again.
    const survivors = result.cleanupFailed ? ' ' + (result.output.trim().split('\n').pop() ?? '') : '';
    incomplete.push(`${label}: ${timeoutMs} ms deadline exceeded; result not verified.${survivors}`);
    ran.push({ label, status: 'timeout', ...extra });
  } else {
    ran.push({ label, status: 'passed', ...extra });
  }
}

// Output of a command that failed before it checked anything: the script or
// the tool is missing, a package is not installed, the OS refused the start or
// held a file. Each names its reason for the incomplete-checks note.
/** @type {[RegExp, string][]} */
const ENVIRONMENT_FAILURES = [
  [/Missing script: |npm error missing script|ERR_PNPM_NO_SCRIPT|No scripts match|Couldn't find a script named|error: Script not found|Command "[^"\n]+" not found/i, 'the script does not exist in this package'],
  [/is not recognized as an internal or external command|(?:^|\n)(?:\/bin\/)?(?:sh|bash|zsh)(?:: line \d+)?: (?:\d+: )?[^\n:]+: (?:command )?not found/, 'the command is not installed or not on PATH'],
  [/\bspawn(?:Sync)?\b[^\n]*\b(?:ENOENT|EACCES|EPERM|UNKNOWN|E2BIG)\b/, 'the process could not be started'],
  [/\b(?:EBUSY|EPERM)\b[^\n]*(?:resource busy or locked|operation not permitted)/, 'the OS held or refused a file it needed'],
  // Playwright's and Puppeteer's launch errors. Only without a failure marker:
  // a runner's "N failed" may also count tests another browser failed for real.
  [/browserType\.launch: Executable doesn't exist at |Could not find (?:Chrome|Chromium|Firefox) \(ver\./, 'the browser the check drives is not installed'],
];
// What a check that ran and failed prints: a type error, an assertion, a
// failing test summary. Any of these keeps a failure a failure, whatever else
// the output says.
const REAL_FAILURE_RE = /\berror TS\d{4}\b|error\[E\d{4}\]|AssertionError|\bnot ok \d+|\bTests?\s+\d+ failed|\b\d+ (?:failed|failing)\b|\bFAIL\b|✗|×|Expected:|expect\(/;

const MISSING_PACKAGE_RE = /Cannot find package '((?:@[^/'\n]+\/)?[^/'\n]+)[^'\n]*' imported from/;

/**
 * Whether a package.json from `cwd` up declares `name`. @param {string | undefined} cwd @param {string} name
 */
function declares(cwd, name) {
  for (let dir = cwd, depth = 0; dir && depth < 6; dir = dirname(dir) === dir ? undefined : dirname(dir), depth++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some((field) => pkg?.[field] && typeof pkg[field] === 'object' && name in pkg[field])) return true;
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) throw error;
    }
  }
  return false;
}

/**
 * Why a failed command verified nothing, or null when it is a real failure.
 * A package that cannot be found is the environment only when the project
 * declares it: an import of an undeclared name is a bug in the code.
 * @param {string} output @param {string} [cwd] where the command ran
 */
export function environmentFailure(output, cwd) {
  if (REAL_FAILURE_RE.test(output)) return null;
  const missing = MISSING_PACKAGE_RE.exec(output);
  if (missing) return declares(cwd, missing[1]) ? `${missing[1]}, which the project declares, is not installed` : null;
  return ENVIRONMENT_FAILURES.find(([pattern]) => pattern.test(output))?.[1] ?? null;
}

/** @param {number} ms */
const seconds = (ms) => `${Math.round(ms / 1000)} s`;

/** @typedef {import('./stop-background.mjs').Budget & { total: number }} StopBudget `total`: the Stop's budget, for the notes. */

export const PENDING_MARK = 'goes on in the background';

/**
 * Runs one step through the Stop's budget. A step still running when the
 * budget ends is listed as pending, never as passed or failed: its result
 * comes with the next end of turn.
 * @param {StopBudget} budget
 * @param {import('./stop-background.mjs').Step} step
 * @param {string[]} incomplete @param {RanStep[]} ran
 */
export async function inBudget(budget, step, incomplete, ran) {
  const outcome = await runInBudget(budget, step);
  if ('result' in outcome) return outcome.result;
  if ('pending' in outcome) {
    incomplete.push(`${step.label}: still running after the ${seconds(budget.total)} end-of-turn budget; it ${PENDING_MARK} and its result comes with the next end of turn (\`smugan why\` shows it).`);
    ran.push({ label: step.label, status: 'background' });
  } else {
    incomplete.push(`${step.label}: not verified, its background process failed: ${outcome.crashed}.`);
    ran.push({ label: step.label, status: 'unverified' });
  }
  return null;
}

/**
 * Workspace root marker: pnpm-workspace.yaml or a "workspaces" field.
 * @param {string} root
 */
function isWorkspaceRoot(root) {
  if (existsSync(join(root, 'pnpm-workspace.yaml'))) return true;
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return Boolean(pkg.workspaces);
  } catch {
    return false;
  }
}

/**
 * Nearest enclosing package dir for each touched file, or null when any file
 * belongs to the root package itself — a root-level change is honestly
 * checked by the root suite.
 * @param {string} root @param {string[]} touched @returns {string[] | null}
 */
function touchedPackageDirs(root, touched) {
  const dirs = new Set();
  for (const file of touched) {
    if (!norm(file).startsWith(norm(root) + '/')) continue;
    const pkgDir = findUp(dirname(file), (d) => existsSync(join(d, 'package.json')));
    if (!pkgDir) continue;
    if (norm(pkgDir) === norm(root)) return null;
    dirs.add(pkgDir);
  }
  return [...dirs];
}

/** A real, runnable test script — not npm's "no test specified" scaffold. */
/** @param {Record<string, string>} scripts */
function hasTestScript(scripts) {
  return typeof scripts.test === 'string' && scripts.test.trim() !== '' && !/no test specified/i.test(scripts.test);
}

/** @param {string} root */
const vitestBin = (root) => join(root, 'node_modules', 'vitest', 'vitest.mjs');

/** Touched JS/TS files under root, as vitest `related` arguments. @param {string} root @param {string[]} touched */
function vitestRelated(root, touched) {
  return touched
    .filter((f) => CODE_FILE_RE.test(f) && norm(f).startsWith(norm(root) + '/'))
    .map((f) => norm(relative(root, f)));
}

/**
 * What the Stop would run in one root, decided before anything runs so that a
 * root with nothing to verify never takes a slot of MAX_SCRIPT_ROOTS.
 * @param {string} root @param {import('./config.mjs').StopConfig} stopCfg @param {string[]} touched
 * @param {unknown} [smokeSetting] the project's `checks["ui-smoke"]`
 */
export function scriptPlan(root, stopCfg, touched, smokeSetting = undefined) {
  const scripts = readScripts(root);
  const typecheck = stopCfg.typecheck === false ? undefined : ['typecheck', 'type-check'].find((s) => typeof scripts[s] === 'string');
  const tests = stopCfg.tests !== false && (existsSync(vitestBin(root)) ? vitestRelated(root, touched).length > 0 : hasTestScript(scripts));
  // No build here, even when asked for: a build shares the Stop's deadline
  // with typecheck and tests, and past that deadline the hook fails open, so
  // the turn waited and still nothing was verified. Builds belong to CI.
  const cargo = stopCfg.typecheck === false ? [] : cargoCrates(root, touched);
  return { scripts, typecheck, tests, cargo, smoke: uiSmoke(root, scripts, touched, smokeSetting) };
}

// Files whose change can move, hide or cover a control on screen.
const UI_FILE_RE = /\.(?:tsx|jsx|vue|svelte|css|scss|sass|less|html?)$/i;
export const SMOKE_SCRIPTS = ['smoke:ui', 'test:smoke'];

/** @typedef {{ label: string, command: string, cwd: string, script: boolean }} Smoke */

/**
 * The project's UI smoke commands, when the turn changed a UI file that is not
 * a test: `checks["ui-smoke"]` as a command run at the root, else, for each
 * such file, the first SMOKE_SCRIPTS script of the nearest package.json from
 * its folder up to the root that declares one, so a workspace package's own
 * smoke runs. `false` turns it off; a project that declares none pays nothing.
 * @param {string} root @param {Record<string, string>} scripts @param {string[]} touched @param {unknown} setting
 * @returns {Smoke[]}
 */
export function uiSmoke(root, scripts, touched, setting) {
  if (setting === false) return [];
  const ui = touched.filter((file) => {
    const rel = norm(relative(root, file));
    return !rel.startsWith('..') && UI_FILE_RE.test(rel) && !TEST_PATH_RE.test(rel);
  });
  if (ui.length === 0) return [];
  if (typeof setting === 'string' && setting.trim()) return [{ label: `ui-smoke (${setting.trim()})`, command: setting.trim(), cwd: root, script: false }];
  /** @type {Map<string, Smoke>} */
  const smokes = new Map();
  for (const file of ui) {
    for (let dir = dirname(file); ; dir = dirname(dir)) {
      const declared = norm(dir) === norm(root) ? scripts : readScripts(dir);
      const name = SMOKE_SCRIPTS.find((s) => typeof declared[s] === 'string' && declared[s].trim() !== '');
      if (name) {
        const where = norm(relative(root, dir));
        smokes.set(dir, { label: `ui-smoke (${where ? `${where} ` : ''}${name})`, command: `${packageManager(root)} run ${name}`, cwd: dir, script: true });
        break;
      }
      if (norm(dir) === norm(root) || dirname(dir) === dir) break;
    }
  }
  return [...smokes.values()];
}

/**
 * The crates whose Rust files or manifest the turn touched. No package.json
 * script compiles them, so without this a Rust change ended the turn with
 * nothing verified.
 * @param {string} root @param {string[]} touched
 */
export function cargoCrates(root, touched) {
  const crates = new Set();
  for (const file of touched) {
    if (!/\.rs$|(?:^|[\\/])Cargo\.toml$/.test(file) || !norm(file).startsWith(norm(root) + '/')) continue;
    const crate = findUp(dirname(file), (d) => existsSync(join(d, 'Cargo.toml')) || norm(d) === norm(root));
    if (crate && existsSync(join(crate, 'Cargo.toml'))) crates.add(crate);
  }
  return [...crates];
}

const MAX_CRATES = 2;
// Errors only: warnings leave the exit code at 0, so existing lint debt never
// holds a turn. --all-targets also compiles the tests, which a changed
// signature breaks as easily as it breaks a caller. Clippy when installed: as
// fast as check on a warm crate (0.9 s on a Tauri app), and its correctness
// lints are errors by default, the bugs a compile alone lets through. The
// package is named, so a workspace member does not compile its siblings, and
// the target folder is the one dev builds use. Without --quiet, which hides that
// cargo is waiting for another cargo's lock on the build folder; the status
// lines are dropped from what a failure reports.
/** @param {'check' | 'clippy'} tool @param {string | null} pkg */
const cargoCommand = (tool, pkg) => `cargo ${tool}${pkg ? ` -p ${pkg}` : ''} --all-targets --message-format short`;
const CARGO_STATUS_RE = /^ {0,12}(?:Blocking|Compiling|Checking|Finished|Fresh|Updating|Locking|Adding|Removing|Downloading|Downloaded|Documenting|Building|Packaging|Verifying|Unpacking)\s/;
const LOCK_WAIT_RE = /^ {0,12}Blocking waiting for file lock/m;

/** The `[package]` name of a crate's manifest, when it is a plain identifier. @param {string} crate */
function packageName(crate) {
  let inPackage = false;
  for (const raw of (readIfSmall(join(crate, 'Cargo.toml')) ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[\s*([^\]]+?)\s*\]/.exec(line);
    if (header) inPackage = header[1] === 'package';
    const name = inPackage ? /^name\s*=\s*["']([A-Za-z0-9_-]+)["']/.exec(line) : null;
    if (name) return name[1];
  }
  return null;
}

/** Whether `command --version` runs: a missing tool is an unverified check, not a failing one. @param {string} command @param {string} cwd */
export async function runnable(command, cwd) {
  const probe = await runShell(`${command} --version`, cwd, 10_000);
  return probe.status === 0 ? null : tail(probe.output, 3).trim() || `exit ${probe.status}`;
}

// What the Stop keeps for writing its verdict after the last check.
export const STOP_MARGIN_MS = 15_000;

/**
 * Runs after the root's typecheck and tests. A cold crate can take minutes;
 * past the Stop's budget it goes on in the background.
 * @param {string} root @param {string[]} crates @param {number} timeoutMs @param {StopBudget} budget
 * @param {string[]} failures @param {string[]} incomplete @param {RanStep[]} ran
 */
export async function cargoCheck(root, crates, timeoutMs, budget, failures, incomplete, ran) {
  const missing = await runnable('cargo', root);
  if (missing) {
    incomplete.push(`${norm(root)}: the turn changed Rust code and cargo did not run (${missing}); the crates were not compiled.`);
    ran.push({ label: 'typecheck (cargo check)', status: 'unverified' });
    return;
  }
  for (const crate of crates.slice(MAX_CRATES)) {
    incomplete.push(`${norm(relative(root, crate)) || '.'}: crate not compiled; the turn touched more than ${MAX_CRATES} crates.`);
  }
  const tool = (await runnable('cargo clippy', root)) ? 'check' : 'clippy';
  for (const crate of crates.slice(0, MAX_CRATES)) {
    const label = `typecheck (cargo ${tool}, ${norm(relative(root, crate)) || '.'})`;
    const result = await inBudget(budget, { root, key: label, label, fn: 'runShell', args: [cargoCommand(tool, packageName(crate)), crate, timeoutMs], timeoutMs }, incomplete, ran);
    if (result) recordCargo(label, result, timeoutMs, failures, incomplete, ran);
  }
}

/**
 * @param {string} label @param {{ status: number, output: string, timedOut: boolean, cleanupFailed?: boolean }} result @param {number} timeoutMs
 * @param {string[]} failures @param {string[]} incomplete @param {RanStep[]} ran
 */
export function recordCargo(label, result, timeoutMs, failures, incomplete, ran) {
  const lockWait = LOCK_WAIT_RE.test(result.output);
  const output = result.output.split('\n').filter((line) => !CARGO_STATUS_RE.test(line)).join('\n');
  recordScriptResult(label, { ...result, output }, timeoutMs, failures, incomplete, ran, lockWait ? { lockWait } : {});
}

/**
 * Affected tests when vitest is available; the plain test script otherwise.
 * @param {string} root @param {Record<string, string>} scripts
 * @param {string[]} touched @param {number} timeoutMs @param {StopBudget} budget @param {string[]} failures
 * @param {string[]} incomplete @param {RanStep[]} ran
 */
export async function runTests(root, scripts, touched, timeoutMs, budget, failures, incomplete, ran) {
  /** @param {string} label @param {'runShell' | 'runNode'} fn @param {unknown[]} args */
  const run = async (label, fn, args) => {
    const result = await inBudget(budget, { root, key: label, label, fn, args, timeoutMs }, incomplete, ran);
    if (result) recordScriptResult(label, result, timeoutMs, failures, incomplete, ran, {}, /** @type {string} */ (args[1]));
  };
  const vitest = vitestBin(root);
  if (existsSync(vitest)) {
    const related = vitestRelated(root, touched);
    if (related.length === 0) return;
    await run('tests (vitest related)', 'runNode', [[vitest, 'related', '--run', '--passWithNoTests', ...related], root, timeoutMs]);
    return;
  }
  if (!hasTestScript(scripts)) return;
  // `bun test` is bun's own runner, not the package's test script.
  const pm = packageManager(root) === 'bun' ? 'bun run' : packageManager(root);
  // In a workspace monorepo the root test script fans out to EVERY package —
  // and pnpm -r bails at the first failure, hiding the rest — so a turn that
  // touched one package paid the whole suite and any unrelated red package
  // blocked it. Scope to the packages the turn actually touched; a root-level
  // change still runs the full root suite.
  // A turn spanning more than 3 packages is a root-scale change: fall back to
  // the full root suite instead of silently skipping the overflow — a dropped
  // red package would read as a false green.
  const pkgs = isWorkspaceRoot(root) ? touchedPackageDirs(root, touched) : null;
  if (pkgs && pkgs.length <= 3) {
    for (const dir of pkgs) {
      const pkgScripts = readScripts(dir);
      if (!hasTestScript(pkgScripts)) continue;
      await run(`tests (${norm(relative(root, dir))} ${pm} test)`, 'runShell', [pm + ' test', dir, timeoutMs]);
    }
    return;
  }
  await run('tests (' + pm + ' test)', 'runShell', [pm + ' test', root, timeoutMs]);
}

/** @typedef {{ program: import('./hook-typecheck.mjs').TscProgram, files: { abs: string, rel: string }[] }} TscGroup */

const UNVERIFIED_TSC = {
  timeout: '# ms deadline exceeded',
  config: 'the project tsconfig does not allow per-file checking or has a global error',
  baseline: 'the committed version of the failing files could not be checked, so old errors were not separated from new ones',
};

/**
 * Touched TypeScript files grouped by the tsc program that checks them; files
 * whose project has no tsconfig or no installed typescript drop out.
 * @param {{ abs: string, rel: string }[]} touched @returns {Promise<TscGroup[]>}
 */
export async function tscGroups(touched) {
  /** @type {Map<string, TscGroup>} */
  const groups = new Map();
  for (const file of touched) {
    const program = await tscProgram(file.abs, file.rel);
    if (!program) continue;
    const key = join(program.dir, program.name);
    groups.set(key, { program, files: [...(groups.get(key)?.files ?? []), file] });
  }
  return [...groups.values()];
}

/**
 * @param {string} root @param {TscGroup[]} groups @param {number} timeoutMs @param {StopBudget} budget
 * @param {string[]} failures @param {string[]} incomplete @param {RanStep[]} ran
 * @param {boolean} configTouched the turn created or edited a tsconfig
 */
export async function typecheckTouched(root, groups, timeoutMs, budget, failures, incomplete, ran, configTouched) {
  for (const { program, files } of groups) {
    const label = `typecheck (tsc, ${files.length} file${files.length === 1 ? '' : 's'})`;
    const key = `${label} ${join(program.dir, program.name)}`;
    const result = await inBudget(budget, { root, key, label, fn: 'typecheckFiles', args: [program, files, timeoutMs, configTouched], timeoutMs }, incomplete, ran);
    if (result) recordTsc(label, result, timeoutMs, failures, incomplete, ran);
  }
}

/**
 * @param {string} label @param {{ failures: string[], unverified: keyof typeof UNVERIFIED_TSC | null }} result @param {number} timeoutMs
 * @param {string[]} failures @param {string[]} incomplete @param {RanStep[]} ran
 */
export function recordTsc(label, result, timeoutMs, failures, incomplete, ran) {
  failures.push(...result.failures);
  if (result.failures.length > 0) ran.push({ label, status: 'failed' });
  else if (result.unverified) {
    incomplete.push(`${label}: ${UNVERIFIED_TSC[result.unverified].replace('#', String(timeoutMs))}; result not verified.`);
    ran.push({ label, status: result.unverified === 'timeout' ? 'timeout' : 'unverified' });
  } else ran.push({ label, status: 'passed' });
}

/**
 * Records a background step's result the way the Stop that started it would have.
 * @param {import('./stop-background.mjs').Job} job @param {string} label
 * @param {string[]} failures @param {string[]} incomplete @param {RanStep[]} ran
 */
export function recordJob(job, label, failures, incomplete, ran) {
  if (job.fn === 'typecheckFiles') recordTsc(label, job.result, job.timeoutMs, failures, incomplete, ran);
  else if (job.label.startsWith('typecheck (cargo')) recordCargo(label, job.result, job.timeoutMs, failures, incomplete, ran);
  else recordScriptResult(label, job.result, job.timeoutMs, failures, incomplete, ran, {}, typeof job.args[1] === 'string' ? job.args[1] : job.root);
}

/**
 * The mutation check of one root, after its related tests passed: each file's
 * changed lines against the fingerprints it had when the turn started.
 * @param {string} root @param {{ abs: string, rel: string, content: string, before: string[] | null }[]} files
 * @param {{ sessionId: unknown, endsAt: number, testsMs: number, timeoutMs: number, limit: number }} options
 *   `testsMs`: how long the related run took; a mutation run of one file is not given less.
 * `notes`: the mutations the tests let through, each listed once per session
 * and not run again, since the answer would not change.
 */
export async function mutateTouched(root, files, { sessionId, endsAt, testsMs, timeoutMs, limit }) {
  const vitest = vitestBin(root);
  const session = sessionStatePath(sessionId);
  const hinted = session ? readSession(session).hinted : null;
  const noted = new Set(Array.isArray(hinted) ? hinted : []);
  const prepared = files.flatMap(({ abs, rel, content, before }) => (before
    ? [{ abs, rel, content, mutations: mutationCandidates(content, changedLines(content, before)).filter((m) => !noted.has(mutationKey(abs, m))) }]
    : []));
  const outcome = await runMutations(prepared, {
    sessionId,
    limit,
    budget: () => {
      const left = endsAt - Date.now() - STOP_MARGIN_MS;
      return left < Math.max(MIN_MUTATION_MS, testsMs) ? 0 : Math.min(timeoutMs, Math.max(MIN_MUTATION_MS, testsMs * 3), left);
    },
    run: (rel, ms) => runNode([vitest, 'related', '--run', rel], root, ms),
    command: (rel) => `vitest related --run ${rel}`,
  });
  return { ...outcome, notes: outcome.survived.filter((s) => !session || firstInSession(session, s.key)).map((s) => s.text) };
}
