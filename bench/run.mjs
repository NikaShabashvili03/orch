#!/usr/bin/env node
// orc benchmark: node bench/run.mjs [--tasks a,b] [--configs orc-direct,orc-orch,claude-plain] [--gemini] [--codex] [--out file]
// Spends real quota. Run `unset ANTHROPIC_API_KEY` first (also enforced for children below).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ORC = path.join(here, '..', 'bin', 'orc.js');
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : null; };
const flag = (n) => args.includes(`--${n}`);

const HAIKU = { agent: 'claude', model: 'haiku', effort: 'low' };
const base = {
  review: 'off', agents: { gemini: { enabled: false }, codex: { enabled: false } },
};
const claudeCfg = { ...base, mode: 'ultra', planner: 'claude', plannerModel: 'haiku', plannerEffort: 'low', executor: 'claude', executorModel: 'haiku', effort: 'low', solo: HAIKU };
export const CONFIGS = {
  'orc-direct': { kind: 'orc', cfg: { ...claudeCfg, run: 'direct' } },
  'orc-orch': { kind: 'orc', cfg: { ...claudeCfg, run: 'orch' } },
  'claude-plain': { kind: 'plain' },
  // optional, never run by default (--gemini / --codex)
  'orc-gemini': { kind: 'orc', optional: 'gemini', cfg: { mode: 'normal', run: 'direct', solo: { agent: 'gemini', model: 'gemini-4-neon-{effort}', effort: 'low' }, agents: { codex: { enabled: false }, claude: { enabled: false } } } },
  'orc-codex': { kind: 'orc', optional: 'codex', cfg: { mode: 'normal', run: 'direct', solo: { agent: 'codex', model: 'gpt-6-luna', effort: 'low' }, agents: { gemini: { enabled: false }, claude: { enabled: false } } } },
};

const taskNames = (opt('tasks') ? opt('tasks').split(',') : fs.readdirSync(path.join(here, 'tasks'))).filter((t) => fs.existsSync(path.join(here, 'tasks', t, 'task.txt')));
const cfgNames = opt('configs') ? opt('configs').split(',') : ['orc-direct', 'orc-orch', 'claude-plain', ...(flag('gemini') ? ['orc-gemini'] : []), ...(flag('codex') ? ['orc-codex'] : [])];

const cleanEnv = (extra = {}) => { const e = { ...process.env, ...extra }; delete e.ANTHROPIC_API_KEY; return e; };

