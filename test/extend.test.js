import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-home-'));
process.env.ORC_HOME = home;
const x = await import('../src/extend.js');

const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-proj-'));
const put = (base, rel, text) => {
  const f = path.join(base, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};

test('frontmatter, namespaces, precedence', () => {
  put(home, 'commands/hello.md', '---\ndescription: user hello\n---\nuser body');
  put(proj, '.orc/commands/hello.md', '---\ndescription: "proj hello"\nargument-hint: <name>\nagent: codex\nmode: orch\n---\nproject body');
  put(proj, '.orc/commands/frontend/build.md', 'Build it\nmore');
  const cmds = x.loadCommands(proj);
  const hello = cmds.find((c) => c.name === 'hello');
  assert.equal(hello.scope, 'project');
  assert.equal(hello.description, 'proj hello');
  assert.equal(hello.argumentHint, '<name>');
  assert.equal(hello.agent, 'codex');
  assert.equal(hello.mode, 'orch');
  const fb = cmds.find((c) => c.name === 'frontend:build');
  assert.equal(fb.description, 'Build it');
  const e = x.commandEntries(proj).find((c) => c.name === 'hello');
  assert.match(e.desc, /\(project\)/);
});

test('expandCommand substitutions', () => {
  put(proj, '.orc/commands/sub.md', 'all=$ARGUMENTS first=$1 second=$2 sh=!`node -e "console.log(1)"` @src/a.js');
  const cmd = x.loadCommands(proj).find((c) => c.name === 'sub');
  const r = x.expandCommand(cmd, 'foo "bar baz"', { cwd: proj });
  assert.equal(r.prompt, 'all=foo "bar baz" first=foo second=bar baz sh=1 @src/a.js');
});

test('roles', () => {
  put(proj, '.orc/agents/rev.md', '---\nname: reviewer\ndescription: review code\nagent: claude\neffort: high\n---\nBe strict.');
  const roles = x.loadRoles(proj);
  assert.equal(roles.length, 1);
  assert.match(x.rolesForPlanner(roles), /"role": "<name>"/);
  assert.match(x.rolesForPlanner(roles), /reviewer: review code/);
  const s = x.applyRole({ id: 1, role: 'reviewer', effort: 'low' }, roles);
  assert.equal(s.agent, 'claude');
  assert.equal(s.effort, 'low');
  assert.equal(s.roleRules, 'Be strict.');
  assert.equal(x.rolesForPlanner([]), '');
});

test('glob', () => {
  assert.ok(x.globMatch('*.js', 'src/a.js'));
  assert.ok(!x.globMatch('*.js', 'src/a.ts'));
  assert.ok(x.globMatch('src/**/*.{ts,tsx}', 'src/a/b/c.tsx'));
  assert.ok(x.globMatch('src/**/*.ts', 'src/c.ts'));
  assert.ok(!x.globMatch('src/*.ts', 'src/a/c.ts'));
});

test('hooks: match, blocking, env', async () => {
  const out = path.join(proj, 'env.txt').replace(/\\/g, '/');
  fs.writeFileSync(path.join(proj, '.orc', 'hooks.json'), JSON.stringify({
    afterStep: [
      { run: `node -e "require('fs').writeFileSync('${out}', [process.env.ORC_EVENT, process.env.ORC_STEP_ID, process.env.ORC_FILES, process.env.ORC_STATUS, process.env.ORC_TASK].join('|'))"`, match: '*.js' },
      { run: 'node -e "console.log(\'boom\');process.exit(3)"', blocking: true },
      { run: 'node -e "process.exit(1)"', match: '*.py', blocking: true },
    ],
  }));
  const r = await x.runHooks('afterStep', { stepId: 2, title: 't', files: ['a.js', 'b.md'], status: 'done', task: 'T' }, { cwd: proj });
  assert.equal(r.ok, false);
  assert.equal(r.failures.length, 1);
  assert.equal(r.failures[0].code, 3);
  assert.match(r.failures[0].output, /boom/);
  assert.equal(fs.readFileSync(out, 'utf8'), 'afterStep|2|a.js\nb.md|done|T');
  const none = await x.runHooks('onDone', {}, { cwd: proj });
  assert.deepEqual(none, { ok: true, failures: [] });
  assert.match(x.hooksSummary(proj), /afterStep/);
});
