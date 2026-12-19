// Interactive pickers: /models (all models + Orchestrator), the Orchestrator panel
// (Planner / Executor / Ultracode) and /effort for a single model.
import { catalog, findEntry, fitEffort } from './models.js';
import { available, EFFORTS, ADAPTERS } from './agents.js';
import { MODES, savePrefs } from './config.js';
import { k, interactive, padV, visible, log } from './ui.js';
import { ago } from './sessions.js';

const FOOT = (s) => k.gray(s);
const isEnter = (n) => n === 'return' || n === 'enter';
export const shortName = (e) => e.model.replace(/-?\{effort\}$/, '');

// ●────●────◉────○  high
export function slider(options, value, focused) {
  const levels = options.filter((o) => o !== 'auto');
  const pos = levels.indexOf(value);
  const hi = focused ? k.cyan : (x) => x;
  let s = '';
  levels.forEach((_, i) => {
    if (i) s += i <= pos ? hi('────') : k.gray('────');
    s += i < pos ? hi('●') : i === pos ? hi('◉') : k.gray('○');
  });
  return `${padV(s, 26)}  ${focused ? k.cyan(k.bold(value)) : value}`;
}

function entries(engine) {
  return catalog(available(engine.cfg));
}
function soloEntry(engine, list) {
  const { solo, agents } = engine.cfg;
  return findEntry(list, solo.agent, solo.model || agents[solo.agent]?.model);
}
function plannerEntry(engine, list) {
  const c = engine.cfg;
  return findEntry(list, c.planner, c.plannerModel || c.agents[c.planner]?.model) || list[0];
}
function executorEntry(engine, list) {
  const c = engine.cfg;
  return c.executor === 'auto' ? null : findEntry(list, c.executor, c.executorModel || c.agents[c.executor]?.model);
}

// One line describing what typing a task will do right now.
export function activeSummary(engine) {
  const c = engine.cfg;
  const list = entries(engine);
  const ultra = c.mode === 'ultra' ? k.mag('ultracode on') : 'ultracode off';
  if (engine.only) return k.gray(`only ${engine.only} · ${ultra}`);
  if (c.run === 'orch') {
    const p = plannerEntry(engine, list);
    const e = executorEntry(engine, list);
    const pe = p ? fitEffort(c.plannerEffort || MODES[c.mode].planEffort, p.efforts) : c.plannerEffort || MODES[c.mode].planEffort;
    return k.gray(`orchestrator · planner ${p?.label || c.planner}·${pe} → executor ${e ? e.label : 'auto team'}·${c.effort} · ${ultra}`);
  }
  const s = soloEntry(engine, list);
  return k.gray(`model ${s?.label || c.solo.agent} · ${c.solo.effort} · ${ultra}`);
}

// ── generic row/field panel ─────────────────────────────────────────────
// rows: [{ label, fields: [{ kind: 'choice'|'toggle'|'effort', options, index, show?, note? }] }]
export function fieldsPanel({ title, subtitle, rows, focus = [0, 0], onChange }) {
  let [r, f] = focus;
  const positions = () => rows.flatMap((row, ri) => row.fields.map((_, fi) => [ri, fi]));
  const labelW = Math.max(...rows.map((row) => row.label.length)) + 2;
  const render = () => {
    const choiceW = Math.max(8, ...rows.flatMap((row) => row.fields.filter((x) => x.kind !== 'effort')
      .flatMap((x) => x.options.map((o) => visible(x.show(o)).length))));
    const lines = [k.bold(title)];
    if (subtitle) lines.push(k.gray(subtitle));
    lines.push('');
    rows.forEach((row, ri) => {
      const cur = ri === r;
      let line = `${cur ? k.cyan('▸') : ' '} ${padV(cur ? k.bold(row.label) : k.gray(row.label), labelW)}`;
      row.fields.forEach((fld, fi) => {
        const focused = cur && fi === f;
        const opt = fld.options[fld.index];
        if (fld.kind === 'effort') {
          line += `   ${k.gray('Effort')}  ${slider(fld.options, opt, focused)}`;
          return;
        }
        const text = fld.show(opt);
        const box = focused ? `${k.cyan('◂')} ${k.cyan(k.bold(`[${text}]`))} ${k.cyan('▸')}` : `   ${cur ? text : k.gray(text)}   `;
        line += padV(box, choiceW + 7);
        if (fld.kind === 'choice') line += k.gray(`${fld.index + 1} of ${fld.options.length}`.padStart(8));
        if (fld.note) line += k.gray(`   ${fld.note(opt)}`);
      });
      lines.push(line);
    });
    lines.push('', FOOT('Tab/↑↓ move · ←→ change · Enter save · Esc cancel'));
    return lines;
  };
  const onKey = (key) => {
    const name = key.name;
    if (name === 'escape') return { done: null };
    if (isEnter(name)) return { done: rows };
    if (name === 'tab') {
      const ps = positions();
      const i = ps.findIndex(([a, b]) => a === r && b === f);
      [r, f] = ps[(i + (key.shift ? ps.length - 1 : 1)) % ps.length];
    } else if (name === 'up' || name === 'down') {
      r = (r + (name === 'down' ? 1 : rows.length - 1)) % rows.length;
      f = Math.min(f, rows[r].fields.length - 1);
    } else if (name === 'left' || name === 'right') {
      const fld = rows[r].fields[f];
      const n = fld.options.length;
      const d = name === 'right' ? 1 : -1;
      fld.index = fld.kind === 'effort' ? Math.min(n - 1, Math.max(0, fld.index + d)) : (fld.index + d + n) % n;
      onChange?.(rows, r, f);
    }
    return null;
  };
  // A click on a row moves the focus to it (the title, the optional subtitle and a blank line come first).
  const onMouse = ({ row }) => {
    const i = row - (subtitle ? 3 : 2);
    if (i < 0 || i >= rows.length) return null;
    r = i;
    f = Math.min(f, rows[r].fields.length - 1);
    return {};
  };
  return interactive({ render, onKey, onMouse });
}