function run(cmd, a, { cwd, env, input, timeoutMs = 600000, shell = false }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(cmd, a, { cwd, env, shell, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const to = setTimeout(() => { spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F']); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => { clearTimeout(to); resolve({ code, out, err, ms: Date.now() - t0 }); });
    p.stdin.end(input || '');
  });
}

// Label each orc call by role. triage = first side review call at low effort; fix = exec after a review;
// judge = review/judge calls; plan = planner (and plan critique).
function classify(calls) {
  let seenExec = false, seenReview = false;
  return calls.map((c, i) => {
    let r = c.role;
    if (c.role === 'review' && i === 0 && c.effort !== 'high') r = 'triage';
    else if (c.role === 'review') { r = 'judge'; seenReview = true; }
    else if (c.role === 'exec') r = seenReview && seenExec ? 'fix' : 'exec', seenExec = true;
    return { ...c, label: r };
  });
}

async function runOne(task, cname) {
  const conf = CONFIGS[cname];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `orcbench-${task}-`));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orcbench-home-'));
  fs.cpSync(path.join(here, 'tasks', task), dir, { recursive: true });
  const prompt = fs.readFileSync(path.join(dir, 'task.txt'), 'utf8').trim();
  const check = fs.readFileSync(path.join(dir, 'check'), 'utf8').trim();
  fs.rmSync(path.join(dir, 'task.txt')); fs.rmSync(path.join(dir, 'check'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['-c', 'user.name=b', '-c', 'user.email=b@b', 'add', '-A'], { cwd: dir });
  spawnSync('git', ['-c', 'user.name=b', '-c', 'user.email=b@b', 'commit', '-qm', 'base'], { cwd: dir });
  const row = { task, config: cname, dir, calls: [] };
  let answer = '';
  if (conf.kind === 'orc') {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(conf.cfg, null, 2));
    const r = await run(process.execPath, [ORC, '-p', '--verbose', '--permission-mode', 'acceptEdits', '-y', prompt], { cwd: dir, env: cleanEnv({ ORC_HOME: home }) });
    answer = r.out; row.ms = r.ms; row.exit = r.code; row.stderrTail = r.err.slice(-300);
    const uf = path.join(home, 'usage.jsonl');
    const calls = fs.existsSync(uf) ? fs.readFileSync(uf, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    // effort is not in usage.jsonl; recover triage by being the first review call
    row.calls = classify(calls.map((c) => ({ ...c, effort: c.role === 'review' && c !== calls[0] ? 'high' : 'low' })));
    row.verboseTail = r.out.split('\n').filter((l) => /Workflow|tokens/.test(l)).slice(-3);
  } else {
    const r = await run('claude', ['-p', '--model', 'haiku', '--effort', 'low', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits'], { cwd: dir, env: cleanEnv(), input: prompt, shell: true });
    row.ms = r.ms; row.exit = r.code;
    for (const l of r.out.split('\n')) {
      if (l[0] !== '{') continue;
      try {
        const ev = JSON.parse(l);
        if (ev.type === 'result') {
          const u = ev.usage || {};
          answer = ev.result || '';
          row.calls.push({ agent: 'claude', model: 'haiku', role: 'plain', label: 'plain', in: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), out: u.output_tokens || 0, cached: u.cache_read_input_tokens || 0, ms: ev.duration_ms || r.ms, ok: !ev.is_error, cost: ev.total_cost_usd, turns: ev.num_turns });
        }
      } catch { /* skip */ }
    }
    if (!row.calls.length) row.stderrTail = r.err.slice(-300);
  }
  fs.writeFileSync(path.join(dir, '.answer.txt'), answer);
  const c = await run(check, [], { cwd: dir, env: cleanEnv(), shell: true, timeoutMs: 60000 });
  row.success = c.code === 0;
  row.checkTail = (c.out + c.err).slice(-200);
  const s = (k) => row.calls.reduce((a, x) => a + (x[k] || 0), 0);
  Object.assign(row, { nCalls: row.calls.length, in: s('in'), out: s('out'), cached: s('cached'), cost: s('cost') });
  row.answerHead = answer.slice(0, 200);
  return row;
}

const date = new Date().toISOString().slice(0, 10);
const outFile = opt('out') || path.join(here, 'results', `${date}.json`);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const rows = fs.existsSync(outFile) && flag('resume') ? JSON.parse(fs.readFileSync(outFile, 'utf8')).rows : [];
const save = () => {
  fs.writeFileSync(outFile, JSON.stringify({ date, rows }, null, 2));
  fs.writeFileSync(outFile.replace(/\.json$/, '.md'), table(rows));
};

function table(rs) {
  const f = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  let md = '| task | config | ok | in+out tok | cached tok | time s | calls |\n|---|---|---|---|---|---|---|\n';
  for (const r of rs) md += `| ${r.task} | ${r.config} | ${r.success ? 'yes' : 'NO'} | ${f(r.in + r.out)} | ${f(r.cached)} | ${(r.ms / 1000).toFixed(0)} | ${r.nCalls} |\n`;
  md += '\n| config | success | avg in+out | avg cached | avg time s | avg calls |\n|---|---|---|---|---|---|\n';
  for (const c of [...new Set(rs.map((r) => r.config))]) {
    const g = rs.filter((r) => r.config === c), n = g.length, avg = (k) => g.reduce((a, r) => a + k(r), 0) / n;
    md += `| ${c} | ${g.filter((r) => r.success).length}/${n} | ${f(Math.round(avg((r) => r.in + r.out)))} | ${f(Math.round(avg((r) => r.cached)))} | ${avg((r) => r.ms / 1000).toFixed(0)} | ${avg((r) => r.nCalls).toFixed(1)} |\n`;
  }
  const by = {};
  for (const r of rs) for (const c of r.calls) { const k = `${r.config}/${c.label}`; (by[k] ||= { n: 0, io: 0, cached: 0, ms: 0 }); by[k].n++; by[k].io += c.in + c.out; by[k].cached += c.cached; by[k].ms += c.ms; }
  md += '\n| config/role | calls | in+out | cached | ms |\n|---|---|---|---|---|\n';
  for (const [k, v] of Object.entries(by)) md += `| ${k} | ${v.n} | ${f(v.io)} | ${f(v.cached)} | ${v.ms} |\n`;
  return md;
}

for (const t of taskNames) for (const c of cfgNames) {
  if (rows.some((r) => r.task === t && r.config === c)) continue;
  if (CONFIGS[c].optional && !flag(CONFIGS[c].optional)) continue;
  process.stderr.write(`run ${t} × ${c} ... `);
  const r = await runOne(t, c);
  rows.push(r); save();
  process.stderr.write(`${r.success ? 'ok' : 'FAIL'} ${r.in + r.out}+${r.cached}c tok ${(r.ms / 1000).toFixed(0)}s ${r.nCalls} calls\n`);
}
save();
console.log(table(rows));
