import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';

process.env.ORC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-home-'));

const { Board, statusLines, panelLines, workflowsView, phaseRows, slug } = await import('../src/board.js');
const { launchLines, launchDialog } = await import('../src/launch.js');
const { createScreen, useScreen } = await import('../src/ui.js');
const { DEFAULTS } = await import('../src/config.js');
const { Engine } = await import('../src/engine.js');

const plain = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

// A workflow half way through: plan done, s1 running, s2 waiting.
function sample() {
  const b = new Board();
  b.begin('add a login page to the app', 'orch');
  b.description = 'Login form, route and tests.';
  const plan = b.pending('plan', { title: 'Plan', agent: 'gemini', role: 'plan' });
  b.run(plan, { effort: 'high', prompt: 'plan it' });
  b.done(plan, { status: 'done', output: '**s1** form', usage: { in: 1000, out: 200, cached: 5000 } });
  const s1 = b.pending('s1', { title: 's1 Login form', agent: 'codex', role: 'exec' });
  const s2 = b.pending('s2', { title: 's2 Tests', agent: 'claude', role: 'exec' });
  b.run(s1, { effort: 'medium', model: 'gpt-6-luna', prompt: 'build the form', ctrl: new AbortController() });
  b.act(s1, 'Read src/app.js');
  b.act(s1, 'Edit src/login.js');
  return { b, plan, s1, s2 };
}

test('workflow: name, phases, live block and task panel', () => {
  assert.equal(slug('Add a login page to the app!'), 'add-login-page-app');
  const { b } = sample();
  assert.equal(b.name, 'add-login-page-app');
  const ph = phaseRows(b);
  assert.deepEqual(ph.map((p) => [p.title, p.status, p.items.length]), [['Plan', 'done', 1], ['Execute', 'running', 2], ['Verify', 'pending', 0]]);
  const live = plain(statusLines(b, 110, 0).join('\n'));
  assert.match(live, /Running workflow add-login-page-app…/);
  assert.match(live, /esc to interrupt/);
  assert.match(live, /s1 Login form +GPT-6 Luna·medium .*Edit src\/login\.js/);
  const panel = plain(panelLines(b, 110, 0, false)[0]);
  assert.match(panel, /add-login-page-app · Execute 2\/3 · 3 agents/);
  assert.match(panel, /↓ to manage/);
  assert.match(plain(panelLines(b, 110, 0, true)[0]), /^❯ .*enter to view/);
});

test('/workflows: phases → agents → detail; x stops, r restarts, f filters, esc backs out', () => {
  const { b, s1 } = sample();
  const calls = [];
  const v = workflowsView(b, { stopAll: () => calls.push('stopAll'), pause: () => calls.push('pause'), resume: () => true });
  let scr = plain(v.render(110, 24).join('\n'));
  assert.match(scr, /Workflows › add-login-page-app/);
  assert.match(scr, /Login form, route and tests\./);
  assert.match(scr, /❯ [◐◓◑◒] 2\. Execute +2 agents/); // starts on the running phase
  assert.match(scr, /1\. Plan/);
  assert.match(scr, /x stop workflow · p pause/);
  v.onKey(undefined, { name: 'return' }); // into Execute
  scr = plain(v.render(110, 24).join('\n'));
  assert.match(scr, /add-login-page-app › Execute/);
  assert.match(scr, /❯ [◐◓◑◒] s1 Login form/);
  assert.match(scr, /Recent tool calls/);
  assert.match(scr, /⏺ Read src\/app\.js/);
  assert.match(scr, /[◐◓◑◒] Edit src\/login\.js/);
  v.onKey('f', { name: 'f' }); // running only
  assert.doesNotMatch(plain(v.render(110, 24).join('\n')), /s2 Tests/);
  v.onKey('f', { name: 'f' }); v.onKey('f', { name: 'f' }); v.onKey('f', { name: 'f' }); // back to all
  v.onKey(undefined, { name: 'return' }); // the agent itself
  scr = plain(v.render(110, 24).join('\n'));
  assert.match(scr, /Prompt/);
  assert.match(scr, /build the form/);
  v.onKey('r', { name: 'r' });
  assert.equal(s1.restartReq, true);
  assert.match(plain(v.render(110, 24).join('\n')), /Restarting the agent/);
  s1.restartReq = false;
  v.onKey('x', { name: 'x' });
  assert.equal(s1.stopReq, true);
  assert.equal(v.onKey(undefined, { name: 'escape' }), null); // agent → phase
  assert.equal(v.onKey(undefined, { name: 'escape' }), null); // phase → run
  v.onKey('p', { name: 'p' });
  assert.deepEqual(calls, ['pause']);
  assert.equal(v.onKey(undefined, { name: 'escape' }), 'close');
});

