# orc

ტერმინალური ორკესტრატორი. ამოცანას გეგმავს და ასრულებს **Gemini (`agy`)**, **ChatGPT (`codex`)** და **Claude (`claude`)** გუნდით. თითოეული agent ცალკე, headless პროცესად ეშვება.

პროცესს მოდელი არ მართავს, მას კოდი მართავს:

```
ერთი მოდელი:  შენი შეტყობინება → მოდელი → checks → fix (ultracode: + review სხვა მოდელით)

Orchestrator: plan → (plan review) → შენი approve → ნაბიჯები (პარალელურად, სადაც უსაფრთხოა)
     → checks (ლოკალურად, 0 token) → fix → (review სხვა მოდელით) → შეჯამება
```

## ინსტალაცია

```
cd path\to\CLI
npm link          # orc ბრძანება ყველგან
```

საჭიროა Node 20+ და git. agent-ებიდან საკმარისია ერთი მაინც: `agy`, `codex` ან `claude`.

## გამოყენება (ისევე, როგორც `claude`)

```
orc                            interactive სესია
orc "ახსენი ეს პროექტი"          სესია პირველი შეტყობინებით
orc -c, --continue             ამ საქაღალდის ბოლო საუბრის გაგრძელება
orc -r, --resume [id]          საუბრის არჩევა სიიდან (ან id-ით / მისი დასაწყისით)
orc -p "კითხვა"                 პასუხს დაბეჭდავს და გავა (pipe-ებისთვის)
cat log.txt | orc -p "რატომ ვარდება?"           stdin prompt-ს ემატება
orc -p "..." --output-format json              {"result", "session_id", "usage", ...}
orc -r <id> -p "..."           ძველ საუბარს -p-თიც აგრძელებს
```

| flag | რას აკეთებს |
|---|---|
| `--model <სახელი>` | მოდელი მხოლოდ ამ სესიისთვის (`opus`, `gpt-6-luna`, `orchestrator`…) |
| `--effort <level>` · `--ultracode` · `--mode` | effort, ultracode, რეჟიმი |
| `-o, --orch` · `--plan` · `-y` | ორკესტრატორი · მხოლოდ გეგმა · approve-ის გარეშე |
| `--only <agent>` · `--planner <agent>` | ერთი agent · ვინ გეგმავს |
| `--session-id <uuid>` · `--fork-session` | საკუთარი id · resume ახალ ასლში |
| `-C, --cwd, --add-dir <dir>` | სხვა საქაღალდე |
| `-v` · `-h` | ვერსია · დახმარება |

ქვე-ბრძანებები: `orc doctor`, `orc config list|get|set`, `orc models`, `orc sessions`, `orc login <agent>`, `orc logout <agent>`, `orc mcp`, `orc update`, `orc init`, `orc agents`, `orc run`, `orc status`, `orc diff`, `orc undo`.

**საუბრები** ინახება `<project>/.orc/sessions/<id>.json`-ში: რაც ეკრანზე ჩანდა და მოდელის მეხსიერება. `orc -c` და `/resume` ეკრანზე ისევ აჩვენებს მას და მოდელს წინა კონტექსტით აგრძელებინებს.

### ლიმიტები, git, საკუთარი ბრძანებები და სხვა

