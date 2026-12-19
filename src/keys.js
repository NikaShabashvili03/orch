// Keybindings: <home>/keybindings.json maps "ctrl+o" -> action name. Defaults = the built-in keys.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ORC_DIR } from './config.js';

export const DEFAULT_BINDINGS = {
  'ctrl+o': 'workflows',
  'ctrl+b': 'background',
  'alt+v': 'pasteImage',
  'shift+tab': 'cycleMode',
  'ctrl+l': 'clear',
  'alt+p': 'models', // the model picker, as in Claude Code
  'ctrl+t': 'todos', // the task list
};

const file = () => path.join(process.env.ORC_HOME || path.join(os.homedir(), ORC_DIR), 'keybindings.json');
const norm = (s) => String(s).toLowerCase().replace(/\s+/g, '').replace(/\bmeta\b/g, 'alt');

// Defaults overridden by the user's file; an action bound to a new key frees its default key.
export function loadKeybindings() {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { /* none */ }
  const out = {};
  const taken = new Set(Object.values(user));
  for (const [key, action] of Object.entries(DEFAULT_BINDINGS)) if (!taken.has(action)) out[key] = action;
  for (const [key, action] of Object.entries(user)) if (typeof action === 'string') out[norm(key)] = action;
  return out;
}

// readline key object -> 'ctrl+o', 'alt+v', 'shift+tab', 'f5', 'a'.
export function keyName(key) {
  if (!key || !key.name) return '';
  const mods = [];
  if (key.ctrl) mods.push('ctrl');
  if (key.meta) mods.push('alt');
  if (key.shift) mods.push('shift');
  return [...mods, key.name].join('+');
}

export const actionFor = (bindings, key) => (bindings || {})[keyName(key)] || null;
