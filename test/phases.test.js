import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.ORC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-home-'));
const { Engine } = await import('../src/engine.js');
const { DEFAULTS, MODES } = await import('../src/config.js');
const { phasesOf, phaseOf } = await import('../src/phases.js');
const { board, phaseRows } = await import('../src/board.js');
const { launchLines } = await import('../src/launch.js');
const P = await import('../src/prompts.js');

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orc-phase-'));
const engine = (mode = 'normal') => {
  const e = new Engine(dir(), { ...structuredClone(DEFAULTS), mode });
  e.team = () => ['claude', 'gemini'];
  e.plannerAgent = () => 'claude';
  return e;
};
const usage = { in: 1, cached: 0, out: 1 };

test('normalize: the planner\'s phases are kept in order and every step is in one', () => {
  const e = engine();
  const p = e.normalize({
    goal: 'g',
    phases: [{ title: 'Audit', detail: 'find the problems' }, { title: 'Fix' }],
    steps: [
      { id: 's1', phase: 'Audit', do: 'read' },
      { id: 's2', phase: 'Fix', do: 'edit', deps: ['s1'] },
      { id: 's3', phase: 'audit', do: 'read more' }, // other case: the same phase
      { id: 's4', do: 'no phase named' }, // goes to the first
      { id: 's5', phase: 'Elsewhere', do: 'unknown phase' }, // a new phase is made for it
    ],
  }, ['claude', 'gemini'], 'claude');
  assert.deepEqual(p.phases.map((x) => x.title), ['Audit', 'Fix', 'Elsewhere']);
  assert.equal(p.phases[0].detail, 'find the problems');
  assert.deepEqual(p.steps.map((s) => s.phase), ['Audit', 'Fix', 'Audit', 'Audit', 'Elsewhere']);
});

test('normalize: no phases means one, "Execute"; Plan and Verify are orc\'s and are not accepted', () => {
  const e = engine();
  const none = e.normalize({ steps: [{ id: 's1', do: 'x' }] }, ['claude'], 'claude');
  assert.deepEqual(none.phases.map((x) => x.title), ['Execute']);
  assert.equal(none.steps[0].phase, 'Execute');
  const reserved = e.normalize({ phases: [{ title: 'Plan' }, { title: 'Verify' }, { title: 'Build' }], steps: [{ id: 's1', phase: 'Verify', do: 'x' }, { id: 's2', phase: 'Build', do: 'y' }] }, ['claude'], 'claude');
  assert.deepEqual(reserved.phases.map((x) => x.title), ['Build']);
  assert.deepEqual(reserved.steps.map((s) => s.phase), ['Build', 'Build']);
});

test('normalize: too many phases are folded into the last one; empty phases go; the first cannot expand', () => {
  const eco = engine('eco');
  assert.equal(MODES.eco.maxPhases, 2);
  const p = eco.normalize({
    phases: [{ title: 'A' }, { title: 'B' }, { title: 'C' }],
    steps: [{ id: 's1', phase: 'A', do: 'a' }, { id: 's2', phase: 'B', do: 'b' }, { id: 's3', phase: 'C', do: 'c' }],
  }, ['claude'], 'claude');
  assert.deepEqual(p.phases.map((x) => x.title), ['A', 'B']);
  assert.equal(p.steps[2].phase, 'B');
  const e = engine();
  const q = e.normalize({
    phases: [{ title: 'Audit', expand: true }, { title: 'Empty' }, { title: 'Fix', expand: true }],
    steps: [{ id: 's1', phase: 'Audit', do: 'read' }],
  }, ['claude'], 'claude');
  assert.deepEqual(q.phases, [{ title: 'Audit', detail: '' }, { title: 'Fix', detail: '', expand: true }]); // Audit has steps: no expand; Empty is dropped
});

test('phasesOf and phaseOf: a plan without phases (an older saved run) has one', () => {
  const plan = { steps: [{ id: 's1' }] };
  assert.deepEqual(phasesOf(plan).map((p) => p.title), ['Execute']);
  assert.equal(phaseOf(plan, plan.steps[0]), 'Execute');
  const withPhases = { phases: [{ title: 'Audit' }, { title: 'Fix' }], steps: [{ id: 's1', phase: 'Fix' }, { id: 's2', phase: 'gone' }] };
  assert.equal(phaseOf(withPhases, withPhases.steps[0]), 'Fix');
  assert.equal(phaseOf(withPhases, withPhases.steps[1]), 'Audit');
});

// A workflow with stubbed agents: records when each step starts and ends.
async function runPlan(e, plan, { onStep, expand } = {}) {
  const log = [];
  e.shadow.init();
  e.state = { task: 't', base: e.shadow.snap('base'), plan, status: {}, summaries: {}, snaps: {}, files: {}, learned: {}, reviews: [], ledger: [], created: new Date().toISOString(), mode: e.cfg.mode };
  e.execStep = async (s) => {
    log.push(`start ${s.id}`);
    await new Promise((r) => setTimeout(r, s.id === 's1' ? 40 : 5));
    log.push(`end ${s.id}`);
    return { ok: true, status: 'done', summary: onStep?.(s) || `did ${s.id}` };
  };
  e.verifyAndFix = async () => true;
  e.hook = async () => {};
  e.finish = (t0, stopped) => !stopped;
  e.save = () => {};
  const prompts = [];
  e.call = async (a) => {
    prompts.push(a.prompt);
    return { ok: true, usage, ms: 1, agent: a.agent, text: JSON.stringify(expand ? expand(a) : { steps: [] }) };
  };
  const ok = await e.execute({});
  return { ok, log, prompts };
}
const step = (id, phase, extra = {}) => ({ id, phase, title: id, agent: 'claude', effort: 'low', deps: [], files: [id], do: id, done: 'ok', verify: '', ...extra });

