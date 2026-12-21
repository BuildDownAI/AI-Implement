# Execution backends

How a run reaches a runner. Three backends (GitHub Actions, Fly Machines, local Docker) and six run kinds each have their own launch path. This page names every path, says what a launch must carry, and points at the test that compares the paths with each other.

A value that one backend path forgets has caused most GitHub Actions incidents (AII-1273, AII-1280, AII-1282, AII-176, AII-551). The launch parity test (below) is the guard.

## The launch paths

Every cell is a real entry point. The test drives it with fakes at the outermost call.

| Run kind | github-actions | fly-machines | local-docker |
|---|---|---|---|
| implementation | `ImplementationRun` (`src/restate/implementation-run-production.ts`) invokes `prepareImplementationLaunch` and `launchImplementationRun` (`src/implementation-launch.ts`) | `ImplementationRun` invokes `launchImplementationFlySession` (`src/implementation-launch.ts`) | `ImplementationRun` invokes `launchImplementationLocalSession` (`src/implementation-launch.ts`) |
| gap-fill (`/ai-implement` comment) | `prepareGhaGapfillLaunch` → `dispatchGhaGapfill` (`src/gapfill-launch.ts`) | `dispatchFlyGapfill` (`src/gapfill-launch.ts`) | same function, local branch, through `dispatchLocalGapfill` (`src/local-gapfill.ts`) |
| planning | `dispatchPlanning` (`src/index.ts`) submits `PlanningRun` regardless of lifecycle; `src/restate/planning-run-production.ts` invokes `preparePlanningLaunch` and `launchPlanningRun` (`src/planning-launch.ts`) under the workflow-owned reservation | `dispatchPlanning` then `launchPlanningSession` (`src/planning-launch.ts`) | same as Fly |
| review-fix attempt (Restate pilot) | `ReviewFixAttempt` (`src/restate/review-fix-attempt.ts`) dispatches through `GithubReviewFixWorker.launch` (`src/review-fix-worker.ts`); callback tokens from `callbackInputs` (`src/restate/review-fix-production.ts`) | `ReviewFixAttempt` through `ContainerReviewFixWorker.launch` via `dispatchFlyGapfill` | `ReviewFixAttempt` through `ContainerReviewFixWorker.launch` via `dispatchLocalGapfill` |
| kg-refresh | `createKgRefreshSenders(...)["github-actions"]` (`src/restate/kg-refresh-senders.ts`) | `["fly-machines"]`, through `launchKeptMachine` (`src/restate/kg-refresh-production.ts`) | `["local-docker"]` |

Fly and local planning launches share `dispatchSession` (`src/index.ts`), which owns admission and mints the run tokens with `mintLaunchTokens`. Implementation launches are composed by `ImplementationRun`, whose workflow owns admission.

## What a launch carries

### The envelope

The `RunConfigV1` envelope ([workflow-envelope.md](workflow-envelope.md)) rides in `run_config` on GitHub Actions and in `AI_IMPLEMENT_RUN_CONFIG` on Fly and local. Every launch path except kg-refresh builds it with `buildRunConfig` (`src/run-config.ts`): `buildEnvelopeDispatchInputs` (`src/github.ts`), `buildImplRunConfig` (a thin wrapper for Fly and local implementation), the Fly gap-fill branch, the planning session launch, and `buildLaunchInputs` in the review-fix worker. kg-refresh uses `buildKgRefreshRunConfig`. The field rules live in `buildRunConfig`, so a field is set the same way on every backend.

### Run tokens

A run carries up to three tokens: result (`run_token` / `RUN_TOKEN`), progress (`run_progress_token` / `RUN_PROGRESS_TOKEN`) and publication (`run_publication_token` / `RUN_PUBLICATION_TOKEN`). Today's facts:

- Implementation: every backend gets result, progress and publication, minted by `mintLaunchTokens` (`src/runner-tokens.ts`). On GitHub Actions the publication token is sent only when the target workflow supports `run_publication_token`.
- Gap-fill: every backend gets all three, minted once by `mintLaunchTokens` (phase `gap-analysis`). Fly and local send them through the carriers; GitHub Actions sends the publication token only when the target workflow supports `run_publication_token`.
- Planning gets result and progress on every backend, minted by `mintLaunchTokens`. It never pushes, and the vending route refuses a planning publication token (`src/publication-token-vending.ts`).
- Review-fix attempt (all backends) gets all three from its own attempt-scoped mint (`mintPreparedReviewFixToken`, claims carry an `attemptId`).
- kg-refresh: every backend gets all three from `mintLaunchTokens`, minted inside the `dispatch-N` step and kept in a closure, so no token enters the journal.
- On Fly and local runs the runner prefers the machine nonce for its GitHub token (`src/runner-token.ts`), so the publication token on a Fly or local run is carried but unused until AII-1365. Fly and local runs push with the nonce.

