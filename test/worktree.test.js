import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Shadow } from '../src/snapshot.js';
import { createWorktree, collectChanges, applyChanges, removeWorktree, bestOfN, listWorktrees } from '../src/worktree.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orc-wt-test-'));
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');

function project() {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'b.js'), 'export const b = 2;\n');
  fs.writeFileSync(path.join(dir, 'old.txt'), 'remove me\n');
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\n');
  fs.writeFileSync(path.join(dir, 'logo.bin'), Buffer.from([0, 1, 2, 3, 255]));
  const shadow = new Shadow(dir);
  assert.equal(shadow.init(), true);
  return { dir, shadow, sha: shadow.snap('base') };
}

test('two worktrees, changes collected and both applied to the project', () => {
  const { dir, sha } = project();
  const wts = [];
  try {
    wts.push(createWorktree(dir, sha, 'step one'), createWorktree(dir, sha, 'step two'));
    const [w1, w2] = wts;
    assert.notEqual(w1.dir, w2.dir);
    assert.equal(read(w1.dir, 'src', 'a.js'), 'export const a = 1;\n');
    // node_modules is linked in, not copied, and never collected.
    assert.equal(read(w1.dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
    assert.deepEqual(w1.links, ['node_modules']);

    // Worktree 1: edit a file, add a new one (non-ASCII name), delete one, change a binary.
    fs.writeFileSync(path.join(w1.dir, 'src', 'a.js'), 'export const a = 10;\n');
    fs.writeFileSync(path.join(w1.dir, 'src', 'ახალი.js'), 'export const ka = "გამარჯობა";\n');
    fs.rmSync(path.join(w1.dir, 'old.txt'));
    fs.writeFileSync(path.join(w1.dir, 'logo.bin'), Buffer.from([9, 0, 8, 0, 7]));
    fs.writeFileSync(path.join(w1.dir, 'node_modules', 'dep', 'extra.js'), '// lands in the real node_modules\n');
    // Worktree 2: different files only.
    fs.writeFileSync(path.join(w2.dir, 'src', 'b.js'), 'export const b = 20;\n');
    fs.mkdirSync(path.join(w2.dir, 'docs'));
    fs.writeFileSync(path.join(w2.dir, 'docs', 'notes.md'), '# notes\n');

    const c1 = collectChanges(w1);
    const c2 = collectChanges(w2);
    assert.deepEqual(c1.files.sort(), ['logo.bin', 'old.txt', 'src/a.js', 'src/ახალი.js'].sort());
    assert.deepEqual(c2.files.sort(), ['docs/notes.md', 'src/b.js']);
    assert.match(c1.patch, /GIT binary patch/);

    assert.deepEqual(applyChanges(dir, c1.patch), { ok: true, error: '', conflicts: [] });
    assert.deepEqual(applyChanges(dir, c2.patch), { ok: true, error: '', conflicts: [] });
    assert.equal(read(dir, 'src', 'a.js'), 'export const a = 10;\n');
    assert.equal(read(dir, 'src', 'b.js'), 'export const b = 20;\n');
    assert.equal(read(dir, 'src', 'ახალი.js'), 'export const ka = "გამარჯობა";\n');
    assert.equal(read(dir, 'docs', 'notes.md'), '# notes\n');
    assert.equal(fs.existsSync(path.join(dir, 'old.txt')), false);
    assert.deepEqual([...fs.readFileSync(path.join(dir, 'logo.bin'))], [9, 0, 8, 0, 7]);
    // A patch that no longer applies is refused and leaves the files alone.
    const again = applyChanges(dir, c2.patch);
    assert.equal(again.ok, false);
    assert.ok(again.conflicts.length > 0, again.error);
    assert.equal(read(dir, 'src', 'b.js'), 'export const b = 20;\n');
    assert.deepEqual(applyChanges(dir, ''), { ok: true, error: '', conflicts: [] });
  } catch (e) {
    for (const wt of wts) removeWorktree(wt);
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  try {
    for (const wt of wts) removeWorktree(wt);
    for (const wt of wts) assert.equal(fs.existsSync(wt.dir), false);
    // Removing the copies never deletes through the junction.
    assert.equal(read(dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
    assert.equal(fs.existsSync(path.join(dir, 'node_modules', 'dep', 'extra.js')), true);
    assert.deepEqual(listWorktrees(dir), []);
    assert.equal(fs.existsSync(path.join(dir, '.orc', 'shadow.git', 'worktrees')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('threeWay merges edits to different parts of one file and reports real clashes', () => {
  const { dir, sha } = project();
  const wts = [];
  try {
    wts.push(createWorktree(dir, sha, 'x', { link: [] }), createWorktree(dir, sha, 'y', { link: [] }), createWorktree(dir, sha, 'z', { link: [] }));
    const [w1, w2, w3] = wts;
    assert.deepEqual(w1.links, []);
    assert.equal(fs.existsSync(path.join(w1.dir, 'node_modules')), false);
    const edit = (w, from, to) => fs.writeFileSync(path.join(w.dir, 'shared.txt'), read(w.dir, 'shared.txt').replace(from, to));
    // Lines 2 and 5: separate changes whose context overlaps, so a plain apply refuses.
    edit(w1, 'line 2', 'line TWO');
    edit(w2, 'line 5', 'line FIVE');
    edit(w3, 'line 2', 'line dos');
    const [p1, p2, p3] = wts.map((w) => collectChanges(w).patch);
    assert.equal(applyChanges(dir, p1).ok, true);
    // Plain apply refuses: the context moved under it.
    assert.equal(applyChanges(dir, p2).ok, false);
    assert.equal(read(dir, 'shared.txt').includes('FIVE'), false);
    const merged = applyChanges(dir, p2, { threeWay: true });
    assert.equal(merged.ok, true, merged.error);
    assert.equal(read(dir, 'shared.txt'), 'line 1\nline TWO\nline 3\nline 4\nline FIVE\nline 6\nline 7\nline 8\n');
    const clash = applyChanges(dir, p3, { threeWay: true });
    assert.equal(clash.ok, false);
    assert.deepEqual(clash.conflicts, ['shared.txt']);
    assert.match(read(dir, 'shared.txt'), /<<<<<<<[\s\S]*line dos/);
  } finally {
    for (const wt of wts) removeWorktree(wt);
    assert.deepEqual(listWorktrees(dir), []);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bestOfN runs candidates in parallel, applies the winner and cleans up', async () => {
  const { dir, sha } = project();
  try {
    const seen = [];
    const { winner, candidates, applied } = await bestOfN({
      cwd: dir, sha, n: 3,
      run: async (i, wdir) => {
        seen.push(wdir);
        await new Promise((r) => setTimeout(r, 20));
        if (i === 2) throw new Error('agent crashed');
        fs.writeFileSync(path.join(wdir, 'src', 'a.js'), `export const a = ${100 + i};\n`);
        return { text: `try ${i}` };
      },
      judge: async (cands) => {
        assert.equal(cands.length, 3);
        assert.deepEqual(cands[0].files, ['src/a.js']);
        assert.equal(cands[2].error, 'agent crashed');
        assert.deepEqual(cands[2].files, []);
        return cands.findIndex((c) => c.result?.text === 'try 1');
      },
    });
    assert.equal(winner, 1);
    assert.equal(candidates[1].result.text, 'try 1');
    assert.equal(applied.ok, true);
    assert.equal(read(dir, 'src', 'a.js'), 'export const a = 101;\n');
    assert.equal(new Set(seen).size, 3);
    for (const d of seen) assert.equal(fs.existsSync(d), false);
    assert.deepEqual(listWorktrees(dir), []);

    // A judge that throws still leaves nothing behind.
    await assert.rejects(bestOfN({ cwd: dir, n: 2, run: async () => {}, judge: async () => { throw new Error('judge down'); } }), /judge down/);
    assert.deepEqual(listWorktrees(dir), []);
    // A judge that keeps none applies nothing.
    const none = await bestOfN({ cwd: dir, n: 1, run: async (i, w) => fs.writeFileSync(path.join(w, 'x.txt'), 'x'), judge: () => -1 });
    assert.equal(none.winner, null);
    assert.equal(fs.existsSync(path.join(dir, 'x.txt')), false);
    assert.deepEqual(listWorktrees(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
