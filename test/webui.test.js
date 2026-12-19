import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startUI, safeJoin, buildGraph, wikilinks, aggregateStats, parseFrontmatter } from '../src/webui.js';
import { Vault } from '../src/vault.js';
import { Shadow } from '../src/snapshot.js';

let proj; let home; let ui; let base; let prevHome; let sha0; let sha1;

function get(p, { token = ui.token, headers = {}, raw = false } = {}) {
  const url = `${base}${p}${token === null ? '' : `${p.includes('?') ? '&' : '?'}t=${token}`}`;
  return new Promise((resolve, reject) => {
    http.get(url, { headers }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, json: () => JSON.parse(body) }));
    }).on('error', reject);
  });
}

before(async () => {
  prevHome = process.env.ORC_HOME;
  proj = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-ui-proj-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-ui-home-'));
  process.env.ORC_HOME = home;

  // shadow repo with a base commit, a step and a fix
  fs.writeFileSync(path.join(proj, 'a.js'), 'one\n');
  const sh = new Shadow(proj);
  sh.init();
  sha0 = sh.snap('orc: base · add login');
  sh.snap('orc: before s1');
  fs.writeFileSync(path.join(proj, 'a.js'), 'one\ntwo\n');
  sha1 = sh.snap('orc: after s1');

  // current state
  fs.writeFileSync(path.join(proj, '.orc', 'state.json'), JSON.stringify({
    task: 'add login', base: sha0, created: new Date().toISOString(), mode: 'normal', finished: false,
    plan: { summary: 'Login form.', steps: [{ id: 's1', title: 'Form', agent: 'gemini', model: 'gemini-4-neon-high', effort: 'high', deps: [], do: 'x' }, { id: 's2', title: 'Tests', agent: 'codex', deps: ['s1'], do: 'y' }] },
    status: { s1: 'done', s2: 'running' }, summaries: { s1: 'Added form.' }, snaps: { s1: sha0 }, files: { s1: ['a.js'] }, learned: {}, reviews: ['missing label'],
    ledger: [{ agent: 'gemini', role: 'exec', in: 1000, out: 200, ms: 4000, ok: true }, { agent: 'codex', role: 'fix', in: 500, out: 100, ms: 2000, ok: false }],
  }));

  // vault
  new Vault(proj).recordTask({
    task: 'old thing', name: 'old-thing', summary: 'Did it.', status: 'done', tokens: 99, started: new Date(2026, 11, 1, 9, 0),
    files: ['a.js'], steps: [{ id: 's1', title: 'Do', model: 'Claude Opus', status: 'done', summary: 'ok', files: ['a.js'] }],
  });

  // usage + limits
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(home, 'usage.jsonl'), [
    { t: now, agent: 'gemini', model: 'neon', in: 100, out: 50, cached: 0, ms: 1000, ok: true, project: proj },
    { t: now, agent: 'codex', model: 'luna', in: 300, out: 20, cached: 5, ms: 2000, ok: false, project: proj },
    { t: now, agent: 'claude', model: 'opus', in: 9, out: 9, cached: 0, ms: 10, ok: true, project: path.join(os.tmpdir(), 'other') },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(home, 'limits.json'), JSON.stringify({
    claude: { windows: [{ name: '5h', usedPercent: 42, resetsAt: new Date(Date.now() + 3600e3).toISOString() }, { name: 'weekly', usedPercent: 10, resetsAt: new Date(Date.now() - 1000).toISOString() }], updated: now },
  }));

  ui = await startUI({ cwd: proj, port: 0, open: false });
  base = `http://127.0.0.1:${ui.port}`;
});

