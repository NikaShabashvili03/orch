// Control orc from a phone through a Telegram bot: progress, approvals, tasks, notifications.
// Zero dependencies: plain fetch against the Bot API. Messages go out as plain text (no markup
// to escape wrongly); escapeMarkdownV2 is exported for callers who want formatting.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const API = 'https://api.telegram.org';
const MAX_MSG = 4000;
const ASK_TIMEOUT = 30 * 60e3;
const MAX_PAIR_TRIES = 5;
const ICON = { running: '▶', done: '✓', failed: '✗', pending: '·', cancelled: '■' };

export const escapeMarkdownV2 = (s) => String(s ?? '').replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, '\\$&');

// Split text into chunks of at most `max` characters, preferring line breaks.
export function splitMessage(text, max = MAX_MSG) {
  const out = [];
  let rest = String(text ?? '');
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  out.push(rest);
  return out;
}

// Compact text version of the workflow board for /status.
export function formatBoard(board) {
  const items = (board?.items || []).filter((i) => !i.side);
  if (!items.length) return 'No workflow running.';
  const done = items.filter((i) => i.status === 'done').length;
  const running = items.filter((i) => i.status === 'running');
  const failed = items.some((i) => i.status === 'failed');
  const status = running.length ? 'running' : failed ? 'failed' : items.some((i) => i.status === 'cancelled') ? 'stopped' : 'done';
  const phases = [];
  for (const i of items) if (i.phase && !phases.includes(i.phase)) phases.push(i.phase);
  const cur = running[0]?.phase || phases[phases.length - 1];
  const lines = [`${board.name || board.title || 'task'} · ${status}${cur ? ` · ${cur}${phases.length ? ` ${phases.indexOf(cur) + 1}/${phases.length}` : ''}` : ''} · ${done}/${items.length} done`];
  for (const i of items.filter((x) => x.agent)) {
    lines.push(`${ICON[i.status] || '·'} ${i.agent}${i.model ? ` (${i.model})` : ''} — ${i.status}`);
  }
  return lines.join('\n');
}

export class Remote {
  constructor({ home, fetchImpl = fetch, pollTimeout = 30, backoffMs = 2000 } = {}) {
    this.home = home || process.env.ORC_HOME || path.join(os.homedir(), '.orc');
    this.fetch = fetchImpl;
    this.pollTimeout = pollTimeout;
    this.backoffMs = backoffMs;
    this.file = path.join(this.home, 'telegram.json');
    this.cfg = this._load();
    this.code = null;
    this.tries = 0;
    this.warned = new Set();
    this.pending = new Map(); // callback token -> {resolve, timer}
    this.offset = 0;
    this.running = false;
    this.ctl = null;
    this.onPair = null;
  }

