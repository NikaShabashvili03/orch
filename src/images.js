// Images in prompts: find them in the text, grab one from the clipboard, and tell each
// CLI about them. codex takes -i <file>; claude and agy read the file by path.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';

const EXT = 'png|jpe?g|gif|webp';
const isImage = (p) => new RegExp(`\\.(${EXT})$`, 'i').test(p);

// Pulls image references out of a prompt. Found paths must exist.
//   @shot.png        relative to cwd
//   "C:\a b\x.png"   quoted path, or a bare absolute path
//   [Image #2]       the 2nd pasted clipboard image (pasted: [paths], 1-based in the text)
// Returns the text with each reference replaced by the file name, and the absolute paths.
export function extractImages(text, cwd = process.cwd(), pasted = []) {
  const images = [];
  const add = (p) => { if (!images.includes(p)) images.push(p); };
  const resolve = (p) => {
    const abs = path.resolve(cwd, p);
    try { return fs.statSync(abs).isFile() ? abs : null; } catch { return null; }
  };
  let out = String(text || '');
  out = out.replace(/\[Image #(\d+)\]/g, (m, n) => {
    const p = pasted[Number(n) - 1];
    if (!p || !resolve(p)) return m;
    add(path.resolve(cwd, p));
    return path.basename(p);
  });
  out = out.replace(new RegExp(`(["'])((?:[a-zA-Z]:[\\\\/]|/|\\.{1,2}[\\\\/])[^"']*?\\.(?:${EXT}))\\1`, 'gi'), (m, q, p) => {
    const abs = resolve(p);
    if (!abs) return m;
    add(abs);
    return path.basename(abs);
  });
  out = out.replace(new RegExp(`(^|\\s)@([^\\s"']+?\\.(?:${EXT}))(?=$|[\\s.,;:!?)])`, 'gi'), (m, pre, p) => {
    const abs = resolve(p);
    if (!abs) return m;
    add(abs);
    return `${pre}${path.basename(abs)}`;
  });
  out = out.replace(new RegExp(`(^|\\s)((?:[a-zA-Z]:[\\\\/]|/)[^\\s"']+?\\.(?:${EXT}))(?=$|[\\s,;:!?)])`, 'gi'), (m, pre, p) => {
    const abs = resolve(p);
    if (!abs) return m;
    add(abs);
    return `${pre}${path.basename(abs)}`;
  });
  return { text: out, images };
}

// Saves the clipboard image as PNG into destDir. Returns the path, or null if there is none.
export function clipboardImage(destDir) {
  try {
    fs.mkdirSync(destDir, { recursive: true });
    const file = path.join(destDir, `paste-${Date.now()}.png`);
    if (process.platform === 'win32') {
      const ps = '$ErrorActionPreference="Stop";Add-Type -AssemblyName System.Windows.Forms;Add-Type -AssemblyName System.Drawing;'
        + '$i=[Windows.Forms.Clipboard]::GetImage();if($null -eq $i){exit 3};'
        + `$i.Save($env:ORC_PASTE_FILE,[System.Drawing.Imaging.ImageFormat]::Png)`;
      const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-STA', '-Command', ps],
        { env: { ...process.env, ORC_PASTE_FILE: file }, windowsHide: true, timeout: 10000 });
      return r.status === 0 && fs.existsSync(file) ? file : null;
    }
    if (process.platform === 'darwin') {
      const r = spawnSync('pngpaste', [file], { windowsHide: true, timeout: 10000 });
      return r.status === 0 && fs.existsSync(file) ? file : null;
    }
  } catch { /* no clipboard image */ }
  return null;
}

// Extra CLI args and a prompt suffix so the agent can see the images.
export function imageArgs(agent, images = []) {
  if (!images.length) return { args: [], promptSuffix: '' };
  const list = images.map((p) => `- ${p}`).join('\n');
  if (agent === 'codex') return { args: images.flatMap((p) => ['-i', p]), promptSuffix: '' };
  if (agent === 'claude') return { args: ['--add-dir', ...new Set(images.map((p) => path.dirname(p)))], promptSuffix: `\n\nImages attached (read them with the Read tool):\n${list}` };
  return { args: [], promptSuffix: `\n\nImages attached (view these files):\n${list}` };
}

// A solid-colour PNG, for tests and probes.
export function solidPng(w, h, [r, g, b]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export { isImage };
