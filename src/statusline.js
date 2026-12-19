// Like Claude's statusLine: a user command gets JSON on stdin, its first stdout line is
// shown on the footer's right side. Async, cached 1s, never blocks a render.
import { spawn } from 'node:child_process';

const EVERY = 1000;
const TIMEOUT = 500;

// Async tree kill: shell:true on Windows leaves the real process behind child.kill().
function kill(child) {
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    else child.kill();
  } catch { /* gone */ }
}

export class StatusLine {
  constructor(cfg, cwd = process.cwd()) {
    this.cmd = cfg?.command || '';
    this.cwd = cwd;
    this.last = '';
    this.at = 0;
    this.running = false;
  }

  text() { return this.last; }

  // Fire-and-forget; call it from the render loop as often as you like.
  update(data = {}, now = Date.now()) {
    if (!this.cmd || this.running || now - this.at < EVERY) return;
    this.running = true;
    this.at = now;
    const payload = JSON.stringify({ cwd: this.cwd, ...data });
    let out = '';
    let child;
    let over = false;
    const done = () => { over = true; this.running = false; };
    try {
      child = spawn(this.cmd, { shell: true, cwd: this.cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch { return done(); }
    const timer = setTimeout(() => { done(); kill(child); }, TIMEOUT);
    child.stdout.on('data', (d) => { out += d; });
    child.stdin.on('error', () => {});
    child.on('error', () => { clearTimeout(timer); done(); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!over && code === 0) this.last = (out.split(/\r?\n/)[0] || '').trim();
      done();
    });
    child.stdin.end(payload);
  }
}
