// The text of the prompt box, as a small editor: cursor movement by character, word, line and
// visual row, kill ring and yank, undo, and the mapping between screen cells and text
// positions (so a mouse click can place the cursor). No terminal here: ui.js draws, this decides.
//
// Positions are indexes into `chars`, an array of code points.

// Display width of one character: 0 for combining marks, 2 for wide (CJK, emoji), else 1.
export function cw(ch) {
  const c = ch.codePointAt(0);
  if (c < 0x20 || (c >= 0x7f && c < 0xa0)) return 0;
  if (c < 0x300) return 1;
  if (/\p{M}/u.test(ch) || c === 0x200b || c === 0x200d || (c >= 0xfe00 && c <= 0xfe0f)) return 0;
  if (
    (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1f64f) || (c >= 0x1f900 && c <= 0x1f9ff) ||
    (c >= 0x20000 && c <= 0x3fffd)
  ) return 2;
  return 1;
}

export const strWidth = (s) => { let n = 0; for (const ch of s) n += cw(ch); return n; };

// Alt+B / Alt+F / Alt+D: letters and digits only, so "_ . /" separate words (src/utils/foo.ts).
const isWordChar = (ch) => /[\p{L}\p{N}]/u.test(ch);
const isSpace = (ch) => /\s/.test(ch);

// Rows of the wrapped text: [{ start, end, cols }]: chars[start..end) are drawn on the row,
// `cols` is their width. A "\n" ends a row and is not part of any row.
export function layout(chars, width) {
  const w = Math.max(1, width);
  let row = { start: 0, end: 0, cols: 0 };
  const rows = [row];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\n') { row.end = i; row = { start: i + 1, end: i + 1, cols: 0 }; rows.push(row); continue; }
    const cwi = cw(ch);
    if (row.cols + cwi > w && row.cols > 0) { row = { start: i, end: i, cols: 0 }; rows.push(row); }
    row.cols += cwi;
    row.end = i + 1;
  }
  return rows;
}

// Row index and column (in cells) of a position.
export function caretOf(chars, rows, pos) {
  let r = 0;
  for (let i = 0; i < rows.length; i++) { if (rows[i].start <= pos) r = i; else break; }
  let col = 0;
  for (let i = rows[r].start; i < pos && i < rows[r].end; i++) col += cw(chars[i]);
  return { row: r, col };
}

// The position a click at (row, col) lands on; beyond the end of a row it is the row's end.
export function posAtCell(chars, rows, row, col) {
  const r = rows[Math.max(0, Math.min(rows.length - 1, row))];
  let acc = 0;
  for (let i = r.start; i < r.end; i++) {
    const w = cw(chars[i]);
    if (acc + w > col) return i;
    acc += w;
  }
  return r.end;
}

