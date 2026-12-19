import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Remote, formatBoard, splitMessage, escapeMarkdownV2 } from '../src/remote.js';

const TOKEN = '123456:ABCdefGhIJKlmNoPQRsTUVwxyz012345';

// Fake Telegram: queue updates, record sent messages.
function fake({ failPolls = 0 } = {}) {
  const f = { sent: [], calls: [], answered: [], queue: [], failPolls, polls: 0 };
  f.fetchImpl = async (url, opts) => {
    const method = url.split('/').pop();
    const body = JSON.parse(opts.body);
    f.calls.push(method);
    const ok = (result) => ({ json: async () => ({ ok: true, result }) });
    if (method === 'getMe') return url.includes('bad') ? { json: async () => ({ ok: false, description: 'Unauthorized' }) } : ok({ username: 'orc_bot' });
    if (method === 'sendMessage') { f.sent.push(body); return ok({}); }
    if (method === 'answerCallbackQuery') { f.answered.push(body); return ok(true); }
    if (method === 'getUpdates') {
      f.polls++;
      if (f.failPolls-- > 0) throw new Error('network down');
      if (f.queue.length) return ok(f.queue.splice(0));
      await new Promise((res, rej) => { const t = setTimeout(res, 5); opts.signal?.addEventListener('abort', () => { clearTimeout(t); rej(new Error('abort')); }); });
      return ok([]);
    }
    return ok({});
  };
  return f;
}
const msg = (id, chat, text) => ({ update_id: id, message: { chat: { id: chat }, text } });
const mk = (f) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-remote-'));
  return { home, r: new Remote({ home, fetchImpl: f.fetchImpl, pollTimeout: 0, backoffMs: 5 }) };
};
const until = async (fn) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 5)); };

test('setup stores the token and rejects bad ones', async () => {
  const f = fake(); const { r, home } = mk(f);
  assert.equal(r.configured(), false);
  assert.equal(await r.setup(TOKEN), 'orc_bot');
  assert.ok(r.configured() && !r.paired());
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'telegram.json'), 'utf8')).token, TOKEN);
  await assert.rejects(() => r.setup('nonsense'), /token/);
});

test('pairing: wrong code refused, right code pairs, others ignored once', async () => {
  const f = fake(); const { r, home } = mk(f);
  await r.setup(TOKEN);
  const code = r.beginPairing();
  assert.match(code, /^\d{6}$/);
  const cmds = [];
  f.queue.push(msg(1, 99, '/pair 000000' === `/pair ${code}` ? '/pair 111111' : '/pair 000000'), msg(2, 99, 'hello'), msg(3, 42, `/pair ${code}`), msg(4, 99, `/pair ${code}`), msg(5, 42, '/status'));
  const p = r.start({ onCommand: (n, a) => cmds.push([n, a]) });
  await until(() => cmds.length);
  r.stop(); await p;
  assert.ok(r.paired());
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'telegram.json'), 'utf8')).chat, 42);
  assert.equal(f.sent.filter((s) => s.chat_id === 99 && s.text === 'Not paired.').length, 1); // single reply
  assert.deepEqual(cmds, [['status', '']]);
  assert.equal(f.sent.some((s) => JSON.stringify(s).includes(TOKEN)), false);
});

test('pairing code dies after too many wrong tries', async () => {
  const f = fake(); const { r } = mk(f);
  await r.setup(TOKEN);
  const code = r.beginPairing();
  f.queue.push(...[1, 2, 3, 4, 5].map((i) => msg(i, 7, '/pair 999999')), msg(6, 7, `/pair ${code}`));
  const p = r.start({ onCommand() {} });
  await until(() => f.polls > 2);
  r.stop(); await p;
  assert.equal(r.paired(), false);
});

test('commands and plain text are routed from the paired chat only', async () => {
  const f = fake(); const { r } = mk(f);
  await r.setup(TOKEN);
  r.cfg.chat = 5;
  const cmds = [];
  f.queue.push(msg(1, 5, '/run fix the bug'), msg(2, 5, 'just do it'), msg(3, 6, '/stop'), msg(4, 5, '/stop@orc_bot'));
  const p = r.start({ onCommand: (n, a) => cmds.push([n, a]) });
  await until(() => cmds.length >= 3);
  r.stop(); await p;
  assert.deepEqual(cmds, [['run', 'fix the bug'], ['run', 'just do it'], ['stop', '']]);
});

test('ask resolves through a callback and ignores other chats', async () => {
  const f = fake(); const { r } = mk(f);
  await r.setup(TOKEN);
  r.cfg.chat = 5;
  const p = r.start({ onCommand() {} });
  const answer = r.ask('Allow?', [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }]);
  await until(() => f.sent.length);
  const kb = f.sent[0].reply_markup.inline_keyboard.flat();
  assert.equal(kb.length, 2);
  f.queue.push({ update_id: 1, callback_query: { id: 'x', data: kb[0].callback_data, message: { chat: { id: 6 } } } });
  await until(() => !f.queue.length);
  f.queue.push({ update_id: 2, callback_query: { id: 'y', data: kb[1].callback_data, message: { chat: { id: 5 } } } });
  assert.equal(await answer, 'no');
  assert.equal(f.answered.length, 1);
  r.stop(); await p;
});

test('ask times out to null', async () => {
  const f = fake(); const { r } = mk(f);
  await r.setup(TOKEN);
  r.cfg.chat = 5;
  assert.equal(await r.ask('?', [{ key: 'a', label: 'A' }], { timeoutMs: 20 }), null);
});

test('long messages are split under 4000 chars', async () => {
  const f = fake(); const { r } = mk(f);
  await r.setup(TOKEN);
  r.cfg.chat = 5;
  await r.send('line\n'.repeat(2000));
  assert.ok(f.sent.length >= 3);
  assert.ok(f.sent.every((s) => s.text.length <= 4000));
  assert.equal(splitMessage('x'.repeat(9000)).join('').length, 9000);
});

test('escapeMarkdownV2 escapes special characters', () => {
  assert.equal(escapeMarkdownV2('a_b *c* (d) 1.5!'), 'a\\_b \\*c\\* \\(d\\) 1\\.5\\!');
});

test('polling backs off on errors and recovers; stop() ends it', async () => {
  const f = fake({ failPolls: 3 }); const { r } = mk(f);
  await r.setup(TOKEN);
  r.cfg.chat = 5;
  const cmds = [];
  f.queue.push(msg(1, 5, '/last'));
  const p = r.start({ onCommand: (n) => cmds.push(n) });
  await until(() => cmds.length);
  assert.deepEqual(cmds, ['last']);
  assert.ok(f.polls >= 4);
  r.stop(); await p; // resolves: loop exited
  const n = f.polls;
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(f.polls, n);
});

test('off() removes the pairing file', async () => {
  const f = fake(); const { r, home } = mk(f);
  await r.setup(TOKEN);
  r.off();
  assert.equal(fs.existsSync(path.join(home, 'telegram.json')), false);
  assert.equal(r.configured(), false);
});

test('formatBoard summarizes agents', () => {
  const t = formatBoard({ name: 'fix-login', items: [
    { agent: 'claude', model: 'opus', status: 'done', phase: 'Plan' },
    { agent: 'codex', model: 'gpt-5', status: 'running', phase: 'Build' },
  ] });
  assert.match(t, /fix-login · running · Build 2\/2 · 1\/2 done/);
  assert.match(t, /✓ claude \(opus\)/);
  assert.match(t, /▶ codex \(gpt-5\)/);
  assert.equal(formatBoard({ items: [] }), 'No workflow running.');
});
