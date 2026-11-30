<h1 align="center">Smugan</h1>

<p align="center">
  <b>Better code from your AI coding agent, and fewer bugs shipped</b>
</p>

<p align="center">
  <img src="https://github.com/DenisCDev/smugan/actions/workflows/ci.yml/badge.svg" alt="Continuous integration status">
  <img src="https://github.com/DenisCDev/smugan/actions/workflows/pgtap-smoke.yml/badge.svg" alt="Database access test status">
  <img src="https://img.shields.io/badge/context-per%20version-43A48E?labelColor=171310" alt="Context per project version">
</p>

Smugan exists for one reason: to raise the quality of the code an AI agent writes
and cut the bugs it ships. Everything in it serves that goal.

An agent's work usually looks finished. It compiles, the tests are green and the
summary says done. What it leaves behind shows up weeks later: a test switched off
so the suite passes, an error caught and thrown away, a request that can hang a
server forever, a database table anyone can read. Studies of agent-written code
find the same pattern: merged agent PRs attract verified fixes at 1.62 times the
odds of human ones, and the debt they add persists after the speed-up fades
([the evidence](docs/origin-and-references.md)).

Smugan stands between the agent and your code. It refuses those changes before they
reach a file, tells the agent exactly what to fix, and does not let it call a task
done until your project's own checks prove it.

```bash
npx smugan check     # try it on your code now, no setup
```

It is free, MIT licensed and runs on your machine: no account, no API key, and its
checks make no network call. It does not replace human review or your tests. It
makes them part of every change, without relying on the agent to remember them.

<p align="center">
  <a href="https://smugan-docs.vercel.app"><b>Read the documentation</b></a>
  ·
  <a href="https://smugan-deck.vercel.app"><b>View the presentation in your browser</b></a>
</p>

## What it prevents

- **Tests that stop testing.** Adding `.skip`, `.only`, `.todo`, a marker that makes
  a failing test pass (`test.fail`, `it.fails`), a test with no assertion, or
  loosening an existing assertion while production code changes.
- **Errors that disappear.** An empty `catch`, an `Err(_)` that answers with an empty
  value, an existing function that starts returning a default where it used to fail.
- **Calls that can hang.** A network call with no timeout.
- **Data anyone can read.** In Supabase projects, a table without row-level security,
  a policy that lets the browser rewrite every row, anonymous grants, no access test.
- **Secrets and unsafe shortcuts.** Known keys in source, `any` without a reason, a
  new `.unwrap()` in Rust outside tests.
- **What the agent's search leaves behind.** Throwaway scripts, config nobody asked
  to change, a new function that duplicates one that already exists.

