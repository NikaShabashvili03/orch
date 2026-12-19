// /vault: the agents' shared memory, an Obsidian vault in .orc/vault.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { savePrefs } from '../config.js';
import { k, log, short } from '../ui.js';
import { Vault } from '../vault.js';

// Once a week: a summary note and a tidy Knowledge.md, so the vault stays short for the agents.
export function weeklyVault(engine) {
  const v = engine.vault;
  if (!v?.exists()) return;
  try {
    const last = v.list('Weekly')[0];
    const age = last ? Date.now() - fs.statSync(path.join(v.dir, 'Weekly', last)).mtimeMs : Infinity;
    if (age > 7 * 864e5 && v.list('Tasks').length) { v.weekly(); v.tidy(); }
  } catch { /* optional */ }
}

export const commands = {
  vault: ({ engine, cfg }, arg) => {
    const [sub, ...rest] = (arg || '').split(/\s+/);
    if (sub === 'off' || sub === 'on') {
      cfg.vault = sub === 'on';
      engine.vault = cfg.vault ? new Vault(engine.cwd) : null;
      savePrefs({ vault: cfg.vault });
      log(k.gray(`Vault ${sub}`));
      return;
    }
    const v = engine.vault || new Vault(engine.cwd);
    v.init();
    if (sub === 'search') {
      const q = rest.join(' ').trim();
      if (!q) { log(k.red('Usage: /vault search <words>')); return; }
      const hits = v.search(q);
      if (!hits.length) { log(k.gray(`Nothing in the vault matches "${q}"`)); return; }
      for (const h of hits) log(`  ${k.cyan(`${h.file}:${h.line}`)} ${k.gray(short(h.text.trim(), 140))}`);
      return;
    }
    if (sub === 'tidy') { const r = v.tidy(); log(k.gray(`Knowledge: ${r.removed} duplicates removed, ${r.archived} older facts archived`)); return; }
    if (sub === 'weekly') { log(k.gray(`Wrote ${path.join(v.dir, v.weekly())}`)); return; }
    if (sub === 'learn') {
      const fact = rest.join(' ').trim();
      if (!fact) { log(k.red('Usage: /vault learn <fact>')); return; }
      v.learn([fact], 'you');
      log(`${k.green('✔')} Added to ${k.gray('.orc/vault/Knowledge.md')}: every agent will see it`);
      return;
    }
    if (sub === 'open') {
      // Obsidian opens a folder it already knows; otherwise use Open folder as vault.
      const uri = `obsidian://open?path=${encodeURIComponent(path.join(v.dir, 'Index.md'))}`;
      const opener = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', uri]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [uri]];
      spawn(opener[0], opener[1], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
      log(k.gray(`Opening ${v.dir} in Obsidian. If it is not there yet: Obsidian → Open folder as vault → ${v.dir}`));
      return;
    }
    const count = (d) => v.list(d).length;
    const facts = v.read('Knowledge.md').split('\n').filter((l) => l.startsWith('- '));
    log(`${k.bold('Vault')} ${k.gray(v.dir)}${engine.vault ? '' : k.yellow(' (off)')}`);
    log(k.gray(`  ${count('Tasks')} workflows · ${count('Daily')} days · ${count('Agents')} models · ${facts.length} facts`));
    for (const f of facts.slice(0, 8)) log(k.gray(`  ${f.replace(/\s*\(\[\[[^\]]*\]\]\)$/, '')}`));
    log(k.gray('Every agent call gets the newest facts, recent work and the history of its files.'));
    log(k.gray('/vault open · /vault search <q> · /vault learn <fact> · /vault tidy · /vault weekly · /vault off'));
  },
};
