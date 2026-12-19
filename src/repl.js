// Interactive shell, modelled on Claude Code: type a task, a /command, "!" for a shell
// command, "#" to add a note to memory, "@" for an agent or a file.
// The slash commands themselves live in ./commands/*.js; this file keeps the screen, the
// keys, the queue and the dispatcher.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { AGENT_NAMES, available } from './agents.js';
import {
  k, tag, log, ask, setSuggester, closeInput, startScreen, stopScreen, tty, padV, visible, short, show, fmtDur, suspended,
} from './ui.js';
import { loadHistory, appendHistory, trimHistory } from './history.js';
import { board, statusLines, panelLines } from './board.js';
import { sh, tail } from './proc.js';
import { refreshGeminiModels } from './models.js';
import { remember } from './memory.js';
import { extractImages, clipboardImage } from './images.js';
import { limitHint } from './limits.js';
import { autoUpdate, updateNotice } from './selfupdate.js';
import { applyTheme } from './theme.js';
import { StatusLine } from './statusline.js';
import { loadKeybindings, actionFor } from './keys.js';
import { loadCommands, expandCommand } from './extend.js';
import { PERM_MODES, ledgerLine } from './engine.js';
import { Session } from './sessions.js';
import { activeSummary } from './pickers.js';
import { VERSION, live, setPref, splitAgent, runOptions, planFirst } from './commands/shared.js';
import { commands as helpCommands, KEYS, suggest } from './commands/help.js';
import { commands as sessionCommands, attach, replay, resume } from './commands/session.js';
import { commands as workCommands, workflowActions, openTasks } from './commands/work.js';
import { commands as configCommands } from './commands/config.js';
import { commands as usageCommands } from './commands/usage.js';
import { commands as vaultCommands, weeklyVault } from './commands/vault.js';
import { commands as agentCommands } from './commands/agents.js';
import { commands as gitCommands } from './commands/git.js';
import { commands as automationCommands, getRemote, startRemote, stopRemote } from './commands/automation.js';

// bin/orc.js, the tests and the other modules import these from here.
export { VERSION, suggest, runOptions, planFirst, workflowActions };

// Shift+Tab, as in Claude Code.
const MODE_LINE = {
  acceptEdits: () => `${k.mag('⏵⏵ accept edits on')} ${k.gray('(shift+tab to cycle)')}`,
  plan: () => `${k.cyan('⏸ plan mode on')} ${k.gray('(shift+tab to cycle)')}`,
  auto: () => `${k.yellow('⏵⏵ auto mode on')} ${k.gray('(shift+tab to cycle)')}`,
};
export function cycleMode(engine) {
  engine.permMode = PERM_MODES[(PERM_MODES.indexOf(engine.permMode) + 1) % PERM_MODES.length];
  return engine.permMode;
}

// Ctrl+G: the prompt in $VISUAL / $EDITOR, like Claude Code. Resolves to the edited text, or
// null when no editor could be started.
export async function editInEditor(text) {
  const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');
  const file = path.join(os.tmpdir(), `orc-prompt-${process.pid}-${Date.now()}.md`);
  fs.writeFileSync(file, text);
  try {
    const ok = await suspended(() => new Promise((resolve) => {
      const child = spawn(`${editor} "${file}"`, { stdio: 'inherit', shell: true });
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0));
    }));
    return ok ? fs.readFileSync(file, 'utf8') : null;
  } finally { try { fs.unlinkSync(file); } catch { /* gone */ } }
}

// The box and its border take the color of the mode, and of shell mode ("!").
const BOX_TINT = { plan: (s) => k.cyan(s), auto: (s) => k.yellow(s), acceptEdits: (s) => k.mag(s) };
export const boxTint = (engine, line) => (line.startsWith('!') ? (s) => k.mag(s) : BOX_TINT[engine.permMode] || null);
export const mouseWanted = (cfg) => !!cfg.mouse && !process.env.ORC_DISABLE_MOUSE;

