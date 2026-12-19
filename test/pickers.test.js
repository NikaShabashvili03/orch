import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';

// Preferences go to a temp dir, never to the real ~/.orc.
process.env.ORC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-home-'));

const { createScreen, useScreen } = await import('../src/ui.js');
const { DEFAULTS } = await import('../src/config.js');
const { parseAgyModels, fitEffort } = await import('../src/models.js');
const { modelsPicker, soloEffortPanel, orchestratorPanel, slider, selectModel } = await import('../src/pickers.js');
const { runOptions } = await import('../src/repl.js');
const { Engine } = await import('../src/engine.js');
const { directPrompt } = await import('../src/prompts.js');

function fakeEngine() {
  const cfg = structuredClone(DEFAULTS);
  for (const a of Object.values(cfg.agents)) a.bin = process.execPath; // every agent "installed"
  return { cfg, only: null, state: null };
}
function terminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  let screen = '';
  const output = new Writable({ write(c, _e, cb) { screen += c; cb(); } });
  output.columns = 140;
  output.rows = 40;
  output.isTTY = true;
  const scr = createScreen({ input, output }).start();
  useScreen(scr);
  const ed = { close: () => scr.stop() };
  const press = (name) => scr.key(undefined, { name, sequence: '' });
  // The last full frame drawn, without colors or cursor codes.
  const frame = (title) => screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(title).pop();
  return { ed, press, frame };
}
const tick = () => new Promise((r) => setImmediate(r));
const prefs = () => JSON.parse(fs.readFileSync(path.join(process.env.ORC_HOME, 'config.json'), 'utf8'));

test('parseAgyModels groups effort variants and drops non-gemini lines', () => {
  const list = parseAgyModels('Fetching…\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-low\tGemini Neon (Low)\ngemini-4-carbon-medium\tGemini Carbon (Medium)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)');
  assert.deepEqual(list, [
    { model: 'gemini-4-neon-{effort}', label: 'Gemini Neon', efforts: ['low', 'high'] },
    { model: 'gemini-4-carbon-{effort}', label: 'Gemini Carbon', efforts: ['medium'] },
  ]);
  assert.equal(fitEffort('max', ['low', 'medium', 'high']), 'high');
  assert.equal(fitEffort('xhigh', ['low', 'medium', 'high', 'xhigh']), 'xhigh');
});

test('slider marks the chosen level', () => {
  const s = slider(['low', 'medium', 'high', 'xhigh'], 'high', false).replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(s, /^●────●────◉────○\s+high$/);
});

test('/models: pick Claude Opus, raise effort, turn ultracode on', async () => {
  const engine = fakeEngine();
  const t = terminal();
  const done = modelsPicker(engine);
  assert.match(t.frame('Select model'), /Orchestrator/);
  assert.match(t.frame('Select model'), /Gemini Neon/);
  for (let i = 0; i < 30 && !/› +\d+\. Claude Opus/.test(t.frame('Select model')); i++) t.press('down');
  t.press('right');
  t.press('tab');
  t.press('return');
  await done;
  assert.equal(engine.cfg.run, 'direct');
  assert.equal(engine.cfg.solo.agent, 'claude');
  assert.equal(engine.cfg.solo.model, 'opus');
  assert.equal(engine.cfg.solo.effort, 'max'); // ultracode pushes the slider to the top
  assert.equal(engine.cfg.mode, 'ultra');
  assert.equal(prefs().solo.model, 'opus');
  t.ed.close();
});

test('/models → Orchestrator opens Planner / Executor / Ultracode', async () => {
  const engine = fakeEngine();
  const t = terminal();
  const done = modelsPicker(engine);
  for (let i = 0; i < 30 && !/› +1\. Orchestrator/.test(t.frame('Select model')); i++) t.press('up');
  t.press('return');
  await tick();
  const panel = t.frame('Orchestrator\n');
  assert.match(panel, /Planner/);
  assert.match(panel, /Executor/);
  assert.match(panel, /Ultracode/);
  assert.match(panel, /1 of \d+/);
  t.press('right'); // planner model: Gemini Neon → Gemini Carbon
  t.press('tab'); // → planner effort
  t.press('left'); // high → medium
  t.press('return');
  await done;
  assert.equal(engine.cfg.run, 'orch');
  assert.equal(engine.cfg.planner, 'gemini');
  assert.equal(engine.cfg.plannerModel, 'gemini-4-carbon-{effort}');
  assert.equal(engine.cfg.plannerEffort, 'medium');
  assert.equal(engine.cfg.executor, 'auto');
  t.ed.close();
});

test('/effort with one model: slider + ultracode; Esc cancels', async () => {
  const engine = fakeEngine();
  const t = terminal();
  let done = soloEffortPanel(engine);
  t.press('right');
  t.press('escape');
  await done;
  assert.equal(engine.cfg.solo.effort, 'medium');
  done = soloEffortPanel(engine);
  t.press('down');
  t.press('right'); // ultracode on
  t.press('return');
  await done;
  assert.equal(engine.cfg.mode, 'ultra');
  assert.equal(engine.cfg.solo.effort, 'xhigh'); // Gemini Neon tops out at xhigh
  t.ed.close();
});

test('orchestrator executor can be one model', async () => {
  const engine = fakeEngine();
  const t = terminal();
  const done = orchestratorPanel(engine, 1);
  t.press('left'); // Auto · team → last model (wraps)
  t.press('return');
  await done;
  assert.equal(engine.cfg.executor, 'claude');
  assert.equal(engine.cfg.executorModel, 'haiku');
  t.ed.close();
});

test('selectModel by name and plain-input routing', () => {
  const engine = fakeEngine();
  selectModel(engine, 'gpt-6-luna');
  assert.deepEqual([engine.cfg.run, engine.cfg.solo.agent, engine.cfg.solo.model], ['direct', 'codex', 'gpt-6-luna']);
  assert.deepEqual(runOptions(engine, 'fix it').opts, { agent: null, quick: true });
  selectModel(engine, 'orchestrator');
  assert.deepEqual(runOptions(engine, 'fix it').opts, { agent: null, quick: false });
  assert.deepEqual(runOptions(engine, '@claude fix it'), { task: 'fix it', opts: { agent: 'claude', quick: true } });
});

test('engine: forced executor narrows the team, planner keeps its model', () => {
  const cfg = fakeEngine().cfg;
  Object.assign(cfg, { executor: 'codex', executorModel: 'gpt-6-luna', planner: 'gemini', plannerModel: 'gemini-4-carbon-{effort}' });
  const e = new Engine(os.tmpdir(), cfg);
  assert.deepEqual(e.team(), ['codex']);
  assert.equal(e.plannerAgent(), 'gemini');
  assert.equal(e.execModel('codex'), 'gpt-6-luna');
  assert.equal(e.execModel('claude'), '');
  cfg.executor = 'auto';
  assert.equal(e.team().length, 3);
});

test('direct prompt carries short conversation memory', () => {
  const p = directPrompt({ task: 'now add tests', convo: [{ user: 'add greet()', agent: 'claude', reply: 'added greet.js' }] });
  assert.match(p, /user: add greet\(\)/);
  assert.match(p, /result \(claude\): added greet\.js/);
  assert.match(p, /REQUEST:\nnow add tests/);
  assert.doesNotMatch(directPrompt({ task: 'x', convo: [] }), /RECENT/);
});
