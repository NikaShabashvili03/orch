// Subscription limits: what each agent CLI reports about its quota, when an agent is
// rate-limited (so the engine can fall back to another one), and a local call log for
// /usage and /stats. Everything lives in <ORC_HOME or ~/.orc>/limits.json and usage.jsonl.
//
// Where the numbers come from (probed 2026-12-19):
// - agy:    `agy usage --json` → command.data.groups[].buckets[] {window:'5h'|'weekly',
//           remaining_fraction, reset_time}. Its stream events carry no quota info.
// - claude: stream-json emits {type:'rate_limit_event', rate_limit_info:{status, resetsAt,
//           rateLimitType, unifiedWindows:{seven_day:{utilization, resetsAt, status}}}};
//           `claude -p /usage` prints the /usage text without a model call.
// - codex:  `codex exec --json` has no rate limits; `codex app-server` answers the JSON-RPC
//           call account/rateLimits/read with {primary, secondary:{usedPercent,
//           windowDurationMins, resetsAt}}.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { runStream, childEnv, killTree } from './proc.js';
import { k, fmtTok, fmtDur, agentColor } from './ui.js';
import { modelLabel } from './models.js';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const FAMILY = { gemini: 'Gemini', codex: 'ChatGPT', claude: 'Claude' };

const home = () => process.env.ORC_HOME || path.join(os.homedir(), '.orc');
const limitsFile = () => path.join(home(), 'limits.json');
const usageFile = () => path.join(home(), 'usage.jsonl');

// ── limits.json: {agent: {windows: [{name, usedPercent, resetsAt}], updated, limitedUntil?}}
// Re-read when another orc process changed the file.
let cache = { file: '', mtime: 0, data: {} };
function load() {
  const file = limitsFile();
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { /* none yet */ }
  if (cache.file !== file || cache.mtime !== mtime) {
    let data = {};
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* missing or broken */ }
    cache = { file, mtime, data };
  }
  return cache.data;
}
function save() {
  try {
    fs.mkdirSync(home(), { recursive: true });
    fs.writeFileSync(cache.file, `${JSON.stringify(cache.data, null, 1)}\n`);
    cache.mtime = fs.statSync(cache.file).mtimeMs;
  } catch { /* limits are a help, never a blocker */ }
}
const entry = (agent) => {
  const d = load();
  return (d[agent] = d[agent] || { windows: [], updated: null });
};

const iso = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const t = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const pct = (v) => Math.max(0, Math.min(100, Math.round(v * 10) / 10));

// Merge windows by name, so a weekly-only event keeps the 5h window seen earlier.
function setWindows(agent, windows, extra = {}) {
  const e = entry(agent);
  for (const w of windows) {
    if (!w?.name || !Number.isFinite(w.usedPercent)) continue;
    const i = e.windows.findIndex((x) => x.name === w.name);
    const win = { name: w.name, usedPercent: pct(w.usedPercent), resetsAt: w.resetsAt || null };
    if (i >= 0) e.windows[i] = win; else e.windows.push(win);
  }
  Object.assign(e, extra, { updated: new Date().toISOString() });
  save();
}

const CLAUDE_WINDOW = { five_hour: '5h', seven_day: 'weekly', seven_day_opus: 'weekly Opus', seven_day_sonnet: 'weekly Sonnet' };
const claudeWindowName = (key) => CLAUDE_WINDOW[key] || String(key).replace(/^seven_day_?/, 'weekly ').replace(/_/g, ' ').trim();
const utilPct = (u) => (u <= 1 ? u * 100 : u); // claude sends 0.23 for 23%
export function windowName(mins) {
  if (mins === 300) return '5h';
  if (mins === 1440) return 'daily';
  if (mins === 10080) return 'weekly';
  return mins % 1440 === 0 ? `${mins / 1440}d` : `${Math.round(mins / 60)}h`;
}

