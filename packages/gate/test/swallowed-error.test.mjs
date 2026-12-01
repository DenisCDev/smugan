// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, ofRule } from './helpers.mjs';

const R = 'swallowed-error';

test('an Err(_) arm that answers with nothing or an empty value is flagged', () => {
  for (const code of [
    'fn f() -> Vec<u8> { match read() { Ok(v) => v, Err(_) => Vec::new() } }',
    'fn f() -> String { match read() { Ok(v) => v, Err(_) => { String::new() } } }',
    'fn f() { match flush() { Ok(_) => {} Err(_) => {} } }',
    'fn f() -> Settings { match load() { Ok(s) => s, Err(_) => return Settings::default(), } }',
    'fn f() -> Vec<Item> { match list() { Ok(v) => v, Err(_) => vec![], } }',
    "fn f<'a>(s: &'a str) -> Vec<u8> { match read(s) { Ok(v) => v, Err(_) => Default::default() } }",
  ]) {
    assert.equal(ofRule(run('src/store.rs', code), R).length, 1, code);
  }
});

test('control flow and handled errors pass', () => {
  for (const code of [
    'fn f() -> Option<usize> { let n = match parse() { Ok(n) => n, Err(_) => return None }; Some(n) }',
    'fn f() -> bool { match probe() { Ok(_) => true, Err(_) => false } }',
    'fn f() { for x in xs { match read(x) { Ok(v) => use_it(v), Err(_) => continue } } }',
    'fn f() { match flush() { Ok(_) => {}, Err(_) => return, } }',
    'fn f() -> Vec<u8> { match read() { Ok(v) => v, Err(e) => { tracing::warn!("read failed: {e}"); Vec::new() } } }',
    'fn f() -> Result<Vec<u8>, Error> { let v = read()?; Ok(v) }',
  ]) {
    assert.equal(ofRule(run('src/store.rs', code), R).length, 0, code);
  }
});

test('tests are left alone: test paths and the #[cfg(test)] module', () => {
  const swallow = 'fn f() -> Vec<u8> { match read() { Ok(v) => v, Err(_) => Vec::new() } }';
  assert.equal(ofRule(run('tests/store.rs', swallow), R).length, 0);
  assert.equal(ofRule(run('src/store.rs', `fn g() {}\n#[cfg(test)]\nmod tests {\n  ${swallow}\n}`), R).length, 0);
  assert.equal(ofRule(run('src/store.rs', `#[cfg(test)]\n#[allow(clippy::all)]\nmod tests {\n  ${swallow}\n}`), R).length, 0);
  assert.equal(ofRule(run('src/store.rs', `#[cfg(all(test, not(miri)))]\nmod tests {\n  ${swallow}\n}`), R).length, 0);
  assert.equal(ofRule(run('src/store.rs', `#[cfg(any(test, feature = "mock"))]\nmod tests {\n  ${swallow}\n}`), R).length, 1);
});

test('a #[cfg(test)] declaration near the top does not switch the rule off for the file', () => {
  const swallow = 'fn f() -> Vec<u8> { match read() { Ok(v) => v, Err(_) => Vec::new() } }';
  assert.equal(ofRule(run('src/lib.rs', `#[cfg(test)]\nmod tests;\n${swallow}`), R).length, 1);
  assert.equal(ofRule(run('src/lib.rs', `#[cfg(test)]\nuse helpers::fake;\n${swallow}`), R).length, 1);
  assert.equal(ofRule(run('src/lib.rs', `#[cfg(test)]\nmod tests {\n  fn t() {}\n}\n${swallow}`), R).length, 1);
});

test('a lifetime does not hide the code after it', () => {
  const code = "fn f<'a>(s: &'a str) -> &'a str { s }\nfn g() -> String { match read() { Ok(v) => v, Err(_) => String::new() } }";
  const v = ofRule(run('src/a.rs', code), R);
  assert.equal(v.length, 1);
  assert.equal(v[0].line, 2);
});

test('an Err(_) arm answering with a char, byte or multi-line string literal answers a value', () => {
  for (const answer of ["'?'", "b'0'", '"could not\n read"', 'r"none"']) {
    const code = `fn f() -> T { match read() { Ok(v) => v, Err(_) => ${answer}, } }`;
    assert.equal(ofRule(run('src/a.rs', code), R).length, 0, answer);
  }
  for (const empty of ['r""', 'r#""#', 'br""']) {
    const code = `fn f() -> T { match read() { Ok(v) => v, Err(_) => ${empty}, } }`;
    assert.equal(ofRule(run('src/a.rs', code), R).length, 1, empty);
  }
});

test('an Err(_) arm answering with a one-line string passes unless the string is empty', () => {
  for (const answer of ['"unknown"', '" "', '"\\""']) {
    const code = `fn f() -> &'static str { match read() { Ok(v) => v, Err(_) => ${answer}, } }`;
    assert.equal(ofRule(run('src/a.rs', code), R).length, 0, answer);
  }
  const empty = `fn f() -> &'static str { match read() { Ok(v) => v, Err(_) => "", } }`;
  assert.equal(ofRule(run('src/a.rs', empty), R).length, 1);
});

test('only Rust files are read', () => {
  assert.equal(ofRule(run('src/a.ts', 'const x = { Err(_) => Vec::new() }'), R).length, 0);
});
