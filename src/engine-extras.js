// The part of Engine that the slash commands call: checkpoints (undo, redo, diff, status), side
// questions (/btw, chat beside a background workflow), /review, and the conversation (context,
// compact, cost). engine.js copies these methods onto Engine.prototype, so they run as part of
// the engine ("this" is the engine). Moved here from engine.js unchanged.
import { spawnSync } from 'node:child_process';
import { available } from './agents.js';
import { repoMap } from './repo.js';
import * as P from './prompts.js';
import { k, log, short, fmtDur, fmtTok, usageStr } from './ui.js';
import { renderMarkdown, bullet } from './md.js';

const meta = (...parts) => k.gray(parts.filter(Boolean).join(' · '));

function sh_git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64e6, windowsHide: true });
  return r.status === 0 ? r.stdout : '';
}

export function ledgerLine(ledger = []) {
  if (!ledger.length) return 'none';
  const by = {};
  for (const e of ledger) {
    const b = (by[e.agent] ||= { calls: 0, fresh: 0, cached: 0, cost: 0 });
    b.calls++;
    b.fresh += (e.in || 0) + (e.out || 0);
    b.cached += e.cached || 0;
    b.cost += e.cost || 0;
  }
  return Object.entries(by).map(([a, b]) =>
    `${a} ${b.calls}× ${fmtTok(b.fresh)} new${b.cached ? `/${fmtTok(b.cached)} cached` : ''}${b.cost ? ` $${b.cost.toFixed(2)}` : ''}`).join(' · ');
}

export class EngineExtras {
  // ── utilities used by the REPL ──────────────────────────────────────
  undo(stepId) {
    const st = this.state;
    if (!st) return log(k.gray('Nothing to undo.'));
    const sha = stepId ? st.snaps[stepId] : st.base;
    if (!sha) return log(k.red(`No checkpoint for ${stepId}.`));
    const r = this.shadow.restore(sha);
    if (!r.ok) return log(k.red(`Undo failed: ${r.error}`));
    st.redo = r.before;
    const order = st.plan.steps.map((s) => s.id);
    for (const id of stepId ? order.slice(order.indexOf(stepId)) : order) delete st.status[id];
    st.finished = false;
    this.save();
    log(k.green(`↶ restored the files to before ${stepId || 'the task'}`) + k.gray(' · /redo reverses this · /run re-runs'));
  }

  redo() {
    const st = this.state;
    if (!st?.redo) return log(k.gray('Nothing to redo.'));
    const r = this.shadow.restore(st.redo);
    delete st.redo;
    this.save();
    log(r.ok ? k.green('↷ restored the files to before the undo') : k.red(`Redo failed: ${r.error}`));
  }

  diff(full = false) {
    if (!this.state) return log(k.gray('No task yet.'));
    this.shadow.init();
    const head = this.shadow.snap('orc: diff');
    const text = full ? this.shadow.diff(this.state.base, head, [], 200000) : this.shadow.stat(this.state.base, head);
    log(text || k.gray('No changes since the task started.'));
  }

  status() {
    const st = this.state;
    if (!st) return log(k.gray('No task yet.'));
    log(`${k.bold('Task')} ${short(st.task, 200)} ${meta(st.created?.slice(0, 16).replace('T', ' '), st.mode)}`);
    this.showPlan(st.plan, st.status);
    log(k.gray(`  tokens: ${ledgerLine(st.ledger)}`));
  }

  // /btw: a side question. Read-only, low effort, and not added to the conversation.
  async btw(question, agent) {
    const av = available(this.cfg);
    const solo = this.cfg.solo || {};
    const useSolo = !agent && this.cfg.run === 'direct' && av.includes(solo.agent);
    const who = agent && av.includes(agent) ? agent : useSolo ? solo.agent : this.plannerAgent();
    if (!who) return log(k.red('No agent available.'));
    const model = useSolo ? solo.model || '' : who === this.cfg.planner ? this.cfg.plannerModel || '' : '';
    // Runs beside the main task (its own abort controller), like Claude's /btw.
    const ctrl = new AbortController();
    this.sideCtrl = ctrl;
    try {
      const r = await this.call({
        agent: who, role: 'review', effort: 'low', model, side: true, signal: ctrl.signal,
        title: `btw: ${short(question, 40)}`, label: `btw ${who}`, prompt: P.askPrompt({ question, map: repoMap(this.cwd) }),
      });
      log(`\n${r.ok ? bullet(renderMarkdown(r.text.trim()), k.cyan('⏺')) : k.red(`✖ ${r.error}`)}`);
      log(k.gray(`  ⎿  btw · ${who} · ${fmtDur(r.ms)} · ${usageStr(r.usage)}`));
    } finally {
      if (this.sideCtrl === ctrl) this.sideCtrl = null;
    }
  }