const effortIndex = (options, value) => {
  if (options.includes(value)) return options.indexOf(value);
  const v = fitEffort(value, options.filter((o) => o !== 'auto'));
  return Math.max(0, options.indexOf(v));
};
const ultraNote = (o) => (o === 'on' ? 'max effort · review by another model · more fix rounds' : 'checks and fixes only');

// ── Orchestrator: Planner / Executor / Ultracode ────────────────────────
export async function orchestratorPanel(engine, focusRow = 0) {
  const cfg = engine.cfg;
  const list = entries(engine);
  if (!list.length) return log(k.red('No agents available. /doctor shows why.'));
  const execOptions = [null, ...list];
  const execEfforts = (e) => ['auto', ...(e ? e.efforts : EFFORTS)];
  const p = plannerEntry(engine, list);
  const e = executorEntry(engine, list);
  const label = (x) => (x ? x.label : 'Auto · team');
  const rows = [
    {
      label: 'Planner',
      fields: [
        { kind: 'choice', options: list, index: list.indexOf(p), show: label },
        { kind: 'effort', options: p.efforts, index: effortIndex(p.efforts, cfg.plannerEffort || MODES[cfg.mode].planEffort) },
      ],
    },
    {
      label: 'Executor',
      fields: [
        { kind: 'choice', options: execOptions, index: Math.max(0, execOptions.indexOf(e)), show: label },
        { kind: 'effort', options: execEfforts(e), index: effortIndex(execEfforts(e), cfg.effort || 'auto') },
      ],
    },
    { label: 'Ultracode', fields: [{ kind: 'toggle', options: ['off', 'on'], index: cfg.mode === 'ultra' ? 1 : 0, show: (o) => o, note: ultraNote }] },
  ];
  const onChange = (rs, r, f) => {
    if (r < 2 && f === 0) {
      const chosen = rs[r].fields[0].options[rs[r].fields[0].index];
      const eff = rs[r].fields[1];
      const prev = eff.options[eff.index];
      eff.options = r === 0 ? chosen.efforts : execEfforts(chosen);
      eff.index = effortIndex(eff.options, prev);
    }
    if (r === 2) {
      // Ultracode on pushes the sliders to the top; off brings the planner back to high.
      const on = rs[2].fields[0].index === 1;
      const pe = rs[0].fields[1];
      pe.index = on ? pe.options.length - 1 : effortIndex(pe.options, 'high');
      const ee = rs[1].fields[1];
      if (on && ee.options[ee.index] !== 'auto') ee.index = ee.options.length - 1;
    }
  };
  const res = await fieldsPanel({
    title: 'Orchestrator', subtitle: 'The planner splits the task; the executor (or the whole team) runs the steps.',
    rows, focus: [focusRow, 0], onChange,
  });
  if (res === undefined) return log(`Orchestrator: ${activeSummary(engine)}\n${k.gray('Open orc in a terminal to change it, or use /planner, /effort, /mode.')}`);
  if (!res) return log(k.gray('Cancelled.'));
  const pick = (r, f) => rows[r].fields[f].options[rows[r].fields[f].index];
  const pl = pick(0, 0);
  const ex = pick(1, 0);
  const patch = {
    run: 'orch',
    planner: pl.agent, plannerModel: pl.model, plannerEffort: pick(0, 1),
    executor: ex ? ex.agent : 'auto', executorModel: ex ? ex.model : '', effort: pick(1, 1),
    mode: pick(2, 0) === 'on' ? 'ultra' : cfg.mode === 'ultra' ? 'normal' : cfg.mode,
  };
  Object.assign(cfg, patch);
  savePrefs(patch);
  log(`${k.green('✔')} ${activeSummary(engine)}`);
}

