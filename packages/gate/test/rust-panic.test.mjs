// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, ofRule } from './helpers.mjs';

const R = 'rust-panic';

test('a bare unwrap and a stub macro in production Rust are flagged', () => {
  for (const code of [
    'fn load() -> Config { let text = std::fs::read_to_string("c.toml").unwrap(); parse(&text) }',
    'fn limit(features: &[Feature]) -> Table { Table::new(features).unwrap( ) }',
    'fn sync() -> Result<(), Error> { todo!() }',
    'fn export(&self) -> Vec<u8> { unimplemented!("later") }',
  ]) {
    assert.equal(ofRule(run('src/proxy.rs', code), R).length, 1, code);
  }
});

test('expect with a reason, fallbacks and ? pass', () => {
  for (const code of [
    'fn f() -> Regex { Regex::new("^a+$").expect("literal pattern is valid") }',
    'fn f() -> u32 { read().unwrap_or(0) }',
    'fn f() -> Vec<u8> { read().unwrap_or_default() }',
    'fn f() -> Result<u32, Error> { let n = read()?; Ok(n) }',
    '// a comment that says .unwrap() is banned\nfn f() {}',
    'fn f() -> &\'static str { "call .unwrap() later" }',
  ]) {
    assert.equal(ofRule(run('src/proxy.rs', code), R).length, 0, code);
  }
});

test('tests may unwrap: test paths and inline #[cfg(test)] modules', () => {
  const unwrap = 'fn t() { read().unwrap(); }';
  assert.equal(ofRule(run('tests/proxy.rs', unwrap), R).length, 0);
  assert.equal(ofRule(run('src/build.rs', unwrap), R).length, 0);
  assert.equal(ofRule(run('src/proxy.rs', `fn g() {}\n#[cfg(test)]\nmod tests {\n  ${unwrap}\n}`), R).length, 0);
  assert.equal(ofRule(run('src/proxy.rs', `#[cfg(test)]\nmod tests;\n${unwrap}`), R).length, 1);
  for (const path of ['src/http/tests.rs', 'src/http/test.rs', 'src/http/proxy_tests.rs', 'src/test_helpers.rs']) {
    assert.equal(ofRule(run(path, unwrap), R).length, 0, path);
  }
});

test('a module whose cfg needs `test` is a test module; one that a release build also compiles is not', () => {
  const unwrap = 'fn t() { read().unwrap(); }';
  const inModule = (/** @type {string} */ attrs) => ofRule(run('src/wal.rs', `fn g() {}\n${attrs}\nmod tests {\n  ${unwrap}\n}`), R).length;
  for (const attrs of [
    '#[cfg(all(test, not(miri)))]',
    '#[cfg(all(test, target_os = "macos"))]',
    '#[cfg(all(unix, all(test, feature = "bench")))]',
    '#[cfg(any(test, fuzzing))]\n#[cfg(all(test, not(loom)))]',
  ]) {
    assert.equal(inModule(attrs), 0, attrs);
  }
  for (const attrs of ['#[cfg(not(test))]', '#[cfg(any(test, feature = "testing"))]', '#[cfg(all(not(test), unix))]', '#[cfg(feature = "test")]']) {
    assert.equal(inModule(attrs), 1, attrs);
  }
});

