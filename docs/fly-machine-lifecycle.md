# Fly machine lifecycle

How a pipeline's Fly machine is created, reused, stopped, and destroyed. Today only `kg-refresh` keeps a machine (AII-1106); every other Fly run (`purpose: session`) is one-shot: created per run and destroyed by the stop path or the reaper. Decision record: [ADR 037](adr/037-a-durable-runner-is-a-profile-object-that-owns-one-kept-machine.md).

The sessions app and region live in the `RunnerBackend/fly-machines` Restate object ([ADR 039](adr/039-runner-settings-live-in-per-backend-restate-objects-with-one-contract.md)). `getFlySessionsConfig` (`src/orchestrator-settings.ts`) stays synchronous and reads a process cache that `refreshRunnerBackendCache()` fills from the object at boot and once per poll cycle, so a change takes effect at the next dispatch, with no restart. The tool itself does not refresh the cache; its callers do: the Settings save (`handlePostSettings`, `src/admin.ts`) refreshes after `set_runner_backend` returns, and the `/mcp` door (`src/mcp.ts`) does the same after a successful `set_runner_backend` call, before it answers. Any other write waits for the per-poll refresh. At boot, dispatch and the reaper's first sweep wait for the registration hook to seed the objects and refresh the cache. Change the app only when no Fly run is in flight: one-shot monitors read a run in the old app as destroyed. During a Restate outage the cache keeps the last value read; before the first successful read, or after a read returns an empty object, app and region are null. `FLY_SESSIONS_APP` / `FLY_SESSIONS_REGION`, else the `fly_sessions_*` settings rows, supply only boot seed input when the object is empty; they never supply runtime fallback values. A later env var applies only through seeding at a boot where the object is empty. The token stays in `FLY_SESSIONS_TOKEN`.

## Optional runner service

`buildSessionMachineConfig`, `launchImplementationFlySession`, and `dispatchFlyGapfill` accept an optional `serve` payload using `LocalRunnerServeInput` (`identityKey`, `runnerId`). It sets `AI_IMPLEMENT_RUNNER_SERVE=1`, `AI_IMPLEMENT_RUNNER_ID`, and `RESTATE_IDENTITY_KEY` after mapping environment overrides. Fly first-run and gap-fill `ImplementationRun` launches, and Fly `PlanningRun` launches (`launchPlanningSession`, AII-2479), enable it with the Restate identity key and dispatch id. Local Docker uses the same workflow serve path: register `Runner_<runId>`, call `run`, save and accept the returned result, then finalize and remove the machine and deployment. A planning machine is served the same way: the workflow registers `Runner_<dispatchId>`, calls `run`, takes the plan from the result, and then removes the machine and the deployment (the deployment also when the machine removal fails). It makes no status read and takes no callback; GitHub Actions planning keeps both. Serve mode comes only from the journaled launch result; older runs without its marker continue polling.

Owner recovery for Fly and local Docker serve runs removes the machine or container first, confirms `ended`, removes the saved deployment, and replays saved result intake and usage before finalization and admission release. Failed removal, uncertain termination, or failed intake retains admission. A dead machine still ends the run with its model-call rows kept.

Session configs omit `services` in both modes, keeping port 9080 off the public Fly proxy. `getMachineRunnerAddress` reads the machine through the Machines API and returns `http://<machineId>.vm.<appName>.internal:9080`, or `null` while no private address is assigned. The Fly hostname is required because Restate server 1.7 cannot register a bracketed IPv6 address. API errors propagate; an address does not establish service readiness.

On Fly the runner service binds the machine's private IPv6 address, not `::`
(`resolveRunnerServiceHost`, `src/runner-service.ts`). Fly sets `FLY_PRIVATE_IP` in every
machine and `session/entrypoint.sh` starts the runner with `su -p`, which keeps it; the value
is read when the server starts and used for the bind and both the `listening on` and
`failed to listen on` lines. The port stays 9080, so the `.internal:9080` address above needs
no orchestrator change and old and new images interoperate. Local Docker sets no
`FLY_PRIVATE_IP`, so it keeps binding `::` and its published port. Binding the private
address leaves `127.0.0.1:9080` free for a project's tests (as do `0.0.0.0` and `::1`); a test
that binds `::` on 9080 still fails on Fly, because the wildcard overlaps the runner's
address listener.

