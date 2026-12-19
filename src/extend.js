// Extensibility: custom slash commands, agent roles and hooks, all plain files.
// <project>/.orc/{commands,agents,hooks.json} override/extend <home>/{commands,agents,hooks.json}.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ORC_DIR } from './config.js';
import { killTree, tail } from './proc.js';

const win = process.platform === 'win32';
const homeDir = () => process.env.ORC_HOME || path.join(os.homedir(), ORC_DIR);
const projDir = (cwd) => path.join(cwd, ORC_DIR);
const AGENTS = ['gemini', 'codex', 'claude'];

// --- files ---

// "---\nkey: value\n---\nbody" -> { meta, body }. Values are plain strings, quotes stripped.
export function parseFrontmatter(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const m = src.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  if (!m) return { meta: {}, body: src };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return { meta, body: m[2] };
}

function mdFiles(dir, deep) {
  const out = [];
  const walk = (d, rel) => {
    let items;
    try { items = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const it of items.sort((a, b) => a.name.localeCompare(b.name))) {
      if (it.isDirectory()) { if (deep) walk(path.join(d, it.name), [...rel, it.name]); }
      else if (/\.md$/i.test(it.name)) out.push({ file: path.join(d, it.name), rel: [...rel, it.name.replace(/\.md$/i, '')] });
    }
  };
  walk(dir, []);
  return out;
}

const pick = (v, list) => (list.includes(String(v || '').toLowerCase()) ? String(v).toLowerCase() : '');

// --- custom commands ---

// User commands first, project after, so the project wins on a name clash.
export function loadCommands(cwd) {
  const byName = new Map();
  for (const [scope, dir] of [['user', path.join(homeDir(), 'commands')], ['project', path.join(projDir(cwd), 'commands')]]) {
    for (const { file, rel } of mdFiles(dir, true)) {
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
      const { meta, body } = parseFrontmatter(raw);
      const name = rel.join(':');
      byName.set(name, {
        name,
        description: meta.description || body.trim().split(/\r?\n/)[0].slice(0, 80),
        argumentHint: meta['argument-hint'] || '',
        agent: pick(meta.agent, AGENTS),
        model: meta.model || '',
        effort: meta.effort || '',
        mode: pick(meta.mode, ['direct', 'orch']),
        file,
        scope,
        body,
      });
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)).map(({ body, ...c }) => ({ ...c, _body: body }));
}

