import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { createScreen, setSuggester, useScreen } from '../src/ui.js';
import { choiceDialog } from '../src/launch.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function fake(hooks = {}, opts = {}) {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  let raw = '';
  const output = new Writable({ write(c, _e, cb) { raw += c; cb(); } });
  output.columns = 100;
  output.rows = 30;
  const scr = createScreen({ input, output, ...opts }).start();
  scr.hooks = hooks;
  const type = (t) => { for (const ch of t) scr.key(ch, { sequence: ch, name: /[a-z]/.test(ch) ? ch : undefined }); };
  const press = (name, extra = {}) => scr.key(extra.s, { name, sequence: '', ...extra });
  const ctrl = (name) => press(name, { ctrl: true });
  const alt = (name) => press(name, { meta: true });
  return { scr, input, type, press, ctrl, alt, raw: () => raw, clear: () => { raw = ''; } };
}

test('Ctrl+A/E/K/U/W/Y and Alt+B/F edit the line like readline', () => {
  const t = fake();
  t.type('open src/utils/foo.ts now');
  t.ctrl('a');
  assert.equal(t.scr.cursor, 0);
  t.ctrl('e');
  assert.equal(t.scr.cursor, 25);
  t.alt('b'); assert.equal(t.scr.cursor, 22);
  t.alt('b'); assert.equal(t.scr.cursor, 19); // "." separates ts from foo
  t.alt('f'); assert.equal(t.scr.cursor, 21);
  t.ctrl('k');
  assert.equal(t.scr.input, 'open src/utils/foo.ts');
  t.ctrl('w'); // a whole path
  assert.equal(t.scr.input, 'open ');
  t.ctrl('y'); // the two kills in a row were one entry: the path and " now"
  assert.equal(t.scr.input, 'open src/utils/foo.ts now');
  t.ctrl('u');
  assert.equal(t.scr.input, '');
  t.scr.stop();
});

test('Ctrl+_ undoes the last edit', () => {
  const t = fake();
  t.type('hello');
  t.scr.key(' ', { sequence: ' ', name: 'space' });
  t.type('world');
  assert.equal(t.scr.input, 'hello world');
  t.scr.key('\x1f', { sequence: '\x1f' });
  assert.equal(t.scr.input, 'hello ');
  t.scr.key('\x1f', { sequence: '\x1f' });
  assert.equal(t.scr.input, 'hello');
  t.scr.stop();
});

test('Ctrl+J adds a line; Up and Down move inside the text before touching history', () => {
  const got = [];
  const t = fake({ submit: (l) => got.push(l) });
  t.type('first');
  t.press('return');
  assert.deepEqual(got, ['first']);
  t.type('abc');
  t.press('enter'); // Ctrl+J
  t.type('def');
  assert.equal(t.scr.input, 'abc\ndef');
  t.press('up'); // moves to the first line, history is not touched
  assert.equal(t.scr.input, 'abc\ndef');
  assert.equal(t.scr.cursor, 3);
  t.press('up'); // already on the first row: history
  assert.equal(t.scr.input, 'first');
  t.scr.stop();
});

test('Alt+Enter and Shift+Enter add a line; Enter sends it', () => {
  const got = [];
  const t = fake({ submit: (l) => got.push(l) });
  t.type('a');
  t.press('return', { meta: true });
  t.type('b');
  t.press('return', { shift: true });
  t.type('c');
  t.press('return');
  assert.deepEqual(got, ['a\nb\nc']);
  t.scr.stop();
});

test('Ctrl+D on an empty box asks twice; with text it deletes forward', () => {
  let exits = 0;
  const t = fake({ exit: () => { exits++; } });
  t.ctrl('d');
  assert.equal(exits, 0);
  t.ctrl('d');
  assert.equal(exits, 1);
  t.type('abc');
  t.ctrl('a');
  t.ctrl('d');
  assert.equal(t.scr.input, 'bc');
  assert.equal(exits, 1);
  t.scr.stop();
});

