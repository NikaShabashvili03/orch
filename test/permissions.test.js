import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadPermissions, checkActivity, checkChanges, restoreFiles, agentArgs, rulesSummary, promptNote,
  commandRule, fileRule, eventActivities, guardSnapshot, guardRestore, expandBraces,
} from '../src/permissions.js';
import { Shadow } from '../src/snapshot.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orc-perm-'));
// Isolated home so the user's real ~/.orc/permissions.json never leaks into tests.
process.env.ORC_HOME = tmp();
const write = (dir, rel, text) => {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const rulesWith = (data) => {
  const cwd = tmp();
  if (data) write(cwd, '.orc/permissions.json', JSON.stringify(data));
  return { cwd, rules: loadPermissions(cwd) };
};

test('defaults apply with no file', () => {
  const { rules } = rulesWith(null);
  assert.equal(rules.sources.length, 0);
  assert.ok(fileRule(rules, '.env'));
  assert.ok(fileRule(rules, 'config/.env'));
  assert.ok(fileRule(rules, 'certs/server.pem'));
  assert.ok(fileRule(rules, 'id_ed25519'));
  assert.equal(fileRule(rules, 'id_ed25519.pub'), null);
  assert.equal(fileRule(rules, '.env.example'), null);
  assert.equal(fileRule(rules, 'src/index.js'), null);
  // .git is readable, not writable
  assert.equal(fileRule(rules, '.git/config'), null);
  assert.ok(fileRule(rules, '.git/config', { write: true }));
  assert.ok(fileRule(rules, '.orc/permissions.json', { write: true }));
  for (const c of ['git push --force', 'git push -f origin main', 'git push origin main --force', 'rm -rf /', 'rm -rf ~',
    'format C:', 'Format-Volume -DriveLetter D', 'rd /s /q C:\\', 'psql -c "DROP DATABASE prod"', 'shutdown /s']) {
    assert.ok(commandRule(rules, c), c);
  }
  for (const c of ['git push', 'git push origin main', 'rm -rf node_modules', 'rm -rf ./dist', 'npm run format', 'git status']) {
    assert.equal(commandRule(rules, c), null, c);
  }
});

test('globs match Windows paths with backslashes', () => {
  const { rules } = rulesWith({ deny: { files: ['secrets/**', '**/*.sqlite', 'conf/{prod,stage}.json'] } });
  assert.ok(fileRule(rules, 'secrets\\db\\pass.txt'));
  assert.ok(fileRule(rules, '.\\secrets\\a'));
  assert.ok(fileRule(rules, 'data\\x\\app.SQLITE'));
  assert.ok(fileRule(rules, 'conf\\stage.json'));
  assert.equal(fileRule(rules, 'conf\\dev.json'), null);
  assert.equal(fileRule(rules, 'src\\secrets.js'), null);
  assert.ok(fileRule(rules, 'C:\\w\\proj\\.env', { cwd: 'C:\\w\\proj' }));
  assert.ok(fileRule(rules, 'C:\\w\\proj\\secrets\\k', { cwd: 'C:\\w\\proj' }));
  assert.deepEqual(expandBraces('a/{b,c}.{x,y}'), ['a/b.x', 'a/b.y', 'a/c.x', 'a/c.y']);
});

test('home and project merge; allow switches off or carves out', () => {
  write(process.env.ORC_HOME, 'permissions.json', JSON.stringify({ deny: { commands: ['*DROP TABLE*'] } }));
  try {
    const { rules } = rulesWith({
      deny: { files: ['.env.*'], commands: ['rm -rf *'] },
      allow: { files: ['.env.local', '.env.example'], commands: ['git push --force*', 'rm -rf node_modules*'] },
    });
    assert.equal(rules.sources.length, 2);
    assert.ok(commandRule(rules, 'mysql -e "DROP TABLE users"'), 'home rule');
    // exact allow removes the default entirely
    assert.ok(!rules.deny.files.includes('.env.local'));
    assert.ok(!rules.deny.commands.includes('git push --force*'));
    assert.equal(commandRule(rules, 'git push --force'), null);
    // other allow entries are exceptions inside a wider deny
    assert.equal(fileRule(rules, '.env.example'), null);
    assert.equal(fileRule(rules, '.env.local'), null);
    assert.ok(fileRule(rules, '.env.prod'));
    assert.equal(commandRule(rules, 'rm -rf node_modules'), null);
    assert.ok(commandRule(rules, 'rm -rf src'));
    // still on: other force-push spellings
    assert.ok(commandRule(rules, 'git push -f'));
  } finally {
    fs.rmSync(path.join(process.env.ORC_HOME, 'permissions.json'), { force: true });
  }
});

test('"defaults": false and invalid JSON', () => {
  const { rules } = rulesWith({ defaults: false, deny: { files: ['x.txt'] } });
  assert.deepEqual(rules.deny.files, ['x.txt']);
  assert.equal(commandRule(rules, 'rm -rf /'), null);
  const cwd = tmp();
  write(cwd, '.orc/permissions.json', '{ nope');
  const bad = loadPermissions(cwd);
  assert.equal(bad.errors.length, 1);
  assert.ok(fileRule(bad, '.env'), 'defaults still apply when the file is broken');
});

test('checkActivity on the adapters\' real activity formats', () => {
  const { rules } = rulesWith(null);
  const yes = (a) => assert.equal(checkActivity(rules, a, 'C:\\w').blocked, true, a);
  const no = (a) => assert.equal(checkActivity(rules, a, 'C:\\w').blocked, false, a);
  // shells (claude Bash, codex unwrapped command, agy CommandLine)
  yes('$ git push --force origin main');
  yes('$ npm test && git push -f');
  yes("$ powershell.exe -Command 'git push --force'");
  yes('$ bash -lc "rm -rf /"');
  yes('$ sudo rm -rf /');
  yes('$ cat .env');
  yes('$ type config\\.env');
  yes('$ echo KEY=1 > .env');
  yes('$ git push --force origin feature/some-really-long-branch-name-that-gets-c…');
  no('$ npm test');
  no('$ git push origin main');
  no('$ cp .env.example .env.example.bak');
  no('$ git log --oneline .git');
  // claude file tools
  yes('Edit .env');
  yes('Write certs/a.pem');
  yes('Read .env');
  yes('Edit .git/config');
  no('Read .git/config');
  no('Edit src/a.js');
  no('Grep .env');
  no('TodoWrite ');
  // agy file tools (absolute path outside cwd stays absolute)
  yes('write_file secrets.key');
  yes('replace_file_content config/.env');
  yes('view_file .env');
  yes('write_file D:\\other\\id_rsa');
  no('list_dir .');
  // codex file_change
  yes('edit src/a.js, .env');
  no('edit src/a.js, src/b.js');
  no('search how to read .env');
  assert.match(checkActivity(rules, '$ git push -f').rule, /^deny\.commands: git push -f\*/);
  assert.match(checkActivity(rules, 'Edit .env').rule, /^deny\.files: \.env$/);
});

test('eventActivities gives uncut activities for each CLI', () => {
  const long = `git push --force origin ${'x'.repeat(120)}`;
  assert.deepEqual(eventActivities('claude', { type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'Bash', input: { command: long } },
    { type: 'tool_use', name: 'Edit', input: { file_path: 'C:\\w\\.env' } },
  ] } }, 'C:\\w'), [`$ ${long}`, 'Edit .env']);
  assert.deepEqual(eventActivities('codex', { type: 'item.started', item: { type: 'command_execution', command: `"C:\\Windows\\powershell.exe" -Command '${long}'` } }), [`$ ${long}`]);
  assert.deepEqual(eventActivities('codex', { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'C:\\w\\a.js' }, { path: 'C:\\w\\.env' }] } }, 'C:\\w'), ['edit a.js, .env']);
  assert.deepEqual(eventActivities('gemini', { event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { parameters: { CommandLine: long } } } }), [`$ ${long}`]);
  assert.deepEqual(eventActivities('gemini', { event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'write_file', tool_info: { parameters: { Path: 'C:\\w\\k.pem' } } } }, 'C:\\w'), ['write_file k.pem']);
  const { rules } = rulesWith(null);
  for (const a of eventActivities('claude', { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: long } }] } })) {
    assert.equal(checkActivity(rules, a).blocked, true);
  }
});

