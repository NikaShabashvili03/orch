import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMcp, mcpArgs, agyAddCommands } from '../src/mcp.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-mcp-'));
process.env.ORC_HOME = path.join(tmp, 'home');
fs.mkdirSync(process.env.ORC_HOME, { recursive: true });
fs.mkdirSync(path.join(tmp, 'proj', '.orc'), { recursive: true });
fs.writeFileSync(path.join(process.env.ORC_HOME, 'mcp.json'), JSON.stringify({ mcpServers: { a: { command: 'node', args: ['a.js'] }, b: { url: 'http://x/mcp' } } }));
fs.writeFileSync(path.join(tmp, 'proj', '.orc', 'mcp.json'), JSON.stringify({ mcpServers: { a: { command: 'py' }, b: { disabled: true, url: 'u' }, c: { type: 'http', url: 'http://c', headers: { Authorization: 'Bearer t' } }, 'bad name': { command: 'x' } } }));

test('loadMcp merges project over home, drops disabled and bad names', () => {
  const s = loadMcp(path.join(tmp, 'proj'));
  assert.deepEqual(Object.keys(s).sort(), ['a', 'c']);
  assert.equal(s.a.command, 'py');
});

test('codex args are -c overrides with approval', () => {
  const { args } = mcpArgs('codex', { a: { command: 'node', args: ['x.js'], env: { K: 'v' } }, c: { url: 'http://c', headers: { H: 'v' } } });
  assert.ok(args.includes('mcp_servers.a.command="node"'));
  assert.ok(args.includes('mcp_servers.a.args=["x.js"]'));
  assert.ok(args.includes('mcp_servers.a.env={"K"="v"}'));
  assert.ok(args.includes('mcp_servers.c.url="http://c"'));
  assert.ok(args.includes('mcp_servers.a.default_tools_approval_mode="approve"'));
});

test('claude args write a temp file and clean it up', () => {
  const r = mcpArgs('claude', { a: { command: 'node', args: ['x'] }, c: { url: 'http://c' } });
  assert.equal(r.args[0], '--mcp-config');
  const j = JSON.parse(fs.readFileSync(r.args[1], 'utf8'));
  assert.equal(j.mcpServers.a.command, 'node');
  assert.equal(j.mcpServers.c.type, 'http');
  assert.deepEqual(r.allowTools, ['mcp__a', 'mcp__c']);
  r.cleanup();
  assert.ok(!fs.existsSync(r.args[1]));
});

test('agy is unsupported per call; empty servers give no args', () => {
  assert.equal(mcpArgs('gemini', { a: { command: 'x' } }).unsupported, true);
  assert.deepEqual(mcpArgs('claude', {}), { args: [] });
  assert.deepEqual(agyAddCommands({ a: { command: 'node', args: ['x'] } })[0], ['mcp', 'add', 'a', '--', 'node', 'x']);
});
