// Git and review: /commit /pr /review /security-review.
import { available, extractJSON } from '../agents.js';
import { k, log, ask, short } from '../ui.js';
import { tail } from '../proc.js';
import { choiceDialog } from '../launch.js';
import * as git from '../git.js';
import { splitAgent } from './shared.js';

// A cheap agent writes the text; it only reads (plan permission), never edits.
async function writer(engine, prompt, label) {
  const av = available(engine.cfg);
  const solo = engine.cfg.solo || {};
  const agent = av.includes(solo.agent) ? solo.agent : engine.plannerAgent();
  if (!agent) { log(k.red('No agent available.')); return null; }
  const r = await engine.call({ agent, role: 'review', effort: 'low', side: true, perm: 'plan', label, title: label, prompt, model: agent === solo.agent ? solo.model || '' : '' });
  if (!r.ok) { log(k.red(`✖ ${short(r.error, 300)}`)); return null; }
  return r.text;
}

// /commit: an agent writes the message in the repo's style, you confirm, git commits (hooks run).
async function commitFlow(engine, hint) {
  const cwd = engine.cwd;
  if (!git.isRepo(cwd)) return log(k.red('Not a git repository.'));
  const d = git.diffForMessage(cwd);
  if (d.empty) return log(k.gray('Nothing to commit.'));
  const hook = await engine.hook('beforeCommit', { files: [], status: 'commit' });
  if (!hook.ok) return log(k.red('beforeCommit hook failed: not committing'));
  const text = await writer(engine, `${git.commitPrompt({ diff: d.diff, stat: d.stat, recentLog: git.recentSubjects(cwd) })}${hint ? `\nThe user says: ${hint}` : ''}`, 'commit message');
  if (!text) return;
  let msg = git.cleanMessage(text);
  for (;;) {
    const pick = await choiceDialog({
      title: 'Commit?', body: [...msg.split('\n'), '', ...d.stat.split('\n').slice(-12).map((l) => k.gray(l)), '', k.gray(d.scope === 'staged' ? 'staged changes only' : 'all changes, untracked files included')],
      options: [{ key: 'yes', label: 'Commit' }, { key: 'edit', label: 'Edit the message' }, { key: 'no', label: 'Cancel' }],
    });
    const choice = pick === undefined ? ((await ask(`\n${msg}\n${k.cyan('Commit?')} ${k.gray('[y]es · [e]dit · [n]o')} › `)) || 'n')[0].toLowerCase() : pick;
    if (choice === 'edit' || choice === 'e') { const m = await ask(`${k.cyan('Message')} ${k.gray('(one line; empty keeps it)')} › `); if (m?.trim()) msg = m.trim(); continue; }
    if (choice !== 'yes' && choice !== 'y') return log(k.gray('  ⎿  Not committed'));
    break;
  }
  const res = await git.commit(cwd, msg, { all: d.scope === 'all' });
  log(res.ok ? `${k.green('⏺')} Committed ${k.bold(res.sha.slice(0, 7))} ${msg.split('\n')[0]}` : k.red(`✖ commit failed\n${tail(res.output, 20, 2000)}`));
}

// /pr: commits ahead of the base → a title and body by an agent → gh pr create.
async function prFlow(engine, arg) {
  const cwd = engine.cwd;
  if (!git.isRepo(cwd)) return log(k.red('Not a git repository.'));
  let st = git.status(cwd);
  if (st.staged.length || st.unstaged.length || st.untracked.length) log(k.yellow('There are uncommitted changes: /commit them first if they belong in the PR.'));
  if (st.branch === git.defaultBase(cwd)) {
    const name = git.branchFor(engine.state?.task || 'changes');
    const sw = git.switchNew(cwd, name);
    if (!sw.ok) return log(k.red(`✖ ${sw.error}`));
    log(k.gray(`  ⎿  on a new branch ${name}`));
    st = git.status(cwd);
  }
  const c = git.prContext(cwd);
  if (!c.log.trim()) return log(k.gray(`No commits ahead of ${c.base}.`));
  const text = await writer(engine, git.prPrompt(c), 'pull request');
  const j = text && extractJSON(text);
  if (!j?.title) return log(k.red('✖ the agent did not return a title'));
  const push = !st.upstream || st.ahead > 0;
  const pick = await choiceDialog({
    title: 'Open pull request?', body: [k.bold(j.title), '', ...String(j.body || '').split('\n').slice(0, 14), '', k.gray(`${st.branch} → ${c.base}${push ? ' · pushes the branch to origin' : ''}`)],
    options: [{ key: 'yes', label: 'Create' }, { key: 'draft', label: 'Create as draft' }, { key: 'no', label: 'Cancel' }],
  });
  const choice = pick === undefined ? ({ y: 'yes', d: 'draft' }[((await ask(`${k.cyan('Create PR?')} ${k.gray('[y]es · [d]raft · [n]o')} › `)) || 'n')[0]] || 'no') : pick;
  if (choice !== 'yes' && choice !== 'draft') return log(k.gray('  ⎿  No pull request'));
  const r = await git.createPR(cwd, { title: j.title, body: j.body, base: c.base, draft: choice === 'draft' || arg === 'draft', push });
  log(r.ok ? `${k.green('⏺')} Pull request: ${k.cyan(r.url)}` : k.red(`✖ ${r.error}`));
}

export const commands = {
  review: async ({ engine, setPref }, arg) => {
    if (['auto', 'on', 'off'].includes(arg)) { setPref('review', arg); return; }
    const { agent, rest: focus } = splitAgent(arg);
    await engine.codeReview({ focus, agent });
  },
  'security-review': ({ engine }, arg) => engine.codeReview({ security: true, focus: arg }),
  commit: ({ engine }, arg) => commitFlow(engine, arg),
  pr: ({ engine }, arg) => prFlow(engine, arg),
};
