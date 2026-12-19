// The workflow, run by code rather than by any model:
// plan → (critique) → approve → execute steps (parallel where safe) → verify → fix → review → summary.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runAgent, available, extractJSON, EFFORTS } from './agents.js';
import { MODES } from './config.js';
import { repoMap } from './repo.js';
import { Shadow } from './snapshot.js';
import { sh, tail } from './proc.js';
import * as P from './prompts.js';
import { catalog, fitEffort, modelLabel } from './models.js';
import { memoryText } from './memory.js';
import { Vault } from './vault.js';
import { notify, shouldNotify } from './notify.js';
import { isLimitError, markLimited, limitedNow, limitedUntil, fallbackAgent, recordCall } from './limits.js';
import { loadHistory, applyRouter, routerNote } from './router.js';
import { loadSkills, skillsIndex, matchSkills, inlineSkills } from './skills.js';
import { loadMcp } from './mcp.js';
import { loadPermissions, checkChanges, restoreFiles, guardSnapshot, guardRestore, promptNote } from './permissions.js';
import { createWorktree, collectChanges, applyChanges, removeWorktree, bestOfN } from './worktree.js';
import { loadRoles, rolesForPlanner, applyRole, runHooks } from './extend.js';
import { getScreen, k, tag, agentColor, log, note, ask, fmtDur, fmtTok, short, usageStr, wrap } from './ui.js';
import { board, slug } from './board.js';
import { renderMarkdown, bullet } from './md.js';
import { launchDialog, verifyText, choiceDialog } from './launch.js';
import { installExtras, ledgerLine } from './engine-extras.js';
import { DEFAULT_PHASE, phasesOf, phaseOf } from './phases.js';

export { ledgerLine }; // the REPL and the commands import it from here

const FINISHED = new Set(['done', 'skipped']);
const arr = (v) => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);
const idx = (e) => EFFORTS.indexOf(e);
const clampEffort = (e, min, max) => EFFORTS[Math.min(Math.max(idx(e) < 0 ? 1 : idx(e), idx(min)), idx(max))];
const bump = (e) => EFFORTS[Math.min(idx(e) + 1, EFFORTS.length - 1)];
const normPath = (f) => f.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
const meta = (...parts) => k.gray(parts.filter(Boolean).join(' · '));

export const PERM_MODES = ['default', 'acceptEdits', 'plan', 'auto'];

export { DEFAULT_PHASE, phasesOf, phaseOf }; // the phases of a plan: phases.js

// Clear-cut requests, decided without a model: imperative coding verbs are tasks, a
// wh-question ending in a question mark is a question. Anything else returns '' (ask the model).
const TASK_VERBS = /^(please\s+)?(add|fix|implement|create|write|refactor|rename|remove|delete|update|change|make|build|move|convert|migrate|replace|optimi[sz]e|upgrade|install|set ?up|generate|translate|clean ?up|split|extract|integrate|დაამატე|გაასწორე|შექმენი|გააკეთე|დაწერე|წაშალე|შეცვალე|გადაიტანე|ააწყე|გადაწერე|დააყენე|ჩაამატე)(?=\s|$)/iu;
const QUESTION = /^(what|why|how|where|which|who|when|is|are|does|do|can|could|should|explain|რა|რატომ|როგორ|სად|რომელი|ვინ|როდის|ახსენი)(?=\s|$)/iu;
export function quickTriage(task = '') {
  const t = String(task).trim();
  if (TASK_VERBS.test(t)) return 'task';
  if (/\?\s*$/.test(t) && QUESTION.test(t) && !/\b(and|then)\s+(add|fix|change|make|write|update|create)\b/i.test(t)) return 'question';
  return '';
}

// A check that fails because it cannot run at all (as opposed to failing tests): returns the reason.
export function brokenCheck(out = '', code = 1) {
  const t = String(out);
  const m = t.match(/Missing script: "?[\w:-]+"?|is not recognized as an internal or external command|command not found|No such file or directory.*(?:npm|node|pnpm|yarn)|Cannot find module '[^']*\b(?:jest|vitest|mocha|ts-node)\b|ENOENT[^\n]*spawn/i);
  if (m) return m[0];
  return code === 127 || (code === 9009 && /not recognized/i.test(t)) ? `exit ${code}` : '';
}

export class Engine {
  constructor(cwd, cfg) {
    this.cwd = cwd;
    this.cfg = cfg;
    this.shadow = new Shadow(cwd);
    // Shared memory between agents: an Obsidian vault in .orc/vault (see vault.js).
    this.vault = cfg.vault === false ? null : new Vault(cwd);
    this.stateFile = path.join(cwd, '.orc', 'state.json');
    this.state = this.load();
    this.session = []; // every agent call made in this process
    this.only = null; // restrict the team to one agent
    this.ctrl = null;
    this.seq = 0;
    this.convo = []; // short summaries of recent turns, passed to direct-mode prompts
    // Permission mode, cycled with Shift+Tab as in Claude Code: default · acceptEdits · plan · auto.
    this.permMode = PERM_MODES.includes(cfg.defaultMode) ? cfg.defaultMode : 'default';
    if (cfg.run === 'plan') { cfg.run = 'orch'; this.permMode = 'plan'; } // older configs
    this.autoRetried = new Set();
  }
  // auto mode never asks anything; accept edits skips the "Run workflow?" dialog.
  get noAsk() { return this.permMode === 'auto'; }
  get noLaunchDialog() { return this.permMode === 'auto' || this.permMode === 'acceptEdits'; }

  get mode() { return MODES[this.cfg.mode] || MODES.normal; }
  get busy() { return !!this.ctrl || !!this.sideCtrl; }
  get aborted() { return !!this.ctrl?.signal.aborted; }
  // What agents are told the work is: the planner's English restatement, else the user's words.
  goal() { return this.state?.plan?.goal || this.state?.task || ''; }
  // Esc stops what runs in front; a workflow in the background (Ctrl+B) keeps going.
  interrupt() { if (!this.bg) this.ctrl?.abort(); this.sideCtrl?.abort(); }
  // p in /workflows: stop the workflow but keep its progress; /run (or p again) continues.
  pause() { this.ctrl?.abort(); }

  // Agents that may execute steps: one forced executor, or the whole team.
  team() {
    const av = available(this.cfg);
    if (this.only) return av.filter((a) => a === this.only);
    const ex = this.cfg.executor;
    if (ex && ex !== 'auto' && av.includes(ex)) return [ex];
    return av;
  }
  plannerAgent() {
    const av = available(this.cfg);
    if (this.only && av.includes(this.only)) return this.only;
    return av.includes(this.cfg.planner) ? this.cfg.planner : av[0];
  }
  pickOther(team, not) { return ['claude', 'codex', 'gemini'].find((a) => team.includes(a) && a !== not) || not; }
  execModel(agent) { return this.cfg.executor === agent ? this.cfg.executorModel || '' : ''; }
  // The model a step runs on, and how it is shown: "Gemini Neon·xhigh", not "gemini·xhigh".
  stepModel(s) { return (s.model ?? this.execModel(s.agent)) || this.cfg.agents[s.agent]?.model || ''; }
  who(agent, model, effort) {
    const id = model || this.cfg.agents[agent]?.model || '';
    return `${agentColor(agent, modelLabel(agent, id))}${effort ? k.gray(`·${effort}`) : ''}`;
  }
  nameOf(agent, model) { return modelLabel(agent, model || this.cfg.agents[agent]?.model || ''); }
  stepEffort(s) {
    if (s.fixed) return s.effort;
    if (this.cfg.effort && this.cfg.effort !== 'auto') return this.cfg.effort;
    return clampEffort(s.effort, this.mode.minExec, this.mode.maxExec);
  }

