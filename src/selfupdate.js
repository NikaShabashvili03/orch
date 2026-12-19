// orc update and doctor --fix: where orc lives, how to update it, and the fixable problems.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sh, which } from './proc.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function orcInfo() {
  let version = '0.0.0';
  try { version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { /* keep */ }
  // linked: the global "orc" shim points (through a symlink) back into this folder.
  let linked = false;
  try {
    const bin = which('orc');
    const m = bin && fs.readFileSync(bin, 'utf8').match(/"%dp0%\\([^"]*?bin\\orc\.js)"/i);
    const target = m ? path.join(path.dirname(bin), m[1]) : bin;
    const real = fs.realpathSync(target);
    linked = real.toLowerCase().startsWith(ROOT.toLowerCase()) && real.toLowerCase() !== target.toLowerCase();
  } catch { /* not linked */ }
  return { version, root: ROOT, linked, gitRepo: fs.existsSync(path.join(ROOT, '.git')) };
}

// Pull and test only when orc's folder is a git repo; never touch a folder without git.
export async function selfUpdate({ log = () => {}, signal } = {}) {
  const info = orcInfo();
  if (!info.gitRepo) {
    const how = info.linked
      ? `orc is linked from ${info.root} (no git). Replace that folder with the newer copy, then run: npm link`
      : `orc is installed without git. Reinstall: npm i -g orc-cli, or clone the repo and run: npm link`;
    log(how);
    return { updated: false, reason: 'no-git', message: how, info };
  }
  const pull = await sh('git pull --ff-only', { cwd: info.root, timeoutMs: 120000, signal });
  log(pull.out.trim());
  if (pull.code !== 0) return { updated: false, reason: 'pull-failed', message: pull.out.trim(), info };
  if (/Already up to date/i.test(pull.out)) return { updated: false, reason: 'current', message: 'orc is up to date', info };
  const test = await sh('npm test', { cwd: info.root, timeoutMs: 600000, signal });
  return {
    updated: true, tested: test.code === 0, reason: test.code === 0 ? 'ok' : 'tests-failed',
    message: test.code === 0 ? 'orc updated, tests pass' : `orc updated but tests fail:\n${test.out.slice(-1500)}`, info,
  };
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
  const home = process.env.ORC_HOME || path.join(os.homedir(), '.orc');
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
