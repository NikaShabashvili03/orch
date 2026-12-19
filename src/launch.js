// The dialog before a workflow runs, like Claude Code's: the workflow's name, what it will do,
// its phases with the agents of each, a token caution, then
//   Yes, run it · Yes, and don't ask again this session · View raw plan · No
// Typing instead gives the planner feedback for a new plan.
import { k, tag, short, wrap, interactive } from './ui.js';
import { phasesOf, phaseOf } from './phases.js';

// What the Verify phase will do, in words.
export function verifyText(engine) {
  const cfg = engine.cfg;
  const reviewOn = cfg.review === 'on' || (cfg.review !== 'off' && engine.mode.review);
  return [
    (cfg.verify || []).length ? `checks: ${cfg.verify.join(' · ')}` : 'no checks (/init finds them)',
    reviewOn ? `review by ${cfg.reviewer === 'auto' ? 'another model' : cfg.reviewer}` : 'no review',
    `up to ${engine.mode.maxFix} fix round${engine.mode.maxFix === 1 ? '' : 's'}`,
  ].join(' · ');
}

export function launchLines({ engine, name, plan, planner, critic, sel, raw, feedback, cols }) {
  const w = Math.max(40, cols - 4);
  const L = [];
  const add = (s = '') => L.push(s);
  add(k.mag('─'.repeat(Math.min(cols - 1, 100))));
  add(` ${k.bold('Run workflow?')}`);
  add();
  add(`  ${k.green('⏺')} ${k.bold(`Workflow(${name})`)}`);
  for (const l of wrap(plan.summary || '', w - 4)) add(`    ${k.gray(l)}`);
  add();
  if (raw) {
    for (const s of plan.steps) {
      add(`  ${k.bold(s.id)} ${k.gray(`[${phaseOf(plan, s)}]`)} ${s.title} ${engine.who(s.agent, engine.stepModel(s), engine.stepEffort(s))}${s.deps.length ? k.gray(` ← ${s.deps.join(',')}`) : ''}`);
      for (const [lab, v] of [['do', s.do], ['done when', s.done], ['files', s.files.join(', ')], ['check', s.verify]]) {
        if (v) for (const [i, l] of wrap(String(v), w - 16).entries()) add(k.gray(`      ${i ? ' '.repeat(10) : lab.padEnd(10)}${l}`));
      }
    }
    if (plan.assumptions?.length) { add(); for (const a of plan.assumptions) add(k.gray(`  · ${a}`)); }
  } else {
    // The phases the planner chose, each with its agents; Plan before them and Verify after are orc's.
    const phases = phasesOf(plan);
    const tw = Math.min(48, Math.max(10, ...plan.steps.map((s) => s.title.length)));
    const lw = Math.max(9, ...phases.map((p) => p.title.length));
    add(`  ${k.bold('Phases')}`);
    add(`  1. ${'Plan'.padEnd(lw)} ${k.green('✔')} ${engine.who(planner, planner === engine.cfg.planner ? engine.cfg.plannerModel : '', '')}${critic ? k.gray(` · reviewed by ${engine.nameOf(critic, '')}`) : ''}`);
    let lines = 0;
    let hidden = 0;
    phases.forEach((p, n) => {
      const mine = plan.steps.filter((s) => phaseOf(plan, s) === p.title);
      const per = {};
      for (const s of mine) { const kk = `${s.agent}\t${engine.stepModel(s)}`; per[kk] = (per[kk] || 0) + 1; }
      const who = Object.entries(per).map(([a, c]) => `${engine.who(...a.split('\t'), '')} ×${c}`).join(k.gray(' · '));
      add(`  ${n + 2}. ${p.title.padEnd(lw)} ${mine.length ? `${mine.length} agent${mine.length === 1 ? '' : 's'}: ${who}` : k.gray('its steps are planned when the earlier phases are done')}`);
      if (p.detail && phases.length > 1) add(k.gray(`     ${' '.repeat(lw)} ${short(p.detail, 80)}`));
      for (const s of mine) {
        if (lines >= 14) { hidden++; continue; }
        lines++;
        add(`     ${' '.repeat(lw)} ${k.gray(s.id.padEnd(4))}${short(s.title, tw).padEnd(tw)}  ${engine.who(s.agent, engine.stepModel(s), engine.stepEffort(s))}${s.deps.length ? k.gray(` ← ${s.deps.join(',')}`) : ''}`);
      }
    });
    if (hidden) add(k.gray(`     ${' '.repeat(lw)} … ${hidden} more · View raw plan`));
    add(`  ${phases.length + 2}. ${'Verify'.padEnd(lw)} ${k.gray(verifyText(engine))}`);
  }
  add();
  const calls = plan.steps.length * (engine.cfg.review === 'off' ? 1 : 2);
  add(`  ${k.yellow('⚠')} ${k.gray(`About ${calls} more agent call${calls === 1 ? '' : 's'}${plan.steps.length > 25 ? ' · Large workflow' : ''}. Workflows can use a lot of tokens.`)}`);
  add();
  const opts = ['Yes, run it', "Yes, and don't ask again this session", raw ? 'Hide raw plan' : 'View raw plan', 'No'];
  opts.forEach((o, i) => add(i === sel && !feedback ? k.cyan(` ❯ ${i + 1}. ${o}`) : `   ${i + 1}. ${o}`));
  add(feedback ? `   ${k.cyan('Change:')} ${feedback}${k.gray('▏')}` : k.gray('   Or type what to change'));
  add(k.gray(feedback ? '   Enter sends it to the planner · Esc clears' : '   ↑↓ select · Enter confirm · Esc no'));
  return L;
}