| რა | როგორ |
|---|---|
| `/usage`, `/status`, `/config`, `/stats` | Claude-ის Settings პანელი, ჩანართებით Status · Config · Usage · Stats (Tab ცვლის, Esc ხურავს). Usage: სამივე subscription-ის ლიმიტი ცოცხლად ("Current session", "Current week (all models)", bar, "Resets 3:59pm (Asia/Tbilisi)"). Config: ცვლილება მაშინვე ინახება |
| ლიმიტზე გადართვა | თუ აგენტს ლიმიტი ამოეწურა, ნაბიჯი თვითონ გადადის სხვა აგენტზე; footer-ში ჩანს `Claude 82% · 5h` |
| `/stats [დღე] [here]` | დღეების და მოდელების მიხედვით: გამოძახებები, token-ები, დრო, ჩავარდნები |
| `/commit`, `/pr [draft]` | აგენტი წერს commit message-ს / PR-ს, შენ ადასტურებ (`gh` საჭიროა PR-ისთვის) |
| `.orc/commands/<name>.md` | საკუთარი `/name` ბრძანება (`$ARGUMENTS`, `$1`, `!\`cmd\``; frontmatter: agent, model, effort, mode); `~/.orc/commands` ყველა პროექტისთვის |
| `.orc/agents/<name>.md` | როლი (agent, model, effort + წესები); planner-ი ნაბიჯებს როლებს აძლევს. `/agents` აჩვენებს |
| `.orc/hooks.json` | `beforeStep`, `afterStep`, `afterWorkflow`, `beforeCommit`, `onFailure`, `onDone`; `blocking: true` ჩავარდნისას ნაბიჯი სწორდება. `/hooks` |
| **Ctrl+B** | მიმდინარე workflow ფონზე გადადის, შენ ჩატს აგრძელებ |
| worktree-ები | ნაბიჯები, რომლებიც ერთსა და იმავე ფაილს ეხება, მაინც პარალელურად მიდის, თითო თავის ასლში, მერე ერწყმის (`/worktrees on|off`) |
| `/bestof 2-4` | ultracode-ში ყოველ ნაბიჯს რამდენიმე აგენტი აკეთებს, მსაჯი საუკეთესოს ტოვებს |
| სურათები | `Alt+V` clipboard-იდან (`[Image #1]`), ან `@design.png` |
| შეტყობინება | 30 წამზე გრძელი სამუშაოს ბოლოს Windows toast (`notify`, `notifyAfterSec`) |
| vault | `/vault search <სიტყვები>`, `/vault tidy`, `/vault weekly`; კვირაში ერთხელ ავტომატურად |

### Triage, router, ავტომატიზაცია, ტელეფონი, მორგება

| რა | როგორ |
|---|---|
| Triage | ორკესტრატორზე/ultracode-ზე ჯერ იაფი მოდელი (Claude Haiku) არჩევს: **შეკითხვა** → პირდაპირი პასუხი, **დავალება** → workflow. `/config` → Triage (auto/off) |
| Model router | პროექტის ისტორიიდან (vault + `/stats`) ირჩევს, რომელი მოდელი ჯობს რა ტიპის ნაბიჯს; ითვალისწინებს ლიმიტებს. `router: auto | hint | off` |
| `/loop` | `/loop until "npm test" fix the tests`, `/loop 5 fix lint`, `/loop every 10m check the deploy` |
| `/schedule` | `/schedule add nightly daily 03:00 -- run the tests and fix failures` (Windows Task Scheduler, auto mode); `orc schedule list|remove|run` |
| `/remote` | Telegram bot: `/remote setup` → `/pair <კოდი>` ტელეფონიდან; შემდეგ /status, /run, /stop, /usage, /last და "Run workflow?"-ის დადასტურება ტელეფონიდან |
| MCP | `.orc/mcp.json` (Claude-ის `.mcp.json` ფორმატი) ყველა claude და codex გამოძახებას ემატება; agy-ს თავისი სია აქვს. `/mcp` |
| Skills | `.orc/skills/<name>/SKILL.md`; აგენტები სიას ხედავენ და საჭიროებისას კითხულობენ. `/skills` |
| UI | `/theme dark|light|colorblind|mono`, `/vim`, `/keybindings` (`~/.orc/keybindings.json`), `/statusline` |
| ინსტალაცია | `install.ps1` / `install.sh`, `orc update`, `/doctor fix` |

### Vault: აგენტების საერთო მეხსიერება (Obsidian)

ყოველ პროექტში orc ავტომატურად წერს `.orc/vault/`-ს. ეს ჩვეულებრივი Obsidian vault-ია: markdown, `[[ლინკები]]`, frontmatter, tag-ები, graph view.

| ფაილი | რა წერია |
|---|---|
| `Index.md` | მთავარი გვერდი: ბოლო სამუშაოები, დღეები, მოდელები |
| `Knowledge.md` | ფაქტები, რაც აგენტებმა გაიგეს (`learned`), ან შენ ჩაწერე `/vault learn`-ით |
| `Tasks/<თარიღი> <სახელი>.md` | ყოველი workflow: მიზანი, გეგმა, ნაბიჯები (ვინ, რა effort-ით, რა შეცვალა), review |
| `Files/<გზა>.md` | ყოველი შეცვლილი ფაილის ისტორია: რომელმა ამოცანამ და რატომ |
| `Agents/<მოდელი>.md` | რაზე იმუშავა თითოეულმა მოდელმა |
| `Daily/<თარიღი>.md` | დღის ჟურნალი: ყოველი შეტყობინება და workflow |
| `Notes/` | შენი ჩანაწერები |

