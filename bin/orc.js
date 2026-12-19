#!/usr/bin/env node
// orc's command line, shaped like Claude Code's:
//   orc [prompt]  ·  orc -c  ·  orc -r [id]  ·  orc -p "prompt"  ·  orc <command>
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, detectVerify, saveProject, savePrefs, MODES, paths } from '../src/config.js';
import { Engine } from '../src/engine.js';
import { repl, handle, VERSION } from '../src/repl.js';
import { ADAPTERS, AGENT_NAMES, EFFORTS, available, binFor } from '../src/agents.js';
import { k, log, closeInput, tty, setQuiet, onLog } from '../src/ui.js';
import { Session, ago } from '../src/sessions.js';
import { selectModel } from '../src/pickers.js';
import { catalog } from '../src/models.js';

const USAGE = `${k.bold('Usage:')} orc [options] [command] [prompt]

orc runs Gemini (agy), Codex and Claude as one team. It starts an interactive
session by default; use -p/--print for non-interactive output.

${k.bold('Arguments:')}
  prompt                          your prompt

${k.bold('Options:')}
  -c, --continue                  continue the most recent conversation in this folder
  -r, --resume [id]               resume a conversation: pick one, or give its id
  -p, --print                     print the answer and exit (useful for pipes); stdin is added to the prompt
  --output-format <format>        with --print: "text" (default) or "json"
  --model <model>                 model for this session: a name from /models, or "orchestrator"
  --effort <level>                auto, ${EFFORTS.join(', ')}
  --ultracode                     max effort, cross-model review and fix workflows
  --mode <mode>                   eco, normal or ultra
  -o, --orch                      use the orchestrator (plan → run with the team)
  --permission-mode <mode>        default, acceptEdits, plan or auto (auto asks nothing)
  --dangerously-skip-permissions  same as --permission-mode auto
  --plan                          start in plan mode
  -y, --yes                       run plans without asking for approval
  --only <agent>                  one agent does everything (gemini, codex, claude)
  --planner <agent>               who plans in orchestrator mode
  --session-id <uuid>             use this id for the conversation
  --fork-session                  with --resume/--continue: continue in a new copy
  --add-dir, -C, --cwd <dir>      work in another folder
  -v, --version                   output the version number
  -h, --help                      display help for command

${k.bold('Commands:')}
  ci                              GitHub Actions: review PRs, run /orc comments (examples/github)
  ui [--port N] [--no-open]       dashboard in the browser: workflows, vault graph, stats, limits, diffs
  agents                          list agents and whether each is ready
  config [get|set|list] [key] [v] read or change settings (~/.orc/config.json)
  doctor                          check the agent CLIs, versions and logins
  init                            detect checks and write ORC.md for this project
  login <agent> / logout <agent>  sign an agent in or out with its own CLI
  mcp                             list each agent's MCP servers
  models                          list every model
  run                             run or resume the saved plan
  sessions                        list saved conversations
  status | diff | undo            plan progress · changes · restore files
  update                          update agy, codex and claude

${k.bold('Examples:')}
  orc                             start a session
  orc "explain this project"      start a session with a first message
  orc -c                          pick up where you left off
  orc -p "summarise README.md"    answer and exit
  cat log.txt | orc -p "why does this fail?"`;