The runner service and the implementation agent run as the same user, so the agent
and tests it starts can signal the runner service. Production listens on port 9080;
repository process-entry tests use an ephemeral port and never probe the live runner.
Readiness is logged only after the listener successfully binds.

If SIGTERM or SIGINT arrives during pipeline execution, the runner writes one line:
`[runner-service] received SIGTERM while a pipeline run was in flight` (or `SIGINT`).
This records interruption during an unfinished pipeline, including one whose Restate
invocation was cancelled; it does not identify who sent the signal. Idle or completed
pipelines produce no such diagnostic. Signal termination and normal orchestrator
stops otherwise behave as before.

## Why a kept machine

`create` pulls the runner image every time (5 to 39 s measured on 2026-10-06 and 2026-10-07). `update` then `start` on a stopped machine gives a clean disk, the new env, the new size, and the current image in about 2.5 s (`update` about 0.5 s, `start` about 2 s). Fly facts the design relies on: `update` takes the whole config; `update` on a stopped machine applies it and does not start it; `update` on a running machine reboots it; `update` resets the machine's event history.

## Who owns what

| Owner | Responsibility | Code |
|---|---|---|
| `FlyMachineProfile/<pipeline>` object | Identity of the one kept machine, who holds it, the idle timer, the scrub on release, the destroy on expiry. Never sees the run's env. | `src/restate/fly-machine-profile.ts` |
| `KgRefresh` workflow | `claim` before dispatch, `attach` after a create, `release` at the end, stop (not destroy) on timeout and cancel. | `src/restate/kg-refresh-workflow.ts` |
| The workflow's `dispatch-<attempt>` step | The Fly writes that need the run's tokens: `create`, or `update` then `start`. Tokens are minted and consumed inside this step and never reach a handler input or the journal. | `launchKeptMachine` in `src/restate/kg-refresh-production.ts`, called from the Fly sender in `src/restate/kg-refresh-senders.ts` |
| Reaper | Backstop only: skips `durable-runner` machines, destroys one past its `durable_until` (rule `durable-expired`). | the `MachineReaper` object (`src/restate/machine-reaper.ts`), its rules in `src/reaper.ts` |

The Fly write stays in the workflow's step, not in the object, because a handler input is journaled (ADR 037 section 2).

## Machine metadata

`buildSessionMachineConfig` stamps `purpose`, defaulting to `session`, and every machine's `dispatch_id`. A kept machine also carries `pipeline`. The keys are constants in `src/durable-runner.ts`, re-exported by `src/restate/fly-machine-profile.ts`, which defines `durable_until`.

A Fly launch writes `durable_until` too, at create or update and before the run starts: the present time plus 28 hours (the 4 hours of a refresh and one day), so a served runner that does not exit by itself, and whose launch answer was lost, is still destroyed by the reaper. `release` replaces the stamp after each run.

| Key | Value | Set by |
|---|---|---|
| `purpose` | `session` (default) or `durable-runner` | the dispatch step |
| `pipeline` | `kg-refresh` | the dispatch step, only for a durable runner |
| `dispatch_id` | the launch's dispatch id; the reaper keeps a machine while that dispatch's admission is unreleased | every launch |
| `durable_until` | epoch seconds: launch time + 28 h; release time + idle timeout + 1 day | every Fly launch, and the object's `release` scrub |

## A run's life

