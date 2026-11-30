import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBRL } from './format.ts';

test('formats cents as reais', () => {
  assert.equal(formatBRL(500), 'R$ 5,00');
  assert.equal(formatBRL(1990), 'R$ 19,90');
});
