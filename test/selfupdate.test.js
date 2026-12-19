// Self-update against a fake GitHub release server on localhost: version compare, the daily
// cache, asset choice, checksum checks, the exe swap, the lock and auto-update.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

delete process.env.CI;
delete process.env.ORC_NO_UPDATE_CHECK;
delete process.env.DISABLE_AUTOUPDATER;
delete process.env.ORC_DISABLE_AUTOUPDATE;

const U = await import('../src/selfupdate.js');
const { nextVersion } = await import('../scripts/next-version.mjs');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orc-su-'));

// What the server publishes; tests change it.
const state = { status: 200, version: '0.2.0', hits: 0, files: {}, badSum: false, delay: 0, userAgents: [], auth: [] };
let server;
let api;

function publish(version) {
  state.version = version;
  state.files = {
    'orc-win-x64.exe': Buffer.from(`win exe ${version}`),
    'orc-linux-x64': Buffer.from(`linux exe ${version}`),
    'orc-macos-arm64': Buffer.from(`mac exe ${version}`),
    [`orc-cli-${version}.tgz`]: Buffer.from(`tgz ${version}`),
  };
}

before(async () => {
  publish('0.2.0');
  server = http.createServer((req, res) => {
    state.userAgents.push(req.headers['user-agent']);
    state.auth.push(req.headers.authorization || null);
    const send = () => {
      if (req.url === '/repos/o/r/releases/latest') {
        state.hits++;
        if (state.status !== 200) { res.writeHead(state.status, { 'content-type': 'application/json' }); res.end('{"message":"Not Found"}'); return; }
        const names = [...Object.keys(state.files), 'SHA256SUMS'];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: `v${state.version}`, html_url: `https://example.invalid/r/v${state.version}`,
          assets: names.map((name, id) => ({ id, name, size: (state.files[name] || Buffer.alloc(0)).length, url: `${api}/assets/${encodeURIComponent(name)}` })),
        }));
        return;
      }
      const m = req.url.match(/^\/assets\/(.+)$/);
      if (m) {
        const name = decodeURIComponent(m[1]);
        if (name === 'SHA256SUMS') {
          const lines = Object.entries(state.files).map(([n, b]) => `${state.badSum ? '0'.repeat(64) : sha(b)}  ${n}`);
          res.end(`${lines.join('\n')}\n`);
          return;
        }
        if (state.files[name]) { res.end(state.files[name]); return; }
      }
      res.writeHead(404); res.end();
    };
    if (state.delay) setTimeout(send, state.delay); else send();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  api = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const opts = (extra = {}) => ({ api, repo: 'o/r', token: null, ...extra });

test('compareVersions orders releases and prereleases', () => {
  assert.equal(U.compareVersions('0.1.0', '0.1.1'), -1);
  assert.equal(U.compareVersions('v1.10.0', '1.9.9'), 1);
  assert.equal(U.compareVersions('1.2.3', 'v1.2.3'), 0);
  assert.equal(U.compareVersions('1.2.3-rc.1', '1.2.3'), -1);
  assert.equal(U.compareVersions('1.2.3-rc.2', '1.2.3-rc.10'), -1);
  assert.equal(U.compareVersions('2.0.0', 'garbage'), 1);
});

test('asset choice per platform and install kind', () => {
  assert.equal(U.binaryAssetName('win32', 'x64'), 'orc-win-x64.exe');
  assert.equal(U.binaryAssetName('darwin', 'arm64'), 'orc-macos-arm64');
  assert.equal(U.binaryAssetName('linux', 'arm64'), null);
  const rel = { assets: [{ name: 'orc-linux-x64' }, { name: 'orc-cli-0.2.0.tgz' }, { name: 'orc-vscode-0.2.0.vsix' }, { name: 'SHA256SUMS' }] };
  assert.deepEqual(U.pickAsset(rel, { kind: 'binary', platform: 'linux', arch: 'x64' }), { asset: { name: 'orc-linux-x64' }, type: 'binary' });
  assert.equal(U.pickAsset(rel, { kind: 'binary', platform: 'win32', arch: 'x64' }), null);
  assert.deepEqual(U.pickAsset(rel, { kind: 'npm' }), { asset: { name: 'orc-cli-0.2.0.tgz' }, type: 'npm' });
  const sums = U.parseSums(`${'a'.repeat(64)}  orc-linux-x64\n${'B'.repeat(64)} *install.sh\nnoise\n`);
  assert.equal(sums.get('orc-linux-x64'), 'a'.repeat(64));
  assert.equal(sums.get('install.sh'), 'b'.repeat(64));
});

test('checkForUpdate: one request a day, then the cache; force asks again', async () => {
  publish('0.2.0');
  state.status = 200;
  const home = tmp();
  const hits = state.hits;
  const now = Date.now();
  const a = await U.checkForUpdate(opts({ home, current: '0.1.0', now }));
  assert.deepEqual([a.current, a.latest, a.newer, a.url], ['0.1.0', '0.2.0', true, 'https://example.invalid/r/v0.2.0']);
  assert.equal(state.hits, hits + 1);
  const b = await U.checkForUpdate(opts({ home, current: '0.1.0', now: now + 3600e3 }));
  assert.equal(b.cached, true);
  assert.equal(b.latest, '0.2.0');
  assert.equal(state.hits, hits + 1);
  const c = await U.checkForUpdate(opts({ home, current: '0.2.0', now: now + 3600e3 }));
  assert.equal(c.newer, false, 'the cache is compared with the running version');
  await U.checkForUpdate(opts({ home, current: '0.1.0', now: now + 25 * 3600e3 }));
  assert.equal(state.hits, hits + 2, 'a day later it asks again');
  await U.checkForUpdate(opts({ home, current: '0.1.0', force: true, now: now + 25 * 3600e3 }));
  assert.equal(state.hits, hits + 3);
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'update-check.json'), 'utf8'));
  assert.equal(saved.latest, '0.2.0');
  assert.ok(state.userAgents.every((ua) => ua === 'orc-cli'));
  assert.ok(state.auth.every((x) => x === null), 'no token, no Authorization header');
});

