# Implementation lifecycle

The retained Legacy implementation lifecycle, and the duty table that maps every Legacy function that finishes or fixes an implementation job to the step of the `ImplementationRun` workflow (`src/restate/implementation-run-workflow.ts`) that takes its work over. Step 2 of [AII-1550](https://linear.app/eudoxus/issue/AII-1550/run-implementation-jobs-as-a-restate-workflow).

**Status.** The poll loop submits `ImplementationRun` for every project's first-time implementation on GitHub Actions, Fly Machines and local Docker, regardless of the stored review-fix lifecycle. Shadow mode submits GitHub Actions only, with no Fly mirror. Restate unavailability skips dispatch without reserving capacity or marking dedup. Managed preparation remains in the workflow's prepare step. There is no per-project switch or rollback setting; rollback is a deploy revert. The comment drain also submits every project’s gap-fill and feature-branch conflict re-queue to `ImplementationRun`, on all three backends, without reading the stored lifecycle. The Legacy lifecycle below remains for existing jobs until Stage 3 cleanup. The step names below are the real ones, the `PlanningRun` names (`src/restate/planning-run-workflow.ts`) for the main phases: `reserve`, `dispatch`, `wait`, `stop`, `finish-job`, `cleanup`, `outcome`, `release`. Keep a step name stable: the Restate UI, the job drawer and the tests read it. Every function, file, and rule named here exists in the tree; line numbers are not cited because they drift.

For first-time container dispatches with neither an admission nor a recorded job, `reserve` checks eligibility before taking capacity or reading a backend: Bedrock is unsupported, Fly requires its sessions token and app, and unmanaged runs require API or OAuth credentials. Managed runs can prepare credentials without environment credentials. Ineligible issues remain queued with no job, dedup, or tracker transition. An existing admission or job bypasses this first-dispatch check: `dispatch` still reconciles before preparing any new launch, so later configuration changes cannot hide a recorded or possibly launched run. Missing Fly configuration and failed backend reads still throw during recovery; they never establish backend absence. Inputs and journal command names are unchanged.

Fly and local Docker implementation runs (first runs and gap-fills) use runner registration only when the journaled `dispatch` result carries `serve: true`, copied from the private launch intent for both fresh launches and adoption. Missing or false launch evidence retains polling and callbacks. Historical dispatch results replay without a new mode-read command, even when the current Fly or local Docker launcher uses serve mode.

`ImplementationRun` accepts an optional strict `gapFill` input part with `queueItemId`, `repository` (`owner/repo`), `installationId`, `prNumber`, `prDispatchBudget`, and `humanRequested`. Its absence preserves first-time implementation inputs, including previously journaled values. Queue and PR IDs are positive integers; the budget is a nonnegative integer captured once at dispatch (ADR 045). The prepared gap-fill dependencies now serve the comment drain’s `ImplementationRun` submissions. The workflow reserves PR-scoped admission and reads comment text and open review findings from the queue and ledger at launch; dependency preparation alone did not switch the earlier Legacy caller. The part carries neither comment text nor a token.

**Why the table exists.** Planning missed two duties the first time (AII-1018): the reaper's machine cleanup, and the notice and breaker bookkeeping in `reportJobCompletion`. Legacy lifecycle mutation below *skips* a Restate-owned job (`isRestateOwnedJob`), so a duty with no workflow step is silently dropped for an owned job. Guarded resource-only cleanup of finished, released Restate jobs is the reaper exception (D23a). The table is the check that none is. Planning's version of this table is in [restate.md](restate.md) § "Legacy functions that fence on `isRestateOwnedJob`".

## Retained Legacy implementation lifecycle

```mermaid
flowchart TD
    poll["poll tick (src/index.ts)"] --> dispatch["dispatchGitHubActions / dispatchFlyMachine / dispatchLocalDocker<br/>reserve admission, launch, write dispatch_log row"]
    dispatch --> runner["runner container (session/entrypoint.sh)"]
    runner -->|"result callback"| cb["handleRunnerResult<br/>comments, tracker transition, approval mark"]
    runner -.->|"exits"| mon["monitorJobs, per backend monitor<br/>reads status, finds PR, closes the row"]
    mon --> fin["remediateStuckJob / remediateFailedJob<br/>reportJobCompletion -> reportTerminalJob"]
    poll --> sweeps["sweepMachines (MachineReaper)<br/>sweepStaleAdmissions<br/>reconcileTerminalCallbackAdmissions"]
    sweeps --> rel["machine destroyed, admission released"]
    fin --> rel
```

1. **Launch.** The poll loop admits the issue (`canDispatch`, then `acquireDispatch` with `lifecycleOwner: { kind: "legacy" }`), launches on GitHub Actions, Fly Machines, or local Docker, and appends a `dispatch_log` row (`dispatchGitHubActions`, `dispatchFlyMachine`, `dispatchLocalDocker` in `src/index.ts`). The launch move is step 1 of AII-1550 and is not in this table.
2. **Report.** The runner calls back once (`handleRunnerResult`, `src/runner-callback.ts`). For an implementation job the callback writes the tracker transition and, on success, the approval mark (`stampJobApproved`); **it does not close the job row** for a success or an ordinary failure (only the operator-cancel branch writes `failed` / `operator_cancelled`). The row is closed by the monitor.
3. **Monitor.** Each poll, `monitorJobs` runs the TTL check, then one monitor per backend (`monitorGitHubActionsJob`, `monitorFlyMachineJob`, `monitorLocalDockerJob`). A monitor reads the backend status, finds the PR, writes the terminal status with `backendTerminated: true` (which releases the admission), and applies the ticket transition or the bounded failure cleanup.
4. **Report completion.** `monitorJobs` ends with `reportJobCompletion`, which calls `reportTerminalJob` for each terminal job not yet notified: breaker count, failure comment, completion notice.
5. **Sweeps.** Two sweeps run each poll after the monitors, in this order: `sweepStaleAdmissions`, `reconcileTerminalCallbackAdmissions` (`src/dispatch-admission.ts`). `drainCommentGapfillQueue` follows for PR comments. The machine sweep is sent earlier, before the cycle deadline: `sweepMachines` (`src/restate/machine-reaper.ts`) sends one sweep to the `MachineReaper` object each poll. Boot runs no machine pass: the first poll's sweep covers it.

**Dedup and the ticket.** Re-arming an issue means `clearWorkingState` on the ticket plus `deleteDispatched` (the dedup row has no TTL; it clears only when something removes it). `boundedCleanup` (`src/stuck-watchdog.ts`) does both for attempts 1-3 of a shared per-issue budget (`STUCK_JOB_MAX_ATTEMPTS = 3`, counter `incrementStuckAttempts`), and past the budget leaves dedup in place and fires `notifyStuckGiveUp` plus a tracker comment.

## The `isRestateOwnedJob` call sites

`isRestateOwnedJob` is defined three times (`src/index.ts`, `src/stuck-watchdog.ts`, `src/reaper.ts`); `src/report-card.ts` holds a fourth copy named `isRestateOwned` that only builds the Restate link for the job drawer and fences nothing. The definition reads the job's admission row and answers true when `lifecycleOwner.kind` is `restate`. `grep -n isRestateOwnedJob` finds the definitions plus these **eight** call sites: five in `src/index.ts`, two in `src/stuck-watchdog.ts` and one in `src/reaper.ts`.

| # | File | Call site | Effect for an owned job | Duty rows |
|---|---|---|---|---|
| 1 | `src/index.ts` | `monitorJobs` (TTL branch) | skips the TTL finalize, falls through to the per-backend monitor | D1 |
| 2 | `src/index.ts` | `monitorGitHubActionsJob` | returns before any run lookup or status write | D2 to D8 |
| 3 | `src/index.ts` | `monitorFlyMachineJob` | returns before the timeout, status read, destroy | D9 to D16 |
| 4 | `src/index.ts` | `monitorLocalDockerJob` | returns before the timeout, status read, remove | D17 to D19 |
| 5 | `src/index.ts` | `reportJobCompletion` | skips `reportTerminalJob` | D27 to D33 |
| 6 | `src/stuck-watchdog.ts` | `remediateStuckJob` | returns `false`, does nothing | D20 |
| 7 | `src/stuck-watchdog.ts` | `remediateFailedJob` | returns, unless `opts.ownerCall` | D21 |
| 8 | `src/reaper.ts` | `reconcileRestateLocalContainers` | keeps an owned job's local container out of the exited-container sweep; removes it only for a terminal job with a matching released admission | D23b, D24 |

The Fly reaper fences without this function: `decideReaperAction` (`src/reaper.ts`) keeps a job's machine unless the job is Restate-owned, finished, and released with the same generation and backend (D23a).

`sweepStaleAdmissions` and `reconcileTerminalCallbackAdmissions` do not call it: they select `lifecycle_owner = 'legacy'` rows in SQL (the second also checks `candidate.lifecycleOwner.kind !== "legacy"`), so an owned reservation never reaches them (D25, D26).

## The steps

| Step | What it does | Counterpart in `PlanningRun` |
|---|---|---|
| `reserve` | takes the admission row with `lifecycleOwner: { kind: "restate" }` | `reserve` |
| `dispatch` | `findExistingRun` first, then the launch on the selected backend (the launch move, AII-1550 step 1); returns ids only, never a token | `dispatch` |
| `wait` | `awaitOwnedRun`: waits for the runner `report`, a run-ended status read, or a deadline; the bounded status read is the `readStatus` of the wait | `wait`, `confirm` |
| `stop` | requests the backend stop and confirms termination | `stop` |
| `finish-job` | reads the `dispatch_log` row, writes the terminal status the callback did not (`skipAdmissionRelease` on every owned terminal write), and makes the ticket move through `finalizeImplementation`. At the deadline it is `finish-job-deadline` (the bounded stuck cleanup, `remediateStuckJob` with `ownerCall`); on the escape path `finish-job-escape` | `finish-job` |
| `cleanup` | required backend cleanup: removes the attempt's Fly machine (`destroyMachineRecorded`) or local container, a 404 counts as done; GitHub Actions is a no-op. Session logs, status comments and nonce invalidation belong here too | `cleanup` |
| `outcome` | `reportTerminalJob` with `ownerCall: true`: breaker count, failure comment, completion notice | `outcome` |
| `release` | releases the admission after termination is confirmed | `release` |

There is no separate ticket step. The ticket transition is part of `finish-job`, through the shared finalizer `finalizeImplementation` (`src/implementation-finalize.ts`, AII-1556). `report` carries optional model usage but no job outcome, so the step reads the `dispatch_log` row (`approved`, `conclusion`, `failure_commented_at`, `pr_url`) to learn what the runner callback already did, and does only the rest (`finishImplementationJob`, `src/restate/implementation-run-finish.ts`; see D34 to D40). A callback that made the transition is never repeated, and `runner_approved` survives.

## Duty table

"Trigger" is the condition under which the Legacy code does the work. "Owner" is a workflow step, or **stays outside the workflow** with the reason. Shared helpers (`boundedCleanup`, `findPrForIssue`, `safeDestroyMachine`) are listed under the caller.

### Monitors and the TTL check

| ID | Legacy function | What it does for an implementation job | Trigger | Owner |
|---|---|---|---|---|
| D1 | `monitorJobs` (TTL check, `jobTtlDecision`, `ttlStopRunnerForJob`) | After `maxJobMinutes` (mapping, default 90): stops the runner, calls `remediateStuckJob(..., "ttl_expired")`, then re-asserts `timed_out` / `ttl_expired`. Skips a row whose fresh conclusion is `operator_cancelled`, `runner_approved`, or `external_review_pending` (`TTL_STALE_CONCLUSIONS`) | job in flight past the TTL; not `kg-refresh` | `wait` (total deadline) then `stop` and `finish-job`. The stale-conclusion guard becomes: a `report` that arrived first wins over the deadline |
| D2 | `monitorGitHubActionsJob` (run link) | Finds the run (`findWorkflowRunId`, `attachJobRunIdIfMissing`) so later polls can read it | GHA job with no `runId` | `dispatch` (the exact run identity is recorded at launch, so no heuristic link) |
| D3 | `monitorGitHubActionsJob` (`run_not_found`) | No run found within `RUN_ID_TIMEOUT_MS`: `remediateStuckJob(..., "run_not_found")` | GHA job still without a run id past the timeout | `wait` (bootstrap deadline) then `stop`, `finish-job`, `outcome` |
| D4 | `monitorGitHubActionsJob` (stuck watchdog) | Run not terminal past the workflow timeout plus grace (`githubActionsWatchdogDecision`): cancels the run, `remediateStuckJob` | `status` queued or in progress and overdue | `wait` (total deadline) then `stop`, `finish-job`, `outcome` |
| D5 | `monitorGitHubActionsJob` (completed run) | Maps `conclusion` to `completed` / `timed_out` / `failed`; looks up the PR (`findPrForRun`, then `findPrForIssue`); writes the terminal status with `backendTerminated: true`; also marks a `dispatched` row running (`updateJobRunId`) | run `status` is `completed`; running mark on a queued or in-progress run | `wait` (status read marks the row running) then `finish-job` |
| D6 | `monitorGitHubActionsJob` (already-merged PR), via `finalizeImplementation` (`src/implementation-finalize.ts`, AII-1556) | `reconcileAlreadyMergedPr`: enqueues the Done-reconcile (`enqueueReconciliation`), resets the stuck counter | the matched PR is already merged (auto-merge beat the monitor) | `finish-job` |
| D7 | `monitorGitHubActionsJob` (no-op grouping parent), via `finalizeImplementation` (`src/implementation-finalize.ts`, AII-1556) | `finalizeNoOpGroupingParent`: `markMerged`, `resetStuckAttempts` so merge-up can open the roll-up PR | clean run, no PR, `job.groupingParent` | `finish-job`: only an explicit `no_work` conclusion finalizes no-work. An unreported parent fails as `ended_without_callback` (or `fly_machine_never_started` / `app_token_step_failed`); at deadline it goes to bounded stuck cleanup |
| D8 | `monitorGitHubActionsJob` (failed run), via `finalizeImplementation` (`src/implementation-finalize.ts`, AII-1556) | `remediateFailedJob` | `jobStatus` is `failed` (a `timed_out` conclusion does not call it) | `finish-job` (the finalizer runs `remediateFailedJob` with `ownerCall`) |
| D9 | `monitorFlyMachineJob` (timeout) | Past `jobTimeoutMs`: `postSessionLogs("machine_timeout")`, a `timeout` status comment, destroys the machine (`destroyMachineRecorded`), `invalidateNonce`, `remediateStuckJob(..., "machine_timeout")`. Logs and comment are skipped for `runnerMode: "shadow"` | machine older than the job timeout | `wait` (total deadline) then `stop` (destroy, nonce), `cleanup` (logs, comment), `finish-job`, `outcome` |
| D10 | `monitorFlyMachineJob` (running mark) | Marks a `dispatched` row `running` | machine state `started` or `created` | `wait` (first started status read) |
| D11 | `monitorFlyMachineJob` (stopped machine, PR and outcome) | `findPrForIssue` (state `all`), reads the exit code, `decideCleanExitOutcome` (status, draft-PR and needs-attention handling, grouping-parent finalize flag) | machine `stopped` or `destroyed`, or a Fly 404 | `finish-job` |
| D12 | `monitorFlyMachineJob` / `monitorLocalDockerJob` (PR-recheck grace) | A clean exit with no PR is not `pr_not_found` for `PR_NOT_FOUND_GRACE_MS` (120 s); the monitor returns and re-checks next poll. The grace is an in-process `Map` (`noPrFirstSeenAt`, `src/monitor-status.ts`), cleared by `clearPrNotFoundGrace` | exit 0, no PR visible, child (not grouping parent) job | `wait` (a durable timer replaces the in-memory map; `finish-job` runs after the window) |
| D13 | `monitorFlyMachineJob` (logs and `pr_number` stamp) | `postSessionLogs("session_failed")` or `("post_push_review_not_approved")` before destroy; `updateMachineMetadata("pr_number")` | machine not already destroyed, job failed or review needs attention | `cleanup` |
| D14 | `monitorFlyMachineJob` (destroy stopped machine) | `destroyMachineRecorded("monitor-stopped")`, ignoring 404 | machine `stopped` | `cleanup` |
| D15 | `monitorFlyMachineJob` (close row) | `updateJobStatus(..., { backendTerminated: true })` (conclusion `no_op_finalized` for a grouping parent), `invalidateNonce`, `clearPrNotFoundGrace`; posts the `machine_destroyed` status comment (not for shadow jobs) | after the destroy attempt | `finish-job` (row, nonce), `cleanup` (comment) |
| D16 | `monitorFlyMachineJob` (ticket transition), via `finalizeImplementation` (`src/implementation-finalize.ts`, AII-1556) | merged PR: `reconcileAlreadyMergedPr`; `completed` or `review_failed` with a PR: `markReadyForReview` (`markPrReady`, `resetStuckAttempts`), **skipped for a draft PR** (unapproved run: the callback owns the transition); `failed`: `remediateFailedJob`; grouping parent: `finalizeNoOpGroupingParent` | after the row is closed | `finish-job` (merged, ready, draft no-op, finalize, and the failed case through the finalizer) |
| D17 | `monitorLocalDockerJob` (timeout) | As D9 with `postLocalContainerLogs("container_timeout")`, a `timeout` comment, `removeLocalContainer`, `remediateStuckJob(..., "container_timeout")`. No shadow check | container older than the job timeout | `wait` then `stop`, `cleanup`, `finish-job`, `outcome` |
| D18 | `monitorLocalDockerJob` (running mark, outcome, close) | `inspectLocalContainer`; running mark; `findPrForIssue` only on exit 0; `decideCleanExitOutcome`; logs (`pr_not_found`, `container_failed`, `post_push_review_not_approved`); `removeLocalContainer`; `updateJobStatus(..., { backendTerminated: true })` with conclusion `exit_<code>`; `machine_destroyed` comment | container stopped with an exit code | `wait` (running mark, PR-recheck), `finish-job`, `cleanup` |
| D19 | `monitorLocalDockerJob` (ticket transition), via `finalizeImplementation` (`src/implementation-finalize.ts`, AII-1556) | grouping-parent finalize, else merged PR reconcile, else `markReadyForReview` (not for a draft PR), else `remediateFailedJob` for every other case | after the row is closed | `finish-job` (all cases, through the finalizer) |

### Watchdog, sweeps, and boot

| ID | Legacy function | What it does for an implementation job | Trigger | Owner |
|---|---|---|---|---|
| D20 | `remediateStuckJob` (`src/stuck-watchdog.ts`) | Returns early for no `issueId`, `kg-refresh`, an owned job, or `operator_cancelled`. Stops the runner (caller `stopRunner`, or cancels the GHA run and reads its status). Runs `boundedCleanup`. Writes `timed_out` with `stuck_requeued` (attempts 1-3) or `stuck_giveup`, with `backendTerminated` only when the stop is confirmed, else `skipAdmissionRelease` | a monitor decided the job is stuck (D1, D3, D4, D9, D17) | `stop` (the stop and its confirmation), `finish-job` (`remediateStuckJob` with `ownerCall`: the row write and `boundedCleanup`: counter, ticket reset, give-up alert and comment). `opts.ownerCall: true` lifts the owned-job fence (as `remediateFailedJob` has); legacy callers never set it |
| D21 | `remediateFailedJob` (`src/stuck-watchdog.ts`) | `boundedCleanup` for a failed run whose runner already stopped: attempts 1-3 clear the working state and dedup, later attempts alert and comment. Fenced for an owned job unless `ownerCall: true` | failed job without a draft PR (D8, D16, D19, and the callback, D36) | `finish-job` (the finalizer calls it with `ownerCall: true`) |
| D22 | The reaper's `stale-terminal-job` for a Legacy job (no longer a reaper rule) | Destroyed the machine of a job whose row was terminal. The reaper now removes a job's machine only for a finished, released Restate-owned job (D23a) and keeps a Legacy job's | Fly machine tagged to this orchestrator, job row terminal | `cleanup` (planning's missed duty, AII-1018) |
| D23 | The reaper's `max-age-exceeded` and `issue-terminal` (no longer reaper rules) | `max-age-exceeded` destroyed an in-flight job's machine past 4 h (`SWEEP_MACHINE_MAX_AGE_MS`, still the `expected_ttl_seconds` a launch stamps) and wrote `timed_out`; `issue-terminal` destroyed one whose ticket closed outside the flow. Neither runs now, for any job | in-flight job past 4 h, or ticket closed outside the flow | `max-age-exceeded`: `wait` (total deadline) then `stop`, `cleanup` (logs), `finish-job` (the bounded stuck cleanup resets the ticket). `issue-terminal`: **not read by the workflow** (settled in AII-1553): an owned run whose ticket closes runs to its `report`, its end, or its deadline |
| D23a | `MachineReaper.sweep` (`src/restate/machine-reaper.ts`), its rules in `decideReaperAction` (`src/reaper.ts`): `orphan`, `durable-expired`, owner filter, terminal Restate resource cleanup, burst alert | `orphan`: no job row names the machine and no launch still holds it (a machine tagged with its dispatch id while that admission is unreleased; an untagged one for `ORPHAN_MIN_AGE_SECONDS`). `durable-expired`: past `durable_until` on a `FlyMachineProfile` machine, read again just before its destroy. Skips machines tagged to another orchestrator and preserves `FlyMachineProfile` guards. A terminal Restate-owned job with a matching released admission permits resource-only cleanup (AII-1072). Each destroy a sweep confirms counts toward its burst alert (AII-1794), with the dry-run and `reaperAlertThreshold` / `notifyReaperBurst` semantics | one sweep per poll cycle (`sweepMachines`) | **stays outside the workflow:** orphan/durable expiry and guarded resource-only cleanup are reaper duties. The workflow alone finalizes Restate jobs and releases their admissions; this cleanup performs neither duty |
| D23b | `reconcileRestateLocalContainers` (`src/reaper.ts`), called from the poll loop with the in-flight machine ids | Removes exited local containers that no in-flight job owns, and a Restate-owned container only for a terminal job with a matching released admission | `runnerMode` is `local` | **stays outside the workflow:** a backstop for a container `cleanup` missed |
| D24 | `startupReconciliation` (`src/index.ts`) | At boot, in local runner mode, removes the containers finished, released Restate runs left (`reconcileRestateLocalContainers` without in-flight ids). It runs no Fly pass: the first poll's `MachineReaper` sweep covers the machines a restart left | orchestrator start | **stays outside the workflow.** Restate replays an unfinished workflow after a restart, so boot recovery is not needed for an owned run; a machine a run left behind is the reaper's (D23a) |
| D25 | `sweepStaleAdmissions` (`src/dispatch-admission.ts`) | Releases a **legacy** reservation unreleased for `DEFAULT_ADMISSION_SWEEP_MAX_AGE_MS` (6 h) once `confirmAdmissionTerminated` proves the backend ended; reason `deadline_exceeded` | legacy reservation older than 6 h | `release` for an owned run (after `wait`'s confirmed-ended read). The sweep **stays outside the workflow** for legacy rows; its SQL excludes owned ones |
| D26 | `reconcileTerminalCallbackAdmissions` | Releases the reservation of a legacy job whose row is terminal but whose reservation is held (a callback or unconfirmed stop wrote the status), after the same backend oracle; reason `cancelled` for `operator_cancelled`, else `finalized` | each poll | `release` (after `stop` / `wait` confirm termination). **Stays outside the workflow** for legacy rows. The oracle `confirmAdmissionTerminated` is shared: both read the same backend classifiers as `wait`'s status read |

### Completion reporting

| ID | Legacy function | What it does for an implementation job | Trigger | Owner |
|---|---|---|---|---|
| D27 | `reportJobCompletion` | Loops `getUnnotifiedTerminalJobs`, skips owned jobs, calls `reportTerminalJob` | each poll, after the monitors | `outcome` (calls `reportTerminalJob` with `ownerCall: true`) |
| D28 | `reportTerminalJob`: breaker count | `recordDispatchSuccess` on `completed`; `recordDispatchFailure` on `failed` / `timed_out` / `review_failed` (skips `operator_cancelled`; skips a classified transient failure via `shouldCountFailure`). Breaker phase is `implementation` | terminal row, not yet notified | `outcome`. With `ownerCall` the count and `markJobNotified` run in one transaction, so a retry never counts twice |
| D29 | `reportTerminalJob`: breaker trip | `fireBreakerTrip` posts the park comment and notice when the count trips (not for `stuck_*`) | `recordDispatchFailure` returns `tripped` | `outcome` |
| D30 | `reportTerminalJob`: stuck suppression | `stuck_giveup` / `stuck_requeued` send no ordinary notice (`notifyStuckGiveUp` already fired, or the requeue is silent); marks notified | conclusion `stuck_*` | `outcome` |
| D31 | `reportTerminalJob`: operator-cancel notice | One informational `notifyText`, no failure comment, no breaker; marks notified | conclusion `operator_cancelled` | `outcome` |
| D32 | `reportTerminalJob`: tracker classification comment | `classifyCompletion` + `renderClassification` posted with `postComment`, only when the callback has not already commented (`shouldPostMonitorClassificationComment`, i.e. `failureCommentedAt` unset). Independent of the webhook | terminal failure with a provider | `outcome` |
| D33 | `reportTerminalJob`: completion notice | `notifyCompletion` to the webhook, then `markJobNotified` | `config.notifyWebhookUrl` set | `outcome` |

### Runner callback (`handleRunnerResult`, `src/runner-callback.ts`)

The callback is the runner's authenticated self-report: it checks the run token (consuming it only for Legacy runs) and holds the payload (comments, failure record, dispositions), so its tracker writes **stay outside the workflow**. What changes for an owned job is who closes the row and who runs the cleanup. `handleRunnerResult` is therefore an input to `wait` (the `report` signal), as in planning, where the callback sends `report` through a hook after it writes the row.

For an owned planning or implementation result, `callback_lifecycle_completed_at` records that callback lifecycle handling finished, before the workflow forward. Retries skip those effects even while the workflow has not closed the job row, and still forward sanitized usage on every request. A failed forward leaves both this marker and the check-only token available for the retry.

| ID | Branch | What it does for an implementation job | Trigger | Owner |
|---|---|---|---|---|
| D34 | Shared pre-branch work | Posts the runner's `comments`; posts the missing reference-repo warning; for `follow-up` dispositions marks the findings deferred (`markReviewFindingsDeferredByKeys`) and posts the deferred-findings comment | every accepted result | **Stays outside the workflow:** needs the payload and runs after authentication |
| D35 | `outcome: "failure"` with `OPERATOR_CANCELLED` | `clearWorkingState`; writes `failed` / `operator_cancelled` with `skipAdmissionRelease` (the self-report is not proof the backend exited) | the operator closed the PR mid-run | Tracker write and row write **stay in the callback** (payload and token). `report` then reaches `wait`; `stop` and `release` confirm termination; the notice is D31 in `outcome`; no breaker, no remediation |
| D36 | `outcome: "failure"`, other codes | `updateJobFailure`; `markImplementationFailed` (failure comment, then `markJobFailureCommented`); `updateJobPrUrl` for a coded draft-PR failure (`REVIEW_UNAPPROVED`, `MAX_TURNS_EXHAUSTED`, `VERIFY_FAILED`); `remediateFailedJob` **only when the body has no `prUrl`** | failure that is not `OPERATOR_CANCELLED` | Comment and failure record **stay in the callback**. The `remediateFailedJob` call is a no-op for an owned job (the fence), so `finish-job` runs it through the finalizer (with `ownerCall: true`) when the job has no PR. Row close: `finish-job` |
| D36a | Gap-fill (`gap-analysis`) `outcome: "failure"`, Restate-owned | Persists the structured failure, or a nonretryable `unknown` record from `failureCode` / `failureReason`; closes `failed` with the reported code and `skipAdmissionRelease: true`; posts the runner autopsy and changed-instruction `/ai-implement` restart guidance on the mapped PR once per dispatch (serialized callback effects and persisted completion guard; best-effort warning on failure); forwards one `report` through owned intake | gap-fill ends without approval, including `iterations_exhausted` | Callback records the failure without a tracker transition. `finish-job` recognizes the failed row, preserves its conclusion and message, and skips the no-callback probe/fix-up (also at the deadline). Admission remains held until verified backend termination. Legacy gap-fill behavior is unchanged |
| D37 | `outcome: "failure"` with `GIT_LEASE_REJECTED` and a `prUrl` | `handleLeaseRejectedFailure`: bot-authored head: re-enqueue the review-fix (`acceptReviewFixWebhookEvent`); human head or unknown: sticky comment, no retry | lease rejected on an existing PR | **Stays outside the workflow:** it hands the work to the review-fix rail, not the implementation job |
| D38 | `outcome: "failure"` with `externalReviewPending` | `recordPendingLateReview` then `submitLateExternalReview` (workflow `LateExternalReview`), cleared when settled; otherwise the poll sweep retries | internal review approved, external review still running (AII-1227, AII-1362) | **Stays outside the workflow:** `LateExternalReview` is already its own workflow; a late approval mark is its duty, not `ImplementationRun`'s |
| D39 | `outcome: "success"` with `noWork` | `markMerged` (clears the working label so merge-up can open the roll-up PR) | grouping parent with no changes | **Stays in the callback** (it has the payload); for Restate ownership, writes `completed` / `no_work` before `markMerged`, retaining admission. `finish-job` recognizes that conclusion and finalizes no-work; no callback means failure, not a roll-up |
| D40 | `outcome: "success"` with a PR | `markPrReady`; `stampJobApproved` sets `approved` and conclusion `runner_approved` atomically so the auto-merge gate reads it before the row closes. A missing `prUrl` (without `noWork`) is rejected 400 `missing_prUrl` | approved run | **Stays in the callback.** `finish-job` must preserve `runner_approved` (as `updateJobStatus` already does) and `finish-job` skips `markReadyForReview` when the callback made the transition |

### Gap-fill launch

| ID | Legacy function | What it does | Trigger | Owner |
|---|---|---|---|---|
| D41 | `drainCommentGapfillQueue` (`src/comment-gapfill-drain.ts`) | Preserves queue, PR lookup, paused/filesystem checks, `canDispatch` preview, budget park notices and ephemeral full-access deferral, then submits a gap-fill run (including feature-branch conflict re-queues) to `ImplementationRun`. Restate unavailable or service not registered leaves the item pending; accepted/conflict marks it dispatched | pending row in the comment gap-fill queue | `ImplementationRun` owns a gap-fill run on all three backends for every project, regardless of stored lifecycle. Its `reserve` takes PR-scoped admission and restores pending on refusal; workflow launch dependencies mint credentials and launch. Workflow terminal handling finalizes the job and queue row and releases admission after verified backend termination |

## Decisions from AII-1553

Settled 2026-10-26; the table above already uses them.

1. **Step names.** The real names are `reserve`, `dispatch`, `wait`, `stop`, `finish-job`, `cleanup`, `outcome`, `release`. There is no `ticket` step (the ticket move is part of `finish-job`, through `finalizeImplementation`), and `launch` is `dispatch`.
2. `remediateStuckJob` takes `ownerCall` (D20, added by AII-1556); the `finishJob` dep passes `ownerCall: true`.
3. **No ticket-lifecycle read in `wait`** (D23 `issue-terminal`). An owned run whose ticket closes runs to its `report`, its end, or its deadline. The reaper's 4 h `max-age-exceeded` rule, the backstop when this was settled, is gone (AII-2029), so the run's deadline is its only bound.
4. **`finish-job` learns what the callback did from `dispatch_log`** (`approved`, `conclusion`, `failure_commented_at`, `failure`, `pr_url`), because `report` carries optional model usage but no job outcome (D16, D19, D40).
5. **The `running` mark** (D5, D10, D18) is written by the `readStatus` dep of the wait, as the monitors write it today. The write is idempotent.
6. `reconcileFilesystemFailures` (`src/filesystem-ticket-lifecycle.ts`) runs from `monitorJobs` but concerns filesystem-ticket mappings, not a job's backend; it is outside this table.

## Checks

- `grep -n isRestateOwnedJob src/index.ts src/stuck-watchdog.ts src/reaper.ts` shows one definition and the call sites in the table above (five, two, one).
- Every function named in a row exists in the file named in its heading; run `grep -rn "<name>" src` for each before changing a row.
- No file under `src/` changes with this doc.

### Recovery after backend acceptance

ImplementationRun stores a private SQLite launch intent immediately before the backend call.
It freezes the issue and effective limits, allowlisted repository/workflow and tracker identity,
branch, admission generation, accounting,
image/guest/compute metadata, and container callback nonce. Credentials and bootstrap tokens are
excluded from the intent, including arbitrary mapping `extraEnv` values and App/registry credentials;
neither the intent nor its nonce is returned to the Restate journal.
Local containers use a name derived from the dispatch ID, independent of issue key and runner mode;
Legacy callers retain their timestamp names. Docker name uniqueness also fences a late first create.
An empty Docker inspect response is an error, not evidence of absence.

Preparation identity is persisted before the first asynchronous preparation operation for managed
and unmanaged projects alike. It freezes the exact admission generation, owner/backend, repository
lookup and Fly app. A backend candidate without ordinary launch intent or an owned job is ambiguous:
recovery cannot adopt it, invent callback authority, or launch a replacement.

Tracker recovery uses the original allowlisted nonsecret project configuration (Jira field overrides
and project selectors, or the filesystem directory). A scoped provider is reconstructed with current
credentials and the usual provider identity and local runner-mode guards. Missing or edited current
project mappings cannot redirect this bookkeeping. Failed tracker work remains incomplete and retries.

Every production lookup repairs bookkeeping before returning an adopted execution to the workflow:
the same idempotent dispatch row, execution reference, dedup mark and tracker transition are used.
Completed bookkeeping is not repeated and terminal rows are preserved. An ambiguous intent prevents
new preparation or another managed grant even if a later lookup sees nothing or eligibility changes;
a reconstructed launch preserves the existing managed grant only when acceptance is confirmed.
Unconfirmed staged recovery with no found execution revokes the old exact-dispatch grant and returns
unknown while retaining admission and the original intent. Confirmed acceptance is persisted before
bookkeeping, including when an exact execution is adopted; adoption never restores a revoked grant.
Recovery never prepares again, releases admission on ambiguity, or establishes backend absence from
a missing acceptance record. Credential revocation does not prove backend termination. The workflow retains ownership
through reconciliation, including beyond its deadline when termination is unconfirmed. Definitive rejection
removes the intent without creating a job or dedup mark. Backend read errors still propagate.

`implementation-recovery.restate.test.ts` exercises lost acceptance before recording on all three
backends against the pinned Restate binary, including the actual local finder and Docker launcher,
repeat recovery, configuration changes, authenticated callbacks, shared finalization and release.
Workflow input, existing journal command names and committed journal snapshots remain unchanged.

### Retained occupancy and termination recovery (AII-1787)

The operator's 2026-11-09 correction supersedes AII-1553's bounded unconditional
release for ImplementationRun. The stop margin bounds the wait, not occupancy.
A cancellation acknowledgement, callback, terminal job row, empty search, elapsed
margin, or failed backend read cannot establish termination. These paths expose
`termination_unconfirmed` and keep the issue/PR reservation and team capacity.
They do not finalize/rearm an active runner or start a replacement. Definite
non-launch releases safely; exact backend `ended` evidence permits finalization,
cleanup, outcome reporting, then release of that generation. Cleanup failures
swallowed by the existing bounded helper after verified termination remain best
effort; interrupted finalization retains admission for recovery.

Before the first asynchronous reserve hook, production writes an allowlisted
`owner:<dispatchId>` JSON record in the existing private
`implementation_launch_intent` storage. It contains dispatch/scope/backend,
admission generation, frozen lookup configuration and eventual exact run ID;
launchContext, credentials and bootstrap tokens are excluded. The record exists
before launch and before any attempt to expose retention, so another cancellation
cannot leave recovery dependent on an in-memory retained flag. Business job
status and admission occupancy remain separate: held admissions continue blocking
capacity and deployment drain even when a callback has terminalized the job.

There is no promise of an automatic retry loop after the workflow stops.
Invoke the authenticated Restate ingress handler
`ImplementationRunRecovery/<dispatchId>/reconcile` with JSON `null` after the
workflow exposes `termination_unconfirmed`. It serializes recovery requests,
refuses to compete with a workflow still doing normal work, reads only the exact
owner/backend, and retains on active/unknown/unreadable evidence. Confirmed end
runs unfinished finalization, cleanup and outcome reporting before exact-generation
release. Successful finalization and its result are persisted, so a later
bookkeeping failure can retry without spending the stuck-attempt budget again.
Deadline and failure remediation commit their retry charge and private owner receipt in one
SQLite transaction before awaiting tracker bookkeeping. Recovery resumes that
same charge, including the original give-up decision after parking resets the
shared counter. A completed cleanup receipt also survives later owner updates;
no schema change or new retry budget is introduced.
Cancellation escape persists its original finish intent before any backend search
or stop; a second cancellation during that work cannot turn later no-callback
recovery into `ended_without_callback`. The first intent wins, preserving deadline
semantics and already completed normal finalization. Cleanup and outcome entry
are distinct from successful completion: cancellation or exhausted retries in
either required effect retain occupancy. Recovery retries bookkeeping before release.
Repeated recovery cannot release a replacement generation. The same authority
covers optional gap-fill inputs without changing their callers or frozen targets.

The private record outlives workflow/journal retention. After that retention
expires, workflow status may be empty; recovery still uses the private owner and
held admission. Keep both records until reconciliation; deleting a journal or
terminal job does not authorize release. For a historical journaled reserve with
no owner record, the recovery handler also accepts the original ImplementationRun
input as its JSON body. Reconstruction requires the exact issue/PR/backend and
the original admission generation (zero), or matching persisted launch/preparation
generation evidence. It never adopts a replacement generation. Missing execution
identity stays uncertain; search failure or absence of launch metadata is not a
non-launch proof. Historical recovery never substitutes current repository/Fly
settings for missing original target evidence: it needs frozen intent/preparation
or an exact-generation job to confirm a GHA run. Without that evidence it retains
occupancy, allowing later exact callback/bookkeeping evidence to resolve identity.
This target requirement also applies to workflow reads, stop requests, lookup and
cleanup, including historical recorded dispatch outcomes. A missing original Fly
app fails closed before backend I/O; a 404 in the currently configured replacement
app cannot prove the original machine absent. Deadline remediation uses the same
owner-fenced stop adapter and frozen target, including after configuration changes.

Input and existing effect result schemas, command names, wait/confirm guards and
committed journal snapshots remain unchanged. New owner writes occur inside
existing effects. A deadline with no execution ID adds `retain termination` to
preserve its eventual retry-budget treatment; its owner already exists if another
cancellation interrupts that write. `retain escape intent` is an additive first
escape command, persisting cancellation semantics before cancellable backend work.
Old invocations already in escape must drain on their original deployment before
rebinding, including those with recorded cleanup/outcome errors that the old shared
helpers swallowed. Existing successful cleanup/outcome effect names, void results
and three-attempt limits are preserved; ImplementationRun now propagates failure
instead of treating it as completion. `read-escape-terminal` is an additive command only on escape,
where the old path lacked terminal evidence; the recovery object's commands have
independent journals. Before rebinding old invocations already past a deadline
margin or escape stop, confirm their backend termination and drain that old
finalization boundary on its original deployment. Such histories may contain the
old unconditional `finish-job-deadline`/`finish-job-escape` suffix and must not be
replayed against the changed branch sequence. Normal wait/confirm replay remains
covered without snapshot regeneration.

PlanningRun's `deadlinePath` and unconditional escape `finally` release in
`src/restate/planning-run-workflow.ts` remain the separate
AII-1788 follow-up; this correction does not change that workflow or the shared
owned-run lifecycle helpers.
