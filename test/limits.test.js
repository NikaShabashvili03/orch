import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// limits.js keeps its files in ORC_HOME: point it at a temp dir before importing.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-limits-'));
process.env.ORC_HOME = HOME;
const L = await import('../src/limits.js');
const plain = (s) => String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const limits = () => JSON.parse(fs.readFileSync(path.join(HOME, 'limits.json'), 'utf8'));
const future = (ms) => new Date(Date.now() + ms).toISOString();

test('observe: claude rate_limit_event (captured shape) records the weekly window', () => {
  const reset = Math.floor(Date.now() / 1000) + 4 * 86400;
  L.observe('claude', {
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed', resetsAt: reset, rateLimitType: 'seven_day', overageStatus: 'rejected', isUsingOverage: false,
      unifiedWindows: { seven_day: { utilization: 0.23, resetsAt: reset, status: 'allowed' } },
      usageScopes: { others: { x: { utilization: 0.22, resets_at: reset, at_limit: false } } },
    },
  });
  const e = limits().claude;
  assert.deepEqual(e.windows, [{ name: 'weekly', usedPercent: 23, resetsAt: new Date(reset * 1000).toISOString() }]);
  assert.ok(e.updated);
  assert.equal(L.limitedNow('claude'), false);

  // A later event with a 5h window merges by name and keeps the weekly one.
  L.observe('claude', { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', unifiedWindows: { five_hour: { utilization: 0.82, resetsAt: reset - 3 * 86400 } } } });
  assert.deepEqual(limits().claude.windows.map((w) => [w.name, w.usedPercent]), [['weekly', 23], ['5h', 82]]);

  // status rejected marks the agent limited until resetsAt.
  L.observe('claude', { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: reset - 3 * 86400, rateLimitType: 'five_hour', utilization: 1 } });
  assert.equal(L.limitedNow('claude'), true);
  L.clearLimited('claude');
});

test('observe: codex rate_limits in both spellings, and agy/codex failures', () => {
  const r = Math.floor(Date.now() / 1000) + 3600;
  L.observe('codex', { type: 'token_count', rate_limits: { primary: { used_percent: 41.5, window_minutes: 300, resets_at: r }, secondary: { used_percent: 9, window_minutes: 10080, resets_at: r + 86400 } } });
  assert.deepEqual(limits().codex.windows.map((w) => [w.name, w.usedPercent]), [['5h', 41.5], ['weekly', 9]]);
  L.observe('codex', { method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 1440, resetsAt: r } } } });
  assert.ok(limits().codex.windows.some((w) => w.name === 'daily' && w.usedPercent === 12));

  // Ordinary events change nothing.
  const before = fs.readFileSync(path.join(HOME, 'limits.json'), 'utf8');
  L.observe('codex', { type: 'item.completed', item: { type: 'agent_message', text: 'Hi!' } });
  L.observe('gemini', { event: 'result', result: { status: 'SUCCESS', response: 'Hi' } });
  assert.equal(fs.readFileSync(path.join(HOME, 'limits.json'), 'utf8'), before);

  L.observe('codex', { type: 'error', message: "You've hit your usage limit. Try again in 2 hours." });
  assert.equal(L.limitedNow('codex'), true);
  L.clearLimited('codex');
  L.observe('gemini', { event: 'result', result: { status: 'ERROR', error: { code: 429, message: 'RESOURCE_EXHAUSTED: Quota exceeded' } } });
  assert.equal(L.limitedNow('gemini'), true);
  L.clearLimited('gemini');
  assert.equal(L.limitedNow('gemini'), false);
});

