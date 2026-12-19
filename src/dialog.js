// The settings dialog, as in Claude Code: one panel with tabs (Status · Config · Usage · Stats)
// that takes over the input area. /status, /config, /usage and /stats open it on their tab;
// Tab (or ←→) switches tabs, Esc closes. Without a terminal it prints the tab as text.
import fs from 'node:fs';
import { k, log, visible, padV, interactive, getScreen, agentColor } from './ui.js';
import { AGENT_NAMES, available, binFor } from './agents.js';
import { savePrefs, paths } from './config.js';
import { memoryFiles } from './memory.js';
import { activeSummary } from './pickers.js';
import { usageReport, statsLines } from './limits.js';
import { ledgerLine } from './engine.js';

export const TABS = ['Status', 'Config', 'Usage', 'Stats'];
const TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return ''; } })();
const inverse = (s) => `\x1b[7m${s}\x1b[27m`;

// Claude's labels for the limit windows.
export function windowTitle(name) {
  if (name === '5h') return 'Current session';
  if (name === 'daily') return 'Current day';
  if (name === 'weekly') return 'Current week (all models)';
  const m = String(name).match(/^weekly (.+)$/);
  return m ? `Current week (${m[1]})` : String(name);
}

// "Resets 3:59pm (Asia/Tbilisi)" today, "Resets Dec 24, 9:59am (Asia/Tbilisi)" later.
export function resetText(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  if (t <= now) return 'Resets now';
  const d = new Date(t);
  const h = d.getHours() % 12 || 12;
  const time = `${h}${d.getMinutes() ? `:${String(d.getMinutes()).padStart(2, '0')}` : ''}${d.getHours() < 12 ? 'am' : 'pm'}`;
  const same = new Date(now).toDateString() === d.toDateString();
  const day = same ? '' : `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()}, `;
  return `Resets ${day}${time}${TZ ? ` (${TZ})` : ''}`;
}

// A Claude-style meter: full blocks and a half block, padded to the width.
export function meter(pct, width) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const cells = (p / 100) * width;
  const full = Math.floor(cells);
  const half = cells - full >= 0.5 ? '▌' : '';
  const paint = p >= 90 ? k.red : p >= 70 ? k.yellow : k.cyan;
  return `${paint('█'.repeat(full) + half)}${' '.repeat(Math.max(0, width - full - (half ? 1 : 0)))}`;
}

export function usageTab(report, cols, { loading = false } = {}) {
  const L = [];
  const w = Math.max(20, Math.min(50, cols - 16));
  for (const a of report?.agents || []) {
    const name = String(a.label || '').replace(/ \(default\)$/, '');
    const title = name.startsWith(a.family) ? name : [a.family, name].filter(Boolean).join(' · ');
    L.push(`${agentColor(a.agent, k.bold(title))}${a.plan ? k.gray(` · ${a.plan} plan`) : ''}`);
    if (a.limitedUntil) L.push(k.red(`⚠ Limit reached · ${resetText(a.limitedUntil)} · work goes to another agent`));
    if (!a.windows.length) L.push(k.gray(loading ? 'Loading…' : 'No usage data yet'));
    for (const x of a.windows) {
      L.push('', windowTitle(x.name));
      L.push(`${meter(x.usedPercent, w)} ${k.bold(`${Math.round(x.usedPercent)}% used`)}`);
      const r = resetText(x.resetsAt);
      if (r) L.push(k.gray(r));
    }
    L.push('');
  }
  if (!report?.agents?.length) L.push(k.gray(loading ? 'Loading usage…' : 'No agents enabled'), '');
  if (loading) L.push(k.gray('Checking live limits…'));
  else if (L.length && L[L.length - 1] === '') L.pop();
  return L;
}

export function statusTab(engine, { version = '', session } = {}) {
  const cfg = engine.cfg;
  const row = (label, value) => `${k.bold(`${label}:`)} ${value}`;
  const s = session?.data;
  const mem = memoryFiles(engine.cwd).filter((m) => fs.existsSync(m.file)).map((m) => m.file);
  const av = available(cfg);
  return [
    row('Version', version || '-'),
    row('Session name', s?.title || k.gray('/rename to add a name')),
    row('Session ID', s?.id || '-'),
    row('cwd', engine.cwd),
    row('Agents', AGENT_NAMES.map((n) => `${agentColor(n, n)} ${av.includes(n) ? k.green('✔') : binFor(n, cfg) ? k.gray('off') : k.red('✖')}`).join('  ')),
    row('Auth', 'subscription logins (no API keys)'),
    '',
    row('Model', visible(activeSummary(engine)).replace(/^model /, '')),
    row('Permission mode', engine.permMode),
    row('Memory', mem.length ? mem.join(', ') : k.gray('none · /init or # note')),
    row('Vault', engine.vault ? engine.vault.dir : k.gray('off')),
    row('Setting sources', [paths.globalFile(), paths.projectFile?.(engine.cwd)].filter(Boolean).join(', ')),
    '',
    row('This session', ledgerLine(engine.session)),
  ];
}

