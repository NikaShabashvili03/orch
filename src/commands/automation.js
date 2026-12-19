// Work that runs on its own: /loop /schedule /remote (Telegram) /ui (the browser dashboard).
import { binFor, available, extractJSON } from '../agents.js';
import { k, log, short, interactive } from '../ui.js';
import { board } from '../board.js';
import { usageReport, usageLines } from '../limits.js';
import { Remote, formatBoard } from '../remote.js';
import { parseLoopArgs, runLoop } from '../loop.js';
import { addSchedule, listSchedules, removeSchedule, runNow } from '../schedule.js';
import { live, runOptions } from './shared.js';

// ── Telegram (/remote) ──────────────────────────────────────────────
let remote = null;
export const getRemote = () => (remote ||= new Remote({}));
const plainText = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

// Commands from the phone: /status /run /stop /usage /last, or plain text as a new task.
export function startRemote(engine) {
  const r = getRemote();
  engine.remote = r;
  if (r.running) return;
  r.running = true;
  r.start({
    onCommand: async (name, arg) => {
      if (name === 'status') return r.send(formatBoard(board));
      if (name === 'run' && arg) { r.send(`Queued: ${short(arg, 200)}`); live.submit?.(arg); return; }
      if (name === 'stop') { engine.interrupt(); return r.send('Stopped.'); }
      if (name === 'usage') return r.send(plainText(usageLines(await usageReport(engine.cfg, { binFor, available }), 60).join('\n')));
      if (name === 'last') return r.send(engine.lastReply || 'Nothing yet.');
      return r.send('Commands: /status /run <task> /stop /usage /last · or just write a task');
    },
    onPair: () => log(`${k.green('✔')} Phone paired · tasks, approvals and notifications now reach Telegram`),
  }).finally(() => { r.running = false; });
}

// The bot token never shows on screen or in the transcript.
function secretInput(label) {
  let buf = '';
  return interactive({
    render: () => [k.bold(label), `› ${'•'.repeat(buf.length)}`, k.gray('Enter to save · Esc to cancel')],
    onKey: (key, s) => {
      if (key.name === 'escape') return { done: null };
      if (key.name === 'return' || key.name === 'enter') return { done: buf.trim() };
      if (key.name === 'backspace') buf = buf.slice(0, -1);
      else if (s && !key.ctrl && !key.meta) buf += s;
      return null;
    },
  });
}

async function remoteCommand(engine, arg) {
  const r = getRemote();
  if (arg === 'setup') {
    let token = process.env.ORC_TELEGRAM_TOKEN || await secretInput('Telegram bot token (from @BotFather → /newbot)');
    if (!token) { log(k.gray('Cancelled. Without a terminal, set ORC_TELEGRAM_TOKEN.')); return; }
    try {
      const user = await r.setup(token);
      token = null;
      const code = r.beginPairing();
      log(`${k.green('✔')} Bot @${user} connected. Send this to the bot on your phone: ${k.bold(`/pair ${code}`)}`);
      startRemote(engine);
    } catch (e) { log(k.red(`✖ ${e.message}`)); }
    return;
  }
  if (arg === 'off') { r.off(); engine.remote = null; log(k.gray('Phone disconnected; token and pairing deleted.')); return; }
  if (arg === 'on') { if (!r.paired()) { log(k.yellow('Not paired yet: /remote setup')); return; } startRemote(engine); log(k.gray('Phone bridge on.')); return; }
  log(r.configured() ? `Telegram bot @${r.cfg?.username || '?'} · ${r.paired() ? k.green('paired') : k.yellow('waiting for /pair')} · ${r.running ? 'on' : 'off'}` : k.gray('Not set up. /remote setup connects a Telegram bot: progress, approvals and tasks from your phone.'));
}

// Called when orc exits.
export const stopRemote = () => remote?.stop?.();

export const commands = {
  loop: async ({ engine }, arg) => {
    if (!arg) { log(k.red('Usage: /loop [N] [every 10m] [until "npm test" | until <condition>:] <task>')); return; }
    const a = parseLoopArgs(arg);
    const judge = async () => {
      const r = await engine.call({ agent: engine.plannerAgent(), role: 'review', effort: 'low', side: true, perm: 'plan', label: 'loop check', title: 'Loop check',
        prompt: `Look at the project now. Is this condition true: ${a.until}\nReply with ONLY this JSON: {"done": true|false, "detail": "why, one or two sentences"}` });
      const j = extractJSON(r.text) || {};
      return { done: j.done === true, detail: String(j.detail || r.error || '') };
    };
    const ctrl = new AbortController();
    engine.loopCtrl = ctrl;
    try {
      const r = await runLoop({ ...a, max: a.max || 5, cwd: engine.cwd, runTask: (p) => engine.runTask(p, runOptions(engine, p).opts), check: a.until && !a.shell ? judge : undefined, log, signal: ctrl.signal });
      log(`${r.ok ? k.green('⏺') : k.yellow('⏺')} ${k.bold('Loop')} ${k.gray(r.summary)}`);
    } finally { engine.loopCtrl = null; }
  },
  schedule: ({ engine, rest }) => {
    const [sub2, name, ...more] = rest;
    if (sub2 === 'add') {
      const tail2 = more.join(' ');
      const [when, task] = tail2.split(/\s+--\s+/);
      if (!name || !when || !task) { log(k.red('Usage: /schedule add <name> <daily 03:00 | hourly | every 30m | weekly mon 09:00> -- <task>')); return; }
      try {
        const s = addSchedule({ name, when: when.trim(), task: task.trim(), cwd: engine.cwd });
        log(`${k.green('✔')} Scheduled ${k.bold(s.name)} · ${s.when} · runs in auto mode · log ${k.gray(s.log)}`);
      } catch (e) { log(k.red(`✖ ${e.message}`)); }
      return;
    }
    if (sub2 === 'remove' && name) { try { removeSchedule(name); log(k.gray(`Removed ${name}`)); } catch (e) { log(k.red(`✖ ${e.message}`)); } return; }
    if (sub2 === 'run' && name) { try { const r = runNow(name); log(k.gray(`Started ${name} · log ${r.log}`)); } catch (e) { log(k.red(`✖ ${e.message}`)); } return; }
    const list = listSchedules();
    if (!list.length) log(k.gray('No scheduled tasks. /schedule add <name> <when> -- <task>'));
    for (const s of list) log(`  ${k.cyan(s.name.padEnd(18))} ${s.when.padEnd(16)} ${s.registered ? k.green('on') : k.red('missing')}  ${k.gray(short(s.task, 60))}${s.next ? k.gray(` · next ${s.next}`) : ''}`);
  },
  remote: ({ engine }, arg) => remoteCommand(engine, arg),
  ui: async ({ engine }) => {
    // One dashboard per orc session; it closes when orc exits.
    if (!engine.ui) {
      const { startUI } = await import('../webui.js');
      engine.ui = await startUI({ cwd: engine.cwd, open: true });
      process.once('exit', () => { try { engine.ui?.close(); } catch { /* exiting */ } });
    }
    log(`Dashboard: ${k.cyan(engine.ui.url)} ${k.gray('(local only, this link has its own key)')}`);
  },
};