test('isLimitError: limit messages yes, ordinary failures no; reset times parsed', () => {
  const now = new Date();
  const yes = [
    "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), or try again in 3 days 4 hours.",
    'Claude AI usage limit reached|1798092000',
    "You've hit your limit · resets 3pm (Asia/Tbilisi)",
    '5-hour limit reached ∙ resets 9pm',
    'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit"}}',
    'stream error: unexpected status 429 Too Many Requests',
    'ERROR: RESOURCE_EXHAUSTED: You have exhausted your capacity on this model.',
    'Quota exceeded for quota metric',
    '{"error":{"code":"usage_limit_reached"}}',
  ];
  for (const s of yes) assert.equal(L.isLimitError('x', s).limited, true, s);
  const no = ['exit code 1', 'Invalid API key · Please run /login', 'TypeError at line 429 of foo.js', 'timeout', 'Overloaded', 'tests failed: 3 of 429 passed', ''];
  for (const s of no) assert.equal(L.isLimitError('x', s).limited, false, s);

  assert.equal(L.isLimitError('claude', 'Claude AI usage limit reached|1798092000').resetsAt, new Date(1798092000 * 1000).toISOString());
  const inMs = Date.parse(L.isLimitError('codex', yes[0]).resetsAt) - now.getTime();
  assert.ok(Math.abs(inMs - (3 * 86400 + 4 * 3600) * 1000) < 5000);
  // A bare time is today or tomorrow, always in the future, within a day.
  const t = Date.parse(L.isLimitError('claude', yes[2]).resetsAt);
  assert.ok(t > now.getTime() && t <= now.getTime() + 86400000);
  // Claude /usage style with a date and a zone: Dec 24, 10am Asia/Tbilisi (UTC+4) = 06:00Z.
  assert.equal(L.parseReset('resets Dec 24, 10am (Asia/Tbilisi)', new Date('2026-12-19T14:00:00Z')), '2026-12-24T06:00:00.000Z');
  assert.equal(L.parseReset('try again at Dec 19th, 2026 3:00 PM (UTC)', new Date('2026-12-19T10:00:00Z')), '2026-12-19T15:00:00.000Z');
  assert.equal(L.parseReset('"reset_time":"2026-12-20T07:11:32Z"'), '2026-12-20T07:11:32.000Z');
  assert.equal(L.parseReset('no time here'), null);
});

test('markLimited / limitedNow respect resetsAt, default to one hour, and expire', () => {
  const until = L.markLimited('gemini');
  const left = Date.parse(until) - Date.now();
  assert.ok(left > 59 * 60000 && left <= 3600000);
  assert.equal(L.limitedNow('gemini'), true);

  L.markLimited('gemini', future(10 * 60000));
  assert.ok(Date.parse(L.limitedUntil('gemini')) - Date.now() < 11 * 60000);

  // A reset already in the past falls back to the one-hour default.
  L.markLimited('codex', new Date(Date.now() - 1000).toISOString());
  assert.equal(L.limitedNow('codex'), true);

  // Expired marks no longer count (written as another orc process would).
  const d = limits();
  d.gemini.limitedUntil = new Date(Date.now() - 1000).toISOString();
  d.codex.limitedUntil = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(path.join(HOME, 'limits.json'), JSON.stringify(d));
  const t = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(HOME, 'limits.json'), t, t); // make sure the mtime changes
  assert.equal(L.limitedNow('gemini'), false);
  assert.equal(L.limitedNow('codex'), false);

  // A window at 100% that has not reset counts as limited; fallback skips it.
  L.observe('codex', { rate_limits: { primary: { used_percent: 100, window_minutes: 300, resets_at: Date.now() / 1000 + 600 } } });
  assert.equal(L.limitedNow('codex'), true);
  assert.equal(L.fallbackAgent('claude', ['claude', 'codex', 'gemini']), 'gemini');
  assert.equal(L.fallbackAgent('gemini', ['gemini', 'codex']), null);
  L.observe('codex', { rate_limits: { primary: { used_percent: 5, window_minutes: 300, resets_at: Date.now() / 1000 + 600 } } });
  assert.equal(L.limitedNow('codex'), false);
});

