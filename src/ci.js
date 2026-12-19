// orc ci: GitHub Actions mode, driven by GITHUB_EVENT_NAME and GITHUB_EVENT_PATH.
//   pull_request (opened, synchronize, …)              → review: one PR review, summary + inline comments
//   issue_comment / pull_request_review_comment "/orc …" → fix: a workflow in auto mode, commit, push, PR
//   issues labeled "orc"                                 → fix
// The review is read-only (plan permission mode). A fix runs only for the repository's
// owners, members and collaborators. Everything orc writes carries a hidden marker, so a
// new run updates its earlier comments instead of adding more.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { branchFor, commit as gitCommit, status as gitStatus } from './git.js';
import { extractJSON } from './agents.js';

export const MARK = {
  review: '<!-- orc:review -->',
  inline: '<!-- orc:inline -->',
  fix: '<!-- orc:fix -->',
};
export const TRUSTED = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const AGENT_ALIAS = { claude: 'claude', codex: 'codex', gemini: 'gemini', agy: 'gemini' };
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'nit'];
const SEV_ICON = { critical: '🔴', high: '🟠', medium: '🟡', low: '🔵', nit: '⚪' };
const MAX_DIFF = 150000;

const short = (s, n = 70) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const fmtTok = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n || 0));

// ── pure helpers ───────────────────────────────────────────────────────

// "/orc fix the login bug" → "fix the login bug"; a bare "/orc" → "" (do what the issue
// says); anything else → null.
export function parseCommand(body) {
  const m = String(body || '').replace(/\r\n/g, '\n').trimStart().match(/^\/orc(?=\s|$)([\s\S]*)$/);
  return m ? m[1].trim() : null;
}

export function isAuthorized(association) {
  return TRUSTED.includes(String(association || '').toUpperCase());
}

// The event payload → what to do. kind: 'review' | 'fix' | 'ignore'.
export function parseEvent(name, p = {}, { label = 'orc' } = {}) {
  const fullName = p.repository?.full_name || '';
  const [owner = '', repo = ''] = fullName.split('/');
  const base = {
    event: name, action: p.action || '', owner, repo, fullName,
    defaultBranch: p.repository?.default_branch || 'main', sender: p.sender?.login || '',
  };
  const ignore = (reason) => ({ ...base, kind: 'ignore', reason });
  const prInfo = (pr) => ({
    number: pr.number, isPR: true, title: pr.title || '', body: pr.body || '', url: pr.html_url || '',
    headSha: pr.head?.sha || '', baseSha: pr.base?.sha || '', headRef: pr.head?.ref || '', baseRef: pr.base?.ref || '',
    headRepo: pr.head?.repo?.full_name || fullName, draft: !!pr.draft,
  });
  switch (name) {
    case 'pull_request':
    case 'pull_request_target': {
      if (!['opened', 'synchronize', 'reopened', 'ready_for_review'].includes(p.action)) return ignore(`pull_request ${p.action || '?'}`);
      return { ...base, kind: 'review', ...prInfo(p.pull_request || {}) };
    }
    case 'issue_comment':
    case 'pull_request_review_comment': {
      if (p.action !== 'created') return ignore(`${name} ${p.action || '?'}`);
      const c = p.comment || {};
      const task = parseCommand(c.body);
      if (task === null) return ignore('not an /orc command');
      if (c.user?.type === 'Bot') return ignore('comment by a bot');
      const common = {
        kind: 'fix', task, actor: c.user?.login || base.sender, association: c.author_association || '',
        commentId: c.id, commentUrl: c.html_url || '',
      };
      if (name === 'pull_request_review_comment') {
        return {
          ...base, ...prInfo(p.pull_request || {}), ...common, trigger: 'review_comment',
          file: c.path || '', line: c.line ?? c.original_line ?? null, hunk: c.diff_hunk || '',
        };
      }
      const issue = p.issue || {};
      return {
        ...base, ...common, trigger: 'comment', number: issue.number, isPR: !!issue.pull_request,
        title: issue.title || '', body: issue.body || '', url: issue.html_url || '',
      };
    }
    case 'issues': {
      if (p.action !== 'labeled') return ignore(`issues ${p.action || '?'}`);
      if (String(p.label?.name || '').toLowerCase() !== label.toLowerCase()) return ignore(`label "${p.label?.name || ''}" is not "${label}"`);
      const issue = p.issue || {};
      return {
        ...base, kind: 'fix', trigger: 'label', task: '', actor: base.sender, association: '',
        number: issue.number, isPR: !!issue.pull_request, title: issue.title || '', body: issue.body || '', url: issue.html_url || '',
      };
    }
    default:
      return ignore(`event ${name || '?'} is not handled`);
  }
}