// ── /effort for the single model ────────────────────────────────────────
export async function soloEffortPanel(engine) {
  const cfg = engine.cfg;
  const list = entries(engine);
  const s = soloEntry(engine, list);
  if (!s) return log(k.red('No model selected. /models picks one.'));
  let before = cfg.solo.effort;
  const rows = [
    { label: s.label, fields: [{ kind: 'effort', options: s.efforts, index: effortIndex(s.efforts, cfg.solo.effort || 'medium') }] },
    { label: 'Ultracode', fields: [{ kind: 'toggle', options: ['off', 'on'], index: cfg.mode === 'ultra' ? 1 : 0, show: (o) => o, note: ultraNote }] },
  ];
  const onChange = (rs, r) => {
    const eff = rs[0].fields[0];
    if (r === 0) before = eff.options[eff.index];
    if (r === 1) eff.index = rs[1].fields[0].index === 1 ? eff.options.length - 1 : effortIndex(eff.options, before);
  };
  const res = await fieldsPanel({ title: 'Effort', subtitle: `${s.label} handles what you type. Ultracode adds review and fix workflows.`, rows, onChange });
  if (res === undefined) return log(activeSummary(engine));
  if (!res) return log(k.gray('Cancelled.'));
  const patch = {
    solo: { ...cfg.solo, effort: rows[0].fields[0].options[rows[0].fields[0].index] },
    mode: rows[1].fields[0].index === 1 ? 'ultra' : cfg.mode === 'ultra' ? 'normal' : cfg.mode,
  };
  Object.assign(cfg, patch);
  savePrefs(patch);
  log(`${k.green('✔')} ${activeSummary(engine)}`);
}

