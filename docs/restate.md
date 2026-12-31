# Restate in the orchestrator

Restate is the durable-execution engine that holds workflow position for the run kinds migrated under ADR 017 and ADR 018. It does not replace the orchestrator: workflow code runs inside the Node process, and SQLite stays the read model, a projection of the journal (ADR 018 amendment, 2026-10-08). Restate holds the journal and drives the handlers.

## What runs where

| Piece | Where | Owner |
|---|---|---|
| `restate-server` | A sidecar child process of the orchestrator on the same machine (ADR 023) | AII-627 documents it below |
| The SDK endpoint | An HTTP listener inside the orchestrator process, `src/restate/endpoint.ts`, on `127.0.0.1:9080`. The server calls it (push model); nothing else does | AII-612 |
| Workflows | One module per run kind under `src/restate/`, registered in the endpoint | one per migration |

## The endpoint module

`src/restate/endpoint.ts` builds the SDK endpoint with the registered service set and exposes the bind address. AII-811 composes `ReviewFixPR` and `ReviewFixAttempt` with production adapters and registers them at boot. The project lifecycle setting still defaults to Legacy. The endpoint binds to localhost only: the server and the orchestrator share a machine, and the SDK endpoint must never be reachable from outside it.

### Prepared review-fix attempts (AII-796)

`src/restate/review-fix-attempt.ts` defines the `ReviewFixAttempt` workflow over the SDK-free store, worker, and finalizer contracts in `src/review-fix-ports.ts`. The caller admits and persists an immutable attempt in SQLite before invoking `run` under its exact `attemptId` workflow key. The workflow records launch intent and dispatch in one retry-safe step: if the external response or journal acknowledgement is lost, an existing intent forces exact reconciliation instead of a second launch. `result` and `cancel` are shared handlers so they can update the durable promise and persisted authority while `run` waits; result metadata is validated and must match the bound GitHub run ID and attempt before it can support approval. A served attempt also uses the shared `step` and `recordInvocation` handlers, which write under the attempt id as the dispatch id, exactly as `ImplementationRun` does (AII-2498).

A Fly or local Docker attempt is marked `serve: true` by the first journaled `load-prepared-attempt` step, from its backend alone; the composition's dependencies never change the mark. It registers `Runner_<attemptId>` (retrying every 5 seconds, as `PlanningRun` does), journals `runner-started` (which moves the job row `dispatched` → `running`), and waits on the open call with `awaitOwnedRun` and `callArm` instead of reading the backend status; the call's answer is intaken by the same AII-2497 intake (`acceptReviewFixResult`) and the exit code decides the terminal outcome (0 reads the PR head in a journaled `read-pr-head` step). A marked attempt whose composition lacks a serve dependency fails terminally rather than falling back to polling. Every end goes through `endServedRunner`, so the machine is removed inside `recordOutcome` before the deployment. The stop is requested again in each round until `inspectTerminal` confirms the end, with one `backend termination unconfirmed; occupancy retained` alert at the deadline; any other error after the launch that is not a suspension takes the unusable-answer path, so no cleanup is skipped, while a failure of `endServedRunner` itself is rethrown and the reservation stays. An attempt whose step predates the deploy has no mark and keeps the polling path, as does GitHub Actions.

Cancellation and deadlines revoke approval authority but retain the occupied slot until `inspectTerminal` confirms the backend stopped. On the served path a Restate cancel, the `cancel` handler, and a conflicting result record the terminal `cancelled` and release as `cancelled`; a call that fails, a rejected registration, a runner that exits, an exhausted intake, a malformed answer and the deadline record `failed` with a fixed reason. An unknown launch similarly retains occupancy while exact reconciliation is inconclusive. The approval-evidence dependency must supply the current PR head, finding dispositions, and policy decision from current stored state; the workflow never infers them from a successful GitHub job. The factory does not wire a real adapter, boot registration, or live project selection. AII-811 owns that composition and AII-815 owns the live SAN evaluation. Workflow completion, journal, and handler-idempotency retention are each set to at least seven days after completion.

### Per-PR feedback coordination (AII-800)

`src/restate/review-fix-pr.ts` defines the `ReviewFixPR` Virtual Object keyed by installation, repository, and PR. The caller persists accepted feedback before signaling `feedback`; the object journals only a wakeup, not the feedback body. The first signal reads the effective collection window from its injected configuration provider (default five seconds) and schedules one check; later signals do not extend that timer, and a setting change applies only to later windows. An exclusive, short `check` handler reads current pending work from the injected store and atomically asks the attempt store to admit it. Deferred work gets a durable recheck without an attempt deadline or budget entry. A prepared attempt is sent to `ReviewFixAttempt.run` asynchronously, so the PR object never holds its exclusive handler while a runner waits. The attempt workflow sends `completed` after finalization; this wakes persisted pending feedback, and a stale completion cannot clear a replacement attempt. The `capacityAvailable` handler also supports a wake on release, but production does not call it yet; deferred checks supply the current retry path.

`ModelAbTest` (`src/restate/model-ab-test.ts`) owns one shared turn counter per project, one permanent mix per issue, and the A/B test share: the project number `every` (2 when absent) and a `stageEvery` map that gives one stage its own number. A stage's number is its `stageEvery` entry, then the project number, then 2, so each stage keeps the same share until somebody saves one. It gives the row of a named stage from that mix: a new issue is assigned a row for every stage then under test. With a stage's number 2, the row is the bit at the stage's position among those stages, and a set bit means `second`, so one active stage alternates every issue and two active stages use two bits for four mixes. With a stage's number 3 to 10, the row is `second` when `(mix + position - Math.floor(mix / every)) % every === every - 1`, where `every` is that stage's number: each stage gets row 2 once in every block of `every` turns that starts at a multiple of `every`. All stages read the same turn, so without the subtraction two stages with different numbers can line up — with implementation at 2 and review at 10, each row 2 review is on a row 2 build; the subtraction moves the place of row 2 by one in each block so both cases occur. Each block still has exactly one, and the accepted effect is that two issues that follow each other can both get row 2 at the edge of a block. The shared `getEvery` handler returns the project number, and the shared `getShares` handler returns `{ every, stages }` with the number each stage uses. The exclusive, ingress-private `setEvery` handler takes `{ every, stage? }`: with a `stage` it saves that stage's number only, and with no `stage` it saves the project number and clears every stage number; a number outside 2 to 10 or an unknown stage is refused with a 400 `TerminalError`. `assign` reads `every` and then `stageEvery` after its existing state keys and uses them only for a row the issue does not already have: the per-stage rows are persisted and reused, so a later toggle of another stage or a saved share never moves an issue that has a row; a stage enabled after the issue started gets a row at its first run and keeps it. A mix stored before rows were persisted is migrated at its old fixed-bit rows, and a legacy issue row answers every stage, both without using the share. Only a new issue advances the counter. The project’s stored stage under test still decides which dispatch asks for a row.

## Testing

`npm run test:restate` runs the `src/__tests__/restate/**/*.restate.test.ts` files and nothing else. The default `npm test` excludes the whole `src/__tests__/restate/` folder in `vitest.config.ts`, so the default suite starts no Restate server on any machine or inside a dispatched runner, where the agent runs `npm test` during implement passes. The scenarios run on one runtime, the `restate-server` binary from `node_modules` that the orchestrator sidecar and a dispatched runner use; no Docker is needed (AII-1195). An issue that adds a scenario states the `npm run test:restate` result in its gap analysis. CI runs it in the `restate-tests-binary` job of `.github/workflows/unit-tests.yml`, which inherits the `pull_request` triggers including `ai-implement/feature/**`.

Every Restate test lives under `src/__tests__/restate/` and is told apart from a unit test by that folder, not only by the `.restate.test.ts` suffix — a reader never has to check the suffix alone. A test never declares its own server, variants, start/stop hooks, or fetch helper: `src/__tests__/restate/harness.ts` exports `VARIANTS`, `startVariants(services)` / `stopAll(environments)`, and the three call helpers `callService`, `callObject`, `callWorkflow`, and every test file imports them from there (AII-716).

`startVariants` boots one `restate-server` per variant through `startBinaryEnvironment` (`src/__tests__/restate/binary-environment.ts`), registering only the services the scenario needs. Server boot takes seconds; the normal hook/test cap is 60 seconds. `alwaysReplay: true` forces replay at every suspension; `disableRetries: true` surfaces error paths at once. The AII-796 recovery scenario separately uses the shared harness's retry-enabled, disk-backed environment to verify an endpoint and server restart without replacing the journal. Tests run disarmed: the suite setup clears `RUN_TOKEN`, `RUNNER_CALLBACK_URL`, and `RUN_PROGRESS_TOKEN`, and an armed fixture points at an unroutable host (AII-567).

**The empty-body rule.** The call helpers read `response.text()` before parsing, so an empty 2xx body — what a `void` handler answers with on success — resolves to `undefined` instead of throwing a JSON-parse error. A non-2xx response throws, with both the status and the body text in the error message. Calling `response.json()` unconditionally is the AII-709 regression: a copy of the fetch helper that skipped this check parsed an empty body as JSON and failed all 13 scenarios against `issue`/`revoke`; the shared helper fixes that class once.

For a component-by-component walkthrough of one Restate test file, the fakes in each tier, and the rule for choosing a Restate test over a unit test, read `docs/restate-testing.md`.

### How an issue adds Restate tests (operator rule, 2026-09-16)

Every issue that adds or changes Restate behavior writes its tests in this order and states the order in its acceptance criteria:

1. Unit tests first, in the default suite (`src/__tests__/<module>.test.ts`), for every pure part: parsers, formatters, state-table branches with the Restate client injected as a fake. They run with no Docker, inside every dispatched runner.
2. Restate scenarios second, in `src/__tests__/restate/<module>.restate.test.ts`, built on `src/__tests__/restate/harness.ts`, run by `npm run test:restate` and the `restate-tests-binary` CI job, which runs in parallel with `unit-tests` (no `needs:`). Register exactly the services the scenario needs (`services: [...]`, passed to `startVariants`), one environment with `alwaysReplay: true` for the happy paths and one with `disableRetries: true` for the error paths. Each scenario asserts an observable effect, never a journal internal: a call count on a fake, a state read through a shared handler, a returned value. A Restate test never declares its own server, variants, or fetch helper — it imports them from the harness.
3. Type-check the Restate file with `npm run typecheck`, which covers `src/__tests__` through `tsconfig.tests.json`.

An issue with no Restate surface says so in the same place ("unit tests only"), so the absence is a decision and not an omission. The AII-688 tree is the first set of issues that carries this rule.

## Deployment and operations

`RestateSidecar` (`src/restate/server.ts`) owns the `restate-server` child process: spawn, readiness poll, stop. It mirrors `KgSidecar` (`src/kg-sidecar.ts`) — injected spawn, an HTTP readiness poll, and `stop()` through the shared SIGTERM-then-SIGKILL backstop in `src/process-stop.ts` — without sharing its spawn or readiness code, since a shell script polled over an MCP GET and a platform binary polled over an admin-API health check have nothing else in common (ADR 023).

### Boot sequence

The sidecar sets `RESTATE_LISTEN_MODE=tcp` on macOS (`darwin`), or when the resolved absolute `<dataDir>/<hostname>/ingress.sock` path exceeds 100 UTF-8 bytes. It logs exactly one reason line: `[restate] listen mode tcp (darwin)` (takes precedence), or `[restate] listen mode tcp (socket path <n> bytes)`. Other platforms with paths of 100 bytes or fewer get no automatic listen-mode setting or reason log; existing operator overrides remain forwarded.

`main()` (`src/index.ts`) constructs one `RestateSidecar` and calls `start()` before `loadConfig()`, right after the KG sidecar's own `start()`. Starting the SDK endpoint (`startRestateEndpoint()`) and registering it (`register()`) is driven off `whenReady()` (AII-724's late-readiness promise, below), not off `start()`'s own returned boolean — so a sidecar that only becomes ready in the background, after an initial readiness timeout, still gets its endpoint started and registered, exactly once (AII-807). `createRestateRegistrationGate` (`src/index.ts`) is the latch: its `attempt()` runs the start-and-register sequence at most once per boot, records the outcome via `setRestateStatus`, and refuses outright once shutdown has begun. `shuttingDown` is declared at the very top of `main()`, above the sidecar's own construction, specifically so the gate's `isShuttingDown()` check and the `shutdown` closure below read the exact same flag — a late readiness callback and a shutdown signal race over one latch, not two, so shutdown always wins: a `whenReady()` resolution that arrives after `shuttingDown` flips `true` is a no-op.

A `declined-conflict` outcome, from either the initial `attempt()` or a later retry, is not final (AII-721): the gate arms a single unref'd `setInterval` that re-runs `register()` every 60 seconds until it stops coming back `declined-conflict` — the old deployment's non-completed invocations are expected to drain on their own, so this just keeps checking back rather than requiring an operator restart. The timer is armed at most once (a decline while one is already pending reuses it rather than stacking a second), clears itself the moment an attempt succeeds or fails a different way, and `.unref()` means an armed timer never keeps the process alive on its own. `main()`'s shutdown closure calls the gate's `stopRetrying()` unconditionally, so a shutdown never leaves a pending retry behind.

**An unchanged endpoint registers at once (AII-2471).** A duplicate-URI answer of 200 says only that Restate knows the address; it does not read the endpoint. Before turning that 200 into a decline, `register()` sends the same request once more with `force: true, dry_run: true`: discovery runs, the answer carries the services, and nothing is registered (restate-server 1.7.10). When that manifest equals the one the 200 answered with — ignoring `revision` and the order of lists and keys — nothing changed, so `register()` answers `registered-no-force` with the detail `services unchanged` and logs one line naming the address and the open calls; the gate settles `serving` as for any successful registration, the start work runs, and the calls of the old process continue on the new code, which already serves at that address (the endpoint starts before the registration). A changed manifest, a 200 with no `services` list, or a dry run that fails or answers an unusable body is `declined-conflict`, as before. The probe runs only for an existing URI's 200: a `META0004` conflict never sends a dry run, and a zero drain count still sends the ordinary forced re-registration. This is why a restart while builds run no longer waits for them unless the services changed.

**The boot limit restarts after a decline (AII-2471).** `waitForRestateServing` restarts its deadline from now on every check that reads `declined-conflict`, so a drain of any length never expires the wait, and the last declined check leaves the deadline a full limit after it. The gate marks the registration `registered` before it awaits the start work (sweep, scrub, seed, refresh), so before this restart a decline longer than the five-minute limit left the deadline from process start already passed; the first check after the registration succeeded then answered `deadline` and the process exited 1 a second time, after the drain. With no decline the limit is unchanged: five minutes from process start, expiring at exactly that point.

