import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StatusLine } from '../src/statusline.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const echoCmd = `node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log('m='+JSON.parse(d).model+'\\nsecond'))"`;

test('first stdout line becomes the text, JSON goes to stdin', async () => {
  const s = new StatusLine({ command: echoCmd }, process.cwd());
  assert.equal(s.text(), '');
  s.update({ model: 'opus' });
  await wait(1200);
  assert.equal(s.text(), 'm=opus');
});

test('runs at most once per second', async () => {
  const s = new StatusLine({ command: echoCmd });
  s.update({ model: 'a' }, 10_000);
  await wait(1000);
  s.update({ model: 'b' }, 10_500);
  assert.equal(s.running, false);
  assert.equal(s.at, 10_000);
});

test('slow command is killed at 500ms and keeps the old text', async () => {
  const s = new StatusLine({ command: 'node -e "setTimeout(()=>{},5000)"' });
  s.last = 'old';
  s.update({});
  await wait(1200);
  assert.equal(s.text(), 'old');
  assert.equal(s.running, false);
});

test('no command: nothing happens', () => {
  const s = new StatusLine({});
  s.update({});
  assert.equal(s.text(), '');
});
