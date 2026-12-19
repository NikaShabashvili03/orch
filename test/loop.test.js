import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLoopArgs, runLoop, parseDuration } from '../src/loop.js';

test('parseLoopArgs forms', () => {
  assert.deepEqual(parseLoopArgs('/loop until "npm test" fix the failing tests'),
    { task: 'fix the failing tests', until: 'npm test', shell: true, max: 0, everyMs: 0 });
  assert.equal(parseLoopArgs('5 fix lint').max, 5);
  assert.equal(parseLoopArgs('5 fix lint').task, 'fix lint');
  const e = parseLoopArgs('every 10m check the deploy');
  assert.equal(e.everyMs, 600000);
  assert.equal(e.task, 'check the deploy');
  const t = parseLoopArgs('until tests pass: fix them');
  assert.equal(t.until, 'tests pass');
  assert.equal(t.shell, false);
  assert.equal(t.task, 'fix them');
  assert.equal(parseLoopArgs('3 until "x" every 1s go').everyMs, 1000);
  assert.equal(parseDuration('2h'), 7200000);
});

test('runLoop stops when check passes and feeds failure back', async () => {
  const prompts = [];
  let n = 0;
  const r = await runLoop({
    task: 'fix', until: 'tests', max: 5,
    runTask: async (p) => { prompts.push(p); },
    check: async () => ({ done: ++n === 3, detail: `fail ${n}` }),
  });
  assert.equal(r.reason, 'done');
  assert.equal(r.rounds, 3);
  assert.match(prompts[2], /fail 2/);
  assert.doesNotMatch(prompts[0], /did not finish/);
});

test('runLoop uses shell command and respects max', async () => {
  const ok = await runLoop({ task: 't', until: 'node -e "process.exit(0)"', runTask: async () => {} });
  assert.equal(ok.reason, 'done');
  const bad = await runLoop({ task: 't', until: 'node -e "process.exit(1)"', max: 2, runTask: async () => {} });
  assert.equal(bad.reason, 'max');
  assert.equal(bad.rounds, 2);
  assert.equal(bad.ok, false);
});

test('runLoop aborts and runs on a timer', async () => {
  const ac = new AbortController();
  const r = await runLoop({ task: 't', max: 9, signal: ac.signal, runTask: async () => { ac.abort(); } });
  assert.equal(r.reason, 'aborted');
  let c = 0;
  const t0 = Date.now();
  const rec = await runLoop({ task: 't', max: 3, everyMs: 30, runTask: async () => { c++; } });
  assert.equal(c, 3);
  assert.ok(Date.now() - t0 >= 55);
  assert.equal(rec.ok, true);
});
