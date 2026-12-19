// Configuration: built-in defaults < ~/.orc/config.json (preferences) < <project>/.orc/config.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ORC_DIR = '.orc';

export const DEFAULTS = {
  mode: 'normal', // eco | normal | ultra (ultra = "ultracode": max effort + review + fix workflows)
  run: 'direct', // what typing does: direct (the model chosen in /models) | orch (orchestrator)
  triage: 'auto', // orchestrator: a quick call decides question (direct answer) or task (workflow); off = always a workflow
  router: 'auto', // auto: history picks each step's model · hint: only tells the planner · off
  worktrees: 'on', // parallel steps that share files run in their own worktrees (off: one by one)
  bestOf: 0, // ultracode: N agents do each step, a judge keeps the best (0 = off, 2-4)
  notify: true, // desktop notification when work took at least notifyAfterSec
  notifyAfterSec: 30,
  autoUpdates: true, // install orc updates in the background at start (off: DISABLE_AUTOUPDATER=1)
  vault: true, // shared memory of the agents in .orc/vault (Obsidian markdown)
  mouse: false, // click in the prompt to move the cursor (while on, the terminal no longer selects text or scrolls by itself; hold Shift to select)
  defaultMode: 'default', // mode at start (Shift+Tab cycles): default | acceptEdits | plan | auto
  solo: { agent: 'gemini', model: 'gemini-4-neon-{effort}', effort: 'medium' }, // the direct model
  // Orchestrator
  planner: 'gemini', // who plans and assigns the work
  plannerModel: '', // '' = the agent's model below
  plannerEffort: '', // '' = the mode's default
  executor: 'auto', // auto = the planner gives each step to the best agent; or one agent for all
  executorModel: '',
  effort: 'auto', // executor effort: auto (planner decides per step) | low | medium | high | xhigh | max
  reviewer: 'auto', // auto = an agent other than the step's executor
  agents: {
    gemini: {
      enabled: true, bin: 'agy', model: 'gemini-4-neon-{effort}',
      strengths: 'very large context, whole-codebase understanding, UI/frontend, docs, broad multi-file edits',
    },
    codex: {
      // lean (--ignore-user-config) also drops the user's Windows sandbox setup, which
      // leaves codex unable to write files, so it stays off by default.
      enabled: true, bin: 'codex', model: 'gpt-6-luna', lean: false,
      strengths: 'precise implementation, algorithms, backend logic, tests, shell and build debugging',
    },
    claude: {
      enabled: true, bin: 'claude', model: '', lean: true,
      strengths: 'careful refactors, architecture, tricky bugs, API design, code review, following conventions',
    },
  },
  verify: [], // project checks run after every step that changed files
  stepTimeoutMin: 180, // cap for one agent call (a runaway), in minutes
  stepIdleMin: 30, // a call is stopped when it prints nothing for this long (stuck); 0 = off
  checkTimeoutMin: 5,
};

// What each mode changes. Every agent call has a large fixed cost (system prompt + tools),
// so cheaper modes mostly mean fewer calls.
export const MODES = {
  eco: { planEffort: 'medium', minExec: 'low', maxExec: 'medium', critique: false, review: false, maxFix: 1, parallel: 2, maxSteps: 3, maxPhases: 2 },
  normal: { planEffort: 'high', minExec: 'low', maxExec: 'xhigh', critique: false, review: false, maxFix: 2, parallel: 2, maxSteps: 6, maxPhases: 4 },
  ultra: { planEffort: 'max', minExec: 'high', maxExec: 'max', critique: true, review: true, maxFix: 3, parallel: 3, maxSteps: 10, maxPhases: 6 },
};

const globalDir = () => process.env.ORC_HOME || path.join(os.homedir(), ORC_DIR); // ORC_HOME: tests
const globalFile = () => path.join(globalDir(), 'config.json');
const projectFile = (cwd) => path.join(cwd, ORC_DIR, 'config.json');

function readJSON(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}
function writeJSON(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
export function merge(a, b) {
  const outObj = { ...a };
  for (const [key, v] of Object.entries(b || {})) outObj[key] = isObj(v) && isObj(a[key]) ? merge(a[key], v) : v;
  return outObj;
}

export function loadConfig(cwd) {
  const cfg = merge(merge(DEFAULTS, readJSON(globalFile())), readJSON(projectFile(cwd)));
  if (!MODES[cfg.mode]) cfg.mode = 'normal';
  return cfg;
}

export function savePrefs(patch) {
  writeJSON(globalFile(), merge(readJSON(globalFile()), patch));
}
export function saveProject(cwd, patch) {
  writeJSON(projectFile(cwd), merge(readJSON(projectFile(cwd)), patch));
}
export const paths = { globalFile, projectFile };

// Guess fast, non-interactive project checks.
export function detectVerify(cwd) {
  const has = (f) => fs.existsSync(path.join(cwd, f));
  const cmds = [];
  if (has('package.json')) {
    const pkg = readJSON(path.join(cwd, 'package.json'));
    const scripts = pkg.scripts || {};
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm';
    const run = (s) => (pm === 'npm' ? `npm run ${s} --silent` : `${pm} run ${s}`);
    for (const s of ['typecheck', 'type-check', 'lint', 'test']) {
      const body = scripts[s];
      if (!body || /no test specified/.test(body) || /\b(watch|--watch|dev)\b/.test(body)) continue;
      if (s === 'type-check' && scripts.typecheck) continue;
      cmds.push(run(s));
    }
    if (!cmds.length && scripts.build) cmds.push(run('build'));
  } else if (has('pyproject.toml') || has('pytest.ini') || has('setup.py')) {
    cmds.push('python -m pytest -q -x');
  } else if (has('Cargo.toml')) {
    cmds.push('cargo check -q', 'cargo test -q');
  } else if (has('go.mod')) {
    cmds.push('go build ./...', 'go test ./...');
  }
  return cmds;
}
