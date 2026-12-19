import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Editor, layout, caretOf, posAtCell, cw, strWidth } from '../src/editor.js';

const ed = (text, pos) => { const e = new Editor(text); if (pos != null) e.pos = pos; return e; };

test('cw: combining marks are 0 wide, CJK and emoji 2, Georgian 1', () => {
  assert.equal(cw('a'), 1);
  assert.equal(cw('გ'), 1);
  assert.equal(cw('\u0301'), 0);
  assert.equal(cw('漢'), 2);
  assert.equal(cw('😀'), 2);
  assert.equal(strWidth('გამარჯობა'), 9);
});

test('layout wraps at the width and splits on newlines; caret and click map back', () => {
  const chars = Array.from('abcdef\nxy');
  const rows = layout(chars, 4);
  assert.deepEqual(rows.map((r) => chars.slice(r.start, r.end).join('')), ['abcd', 'ef', 'xy']);
  assert.deepEqual(caretOf(chars, rows, 0), { row: 0, col: 0 });
  assert.deepEqual(caretOf(chars, rows, 4), { row: 1, col: 0 }); // wrapped boundary: next row
  assert.deepEqual(caretOf(chars, rows, 6), { row: 1, col: 2 }); // end of "ef", before the newline
  assert.deepEqual(caretOf(chars, rows, 7), { row: 2, col: 0 });
  assert.equal(posAtCell(chars, rows, 0, 2), 2);
  assert.equal(posAtCell(chars, rows, 1, 9), 6); // past the end of a row: its end
  assert.equal(posAtCell(chars, rows, 2, 1), 8);
  assert.equal(posAtCell(chars, rows, 99, 0), 7); // below the text: last row
});

test('layout and click handle wide characters', () => {
  const chars = Array.from('a漢b');
  const rows = layout(chars, 3);
  assert.deepEqual(rows.map((r) => chars.slice(r.start, r.end).join('')), ['a漢', 'b']);
  assert.equal(posAtCell(chars, rows, 0, 1), 1); // first cell of the wide char
  assert.equal(posAtCell(chars, rows, 0, 2), 1); // second cell of the wide char: still before it
});

test('word motion: letters and digits only, "_ . /" separate words', () => {
  const e = ed('open src/utils/foo.ts now');
  e.wordLeft(); assert.equal(e.pos, 22); // "now"
  e.wordLeft(); assert.equal(e.pos, 19); // "ts": the "." separates it from "foo"
  e.wordLeft(); assert.equal(e.pos, 15); // "foo"
  e.pos = 0;
  e.wordRight(); assert.equal(e.pos, 4);
  e.wordRight(); assert.equal(e.pos, 8);
  const g = ed('გამარჯობა მსოფლიო');
  g.pos = 0; g.wordRight(); assert.equal(g.pos, 9);
});

test('Ctrl+W removes a whole path; Alt+Backspace only one segment', () => {
  const a = ed('open src/utils/foo.ts');
  a.killWordBackSpace();
  assert.equal(a.text, 'open ');
  const b = ed('open src/utils/foo.ts');
  b.killWordBack();
  assert.equal(b.text, 'open src/utils/foo.');
});

test('Ctrl+A / Ctrl+E go to the start and end of the line, not of the whole text', () => {
  const e = ed('one\ntwo\nthree', 6);
  e.lineStart(); assert.equal(e.pos, 4);
  e.lineEnd(); assert.equal(e.pos, 7);
});

test('Ctrl+K and Ctrl+U kill within the line; at a line edge they join lines', () => {
  const e = ed('one\ntwo', 5);
  e.killToLineEnd();
  assert.equal(e.text, 'one\nt');
  e.killToLineStart();
  assert.equal(e.text, 'one\n');
  e.killToLineStart(); // at the start of a line: removes the newline before it
  assert.equal(e.text, 'one');
  const j = ed('one\ntwo', 3);
  j.killToLineEnd();
  assert.equal(j.text, 'onetwo');
});

