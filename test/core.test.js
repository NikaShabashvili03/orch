import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS, extractJSON } from '../src/agents.js';
import { Engine } from '../src/engine.js';
import { DEFAULTS } from '../src/config.js';
import { Shadow } from '../src/snapshot.js';
import { repoMap } from '../src/repo.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orc-test-'));
const feed = (name, lines, cwd = 'C:\\w') => {
  const st = { text: '', ok: null, usage: null, error: null, partial: '' };
  const acts = lines.map((l) => ADAPTERS[name].parse(l, st, cwd)).filter(Boolean);
  return { st, acts };
};

test('extractJSON handles fences, prose and braces in strings', () => {
  assert.deepEqual(extractJSON('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJSON('Sure! {"a":"x}y","b":[1,{"c":2}]} done'), { a: 'x}y', b: [1, { c: 2 }] });
  assert.deepEqual(extractJSON('note {not json} then {"ok":true}'), { ok: true });
  assert.equal(extractJSON('no json here'), null);
});

test('gemini (agy) stream parsing', () => {
  const { st, acts } = feed('gemini', [
    { event: 'step_update', step_update: { step_index: 6, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file', tool_info: { parameters: { Path: 'C:\\w\\hello.txt' } } } },
    { event: 'step_update', step_update: { step_index: 7, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'node -e "1"' } } } },
    { event: 'result', result: { status: 'SUCCESS', response: '{"status":"done"}', usage: { input_tokens: 4890, output_tokens: 260, thinking_tokens: 121, cache_read_tokens: 53979 } } },
  ]);
  assert.deepEqual(acts, ['write_file hello.txt', '$ node -e "1"']);
  assert.equal(st.ok, true);
  assert.equal(st.text, '{"status":"done"}');
  assert.deepEqual(st.usage, { in: 4890, cached: 53979, out: 381 });
});

test('codex stream parsing', () => {
  const { st, acts } = feed('codex', [
    { type: 'item.started', item: { type: 'command_execution', command: '"C:\\\\powershell.exe" -Command \'node -e "console.log(3)"\'' } },
    { type: 'item.completed', item: { type: 'agent_message', text: '3' } },
    { type: 'turn.completed', usage: { input_tokens: 37121, cached_input_tokens: 29909, output_tokens: 61, reasoning_output_tokens: 0 } },
  ]);
  assert.deepEqual(acts, ['$ node -e "console.log(3)"']);
  assert.equal(st.text, '3');
  assert.deepEqual(st.usage, { in: 7212, cached: 29909, out: 61 });
  const failed = feed('codex', [{ type: 'turn.failed', error: { message: 'model not supported' } }]).st;
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'model not supported');
});

test('claude stream parsing', () => {
  const { st, acts } = feed('claude', [
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'node -e "console.log(4)"' } }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: '4' }] } },
    { type: 'result', is_error: false, result: '4', total_cost_usd: 0.2, usage: { input_tokens: 6, cache_creation_input_tokens: 47031, cache_read_input_tokens: 146786, output_tokens: 175 } },
  ]);
  assert.deepEqual(acts, ['$ node -e "console.log(4)"']);
  assert.equal(st.text, '4');
  assert.deepEqual(st.usage, { in: 47037, cached: 146786, out: 175 });
});

test('adapters map effort and roles', () => {
  const g = ADAPTERS.gemini.build({ prompt: 'p', effort: 'max', model: 'gemini-4-neon-{effort}' });
  assert.equal(g.model, 'gemini-4-neon-xhigh');
  assert.ok(g.args.includes('-p=p'));
  const c = ADAPTERS.codex.build({ prompt: 'p', role: 'plan', effort: 'high', lean: true });
  assert.ok(c.args.includes('read-only') && c.args.includes('model_reasoning_effort="high"') && c.args.includes('--ignore-user-config'));
  const a = ADAPTERS.claude.build({ prompt: 'p', role: 'exec', effort: 'max', lean: true });
  assert.ok(a.args.includes('max') && a.args.includes('acceptEdits') && a.args.includes('--strict-mcp-config'));
});

test('plan normalisation and parallel batching', () => {
  const e = new Engine(tmp(), structuredClone(DEFAULTS));
  const plan = e.normalize({
    steps: [
      { id: 's1', title: 'a', agent: 'codex', files: ['src/a.js'] },
      { id: 's2', title: 'b', agent: 'nobody', files: ['src/b.js'], deps: ['s9'] },
      { id: 's3', title: 'c', agent: 'claude', files: ['./src/A.js'] },
      { id: 's4', title: 'd', agent: 'claude', files: [] },
    ],
  }, ['gemini', 'codex', 'claude'], 'gemini');
  assert.equal(plan.steps[1].agent, 'gemini');
  assert.deepEqual(plan.steps[1].deps, []);
  const batch = e.pickBatch(plan.steps).map((s) => s.id);
  assert.deepEqual(batch, ['s1', 's2']); // s3 shares a file with s1, parallel limit is 2
  // With worktrees (default) a step that names no files still gets a partner, each in its own copy.
  const iso = e.pickBatch([plan.steps[3], plan.steps[0]]);
  assert.deepEqual([iso.map((x) => x.id), iso.isolated], [['s4', 's1'], true]);
  e.cfg.worktrees = 'off';
  assert.deepEqual(e.pickBatch([plan.steps[3], plan.steps[0]]).map((s) => s.id), ['s4']);
});

test('effort: auto follows the plan within mode limits; explicit effort wins', () => {
  const cfg = structuredClone(DEFAULTS);
  const e = new Engine(tmp(), cfg);
  assert.equal(e.stepEffort({ effort: 'xhigh' }), 'xhigh');
  cfg.mode = 'eco';
  assert.equal(e.stepEffort({ effort: 'xhigh' }), 'medium');
  cfg.mode = 'ultra';
  assert.equal(e.stepEffort({ effort: 'low' }), 'high');
  cfg.effort = 'low';
  assert.equal(e.stepEffort({ effort: 'xhigh' }), 'low');
});

test('shadow checkpoints restore edits, deletions and new files', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one');
  const sh = new Shadow(dir);
  assert.ok(sh.init());
  const base = sh.snap('base');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'x');
  const after = sh.snap('after');
  assert.deepEqual(sh.changed(base, after).sort(), ['a.txt', 'new.txt']);
  const r = sh.restore(base);
  assert.ok(r.ok);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one');
  assert.ok(!fs.existsSync(path.join(dir, 'new.txt')));
  sh.restore(r.before); // redo
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'two');
  assert.ok(fs.existsSync(path.join(dir, 'new.txt')));
});

test('repo map is compact and skips .orc', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'x.js'), '');
  fs.mkdirSync(path.join(dir, '.orc'));
  fs.writeFileSync(path.join(dir, '.orc', 'state.json'), '{}');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'p', scripts: { test: 'x' } }));
  const map = repoMap(dir);
  assert.match(map, /src\/: x\.js/);
  assert.match(map, /scripts: test/);
  assert.doesNotMatch(map, /state\.json/);
});
