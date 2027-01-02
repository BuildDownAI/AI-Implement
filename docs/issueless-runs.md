# Issueless run kinds

How to pipeline a run kind that dispatches a runner without a tracker issue or a pull request — the job-store row is the only tracking record, and all credentials and data flow exclusively through authenticated callbacks.

The `kg-refresh` rail (AII-493–521) is the sole concrete implementation; this document uses it as the reference throughout. A future scheduled-refresh or maintenance run kind should extend the checklist in §11 rather than write a separate reference.

---

## 1. Mental model

Refresh identity is resolved once at boot. `KG_SOURCE_REPO` selects customer mode. Without it the orchestrator is in base mode: the stored `kg_namespace`, `kg_graph_name` and `kg_stardog_db` must all be set (in [password mode](kg-sidecar.md#serving-from-a-remote-store) an empty `kg_namespace` or `kg_graph_name` defaults from the database name); missing required values are named in the availability diagnostic. Base mode uses the fixed `KgRepo` key `kg-base` and picks one project for each refresh — the GitHub owner with the most projects (ties go to the owner name that sorts first), then the team key that sorts first within that owner. That project supplies the tokens, the envelope's `kgCodeRepo`, the callback scope and the dispatch row; a different project may be picked by the next refresh when the mappings change. The graph label is read when the envelope is built, so a stored label applies to the next refresh without a restart; a change to a required value applies at the next restart. Base mode always targets Stardog and never changes the sidecar graph.

A normal implementation run is anchored to a tracker issue: the dispatch creates a dedup entry keyed on the issue's UUID, the runner token encodes that UUID, and every callback writes to the issue (labels, comments, Done state). The issue is both the tracking record and the authority on lifecycle.

An issueless run kind has no tracker issue. The `dispatch_log` row **is** the tracking record. It carries:

- a stable synthetic `issue_id` string (e.g. `"kg-refresh"`) in place of a UUID
- `issue_identifier = null`, `issue_title = null`, `team_key = null`, `repo = null`
- a `phase` tag that identifies the run kind across the whole observability surface

Nothing in the dispatch or callback path touches the ticketing provider. The lifecycle is driven by two Restate services (ADR 032, [restate.md](restate.md) § "Writing a workflow for a run kind"): the `KgRepo` coordinator object, keyed by the run key (the customer KG source repo slug, or the fixed `kg-base` in base mode), holds the single in-flight marker and is the lock; the `KgRefresh` workflow, keyed by a trigger id the object mints, is the run — it reserves the row, dispatches, waits for the report under two deadlines, runs the rail, and releases the marker. Restate holds the workflow's position and the marker; the `dispatch_log` row and the last-refresh outcome are projections of journaled step results (ADR 018 amendment, 2026-10-08): SQLite stays the read model that `/api/token`, the callbacks, and the admin pages use, and the journal is the record. There is no in-process state machine and no sweep: a restart replays the journal and resumes at the step that did not finish.

---

## 2. Flow diagram

```mermaid
flowchart TD
    A["POST /api/kg/refresh\nor trigger_kg_refresh (MCP)"] --> B["trigger_kg_refresh tool handler\nsynchronous checks + credential preflight\neach inside ctx.run"]
    B -->|"refused"| R["409 / 422 / 501 / 507\nno dispatch"]
    B -->|"pass"| O["KgRepo.trigger\nmints triggerId, sets marker"]
    O -->|"marker live"| O2["409 refresh-in-progress"]
    O -->|"one-way send"| W["KgRefresh.run\nreserve → dispatch"]
    W --> E["GitHub Actions, Fly Machine,\nor local Docker"]
    E --> F["runner pipeline\nclone → kg-scope-reconcile → dependency-auth → clone-code-repo → clone-secondary-repos\n→ kg-tracker-data → kg-ingest → kg-snapshot-push"]
    W --> T["wait: report | cancel | progress\nbootstrap deadline 10 min, total deadline 4 h\nGHA: watch the run's status;\nstarted evidence = status in_progress\nor the runner progress heartbeat, first wins"]
    F -->|"progress heartbeat"| T
    F -->|"POST /api/runner/result"| G["KgRefresh.report\nidempotency key = dispatch id"]
    G --> T
    T -->|"report, fresh snapshot"| I["merge PR → delete branch\nfetch → stage → swap → verify\none ctx.run per gate"]
    T -->|"timeout, lost run, failed report, cancel"| K["persist → close-row → outcome"]
    I -->|"a gate fails"| V["revert (compensation)"]
    V --> K
    I -->|"success"| J["persist → close-row → outcome"]
    J --> Z["release marker on KgRepo"]
    K --> Z
```

---

KG dispatch rows record `trigger` as `manual` for a human caller (including admin sessions without email), otherwise `schedule`. The admin route preserves the authenticated caller; the cron schedule uses the system caller. Older trigger inputs without an explicit category use `actorEmail` presence. Only the trigger category is stored in the row. Jobs and the KG dispatch log show `KG refresh` with a `manual` or `scheduled` badge; legacy rows without a trigger have no badge. Their dispatch count reads `run #N` without re-dispatch styling. Issue-backed runs retain re-dispatch styling.

## 3. Envelope and dispatch

In base mode `kgSourceRepo` carries the picked project's slug (`owner/repo`). The envelope also carries `kgBaseMode: true`, `kgNamespace`, `kgCodeRepo` (the same picked project), `kgGraphName`, `kgGraphLabel` and `kgStardogDb`. The boot token is scoped to that project's repository. Fly uses the configured session image, ignoring the project's `.ai-implement/image.yml`; local Docker uses its configured local image. GHA is refused before dispatch with `base-mode-needs-fly-or-local`.

The orchestrator builds a `RunConfigV1` (defined in `src/run-config.ts`) with the following fields for a kg-refresh run:

```typescript
const runConfig: RunConfigV1 = {
  v: 1,
  issue: { id: "kg-refresh", identifier: "KG-REFRESH", title: "KG ingest", description: "" },
  runnerPhase: "kg-refresh",
  kgSourceRepo: "<owner/repo>",                // customer runRepo, or the picked base-mode project
  runnerCallbackUrl: "<url>",                  // bare RUNNER_CALLBACK_BASE_URL — no path suffix
  dependencyTokenScope: "installation",        // base mode: always; customer mode: only when the KG repo mapping has this set
};
```

Both run tokens are minted with the team key of the project the refresh runs under: in customer mode the mapping whose `owner/repo` equals `kgSourceRepo`, in base mode the project the `resolve` step picked and journaled. The runner reads the envelope's `dependencyTokenScope` field to decide whether to activate the `dependency-auth` step. In base mode the envelope always carries `installation`, and the dependency-token endpoint vends to a run token of phase `kg-refresh` with no project setting, because the refresh reads every project repository. In customer mode the field is copied from the KG mapping into the envelope, and the endpoint reads it from the mapping again to decide whether to vend the token. Set `dependencyTokenScope = installation` on the customer KG mapping in the admin UI to enable code-repo cloning in its kg-refresh runs.

**Callback-URL contract:** `runnerCallbackUrl` is always the bare base URL (e.g. `https://my-orchestrator.fly.dev`). Every runner-side client is responsible for appending its own path:

| Client | Appends | Served route |
|---|---|---|
| `runner-result.ts` `postRunnerResult` | `/runner/result` | `POST /runner/result` |
| `pipeline/steps/kg-scope-reconcile.ts` | `/api/runner/kg-scope` | `POST /api/runner/kg-scope` |
| `pipeline/steps/kg-tracker-data.ts` | `/api/runner/kg-tracker-data` | `POST /api/runner/kg-tracker-data` |
| `runner-result.ts` `fetchPlanningContextFromOrchestrator` | `/runner/planning-context` | `GET /runner/planning-context` |

The route `/api/runner/result` does **not** exist. Any value that appends a path to `runnerCallbackUrl` before passing it to these clients will produce a double-path URL that hits the admin-auth 401 wall.

What is **absent** vs a normal implementation run:
- No `prNumber`, `baseBranch`, `branchPrefix`
- No `profiles`, `planningContext`, `groupingParent`
- No target repository: the publication token is bound to the customer KG source repo, or in base mode to the picked project (§6)

The envelope travels as the `AI_IMPLEMENT_RUN_CONFIG` environment variable on both Fly Machines and local Docker. The workflow's journaled `envelope` step builds it with `buildKgRefreshRunConfig` (`src/run-config.ts`), and its `dispatch-N` step hands it to `createKgRefreshDispatch` (`src/restate/kg-refresh-production.ts`), a lookup in the sender table from `createKgRefreshSenders` (`src/restate/kg-refresh-senders.ts`) keyed by the journaled execution mode. Each sender (GitHub Actions, Fly Machines, local Docker) starts the run from that envelope; an unknown mode returns `rejected`.

**Credential preflight (AII-585):** The `trigger_kg_refresh` tool handler (`src/restate/tools.ts`) calls `runKgRefreshPreflight()` inside a `ctx.run` before it calls `KgRepo.trigger`. The preflight:
1. Fetches `sources.yml` from the KG source repo (via a temporary read-only tarball token) and parses `code_repo` and `secondary_repos[].slug`.
2. Probes the KG source repo's **write** token (`contents: write`, single-repo): `getScopedInstallationToken` must succeed.
3. Mints the installation-wide dependency token (`contents: read`, `pull_requests: read`) and probes each slug with `GET /repos/{slug}` and `GET /repos/{slug}/pulls?per_page=1`.
4. **(AII-594, renamed AII-654)** Fetches `.github/workflows/claude-implement.yml` from the KG source repo's default branch (reusing the read token/branch from step 1) and checks whether `on.workflow_dispatch.inputs` declares `run_config` — i.e. the repo is on the envelope contract, where the entrypoint reads the kg-refresh phase and callback URL from `run_config` itself (AII-653) rather than needing the `runner_phase`/`runner_callback_url` top-level inputs. This row (`grant: "workflow:envelope"`) requires `run_config` because KG dispatches carry phase and callback URL only in the envelope. A repo that predates the envelope entirely (no `run_config` at all) still fails this row, and on failure it carries a `hint` naming the fix: re-run workflow sync for the KG repo mapping.
5. **(AII-598)** Compares the KG repo's default branch against its `base_repo:` (default `BuildDownAI/bd-knowledge-graph-base`) and adds a `grant: "base:drift"` row carrying how many commits the derivative is behind, via `hint`. This row is purely advisory — `ok` is always `true` and a base repo the token can't read reports `hint: "base drift unknown"` rather than failing — so it never contributes to the 422 refusal below; it surfaces only through `get_tenant_health`.

In base mode the handler passes the project the refresh would pick; the preflight requires no Dependency Token Scope and probes that project's `contents:read` and `pull_requests:read` grants, reading no `sources.yml`. With no project the boot preflight reports ok with no results, and `get_tenant_health` reports `kgRefreshPreflight: null`.

If any probe fails, the handler persists the failure as `lastRefresh.gate = "preflight"` and answers `HTTP 422 preflight-failed` with a `detail` field listing every failing (repo, grant) pair — appending the row's `hint`, when present, after the HTTP status. No dispatch occurs. The same function is callable on demand via `get_tenant_health` (MCP) which returns the result as `kgRefreshPreflight: { ok, checkedAt, results }`, each row's optional `hint` included verbatim.

Gate `"preflight"` is a member of the `RefreshGate` union in `src/kg-refresh.ts`. `runKgRefreshPreflight` is a standalone exported function; all network calls are injectable for tests (`mintToken`, `fetchTarball`, `fetchDefaultBranch`, `probeRepo`, `fetchCompare`).

**Callback-config guard (422):** The same tool handler checks, before any dispatch attempt, that `RUNNER_CALLBACK_BASE_URL` and `RUNNER_TOKEN_SECRET` are set; if either is missing it answers HTTP 422 (`callback-unconfigured`) immediately — dispatching without a callback URL would stall the refresh with no way to report completion.

**Execution backend selection** (resolved by `resolveKgExecutionMode()`):

`resolveKgExecutionMode(config)` (`src/restate/kg-refresh-production.ts`) applies one rule: global runner mode, then the KG page's Backend setting, then whether Fly is configured (`FLY_SESSIONS_TOKEN` and `FLY_SESSIONS_APP` both set). The workflow's `reserve` step resolves the backend one time and returns it; the journaled step result is the record of the choice, so a replay and every retry of the dispatch step read the same value. `reserve` records it on the `dispatch_log` row, and `createKgRefreshDispatch` acts on the value in its input rather than resolving again. `FlyMachineProfile.claim` runs only for `fly-machines`; `attach` follows only a Fly dispatch that created a machine, and `finish()` still sends `release`, a logged no-op for a run that never claimed. The machine size comes from the `FlyMachineProfile/kg-refresh` object (read by the workflow before the dispatch step), not from the runner mode.

The **Backend setting** is the `kg_execution_mode` row in `settings` (`github-actions` or `fly-machines`), edited in the "Backend" row of the KG pipeline page through `GET`/`POST /api/kg/execution-mode` (admin-only write). `KG_EXECUTION_MODE` only seeds it on first boot. With nothing stored the setting defaults to `fly-machines` when Fly is configured, else `github-actions`, which is the behaviour before the setting existed.

| Global runner mode | KG Backend setting | Fly configured | Resolved path (source) |
|---|---|---|---|
| `local` | any | any | `local-docker` (`runner-mode`; requires `LOCAL_RUNNER_IMAGE`) |
| `gha` | any | any | `github-actions` (`runner-mode`) |
| `fly` | any | yes | `fly-machines` (`runner-mode`) |
| `fly` | any | no | `github-actions` (`fly-unconfigured`) |
| `default` | `github-actions` | any | `github-actions` (`kg-setting`) |
| `default` | `fly-machines` | yes | `fly-machines` (`kg-setting`) |
| `default` | `fly-machines` | no | `github-actions` (`fly-unconfigured`) |

`get_kg_status` and `GET /api/kg/status` carry `executionMode: { effective, source, setting }`; the page paints the "next run" line from it and shows the Fly machine profile row only when `effective` is `fly-machines`. An unconfigured Fly routes to `github-actions` because retrying cannot configure Fly. The rule does not read a mapping's `executionMode`. The `fly-machines` rejection in `createKgRefreshDispatch` ("FLY_SESSIONS_TOKEN + FLY_SESSIONS_APP are not configured", run ends `dispatch_rejected`) remains as a guard the rule makes unreachable in production.

**GitHub Actions backend (the customer-mode branch that runs when `resolveKgExecutionMode()` answers `github-actions`; base mode refuses it):** dispatches `workflow_dispatch` to `claude-implement.yml` in the customer KG source repo (`KG_SOURCE_REPO`) with inputs `run_config`, `run_token`, `run_progress_token`, `job_timeout_minutes`, and optionally `runner_image`. `run_progress_token` is the HMAC progress token; the workflow masks it and exports it as `RUN_PROGRESS_TOKEN` in the `Run pipeline` step env. The phase (`runnerPhase: "kg-refresh"`) and callback URL (`runnerCallbackUrl`) travel only inside `run_config`; the entrypoint reads them from the envelope (AII-653). `job_timeout_minutes` comes from `GhaRunProfile/kg-refresh` (`jobTimeoutMinutes`, an integer 10 to 360, default 240, the ceiling `claude-kg-refresh.yml` formerly hard-coded); the workflow reads it in its own journaled call before the dispatch step, only on the GitHub Actions backend, so a later change applies to the next run and a replay keeps the value it read; an admin sets it with `set_run_profile { pipeline: "kg-refresh", backend: "github-actions", patch: { jobTimeoutMinutes } }`, and `get_kg_status` reports the effective backend's profile as `runProfile: { backend, config, source }` (absent for local Docker, which has no profile). Runner size is not part of it: it stays with the repo variable `AI_IMPLEMENT_RUNNER_LABEL`; the implement template defaults to 90 minutes when the input is absent. `runner_image` is computed by the same channel-policy helper (`resolveRunnerImageForDispatch`) used by the standard implement dispatch: it is forwarded only when the orchestrator has an explicitly-pinned image or the KG repo has a per-repo `.ai-implement/image.yml` override; when neither is true the input is omitted and the workflow's own `AI_IMPLEMENT_RUNNER_IMAGE` variable (if set) applies. `claude-implement.yml` is in `ALWAYS_SYNC_FILES` and is delivered to the KG source repo mapping automatically by workflow sync — no manual copy step is needed. The dispatch itself goes through the shared `postWorkflowDispatch` poster (`src/github.ts`), built from `buildKgRefreshGhaDispatchBody`'s inputs. The shared poster retains its compatibility retry for optional inputs such as `issue_identifier` (see `docs/workflow-envelope.md` § Compatibility with older templates). The wrapper posts with `returnRunDetails: true`, so an accepted dispatch carries the exact GitHub run id and URL: the workflow never guesses the run by time window. The `dispatch` step looks the run up by title before it dispatches, so a retry adopts a run whose acknowledgement was lost. A lookup that fails (`findRunByTitle` throws on any non-ok GitHub response but a 404, and the step does not swallow the throw) is retried with the step and is **not** "no run", so a GitHub error never causes a second dispatch: only a 200 with no matching title, or a 404, lets the step dispatch. A 404 is GitHub saying the KG source repo has no such workflow on its default branch, or that this token cannot see the repository, and the dispatch, made with the same token, is refused alike, so it ends the run as `dispatch_rejected` (below) and cannot start a second run (`listWorkflowDispatchRuns`, `src/github.ts`). A rate limit answers 403 or 429, never 404, so it still throws. A throw inside the `reconcile-N` / `reconcile-cancel-N` steps is retried up to three times and then counts as "not found yet"; a `watch-N` / `watch-cancel-N` status read that fails three times counts as no new evidence. Every `watch-*` and `reconcile-*` read is bounded (`readBoundedOwnedRun`, AII-1066), so a read that fails on each attempt cannot hold the workflow past its deadline or the release of the `KgRepo` marker; one log line names each exhausted read. A gate failure keeps the served `stampBefore` the gate had already read, so the failure outcome (and `get_kg_status`) still reports the serving stamp. An `unknown` outcome (the dispatch's own acknowledgement was lost) is not re-dispatched; the workflow's watch reconciles the run by its exact title (`KG-REFRESH · <triggerId>`, through `findRunByTitle`) until it appears or a deadline fires. If the workflow file is absent entirely (e.g. the KG repo mapping predates the sync that delivered `claude-implement.yml`) or the retry itself still 422s, the poster's result is a rejection and the workflow ends the run as `dispatch_rejected`. The `dispatch_log` row has no `machine_nonce` for GHA-backed runs.

The kg-refresh runner reads `AI_IMPLEMENT_LOG_LEVEL` the same way the implement runner does: the synced workflow passes the repo Actions variable into the `Run pipeline` step, and `summary` (default) prints one result line per Claude invocation while `stream` also tees each tool call. The kg-refresh pipeline has no agent step since 2026-09-08: the ingest is deterministic and `kg-snapshot-push` is both the guard and the report. The report step it once had re-ran the ingest by hand without a GitHub token and deleted `snapshot/parts/pr.nt` (AII-575 runs 2–4); `stream` remains useful for any future agent step.

**Late-report handling:** A report that arrives after the run has completed is answered by the `KgRefresh.report` handler, not dropped: an identical body is a duplicate and acknowledged, a different body is refused with `409 conflicting_report` (§6).


**Fly Machines backend:** runs on the pipeline's kept machine ([fly-machine-lifecycle.md](fly-machine-lifecycle.md)). Before dispatch the workflow reads the size from `FlyMachineProfile/kg-refresh` (default 2 performance CPUs / 8192 MB; the 4096 MB mapping default fails the ingest; an admin changes it with `set_fly_machine_profile` or from the KG Pipelines page (the same `kg-refresh` profile), and `get_kg_status` reports it as `flyMachine` with a `source` of `profile` or `default`; the mapping's `machineCpus` / `machineMemoryMb` do not size a KG run) and calls `claim` on the same object, which answers the kept machine's id or `null`. The `dispatch-1` step builds the config with `purpose: durable-runner`, `pipeline: kg-refresh`, and `dispatch_id`, then creates a machine when none is kept, or reconciles the kept one with `getMachine` and runs `update` then `start` (about 2.5 s against 5 to 39 s for `create`). A created machine is `attach`ed to the object. The tokens are minted and used inside that step only. Timeout and cancel `stop` the kept machine rather than destroying it, and the workflow `release`s it at the end, which scrubs its env and schedules its expiry (the reaper destroys a `durable-runner` machine only past `durable_until`). Returns `machineId + machineNonce`.