// Config: changes save at once, like Claude Code's /config.
export function configRows(engine) {
  const cfg = engine.cfg;
  const on = (v) => (v ? 'true' : 'false');
  const pref = (key, v) => { cfg[key] = v; savePrefs({ [key]: v }); };
  return [
    { label: 'Typing a task', options: ['direct', 'orch'], show: { direct: 'one model', orch: 'orchestrator' }, get: () => cfg.run, set: (v) => pref('run', v) },
    { label: 'Default permission mode', options: ['default', 'acceptEdits', 'plan', 'auto'], get: () => cfg.defaultMode || 'default', set: (v) => { pref('defaultMode', v); engine.permMode = v; } },
    { label: 'Ultracode', options: ['false', 'true'], get: () => on(cfg.mode === 'ultra'), set: (v) => pref('mode', v === 'true' ? 'ultra' : 'normal') },
    { label: 'Triage (question → direct answer)', options: ['auto', 'off'], get: () => cfg.triage || 'auto', set: (v) => pref('triage', v) },
    { label: 'Model router (learns from history)', options: ['auto', 'hint', 'off'], get: () => cfg.router || 'auto', set: (v) => pref('router', v) },
    { label: 'Review each step', options: ['auto', 'on', 'off'], get: () => cfg.review || 'auto', set: (v) => pref('review', v) },
    { label: 'Reviewer', options: ['auto', ...AGENT_NAMES], get: () => cfg.reviewer || 'auto', set: (v) => pref('reviewer', v) },
    { label: 'Worktrees for parallel steps', options: ['on', 'off'], get: () => cfg.worktrees || 'on', set: (v) => pref('worktrees', v) },
    { label: 'Best of N (ultracode)', options: ['0', '2', '3', '4'], get: () => String(cfg.bestOf || 0), set: (v) => pref('bestOf', Number(v)) },
    { label: 'Notifications', options: ['true', 'false'], get: () => on(cfg.notify !== false), set: (v) => pref('notify', v === 'true') },
    { label: 'Vault (shared memory)', options: ['true', 'false'], get: () => on(cfg.vault !== false), set: (v) => pref('vault', v === 'true') },
    ...AGENT_NAMES.map((n) => ({
      label: `Agent ${n}`, options: ['true', 'false'], get: () => on(cfg.agents[n]?.enabled !== false),
      set: (v) => { cfg.agents[n].enabled = v === 'true'; savePrefs({ agents: { [n]: { enabled: v === 'true' } } }); },
    })),
  ];
}

export function configTab(rows, sel) {
  const lw = Math.max(...rows.map((r) => r.label.length)) + 3;
  return rows.map((r, i) => {
    const v = r.get();
    const shown = r.show?.[v] || v;
    if (i === sel) return `${k.cyan('❯')} ${padV(k.bold(r.label), lw)}${k.cyan(`◂ ${shown} ▸`)}`;
    return `  ${padV(r.label, lw)}  ${v === 'true' ? k.green(shown) : v === 'false' ? k.gray(shown) : shown}`;
  });
}

const RANGES = [7, 30, 90];

// opts: { tab, version, session }
export async function settingsDialog(engine, opts = {}) {
  let tab = Math.max(0, TABS.indexOf(opts.tab || 'Status'));
  let sel = 0;
  let range = 0;
  const rows = configRows(engine);
  let report = null;
  let loading = false;
  const loadUsage = () => {
    if (report?.live || loading) return;
    loading = true;
    usageReport(engine.cfg, { binFor, available, live: false }).then((r) => { if (!report) report = r; getScreen()?.render(); }).catch(() => {});
    usageReport(engine.cfg, { binFor, available }).then((r) => { report = { ...r, live: true }; }).catch(() => {})
      .finally(() => { loading = false; getScreen()?.render(); });
  };
  const body = (cols) => {
    const name = TABS[tab];
    if (name === 'Usage') { loadUsage(); return usageTab(report, cols, { loading }); }
    if (name === 'Status') return statusTab(engine, opts);
    if (name === 'Config') return configTab(rows, sel);
    return statsLines({ days: RANGES[range] }, cols);
  };
  const hint = () => ({
    Status: 'Esc to cancel',
    Config: '↑↓ select · ←→ or Enter change (saved at once) · Esc to close',
    Usage: 'Esc to cancel',
    Stats: `r to cycle range · last ${RANGES[range]} days · Esc to cancel`,
  })[TABS[tab]];
  const render = (cols) => {
    const head = ` ${k.bold('Settings:')}  ${TABS.map((t, i) => (i === tab ? inverse(` ${t} `) : ` ${t} `)).join(' ')}  ${k.gray('(tab to cycle)')}`;
    return [k.gray('─'.repeat(Math.max(10, cols - 1))), head, '', ...body(cols - 2).map((l) => ` ${l}`), '', ` ${k.gray(hint())}`];
  };
  const onKey = (key, s) => {
    const name = key.name;
    if (name === 'escape') return { done: null };
    const config = TABS[tab] === 'Config';
    if (name === 'tab' || (!config && (name === 'left' || name === 'right'))) {
      tab = (tab + (key.shift || name === 'left' ? TABS.length - 1 : 1)) % TABS.length;
      return null;
    }
    if (config) {
      if (name === 'up') sel = (sel + rows.length - 1) % rows.length;
      else if (name === 'down') sel = (sel + 1) % rows.length;
      else if (name === 'left' || name === 'right' || name === 'return' || name === 'enter' || s === ' ') {
        const r = rows[sel];
        const i = Math.max(0, r.options.indexOf(r.get()));
        r.set(r.options[(i + (name === 'left' ? r.options.length - 1 : 1)) % r.options.length]);
      }
      return null;
    }
    if (TABS[tab] === 'Stats' && s === 'r') range = (range + 1) % RANGES.length;
    return null;
  };
  const r = await interactive({ render, onKey });
  if (r !== undefined) return;
  // No terminal (pipes, -p): print the tab instead.
  if (TABS[tab] === 'Usage') { report = await usageReport(engine.cfg, { binFor, available }); loading = false; }
  log(body(process.stdout.columns || 100).join('\n'));
}
