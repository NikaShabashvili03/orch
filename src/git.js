// The user's own git repository: status, /commit and /pr. orc never amends, never skips
// hooks, never pushes unless asked, and adds no attribution of its own.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { which, runStream } from './proc.js';

function git(cwd, args) {
  return spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, encoding: 'utf8', maxBuffer: 256e6, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// Async git for commands that may run hooks or the network, so the UI keeps drawing.
function gitAsync(cwd, args, { timeoutMs = 600000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('git', ['-c', 'core.quotepath=false', ...args], {
      cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    let out = '';
    const add = (d) => { out = (out + d).slice(-20000); };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', (e) => add(e.message));
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out: out.trim() }); });
  });
}

const tmpFile = (ext) => path.join(os.tmpdir(), `orc-${crypto.randomBytes(4).toString('hex')}.${ext}`);
const lines = (s) => String(s || '').split('\n').map((l) => l.trimEnd()).filter(Boolean);

export function isRepo(cwd) {
  const r = git(cwd, ['rev-parse', '--is-inside-work-tree']);
  return r.status === 0 && r.stdout.trim() === 'true';
}

export function hasHead(cwd) {
  return git(cwd, ['rev-parse', '--verify', '-q', 'HEAD']).status === 0;
}

// { branch, staged, unstaged, untracked, ahead, behind, hasRemote, upstream }
export function status(cwd) {
  const r = git(cwd, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']);
  const st = { branch: '', staged: [], unstaged: [], untracked: [], ahead: 0, behind: 0, hasRemote: false, upstream: '' };
  if (r.status !== 0) return st;
  const parts = r.stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e) continue;
    if (e.startsWith('# branch.head ')) st.branch = e.slice(14) === '(detached)' ? '' : e.slice(14);
    else if (e.startsWith('# branch.upstream ')) st.upstream = e.slice(18);
    else if (e.startsWith('# branch.ab ')) {
      const m = e.match(/\+(\d+) -(\d+)/);
      if (m) { st.ahead = +m[1]; st.behind = +m[2]; }
    } else if (e.startsWith('? ')) st.untracked.push(e.slice(2));
    else if (/^[12u] /.test(e)) {
      const f = e.split(' ');
      const xy = f[1];
      // Ordinary: 8 fields before the path; renamed: 9 (score), then the old path as its own entry.
      const file = f.slice(e[0] === '1' ? 8 : e[0] === '2' ? 9 : 10).join(' ');
      if (e[0] === '2') i++;
      if (e[0] === 'u') { st.unstaged.push(file); continue; }
      if (xy[0] !== '.') st.staged.push(file);
      if (xy[1] !== '.') st.unstaged.push(file);
    }
  }
  st.hasRemote = lines(git(cwd, ['remote']).stdout).length > 0;
  return st;
}

// The diff to describe in a commit message: what is staged, or every change (with new
// files) when nothing is. { diff, stat, scope: 'staged'|'all', empty }
export function diffForMessage(cwd, maxChars = 12000) {
  const st = status(cwd);
  const staged = st.staged.length > 0;
  const head = hasHead(cwd);
  const args = staged ? ['--cached'] : head ? ['HEAD'] : [];
  const opts = ['--no-color', '--no-ext-diff'];
  let diff = git(cwd, ['diff', ...opts, ...args]).stdout || '';
  let stat = (git(cwd, ['diff', ...opts, '--stat=100', ...args]).stdout || '').trimEnd();
  if (!staged && st.untracked.length) {
    stat += `${stat ? '\n' : ''}${st.untracked.map((f) => ` ${f} (new file)`).join('\n')}`;
    for (const f of st.untracked) {
      if (diff.length > maxChars) break;
      let text = '';
      try {
        const buf = fs.readFileSync(path.join(cwd, f));
        text = buf.includes(0) ? '(binary file)' : buf.toString('utf8').slice(0, 3000);
      } catch { continue; }
      diff += `\n--- /dev/null\n+++ b/${f}\n${text.split('\n').map((l) => `+${l}`).join('\n')}\n`;
    }
  }
  const empty = !diff.trim() && !stat.trim();
  if (diff.length > maxChars) diff = `${diff.slice(0, maxChars)}\n… (diff truncated)`;
  return { diff, stat, scope: staged ? 'staged' : 'all', empty };
}

