// The conversation: /clear /resume /rename /export /context /compact /memory /exit.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { k, log, closeInput, onLog, show, short, suspended } from '../ui.js';
import { memoryFiles } from '../memory.js';
import { Session, ago } from '../sessions.js';
import { sessionPicker } from '../pickers.js';
import { live, alias } from './shared.js';

export function attach(engine, session) {
  live.session = session;
  engine.convo = [...(session.data.convo || [])];
  live.unlisten?.();
  live.unlisten = onLog((t) => live.session?.record(t));
}

// Show a saved conversation again, as it looked.
export function replay(session) {
  const lines = session.data.log.slice(-1500);
  if (!lines.length) return;
  show(k.gray(`\n── ${short(session.data.title, 60)} · ${ago(session.data.updated)} · ${session.data.turns} messages ──`));
  for (const l of lines) show(l);
  show(k.gray('── resumed ──'));
}

export async function resume(engine, id) {
  live.session?.save();
  const target = id ? Session.load(engine.cwd, id) : null;
  const pick = target ? target.id : await sessionPicker(Session.list(engine.cwd).filter((x) => x.id !== live.session?.id));
  if (!pick) return;
  const s = target || Session.load(engine.cwd, pick);
  if (!s) return log(k.red(`No conversation matches "${id}".`));
  attach(engine, s);
  replay(s);
}

function exportText() {
  const plain = (live.session?.data.log || []).map((l) => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));
  return `# ${live.session?.data.title || 'orc conversation'}\n\n\`\`\`\n${plain.join('\n')}\n\`\`\`\n`;
}

function openEditor(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, '# Notes for orc agents\n\n');
  const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');
  return suspended(() => new Promise((resolve) => {
    const child = spawn(editor, [file], { stdio: 'inherit', shell: true });
    child.on('exit', resolve);
    child.on('error', resolve);
  }));
}

export const commands = alias({
  exit: () => { live.session?.save(); closeInput(); process.exit(0); },
  clear: ({ engine, banner }) => {
    live.session?.save();
    attach(engine, Session.create(engine.cwd));
    engine.clearConversation();
    process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
    banner(engine);
  },
  resume: ({ engine }, arg) => resume(engine, arg),
  rename: (c, arg) => {
    if (!arg) return log(k.red('Usage: /rename <title>'));
    live.session.data.title = arg;
    live.session.save();
    log(k.gray(`Renamed to "${arg}".`));
  },
  export: ({ engine }, arg) => {
    const text = exportText();
    if (arg === 'clip' || arg === 'clipboard') {
      const tool = process.platform === 'win32' ? 'clip' : process.platform === 'darwin' ? 'pbcopy' : 'xclip -selection clipboard';
      const p = spawn(tool, { shell: true });
      p.stdin.end(text);
      log(k.gray('Conversation copied to the clipboard.'));
      return;
    }
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const file = path.resolve(engine.cwd, arg || `orc-conversation-${stamp}.md`);
    fs.writeFileSync(file, text);
    log(k.gray(`Conversation saved to ${file}`));
  },
  context: ({ engine }) => { engine.context(); },
  compact: ({ engine }) => { engine.compact(); live.session.data.convo = engine.convo; live.session.save(); },
  memory: async ({ engine }, arg) => {
    const files = memoryFiles(engine.cwd);
    if (arg === 'edit' || arg === 'project') { await openEditor(files[0].file); log(k.gray(`Edited ${files[0].file}`)); return; }
    if (arg === 'user') { await openEditor(files[1].file); log(k.gray(`Edited ${files[1].file}`)); return; }
    for (const m of files) {
      const t = fs.existsSync(m.file) ? fs.readFileSync(m.file, 'utf8').trim() : '';
      log(`${k.bold(m.scope === 'project' ? 'Project memory' : 'User memory')} ${k.gray(m.file)}`);
      log(t ? k.gray(t.split('\n').slice(0, 15).map((l) => `  ${l}`).join('\n')) : k.gray('  (empty)'));
    }
    log(k.gray('/memory edit · /memory user · or start a message with # to add a note'));
  },
}, { quit: 'exit', new: 'clear', reset: 'clear' });
