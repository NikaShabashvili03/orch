import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyTheme, themeNames } from '../src/theme.js';

test('themeNames', () => assert.deepEqual(themeNames(), ['dark', 'light', 'colorblind', 'mono']));

test('applyTheme mutates k; unknown name is rejected', () => {
  process.env.FORCE_COLOR = '1';
  const k = { red: (s) => s, green: (s) => s };
  assert.equal(applyTheme(k, 'nope'), false);
  assert.equal(applyTheme(k, 'colorblind'), true);
  assert.equal(k.red('x'), '\x1b[38;5;208mx\x1b[0m');
  assert.equal(k.green('x'), '\x1b[38;5;33mx\x1b[0m');
  applyTheme(k, 'dark');
  assert.equal(k.red('x'), '\x1b[31mx\x1b[0m');
});

test('no color without TTY/FORCE_COLOR', () => {
  delete process.env.FORCE_COLOR;
  process.env.NO_COLOR = '1';
  const k = {};
  applyTheme(k, 'dark');
  assert.equal(k.red('x'), 'x');
  delete process.env.NO_COLOR;
});
