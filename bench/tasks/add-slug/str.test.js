import test from 'node:test';
import assert from 'node:assert';
import { capitalize, slugify } from './str.js';
test('capitalize', () => assert.equal(capitalize('abc'), 'Abc'));
test('slugify', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world');
  assert.equal(slugify('  A  b--c '), 'a-b-c');
});
