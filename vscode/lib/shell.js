'use strict';
// Quote one argument for the shell of the integrated terminal.
function quote(arg, shellPath) {
  const s = String(arg).replace(/\s*[\r\n]+\s*/g, ' ');
  const name = String(shellPath || '').split(/[\\/]/).pop().toLowerCase();
  if (/^(powershell|pwsh)/.test(name)) return `'${s.replace(/'/g, "''")}'`;
  if (/^cmd/.test(name)) return `"${s.replace(/"/g, '""')}"`;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
function buildCommand(orcPath, args, shellPath) {
  return [orcPath || 'orc', ...args.map((a) => quote(a, shellPath))].join(' ');
}
module.exports = { quote, buildCommand };