const stripDiffPath = (p) => String(p || '').trim().replace(/^"(.*)"$/, '$1').replace(/^[ab]\//, '');

// A unified diff → Map(path → { lines: Set of new-file lines a comment can sit on
// (added and context lines), added: Set of added lines }).
export function parseDiff(diff) {
  const files = new Map();
  let cur = null;
  let right = 0;
  let inHunk = false;
  for (const line of String(diff || '').replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('diff --git ')) { cur = null; inHunk = false; continue; }
    if (!inHunk && line.startsWith('+++ ')) {
      const p = line.slice(4).trim();
      cur = p === '/dev/null' ? null : stripDiffPath(p);
      if (cur && !files.has(cur)) files.set(cur, { lines: new Set(), added: new Set() });
      continue;
    }
    if (!inHunk && line.startsWith('--- ')) continue;
    const h = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { right = Number(h[1]); inHunk = true; continue; }
    if (!cur || !inHunk) continue;
    const f = files.get(cur);
    if (line.startsWith('+')) { f.lines.add(right); f.added.add(right); right++; } else if (line.startsWith(' ')) { f.lines.add(right); right++; } else if (line.startsWith('-') || line.startsWith('\\')) { /* old side only, or "no newline" */ } else { inHunk = false; }
  }
  return files;
}

export function normPath(p, root = '') {
  let s = String(p || '').replace(/\\/g, '/').trim();
  const r = String(root || '').replace(/\\/g, '/').replace(/\/$/, '');
  if (r && s.toLowerCase().startsWith(`${r.toLowerCase()}/`)) s = s.slice(r.length + 1);
  return s.replace(/^\.\//, '').replace(/^[ab]\//, '');
}

// One agent's reply → { summary, findings: [{ file, line, endLine, severity, title, body, agent }] }.
export function normalizeFindings(text, agent = '', root = '') {
  const j = typeof text === 'object' && text ? text : extractJSON(text);
  if (!j) return { summary: String(text || '').trim(), findings: [], parsed: false };
  const list = Array.isArray(j.findings) ? j.findings : Array.isArray(j.issues) ? j.issues : [];
  const findings = [];
  for (const f of list) {
    if (!f || typeof f !== 'object') continue;
    const range = String(f.line ?? f.start_line ?? '').match(/(\d+)(?:\s*[-–]\s*(\d+))?/);
    const sev = String(f.severity || 'medium').toLowerCase();
    const body = String(f.body || f.message || f.description || f.detail || '').trim();
    const title = String(f.title || '').trim();
    if (!body && !title) continue;
    findings.push({
      file: normPath(f.file || f.path || '', root),
      line: range ? Number(range[1]) : null,
      endLine: range?.[2] ? Number(range[2]) : f.end_line ? Number(f.end_line) : null,
      severity: SEVERITIES.includes(sev) ? sev : sev === 'major' ? 'high' : sev === 'minor' ? 'low' : 'medium',
      title, body, suggestion: typeof f.suggestion === 'string' ? f.suggestion : '', agent,
    });
  }
  findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  return { summary: String(j.summary || '').trim(), findings, parsed: true };
}

export function formatFinding(f, { where = false } = {}) {
  const head = `${SEV_ICON[f.severity] || '•'} **${f.severity}**${f.title ? ` · ${f.title}` : ''}${where && f.file ? ` · \`${f.file}${f.line ? `:${f.line}` : ''}\`` : ''}${f.agent ? ` _(${f.agent})_` : ''}`;
  const fix = f.suggestion ? `\n\nSuggested fix:\n\`\`\`\n${f.suggestion.replace(/```/g, "'''")}\n\`\`\`` : '';
  return `${head}${f.body ? `\n\n${f.body}` : ''}${fix}`;
}

export function formatInline(group) {
  const list = Array.isArray(group) ? group : [group];
  return `${list.map((f) => formatFinding(f)).join('\n\n---\n\n')}\n\n${MARK.inline}`;
}

// Findings → inline comments on lines the diff shows (new side), the rest for the summary.
// Several findings on one line share a comment. A finding with a range lands on the last
// line of the range that is in the diff. Each comment keeps its findings (not sent to GitHub).
export function mapFindings(findings, files) {
  const groups = new Map();
  const unmapped = [];
  for (const f of findings || []) {
    const file = files.get(f.file);
    let line = null;
    if (file && f.line) {
      if (file.lines.has(f.line)) line = f.line;
      else if (f.endLine && f.endLine > f.line) {
        for (let l = Math.min(f.endLine, f.line + 500); l >= f.line; l--) if (file.lines.has(l)) { line = l; break; }
      }
    }
    if (!line) { unmapped.push(f); continue; }
    const key = `${f.file}:${line}`;
    if (!groups.has(key)) groups.set(key, { path: f.file, line, list: [] });
    groups.get(key).list.push(f);
  }
  const inline = [...groups.values()].map((g) => ({ path: g.path, line: g.line, side: 'RIGHT', body: formatInline(g.list), findings: g.list }));
  return { inline, unmapped };
}