**Local Docker backend:** starts a local container via `startLocalRunnerContainer()`. Returns `machineNonce` only.

If the dispatch `ctx.run` throws (for example a resolved backend that is not configured, such as `fly-machines` with no sessions app), it retries up to three times; when the retries are exhausted the workflow's catch path records the run as failed with `failureCode: "workflow_error"` and releases the marker, so the operator can retry at once.

A KG refresh carries no model credential on any backend. A model secret (`CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`) on the KG source repo is unused; the GitHub Actions template passes repo secrets, but the runner unsets model credentials for kg-refresh. Fly machines and local Docker containers receive neither model variable.

Before releasing credential-free KG dispatch, validate the paired runner image on a Docker-capable host. Build this revision with `npm run build:runner:local`, then capture its immutable ID with `docker image inspect --format '{{.Id}}' ai-implement-runner:local`. Run the following with the intended KG source checkout and tracker export, replacing `<image-id>` with that ID:

```sh
env -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CODE_USE_BEDROCK -u AWS_BEDROCK_ROLE_ARN \
  npm run dev:run -- --workspace /path/to/kg-source --tracker-data /path/to/tracker-export.json \
  --image <image-id> --phase kg-refresh --until kg-ingest
```

Record the source revision, exact command, immutable image ID, and successful completion through `kg-ingest` in the PR. An older runner image can still require model credentials; a mutable image tag or mocked launch test does not establish compatibility.

