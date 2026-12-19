import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newVim, vimKey } from '../src/vim.js';

// feed a string of keys; 'ESC' is written as \x1b
function run(text, keys, pos) {
  let st = { ...newVim([...text], pos ?? text.length) };
  let last;
  for (const c of keys) {
    last = vimKey(st, c === '\x1b' ? '' : c, c === '\x1b' ? { name: 'escape' } : { name: c });
    st = last.state;
  }
  return { st, text: st.chars.join(''), last };
}
const E = '\x1b';

test('insert mode passes keys through; Esc goes normal and steps back', () => {
  const st = newVim([...'abc']);
  assert.equal(vimKey(st, 'x', { name: 'x' }).handled, false);
  const r = vimKey(st, '', { name: 'escape' });
  assert.equal(r.state.mode, 'normal');
  assert.equal(r.state.pos, 2);
});

test('motions h l 0 $ w b e', () => {
  assert.equal(run('foo bar baz', `${E}0w`).st.pos, 4);
  assert.equal(run('foo bar baz', `${E}0e`).st.pos, 2);
  assert.equal(run('foo bar baz', `${E}b`).st.pos, 8);
  assert.equal(run('foo bar baz', `${E}0$`).st.pos, 10);
  assert.equal(run('foo bar baz', `${E}0ll`).st.pos, 2);
  assert.equal(run('a b c d e', `${E}03w`).st.pos, 6);
});

test('x, dd, dw, cw, D, C', () => {
  assert.equal(run('hello', `${E}0x`).text, 'ello');
  assert.equal(run('hello', `${E}03x`).text, 'lo');
  assert.equal(run('hello world', `${E}0dd`).text, '');
  assert.equal(run('foo bar', `${E}0dw`).text, 'bar');
  const cw = run('foo bar', `${E}0cw`);
  assert.equal(cw.text, ' bar');
  assert.equal(cw.st.mode, 'insert');
  assert.equal(run('foo bar', `${E}0wD`).text, 'foo ');
  assert.equal(run('foo bar', `${E}0wC`).st.mode, 'insert');
});

test('i a I A o', () => {
  assert.equal(run('abc', `${E}0i`).st.pos, 0);
  assert.equal(run('abc', `${E}0a`).st.pos, 1);
  assert.equal(run('abc', `${E}I`).st.pos, 0);
  const A = run('abc', `${E}0A`);
  assert.equal(A.st.pos, 3);
  assert.equal(A.st.mode, 'insert');
  assert.equal(run('abc', `${E}o`).text, 'abc\n');
});

test('yy p, dw p, u', () => {
  assert.equal(run('ab', `${E}yyp`).text, 'abab');
  assert.equal(run('foo bar', `${E}0dwp`).text, 'bfoo ar');
  assert.equal(run('hello', `${E}0xu`).text, 'hello');
  assert.equal(run('hello', `${E}0xxuu`).text, 'hello');
});

test('Enter submits in normal mode; ctrl keys pass through', () => {
  const st = vimKey(newVim([...'a']), '', { name: 'escape' }).state;
  assert.equal(vimKey(st, '\r', { name: 'return' }).submit, true);
  assert.equal(vimKey(st, '', { name: 'a', ctrl: true }).handled, false);
});
