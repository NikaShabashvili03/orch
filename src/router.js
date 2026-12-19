// Smart model router: classify a step, learn from past runs (usage.jsonl + vault Tasks
// notes), and recommend the agent/model that did best on that kind of step.
// History key: agent + model label + kind. Pure data in, data out; no agent calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { catalog, modelLabel } from './models.js';
import { limitedNow } from './limits.js';

const DAY = 24 * 3600 * 1000;
const MIN_RUNS = 3;
const GOOD = 0.8;
const home = () => process.env.ORC_HOME || path.join(os.homedir(), '.orc');

// ── classification ──────────────────────────────────────────────────────
const EXT = {
  frontend: /\.(?:css|scss|sass|less|html?|vue|svelte|jsx|tsx|astro)$/i,
  tests: /(?:\.(?:test|spec)\.\w+$|(?:^|\/)(?:tests?|__tests__|e2e|spec)\/)/i,
  docs: /\.(?:md|mdx|rst|txt|adoc)$|(?:^|\/)docs?\//i,
  config: /(?:^|\/)(?:package(?:-lock)?\.json|tsconfig[^/]*\.json|\.[\w.]*rc[\w.]*|\.env[\w.]*|dockerfile|docker-compose[^/]*|makefile|[\w.-]*config\.\w+|\.github\/.*)$|\.(?:ya?ml|toml|ini|cfg|lock)$/i,
  backend: /\.(?:py|go|rs|java|kt|rb|php|cs|sql|prisma|graphql|proto|c|cpp|h|ex|exs)$|(?:^|\/)(?:api|server|routes?|controllers?|models?|services?|db|migrations?)\//i,
};
const KW = [
  ['tests', /\b(?:tests?|specs?|unit tests?|coverage|e2e|mock|fixtures?|assert)\b/i],
  ['debug', /\b(?:bug|fix(?:es|ing)?|debug|crash|error|broken|regression|fails?|failing|exception|stack ?trace)\b/i],
  ['refactor', /\b(?:refactor|clean ?up|rename|simplif\w*|dedupe|restructure|extract|reorgani[sz]e|tidy)\b/i],
  ['docs', /\b(?:docs?|documentation|readme|changelog|comments?|jsdoc|guide)\b/i],
  ['config', /\b(?:config(?:uration)?|settings|dependenc\w+|package\.json|ci|pipeline|docker|eslint|build script|env(?:ironment)? vars?)\b/i],
  ['frontend', /\b(?:ui|ux|css|style[sd]?|layout|component|button|modal|page|responsive|animation|html|react|vue|svelte|tailwind|theme|design|frontend|front-end)\b/i],
  ['backend', /\b(?:api|endpoint|server|database|db|sql|query|migration|schema|auth\w*|route|controller|backend|back-end|middleware|cli|parser|engine)\b/i],
];

const norm = (f) => String(f || '').replace(/\\/g, '/');

export function classifyStep(step = {}) {
  const files = (step.files || []).map(norm);
  const text = `${step.title || ''} ${step.do || ''}`;
  const score = {};
  const add = (kind, n) => { score[kind] = (score[kind] || 0) + n; };
  for (const f of files) {
    if (EXT.tests.test(f)) add('tests', 3);
    else if (EXT.docs.test(f)) add('docs', 3);
    else if (EXT.config.test(f)) add('config', 3);
    else if (EXT.frontend.test(f)) add('frontend', 3);
    else if (EXT.backend.test(f)) add('backend', 3);
    else if (/\.(?:m?js|cjs|ts)$/.test(f)) add('backend', 1);
  }
  // Title keywords weigh more than the long "do" text.
  for (const [kind, re] of KW) {
    if (re.test(step.title || '')) add(kind, 2);
    if (re.test(text)) add(kind, 1);
  }
  const best = Object.entries(score).sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= 2 ? best[0] : 'other';
}

const EFFORT_SIZE = { low: 0, medium: 1, high: 2, xhigh: 3, max: 3 };
export function size(step = {}) {
  let n = EFFORT_SIZE[step.effort] ?? 1;
  const files = (step.files || []).length;
  const len = String(step.do || '').length;
  n += files >= 6 ? 2 : files >= 3 ? 1 : 0;
  n += len > 900 ? 2 : len > 350 ? 1 : 0;
  return n <= 1 ? 'small' : n <= 3 ? 'medium' : 'large';
}

