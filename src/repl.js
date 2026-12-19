// Interactive shell, modelled on Claude Code: type a task, a /command, "!" for a shell
// command, "#" to add a note to memory, "@" for an agent or a file.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ADAPTERS, AGENT_NAMES, EFFORTS, available, binFor, extractJSON } from './agents.js';
import { MODES, detectVerify, savePrefs, saveProject, paths } from './config.js';
import {
  k, tag, log, ask, setSuggester, closeInput, startScreen, stopScreen, getScreen, tty, padV, visible, short,
  onLog, show, suspended, fmtDur, note,
} from './ui.js';
import { board, statusLines, workflowsView, panelLines } from './board.js';
import { runStream, childEnv, sh, tail } from './proc.js';
import { refreshGeminiModels } from './models.js';
import { listFiles } from './repo.js';
import { memoryFiles, remember } from './memory.js';
import { Vault } from './vault.js';
import { extractImages, clipboardImage } from './images.js';
import { statsLines, limitHint } from './limits.js';
import { settingsDialog } from './dialog.js';
import { Remote, formatBoard } from './remote.js';
import { parseLoopArgs, runLoop } from './loop.js';
import { addSchedule, listSchedules, removeSchedule, runNow } from './schedule.js';
import { selfUpdate, doctorFix, orcVersion, autoUpdate, updateNotice } from './selfupdate.js';
import { usageReport, usageLines } from './limits.js';
import { interactive } from './ui.js';
import { loadMcp } from './mcp.js';
import { loadPermissions, rulesSummary } from './permissions.js';
import { loadSkills } from './skills.js';
import { themeNames, applyTheme } from './theme.js';
import { StatusLine } from './statusline.js';
import { loadKeybindings, actionFor } from './keys.js';
import * as git from './git.js';
import { loadCommands, expandCommand, commandEntries, roleEntries, hooksSummary } from './extend.js';
import { initPrompt } from './prompts.js';
import { PERM_MODES, ledgerLine } from './engine.js';
import { choiceDialog } from './launch.js';
import { Session, ago } from './sessions.js';
import {
  modelsPicker, orchestratorPanel, soloEffortPanel, selectModel, modelNames, activeSummary, sessionPicker, settingsPanel,
} from './pickers.js';

export const VERSION = orcVersion(); // works in the standalone exe too

const MODE_DESC = {
  eco: 'fewest calls, low effort',
  normal: 'checks and fix rounds after each step',
  ultra: 'ultracode: max effort, cross-model plan review, review of every step',
};
const EFFORT_DESC = {
  auto: 'planner chooses per step', low: 'mechanical work', medium: 'normal work', high: 'tricky work',
  xhigh: 'hard algorithms or design', max: 'everything at full effort',
};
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

// Commands shown in the "/" menu. `values` lists argument choices; `optional` means the
// command also runs without an argument; `more` keeps the menu open for a second argument.
const COMMANDS = [
  { name: 'help', desc: 'all commands and keys' },
  { name: 'models', desc: 'pick a model, or the Orchestrator (planner + executor)' },
  { name: 'model', args: '[name]', optional: true, desc: 'switch model by name', values: (e) => modelNames(e) },
  { name: 'effort', args: '[level]', optional: true, desc: 'effort and ultracode for the current model or orchestrator', values: (e) => effortValues(e) },
  { name: 'ultracode', args: '[on|off]', optional: true, desc: 'max effort + review and fix workflows', values: (e) => [['on', MODE_DESC.ultra, e.cfg.mode === 'ultra'], ['off', '', e.cfg.mode !== 'ultra']] },
  { name: 'btw', args: '<question>', desc: 'side question beside the running work; not added to the conversation' },
  { name: 'resume', args: '[id]', optional: true, desc: 'resume a saved conversation' },
  { name: 'rename', args: '<title>', desc: 'rename this conversation' },
  { name: 'export', args: '[file|clip]', optional: true, desc: 'save the conversation as markdown, or copy it', values: () => [['clip', 'copy to the clipboard']] },
  { name: 'clear', desc: 'start a new conversation (clears the screen and the memory of this one)' },
  { name: 'compact', desc: 'shorten what the model remembers of this conversation' },
  { name: 'context', desc: 'what the model remembers of this conversation' },
  { name: 'vault', args: '[open|search <q>|learn <fact>|tidy|weekly|off|on]', optional: true, desc: 'shared memory of the agents: an Obsidian vault in .orc/vault', values: () => [['open', 'open in Obsidian'], ['search', 'search every note'], ['learn', 'add a fact every agent will see'], ['tidy', 'dedupe and archive old facts'], ['weekly', 'write this week\'s summary'], ['off', 'stop writing the vault'], ['on', 'write the vault again']] },
  { name: 'memory', args: '[edit|user]', optional: true, desc: 'ORC.md notes every agent call gets (# text adds one)', values: () => [['edit', 'open ORC.md'], ['user', 'open ~/.orc/ORC.md']] },
  { name: 'init', desc: 'detect checks and write ORC.md for this project' },
  { name: 'review', args: '[focus|auto|on|off]', optional: true, desc: 'review the uncommitted changes · on/off: review every step', values: (e) => ['auto', 'on', 'off'].map((x) => [x, 'review each orchestrator step', (e.cfg.review || 'auto') === x]) },
  { name: 'security-review', desc: 'security review of the uncommitted changes' },
  { name: 'q', args: '<task>', desc: 'one direct call to the current model' },
  { name: 'plan', args: '<task>', desc: 'orchestrator: plan only; /run executes it' },
  { name: 'run', desc: 'run or resume the saved plan' },
  { name: 'workflows', desc: 'watch and steer workflows: phases → agents → detail (ctrl+o)' },
  { name: 'tasks', desc: 'same as /workflows' },
  { name: 'todos', desc: 'steps of the current plan' },
  { name: 'diff', args: '[full]', optional: true, desc: 'changes since the task started', values: () => [['full', 'whole diff']] },
  { name: 'rewind', args: '[step]', optional: true, desc: 'restore files to before the task (or a step)', values: (e) => stepValues(e) },
  { name: 'undo', args: '[step]', optional: true, desc: 'same as /rewind', values: (e) => stepValues(e) },
  { name: 'redo', desc: 'reverse the last rewind' },
  { name: 'verify', desc: 'run the project checks now' },
  { name: 'status', desc: 'version, session, model, agents, files' },
  { name: 'config', desc: 'settings panel' },
  { name: 'cost', desc: 'tokens used in this session, per agent' },
  { name: 'usage', desc: 'every agent\'s subscription limits, right here' },
  { name: 'stats', args: '[days] [here]', optional: true, desc: 'calls, tokens, time and failures per day and model' },
  { name: 'commit', args: '[hint]', optional: true, desc: 'commit the changes with a message written by an agent' },
  { name: 'pr', args: '[draft]', optional: true, desc: 'open a pull request (gh) with a title and body written by an agent' },
  { name: 'worktrees', args: '[on|off]', optional: true, desc: 'parallel steps that share files run in their own worktrees', values: (e) => ['on', 'off'].map((x) => [x, '', (e.cfg.worktrees || 'on') === x]) },
  { name: 'bestof', args: '[0|2|3|4]', optional: true, desc: 'ultracode: N agents do each step, a judge keeps the best', values: (e) => ['0', '2', '3', '4'].map((x) => [x, x === '0' ? 'off' : `${x} candidates`, String(e.cfg.bestOf || 0) === x]) },
  { name: 'mode', args: '<mode>', desc: 'eco · normal · ultra', values: (e) => Object.keys(MODES).map((m) => [m, MODE_DESC[m], e.cfg.mode === m]) },
  { name: 'planner', args: '<agent>', desc: 'orchestrator: who plans', values: (e) => agentValues(e, e.cfg.planner) },
  { name: 'reviewer', args: '<agent>', desc: 'who reviews (auto = not the executor)', values: (e) => [['auto', 'an agent other than the executor', e.cfg.reviewer === 'auto'], ...agentValues(e, e.cfg.reviewer)] },
  { name: 'only', args: '<agent>|all', desc: 'limit this session to one agent', values: (e) => [['all', 'whole team', !e.only], ...agentValues(e, e.only)] },
  { name: 'agents', desc: 'list agents, models and status' },
  { name: 'agent', args: '<name> on|off', desc: 'enable or disable an agent', values: (e) => agentValues(e), more: true },
  { name: 'loop', args: '[N] [every 10m] [until "cmd"|until <condition>:] <task>', desc: 'repeat a task until a check passes (or every N minutes)' },
  { name: 'schedule', args: '[add|list|remove|run]', optional: true, desc: 'recurring tasks (Windows Task Scheduler), run in auto mode', values: () => [['add', '<name> <when> -- <task>'], ['list', ''], ['remove', '<name>'], ['run', '<name>']] },
  { name: 'remote', args: '[setup|on|off|status]', optional: true, desc: 'control orc from your phone (Telegram)', values: () => [['setup', 'connect a bot'], ['on', 'start'], ['off', 'disconnect'], ['status', '']] },
  { name: 'ui', desc: 'open the dashboard in the browser: workflows, vault graph, stats, limits, diffs' },
  { name: 'skills', desc: 'skills in .orc/skills: instructions agents load when the task needs them' },
  { name: 'theme', args: '[dark|light|colorblind|mono]', optional: true, desc: 'color theme', values: (e) => themeNames().map((t) => [t, '', (e.cfg.theme || 'dark') === t]) },
  { name: 'vim', desc: 'toggle vim mode for the input' },
  { name: 'keybindings', desc: 'keyboard shortcuts (~/.orc/keybindings.json)' },
  { name: 'statusline', desc: 'a custom status line script, like Claude\'s' },
  { name: 'hooks', desc: 'commands run before/after steps (.orc/hooks.json)' },
  { name: 'permissions', args: '[mode]', optional: true, desc: 'permission modes (shift+tab): default · acceptEdits · plan · auto', values: (e) => PERM_MODES.map((m) => [m, '', e.permMode === m]) },
  { name: 'mcp', desc: "each agent's MCP servers" },
  { name: 'login', args: '<agent>', desc: "sign an agent in with its own login", values: (e) => agentValues(e) },
  { name: 'logout', args: '<agent>', desc: 'sign an agent out', values: (e) => agentValues(e) },
  { name: 'doctor', desc: 'check the agent CLIs, versions and logins' },
  { name: 'update', args: '[orc|agents]', optional: true, desc: 'update orc (downloads the latest release) and agy, codex, claude' },
  { name: 'exit', desc: 'quit orc' },
];

