#!/usr/bin/env node
// Build what a release ships, into dist/:
//   orc-cli-<v>.tgz            npm package (npm i -g <file or url>)
//   orc-<target>[.exe]         standalone executables (Node single executable applications)  --sea
//   orc-vscode-<v>.vsix        the VS Code extension, when vscode/package.json exists          --vsix
//   install.ps1, install.sh    the installers
//   SHA256SUMS                 sha256sum-format checksums of everything above
//
// node scripts/build.mjs [--version X | --next] [--sea] [--target host|win-x64,linux-x64,macos-arm64,macos-x64]
//                        [--vsix] [--no-pack] [--sums] [--out dist]
//   --next      the version the release workflow would pick (scripts/next-version.mjs)
//   --no-pack   skip the npm package and installers (CI builds executables on each OS this way)
//   --sums      only (re)write SHA256SUMS for the files already in the output folder
// The runtime stays dependency-free: esbuild and postject are installed into
// node_modules/.orc-build (gitignored) only to build, never into package.json.
import { spawnSync, execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { nextVersion } from './next-version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const win = process.platform === 'win32';
const TOOLS = process.env.ORC_BUILD_TOOLS || path.join(ROOT, 'node_modules', '.orc-build');
const TOOL_VERSIONS = { esbuild: '0.28.2', postject: '1.0.0-alpha.6' };
const VSCE = '@vscode/vsce@3';
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const { values: o } = parseArgs({
  options: {
    version: { type: 'string' },
    next: { type: 'boolean' },
    sea: { type: 'boolean' },
    target: { type: 'string', default: 'host' },
    vsix: { type: 'boolean' },
    'no-pack': { type: 'boolean' },
    sums: { type: 'boolean' },
    out: { type: 'string', default: 'dist' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (o.help) {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1).filter((l, i, a) => a.slice(0, i + 1).every((x) => x.startsWith('//'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(0);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = (o.version || (o.next ? nextVersion(pkg.version, gitTags()) : pkg.version)).replace(/^v/, '');
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(VERSION)) fail(`bad version "${VERSION}"`);
const OUT = path.resolve(ROOT, o.out);
const WORK = path.join(OUT, 'build');

function gitTags() {
  const r = spawnSync('git', ['tag', '-l', 'v*'], { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split(/\r?\n/) : [];
}
const step = (s) => console.log(`\n> ${s}`);
function fail(msg) { console.error(`build: ${msg}`); process.exit(1); }
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', windowsHide: true, ...opts });
  if (r.status !== 0) fail(`${cmd} ${args.join(' ')} exited ${r.status ?? r.error?.message}`);
  return r;
}
// npm and npx are .cmd files on Windows: run them through the shell with quoted arguments.
const q = (s) => (/^[\w@./:=,+-]+$/.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`);
function npm(bin, args, cwd) {
  execSync([bin, ...args].map(q).join(' '), { cwd, stdio: 'inherit', windowsHide: true });
}
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ---- tools --------------------------------------------------------------------------------------
function tools() {
  const req = createRequire(path.join(TOOLS, 'noop.js'));
  const have = (name) => { try { return req(`${name}/package.json`).version === TOOL_VERSIONS[name]; } catch { return false; } };
  const missing = Object.keys(TOOL_VERSIONS).filter((n) => !have(n));
  if (missing.length) {
    step(`installing build tools into ${path.relative(ROOT, TOOLS) || TOOLS}: ${missing.join(', ')}`);
    fs.mkdirSync(TOOLS, { recursive: true });
    if (!fs.existsSync(path.join(TOOLS, 'package.json'))) fs.writeFileSync(path.join(TOOLS, 'package.json'), '{"private":true}\n');
    npm('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', ...Object.entries(TOOL_VERSIONS).map(([n, v]) => `${n}@${v}`)], TOOLS);
  }
  return { esbuild: req('esbuild'), postject: req('postject') };
}

// ---- npm package ----------------------------------------------------------------------------------
function copyDir(from, to, skip = () => false) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (skip(e.name, a)) continue;
    if (e.isDirectory()) copyDir(a, b, skip);
    else fs.copyFileSync(a, b);
  }
}

function packNpm() {
  step(`npm package v${VERSION}`);
  const stage = path.join(WORK, 'pkg');
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  for (const entry of pkg.files || ['bin', 'src']) {
    const a = path.join(ROOT, entry);
    if (!fs.existsSync(a)) continue;
    if (fs.statSync(a).isDirectory()) copyDir(a, path.join(stage, entry));
    else fs.copyFileSync(a, path.join(stage, entry));
  }
  for (const f of fs.readdirSync(ROOT)) if (/^(readme|license|licence)(\.|$)/i.test(f)) fs.copyFileSync(path.join(ROOT, f), path.join(stage, f));
  const meta = { ...pkg, version: VERSION };
  delete meta.devDependencies;
  fs.writeFileSync(path.join(stage, 'package.json'), `${JSON.stringify(meta, null, 2)}\n`);
  for (const f of fs.readdirSync(OUT)) if (/^orc-cli-.+\.tgz$/.test(f)) fs.rmSync(path.join(OUT, f)); // older builds
  npm('npm', ['pack', '--pack-destination', OUT, '--loglevel=error'], stage);
  const file = path.join(OUT, `${pkg.name}-${VERSION}.tgz`);
  if (!fs.existsSync(file)) fail(`npm pack did not write ${file}`);
  return file;
}

function installers() {
  step('installers');
  for (const f of ['install.ps1', 'install.sh']) {
    let text = fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
    if (f.endsWith('.ps1')) text = text.replace(/\n/g, '\r\n');
    fs.writeFileSync(path.join(OUT, f), text, { mode: 0o755 });
  }
}

// ---- bundle ------------------------------------------------------------------------------------------
// The executable's main script must be one CommonJS file. Sources are ESM, so esbuild bundles them.
// import.meta.url does not exist in CommonJS: each file gets the URL it would have in a source
// checkout rooted at the executable's folder (so src/schedule.js still knows "its" path), and
// reads of ../package.json become the package.json text with the release version.
const PKG_READ = /\b[\w$]+\.readFileSync\(\s*new URL\(\s*(['"])\.\.\/package\.json\1\s*,\s*import\.meta\.url\s*\)\s*,\s*(['"])utf-?8\2\s*\)/g;

async function bundle(esbuild) {
  step('bundle (esbuild, CommonJS)');
  const outfile = path.join(WORK, 'orc.cjs');
  const pkgText = JSON.stringify({ ...pkg, version: VERSION });
  const banner = [
    'var __orcSea = (() => { try { return require("node:sea").isSea(); } catch { return false; } })();',
    'var __orcRoot = __orcSea ? require("path").dirname(process.execPath) : require("path").resolve(__dirname, "..");',
    'function __orcUrl(rel) { return require("url").pathToFileURL(require("path").join(__orcRoot, rel)).href; }',
    `globalThis.__ORC_BUILD__ = { version: ${JSON.stringify(VERSION)}, sea: __orcSea, bundled: true, root: __orcRoot };`,
  ].join('\n');
  const plugin = {
    name: 'orc-cjs',
    setup(b) {
      b.onLoad({ filter: /\.m?js$/ }, async (args) => {
        const rel = path.relative(ROOT, args.path).split(path.sep).join('/');
        if (rel.startsWith('..') || rel.startsWith('node_modules/')) return undefined;
        let code = await fs.promises.readFile(args.path, 'utf8');
        code = code.replace(PKG_READ, () => JSON.stringify(pkgText));
        code = code.replaceAll('import.meta.url', `__orcUrl(${JSON.stringify(rel)})`);
        return { contents: code, loader: 'js' };
      });
    },
  };
  const r = await esbuild.build({
    entryPoints: [path.join(ROOT, 'scripts', 'sea-entry.mjs')],
    absWorkingDir: ROOT, outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node20',
    banner: { js: banner }, plugins: [plugin], legalComments: 'none', logLevel: 'warning', metafile: true,
  });
  const ext = Object.keys(r.metafile.inputs).filter((f) => !f.startsWith('src/') && !f.startsWith('bin/') && !f.startsWith('scripts/'));
  if (ext.length) fail(`bundle pulled in files outside src/bin: ${ext.join(', ')}`);
  const check = spawnSync(process.execPath, [outfile, '--version'], { encoding: 'utf8', env: smokeEnv() });
  if (!check.stdout.includes(VERSION)) fail(`bundled orc --version printed "${(check.stdout + check.stderr).trim()}", expected ${VERSION}`);
  console.log(`  ${path.relative(ROOT, outfile)}: ${(fs.statSync(outfile).size / 1024).toFixed(0)} KB, --version ok`);
  return outfile;
}

function smokeEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-smoke-'));
  const env = { ...process.env, ORC_HOME: home, NO_COLOR: '1', ORC_NO_UPDATE_CHECK: '1' };
  delete env.ANTHROPIC_API_KEY;
  return env;
}

// ---- standalone executables ---------------------------------------------------------------------
const TARGETS = {
  'win-x64': { platform: 'win32', arch: 'x64', dist: 'win-x64', archive: 'zip', exe: '.exe' },
  'linux-x64': { platform: 'linux', arch: 'x64', dist: 'linux-x64', archive: 'tar.gz', exe: '' },
  'linux-arm64': { platform: 'linux', arch: 'arm64', dist: 'linux-arm64', archive: 'tar.gz', exe: '' },
  'macos-arm64': { platform: 'darwin', arch: 'arm64', dist: 'darwin-arm64', archive: 'tar.gz', exe: '' },
  'macos-x64': { platform: 'darwin', arch: 'x64', dist: 'darwin-x64', archive: 'tar.gz', exe: '' },
};
const hostTarget = () => Object.keys(TARGETS).find((t) => TARGETS[t].platform === process.platform && TARGETS[t].arch === process.arch);

// Git for Windows puts its own (msys) tar first on PATH, and it reads "C:\\..." as a remote host.
function sysTar() {
  const t = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return win && fs.existsSync(t) ? t : 'tar';
}

// A Linux distribution under WSL to try the linux-x64 binary in (not docker-desktop), or null.
function wslDistro() {
  if (!win || process.env.ORC_BUILD_NO_WSL) return null;
  const r = spawnSync('wsl.exe', ['-l', '-q'], { encoding: 'utf16le', windowsHide: true, timeout: 20000 });
  if (r.status !== 0 || !r.stdout) return null;
  return r.stdout.replace(/\0/g, '').split(/\r?\n/).map((s) => s.trim()).find((s) => s && !/^docker-desktop/i.test(s)) || null;
}

// Run "<exe> --version" for a built target: natively, or a Linux one under WSL.
// 'ok' | 'failed: why' | 'unverified'
function smoke(out, id) {
  if (id === hostTarget()) {
    const r = spawnSync(out, ['--version'], { encoding: 'utf8', env: smokeEnv() });
    return r.stdout.includes(VERSION) ? 'ok' : `failed: printed "${(r.stdout + r.stderr).trim()}"`;
  }
  if (TARGETS[id].platform === 'linux' && TARGETS[id].arch === 'x64') {
    const distro = wslDistro();
    if (!distro) return 'unverified';
    const abs = path.resolve(out);
    const linuxPath = `/mnt/${abs[0].toLowerCase()}${abs.slice(2).replace(/\\/g, '/')}`;
    const r = spawnSync('wsl.exe', ['-d', distro, '-e', linuxPath, '--version'], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
    if (r.status === null && r.error) return 'unverified';
    return (r.stdout || '').includes(VERSION) ? 'ok' : `failed under WSL (${distro}): "${((r.stdout || '') + (r.stderr || '')).trim().slice(0, 300)}"`;
  }
  return 'unverified';
}

async function fetchOk(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'orc-cli-build' } });
  if (!r.ok) fail(`GET ${url}: ${r.status}`);
  return r;
}

// The official Node binary of this exact version for another platform (checked against SHASUMS256).
async function nodeBinary(id) {
  const t = TARGETS[id];
  if (id === hostTarget()) return process.execPath;
  const v = process.version;
  const base = `node-${v}-${t.dist}`;
  const dir = path.join(TOOLS, 'node', base);
  const bin = path.join(dir, t.platform === 'win32' ? 'node.exe' : path.join('bin', 'node'));
  if (fs.existsSync(bin)) return bin;
  const file = `${base}.${t.archive}`;
  step(`downloading ${file}`);
  const sums = await (await fetchOk(`https://nodejs.org/dist/${v}/SHASUMS256.txt`)).text();
  const want = sums.split('\n').find((l) => l.endsWith(`  ${file}`))?.split(/\s+/)[0];
  if (!want) fail(`no checksum for ${file}`);
  const buf = Buffer.from(await (await fetchOk(`https://nodejs.org/dist/${v}/${file}`)).arrayBuffer());
  if (crypto.createHash('sha256').update(buf).digest('hex') !== want) fail(`checksum mismatch for ${file}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-node-'));
  const arc = path.join(tmp, file);
  fs.writeFileSync(arc, buf);
  const member = t.platform === 'win32' ? `${base}/node.exe` : `${base}/bin/node`;
  if (t.archive === 'zip' && !win) run('unzip', ['-q', '-o', arc, member, '-d', tmp]);
  else run(sysTar(), ['-xf', arc, '-C', tmp, member]);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.copyFileSync(path.join(tmp, ...member.split('/')), bin);
  fs.chmodSync(bin, 0o755);
  fs.rmSync(tmp, { recursive: true, force: true });
  return bin;
}

async function sea(postject, mainFile, targets) {
  step(`standalone executables (Node ${process.version} SEA): ${targets.join(', ')}`);
  const blob = path.join(WORK, 'sea-prep.blob');
  const cfg = path.join(WORK, 'sea-config.json');
  fs.writeFileSync(cfg, JSON.stringify({ main: mainFile, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }, null, 2));
  run(process.execPath, ['--experimental-sea-config', cfg], { cwd: WORK });
  const blobBuf = fs.readFileSync(blob);
  const made = [];
  for (const id of targets) {
    const t = TARGETS[id];
    const out = path.join(OUT, `orc-${id}${t.exe}`);
    fs.rmSync(out, { force: true });
    fs.copyFileSync(await nodeBinary(id), out);
    fs.chmodSync(out, 0o755);
    const mac = t.platform === 'darwin';
    if (mac && process.platform === 'darwin') run('codesign', ['--remove-signature', out]);
    // Windows: node.exe's Authenticode signature becomes invalid after injection (postject warns);
    // the exe runs unsigned. Sign it here if you have a code-signing certificate.
    await postject.inject(out, 'NODE_SEA_BLOB', blobBuf, { sentinelFuse: SEA_FUSE, machoSegmentName: mac ? 'NODE_SEA' : undefined, overwrite: true });
    if (mac) {
      if (process.platform === 'darwin') run('codesign', ['--sign', '-', out]);
      else console.warn(`  warning: ${path.basename(out)} is not signed (codesign needs macOS); it will not start on Apple silicon`);
    }
    console.log(`  ${path.relative(ROOT, out)}: ${(fs.statSync(out).size / 1048576).toFixed(1)} MB`);
    const check = smoke(out, id);
    if (check.startsWith('failed')) {
      if (id === hostTarget()) fail(`${path.basename(out)} --version ${check}, expected ${VERSION}`);
      // A cross-built binary that does not start is left out; install.sh falls back to npm.
      fs.rmSync(out, { force: true });
      console.warn(`  SKIPPED ${path.basename(out)}: --version ${check}`);
      continue;
    }
    console.log(`  ${path.basename(out)} --version: ${check === 'ok' ? VERSION : 'not run here (cross-built)'}`);
    made.push(out);
  }
  return made;
}

// ---- VS Code extension --------------------------------------------------------------------------------
function vsix() {
  const src = path.join(ROOT, 'vscode');
  if (!fs.existsSync(path.join(src, 'package.json'))) { console.log('\n> vscode/package.json not found: no .vsix'); return null; }
  step(`VS Code extension v${VERSION}`);
  const stage = path.join(WORK, 'vscode');
  fs.rmSync(stage, { recursive: true, force: true });
  copyDir(src, stage, (name) => name === 'node_modules' || name.endsWith('.vsix'));
  const meta = JSON.parse(fs.readFileSync(path.join(stage, 'package.json'), 'utf8'));
  meta.version = VERSION.replace(/-.*/, ''); // the Marketplace accepts x.y.z only
  fs.writeFileSync(path.join(stage, 'package.json'), `${JSON.stringify(meta, null, 2)}\n`);
  const hasDeps = Object.keys({ ...meta.dependencies, ...meta.devDependencies }).length > 0;
  if (hasDeps) npm('npm', [fs.existsSync(path.join(stage, 'package-lock.json')) ? 'ci' : 'install', '--no-audit', '--no-fund'], stage);
  for (const f of fs.readdirSync(OUT)) if (/^orc-vscode-\d.*\.vsix$/.test(f)) fs.rmSync(path.join(OUT, f)); // older builds
  const out = path.join(OUT, `orc-vscode-${VERSION}.vsix`);
  const flags = ['--skip-license', '--allow-missing-repository'];
  if (!meta.dependencies || !Object.keys(meta.dependencies).length) flags.push('--no-dependencies');
  npm('npx', ['--yes', VSCE, 'package', ...flags, '-o', out], stage);
  return out;
}

// ---- checksums ------------------------------------------------------------------------------------------
const RELEASE_FILE = /^(orc-.+|install\.(ps1|sh))$/;
function sums() {
  const files = fs.readdirSync(OUT).filter((f) => RELEASE_FILE.test(f) && fs.statSync(path.join(OUT, f)).isFile()).sort();
  const text = files.map((f) => `${sha256(path.join(OUT, f))}  ${f}`).join('\n');
  fs.writeFileSync(path.join(OUT, 'SHA256SUMS'), `${text}\n`);
  step(`SHA256SUMS (${files.length} files)`);
  for (const f of files) console.log(`  ${f}`);
}

// ---- main --------------------------------------------------------------------------------------------------
async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  if (o.sums) return sums();
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });
  console.log(`orc ${VERSION} -> ${path.relative(ROOT, OUT) || OUT}`);
  if (!o['no-pack']) { packNpm(); installers(); }
  if (o.sea) {
    const targets = o.target === 'host' ? [hostTarget()] : o.target.split(',').map((s) => s.trim()).filter(Boolean);
    for (const t of targets) if (!TARGETS[t]) fail(`unknown target "${t}" (use ${Object.keys(TARGETS).join(', ')})`);
    const { esbuild, postject } = tools();
    const main = await bundle(esbuild);
    await sea(postject, main, targets);
  }
  if (o.vsix) vsix();
  sums();
  console.log('\ndone');
}

main().catch((e) => fail(e?.stack || String(e)));