**The rule: the run kind sets the token set, and the backend never does.** `LAUNCH_TOKEN_AUDIENCES` in `src/runner-tokens.ts` is the table, and `mintLaunchTokens` mints a launch's tokens from it after it deletes the unconsumed rows of the dispatch id, so a retried launch step can mint again. A consumed row is kept. Implementation, gap-fill, review-fix and kg-refresh runs carry result, progress and publication. Planning carries result and progress. Every dispatch-scoped mint goes through `mintLaunchTokens`; `mintRunToken` is called only inside `src/runner-tokens.ts`. Each Restate workflow that launches a runner (PlanningRun, KgRefresh, ReviewFixAttempt) has a test that reads the journal while the launch entry still exists and finds no token string in it.

### The runner image

When the image is fixed: every path uses a moving tag, and in-flight runs keep their image. For the time on each backend and how to confirm it, see [runner-images.md § When a change reaches a run](runner-images.md#when-a-change-reaches-a-run).

The local image is the operator's `LOCAL_RUNNER_IMAGE` (`config.localRunnerImage`, `src/index.ts`). No repository input reaches it, so local Docker has no image check. GitHub Actions and Fly launches are checked against the built-in prefixes plus the Settings row before the launch call ([runner-images.md § Allowlisting](runner-images.md#allowlisting)). The kept Fly machine re-resolves its image at every claim and sends it with the claim's Fly update, except where the update is skipped (already `started` for the same dispatch, or adopting a machine an earlier step attempt created; the image was checked at that earlier attempt) (`launchKeptMachine`, `src/restate/kg-refresh-production.ts`: `updateMachine`, then `startMachine`), and the kg-refresh Fly sender (`src/restate/kg-refresh-senders.ts`) resolves and checks the image on every dispatch, before `launchKeptMachine`, so the check covers both the create and the claim.

## Launch parity test

`src/__tests__/launch-contract-parity.test.ts` checks that every launch path builds its envelope with `buildRunConfig` (kg-refresh: `buildKgRefreshRunConfig`) and runs one cell for each row and column of the table above. Each cell calls the real launch path with fakes at the outermost call and captures the launch payload: the `inputs` given to `postWorkflowDispatch` or `dispatchWorkflow` on GitHub Actions, the machine config given to `createMachine` on Fly, and the input given to `startLocalRunnerContainer` on local Docker. No cell makes a network call: the global `fetch` is a fake that records any call the test did not plan, and the test fails on one.

Every cell runs three checks:

| Check | Passes when |
|---|---|
| `envelope:<key>` | The decoded envelope has the same value for `<key>` as the GitHub Actions cell of the same run kind. The review-fix GitHub Actions cell is compared with the gap-fill cell except `issue`, `commentInstruction` and `reviewFix`; its Fly/local peers compare against that attempt cell except `issue` and `reviewFix`. |
| `token:<audience>` | The set of tokens that reach the carrier as non-empty strings equals the set the run kind expects. |
| `image` | With `.ai-implement/image.yml` naming an image that is not allowed, the path makes no launch call. Local Docker cells are out of scope. |

### The known-gaps rule

Today's gaps are data. `KNOWN_GAPS` in the test lists one row for each check that fails today, with the run kind and the backend. For each cell, the set of failing checks must equal the set of rows for that cell. A check that fails and has no row fails the test. A row whose check passes fails the test too, so the list cannot go stale.

A change that closes a gap deletes its rows in the same pull request. Do not add a row to make a new failure pass: the failure is the bug.

Cells that are not run are listed in the test as data, each with its reason, and a test checks that every run kind and backend pair is a cell or is listed.

## Ephemeral full access for Codex implementation (AII-1437)

Configured Codex implementation defaults to the pinned CLI's `--dangerously-bypass-approvals-and-sandbox` on eligible ephemeral GitHub-hosted Actions jobs. The default applies to fresh exec, token-expiry resume, initial implementation, manual gap-fill and automatic review-fix (including Restate). No per-project Extra Env flag is required. Planning and review retain their restricted transports. The runner also accepts an explicitly supplied Fly policy; this contract grants nothing by itself, and Fly launch decisions are handled separately (AII-2020). Local and unconfigured runs retain their existing behavior. This is an explicit product policy, never an error-triggered fallback.

| Piece | Where |
|---|---|
| Eligibility | The frozen implementation stage selects Codex on a managed GHA launch. The v2 implementation workflow validates GitHub's actual [`runner.environment`](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#runner-context) equals `github-hosted` before projecting a full-access policy. Self-hosted, missing and unknown runner classes are refused before model execution, including jobs retargeted through `AI_IMPLEMENT_RUNNER_LABEL`. |
| Legacy opt-in | Existing `AI_IMPLEMENT_EPHEMERAL_FULL_ACCESS=ephemeral-runner-asserted-v1` mapping entries remain accepted for compatibility, but are unnecessary and do not authorize self-hosted execution. No DB migration or mapping rewrite. |
| Transport | `credentials.executionPolicy` in the protected envelope (`{version: 1, implementationSandbox: "ephemeral-full-access", dispatchId, projectKey, backend: "gha" | "fly", ephemeralRunnerAsserted: true}`), built by `ghaManagedCredentials` only when an implementation-phase writer supplies its marker and the frozen snapshot selects Codex. Planning omits the marker. For GHA, `validateRunCredentials` requires identity agreement with `modelAuthContext`. For Fly it requires a sealed Fly `modelAuthGrant` with the same dispatch and no `modelAuthContext`; after opening the grant, the runner compares the policy dispatch and project to the trusted env context. Plain grants and cross-backend envelopes are rejected; only the trusted encoder emits it. Generic encoding, decoding and diagnostics drop it. |
| Capability | The workflow header `# ai-implement-capability: github-hosted-execution-policy-v2` (canonical implementation workflow and mirror) proves support for the hosted-job gate. The old `ephemeral-execution-policy-v1` marker is insufficient. Policy dispatches fail closed with re-sync guidance until the target workflow is updated; planning lacks the capability and rejects the policy. |
| Launch variable | The bootstrap `jq` validates the policy (same dispatch and project as the model-auth context) and exports `AI_IMPLEMENT_EXECUTION_POLICY=v1:ephemeral-full-access:gha:<dispatchId>:<projectKey>` to the Run step only. `prepareConfiguredRun` requires that value, the envelope policy and the trusted grant context to agree on a GHA grant; a present but mismatched variable rejects the run (`execution_policy_invalid`), and so does a blank or absent variable beside an envelope policy (a broken handoff never downgrades to the sandbox the operator replaced). Only the absence of both the policy and the variable keeps the default sandbox. `GITHUB_ACTIONS`, `.ai-implement/config.yml`, the generic `run_config`, a diagnostic `stage` string and any ambient flag are never consulted. The name is in `PROTECTED_BOOTSTRAP_KEYS`, so hook and model children never see it. |
| Executor | An exhaustive switch on the effective implementation agent maps Codex to the decision and leaves Claude unchanged (it has no inner OS sandbox). `createStageExecutor({ implementationFullAccess })` passes a typed `CodexExecutorOptions.implementationFullAccess` to the `exec` executor only. `CodexExecutor.sandboxArgs` / `resumeSandboxArgs` emit the flag for `agentStage === "implementation"` and nothing else (including the implementation fix passes in the same job). Planning (app-server) and review keep their restrictions. The argv derives from the constructor-held option, so no retry, resume or config rejection can widen or narrow it; a rejected flag surfaces `CODEX_CONFIG_REJECTED`. |
| Admission | Before any auth checkout or spawn, `checkFullAccessAdmission` (`src/pipeline/full-access-admission.ts`) refuses (`CODEX_FULL_ACCESS_REFUSED`) when the model user is root (or the uid is unknown), or can read or write the host Docker socket (`/var/run/docker.sock`, `/run/docker.sock`). The socket merely existing is normal in a GHA container job. Only five fixed booleans (`nonRoot`, `socketPresent`, `socketReadable`, `socketWritable`, `admitted`) are reported, logged on admission as well as on refusal, so the first controlled run leaves inspectable evidence. |
| Fly / local | `buildSessionMachineConfig` and `buildLocalRunnerEnv` throw on the opt-in or launch variable. A Fly policy uses only the sealed envelope and trusted env context; any `AI_IMPLEMENT_EXECUTION_POLICY` value beside it, including empty or whitespace, rejects with `execution_policy_invalid`. No second launch projection is used because the orchestrator writes the envelope and env to the same machine. Local policies remain unsupported. |

**Docker socket.** GitHub mounts the host `/var/run/docker.sock` into `container:` jobs. The runner image runs as non-root `coder`; whether `coder` has group access depends on the hosted runner, which this repository cannot prove by inspection. The template does not add privileges (no `chmod`, `sudo` or `--group-add`); the admission check is the control, and the first controlled run records its booleans. If `coder` can reach the socket the run is refused rather than the socket being removed.

**Init requirement.** The implementation job's `container.options` is `--init` (Docker's built-in init; GitHub forwards create flags other than network and entrypoint). Without a reaper as PID 1 the outer container keeps an orphaned grandchild as a zombie, and the executor's unchanged process-group stop check correctly throws `CODEX_RECOVERY_REQUIRED` (`child_not_terminated`). Offline native proof with the actual compiled `CodexExecutor`, Codex 0.159.2 and a synthetic Responses provider (network none, cap-drop ALL, no-new-privileges, read-only root): without `--init` one zombie remained and recovery was required; with `--init` the executor exited 0 with the exact file edit, and termination was confirmed. The earlier GHA TEST-3 run created its container with `--entrypoint tail` and no `--init`, matching the failing configuration; this is offline evidence, not a new live GHA failure. The termination guard is not relaxed.