// Agent calls → [{ agent, model, calls, in, out, cached }], one row per agent and model.
export function usageRows(entries = []) {
  const rows = new Map();
  for (const e of entries) {
    if (!e?.agent) continue;
    const model = e.model && e.model !== 'default' ? e.model : '';
    const key = `${e.agent}|${model}`;
    const r = rows.get(key) || { agent: e.agent, model, calls: 0, in: 0, out: 0, cached: 0 };
    r.calls++; r.in += e.in || 0; r.out += e.out || 0; r.cached += e.cached || 0;
    rows.set(key, r);
  }
  return [...rows.values()];
}

export function agentsUsed(entries = []) {
  return usageRows(entries).map((r) => `${r.agent}${r.model ? ` (${r.model})` : ''}`).join(', ') || 'none';
}

export function formatUsage(entries = []) {
  const rows = usageRows(entries);
  if (!rows.length) return '_No agent calls._';
  const t = rows.reduce((a, r) => ({ calls: a.calls + r.calls, in: a.in + r.in, out: a.out + r.out, cached: a.cached + r.cached }), { calls: 0, in: 0, out: 0, cached: 0 });
  return [
    '| Agent | Model | Calls | Input | Output | Cached |',
    '|---|---|---:|---:|---:|---:|',
    ...rows.map((r) => `| ${r.agent} | ${r.model || 'default'} | ${r.calls} | ${fmtTok(r.in)} | ${fmtTok(r.out)} | ${fmtTok(r.cached)} |`),
    ...(rows.length > 1 ? [`| **total** | | ${t.calls} | ${fmtTok(t.in)} | ${fmtTok(t.out)} | ${fmtTok(t.cached)} |`] : []),
  ].join('\n');
}

export function formatReview({ summaries = [], findings = [], inline = [], unmapped = [], usage = [], sha = '', truncated = false, failed = '' } = {}) {
  const out = [MARK.review, '## orc review', ''];
  if (failed) out.push(`⚠️ orc could not review this pull request: ${failed}`, '');
  for (const s of summaries) {
    if (!s.ok) { out.push(`**${s.agent}** failed: ${short(s.error, 300)}`, ''); continue; }
    if (s.summary) out.push(summaries.length > 1 ? `**${s.agent}:** ${s.summary}` : s.summary, '');
  }
  if (!failed) {
    const n = findings.length;
    out.push(n ? `**${n} finding${n === 1 ? '' : 's'}** · ${inline.length} inline comment${inline.length === 1 ? '' : 's'}` : '✅ No problems found.', '');
  }
  if (unmapped.length) {
    out.push('### Not on a changed line', '');
    for (const f of unmapped) out.push(`- ${formatFinding(f, { where: true }).replace(/\n+/g, ' ')}`);
    out.push('');
  }
  if (truncated) out.push('_The diff was too long; only its beginning was reviewed._', '');
  out.push('<details><summary>Agents and tokens</summary>', '', formatUsage(usage), '', '</details>', '');
  out.push(`<sub>orc reviewed ${sha ? `\`${sha.slice(0, 7)}\`` : 'this PR'} · this comment is updated on every push</sub>`);
  return out.join('\n');
}

export function formatFixReply({ ok = true, task = '', summary = '', prUrl = '', prNumber = null, branch = '', sha = '', pushed = false, isPR = false, noChanges = false, error = '', usage = [], runUrl = '' } = {}) {
  let head;
  if (error) head = `❌ **orc failed:** ${short(error, 500)}`;
  else if (noChanges) head = '⚠️ **orc made no changes.**';
  else if (isPR && pushed) head = `✅ **orc pushed \`${sha.slice(0, 7)}\` to \`${branch}\`.**`;
  else if (prUrl) head = `✅ **orc opened ${prNumber ? `#${prNumber}` : 'a pull request'}** from \`${branch}\`: ${prUrl}`;
  else head = `✅ **orc committed \`${sha.slice(0, 7)}\` on \`${branch}\`.**`;
  if (!error && !noChanges && ok === false) head += '\n\n⚠️ The workflow reported failed steps or checks; please review the change carefully.';
  const out = [MARK.fix, head, ''];
  if (task) out.push(`> ${short(task, 300)}`, '');
  if (summary) out.push(summary.trim().slice(0, 6000), '');
  out.push(`**Agents:** ${agentsUsed(usage)}`, '', '<details><summary>Tokens</summary>', '', formatUsage(usage), '', '</details>');
  if (runUrl) out.push('', `<sub>[workflow run](${runUrl})</sub>`);
  return out.join('\n');
}

