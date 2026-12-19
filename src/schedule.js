// Recurring orc tasks: Windows Task Scheduler (schtasks), cron on Linux, launchd on macOS (best effort).
// Every job is "orc-<name>". A job has a small wrapper (.cmd/.sh) that calls this file's runner,
// which reads <name>.json and spawns `node <orc>/bin/orc.js -p <task> ...` with an argument array,
// so quotes, % and Georgian text in the task never meet a shell.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const win = process.platform === 'win32';
const mac = process.platform === 'darwin';
const SELF = fileURLToPath(import.meta.url);
const ORC_JS = path.resolve(path.dirname(SELF), '..', 'bin', 'orc.js');
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const SCHTASK_DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

const home = () => process.env.ORC_HOME || path.join(os.homedir(), '.orc');
export const dir = () => path.join(home(), 'schedules');
export const taskName = (name) => `orc-${name}`;
const validName = (n) => /^[A-Za-z0-9][\w-]{0,40}$/.test(String(n || ''));

// 'daily 03:00' | 'hourly' | 'weekly mon 09:00' | 'every 30m' | 'every 2h'
export function parseWhen(when) {
  const s = String(when || '').trim().toLowerCase();
  let m;
  const time = (t) => {
    const x = String(t).match(/^(\d{1,2}):(\d{2})$/);
    if (!x || +x[1] > 23 || +x[2] > 59) throw new Error(`bad time "${t}" (use HH:MM)`);
    return { h: +x[1], m: +x[2], text: `${String(x[1]).padStart(2, '0')}:${x[2]}` };
  };
  if (s === 'hourly') return { kind: 'hourly', every: 60, cron: '0 * * * *' };
  if ((m = s.match(/^daily(?:\s+(\S+))?$/))) {
    const t = time(m[1] || '09:00');
    return { kind: 'daily', time: t.text, cron: `${t.m} ${t.h} * * *`, h: t.h, m: t.m };
  }
  if ((m = s.match(/^weekly\s+([a-z]{3})[a-z]*(?:\s+(\S+))?$/))) {
    const day = DAYS.indexOf(m[1]);
    if (day < 0) throw new Error(`bad weekday "${m[1]}"`);
    const t = time(m[2] || '09:00');
    return { kind: 'weekly', day, time: t.text, cron: `${t.m} ${t.h} * * ${day}`, h: t.h, m: t.m };
  }
  if ((m = s.match(/^every\s+(\d+)\s*([mh])$/))) {
    const n = +m[1];
    const mins = m[2] === 'h' ? n * 60 : n;
    if (n < 1 || mins > 1439) throw new Error('interval must be 1 minute .. 23h59m');
    const cron = m[2] === 'h' ? `0 */${n} * * *` : `*/${n} * * * *`;
    return { kind: 'every', unit: m[2], n, every: mins, cron };
  }
  throw new Error(`cannot read "${when}" (daily HH:MM | hourly | weekly mon HH:MM | every 30m)`);
}

// schtasks /create arguments for a parsed `when`
export function schtasksArgs(name, when, wrapper) {
  const w = typeof when === 'string' ? parseWhen(when) : when;
  const a = ['/create', '/tn', taskName(name), '/tr', `"${wrapper}"`];
  if (w.kind === 'hourly') a.push('/sc', 'HOURLY');
  else if (w.kind === 'daily') a.push('/sc', 'DAILY', '/st', w.time);
  else if (w.kind === 'weekly') a.push('/sc', 'WEEKLY', '/d', SCHTASK_DAYS[w.day], '/st', w.time);
  else if (w.unit === 'h') a.push('/sc', 'HOURLY', '/mo', String(w.n));
  else a.push('/sc', 'MINUTE', '/mo', String(w.n));
  a.push('/f');
  return a;
}

// The wrapper only starts the runner in this file; the task text lives in <name>.json.
export function wrapperText(jsonFile, platform = process.platform) {
  if (platform === 'win32') {
    return `@echo off\r\nchcp 65001 >nul\r\n"${process.execPath}" "${SELF}" --run "${jsonFile}"\r\n`;
  }
  return `#!/bin/sh\n'${process.execPath}' '${SELF}' --run '${jsonFile}'\n`;
}

const files = (name) => {
  const d = dir();
  return { json: path.join(d, `${name}.json`), wrap: path.join(d, `${name}${win ? '.cmd' : '.sh'}`), log: path.join(d, `${name}.log`) };
};

// Called by the wrapper: run one job and append the result to its log.
export function runJob(jsonFile) {
  const job = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
  const log = jsonFile.replace(/\.json$/, '.log');
  const argv = job.run || [ORC_JS, '-p', job.task, '--permission-mode', job.mode || 'auto', '--output-format', 'json'];
  const r = spawnSync(process.execPath, argv, { cwd: job.cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 });
  const stamp = new Date().toISOString();
  fs.appendFileSync(log, `--- ${stamp} exit=${r.status}\n${r.stdout || ''}${r.stderr ? `\n[stderr] ${r.stderr}` : ''}\n`);
  return r.status ?? 1;
}

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, ...opts });