// ── /models: every model, plus the Orchestrator ─────────────────────────
export async function modelsPicker(engine) {
  const cfg = engine.cfg;
  const list = entries(engine);
  if (!list.length) return log(k.red('No agents available. /doctor shows why.'));
  const items = [{ orch: true, label: 'Orchestrator', desc: 'plans the task and runs the steps with the team' },
    ...list.map((e) => ({ entry: e, label: e.label, desc: ADAPTERS[e.agent].label }))];
  const currentSolo = soloEntry(engine, list);
  const current = cfg.run !== 'direct' ? 0 : Math.max(1, items.findIndex((it) => it.entry === currentSolo));
  const effort = new Map(list.map((e) => [e, effortIndex(e.efforts, e === currentSolo ? cfg.solo.effort : cfg.solo.effort || 'medium')]));
  let sel = current;
  let ultra = cfg.mode === 'ultra';
  const w = Math.max(...items.map((i) => i.label.length));

  const render = () => {
    const lines = [k.bold('Select model'), k.gray('What you type goes to this model. The Orchestrator plans and splits the work across the team.'), ''];
    items.forEach((it, i) => {
      const on = i === sel;
      const mark = i === current ? k.green(' ✓') : '';
      const name = `${String(i + 1).padStart(2)}. ${it.label.padEnd(w)}`;
      lines.push(`${on ? k.cyan('›') : ' '} ${on ? k.cyan(k.bold(name)) : name}  ${k.gray(it.desc)}${mark}`);
      if (i === 0) lines.push(k.gray('   ─────'));
    });
    lines.push('');
    const it = items[sel];
    if (it.orch) lines.push(`  ${k.gray('Enter to set the planner, the executor and their efforts')}`);
    else lines.push(`  ${k.gray('Effort')}     ${slider(it.entry.efforts, it.entry.efforts[effort.get(it.entry)], true)}   ${k.gray('←→')}`);
    lines.push(`  ${k.gray('Ultracode')}  ${ultra ? k.mag(k.bold('on')) : 'off'}   ${k.gray(`${ultraNote(ultra ? 'on' : 'off')} · Tab`)}`);
    lines.push('', FOOT('↑↓ choose · ←→ effort · Tab ultracode · Enter select · Esc cancel'));
    return lines;
  };
  const onKey = (key, s) => {
    const name = key.name;
    const it = items[sel];
    if (name === 'escape') return { done: null };
    if (isEnter(name)) return { done: sel };
    if (name === 'up' || name === 'down') sel = (sel + (name === 'down' ? 1 : items.length - 1)) % items.length;
    else if (/^[1-9]$/.test(s || '') && Number(s) <= items.length) sel = Number(s) - 1;
    else if ((name === 'left' || name === 'right') && !it.orch) {
      const n = it.entry.efforts.length;
      effort.set(it.entry, Math.min(n - 1, Math.max(0, effort.get(it.entry) + (name === 'right' ? 1 : -1))));
    } else if (name === 'tab') {
      ultra = !ultra;
      if (ultra && !it.orch) effort.set(it.entry, it.entry.efforts.length - 1);
    }
    return null;
  };

  const res = await interactive({ render, onKey });
  if (res === undefined) {
    items.forEach((it, i) => log(`${i === current ? '›' : ' '} ${it.orch ? 'orchestrator' : shortName(it.entry)}  ${k.gray(it.label)}`));
    return log(k.gray('Pick one with /model <name>.'));
  }
  if (res === null) return log(k.gray('Cancelled.'));
  const it = items[res];
  const mode = ultra ? 'ultra' : cfg.mode === 'ultra' ? 'normal' : cfg.mode;
  if (it.orch) {
    Object.assign(cfg, { run: 'orch', mode });
    savePrefs({ run: 'orch', mode });
    return orchestratorPanel(engine);
  }
  const patch = { run: 'direct', mode, solo: { agent: it.entry.agent, model: it.entry.model, effort: it.entry.efforts[effort.get(it.entry)] } };
  Object.assign(cfg, patch);
  savePrefs(patch);
  log(`${k.green('✔')} ${activeSummary(engine)}`);
}

// /model <name> without the picker: "orchestrator", "opus", "gpt-6-luna", "gemini-4-neon"…
export function selectModel(engine, query, { persist = true, quiet = false } = {}) {
  const cfg = engine.cfg;
  const q = query.toLowerCase().trim();
  const save = (p) => { if (persist) savePrefs(p); };
  const done = () => { if (!quiet) log(`${k.green('✔')} ${activeSummary(engine)}`); return true; };
  if (['orchestrator', 'orch'].includes(q)) {
    cfg.run = 'orch';
    save({ run: 'orch' });
    return done();
  }
  const list = entries(engine);
  const e = list.find((x) => shortName(x) === q || x.label.toLowerCase() === q)
    || list.find((x) => shortName(x).includes(q) || x.label.toLowerCase().includes(q));
  if (!e) { log(k.red(`No model matches "${query}". /models lists them.`)); return false; }
  const patch = { run: 'direct', solo: { agent: e.agent, model: e.model, effort: fitEffort(cfg.solo.effort || 'medium', e.efforts) } };
  Object.assign(cfg, patch);
  save(patch);
  return done();
}

export function modelNames(engine) {
  return [['orchestrator', 'plan + team'], ...entries(engine).map((e) => [shortName(e), e.label])];
}

