'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { execFileSync } = require('child_process');
const S = require('../lib/state'); const L = require('../lib/limits'); const V = require('../lib/vault'); const sh = require('../lib/shell');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orcvs-'));

test('workflow tree from state.json', () => {
  const d = tmp(); fs.mkdirSync(path.join(d, '.orc'));
  fs.writeFileSync(path.join(d, '.orc', 'state.json'), JSON.stringify({
    task: 'do x', created: new Date(Date.now() - 5 * 60000).toISOString(),
    plan: { steps: [{ id: 's1', title: 'A', agent: 'claude', model: 'm', effort: 'high' }, { id: 's2', title: 'B', agent: 'codex' }] },
    status: { s1: 'done', s2: 'running' }, snaps: { s1: 'abc' }, files: { s1: ['a.js'] },
  }));
  const [t] = S.buildWorkflowTree(S.loadState(d));
  assert.equal(t.status, 'running'); assert.equal(t.description, '1/2 · 5m ago');
  assert.equal(t.steps[0].icon, 'check'); assert.equal(t.steps[0].description, 'claude·m · high');
  assert.equal(t.steps[1].before, ''); assert.deepEqual(S.buildWorkflowTree(null), []);
});

test('findAfter / parseNameStatus / shadow query', () => {
  const log = 'c3\torc: after s3\nc2\torc: after s1,s2\nc1\torc: before s1,s2';
  assert.equal(S.findAfter(log, 's2', 'HEAD'), 'c2');
  assert.equal(S.findAfter(log, 's9', 'HEAD'), 'HEAD');
  assert.deepEqual(S.parseNameStatus('M\ta.js\nA\tb/c.js\nR100\told.js\tnew.js'),
    [{ status: 'M', path: 'a.js', oldPath: undefined }, { status: 'A', path: 'b/c.js', oldPath: undefined }, { status: 'R', path: 'new.js', oldPath: 'old.js' }]);
  assert.equal(S.parseShadowQuery('sha=abc123'), 'abc123');
});

test('git show on a real bare repo, as the content provider runs it', () => {
  const d = tmp(); const gd = path.join(d, '.orc', 'shadow.git');
  const g = (...a) => execFileSync('git', ['--git-dir', gd, '--work-tree', d, ...a], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '--bare', gd]);
  fs.mkdirSync(path.join(gd, 'info'), { recursive: true }); fs.writeFileSync(path.join(gd, 'info', 'exclude'), '.orc/\n');
  g('config', 'user.name', 't'); g('config', 'user.email', 't@t');
  fs.writeFileSync(path.join(d, 'f.txt'), 'one'); g('add', '-A'); g('commit', '-q', '-m', 'orc: before s1');
  const a = g('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(d, 'f.txt'), 'two'); g('add', '-A'); g('commit', '-q', '-m', 'orc: after s1');
  const b = g('rev-parse', 'HEAD').trim();
  assert.equal(g('show', `${a}:f.txt`), 'one'); assert.equal(g('show', `${b}:f.txt`), 'two');
  assert.deepEqual(S.parseNameStatus(g('diff', '--name-status', a, b)).map((x) => x.path), ['f.txt']);
  assert.equal(S.findAfter(g('log', '--format=%H%x09%s'), 's1', ''), b);
});

test('limits status and tooltip', () => {
  const data = { gemini: { windows: [{ name: '5h', usedPercent: 6.7, resetsAt: '2030-01-01T00:00:00Z' }, { name: 'weekly', usedPercent: 55.9 }] }, claude: { windows: [{ name: 'weekly', usedPercent: 24 }] } };
  const f = L.formatStatus(data);
  assert.equal(f.text, 'orc · Gemini 56% · Claude 24%'); assert.equal(f.worst, 56);
  assert.match(L.tooltipMarkdown(data), /5h: 7% used/);
  assert.equal(L.formatStatus({}).text, 'orc');
});

test('vault listing', () => {
  const d = tmp(); const v = path.join(d, '.orc', 'vault');
  fs.mkdirSync(path.join(v, 'Tasks'), { recursive: true });
  fs.writeFileSync(path.join(v, 'Index.md'), '#'); fs.writeFileSync(path.join(v, 'Tasks', 't.md'), '#'); fs.writeFileSync(path.join(v, 'x.txt'), '');
  const l = V.listVault(d);
  assert.deepEqual(l.map((n) => n.name), ['Index', 'Tasks']); assert.equal(l[1].children[0].name, 't');
  assert.deepEqual(V.listVault(tmp()), []);
});

test('shell quoting', () => {
  assert.equal(sh.buildCommand('orc', ['it\'s a\nb'], 'C:\\Windows\\powershell.exe'), "orc 'it''s a b'");
  assert.equal(sh.buildCommand('orc', ['a"b'], 'cmd.exe'), 'orc "a""b"');
  assert.equal(sh.buildCommand('orc', ["it's"], '/bin/bash'), "orc 'it'\\''s'");
});
