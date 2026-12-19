import { test } from 'node:test';
import assert from 'node:assert/strict';
import { which, resetWhich, sh, runStream, tail, childEnv } from '../src/proc.js';

const NODE = process.execPath;

test('which finds an absolute path, and a missing binary is not cached for good', () => {
  resetWhich();
  assert.equal(which(NODE), NODE);
  assert.equal(which('orc-no-such-binary-xyz'), null);
  assert.equal(which('orc-no-such-binary-xyz'), null); // served from the short miss cache
  resetWhich();
  assert.equal(which('orc-no-such-binary-xyz'), null);
});

test('sh runs a command and returns its output and exit code', async () => {
  const r = await sh('node -e "console.log(42); process.exit(3)"');
  assert.equal(r.code, 3);
  assert.match(r.out, /42/);
  assert.equal(r.killed, null);
});

test('sh does not start a command when the signal is already aborted', async () => {
  const ac = new AbortController();
  ac.abort();
  const t0 = Date.now();
  const r = await sh('node -e "setTimeout(()=>{},3000)"', { signal: ac.signal });
  assert.equal(r.killed, 'aborted');
  assert.equal(r.code, -1);
  assert.ok(Date.now() - t0 < 1000, 'returned at once');
});

test('sh stops a running command on abort and on timeout', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 150);
  const a = await sh('node -e "setTimeout(()=>{},5000)"', { signal: ac.signal });
  assert.equal(a.killed, 'aborted');
  assert.equal(a.code, -1);

  const t = await sh('node -e "setTimeout(()=>{},5000)"', { timeoutMs: 150 });
  assert.equal(t.killed, 'timeout');
  assert.equal(t.code, -1);
});

test('sh keeps only the tail of very long output', async () => {
  const r = await sh('node -e "process.stdout.write(\'x\'.repeat(50000) + \'END\')"');
  assert.ok(r.out.length <= 20000);
  assert.ok(r.out.endsWith('END'));
});

test('runStream delivers stdout line by line, including the last line without a newline', async () => {
  const lines = [];
  const r = await runStream({
    cmd: NODE,
    args: ['-e', 'process.stdout.write("a\\nb\\nlast")'],
    env: process.env,
    onLine: (l) => lines.push(l),
  });
  assert.equal(r.code, 0);
  assert.deepEqual(lines, ['a', 'b', 'last']);
});

test('runStream feeds stdin and keeps the end of stderr', async () => {
  const lines = [];
  const r = await runStream({
    cmd: NODE,
    args: ['-e', 'process.stdin.on("data",d=>{process.stdout.write(String(d).toUpperCase()+"\\n");console.error("oops");process.exit(2)})'],
    input: 'hello',
    env: process.env,
    onLine: (l) => lines.push(l),
  });
  assert.equal(r.code, 2);
  assert.deepEqual(lines, ['HELLO']);
  assert.match(r.stderr, /oops/);
});

test('runStream kills on abort (before and during) and on timeout', async () => {
  const sleeper = ['-e', 'setTimeout(()=>{},5000)'];
  const done = new AbortController();
  done.abort();
  assert.equal((await runStream({ cmd: NODE, args: sleeper, env: process.env, signal: done.signal })).killed, 'aborted');

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 150);
  assert.equal((await runStream({ cmd: NODE, args: sleeper, env: process.env, signal: ac.signal })).killed, 'aborted');

  assert.equal((await runStream({ cmd: NODE, args: sleeper, env: process.env, timeoutMs: 150 })).killed, 'timeout');
});

test('runStream reports a binary that cannot start instead of throwing', async () => {
  const r = await runStream({ cmd: 'orc-no-such-binary-xyz', args: [], env: process.env });
  assert.notEqual(r.code, 0);
});

test('tail keeps the last lines and caps the characters', () => {
  assert.equal(tail('a\nb\nc\nd', 2), 'c\nd');
  assert.equal(tail('x'.repeat(5000), 40, 100).length, 100);
  assert.equal(tail(null), '');
});

test('childEnv drops the parent Claude session variables and a stale API key', () => {
  const saved = { ...process.env };
  try {
    process.env.CLAUDECODE = '1';
    process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    process.env.ANTHROPIC_API_KEY = 'stale';
    const env = childEnv();
    assert.equal(env.CLAUDECODE, undefined);
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(childEnv({ apiKey: true }).ANTHROPIC_API_KEY, 'stale');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('runStream idle timeout: a process that keeps printing is not cut off, a silent one is', async () => {
  const chatty = ['-e', 'let n=0;const t=setInterval(()=>{console.log(++n);if(n===6){clearInterval(t)}},100)'];
  const ok = await runStream({ cmd: NODE, args: chatty, env: process.env, idleMs: 400 });
  assert.equal(ok.killed, null);
  assert.equal(ok.code, 0);

  const silent = ['-e', 'console.log("start");setTimeout(()=>{},5000)'];
  const t0 = Date.now();
  const stuck = await runStream({ cmd: NODE, args: silent, env: process.env, idleMs: 300 });
  assert.equal(stuck.killed, 'idle');
  assert.ok(Date.now() - t0 < 3000, 'stopped well before the process would have ended');
});