  _load() {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return {}; }
  }
  _save() {
    fs.mkdirSync(this.home, { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.cfg), { mode: 0o600 });
    try { fs.chmodSync(this.file, 0o600); } catch { /* best effort on Windows */ }
  }

  configured() { return !!this.cfg.token; }
  paired() { return !!(this.cfg.token && this.cfg.chat); }

  async _api(method, body, signal) {
    const res = await this.fetch(`${API}/bot${this.cfg.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal,
    });
    const j = await res.json();
    if (!j.ok) throw new Error(`telegram ${method}: ${j.description || res.status}`); // never includes the token
    return j.result;
  }

  // Verify the token, store it, and return the bot username.
  async setup(token) {
    const t = String(token || '').trim();
    if (!/^\d+:[\w-]{20,}$/.test(t)) throw new Error('that does not look like a bot token');
    const prev = this.cfg;
    this.cfg = { token: t };
    try {
      const me = await this._api('getMe');
      this.cfg.username = me.username;
    } catch (e) {
      this.cfg = prev;
      throw new Error('token rejected by Telegram');
    }
    this._save();
    return this.cfg.username;
  }

  // New 6-digit code the user sends to the bot as /pair <code>. Valid for a few wrong tries.
  beginPairing() {
    this.code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
    this.tries = 0;
    return this.code;
  }

  // Forget the pairing and the token.
  off() {
    this.stop();
    this.cfg = {};
    this.code = null;
    try { fs.rmSync(this.file, { force: true }); } catch { /* gone */ }
  }

  async send(text, { buttons, chat = this.cfg.chat } = {}) {
    if (!this.configured() || !chat) return false;
    const parts = splitMessage(text);
    for (let n = 0; n < parts.length; n++) {
      const body = { chat_id: chat, text: parts[n] || ' ', disable_web_page_preview: true };
      if (buttons?.length && n === parts.length - 1) {
        body.reply_markup = { inline_keyboard: buttons.map((b) => [{ text: String(b.label), callback_data: String(b.key).slice(0, 64) }]) };
      }
      try { await this._api('sendMessage', body); } catch { return false; }
    }
    return true;
  }

  notify(title, body) { return this.send(body ? `${title}\n${body}` : title); }

  // Send buttons and wait for a tap from the paired chat. Resolves null on timeout or send failure.
  async ask(text, options, { timeoutMs = ASK_TIMEOUT } = {}) {
    const id = crypto.randomBytes(3).toString('hex');
    const buttons = options.map((o) => ({ label: o.label, key: `${id}:${o.key}` }));
    return new Promise((resolve) => {
      const done = (v) => { clearTimeout(entry.timer); this.pending.delete(id); resolve(v); };
      const entry = { done, timer: setTimeout(() => done(null), timeoutMs) };
      this.pending.set(id, entry);
      this.send(text, { buttons }).then((ok) => { if (!ok) done(null); });
    });
  }

  async start({ onCommand, onPair } = {}) {
    if (this.running || !this.configured()) return;
    this.running = true;
    this.onPair = onPair || null;
    this.ctl = new AbortController();
    let wait = this.backoffMs;
    while (this.running) {
      try {
        const ups = await this._api('getUpdates', { offset: this.offset, timeout: this.pollTimeout, allowed_updates: ['message', 'callback_query'] }, this.ctl.signal);
        wait = this.backoffMs;
        for (const u of ups) {
          this.offset = Math.max(this.offset, u.update_id + 1);
          try { await this._handle(u, onCommand); } catch { /* one bad update must not stop polling */ }
        }
      } catch {
        if (!this.running) break;
        await new Promise((r) => setTimeout(r, wait));
        wait = Math.min(wait * 2, this.backoffMs * 30);
      }
    }
  }

  stop() {
    this.running = false;
    this.ctl?.abort();
    for (const e of [...this.pending.values()]) e.done(null);
  }

  async _handle(u, onCommand) {
    const cb = u.callback_query;
    if (cb) {
      if (!this.cfg.chat || cb.message?.chat?.id !== this.cfg.chat) return; // ignore strangers
      this._api('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      const [id, ...rest] = String(cb.data || '').split(':');
      this.pending.get(id)?.done(rest.join(':'));
      return;
    }
    const m = u.message;
    const text = (m?.text || '').trim();
    if (!m || !text) return;
    const chat = m.chat.id;
    if (this.cfg.chat !== chat) {
      const pair = /^\/pair(?:@\w+)?\s+(\d{6})$/.exec(text);
      if (pair && this.code && !this.cfg.chat) {
        if (pair[1] === this.code) {
          this.cfg.chat = chat;
          this.code = null;
          this._save();
          await this.send('Paired. You can control orc from here: /status /run /stop /usage /last', { chat });
          this.onPair?.(chat);
          return;
        }
        if (++this.tries >= MAX_PAIR_TRIES) this.code = null; // too many guesses: code dies
      }
      if (!this.warned.has(chat)) { this.warned.add(chat); await this.send('Not paired.', { chat }); }
      return;
    }
    const cmd = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text);
    if (cmd) await onCommand?.(cmd[1].toLowerCase(), (cmd[2] || '').trim());
    else await onCommand?.('run', text); // plain text = a new task
  }
}
