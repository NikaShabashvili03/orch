// Process helpers: find binaries, launch them without a shell, stream NDJSON, kill trees.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const win = process.platform === 'win32';

const extraDirs = {
  agy: () => [path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin')],
};

// A binary that was found stays found. A miss is remembered only briefly, so an agent CLI
// installed while orc runs (orc doctor fix, /update agents) is picked up without a restart,
// while the footer, which asks every few frames, does not hit the disk each time.
const MISS_TTL_MS = 5000;
const whichCache = new Map();
export const resetWhich = () => whichCache.clear();
export function which(name) {
  const hit = whichCache.get(name);
  if (hit && (hit.path || Date.now() - hit.at < MISS_TTL_MS)) return hit.path;
  let found = null;
  if (path.isAbsolute(name)) {
    found = fs.existsSync(name) ? name : null;
  } else {
    const exts = win ? ['.exe', '.cmd', '.bat', ''] : [''];
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    dirs.push(...(extraDirs[name]?.() || []));
    outer: for (const d of dirs) {
      for (const e of exts) {
        const p = path.join(d, name + e);
        try { if (fs.statSync(p).isFile()) { found = p; break outer; } } catch { /* next */ }
      }
    }
  }
  whichCache.set(name, { path: found, at: Date.now() });
  return found;
}

// npm on Windows installs .cmd shims; spawning them needs a shell, which breaks argument
// quoting. Read the shim and launch the real target (node script or exe) directly.
function launcher(file) {
  if (win && /\.(cmd|bat)$/i.test(file)) {
    const src = fs.readFileSync(file, 'utf8');
    // Shims also mention "%dp0%\node.exe"; take the first target that exists and is not node.
    for (const m of src.matchAll(/"%~?dp0%?\\([^"]+?\.(?:js|cjs|mjs|exe))"/gi)) {
      const target = path.join(path.dirname(file), m[1]);
      if (/(^|\\)node\.exe$/i.test(m[1]) || !fs.existsSync(target)) continue;
      return /\.exe$/i.test(target) ? { cmd: target, pre: [] } : { cmd: process.execPath, pre: [target] };
    }
    return { cmd: file, pre: [], shell: true };
  }
  return { cmd: file, pre: [] };
}

// When orc itself runs inside a Claude Code session, that session's variables would make
// the child `claude` think it is nested and use the parent's credentials. Drop them.
// ANTHROPIC_API_KEY is dropped too unless asked for: a stale key in the environment makes
// headless `claude` fail with "Invalid API key" instead of using the subscription login.
export function childEnv({ apiKey = false } = {}) {
  const env = { ...process.env };
  if (env.CLAUDECODE) {
    for (const key of Object.keys(env)) {
      if (/^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_PID$|CLAUDE_EFFORT$)/.test(key)) delete env[key];
    }
  }
  if (!apiKey) delete env.ANTHROPIC_API_KEY;
  return env;
}

// Stops a process and its children. Windows: taskkill /F. Elsewhere: SIGTERM to the process
// group, then SIGKILL after graceMs for anything that ignored it; a process that ignores
// SIGTERM would otherwise never close and its promise would never settle.
export function killTree(pid, { graceMs = 3000 } = {}) {
  if (!pid) return;
  if (win) {
    try { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }); } catch { /* gone */ }
    return;
  }
  const send = (sig) => {
    try { process.kill(-pid, sig); return true; } catch { /* not a group leader */ }
    try { process.kill(pid, sig); return true; } catch { return false; }
  };
  if (!send('SIGTERM')) return;
  setTimeout(() => send('SIGKILL'), graceMs).unref();
}

// Run a binary, feed `input` on stdin, call onLine for every stdout line.
// timeoutMs caps the whole run; idleMs stops a run that has gone silent (no output for that
// long), so a step that is still working is not cut off by the cap meant for a stuck one.
export function runStream({ cmd, args, cwd, input, env, signal, timeoutMs, idleMs, onLine }) {
  return new Promise((resolve) => {
    const { cmd: exe, pre, shell } = launcher(cmd);
    let child;
    try {
      child = spawn(exe, [...pre, ...args], {
        cwd, env, shell: !!shell, windowsHide: true, detached: !win, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ code: -1, stderr: e.message, killed: null });
      return;
    }
    let buf = '';
    let err = '';
    let killed = null;
    let done = false;
    const kill = (why) => { if (!done && !killed) { killed = why; killTree(child.pid); } };
    const timer = timeoutMs ? setTimeout(() => kill('timeout'), timeoutMs) : null;
    // Any output, on stdout or stderr, shows the process is alive and restarts the idle clock.
    let idle = null;
    const bump = () => {
      if (!idleMs || done) return;
      clearTimeout(idle);
      idle = setTimeout(() => kill('idle'), idleMs);
    };
    bump();
    const onAbort = () => kill('aborted');
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const emit = (line) => { if (line) { try { onLine?.(line); } catch { /* ignore */ } } };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      bump();
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { emit(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    });
    child.stderr.on('data', (d) => { bump(); err = (err + d).slice(-4000); });
    child.stdin.on('error', () => {});
    child.on('error', (e) => { err += e.message; });
    child.on('close', (code) => {
      done = true;
      clearTimeout(timer);
      clearTimeout(idle);
      signal?.removeEventListener('abort', onAbort);
      emit(buf.trim());
      resolve({ code, stderr: err, killed });
    });
    child.stdin.end(input ?? '');
  });
}

// Run a shell command (project checks). Returns exit code and the tail of combined output.
export function sh(command, { cwd, timeoutMs = 300000, signal } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    // Already stopped: do not start it. An abort event never fires for a signal that is
    // aborted before the listener is added.
    if (signal?.aborted) { resolve({ code: -1, out: '', ms: 0, killed: 'aborted' }); return; }
    let child;
    try {
      child = spawn(command, { cwd, shell: true, windowsHide: true, detached: !win, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, out: e.message, ms: Date.now() - t0, killed: null });
      return;
    }
    let outText = '';
    let killed = null;
    const add = (d) => { outText = (outText + d).slice(-20000); };
    const kill = (why) => { killed = why; killTree(child.pid); };
    const timer = setTimeout(() => kill('timeout'), timeoutMs);
    const onAbort = () => kill('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.on('error', (e) => add(e.message));
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code: killed ? -1 : code, out: outText, ms: Date.now() - t0, killed });
    });
  });
}

export function tail(text, lines = 40, chars = 3000) {
  const t = String(text || '').trimEnd().split(/\r?\n/).slice(-lines).join('\n');
  return t.length > chars ? t.slice(-chars) : t;
}