function cronLines() {
  const r = run('crontab', ['-l']);
  return r.status === 0 ? r.stdout.split('\n').filter((l) => l !== '') : [];
}
function setCron(lines) { run('crontab', ['-'], { input: `${lines.join('\n')}\n` }); }
const plistPath = (name) => path.join(os.homedir(), 'Library', 'LaunchAgents', `com.orc.${name}.plist`);

function plist(name, w, wrap) {
  const sched = w.every ? `<key>StartInterval</key><integer>${w.every * 60}</integer>`
    : w.kind === 'hourly' ? '<key>StartInterval</key><integer>3600</integer>'
    : `<key>StartCalendarInterval</key><dict>${w.kind === 'weekly' ? `<key>Weekday</key><integer>${w.day}</integer>` : ''}<key>Hour</key><integer>${w.h}</integer><key>Minute</key><integer>${w.m}</integer></dict>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>com.orc.${name}</string><key>ProgramArguments</key><array><string>/bin/sh</string><string>${wrap}</string></array>${sched}</dict></plist>\n`;
}

// run (test hook): [script, ...args] for node, replaces the orc call, e.g. ['-e', '1'].
export function addSchedule({ name, when, task, cwd = process.cwd(), mode = 'auto', run: runArgv } = {}) {
  if (!validName(name)) throw new Error('name: letters, digits, - and _ only');
  if (!task && !runArgv) throw new Error('task is required');
  const w = parseWhen(when);
  const f = files(name);
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(f.json, JSON.stringify({ name, when, task, cwd, mode, run: runArgv, created: new Date().toISOString() }, null, 2));
  fs.writeFileSync(f.wrap, wrapperText(f.json), 'utf8');
  if (!win) fs.chmodSync(f.wrap, 0o755);
  let r;
  if (win) {
    r = run('schtasks', schtasksArgs(name, w, f.wrap));
  } else if (mac) {
    fs.mkdirSync(path.dirname(plistPath(name)), { recursive: true });
    fs.writeFileSync(plistPath(name), plist(name, w, f.wrap));
    r = run('launchctl', ['load', plistPath(name)]);
  } else {
    const tag = `# ${taskName(name)}`;
    setCron([...cronLines().filter((l) => !l.endsWith(tag)), `${w.cron} '${f.wrap}' ${tag}`]);
    r = { status: 0 };
  }
  if (r.status !== 0) throw new Error(`scheduler refused: ${(r.stderr || r.stdout || '').trim()}`);
  return { name: taskName(name), when: w, wrapper: f.wrap, log: f.log };
}

function winState() {
  const r = run('schtasks', ['/query', '/fo', 'CSV', '/nh']);
  const map = new Map();
  for (const line of (r.stdout || '').split(/\r?\n/)) {
    const c = line.match(/"([^"]*)"/g)?.map((x) => x.slice(1, -1));
    if (c && /^\\orc-/.test(c[0])) map.set(c[0].slice(1), { next: c[1], status: c[2] });
  }
  return map;
}

export function listSchedules() {
  const d = dir();
  if (!fs.existsSync(d)) return [];
  const st = win ? winState() : new Map();
  return fs.readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'));
      const s = st.get(taskName(j.name));
      return { name: j.name, when: j.when, task: j.task, cwd: j.cwd, registered: win ? !!s : undefined, next: s?.next, status: s?.status };
    } catch { return null; }
  }).filter(Boolean);
}

export function removeSchedule(name) {
  if (!validName(name)) throw new Error('bad name');
  const f = files(name);
  let r = { status: 0 };
  if (win) r = run('schtasks', ['/delete', '/tn', taskName(name), '/f']);
  else if (mac) { run('launchctl', ['unload', plistPath(name)]); fs.rmSync(plistPath(name), { force: true }); }
  else { const tag = `# ${taskName(name)}`; setCron(cronLines().filter((l) => !l.endsWith(tag))); }
  const had = fs.existsSync(f.json);
  fs.rmSync(f.json, { force: true });
  fs.rmSync(f.wrap, { force: true });
  if (r.status !== 0 && !had) throw new Error(`no schedule "${name}"`);
  return { removed: true, name: taskName(name) };
}

// Start it now (log gets the result). Windows: through the scheduler; elsewhere: directly.
export function runNow(name) {
  if (!validName(name)) throw new Error('bad name');
  const f = files(name);
  if (!fs.existsSync(f.json)) throw new Error(`no schedule "${name}"`);
  if (win) {
    const r = run('schtasks', ['/run', '/tn', taskName(name)]);
    if (r.status !== 0) throw new Error((r.stderr || r.stdout).trim());
    return { started: true, log: f.log };
  }
  return { started: true, log: f.log, exit: runJob(f.json) };
}

if (process.argv[2] === '--run' && process.argv[3] && path.resolve(process.argv[1]) === SELF) {
  process.exit(runJob(process.argv[3]));
}
