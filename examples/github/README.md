# orc on GitHub

Two workflows that run orc in GitHub Actions on your Claude and ChatGPT subscriptions. No API keys are needed.

| Workflow | Trigger | What orc does |
|---|---|---|
| [`orc-review.yml`](orc-review.yml) | a pull request is opened or updated | Reviews the diff in read-only mode and posts **one** review with a summary and inline comments. Each push updates that review: comments that still apply are edited, new ones are added, and resolved ones are removed. A resolved comment that has replies is kept and marked as resolved. |
| [`orc-fix.yml`](orc-fix.yml) | `/orc <task>` in an issue or PR comment, or the `orc` label on an issue | Reacts with 👀, runs the task as an orc workflow, commits, and pushes. On an issue it opens a PR from `orc/<slug>` that closes the issue. On a PR it pushes to the PR's branch. It then replies with a summary, the agents it used and the tokens it spent. |

Only the repository's **owners, members and collaborators** can start a fix. orc ignores `/orc` comments from anyone else. For the label, it checks that the person who added it has write access.

## Setup

### 1. Copy the workflows

Copy one or both files into `.github/workflows/` in **your** repository. They are kept here, outside `.github/workflows`, so they don't run in this repository without secrets.

### 2. Add the secrets

Go to **Settings → Secrets and variables → Actions → New repository secret**.

**Claude** (`CLAUDE_CODE_OAUTH_TOKEN`) needs a Claude Pro or Max subscription:

```sh
claude setup-token
```

This signs in through the browser and prints a long-lived token. Save it as the `CLAUDE_CODE_OAUTH_TOKEN` secret. This is a subscription token, not an Anthropic API key. If `ANTHROPIC_API_KEY` is set, the action unsets it so the subscription is used.

**Codex** (`CODEX_AUTH_JSON`, optional) needs a ChatGPT plan that includes Codex:

```sh
codex login            # choose "Sign in with ChatGPT"
cat ~/.codex/auth.json # Windows: type %USERPROFILE%\.codex\auth.json
```

Save the whole JSON file as the `CODEX_AUTH_JSON` secret. The action writes it to `~/.codex/auth.json` on the runner.

- Treat this file like a password. Anyone who has it can use your ChatGPT account.
- Codex refreshes its tokens while it runs. If the CI job starts failing to sign in, sign in again locally and update the secret.

Codex CLI 0.165 also has `codex login --with-access-token`. You can pass a Codex access token through the `codex-access-token` input instead (secret `CODEX_ACCESS_TOKEN`).

**Gemini (agy)** cannot be used in CI. `agy login` only works interactively in a browser, and there is no supported headless token. The action skips agy with a warning.

### 3. Allow Actions to open pull requests

Go to **Settings → Actions → General → Workflow permissions** and enable **"Allow GitHub Actions to create and approve pull requests"**. The fix workflow needs this to open its PR.

### 4. (Optional) Create the `orc` label

Adding the `orc` label to an issue asks orc to solve it. You can change the label name with the `label:` input.

## Use

- **Review:** open a pull request. orc posts a review titled *orc review*.
- **Fix an issue:** comment `/orc` to do what the issue says, or `/orc add a --json flag to the export command`. You can also add the `orc` label.
- **Change a PR:** comment `/orc rename the helper to parseConfig` on the PR or on a line of its diff. orc pushes a commit to the PR's branch.

## Action inputs

| Input | Default | Meaning |
|---|---|---|
| `mode` | `auto` | `review`, `fix`, or `auto`. In `auto`, the event decides. |
| `agents` | `claude` | `claude`, `codex`, or both (`claude,codex`). In review mode, each agent reviews and the findings are merged. |
| `model` | | `sonnet` sets the first agent's model. `claude=opus,codex=gpt-5-codex` sets a model per agent. |
| `effort` | | `low`, `medium`, `high`, `xhigh` or `max` |
| `github-token` | `github.token` | Used for the API and for git push |
| `claude-code-oauth-token` | | from `claude setup-token` |
| `codex-auth-json` | | the contents of `~/.codex/auth.json` |
| `codex-access-token` | | an alternative to `codex-auth-json` |
| `label` | `orc` | the issue label that starts a fix |

## Notes

- **Forks:** pull requests from forks get no secrets, so the review workflow skips them. orc never pushes to a fork's branch.
- **Workflows on orc's PRs:** a PR opened with the default `GITHUB_TOKEN` does not start other workflows. This is a GitHub rule that prevents loops. To run your CI on orc's PRs, pass a fine-grained personal access token or a GitHub App token as `github-token`.
- **Usage:** each review or fix uses your subscription's usage limits like a local session. Use `effort: low` or a smaller `model` to spend less.
- orc's own working files (`.orc/`) are never committed.