export function recentSubjects(cwd, n = 5) {
  if (!hasHead(cwd)) return [];
  return lines(git(cwd, ['log', `-${n}`, '--format=%s']).stdout);
}

export function commitPrompt({ diff, stat, recentLog = [] }) {
  const log = Array.isArray(recentLog) ? recentLog : lines(recentLog);
  return `Write a git commit message for the changes below.

Rules:
- Follow the style of this repository's recent commit subjects${log.length ? '' : ' (none yet: use conventional commits, e.g. "feat: add login form")'}.
- First line: the subject, at most 72 characters, imperative mood, no trailing period.
- Then, only if it helps: a blank line and a short body (wrap at 72) saying what changed and why.
- Describe the change itself; do not mention tools, agents or who wrote it. No sign-off or co-author lines.
- Reply with the message only: plain text, no code fences, no quotes, no commentary.
${log.length ? `\nRecent subjects:\n${log.map((s) => `- ${s}`).join('\n')}\n` : ''}
Files:
${stat || '(none)'}

Diff:
${diff || '(empty)'}`;
}

// An agent's reply, cleaned into a commit message: fences, quotes and a "Commit message:"
// label removed, the subject cut to 72 characters.
export function cleanMessage(text) {
  let t = String(text || '').replace(/\r\n/g, '\n').trim();
  const fence = t.match(/```[\w-]*\n([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  t = t.replace(/^(?:commit message|message)\s*:\s*/i, '').trim();
  if (/^(["'`]).*\1$/s.test(t)) t = t.slice(1, -1).trim();
  const [subject = '', ...rest] = t.split('\n');
  let s = subject.trim();
  if (s.length > 72) s = `${s.slice(0, 71).replace(/\s+\S*$/, '')}…`;
  const body = rest.join('\n').trim();
  return body ? `${s}\n\n${body}` : s;
}