let opts;
try {
  opts = parseArgs({
    allowPositionals: true,
    options: {
      continue: { type: 'boolean', short: 'c' },
      resume: { type: 'boolean', short: 'r' },
      print: { type: 'boolean', short: 'p' },
      'output-format': { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string', short: 'e' },
      ultracode: { type: 'boolean' },
      mode: { type: 'string' },
      orch: { type: 'boolean', short: 'o' },
      plan: { type: 'boolean' },
      quick: { type: 'boolean', short: 'q' },
      yes: { type: 'boolean', short: 'y' },
      only: { type: 'string' },
      planner: { type: 'string' },
      'session-id': { type: 'string' },
      'permission-mode': { type: 'string' },
      fix: { type: 'boolean' },
      'no-open': { type: 'boolean' },
      port: { type: 'string' },
      'dangerously-skip-permissions': { type: 'boolean' },
      'fork-session': { type: 'boolean' },
      cwd: { type: 'string', short: 'C' },
      'add-dir': { type: 'string' },
      verbose: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
} catch (e) {
  console.error(`error: ${e.message}\n\nRun orc --help for usage.`);
  process.exit(2);
}
const { values: v } = opts;
let positionals = [...opts.positionals];
const fail = (msg) => { console.error(`error: ${msg}`); process.exit(2); };
if (v.help) { console.log(USAGE); process.exit(0); }
if (v.version) { console.log(`${VERSION} (orc)`); process.exit(0); }

// "-r <id>": the first word after -r is a session id when one matches.
const cwd = path.resolve(v.cwd || v['add-dir'] || process.cwd());
let resumeId = null;
if (v.resume && positionals.length && Session.load(cwd, positionals[0])) resumeId = positionals.shift();

const cfg = loadConfig(cwd);
if (v.mode) { if (!MODES[v.mode]) fail(`unknown mode "${v.mode}"; use ${Object.keys(MODES).join(', ')}`); cfg.mode = v.mode; }
if (v.ultracode) cfg.mode = 'ultra';
for (const name of [v.only, v.planner].filter(Boolean)) {
  if (!ADAPTERS[name]) fail(`unknown agent "${name}"; use ${AGENT_NAMES.join(', ')}`);
}
if (v.planner) cfg.planner = v.planner;

const engine = new Engine(cwd, cfg);
if (v.only) engine.only = v.only;
// --model and --effort hold for this session only, as in Claude Code.
if (v.model && !selectModel(engine, v.model, { persist: false, quiet: true })) process.exit(2);
if (v.effort) {
  if (v.effort !== 'auto' && !EFFORTS.includes(v.effort)) fail(`unknown effort "${v.effort}"; use auto, ${EFFORTS.join(', ')}`);
  cfg.effort = v.effort;
  if (v.effort !== 'auto') cfg.solo = { ...cfg.solo, effort: v.effort };
}
if (v.orch) cfg.run = 'orch';
if (v.quick) cfg.run = 'direct';
// Claude's names: bypassPermissions and dontAsk also mean "ask nothing" here.
const PERM_ALIAS = { default: 'default', manual: 'default', acceptEdits: 'acceptEdits', plan: 'plan', auto: 'auto', bypassPermissions: 'auto', dontAsk: 'auto' };
if (v['permission-mode']) {
  if (!PERM_ALIAS[v['permission-mode']]) fail(`unknown permission mode "${v['permission-mode']}"; use default, acceptEdits, plan or auto`);
  engine.permMode = PERM_ALIAS[v['permission-mode']];
}
if (v['dangerously-skip-permissions']) engine.permMode = 'auto';
if (v.plan) engine.permMode = 'plan';

const COMMANDS = new Set(['schedule', 'ci', 'ui', 'agents', 'config', 'doctor', 'init', 'login', 'logout', 'mcp', 'models', 'run', 'sessions', 'status', 'diff', 'undo', 'rewind', 'update']);
const sub = !v.print && positionals.length && COMMANDS.has(positionals[0]) ? positionals.shift() : null;

function pickSession() {
  let s = null;
  if (v['session-id']) s = Session.load(cwd, v['session-id']) || Session.create(cwd, v['session-id']);
  if (v.continue) {
    s = Session.latest(cwd);
    if (!s) { console.error('No conversation found to continue in this folder.'); process.exit(1); }
  }
  if (resumeId) s = Session.load(cwd, resumeId);
  if (s && v['fork-session']) s = s.fork();
  return s;
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data.trim();
}

// orc -p: no screen, no questions; only the answer goes to stdout.
async function printMode() {
  const piped = await readStdin();
  const prompt = [positionals.join(' ').trim(), piped].filter(Boolean).join('\n\n');
  if (!prompt) fail('no prompt given (orc -p "question", or pipe text in)');
  const session = pickSession() || Session.create(cwd);
  engine.convo = [...session.data.convo];
  const json = v['output-format'] === 'json';
  if (v['output-format'] && !['text', 'json'].includes(v['output-format'])) fail('--output-format: text or json');
  setQuiet(!v.verbose);
  // The transcript is saved like an interactive one, so orc -c / -r can pick it up.
  onLog((t) => session.record(t));
  log(`\n${k.gray('>')} ${prompt.replace(/\n/g, '\n  ')}`);
  const t0 = Date.now();
  const ok = await engine.runTask(prompt, { yes: true, quick: cfg.run === 'direct' || !!v.only, planOnly: engine.permMode === 'plan' && cfg.run !== 'direct', agent: v.only, print: true });
  setQuiet(false);
  session.turn(prompt.slice(0, 200), engine.convo);
  const text = engine.lastReply || '';
  if (json) {
    const usage = {};
    for (const e of engine.session) {
      const u = (usage[e.agent] ||= { calls: 0, input_tokens: 0, output_tokens: 0, cached_tokens: 0 });
      u.calls++; u.input_tokens += e.in || 0; u.output_tokens += e.out || 0; u.cached_tokens += e.cached || 0;
    }
    console.log(JSON.stringify({ type: 'result', is_error: ok === false, result: text, session_id: session.id, duration_ms: Date.now() - t0, usage }));
  } else if (text) console.log(text);
  return ok;
}

async function command(name) {
  const say = (line) => handle(engine, line);
  switch (name) {
    case 'init': {
      const found = detectVerify(cwd);
      saveProject(cwd, { verify: found });
      log(found.length ? `checks: ${found.join(' ; ')}` : 'no checks detected');
      return engine.runTask((await import('../src/prompts.js')).initPrompt(), { quick: true, yes: true });
    }
    case 'agents':
      for (const n of AGENT_NAMES) log(`${n.padEnd(7)} ${available(cfg).includes(n) ? k.green('ready') : k.red('unavailable')}  ${k.gray(binFor(n, cfg) || '')}`);
      return true;
    case 'models':
      for (const e of catalog(available(cfg))) log(`${e.agent.padEnd(7)} ${e.label.padEnd(28)} ${k.gray(e.model)}`);
      log(`${'team'.padEnd(7)} ${'Orchestrator'.padEnd(28)} ${k.gray('planner + executor (orc --model orchestrator)')}`);
      return true;
    case 'sessions': {
      const list = Session.list(cwd);
      if (!list.length) log(k.gray('No saved conversations in this folder.'));
      for (const x of list) log(`${x.id.slice(0, 8)}  ${ago(x.updated).padEnd(16)} ${String(x.turns).padStart(3)} msgs  ${x.title}`);
      return true;
    }
    case 'config': {
      const [op = 'list', key, ...rest] = positionals;
      const file = paths.globalFile();
      let saved = {};
      try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
      if (op === 'list') { log(k.gray(file)); log(JSON.stringify(saved, null, 2)); return true; }
      if (op === 'get') { const val = key.split('.').reduce((o, p) => o?.[p], cfg); log(typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val)); return true; }
      if (op === 'set') {
        if (!key || !rest.length) fail('orc config set <key> <value>');
        let val = rest.join(' ');
        try { val = JSON.parse(val); } catch { /* a plain string */ }
        const patch = key.split('.').reduceRight((acc, p) => ({ [p]: acc }), val);
        savePrefs(patch);
        log(`${k.green('✔')} ${key} = ${JSON.stringify(val)}`);
        return true;
      }
      fail('orc config list | get <key> | set <key> <value>');
      return false;
    }
    case 'run': return engine.resume({ yes: v.yes });
    case 'status': engine.status(); return true;
    case 'diff': engine.diff(positionals[0] === 'full'); return true;
    case 'undo': case 'rewind': engine.undo(positionals[0]); return true;
    case 'login': case 'logout': await say(`/${name} ${positionals[0] || ''}`); return true;
    case 'doctor': await say(`/doctor${v.fix || positionals[0] === 'fix' ? ' fix' : ''}`); return true;
    case 'mcp': await say('/mcp'); return true;
    case 'update': {
      const { selfUpdate } = await import('../src/selfupdate.js');
      const u = await selfUpdate({ log }); // Checking for updates… · Downloading vX (N MB)… · Installed vX
      log(u.message || u.reason);
      await say('/update agents');
      return u.ok !== false;
    }
    case 'ui': {
      const { startUI } = await import('../src/webui.js');
      const pi = process.argv.indexOf('--port');
      const ui = await startUI({ cwd: process.cwd(), port: pi > 0 ? Number(process.argv[pi + 1]) || 0 : 0, open: !process.argv.includes('--no-open') });
      log(`orc ui · ${ui.url}\nCtrl+C to stop`);
      process.on('SIGINT', async () => { await ui.close(); process.exit(0); });
      await new Promise(() => {}); // serve until Ctrl+C
      return true;
    }
    case 'ci': {
      const { runCI } = await import('../src/ci.js');
      const r = await runCI({ env: process.env, cwd: process.cwd() });
      return r.ok;
    }
    case 'schedule': {
      // orc schedule add <name> "<when>" "<task>" [--permission-mode m] | list | remove <name> | run <name>
      const S = await import('../src/schedule.js');
      const [op = 'list', nm, when, ...task] = positionals;
      if (op === 'add') {
        if (!nm || !when || !task.length) fail('orc schedule add <name> "<daily 03:00|hourly|every 30m|weekly mon 09:00>" "<task>"');
        const r = S.addSchedule({ name: nm, when, task: task.join(' '), cwd, mode: v['permission-mode'] || 'auto' });
        log(`${k.green('✔')} ${r.name} · ${r.when} · log ${r.log}`);
        return true;
      }
      if (op === 'remove') { S.removeSchedule(nm); log(`removed ${nm}`); return true; }
      if (op === 'run') { const r = S.runNow(nm); log(`started · log ${r.log}`); return true; }
      for (const x of S.listSchedules()) log(`${x.name.padEnd(18)} ${x.when.padEnd(16)} ${x.registered ? 'on' : 'missing'}  ${x.task}`);
      return true;
    }
    default: return true;
  }
}

async function main() {
  if (v.print) return printMode();
  if (sub) return command(sub);
  const session = pickSession();
  const initial = positionals.join(' ').trim();
  // Interactive, like `claude`: a session, optionally resumed, optionally with a first prompt.
  if (tty && process.stdin.isTTY) {
    await repl(engine, { session: session || undefined, initial, pick: v.resume && !resumeId });
    return true;
  }
  // No terminal (piped stdin without -p): run the prompt once, plainly.
  if (!initial) { await repl(engine, { session: session || undefined }); return true; }
  process.on('SIGINT', () => { if (engine.busy) engine.interrupt(); else process.exit(130); });
  return engine.runTask(initial, { yes: v.yes, quick: cfg.run === 'direct', planOnly: engine.permMode === 'plan' && cfg.run !== 'direct', agent: v.only });
}

main().then((ok) => {
  closeInput();
  process.exit(ok === false ? 1 : 0);
}).catch((e) => {
  log(k.red(e.stack || e.message));
  closeInput();
  process.exit(1);
});