test('/workflows lists earlier runs; a retried agent reads "(retry 1)"', () => {
  const { b, s1 } = sample();
  b.done(s1, { status: 'done' });
  b.end();
  b.begin('write the docs', 'orch');
  const d = b.pending('s1', { title: 's1 Docs', agent: 'gemini', role: 'exec' });
  b.run(d, { prompt: 'docs' });
  b.run(d, { prompt: 'docs' });
  const v = workflowsView(b);
  let scr = plain(v.render(110, 24).join('\n'));
  assert.match(scr, /add-login-page-app/);
  assert.match(scr, /❯ [◐◓◑◒] write-docs/);
  v.onKey(undefined, { name: 'return' }); // the run
  v.onKey(undefined, { name: 'down' }); // Plan → Execute
  v.onKey(undefined, { name: 'return' });
  scr = plain(v.render(110, 24).join('\n'));
  assert.match(scr, /s1 Docs \(retry 1\)/);
});

test('launch dialog: phases, caution, options; keys pick an answer or send feedback', async () => {
  const cfg = structuredClone(DEFAULTS);
  cfg.verify = ['npm test'];
  cfg.mode = 'normal';
  cfg.effort = 'medium';
  cfg.agents.claude.model = 'sonnet';
  const engine = new Engine(os.tmpdir(), cfg);
  const plan = {
    summary: 'Add a login page.', assumptions: [],
    steps: [
      { id: 's1', title: 'Login form', agent: 'codex', deps: [], files: ['src/login.js'], do: 'build it', done: 'renders', verify: '' },
      { id: 's2', title: 'Tests', agent: 'claude', deps: ['s1'], files: [], do: 'test it', done: 'passes', verify: 'npm test' },
    ],
  };
  const text = plain(launchLines({ engine, name: 'add-login-page', plan, planner: 'gemini', critic: 'claude', sel: 0, raw: false, feedback: '', cols: 110 }).join('\n'));
  assert.match(text, /Run workflow\?/);
  assert.match(text, /⏺ Workflow\(add-login-page\)/);
  assert.match(text, /1\. Plan +✔ Gemini Neon · reviewed by Claude Sonnet/);
  assert.match(text, /2\. Execute +2 agents: GPT-6 Luna ×1 · Claude Sonnet ×1/);
  assert.match(text, /s2 +Tests +Claude Sonnet·medium ← s1/);
  assert.match(text, /3\. Verify +checks: npm test/);
  assert.match(text, /⚠ About \d+ more agent calls/);
  assert.match(text, /❯ 1\. Yes, run it/);
  assert.match(text, /2\. Yes, and don't ask again this session/);
  assert.match(text, /3\. View raw plan/);
  assert.match(text, /4\. No/);
  const raw = plain(launchLines({ engine, name: 'x', plan, planner: 'gemini', critic: '', sel: 2, raw: true, feedback: '', cols: 110 }).join('\n'));
  assert.match(raw, /done when +renders/);

  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new Writable({ write(_c, _e, cb) { cb(); } });
  output.columns = 110;
  output.rows = 40;
  const scr = createScreen({ input, output }).start();
  useScreen(scr);
  let p = launchDialog({ engine, name: 'x', plan, planner: 'gemini', critic: '' });
  scr.key(undefined, { name: 'down' });
  scr.key(undefined, { name: 'return' });
  assert.equal(await p, 'always');
  p = launchDialog({ engine, name: 'x', plan, planner: 'gemini', critic: '' });
  for (const ch of 'use jwt') scr.key(ch, { name: ch === ' ' ? 'space' : ch });
  scr.key(undefined, { name: 'return' });
  assert.deepEqual(await p, { feedback: 'use jwt' });
  p = launchDialog({ engine, name: 'x', plan, planner: 'gemini', critic: '' });
  scr.key(undefined, { name: 'escape' });
  assert.equal(await p, 'no');
  scr.stop();
  useScreen(null);
});

test('screen: ↓ on an empty line focuses the task panel, Enter opens it', () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  let out = '';
  const output = new Writable({ write(c, _e, cb) { out += c; cb(); } });
  output.columns = 100;
  output.rows = 30;
  const scr = createScreen({ input, output }).start();
  let opened = 0;
  scr.hooks = {
    panel: (_c, _f, focused) => [focused ? '❯ wf · Execute 2/3' : '  wf · Execute 2/3  ↓ to manage'],
    panelOpen: () => { opened++; },
    footer: () => 'FOOTER',
  };
  scr.renderNow();
  assert.match(plain(out), /wf · Execute 2\/3 {2}↓ to manage/);
  scr.key(undefined, { name: 'down' });
  scr.renderNow();
  assert.ok(plain(out).includes('❯ wf · Execute 2/3'));
  scr.key(undefined, { name: 'return' });
  assert.equal(opened, 1);
  scr.stop();
});

