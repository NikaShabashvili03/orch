// `orc ui`: a local, read-only web dashboard for the project in `cwd`.
// Workflows · Vault graph · Stats · Limits · Diffs, as tabs of one page (no framework, no CDN).
//
// Security: binds 127.0.0.1 only; a random token per run (?t= or x-orc-token) is required on
// every request, SSE included; the Host header must be loopback (DNS rebinding); no CORS headers;
// GET/HEAD only; files are read only below <project>/.orc and from <home>/usage.jsonl + limits.json.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { INDEX_HTML } from './webui/html.js';

const home = () => process.env.ORC_HOME || path.join(os.homedir(), '.orc');
const orcDir = (cwd) => path.join(cwd, '.orc');
const SHA = /^[0-9a-f]{40}$/;
const num = (v) => (Number.isFinite(+v) ? +v : 0);

function readText(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } }
function readJSON(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }

// ── pure helpers (exported for tests) ───────────────────────────────────

// Resolve `rel` below `root`; null when it would leave it (.., absolute, drive, NUL, symlink escape).
export function safeJoin(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return null;
  const clean = rel.replace(/\\/g, '/');
  if (clean.startsWith('/') || /^[a-zA-Z]:/.test(clean) || clean.split('/').includes('..')) return null;
  const abs = path.resolve(root, clean);
  const base = path.resolve(root);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  try {
    const real = fs.realpathSync(abs);
    const realBase = fs.realpathSync(base);
    if (real !== realBase && !real.startsWith(realBase + path.sep)) return null;
  } catch { /* not there yet: reading will just fail */ }
  return abs;
}

export function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const l of m[1].split(/\r?\n/)) {
    const i = l.indexOf(':');
    if (i < 1) continue;
    const key = l.slice(0, i).trim();
    let v = l.slice(i + 1).trim();
    if (v.startsWith('[') && v.endsWith(']')) { try { v = JSON.parse(v); } catch { v = v.slice(1, -1).split(',').map((x) => x.trim().replace(/^"|"$/g, '')).filter(Boolean); } }
    meta[key] = v;
  }
  return { meta, body: text.slice(m[0].length) };
}

// [[target|alias]] and [[target#heading]] → targets (without alias/heading).
export function wikilinks(text) {
  const out = [];
  const re = /\[\[([^\]\n]+?)\]\]/g;
  let m;
  while ((m = re.exec(text))) {
    const t = m[1].split('|')[0].split('#')[0].trim();
    if (t) out.push(t);
  }
  return out;
}

// notes: [{path:'Tasks/x.md', text}] → {nodes, edges}. Links resolve by full path, then by file name.
export function buildGraph(notes) {
  const byPath = new Map();
  const byName = new Map();
  for (const n of notes) {
    byPath.set(n.path.replace(/\.md$/i, '').toLowerCase(), n.path);
    const base = n.path.replace(/\.md$/i, '').split('/').pop().toLowerCase();
    if (!byName.has(base)) byName.set(base, n.path);
  }
  const nodes = [];
  const edges = [];
  const seen = new Set();
  const degree = {};
  for (const n of notes) {
    const { meta, body } = parseFrontmatter(n.text);
    const h1 = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
    const folder = n.path.includes('/') ? n.path.split('/')[0] : '';
    nodes.push({ id: n.path, title: h1 || n.path.replace(/\.md$/i, '').split('/').pop(), type: meta.type || (folder ? folder.toLowerCase() : 'note'), folder });
    for (const t of wikilinks(n.text)) {
      const key = t.replace(/\.md$/i, '').toLowerCase();
      const to = byPath.get(key) || byName.get(key.split('/').pop());
      if (!to || to === n.path) continue;
      const id = `${n.path}\0${to}`;
      if (seen.has(id)) continue;
      seen.add(id);
      edges.push({ from: n.path, to });
      degree[n.path] = (degree[n.path] || 0) + 1;
      degree[to] = (degree[to] || 0) + 1;
    }
  }
  for (const n of nodes) n.degree = degree[n.id] || 0;
  return { nodes, edges };
}