// codex rate limits, either snake_case (rollout token_count) or camelCase (app-server).
function codexWindows(rl) {
  const outW = [];
  for (const key of ['primary', 'secondary']) {
    const w = rl?.[key];
    if (!w) continue;
    const used = w.usedPercent ?? w.used_percent;
    const mins = w.windowDurationMins ?? w.window_minutes ?? w.windowMinutes;
    const reset = w.resetsAt ?? w.resets_at ?? (w.resets_in_seconds !== undefined ? Date.now() / 1000 + w.resets_in_seconds : null);
    if (Number.isFinite(used)) outW.push({ name: mins ? windowName(mins) : key, usedPercent: used, resetsAt: iso(reset) });
  }
  return outW;
}

// Called with every parsed stream event of an agent call.
export function observe(agent, ev) {
  if (!ev || typeof ev !== 'object') return;
  try {
    if (ev.type === 'rate_limit_event' && ev.rate_limit_info) {
      const info = ev.rate_limit_info;
      const wins = Object.entries(info.unifiedWindows || {}).filter(([, w]) => Number.isFinite(w?.utilization))
        .map(([key, w]) => ({ name: claudeWindowName(key), usedPercent: utilPct(w.utilization), resetsAt: iso(w.resetsAt) }));
      if (!wins.length && info.rateLimitType && Number.isFinite(info.utilization)) {
        wins.push({ name: claudeWindowName(info.rateLimitType), usedPercent: utilPct(info.utilization), resetsAt: iso(info.resetsAt) });
      }
      setWindows(agent, wins);
      if (info.status === 'rejected') markLimited(agent, iso(info.resetsAt));
      return;
    }
    const rl = ev.rate_limits || ev.rateLimits || ev.msg?.rate_limits || ev.payload?.rate_limits || ev.params?.rateLimits;
    if (rl && (rl.primary || rl.secondary)) { setWindows(agent, codexWindows(rl)); return; }
    // Failures inside the stream: claude result, codex error/turn.failed, agy result.
    let fail = '';
    if (ev.type === 'result' && ev.is_error) fail = String(ev.result || ev.subtype || '');
    else if (ev.type === 'turn.failed') fail = ev.error?.message || '';
    else if (ev.type === 'error') fail = ev.message || '';
    else if (ev.event === 'result' && ev.result && ev.result.status !== 'SUCCESS') fail = `${ev.result.status} ${JSON.stringify(ev.result.error || '')}`;
    if (fail) {
      const r = isLimitError(agent, fail);
      if (r.limited) markLimited(agent, r.resetsAt);
    }
  } catch { /* never break a run over bookkeeping */ }
}

