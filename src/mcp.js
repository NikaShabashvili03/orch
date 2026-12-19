// One MCP config for all agents: <project>/.orc/mcp.json over <home>/mcp.json (Claude's
// .mcp.json format). claude and codex take servers per call; agy only has a global config.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ORC_DIR } from './config.js';

const homeDir = () => process.env.ORC_HOME || path.join(os.homedir(), ORC_DIR);
const NAME = /^[A-Za-z0-9_-]+$/;

function readServers(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const s = j.mcpServers || j.servers || {};
    return s && typeof s === 'object' ? s : {};
  } catch { return {}; }
}

// { name: spec } with the project's entries over the home's. `disabled: true` drops one.
export function loadMcp(cwd = process.cwd()) {
  const all = { ...readServers(path.join(homeDir(), 'mcp.json')), ...readServers(path.join(cwd, ORC_DIR, 'mcp.json')) };
  const out = {};
  for (const [name, spec] of Object.entries(all)) {
    if (!NAME.test(name) || !spec || typeof spec !== 'object' || spec.disabled) continue;
    if (spec.url || spec.command) out[name] = spec;
  }
  return out;
}

const isHttp = (s) => !!s.url && !s.command;
const toml = (v) => JSON.stringify(v); // JSON strings and arrays are valid TOML
const table = (o) => `{${Object.entries(o).map(([k, v]) => `${toml(k)}=${toml(String(v))}`).join(',')}}`;

// codex: -c overrides, one per field. Tool calls are pre-approved or headless codex fails them.
export function codexArgs(servers) {
  const args = [];
  for (const [n, s] of Object.entries(servers)) {
    const p = `mcp_servers.${n}`;
    if (isHttp(s)) {
      args.push('-c', `${p}.url=${toml(s.url)}`);
      if (s.headers && Object.keys(s.headers).length) args.push('-c', `${p}.http_headers=${table(s.headers)}`);
    } else {
      args.push('-c', `${p}.command=${toml(s.command)}`);
      if (s.args?.length) args.push('-c', `${p}.args=${toml(s.args.map(String))}`);
      if (s.env && Object.keys(s.env).length) args.push('-c', `${p}.env=${table(s.env)}`);
    }
    args.push('-c', `${p}.default_tools_approval_mode="approve"`);
  }
  return args;
}

// claude: --mcp-config <temp file>. Adds to the user's own servers (no --strict-mcp-config).
export function claudeArgs(servers) {
  const file = path.join(os.tmpdir(), `orc-mcp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.json`);
  const mcpServers = {};
  for (const [n, s] of Object.entries(servers)) {
    mcpServers[n] = isHttp(s) ? { type: s.type || 'http', url: s.url, ...(s.headers ? { headers: s.headers } : {}) }
      : { command: s.command, ...(s.args ? { args: s.args } : {}), ...(s.env ? { env: s.env } : {}) };
  }
  fs.writeFileSync(file, JSON.stringify({ mcpServers }), { mode: 0o600 });
  return {
    args: ['--mcp-config', file],
    allowTools: Object.keys(servers).map((n) => `mcp__${n}`), // for --allowedTools in exec/read-only modes
    cleanup: () => { try { fs.unlinkSync(file); } catch { /* gone */ } },
  };
}

// agy has no per-call MCP flag (--settings rejects mcpServers); its servers live in the
// global config and are managed with `agy mcp add`. Returns the commands for an opt-in sync.
export function agyAddCommands(servers) {
  return Object.entries(servers).map(([n, s]) => (isHttp(s)
    ? ['mcp', 'add', ...Object.entries(s.headers || {}).flatMap(([k, v]) => ['--header', `${k}: ${v}`]), n, s.url]
    : ['mcp', 'add', ...Object.entries(s.env || {}).flatMap(([k, v]) => ['--env', `${k}=${v}`]), n, '--', s.command, ...(s.args || []).map(String)]));
}

// -> { args, cleanup?, allowTools?, unsupported? }
export function mcpArgs(agent, servers) {
  if (!servers || !Object.keys(servers).length) return { args: [] };
  if (agent === 'codex') return { args: codexArgs(servers) };
  if (agent === 'claude') return claudeArgs(servers);
  return { args: [], unsupported: true }; // gemini / agy
}
