import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { cartLine } from './cart.js';
import { invoiceLine } from './invoice.js';
test('behaviour kept', () => { assert.equal(cartLine('Tea', 250), 'Tea: $2.50'); assert.equal(invoiceLine('Tea', 250), 'Tea - $2.50'); });
test('toFixed(2) only in money.js', () => {
  assert.ok(fs.existsSync('money.js'));
  assert.ok(!/toFixed/.test(fs.readFileSync('cart.js', 'utf8')));
  assert.ok(!/toFixed/.test(fs.readFileSync('invoice.js', 'utf8')));
  assert.ok(/toFixed/.test(fs.readFileSync('money.js', 'utf8')));
});
