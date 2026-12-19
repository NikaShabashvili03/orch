// What the slash-command modules and the REPL share: the open conversation, the version,
// and how a typed line becomes a task.
import { ADAPTERS } from '../agents.js';
import { savePrefs } from '../config.js';
import { k, log, ask } from '../ui.js';
import { orcVersion } from '../selfupdate.js';
import { choiceDialog } from '../launch.js';
import { activeSummary } from '../pickers.js';

export const VERSION = orcVersion(); // works in the standalone exe too

// The conversation (a saved session) and the REPL's submit; set by the REPL, read by commands.
export const live = { session: null, unlisten: null, submit: null };

// Table helpers: several names for one handler (/h, /? → /help).
export function alias(table, names) {
  for (const [a, b] of Object.entries(names)) table[a] = table[b];
  return table;
}

export function setPref(engine, key, value) {
  engine.cfg[key] = value;
  savePrefs({ [key]: value });
  log(activeSummary(engine));
}

export function splitAgent(text) {
  const m = text.match(/^@(\w+)\s+([\s\S]+)$/);
  if (m && ADAPTERS[m[1]]) return { agent: m[1], rest: m[2].trim() };
  return { agent: null, rest: text };
}

// Plain input: the selected model answers directly, the orchestrator plans and runs, or
// plan mode only plans.
export function runOptions(engine, line) {
  const { agent, rest } = splitAgent(line);
  const run = engine.cfg.run;
  return { task: rest, opts: { agent, quick: !!agent || run === 'direct' } };
}

// Plan mode, as in Claude Code: the model (or the orchestrator's planner) only plans,
// read-only; then "Ready to code?" switches mode and carries the plan out.
export async function planFirst(engine, task, opts) {
  const ok = await engine.runTask(task, opts.quick ? opts : { ...opts, planOnly: true });
  const plan = engine.lastReply;
  if (!ok || !plan || engine.permMode !== 'plan') return;
  const options = [
    { key: 'auto', label: 'Yes, and use auto mode' },
    { key: 'acceptEdits', label: 'Yes, and accept edits' },
    { key: 'default', label: 'Yes, and approve manually' },
    { key: 'keep', label: 'No, keep planning' },
  ];
  let pick = await choiceDialog({ title: 'Ready to code?', body: ['Exit plan mode and carry out the plan above?'], options });
  if (pick === undefined) {
    const a = await ask(`\n${k.cyan('Ready to code?')} ${k.gray('[a]uto mode · [e]dits accepted · [m]anual · [n]o, keep planning')} › `);
    pick = { a: 'auto', e: 'acceptEdits', m: 'default' }[(a || 'n')[0].toLowerCase()] || 'keep';
  }
  if (!pick || pick === 'keep') { log(k.gray('  ⎿  Still in plan mode · say what to change')); return; }
  engine.permMode = pick;
  log(k.gray(`  ⎿  ${pick === 'default' ? 'Plan mode off' : pick === 'auto' ? 'Auto mode on' : 'Accept edits on'} · carrying out the plan`));
  if (opts.quick) await engine.runTask(`${task}\n\nCarry out this plan:\n${plan}`, opts);
  else await engine.resume({ yes: true });
}
