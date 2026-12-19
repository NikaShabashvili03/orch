import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldNotify, buildToastScript, notifyCommand, encodePs } from '../src/notify.js';

test('shouldNotify: only after notifyAfterSec (default 30) and unless disabled', () => {
  assert.equal(shouldNotify(29999, {}), false);
  assert.equal(shouldNotify(30000, {}), true);
  assert.equal(shouldNotify(5000, { notifyAfterSec: 5 }), true);
  assert.equal(shouldNotify(60000, { notify: false }), false);
  assert.equal(shouldNotify(1000, { notifyAfterSec: 0 }), true);
});

test('buildToastScript: title and body travel as base64, never raw', () => {
  const title = 'orc "done" \' $(x) `y`';
  const body = 'დასრულდა <b>&</b>';
  const s = buildToastScript(title, body);
  assert.match(s, /ToastText02/);
  assert.match(s, /1AC14E77-02E7-4E5D-B744-2EB1AE5198B7/);
  assert.doesNotMatch(s, /დასრულდა|\$\(x\)/);
  const [t, b] = [...s.matchAll(/FromBase64String\('([^']+)'\)/g)].map((m) => Buffer.from(m[1], 'base64').toString('utf8'));
  assert.equal(t, 'orc &quot;done&quot; &apos; $(x) `y`');
  assert.equal(b, 'დასრულდა &lt;b&gt;&amp;&lt;/b&gt;');
  assert.match(buildToastScript('a', 'b', false), /silent/);
});

test('notifyCommand: per platform, powershell uses EncodedCommand', () => {
  const w = notifyCommand('t', 'b', true, 'win32');
  assert.equal(w.cmd, 'powershell');
  assert.equal(w.args.at(-2), '-EncodedCommand');
  assert.equal(Buffer.from(w.args.at(-1), 'base64').toString('utf16le'), buildToastScript('t', 'b'));
  assert.equal(encodePs('a'), 'YQA=');
  assert.match(notifyCommand('T"', 'B', true, 'darwin').args[1], /display notification "B" with title "T\\""/);
  assert.deepEqual(notifyCommand('t', 'b', true, 'linux'), { cmd: 'notify-send', args: ['t', 'b'] });
});