// ── history ─────────────────────────────────────────────────────────────
const agentOfModel = (m) => {
  const s = String(m || '').toLowerCase();
  if (/gemini|neon|carbon|helium|hydrogen/.test(s)) return 'gemini';
  if (/gpt|codex|luna|o\d/.test(s)) return 'codex';
  if (/claude|opus|sonnet|haiku/.test(s)) return 'claude';
  return '';
}
const label = (agent, model) => { try { return modelLabel(agent, model || ''); } catch { return model || agent; } };
const jsonList = (s) => { try { return JSON.parse(`[${s}]`); } catch { return []; } };

// Steps of one Tasks note: [{model, status, files}]
function parseTask(txt) {
  const steps = [];
  for (const blk of txt.split(/^### /m).slice(1)) {
    const a = blk.match(/^- agent:: (?:\[\[Agents\/[^\]|]*\|([^\]]*)\]\]|(\S[^\n·]*))/m);
    const model = (a?.[1] || a?.[2] || '').trim();
    const status = blk.match(/^- status:: (\w+)/m)?.[1] || '';
    if (!model || model === '-' || !['done', 'failed', 'blocked'].includes(status)) continue;
    const files = [...blk.matchAll(/\[\[Files\/[^\]|]*\|([^\]]*)\]\]/g)].map((m) => m[1]);
    const title = blk.split('\n')[0] || '';
    steps.push({ model, status, files, title });
  }
  return steps;
}

function vaultSteps(dir, since) {
  const out = [];
  const tdir = path.join(dir, 'Tasks');
  let names = [];
  try { names = fs.readdirSync(tdir).filter((f) => f.endsWith('.md')); } catch { return out; }
  for (const f of names) {
    const date = Date.parse(f.slice(0, 10));
    if (Number.isFinite(date) && date < since) continue;
    let txt = '';
    try { txt = fs.readFileSync(path.join(tdir, f), 'utf8'); } catch { continue; }
    out.push(...parseTask(txt));
  }
  return out;
}

// Returns { stats: Map, get(agent, model, kind), best... } as a plain object:
// { 'agent|label|kind': {agent, model, kind, runs, ok, failRate, avgMs, avgTokens} }
export function loadHistory({ home: h = home(), cwd = process.cwd(), days = 30 } = {}) {
  const since = Date.now() - days * DAY;
  const acc = {};
  const bump = (agent, model, kind, ok, ms, tokens) => {
    const key = `${agent}|${model}|${kind}`;
    const e = acc[key] || (acc[key] = { agent, model, kind, runs: 0, ok: 0, ms: 0, tokens: 0, timed: 0 });
    e.runs++;
    if (ok) e.ok++;
    if (ms || tokens) { e.ms += ms || 0; e.tokens += tokens || 0; e.timed++; }
  };
  // usage.jsonl: success and cost per model (kind '*' = any)
  try {
    for (const l of fs.readFileSync(path.join(h, 'usage.jsonl'), 'utf8').split('\n')) {
      if (!l) continue;
      let r;
      try { r = JSON.parse(l); } catch { continue; }
      if (r.role && r.role !== 'exec') continue;
      if (!(Date.parse(r.t) >= since) || !r.agent) continue;
      bump(r.agent, label(r.agent, r.model), '*', !!r.ok, r.ms, (r.in || 0) + (r.out || 0));
    }
  } catch { /* no usage yet */ }
  // vault notes: kind-specific success from step status
  const vaults = [path.join(cwd, '.orc', 'vault')];
  for (const v of vaults) {
    for (const s of vaultSteps(v, since)) {
      const agent = agentOfModel(s.model);
      if (!agent) continue;
      bump(agent, label(agent, s.model), classifyStep({ title: s.title, files: s.files }), s.status === 'done', 0, 0);
    }
  }
  const out = {};
  for (const [key, e] of Object.entries(acc)) {
    out[key] = { agent: e.agent, model: e.model, kind: e.kind, runs: e.runs, ok: e.ok,
      failRate: e.runs ? 1 - e.ok / e.runs : 0, avgMs: e.timed ? e.ms / e.timed : 0, avgTokens: e.timed ? e.tokens / e.timed : 0 };
  }
  return out;
}

// Cost of a model from its overall (kind '*') stats.
const costOf = (history, agent, model) => history[`${agent}|${model}|*`]?.avgTokens || 0;

