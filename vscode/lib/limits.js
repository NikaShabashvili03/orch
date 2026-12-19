'use strict';
// Pure logic: limits.json -> status bar text and tooltip.
const FAMILY = { gemini: 'Gemini', codex: 'ChatGPT', claude: 'Claude' };
const label = (a) => FAMILY[a] || a;

// Headline % for an agent = its most used window (what blocks you first).
function agentSummary(name, e) {
  const ws = Array.isArray(e && e.windows) ? e.windows.filter((w) => Number.isFinite(w.usedPercent)) : [];
  if (!ws.length) return null;
  const top = ws.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a));
  const until = e.limitedUntil && Date.parse(e.limitedUntil) > Date.now();
  return { agent: name, label: label(name), percent: Math.round(top.usedPercent), windows: ws, limited: !!until };
}

function formatStatus(data) {
  const list = Object.entries(data || {}).map(([n, e]) => agentSummary(n, e)).filter(Boolean);
  if (!list.length) return { text: 'orc', list, worst: 0 };
  const worst = Math.max(...list.map((x) => x.percent));
  return { text: `orc · ${list.map((x) => `${x.label} ${x.percent}%`).join(' · ')}`, list, worst };
}

function resetIn(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const m = Math.round((t - now) / 60000);
  if (m <= 0) return 'resets now';
  if (m < 60) return `resets in ${m}m`;
  if (m < 1440) return `resets in ${Math.floor(m / 60)}h ${m % 60}m`;
  return `resets in ${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}

function tooltipMarkdown(data, now = Date.now()) {
  const { list } = formatStatus(data);
  if (!list.length) return 'orc · no limit data yet (run `orc /usage`)';
  const out = [];
  for (const a of list) {
    out.push(`**${a.label}**${a.limited ? ' (limited)' : ''}`);
    for (const w of a.windows) {
      const when = w.resetsAt ? ` — ${resetIn(w.resetsAt, now)} (${new Date(w.resetsAt).toLocaleString()})` : '';
      out.push(`- ${w.name}: ${Math.round(w.usedPercent)}% used${when}`);
    }
  }
  out.push('', 'Click to run `orc /usage`');
  return out.join('\n');
}

module.exports = { formatStatus, tooltipMarkdown, resetIn };
