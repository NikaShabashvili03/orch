// The team and each agent CLI's own accounts and tools: /agents /agent /doctor /login
// /logout /mcp /skills /hooks /update.
import { spawn } from 'node:child_process';
import { ADAPTERS, AGENT_NAMES, available, binFor } from '../agents.js';
import { savePrefs } from '../config.js';
import { k, tag, log, short, suspended } from '../ui.js';
import { runStream, childEnv } from '../proc.js';
import { selfUpdate, doctorFix } from '../selfupdate.js';
import { loadMcp } from '../mcp.js';
import { loadSkills } from '../skills.js';
import { roleEntries, hooksSummary } from '../extend.js';
import { VERSION, alias } from './shared.js';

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

export const commands = alias({
  agents: ({ engine }) => {
    listAgents(engine);
    const roles = roleEntries(engine.cwd);
    log(roles.length ? k.bold('\nRoles') + k.gray(' (.orc/agents/*.md · the planner gives steps to them)') : k.gray('\nNo roles yet: add .orc/agents/<name>.md (name, description, agent, model, effort; the body has its rules)'));
    for (const r of roles) log(`  ${k.cyan(r.name.padEnd(14))} ${k.gray([r.agent, r.model, r.effort].filter(Boolean).join(' · ') || 'any agent')}  ${r.desc || ''}`);
  },
  agent: ({ engine, cfg, rest }) => {
    const [name, onoff] = rest;
    if (!ADAPTERS[name] || !['on', 'off'].includes(onoff)) { log(k.red('Usage: /agent <name> on|off')); return; }
    cfg.agents[name].enabled = onoff === 'on';
    savePrefs({ agents: { [name]: { enabled: onoff === 'on' } } });
    listAgents(engine);
  },
  hooks: ({ engine }) => log(hooksSummary(engine.cwd)),
  doctor: async ({ engine, cfg }, arg) => {
    await doctor(engine);
    if (arg !== 'fix') { log(k.gray('/doctor fix lists what can be fixed and how')); return; }
    const logged = {};
    for (const n of available(cfg)) if (CLI[n].auth) logged[n] = (await capture(binFor(n, cfg), CLI[n].auth, 20000)).code === 0;
    const probs = doctorFix(cfg, { loggedIn: (n) => logged[n] });
    if (!probs.length) { log(k.green('✔ Nothing to fix')); return; }
    for (const p of probs) log(`${k.yellow('!')} ${p.problem}\n  ${k.gray('→')} ${p.fix}${p.run ? k.gray(`  (${p.run})`) : ''}`);
  },
  login: async ({ cfg, cmd }, arg) => {
    const bin = ADAPTERS[arg] && binFor(arg, cfg);
    if (!bin) { log(k.red(`Usage: /${cmd} gemini|codex|claude`)); return; }
    log(k.gray(`Running: ${arg} ${CLI[arg][cmd].join(' ')}`));
    const code = await interactiveRun(bin, CLI[arg][cmd]);
    log(code === 0 ? k.green(`✔ ${arg} ${cmd} done`) : k.yellow(`${arg} ${cmd} exited with ${code}`));
  },
  mcp: async ({ engine, cfg }) => {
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
  },
  skills: ({ engine }) => {
    const sk = loadSkills(engine.cwd);
    if (!sk.length) log(k.gray('No skills yet: .orc/skills/<name>/SKILL.md (frontmatter name, description, keywords) · ~/.orc/skills for every project'));
    for (const x of sk) log(`  ${k.cyan(x.name.padEnd(18))} ${short(x.description || '', 80)} ${k.gray(x.file)}`);
    if (sk.length) log(k.gray('Agents see this list and read a skill when the task needs it; a skill named in the task is included whole.'));
  },
  update: async ({ cfg }, arg) => {
    if (arg !== 'agents') { const u = await selfUpdate({ log }); log(k.gray(u.message || u.reason)); }
    if (arg === 'orc') return;
    for (const n of available(cfg)) {
      log(k.gray(`Updating ${n}…`));
      await interactiveRun(binFor(n, cfg), CLI[n].update);
    }
  },
}, { logout: 'login', upgrade: 'update' });