**Credentials.** The model child gets only the `ModelAuthClient` allowlisted env (selected credential plus exact-name context keys), so the publication token, `GITHUB_TOKEN`/`GH_TOKEN`, callback tokens, the run envelope, `AI_IMPLEMENT_MODEL_AUTH_*`, `AI_IMPLEMENT_EXECUTION_POLICY` and forwarded hook secrets are not inherited (canary tests in `codex-ephemeral-policy.test.ts`). `suspendOriginWriteCredential` strips the tokenized `origin` URL while the child runs; repository publication stays in pipeline steps.

**Residual risk.** Full access trusts all code that runs inside this disposable job. Env filtering is not an isolation boundary: the model runs as the same UID as the runner, so it can read any file or process state that UID can read (including the run's Git and credential files on disk and other processes' environments) and can reach the network. Credentials available to the job can be exposed to it. On Fly the machine holds `AI_IMPLEMENT_MODEL_AUTH_PROTECTION_KEY` and the project's own team secrets, all readable by the runner UID. Claude already has the same exposure. Full access therefore trusts that code with these secrets; ephemeral compute does not remove this risk. The default does not apply to self-hosted runners. Keep auto-merge off for the controlled TEST validation.

**Rollout.** Sandbox/security changes require explicit operator review before merge. Merge this runner support independently into `testing` and confirm `.github/workflows/build-runner.yml` publishes the `next` runner image before AII-2020 merges: an older runner rejects a Fly policy. This change does not enable Fly publication decisions itself.