// ── classify failures ───────────────────────────────────────────────────
const LIMIT_RE = [
  /usage limit/i, // codex "You've hit your usage limit", claude "Claude AI usage limit reached"
  /hit your (?:\w+ )?limit/i, // claude "You've hit your limit · resets 3pm"
  /\b(?:5-hour|five[- ]hour|weekly|daily|session|opus|sonnet) limit (?:reached|hit|exceeded)/i,
  /\blimit (?:reached|exceeded)\b/i,
  /rate[ _-]?limit(?:ed|_error|_exceeded| exceeded| reached)/i, /rate_limit_error/i,
  /too many requests/i,
  /(?:status|error|code|http)[\s:="']{1,4}429\b|\b429\b\W{0,4}(?:too many|rate|quota|resource)/i,
  /quota(?: has been| was)? (?:exceeded|exhausted|reached)/i, /exceeded (?:your |the )?(?:current |daily |weekly )?quota/i,
  /RESOURCE_EXHAUSTED/i, /QUOTA_EXHAUSTED/i, /exhausted (?:your |the )?(?:capacity|quota)/i,
  /insufficient_quota/i, /usage_limit_reached/i, /out of (?:extra )?usage/i, /credit balance is too low/i,
];

export function isLimitError(agent, text) {
  const s = String(text || '');
  if (!s || !LIMIT_RE.some((re) => re.test(s))) return { limited: false };
  const resetsAt = parseReset(s);
  return resetsAt ? { limited: true, resetsAt } : { limited: true };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// Minutes the zone is ahead of UTC at instant t (Intl, no dependencies).
function tzOffset(t, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return (Date.UTC(+p.year, p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(t / 1000) * 1000) / 60000;
}
// A wall-clock time (y, mo, d, h, mi) in zone tz, or in local time without one.
function wallTime(y, mo, d, h, mi, tz) {
  if (tz) {
    try {
      const guess = Date.UTC(y, mo, d, h, mi);
      const t = guess - tzOffset(guess, tz) * 60000;
      return t - (tzOffset(t, tz) - tzOffset(guess, tz)) * 60000; // DST edge
    } catch { /* unknown zone: local time */ }
  }
  return new Date(y, mo, d, h, mi).getTime();
}
function todayIn(now, tz) {
  if (tz) {
    try {
      const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric' })
        .formatToParts(now).map((x) => [x.type, x.value]));
      return [+p.year, p.month - 1, +p.day];
    } catch { /* local */ }
  }
  return [now.getFullYear(), now.getMonth(), now.getDate()];
}

// When a limit resets, from the shapes the CLIs print. ISO string or null.
export function parseReset(text, now = new Date()) {
  const s = String(text || '');
  let m = s.match(/\|(\d{10})\b/) || s.match(/resets?_?at"?\s*[:=]\s*"?(\d{10,13})\b/i);
  if (m) return iso(+m[1]);
  m = s.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/);
  if (m) return iso(m[0]);
  m = s.match(/\b(?:in|after)\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[,\s]*(?:and\s+)?)+)/i);
  if (m) {
    let ms = 0;
    for (const [, n, u] of m[1].matchAll(/(\d+)\s*([a-z]+)/gi)) {
      const unit = u.toLowerCase();
      ms += +n * (unit.startsWith('d') ? DAY : unit.startsWith('h') ? HOUR : unit.startsWith('m') ? 60000 : 1000);
    }
    if (ms) return new Date(now.getTime() + ms).toISOString();
  }
  // "resets 3pm (Europe/Berlin)", "resets Dec 24, 10am (Asia/Tbilisi)", "try again at Dec 19th, 2026 3:00 PM"
  m = s.match(/(?:resets?|try again at|until|available at|again at)\s+(?:at\s+)?(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(?:(\d{4}),?\s*)?)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+\/[A-Za-z_/+-]+|UTC)\))?/i);
  if (m && (m[6] || m[5])) {
    const [, mon, day, year, hh, mm, ap, tz] = m;
    let h = +hh % (ap ? 12 : 24);
    if (ap && ap.toLowerCase() === 'pm') h += 12;
    const mo = mon ? MONTHS.indexOf(mon.toLowerCase()) : -1;
    if (mon && mo < 0) return null;
    const [ty, tmo, td] = todayIn(now, tz);
    let t = wallTime(year ? +year : ty, mo >= 0 ? mo : tmo, mo >= 0 ? +day : td, h, +(mm || 0), tz);
    if (!Number.isFinite(t)) return null;
    if (mo < 0 && t <= now.getTime()) t += DAY; // a bare time already past today: tomorrow
    else if (mo >= 0 && !year && t < now.getTime() - DAY) t = wallTime(ty + 1, mo, +day, h, +(mm || 0), tz);
    return new Date(t).toISOString();
  }
  return null;
}

// ── limited state ───────────────────────────────────────────────────────
// Without a known reset, an existing later mark (e.g. from the stream) is kept.
export function markLimited(agent, resetsAt) {
  const t = Date.parse(resetsAt || '');
  const known = Number.isFinite(t) && t > Date.now();
  const prev = Date.parse(entry(agent).limitedUntil || '');
  if (!known && prev > Date.now()) return entry(agent).limitedUntil;
  const until = known ? new Date(t) : new Date(Date.now() + HOUR);
  entry(agent).limitedUntil = until.toISOString();
  save();
  return until.toISOString();
}
export function clearLimited(agent) {
  const e = load()[agent];
  if (e?.limitedUntil) { delete e.limitedUntil; save(); }
}
// Until when the agent is limited (ISO), or null: a marked failure, or a window at 100%.
export function limitedUntil(agent) {
  const e = load()[agent];
  if (!e) return null;
  const now = Date.now();
  let until = Date.parse(e.limitedUntil || '') > now ? Date.parse(e.limitedUntil) : 0;
  for (const w of e.windows || []) {
    const r = Date.parse(w.resetsAt || '');
    if (w.usedPercent >= 100 && r > now) until = Math.max(until, r);
  }
  return until ? new Date(until).toISOString() : null;
}
export const limitedNow = (agent) => !!limitedUntil(agent);

