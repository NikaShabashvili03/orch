// Every agent call and check is a task on the board, with a status, its tool calls, prompt
// and result. An orchestrator run is a workflow, shaped like Claude Code's: named phases
// (Plan → Execute → Verify), each with its agents. Three views read the board:
//   statusLines   the live block above the input ("✻ Running workflow…")
//   panelLines    the one-line task panel under the input (↓ focuses it, Enter opens)
//   workflowsView /workflows (ctrl+o): runs → phases → agents → one agent's detail
import { k, tag, agentColor, fmtDur, fmtTok, short, padV, wrap, visible, fit as fitTo } from './ui.js';
import { renderMarkdown } from './md.js';
import { modelLabel } from './models.js';

const SPIN = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];
const DOT = ['◐', '◓', '◑', '◒'];
let seq = 0;

export const PHASES = [
  { title: 'Plan', detail: 'the planner writes the plan; another model reviews it' },
  { title: 'Execute', detail: 'each step goes to the agent best suited for it' },
  { title: 'Verify', detail: 'checks, cross-model review, fix rounds' },
];
const PHASE_OF = { plan: 'Plan', exec: 'Execute', check: 'Verify', review: 'Verify' };

// "add a login page to the app" → "add-login-page-app"
export function slug(text) {
  const stop = new Set(['a', 'an', 'the', 'to', 'of', 'in', 'on', 'for', 'and', 'with', 'please']);
  const words = String(text).toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, ' ').split(/\s+/).filter((w) => w && !stop.has(w));
  return words.slice(0, 4).join('-').slice(0, 40) || 'workflow';
}

export class Board {
  constructor() {
    this.history = []; // earlier workflow runs of this process, newest last
    this.reset();
  }
  reset(title = '', kind = '') {
    this.title = title;
    this.kind = kind;
    this.name = kind === 'orch' ? slug(title) : '';
    this.description = '';
    this.phases = kind === 'orch' ? PHASES.map((p) => ({ ...p })) : [];
    this.items = [];
    this.start = Date.now();
    this.ended = 0;
    this.paused = false;
  }
  // The phases of a run: Plan first and Verify last are orc's own (the planning calls; the checks
  // and reviews), the ones in between are what the planner chose (Audit, Implement, ...).
  setPhases(list = []) {
    const mid = (list.length ? list : [PHASES[1]]).map((p) => ({ title: p.title, detail: p.detail || '' }));
    this.phases = [{ ...PHASES[0] }, ...mid, { ...PHASES[2] }];
  }
  // An agent in a phase nobody announced gets one: before Verify.
  ensurePhase(title) {
    if (this.kind !== 'orch' || !title || this.phases.some((p) => p.title === title)) return;
    this.phases.splice(Math.max(1, this.phases.length - 1), 0, { title, detail: '' });
  }
  // A new turn. Side questions (/btw) that are still running stay on the board.
  begin(title, kind) {
    if (this.kind === 'orch' && this.items.some((i) => !i.side)) {
      this.history.push(this.snapshot());
      if (this.history.length > 10) this.history.shift();
    }
    const side = this.items.filter((i) => i.side && i.status === 'running');
    this.reset(title, kind);
    this.items.push(...side);
  }
  snapshot() {
    const { title, kind, name, description, phases, start, ended, paused } = this;
    return { title, kind, name, description, phases, start, ended: ended || Date.now(), paused, items: this.items.filter((i) => !i.side) };
  }
  end() {
    this.ended = Date.now();
    for (const i of this.items) if (i.status === 'running' && !i.side) { i.status = 'cancelled'; i.end = Date.now(); }
  }
  add(o) {
    const it = {
      id: ++seq, key: o.key || `#${seq}`, title: o.title || '', agent: o.agent || '', model: o.model || '',
      effort: o.effort || '', role: o.role || '', phase: o.phase || PHASE_OF[o.role] || '', status: o.status || 'pending', side: !!o.side,
      start: 0, end: 0, attempts: 0, activity: [], last: '', prompt: '', output: '', error: '', total: null,
      ctrl: null, stopReq: false, restartReq: false,
    };
    this.items.push(it);
    if (!it.side) this.ensurePhase(it.phase);
    return it;
  }
  get(key) { return this.items.find((i) => i.key === key); }
  pending(key, o) { return this.get(key) || this.add({ key, ...o }); }
  run(it, o = {}) {
    Object.assign(it, o, { status: 'running', start: Date.now(), end: 0, error: '', stopReq: false, restartReq: false });
    if (!it.phase) it.phase = PHASE_OF[it.role] || '';
    it.attempts++;
    if (it.attempts > 1) it.activity.push({ t: Date.now(), text: `── attempt ${it.attempts} ──`, state: 'sep' });
  }
  // A tool call. The previous one is finished once the next one starts.
  act(it, text) {
    const prev = it.activity[it.activity.length - 1];
    if (prev && prev.state === 'running') prev.state = 'done';
    it.activity.push({ t: Date.now(), text, state: 'running' });
    if (it.activity.length > 400) it.activity.shift();
    it.last = text;
  }
  done(it, o = {}) {
    const { usage, ...rest } = o;
    Object.assign(it, rest, { end: Date.now(), last: '', ctrl: null });
    const prev = it.activity[it.activity.length - 1];
    if (prev && prev.state === 'running') prev.state = it.status === 'done' ? 'done' : 'failed';
    if (usage) it.total = sumUsage(it.total, usage);
  }
  // x in /workflows: stop one agent (it counts as failed, like Claude's agent() → null).
  stop(it) {
    if (it?.status !== 'running' || !it.ctrl) return false;
    it.stopReq = true;
    it.ctrl.abort();
    return true;
  }
  // r in /workflows: stop the agent and start it again with the same prompt.
  restart(it) {
    if (it?.status !== 'running' || !it.ctrl) return false;
    it.restartReq = true;
    it.ctrl.abort();
    return true;
  }
  get running() { return this.items.filter((i) => i.status === 'running'); }
  get busy() { return this.running.length > 0; }
  tokens(items = this.items) { return items.reduce((n, i) => n + (i.total ? i.total.in + i.total.out : 0), 0); }
}
const sumUsage = (a, b) => ({ in: (a?.in || 0) + (b.in || 0), out: (a?.out || 0) + (b.out || 0), cached: (a?.cached || 0) + (b.cached || 0) });

