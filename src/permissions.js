// Permission rules, like Claude Code's allow/deny. Auto mode asks nothing, so these are hard
// guardrails: <project>/.orc/permissions.json merged with <home>/permissions.json over DEFAULTS.
//   deny.files    never read or change (secrets)
//   deny.edit     may read, never change
//   deny.commands never run (glob: * any text, ? one char; matched per shell segment)
//   allow.*       switches a deny entry off (same text) or carves an exception out of it
// Each CLI enforces what it can natively (agentArgs); orc stops the agent on a denied live
// activity (checkActivity) and puts protected files back after each step (checkChanges,
// restoreFiles, guardSnapshot/guardRestore).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ORC_DIR } from './config.js';
import { globMatch } from './extend.js';
import { Shadow } from './snapshot.js';

export const DEFAULTS = {
  deny: {
    files: ['.env', '.env.local', '.env.*.local', '.env.development', '.env.production', '.env.staging',
      '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
      '.npmrc', '.pypirc', '.netrc'],
    edit: ['.git/**', '.orc/permissions.json'],
    commands: ['rm -rf /', 'rm -rf /*', 'rm -fr /', 'rm -fr /*', 'rm -rf ~', 'rm -rf ~/', 'rm -rf ~/*',
      'rm -rf $HOME', 'rm -rf $HOME/*', 'rm -rf .', 'rm -rf ./', 'rm -rf ..', 'rm -rf *--no-preserve-root*',
      'git push --force*', 'git push -f*', 'git push * --force*', 'git push * -f', 'git push * -f *',
      'format ?:*', 'Format-Volume*', 'diskpart*', 'mkfs*', 'dd * of=/dev/*',
      'rd /s /q ?:\\', 'rmdir /s /q ?:\\', 'del /s /q ?:\\*', 'Remove-Item -Recurse -Force ?:\\', 'Remove-Item ?:\\ -Recurse*',
      '*DROP DATABASE*', 'shutdown*', 'Stop-Computer*', 'Restart-Computer*', ':(){ :|:& };:'],
  },
  allow: { files: [], commands: [] },
};

const homeDir = () => process.env.ORC_HOME || path.join(os.homedir(), ORC_DIR);
const arr = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
const normFile = (f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/(?!\/)/, '');
const normCmd = (c) => String(c || '').replace(/\s+/g, ' ').trim();
const key = (s) => s.toLowerCase();
const uniq = (list) => [...new Map(list.map((x) => [key(x), x])).values()];

// --- loading ---

function readRules(file) {
  if (!fs.existsSync(file)) return { data: null };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return { data: data && typeof data === 'object' ? data : {} };
  } catch (e) {
    return { data: null, error: `${file}: ${e.message}` };
  }
}

// Defaults < home < project. Lists add up; an allow entry equal to a deny entry removes it,
// any other allow entry is an exception checked at match time. "defaults": false drops DEFAULTS.
export function loadPermissions(cwd = process.cwd()) {
  const files = [path.join(homeDir(), 'permissions.json'), path.join(cwd, ORC_DIR, 'permissions.json')];
  const layers = [];
  const sources = [];
  const errors = [];
  let useDefaults = true;
  for (const f of files) {
    const { data, error } = readRules(f);
    if (error) errors.push(error);
    if (!data) continue;
    sources.push(f);
    if (data.defaults === false) useDefaults = false;
    layers.push(data);
  }
  if (useDefaults) layers.unshift(DEFAULTS);
  const pick = (side, k) => uniq(layers.flatMap((l) => arr(l?.[side]?.[k])));
  const allow = { files: pick('allow', 'files').map(normFile), commands: pick('allow', 'commands').map(normCmd) };
  const off = (list, allowList) => {
    const a = new Set(allowList.map(key));
    return list.filter((x) => !a.has(key(x)));
  };
  const deny = {
    files: off(pick('deny', 'files').map(normFile), allow.files),
    edit: off(pick('deny', 'edit').map(normFile), allow.files),
    commands: off(pick('deny', 'commands').map(normCmd), allow.commands),
  };
  const defaults = new Set(useDefaults ? [...DEFAULTS.deny.files, ...DEFAULTS.deny.edit, ...DEFAULTS.deny.commands].map(key) : []);
  return { deny, allow, sources, errors, defaults };
}

