// A compact, locally built map of the workspace. Handing this to the planner saves it
// from spending tool calls (and tokens) exploring the tree.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SKIP = new Set(['node_modules', '.git', '.orc', 'dist', 'build', 'out', '.next', '.nuxt', 'target',
  '__pycache__', '.venv', 'venv', 'coverage', '.turbo', '.cache', '.idea', '.vscode', 'vendor']);

function gitFiles(cwd) {
  const r = spawnSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd, encoding: 'utf8', maxBuffer: 64e6, windowsHide: true });
  if (r.status !== 0) return null;
  return r.stdout.split('\n').map((s) => s.trim()).filter((f) => f && !f.startsWith('.orc/'));
}

function walk(cwd, limit = 4000) {
  const files = [];
  const stack = [''];
  while (stack.length && files.length < limit) {
    const rel = stack.pop();
    let entries;
    try { entries = fs.readdirSync(path.join(cwd, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) stack.push(p);
      else files.push(p);
    }
  }
  return files;
}

function manifest(cwd) {
  const lines = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).slice(0, 40).join(', ');
    lines.push(`package.json: ${pkg.name || ''}${pkg.type ? ` (${pkg.type})` : ''}`);
    if (pkg.scripts) lines.push(`  scripts: ${Object.keys(pkg.scripts).join(', ')}`);
    if (deps) lines.push(`  deps: ${deps}`);
  } catch { /* no package.json */ }
  return lines.join('\n');
}

export function repoMap(cwd, maxChars = 6000) {
  const files = (gitFiles(cwd) || walk(cwd)).sort();
  if (!files.length) return '(empty workspace)';
  const byDir = new Map();
  for (const f of files) {
    const i = f.lastIndexOf('/');
    const dir = i < 0 ? '.' : f.slice(0, i);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(f.slice(i + 1));
  }
  let lines = [...byDir].map(([d, names]) => {
    const l = `${d}/: ${names.join(' ')}`;
    return l.length > 240 ? `${l.slice(0, 230)}… (+${names.length} files)` : l;
  });
  let text = lines.join('\n');
  if (text.length > maxChars) {
    // Too big: list directories with file counts instead.
    lines = [...byDir].map(([d, names]) => `${d}/ (${names.length})`);
    text = lines.join('\n');
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…`;
  }
  const m = manifest(cwd);
  return `${files.length} files\n${text}${m ? `\n${m}` : ''}`;
}

// Workspace files (git-tracked plus untracked, or a walk), for @file mentions.
export function listFiles(cwd) {
  return gitFiles(cwd) || walk(cwd);
}
