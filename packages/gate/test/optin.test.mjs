// @ts-check
// House rules start off: db-naming, the git-provenance commit rules, the
// pt-BR UI checks and the pt-BR heading of the unfinished-work block each
// need an explicit choice.
import { after, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeContent } from '../src/engine.mjs';
import { loadConfig } from '../src/config.mjs';
import { applyLanguage, resolveLanguage } from '../src/language.cjs';
import { applyOptIns, installedOptIns, resolveEnable } from '../src/optin.cjs';

const GATE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(GATE, '..', '..');
const CLAUDE_MD = readFileSync(join(REPO, 'claude', 'CLAUDE.md'), 'utf8').replace(/\r\n/g, '\n');
const SQL = 'create table clientes (\n  id uuid primary key,\n  nome_completo text\n);';

/** @param {Record<string, string | undefined>} env @param {() => void} body */
function withEnv(env, body) {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try {
    body();
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

/** @param {string} [config] smugan.config.json contents @param {string} [sql] @returns {string[]} */
function namingRules(config, sql = SQL) {
  const dir = mkdtempSync(join(tmpdir(), 'smugan-optin-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{}');
    if (config) writeFileSync(join(dir, 'smugan.config.json'), config);
    return analyzeContent('db/schema.sql', sql, loadConfig(dir)).map((v) => v.rule).filter((r) => r === 'db-naming');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the Portuguese part of db-naming is off by default and turns on from the install or the project config', () => {
  const noInstall = mkdtempSync(join(tmpdir(), 'smugan-optin-noinstall-'));
  after(() => rmSync(noInstall, { recursive: true, force: true }));
  withEnv({ SMUGAN_ENABLE: undefined, CLAUDE_CONFIG_DIR: noInstall }, () => {
    assert.deepEqual(namingRules(), []);
    assert.equal(namingRules('{"checks":{"db-naming":true}}').length > 0, true);
    assert.equal(namingRules('{"checks":{"db-naming":{}}}').length > 0, true, 'options alone turn it on');
  });
  withEnv({ SMUGAN_ENABLE: 'git-provenance,db-naming' }, () => {
    assert.equal(namingRules().length > 0, true);
    assert.deepEqual(namingRules('{"checks":{"db-naming":false}}'), [], 'the project can still turn it off');
  });
});

test('db-naming reports camelCase and accented identifiers without the house rule', () => {
  const noInstall = mkdtempSync(join(tmpdir(), 'smugan-optin-case-'));
  after(() => rmSync(noInstall, { recursive: true, force: true }));
  withEnv({ SMUGAN_ENABLE: undefined, CLAUDE_CONFIG_DIR: noInstall }, () => {
    assert.equal(namingRules(undefined, 'create table "userProfiles" (id bigint primary key, "fullName" text);').length, 2);
    assert.equal(namingRules(undefined, 'create table "pedidos_açúcar" (id bigint);').length, 1);
    assert.deepEqual(namingRules('{"checks":{"db-naming":false}}', 'create table "userProfiles" (id bigint);'), []);
  });
});

test('the ui-strings check is off without a pt UI language', () => {
  const page = 'export default function P() { return <button>Save</button>; }';
  const dir = mkdtempSync(join(tmpdir(), 'smugan-optin-ui-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{}');
    const ui = () => analyzeContent('src/app/page.tsx', page, loadConfig(dir)).filter((v) => v.rule === 'ui-strings').length;
    withEnv({ SMUGAN_UI_LANG: undefined }, () => assert.equal(ui(), 0));
    withEnv({ SMUGAN_UI_LANG: 'pt-BR' }, () => assert.equal(ui(), 1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the steering ships without the house rules by default and with them when enabled', () => {
  const off = applyOptIns(applyLanguage(CLAUDE_MD, resolveLanguage({}, null)), resolveEnable(undefined, null));
  assert.doesNotMatch(off, /co-author|Never cite the process|Never Portuguese|opt-in:/);
  assert.match(off, /Write permanent history for a senior teammate/);
  assert.match(off, /\*\*⚠️ NOT DONE\*\*/);
  assert.doesNotMatch(off, /NÃO FEITO/);
  const on = applyOptIns(applyLanguage(CLAUDE_MD, resolveLanguage({ SMUGAN_REPLY_LANG: 'pt-BR' }, null)), resolveEnable('db-naming,git-provenance', null));
  assert.match(on, /No Claude co-author trailer/);
  assert.match(on, /Never cite the process that produced the change/);
  assert.match(on, /Database identifiers in English\. Never Portuguese\.\n/);
  assert.match(off, /ALWAYS snake_case, never camelCase in SQL\./);
  assert.match(on, /\*\*⚠️ NÃO FEITO\*\*/);
  assert.doesNotMatch(on, /opt-in:/);
});

test('the install keeps the saved list; an install from before the list keeps every house rule', () => {
  assert.deepEqual(resolveEnable(undefined, null), [], 'a fresh install');
  assert.deepEqual(resolveEnable(undefined, { gateDir: '/x', disable: [] }), ['db-naming', 'git-provenance'], 'an older install migrates with its behavior');
  assert.deepEqual(resolveEnable(undefined, { enable: [] }), []);
  assert.deepEqual(resolveEnable('', { enable: ['git-provenance', 'gone'] }), ['git-provenance']);
  assert.deepEqual(resolveEnable('none', { enable: ['db-naming'] }), []);
  assert.deepEqual(resolveEnable(' DB-Naming ', null), ['db-naming']);
  assert.throws(() => resolveEnable('db-naming,pt-commits', null), /SMUGAN_ENABLE does not know pt-commits/);
});

test('a CRLF line keeps its ending when its mark is stripped', () => {
  assert.equal(applyOptIns('a\r\n- x <!-- opt-in: db-naming -->\r\nb', ['db-naming']), 'a\r\n- x\r\nb');
  assert.equal(applyOptIns('a\r\n- x <!-- opt-in: db-naming -->\r\nb', []), 'a\r\nb');
});

test('without SMUGAN_ENABLE the install\'s paths file decides, and a file from before the list keeps both rules', () => {
  const config = mkdtempSync(join(tmpdir(), 'smugan-optin-paths-'));
  after(() => rmSync(config, { recursive: true, force: true }));
  assert.deepEqual(installedOptIns({ CLAUDE_CONFIG_DIR: config }), [], 'no install');
  mkdirSync(join(config, 'hooks'));
  for (const [paths, expected] of /** @type {[object, string[]][]} */ ([[{ gateDir: '/x' }, ['db-naming', 'git-provenance']], [{ enable: ['git-provenance'] }, ['git-provenance']]])) {
    const dir = mkdtempSync(join(config, 'c-'));
    mkdirSync(join(dir, 'hooks'));
    writeFileSync(join(dir, 'hooks', 'smugan.paths.json'), JSON.stringify(paths));
    assert.deepEqual(installedOptIns({ CLAUDE_CONFIG_DIR: dir }), expected);
    assert.deepEqual(installedOptIns({ CLAUDE_CONFIG_DIR: dir, SMUGAN_ENABLE: '' }), [], 'an exported empty list wins');
  }
});

test('a launcher from before SMUGAN_ENABLE still blocks a Portuguese identifier for an install that predates the list', () => {
  const config = mkdtempSync(join(tmpdir(), 'smugan-optin-old-'));
  const project = mkdtempSync(join(tmpdir(), 'smugan-optin-proj-'));
  after(() => {
    rmSync(config, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });
  mkdirSync(join(config, 'hooks'));
  // The launcher as it was before it exported SMUGAN_ENABLE, beside the paths file that install wrote.
  const current = readFileSync(join(REPO, 'claude', 'hooks', 'smugan-hook.mjs'), 'utf8');
  const old = current.split(/\r?\n/).filter((line) => !line.includes('Array.isArray(paths.enable)')).join('\n');
  assert.notEqual(old, current.replace(/\r\n/g, '\n'), 'the export line is still where this test expects it');
  writeFileSync(join(config, 'hooks', 'smugan-hook.mjs'), old);
  writeFileSync(join(config, 'hooks', 'smugan.paths.json'), JSON.stringify({ gateDir: GATE.split('\\').join('/'), uiLanguage: null, replyLanguage: null, disable: [] }));
  writeFileSync(join(project, 'package.json'), '{}');
  mkdirSync(join(project, '.git'));
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, CLAUDE_CONFIG_DIR: config };
  delete env.SMUGAN_ENABLE;
  delete env.SMUGAN_GATE_DIR;
  const result = spawnSync(process.execPath, [join(config, 'hooks', 'smugan-hook.mjs'), 'pre'], {
    input: JSON.stringify({ tool_name: 'Write', session_id: 'optin-' + process.pid, cwd: project, tool_input: { file_path: join(project, 'db', 'schema.sql'), content: SQL } }),
    encoding: 'utf8', timeout: 60_000, env,
  });
  assert.equal(result.status, 2, result.stderr + result.stdout);
  assert.match(result.stderr, /\[db-naming\]/);
});

test('another adapter\'s launcher keeps both rules for an install that predates the list', () => {
  const codexHome = mkdtempSync(join(tmpdir(), 'smugan-optin-codex-'));
  const claude = mkdtempSync(join(tmpdir(), 'smugan-optin-noclaude-'));
  const project = mkdtempSync(join(tmpdir(), 'smugan-optin-cproj-'));
  after(() => {
    for (const dir of [codexHome, claude, project]) rmSync(dir, { recursive: true, force: true });
  });
  const hooks = join(codexHome, 'hooks');
  mkdirSync(hooks);
  for (const file of ['smugan-hook.mjs', 'rule-teach.mjs']) writeFileSync(join(hooks, file), readFileSync(join(REPO, 'adapters', 'codex', 'codex', 'hooks', file)));
  writeFileSync(join(hooks, 'smugan.paths.json'), JSON.stringify({ gateDir: GATE.split('\\').join('/'), disable: [] }));
  writeFileSync(join(project, 'package.json'), '{}');
  mkdirSync(join(project, '.git'));
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codexHome };
  delete env.SMUGAN_ENABLE;
  delete env.SMUGAN_GATE_DIR;
  const patch = '*** Begin Patch\n*** Add File: db/schema.sql\n+create table clientes (id bigint, nome_completo text);\n*** End Patch';
  const result = spawnSync(process.execPath, [join(hooks, 'smugan-hook.mjs'), 'pre'], {
    input: JSON.stringify({ session_id: 'optin-codex-' + process.pid, tool_name: 'apply_patch', cwd: project, tool_input: { command: patch } }),
    encoding: 'utf8', timeout: 60_000, env,
  });
  const output = JSON.parse(result.stdout || '{}').hookSpecificOutput ?? {};
  assert.equal(output.permissionDecision, 'deny', result.stdout + result.stderr);
  assert.match(output.permissionDecisionReason, /Portuguese identifier "clientes"/);
});