export function ciReviewPrompt({ title = '', body = '', diff = '', truncated = false }) {
  return `You are reviewing a GitHub pull request. Do not edit, create or delete any files, and do not run commands that change anything. You may read files in the repository for context.

PULL REQUEST: ${title}
${body ? `DESCRIPTION:\n${short(body, 4000)}\n` : ''}
DIFF${truncated ? ' (truncated)' : ''}:
${diff || '(empty)'}

Report real defects only: bugs, security problems, data loss, broken edge cases, missed requirements, wrong API use. No style nits, no praise.
For each finding give the file path exactly as in the diff and the line number in the NEW version of the file; the line must be an added (+) or context line inside a hunk of the diff above, otherwise it cannot be commented on.
At most 15 findings, most severe first. If the change looks good, return an empty list.

Reply with ONLY JSON:
{"summary":"2-4 sentences: what the PR does and your overall verdict","findings":[{"file":"src/a.js","line":12,"severity":"critical|high|medium|low","title":"short title","body":"why it is wrong and the concrete fix"}]}`;
}

export function ciFixPrompt(ev) {
  const what = ev.isPR ? 'pull request' : 'issue';
  const ctx = [`GitHub ${what} #${ev.number}: ${ev.title || ''}`];
  if (ev.body) ctx.push(ev.body.length > 6000 ? `${ev.body.slice(0, 6000)}\n…` : ev.body);
  if (ev.file) ctx.push(`The request was made on ${ev.file}${ev.line ? ` line ${ev.line}` : ''}:\n${String(ev.hunk || '').slice(-3000)}`);
  const ask = ev.task ? `Request from ${ev.actor || 'a maintainer'}: ${ev.task}` : `Resolve the ${what} above.`;
  return `${ctx.join('\n\n')}

${ask}

You are running in GitHub Actions on a checkout of the repository. Make the change, keep it focused, and run the project's tests or checks if it has any.
Do not commit, push, create branches or open pull requests: orc does that when you finish.`;
}

// ── GitHub REST ────────────────────────────────────────────────────────

export function makeApi({ env = {}, fetch: f = globalThis.fetch } = {}) {
  const base = String(env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
  const token = env.GITHUB_TOKEN || env.GH_TOKEN || '';
  const url = (u) => (/^https?:/.test(u) ? u : `${base}${u}`);
  async function raw(method, u, body, accept = 'application/vnd.github+json') {
    const headers = { accept, 'x-github-api-version': '2022-11-28', 'user-agent': 'orc-ci' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await f(url(u), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) {
      const e = new Error(`GitHub ${method} ${u.replace(base, '')} → ${res.status}: ${short(text, 300)}`);
      e.status = res.status;
      throw e;
    }
    return { text, headers: res.headers };
  }
  async function req(method, u, body, { accept, text: asText = false } = {}) {
    const r = await raw(method, u, body, accept);
    if (asText) return r.text;
    return r.text ? JSON.parse(r.text) : null;
  }
  // Every page of a list (at most 20).
  async function all(u) {
    const items = [];
    let next = url(u);
    for (let i = 0; next && i < 20; i++) {
      const r = await raw('GET', next);
      const data = r.text ? JSON.parse(r.text) : [];
      if (Array.isArray(data)) items.push(...data);
      next = String(r.headers?.get?.('link') || '').match(/<([^>]+)>;\s*rel="next"/)?.[1] || null;
    }
    return items;
  }
  return { req, all, token };
}

// ── git ────────────────────────────────────────────────────────────────

function git(cwd, args, extraEnv = {}) {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, encoding: 'utf8', maxBuffer: 256e6, windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv },
  });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || r.error?.message || '').trim(), stdout: r.stdout || '' };
}

// The PR diff from the local clone when both commits are there (three dots, as GitHub shows it).
export function localDiff(cwd, baseSha, headSha) {
  if (!baseSha || !headSha) return null;
  for (const sha of [baseSha, headSha]) {
    if (!git(cwd, ['cat-file', '-e', `${sha}^{commit}`]).ok) git(cwd, ['fetch', '--no-tags', '--quiet', 'origin', sha]);
    if (!git(cwd, ['cat-file', '-e', `${sha}^{commit}`]).ok) return null;
  }
  const r = git(cwd, ['diff', '--no-color', '--no-ext-diff', `${baseSha}...${headSha}`]);
  return r.ok ? r.stdout : null;
}