// Commit with `message`. Stages everything when `all` or when nothing is staged. The
// message goes through a file, so quotes and non-ASCII text are safe. Hooks run.
// Returns { ok, sha, output }.
export async function commit(cwd, message, { all = false } = {}) {
  const msg = String(message || '').trim();
  if (!msg) return { ok: false, sha: '', output: 'empty commit message' };
  if (all || !status(cwd).staged.length) {
    const a = git(cwd, ['add', '-A']);
    if (a.status !== 0) return { ok: false, sha: '', output: (a.stderr || '').trim() };
  }
  if (!status(cwd).staged.length) return { ok: false, sha: '', output: 'nothing to commit' };
  const file = tmpFile('txt');
  fs.writeFileSync(file, `${msg}\n`, 'utf8');
  try {
    const r = await gitAsync(cwd, ['commit', '-F', file]);
    if (r.code !== 0) return { ok: false, sha: '', output: r.out };
    return { ok: true, sha: git(cwd, ['rev-parse', 'HEAD']).stdout.trim(), output: r.out };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// The branch a PR targets: origin's default branch, else main or master.
export function defaultBase(cwd) {
  const r = git(cwd, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']);
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().replace(/^origin\//, '');
  for (const b of ['main', 'master']) {
    if (git(cwd, ['rev-parse', '--verify', '-q', b]).status === 0) return b;
  }
  return 'main';
}

// What the PR contains: commits and a stat against `base` (origin/base when it exists).
export function prContext(cwd, base = defaultBase(cwd)) {
  const remote = git(cwd, ['rev-parse', '--verify', '-q', `origin/${base}`]).status === 0 ? `origin/${base}` : base;
  const log = (git(cwd, ['log', '--no-color', '--format=- %s%n%b', `${remote}..HEAD`]).stdout || '').trim();
  const diffStat = (git(cwd, ['diff', '--no-color', '--stat=100', `${remote}...HEAD`]).stdout || '').trimEnd();
  return { base, log, diffStat };
}

export function prPrompt({ base, log, diffStat }) {
  return `Write a pull request title and description for merging this branch into "${base}".

Rules:
- title: at most 70 characters, says what the PR does.
- body: markdown. A "## Summary" with 1-4 bullets, then "## Test plan" with how to check it.
- Describe the change itself; do not mention tools, agents or who wrote it.
- Reply with JSON only: {"title": "...", "body": "..."}

Commits:
${log || '(none)'}

Files:
${diffStat || '(none)'}`;
}

// Open a PR with the GitHub CLI. push: push the branch first (git push -u origin HEAD).
// gh: the binary to use (tests pass a missing one). Returns { ok, url, error }.
export async function createPR(cwd, { title, body = '', base, draft = false, push = false, gh = 'gh' } = {}) {
  const bin = which(gh);
  if (!bin) {
    return { ok: false, url: '', error: 'GitHub CLI (gh) is not installed. Install it from https://cli.github.com and run `gh auth login`.' };
  }
  if (!title) return { ok: false, url: '', error: 'a PR needs a title' };
  if (push) {
    const p = await gitAsync(cwd, ['push', '-u', 'origin', 'HEAD']);
    if (p.code !== 0) return { ok: false, url: '', error: `git push failed: ${p.out}` };
  }
  const file = tmpFile('md');
  fs.writeFileSync(file, body, 'utf8');
  try {
    const args = ['pr', 'create', '--title', title, '--body-file', file];
    if (base) args.push('--base', base);
    if (draft) args.push('--draft');
    const out = [];
    const r = await runStream({
      cmd: bin, args, cwd, onLine: (l) => out.push(l),
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' },
      timeoutMs: 120000,
    });
    const url = out.map((l) => l.match(/https?:\/\/\S+/)?.[0]).filter(Boolean).pop() || '';
    if (r.code !== 0) return { ok: false, url, error: (r.stderr || out.join('\n')).trim() || `gh exited with ${r.code}` };
    return { ok: true, url, error: '' };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// Georgian letters in Latin (the national transliteration), so branch names stay readable.
const KA = {
  ა: 'a', ბ: 'b', გ: 'g', დ: 'd', ე: 'e', ვ: 'v', ზ: 'z', თ: 't', ი: 'i', კ: 'k', ლ: 'l', მ: 'm', ნ: 'n',
  ო: 'o', პ: 'p', ჟ: 'zh', რ: 'r', ს: 's', ტ: 't', უ: 'u', ფ: 'p', ქ: 'k', ღ: 'gh', ყ: 'q', შ: 'sh',
  ჩ: 'ch', ც: 'ts', ძ: 'dz', წ: 'ts', ჭ: 'ch', ხ: 'kh', ჯ: 'j', ჰ: 'h',
};

// A branch name for a task: "Add login form" → orc/add-login-form.
export function branchFor(task, prefix = 'orc/') {
  const latin = [...String(task || '')].map((c) => KA[c] ?? c).join('')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const words = latin.replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  let slug = '';
  for (const w of words) {
    if (slug && slug.length + w.length + 1 > 40) break;
    slug = slug ? `${slug}-${w}` : w.slice(0, 40);
  }
  return `${prefix}${slug || `task-${Date.now().toString(36)}`}`;
}

// Create and switch to a new branch (for /pr from the default branch).
export function switchNew(cwd, name) {
  const r = git(cwd, ['switch', '-c', name]);
  return { ok: r.status === 0, error: (r.stderr || '').trim() };
}
