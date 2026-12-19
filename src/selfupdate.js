// orc update and doctor --fix: where orc lives, how to update it, and the fixable problems.
// Updates come from GitHub releases (standalone executables, the npm tarball) or, for a git
// checkout, from git pull. The update check sends only a User-Agent ("orc-cli") and, when one is
// configured, a GitHub token; never anything about the user or the project.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sh, which } from './proc.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const REPO = 'NikaShabashvili03/orch';
const API = 'https://api.github.com';
const UA = 'orc-cli';
const DAY = 24 * 60 * 60 * 1000;

// The build (scripts/build.mjs) sets globalThis.__ORC_BUILD__ = {version, sea, bundled} in bundles.
const BUILD = () => globalThis.__ORC_BUILD__ || null;

// True inside a standalone executable (Node single executable application).
export function isSea() {
  if (BUILD()?.sea) return true;
  try { return !!process.getBuiltinModule?.('node:sea')?.isSea?.(); } catch { return false; }
}

export function orcVersion() {
  if (BUILD()?.version) return BUILD().version;
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return '0.0.0'; }
}

export function orcInfo() {
  const version = orcVersion();
  // linked: the global "orc" shim points (through a symlink) back into this folder.
  let linked = false;
  if (!isSea()) {
    try {
      const bin = which('orc');
      const m = bin && fs.readFileSync(bin, 'utf8').match(/"%dp0%\\([^"]*?bin\\orc\.js)"/i);
      const target = m ? path.join(path.dirname(bin), m[1]) : bin;
      const real = fs.realpathSync(target);
      linked = real.toLowerCase().startsWith(ROOT.toLowerCase()) && real.toLowerCase() !== target.toLowerCase();
    } catch { /* not linked */ }
  }
  const root = isSea() ? path.dirname(process.execPath) : ROOT;
  return { version, root, linked, gitRepo: !isSea() && fs.existsSync(path.join(ROOT, '.git')), kind: installKind() };
}

// How this copy of orc was installed: 'binary' (standalone exe), 'git' (a checkout),
// 'npm' (npm i -g), 'linked' (npm link of a folder without git) or 'folder'.
export function installKind() {
  if (isSea()) return 'binary';
  if (fs.existsSync(path.join(ROOT, '.git'))) return 'git';
  if (/[\\/]node_modules[\\/]orc-cli$/i.test(ROOT)) return 'npm';
  return 'folder';
}

// ---- versions --------------------------------------------------------------------------------

function parseVersion(v) {
  const m = String(v || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  return m ? { nums: [+m[1], +m[2], +m[3]], pre: m[4] || '' } : null;
}

// -1, 0 or 1, like a sort comparator; "v" prefixes are ignored; 1.2.3-rc.1 < 1.2.3.
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1;
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  const pa = x.pre.split('.');
  const pb = y.pre.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = /^\d+$/.test(pa[i]);
    const nb = /^\d+$/.test(pb[i]);
    if (na && nb && +pa[i] !== +pb[i]) return +pa[i] < +pb[i] ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

// ---- release assets --------------------------------------------------------------------------

// The standalone executable published for a platform, or null (then the npm tarball is used).
export function binaryAssetName(platform = process.platform, arch = process.arch) {
  const names = {
    'win32-x64': 'orc-win-x64.exe',
    'linux-x64': 'orc-linux-x64',
    'darwin-arm64': 'orc-macos-arm64',
    'darwin-x64': 'orc-macos-x64',
  };
  return names[`${platform}-${arch}`] || null;
}

// The asset to install for an install kind: {asset, type: 'binary'|'npm'} or null.
export function pickAsset(release, { kind = installKind(), platform = process.platform, arch = process.arch } = {}) {
  const assets = release?.assets || [];
  if (kind === 'binary') {
    const name = binaryAssetName(platform, arch);
    const a = name && assets.find((x) => x.name === name);
    return a ? { asset: a, type: 'binary' } : null;
  }
  const tgz = assets.find((x) => /^orc-cli-.*\.tgz$/.test(x.name)) || assets.find((x) => /\.tgz$/.test(x.name));
  return tgz ? { asset: tgz, type: 'npm' } : null;
}

// "<sha256>  <name>" lines (sha256sum format) -> Map(name -> hash)
export function parseSums(text) {
  const map = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (m) map.set(m[2].trim(), m[1].toLowerCase());
  }
  return map;
}

// ---- GitHub ----------------------------------------------------------------------------------

