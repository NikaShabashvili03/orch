import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadKeybindings, keyName, actionFor, DEFAULT_BINDINGS } from '../src/keys.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-keys-'));
process.env.ORC_HOME = home;

test('keyName', () => {
  assert.equal(keyName({ name: 'o', ctrl: true }), 'ctrl+o');
  assert.equal(keyName({ name: 'v', meta: true }), 'alt+v');
  assert.equal(keyName({ name: 'tab', shift: true }), 'shift+tab');
  assert.equal(keyName({ name: 'a' }), 'a');
  assert.equal(keyName({}), '');
});

test('defaults without a file', () => {
  assert.deepEqual(loadKeybindings(), DEFAULT_BINDINGS);
  assert.equal(actionFor(loadKeybindings(), { name: 'o', ctrl: true }), 'workflows');
  assert.equal(actionFor(loadKeybindings(), { name: 'x', ctrl: true }), null);
});

test('user file rebinds and frees the default key', () => {
  fs.writeFileSync(path.join(home, 'keybindings.json'), JSON.stringify({ 'ctrl+w': 'workflows', 'Meta+V': 'pasteImage' }));
  const b = loadKeybindings();
  assert.equal(b['ctrl+w'], 'workflows');
  assert.equal(b['ctrl+o'], undefined);
  assert.equal(b['alt+v'], 'pasteImage');
  assert.equal(b['ctrl+b'], 'background');
});