function agentValues(engine, current) {
  return AGENT_NAMES.map((n) => [n, engine.cfg.agents[n]?.strengths || '', current === n]);
}
function stepValues(engine) {
  return (engine.state?.plan.steps || []).map((s) => [s.id, s.title]);
}
function effortValues(engine) {
  const orch = engine.cfg.run !== 'direct';
  const cur = orch ? engine.cfg.effort : engine.cfg.solo.effort;
  return (orch ? ['auto', ...EFFORTS] : EFFORTS).map((x) => [x, EFFORT_DESC[x], cur === x]);
}

// Exact name first (so "/model" + Enter is /model, not /models), then prefix, then substring.
const rank = (name, q) => (name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : -1);

let fileCache = { at: 0, cwd: '', files: [] };
function files(cwd) {
  if (fileCache.cwd !== cwd || Date.now() - fileCache.at > 15000) fileCache = { at: Date.now(), cwd, files: listFiles(cwd) };
  return fileCache.files;
}

// What the "/" and "@" menus offer for the text typed so far.
// Built-in commands plus .orc/commands/*.md and ~/.orc/commands/*.md.
function allCommands(engine) {
  let custom = [];
  try { custom = engine ? commandEntries(engine.cwd).filter((c) => !COMMANDS.some((b) => b.name === c.name)) : []; } catch { /* bad file */ }
  return [...COMMANDS, ...custom];
}

export function suggest(line, engine) {
  let m = line.match(/^\/(\S*)$/);
  if (m) {
    const q = m[1].toLowerCase();
    return allCommands(engine).map((c) => ({ c, r: rank(c.name, q) })).filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r)
      .map(({ c }) => ({
        label: `/${c.name}${c.args ? ` ${c.args}` : ''}`,
        desc: c.desc,
        line: c.optional ? `/${c.name}` : `/${c.name}${c.args ? ' ' : ''}`,
        submit: !c.args || !!c.optional,
      }));
  }
  m = line.match(/^\/([\w-]+) (\S*)$/);
  if (m) {
    const c = COMMANDS.find((x) => x.name === m[1]);
    if (!c?.values) return null;
    const q = m[2].toLowerCase();
    return c.values(engine).filter(([v]) => rank(v.toLowerCase(), q) >= 0).map(([v, desc, cur]) => ({
      label: `${v}${cur ? ' ✓' : ''}`,
      desc,
      line: `/${c.name} ${v}${c.more ? ' ' : ''}`,
      submit: !c.more,
    }));
  }
  m = line.match(/^\/agent (\w+) (\S*)$/);
  if (m && ADAPTERS[m[1]]) {
    const on = engine.cfg.agents[m[1]]?.enabled !== false;
    return [['on', on], ['off', !on]].filter(([v]) => v.startsWith(m[2]))
      .map(([v, cur]) => ({ label: `${v}${cur ? ' ✓' : ''}`, desc: '', line: `/agent ${m[1]} ${v}`, submit: true }));
  }
  // "@" at the start: an agent or a file; later in the line: a file.
  m = line.match(/(^|\s)@([^\s@]*)$/);
  if (m) {
    const q = m[2].toLowerCase();
    const head = line.slice(0, line.length - m[2].length - 1);
    const out = [];
    if (!head.trim()) {
      for (const n of AGENT_NAMES) {
        if (n.startsWith(q)) out.push({ label: `@${n}`, desc: `this message to ${n} · ${engine.cfg.agents[n]?.strengths || ''}`, line: `@${n} `, submit: false });
      }
    }
    if (q || !out.length) {
      const hits = files(engine.cwd).map((f) => ({ f, r: rank(f.toLowerCase(), q) >= 0 ? rank(f.toLowerCase(), q) : rank(path.basename(f).toLowerCase(), q) }))
        .filter((x) => x.r >= 0).sort((a, b) => a.r - b.r || a.f.length - b.f.length).slice(0, 30);
      for (const { f } of hits) out.push({ label: `@${f}`, desc: 'file', line: `${head}@${f} `, submit: false });
    }
    return out.length ? out : null;
  }
  return null;
}