// A token for a private repository: ORC_GITHUB_TOKEN, GITHUB_TOKEN, GH_TOKEN, or `gh auth token`.
// The token is sent only to the GitHub API host and is never printed.
export function githubToken({ gh = true } = {}) {
  const env = process.env.ORC_GITHUB_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (env) return env.trim();
  if (!gh || !which('gh')) return null;
  try {
    const r = spawnSync('gh', ['auth', 'token'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    const t = r.status === 0 ? r.stdout.trim() : '';
    return t || null;
  } catch { return null; }
}

const settings = (o = {}) => ({
  api: (o.api || process.env.ORC_UPDATE_API || API).replace(/\/+$/, ''),
  repo: o.repo || process.env.ORC_UPDATE_REPO || REPO,
});

function headers(token, accept = 'application/vnd.github+json') {
  const h = { 'User-Agent': UA, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

export function accessHint(repo, token) {
  return token
    ? `No release found for ${repo}: it has no published release yet, or the token cannot read it.`
    : `Cannot read releases of ${repo}. The repository is private (or has no release yet): set GITHUB_TOKEN to a token that can read it, sign in with "gh auth login", or make the repository public.`;
}

// The latest published release: {tag, version, url, assets, html_url}. Throws with a clear message.
export async function latestRelease({ api, repo, token, timeoutMs = 10000 } = {}) {
  const s = settings({ api, repo });
  let res;
  try {
    res = await fetch(`${s.api}/repos/${s.repo}/releases/latest`, { headers: headers(token), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`cannot reach GitHub (${e.name === 'TimeoutError' ? 'timeout' : e.message})`);
  }
  if (res.status === 404) { const e = new Error(accessHint(s.repo, token)); e.code = 'not-found'; throw e; }
  if (res.status === 401) { const e = new Error('GitHub rejected the token (401): check GITHUB_TOKEN or run "gh auth login" again.'); e.code = 'auth'; throw e; }
  if (res.status === 403 || res.status === 429) { const e = new Error(`GitHub rate limit or access refused (${res.status}); try again later or set GITHUB_TOKEN.`); e.code = 'rate'; throw e; }
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const j = await res.json();
  return { tag: j.tag_name, version: String(j.tag_name || '').replace(/^v/i, ''), url: j.html_url, assets: j.assets || [] };
}

// Asset bytes. Through the API (works for private repositories with a token); the redirect to
// the storage host drops the Authorization header (fetch removes it on cross-origin redirects).
export async function downloadAsset(asset, { token, timeoutMs = 600000 } = {}) {
  const url = asset.url || asset.browser_download_url;
  const res = await fetch(url, { headers: headers(token, 'application/octet-stream'), redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`download of ${asset.name} failed (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// Check bytes against SHA256SUMS in the release, or the digest GitHub keeps for the asset.
async function verified(release, asset, buf, opts) {
  const got = sha256(buf);
  const sumsAsset = release.assets.find((x) => x.name === 'SHA256SUMS');
  let want = null;
  if (sumsAsset) want = parseSums((await downloadAsset(sumsAsset, opts)).toString('utf8')).get(asset.name) || null;
  if (!want && /^sha256:/i.test(asset.digest || '')) want = asset.digest.slice(7).toLowerCase();
  if (!want) throw new Error(`no checksum published for ${asset.name}; not installing it`);
  if (want !== got) throw new Error(`checksum mismatch for ${asset.name}; not installing it`);
  return true;
}

// ---- the daily check -------------------------------------------------------------------------

const orcHome = () => process.env.ORC_HOME || path.join(os.homedir(), '.orc');

// {current, latest, newer, url} (plus error / cached / disabled). At most one request a day,
// cached in <ORC_HOME or ~/.orc>/update-check.json; short timeout; never throws.
export async function checkForUpdate({ force = false, current = orcVersion(), home = orcHome(), api, repo, token, timeoutMs = 2500, now = Date.now() } = {}) {
  const out = (latest, url, extra = {}) => ({ current, latest: latest || null, newer: !!latest && compareVersions(latest, current) > 0, url: url || null, ...extra });
  try {
    if (!force && (process.env.ORC_NO_UPDATE_CHECK || process.env.CI)) return out(null, null, { disabled: true });
    const file = path.join(home, 'update-check.json');
    let cache = null;
    try { cache = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
    const s = settings({ api, repo });
    if (!force && cache && cache.repo === s.repo && now - (cache.checkedAt || 0) < DAY && now >= (cache.checkedAt || 0)) {
      return out(cache.latest, cache.url, { cached: true, ...(cache.error ? { error: cache.error } : {}) });
    }
    let rec;
    try {
      const tok = token !== undefined ? token : githubToken();
      const r = await latestRelease({ api, repo, token: tok, timeoutMs });
      rec = { checkedAt: now, repo: s.repo, latest: r.version, url: r.url };
    } catch (e) {
      // Keep the last known release; remember the failure so the next try waits a day too.
      rec = { checkedAt: now, repo: s.repo, latest: cache?.latest || null, url: cache?.url || null, error: e.message };
    }
    try { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(file, JSON.stringify(rec, null, 2)); } catch { /* read-only home */ }
    return out(rec.latest, rec.url, rec.error ? { error: rec.error } : {});
  } catch (e) {
    return out(null, null, { error: e.message });
  }
}

// The lines to show. updated: "✓ Updated to v0.1.3 · restart orc to use it";
// available: "Update available v0.1.0 → v0.1.3 · orc update". Accepts a checkForUpdate() or an
// autoUpdate() result; '' when there is nothing to say.
export function updateNotice(r) {
  if (!r) return '';
  if (r.status === 'updated') return `✓ Updated to v${r.to} · restart orc to use it`;
  const from = r.from || r.current;
  const to = r.to || r.latest;
  if (r.status === 'available' || (r.status === undefined && r.newer)) return `Update available v${from} → v${to} · orc update`;
  return '';
}

// ---- replacing the running executable --------------------------------------------------------

// Write the new executable next to the old one, then swap. Windows cannot overwrite a running
// exe but can rename it, so the running one becomes <exe>.old (removed on a later start).
export function replaceFile(target, buf, { platform = process.platform } = {}) {
  const tmp = `${target}.new`;
  fs.writeFileSync(tmp, buf, { mode: 0o755 });
  if (platform !== 'win32') { fs.chmodSync(tmp, 0o755); fs.renameSync(tmp, target); return { target }; }
  let old = `${target}.old`;
  try { fs.rmSync(old, { force: true }); } catch { old = `${target}.old-${Date.now()}`; }
  try { fs.renameSync(target, old); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  try { fs.renameSync(tmp, target); } catch (e) { fs.renameSync(old, target); throw e; }
  return { target, old };
}

// ---- one update at a time --------------------------------------------------------------------

const LOCK_STALE = 15 * 60 * 1000;

// An exclusive lock file in ORC_HOME, so two orc windows never install at once. Returns a
// release function, or null when another orc holds a fresh lock.
export function takeLock(home = orcHome(), now = Date.now()) {
  const file = path.join(home, 'update.lock');
  fs.mkdirSync(home, { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now }));
      fs.closeSync(fd);
      return () => { try { fs.rmSync(file, { force: true }); } catch { /* gone */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') return null;
      let at = 0;
      try { at = JSON.parse(fs.readFileSync(file, 'utf8')).at || 0; } catch { /* half written */ }
      if (now - at < LOCK_STALE) return null;
      try { fs.rmSync(file, { force: true }); } catch { return null; }
    }
  }
  return null;
}

// ---- installing a release --------------------------------------------------------------------

const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

// Download, verify and install one release asset. npm installs run in the foreground (orc update)
// or detached and quiet with output in <home>/update.log (auto-update).
async function install(rel, pick, { token, exe, log, signal, detached = false, home = orcHome() }) {
  log(`Downloading v${rel.version}${pick.asset.size ? ` (${mb(pick.asset.size)})` : ''}…`);
  const buf = await downloadAsset(pick.asset, { token });
  await verified(rel, pick.asset, buf, { token });
  if (pick.type === 'binary') {
    replaceFile(exe, buf);
    log(`Installed v${rel.version}`);
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-update-'));
  const file = path.join(dir, pick.asset.name);
  fs.writeFileSync(file, buf);
  if (detached) {
    fs.mkdirSync(home, { recursive: true });
    const out = fs.openSync(path.join(home, 'update.log'), 'a');
    const child = spawn(`npm i -g "${file}"`, { shell: true, detached: true, windowsHide: true, stdio: ['ignore', out, out] });
    child.on('error', () => {});
    child.unref();
    fs.closeSync(out);
    log(`Installing v${rel.version} with npm in the background`);
    return;
  }
  log(`Installing v${rel.version} with npm…`);
  const r = await sh(`npm i -g "${file}"`, { timeoutMs: 600000, signal });
  fs.rmSync(dir, { recursive: true, force: true });
  if (r.code !== 0) throw new Error(`npm i -g failed:\n${r.out.slice(-1500)}`);
  log(`Installed v${rel.version}`);
}

// ---- orc update ------------------------------------------------------------------------------

const result = (o) => ({ ok: !['pull-failed', 'tests-failed', 'failed', 'no-access', 'no-asset', 'busy'].includes(o.reason), ...o });

async function gitUpdate(info, { log, signal }) {
  const pull = await sh('git pull --ff-only', { cwd: ROOT, timeoutMs: 120000, signal });
  log(pull.out.trim());
  if (pull.code !== 0) return result({ updated: false, reason: 'pull-failed', message: pull.out.trim(), info });
  if (/Already up to date/i.test(pull.out)) return result({ updated: false, reason: 'current', message: 'orc is up to date', info });
  const test = await sh('npm test', { cwd: ROOT, timeoutMs: 600000, signal });
  return result({
    updated: true, tested: test.code === 0, reason: test.code === 0 ? 'ok' : 'tests-failed',
    message: test.code === 0 ? 'orc updated, tests pass' : `orc updated but tests fail:\n${test.out.slice(-1500)}`, info,
  });
}

function folderHint(info, rel) {
  return info.linked
    ? `orc v${rel.version} is out. orc is linked from ${info.root} (no git): replace that folder with the newer copy, then run: npm link`
    : `orc v${rel.version} is out (${rel.url}). This copy is a plain folder: install a release with the installer in the README, or use git.`;
}

// The manual, foreground update (orc update, /update). Progress goes to log:
// "Checking for updates…", "Downloading v0.1.3 (85.2 MB)…", "Installed v0.1.3".
// git checkout: git pull + npm test. Standalone exe: download and swap. npm install: npm i -g <tgz>.
// Returns {ok, updated, reason, message, info, from?, to?}; reasons: ok, current, no-git,
// pull-failed, tests-failed, no-access, no-asset, busy, failed.
export async function selfUpdate({ log = () => {}, signal, api, repo, token, kind, exe = process.execPath, home = orcHome() } = {}) {
  const info = orcInfo();
  kind ||= info.kind;
  if (kind === 'git') return gitUpdate(info, { log, signal });
  log('Checking for updates…');
  const tok = token !== undefined ? token : githubToken();
  let rel;
  try {
    rel = await latestRelease({ api, repo, token: tok });
  } catch (e) {
    log(e.message);
    return result({ updated: false, reason: e.code === 'not-found' || e.code === 'auth' ? 'no-access' : 'failed', message: e.message, info });
  }
  const from = info.version;
  const to = rel.version;
  if (compareVersions(to, from) <= 0) return result({ updated: false, reason: 'current', message: `orc v${from} is up to date`, info, from, to });
  if (kind === 'folder') {
    const how = folderHint(info, rel);
    log(how);
    return result({ updated: false, reason: 'no-git', message: how, info, from, to });
  }
  const pick = pickAsset(rel, { kind });
  if (!pick) {
    const how = `v${to} has no ${kind === 'binary' ? `executable for ${process.platform}-${process.arch}` : 'npm package'}; download it from ${rel.url}`;
    log(how);
    return result({ updated: false, reason: 'no-asset', message: how, info, from, to });
  }
  const release = takeLock(home);
  if (!release) return result({ updated: false, reason: 'busy', message: 'Another orc is installing an update right now; try again in a minute.', info, from, to });
  try {
    await install(rel, pick, { token: tok, exe, log, signal, home });
    return result({ updated: true, reason: 'ok', message: `orc updated v${from} → v${to}; restart orc to use it`, info, from, to });
  } catch (e) {
    log(e.message);
    return result({ updated: false, reason: 'failed', message: e.message, info, from, to });
  } finally {
    release();
  }
}

// ---- auto-update -----------------------------------------------------------------------------

export function autoUpdateDisabled(cfg = {}) {
  const on = (v) => !!v && !/^(0|false|no|off)$/i.test(String(v));
  return cfg.autoUpdates === false || on(process.env.DISABLE_AUTOUPDATER) || on(process.env.ORC_DISABLE_AUTOUPDATE);
}

// Called by the REPL at startup, not awaited. Uses the daily check; when a newer release exists
// and auto-updates are on, installs it the way orc was installed (exe swap, or a detached quiet
// npm i -g); a git checkout or plain folder is only told. One attempt per version a day.
// Resolves {status: 'updated'|'available'|'none'|'failed', from, to, url?, error?}; never throws.
// Show updateNotice(result) when it is not ''.
export async function autoUpdate({ log = () => {}, cfg = {}, home = orcHome(), api, repo, token, kind, exe = process.execPath, now = Date.now(), current = orcVersion() } = {}) {
  let from = current;
  let to = null;
  try {
    const c = await checkForUpdate({ home, api, repo, token, now, current });
    to = c.latest;
    if (!c.newer) return { status: 'none', from, to };
    const base = { from, to, url: c.url };
    kind ||= installKind();
    if (autoUpdateDisabled(cfg) || kind === 'git' || kind === 'folder') return { status: 'available', ...base };
    // Do not retry the same version on every start when it failed (or is still installing).
    const attemptFile = path.join(home, 'update-attempt.json');
    let attempt = null;
    try { attempt = JSON.parse(fs.readFileSync(attemptFile, 'utf8')); } catch { /* none */ }
    if (attempt && attempt.version === to && now - attempt.at < DAY && now >= attempt.at) return { status: 'available', ...base };
    const release = takeLock(home, now);
    if (!release) return { status: 'available', ...base };
    try {
      fs.writeFileSync(attemptFile, JSON.stringify({ version: to, at: now }));
      const tok = token !== undefined ? token : githubToken();
      const rel = await latestRelease({ api, repo, token: tok });
      to = rel.version;
      if (compareVersions(to, from) <= 0) return { status: 'none', from, to };
      const pick = pickAsset(rel, { kind });
      if (!pick) return { status: 'available', ...base, to };
      await install(rel, pick, { token: tok, exe, log, detached: true, home });
      return { status: 'updated', from, to, url: rel.url };
    } finally {
      release();
    }
  } catch (e) {
    return { status: 'failed', from, to, error: e.message };
  }
}

export const INSTALL = {
  gemini: 'Install agy (Antigravity CLI) from its official site, then run: agy login',
  codex: 'npm i -g @openai/codex',
  claude: 'npm i -g @anthropic-ai/claude-code',
};
export const LOGIN = { gemini: 'agy login', codex: 'codex login', claude: 'claude auth login' };

// cfg: { agents: {name: {bin, enabled}} } as orc's config. probe (optional) = {have(name), loggedIn(name)}.
// Returns [{id, problem, fix, run?}]: fix is text to show; run is a command the lead may run if the user agrees.
export function doctorFix(cfg = {}, probe = {}) {
  const out = [];
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) out.push({ id: 'node', problem: `Node ${process.versions.node} is too old (need 20+)`, fix: 'Install Node 20 or newer from https://nodejs.org' });
  if (!which('git')) out.push({ id: 'git', problem: 'git not found', fix: process.platform === 'win32' ? 'winget install --id Git.Git -e' : 'Install git with your package manager', run: process.platform === 'win32' ? 'winget install --id Git.Git -e' : null });
  for (const [name, a] of Object.entries(cfg.agents || {})) {
    if (a.enabled === false) continue;
    const have = probe.have ? probe.have(name) : which(a.bin || name);
    if (!have) {
      const cmd = INSTALL[name] || `install ${a.bin || name}`;
      out.push({ id: `install-${name}`, problem: `${name} CLI is not installed`, fix: cmd, run: /^npm /.test(cmd) ? cmd : null });
    } else if (probe.loggedIn && probe.loggedIn(name) === false) {
      out.push({ id: `login-${name}`, problem: `${name} is not logged in`, fix: LOGIN[name] || `${name} login`, run: LOGIN[name] || null });
    }
  }
  // Value is never printed.
  if (process.env.ANTHROPIC_API_KEY) {
    out.push({ id: 'api-key', problem: 'ANTHROPIC_API_KEY is set in the environment (orc ignores it for claude; a stale key breaks plain `claude`)', fix: 'Note only: remove it if unused (setx ANTHROPIC_API_KEY "" or edit your shell profile)' });
  }
  const home = orcHome();
  try {
    fs.mkdirSync(home, { recursive: true });
    const t = path.join(home, `.w${process.pid}`);
    fs.writeFileSync(t, '1');
    fs.rmSync(t);
  } catch {
    out.push({ id: 'home', problem: `${home} is not writable`, fix: `Fix the folder permissions, or set ORC_HOME to a writable folder` });
  }
  return out;
}