test('checkChanges lists only protected files', () => {
  const { rules } = rulesWith({ deny: { files: ['secrets/**'] }, allow: { files: ['secrets/README.md'] } });
  assert.deepEqual(checkChanges(rules, ['src/a.js', '.env', 'secrets\\k.txt', 'secrets/README.md', 'b/c.pem', '.git/HEAD']),
    ['.env', 'secrets\\k.txt', 'b/c.pem', '.git/HEAD']);
});

test('restoreFiles puts back a modified file and deletes a created one', () => {
  const cwd = tmp();
  write(cwd, 'a.txt', 'keep');
  write(cwd, 'secrets/k.txt', 'original');
  write(cwd, 'dir with space/x.pem', 'pem-original');
  const sh = new Shadow(cwd);
  assert.ok(sh.init());
  const pre = sh.snap('pre');
  write(cwd, 'secrets/k.txt', 'changed');
  write(cwd, 'dir with space/x.pem', 'pem-changed');
  write(cwd, 'secrets/new.txt', 'created');
  write(cwd, 'a.txt', 'agent edit');
  const post = sh.snap('post');
  const { rules } = rulesWith({ deny: { files: ['secrets/**'] } });
  const bad = checkChanges(rules, sh.changed(pre, post));
  assert.deepEqual(bad.sort(), ['dir with space/x.pem', 'secrets/k.txt', 'secrets/new.txt']);
  const r = restoreFiles(cwd, pre, bad);
  assert.deepEqual(r.restored.sort(), ['dir with space/x.pem', 'secrets/k.txt']);
  assert.deepEqual(r.deleted, ['secrets/new.txt']);
  assert.deepEqual(r.failed, []);
  assert.equal(fs.readFileSync(path.join(cwd, 'secrets/k.txt'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(cwd, 'dir with space/x.pem'), 'utf8'), 'pem-original');
  assert.equal(fs.existsSync(path.join(cwd, 'secrets/new.txt')), false);
  assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'agent edit', 'other changes stay');
  // the next snapshot sees the restored state
  const again = sh.snap('after restore');
  assert.deepEqual(checkChanges(rules, sh.changed(pre, again)), []);
  assert.deepEqual(restoreFiles(cwd, pre, ['../outside.txt']).failed, ['../outside.txt']);
});