const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// usage.jsonl rows ({t, agent, model, in, out, cached, ms, ok, project}) → totals and groups.
export function aggregateStats(rows) {
  const blank = () => ({ calls: 0, failed: 0, in: 0, out: 0, cached: 0, ms: 0 });
  const add = (o, r) => { o.calls++; if (r.ok === false) o.failed++; o.in += num(r.in); o.out += num(r.out); o.cached += num(r.cached); o.ms += num(r.ms); };
  const total = blank();
  const groups = { agent: {}, model: {}, day: {} };
  for (const r of rows) {
    const t = Date.parse(r.t);
    if (!Number.isFinite(t)) continue;
    add(total, r);
    for (const [g, key] of [['agent', r.agent || '?'], ['model', r.model || '?'], ['day', dayKey(t)]]) add((groups[g][key] = groups[g][key] || blank()), r);
  }
  const list = (o, sortKey) => Object.entries(o).map(([key, v]) => ({ key, ...v })).sort((a, b) => (sortKey === 'key' ? (a.key < b.key ? -1 : 1) : b.in + b.out - (a.in + a.out)));
  return { total, agents: list(groups.agent), models: list(groups.model), days: list(groups.day, 'key') };
}

export function readUsageRows({ project, since = 0 } = {}) {
  const rows = [];
  for (const l of readText(path.join(home(), 'usage.jsonl')).split('\n')) {
    if (!l) continue;
    let r;
    try { r = JSON.parse(l); } catch { continue; }
    if (!(Date.parse(r.t) >= since)) continue;
    if (project && path.resolve(r.project || '') !== path.resolve(project)) continue;
    rows.push(r);
  }
  return rows;
}

// limits.json → one entry per agent: windows (reset passed = 0% used), limitedUntil.
export function limitsView(now = Date.now()) {
  const data = readJSON(path.join(home(), 'limits.json'), {}) || {};
  const agents = Object.entries(data).filter(([, e]) => e && typeof e === 'object').map(([agent, e]) => {
    const windows = (e.windows || []).map((w) => (Date.parse(w.resetsAt || '') <= now ? { ...w, usedPercent: 0, stale: true } : w));
    let until = Date.parse(e.limitedUntil || '') > now ? Date.parse(e.limitedUntil) : 0;
    for (const w of e.windows || []) { const r = Date.parse(w.resetsAt || ''); if (w.usedPercent >= 100 && r > now) until = Math.max(until, r); }
    return { agent, plan: e.plan || null, group: e.group || null, updated: e.updated || null, windows, limitedUntil: until ? new Date(until).toISOString() : null };
  });
  return { at: new Date(now).toISOString(), agents };
}

// state.json + vault Tasks → workflows. The current one carries the full detail.
export function currentWorkflow(state, now = Date.now()) {
  if (!state?.plan) return null;
  const steps = (state.plan.steps || []).map((s) => {
    const calls = (state.ledger || []).filter((c) => c.stepId === s.id);
    return {
      id: s.id, title: s.title, agent: s.agent, model: s.model || '', effort: s.effort || '', deps: s.deps || [], do: s.do || '',
      status: state.status?.[s.id] || 'pending', summary: state.summaries?.[s.id] || '', files: state.files?.[s.id] || s.files || [],
      learned: state.learned?.[s.id] || [], snap: state.snaps?.[s.id] || null, calls: calls.length,
    };
  });
  const ledger = state.ledger || [];
  const tokens = ledger.reduce((a, c) => a + num(c.in) + num(c.out), 0);
  const ms = ledger.reduce((a, c) => a + num(c.ms), 0);
  const failed = steps.some((s) => s.status === 'failed');
  const running = steps.some((s) => s.status === 'running');
  const status = state.finished ? 'done' : running ? 'running' : failed ? 'failed' : steps.every((s) => ['done', 'skipped'].includes(s.status)) && steps.length ? 'done' : 'stopped';
  const byAgent = {};
  for (const c of ledger) { const a = (byAgent[c.agent || '?'] = byAgent[c.agent || '?'] || { calls: 0, tokens: 0, ms: 0 }); a.calls++; a.tokens += num(c.in) + num(c.out); a.ms += num(c.ms); }
  return {
    id: 'current', current: true, task: state.task || '', summary: state.plan.summary || '', mode: state.mode || '', direct: !!state.plan.direct,
    created: state.created || null, status, steps, tokens, ms, calls: ledger.length, failedCalls: ledger.filter((c) => c.ok === false).length,
    fixRounds: ledger.filter((c) => /fix/i.test(c.role || '')).length, reviews: state.reviews || [], byAgent, base: state.base || null, now,
  };
}