function ensureIdentity(cwd) {
  if (!git(cwd, ['config', 'user.email']).out) git(cwd, ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
  if (!git(cwd, ['config', 'user.name']).out) git(cwd, ['config', 'user.name', 'github-actions[bot]']);
}

// orc's own working files (.orc/) never go into the commit.
function excludeOrc(cwd) {
  const r = git(cwd, ['rev-parse', '--git-path', 'info/exclude']);
  if (!r.ok) return;
  const file = path.resolve(cwd, r.out);
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* none yet */ }
  if (!/^\/?\.orc\/?$/m.test(text)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}.orc/\n`);
  }
}

// ── configuration from the action's inputs ─────────────────────────────

export function ciOptions(env = {}) {
  const agents = [...new Set(String(env.ORC_AGENTS || '').split(/[,\s]+/).map((a) => AGENT_ALIAS[a.toLowerCase()]).filter(Boolean))];
  const effort = String(env.ORC_EFFORT || '').trim().toLowerCase();
  return {
    mode: String(env.ORC_MODE || 'auto').trim().toLowerCase(),
    agents,
    model: String(env.ORC_MODEL || '').trim(),
    effort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort) ? effort : '',
    label: String(env.ORC_LABEL || 'orc').trim() || 'orc',
  };
}

// loadConfig + the CI overrides: only the requested agents, no triage, no vault, no
// desktop notifications. model: "sonnet" (the first agent) or "claude=sonnet,codex=gpt-5".
export function ciConfig(cwd, opts) {
  const cfg = loadConfig(cwd);
  const names = Object.keys(cfg.agents || {});
  if (opts.agents.length) {
    for (const n of names) cfg.agents[n] = { ...cfg.agents[n], enabled: opts.agents.includes(n) };
    cfg.planner = opts.agents[0];
    cfg.solo = { ...cfg.solo, agent: opts.agents[0], model: cfg.agents[opts.agents[0]]?.model || '' };
  }
  if (opts.model) {
    const pairs = opts.model.split(',').map((s) => s.split('=').map((x) => x.trim()));
    for (const [a, m] of pairs) {
      const agent = m === undefined ? (opts.agents[0] || cfg.planner) : AGENT_ALIAS[a.toLowerCase()];
      const model = m === undefined ? a : m;
      if (agent && cfg.agents[agent] && model) {
        cfg.agents[agent] = { ...cfg.agents[agent], model };
        if (cfg.solo?.agent === agent) cfg.solo = { ...cfg.solo, model };
      }
    }
  }
  if (opts.effort) { cfg.effort = opts.effort; cfg.plannerEffort = opts.effort; cfg.solo = { ...cfg.solo, effort: opts.effort }; }
  Object.assign(cfg, { triage: 'off', vault: false, notify: false, router: 'off', run: 'orch' });
  return cfg;
}

async function defaultEngineFactory({ cwd, cfg }) {
  const { Engine } = await import('./engine.js');
  return new Engine(cwd, cfg);
}

// ── review ─────────────────────────────────────────────────────────────

async function reviewPR(ev, { api, cwd, cfg, opts, engineFactory, log, env }) {
  const prPath = `/repos/${ev.owner}/${ev.repo}/pulls/${ev.number}`;
  let diff = localDiff(cwd, ev.baseSha, ev.headSha);
  if (diff === null) diff = await api.req('GET', prPath, undefined, { accept: 'application/vnd.github.v3.diff', text: true });
  if (!ev.headSha) ev.headSha = (await api.req('GET', prPath))?.head?.sha || '';
  if (!diff.trim()) { log(`orc ci: #${ev.number} has no diff to review`); return { ok: true, action: 'ignore', reason: 'empty diff' }; }
  const files = parseDiff(diff);
  const truncated = diff.length > MAX_DIFF;
  const engine = await engineFactory({ cwd, cfg, env, kind: 'review' });
  engine.permMode = 'plan';
  const order = (x) => (opts.agents.includes(x) ? opts.agents.indexOf(x) : 99);
  const team = (typeof engine.team === 'function' ? engine.team() : opts.agents).slice().sort((x, y) => order(x) - order(y));
  let summaries = [];
  let findings = [];
  const usage = [];
  let failed = '';
  if (!team.length) failed = `no agent is installed and signed in (requested: ${opts.agents.join(', ') || 'any'})`;
  else {
    const prompt = ciReviewPrompt({ title: ev.title, body: ev.body, diff: diff.slice(0, MAX_DIFF), truncated });
    log(`orc ci: reviewing #${ev.number} with ${team.join(', ')}`);
    const results = await Promise.all(team.map((agent) => engine.call({
      agent, role: 'review', effort: opts.effort || 'high', perm: 'plan', side: true, prompt,
      label: `review ${agent}`, title: `PR review · ${agent}`,
    })));
    for (const [i, r] of results.entries()) {
      const agent = r.agent || team[i];
      usage.push({ agent, model: r.model, in: r.usage?.in || 0, out: r.usage?.out || 0, cached: r.usage?.cached || 0 });
      if (!r.ok) { summaries.push({ agent, ok: false, error: r.error || 'failed' }); continue; }
      const n = normalizeFindings(r.text, agent, cwd);
      summaries.push({ agent, ok: true, summary: n.summary });
      findings.push(...n.findings);
    }
    if (!summaries.some((s) => s.ok)) failed = 'every agent failed';
    findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  }
  const { inline, unmapped } = mapFindings(findings, files);
  // dropped: inline comments GitHub refused; their findings go into the summary.
  const body = (dropped = []) => formatReview({
    summaries, findings, inline: inline.filter((c) => !dropped.includes(c)), unmapped: [...unmapped, ...dropped.flatMap((c) => c.findings || [])],
    usage, sha: ev.headSha, truncated, failed,
  });
  const posted = await postReview(api, ev, { prPath, body, inline });
  log(`orc ci: review ${posted.updated ? 'updated' : 'posted'} · ${findings.length} finding(s), ${posted.inline} inline`);
  summaryFile(env, body());
  return { ok: !failed, action: 'review', findings: findings.length, ...posted };
}