after(async () => {
  await ui?.close();
  if (prevHome === undefined) delete process.env.ORC_HOME; else process.env.ORC_HOME = prevHome;
  fs.rmSync(proj, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('webui: binds loopback and serves the page only with the token', async () => {
  assert.match(ui.url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]{20,}$/);
  assert.equal((await get('/', { token: null })).status, 401);
  assert.equal((await get('/api/workflows', { token: 'nope' })).status, 401);
  assert.equal((await get('/api/events', { token: null })).status, 401);
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.body, /<canvas id="gc">/);
  assert.equal(page.headers['access-control-allow-origin'], undefined);
  // token also accepted as a header; a foreign Host (DNS rebinding) is refused
  assert.equal((await get('/api/info', { token: null, headers: { 'x-orc-token': ui.token } })).status, 200);
  assert.equal((await get('/api/info', { headers: { host: 'evil.example.com' } })).status, 403);
});

test('webui: read-only (no POST)', async () => {
  const r = await new Promise((resolve) => {
    const req = http.request(`${base}/api/workflows?t=${ui.token}`, { method: 'POST' }, (res) => { res.resume(); resolve(res.statusCode); });
    req.end();
  });
  assert.equal(r, 405);
});

test('webui: workflows = current state plus past vault tasks', async () => {
  const { workflows } = (await get('/api/workflows')).json();
  const cur = workflows[0];
  assert.equal(cur.current, true);
  assert.equal(cur.status, 'running');
  assert.equal(cur.steps.length, 2);
  assert.equal(cur.tokens, 1800);
  assert.equal(cur.fixRounds, 1);
  assert.equal(cur.failedCalls, 1);
  assert.equal(cur.byAgent.gemini.calls, 1);
  const old = workflows.find((w) => !w.current);
  assert.equal(old.status, 'done');
  assert.equal(old.tokens, 99);
  assert.equal(old.steps[0].id, 's1');
  assert.match(old.steps[0].model, /Claude Opus/);
});

test('webui: vault graph, note, search', async () => {
  const g = (await get('/api/vault/graph')).json();
  assert.ok(g.nodes.some((n) => n.id === 'Index.md'));
  assert.ok(g.edges.some((e) => e.from === 'Index.md' && e.to === 'Knowledge.md'));
  const task = g.nodes.find((n) => n.id.startsWith('Tasks/'));
  assert.equal(task.type, 'task');
  const note = (await get(`/api/vault/note?path=${encodeURIComponent(task.id)}`)).json();
  assert.match(note.text, /old thing/);
  const hits = (await get('/api/vault/search?q=old%20thing')).json().hits;
  assert.ok(hits.some((h) => h.path.startsWith('Tasks/')));
});

test('webui: stats and limits come from ORC_HOME', async () => {
  const s = (await get('/api/stats')).json();
  assert.equal(s.total.calls, 2); // this project only
  assert.equal(s.total.failed, 1);
  assert.equal(s.agents.length, 2);
  const all = (await get('/api/stats?scope=all')).json();
  assert.equal(all.total.calls, 3);
  const l = (await get('/api/limits')).json();
  const claude = l.agents.find((a) => a.agent === 'claude');
  assert.equal(claude.windows[0].usedPercent, 42);
  assert.equal(claude.windows[1].usedPercent, 0); // reset passed
  assert.equal(claude.windows[1].stale, true);
});

test('webui: diffs from the shadow repo', async () => {
  const { tasks } = (await get('/api/diffs')).json();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].title, 'add login');
  assert.equal(tasks[0].stages[0].label, 'step s1');
  const { files } = (await get(`/api/diff/files?from=${sha0}&to=${sha1}`)).json();
  assert.deepEqual(files.map((f) => [f.file, f.added, f.deleted]), [['a.js', 1, 0]]);
  const { text } = (await get(`/api/diff/text?from=${sha0}&to=${sha1}&file=a.js`)).json();
  assert.match(text, /\+two/);
  assert.equal((await get('/api/diff/files?from=--output=x&to=HEAD')).status, 400);
  assert.equal((await get(`/api/diff/text?from=${sha0}&to=${sha1}&file=--help`)).status, 400);
});

test('webui: path traversal is refused', async () => {
  for (const p of ['../state.json', '..%2Fstate.json', '..%5Cstate.json', '/etc/passwd', 'C:/Windows/win.ini', 'Index.md%00.md', '../../package.json']) {
    const r = await get(`/api/vault/note?path=${p.endsWith('.md') || p.includes('%00') ? p : `${p}.md`}`);
    assert.ok(r.status === 404, `${p} → ${r.status}`);
  }
  assert.equal((await get('/api/vault/note?path=state.json')).status, 404); // not markdown
  assert.equal((await get('/..%2f..%2fetc/passwd')).status, 404);
  assert.equal(safeJoin('/a/b', '../c'), null);
  assert.equal(safeJoin('/a/b', 'x/../../c'), null);
  assert.equal(safeJoin('/a/b', '/etc/passwd'), null);
  assert.ok(safeJoin(proj, 'a.js').endsWith('a.js'));
});

test('webui: SSE emits when the state changes', async () => {
  const events = [];
  const req = http.get(`${base}/api/events?t=${ui.token}`, (res) => {
    res.setEncoding('utf8');
    res.on('data', (d) => events.push(d));
  });
  const wait = async (re, ms = 5000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (re.test(events.join(''))) return true; await new Promise((r) => setTimeout(r, 50)); }
    return false;
  };
  assert.ok(await wait(/event: hello/), 'hello');
  const file = path.join(proj, '.orc', 'state.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  st.status.s2 = 'done';
  fs.writeFileSync(file, JSON.stringify(st));
  assert.ok(await wait(/event: change[\s\S]*workflows/), 'change event after state.json write');
  req.destroy();
});

test('webui: pure helpers', () => {
  assert.deepEqual(wikilinks('a [[X/Y|alias]] b [[Z#h]]'), ['X/Y', 'Z']);
  const g = buildGraph([{ path: 'A.md', text: '# A\n[[B]] [[Nope]]' }, { path: 'Dir/B.md', text: '---\ntype: file\n---\nhi' }]);
  assert.equal(g.edges.length, 1);
  assert.equal(g.nodes.find((n) => n.id === 'Dir/B.md').type, 'file');
  assert.equal(parseFrontmatter('---\nx: [1, 2]\n---\nbody').meta.x.length, 2);
  const a = aggregateStats([{ t: '2026-12-19T10:00:00Z', agent: 'x', model: 'm', in: 1, out: 2, ms: 3, ok: true }, { t: 'bad' }]);
  assert.equal(a.total.calls, 1);
  assert.equal(a.days.length, 1);
});