test('permission modes: Shift+Tab cycle, footer, agent flags, old plan config', async () => {
  const { cycleMode, footerLeft } = await import('../src/repl.js');
  const { ADAPTERS } = await import('../src/agents.js');
  const cfg = structuredClone(DEFAULTS);
  const e = new Engine(os.tmpdir(), cfg);
  assert.equal(e.permMode, 'default');
  assert.match(plain(footerLeft(e)), /\? for shortcuts/);
  assert.deepEqual([cycleMode(e), cycleMode(e), cycleMode(e), cycleMode(e)], ['acceptEdits', 'plan', 'auto', 'default']);
  e.permMode = 'acceptEdits';
  assert.match(plain(footerLeft(e)), /⏵⏵ accept edits on \(shift\+tab to cycle\)/);
  e.permMode = 'plan';
  assert.match(plain(footerLeft(e)), /⏸ plan mode on/);
  e.permMode = 'auto';
  assert.match(plain(footerLeft(e)), /⏵⏵ auto mode on/);
  assert.equal(e.noAsk, true);
  assert.equal(e.noLaunchDialog, true);

  const args = (agent, role, perm) => ADAPTERS[agent].build({ prompt: 'x', role, effort: 'medium', model: '', perm }).args.join(' ');
  assert.match(args('claude', 'exec', 'auto'), /--permission-mode auto/);
  assert.doesNotMatch(args('claude', 'exec', 'auto'), /allowedTools/);
  assert.match(args('claude', 'exec', 'plan'), /--permission-mode plan/);
  assert.match(args('claude', 'exec', 'default'), /--permission-mode acceptEdits/);
  assert.match(args('claude', 'plan', 'auto'), /--permission-mode dontAsk --allowedTools Read,Grep,Glob/); // plans stay read-only
  assert.match(args('codex', 'exec', 'auto'), /--approve-for-me/);
  assert.doesNotMatch(args('codex', 'exec', 'auto'), / -s /); // codex refuses -s with --approve-for-me
  assert.match(args('codex', 'exec', 'plan'), /-s read-only/);
  assert.doesNotMatch(args('codex', 'review', 'auto'), /approve-for-me/);
  assert.match(args('gemini', 'exec', 'plan'), /--mode plan/);
  assert.match(args('gemini', 'exec', 'auto'), /--mode auto/);

  // auto mode never asks: a failed step is retried once, then the workflow stops.
  const quiet = new Engine(os.tmpdir(), structuredClone(DEFAULTS));
  quiet.permMode = 'auto';
  const step = { id: 's1', title: 'x' };
  assert.equal(await quiet.onFailure(step, 'boom', {}), 'retry');
  assert.equal(await quiet.onFailure(step, 'boom', {}), 'abort');

  const old = structuredClone(DEFAULTS);
  old.run = 'plan';
  const o = new Engine(os.tmpdir(), old);
  assert.deepEqual([old.run, o.permMode], ['orch', 'plan']);
});

