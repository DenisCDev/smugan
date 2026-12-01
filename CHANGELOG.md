# Changelog

All notable changes to Smugan are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/). While the version is 0.x, a minor
release may break compatibility; when that happens, the entry goes under
**Changed** and includes the migration step.

## [Unreleased]

### Fixed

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
