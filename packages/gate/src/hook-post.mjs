// @ts-check
// PostToolUse: the project's eslint and tsc on the touched file, new problems only.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { norm } from './engine.mjs';
import { CODE_FILE_RE } from './functions.mjs';
import { OK, BLOCK, note, warned, findUp, runNode } from './hook-io.mjs';
import { freshVsHead, formatFresh } from './hook-baseline.mjs';
import { parseEslintMessages, tscProgram, typecheckFiles } from './hook-typecheck.mjs';

/**
 * @param {string} abs @param {string} rel
 * @param {import('./config.mjs').SmuganConfig} config @param {unknown} sessionId
 */
export async function postHook(abs, rel, config, sessionId) {
  if (!existsSync(abs)) return OK;
  if (!CODE_FILE_RE.test(abs)) return OK;

  const { timeoutMs } = config.hook;
  const fileDir = dirname(abs);
  /** @type {(() => Promise<string | null>)[]} */
  const checks = [];

  if (config.hook.eslint) {
    const eslintRoot = findUp(fileDir, (d) => existsSync(join(d, 'node_modules', 'eslint', 'bin', 'eslint.js')));
    const configRoot = findUp(fileDir, (d) =>
      ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', '.eslintrc.json', '.eslintrc.js', '.eslintrc.cjs'].some((f) => existsSync(join(d, f))),
    );
    if (eslintRoot && configRoot) {
      const bin = join(eslintRoot, 'node_modules', 'eslint', 'bin', 'eslint.js');
      // content === null → lint the file on disk (current); else lint that
      // content as if it were this file (--stdin-filename keeps config resolution).
      /** @param {string | null} content @returns {Promise<import('./engine.mjs').Violation[] | null>} */
      const runEslint = async (content) => {
        const head = [bin, '--format', 'json', '--no-warn-ignored'];
        const target = content === null ? [abs] : ['--stdin', '--stdin-filename', abs];
        let result = await runNode([...head, ...target], configRoot, timeoutMs, content ?? undefined);
        if (result.status !== 0 && /unrecognized option|unknown option/i.test(result.output)) {
          result = await runNode([bin, '--format', 'json', ...target], configRoot, timeoutMs, content ?? undefined);
        }
        return result.timedOut ? null : parseEslintMessages(result.stdout);
      };
      checks.push(async () => {
        const current = await runEslint(null);
        if (!current || current.length === 0) return null;
        const fresh = await freshVsHead(abs, 'eslint2', current, (content) => runEslint(content));
        return fresh.length > 0 ? `eslint (${rel}) — ${fresh.length} new:\n${formatFresh(fresh)}` : null;
      });
    }
  }

  // Typecheck waits for the Stop, which sees the turn's final state: mid-way
  // through a multi-file change, a file often fails to type-check against
  // callers not yet updated, and each of those blocks was an interruption the
  // next edit would have fixed anyway (the dead-imports lesson in preHook).
  // With the Stop switched off there is no later moment, so it runs here.
  const program = config.hook.typecheck && config.hook.stop === false ? await tscProgram(abs, rel) : null;
  if (program) {
    checks.push(async () => {
      const { failures } = await typecheckFiles(program, [{ abs, rel }], timeoutMs);
      return failures.length > 0 ? failures.join('\n') : null;
    });
  }

  // Independent single-file checks: concurrency turns eslint+tsc latency
  // from their sum into their max.
  const failures = (await Promise.all(checks.map((run) => run()))).filter(
    (/** @type {string | null} */ f) => f !== null,
  );

  if (failures.length === 0) return OK;
  const warn = config.mode === 'warn';
  const stderr =
    `smugan hook${warn ? ' (warn mode, nothing blocked)' : ''}: ${rel} introduces problems the project's own checks reject — ${warn ? 'fix them in this change when you can' : 'fix before continuing'}:\n\n` +
    failures.join('\n\n') +
    `\nOnly NEW problems are shown; pre-existing debt is spared. Suppress a false positive with the tool's own directive (eslint-disable / @ts-expect-error).\n`;
  note(sessionId, { hook: 'post', outcome: warn ? 'warned' : 'blocked', root: norm(config.root), file: rel, tools: failures.map((f) => f.split(' ')[0]) });
  return warn ? warned(stderr) : { exitCode: BLOCK, stderr };
}
