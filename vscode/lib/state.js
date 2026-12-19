'use strict';
// Pure logic: parse .orc/state.json and build the workflow / checkpoint trees. No vscode here.
const fs = require('fs');
const os = require('os');
const path = require('path');

const orcHome = (env = process.env) => env.ORC_HOME || path.join(os.homedir(), '.orc');
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const loadState = (cwd) => readJson(path.join(cwd, '.orc', 'state.json'));

const ICONS = { done: 'check', running: 'sync~spin', failed: 'error', skipped: 'circle-slash', pending: 'circle-outline' };
const normStatus = (s) => (ICONS[s] ? s : 'pending');

function ago(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const m = Math.max(0, Math.round((now - t) / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
}

// state.json: {task, base, plan:{steps:[{id,title,agent,model,effort,files,deps,do}]},
//   status:{id}, summaries:{id}, snaps:{id: shaBeforeStep}, files:{id:[paths]}, created, finished}
function buildWorkflowTree(state, now = Date.now()) {
  if (!state || !state.plan || !Array.isArray(state.plan.steps)) return [];
  const status = state.status || {};
  const steps = state.plan.steps.map((s) => {
    const st = normStatus(status[s.id]);
    const model = s.model || '';
    return {
      kind: 'step', id: s.id, title: s.title || s.id, status: st, icon: ICONS[st],
      agent: s.agent || '', model, effort: s.effort || '',
      description: [s.agent && (model ? `${s.agent}·${model}` : s.agent), s.effort].filter(Boolean).join(' · '),
      summary: (state.summaries || {})[s.id] || '', files: (state.files || {})[s.id] || [],
      before: (state.snaps || {})[s.id] || '',
    };
  });
  const counts = steps.reduce((a, s) => ((a[s.status] = (a[s.status] || 0) + 1), a), {});
  const overall = counts.failed ? 'failed' : counts.running ? 'running'
    : steps.length && steps.every((s) => s.status === 'done' || s.status === 'skipped') ? 'done' : 'pending';
  return [{
    kind: 'task', title: state.task || '(task)', status: overall, icon: ICONS[overall],
    description: `${counts.done || 0}/${steps.length} · ${ago(state.created, now)}`.replace(/ · $/, ''),
    base: state.base || '', steps,
  }];
}

// Pick the "after" commit for a step from `git log --format=%H%x09%s` (newest first):
// orc snapshots "orc: after s1,s2" at the end of each batch.
function findAfter(logText, stepId, head = '') {
  for (const line of String(logText || '').split('\n')) {
    const [sha, ...rest] = line.split('\t');
    const m = /^orc: after (.+)$/.exec(rest.join('\t').trim());
    if (m && m[1].split(',').map((x) => x.trim()).includes(stepId)) return sha.trim();
  }
  return head;
}

// `git diff --name-status -z` output is awkward; accept `--name-status` lines "M\tpath".
function parseNameStatus(text) {
  return String(text || '').split('\n').filter(Boolean).map((l) => {
    const parts = l.split('\t');
    const code = parts[0][0];
    return { status: code, path: parts[parts.length - 1], oldPath: code === 'R' ? parts[1] : undefined };
  });
}

// orc-shadow:/<path>?sha=<sha>  (empty sha = file absent on that side)
function shadowUri(file, sha) { return { path: '/' + file, query: `sha=${sha || ''}` }; }
function parseShadowQuery(query) { const m = /(?:^|&)sha=([0-9a-f]*)/.exec(query || ''); return m ? m[1] : ''; }

module.exports = { orcHome, readJson, loadState, buildWorkflowTree, findAfter, parseNameStatus, shadowUri, parseShadowQuery, ago, ICONS };