test('roles from .orc/agents decide a step\'s agent, model and effort; custom commands autocomplete', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-roles-'));
  fs.mkdirSync(path.join(dir, '.orc', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.orc', 'agents', 'frontend.md'), '---\nname: frontend\ndescription: UI work\nagent: gemini\nmodel: gemini-4-neon-{effort}\neffort: high\n---\nUse the Btn component.\n');
  fs.mkdirSync(path.join(dir, '.orc', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.orc', 'commands', 'ship.md'), '---\ndescription: ship it\n---\nShip $ARGUMENTS\n');
  const e = new Engine(dir, structuredClone(DEFAULTS));
  const { loadRoles } = await import('../src/extend.js');
  e.roles = loadRoles(dir);
  const plan = e.normalize({ steps: [{ id: 's1', title: 'Button', agent: 'codex', effort: 'low', role: 'frontend', do: 'x' }, { id: 's2', title: 'API', agent: 'codex', do: 'y' }] }, ['gemini', 'codex', 'claude'], 'codex');
  assert.equal(plan.steps[0].agent, 'gemini');
  assert.equal(plan.steps[0].effort, 'high');
  assert.equal(plan.steps[0].model, 'gemini-4-neon-{effort}');
  assert.match(plan.steps[0].roleRules, /Btn component/);
  assert.equal(plan.steps[1].agent, 'codex');
  const P = await import('../src/prompts.js');
  assert.match(P.execPrompt({ task: 't', step: { ...plan.steps[0], files: [] }, history: [] }), /Role rules \(frontend\):\nUse the Btn component\./);
  const { suggest } = await import('../src/repl.js');
  const s = suggest('/shi', e);
  assert.ok(s.some((x) => x.label.startsWith('/ship') && /ship it/.test(x.desc)));
});

test('parallel steps that share a file run in worktrees and both land in the project; best of N keeps the judged winner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-iso-'));
  fs.writeFileSync(path.join(dir, 'app.js'), 'line1\nline2\nline3\nline4\nline5\nline6\n');
  const e = new Engine(dir, structuredClone(DEFAULTS));
  e.state = { task: 't', plan: { steps: [] }, status: {}, summaries: {} };
  e.shadow.init();
  const before = e.shadow.snap('base');
  // Two steps edit different lines of the same file, each in its own worktree.
  e.execStep = async (s, extra, eff, cwd) => {
    const f = path.join(cwd || dir, 'app.js');
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines[s.id === 's1' ? 0 : 5] = `${s.id} was here`;
    fs.writeFileSync(f, lines.join('\n'));
    if (s.id === 's2') fs.writeFileSync(path.join(cwd || dir, 'new.txt'), 'new');
    return { ok: true, status: 'done', summary: s.id };
  };
  const batch = [{ id: 's1', title: 'a', files: ['app.js'] }, { id: 's2', title: 'b', files: ['app.js'] }];
  batch.isolated = true;
  const res = await e.runIsolated(batch, before);
  const now = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  assert.match(now, /^s1 was here\n/);
  assert.match(now, /s2 was here/);
  assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'new');
  assert.deepEqual(res.map((r) => r.files.sort()), [['app.js'], ['app.js', 'new.txt']]);

  // Best of 2: candidates write different content; the judge (a stubbed call) picks #1.
  e.cfg.mode = 'ultra'; e.cfg.bestOf = 2;
  const step = { id: 's3', title: 'c', agent: 'claude', do: 'x', done: 'y', files: [] };
  assert.equal(e.bestOf([step]), 2);
  const b2 = e.shadow.snap('b2');
  e.execStep = async (s, extra, eff, cwd) => { fs.writeFileSync(path.join(cwd, 'pick.txt'), s.id); return { ok: true, status: 'done', summary: s.id }; };
  e.call = async () => ({ ok: true, text: '{"winner":1,"why":"better"}' });
  const r = await e.bestStep(step, b2, 2);
  assert.equal(fs.readFileSync(path.join(dir, 'pick.txt'), 'utf8'), 's3#2');
  assert.equal(r.summary, 's3#2');
  const { listWorktrees } = await import('../src/worktree.js');
  assert.equal(listWorktrees(dir).length, 0);
});

