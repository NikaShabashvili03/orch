// Terminal UI, built the way Claude Code's works: the transcript scrolls above, and a
// live region stays at the bottom: what is running, queued messages, the input box, the
// "/" menu and a footer. You can type while agents work; Esc stops them.
// Without a terminal (pipes, CI) it falls back to plain line-by-line I/O.
import readline from 'node:readline';
import { newVim, vimKey } from './vim.js';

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

// ── the screen ──────────────────────────────────────────────────────────
// hooks: { submit(text), interrupt(), busy(), exit(), status(cols, frame) → lines,
//          footer(cols) → string, key(s, key) → handled, unqueue() → text|undefined }
export function createScreen({ input = process.stdin, output = out, prompt = true } = {}) {
  const S = {
    chars: [], pos: 0, history: [], hi: -1, draft: null,
    menu: { items: [], sel: 0, dismissed: null },
    question: null, captured: null, view: null, viewLog: [],
    queued: [], drawn: false, caretRow: 0, frame: 0, started: false, pasting: false,
    showPrompt: prompt, lastCtrlC: 0, renderQueued: false, panelFocus: false,
  };
  let hooks = {};
  const cols = () => Math.max(30, output.columns || 100);
  const rows = () => Math.max(12, output.rows || 30);
  const text = () => S.chars.join('');
  const setText = (t) => { S.chars = Array.from(t); S.pos = S.chars.length; };

  // Input box rows (the text wraps), and where the caret is.
  function layoutInput(width) {
    const rowsOut = [''];
    let r = 0;
    let c = 0;
    let caret = [0, 0];
    for (let i = 0; i <= S.chars.length; i++) {
      if (i === S.pos) caret = [r, c];
      if (i === S.chars.length) break;
      const ch = S.chars[i];
      if (ch === '\n') { rowsOut.push(''); r++; c = 0; continue; }
      if (c >= width) { rowsOut.push(''); r++; c = 0; if (i === S.pos) caret = [r, 0]; }
      rowsOut[r] += ch;
      c++;
    }
    return { rows: rowsOut, caretRow: caret[0], caretCol: caret[1] };
  }

  function refreshMenu() {
    const line = text();
    if (S.question || S.captured) { S.menu.items = []; return; }
    if (S.menu.dismissed !== null && S.menu.dismissed !== line) S.menu.dismissed = null;
    const items = (S.menu.dismissed === null && suggester?.(line)) || [];
    const same = items.length === S.menu.items.length && items.every((it, i) => it.line === S.menu.items[i].line);
    if (!same) S.menu.sel = 0;
    S.menu.items = items;
  }

  function region() {
    const c = cols();
    const w = c - 1;
    if (S.captured) return { lines: S.captured.render(c).map((l) => fit(l, w)), caret: null };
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
    if (!S.showPrompt && !S.question) return { lines, caret: null };
    if (lines.length) lines.push('');
    lines.push(k.gray('─'.repeat(w)));
    const L = layoutInput(w - 2);
    const top = lines.length;
    L.rows.forEach((r, i) => lines.push(`${i ? '  ' : `${k.bold('›')} `}${r}`));
    if (!S.chars.length && !S.question) lines[top] += k.gray(hooks.placeholder?.() || '');
    lines.push(k.gray('─'.repeat(w)));
    const panel = hooks.panel?.(c, S.frame, S.panelFocus) || [];
    if (!panel.length) S.panelFocus = false;
    if (S.menu.items.length) {
      const items = S.menu.items;
      const first = Math.min(Math.max(0, S.menu.sel - MENU_ROWS + 1), Math.max(0, items.length - MENU_ROWS));
      const view = items.slice(first, first + MENU_ROWS);
      const lw = Math.max(...view.map((i) => i.label.length));
      view.forEach((it, i) => {
        const t = `${it.label.padEnd(lw)}  ${it.desc || ''}`;
        lines.push(fit(first + i === S.menu.sel ? k.cyan(`  ${t}`) : k.gray(`  ${t}`), w));
      });
      if (items.length > view.length) lines.push(k.gray(`  ↕ ${items.length} items`));
    } else {
      for (const p of panel) lines.push(fit(p, w));
      if (!S.panelFocus) lines.push(fit(hooks.footer?.(w) || '', w));
    }
    return { lines, caret: { row: top + L.caretRow, col: 2 + L.caretCol } };
  }

  // The escape string that erases the region and draws it again.
  function frameStr() {
    let { lines, caret } = region();
    const max = rows() - 1;
    if (lines.length > max) {
      const cut = lines.length - max;
      lines = lines.slice(cut);
      if (caret) caret = { ...caret, row: Math.max(0, caret.row - cut) };
    }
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
  function insert(t) {
    const add = Array.from(t);
    S.chars.splice(S.pos, 0, ...add);
    S.pos += add.length;
  }
  function submit() {
    const t = text();
    if (S.chars[S.pos - 1] === '\\' && S.pos === S.chars.length) { S.chars[S.pos - 1] = '\n'; return; } // "\" + Enter = new line
    S.chars = [];
    S.pos = 0;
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
    if (S.history[S.history.length - 1] !== t) S.history.push(t);
    hooks.submit?.(t);
  }
  function historyMove(d) {
    if (!S.history.length) return;
    if (S.hi === -1) { if (d > 0) return; S.draft = text(); S.hi = S.history.length; }
    S.hi = Math.max(0, Math.min(S.history.length, S.hi + d));
    if (S.hi === S.history.length) { setText(S.draft || ''); S.hi = -1; } else setText(S.history[S.hi]);
  }
  function wordLeft() {
    let i = S.pos;
    while (i > 0 && /\s/.test(S.chars[i - 1])) i--;
    while (i > 0 && !/\s/.test(S.chars[i - 1])) i--;
    return i;
  }

  function onKey(s, key = {}) {
    const name = key.name;
    if (name === 'paste-start') { S.pasting = true; return; }
    if (name === 'paste-end') { S.pasting = false; refreshMenu(); soon(); return; }
    if (S.view) {
      if (key.ctrl && (name === 'c' || name === 'o')) return closeView();
      const r = S.view.onKey ? S.view.onKey(s, key) : (name === 'escape' || s === 'q' ? 'close' : null);
      if (r === 'close') return closeView();
      return drawView();
    }
    if (S.captured) { S.captured.onKey(s, key); return; }
    if (S.pasting) {
      if (isEnter(name)) insert('\n');
      else if (s && !key.ctrl && !key.meta) insert(s.replace(/\r\n?/g, '\n'));
      soon();
      return;
    }
    if (hooks.key?.(s, key)) return;
    if (S.panelFocus) {
      if (isEnter(name)) { S.panelFocus = false; hooks.panelOpen?.(); return soon(); }
      if (name === 'escape' || name === 'up') { S.panelFocus = false; return soon(); }
      if (name === 'down') return;
      S.panelFocus = false; // any other key goes back to the input
    }

    const items = S.menu.items;
    if (items.length) {
      const it = items[S.menu.sel];
      if (name === 'up' || name === 'down') {
        S.menu.sel = (S.menu.sel + (name === 'down' ? 1 : items.length - 1)) % items.length;
        return soon();
      }
      if (name === 'tab') { setText(it.line); refreshMenu(); return soon(); }
      if (name === 'escape') { S.menu.dismissed = text(); S.menu.items = []; return soon(); }
      if (isEnter(name) && text() !== it.line) {
        setText(it.line);
        if (!it.submit) { refreshMenu(); return soon(); }
      }
    }

    // Vim mode (/vim): Esc → normal mode, motions and edits on the input line.
    if (hooks.vim?.() && !S.question) {
      S.vim = S.vim || newVim(S.chars, S.pos);
      const r = vimKey({ ...S.vim, chars: S.chars, pos: S.pos }, s, key);
      if (r.handled) {
        S.vim = r.state;
        S.chars = [...r.state.chars];
        S.pos = r.state.pos;
        if (r.submit) { S.vim = null; submit(); }
        return soon();
      }
    } else if (S.vim) S.vim = null;

    if (key.ctrl && name === 'c') {
      if (S.question) { const q = S.question; S.question = null; q.resolve(null); hooks.interrupt?.(); }
      else if (hooks.busy?.()) hooks.interrupt?.();
      else if (S.chars.length) setText('');
      else if (Date.now() - S.lastCtrlC < 1500) return hooks.exit?.();
      else { S.lastCtrlC = Date.now(); print(k.gray('Press Ctrl+C again to exit')); }
      refreshMenu();
      return soon();
    }
    if (name === 'escape') {
      if (S.question) { const q = S.question; S.question = null; q.resolve(null); hooks.interrupt?.(); }
      else if (hooks.busy?.()) hooks.interrupt?.();
      else if (S.chars.length) setText('');
      refreshMenu();
      return soon();
    }
    if (key.ctrl && name === 'd') { if (!S.chars.length) return hooks.exit?.(); S.chars.splice(S.pos, 1); }
    else if (isEnter(name)) {
      if (key.meta || key.shift) insert('\n');
      else submit();
    } else if (name === 'backspace') {
      if (key.meta || key.ctrl) { const i = wordLeft(); S.chars.splice(i, S.pos - i); S.pos = i; }
      else if (S.pos > 0) { S.chars.splice(S.pos - 1, 1); S.pos--; }
    } else if (name === 'delete') S.chars.splice(S.pos, 1);
    else if (name === 'left') S.pos = key.ctrl || key.meta ? wordLeft() : Math.max(0, S.pos - 1);
    else if (name === 'right') S.pos = Math.min(S.chars.length, S.pos + 1);
    else if (name === 'home' || (key.ctrl && name === 'a')) S.pos = 0;
    else if (name === 'end' || (key.ctrl && name === 'e')) S.pos = S.chars.length;
    else if (key.ctrl && name === 'u') { S.chars.splice(0, S.pos); S.pos = 0; }
    else if (key.ctrl && name === 'k') S.chars.splice(S.pos);
    else if (key.ctrl && name === 'w') { const i = wordLeft(); S.chars.splice(i, S.pos - i); S.pos = i; }
    else if (key.ctrl && name === 'l') { output.write('\x1b[2J\x1b[3J\x1b[H'); S.drawn = false; }
    else if (name === 'up') {
      const back = !S.chars.length && hooks.unqueue?.();
      if (back) setText(back);
      else historyMove(-1);
    } else if (name === 'down') {
      if (S.hi === -1 && !S.chars.length && (hooks.panel?.(cols(), S.frame, false) || []).length) S.panelFocus = true;
      else historyMove(1);
    }
    else if (name === 'tab') { /* nothing to complete */ }
    else if (s && !key.ctrl && !key.meta && !/^[\x00-\x08\x0b-\x1f\x7f]/.test(s)) insert(s.replace(/\r\n?/g, '\n'));
    refreshMenu();
    soon();
  }

  let tick = null;
  const api = {
    get started() { return S.started; },
    get input() { return text(); },
    get vimMode() { return S.vim?.mode || 'insert'; },
    insertText(t) { insert(t); },
    set hooks(h) { hooks = h; },
    start() {
      if (S.started) return api;
      S.started = true;
      readline.emitKeypressEvents(input);
      input.setRawMode?.(true);
      input.on('keypress', onKey);
      input.resume?.();
      output.write('\x1b[?2004h'); // bracketed paste: a pasted Enter is a new line, not a submit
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
      output.write('\x1b[?2004l\x1b[?25h');
      S.started = false;
      S.drawn = false;
      input.off('keypress', onKey);
      input.setRawMode?.(false);
      input.pause?.();
    },
    print,
    render: soon,
    renderNow: render,
    key: onKey,
    setText(t) { setText(t); refreshMenu(); soon(); },
    setQueued(list) { S.queued = [...list]; soon(); },
    setPrompt(on) { S.showPrompt = on; soon(); },
    ask(question) {
      return new Promise((resolve) => {
        S.question = { text: question, resolve };
        S.menu.items = [];
        soon();
      });
    },
    capture(renderFn, keyFn) {
      return new Promise((resolve) => {
        const finish = (v) => { S.captured = null; render(); resolve(v); };
        S.captured = {
          finish,
          render: renderFn,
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
export function interactive({ render, onKey }) {
  if (!screen?.started) return Promise.resolve(undefined);
  return screen.capture(render, onKey);
}