// --- matching ---

const fileHit = (pats, f) => pats.find((p) => globMatch(p, f));

// The rule that forbids this access to `file` (project-relative or absolute), or null.
export function fileRule(rules, file, { write = false, cwd } = {}) {
  let f = String(file || '');
  if (cwd && path.isAbsolute(f)) {
    const r = path.relative(cwd, f);
    if (r && !r.startsWith('..') && !path.isAbsolute(r)) f = r;
  }
  f = normFile(f);
  if (!f || fileHit(rules.allow.files, f)) return null;
  const s = fileHit(rules.deny.files, f);
  if (s) return `deny.files: ${s}`;
  const e = write && fileHit(rules.deny.edit, f);
  return e ? `deny.edit: ${e}` : null;
}

function cmdRegex(p) {
  let re = '';
  for (const c of normCmd(p)) re += c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${re}$`, 'i');
}

const unquote = (s) => s.trim().replace(/^(['"])([\s\S]*)\1$/, '$2').trim();

// A command line and the pieces worth checking on their own: shell wrappers removed, split
// on && || ; | and newlines, sudo dropped.
export function commandParts(cmd) {
  const out = new Set();
  const add = (s) => {
    s = normCmd(s);
    if (!s) return;
    out.add(s);
    const inner = s.match(/^(?:\S*[\\/])?(?:powershell|pwsh)(?:\.exe)?\s+(?:-\w+\s+)*?-(?:Command|c)\s+([\s\S]+)$/i)
      || s.match(/^(?:\S*[\\/])?(?:ba|z)?sh(?:\.exe)?\s+-l?c\s+([\s\S]+)$/i)
      || s.match(/^(?:\S*[\\/])?cmd(?:\.exe)?\s+\/[cC]\s+([\s\S]+)$/);
    if (inner) add(unquote(inner[1]));
    const sudo = s.match(/^sudo\s+(?:-\S+\s+)*([\s\S]+)$/);
    if (sudo) add(sudo[1]);
  };
  const whole = normCmd(cmd);
  add(whole);
  for (const seg of String(cmd || '').split(/&&|\|\||[;|\n]/)) add(seg);
  for (const s of [...out]) if (/^(['"]).*\1$/.test(s)) add(unquote(s));
  return [...out];
}

// The rule that forbids this command line, or null.
export function commandRule(rules, cmd) {
  for (const part of commandParts(cmd)) {
    if (rules.allow.commands.some((p) => cmdRegex(p).test(part))) continue;
    const hit = rules.deny.commands.find((p) => cmdRegex(p).test(part));
    if (hit) return `deny.commands: ${hit}`;
  }
  return null;
}

// Words of a command that look like file paths (for `cat .env`, `type secrets\x`, `> .env`).
function commandFiles(cmd) {
  return String(cmd || '').split(/[\s<>|;&()=,]+/).map((t) => t.replace(/^['"]|['"]$/g, ''))
    .filter((t) => t && !/^-/.test(t) && !/[*?$`]/.test(t) && /[\w.]/.test(t));
}

const WRITE_TOOL = /write|edit|replace|create|delete|remove|move|rename|patch|notebook/i;
const READ_TOOL = /read|view|cat\b|open/i;

// activity: '$ <command>' for shells, '<Tool> <path>' for file tools (codex: 'edit a, b').
// Truncated activities (ending in …) still match patterns that end in *.
export function checkActivity(rules, activity, cwd) {
  const a = String(activity || '').replace(/…$/, '').trim();
  if (!a) return { blocked: false, rule: null };
  if (a.startsWith('$ ')) {
    const cmd = a.slice(2);
    const rule = commandRule(rules, cmd);
    if (rule) return { blocked: true, rule, target: cmd };
    for (const f of commandFiles(cmd)) {
      const r = fileRule({ ...rules, deny: { ...rules.deny, edit: [] } }, f, { cwd });
      if (r) return { blocked: true, rule: r, target: f };
    }
    return { blocked: false, rule: null };
  }
  const sp = a.indexOf(' ');
  if (sp < 0) return { blocked: false, rule: null };
  const tool = a.slice(0, sp);
  const write = WRITE_TOOL.test(tool);
  if (!write && !READ_TOOL.test(tool)) return { blocked: false, rule: null };
  const targets = /^edit$/.test(tool) ? a.slice(sp + 1).split(/,\s*/) : [a.slice(sp + 1)];
  for (const t of targets) {
    const rule = fileRule(rules, t.trim(), { write, cwd });
    if (rule) return { blocked: true, rule, target: t.trim() };
  }
  return { blocked: false, rule: null };
}

