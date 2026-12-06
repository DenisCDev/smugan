# Changelog

All notable changes to Smugan are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/). While the version is 0.x, a minor
release may break compatibility; when that happens, the entry goes under
**Changed** and includes the migration step.

## [Unreleased]

### Changed

- **Acceptance criteria and fresh-context tasks are end-to-end slices, not
  layers.** Nothing stopped a contract from listing a feature's layers as
  separate criteria, and the executor split work by criterion, so it could
  build the schema, then the API, then the UI, and the first point where the
  feature could be run was the last task. A criterion is now a behavior that
  crosses every layer it needs, and when a contract still lists one behavior's
  layers apart, the executor gives them to a single task. Each task can then be
  run and checked on its own (a request, a screen, a test).

### Fixed

- **`secrets` no longer reads a route or file path as a secret literal.**
  A route table (`password: "/v1/auth/password"`,
  `apiKeyState: "/v1/admin/providers/api-key/state"`) or a helper's
  location (`apiKeyHelper: "/usr/local/bin/key-helper"`) under a key named
  like a credential was blocked as a hardcoded secret. A value made of two or
  more lowercase path segments of words, with digits only in short pieces
  such as `v1`, now counts as a name. Base64, hex and base36 behind a slash
  are still flagged; a password written as a path of plain words
  (`"/correct/horse/battery/staple"`) no longer is.
- **`no-any` no longer reads English prose in JSX text as an `any` type.**
  Text such as "as well as any other applicable legislation" in a terms or
  privacy page matched `as any`, and "Note: any change" matched `: any`, so
  writing that copy in a `.tsx` file was blocked. A type `any` is followed
  by punctuation or by an operator word (`as`, `satisfies`, `in`,
  `instanceof`, `extends`), never by another word, so an `any` followed by
  any other word now passes; `(x as any).y`, `x as any as T`,
  `key as any in obj` and `f(x: any)` are still flagged.
- **`swallowed-error` no longer flags an empty `Err(_)` arm in a match on a
  borrow.** In `match &result { Ok(_) => after(), Err(_) => {} }` followed by
  `result` (or `?` on it), the match only adds a side effect on success; the
  error stays with its owner and still reaches the caller, yet the arm was
  blocked as a swallowed error. The function body must hand the borrowed name
  on whole after the match, at its own level: as its tail value, with `?` or
  with `return`. A borrowed temporary (`match &fs::write(..)`), a binding
  never handed on, handed on only inside a branch, a closure or a block that
  is not a function body (a spawned task, `let _ = { … }`), converted
  (`result.ok()`, `result.unwrap_or_default()`), shadowed or reassigned, a
  borrow answered with an empty value (`Err(_) => Vec::new()`) and an owned
  `match result { ... Err(_) => {} }` are still flagged.
- **`fixed-wait` catches a long wait whose length is built from
  constants.** `setTimeout(settle, (IDLE_SECONDS + 5) * 1000)` passed,
  because only a literal duration counted. The smallest value the expression
  can take (numbers, names, `+`, `*` and parentheses, with each name as 0)
  now decides, and the message says "at least N ms". A duration with a call,
  `-`, `/` or a ternary, or whose smallest value is 0 (`seconds * 1000`),
  still passes.
- **`fetch-timeout` no longer reports a `fetch()` in an Electron renderer
  as a server call.** Files under `src/renderer/` (electron-vite's renderer
  root) run in a Chromium window, but only those using React hooks were
  recognized as browser code, so a plain module there was blocked for a
  missing deadline. A `server/` or `api/` folder, Vike's `+` files and a
  `*.server.*` or `server.*` file inside `src/renderer/` are still checked.
- **`db-naming` reads a trigger's name after `if not exists`.** SQLite and
  D1 migrations write `CREATE TRIGGER IF NOT EXISTS name`, and the check took
  `IF` as the trigger's name, so writing such a migration was blocked as a
  name that is not snake_case, while the real name went unchecked. The name
  is now read after `if not exists`, `temp`, `or replace` (Postgres 14) and
  `constraint`, so `create or replace trigger` and `create constraint
  trigger`, which were skipped before, are checked by name too.
- **`dead-imports` no longer asks to remove the factory a JSX pragma
  names.** With `/** @jsx jsx */` (Emotion) or `/** @jsx h */` and
  `/** @jsxFrag Fragment */` (Preact), every JSX element compiles to a call
  of that import, but the name never appears in the code, so writing such a
  file was blocked as an unused import, and removing the import breaks every
  element. The name a `@jsx` or `@jsxFrag` pragma gives now counts as used
  (`React` for `@jsx React.createElement`); `@jsxImportSource` declares no
  binding and changes nothing.
