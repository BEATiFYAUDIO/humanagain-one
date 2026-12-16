import test from 'node:test';
import assert from 'node:assert/strict';
import {formatCadPrice,parseCadPrice} from '../price.mjs';

test('ticket prices round-trip through the dollar form without changing stored cents', () => {
  for (const minor of [0, 1, 2000, 2001, 6500, 10_000_000]) {
    assert.equal(parseCadPrice(formatCadPrice(minor)), minor);
  }
  assert.equal(formatCadPrice(2000), '$20.00');
  assert.equal(parseCadPrice('20.5'), 2050);
});

test('ticket prices reject fractional cents and out-of-range values', () => {
  for (const value of ['$20.001', '-1.00', '20.999', '100000.01', 'abc']) {
    assert.throws(() => parseCadPrice(value));
  }
});
