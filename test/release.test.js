// scripts/release.mjs: tag parsing, skip rules, repo slugs and where the token may go.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const R = await import('../scripts/release.mjs');
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

test('ls-remote tags: peeled commits win, non-version tags are ignored', () => {
  const tags = R.parseLsRemoteTags(`${A}\trefs/tags/v0.1.0\n${B}\trefs/tags/v0.1.1\n${C}\trefs/tags/v0.1.1^{}\n${A}\trefs/tags/nightly\n${A}\trefs/heads/main\n`);
  assert.deepEqual([...tags], [['v0.1.0', A], ['v0.1.1', C]]);
  assert.equal(R.lastTag(tags), 'v0.1.1');
  assert.equal(R.lastTag(new Map([['v0.9.0', A], ['v0.10.0', B]])), 'v0.10.0');
  assert.equal(R.lastTag(new Map()), null);
});

test('repo slug from GitHub remotes', () => {
  assert.equal(R.repoSlug('https://github.com/NikaShabashvili03/CLI.git'), 'NikaShabashvili03/CLI');
  assert.equal(R.repoSlug('git@github.com:o/r.git'), 'o/r');
  assert.equal(R.repoSlug('https://github.com/o/r/'), 'o/r');
  assert.equal(R.repoSlug('https://gitlab.com/o/r.git'), null);
});

test('skip rules', () => {
  const tags = new Map([['v0.1.0', A]]);
  const env = {};
  assert.equal(R.skipReason(B, tags, { env, message: 'feat: x', changed: ['src/a.js', 'README.md'] }), null);
  assert.match(R.skipReason(B, tags, { env, message: 'docs', changed: ['README.md', 'docs/x.md'] }), /only \*\.md/);
  assert.match(R.skipReason(B, tags, { env, message: 'fix [skip release]', changed: ['src/a.js'] }), /skip release/);
  assert.match(R.skipReason(B, tags, { env: { ORC_NO_RELEASE: '1' }, message: 'x', changed: ['a.js'] }), /ORC_NO_RELEASE/);
  assert.equal(R.skipReason(B, tags, { env: { ORC_NO_RELEASE: '0' }, message: 'x', changed: ['a.js'] }), null);
  assert.match(R.skipReason(A, tags, { env, message: 'x' }), /already released as v0\.1\.0/);
  assert.equal(R.skipReason(B, new Map(), { env, message: 'first' }), null, 'no tag yet: release');
});

test('the token goes only to the API and upload hosts', async () => {
  const saved = { api: process.env.ORC_RELEASE_API, up: process.env.ORC_RELEASE_UPLOADS };
  delete process.env.ORC_RELEASE_API;
  delete process.env.ORC_RELEASE_UPLOADS;
  try {
    assert.deepEqual([...R.tokenHosts()], ['api.github.com', 'uploads.github.com']);
    const call = R.client('not-a-real-token');
    await assert.rejects(call('GET', 'https://example.com/steal'), /refusing to send the GitHub token to example\.com/);
    await assert.rejects(call('GET', 'https://github.com/o/r'), /refusing/);
  } finally {
    if (saved.api !== undefined) process.env.ORC_RELEASE_API = saved.api;
    if (saved.up !== undefined) process.env.ORC_RELEASE_UPLOADS = saved.up;
  }
});