test('Esc Esc clears the text into history, and on an empty box asks to rewind', () => {
  let rewinds = 0;
  const t = fake({ rewind: () => { rewinds++; } });
  t.type('draft idea');
  t.press('escape');
  assert.equal(t.scr.input, 'draft idea');
  t.press('escape');
  assert.equal(t.scr.input, '');
  t.press('up');
  assert.equal(t.scr.input, 'draft idea');
  t.press('escape'); // text again: arms
  t.press('escape'); // clears
  t.press('escape');
  t.press('escape'); // empty box: rewind
  assert.equal(rewinds, 1);
  t.scr.stop();
});

test('Ctrl+C clears a draft; Up right after brings it back, typing makes it final', () => {
  const t = fake();
  t.type('long thought');
  t.ctrl('c');
  assert.equal(t.scr.input, '');
  t.press('up');
  assert.equal(t.scr.input, 'long thought');
  t.ctrl('c');
  t.type('x'); // typing on: the cleared draft is gone for good
  t.ctrl('c');
  t.press('up');
  assert.equal(t.scr.input, 'x'); // only the newest draft comes back
  t.ctrl('c');
  t.press('up'); // Ctrl+C had just cleared it again, so it comes back again
  assert.equal(t.scr.input, 'x');
  t.press('up'); // no more drafts and no history: nothing changes
  assert.equal(t.scr.input, 'x');
  t.scr.stop();
});