```mermaid
sequenceDiagram
  participant W as KgRefresh workflow
  participant O as FlyMachineProfile/kg-refresh
  participant F as Fly
  W->>O: claim {dispatchId, attempt} (journaled call)
  O-->>W: machineId or null
  Note over W,F: step dispatch-1 mints tokens, then:
  alt no kept machine (null)
    W->>F: create (stamp durable_until)
  else kept machine
    W->>F: getMachine
    alt stopped
      W->>F: update (stamp durable_until), then start
    else started for this dispatch (a retry)
      Note over W: return it, no update or start
    else destroyed or 404
      W->>F: create (stamp durable_until)
    end
  end
  opt a machine was created
    W-)O: attach {dispatchId, machineId, app, attempt}
  end
  Note over W: served: register and call the runner, then wait for the call, cancel, or timeout<br/>callback: wait for report, cancel, or timeout
  W->>F: stop (keep) on every exit with a runner
  W-)O: release {dispatchId}
  O->>F: clear env, stamp durable_until
  O-)O: expire {releasedAt} after idleTimeoutMs
```

Both `create` paths — a first create and the create after `destroyed` or 404 — stamp `durable_until` at launch, so a served runner whose launch answer was lost is still reaped. The **workflow** stops the kept machine on every exit that had a runner (a report, a timeout, a cancel, a rejected registration, an unexpected error) through `endServedRunner`'s stop, which passes `keep`; it never destroys a Fly machine. The **object** then scrubs the stopped machine and stamps `durable_until` at release, and `expire` destroys it at the idle timeout. Only the object's `expire` / `destroy-unscrubbed` and the reaper's `durable-expired` destroy a kept machine.

### The dispatch step's decision table

| `claim.machineId` | `getMachine` answer | Action |
|---|---|---|
| null | `listMachines` | adopt the live `durable-runner` machine tagged with this `dispatch_id` (`attach` records it); else `createMachine`; `attach` after the step, carrying the `app` the sender used |
| set | `stopped` (or any state but the ones below) | `updateMachine` then `startMachine` |
| set | `started`, same `dispatch_id` | already dispatched (a retry); return the machine, no `update` (it would reboot a started machine) |
| set | `started`, other `dispatch_id` | throw (the hold is wrong); the step retries, then the run ends `dispatch_rejected` |
| set | `destroyed` or 404 | adopt a live `durable-runner` machine tagged with this `dispatch_id` (not the kept id), else `createMachine`; `attach` carries `replaces: <old id>` and replaces the object's machine id |
| set | lookup error | throw; the step retries |

The object stores that `app` in its state next to `machineId`; a state with no `app` (written before it was recorded) uses the accessor's app. The `attach` for a replacement carries `replaces` (the destroyed machine's id), so the object accepts it at attempt 1; without it the attempt rule would refuse the swap and the new machine would run unrecorded and unreleased.