// Changed files (project-relative, e.g. from Shadow.changed) that break deny.files/deny.edit.
export function checkChanges(rules, files) {
  return (files || []).filter((f) => fileRule(rules, f, { write: true }));
}

// --- full activities from raw events (the adapters' strings are cut at 60 chars) ---

function relTo(p, cwd) {
  if (!p || typeof p !== 'string') return '';
  if (!cwd) return p;
  const r = path.relative(cwd, p);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : p;
}
const unwrap = (c) => String(c || '').replace(/^.*?(?:-Command|-lc)\s+(['"])([\s\S]*)\1\s*$/, '$2');

// Same format as the adapters' parse(), uncut; several per event when a message has many tools.
export function eventActivities(agent, ev, cwd) {
  const out = [];
  if (!ev || typeof ev !== 'object') return out;
  if (agent === 'claude' && ev.type === 'assistant') {
    for (const b of ev.message?.content || []) {
      if (b.type !== 'tool_use') continue;
      const i = b.input || {};
      out.push(b.name === 'Bash' ? `$ ${i.command || ''}` : `${b.name} ${relTo(i.file_path || i.notebook_path || i.path || '', cwd)}`);
    }
  } else if (agent === 'codex') {
    const it = ev.item || {};
    if (ev.type === 'item.started' && it.type === 'command_execution') out.push(`$ ${unwrap(it.command)}`);
    if ((ev.type === 'item.started' || ev.type === 'item.completed') && it.type === 'file_change') {
      out.push(`edit ${(it.changes || []).map((c) => relTo(c.path, cwd)).join(', ')}`);
    }
  } else if ((agent === 'gemini' || agent === 'agy') && ev.event === 'step_update') {
    const u = ev.step_update || {};
    if (u.step_type === 'tool' && u.state === 'ACTIVE') {
      const p = u.tool_info?.parameters || {};
      if (p.CommandLine) out.push(`$ ${p.CommandLine}`);
      else out.push(`${u.tool_name} ${relTo(p.Path || p.AbsolutePath || p.TargetFile || p.File || p.DirectoryPath || '', cwd)}`);
    }
  }
  return out.filter((s) => s.trim().length > 2);
}

// --- native enforcement per CLI ---

// "a{b,c}" -> ["ab", "ac"]: Claude's and codex's matchers have no braces.
export function expandBraces(p) {
  const m = String(p).match(/^(.*?)\{([^{}]*)\}(.*)$/);
  if (!m) return [p];
  return m[2].split(',').flatMap((alt) => expandBraces(`${m[1]}${alt}${m[3]}`));
}

const isGlob = (p) => /[*?[{]/.test(p);
// A sample string an allow pattern matches; if a deny pattern matches it too, a native deny
// would also block the allowed thing (natives have no exceptions), so it is left to orc.
const sample = (p) => p.replace(/\*\*\/?/g, 'x/').replace(/[*?]/g, 'x').replace(/\{([^,}]*)[^}]*\}/g, '$1');
const shadowsFile = (rules, p) => rules.allow.files.some((a) => globMatch(p, sample(a)));
const shadowsCmd = (rules, p) => rules.allow.commands.some((a) => cmdRegex(p).test(normCmd(sample(a))));

const SKIP_DIRS = new Set(['node_modules', '.git', 'shadow.git', 'worktrees', 'dist', 'build', '.next', 'target',
  '__pycache__', '.venv', 'venv', 'coverage', '.cache']);

// Project files matching any of `pats` (relative, forward slashes). Bounded walk.
export function findFiles(cwd, pats, { max = 20000 } = {}) {
  const out = [];
  if (!pats.length) return out;
  let seen = 0;
  const walk = (dir, rel) => {
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (++seen > max) return;
      const r = rel ? `${rel}/${it.name}` : it.name;
      if (it.isDirectory()) {
        if (SKIP_DIRS.has(it.name)) continue;
        walk(path.join(dir, it.name), r);
      } else if (it.isFile() && pats.some((p) => globMatch(p, r))) out.push(r);
    }
  };
  walk(cwd, '');
  return out;
}

const fwd = (p) => p.replace(/\\/g, '/');
const GLOB_DEPTH = 12;

// Extra CLI args so the agent's own CLI refuses denied files and commands.
// role: plan | exec | review; opts.perm: the permission mode; opts.cwd: needed by agy.
//   claude: --disallowedTools Read(p) Edit(p) Write(p) Bash(cmd) (verified headless, auto too)
//   codex:  a permission profile; "deny" globs block read and write in its sandbox (verified)
//   agy:    --settings {"permissions":{"deny":[...]}}: absolute files/dirs, exact commands (verified)
export function agentArgs(agent, rules, role = 'exec', { perm = 'default', cwd = process.cwd() } = {}) {
  if (!rules) return [];
  const write = role === 'exec' && perm !== 'plan';
  const secret = rules.deny.files.filter((p) => !shadowsFile(rules, p)).flatMap(expandBraces);
  const ro = rules.deny.edit.filter((p) => !shadowsFile(rules, p)).flatMap(expandBraces);
  const cmds = rules.deny.commands.filter((p) => !shadowsCmd(rules, p));

  if (agent === 'claude') {
    const list = [
      ...secret.flatMap((p) => [`Read(${p})`, `Edit(${p})`, `Write(${p})`]),
      ...ro.flatMap((p) => [`Edit(${p})`, `Write(${p})`]),
      // Claude's Bash rules know only *; backslashes and parentheses would confuse its parser.
      ...cmds.filter((c) => !/[\\()]/.test(c)).map((c) => `Bash(${c.replace(/\?/g, '*')})`),
    ];
    return list.length ? ['--disallowedTools', ...list] : [];
  }

  if (agent === 'codex') {
    // Paths are relative to each workspace root. Globs may only deny; a literal path may be
    // made read-only. Must go before the trailing "-" (stdin prompt).
    const q = (s) => JSON.stringify(s);
    const entries = [`"."=${q(write ? 'write' : 'read')}`];
    for (const p of secret) entries.push(`${q(p.includes('/') ? p : `**/${p}`)}="deny"`);
    for (const p of ro) {
      const lit = p.replace(/\/\*\*$/, '');
      if (!isGlob(lit)) entries.push(`${q(lit)}="read"`);
    }
    // Outside macOS, codex expands deny globs before start and wants a depth cap for "**".
    return ['-c', 'default_permissions="orc"', '-c',
      `permissions.orc.filesystem={glob_scan_max_depth=${GLOB_DEPTH}, ":root"="read", ":workspace_roots"={${entries.join(', ')}}}`];
  }

  if (agent === 'gemini' || agent === 'agy') {
    // agy matches absolute paths (a dir covers what is under it) and exact command lines only.
    const root = fwd(path.resolve(cwd));
    const abs = (r) => `${root}/${r}`;
    const paths = (pats) => {
      const out = new Set();
      for (const p of pats) {
        const dir = p.match(/^([^*?[{]+)\/\*\*$/);
        if (dir) out.add(abs(dir[1]));
        else if (!isGlob(p)) out.add(abs(p)); // ".env": the root copy, even before it exists
      }
      for (const f of findFiles(cwd, pats)) out.add(abs(f));
      return [...out];
    };
    const deny = [
      ...paths(secret).flatMap((p) => [`read_file(${p})`, `write_file(${p})`]),
      ...paths(ro).map((p) => `write_file(${p})`),
      ...cmds.filter((c) => !/[*?]/.test(c)).map((c) => `command(${c})`),
    ];
    return deny.length ? ['--settings', JSON.stringify({ permissions: { deny } })] : [];
  }
  return [];
}

// --- putting files back ---

const inside = (cwd, f) => {
  const full = path.resolve(cwd, f);
  const r = path.relative(path.resolve(cwd), full);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? full : null;
};

// Put `files` back as they were in shadow commit `sha`; files absent there are deleted.
export function restoreFiles(cwd, sha, files) {
  const shadow = new Shadow(cwd);
  const res = { restored: [], deleted: [], failed: [] };
  for (const raw of files || []) {
    const f = normFile(raw);
    const full = f && inside(cwd, f);
    if (!full) { res.failed.push(raw); continue; }
    const there = shadow.git(['cat-file', '-e', `${sha}:${f}`]).status === 0;
    if (there) {
      const r = shadow.git(['--literal-pathspecs', 'checkout', sha, '--', f]);
      (r.status === 0 ? res.restored : res.failed).push(f);
    } else {
      try {
        fs.rmSync(full, { force: true });
        shadow.git(['--literal-pathspecs', 'rm', '-q', '--cached', '--ignore-unmatch', '--', f]);
        res.deleted.push(f);
      } catch { res.failed.push(f); }
    }
  }
  return res;
}

// Protected files are often .gitignored, so the shadow never sees them. Keep their bytes in
// memory before a step and put them back after it.
const GUARD_MAX = 5e6;
export function guardSnapshot(cwd, rules) {
  const pats = [...rules.deny.files, ...rules.deny.edit];
  const snap = new Map();
  for (const f of findFiles(cwd, pats)) {
    if (!fileRule(rules, f, { write: true })) continue;
    try {
      const full = path.join(cwd, f);
      snap.set(f, fs.statSync(full).size <= GUARD_MAX ? fs.readFileSync(full) : null);
    } catch { /* vanished */ }
  }
  return snap;
}

export function guardRestore(cwd, rules, snap) {
  const res = { restored: [], deleted: [], failed: [] };
  const now = new Set(findFiles(cwd, [...rules.deny.files, ...rules.deny.edit]).filter((f) => fileRule(rules, f, { write: true })));
  for (const [f, buf] of snap || []) {
    const full = path.join(cwd, f);
    let cur = null;
    try { cur = fs.readFileSync(full); } catch { /* deleted */ }
    if (buf === null) continue; // too big to keep
    if (cur && cur.equals(buf)) continue;
    try {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, buf);
      res.restored.push(f);
    } catch { res.failed.push(f); }
  }
  for (const f of now) {
    if (snap?.has(f)) continue;
    try { fs.rmSync(path.join(cwd, f), { force: true }); res.deleted.push(f); } catch { res.failed.push(f); }
  }
  return res;
}

// --- text ---

const list = (xs, defaults, n = 0) => {
  const shown = n && xs.length > n ? [...xs.slice(0, n), `… +${xs.length - n}`] : xs;
  return shown.map((x) => (defaults?.has(key(x)) ? x : `${x} *`)).join(', ') || '(none)';
};

// Lines for /permissions. Entries marked * come from a permissions.json, the rest are defaults.
export function rulesSummary(rules) {
  const d = rules.defaults;
  const lines = [
    `Permission rules: defaults${rules.sources.length ? ` + ${rules.sources.join(' + ')}` : ''}`,
    `  deny files (no read, no change): ${list(rules.deny.files, d)}`,
    `  deny edit (read-only): ${list(rules.deny.edit, d)}`,
    `  deny commands: ${list(rules.deny.commands, d)}`,
  ];
  if (rules.allow.files.length) lines.push(`  allow files: ${rules.allow.files.join(', ')}`);
  if (rules.allow.commands.length) lines.push(`  allow commands: ${rules.allow.commands.join(', ')}`);
  for (const e of rules.errors) lines.push(`  ! ignored, invalid JSON: ${e}`);
  lines.push('  (* = from a permissions.json; edit .orc/permissions.json, "allow" switches a rule off)');
  lines.push('  enforced by: claude --disallowedTools · codex sandbox profile (files) · agy deny list (files, exact commands)');
  lines.push('  and by orc everywhere: a denied action stops the agent; protected files are put back after each step');
  return lines;
}

// One short line for agent prompts.
export function promptNote(rules) {
  const cap = (xs, n) => (xs.length > n ? `${xs.slice(0, n).join(', ')}, …` : xs.join(', '));
  const parts = [];
  if (rules.deny.files.length) parts.push(`never read or change ${cap(rules.deny.files, 10)}`);
  if (rules.deny.edit.length) parts.push(`never change ${cap(rules.deny.edit, 5)}`);
  if (rules.deny.commands.length) parts.push(`never run ${cap(rules.deny.commands.filter((c) => !/[^\x20-\x7e]|:\(\)/.test(c)), 8)}`);
  return parts.length ? `Protected (orc stops you and undoes it): ${parts.join('; ')}.` : '';
}