- **`secrets` no longer reads OpenSSH's security-key certificate algorithm
  names as OpenAI keys.** `sk-ecdsa-sha2-nistp256-cert-v01@openssh.com` and
  `sk-ssh-ed25519-cert-v01@openssh.com`, as Go's `x/crypto/ssh` and SSH
  tools in Go, TypeScript and Python write them, were blocked. Only the
  `@openssh.com` suffix is excused: a key used as URL credentials
  (`https://sk-…@host`) or written after one of those names on the same line
  is still flagged.

- **`swallowed-error` lets an `Err(_)` through when a guarded arm of the
  same match already hands the error on.** In `Err(e) if !ignore_errors =>
  return Err(e), Err(_) => {}` (cssparser, schemars) or `Err(e) if
  first.is_none() => first = Some(e), Err(_) => {}` (time), the empty arm is
  the deliberate other side of the guard, and it was blocked as a swallowed
  error. A guarded arm that drops the error too (`Err(e) if retryable(&e) =>
  continue`) still leaves the `Err(_)` flagged.
- **`secrets` flags a private key only when its body is there.** Any line
  holding a `-----BEGIN … PRIVATE KEY-----` header was blocked, so code that
  only names the format (`pem.includes(header)`, a `replace` that strips the
  header, `starts_with` in Rust, a doc comment showing the header) was
  refused as a committed key. The header now needs a base64 body, or the
  `Proc-Type` line of an encrypted key, within the next few lines, however
  the language joins them.
- **The Rust checks skip tests generated by a macro.** A `macro_rules!` that
  writes one test per case names it from a metavariable
  (`#[test] fn $name() { ... }`, as in RustCrypto's `new_test!`), and the
  Rust checks read a function or module name only as a plain identifier, so
  an `.unwrap()` in that test was blocked as production code. A `$name` now
  counts as the item's name.
- **The Rust checks skip functions and impl blocks compiled only for
  tests.** `rust-panic` and `swallowed-error` skipped only whole test modules,
  so an `.unwrap()` in a test helper gated on its own
  (`#[cfg(test)] fn new_for_test()`, `#[cfg(test)] impl Arbitrary for T`) or
  in a `#[test]` function outside a test module was blocked as production
  code. A function, impl block or `macro_rules!` under a `cfg` that holds only
  in a test build, and any `#[test]` or `#[tokio::test]` function, now count
  as test code.
- **The Rust checks treat a module compiled only for tests as a test
  module.** `rust-panic` and `swallowed-error` skipped an inline module only
  under the exact `#[cfg(test)]`, so a test module gated as
  `#[cfg(all(test, not(miri)))]` or `#[cfg(all(test, target_os = "macos"))]`
  had its `.unwrap()` calls blocked as production code. Any `cfg` that holds
  only in a test build now counts, also when stacked with other attributes;
  `any(test, ...)` and `not(test)` still count as production, since a release
  build can compile them.
- **`swallowed-error` no longer reads a non-empty string as `""`.** An arm
  that falls back to a message, such as `Err(_) => "unknown"`, was blocked as
  if it answered an empty string, and the message quoted `""` instead of the
  code. Only an empty string is flagged now, as the reference already said.
- **The Rust checks end a nested block comment where Rust ends it.** Rust
  block comments nest, but `rust-panic` and `swallowed-error` ended one at its
  first `*/`. Code commented out together with a comment inside it came back
  as code, so a dead `.unwrap()` there was blocked; and a quote in that text
  opened a string that hid the real code after it, so a new production
  `.unwrap()` passed. Block comments are now read with their nesting, in the
  same pass as Rust strings, so `/*` inside a string still opens nothing.
- **The Rust checks read byte literals and multi-line strings as Rust does.**
  `rust-panic` and `swallowed-error` hand Rust to the JS stripper, which took
  a byte literal (`b'{'`) for an apostrophe, ended a string at its first line
  break, and could start a raw string at a string's closing `r"`. A brace in a
  byte literal kept a `#[cfg(test)]` module open to the end of the file, so a
  new production `.unwrap()` after it passed; text inside a multi-line string
  (a help message that mentions `.unwrap()`) was blocked as code. Rust
  comments, strings, char and byte literals and lifetimes are now read in one
  left-to-right pass before the JS stripper runs.

## 0.23.0 - 2026-11-30

First public release.
