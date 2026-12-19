// The version of the next release.
//   v<package.json version> not tagged yet -> that version
//   otherwise                             -> next free patch after the highest v<major>.<minor>.* tag
// Usage: node scripts/next-version.mjs   (prints the version; reads tags with `git tag -l "v*"`)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function nextVersion(pkgVersion, tags) {
  const m = String(pkgVersion).match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) throw new Error(`package.json version "${pkgVersion}" is not x.y.z`);
  const set = new Set(tags.map((t) => String(t).trim()).filter(Boolean));
  if (!set.has(`v${pkgVersion}`)) return pkgVersion;
  const [, maj, min, pat] = m;
  let high = +pat;
  for (const t of set) {
    const x = t.match(/^v(\d+)\.(\d+)\.(\d+)$/);
    if (x && x[1] === maj && x[2] === min) high = Math.max(high, +x[3]);
  }
  let next = high + 1;
  while (set.has(`v${maj}.${min}.${next}`)) next++;
  return `${maj}.${min}.${next}`;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const tags = execFileSync('git', ['tag', '-l', 'v*'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/);
  process.stdout.write(`${nextVersion(pkg.version, tags)}\n`);
}