test('checkForUpdate never throws: private repo (404), timeout, no server', async () => {
  state.status = 404;
  const r = await U.checkForUpdate(opts({ home: tmp(), current: '0.1.0', force: true }));
  assert.equal(r.newer, false);
  assert.match(r.error, /private/);
  assert.match(r.error, /GITHUB_TOKEN/);
  state.status = 200;
  state.delay = 500;
  const t = await U.checkForUpdate(opts({ home: tmp(), current: '0.1.0', force: true, timeoutMs: 100 }));
  assert.match(t.error, /timeout/);
  state.delay = 0;
  const n = await U.checkForUpdate({ home: tmp(), current: '0.1.0', force: true, api: 'http://127.0.0.1:1', repo: 'o/r', token: null });
  assert.equal(n.newer, false);
  assert.ok(n.error);
});

test('a token goes in the Authorization header', async () => {
  state.auth = [];
  await U.checkForUpdate(opts({ home: tmp(), current: '0.1.0', force: true, token: 'test-token' }));
  assert.equal(state.auth.at(-1), 'Bearer test-token');
});

test('selfUpdate (exe): downloads, verifies, swaps; a bad checksum changes nothing', async () => {
  publish('0.3.0');
  const dir = tmp();
  const exe = path.join(dir, 'orc.exe');
  fs.writeFileSync(exe, 'old exe');
  const lines = [];
  state.badSum = true;
  const bad = await U.selfUpdate(opts({ kind: 'binary', exe, home: dir, log: (l) => lines.push(l) }));
  state.badSum = false;
  assert.equal(bad.updated, false);
  assert.equal(bad.ok, false);
  assert.match(bad.message, /checksum/);
  assert.equal(fs.readFileSync(exe, 'utf8'), 'old exe');

  const r = await U.selfUpdate(opts({ kind: 'binary', exe, home: dir, log: (l) => lines.push(l) }));
  assert.equal(r.updated, true, r.message);
  assert.equal(r.to, '0.3.0');
  const name = U.binaryAssetName();
  if (name) assert.equal(fs.readFileSync(exe, 'utf8'), state.files[name].toString());
  assert.ok(lines.includes('Checking for updates…'));
  assert.ok(lines.some((l) => /^Downloading v0\.3\.0 \(0\.0 MB\)…$/.test(l)));
  assert.ok(lines.includes('Installed v0.3.0'));
  assert.equal(fs.existsSync(path.join(dir, 'update.lock')), false, 'lock released');
});

test('selfUpdate: private repo gives a clear message', async () => {
  state.status = 404;
  const r = await U.selfUpdate(opts({ kind: 'binary', exe: path.join(tmp(), 'x'), home: tmp() }));
  state.status = 200;
  assert.equal(r.reason, 'no-access');
  assert.equal(r.ok, false);
  assert.match(r.message, /GITHUB_TOKEN|gh auth login/);
});