// A vault Tasks/<date> <name>.md note → a past workflow (what the note keeps: plan, steps, status).
export function taskFromNote(file, text) {
  const { meta, body } = parseFrontmatter(text);
  const clean = (s) => String(s || '').replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1');
  const sec = (name) => new RegExp(`^## ${name}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm').exec(body)?.[1]?.trim() || '';
  const steps = [];
  const stepsText = sec('Steps');
  for (const blk of stepsText.split(/^### /m).slice(1)) {
    const [head, ...rest] = blk.split('\n');
    const m = /^(\S+)\s+(.*)$/.exec(head.trim()) || [];
    const field = (k) => clean(new RegExp(`^- ${k}:: (.*)$`, 'm').exec(blk)?.[1] || '');
    const agent = field('agent');
    const summary = rest.filter((l) => l && !l.startsWith('- ') && !l.startsWith('>') && !l.startsWith('**Learned**')).join(' ').trim();
    steps.push({ id: m[1] || '', title: m[2] || head, model: agent.split(' · ')[0], effort: agent.split(' · ')[1] || '', status: field('status') || 'unknown', summary, files: field('files').split(', ').filter(Boolean) });
  }
  const name = file.replace(/\.md$/, '');
  return {
    id: `task:${file}`, current: false, task: (/^> (.*)$/m.exec(body)?.[1] || '').trim(), name: /^# (.*)$/m.exec(body)?.[1] || name,
    summary: sec('Plan').replace(/^-$/, ''), mode: meta.mode || '', created: meta.date || name.slice(0, 10), status: meta.status || 'unknown',
    steps, tokens: num(meta.tokens), files: Array.isArray(meta.files) ? meta.files : [],
    reviews: sec('Review').split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2)), note: `Tasks/${file}`,
  };
}

export function listWorkflows(cwd) {
  const out = [];
  const cur = currentWorkflow(readJSON(path.join(orcDir(cwd), 'state.json')));
  if (cur) out.push(cur);
  const dir = path.join(orcDir(cwd), 'vault', 'Tasks');
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort().reverse(); } catch { /* none */ }
  for (const f of names.slice(0, 100)) out.push(taskFromNote(f, readText(path.join(dir, f))));
  return out;
}

export function vaultNotes(cwd, max = 2000) {
  const root = path.join(orcDir(cwd), 'vault');
  const out = [];
  const walk = (rel) => {
    let ents = [];
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name === '.obsidian' || e.isSymbolicLink() || out.length >= max) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.name.endsWith('.md')) out.push({ path: r, text: readText(path.join(root, r)) });
    }
  };
  walk('');
  return out;
}

// ── git (read-only) on .orc/shadow.git ──────────────────────────────────
function git(cwd, args) {
  const dir = path.join(orcDir(cwd), 'shadow.git');
  return new Promise((resolve) => {
    if (!fs.existsSync(path.join(dir, 'HEAD'))) return resolve({ ok: false, out: '' });
    execFile('git', ['--git-dir', dir, '-c', 'core.quotepath=false', ...args], { encoding: 'utf8', maxBuffer: 64e6, windowsHide: true, cwd }, (err, stdout) => resolve({ ok: !err, out: stdout || '' }));
  });
}

// Shadow commits grouped by task: a task starts at "orc: base · …" and runs to the next base.
export async function diffOverview(cwd) {
  const r = await git(cwd, ['log', '--reverse', '--format=%H%x09%ct%x09%s']);
  const commits = r.out.split('\n').filter(Boolean).map((l) => { const [sha, ct, ...s] = l.split('\t'); return { sha, time: +ct * 1000, subject: s.join('\t') }; });
  const tasks = [];
  let cur = null;
  for (const c of commits) {
    if (/^orc: base\b/.test(c.subject)) { cur = { base: c.sha, title: c.subject.replace(/^orc: base\s*·?\s*/, '') || 'task', time: c.time, commits: [] }; tasks.push(cur); }
    if (cur) cur.commits.push(c);
  }
  for (const t of tasks) {
    t.head = t.commits.at(-1).sha;
    // Steps: "before s1,s2" → "after s1,s2" (fixes and merges are shown as their own stages).
    t.stages = [];
    for (const [i, c] of t.commits.entries()) {
      const m = /^orc: before (.+)$/.exec(c.subject);
      if (m && !/^merging /.test(m[1])) {
        const after = t.commits.slice(i + 1).find((x) => x.subject === `orc: after ${m[1]}`);
        if (after) t.stages.push({ label: `step ${m[1]}`, from: c.sha, to: after.sha });
      }
      const fx = /^orc: fix (\S+) #(\d+)$/.exec(c.subject);
      if (fx) t.stages.push({ label: `fix ${fx[1]} #${fx[2]}`, from: t.commits[i - 1]?.sha || t.base, to: c.sha });
    }
    delete t.commits;
  }
  return { tasks: tasks.reverse() };
}

