// Prompt templates. Kept short on purpose: every word here is paid for on every call.

const PLAN_SHAPE = `{"goal":"the task restated in English, complete and precise","summary":"one or two sentences","assumptions":[],"questions":[],"answer":"",
"phases":[{"title":"Audit","detail":"what this phase achieves, one line","expand":false}],
"steps":[{"id":"s1","phase":"Audit","title":"short imperative","agent":"<team member>","effort":"low|medium|high|xhigh",
"deps":[],"files":["path"],"role":"","do":"exact instructions","done":"how to tell it is finished","verify":""}]}`;

// What a step does, for the phase it sits in: orc's own phases are not the planner's to make.
const PHASE_RULES = (mode) => `- PHASES: group the steps into phases named for what happens in them (for example Audit, Design, Implement, Migrate, Test, Document), at most ${mode.maxPhases || 4}. Phases run one after another: every step of a phase must finish before the next phase starts, and steps inside a phase run in parallel when their files differ. Each step names its phase. Put investigation first (an Audit step reads and reports, it does not edit) when the change should be based on what is found. A small task is one phase, "Execute". Do not make phases called Plan or Verify: orc plans, and runs the project's checks and a review after the steps itself.
- A later phase whose steps depend on what an earlier phase finds (an audit lists the problems, one fix step per problem) is declared with "expand": true and no steps. After the earlier phases are done you are asked for its steps, with the findings in front of you. Use it only when the number or kind of steps cannot be known now.`;

function team(cfg, members) {
  return members.map((m) => `- ${m}: ${cfg.agents[m]?.strengths || ''}`).join('\n');
}

export function planPrompt({ task, cwd, map, cfg, members, mode, verify, prev, feedback, answers, roles = '' }) {
  return `You are the ORCHESTRATOR of a team of coding agents. Plan the work; do not edit any file.

TASK:
${task}
${answers ? `\nUSER CLARIFICATIONS:\n${answers}\n` : ''}
WORKSPACE: ${cwd}
${map}

TEAM (give each step to the best fit):
${team(cfg, members)}
${roles ? `\n${roles}\n` : ''}
RULES
- Each step runs in a fresh agent with no memory of the others, and every call has a large fixed cost. Use as few steps as the task allows: 1 for a small change, at most ${mode.maxSteps}. Merge small related edits.
${PHASE_RULES(mode)}
- A step must stand alone: name the files, say exactly what to change, and how to tell it is done. A step that only investigates says in "done" what it must report (its summary is handed to the later phases).
- deps: ids that must finish first. Steps without a dependency between them run in parallel, so give them disjoint files.
- effort: low = mechanical, medium = normal, high = tricky, xhigh = hard algorithmic or design work.
- verify: optional quick non-interactive shell command proving the step. Never a server, watcher or prompt. It runs in ${process.platform === 'win32' ? 'Windows cmd.exe: no POSIX syntax such as test, $(...), grep or cat; prefer node -e "..."' : 'sh'}.${verify.length ? `\n- Already run after every step: ${verify.join(' ; ')}` : ''}
- If the request is only a question, or nothing should change, return "steps":[] and the reply in "answer".
- "questions": only for information you cannot reasonably assume and that would change the plan. Otherwise assume and list it in "assumptions".
- Read files only when the map is not enough.
- LANGUAGE: the agents work in English. Write goal, summary, assumptions, titles, do, done and verify in English, whatever language the TASK is in (translate it faithfully: names, paths and quoted text stay as they are). Write only "answer" and "questions" in the language of the TASK, because the user reads those.
${prev ? (prev.paused
    ? `\nTHIS WORKFLOW WAS PAUSED BY THE USER. Its plan, with each step's status:\n${JSON.stringify(prev)}\nTHE USER NOW SAYS:\n${feedback}\nIf that changes or adds to this work, return the revised plan: keep every "done" step exactly as it is (same id, same fields), and revise, add or drop the others. If it is unrelated to this work (a new request or just a question), return only {"unrelated":true}.\n`
    : `\nPREVIOUS PLAN:\n${JSON.stringify(prev)}\nUSER FEEDBACK ON IT:\n${feedback}\nReturn the revised plan.\n`) : ''}