test('phases run in order: nothing of a later phase starts before the earlier phase is done', async () => {
  const e = engine('ultra'); // 3 steps may run together: the barrier is what holds the Fix steps back
  const plan = {
    goal: 'g', summary: '', phases: [{ title: 'Audit' }, { title: 'Fix' }],
    steps: [step('s1', 'Audit'), step('s2', 'Audit'), step('s3', 'Fix'), step('s4', 'Fix')],
  };
  const { ok, log } = await runPlan(e, plan);
  assert.equal(ok, true);
  const at = (x) => log.indexOf(x);
  assert.ok(at('end s1') < at('start s3') && at('end s2') < at('start s3'), log.join(' | '));
  assert.ok(at('end s1') < at('start s4') && at('end s2') < at('start s4'));
  assert.deepEqual(Object.values(e.state.status), ['done', 'done', 'done', 'done']);
});

test('an expand phase is planned after the earlier phases, from what they found', async () => {
  const e = engine();
  const plan = {
    goal: 'fix every bug', summary: '', phases: [{ title: 'Audit' }, { title: 'Fix', detail: 'one step per bug', expand: true }],
    steps: [step('s1', 'Audit')],
  };
  const { ok, log, prompts } = await runPlan(e, plan, {
    onStep: (s) => (s.id === 's1' ? 'bugs: parser.js:12 off by one; lexer.js:40 null deref' : undefined),
    expand: () => ({ steps: [
      { id: 'x1', title: 'Fix parser', files: ['parser.js'], do: 'fix off by one' },
      { id: 'x2', title: 'Fix lexer', files: ['lexer.js'], do: 'fix null deref', deps: ['x1'] },
    ] }),
  });
  assert.equal(ok, true);
  // The planner was asked for the Fix phase with the audit's findings in front of it.
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /PHASE TO PLAN NOW: Fix \(one step per bug\)/);
  assert.match(prompts[0], /parser\.js:12 off by one/);
  assert.match(prompts[0], /Audit → Fix/);
  // The new steps got fresh ids in that phase, with deps renamed, and ran after the audit.
  const fix = e.state.plan.steps.filter((s) => s.phase === 'Fix');
  assert.deepEqual(fix.map((s) => s.id), ['s2', 's3']);
  assert.deepEqual(fix[1].deps, ['s2']);
  assert.deepEqual(log, ['start s1', 'end s1', 'start s2', 'end s2', 'start s3', 'end s3']);
  assert.equal(e.state.plan.phases[1].expanded, true);
});

test('an expand phase that gets no steps is skipped, and the run still finishes', async () => {
  const e = engine();
  const plan = { goal: 'g', summary: '', phases: [{ title: 'Audit' }, { title: 'Fix', expand: true }], steps: [step('s1', 'Audit')] };
  const { ok, log } = await runPlan(e, plan, { expand: () => ({ steps: [] }) });
  assert.equal(ok, true);
  assert.deepEqual(log, ['start s1', 'end s1']);
});

test('the board shows Plan, the planner\'s phases, then Verify, with each agent under its phase', () => {
  const e = engine();
  board.begin('fix bugs', 'orch');
  e.state = {
    task: 'fix bugs', plan: { phases: [{ title: 'Audit', detail: 'find' }, { title: 'Fix' }], steps: [step('s1', 'Audit'), step('s2', 'Fix'), step('s3', 'Fix')] },
    status: {}, summaries: {},
  };
  e.boardSteps();
  const rows = phaseRows(board);
  assert.deepEqual(rows.map((r) => [r.title, r.items.length]), [['Plan', 0], ['Audit', 1], ['Fix', 2], ['Verify', 0]]);
  board.end();
});

test('the launch dialog lists the phases with their agents, and says when one is planned later', () => {
  const e = engine();
  const plan = {
    summary: 'Fix the bugs', assumptions: [],
    phases: [{ title: 'Audit', detail: 'find the problems' }, { title: 'Fix', detail: 'one step per problem', expand: true }],
    steps: [step('s1', 'Audit')],
  };
  const text = launchLines({ engine: e, name: 'fix-bugs', plan, planner: 'claude', critic: '', sel: 0, raw: false, feedback: '', cols: 100 }).join('\n').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  assert.match(text, /1\. Plan\s+✔/);
  assert.match(text, /2\. Audit\s+1 agent/);
  assert.match(text, /3\. Fix\s+its steps are planned when the earlier phases are done/);
  assert.match(text, /4\. Verify/);
});

test('the planning prompt asks for phases', () => {
  const e = engine();
  const prompt = P.planPrompt({ task: 'audit and fix', cwd: '/p', map: '', cfg: e.cfg, members: ['claude'], mode: e.mode, verify: [] });
  assert.match(prompt, /"phases":\[\{"title":"Audit"/);
  assert.match(prompt, /PHASES: group the steps into phases/);
  assert.match(prompt, /at most 4/);
  assert.match(prompt, /"expand": true/);
});
