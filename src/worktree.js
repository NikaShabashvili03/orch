// Isolated copies of the project for parallel steps and "best of N". They are linked
// worktrees of the shadow repo (.orc/shadow.git), so they work in folders that are not git
// repositories and never touch the project's own .git.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Shadow } from './snapshot.js';

const win = process.platform === 'win32';

function git(args, cwd) {
  return spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, encoding: 'utf8', maxBuffer: 256e6, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const gitDirOf = (cwd) => path.join(cwd, '.orc', 'shadow.git');
const errText = (r) => (r.stderr || r.stdout || r.error?.message || '').trim();

// A worktree of the shadow repo at `sha` (default: a checkpoint of the files as they are now).
// opts.link: folders of the project to link into the copy (a junction on Windows, a symlink
// elsewhere) because they are ignored and not checked out. Default ['node_modules'].
// An agent that runs `npm install` in the copy changes the real node_modules: pass link: []
// to avoid that.
export function createWorktree(cwd, sha, label = '', { link = ['node_modules'] } = {}) {
  const shadow = new Shadow(cwd);
  if (!shadow.init()) throw new Error('git is not available');
  const gitDir = gitDirOf(cwd);
  const base = sha || shadow.snap('orc: worktree base');
  const tag = String(label).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20);
  const dir = path.join(os.tmpdir(), `orc-wt-${tag ? `${tag}-` : ''}${crypto.randomBytes(4).toString('hex')}`);
  const r = git(['--git-dir', gitDir, 'worktree', 'add', '--detach', '--force', dir, base], cwd);
  if (r.status !== 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    git(['--git-dir', gitDir, 'worktree', 'prune'], cwd);
    throw new Error(`git worktree add failed: ${errText(r)}`);
  }
  const links = [];
  for (const name of link || []) {
    const src = path.join(cwd, name);
    const dst = path.join(dir, name);
    try {
      if (!fs.statSync(src).isDirectory() || fs.existsSync(dst)) continue;
      fs.symlinkSync(src, dst, win ? 'junction' : 'dir');
      links.push(name);
    } catch { /* nothing to link, or no permission: the copy works without it */ }
  }
  return { dir, sha: base, cwd, gitDir, links, label };
}

// Pathspecs that keep linked folders out of `git add`. Folders the ignore rules already cover
// are left out: naming an ignored path makes `git add` fail.
const keepOut = (wt) => ['.', ...(wt.links || [])
  .filter((n) => git(['check-ignore', '-q', n], wt.dir).status !== 0)
  .map((n) => `:(exclude)${n.replace(/\\/g, '/')}`)];

// Everything the worktree changed against its base: new, modified and deleted files, as a
// binary-safe patch. Staging happens in the worktree's own index, not the project's.
export function collectChanges(wt) {
  const add = git(['add', '-A', '--', ...keepOut(wt)], wt.dir);
  if (add.status !== 0) return { files: [], patch: '', error: errText(add) };
  const names = git(['diff', '--cached', '--name-only', '-z', wt.sha], wt.dir);
  const files = (names.stdout || '').split('\0').filter(Boolean);
  if (!files.length) return { files, patch: '' };
  const d = git(['diff', '--cached', '--binary', '--no-color', '--no-ext-diff', wt.sha], wt.dir);
  if (d.status !== 0) return { files, patch: '', error: errText(d) };
  return { files, patch: d.stdout };
}

// Files a patch fails on, from git apply's messages.
function conflictsOf(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/^error: (?:patch failed: (.+?):\d+|(.+?): (?:does not exist in|already exists in|does not match|patch does not apply))/gm)) {
    out.add((m[1] || m[2]).trim());
  }
  for (const m of String(text).matchAll(/^(?:U |CONFLICT.*?in )(.+)$/gm)) out.add(m[1].trim());
  for (const m of String(text).matchAll(/^Applied patch to '(.+?)' with conflicts\.$/gm)) out.add(m[1]);
  return [...out];
}

