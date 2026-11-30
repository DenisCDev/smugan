# How Smugan works

What each part of Smugan does to raise the quality of the code an AI agent writes, from preparation to delivery. Back to the [README](../README.md).

## What changes in practice

Before implementation decisions, the **smugan-build** skill identifies the versions
of the affected package and loads only the relevant guides. It covers Next, Astro,
Supabase/PostgreSQL, Node/Express/Nest/Hono, Rust/Axum, Docker/VPS, Redis,
concurrency, observability and UI libraries. The **smugan** skill remains
dedicated to auditing. Implicit selection depends on the host's support and
preferences; the shared instructions also point to the preparation step.

The `smugan context --json` command keeps evidence across Codex and Claude chats
in the same checkout. The next run checks the files and installed versions
before reusing the result. It does not execute project configuration, query
servers, read `.env` or search the network. See [version context and researched decisions](../packages/gate/README.md#version-aware-context).

To enable the parsers after cloning, run
`npm ci --ignore-scripts --prefix packages/gate`. Hooks and checks keep working
without these parsers; the installer reports when preparation is incomplete. The
three parsers have pinned versions and their own lockfile.

| When | What Smugan does | What you get |
|---|---|---|
| Before implementing | Checks versions, capabilities and integrations; selects guides; writes the acceptance criteria | Guidance compatible with the affected package and a verifiable definition of done |
| Before writing | Analyzes only the new change and blocks known violations | The file left untouched and a message with line, rule and expected fix |
| After writing | Runs lint and type checking when the project provides those commands; on a test of code that parses input or reads the clock, names the invalid inputs and the pinned clock to cover, once per file | Errors introduced by the edit go back to the agent to fix |
| Before finishing | Re-checks the touched files, runs the related tests and checks with up to 3 one-line mutations that they fail when a changed line breaks | The session only ends clean when the platform allows blocking the end of the turn |
| At review | Launches separate reviewers for behavior and flow completeness, against the original request and the acceptance criteria, never against the author's summary | Findings with file, line and a way to reproduce |
| At delivery | Picks one integration path and checks CI after the push | The real CI status, including when it has not even started |
| Afterwards | `smugan why` shows what ran, what was skipped and why | The answer to "did the check run?" without opening the transcript |

The general rules stay short. Specific rules come in only when the matching file
shows up: database for migrations, UI for components, testing for suites and so
on. This reduces the constant context without hiding a rule when it is needed.

## What the rules ask of the agent

The checks catch what can be proven from the file's text. The rest becomes
instructions in [`claude/CLAUDE.md`](../claude/CLAUDE.md), which the installer copies
into the global rules. Each section exists for a concrete reason:

| Section | What it asks | Why |
|---|---|---|
| Code | The minimum that fully solves the problem, only what the task requires, reuse before writing, comments only for the non-obvious why, I/O timeouts and limits before tuning numbers | A diff bigger than the request costs review time and hides what matters. A bigger pool or faster retry tends to amplify a hang instead of fixing it |
| Development preparation | `smugan-build` and `smugan context --json` before a technical change, distinguishing declared, lockfile-resolved, installed, runtime and deployed versions | Guidance written for another version produces wrong code for the installed one. An unknown version is not treated as the latest |
| Language | SQL in English snake_case (opt-in), UI in the language chosen at install (off by default), code in English, commits in the project's language, customer-facing content that does not reveal tooling, business model or process | A database name is a contract with every piece of code that queries it. UI text is what people read |
| TypeScript | Strict mode, `any` only with justification, zod on every external input | Types are only trustworthy inside the system if the boundary validated what came in |
| Errors | No empty `catch`, a timeout on every external call, handle every error an API's documentation lists | A hang is worse than a fast error. One app treated as "name taken" only the 409 a test returned; the documented 400 for the same case became a generic failure |
| Secrets | Secrets out of the repository, `.env.example` updated in the same change | A committed secret stays in history after it is deleted |
| Git (opt-in) | History written for a teammate who never saw the task: product and engineering change, never the process; no AI attribution or co-author trailer; checks that ran at the end of the body | History is permanent and read by people who do not have the conversation |
| Definition of done | What a critical change is (auth, migrations and SQL, money, secrets, data deletion, external integrations, new dependencies, `unsafe` in Rust); the checks covering the change green, with command and result, without repeating a run that already passed in the session; one test that fails without the fix for a bug fix and one per new behavior, none for a reversible low-impact edit; `critic` and `flow-critic` only for a critical change or an ordinary diff over ~300 lines; the reviewer gets the original request, the files and the logs of the last real run, plus before and after screenshots of the screens a UI change touches when the project can produce them, never the verdict; pending items in a block at the end (the pt-BR `⚠️ NÃO FEITO` heading is opt-in) | Uniform verification costs the same on a typo as on a migration with RLS. Agent-written tests in volume do not change the outcome (arXiv 2602.07900); what counts is the test that fails before and passes after. Telling the reviewer the code is correct drops detection ([October 2026 review](origin-and-references.md#october-2026-review)) |
| Claims | A claim about system state the session did not check carries its source on the same line (`file:line`, version, sha or command output); what the session ran and saw pass is already evidence; absence has a scope; a tool name is not evidence; what a check covered comes from its output and logs; a subagent report with command, exit code and output is evidence for what the output shows, and the rest of it is a lead; a review finding that does not reproduce is dropped | A glob that matches nothing exits successfully. One PR cited tests from a nonexistent folder because the text came from the command typed, and an issue carried details of another version taken from a report. Telling the agent to distrust everything made it re-run what had already passed: current models follow emphatic instructions literally |
| Stack rules | Stack rules load by file path; the path is a hint, not framework detection | React does not imply Next, and PostgreSQL does not imply Supabase |

The stack rules live in [`claude/rules/`](../claude/rules/) and only enter the context
when the touched file matches the path declared at the top of each one:

| Rule | Loads with | Covers |
|---|---|---|
| `supabase.md` | `*.sql`, `supabase/**`, `lib/supabase/**` | keys and clients, RLS, migrations, naming, concurrency, pgTAP proof |
| `nextjs.md` | `app/**/*.{ts,tsx}`, `next.config.*`, `middleware.ts`, `proxy.ts` | version differences, components, data, caching and revalidation |
| `astro.md` | `*.astro`, `astro.config.*` | minimal hydration, adapters, version differences, `astro check` |
| `hono.md` | `src/**/routes/**`, `hono/**`, `*.hono.ts` | structure, validation, errors and middleware |
| `rust-axum.md` | `*.rs`, `Cargo.toml` | handlers, state, errors and async discipline |
| `stability.md` | `*.go`, `*.rs`, `*.py` | timeouts that contain failures, where to apply effort, slowness |
| `vercel.md` | `vercel.json`, `next.config.*`, `.env.example`, `.env.local` | environments, runtime, deploys and build |
| `pwa.md` | manifest, service worker, `serwist*`, `workbox*` | manifest, service worker, offline and acceptance criteria |
| `mobile.md` | `app.json`, `app.config.*`, `eas.json`, `*.kt`, `android/**`, `ios/**` | Expo/React Native and Kotlin (still a draft) |
| `ui-ptbr.md` | `*.tsx`, `*.jsx` | only with `SMUGAN_UI_LANG=pt-BR`: pt-BR text, date and currency formats, baseline accessibility |
| `ux-flows.md` | `*.tsx`, `*.jsx` | confirmation of destructive actions, feedback for async actions, dead ends, empty states |
| `testing.md` | test files and folders, Playwright and Vitest configs, `supabase/tests/**` | E2E, unit, existing tests, database and Definition of Done |

The `smugan-build` skill loads longer guides by topic (Next, Astro,
Supabase/PostgreSQL, Node APIs, Rust/Axum, Docker/VPS, concurrency, observability,
testing and UI libraries) based on the versions `smugan context` found. For a
critical change to a handler or listing, it asks for performance criteria a test
verifies (at most K queries for N items, a listing with a limit), and for a task
the user calls performance work, it measures before and after, in up to 3 rounds.
The `smugan` skill runs the full audit on demand.

On the first edit, per session and per package, of a file one of these rules covers,
the hook gives the agent the index of the docs the installed dependencies ship (such
as `node_modules/next/dist/docs` in Next 16.2+) and the `.d.ts` signatures of what
the file imports, capped at ~2k tokens and never the docs' content. A skill with the
same information goes uncalled much of the time; a path rule always arrives.

### Response style

The [Smugan style](../claude/output-styles/smugan.md) changes how the agent talks, not
what it does with the code. A reply opens with the conclusion, in short prose with
no sign-off formulas, and avoids internal labels the reader has never seen.
Everything left undone goes in one block at the end, set apart (headed `⚠️ NÃO FEITO` when that opt-in is on),
because a pending item mentioned mid-paragraph goes unnoticed and the reply looks
finished when it is not. Shortening never removes evidence: the command run, the
result and the `file:line` reference stay. To use another style, switch it in
`/config` or set `outputStyle` in `settings.json`.

## From request to delivery

Four pieces cover what comes before the code and what comes after verification. They
are adaptations of [Superpowers](https://github.com/obra/superpowers) (MIT) workflows
to Smugan's approach: less conversation and more evidence, assuming a person who may
not be following along.

**Acceptance criteria before code.** When the request leaves the outcome open,
`smugan-build` states in one or two lines, before the first edit, what it will treat
as done and what it decided on its own. For a critical change with an open outcome,
it writes and saves a contract of 3 to 6 criteria, each with a way to verify it. It
only asks about what is the person's decision and does not wait for approval. A clear
request, such as "rename X to Y", needs neither.

The pre-write hook reminds the model on the first edit of a critical file in the
session. Critical is decided by path, never by the model: migrations and `.sql`,
`middleware`/`proxy` (file or folder), names such as `auth`, `authorization`,
`session`, `login`, `password`, `jwt`, `token`, `role`, `permission`, `guard`,
`policy`, `billing`, `checkout`, `stripe`, `webhook`, env and secret files,
`package.json` and `Cargo.toml` (except a `Cargo.toml` that only gained the debug
profile lines Smugan asks for), and Rust with `unsafe`. Files that do not change
what the code does (prose, styles, images, fonts, translation catalogs) are trivial,
and the rest is normal. `smugan risk <level>` forces the checkout's level for 8
hours; when it downgrades a file, every end of turn warns the person. The reminder
says why the file is critical, asks for the contract when the project has none in
progress and mentions `critic`. When every criterion of the existing contract is
done, it asks to check with `smugan contract` before replacing it, because the
contract may belong to another session. An unreadable contract also triggers a
reminder, and `--set --replace` or `--clear` resolve it. It appears once per session
and per project and never blocks the write. Only Claude Code gets the reminder; the
adapters do not.

The contract is stored outside the repository, one per checkout. It is not per
session because the agent does not know its own session id, and the reviewers, which
are other subagents, need to find the same file. So that a second session or a new
task does not wipe out another's progress, `--set` refuses to replace an existing
contract without `--replace`. `done` and `blocked` require the evidence. `critic` and
`flow-critic` read the contract on their own and review the diff against it, instead
of reconstructing intent from the code they are judging.

```bash
smugan contract --set contract.json     # quoted request, {behavior, verify} criteria, out of scope, decisions
smugan contract --mark 2 done --evidence "npm test -- shipping → 12 passed"
smugan contract                         # what is left, and the evidence for what is done
```

The `smugan …` commands in this section and the following ones use the command
`install.sh` puts in `~/.local/bin`. With the folder off `PATH`, use
`node packages/gate/bin/smugan.mjs …`; agents find that path on their own, through
the installation's `smugan.paths.json`.

**A fresh context per task.** Adherence to instructions drops over the course of a
session. When the contract has criteria in separate parts of the code, each task goes
to a new subagent that receives only what it needs. The main agent checks each
criterion by running the verification itself. The contract serves as the progress
record and survives compaction.

Subagent edits go through the same hooks and enter the same end-of-turn
verification. This was verified on Claude Code 2.1.316: a subagent's edit lands in
the main session's turn state.

**Review findings are not accepted blindly.** Every `critic` and `flow-critic` report
ends with instructions for whoever receives it:

- reproduce each finding before fixing;
- reject, with the command output, a finding that does not reproduce;
- hand back to the person anything that conflicts with one of their decisions;
- report each finding as fixed, rejected or accepted.

**Delivery through a single path.** When the person asks to ship the work, the
`smugan-finish` skill picks the path from their words and the repository's convention
(PR history or direct commits). It executes that path and reports the real CI status
after the push, including when CI has not even started. Discarding work requires an
explicit request and confirmation of what will be lost. Commit and push still happen
only when the person asks.

## Code that uses an LLM

When the project uses an AI engine (an SDK, an agent framework, a runtime pinned in
an image) or writes a model id in the code, Smugan identifies the engine + model
pairs and the version of each, reading only from disk. The detector knows names and
patterns, listed in `packages/gate/src/ai/signatures.json`; adding an engine or model
is one entry in that file. Smugan ships no guide or best practice for any engine or
model.

A pair's guide is researched the first time a turn edits code that uses a pair
without a valid guide: the hook asks for delegation to the `smugan-ai-research`
subagent, which confirms the pair in the repository, reads only official
documentation and releases and saves up to 400 words with the sources. The guide is
valid for 30 days and lives in `~/.smugan/ai-guides/`, outside the checkout. At the
start of each session, the hook injects the guide index as reference material, and
the LLM testing rules come in only for projects that use an LLM: no real model and no
generated text in unit tests, only the deterministic part, and model behavior in a
separate eval. Details are in the
[engine documentation](../packages/gate/README.md#ai-guides-per-engine--model-pair).

## How completion is verified

At the end of the turn, Smugan:

1. re-analyzes the touched files and enforces only what the turn introduced. An old
   problem in a file that was merely edited does not block. On Claude Code, the
   files a Bash or PowerShell command changed in its repository during the turn
   count as touched, with what each carried before the turn as its baseline;
2. compares pre-existing tests against their version at the start of the turn, when
   the turn also touched production code: an assertion lost or loosened holds the
   turn, and a test or test file removed is listed once;
3. runs the project's `typecheck` (or `type-check`) script, with the package manager
   indicated by the lockfile: pnpm, yarn or npm;
4. runs `vitest related` with the touched files when Vitest is installed; without it,
   runs the `test` script. In a monorepo, that script runs only in the touched
   packages, up to three; beyond that, it runs the whole suite. When `vitest related`
   passes, applies at most 3 one-line mutations to the lines the turn changed in production
   JS/TS files (a statement deleted, a condition negated, an operator flipped) and runs the
   file's related tests after each. Only lines that change a return value, state or a response
   are mutated, never logging, telemetry, env setup or server bootstrap. A mutation the tests let
   through green is a note with the line and the change, listed once per session; it never holds
   the turn. The original bytes go back after every run, and a journal
   in the temp folder restores them at the next hook event if the host killed the hook
   mid-run. A run that does not fit in the deadline is an incomplete check.
   `"stop": {"mutation": false}` turns it off;
5. in a project where the turn only touched trivial files, does not run the tests;
   without a typecheck script, runs the project's `tsc` on the touched TypeScript
   files, one program per `tsconfig`, and enforces only errors the committed version
   did not have; a `tsc` that exits with an error without reporting any type error
   also holds the turn. During the turn, the write runs only the file's eslint;
6. lists, once per turn and without deleting anything, what the agent's search tends
   to leave behind: a new script no other file references, named `repro`, `scratch`
   or `debug` or loose at the root; a `package.json`, lockfile, `tsconfig` or build
   config changed without the acceptance contract or the person's latest requests
   mentioning it; a new `catch`, `?? value` or guard that makes an existing function
   return a default value where it used to fail; and a new function identical to
   another in the repository, up to names and literals, with the file and line of the
   one that can be reused. The agent decides what stays and says why;
7. returns all failures to the session;
8. holds the turn once when no touched file is critical, and up to twice when one is.
   Only a gate rule or a script with a nonzero exit code holds it; if files change
   during the checks, the same end of turn re-checks the new state once, instead of
   holding the turn.
   At the limit, the turn ends without the hook running the checks again: the agent
   shows its own green run. Where the host says which end of turn continues a hold (Claude
   Code, and Grok Build through its adapter), the limit is the held turn's own: what the next
   turn writes is checked even when that one was interrupted. On a later turn in which every failure has already used up
   its limit, the turn ends without a new block; a new failure blocks again.

Scripts run in at most two projects per turn, because they all share the same hook
timeout. A third project with scripts to run shows up as incomplete verification,
never as passed; projects with nothing to run do not take a slot. The full behavior,
with timeouts and state files, is in the
[engine documentation](../packages/gate/README.md#hooks-via-installsh).

The end of the turn never runs a build or a full mutation run. Scripts share the same
hook timeout, and when the timeout runs out Smugan fails open: the person waits and
nothing gets verified. Build and full mutation testing are left to CI or to an explicit
request; the short check above stays within what the deadline has left.
An old `"stop": {"build": true}` no longer has any effect, and `smugan doctor` warns
about it.

A task that changed only Markdown does not trigger typecheck or tests, because those
commands would not change the result. MDX is still counted as code, since it takes
part in the application build.

To find out later what happened, run `smugan why` from inside the project. It shows
the most recent session that worked in that folder, or another with `--session <id>`:

- how the last end of turn that checked files finished, and whether there were turns
  without edits after it;
- which files were analyzed and which were left out, with the reason;
- which scripts ran and with what result;
- which projects had no scripts, and why;
- the session's recent blocks and internal failures.

Those internal failures are the ones that, under the fail-open policy, only show up
as a warning at the time. The records stay in the system temp folder for 7 days.