  load() {
    try { return JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { return null; }
  }
  save() {
    if (!this.state) return;
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 1));
  }

  // One agent call. It shows up as a task on the board (live block and Ctrl+O view);
  // `key` reuses a task (a step's retries and fixes), `echo` prints tool calls to the chat.
  async call(args) {
    const { agent, role, prompt, effort: wanted, label, model, key, title, side, signal, echo, files = [], images: sideImages = [], cwd: runCwd, perm, ask } = args;
    // Subscription limit: hand the call to another agent instead of failing.
    const tried = args.tried || [];
    if (limitedNow(agent)) {
      const next = fallbackAgent(agent, available(this.cfg).filter((a) => a !== agent && !tried.includes(a)));
      if (next) {
        log(k.yellow(`  ⎿  ${this.nameOf(agent, model)} is at its subscription limit · using ${this.nameOf(next, '')}`));
        return this.call({ ...args, agent: next, model: '', tried: [...tried, agent] });
      }
    }
    // Some models lack the top levels (Gemini Carbon has no xhigh): use the nearest one below.
    const id0 = model || this.cfg.agents[agent]?.model;
    const known = id0 && catalog([agent]).find((e) => e.model === id0);
    const effort = known ? fitEffort(wanted, known.efforts) : wanted;
    const it = key ? board.pending(key, { title: title || label, agent, role }) : board.add({ title: title || label, agent, role, side });
    const notes = memoryText(this.cwd);
    let vault = '';
    try { vault = side ? '' : this.vault?.context(files) || ''; } catch { /* the vault is a help, never a blocker */ }
    let rules = null;
    try { rules = loadPermissions(this.cwd); } catch { /* defaults only inside permissions.js */ }
    const pnote = rules ? promptNote(rules) : '';
    // Skills (.orc/skills/*/SKILL.md): an index always, the full text when the task names one.
    let skills = '';
    try {
      const sk = side ? [] : loadSkills(this.cwd);
      if (sk.length) skills = [inlineSkills(matchSkills(sk, `${this.state?.task || ''} ${title || ''}`)), skillsIndex(sk)].filter(Boolean).join('\n\n');
    } catch { /* optional */ }
    const full = `${notes ? `PROJECT NOTES (ORC.md, follow them):\n${notes}\n\n` : ''}${vault ? `SHARED MEMORY (what earlier agents did and learned):\n${vault}\n\n` : ''}${skills ? `${skills}\n\n` : ''}${pnote ? `${pnote}\n\n` : ''}${prompt}`;
    let mcp = {};
    try { mcp = loadMcp(this.cwd); } catch { /* bad file */ }
    const parent = signal || this.ctrl?.signal;
    let r;
    // Each agent has its own stop switch, so /workflows can stop (x) or restart (r) one agent.
    for (;;) {
      const own = new AbortController();
      const relay = () => own.abort();
      parent?.addEventListener('abort', relay, { once: true });
      if (parent?.aborted) own.abort();
      board.run(it, { agent, effort, role, prompt, model: (id0 || '').replace('{effort}', effort), ctrl: own });
      note(`… ${label}`);
      r = await runAgent(agent, this.cfg, {
        prompt: full, role, effort, model, cwd: runCwd || this.cwd, signal: own.signal, perm: perm || this.permMode, mcp, rules, images: side ? sideImages : this.images || [],
        cmds: !!ask,
        // Two limits: the whole call (a cap for runaways), and silence (a stuck agent). A step that
        // keeps working is not cut off at 20 minutes any more.
        timeoutMs: this.cfg.stepTimeoutMin * 60000,
        idleMs: (this.cfg.stepIdleMin || 0) * 60000,
        onActivity: (a) => { board.act(it, a); if (echo) log(`${k.green('⏺')} ${a}`); },
      });
      parent?.removeEventListener('abort', relay);
      const restart = it.restartReq && !parent?.aborted;
      const stopped = it.stopReq && !parent?.aborted;
      const aborted = parent?.aborted;
      board.done(it, {
        status: r.ok ? 'done' : aborted ? 'cancelled' : 'failed', output: prettyResult(r.text),
        error: r.ok ? '' : restart ? 'restarted' : stopped ? 'stopped from /workflows' : aborted ? 'interrupted' : r.error, usage: r.usage, model: r.model || it.model,
      });
      if (!restart) {
        if (stopped) r = { ...r, ok: false, error: 'stopped from /workflows' };
        break;
      }
      this.session.push({ agent, role, effort, model: r.model, ms: r.ms, ...r.usage, cost: r.cost, ok: false });
    }
    const entry = { agent, role, effort, model: r.model, ms: r.ms, ...r.usage, cost: r.cost, ok: r.ok };
    this.session.push(entry);
    this.state?.ledger?.push(entry);
    try { recordCall({ agent, model: r.model, role, usage: r.usage, ms: r.ms, ok: r.ok, project: this.cwd }); } catch { /* stats only */ }
    if (!r.ok && !parent?.aborted && !it.stopReq) {
      const lim = isLimitError(agent, `${r.error || ''}\n${r.text || ''}`);
      if (lim.limited || limitedNow(agent)) {
        const until = lim.limited ? markLimited(agent, lim.resetsAt) : limitedUntil(agent);
        const next = fallbackAgent(agent, available(this.cfg).filter((a) => a !== agent && !tried.includes(a)));
        log(k.yellow(`  ⎿  ${this.nameOf(agent, model)} hit its subscription limit${until ? ` (until ${new Date(until).toLocaleTimeString()})` : ''}${next ? ` · retrying with ${this.nameOf(next, '')}` : ' · no other agent available'}`));
        if (next) return this.call({ ...args, agent: next, model: '', tried: [...tried, agent] });
      }
    }
    return { ...r, agent };
  }

  // Telegram (/remote): the question goes to the phone too; whichever answers first wins.
  async withPhone(local, text, options) {
    const r = this.remote;
    if (!r?.paired?.()) return local;
    const phone = r.ask(text, options).then((v) => v ?? new Promise(() => {})).catch(() => new Promise(() => {}));
    const win = await Promise.race([local.then((v) => ({ v, from: 'here' })), phone.then((v) => ({ v, from: 'phone' }))]);
    if (win.from === 'phone') {
      getScreen()?.cancelCapture(win.v);
      log(k.gray(`  ⎿  answered from the phone: ${options.find((o) => o.key === win.v)?.label || win.v}`));
    }
    return win.v;
  }

  // Model router (router.js): this project's history decides which model gets each step.
  routerHint(team) {
    if ((this.cfg.router || 'auto') === 'off') return '';
    try { return routerNote(this.history = loadHistory({ cwd: this.cwd }), team); } catch { return ''; }
  }
  route(plan, team) {
    if ((this.cfg.router || 'auto') !== 'auto' || plan.direct) return;
    try {
      let limits = {};
      try { limits = JSON.parse(fs.readFileSync(path.join(process.env.ORC_HOME || path.join(os.homedir(), '.orc'), 'limits.json'), 'utf8')); } catch { /* none yet */ }
      const changes = applyRouter(plan.steps, { team, history: this.history || loadHistory({ cwd: this.cwd }), limits }, this.cfg);
      for (const c of changes) {
        const s = plan.steps.find((x) => x.id === c.id);
        log(k.gray(`  ⎿  router: ${c.id} → ${this.nameOf(s.agent, this.stepModel(s))} · ${c.reason}`));
      }
    } catch (e) { if (process.env.ORC_DEBUG) log(k.gray(`router: ${e.message}`)); }
  }

  // A cheap, quick call (Claude Haiku when there is Claude) that says question or task.
  async triage(task) {
    // Obvious requests need no model call (≈7k tokens and 2s saved); unclear ones go to a cheap model.
    const quick = quickTriage(task);
    if (quick) {
      log(k.gray(`  ⎿  ${quick === 'question' ? 'Question · answering directly' : 'Task · planning a workflow'}`));
      return quick;
    }
    const av = available(this.cfg);
    const agent = av.includes(this.cfg.triageAgent) ? this.cfg.triageAgent : ['claude', 'gemini', 'codex'].find((a) => av.includes(a));
    if (!agent) return 'task';
    const model = this.cfg.triageModel || (agent === 'claude' ? 'haiku' : '');
    const r = await this.call({
      agent, role: 'review', effort: 'low', model, side: true, perm: 'plan',
      title: 'Triage', label: `triage ${this.nameOf(agent, model)}`, prompt: P.triagePrompt({ task, convo: this.convo }),
    });
    const w = String(r.text || '').toLowerCase();
    const kind = r.ok && /\bquestion\b/.test(w) && !/\btask\b/.test(w) ? 'question' : 'task';
    if (!this.aborted) log(k.gray(`  ⎿  ${kind === 'question' ? 'Question · answering directly' : 'Task · planning a workflow'} · triage ${this.nameOf(agent, model)} · ${fmtDur(r.ms)}`));
    return kind;
  }

  // ── planning ────────────────────────────────────────────────────────
  async makePlan(task, team, extra = {}) {
    const planner = this.plannerAgent();
    const effort = this.cfg.plannerEffort || this.mode.planEffort;
    const model = planner === this.cfg.planner ? this.cfg.plannerModel || '' : '';
    const prompt = P.planPrompt({
      task, cwd: this.cwd, map: repoMap(this.cwd), cfg: this.cfg, members: team, mode: this.mode,
      verify: this.cfg.verify || [], roles: [rolesForPlanner(this.roles = loadRoles(this.cwd)), this.routerHint(team)].filter(Boolean).join('\n\n'), ...extra,
    });
    const r = await this.call({ agent: planner, role: 'plan', prompt, effort, model, key: 'plan', title: 'Plan', label: `plan ${this.nameOf(planner, model)}·${effort}` });
    if (this.aborted) return null;
    const raw = extractJSON(r.text);
    if (!raw) {
      log(k.red(`✖ planner ${planner} ${r.ok ? 'did not return a plan' : `failed: ${short(r.error, 300)}`}`));
      if (r.text) log(k.dim(short(r.text, 400)));
      return null;
    }
    log(`${k.green('⏺')} ${k.bold('Plan')} ${this.who(planner, model, effort)} ${k.gray('·')} ${meta(fmtDur(r.ms), usageStr(r.usage))}`);
    return this.normalize(raw, team, team.includes(planner) ? planner : team[0]);
  }

  normalize(raw, team, fallback) {
    const ids = new Set();
    const roles = this.roles || [];
    const steps = (Array.isArray(raw.steps) ? raw.steps : []).map((s, i) => {
      let id = String(s.id || `s${i + 1}`).replace(/\s+/g, '');
      if (ids.has(id)) id = `s${i + 1}`;
      ids.add(id);
      // A role from .orc/agents/<name>.md decides the agent, model and effort of its steps.
      const role = s.role && roles.find((r) => r.name === s.role);
      const r = role ? applyRole({ role: s.role }, roles) : {};
      return {
        id,
        phase: short(String(s.phase || '').trim(), 24),
        title: short(s.title || s.do || id, 120),
        agent: team.includes(r.agent) ? r.agent : team.includes(s.agent) ? s.agent : fallback,
        effort: EFFORTS.includes(r.effort) ? r.effort : EFFORTS.includes(s.effort) ? s.effort : 'medium',
        ...(role ? { role: role.name, roleRules: r.roleRules || '', fixed: EFFORTS.includes(r.effort) } : {}),
        ...(role && r.model && team.includes(r.agent) ? { model: r.model } : {}),
        deps: arr(s.deps),
        files: arr(s.files),
        do: String(s.do || s.title || ''),
        done: String(s.done || 'the step is complete'),
        verify: typeof s.verify === 'string' ? s.verify.trim() : '',
      };
    });
    for (const s of steps) s.deps = s.deps.filter((d) => ids.has(d) && d !== s.id);
    const phases = this.normalizePhases(raw.phases, steps);
    return {
      goal: String(raw.goal || ''), summary: String(raw.summary || ''), assumptions: arr(raw.assumptions), questions: arr(raw.questions),
      answer: String(raw.answer || ''), phases, steps, ...(raw.unrelated === true ? { unrelated: true } : {}),
    };
  }

  // The phases the planner chose, cleaned up: unique short titles in order, at most maxPhases,
  // every step in one of them. Plan and Verify are orc's own, so a planner phase of that name is
  // dropped. A phase that is expanded later ("expand") may have no steps yet, but not the first.
  // Sets step.phase on every step.
  normalizePhases(rawPhases, steps) {
    const max = this.mode?.maxPhases || 4;
    const list = [];
    const add = (title, detail = '', expand = false) => {
      title = short(String(title || '').trim(), 24);
      if (!title || /^(plan|verify)$/i.test(title)) return '';
      const have = list.find((p) => p.title.toLowerCase() === title.toLowerCase());
      if (have) return have.title;
      list.push({ title, detail: short(String(detail || ''), 120), ...(expand ? { expand: true } : {}) });
      return title;
    };
    for (const p of Array.isArray(rawPhases) ? rawPhases : []) {
      if (p && typeof p === 'object') add(p.title, p.detail, p.expand === true);
      else add(p);
    }
    for (const s of steps) s.phase = add(s.phase) || '';
    if (!list.length) add(DEFAULT_PHASE.title, DEFAULT_PHASE.detail);
    for (const s of steps) if (!s.phase) s.phase = list[0].title;
    // Too many phases: the extra ones join the last one that is kept.
    while (list.length > max) {
      const gone = list.pop();
      for (const s of steps) if (s.phase === gone.title) s.phase = list[list.length - 1].title;
    }
    // A phase with no steps is useless unless it is filled in later, and the first one cannot be.
    const keep = list.filter((p, i) => steps.some((s) => s.phase === p.title) || (p.expand && i > 0));
    if (!keep.length) keep.push(list[0]);
    for (const s of steps) if (!keep.some((p) => p.title === s.phase)) s.phase = keep[0].title;
    // "expand" only matters while the phase has no steps.
    return keep.map((p) => {
      const { expand, ...rest } = p;
      return expand && !steps.some((s) => s.phase === p.title) ? { ...rest, expand: true } : rest;
    });
  }

  async critique(task, plan, team) {
    const critic = this.pickOther(available(this.cfg), this.plannerAgent());
    this.critic = critic;
    const r = await this.call({
      agent: critic, role: 'plan', effort: 'high', label: `plan review ${critic}`, key: 'critique', title: 'Plan review',
      prompt: P.critiquePrompt({ task, plan, cfg: this.cfg, members: team }),
    });
    if (this.aborted) return null;
    const raw = extractJSON(r.text);
    if (!raw || !Array.isArray(raw.steps) || !raw.steps.length) {
      log(k.yellow(`! plan review by ${critic} was unusable; keeping the plan`));
      return null;
    }
    const issues = arr(raw.issues);
    log(`${k.green('⏺')} ${k.bold('Plan review')} ${this.who(critic, '', 'high')} ${k.gray('·')} ${meta(fmtDur(r.ms), usageStr(r.usage), issues.length ? '' : 'no changes')}`);
    for (const i of issues) log(k.gray(`  · ${short(i, 200)}`));
    return issues.length ? this.normalize(raw, team, team[0]) : null;
  }

  // The transcript line when a workflow starts, like a Claude Code tool call.
  workflowStart(plan) {
    const n = plan.steps.length;
    log(`\n${k.green('⏺')} ${k.bold(`Workflow(${board.name})`)}`);
    const w = Math.max(40, (process.stdout.columns || 100) - 7);
    if (plan.summary) wrap(plan.summary, w).forEach((l, i) => log(`${i ? '     ' : `  ${k.gray('⎿')}  `}${l}`));
    board.setPhases(phasesOf(plan));
    const flow = phasesOf(plan).map((p) => {
      const c = plan.steps.filter((s) => phaseOf(plan, s) === p.title).length;
      return `${p.title}${c ? ` · ${c} agent${c === 1 ? '' : 's'}` : p.expand ? ' · steps decided later' : ''}`;
    }).join(' → ');
    log(k.gray(`${plan.summary ? '     ' : '  ⎿  '}Plan ✔ → ${flow} → Verify · ${verifyText(this)}`));
    this.showPlan({ ...plan, summary: '', assumptions: [] });
    log(k.gray('     ↓ to manage · ctrl+o /workflows · esc to interrupt'));
  }

  showPlan(plan, status = {}) {
    if (plan.summary) log(`  ${plan.summary}`);
    for (const a of plan.assumptions || []) log(k.gray(`  · ${a}`));
    const w = Math.min(Math.max(10, ...plan.steps.map((s) => s.title.length)), 56);
    const phases = phasesOf(plan);
    let shown = '';
    // Steps listed phase by phase (the plan's order inside a phase); a phase that is filled in
    // later is listed too, without steps.
    const ordered = phases.flatMap((p) => plan.steps.filter((s) => phaseOf(plan, s) === p.title));
    if (phases.length > 1) {
      for (const p of phases) if (p.expand && !plan.steps.some((s) => phaseOf(plan, s) === p.title)) ordered.push({ id: '', phase: p.title, title: '', deps: [], later: true });
    }
    for (const s of ordered) {
      // With several phases, each step list starts under its phase.
      const ph = phaseOf(plan, s);
      if (phases.length > 1 && ph !== shown) { shown = ph; const d = phases.find((p) => p.title === ph)?.detail; log(`  ${k.cyan('▸')} ${k.bold(ph)}${d ? k.gray(`  ${d}`) : ''}`); }
      if (s.later) { log(k.gray('      its steps are planned when the earlier phases are done')); continue; }
      const st = status[s.id];
      const box = st === 'done' ? k.green('☒') : st === 'skipped' ? k.gray('⊘') : st === 'failed' ? k.red('☒') : '☐';
      log(`  ${box} ${k.bold(s.id.padEnd(3))} ${short(s.title, 56).padEnd(w)}  ${this.who(s.agent, this.stepModel(s), this.stepEffort(s))}${s.deps.length ? k.gray(` ← ${s.deps.join(',')}`) : ''}`);
    }
  }

  // ── entry points ────────────────────────────────────────────────────
  async runTask(task, opts = {}) {
    if (this.state?.paused && !opts.quick && !opts.planOnly && !opts.agent && !opts.fresh) {
      const r = await this.amend(task, opts);
      if (r !== null) return r;
    }
    this.ctrl = new AbortController();
    this.images = opts.images || []; // attached to every planner and executor call of this task
    const mark = this.session.length;
    board.begin(task, opts.quick ? 'direct' : 'orch');
    this.lastReply = '';
    try {
      // Triage, before a workflow: a question gets a direct answer, only real work becomes a
      // workflow (and only that pays for ultracode).
      if (!opts.quick && !opts.planOnly && !opts.agent && !opts.noTriage && this.cfg.triage !== 'off') {
        const kind = await this.triage(task);
        if (this.aborted) return false;
        if (kind === 'question') {
          // A question may need to look at the machine (git status, running processes), so it can
          // run read-only commands; edits are forbidden by the prompt and undone afterwards.
          opts = { ...opts, quick: true, effort: opts.effort || 'medium', perm: 'plan', ask: true };
          board.kind = 'direct';
        }
      }
      const team = opts.agent ? available(this.cfg).filter((a) => a === opts.agent) : this.team();
      if (!team.length) {
        log(k.red(`✖ no agent available${opts.agent ? ` named ${opts.agent}` : ''}. See /agents.`));
        return false;
      }
      if (!this.shadow.init()) log(k.yellow('! git is not available: checkpoints and undo are off'));
      const base = this.shadow.snap(`orc: base · ${short(task, 60)}`);
      let plan;

      if (opts.quick) {
        // Direct: the model chosen in /models (or @agent) handles the request in one call.
        const solo = this.cfg.solo || {};
        const useSolo = !opts.agent && !this.only && available(this.cfg).includes(solo.agent);
        const agent = opts.agent || (useSolo ? solo.agent : this.plannerAgent());
        const effort = opts.effort || (useSolo ? solo.effort || 'medium' : this.cfg.effort !== 'auto' ? this.cfg.effort : 'medium');
        plan = {
          summary: '', assumptions: [], questions: [], answer: '', direct: true,
          steps: [{
            id: 's1', title: short(task, 80), agent, effort, fixed: true, direct: true, perm: opts.perm, ask: !!opts.ask, model: opts.model ?? (useSolo ? solo.model || '' : ''),
            deps: [], files: [], do: task, done: 'the request is fully handled', verify: '',
          }],
        };
      } else {
        plan = await this.makePlan(task, team);
        if (!plan) return false;
        this.route(plan, team);
        this.guardReadOnly(base);
        if (plan.questions.length && !opts.yes && !this.noAsk) {
          const answers = [];
          for (const q of plan.questions) {
            const a = await ask(`${k.cyan('?')} ${q}\n  ${k.gray('›')} `);
            if (a === null) return false;
            if (a) answers.push(`${q} → ${a}`);
          }
          if (answers.length) {
            plan = await this.makePlan(task, team, { answers: answers.join('\n') });
            if (!plan) return false;
          }
        }
        if (!plan.steps.length) {
          this.lastReply = plan.answer || plan.summary || '(nothing to do)';
          log(`\n${bullet(renderMarkdown(this.lastReply))}`);
          return true;
        }
        this.critic = '';
        if (this.mode.critique && available(this.cfg).length > 1) plan = (await this.critique(task, plan, team)) || plan;
        if (this.aborted) return false;

        // Name the workflow from the English goal before it is shown (the request may be Georgian etc.).
        if (plan.goal && /[^\x00-\x7f]/.test(task)) board.name = slug(plan.goal);
        for (;;) {
          board.description = plan.summary || '';
          if (opts.planOnly) { this.showPlan(plan); break; }
          if (opts.yes || this.autoApprove || this.noLaunchDialog) { this.workflowStart(plan); break; }
          // Claude-style launch dialog; plain terminals get a line prompt instead.
          let a = await this.withPhone(launchDialog({ engine: this, name: board.name, plan, planner: this.plannerAgent(), critic: this.critic }),
            `Run workflow ${board.name}?\n${plan.summary || ''}\n${plan.steps.map((s) => `${s.id}. ${s.title} · ${this.nameOf(s.agent, this.stepModel(s))}`).join('\n')}`,
            [{ key: 'yes', label: 'Yes, run it' }, { key: 'always', label: 'Yes, don\'t ask again' }, { key: 'no', label: 'No' }]);
          if (a === undefined) {
            this.showPlan(plan);
            const t = await ask(`\n${k.cyan('Run this workflow?')} ${k.gray('[Enter] yes · n no · or type what to change')} › `);
            a = t === null || /^(n|no|არა|ara)$/i.test(t) ? 'no' : !t || /^(y|yes|კი|ki|ok|ჰო|ho)$/i.test(t) ? 'yes' : { feedback: t };
          }
          if (a === null || a === 'no') { log(k.gray(`  ⎿  Workflow ${board.name} was not run`)); return false; }
          if (a === 'always') this.autoApprove = true;
          if (a === 'yes' || a === 'always') { this.workflowStart(plan); break; }
          log(`${k.gray('>')} ${a.feedback}`);
          const revised = await this.makePlan(task, team, { prev: plan, feedback: a.feedback });
          if (!revised) return false;
          plan = revised;
          if (!plan.steps.length) { this.lastReply = plan.answer || plan.summary; log(`\n${bullet(renderMarkdown(this.lastReply))}`); return true; }
        }
      }

      if (plan.goal && !plan.direct && /[^\x00-\x7f]/.test(task)) board.name = slug(plan.goal);
      this.state = {
        task, base, plan, status: {}, summaries: {}, snaps: {}, files: {}, learned: {}, reviews: [], ledger: this.session.slice(mark),
        created: new Date().toISOString(), mode: this.cfg.mode,
      };
      this.save();
      if (opts.planOnly) {
        this.lastReply = [plan.summary, ...plan.steps.map((s) => `${s.id}. ${s.title} (${this.nameOf(s.agent, this.stepModel(s))}): ${s.do}`)].filter(Boolean).join('\n');
        if (this.permMode !== 'plan') log(k.gray('Plan saved. /run to execute it.'));
        return true;
      }
      this.boardSteps();
      const ok = await this.execute(opts);
      this.remember(task);
      return ok;
    } finally {
      this.ctrl = null;
      board.end();
    }
  }

  // Every step of the plan on the board, so the live block shows what is still to come.
  boardSteps() {
    const st = this.state;
    if (!st.plan.direct) board.setPhases(phasesOf(st.plan));
    for (const s of st.plan.steps) {
      const it = board.pending(s.id, {
        title: st.plan.direct ? short(st.task, 60) : `${s.id} ${s.title}`, agent: s.agent, model: this.stepModel(s), effort: this.stepEffort(s), role: 'exec',
        phase: st.plan.direct ? '' : phaseOf(st.plan, s),
      });
      if (FINISHED.has(st.status[s.id])) it.status = st.status[s.id];
    }
  }

  // Keep a one-line memory of each turn so the next direct request has context.
  remember(task) {
    const st = this.state;
    if (!st) return;
    const steps = st.plan.steps;
    const reply = st.plan.direct
      ? st.summaries.s1 || ''
      : `${st.plan.summary} (${steps.filter((s) => st.status[s.id] === 'done').length}/${steps.length} steps done: ${steps.map((s) => s.title).join('; ')})`;
    if (!reply) return;
    this.convo.push({ user: short(task, 300), agent: st.plan.direct ? steps[0].agent : 'orchestrator', reply: short(reply, 400) });
    this.convo = this.convo.slice(-6);
  }

  async resume(opts = {}) {
    if (!this.state) { log(k.gray('No saved plan here.')); return false; }
    if (this.state.plan.steps.every((s) => FINISHED.has(this.state.status[s.id]))) { log(k.gray('The last plan is already finished.')); return true; }
    this.ctrl = new AbortController();
    this.beginResumed();
    try {
      return await this.continueRun(opts, 'resumed');
    } finally {
      this.ctrl = null;
      board.end();
    }
  }

  beginResumed() {
    board.begin(this.state.task, 'orch');
    if (this.state.name) board.name = this.state.name;
  }

  async continueRun(opts, word) {
    this.shadow.init();
    this.state.paused = false;
    this.save();
    board.description = this.state.plan.summary || '';
    log(`\n${k.green('⏺')} ${k.bold(`Workflow(${board.name})`)} ${k.gray(`· ${word}`)}`);
    this.showPlan({ ...this.state.plan, summary: '', assumptions: [] }, this.state.status);
    this.boardSteps();
    return this.execute(opts);
  }

  // The user typed while a workflow was paused. The planner revises what is left (done steps stay)
  // and it continues; null means the message is about something else, so it runs as a new task.
  async amend(feedback, opts = {}) {
    const st = this.state;
    this.ctrl = new AbortController();
    this.beginResumed();
    try {
      log(k.gray(`  ⎿  changing the paused workflow ${board.name}`));
      const prev = { ...st.plan, paused: true, steps: st.plan.steps.map((s) => ({ ...s, status: st.status[s.id] || 'pending', result: st.summaries[s.id] || undefined })) };
      const revised = await this.makePlan(st.task, this.team(), { prev, feedback });
      if (this.aborted || !revised) return false;
      if (revised.unrelated) {
        log(k.gray('  ⎿  not about the paused workflow: running it as a new request (/run still continues the paused one)'));
        st.paused = false;
        this.save();
        return null;
      }
      // Done steps are kept from the old plan whatever the planner returned.
      const done = st.plan.steps.filter((s) => st.status[s.id] === 'done');
      const doneIds = new Set(done.map((s) => s.id));
      const rest = (revised.steps || []).filter((s) => !doneIds.has(s.id));
      for (const s of rest) if (st.status[s.id] && st.status[s.id] !== 'done') delete st.status[s.id];
      // The revised plan's phases, plus any phase an already finished step sits in (those come first).
      const kept = [...done.map((s) => phaseOf(st.plan, s)), ...rest.map((s) => s.phase)];
      const phases = [...(revised.phases || [])];
      for (const t of [...new Set(kept)].reverse()) if (!phases.some((p) => p.title === t)) phases.unshift(phasesOf(st.plan).find((p) => p.title === t) || { title: t, detail: '' });
      for (const s of done) s.phase = phaseOf(st.plan, s);
      st.plan = { ...st.plan, ...revised, goal: revised.goal || st.plan.goal, phases, steps: [...done, ...rest] };
      st.amendments = [...(st.amendments || []), feedback];
      if (!rest.length) { log(k.gray('  ⎿  nothing left to do after that change')); st.paused = false; st.finished = true; this.save(); return true; }
      return await this.continueRun(opts, 'changed and resumed');
    } finally {
      this.ctrl = null;
      board.end();
    }
  }

  // Planner and reviewer calls are told not to edit; agy cannot enforce that, so check.
  guardReadOnly(base, who = 'the planner') {
    const now = this.shadow.snap('orc: after planning');
    const changed = this.shadow.changed(base, now);
    if (changed.length) {
      log(k.yellow(`! ${who} edited files (${changed.slice(0, 5).join(', ')}); reverting them`));
      this.shadow.restore(base);
    }
  }

  // ── execution ───────────────────────────────────────────────────────
  async execute(opts) {
    const st = this.state;
    const steps = st.plan.steps;
    const t0 = Date.now();
    log('');
    let announced = '';
    while (!this.aborted) {
      const pending = steps.filter((s) => !FINISHED.has(st.status[s.id]));
      // Phases run in order: the current one is the first with unfinished steps (or one that is
      // still to be planned). Nothing of a later phase starts before it is done.
      const plan = st.plan;
      const cur = phasesOf(plan).find((p) => pending.some((s) => phaseOf(plan, s) === p.title) || (p.expand && !p.expanded));
      if (!cur) break;
      if (cur.expand && !cur.expanded && !pending.some((s) => phaseOf(plan, s) === cur.title)) {
        await this.expandPhase(cur);
        if (this.aborted) break;
        this.boardSteps();
        this.save();
        continue;
      }
      const inPhase = pending.filter((s) => phaseOf(plan, s) === cur.title);
      if (announced !== cur.title && phasesOf(plan).length > 1) {
        announced = cur.title;
        log(k.gray(`  ▸ ${cur.title} · ${inPhase.length} agent${inPhase.length === 1 ? '' : 's'}`));
      }
      const ready = inPhase.filter((s) => s.deps.every((d) => FINISHED.has(st.status[d])));
      if (!ready.length) {
        log(k.red(`✖ steps ${pending.map((s) => s.id).join(', ')} wait on steps that did not finish`));
        return this.finish(t0, true);
      }
      const batch = this.pickBatch(ready);
      const before = this.shadow.snap(`orc: before ${batch.map((s) => s.id).join(',')}`);
      for (const s of batch) { st.snaps[s.id] = before; st.status[s.id] = 'running'; }
      this.save();
      for (const s of batch) await this.hook('beforeStep', { stepId: s.id, title: s.title, files: s.files, status: 'running' });

      let guard = null;
      try { this.rules = loadPermissions(this.cwd); guard = guardSnapshot(this.cwd, this.rules); } catch { /* no rules */ }
      const best = this.bestOf(batch);
      const results = best ? [await this.bestStep(batch[0], before, best)]
        : batch.isolated ? await this.runIsolated(batch, before)
          : await Promise.all(batch.map((s) => this.execStep(s)));
      let after = this.shadow.snap(`orc: after ${batch.map((s) => s.id).join(',')}`);
      // Protected files (.orc/permissions.json deny) changed anyway? Put them back.
      if (this.rules) {
        try {
          const bad = after ? checkChanges(this.rules, this.shadow.changed(before, after)) : [];
          const r1 = bad.length ? restoreFiles(this.cwd, before, bad) : { restored: [], deleted: [] };
          const r2 = guard ? guardRestore(this.cwd, this.rules, guard) : { restored: [], deleted: [] };
          const undone = [...r1.restored, ...r1.deleted, ...r2.restored, ...r2.deleted];
          if (undone.length) {
            log(k.yellow(`⚠ permissions: put back ${undone.join(', ')}`));
            after = this.shadow.snap('orc: permissions restore');
          }
        } catch (e) { log(k.yellow(`permissions check: ${e.message}`)); }
      }
      // Which files each step changed, for the vault (steps in a batch declare disjoint files).
      const changed = after ? this.shadow.changed(before, after) : [];
      for (const [i, s] of batch.entries()) {
        const mine = results[i].files ? results[i].files : batch.length > 1 && s.files.length ? changed.filter((f) => s.files.some((d) => normPath(d) === normPath(f))) : changed;
        st.files = st.files || {}; st.learned = st.learned || {};
        st.files[s.id] = [...new Set([...(st.files[s.id] || []), ...mine])];
        if (results[i].learned?.length) st.learned[s.id] = results[i].learned;
      }
      if (this.aborted) {
        // Esc as a step finished: keep the finished work, so a resume does not redo it.
        for (const [i, s] of batch.entries()) if (results[i]?.status === 'done') { st.status[s.id] = 'done'; st.summaries[s.id] = results[i].summary; }
        this.save();
        break;
      }

      const good = [];
      for (const [i, s] of batch.entries()) {
        const r = results[i];
        if (r.status === 'done') { good.push(s); st.summaries[s.id] = r.summary; continue; }
        // A direct turn ends like a chat reply: the agent already said what went wrong.
        if (st.plan.direct) { st.status[s.id] = 'failed'; st.summaries[s.id] = r.summary; this.save(); return this.finish(t0, false); }
        const choice = await this.onFailure(s, r.error || r.note || 'the agent reported it is blocked', opts);
        if (choice === 'retry') delete st.status[s.id];
        else if (choice === 'skip') st.status[s.id] = 'skipped';
        else { st.status[s.id] = 'failed'; this.save(); return this.finish(t0, true); }
      }
      if (good.length) {
        const passed = await this.verifyAndFix(good, before);
        if (this.aborted) { for (const s of good) st.status[s.id] = 'done'; this.save(); break; } // Esc during checks: the agent's work stays done
        if (!passed && st.plan.direct) {
          log(k.yellow('  ⎿  checks or review still fail after the fix rounds · /rewind restores the files'));
        } else if (!passed) {
          const choice = await this.onFailure(good[0], 'checks or review still fail after fixes', opts, true);
          if (choice === 'retry') { for (const s of good) delete st.status[s.id]; this.save(); continue; }
          if (choice !== 'skip') { for (const s of good) st.status[s.id] = 'failed'; this.save(); return this.finish(t0, true); }
        }
        for (const s of good) st.status[s.id] = 'done';
      }
      this.save();
    }
    for (const s of steps) if (st.status[s.id] === 'running') delete st.status[s.id];
    this.save();
    return this.finish(t0, this.aborted);
  }

  // A phase declared with "expand" gets its steps now, from what the earlier phases found. The
  // planner sees their summaries; the new steps get fresh ids and join the plan.
  async expandPhase(phase) {
    const st = this.state;
    const plan = st.plan;
    phase.expanded = true;
    const team = this.team();
    const planner = this.plannerAgent();
    const effort = this.cfg.mode === 'ultra' ? 'high' : 'medium';
    const model = planner === this.cfg.planner ? this.cfg.plannerModel || '' : '';
    const done = plan.steps.filter((s) => FINISHED.has(st.status[s.id]))
      .map((s) => `- [${phaseOf(plan, s)}] ${s.id} ${s.title}: ${short(st.summaries[s.id] || '(no summary)', 1500)}`).join('\n');
    const left = Math.max(1, (this.mode.maxSteps || 6) - plan.steps.length);
    const r = await this.call({
      agent: planner, role: 'plan', effort, model, key: `phase-${phase.title}`, title: `Plan ${phase.title}`,
      label: `plan ${phase.title} ${this.nameOf(planner, model)}·${effort}`,
      prompt: P.phasePrompt({ goal: this.goal(), phase, phases: phasesOf(plan), done, cfg: this.cfg, members: team, mode: this.mode, left }),
    });
    if (this.aborted) return;
    if (st.base) this.guardReadOnly(st.base);
    const raw = extractJSON(r.text);
    if (!raw || !Array.isArray(raw.steps)) {
      log(k.yellow(`! the planner gave no steps for ${phase.title}${r.ok ? '' : `: ${short(r.error, 200)}`}; skipping the phase`));
      return;
    }
    const fresh = this.normalize({ steps: raw.steps, phases: [{ title: phase.title }] }, team, team.includes(planner) ? planner : team[0]).steps.slice(0, left);
    // Fresh ids, and the planner's own ids in "deps" follow them.
    let n = Math.max(0, ...plan.steps.map((s) => Number(/^s(\d+)$/.exec(s.id)?.[1]) || 0));
    const rename = new Map(fresh.map((s) => [s.id, `s${++n}`]));
    const added = new Set(rename.values());
    for (const s of fresh) {
      const mine = rename.get(s.id);
      s.deps = s.deps.map((d) => rename.get(d) || d).filter((d) => d !== mine && (added.has(d) || plan.steps.some((x) => x.id === d)));
      s.id = mine;
      s.phase = phase.title;
    }
    plan.steps.push(...fresh);
    log(`${k.green('⏺')} ${k.bold(`Plan ${phase.title}`)} ${this.who(planner, model, effort)} ${k.gray('·')} ${meta(fmtDur(r.ms), usageStr(r.usage), `${fresh.length} step${fresh.length === 1 ? '' : 's'}`)}`);
    for (const s of fresh) log(k.gray(`  ☐ ${s.id} ${short(s.title, 70)}`));
  }

  // Ready steps run together only when they declare disjoint files.
  pickBatch(ready) {
    const batch = [];
    const used = new Set();
    for (const s of ready) {
      if (batch.length >= this.mode.parallel) break;
      if (!s.files.length) { if (!batch.length) batch.push(s); break; }
      const files = s.files.map(normPath);
      if (files.some((f) => used.has(f))) continue;
      batch.push(s);
      files.forEach((f) => used.add(f));
    }
    if (!batch.length) batch.push(ready[0]);
    // With worktrees, steps that share files (or name none) run together too, each in its own
    // copy of the project; their changes are merged back one by one.
    if (this.cfg.worktrees !== 'off' && !ready[0].direct) {
      for (const s of ready) {
        if (batch.length >= this.mode.parallel) break;
        if (!batch.includes(s)) { batch.push(s); batch.isolated = true; }
      }
    }
    return batch;
  }

  async execStep(s, extra = '', effortOverride = null, cwd = null) {
    const st = this.state;
    const effort = effortOverride || this.stepEffort(s);
    const history = st.plan.steps.filter((x) => st.status[x.id] === 'done')
      .map((x) => `${x.id}${st.plan.phases?.length > 1 ? ` [${phaseOf(st.plan, x)}]` : ''} ${x.title}${st.summaries[x.id] ? `: ${short(st.summaries[x.id], 900)}` : ''}`);
    let prompt = s.direct ? P.directPrompt({ task: s.do, convo: this.convo, plan: this.permMode === 'plan' && !s.ask, ask: !!s.ask }) : P.execPrompt({ task: this.goal(), step: s, history, extra });
    if (s.direct && extra) prompt += `\n\n${extra}`;
    const r = await this.call({
      agent: s.agent, role: 'exec', effort, model: s.model ?? this.execModel(s.agent), key: s.id, echo: !!s.direct,
      label: `${s.direct ? '' : `${s.id} `}${this.nameOf(s.agent, this.stepModel(s))}·${effort}`, prompt, files: s.files || [], cwd, perm: s.perm, ask: !!s.ask,
    });
    if (s.ask && this.state?.base) this.guardReadOnly(this.state.base, 'the agent'); // agy cannot be held read-only in auto mode
    if (r.agent && r.agent !== s.agent) { s.agent = r.agent; s.model = undefined; } // a limit moved it to another agent
    const j = s.direct ? {} : extractJSON(r.text) || {}; // a direct reply is plain text, like a chat
    // Agents talk: a step may stop with a question for an earlier step's agent (or the planner),
    // get the answer, and run again with it. Two questions per step at most.
    if (r.ok && j.status === 'question' && j.ask?.question && !this.aborted && (s.asked = (s.asked || 0) + 1) <= 2) {
      const answer = await this.answerAsk(s, j.ask, cwd);
      if (answer) return this.execStep(s, `${extra ? `${extra}\n\n` : ''}You asked: ${j.ask.question}\nANSWER (${answer.who}): ${answer.text}`, effortOverride, cwd);
    }
    const status = r.ok ? (j.status === 'blocked' || j.status === 'question' ? 'blocked' : 'done') : 'failed';
    let summary = String(j.summary || (s.direct ? r.text : short(r.text, 240)) || '');
    // Facts for the next agents: "learned" in the JSON, or LEARNED: lines in a chat reply.
    let learned = arr(j.learned).map(String).filter(Boolean);
    if (s.direct) {
      learned = [...summary.matchAll(/^\s*LEARNED:\s*(.+)$/gm)].map((m) => m[1].trim());
      summary = summary.replace(/^\s*LEARNED:.*$\n?/gm, '').trim();
    }
    const it = board.get(s.id);
    if (it && status === 'blocked') it.status = 'blocked';
    if (s.direct) this.lastReply = summary;
    if (s.direct) {
      // Chat-like output: the reply itself (markdown), then a quiet status line.
      if (summary && r.ok) log(`\n${bullet(renderMarkdown(summary.trim()))}`);
      // Never silent: an answer that came back empty is said out loud.
      else if (r.ok && !this.aborted) log(k.yellow('  ⎿  The agent finished without a written answer. Ask again, or say what to look at.'));
      if (!this.aborted) log(k.gray(`  ⎿  ${this.nameOf(s.agent, this.stepModel(s))}·${effort} · ${fmtDur(r.ms)} · ${usageStr(r.usage)}`));
    } else {
      log(`${status === 'done' ? k.green('✔') : k.red('✖')} ${k.bold(s.id)} ${s.title} ${this.who(s.agent, this.stepModel(s), effort)} ${k.gray('·')} ${meta(fmtDur(r.ms), usageStr(r.usage))}`);
      if (summary) log(k.gray(`  ${short(summary, 300)}`));
    }
    if (!r.ok && !this.aborted) log(k.red(`  ${short(r.error, 300)}`));
    else if (j.note) log(k.yellow(`  note: ${short(j.note, 300)}`));
    return { ok: r.ok, status, summary, note: j.note, error: r.error, learned };
  }

  async answerAsk(s, ask, cwd) {
    const st = this.state;
    const about = st.plan.steps.find((x) => x.id === String(ask.to || '').trim() && x.id !== s.id);
    const av = available(this.cfg);
    const agent = about && av.includes(about.agent) ? about.agent : this.plannerAgent();
    const model = about ? about.model ?? this.execModel(agent) : agent === this.cfg.planner ? this.cfg.plannerModel || '' : '';
    const who = about ? `${about.id} ${this.nameOf(agent, model)}` : `planner ${this.nameOf(agent, model)}`;
    log(k.cyan(`  ⇄ ${s.id} ${this.nameOf(s.agent, this.stepModel(s))} asks ${who}: `) + short(String(ask.question), 200));
    const r = await this.call({
      agent, role: 'review', effort: 'low', model, side: true, perm: 'plan', cwd, title: `${s.id} asks`, label: `answer ${who}`,
      prompt: P.answerPrompt({ task: this.goal(), asker: s, question: String(ask.question), about: about && { ...about, summary: st.summaries?.[about.id] } }),
    });
    if (!r.ok || !r.text?.trim()) { log(k.yellow(`  ⇄ no answer (${short(r.error || 'empty', 120)}); ${s.id} goes on without it`)); return null; }
    const text = r.text.trim();
    log(k.gray(`  ⇄ ${who}: ${short(text.replace(/\s+/g, ' '), 240)}`));
    return { who, text };
  }

  // Steps in their own worktrees (copies of the project in shadow.git), merged back in order.
  async runIsolated(batch, before) {
    const wts = [];
    try {
      for (const s of batch) wts.push(createWorktree(this.cwd, before, s.id));
      log(k.gray(`  ⎿  ${batch.length} steps in parallel, each in its own worktree`));
      const results = await Promise.all(batch.map((s, i) => this.execStep(s, '', null, wts[i].dir)));
      for (const [i, s] of batch.entries()) {
        if (results[i].status !== 'done' || this.aborted) continue;
        const c = collectChanges(wts[i]);
        results[i].files = c.files || [];
        if (!c.patch) continue;
        const pre = this.shadow.snap(`orc: before merging ${s.id}`);
        const a = applyChanges(this.cwd, c.patch, { threeWay: true });
        if (!a.ok || a.conflicts?.length) {
          if (pre) this.shadow.restore(pre);
          log(k.yellow(`  ↻ ${s.id} clashed with a parallel step (${a.conflicts?.join(', ') || short(a.error, 120)}): running it again on the merged files`));
          results[i] = await this.execStep(s);
        }
      }
      return results;
    } catch (e) {
      // No worktrees (git trouble): run the steps one after another in the project instead.
      log(k.yellow(`  worktrees unavailable (${short(e.message, 120)}): running the steps one by one`));
      const out = [];
      for (const s of batch) out.push(await this.execStep(s));
      return out;
    } finally {
      for (const wt of wts) { try { removeWorktree(wt); } catch { /* keep going */ } }
    }
  }

  // Ultracode "best of N": several agents do the same step in separate worktrees, a reviewer
  // picks the best result, and only that one lands in the project.
  bestOf(batch) {
    const n = Number(this.cfg.bestOf) || 0;
    if (n < 2 || this.cfg.mode !== 'ultra' || batch.length !== 1 || batch[0].direct) return 0;
    return Math.min(n, 4);
  }
  async bestStep(s, before, n) {
    const team = this.team();
    const agents = [s.agent, ...team.filter((a) => a !== s.agent)];
    log(k.gray(`  ⎿  best of ${n}: ${Array.from({ length: n }, (_, i) => { const a = agents[i % agents.length]; return this.nameOf(a, a === s.agent ? this.stepModel(s) : ''); }).join(' vs ')}`));
    const tries = [];
    const { winner, candidates } = await bestOfN({
      cwd: this.cwd, sha: before, n, threeWay: true,
      run: async (i, dir) => {
        const agent = agents[i % agents.length];
        const step = { ...s, id: `${s.id}#${i + 1}`, agent, model: agent === s.agent ? s.model : undefined };
        tries[i] = await this.execStep(step, '', null, dir);
        return tries[i];
      },
      judge: async (cands) => {
        const ok = cands.filter((c) => c.result?.status === 'done' && c.patch);
        if (ok.length <= 1) return ok[0]?.i ?? null;
        const judgeAgent = this.pickOther(team, s.agent);
        const r = await this.call({
          agent: judgeAgent, role: 'review', effort: 'high', label: `judge ${this.nameOf(judgeAgent, '')}`, title: `Best of ${n}: ${s.id}`,
          prompt: `Several agents did the same step independently. Pick the best result: correct, complete, minimal, in the project's style.

STEP ${s.id}: ${s.title}
Do: ${s.do}
Done when: ${s.done}

${ok.map((c) => `=== CANDIDATE ${c.i} (${this.nameOf(agents[c.i % agents.length], '')}): ${short(c.result.summary, 300)}\nFiles: ${c.files.join(', ')}\n${String(c.patch).slice(0, 6000)}`).join('\n\n')}

Reply with ONLY this JSON: {"winner": <candidate number>, "why": "one sentence"}`,
        });
        const j = extractJSON(r.text) || {};
        if (j.why) log(k.gray(`  ◆ judge: candidate ${j.winner} · ${short(j.why, 200)}`));
        return ok.some((c) => c.i === j.winner) ? j.winner : ok[0].i;
      },
    });
    if (winner === null) return tries.find(Boolean) || { ok: false, status: 'failed', summary: '', error: 'no candidate finished the step' };
    const res = { ...tries[winner], files: candidates[winner].files };
    const wa = agents[winner % agents.length];
    log(`${k.green('✔')} ${k.bold(s.id)} best of ${n}: candidate ${winner + 1} (${this.who(wa, wa === s.agent ? this.stepModel(s) : '')}) won`);
    return res;
  }

  async verifyAndFix(batch, before) {
    let lastSig = null;
    const reviewOn = this.cfg.review === 'on' || (this.cfg.review !== 'off' && this.mode.review);
    let reviewed = false;
    for (let attempt = 0; ; attempt++) {
      const now = this.shadow.head();
      if (!this.shadow.changed(before, now).length) {
        if (attempt === 0 && !batch[0].direct) log(k.gray('  (no file changes)'));
        return true;
      }
      let fail = await this.runChecks(batch);
      if (this.aborted) return false;
      if (!fail) {
        // .orc/hooks.json afterStep: a blocking hook that fails counts like a failed check.
        const h = await this.hook('afterStep', { stepId: batch.map((s) => s.id).join(','), title: batch.map((s) => s.title).join('; '), files: this.shadow.changed(before, now), status: 'done' });
        const bad = h.failures.filter((f) => f.blocking);
        if (bad.length) fail = { cmd: bad[0].run, tail: bad.map((f) => `${f.run} (exit ${f.code})\n${f.output}`).join('\n') };
      }
      let report = fail ? `$ ${fail.cmd}\n${fail.tail}` : '';
      if (!fail && reviewOn && !reviewed) {
        reviewed = true;
        const issues = await this.review(batch, before, now);
        if (issues.length) this.state.reviews = [...(this.state.reviews || []), ...issues.map(String)];
        if (this.aborted) return false;
        if (issues.length) report = `A reviewer found:\n- ${issues.join('\n- ')}`;
      }
      if (!report) return true;
      if (attempt >= this.mode.maxFix) return false;
      // A fix round that changed nothing and hit the same error will not do better the next time.
      const sig = `${now}|${report.replace(/\d+(\.\d+)?m?s\b|\d{4}-\d\d-\d\dT[\d:._Z-]+/g, '')}`;
      if (sig === lastSig) { log(k.yellow('  ↻ the last fix round changed nothing and the error is the same: stopping')); return false; }
      lastSig = sig;
      const owner = batch[0];
      log(k.yellow(`↻ fix ${attempt + 1}/${this.mode.maxFix} → ${owner.id} ${owner.agent}`));
      const others = batch.length > 1 ? `\nSteps that ran in parallel with yours: ${batch.map((s) => `${s.id} ${s.title}`).join('; ')}` : '';
      const r = await this.execStep(owner, P.fixNote(report) + others, bump(this.stepEffort(owner)));
      this.shadow.snap(`orc: fix ${owner.id} #${attempt + 1}`);
      if (this.aborted || !r.ok) return false;
    }
  }

  async runChecks(batch = []) {
    const cmds = [...new Set([...batch.map((s) => s.verify).filter(Boolean), ...(this.cfg.verify || [])])];
    for (const cmd of cmds) {
      const it = board.add({ title: `$ ${short(cmd, 40)}`, role: 'check' });
      board.run(it, { prompt: cmd });
      note(`… check ${short(cmd, 50)}`);
      const r = await sh(cmd, { cwd: this.cwd, timeoutMs: this.cfg.checkTimeoutMin * 60000, signal: this.ctrl?.signal });
      board.done(it, { status: r.code === 0 ? 'done' : this.aborted ? 'cancelled' : 'failed', output: `\`\`\`\n${tail(r.out, 30, 3000)}\n\`\`\`` });
      if (this.aborted) return null;
      if (r.code === 0) { log(`  ${k.green('✔')} ${meta(cmd, fmtDur(r.ms))}`); continue; }
      // The check itself cannot run here (no such npm script, no such command): skip it rather
      // than make agents "fix" code that is fine.
      if (brokenCheck(r.out, r.code)) {
        log(`  ${k.yellow('⚠')} ${cmd} ${meta("can't run here, skipped")} ${k.gray(short(brokenCheck(r.out, r.code), 80))}`);
        for (const s of batch) if (s.verify === cmd) s.verify = '';
        continue;
      }
      log(`  ${k.red('✖')} ${cmd} ${meta(`exit ${r.code}${r.killed ? ` (${r.killed})` : ''}`)}`);
      log(k.dim(tail(r.out, 8, 800).replace(/^/gm, '    ')));
      return { cmd, tail: tail(r.out) };
    }
    return null;
  }

  async review(batch, before, now) {
    const team = available(this.cfg); // the reviewer may come from outside the executing team
    const exec = batch[0].agent;
    const reviewer = this.cfg.reviewer !== 'auto' && team.includes(this.cfg.reviewer) ? this.cfg.reviewer : this.pickOther(team, exec);
    const r = await this.call({
      agent: reviewer, role: 'review', effort: 'high', label: `review ${this.nameOf(reviewer, '')}`, title: `Review ${batch.map((s) => s.id).join(',')}`,
      prompt: P.reviewPrompt({ task: this.goal(), steps: batch, diff: this.shadow.diff(before, now) }),
    });
    const j = extractJSON(r.text) || {};
    const issues = j.ok === false ? arr(j.issues) : [];
    log(`  ${issues.length ? k.yellow('◆') : k.green('◆')} review ${this.who(reviewer, '', 'high')} ${k.gray('·')} ${meta(fmtDur(r.ms), usageStr(r.usage), issues.length ? `${issues.length} issue(s)` : r.ok ? 'ok' : 'failed')}`);
    for (const i of issues) log(k.gray(`    · ${short(i, 200)}`));
    return issues;
  }

  async onFailure(step, reason, opts, afterChecks = false) {
    log(k.red(`✖ ${step.id}: ${short(reason, 300)}`));
    await this.hook('onFailure', { stepId: step.id, title: step.title, files: step.files, status: 'failed' });
    if (this.aborted) return 'abort';
    // auto mode asks nothing: one more try, then the workflow stops.
    if (opts.yes || this.noAsk) {
      if (this.noAsk && !this.autoRetried.has(step.id)) { this.autoRetried.add(step.id); log(k.gray(`  ⎿  auto mode: retrying ${step.id}`)); return 'retry'; }
      return 'abort';
    }
    const options = [
      { key: 'retry', label: 'Retry the step' },
      { key: 'skip', label: afterChecks ? 'Skip it and keep the changes' : 'Skip it' },
      { key: 'undo', label: 'Undo this step and stop' },
      { key: 'abort', label: 'Stop the workflow' },
    ];
    const pick = await this.withPhone(choiceDialog({ title: `${step.id} ${step.title} did not finish`, body: [short(reason, 400)], options }),
      `✖ ${step.id} ${step.title} did not finish\n${short(reason, 400)}`, options);
    if (pick !== undefined) {
      if (pick === 'undo') this.undo(step.id);
      return pick === 'retry' || pick === 'skip' ? pick : 'abort';
    }
    const a = await ask(`  ${k.gray(`[r]etry · [s]kip${afterChecks ? ' (keep changes)' : ''} · [u]ndo step and stop · [a]bort`)} › `);
    const c = (a || 'a')[0].toLowerCase();
    if (c === 'r') return 'retry';
    if (c === 's') return 'skip';
    if (c === 'u') this.undo(step.id);
    return 'abort';
  }

  finish(t0, stopped) {
    const st = this.state;
    const head = this.shadow.snap('orc: end');
    const n = st.plan.steps.filter((s) => st.status[s.id] === 'done').length;
    const stat = this.shadow.stat(st.base, head);
    this.rememberVault(st, stopped, head);
    // A desktop notification when long work ends (cfg.notify, cfg.notifyAfterSec).
    const took = Date.now() - board.start;
    if (shouldNotify(took, this.cfg)) {
      const failedAny = st.plan.steps.some((s) => st.status[s.id] === 'failed');
      if (this.remote?.paired?.()) this.remote.notify(`orc: ${stopped ? (failedAny ? 'failed' : 'stopped') : 'done'} · ${st.plan.direct ? short(st.task, 80) : board.name || 'workflow'} · ${fmtDur(took)}`, short(this.lastReply || '', 1500)).catch(() => {});
      try { notify({ title: `orc: ${stopped ? (failedAny ? 'failed' : 'stopped') : 'done'}`, body: `${st.plan.direct ? short(st.task, 80) : board.name || 'workflow'} · ${fmtDur(took)}` }); } catch { /* optional */ }
    }
    if (!st.plan.direct) {
      const failed = st.plan.steps.some((s) => st.status[s.id] === 'failed');
      const files = head ? this.shadow.changed(st.base, head) : [];
      this.hook('afterWorkflow', { files, status: stopped ? (failed ? 'failed' : 'stopped') : 'done' });
      if (!stopped) this.hook('onDone', { files, status: 'done' });
    }
    if (st.plan.direct) {
      // A direct turn only needs the file summary, if anything changed.
      if (stat) log(k.gray(stat.replace(/^/gm, '  ')));
      if (stopped) log(k.yellow('■ stopped') + k.gray(' · /rewind restores the files'));
      st.finished = !stopped;
      this.save();
      return !stopped;
    }
    this.lastReply = [st.plan.summary, ...st.plan.steps.map((s) => `- ${s.id} ${s.title}: ${st.status[s.id] || 'not run'}${st.summaries[s.id] ? ` · ${st.summaries[s.id]}` : ''}`)].filter(Boolean).join('\n');
    const agents = board.items.filter((i) => !i.side && i.agent).length;
    const failed = st.plan.steps.some((s) => st.status[s.id] === 'failed');
    const word = stopped ? (board.paused ? 'paused' : failed ? 'failed' : 'stopped') : 'done';
    const mark = stopped ? (failed ? k.red('⏺') : k.yellow('⏺')) : k.green('⏺');
    log(`\n${mark} ${k.bold(`Workflow(${board.name || 'workflow'})`)} ${k.gray(`· ${word} · ${n}/${st.plan.steps.length} steps · ${agents} agents · ${fmtDur(Date.now() - board.start)} · ↓ ${fmtTok(board.tokens())} tokens`)}`);
    st.plan.steps.forEach((s, i) => {
      const ss = st.status[s.id];
      const ic = ss === 'done' ? k.green('✔') : ss === 'failed' ? k.red('✖') : ss === 'skipped' ? k.gray('⊘') : k.gray('○');
      log(`  ${i ? ' ' : k.gray('⎿')}  ${ic} ${k.bold(s.id)} ${s.title}${st.summaries[s.id] ? k.gray(` · ${short(st.summaries[s.id], 140)}`) : ''}`);
    });
    if (stat) log(k.gray(stat.replace(/^/gm, '     ')));
    log(k.gray(`     tokens: ${ledgerLine(st.ledger)}`));
    st.paused = stopped && !failed && st.plan.steps.some((s) => !FINISHED.has(st.status[s.id]));
    st.name = board.name;
    if (st.paused) log(k.yellow('     ⏸ paused · type what to change and it continues · Enter continues as is · /run edit opens the plan'));
    else log(k.gray(stopped ? '     /run continues · /rewind restores the files · ctrl+o shows every agent' : '     /rewind restores the files · ctrl+o shows every agent'));
    st.finished = !stopped;
    this.save();
    return !stopped;
  }

  // .orc/hooks.json: never lets a hook error break a run.
  async hook(event, ctx) {
    try { return await runHooks(event, { task: this.state?.task || '', ...ctx }, { cwd: this.cwd, log }); }
    catch (e) { log(k.yellow(`hook ${event}: ${e.message}`)); return { ok: true, failures: [] }; }
  }

  // Writes the turn or workflow into the vault, so the next agent knows what happened.
  rememberVault(st, stopped, head) {
    if (!this.vault || !st?.plan) return;
    try {
      const steps = st.plan.steps.map((s) => ({
        id: s.id, title: s.title, model: this.nameOf(s.agent, this.stepModel(s)), effort: this.stepEffort(s),
        status: st.status[s.id], summary: st.summaries[s.id], files: st.files?.[s.id] || [], learned: st.learned?.[s.id] || [],
      }));
      const files = head ? this.shadow.changed(st.base, head) : [...new Set(steps.flatMap((s) => s.files))];
      if (st.plan.direct) {
        const s = steps[0];
        this.vault.recordTurn({ task: st.task, reply: s?.summary || '', model: s?.model || '', files, learned: s?.learned || [] });
        return;
      }
      const failed = st.plan.steps.some((s) => st.status[s.id] === 'failed');
      this.vault.recordTask({
        task: st.task, name: board.name, summary: st.plan.summary, steps, files, reviews: st.reviews,
        status: stopped ? (failed ? 'failed' : 'stopped') : 'done', mode: this.cfg.mode,
        tokens: board.tokens(), started: new Date(st.created || Date.now()),
      });
    } catch (e) {
      if (process.env.ORC_DEBUG) log(k.gray(`vault: ${e.message}`));
    }
  }
}
installExtras(Engine); // undo, redo, diff, status, btw, aside, codeReview, context, compact, cost: engine-extras.js

// What a task returned, readable: the summary of the JSON answer, or the plan's steps.
function prettyResult(text) {
  const j = extractJSON(text);
  if (!j) return String(text || '').trim();
  if (Array.isArray(j.steps)) {
    return [j.summary, j.answer, ...j.steps.map((s) => `- **${s.id || ''}** ${s.title || ''} → ${s.agent || ''}`), ...(j.issues || []).map((i) => `- issue: ${i}`)]
      .filter(Boolean).join('\n');
  }
  if ('ok' in j && Array.isArray(j.issues)) return j.ok ? 'No issues.' : j.issues.map((i) => `- ${i}`).join('\n');
  return [j.summary, j.note && `**note:** ${j.note}`].filter(Boolean).join('\n\n') || String(text).trim();
}