export function banner(engine) {
  const team = available(engine.cfg);
  const agents = AGENT_NAMES.map((n) => (team.includes(n) ? `${tag(n)} ${k.green('✔')}` : k.gray(`${n} ✖`))).join('  ');
  const rows = [
    `${k.mag('✻')} ${k.bold('Welcome to orc')} ${k.gray(`v${VERSION}`)}  ${k.gray('· Gemini · Codex · Claude, one team')}`,
    '',
    k.gray('  /help for help · /models to pick a model · /resume past chats'),
    '',
    `  ${agents}`,
    k.gray(`  cwd: ${engine.cwd}`),
  ];
  const w = Math.min((process.stdout.columns || 100) - 2, Math.max(...rows.map((r) => visible(r).length)) + 4);
  log(k.mag(`╭${'─'.repeat(w - 2)}╮`));
  for (const r of rows) log(`${k.mag('│')} ${padV(r, w - 4)} ${k.mag('│')}`);
  log(k.mag(`╰${'─'.repeat(w - 2)}╯`));
  log(`  ${activeSummary(engine)}`);
}

// Every built-in command and alias, by name; any other name may be a custom command.
const TABLE = {
  ...helpCommands, ...sessionCommands, ...workCommands, ...configCommands, ...usageCommands,
  ...vaultCommands, ...agentCommands, ...gitCommands, ...automationCommands,
};

async function command(engine, line) {
  const [cmd, ...rest] = line.slice(1).split(/\s+/);
  const arg = rest.join(' ').trim();
  const cfg = engine.cfg;
  // hasOwn: "/constructor" and the like are not commands.
  if (Object.hasOwn(TABLE, cmd)) {
    return TABLE[cmd]({ engine, cfg, cmd, rest, banner, setPref: (key, value) => setPref(engine, key, value) }, arg);
  }
  // .orc/commands/<name>.md: a saved prompt, like Claude Code's custom slash commands.
  const custom = loadCommands(engine.cwd).find((c) => c.name === cmd);
  if (!custom) { log(k.red(`Unknown command /${cmd}. /help lists them.`)); return; }
  const e = expandCommand(custom, arg, { cwd: engine.cwd });
  const quick = e.mode ? e.mode === 'direct' : !!e.agent || cfg.run === 'direct';
  const opts = { agent: e.agent || null, quick, model: e.model || undefined, effort: e.effort || undefined };
  if (engine.bg) await engine.aside(e.prompt, e.agent);
  else if (engine.permMode === 'plan') await planFirst(engine, e.prompt, opts);
  else await engine.runTask(e.prompt, opts);
}

// Read-only commands run at once, even while agents work; the rest wait in the queue.
// Commands that would fight a workflow running in the background.
const BG_BLOCKED = new Set(['run', 'plan', 'rewind', 'undo', 'redo', 'clear', 'review', 'security-review', 'verify', 'resume', 'q', 'quick', 'compact']);
// Images pasted with Alt+V (or Ctrl+V) for the next message: [Image #1] → pasted[0].
const pasted = [];
const INSTANT = new Set(['btw', 'ask', 'help', 'h', '?', 'tasks', 'workflows', 'status', 'todos', 'cost', 'usage', 'tokens', 'context',
  'agents', 'doctor', 'diff', 'review', 'security-review', 'memory', 'permissions', 'mcp', 'export', 'rename', 'exit', 'quit']);
