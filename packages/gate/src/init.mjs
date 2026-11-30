// @ts-check
// `smugan init` — scaffolds the Tier 2 verification harness into a project.
// Idempotent by design: NEVER overwrites a file the user already has.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CONFIG_FILES, LOCAL_CONFIG_FILE } from './config.mjs';
import { declaredDeps, isSupabaseProject } from './stack.mjs';

const TEMPLATE_CONFIG = {
  ignore: [],
  checks: {
    // rls, rls-tests and anon-grants are left to detection:
    // on by default only where the project uses Supabase. db-naming is a house
    // rule left to the install's SMUGAN_ENABLE.
    'no-any': true,
    secrets: true,
    'console-log': true,
    'dead-imports': true,
    'stale-mutation': true,
    'test-weakening': true,
    'assertion-weakening': true,
    'money-float': true,
    'empty-catch': true,
    'fetch-timeout': true,
  },
  hook: {
    eslint: true,
    typecheck: true,
    timeoutMs: 30000,
    stop: { smugan: true, typecheck: true, tests: true, build: false, timeoutMs: 120000 },
  },
};

/**
 * Why a Tauri app has no page for Playwright to open: its window loads bundled
 * files and tauri.conf.json names no dev server (devUrl, or devPath in Tauri 1).
 * Null for any other project, a Tauri app with a dev server included.
 * @param {string} cwd
 */
function tauriWithoutWebApp(cwd) {
  for (const file of [join(cwd, 'src-tauri', 'tauri.conf.json'), join(cwd, 'tauri.conf.json')]) {
    if (!existsSync(file)) continue;
    let build;
    try {
      build = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''))?.build ?? {};
    } catch {
      return null; // a config this cannot read keeps the templates
    }
    const url = build.devUrl ?? build.devPath;
    return typeof url === 'string' && /^https?:\/\//i.test(url) ? null : 'a Tauri app whose tauri.conf.json names no dev server (devUrl), so there is no web page for Playwright to open';
  }
  return null;
}

// [template-relative source, project-relative destination]
// Each group is copied only when the project already has its stack: the
// scaffolding never adds a dependency the project did not choose.
/** @type {{ needs: string, has: (cwd: string) => boolean, unfit?: (cwd: string) => string | null, files: [string, string][] }[]} */
const GROUPS = [
  {
    needs: 'Supabase (supabase/config.toml or an @supabase/* dependency)',
    has: isSupabaseProject,
    files: [
      ['supabase-tests/000-setup.sql', 'supabase/tests/000-setup.sql'],
      ['supabase-tests/001-rls-enabled.sql', 'supabase/tests/001-rls-enabled.sql'],
      ['supabase-tests/table-rls.test.sql.template', 'supabase/tests/table-rls.test.sql.template'],
      ['supabase-tests/README.md', 'supabase/tests/README.md'],
    ],
  },
  {
    needs: '@playwright/test',
    has: (cwd) => declaredDeps(cwd).has('@playwright/test'),
    unfit: tauriWithoutWebApp,
    files: [
      ['e2e/playwright.config.ts', 'playwright.config.ts'],
      ['e2e/app.context.md', 'tests/app.context.md'],
      ['e2e/smoke.spec.ts', 'tests/e2e/smoke.spec.ts'],
    ],
  },
  {
    needs: 'next and @sentry/nextjs',
    has: (cwd) => declaredDeps(cwd).has('next') && declaredDeps(cwd).has('@sentry/nextjs'),
    files: [
      ['observability/instrumentation.ts', 'instrumentation.ts'],
      ['observability/instrumentation-client.ts', 'instrumentation-client.ts'],
      ['observability/sentry.server.config.ts', 'sentry.server.config.ts'],
      ['observability/sentry.edge.config.ts', 'sentry.edge.config.ts'],
      ['observability/sentry-setup.md', 'docs/sentry-setup.md'],
    ],
  },
  { needs: '', has: () => true, files: [['github-workflow-smugan.yml', '.github/workflows/smugan.yml']] },
];

/** Repo layout first (packages/gate → repo/templates), packaged fallback. @param {string} pkgRoot */
function templatesDir(pkgRoot) {
  for (const candidate of [join(pkgRoot, '..', '..', 'templates'), join(pkgRoot, 'templates')]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** The personal layer must never reach git. @param {string} cwd @returns {string} report line */
function ignoreLocalConfig(cwd) {
  const file = join(cwd, '.gitignore');
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const listed = current.split(/\r?\n/).some((line) => line.trim().replace(/^\//, '') === LOCAL_CONFIG_FILE);
  if (listed) return `= .gitignore (${LOCAL_CONFIG_FILE} already listed)`;
  const separator = current && !current.endsWith('\n') ? '\n' : '';
  appendFileSync(file, `${separator}${LOCAL_CONFIG_FILE}\n`);
  return `+ .gitignore: ${LOCAL_CONFIG_FILE}`;
}

/**
 * @param {string} cwd project root
 * @param {string} pkgRoot the smugan package root (packages/gate)
 * @returns {string[]} report lines
 */
export function runInit(cwd, pkgRoot) {
  const lines = [];
  const configPath = join(cwd, 'smugan.config.json');
  const existing = CONFIG_FILES.find((name) => existsSync(join(cwd, name)));
  if (existing) {
    lines.push(`= ${existing} (exists, kept)`);
  } else {
    writeFileSync(configPath, JSON.stringify(TEMPLATE_CONFIG, null, 2) + '\n');
    lines.push('+ smugan.config.json');
  }
  lines.push(ignoreLocalConfig(cwd));

  const templates = templatesDir(pkgRoot);
  if (!templates) {
    lines.push('! templates directory not found — project scaffolding skipped');
    return lines;
  }
  for (const group of GROUPS) {
    const skipped = !group.has(cwd) ? `the project does not declare ${group.needs}` : group.unfit?.(cwd);
    if (skipped) {
      lines.push(`- ${group.files.map(([, to]) => to).join(', ')} (skipped: ${skipped})`);
      continue;
    }
    for (const [from, to] of group.files) lines.push(...copy(templates, from, cwd, to));
  }
  return lines;
}

/** @param {string} templates @param {string} from @param {string} cwd @param {string} to @returns {string[]} */
function copy(templates, from, cwd, to) {
  const source = join(templates, from);
  const target = join(cwd, to);
  if (!existsSync(source)) return [];
  if (existsSync(target)) return [`= ${to} (exists, kept)`];
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  return [`+ ${to}`];
}