const HELP = () => `
${k.bold('orc')} ${k.gray(`v${VERSION}`)} · Gemini, Codex and Claude as one team

${k.bold('Type a task.')} It goes to the model chosen in /models: one model directly, like a chat,
or the Orchestrator, which plans the task and runs the steps with the whole team.
  ${k.cyan('@codex fix the login bug')}     this message to one agent
  ${k.cyan('explain @src/app.js')}          @ mentions a file
  ${k.cyan('! npm test')}                   run a shell command; its output joins the conversation
  ${k.cyan('# always use tabs')}            save a note to ORC.md; every agent call gets it

${k.bold('Model and effort')}
  /models  /model <name>  /effort [level]  /ultracode [on|off]  /config
${k.bold('Conversation')}
  /resume [id]  /rename  /export [file|clip]  /clear  /compact  /context  /btw <question>
${k.bold('Work')}
  /q <task>  /plan <task>  /run  /workflows  /todos  /diff  /rewind [step]  /redo  /verify
  /review [focus]  /security-review  /init  /memory
${k.bold('Team')}
  /agents  /agent <name> on|off  /planner  /reviewer  /review on|off  /only  /mode
${k.bold('Account and tools')}
  /login <agent>  /logout <agent>  /mcp  /permissions  /doctor  /update  /status  /cost  /usage  /exit

${KEYS}

${k.bold('From the shell')}
  orc "task"   orc -c   orc -r [id]   orc -p "task" [--output-format json]   orc --help`;

const KEYS = `${k.bold('Keys')}
  / or @          menu · ↑↓ choose · Tab complete · Enter run · Esc hide
  Esc             stop the running work (or clear the input)
  Shift+Tab       mode: default → ⏵⏵ accept edits → ⏸ plan mode → ⏵⏵ auto mode (asks nothing)
  Alt+V           paste an image from the clipboard ([Image #1]); @file.png attaches a file
  Ctrl+B          move a running workflow to the background and keep chatting
  Ctrl+O          /workflows: phases → agents → detail (x stop · r restart · p pause)
  ↓ (empty line)  focus the workflow panel under the input · Enter opens it
  Enter (working) queue the message · ↑ on an empty line edits it
  \\ + Enter      new line (also Shift+Enter)       ↑↓ history
  ?               these shortcuts                    Ctrl+L clear · Ctrl+C twice exits`;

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

function splitAgent(text) {
  const m = text.match(/^@(\w+)\s+([\s\S]+)$/);
  if (m && ADAPTERS[m[1]]) return { agent: m[1], rest: m[2].trim() };
  return { agent: null, rest: text };
}

function listAgents(engine) {
  for (const n of AGENT_NAMES) {
    const ac = engine.cfg.agents[n] || {};
    const state = ac.enabled === false ? k.gray('off          ') : binFor(n, engine.cfg) ? k.green('ready        ') : k.red('not installed');
    log(`  ${tag(n.padEnd(7))} ${state} ${k.gray(ADAPTERS[n].label)} · model ${ac.model || 'default'}`);
    log(k.gray(`          ${ac.strengths || ''}`));
  }
}

// Each agent CLI's own commands for accounts and tools.
const CLI = {
  gemini: { login: ['login'], logout: ['logout'], mcp: ['mcp', 'list'], update: ['update'], auth: null },
  codex: { login: ['login'], logout: ['logout'], mcp: ['mcp', 'list'], update: ['update'], auth: ['login', 'status'] },
  claude: { login: ['auth', 'login'], logout: ['auth', 'logout'], mcp: ['mcp', 'list'], update: ['update'], auth: ['auth', 'status'] },
};

async function capture(bin, args, ms = 30000) {
  const lines = [];
  const r = await runStream({ cmd: bin, args, env: childEnv(), timeoutMs: ms, onLine: (l) => lines.push(l) });
  return { code: r.code, out: [...lines, ...String(r.stderr || '').split('\n')].map((l) => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trimEnd()).filter(Boolean) };
}

// Run an agent CLI with the terminal handed over (logins, updates).
function interactiveRun(bin, args) {
  return suspended(() => new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: 'inherit', env: childEnv(), shell: /\.(cmd|bat)$/i.test(bin) });
    child.on('exit', (code) => resolve(code));
    child.on('error', (e) => { console.error(e.message); resolve(-1); });
  }));
}

async function doctor(engine) {
  log(`${k.bold('orc')} v${VERSION} · node ${process.version} · ${process.platform}`);
  await Promise.all(AGENT_NAMES.map(async (n) => {
    const bin = binFor(n, engine.cfg);
    if (!bin) return log(`  ${tag(n.padEnd(7))} ${k.red('not found')} ${k.gray(`(${engine.cfg.agents[n]?.bin || ADAPTERS[n].bin} is not on PATH)`)}`);
    const v = await capture(bin, ['--version'], 20000);
    const a = CLI[n].auth ? await capture(bin, CLI[n].auth, 20000) : null;
    const on = engine.cfg.agents[n]?.enabled !== false;
    log(`  ${tag(n.padEnd(7))} ${v.code === 0 ? k.green('ok') : k.red('error')}  ${v.out[0] || ''}${on ? '' : k.gray('  (disabled)')}`);
    if (a) log(k.gray(`          login: ${short(a.out.join(' '), 90) || 'unknown'}`));
    log(k.gray(`          ${bin}`));
  }));
  log(k.gray(`  git checkpoints: ${engine.shadow.init() ? 'on' : 'off (git not found)'} · API keys: not used (each CLI's own login)`));
}

