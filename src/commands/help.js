// The "/" and "@" menus, /help and the key list.
import path from 'node:path';
import { ADAPTERS, AGENT_NAMES, EFFORTS } from '../agents.js';
import { MODES } from '../config.js';
import { k, log } from '../ui.js';
import { listFiles } from '../repo.js';
import { themeNames } from '../theme.js';
import { commandEntries } from '../extend.js';
import { PERM_MODES } from '../engine.js';
import { modelNames } from '../pickers.js';
import { VERSION, alias } from './shared.js';

const MODE_DESC = {
  eco: 'fewest calls, low effort',
  normal: 'checks and fix rounds after each step',
  ultra: 'ultracode: max effort, cross-model plan review, review of every step',
};
const EFFORT_DESC = {
  auto: 'planner chooses per step', low: 'mechanical work', medium: 'normal work', high: 'tricky work',
  xhigh: 'hard algorithms or design', max: 'everything at full effort',
};

// Commands shown in the "/" menu. `values` lists argument choices; `optional` means the
// command also runs without an argument; `more` keeps the menu open for a second argument.
export const COMMANDS = [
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
  { name: 'mouse', args: '[on|off]', optional: true, desc: 'click in the input to move the cursor (the terminal then stops selecting text by itself)', values: (e) => ['on', 'off'].map((x) => [x, '', !!e.cfg.mouse === (x === 'on')]) },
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

export const KEYS = `${k.bold('Keys')}
  / or @          menu · ↑↓ choose · Tab complete · Enter run · Esc hide
  Esc             stop the running work · Esc Esc clears the input (↑ brings it back), on an empty input it opens /rewind
  Shift+Tab       mode: default → ⏵⏵ accept edits → ⏸ plan mode → ⏵⏵ auto mode (asks nothing)
  Alt+V           paste an image from the clipboard ([Image #1]); @file.png attaches a file
  Alt+P           pick the model (/models)         Ctrl+T  the task list (/todos)
  Ctrl+B          move a running workflow to the background and keep chatting
  Ctrl+O          /workflows: phases → agents → detail (x stop · r restart · p pause)
  ↓ (empty line)  focus the workflow panel under the input · Enter opens it
  Enter (working) queue the message · ↑ on an empty line edits it
  \\ + Enter      new line · also Shift+Enter, Alt+Enter and Ctrl+J
  ↑ ↓             move inside a multi-line input, then history · Ctrl+R searches history
  Ctrl+A / Ctrl+E start / end of line · Alt+B / Alt+F word back / forward · Ctrl+Left/Right too
  Ctrl+K / Ctrl+U kill to end / start of line · Ctrl+W kill word · Alt+D kill word forward
  Ctrl+Y          yank what was killed (Alt+Y cycles older kills)
  Ctrl+_          undo in the input             Ctrl+S  stash the text (again: restore)
  Ctrl+G          edit the input in $EDITOR     Ctrl+L  clear the screen
  Long pastes become [Pasted text #1 +N lines] and are sent in full · /mouse: click in the input to move the cursor
  ?               these shortcuts                · Ctrl+C clears the input, twice exits · Ctrl+D twice exits`;

export const commands = alias({
  help: () => log(HELP()),
}, { h: 'help', '?': 'help' });