const isInstant = (line) => (line.startsWith('/') && INSTANT.has(line.slice(1).split(/\s+/)[0])) || /^#\s/.test(line);
// Lines that count as messages of the conversation.
const isTurn = (line) => !/^[/#]/.test(line) || /^\/(q|quick|plan|btw|ask|review|security-review|init)\b/.test(line);

export async function handle(engine, line) {
  try {
    if (/^#\s/.test(line)) {
      const file = remember(engine.cwd, line.replace(/^#\s+/, ''));
      log(`${k.green('✔')} ${k.gray(`Saved to ${path.relative(engine.cwd, file) || file}: every agent call will see it`)}`);
    } else if (line.startsWith('!')) {
      const cmd = line.slice(1).trim();
      const t0 = Date.now();
      const r = await sh(cmd, { cwd: engine.cwd, timeoutMs: 600000 });
      const outText = tail(r.out, 60, 8000).trim();
      log(`${outText ? k.gray(outText.split('\n').map((l, i) => `${i ? '   ' : '  ⎿ '}${l}`).join('\n')) : k.gray('  ⎿ (no output)')}`);
      log(k.gray(`     exit ${r.code} · ${fmtDur(Date.now() - t0)}`));
      engine.convo.push({ user: `! ${cmd}`, agent: 'shell', reply: short(`exit ${r.code}: ${outText}`, 600) });
      engine.convo = engine.convo.slice(-6);
    } else if (line.startsWith('/')) {
      if (engine.bg && BG_BLOCKED.has(line.slice(1).split(/\s+/)[0])) log(k.yellow('A workflow is running in the background · wait for it, or stop it in /workflows (x)'));
      else await command(engine, line);
    }
    else {
      // Screenshots: [Image #N] from Alt+V, @design.png or a pasted path go to the agents as files.
      const { text, images } = extractImages(line, engine.cwd, pasted.splice(0));
      if (images.length) log(k.gray(`  ⎿  ${images.length} image${images.length > 1 ? 's' : ''} attached`));
      if (engine.bg) {
        // A workflow runs in the background: this message goes to the chosen model beside it.
        const { agent, rest } = splitAgent(text);
        await engine.aside(rest, agent, images);
      } else {
        const { task, opts } = runOptions(engine, text);
        opts.images = images;
        if (engine.permMode === 'plan') await planFirst(engine, task, opts);
        else await engine.runTask(task, opts);
      }
    }
  } catch (e) {
    log(k.red(`✖ ${e.stack || e.message}`));
  }
  if (live.session && isTurn(line)) live.session.turn(line, engine.convo);
}

// The user's message in the transcript, like Claude: "> text".
const echo = (line) => log(`\n${line.startsWith('!') ? k.mag('!') : k.gray('>')} ${(line.startsWith('!') ? line.slice(1).trim() : line).replace(/\n/g, '\n  ')}`);

export function footerLeft(engine) {
  const mode = MODE_LINE[engine.permMode]?.();
  if (!engine.busy) {
    let hint = '';
    try { hint = limitHint(available(engine.cfg)); } catch { /* no data yet */ }
    if (hint) return [mode || k.gray('? for shortcuts'), k.yellow(hint)].join(k.gray(' · '));
  }
  if (engine.bg && !engine.sideCtrl) return [mode, k.cyan('⏵ workflow in the background'), k.gray('ctrl+o to watch')].filter(Boolean).join(k.gray(' · '));
  if (engine.busy) return [mode, k.gray(board.kind === 'orch' && !engine.bg ? 'esc to interrupt · ctrl+b background · ctrl+o workflows' : 'esc to interrupt')].filter(Boolean).join(k.gray(' · '));
  return mode || k.gray('? for shortcuts');
}

// opts: { session, initial, pick }
export async function repl(engine, opts = {}) {
  refreshGeminiModels().catch(() => {}); // keeps /models current; cached for a day
  setSuggester((line) => suggest(line, engine));
  const session = opts.session || Session.create(engine.cwd);
  if (!tty || !process.stdin.isTTY) return plainRepl(engine, session, opts);

  if (engine.cfg.theme) applyTheme(k, engine.cfg.theme);
  const scr = startScreen({ mouse: mouseWanted(engine.cfg) });
  scr.setHistory(loadHistory(engine.cwd));
  trimHistory(engine.cwd);
  const statusLine = engine.cfg.statusLine?.command ? new StatusLine(engine.cfg.statusLine, engine.cwd) : null;
  const queue = [];
  let running = false;
  let done;
  const finished = new Promise((r) => { done = r; });
  const exit = () => { live.session?.save(); stopRemote(); stopScreen(); done(); process.exit(0); };

  // Ctrl+B: the running workflow goes to the background and the prompt is free again.
  let detach = null;
  const pump = async () => {
    if (running) return;
    running = true;
    while (queue.length) {
      const line = queue.shift();
      scr.setQueued(queue);
      if (!/^\/(exit|quit)\b/.test(line)) echo(line);
      const work = handle(engine, line);
      const moved = new Promise((r) => { detach = r; });
      const how = await Promise.race([work.then(() => 'done'), moved]);
      detach = null;
      if (how === 'background') {
        const t0 = Date.now();
        engine.bg = { task: engine.state?.task || line, t0 };
        log(`${k.cyan('⏺')} ${k.bold('Workflow moved to the background')} ${k.gray('· keep chatting · ctrl+o to watch · /workflows x stops it')}`);
        work.finally(() => {
          engine.bg = null;
          log(`${k.green('⏺')} ${k.bold('Background workflow finished')} ${k.gray(`· ${fmtDur(Date.now() - t0)} · ctrl+o shows every agent`)}`);
          scr.render();
        });
      }
    }
    running = false;
    scr.render();
  };
  const submit = (line) => {
    if (running && isInstant(line)) { echo(line); handle(engine, line); return; }
    queue.push(line);
    if (running) scr.setQueued(queue);
    pump();
  };
  live.submit = submit;
  scr.hooks = {
    submit,
    panel: (cols, frame, focused) => panelLines(board, cols, frame, focused),
    panelOpen: () => openTasks(engine),
    busy: () => engine.busy,
    interrupt() {
      if (!engine.busy || (engine.bg && !engine.sideCtrl)) return;
      engine.interrupt();
      log(k.red('  ⎿  Interrupted · tell the agent what to do instead'));
    },
    unqueue() {
      const last = queue.pop();
      scr.setQueued(queue);
      return last;
    },
    exit,
    status: (cols, frame) => statusLines(board, cols, frame),
    placeholder: () => (running ? '' : engine.state?.paused ? 'Workflow paused · type what to change, or Enter to continue it' : 'Try "fix the failing test" · / commands · @ agent or file · ! shell · # memory'),
    // Enter on an empty line continues a paused workflow.
    emptySubmit: () => { if (!running && engine.state?.paused) submit('/run'); },
    footer: (w) => {
      const left = footerLeft(engine);
      // A custom status line (cfg.statusLine.command) replaces the right side, like Claude's.
      if (statusLine) {
        statusLine.update({ cwd: engine.cwd, model: visible(activeSummary(engine)), permissionMode: engine.permMode,
          workflow: board.items.length ? { name: board.name, kind: board.kind, agents: board.items.filter((i) => i.agent && !i.side).length } : null,
          session: live.session ? { id: live.session.data.id, title: live.session.data.title } : null, cost: ledgerLine(engine.session) });
      }
      const right = (scr.vimMode === 'normal' ? k.bold('-- NORMAL -- ') : '') + (statusLine?.text() || activeSummary(engine));
      const pad = w - visible(left).length - visible(right).length - 2;
      return pad > 1 ? `  ${left}${' '.repeat(pad)}${right}` : `  ${left}`;
    },
    vim: () => !!engine.cfg.vim,
    tint: (line) => boxTint(engine, line),
    editor: (text) => editInEditor(text),
    history: (text) => appendHistory(engine.cwd, text),
    // Esc Esc on an empty box: the rewind menu, like Claude Code.
    rewind: () => { if (!engine.busy) submit('/rewind'); },
    key(s, key) {
      // ~/.orc/keybindings.json can move these; the defaults are Claude Code's.
      const action = actionFor(bindings, key);
      if (action === 'workflows') { openTasks(engine); return true; }
      if (action === 'cycleMode') { cycleMode(engine); scr.render(); return true; }
      if (action === 'models') { submit('/models'); return true; }
      if (action === 'todos') { submit('/todos'); return true; }
      if (action === 'pasteImage' || (key.ctrl && key.name === 'v')) {
        const file = clipboardImage(path.join(engine.cwd, '.orc', 'paste'));
        if (!file) { if (action === 'pasteImage') show(k.gray('No image on the clipboard')); return action === 'pasteImage'; }
        pasted.push(file);
        scr.insertText(`[Image #${pasted.length}] `);
        scr.render();
        return true;
      }
      if (action === 'background') {
        if (detach && engine.ctrl && !engine.bg) detach('background');
        else show(k.gray(engine.bg ? 'A workflow already runs in the background · ctrl+o to watch' : 'Ctrl+B moves a running workflow to the background'));
        return true;
      }
      if (s === '?' && !scr.input) { show(KEYS); return true; }
      return false;
    },
  };

  const bindings = loadKeybindings();
  banner(engine); // not part of the saved conversation
  // Like Claude Code: new releases install in the background; the next start uses them.
  autoUpdate({ cfg: engine.cfg }).then((u) => {
    const line = updateNotice(u);
    if (line) log(u.status === 'updated' ? k.green(line) : k.gray(line));
  }).catch(() => {});
  try { if (getRemote().paired()) startRemote(engine); } catch { /* no phone */ }
  weeklyVault(engine);
  attach(engine, session);
  if (session.data.turns) replay(session);
  if (opts.pick) await resume(engine);
  if (opts.initial) submit(opts.initial);
  await finished;
}

// Pipes and dumb terminals: one line at a time.
async function plainRepl(engine, session, opts) {
  banner(engine);
  attach(engine, session);
  if (session.data.turns) replay(session);
  if (opts.initial) { echo(opts.initial); await handle(engine, opts.initial); }
  for (;;) {
    const line = await ask('\n› ');
    if (line === null) break;
    if (line) await handle(engine, line);
  }
  live.session?.save();
  closeInput();
}