export const board = new Board();

function icon(it, frame) {
  switch (it.status) {
    case 'running': return k.cyan(DOT[frame % DOT.length]);
    case 'done': return k.green('✔');
    case 'failed': return k.red('✖');
    case 'blocked': return k.yellow('!');
    case 'skipped': return k.gray('⊘');
    case 'cancelled': return k.gray('■');
    default: return k.gray('○');
  }
}
// "Gemini Neon·xhigh": the model by name, in the agent's color, and its effort.
const who = (it) => (it.agent ? `${agentColor(it.agent, modelLabel(it.agent, it.model))}${it.effort ? k.gray(`·${it.effort}`) : ''}` : k.gray(it.role || ''));
const took = (it) => (it.start ? fmtDur((it.end || Date.now()) - it.start) : '');
// Claude names a re-run agent "label (retry 1)".
const label = (it) => `${it.title || it.key}${it.attempts > 1 ? k.gray(` (retry ${it.attempts - 1})`) : ''}`;

// Phases with their agents and a status: running, done, failed, pending.
export function phaseRows(run) {
  return run.phases.map((p) => {
    const items = run.items.filter((i) => i.phase === p.title && !i.side);
    const count = (s) => items.filter((i) => i.status === s).length;
    const status = count('running') ? 'running' : count('failed') ? 'failed'
      : items.length && items.every((i) => i.status !== 'pending') ? (count('cancelled') ? 'cancelled' : 'done') : 'pending';
    return { ...p, items, status, running: count('running'), done: count('done'), failed: count('failed') };
  });
}
export const runStatus = (run) => (run.items.some((i) => i.status === 'running' && !i.side) ? 'running'
  : run.paused ? 'paused'
    : run.items.some((i) => i.status === 'failed') ? 'failed'
      : run.items.some((i) => i.status === 'cancelled') ? 'stopped' : run.ended ? 'done' : 'running');
const STATUS_ICON = { running: 'running', done: 'done', failed: 'failed', paused: 'blocked', stopped: 'cancelled' };

