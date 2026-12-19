import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSkills, skillsIndex, matchSkills, inlineSkills } from '../src/skills.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-skills-'));
process.env.ORC_HOME = path.join(tmp, 'home');
const put = (root, name, text) => {
  fs.mkdirSync(path.join(root, 'skills', name), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills', name, 'SKILL.md'), text);
};
put(process.env.ORC_HOME, 'deploy', '---\nname: deploy\ndescription: Ship to prod\nkeywords: release, ship\n---\nRun the script.');
put(process.env.ORC_HOME, 'lint', '---\nname: lint\ndescription: home lint\n---\nhome body');
put(path.join(tmp, 'proj', '.orc'), 'lint', '---\nname: lint\ndescription: project lint\n---\nproject body');

test('loadSkills: project overrides home', () => {
  const s = loadSkills(path.join(tmp, 'proj'));
  assert.deepEqual(s.map((x) => x.name).sort(), ['deploy', 'lint']);
  assert.equal(s.find((x) => x.name === 'lint').description, 'project lint');
});

test('skillsIndex lists name, description and path', () => {
  const s = loadSkills(tmp);
  const idx = skillsIndex(s);
  assert.match(idx, /deploy: Ship to prod \(.*SKILL\.md\)/);
  assert.equal(skillsIndex([]), '');
});

test('matchSkills by name or keyword, whole words only', () => {
  const s = loadSkills(tmp);
  assert.deepEqual(matchSkills(s, 'please release the app').map((x) => x.name), ['deploy']);
  assert.deepEqual(matchSkills(s, 'deployment').map((x) => x.name), []);
  assert.deepEqual(matchSkills(s, 'run lint now').map((x) => x.name), ['lint']);
});

test('inlineSkills caps size', () => {
  const big = [{ name: 'x', body: 'a'.repeat(9000) }];
  assert.ok(inlineSkills(big).length <= 4000);
  assert.match(inlineSkills([{ name: 'x', body: 'hi' }]), /## Skill: x\nhi/);
});
