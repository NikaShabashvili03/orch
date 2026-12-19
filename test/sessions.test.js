import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

process.env.ORC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-home-'));

const { Session, ago } = await import('../src/sessions.js');
const { memoryText, remember } = await import('../src/memory.js');
const { suggest, handle } = await import('../src/repl.js');
const { sessionPicker } = await import('../src/pickers.js');
const { createScreen, useScreen, onLog } = await import('../src/ui.js');
const { DEFAULTS } = await import('../src/config.js');

const BIN = fileURLToPath(new URL('../bin/orc.js', import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orc-proj-'));

test('sessions: save, list newest first, load by prefix, fork, latest', async () => {
  const cwd = tmp();
  const a = Session.create(cwd);
  a.record('> hello');
  a.turn('hello there', [{ user: 'hello there', agent: 'gemini', reply: 'hi' }]);
  await new Promise((r) => setTimeout(r, 5));
  const b = Session.create(cwd);
  b.turn('second one', []);
  Session.create(cwd).save(); // empty sessions are never written
  const list = Session.list(cwd);
  assert.deepEqual(list.map((x) => x.title), ['second one', 'hello there']);
  assert.equal(Session.latest(cwd).id, b.id);
  const loaded = Session.load(cwd, a.id.slice(0, 8));
  assert.deepEqual(loaded.data.log, ['> hello']);
  assert.equal(loaded.data.convo[0].reply, 'hi');
  const f = loaded.fork();
  assert.notEqual(f.id, a.id);
  assert.deepEqual(f.data.log, ['> hello']);
  assert.equal(ago(new Date(Date.now() - 3 * 3600e3).toISOString()), '3 hours ago');
});

test('memory: # notes go to ORC.md and reach every prompt', () => {
  const cwd = tmp();
  assert.equal(memoryText(cwd), '');
  remember(cwd, 'use tabs');
  remember(cwd, 'tests: npm test');
  const t = memoryText(cwd);
  assert.match(t, /- use tabs\n- tests: npm test/);
  assert.ok(fs.existsSync(path.join(cwd, 'ORC.md')));
});

test('menu: @ offers agents first, then files; /resume and new commands listed', () => {
  const cwd = tmp();
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.writeFileSync(path.join(cwd, 'src', 'app.js'), '');
  fs.writeFileSync(path.join(cwd, 'README.md'), '');
  const engine = { cwd, cfg: structuredClone(DEFAULTS), only: null, state: null };
  assert.deepEqual(suggest('@', engine).slice(0, 3).map((x) => x.label), ['@gemini', '@codex', '@claude']);
  const files = suggest('explain @app', engine);
  assert.equal(files[0].label, '@src/app.js');
  assert.equal(files[0].line, 'explain @src/app.js ');
  const names = suggest('/', engine).map((x) => x.label.split(' ')[0]);
  for (const c of ['/resume', '/export', '/memory', '/review', '/security-review', '/login', '/mcp', '/rename', '/config', '/permissions']) {
    assert.ok(names.includes(c), c);
  }
  assert.equal(suggest('/res', engine)[0].label, '/resume [id]');
});

test('handle: "# note" saves memory, "! cmd" runs a shell command', async () => {
  const cwd = tmp();
  const engine = { cwd, cfg: structuredClone(DEFAULTS), convo: [] };
  const seen = [];
  const off = onLog((t) => seen.push(t));
  await handle(engine, '# keep answers short');
  await handle(engine, '! node -e "console.log(41+1)"');
  off();
  assert.match(fs.readFileSync(path.join(cwd, 'ORC.md'), 'utf8'), /keep answers short/);
  assert.ok(seen.some((l) => l.includes('42')), seen.join('\n'));
  assert.equal(engine.convo[0].agent, 'shell');
});

test('resume picker: type to filter, Enter picks', async () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  let out = '';
  const output = new Writable({ write(c, _e, cb) { out += c; cb(); } });
  output.columns = 120;
  output.rows = 30;
  const scr = createScreen({ input, output }).start();
  useScreen(scr);
  const now = new Date().toISOString();
  const list = [
    { id: 'aaa', title: 'fix the login bug', created: now, updated: now, turns: 3 },
    { id: 'bbb', title: 'write docs', created: now, updated: now, turns: 1 },
  ];
  const p = sessionPicker(list);
  for (const ch of 'docs') scr.key(ch, { name: ch });
  scr.key(undefined, { name: 'return' });
  assert.equal(await p, 'bbb');
  assert.match(out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''), /Resume a conversation/);
  scr.stop();
  useScreen(null);
});

test('cli: --help, -v, sessions, config, -c without sessions', () => {
  const cwd = tmp();
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  const help = run('--help');
  assert.equal(help.status, 0);
  for (const f of ['--continue', '--resume', '--print', '--output-format', '--model', '--fork-session', '--session-id']) assert.match(help.stdout, new RegExp(f));
  assert.match(run('-v').stdout, /\(orc\)/);
  assert.match(run('sessions').stdout, /No saved conversations/);
  const c = run('-c');
  assert.equal(c.status, 1);
  assert.match(c.stderr, /No conversation found/);
  assert.equal(run('config', 'set', 'review', 'off').status, 0);
  assert.match(run('config', 'get', 'review').stdout.trim(), /off/);
  assert.equal(run('--bogus').status, 2);
  const s = Session.create(cwd);
  s.turn('earlier chat', []);
  assert.match(run('sessions').stdout, /earlier chat/);
});
