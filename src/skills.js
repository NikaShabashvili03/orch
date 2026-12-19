// Skills like Claude's: <project>/.orc/skills/<name>/SKILL.md over <home>/skills/<name>/SKILL.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ORC_DIR } from './config.js';
import { parseFrontmatter } from './extend.js';

const homeDir = () => process.env.ORC_HOME || path.join(os.homedir(), ORC_DIR);
export const SKILL_CAP = 4000;

function scan(dir) {
  let items;
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const it of items.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!it.isDirectory()) continue;
    const file = path.join(dir, it.name, 'SKILL.md');
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const { meta, body } = parseFrontmatter(text);
    const kw = String(meta.keywords || meta.triggers || '').split(/[,;]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    out.push({ name: meta.name || it.name, description: meta.description || '', keywords: kw, body: body.trim(), file });
  }
  return out;
}

export function loadSkills(cwd = process.cwd()) {
  const by = new Map();
  for (const s of scan(path.join(homeDir(), 'skills'))) by.set(s.name, s);
  for (const s of scan(path.join(cwd, ORC_DIR, 'skills'))) by.set(s.name, s); // project wins
  return [...by.values()];
}

// Short block for every prompt: the agent reads a SKILL.md only when the task fits.
export function skillsIndex(skills) {
  if (!skills?.length) return '';
  const lines = skills.map((s) => `- ${s.name}: ${s.description || '(no description)'} (${s.file})`);
  return `Available skills. Read a skill's SKILL.md only when the task matches it:\n${lines.join('\n')}`;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const has = (text, term) => new RegExp(`(^|[^\\p{L}\\p{N}])${esc(term)}($|[^\\p{L}\\p{N}])`, 'iu').test(text);

// Skills whose name or keywords appear in the task.
export function matchSkills(skills, text) {
  const t = String(text || '');
  return (skills || []).filter((s) => has(t, s.name) || s.keywords.some((w) => has(t, w)));
}

// Matched skill bodies inlined into a prompt, capped.
export function inlineSkills(matched, cap = SKILL_CAP) {
  let out = '';
  for (const s of matched) {
    const block = `## Skill: ${s.name}\n${s.body}\n\n`;
    if (out.length + block.length > cap) { out += block.slice(0, Math.max(0, cap - out.length)); break; }
    out += block;
  }
  return out.trim();
}