test('a short paste is typed in; a long one becomes a chip that is sent in full', () => {
  const got = [];
  const t = fake({ submit: (l) => got.push(l) });
  t.scr.paste('two\nlines');
  assert.equal(t.scr.input, 'two\nlines');
  t.scr.setText('');
  const big = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
  t.type('see ');
  t.scr.paste(`${big}\n`);
  assert.match(t.scr.input, /^see \[Pasted text #1 \+40 lines\]$/);
  t.type(' ok');
  t.press('return');
  assert.deepEqual(got, [`see ${big} ok`]);
  t.scr.stop();
});

test('Backspace removes a whole chip', () => {
  const t = fake();
  t.type('a ');
  t.scr.paste('x'.repeat(900));
  assert.match(t.scr.input, /\[Pasted text #1\]$/);
  t.press('backspace');
  assert.equal(t.scr.input, 'a ');
  t.scr.stop();
});

test('invisible characters are stripped on send, with a notice', () => {
  const got = [];
  const t = fake({ submit: (l) => got.push(l) });
  t.scr.paste('hi\u200b\u202ethere');
  t.press('return');
  assert.deepEqual(got, ['hithere']);
  assert.match(t.raw().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''), /Removed 2 invisible characters from your prompt/);
  t.scr.stop();
});

test('Ctrl+R searches the history; Tab takes the match, Ctrl+C cancels', () => {
  const t = fake();
  t.scr.setHistory(['fix the login bug', 'add tests', 'refactor login form']);
  t.type('keep me');
  t.ctrl('r');
  t.type('login');
  t.ctrl('r'); // one older
  t.press('tab');
  assert.equal(t.scr.input, 'fix the login bug');
  t.scr.setText('keep me');
  t.ctrl('r');
  t.type('add');
  t.ctrl('c'); // cancel
  assert.equal(t.scr.input, 'keep me');
  t.scr.stop();
});

test('Ctrl+R then Enter sends the match', () => {
  const got = [];
  const t = fake({ submit: (l) => got.push(l) });
  t.scr.setHistory(['run the tests']);
  t.ctrl('r');
  t.type('tests');
  t.press('return');
  assert.deepEqual(got, ['run the tests']);
  t.scr.stop();
});

test('Ctrl+S stashes the text; on an empty box it brings it back', () => {
  const t = fake();
  t.type('later');
  t.ctrl('s');
  assert.equal(t.scr.input, '');
  t.ctrl('s');
  assert.equal(t.scr.input, 'later');
  t.scr.stop();
});

test('Ctrl+G hands the text to the editor hook and takes the result back', async () => {
  const t = fake({ editor: async (text) => `${text} (edited)\n` });
  t.type('draft');
  t.ctrl('g');
  await tick(10);
  assert.equal(t.scr.input, 'draft (edited)');
  t.scr.stop();
});

test('mouse: a click in the box moves the cursor to the cell', () => {
  const t = fake({}, { mouse: true });
  t.type('hello world');
  t.scr.renderNow();
  const g = t.scr.geometry;
  assert.ok(g.inputTop >= 0);
  const cursorRow = 20;
  const regionTop = cursorRow - g.caretRow;
  t.clear();
  // Column 9 (1-based) = box text column 6 = before "w".
  t.scr.mouse({ x: 9, y: regionTop + g.inputTop, button: 0, press: true, release: false, wheel: null, motion: false });
  assert.ok(t.raw().includes('\x1b[6n'), 'asked where the cursor is');
  t.scr.cursorReply({ row: cursorRow, col: 14 });
  assert.equal(t.scr.cursor, 6);
  // Past the end of the text: the end.
  t.scr.mouse({ x: 90, y: regionTop + g.inputTop, button: 0, press: true, release: false, wheel: null, motion: false });
  t.scr.cursorReply({ row: cursorRow, col: 14 });
  assert.equal(t.scr.cursor, 11);
  t.scr.stop();
});

test('mouse: ignored when off, for the wheel, and with Shift held', () => {
  const off = fake();
  off.type('abc');
  off.clear();
  off.scr.mouse({ x: 3, y: 5, button: 0, press: true });
  assert.ok(!off.raw().includes('\x1b[6n'));
  off.scr.stop();
  const on = fake({}, { mouse: true });
  on.type('abc');
  on.clear();
  on.scr.mouse({ x: 3, y: 5, button: null, wheel: 'up', press: true });
  on.scr.mouse({ x: 3, y: 5, button: 0, press: true, shift: true });
  assert.ok(!on.raw().includes('\x1b[6n'));
  on.scr.stop();
});

test('mouse mode is switched on and off with the screen, and by setMouse', () => {
  const t = fake({}, { mouse: true });
  assert.ok(t.raw().includes('\x1b[?1000h\x1b[?1006h'));
  t.clear();
  t.scr.setMouse(false);
  assert.ok(t.raw().includes('\x1b[?1000l'));
  t.scr.setMouse(true);
  t.scr.stop();
  assert.ok(t.raw().includes('\x1b[?1006l\x1b[?1000l'));
});

test('raw input end to end: mouse reports never reach the box, a paste arrives whole', async () => {
  const t = fake({}, { mouse: true });
  t.input.write('ab\x1b[<0;5;5Mc');
  await tick(60);
  assert.equal(t.scr.input, 'abc');
  t.scr.setText('');
  t.input.write('\x1b[200~one\r\ntwo\x1b[201~');
  await tick(60);
  assert.equal(t.scr.input, 'one\ntwo');
  t.scr.stop();
});

test('ghost text: the rest of the highlighted menu entry shows after the text; Right takes it', () => {
  setSuggester((line) => (line.startsWith('/mo') ? [{ label: '/models', desc: 'pick', line: '/models', submit: true }] : null));
  const t = fake();
  t.type('/mo');
  t.clear();
  t.scr.renderNow();
  assert.match(t.raw().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''), /› \/models/);
  t.press('right');
  assert.equal(t.scr.input, '/models');
  t.scr.stop();
  setSuggester(null);
});

test('mouse: a click on a dialog option chooses it', async () => {
  const t = fake({}, { mouse: true });
  useScreen(t.scr);
  const p = choiceDialog({ title: 'Pick one', options: [{ label: 'Alpha', key: 'a' }, { label: 'Beta', key: 'b' }] });
  const g = t.scr.geometry;
  const cursorRow = 20;
  const regionTop = cursorRow - g.caretRow;
  // head = border, title, blank → the options start on region row 3; Beta is the second.
  t.scr.mouse({ x: 5, y: regionTop + 4, button: 0, press: true, release: false, wheel: null, motion: false });
  t.scr.cursorReply({ row: cursorRow, col: 1 });
  assert.equal(await p, 'b');
  t.scr.stop();
  useScreen(null);
});
