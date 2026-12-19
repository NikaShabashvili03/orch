#!/usr/bin/env node
// Local releases: build on this machine and publish a GitHub release; no CI involved.
//   node scripts/release.mjs              test, build, push main, push the tag, publish (all now)
//   node scripts/release.mjs --dry-run    build the working tree and print the plan; nothing is pushed or uploaded
//   node scripts/release.mjs --pre-push <remote> <url>
//        the .githooks/pre-push hook (refs on stdin): pushing main tests and builds the commit,
//        then starts "--publish-after-push <sha>" in the background (log: dist/release.log)
//   node scripts/release.mjs --publish-after-push <sha> [--remote origin]
//        waits until the remote has <sha>, pushes tag vX, creates the release, uploads the assets
// Options: --force (release even if the skip rules say no), --no-test, --remote <name>.
// No release when ORC_NO_RELEASE=1, the commit message has "[skip release]", or only *.md files
// changed since the last release tag.
// GitHub token: ORC_GITHUB_TOKEN, GITHUB_TOKEN, GH_TOKEN, else `git credential fill` for github.com
// (Git Credential Manager). It is never printed and only sent to api.github.com / uploads.github.com.
// Tests: ORC_RELEASE_API / ORC_RELEASE_UPLOADS (fake servers; then only env tokens are used),
// ORC_RELEASE_REPO (owner/repo), ORC_RELEASE_TARGETS (e.g. win-x64), ORC_RELEASE_NO_VSIX=1.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nextVersion } from './next-version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, 'release');
const PLAN = path.join(OUT, 'release.json');
const LOG = path.join(DIST, 'release.log');
const LOCK = path.join(DIST, 'release.lock');
const LOCK_STALE = 45 * 60 * 1000;
const UA = 'orc-cli-release';
const win = process.platform === 'win32';
const ZERO = /^0+$/;

// ---- small helpers -------------------------------------------------------------------------------
const say = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
class Stop extends Error {}
const stop = (m) => { throw new Stop(m); };

function git(args, { allowFail = false, input } = {}) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', input, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.status !== 0 && !allowFail) stop(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout || '').trim()}`);
  return r.status === 0 ? (r.stdout || '').trim() : null;
}

const cmp = (a, b) => {
  const p = (v) => v.replace(/^v/, '').split('.').map(Number);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
};

// "<sha>\trefs/tags/v1.2.3" lines (annotated tags also have "^{}" lines with the commit) -> Map
export function parseLsRemoteTags(text) {
  const map = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^([0-9a-f]{40})\s+refs\/tags\/(v\d+\.\d+\.\d+)(\^\{\})?$/);
    if (m && (m[3] || !map.has(m[2]))) map.set(m[2], m[1]);
  }
  return map;
}

export function lastTag(tags) {
  return [...tags.keys()].sort(cmp).at(-1) || null;
}

function remoteTags(remote) {
  const out = git(['ls-remote', '--tags', remote], { allowFail: true });
  if (out !== null) return parseLsRemoteTags(out);
  say(`warning: cannot list the tags of ${remote}; using local tags`);
  const map = new Map();
  for (const t of (git(['tag', '-l', 'v*'], { allowFail: true }) || '').split(/\r?\n/).filter(Boolean)) {
    map.set(t, git(['rev-list', '-n', '1', t], { allowFail: true }));
  }
  return map;
}

