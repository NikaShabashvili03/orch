'use strict';
const fs = require('fs');
const path = require('path');

// Recursive list of markdown notes under .orc/vault, newest first within each folder; Index/Knowledge on top.
function listVault(cwd) {
  const root = path.join(cwd, '.orc', 'vault');
  const walk = (dir, rel) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    const nodes = [];
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        const children = walk(full, `${rel}${e.name}/`);
        if (children.length) nodes.push({ kind: 'folder', name: e.name, children });
      } else if (/\.md$/i.test(e.name)) {
        let mtime = 0; try { mtime = fs.statSync(full).mtimeMs; } catch { /* gone */ }
        nodes.push({ kind: 'note', name: e.name.replace(/\.md$/i, ''), file: full, mtime });
      }
    }
    const top = (n) => (n.kind === 'note' && /^(Index|Knowledge)$/.test(n.name) ? 0 : n.kind === 'note' ? 1 : 2);
    return nodes.sort((a, b) => top(a) - top(b) || (b.mtime || 0) - (a.mtime || 0) || a.name.localeCompare(b.name));
  };
  return walk(root, '');
}
module.exports = { listVault };