// Windows with their reset passed read as 0% used. Shortest window first.
const ORDER = ['5h', 'daily', 'weekly'];
const rank = (n) => { const i = ORDER.findIndex((o) => n === o || n.startsWith(`${o} `)); return i < 0 ? ORDER.length : i; };
function currentWindows(e) {
  const now = Date.now();
  return (e?.windows || []).map((w) => (Date.parse(w.resetsAt || '') <= now ? { ...w, usedPercent: 0, stale: true } : w))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.length - b.name.length);
}
const maxUsed = (agent) => Math.max(0, ...currentWindows(load()[agent]).map((w) => w.usedPercent));

// Another agent to hand a limited agent's work to: not limited, least used first.
export function fallbackAgent(failed, candidates) {
  const ok = (candidates || []).filter((a) => a !== failed && !limitedNow(a));
  return ok.sort((a, b) => maxUsed(a) - maxUsed(b))[0] || null;
}

// ── usage.jsonl ─────────────────────────────────────────────────────────
export function recordCall({ agent, model, role, usage = {}, ms = 0, ok = true, project = '' } = {}) {
  const line = { t: new Date().toISOString(), agent, model: model || '', role: role || '', in: usage.in || 0, out: usage.out || 0, cached: usage.cached || 0, ms: ms || 0, ok: !!ok, project: project || '' };
  try {
    fs.mkdirSync(home(), { recursive: true });
    fs.appendFileSync(usageFile(), `${JSON.stringify(line)}\n`);
  } catch { /* bookkeeping only */ }
  if (ok && agent) clearLimited(agent); // a call that worked proves the agent is usable
}

export function readCalls({ since = 0, project } = {}) {
  let text = '';
  try { text = fs.readFileSync(usageFile(), 'utf8'); } catch { return []; }
  const rows = [];
  for (const l of text.split('\n')) {
    if (!l) continue;
    let r;
    try { r = JSON.parse(l); } catch { continue; }
    const t = Date.parse(r.t);
    if (!(t >= since)) continue;
    if (project && path.resolve(r.project || '') !== path.resolve(project)) continue;
    rows.push({ ...r, time: t });
  }
  return rows;
}

const startOfDay = (t = Date.now()) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
function sum(rows) {
  const s = { calls: 0, in: 0, out: 0, cached: 0, ms: 0, fails: 0 };
  for (const r of rows) {
    s.calls++; s.in += r.in || 0; s.out += r.out || 0; s.cached += r.cached || 0; s.ms += r.ms || 0;
    if (!r.ok) s.fails++;
  }
  return s;
}

// ── live data from the CLIs ─────────────────────────────────────────────
// Each returns windows (and extras) or throws; usageReport skips what fails.
export function parseAgyUsage(text) {
  const j = JSON.parse(String(text).trim().split('\n').find((l) => l.startsWith('{')) || '{}');
  const groups = j.command?.data?.groups || [];
  const g = groups.find((x) => /gemini/i.test(x.name)) || groups[0];
  if (!g) return null;
  return {
    group: g.name,
    windows: (g.buckets || []).filter((b) => Number.isFinite(b.remaining_fraction)).map((b) => ({
      name: b.window || (/five|5/i.test(b.name) ? '5h' : /week/i.test(b.name) ? 'weekly' : b.id),
      usedPercent: (1 - b.remaining_fraction) * 100, resetsAt: iso(b.reset_time),
    })),
  };
}

export function parseClaudeUsage(text, now = new Date()) {
  const windows = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*Current (session|week)(?:\s*\(([^)]+)\))?\s*:\s*(\d+(?:\.\d+)?)%\s*used(.*)$/i);
    if (!m) continue;
    const name = m[1].toLowerCase() === 'session' ? '5h' : !m[2] || /all models/i.test(m[2]) ? 'weekly' : `weekly ${m[2]}`;
    windows.push({ name, usedPercent: +m[3], resetsAt: parseReset(m[4], now) });
  }
  return windows.length ? { windows } : null;
}