Reply with ONLY this JSON, no prose and no code fence:
${PLAN_SHAPE}`;
}

// A phase declared with "expand": its steps are asked for once the earlier phases are done.
export function phasePrompt({ goal, phase, phases, done, cfg, members, mode, left }) {
  return `You are the ORCHESTRATOR of a team of coding agents. Plan one phase of a running workflow; do not edit any file.

GOAL: ${goal}

PHASES OF THE WORKFLOW, in order: ${phases.map((p) => p.title).join(' → ')}
PHASE TO PLAN NOW: ${phase.title}${phase.detail ? ` (${phase.detail})` : ''}

WHAT THE EARLIER PHASES FOUND AND DID:
${done || '- nothing recorded'}

TEAM (give each step to the best fit):
${team(cfg, members)}

RULES
- Steps of this phase run in parallel when their files differ, so give parallel steps disjoint files. A step runs in a fresh agent: name the files, say exactly what to do and how to tell it is done.
- Use as few steps as the findings allow, at most ${left}. Merge small related items into one step.
- If the earlier phases found nothing to do for this phase, return "steps":[].
- Write everything in English.

Reply with ONLY this JSON, no prose and no code fence:
{"steps":[{"id":"x1","title":"short imperative","agent":"<team member>","effort":"low|medium|high|xhigh","deps":[],"files":["path"],"role":"","do":"exact instructions","done":"how to tell it is finished","verify":""}]}`;
}

export function critiquePrompt({ task, plan, cfg, members }) {
  return `You review a plan another agent wrote for a team of coding agents. Do not edit files.

TASK:
${task}

TEAM:
${team(cfg, members)}

PLAN:
${JSON.stringify(plan)}

Check: missing work, wrong order or deps, steps that cannot run alone, parallel steps sharing files, wrong agent for the job, more steps than needed (each costs a lot), unsafe verify commands.
Reply with ONLY JSON: the corrected plan in the same shape plus "issues":["what you changed and why"]. If it is already good, return it unchanged with "issues":[].`;
}

export function execPrompt({ task, step, history, extra }) {
  const done = history.length ? history.map((h) => `- ${h}`).join('\n') : '- nothing yet';
  return `You are a coding agent doing ONE step of a larger plan, in the current directory.

OVERALL GOAL: ${task}

ALREADY DONE BY OTHER AGENTS:
${done}

YOUR STEP ${step.id}: ${step.title}
Files: ${step.files?.length ? step.files.join(', ') : 'as needed'}
Do: ${step.do}
Done when: ${step.done}${step.roleRules ? `\nRole rules (${step.role}):\n${step.roleRules}` : ''}
${extra ? `\n${extra}\n` : ''}
Rules: change only what this step needs; keep the existing style; no unrelated refactors; never start servers, watchers or interactive programs; quick checks are fine. If a check named in the step cannot run because of project setup (for example a missing npm script), verify another way (run the test file directly), report "done" and say so in note: "blocked" is only for work you could not do.
If you cannot go on without information another agent has (how an earlier step shaped an API, why it chose something), you may stop early and ask instead: {"status":"question","ask":{"to":"<an earlier step id, or planner>","question":"one precise question"}}. You get the answer and run again. Ask only when reading the code cannot tell you.
Write summary, note and learned in English.
Finish with ONLY this JSON: {"status":"done"|"blocked","summary":"what you changed, 1-2 sentences; for a step that only investigates, what you found, concrete and complete (file names, numbers), up to 12 lines: later phases rely on it","note":"blocker or follow-up, else empty","learned":["lasting facts about this project the next agents should know (a command that works, a gotcha, where something lives); usually empty"]}`;
}

// Another agent's question during a workflow, answered by the agent that did the step it asks about.
export function answerPrompt({ task, asker, question, about }) {
  return `You are one of several coding agents on a shared plan in the current directory.

OVERALL GOAL: ${task}
${about ? `YOU DID STEP ${about.id}: ${about.title}${about.summary ? `\nYour summary then: ${about.summary}` : ''}${about.files?.length ? `\nFiles: ${about.files.join(', ')}` : ''}` : 'YOU PLANNED this work.'}

The agent on step ${asker.id} (${asker.title}) asks you:
${question}

