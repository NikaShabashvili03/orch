import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-router-'));
const home = path.join(tmp, 'home');
const cwd = path.join(tmp, 'proj');
fs.mkdirSync(home, { recursive: true });
process.env.ORC_HOME = home;

const { classifyStep, size, loadHistory, recommend, routerNote, applyRouter } = await import('../src/router.js');
const { Vault } = await import('../src/vault.js');

const task = (name, steps) => ({ task: name, name, summary: 's', status: 'done', started: new Date(), files: [], steps });
const step = (id, title, model, status, files) => ({ id, title, model, effort: 'high', status, files, summary: 'x' });

before(() => {
  const v = new Vault(cwd);
  // Gemini Neon: 4/4 frontend ok. GPT-6 Luna: 1 ok of 4 frontend. Luna: 4/4 tests.
  for (let i = 0; i < 4; i++) {
    v.recordTask({ ...task(`fe${i}`, []), started: new Date(Date.now() - i * 60000), steps: [
      step('s1', 'Style the button', 'Gemini Neon', 'done', ['src/ui/app.css']),
      step('s2', 'Style the modal', 'GPT-6 Luna', i === 0 ? 'done' : 'failed', ['src/ui/modal.css']),
      step('s3', 'Add unit tests', 'GPT-6 Luna', 'done', ['test/a.test.js']),
    ] });
  }
  const lines = [];
  for (let i = 0; i < 4; i++) lines.push(JSON.stringify({ t: new Date().toISOString(), agent: 'gemini', model: 'gemini-4-neon-high', role: 'exec', in: 5000, out: 1000, cached: 0, ms: 9000, ok: true, project: cwd }));
  for (let i = 0; i < 4; i++) lines.push(JSON.stringify({ t: new Date().toISOString(), agent: 'codex', model: 'gpt-6-luna', role: 'exec', in: 1000, out: 200, cached: 0, ms: 4000, ok: true, project: cwd }));
  lines.push('garbage');
  fs.writeFileSync(path.join(home, 'usage.jsonl'), `${lines.join('\n')}\n`);
});

test('classifyStep by files and keywords', () => {
  assert.equal(classifyStep({ title: 'x', files: ['src/App.tsx'] }), 'frontend');
  assert.equal(classifyStep({ title: 'x', files: ['test/a.test.js'] }), 'tests');
  assert.equal(classifyStep({ title: 'Update README', files: ['README.md'] }), 'docs');
  assert.equal(classifyStep({ title: 'x', files: ['package.json'] }), 'config');
  assert.equal(classifyStep({ title: 'Fix crash on startup', do: 'the app crashes', files: [] }), 'debug');
  assert.equal(classifyStep({ title: 'Add endpoint', files: ['server/routes/users.py'] }), 'backend');
  assert.equal(classifyStep({ title: 'Refactor parser', files: [] }), 'refactor');
  assert.equal(classifyStep({ title: 'hmm', files: [] }), 'other');
});

test('size', () => {
  assert.equal(size({ effort: 'low', files: ['a'], do: 'short' }), 'small');
  assert.equal(size({ effort: 'high', files: ['a', 'b', 'c'], do: 'x'.repeat(400) }), 'large');
  assert.equal(size({ effort: 'medium', files: ['a'], do: 'short' }), 'small');
});

test('loadHistory joins usage and vault, survives missing data', () => {
  const h = loadHistory({ home, cwd });
  const fe = h['gemini|Gemini Neon|frontend'];
  assert.equal(fe.runs, 4);
  assert.equal(fe.ok, 4);
  assert.equal(h['codex|GPT-6 Luna|frontend'].ok, 1);
  assert.equal(h['gemini|Gemini Neon|*'].avgTokens, 6000);
  assert.deepEqual(loadHistory({ home: path.join(tmp, 'nope'), cwd: path.join(tmp, 'nope') }), {});
});

const base = { title: 'Style the header', files: ['src/ui/head.css'], effort: 'high', do: 'x'.repeat(500) };

test('recommend switches to the best agent once there is enough data', () => {
  const history = loadHistory({ home, cwd });
  const r = recommend({ ...base, agent: 'codex' }, { team: ['gemini', 'codex'], history, limits: {} });
  assert.equal(r.agent, 'gemini');
  assert.match(r.reason, /Gemini Neon: 4\/4 frontend/);
  assert.match(r.model, /^gemini-4-neon-/);
});

test('recommend keeps the planner choice without enough data', () => {
  const history = loadHistory({ home, cwd });
  const r = recommend({ title: 'Fix crash', files: [], agent: 'codex', effort: 'high' }, { team: ['gemini', 'codex'], history });
  assert.equal(r.agent, 'codex');
  assert.equal(r.reason, 'planner choice');
  assert.equal(recommend({ ...base, agent: 'codex' }, { team: ['gemini', 'codex'], history: {} }).agent, 'codex');
});

test('recommend never picks outside the team', () => {
  const history = loadHistory({ home, cwd });
  const r = recommend({ ...base, agent: 'codex' }, { team: ['codex'], history });
  assert.equal(r.agent, 'codex');
});

test('limits penalty moves work off a hot agent', () => {
  const history = loadHistory({ home, cwd });
  const limits = { gemini: { windows: [{ name: '5h', usedPercent: 92, resetsAt: new Date(Date.now() + 3600e3).toISOString() }] } };
  const r = recommend({ ...base, agent: 'codex' }, { team: ['gemini', 'codex'], history, limits });
  // codex only has 1/4 frontend ok (<3 good runs but >=3 runs): still scored lower than a hot 4/4? 1.0-0.25 beats 0.25.
  assert.equal(r.agent, 'gemini');
  const cold = { gemini: { windows: [{ name: '5h', usedPercent: 92, resetsAt: new Date(Date.now() - 1000).toISOString() }] } };
  assert.equal(recommend({ ...base, agent: 'codex' }, { team: ['gemini', 'codex'], history, limits: cold }).agent, 'gemini');
});

test('small steps prefer the cheaper good agent', () => {
  const history = loadHistory({ home, cwd });
  const r = recommend({ title: 'Add unit tests', files: ['test/b.test.js'], effort: 'low', do: 'short', agent: 'gemini' }, { team: ['gemini', 'codex'], history });
  assert.equal(r.agent, 'codex');
});

test('routerNote is short and mentions the best model', () => {
  const note = routerNote(loadHistory({ home, cwd }), ['gemini', 'codex']);
  assert.ok(note.length <= 600);
  assert.match(note, /Gemini Neon is best at frontend \(4\/4 ok\)/);
  assert.equal(routerNote({}, ['gemini']), '');
});

test('applyRouter respects role, pinned executor and off', () => {
  const history = loadHistory({ home, cwd });
  const mk = () => [{ id: 's1', ...base, agent: 'codex' }, { id: 's2', ...base, agent: 'codex', role: 'review' }];
  const a = mk();
  applyRouter(a, { team: ['gemini', 'codex'], history }, { router: 'auto' });
  assert.equal(a[0].agent, 'gemini');
  assert.equal(a[1].agent, 'codex');
  const b = mk();
  assert.equal(applyRouter(b, { team: ['gemini', 'codex'], history }, { router: 'auto', executor: 'codex' }).length, 0);
  assert.equal(applyRouter(mk(), { team: ['gemini', 'codex'], history }, { router: 'off' }).length, 0);
  assert.equal(applyRouter(mk(), { team: ['gemini', 'codex'], history }, { router: 'hint' }).length, 0);
});