test('engine.call builds its prompt (notes, vault, skills, permissions) and reports a missing agent cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-call-'));
  const cfg = structuredClone(DEFAULTS);
  cfg.agents.claude.bin = 'orc-missing-binary-xyz';
  const e = new Engine(dir, cfg);
  const r = await e.call({ agent: 'claude', role: 'exec', prompt: 'x', label: 'x', title: 'x' });
  assert.equal(r.ok, false);
  assert.match(r.error, /not found/);
});

test('a step can ask an earlier step\'s agent a question and runs again with the answer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-ask-'));
  const e = new Engine(dir, structuredClone(DEFAULTS));
  const s1 = { id: 's1', title: 'API', agent: 'gemini', do: 'make api', done: 'ok', files: ['api.js'] };
  const s2 = { id: 's2', title: 'UI', agent: 'claude', do: 'use api', done: 'ok', files: ['ui.js'] };
  e.state = { task: 'app', plan: { steps: [s1, s2] }, status: { s1: 'done', s2: 'running' }, summaries: { s1: 'added getUser(id)' } };
  const calls = [];
  e.call = async (a) => {
    calls.push(a);
    if (a.title === 's2 asks') return { ok: true, usage: { in: 1, cached: 0, out: 1 }, ms: 1, text: 'getUser(id) returns {name, email}', agent: a.agent };
    const answered = /ANSWER \(s1 /.test(a.prompt);
    return { ok: true, usage: { in: 1, cached: 0, out: 1 }, ms: 1, agent: a.agent, text: answered ? '{"status":"done","summary":"used getUser"}' : '{"status":"question","ask":{"to":"s1","question":"what does getUser return?"}}' };
  };
  const r = await e.execStep(s2);
  assert.equal(r.status, 'done');
  assert.equal(r.summary, 'used getUser');
  const ask = calls.find((c) => c.title === 's2 asks');
  assert.equal(ask.agent, 'gemini');           // the agent that did s1 answers
  assert.equal(ask.perm, 'plan');              // read-only
  assert.match(ask.prompt, /added getUser\(id\)/);
  assert.match(calls.at(-1).prompt, /returns \{name, email\}/);
  // A step that keeps asking stops after two questions.
  e.call = async (a) => (a.title?.endsWith('asks') ? { ok: true, usage: { in: 1, cached: 0, out: 1 }, ms: 1, text: 'no idea' } : { ok: true, usage: { in: 1, cached: 0, out: 1 }, ms: 1, text: '{"status":"question","ask":{"to":"planner","question":"?"}}' });
  const s3 = { ...s2, id: 's3' };
  const r3 = await e.execStep(s3);
  assert.equal(s3.asked, 3);
  assert.equal(r3.status, 'blocked');
});

