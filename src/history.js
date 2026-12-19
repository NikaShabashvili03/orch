// Prompt history, per project: <project>/.orc/history.jsonl, one JSON string per line. Up and
// Ctrl+R use it, so what you typed last week is still there. The newest lines win.
import fs from 'node:fs';
import path from 'node:path';
import { ORC_DIR } from './config.js';

export const HISTORY_FILE = 'history.jsonl';
const KEEP = 500;
const file = (cwd) => path.join(cwd, ORC_DIR, HISTORY_FILE);

export function loadHistory(cwd) {
  let raw = '';
  try { raw = fs.readFileSync(file(cwd), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const t = JSON.parse(line);
      if (typeof t === 'string' && t.trim() && out[out.length - 1] !== t) out.push(t);
    } catch { /* a torn line from a crash */ }
  }
  return out.slice(-KEEP);
}

export function appendHistory(cwd, text) {
  if (!String(text).trim()) return;
  try {
    fs.mkdirSync(path.dirname(file(cwd)), { recursive: true });
    fs.appendFileSync(file(cwd), `${JSON.stringify(text)}\n`);
  } catch { /* read-only folder: history stays in memory */ }
}

// Called at start so the file does not grow forever.
export function trimHistory(cwd) {
  try {
    if (!fs.existsSync(file(cwd))) return;
    const lines = fs.readFileSync(file(cwd), 'utf8').split('\n').length;
    if (lines > KEEP * 2) fs.writeFileSync(file(cwd), `${loadHistory(cwd).map((t) => JSON.stringify(t)).join('\n')}\n`);
  } catch { /* leave it */ }
}