test('consecutive kills build one ring entry; Ctrl+Y yanks it, Alt+Y cycles older ones', () => {
  const e = ed('alpha beta gamma');
  e.killWordBackSpace();
  e.killWordBackSpace();
  assert.equal(e.text, 'alpha ');
  assert.equal(e.ring[0], 'beta gamma'); // joined, in order
  e.set('x'); // a different action ends the run
  e.pos = 1;
  e.killToLineStart();
  assert.deepEqual(e.ring.slice(0, 2), ['x', 'beta gamma']);
  e.yank();
  assert.equal(e.text, 'x');
  assert.equal(e.yankPop(), true);
  assert.equal(e.text, 'beta gamma');
  assert.equal(e.yankPop(), true);
  assert.equal(e.text, 'x');
});

test('undo restores text and cursor; typing a word is one step', () => {
  const e = new Editor('');
  for (const ch of 'hello') e.insert(ch);
  e.insert(' ');
  for (const ch of 'world') e.insert(ch);
  assert.equal(e.text, 'hello world');
  e.undo(); assert.equal(e.text, 'hello ');
  e.undo(); assert.equal(e.text, 'hello');
  e.undo(); assert.equal(e.text, '');
  assert.equal(e.undo(), false);
  e.redo(); assert.equal(e.text, 'hello');
});

test('undo after a kill brings the text and the cursor back', () => {
  const e = ed('keep this', 4);
  e.killToLineEnd();
  assert.equal(e.text, 'keep');
  e.undo();
  assert.equal(e.text, 'keep this');
  assert.equal(e.pos, 4);
});

test('up and down move over visual rows and remember the column; false at the edges', () => {
  const e = ed('abcdef\nxy\nabcdef', 5);
  assert.equal(e.vertical(1, 40), true);
  assert.equal(e.pos, 9); // "xy" is short: end of it
  assert.equal(e.vertical(1, 40), true);
  assert.equal(e.pos, 15); // the column 5 is remembered
  assert.equal(e.vertical(1, 40), false);
  const up = ed('abcdef\nxy\nabcdef', 12); // on the last row, column 2
  assert.equal(up.vertical(-1, 40), true);
  assert.equal(up.vertical(-1, 40), true);
  assert.equal(up.pos, 2);
  assert.equal(up.vertical(-1, 40), false);
});

test('wrapped text counts as several rows for up and down', () => {
  const e = ed('abcdefgh', 6);
  assert.equal(e.vertical(-1, 4), true);
  assert.equal(e.pos, 2);
  assert.equal(e.vertical(-1, 4), false);
});

test('click places the cursor', () => {
  const e = ed('abc\ndef');
  e.click(40, 1, 2);
  assert.equal(e.pos, 6);
  e.click(40, 0, 99);
  assert.equal(e.pos, 3);
});

test('transpose swaps the characters around the cursor', () => {
  const e = ed('abcd', 2);
  e.transpose();
  assert.equal(e.text, 'acbd');
  assert.equal(e.pos, 3);
  const end = ed('ab');
  end.transpose();
  assert.equal(end.text, 'ba');
});

test('a pasted-text chip is deleted as one unit', () => {
  const e = ed('see [Pasted text #1 +40 lines] now');
  e.pos = 'see [Pasted text #1 +40 lines]'.length;
  e.backspace();
  assert.equal(e.text, 'see  now');
  const f = ed('a [Image #2] b');
  f.pos = 2;
  f.deleteForward();
  assert.equal(f.text, 'a  b');
  const g = ed('x [Pasted text #3 +9 lines]');
  g.killWordBackSpace();
  assert.equal(g.text, 'x ');
});

test('adopt takes the text vim mode produced, as one undo step', () => {
  const e = ed('one');
  e.adopt(Array.from('one two'), 7);
  assert.equal(e.text, 'one two');
  e.undo();
  assert.equal(e.text, 'one');
});
