import { test } from 'node:test';
import assert from 'node:assert/strict';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { createInputFilter, decodeMouse } from '../src/rawinput.js';

function filter(opts = {}) {
  const got = { mouse: [], paste: [], cursor: [] };
  const f = createInputFilter({
    onMouse: (e) => got.mouse.push(e),
    onPaste: (t) => got.paste.push(t),
    onCursor: (c) => got.cursor.push(c),
    awaitingCursor: () => !!opts.awaiting,
  });
  return { f, got };
}

test('plain text and ordinary escape sequences pass through untouched', () => {
  const { f } = filter();
  assert.equal(f.feed('hello'), 'hello');
  assert.equal(f.feed('\x1b[A\x1b[1;5D\x1bb'), '\x1b[A\x1b[1;5D\x1bb');
  assert.equal(f.feed('\x1b'), '\x1b'); // a lone Escape key
});

test('SGR mouse reports are taken out and decoded', () => {
  const { f, got } = filter();
  assert.equal(f.feed('a\x1b[<0;10;5Mb\x1b[<0;10;5m'), 'ab');
  assert.equal(got.mouse.length, 2);
  assert.deepEqual([got.mouse[0].x, got.mouse[0].y, got.mouse[0].button, got.mouse[0].press], [10, 5, 0, true]);
  assert.equal(got.mouse[1].release, true);
});

test('wheel, modifiers and motion are decoded', () => {
  assert.equal(decodeMouse(64, 1, 1, 'M').wheel, 'up');
  assert.equal(decodeMouse(65, 1, 1, 'M').wheel, 'down');
  assert.equal(decodeMouse(0, 1, 1, 'M').button, 0);
  assert.equal(decodeMouse(2, 1, 1, 'M').button, 2);
  const e = decodeMouse(4 | 16 | 32, 1, 1, 'M');
  assert.deepEqual([e.shift, e.ctrl, e.alt, e.motion], [true, true, false, true]);
});

test('a mouse report split across two reads is not leaked as text', () => {
  const { f, got } = filter();
  assert.equal(f.feed('x\x1b[<0;1'), 'x');
  assert.equal(f.feed('2;7Mz'), 'z');
  assert.equal(got.mouse.length, 1);
  assert.equal(got.mouse[0].x, 12);
  assert.equal(got.mouse[0].y, 7);
});

test('a bracketed paste arrives as one piece, Enters and escape codes inside included', () => {
  const { f, got } = filter();
  assert.equal(f.feed('\x1b[200~line one\r\nline \x1b[A two\x1b[201~k'), 'k');
  assert.deepEqual(got.paste, ['line one\r\nline \x1b[A two']);
});

test('a paste split over several reads, even in the middle of the end marker', () => {
  const { f, got } = filter();
  assert.equal(f.feed('\x1b[200~first '), '');
  assert.equal(f.pasting, true);
  assert.equal(f.feed('second\x1b[20'), '');
  assert.equal(f.feed('1~after'), 'after');
  assert.deepEqual(got.paste, ['first second']);
  assert.equal(f.pasting, false);
});

test('the cursor position reply is taken only after it was requested', () => {
  const asked = filter({ awaiting: true });
  assert.equal(asked.f.feed('\x1b[12;5R'), '');
  assert.deepEqual(asked.got.cursor, [{ row: 12, col: 5 }]);
  const idle = filter({ awaiting: false });
  assert.equal(idle.f.feed('\x1b[1;5R'), '\x1b[1;5R'); // Ctrl+F3 is a key
  assert.equal(idle.got.cursor.length, 0);
});

test('Shift+Enter in both extended-key encodings becomes Alt+Enter', () => {
  const { f } = filter();
  assert.equal(f.feed('\x1b[13;2u'), '\x1b\r');
  assert.equal(f.feed('\x1b[27;2;13~'), '\x1b\r');
  assert.equal(f.feed('\x1b[13u'), '\x1b[13u'); // plain Enter in that encoding is left alone
});

test('what the filter lets through is parsed correctly by Node (no stray digits)', async () => {
  const { f } = filter();
  const keys = new PassThrough();
  readline.emitKeypressEvents(keys);
  const names = [];
  keys.on('keypress', (ch, key) => names.push(key?.name || ch));
  keys.write(f.feed('a\x1b[<0;10;5Mb\x1b[13;2uc'));
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(names, ['a', 'b', 'return', 'c']);
});
