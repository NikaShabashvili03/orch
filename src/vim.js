// Vim mode for the input line: a pure state machine. State is
// { chars, pos, mode: 'insert'|'normal', reg, undo, op, count }; vimKey never mutates it.
// The buffer is one text; `o`, `dd`, `yy` act on the whole buffer, h/l/w/b/e on the line text.

export const newVim = (chars = [], pos = chars.length) => ({ chars: [...chars], pos, mode: 'insert', reg: '', undo: [], op: '', count: '' });

const cls = (c) => (c === undefined ? 0 : /\s/.test(c) ? 1 : /[\p{L}\p{N}_]/u.test(c) ? 2 : 3);

function wordNext(ch, p, n = 1) {
  for (let i = 0; i < n; i++) {
    const c = cls(ch[p]);
    while (p < ch.length && c !== 1 && cls(ch[p]) === c) p++;
    while (p < ch.length && cls(ch[p]) === 1) p++;
  }
  return Math.min(p, ch.length);
}
function wordBack(ch, p, n = 1) {
  for (let i = 0; i < n; i++) {
    while (p > 0 && cls(ch[p - 1]) === 1) p--;
    const c = cls(ch[p - 1]);
    while (p > 0 && cls(ch[p - 1]) === c && c !== 1) p--;
  }
  return p;
}
function wordEnd(ch, p, n = 1) {
  for (let i = 0; i < n; i++) {
    if (p < ch.length - 1) p++;
    while (p < ch.length - 1 && cls(ch[p]) === 1) p++;
    const c = cls(ch[p]);
    while (p < ch.length - 1 && cls(ch[p + 1]) === c) p++;
  }
  return p;
}

const clampN = (st) => ({ ...st, pos: Math.max(0, Math.min(st.pos, st.chars.length - 1)) });

export function vimKey(state, s, key = {}) {
  let st = { ...state, chars: [...state.chars], undo: state.undo || [], count: state.count || '', op: state.op || '', reg: state.reg || '' };
  const name = key.name;
  const isEnter = name === 'return' || name === 'enter';

  if (st.mode === 'insert') {
    if (name === 'escape') return { state: clampN({ ...st, mode: 'normal', pos: Math.max(0, st.pos - 1) }), handled: true };
    return { state, handled: false }; // typing, enter and arrows stay with the input line
  }

  // normal mode
  if (isEnter) return { state: st, handled: true, submit: true };
  if (name === 'escape') return { state: { ...st, op: '', count: '' }, handled: true };
  if (key.ctrl || key.meta || !s || s.length !== 1) return { state, handled: false }; // arrows, ctrl+x ...

  const ch = st.chars;
  const hasCount = st.count !== '';
  const n = Math.max(1, parseInt(st.count || '1', 10));
  const snap = () => { st.undo = [...st.undo, { chars: [...ch], pos: st.pos }].slice(-50); };
  const done = (patch = {}) => {
    const next = { ...st, ...patch, op: '', count: '' };
    return { state: next.mode === 'normal' ? clampN(next) : next, handled: true };
  };
  const insertAt = (pos) => { snap(); return done({ mode: 'insert', pos }); };

  if (/[1-9]/.test(s) || (s === '0' && hasCount)) return { state: { ...st, count: st.count + s }, handled: true };

  // motion target for d/c/y + motion
  const motion = (c) => (c === 'w' ? wordNext(ch, st.pos, n) : c === 'e' ? wordEnd(ch, st.pos, n) + 1 : c === 'b' ? wordBack(ch, st.pos, n)
    : c === '$' ? ch.length : c === '0' ? 0 : c === 'l' ? Math.min(ch.length, st.pos + n) : c === 'h' ? Math.max(0, st.pos - n) : -1);

  if (st.op) {
    const op = st.op;
    if (s === op) { // dd cc yy: whole buffer
      if (op === 'y') return done({ reg: ch.join('') });
      snap();
      const reg = ch.join('');
      st.chars = [];
      return done({ reg, pos: 0, mode: op === 'c' ? 'insert' : 'normal' });
    }
    let to = motion(s);
    if (to < 0) return done();
    // cw behaves like ce: it does not eat the space after the word
    if (op === 'c' && s === 'w') to = wordEnd(ch, st.pos, n) + 1;
    const [a, b] = to < st.pos ? [to, st.pos] : [st.pos, to];
    const text = ch.slice(a, b).join('');
    if (op === 'y') return done({ reg: text, pos: a });
    snap();
    st.chars.splice(a, b - a);
    return done({ reg: text, pos: a, mode: op === 'c' ? 'insert' : 'normal' });
  }

  switch (s) {
    case 'h': return done({ pos: Math.max(0, st.pos - n) });
    case 'l': return done({ pos: Math.min(ch.length - 1, st.pos + n) });
    case '0': return done({ pos: 0 });
    case '$': return done({ pos: ch.length - 1 });
    case 'w': return done({ pos: wordNext(ch, st.pos, n) });
    case 'b': return done({ pos: wordBack(ch, st.pos, n) });
    case 'e': return done({ pos: wordEnd(ch, st.pos, n) });
    case 'i': return insertAt(st.pos);
    case 'a': return insertAt(Math.min(ch.length, st.pos + 1));
    case 'I': return insertAt(0);
    case 'A': return insertAt(ch.length);
    case 'o': snap(); st.chars.push('\n'); return done({ mode: 'insert', pos: st.chars.length });
    case 'x': {
      if (!ch.length) return done();
      snap();
      const text = ch.splice(st.pos, n).join('');
      return done({ reg: text });
    }
    case 'D': snap(); return done({ reg: ch.splice(st.pos).join('') });
    case 'C': snap(); return done({ reg: ch.splice(st.pos).join(''), mode: 'insert', pos: ch.length });
    case 'd': case 'c': case 'y': return { state: { ...st, op: s }, handled: true };
    case 'p': {
      if (!st.reg) return done();
      snap();
      const at = ch.length ? st.pos + 1 : 0;
      ch.splice(at, 0, ...st.reg.repeat(n));
      return done({ pos: at + st.reg.length * n - 1 });
    }
    case 'u': {
      const prev = st.undo[st.undo.length - 1];
      if (!prev) return done();
      return done({ chars: prev.chars, pos: prev.pos, undo: st.undo.slice(0, -1) });
    }
    default: return { state: { ...st, op: '', count: '' }, handled: true }; // swallow other letters
  }
}
