import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadHistory, appendHistory, trimHistory, HISTORY_FILE } from '../src/history.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orc-hist-'));

test('history: lines are appended and read back, multi-line prompts survive', () => {
  const dir = tmp();
  assert.deepEqual(loadHistory(dir), []);
  appendHistory(dir, 'first');
  appendHistory(dir, 'two\nlines');
  appendHistory(dir, '   '); // blank: not saved
  appendHistory(dir, 'გამარჯობა');
  assert.deepEqual(loadHistory(dir), ['first', 'two\nlines', 'გამარჯობა']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('history: a torn line and repeated entries are skipped', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, '.orc'));
  fs.writeFileSync(path.join(dir, '.orc', HISTORY_FILE), '"a"\n"a"\n{broken\n"b"\n');
  assert.deepEqual(loadHistory(dir), ['a', 'b']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('history: keeps the newest 500 and trims a file that grew far past that', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, '.orc'));
  const file = path.join(dir, '.orc', HISTORY_FILE);
  fs.writeFileSync(file, `${Array.from({ length: 1200 }, (_, i) => JSON.stringify(`p${i}`)).join('\n')}\n`);
  const list = loadHistory(dir);
  assert.equal(list.length, 500);
  assert.equal(list.at(-1), 'p1199');
  trimHistory(dir);
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 500);
  fs.rmSync(dir, { recursive: true, force: true });
});
