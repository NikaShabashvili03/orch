// Model, effort and settings: /models /model /effort /ultracode /mode /config /planner
// /reviewer /only /worktrees /bestof /theme /vim /keybindings /statusline /permissions.
import path from 'node:path';
import { ADAPTERS, AGENT_NAMES, EFFORTS } from '../agents.js';
import { MODES, savePrefs, paths } from '../config.js';
import { k, log, tag, getScreen } from '../ui.js';
import { settingsDialog } from '../dialog.js';
import { loadPermissions, rulesSummary } from '../permissions.js';
import { themeNames, applyTheme } from '../theme.js';
import { loadKeybindings } from '../keys.js';
import { PERM_MODES } from '../engine.js';
import { modelsPicker, orchestratorPanel, soloEffortPanel, selectModel, activeSummary } from '../pickers.js';
import { VERSION, live, alias } from './shared.js';

function setUltra(engine, on) {
  const mode = on ? 'ultra' : engine.cfg.mode === 'ultra' ? 'normal' : engine.cfg.mode;
  engine.cfg.mode = mode;
  savePrefs({ mode });
  log(activeSummary(engine));
}

export const commands = alias({
  models: ({ engine }) => modelsPicker(engine),
  model: async ({ engine, cfg, rest }, arg) => {
    const [a, b] = rest;
    if (!a) await modelsPicker(engine);
    else if (ADAPTERS[a] && /^\d+$/.test(b || '')) log(k.red(`"${b}" is not a model id. /models picks from a list.`));
    else if (ADAPTERS[a] && b) {
      cfg.agents[a].model = b;
      savePrefs({ agents: { [a]: { model: b } } });
      log(`${tag(a)} model ${b}`);
    } else selectModel(engine, arg);
  },
  effort: async ({ engine, cfg, setPref }, arg) => {
    if (!arg) {
      if (cfg.run !== 'direct') await orchestratorPanel(engine);
      else await soloEffortPanel(engine);
      return;
    }
    if (cfg.run === 'direct' && EFFORTS.includes(arg)) { cfg.solo.effort = arg; savePrefs({ solo: cfg.solo }); log(activeSummary(engine)); return; }
    if (cfg.run !== 'direct' && (arg === 'auto' || EFFORTS.includes(arg))) { setPref('effort', arg); return; }
    log(k.red(`Effort: ${cfg.run !== 'direct' ? 'auto, ' : ''}${EFFORTS.join(', ')}`));
  },
  ultracode: ({ engine, cfg }, arg) => setUltra(engine, arg ? arg === 'on' : cfg.mode !== 'ultra'),
  mode: ({ cfg, setPref }, arg) => {
    if (!arg) { log(Object.keys(MODES).map((m) => (m === cfg.mode ? k.bold(`› ${m}`) : `  ${m}`)).join('\n')); return; }
    if (!MODES[arg]) { log(k.red(`Modes: ${Object.keys(MODES).join(', ')}`)); return; }
    setPref('mode', arg);
  },
  eco: ({ cmd, setPref }) => setPref('mode', cmd),
  config: ({ engine }) => settingsDialog(engine, { tab: 'Config', version: VERSION, session: live.session }),
  planner: ({ cfg, setPref }, arg) => {
    if (!ADAPTERS[arg]) { log(k.red(`Planner: ${AGENT_NAMES.join(', ')}`)); return; }
    cfg.plannerModel = '';
    savePrefs({ plannerModel: '' });
    setPref('planner', arg);
  },
  reviewer: ({ setPref }, arg) => {
    if (arg !== 'auto' && !ADAPTERS[arg]) { log(k.red(`Reviewer: auto, ${AGENT_NAMES.join(', ')}`)); return; }
    setPref('reviewer', arg);
  },
  only: ({ engine }, arg) => {
    if (!arg || arg === 'all') engine.only = null;
    else if (ADAPTERS[arg]) engine.only = arg;
    else { log(k.red(`Only: all, ${AGENT_NAMES.join(', ')}`)); return; }
    log(activeSummary(engine));
  },
  worktrees: ({ cfg }, arg) => {
    if (['on', 'off'].includes(arg)) { cfg.worktrees = arg; savePrefs({ worktrees: arg }); }
    log(k.gray(`Worktrees ${cfg.worktrees || 'on'}: ${(cfg.worktrees || 'on') === 'on' ? 'steps that share files still run in parallel, each in its own copy, merged back one by one' : 'only steps with separate files run in parallel'}`));
  },
  bestof: ({ cfg }, arg) => {
    const n = parseInt(arg, 10);
    if ([0, 2, 3, 4].includes(n)) { cfg.bestOf = n; savePrefs({ bestOf: n }); }
    log(k.gray(`Best of ${cfg.bestOf || 0 ? cfg.bestOf : 'off'}${cfg.mode !== 'ultra' && cfg.bestOf ? ' · only in ultracode (/ultracode on)' : ''}: ${cfg.bestOf ? 'each step is done by several agents in separate worktrees; a judge keeps the best' : 'one agent per step'}`));
  },
  theme: ({ cfg }, arg) => {
    if (!arg) { log(`Themes: ${themeNames().map((t) => (t === (cfg.theme || 'dark') ? k.cyan(`[${t}]`) : t)).join('  ')}`); return; }
    if (!applyTheme(k, arg)) { log(k.red(`Unknown theme. ${themeNames().join(', ')}`)); return; }
    cfg.theme = arg; savePrefs({ theme: arg });
    log(`${k.green('✔')} Theme ${arg}`);
  },
  vim: ({ cfg }) => {
    cfg.vim = !cfg.vim; savePrefs({ vim: cfg.vim });
    log(k.gray(cfg.vim ? 'Vim mode on: Esc for normal mode (h l w b e 0 $ x dd dw cw D C u p yy), i/a to insert, Enter sends' : 'Vim mode off'));
  },
  mouse: ({ cfg }, arg) => {
    const on = arg === 'on' ? true : arg === 'off' ? false : !cfg.mouse;
    cfg.mouse = on; savePrefs({ mouse: on });
    getScreen()?.setMouse(on && !process.env.ORC_DISABLE_MOUSE);
    log(k.gray(on
      ? 'Mouse on: click in the input to move the cursor, click a menu row to take it. The terminal no longer selects text or scrolls by itself: hold Shift (Option in iTerm2) to select. /mouse off turns it off.'
      : 'Mouse off: the terminal selects text and scrolls as usual'));
  },
  keybindings: () => {
    const b = loadKeybindings();
    for (const [key2, act] of Object.entries(b)) log(`  ${k.cyan(key2.padEnd(12))} ${act}`);
    log(k.gray(`Edit ${path.join(path.dirname(paths.globalFile()), 'keybindings.json')}, e.g. {"ctrl+o": "workflows", "ctrl+b": "background"}; restart orc to apply`));
  },
  statusline: ({ cfg }) => {
    log(cfg.statusLine?.command ? `Status line: ${k.cyan(cfg.statusLine.command)}` : k.gray('No status line. orc config set statusLine \'{"command":"node .orc/statusline.js"}\' — it gets JSON on stdin (cwd, model, permissionMode, workflow, session, cost) and prints one line.'));
  },
  permissions: ({ engine }, arg) => {
    if (PERM_MODES.includes(arg)) { engine.permMode = arg; }
    else if (arg) { log(k.red(`Modes: ${PERM_MODES.join(', ')}`)); return; }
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
  },
}, { ultra: 'ultracode', normal: 'eco', settings: 'config' });
