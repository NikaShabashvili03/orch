import test from 'node:test';
import assert from 'node:assert';
import { sumTo } from './sum.js';
test('sumTo includes n', () => { assert.equal(sumTo(4), 10); assert.equal(sumTo(1), 1); });