**The KG source repo still needs the GitHub App secrets.** It is not an onboarded project mapping, so nothing seeds them; a fresh KG repo has zero secrets and a dispatched run fails at auth even though the `workflow_dispatch` itself succeeds. Set these once on the KG source repo (mirror the values the orchestrator's target repos use):

| Secret | Purpose |
|---|---|
| `AI_IMPLEMENT_APP_ID` | GitHub App numeric ID |
| `AI_IMPLEMENT_PRIVATE_KEY` | GitHub App PEM private key |

Optional variables: `AI_IMPLEMENT_RUNNER_LABEL`. `AI_IMPLEMENT_RUNNER_IMAGE` is no longer needed on the KG source repo when the orchestrator is pinned to a specific image — the orchestrator now forwards `runner_image` in the dispatch, so the workflow receives the correct image without a repo-level variable. Leaving an existing `AI_IMPLEMENT_RUNNER_IMAGE` in place is safe (the orchestrator's forwarded value takes precedence when set). Verify with `gh secret list --repo <owner>/<kg-repo>` (names only). Observed live 2026-09-05: the workflow file was added and dispatch would have succeeded, but the repo carried no secrets.

---

## 4. Jobs-store row

The `dispatch_log` row (schema in `src/log.ts`, `initLogTable`) written by `appendLog()`:

| Column | Value | Notes |
|--------|-------|-------|
| `issue_id` | `"kg-refresh"` | Synthetic string constant, not a UUID; journaled by `resolve`, written by `reserve` |
| `issue_identifier` | `null` | No tracker issue |
| `issue_title` | `null` | |
| `team_key` | `null` | No ticketing mapping |
| `repo` | Customer KG source repo, or the picked base-mode project (`owner/repo`) | Populated by `resolve` (the customer slug from `KG_SOURCE_REPO`, or the base-mode pick), written by `reserve`; required by `handleDestroySession` to cancel a GHA-backed run |
| `phase` | `"kg-refresh"` | Run-kind tag, drives observability and routing; journaled by `resolve`, written by `reserve` |
| `execution_mode` | `"fly-machines"`, `"local-docker"`, or `"github-actions"` | Resolved from global runner mode one time by `resolve`, written by `reserve` |
| `machine_id` | Fly machine ID, or local container ID | Projected by `record-dispatch-N`; null for GHA |
| `machine_nonce` | Derived for Fly/local: HMAC of `dispatchId:attempt` under the runner token secret | Written by `nonce-N` before the dispatch; never in the journal; null for GHA; `updateJobStatus` clears it on terminal outcome |
| `run_id` | GHA workflow run ID | Projected by `record-dispatch-N`, or by `record-reconcile-N` when a reconcile by title finds the run; null for Fly/local |
| `pr_url` | Fly machine URL or GHA run URL | Projected by `record-dispatch-N` or `record-reconcile-N` (`updateJobPrUrl`); used as the logs link |

The row is a projection of the journal. `resolve` journals the record (`dispatchId`, `issueId`, `phase`, `repo`, `executionMode`) and `reserve` writes it. For a Fly or local-Docker run, `nonce-N` derives the machine nonce (`deriveMachineNonce`) and writes it before `dispatch-N` creates the machine, so `/api/token` never sees a row with no nonce; `dispatch-N` derives the same value to hand to the dispatcher, and neither step returns it. `record-dispatch-N` writes the machine id, logs URL, and run id from the journaled dispatch result, and `record-reconcile-N` does the same for a run a title reconcile found (the reconcile read itself writes nothing). `close-row` and `persist` write the outcome. See [restate.md](restate.md) § "Journal projections".

The row lifecycle:
1. Inserted with `status = "dispatched"` by the workflow's `reserve` step, before the dispatch; the workflow's own dispatch id is the job id
2. Closed to `"completed"`, `"failed"`, or `"timed_out"` by the workflow's `close-row` step on every terminal outcome

`machine_nonce` being cleared on terminal outcome is load-bearing: the row-eviction logic in `appendLog()` only prunes rows where `machine_nonce IS NULL`, so an in-flight row is never evicted while the runner holds its nonce.

---

## 5. Credentials and data

In base mode, `kg-snapshot-push` builds a Stardog package after a clean, warnings,
or held guard and uploads it before returning or raising the hold. Dry runs and
refused guards send nothing; customer mode retains snapshot publication through git.
`POST /api/runner/kg-package/<name>` accepts raw binary files using the reusable
kg-refresh progress token, only when the orchestrator resolves to base mode.
Allowed names are `kit.yaml`, `ontology.ttl`, `package.json`, and
`data/[A-Za-z0-9._-]+.nt`, with no `..`. Files are streamed into
`/data/kg/stardog/<dispatchId>/` with atomic replacement, capped at 64 MiB per
file and 128 MiB per dispatch folder. The runner sends `package.json` last.
Uploads carry graph data; the Stardog credential stays on the orchestrator. The refresh freezes the envelope's Stardog database and graph name,
persists them on a decision hold, and uses that same target for import and triple-count
verification. In token mode the count dataset is the graph alias with hyphens replaced by
underscores; in password mode it is `tag:stardog:api:context:all`.
Credentials are read inside each client call so token rotation still takes effect.
Legacy holds without a saved target fail before import; start a new refresh to
create a package with a known target.
Completeness validation and end-of-run folder cleanup belong to the import workflow.

### Runner token

Minted by `mintRunToken()` (`src/runner-tokens.ts`) at dispatch time:

```typescript
mintRunToken({
  issueId: "kg-refresh",
  mappingTeamKey: "",      // empty — no ticketing mapping bound
  phase: "kg-refresh",
  audience: "result",
  ttlSeconds: 4 * 60 * 60, // matches KG_REFRESH_TOTAL_DEADLINE_MS
  secret: runnerTokenSecret,
})
```

Three tokens are minted at dispatch time, inside the workflow's `dispatch` step: the result token above (as `runToken`), a progress token, and a publication token (below):

```typescript
mintRunToken({
  issueId: "kg-refresh",
  mappingTeamKey: "",      // empty — no ticketing mapping bound
  phase: "kg-refresh",
  audience: "progress",
  ttlSeconds: 4 * 60 * 60,
  secret: runnerTokenSecret,
})
```

The result token is placed in the machine environment as `RUN_TOKEN`; the progress token as `RUN_PROGRESS_TOKEN`. Both tokens carry an empty `mappingTeamKey` — the team identity for tracker-data fetches comes from the KG source repo's `sources.yml`, not the token.

The third (`publication`) token is bound to the customer KG source repo, or in base mode to the picked project, and exchanged for a scoped GitHub token at push time (§6).

### Dependency token and code repo clone

Base mode needs no Dependency Token Scope setting on any project: the refresh always gets the token. Preflight probes the picked project's repo grants without reading a GitHub `sources.yml`. Fly token vending requires a publicly reachable orchestrator.

The `kg-base` workspace is `/opt/kg-base`, baked into the runner image. No base repo is cloned and no default-branch API lookup runs. The primary clone step returns the existing workspace; code and secondary repository clones still run using the dependency token. Scope reconciliation first applies the envelope namespace, code repo slug and graph name/label, preserving other nested metadata. It requires the callback and scope fetch to succeed in base mode. Ingest uses the baked venv with `--no-embed`, without runtime pip installation.

A base-mode kg-refresh dispatch always puts `dependencyTokenScope: "installation"` into the envelope; a customer-mode dispatch copies it when enabled on the KG mapping. The `dependency-auth` pipeline step reads this field and calls `POST /api/runner/dependency-token` to receive a short-lived installation-wide GitHub App token scoped to `contents: read` and `pull_requests: read`. The step installs it as a git credential helper for `https://github.com` and exports it as `COMPOSER_AUTH`.

The primary workspace clone (the KG source repo itself) is cloned with **full history** (`depth: full` on the `clone` step in `pipelines/kg-refresh.yml`). `sources.yml` in the KG source repo sets `self_ingest: true`, so the ingest tool ingests its own commit graph — a shallow clone would see only 1 commit. If `session/entrypoint.sh` pre-cloned the workspace shallowly (the default), the pipeline's clone step detects shallowness and issues `git fetch --unshallow origin` before resetting.

The subsequent `clone-code-repo` pipeline step reads the `code_repo:` key from `sources.yml` in the cloned KG source repo. Two forms are accepted:

```yaml
# String form (legacy)
code_repo: BuildDownAI/AI-Implement

# Mapping form (canonical)
code_repo:
  slug: BuildDownAI/AI-Implement        # GitHub owner/name — the field the step reads
  branch: testing                       # optional: branch to clone; omit for repo default
  path: ../AI-Implement                 # local clone path (used by the ingest tool)
  docs_url: https://docs.builddown.ai/latest/introduction
  doc_globs: [...]
```

When the `code_repo:` key is present, `clone-code-repo` clones that repository into `code-repo/` in the workspace using a bare `https://github.com/...` URL — the credential helper supplies the dependency token automatically. When the key is absent, the step emits a warning (`[clone-code-repo] sources.yml has no code_repo.slug — skipping`) and is skipped. The optional `branch` field in the mapping form controls which branch is cloned; when absent the repo's default branch is used. The string form (`code_repo: owner/name`) does not support a branch.

The `clone-code-repo` step clones with **full history** (`depth: full` in `pipelines/kg-refresh.yml`), omitting `--depth`. This ensures the ingest tool sees the complete commit graph — author counts, full `git log`, `gh pr list` queries — rather than the shallow 1-commit view. If the repo directory already exists as a shallow clone from a prior run, the step detects shallowness (`git rev-parse --is-shallow-repository`) and issues `git fetch --unshallow origin` before the branch-targeting fetch.

The `code-repo/` directory is passed as `--code-repo code-repo/` to the `kg-ingest` pipeline step, which spawns `python -m kg_ingest refresh`. When `codeRepoDir` is absent (because `clone-code-repo` was skipped or failed), `kg-ingest` fails immediately with `KG_INGEST_FAILED: no code repo in workspace` before invoking the CLI — a missing code repo is a loud, coded failure, never a silent continuation.

In customer (local) mode, refresh prefers the KG code baked into the runner image at
`/opt/kg-base`. It removes and replaces only `kg_ingest/`, `kg_query/`, and `ontology/`
in the cloned workspace, then runs `/opt/kg-base/.venv/bin/python` with that workspace
as the current directory. No virtual environment or pip installation runs; embeddings
remain enabled. The CLI resolves data paths beside its code, so output and snapshot
stay in the customer clone. Root inputs (`docs/`, `learnings/`, `README.md`,
`sources.yml`, and `snapshot/`) are never copied from the image. The step logs
`[kg-ingest] KG code: /opt/kg-base @ <commit>` using the image's `.base-commit`.
For a custom runner image without `/opt/kg-base/kg_ingest`, refresh falls back to
workspace `kg_ingest/`, creates the workspace venv and installs `requirements.txt`
as before, logging `[kg-ingest] KG code: workspace`. If neither has code, it fails
with `KgIngestError`. Base mode continues to run in `/opt/kg-base` with its baked
venv and `--no-embed`.

The `kg-ingest` step also receives the dependency token as `GH_TOKEN` in the subprocess environment so that `gh` commands (e.g. `gh pr list`) can authenticate against the GitHub API. The token is sourced from `ctx.data.dependencyToken` (set by `dependency-auth`) and is never written to the step log or passed as a CLI argument. When the dependency token is absent, the step logs one warning and the subprocess runs without `GH_TOKEN`.

The dependency token does not grant write access to any repository; it is scoped to `contents: read` and `pull_requests: read` across all repositories the GitHub App installation covers.

### Secondary repo cloning

After `clone-code-repo`, the `clone-secondary-repos` pipeline step reads the `secondary_repos[].slug` list from `sources.yml` and clones each into `repos/<basename(slug)>/` in the KG source workspace. A real sources.yml example:

```yaml
secondary_repos:
  - slug: BuildDownAI/bd-knowledge-graph-base
    branch: testing
  - slug: BuildDownAI/docs
  - slug: BuildDownAI/skills
    branch: testing
```

Each entry accepts an optional `branch` field that controls which branch is cloned. When `branch` is set, the clone uses `--branch <branch> --single-branch` (or fetches that specific branch on an existing directory). When absent, the repo's default branch is used.

`pipelines/kg-refresh.yml` sets `depth: full` on both `clone` and `clone-secondary-repos`, so all clones retrieve complete history rather than `--depth 1`. This matches the local ingest behavior and ensures the ingest tool sees the full commit graph. When the directory already exists as a shallow clone from a prior run, the step detects shallowness (`git rev-parse --is-shallow-repository`) and issues `git fetch --unshallow origin` before the branch-targeting fetch.

Each secondary repo is cloned using a bare `https://github.com/<slug>.git` URL. Auth is supplied by the same git credential helper installed by `dependency-auth`, so no token appears in the URL. One log line is emitted per repo:

```
[clone] cloning BuildDownAI/bd-knowledge-graph-base into repos/bd-knowledge-graph-base
```

**Soft failure:** if a clone or unshallow fails (repo missing, private, credential scope too narrow, or server does not support unshallow), a warning is logged and the step continues to the next repo rather than aborting the pipeline. A run that clones zero of N repos still proceeds to `kg-ingest` — the ingest tool receives whatever repos were cloned.

**Skip conditions:** the step is skipped when `dependency-auth` did not acquire a token (no credential helper → clones would fail unauthenticated), or when `sources.yml` has no `secondary_repos` entries. Skipping logs a warning.

**Mounted mode:** when `AI_IMPLEMENT_WORKSPACE_MODE=mounted`, all secondary clones are skipped with a warning (the bind-mount covers the KG source repo only).

**Future additions:** adding a fourth secondary repo, or changing a branch, requires only a change to the orchestrator Sources document — the step reads the list dynamically and no code change is needed.

### `--repos-root` flag to the ingest

The `kg-ingest` step passes `--repos-root <workspaceDir>/repos` to `python -m kg_ingest refresh` only when `clone-secondary-repos` actually ran (i.e., was not skipped). The step is skipped when `sources.yml` has no `secondary_repos` entries or when `dependency-auth` did not acquire a token; in those cases `--repos-root` is omitted and the ingest subprocess runs without it. When the flag is present the ingest tool reads secondary repos from the `repos/` directory; if all individual clones failed the directory is empty and the ingest tool handles that gracefully. **Deployment note:** the `--repos-root` flag requires the KGA-8 runner image. Merge KGA-8 and release the image before any KG source repo gains `secondary_repos` entries, since the flag is only passed when the step runs.

### `--pr-cache` flag to the ingest

The `kg-ingest` step passes `--pr-cache <workspaceDir>/pr-cache.in.json.gz` to `python -m kg_ingest refresh` when it first downloads the pull request cache from the orchestrator. Before the ingest, with both `callbackUrl` and a `RUN_PROGRESS_TOKEN`, it sends `GET /api/runner/kg-pr-cache`; on 200 it writes the body to the workspace and adds the flag, and on 404, another HTTP status or a network error it logs `[kg-ingest] pr cache: <reason>` and omits the flag. After the ingest, whatever the exit code, it sends `PUT /api/runner/kg-pr-cache` with `ai-output/pr-cache.json.gz` when that file exists. A failed GET or PUT only logs: the cache saves GitHub requests and must never fail a refresh. A run with no callback URL (the local dev harness) skips both. The stored file lives at `/data/kg/pr-cache.json.gz` and is safe to delete — see [kg-architecture.md](kg-architecture.md).

### KG push token

The runner's `kg-snapshot-push` step pushes the snapshot branch with the primary token, exactly as the implement pipeline's `push` step does; there is no separate push-token endpoint. The publication token (§6) is the credential the runner exchanges for that scoped token.

### KG sources document

The orchestrator's stored Sources document is the source of truth. At dispatch,
the journaled envelope step reads the current document into optional
`kgSourcesYml` in both customer (local) and base (Stardog) modes; retries reuse
that frozen run data. Each refresh writes it to the workspace `sources.yml`
before any source readers run, then applies the existing base identity values
and mapped repositories and teams. Base mode retains the template's
`knowledge_graph` block when the document has no such map.

The file in the KG repository is a written copy: each refresh replaces it, so
hand edits there are lost. This also applies to dry runs starting from a KG
repository PR; they use the orchestrator document rather than the PR's file.
Customer publication stages the copy with the snapshot even when scope reports
no additions. Document runs require a successful authenticated scope fetch;
mapped additions are written but reported as in sync.

Without a stored document, the existing workspace-file behavior remains.
The dev harness has no orchestrator document and keeps its local `sources.yml`.
The document must be at most 32,768 bytes in its JSON-encoded UTF-8 form,
so the base64-encoded run data stays under GitHub Actions' workflow input limit
of 65,535 characters.

### Scope endpoint

The `kg-scope-reconcile` pipeline step (`src/pipeline/steps/kg-scope-reconcile.ts`) runs immediately after `clone`, before `dependency-auth`, and calls `POST /api/runner/kg-scope` once per refresh to fetch the orchestrator's full mapping set:

```
POST /api/runner/kg-scope
Authorization: Bearer <RUN_PROGRESS_TOKEN>
```

The endpoint (`handleKgScopeRequest` in `src/runner-callback.ts`) is gated the same way as the tracker-data endpoint: bearer required (403 if missing/invalid), `audience = "progress"` verified against `RUNNER_TOKEN_SECRET`, and `phase !== "kg-refresh"` rejected with 403. There is no per-team membership check — the route returns every configured mapping, not one team's data. The response body is a flat array, one entry per mapping and nothing else:

```json
[
  { "teamKey": "AII", "repo": "BuildDownAI/AI-Implement", "defaultBranch": "main", "ticketingProvider": "linear" }
]
```

Only these four fields cross the boundary — no `ticketingConfig`, token, or other credential-shaped field ever leaves the orchestrator. The step diffs this scope against `secondary_repos`/`trackers` already present in the workspace `sources.yml` (after writing the orchestrator document when supplied) and appends any missing entries (see `docs/kg-architecture.md`'s "Scope contract" section for what the rail will and will not touch). It parses `sources.yml` with `yaml` only to find offsets and splices the new entries into the original text, so comments and alignment on unrelated lines stay byte-for-byte. For an empty value (`trackers:` or `trackers: []`, as the `bd-knowledge-graph-base` template ships) the block is spliced in after the key's `:`, and the commented example lines that follow stay in the file. Before writing, the step re-parses its output and passes it only when the document has no parse errors, `secondary_repos` and `trackers` are sequences, and every added slug and team is present. On failure it logs the generated text under the `[kg-scope-reconcile]` prefix and throws without writing, so the run fails at this step rather than letting `kg-ingest` run against a scope it was not given. A dry run does the same splice, parse check and write into its own scratch clone and logs `dry-run: added repos=N teams=M to the scratch clone (not pushed)`, so `kg-tracker-data` and `kg-ingest` test the scope a live run would use; `kg-snapshot-push` exits before any commit, so the reconciled manifest is never pushed.

### Tracker-data endpoint

The runner calls `POST /api/runner/kg-tracker-data` once per configured team. The `kg-tracker-data` pipeline step (`src/pipeline/steps/kg-tracker-data.ts`) reads the team list from `sources.yml` in the cloned KG source repo. `kg-scope-reconcile` runs first and writes the mapped teams into that scratch clone, in a dry run as well; a dry run commits and pushes nothing, so the write never leaves the run:

```yaml
trackers:
  - team: AII
    kind: linear
  - team: BDS
    kind: linear
```

For each team the step makes a paginated POST loop:

```
POST /api/runner/kg-tracker-data
Authorization: Bearer <RUN_PROGRESS_TOKEN>
{ "teamKey": "AII", "cursor": "<optional>" }
```

The endpoint validates that `teamKey` is present in the orchestrator's configured mapping set (`getMappings()`) and answers an unmapped team with 404 `{ "error": "unmapped-team" }`. The mapping check runs after the bearer, progress-token, and `phase = kg-refresh` checks (a missing or bad token or the wrong phase stays 403), so only a caller with a valid progress token learns whether a team is mapped. After those checks, the page is read through the `TrackerExport` Restate service (`TrackerExport.page({ team, cursor })`, [ADR 043](adr/043-a-tracker-read-is-one-restate-service-call.md)) rather than by a direct tracker call, so the tracker read, its retry, and its missing-credential answer live in one place. A team's tracker follows its mapping: Linear with the team key, Jira with the mapping's `jql`, keeping the issues whose repo field matches the value the mapping resolves to (`JiraProvider.listIssuesPage`, see [ticketing-providers.md](ticketing-providers.md)). A page that cannot be read answers 503 `{ "error": "tracker-unavailable" | "tracker-failed" | "unavailable" }`: `tracker-unavailable` is an unconfigured tracker or credential, `tracker-failed` is a read that failed every retry, and `unavailable` is Restate itself unreachable or timing out. The admin export `GET /api/kg/tracker-data` loops the same service and ends with the same 503 and code on a non-OK page, so a full export needs Restate up (the local dev harness included). Each issue record carries: `id`, `identifier`, `title`, `description`, `branchName`, `createdAt` (the issue's creation time as UTC ISO-8601, `Date.prototype.toISOString` form, or `null` when the tracker gave no usable date; the filesystem provider leaves it out), `state { name type }`, `labels { nodes { name } }`, `project { name }`, `parent { identifier }`, `comments(first: 100) { nodes { body user { name } createdAt } }`, and `relations { nodes { type relatedIssue { identifier } } }`. The admin export skips `sources.yml` teams that have no mapping and logs them. The step fetches every team in `sources.yml` and has three outcomes for a non-OK answer. A **404** (no orchestrator mapping) is **skipped**: the step logs `[kg-tracker-data] team <key>: skipped (no orchestrator mapping)`; the team is neither failed nor counted. A **401 or 403** (a bad token or a config defect) is a **hard failure**: the step throws `KgTrackerDataFetchError` and the run fails at once. Every other non-OK status (503 included) or a thrown fetch is a **failed team**: the step logs `[kg-tracker-data] team <key>: failed (<status>)`, records it, and continues. A team that answers OK with zero issues is valid data (count 0). The outputs are `fetched` (true only when no team failed) and `failedTeams`. The issues of the teams that succeeded are still combined into `tracker-data.json`. With `fetched: false` and `issue.nt` / `comment.nt` in the cloned snapshot, `kg-snapshot-push` opens the snapshot PR with a warning naming the failed teams and the run is held at the decision gate (cause `tracker-missing`) instead of failing; a dry run completes with warnings (`guardVerdict: "warnings"`, the per-source and part tables, no push, no throw), and a live run holds with Accept blocked when a skipped or failed team has issues in the served snapshot (or its count is unknown: the served `trackerTeam` literals include one that is no `sources.yml` tracker key, as in a snapshot written before KGB-33), and publishes with a warning only when the team has none; a tracker-file shrink with no lost team still holds, with both decisions open (see `docs/kg-architecture.md` § "Decision gate"). Only an OK response with a malformed body, or a 401/403, throws `KgTrackerDataFetchError`. One log line is emitted per team:

```
[kg-tracker-data] team AII: 312 issues
[kg-tracker-data] team BDS: 47 issues
[kg-tracker-data] fetched 359 issues
```

### Callback

Base-mode callbacks include `partCounts`, numeric line counts for every new logical snapshot part (split pieces summed). Both clean and held reports retain these counts; the hold stores the report verbatim.

The runner reports completion to `POST /api/runner/result` with `{ phase: "kg-refresh", outcome: "success"|"failure", snapshotCommit?, snapshotPr?, snapshotBranch?, failureCode?, failureReason? }`. `snapshotPr` and `snapshotBranch` are set when `kg-snapshot-push` pushed the snapshot and opened the refresh PR (AII-593, below). The routing carve-out in `src/runner-callback.ts` (`handleRunnerResult`, the `body.phase === "kg-refresh"` branch, line 724):

```typescript
if (body.phase === "kg-refresh") {
  // verify the result token without consuming it, resolve the triggerId from the KgRepo marker,
  // then forward to KgRefresh.report with the dispatch id as the idempotency key
  ...
  return { status: 200, body: { acknowledged: true } };
}
```

The callback is verify-only: it checks the signature and row but never consumes the token, so a runner retry is safe. A duplicate body is absorbed by Restate; a different body for the same run answers `409 conflicting_report`; Restate unreachable answers `503 kg_refresh_unavailable` and the runner retries; no refresh in flight answers `409 no-refresh-in-flight`. A progress heartbeat from the runner resolves the workflow's `progress` promise the same way. The carve-out returns before the code that resolves the ticketing provider, posts comments, or transitions issue labels. **No tracker writes ever occur for an issueless run.**

**This callback is no longer the normal path.** On Fly Machines and local Docker a refresh now serves its runner as a Restate service (AII-2532): the launch carries the sidecar's identity key, the dispatch result keeps `serve: true`, and the workflow calls `Runner_<dispatchId>.run`. The result is that call's return body, converted by `kgRefreshReportFrom` and taken in under the `report` promise exactly as the callback's body is; the steps arrive at the `step` handler. The callback branch, the `report` and `progress` handlers, and the result/progress tokens stay for GitHub Actions, for a knowledge graph repository that pins its own runner image (which has no served row), and for runs in flight at the deploy. The same body checks apply on both paths — object, phase, outcome, comments, a `reviewFix` marker, and `partCounts` — and a served run's ownership is the call's `Runner_<dispatchId>` name rather than a token claim.

---

## 6. Lifecycle

In base mode, the cancellation commit point precedes `stardog-import`. The saved
steps are `stardog-ready` → `stardog-import` → `stardog-wait` → `stardog-verify` → `baseline`
→ `read-served-stamp`. The last step reads the served stamp for the success record's `stampAfter`;
it is best effort, so a failed read stores `null` and the refresh still passes. The
merge and the four sidecar gates do not run. Every final base-mode outcome runs
`package-cleanup`, removing `<dataRoot>/stardog/` before releasing the lock.
A gate ending `awaiting_decision` preserves the package for the decision run.


The workflow key is the dispatch id (`KgRepo` mints it as the trigger id), so the runner callback addresses `KgRefresh/{dispatchId}` directly from the verified token claims.

The three run tokens (result, progress, publication) are minted inside the workflow's one journaled `dispatch` step, so the mint and the dispatch are one unit and a replay never re-mints for a dispatch that already committed; the tokens never enter the journal; the publication token is bound to the run's repository (the customer KG source repo, or in base mode the picked project) and exchanged for a scoped GitHub token at push time.

### Reserve and dispatch

`trigger_kg_refresh` (the one door; `POST /api/kg/refresh` reaches the same handler through `callToolAsSystem`) runs its synchronous checks and the credential preflight, then calls `KgRepo.trigger`. The object's exclusive handler reads the `inFlight` marker. A set marker answers `refresh-in-progress` (HTTP 409); the marker has no age and no lease clock. Otherwise the object mints a `triggerId`, starts `KgRefresh.run` by one-way send, awaits the invocation id of that send, and stores `{ triggerId, startedAt, invocationId }`. The run invocation holds the lock for its whole life (AII-1297): in the same handler `submit` sends the shared, `ingressPrivate` `KgRepo.watch({ triggerId, invocationId })` (`explicitCancellation: true`, so a cancel of `watch` itself cannot free a live run's lock), which `attach`es to the run invocation, catches every error, and then sends `release({ triggerId })` to its own key. Restate therefore frees the lock however the run ends: a normal end, a Restate kill, or a cancel. `release` also comes from the run's `finally` (the fast release after `persist` and `close-row`); a second `release` for the same trigger id does nothing. A paused run keeps the lock until an operator cancels the invocation in the Restate UI. There is no `extend`. `expire` survives only for a legacy marker with no `invocationId` (from before AII-1297): it clears that marker when the trigger id matches and logs `[KgRepo] expired legacy in-flight marker`; for a marker that has an `invocationId` it does nothing. A suspended `watch` is a non-completed invocation and counts toward the deploy drain. Run, progress and publication tokens are minted inside the journaled `dispatch` step, which checks for an existing run by exact title before each attempt and returns only the run identifiers, so no token is written to the Restate journal. Restate unreachable at the door answers `503 restate-unavailable` rather than hanging, except while a deploy hold is set: `POST /api/kg/refresh` then answers `409 deploy-in-progress`. During a hold `trigger_kg_refresh` is refused by its own handler (`{ status: 409, body: { error: "deploy-in-progress" } }`, no `KgRepo` call); `callTool` has no hold check (AII-2448), so `get_kg_status` and `decide_kg_refresh` answer like every other tool, and the operator can accept or cancel a run held at the decision gate, which lets the deploy drain finish. The Knowledge Graph Pipelines page shows a deploy-in-progress notice, keeps Accept and Cancel enabled, and keeps Refresh graph now disabled.

A scheduled refresh (AII-1432, [ADR 042](adr/042-a-pipeline-schedule-is-a-due-or-fired-state-checked-by-the-poll-loop.md)) is the first pipeline on the `PipelineSchedule` object, key `kg-refresh` (`src/restate/kg-refresh-schedule.ts`). The poll loop calls `checkPipelineSchedules(["kg-refresh"])` once per cycle, only when boot resolved a customer or base run identity, which registers the KG services in both modes. When the day's occurrence is due, `busy` reads `KgRepo.status`; a free lease goes straight to `fire`, which calls `trigger_kg_refresh` as `systemCaller()`, the same door `POST /api/kg/refresh` uses, so the credential preflight is not copied. A 202 is `started`; a 409 `refresh-in-progress` or `deploy-in-progress` is `busy` and the occurrence stays due, because `busy` does not read the deploy hold and the deploy hold arrives as a `busy` fire answer; a 422 `kg-no-projects` (base mode, no project) is also `busy`, so the occurrence stays due; any other status or an `isError` result is `refused`, which counts as fired for that occurrence. A held lease makes the occurrence wait, with one exception: when the holder is the run this schedule started and `KgRefresh.status` shows it at the decision gate, `replace` sends a one-way `cancel` with reason `superseded_by_schedule`, and the next check fires once the lease clears. A manual refresh, a PR-check dry run, or a run past the snapshot merge is never cancelled. At the gate, that reason closes the held snapshot PR with gate `superseded_by_schedule`; every other cancel reason keeps `operator_cancelled`, and the run's failure classification stays `operator_cancelled` either way. A person's Accept wins over the replace (AII-1441): when the `superseded_by_schedule` cancel is recorded after the accept, at the commit point the run ignores it and merges; any other reason still cancels there.

In base mode the schedule is on by default, at 23:30 America/Denver: the first `check` with no stored schedule stores it with its latest occurrence due. With no project, each poll calls `trigger_kg_refresh` once, which answers at its project check without a GitHub call or a run; the first poll after the first project is added starts the first refresh. A first refresh refused for another reason (a failed preflight, say) counts as fired, and the next nightly occurrence retries. A stored schedule is never replaced, so one a person turned off stays off, and a `set` made before the first `check` marks the past occurrence as fired. Customer mode has no default: the schedule is off until someone sets it.

PR-check dry runs (AII-730, AII-977) use the same object: `enqueueDryRun` runs one now or holds it in `pending`, and `release` submits the oldest held head. The verdict of a dry run is not stored: the workflow's `dry-run-report` step sets the commit status and posts its sticky comment on the PR's own head SHA, and nothing is read back. `forgetPr` clears the PR's held head on PR close. `forgetPr` also records the PR in a bounded `closedKeys` list, and `enqueueDryRun` answers `{ closed: true }` for a recorded PR (no state write, no send); the webhook never dry-runs the rail's own `kg-refresh/<stamp>` snapshot PRs (`rail_snapshot_pr`). The webhook has no sha dedup of its own: the delivery id is the `enqueueDryRun` idempotency key, and a held entry for the same PR is replaced. While the Restate registration is not `registered` (or the sidecar is not ready) the webhook does not send to `KgRepo` (AII-1405): `makeKgDryRunEnqueue` logs one line with the key and answers `unavailable`, so a PR push in that window gets no dry run and the next push runs one. There is no admin dry run: `POST /api/kg/refresh` and `trigger_kg_refresh` refuse `dryRun: true` and `acceptNewBaseline: true` with `option-removed` (400 / error), so a dry run always has a report target. Nothing is stored for a dry run without one; the `recordAdminDryRun` and `recordDryRunOutcome` handlers are no-ops kept until 2026-11-13 for dry-run workflows in flight at deploy, and `get_kg_status` has no `lastDryRun`. The `kg_refresh_dry_run_outcomes` settings row is deleted at boot (logged with its entry count).

`KgRefresh.run` then runs, each as a named `ctx.run`: `resolve` (computes the row record, including the one-time backend choice and, in base mode, the one-time project pick), `reserve` (inserts the `dispatch_log` row, §4), `envelope` (builds the `RunConfigV1` from the journaled record; the journaled envelope is the run's configuration record and every dispatch retry reuses it, and it carries no token), `served-triples` (a live base-mode run with no baseline only: counts the triples the target database already serves, leaving out Stardog's own `tag:stardog:` graphs, and adds that number to the envelope the dispatch sends), then per attempt `nonce-N` (container backends only: derives and arms the machine nonce), `dispatch-N` (mints the tokens for the journaled record's project, then dispatches through the sender table, up to three attempts, each preceded by an exact-title lookup), and `record-dispatch-N` (projects the journaled result onto the row). The dispatch uses `returnRunDetails: true`, so the workflow holds the **exact run identity** of the GitHub run; an `unknown` outcome is reconciled by exact run title, never by a second dispatch (§3). A `rejected` outcome ends the run with `dispatch_rejected`.

### The two deadlines and the watch

A **served** refresh (the dispatch result carries `serve: true`) waits differently: after `record-dispatch` it registers the runner's deployment (`startServedRunner`, retrying every five seconds), journals a `runner-started` step that moves the row from `dispatched` to `running`, and then waits on `awaitOwnedRun` for the `cancel` signal, the open call (`callArm`) and the total deadline, with **no status read**. The call ending is the result; a failed call is `dispatch_lost`. A Stop or a Restate cancel during the registration is seen when the registration ends, at the latest at the bootstrap deadline. Every way out that had a runner calls `endServedRunner` once — cancel the open call, stop the machine (the kept Fly machine is stopped, not destroyed), remove the deployment — before `FlyMachineProfile.release`. A GitHub Actions refresh, and a refresh whose dispatch was journaled before this path (no mark) or whose repository image has no served row, keeps the callback and watch described next.

The workflow waits on a race of durable promises and timers: `report`, `cancel`, `progress`, and a tick.

| Deadline | Value | Runs from | Expires as |
|---|---|---|---|
| Bootstrap | 10 min (`KG_REFRESH_BOOTSTRAP_DEADLINE_MS`) | dispatch, until the first `progress` heartbeat | `bootstrap_timeout` |
| Total | 4 h (`KG_REFRESH_TOTAL_DEADLINE_MS`) | dispatch, until the `report` | `timed_out` |

Started evidence moves the workflow from the bootstrap deadline to the total deadline. It comes from either of two sources, whichever comes first: the orchestrator's own status read showing the run started, or the runner's `progress` heartbeat. On GitHub Actions the read shows the run `in_progress` (`queued` does not count); on a Fly machine it shows the machine `started`, and on a local Docker container it shows the container running (`created` and `starting` do not count). See [ADR 034](adr/034-an-owned-run-wait-names-each-signal-and-its-producer.md). Both expiries close the row as `timed_out` and notify with "KG Refresh hit the time limit." (§8). Before it gives up, the wait takes a `report` that is already resolved (and, for the bootstrap deadline, a `progress` that is) over the timeout, and on GitHub Actions a timeout with a known run id cancels that run (`cancel-run`, bounded to three attempts, a failure only logged) so the lock does not open beside a live run. On a Fly machine or a local Docker container a timeout with a known `jobId` (the machine id, or the container id the local Docker sender returns) stops it through `stopMachineRun` (`stop-machine-run`: `destroyMachine`, or `docker rm -f` via `stopLocalContainer`; bounded to three attempts, a failure only logged). With no `jobId` the workflow logs one warning naming the dispatch id and stops nothing; the reaper's 4-hour sweep stays the backstop.

The runner's steps are in the workflow, not a black box. In the status answer (`get_kg_status` and `GET /api/kg/status`), a held run shows its `kg-snapshot-push` step as `held` when the stored status is `failed`; this response-time projection leaves the stored runner record unchanged. The admin page displays the answered status. The kg-refresh runner reports each pipeline step (`clone` through `kg-snapshot-push`), once at `running` and once at the final status; a skipped step reports once. A served runner delivers each step to the workflow's `step` handler with a call (so a step cannot arrive after the result), and the callback path validates the body, redacts it with `redactStepCredentials` (`src/pipeline/step-redaction.ts`), and sends it to the `progress` handler. Both handlers share one recorder, which keeps each as a durable promise named `step:<id>:running` or `step:<id>:ended`. `status().runnerStep` names the last step in pipeline order that has a resolved promise (`KG_REFRESH_RUNNER_STEPS`), so a refresh is no longer a black box between `dispatch` and `report`. A repeated report is left alone, and a report after the run completed is accepted and ignored, with no 409. A `progress` with no body (an old runner image) still resolves the heartbeat. The step promises are evidence only: the wait never awaits them ([ADR 034](adr/034-an-owned-run-wait-names-each-signal-and-its-producer.md)). The row for them lives in the signal table in [docs/restate.md](restate.md), and a test (`src/__tests__/kg-refresh-runner-steps.test.ts`) holds `KG_REFRESH_RUNNER_STEPS` equal to the steps of `pipelines/kg-refresh.yml`.

On the GitHub Actions backend the workflow also **watches the run itself**, by one status read of the exact run each 60 seconds (`KG_REFRESH_WATCH_INTERVAL_MS`, about 240 per 4 h run). Each tick it reads the run's status inside a `watch-N` step, or reconciles the run by title inside a `reconcile-N` step while no run id is known. A run whose status is `completed` with no report in hand ends as `dispatch_lost` and carries the GitHub conclusion in its detail. With a known `jobId` the workflow reads the machine or container each tick too, inside a `watch-N` step through `readMachineRun` (`readBackendRun`, `src/backend-run.ts`). On Fly, `started` is started evidence; `stopped`, `destroyed`, or a 404 is `ended`; `created`, `starting`, a lookup error, or a failed step is `unknown` and the wait continues. On local Docker, `classifyLocalContainer` knows only running or not running, so a running container is `started` and a container that is not running (or `No such container`) is `ended`, with no exit; any other inspect error is `unknown`. `ended` with no report (a `report` already resolved wins) ends the run as `dispatch_lost` within about one interval, and the detail names the newest exit event, for example `machine stopped with no report (exit 137, signal 9, oomKilled)` or `machine stopped with no report (exit 0)`; a signal is reported as the signal, never as an exit code. With no `jobId` there is no status read. No GitHub App event subscription or other customer-side setup is necessary ([ADR 033](adr/033-a-run-signal-uses-a-channel-every-deployment-already-has.md)). No reaper rule and no monitor module exist for this run kind, and no settings-backed state is kept for the watch; the stuck-watchdog and reaper skip kg-refresh rows (below).

### Report

The runner's result callback reaches `KgRefresh.report` (§5, Callback). A served run reaches the same promise without a callback: when its call returns a body of the `kg-refresh` phase that passes the callback's checks, the workflow ends the runner and accepts the converted report with `acceptOwnedRunReport` under the name `report`. The first body resolves the `report` promise; an identical retry answers `duplicate`; a different body answers a conflict (HTTP 409); any report after the run completes is a duplicate or a conflict by the same rule. The workflow then branches:

| Report | Result |
|---|---|
| dry run (PR check only; the admin doors refuse `dryRun`) | `dry-run-report`, then `closed` (row `passed`, `warnings` for a dry run with skipped or failed sources, or `failed`); nothing is merged and the served graph is untouched. A dry run that fails before a report (rejected dispatch, timeout, lost run, cancel, workflow error) still records and posts a failure verdict for its PR, and writes neither the last-refresh record nor the operator notification |
| `KG_SNAPSHOT_STALE` | `no-new-data`, a success outcome |
| failure, or no `snapshotPr` / `snapshotCommit` | `failed`; a reported `snapshotPr` is closed unmerged and its branch deleted |
| success with a snapshot | `merge` (merge commit, never squash), `delete-branch`, then the four rail gates |

### The rail is a saga

After the merge, `fetch`, `stage`, `swap`, and `verify` each run as one `ctx.run`. A gate that fails throws a terminal error carrying the gate name; the workflow runs `revert` as the compensation and ends as `failed` with that gate. If `fetch` finds the served snapshot already current, the run ends as `no-new-data` without staging. Replay resumes at the gate that did not finish, never at one that did, and the workflow's `step` names the gate in flight. Every terminal path of a real refresh runs `persist` (the last-refresh outcome, SQLite), `close-row`, and `outcome` (the notification and the report-issue comment, §8), and ends by sending `release` to `KgRepo`, which clears the marker only when the trigger id matches.

### Cancel

`cancel` resolves the workflow's `cancel` promise and revokes nothing by itself. The admin cancel route cancels the workflow of the clicked row (the row's `dispatchId` is the trigger id) and reads no `KgRepo` marker; a row without a `dispatchId`, or a workflow that is not found, answers `409 no-refresh-in-flight`. The workflow sets `step = cancelling`, asks the backend to cancel the run (`cancel-run`, or `stop-machine-run` on Fly and local Docker, same rules as the timeout), and on GitHub Actions keeps watching until the run concludes; a run that only the reconcile finds is cancelled once when found, and while no run id is known the wait ends at the earlier of the total deadline and the cancel time plus the bootstrap deadline. It holds the marker until then, so a new refresh cannot start beside a run that is still going. The run ends with `conclusion = operator_cancelled`, which suppresses the failure notification.

### Replay and crash recovery

Restate re-delivers an invocation whose attempt died and replays the journal, so a restart mid-run resumes at the step that did not finish instead of dispatching a second runner. No boot-time recovery of a settings-backed stage exists. The one boot step is a one-shot sweep of rows left by the previous owner: if the old stage settings key is present, every in-flight kg-refresh row is closed `timed_out` and the key deleted. The workflow, journal, and idempotency retention is the `restate_retention_days` setting, 14 days by default, read at boot.

The last refresh outcome is persisted under the `kg_refresh_last_refresh` settings key on every terminal outcome of a real refresh (success, no-new-data, failure), never for a dry-run, and survives restarts. When the record carries no stamp (a failure before the rail: timeout, rejected dispatch; or a base-mode success whose `read-served-stamp` step got no stamp), `get_kg_status` reads the serving stamp live (`readServedStamp` over `getServedNamespace()`, in one `ctx.run`; an error, or a read that takes more than 5 seconds (`SERVED_STAMP_READ_TIMEOUT_MS`), gives `null`).

**Token validation survives restarts** because `verifyAndConsumeRunToken` and `verifyRunToken` are DB-only — they read `runner_tokens` rows written at dispatch time.

**SQLite volume must persist across deploys.** An orchestrator that redeploys with a fresh volume loses the `runner_tokens` rows and the last-refresh outcome — token validation returns `reason: "malformed"` (row absent) and `GET /api/kg/status` shows `lastRefresh: null`. The Restate data directory must persist too, or the in-flight marker and every workflow position are lost.

### Status

`GET /api/kg/status` and `get_kg_status` derive `stage` from the marker, the workflow's `step`, and `lastRefresh`; the full table is in [mcp-server.md](mcp-server.md) (`get_kg_status`). In short:

While a runner step is in flight, `status` and `get_kg_status` also show `runnerStep: { id, status }` (and `stage` follows it); after the run ends, `lastRefresh.steps` holds the table of runner steps with status and duration.

| Marker | Workflow `step` | `stage` |
|---|---|---|
| none | — (from `lastRefresh`) | `idle`, `serving`, `reverted`, or `failed` |
| present | `reserve`, `dispatch` | `checking` |
| present | `await-progress`, `cancelling`, `dry-run-report`, `watch-*`, `reconcile-*` | `ingest-running` |
| present | `merge`, `delete-branch` | `snapshot-landed` |
| present | `fetch`, `stage`, `swap`, `verify`, `revert`, and the closing steps | `staging` |

### Stuck-watchdog and reaper carve-outs

`src/stuck-watchdog.ts` (line 276) skips kg-refresh jobs entirely:

```typescript
if (job.phase === "kg-refresh") return;
```

The stuck-watchdog path re-queues issues through the ticketing system. Since there is no tracker issue, that path would corrupt state — the carve-out is required for every issueless run kind. The reaper reads no ticketing system, and keeps a kg-refresh run's kept machine, a durable runner, until its `durable_until` passes (`decideReaperAction`, `src/reaper.ts`); the workflow's deadlines are the only timeout.

### Deploy interlock

`src/in-flight-work.ts`: `getInFlightWork()` calls `getInFlightJobs()`, which returns all `"dispatched"` or `"running"` rows regardless of phase. This means an in-flight kg-refresh job blocks self-deploy the same way an in-flight implementation job does. No special carve-out is needed. The deploy drain also counts the `KgRefresh` invocation itself as non-completed work (ADR 032).

### Operator cancel

`DELETE /api/sessions/:machineId` (`src/admin.ts`, `handleDestroySession`) handles kg-refresh jobs as a special case when `job.phase === "kg-refresh"`:

1. Reads the in-flight `triggerId` from the `KgRepo` marker and calls the workflow's `cancel`; the workflow requests the GitHub cancellation and confirms termination (above). A Fly job also has its machine destroyed, since the workflow has no Fly dependency
2. Stamps `conclusion = "operator_cancelled"` on the DB row with `updateJobStatus(job.id, "failed", "operator_cancelled")` — only after the cancel was accepted, so a `409` or `503` answer leaves the row as it was
3. Sends a single `notifyText` webhook alert (the `"operator_cancelled"` conclusion suppresses the outcome notification, preventing a second alert)

---

## 7. Observability

### Pipelines table (`/admin#pipelines`)

The `dispatch_log` row appears in the admin pipelines table with:
- `phase = "kg-refresh"` (displayed in the Phase column)
- `issueIdentifier = null` (displayed as a blank or "—" in the Issue column)
- When `machine_id` is set: a **Logs** button that fetches from `GET /api/sessions/:machineId/logs`
- When `machine_id` is absent (local Docker, GHA): a **View** link pointing to `pr_url`

### Log proxy (`/api/sessions/:id/logs`)

`GET /api/sessions/:machineId/logs` in `src/admin.ts` proxies the Fly machine's log stream via `fetchMachineLogs()`. The response is displayed in a modal dialog. Logs are available while the machine exists; a 404 from the Fly API returns `{ error: "Logs no longer available" }` with HTTP 404.

### Ingest log (`ai-output/kg-ingest.log`)

The `kg-ingest` step writes every line of the ingest subprocess's stdout and stderr to `ai-output/kg-ingest.log` on both success and failure paths. The file captures the full verbatim output — including progress lines the CLI emits during index building — and is collected alongside `kg-stats.json` in the run's artifact output. A subset of lines is also echoed to the runner's run log with a `[kg-ingest]` prefix: section headers (lines starting with `==`), per-repo counter lines whose first token is one of `commits:`, `prs:`, `pr_error:`, `people:`, `issues:`, or `tracker:`, and any line containing `SKIPPED`. These signal lines are what appear in the GitHub Actions or Fly log stream during a run; the full output (including verbose lines such as individual file paths and index-building progress) is available only in `ai-output/kg-ingest.log`. When the snapshot guard refuses the ingest result, `kg-ingest.log` is the primary artifact for diagnosing the cause.

### `list_in_flight_jobs` MCP tool

`src/mcp.ts`, tool `list_in_flight_jobs` — returns all rows from `getInFlightJobs()` including kg-refresh jobs. A kg-refresh row is distinguishable by `phase: "kg-refresh"` and `issueIdentifier: null`. This is the operator's primary tool for checking whether a refresh is in flight before an operation that the deploy interlock would block. A refresh held at the decision gate closes its row (`completed` / `awaiting_decision`), so it is not listed; it appears in `get_kg_status` and counts as `awaitingDecisionCount` in `get_tenant_health`.

---

## 8. Outcomes

A first live base-mode load into an empty Stardog database, with no failed source and no failed or skipped tracker team, imports without a decision. A database that already holds triples is a different case: with no stored baseline the orchestrator counts what the database serves, and when the count is greater than 0 a live run holds with `cause: "no-baseline"`, because a smaller graph would otherwise replace the loaded one with no comparison. The detail gives the triple count, the part table lets a person check it, and Accept is not blocked. A failed or skipped tracker team holds first with `cause: "tracker-missing"`, naming the teams, and a failed non-tracker source holds with `cause: "source-failed"`; both block Accept, because the graph would publish without that team's issues or with a partial source. When a failed source meets a hold that is already set, the first cause stays and the source's detail is appended, and Accept is still blocked. Only a successful, verified Stardog import records the baseline; refused, cancelled and failed runs never do.

Base-mode snapshot validation runs without embeddings or age-stamp checks, uses the run start time for the report stamp, and never invokes git, pushes, or opens a PR. It receives the last successfully loaded counts from `KgRepo` state in the envelope baseline; with no stored baseline the target database decides, so an empty database publishes unless a tracker team or a source failed, and a database that already holds triples holds as `no-baseline`. A missing baseline part always refuses in base mode, including tracker parts when the tracker fetch failed. A clean or warnings report with no snapshot PR imports the uploaded package into Stardog, waits for completion, verifies the triple count and records the new baseline. In token mode the import clears each data graph first: `stardog-import` reads `kit.yaml` before any request and, after sign-in and before the import POST, sends one `CLEAR SILENT GRAPH <iri>` for each distinct graph named by a `data/[A-Za-z0-9._-]+\.nt` entry, joined with `;`. `data: []` sends no clear, and `ontology.ttl`'s graph is never cleared. Every cleared graph must be an `http://` or `https://` IRI that matches `/^https?:\/\/[^\x00-\x20<>"{}|\\^`]+$/u`; set `namespace:` in `sources.yml` to one, or every import fails before any request. In password mode the import instead sends one `CLEAR SILENT ALL` and then one `PUT` per distinct graph, `ontology.ttl` included; entries that share a graph travel in one request, because a `PUT` replaces the whole graph; `data/cards.nt` loads into `tag:builddown:kg:cards`. See [restate.md](restate.md) § Base refresh Stardog steps. A held report has `snapshotPr: null` and `snapshotPrUrl: null`; acceptance runs the same steps using the held dispatch's package and stored part counts. Cancellation or decision expiry follows the ordinary cancellation path without PR cleanup. Dry runs with no baseline still report part rows with `prev: "missing"`, finish with a clean or warnings verdict, and send no package. A `stardog-import-failed` outcome leaves the baseline unchanged and warns that Stardog has no good graph until a new import passes, when the failure follows an accepted clear, including the import POST and its identifier checks. A clear refused with an HTTP status means nothing changed; a clear that times out or fails in transport may have been applied, because Stardog can apply a clear whose answer is lost.

### Classification

`classifyCompletion()` in `src/completion-classification.ts` handles the `kg-refresh` phase:

| Status | Conclusion | Result |
|--------|-----------|--------|
| `completed` | any | `null` — success, no classification text |
| `completed` | `KG_SNAPSHOT_STALE` | `null` — benign "graph is current" |
| `failed` | `operator_cancelled` | `null` — benign, suppress alert |
| `timed_out` | any | `{ summary: "KG Refresh hit the time limit." }` |
| `failed` | `KG_SNAPSHOT_MISSING` | `{ summary: "KG Refresh failed." }` — snapshot parts or embeddings absent |
| `failed` | `KG_SNAPSHOT_TRACKER_REGRESSION` | `{ summary: "KG Refresh failed." }` — push refused due to content regression (missing tracker data alone no longer refuses: a dry run completes with warnings, a live run holds as `KG_SNAPSHOT_HELD` with cause `tracker-missing` or publishes with a warning when no lost team explains it): a non-tracker snapshot part went missing, or one or more snapshot parts shrank beyond the acceptance thresholds (any part below 50 % of its previous line count, or `issue.nt`/`comment.nt` shrinking at all when the tracker reported a non-zero issue count) |
| `failed` | `KG_TRACKER_DATA_FETCH_FAILED` | `{ summary: "KG Refresh failed." }` — tracker-data endpoint answered OK with a malformed body, or answered 401/403. Any other non-OK answer (404 is skipped) or a thrown fetch is not this code: it fails that team and the run holds at the decision gate |
| `failed` | `exit_<N>` | `{ summary: "KG Refresh failed.", detail: "The runner exited with code N." }` |
| `failed` | other | `{ summary: "KG Refresh failed." }` |

### One notification per outcome

The workflow's `outcome` step calls `handleKgRefreshOutcome()` in `src/index.ts`, which fires at most one webhook notification per terminal outcome via `notifyKgRefreshOutcome()` (`src/notify.ts`). The function is gated on `config.notifyWebhookUrl`; no webhook configured = silent. Provider: `NOTIFY_TYPE` (Slack default, or Teams).

Three outcomes:
- `"success"` → `:white_check_mark: KG Refresh succeeded`
- `"no-new-data"` → `KG Refresh: graph is current — no new data to ingest`
- `"failure"` → `:x: KG Refresh failed` + summary/detail from `classifyCompletion`

The workflow passes the kind and a meta object (`failureCode`, `timedOut`, `dispatchId`) to `onOutcome` explicitly; no text match decides the kind. The `KG_SNAPSHOT_STALE` branch and the rail's `ingest-needed` gate send `"no-new-data"` whatever the runner's `failureReason` says; the two timeout conclusions (`bootstrap_timeout`, `timed_out`) send `"failure"` with `timedOut: true`, which `classifyCompletion` turns into the time-limit summary. Every failure carries its conclusion as `failureCode`. The benign `"no-new-data"` outcome still sends a notification (it is informational). The workflow's cancel path skips `onOutcome` altogether, and `handleKgRefreshOutcome` also returns early on `operator_cancelled`; a dry-run sends no operator notification.

### No retry storm

There is no automatic re-dispatch on failure. A refresh starts when an operator calls `POST /api/kg/refresh` (or `trigger_kg_refresh`) or when a schedule occurrence is due (§ Reserve and dispatch). A failed outcome leaves `stage = "failed"` or `stage = "reverted"` (query via `GET /api/kg/status`). The `"reverted"` stage means the previous overlay is still serving — the sidecar was rolled back and is healthy; the operator can retry immediately. The `"failed"` stage means the local rail never reached a swap point; the previously serving graph is untouched.

### Report-issue posting

On `"failure"` outcomes, if `kgRefreshReportIssue` is configured (DB setting editable at `/admin#settings`), `handleKgRefreshOutcome()` looks that issue key up in every configured tracker (`ProviderRegistry.findByKeyInAnyTracker`) and posts a failure comment to the single tracker that holds it via the orchestrator's own credentials. This is the only tracker write an issueless run kind ever makes — and it uses the orchestrator's credentials, not the runner's. A key found in two trackers is ambiguous: nothing is posted and a warning is logged.

The comment includes the failure code and dispatch ID for correlation.

---

## 9. KG-visible surfaces

The runner pushes the new snapshot to a per-refresh branch `kg-refresh/<stamp>` in the KG source repository (`KG_SOURCE_REPO`) and opens a **refresh PR** against the default branch (title `kg-refresh: snapshot @ <stamp> (<N> quads)`). The PR body is the refresh report: the per-part line-count table (prev, new, delta), quads serialized, issue counts by team, each secondary repo with its branch and commit, ingest warnings (`WARN`/`ERROR` lines from `ai-output/kg-ingest.log`), and the guard verdict. The step reuses the implement pipeline's PR helper (`openOrFindPullRequest` in `src/pipeline/step-utils.ts`); no second PR helper exists (ADR 013).

On a successful report the workflow's `merge` step merges that PR with the **merge** method — never squash or rebase, because it then verifies `snapshotCommit` is reachable on the default branch — deletes the `kg-refresh/<stamp>` branch, and continues with the local rail (fetch, stage, swap, verify). A merge that returns `blocked` or `conflict`, or a callback that carries `snapshotPr` without `snapshotCommit`, ends the refresh as `failed` with the PR named in `lastRefresh.detail`; the default branch is untouched. On a failed report that carries `snapshotPr`, the workflow's `close-snapshot-pr` step posts a comment naming the gate, closes the PR unmerged, and deletes the branch.

The refresh PR is the persistent record of what ran, and the KG ingests PRs, so every refresh becomes searchable. The refresh PR is never picked up by the grouping auto-merge (`src/auto-merge.ts` only considers `ai-implement/feature/*` and `ai-implement/multi-issue/*` bases). The laptop never pushes `snapshot/`: `bd-kg-refresh` triggers the rail, and `bd-mega-kg-refresh` iterates on the ingest locally and PRs manifest changes only.

The designated tracker issue (if configured) receives failure comments; there is no "success" comment posted to it. Success is observable through the KG stamp served by `GET /api/kg/status`.

After the refresh PR is open, `kg-snapshot-push` classifies the run and, for exactly one matching class, posts a second comment on that PR whose first line is the exact marker `# ai-implement-kg-refresh-learnings` — the marker `kg_ingest/cards.py` (in the KG base repo) matches to file a comment as a Learning card, so a stamped refresh becomes searchable as a lesson, not just a diff. The five classes, checked in this order, are: `guard-held` (a soft shrink: the snapshot is pushed and the PR is open, waiting for an operator decision — the comment says so, never that the push was refused), `guard-refused` (the push guard reported a non-clean verdict — structurally unreachable today, since both content-regression guards throw before any push or PR exists; kept for a future guard that reports a verdict instead of throwing), `source-missing` (a secondary repo configured in `sources.yml` has no cloned checkout under `repos/`, or the configured `code_repo` was cloned but its checkout under `code-repo/` has no content — a code-repo clone *failure* aborts the pipeline before this step runs, since `clone-code-repo` throws rather than soft-failing, so only the "came back empty" half of the code-repo case is reachable here), `count-step` (a part's line count moved more than 20% against the served snapshot in either direction — looser than the push guard's 50%-shrink refusal, so it also fires on runs that already cleared that guard), and `ingest-warnings` (`ai-output/kg-ingest.log` has a `WARN` or `ERROR` line). A clean run matches none of these and posts nothing. Reading these comments to decide whether a sanitized note goes to `bd-knowledge-graph-base` is skills-side work (`bd-kg-refresh` Step 8), tracked separately.

---

## 10. Local dev path for kg-refresh

When the runner image contains `/opt/kg-base`, the ingest step runs the image's `kg_ingest/`, `kg_query/`, and `ontology/`. Local edits to those directories in the KG checkout are not run.

The dev harness supports a `--phase kg-refresh` mode that runs the kg-refresh pipeline locally without an orchestrator, without mounted-workspace mode, and without contacting GitHub for the primary clone. It is the fastest way to verify `sources.yml` changes and the snapshot guard locally before dispatching a real run.

**The harness fetches tracker data itself by default (AII-608).** When `--tracker-data` is omitted, `startDevRun` reads `ORCHESTRATOR_URL` plus an admin credential (`ADMIN_ACCESS_CODE`, or a bearer in `AI_IMPLEMENT_ADMIN_TOKEN`) from the operator's env, mints an admin session the way the admin UI does (or uses the bearer directly when `AI_IMPLEMENT_ADMIN_TOKEN` is set), calls `GET /api/kg/tracker-data` with no `team` — the union of every team in scope, deduplicated by issue id — and writes the result to `.dev-runs/<timestamp>/tracker-data.json` before mounting it exactly where a file passed via `--tracker-data` would be mounted. The harness logs which source supplied the data (`file <path>` vs `fetched from <url>/api/kg/tracker-data`). Neither option present (no `--tracker-data` and no usable orchestrator env) fails fast, naming both options.

```bash
npm run dev:run -- \
  --phase kg-refresh \
  --workspace ../knowledge-graph-ai-implement \
  --until clone-secondary-repos
# ORCHESTRATOR_URL and ADMIN_ACCESS_CODE (or AI_IMPLEMENT_ADMIN_TOKEN) must be set in the shell.
```

**`--tracker-data <file>` stays the offline path** and always wins when given, regardless of whether the orchestrator env is also set. `GET /api/kg/tracker-data` with no `team` is what the harness calls above; `?team=<teamKey>` (unchanged single-team behavior, same admin-bearer gate as `GET /api/kg/status`) still exists for producing a one-team file by hand:

```bash
curl -H "Authorization: Bearer <admin>" "http://localhost:8080/api/kg/tracker-data?team=AII" > td.json
npm run dev:run -- \
  --phase kg-refresh \
  --workspace ../knowledge-graph-ai-implement \
  --tracker-data td.json \
  --until clone-secondary-repos
```

An unmapped `team` returns 403; a missing/invalid admin bearer returns 401; an unconfigured tracker (no Linear or Jira credential) returns 503 for either form. A `td.json` produced by hand from a single team is a **partial file relative to the default export** — a partial file trips the snapshot guard the same way a genuinely stale one would (the regression guard cannot tell "this team was never fetched" from "this team lost issues"), so prefer the no-`team` export or the harness's automatic fetch for anything beyond a single-team smoke test.

**What differs from a dispatched run:**

- The KG source checkout is bind-mounted read-only at `/kg-source`. The `clone` step is replaced with `devHarnessKgCloneStep`, which clones from `file:///kg-source` into the container's scratch workspace. The runner entrypoint has already cloned the repo from GitHub into `/workspace` by then (it does so for every non-mounted run); the harness step clears that throwaway clone and replaces it with the `file:///kg-source` clone (AII-600). Uncommitted edits to `sources.yml` therefore take effect immediately.
- The tracker-data file (from either source above) is bind-mounted at `/dev-tracker-data.json`; the `kg-tracker-data` step detects `KG_TRACKER_DATA_FILE` and uses it rather than calling the orchestrator itself.
- The operator's `GH_TOKEN` is injected as `AI_IMPLEMENT_DEP_TOKEN_OVERRIDE`, which forces `dependencyTokenScope` on for the run (the dev harness never encodes it into the `AI_IMPLEMENT_RUN_CONFIG` envelope the way a dispatched run's project mapping does) and swaps in a stub `dependency-auth` step that marks `acquired=true`. The stub authenticates the code and secondary repos exactly the way a dispatched run does: it caches the operator's token at `/tmp/ai-implement-dep-token-<pid>.json` with `expires_at: null` and registers the same `session/git-credential-helper.sh` as the global `https://github.com` credential helper, which `clone-code-repo` and `clone-secondary-repos` rely on since they clone bare `https://github.com/...` URLs with no token embedded. `devHarnessKgCloneStep` only overrides the primary workspace clone (`file:///kg-source`); calls carrying `targetDir` or `targets` (the code-repo and secondary-repo clones) delegate straight through to the real `cloneStep`. If the token lacks `contents: read` on a secondary repo, the clone fails with a 404/403 — exactly the parity check the harness is designed to surface. `expires_at: null` is deliberate: the credential helper's refresh branch is a no-op without a callback URL and progress token, both absent locally, so there is nothing to refresh against.
- A skipped step now logs `[runner] skipping <id>: <reason>` — useful here since a misconfigured `sources.yml` or a token that never got registered shows up as a specific line instead of quietly producing no output.
- `kg-snapshot-push` runs in dry-run mode (`AI_IMPLEMENT_KG_DRY_RUN=true`). Guards and validation run in full; the refresh report (the same markdown that becomes the refresh PR body on a real run) is printed to the log; no commit, push, branch or PR happens.

