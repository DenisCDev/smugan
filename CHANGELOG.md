# Changelog

All notable changes to Smugan are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/). While the version is 0.x, a minor
release may break compatibility; when that happens, the entry goes under
**Changed** and includes the migration step.

## [Unreleased]

### Fixed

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