test('live parsers: agy usage --json, claude /usage text, codex app-server result', () => {
  const agy = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.44468, reset_time: '2026-12-20T07:11:32Z' },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.936, reset_time: '2026-12-19T15:28:36Z' }] },
    { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 1 }] }] } } });
  const g = L.parseAgyUsage(agy);
  assert.equal(g.group, 'Gemini Models');
  assert.deepEqual(g.windows.map((w) => [w.name, Math.round(w.usedPercent), w.resetsAt]), [['weekly', 56, '2026-12-20T07:11:32.000Z'], ['5h', 6, '2026-12-19T15:28:36.000Z']]);

  const c = L.parseClaudeUsage([
    'You are currently using your subscription to power your Claude Code usage', '',
    'Current session: 41% used · resets 6pm (Asia/Tbilisi)',
    'Current week (all models): 24% used · day 3 of 7 · resets Dec 24, 10am (Asia/Tbilisi)',
    'Current week (Fable): 22% used · resets Dec 24, 10am (Asia/Tbilisi)', '', 'Last 24h · 425 requests · 8 sessions',
  ].join('\n'), new Date('2026-12-19T12:00:00Z'));
  assert.deepEqual(c.windows, [
    { name: '5h', usedPercent: 41, resetsAt: '2026-12-19T14:00:00.000Z' },
    { name: 'weekly', usedPercent: 24, resetsAt: '2026-12-24T06:00:00.000Z' },
    { name: 'weekly Fable', usedPercent: 22, resetsAt: '2026-12-24T06:00:00.000Z' },
  ]);

  const x = L.parseCodexLimits({ ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', primary: { usedPercent: 12, windowDurationMins: 1440, resetsAt: 1797726069 }, secondary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: 1798244469 }, planType: 'free', rateLimitReachedType: null } });
  assert.deepEqual(x, { plan: 'free', limited: false, windows: [
    { name: 'daily', usedPercent: 12, resetsAt: new Date(1797726069000).toISOString() },
    { name: 'weekly', usedPercent: 1, resetsAt: new Date(1798244469000).toISOString() }] });
});

test('recordCall + statsLines: per day and per model, filtered by project', () => {
  L.recordCall({ agent: 'claude', model: 'haiku', role: 'exec', usage: { in: 1200, out: 300, cached: 18000 }, ms: 4000, ok: true, project: 'C:\\p\\one' });
  L.recordCall({ agent: 'claude', model: 'haiku', role: 'review', usage: { in: 800, out: 200, cached: 0 }, ms: 2000, ok: false, project: 'C:\\p\\one' });
  L.recordCall({ agent: 'gemini', model: 'gemini-4-neon-high', role: 'plan', usage: { in: 5000, out: 1000, cached: 50000 }, ms: 9000, ok: true, project: 'C:\\p\\two' });
  fs.appendFileSync(path.join(HOME, 'usage.jsonl'), 'not json\n');
  const rows = L.readCalls();
  assert.equal(rows.length, 3);
  assert.deepEqual(Object.keys(rows[0]).filter((x) => x !== 'time'), ['t', 'agent', 'model', 'role', 'in', 'out', 'cached', 'ms', 'ok', 'project']);

  const s = L.statsLines({ days: 7 }, 100).map(plain);
  assert.match(s[0], /^Stats · last 7 days/);
  assert.match(s[1], /^3 calls · 8\.5k tokens \(68k cached\) · 15s · 1 failed$/);
  assert.equal(s.filter((l) => /^ {2}\w{3}, \w{3} \d+/.test(l)).length, 7); // one row per day
  const haiku = s.find((l) => l.includes('Claude Haiku'));
  assert.match(haiku, /Claude Haiku\s+2\s+2\.0k\s+500\s+18k\s+6s\s+1$/);
  assert.ok(s.some((l) => /Gemini Neon\s+1\s+5\.0k\s+1\.0k\s+50k\s+9s\s+0$/.test(l)));

  const one = L.statsLines({ days: 1, project: 'C:\\p\\one' }, 100).map(plain);
  assert.match(one[0], /last 1 day · one/);
  assert.match(one[1], /^2 calls/);
  assert.ok(!one.some((l) => l.includes('Gemini')));
  assert.equal(L.sparkline([0, 1, 4, 8]), ' ▁▄█');
});

