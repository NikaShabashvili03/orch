// The work itself: /q /plan /run /btw /workflows /todos /diff /rewind /redo /verify /init.
import { detectVerify, saveProject } from '../config.js';
import { k, log, getScreen } from '../ui.js';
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
  run: async ({ engine }) => { await engine.resume(); },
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
