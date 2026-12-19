// Checkpoints in a private "shadow" git repository (.orc/shadow.git). It never touches the
// project's own .git, works in folders that are not repositories, and respects .gitignore.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const EXCLUDE = ['.orc/', '.git/', 'node_modules/', 'dist/', 'build/', '.next/', 'target/', '__pycache__/',
  '.venv/', 'venv/', 'coverage/', '*.log', '.DS_Store', 'Thumbs.db'];

export class Shadow {
  constructor(cwd) {
    this.cwd = cwd;
    this.dir = path.join(cwd, '.orc', 'shadow.git');
  }

  git(args) {
    return spawnSync('git', ['--git-dir', this.dir, '--work-tree', this.cwd, ...args], {
      cwd: this.cwd, encoding: 'utf8', maxBuffer: 256e6, windowsHide: true,
    });
  }

  init() {
    fs.mkdirSync(path.join(this.cwd, '.orc'), { recursive: true });
    const ignore = path.join(this.cwd, '.orc', '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
    if (fs.existsSync(path.join(this.dir, 'HEAD'))) return true;
    const r = spawnSync('git', ['init', '-q', '--bare', this.dir], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) return false;
    for (const [key, v] of [['user.name', 'orc'], ['user.email', 'orc@localhost'], ['core.autocrlf', 'false'],
      ['core.safecrlf', 'false'], ['commit.gpgsign', 'false'], ['core.longpaths', 'true'], ['gc.auto', '0']]) {
      spawnSync('git', ['--git-dir', this.dir, 'config', key, v], { windowsHide: true });
    }
    fs.mkdirSync(path.join(this.dir, 'info'), { recursive: true });
    fs.writeFileSync(path.join(this.dir, 'info', 'exclude'), `${EXCLUDE.join('\n')}\n`);
    return true;
  }

  // Record the current state of the workspace; returns the commit id.
  snap(message) {
    this.git(['add', '-A']);
    this.git(['commit', '-q', '--no-verify', '--allow-empty', '-m', message]);
    return this.head();
  }

  head() {
    return this.git(['rev-parse', 'HEAD']).stdout.trim();
  }

  // Put the workspace back to `sha`. Files created after it are removed; the state being
  // replaced is committed first, so an undo can itself be undone.
  restore(sha) {
    const before = this.snap('orc: before undo');
    const r = this.git(['read-tree', '-u', '--reset', sha]);
    return { ok: r.status === 0, before, error: r.stderr?.trim() };
  }

  changed(a, b) {
    const r = this.git(['diff', '--name-only', a, b]);
    return r.status === 0 ? r.stdout.split('\n').filter(Boolean) : [];
  }

  stat(a, b) {
    return this.git(['diff', '--stat=100', a, b]).stdout.trimEnd();
  }

  diff(a, b, files = [], maxChars = 15000) {
    const r = this.git(['diff', '--unified=2', a, b, '--', ...files]);
    const d = r.stdout || '';
    return d.length > maxChars ? `${d.slice(0, maxChars)}\n… (diff truncated)` : d;
  }
}
