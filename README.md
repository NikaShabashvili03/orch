# orc

A terminal CLI that plans coding work and runs it with a team of agents: **Gemini** (`agy`), **ChatGPT** (`codex`) and **Claude** (`claude`). Each agent runs as its own headless process, signed in with its own CLI and subscription. orc uses no API keys.

Code drives the process, not a model. A planner splits a task into steps, independent steps run in parallel in separate git worktrees, project checks run locally (zero tokens), failures go back for fixes, and another model can review the result.

```
> add a --json flag to the export command

⏺ Workflow(add-json-flag)
  Plan     Gemini Neon·high         3 steps
  Execute  ◐ s1 Codex GPT-6 Luna    export.js: parse and emit JSON
           ◐ s2 Claude Sonnet       docs and --help text           (parallel, own worktree)
           ○ s3 Codex GPT-6 Luna    tests                          (after s1)
  Verify   npm test                 local, 0 tokens
✻ Running workflow… (1m 10s · ↓ 40k tokens · esc to interrupt)
⏺ Workflow(add-json-flag) · done · 3/3 steps · 6 agents · 2m 10s
```

(Illustrative output; model names depend on what you have installed and chosen.)

## Install

**Windows (PowerShell):**

```powershell
irm https://github.com/NikaShabashvili03/orch/releases/latest/download/install.ps1 | iex
```

**macOS / Linux:**

```sh
curl -fsSL https://github.com/NikaShabashvili03/orch/releases/latest/download/install.sh | sh
```

On Windows x64 and Linux x64 the installers download the standalone `orc` executable from the latest release (no Node needed), verify its SHA-256 and put it on your PATH (`%LOCALAPPDATA%\orc\bin` on Windows, `~/.local/bin` on Linux). On macOS and other platforms they install the npm package from the release instead (Node 20+). Windows SmartScreen may warn on first run because the executable is not code-signed. They are safe to re-run. Options: `--version`, `--dir`, `--npm`, `--no-agents` (`-Version`, `-Dir`, `-Npm`, `-NoAgents` in PowerShell).

**npm** (Node 20+), from a release tarball:

```sh
npm i -g https://github.com/NikaShabashvili03/orch/releases/download/v<version>/orc-cli-<version>.tgz
```

**From source:**

```sh
git clone https://github.com/NikaShabashvili03/orch.git
cd orch
npm link
```

**Then sign in to the agent CLIs you have:**

```sh
orc doctor          # checks each agent CLI, its version and its login
orc login claude    # also: orc login codex, orc login gemini
```

`orc login` runs the agent's own login flow.

**Requirements:** `git`, and at least one of `agy`, `codex` or `claude` installed and signed in. Node 20+ is needed only for the npm and source installs. The installers can offer to install missing agent CLIs (skip with `--no-agents`).

## Quick start

```sh
orc                              # interactive session
orc "explain this project"       # session with a first message
orc -c                           # continue the latest conversation in this folder
orc -r                           # pick a conversation to resume (or: orc -r <id>)
orc -p "summarise README.md"     # print the answer and exit
cat log.txt | orc -p "why does this fail?"     # stdin is added to the prompt
orc -p "..." --output-format json              # {"result", "session_id", "usage", ...}
```

By default, what you type goes straight to the model chosen in `/models`: one call, no planning. Choose **Orchestrator** in `/models`, or pass `-o`, to plan and run tasks with the team. Run `orc init` once per project to detect your checks (tests, lint, build) and write `ORC.md`.

Common flags:

| Flag | Meaning |
|---|---|
| `-c`, `--continue` / `-r`, `--resume [id]` | continue or pick a saved conversation |
| `-p`, `--print` | print and exit; `--output-format text\|json` |
| `--model <name>` | model for this session (a name from `/models`, or `orchestrator`) |
| `--effort <level>` | `auto`, `low`, `medium`, `high`, `xhigh`, `max` |
| `--mode eco\|normal\|ultra`, `--ultracode` | cost and thoroughness; see below |
| `-o`, `--orch` | use the orchestrator |
| `--plan` | start in plan mode |
| `--permission-mode <mode>` | `default`, `acceptEdits`, `plan`, `auto` |
| `--dangerously-skip-permissions` | same as `--permission-mode auto` |
| `-y`, `--yes` | run plans without asking |
| `--only <agent>` / `--planner <agent>` | one agent does everything / who plans |
| `--session-id <uuid>` / `--fork-session` | choose the id / resume into a new copy |
| `-C`, `--cwd`, `--add-dir <dir>` | work in another folder |

