// Markdown → terminal, for agent replies: **bold**, *italic*, `code`, ~~strike~~, links,
// headings, lists, task lists, quotes, rules, fenced code and tables.
const color = !!process.stdout.isTTY && !process.env.NO_COLOR;
const sgr = (on, off) => (s) => (color ? `\x1b[${on}m${s}\x1b[${off}m` : s);
const B = sgr('1', '22');
const I = sgr('3', '23');
const U = sgr('4', '24');
const S = sgr('9', '29');
const C = sgr('36', '39');
const G = sgr('90', '39');

export function inline(t) {
  const codes = [];
  t = String(t).replace(/`([^`\n]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  t = t.replace(/\*\*\*([^*\n]+?)\*\*\*/g, (_, a) => B(I(a)));
  t = t.replace(/\*\*([^*\n]+?)\*\*|__([^_\n]+?)__/g, (_, a, b) => B(a ?? b));
  t = t.replace(/(^|[^\w*\\])\*(?!\s)([^*\n]+?)\*(?![\w*])/g, (_, p, a) => p + I(a));
  t = t.replace(/(^|[^\w\\])_(?!\s)([^_\n]+?)_(?!\w)/g, (_, p, a) => p + I(a));
  t = t.replace(/~~([^~\n]+)~~/g, (_, a) => S(a));
  t = t.replace(/!?\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_, a, u) => (a === u ? U(u) : `${U(a)} ${G(`(${u})`)}`));
  t = t.replace(/\\([*_`~\\[\]])/g, '$1');
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => C(codes[+i]));
}

export function renderMarkdown(text) {
  const out = [];
  let fence = null;
  for (const raw of String(text ?? '').replace(/\r/g, '').split('\n')) {
    const f = raw.match(/^\s*(```+|~~~+)\s*([\w+-]*)\s*$/);
    if (f && (!fence || raw.trim().startsWith(fence))) {
      if (fence) fence = null;
      else { fence = f[1]; if (f[2]) out.push(G(f[2])); }
      continue;
    }
    if (fence) { out.push(`  ${C(raw)}`); continue; }
    let m;
    if ((m = raw.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/))) {
      out.push(m[1].length <= 2 ? B(U(inline(m[2]))) : B(inline(m[2])));
    } else if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(raw)) {
      out.push(G('─'.repeat(40)));
    } else if ((m = raw.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/))) {
      out.push(`${m[1]}${m[2] === ' ' ? '☐' : '☒'} ${inline(m[3])}`);
    } else if ((m = raw.match(/^(\s*)[-*+]\s+(.*)$/))) {
      out.push(`${m[1]}• ${inline(m[2])}`);
    } else if ((m = raw.match(/^(\s*)(\d+)[.)]\s+(.*)$/))) {
      out.push(`${m[1]}${m[2]}. ${inline(m[3])}`);
    } else if ((m = raw.match(/^\s*>\s?(.*)$/))) {
      out.push(`${G('│')} ${I(inline(m[1]))}`);
    } else if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(raw)) {
      out.push(G(raw.replace(/[^|]/g, '─').replace(/\|/g, '┼')));
    } else if (/^\s*\|.*\|\s*$/.test(raw)) {
      out.push(raw.split('|').map((c) => inline(c)).join(G('│')));
    } else {
      out.push(inline(raw));
    }
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  while (out.length && !out[0].trim()) out.shift();
  return out.join('\n');
}

// Claude-style assistant message: "⏺ " on the first line, the rest indented under it.
export function bullet(text, mark = '⏺') {
  const lines = String(text).split('\n');
  return lines.map((l, i) => (i ? `  ${l}` : `${mark} ${l}`)).join('\n');
}
