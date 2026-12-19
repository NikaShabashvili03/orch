// Color themes. applyTheme mutates the color functions on ui.js's `k`.
const code = (c) => c;
const THEMES = {
  dark: { dim: '2', red: '31', green: '32', yellow: '33', blue: '34', mag: '35', cyan: '36', gray: '90' },
  light: { dim: '2', red: '31', green: '32', yellow: '38;5;130', blue: '34', mag: '35', cyan: '38;5;30', gray: '38;5;240' },
  colorblind: { dim: '2', red: '38;5;208', green: '38;5;33', yellow: '33', blue: '38;5;39', mag: '35', cyan: '36', gray: '90' }, // orange/blue
  mono: { dim: '2', red: '1', green: '0', yellow: '0', blue: '0', mag: '0', cyan: '0', gray: '2' },
};

export const themeNames = () => Object.keys(THEMES);

// Same color-off rule as ui.js: plain text when stdout is not a TTY or NO_COLOR is set.
const colorOn = () => !process.env.NO_COLOR && (process.stdout.isTTY || !!process.env.FORCE_COLOR);

export function applyTheme(k, name) {
  const t = THEMES[name];
  if (!t) return false;
  for (const [key, c] of Object.entries(t)) {
    k[key] = (s) => (colorOn() ? `\x1b[${code(c)}m${s}\x1b[0m` : String(s));
  }
  return true;
}
