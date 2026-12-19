// Terminal UI, built the way Claude Code's works: the transcript scrolls above, and a
// live region stays at the bottom: what is running, queued messages, the input box, the
// "/" menu and a footer. You can type while agents work; Esc stops them.
// Without a terminal (pipes, CI) it falls back to plain line-by-line I/O.
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { newVim, vimKey } from './vim.js';
import { Editor, layout, caretOf, strWidth, CHIP } from './editor.js';
import { createInputFilter, MODES } from './rawinput.js';

const out = process.stdout;
export const tty = !!out.isTTY;
const useColor = tty && !process.env.NO_COLOR;
const paint = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));

export const k = {
  dim: paint('2'), bold: paint('1'), italic: paint('3'), red: paint('31'), green: paint('32'), yellow: paint('33'),
  blue: paint('34'), mag: paint('35'), cyan: paint('36'), gray: paint('90'),
};
// Looked up at call time, so /theme recolors agents too.
const agentPaint = { gemini: (s) => k.blue(s), codex: (s) => k.green(s), claude: (s) => k.yellow(s) };
export const tag = (a) => (agentPaint[a] || k.cyan)(a);
export const agentColor = (a, text) => (agentPaint[a] || k.cyan)(text); // any text in the agent's color

export const fmtTok = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n || 0));
export function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}
export const short = (s, n = 70) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
export const usageStr = (u) => `${fmtTok((u.in || 0) + (u.out || 0))} new${u.cached ? ` · ${fmtTok(u.cached)} cached` : ''}`;