// Apply a patch from collectChanges to the real working tree. It is checked first, so a
// patch that does not apply leaves the files untouched. opts.threeWay: when the plain apply
// fails, merge against the base blobs in the shadow repo; changes to other parts of the same
// file then merge cleanly, and real clashes leave conflict markers (listed in `conflicts`).
export function applyChanges(cwd, patch, { threeWay = false } = {}) {
  if (!patch || !patch.trim()) return { ok: true, error: '', conflicts: [] };
  const gitDir = gitDirOf(cwd);
  const tmp = path.join(os.tmpdir(), `orc-patch-${crypto.randomBytes(4).toString('hex')}.diff`);
  fs.writeFileSync(tmp, patch);
  const base = ['--git-dir', gitDir, '--work-tree', cwd, 'apply', '--whitespace=nowarn'];
  try {
    const check = git([...base, '--check', tmp], cwd);
    if (check.status === 0) {
      const r = git([...base, tmp], cwd);
      return r.status === 0 ? { ok: true, error: '', conflicts: [] } : { ok: false, error: errText(r), conflicts: conflictsOf(errText(r)) };
    }
    if (!threeWay) return { ok: false, error: errText(check), conflicts: conflictsOf(errText(check)) };
    // --3way works on the index too: bring the shadow index up to date with the files first.
    git(['--git-dir', gitDir, '--work-tree', cwd, 'add', '-A'], cwd);
    const r = git([...base, '--3way', tmp], cwd);
    const text = `${r.stdout || ''}\n${r.stderr || ''}`;
    const conflicts = conflictsOf(text);
    return { ok: r.status === 0 && !conflicts.length, error: r.status === 0 ? '' : text.trim(), conflicts };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Remove the copy and its record in shadow.git. Links are removed first, so nothing ever
// deletes through a junction into the project.
export function removeWorktree(wt) {
  if (!wt?.dir) return;
  for (const name of wt.links || []) {
    const p = path.join(wt.dir, name);
    // Node reports a junction as a symbolic link; unlinking it leaves the target alone.
    try { if (fs.lstatSync(p).isSymbolicLink()) fs.unlinkSync(p); } catch { /* already gone */ }
  }
  const gitDir = wt.gitDir || gitDirOf(wt.cwd);
  git(['--git-dir', gitDir, 'worktree', 'remove', '--force', '--force', wt.dir], wt.cwd);
  // Leftovers (ignored files, locked handles): rm does not follow links, then prune the record.
  for (let i = 0; i < 3 && fs.existsSync(wt.dir); i++) {
    try { fs.rmSync(wt.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* retry */ }
  }
  git(['--git-dir', gitDir, 'worktree', 'prune'], wt.cwd);
}

// Run `run(i, dir)` in n isolated copies at once, let `judge(candidates)` pick one, apply the
// winner to the project. Every copy is removed, even when something throws.
// A candidate is { i, files, patch, result, error }. judge returns an index into candidates,
// or -1/null to keep none.
export async function bestOfN({ cwd, sha, n = 2, run, judge, link, threeWay = false }) {
  const wts = [];
  try {
    const shadow = new Shadow(cwd);
    if (!shadow.init()) throw new Error('git is not available');
    const base = sha || shadow.snap('orc: before best of N');
    for (let i = 0; i < n; i++) wts.push(createWorktree(cwd, base, `best-${i}`, link ? { link } : {}));
    const results = await Promise.all(wts.map(async (wt, i) => {
      try { return { result: await run(i, wt.dir, wt) }; } catch (e) { return { error: e?.message || String(e) }; }
    }));
    const candidates = wts.map((wt, i) => ({ i, ...collectChanges(wt), ...results[i] }));
    const pick = await judge(candidates);
    const winner = Number.isInteger(pick) && candidates[pick] ? pick : null;
    let applied = null;
    if (winner !== null) applied = applyChanges(cwd, candidates[winner].patch, { threeWay });
    return { winner, candidates, applied };
  } finally {
    for (const wt of wts) {
      try { removeWorktree(wt); } catch { /* keep removing the others */ }
    }
  }
}

// Worktrees shadow.git still records besides the main one (for tests and /doctor).
export function listWorktrees(cwd) {
  const r = git(['--git-dir', gitDirOf(cwd), 'worktree', 'list', '--porcelain'], cwd);
  return (r.stdout || '').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)).slice(1);
}
