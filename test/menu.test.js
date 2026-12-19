import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { createScreen, setSuggester } from '../src/ui.js';
import { suggest } from '../src/repl.js';
import { DEFAULTS } from '../src/config.js';
import { renderMarkdown, bullet } from '../src/md.js';
import { Board, statusLines } from '../src/board.js';

const engine = { cfg: structuredClone(DEFAULTS), only: null, state: null };
const tick = () => new Promise((r) => setImmediate(r));

export function fakeScreen(hooks = {}) {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  let raw = '';
  const output = new Writable({ write(c, _e, cb) { raw += c; cb(); } });
  output.columns = 100;
  output.rows = 30;
  const scr = createScreen({ input, output }).start();
  scr.hooks = hooks;
  const type = (t) => { for (const ch of t) scr.key(ch, { sequence: ch, name: /[a-z]/.test(ch) ? ch : undefined }); };
  const press = (name, extra = {}) => scr.key(undefined, { name, sequence: '', ...extra });
  const plain = () => raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  return { scr, type, press, plain, clear: () => { raw = ''; } };
}

test('suggest: "/" lists commands, exact and prefix matches first', () => {
  assert.ok(suggest('/', engine).length > 20);
  const mo = suggest('/mo', engine).map((s) => s.line);
  assert.deepEqual(mo.slice(0, 3), ['/models', '/model', '/mode ']);
  assert.equal(suggest('/model', engine)[0].line, '/model'); // exact name wins over /models
  assert.equal(suggest('/btw', engine)[0].submit, false); // needs a question
  assert.equal(suggest('/status', engine)[0].submit, true);
  assert.equal(suggest('hello', engine), null);
});

test('suggest: argument values, current marked, agent sub-menus', () => {
  const modes = suggest('/mode ', engine);
  assert.deepEqual(modes.map((m) => m.line), ['/mode eco', '/mode normal', '/mode ultra']);
  assert.match(modes[1].label, /✓/);
  assert.deepEqual(suggest('/effort x', engine).map((m) => m.line), ['/effort xhigh', '/effort max']);
  assert.deepEqual(suggest('/agent codex o', engine).map((m) => m.line), ['/agent codex on', '/agent codex off']);
  assert.deepEqual(suggest('@cl', engine).map((m) => m.line).filter((l) => !l.includes('/')), ['@claude ']); // files may follow
});

test('screen: menu completes, Enter runs, Esc hides, text submits', async () => {
  setSuggester((line) => suggest(line, engine));
  const got = [];
  const t = fakeScreen({ submit: (l) => got.push(l) });
  t.type('/mode');
  await tick();
  assert.match(t.plain(), /\/mode <mode>/);
  t.press('return'); // needs an argument: completes only
  assert.equal(t.scr.input, '/mode ');
  t.type('ul');
  t.press('return');
  assert.deepEqual(got, ['/mode ultra']);

  t.type('/mo');
  t.press('down');
  t.press('down');
  t.press('tab');
  assert.equal(t.scr.input, '/mode ');
  t.scr.setText('');
  t.type('/he');
  t.press('escape'); // hides the menu
  t.press('return');
  assert.equal(got.at(-1), '/he');

  t.type('fix the bug\\');
  t.press('return'); // "\" + Enter = new line
  t.type('and test it');
  t.press('return');
  assert.equal(got.at(-1), 'fix the bug\nand test it');
  t.scr.stop();
});

test('screen: Esc and Ctrl+C stop work; up pulls back a queued message', async () => {
  let busy = true;
  let stops = 0;
  const queue = ['second task'];
  const t = fakeScreen({ busy: () => busy, interrupt: () => { stops++; }, unqueue: () => queue.pop() });
  t.press('escape');
  t.press('c', { ctrl: true });
  assert.equal(stops, 2);
  busy = false;
  t.press('up');
  assert.equal(t.scr.input, 'second task');
  t.press('escape'); // idle with text: the first Esc only asks
  assert.equal(t.scr.input, 'second task');
  t.press('escape'); // the second clears it, and Up brings it back from history
  assert.equal(t.scr.input, '');
  t.press('up');
  assert.equal(t.scr.input, 'second task');
  t.scr.stop();
});

test('screen: questions take the next Enter; Esc answers null', async () => {
  const t = fakeScreen({ submit: () => assert.fail('should go to the question') });
  let p = t.scr.ask('Run this plan? › ');
  await tick();
  assert.match(t.plain(), /Run this plan\?/);
  t.type('n');
  t.press('return');
  assert.equal(await p, 'n');
  p = t.scr.ask('Retry? › ');
  t.press('escape');
  assert.equal(await p, null);
  t.scr.stop();
});

test('screen: printed text goes above the live region', async () => {
  const t = fakeScreen({ status: () => ['✻ Working…'], footer: () => 'footer' });
  t.scr.print('hello from the agent');
  const out = t.plain();
  assert.ok(out.lastIndexOf('hello from the agent') < out.lastIndexOf('✻ Working…'));
  assert.ok(out.lastIndexOf('✻ Working…') < out.lastIndexOf('footer'));
  t.scr.stop();
});

test('markdown: bold, italic, code, headings, lists, fences', () => {
  // Colors are off when stdout is not a terminal, so check the structure.
  const md = renderMarkdown('# Title\n\nThis is **bold**, *it* and `code`.\n- one\n- [x] done\n1. first\n```js\nconst a = 1;\n```\n> quote');
  assert.equal(md, 'Title\n\nThis is bold, it and code.\n• one\n☒ done\n1. first\njs\n  const a = 1;\n│ quote');
  assert.equal(bullet('a\nb'), '⏺ a\n  b');
});

test('board: direct turn live block', () => {
  const b = new Board();
  b.begin('fix typo', 'direct');
  const s1 = b.pending('s1', { title: 'fix typo', agent: 'codex', role: 'exec' });
  b.run(s1, { effort: 'low', model: 'gpt-6-luna' });
  b.act(s1, 'Edit README.md');
  const lines = statusLines(b, 100, 0).join('\n');
  assert.match(lines, /Working…/);
  assert.match(lines, /esc to interrupt/);
  assert.match(lines, /GPT-6 Luna·low +Edit README\.md/);
  b.end();
  assert.equal(s1.status, 'cancelled');
});