export async function diffFiles(cwd, from, to) {
  if (!SHA.test(from) || !SHA.test(to)) return null;
  const [ns, st] = await Promise.all([git(cwd, ['diff', '--numstat', '--no-renames', from, to]), git(cwd, ['diff', '--name-status', '--no-renames', from, to])]);
  const status = {};
  for (const l of st.out.split('\n').filter(Boolean)) { const [s, ...p] = l.split('\t'); status[p.join('\t')] = s; }
  return ns.out.split('\n').filter(Boolean).map((l) => {
    const [a, d, ...p] = l.split('\t');
    const file = p.join('\t');
    return { file, added: a === '-' ? 0 : +a, deleted: d === '-' ? 0 : +d, binary: a === '-', status: status[file] || 'M' };
  });
}

export async function diffText(cwd, from, to, file, maxChars = 200000) {
  if (!SHA.test(from) || !SHA.test(to) || typeof file !== 'string' || !file || file.includes('\0') || file.startsWith('-')) return null;
  const r = await git(cwd, ['diff', '--unified=3', '--no-renames', '--no-color', from, to, '--', file]);
  return r.out.length > maxChars ? `${r.out.slice(0, maxChars)}\n… (diff truncated)` : r.out;
}

// ── server ──────────────────────────────────────────────────────────────
function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref(); } catch { /* the URL is printed anyway */ }
}

const json = (res, code, body) => {
  const data = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(data);
};