  // A chat turn while a workflow runs in the background (Ctrl+B): the chosen model answers or
  // edits, told which files the workflow is working on so the two do not collide.
  async aside(task, agent, images = []) {
    const av = available(this.cfg);
    const solo = this.cfg.solo || {};
    const who = agent && av.includes(agent) ? agent : av.includes(solo.agent) ? solo.agent : this.plannerAgent();
    if (!who) return log(k.red('No agent available.'));
    const model = !agent || agent === solo.agent ? solo.model || '' : '';
    const effort = solo.effort || 'medium';
    const busyFiles = [...new Set((this.state?.plan?.steps || []).filter((s) => !['done', 'skipped'].includes(this.state.status[s.id])).flatMap((s) => s.files || []))];
    const bgNote = `A workflow is running in the background on: ${short(this.state?.task || '', 200)}${busyFiles.length ? `\nDo not edit these files, the workflow is working on them: ${busyFiles.join(', ')}` : ''}`;
    const ctrl = new AbortController();
    this.sideCtrl = ctrl;
    try {
      const r = await this.call({
        agent: who, role: 'exec', effort, model, side: true, signal: ctrl.signal, echo: true, images,
        title: short(task, 50), label: `${this.nameOf(who, model)}·${effort}`,
        prompt: `${P.directPrompt({ task, convo: this.convo, plan: this.permMode === 'plan' })}\n\n${bgNote}`,
      });
      const reply = String(r.text || '').replace(/^\s*LEARNED:.*$\n?/gm, '').trim();
      if (r.ok && reply) log(`\n${bullet(renderMarkdown(reply))}`);
      else if (!ctrl.signal.aborted) log(k.red(`✖ ${short(r.error, 300)}`));
      log(k.gray(`  ⎿  ${this.nameOf(who, model)}·${effort} · ${fmtDur(r.ms)} · ${usageStr(r.usage)} · workflow still running in the background`));
      this.lastReply = reply;
      this.convo = [...this.convo, { user: short(task, 200), agent: who, reply: short(reply, 600) }].slice(-6);
      try { this.vault?.recordTurn({ task, reply, model: this.nameOf(who, model) }); } catch { /* optional */ }
    } finally {
      if (this.sideCtrl === ctrl) this.sideCtrl = null;
    }
  }

  // /review, /security-review: a read-only review of the uncommitted changes, beside other work.
  async codeReview({ focus = '', security = false, agent } = {}) {
    let diff = sh_git(this.cwd, ['diff', 'HEAD']) || sh_git(this.cwd, ['diff']);
    if (!diff && this.state?.base) { this.shadow.init(); diff = this.shadow.diff(this.state.base, this.shadow.snap('orc: review'), [], 200000); }
    if (!diff?.trim()) return log(k.gray('No changes to review (git diff and the last task are both empty).'));
    const av = available(this.cfg);
    const who = agent && av.includes(agent) ? agent : this.cfg.reviewer !== 'auto' && av.includes(this.cfg.reviewer) ? this.cfg.reviewer : av.includes('claude') ? 'claude' : av[0];
    if (!who) return log(k.red('No agent available.'));
    const ctrl = new AbortController();
    this.sideCtrl = ctrl;
    try {
      const r = await this.call({
        agent: who, role: 'review', effort: 'high', side: true, signal: ctrl.signal,
        title: security ? 'Security review' : 'Code review', label: `review ${who}`,
        prompt: P.codeReviewPrompt({ diff: diff.slice(0, 120000), focus, security }),
      });
      log(`\n${r.ok ? bullet(renderMarkdown(r.text.trim())) : k.red(`✖ ${r.error}`)}`);
      log(k.gray(`  ⎿  ${security ? 'security review' : 'review'} · ${who} · ${fmtDur(r.ms)} · ${usageStr(r.usage)}`));
    } finally {
      if (this.sideCtrl === ctrl) this.sideCtrl = null;
    }
  }

  context() {
    if (!this.convo.length) return log(k.gray('The conversation is empty.'));
    for (const c of this.convo) log(`${k.cyan('›')} ${c.user}\n  ${k.gray(`${c.agent}: ${c.reply}`)}`);
    log(k.gray(`${this.convo.length} turns kept as one-line summaries · /compact shortens · /clear empties`));
  }

  compact() {
    this.convo = this.convo.slice(-3).map((c) => ({ ...c, user: short(c.user, 120), reply: short(c.reply, 160) }));
    log(k.gray(`Conversation compacted to ${this.convo.length} short turns.`));
  }

  clearConversation() { this.convo = []; }

  async checks() {
    this.ctrl = new AbortController();
    try {
      if (!(this.cfg.verify || []).length) return log(k.gray('No project checks configured. /init detects them.'));
      const fail = await this.runChecks([]);
      if (!fail && !this.aborted) log(k.green('All checks pass.'));
    } finally {
      this.ctrl = null;
    }
  }

  cost() {
    log(`${k.bold('This session')}  ${ledgerLine(this.session)}`);
    if (this.state?.ledger?.length) log(`${k.bold('Last task')}     ${ledgerLine(this.state.ledger)}`);
  }
}

// Copies the methods onto another class's prototype, keeping them non-enumerable like class methods.
export function installExtras(target) {
  for (const name of Object.getOwnPropertyNames(EngineExtras.prototype)) {
    if (name === 'constructor') continue;
    Object.defineProperty(target.prototype, name, Object.getOwnPropertyDescriptor(EngineExtras.prototype, name));
  }
}
