'use strict';
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { buildCommand } = require('./lib/shell');
const S = require('./lib/state');
const L = require('./lib/limits');
const V = require('./lib/vault');

const TERM = 'orc';
const root = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
const cfg = () => vscode.workspace.getConfiguration('orc');

function git(cwd, args) {
  const gd = path.join(cwd, '.orc', 'shadow.git');
  return new Promise((resolve) => {
    execFile('git', ['--git-dir', gd, ...args], { cwd, maxBuffer: 64e6, windowsHide: true, encoding: 'buffer' },
      (err, stdout) => resolve(err ? { ok: false, out: Buffer.alloc(0) } : { ok: true, out: stdout }));
  });
}

// ── terminal ──────────────────────────────────────────────────────────
let terminal;
function getTerminal() {
  if (!terminal || terminal.exitStatus) {
    terminal = vscode.window.terminals.find((t) => t.name === TERM && !t.exitStatus)
      || vscode.window.createTerminal({ name: TERM, cwd: root() });
    terminal.__fresh = true;
  }
  return terminal;
}
// args === null: just start an interactive orc; otherwise run orc with args.
function runOrc(args, { interactiveOnly = false } = {}) {
  const t = getTerminal();
  t.show();
  const mode = cfg().get('defaultMode');
  const extra = mode ? ['--permission-mode', mode] : [];
  const shell = vscode.env.shell;
  if (t.__fresh || !interactiveOnly) {
    // A running orc session would swallow the text as chat input; for a fresh terminal start orc with the args.
    t.sendText(buildCommand(cfg().get('path') || 'orc', [...extra, ...(args || [])], shell));
    t.__fresh = false;
  }
}

// ── tree providers ────────────────────────────────────────────────────
class Base {
  constructor() { this._e = new vscode.EventEmitter(); this.onDidChangeTreeData = this._e.event; }
  refresh() { this._e.fire(); }
  getTreeItem(n) { return n; }
}

class Workflows extends Base {
  getChildren(el) {
    const cwd = root();
    if (!cwd) return [];
    if (el) return el.__steps ? el.__steps.map((s) => stepItem(s, el.__task)) : [];
    const tasks = S.buildWorkflowTree(S.loadState(cwd));
    if (!tasks.length) {
      const i = new vscode.TreeItem('No workflow yet — orc: Run Task…');
      i.command = { command: 'orc.runTask', title: 'Run Task' };
      return [i];
    }
    return tasks.map((t) => {
      const i = new vscode.TreeItem(t.title, vscode.TreeItemCollapsibleState.Expanded);
      i.description = t.description;
      i.iconPath = new vscode.ThemeIcon(t.icon);
      i.tooltip = t.title;
      i.__steps = t.steps; i.__task = t;
      return i;
    });
  }
}
function stepItem(s, task) {
  const i = new vscode.TreeItem(`${s.id} ${s.title}`, vscode.TreeItemCollapsibleState.None);
  i.description = s.description;
  i.iconPath = new vscode.ThemeIcon(s.icon);
  i.tooltip = new vscode.MarkdownString(`**${s.id} ${s.title}** — ${s.status}\n\n${s.summary || ''}`);
  i.command = { command: 'orc.selectStep', title: 'Show checkpoint', arguments: [s, task] };
  return i;
}

class Checkpoints extends Base {
  constructor() { super(); this.step = null; }
  async getChildren() {
    const cwd = root(); const s = this.step;
    if (!cwd || !s) return [new vscode.TreeItem('Select a step in Workflows')];
    if (!s.before) return [new vscode.TreeItem('This step has no checkpoint yet')];
    const lg = await git(cwd, ['log', '--format=%H%x09%s', '-n', '300']);
    const head = (await git(cwd, ['rev-parse', 'HEAD'])).out.toString().trim();
    const after = S.findAfter(lg.out.toString(), s.id, head);
    const r = await git(cwd, ['diff', '--name-status', s.before, after]);
    const files = S.parseNameStatus(r.out.toString());
    if (!files.length) return [new vscode.TreeItem('No changed files')];
    return files.map((f) => {
      const i = new vscode.TreeItem(f.path, vscode.TreeItemCollapsibleState.None);
      i.description = f.status;
      i.iconPath = new vscode.ThemeIcon(f.status === 'A' ? 'diff-added' : f.status === 'D' ? 'diff-removed' : 'diff-modified');
      i.command = { command: 'orc.openDiff', title: 'Diff', arguments: [f, s.before, after] };
      return i;
    });
  }
}

