// Entry point of the bundled build (dist/build/orc.cjs and the standalone executables).
// In a standalone executable process.execPath is orc itself, not node, so code that runs
// "<execPath> <script> args" (the scheduler, npm .cmd shims of agent CLIs) lands here:
//   <virtual src/schedule.js> --run <job.json>   -> run the scheduled job
//   <virtual bin/orc.js> args                    -> orc args
//   <some real absolute .js/.cjs/.mjs> args      -> hand it to the real node on PATH
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const B = globalThis.__ORC_BUILD__ || {};
const ROOT = B.root || process.cwd();
const win = process.platform === 'win32';
const same = (a, b) => (win ? a.toLowerCase() === b.toLowerCase() : a === b);
const isVirtual = (p, rel) => !!p && same(path.resolve(p), path.join(ROOT, rel));

function findNode() {
  const exts = win ? ['.exe', '.cmd', ''] : [''];
  for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const e of exts) {
      const p = path.join(d, `node${e}`);
      try { if (fs.statSync(p).isFile() && !same(path.resolve(p), path.resolve(process.execPath))) return p; } catch { /* next */ }
    }
  }
  return null;
}

function runWithNode(args) {
  const node = findNode();
  if (!node) {
    console.error(`orc: ${args[0]} is a Node.js script and Node.js is not on PATH. Install Node 20+ from https://nodejs.org`);
    process.exit(127);
  }
  const child = spawn(node, args, { stdio: 'inherit', windowsHide: true });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    try { process.on(sig, () => { try { child.kill(sig); } catch { /* gone */ } }); } catch { /* not on this OS */ }
  }
  child.on('error', (e) => { console.error(`orc: ${e.message}`); process.exit(127); });
  child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
}

async function main() {
  // Leftovers of a Windows self-update (the running exe is renamed, not overwritten).
  if (B.sea) {
    try {
      const dir = path.dirname(process.execPath);
      const base = path.basename(process.execPath);
      for (const f of fs.readdirSync(dir)) {
        if (f === `${base}.old` || f.startsWith(`${base}.old-`)) fs.rmSync(path.join(dir, f), { force: true });
      }
    } catch { /* still in use */ }
  }
  const a = process.argv;
  if (isVirtual(a[2], 'src/schedule.js') && a[3] === '--run' && a[4]) {
    const S = await import('../src/schedule.js');
    process.exit(S.runJob(a[4]));
  }
  if (isVirtual(a[2], 'bin/orc.js')) a.splice(2, 1);
  else if (a[2] && path.isAbsolute(a[2]) && /\.(c|m)?js$/i.test(a[2]) && fs.existsSync(a[2])) return runWithNode(a.slice(2));
  await import('../bin/orc.js');
}

main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