It finds real problems, not noise. Run on 100 of the most active open-source
projects, with every finding read by hand, it found a download with no time limit in
[VS Code](https://github.com/microsoft/vscode/issues/349738), a sub-agent that
silently loses its instructions in [Codex](https://github.com/openai/codex/issues/63260)
and a test in [Grafana](https://github.com/grafana/grafana/pull/138608) that compared
a result with itself. Outline [fixed](https://github.com/outline/outline/pull/14686)
the one we reported in less than a day. [See all the findings](https://smugan-docs.vercel.app/found/).

## How it gets there

Each part covers a moment where an agent's shortcut would otherwise get through:

| Means | When | What it does for quality |
|---|---|---|
| The gate | Before and after every write | Refuses known defects with the line, the rule and the expected fix; runs the project's lint and type check on the edit |
| The end-of-turn check | Before the agent says done | Re-checks the touched files, runs the related tests and holds the turn until they pass, then mutates up to 3 changed lines and notes any the tests miss; judges only what the turn added, so old debt never blocks new work |
| The rules | Always in context, stack rules by file path | Short instructions for what text analysis cannot prove: minimal diffs, timeouts, validated input, evidence behind every claim |
| The reviewers | Critical changes, or diffs over ~300 lines | `critic` attacks behavior and `flow-critic` the user's flow, against the original request, never the author's summary |
| The skills | Before the code and at delivery | `smugan-build` reads the installed versions and writes acceptance criteria; `smugan-finish` delivers through one path and reports real CI; `/smugan` audits on demand |

Rigor follows risk: the path decides whether a file is trivial, normal or critical,
and only critical changes pay for the full ceremony. `smugan why` shows afterwards
what ran, what was skipped and why. Details: [how Smugan works](docs/how-it-works.md).

## An example

A migration creates a table with Portuguese identifiers, no row-level access control
and no access test. With the opt-in Portuguese part of `db-naming` on, the write is refused before
the file exists, with this message:

```text
smugan gate: blocked — this Write would introduce 4 violations in supabase/migrations/0007_create_clientes.sql:
  line 1  [db-naming]  Portuguese identifier "clientes" ("clientes") — use English snake_case
  line 3  [db-naming]  Portuguese identifier "nome_completo" ("nome") — use English snake_case
  line 1  [rls]  table "clientes" created without RLS — add "alter table clientes enable row level security;" plus per-operation policies in this migration
  line 1  [rls-tests]  table "clientes" has no pgTAP RLS test in supabase/tests/ — instantiate table-rls.test.sql.template (anon denied, owner sees own rows, other user sees zero) and run "supabase test db"
Fix the content and retry. False positive? Add: // smugan-ignore <rule>: <reason (6+ chars)>
```

Renaming to `clients`/`full_name` and enabling RLS fixes only the first three. The
write goes through once there is also a pgTAP test that references the table in
`supabase/tests/`. An allowed write prints nothing: silence is the normal result.

The same applies to a test disabled while fixing a failure. When the turn changes
production code, an existing test also cannot lose assertions or swap `toBe(0)` for
`toBeDefined()` without a reason recorded in the code, and a test that is deleted,
commented out or loses its file is listed for the agent to restore or explain. An old
problem the edit did not touch stays visible, but does not block an unrelated change.

## Install

**Try it**, with no setup, on any project:

```bash
npx smugan check
npx smugan check src/ --json
```

**As a Claude Code plugin**, to guard every change the agent makes:

```bash
claude plugin marketplace add DenisCDev/smugan
claude plugin install smugan@smugan                    # or --scope project, to share it through .claude/settings.json
```

**As a global installation**, which copies the rules, reviewers, skills and hooks
into `~/.claude` and adds the `smugan` command to `~/.local/bin`. It needs Node.js 22
or newer and, on Windows, Git for Windows:

```bash
git clone https://github.com/DenisCDev/smugan.git
cd smugan
./install.sh                 # run again after git pull; ./install.sh --uninstall removes it
```

Keep only one of the two. Hooks apply to sessions opened after installation.

**Cost profiles** choose who reviews, never what the gate checks
(`SMUGAN_PROFILE`, or the plugin's `profile` option):

| Profile | Reviewers |
|---|---|
| `full` (default) | `critic` and `flow-critic` on the conversation's model |
| `economy` | `critic` and `flow-critic` on sonnet |
| `minimal` | only `critic`, on haiku |

A cheaper reviewer finds less: use `economy` and `minimal` only for small, reversible
tasks.

**House rules are opt-in.** Off by default, so a new project gets only the
quality rules. Turn them on when they are your team's conventions:

| House rule | How to turn it on |
|---|---|
| `db-naming`: blocks Portuguese SQL identifiers (camelCase and accented ones are blocked for everyone) | `SMUGAN_ENABLE=db-naming ./install.sh`, the plugin's `enable` option, or `"checks": { "db-naming": true }` in a project's `smugan.config.json` |
| `git-provenance`: commits and PRs never cite AI, agents or review feedback, and carry no AI co-author trailer | `SMUGAN_ENABLE=git-provenance ./install.sh` or the plugin's `enable` option |
| pt-BR UI rule and `ui-strings` check | `SMUGAN_UI_LANG=pt-BR`, the plugin's `ui_language`, or `"checks": { "ui-strings": true }` |
| pt-BR heading for pending work (`⚠️ NÃO FEITO` instead of `⚠️ NOT DONE`) | `SMUGAN_REPLY_LANG=pt-BR` or the plugin's `reply_language` |

The choices are saved and kept on reinstall; an installation made before
`SMUGAN_ENABLE` existed keeps `db-naming` and `git-provenance` on. Details are in
the [installation guide](docs/install.md#house-rules).

**Other agents.** The engine is the same everywhere; what changes is each platform's
ability to block a write or resume a session:

| Platform | Installation |
|---|---|
| Claude Code | plugin or `./install.sh` |
| [Codex](adapters/codex/) | `cd adapters/codex && ./install.sh` |
| [Antigravity](adapters/antigravity/) | `cd adapters/antigravity && ./install.sh` |
| [OpenCode](adapters/opencode/) | `cd adapters/opencode && ./install.sh` |
| [Grok Build](adapters/grok/) | `cd adapters/grok && ./install.sh` |

Everything else (turning parts off, languages, plugin options, personal
configuration, warn mode for code with debt, `smugan init`) is in the
[installation and configuration guide](docs/install.md).

## What is checked

The engine uses deliberately narrow textual analysis. It covers patterns where a
deterministic result is more useful than an opinion.

| Area | Checks |
|---|---|
| Database and access | English SQL names (opt-in); in Supabase projects, RLS at table creation, policies that let a browser role update or delete every row or that trust `user_metadata`, views and `security definer` functions that bypass RLS, anonymous permissions and pgTAP tests |
| Data and security | known secrets in the source files of any language, a database URL that carries its password, unsuitable types for money and network calls without a timeout |
| TypeScript and errors | `any`, `@ts-nocheck` and `@ts-ignore` without justification, empty `catch`, unused imports and leftover logs; in Rust, an `Err(_)` arm that answers with an empty value, a new `.unwrap()` or `todo!()` outside tests, and `cargo clippy` (or `cargo check`) at the end of a turn that touched a crate |
| UI | with a pt-BR UI, visible text in English or missing diacritics; always, mutations that change data without updating the screen |
| Tests | disabled, focused, pending or assertion-free tests; a new fixed wait in an E2E or test file (`waitForTimeout`, `browser.pause`, a `sleep` of a second or more) instead of waiting for the condition; assertions removed or loosened in an existing test, and tests or test files removed, when the turn also changed production code |
| What the turn left behind | at the end of the turn, listed once: an exploration script nothing references, a `package.json`, lockfile, `tsconfig` or build config that neither the contract nor the request mentions, an existing function that starts silently returning a default value, and a new function that duplicates another in the repository |
| Performance, only in critical turns | a database query awaited on each iteration of a loop (N+1) |

The full list, with the scope and accepted false negatives of each rule, is in the
[engine documentation](packages/gate/README.md). A legitimate exception must explain
its reason; a comment without a sufficient justification is also rejected. The
exception stays in the code so someone else can understand why that rule does not
apply:

```ts
// smugan-ignore fetch-timeout: the internal client already applies a 5-second timeout
```

## Verify the installation

With no session and no tokens spent:

```bash
smugan doctor
```

It checks the Node version, the hooks and the engine they point to, the `smugan`
command on `PATH`, whether installed copies match the checkout and, on Windows, Git
Bash. At the end it passes a test migration with no RLS through the installed hook
and requires it to come back blocked. Each failing line includes the command that
fixes it.

Then, in a throwaway folder, open `claude` and ask it to create
`supabase/migrations/0001_clientes.sql` with `create table clientes (id uuid primary
key, nome_completo text)`. The write must come back refused with
`smugan gate: blocked` and an `[rls]` line. If it is written instead, the hooks did
not run in that session; the [troubleshooting steps](docs/install.md#verify-the-installation)
cover why.

## Known limits

- The engine uses a tokenizer and regular expressions, not a full syntax tree.
- The checks favor precision. An ambiguous pattern may pass to keep a false positive
  from making the gate unusable.
- Most rules look at one file at a time. Cross-module decisions are left to the
  reviewers and the project's tests.
- A migration must enable RLS in the same file that creates the table. Enabling it
  later leaves an exposure window and is treated as a failure.
- An internal failure or timeout in Smugan does not block work. The error is
  reported, but the tool prefers to fail open rather than stop every session.
- Writes made outside the tools the platform observes may not go through the gate.
  On Claude Code, a file a shell command changes is seen through Git at the end of
  the turn, also when the turn commits it: only in the repository the command ran
  in, and alongside anything else that changed the repository during the turn,
  such as a person editing in parallel (`"hook": {"stop": {"shell": false}}` turns
  it off). A commit is the turn's when HEAD's reflog shows the turn making it (an
  amend counts for what it adds); what a pull, merge, checkout or rebase brings is
  not, whoever wrote it. With more than 2,000 files already changed, or past a
  3-second budget for recording them, the end of the turn says what it did not
  check.
  Each adapter's README records that scope.
- A model-based reviewer helps find semantic problems, but it is not deterministic
  proof. Tests and mechanical checks remain the basis for completion.
- The assertion comparison does not notice a changed expected value, a renamed test
  or `it.each`. A requested behavior change has the same shape, so those cases are
  left to `critic`.

## Learn more

- [How Smugan works](docs/how-it-works.md): the rules and why each exists, the stack
  rules, acceptance criteria, delivery, code that uses an LLM and how completion is
  verified.
- [Installation and configuration](docs/install.md): every install option, turning
  parts off, the plugin, `smugan init`, personal configuration and warn mode.
- [Developing Smugan](docs/development.md): the eval harness that measures the rules,
  the repository layout and the checks CI runs.
- [Origin and references](docs/origin-and-references.md): the name and the studies
  behind each design decision.
- [Code quality report](docs/senior-quality.md) and
  [version context validation](docs/context-validation.md).
- [Engine documentation](packages/gate/README.md) and the [changelog](CHANGELOG.md).

MIT licensed. See [LICENSE](LICENSE).