// The live block above the input.
export function statusLines(b, cols, frame) {
  const running = b.running;
  if (!running.length) return [];
  const main = running.filter((i) => !i.side);
  const tok = b.tokens();
  const elapsed = fmtDur(Date.now() - (main.length ? b.start : running[0].start));
  const spin = k.mag(SPIN[frame % SPIN.length]);

  if (b.kind === 'orch' && main.length) {
    const hint = [elapsed, tok ? `↓ ${fmtTok(tok)} tokens` : '', 'esc to interrupt'].join(' · ');
    const lines = [`${spin} ${k.mag(`Running workflow ${b.name}…`)} ${k.gray(`(${hint})`)}`];
    const shown = main.slice(0, 4);
    const tw = Math.min(36, Math.max(...shown.map((i) => visible(label(i)).length)) + 1);
    shown.forEach((it, n) => {
      const tail = [took(it), it.last ? short(it.last, Math.max(10, cols - tw - 40)) : ''].filter(Boolean).join(' · ');
      lines.push(`  ${n ? ' ' : k.gray('⎿')}  ${icon(it, frame)} ${padV(short(label(it), tw), tw)} ${padV(who(it), 22)} ${k.gray(tail)}`);
    });
    if (main.length > 4) lines.push(k.gray(`      … ${main.length - 4} more running`));
    return lines;
  }

  const verb = main.some((i) => i.role === 'plan') ? 'Planning'
    : main.some((i) => i.role === 'review') ? 'Reviewing'
      : main.some((i) => i.role === 'check') ? 'Checking'
        : main.length ? 'Working' : 'Answering';
  const hint = [elapsed, tok ? `↓ ${fmtTok(tok)} tokens` : '', main.length ? 'esc to interrupt' : ''].filter(Boolean).join(' · ');
  const lines = [`${spin} ${k.mag(`${verb}…`)} ${k.gray(`(${hint})`)}`];
  const shown = b.items.slice(-6);
  if (shown.length === 1) {
    const it = shown[0];
    lines.push(`  ${k.gray('⎿')}  ${who(it)}${it.last ? k.gray(`  ${short(it.last, cols - 30)}`) : ''}`);
    return lines;
  }
  const tw = Math.min(40, Math.max(...shown.map((i) => i.title.length)) + 1);
  shown.forEach((it, n) => {
    const tail = [took(it), it.status === 'running' && it.last ? short(it.last, Math.max(10, cols - tw - 34)) : ''].filter(Boolean).join(' · ');
    lines.push(`  ${n ? ' ' : k.gray('⎿')}  ${icon(it, frame)} ${padV(short(it.title, tw), tw)} ${padV(who(it), 22)} ${k.gray(tail)}`);
  });
  return lines;
}

// The run shown in the task panel: the live workflow, else the last one (for 10 minutes).
export function panelRun(b) {
  if (b.kind === 'orch' && b.items.some((i) => !i.side)) return b;
  const last = b.history[b.history.length - 1];
  return last && Date.now() - last.ended < 10 * 60e3 ? last : null;
}

// The task panel under the input: a one-line progress summary of the workflow.
export function panelLines(b, cols, frame, focused) {
  const run = panelRun(b);
  if (!run) return [];
  const phases = phaseRows(run);
  const st = runStatus(run);
  const cur = phases.find((p) => p.status === 'running') || [...phases].reverse().find((p) => p.items.length) || phases[0];
  const agents = run.items.filter((i) => !i.side && i.agent);
  const where = st === 'running' ? `${cur.title} ${phases.indexOf(cur) + 1}/${phases.length}` : st;
  const size = agents.length > 25 ? k.yellow(' · Large workflow') : '';
  const text = `${icon({ status: STATUS_ICON[st] }, frame)} ${k.bold(run.name)} ${k.gray('·')} ${where} ${k.gray(`· ${agents.length} agent${agents.length === 1 ? '' : 's'} · ${fmtDur((st !== 'running' && run.ended ? run.ended : Date.now()) - run.start)} · ↓ ${fmtTok(b.tokens(agents))}`)}${size}`;
  return [focused ? `${k.cyan('❯')} ${text}${k.cyan('  enter to view · esc to leave')}` : `  ${text}${k.gray('  ↓ to manage')}`];
}