test('guard restores gitignored protected files the shadow cannot see', () => {
  const cwd = tmp();
  write(cwd, '.gitignore', '.env\n*.pem\n');
  write(cwd, '.env', 'A=1');
  write(cwd, 'sub/.env', 'B=1');
  write(cwd, '.orc/permissions.json', JSON.stringify({ deny: { commands: ['npm publish*'] } }));
  const rules = loadPermissions(cwd);
  const g = guardSnapshot(cwd, rules);
  assert.deepEqual([...g.keys()].sort(), ['.env', '.orc/permissions.json', 'sub/.env']);
  write(cwd, '.env', 'A=hacked');
  fs.rmSync(path.join(cwd, 'sub/.env'));
  write(cwd, 'new.pem', 'k');
  write(cwd, '.orc/permissions.json', '{"defaults":false}');
  const r = guardRestore(cwd, rules, g);
  assert.deepEqual(r.restored.sort(), ['.env', '.orc/permissions.json', 'sub/.env']);
  assert.deepEqual(r.deleted, ['new.pem']);
  assert.equal(fs.readFileSync(path.join(cwd, '.env'), 'utf8'), 'A=1');
  assert.equal(fs.readFileSync(path.join(cwd, 'sub/.env'), 'utf8'), 'B=1');
  assert.ok(commandRule(loadPermissions(cwd), 'npm publish'));
});

test('agentArgs per CLI', () => {
  const { cwd, rules } = rulesWith({ deny: { files: ['secrets/**', 'conf/{a,b}.json'], commands: ['npm publish*'] }, allow: { files: ['.env.local'] } });
  write(cwd, 'deep/dir/.env', 'x');
  write(cwd, 'keys/k.pem', 'x');

  const c = agentArgs('claude', rules, 'exec', { perm: 'auto', cwd });
  assert.equal(c[0], '--disallowedTools');
  for (const r of ['Read(.env)', 'Edit(.env)', 'Write(.env)', 'Edit(secrets/**)', 'Read(conf/a.json)', 'Read(conf/b.json)',
    'Edit(.git/**)', 'Bash(npm publish*)', 'Bash(git push --force*)', 'Bash(format *:*)']) assert.ok(c.includes(r), r);
  assert.ok(!c.includes('Read(.git/**)'), '.git stays readable');
  assert.ok(!c.some((r) => r.includes('\\')), 'no backslash rules for claude');
  assert.ok(!c.includes('Read(.env.local)'), 'allowed entries are not denied natively');

  const x = agentArgs('codex', rules, 'exec', { perm: 'auto', cwd });
  assert.deepEqual(x.slice(0, 3), ['-c', 'default_permissions="orc"', '-c']);
  assert.match(x[3], /^permissions\.orc\.filesystem=\{glob_scan_max_depth=\d+, ":root"="read", ":workspace_roots"=\{"\."="write", /);
  assert.match(x[3], /"\*\*\/\.env"="deny"/);
  assert.match(x[3], /"secrets\/\*\*"="deny"/);
  assert.match(x[3], /"\.git"="read"/);
  assert.match(agentArgs('codex', rules, 'review', { cwd })[3], /"\."="read"/);
  assert.match(agentArgs('codex', rules, 'exec', { perm: 'plan', cwd })[3], /"\."="read"/);

  const g = agentArgs('gemini', rules, 'exec', { cwd });
  assert.equal(g[0], '--settings');
  const deny = JSON.parse(g[1]).permissions.deny;
  const root = path.resolve(cwd).replace(/\\/g, '/');
  for (const r of [`read_file(${root}/.env)`, `write_file(${root}/.env)`, `read_file(${root}/deep/dir/.env)`,
    `write_file(${root}/keys/k.pem)`, `read_file(${root}/secrets)`, `write_file(${root}/.git)`, 'command(rm -rf /)']) {
    assert.ok(deny.includes(r), r);
  }
  assert.ok(!deny.some((r) => r.startsWith('command(') && r.includes('*')), 'agy matches exact commands only');
  assert.deepEqual(agentArgs('unknown', rules), []);
});

test('summary and prompt note', () => {
  const { rules } = rulesWith({ deny: { commands: ['npm publish*'] } });
  const s = rulesSummary(rules).join('\n');
  assert.match(s, /deny files \(no read, no change\): \.env/);
  assert.match(s, /npm publish\* \*/);
  assert.match(s, /\.orc[\\/]permissions\.json/);
  const n = promptNote(rules);
  assert.match(n, /^Protected/);
  assert.match(n, /never read or change \.env/);
  assert.ok(!n.includes('\n'));
  assert.ok(n.length < 600);
});