// One review per PR: the first run creates it, later runs edit its summary and bring the
// inline comments up to date (edit, add, remove the ones no longer reported).
async function postReview(api, ev, { prPath, body, inline }) {
  const reviews = await api.all(`${prPath}/reviews?per_page=100`);
  const old = reviews.filter((r) => String(r.body || '').includes(MARK.review)).pop();
  const wire = ({ path: p, line, side, body: b }) => ({ path: p, line, side, body: b });
  if (!old) {
    try {
      const r = await api.req('POST', `${prPath}/reviews`, { commit_id: ev.headSha || undefined, body: body(), event: 'COMMENT', comments: inline.map(wire) });
      return { updated: false, reviewId: r?.id, inline: inline.length, added: inline.length, edited: 0, removed: 0 };
    } catch (e) {
      if (e.status !== 422 || !inline.length) throw e;
      // A line GitHub would not take: post the summary with every finding in it instead.
      const r = await api.req('POST', `${prPath}/reviews`, { commit_id: ev.headSha || undefined, body: body(inline), event: 'COMMENT' });
      return { updated: false, reviewId: r?.id, inline: 0, added: 0, edited: 0, removed: 0 };
    }
  }
  const comments = await api.all(`${prPath}/comments?per_page=100`);
  const ours = comments.filter((c) => String(c.body || '').includes(MARK.inline));
  const replied = new Set(comments.map((c) => c.in_reply_to_id).filter(Boolean));
  const current = new Map(ours.filter((c) => c.line != null).map((c) => [`${c.path}:${c.line}`, c]));
  const stats = { added: 0, edited: 0, removed: 0 };
  const failed = [];
  const repoPath = `/repos/${ev.owner}/${ev.repo}/pulls/comments`;
  for (const c of inline) {
    const key = `${c.path}:${c.line}`;
    const prev = current.get(key);
    if (prev) {
      current.delete(key);
      if (prev.body !== c.body) { await api.req('PATCH', `${repoPath}/${prev.id}`, { body: c.body }); stats.edited++; }
      continue;
    }
    try {
      await api.req('POST', `${prPath}/comments`, { commit_id: ev.headSha || undefined, ...wire(c) });
      stats.added++;
    } catch (e) {
      if (e.status !== 422) throw e;
      failed.push(c);
    }
  }
  const leftover = ours.filter((c) => c.line == null || current.get(`${c.path}:${c.line}`) === c);
  for (const c of leftover) {
    if (replied.has(c.id)) {
      if (!String(c.body).startsWith('✅')) await api.req('PATCH', `${repoPath}/${c.id}`, { body: `✅ No longer reported by orc.\n\n<details><summary>Earlier finding</summary>\n\n${String(c.body).replace(MARK.inline, '').trim()}\n\n</details>\n\n${MARK.inline}` });
    } else {
      await api.req('DELETE', `${repoPath}/${c.id}`);
    }
    stats.removed++;
  }
  await api.req('PUT', `${prPath}/reviews/${old.id}`, { body: body(failed) });
  return { updated: true, reviewId: old.id, inline: inline.length - failed.length, ...stats };
}

// ── fix ────────────────────────────────────────────────────────────────

async function authorized(ev, api) {
  if (ev.trigger !== 'label') return isAuthorized(ev.association);
  // Labels can be added by triagers, who cannot push: ask for the labeler's permission.
  if (!ev.actor) return false;
  try {
    const p = await api.req('GET', `/repos/${ev.owner}/${ev.repo}/collaborators/${encodeURIComponent(ev.actor)}/permission`);
    return ['admin', 'maintain', 'write'].includes(p?.permission) || ['admin', 'maintain', 'write'].includes(p?.role_name);
  } catch { return false; }
}