// ── /workflows ─────────────────────────────────────────────────────────
const FILTERS = ['all', 'running', 'done', 'failed'];

// actions: { pause(), resume() → bool, stopAll() }
export function workflowsView(b, actions = {}) {
  const runs = () => [...b.history, ...(b.kind === 'orch' && b.items.some((i) => !i.side) ? [b] : [])];
  // Levels, as in Claude Code: the run list (when there is more than one), a run's phases,
  // a phase's agents, one agent. Esc or ← goes back one level.
  const stack = [];
  const first = runs();
  if (first.length > 1) stack.push({ level: 'runs', sel: first.length - 1 });
  else if (first.length) {
    const run = first[first.length - 1];
    stack.push({ level: 'run', run, sel: Math.max(0, phaseRows(run).findIndex((p) => p.status === 'running')) });
  } else {
    stack.push({ level: 'tasks', sel: Math.max(0, b.items.findIndex((i) => i.status === 'running')) }); // direct turns: no phases
  }
  let scroll = 0;
  let filter = 'all';
  let frame = 0;
  let flash = '';
  const top = () => stack[stack.length - 1];

  const agentsOf = (run, phaseTitle) => run.items.filter((i) => !i.side && i.phase === phaseTitle
    && (filter === 'all' || i.status === filter || (filter === 'failed' && i.status === 'cancelled')));

  function agentDetail(it, w, full) {
    const L = [];
    const add = (s = '') => L.push(...wrap(s, w));
    add(`${icon(it, frame)} ${k.bold(label(it))}`);
    add(k.gray([it.agent, it.model, it.effort && `effort ${it.effort}`, it.status, took(it),
      it.total && `${fmtTok(it.total.in + it.total.out)} new · ${fmtTok(it.total.cached)} cached`].filter(Boolean).join(' · ')));
    if (it.error) { add(); add(k.red(it.error)); }
    add();
    add(k.bold('Prompt'));
    const p = (it.prompt || '(not started yet)').split('\n');
    const pn = full ? p.length : 6;
    for (const l of p.slice(0, pn)) add(k.gray(`  ${l}`));
    if (p.length > pn) add(k.gray(`  … ${p.length - pn} more lines · enter to expand`));
    const calls = it.activity.filter((a) => full || a.state !== 'sep');
    if (calls.length) {
      add();
      add(k.bold(full ? 'Tool calls' : 'Recent tool calls'));
      for (const a of full ? calls : calls.slice(-12)) {
        if (a.state === 'sep') { add(k.gray(`  ${a.text}`)); continue; }
        const mark = a.state === 'running' && it.status === 'running' ? k.cyan('◐') : a.state === 'failed' ? k.red('✖') : k.green('⏺');
        add(`  ${mark} ${a.text}`);
      }
    }
    if (it.output) {
      add();
      add(k.bold('Result'));
      const r = renderMarkdown(it.output).split('\n');
      const rn = full ? r.length : 20;
      for (const l of r.slice(0, rn)) add(`  ${l}`);
      if (r.length > rn) add(k.gray(`  … ${r.length - rn} more lines · enter to expand`));
    }
    return L;
  }

  function phaseSummary(p, w) {
    const L = [];
    const add = (s = '') => L.push(...wrap(s, w));
    add(`${icon({ status: p.status }, frame)} ${k.bold(p.title)}  ${k.gray(`${p.items.length} agent${p.items.length === 1 ? '' : 's'}`)}`);
    add(k.gray(p.detail));
    add();
    if (!p.items.length) add(k.gray('no agents yet'));
    const tw = Math.max(10, w - 30);
    for (const it of p.items) add(`${icon(it, frame)} ${padV(short(label(it), tw), tw)} ${padV(who(it), 22)} ${k.gray(took(it))}`);
    return L;
  }

  const row = (sel, i, line) => (i === sel ? `${k.cyan('❯')} ${k.bold(line)}` : `  ${line}`);

  // The current level's list (left) and the selection's details (right).
  function body(lw, rw) {
    const t = top();
    if (t.level === 'runs') {
      const rs = runs();
      t.sel = Math.min(t.sel, rs.length - 1);
      const left = rs.map((r, i) => row(t.sel, i, `${icon({ status: STATUS_ICON[runStatus(r)] }, frame)} ${short(r.name, lw - 6)}`));
      const r = rs[t.sel];
      const right = r ? [k.bold(r.name), ...wrap(k.gray(r.title), rw), '',
        ...phaseRows(r).map((p) => `${icon({ status: p.status }, frame)} ${padV(p.title, 9)} ${k.gray(`${p.items.length} agent${p.items.length === 1 ? '' : 's'}`)}`)] : [];
      return { left, right };
    }
    if (t.level === 'run') {
      const ph = phaseRows(t.run);
      t.sel = Math.min(t.sel, ph.length - 1);
      const left = ph.map((p, i) => row(t.sel, i, `${icon({ status: p.status }, frame)} ${i + 1}. ${p.title}${p.items.length ? k.gray(`  ${p.items.length} agent${p.items.length === 1 ? '' : 's'}`) : ''}`));
      return { left, right: ph[t.sel] ? phaseSummary(ph[t.sel], rw) : [] };
    }
    if (t.level === 'phase' || t.level === 'tasks') {
      const list = t.level === 'tasks' ? b.items : agentsOf(t.run, t.phase);
      t.sel = Math.min(t.sel, Math.max(0, list.length - 1));
      const left = list.map((it, i) => row(t.sel, i, `${icon(it, frame)} ${short(label(it), lw - 6)}`));
      if (!list.length) left.push(k.gray(`  no ${filter === 'all' ? '' : `${filter} `}agents${t.level === 'tasks' ? ' yet' : ''}`));
      return { left, right: list[t.sel] ? agentDetail(list[t.sel], rw, false) : [] };
    }
    return { left: null, right: agentDetail(t.agent, lw + rw + 2, t.full) };
  }

  const selected = () => {
    const t = top();
    if (t.level === 'agent') return t.agent;
    if (t.level === 'phase') return agentsOf(t.run, t.phase)[t.sel];
    if (t.level === 'tasks') return b.items[t.sel];
    return null;
  };

  return {
    render(cols, rows) {
      frame++;
      const t = top();
      const run = t.run || (t.level === 'runs' ? runs()[t.sel] : null);
      const out = [];
      if (run) {
        const st = runStatus(run);
        const crumbs = [k.bold(' Workflows'), t.level !== 'runs' && k.bold(run.name), (t.level === 'phase' || t.level === 'agent') && t.phase,
          t.level === 'agent' && short(t.agent.title, 30)].filter(Boolean).join(k.gray(' › '));
        const agents = run.items.filter((i) => !i.side && i.agent);
        const right = k.gray(`${st} · ${agents.length} agents · ${fmtDur((st !== 'running' && run.ended ? run.ended : Date.now()) - run.start)} · ↓ ${fmtTok(b.tokens(agents))} tokens `);
        out.push(padV(fitTo(crumbs, cols - visible(right).length - 3), cols - visible(right).length - 1) + right);
        if (t.level !== 'runs') out.push(k.gray(` ${short(run.description || run.title, cols - 3)}`));
      } else {
        const right = k.gray(`${b.items.length} tasks · ↓ ${fmtTok(b.tokens())} tokens `);
        out.push(padV(`${k.bold(' Tasks')} ${k.gray('·')} ${short(b.title || '(nothing has run yet)', cols - 40)}`, cols - visible(right).length - 1) + right);
      }
      out.push(k.gray('─'.repeat(cols - 1)));
      const bodyRows = rows - out.length - 2;
      const lw = Math.min(40, Math.max(26, Math.floor(cols / 3)));
      const rw = cols - lw - 4;
      const { left, right: detail } = body(lw, rw);
      scroll = Math.max(0, Math.min(scroll, detail.length - bodyRows));
      if (!left) {
        for (let r = 0; r < bodyRows; r++) out.push(` ${detail[scroll + r] || ''}`);
      } else {
        const firstRow = Math.max(0, Math.min((t.sel || 0) - Math.floor(bodyRows / 2), left.length - bodyRows));
        for (let r = 0; r < bodyRows; r++) out.push(`${padV(left[firstRow + r] || '', lw)} ${k.gray('│')} ${detail[scroll + r] || ''}`);
      }
      out.push(k.gray('─'.repeat(cols - 1)));
      const st = run ? runStatus(run) : '';
      const keys = t.level === 'agent'
        ? ['j/k scroll', `enter ${t.full ? 'collapse' : 'expand'}`, 'x stop', 'r restart', 'esc back']
        : ['↑↓ select', t.level === 'tasks' ? 'j/k scroll' : 'enter open', stack.length > 1 ? 'esc back' : 'esc close',
          t.level === 'phase' && `f filter: ${filter}`, (t.level === 'phase' || t.level === 'tasks') && 'x stop agent', (t.level === 'phase' || t.level === 'tasks') && 'r restart',
          t.level === 'run' && 'x stop workflow', t.level !== 'runs' && t.level !== 'tasks' && `p ${st === 'running' ? 'pause' : 'resume'}`].filter(Boolean);
      out.push(flash ? ` ${k.yellow(flash)}` : k.gray(` ${keys.join(' · ')}`));
      flash = '';
      return out;
    },
    // Returns 'close' to leave the view.
    onKey(s, key = {}) {
      const t = top();
      const name = key.name;
      if (name === 'escape' || name === 'left' || s === 'q') {
        if (stack.length === 1) return 'close';
        stack.pop();
        scroll = 0;
        return null;
      }
      const open = name === 'return' || name === 'enter' || name === 'right';
      if (t.level === 'agent') {
        if (s === 'j' || name === 'down') scroll++;
        else if (s === 'k' || name === 'up') scroll = Math.max(0, scroll - 1);
        else if (name === 'pagedown' || name === 'space') scroll += 10;
        else if (name === 'pageup') scroll = Math.max(0, scroll - 10);
        else if (open) { t.full = !t.full; scroll = 0; }
      } else {
        const n = t.level === 'runs' ? runs().length : t.level === 'run' ? phaseRows(t.run).length
          : t.level === 'tasks' ? b.items.length : agentsOf(t.run, t.phase).length;
        if (name === 'up') { t.sel = (t.sel + Math.max(1, n) - 1) % Math.max(1, n); scroll = 0; }
        else if (name === 'down') { t.sel = (t.sel + 1) % Math.max(1, n); scroll = 0; }
        else if (s === 'j') scroll++;
        else if (s === 'k') scroll = Math.max(0, scroll - 1);
        else if (name === 'pagedown' || name === 'space') scroll += 10;
        else if (name === 'pageup') scroll = Math.max(0, scroll - 10);
        else if (open && n) {
          if (t.level === 'runs') stack.push({ level: 'run', run: runs()[t.sel], sel: 0 });
          else if (t.level === 'run') stack.push({ level: 'phase', run: t.run, phase: phaseRows(t.run)[t.sel].title, sel: 0 });
          else stack.push({ level: 'agent', run: t.run, phase: t.phase, agent: selected(), full: false });
          scroll = 0;
        } else if (s === 'f' && t.level === 'phase') { filter = FILTERS[(FILTERS.indexOf(filter) + 1) % FILTERS.length]; t.sel = 0; }
      }
      const live = !t.run || t.run === b;
      if (s === 'x') {
        if (t.level === 'run' || t.level === 'runs') {
          if (live && b.busy) { actions.stopAll?.(); flash = 'Stopping the workflow…'; } else flash = 'The workflow is not running.';
        } else flash = b.stop(selected()) ? 'Stopping the agent…' : 'Only a running agent can be stopped.';
      } else if (s === 'r' && t.level !== 'run' && t.level !== 'runs') {
        flash = b.restart(selected()) ? 'Restarting the agent…' : 'Only a running agent can be restarted.';
      } else if (s === 'p' && t.level !== 'runs' && t.level !== 'tasks') {
        if (live && b.busy) { b.paused = true; actions.pause?.(); flash = 'Paused · p resumes'; }
        else flash = actions.resume?.() ? 'Resuming…' : 'Nothing to resume.';
      }
      return null;
    },
  };
}

// Ctrl+O and /tasks open the same view.
export const tasksView = workflowsView;