export function parseCodexLimits(result) {
  const rl = result?.rateLimits || result?.rateLimitsByLimitId?.codex;
  if (!rl) return null;
  return { windows: codexWindows(rl), plan: rl.planType || null, limited: !!rl.rateLimitReachedType || result.ordinaryUsageAllowed === false };
}

const lines = async (bin, args, { env, cwd, timeoutMs }) => {
  const outL = [];
  const r = await runStream({ cmd: bin, args, cwd, env, timeoutMs, onLine: (l) => outL.push(l) });
  if (r.killed) throw new Error(r.killed);
  return outL.join('\n');
};

// Launch an npm .cmd shim's real target (as proc.js does) with stdin kept open.
function launch(file) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    try {
      const src = fs.readFileSync(file, 'utf8');
      for (const m of src.matchAll(/"%~?dp0%?\\([^"]+?\.(?:js|cjs|mjs|exe))"/gi)) {
        const target = path.join(path.dirname(file), m[1]);
        if (/(^|\\)node\.exe$/i.test(m[1]) || !fs.existsSync(target)) continue;
        return /\.exe$/i.test(target) ? { cmd: target, pre: [] } : { cmd: process.execPath, pre: [target] };
      }
    } catch { /* fall through */ }
    return { cmd: file, pre: [], shell: true };
  }
  return { cmd: file, pre: [] };
}

// codex app-server exits on stdin EOF before answering, so this keeps stdin open.
function codexRateLimits(bin, { env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const { cmd, pre, shell } = launch(bin);
    let child;
    try {
      child = spawn(cmd, [...pre, 'app-server'], { env, cwd: os.tmpdir(), shell: !!shell, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) { reject(e); return; }
    let buf = '';
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killTree(child.pid);
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('timeout')), timeoutMs);
    child.on('error', (e) => finish(e));
    child.on('close', () => finish(new Error('codex app-server closed')));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(l); } catch { continue; }
        if (msg.id === 2) finish(msg.error ? new Error(msg.error.message || 'rpc error') : null, msg.result);
      }
    });
    child.stdin.on('error', () => {});
    for (const o of [
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'orc', title: 'orc', version: '0' } } },
      { method: 'initialized' },
      { id: 2, method: 'account/rateLimits/read' },
    ]) child.stdin.write(`${JSON.stringify(o)}\n`);
  });
}

const LIVE = {
  async gemini(bin, o) { return parseAgyUsage(await lines(bin, ['usage', '--json'], o)); },
  async codex(bin, o) { return parseCodexLimits(await codexRateLimits(bin, o)); },
  // /usage is answered locally (model "<synthetic>", 0 tokens). Slash commands must stay on.
  async claude(bin, o) {
    const text = await lines(bin, ['-p', '/usage', '--output-format', 'json', '--no-session-persistence',
      '--setting-sources', 'project,local', '--strict-mcp-config'], o);
    const j = JSON.parse(text.split('\n').find((l) => l.startsWith('{')) || '{}');
    return parseClaudeUsage(j.result || '');
  },
};

// opts: { binFor(name, cfg), available(cfg) | [names], live = true, timeoutMs = 30000 }
export async function usageReport(cfg, { binFor, available, live = true, timeoutMs = 30000 } = {}) {
  const names = typeof available === 'function' ? available(cfg)
    : Array.isArray(available) ? available
      : Object.keys(cfg?.agents || {}).filter((n) => cfg.agents[n]?.enabled !== false);
  const sources = {};
  if (live) {
    await Promise.all(names.map(async (n) => {
      try {
        const bin = binFor?.(n, cfg);
        if (!bin || !LIVE[n]) return;
        const env = childEnv({ apiKey: !!cfg?.agents?.[n]?.useApiKey });
        const r = await LIVE[n](bin, { env, cwd: os.tmpdir(), timeoutMs });
        if (!r) return;
        const extra = {};
        if (r.plan) extra.plan = r.plan;
        if (r.group) extra.group = r.group;
        setWindows(n, r.windows || [], extra);
        if (r.limited) markLimited(n, (r.windows || []).filter((w) => w.usedPercent >= 100).map((w) => w.resetsAt).sort().at(-1));
        sources[n] = 'live';
      } catch { /* skip this part */ }
    }));
  }
  const now = Date.now();
  const calls = readCalls({ since: Math.min(now - 7 * DAY, startOfDay(now)) });
  const tok = (n, since) => sum(calls.filter((r) => r.agent === n && r.time >= since));
  const data = load();
  return {
    at: new Date(now).toISOString(),
    agents: names.map((n) => {
      const e = data[n] || {};
      const model = cfg?.agents?.[n]?.model || '';
      let label = FAMILY[n] || n;
      try { label = modelLabel(n, model); } catch { /* keep the family */ }
      return {
        agent: n, family: FAMILY[n] || n, label, plan: e.plan || null, group: e.group || null,
        windows: currentWindows(e),
        source: sources[n] || (e.updated ? 'cached' : null), updated: e.updated || null,
        limitedUntil: limitedUntil(n),
        tokens: { h5: tok(n, now - 5 * HOUR), today: tok(n, startOfDay(now)), week: tok(n, now - 7 * DAY) },
      };
    }),
  };
}

