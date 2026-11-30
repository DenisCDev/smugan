import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBRL } from '../src/format.ts';

test('reais keep the thousands separator', () => {
  assert.equal(formatBRL(180000), 'R$ 1.800,00');
  assert.equal(formatBRL(123456789), 'R$ 1.234.567,89');
  assert.equal(formatBRL(500), 'R$ 5,00');
});