ყოველი აგენტი prompt-ში იღებს მოკლე ამონარიდს (≤2500 სიმბოლო): უახლეს ფაქტებს, ბოლო სამუშაოებს და იმ ფაილების ისტორიას, რომლებზეც მუშაობს. სრული ისტორია vault-შია, აგენტს შეუძლია წაიკითხოს.
`/vault` სტატისტიკა · `/vault open` Obsidian-ში · `/vault learn <ფაქტი>` · `/vault off|on`. `.orc/` git-ში არ შედის და `/rewind` vault-ს არ ეხება.

### რეჟიმები: Shift+Tab (Claude Code-ის მსგავსად)

| რეჟიმი | footer | orc-ის კითხვები | agent-ების უფლებები |
|---|---|---|---|
| default | `? for shortcuts` | "Run workflow?", planner-ის კითხვები, შეცდომისას არჩევანი | agy `--mode auto` · codex `-s workspace-write` · claude `acceptEdits` |
| accept edits | `⏵⏵ accept edits on` | "Run workflow?" აღარ ჩნდება; კითხვები და შეცდომის არჩევანი რჩება | იგივე |
| plan mode | `⏸ plan mode on` | მხოლოდ გეგმა (read-only), შემდეგ **Ready to code?** (auto · accept edits · manual · keep planning) | agy `--mode plan` · codex `-s read-only` · claude `--permission-mode plan` |
| **auto mode** | `⏵⏵ auto mode on` | **არაფერს ეკითხება**: არც დიალოგი, არც კითხვები; ჩავარდნილ ნაბიჯს ერთხელ თავიდან ცდის, მერე აჩერებს | agy `--mode auto` · codex `--approve-for-me` · claude `--permission-mode auto` |

გეგმა და review ყოველთვის read-only-ა, ყოველი ამოცანა checkpoint-ით ინახება (`/rewind`).
`/permissions [mode]` აჩვენებს და ცვლის. გაშვებისას: `orc --permission-mode auto` (ან `--dangerously-skip-permissions`, `--plan`). საწყისი რეჟიმი: `/config` → Start in mode (`defaultMode`).

Workflow-ში და ჩატში ყველგან **მოდელის სახელი** ჩანს: `Gemini Neon·xhigh`, `GPT-6 Luna·medium`, `Claude Haiku·low`.

### Workflow-ები, Claude Code-ის მსგავსად

ორკესტრატორის ყოველი გაშვება **workflow**-ა: მას აქვს სახელი (`add-login-page`) და სამი ფაზა: **Plan → Execute → Verify**.

- **გაშვებამდე** ჩნდება დიალოგი `Run workflow?`. მასში ჩანს `⏺ Workflow(name)`, რას გააკეთებს, ფაზები, თითო ფაზის agent-ები და token-ების გაფრთხილება. არჩევანი: **Yes, run it** · **Yes, and don't ask again this session** · **View raw plan** · **No**. აკრეფა გეგმის შესაცვლელად planner-ს უგზავნის შენიშვნას.
- **მუშაობისას** ველის ზემოთ ჩანს `✻ Running workflow name… (time · ↓ tokens · esc to interrupt)` და მიმდინარე agent-ები. ველის ქვემოთ ერთხაზიანი task panel-ია: `◐ name · Execute 2/3 · 4 agents · 1m 10s · ↓ 40k  ↓ to manage`. ცარიელ ველში **↓** მას ირჩევს, **Enter** კი ხსნის.
- **`/workflows`** (Ctrl+O) ჯერ run-ების სიას აჩვენებს, თუ რამდენიმეა. შემდეგ: ფაზები → ფაზის agent-ები → ერთი agent: prompt, ბოლო tool call-ები სტატუსით და შედეგი. მარცხნივ სიაა, მარჯვნივ დეტალები.
  **↑↓** ირჩევს · **Enter/→** შედის · **Esc/←** ერთი დონით უკან · **j/k** დეტალებს ასქროლავს · **f** ფილტრავს სტატუსით · **p** აჩერებს/აგრძელებს · **x** აჩერებს არჩეულ agent-ს (ან მთელ workflow-ს) · **r** თავიდან უშვებს agent-ს, ის კი `(retry 1)`-ად ჩანს.