test('replaceFile on Windows keeps the running file as .old', () => {
  const dir = tmp();
  const exe = path.join(dir, 'orc.exe');
  fs.writeFileSync(exe, 'v1');
  const r = U.replaceFile(exe, Buffer.from('v2'), { platform: 'win32' });
  assert.equal(fs.readFileSync(exe, 'utf8'), 'v2');
  assert.equal(fs.readFileSync(r.old, 'utf8'), 'v1');
  U.replaceFile(exe, Buffer.from('v3'), { platform: 'win32' });
  assert.equal(fs.readFileSync(exe, 'utf8'), 'v3');
  assert.equal(fs.existsSync(`${exe}.new`), false);
});

test('takeLock: one holder at a time; a stale lock is taken over', () => {
  const home = tmp();
  const now = Date.now();
  const release = U.takeLock(home, now);
  assert.ok(release);
  assert.equal(U.takeLock(home, now + 1000), null);
  const again = U.takeLock(home, now + 60 * 60e3);
  assert.ok(again, 'stale after 15 minutes');
  again();
  const third = U.takeLock(home, now);
  assert.ok(third, "free again after release");
  third();
});

test('autoUpdate: installs a newer exe once, respects the switches, never throws', async () => {
  publish('0.4.0');
  const home = tmp();
  const exe = path.join(home, 'orc-bin');
  fs.writeFileSync(exe, 'old');
  const base = opts({ home, exe, kind: 'binary', current: '0.1.0' });

  const off = await U.autoUpdate({ ...base, cfg: { autoUpdates: false } });
  assert.deepEqual([off.status, off.from, off.to], ['available', '0.1.0', '0.4.0']);
  assert.equal(U.updateNotice(off), 'Update available v0.1.0 → v0.4.0 · orc update');
  assert.equal(fs.readFileSync(exe, 'utf8'), 'old');

  process.env.DISABLE_AUTOUPDATER = '1';
  assert.equal((await U.autoUpdate(base)).status, 'available');
  delete process.env.DISABLE_AUTOUPDATER;

  assert.equal((await U.autoUpdate({ ...base, kind: 'git' })).status, 'available', 'git checkouts are only told');

  const release = U.takeLock(home);
  assert.equal((await U.autoUpdate(base)).status, 'available', 'another window holds the lock');
  release();

  if (U.binaryAssetName()) {
    const r = await U.autoUpdate(base);
    assert.deepEqual([r.status, r.from, r.to], ['updated', '0.1.0', '0.4.0']);
    assert.equal(U.updateNotice(r), '✓ Updated to v0.4.0 · restart orc to use it');
    assert.equal(fs.readFileSync(exe, 'utf8'), state.files[U.binaryAssetName()].toString());
    assert.equal((await U.autoUpdate(base)).status, 'available', 'no second attempt for the same version today');
  }
  assert.equal((await U.autoUpdate({ ...base, current: '0.4.0' })).status, 'none');
  assert.equal(U.updateNotice({ status: 'none' }), '');

  state.status = 500;
  const f = await U.autoUpdate({ ...base, home: tmp(), current: '0.1.0' });
  state.status = 200;
  assert.equal(f.status, 'none', 'no known release, nothing to do');
});

test('autoUpdate: a failed download resolves "failed"', async () => {
  if (!U.binaryAssetName()) return;
  publish('0.5.0');
  state.badSum = true;
  const home = tmp();
  const r = await U.autoUpdate(opts({ home, exe: path.join(home, 'orc-bin'), kind: 'binary', current: '0.1.0' }));
  state.badSum = false;
  assert.equal(r.status, 'failed');
  assert.match(r.error, /checksum/);
});

test('nextVersion: package version first, then the next free patch', () => {
  assert.equal(nextVersion('0.1.0', []), '0.1.0');
  assert.equal(nextVersion('0.1.0', ['v0.0.9']), '0.1.0');
  assert.equal(nextVersion('0.1.0', ['v0.1.0']), '0.1.1');
  assert.equal(nextVersion('0.1.0', ['v0.1.0', 'v0.1.1', 'v0.1.7', 'v0.2.0', 'v1.0.0']), '0.1.8');
  assert.equal(nextVersion('0.2.0', ['v0.1.0', 'v0.1.5']), '0.2.0');
  assert.equal(nextVersion('0.2.0', ['v0.2.0', 'v0.2.1-rc.1']), '0.2.1');
  assert.throws(() => nextVersion('1.0', []));
});