// ── visible width helpers (ANSI-aware) ──────────────────────────────────
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
export const visible = (s) => String(s).replace(ANSI, '');
export const padV = (s, w) => s + ' '.repeat(Math.max(0, w - visible(s).length));
// Cut a colored string to w visible characters.
export function fit(s, w) {
  s = String(s);
  if (visible(s).length <= w) return s;
  let n = 0;
  let o = '';
  for (let i = 0; i < s.length;) {
    if (s[i] === '\x1b') {
      const m = s.slice(i).match(/^\x1b\[[0-9;?]*[A-Za-z]/);
      if (m) { o += m[0]; i += m[0].length; continue; }
    }
    if (n >= w - 1) { o += '…'; break; }
    const ch = String.fromCodePoint(s.codePointAt(i));
    o += ch;
    i += ch.length;
    n++;
  }
  return `${o}\x1b[0m`;
}
// Wrap a colored line to lines of at most w visible characters.
export function wrap(s, w) {
  const outLines = [];
  for (const line of String(s).split('\n')) {
    if (visible(line).length <= w) { outLines.push(line); continue; }
    let cur = '';
    let n = 0;
    let sp = -1; // index in cur of the last space, to break between words
    let spN = 0;
    for (let i = 0; i < line.length;) {
      if (line[i] === '\x1b') {
        const m = line.slice(i).match(/^\x1b\[[0-9;?]*[A-Za-z]/);
        if (m) { cur += m[0]; i += m[0].length; continue; }
      }
      const ch = String.fromCodePoint(line.codePointAt(i));
      if (n >= w) {
        if (sp > 0 && n - spN < w / 2 && ch !== ' ') {
          outLines.push(`${cur.slice(0, sp)}\x1b[0m`);
          cur = cur.slice(sp + 1);
          n -= spN + 1;
        } else { outLines.push(`${cur}\x1b[0m`); cur = ''; n = 0; }
        sp = -1;
        if (ch === ' ' && n === 0) { i += 1; continue; }
      }
      if (ch === ' ') { sp = cur.length; spN = n; }
      cur += ch;
      i += ch.length;
      n++;
    }
    outLines.push(cur);
  }
  return outLines;
}

// suggest(line) → [{ label, desc, line, submit }] | null
let suggester = null;
export function setSuggester(fn) { suggester = fn; }
const MENU_ROWS = 8;
const isEnter = (name) => name === 'return' || name === 'enter';
const DOUBLE_MS = 800; // Esc Esc, Ctrl+D Ctrl+D
const CHORD_MS = 3000; // Ctrl+X <key>
const PASTE_CHIP = /\[Pasted text #(\d+)(?: \+\d+ lines)?\]/gu;
// Characters that cannot be seen but can hide instructions in a prompt (not ZWJ or variation selectors: emoji need them).
const INVISIBLE = /[\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
const PASTE_CHARS = 800;
const PASTE_LINES = 3;
const HISTORY_MAX = 500;

// ── the screen ──────────────────────────────────────────────────────────
// hooks: { submit(text), interrupt(), busy(), exit(), status(cols, frame) → lines,
//          footer(cols) → string, key(s, key) → handled, unqueue() → text|undefined,
//          tint(text) → color fn for the box, editor(text) → Promise<string|null>, rewind(),
//          history(text) }
// opts.mouse: report mouse clicks (a click in the box moves the cursor). Off by default: while
// the terminal reports the mouse it no longer selects text or scrolls its history by itself.
export function createScreen({ input = process.stdin, output = out, prompt = true, mouse = false } = {}) {
  const ed = new Editor();
  const S = {
    history: [], hi: -1, draft: null,
    menu: { items: [], sel: 0, dismissed: null },
    question: null, captured: null, view: null, viewLog: [],
    queued: [], drawn: false, caretRow: 0, frame: 0, started: false,
    showPrompt: prompt, lastCtrlC: 0, lastCtrlD: 0, lastEsc: 0, renderQueued: false, panelFocus: false,
    pastes: new Map(), pasteSeq: 0, drafts: [], recall: false, stash: '', search: null, chord: 0,
    hint: null, mouse, clicks: [], awaitUntil: 0, geo: null,
  };
  let hooks = {};
  const cols = () => Math.max(30, output.columns || 100);
  const rows = () => Math.max(12, output.rows || 30);
  const text = () => ed.text;
  const setText = (t) => { ed.set(t); };
  const inputWidth = () => cols() - 1 - 2; // minus the "› " that starts the box

  function refreshMenu() {
    const line = text();
    if (S.question || S.captured || S.search) { S.menu.items = []; return; }
    if (S.menu.dismissed !== null && S.menu.dismissed !== line) S.menu.dismissed = null;
    const items = (S.menu.dismissed === null && suggester?.(line)) || [];
    const same = items.length === S.menu.items.length && items.every((it, i) => it.line === S.menu.items[i].line);
    if (!same) S.menu.sel = 0;
    S.menu.items = items;
  }

  // Ghost text: what Tab would add. The rest of the highlighted menu entry, shown dim after
  // the text while the cursor is at its end. `used` columns are taken on the last row.
  function ghostText(used = 0, width = 80) {
    const it = S.menu.items[S.menu.sel];
    const t = text();
    if (!it || S.question || S.captured || S.search || ed.pos !== ed.chars.length) return '';
    if (!it.line.startsWith(t) || it.line.length === t.length) return '';
    return Array.from(it.line.slice(t.length).replace(/\n/g, ' ')).slice(0, Math.max(0, width - used - 1)).join('');
  }

  // A short message in place of the footer ("Press Ctrl+D again to exit").
  function flash(msg, ms = 1800) {
    S.hint = { msg, until: Date.now() + ms };
    setTimeout(() => { if (S.hint && Date.now() >= S.hint.until) { S.hint = null; soon(); } }, ms + 30).unref?.();
    soon();
  }

  // History search (Ctrl+R): entries that contain the query, newest first, each text once.
  const searchMatches = (q) => {
    const seen = new Set();
    const res = [];
    const needle = q.toLowerCase();
    for (let i = S.history.length - 1; i >= 0; i--) {
      const h = S.history[i];
      if (seen.has(h) || !h.toLowerCase().includes(needle)) continue;
      seen.add(h);
      res.push(h);
    }
    return res;
  };

  function region() {
    const c = cols();
    const w = c - 1;
    const geo = { inputTop: -1, rows: [], menuTop: -1, menuFirst: 0, menuCount: 0, height: 0, cut: 0 };
    if (S.captured) {
      const lines = S.captured.render(c).map((l) => fit(l, w));
      geo.height = lines.length;
      return { lines, caret: null, geo };
    }
    const lines = [];
    const status = hooks.status?.(c, S.frame) || [];
    lines.push(...status.map((l) => fit(l, w)));
    if (S.queued.length) {
      if (lines.length) lines.push('');
      for (const q of S.queued) lines.push(fit(`${k.gray('›')} ${k.gray(q.replace(/\s*\n\s*/g, ' ⏎ '))}`, w));
      lines.push(k.gray('  ↑ to edit queued messages'));
    }
    if (S.question) {
      if (lines.length) lines.push('');
      for (const l of S.question.text.replace(/^\n+/, '').replace(/\s*›\s*$/, '').split('\n')) lines.push(...wrap(l, w));
    }
    if (!S.showPrompt && !S.question) { geo.height = lines.length; return { lines, caret: null, geo }; }
    if (lines.length) lines.push('');
    // The box takes the color of the mode: grey, plan, auto, or shell when the line starts with "!".
    const tint = (!S.question && hooks.tint?.(text())) || k.gray;
    const border = tint('─'.repeat(w));
    lines.push(border);
    let top;
    let caret;
    if (S.search) {
      const m = searchMatches(S.search.q)[S.search.n];
      top = lines.length;
      lines.push(`${k.cyan('⌕')} ${S.search.q}${S.search.q ? '' : k.gray('search your history')}`);
      const shown = m ? m.replace(/\s*\n\s*/g, ' ⏎ ') : S.search.q ? k.red('no match') : '';
      lines.push(fit(`  ${k.gray(shown)}`, w));
      caret = { row: top, col: 2 + strWidth(S.search.q) };
    } else {
      const rowsL = layout(ed.chars, w - 2);
      const car = caretOf(ed.chars, rowsL, ed.pos);
      top = lines.length;
      const ghost = ghostText(rowsL.at(-1).cols, w - 2);
      rowsL.forEach((r, i) => {
        const t = ed.chars.slice(r.start, r.end).join('').replace(CHIP, (m) => k.cyan(m));
        lines.push(`${i ? '  ' : `${k.bold('›')} `}${t}${i === rowsL.length - 1 ? k.gray(ghost) : ''}`);
      });
      if (!ed.chars.length && !S.question) lines[top] += k.gray(hooks.placeholder?.() || '');
      geo.inputTop = top;
      geo.rows = rowsL;
      caret = { row: top + car.row, col: 2 + car.col };
    }
    lines.push(border);
    const panel = hooks.panel?.(c, S.frame, S.panelFocus) || [];
    if (!panel.length) S.panelFocus = false;
    if (S.menu.items.length) {
      const items = S.menu.items;
      const first = Math.min(Math.max(0, S.menu.sel - MENU_ROWS + 1), Math.max(0, items.length - MENU_ROWS));
      const view = items.slice(first, first + MENU_ROWS);
      const lw = Math.max(...view.map((i) => i.label.length));
      geo.menuTop = lines.length;
      geo.menuFirst = first;
      geo.menuCount = view.length;
      view.forEach((it, i) => {
        const t = `${it.label.padEnd(lw)}  ${it.desc || ''}`;
        lines.push(fit(first + i === S.menu.sel ? k.cyan(`  ${t}`) : k.gray(`  ${t}`), w));
      });
      if (items.length > view.length) lines.push(k.gray(`  ↕ ${items.length} items`));
    } else {
      for (const p of panel) lines.push(fit(p, w));
      if (!S.panelFocus) {
        if (S.hint && Date.now() < S.hint.until) lines.push(fit(`  ${k.yellow(S.hint.msg)}`, w));
        else lines.push(fit(hooks.footer?.(w) || '', w));
      }
    }
    geo.height = lines.length;
    return { lines, caret: { row: caret.row, col: caret.col }, geo };
  }

  // The escape string that erases the region and draws it again.
  function frameStr() {
    let { lines, caret, geo } = region();
    const max = rows() - 1;
    if (lines.length > max) {
      const cut = lines.length - max;
      lines = lines.slice(cut);
      geo.cut = cut; // lines scrolled off the top: a dialog adds this back to a click row
      if (caret) caret = { ...caret, row: Math.max(0, caret.row - cut) };
      if (geo.inputTop >= 0) geo.inputTop -= cut;
      if (geo.menuTop >= 0) geo.menuTop -= cut;
      geo.height = lines.length;
    }
    S.geo = geo;
    let s = '\x1b[?25l';
    if (S.drawn) s += `${S.caretRow ? `\x1b[${S.caretRow}A` : ''}\r`;
    s += '\x1b[J';
    if (!lines.length) { S.drawn = false; S.caretRow = 0; return s; }
    s += lines.join('\n');
    const last = lines.length - 1;
    const target = caret ? caret.row : last;
    if (last > target) s += `\x1b[${last - target}A`;
    s += '\r';
    if (caret?.col) s += `\x1b[${caret.col}C`;
    if (caret) s += '\x1b[?25h';
    S.drawn = true;
    S.caretRow = target;
    return s;
  }
  function render() {
    S.renderQueued = false;
    if (!S.started) return;
    if (S.view) return drawView();
    output.write(`\x1b[?2026h${frameStr()}\x1b[?2026l`);
  }
  function soon() {
    if (S.renderQueued) return;
    S.renderQueued = true;
    setImmediate(render);
  }

  function print(textOut) {
    if (!S.started) { output.write(`${textOut}\n`); return; }
    if (S.view) { S.viewLog.push(textOut); return; }
    let s = '\x1b[?2026h';
    if (S.drawn) s += `${S.caretRow ? `\x1b[${S.caretRow}A` : ''}\r\x1b[J`;
    S.drawn = false;
    s += `${textOut}\n`;
    s += `${frameStr()}\x1b[?2026l`;
    output.write(s);
  }

  // ── full-screen views (alternate screen) ──
  function drawView() {
    const lines = S.view.render(cols(), rows()).slice(0, rows());
    output.write(`\x1b[?2026h\x1b[?25l\x1b[H${lines.map((l) => `${fit(l, cols() - 1)}\x1b[K`).join('\r\n')}\x1b[J\x1b[?2026l`);
  }
  function openView(view) {
    if (!S.started) return Promise.resolve();
    return new Promise((resolve) => {
      S.view = { ...view, resolve };
      output.write('\x1b[?1049h');
      drawView();
    });
  }
  function closeView() {
    const v = S.view;
    S.view = null;
    output.write('\x1b[?1049l');
    const logs = S.viewLog.splice(0);
    for (const l of logs) print(l);
    render();
    v.resolve();
  }

  // ── keys ──
  // Pasted text: long pastes become a chip, [Pasted text #1 +40 lines], and the text itself
  // goes in when the line is sent. A paste that fits the box is typed in as it is.
  function paste(raw) {
    if (S.view || S.captured || S.search) return;
    let t = String(raw).replace(/\r\n?/g, '\n');
    if (!t) return;
    const lines = t.replace(/\n$/, '').split('\n').length;
    if (t.length > PASTE_CHARS || lines > PASTE_LINES) {
      t = t.replace(/\n$/, '');
      const id = ++S.pasteSeq;
      S.pastes.set(id, t);
      ed.insert(lines > 1 ? `[Pasted text #${id} +${lines} lines]` : `[Pasted text #${id}]`);
    } else ed.insert(t);
    S.recall = false;
    refreshMenu();
    soon();
  }
  const expandPastes = (t) => t.replace(PASTE_CHIP, (m, id) => (S.pastes.has(Number(id)) ? S.pastes.get(Number(id)) : m));

  function submit() {
    // "\" + Enter = new line
    if (ed.chars[ed.pos - 1] === '\\' && ed.pos === ed.chars.length) { ed.backspace(); ed.insert('\n'); return; }
    let t = expandPastes(text());
    const stripped = t.replace(INVISIBLE, '');
    const hidden = t.length - stripped.length;
    t = stripped;
    ed.reset();
    S.pastes.clear();
    S.hi = -1;
    S.draft = null;
    S.menu.dismissed = null;
    if (S.question) {
      const q = S.question;
      S.question = null;
      print(`${q.text.replace(/^\n+/, '').replace(/\s*›\s*$/, '')} ${k.gray('›')} ${t || k.gray('(Enter)')}`);
      q.resolve(t.trim());
      return;
    }
    if (!t.trim()) { hooks.emptySubmit?.(); return; }
    if (hidden) print(k.gray(`Removed ${hidden} invisible character${hidden > 1 ? 's' : ''} from your prompt`));
    if (S.history[S.history.length - 1] !== t) { S.history.push(t); if (S.history.length > HISTORY_MAX) S.history.shift(); hooks.history?.(t); }
    hooks.submit?.(t);
  }
  function historyMove(d) {
    if (!S.history.length) return;
    if (S.hi === -1) { if (d > 0) return; S.draft = text(); S.hi = S.history.length; }
    S.hi = Math.max(0, Math.min(S.history.length, S.hi + d));
    if (S.hi === S.history.length) { setText(S.draft || ''); S.hi = -1; } else setText(S.history[S.hi]);
  }
  // Esc Esc on text: the text goes to history (Up brings it back) and the box is empty.
  function clearToHistory() {
    const t = text();
    if (t.trim() && S.history[S.history.length - 1] !== t) S.history.push(t);
    S.hi = -1;
    ed.set('');
  }
  function acceptMenuItem(it) {
    if (text() !== it.line) setText(it.line);
    if (!it.submit) { refreshMenu(); soon(); return; }
    submit();
    refreshMenu();
    soon();
  }

  // ── history search (Ctrl+R) ──
  function searchKey(s, key) {
    const name = key.name;
    const q = S.search;
    const matches = searchMatches(q.q);
    const accept = () => {
      const m = matches[q.n];
      S.search = null;
      if (m != null) setText(m); else setText(q.orig);
    };
    if (key.ctrl && name === 'c') { S.search = null; setText(q.orig); }
    else if (key.ctrl && name === 'r') q.n = Math.min(q.n + 1, Math.max(0, matches.length - 1));
    else if (name === 'escape' || name === 'tab') accept();
    else if (isEnter(name)) { accept(); refreshMenu(); render(); submit(); return; }
    else if (name === 'backspace') {
      if (!q.q) { S.search = null; setText(q.orig); } else { q.q = Array.from(q.q).slice(0, -1).join(''); q.n = 0; }
    } else if (['up', 'down', 'left', 'right', 'home', 'end'].includes(name)) accept();
    else if (s && !key.ctrl && !key.meta && !/^[\x00-\x08\x0b-\x1f\x7f]/.test(s)) { q.q += s; q.n = 0; }
    refreshMenu();
    soon();
  }

  // ── mouse ──
  // A click in the box moves the cursor to the cell clicked; a click on a menu row takes it.
  // The terminal reports where the click was on the screen, not in our region, so we ask for
  // the cursor position (it sits on the caret row after every draw) and work out the offset.
  function onMouse(ev) {
    if (!S.mouse || S.view) return;
    if (ev.wheel || ev.motion || !ev.press || ev.button !== 0) return;
    if (ev.shift) return; // Shift+click is the terminal's own selection
    S.clicks.push(ev);
    S.awaitUntil = Date.now() + 500;
    if (S.clicks.length > 4) S.clicks.shift();
    output.write('\x1b[6n');
  }
  function onCursor({ row }) {
    const ev = S.clicks.shift();
    if (!ev || !S.geo) return;
    const regionTop = row - S.caretRow; // screen row (1-based) of the region's first line
    const r = ev.y - regionTop;
    const geo = S.geo;
    if (r < 0 || r >= geo.height) return;
    if (S.captured) {
      const res = S.captured.onMouse?.({ ...ev, row: r + geo.cut, col: ev.x - 1 });
      if (res && 'done' in res) S.captured.finish(res.done); else if (res) render();
      return;
    }
    if (S.search) return;
    if (geo.menuTop >= 0 && r >= geo.menuTop && r < geo.menuTop + geo.menuCount) {
      const idx = geo.menuFirst + (r - geo.menuTop);
      S.menu.sel = idx;
      acceptMenuItem(S.menu.items[idx]);
      return;
    }
    if (geo.inputTop >= 0 && r >= geo.inputTop && r < geo.inputTop + geo.rows.length) {
      ed.click(inputWidth(), r - geo.inputTop, Math.max(0, ev.x - 1 - 2));
      S.recall = false;
      soon();
    }
  }

  function onKey(s, key = {}) {
    const name = key.name;
    if (S.view) {
      if (key.ctrl && (name === 'c' || name === 'o')) return closeView();
      const r = S.view.onKey ? S.view.onKey(s, key) : (name === 'escape' || s === 'q' ? 'close' : null);
      if (r === 'close') return closeView();
      return drawView();
    }
    if (S.captured) { S.captured.onKey(s, key); return; }
    if (S.search) return searchKey(s, key);
    if (hooks.key?.(s, key)) return;
    if (S.panelFocus) {
      if (isEnter(name)) { S.panelFocus = false; hooks.panelOpen?.(); return soon(); }
      if (name === 'escape' || name === 'up') { S.panelFocus = false; return soon(); }
      if (name === 'down') return;
      S.panelFocus = false; // any other key goes back to the input
    }

    const wasRecall = S.recall;
    S.recall = false;
    if (name !== 'escape') S.lastEsc = 0;
    if (!(key.ctrl && name === 'd')) S.lastCtrlD = 0;

    // Ctrl+X, then a key.
    if (S.chord && Date.now() - S.chord < CHORD_MS) {
      S.chord = 0;
      if (key.ctrl && name === 'e') { openEditor(); return soon(); }
      if (name === 'escape') return soon();
    }

    const items = S.menu.items;
    if (items.length) {
      const it = items[S.menu.sel];
      if (name === 'up' || name === 'down') {
        S.menu.sel = (S.menu.sel + (name === 'down' ? 1 : items.length - 1)) % items.length;
        return soon();
      }
      if (name === 'tab' || (name === 'right' && ghostText())) { setText(it.line); refreshMenu(); return soon(); }
      if (name === 'escape') { S.menu.dismissed = text(); S.menu.items = []; return soon(); }
      if (isEnter(name) && name !== 'enter' && text() !== it.line) {
        setText(it.line);
        if (!it.submit) { refreshMenu(); return soon(); }
      }
    }

    // Vim mode (/vim): Esc → normal mode, motions and edits on the input line.
    if (hooks.vim?.() && !S.question) {
      S.vim = S.vim || newVim(ed.chars, ed.pos);
      const r = vimKey({ ...S.vim, chars: ed.chars, pos: ed.pos }, s, key);
      if (r.handled) {
        S.vim = r.state;
        ed.adopt(r.state.chars, r.state.pos);
        if (r.submit) { S.vim = null; submit(); }
        return soon();
      }
    } else if (S.vim) S.vim = null;

    if (key.ctrl && name === 'c') {
      if (S.question) { const q = S.question; S.question = null; q.resolve(null); hooks.interrupt?.(); }
      else if (hooks.busy?.()) hooks.interrupt?.();
      else if (ed.chars.length) {
        // The draft is not lost: Up on the empty box brings it back.
        if (text().trim()) { S.drafts.push(text()); if (S.drafts.length > 10) S.drafts.shift(); S.recall = true; }
        ed.set('');
      } else if (Date.now() - S.lastCtrlC < 1500) return hooks.exit?.();
      else { S.lastCtrlC = Date.now(); print(k.gray('Press Ctrl+C again to exit')); }
      refreshMenu();
      return soon();
    }
    if (name === 'escape') {
      if (S.question) { const q = S.question; S.question = null; q.resolve(null); hooks.interrupt?.(); }
      else if (hooks.busy?.()) hooks.interrupt?.();
      else if (ed.chars.length) {
        if (Date.now() - S.lastEsc < DOUBLE_MS) { S.lastEsc = 0; clearToHistory(); }
        else { S.lastEsc = Date.now(); flash('Esc again to clear'); }
      } else if (Date.now() - S.lastEsc < DOUBLE_MS) { S.lastEsc = 0; hooks.rewind?.(); }
      else S.lastEsc = Date.now();
      refreshMenu();
      return soon();
    }

    const iw = inputWidth();
    if (key.ctrl && name === 'd') {
      if (ed.chars.length) ed.deleteForward();
      else if (Date.now() - S.lastCtrlD < DOUBLE_MS) return hooks.exit?.();
      else { S.lastCtrlD = Date.now(); flash('Press Ctrl+D again to exit', DOUBLE_MS); }
    } else if (s === '\x1f') { if (!ed.undo()) flash('Nothing to undo'); } // Ctrl+_
    else if (name === 'enter' && !key.meta) ed.insert('\n'); // Ctrl+J
    else if (isEnter(name)) {
      if (key.meta || key.shift) ed.insert('\n');
      else submit();
    } else if (name === 'backspace') {
      if (key.meta || key.ctrl) ed.killWordBack();
      else ed.backspace();
    } else if (name === 'delete') {
      if (key.meta || key.ctrl) ed.killWordForward(); else ed.deleteForward();
    } else if (name === 'left') { if (key.ctrl || key.meta) ed.wordLeft(); else ed.left(); }
    else if (name === 'right') { if (key.ctrl || key.meta) ed.wordRight(); else ed.right(); }
    else if (key.meta && name === 'b') ed.wordLeft();
    else if (key.meta && name === 'f') ed.wordRight();
    else if (key.meta && name === 'd') ed.killWordForward();
    else if (key.meta && name === 'y') ed.yankPop();
    else if (name === 'home') { if (key.ctrl) ed.textStart(); else ed.lineStart(); }
    else if (name === 'end') { if (key.ctrl) ed.textEnd(); else ed.lineEnd(); }
    else if (key.ctrl && name === 'a') ed.lineStart();
    else if (key.ctrl && name === 'e') ed.lineEnd();
    else if (key.ctrl && name === 'u') ed.killToLineStart();
    else if (key.ctrl && name === 'k') ed.killToLineEnd();
    else if (key.ctrl && name === 'w') ed.killWordBackSpace();
    else if (key.ctrl && name === 'y') ed.yank();
    else if (key.ctrl && name === 't') ed.transpose(); // when no action is bound to it (see keys.js)
    else if (key.ctrl && name === 'l') { output.write('\x1b[2J\x1b[3J\x1b[H'); S.drawn = false; }
    else if (key.ctrl && name === 'r') {
      if (S.history.length) { S.search = { q: '', n: 0, orig: text() }; }
    } else if (key.ctrl && name === 'g') openEditor();
    else if (key.ctrl && name === 'x') S.chord = Date.now();
    else if (key.ctrl && name === 's') {
      if (ed.chars.length) { S.stash = text(); ed.set(''); flash('Stashed · Ctrl+S on an empty box brings it back'); }
      else if (S.stash) { ed.set(S.stash); S.stash = ''; }
    } else if (name === 'up' || (key.ctrl && name === 'p')) {
      if (!ed.vertical(-1, iw)) {
        const back = !ed.chars.length && hooks.unqueue?.();
        if (back) setText(back);
        else if (wasRecall && !ed.chars.length && S.drafts.length) setText(S.drafts.pop());
        else historyMove(-1);
      }
    } else if (name === 'down' || (key.ctrl && name === 'n')) {
      if (!ed.vertical(1, iw)) {
        if (S.hi === -1 && !ed.chars.length && (hooks.panel?.(cols(), S.frame, false) || []).length) S.panelFocus = true;
        else historyMove(1);
      }
    } else if (name === 'tab') { /* nothing to complete */ }
    else if (s && !key.ctrl && !key.meta && !/^[\x00-\x08\x0b-\x1f\x7f]/.test(s)) {
      // Typing past a draft that was just cleared: it is gone for good.
      if (wasRecall) S.drafts.length = 0;
      ed.insert(s.replace(/\r\n?/g, '\n'));
    }
    refreshMenu();
    soon();
  }

  // The prompt in $VISUAL / $EDITOR (Ctrl+G, Ctrl+X Ctrl+E).
  function openEditor() {
    if (!hooks.editor) { flash('No editor available'); return; }
    Promise.resolve(hooks.editor(text())).then((res) => {
      if (typeof res === 'string') ed.set(res.replace(/\n+$/, ''));
      refreshMenu();
      render();
    }).catch(() => { flash('The editor could not be started'); });
  }

  let tick = null;
  let keys = null;
  let onData = null;
  let onResize = null;
  const resetModes = () => { try { output.write(`${MODES.paste[1]}${MODES.mouse[1]}\x1b[?25h`); } catch { /* closed */ } };
  const api = {
    get started() { return S.started; },
    get input() { return text(); },
    get cursor() { return ed.pos; },
    get vimMode() { return S.vim?.mode || 'insert'; },
    get geometry() { return { caretRow: S.caretRow, ...S.geo }; },
    insertText(t) { ed.insert(t); },
    set hooks(h) { hooks = h; },
    start() {
      if (S.started) return api;
      S.started = true;
      // Raw input goes through a filter first: mouse reports, pastes and the cursor reply are
      // taken out, the rest reaches Node's keypress parser.
      keys = new PassThrough();
      const filter = createInputFilter({
        onMouse,
        onPaste: paste,
        onCursor,
        awaitingCursor: () => S.clicks.length > 0 && Date.now() < S.awaitUntil,
      });
      const decoder = new StringDecoder('utf8');
      onData = (chunk) => {
        const rest = filter.feed(typeof chunk === 'string' ? chunk : decoder.write(chunk));
        if (rest) keys.write(rest);
      };
      readline.emitKeypressEvents(keys);
      keys.on('keypress', onKey);
      input.setRawMode?.(true);
      input.on('data', onData);
      input.resume?.();
      // Bracketed paste: a pasted Enter is a new line, not a submit.
      output.write(MODES.paste[0] + (S.mouse ? MODES.mouse[0] : ''));
      process.on('exit', resetModes); // a crash must not leave the terminal reporting the mouse
      if (output.on) { onResize = () => soon(); output.on('resize', onResize); }
      tick = setInterval(() => {
        S.frame++;
        if (S.view) drawView();
        else if ((hooks.status?.(cols(), S.frame) || []).length || (hooks.busy?.() && (hooks.panel?.(cols(), S.frame, false) || []).length)) render();
      }, 120);
      render();
      return api;
    },
    stop() {
      if (!S.started) return;
      clearInterval(tick);
      if (S.view) output.write('\x1b[?1049l');
      if (S.drawn) output.write(`${S.caretRow ? `\x1b[${S.caretRow}A` : ''}\r\x1b[J`);
      output.write(`${MODES.paste[1]}${MODES.mouse[1]}\x1b[?25h`);
      process.off('exit', resetModes);
      if (onResize) output.off?.('resize', onResize);
      S.started = false;
      S.drawn = false;
      S.clicks = [];
      input.off('data', onData);
      keys?.off('keypress', onKey);
      keys?.destroy();
      keys = null;
      input.setRawMode?.(false);
      input.pause?.();
    },
    print,
    render: soon,
    renderNow: render,
    key: onKey,
    paste,
    mouse: onMouse,
    cursorReply: onCursor,
    flash,
    setText(t) { setText(t); refreshMenu(); soon(); },
    setHistory(list) { S.history = [...list].slice(-HISTORY_MAX); },
    get history() { return [...S.history]; },
    setMouse(on) {
      if (S.mouse === !!on) return;
      S.mouse = !!on;
      if (S.started) output.write(S.mouse ? MODES.mouse[0] : MODES.mouse[1]);
    },
    setQueued(list) { S.queued = [...list]; soon(); },
    setPrompt(on) { S.showPrompt = on; soon(); },
    ask(question) {
      return new Promise((resolve) => {
        S.question = { text: question, resolve };
        S.menu.items = [];
        soon();
      });
    },
    // mouseFn({ row, col, x, y }) is optional: a click inside the dialog; same result as keyFn.
    capture(renderFn, keyFn, mouseFn) {
      return new Promise((resolve) => {
        const finish = (v) => { S.captured = null; render(); resolve(v); };
        S.captured = {
          finish,
          render: renderFn,
          onMouse: mouseFn,
          onKey: (s, key) => {
            if (key.ctrl && key.name === 'c') return finish(null);
            const r = keyFn(key, s);
            if (r && 'done' in r) return finish(r.done);
            render();
          },
        };
        S.menu.items = [];
        render();
      });
    },
    openView,
    // Closes the open dialog from outside (an answer that came from the phone).
    cancelCapture(v = null) { S.captured?.finish(v); },
    get viewOpen() { return !!S.view; },
  };
  return api;
}

// ── module-level screen and fallbacks ───────────────────────────────────
let screen = null;
let lines = null; // line reader for pipes
export function startScreen(opts = {}) {
  screen = createScreen(opts).start();
  return screen;
}
export function useScreen(s) { screen = s; } // tests
export function getScreen() { return screen?.started ? screen : null; }
export function stopScreen() { screen?.stop(); }

// Everything printed to the transcript also goes to listeners (the session recorder).
// Quiet mode (orc -p) prints nothing but the final answer.
const listeners = new Set();
let quiet = false;
export function onLog(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function setQuiet(on) { quiet = on; }
export function log(...args) {
  const t = args.join(' ');
  for (const fn of listeners) fn(t);
  if (quiet) return;
  if (screen?.started) screen.print(t);
  else console.log(t);
}

// Print without recording (replaying a saved conversation).
export function show(t) {
  if (quiet) return;
  if (screen?.started) screen.print(t);
  else console.log(t);
}

// Hand the terminal to an interactive program (a login, an editor), then take it back.
export async function suspended(fn) {
  const scr = screen?.started ? screen : null;
  scr?.stop();
  try { return await fn(); } finally { scr?.start(); }
}

// Plain mode: show progress as lines so pipes and logs still tell what is happening.
export function note(t) {
  if (!screen?.started && !quiet) console.log(k.gray(t));
}

function lineReader() {
  if (lines) return lines;
  const queue = [];
  let waiter = null;
  let closed = false;
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (l) => { if (waiter) { const w = waiter; waiter = null; w(l.trim()); } else queue.push(l.trim()); });
  rl.on('close', () => { closed = true; if (waiter) { const w = waiter; waiter = null; w(null); } });
  lines = {
    ask(q) {
      process.stdout.write(q);
      if (queue.length) { const l = queue.shift(); process.stdout.write(`${l}\n`); return Promise.resolve(l); }
      if (closed) { process.stdout.write('\n'); return Promise.resolve(null); }
      return new Promise((r) => { waiter = (v) => { if (v !== null) process.stdout.write(`${v}\n`); r(v); }; });
    },
    close() { rl.close(); },
  };
  return lines;
}

// Resolves to the trimmed answer, or null when cancelled (Esc / end of input).
export function ask(question) {
  if (screen?.started) return screen.ask(question);
  return lineReader().ask(question);
}
export function closeInput() { lines?.close(); stopScreen(); }

// A widget that takes over the input area: render() returns lines; onKey(key, s) returns
// { done: value } to close, anything else to redraw. Resolves undefined without a terminal.
// onMouse({ row, col }) is optional and answers a click inside the widget the same way.
export function interactive({ render, onKey, onMouse }) {
  if (!screen?.started) return Promise.resolve(undefined);
  return screen.capture(render, onKey, onMouse);
}
