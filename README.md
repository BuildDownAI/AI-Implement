# AI-Implement

[![License: BSL 1.1](https://img.shields.io/badge/License-BSL_1.1-blue.svg)](LICENSE)

**Turn your backlog into pull requests.** Label a Linear issue `AI-Implement` — or set a Jira issue's `AI-Implement Status` to `Ready` — and a PR appears in the right repo a few minutes later.

The goal is a team workflow, not a developer tool. Your ticketing system is the source of truth (Linear and Jira today, others pluggable) — not just for individual tickets, but for cross-issue context when planning. The PR is the work product. The team sees both in the tools they already use.

---

## What it does

You point this service at your Linear workspace or Jira project and one or more GitHub repos. It then:

1. Polls the tracker every 60 seconds for ready work — unblocked Linear issues with the `AI-Implement` label, or Jira issues with `AI-Implement Status = Ready` in the mapping's scope — respecting per-team concurrency limits.
2. For each one, dispatches a GitHub Actions workflow in the target repo — **or** boots a Fly Machine — that runs Claude Code against the issue.
3. The runner checks out the repo, follows your repo-local `WORKFLOW.md` prompt, opens a PR, and runs a second Claude pass that posts a gap analysis comparing the diff to the original ticket.
4. The ticket is updated to In Progress, then Ready for Review, with a link back to the PR.
5. Comment `/ai-implement` on the resulting PR to re-run Claude in gap-fill mode against the same branch.

The orchestrator is a small Node.js service backed by SQLite. It runs comfortably on a single Fly.io shared-cpu-1x machine.

## Why this exists

Most AI coding tools assume one developer, one task, one session. AI-Implement assumes a team, a backlog, and a ticketing workflow. A few consequences of that design:

- **The ticket is the prompt, and the backlog is the context.** Writing well-specified tickets is something teams already know how to do. We use that skill — and the cross-issue structure that already exists in your tracker — instead of asking product people to learn prompt engineering.
- **The work is legible.** Every run produces a PR, a gap analysis comment, and a ticket state change. Reviewers see exactly what was attempted and where it fell short of the spec.
- **It runs in your CI, with your secrets, against your provider.** Anthropic API, OAuth, or AWS Bedrock — pick per target repo. Nothing about your code or your tickets leaves your infrastructure.
- **One orchestrator, many repos, many GitHub orgs.** Designed from day one for teams running multiple codebases, not a single-repo prototype.

This is opinionated tooling for teams that have decided AI-assisted development is a workflow problem, not a tooling problem.

## Who it's for

You'll get value from this if:

- You already run tickets through Linear or Jira and want to skip the "open a PR yourself" step on small, well-specified issues.
- You want AI output to land in your existing review process, not in a parallel tool.
- You're comfortable operating a small Node service on Fly.io (or similar).
- You have at least some tickets that are focused enough for an LLM to land in one shot.

You should look elsewhere if:

- You want a hosted "press a button, get a PR" experience without operating any infrastructure.
- Your tickets tend to be sprawling or vague. Claude does well with focused, well-specified issues and poorly with everything else.

## Try it locally

You can run a complete planning, implementation, and review loop in Docker without
setting up a tracker, GitHub App, orchestrator, or web UI. Local runs operate on a
checkout you choose and leave the resulting file changes there for you to inspect.

You need Docker, Node 24, and one Claude credential:

```bash
git clone https://github.com/BuildDownAI/AI-Implement.git
cd AI-Implement
asdf install                  # or install Node 24 another way
npm install
npm run build:runner:local    # build once; rebuild after runner changes

# Choose one:
export CLAUDE_CODE_OAUTH_TOKEN="<your token>"
# export ANTHROPIC_API_KEY="<your API key>"

# Optional: make your existing GitHub CLI credentials available to the run.
export GH_TOKEN="$(gh auth token)"
```

You can put the same environment variables in AI-Implement's `.env` file instead.
The local runner passes credentials through a temporary secret environment file,
not as visible Docker command-line arguments.

### Run the quick demo in this repo

The included demo asks AI-Implement to change one tracked text file and nothing
else. It uses model credits and usually takes a few minutes:

```bash
npm run dev:run -- \
  --workspace "$PWD" \
  --task examples/local-demo/task.md \
  --phase full
```

The command plans the task, passes that plan into implementation, and runs the
review/fix loop. When it finishes, inspect what it did:

```bash
git status --short
git diff
git diff --cached
```

The demo's one-file scope is an instruction to the model, not a filesystem
boundary. Inspect all changed and staged files before keeping the result.

Reset the demo whenever you want to run it again:

```bash
git restore --staged --worktree examples/local-demo/message.txt
```

Every run prints its artifact directory. By default, complete logs, summaries, and
run metadata are saved under `.dev-runs/<timestamp>/` in the AI-Implement checkout.
Planning and full-loop runs also save the assembled plan as `plan.md` there.

### Select local stage configuration

Use `--agent-config` with `--phase full` to select planning, implementation and
review independently. Keep the JSON configuration and its referenced credential
files outside both the target checkout and artifact directory. `projectKey` must
match the checkout's GitHub `owner/repo`. Each stage selects an agent, provider,
model, account profile and invocation timeout; profiles reference protected local
files rather than embedding credentials. Credential files must be owned by you,
mode `0600`, in a directory that other users cannot write.

```bash
npm run dev:run -- \
  --workspace "$TARGET_REPO" \
  --task "$TASK_FILE" \
  --phase full \
  --workspace-mode copy \
  --agent-config "$HOME/ai-implement-profiles/agent-config.json"
```

`--workspace-mode copy` runs against an isolated source copy and preserves the
original checkout. Use `--workspace-mode mounted` explicitly when you want the
runner to edit the developer checkout. The default remains mounted. Configured
runs use one frozen snapshot and one credential lifecycle across all three
stages; stage settings take precedence over legacy model environment and task
frontmatter. Without external configuration, the existing Claude credential and
model behavior remains available.

API profiles use `openai-api-key` or `anthropic-api-key` and an absolute
`credentialPath`. Subscription profiles use `codex-subscription` or
`claude-subscription`, an absolute `sessionPath`, `sessionSource: "local-login"`
and `trustedPrivateTesting: true`.
Use a dedicated independently signed-in testing profile. A failed or cancelled
run retains ownership when refreshed state or container termination cannot be
confirmed; do not delete its lock to start a competing run.

### Codex and hosted model accounts

On a running orchestrator, configure model accounts under **Models & providers** in the admin UI
(`/admin`), and opt a project in or let it inherit the defaults from its **Agents** settings in the
Projects drawer. Operator procedures, including the protected CLI steps, are in
[docs/model-account-operations.md](docs/model-account-operations.md). Never paste raw browser
credentials anywhere. Existing Codex local-login users re-sign in through `chatgpt-plan-login`; the
orchestrator does not read or copy an `auth.json`. Codex runs in production under Restate on Fly Machines; see
[docs/codex-parity-validation.md](docs/codex-parity-validation.md) for what is verified and what that
evidence does not cover.

### Exercise planning and implementation separately

Use `--phase` to choose the test surface:

| Phase | What it exercises |
| --- | --- |
| `planning` | Reads `PLANNING.md` (or the built-in planning prompt), produces a plan, and stops before implementation. |
| `implementation` | Runs implementation and review without a planning pass. This remains the default. |
| `full` | Runs planning, passes the exact resulting plan into implementation, and completes the review/fix loop. |

For example, iterate on a repository's `PLANNING.md` without spending tokens on an
implementation:

```bash
TARGET_REPO="$HOME/src/my-project"
TASK_FILE="$HOME/ai-tasks/add-health-check.md"

npm run dev:run -- \
  --workspace "$TARGET_REPO" \
  --task "$TASK_FILE" \
  --phase planning
```

Inspect the printed artifact directory's `plan.md` to compare planning-prompt
changes. The mounted target checkout also contains the individual planning files
under `ai-output/comments/`; the harness adds `ai-output/` to the repository-local
Git exclude so those scratch files do not enter the implementation diff or a commit.
Use `--phase full` when you want to test whether those planning decisions actually
survive the handoff into implementation. Edit `WORKFLOW.md` to iterate on
implementation behavior independently.

### Implement a task in another local repo

Create the task document outside the target repo so it does not become part of the
implementation diff. For example, save this as `~/ai-tasks/add-health-check.md`:

```markdown
---
title: Add a health-check endpoint
id: LOCAL-1
limits:
  maxTurns: 50
  maxIterations: 3
---

Add a `GET /health` endpoint that returns HTTP 200 and a JSON body containing
`{"status":"ok"}`.

Acceptance criteria:

- Follow the repository's existing routing and response conventions.
- Add automated coverage for the success response.
- Run the repository's relevant tests and document the result.
```

Then run the harness from the AI-Implement checkout and point `--workspace` at
the target checkout:

```bash
AI_IMPLEMENT_DIR="$HOME/src/AI-Implement"
TARGET_REPO="$HOME/src/my-project"
TASK_FILE="$HOME/ai-tasks/add-health-check.md"

cd "$AI_IMPLEMENT_DIR"
npm run dev:run -- \
  --workspace "$TARGET_REPO" \
  --task "$TASK_FILE" \
  --phase full
```

`--workspace` is how you choose the repository; do not put a repository path in
the task document. AI-Implement detects the GitHub `owner/repo` from the checkout's
`origin` remote and uses its current branch unless the optional task field `base` is
set. If the target repo has `PLANNING.md` or `WORKFLOW.md`, the corresponding phase
follows it; otherwise that phase uses its built-in prompt.

Use a clean checkout or review pre-existing changes carefully. The local pipeline
does not create a branch, commit, push, or pull request—it leaves the implementation
in the target checkout so you stay in control of what ships.

## Run the full orchestrator locally

You'll need a GitHub App you control and a model credential. Tickets can come from Linear, Jira, or a local directory of Markdown files when using local Docker runners.

```bash
git clone https://github.com/BuildDownAI/AI-Implement.git
cd AI-Implement
asdf install                 # installs the Node version pinned in .tool-versions
cp .env.example .env         # fill in GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY, plus
                             # LINEAR_CLIENT_ID + LINEAR_CLIENT_SECRET (Linear) or JIRA_TOKEN + JIRA_CLOUD_ID + JIRA_SITE_URL (Jira)
npm install
npm run dev                  # starts polling + HTTP server on :8080
```

The admin UI is at http://localhost:8080/admin (gated by `ADMIN_ACCESS_CODE`). To connect your first repo, see [Adding a new target repo](#adding-a-new-target-repo) below.

For local runner development, keep the orchestrator on your host and run implementation jobs in Docker:

```bash
npm run build:runner:local # builds Dockerfile.session as ai-implement-runner:local
npm run dev:local          # rebuilds the runner image, then starts RUNNER_MODE=local
```

Docker must be running. Local mode still opens real GitHub PRs; it just avoids deploying the orchestrator or publishing a runner image while you test changes.

### Local tickets with real pull requests

Use **Filesystem** as the project's ticketing provider to run Markdown tickets
through the orchestrator, including planning, PR creation, review, and follow-up
iterations. No Linear or Jira credentials are needed. Unlike `dev:run`, this mode
clones the GitHub repository into a runner container and publishes real PRs.

See [Filesystem tickets](docs/filesystem-tickets.md) for setup, the task format,
persisted ticket status, and testing the PR iteration loop.

### Getting an admin token

Once the service is running, open `http://localhost:8080/admin` in your browser, log in with `ADMIN_ACCESS_CODE`, then run this in the browser console:

```js
localStorage.getItem('admin_token')
```

Copy the returned token for use in API calls below.

### Testing the admin API with curl

**Linux / macOS**

```bash
TOKEN="<paste token here>"

# All jobs (up to 100)
curl -H "Authorization: Bearer $TOKEN" http://localhost:8080/api/log

# Jobs from the last hour
curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:8080/api/log?since=$(($(date +%s%3N) - 3600000))"

# Jobs in a fixed time range (Unix ms)
curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:8080/api/log?since=1750000000000&until=1750999999999"
```

**Windows (PowerShell)**

```powershell
$TOKEN = "<paste token here>"

# All jobs (up to 100)
Invoke-WebRequest -Uri "http://localhost:8080/api/log" `
  -Headers @{ Authorization = "Bearer $TOKEN" } | Select-Object -ExpandProperty Content

# Jobs from the last hour
$since = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 3600000
Invoke-WebRequest -Uri "http://localhost:8080/api/log?since=$since" `
  -Headers @{ Authorization = "Bearer $TOKEN" } | Select-Object -ExpandProperty Content

# Jobs in a fixed time range (Unix ms)
Invoke-WebRequest -Uri "http://localhost:8080/api/log?since=1750000000000&until=1750999999999" `
  -Headers @{ Authorization = "Bearer $TOKEN" } | Select-Object -ExpandProperty Content
```

> **Note:** PowerShell's `curl` is an alias for `Invoke-WebRequest` — the `-H` flag syntax used by real curl doesn't work. Use `Invoke-WebRequest` as above, or install real curl via `winget install curl.curl` and call it as `curl.exe`.

### Seeding test data locally

To pre-populate the DB with jobs spread across different time windows (useful for testing time filters):

```powershell
New-Item -ItemType Directory -Force data
.\scripts\seed-test-jobs.ps1
```

Requires `sqlite3` on PATH (`winget install SQLite.SQLite`). Run after the service has started at least once so the DB schema is initialized.

AI-Implement uses `better-sqlite3`, which ships a native Node addon. Always run
`npm install`, `npm ci`, and `npm rebuild` with the Node major pinned in
`.tool-versions` / `.nvmrc`; otherwise `node_modules` can be compiled for one
Node ABI and fail when the service starts under another. If that happens after
switching runtimes, run `npm ci` or `npm rebuild better-sqlite3` from the
correct Node shell.

## Choosing the runner image

Every implementation job runs inside a runner image. Resolution is the same in both execution modes, highest priority first:

| Where | Scope | Use it for |
|---|---|---|
| `.ai-implement/image.yml` (committed in the target repo, default branch) | one repo | "this repo needs a special image" |
| `AI_IMPLEMENT_RUNNER_IMAGE` | org-wide or per-repo | "my org's default image" — a GitHub **org** variable in `github-actions` mode, or an orchestrator env var in `fly-machines` mode |
| *(nothing set)* | — | falls back to the published BuildDownAI image |

The first one set wins. A fork that publishes its own image typically sets `AI_IMPLEMENT_RUNNER_IMAGE` once at the org level — no workflow edits, and the allowlist trusts your org's `ghcr.io/<owner>/` namespace automatically. In `github-actions` mode, a manual `runner_image` dispatch input overrides everything for that single run; for orchestrator-dispatched runs, an explicit `.ai-implement/image.yml` override or runner-image env var is also forwarded as that input. `.ai-implement/image.yml` is always read from the default branch, so a pull request can't change the image its own run executes in.

`SESSION_IMAGE` is the deprecated former name of the orchestrator's `AI_IMPLEMENT_RUNNER_IMAGE` env var; it still works but logs a warning at startup.

The full architecture, env-var reference, SQLite schema, multi-client deploy model, and Bedrock setup live in [`CLAUDE.md`](CLAUDE.md).

## Adding a new target repo

### Step 1 — Ticketing setup (one-time per workspace/project)

**Linear**: create a label in your workspace matching the orchestrator's pickup label, default `AI-Implement`, changeable at `/admin#settings`. That label is the trigger. Change it only for a planned migration — issues that carry the old label stop dispatching at the next poll.

The Linear provider also uses these lifecycle labels:

| Label | Applying verb |
|---|---|
| `AI-Planning` | `markPlanningStarted` |
| `Plan-Complete` | `markPlanComplete` |
| `AI-Working` | `markImplementing` |
| `Ready for Review` | `markPrReady` |
| `AI-Needs-Human` | `parkForHuman` |

The orchestrator creates a missing lifecycle label in the team at first dispatch. This needs the app to be allowed to create team labels. Creating these labels by hand with the exact names also works.

**Jira**: add two custom fields to your Jira project. The orchestrator auto-discovers them by name, so use these exact names — or pick the field explicitly in the mapping (stored as a `customfield_XXXXX` override) if yours are named differently.

| Field name | Type | Purpose |
|---|---|---|
| `AI-Implement Status` | Select | Requires the [nine status options](docs/ticketing-providers.md#the-ai-implement-status-options) |
| `AI-Implement Repo` | Select or text | Identifies which GitHub repo the issue belongs to — each option should be `owner/repo`, which a project matches unless its Repo Field Value names another option |

### Step 2 — GitHub App

Install your GitHub App on the target repo with the permissions and webhook subscriptions in the [GitHub App setup reference](docs/deployment.md#github-app-permissions-install-prerequisite).

The synced workflows allow the GitHub App bot that minted the workflow token by default. To allow a different bot or a comma-separated allow-list, set the `AI_IMPLEMENT_ALLOWED_BOTS` Actions variable on the target repo or org.

### Step 3 — Add the project in the admin UI

Go to the orchestrator's admin UI → **Projects** → **+ New project**. The stepper walks through:

- **Ticketing System** — `linear` or `jira`.
- **Ticketing Config** — Linear: the team key (e.g. `ENG`). Jira: a scope JQL (e.g. `project = MYPROJECT`, with no status or repo clause: the orchestrator adds its own status clause and matches the repo field itself, and **Validate** warns of either), the status/repo fields (leave at auto-discover if you used the exact names above), and an optional Repo Field Value: leave it blank to match the `owner/repo` option of the repository you enter on the Source step, or pick the option for this repo when your options name repositories another way.
- **Source** — the GitHub repository as `owner/repo` (a pasted GitHub address works too) and its default branch. Each step's **Continue** checks what you entered against the save's own rules, so a value the save would refuse is caught on the step that holds it.
- **Runner** — `github-actions` (zero infrastructure) or `fly-machines`.
- **Provider** — `anthropic` or `bedrock` (see [CLAUDE.md](CLAUDE.md) for Bedrock setup), plus planning toggles.
- **Capacity** — max parallel AI issues (default 3, keep low while evaluating).
- **Secrets** — optionally seed per-project secrets now (write-only; you can add more later from the Projects page). Secrets reach setup and verify hooks in every execution mode but are stripped from the model process — the agent never sees them. GHA-mode repos forward hook secrets via the `AI_IMPLEMENT_FORWARDED_ENV` Actions **secret** — set it to `KEY=VALUE` lines, one per line, and re-sync.
- **Review** — every setting, with the project's setup checks under the settings each one reads: whether the GitHub App is installed and can see the repo, its permissions, the ticketing system's access, and more, each failing one with its fix. **Change** goes back to a section and returns. Create waits only while one of the project's own required checks fails; the rest are advisory.

**Save.** The mapping persists immediately and the workflow sync runs in the background: the project row shows **"Syncing…"**, then **"Workflows synced — PR opened ↗"** — or reverts with an alert naming the failure. Per-run caps (Max Turns, Max Iterations, Job Timeout) are editable later via **Edit** on the project row.

### Step 4 — Merge the sync PR

The sync opens a PR in the target repo containing:

- `.github/workflows/claude-implement.yml`
- `.github/workflows/comment-trigger.yml`
- `.github/workflows/claude-plan.yml`
- `WORKFLOW.md` — your Claude implementation prompt template (seeded once, never overwritten)
- `PLANNING.md` — your Claude planning prompt template (seeded once, never overwritten)

**Merge that PR** in the target repo. The **Sync workflows** button on the project row re-runs the sync any time workflow templates change upstream.

### Step 5 — Trigger a run

**Linear**: label any issue in the mapped team `AI-Implement`.

**Jira**: on any issue in scope of your JQL, set `AI-Implement Repo` to the matching option and `AI-Implement Status` to `Ready`.

The orchestrator picks it up within 60 seconds and dispatches a run. The resulting PR is linked back to the ticket, and commenting `/ai-implement` on that PR re-runs Claude in gap-fill mode.

## Layout

```
src/                  Polling loop, HTTP + admin server, Linear/GitHub clients, Fly Machines runner
workflows/            Templates synced to target repos (claude-implement.yml, claude-plan.yml,
                      comment-trigger.yml, WORKFLOW.md, PLANNING.md)
clients/              One <slug>.toml per deployed Fly app, written by npm run provision-client -- <slug>
custom/               Fork-local step/provider/pipeline overrides (see custom/README.md
                      and docs/adr/001-custom-path-precedence.md)
scripts/              operator helpers
session/              Entrypoint scripts for the Fly Machines runner image
docs/                 Design notes, ADRs
CONTEXT.md            Domain glossary — the terms the ADRs turn on (developer harness
                      vs. local run, local artifact, task document, demo/managed run)
.github/workflows/    deploy-clients.yml, build-runner.yml,
                      claude-review.yml
```

## Vocabulary

[`CONTEXT.md`](CONTEXT.md) is the domain glossary. It fixes the distinctions the
architecture depends on — most importantly **developer harness** (bind-mounted live
checkout, mutates it, never publishes) versus **local run** (isolated copy, source
checkout untouched) — each with an explicit "not to be confused with". The ADRs in
[`docs/adr/`](docs/adr/) are written in those terms.

## PR reviews

Claude reviews PRs automatically via `.github/workflows/claude-review.yml`:

- **Same-repo PRs**: review runs once when the PR is opened or marked ready for review. To re-run after pushing changes, comment `/claude-review` on the PR.
- **Fork PRs**: a maintainer (owner, member, or collaborator) must comment `/claude-review` to trigger a review. GitHub's "Require approval for outside collaborators" setting (Settings → Actions → General → Fork pull request workflows) gates the workflow run on top of that.

The workflow checks out the PR head with `persist-credentials: false` and never executes PR-supplied scripts — only the diff is read. Authenticate by setting either `CLAUDE_CODE_OAUTH_TOKEN` (preferred) or `ANTHROPIC_API_KEY` as a repo secret; the workflow is a no-op without one of them.

## Status

`0.1.0` — usable but pre-1.0. The codebase is the upstream of a private fork that runs in production, and breaking changes happen as the design settles. Pin a tag if you're depending on it.

## Part of BuildDownAI

AI-Implement is the machinery. It's designed to work with [the BuildDownAI skills library](https://github.com/BuildDownAI) — opinionated Claude Code skills for working inside this pipeline as a team, not a solo developer. The tools and the skills are separate projects that compose.

## Contributing

PRs welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, testing, and the `custom/` extension model. Security issues: see [SECURITY.md](SECURITY.md) — please don't file them in public.

## License

Business Source License 1.1 — see [LICENSE](LICENSE) and [NOTICE](NOTICE). Each version changes to the Apache License 2.0 four years after its release.