**The Fly sessions cache loads before registration ([AII-2150](https://linear.app/eudoxus/issue/AII-2150/load-the-fly-sessions-settings-before-registration-so-a-restart-with-a)).** Once the sidecar serves, the gate calls `refreshRunnerBackendCache` before its first `register()`, and each conflict retry refreshes again *before* re-registering — but only while `getRunnerBackendSource()` still answers `not-loaded`; after the first successful read, including an empty one, later ticks only retry registration. The early refresh reads the stored `RunnerBackend/fly-machines` state through an admin query that starts no invocation (AII-2152), so it cannot pin the old deployment's drain even if that deployment lacks the handler. "reads RunnerBackend state through the admin query while registration is declined-conflict" in `src/__tests__/restate/endpoint.restate.test.ts` proves this against the pinned `restate-server` 1.7.10, including the stored app and region and an unchanged count of `RunnerBackend` rows in `sys_invocation`. That scenario holds a workflow on a durable promise that nothing releases on a timer, observes the invocation parked before the conflicting registration, and asserts after the read that it is still non-completed, so neither an elapsed-time hold nor a test timeout can make the read pass. This ordering matters because a planning or implementation invocation resumed after a restart may call `classifyFlyMachine` while the gate is still waiting to register: with an empty cache that read is `unknown`, so the invocation keeps probing until its deadline and the orchestrator serves 503s with no dispatch. The refresh never throws and keeps its last value on failure; a failed early read leaves the conflict tick retrying it. The gate logs `[main] Fly sessions cache loaded before registration` once, on the first load; later conflict ticks do not refresh once loaded. Only the cache load moves earlier — dispatch and the poll loop still wait for successful registration and the full `onRegistered` hook. Reads after registration keep using ingress.

`stop()` runs in the same `shutdown` closure that stops the KG sidecar, before `server.close()`, and the two sidecars are stopped concurrently — `stopSidecarsConcurrently` (`src/index.ts`), a thin `Promise.all` — rather than one after the other, so neither sidecar's `stopTimeoutMs` adds to the other's inside the 10-second forced-shutdown budget (`SHUTDOWN_BUDGET_MS`). Two sidecars each taking up to their own `stopTimeoutMs` (5s default) to exit now cost one wait, not two, leaving margin for `postShutdownNotice` ahead of them and `server.close()` after.

The HTTP server opens before `waitForRestateServing`, with SIGTERM/SIGINT handlers already installed. Dispatch waits for readiness, successful registration, and completion of the hook (hydration, hold recovery, prices, sweep, scrub, awaited seed, refresh). Missing binary, sidecar exit, endpoint/admin failure, or a thrown hook stops both sidecars concurrently, closes HTTP, and exits 1 without a webhook notice or boot-notice settings writes. The five-minute `RESTATE_BOOT_DEADLINE_MS` allows late readiness after the initial 30-second timeout; expiry is fatal unless registration is `declined-conflict`, which restarts the deadline on every declined check and so keeps retrying without one, and carries it past the moment registration succeeds so the start work still gets a full limit. Signals during the wait shut down normally with exit 0 and no poll. On success, `[main] Restate serving after <ms> ms` precedes Fly configuration logs, cache refresh, startup reconciliation, boot notice, first poll and interval. The KG sidecar remains non-fatal. `RESTATE_SERVICES` (`src/restate/endpoint.ts`) holds `operatorObject` and `orchestratorTools`, and `src/index.ts` appends the review-fix services (the ReviewFixAttempt workflow and the ReviewFixPR object, ADR 031) and the kg-refresh services (the `KgRepo` object, the `FlyMachineProfile` object, the `GhaRunProfile` object, and the `KgRefresh` workflow, ADR 032; `GhaRunProfile` holds each pipeline's GitHub Actions job timeout (`jobTimeoutMinutes`, 10 to 360; `kg-refresh` defaults to 240) and meets the same run-profile contract as `FlyMachineProfile` (`src/restate/run-profile.ts`: shared `get` answering `{ config, source }`, ingress-private `set` taking a strict partial patch, exclusive `seed` writing only when empty), and `set_run_profile` routes an admin patch to either; `FlyMachineProfile` holds each pipeline's Fly machine config and, from AII-1131, owns the one machine a pipeline keeps between runs through the ingress-private `claim`, `attach`, `release`, and `expire` handlers, ADR 037; `set` is ingress-private too, and nothing calls any of them yet) at boot, so both run kinds depend on the sidecar being up (see the review-fix sections below). kg-refresh is migrated: its trigger, status, callback, and cancel seams all answer `503 restate-unavailable` when the sidecar is down, instead of hanging.

`KgRepo` also stores `baseline: { parts: Record<string, number>, at: number, triggerId: string }`. The exclusive, ingress-private `recordBaseline` handler stores trusted counts without I/O or `ctx.run`. Base-mode submissions carry this state into `KgRefresh.run`; absent state omits the field. The workflow passes it unchanged into the journaled envelope builder. After Stardog import and triple-count verification, the workflow awaits `recordBaseline` in the named `baseline` call, including accepted holds. Failed imports never update it.

The kg-refresh production wiring lives in `src/restate/kg-refresh-production.ts`: `createProductionKgRefreshServices` composes the `KgRepo`, `FlyMachineProfile`, `GhaRunProfile`, and `KgRefresh` services plus the tool deps (`setKgRefreshToolDeps`, `src/restate/tools.ts`), `createKgRefreshDispatch` is the dispatch wrapper the workflow calls inside `ctx.run`, and `createKgRefreshIngressClient` is the never-throwing ingress client (on `@restatedev/restate-sdk-clients`) the runner callback and the operator cancel use. Sends between the two services use `ctx.workflowSendClient` / `ctx.objectSendClient` with the definition types in `src/restate/kg-refresh-types.ts`.

**KgRefresh serves its runner on Fly Machines and local Docker (AII-2532).** The composition passes `serve: { identityKey: restateSidecar.identityKey }` to the dispatch and supplies the workflow with the served readers (`servedRunnerReaders`), `removeDeployment`, `kgRefreshReportFrom` and the row-start writer. The sender returns `serve: true` on those backends (never on GitHub Actions, and not for a Fly launch whose repository image has no served row); the workflow journals that mark and, after `record-dispatch`, calls `startServedRunner` (registration retries every five seconds), journals `runner-started` to move the row from `dispatched` to `running`, and waits with `awaitOwnedRun` on the `cancel` signal, the open `callArm` and the total deadline — no status read. A usable call result is converted with `kgRefreshReportFrom`, the runner is ended, and the report is taken in with `acceptOwnedRunReport`. Every exit that had a runner calls `endServedRunner` once, before `FlyMachineProfile.release`: it cancels the open call, stops the machine (a kept Fly machine is stopped, never destroyed) and removes the deployment. A dispatch journaled before the deploy has no mark and keeps the callback/watch path, as does GitHub Actions.

The SDK's console logger reads `RESTATE_LOGGING` once, when `@restatedev/restate-sdk` first loads, and defaults to INFO (one line per invocation step). `src/restate/log-level-boot.ts` is a side-effect module that sets `process.env.RESTATE_LOGGING` to `resolveRestateLogLevel(...)`, so the orchestrator defaults to WARN and `RESTATE_LOGGING` overrides it. Because of the module-load constraint it must be the first import of `src/index.ts` (every later `src/restate/*` import loads the SDK) and must never import a module that imports the SDK; `src/__tests__/restate-log-level-boot.test.ts` guards the order. The resolver and its handling of unknown names live in `src/restate/log-level.ts`.

#### Request identity (AII-976)

Loopback binding is no longer the only control on the SDK endpoint. On `start()`, `RestateSidecar` generates an ED25519 key pair under the Restate data directory when `request-identity-private.pem` is absent (mode 0600, written once; the Fly volume keeps it across boots), passes its path to the server as `RESTATE_REQUEST_IDENTITY_PRIVATE_KEY_PEM_FILE`, derives the compact `publickeyv1_…` public key from the PEM, and exposes it as `sidecar.identityKey` (one boot log line names it). `main()` hands that key to `startRestateEndpoint`, which passes it to the SDK as `identityKeys`, so every registered service rejects a request the server did not sign (401). For an external server (the test runtimes), `RESTATE_IDENTITY_KEY` supplies the public key instead; with neither, the endpoint accepts unsigned requests and logs that once. A corrupt key file is regenerated (one warning), a key that cannot be prepared keeps the sidecar down (restate-dependent routes answer 503), and there is no unsigned mode on the sidecar path.

`ingressPrivate: true` is set on the handlers only other services call — `KgRefresh.run`, `KgRepo.hold`, `KgRepo.release`, `KgRepo.expire`, `KgRepo.watch`, `KgRepo.acquireSwitch`, `KgRepo.releaseSwitch`, `KgRepo.watchSwitch`, `KgRepo.recordDryRunOutcome`, `FlyMachineProfile.set` / `GhaRunProfile.set` / `claim` / `attach` / `release` / `expire` — so the ingress answers 400 for them. The pilot handlers are not yet marked.

#### Late readiness (AII-724)

A readiness timeout no longer ends the sidecar's lifecycle. `start()` still resolves its original boolean at the `pollTimeoutMs` deadline — `main()`'s call to `start()` is unchanged and boot remains gated on Restate serving — but `RestateSidecar` keeps polling the same child in the background after that deadline instead of giving up on it. Two things can happen next, each logged and reported exactly once: the child later answers healthy (`[restate] sidecar ready after degraded period …`), or it exits (`[restate] sidecar exited (code=…, signal=…)`, read off the `"exit"` event rather than `"close"`, so the message does not wait on a lagging stream-drain event).

`whenReady(): Promise<boolean>` is how a caller observes that eventual outcome — it resolves once for the child spawned by the most recent `start()`, `true` on ready (immediate or delayed) and `false` on exit, missing binary, or `stop()`. `main()` attaches its continuation to `whenReady()` right after `start()` returns (§ "Boot sequence") — that single attachment covers both an immediate ready (the promise is already settled) and a delayed one, because `createRestateRegistrationGate`'s latch makes calling `attempt()` from that continuation idempotent regardless of when it fires.

`restart()` (`stop()` then `start()`, mirroring `KgSidecar.restart()` at `src/kg-sidecar.ts:179-182`) is the only re-spawn path. No admin route calls `restart()`. An unattended child exit or error stops the orchestrator with exit code 1; Fly restarts the machine and runs boot again. `stop()` clears the background poll timer and resolves any pending `whenReady()` to `false` before tearing down the child, so a `stop()`/`restart()` during a degraded period cannot leave an orphaned timer polling a child that is no longer current.

**Status contract.** Sidecar lifecycle is reported through `src/restate/status.ts` (`setRestateStatus` / `getRestateStatus`, AII-773), a module-level state machine independent of this class: `starting` → `ready` | `timeout` | `exited` | `missing-binary`, with `timeout` able to transition to `ready` or `exited` once the background poll settles. `RestateSidecar` writes the sidecar half; `createRestateRegistrationGate` writes the registration half after each `attempt()` (§ "Health surfaces" below covers both in full).

#### Operator restart behavior

An unattended Restate exit or error after serving logs `[main] Restate sidecar exited (code=<c>); shutting down`, records and posts the normal shutdown notice, stops both sidecars, closes HTTP, and exits 1. Fly restarts the machine and reruns boot. Intentional `stop()` or `restart()` teardown does not trigger this path. A sidecar that stays alive but stops answering (a full data volume turns off Restate's log, and it does not turn it on again when space returns) is found by the `DiskSpace.check` call: 10 checks in a row with no answer (a timeout or connection error) while the disk is `pass` or `warn` log one error line and run the same exit path with exit 1 (`restateExit` in `src/index.ts`). After such a restart the orchestrator starts at once when its services are the same as before the restart, and can stay unavailable until the builds that run have ended only when they changed, because registration then declines while a Restate call of the old process is open (§ "Register the SDK endpoint without `force`"). Other ingress timeouts remain per-call 503 failures. Boot failures also exit 1, without shutdown notice/settings writes; a registration conflict instead holds boot while the 60-second retry continues. There is no admin-triggered restart for just the Restate sidecar or its endpoint registration — recovering from a stuck sidecar (`exited`, `missing-binary`, or a registration stuck at `unreachable`/`declined-conflict`) means restarting or redeploying the whole orchestrator process (the backend-outage playbook in `CLAUDE.md`, or a plain process restart on Fly). A fresh process re-runs the entire boot sequence above from scratch: a new `RestateSidecar` instance, a new `createRestateRegistrationGate` with its latch unset, and `status.ts` back at its honest `starting`/`not-attempted` default — so a previous process's stuck state never carries forward, and there is nothing to reset by hand before restarting. Legacy review-fix work remains independent of the sidecar. For a project with Restate review-fix active, new automatic admissions pause while the sidecar is unavailable, and existing attempts recover from the retained journal after it returns; their reservations remain held until terminal confirmation.

### Health surfaces (AII-807)

`GET /` returns HTTP 200 with top-level `status: "ok"` only when `restateCanServe` is true: the sidecar is `ready` and registration is `registered`. Otherwise it returns HTTP 503 with `status: "unavailable"`. All other body fields are unchanged; the response still includes local diagnostics. Inspect both the status code and body with `curl -i http://localhost:8080/`.

`GET /` (`src/index.ts`) and `get_tenant_health` (`src/restate/tools.ts`, over `/mcp`) both add a `restate` field, `getRestateStatus()` read verbatim — one source of truth (`src/restate/status.ts`), so the two surfaces cannot drift under a flapping sidecar the way two independently-tracked copies could. The shape:

```json
{ "sidecar": { "state": "..." }, "registration": { "state": "..." } }
```

`sidecar.state` — written by `RestateSidecar` (`src/restate/server.ts`):

| Value | Meaning |
|---|---|
| `starting` | `start()` has been called; no readiness answer yet (also the value before `start()` is ever called) |
| `ready` | The admin API answered healthy — immediately, or later via the background poll after a timeout |
| `timeout` | The initial `pollTimeoutMs` deadline passed with no healthy answer; background polling continues (may still transition to `ready` or `exited`) |
| `exited` (`code`, `signal`) | The child process exited or errored, at any point — during startup, after becoming ready, or during the post-timeout background poll |
| `missing-binary` | No `@restatedev/restate-server-<platform>` optional dependency is installed for this OS/arch; `start()` never spawned a child |

`registration.state` — written by `createRestateRegistrationGate` (`src/index.ts`) after each `attempt()`, mapping the finer-grained `register()` outcome (`src/restate/endpoint.ts`) onto this coarser contract:

| Value | Meaning | `register()` outcome(s) it covers |
|---|---|---|
| `not-attempted` | The gate has not run yet — the sidecar has never reported ready, or shutdown began first | *(none — pre-attempt default)* |
| `registered` | The SDK endpoint is registered with the admin API | `registered-no-force` (no conflict), `registered-drained-force` (conflicted, but zero non-completed invocations on the old deployment let a forced re-registration through), or `registered-no-force` with the detail `services unchanged` (an existing URI whose forced dry run answered the same manifest, so there was nothing to re-register — § "Boot sequence") |
| `declined-conflict` | A `META0004` conflict was found, or an existing URI's forced dry run showed changed services (or could not answer them), and the old deployment still has non-completed invocations (or that count could not be determined), so the gate declined to force the registration; a retry is armed and keeps checking back every 60s (§ "Boot sequence" above) | `declined-conflict` |
| `unreachable` | The admin API could not be reached, answered an unexpected error, or `startRestateEndpoint()`/`registerRestateEndpoint()` threw | `unreachable`, plus any thrown error from either call |

Both `sidecar` and `registration` are independent — a `registration.state` other than `not-attempted` implies `sidecar.state` was `ready` at some point, but the reverse is not guaranteed (the gate could still be mid-`attempt()`, or shutdown could have won the race first).

While `registration.state` is not `registered` (the boot window and `declined-conflict`), tool calls answer 503 `restate-unavailable` (§ "Register the SDK endpoint without `force`"), including `get_tenant_health`; `GET /` still returns local diagnostics during that window, with HTTP 503 and `status: "unavailable"`.

### Ports and paths — all loopback, all constants

| Listener | Address | Constant |
|---|---|---|
| `restate-server` ingress | `127.0.0.1:8081` | `RESTATE_INGRESS_BIND_ADDRESS` (`src/restate/server.ts`) |
| `restate-server` admin API | `127.0.0.1:9070` | `RESTATE_ADMIN_BASE_URL` (`src/restate/server.ts`) |
| `restate-server` node/fabric | `127.0.0.1:5122` | `RESTATE_BIND_ADDRESS` (`src/restate/server.ts`) |
| SDK endpoint | `127.0.0.1:9080` by default | `restateBindAddress()` (`src/restate/endpoint.ts`), overridable with `RESTATE_ENDPOINT_HOST` / `RESTATE_ENDPOINT_PORT` |

None of the four is an admin-UI setting — every consumer is a same-machine peer, so there is nothing for an operator to point elsewhere (ADR 023). The fabric port (`bind-address`) defaults to `0.0.0.0:5122` upstream and was the one listener not already on loopback until it was pinned here — on Fly, an all-interfaces port is reachable over the private network.

`RestateSidecar` passes the bind addresses and the data directory to `restate-server` through its config-rs environment convention (`RESTATE_<SECTION>__<KEY>`, verified with `--dump-config` against the installed `@restatedev/restate-server` version):

- `RESTATE_INGRESS__BIND_ADDRESS` → the `ingress.bind-address` config key
- `RESTATE_ADMIN__BIND_ADDRESS` → the `admin.bind-address` config key
- `RESTATE_BASE_DIR` → the top-level `base-dir` config key, set to `restateDataDir()`
- `RESTATE_BIND_ADDRESS` → the top-level `bind-address` config key (the fabric port, above)

### Restate UI through the orchestrator (AII-1261)

Admins reach the Restate UI without `flyctl`: `src/restate/ui-proxy.ts` (`handleRestateUiRequest`, dispatched in `handleRequest` before the admin route block) forwards an allowlist of root paths to the loopback listeners. No new listener is opened. The UI cannot live under a path prefix (its router base is `/ui/`), so the paths are at the orchestrator's root. Decision record: [ADR 040](adr/040-admins-reach-the-restate-ui-through-the-orchestrator.md).

| Incoming path | Forwarded to |
|---|---|
| `GET`/`HEAD` `/ui`, `/ui/*` (other methods 405) | admin API (9070), path unchanged |
| `GET /health`, `/version`, `/services`, `/services/*`, `/deployments`, `/deployments/*` | admin API |
| `POST /deployments` | admin API |
| `POST /query` | admin API once the AII-1287 scrub row exists and this process's legacy-token check has confirmed none left (AII-1306); before that 403, no upstream |
| `/invocations/*` (any method) | admin API |
| `POST /admin/restate/ingress/KgRefresh/<key>/(decide\|status)`, also under `/restate/call/` and `/restate/send/` or with a `/send` suffix | ingress (8081), the prefix removed |

Any other path or method is not handled and the orchestrator's routing continues. Everything else under `/admin/restate/ingress/` answers 403 and reaches no upstream. The ingress is deny-by-default because it was loopback-only before this door: `Operator`'s handlers are not `ingressPrivate`, and `issue` and the other write handlers could plant a token family for any client id, and `KgRefresh.report`/`progress`/`cancel` rely on the runner-token check in the callback route. `<key>` must match `^[A-Za-z0-9._-]{1,128}$`. A handled path containing `..`, `//`, or an encoded `%2e`, `%2f`, or `%5c` (any case) answers 400.

- **`/query` is gated on the scrub row and this process's check (AII-1286, AII-1299, AII-1306).** `POST /query` can read `state` and `sys_journal`, which held raw refresh tokens before AII-1287. After the role check, the proxy reads `operator_legacy_scrub_completed_at` (`getOperatorLegacyScrubCompletedAt()`) on every request, with no cache. It also needs `isOperatorLegacyCheckConfirmed()`, an in-memory flag that starts `false` and turns `true` only when this process's scrub check ends with no legacy token left, so a row left by an earlier boot does not open `/query` after a rollback and roll-forward. No row, an unreadable settings table, or an unconfirmed check answers 403 "the cleanup check has not run in this process" and reaches no upstream; with both, an admin's request goes to the admin API. The row appears on a deployment's first boot on the AII-1287 code, so the gate opens without a restart or a manual step. A `user` session still gets 403 and no session 401.
- **Advertised ingress address.** When `OAUTH_REDIRECT_BASE_URL` is set, the sidecar gets `RESTATE_INGRESS__ADVERTISED_ADDRESS=<base>/admin/restate/ingress/`, so the playground calls the gate rather than the loopback ingress. Unset (local dev) keeps the default, and the playground cannot reach the ingress. The UI caches the value, so a deploy that changes it needs a hard refresh. The orchestrator's own calls keep `RESTATE_INGRESS_BASE_URL`.
- **Role rule.** Every handled path runs `authenticateAdminRequest`: no session is 401, an unavailable access list is 503, and a role other than `admin` is 403. Page grants never apply.
- **Header stripping.** `cookie`, `authorization`, the hop-by-hop headers (`connection`, `upgrade`, `keep-alive`, `te`, `trailer`, `proxy-*`) and `x-forwarded-*` are removed from the forwarded request; `set-cookie` and `access-control-*` are removed from the response, which carries `x-content-type-options: nosniff`. Cookie and authorization are removed because the ingress journals request headers and bodies (§ "The ingress journals request and response bodies") and a session token must never reach a journal.
- **Logging.** Every request under `/admin/restate/ingress/` (any method, allowed or denied) and each other handled request that is not GET, HEAD, logs `[restate-ui] <email> <METHOD> <path>`, including `POST /query` whether or not the gate is open. The UI polls `/query` about once a second, so an open tab logs a line each time.
- **Reserved paths.** An orchestrator route under `/ui`, `/health`, `/version`, `/services`, `/deployments`, `/query`, or `/invocations` would collide.

### Journal queries and the Restate UI (AII-1128)

The admin-only `get_run_details` MCP tool reads call and journal metadata and failure text (cut to 2,000 characters) for one run from Restate, and never a stored input, result or state value. Failure text has no credential removal, so the rule that a handler never puts a credential in an error also protects this tool. A reply without `stepId` also carries `modelCalls`, read from SQLite rather than Restate: one entry for each `model_invocation_attribution` row of the job's dispatch id, in stored `rowid` order (not always the order of the calls), each with its `providerUse` rows (`null` when none). The provider error text in those rows is redacted when recorded and cut to 200 characters. Workflow records remain for the retention setting (14 days by default). The `Runner_<key>` call sets no retention of its own and can disappear earlier.

The admin API is loopback. `runIntrospectionQuery` and `sqlQuote` in `endpoint.ts` query `sys_invocation` for the deploy drain (`queryNonCompletedInvocations`). The Restate UI door forwards `POST /query` to admins once the AII-1287 scrub row exists and this process's legacy-token check has confirmed none left (AII-1306), and refuses it before that (§ "Restate UI through the orchestrator", ADR 040, AII-1286, AII-1299). The orchestrator has no journal route: `GET /api/restate/journal` answers 404 (AII-1265), and there is no `journal` page grant (removed from `PAGE_ROUTES`, AII-1262). Journal viewing is through the Restate UI (§ "Reading a run's journal").

### Sidecar environment is an explicit allowlist, never `...process.env` (AII-728)

`RestateSidecar.start()` builds the spawned child's environment (`childEnv`, `src/restate/server.ts`) from an explicit allowlist rather than spreading the orchestrator's full `process.env`: the sidecar is a separate binary with no business seeing the GitHub App key, ticketing credentials, or anything else the orchestrator process holds. The allowlist is:

- `PATH`, `HOME`, `TMPDIR`, `TZ` — the process-hygiene basics a spawned binary needs, forwarded verbatim from `process.env` when set.
- Every `RESTATE_*` key, in two layers: any `RESTATE_*` key already present in `process.env` is forwarded by prefix match first (an operator-set override), then the six fixed constants above (`RESTATE_INGRESS__BIND_ADDRESS`, `RESTATE_ADMIN__BIND_ADDRESS`, `RESTATE_BASE_DIR`, `RESTATE_BIND_ADDRESS`, `RESTATE_DEFAULT_NUM_PARTITIONS`, `RESTATE_ROCKSDB_TOTAL_MEMORY_SIZE`) are applied on top, so a same-named operator override can never shadow one of them.

Nothing else crosses. A decoy credential set anywhere else in `process.env` (an AWS key, the GitHub App private key, an npm token) never reaches the child.

### Memory

Measured in the built image with `docker run --memory 1g` (2026-09-17): 881 MiB container total with Restate's defaults (24 partitions, 2 GiB RocksDB budget), ≈ 480–490 MiB with `RESTATE_DEFAULT_NUM_PARTITIONS=4` and `RESTATE_ROCKSDB_TOTAL_MEMORY_SIZE=256 MB` (both set in `src/restate/server.ts`'s child environment). The partition count is fixed the first time Restate provisions its data directory — set it before the first deploy, not after; changing it later has no effect on an existing `RESTATE_BASE_DIR`. The Fly Machine size for these numbers is the operator's decision, not this code's (ADR 023 amendment). Decision 2026-09-17: `fly.toml` sets `memory = "2gb"` — the orchestrator and Restate idle at ≈ 585 MiB together and the KG sidecar adds 300–400 MiB, which left no headroom in 1 GB.

### Data directory

`restateDataDir()` resolves the embedded store's location: `RESTATE_DATA_DIR` when set, else the dedup DB's directory plus `/restate` — `/data/restate` on Fly, `./restate` locally (`.env.example`). `.gitignore` excludes `restate/` so a local run's store never gets committed.

### Local image boot check

To confirm the loopback-only claim inside the built image rather than trusting the source:

```bash
docker run --rm -d --name ai-implement-boot-check <image>
sleep 5
docker exec ai-implement-boot-check sh -c "ss -ltnp 2>/dev/null || netstat -ltnp"
docker port ai-implement-boot-check
docker stop ai-implement-boot-check
```

Expect the ingress, admin, fabric, and SDK-endpoint ports (8081, 9070, 5122, 9080) to show a `127.0.0.1` local address inside the container, and `docker port` to publish none of them — a listener on `0.0.0.0` or a published port is the regression this check exists to catch.

### `npm run dev` and `npm run dev:run`

`npm run dev` spawns the Restate sidecar the same way boot does, with its data directory under `./restate` (see `CLAUDE.md` § Running locally). `npm run dev:run`'s mounted-workspace harness does not start it — that path exercises one runner container against a target-repo checkout, not the orchestrator process.

The sidecar automatically selects TCP listeners on macOS, regardless of checkout or data-directory path length, and on other platforms when the resolved absolute `<dataDir>/<hostname>/ingress.sock` path exceeds 100 UTF-8 bytes. Long checkout paths therefore need no `RESTATE_DATA_DIR` workaround. `RESTATE_DATA_DIR` still controls where the embedded store lives; see § "Boot sequence" for listen-mode selection and reason logging.

## The Operator object

`Operator` (`src/restate/operator-object.ts`, AII-709) is a Virtual Object, one instance per OAuth client id, that is the refresh-token authority for the MCP human identity path. It is not a workflow — there is no run kind here — but it is the first piece of the MCP identity surface to move onto Restate, ahead of any run-kind migration, because the problem it solves (two callers racing one piece of durable state) is the same shape ADR 017 names as Restate's fit.

**Handlers and state table.** `issue`, `refresh`, and `revoke` are `exclusive` — mutual exclusion is the point, since two racing `refresh` calls for the same client must observe each other's writes rather than both reading the pre-rotation state. `describe` and `identity` are `shared`, since a read has no reason to queue behind the others. `identity` returns `{ email, sub, provider, expiresAt }` — no hash — and exists so `RestateRefreshAuthority.rotate` can read the identity behind a client id before touching anything durable; it is kept separate from `describe` (AII-714, backing `get_session_identity`'s `refresh` field) rather than extending it, so `describe`'s response shape stays exactly what that caller already relies on. State:

| Key | Written by | Holds |
|---|---|---|
| `email`, `sub`, `provider` | `issue` | The identity this client id belongs to |
| `family` (`FamilyState`) | `issue`, `refresh` | `currentHash`, `previousHash`, `rotatedAt`, `expiresAt` |

`issue` fully replaces state, including a fresh `family` with `previousHash: null` — a second sign-in on an already-active client id always wins, unlike `refresh`'s careful two-hash handling. `revoke` clears all state with `ctx.clearAll()`, so a subsequent `issue` on the same client id starts from nothing — a new sign-in after a prior `revoke()` works because there is no state left to conflict with, not because of any flag `issue` resets.

**The grace window.** `refresh` keeps the current hash and exactly one previous hash. A presentation of the current hash rotates and returns the new pair. A presentation of the previous hash within `GRACE_MS` (30 seconds, **inclusive** of the boundary — exactly 30,000ms since rotation still counts) returns the *same* pair the rotation already produced, rather than rotating again. One tick past the boundary, the same presentation is replay and clears state. An unknown hash is also replay, but leaves a live family untouched — nothing to revoke, and a forged or stale presentation must not wipe out a concurrent, correct caller's state. `decideRefresh` is this branch factored out as a pure function of state and time, unit-tested in the default suite (including both sides of the grace-window boundary) rather than against a real 30-second wait.

**Hashes only, in and out (AII-1287).** The ingress journals request and response bodies and the Restate UI proxy can read state and journals, so no raw refresh token is ever stored in Restate or passed to a handler. The orchestrator derives the next token itself (`deriveNextRefreshToken`: HMAC-SHA256 of the presented token under a key from HKDF over `GITHUB_APP_PRIVATE_KEY`, which the sidecar's environment allowlist excludes) and sends `refresh` only `{ presentedHash, nextHash }`. `rotate` stores `currentHash = nextHash`. Concurrent callers converge because they derive the same token, and a `concurrent` call is answered `ok` only when its `nextHash` equals `currentHash`; otherwise `unavailable` (503) with nothing cleared, which covers a legacy family and a key change inside the grace window. `ctx.rand` is not used: it is seeded from the invocation id, which is not secret.

**Legacy-token scrub plus purge.** On every boot, after the endpoint registers (`onRegistered`, `src/restate/operator-legacy-scrub.ts`), the step first returns without any call or row write unless the sidecar is `ready` and registration is `registered` (the `callTool` rule, AII-1305; `onRegistered` also fires for `unreachable`, where an old deployment lacking `dropLegacyToken` would pin the call and recreate the AII-1281 deadlock), logging one line, and the next boot or successful registration retries; then it queries `state` for families that still hold a `currentToken`. With the settings row `operator_legacy_scrub_completed_at` present and none found, it leaves the row alone but still purges every completed `Operator` invocation before the in-memory flag opens `/query` (AII-1310: a journal written by a rolled-back image can hold a raw token even when no family state does; a purge failure leaves the flag `false` and the row in place). Otherwise (row absent, or present with a token found, which happens after a rollback to a pre-AII-1287 image wrote raw tokens again, AII-1301) it deletes the row first, which closes `/query` at once because the proxy reads the row per request, then: every family whose state still holds a `currentToken` gets the exclusive `dropLegacyToken` handler (it removes only that field); every completed `Operator` invocation is purged (`PATCH /invocations/{id}/purge`, so old journals go too); then the row is written with the ISO time (`getOperatorLegacyScrubCompletedAt()` reads it; AII-1299 reopens `/query` on it). Any failure after the row is deleted logs and leaves no row, so `/query` stays closed and the next boot retries. `/query` stays closed from process start until this step confirms no legacy token (AII-1306): the in-memory flag `isOperatorLegacyCheckConfirmed()` is set when nothing is found with the row present and the purge succeeded, or after the scrub, purge and row write all succeed; a failed state query, a skipped step (the sidecar is not `ready` or registration is not `registered`; after `declined-conflict` the step does not run at all, so the flag also stays `false`) or a failed scrub leaves it `false`, and finding a token drops it back to `false`. Raw `refresh` journals with no matching family state are not detected. Nobody has to sign in again.

**`RestateRefreshAuthority`** (same file) implements the `RefreshAuthority` seam (AII-707, `src/mcp-identity.ts`) as a thin ingress HTTP client and is the default authority for `src/mcp-oauth.ts`'s refresh grant.

**Check before write, mirroring `SqliteRefreshAuthority` (AII-718).** `rotate` reads identity first (the `identity` handler above — a shared, non-mutating call), then runs the allowlist re-check, and only then calls the exclusive `refresh` handler, which is the one durable write in the whole path, followed by the SQLite access-token insert. A durable rotation must be the last fallible step: rotating first and checking after (the original order) meant that if the allowlist read or the insert failed post-rotation, the client had already lost its current refresh token and got a 503 with nothing to retry against — its retry presented the now-previous hash, and once that landed outside `GRACE_MS` it was indistinguishable from replay and wiped the family, forcing a re-sign-in. Reordering means a failed check leaves the family untouched, so a retry presents the same still-current hash and just succeeds. The allowlist is a SQLite-backed, poll-refreshed cache (`src/access-entries.ts`) with no reason to become object state, and this re-check is the same revocation path `SqliteRefreshAuthority.rotate` runs: an unreadable list defers (`unavailable`, no revocation), an identity the list no longer admits gets its family revoked through the object's own `revoke` handler. The window between the identity read and the rotation is accepted, not closed — the allowlist can change in between, same as `SqliteRefreshAuthority`'s pre-existing window between its own read and write.

The one fallible step left *after* the durable rotation is the SQLite insert — a `SQLITE_BUSY` there cannot be retried by re-running `rotate` (the family has already moved), so it is the `GRACE_MS` window's job: a client retry inside the window presents the pre-rotation hash and `decideRefresh`'s "concurrent" branch hands back the same pair, rather than treating it as replay.

Each internal call never throws: a connection failure, a non-2xx response, or an unparseable non-empty body all resolve to `{ status: "unavailable" }`. `handleMcpTokenRequest` distinguishes two causes at the HTTP layer: the identity read or the rotation call itself failing (Restate unreachable) maps to `503 { error: "restate-unavailable" }` with no fallback authority (AII-687 decisions 2 and 4); the allowlist read failing after a successful identity read maps to `503 { error: "temporarily_unavailable", error_description: "Access control is unavailable" }`, matching what `SqliteRefreshAuthority` answered for the same outage before this object existed. `void` handlers (`issue`, `revoke`) answer with an empty body on success — the client treats an empty 200 body as success, not a parse failure.

## The ChatGptPlanAccount object

`ChatGptPlanAccount` (`src/restate/chatgpt-plan-account.ts`, AII-1200) is a Virtual Object, one per account profile id, that renews a hosted ChatGPT plan refresh token. OpenAI rotates the refresh token on every refresh, so refreshes of one session are serialized by its exclusive `refresh` handler. The record is stored encrypted in the session store (`readPlanRecord` / `writePlanRecord`, owner generation fixed at 1, compare-and-set on the sequence, newest 3 rows kept). Plaintext exists only inside the one `ctx.run("refresh")` closure, which runs with `maxRetryAttempts: 1` (a retried refresh with a rotated token is `refresh_token_reused` and ends the session) and returns only `{ outcome, nextAt }`. Object state holds `{ lastOutcome, lastAttemptAt, nextAt }`; no token reaches the journal, state, or a log line.

After each run the object sends itself a delayed `refresh` carrying `scheduledFor: nextAt`; a scheduled run whose `scheduledFor` no longer matches state is a superseded timer and does nothing, so a `requested` refresh (`requestChatGptPlanRefresh`) does not multiply timers. `transient` retries in 2 minutes; `reauth_required`, `invalid_client`, and `missing` schedule nothing. A corrupt record maps to `reauth_required`, an unavailable key to `transient`. A crash between OpenAI's rotation and the store write loses the session; the profile then needs a new sign-in. The bound object uses a fail-closed store until a session key provider is provisioned.

## The KgSidecarHealth object

`KgSidecarHealth` (`src/restate/kg-sidecar-health.ts`) is a Virtual Object with one key, `sidecar`, no state, and one exclusive handler, `check`. It runs the existing KG sidecar probe (`probeWithTimeout`) in one `ctx.run("probe")` step and returns the `SidecarHealth` record, which is therefore in the journal. Exclusive means a second `check` queues behind the first, so this object never runs two probes at once.

A passing probe also runs `ctx.run("notify-recovery")`, which posts `✅ KG sidecar serving again` only when a successfully delivered boot notice warned about the sidecar. The pending warning is process-local and consumed after successful delivery; completed notification steps are not repeated on replay. The production probe returns `null` and sends nothing when `isKgUnavailable()` is false and no recovery notice is pending, so a `check` queued after a recovery is a no-op. `checkKgSidecarHealth()` is the poll-loop caller, under the same `kgScheduleBound` guard as `checkPipelineSchedules`: one one-way `POST KgSidecarHealth/sidecar/check/send` per cycle while the sidecar is unavailable or a recovery notice is pending. It makes no call during a deploy hold or unless the sidecar is `ready` and registration is `registered`, and a failed call logs one line and never throws.

## The DiskSpace object

`DiskSpace` (`src/restate/disk-space.ts`) is a Virtual Object with one key, `volume`, one state value, `reported`, and one exclusive handler, `check`. It reads the data volume (`readDiskSpace`, `src/disk-space.ts`) in one `ctx.run("read-disk")` step and ends when the state is neither `warn` (below 20% free) nor `fail` (below 200 MB free), so a healthy or unreadable volume neither notifies nor clears `reported`.

When the state is `warn` or `fail`, `check` compares it with `reported` (`{ state, at }`, where `at` is `ctx.date.now()`), the state and time of the last message. It ends when the report is less than 24 hours old and the new state is not worse; `fail` is worse than `warn`, so an escalation always sends. Otherwise it runs one `ctx.run("notify")` step with `maxRetryAttempts: 3`, then stores `reported` with the current state and `ctx.date.now()`. The step writes one log line and, when `NOTIFY_WEBHOOK_URL` is set, posts the same text through `notifyText` with a 10-second abort limit: the app name (`FLY_APP_NAME`, else `orchestrator`), the state, free and total sizes, and the fix — extend the volume, on Fly with `fly volumes extend`. A send that exhausts its three attempts fails the invocation and stores nothing; the next poll sends a fresh `check`.

`checkDiskSpace()` is the poll-loop caller, run every cycle before the cycle deadline and outside the `kgScheduleBound` guard. It acts whenever `restateCanServe()` is true, for every disk state and also during a deploy hold (only Restate ends a hold, so a Restate that becomes stuck during a deploy must still be found), and sends one one-way `POST /DiskSpace/volume/check/send` with a 10-second limit. It sends nothing while Restate is not ready. It never throws. A check has no answer when the request itself fails (a timeout or connection error): that logs one warning and adds 1 to an in-memory count. Any HTTP answer, also an error status, and any cycle that sends nothing because Restate is not ready, set the count to 0. At a count of 10 or more, and a `pass` or `warn` disk in this cycle, it logs one error line and calls `onStuck`, which `poll` connects to the exit handler, so the orchestrator restarts and Fly starts it again. With `fail` or `cannot-verify` it does not, because a boot on a full disk fails; the count carries on, so the first cycle with space restarts. After the restart the orchestrator starts at once unless its services changed; only then can it stay unavailable until the builds that run have ended.

The state lives in Restate, so a restart or deploy does not repeat a message, and the object needs no timer, retry loop or memory of its own. The handler does not run on a full volume, which is acceptable: it reports at 20% free and again at 200 MB free, while Restate still works, and `GET /` shows the state after that. On an existing volume of about 1 GB, the first report is `fail` at 200 MB free, because 20% of 1 GB is about the same 200 MB.

## The MachineReaper object

`MachineReaper` (`src/restate/machine-reaper.ts`) is a Virtual Object with one key, `fly`, one state value, `endedAt`, and one exclusive handler, `sweep`. It destroys the machines in the Fly sessions app that no run still owns: an orphan that no job row names and no launch still holds, a durable runner past its `durable_until`, and the machine a finished Restate run left behind once its admission is released. It skips destroyed machines and machines stamped for another orchestrator. The rules are `decideReaperAction` (`src/reaper.ts`), a pure function of the machine and the facts read for it; [implementation-lifecycle.md](implementation-lifecycle.md) (D23a) and [fly-machine-lifecycle.md](fly-machine-lifecycle.md) say what each rule is for.

`sweep` runs every read and side effect in a journaled step with `maxRetryAttempts: 3`. The `list` step reads the sessions app and its machines, without their env. For each machine, `facts-<id>` reads its job row, projected without the machine nonce, and the admissions that bear on it. Each destroy is two steps, `destroy-<id>` and then `record-<id>`. A destroy goes to the app its sweep listed, and under dry run it only logs its `[reaper]` line. For `durable-expired` it first reads the machine again and keeps one whose current metadata no longer qualifies: the sweep decided from the listing it journaled, and `FlyMachineProfile` can hand the machine to a new run in the meantime, whose launch replaces the stamp. The record writes a `reaper_actions` row (marked as a dry run under `REAPER_DRY_RUN`) only for a confirmed destroy, so a destroy that fails leaves no row and the next sweep tries again. The row is keyed by the sweep's invocation id and the machine id (`action_key`) and timed by the machine's journaled facts, so a record step that runs again after its write adds no second row. A `list` that fails every attempt logs one line and ends the sweep. Once every machine is judged, the sweep takes one journaled `ctx.date.now()` and sets both `endedAt` and the in-memory last-sweep time that `/admin#reaper` shows from it, so a replay sets the same time again. When a live sweep confirmed more destroys than `REAPER_ALERT_THRESHOLD` (default 10) and `NOTIFY_WEBHOOK_URL` is set, a `burst` step sends the burst alert; its failure is logged.

`sweepMachines()` is the poll-loop caller, run every cycle before the cycle deadline, beside `checkDiskSpace`, so a tracker or monitor read that stalls never holds it back. It makes no call without a Fly sessions token and app, or while `restateCanStartWork()` is false (not serving, or a deploy hold), and otherwise sends one one-way `POST /MachineReaper/fly/sweep/send` with `{ sentAt }` and a 10-second limit. It never throws; a failed call logs one warning. Sweeps run one at a time, and one whose `sentAt` is at or before the stored `endedAt` returns at once, since the sweep it waited behind has just judged every machine. `main()` binds the object as `machineReaperFor(() => reaperConfig(config))`, and each function reads the config when its step runs, because the sessions app comes from the runner-backend cache, which fills only after the object is bound.

Boot runs no Fly pass of its own: the first poll's sweep, sent right after boot's reconciliation, covers the machines a restart left.

## The SetupChecks object

`SetupChecks` (`src/restate/setup-checks.ts`) is a Virtual Object with one key, `orchestrator`, that keeps the last setup-check run in its state (`lastRun`). `run` is exclusive: it runs the whole check list in one `ctx.run("run checks")` step, stores the result with `ctx.set`, and returns it, so a second run waits behind the first. `get` is shared: it answers the stored run, or `null`, and never waits behind a run in progress. The checks read the server's own state, with Restate's status from `getRestateStatus()`.

`runProject({ project })` is exclusive too. A Virtual Object's exclusive handlers share one queue per key, so any exclusive handler waits behind any other on the same key, and only `get` runs beside them. It runs one saved project's checks in one `ctx.run("run project checks")` step, merges them into `lastRun` with `mergeSetupCheckRun` (`src/setup-checks/index.ts`; what a merge replaces is in [setup-checks.md](setup-checks.md#in-a-running-orchestrator)), stores and returns the merged run, and never touches the full run's progress record. The project list the merge needs is read in a step of its own (`ctx.run("mapped projects")`). Every handler that stores a partial run runs every check instead, in a second step, `ctx.run("run checks")`, through the `runChecksQuietly` dependency, which shows no progress, and stores and returns that run, when nothing is stored yet or when the partial run finds a check every project's rows wait on in a state the stored run does not show (`partialRunNeedsFullRun`; the cases are in [setup-checks.md](setup-checks.md#in-a-running-orchestrator)). A key no mapping holds answers `null` rather than throwing inside the step, which Restate would retry without end.

`runOrchestratorWide` (exclusive) runs every check whose rows no one project owns and merges them in the same way; boot calls it once Restate serves. `recheck({ id, project?, cause? })` (exclusive) runs one check again for a runtime failure, with the checks its rows wait on and theirs in turn, each in its own step and merged as it answers, and keeps when each was rechecked in state (`recheckedAt`, pruned to the hour) to hold a repeat of any of them for an hour; the journaled clock (`ctx.date.now()`) dates it. What each runs and when is in [setup-checks.md](setup-checks.md#when-the-checks-run-on-their-own). The production dependencies are `createProductionSetupChecksDependencies()`, which narrows each run's context to the one saved project it names.

The run sits in the journal three times (the step's result, the state write and the output), with each check's detail and fix. No check writes a secret's value (ADR 047), and a Restate-tier test (`setup-checks.restate.test.ts`) runs the real list with every secret set to a sentinel and searches the stored run and every journal row for it.

`get_tenant_health` reads `get` through its own context and shows a summary without detail or fix. Everything else reaches the object through one ingress client, `createSetupChecksIngressClient()`, a method per handler, which refuses before the call unless `restateCanServe()`: `read` calls `get` and `start` sends `run` (`POST /SetupChecks/orchestrator/run/send`), each bounded at 10 seconds, so the Setup route answers once Restate accepts the invocation and never waits for the run; `runProject` and `runOrchestratorWide` are calls, bounded at 60 seconds, since their callers use the merged run; `send` and `recheck` are sends, for the change detector and runtime failures. Whether a handler is reached by a call or a send is the caller's choice, not the handler's. While the run goes, each check records its rows in the orchestrator's memory as it finishes (`runSetupChecksWithProgress`, `src/setup-checks/index.ts`), outside the journal; `run` clears that record in a `finally` once the result is stored, so the admin route always reads either the run or its progress. The start claims that record before its send (`claimSetupCheckRun`), since `run` publishes progress only once it begins: a second start in between finds the claim and answers `busy`, which the route returns as 409, and a send that fails releases the claim. A restart mid-run loses the record, and a retried run starts a fresh one. The surfaces and who sees what are in [setup-checks.md](setup-checks.md#in-a-running-orchestrator).

## A self-deploy never keeps an invocation open across its own restart

`SelfDeploy` (`src/restate/self-deploy.ts`, [ADR 046](adr/046-self-deploy-is-a-restate-object-that-never-spans-its-own-restart.md)) replaces the machine that runs this orchestrator's Restate server, so the rule is the same as the KG hold's: no invocation stays open across the restart. The drain (`queryNonCompletedInvocations`) and the boot registration both count every invocation that is not `completed` and not `scheduled`. A `ctx.sleep` inside one deploy workflow would keep it open and block both. So each step (`start`, `checkDrain`, `apply`, `verify`) is a short handler that hands over with a delayed send, and only a `scheduled` call exists between steps. `apply` schedules `verify` before it changes the image and returns before Fly stops the machine; `verify` runs on the new code. Do not add `ctx.sleep` or a long-running call to this object.

## Pipeline schedules

`PipelineSchedule` (`src/restate/pipeline-schedule.ts`, AII-1431, [ADR 042](adr/042-a-pipeline-schedule-is-a-due-or-fired-state-checked-by-the-poll-loop.md)) is a Virtual Object, one per scheduled pipeline, that fires the pipeline once a day at a local time. Restate 1.7.10 has no native cron, and a delayed self-send brings back cancel-and-re-arm, so a schedule is a state: each day has one occurrence, and `lastFiredOccurrence` records whether it fired. The poll loop is the tick. KG refresh is the first consumer (AII-1432; `docs/issueless-runs.md` § Reserve and dispatch).

State (one key, `state`): `enabled`, `time` (`HH:MM`), `zone` (IANA), `lastFiredOccurrence`, `lastStartedRunId`, `lastResult` (`started`, `refused`, or `replaced`). Empty state is "off" for a pipeline with no `defaults`. For a pipeline with `defaults` (`{ time, zone }`), the first `check` stores an enabled schedule with `lastFiredOccurrence: null`, so the latest occurrence is due at once; a stored state, on or off, is never replaced by the defaults. `get` answers `null` while no state is stored. There is no `seed` handler. The tools service is the only door to `set`: `set_pipeline_schedule` (admin) and `get_pipeline_schedule` (user, answers `{ pipeline, schedule, nextOccurrence }`; `schedule` is `null` when no state is stored). A 400 from the object comes back as a `{ status: 400, body: { error } }` answer. `PipelineSchedule` is bound only with the KG services, so when no KG composition is bound both tools return before any object call: `get` answers `schedule: null, available: false`, `set` answers `{ status: 501, body: { error: "kg-source-repo-not-configured" } }`.

| Handler | Kind | Does |
|---|---|---|
| `get` | shared | The state, or `null`; plus `nextOccurrence` when the schedule is on |
| `set` | exclusive, `ingressPrivate` | Merges `{ enabled?, time?, zone? }`; a bad value or a key outside `deps.pipelines` is a 400 with state unchanged. Turning on, or changing `time` or `zone`, marks the latest past occurrence as fired, so a 03:00 schedule turned on at 14:00 does not fire at once |
| `check` | exclusive | With no state and a pipeline with `defaults`, stores the default schedule and goes on with it. The only handler that calls the pipeline's `busy`, `replace`, or `fire`, and it records the answer in the same handler |

`check`, when the schedule is on and the latest occurrence differs from `lastFiredOccurrence` (due):

| `busy` read | Holder is `lastStartedRunId` and awaits a decision | `fire` answer | Result |
|---|---|---|---|
| busy | no, or the pipeline has no `replace`, or that run was already replaced | | nothing; still due |
| busy | yes, not yet replaced | | `replace(holder)` once; `lastResult = replaced`; still due |
| free | | `started` | fired; `lastStartedRunId` set |
| free | | `busy` | nothing; still due (the worker became busy between the read and the start, or the pipeline cannot start yet: KG refresh with no project) |
| free | | `refused` | fired; not retried until the next occurrence |

Off and not-due states call nothing, `busy` included, and so does an empty state of a pipeline with no `defaults`.

`latestOccurrence(nowMs, time, zone)` is pure and uses `Intl.DateTimeFormat` only. A local time inside a spring-forward gap maps to the first instant after the gap; a time that occurs twice at fall-back maps to the first; several missed days give one occurrence, the latest.

`checkPipelineSchedules(keys)` is the poll-loop caller: one POST per key to `PipelineSchedule/<key>/check`. It makes no call during a deploy hold (AII-1281) or unless the sidecar is `ready` and registration is `registered`, and a failed call logs one line and never throws.

A pipeline joins by registering its `ScheduledPipeline` (`busy`, optional `replace`, `fire`, optional `defaults`) and calling `registerPipelineScheduleContract` (`src/__tests__/restate/pipeline-schedule-contract.ts`) from its `*.restate.test.ts`: 11 scenarios on both variants, no sleeping.

## The tools service

`src/restate/tools.ts` (AII-710) hosts `orchestratorTools`, the Restate service `/mcp`'s diagnostic and write tools migrate onto one handler at a time. `tool()` wraps `restate.handlers.handler` with a `serde.zod` input/output schema and a fixed wire shape, `{ caller, args }` — `caller` (the already-verified identity and role) travels with every call instead of a bearer token, because the ingress journals request bodies durably and a credential has no business sitting in that journal; `args` is the tool's own arguments. The wrapper also carries the discovery metadata, `mcp.type: "tool"`, `mcp.role: "<user|admin>"` and `mcp.operation: "<read|write>"`, which Restate's admin API attaches to the handler's deployment record after its first invocation.

`src/restate/tools-client.ts` is the two-way shim `src/mcp.ts` calls: `discoverTools()` reads `GET /services/orchestratorTools` off the admin API and turns each handler carrying `mcp.type: "tool"` into a `tools/list` entry (projecting the wire schema back down to just the `args` shape a caller should see, and carrying `mcp.operation` as `operation` when it is `read` or `write` and leaving it undefined otherwise); `toolIsDiscovered()` answers whether a wrapped call's inner name exists, and `toolOperation()` answers that same published operation for one name. Both read one short-lived cached tool list, keyed by admin base URL for 60 seconds, so one discovery read serves many wrapped calls and both doors decide idempotency without a tool list of their own. A name missing from a fresh list causes one new read, so a tool added by a deploy works at once; a failed refresh keeps the last list (and moves its expiry out) rather than making every call pay the discovery timeout, while a readable empty list is a real answer that is not cached and removes an older one. `callTool()` posts `{ caller, args }` to the ingress at `orchestratorTools/<name>` for `tools/call`. Before either runs, `tool()`'s role assertion checks `caller.role` against the tool's declared role (admin satisfies a `"user"` tool, the same superset rule `roleAllows` in `src/mcp.ts` uses) and short-circuits to an `isError` response naming the tool and the required role — this runs inside the wrapper, so it applies to any caller that reaches the handler, not just a request that came through `/mcp`. Role is not the same thing as mutability: every handler states its own `operation` and there is no default, so privileged reads use `operation: "read"` and stay out of the write-audit path.

Both admin API and ingress calls degrade the same way: a connection failure, a non-2xx response, or an unparsable body all collapse to an empty result rather than a thrown error. For `discoverTools()` that means a migrated tool silently drops out of `tools/list` while the admin API is unreachable — the same silent-omission precedent the `kg_*` tools already follow when their own capability doesn't exist for a session. For `callTool()` it means `tools/call` on a migrated tool answers `503 { error: "restate-unavailable" }`, distinct from the tool's own `isError` responses (a forbidden role, or a handler-reported failure), which still answer `200`.

`callTool()` also refuses before contacting the ingress unless the sidecar is `ready` and the endpoint `registered` (AII-1281; `restateReady` in `CallToolDeps`, same name and meaning as the LateExternalReview hook), answering `{ status: "unavailable" }`. A deploy hold does not stop a call (AII-2448): `callTool()` makes no hold check, and the door answers 503 `restate-unavailable` only when Restate cannot serve. A tool call that a restart cuts off does not stay open: Restate kills it, or runs it once more when the new version is already up and still has the handler, so the drain cannot be pinned. A tool that starts work makes its own check: `trigger_kg_refresh` answers `{ status: 409, body: { error: "deploy-in-progress" } }` from its handler, and a workflow sync stays `pending` until the poll runs it after the hold.

A handler error is returned as an `isError` tool result by the wrapper, never retried, so `/mcp` keeps the pre-migration error behaviour. Restate's own suspension signal is not a handler error: the wrapper checks `restate.internal.isSuspendedError` before converting anything to `isError` and rethrows it unconverted, so a handler that awaits `ctx.sleep()`/`ctx.call()`/`ctx.get()` still suspends and resumes normally instead of coming back as a false failure.

## The TrackerExport service

`src/restate/tracker-export.ts` (AII-1462, [ADR 043](adr/043-a-tracker-read-is-one-restate-service-call.md)) hosts `TrackerExport`, a Restate service with one handler, `page({ team, cursor })`, that reads one page of a team's issues through `TicketingProvider.listIssuesPage` (`LinearProvider` today). The input is only `{ team, cursor }`, because Restate journals inputs and a credential must never enter the journal. The provider call runs in `ctx.run("page", …)` with 5 attempts, 1 s to 10 s apart. The handler stamps `sourceSystem` (the provider's `id`) and `team` (the mapping key) on every record, and logs `[TrackerExport] team <key> (<provider>): N issues`; an empty page is a normal answer.

Two terminal errors reach the caller, as a message prefix on the `TerminalError`: `tracker-unavailable` (unknown mapping, a provider that cannot be built or lacks `listIssuesPage`, or a missing credential; never retried) and `tracker-failed` (every attempt failed). `createTrackerExportIngressClient().page()` never throws and answers `{ ok: true, page }` or `{ ok: false, code }` with `code` `tracker-unavailable`, `tracker-failed` or `unavailable` (connection error or timeout); its 120 s timeout is above the retry window. It is not an MCP tool and is not registered on `orchestratorTools`; `src/index.ts` appends `createProductionTrackerExportServices().services` to the endpoint's service list beside `LateExternalReview`. Two routes call it through one shared client: `POST /api/runner/kg-tracker-data` (one page per call) and the admin export `GET /api/kg/tracker-data` (loops pages). Both answer a non-OK result as 503 `{ error: <code> }`; the admin handler receives the client as `AdminDeps.trackerExport` (type-only import, per the restate boundary) and answers 503 `unavailable` when none is injected.

Tests: `src/__tests__/restate/tracker-export.restate.test.ts` exports one case table run over a list of fake providers, so a new provider adds one entry.

## Durable steps in plain terms: what `ctx.run` is and why every side effect goes inside it

Restate runs a handler and writes a journal as it goes. Each recorded step holds the step's result. If the process that runs the handler dies, Restate starts the handler again from the top. This is a replay. During a replay, Restate hands back each recorded result instead of running that step again, until the code reaches the point where it stopped. Then normal execution continues.

Restate can only replay what it recorded. Plain code inside a handler is not recorded. A SQLite write, an HTTP call, a random number, a read of the clock: on replay, each of these runs again. That is how a write could run twice on the tools service before AII-717.

`ctx.run(name, fn)` is the recording wrapper. The first time through, Restate calls `fn`, stores its return value under `name`, and hands the value back. On every replay, Restate returns the stored value and does not call `fn`. One rule follows:

> Inside `ctx.run`, a thing happens once. Outside `ctx.run`, a thing happens on every attempt.

**What goes inside.** Anything that touches the world or the clock: a database write, a call to another service, a dispatch of a runner, a message to a user, a random value, the current time, a read of `process.env`. Restate offers `ctx.rand.uuidv4()` and `ctx.date.now()` for the last two; `ctx.rand` is seeded from the (non-secret) invocation id, so never use it for a credential. The `Operator` object uses only `ctx.date`. **What stays outside.** Other Restate context calls: `ctx.get`, `ctx.set`, `ctx.sleep`, `ctx.call`, a nested `ctx.run`. Those are journaled by design and are forbidden inside the closure. The closure must return a value the journal can store: plain JSON, no class instances, no functions. Compute the inputs before the call and pass them in; do not read them inside.

**Two levels of retry, two settings.**

| Level | What fails | Setting | What the tools service chose |
|---|---|---|---|
| The step | `fn` throws inside `ctx.run` | `RunOptions { maxRetryAttempts }` on the call | `1`: a failing action fails once and surfaces as a `TerminalError`, which the `tool()` wrapper turns into an `isError` result |
| The attempt | the handler's process dies, or a step exhausts its retries | `retryPolicy { maxAttempts, onMaxAttempts }` on the handler | `{ maxAttempts: 1, onMaxAttempts: "kill" }` on every tool, set once inside `tool()`: a tool call that a restart cuts off does not stay open: Restate kills it, or runs it once more when the new version is already up and still has the handler |

With no settings, Restate retries both levels for a long time with a growing back-off. That is the right default for a workflow that must finish. It is the wrong default for a request-scoped tool that a person is waiting on, which is why every tool sets the attempt level, and most writes also set the step level. A read has no side effect to journal, but it takes the attempt policy too: a read a restart cuts off would otherwise retry forever and block the next registration (ADR 025 amendment, 2026-12-15).

**How this relates to the work around it.**

- *Today, the tools service (AII-713, AII-717).* Each write is one `ctx.run` around one admin action, plus the two settings above. The Restate scenario "ctx.run runs its closure once while the code outside it re-executes on replay" in `src/__tests__/restate/tools.restate.test.ts` is the proof: under the `alwaysReplay` variant a counter inside the wrapper reads 1 and a counter outside it reads more than 1. The unit tier fakes `ctx.run` with a stub that records the name and options and calls the closure (`fakeContext` in `src/__tests__/tools.test.ts`).
- *Today, the `Operator` object (AII-709).* It has no `ctx.run` because it uses only journaled context calls: `ctx.get`/`ctx.set` for state, `ctx.date` for the clock. That is the other way to be replay-safe: touch nothing outside Restate.
- *Next, the run-kind workflows (ADR 017, AII-682, AII-684, AII-686).* A workflow is a sequence of `ctx.run` steps: dispatch the runner, record the run id, wait for the report through a durable promise, run each rail gate as its own step, revert as the compensation step when a gate fails. Because each step is recorded, a restart resumes at the last recorded step instead of dispatching a second runner. That is the whole reason ADR 017 chose an engine: the sweeps, state machines, and reapers a run kind carries today exist to reconstruct exactly this position by hand. Every step in those workflows follows the same rule as the tools service; the difference is that a workflow keeps the default retry policy, because finishing is the point.
- *Testing (docs/restate-testing.md).* Anything that only holds because of the journal is a Restate-tier test. The step logic itself, what a step does once called, is a unit test with the `run` stub.

A one-line rule of thumb for review: if a handler line touches the world or the clock, it is inside `ctx.run`; if it touches Restate, it is outside; if it touches neither, it does not matter.

## Working with Restate: patterns and pitfalls

Every rule below cost a failed run, a live-gate finding, or a discarded review to learn on the AII-687 tree. Each is enforced in code where noted; this section is the one place they are collected so the next migration does not relearn them.

### A `void` handler answers with an empty 200 body — read the text before parsing

A Restate handler that returns nothing answers a successful ingress call with an empty body, not `null` or `{}`. A client that calls `response.json()` unconditionally throws a parse error and reports success as failure. Read `response.text()` first and treat an empty 2xx body as success; parse only a non-empty body. The shared test helpers and `RestateRefreshAuthority.invoke` both do this. The AII-709 regression was a copy of the fetch helper that skipped the check and failed all 13 `issue`/`revoke` scenarios; `src/__tests__/restate/harness.ts` fixes the class once.

### A Restate cancel orphans the step it interrupts — use `explicitCancellation` where the work cannot be undone

By default a Restate cancel makes the pending `await` throw `TerminalError 409` at once, while the closure of a running `ctx.run` keeps going. AII-1296 measured it on SDK 1.17.1 and `restate-server` 1.7.10 (both harness variants): the handler caught the 409 and ran a new `ctx.run`, and the first closure still ended after it (log order `slow-start`, `caught409`, `after`, `slow-end`). So a compensation in the 409 branch overlaps the orphaned step; in `KgRefresh` that was a cleanup running while `swap` still changed the overlay and restarted the sidecar, and a cancel during `persist` overwrote a verified success.

With `explicitCancellation: true` on the handler, a cancel interrupts nothing: the step runs once and is journaled, and the handler sees the cancel only where it races `ctx.cancellation()` (through `restate.internal.ContextInternal`; call it again for each race, because the SDK returns a new promise after one resolves). `KgRefresh.run` uses it, so the start of the merge is the one point of no return (`docs/kg-architecture.md` § "Decision gate"). `ReviewFixAttempt.run` uses it too: a Restate cancel of an attempt takes the same end as its `cancel` handler — revoke, stop the runner, confirm the backend terminal, record the outcome, release as `cancelled` and send `ReviewFixPR.completed` — instead of throwing at a wait and leaving the reservation held ([review-fix pilot](restate-review-fix-pilot.md#a-restate-cancel-of-an-attempt)). The option is `@experimental` in the SDK and lives in the SDK only, not in the discovery manifest, so registration does not change. An SDK or `restate-server` upgrade must pass the `kg-refresh-workflow.restate.test.ts` AII-1296 scenarios (a Restate cancel during the merge, during a held `swap`, and between the accept and the commit) in both variants before it ships.

### A thrown handler error kills the tool call — catch it, and never swallow the suspension signal

Restate retries a handler that throws by default, but a tool has one attempt, so Restate kills a tool call whose error leaves the handler. A tool handler that lets an application error propagate therefore fails the call with no useful result for the caller, so the wrapper must catch it. The `tool()` wrapper (`src/restate/tools.ts`) catches handler errors and returns an `isError` tool result instead — but it first checks `restate.internal.isSuspendedError` and rethrows that unconverted, because a handler awaiting `ctx.sleep()` / `ctx.call()` / `ctx.get()` signals suspension by throwing, and converting that to `isError` would turn a normal suspension into a false failure. Any code that wraps a handler body in `try/catch` must re-throw the suspension error.

### The ingress journals request and response bodies — never send a raw secret through it

`restate-server` records the bytes of every ingress request and response in its journal, and a journaled value outlives the call. A raw refresh token sent as a handler argument would sit in the journal past its own rotation. The `Operator` object accepts only hashes as input and returns no token; the orchestrator derives the next refresh token outside Restate (`docs/restate.md` § "The Operator object", ADR 025). Treat the journal as durable, readable storage: a credential has no business in it, which is also why `caller` (an already-verified identity) travels with a tool call instead of the bearer token.

The kg-refresh step bodies have credential keys removed and each output string recursively limited to 64,000 UTF-16 code units (tail preserved with a truncation marker; inputs are not limited) by `redactStepCredentials` (`src/pipeline/step-redaction.ts`) on both sides of the callback: in the runner's `TokenStepReporter` before the body leaves the machine, and in `handleRunnerProgress` before `kgRefreshClient.progress` — a handler-side redaction would be too late, because the ingress has already journaled the request.

### Never interpolate a caller-supplied segment into an ingress URL

`callTool` builds `orchestratorTools/<name>` and the REST route builds an ingress path from `<name>`; `fetch` normalizes `..` path segments, so an unescaped `..%2FOperator%2F<key>%2Frevoke` reaches a sibling service with no role check. Validate the shape first (`POST /api/tools/<name>` rejects anything outside `^[a-z][a-z0-9_]{0,63}$` with a 404 before the ingress is touched) and `encodeURIComponent` every dynamic segment. AII-712's live gate cleared a whole `Operator` family this way before the fix.

### An idempotency key must name one request — the caller names it, the server never derives one

Restate scopes an idempotency key by (service, handler, key) and keeps the keyed result for 24 hours by default, so a second call with the same key attaches to the first result instead of running. A key derived from per-connection counters cannot name one request on a stateless door: `/mcp` has no session id, and an MCP client restarts its JSON-RPC ids at zero on every connection, so a key built from the OAuth client id, the access token's issue time, and the JSON-RPC id still let a later connection inside the same token's lifetime collide with an earlier one's cached result and silently do nothing (`set_runner_mode`'s live gate reproduced this before the fix). The server does not get to guess which repeats are retries and which are new intent — MCP clients don't retry `tools/call` on their own, so a repeat is a human or a script, and a repeat with the same arguments is usually a new intent, not a lost response. The rule: the caller names the request; the server never derives a key from per-connection counters. `/mcp`'s `tools/call` accepts one only via `params._meta.idempotencyKey`, validated against `^[A-Za-z0-9._:-]{1,128}$` (`src/mcp.ts`); `POST /api/tools/<name>` accepts the same contract via an `Idempotency-Key` header (`src/admin.ts`). The shape check is shared (`IDEMPOTENCY_KEY_SHAPE`, `src/mcp.ts`). Before the key reaches Restate, the server prefixes it with the caller's identity (`scopeIdempotencyKey`, `src/mcp.ts`, applied by both doors): Restate scopes a key by (service, handler, key) with no notion of caller, so two callers that reuse one literal key for the same write would otherwise attach to each other's cached result and the second write would silently not run. The caller's own key stays the suffix, unchanged. No key supplied means no key forwarded to Restate at all — the call runs every time.

### Register the SDK endpoint without `force`, and force only after draining

`register()` (`src/restate/endpoint.ts`) posts the deployment without `force` at boot: a new endpoint answers 201, an existing URI answers 200 without reading it, and a changed service set at the same URI answers a `META0004` conflict. `force: true` overrides the deployment but "can lead inflight invocations to an unrecoverable error state" (Restate's own guidance), so a real (non-dry-run) force is used only after confirming zero non-completed invocations on the deployment it would replace. Never force a registration to get past a conflict.

**An unchanged existing URI is not a conflict (AII-2471).** The duplicate-URI 200 means only that the address is known, not that the code changed. Before declining, `register()` sends the same request once more with `force: true, dry_run: true`: discovery runs and the answer carries the services, while nothing is registered and nothing changes (verified against restate-server 1.7.10 on 2026-12-16). An answer equal to the 200's — `revision` and the order of lists and keys ignored — is `registered-no-force` with the detail `services unchanged`, and the calls of the old process continue on the new code, which is already serving at that address. Any other answer, a failed or unreadable dry run, or a 200 with no `services` list declines the force exactly as before. The probe runs only for an existing URI's 200: a `META0004` conflict never sends a dry run, and a zero drain count still sends the ordinary forced re-registration without one. The comparison is `canonicalManifest()` in the same module: `revision` removed at every depth, object keys sorted, and every list sorted by its own canonical text, so a nested manifest that only reorders still compares equal.

**Admission while registration is declined (AII-1281).** A `declined-conflict` registration leaves the old deployment serving. A tool call that starts there and reaches a handler the old deployment lacks (for example a handler that now calls a newly added service) fails with `RT0018`, and Restate retries it forever (a tool call gets one attempt once the registered version has the policy, and a restart cuts it off into a kill or one more run; a raw handler with no policy is not). Those retrying invocations count as non-completed, so the drain never reaches zero and registration can never go through. The deploy hold does not cover this: `callTool()` does not check it ([AII-2448](https://linear.app/eudoxus/issue/AII-2448/remove-the-deploy-check-from-the-tool-doors-and-the-mcp-sign-in)). So `callTool()` (and `callToolAsSystem()`) answer `unavailable` without contacting the ingress unless the sidecar is `ready` and registration is `registered` (`restateCanServe`, `src/restate/status.ts`, the one definition every such gate shares); the doors map that to 503 `restate-unavailable`, the same as planning today. Result and cancel delivery (result, cancel, report, progress) and `Operator` stay ungated: no `Operator` handler calls another service, so it cannot cause this deadlock, and a gate would block `/mcp` sign-in and token refresh for the whole window. Every tool, `decide_kg_refresh` included, answers `unavailable` while registration is declined (only the tool answers so; `/mcp` sign-in keeps working). Two entry points are ungated on purpose: the webhook `ReviewFixPR.feedback` forward and the `ClaudeReviewStart.start` send (`src/webhook.ts`), because GitHub does not redeliver a refused webhook, so a gate could lose an event. The `ClaudeReviewStart.start` handler calls no other service, so its webhook send cannot cause this deadlock. `KgRepo.enqueueDryRun` (`src/index.ts`) is skipped while Restate cannot serve. PlanningRun submit, the review-fix nudge and the LateExternalReview submit are already gated on ready and registered.

Residual gaps, not fixed here: an invocation already in flight when the process restarts, or a delayed scheduled send (for example `ReviewFixPR.check`), can still hit `RT0018` on the old deployment. The one-attempt policy on every tool helps only once the registered version has it: the server reads the policy from the registered deployment, which during the declined window is the old one. One case stays even then: a tool that calls another Restate object leaves that second call open when the new version changed that object handler (`get_deploy_posture` → `SelfDeploy.status`); an admin ends it in the Restate UI (ADR 025 amendment, 2026-12-15).

That confirmation (AII-721/AII-841) is `queryNonCompletedInvocations()` (same file): `POST {adminBaseUrl}/query` with an `Accept: application/json` header — omitting that header answers Arrow IPC instead, which would need an undeclared production dependency — runs a DataFusion SQL count over non-completed `sys_invocation` rows scoped to deployments registered at the endpoint URI. The scope checks `pinned_deployment_id`, `last_attempt_deployment_id`, and unassigned invocations whose `target_service_name` currently maps to the old deployment in `sys_service`. The pinned 1.7.10 runtime test found a suspended running invocation with only `last_attempt_deployment_id`, and an exclusive invocation queued behind it with neither deployment ID; checking `pinned_deployment_id` alone incorrectly reported zero for both. `status != 'completed'` covers non-terminal states without an enumerated allowlist, with one exception: `status != 'scheduled'` is also required (AII-1031). A `scheduled` call is a delayed one-way send whose timer has not fired — no journal, no pinned deployment — and when it fires it starts as a new invocation on whichever deployment then serves the service, so it is safe to deploy over. A held KG refresh is the live case (AII-1402): it is `KgRepo` state plus a scheduled `KgRepo/decide` timer, with no open `KgRefresh` run and no `KgRepo.watch`, so neither the drain nor `register()`'s force check waits for it, and a forced re-registration leaves the hold intact; `decide` (accept, cancel or the timeout) then runs as a new `KgRefresh` on the new deployment (`kg-refresh-workflow.restate.test.ts`). Counting it would hold a deploy for the whole delay of any delayed send (a multi-hour timer, for example). The rule is about the status, not about any service. Persistent Virtual Object state lives in a separate `state` table that never appears in `sys_invocation`, so durable state alone never counts as invocation activity — this is what replaced the old `getInFlightJobs()` (SQLite `dispatch_log`) guard, which only ever saw GitHub Actions/local-Docker job rows, not Restate's own invocations.

A query error, a non-2xx response, or a response shape this function doesn't recognize all resolve to `null` ("unknown"), which `register()` treats the same as a nonzero count: fail closed, decline the force. No deployment registered yet at the endpoint's URI resolves to `0` — nothing to drain. `getInFlightJobs()` stays exactly as used elsewhere (`src/dispatch-gate.ts`, `src/admin.ts`, `src/restate/tools.ts`) for legacy GitHub Actions/local-Docker job tracking; this drain check is unrelated to it.

A `declined-conflict` outcome is not treated as final: `createRestateRegistrationGate` (`src/index.ts`) retries on a timer rather than requiring an operator restart — see § "Boot sequence" above.

Every `postDeployment()` call inside `register()` — the initial no-force attempt, the dry-run probe, and the forced retry after a conflict — carries `signal: AbortSignal.timeout(10_000)` (AII-728). A hung admin API answers the same `{ outcome: "unreachable" }` a connection failure already produces; `main()`'s unconditional `await registerRestateEndpoint()` therefore cannot block boot indefinitely on a sidecar that accepted the TCP connection but never answered.

### Runner deployment registration helper (AII-2066)

`registerRunnerDeploymentWithRetry(ctx, options)` in `src/restate/runner-registration.ts` registers a serve-mode runner's Restate deployment with bounded attempts. A serve-mode runner needs time before its port serves, so one `registerRunnerDeployment()` attempt is not final. The helper takes the expected service name (`Runner_${dispatchId}`), a `readUri` function (`null` while the backend has no address for the runner yet), a `readContainerState` function (the caller passes `classifyLocalContainer` for local Docker or `classifyFlyMachine` for Fly), a `bootstrapDeadlineAt` in epoch milliseconds, a `sleepMs` between attempts, and an optional `register` dependency defaulting to `registerRunnerDeployment`.

Each attempt is its own `register-N` step: it reads the URI and makes one register call. A `null` URI or a throw from the URI reader or register call is that attempt's `unreachable` result, so the step is not retried without limit. After an `unreachable` attempt, a separate `state-N` step reads the runner state; `ended` returns `exited`. Otherwise the helper checks `ctx.date.now()` and performs `ctx.sleep` before the next attempt, with the sleep capped by the bootstrap deadline. It returns `bootstrap timeout` rather than starting an attempt once the deadline has passed. A `rejected` answer stops at once and returns its HTTP status; it is never retried. Success returns the deployment id. An OK response succeeds only when its `services` list includes the expected name. If it does not, the helper removes the old deployment at that URI, logs its id and the expected name, and returns `unreachable` within the same `register-N` step. The existing retry sequence then registers the new runner normally, without forced registration. A removal failure is also an unreachable attempt. First-attempt success adds no journal steps.

The result is one of `{ ok: true, deploymentId }`, `{ ok: false, reason: "exited" }`, `{ ok: false, reason: "bootstrap timeout" }`, or `{ ok: false, reason: "rejected", status }`. The unique `register-N`, `state-N` and `sleep-N` names keep the journal readable; no step contains the retry loop, so the `alwaysReplay` variant's zero-second inactivity timeout cannot interrupt a long attempt.

### SelfDeploy object (AII-1609)

`createSelfDeploy` (`src/restate/self-deploy.ts`) defines an app-keyed Virtual Object. It stores the deploy target and phase under `deploy`, holds dispatch during drain, and advances through short `checkDrain`, `apply` and `verify` invocations using delayed sends. It never sleeps: a sleeping deploy invocation would block its own drain and boot registration. The quiet probe excludes only its own invocation ID through the optional argument to `createRestateDrainProbes` / `queryNonCompletedInvocations`; registration supplies no exclusion. Send headers carry the deploy ID so a cancelled deploy's outstanding timer cannot advance a later deploy.

With the option `buildOnFly` on and no `KG_SOURCE_REPO`, `start` does not read a publication status. It records `source: "published"` with the image `registry.fly.io/<own app>:<branch>-<sha7>`, adds `building: true` to the `draining` record, sets **no hold** and sends the shared, private `buildImages` with the record and the runner image (`registry.fly.io/<sessions app>:runner-<branch>-<sha7>`, or null without a sessions app or token) as input, because the stored record can belong to a newer deploy after a cancel. Being shared, it does not lock the object, so `status`, `start` (answers `alreadyActive`), `cancel` and the boot recovery stay available. It builds the runner image (`Dockerfile.session`, `FLY_SESSIONS_TOKEN`) and then the orchestrator image (`Dockerfile`, `FLY_DEPLOY_TOKEN`, `RUNNER_IMAGE` set to the runner image, or empty when the runner build failed or did not run), through `imageBuildArgs` (`--build-only --push`, no KG field). Each image tries `docker.io` and then `mirror.gcr.io`; the second image starts with the source that worked for the first. Each try is one `ctx.run` step (`build <runner|orchestrator> from <registry>`) with a 20-minute deadline that returns null or a sanitized error text instead of throwing, so Restate never repeats a long build. Each try writes one log line inside that step, so a replay does not write it again: `console.log` for a try that succeeds and `console.warn` for one that fails, including `not configured`, carrying only the sanitized error text. The result goes to the exclusive `imagesBuilt` with the `self-deploy-id` header. It does nothing unless the record is that deploy, `draining` and `building`. On success it removes `building`, sets the hold and sends `checkDrain`; on failure it ends the deploy `failed` / `apply-failed` with the error text as detail. The drain limit still counts from `startedAt`. `building` is removed by `imagesBuilt` and by `finish`, so a cancelled deploy shows none and a late result changes nothing. **A cancelled build runs to its end**, and a new deploy waits for it in its drain. A manual `fly deploy` during a build can make the next boot wait until the build ends; with an older version that has no `buildImages` it can wait for ever, and `cancel` does not stop a build. So wait until the build ends first, as for `KgRepo`. A failed build is not tried again by itself: the deploy fails with the normal notice, and "Deploy now" or the next commit starts a new one. Each build call uses its own scratch directory, removed when the call ends.

Apply schedules verification before changing the image, preserving the journal order `apply policy` then `apply image`. The image effect lists and rereads machines and skips work when all already run the recorded target image, including after a release replaces its own process. KG builds reuse `deployArgs` in one `flyctl deploy --remote-only --no-cache --image-label deploy-<sha7>` call that builds, pushes and releases. The label keeps the released image equal to the recorded target so replay skips a second deploy; there is no separate registry manifest check or Machines API update for built images. A built flyctl failure triggers one machine reread to reconcile an accepted release; otherwise it ends with `apply-failed` without another flyctl attempt. Built calls have a 20-minute deadline; published-image flyctl calls retain a ten-minute deadline. Each executor receives an abort signal it must honor.

Published images replace each machine's full config with only `image` changed, or use a detached `flyctl deploy --image` when the optional fly.toml setting is enabled without `FLY_IMAGE_APP`, because control-plane-created machines retain their control-plane-owned config. The bounded image effect allows up to three attempts for retryable failures, including Machines API 409/429 responses; other 4xx responses fail immediately, except a 400 whose message says `failed to get manifest` and `not found`, which can mean a just-pushed tag is not visible to Fly yet and is retried after a 5-second wait for up to 2 minutes without using up those attempts (every other 4xx, including a 400 that says `unauthorized`, still fails at once). Exhaustion ends the deploy with `apply-failed` and clears the hold. Apply failures retain a sanitized diagnostic in the effect result, log and outcome notice. The apply handler retains its 65-minute inactivity and 70-minute abort timeouts; these are handler limits, not the built flyctl deadline or a promise of three build attempts. Verification reads the running process's source commit, and terminal transitions clear the hold and invoke the journaled `record outcome` effect.

All effects, configuration/credential access, and clock limits are injected. Credentials are read inside effects and never returned to the journal. It is registered at boot, keyed by `FLY_APP_NAME`, and is the only self-deploy path: the admin routes and the auto-deploy loop call it through the ingress, boot no longer clears the hold, and `onOutcome` records the outcome (see [deployment.md](deployment.md)). `options` (`applyFlyToml`, `buildOnFly`) lives in its state; `setOptions` keeps the stored value of an absent field. Restate tests exercise both replay variants, disk-backed server/endpoint restarts and delayed-send journal snapshots (`self-deploy*.restate.test.ts`).

### All Restate ports bind loopback — check the fabric port too

The orchestrator, the server, the admin API, and the SDK endpoint are same-machine peers, so ingress (8081), admin (9070), the SDK endpoint (9080), and the node/fabric port (5122) all bind `127.0.0.1` (§ "Ports and paths"). The fabric port defaults to `0.0.0.0:5122` upstream and was the one listener not on loopback until `RESTATE_BIND_ADDRESS` pinned it; on Fly an all-interfaces port is reachable over the private network. The local image boot check exists to catch a bind that regresses to `0.0.0.0`. The sidecar forces TCP on macOS and for socket paths over 100 UTF-8 bytes to avoid unix-socket path limits (§ "Boot sequence").

### The partition count and machine size are fixed early — decide them before the first deploy

`restate-server` fixes its partition count the first time it provisions a data directory; changing `RESTATE_DEFAULT_NUM_PARTITIONS` afterward has no effect on an existing store (§ "Memory"). The default 24 partitions and 2 GiB RocksDB budget cost far more resident memory than a one-operator orchestrator needs, so the sidecar sets 4 partitions and a 256 MB budget, and `fly.toml` carries 2 GB — both must be right on the first boot of a new volume, not tuned later.

### Test with two environment variants, and assert observable effects

A Restate scenario registers only the services it needs and runs two environments from the shared harness: `alwaysReplay: true` forces replay at every suspension for the happy paths, `disableRetries: true` surfaces error paths at once (§ "Testing"). Assert an observable effect — a call count on a fake, a state read through a shared handler, a returned value — never a journal internal. Keep the pure decision logic (for example `decideRefresh`'s grace-window branch) in the default unit suite so it runs with no Docker; the scenario proves the wiring, not the arithmetic.

### A passthrough tool that gains a zod schema gains a new validation layer — test it against the downstream contract

The ingress runs `input` before the handler ever sees the call. When a tool that used to pass its body through untouched (`WRITE_TOOLS` in `src/mcp.ts`, pre-AII-713) gets a zod schema, that schema can reject a value the handler it wraps has always accepted — `.optional()` alone refuses `null`, so a tool description that says "pass null to reset" needs `.nullable()` too, or the ingress 4xxs before `src/admin.ts` ever runs (AII-720). Test the schema with the values the downstream action's contract accepts, not only the happy shape it was migrated from.

### A dependency on Restate is a new failure mode — degrade, don't hang

Boot requires Restate and the completed registration hook; fatal boot failures exit 1 as described above. Every per-call `restateCanServe()` seam remains necessary for HTTP routes served during the boot wait and for runtime transients. Anything that reaches the ingress or the admin API gains a dependency on the sidecar being up. Decide the degraded answer before you migrate: a discovered tool drops out of `tools/list` while the admin API is unreachable (the same silent-omission the `kg_*` tools already use), a `tools/call` or a refresh answers `503 restate-unavailable`, and `get_session_identity` still answers because it is not a Restate handler. The rule from ADR 025: Restate down narrows to "this one surface is unavailable," never "nobody can use MCP," and never a 401 — a 503 says retry, a 401 says re-authenticate.

**"Down" includes "hangs," not only "refuses" (AII-728).** A connection failure resolves instantly; a sidecar that accepts a connection and never answers does not, and an unbounded `fetch` would hold the caller (and, for registration, boot itself) open indefinitely. Every fetch that crosses into the sidecar carries `signal: AbortSignal.timeout(ms)`, and a timeout is wired through the exact same fallback branch as a thrown connection error — no new status value anywhere:

| Call | Bound | Degrades to |
|---|---|---|
| `discoverTools()` (`src/restate/tools-client.ts`) — admin discovery | 5s | `[]` (drops out of `tools/list`, same as an unreachable admin API) |
| `tryDiscoverTools()` behind `toolIsDiscovered()`/`toolOperation()` — the cached name list | 5s | `undefined`; a name the cached list holds keeps serving (stale), while a name it does not hold — including when the forced read for a missing name fails — answers `503` |
| `callTool()` (`src/restate/tools-client.ts`) — tool ingress | 60s | `{ status: "unavailable" }` |
| `callTool()` while the sidecar is not `ready` or registration is not `registered` (AII-1281) | none (no request) | `{ status: "unavailable" }`, no ingress request |
| `RestateRefreshAuthority.invoke()` (`src/restate/operator-object.ts`) — backs `issue`/`refresh`/`revoke`/`describe`/`identity` | 10s | `"unavailable"` (`rotate()` reports `{ status: "unavailable", cause: "restate" }`) |
| `postDeployment()` inside `register()` (`src/restate/endpoint.ts`) — both the no-force call and the forced retry | 10s | `{ outcome: "unreachable" }` |

The `RestateSidecar`'s own readiness poll (`_pollReadiness`, `RESTATE_HEALTH_URL`) already bounds each attempt at 2s via `http.get(url, { timeout: 2_000 })` and is unaffected by this table — it was bounded before AII-728 and named here only so the four bounds above are not mistaken for a fifth.

### A call or send that starts an invocation waits out a deploy hold

A self-deploy sets the deploy hold (`isDeployHeld`, `src/deploy-hold.ts`) when it starts draining and clears it when the deploy ends, and its drain moves on only once nothing is in flight and no invocation on the old deployment is open (`queryNonCompletedInvocations`). An invocation started during the drain can be cut off when the machine is replaced, and retried on code that lacks its handler (AII-1281). So a call or send that starts an invocation checks `restateCanStartWork()` (`src/restate/status.ts`), which is false while Restate cannot serve or a deploy holds new work back, and is refused or waits for a later chance, as `checkPipelineSchedules` does. A read of a shared handler checks only `restateCanServe()`. Work that must still run once the hold clears waits for it with `whenDeployHoldClears()` (`src/deploy-hold.ts`) rather than taking an exemption, as boot's setup-check run does, since a boot after a self-deploy runs while that deploy is still verifying. A sender reached only through a caller that already checks the hold, or from inside a handler, whose invocation the drain already counts, needs no check of its own. `DiskSpace.check` is exempt: its short handler calls no other service, and the drain counts it. The webhook `ClaudeReviewStart.start` send is exempt: GitHub does not redeliver, and its short handler calls no other service. The drain counts it and waits for it; Restate retries it after boot if interrupted by machine replacement. `KgRepo.enqueueDryRun`, sent for a pull request event on the KG source repository, is also exempt, and the drain waits for that dry run. A tool call and an `/mcp` sign-in pass the hold (AII-2448): a tool call that a restart cuts off does not stay open (Restate kills it, or runs it once more when the new version is already up and still has the handler), and the sign-in (`Operator`) calls no other service, so neither can pin the drain (a cut-off sign-in is retried; ADR 025 amendment, 2026-12-15); the code that starts work makes the check, as `trigger_kg_refresh`'s handler does. Senders written before this rule have not all been checked against it.

### Every side effect in a handler goes inside `ctx.run`, and a tool handler never retries

Restate re-delivers an invocation whose attempt died: a process crash, a dropped stream, or a deploy that killed the orchestrator mid-handler. On the new attempt, a step recorded with `ctx.run` is replayed from the journal and not re-executed; code outside `ctx.run` runs again. A handler that calls an admin action outside `ctx.run` therefore runs that action twice after a crash, and because `register()` runs before the first poll, the second run lands before the pipeline has seen anything (AII-717: a replayed `clear_dispatch_dedup` deleted the dedup row the first poll had just written). Two rules follow. First, every side effect in a handler, including a call into `src/admin.ts` or a `handle.trigger()`, goes inside a named `ctx.run` with `RunOptions { maxRetryAttempts: 1 }`; the value computed inside is journaled once, and a thrown action becomes a `TerminalError` the `tool()` wrapper converts to `isError` with no new retry path. Second, every handler on `orchestratorTools` gets `{ maxAttempts: 1, onMaxAttempts: "kill" }` from `tool()` itself (`ToolOptions` has no `retryPolicy`), so a tool call that a restart cuts off does not stay open: Restate kills it, or runs it once more when the new version is already up and still has the handler. A write can therefore run twice when the restart cuts it off before its step is journaled, which is why every side effect sits in `ctx.run` and is safe to run twice ([below](#a-steps-side-effect-must-be-safe-to-run-twice)). The caller is synchronous, sees the failure when there is one, and repeats the call by hand, which is exactly what the in-process tools did. Admin-role reads that declare `operation: "read"` have no side effect to journal, so they need no `ctx.run`, but they get the same retry policy. The wrapper's try/catch does not change either rule: it stops Restate retrying a *thrown* error, not a *crashed* attempt. The boundary test asserts that every declared write handler body contains `ctx.run` or an object client call, that admin reads declare read operation semantics, and that only the four adapter modules import `src/restate/`. `src/__tests__/restate/tools.restate.test.ts` reads Restate's own handler records to show the retry policy on every tool (ADR 025 amendment, 2026-12-15).

### A handler writes each log line once, not once per replay

Code outside `ctx.run` runs again each time an invocation is replayed, on a new attempt after a crash or a failed step and on a resume after a suspension, so a `console.log` there is written again each time. A handler's own lines therefore use `ctx.console`, which the SDK "automatically excludes logs during replay" and tags with the handler and invocation id (`context.d.ts`). A line about a step's work goes inside that step's `ctx.run`, so it is written when the work runs, not when its journaled result is replayed, as `DiskSpace` writes its message's log line inside the `notify` step. A pure function the handler calls between steps writes no log at all. It returns what is worth logging, and the handler logs it by one of the two rules above, as `FlyMachineProfile` logs the `replaced` that `decideAttach` returns with `ctx.console.warn`.

### A step's side effect must be safe to run twice

`ctx.run` runs its effect at least once, not exactly once. The SDK's own description (`context.d.ts`): "There is a small window where an action may be re-run, if a failure occurred between a successful run and persisting the result." A step whose attempt ends after its effect and before the journal holds its result runs again on the next attempt; only a step already journaled is never repeated. Putting an effect inside `ctx.run` narrows the window to that step, and only an effect that is safe to repeat closes it. Three ways make one safe:

- **A write keyed by an identity that is the same on every run:** a dispatch id, or the invocation id from `ctx.request().id`, which the SDK keeps "constant across reties and suspensions". A `record-*` step is this kind ([Journal projections](#journal-projections)), and so is `MachineReaper`'s record, keyed by its sweep's invocation id and the machine id.
- **A check that skips an effect already visible:** the file-system steps below, and the owned-run kit's reservation, check-then-take by the dispatch id ([ADR 036](adr/036-an-owned-run-lifecycle-is-one-kit-and-one-contract-suite.md), decision 3).
- **An effect that is the same however often it runs:** a destroy that counts a 404 as done.

Moving code into Restate means checking every step against this rule, since code that ran once in a poll loop never had the window.

#### A step that changes the file system must be safe to run twice

Restate runs a `ctx.run` step again when the attempt ends before its result is journaled, so a rename that already happened is seen a second time. The KG rail's `swapGate` and `revertRail` therefore key every move off the `COMPLETION_MARKER` content that `stageGate` wrote (the identity of this run's overlay) and skip a move whose effect is already visible. A failure before the swap only removes `staging/` (`discardStaging`), because a revert there would move the healthy `current/` aside.

## Writing a workflow for a run kind

The feature inventory, with which run kinds use each Restate feature, is [restate-feature-map.md](restate-feature-map.md).

A run kind's services live in `src/restate/<kind>-workflow.ts` and `src/restate/<kind>-<resource>.ts`, built by factory functions that take one deps object, composed once in `src/restate/<kind>-production.ts`, and passed to `startRestateEndpoint` from `src/index.ts`. The pattern is `src/restate/kg-refresh-workflow.ts`, `src/restate/kg-repo.ts`, and `src/restate/kg-refresh-production.ts`.

- **Two services.** A coordinator object per resource (`KgRepo`, keyed by the customer KG source repository in customer mode and by the fixed `kg-base` key in base mode) and a workflow per trigger (`KgRefresh`, keyed by a trigger id the object mints). The object's exclusive handler is the lock: it holds the in-flight marker and submits the workflow by one-way send; the workflow's terminal step sends `release`. A decision gate (AII-1489) is the one place a run ends while the lock stays: the gate run calls `KgRepo.hold`, which stores the held snapshot and arms a delayed `decide({ action: "timeout", triggerId })`, and `release` for the held trigger does not clear the marker while `held` is set; `KgRepo.decide` (exclusive) clears the hold and calls `submit` with a `resume` input, so the decision runs as a new `KgRefresh` run and the marker follows it. Nothing is suspended during a hold, so the drain does not wait for a person, and a refresh held on the old code cannot replay into the new gate (`docs/kg-architecture.md` § "Decision gate": ship only when `get_kg_status` stage is not `awaiting-decision`). `KgRepo` has no lease clock (AII-1297): `submit` stores the `KgRefresh.run` invocation id in the marker and sends the shared, ingress-private `watch`, which attaches to that invocation and sends `release` when it ends however it ends (done, failed, killed, cancelled). A paused run holds the lock until an operator cancels it in the Restate UI, the same rule as `PlanningRun`, and a suspended `watch` counts as a non-completed invocation in the deploy drain (that is a refresh still running; a held one has no `watch`, see § "Register the SDK endpoint without `force`"). `expire` clears only a legacy marker with no `invocationId`. Deploy and revert only with no refresh in flight, and only after a successful registration (AII-1281): the `watch` send happens inside the exclusive `trigger`. Shared admission (`dispatch_admissions`) is for run kinds that compete for team capacity with another owner; a run kind with one owner uses the object (ADR 032). A run kind that shares team capacity with Legacy runs needs no object: the reservation row is the in-flight marker and the workflow is the only code that releases it (`PlanningRun`, AII-1019).
- **One door.** The run kind's trigger is one tool handler on `orchestratorTools`. It runs the synchronous checks inside `ctx.run` and calls the object with `ctx.objectClient`. The REST route calls the same handler through `callToolAsSystem` (ADR 025 amendment, 2026-09-28).
- **No I/O in the body.** Every effect — dispatch, GitHub, SQLite, notify — is a plain function in the deps object, called inside a named `ctx.run` with a bounded retry policy. Replay never repeats a completed step. When a Legacy function already does the work, move it out of the Legacy caller first, with no behaviour change, and give it the reservation as a parameter: the launch must not release a reservation the workflow holds (AII-1052, AII-1053).
- **Exact run identity.** Dispatch with `returnRunDetails: true`; an `unknown` outcome reconciles by exact run title, never by a second dispatch. The title must be the one the run kind's own workflow file sets: Legacy `findWorkflowRunId` matches the implementation prefix, so a planning run never matched by key and a second dispatch took its run (AII-1020). `PlanningRun` looks up `Claude AI Planning — <key>` with a `created_at` floor and throws on an HTTP error, so a failed lookup retries and never launches a second run.
- **Timers replace sweeps and monitors.** The run kind waits with the owned-run wait: workflow promises raced against a durable timer, two deadlines, and no reaper rule, monitor module, or settings-backed state. See [The owned-run wait](#the-owned-run-wait) and [ADR 034](adr/034-an-owned-run-wait-names-each-signal-and-its-producer.md).
- **The rail is a saga.** One `ctx.run` per gate and `revert` as the compensation; replay resumes at the gate that did not finish; `status` names the gate.
- **Cancel waits for termination.** `cancel` revokes nothing by itself: the workflow requests the backend cancellation and holds the marker until the run concludes. A run kind with no operator cancel has no `cancel` handler: `PlanningRun` exposes `run`, `report`, `status`, and the shared `recordInvocation` (the live per-call usage record a served planning runner sends, AII-2476), and its only stop is the deadline (AII-1019). `report` is sent by the planning callback on GitHub Actions; on Fly and local Docker the workflow calls its own `report` function after it took the plan from the runner call (AII-2479).
- **One authenticated route per external event.** A GitHub webhook, a runner callback, or an admin REST call enters through one orchestrator route. The route checks the sender (HMAC signature, run token, or admin session) and forwards to the handler over the loopback ingress, with the sender's own identity for the event as `idempotency-key` (`x-github-delivery`, the dispatch id). Restate persists, deduplicates, and completes. The route holds no inbox table, no queue, and no retry loop (ADR 023 amendment, 2026-09-29). The forward goes through the SDK ingress client (`@restatedev/restate-sdk-clients`, `createKgRefreshIngressClient` for kg-refresh): typed `workflowClient` / `objectClient` handles, `rpc.opts({ idempotencyKey, timeout })`, and the HTTP status decides the outcome — a `409` from `report` is `conflict` (the workflow throws `TerminalError` with `errorCode: 409`), `404` is `not-found`, and a connection error or timeout is `unavailable`.
- **The Restate primitive replaces the hand-built one.** The idempotency key replaces a consume-once token or a dedup table; object state replaces an in-memory queue; a durable promise replaces a status poll; a journaled step replaces a state-machine row.
- **The callback is verify-only.** The HTTP handler validates the runner token and never consumes it, then invokes `report` with the dispatch id as idempotency key. Restate absorbs a duplicate; the handler refuses only a conflicting report. Restate down answers 503 and the runner retries. Where a Legacy callback already closes the job row and must keep doing so for Legacy projects, it keeps its release skip and a hook sends `report` for a Restate-owned dispatch; the callback never releases (AII-1021, see [runner-callbacks.md](runner-callbacks.md#the-planning-callback-of-a-pilot-project)).
- **The journal is the record; SQLite is a projection of it.** Each row value is a journaled step result and each SQLite write is a projection of journaled values (ADR 018 amendment, 2026-10-08). SQLite stays the read model that the admin pages, `/api/token`, the callbacks, and the reaper use. Restate holds position and the in-flight marker. A credential is the exception: it is produced and written inside one step and never returned. See [Journal projections](#journal-projections).
- **Retention.** One orchestrator setting, `restate_retention_days` (default 14, range 1-60; `src/restate/retention.ts`), sets workflow, journal, and idempotency retention for every run kind. It is read once at boot, when the workflows are built (a `retentionMs` dependency overrides it in tests), because Restate cannot serve a value for a service that is not registered yet. A change takes effect at the next deploy or restart; the engine applies it at re-registration, so invocations already journaled keep their old retention. A missing row means 14; a bad row falls back to 14 with a warning.
- **Backend-selected deps (`PlanningRun`, `src/restate/planning-run-production.ts`).** A run kind that runs on GitHub Actions, Fly Machines, and local Docker has one workflow and one deps set. The backend rides the input (`input.backend`), and the four backend-dependent deps (`findExistingRun`, `launch`, `readStatus`, `stop`) switch on it; `finishJob` and `release` do not. On the container backends `findExistingRun` returns the machine id from the dispatch row when it is there, and otherwise looks the run up by its name, `launch` calls `launchPlanningSession` with the reservation the workflow holds and `serve: { identityKey }` (`restateSidecar.identityKey`, the public key; AII-2479) and returns only the outcome and the machine id (never the machine nonce or a token, because a step result is journaled), `runnerRegistration` is `servedRunnerReaders` and `acceptRunnerResult` is `acceptRunnerCallResult` with phase `planning` (both container backends only), `readStatus` uses `classifyFlyMachine` / `classifyLocalContainer`, and `stop` uses `stopBackendRun` (all in `src/backend-run.ts`). **The `ended` rule is the Legacy release rule:** `confirmAdmissionTerminated` in `src/index.ts` calls the same classifiers, so a destroyed or stopped machine, a Fly 404, a stopped container, or `No such container` is `ended`, and any other lookup error is `unknown`, never `ended`. `KgRefresh` shares `stopBackendRun` for its `stopMachineRun` dep. **The name closes the replay gap.** A launch the workflow owns names its machine or container `planning-<dispatch id>` (`planningSessionName`, `src/planning-launch.ts`; no nonce or token), so a crash between `createMachine` / `docker run` and the row write leaves a run the retry finds by name (`listMachines` for Fly, `docker inspect` for local). `null` means only "the backend answered, and no run has this name"; a lookup error throws, so the step retries and does not launch. A Legacy launch and each implementation launch keep their names.
- **Tests.** Two scenario files on the shared harness with fakes, plus one production-composed file with real SQLite and simulated GitHub (`src/__tests__/restate/kg-refresh-pilot.restate.test.ts`).

### Journal projections

For runner results, [ADR 046](adr/046-an-owned-run-takes-its-result-through-one-kit-intake.md) defines the check-only credential and workflow-owned accounting handoff. Legacy callbacks retain direct accounting until their dispatch paths are removed.

A run kind writes its SQLite row from the journal. The rule: a value is a journaled step result unless it is a credential. Four steps, in this order:

1. **`resolve` journals the record.** It computes the row's values (issue id, phase, repo, backend) from config and the environment and does no I/O to the store. Its result is the record.
2. **A `record-*` step projects a journaled value.** It writes the journaled record or result to the store and reads nothing else, so it is idempotent on the dispatch id and a replay repeats it harmlessly. `reserve` projects the `resolve` record; `record-dispatch-N` projects the dispatch result (machine id, logs URL, run id); `record-reconcile-N` projects a run a reconcile read found. `record-usage` projects sanitized model invocations from the accepted report through the kit intake. `record-invocation` is the shared `recordInvocation` handler's step: it projects one journaled invocation record through the same kit intake as `record-usage`. The final result decides the job attribution: its accepted attribution is promoted to the dispatch's latest invocation row, even when a review call was recorded live afterward. A read (`reconcile-N`, `watch-N`) writes nothing.
3. **A credential is produced and written inside one step and never returned.** A run token (`mintRunTokens` inside `dispatch-N`) or a machine nonce (derived from the token secret, the dispatch id, and the attempt in `nonce-N`) is not a step result, because a step result is journaled. The step that hands it to a backend derives it again inside its own function. Derivation, not a stored random value, lets a later step get the same credential from journaled inputs.
4. **Step names.** `resolve`, `reserve`, `envelope`, `nonce-N`, `dispatch-N`, `record-dispatch-N`, `record-reconcile-N`, `record-usage`, `record-invocation`, `write-step`, `close-row`, `persist`, with `-N` for an attempt-scoped step (`N` is the attempt, or the reconcile index for `record-reconcile-N`). `close-row` and `persist` project the terminal outcome the workflow derived from journaled results. `envelope` journals the run's `RunConfigV1`, built by a pure builder with no token, and every dispatch retry sends that same envelope.

The kg-refresh workflow is the worked example (`src/restate/kg-refresh-workflow.ts`); [restate-testing.md](restate-testing.md) § "Testing a journal projection (two tiers)" is the matching test recipe.

### The owned-run wait

A workflow that owns a run outside Restate (a GitHub Actions run, a Fly machine) waits with the Restate pattern "workflow promise raced against a durable timer" ([Timers and Scheduling](https://docs.restate.dev/tour/workflows#timers-and-scheduling), [External events](https://docs.restate.dev/develop/ts/external-events#choose-a-primitive)). The contract is [ADR 034](adr/034-an-owned-run-wait-names-each-signal-and-its-producer.md); the helper, the sender, and the test kit are [ADR 035](adr/035-the-owned-run-wait-is-one-helper-one-sender-and-one-test-kit.md). A new run kind follows the checklist in ADR 035. `KgRefresh`, `ReviewFixAttempt`, and `PlanningRun` wait through the shared helper `awaitOwnedRun` in `src/restate/owned-run-wait.ts`. The helper creates the promise arms one time for each call and returns the first event (a signal, a status read that shows the run started or ended, or a deadline); the workflow decides what the event means.

| Signal | Primitive | Meaning | Resolved |
|---|---|---|---|
| result | workflow promise `report` | the run ended and gave its result | one time, by the verify-only runner callback |
| started evidence | workflow promise `progress` | the run executes | one time, by the first proof from any source |
| stop request | workflow promise `cancel` | an operator or a newer trigger stops the run | one time |
| runner step | workflow promise `step:<id>:running` / `step:<id>:ended` | the runner started or ended pipeline step `<id>` | one time each, by `TokenStepReporter` (`src/pipeline/reporter.ts`) through `POST /runner/progress` and the `progress` handler |
| tick | durable timer (`ctx.sleep`) | time for the next status read or a deadline check | each interval |

The step promises (`step:<id>:running`, `step:<id>:ended`) are evidence for `status` and are in the table above; they are never wait signals: the wait still ends on `report`, `cancel`, or a deadline (ADR 034).

Two durable deadlines, both computed from the journaled dispatch time: the bootstrap deadline (10 minutes) to the started evidence, and the total deadline (4 hours) to the result. At a deadline the workflow first peeks at the promises, so a signal that arrived at the same moment wins. A timeout cancels the run on its backend.

Three rules:

1. **Named producer.** Each signal has a named producer in production code. A handler and a route are not a producer. The comment at each promise names the module that resolves it.
2. **Contract test.** Each producer has one default-suite test that starts from the real producer code and ends at the real route handler. A scenario that resolves the promise from the test body does not count.
3. **A source the orchestrator owns.** When the backend allows it, started evidence has a source the orchestrator reads itself. For kg-refresh on GitHub Actions, a `watch` status read of `in_progress` counts as started evidence (`queued` does not); on Fly machines the runner's progress callback is the only source.

**A second phase is a second call (`PlanningRun`, `src/restate/planning-run-workflow.ts`).** A workflow that must confirm the run ended after its `report` calls `awaitOwnedRun` again with its own deadline (the confirm window) and its own tick. Three things the helper does not say on its own:

- **A resolved result signal must leave `signals`.** The helper arms every name in `signals`, so a `report` that is already resolved wins the next call at once and the tick never waits. The confirm call passes `signals: []` and keeps `resultSignal: "report"`; the workflow keeps a local `reported` flag and passes `[]` on every later call too.
- **`resultSignal` is still peeked at a deadline.** With `report` resolved, the end of the confirm window returns as a `signal` event, not a timeout. Treat a `signal` in the confirm phase as "window over" and return to the wait. After a `report`, a `signal` from the wait call at or past the total deadline is that deadline, so the workflow checks `ctx.date.now()` and takes the timeout path.
- **`ended` with a resolved `report` is not the same as `ended` without one.** Peek `report` after `ended` (the helper's contract): with a report the callback already closed the job row; without one the workflow closes it. A `report` is also started evidence, so set `startedSeen` when it arrives.

The same helper serves a bounded wait for `ended` after a stop (`signals: []`, a deadline of the stop margin); the run's outcome is already decided, so either event ends it.

### The owned-run lifecycle kit

A workflow that owns a run calls four steps from `src/restate/owned-run-lifecycle.ts` around `awaitOwnedRun` ([ADR 036](adr/036-an-owned-run-lifecycle-is-one-kit-and-one-contract-suite.md)). Each takes the workflow context and a plain function, and runs it in one named `ctx.run` with `maxRetryAttempts: 3`. A `ctx.run` with no bound retries without limit; a bounded one throws a `TerminalError` after the last attempt. Each re-throws a suspension.

| Order | Step | Function | When every attempt fails | Replaces in Legacy |
|---|---|---|---|---|
| 1 | `reserve` | `reserveOwnedRun` | throws | the reservation the dispatch function took before the launch |
| 2 | (launch, the caller's own step) | | | the dispatch function |
| 3 | caller's name, once per tick | `readOwnedRunStatus` | logs, returns `unknown` | the per-backend monitor poll (`src/index.ts`) |
| 4 | `cleanup` | `cleanupOwnedRun` | logs, returns | the reaper's machine removal (`src/reaper.ts`) |
| 5 | `outcome` | `reportOwnedRunOutcome` | logs, returns | the terminal-job notice and breaker count (`src/index.ts`, `src/stuck-watchdog.ts`) |
| 6 | (release, the caller's own step) | | | the admission release |

Step 3 sits inside the wait (it is the `readStatus` of `awaitOwnedRun`); steps 4 to 6 run after the wait ends, in that order, so a failed cleanup or outcome never stops the release. A best-effort step swallows every error except a suspension. The function the caller passes must be safe to run twice: the reservation is check-then-take keyed by the dispatch id, so a retry after a commit returns `true`.

**Legacy functions that fence on `isRestateOwnedJob`.** Each of `src/reaper.ts`, `src/stuck-watchdog.ts`, and `src/index.ts` defines its own local `isRestateOwnedJob`. A Legacy function that fences on it skips a Restate-owned job, except for the terminal-plus-released resource cleanup below; the workflow owns finalization and release. One row for each call site:

| File | Function | What it does for a Legacy job | Done for `PlanningRun` by |
|---|---|---|---|
| `src/reaper.ts` | `reconcileRestateLocalContainers` | given the poll's in-flight ids, removes exited local containers that no in-flight job owns; removes a Restate-owned container only for a terminal job with a released matching dispatch admission | `cleanupOwnedRun` (the `cleanup` step) |
| `src/stuck-watchdog.ts` | `remediateStuckJob` | stops the runner, re-arms or clears dedup, notifies | the workflow's stop step; `reportOwnedRunOutcome` |
| `src/stuck-watchdog.ts` | `remediateFailedJob` | re-arms or clears dedup for a failed job; an `ownerCall: true` call bypasses the fence | `reportOwnedRunOutcome`, through `reportTerminalJob` |
| `src/index.ts` | `monitorJobs` | finalises a job that passed its TTL | the bootstrap and total deadlines of `awaitOwnedRun` |
| `src/index.ts` | `monitorGitHubActionsJob` | reads the run status and closes the job row | `readOwnedRunStatus` and `finish-job` |
| `src/index.ts` | `monitorFlyMachineJob` | reads the machine status and closes the job row | `readOwnedRunStatus` and `finish-job` |
| `src/index.ts` | `monitorLocalDockerJob` | reads the container status and closes the job row | `readOwnedRunStatus` and `finish-job` |
| `src/index.ts` | `reportJobCompletion` | breaker count, failure comment, and completion notice for a terminal job | `reportOwnedRunOutcome`, through `reportTerminalJob` |
| `src/index.ts` | `startupReconciliation` | nothing: in local runner mode it removes only the containers finished Restate runs left (`reconcileRestateLocalContainers`, without in-flight ids), and Fly machines wait for the first poll's `MachineReaper` sweep | none at boot: Restate replays the workflow, and `cleanupOwnedRun` removes the machine when the run ends |

The boot and periodic cleanup paths require a released admission of the same generation and backend as the terminal job. Held or missing release evidence keeps the Restate fence; cleanup does not finalize jobs or release reservations. FlyMachineProfile ownership and expiration policy take precedence, including kept KG machines.

`KgRefresh` uses the bounded read through `readBoundedOwnedRun`, the same step with a result type other than a run status (AII-1066). Its `watch-N`, `watch-cancel-N`, `reconcile-N`, and `reconcile-cancel-N` steps keep their journal names and each carry `maxRetryAttempts: 3`. A status read that fails on every attempt counts as no new evidence (`unknown`, which keeps the `lastConclusion` the workflow reads outside the step), a title lookup that fails counts as not found yet, and one log line names each exhausted read. Without the bound a failing read holds the workflow in that step, past its deadline and past the release of the `KgRepo` marker. Its contract-suite adapter runs scenario 1; the test file says why the others do not apply.

**Ending a served runner.** `endServedRunner(ctx, options)` in the same file is the one shared end for a runner that Restate calls, for a workflow registered with `explicitCancellation`. It cancels the open call when one was opened and the caller did not report it ended, runs the caller's stop, waits for the call to settle for at most a fixed margin, and removes the deployment in the `remove-runner-deployment` step. Each part still runs when an earlier one failed; the stop's error is thrown after the last part, and every other error, including a 409 and a `CancelledError`, is logged. It lets only a suspension through — the opposite of the other functions in the kit, which also let a cancel through — because with `explicitCancellation` the cancel is what the caller is handling and cleanup must not be skipped. The caller passes `removeDeployment` because this file must not load `endpoint.ts`. `PlanningRun` and `ImplementationRun` keep their own end code so their journals do not change; a new served run kind uses this function instead of copying it.

## The planning run

`PlanningRun` (`src/restate/planning-run-workflow.ts`) is the workflow that owns one planning run on GitHub Actions, Fly Machines or local Docker, from its `dispatch_admissions` reservation to its release. It exists because Legacy could keep a reservation held: two planning runs started together, the run lookup gave one run to the wrong ticket, the other job never got a run id, and `confirmAdmissionTerminated` could release a GitHub Actions reservation only through a run id. The ticket then stayed in the capacity gate and never started implementation (AII-1018). The reservation row stays in `dispatch_admissions` because planning shares team capacity with Legacy implementation runs (ADR 030); the workflow is the only code that releases it for a PlanningRun-owned run.

**Past lessons before launch.** After reservation, inside the main release guarantee, `PlanningRun` searches through typed `orchestratorTools.kg_hybrid_search` calls as `serviceCaller()`. Fly and local Docker dispatch supply `planningContext.lessonQueries` — the JSON list `pastLessonsQueries` builds from the title and the issue's declared files — whenever that list has at least one query, beside `planningContext.issueTitle`. When `lessonQueries` parses to a list of strings, the workflow makes one call for each query, in order, each with `limit: 30` and a 20-second timeout, and gives every answer to the shared renderer as one block. A call that fails or times out gives no rows and the calls after it still run, so the worst case before launch is 20 seconds per query (up to four queries). When the key is absent, or is not a list of strings, the legacy path is unchanged: one call with `pastLessonsSearchArgs(title)` (`build-down learnings ` plus the title, limit 30, 20-second timeout) when `planningContext.issueTitle` is present, and no call otherwise. Both keys are optional, so an invocation started before this key existed replays its own journal operations in the same order. The shared renderer adds the guarded block and planning guidance to `planningContext.pastLessons` for launch. Search errors, killed invocations and timeouts are best effort; suspension and `CancelledError` propagate, so cancelling during search releases as `cancelled` without launch. A killed search also has code 409, so the search catch must not use that code to identify workflow cancellation. Dispatch time is recorded after search, keeping machine deadlines intact. On GitHub Actions the runner only appends the supplied text to its prompt. A served runner (Fly Machines and local Docker) is also given `callTool`, which goes through the run's `orchestratorTools` calls, and uses it for the pre-plan study (AII-2491): up to three study calls that search the knowledge graph with `kg_hybrid_search` before the planning call. The envelope's lessons block is then the fallback, used when the study gives no list (see [docs/runner-context.md](runner-context.md#planning-study)).

**Dispatch.** Planning always uses `PlanningRun` on all three backends, regardless of the stored `reviewFixLifecycle` value (NULL, `legacy` or `restate`). `dispatchPlanning` in `src/index.ts` checks Restate readiness, runs the non-binding `canDispatch` check and submits the resolved backend and planning context through `createPlanningRunIngressClient`; it takes no reservation and never launches inline. The workflow's first step, `reserve` (`reserveOwnedRun`), calls `acquireDispatch` with the dispatch id and `lifecycleOwner: { kind: "restate" }`; a step retry after a committed reservation finds the row of the dispatch id and answers true. A refused reservation ends the workflow with one log line, no launch, no cleanup, no outcome, and no release. Team capacity is enforced there, not by `canDispatch`. Project setup has no lifecycle selector; rollback requires a deploy revert after draining active workflow owners.

**Key and input.** The key is the dispatch id. The input (`planningRunInputSchema`) carries the dispatch id, team, issue, the planning context values, and `backend`, one of `github-actions`, `fly-machines`, `local-docker`. It holds no token and no secret.

**Three backends, two paths, one workflow.** The workflow is backend-neutral. `findExistingRun`, `launch`, `readStatus`, and `stop` switch on `input.backend` in `src/restate/planning-run-production.ts`; `finishJob` and `release` do not. GitHub Actions keeps the status reads and the `report` callback; Fly Machines and local Docker call the runner through Restate (next paragraph). [Backend-selected deps](#writing-a-workflow-for-a-run-kind) describes the container deps and the `ended` rule. On GitHub Actions `findExistingRun` finds the run by the exact planning title and the dispatch time, and `launch` dispatches the planning workflow file.

**The served runner (Fly Machines and local Docker, AII-2479).** The `dispatch` step adds `serve: true` to its journaled result when `input.backend` is not `github-actions` and the launch is not `rejected`, with `planCheck: true` beside it (the marker that allows the second call, AII-2534); a result without `serve` (GitHub Actions, or a run that started before this change) replays on the polling path below, with the same steps. A served run looks for the machine id until the bootstrap deadline when the launch gave none (`find-N`, as `ImplementationRun` does), then `startServedRunner` (`src/restate/owned-run-lifecycle.ts`) registers `Runner_<dispatchId>` (`register-N`, a wait of `PLANNING_RUN_CONFIRM_TICK_MS`, 5 seconds, between attempts; the wait for an unknown machine id keeps `PLANNING_RUN_TICK_MS`), records the deployment and opens one `run` call. The journaled `runner-started` step follows, and `awaitOwnedRun` then waits on the call (`callArm`) in place of the status reads, so Restate records the call, sees at once when the runner dies, and keeps each search of the planner's `kg_hybrid_search` and each model call in the run's journal. The shared `recordInvocation` handler stores each model call while the run is live.

**Where the plan comes from.** The result of the call. In one `accept-runner-result` step, which retries for up to `PLANNING_RUN_INTAKE_RETRY_MS` (15 minutes, `maxRetryDuration`; the runner's callback retries for about 18 minutes, so the two intakes have the same reach), the workflow gives it to `acceptRunnerCallResult` (`src/runner-callback.ts`): the callback's lifecycle intake, with no `report` forwarded back. Then it calls its own `report` with the run's usage. A failed `report` step is logged; the plan is posted, so the run goes on to cleanup and release.

**The second call (`check`, AII-2492).** A planning pipeline may return a second function of its own type. The runner service (`src/runner-service.ts`) keeps it in memory, answers the `run` call with `planCheck: true` in its result body, and serves it through a second handler, `check`, which drives the same event loop as `run` (steps, model calls, tool calls, cancellation and the result). The marker is journaled with the run's settlement, so a replay answers it the same way; the kept function itself is process memory, so a runner process that restarted has lost it and `check` ends with a `TerminalError`. The workflow calls `check` only when two markers agree: the journaled `dispatch` result carries `planCheck: true` (frozen with `serve: true`, AII-2534), and the runner's result carries `planCheck: true`. The first marker is what a journal written by older code lacks, so that run replays its own command sequence — `accept-runner-result` where the new code would open the second call — instead of being refused by Restate; the second marker is the runner saying it kept the function. A call to a handler a runner does not have would make the workflow itself retry for ever instead of answering an error. It opens `Runner_<dispatchId>.check` on the same runner under the run's existing total deadline, and that call is the open runner call while it waits, so a cancel of the workflow cancels it and stops the machine as it does during the first call. A successful result of the second call replaces the first plan only when its `comments` is an array with at least one entry; a successful result with no plan text (`comments` empty, absent or not an array) keeps the first plan and logs one `successful check supplied no plan text` error. A failed call, a call with no result body, a result that reports a failure, a successful result with no plan text, and the total deadline all fall back to the first plan; at that deadline the workflow cancels the call, stops the runner and waits for the call to settle before the usual cleanup, so a runner that does not answer cannot hold a good plan for the stop margin, and the run ends as a normal run (`finalized`, never `deadline_exceeded`). The selected result goes through the intake one time. When the first plan is used after a second call started, its list of model calls is not the whole list, so its usage report carries `listWhole: false` and does not mark the accounting complete. The first pipeline to return one is planning (AII-2478): a successful plan of a served configured run returns `runPlanCheck` (`src/plan-check.ts`), which makes one `plan-check` call on the stage's own account and model unless the planning fallback list carries an `otherRow` mark; with a marked entry it uses the first fallback entry whose model differs from the planner's current model, when there is one, and posts the corrected plan. Its `attribution` and `planningStudy` stay the plan's, and its call list holds the study, the plan and the check. A check that throws, fails, or leaves an invalid plan restores the planner's files and posts them with one warning; a check whose runner dies falls back to the first plan as above. The `call_failed` branch logs `event.message`, so a check that died can be explained.

**One rule for each end of a served run** (a cancel is the exception, below). `PlanningRun` has no recovery object, so every end closes the job row and releases the reservation one time, and none uses the escape path, which writes `operator_cancelled` and would let the next poll plan the issue again.

| End | Row | Release reason |
|---|---|---|
| A plan the intake accepted | closed by the intake as `completed` / `planning_callback`; `finish-job` changes nothing | `finalized` |
| A result that reports a failure | closed by the intake as `failed` with the failure code; `finish-job` changes nothing | `finalized` |
| No plan: the runner exited before it registered, the call failed, or the intake failed on each attempt | `finish-job` (`run_ended`) closes it `failed` / `ended_without_callback` and parks the issue | `finalized` |
| A second call that fails, gives no successful result or no plan text, or reaches the total deadline | the first plan is intaken as above, so the row is normally closed `completed` / `planning_callback`; when the intake rejects it, `finish-job` (`run_ended`) closes it as in the row above | `finalized` |
| A rejected registration | the runner is stopped, then `finish-job` (`run_ended`) as above | `launch_rejected` |
| The bootstrap or total deadline | the call is cancelled and the runner stopped; `finish-job-deadline` closes it `timed_out` / `deadline_exceeded` and parks the issue | `deadline_exceeded` |
| An invocation cancel | the call is cancelled and the runner stopped; the escape path closes the row `operator_cancelled` | `cancelled` |

A killed runner call also has code 409, so the workflow tells a cancel of itself from a failed call by the class (`CancelledError`), never by the code. At a deadline and at a cancel the workflow cancels the call first and waits for it to settle or for `PLANNING_RUN_STOP_MARGIN_MS` to pass, and only then removes the resources. The `cleanup` step removes the machine or container, then the deployment, and it removes the deployment also when the machine removal failed (a `finally`, unlike `ImplementationRun`, which skips it).

**The `report` signal (GitHub Actions).** The producer is `createPlanningAdmissionTerminationHook` (`src/restate/planning-run-client.ts`), which `src/index.ts` wires as the planning termination check of the runner callback. For a Restate-owned dispatch it calls `report`; for a dispatch without a Restate owner it logs and leaves the reservation held for backend reconciliation. A served run (Fly Machines, local Docker) has no callback: its runner sends no HTTP result, and the workflow itself calls `report` after the intake of the call's result. `report` never releases by itself. It ends the wait, and the workflow then confirms the run ended with a second `awaitOwnedRun` call for `PLANNING_RUN_CONFIRM_WINDOW_MS` (2 minutes), reading the status every `PLANNING_RUN_CONFIRM_TICK_MS` (5 seconds). Only `ended` from `readStatus` releases, so a premature or forged report cannot free capacity. If the window ends first, the workflow returns to the wait. A lost report costs at most one `PLANNING_RUN_TICK_MS` (30 seconds): the status read finds `ended` on its own. See [the second-phase paragraph](#the-owned-run-wait) for how the two calls fit.

**Two deadlines**, both computed from the journaled dispatch time:

| Deadline | Value | At the deadline |
|---|---|---|
| Bootstrap | `PLANNING_RUN_BOOTSTRAP_MS`, 10 minutes, to started evidence | stop the run, release as `deadline_exceeded` |
| Total | `PLANNING_RUN_TOTAL_MS` = `PLANNING_TTL_SECONDS` (30 minutes), the planning token's lifetime | stop the run and release as `deadline_exceeded`; during the second call, intake the first plan and end `finalized` |

After a stop the workflow waits up to `PLANNING_RUN_STOP_MARGIN_MS` (10 minutes) for `ended` (on a served run: for the cancelled call to settle), closes the job row, cleans up, reports the outcome, and releases. On a served run the bootstrap deadline bounds the registration: a runner that never registers by then ends as `deadline_exceeded`. The total deadline also bounds the second call: when it passes after a first plan arrived, the workflow cancels that call, stops the runner, waits for the call to settle, intakes the first plan, and ends as a normal run (`finalized`), never `deadline_exceeded`.

**Bounded reads.** Each `read-N` and `find-N` step uses the bounded step of [the lifecycle kit](#the-owned-run-lifecycle-kit): three attempts, then `unknown` for a read and "not found yet" for a find. The wait continues to its deadline.

**Cleanup.** Session machines run with `auto_destroy: false`, and the reaper leaves a Restate-owned job's machine alone until the run has finished and released its admission, so the workflow removes the run itself. The `cleanup` dep runs through `cleanupOwnedRun` after `ended`, after the deadline stop, and in the escape path, always before the release. On Fly it calls `destroyMachine`; on local Docker, `removeLocalContainer`; on GitHub Actions it does nothing. A machine or container that is already gone is not an error. A cleanup that fails on each attempt is logged and the release still runs. On a served run the same step then removes the runner's deployment, also when the machine or container removal failed.

**The outcome.** `reportJobCompletion` skips a Restate-owned job, so the workflow runs that handling itself. The `outcome` step runs `onOutcome` through `reportOwnedRunOutcome` one time, after the job row is terminal (`finish-job` or the callback closed it) and before the release. It calls `reportTerminalJob` (`src/index.ts`), the per-job body of `reportJobCompletion` moved out unchanged, with `ownerCall: true`: the same breaker count (`recordDispatchSuccess` / `recordDispatchFailure`, the table the Legacy poll loop reads), failure comment, and completion notice a Legacy planning job gets. The poll loop keeps its skip for a Restate-owned job. The breaker count stays in SQLite because the Legacy poll loop reads it for implementation dispatch; the move into Restate state is AII-1055.

**One count per run.** A step retry must not count a second time. An owner call writes the breaker count and marks the row notified in one transaction, and returns at once for a row that is already notified, so a retried `outcome` counts one breaker failure. `finishJob` writes the tracker status only while `failureCommentedAt` is unset, so a retried `finish-job` does not repeat it.

**No callback or deadline: failed and parked, never requeued (AII-1519).** For a Fly machine with recorded events and no `start` event, the planning cause says "Fly removed the machine before it started"; the conclusion and park reason remain `ended_without_callback`. The diagnostic machine read has a 10-second limit, covering the reply and its body. Failed reads, including timeouts, retain the usual cause and allow cleanup and admission release to continue. Check the project's Fly secrets and the runner image, then run it again (see [Per-project secrets (Fly)](deployment.md#per-project-secrets-fly)). Implementation uses `fly_machine_never_started` for this diagnostic and gives the same operator checks. When a run ends with no planning result (`ended_without_callback`) or passes its deadline (`deadline_exceeded`), `finishJob` writes local state first: it closes the row, then parks the issue (`parkIssue(issueId, "planning", conclusion)`), so no poll dispatches planning for it on any tracker, even if the tracker is down. Then it calls `provider.markPlanningFailed` with a reason that names the cause, the run link, and the next action, and `markJobFailureCommented`. A tracker error is logged, not thrown, so the release never waits on the tracker; `failureCommentedAt` then stays unset and the `outcome` step posts its own classification comment. The ticket gets one failure comment either way. The path does not call `clearWorkingState` or `remediateFailedJob`, and it does not delete the dedup entry: a requeue would write `Plan Approved` on Jira (starting implementation with no plan) or remove `AI-Planning` on Linear (planning again). To recover, press **Unpark** at `/admin#runners`, then set the status to `Ready` (Jira) or keep the label (Linear). `operator_cancelled` still clears the working state.

**Plan success and approval.** The callback passes `awaitApproval: !mapping.autoApprovePlans` to `markPlanComplete`. On Jira a project with "Auto-approve plans" off stops at `Awaiting Approval` until a person sets `Plan Approved`. A refused `markPlanComplete` still answers 200 (the plan comments are recorded) but fails the run: the callback closes the row `failed` / `plan_status_write_failed`, stores a `PLAN_STATUS_WRITE_FAILED` failure whose message names the refused value, the tracker's own error (Jira: `Jira answered <status>: <body>`) and the Unpark next step, parks the issue (`parkIssue(issueId, "planning", ...)`) and only then calls `markPlanningFailed`, so the park holds even when the tracker refuses that write too. `get_issue_dispatch_status` shows the message as `failureMessage`. See [the outcome table](ticketing-providers.md#tracker-state-after-each-planning-outcome).

**The escape path.** An escape after a launch (an invocation cancel, or a `dispatch` step that used all attempts after a real launch) stops the run when a run id is known and the run has not ended (after one bounded lookup, if the `dispatch` step never returned one), closes the job row as `failed` / `operator_cancelled`, cleans up, reports the outcome, and then releases. The row takes the conclusion `reportTerminalJob` already exempts from the breaker, so an invocation cancel adds no breaker failure and no stuck attempt (its notice reads as the operator-cancel notice). Each step runs at most once per run: cleanup and outcome are tracked separately, so a cancel during `cleanup` on the normal path still runs the outcome one time and does not stop an ended run, and the deadline `stop` counts as tried only after it returned or failed with an error other than a cancel, so a cancel during that step tries it once more. The `finally` always releases unless the invocation is suspended: an error from the escape (a second cancel while `cleanup` or `outcome` runs) does not skip the release and is re-thrown after it.

**A cancel is never swallowed.** Restate throws an invocation cancel (a `TerminalError` with code 409) at the `ctx.run` that is in flight, at once, while the step's function still runs. A best-effort step that catches every error would swallow it: the bounded read would answer `unknown` and the workflow would wait on and never release. Each kit step in `src/restate/owned-run-lifecycle.ts` re-throws a suspension and a 409, the same rule as the stop steps of `PlanningRun` and `KgRefresh`. A step whose function has a side effect can complete after a cancel. The escape path must look for that effect (a run, a reservation) and own or undo it. In the `dispatch` step the launch call may create the run after the cancel; the escape path therefore repeats the bounded lookup (`find-escape-N`, `readBoundedOwnedRun`) with a durable `ctx.sleep` between lookups for `PLANNING_RUN_ESCAPE_WAIT_MS` (60 seconds), stops the run it finds, and logs one line. When the time ends with no run, the escape goes on as before. The `reserve` step is inside the release guarantee: a cancel or a failed step after a possible commit releases the row of this dispatch id (a release with nothing held answers `not_owner` and is safe), and a refused reservation still releases nothing.

The failure branch of the planning callback also calls the termination hook, so a failed run sends `report` too. For a Restate-owned dispatch that branch writes the `failed` row (conclusion: the failure code) first, because no monitor closes it; the workflow keeps that conclusion and does not close the row as `ended_without_callback`.

**Restate unavailable.** When the sidecar is not ready, the endpoint is not registered, or the submit answers `unavailable` or `not-found`, `dispatchPlanning` logs `Planning for <key> skipped: Restate unavailable` (for `not-found`: `the PlanningRun service is not registered`) and returns. It holds no reservation, so it releases nothing; `submit` has a timeout, and a timeout answers `unavailable`. No backend gets a planning dispatch until Restate is back; the next poll tries again.

**A reservation that stays held.** If a reservation stays held in spite of the workflow, an operator lists it and releases it (AII-1069). The MCP tools `list_dispatch_reservations` and `release_dispatch_reservation` (`src/restate/tools.ts`) call `listHeldReservations` and `releaseHeldReservation` in `src/dispatch-admission.ts`. `GET /api/dispatch-reservations` and the held-reservations card on `/admin#deployments` use the same functions. Without `force`, a release needs a backend run confirmed ended; a terminal job row alone is refused (the planning callback closes the row before the run is known to have ended), and a Restate-owned reservation with no job row needs `force`.

## The implementation run

`ImplementationRun` (`src/restate/implementation-run-workflow.ts`, AII-1553) owns one implementation attempt, from its reservation to its release, on GitHub Actions, Fly Machines and local Docker. It is built the same way as `PlanningRun` (kit steps `reserve`, `cleanup`, `outcome`; `awaitOwnedRun`; the `find-escape-N` escape path; a `finally` release). The production deps are composed by `createProductionImplementationRunServices` (`src/restate/implementation-run-production.ts`, AII-1557) and passed to `startRestateEndpoint` in `src/index.ts`. The poll loop submits `ImplementationRun` for every project on all three backends, regardless of the stored review-fix lifecycle. Restate unavailability skips dispatch without reservation or dedup marking. Managed preparation remains workflow-owned. There is no per-project switch or rollback setting; rollback is a deploy revert. Comment gap-fill also submits this workflow (AII-1554). Step names and the duty each Legacy function hands over are in [implementation-lifecycle.md](implementation-lifecycle.md). Three rules differ from planning:

- **One workflow per attempt** ([ADR 044](adr/044-one-implementationrun-per-attempt.md)). At its deadline it stops the run and calls the bounded stuck cleanup; the next poll starts a new attempt under a new dispatch id.
- **The deadline is the job timeout** ([ADR 045](adr/045-implementationrun-deadline-from-the-job-timeout.md)): `input.maxJobMinutes`, normalized by the caller at dispatch, plus the 10-minute stop margin after the stop. The bootstrap deadline is 10 minutes.
- **`report` carries optional model usage.** The callback writes the outcome to SQLite; `finish-job` (`finishImplementationJob`, `src/restate/implementation-run-finish.ts`) reads the `dispatch_log` row and does what the callback did not, through `finalizeImplementation`. The sender is `src/restate/implementation-run-client.ts`.

### Handlers

| Handler | Kind | What it does |
|---|---|---|
| `run` | workflow (exclusive) | The lifecycle above. The workflow key is the dispatch id, and the input (`implementationRunInputSchema`) holds no token. |
| `report` | shared | Resolves the `report` promise. It throws a 404 `TerminalError` for a key no `run` has started under. |
| `status` | shared | Reads `step`, `dispatchId` and `jobId` from the workflow state. |

### Deadlines

All constants are exported from `implementation-run-workflow.ts`.

| Constant | Value | Meaning |
|---|---|---|
| total deadline | `input.maxJobMinutes` (from the dispatch time) | The run is stopped when it passes. |
| `IMPLEMENTATION_RUN_STOP_MARGIN_MS` | 10 min | How long the workflow waits for `ended` after it stops a run at a deadline. |
| `IMPLEMENTATION_RUN_BOOTSTRAP_MS` | 10 min | How long a run may show no started evidence. |
| `IMPLEMENTATION_RUN_TICK_MS` | 30 s | The status read interval of the wait. |
| `IMPLEMENTATION_RUN_CONFIRM_WINDOW_MS` / `_CONFIRM_TICK_MS` | 2 min / 5 s | After a `report`, how long and how often the confirm phase reads the status for `ended`. |
| `IMPLEMENTATION_RUN_ESCAPE_WAIT_MS` / `_ESCAPE_TICK_MS` | 60 s / 5 s | How long the escape path looks for a run whose launch may still complete after a cancel. |

### The deps (`implementation-run-production.ts`)

- `reserve` calls `acquireDispatch` with `kind: "implementation"` and `lifecycleOwner: { kind: "restate", attemptId: dispatchId }`; a repeat call returns the active row.
- `launch` returns `{ outcome, jobId? }` and never a token. A throw before the launch call (mapping, provider, reservation, managed-auth decision, `prepareImplementationLaunch`, token mint, a session launch classified `rejected`) returns `rejected`; the workflow then releases. A throw after the launch call propagates, so the `dispatch` step retries and `findExistingRun` reconciles. After an accepted launch it writes the `dispatch_log` row (`appendLogIfAbsent`, idempotent per dispatch id; the launch functions write none of it), then marks the dedup row, suppresses stale notifications, runs `postDispatch` and posts the base-branch comment. A failure after the row exists is logged, not thrown.
- `launchContext` carries `baseBranch`, `baseBranchFieldValue`, `runnerMode` and `groupingParent` as strings (the `IMPLEMENTATION_CONTEXT_*` constants). The submitter resolves the base branch and freezes grouping-parent classification once at dispatch. The `"true"`/`"false"` grouping value survives a provider lookup without hierarchy and is shared by the launch envelope, intent and job row. Older inputs without it keep the previous provider-based classification. Absent branch/mode values default to the mapping's default branch, no field value, and the runner mode at launch.
- `findExistingRun` takes the id on the job row first (`machineId`, or `runId`). Otherwise Fly matches the machine named `session-<issue key>` created at or after the dispatch time, and GitHub Actions matches the run titled `Claude AI Implementation — <issue key>` created at or after it that no other row holds. The GitHub read is `listWorkflowDispatchRuns` (`src/github.ts`), shared with PlanningRun's and KgRefresh's lookups: a 404 is no runs, since GitHub answers it for a workflow file the default branch lacks or a repository the token cannot see, and the launch's dispatch with the same token is refused alike, so its refusal handling (the Setup check pointer, the breaker count) is reached rather than the lookup failing on every attempt; any other failure throws, so the step retries and never launches a second run on a failed read. **Known limit:** the implementation launches set no per-dispatch name, so a lookup without a recorded id can adopt another attempt's run for the same issue, and a started local container that was not recorded cannot be found (its name carries a timestamp).
- `readStatus` ("ended") is `classifyFlyMachine`, `classifyLocalContainer`, or a GitHub run with `status === "completed"`. A `started` read moves a `dispatched` row to `running`.
- `finishJob` is `finishImplementationJob` with `finalizeImplementation(..., { ownerCall: true })` and, at the deadline, `remediateStuckJob(..., { ownerCall: true })`. A missing job row returns `{}`.
- `cleanup` destroys the Fly machine (`destroyMachineRecorded`) or removes the local container; GitHub Actions does nothing; a 404 or "no such container" counts as done. Session logs and the `machine_destroyed` status comment of the Legacy monitors are not posted.
- `onOutcome` is `reportTerminalJob(job, { ownerCall: true })`, once; it does nothing without a job row.

### The callback hook

`handleRunnerResult` (`src/runner-callback.ts`) calls `checkImplementationAdmissionTermination` after each implementation outcome branch has written the row and made its ticket moves: operator cancel, other failure, no-work, success. The hook (`createImplementationAdmissionTerminationHook`) sends `report` for a reservation whose `lifecycleOwner.kind` is `restate` and does nothing for a Legacy one. The callback never releases the reservation. A hook error, or Restate not being ready, is logged and the callback answers as before; the workflow's own wait still sees `ended` within one tick.

### The final-state table

What `finish-job` does for the row it reads (`finishImplementationJob`), and the release reason that follows.

| Row and outcome | Row write | Ticket move | Release reason |
|---|---|---|---|
| Conclusion `operator_cancelled` | none | `clearWorkingState` | `cancelled` |
| Restate cancel or error (`cancelled`) | `failed` / `workflow_cancelled` if not terminal, no admission release | `finalize` as failed | `cancelled` (escape path) |
| Deadline, no callback seen | the bounded stuck cleanup (`remediateStuckJob`, `ttl_expired`) | its requeue or give-up | `deadline_exceeded` |
| Run ended, no callback seen | `failed` / `ended_without_callback` (or `fly_machine_never_started` / `app_token_step_failed` when the backend diagnostic applies) | `finalize` as failed | `finalized` |
| Callback reported a failure | `failed` if not terminal | `finalize` as failed only when the row has no PR | `finalized` |
| Callback wrote `completed` / `no_work`, no PR | none | `finalize` as no-work for a grouping parent | `finalized` |
| Callback reported success, PR merged | `completed` if not terminal | `finalize` as merged | `finalized` |
| Callback reported success, PR open, no transition made yet | `completed` if not terminal | `finalize` as ready | `finalized` |
| Callback reported success, transition already made (approved, or `external_review_pending`) | `completed` if not terminal | none | `finalized` |

A Restate-owned grouping parent requires a `noWork` callback, which writes `completed` / `no_work` before `markMerged` and leaves admission release to the workflow. No PR alone is not evidence of no-work. Without callback evidence, an ended parent fails as `ended_without_callback`, subject to the `neverStarted` and `tokenStepFailed` diagnostics; at deadline it goes to `remediateStuck` with `ttl_expired`. Explicit callback outcomes skip those diagnostics and survive the deadline.

## Reading a run's journal

Reading a run's journal in the Restate UI works once the AII-1287 scrub row exists and this process's legacy-token check has confirmed none left (AII-1306): the UI is served at `/ui/` (admin only, § "Restate UI through the orchestrator"), and its journal and invocation views load data through `POST /query`, which the proxy forwards to admins from then on and answers 403 before it (AII-1286, AII-1299). The orchestrator has no journal route of its own (AII-1265 removed `GET /api/restate/journal` and `src/restate/journal-query.ts`; the route now answers 404). The admin UI shows an "Open in Restate UI" link to `/ui/workflows/<service>/<key>`:

- **Job API** — `GET /api/jobs/:id/steps` includes `job.restate: { service, key } | null`, using the same lookup as report cards. The key is the dispatch id. KG-refresh maps to `KgRefresh`; other jobs require Restate admission ownership. Implementation maps to `ImplementationRun`, planning to `PlanningRun`, and gap-analysis to `ReviewFixAttempt` only when a `review_fix_attempts` row matches that dispatch id, otherwise `ImplementationRun`. Missing dispatch ids, legacy ownership, or an absent admissions table yield null for non-KG jobs.
- **Job drawer** — the key is the job's dispatch id. The service follows the job's phase (`journalServiceForJob`): `kg-refresh` → `KgRefresh`, `planning` → `PlanningRun`, `implementation` or no dispatch id → no link, any other phase → `ReviewFixAttempt`, linked only when the drawer's attempt read (`/api/review-fix/attempts/<dispatch id>`) just succeeded, so a legacy review-fix job gets none.
- **KG pipelines current-run card** — the link for `currentRun.triggerId`, service `KgRefresh`. An idle page has none.

The link is hidden for a `user` session. The Journal page and the drawer's "Restate journal" section are gone.

For Restate's own UI, run `fly proxy 9070:9070 -a <app>` and open `http://127.0.0.1:9070/ui/invocations/<id>`.

### ModelSettings

`turnLimits` is a nonempty plain object for Claude Code only, saved through
`set_model_settings` like the other model settings. Its optional names are
`planning`, `implementation`, and `fix` (integers from 1 to 200), and `review`
(an integer from 5 to 200). The runner consumes these limits at run start;
review uses the review model’s `turnLimits.review`, with a built-in default of 30.
The Settings page retry policy does not configure the review limit.
Like `codexConfig`, save rejects non-object, empty, or invalid known values,
but preserves unknown names. Use removes unknown or invalid names individually
and removes the parent when none remain. Results include each dotted name;
the parent is applied when a valid name remains, otherwise unsupported with
`invalid_value` for invalid/empty values or `unknown_setting` for unknown names only.

`codexConfig` is a nonempty plain object of Codex config names to values.

| Codex config name | Allowed values |
| -- | -- |
| `model_reasoning_effort` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `model_reasoning_summary` | `auto`, `concise`, `detailed`, `none` |

For example, `{"codexConfig":{"model_reasoning_effort":"low","model_reasoning_summary":"concise"}}`.
Codex applies these as JSON-formatted `-c name=value` arguments on every call and
sends the saved effort in `turn/start`; absent effort remains `null`. Claude ignores
this key. Unsupported effort for a particular model fails at the provider.
Saving rejects non-object, empty, or invalid known values. Unknown names are
preserved on save but removed on use, with dotted per-name results. On use,
invalid known values are removed individually; the whole key is removed if no
valid name remains. The overall key is applied when a valid name remains,
otherwise unsupported with `invalid_value` (invalid known values or empty/non-object)
or `unknown_setting` (unknown names only). Each valid name is applied; each other
name is unsupported with its corresponding reason. Defaults do not change.

Save `codexConfig` only when no project on that backend pins an older image through
`.ai-implement/image.yml` or `AI_IMPLEMENT_RUNNER_IMAGE`, and `get_deploy_posture`
shows the runner channel commit includes [AII-2405](https://linear.app/eudoxus/issue/AII-2405).
For `local-docker`, rebuild the local runner image with `npm run dev:local` first.
Orchestrator deployment and runner channel movement have no ordering guarantee
(see [Runner images](runner-images.md)); a runner without AII-2405 refuses an unknown key.


`ModelSettings/<backend>` stores a separate map for each of `fly-machines`,
`github-actions`, and `local-docker`, keyed by exact model id:
`Record<string, Record<string, unknown>>`, whose known keys are `body`,
`contextTokens`, `env`, `turnLimits`, and `codexConfig` (above). An entry may also carry a key this version does
not know, stored so a later version can apply it.
Before any save, `get` returns the default: `deepseek/deepseek-v4.1-flash-1017`,
`moonshotai/kimi-k3.1-pro`, and `z-ai/glm-5.4`, each with `contextTokens: 1000000`.
The shared `get` reads the map; the exclusive, ingress-private `set` takes
`{ model, entry }` and updates one model. An object replaces that entry; null
removes it, with absent-key deletion a no-op. Each save starts from stored state
or defaults and returns the full map. Both handlers reject unknown backend keys
with terminal 400. There is no seed handler or environment seed.
The `get_model_settings` user tool reads it and the `set_model_settings` admin tool
writes it; both return JSON text.

Both tools require `backend`; the writer also requires a nonempty `model` and an
object or null `entry`. Strict argument schemas reject missing or unknown
backends, empty models, the old `settings` argument and extra fields before the
handler runs: Restate ingress answers 400, and the doors show that answer as an
`isError` envelope. Invalid entries return the JSON `{ status: 400, body: { error } }`
envelope. Exclusive saves preserve every other model entry. Old state under
`orchestrator` is neither read nor copied.

`checkModelSettings` in the Restate-free `src/model-settings.ts` validates before
storage and returns a clean copy plus one result per entry key. The allowed entry
keys are the exported `MODEL_SETTING_KEYS` constant in that module: `body` (object
of request parameters, both harnesses), `contextTokens` (integer, Claude), and
`env` (object of `CLAUDE_CODE_*` names to strings, Claude), and
`codexConfig` (allowlisted reasoning configuration, Codex), and `turnLimits` (per-stage integer limits, Claude Code only). A new tuning value is
a new key there, not a new tool. Maps, entries, and bodies must be plain objects;
serialized UTF-8 JSON must be at most 8192 bytes, measured on the input map before
any key is dropped. Model ids must be nonempty, at most 200 characters, unpadded,
and cannot be `__proto__`. Bodies cannot have an own `__proto__` key.
`contextTokens` must be an integer from 1 to 10000000. Body parameters have no
provider-specific rules. `env` must be a plain object with string values; names
must start with `CLAUDE_CODE_`, must not be in `MODEL_CREDENTIAL_KEYS` or
`MODEL_SESSION_KEYS` (`src/pipeline/process-env.ts`), and must not start with
`CLAUDE_CODE_USE_`. Runner-owned `CLAUDE_CODE_MAX_CONTEXT_TOKENS` and
`CLAUDE_CODE_DISABLE_CLAUDE_MDS` are refused. Claude applies the selected model’s
env on every stage/provider before runner overrides; Codex ignores it. No env
values are set by default. Settings and request bodies are never logged.

The check takes a required `mode`, so every call site chooses:

- `save` keeps an unknown key for a later version and reports it as `unsupported`
  with reason `unknown_setting`. A known key with a bad value is a terminal 400.
  Each applied key reports `applied`.
- `use` removes what this version cannot apply and reports it. An unknown key is
  dropped as `unsupported`/`unknown_setting`; a known key with a bad value, and the
  whole `env` key when any name is blocked, are dropped as
  `unsupported`/`invalid_value`. The launch or run continues.
- A map or entry that is not a plain object, an invalid model id, and a map over
  8192 bytes fail closed in both modes.

The `set` handler checks only the saved entry in `save` mode, so a bad value for a
known key is still refused. It then checks the whole resulting map in `use` mode
for shape and size only, and stores the map as it was stored, unknown keys
included. Checking the whole map in `save` mode would let one version-skew value
block every later save of any model on that backend. `get` and `set` therefore
return the stored map (`Record<string, Record<string, unknown>>`), not the cleaned
`use` value. Invalid writes throw a terminal 400 without changing state.
`readModelSettings` reads through ingress with a ten-second timeout and propagates
failures.

The launch preparation (`prepareManagedDispatch`) reads the object one time for
the request backend on each configured launch — implementation, planning, gap-fill and review-fix — and
puts the `use` value in the run config's `modelSettings` field, so the runner
receives only applied keys. It logs one line naming each `model:key (reason)` pair
it drops. A failed read, a structural fault, or an over-size map holds the launch
with `preparation_failed`; a key or value this version cannot use does not. This
read makes no `restateCanServe()` check, as the A/B assignment call does not: a
read that fails gives the same hold. A legacy (unconfigured) project returns
before the read and gets no field.

### ModelPrices

`ModelPrices/builddown` caches public USD-per-token model prices from
`GET <BUILDDOWN_OIDC_ISSUER>/api/model-prices?tier=1`. The query asks the Control
Plane for the optional tier of each price row; a Control Plane on an older release
ignores it and sends no tier. After endpoint registration, boot sends
`refresh({ reason: "boot" })`. The exclusive handler preserves an existing armed
timer, so restarts do not multiply the schedule. Every attempted read arms another
refresh six hours later. Scheduled inputs carry `scheduledFor`; a timer superseded
by a requested refresh does nothing.

Each price row carries `model`, `version`, `effectiveFrom`, the four base rates, and
an optional `tier` with `minPromptTokens` and its own four rates. A request whose
input tokens are equal to or more than `minPromptTokens` pays the tier rates for all
of its tokens; every other request pays the base rates. The schema stays strict: a
tier with a missing rate, an unknown key, a `minPromptTokens` outside 1 to
9007199254740991, or a rate that is not a non-negative decimal makes the whole
answer `invalid-body`.

The shared `current` handler returns `{ prices, fetchedAt, lastError }`.
`fetchedAt` is epoch milliseconds of the last successful read. Failures preserve
the last good prices and timestamp and record only `network`, `http`, or
`invalid-body`. A successful read clears the error, including when prices are
empty. No response text or exception message leaves the bounded `ctx.run` step.
Requests omit credentials, reject redirects, and have a 30-second fetch timeout.
Missing or invalid HTTPS issuer configuration disables fetching and scheduling;
`current` then returns empty prices, a null timestamp and `not-configured`.
`get_issue_report_card` and `get_fleet_report` both read this cache.
The Restate tests run both replay variants, check fixed failure codes and journal/state
sanitization, and inject a short interval to exercise actual delayed retry delivery.
The production interval remains six hours.

Contract synchronization uses a hand copy from the pinned Control-Plane commit
`f654dc7`, because the runner cannot read the private `BuildDownAI/Control-Plane`
repository. Copy `docs/contracts/model-prices/several-models.json`,
`several-models-tier.json`, `empty.json`, `unavailable.json`, and
`response.schema.json` byte for byte into
`src/__tests__/fixtures/contracts/model-prices/`. Verify the supplied SHA-256 hashes
before writing the copies, and record the commit and hashes in `contracts.lock.json`.
Never edit the copied files. The contract test checks all five hashes and validates
recorded successful bodies against both the producer schema and the consumer
validator. Both Restate harness variants replay the producer exchanges, including the
tiered recording.

## PostPushReviewPublication

`PostPushReviewPublication` is a virtual object keyed by `<owner>/<repo>#<prNumber>`.
Its exclusive `publish` handler accepts the pushed head SHA, post-push review pass
`iteration`, body, and inline comments. The shared `get({ headSha, iteration })`
returns the saved result or `null`. State keys are `<headSha>:<iteration>`; results
contain review ID/URL, inline comment IDs and locations, and `inlineFallback`, or
`stale-head`.
The runner’s `submitPrReview` in `src/pipeline/steps/post-push-review.ts` calls `POST <callbackUrl>/runner/review-publication`; see [In-run: the post-push-review step](review-fix-rail.md#in-run-the-post-push-review-step).

Inputs are limited to 48,000 UTF-8 JSON bytes and 100 inline comments. This leaves
room under GitHub's review body limit for fallback formatting and markers. Invalid
inputs and mismatched object keys fail terminally before GitHub is called.

One `publish-review` step obtains an installation token, checks the current PR
head, searches paginated reviews for the head/pass marker, and posts a COMMENT
review pinned to that head if absent. Position validation failures (422) cause
one submission without inline comments, with their text appended to the body.
The native review body prefix is preserved and the publication marker is last.
A separate fallback marker allows retries to recover `inlineFallback`; paginated
review comments recover comment IDs even after a crash following publication.
The step retries up to five times, reconciling before each submission.

The token exists only inside that step: it is never returned, stored in object
state, passed to another handler, or included in errors. Dependency exceptions
are replaced with a fixed message before reaching Restate's journal. Only plain
publication results cross the step boundary.

## The KeyBinding object

`KeyBinding` (`src/restate/key-binding.ts`) serializes binding and clearing a stored key
reference to one destination. Its exclusive handlers own `key_bindings`; each performs one
SQLite transaction in one `ctx.run`. Synchronous reads check destinations before secret use.
Only admin HTTP handlers call its timed ingress helpers. Inputs contain a destination only
(or `{}` for clear), never a secret. PUT fails closed if binding conflicts or ingress is
unavailable; DELETE removes the secret before clearing. See [Stored key safety](key-safety.md)
for the schema, handler contract, legacy behavior and adoption rules.

Fly and local Docker first-run and gap-fill `ImplementationRun` runners, and Fly and local Docker `PlanningRun` runners (AII-2479), launch in serve mode, exposing the service `Runner_<runId>` (the run id is the dispatch id). The workflow registers the runner deployment, saves its deployment id in the private launch intent, and makes one `run` call. Restate journals the call across server restarts. The `run` handler can also call an allowlisted read tool of `orchestratorTools` (`kg_hybrid_search`) for the pipeline, on the same Restate connection, and journals its arguments and answer. When the call ends, the workflow saves the sanitized returned result body in the private launch intent in `record-runner-result`, then accepts it in `accept-runner-result` and records usage. It then finalizes the job, removes the machine or container and deployment, and releases admission; cancellation and deadlines stop the runner call before cleanup.

Serve mode is selected only by the journaled launch result, so runs launched before serve mode keep their polling path on replay. A `PlanningRun` serves the same way, with the differences in § "The planning run": it saves no result (it has no recovery object), retries the intake for up to 15 minutes, and closes the row and parks the issue at every end that has no plan. A planning run on Fly that started before the deploy and has no stored `dispatch` result can lose its plan after a crash or a hand deploy; the row still closes and the issue is parked, and a self-deploy first waits for open runs. A runner image older than AII-2476 refuses the phase `planning` and stops, so the run ends with no plan and the issue is parked; a project with its own runner image must build it again from the new base image first. After a merge that changes this path, check with `get_deploy_posture` that `runnerChannel.channelCommit` is the merged commit before new issues are planned, because an older image refuses the phase and the issue is parked.

Owner recovery runs outside the workflow journal. A private launch-time serve marker distinguishes these machines and containers from older polling runs. For a serve run, recovery removes the Fly machine or local container first, confirms its status is `ended`, removes the persisted deployment, then replays the saved result intake and records its usage before finalizing and releasing. Intake and usage are safe to repeat after a successful workflow intake. A failed replay keeps the run and reservation for another recovery attempt; an operator can free an irreparable run with `release_dispatch_reservation`. Serve intents without a saved result finalize and release as usual. Already-absent resources are safe to retry; failed removal or unconfirmed termination retains admission. GitHub Actions and Fly or local intents without serve evidence keep their existing recovery path.

Known gap (AII-2036): a deployment can remain registered if the orchestrator dies before cleanup, especially between registration and persisting its id. Recovery can remove a deployment only when its id was saved; there is no deployment discovery sweep.

### Base KG refresh holds

The boot-resolved refresh identity uses the fixed `kg-base` `KgRepo` key in base mode. `KgRepo.submit` includes `baseMode: true` on both new and resumed workflow inputs; customer inputs omit it. A base-mode hold has no snapshot PR: status returns `snapshotPr: null` and tools return `snapshotPrUrl: null`. Accept imports the held dispatch package into Stardog; cancel and timeout need no PR comment, close or merge. Clean and warnings reports import without invoking the sidecar rail. Dry runs keep their existing behavior.


### Base refresh Stardog steps

`KgRefresh` shares one cancellation commit point before merge or Stardog import.
`served-triples` runs before the dispatch, not in the import. A live base-mode run
with no baseline counts every named graph of the run's frozen target with one
`ctx.run` step (`countTriplesPerGraph`), and the dispatch envelope carries the sum
of the graphs whose name does not start with `tag:stardog:`. It uses
`maxRetryAttempts: 3`, spaced by the same poll interval as `stardog-ready`, so a
slow endpoint is not given up in under a second. The number is journaled: a
dispatch retry or a replay sends the same number and never counts again. When every
attempt fails, the run ends as `workflow_error` before the dispatch; a run never
starts with an unknown count. A dry run, a run with a baseline, a resumed hold and
a customer-mode run do not count.
`stardog-ready` signs in (in token mode that is all it does; in password mode it
then sends one `ASK {}` query to the database of the refresh's frozen target),
retrying every 30 seconds for up to ten minutes
to let a slow Stardog Run endpoint start before the upload. Missing credentials,
an unconfigured client or, in password mode, a missing database or a query address
that is not a valid HTTPS URL fail immediately. The workflow exposes `step: "stardog-ready"`
while waiting.
`stardog-import` uses `maxRetryAttempts: 1`: it checks the manifest, metadata and
listed files, then loads them in one of two ways. In **token mode** it posts
`kit.yaml` followed by each `data` entry's `file`, in list order. The `kit.yaml`
`data` list contains objects with a string `file` field:
`ontology.ttl` or `data/[A-Za-z0-9._-]+\.nt`, with no `..`. Plain string entries
are rejected. Before any request, the client reads each `data` entry's `graph`:
`data: []` sends no clear, and a missing or non-array `data` list, or an invalid
graph, fails the step before any request. After sign-in and before the import
POST, it sends one SPARQL update to the same endpoint and database as the count
query, `CLEAR SILENT GRAPH <iri>` for each distinct `.nt` graph, joined with `;`.
`ontology.ttl` is never cleared: its graph, `tag:stardog:api:context:schema`, is
a Stardog system graph and no test proves a clear of it is safe. Every cleared
graph must match `/^https?:\/\/[^\x00-\x20<>"{}|\\^`]+$/u`, which blocks a SPARQL
injection and any `tag:stardog:` graph; set `namespace:` in `sources.yml` to an
`http://` or `https://` IRI that matches, or every import fails before any
request. In token mode, sign-in, the clear and the import POST each get
their own 30-second deadline, and the import deadline starts after the clear.
Only `response.ok` is read and the clear's body is cancelled unparsed.
In token mode, import identifiers must be nonempty strings of at most 256 characters, contain no control or whitespace characters, and contain neither the API token nor the bearer; all other values are accepted.
In token mode, a lost acknowledgement
across a restart can repeat the POST; `replace=true` does not replace the earlier
import, which is why the clear is explicit, and a repeated `stardog-import` step
clears and imports again. The repeat can clear while the first import still runs;
the result stays correct because both imports load the same package, and
`stardog-verify` checks the count after.

In **password mode** `stardog-import` sends no console or platform request. It
reads and checks every `data` entry before any request — a `.nt` file's graph
must be an `http(s)` IRI, `ontology.ttl` must name
`tag:stardog:api:context:schema`, and any other or malformed entry fails the
step — then sends one `CLEAR SILENT ALL` update to the same endpoint and
database, then one `PUT` per distinct graph in first-appearance order to
`?graph=<iri>`, with `application/n-triples` for `.nt` and `text/turtle` for the
ontology. Entries that name the same graph travel in one request, because a
`PUT` replaces the whole graph and a second one would discard the first file;
`data/cards.nt` loads into `tag:builddown:kg:cards`, the graph the
control plane's semantic search option names. The whole load has one 12-minute
total deadline, and each request stops at the earlier of that total and its own
five minutes, started just before that request. A refused `PUT`, or one that
passes its five minutes or fails in transport, names its file or files and ends with the
warning that Stardog has no good graph, and never carries the response body.
A load stopped by the total fails with `Stardog load timed out after 720000 ms in
total`, which names no file and carries the same warning once the clear was
accepted; while the clear is pending it says the KG graphs may be cleared.
Its saved result contains `{ kitId, publishId, expectedTriples, target }`, with
`kitId` and `publishId` both `direct`.
`stardog-wait` reads at most four minutes per attempt and throws when no terminal
event arrives. A direct load finished inside `stardog-import`, so for its saved
kit id `direct` `readEvents` answers `done` without a request, whatever the mode
is by then, and the step returns at once. Its
options are `maxRetryDuration: 1200000`,
`initialRetryInterval: 30000`, `maxRetryInterval: 30000`, `retryIntervalFactor: 1`.
Setting both intervals avoids the SDK's default ten-second cap. Restate owns the
retries and restart recovery; the workflow has no polling loop or clock deadline.
`stardog-verify` uses `maxRetryAttempts: 3` and compares a billed COUNT query with
`expectedTriples`. Only then does `baseline` record the report's part counts.
`read-served-stamp` then reads the served stamp for the success record; an error
gives `null` and never fails or retries the refresh.
A configuration error ends `served-triples`, `stardog-wait` and `stardog-verify` at
once, with no retry: a missing Stardog Run token, an unconfigured client
(`served-triples`), an import that needs token mode (`stardog-wait` only) or, in
password mode, a query address that is not a valid HTTPS URL. Each other error
keeps the step's retry options.
Failures end `stardog-import-failed` without changing the baseline. Only failures
after `stardog-import` returns (wait or verify), and a failure after an accepted
clear, include the warning that Stardog has no good graph until a new import
passes. A clear refused with an HTTP status means nothing changed; a clear that
times out or fails in transport may have been applied, because Stardog can apply
a clear whose answer is lost.

The import wait budget is twenty minutes. Deploy drain counts all open
invocations and waits at most 75 minutes, including runner time. In token mode an
import attempt stays below the twenty-minute invocation abort timeout. In
password mode each request stops at the earlier of five minutes and the load's
12-minute total, which is below the fifteen-minute inactivity limit; a load that
reaches either fails the step, and the refresh ends `stardog-import-failed`.
`package-cleanup` removes
the entire Stardog package root on final base outcomes, preserving only packages
handed off to a hold. Tokens are read inside client calls and never journaled.

### ClaudeReviewStart

`ClaudeReviewStart` is an exclusive object keyed by `owner/repo#prNumber`, composed
in `src/index.ts`. Its `start({ ref, allowDraft })` handler reads fresh PR eligibility
and records the head after accepted dispatches or final 404/422 responses.
Transient failures store nothing; the next `ClaudeReviewRepair.tick` calls again. Webhook delivery ids
provide send idempotency; the record deduplicates webhook and repair tick calls together.
Only the head is stored; tokens are minted inside journaled operations and never
returned by them. See [review start limits](review-fix-rail.md#durable-claude-review-starts).

### MergeCapture

`MergeCapture` (`src/restate/merge-capture.ts`) is an exclusive object keyed by
`owner/repo#prNumber`, composed in `src/index.ts` and registered beside
`ClaudeReviewStart`. Its strict input is `{ issueId: string | null }` and its
result is `"captured"`, `"gone"` or `"failed"`. A capture starts from a stored
`pr_merge_capture` row, not from the reconciliation job: after `markMerged`,
`runReconciliations` calls `recordMergeForCapture`, whose `INSERT OR IGNORE`
writes one row for the merge. At the end of every poll tick, including one with no
pending reconciliation, `mergesToCapture(5, now)` selects up to five rows not
captured under the current `CAPTURE_RULE` whose `capture_sent_at` is NULL or at
least an hour old, with never-sent rows first. Each selected row is sent as one
one-way `capture` with the idempotency key
`merge-capture:<repo>#<prNumber>:<sentAt>`, and `markCaptureSent` records the
accepted send. A send Restate refuses returns `false` and leaves the marker unset;
a send accepted but never run is sent again after an hour.

The exclusive `capture` handler runs the existing merge capture unchanged in a
single `ctx.run("capture merge")` step with `maxRetryAttempts: 5`, so a capture
that throws is tried again outside the poll loop. The step catches
`MergeGoneError` (GitHub 404 or 410) and returns `"gone"` instead of throwing, so
the retry policy does not retry a gone pull request; a second step,
`ctx.run("mark gone", …)`, calls `markCaptureGone` and the handler answers
`"gone"`. A key that does not parse as `owner/repo#number` answers `"failed"`
without running either step. An exhausted step (a non-cancellation
`TerminalError`) logs `[merge-capture] <key> failed` and answers `"failed"`
without changing any row; the row stays below the rule and is sent again after an
hour. Cancellation and every other error propagate. The GitHub token is read
inside the step and the step returns only its outcome, so the token is never
journaled. See
[AII-2342](https://linear.app/eudoxus/issue/AII-2342/correct-the-review-escape-and-capture-the-commit-ids-the-size-and-the).

### ClaudeReviewRepair

`ClaudeReviewRepair` has production key `orchestrator` and one exclusive `tick`.
Its strict input is `{ repositories: [{ repository, ref, pulls: [{ number, headSha }] }] }`,
where repository is `owner/repo`. Its sole state key `heads` is a
`Record<string, string>` mapping `owner/repo#prNumber` to the message head SHA.
Tick reads the old map and builds an empty replacement. Unchanged heads are
copied; other heads call `ClaudeReviewStart.start({ ref, allowDraft: false })`
through `ctx.objectClient`. Only `started` and `same` are retained. Non-cancellation
terminal errors log one warning and continue; cancellation and other errors
propagate. The replacement removes omitted PRs and repositories.

The handler has no sleep, no delayed send, and no `ctx.run`. The poll remains the
clock and lister: it sends one bounded ingress message after checking readiness,
reusing the existing PR list. The object has no dependencies, GitHub requests or tokens.
There is no Restate timer: a due timer at boot counts as non-completed work and
can delay registration by the 60-second retry interval, or block it indefinitely
on rollback to an image without this object. Listing stays in the poll to avoid
another token, GitHub request each minute, and a long-step time limit.
An open tick still holds deploy drain; a hard restart during it retains the
known registration gap. See [review start limits](review-fix-rail.md#durable-claude-review-starts)
for sequential-call delays, omitted-list retries, drafts and stale snapshot limits.

Tools called by code provide typed data in `structuredContent` using a shared zod schema. See [A tool that code calls](mcp-server.md#a-tool-that-code-calls) for the handler, caller, and fixture rules.