// ── rendering ───────────────────────────────────────────────────────────
export function fmtIn(ms) {
  if (!(ms > 0)) return 'now';
  const m = Math.round(ms / 60000);
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
const clockAt = (t) => {
  const d = new Date(t);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return t - Date.now() > 20 * HOUR ? `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${hm}` : hm;
};
const shade = (p) => (p >= 90 ? k.red : p >= 70 ? k.yellow : k.green);
function bar(p, w) {
  const n = Math.max(0, Math.min(w, Math.round((p / 100) * w)));
  return shade(p)('█'.repeat(n)) + k.gray('░'.repeat(w - n));
}
const ago = (iso_) => { const t = Date.parse(iso_ || ''); return Number.isFinite(t) ? `${fmtIn(Date.now() - t)} ago` : ''; };

// /usage: every agent's limits, like Claude Code's /usage.
export function usageLines(report, cols = 80) {
  const out = [];
  const w = Math.max(10, Math.min(30, cols - 46));
  const now = Date.now();
  for (const a of report?.agents || []) {
    const head = `${agentColor(a.agent, k.bold(a.family))} ${k.gray(`· ${a.label}${a.plan ? ` · ${a.plan} plan` : ''}`)}`;
    const src = a.source === 'live' ? k.gray('live') : a.updated ? k.gray(`seen ${ago(a.updated)}`) : '';
    out.push(`${head}${src ? `  ${src}` : ''}`);
    if (a.limitedUntil) {
      const t = Date.parse(a.limitedUntil);
      out.push(`  ${k.red(`⚠ limited until ${clockAt(t)}`)} ${k.gray(`(in ${fmtIn(t - now)}) · work goes to another agent`)}`);
    }
    const nameW = Math.max(6, ...a.windows.map((x) => x.name.length));
    if (!a.windows.length) out.push(k.gray('  no limit data yet · it appears after the first call'));
    for (const x of a.windows) {
      const r = Date.parse(x.resetsAt || '');
      const reset = Number.isFinite(r) ? (r > now ? ` · resets in ${fmtIn(r - now)}` : ' · reset') : '';
      out.push(`  ${x.name.padEnd(nameW)}  ${bar(x.usedPercent, w)} ${shade(x.usedPercent)(`${Math.round(x.usedPercent)}% used`)}${k.gray(reset)}`);
    }
    const t = a.tokens || {};
    const tt = (s) => fmtTok((s?.in || 0) + (s?.out || 0));
    out.push(`  ${'tokens'.padEnd(nameW)}  ${k.gray(`5h ${tt(t.h5)} · today ${tt(t.today)} · week ${tt(t.week)}  (orc calls${t.week?.cached ? ` · ${fmtTok(t.week.cached)} cached this week` : ''})`)}`);
    out.push('');
  }
  if (!out.length) out.push(k.gray('No agents enabled.'));
  else out.pop();
  return out;
}

// Footer hint: the most used window over all agents, e.g. "Claude 82% · 5h". '' below min.
export function limitHint(agents, { min = 50 } = {}) {
  const data = load();
  let best = null;
  for (const n of agents || Object.keys(data)) {
    const until = limitedUntil(n);
    if (until) return `${FAMILY[n] || n} limited · ${fmtIn(Date.parse(until) - Date.now())}`;
    for (const x of currentWindows(data[n])) {
      if (!best || x.usedPercent > best.p) best = { n, p: x.usedPercent, name: x.name };
    }
  }
  return best && best.p >= min ? `${FAMILY[best.n] || best.n} ${Math.round(best.p)}% · ${best.name}` : '';
}

const SPARK = '▁▂▃▄▅▆▇█';
export const sparkline = (vals) => {
  const max = Math.max(0, ...vals);
  return vals.map((v) => (max && v ? SPARK[Math.min(7, Math.max(0, Math.ceil((v / max) * 8) - 1))] : ' ')).join('');
};
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const modelName = (agent, model) => {
  if (!model || model === 'default') return `${FAMILY[agent] || agent} (default)`;
  try { return modelLabel(agent, model); } catch { return model; }
};

// /stats: calls, tokens, time and failures per day and per model, from usage.jsonl.
export function statsLines({ days = 7, project } = {}, cols = 80) {
  const now = Date.now();
  const since = startOfDay(now - (days - 1) * DAY);
  const rows = readCalls({ since, project });
  const all = sum(rows);
  const out = [];
  const dayList = [];
  for (let t = since; t <= now; t += DAY) dayList.push(dayKey(t));
  const byDay = new Map(dayList.map((d) => [d, []]));
  for (const r of rows) byDay.get(dayKey(r.time))?.push(r);
  const dayTok = dayList.map((d) => { const s = sum(byDay.get(d)); return s.in + s.out; });
  out.push(`${k.bold(`Stats · last ${days} day${days === 1 ? '' : 's'}`)}${project ? k.gray(` · ${path.basename(project)}`) : ''}  ${k.cyan(sparkline(dayTok))}`);
  out.push(k.gray(`${all.calls} calls · ${fmtTok(all.in + all.out)} tokens (${fmtTok(all.cached)} cached) · ${fmtDur(all.ms)}${all.fails ? ` · ${all.fails} failed` : ''}`));
  if (!rows.length) { out.push(k.gray('No agent calls recorded yet.')); return out; }
  out.push('');
  const bw = Math.max(6, Math.min(24, cols - 56));
  const maxTok = Math.max(1, ...dayTok);
  for (const [i, d] of dayList.entries()) {
    const s = sum(byDay.get(d));
    const n = Math.round((dayTok[i] / maxTok) * bw);
    const label = new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    out.push(`  ${label.padEnd(12)} ${k.cyan('█'.repeat(n))}${' '.repeat(bw - n)} ${String(s.calls).padStart(4)} calls ${fmtTok(s.in + s.out).padStart(6)} tok ${fmtDur(s.ms).padStart(8)}${s.fails ? k.red(` ${s.fails} failed`) : ''}`);
  }
  out.push('');
  const byModel = new Map();
  for (const r of rows) {
    const key = `${r.agent}\u0000${modelName(r.agent, r.model)}`;
    if (!byModel.has(key)) byModel.set(key, []);
    byModel.get(key).push(r);
  }
  const list = [...byModel.entries()].map(([key, rs]) => { const [agent, name] = key.split('\u0000'); return { agent, name, s: sum(rs) }; })
    .sort((a, b) => (b.s.in + b.s.out) - (a.s.in + a.s.out));
  const nw = Math.max(5, Math.min(26, Math.max(...list.map((x) => x.name.length))));
  out.push(k.gray(`  ${'model'.padEnd(nw)} ${'calls'.padStart(5)} ${'in'.padStart(7)} ${'out'.padStart(7)} ${'cached'.padStart(7)} ${'time'.padStart(8)} ${'fail'.padStart(4)}`));
  for (const { agent, name, s } of list) {
    const nm = name.length > nw ? `${name.slice(0, nw - 1)}…` : name.padEnd(nw);
    out.push(`  ${agentColor(agent, nm)} ${String(s.calls).padStart(5)} ${fmtTok(s.in).padStart(7)} ${fmtTok(s.out).padStart(7)} ${fmtTok(s.cached).padStart(7)} ${fmtDur(s.ms).padStart(8)} ${(s.fails ? k.red : k.gray)(String(s.fails).padStart(4))}`);
  }
  return out;
}