// "a 'b c' d" -> ['a', 'b c', 'd']
export function splitArgs(s) {
  const out = [];
  for (const m of String(s || '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function shellOut(cmd, cwd) {
  const r = spawnSync(cmd, { cwd, shell: true, windowsHide: true, encoding: 'utf8', timeout: 30000 });
  const text = `${r.stdout || ''}${r.stderr || ''}`.trim();
  return text.length > 4000 ? `${text.slice(0, 4000)}\n...[truncated]` : text;
}

export function expandCommand(cmd, argString = '', { cwd = process.cwd() } = {}) {
  let body = cmd._body;
  if (body === undefined) {
    try { body = parseFrontmatter(fs.readFileSync(cmd.file, 'utf8')).body; } catch { body = ''; }
  }
  const args = splitArgs(argString);
  let prompt = body.replace(/\$ARGUMENTS/g, String(argString || '').trim()).replace(/\$(\d+)/g, (_, n) => args[Number(n) - 1] ?? '');
  prompt = prompt.replace(/!`([^`]+)`/g, (_, c) => shellOut(c, cwd));
  return { prompt: prompt.trim(), agent: cmd.agent, model: cmd.model, effort: cmd.effort, mode: cmd.mode };
}

// Entries in the repl COMMANDS shape, for "/" autocomplete.
export function commandEntries(cwd) {
  return loadCommands(cwd).map((c) => ({
    name: c.name,
    args: c.argumentHint,
    optional: true,
    desc: `${c.description || 'custom command'} (${c.scope})`,
  }));
}

// --- agent roles ---

export function loadRoles(cwd) {
  const byName = new Map();
  for (const [scope, dir] of [['user', path.join(homeDir(), 'agents')], ['project', path.join(projDir(cwd), 'agents')]]) {
    for (const { file, rel } of mdFiles(dir, false)) {
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
      const { meta, body } = parseFrontmatter(raw);
      const name = meta.name || rel[0];
      byName.set(name, {
        name,
        description: meta.description || '',
        agent: pick(meta.agent, AGENTS),
        model: meta.model || '',
        effort: meta.effort || '',
        rules: body.trim(),
        file,
        scope,
      });
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Text block for the planner prompt ('' when there are no roles).
export function rolesForPlanner(roles) {
  if (!roles?.length) return '';
  const lines = roles.map((r) => `- ${r.name}${r.description ? `: ${r.description}` : ''}${r.agent ? ` (runs on ${r.agent})` : ''}`);
  return `Custom roles you may assign. Set "role": "<name>" on a step to use one when its description fits:\n${lines.join('\n')}`;
}

// Fill agent/model/effort from the step's role; the step's own values win.
export function applyRole(step, roles) {
  const role = step?.role && roles?.find((r) => r.name === step.role);
  if (!role) return step;
  return {
    ...step,
    agent: step.agent || role.agent || step.agent,
    model: step.model || role.model || step.model,
    effort: step.effort || role.effort || step.effort,
    roleRules: role.rules,
  };
}

export function roleEntries(cwd) {
  return loadRoles(cwd).map((r) => ({
    name: r.name,
    agent: r.agent || 'auto',
    model: r.model,
    effort: r.effort,
    desc: `${r.description || 'role'} (${r.scope})`,
  }));
}

// --- hooks ---

export const HOOK_EVENTS = ['beforeStep', 'afterStep', 'afterWorkflow', 'beforeCommit', 'onFailure', 'onDone'];

function readHooks(file, scope) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
  const out = {};
  for (const ev of HOOK_EVENTS) {
    const list = Array.isArray(data?.[ev]) ? data[ev] : [];
    out[ev] = list.filter((h) => h && typeof h.run === 'string' && h.run.trim()).map((h) => ({
      run: h.run,
      match: h.match || '',
      blocking: !!h.blocking,
      timeout: Number(h.timeout) > 0 ? Number(h.timeout) : 60,
      scope,
    }));
  }
  return out;
}

// Merged by event: user hooks first, then project hooks.
export function loadHooks(cwd) {
  const user = readHooks(path.join(homeDir(), 'hooks.json'), 'user');
  const proj = readHooks(path.join(projDir(cwd), 'hooks.json'), 'project');
  const out = {};
  for (const ev of HOOK_EVENTS) {
    const all = [...(user[ev] || []), ...(proj[ev] || [])];
    if (all.length) out[ev] = all;
  }
  return out;
}

// Tiny glob: * (no slash), ** (any depth), ? and {a,b}. Patterns without "/" match the basename.
export function globToRegex(glob) {
  let re = '';
  let depth = 0;
  const g = String(glob).replace(/\\/g, '/');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { depth++; re += '(?:'; }
    else if (c === '}' && depth) { depth--; re += ')'; }
    else if (c === ',' && depth) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

export function globMatch(glob, file) {
  const f = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
  const re = globToRegex(glob);
  return re.test(String(glob).includes('/') ? f : f.slice(f.lastIndexOf('/') + 1));
}

function runOne(hook, env, cwd) {
  return new Promise((resolve) => {
    let out = '';
    let killed = false;
    const child = spawn(hook.run, { cwd, env, shell: true, windowsHide: true, detached: !win, stdio: ['ignore', 'pipe', 'pipe'] });
    const add = (d) => { out = (out + d).slice(-20000); };
    const timer = setTimeout(() => { killed = true; killTree(child.pid); }, hook.timeout * 1000);
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.on('error', (e) => add(e.message));
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: killed ? -1 : (code ?? -1), out: killed ? `${out}\n(timed out after ${hook.timeout}s)` : out }); });
  });
}

// ctx: { stepId, title, files, status, task }. ok is false only when a blocking hook failed.
export async function runHooks(event, ctx = {}, { cwd = process.cwd(), log } = {}) {
  const hooks = loadHooks(cwd)[event] || [];
  const files = ctx.files || [];
  const failures = [];
  let ok = true;
  for (const h of hooks) {
    if (h.match && !files.some((f) => globMatch(h.match, f))) continue;
    const env = {
      ...process.env,
      ORC_EVENT: event,
      ORC_STEP_ID: String(ctx.stepId ?? ''),
      ORC_STEP_TITLE: ctx.title || '',
      ORC_FILES: files.join('\n'),
      ORC_STATUS: ctx.status || '',
      ORC_TASK: ctx.task || '',
    };
    const r = await runOne(h, env, cwd);
    const output = tail(r.out, 30, 2000);
    try { log?.(`hook ${event}: ${h.run} -> ${r.code}`); } catch { /* ignore */ }
    if (r.code !== 0) {
      failures.push({ run: h.run, code: r.code, output, blocking: h.blocking });
      if (h.blocking) ok = false;
    }
  }
  return { ok, failures };
}

// Text for a /hooks command.
export function hooksSummary(cwd) {
  const hooks = loadHooks(cwd);
  const evs = Object.keys(hooks);
  if (!evs.length) return `No hooks. Add ${path.join(ORC_DIR, 'hooks.json')} (events: ${HOOK_EVENTS.join(', ')}).`;
  const lines = [];
  for (const ev of evs) {
    lines.push(`${ev}:`);
    for (const h of hooks[ev]) {
      lines.push(`  ${h.run}${h.match ? `  [match ${h.match}]` : ''}${h.blocking ? '  [blocking]' : ''}  (${h.scope}, ${h.timeout}s)`);
    }
  }
  return lines.join('\n');
}