function setUltra(engine, on) {
  const mode = on ? 'ultra' : engine.cfg.mode === 'ultra' ? 'normal' : engine.cfg.mode;
  engine.cfg.mode = mode;
  savePrefs({ mode });
  log(activeSummary(engine));
}

function openEditor(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, '# Notes for orc agents\n\n');
  const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');
  return suspended(() => new Promise((resolve) => {
    const child = spawn(editor, [file], { stdio: 'inherit', shell: true });
    child.on('exit', resolve);
    child.on('error', resolve);
  }));
}

// ── the conversation (a saved session) ──────────────────────────────────
const ctx = { session: null, unlisten: null, submit: null };

function attach(engine, session) {
  ctx.session = session;
  engine.convo = [...(session.data.convo || [])];
  ctx.unlisten?.();
  ctx.unlisten = onLog((t) => ctx.session?.record(t));
}

// Show a saved conversation again, as it looked.
function replay(session) {
  const lines = session.data.log.slice(-1500);
  if (!lines.length) return;
  show(k.gray(`\n── ${short(session.data.title, 60)} · ${ago(session.data.updated)} · ${session.data.turns} messages ──`));
  for (const l of lines) show(l);
  show(k.gray('── resumed ──'));
}

async function resume(engine, id) {
  ctx.session?.save();
  const target = id ? Session.load(engine.cwd, id) : null;
  const pick = target ? target.id : await sessionPicker(Session.list(engine.cwd).filter((x) => x.id !== ctx.session?.id));
  if (!pick) return;
  const s = target || Session.load(engine.cwd, pick);
  if (!s) return log(k.red(`No conversation matches "${id}".`));
  attach(engine, s);
  replay(s);
}

function exportText() {
  const plain = (ctx.session?.data.log || []).map((l) => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));
  return `# ${ctx.session?.data.title || 'orc conversation'}\n\n\`\`\`\n${plain.join('\n')}\n\`\`\`\n`;
}