test('a function or impl block compiled only for tests may unwrap; the code after it may not', () => {
  const lines = (/** @type {string} */ code) => ofRule(run('src/index.rs', code), R).map((x) => x.line);
  const after = '\nfn prod() -> u8 { parse().unwrap() }';
  for (const item of [
    '#[cfg(test)]\npub(crate) fn for_test(n: usize) -> Index { Index::new(n).unwrap() }',
    '#[cfg(test)]\nimpl quickcheck::Arbitrary for Index {\n  fn arbitrary(g: &mut Gen) -> Index { Index::new(g.size()).unwrap() }\n}',
    '#[cfg(all(test, not(miri)))]\nasync fn seed() { db().await.unwrap(); }',
    '#[cfg(any(test, fuzzing))]\nmod list {\n  #[test]\n  fn drain() { pop().unwrap(); }\n}',
    '#[tokio::test(flavor = "multi_thread")]\nasync fn serves() { get().await.unwrap(); }',
    '#[cfg(test)]\nmacro_rules! fixture { () => { load().unwrap() }; }',
    // A test fn in a macro template has no body of its own to span.
    'macro_rules! gen { ($b:block) => {\n  #[test]\n  fn t() $b\n} }',
    // Test-generating macros (RustCrypto's `new_test!`, tokio's, quick-xml's) name the item from a metavariable.
    'macro_rules! new_test { ($name:ident) => {\n  #[test]\n  fn $name() { load().unwrap(); }\n} }',
    'macro_rules! cases { ($name:ident) => {\n  #[cfg(test)]\n  mod $name {\n    fn t() { load().unwrap(); }\n  }\n} }',
  ]) {
    assert.deepEqual(lines(item + after), [item.split('\n').length + 1], item);
  }
  // A cfg that a release build also compiles, or any other attribute, keeps the item production code.
  for (const attrs of ['#[cfg(not(test))]', '#[cfg(any(test, feature = "testing"))]', '#[inline]', '#[cfg_attr(test, allow(dead_code))]']) {
    assert.deepEqual(lines(`${attrs}\nfn f() -> u8 { parse().unwrap() }`), [2], attrs);
  }
});

test('a raw string with quotes and braces does not hide where the test module ends', () => {
  const code = 'fn f() {}\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn t() { scan(&[br#"{"error":{"m":"\\"x\\""}}"#]).unwrap(); }\n}\nfn g() -> u8 { parse().unwrap() }';
  const v = ofRule(run('src/scan.rs', code), R);
  assert.deepEqual(v.map((x) => x.line), [7]);
});

test('Rust literals the JS stripper misreads neither hide an unwrap nor invent one', () => {
  const lines = (/** @type {string} */ code) => ofRule(run('src/scan.rs', code), R).map((x) => x.line);
  // A byte literal brace must not keep the test module open to the end of the file.
  assert.deepEqual(lines("#[cfg(test)]\nmod tests {\n  fn t() { let c = b'{'; }\n}\nfn prod() { x.unwrap(); }"), [5]);
  // `r"` closing a string is not a raw string swallowing the code after it.
  assert.deepEqual(lines('fn f() {\n  let a = "use r";\n  let v = x.unwrap();\n  let t = "b";\n}'), [3]);
  // A string spanning lines is still a string on its second line.
  assert.deepEqual(lines('const HELP: &str = "usage:\n  never call x.unwrap() here\n";\nfn f() {}'), []);
  assert.deepEqual(lines("fn f() -> char { let c = '\\u{1F600}'; let d = '\\''; parse().unwrap() }"), [1]);
});

test('a nested block comment ends where Rust ends it', () => {
  const lines = (/** @type {string} */ code) => ofRule(run('src/scan.rs', code), R).map((x) => x.line);
  // Code commented out together with a comment inside it stays commented out.
  assert.deepEqual(lines('fn f() {\n  /* old:\n     /* inner */\n     x.unwrap();\n  */\n  ok()\n}'), []);
  // A quote after the inner comment does not open a string that hides the real code.
  assert.deepEqual(lines('fn f() {\n  /* a /* b */ it said "use x\n  */\n  let v = y.unwrap();\n  let s = "end";\n}'), [4]);
  // `/*` inside a string opens no comment.
  assert.deepEqual(lines('fn f() {\n  let p = "a/*";\n  let v = y.unwrap();\n}'), [3]);
});

test("a lock's unwrap is the idiom; the same call on a value is not", () => {
  for (const code of [
    'fn f(s: &Mutex<bool>) -> bool { let g = s.lock().unwrap(); *g }',
    'fn f(s: &RwLock<u8>) -> u8 { *s.read().unwrap() + *s.write( ).unwrap() }',
  ]) {
    assert.equal(ofRule(run('src/state.rs', code), R).length, 0, code);
  }
  assert.equal(ofRule(run('src/state.rs', 'fn f() -> u8 { parse().unwrap() }'), R).length, 1);
});

test('a test file named tests_<name>.rs may unwrap', () => {
  assert.equal(ofRule(run('libs/cli_parser/src/tests_full.rs', 'fn t() { parse().unwrap(); }'), R).length, 0);
  assert.equal(ofRule(run('src/testing.rs', 'fn t() { parse().unwrap(); }'), R).length, 1);
});
