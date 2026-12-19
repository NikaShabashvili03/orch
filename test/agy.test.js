import test from 'node:test';
import assert from 'node:assert/strict';
import { ADAPTERS } from '../src/agents.js';
import { directPrompt } from '../src/prompts.js';

// Feeds agy's stream-json events to the adapter, as runAgent does.
function run(events) {
  const st = { text: '', ok: null, usage: null, error: null, partial: '' };
  for (const ev of events) ADAPTERS.gemini.parse(ev, st, '/p');
  return st;
}
const delta = (i, t) => ({ event: 'step_update', step_update: { step_index: i, step_type: 'agent_response', state: 'ACTIVE', text_delta: t } });
const result = (r) => ({ event: 'result', result: { status: 'SUCCESS', usage: {}, ...r } });

test('agy: the answer is result.response', () => {
  const st = run([delta(4, 'The folder '), delta(4, 'has one file.'), result({ response: 'The folder has one file.\n' })]);
  assert.equal(st.ok, true);
  assert.equal(st.text, 'The folder has one file.\n');
});

test('agy: an empty response falls back to the last text the agent wrote', () => {
  const st = run([delta(2, 'Checking the project.'), delta(5, 'Nothing is running.'), result({ response: '' })]);
  assert.equal(st.text, 'Nothing is running.');
});

test('agy: an empty response caused by a denied command is not an answer', () => {
  const st = run([delta(2, 'I will run git status.'), result({ response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] })]);
  assert.equal(st.text, '');
  assert.deepEqual(st.denied, ['Bash']);
});

test('agy: plan mode only when commands are not needed', () => {
  const mode = (o) => { const a = ADAPTERS.gemini.build({ prompt: 'p', effort: 'medium', ...o }).args; return a[a.indexOf('--mode') + 1]; };
  assert.equal(mode({ perm: 'plan' }), 'plan');
  assert.equal(mode({ perm: 'plan', cmds: true }), 'auto');
  assert.equal(mode({ perm: 'default' }), 'auto');
});

test('directPrompt: a question may run read-only commands but must write an answer', () => {
  const p = directPrompt({ task: 'what is going on?', convo: [], ask: true });
  assert.match(p, /QUESTION/);
  assert.match(p, /read-only commands/);
  assert.match(p, /do not edit/);
  assert.match(p, /finish with a written answer/i);
  assert.doesNotMatch(p, /PLAN MODE/);
  assert.match(directPrompt({ task: 'x', convo: [], plan: true }), /PLAN MODE/);
  assert.match(directPrompt({ task: 'x', convo: [] }), /Do what is asked/);
});