export function startUI({ cwd = process.cwd(), port = 0, open = true } = {}) {
  cwd = path.resolve(cwd);
  const token = crypto.randomBytes(24).toString('base64url');
  const clients = new Set();
  const watchers = [];
  let timer = null;
  let boundPort = 0;

  const hostOk = (h) => { const m = /^(127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i.exec(String(h || '')); return !!m && +m[2] === boundPort; };
  const tokenOk = (url, req) => {
    const given = url.searchParams.get('t') || req.headers['x-orc-token'] || '';
    const a = Buffer.from(String(given));
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostOk(req.headers.host)) return json(res, 403, { error: 'bad host' });
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); return res.end(); }
      if (!tokenOk(url, req)) return json(res, 401, { error: 'missing or wrong token' });
      const q = url.searchParams;
      const p = url.pathname;
      if (p === '/' || p === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
          'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:" });
        return res.end(INDEX_HTML.replace('__PROJECT__', () => path.basename(cwd).replace(/[<>&"]/g, '')));
      }
      if (p === '/api/info') return json(res, 200, { project: path.basename(cwd), cwd, home: home(), version: 1 });
      if (p === '/api/workflows') return json(res, 200, { workflows: listWorkflows(cwd) });
      if (p === '/api/vault/graph') return json(res, 200, buildGraph(vaultNotes(cwd)));
      if (p === '/api/vault/note') {
        const rel = q.get('path') || '';
        const abs = rel.endsWith('.md') ? safeJoin(path.join(orcDir(cwd), 'vault'), rel) : null;
        if (!abs || !fs.existsSync(abs)) return json(res, 404, { error: 'not found' });
        return json(res, 200, { path: rel, text: readText(abs) });
      }
      if (p === '/api/vault/search') {
        const words = (q.get('q') || '').toLowerCase().split(/\s+/).filter(Boolean);
        const hits = [];
        if (words.length) {
          outer: for (const n of vaultNotes(cwd)) {
            const lines = n.text.split('\n');
            for (let i = 0; i < lines.length; i++) {
              const low = lines[i].toLowerCase();
              if (words.every((w) => low.includes(w)) || (i === 0 && words.every((w) => n.path.toLowerCase().includes(w)))) hits.push({ path: n.path, line: i + 1, text: lines[i].trim().slice(0, 240) });
              if (hits.length >= 60) break outer;
            }
          }
        }
        return json(res, 200, { hits });
      }
      if (p === '/api/stats') {
        const days = Math.min(365, Math.max(1, num(q.get('days')) || 30));
        const rows = readUsageRows({ project: q.get('scope') === 'all' ? '' : cwd, since: Date.now() - days * 86400000 });
        return json(res, 200, { scope: q.get('scope') === 'all' ? 'all' : 'project', windowDays: days, ...aggregateStats(rows) });
      }
      if (p === '/api/limits') return json(res, 200, limitsView());
      if (p === '/api/diffs') return json(res, 200, await diffOverview(cwd));
      if (p === '/api/diff/files') {
        const files = await diffFiles(cwd, q.get('from') || '', q.get('to') || '');
        return files ? json(res, 200, { files }) : json(res, 400, { error: 'bad revision' });
      }
      if (p === '/api/diff/text') {
        const text = await diffText(cwd, q.get('from') || '', q.get('to') || '', q.get('file') || '');
        return text === null ? json(res, 400, { error: 'bad request' }) : json(res, 200, { text });
      }
      if (p === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-content-type-options': 'nosniff' });
        res.write('retry: 2000\n\nevent: hello\ndata: {}\n\n');
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 20000);
        req.on('close', () => { clearInterval(ping); clients.delete(res); });
        return undefined;
      }
      return json(res, 404, { error: 'not found' });
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  });

  // Watch state files; changes are coalesced into one event per 150 ms.
  const pending = new Set();
  const emit = (kind) => {
    pending.add(kind);
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      const kinds = [...pending];
      pending.clear();
      for (const c of clients) c.write(`event: change\ndata: ${JSON.stringify({ kinds, at: Date.now() })}\n\n`);
    }, 150);
  };
  const watch = (dir, kind, { recursive = false, re = null } = {}) => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const w = fs.watch(dir, { recursive }, (_e, name) => { if (!re || !name || re.test(String(name))) emit(kind); });
      w.on('error', () => {});
      watchers.push(w);
    } catch { /* the page still works, it just does not live-update */ }
  };

  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      boundPort = server.address().port;
      const o = orcDir(cwd);
      watch(o, 'workflows', { re: /^state\.json/ });
      watch(path.join(o, 'vault'), 'vault', { recursive: true });
      watch(path.join(o, 'shadow.git'), 'diffs', { recursive: true, re: /^(HEAD|refs|logs)/ });
      watch(home(), 'usage', { re: /^(usage\.jsonl|limits\.json)$/ });
      const url = `http://127.0.0.1:${boundPort}/?t=${token}`;
      if (open) openBrowser(url);
      resolve({ url, port: boundPort, token, close });
    });
  });

  function close() {
    return new Promise((resolve) => {
      for (const w of watchers) { try { w.close(); } catch { /* closed */ } }
      if (timer) clearTimeout(timer);
      for (const c of clients) { try { c.end(); } catch { /* gone */ } }
      clients.clear();
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
  return ready;
}