**Proof levels.** Unit and composition tests (`codex-executor.test.ts`, `codex-ephemeral-policy.test.ts`, `full-access-admission.test.ts`) use the real `createStageExecutor` → `CodexExecutor` → `ModelAuthClient` with only the `codex` child process faked. The native check (pinned Codex 0.159.2 against the synthetic local provider in a disposable workspace, no account) is not a live smoke: with the flag the implementation edit applied; with the default sandbox in that container it did not. A live GHA smoke is a separate step.

## Per-job compute accounting

Each `dispatch_log` row saves what billing needs when the job runs, because the mapping can change afterwards: `tracker_kind`, `issue_url`, the requested guest (`machine_cpu_kind`, `machine_cpus`, `machine_memory_mb`, read from the built Fly config), and `compute_started_at` / `compute_stopped_at` (epoch ms). Fly and local Docker stamp the start at launch and the stop when `destroyMachineRecorded`, `stopBackendRun` with `keep`, or the local remove path runs; the first stop wins, and a 404 falls back to `completed_at`. A durable-runner `destroyMachineRecorded` does not stamp a stop. GitHub Actions rows take `run_started_at` / `updated_at` from `getWorkflowRunStatus` once the run is `completed` and leave the machine size null. Issueless kg-refresh rows have no tracker kind or issue URL. Old rows keep nulls; nothing is backfilled.

`ContainerReviewFixWorker` wraps the existing Fly/local gap-fill launch helpers for
review-fix attempts. It creates a fresh execution named `review-fix-<48 hex characters of SHA-256(attemptId)>`
(never a kept Fly machine), mints prepared callback tokens inside launch, and
records the nonce and existing admission generation in a gap-analysis row without
a PR URL. Reconciliation prefers that row's execution ID, otherwise requiring one
exact name match. Local inspection requires Docker status `exited` and
`running: false` before interpreting an exit code; other observed states retain
attempt occupancy. A missing container reports failure. Successful exits read the
current PR head.