async function react(ev, api, content) {
  const r = `/repos/${ev.owner}/${ev.repo}`;
  const u = ev.trigger === 'comment' ? `${r}/issues/comments/${ev.commentId}/reactions`
    : ev.trigger === 'review_comment' ? `${r}/pulls/comments/${ev.commentId}/reactions`
      : `${r}/issues/${ev.number}/reactions`;
  return api.req('POST', u, { content });
}

async function reply(ev, api, body) {
  const r = `/repos/${ev.owner}/${ev.repo}`;
  if (ev.trigger === 'review_comment') return api.req('POST', `${r}/pulls/${ev.number}/comments/${ev.commentId}/replies`, { body });
  return api.req('POST', `${r}/issues/${ev.number}/comments`, { body });
}

function commitMessage(ev) {
  const subject = short(ev.task || ev.title || 'orc changes', 60).replace(/\s*[.…]+$/, '');
  return `${subject} (#${ev.number})\n\nRequested by ${ev.actor || 'a maintainer'} in #${ev.number}.`;
}

async function fixIssue(ev, { api, cwd, cfg, engineFactory, log, env, redact }) {
  if (!(await authorized(ev, api))) {
    log(`orc ci: ignoring ${ev.actor || 'unknown user'} (${ev.association || 'no write access'}): only owners, members and collaborators can run orc`);
    return { ok: true, action: 'ignore', reason: 'not authorized' };
  }
  try { await react(ev, api, 'eyes'); } catch (e) { log(`orc ci: could not react: ${e.message}`); }
  const runUrl = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : '';
  const task = ev.task || ev.title;
  const fail = async (error, usage = []) => {
    const msg = redact(error);
    log(`orc ci: ${msg}`);
    try { await reply(ev, api, formatFixReply({ error: msg, task, usage, runUrl })); } catch (e) { log(`orc ci: could not reply: ${e.message}`); }
    return { ok: false, action: 'fix', error: msg };
  };

  if (!git(cwd, ['rev-parse', '--is-inside-work-tree']).ok) return fail('the workspace is not a git checkout (add actions/checkout before orc)');
  let branch;
  if (ev.isPR) {
    let pr;
    try { pr = await api.req('GET', `/repos/${ev.owner}/${ev.repo}/pulls/${ev.number}`); } catch (e) { return fail(e.message); }
    if (String(pr.head?.repo?.full_name || '').toLowerCase() !== `${ev.owner}/${ev.repo}`.toLowerCase()) return fail('this pull request comes from a fork; orc cannot push to it');
    branch = pr.head.ref;
    const f = git(cwd, ['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    if (!f.ok) return fail(`git fetch ${branch} failed: ${f.err}`);
    const c = git(cwd, ['checkout', '-B', branch, `refs/remotes/origin/${branch}`]);
    if (!c.ok) return fail(`git checkout ${branch} failed: ${c.err}`);
  } else {
    branch = branchFor(`${ev.number} ${task}`);
    const c = git(cwd, ['checkout', '-B', branch]);
    if (!c.ok) return fail(`git checkout -b ${branch} failed: ${c.err}`);
  }
  ensureIdentity(cwd);
  excludeOrc(cwd);

  const engine = await engineFactory({ cwd, cfg, env, kind: 'fix' });
  engine.permMode = 'auto';
  const team = typeof engine.team === 'function' ? engine.team() : [];
  if (typeof engine.team === 'function' && !team.length) return fail('no agent is installed and signed in');
  log(`orc ci: ${ev.actor} asked for: ${short(task, 120)} · branch ${branch}`);
  let ok;
  try {
    ok = await engine.runTask(ciFixPrompt(ev), { yes: true, print: true, noTriage: true });
  } catch (e) { return fail(`the workflow crashed: ${e.message}`, engine.session); }
  const usage = engine.session || [];
  const summary = String(engine.lastReply || '').trim();

  const st = gitStatus(cwd);
  if (!st.staged.length && !st.unstaged.length && !st.untracked.length) {
    await reply(ev, api, formatFixReply({ ok, task, summary, noChanges: true, usage, runUrl }));
    return { ok: ok !== false, action: 'fix', changed: false, branch };
  }
  const c = await gitCommit(cwd, commitMessage(ev), { all: true });
  if (!c.ok) return fail(`git commit failed: ${short(c.output, 500)}`, usage);
  const p = git(cwd, ['push', '-u', 'origin', `HEAD:refs/heads/${branch}`]);
  if (!p.ok) return fail(`git push failed: ${short(p.err, 500)}`, usage);
  log(`orc ci: pushed ${c.sha.slice(0, 7)} to ${branch}`);

  let pr = null;
  if (!ev.isPR) {
    const prBody = `${summary || task}\n\nCloses #${ev.number}\n\n<sub>Opened by orc for ${ev.actor || 'a maintainer'}. Agents: ${agentsUsed(usage)}.</sub>\n\n${MARK.fix}`;
    const title = short(task, 70);
    try {
      pr = await api.req('POST', `/repos/${ev.owner}/${ev.repo}/pulls`, { title, head: branch, base: ev.defaultBranch, body: prBody, draft: ok === false });
    } catch (e) {
      if (e.status !== 422) return fail(`opening the pull request failed: ${e.message}`, usage);
      const open = await api.req('GET', `/repos/${ev.owner}/${ev.repo}/pulls?state=open&head=${encodeURIComponent(`${ev.owner}:${branch}`)}`);
      pr = Array.isArray(open) ? open[0] : null;
      if (!pr) return fail(`opening the pull request failed: ${e.message}`, usage);
    }
    log(`orc ci: pull request ${pr.html_url || pr.number}`);
  }
  const text = formatFixReply({ ok, task, summary, prUrl: pr?.html_url || '', prNumber: pr?.number, branch, sha: c.sha, pushed: true, isPR: ev.isPR, usage, runUrl });
  await reply(ev, api, text);
  summaryFile(env, text);
  return { ok: ok !== false, action: 'fix', changed: true, branch, sha: c.sha, pr: pr ? { number: pr.number, url: pr.html_url } : null };
}

function summaryFile(env, text) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  try { fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${text.replace(/<!-- orc:\w+ -->/g, '')}\n`); } catch { /* optional */ }
}

// ── entry point ────────────────────────────────────────────────────────

// env: the Actions environment (GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_TOKEN,
// GITHUB_API_URL, ORC_MODE, ORC_AGENTS, ORC_MODEL, ORC_EFFORT, ORC_LABEL).
// engineFactory({ cwd, cfg, env, kind }) → an Engine (tests pass a fake one).
// fetch: the GitHub API transport (tests pass a fake one or point GITHUB_API_URL at a local server).
export async function runCI({ env = process.env, engineFactory = defaultEngineFactory, fetch: f = globalThis.fetch, cwd, log = (t) => console.log(t) } = {}) {
  const dir = path.resolve(cwd || env.GITHUB_WORKSPACE || process.cwd());
  const name = env.GITHUB_EVENT_NAME;
  const file = env.GITHUB_EVENT_PATH;
  if (!name || !file) {
    log('orc ci: GITHUB_EVENT_NAME and GITHUB_EVENT_PATH are not set; run it from GitHub Actions');
    return { ok: false, action: 'error', error: 'not running in GitHub Actions' };
  }
  let payload;
  try { payload = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    log(`orc ci: cannot read the event payload: ${e.message}`);
    return { ok: false, action: 'error', error: 'bad event payload' };
  }
  const opts = ciOptions(env);
  const ev = parseEvent(name, payload, { label: opts.label });
  if (!ev.owner && env.GITHUB_REPOSITORY) [ev.owner, ev.repo] = env.GITHUB_REPOSITORY.split('/');
  if (ev.kind === 'ignore') { log(`orc ci: nothing to do (${ev.reason})`); return { ok: true, action: 'ignore', reason: ev.reason }; }
  if (opts.mode !== 'auto' && opts.mode !== ev.kind) {
    log(`orc ci: mode is ${opts.mode}; ignoring a ${ev.kind} event`);
    return { ok: true, action: 'ignore', reason: `mode ${opts.mode}` };
  }
  const api = makeApi({ env, fetch: f });
  if (!api.token) {
    log('orc ci: GITHUB_TOKEN is not set (pass github-token to the action)');
    return { ok: false, action: 'error', error: 'no GITHUB_TOKEN' };
  }
  const secrets = [env.GITHUB_TOKEN, env.GH_TOKEN, env.CLAUDE_CODE_OAUTH_TOKEN, env.CODEX_ACCESS_TOKEN].filter((s) => s && s.length > 6);
  const redact = (t) => secrets.reduce((s, x) => s.split(x).join('***'), String(t ?? ''));
  const cfg = ciConfig(dir, opts);
  const ctx = { api, cwd: dir, cfg, opts, engineFactory, log: (t) => log(redact(t)), env, redact };
  try {
    return ev.kind === 'review' ? await reviewPR(ev, ctx) : await fixIssue(ev, ctx);
  } catch (e) {
    ctx.log(`orc ci: ${e.message}`);
    return { ok: false, action: ev.kind, error: redact(e.message) };
  }
}

// `node src/ci.js` works too, before `orc ci` is wired into bin/orc.js.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCI().then((r) => process.exit(r.ok ? 0 : 1), (e) => { console.error(e.message); process.exit(1); });
}