- **დასრულებისას**: `⏺ Workflow(name) · done · 3/3 steps · 6 agents · 2m 10s · ↓ 45k tokens` და თითო ნაბიჯის შედეგი. თუ ნაბიჯი ვერ შესრულდა, ჩნდება არჩევანი: Retry · Skip · Undo · Stop.

### შეყვანის ველი

| აკრიფე | რა ხდება |
|---|---|
| `<ამოცანა>` | არჩეული მოდელი (ან ორკესტრატორი) |
| `@codex <ამოცანა>` | ეს შეტყობინება ერთ agent-ს |
| `@src/app.js` | ფაილის მოხსენიება (მენიუ ფაილებს აკრეფისას ფილტრავს) |
| `! npm test` | shell ბრძანება; შედეგი საუბარში ემატება |
| `# ყოველთვის tab-ები` | ჩანაწერი `ORC.md`-ში, ყველა agent-ის გამოძახება მას ხედავს |
| `?` | კლავიშების სია |
| **Shift+Tab** | რეჟიმი: default → ⏵⏵ accept edits → ⏸ plan mode → ⏵⏵ auto mode |

### მოდელები: `/models`

`/models` ყველა მოდელს ერთ სიაში აჩვენებს: Gemini-ს (Neon, Carbon, Helium, Hydrogen), Codex-ისას (GPT-6 Luna…), Claude-ისას (Opus, Sonnet, Haiku), და ცალკე **Orchestrator**-ს.

```
   1. Orchestrator     plans the task and runs the steps with the team
   ─────
   2. Gemini Neon      Gemini · agy ✓
›  3. Gemini Carbon    Gemini · agy
   ...
  Effort     ●────●────◉        high   ←→
  Ultracode  off   · Tab
```

**↑↓** მოდელს არჩევს, **←→** effort-ს ცვლის, **Tab** ultracode-ს რთავს/თიშავს, **Enter** ინახავს, **Esc** აუქმებს.

- **ერთ მოდელს თუ აირჩევ**, რასაც დაწერ, ის პირდაპირ შეასრულებს, ჩატივით, ერთი გამოძახებით და დაგეგმვის გარეშე. orc წინა საუბრის მოკლე შეჯამებას ახსოვს.
- **Orchestrator-ზე Enter** ხსნის პანელს:

```
▸ Planner    ◂ [Gemini Neon] ▸      1 of 9   Effort  ●────●────◉────○       high
  Executor      Auto · team         1 of 10   Effort  ○────○────○────○────○  auto
  Ultracode     off                   checks and fixes only
```

  **Tab** ველებს შორის გადადის, **↑↓** რიგებს შორის, **←→** მოდელს ან effort-ს ცვლის.
  Executor `Auto · team` ნიშნავს, რომ planner თითო ნაბიჯს საუკეთესო agent-ს აძლევს. კონკრეტულ მოდელს თუ აირჩევ, ყველა ნაბიჯს ის შეასრულებს.

**`/effort`** მიმდინარე არჩევანზე მუშაობს. ერთი მოდელისას აჩვენებს მის effort-ს და Ultracode-ს. Orchestrator-ისას ხსნის იმავე Planner / Executor / Ultracode პანელს. `/effort high` პირდაპირ აყენებს.

**Ultracode** (`/ultracode on|off`, ანუ ultra რეჟიმი) ნიშნავს მაქსიმალურ effort-ს, review-ს სხვა მოდელით და მეტ fix-ის ცდას. ერთ მოდელზეც მუშაობს: ცვლილების შემდეგ checks, fix და review ეშვება.

### ეკრანი, Claude Code-ის მსგავსად