const UNDO_LIMIT = 100;
const RING_LIMIT = 10;
// Pasted-text and image chips behave as one character when you delete over them.
export const CHIP = /\[(?:Pasted text #\d+(?: \+\d+ lines)?|Image #\d+)\]/gu;

export class Editor {
  constructor(text = '') {
    this.chars = Array.from(text);
    this.pos = this.chars.length;
    this.undoStack = [];
    this.redoStack = [];
    this.ring = []; // killed text, newest first
    this.lastKind = '';
    this.goalCol = null; // column kept while moving up and down over short rows
    this.yankLen = 0;
    this.yankIdx = 0;
  }

  get text() { return this.chars.join(''); }

  // ── bookkeeping ──
  // Every edit calls this first. Typing a word is one undo step; each other kind of edit its own.
  _edit(kind) {
    if (kind !== this.lastKind || kind === 'other') {
      this.undoStack.push({ chars: [...this.chars], pos: this.pos });
      if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    }
    this.redoStack = [];
    this.lastKind = kind;
    this.goalCol = null;
  }
  _move() { this.lastKind = 'move'; this.goalCol = null; }

  // The whole text replaced (history, a menu choice, a clear): one undo step.
  set(text, pos) {
    this._edit('other');
    this.chars = Array.from(text);
    this.pos = pos == null ? this.chars.length : Math.max(0, Math.min(this.chars.length, pos));
  }
  // After a submit: the next line starts with a clean slate.
  reset() {
    this.chars = [];
    this.pos = 0;
    this.undoStack = [];
    this.redoStack = [];
    this.lastKind = '';
    this.goalCol = null;
  }
  // Vim mode edits `chars` itself; this takes its result back.
  adopt(chars, pos) {
    if (chars.join('') !== this.text) this._edit('other');
    this.chars = [...chars];
    this.pos = Math.max(0, Math.min(this.chars.length, pos));
  }

  // ── insert and delete ──
  insert(str) {
    const add = Array.from(str);
    if (!add.length) return;
    const typing = add.length === 1 && add[0] !== '\n' && !isSpace(add[0]);
    this._edit(typing ? 'type' : 'other');
    this.chars.splice(this.pos, 0, ...add);
    this.pos += add.length;
  }
  // The chip that ends at (or contains) a position, as [start, end), or null.
  _chip(at, forward) {
    const text = this.text;
    // `chars` are code points, `text` is a string: they only differ for astral characters, so map by walking.
    const unit = (i) => this.chars.slice(0, i).join('').length;
    const u = unit(at);
    for (const m of text.matchAll(CHIP)) {
      const a = m.index;
      const b = a + m[0].length;
      if (forward ? u >= a && u < b : u > a && u <= b) {
        const from = Array.from(text.slice(0, a)).length;
        return [from, from + Array.from(m[0]).length];
      }
    }
    return null;
  }
  backspace() {
    if (this.pos <= 0) return;
    this._edit('del');
    const chip = this._chip(this.pos, false);
    if (chip) { this.chars.splice(chip[0], chip[1] - chip[0]); this.pos = chip[0]; return; }
    this.chars.splice(this.pos - 1, 1);
    this.pos--;
  }
  deleteForward() {
    if (this.pos >= this.chars.length) return;
    this._edit('del');
    const chip = this._chip(this.pos, true);
    if (chip) { this.chars.splice(chip[0], chip[1] - chip[0]); this.pos = chip[0]; return; }
    this.chars.splice(this.pos, 1);
  }

  // ── movement ──
  left() { this._move(); this.pos = Math.max(0, this.pos - 1); }
  right() { this._move(); this.pos = Math.min(this.chars.length, this.pos + 1); }
  wordLeftIndex() {
    let i = this.pos;
    while (i > 0 && !isWordChar(this.chars[i - 1])) i--;
    while (i > 0 && isWordChar(this.chars[i - 1])) i--;
    return i;
  }
  wordRightIndex() {
    let i = this.pos;
    while (i < this.chars.length && !isWordChar(this.chars[i])) i++;
    while (i < this.chars.length && isWordChar(this.chars[i])) i++;
    return i;
  }
  wordLeft() { this._move(); this.pos = this.wordLeftIndex(); }
  wordRight() { this._move(); this.pos = this.wordRightIndex(); }
  // Start and end of the logical line (between newlines) the cursor is on.
  lineStartIndex() { let i = this.pos; while (i > 0 && this.chars[i - 1] !== '\n') i--; return i; }
  lineEndIndex() { let i = this.pos; while (i < this.chars.length && this.chars[i] !== '\n') i++; return i; }
  lineStart() { this._move(); this.pos = this.lineStartIndex(); }
  lineEnd() { this._move(); this.pos = this.lineEndIndex(); }
  textStart() { this._move(); this.pos = 0; }
  textEnd() { this._move(); this.pos = this.chars.length; }

  // One visual row up or down. False when already on the first (last) row: the caller may then
  // use the key for history instead.
  vertical(dir, width) {
    const rows = layout(this.chars, width);
    const { row, col } = caretOf(this.chars, rows, this.pos);
    const target = row + dir;
    if (target < 0 || target >= rows.length) return false;
    const want = this.goalCol ?? col;
    this._move();
    this.goalCol = want;
    this.pos = posAtCell(this.chars, rows, target, want);
    return true;
  }
  click(width, row, col) {
    const rows = layout(this.chars, width);
    this._move();
    this.pos = posAtCell(this.chars, rows, row, col);
  }

  // ── kill ring ──
  // Consecutive kills build one entry: backwards kills prepend, forwards kills append.
  _kill(from, to, back) {
    if (to <= from) return;
    const piece = this.chars.slice(from, to).join('');
    const again = this.lastKind === 'kill';
    // A repeated kill joins the previous undo step.
    if (!again) this._edit('kill'); else { this.redoStack = []; this.goalCol = null; }
    if (again && this.ring.length) this.ring[0] = back ? piece + this.ring[0] : this.ring[0] + piece;
    else { this.ring.unshift(piece); if (this.ring.length > RING_LIMIT) this.ring.pop(); }
    this.chars.splice(from, to - from);
    this.pos = from;
  }
  killToLineEnd() {
    const end = this.lineEndIndex();
    // At the end of a line, Ctrl+K joins the next line.
    this._kill(this.pos, end === this.pos && end < this.chars.length ? end + 1 : end, false);
  }
  killToLineStart() {
    const start = this.lineStartIndex();
    this._kill(start === this.pos && start > 0 ? start - 1 : start, this.pos, true);
  }
  // Ctrl+W: back to the start of the previous whitespace-separated word (punctuation ignored).
  killWordBackSpace() {
    let i = this.pos;
    while (i > 0 && isSpace(this.chars[i - 1])) i--;
    while (i > 0 && !isSpace(this.chars[i - 1])) i--;
    this._kill(this._chipStart(i), this.pos, true);
  }
  _chipStart(i) { const c = this._chip(i + 1, false); return c && c[0] < i ? c[0] : i; }
  // Alt+Backspace and Ctrl+Backspace: back over a word.
  killWordBack() { this._kill(this.wordLeftIndex(), this.pos, true); }
  // Alt+D and Ctrl+Delete.
  killWordForward() { this._kill(this.pos, this.wordRightIndex(), false); }
  yank() {
    if (!this.ring.length) return;
    this._edit('other');
    const add = Array.from(this.ring[0]);
    this.chars.splice(this.pos, 0, ...add);
    this.pos += add.length;
    this.lastKind = 'yank';
    this.yankLen = add.length;
    this.yankIdx = 0;
  }
  // Alt+Y right after Ctrl+Y: swap the yanked text for the next older kill.
  yankPop() {
    if (this.lastKind !== 'yank' || this.ring.length < 2) return false;
    this.chars.splice(this.pos - this.yankLen, this.yankLen);
    this.pos -= this.yankLen;
    this.yankIdx = (this.yankIdx + 1) % this.ring.length;
    const add = Array.from(this.ring[this.yankIdx]);
    this.chars.splice(this.pos, 0, ...add);
    this.pos += add.length;
    this.yankLen = add.length;
    return true;
  }
  // Ctrl+T: swap the two characters around the cursor (or the last two at the end of the line).
  transpose() {
    const end = this.lineEndIndex();
    const start = this.lineStartIndex();
    let i = this.pos;
    if (i >= end) i = end - 1;
    if (i <= start) return;
    this._edit('other');
    [this.chars[i - 1], this.chars[i]] = [this.chars[i], this.chars[i - 1]];
    this.pos = i + 1;
  }

  // ── undo ──
  undo() {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push({ chars: [...this.chars], pos: this.pos });
    this.chars = prev.chars;
    this.pos = prev.pos;
    this.lastKind = 'undo';
    this.goalCol = null;
    return true;
  }
  redo() {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push({ chars: [...this.chars], pos: this.pos });
    this.chars = next.chars;
    this.pos = next.pos;
    this.lastKind = 'undo';
    this.goalCol = null;
    return true;
  }
}