Conversations are saved in `<project>/.orc/sessions/`. `orc -c` and `/resume` restore the screen and the model's memory.

## How it works

**Triage.** In orchestrator mode a cheap model first decides whether your message is a question or a task. Questions are answered directly. Tasks become workflows. Turn it off with `/config` → Triage.

**Workflow.** Every orchestrator run has a name and three phases:

```
plan → (plan review) → your approval → steps → checks → fix rounds → (review) → summary
```

1. The **planner** (default: Gemini) splits the task into **phases** it names itself (for example Audit → Fix → Test), puts each step in a phase and gives it to the agent that fits it best, using the `strengths` of each agent from config. Phases run one after another; the steps inside a phase run in parallel when their files differ. orc adds its own **Plan** before them and **Verify** after them. A small task is a single phase, "Execute". A phase can be declared as *expand*: its steps are planned only after the earlier phases are done, from what they found (an Audit lists the problems, the Fix phase gets one step per problem). The number of phases is capped by the mode (eco 2, normal 4, ultra 6).
2. A `Run workflow?` dialog shows the plan. You can run it, run it and stop asking this session, view the raw plan, decline, or type a note for the planner.
3. **Steps** run in parallel where that is safe. Steps that touch the same files run in their own git worktrees and are merged afterwards (`/worktrees on|off`).
4. **Checks** (your tests, lint, build) run locally. Only the last ~40 lines of an error go back to a model for a fix.
5. In ultra mode a different model **reviews** each step.
6. If a step fails you choose: Retry, Skip, Undo or Stop.

**Agents work in English.** You can write in any language. The planner restates the task as an English `goal`, and every step, instruction and check is written in English, which is what the models follow best. Replies meant for you (direct answers, planner questions) stay in your language.

**Pause, change, continue.** Press Esc while a workflow runs and it pauses. Then:
- Type what you want changed (for example "use div instead of mul"). The planner revises the steps that are left, keeps the finished ones, and the workflow continues.
- Press Enter on an empty line to continue it as it was.
- Run `/run edit` to open the remaining steps in your editor.

A message that has nothing to do with the paused workflow runs as a new request, and `/run` still resumes the paused one.

**Agents ask each other.** A step may stop with a question for the agent that did an earlier step, or for the planner. That agent answers read-only and the step runs again with the answer. At most two questions per step; a step that is still asking counts as blocked.

**Limit fallback.** If an agent hits its subscription limit, the step moves to another available agent. The footer shows the remaining headroom, for example `Claude 82% · 5h`.

**Checkpoints.** Before and after each step, orc snapshots the project into a hidden git repository (`.orc/shadow.git`). It never touches your `.git` and works in folders without git. `/rewind` restores the state before the task, `/rewind s2` before step s2, `/redo` reverses it.

### Direct or orchestrator

| | Direct (default) | Orchestrator |
|---|---|---|
| What happens | your message goes to the selected model, chat-style | triage → plan → steps → checks → fixes |
| Calls | one | several |
| Enable | pick a model in `/models` | pick **Orchestrator** in `/models`, or `-o` |

With one model chosen, ultracode still runs checks, fixes and a review after the change.

### Modes

| | eco | normal | ultra (ultracode) |
|---|---|---|---|
| planner effort | medium | high | max |
| execution effort | low–medium | planner decides | high–max |
| plan review by another model | – | – | yes |
| review of every step | – | – | yes |
| fix attempts | 1 | 2 | 3 |
| parallel steps | 2 | 2 | 3 |
| max steps | 3 | 6 | 10 |

Set with `--mode`, `/mode`, `--ultracode` or `/ultracode on|off`.

### Permission modes

Shift+Tab cycles the modes; `/permissions [mode]` and `--permission-mode` set one.

| Mode | Footer | orc's questions | Agent permissions |
|---|---|---|---|
| default | `? for shortcuts` | asks "Run workflow?", planner questions, error choices | agy `--mode auto` · codex `-s workspace-write` · claude `acceptEdits` |
| accept edits | `⏵⏵ accept edits on` | no "Run workflow?" | same |
| plan mode | `⏸ plan mode on` | plan only (read-only), then "Ready to code?" | agy `--mode plan` · codex `-s read-only` · claude `plan` |
| auto mode | `⏵⏵ auto mode on` | asks nothing; a failed step is retried once, then stops | agy `--mode auto` · codex `--approve-for-me` · claude `auto` |