// ── /resume: saved conversations, newest first; type to search ──────────
export async function sessionPicker(list) {
  if (!list.length) { log(k.gray('No saved conversations in this folder yet.')); return null; }
  let sel = 0;
  let query = '';
  const shown = () => list.filter((x) => !query || x.title.toLowerCase().includes(query.toLowerCase()));
  const render = (cols = 100) => {
    const items = shown();
    sel = Math.min(sel, Math.max(0, items.length - 1));
    const top = Math.min(Math.max(0, sel - 9), Math.max(0, items.length - 10));
    const lines = [k.bold('Resume a conversation'), '',
      k.gray(`     ${'Modified'.padEnd(18)}${'Created'.padEnd(18)}${'Msgs'.padEnd(6)}Summary`)];
    items.slice(top, top + 10).forEach((x, i) => {
      const on = top + i === sel;
      const row = `${String(top + i + 1).padStart(2)}. ${ago(x.updated).padEnd(18)}${ago(x.created).padEnd(18)}${String(x.turns).padEnd(6)}${x.title}`;
      lines.push(on ? k.cyan(`${'❯'} ${row}`) : `  ${row}`);
    });
    if (!items.length) lines.push(k.gray('  no match'));
    if (items.length > 10) lines.push(k.gray(`  ↕ ${items.length} conversations`));
    lines.push('', `  ${k.gray('Search:')} ${query}${k.gray('▏')}`, k.gray('  type to search · ↑↓ select · Enter resume · Esc cancel'));
    return lines;
  };
  const res = await interactive({
    render,
    onKey: (key, s) => {
      const items = shown();
      if (key.name === 'escape') return { done: null };
      if (key.name === 'return' || key.name === 'enter') return { done: items[sel]?.id ?? null };
      if (key.name === 'up') sel = (sel + items.length - 1) % Math.max(1, items.length);
      else if (key.name === 'down') sel = (sel + 1) % Math.max(1, items.length);
      else if (key.name === 'backspace') query = query.slice(0, -1);
      else if (s && !key.ctrl && !key.meta && s >= ' ') { query += s; sel = 0; }
      return null;
    },
  });
  if (res === undefined) {
    list.slice(0, 20).forEach((x) => log(`  ${x.id.slice(0, 8)}  ${ago(x.updated).padEnd(16)} ${String(x.turns).padStart(3)} msgs  ${x.title}`));
    log(k.gray('Resume one with: orc --resume <id>'));
    return null;
  }
  return res;
}

// ── /config: the settings that matter, on one panel ─────────────────────
export async function settingsPanel(engine) {
  const cfg = engine.cfg;
  const RUN = ['direct', 'orch'];
  const MODES4 = ['default', 'acceptEdits', 'plan', 'auto'];
  const runName = { direct: 'one model (direct)', orch: 'orchestrator' };
  const onoff = (v) => (v ? 1 : 0);
  const rows = [
    { label: 'Typing a task', fields: [{ kind: 'toggle', options: RUN, index: Math.max(0, RUN.indexOf(cfg.run)), show: (o) => runName[o] }] },
    { label: 'Start in mode', fields: [{ kind: 'toggle', options: MODES4, index: Math.max(0, MODES4.indexOf(cfg.defaultMode || 'default')), show: (o) => o }] },
    { label: 'Ultracode', fields: [{ kind: 'toggle', options: ['off', 'on'], index: onoff(cfg.mode === 'ultra'), show: (o) => o }] },
    { label: 'Review each step', fields: [{ kind: 'toggle', options: ['auto', 'on', 'off'], index: Math.max(0, ['auto', 'on', 'off'].indexOf(cfg.review || 'auto')), show: (o) => o }] },
    { label: 'Reviewer', fields: [{ kind: 'toggle', options: ['auto', 'gemini', 'codex', 'claude'], index: Math.max(0, ['auto', 'gemini', 'codex', 'claude'].indexOf(cfg.reviewer)), show: (o) => o }] },
    ...['gemini', 'codex', 'claude'].map((a) => ({ label: `Agent ${a}`, fields: [{ kind: 'toggle', options: ['off', 'on'], index: onoff(cfg.agents[a]?.enabled !== false), show: (o) => o }] })),
  ];
  const res = await fieldsPanel({ title: 'Settings', subtitle: `Saved to ~/.orc/config.json`, rows });
  if (res === undefined) return log(JSON.stringify({ run: cfg.run, mode: cfg.mode, review: cfg.review ?? 'auto', reviewer: cfg.reviewer, solo: cfg.solo }, null, 2));
  if (!res) return log(k.gray('Cancelled.'));
  const v = (i) => rows[i].fields[0].options[rows[i].fields[0].index];
  const patch = {
    run: v(0), defaultMode: v(1), mode: v(2) === 'on' ? 'ultra' : cfg.mode === 'ultra' ? 'normal' : cfg.mode, review: v(3), reviewer: v(4),
    agents: { gemini: { enabled: v(5) === 'on' }, codex: { enabled: v(6) === 'on' }, claude: { enabled: v(7) === 'on' } },
  };
  for (const [a, o] of Object.entries(patch.agents)) cfg.agents[a].enabled = o.enabled;
  Object.assign(cfg, { ...patch, agents: cfg.agents });
  savePrefs(patch);
  log(`${k.green('✔')} ${activeSummary(engine)}`);
}