// ── recommend ───────────────────────────────────────────────────────────
const teamAgents = (team) => (team || []).map((t) => (typeof t === 'string' ? t : t.agent)).filter(Boolean);

function usedMax(limits, agent) {
  const ws = limits?.[agent]?.windows || [];
  const now = Date.now();
  return Math.max(0, ...ws.filter((w) => !(Date.parse(w.resetsAt || '') <= now)).map((w) => w.usedPercent || 0));
}

export function recommend(step, { team, cfg, history = {}, limits } = {}) {
  const keep = { agent: step.agent, model: step.model, effort: step.effort, reason: 'planner choice' };
  const agents = teamAgents(team);
  if (!agents.length) return keep;
  const kind = classifyStep(step);
  const sz = size(step);
  const isLimited = (a) => { try { return limitedNow(a); } catch { return false; } };
  const cands = Object.values(history).filter((e) => e.kind === kind && e.runs >= MIN_RUNS && agents.includes(e.agent));
  if (!cands.length) return keep;
  // Score: success rate, minus a penalty for a nearly used-up window; limited agents are out.
  const rated = cands.filter((e) => !isLimited(e.agent)).map((e) => {
    const rate = e.ok / e.runs;
    const hot = usedMax(limits, e.agent) > 85;
    return { ...e, rate, hot, score: rate - (hot ? 0.25 : 0) + Math.min(e.runs, 10) / 1000 };
  });
  if (!rated.length) return keep;
  let pick;
  if (sz === 'small') {
    const fine = rated.filter((e) => e.rate >= GOOD && !e.hot);
    pick = fine.sort((a, b) => (costOf(history, a.agent, a.model) || a.avgTokens || 1e12) - (costOf(history, b.agent, b.model) || b.avgTokens || 1e12) || b.rate - a.rate)[0];
  }
  pick = pick || rated.sort((a, b) => b.score - a.score)[0];
  // Keep the planner's pick if it is as good (no pointless switch).
  const mine = rated.find((e) => e.agent === step.agent && (!step.model || label(e.agent, step.model) === e.model));
  if (mine && mine.score >= pick.score - 1e-9) return { ...keep, reason: `${mine.model}: ${mine.ok}/${mine.runs} ${kind} steps ok` };
  const entry = catalog([pick.agent]).find((c) => c.label === pick.model);
  const efforts = entry?.efforts || [];
  const effort = step.effort && efforts.includes(step.effort) ? step.effort : step.effort;
  const model = entry ? entry.model.replace('{effort}', effort || 'high') : step.model;
  const note = pick.hot ? ' (quota high)' : sz === 'small' ? ' (cheap)' : '';
  return { agent: pick.agent, model, effort, reason: `${pick.model}: ${pick.ok}/${pick.runs} ${kind} steps ok${note}` };
}

// ── planner note ────────────────────────────────────────────────────────
export function routerNote(history = {}, team) {
  const agents = teamAgents(team);
  const best = {};
  for (const e of Object.values(history)) {
    if (e.kind === '*' || e.runs < MIN_RUNS || (agents.length && !agents.includes(e.agent))) continue;
    const r = e.ok / e.runs;
    if (!best[e.kind] || r > best[e.kind].r || (r === best[e.kind].r && e.runs > best[e.kind].runs)) best[e.kind] = { ...e, r };
  }
  const parts = Object.entries(best).sort((a, b) => b[1].runs - a[1].runs).map(([kind, e]) => `${e.model} is best at ${kind} (${e.ok}/${e.runs} ok)`);
  if (!parts.length) return '';
  let text = `From this project's history: ${parts.join('; ')}.`;
  if (text.length > 600) text = `${text.slice(0, 599)}…`;
  return text;
}

// Apply recommend() to every plan step. Returns the changed steps' ids with reasons.
export function applyRouter(steps, ctx, cfg = {}) {
  const mode = cfg.router || 'auto';
  if (mode !== 'auto' || cfg.executor) return [];
  const changes = [];
  for (const s of steps) {
    if (s.role) continue;
    const r = recommend(s, { ...ctx, cfg });
    s.routeReason = r.reason;
    if (r.agent !== s.agent || (r.model && r.model !== s.model)) {
      changes.push({ id: s.id, from: s.agent, to: r.agent, reason: r.reason });
      s.agent = r.agent;
      if (r.model) s.model = r.model;
      if (r.effort) s.effort = r.effort;
    }
  }
  return changes;
}