`updateMachine` makes Fly replace the instance, so the dispatch does not `start` straight after it. It waits (Fly's `/wait?instance_id=<the update's instance_id>&state=stopped`, bounded at 60 s) for the replaced instance to reach `stopped`, then starts. Before the `update`, a machine still `replacing`, `starting` or `stopping` is polled until it is `stopped` or `started`. A 409 `concurrent update in progress` / `machine is replacing` on `update`, or a 412 `machine getting replaced` on `start`, waits the same way and repeats that call once inside the attempt; a window that outlasts the bound throws and the step retries. Fly event evidence, 2026-10-09 21:05Z: `update`/`replacing` 21:05:24.07Z, replaced instance `stopped` 21:05:25.21Z, `start` refused 412, the retry's `update` 21:05:25.38Z, 409. An `update` also resets the machine's event history, so the events do not name earlier updates.

The step keeps `maxRetryAttempts: 3`, with a 3 s initial delay that doubles (`DISPATCH_RETRY_INITIAL_INTERVAL`), so retries can outlast a replace window. The reconcile read makes a retry after a lost ack safe. Every create path, with or without a kept machine, reconciles by dispatch id: it lists the sessions app's machines and adopts a live `durable-runner` machine whose `dispatch_id` metadata equals the dispatch id and whose id is not the kept machine's (a lookup error throws, so the step retries without creating), so a lost ack of a `create` does not make a second machine, including when a gone kept machine is replaced.

The log line is `[kg-refresh] dispatched via Fly (reused machine <id>)`, `(created machine <id>)` or `(adopted machine <id>)` (an earlier try of the step created it), followed by `(waited <n> s for the replace)` when the launch waited at least a second; `get_session_machine` shows the metadata.

### Step names carry the attempt

The dispatch step is journaled as `dispatch-<attempt>`; the `step` state value stays `dispatch` (a stage name read by `kgStageForStep`). `attempt` is the constant 1 until the resume path of AII-1032 raises it, so a second attempt journals a new step instead of replaying the first attempt's result. The token rows are keyed by `(dispatch_id, audience)`, so a second attempt also needs its mint keyed by attempt; that is AII-1032's.

## Stop, release, expire

- **Timeout and cancel stop the kept machine; they do not destroy it.** `stopBackendRun(config, mode, id, { keep: true })` calls `stopMachine`. The workflow passes `keep` for a Fly run whose result carries a kept `machineId`. A GitHub Actions run, a local container, and every caller that passes no option (`confirmAdmissionTerminated`, `planning-run-production.ts`) keep the destroy path.
- **Release** runs in `finish` and in the `finally` of the outer catch, beside `KgRepo.release`. A duplicate send is a no-op in the object. It scrubs the machine, in the app recorded at `attach`, with one `update` (`clearMachineEnv`), sent only once the machine is `stopped` (the runner may still be exiting when the report arrives; an update on a running machine restarts it with the cleared env and the restart exits 1), that clears the env and writes `durable_until` together, because a separate metadata write after the update is overwritten by it (Fly applies the update after the API answers, with the older metadata snapshot). It clears the hold, schedules `expire` after the profile's `idleTimeoutMs` (default 7 days), and records that moment as `expiresAt`. If the scrub fails across its retry policy (five attempts, waits of 2, 4, 8 and 10 s) or its 5-minute budget (`SCRUB_BUDGET_MS`: 15 s settle deadline per wait, so a call is at most 180 s, plus a 120 s `maxRetryDuration`) the machine is destroyed instead (in the recorded app), so `release` holds the object's lock for at most 5 minutes. A machine that is gone (a 404, or Fly reporting `destroyed`; the scrub passes `until: ["stopped", "destroyed"]`) ends the `scrub` step at once as a `TerminalError`, with no retry waits, and `release` goes straight to `destroy-unscrubbed`, which ignores a 404.

  A change of the sessions app (Settings page) applies to the next dispatch; runs in flight stay in the old app, and the kept KG machine is cleaned in its own recorded app (`release`, `expire` and `destroy-unscrubbed` pass it), so change it only when no one-shot Fly run is in flight.

  **The next refresh after an app change destroys the old kept machine in its recorded app.** The workflow reads the current sessions app in a journaled step (`fly-app`) and passes it to `claim`. When the recorded `app` is set and differs, `claim` destroys the machine in its recorded app inside `ctx.run` (a 404 counts as done, as in `expire`; a 401 or 403 means the sessions token cannot reach the old app, so the machine is left there with a warning naming its id and app, and the operator destroys it by hand, with no retry), clears the machine from state, keeps the hold, and answers `machineId: null`, so the dispatch creates a new machine in the current app and `attach` records it with that app. A state with no recorded app, or the same app, is claimed as before. A reuse backfills a missing app: the workflow sends `attach` for a reused machine too when the dispatch result carries the app, and `decideAttach` records it when the machine id matches, the holder matches and no app is recorded (a recorded app is never changed). A machine recorded before AII-1246 is therefore covered by this cleanup after its next refresh.

  The scrub waits for the machine to settle and verifies the result before it reports failure (AII-1190). `clearMachineEnv` polls until the machine is `stopped` or `destroyed` (the release scrub passes `until: ["stopped", "destroyed"]`; a `destroyed` read, like a 404, throws the "gone before the scrub" error at once; a caller that omits `until` gets the `waitForMachineSettled` default of any state but `replacing`, which would accept `started`. The dispatch path does not use that default: its `waitSettled` in `kg-refresh-production.ts` passes an explicit `until: ["stopped", "started", "suspended", "destroyed"]` and never calls `clearMachineEnv`), sends the update, waits again, and reads the machine back; it succeeds only when `config.env` is empty and the requested `durable_until` is present. A 409 `concurrent update in progress` and a 429 from Fly are waits, not failures: the 409 means an update is applying, the 429 waits the `retry-after` interval (else 2 s), and both re-read the machine instead of throwing. Only an env that is still set after the verified read, or a machine that reaches neither `stopped` nor `destroyed` within the 15 s scrub settle deadline (`SCRUB_SETTLE_MS`), fails the attempt. A machine that stays `started` therefore never receives the update.

  **Per-call and per-step bound.** The 429 sleep is capped at 30 s whatever `retry-after` says, and both Fly replace-window 409 messages (`concurrent update in progress`, `machine is replacing`) count as waits. With the default 60 s settle one `clearMachineEnv` call takes at most 3 passes x (60 s settle + 30 s 429 sleep + 60 s settle) = 450 s plus HTTP time; the release scrub passes a 15 s settle, so its call is at most 3 x (15 + 30 + 15) = 180 s. `SCRUB_RETRY` allows five attempts and sets `maxRetryDuration` to `SCRUB_BUDGET_MS` minus that call bound (120 s). Restate checks the duration only after a failed attempt and never interrupts a running one, so the step's worst case is 120 s + 180 s = 300 s, not the earlier roughly 38 minutes. The `FlyMachineProfile` object sets `inactivityTimeout` to 10 minutes and `abortTimeout` to 15 minutes (the same option pair as `KgRefresh`), both above the scrub budget, so a slow scrub is not aborted by the server's 1-minute defaults. The timeouts apply to every handler on the object.
- **Expire** destroys the machine (in the recorded app) only if it was released at exactly `releasedAt` and nobody holds it since. A newer `claim` and `release` moves `lastUsedAt`, so the older timer does nothing.
- **An expired machine is never handed out.** A destroy that fails all three attempts ends `expire` with the machine still recorded, and Restate delivers a late `expire` only once it can serve again. A `claim` at or after `expiresAt` therefore treats a machine still recorded as none: it answers `null`, holds with no machine, and logs the machine it left behind, which the reaper removes once its `durable_until` passes (ADR 037's 2026-12-16 amendment). A claim whose app differs still destroys the machine in its recorded app first, as above.
- **Reaper backstop (`durable-expired`).** The reaper skips every `purpose: durable-runner` machine, bypassing the dispatch_log rules, and destroys one only when `durable_until` is in the past. It reads the machine again just before the destroy and keeps one a new run has taken since its sweep listed it (a reused machine's launch replaces the stamp). A missing `durable_until` keeps the machine; a corrupt one counts as expired. This covers an owner lost with the Restate store.

- **Every destroy outside the object is recorded and refuses a `durable-runner` machine (AII-1144).** The legacy monitor (`monitor-stopped`, `monitor-timeout`), the stuck-watchdog stop (`ttl-stop`), the admin stop endpoints (`admin-stop`), the planning cleanup (`planning-end`) and `stopBackendRun` (`backend-stop`) all call `destroyMachineRecorded` (`src/backend-run.ts`). It logs `[fly] destroying machine <id> reason=<reason>`, records a `reaper_actions` row `destroy:<reason>`, then destroys. For a `purpose: durable-runner` machine it instead stops it if started, logs `[fly] kept machine <id> owned by FlyMachineProfile; stop instead of destroy`, and records `durable-skip:<reason>`. To find who destroyed a machine, open `/admin#reaper` (or `GET /api/reaper/recent`) and read the `ruleMatched` of the row for its id. Only the object (`expire`, `destroy-unscrubbed`) and the reaper call `destroyMachine` directly, and of the reaper's rules only `durable-expired` reaches a durable-runner machine.

## Rollback

Revert the change. A kept machine left behind is destroyed by the reaper once its `durable_until` passes, or by hand with `fly machines destroy`.

## Gaps

- A kept machine left in an old sessions app (the destroy answered 401 or 403) has no automated cleanup: the reaper's `durable-expired` backstop only sees the current app and token, so the operator destroys it by hand.
- The resume path (attempt above 1) is AII-1032's; only attempt 1 is sent today.

## Review-fix attempts

Review-fix attempts use fresh session machines (`auto_destroy: false`), never a kept
`FlyMachineProfile` machine. Production routes Fly and local attempts to the container
worker, and admits a new container attempt once its prerequisites hold (`decideAdmission`,
`src/restate/review-fix-production.ts`). The worker reconciles uncertain launches by persisted identity
or one exact attempt-name match and retains occupancy until terminal inspection
confirms stop, including after a lost cancellation acknowledgement.

A review-fix attempt on Fly or local Docker is **served** (AII-2498): the launch
gives the runner `AI_IMPLEMENT_RUNNER_SERVE`, its attempt id and
`RESTATE_IDENTITY_KEY`, and the workflow registers `Runner_<attemptId>` and calls
its `run` handler through Restate. Registration retries every 5 seconds, and the
`runner-started` step moves the job row from `dispatched` to `running`. The
workflow then waits on the call instead of reading the machine status, and the stop
runs through `endServedRunner`: cancel the call, stop the machine, confirm it is
gone, then remove the runner's deployment. `worker.cancel` answers `unknown` when
the stop fails, so each round requests it again until `inspectTerminal` confirms
the end; at the deadline one `backend termination unconfirmed; occupancy retained`
alert is sent and the reservation is kept. The machine removal stays inside
`recordOutcome`, so it happens before the deployment is removed. A run without a
usable answer records `failed` with a fixed reason; a cancel (a Restate cancel, the
`cancel` handler, or a conflicting result) records `cancelled`. The
`load-prepared-attempt` step marks the attempt from its backend alone. An attempt
whose step was recorded before the deploy carries no mark and keeps the polling
path below; a marked attempt whose composition lacks a serve dependency fails
terminally rather than polling.

The existing `recordOutcome` step validates execution ownership and admission
generation, closes the dispatch row with admission release suppressed, invalidates
the nonce, then calls `destroyMachineRecorded` (`backend-stop`) or removes the local
container. It preserves callback outcomes. Fly 404 and Docker “No such container”
are successful cleanup; other errors throw so the step retries. Replays skip row
writes already done and repeat removal safely. The existing release step releases
occupancy afterwards. GHA has no cleanup, and the workflow journal is unchanged,
so live GHA attempts need no drain.

An unbound `launch_unresolved` outcome records the unresolved launch without
cleanup, even if the dispatch row already has a machine or container ID. There is
no terminal confirmation: the resource, nonce and occupancy remain for operator
recovery.

### Implementation sandbox decision

Inside the existing Restate `dispatch` and `launch-once` steps, first implementations,
gap-fills and review-fix attempts select `runner-isolated` only for a protected launch
with process-level secrets enabled. Otherwise they select `agent-default`, with reason
`unprotected` (which takes precedence) or `process-secrets-off`. Legacy launches default
to `agent-default` and receive no execution policy. There is no new setting or journal step.

The Fly full-access execution policy travels only in protected run config credentials
and applies to every implementation agent (Claude's mapping is a no-op). The machine
builder independently rejects policies without process-level secrets or for a purpose
other than `session`. These machines remain one-shot, with no mounts and restart policy
`no`. Machine metadata `implementation_sandbox` records `runner-isolated` or
`agent-default:<reason>`, also included in the dispatch log. Metadata survives adoption
after a lost launch response; tokens, nonces and policies stay outside step results.
Changes to this security boundary require explicit operator review before merge.
