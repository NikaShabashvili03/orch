// Model catalog for the pickers: which models each agent can run and which efforts each
// model supports. Gemini models come from `agy models` (cached), Codex models from codex's
// own cache, Claude models are the CLI's aliases.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { which } from './proc.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const cacheFile = () => path.join(process.env.ORC_HOME || path.join(os.homedir(), '.orc'), 'models.json');
const DAY = 24 * 3600 * 1000;

const GEMINI_FALLBACK = [
  { model: 'gemini-4-neon-{effort}', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { model: 'gemini-4-carbon-{effort}', label: 'Gemini Carbon', efforts: ['low', 'medium', 'high'] },
  { model: 'gemini-helium-{effort}', label: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { model: 'gemini-4-hydrogen-{effort}', label: 'Gemini Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
];
const CODEX_FALLBACK = [{ model: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: EFFORTS }];
const CLAUDE_MODELS = [
  { model: 'opus', label: 'Claude Opus', efforts: EFFORTS },
  { model: 'sonnet', label: 'Claude Sonnet', efforts: EFFORTS },
  { model: 'haiku', label: 'Claude Haiku', efforts: ['low', 'medium', 'high'] },
];

const sortEfforts = (list) => EFFORTS.filter((e) => list.includes(e));

// `agy models` prints "gemini-4-neon-high<TAB>Gemini Neon (High)". Group the effort
// variants of one model into a template: gemini-4-neon-{effort}.
export function parseAgyModels(text) {
  const groups = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const [id, name] = line.split('\t').map((s) => s?.trim());
    const m = id?.match(/^(gemini-.+)-(low|medium|high|xhigh)$/);
    if (!m || !name) continue;
    const label = name.replace(/\s*\([^)]*\)\s*$/, '').trim();
    const key = `${m[1]}-{effort}`;
    if (!groups.has(key)) groups.set(key, { model: key, label, efforts: [] });
    groups.get(key).efforts.push(m[2]);
  }
  return [...groups.values()].map((g) => ({ ...g, efforts: sortEfforts(g.efforts) }));
}

function readCache() {
  try { return JSON.parse(fs.readFileSync(cacheFile(), 'utf8')); } catch { return null; }
}

// Refresh the Gemini list in the background (agy needs a few seconds online).
export function refreshGeminiModels({ force = false } = {}) {
  const cached = readCache();
  if (!force && cached?.gemini?.length && Date.now() - (cached.at || 0) < DAY) return Promise.resolve(cached.gemini);
  const bin = which('agy');
  if (!bin) return Promise.resolve(null);
  return new Promise((resolve) => {
    let outText = '';
    const child = spawn(bin, ['models'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill(), 30000);
    timer.unref();
    child.unref(); // never keep orc alive just for this
    child.stdout.unref?.();
    child.stdout.on('data', (d) => { outText += d; });
    child.on('error', () => resolve(null));
    child.on('close', () => {
      clearTimeout(timer);
      const list = parseAgyModels(outText);
      if (list.length) {
        fs.mkdirSync(path.dirname(cacheFile()), { recursive: true });
        fs.writeFileSync(cacheFile(), JSON.stringify({ at: Date.now(), gemini: list }, null, 1));
      }
      resolve(list.length ? list : null);
    });
  });
}

function codexModels() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.codex', 'models_cache.json'), 'utf8'));
    const list = (j.models || []).filter((m) => m.visibility === 'list').map((m) => ({
      model: m.slug,
      label: String(m.display_name || m.slug).replace(/-/g, ' ').replace(/^GPT /i, 'GPT-'),
      efforts: sortEfforts((m.supported_reasoning_levels || []).map((e) => e.effort || e)),
    }));
    return list.length ? list : CODEX_FALLBACK;
  } catch {
    return CODEX_FALLBACK;
  }
}

// [{ agent, model, label, efforts }] for the given agents.
export function catalog(agents) {
  const out = [];
  const add = (agent, list) => list.forEach((m) => out.push({ agent, ...m, efforts: m.efforts.length ? m.efforts : EFFORTS }));
  if (agents.includes('gemini')) add('gemini', readCache()?.gemini || GEMINI_FALLBACK);
  if (agents.includes('codex')) add('codex', codexModels());
  if (agents.includes('claude')) add('claude', CLAUDE_MODELS);
  return out;
}

// Find the catalog entry for an agent/model pair (model '' means the agent's configured default).
export function findEntry(list, agent, model) {
  return list.find((e) => e.agent === agent && e.model === model) || list.find((e) => e.agent === agent) || null;
}

export function fitEffort(effort, efforts) {
  if (efforts.includes(effort)) return effort;
  const i = EFFORTS.indexOf(effort);
  if (i < 0) return efforts[Math.min(1, efforts.length - 1)];
  return [...efforts].reverse().find((e) => EFFORTS.indexOf(e) <= i) || efforts[0];
}

// The model's name for people: "gemini-4-neon-xhigh" → "Gemini Neon", "haiku" → "Claude Haiku".
// An empty id is the agent's own default.
const DEFAULT_ID = { gemini: 'gemini-4-neon-{effort}' };
const NAMES = { gemini: 'Gemini', codex: 'Codex', claude: 'Claude' };
export function modelLabel(agent, id) {
  const want = id || DEFAULT_ID[agent] || '';
  if (want) {
    for (const e of catalog([agent])) {
      if (e.model === want) return e.label;
      if (e.model.includes('{effort}')) {
        const [pre, post] = e.model.split('{effort}');
        const mid = want.slice(pre.length, want.length - post.length);
        if (want.startsWith(pre) && want.endsWith(post) && (mid === '{effort}' || EFFORTS.includes(mid))) return e.label;
      }
    }
    return want;
  }
  return `${NAMES[agent] || agent} (default)`;
}
