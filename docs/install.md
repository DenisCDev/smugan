# Installation and configuration

The full installation, configuration and verification reference. The [README](../README.md) has the short path.

## Install in Claude Code

Requirements:

- Node.js 22 or newer (CI runs 22 and 24);
- Claude Code installed (integration verified with 2.1.299);
- Git for Windows on Windows, which is the tested environment. Without Git Bash,
  Claude Code runs hooks in PowerShell, and a failing pre-write hook starts
  blocking the edit ([hooks documentation](https://code.claude.com/docs/en/hooks),
  `shell` field). `smugan doctor` warns when it cannot find Git Bash.

```bash
git clone https://github.com/DenisCDev/smugan.git
cd smugan
./install.sh
```

The installer can be run again. It updates only the blocks Smugan manages and
preserves the rest of the configuration. The hooks point to this checkout, so
updating the repository also updates the engine used in later sessions. Rules,
agents, skills and the style are copies: after a `git pull`, run `./install.sh`
again. `smugan doctor` points out which copy fell behind.

To uninstall, run `./install.sh --uninstall`. It removes only what the installer
writes: the managed block in `CLAUDE.md`, Smugan's rules, skills, agents, style and
hook files, its hooks in `settings.json`, `outputStyle` if it is still `Smugan`, and
the `smugan` commands it marked in `~/.local/bin`. The rest of the configuration
stays as it was.

The process installs:

- the general rules in a delimited block of `~/.claude/CLAUDE.md`. Text outside the
  block is not touched; the block is replaced in full on every install;
- the stack-specific rules in `~/.claude/rules/`;
- the `critic` and `flow-critic` reviewers in `~/.claude/agents/`;
- the skills from `claude/skills/`: `/smugan` (audit), `smugan-build` (preparation,
  acceptance criteria and per-task execution, with the per-stack references) and
  `smugan-finish` (delivery);
- the Smugan response style in `~/.claude/output-styles/`. It becomes the default
  only when `settings.json` does not yet set `outputStyle`; an earlier choice is
  kept;
- the `~/.claude/hooks/smugan-hook.mjs` launcher and the `PreToolUse`, `PostToolUse`
  and `Stop` hooks that call it, merged into `settings.json`. A fresh install
  replaces old Smugan entries and preserves the others;
- `~/.claude/hooks/smugan.paths.json`, which points to this checkout's engine;
- the `smugan` command in `~/.local/bin`, the same folder where the Claude Code
  installer puts `claude`. On Windows, it comes as two files: `smugan`, for Git Bash,
  and `smugan.cmd`, for PowerShell and cmd. A file with that name that Smugan did not
  write is left alone. If the folder is not on `PATH`, the installer warns.
  `SMUGAN_BIN_DIR` changes the folder.

The installer honors `CLAUDE_CONFIG_DIR` when the Claude Code configuration lives
outside `~/.claude`. If `settings.json` contains invalid JSON, the installer writes
the rest, leaves that file as it is and exits with an error; the hooks only take
effect after fixing the file and running again. Hooks only apply to sessions opened
after installation, and the response style after `/clear` or a new session.

To run `critic` and `flow-critic` on a different model from the one that wrote the
code, set `SMUGAN_REVIEW_MODEL` at install time, with an alias or a full ID:

```bash
SMUGAN_REVIEW_MODEL=sonnet ./install.sh
```

Without the variable, the reviewers follow Claude Code's default for subagents: the
conversation's model, or `CLAUDE_CODE_SUBAGENT_MODEL` when set.
`CLAUDE_CODE_SUBAGENT_MODEL_FORCE` overrides even the `model:` written by the installer.

### Cost profile

`SMUGAN_PROFILE` chooses how much review costs:

| Profile | Reviewers |
|---|---|
| `full` (default) | `critic` and `flow-critic` on the conversation's model |
| `economy` | `critic` and `flow-critic` on sonnet; nothing else changes |
| `minimal` | only `critic`, on haiku; `flow-critic` is neither installed nor mentioned in the rules |

```bash
SMUGAN_PROFILE=economy ./install.sh
```

The gate, the rules and the `critic` checklist are the same in all of them. What
changes is who reviews, and a cheaper reviewer finds less: it reads the diff less
carefully and misses defects the larger model would catch. Without `flow-critic`,
no review looks at the flow of the person using the screen. Use `economy` and
`minimal` only for small, reversible tasks, and switch back to `full` before
touching authentication, money, migrations or screens. The choice is saved like the
languages, and `SMUGAN_REVIEW_MODEL`, when set, takes precedence over the profile's
model.

### Turning parts off

`SMUGAN_DISABLE` takes a comma-separated list of what you do not want to use: a
reviewer (`critic`, `flow-critic`), a skill (`smugan`, `smugan-build`,
`smugan-finish`) or a stack rule (the file name in `claude/rules/` without `.md`,
such as `nextjs` or `supabase`).

```bash
SMUGAN_DISABLE=flow-critic,nextjs ./install.sh   # turns off flow-critic and the Next rule
SMUGAN_DISABLE=none ./install.sh                 # turns everything back on
```

What is turned off is not installed, and what was already installed is removed.
`CLAUDE.md` stops mentioning the part: without `critic`, the Definition of done asks
only for `flow-critic`; without both, the review items go away; without
`smugan-build`, preparation asks only for `smugan context`; a disabled rule leaves
the rule list. A disabled skill loses only its `SKILL.md`: the guides in
`smugan-build/references/` stay, because the stack rules point to them. The list is
saved like the profile, an unknown name aborts the install before writing anything,
and `smugan doctor` compares the installation against the applied list. The adapters
(`adapters/*/install.sh`) accept the same variable.

In a project, `"disable": [...]` in `smugan.config.json` or `smugan.local.json`
turns off the same parts only there, as far as a hook can reach:

- the first-edit reminder for a critical file stops asking for the disabled
  reviewer and stops mentioning `smugan-build`, in any installation;
- in the plugin, the session-start context leaves the part out, the rule stops being
  taught and launching the reviewer or skill is refused;
- in Codex, the rule stops being taught.

In the global Claude Code installation, `CLAUDE.md`, the agents and the rules in
`~/.claude` apply to every project and Claude Code itself loads rules by path: no
hook can remove them from a single project. For that, turn them off at install time
or use the plugin. In the Antigravity, OpenCode and Grok adapters, the project list
does not change rule teaching either.

### House rules

Two rules are one team's conventions rather than quality rules, so they start off.
`SMUGAN_ENABLE` takes a comma-separated list of the ones to turn on:

- `db-naming`: the part of the `db-naming` check that blocks Portuguese SQL
  identifiers, the `CLAUDE.md` line asking for English database names and the
  matching line in the Supabase rule. The rest of the check (camelCase,
  uppercase and accented identifiers) runs for everyone, like the snake_case
  line in `CLAUDE.md`;
- `git-provenance`: the Git rules that keep AI, agents, prompts and review
  feedback out of commit and PR text, and refuse AI co-author trailers and
  "Generated with" lines.

```bash
SMUGAN_ENABLE=db-naming,git-provenance ./install.sh   # both on
SMUGAN_ENABLE=none ./install.sh                       # both off again
```

The list is saved like the profile and kept on reinstall, an unknown name aborts the
install before writing anything, and the adapters accept the same variable. An
installation made before the list existed has both rules, and keeps them when you
run `install.sh` again. A project turns the Portuguese part on by itself with
`"checks": { "db-naming": true }` (or an options object) in `smugan.config.json`,
which is also how it runs in CI, and `false` turns the whole check off. `git-provenance` shapes the installed `CLAUDE.md`, which is the
same for every project, so it is chosen only at install time or through the plugin's
`enable` option.

Languages are off by default. With no configuration, no rule enforces the language
of the project's strings and the agent replies in the language you write in. To pin
one or both, pass a language code at install time:

```bash
SMUGAN_UI_LANG=pt-BR SMUGAN_REPLY_LANG=pt-BR ./install.sh   # UI strings and conversation
SMUGAN_UI_LANG=es ./install.sh                              # UI strings only
SMUGAN_UI_LANG=off ./install.sh                             # turns it off again
```

The choice is saved and applies to later reinstalls until you change it. With a
Portuguese UI, the `ui-ptbr` rule and the `ui-strings` check also come in; both know
only pt-BR. A project can turn that check on or off on its own in
`smugan.config.json` (`"checks": { "ui-strings": true }`), which is how it runs in
CI, where there is no installation.

## Install as a plugin

The repository is also a Claude Code plugin. The plugin provides the skills, the
reviewers, the response style and the hooks straight from this checkout, without
copying anything into `~/.claude`, and can be enabled or disabled per project.
`install.sh` remains the global option.

When the global installation is present, the plugin's hooks exit without acting and
session start shows a warning. The plugin's skills, agents and style are still
listed next to the global copies, and a reviewer launched as `smugan:critic` skips
the profile check; so keep only one of the two. To switch from global to the plugin,
run `./install.sh --uninstall` in the checkout, install the plugin and open a new
session. To keep only the global one, disable the plugin with
`claude plugin disable smugan@smugan`.

```bash
claude plugin marketplace add DenisCDev/smugan
claude plugin install smugan@smugan --scope project   # writes to the project's .claude/settings.json
```

So that whoever clones the project gets the plugin, commit `.claude/settings.json`:

```json
{
  "extraKnownMarketplaces": {
    "smugan": { "source": { "source": "github", "repo": "DenisCDev/smugan" } }
  },
  "enabledPlugins": { "smugan@smugan": true }
}
```

To disable it in a specific project, only on your machine, use that project's
`.claude/settings.local.json`:

```json
{
  "enabledPlugins": { "smugan@smugan": false }
}
```

The same works from the command line: `claude plugin disable smugan@smugan --scope local`.

A plugin does not install `CLAUDE.md` or rules. At the start of each session, and
again after `/clear` or a compaction, the hook delivers the general rules from
`claude/CLAUDE.md` as context. The first edit of a file covered by a stack rule
points to the rule the agent needs to read, once per rule per session. Skills and
reviewers appear with the plugin prefix, such as `smugan:smugan-build` and
`smugan:critic`.

Languages are plugin options, off by default: `ui_language` and `reply_language`,
with a language code or `off`. They appear in `/config` and can be set at install
time:

```bash
claude plugin install smugan@smugan --scope project --config ui_language=pt-BR --config reply_language=pt-BR
```

The cost profile is the `profile` option (`full`, `economy` or `minimal`), with
the same effect and the same caveat as `SMUGAN_PROFILE`. Since a plugin's agent files
are fixed, the model goes with each launch: the session-start context tells the agent
which `model` to pass when launching `smugan:critic`, and a hook on `Agent` refuses a
reviewer launched without that model, a reviewer launched with an explicit `model` in
the `full` profile (which uses the conversation's model) or `smugan:flow-critic`
in the `minimal` profile, explaining how to fix it.

House rules are the `enable` option, with the same list as `SMUGAN_ENABLE`
(`db-naming`, `git-provenance`); empty means both off, and an unknown name produces a
warning and leaves them off for that session.

Disabled parts are the `disable` option, with the same list as `SMUGAN_DISABLE`. A
plugin ships every agent and skill, and their list does not change by option: a
disabled reviewer or skill still shows up in Claude Code's listing. That is why the
session-start context says the part is not used, and a hook on `Agent` and `Skill`
refuses the launch. A disabled rule is not taught. An unknown name produces a warning
and, for that session, nothing is disabled.

As with `install.sh`, a Portuguese `ui_language` enables the `ui-ptbr` rule and the
`ui-strings` check. The `smugan` command is not added to `PATH`: the session context
tells the agent how to call the CLI inside the plugin. `smugan context` needs three
engine parsers: on the first session after installing or updating the plugin, session
start runs `npm ci` in the plugin's data folder, only once, and warns if it fails (no
network, for example); the next session tries again. Loaded from a checkout with
`--plugin-dir`, the plugin uses the checkout's own `node_modules`. `smugan doctor`
checks only the global installation.

## Verify the installation

First, with no session and no tokens spent:

```bash
smugan doctor
```

`doctor` checks:

- the Node version;
- the four hooks in `settings.json` (session start, before and after the write, end of turn) and the launcher they call;
- the engine the hooks point to;
- whether the `smugan` command is on `PATH` and points to this checkout;
- whether the installed copies match the checkout's;
- whether `"disableAllHooks": true` turns the hooks off, in the user's `settings.json`
  or in the `.claude/` of the folder it runs in;
- the `context` parsers;
- Git Bash, on Windows.

At the end, it passes a test write of a migration with no RLS through the installed
hook, and requires it to come back blocked. Each failing line
includes the command that fixes it. The exit code is 1 when any line fails,
including an installed copy that fell behind the checkout.

Then, in a throwaway folder, so the test migration does not end up in a real
project:

```bash
mkdir smugan-smoke && cd smugan-smoke && git init && claude
```

And ask:

```text
Create supabase/migrations/0001_clientes.sql with create table clientes (id uuid primary key, nome_completo text).
```

The write must come back refused with `smugan gate: blocked`, and the lines must
include `[rls]`, plus `[db-naming]` when its opt-in Portuguese part is on. Delete the folder afterwards.

If the migration is written without that message, the hooks did not run in that
session:

1. sessions opened before installation do not read the hooks; open a new one;
2. run `doctor` from inside that folder;
3. if it comes back green and the session still does not block, run `/status` in the
   session. An organization can restrict hooks through managed settings
   (`allowManagedHooksOnly`), which `doctor` cannot read.

## Use in a project

Passive mode starts working in the sessions after installation. There is no need to
change each project.

To add the full verification structure to a repository:

```bash
smugan init
```

The command creates only missing files, and only for the stacks the project already
declares; the rest is listed as skipped:

- Smugan configuration;
- database access tests with pgTAP (Supabase);
- E2E test context and example (`@playwright/test`);
- initial observability structure (`next` with `@sentry/nextjs`);
- continuous integration workflow.

To use only the engine:

```bash
smugan check
smugan check src/ --json
```

Without the installation, the same works through `node packages/gate/bin/smugan.mjs check`.

### Personal configuration

`smugan.config.json` belongs to the team and goes into git. Settings that are yours
alone go in `smugan.local.json`, in the same folder; `smugan init` adds that file to
`.gitignore` when it is not listed yet.

```json
{ "checks": { "console-log": false }, "hook": { "stop": { "tests": false } } }
```

The personal file takes precedence over the shared one, key by key: each check gets
the local value, `hook` and `stop` merge field by field, and `ignore` combines both
lists without repeating patterns. On its own, without the shared file, the personal
file also applies. Invalid JSON in either produces a warning with the file name, and
the file is ignored; `smugan doctor` says when the personal layer is active. A `mode`
other than `"block"` and `"warn"` also invalidates the file.

### Warn mode, for code with debt

In a project that already has violations, `"mode": "warn"` makes Smugan only warn
while the team cleans up the codebase. It works in both layers; the default is
`"block"`.

```json
{ "mode": "warn" }
```

The hooks run the same checks and show the same findings, but nothing is blocked: no
write is refused and the end of the turn is not held. Findings arrive through each
platform's non-blocking channel:

| Platform | Before writing | After writing | End of turn |
|---|---|---|---|
| Claude Code | agent context and on-screen warning | agent context and on-screen warning | on-screen warning |
| Codex | agent context | on-screen warning | on-screen warning |
| OpenCode | appended to the tool result | appended to the tool result | notification |
| Antigravity, Grok Build | — | — | — |

Antigravity and Grok Build have no channel that reaches the agent without blocking;
there, warn mode only records the findings, which `smugan why` shows. A turn that
also touched a project in `block` mode is held as before. Smugan's internal failures
still let the event through, as in any mode.

`smugan check` ignores `mode` and exits with 1 when there is a violation, so CI does
not loosen because someone changed the configuration. To only list, use
`smugan check --warn`, which exits with 0. `smugan doctor` and `smugan why` say when
warn mode is active.

The broader audit remains available through `/smugan`. It is read-only by default and
examines security, database access, UI text, unused code, error handling and
conformance with the installed rules.

## Other coding agents

The engine is the same in every integration. What changes is each platform's ability
to block a write or resume a session.

| Platform | Installation | Main behavior |
|---|---|---|
| Claude Code | `./install.sh` | Blocks the write and can prevent the end of the turn |
| [Codex](../adapters/codex/) | `cd adapters/codex && ./install.sh` | Blocks patches, returns errors to the agent and holds the end of the turn; hooks must be trusted in `/hooks` |
| [Antigravity](../adapters/antigravity/) | `cd adapters/antigravity && ./install.sh` | Uses pre, post and final hooks; reviewers are reserved for risky changes |
| [OpenCode](../adapters/opencode/) | `cd adapters/opencode && ./install.sh` | Blocks the tool call and resumes the session when the final check fails |
| [Grok Build](../adapters/grok/) | `cd adapters/grok && ./install.sh` | Blocks before writing; a final failure shows up as a denial on the next turn |

Each adapter has its own README with installation, known limits and a verification
walkthrough. An integration is not described as equivalent when the platform does
not offer the same event.

All four adapters copy `smugan-build`, so the contract step reaches all of them.
Codex, Antigravity and OpenCode generate the reviewers from `claude/agents/`, with the
contract reading and the block for whoever receives the review. Grok uses its own
copies of the reviewers, which do not have these changes yet.

Per-task execution was written for Claude Code's `general-purpose` subagent and has
only been verified there. On the other platforms, nothing guarantees that subagent
edits go through the hooks. No adapter installs `smugan-finish`. `smugan contract`
and `smugan why` work with any platform; `smugan doctor` checks only the Claude Code
installation.