**`--until` and `--shell`** both work for this phase. The shell opens in `/workspace` (the scratch clone); `git remote -v` shows `file:///kg-source`.

**Artifacts** land in `.dev-runs/<timestamp>/` as usual: `run.log`, `changes.diff`, `diffstat.txt`, `telemetry.json`.

Full reference: `CLAUDE.md` § "kg-refresh phase" and `docs/pipeline-architecture.md` § "kg-refresh phase".

---

## 11. How to add a new issueless run kind

**Prefer a parameter of an existing file over a new file next to it. A new template, resolver, or lifecycle branch for a run kind is a finding in review.** See the [kg-refresh retrospective](kg-architecture.md#retrospective-the-dispatched-refresh-2026-09-03--09-06) for the concrete example.

A checklist for implementing a second run kind from scratch, without reading AII-493–521.

**Start a new run kind as a served runner.** On Fly Machines and local Docker, launch the runner as a Restate service (`serve`) and call it: one row in `RUNNER_PIPELINES` (`src/runner-service.ts`) maps the phase to the pipeline, the workflow service, the events it receives, and how a step is delivered; the launch carries `serve: { identityKey }`; and the workflow uses the three shared functions — `startServedRunner`, `awaitOwnedRun` with `callArm`, and `endServedRunner` (`src/restate/owned-run-lifecycle.ts`, `owned-run-wait.ts`). Register the kind in the served-runner contract (`src/__tests__/restate/served-runner-contract.ts`) with no pending scenario. GitHub Actions — with its run tokens and its callback branch — is only for a run kind that must run there (for example, a kind whose repository pins an image with no served row). A pipeline step never blocks the Node process for longer than a few seconds: Restate calls the runner in that process and closes the call of a runner that does not answer, so a step starts a slow command asynchronously (`runGit` in `src/pipeline/git-run.ts` for git), never with `spawnSync`; see [the step contract](pipeline-architecture.md#the-step-contract). Step delivery is a second fact: a run kind that builds its table of steps from the result uses `stepDelivery: "call"` (the `kg-refresh` row in `RUNNER_PIPELINES`), so a step cannot arrive after the result.

**1. Pick a synthetic `issueId` string constant**
Choose a stable string (e.g. `"maintenance-run"`) that will appear in every `dispatch_log` row and every runner token for this kind. It must be unique across all run kinds.

**2. Extend the `runnerPhase` and token `phase` unions**
- `RunConfigV1.runnerPhase` (`src/run-config.ts`): add the new phase string to the union
- `RunTokenClaims.phase` (`src/runner-tokens.ts`): add it to the union

Compile-time guards will surface every switch statement that needs a new case.

**3. Build a `RunConfigV1` with no issue-keyed fields**
Do not include `prNumber`, `baseBranch`, `branchPrefix`, `profiles`, `planningContext`, or `groupingParent`. Include only `v`, `issue` (with the synthetic id/identifier), `runnerPhase`, and whatever data the runner needs via the envelope.

**4. Mint the required run token(s)**
Always mint a result token (`audience: "result"`, `mappingTeamKey: ""`) and set `ttlSeconds` to the TTL you will enforce. A kg-refresh run also mints a `publication` token bound to the run's repository — the customer KG source repo, or in base mode the picked project (§6); a run kind with no repository to publish to does not mint one.

If your run kind needs to call any orchestrator vending endpoint — analogous to `POST /api/runner/kg-tracker-data` — those endpoints verify `audience = "progress"`. You must also mint a progress token and pass it as `RUN_PROGRESS_TOKEN` in `extraEnv` when building the machine config:

```typescript
const { token: progressToken } = mintRunToken({
  issueId: "<your-constant>",
  mappingTeamKey: "",
  phase: "<your-phase>",
  audience: "progress",
  ttlSeconds: <your-ttl>,
  secret: runnerTokenSecret,
});
// Include in extraEnv:
extraEnv.RUN_PROGRESS_TOKEN = progressToken;
```

Without the progress token, vending endpoints return 403 and dependent pipeline steps skip silently — the same degraded state kg-refresh exhibited before AII-544 was fixed.

**5. Write a dispatch function with the backends you need**
Follows the pattern of `createKgRefreshDispatch` in `src/restate/kg-refresh-production.ts`. Call `resolveExecutionPath(getRunnerMode().mode, <defaultMode>)` to select the backend. Choose `<defaultMode>` based on what is "universally available" for the run kind (`"github-actions"` is the safest default). Passes `AI_IMPLEMENT_RUN_CONFIG` (the base64-encoded `RunConfigV1`) in `extraEnv` for Fly/local. For GHA, passes `run_config` + `run_token` as workflow_dispatch inputs. Returns `{ machineId?, machineNonce?, logsUrl?, workflowRunId? }` — `machineNonce` is present only for Fly/local, `workflowRunId` only for GHA. A Fly or local Docker launch also passes `serve: { identityKey }` (the Restate sidecar's identity key) and returns `serve: true`; the workflow journals that mark and calls the runner instead of polling. A GitHub Actions launch never serves, so it returns no mark.

If a GHA backend is needed, dispatch to `claude-implement.yml` with `runnerPhase: "<your-phase>"` and `runnerCallbackUrl` inside `run_config`, and `job_timeout_minutes` set to your TTL ceiling. `claude-implement.yml` is auto-synced by workflow sync, so no manual copy step is required. Add a case arm in `session/entrypoint.sh` to route the new phase to your runner entry point.

**6. Record a `dispatch_log` row**
Call `appendLog()` from `src/log.ts` with:
- `issueId: "<your-constant>"`
- `phase: "<your-phase>"`
- `issueIdentifier`: omit (defaults to null)
- `teamKey`: omit
- `repo`: omit
- `machineNonce`, `machineId`, `executionMode`, `logsUrl` from the dispatch result

If you have a `logsUrl`, call `updateJobPrUrl(jobId, logsUrl)` immediately after (the `pr_url` column doubles as the logs link for issue-less rows).

**7. Add a callback routing carve-out only for GitHub Actions**
A served run does not report with a callback: its result is the return value of the `run` call, and its steps arrive at the workflow's `step` handler (delivered with a call, so a step cannot arrive after the result). Only a GitHub Actions run — and a Fly launch whose repository image has no served row — reports through `POST /api/runner/result`. For that path, in `src/runner-callback.ts`, add an `if (body.phase === "<your-phase>")` guard before the `resolveProvider` call. Verify the token without consuming it, forward to your workflow's `report` handler with the dispatch id as idempotency key, and `return` early. Never let an issueless callback reach the tracker-write path. The same body checks apply on both paths: a served workflow converts the call's result with the callback's own conversion and refuses the shapes the callback refuses.

**8. Carve out the stuck watchdog**
In `src/stuck-watchdog.ts` (kg-refresh's own carve-out is at line 276), add:
```typescript
if (job.phase === "<your-phase>") return;
```
before any logic that re-queues through the ticketing system.

**9. Handle `getInFlightJobs()` null tolerance**
`getInFlightJobs()` (and its caller `getInFlightWork()`) already query without a phase filter, so your job row will appear in deploy-interlock checks and the `list_in_flight_jobs` MCP tool automatically. No changes needed — just know that `issueIdentifier` will be `null` in the MCP output.

**10. Define a workflow and a coordinator object**
In `src/restate/<kind>-workflow.ts` and `src/restate/<kind>-<resource>.ts`, build the workflow (reserve, dispatch with exact run identity, bootstrap and total deadlines, the served call or the watch, `report`, `cancel`) and the coordinator object that holds the in-flight marker, following `src/restate/kg-refresh-workflow.ts` and `src/restate/kg-repo.ts`. A served kind registers with `explicitCancellation`, takes the journaled `serve` mark from the dispatch result, and branches: after `record-dispatch`, `startServedRunner` (registration retries every five seconds), a journaled `runner-started` step that moves the row from `dispatched` to `running`, then `awaitOwnedRun` with the open `callArm`, the `cancel` signal and the total deadline — with no status read. Every exit that had a runner calls `endServedRunner` once, before `FlyMachineProfile.release`; its stop is the kept machine's stop (a Fly machine is stopped, never destroyed). A usable result is converted exactly as the callback converts it, then taken in with `acceptOwnedRunReport`. A GitHub Actions run keeps the callback and status-watch path. Compose the kind in `src/restate/<kind>-production.ts` and register it in `src/index.ts`, supplying the served readers (`servedRunnerReaders`), `removeDeployment`, the result conversion and the row-start writer. Add no reaper sweep and no monitor: the deadlines and the call are the workflow's. Full pattern: [restate.md](restate.md) § "Writing a workflow for a run kind".

**11. Add a completion classification case**
In `src/completion-classification.ts`, add phase-specific handling in `classifyCompletion()`. Map your benign non-failure conclusions to `null` to suppress alerts.

**12. Add a notify function**
In `src/notify.ts`, add a `notifyYourKindOutcome()` export following the shape of `notifyKgRefreshOutcome()` (Slack + Teams implementations, typed payload interface). Call it from your outcome handler in `src/index.ts`.

**13. Wire the operator cancel** — include the GHA cancellation branch as the kg-refresh handler does, even when the run kind is Fly-only today
In `src/admin.ts` `handleDestroySession()`, add a `job.phase === "<your-phase>"` branch that sends the workflow's `cancel` and returns its answer (AII-1364): a 200 means the stop was requested, a 409 passes through. Only a row no workflow will close (an unknown dispatch) is stamped `operator_cancelled`, and only while it is still open (AII-1406). The route sends a single notification.

**14. Wire the trigger door and the status**
Add one tool handler on `orchestratorTools` that runs the synchronous checks inside `ctx.run` and calls the coordinator object, and route the REST endpoint to it through `callToolAsSystem`. Derive the status from the object's marker and the workflow's `step`; persist only the last outcome in SQLite. Gate dispatch on the object's marker and `deployHeld() === false`. Nothing is persisted to the `settings` table to recover a stage.

---

## 12. Where each part lives

| Concern | File |
|---------|------|
| Coordinator object (the lock) | `src/restate/kg-repo.ts` (`createKgRepo`) |
| Workflow (reserve, dispatch, deadlines, watch, report, cancel, rail saga) | `src/restate/kg-refresh-workflow.ts` (`createKgRefreshWorkflow`) |
| Production composition, dispatch wrapper, ingress client | `src/restate/kg-refresh-production.ts` |
| Trigger door and `get_kg_status` | `src/restate/tools.ts` (`triggerKgRefreshTool`, `getKgStatusTool`) |
| Rail gates and revert | `src/kg-refresh-rail.ts` |
| Credential preflight | `src/kg-refresh.ts` (`runKgRefreshPreflight`) |
| RunConfigV1 envelope | `src/run-config.ts` |
| Runner token mint/verify | `src/runner-tokens.ts` |
| dispatch_log row (schema, write, query) | `src/log.ts` (`appendLog`, `getInFlightJobs`) |
| Callback routing carve-out | `src/runner-callback.ts` (`handleRunnerResult`, line 724; progress heartbeat at line 1268) |
| Scope endpoint | `src/index.ts` (`/api/runner/kg-scope` handler), `src/runner-callback.ts` (`handleKgScopeRequest`) |
| Scope reconcile pipeline step | `src/pipeline/steps/kg-scope-reconcile.ts` |
| Tracker-data endpoint | `src/index.ts` (`/api/runner/kg-tracker-data` handler) |
| Tracker-data pipeline step | `src/pipeline/steps/kg-tracker-data.ts` |
| Secondary repo clone step | `src/pipeline/steps/clone.ts` (targets input) |
| Ingest pipeline step | `src/pipeline/steps/kg-ingest.ts` |
| KG refresh pipeline definition | `pipelines/kg-refresh.yml` |
| Fly / local Docker / GHA senders | `src/restate/kg-refresh-senders.ts` (`createKgRefreshSenders`), called from `createKgRefreshDispatch` |
| Outcome handler (notify + report issue) | `src/index.ts` (`handleKgRefreshOutcome`) |
| Outcome notification | `src/notify.ts` (`notifyKgRefreshOutcome`) |
| Completion classification | `src/completion-classification.ts` |
| Stuck-watchdog carve-out | `src/stuck-watchdog.ts` (line 276) |
| Reaper's durable-runner rule | `decideReaperAction` (`src/reaper.ts`) |
| Deploy interlock | `src/in-flight-work.ts` (`getInFlightWork`) |
| Operator cancel | `src/admin.ts` (`handleDestroySession`, kg-refresh branch), `src/index.ts` (`makeKgRefreshAdminDeps`) |
| Admin log proxy | `src/admin.ts` (`GET /api/sessions/:id/logs`) |
| Pipelines UI (Logs button) | `src/admin-ui/pages/pipelines.ts` |
| Report-issue setting | `src/orchestrator-settings.ts` (`kgRefreshReportIssue`) |
| Last-refresh persistence | `src/kg-refresh.ts` (`defaultPersistLastRefresh`, `defaultLoadLastRefresh`) |