const ANSWERS = ['yes', 'always', null, 'no'];

// Resolves 'yes' | 'always' | 'no' | { feedback }, or undefined without a screen.
export async function launchDialog({ engine, name, plan, planner, critic }) {
  let sel = 0;
  let raw = false;
  let feedback = '';
  let drawn = 0; // lines of the last draw: the four options are the 6th to 3rd from the end
  return interactive({
    render: (cols = 100) => {
      const lines = launchLines({ engine, name, plan, planner, critic, sel, raw, feedback, cols });
      drawn = lines.length;
      return lines;
    },
    // A click on an option answers it, as Enter would.
    onMouse: ({ row }) => {
      const i = row - (drawn - 6);
      if (feedback || i < 0 || i > 3) return null;
      sel = i;
      if (sel === 2) { raw = !raw; return {}; }
      return { done: ANSWERS[sel] };
    },
    onKey: (key, s) => {
      const n = key.name;
      if (feedback) {
        if (n === 'escape') feedback = '';
        else if (n === 'return' || n === 'enter') return { done: { feedback: feedback.trim() } };
        else if (n === 'backspace') feedback = feedback.slice(0, -1);
        else if (s && !key.ctrl && !key.meta && s >= ' ') feedback += s;
        return null;
      }
      if (n === 'escape') return { done: 'no' };
      if (n === 'up') sel = (sel + 3) % 4;
      else if (n === 'down') sel = (sel + 1) % 4;
      else if (n === 'return' || n === 'enter') {
        if (sel === 2) { raw = !raw; return null; }
        return { done: ANSWERS[sel] };
      } else if (s && s.length === 1 && s >= '1' && s <= '4') {
        sel = Number(s) - 1;
        if (sel === 2) raw = !raw;
        else return { done: ANSWERS[sel] };
      } else if (s && s.length === 1 && !key.ctrl && !key.meta && s > ' ') feedback = s;
      return null;
    },
  });
}

// A Claude-style question with numbered choices. Resolves the chosen key, null on Esc,
// or undefined without a screen (the caller then asks in plain text).
export function choiceDialog({ title, body = [], options }) {
  let sel = 0;
  let optTop = 0; // line of the first option in the last draw
  return interactive({
    render: (cols = 100) => {
      const head = [
        k.mag('─'.repeat(Math.min(cols - 1, 100))),
        ` ${k.bold(title)}`,
        ...body.flatMap((l) => wrap(l, cols - 4).map((x) => `   ${k.gray(x)}`)),
        '',
      ];
      optTop = head.length;
      return [
        ...head,
        ...options.map((o, i) => (i === sel ? k.cyan(` ❯ ${i + 1}. ${o.label}`) : `   ${i + 1}. ${o.label}`)),
        k.gray('   ↑↓ select · Enter confirm · Esc cancel'),
      ];
    },
    // A click on an option chooses it.
    onMouse: ({ row }) => {
      const i = row - optTop;
      return i >= 0 && i < options.length ? { done: options[i].key } : null;
    },
    onKey: (key, s) => {
      if (key.name === 'escape') return { done: null };
      if (key.name === 'up') sel = (sel + options.length - 1) % options.length;
      else if (key.name === 'down') sel = (sel + 1) % options.length;
      else if (key.name === 'return' || key.name === 'enter') return { done: options[sel].key };
      else if (s && /^[1-9]$/.test(s) && Number(s) <= options.length) return { done: options[Number(s) - 1].key };
      return null;
    },
  });
}