Plans and reviews are always read-only. Start mode: `/config` → Start in mode (`defaultMode`). See also [permission rules](#permission-rules).

## Commands

### Slash commands

Type `/` for a filterable menu. `@` lists agents, `@file` mentions a file, `! cmd` runs a shell command and adds the output to the conversation, `# note` appends a line to `ORC.md`, `?` shows the keys.

| Group | Commands |
|---|---|
| Models | `/models`, `/model [name]`, `/effort [level]`, `/ultracode [on\|off]`, `/mode <eco\|normal\|ultra>` |
| Conversation | `/resume [id]`, `/rename`, `/export [file\|clip]`, `/clear`, `/compact`, `/context`, `/btw <question>`, `/memory [edit\|user]`, `/init` |
| Run | `/q [@agent] <task>`, `/plan <task>`, `/run`, `/workflows` (`/tasks`, Ctrl+O), `/todos`, `/loop`, `/schedule`, `/bestof [0\|2\|3\|4]`, `/worktrees [on\|off]` |
| Review and git | `/review [focus\|auto\|on\|off]`, `/security-review`, `/diff [full]`, `/rewind [step]` (`/undo`), `/redo`, `/verify`, `/commit [hint]`, `/pr [draft]` |
| Team | `/agents`, `/agent <name> on\|off`, `/only <agent>\|all`, `/planner <agent>`, `/reviewer <agent>` |
| Usage | `/usage`, `/status`, `/cost`, `/stats [days] [here]` |
| Settings | `/config`, `/permissions [mode]`, `/theme`, `/vim`, `/keybindings`, `/statusline`, `/hooks`, `/skills`, `/mcp` |
| Memory and tools | `/vault [open\|search\|learn\|tidy\|weekly\|off\|on]`, `/remote [setup\|on\|off\|status]`, `/ui` |
| Accounts | `/login <agent>`, `/logout <agent>`, `/doctor`, `/update [orc\|agents]` |
| Other | `/help`, `/exit` |

Keys: **Esc** stops the current work (Ctrl+C too; twice on an empty input exits), **Ctrl+O** opens the workflow view, **Ctrl+B** moves the running workflow to the background, **Ctrl+L** clears the screen. While work runs you can keep typing: Enter queues the message.

The input box edits like Claude Code's:

| Keys | Action |
|---|---|
| `\`+Enter, Shift+Enter, Alt+Enter, Ctrl+J | new line |
| ↑ ↓ (Ctrl+P, Ctrl+N) | move between lines of a multi-line input, then history |
| Ctrl+R | search the history (Ctrl+R older, Tab edit, Enter run, Ctrl+C cancel); history is kept per project in `.orc/history.jsonl` |
| Ctrl+A / Ctrl+E, Home / End | start / end of the line |
| Alt+B / Alt+F, Ctrl+←/→ | word back / forward (`_ . /` separate words) |
| Ctrl+K, Ctrl+U, Ctrl+W, Alt+D, Alt+Backspace | kill to end of line, to start of line, a word back (whitespace), a word forward, a word back |
| Ctrl+Y, Alt+Y | yank the last kill, cycle older kills |
| Ctrl+_ | undo |
| Esc Esc | clear the input (↑ brings it back); on an empty input open `/rewind` |
| Ctrl+C | clear the input; ↑ right after brings the draft back |
| Ctrl+D twice | exit (with text it deletes the character after the cursor) |
| Ctrl+S | stash the text; on an empty input restore it |
| Ctrl+G, Ctrl+X Ctrl+E | edit the input in `$VISUAL` / `$EDITOR` |
| Alt+P, Ctrl+T | `/models`, `/todos` |

A paste longer than 800 characters or 3 lines becomes `[Pasted text #1 +N lines]`; the full text is sent. Invisible characters are removed when a message is sent. The box border takes the colour of the mode (plan, auto, accept edits) and of shell mode (`!`).

**Mouse (off by default).** `/mouse on` (or `orc config set mouse true`) makes a click in the input move the cursor and a click on a menu row take it. While the mouse is reported to orc, the terminal stops selecting text and scrolling its history by itself (hold Shift, or Option in iTerm2, to select). `ORC_DISABLE_MOUSE=1` turns it off regardless of the setting. Mouse support has not been tested on every terminal; if it misbehaves, `/mouse off` restores the normal behaviour.

### CLI subcommands

| Command | Meaning |
|---|---|
| `orc agents` | list agents and whether each is ready |
| `orc doctor [fix]` | check agent CLIs, versions and logins; `fix` repairs what it can |
| `orc login <agent>` / `orc logout <agent>` | sign an agent in or out with its own CLI |
| `orc models` | list every model |
| `orc config [get\|set\|list] [key] [value]` | read or change settings |
| `orc init` | detect checks and write `ORC.md` |
| `orc run` / `orc status` / `orc diff [full]` / `orc undo [step]` | run or resume the saved plan · progress · changes · restore files |
| `orc sessions` | list saved conversations |
| `orc mcp` | list each agent's MCP servers |
| `orc schedule list\|add\|remove\|run` | recurring tasks |
| `orc ui [--port N] [--no-open]` | browser dashboard |
| `orc ci` | GitHub Actions entry point (see [Integrations](#integrations)) |
| `orc update` | update orc, and agy, codex and claude |

## Features

### Shared memory (vault)

orc writes a plain-markdown vault to `<project>/.orc/vault` that you can open in Obsidian (wiki links, frontmatter, tags, graph view). Agents share it as memory.

| File | Content |
|---|---|
| `Index.md` | home page: recent work, days, models |
| `Knowledge.md` | facts agents learned, or you added with `/vault learn <fact>` |
| `Tasks/<date> <name>.md` | each workflow: goal, plan, steps (who, effort, what changed), review |
| `Files/<path>.md` | history of each changed file: which task, and why |
| `Agents/<model>.md` | what each model worked on |
| `Daily/<date>.md` | daily log |
| `Notes/` | your own notes |

Every agent call gets a short excerpt (up to 2500 characters): recent facts, recent work and the history of the files it touches. The agent can read the full vault. `/vault search`, `/vault tidy` and `/vault weekly` (also run weekly automatically) maintain it. `/vault off` stops writing. `.orc/` is git-ignored by default and `/rewind` does not touch the vault.

### Usage and limits

`/usage` (also in `/status` and `/config`) shows each subscription's live limits: current session, current week, reset times. `/stats` shows calls, tokens, time and failures per day and model. `/cost` shows this session's tokens per agent. The footer shows the headroom of the active agent. The model router uses these limits and your project's history when assigning steps (`router: auto | hint | off`).

### Permission rules

Rules in `<project>/.orc/permissions.json` and `~/.orc/permissions.json` are hard guardrails, also in auto mode:

```json
{
  "deny": { "files": ["secrets/*"], "edit": ["dist/**"], "commands": ["npm publish*"] },
  "allow": { "files": [], "commands": [] }
}
```

- `deny.files` is never read or changed, `deny.edit` may be read but not changed, `deny.commands` never runs (globs: `*` any text, `?` one character).
- `allow.*` switches off a default deny entry with the same text, or carves an exception.
- Defaults deny secrets (`.env*`, `*.pem`, `*.key`, SSH keys, `.npmrc`, ...), edits to `.git/**`, and destructive commands (`rm -rf /`, `git push --force`, `mkfs`, `DROP DATABASE`, `shutdown`, ...).
- Each CLI enforces what it can natively. orc also stops an agent on a denied live action and restores protected files after each step.

### MCP

`.orc/mcp.json` (same format as Claude's `.mcp.json`) is added to every `claude` and `codex` call. `agy` keeps its own list. `/mcp` and `orc mcp` show what each agent has.

### Skills

`.orc/skills/<name>/SKILL.md`: instructions agents see listed and load when a task needs them. `/skills` lists them.

### Hooks

`.orc/hooks.json` runs commands at `beforeStep`, `afterStep`, `afterWorkflow`, `beforeCommit`, `onFailure` and `onDone`. A hook with `blocking: true` that fails sends the step back for a fix. `/hooks` shows them.

### Custom commands and roles

- `.orc/commands/<name>.md` defines `/name`. Supports `$ARGUMENTS`, `$1`, ``!`cmd` `` and frontmatter (`agent`, `model`, `effort`, `mode`). `~/.orc/commands` applies to every project.
- `.orc/agents/<name>.md` defines a role (agent, model, effort and rules). The planner can assign roles to steps. `/agents` lists them.

### Loops and schedules

```
/loop until "npm test" fix the tests
/loop 5 fix lint
/loop every 10m check the deploy
/schedule add nightly daily 03:00 -- run the tests and fix failures
```

Schedules use Task Scheduler on Windows, cron on Linux and launchd on macOS (the last two are best effort). They run in auto mode. Manage them with `orc schedule list|remove|run`.

### Remote control (Telegram)

`/remote setup` connects a Telegram bot; send `/pair <code>` from your phone. Then you can check status, start and stop runs, see usage and approve "Run workflow?" from the phone. Zero dependencies, plain Bot API.

### Commit and PR

`/commit [hint]` has an agent write the commit message; `/pr [draft]` writes the title and body and opens the PR with `gh` (needs the GitHub CLI). You confirm both.

### Best-of-N

`/bestof 2-4` (ultracode): several agents do each step and a judge keeps the best result.

### Images

`Alt+V` pastes an image from the clipboard (`[Image #1]`), or mention a file with `@design.png`.

### Notifications

A desktop notification appears when work took longer than `notifyAfterSec` (default 30; `notify: false` turns it off).

### Interface

`/theme dark|light|colorblind|mono`, `/vim` for vim-style input, `/keybindings` (`~/.orc/keybindings.json`) and `/statusline` (a script that renders your own status line, like Claude Code's).

### Dashboard

`orc ui` starts a local, read-only dashboard in your browser: workflows, vault graph, stats, limits and diffs. It binds to 127.0.0.1 only, requires a random per-run token, and reads only below the project's `.orc/` plus the usage files in `~/.orc`.

## Integrations

**VS Code.** The `.vsix` is attached to each release. It opens orc in a terminal (`Ctrl+Shift+O`), runs tasks and the selection, and adds a side panel (workflows, checkpoints with diffs, vault) and a status-bar item with your agent limits. Install with `code --install-extension orc-vscode-<version>.vsix`. Details: [vscode/README.md](vscode/README.md).

**GitHub Action.** `orc-review.yml` reviews pull requests, `orc-fix.yml` runs `/orc <task>` comments and `orc`-labelled issues and opens PRs. See [examples/github/README.md](examples/github/README.md) for setup and inputs.

**CI without API keys.** In CI, orc signs in with subscription credentials: `claude setup-token` gives a long-lived token for the Claude subscription (secret `CLAUDE_CODE_OAUTH_TOKEN`), and the contents of `~/.codex/auth.json` work for Codex (secret `CODEX_AUTH_JSON`). Gemini (`agy`) can't be used in CI because its login is interactive only. Only repository owners, members and collaborators can trigger fixes.

## Configuration

| Where | What |
|---|---|
| `~/.orc/config.json` | your preferences (set `ORC_HOME` to move the whole folder) |
| `<project>/.orc/config.json` | project settings such as `verify` (checks); overrides the above |
| `<project>/.orc/state.json` | last plan, step status, token ledger |
| `<project>/.orc/sessions/` | saved conversations |
| `<project>/.orc/vault/`, `shadow.git` | vault and checkpoints |
| `<project>/ORC.md`, `~/.orc/ORC.md` | notes every agent call sees (like `CLAUDE.md`) |
| `.orc/permissions.json`, `mcp.json`, `hooks.json`, `commands/`, `agents/`, `skills/` | see Features |
| `~/.orc/models.json` | Gemini model list from `agy models`, refreshed daily |

Settings can be changed in `/config` or with `orc config set <key> <value>`. Precedence: built-in defaults, then `~/.orc/config.json`, then the project file.

| Key | Default | Meaning |
|---|---|---|
| `mode` | `normal` | `eco`, `normal`, `ultra` |
| `run` | `direct` | `direct` or `orch` |
| `triage` | `auto` | `auto` or `off` |
| `router` | `auto` | `auto`, `hint`, `off` |
| `worktrees` | `on` | parallel steps in worktrees |
| `bestOf` | `0` | 0 = off, 2–4 |
| `defaultMode` | `default` | permission mode at start |
| `planner`, `executor`, `reviewer` | `gemini`, `auto`, `auto` | who plans, runs, reviews |
| `effort` | `auto` | executor effort |
| `verify` | `[]` | check commands run after steps that change files |
| `vault` | `true` | write the shared vault |
| `notify`, `notifyAfterSec` | `true`, `30` | desktop notification |
| `autoUpdates` | `true` | update orc in the background |
| `stepTimeoutMin`, `stepIdleMin`, `checkTimeoutMin` | `180`, `30`, `5` | an agent call is stopped after `stepTimeoutMin` in total, or when it prints nothing for `stepIdleMin` (0 = off); a check after `checkTimeoutMin` |
| `agents.<name>.enabled`, `.bin`, `.model`, `.strengths` | | per-agent settings |

Environment variables: `ORC_HOME`, `DISABLE_AUTOUPDATER`, `ORC_NO_UPDATE_CHECK`.

## Updates and releases

**Auto-update, like Claude Code.** At startup orc checks GitHub for a newer release (at most once a day) and installs it in the background the same way orc was installed: it swaps the executable, or runs a quiet `npm i -g` for npm installs. A git checkout or plain folder is only told that an update exists. The check sends only a `User-Agent: orc-cli` header; nothing about you or your project.

**Manually:** `orc update` updates orc and the agent CLIs (`/update orc` or `/update agents` for one of them).

**Turn it off:** set `DISABLE_AUTOUPDATER=1` (or `ORC_DISABLE_AUTOUPDATE=1`), or `orc config set autoUpdates false`. `ORC_NO_UPDATE_CHECK=1` skips the check, and it is skipped when `CI` is set.

**Releases are built and published from the maintainer's machine; no GitHub Actions are involved.** Enable the hook once per clone with `npm run hooks`. After that, a plain `git push` of `main` runs `.githooks/pre-push`, which:

1. runs the tests,
2. builds locally with `node scripts/build.mjs`: the Windows exe, a Linux binary where possible, the npm tarball, the VS Code `.vsix` and `SHA256SUMS`,
3. runs `scripts/release.mjs`, which tags `vX` and uploads the GitHub Release using your existing git login (no `gh` needed).

A failing test or build blocks the push. The upload runs in the background after the push lands; you get a notification when it is done, and the progress is in `dist/release.log`. The release is published only once every file is uploaded, so `releases/latest` never points at a half-finished one.

`npm run release` does all of this by hand, and `npm run release:dry` only builds. No release is made when the commit message contains `[skip release]`, when `ORC_NO_RELEASE=1` is set, when only `*.md` files changed since the last release, or for `git push --no-verify`.

GitHub access comes from your git login (Git Credential Manager) or `GITHUB_TOKEN`. The token is sent only to api.github.com and uploads.github.com, and it is never printed.

Versioning: the release is `v<version in package.json>` if that tag does not exist yet. Otherwise it is the next free patch of the same `major.minor`. To release a new minor or major, bump `package.json`.

macOS has no standalone binary for now; `install.sh` falls back to installing the npm package from the release tarball (Node 20+).

## Benchmark

`bench/run.mjs` compares orc's two run styles against plain `claude` on six small tasks (three bug fixes or features, one refactor, two questions) in disposable repos. This run used Claude Haiku at low effort only, on 2026-12-19:

| Config | Success | Avg tokens (in+out) | Avg cached tokens | Avg time | Avg calls |
|---|---|---|---|---|---|
| orc direct | 6/6 | 7.4k | 75.7k | 8 s | 1.0 |
| orc orchestrator | 6/6 | 23.6k | 219.2k | 29 s | 3.7 |
| plain `claude` | 6/6 | 53.6k | 414.1k | 22 s | 1.0 |

orc used about 7× fewer tokens than plain `claude` in direct mode and about 2× fewer in orchestrator mode. Most of the saving comes from orc's lean agent launch (no user plugins, hooks or MCP), a locally built repo map and short per-step prompts. The orchestrator is slower and uses more calls than direct mode, and plain `claude` was faster than the orchestrator.

Caveat: this is a small, single-model run on easy tasks, so every config solved all of them. It says something about token cost, not about quality on hard work, and it has not been repeated or run with Gemini or Codex. The benchmark spends real quota; `bench/results/` is git-ignored, so run it yourself to check.

## Development

```sh
npm test                     # node --test "test/*.test.js"; no dependencies to install
node scripts/build.mjs       # build into dist/ (npm tarball)
node scripts/build.mjs --sea # also standalone executables (Node SEA)
node bench/run.mjs           # benchmark (spends quota)
```

```
bin/orc.js        command line
src/              engine (+ engine-extras: undo, /btw, /review, ...), repl, ui (screen),
                  editor (the input box's text editing), rawinput (mouse, paste), history,
                  agents, config, vault, permissions, router, limits, mcp, skills, remote,
                  loop, schedule, selfupdate, webui, ...
src/commands/     the slash commands, one module per group
test/             node:test suites
scripts/          build.mjs, release.mjs, next-version.mjs
.githooks/        pre-push: test, build and release on git push
examples/github/  GitHub Action workflows
vscode/           VS Code extension
bench/            benchmark
install.ps1, install.sh   installers (attached to releases)
action.yml        the GitHub Action
```

orc has no runtime dependencies. Requires Node 20+ for development.

## License

[MIT](LICENSE) © 2026 Nika Shabashvili