test('usageLines renders bars, resets, tokens and the limited marker; limitHint for the footer', () => {
  const report = {
    at: new Date().toISOString(),
    agents: [
      { agent: 'claude', family: 'Claude', label: 'Claude Opus', plan: null, source: 'live', updated: new Date().toISOString(), limitedUntil: null,
        windows: [{ name: '5h', usedPercent: 52, resetsAt: future(2 * 3600000 + 10 * 60000 + 20000) }, { name: 'weekly', usedPercent: 24, resetsAt: future(4 * 86400000) }],
        tokens: { h5: { in: 1000, out: 500 }, today: { in: 9000, out: 1000 }, week: { in: 200000, out: 10000, cached: 900000 } } },
      { agent: 'codex', family: 'ChatGPT', label: 'GPT-6 Luna', plan: 'free', source: 'cached', updated: new Date(Date.now() - 12 * 60000).toISOString(), limitedUntil: future(3600000),
        windows: [{ name: 'daily', usedPercent: 100, resetsAt: future(3600000) }], tokens: {} },
      { agent: 'gemini', family: 'Gemini', label: 'Gemini Neon', source: null, windows: [], tokens: {} },
    ],
  };
  const out = L.usageLines(report, 66).map(plain);
  assert.equal(out[0], 'Claude · Claude Opus  live');
  assert.match(out[1], /^ {2}5h {6}█{10}░{10} 52% used · resets in 2h 10m$/);
  assert.match(out[2], /^ {2}weekly {2}█{5}░{15} 24% used · resets in 4d 0h$/);
  assert.match(out[3], /tokens {2}5h 1\.5k · today 10k · week 210k {2}\(orc calls · 900k cached this week\)/);
  assert.equal(out[4], '');
  assert.equal(out[5], 'ChatGPT · GPT-6 Luna · free plan  seen 12m ago');
  assert.match(out[6], /⚠ limited until \d\d:\d\d \(in (59m|1h 0m)\)/);
  assert.match(out[7], /daily {3}█{20} 100% used/);
  assert.ok(out.includes('  no limit data yet · it appears after the first call'));

  // Footer hint from limits.json: highest window over the given agents.
  L.observe('claude', { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.9, resetsAt: Date.now() / 1000 + 3600 } } } });
  assert.equal(L.limitHint(['claude', 'gemini']), 'Claude 90% · 5h');
  assert.equal(L.limitHint(['gemini'], { min: 99 }), '');
  L.markLimited('gemini', future(30 * 60000));
  assert.match(L.limitHint(['claude', 'gemini']), /^Gemini limited · (29|30)m$/);
  L.clearLimited('gemini');
  // A successful call clears a limited mark.
  L.markLimited('gemini');
  L.recordCall({ agent: 'gemini', model: '', usage: {}, ok: true });
  assert.equal(L.limitedNow('gemini'), false);
});

test('usageReport combines cached windows and local tokens without live calls', async () => {
  const cfg = { agents: { gemini: { enabled: true, model: 'gemini-4-neon-{effort}' }, codex: { enabled: false }, claude: { enabled: true, model: '' } } };
  const rep = await L.usageReport(cfg, { binFor: () => null, live: false });
  assert.deepEqual(rep.agents.map((a) => a.agent), ['gemini', 'claude']);
  const cl = rep.agents.find((a) => a.agent === 'claude');
  assert.equal(cl.source, 'cached');
  assert.deepEqual(cl.windows.map((w) => w.name), ['5h', 'weekly']);
  assert.equal(cl.tokens.week.calls, 2);
  assert.equal(cl.tokens.h5.in, 2000);
  // A failing CLI is skipped, not thrown.
  const rep2 = await L.usageReport(cfg, { binFor: () => 'Z:\\missing\\agy.exe', available: ['gemini'], timeoutMs: 2000 });
  assert.equal(rep2.agents[0].agent, 'gemini');
  assert.notEqual(rep2.agents[0].source, 'live');
});
