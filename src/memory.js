// Memory files, like Claude Code's CLAUDE.md: notes every agent call receives.
//   <project>/ORC.md  project notes (share them with the team)
//   ~/.orc/ORC.md     your notes for every project
// "# text" in the shell appends a line to the project file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX = 8000;
export function memoryFiles(cwd) {
  const home = process.env.ORC_HOME || path.join(os.homedir(), '.orc');
  return [
    { scope: 'project', file: path.join(cwd, 'ORC.md') },
    { scope: 'user', file: path.join(home, 'ORC.md') },
  ];
}
const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };

export function memoryText(cwd) {
  const parts = memoryFiles(cwd).map((m) => read(m.file)).filter(Boolean);
  const text = parts.join('\n\n');
  return text.length > MAX ? `${text.slice(0, MAX)}\n…` : text;
}

export function remember(cwd, line, scope = 'project') {
  const { file } = memoryFiles(cwd).find((m) => m.scope === scope);
  const before = read(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${before ? `${before}\n` : '# Notes for orc agents\n\n'}- ${line.trim()}\n`);
  return file;
}
