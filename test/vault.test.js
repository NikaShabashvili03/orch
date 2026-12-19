import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../src/vault.js';

test('vault: workflow and chat turns become linked Obsidian notes that agents read back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-vault-'));
  const v = new Vault(dir);
  assert.equal(v.context(), ''); // nothing before the first write
  const started = new Date(2026, 11, 19, 14, 5);
  const note = v.recordTask({
    task: 'add a login form', name: 'add-login-form', summary: 'Form plus validation.', status: 'done', mode: 'normal', tokens: 1200, started,
    files: ['src/login.js', 'test/login.test.js'],
    reviews: ['missing aria-label'],
    steps: [
      { id: 's1', title: 'Form', model: 'Gemini Neon', effort: 'xhigh', status: 'done', summary: 'Added the form.', files: ['src/login.js'], learned: ['Tests run with npm test -- --watch=false'] },
      { id: 's2', title: 'Tests', model: 'GPT-6 Luna', effort: 'medium', status: 'done', summary: 'Added tests.', files: ['test/login.test.js'] },
    ],
  });
  assert.equal(note, 'Tasks/2026-12-19 1405 add-login-form.md');
  const task = v.read(note);
  assert.match(task, /^---\ntype: task\ndate: 2026-12-19T14:05\nstatus: done/);
  assert.match(task, /agents: \["Gemini Neon", "GPT-6 Luna"\]/);
  assert.match(task, /- agent:: \[\[Agents\/Gemini Neon\|Gemini Neon\]\] · xhigh/);
  assert.match(task, /\[\[Files\/src\/login.js\|src\/login.js\]\]/);
  assert.match(task, /## Review\n- missing aria-label/);
  assert.match(v.read('Files/src/login.js.md'), /\[\[Tasks\/2026-12-19 1405 add-login-form\|add-login-form\]\]: Added the form\./);
  assert.match(v.read('Agents/GPT-6 Luna.md'), /s2 done: Added tests\./);
  assert.match(v.read('Daily/2026-12-19.md'), /14:05 workflow .* · done · Gemini Neon, GPT-6 Luna/);
  assert.match(v.read('Knowledge.md'), /- Tests run with npm test -- --watch=false \(\[\[Tasks/);
  assert.match(v.read('Index.md'), /## Recent work\n- \[\[Tasks\/2026-12-19 1405 add-login-form\]\]/);
  assert.ok(fs.existsSync(path.join(dir, '.orc', 'vault', '.obsidian', 'app.json')));

  v.recordTurn({ task: 'rename the button', reply: 'Renamed it to Sign in.', model: 'Claude Haiku', files: ['src/login.js'], learned: ['Buttons use the Btn component'], when: new Date(2026, 11, 19, 15, 0) });
  assert.match(v.read('Files/src/login.js.md').split('\n').find((l) => l.startsWith('- ')), /Claude Haiku: rename the button → Renamed it to Sign in\./); // newest first
  assert.equal(v.learn(['Buttons use the Btn component']), 0); // no duplicates

  const ctx = v.context(['src/login.js']);
  assert.match(ctx, /Known facts:\n- Buttons use the Btn component\n- Tests run with npm test/);
  assert.match(ctx, /History of src\/login.js:\n- 2026-12-19T15:00/);
  assert.doesNotMatch(ctx, /\[\[/); // plain text for the agents
  assert.match(ctx, /Recent work:\n- 2026-12-19 1405 done: add a login form/);
  assert.ok(ctx.length < 3000);
});

function seeded() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-vault-'));
  const v = new Vault(dir);
  v.recordTask({
    task: 'add a login form', name: 'login', summary: 'Form.', status: 'done', started: new Date(2026, 11, 16, 10, 0), files: ['src/login.js'],
    steps: [{ id: 's1', title: 'Form', model: 'Gemini Neon', status: 'done', summary: 'ok', files: ['src/login.js'], learned: ['Use the Btn component'] }],
  });
  v.recordTask({
    task: 'fix bug', name: 'bugfix', summary: 'x', status: 'failed', started: new Date(2026, 11, 17, 9, 0), files: ['src/login.js', 'src/a.js'],
    steps: [{ id: 's1', title: 'Fix', model: 'GPT-6 Luna', status: 'failed', files: ['src/a.js'] }],
  });
  return v;
}

test('vault: search is case-insensitive, ANDs words, ranks Knowledge first and skips .obsidian', () => {
  const v = seeded();
  const hits = v.search('BTN component');
  assert.equal(hits[0].file, 'Knowledge.md');
  assert.match(hits[0].text, /Use the Btn component/);
  assert.ok(hits.length > 1 && hits.some((h) => h.file.startsWith('Tasks/')));
  assert.deepEqual(v.search('component btn nonsense'), []);
  assert.equal(v.search('alwaysUpdateLinks').length, 0);
  assert.equal(v.search('login', { limit: 2 }).length, 2);
  const tasks = v.search('status').map((h) => h.file).filter((f) => f.startsWith('Tasks/'));
  assert.deepEqual(tasks, [...tasks].sort().reverse()); // newest first
});

test('vault: tidy dedupes, archives old facts, and links the archive', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-vault-'));
  const v = new Vault(dir).init();
  const t = v.read('Knowledge.md').replace(/\s*$/, '\n');
  v.write('Knowledge.md', `${t}- Newest fact\n- Same fact, again!\n- same FACT again\n- Middle fact\n- Oldest fact\n`);
  assert.deepEqual(v.tidy({ maxFacts: 3 }), { removed: 1, archived: 1 });
  const k = v.read('Knowledge.md');
  assert.match(k, /\[\[Knowledge archive\]\]/);
  assert.doesNotMatch(k, /Oldest fact/);
  assert.equal(k.split('\n').filter((l) => l.startsWith('- ')).length, 3);
  assert.match(v.read('Knowledge archive.md'), /- Oldest fact/);
  assert.deepEqual(v.tidy({ maxFacts: 3 }), { removed: 0, archived: 0 });
});

test('vault: weekly summarizes the ISO week and Index links it', () => {
  const v = seeded();
  const p = v.weekly(new Date(2026, 11, 18)); // Fri of ISO week 51
  assert.equal(p, 'Weekly/2026-W51.md');
  const w = v.read(p);
  assert.match(w, /- done: 1/); assert.match(w, /- failed: 1/);
  assert.match(w, /\[\[Agents\/Gemini Neon\|Gemini Neon\]\]: 1/);
  assert.match(w, /\[\[Files\/src\/login.js\|src\/login.js\]\]: 2/);
  assert.match(w, /## Facts learned\n- Use the Btn component/);
  assert.match(v.read('Index.md'), /## Weekly\n- \[\[Weekly\/2026-W51\]\]/);
  assert.equal(v.weekly(new Date(2027, 0, 1)), 'Weekly/2026-W53.md'); // ISO year edge
});