Answer precisely and briefly from what you did and what the files show (you may read them; do not change anything). Plain text, at most 8 lines.`;
}

// Direct mode: one agent handles the request, like a chat turn. Earlier turns are passed
// as one-line summaries instead of transcripts.
// Triage before a workflow: is this a question (answer it directly) or work (plan it)?
export function triagePrompt({ task, convo = [] }) {
  const last = convo.slice(-2).map((c) => `- user: ${c.user}\n  reply: ${String(c.reply || '').slice(0, 200)}`).join('\n');
  return `Classify the user's latest message to a coding assistant that works in a software project. Do not read any file.
${last ? `\nEARLIER IN THE CONVERSATION:\n${last}\n` : ''}
MESSAGE:
${task}

Reply with ONLY one word:
question = they want information, an explanation, an opinion, a review or a chat reply, and nothing in the project should change
task = they want something done: files created or changed, a fix, a feature, a refactor, commands run
If unsure, task.`;
}

export function directPrompt({ task, convo, plan = false, ask = false }) {
  const recent = convo.length
    ? `RECENT CONVERSATION (oldest first):\n${convo.map((c) => `- user: ${c.user}\n  result (${c.agent}): ${c.reply}`).join('\n')}\n\n`
    : '';
  return `You are a coding agent working in the current directory.

${recent}REQUEST:
${task}

${ask ? `QUESTION: answer it from what you can see. You may read files and run read-only commands (git status, ls, process lists, log tails) to find out; do not edit, create or delete anything, and never start servers or programs. Always finish with a written answer, even a short one ("nothing is running", "I could not tell because ..."): never end on a command.
` : plan ? `PLAN MODE: do not edit, create or delete any file. Read what you need, then reply with a short plan in markdown: what you would change, file by file, and how you would check it.
` : `Do what is asked. Keep changes minimal and in the existing style; never start servers, watchers or interactive programs; quick checks are fine.
`}${plan ? 'Reply' : 'Then reply'} to the user directly, in the language of the request (markdown allowed): ${plan ? 'the plan, or the answer if it is a question' : 'the answer itself if it is a question or a request for text, otherwise what you changed in 1-3 sentences'}. No JSON, no preamble.
If you found a lasting fact about this project that other agents should know (a command that works, a gotcha, where something lives), add it at the very end as a line "LEARNED: <fact>"; usually there is none.`;
}

export function fixNote(report) {
  return `YOUR PREVIOUS ATTEMPT AT THIS STEP DID NOT PASS. Fix the cause (change a test only if the test itself is wrong):\n${report}`;
}

export function reviewPrompt({ task, steps, diff }) {
  return `Review a change made by another coding agent. Do not edit files.

GOAL: ${task}
STEP(S): ${steps.map((s) => `${s.id} ${s.title}: ${s.do}`).join('\n')}

DIFF:
${diff || '(no changes)'}

Look for real defects only: bugs, missed requirements, broken edge cases, security problems. Ignore style.
Reply with ONLY JSON: {"ok":true|false,"issues":["concrete must-fix problem with file and fix"]}`;
}

export function askPrompt({ question, map }) {
  return `Answer the question about this workspace. Be concise and specific. Do not edit files.

WORKSPACE MAP:
${map}

QUESTION: ${question}`;
}

// /review and /security-review: read-only review of the current changes.
export function codeReviewPrompt({ diff, focus, security }) {
  return `Review these uncommitted changes as a senior engineer. Do not edit files.
${security ? '\nFocus on security: injection, auth and access control, secrets, unsafe input handling, path traversal, SSRF, unsafe deserialization, dependency risks.\n' : ''}${focus ? `\nThe user asks you to focus on: ${focus}\n` : ''}
DIFF:
${diff}

Report real problems only, most severe first, each with file, line and a concrete fix. If the change looks good, say so in one line.
Answer in markdown, in the user's language if the focus text shows it.`;
}

// /init: write ORC.md, the project notes every agent call receives (like CLAUDE.md).
export function initPrompt() {
  return `Create ORC.md in the project root: concise notes that help coding agents work in this codebase.
Include: what the project is, how to build/test/lint/run it (exact commands), the layout of the important folders, code style and conventions you can see, and anything non-obvious. Keep it under 60 lines. If ORC.md exists, improve it instead.`;
}
