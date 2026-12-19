// A filter in front of Node's keypress parser. It takes raw terminal input and pulls out what
// the parser cannot handle, so that nothing turns into stray characters in the prompt:
//   - SGR mouse reports   ESC [ < b ; x ; y M|m      → onMouse
//   - bracketed paste     ESC [ 200~ ... ESC [ 201~   → onPaste (the whole text at once)
//   - cursor position     ESC [ row ; col R           → onCursor (only after we asked for it)
//   - Shift+Enter         ESC [ 13 ; 2 u (kitty/CSI-u) and ESC [ 27 ; 2 ; 13 ~ (xterm)
//                         → rewritten as Alt+Enter (ESC CR), which means "new line" already.
// Everything else is passed on unchanged.

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const MAX_PASTE = 10 * 1024 * 1024;
const MOUSE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const MOUSE_PARTIAL = /^\x1b\[<[\d;]*$/;
const CURSOR = /^\x1b\[(\d+);(\d+)R/;
const SHIFT_ENTER = /^(?:\x1b\[13;[234]u|\x1b\[27;[234];13~)/;

// The longest tail of `s` that starts the marker, so a marker split across two reads is found.
function partialTail(s, marker) {
  for (let n = Math.min(marker.length - 1, s.length); n > 0; n--) if (marker.startsWith(s.slice(-n))) return n;
  return 0;
}

// Decodes the button byte of an SGR mouse report.
export function decodeMouse(b, x, y, final) {
  const wheel = (b & 64) !== 0;
  return {
    x, y,
    button: wheel ? null : b & 3, // 0 left, 1 middle, 2 right
    wheel: wheel ? ((b & 1) ? 'down' : 'up') : null,
    motion: (b & 32) !== 0,
    shift: (b & 4) !== 0,
    alt: (b & 8) !== 0,
    ctrl: (b & 16) !== 0,
    press: final === 'M',
    release: final === 'm',
  };
}

export function createInputFilter({ onMouse, onPaste, onCursor, awaitingCursor } = {}) {
  let carry = '';
  let paste = null;

  function feed(chunk) {
    const data = carry + chunk;
    carry = '';
    let out = '';
    let i = 0;
    while (i < data.length) {
      if (paste !== null) {
        const end = data.indexOf(PASTE_END, i);
        if (end < 0) {
          const hold = partialTail(data.slice(i), PASTE_END);
          paste += data.slice(i, data.length - hold);
          carry = data.slice(data.length - hold);
          if (paste.length > MAX_PASTE) { onPaste?.(paste); paste = null; }
          break;
        }
        paste += data.slice(i, end);
        const text = paste;
        paste = null;
        onPaste?.(text);
        i = end + PASTE_END.length;
        continue;
      }
      const j = data.indexOf('\x1b', i);
      if (j < 0) { out += data.slice(i); break; }
      out += data.slice(i, j);
      i = j;
      const rest = data.slice(i);
      if (rest.startsWith(PASTE_START)) { paste = ''; i += PASTE_START.length; continue; }
      let m = MOUSE.exec(rest);
      if (m) { onMouse?.(decodeMouse(Number(m[1]), Number(m[2]), Number(m[3]), m[4])); i += m[0].length; continue; }
      if (MOUSE_PARTIAL.test(rest)) { carry = rest; break; }
      m = awaitingCursor?.() ? CURSOR.exec(rest) : null;
      if (m) { onCursor?.({ row: Number(m[1]), col: Number(m[2]) }); i += m[0].length; continue; }
      m = SHIFT_ENTER.exec(rest);
      if (m) { out += '\x1b\r'; i += m[0].length; continue; }
      out += '\x1b';
      i++;
    }
    return out;
  }

  return { feed, get pasting() { return paste !== null; }, reset() { carry = ''; paste = null; } };
}

// Terminal modes this UI turns on, and the sequences that turn them off again.
export const MODES = {
  paste: ['\x1b[?2004h', '\x1b[?2004l'],
  mouse: ['\x1b[?1000h\x1b[?1006h', '\x1b[?1006l\x1b[?1000l'],
};
