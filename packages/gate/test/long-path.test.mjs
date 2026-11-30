// @ts-check
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { longPath } from '../src/hook.mjs';

/** The 8.3 short form of a directory, or null where the volume has none. @param {string} dir */
function shortForm(dir) {
  if (process.platform !== 'win32') return null;
  // Verbatim: node would quote the argument, and cmd keeps those quotes in %~sI.
  const out = spawnSync('cmd', ['/d', '/c', `for %I in ("${dir}") do @echo %~sI`], { encoding: 'utf8', timeout: 10_000, windowsVerbatimArguments: true }).stdout.trim();
  return out && out.toLowerCase() !== dir.toLowerCase() ? out : null;
}

// The long form even when TEMP itself is short, as on GitHub's Windows runners.
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'smugan-a-long-directory-name-')));
const short = shortForm(dir);
after(() => rmSync(dir, { recursive: true, force: true }));

test('a short 8.3 path is spelled out as the long one git reports, missing tail included', { skip: !short && 'no 8.3 names here' }, () => {
  const s = /** @type {string} */ (short);
  assert.equal(longPath(s).toLowerCase(), dir.toLowerCase());
  assert.equal(longPath(join(s, 'src', 'new.ts')).toLowerCase(), join(dir, 'src', 'new.ts').toLowerCase());
});

test('a path without a tilde is returned as is', () => {
  assert.equal(longPath('/srv/app/src/a.ts'), '/srv/app/src/a.ts');
});