// owner/repo from a GitHub remote URL (https or ssh), or null.
export function repoSlug(url) {
  const m = String(url || '').match(/github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

function slugFor(remote) {
  const s = process.env.ORC_RELEASE_REPO || repoSlug(git(['remote', 'get-url', remote], { allowFail: true }));
  if (!s) stop(`${remote} is not a GitHub remote (set ORC_RELEASE_REPO=owner/repo)`);
  return s;
}

// Why this commit should not be released, or null.
export function skipReason(sha, tags, { env = process.env, message, changed } = {}) {
  if (env.ORC_NO_RELEASE && !/^(0|false|no)$/i.test(env.ORC_NO_RELEASE)) return 'ORC_NO_RELEASE is set';
  const msg = message ?? git(['log', '-1', '--format=%B', sha], { allowFail: true }) ?? '';
  if (/\[skip release\]/i.test(msg)) return 'the commit message says [skip release]';
  const last = lastTag(tags);
  if (!last) return null;
  if (tags.get(last) === sha) return `this commit is already released as ${last}`;
  let files = changed;
  if (files === undefined) {
    const have = git(['cat-file', '-e', `${tags.get(last)}^{commit}`], { allowFail: true }) !== null;
    if (!have) return null; // cannot compare: release
    files = (git(['diff', '--name-only', tags.get(last), sha], { allowFail: true }) || '').split(/\r?\n/).filter(Boolean);
  }
  if (!files.length) return `nothing changed since ${last}`;
  if (files.every((f) => /\.md$/i.test(f))) return `only *.md files changed since ${last}`;
  return null;
}

// ---- GitHub API ------------------------------------------------------------------------------------
const API = () => (process.env.ORC_RELEASE_API || 'https://api.github.com').replace(/\/+$/, '');
const UPLOADS = () => (process.env.ORC_RELEASE_UPLOADS || 'https://uploads.github.com').replace(/\/+$/, '');
const testing = () => !!(process.env.ORC_RELEASE_API || process.env.ORC_RELEASE_UPLOADS);

// The only hosts that ever see the token.
export function tokenHosts() {
  return new Set([new URL(API()).host, new URL(UPLOADS()).host]);
}

// {token, source}. With a fake API (tests) only an environment token is used, so a real
// credential never reaches a test server.
export function findToken() {
  for (const k of ['ORC_GITHUB_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) {
    if (process.env[k]) return { token: process.env[k].trim(), source: k };
  }
  if (testing()) return { token: null, source: 'none (fake API: only ORC_GITHUB_TOKEN, GITHUB_TOKEN, GH_TOKEN are used)' };
  const r = spawnSync('git', ['credential', 'fill'], {
    cwd: ROOT, input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8', windowsHide: true, timeout: 60000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  });
  const m = r.status === 0 && (r.stdout || '').match(/^password=(.+)$/m);
  return m ? { token: m[1].trim(), source: 'git credential (Git Credential Manager)' } : { token: null, source: 'none' };
}

export function client(token) {
  const hosts = tokenHosts();
  return async function call(method, url, { json, body, headers = {}, ok = [200, 201] } = {}) {
    const u = new URL(url);
    const h = { 'User-Agent': UA, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...headers };
    if (!hosts.has(u.host)) stop(`refusing to send the GitHub token to ${u.host}`);
    if (token) h.Authorization = `Bearer ${token}`;
    if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    const res = await fetch(u, { method, headers: h, body, redirect: 'error', signal: AbortSignal.timeout(10 * 60 * 1000) });
    const text = await res.text();
    if (!ok.includes(res.status)) {
      let msg = text.slice(0, 300);
      try { msg = JSON.parse(text).message || msg; } catch { /* not json */ }
      const hint = res.status === 401 ? ' (token rejected)' : res.status === 404 ? ' (no access: is the token allowed to write to this repository?)' : '';
      stop(`GitHub ${method} ${u.pathname}: ${res.status} ${msg}${hint}`);
    }
    return text ? JSON.parse(text) : null;
  };
}

function installNotes(slug, version) {
  return [
    '## Install',
    '',
    'Windows (PowerShell):',
    '```powershell',
    `irm https://github.com/${slug}/releases/latest/download/install.ps1 | iex`,
    '```',
    'Linux / macOS:',
    '```sh',
    `curl -fsSL https://github.com/${slug}/releases/latest/download/install.sh | sh`,
    '```',
    `npm (Node 20+): \`npm i -g https://github.com/${slug}/releases/download/v${version}/orc-cli-${version}.tgz\``,
    '',
    'Already installed? `orc update` (orc also updates itself in the background).',
    'macOS has no standalone binary yet: install.sh installs the npm package there (needs Node 20+).',
    '',
  ].join('\n');
}

function gitLogNotes(prev, sha) {
  const range = prev ? `${prev}..${sha}` : sha;
  const lines = git(['log', '--no-merges', '--format=- %s (%h)', range, '-n', '50'], { allowFail: true }) || '';
  return `## What's changed\n\n${lines || '- first release'}\n`;
}

// ---- build ---------------------------------------------------------------------------------------------
function targets() {
  if (process.env.ORC_RELEASE_TARGETS) return process.env.ORC_RELEASE_TARGETS;
  // Windows and Linux executables can be made anywhere; macOS ones need codesign (a Mac).
  const t = ['win-x64', 'linux-x64'];
  if (process.platform === 'darwin') t.push(process.arch === 'arm64' ? 'macos-arm64' : 'macos-x64');
  return t.join(',');
}

function runNode(args, cwd) {
  const r = spawnSync(process.execPath, args, {
    cwd, stdio: 'inherit', windowsHide: true,
    env: { ...process.env, ORC_BUILD_TOOLS: process.env.ORC_BUILD_TOOLS || path.join(ROOT, 'node_modules', '.orc-build') },
  });
  if (r.status !== 0) stop(`node ${args.join(' ')} exited ${r.status}`);
}

// Build `sha` (a clean checkout of exactly that commit) or the working tree (sha = null).
function build(version, sha) {
  fs.rmSync(OUT, { recursive: true, force: true });
  let src = ROOT;
  let wt = null;
  if (sha) {
    wt = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-release-'));
    fs.rmSync(wt, { recursive: true, force: true });
    git(['worktree', 'add', '--detach', '--force', wt, sha]);
    src = wt;
  }
  const t0 = Date.now();
  try {
    const args = [path.join(src, 'scripts', 'build.mjs'), '--sea', '--target', targets(), '--version', version, '--out', OUT];
    if (!process.env.ORC_RELEASE_NO_VSIX) args.push('--vsix');
    say(`building v${version} from ${sha ? `commit ${sha.slice(0, 9)}` : 'the working tree'} (${targets()})`);
    runNode(args, src);
  } finally {
    if (wt) {
      git(['worktree', 'remove', '--force', wt], { allowFail: true });
      fs.rmSync(wt, { recursive: true, force: true });
      git(['worktree', 'prune'], { allowFail: true });
    }
  }
  const files = fs.readdirSync(OUT).filter((f) => /^(orc-.+|install\.(ps1|sh)|SHA256SUMS)$/.test(f) && fs.statSync(path.join(OUT, f)).isFile()).sort();
  if (!files.includes('SHA256SUMS') || !files.some((f) => f.endsWith('.tgz'))) stop('the build did not produce the npm package and SHA256SUMS');
  say(`built in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  return files;
}

function runTests() {
  say('npm test');
  const r = spawnSync(win ? 'npm.cmd' : 'npm', ['test'], { cwd: ROOT, stdio: 'inherit', shell: win, windowsHide: true });
  if (r.status !== 0) stop('npm test failed');
}

// ---- the lock (one release at a time) ----------------------------------------------------------------
function takeLock(sha) {
  fs.mkdirSync(DIST, { recursive: true });
  try {
    const held = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
    if (Date.now() - held.at < LOCK_STALE) return false;
  } catch { /* free */ }
  fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, sha, at: Date.now() }));
  return true;
}
const dropLock = () => fs.rmSync(LOCK, { force: true });

// ---- publish -------------------------------------------------------------------------------------------------
async function waitForRemote(remote, sha, ms = 120000) {
  const t0 = Date.now();
  for (;;) {
    const out = git(['ls-remote', remote, 'refs/heads/main'], { allowFail: true }) || '';
    if (out.split(/\s+/)[0] === sha) return;
    if (Date.now() - t0 > ms) stop(`${remote} main is not at ${sha.slice(0, 9)} after ${ms / 1000}s (was the push rejected?)`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

async function publish(plan) {
  const { version, sha, remote } = plan;
  const tag = `v${version}`;
  const slug = slugFor(remote);
  const { token, source } = findToken();
  if (!token) stop('no GitHub token: set GITHUB_TOKEN, or sign in to github.com with git once (Git Credential Manager)');
  say(`token: ${source}`);
  const call = client(token);
  const base = `${API()}/repos/${slug}`;

  // The tag: create it at the released commit and push it without hooks (no second release).
  const tags = remoteTags(remote);
  if (tags.has(tag) && tags.get(tag) !== sha) stop(`${tag} already exists on ${remote} at another commit`);
  if (!tags.has(tag)) {
    const local = git(['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`], { allowFail: true });
    if (local && local !== sha) stop(`local tag ${tag} points at another commit`);
    if (!local) git(['tag', tag, sha]);
    say(`pushing tag ${tag}`);
    git(['push', '--no-verify', remote, `refs/tags/${tag}`]);
  }

  // A draft first, published once every asset is uploaded, so "latest" never lacks files.
  const prev = lastTag(new Map([...tags].filter(([t]) => t !== tag && cmp(t, tag) < 0)));
  let release = (await call('GET', `${base}/releases?per_page=50`)).find((r) => r.tag_name === tag) || null;
  if (release && !release.draft) say(`${tag} is already published; uploading missing assets only`);
  if (!release) {
    let notes;
    try {
      notes = (await call('POST', `${base}/releases/generate-notes`, { json: { tag_name: tag, target_commitish: sha, ...(prev ? { previous_tag_name: prev } : {}) } })).body;
    } catch (e) {
      say(`generated notes unavailable (${e.message}); using git log`);
      notes = gitLogNotes(prev, sha);
    }
    release = await call('POST', `${base}/releases`, { json: { tag_name: tag, target_commitish: sha, name: `orc ${tag}`, body: `${installNotes(slug, version)}\n${notes}`, draft: true }, ok: [201] });
    say(`draft release ${tag} created`);
  }
  const uploadBase = String(release.upload_url).replace(/\{.*$/, '');
  if (new URL(uploadBase).host !== new URL(UPLOADS()).host) stop(`unexpected upload host ${new URL(uploadBase).host}`);
  for (const name of plan.files) {
    const file = path.join(OUT, name);
    const old = (release.assets || []).find((a) => a.name === name);
    if (old) await call('DELETE', `${base}/releases/assets/${old.id}`, { ok: [204] });
    const buf = fs.readFileSync(file);
    say(`uploading ${name} (${(buf.length / 1048576).toFixed(1)} MB)`);
    await call('POST', `${uploadBase}?name=${encodeURIComponent(name)}`, { body: buf, headers: { 'Content-Type': 'application/octet-stream' }, ok: [201] });
  }
  const done = await call('PATCH', `${base}/releases/${release.id}`, { json: { draft: false, make_latest: 'true' } });
  say(`published ${done.html_url || tag}`);
  return done;
}

async function toast(title, body) {
  if (process.env.ORC_RELEASE_NO_TOAST) return;
  try {
    const { notify } = await import(pathToFileURL(path.join(ROOT, 'src', 'notify.js')).href);
    notify({ title, body, sound: true });
  } catch { /* no notifier */ }
}

// ---- modes ---------------------------------------------------------------------------------------------
async function dryRun(remote) {
  const sha = git(['rev-parse', 'HEAD']);
  const dirty = git(['status', '--porcelain', '--untracked-files=no']);
  const tags = remoteTags(remote);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = nextVersion(pkg.version, [...tags.keys()]);
  const why = skipReason(sha, tags);
  let slug;
  try { slug = slugFor(remote); } catch (e) { slug = `? (${e.message})`; }
  const tok = findToken();
  const files = build(version, null);
  console.log(`
Plan (dry run: nothing is pushed or uploaded)
  repository   ${slug}
  commit       ${sha}${dirty ? '  (working tree has uncommitted changes; a real release builds the commit)' : ''}
  last tag     ${lastTag(tags) || 'none'}
  version      v${version}
  release?     ${why ? `no: ${why}` : 'yes'}
  token        ${tok.token ? `found (${tok.source}; not shown)` : `missing: ${tok.source}`}
  steps        git push ${remote} main  ->  git push --no-verify ${remote} refs/tags/v${version}
               -> POST ${API()}/repos/${slug}/releases (draft, generated notes + install lines)
               -> upload ${files.length} assets to ${UPLOADS()} -> publish as latest
  assets (${path.relative(ROOT, OUT)}):`);
  for (const f of files) console.log(`    ${f.padEnd(28)} ${(fs.statSync(path.join(OUT, f)).size / 1048576).toFixed(1).padStart(7)} MB`);
}

function writePlan(plan) {
  fs.writeFileSync(PLAN, JSON.stringify(plan, null, 2));
}

async function full(remote, { force, test }) {
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') stop(`releases come from main (you are on ${branch})`);
  const sha = git(['rev-parse', 'HEAD']);
  const tags = remoteTags(remote);
  const why = skipReason(sha, tags);
  if (why && !force) { say(`no release: ${why} (use --force to release anyway)`); return; }
  if (!takeLock(sha)) stop('another release is in progress (dist/release.lock)');
  try {
    if (test) runTests();
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const version = nextVersion(pkg.version, [...tags.keys()]);
    const files = build(version, sha);
    const plan = { version, sha, remote, files, builtAt: new Date().toISOString() };
    writePlan(plan);
    say(`pushing main to ${remote}`);
    git(['push', '--no-verify', remote, `${sha}:refs/heads/main`]);
    await waitForRemote(remote, sha);
    await publish(plan);
    await toast(`orc v${version} released`, `${files.length} files uploaded`);
  } finally {
    dropLock();
  }
}

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

async function prePush(remote, { force, test }) {
  // "<local ref> <local sha> <remote ref> <remote sha>" per line; only a push of main releases.
  const line = readStdin().split(/\r?\n/).map((l) => l.trim().split(/\s+/)).find((p) => p[2] === 'refs/heads/main' && p[1] && !ZERO.test(p[1]));
  if (!line) return;
  const sha = line[1];
  const tags = remoteTags(remote);
  const why = skipReason(sha, tags);
  if (why && !force) { console.log(`orc: no release for this push (${why})`); return; }
  if (!takeLock(sha)) { console.log('orc: a release is still being published (dist/release.lock); this push is not released. Later: npm run release'); return; }
  try {
    if (test) runTests();
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const version = nextVersion(pkg.version, [...tags.keys()]);
    const files = build(version, sha);
    writePlan({ version, sha, remote, files, builtAt: new Date().toISOString() });
    const log = fs.openSync(LOG, 'a');
    fs.writeSync(log, `\n==== ${new Date().toISOString()} v${version} ${sha}\n`);
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--publish-after-push', sha, '--remote', remote], {
      cwd: ROOT, detached: true, windowsHide: true, stdio: ['ignore', log, log], env: process.env,
    });
    child.unref();
    fs.closeSync(log);
    console.log(`orc: v${version} built; it is published once this push lands (log: ${path.relative(ROOT, LOG)})`);
  } catch (e) {
    dropLock();
    throw e;
  }
}

async function publishAfterPush(sha, remote) {
  let plan;
  try {
    plan = JSON.parse(fs.readFileSync(PLAN, 'utf8'));
    if (plan.sha !== sha) stop(`dist/release/release.json is for ${plan.sha.slice(0, 9)}, not ${sha.slice(0, 9)}`);
    say(`waiting for ${remote} to have ${sha.slice(0, 9)}`);
    await waitForRemote(remote, sha);
    await publish({ ...plan, remote });
    await toast(`orc v${plan.version} released`, `${plan.files.length} files uploaded to GitHub`);
  } catch (e) {
    say(`release failed: ${e.message}`);
    await toast('orc release failed', 'see dist/release.log');
    process.exitCode = 1;
  } finally {
    dropLock();
  }
}

async function main() {
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean' },
      'pre-push': { type: 'boolean' },
      'publish-after-push': { type: 'string' },
      remote: { type: 'string' },
      force: { type: 'boolean' },
      'no-test': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (o.help) {
    const text = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1);
    console.log(text.slice(0, text.findIndex((l) => !l.startsWith('//'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    return;
  }
  const remote = o.remote || (o['pre-push'] && positionals[0]) || 'origin';
  const flags = { force: !!o.force, test: !o['no-test'] };
  try {
    if (o['publish-after-push']) return await publishAfterPush(o['publish-after-push'], remote);
    if (o['pre-push']) return await prePush(remote, flags);
    if (o['dry-run']) return await dryRun(remote);
    return await full(remote, flags);
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    if (o['pre-push']) console.error(`\norc: push blocked: ${e.message}\n     Fix it, or push without a release: ORC_NO_RELEASE=1 git push (or git push --no-verify)\n`);
    else console.error(`release: ${e.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) main();