class Vault extends Base {
  getChildren(el) {
    const cwd = root();
    if (!cwd) return [];
    const nodes = el ? el.__children : V.listVault(cwd);
    if (!nodes.length) return el ? [] : [new vscode.TreeItem('Vault is empty')];
    return nodes.map((n) => {
      if (n.kind === 'folder') {
        const i = new vscode.TreeItem(n.name, vscode.TreeItemCollapsibleState.Collapsed);
        i.iconPath = vscode.ThemeIcon.Folder; i.__children = n.children; return i;
      }
      const i = new vscode.TreeItem(n.name, vscode.TreeItemCollapsibleState.None);
      i.iconPath = new vscode.ThemeIcon('markdown');
      i.command = { command: 'orc.openVaultNote', title: 'Open', arguments: [n.file] };
      return i;
    });
  }
}

// orc-shadow:/<path>?sha=<sha>  → `git show <sha>:<path>`
class ShadowContent {
  async provideTextDocumentContent(uri) {
    const cwd = root(); const sha = S.parseShadowQuery(uri.query);
    if (!cwd || !sha) return '';
    const r = await git(cwd, ['show', `${sha}:${uri.path.replace(/^\//, '')}`]);
    return r.ok ? r.out.toString('utf8') : '';
  }
}

function activate(ctx) {
  const wf = new Workflows(); const cp = new Checkpoints(); const vt = new Vault();
  const refreshAll = () => { wf.refresh(); cp.refresh(); vt.refresh(); updateStatus(); };

  ctx.subscriptions.push(
    vscode.window.registerTreeDataProvider('orc.workflows', wf),
    vscode.window.registerTreeDataProvider('orc.checkpoints', cp),
    vscode.window.registerTreeDataProvider('orc.vault', vt),
    vscode.workspace.registerTextDocumentContentProvider('orc-shadow', new ShadowContent()),
    vscode.window.onDidCloseTerminal((t) => { if (t === terminal) terminal = undefined; }),
  );

  const cmd = (id, fn) => ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));
  cmd('orc.open', () => runOrc(null, { interactiveOnly: true }));
  cmd('orc.runTask', async () => {
    const task = await vscode.window.showInputBox({ prompt: 'Task for orc', placeHolder: 'e.g. add input validation to the signup form' });
    if (task && task.trim()) runOrc([task.trim()]);
  });
  cmd('orc.askSelection', async () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.selection.isEmpty) return vscode.window.showInformationMessage('orc: select some code first.');
    const q = await vscode.window.showInputBox({ prompt: 'Question about the selection', value: 'Explain this code' });
    if (!q) return;
    const rel = vscode.workspace.asRelativePath(ed.document.uri);
    const a = ed.selection.start.line + 1; const b = ed.selection.end.line + 1;
    runOrc([`${q}\n\nFile: ${rel} (lines ${a}-${b})\n\n${ed.document.getText(ed.selection)}`]);
  });
  cmd('orc.continue', () => runOrc(['--continue']));
  cmd('orc.usage', () => runOrc(['/usage']));
  cmd('orc.refresh', refreshAll);
  cmd('orc.selectStep', (s) => { cp.step = s; cp.refresh(); });
  cmd('orc.openVaultNote', (file) => vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(file)));
  cmd('orc.openDiff', (f, before, after) => {
    const u = (sha, p) => vscode.Uri.from({ scheme: 'orc-shadow', path: '/' + p, query: `sha=${sha}` });
    const left = f.status === 'A' ? u('', f.path) : u(before, f.oldPath || f.path);
    const right = f.status === 'D' ? u('', f.path) : u(after, f.path);
    return vscode.commands.executeCommand('vscode.diff', left, right, `${f.path} (orc ${before.slice(0, 7)} ↔ ${after.slice(0, 7)})`);
  });

  // status bar
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  bar.command = 'orc.usage';
  ctx.subscriptions.push(bar);
  const limitsFile = () => path.join(S.orcHome(), 'limits.json');
  function updateStatus() {
    const data = S.readJson(limitsFile()) || {};
    const f = L.formatStatus(data);
    bar.text = `$(pulse) ${f.text}`;
    const md = new vscode.MarkdownString(L.tooltipMarkdown(data));
    bar.tooltip = md;
    bar.backgroundColor = f.worst >= 95 ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : f.worst >= 80 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    bar.show();
  }
  updateStatus();
  const timer = setInterval(updateStatus, 60000);
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) });
  try { // limits.json lives outside the workspace: watch it with fs
    const dir = S.orcHome();
    const w = fs.watch(dir, (_e, name) => { if (!name || name === 'limits.json') updateStatus(); });
    w.on('error', () => {});
    ctx.subscriptions.push({ dispose: () => w.close() });
  } catch { /* no home yet: the interval still picks it up */ }

  // watchers on the project's state, vault and shadow repo
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder) {
    for (const g of ['.orc/state.json', '.orc/vault/**', '.orc/shadow.git/HEAD']) {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, g));
      let t; const fire = () => { clearTimeout(t); t = setTimeout(refreshAll, 300); };
      w.onDidChange(fire); w.onDidCreate(fire); w.onDidDelete(fire);
      ctx.subscriptions.push(w);
    }
  }
}
function deactivate() {}
module.exports = { activate, deactivate };
