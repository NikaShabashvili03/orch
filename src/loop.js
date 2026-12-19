// /loop: repeat a task until a condition holds (or on a timer). The lead passes engine.runTask.
import { sh, tail } from './proc.js';

const UNITS = { s: 1000, m: 60000, h: 3600000, d: 86400000 };

export function parseDuration(s) {
  const m = String(s || '').trim().match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i);
  return m ? Math.round(Number(m[1]) * UNITS[m[2].toLowerCase()]) : 0;
}

// "until "npm test" fix tests" | "5 fix lint" | "every 10m check x" | "until tests pass: fix them"
// until.shell is true for a quoted/backticked command, false for text an agent judges.
export function parseLoopArgs(str) {
  let s = String(str || '').trim().replace(/^\/loop\b\s*/i, '');
  const out = { task: '', until: '', shell: false, max: 0, everyMs: 0 };
  for (let guard = 0; guard < 4; guard++) {
    let m;
    if ((m = s.match(/^every\s+(\d+(?:\.\d+)?\s*[smhd])\b\s*/i))) {
      out.everyMs = parseDuration(m[1]);
      s = s.slice(m[0].length);
    } else if ((m = s.match(/^(\d+)\s+(?=\S)/))) {
      out.max = Number(m[1]);
      s = s.slice(m[0].length);
    } else if ((m = s.match(/^until\s+(?:"([^"]+)"|'([^']+)'|`([^`]+)`)\s*/i))) {
      out.until = m[1] || m[2] || m[3];
      out.shell = true;
      s = s.slice(m[0].length);
    } else if ((m = s.match(/^until\s+([^:]+?)\s*:\s*/i))) {
      out.until = m[1];
      s = s.slice(m[0].length);
    } else break;
  }
  out.task = s.trim();
  return out;
}

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

export function buildPrompt(task, until, prev, round) {
  const lines = [task];
  if (until) lines.push('', `Goal: keep working until this holds: ${until}`);
  if (prev && round > 1) lines.push('', `Attempt ${round - 1} did not finish. What the check said:`, tail(prev, 40, 3000), 'Fix this and continue.');
  return lines.join('\n');
}

export async function runLoop({ task, until = '', max = 5, everyMs = 0, runTask, check, log = () => {}, signal, cwd } = {}) {
  if (!task && !until) throw new Error('loop needs a task');
  const judge = check || (until ? async () => {
    const r = await sh(until, { cwd, signal });
    return { done: r.code === 0, detail: r.out };
  } : null);
  const rounds = [];
  let prev = '';
  let reason = 'max';
  for (let round = 1; round <= max; round++) {
    if (signal?.aborted) { reason = 'aborted'; break; }
    log(`loop ${round}/${max}${until ? ` · until: ${until}` : ''}`);
    let error = null;
    try { await runTask(buildPrompt(task, until, prev, round)); } catch (e) { error = e.message || String(e); }
    if (signal?.aborted) { rounds.push({ round, error, done: false }); reason = 'aborted'; break; }
    let res = { done: false, detail: error ? `task failed: ${error}` : '' };
    if (judge) {
      try { res = await judge(); } catch (e) { res = { done: false, detail: `check failed: ${e.message}` }; }
    }
    rounds.push({ round, error, done: !!res.done, detail: res.detail || '' });
    if (res.done) { reason = 'done'; log(`loop: condition met after ${round} round(s)`); break; }
    prev = res.detail || prev;
    if (round < max && everyMs) await sleep(everyMs, signal);
  }
  if (signal?.aborted) reason = 'aborted';
  const last = rounds[rounds.length - 1];
  return {
    ok: reason === 'done' || (!judge && reason === 'max' && !rounds.some((r) => r.error)),
    reason, rounds: rounds.length, last: last?.detail || '',
    summary: `loop ${reason}: ${rounds.length} round(s)${reason === 'max' && judge ? ' · condition not met' : ''}`,
  };
}
