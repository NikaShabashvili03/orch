// Adapters: one per agent CLI. Each builds the headless command line and turns the
// CLI's NDJSON stream into { text, usage, activity }.
import path from 'node:path';
import { runStream, which, childEnv, tail } from './proc.js';
import { short } from './ui.js';
import { imageArgs } from './images.js';
import { observe } from './limits.js';
import { mcpArgs } from './mcp.js';
import { agentArgs, eventActivities, checkActivity } from './permissions.js';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const fit = (e, allowed) => (allowed.includes(e) ? e : e === 'max' ? allowed.at(-1) : 'medium');

function rel(p, cwd) {
  if (!p || typeof p !== 'string') return '';
  const r = path.relative(cwd, p);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : p;
}
// codex wraps commands in `powershell.exe -Command '...'` or `bash -lc '...'`
const unwrap = (c) => String(c || '').replace(/^.*?(?:-Command|-lc)\s+(['"])([\s\S]*)\1\s*$/, '$2');

export const ADAPTERS = {
  // Gemini via Antigravity CLI. Effort is encoded in the model id (gemini-4-neon-high).
  gemini: {
    bin: 'agy',
    label: 'Gemini · agy',
    build({ prompt, effort, model, perm, cmds }) {
      const m = (model || 'gemini-4-neon-{effort}').replace('{effort}', fit(effort, ['low', 'medium', 'high', 'xhigh']));
      // agy's own modes: plan in plan mode, auto otherwise (headless agy cannot ask). Plan mode
      // denies every shell command and still reports SUCCESS with an empty answer, so a question
      // that needs `git status` or a process list (cmds) runs in auto; the prompt forbids edits
      // and the engine reverts any that happen.
      return {
        model: m,
        input: null,
        args: ['--output-format', 'stream-json', '--mode', perm === 'plan' && !cmds ? 'plan' : 'auto', '--disable-slash-commands', '--model', m, `-p=${prompt}`],
      };
    },
    parse(ev, st, cwd) {
      if (ev.event === 'step_update') {
        const u = ev.step_update || {};
        if (u.step_type === 'tool' && u.state === 'ACTIVE') {
          const p = u.tool_info?.parameters || {};
          if (p.CommandLine) return `$ ${short(p.CommandLine, 60)}`;
          const arg = p.Path || p.AbsolutePath || p.TargetFile || p.File || p.DirectoryPath || p.Query || p.Pattern
            || Object.values(p).find((v) => typeof v === 'string') || '';
          return `${u.tool_name} ${short(rel(arg, cwd), 60)}`;
        }
        if (u.step_type === 'agent_response' && u.text_delta) {
          if (st._lastStep !== u.step_index) { st.partial = ''; st._lastStep = u.step_index; }
          st.partial = (st.partial || '') + u.text_delta;
          if (st.partial.trim()) st.lastText = st.partial; // the last step that said something
        }
      } else if (ev.event === 'result') {
        const r = ev.result || {};
        // "" is a real value (agy answers SUCCESS with an empty response when a command was
        // denied), so ?? would keep it. Fall back to the last text the agent wrote, unless the
        // empty answer came from denied actions: then there is no answer, and runAgent says why.
        const resp = typeof r.response === 'string' ? r.response : '';
        st.denied = (r.denied_actions || []).map((a) => a.display_name || a.action).filter(Boolean);
        st.text = resp.trim() ? resp : st.denied.length ? '' : st.lastText || st.partial || '';
        st.ok = r.status === 'SUCCESS';
        if (!st.ok) st.error = `${r.status}${r.error ? `: ${short(JSON.stringify(r.error), 200)}` : ''}`;
        const u = r.usage || {};
        st.usage = { in: u.input_tokens || 0, cached: u.cache_read_tokens || 0, out: (u.output_tokens || 0) + (u.thinking_tokens || 0) };
      }
      return null;
    },
  },

  // ChatGPT via Codex CLI.
  codex: {
    bin: 'codex',
    label: 'ChatGPT · codex',
    build({ prompt, role, effort, model, lean, perm }) {
      const write = role === 'exec' && perm !== 'plan';
      // auto mode: codex's automatic reviewer approves what the sandbox would block.
      // --approve-for-me brings its own workspace-write sandbox and refuses -s.
      const sandbox = write && perm === 'auto' ? ['--approve-for-me'] : ['-s', write ? 'workspace-write' : 'read-only'];
      const args = ['exec', '--json', '--ephemeral', '--skip-git-repo-check', ...sandbox,
        '-c', `model_reasoning_effort="${fit(effort, EFFORTS)}"`];
      if (model) args.push('-m', model);
      if (lean) args.push('--ignore-user-config');
      args.push('-');
      return { model: model || 'default', input: prompt, args };
    },
    parse(ev, st, cwd) {
      const it = ev.item || {};
      switch (ev.type) {
        case 'item.started':
          if (it.type === 'command_execution') return `$ ${short(unwrap(it.command), 60)}`;
          if (it.type === 'mcp_tool_call') return `mcp ${it.tool || ''}`;
          if (it.type === 'web_search') return `search ${short(it.query, 50)}`;
          break;
        case 'item.completed':
          if (it.type === 'agent_message') st.text = it.text;
          if (it.type === 'file_change') return `edit ${short((it.changes || []).map((c) => rel(c.path, cwd)).join(', '), 60)}`;
          break;
        case 'turn.completed': {
          const u = ev.usage || {};
          const cached = u.cached_input_tokens || 0;
          st.usage = { in: Math.max(0, (u.input_tokens || 0) - cached), cached, out: (u.output_tokens || 0) + (u.reasoning_output_tokens || 0) };
          st.ok = true;
          break;
        }
        case 'turn.failed':
          st.ok = false;
          st.error = ev.error?.message || 'turn failed';
          break;
        case 'error':
          if (!/reconnect/i.test(ev.message || '')) st.error = ev.message;
          break;
        default:
      }
      return null;
    },
  },

  // Claude via Claude Code CLI. `lean` skips user plugins, hooks and MCP servers, which
  // otherwise add tens of thousands of tokens to every call.
  claude: {
    bin: 'claude',
    label: 'Claude · claude',
    build({ prompt, role, effort, model, lean, perm }) {
      const args = ['-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
        '--effort', fit(effort, EFFORTS)];
      // Claude Code's own permission modes: plan, auto (its classifier approves, nothing is
      // asked), acceptEdits with the usual tools otherwise. Plans and reviews stay read-only.
      if (perm === 'plan') args.push('--permission-mode', 'plan');
      else if (role === 'exec' && perm === 'auto') args.push('--permission-mode', 'auto');
      else if (role === 'exec') args.push('--permission-mode', 'acceptEdits', '--allowedTools', 'Bash,Edit,Write,Read,Grep,Glob');
      else args.push('--permission-mode', 'dontAsk', '--allowedTools', 'Read,Grep,Glob');
      if (model) args.push('--model', model);
      if (lean) args.push('--setting-sources', 'project,local', '--strict-mcp-config', '--disable-slash-commands');
      return { model: model || 'default', input: prompt, args };
    },
    parse(ev, st, cwd) {
      if (ev.type === 'assistant') {
        let act = null;
        for (const b of ev.message?.content || []) {
          if (b.type === 'tool_use') {
            const i = b.input || {};
            act = b.name === 'Bash' ? `$ ${short(i.command, 60)}`
              : `${b.name} ${short(rel(i.file_path || i.path || i.pattern || i.url || '', cwd), 60)}`;
          } else if (b.type === 'text') st.partial = b.text;
        }
        return act;
      }
      if (ev.type === 'result') {
        st.text = typeof ev.result === 'string' && ev.result ? ev.result : st.partial || '';
        st.ok = !ev.is_error;
        if (ev.is_error) st.error = short(ev.result || ev.subtype || 'error', 300);
        const u = ev.usage || {};
        st.usage = { in: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), cached: u.cache_read_input_tokens || 0, out: u.output_tokens || 0 };
        st.cost = ev.total_cost_usd;
      }
      return null;
    },
  },
};

export const AGENT_NAMES = Object.keys(ADAPTERS);

export function binFor(name, cfg) {
  return which(cfg.agents?.[name]?.bin || ADAPTERS[name].bin);
}

export function available(cfg) {
  return AGENT_NAMES.filter((n) => cfg.agents?.[n]?.enabled !== false && binFor(n, cfg));
}

// role: 'plan' | 'exec' | 'review' (plan/review are asked not to edit; codex/claude enforce it)
const minutes = (ms) => `${Math.round(ms / 6000) / 10} min`;

// cmds: a question that may run read-only shell commands even in plan mode (gemini).
// timeoutMs caps the call; idleMs stops it when it has produced no output for that long.
export async function runAgent(name, cfg, { prompt, role, effort, model: modelOverride, cwd, signal, timeoutMs, idleMs, onActivity, perm = 'default', cmds = false, images = [], mcp = {}, rules = null }) {
  const a = ADAPTERS[name];
  const ac = cfg.agents?.[name] || {};
  const bin = binFor(name, cfg);
  const zero = { in: 0, cached: 0, out: 0 };
  if (!bin) return { ok: false, error: `${ac.bin || a.bin} not found on PATH`, text: '', usage: zero, ms: 0, agent: name };
  // Images (screenshots, designs): codex takes -i files, claude and agy read the paths.
  const ia = images.length ? imageArgs(name, images) : { args: [], promptSuffix: '' };
  const { args, input, model } = a.build({ prompt: ia.promptSuffix ? `${prompt}\n\n${ia.promptSuffix}` : prompt, role, effort, model: modelOverride || ac.model, lean: !!ac.lean, perm, cmds });
  // .orc/mcp.json: the same MCP servers for claude (--mcp-config) and codex (-c mcp_servers.*); agy keeps its own.
  const m = Object.keys(mcp).length ? mcpArgs(name, mcp) : { args: [] };
  if (m.args?.length) {
    const at = name === 'codex' ? args.lastIndexOf('-') : -1;
    if (at >= 0) args.splice(at, 0, ...m.args); else args.push(...m.args);
    const ai = args.indexOf('--allowedTools');
    if (ai >= 0 && m.allowTools?.length) args[ai + 1] = [args[ai + 1], ...m.allowTools].join(',');
  }
  if (ia.args.length) {
    const stdinAt = name === 'codex' ? args.lastIndexOf('-') : -1; // codex: -i is variadic, keep it before "-"
    if (stdinAt >= 0) args.splice(stdinAt, 0, ...ia.args); else args.push(...ia.args);
  }
  // .orc/permissions.json: each CLI enforces what it can natively (claude --disallowedTools,
  // codex sandbox profile, agy deny list); orc stops the agent on anything else.
  if (rules) {
    const pa = agentArgs(name, rules, role, { perm, cwd });
    if (pa.length) {
      const at = name === 'codex' ? args.lastIndexOf('-') : name === 'gemini' ? args.findIndex((x) => x.startsWith('-p=')) : -1;
      if (at >= 0) args.splice(at, 0, ...pa); else args.push(...pa);
    }
  }
  const guard = new AbortController();
  const sig = signal ? AbortSignal.any([signal, guard.signal]) : guard.signal;
  const st = { text: '', ok: null, usage: null, error: null, partial: '' };
  const t0 = Date.now();
  const r = await runStream({
    cmd: bin, args, cwd, input, env: childEnv({ apiKey: !!ac.useApiKey }), signal: sig, timeoutMs, idleMs,
    onLine: (line) => {
      if (line[0] !== '{') return;
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      observe(name, ev); // subscription limits (claude rate_limit_event, failures)
      const act = a.parse(ev, st, cwd);
      if (act) onActivity?.(act);
      if (rules && !st.blocked) {
        for (const x of eventActivities(name, ev, cwd)) {
          const v = checkActivity(rules, x, cwd);
          if (v.blocked) { st.blocked = v; onActivity?.(`⛔ blocked by permissions: ${v.target}`); guard.abort(); break; }
        }
      }
    },
  });
  if (r.killed) {
    st.ok = false;
    st.error = r.killed === 'timeout' ? `timed out after ${minutes(timeoutMs)} in total (raise stepTimeoutMin)`
      : r.killed === 'idle' ? `no output for ${minutes(idleMs)}: the agent looks stuck (raise stepIdleMin if a single command legitimately runs that long)`
        : r.killed;
  } else if (st.ok && !String(st.text || '').trim() && st.denied?.length) {
    st.ok = false;
    st.error = `the agent needed to run a command (${[...new Set(st.denied)].join(', ')}) but commands are not allowed in this mode, so it gave no answer`;
  }
  if (st.blocked) { st.ok = false; st.error = `stopped by orc permissions (${st.blocked.rule}): ${st.blocked.target}`; }
  if (st.ok === null) {
    st.text = st.text || st.partial;
    st.ok = r.code === 0 && !!st.text;
  }
  if (!st.ok && !st.error) st.error = tail(r.stderr, 6, 600) || `exit code ${r.code}`;
  try { m.cleanup?.(); } catch { /* temp file */ }
  return { ...st, usage: st.usage || zero, ms: Date.now() - t0, model, agent: name };
}

// Agents are told to answer with a JSON object; tolerate fences and surrounding prose.
export function extractJSON(text) {
  if (!text) return null;
  let s = String(text);
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1];
  for (let start = s.indexOf('{'), tries = 0; start >= 0 && tries < 20; start = s.indexOf('{', start + 1), tries++) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try { return JSON.parse(s.slice(start, i + 1)); } catch { break; }
      }
    }
  }
  return null;
}
