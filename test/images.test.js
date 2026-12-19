import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractImages, imageArgs, solidPng } from '../src/images.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-img-'));
  fs.mkdirSync(path.join(dir, 'my dir'));
  const png = solidPng(4, 4, [255, 0, 0]);
  for (const f of ['shot.png', 'my dir/a b.jpg', 'x.webp']) fs.writeFileSync(path.join(dir, f), png);
  return dir;
}

test('solidPng writes a valid PNG header', () => {
  const b = solidPng(2, 2, [0, 0, 255]);
  assert.equal(b.subarray(1, 4).toString(), 'PNG');
  assert.equal(b.readUInt32BE(16), 2);
});

test('extractImages: @mentions, quoted and absolute paths, pasted placeholders', () => {
  const dir = setup();
  const abs = path.join(dir, 'x.webp');
  const r = extractImages(`match @shot.png and "${path.join(dir, 'my dir', 'a b.jpg')}" and ${abs}, see [Image #1] @missing.png`, dir, [path.join(dir, 'shot.png')]);
  assert.deepEqual(r.images, [path.join(dir, 'shot.png'), path.join(dir, 'my dir', 'a b.jpg'), abs]);
  assert.equal(r.text, 'match shot.png and a b.jpg and x.webp, see shot.png @missing.png');
  assert.deepEqual(extractImages('no images here', dir), { text: 'no images here', images: [] });
  assert.equal(extractImages('[Image #3]', dir, []).text, '[Image #3]');
});

test('imageArgs: codex -i per image, claude/agy get a prompt line', () => {
  assert.deepEqual(imageArgs('codex', ['/a.png', '/b.png']), { args: ['-i', '/a.png', '-i', '/b.png'], promptSuffix: '' });
  const c = imageArgs('claude', ['/t/a.png']);
  assert.match(c.promptSuffix, /Images attached \(read them with the Read tool\):\n- \/t\/a.png/);
  assert.deepEqual(c.args, ['--add-dir', '/t']);
  assert.match(imageArgs('gemini', ['/a.png']).promptSuffix, /\/a.png/);
  assert.deepEqual(imageArgs('codex', []), { args: [], promptSuffix: '' });
});