test('a check that cannot run is skipped; it does not drive fix rounds', async () => {
  const { brokenCheck } = await import('../src/engine.js');
  assert.match(brokenCheck('npm error Missing script: "test"\nnpm error', 1), /Missing script/);
  assert.ok(brokenCheck("'pytest' is not recognized as an internal or external command", 1));
  assert.ok(brokenCheck('bash: foo: command not found', 127));
  assert.equal(brokenCheck('# tests 3\n# fail 1\nAssertionError: 6 !== 10', 1), '');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-chk-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const e = new Engine(dir, structuredClone(DEFAULTS));
  const s = { id: 's1', verify: 'npm test' };
  assert.equal(await e.runChecks([s]), null);
  assert.equal(s.verify, '');
});

test('quickTriage decides obvious requests without a model call', async () => {
  const { quickTriage } = await import('../src/engine.js');
  assert.equal(quickTriage('add a sub function to math.js'), 'task');
  assert.equal(quickTriage('Fix the failing test'), 'task');
  assert.equal(quickTriage('დაამატე ღილაკი'), 'task');
  assert.equal(quickTriage('what does add return?'), 'question');
  assert.equal(quickTriage('რა აკეთებს ეს ფუნქცია?'), 'question');
  assert.equal(quickTriage('how does auth work, and then fix the bug?'), '');
  assert.equal(quickTriage('the login page is broken'), '');
  assert.equal(quickTriage('can you add a button'), '');
  assert.equal(quickTriage('address the comments'), '');
});

test('a paused workflow: a message changes what is left (done steps stay) and it continues; unrelated ones run fresh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-pause-'));
  const e = new Engine(dir, structuredClone(DEFAULTS));
  const s1 = { id: 's1', title: 'API', agent: 'claude', do: 'a', done: 'x', files: [] };
  const s2 = { id: 's2', title: 'UI', agent: 'claude', do: 'b', done: 'x', files: [] };
  e.state = { task: 'ღილაკის დამატება', plan: { goal: 'Add a button', steps: [s1, s2] }, status: { s1: 'done', s2: 'running' }, summaries: { s1: 'ok' }, snaps: {}, files: {}, paused: true, name: 'add-a-button' };
  assert.equal(e.goal(), 'Add a button');
  let seen;
  e.makePlan = async (task, team, extra) => { seen = extra; return { goal: 'Add a red button', steps: [{ ...s1, title: 'CHANGED' }, { ...s2, do: 'make it red' }] }; };
  let ran;
  e.continueRun = async (opts, word) => { ran = word; return true; };
  assert.equal(await e.runTask('წითელი იყოს'), true);
  assert.equal(seen.feedback, 'წითელი იყოს');
  assert.equal(seen.prev.paused, true);
  assert.equal(seen.prev.steps[0].status, 'done');
  assert.equal(e.state.plan.steps[0].title, 'API');        // the done step is kept as it was
  assert.equal(e.state.plan.steps[1].do, 'make it red');
  assert.equal(e.state.status.s2, undefined);              // runs again
  assert.equal(e.state.plan.goal, 'Add a red button');
  assert.equal(ran, 'changed and resumed');
  assert.deepEqual(e.state.amendments, ['წითელი იყოს']);
  // Unrelated message: the paused flag clears and it runs as a normal task.
  e.state.paused = true;
  e.makePlan = async () => ({ unrelated: true });
  assert.equal(await e.amend('what is 2+2?'), null);
  assert.equal(e.state.paused, false);
});

test('normalize keeps the English goal and the unrelated flag from the planner', () => {
  const e = new Engine(fs.mkdtempSync(path.join(os.tmpdir(), 'orc-norm-')), structuredClone(DEFAULTS));
  const p = e.normalize({ goal: 'Add a div function', steps: [{ id: 's1', do: 'x' }] }, ['claude'], 'claude');
  assert.equal(p.goal, 'Add a div function');
  assert.equal(e.normalize({ unrelated: true }, ['claude'], 'claude').unrelated, true);
  assert.equal(p.unrelated, undefined);
});