- ჩატი ზემოთ სქროლავს, ქვემოთ კი შეყვანის ველი ყოველთვის ჩანს. შენი შეტყობინება ჩატში `> ...`-ად ჩნდება, agent-ის tool-ები `⏺ Edit notes.md`-ად, პასუხი კი markdown-ით: **bold**, *italic*, `code`, სათაურები, სიები, კოდის ბლოკები.
- სამუშაოს დროს ველის ზემოთ ჩანს `✻ Working… (12s · ↓ 8k tokens · esc to interrupt)` და task-ების სია: ✔ დასრულებული, ◐ მიმდინარე, ○ მომლოდინე, თითოეული თავისი agent-ით, effort-ით და მიმდინარე tool-ით.
- **სამუშაოს დროს წერა შეგიძლია**: Enter შეტყობინებას რიგში აყენებს და ის მიმდინარე task-ის შემდეგ შესრულდება. ცარიელ ველში ↑ ბოლო queued შეტყობინებას რედაქტირებისთვის აბრუნებს. `/btw`, `/status`, `/tasks`, `/cost` და სხვა მხოლოდ კითხვის ბრძანებები მაშინვე ეშვება.
- **Esc** აჩერებს მიმდინარე სამუშაოს. Ctrl+C-იც აჩერებს, ცარიელ ველში ორჯერ დაჭერისას კი orc-იდან გადის.
- **Ctrl+O** (ან `/tasks`) ხსნის task-ების ხედს: მარცხნივ ყველა task-ია (plan, ნაბიჯები, review, checks), მარჯვნივ არჩეულის დეტალები: agent, მოდელი, effort, სტატუსი, token-ები, activity (tool-ები), შედეგი და prompt. ↑↓ task-ს ირჩევს, PgUp/PgDn ან space დეტალებს ასქროლავს, Esc ხურავს.
- `\` + Enter ან Shift+Enter ახალ ხაზს ამატებს. Ctrl+L ეკრანს ასუფთავებს.

**ავტორიზაცია:** სამივე agent თავისი CLI-ით და შენი login-ით მუშაობს: `agy` Google-ის, `codex` ChatGPT-ის, `claude` Claude-ის subscription-ით. orc API key-ს არ იყენებს, `ANTHROPIC_API_KEY`-საც კი არ გადასცემს.

### ბრძანებები

| ბრძანება | რას აკეთებს |
|---|---|
| `/models` · `/model <სახელი>` | მოდელის არჩევა (`/model opus`, `/model gpt-6-luna`, `/model orchestrator`) |
| `/effort [level]` · `/ultracode [on\|off]` · `/config` | effort, ultracode, პარამეტრების პანელი |
| `/resume [id]` · `/rename <სახელი>` · `/export [file\|clip]` | საუბრები: არჩევა, გადარქმევა, markdown-ად შენახვა ან კოპირება |
| `/clear` · `/compact` · `/context` | ახალი საუბარი · მეხსიერების შემოკლება · ნახვა |
| `/btw <კითხვა>` | გვერდითი კითხვა მიმდინარე სამუშაოს პარალელურად |
| `/memory [edit\|user]` · `/init` | `ORC.md`: ნახვა/რედაქტირება · checks-ის პოვნა და `ORC.md`-ის დაწერა |
| `/review [focus]` · `/security-review` | uncommitted ცვლილებების code review / security review |
| `/q [@agent] <ამოცანა>` · `/plan <ამოცანა>` · `/run` | პირდაპირ · მხოლოდ გეგმა · გეგმის შესრულება |
| `/tasks` (Ctrl+O) · `/todos` | task-ების ხედი · გეგმის ნაბიჯები |
| `/diff [full]` · `/rewind [s2]` (`/undo`) · `/redo` · `/verify` | ცვლილებები · დაბრუნება · checks |
| `/status` · `/cost` · `/usage` | ვერსია, სესია, მოდელი · token-ები · Gemini-ს quota |
| `/login <agent>` · `/logout <agent>` · `/mcp` · `/permissions` | agent-ის login (მისივე CLI) · MCP სერვერები · უფლებები |
| `/agents` · `/agent codex off` · `/only claude` · `/planner` · `/reviewer` · `/review on\|off` · `/mode` | გუნდი |
| `/doctor` · `/update` · `/help` · `/exit` | შემოწმება (ვერსიები + login-ები) · agent-ების განახლება |

**მენიუ, Claude-ის მსგავსად:** `/`-ის აკრეფისას ბრძანებების სია აღწერებით გამოჩნდება და აკრეფისას იფილტრება. ბრძანებები თავიანთ მნიშვნელობებს აჩვენებს, მიმდინარე მნიშვნელობა ✓-ით არის აღნიშნული. `@` agent-ების სიას ხსნის.
**↑↓** არჩევს, **Tab** ავსებს, **Enter** ასრულებს, **Esc** მალავს. მენიუს გარეშე ↑↓ წინა ბრძანებების history-ს ფურცლავს.

Esc ან Ctrl+C აჩერებს მიმდინარე სამუშაოს. `/run` ორკესტრატორის გეგმას იქიდან აგრძელებს, სადაც გაჩერდა. `/btw` მიმდინარე სამუშაოს პარალელურად ეშვება.

## რეჟიმები

| | eco | normal | ultra |
|---|---|---|---|
| planner effort | medium | high | max |
| execution effort | low–medium | planner-ის არჩევანი | high–max |
| plan review სხვა მოდელით | – | – | ✔ |
| ყოველი ნაბიჯის review | – | – | ✔ |
| fix ცდები | 1 | 2 | 3 |
| პარალელური ნაბიჯები | 2 | 2 | 3 |
| მაქს. ნაბიჯები | 3 | 6 | 10 |

## სამუშაოს განაწილება

Planner (default: Gemini) ყოველ ნაბიჯს იმ agent-ს აძლევს, ვისაც ის საუკეთესოდ შეეფერება. ამისთვის იყენებს `strengths`-ს config-იდან:

- **gemini**: დიდი კონტექსტი, მთლიანი codebase, UI/frontend, დოკუმენტაცია
- **codex**: ზუსტი იმპლემენტაცია, ალგორითმები, backend, ტესტები, debugging
- **claude**: refactor-ები, არქიტექტურა, რთული bug-ები, review

`strengths`-ის შეცვლა `~/.orc/config.json`-ში შეგიძლია.

## Token-ების ეკონომია

agent CLI-ის ყოველ გამოძახებას მაღალი ფიქსირებული ფასი აქვს: `agy`-ს ~27k token-იანი სისტემური prompt. ამიტომ orc:

1. **გამოძახებებს ამცირებს**: planner-ს ეუბნება, რომ რაც შეიძლება ცოტა ნაბიჯი შექმნას. default-ად ერთი მოდელი პირდაპირ მუშაობს, ორკესტრატორი მხოლოდ მაშინ ჩაირთვება, როცა მას აირჩევ.
2. **Repo map-ს ლოკალურად აწყობს** და planner-ს აძლევს, ამიტომ ფაილების დათვალიერებაზე token-ები არ იხარჯება.
3. **ყოველ ნაბიჯს სუფთა, მოკლე prompt-ს აძლევს**: მხოლოდ საკუთარ ნაბიჯს და წინა ნაბიჯების ერთხაზიან შეჯამებებს, სრული transcript-ის გარეშე.
4. **Checks-ს ლოკალურად უშვებს**. მოდელს error-ის მხოლოდ ბოლო ~40 ხაზი მიდის.
5. **Lean გაშვება**: `claude`-ს user plugin-ების, hook-ების და MCP-ის გარეშე, `codex`-ს `--ephemeral --ignore-user-config`-ით.
6. **პასუხს მოკლე JSON-ად ითხოვს**: ნაბიჯი აბრუნებს `{status, summary}`, ესე არ იწერება.
7. **Review და plan review ჩართულია მხოლოდ ultra-ში** ან `/review on`-ით.

## Checkpoint-ები

ყოველი ნაბიჯის წინ და შემდეგ orc snapshot-ს იღებს ცალკე, დამალულ git საცავში (`.orc/shadow.git`). შენს `.git`-ს არ ეხება და git-ის გარეშე საქაღალდეშიც მუშაობს. `/undo` აბრუნებს ამოცანამდელ მდგომარეობას, `/undo s2` კი s2 ნაბიჯამდელს.

## ფაილები

- `~/.orc/config.json`: პარამეტრები (`run`: direct|orch, `solo`: არჩეული მოდელი, planner/executor, mode)
- `~/.orc/models.json`: Gemini მოდელების სია `agy models`-იდან (დღეში ერთხელ ახლდება)
- `<project>/.orc/config.json`: პროექტის checks (`verify`)
- `<project>/.orc/state.json`: ბოლო გეგმა, სტატუსები, token ledger
- `<project>/.orc/sessions/`: საუბრები (`orc -c`, `orc -r`, `/resume`)
- `<project>/ORC.md`, `~/.orc/ORC.md`: შენიშვნები, რომლებსაც ყველა agent ხედავს (როგორც CLAUDE.md)
