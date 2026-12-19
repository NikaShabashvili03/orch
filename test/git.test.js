import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  isRepo, status, diffForMessage, recentSubjects, commitPrompt, cleanMessage, commit,
  prPrompt, createPR, branchFor,
} from '../src/git.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orc-git-test-'));
const git = (cwd, ...args) => spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });

function repo() {
  const dir = tmp();
  git(dir, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(dir, 'config', k, v);
  return dir;
}

test('isRepo tells a repository from a plain folder', () => {
  const plain = tmp();
  const dir = repo();
  try {
    assert.equal(isRepo(dir), true);
    assert.equal(isRepo(plain), false);
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('status, diffForMessage and commit with a multi-line Georgian message', async () => {
  const dir = repo();
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'bee\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'feat: first');

    // Nothing staged: the message covers every change, new files included.
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
    fs.writeFileSync(path.join(dir, 'ახალი.txt'), 'გამარჯობა\n');
    let st = status(dir);
    assert.equal(st.branch, 'main');
    assert.deepEqual(st.staged, []);
    assert.deepEqual(st.unstaged, ['a.txt']);
    assert.deepEqual(st.untracked, ['ახალი.txt']);
    assert.equal(st.hasRemote, false);
    let d = diffForMessage(dir);
    assert.equal(d.scope, 'all');
    assert.match(d.diff, /\+two/);
    assert.match(d.diff, /\+გამარჯობა/);
    assert.match(d.stat, /ახალი\.txt \(new file\)/);

    // Something staged: only that.
    git(dir, 'add', 'a.txt');
    st = status(dir);
    assert.deepEqual(st.staged, ['a.txt']);
    d = diffForMessage(dir, 50);
    assert.equal(d.scope, 'staged');
    assert.doesNotMatch(d.diff, /გამარჯობა/);
    assert.match(d.diff, /diff truncated/);

    const prompt = commitPrompt({ diff: d.diff, stat: d.stat, recentLog: recentSubjects(dir) });
    assert.match(prompt, /- feat: first/);
    assert.match(prompt, /72 characters/);

    // Staged only a.txt, so the untracked file stays out.
    const msg = 'fix: handle "quotes" and \'apostrophes\'\n\nქართული ტექსტი: გამარჯობა $HOME %PATH% `tick`\nsecond line';
    const r = await commit(dir, msg);
    assert.equal(r.ok, true, r.output);
    assert.match(r.sha, /^[0-9a-f]{40}$/);
    const body = git(dir, 'log', '-1', '--format=%B').stdout.trim();
    assert.equal(body, msg);
    assert.deepEqual(git(dir, 'show', '--name-only', '--format=', 'HEAD').stdout.trim().split('\n'), ['a.txt']);
    assert.deepEqual(status(dir).untracked, ['ახალი.txt']);

    // Nothing staged now: commit stages everything.
    const r2 = await commit(dir, 'chore: add greeting');
    assert.equal(r2.ok, true, r2.output);
    assert.deepEqual(status(dir).untracked, []);
    const r3 = await commit(dir, 'chore: nothing');
    assert.equal(r3.ok, false);
    assert.match(r3.output, /nothing to commit/);
    assert.equal(git(dir, 'log', '--format=%s').stdout.trim().split('\n').length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commit runs hooks and reports their failure', async () => {
  const dir = repo();
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
    const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
    const r = await commit(dir, 'feat: blocked', { all: true });
    assert.equal(r.ok, false);
    assert.match(r.output, /hook says no/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanMessage strips fences, labels and quotes', () => {
  assert.equal(cleanMessage('```\nfeat: x\n\nbody\n```'), 'feat: x\n\nbody');
  assert.equal(cleanMessage('Commit message: "fix: y"'), 'fix: y');
  assert.ok(cleanMessage(`feat: ${'word '.repeat(30)}`).length <= 72);
});

test('prPrompt asks for JSON; createPR without gh fails cleanly', async () => {
  assert.match(prPrompt({ base: 'main', log: '- feat: x', diffStat: ' a | 1 +' }), /"title"/);
  const dir = repo();
  try {
    const r = await createPR(dir, { title: 't', body: 'b', gh: 'gh-orc-definitely-missing' });
    assert.equal(r.ok, false);
    assert.equal(r.url, '');
    assert.match(r.error, /gh\) is not installed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('branchFor makes slug branch names', () => {
  assert.equal(branchFor('Add login form!'), 'orc/add-login-form');
  assert.equal(branchFor('შესვლის ფორმა'), 'orc/shesvlis-porma');
  assert.match(branchFor('!!!'), /^orc\/task-[a-z0-9]+$/);
  assert.ok(branchFor('a very long task description that keeps going and going forever').length <= 44);
});
