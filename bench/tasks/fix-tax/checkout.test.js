import test from 'node:test';
import assert from 'node:assert';
import { total } from './checkout.js';
test('total adds 8% tax', () => assert.equal(total([50, 50]), 108));
