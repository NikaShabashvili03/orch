# orc for VS Code

Companion extension for the [orc](https://github.com/NikaShabashvili03/orch) terminal CLI.

- **orc: Open** (`Ctrl+Shift+O`) opens (or reuses) an integrated terminal running `orc` in the workspace.
- **orc: Run Task…** runs `orc "<task>"`; **orc: Ask (selection)** sends the selection and its file path; **orc: Continue** runs `orc --continue`.
- **orc side panel**: Workflows (tasks → steps with status, agent·model), Checkpoints (changed files of a step; click for a diff between the shadow-repo snapshots), Vault (notes from `.orc/vault`, opened as markdown preview).
- **Status bar**: agent limits from `limits.json` (e.g. `orc · Gemini 56% · Claude 24%`); the tooltip lists every window with its reset time; click runs `orc /usage`.

Settings: `orc.path` (default `orc`), `orc.defaultMode` (`--permission-mode`).

Requires `orc` and `git` on PATH. No runtime dependencies.
