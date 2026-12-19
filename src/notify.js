// Tell the user when long work finishes: a desktop toast, the terminal bell, and OSC 9.
import { spawn } from 'node:child_process';

// Notify only for work that took a while.
export function shouldNotify(ms, cfg = {}) {
  if (cfg.notify === false) return false;
  const after = Number.isFinite(cfg.notifyAfterSec) ? cfg.notifyAfterSec : 30;
  return ms >= after * 1000;
}

const xml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

// PowerShell script for a Windows toast. Title and body travel as base64 inside the script,
// so no quote or Georgian letter can break it.
export function buildToastScript(title, body, sound = true) {
  const b64 = (s) => Buffer.from(String(s ?? ''), 'utf8').toString('base64');
  const aumid = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';
  return [
    '$ErrorActionPreference = "Stop"',
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    `$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(xml(title))}'))`,
    `$b = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(xml(body))}'))`,
    '$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
    '$n = $x.GetElementsByTagName("text")',
    '$n.Item(0).AppendChild($x.CreateTextNode($t)) | Out-Null',
    '$n.Item(1).AppendChild($x.CreateTextNode($b)) | Out-Null',
    ...(sound ? [] : ['$a = $x.CreateElement("audio"); $a.SetAttribute("silent", "true"); $x.DocumentElement.AppendChild($a) | Out-Null']),
    '$toast = [Windows.UI.Notifications.ToastNotification]::new($x)',
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${aumid}').Show($toast)`,
  ].join('\n');
}

// -EncodedCommand wants UTF-16LE base64.
export const encodePs = (script) => Buffer.from(script, 'utf16le').toString('base64');

export function notifyCommand(title, body, sound = true, platform = process.platform) {
  if (platform === 'win32') {
    return { cmd: 'powershell', args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePs(buildToastScript(title, body, sound))] };
  }
  if (platform === 'darwin') {
    const q = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    return { cmd: 'osascript', args: ['-e', `display notification ${q(body)} with title ${q(title)}${sound ? ' sound name "Glass"' : ''}`] };
  }
  return { cmd: 'notify-send', args: [String(title), String(body)] };
}

// Fire and forget: never blocks, never throws. Returns the child (tests and probes use it).
export function notify({ title = 'orc', body = '', sound = true } = {}) {
  try {
    if (process.stdout.isTTY) process.stdout.write(`${sound ? '\x07' : ''}\x1b]9;${title}: ${body}\x07`);
  } catch { /* ignore */ }
  try {
    const { cmd, args } = notifyCommand(title, body, sound);
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return child;
  } catch { return null; }
}
