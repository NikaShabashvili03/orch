import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseWhen, schtasksArgs, wrapperText, addSchedule, listSchedules, removeSchedule, runNow } from '../src/schedule.js';

process.env.ORC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-sched-'));

test('parseWhen', () => {
  assert.equal(parseWhen('daily 03:00').cron, '0 3 * * *');
  assert.equal(parseWhen('hourly').kind, 'hourly');
  assert.equal(parseWhen('weekly mon 09:30').cron, '30 9 * * 1');
  assert.equal(parseWhen('every 30m').n, 30);
  assert.equal(parseWhen('every 2h').cron, '0 */2 * * *');
  assert.throws(() => parseWhen('sometimes'));
  assert.throws(() => parseWhen('daily 25:00'));
  assert.throws(() => parseWhen('every 3000m'));
});

test('schtasksArgs', () => {
  assert.deepEqual(schtasksArgs('x', 'weekly mon 09:00', 'C:\\a b\\x.cmd'),
    ['/create', '/tn', 'orc-x', '/tr', '"C:\\a b\\x.cmd"', '/sc', 'WEEKLY', '/d', 'MON', '/st', '09:00', '/f']);
  assert.ok(schtasksArgs('x', 'every 30m', 'w').join(' ').includes('/sc MINUTE /mo 30'));
});

test('wrapperText never embeds the task', () => {
  const t = wrapperText('C:\\h\\x.json', 'win32');
  assert.match(t, /--run "C:\\h\\x\.json"/);
  assert.match(t, /^@echo off/);
});

test('real scheduler: add, query, run, remove', { skip: process.platform !== 'win32' }, async () => {
  const name = 'test-xyz';
  const r = addSchedule({ name, when: 'daily 03:00', task: 'say "hi" & 100% ქართული', run: ['-e', 'console.log("job ran", process.argv.length)'] });
  try {
    assert.equal(r.name, 'orc-test-xyz');
    const q = spawnSync('schtasks', ['/query', '/tn', 'orc-test-xyz'], { encoding: 'utf8' });
    assert.equal(q.status, 0, q.stderr);
    assert.ok(listSchedules().some((s) => s.name === name && s.registered));
    const job = JSON.parse(fs.readFileSync(path.join(path.dirname(r.wrapper), `${name}.json`), 'utf8'));
    assert.equal(job.task, 'say "hi" & 100% ქართული');
    runNow(name);
    for (let i = 0; i < 40 && !fs.existsSync(r.log); i++) await new Promise((x) => setTimeout(x, 250));
    assert.match(fs.readFileSync(r.log, 'utf8'), /job ran/);
  } finally {
    removeSchedule(name);
  }
  assert.notEqual(spawnSync('schtasks', ['/query', '/tn', 'orc-test-xyz'], { encoding: 'utf8' }).status, 0);
  assert.equal(listSchedules().length, 0);
});