Managed projects are admitted on these backends too; the old GitHub Actions-only
rejection is gone. `decideAdmission` resolves the backend from the runner mode and
the mapping, then for a Fly or local path defers while a backend prerequisite is
missing: an ephemeral execution-policy variable in Extra Env, `provider=bedrock`,
the Fly sessions app or token, `LOCAL_RUNNER_IMAGE`, the callback URL and secret,
a mismatched installation, or a PR that is not open. With those satisfied an
unmanaged project is admitted, and a managed one goes to the read-only
`managedReadiness` check: `ready` admits; the uncertain codes
(`delivery_unreadable`, `credential_unavailable`, `session_unavailable`,
`resolution_unavailable`) defer with the queue still pending; every other
not-ready code, and a `legacy` stage configuration, is a `configuration_error`
that fails the queue row.

`ReviewFixWorker` routes plans and execution identities by backend and reads the
persisted attempt backend for reconciliation. Production composes all three
workers; `selectedEntry` only selects the active (unpaused) mapping. Backend
selection and managed admission belong to `decideAdmission` and
`managedReadiness`, so a managed Fly or local attempt is no longer refused for
its backend alone: it is admitted when its own prerequisites and readiness hold.

Review-fix container cleanup runs inside the existing attempt `recordOutcome` step,
after terminal confirmation on bound paths. It checks the persisted execution and
admission generation, closes the dispatch row without releasing admission, and
invalidates its nonce before destroying the Fly machine or removing the local
container. Callback statuses are preserved. Fly 404 and Docker “No such container”
count as done; other errors retry the outcome step. A retry skips already completed
row writes and still retries removal. Admission releases in the existing release
step. GHA outcome recording is unchanged; no journal step or live-GHA drain is added.

A container review-fix attempt is served (AII-2498): it ends through
`endServedRunner`. Its stop holds the same steps — `worker.cancel`, the
`inspectTerminal` confirmation and `recordOutcome` — so the machine or container is
removed before the runner's deployment. `worker.cancel` answers `unknown` when the
stop fails, so it is requested again in each round until `inspectTerminal` confirms
the end; at the deadline the attempt sends one `backend termination unconfirmed;
occupancy retained` alert and keeps the reservation. The reservation is released
only after that, and only when the backend confirmed the end. A run that gave a
result closes its dispatch row with the answer's exit code first (0 is
`completed`/`success`; anything else is `failed`), then stops and confirms without
revoking authority. A run without a usable answer — including an intake that fails
on every attempt and a malformed answer whose usage cannot be read — records
`failed` with a fixed reason; a cancel (a Restate cancel, the `cancel` handler, or a
conflicting result) records `cancelled`; a runner that exited before it registered
is only confirmed, with no stop call. Registration retries every 5 seconds, and the
`runner-started` step moves the job row from `dispatched` to `running`. The attempt
is marked served from its backend alone by the journaled `load-prepared-attempt`
step; a composition that lacks a serve dependency fails a marked attempt rather
than falling back to polling, while an attempt whose journal predates the mark
keeps the polling path.

An unbound `launch_unresolved` outcome records the unresolved launch without
cleanup, even if the dispatch row already has a machine or container ID. There is
no terminal confirmation: the resource, nonce and occupancy remain for operator
recovery.


## Project machine size

Fly implementation, planning, gap-fill and review-fix runs use the project's
`machineCpus`, `machineMemoryMb` and `machineCpuKind`. Defaults are 2 CPUs,
4096 MB and `shared`. On `/admin#projects`, the project drawer's Execution tab
and the New project stepper's Execution step have a **CPU kind** select beside
CPUs and Memory. The kind can also be set through `add_project` (a new project), through `update_project_settings` (an existing project), or the mapping API.
Omitting the kind on an existing project's save preserves its stored value; new projects default to shared.

The mapping API accepts `shared` and `performance` only. Shared machines retain
the existing rules: a positive integer CPU count and integer memory of at least
256 MB. Performance machines require 1, 2, 4, 8 or 16 CPUs and at least 2048 MB
per CPU. Invalid values return 400 with the offending field named.

Fly limits a shared CPU's sustained CPU time; its CPU count does not imply
continuous dedicated compute. Performance CPUs cost more and are intended for
sustained work. Keeping the shared default leaves existing project costs unchanged.
