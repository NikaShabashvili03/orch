// Saved conversations, like Claude Code's: one file per session in <project>/.orc/sessions.
// A session keeps what you saw (the transcript, replayed on --resume / --continue) and
// what the agents remember (the short conversation memory passed to the next turn).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ORC_DIR } from './config.js';

const MAX_LOG = 4000;
const dirOf = (cwd) => path.join(cwd, ORC_DIR, 'sessions');

export class Session {
  constructor(cwd, data) {
    this.cwd = cwd;
    this.data = data;
  }
  static create(cwd, id) {
    const now = new Date().toISOString();
    return new Session(cwd, { id: id || crypto.randomUUID(), created: now, updated: now, title: '', turns: 0, convo: [], log: [] });
  }
  // By full id or a unique prefix of it.
  static load(cwd, id) {
    const dir = dirOf(cwd);
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return null; }
    const hits = names.filter((n) => n.startsWith(id));
    if (hits.length !== 1) return null;
    try { return new Session(cwd, JSON.parse(fs.readFileSync(path.join(dir, hits[0]), 'utf8'))); } catch { return null; }
  }
  static list(cwd) {
    const dir = dirOf(cwd);
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
    const out = [];
    for (const n of names) {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
        if (d.turns) out.push({ id: d.id, title: d.title, created: d.created, updated: d.updated, turns: d.turns });
      } catch { /* skip broken files */ }
    }
    return out.sort((a, b) => b.updated.localeCompare(a.updated));
  }
  static latest(cwd) {
    const [first] = Session.list(cwd);
    return first ? Session.load(cwd, first.id) : null;
  }
  get id() { return this.data.id; }
  // A copy under a new id (--fork-session).
  fork() {
    const s = Session.create(this.cwd);
    Object.assign(s.data, { title: this.data.title, turns: this.data.turns, convo: [...this.data.convo], log: [...this.data.log] });
    return s;
  }
  record(text) {
    this.data.log.push(String(text));
    if (this.data.log.length > MAX_LOG) this.data.log.splice(0, this.data.log.length - MAX_LOG);
  }
  turn(userText, convo) {
    // Titled by the first real message (not a shell command or a memory note).
    if (!this.data.title && !/^[!#]/.test(userText)) this.data.title = String(userText).replace(/^\/\S+\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 100);
    this.data.turns++;
    this.data.convo = convo;
    this.save();
  }
  save() {
    if (!this.data.turns) return; // never leave empty sessions behind
    this.data.updated = new Date().toISOString();
    fs.mkdirSync(dirOf(this.cwd), { recursive: true });
    fs.writeFileSync(path.join(dirOf(this.cwd), `${this.data.id}.json`), JSON.stringify(this.data));
  }
}

export function ago(iso) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  const units = [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [u, n] of units) if (s >= n) { const v = Math.floor(s / n); return `${v} ${u}${v > 1 ? 's' : ''} ago`; }
  return 'just now';
}