async function command(engine, line) {
  const [cmd, ...rest] = line.slice(1).split(/\s+/);
  const arg = rest.join(' ').trim();
  const cfg = engine.cfg;
  const setPref = (key, value) => { cfg[key] = value; savePrefs({ [key]: value }); log(activeSummary(engine)); };

  switch (cmd) {
    case 'help': case 'h': case '?': log(HELP()); break;
    case 'exit': case 'quit': ctx.session?.save(); closeInput(); process.exit(0); break;
    case 'tasks': case 'workflows': case 'bashes': await openTasks(engine); break;
    case 'clear': case 'new': case 'reset':
      ctx.session?.save();
      attach(engine, Session.create(engine.cwd));
      engine.clearConversation();
      process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
      banner(engine);
      break;

    // ── conversation ──
    case 'resume': await resume(engine, arg); break;
    case 'rename':
      if (!arg) { log(k.red('Usage: /rename <title>')); break; }
      ctx.session.data.title = arg;
      ctx.session.save();
      log(k.gray(`Renamed to "${arg}".`));
      break;
    case 'export': {
      const text = exportText();
      if (arg === 'clip' || arg === 'clipboard') {
        const tool = process.platform === 'win32' ? 'clip' : process.platform === 'darwin' ? 'pbcopy' : 'xclip -selection clipboard';
        const p = spawn(tool, { shell: true });
        p.stdin.end(text);
        log(k.gray('Conversation copied to the clipboard.'));
        break;
      }
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
      const file = path.resolve(engine.cwd, arg || `orc-conversation-${stamp}.md`);
      fs.writeFileSync(file, text);
      log(k.gray(`Conversation saved to ${file}`));
      break;
    }
    case 'context': engine.context(); break;
    case 'compact': engine.compact(); ctx.session.data.convo = engine.convo; ctx.session.save(); break;
    case 'vault': {
      const [sub, ...rest] = (arg || '').split(/\s+/);
      if (sub === 'off' || sub === 'on') {
        cfg.vault = sub === 'on';
        engine.vault = cfg.vault ? new Vault(engine.cwd) : null;
        savePrefs({ vault: cfg.vault });
        log(k.gray(`Vault ${sub}`));
        break;
      }
      const v = engine.vault || new Vault(engine.cwd);
      v.init();
      if (sub === 'search') {
        const q = rest.join(' ').trim();
        if (!q) { log(k.red('Usage: /vault search <words>')); break; }
        const hits = v.search(q);
        if (!hits.length) { log(k.gray(`Nothing in the vault matches "${q}"`)); break; }
        for (const h of hits) log(`  ${k.cyan(`${h.file}:${h.line}`)} ${k.gray(short(h.text.trim(), 140))}`);
        break;
      }
      if (sub === 'tidy') { const r = v.tidy(); log(k.gray(`Knowledge: ${r.removed} duplicates removed, ${r.archived} older facts archived`)); break; }
      if (sub === 'weekly') { log(k.gray(`Wrote ${path.join(v.dir, v.weekly())}`)); break; }
      if (sub === 'learn') {
        const fact = rest.join(' ').trim();
        if (!fact) { log(k.red('Usage: /vault learn <fact>')); break; }
        v.learn([fact], 'you');
        log(`${k.green('✔')} Added to ${k.gray('.orc/vault/Knowledge.md')}: every agent will see it`);
        break;
      }
      if (sub === 'open') {
        // Obsidian opens a folder it already knows; otherwise use Open folder as vault.
        const uri = `obsidian://open?path=${encodeURIComponent(path.join(v.dir, 'Index.md'))}`;
        const opener = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', uri]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [uri]];
        spawn(opener[0], opener[1], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
        log(k.gray(`Opening ${v.dir} in Obsidian. If it is not there yet: Obsidian → Open folder as vault → ${v.dir}`));
        break;
      }
      const count = (d) => v.list(d).length;
      const facts = v.read('Knowledge.md').split('\n').filter((l) => l.startsWith('- '));
      log(`${k.bold('Vault')} ${k.gray(v.dir)}${engine.vault ? '' : k.yellow(' (off)')}`);
      log(k.gray(`  ${count('Tasks')} workflows · ${count('Daily')} days · ${count('Agents')} models · ${facts.length} facts`));
      for (const f of facts.slice(0, 8)) log(k.gray(`  ${f.replace(/\s*\(\[\[[^\]]*\]\]\)$/, '')}`));
      log(k.gray('Every agent call gets the newest facts, recent work and the history of its files.'));
      log(k.gray('/vault open · /vault search <q> · /vault learn <fact> · /vault tidy · /vault weekly · /vault off'));
      break;
    }

    case 'memory': {
      const files = memoryFiles(engine.cwd);
      if (arg === 'edit' || arg === 'project') { await openEditor(files[0].file); log(k.gray(`Edited ${files[0].file}`)); break; }
      if (arg === 'user') { await openEditor(files[1].file); log(k.gray(`Edited ${files[1].file}`)); break; }
      for (const m of files) {
        const t = fs.existsSync(m.file) ? fs.readFileSync(m.file, 'utf8').trim() : '';
        log(`${k.bold(m.scope === 'project' ? 'Project memory' : 'User memory')} ${k.gray(m.file)}`);
        log(t ? k.gray(t.split('\n').slice(0, 15).map((l) => `  ${l}`).join('\n')) : k.gray('  (empty)'));
      }
      log(k.gray('/memory edit · /memory user · or start a message with # to add a note'));
      break;
    }

    // ── model and effort ──
    case 'models': await modelsPicker(engine); break;
    case 'model': {
      const [a, b] = rest;
      if (!a) await modelsPicker(engine);
      else if (ADAPTERS[a] && /^\d+$/.test(b || '')) log(k.red(`"${b}" is not a model id. /models picks from a list.`));
      else if (ADAPTERS[a] && b) {
        cfg.agents[a].model = b;
        savePrefs({ agents: { [a]: { model: b } } });
        log(`${tag(a)} model ${b}`);
      } else selectModel(engine, arg);
      break;
    }
    case 'effort':
      if (!arg) {
        if (cfg.run !== 'direct') await orchestratorPanel(engine);
        else await soloEffortPanel(engine);
        break;
      }
      if (cfg.run === 'direct' && EFFORTS.includes(arg)) { cfg.solo.effort = arg; savePrefs({ solo: cfg.solo }); log(activeSummary(engine)); break; }
      if (cfg.run !== 'direct' && (arg === 'auto' || EFFORTS.includes(arg))) { setPref('effort', arg); break; }
      log(k.red(`Effort: ${cfg.run !== 'direct' ? 'auto, ' : ''}${EFFORTS.join(', ')}`));
      break;
    case 'ultracode': case 'ultra': setUltra(engine, arg ? arg === 'on' : cfg.mode !== 'ultra'); break;
    case 'mode':
      if (!arg) { log(Object.keys(MODES).map((m) => (m === cfg.mode ? k.bold(`› ${m}`) : `  ${m}`)).join('\n')); break; }
      if (!MODES[arg]) { log(k.red(`Modes: ${Object.keys(MODES).join(', ')}`)); break; }
      setPref('mode', arg);
      break;
    case 'eco': case 'normal': setPref('mode', cmd); break;
    case 'config': case 'settings': await settingsDialog(engine, { tab: 'Config', version: VERSION, session: ctx.session }); break;
    case 'planner':
      if (!ADAPTERS[arg]) { log(k.red(`Planner: ${AGENT_NAMES.join(', ')}`)); break; }
      cfg.plannerModel = '';
      savePrefs({ plannerModel: '' });
      setPref('planner', arg);
      break;
    case 'reviewer':
      if (arg !== 'auto' && !ADAPTERS[arg]) { log(k.red(`Reviewer: auto, ${AGENT_NAMES.join(', ')}`)); break; }
      setPref('reviewer', arg);
      break;
    case 'review': {
      if (['auto', 'on', 'off'].includes(arg)) { setPref('review', arg); break; }
      const { agent, rest: focus } = splitAgent(arg);
      await engine.codeReview({ focus, agent });
      break;
    }
    case 'security-review': await engine.codeReview({ security: true, focus: arg }); break;
    case 'only':
      if (!arg || arg === 'all') engine.only = null;
      else if (ADAPTERS[arg]) engine.only = arg;
      else { log(k.red(`Only: all, ${AGENT_NAMES.join(', ')}`)); break; }
      log(activeSummary(engine));
      break;
    case 'agents': {
      listAgents(engine);
      const roles = roleEntries(engine.cwd);
      log(roles.length ? k.bold('\nRoles') + k.gray(' (.orc/agents/*.md · the planner gives steps to them)') : k.gray('\nNo roles yet: add .orc/agents/<name>.md (name, description, agent, model, effort; the body has its rules)'));
      for (const r of roles) log(`  ${k.cyan(r.name.padEnd(14))} ${k.gray([r.agent, r.model, r.effort].filter(Boolean).join(' · ') || 'any agent')}  ${r.desc || ''}`);
      break;
    }
    case 'hooks': log(hooksSummary(engine.cwd)); break;
    case 'worktrees':
      if (['on', 'off'].includes(arg)) { cfg.worktrees = arg; savePrefs({ worktrees: arg }); }
      log(k.gray(`Worktrees ${cfg.worktrees || 'on'}: ${(cfg.worktrees || 'on') === 'on' ? 'steps that share files still run in parallel, each in its own copy, merged back one by one' : 'only steps with separate files run in parallel'}`));
      break;
    case 'bestof': {
      const n = parseInt(arg, 10);
      if ([0, 2, 3, 4].includes(n)) { cfg.bestOf = n; savePrefs({ bestOf: n }); }
      log(k.gray(`Best of ${cfg.bestOf || 0 ? cfg.bestOf : 'off'}${cfg.mode !== 'ultra' && cfg.bestOf ? ' · only in ultracode (/ultracode on)' : ''}: ${cfg.bestOf ? 'each step is done by several agents in separate worktrees; a judge keeps the best' : 'one agent per step'}`));
      break;
    }
    case 'commit': await commitFlow(engine, arg); break;
    case 'pr': await prFlow(engine, arg); break;
    case 'agent': {
      const [name, onoff] = rest;
      if (!ADAPTERS[name] || !['on', 'off'].includes(onoff)) { log(k.red('Usage: /agent <name> on|off')); break; }
      cfg.agents[name].enabled = onoff === 'on';
      savePrefs({ agents: { [name]: { enabled: onoff === 'on' } } });
      listAgents(engine);
      break;
    }

    // ── accounts and tools ──
    case 'doctor': {
      await doctor(engine);
      if (arg !== 'fix') { log(k.gray('/doctor fix lists what can be fixed and how')); break; }
      const logged = {};
      for (const n of available(cfg)) if (CLI[n].auth) logged[n] = (await capture(binFor(n, cfg), CLI[n].auth, 20000)).code === 0;
      const probs = doctorFix(cfg, { loggedIn: (n) => logged[n] });
      if (!probs.length) { log(k.green('✔ Nothing to fix')); break; }
      for (const p of probs) log(`${k.yellow('!')} ${p.problem}\n  ${k.gray('→')} ${p.fix}${p.run ? k.gray(`  (${p.run})`) : ''}`);
      break;
    }
    case 'loop': {
      if (!arg) { log(k.red('Usage: /loop [N] [every 10m] [until "npm test" | until <condition>:] <task>')); break; }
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
      break;
    }
    case 'schedule': {
      const [sub2, name, ...more] = rest;
      if (sub2 === 'add') {
        const tail2 = more.join(' ');
        const [when, task] = tail2.split(/\s+--\s+/);
        if (!name || !when || !task) { log(k.red('Usage: /schedule add <name> <daily 03:00 | hourly | every 30m | weekly mon 09:00> -- <task>')); break; }
        try {
          const s = addSchedule({ name, when: when.trim(), task: task.trim(), cwd: engine.cwd });
          log(`${k.green('✔')} Scheduled ${k.bold(s.name)} · ${s.when} · runs in auto mode · log ${k.gray(s.log)}`);
        } catch (e) { log(k.red(`✖ ${e.message}`)); }
        break;
      }
      if (sub2 === 'remove' && name) { try { removeSchedule(name); log(k.gray(`Removed ${name}`)); } catch (e) { log(k.red(`✖ ${e.message}`)); } break; }
      if (sub2 === 'run' && name) { try { const r = runNow(name); log(k.gray(`Started ${name} · log ${r.log}`)); } catch (e) { log(k.red(`✖ ${e.message}`)); } break; }
      const list = listSchedules();
      if (!list.length) log(k.gray('No scheduled tasks. /schedule add <name> <when> -- <task>'));
      for (const s of list) log(`  ${k.cyan(s.name.padEnd(18))} ${s.when.padEnd(16)} ${s.registered ? k.green('on') : k.red('missing')}  ${k.gray(short(s.task, 60))}${s.next ? k.gray(` · next ${s.next}`) : ''}`);
      break;
    }
    case 'remote': await remoteCommand(engine, arg); break;
    case 'login': case 'logout': {
      const bin = ADAPTERS[arg] && binFor(arg, cfg);
      if (!bin) { log(k.red(`Usage: /${cmd} gemini|codex|claude`)); break; }
      log(k.gray(`Running: ${arg} ${CLI[arg][cmd].join(' ')}`));
      const code = await interactiveRun(bin, CLI[arg][cmd]);
      log(code === 0 ? k.green(`✔ ${arg} ${cmd} done`) : k.yellow(`${arg} ${cmd} exited with ${code}`));
      break;
    }
    case 'mcp': {
      // orc's own .orc/mcp.json goes to every claude and codex call; agy has only its own list.
      const shared = loadMcp(engine.cwd);
      const names = Object.keys(shared);
      log(`${k.bold('Shared MCP servers')} ${k.gray('(.orc/mcp.json, ~/.orc/mcp.json · Claude .mcp.json format)')}`);
      if (!names.length) log(k.gray('  none yet'));
      for (const n of names) log(`  ${k.cyan(n.padEnd(16))} ${k.gray(shared[n].url || [shared[n].command, ...(shared[n].args || [])].join(' '))}  ${k.green('claude ✔')} ${k.green('codex ✔')} ${k.gray('agy: own list (agy mcp add)')}`);
      log('');
      for (const n of available(cfg)) {
        const r = await capture(binFor(n, cfg), CLI[n].mcp);
        log(`${tag(n)} ${k.gray(`(${n === 'gemini' ? 'agy' : n} mcp list)`)}`);
        log(r.out.length ? r.out.slice(0, 30).map((l) => `  ${l}`).join('\n') : k.gray('  no MCP servers'));
      }
      break;
    }
    case 'ui': {
      // One dashboard per orc session; it closes when orc exits.
      if (!engine.ui) {
        const { startUI } = await import('./webui.js');
        engine.ui = await startUI({ cwd: engine.cwd, open: true });
        process.once('exit', () => { try { engine.ui?.close(); } catch { /* exiting */ } });
      }
      log(`Dashboard: ${k.cyan(engine.ui.url)} ${k.gray('(local only, this link has its own key)')}`);
      break;
    }
    case 'skills': {
      const sk = loadSkills(engine.cwd);
      if (!sk.length) log(k.gray('No skills yet: .orc/skills/<name>/SKILL.md (frontmatter name, description, keywords) · ~/.orc/skills for every project'));
      for (const x of sk) log(`  ${k.cyan(x.name.padEnd(18))} ${short(x.description || '', 80)} ${k.gray(x.file)}`);
      if (sk.length) log(k.gray('Agents see this list and read a skill when the task needs it; a skill named in the task is included whole.'));
      break;
    }
    case 'theme': {
      if (!arg) { log(`Themes: ${themeNames().map((t) => (t === (cfg.theme || 'dark') ? k.cyan(`[${t}]`) : t)).join('  ')}`); break; }
      if (!applyTheme(k, arg)) { log(k.red(`Unknown theme. ${themeNames().join(', ')}`)); break; }
      cfg.theme = arg; savePrefs({ theme: arg });
      log(`${k.green('✔')} Theme ${arg}`);
      break;
    }
    case 'vim':
      cfg.vim = !cfg.vim; savePrefs({ vim: cfg.vim });
      log(k.gray(cfg.vim ? 'Vim mode on: Esc for normal mode (h l w b e 0 $ x dd dw cw D C u p yy), i/a to insert, Enter sends' : 'Vim mode off'));
      break;
    case 'keybindings': {
      const b = loadKeybindings();
      for (const [key2, act] of Object.entries(b)) log(`  ${k.cyan(key2.padEnd(12))} ${act}`);
      log(k.gray(`Edit ${path.join(path.dirname(paths.globalFile()), 'keybindings.json')}, e.g. {"ctrl+o": "workflows", "ctrl+b": "background"}; restart orc to apply`));
      break;
    }
    case 'statusline':
      log(cfg.statusLine?.command ? `Status line: ${k.cyan(cfg.statusLine.command)}` : k.gray('No status line. orc config set statusLine \'{"command":"node .orc/statusline.js"}\' — it gets JSON on stdin (cwd, model, permissionMode, workflow, session, cost) and prints one line.'));
      break;
    case 'update': case 'upgrade':
      if (arg !== 'agents') { const u = await selfUpdate({ log }); log(k.gray(u.message || u.reason)); }
      if (arg === 'orc') break;
      for (const n of available(cfg)) {
        log(k.gray(`Updating ${n}…`));
        await interactiveRun(binFor(n, cfg), CLI[n].update);
      }
      break;
    case 'permissions': {
      if (PERM_MODES.includes(arg)) { engine.permMode = arg; }
      else if (arg) { log(k.red(`Modes: ${PERM_MODES.join(', ')}`)); break; }
      const m = engine.permMode;
      const ROWS = {
        default: ['asks before a workflow runs, asks the planner\'s questions, asks what to do when a step fails',
          'agy --mode auto · codex -s workspace-write · claude --permission-mode acceptEdits (Bash, Edit, Write, Read, Grep, Glob)'],
        acceptEdits: ['runs workflows without the "Run workflow?" dialog; still asks questions and on failures', 'same as default'],
        plan: ['read-only: the model or the planner only plans, then "Ready to code?"', 'agy --mode plan · codex -s read-only · claude --permission-mode plan'],
        auto: ['asks nothing: no dialog, no questions; a failed step is retried once, then the workflow stops',
          'agy --mode auto · codex --approve-for-me (workspace-write + automatic review) · claude --permission-mode auto'],
      };
      for (const id of PERM_MODES) {
        log(`${id === m ? k.cyan('❯') : ' '} ${k.bold(id.padEnd(12))} ${ROWS[id][0]}`);
        log(k.gray(`               agents: ${ROWS[id][1]}`));
      }
      log(k.gray('Plans and reviews are always read-only. Every task is checkpointed: /rewind restores the files.'));
      log('');
      log(rulesSummary(loadPermissions(engine.cwd)).join('\n'));
      log(k.gray('Shift+Tab cycles the mode · /permissions <mode> sets it · defaultMode in ~/.orc/config.json sets the start'));
      break;
    }

    // ── work ──
    case 'q': case 'quick': {
      if (!arg) { log(k.red('Usage: /q [@agent] <task>')); break; }
      const { agent, rest: task } = splitAgent(arg);
      await engine.runTask(task, { quick: true, agent });
      break;
    }
    case 'plan': {
      if (!arg) { if (engine.state) engine.status(); else log(k.red('Usage: /plan <task>')); break; }
      const { agent, rest: task } = splitAgent(arg);
      await engine.runTask(task, { planOnly: true, agent });
      break;
    }
    case 'run': case 'continue': await engine.resume(); break;
    case 'btw': case 'ask': {
      if (!arg) { log(k.red('Usage: /btw [@agent] <question>')); break; }
      const { agent, rest: q } = splitAgent(arg);
      await engine.btw(q, agent);
      break;
    }
    case 'status': await settingsDialog(engine, { tab: 'Status', version: VERSION, session: ctx.session }); break;
    case 'todos': engine.status(); break;
    case 'diff': engine.diff(arg === 'full'); break;
    case 'rewind': case 'undo': engine.undo(arg || undefined); break;
    case 'redo': engine.redo(); break;
    case 'verify': case 'check': await engine.checks(); break;
    case 'cost': case 'tokens': engine.cost(); break;
    // Claude's Settings dialog: Status · Config · Usage · Stats (Tab cycles, Esc closes).
    // Usage: every agent's subscription limits, live from each CLI.
    case 'usage': await settingsDialog(engine, { tab: 'Usage', version: VERSION, session: ctx.session }); break;
    case 'stats':
      if (arg) log(statsLines({ days: parseInt(arg, 10) || 7, project: /here|project/.test(arg) ? engine.cwd : undefined }, process.stdout.columns || 100).join('\n'));
      else await settingsDialog(engine, { tab: 'Stats', version: VERSION, session: ctx.session });
      break;
    case 'init': {
      const found = detectVerify(engine.cwd);
      cfg.verify = found;
      saveProject(engine.cwd, { verify: found });
      log(found.length ? `Checks after every step: ${found.map((c) => k.cyan(c)).join(' · ')}` : k.gray('No checks detected.'));
      await engine.runTask(initPrompt(), { quick: true });
      break;
    }
    default: {
      // .orc/commands/<name>.md: a saved prompt, like Claude Code's custom slash commands.
      const custom = loadCommands(engine.cwd).find((c) => c.name === cmd);
      if (!custom) { log(k.red(`Unknown command /${cmd}. /help lists them.`)); break; }
      const e = expandCommand(custom, arg, { cwd: engine.cwd });
      const quick = e.mode ? e.mode === 'direct' : !!e.agent || cfg.run === 'direct';
      const opts = { agent: e.agent || null, quick, model: e.model || undefined, effort: e.effort || undefined };
      if (engine.bg) await engine.aside(e.prompt, e.agent);
      else if (engine.permMode === 'plan') await planFirst(engine, e.prompt, opts);
      else await engine.runTask(e.prompt, opts);
    }
  }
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

// /workflows (ctrl+o, or ↓ then Enter on the task panel).
export function workflowActions(engine) {
  return {
    stopAll: () => engine.interrupt(),
    pause: () => engine.pause(),
    // p on a paused or stopped workflow: queue /run, which continues it.
    resume: () => {
      const st = engine.state;
      if (engine.busy || !st || st.plan.direct || st.finished) return false;
      ctx.submit?.('/run');
      return true;
    },
  };
}
async function openTasks(engine) {
  const scr = getScreen();
  if (!scr) {
    if (!board.items.length) return log(k.gray('Nothing has run yet.'));
    for (const it of board.items) log(`  ${it.status.padEnd(9)} ${it.phase ? `[${it.phase}] ` : ''}${it.title}  ${k.gray([it.agent, it.effort].filter(Boolean).join('·'))}`);
    return;
  }
  await scr.openView(workflowsView(board, workflowActions(engine)));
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
  if (ctx.session && isTurn(line)) ctx.session.turn(line, engine.convo);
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

// ── Telegram (/remote) ──────────────────────────────────────────────
let remote = null;
const getRemote = () => (remote ||= new Remote({}));
const plainText = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

// Commands from the phone: /status /run /stop /usage /last, or plain text as a new task.
function startRemote(engine) {
  const r = getRemote();
  engine.remote = r;
  if (r.running) return;
  r.running = true;
  r.start({
    onCommand: async (name, arg) => {
      if (name === 'status') return r.send(formatBoard(board));
      if (name === 'run' && arg) { r.send(`Queued: ${short(arg, 200)}`); ctx.submit?.(arg); return; }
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

// A cheap agent writes the text; it only reads (plan permission), never edits.
async function writer(engine, prompt, label) {
  const av = available(engine.cfg);
  const solo = engine.cfg.solo || {};
  const agent = av.includes(solo.agent) ? solo.agent : engine.plannerAgent();
  if (!agent) { log(k.red('No agent available.')); return null; }
  const r = await engine.call({ agent, role: 'review', effort: 'low', side: true, perm: 'plan', label, title: label, prompt, model: agent === solo.agent ? solo.model || '' : '' });
  if (!r.ok) { log(k.red(`✖ ${short(r.error, 300)}`)); return null; }
  return r.text;
}

// /commit: an agent writes the message in the repo's style, you confirm, git commits (hooks run).
async function commitFlow(engine, hint) {
  const cwd = engine.cwd;
  if (!git.isRepo(cwd)) return log(k.red('Not a git repository.'));
  const d = git.diffForMessage(cwd);
  if (d.empty) return log(k.gray('Nothing to commit.'));
  const hook = await engine.hook('beforeCommit', { files: [], status: 'commit' });
  if (!hook.ok) return log(k.red('beforeCommit hook failed: not committing'));
  const text = await writer(engine, `${git.commitPrompt({ diff: d.diff, stat: d.stat, recentLog: git.recentSubjects(cwd) })}${hint ? `\nThe user says: ${hint}` : ''}`, 'commit message');
  if (!text) return;
  let msg = git.cleanMessage(text);
  for (;;) {
    const pick = await choiceDialog({
      title: 'Commit?', body: [...msg.split('\n'), '', ...d.stat.split('\n').slice(-12).map((l) => k.gray(l)), '', k.gray(d.scope === 'staged' ? 'staged changes only' : 'all changes, untracked files included')],
      options: [{ key: 'yes', label: 'Commit' }, { key: 'edit', label: 'Edit the message' }, { key: 'no', label: 'Cancel' }],
    });
    const choice = pick === undefined ? ((await ask(`\n${msg}\n${k.cyan('Commit?')} ${k.gray('[y]es · [e]dit · [n]o')} › `)) || 'n')[0].toLowerCase() : pick;
    if (choice === 'edit' || choice === 'e') { const m = await ask(`${k.cyan('Message')} ${k.gray('(one line; empty keeps it)')} › `); if (m?.trim()) msg = m.trim(); continue; }
    if (choice !== 'yes' && choice !== 'y') return log(k.gray('  ⎿  Not committed'));
    break;
  }
  const res = await git.commit(cwd, msg, { all: d.scope === 'all' });
  log(res.ok ? `${k.green('⏺')} Committed ${k.bold(res.sha.slice(0, 7))} ${msg.split('\n')[0]}` : k.red(`✖ commit failed\n${tail(res.output, 20, 2000)}`));
}

// /pr: commits ahead of the base → a title and body by an agent → gh pr create.
async function prFlow(engine, arg) {
  const cwd = engine.cwd;
  if (!git.isRepo(cwd)) return log(k.red('Not a git repository.'));
  let st = git.status(cwd);
  if (st.staged.length || st.unstaged.length || st.untracked.length) log(k.yellow('There are uncommitted changes: /commit them first if they belong in the PR.'));
  if (st.branch === git.defaultBase(cwd)) {
    const name = git.branchFor(engine.state?.task || 'changes');
    const sw = git.switchNew(cwd, name);
    if (!sw.ok) return log(k.red(`✖ ${sw.error}`));
    log(k.gray(`  ⎿  on a new branch ${name}`));
    st = git.status(cwd);
  }
  const c = git.prContext(cwd);
  if (!c.log.trim()) return log(k.gray(`No commits ahead of ${c.base}.`));
  const text = await writer(engine, git.prPrompt(c), 'pull request');
  const j = text && extractJSON(text);
  if (!j?.title) return log(k.red('✖ the agent did not return a title'));
  const push = !st.upstream || st.ahead > 0;
  const pick = await choiceDialog({
    title: 'Open pull request?', body: [k.bold(j.title), '', ...String(j.body || '').split('\n').slice(0, 14), '', k.gray(`${st.branch} → ${c.base}${push ? ' · pushes the branch to origin' : ''}`)],
    options: [{ key: 'yes', label: 'Create' }, { key: 'draft', label: 'Create as draft' }, { key: 'no', label: 'Cancel' }],
  });
  const choice = pick === undefined ? ({ y: 'yes', d: 'draft' }[((await ask(`${k.cyan('Create PR?')} ${k.gray('[y]es · [d]raft · [n]o')} › `)) || 'n')[0]] || 'no') : pick;
  if (choice !== 'yes' && choice !== 'draft') return log(k.gray('  ⎿  No pull request'));
  const r = await git.createPR(cwd, { title: j.title, body: j.body, base: c.base, draft: choice === 'draft' || arg === 'draft', push });
  log(r.ok ? `${k.green('⏺')} Pull request: ${k.cyan(r.url)}` : k.red(`✖ ${r.error}`));
}

// Once a week: a summary note and a tidy Knowledge.md, so the vault stays short for the agents.
function weeklyVault(engine) {
  const v = engine.vault;
  if (!v?.exists()) return;
  try {
    const last = v.list('Weekly')[0];
    const age = last ? Date.now() - fs.statSync(path.join(v.dir, 'Weekly', last)).mtimeMs : Infinity;
    if (age > 7 * 864e5 && v.list('Tasks').length) { v.weekly(); v.tidy(); }
  } catch { /* optional */ }
}

// opts: { session, initial, pick }
export async function repl(engine, opts = {}) {
  refreshGeminiModels().catch(() => {}); // keeps /models current; cached for a day
  setSuggester((line) => suggest(line, engine));
  const session = opts.session || Session.create(engine.cwd);
  if (!tty || !process.stdin.isTTY) return plainRepl(engine, session, opts);

  if (engine.cfg.theme) applyTheme(k, engine.cfg.theme);
  const scr = startScreen();
  const statusLine = engine.cfg.statusLine?.command ? new StatusLine(engine.cfg.statusLine, engine.cwd) : null;
  const queue = [];
  let running = false;
  let done;
  const finished = new Promise((r) => { done = r; });
  const exit = () => { ctx.session?.save(); remote?.stop?.(); stopScreen(); done(); process.exit(0); };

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
  ctx.submit = submit;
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
    placeholder: () => (running ? '' : 'Try "fix the failing test" · / commands · @ agent or file · ! shell · # memory'),
    footer: (w) => {
      const left = footerLeft(engine);
      // A custom status line (cfg.statusLine.command) replaces the right side, like Claude's.
      if (statusLine) {
        statusLine.update({ cwd: engine.cwd, model: visible(activeSummary(engine)), permissionMode: engine.permMode,
          workflow: board.items.length ? { name: board.name, kind: board.kind, agents: board.items.filter((i) => i.agent && !i.side).length } : null,
          session: ctx.session ? { id: ctx.session.data.id, title: ctx.session.data.title } : null, cost: ledgerLine(engine.session) });
      }
      const right = (scr.vimMode === 'normal' ? k.bold('-- NORMAL -- ') : '') + (statusLine?.text() || activeSummary(engine));
      const pad = w - visible(left).length - visible(right).length - 2;
      return pad > 1 ? `  ${left}${' '.repeat(pad)}${right}` : `  ${left}`;
    },
    vim: () => !!engine.cfg.vim,
    key(s, key) {
      // ~/.orc/keybindings.json can move these; the defaults are Claude Code's.
      const action = actionFor(bindings, key);
      if (action === 'workflows') { openTasks(engine); return true; }
      if (action === 'cycleMode') { cycleMode(engine); scr.render(); return true; }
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
  ctx.session?.save();
  closeInput();
}
