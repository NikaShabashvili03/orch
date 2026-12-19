import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
// The work itself: /q /plan /run /btw /workflows /todos /diff /rewind /redo /verify /init.
import { detectVerify, saveProject } from '../config.js';
import { k, log, getScreen, suspended } from '../ui.js';
import { board, workflowsView } from '../board.js';
import { initPrompt } from '../prompts.js';
import { live, alias, splitAgent } from './shared.js';

// /workflows (ctrl+o, or ↓ then Enter on the task panel).
export function workflowActions(engine) {
  return {
    stopAll: () => engine.interrupt(),
    pause: () => engine.pause(),
    // p on a paused or stopped workflow: queue /run, which continues it.
    resume: () => {
      const st = engine.state;
      if (engine.busy || !st || st.plan.direct || st.finished) return false;
      live.submit?.('/run');
      return true;
    },
  };
}
export async function openTasks(engine) {
  const scr = getScreen();
  if (!scr) {
    if (!board.items.length) return log(k.gray('Nothing has run yet.'));
    for (const it of board.items) log(`  ${it.status.padEnd(9)} ${it.phase ? `[${it.phase}] ` : ''}${it.title}  ${k.gray([it.agent, it.effort].filter(Boolean).join('·'))}`);
    return;
  }
  await scr.openView(workflowsView(board, workflowActions(engine)));
}

// The steps not yet done, as JSON in the editor; what comes back replaces them.
export async function editPlan(engine) {
  const st = engine.state;
  if (!st) { log(k.gray('No saved plan here.')); return false; }
  const done = st.plan.steps.filter((s) => st.status[s.id] === 'done');
  const rest = st.plan.steps.filter((s) => st.status[s.id] !== 'done')
    .map(({ id, title, agent, model, effort, deps, files, do: d, done: dn, verify }) => ({ id, title, agent, model, effort, deps, files, do: d, done: dn, verify }));
  const file = path.join(engine.cwd, '.orc', 'plan-edit.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ goal: st.plan.goal || st.task, steps: rest }, null, 2));
  const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');
  await suspended(() => new Promise((resolve) => {
    const child = spawn(editor, [file], { stdio: 'inherit', shell: true });
    child.on('exit', resolve);
    child.on('error', resolve);
  }));
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { log(k.red(`The plan is not valid JSON (${e.message}); nothing changed.`)); return false; }
  const steps = Array.isArray(j.steps) ? j.steps.filter((s) => s && s.id && s.do) : [];
  const doneIds = new Set(done.map((s) => s.id));
  st.plan = { ...st.plan, goal: j.goal || st.plan.goal, steps: [...done, ...steps.filter((s) => !doneIds.has(s.id)).map((s) => ({ deps: [], files: [], ...s }))] };
  for (const s of steps) if (st.status[s.id] && st.status[s.id] !== 'done') delete st.status[s.id];
  engine.save();
  log(k.green(`✔ Plan updated: ${steps.length} step${steps.length === 1 ? '' : 's'} left`));
  return true;
}

export const commands = alias({
  tasks: async ({ engine }) => { await openTasks(engine); },
  q: async ({ engine }, arg) => {
    if (!arg) { log(k.red('Usage: /q [@agent] <task>')); return; }
    const { agent, rest: task } = splitAgent(arg);
    await engine.runTask(task, { quick: true, agent });
  },
  plan: async ({ engine }, arg) => {
    if (!arg) { if (engine.state) engine.status(); else log(k.red('Usage: /plan <task>')); return; }
    const { agent, rest: task } = splitAgent(arg);
    await engine.runTask(task, { planOnly: true, agent });
  },
  run: async ({ engine }, arg) => {
    // /run edit: the remaining steps open in the editor (like ctrl+g on a plan in Claude Code).
    if (arg === 'edit') { if (await editPlan(engine)) await engine.resume(); return; }
    await engine.resume();
  },
  btw: async ({ engine }, arg) => {
    if (!arg) { log(k.red('Usage: /btw [@agent] <question>')); return; }
    const { agent, rest: q } = splitAgent(arg);
    await engine.btw(q, agent);
  },
  todos: ({ engine }) => { engine.status(); },
  diff: ({ engine }, arg) => { engine.diff(arg === 'full'); },
  rewind: ({ engine }, arg) => { engine.undo(arg || undefined); },
  redo: ({ engine }) => { engine.redo(); },
  verify: async ({ engine }) => { await engine.checks(); },
  init: async ({ engine, cfg }) => {
    const found = detectVerify(engine.cwd);
    cfg.verify = found;
    saveProject(engine.cwd, { verify: found });
    log(found.length ? `Checks after every step: ${found.map((c) => k.cyan(c)).join(' · ')}` : k.gray('No checks detected.'));
    await engine.runTask(initPrompt(), { quick: true });
  },
}, { workflows: 'tasks', bashes: 'tasks', quick: 'q', continue: 'run', ask: 'btw', undo: 'rewind', check: 'verify' });
