import test from 'node:test';
import assert from 'node:assert/strict';
import { windowTitle, resetText, meter, usageTab } from '../src/dialog.js';

const plain = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

test('usage tab reads like Claude Code: window titles, meters, reset times', () => {
  assert.equal(windowTitle('5h'), 'Current session');
  assert.equal(windowTitle('weekly'), 'Current week (all models)');
  assert.equal(windowTitle('weekly Fable'), 'Current week (Fable)');
  const now = new Date(2026, 11, 19, 12, 0).getTime();
  assert.match(resetText(new Date(2026, 11, 19, 15, 59).toISOString(), now), /^Resets 3:59pm/);
  assert.match(resetText(new Date(2026, 11, 24, 10, 0).toISOString(), now), /^Resets Dec 24, 10am/);
  assert.equal(plain(meter(50, 10)), '█████     ');
  assert.equal(plain(meter(25, 10)), '██▌       ');
  const lines = usageTab({ agents: [{ agent: 'claude', family: 'Claude', label: 'Claude (default)', windows: [{ name: '5h', usedPercent: 23, resetsAt: new Date(Date.now() + 3600e3).toISOString() }] }] }, 80).map(plain);
  assert.equal(lines[0], 'Claude');
  assert.deepEqual(lines.slice(1, 3), ['', 'Current session']);
  assert.match(lines[3], /^█+▌?\s+23% used$/);
  assert.match(lines[4], /^Resets /);
});
