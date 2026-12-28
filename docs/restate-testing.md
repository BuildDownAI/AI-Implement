# Restate tests: the components, the fakes, and when to write one

A reference for the two test tiers that cover the Restate code under `src/restate/`. It walks one file, `src/__tests__/restate/tools.restate.test.ts`, component by component, explains what stands in for what in each tier, and gives the rule for choosing a Restate test over a unit test. `docs/restate.md` § Testing holds the operator rule and the CI wiring; this page is the reader's guide to the files themselves.

## The two tiers in one table

| | Unit tier | Restate tier |
|---|---|---|
| Where | `src/__tests__/<module>.test.ts` | `src/__tests__/restate/<module>.restate.test.ts` |
| Runs with | `npm test` (vitest, default config) | `npm run test:restate` (`vitest.restate.config.ts`) |
| Needs Docker | No | No. The tests run on the `restate-server` binary from `node_modules` |
| Engine present | No. The handler is called as a plain function | Yes. A real `restate-server` journals the call and delivers it over HTTP/2 to the in-process SDK endpoint |
| What it proves | The branch logic, the error mapping, the wire shapes, the time boundaries | What the engine does with the handler: serialisation, retry, idempotency, suspension, discovery metadata, ingress serde |
| Cost | Milliseconds per test | About a second per scenario, plus one server boot per variant per file (seconds) |
| Type-check | `npm run typecheck` | `npm run typecheck` (covers `src/__tests__/restate/` through `tsconfig.tests.json`; the `unit-tests` CI job runs it) |
| CI job | `unit-tests` in `.github/workflows/unit-tests.yml` | `restate-tests-binary` (the binary runtime, the one production runs; three passes since AII-1158, kept from AII-993 so a scenario that fails one run in three fails the PR that adds it; each pass is split into two shards with vitest `--shard`, so six jobs run side by side) in the same workflow, in parallel with `unit-tests`, on every PR to `testing`, `main`, and the grouping branches |

The default suite excludes `src/__tests__/restate/**` in `vitest.config.ts`, so a dispatched runner never starts a Restate server for them.

## Walkthrough: `tools.restate.test.ts`

The file covers the `orchestratorTools` service (`src/restate/tools.ts`) and the `tool()` wrapper every handler is built with. Read it top to bottom as six components.

### 1. The harness import

```ts
import { VARIANTS, callService, startVariants, stopAll } from "./harness.js";
```

`src/__tests__/restate/harness.ts` is the only place a server, a variant, or a fetch helper is declared. A test file never declares its own. The harness exports:

| Export | What it is |
|---|---|
| `VARIANTS` | The one server configuration, `strict`: immediate journal replay (an inactivity timeout of 0 s, so a waiting call suspends at once) with one attempt, killed after it. A scenario that exercises engine retries uses `startRetryEnabled` instead. Each entry is a one-element `[label]` tuple |
| `startVariants(services)` | Boots one `restate-server` per variant with `startBinaryEnvironment`, registering exactly the services passed. Returns a `Map<label, environment>` |
| `stopAll(environments)` | Stops every server. Always called from `afterAll` |
| `callService`, `callObject`, `callWorkflow` | POST helpers that build the ingress URL the way `@restatedev/restate-sdk-clients` does (`/<service>/<handler>`, `/<object>/<key>/<handler>`) and read the response with the empty-body rule |

**The empty-body rule.** A `void` handler answers a success with an empty 2xx body. The helper reads `response.text()` first and returns `undefined` for an empty string. A copy of this helper that called `response.json()` directly failed all thirteen `issue`/`revoke` scenarios once (AII-709). A non-2xx response throws with the status and body text in the message, which is how a scenario asserts an ingress-level 4xx.

### 2. The two variants, and why every scenario runs twice

`it.each(VARIANTS.map(([label]) => label))` runs each scenario once per variant:

- **`alwaysReplay`** makes the server suspend and replay the handler at every journal entry. A handler that reads the wall clock, calls `Math.random()`, or mutates outer state produces a different journal on replay and fails here. It is the determinism check.
- **`disableRetries`** makes a thrown handler error fail the invocation at once instead of retrying. It surfaces error paths without waiting out a backoff.

A scenario whose observable result must be the same under both is the normal case. A scenario that depends on retry (the raw-handler test in component 6) runs against `alwaysReplay` only, with a comment saying why.

### 3. The fixture services

Beside the real `orchestratorTools`, the file builds three tiny services inline. Each exists to prove one property of the `tool()` wrapper that the real handlers do not reach on their own:

| Service | Handler | Proves |
|---|---|---|
| `failingTools` | `always_throws`, built with `tool()`, throws `Error("boom")` | The wrapper's `try/catch` turns a thrown error into a completed `isError: true` result, so Restate does not retry a broken handler forever and `/mcp` is never held open |
| `suspendingTools` | `sleep_then_succeed`, built with `tool()`, awaits `ctx.sleep(50)` | The wrapper does not intercept Restate's own suspension signal. `ctx.sleep` is a durable timer that forces the attempt to suspend; the SDK throws internally to unwind, and the wrapper must rethrow that (`restate.internal.isSuspendedError`) instead of converting it to a false failure |
| `idempotentTools` | `throws_once_then_succeeds`, a raw handler with no `tool()` | Restate's retry plus idempotency-key primitive. `tool()` catches every throw, so no real write ever lets Restate retry; a raw handler is the only way to watch the engine retry once and then dedup a second keyed call |

This is the pattern for a fixture in the Restate tier: a service small enough that the assertion isolates one engine behaviour, registered next to the real service in the same container.

### 4. `beforeAll`: the process-side fakes

```ts
dedup.getDb();            // DEDUP_DB_PATH=":memory:" from vitest.restate.config.ts
initLogTable();           // dispatch_log, read by getInFlightJobs
initMappingsTable();      // mappings, read by list_projects / get_project_binding
initSettingsTable();      // settings, read by getRunnerMode
dedup.getDb().prepare("INSERT INTO mappings ...").run("BDS", "BuildDownAI", "skills", "claude.yml", "testing", '{"SUPER_SECRET":"leak-me"}');
setKgMemoryProvider(null);
environments = await startVariants([orchestratorTools, failingTools, suspendingTools, idempotentTools]);
```

Nothing here is a mock in the `vi.mock` sense. The handlers run their real code against real modules, and the environment around them is substituted:

- **The database** is an in-memory SQLite, created by the config's `env` block before any module imports. The `beforeAll` creates only the tables the handlers under test read.
- **One fixture row** carries a deliberately secret-looking `extra_env` value. Two scenarios assert the string never appears in a response, which is the leak check for `list_projects` and `get_project_binding`.
- **The memory provider** is set to `null`, so every `kg_*` handler takes its "no memory provider is configured" branch. A scenario asserts that exact text.
- **The server** starts last, after the tables exist, because the first scenario calls a handler that reads them. The hook has a 60 s cap.

`vitest.restate.config.ts` also loads two setup files, the same two the default suite loads. `scrub-ambient-env.ts` first deletes every environment variable the allowlist does not cover; the binary the scenarios start needs nothing more. Then `clear-runner-credentials.ts` deletes `RUN_TOKEN`, `RUNNER_CALLBACK_URL` and the other runner credentials before each test, so a suite running inside a dispatched runner can never reach a real callback endpoint. [unit-tests.md](unit-tests.md) § Isolation from the machine owns both.

### 5. The scenarios, by what only the engine can prove

| Scenario | Engine behaviour under test |
|---|---|
| Admin caller gets the health payload | The ingress deserialises `{ caller, args }` through the zod serde and the handler's JSON text result round-trips back |
| `caller.role: null` refused | The role assertion runs inside the wrapper on the real wire, not only in the unit tier's direct call |
| Admin API lists `mcp.type: tool`, `mcp.role: user` | The metadata `tool()` attaches reaches the deployment record `discoverTools()` reads. Note: the record appears only after the handler has been invoked once against that environment, so every discovery scenario calls the handler first |
| Throwing handler answers 200 `isError` | Restate saw a completed invocation, not a retryable failure |
| `ctx.sleep` handler completes | The suspension round-trip (suspend, timer fires, resume, complete) works through the wrapper |
| Read handlers (`get_runner_mode`, `list_projects`, `get_project_binding`, `get_issue_dispatch_status`) | Real handler bodies against the fixture tables, through the ingress. `get_project_binding` also reads a settings row written mid-test, proving the handler reads live state |
| `identifier: 5` is refused with 4xx | The zod serde rejects before the handler body runs; `callService` surfaces the status in the thrown error |
| Write metadata and discovered JSON schema | `trigger_kg_refresh` declares the removed `dryRun`/`acceptNewBaseline` booleans (so zod does not strip them before the refusal) and `add_project` declares the `reviewers` shape, as the admin API projects them. This is the schema an MCP client sees |
| User refused a write tool | The `admin` role gate holds over the real ingress and the action never runs |
| `pause_project` with one idempotency key, called twice with opposite `paused` | Restate attaches the second call to the first result; the handler never sees the second `args`. The assertion reads `getMappings()` from the fixture DB, an observable effect, not a journal internal |
| Raw handler throws once, then succeeds, then a keyed repeat does not run again | The engine's own retry (attempt count reaches 2) and the keyed dedup (count stays 2) |

The last two scenarios are the ones the issue AII-713 was about. They cannot exist in the unit tier because the unit tier has no engine to retry or to dedup.

### 6. What the companion file adds

`operator-object.restate.test.ts` follows the same shape against the `Operator` Virtual Object and adds the properties a Virtual Object is for:

- Two concurrent `refresh` calls presenting the same current hash both succeed with the same `ok` answer (the orchestrator derives the one new token outside Restate). Only an `exclusive` handler queue can prove this.
- A presentation of the previous hash inside the grace window answers `ok` when its `nextHash` equals the rotated-in `currentHash`, and `unavailable` (nothing cleared) when it differs.
- Unknown hash, expired family, `revoke`, sign-in after revoke, and `describe` each assert the state through a shared read, never a journal read.
- One scenario runs the same sequence against both variants and asserts the two results are equal, which is the replay-determinism check for handlers that use `ctx.date.now()` (the `Operator` object no longer uses `ctx.rand`; the same scenario asserts the concurrent answer equals the rotation and carries no token).
- One scenario seeds a legacy-shape family and legacy `refresh` invocations through a stand-in `Operator` registered with the pre-AII-1287 handlers, runs `scrubOperatorLegacyTokens` against the test server's admin API, and asserts `state`, `sys_invocation` and `sys_journal` hold no raw token and no completed legacy invocation, that the settings row is written (injected store), and that a second run is a no-op.

The exact grace-window boundary is not here. A real server can only reach it with a 30 s wait, so `decideRefresh` was factored out as a pure function of state and time and is unit-tested in `src/__tests__/operator-object.test.ts` on both sides of the boundary.

## How the fakes work in the unit tier

The unit tier for the same modules, `src/__tests__/tools.test.ts` and `src/__tests__/operator-object.test.ts`, substitutes the engine itself:

| Fake | What it replaces | How |
|---|---|---|
| `fakeContext(handlerName)` | `restate.Context` | An object with only `request()` returning `{ target: { handler } }`, because that is the one context call the `tool()` wrapper makes. `restate.handlers.handler` returns a plain callable, so the test calls `myTool(fakeContext("my_tool"), { caller, args })` directly |
| `vi.mock("../admin.js")` | The six admin action functions the write tools call | Mocked wholesale so a write scenario asserts the action was called with the right arguments and the handler mapped its return to the right result text |
| `vi.mock("../report-card.js")`, `vi.mock("../config.js")` (partial) | Report and mapping reads | Return values set per test |
| A faked `fetch` passed through `deps` | The Restate admin API and ingress | `discoverTools()` and `callTool()` take `fetchImpl` in their deps, so the test hands them canned responses: a metadata body, a 4xx, a 5xx, an empty body, a connection error |
| `UNROUTABLE_INGRESS` (`http://127.0.0.1:59999`) | A down sidecar | Nothing listens there, so `RestateRefreshAuthority` gets a fast `ECONNREFUSED` and the test asserts the `unavailable` mapping |
| `decideRefresh(family, presentedHash, now)` | The `refresh` handler's branch logic | A pure function called with a hand-built `FamilyState` and an explicit `now`, so the 30 s boundary costs nothing |
| A temp SQLite file per test | The orchestrator DB | `DEDUP_DB_PATH` pointed at a fresh file in `beforeEach`, tables created by `initMcpOAuthTables()` |
| `vi.mock("../access-entries.js")`, `vi.mock("../mcp-auth-events.js")` | Allowlist and audit sink | Default to "admit", overridden by the scenarios that test the re-check and the revoke |

The unit tier never proves that Restate would call the handler this way. It proves what the handler does once called. That split is deliberate: the Restate tier holds the engine facts, the unit tier holds the branches.

## When to write a Restate test, and when a unit test

Ask one question about the assertion: **if Restate were removed from the picture, would the assertion still mean something?**

- **Yes: unit test.** Parsing, formatting, a state-table branch, an error-to-status mapping, an exact time boundary, a wire shape the code builds, a fake-able I/O outcome. Every dispatched runner runs `npm test` with no Docker, so this tier is where the bulk of the assertions belong.
- **No: Restate test.** The assertion is about what the engine does with the handler.

The engine facts that need the Restate tier, with the scenario that shows each:

| Engine fact | Example scenario |
|---|---|
| `exclusive` handlers serialise callers on one key | Two concurrent `refresh` calls converge on one pair |
| The engine retries a thrown handler error | `throws_once_then_succeeds` reaches attempt 2 |
| An idempotency key attaches a repeat call to the first result | `pause_project` twice with one key |
| A suspension (`ctx.sleep`, `ctx.call`, awakeables) resumes and completes | `sleep_then_succeed` answers `done` |
| Replay is deterministic for this handler | The same sequence is equal under `alwaysReplay` and `disableRetries` |
| The ingress serde rejects bad input before the handler | `identifier: 5` answers 4xx |
| Handler metadata reaches the admin API's deployment record | `mcp.type` / `mcp.role` and the projected JSON schema |
| A wrapper property holds on the real wire, not only in a direct call | Role refusal and `isError` conversion through the ingress |

Three rules the files follow:

1. **Assert an observable effect, never a journal internal.** A returned value, a state read through a shared handler, a call count on a fixture, a row in the fixture DB.
2. **Register only the services the scenario needs**, and build a fixture service when a real handler cannot reach the property under test.
3. **Keep the slow boundary in the unit tier.** Anything that needs a real 30 s wait is factored into a pure function and tested there.

An issue that adds or changes Restate behaviour writes the unit tests first, then the Restate scenarios, and states the order in its acceptance criteria. An issue with no Restate surface says "unit tests only" so the absence is a decision (`docs/restate.md` § "How an issue adds Restate tests").

## Running and debugging

```bash
npm run test:restate
npm run typecheck
```

The scenario runs set the Restate SDK log level to `WARN` (`vitest.restate.config.ts`, AII-1161), so the SDK's one-line-per-step `INFO` output stays out of the log. To see those lines for a local repro, run `RESTATE_LOGGING=INFO npm run test:restate`; the config accepts the SDK's five names (`TRACE`, `DEBUG`, `INFO`, `WARN`, `ERROR`) in any case, keeps `WARN` for an empty value, and warns once and keeps `WARN` for an unknown name (`src/restate/log-level.ts`).

One runtime serves every scenario file (AII-914, AII-1195): `src/__tests__/restate/binary-environment.ts` spawns the `@restatedev/restate-server` platform binary that `RestateSidecar` runs in production, on three loopback ports with a temp base directory, with `RESTATE_LISTEN_MODE=tcp` because the default unix sockets under that directory overflow macOS's 104-byte `SUN_LEN` with its long `os.tmpdir()`. No Docker, so it works in a dispatched runner. The earlier Docker-container runtime and its `RESTATE_TEST_RUNTIME` switch are gone; the variable is ignored. A missing platform binary throws `RestateBinaryNotFoundError`; there is no fallback. `startedRestateServer.restart()` restarts the server child process. Things that trip a first-time author:

- A deployment's handler metadata is empty until a handler has been invoked once in that environment. Call the handler, then read `GET <adminAPIBaseUrl>/services/<name>`.
- Restate answers registration for a known URI with the old deployment and the old services. A test that registers its own deployment checks that the answer lists the expected service. Remove the deployment in cleanup with `removeDeployment`, or every deployment at a server's address with `removeDeploymentsAt` in `harness.ts`, which checks each removal answers 404. See `runner-service.restate.test.ts` and `endpoint.restate.test.ts`.
- The `disableRetries` variant fails a throwing handler at once. A scenario that needs a retry to succeed runs against `alwaysReplay` only, with a comment.
- Module-level setters (`setKgMemoryProvider`, `setActiveKgRefresh`, `setProviderRegistry`, `setRefreshAuthority`) are process globals. Set them in `beforeAll` or the test, and reset them in `afterEach` where a test changes them.
- `startVariants` hosts the services on its own endpoint and is what every other file in this folder uses. `startRestateEndpoint` and `restateServices()` in `src/restate/endpoint.ts`, with `register` in `src/restate/admin-api.ts`, are the one exception: `endpoint.restate.test.ts` (AII-727, below) starts a binary with a probe service specifically so it can call those functions directly, rather than going through the harness's own internal registration. Its AII-2378 describes also start the two-phase server (`startRestateEndpoints`) and drive boot's add-on path (`serveAndRegisterAddons`) with the real admin API. Each of their tests starts a server of its own and removes every deployment at that server's address in its own cleanup, and a restart serves the next version through the same server's mounted map, so no port is released and taken again.

## Registration against a real server (AII-727, AII-1195)

`endpoint.restate.test.ts` is the one file in this folder that does not call `startVariants()` for its registration block: it must invoke `startRestateEndpoint()` and `register()` itself, and `startVariants()` auto-registers its own internal endpoint. It starts a `restate-server` binary through `startBinaryEnvironment` with a single probe service, then calls the production `register()` against that server's admin URL.

The server and this process's SDK endpoint are both on the host, so the endpoint keeps the production bind, `127.0.0.1` (`restateBindAddress()`'s default — ADR 023's loopback-only rule), and that same address is what `register()` advertises and the server dials. No address rewriting is needed and `src/restate/endpoint.ts` is unchanged. The block runs in the `restate-tests-binary` CI job like every other file in this folder. Until AII-1195 it ran in a container behind a tunnelling proxy and was skipped on the binary runtime.

## Coverage as of the AII-727 tree (2026-09-25)

What the Restate tier proves today: exclusive-handler serialisation, the in-window grace path, unknown-hash and expired handling, `revoke`, `describe`, replay determinism across both variants, the `tool()` wrapper's role, error, and suspension behaviour over the real wire, the migrated read handlers through the ingress, the ingress serde 4xx, discovery metadata and projected schemas for reads and writes, a user refused a write over the wire, idempotency-key dedup on `pause_project`, and engine retry on a raw handler. The write tools' business logic has a full fake-backed unit tier.

AII-727 closes five of the gaps this section used to list:

- **The stale-hash `clearAll` branch** now runs against the real `refresh` handler (`operatorObject.object.refresh`, called through a fake `ObjectContext` — the SDK's own public `VirtualObjectDefinition` type only declares `name`; the registered handler functions live on a runtime-only `object` property) in `operator-object.test.ts`, one tick past `GRACE_MS` and again exactly at the boundary. Deleting `if (decision.clear) ctx.clearAll()` fails this suite.
- **`startRestateEndpoint()` and `restateServices()`** are exercised end to end against a real server 1.7.10 in `endpoint.restate.test.ts` (both bound services answer through the `restate-server` binary's ingress after a real registration), plus a static unit-tier pin in `restate-endpoint.test.ts` (`restateServices().map((service) => service.name)`).
- **`register()` itself has met a real admin API.** `endpoint-registration.restate.test.ts` (AII-721, already in the tree before this issue) proved the drain-check helper, `queryNonCompletedInvocations()`, against a real admin API in isolation — zero, a suspended-plus-queued pair, and persistent Virtual Object state not counting. `endpoint.restate.test.ts` (AII-727) is what proves `register()`'s own orchestration around that already-proven helper: an unchanged re-registration stays success, and a changed service set at the same URI is `declined-conflict` while a non-completed invocation is pinned to the old deployment and `registered-drained-force` once it drains — using a genuinely in-flight invocation (the `refresh` test seam below), not a fake invocation count.
- **`RestateRefreshAuthority` has met a real ingress**: `operator-object.restate.test.ts` runs `rotate()` with the allowlist mocked to deny, against the real server — `denied`, exactly one `POST .../revoke` (a spy wrapping the real `fetchImpl`), and a subsequent `describe` returning all-null.
- **`describe` during an in-flight exclusive `refresh`**: `operator-object.restate.test.ts` starts a `refresh` call carrying a new, test-only `sleepMs` field (`src/restate/operator-object.ts`) that makes the handler durably sleep — still holding the exclusive lock — before deciding; a concurrent `describe` on the same key answers well before the sleep's own deadline. `sleepMs` is inert whenever omitted, which is every production call path, so it never touches `decideRefresh`'s branch or the alwaysReplay-vs-disableRetries equivalence check in the same file.

Known gaps, for the next issue that touches the area:

| Gap | Why it matters |
|---|---|
| `restate-tests-binary` is not a required check on `testing` | A red job does not block a merge until an operator marks the check required |

## `review-fix-pilot.restate.test.ts`: the production-composition fault matrix (AII-813)

`review-fix-attempt.restate.test.ts` (AII-796) and `review-fix-pr.restate.test.ts` (AII-800)
prove the durable workflow and PR coordinator against fully in-memory `store`/`worker`/
`finalizer` doubles — fast, but they never exercise `SqliteReviewFixAttemptStore`'s real
admission SQL, `review-fix-finalize.ts`'s real approval-effect idempotency, or `GithubReviewFixWorker`/`createReviewFixGithubAdapter`'s real
reconciliation logic. `review-fix-pilot.restate.test.ts` composes those production modules for
real — the same `createReviewFixPR` / `createReviewFixAttempt` / `SqliteReviewFixAttemptStore` /
`createReviewFixFinalizer` / `GithubReviewFixWorker` / `createReviewFixGithubAdapter` /
`createReviewFixIngressClient` a live pilot would run — and fakes only the external GitHub transport,
the GitHub REST fetch layer, and the PR coordinator's admission-eligibility/pending-feedback
reads (the same seams `review-fix-production.ts` itself calls out to GitHub for). Both files stay
in the tree; this one does not re-prove the fixed 5-second coalescing window's exact timing,
which AII-800's suite already covers precisely against a faster-to-assert fake.

**What this file's assertions are proof of, by claim type:**

| Claim | Kind | Where |
|---|---|---|
| Admission SQL (capacity, PR budget, pause, 30-finding cap, re-admission of a re-reported finding) is race-free and idempotent under real `dispatch_admissions`/`dispatch_budget_entries`/`review_fix_attempts` writes | Real engine + real SQLite | every "Admission:" scenario |
| A crashed `ctx.run` step (admission commit before journal, result commit before ACK) converges to exactly one durable effect on engine retry | Real engine + real SQLite | the two `alwaysReplay`-only "crash window" scenarios, `crashAfterFirstCall` |
| A feedback forward whose HTTP ack is lost after the real handler ran, retried under the same idempotency key, yields exactly one outcome | Real engine + real SQLite + real ingress client | "lost acknowledgement" |
| Authenticated runner activity enforces the 16 KiB event and 10 MiB attempt caps, records sequence gaps/final markers, and still accepts cycle evidence after the stream limit | Real callback validator + real SQLite activity/evidence stores; admission uses the real engine, while runner payloads are simulated | "authenticated activity intake preserves gaps" |
| Authenticated runner result intake forwards over the ingress, acknowledges identical retries, and records conflicting retries without approval | Real callback validator + real ingress client + real SQLite result store and engine; runner result payloads are simulated | "authenticated result ingress" |
| A crashed `apply-approval-once` step is retried by the engine and leaves exactly one approval (the adapter's upsert) | Real engine + real SQLite + real finalizer, simulated GitHub write (fake `fetch`) | "a crash after the approval write is retried by the engine" |
| A closed PR and an operator cancel forward `cancel` over the ingress client under `<attemptId>.closed` / `<attemptId>.cancel`; a repeat key is absorbed | Real engine + real SQLite + real ingress client | "a closed PR revokes authority and forwards cancel", "an operator cancel forwards" |
| Cancellation whose accepted GitHub stop response is lost preserves occupancy across SDK endpoint and Restate server restart until the exact run is verified stopped | Real engine + real SQLite, simulated GitHub Actions cancel/status API | "a lost cancellation acknowledgement and endpoint restart" |
| Launch response loss, uncertain-launch reconciliation (including the two-minute-equivalent unknown-launch alert actually firing), the end-of-workflow fallback alert when no loop turn sees the threshold, definitive rejection, duplicate/conflicting result intake, a stale result delivered after the attempt's final outcome (alerts, never rewrites the recorded outcome), GitHub-success-without-result, cancel/closed-PR/unverifiable-termination | Real engine + real SQLite + real worker/finalizer adapters, simulated GitHub Actions API (fake transport/fetch) | the matching named scenarios, including "an unresolved launch that ends before the alert threshold sends the end alert once, as the last command" |
| GitHub-success-without-result specifically never approves *before* the deadline, not just *at* it | Real engine + real SQLite, checked directly against `review_fix_attempts.terminal_outcome_json`/`accepted_result_json` and `dispatch_admissions.released_at` partway through a real (short) deadline window — `RestateEnvironment` has no virtual-clock/timer-control API to fast-forward past the wait instead (confirmed against its type declarations), so this mid-window SQLite read, not a simulated clock, is the deterministic "not yet" proof | "GitHub success without a stored result never approves and stops without approval at the deadline" |
| A restart (replaced SDK endpoint + restarted, disk-backed Restate server) resumes the same attempt from the same SQLite row and the same journal | Real engine + real SQLite, across a genuine server restart | the final "restart" scenario |
| A served review fix on **Fly and on local Docker** registers a real `Runner_<attemptId>`, calls it through Restate, intakes the answer through the real AII-2497 intake, applies exactly one `apply-approval-once` effect, closes the row `completed`/`success`, releases once as `finalized`, reads no `read-run-status-N` status, and removes the machine and the deployment | Real engine + real SQLite + a real in-process runner service and the real intake; the pipeline's model call is a fake `runAutonomous` | "serves a review fix end to end on $backend", plus the unmarked-answer, late-external-review, early-result, nonzero-exit and runner-death served scenarios |
| A served result arriving before the call ends neither finishes nor approves the run; a nonzero exit fails it; the PR head read is journaled and replayed without a second request, and a failed read fails the run without approving | Real engine + real SQLite + a real runner endpoint; the head read's replay proof restarts the disk-backed server while the row-close step is gated | "an early result neither finishes nor approves", "a served fix that exits nonzero fails without approving", and in `review-fix-attempt.restate.test.ts` "a PR-head read that exhausts its attempts..." and "replays a journaled PR-head read..." |
| GitHub's actual dispatch/reconcile/check-run/review/merge-policy behavior, its actual rate limits, and its actual eventual consistency (e.g. `workflow_dispatch` run-listing lag) | **Not proven here** — simulated by hand-built fixtures | needs live evidence |
| The literal two real minutes of `REVIEW_FIX_UNKNOWN_LAUNCH_ALERT_MINUTES` elapsing in production | **Not proven here** — `review-fix-attempt.ts`'s workflow now accepts an optional `unknownLaunchAlertMs` override (defaulting to the real two minutes; production composition leaves it unset), and this suite's shared `attemptWorkflow` reads the threshold per scope and supplies a 500 ms default (`SHORT_UNKNOWN_LAUNCH_ALERT_MS`), so the uncertain-launch scenario asserts one `launch identity still unresolved` alert without a 120s+ test; the loop or the end fallback may send it, depending on whether a loop turn observes the threshold. A separate scenario sets an infinite threshold through the same seam and a sub-three-second deadline, so the attempt finishes just after the deadline plus the test grace and only `alert-unknown-launch-at-end` can fire; it asserts that alert appears once after the completion send and no loop alert appears. This proves the alert-firing code path — the same comparison and callback production uses — end to end against the real engine; it does not independently exercise the production constant's literal value, which is a one-line arithmetic input to that same path | a long-running live/soak test is the only way to observe the real two-minute constant elapse; not required for AII-813 |
| Deployment drain (`register()`'s conflict/force-registration path) and the workflow/journal/idempotency retention configuration | Already proven elsewhere, not duplicated here | `endpoint.restate.test.ts` / `endpoint-registration.restate.test.ts` (drain); retention metadata assertion in `review-fix-attempt.restate.test.ts` (retention) |
| Real Fly Machines/GitHub Actions runner container behavior under the pilot | **Not proven anywhere in this repo's test tree** | needs live evidence — this is the same class of gap the "real `restate-server` binary" row above already names for the engine itself |

CI runs `npm run test:restate` against server 1.7.10 (the `restate-tests-binary` job); its pass/fail there — not this document — is the authoritative evidence for AII-813's "both variants and SDK boundary suite pass" acceptance criterion. This is binary-server evidence, not a live pilot rollout. `npm run typecheck` (which covers the Restate tests) passes as of the commit that added this section.

### `review-fix-managed.restate.test.ts`: managed Codex on GHA (AII-1444)

Composes `createProductionReviewFixServices` with a real model-auth runtime on the `restate-server` binary. Only GitHub's HTTP surface and workflow dispatch are synthetic. It proves ReviewFixPR admission, the protected managed worker, the authenticated result callback, the current-head check and the finalizer; that a moved head, a cancelled attempt and a late result never approve; that occupancy is released only once the run is terminal; that an incapable template fails the queue row with nothing dispatched; and that no bearer, run token or credential reaches a journal value. Engine evidence, not live proof.

## `kg-refresh-pilot.restate.test.ts`: the switched kg-refresh path against production services (AII-896)

`kg-refresh-workflow.restate.test.ts` (AII-894) runs `KgRefresh` and `KgRepo` against fakes for every
dependency. This file composes them through `createProductionKgRefreshServices` and registers them with the
real `orchestratorTools` service, so the gap between the two is covered before AII-685 deletes the legacy path.
It adds no production file.

**Always real:** the composer, `KgRepo`, `KgRefresh`, `trigger_kg_refresh` / `get_kg_status` called through
`callToolAsSystem`, `appendLog` / `updateJobStatus` / the `settings` keys / `getInFlightWork` on an in-memory
SQLite, `mintRunToken` and the `runner_tokens` table, `handleRunnerResult` with the production ingress client,
`runKgRefreshPreflight` (with a credential check that passes), and the four rail gates against a temp-directory
data root and a fixture tarball. **Always simulated:** GitHub (`postWorkflowDispatch`, run status, title search,
cancel, tarball, PR merge, commit status), the runner (the test posts the report itself), and the sidecar.

Two seams are mocked because the composer hard-codes them: `postWorkflowDispatch` (the simulated GitHub) and
`createKgRefreshWorkflow`, wrapped only to point `deps.rail` at the temp tree, shorten the 10 min watch interval to
300 ms, and pass the workflow's own `beforeGate` / `afterStageCommitted` test hooks. Restart scenarios (P3, P4)
run on the retry-enabled disk environment (`startRetryEnabled`, then `replaceEndpoint` and a server restart),
as the review-fix restart scenarios do, not on the two harness variants.

| # | Scenario | Real | Simulated | Asserts |
|---|---|---|---|---|
| P1 | Trigger as system caller, report through the callback, success | Everything listed above | GitHub, runner | One `dispatch_log` row `completed`; `kg_refresh_last_refresh` written once; `get_kg_status` reads `serving`; `KgRepo.status` is `null` |
| P2 | Second trigger while in flight | Tool handler, `KgRepo`, `getInFlightWork` | GitHub, runner | `409 refresh-in-progress` from the handler; one `kg-refresh` in-flight entry; one dispatch |
| P3 | Restart during dispatch | Engine across a server restart, workflow, SQLite | GitHub, runner | One dispatch in total; the run completes after the restart |
| P4 | Restart during the rail (after `stage`) | Engine across a server restart, rail gates on a temp tree | GitHub, sidecar, runner | `fetch` and `stage` each ran once; merge and persist once; `get_kg_status` reads `serving` |
| P5 | Duplicate report, same dispatch id, then a late retry | `handleRunnerResult`, ingress client, `runner_tokens`, workflow | GitHub, runner | Duplicate answers 200, no step twice, `consumed_at` stays null. Late retry after `KgRepo.release`: `409 no-refresh-in-flight` |
| P6 | Operator cancel, then a late report | `makeKgRefreshAdminDeps(...).cancel`, workflow, `updateJobStatus` | GitHub run status and cancel | `cancelWorkflowRun` once; marker held while the run reads `in_progress`; row `failed` / `operator_cancelled`; late report `409` |
| P7 | Dispatch outcome `unknown`, found by title on the second reconcile | Composer, workflow reconcile loop | GitHub dispatch, title search, run status | One dispatch; the watch reads only the found run id |
| P8 | Ingress unreachable at trigger time | `makeKgRefreshAdminDeps(...).trigger`, `callToolAsSystem`, SQLite | Nothing listens on `UNROUTABLE_INGRESS` | `{ status: 503, body: { error: "restate-unavailable" } }`; no row |
| P9 | Boot sweep of a legacy row | `sweepLegacyKgRefreshRows`, SQLite | Seeded legacy row and stage key | Returns 1; row `timed_out`; `kg_refresh_stage` gone. Involves no Restate call, so it runs once, not per variant |

## `planning-run-pilot.restate.test.ts`: the PlanningRun workflow against its production composer (AII-1020)

`planning-run-workflow.restate.test.ts` (AII-1019) runs `PlanningRun` against fakes for every dependency. This file
composes it through `createProductionPlanningRunServices` (`src/restate/planning-run-production.ts`) and registers it
on real Restate. Nothing submits the workflow in production yet; the test submits it through
`createPlanningRunIngressClient`, after it acquires the reservation with owner `{ kind: "restate", attemptId: dispatchId }`.

**Always real:** the composer and its deps, the workflow, the ingress client and termination hook, SQLite
(`dispatch_admissions`, `dispatch_log`, the mappings table), the admission functions, and `remediateFailedJob` (wrapped
only to count calls). **Always simulated:** GitHub (the run list, run status, cancel, the installation token), the
launch functions `preparePlanningLaunch` and `launchPlanningRun` (the fake writes the `dispatch_log` row as the real one
does). On GitHub Actions the runner callback is simulated too (the test closes the row and calls the termination hook); on Fly Machines and local Docker nothing simulates it, because those backends are served (AII-2479).

One seam is mocked because the composer hard-codes it: `createPlanningRunWorkflow`, wrapped only to shorten the tick,
confirm and deadline intervals. The test replaces `fetch` for `api.github.com` only and passes every other URL to the
real `fetch`. Each scenario holds the first run-status read with `gate` and reads the step with `waitForStep`; none uses a sleep.

| # | Scenario | Real | Simulated | Asserts |
|---|---|---|---|---|
| 1 | Callback closes the row, then the run completes | Composer, workflow, hook, SQLite | GitHub, launch | Reservation released as `finalized`; the closed `dispatch_log` row is unchanged; no failure handling |
| 2 | Run completes with no callback | Composer, workflow, `finishJob`, `remediateFailedJob` | GitHub, launch | Row closed `failed`; failure handling ran one time; reservation released |
| 3 | Two dispatches seconds apart, acknowledgement lost | Composer, `findExistingRun`, workflow | GitHub run list, launch | Each workflow binds the run with its own title and ignores an older run with the same title; each releases its own reservation |
| 4 | Sweep and reconcile | `sweepStaleAdmissions`, `reconcileTerminalCallbackAdmissions`, SQLite | Nothing | Both leave the Restate-owned planning row. Involves no Restate call, so it runs once, not per variant |
| 5 | Review-fix readers | `listActiveRestateReviewFixPrs`, `queueReviewFixCancellationForClosedPr`, the admin facade, `mintPreparedReviewFixToken` | Nothing | No row for a planning dispatch id. Involves no Restate call |

**The served path (AII-2479).** The launch of a container backend is simulated (it creates the machine or container and writes the row), but it also starts a real HTTP/2 endpoint with the real `createRunnerService` and the real `runPlanning`, with a fake model call (`executor`), and the Fly and Docker address reads answer its URI. The workflow registers that runner, calls it, and takes the plan from the call's result through the real intake (`acceptRunnerCallResult`); the file redirects the admin API registration to the harness variant's own server. **The whole-path scenario** (one for each of Fly Machines and local Docker) asserts the plan is on the issue one time, the job row is `completed` / `planning_callback`, the reservation is released as `finalized`, and the machine or container and the deployment are gone. Four more scenarios, for each backend (five with the whole path), prove a rejected registration, a runner that exits before it registers, a call that fails with no plan, and an intake that fails on each attempt each close the row, park the issue, release one time, and are not planned again by a later poll; a runner-reported failure keeps the intake's own conclusion. The workflow test file registers `PlanningRun` in the served-runner contract (`served-runner-contract.ts`) with a fake intake, and adds the cases the contract does not hold: an intake that fails once and then works, a usage `report` that fails after the plan was posted, a machine removal that fails, a killed runner call, and a cancel that must wait for the call before the cleanup. The journal test has its own snapshot pair for the served journal (`planning-run-fly`), and proves a GitHub Actions run makes no registration and no call.

**The study (AII-2491).** One served scenario turns the simulated runner into a configured one (`simRunners.study`: a Codex planning snapshot and a fake `createCodex`, still the real `createRunnerService` and the real `runPlanning`). The fake answers the first study call with a list and one `SEARCH:` line, so the search leaves the runner as a tool call, goes through Restate to the registered `orchestratorTools` fake (`kg_hybrid_search`, `limit: 30`), and returns into the continue prompt. The scenario then expects the call kinds `plan-study`, `plan-study`, `plan`, `plan-check`, the `<study>` block in the planner prompt, and the corrected plan posted once. A second served scenario holds the check invocation in flight and kills it: the workflow's `call_failed` arm falls back to the first plan, which is posted once, and the check's call is in the list (`plan-study`, `plan`, `plan-check`).

The switch scenarios (AII-1021, `the switched dispatchPlanning`) call the real `dispatchPlanning` for a project with `reviewFixLifecycle: "restate"`, with `getRestateStatus` set to ready and registered. Two issues dispatched seconds apart on one repo bind their own runs, each release frees only its own reservation, and an implementation `acquireDispatch` then admits each issue. A Fly Machines and a local Docker scenario read the `dispatch_admissions` row for owner `restate:<dispatchId>`. What they taught: `dispatchPlanning` passes no URL to `createPlanningRunIngressClient`, so the file wraps that factory to default to the harness variant's ingress; scenarios that take implementation reservations or leave a run in flight must release them, or the sweep scenario below sees the leaked rows; the unit-tier routing tests (`dispatch-routing.test.ts`) cover the not-ready, `unavailable`, `conflict`, and Legacy outcomes without Docker.

The first run of this file found that `PlanningRunIngressClient.submit` sent an `idempotency-key` header, which Restate
rejects on a workflow handler with HTTP 400; the key was removed because the workflow key is the idempotency.
`src/__tests__/planning-run-production.test.ts` (default suite, no Docker) covers the deps one by one, including the
check that `workflows/claude-plan.yml`'s `run-name` contains `PLANNING_RUN_TITLE_PREFIX`.

## The owned-run contract suite (AII-1062)

`src/__tests__/restate/owned-run-contract.ts` (not a `.test.ts` file, so vitest does not collect it) exports `registerOwnedRunContract(adapter, envFor)`. It registers five scenarios on both variants: a status read that fails on each attempt still reaches the deadline, stops the run, and releases; a crash after the launch adopts the run and launches once; a normal end runs `cleanup` with the run id, `outcome` once, then the release; a refused reservation launches nothing, cleans up nothing, and releases nothing; a failed `cleanup` and `outcome` still release. Scenarios hold the workflow with `waitForStep` and never sleep. See [ADR 036](adr/036-an-owned-run-lifecycle-is-one-kit-and-one-contract-suite.md).

**What an adapter supplies** (`OwnedRunAdapter`):

* `name`, for the describe title.
* `start(baseUrl, key, { faults, totalMs })`: starts the workflow under `key` and returns `{ runId, done, read, finish }`. `read` is the workflow's status read (`step` is `"waiting"` during the wait), `finish` ends the run normally, `runId` is the id the launch gives. `faults` (`failStatusRead`, `refuseReservation`, `crashAfterLaunch`, `failCleanup`, `failOutcome`) is the adapter's to inject, for example with `crashAfterFirstCall` for the launch.
* `calls(key)`: the calls the effects made, in order, one string per attempt: `reserve`, `launch`, `status`, `stop`, `cleanup:<runId>`, `outcome`, `release`.

**Adding the suite to a run kind's scenario file:** start the environments with `startVariants` in `beforeAll`, write the adapter over the run kind's workflow and its recording fakes, and call `registerOwnedRunContract(adapter, (label) => environments.get(label)!)` at the top level of the file. `owned-run-lifecycle.restate.test.ts` is the worked example, with a small fixture workflow. Each effect the adapter passes must be safe to run twice.

## The served-runner contract suite (AII-2480)

`src/__tests__/restate/served-runner-contract.ts` (not a `.test.ts` file, so vitest does not collect it) exports `registerServedRunnerContract(adapter, envFor, options)`. It is the contract for a run kind whose runner is itself a Restate service: the workflow registers the runner's deployment, calls `Runner_<dispatchId>.run`, waits, takes the result, stops it and removes it. `ImplementationRun` is the worked example, `PlanningRun` (`planning-run-workflow.restate.test.ts`) is the second registered run kind, `ReviewFixAttempt` (`review-fix-attempt.restate.test.ts`) is the third, and `KgRefresh` (`kg-refresh-workflow.restate.test.ts`, AII-2532) is the fourth; each passes all ten scenarios on Fly and on local Docker.

**The runner is real.** For every scenario the contract starts an HTTP/2 endpoint in the test process with a service named `Runner_<key>`. The service has `RUNNER_SERVICE_RETRY_POLICY`, `explicitCancellation`, and one `run` handler that starts once per invocation id, waits on a journaled `gated-run` step the test releases, and returns the body `adapter.resultBody(ctx)` gives it. Closing that endpoint is how the "stops answering" scenario produces real engine retries.

**Every scenario runs for Fly and for local Docker, on each `VARIANTS` entry.** The scenarios are:

| # | Scenario | What it proves |
| -- | -- | -- |
| 1 | A normal end | one registration, one `run` call, zero status reads, one result intake, and the machine removed before the deployment; the long variant keeps the runner gated while the workflow's journaled sleep wake times span past its bootstrap threshold |
| 2 | A Restate server restart during the call | the runner starts once and the result is intaked once across the restart |
| 3 | The runner stops answering | the call ends after `RUNNER_SERVICE_RETRY_POLICY.maxAttempts`, and the stored model calls remain |
| 4 | The runner exits before it registers | the launched run is finalized; nothing is stopped, except for a run kind whose one stop is also its cleanup (`stopIsCleanup`), which stops once |
| 5 | The registration is rejected | the caller releases as `launch_rejected` |
| 6 | The runner never registers before the bootstrap deadline | `deadline_exceeded` |
| 7 | A cancel during the call | the runner observes cancellation; the run cleans up, records the terminal `cancelled` and releases as `cancelled` |
| 8 | The total deadline during the call | the runner is stopped and cancelled, then `deadline_exceeded` |
| 9 | The intake fails on every attempt | the intake fails on every attempt (three attempts, or at least two for a kind whose `intakeAttempts` is `until-duration`, such as `PlanningRun`, whose intake retries for up to 15 minutes); the adapter's `intakePolicy` then decides: `retain` keeps the reservation, saved result, machine and deployment (no finish/cleanup/release), while `release` closes the run through the finish effect before it releases |
| 10 | No token in either journal | the sentinel crosses the non-journaled launch → runner boundary (`ctx.credentials.handedOff()`: the launch handed it off and the runner consumed it), both journals contain the key, and neither journal holds any of `adapter.tokenSentinels` |

**What an adapter supplies** (`ServedRunnerAdapter`):

| Member | Meaning |
| -- | -- |
| `name` | the describe title |
| `service` | the Restate workflow service the adapter starts |
| `scenarios` | the scenario numbers that apply; all ten when absent |
| `intakePolicy` | `retain` or `release`, checked by scenario 9 |
| `cancelResolves` | `true` when a Restate cancel ends the run with an outcome instead of failing the invocation (scenario 7 then awaits the completion); `ReviewFixAttempt` and `KgRefresh` set it, `PlanningRun` and `ImplementationRun` leave it unset |
| `stopIsCleanup` | `true` when the run kind has one stop that is also its cleanup: the suite counts a `stop` call as the cleanup, expects no `cleanup:<runId>`, and expects one stop after a runner that exited before it registered. `KgRefresh` sets it |
| `cancelOutcomeNotice` | `false` when a cancelled run sends no outcome notice; `KgRefresh` sets it, because its cancel cleanup skips the notification |
| `intakeAttempts` | the number of failed intake attempts scenario 9 expects; 3 when absent, or `until-duration` when the retry is bounded by time and at least two attempts are expected |
| `resultBody(ctx)` | a result body the run kind's intake accepts |
| `start(ctx)` | starts the workflow and returns a `ServedRunnerHandle` |
| `calls(key)` | the recorded effects: `reserve`, `launch`, `register`, `record-deployment`, `mark-started`, `status`, `stop`, `cleanup:<runId>`, `record-result`, `accept-result`, `finish`, `outcome`, `release:<reason>`, `remove-deployment` |
| `tokenSentinels` | values that must never appear in a journal; the first is the credential scenario 10 hands across the launch → runner boundary |

The handle carries the run id, the workflow's `done` and `attach`, its `status` read (`step` is the raw step name), the started-step gate and total deadline for scenario 8, the tick and threshold for scenario 1's wake-time proof, and the stored-model-call/stored-result probes scenarios 3 and 9 use. `start` receives the scenario name, the backend, the key, the environment, the real runner URI, and (for scenario 10 only) `ctx.credentials`. The launch side must call `ctx.credentials.handOff()` when it takes the sentinel; the suite's runner endpoint calls `consume()` when its handler runs, and the scenario asserts `handedOff()` before checking both journals. `start` must run scenario 1 against an environment whose bootstrap window is short enough to outlast in a test and whose total deadline is longer still, and report both through the handle. Its registration readers can return `null` (bootstrap timeout), report `ended` (exited), or answer `rejected` deliberately.

**The production helper the suite pins.** `startServedRunner(ctx, options)` in `src/restate/owned-run-lifecycle.ts` owns the journaled sequence: registration with retry, `record-runner-deployment`, then the `Call`. It returns `{ deploymentId, call }` or the registration failure and leaves the meaning of each failure to the caller. Its `onAccepted` option receives the accepted deployment id before the record step starts, so the caller owns a deployment whose recording is interrupted or fails; its `recordDeployment` option runs inside the journaled step. The caller stores both values and only then journals its own `runner-started` step, so an interruption during that step still leaves the escape path the open call and the deployment it must remove. The backend readers are `servedRunnerReaders` in `src/backend-run.ts`. A served run kind calls the helper and registers this suite; it keeps neither a private copy of the block nor a private copy of these scenarios.

**Options.** `registerServedRunnerContract` takes the same `pending` map as the owned-run contract: a scenario the run kind has not reached registers as skipped, naming the issue that adds it, so a new kind adopts the suite incrementally without claiming a pass. No `pending` entry is acceptable for a kind that has switched: `ImplementationRun`, `PlanningRun`, `ReviewFixAttempt` and `KgRefresh` have none.

`KgRefresh` registers the contract in `kg-refresh-workflow.restate.test.ts` against the fixture workflow, with the fixture's `serve` switch on and the readers pointed at the in-process runner endpoint (registration and removal use the environment's own admin URL). Its adapter sets `stopIsCleanup`, `cancelResolves` and `cancelOutcomeNotice: false`; scenario 3 seeds a model call with `recordUsage` (a refresh reports no model call), and the adapter's result body carries `usage` so the real `acceptOwnedRunReport` writes, which scenario 9 makes fail through the fixture's usage seam. The same file adds the cases the contract does not hold: a dead runner ends `dispatch_lost` naming the Fly exit, a Restate cancel during the registration ends `operator_cancelled` and stops the machine, and a served held refresh moves the row to `awaiting_decision`. The pilot's P12 runs the whole served path with the production composition and a real runner service whose fake pipeline reports every step, then proves a second refresh reuses the same kept machine; P11 ends through the served call instead of the callback.

`ReviewFixAttempt` registers the contract in `review-fix-attempt.restate.test.ts`. Its adapter maps the workflow's stop to `worker.cancel` and its cleanup to `recordOutcome` (which also records the contract's `outcome` effect), reports the completion's release reason from the journaled release call, derives the `wait` step from the `runner-started` journal entry (no `status` handler is added), and sets `cancelResolves` because a Restate cancel gives the attempt a terminal outcome rather than failing it. Scenario 3 seeds a model call through the shared `recordInvocation` handler; the two-call death case lives in the pilot. The same file adds the cases the contract does not hold: an intake persistence error and a malformed answer each stop the runner, remove the deployment and release once; a first stop that answers `unknown` is requested again in the next round; and a Restate cancel records the terminal `cancelled`. `review-fix-attempt-journal.restate.test.ts` also replays a pre-change container journal whose `load-prepared-attempt` result has no `serve` mark, proving it finishes on the present polling path with no registration, no runner call and no `runner-started` step.

**Timing.** Scenario 1's long variant compares the journaled `Sleep` wake-up times, not the test's wall clock. Scenario 8 is the sanctioned "hold the workflow at a gate, wait past the deadline, then release it" case from § Timing rules rule 4; the outcome, not the wait, is the proof. Every other scenario waits with `eventually` on an observable effect.

## Journal snapshots for pause points (AII-1558)

A workflow that pauses for a long time (an `ImplementationRun` waits for its run for up to the job timeout) resumes on new code after a deploy and replays its journal. If a change adds, removes or reorders a journaled action (`ctx.run`, `ctx.set`, `ctx.sleep`, `ctx.date.now`, a promise) before a pause point, the replay does not match and the invocation retries for ever. A journal snapshot test fails CI on such a change. The control plane has the same check (CON-61).

**The worked example** is `src/__tests__/restate/implementation-run-journal.restate.test.ts`:

* It drives the workflow with fakes to each pause point (`wait`, the durable sleep that races the `report` promise, and `confirm`, the first status read after a `report`, held by a `gate`). The tick seams are set to hours, so no tick adds an entry while the journal is read.
* It reads the journal with `journalEntries` and keeps only the commands (`entry_type` "Command: ..." and `name`), in order. Completion notifications are dropped, because their position depends on timing. No ids, payloads or times are stored.
* It compares each list with a committed file in `src/__tests__/restate/journal-snapshots/`: GitHub Actions uses `implementation-run.wait.json` and `implementation-run.confirm.json`; Fly Machines uses `implementation-run-fly.wait.json` and `implementation-run-fly.confirm.json`. The Fly pair includes runner registration and serve-call steps; the separate pairs pin each backend’s journal. It checks both points before it fails, so a change before the wait fails both. A missing snapshot fails.
* The failure message states the rule: do not change journaled actions before a pause point; put new work after the last pause point or in a new handler; if the change is unavoidable, drain paused invocations before the deploy and regenerate the snapshots.

**Regenerate** only on purpose: `UPDATE_JOURNAL_SNAPSHOTS=1 npm run test:restate -- implementation-run-journal`. The variable is in the ambient-env allowlist (`src/__tests__/setup/ambient-env.ts`). Commit the new files with the change that needed them, and say in the PR how paused invocations were drained.

**Add one for another workflow** when it pauses across deploys for longer than a deploy takes: copy the example, name the snapshots `<prefix>.<point>.json` where the prefix is the workflow name, and capture each point where the workflow suspends. A workflow with one snapshot set for each backend adds a backend suffix to the prefix (for example, `implementation-run-fly`).

`PlanningRun` is the second worked example (`planning-run-journal.restate.test.ts`, AII-2480). Its `run` pauses at the same `wait` and `confirm` points, and its fixture exercises the present lesson-search path through `createFakeOrchestratorTools`, so the snapshot includes that `Call`. Fly Machines and local Docker are served (AII-2479): the run registers the runner and calls it, so their journal differs and they use their own pair, `planning-run-fly.wait.json` and `planning-run-fly.confirm.json`. GitHub Actions keeps `planning-run.wait.json` and `planning-run.confirm.json` and makes no registration and no runner call; the test checks each backend against its pair and a backend-specific difference fails. Regenerate it with `UPDATE_JOURNAL_SNAPSHOTS=1 npm run test:restate -- planning-run-journal`.

## Testing a journal projection (two tiers)

A run kind that follows the [journal projection rule](restate.md#journal-projections) (ADR 018 amendment, 2026-10-08) tests it in two tiers. The worked example is kg-refresh (AII-1150).

**Restate tier** (`kg-refresh-workflow.restate.test.ts`, "AII-1150: journal projections"; `kg-refresh-pilot.restate.test.ts`, P1b). It uses the shared harness helpers of § 6, `journalEntryNames`, `journalEntries`, `journalText`, and `journaledRunResult` in `src/__tests__/restate/harness.ts`; no scenario file keeps a private copy of a journal reader.

- (a) **Order.** `journalEntryNames` shows the `resolve`, `reserve`, `nonce-N`, `dispatch-N`, `record-dispatch-N` order for each backend: a Fly or local-Docker run has `nonce-1`; a GitHub Actions run has none.
- (b) **The projection receives the journaled values.** The `recordDispatchRow` and `recordDispatchDetails` fakes receive exactly the journaled values, compared with `toEqual` against the step result (the record the `resolve` fake returned; the dispatch result the dispatch fake returned). In the production-composed file, `journaledRunResult(journal, "resolve")` reads the journaled result itself and the real SQLite row is compared to it.
- (c) **No credential in the journal.** `journalText(await journalEntries(...))` holds no credential string. Use `journalText` and not `JSON.stringify` of the rows: Restate stores payloads as byte arrays, which the helper decodes. Assert a known payload value appears (the dispatch id) so the absence check can fail.

**Unit tier** (`kg-refresh-production.test.ts`).

- (d) The resolve function returns the record for each input state (`resolveDispatchRecord`, one case for each backend), and does no store I/O.
- (e) The projection function writes each column from the record, asserted on a real SQLite row in a scratch database (`recordKgDispatchRow`: `issue_id`, `phase`, `repo`, `execution_mode`; `recordKgDispatchDetails`: `machine_id`, `pr_url`, `run_id`, and `status` unchanged for the machine write).
- (f) A derivation is deterministic and differs across attempts (`deriveMachineNonce`: same triple gives one value, a new attempt, dispatch id, or secret gives another, 32 hex characters).

Every fake that a workflow test adds for a projection (`recordDispatchRow`, `recordDispatchDetails`, `armMachineNonce`) is a recording fake: it appends to an array the scenario asserts on, and does no I/O.

## Timing rules

Six flakes cost gap-fill rounds (a base URL captured before a restart, a scenario that outran a shortened
wall-clock window, a `sys_invocation` read before a scheduled send was visible, a scenario that raced a deadline it
did not test, and the uncertain launch with an empty reconcile search that counted timer ticks inside its grace
window, and self-deploy verification finishing before the dedup/cancel assertions). Scenarios follow six rules, and
`src/__tests__/restate-test-hygiene.test.ts` (default suite) fails on the patterns that break them in every
`*.restate.test.ts` file. Do not compare a time from the SDK process with a time from the server process to the
millisecond; compare two values from one clock, or assert the structure of the journal.

1. **State produced by a one-way send, a schedule, or a resolve is read with `eventually`.** The harness exports
   `eventually(read, accept, { timeoutMs, intervalMs, label })`; on timeout it throws naming `label` and the last value
   read. Admin reads go through `queryInvocations`, never a direct `fetch` of `/query`:

   ```ts
   const rows = await eventually(
     () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'KgRepo' AND target_handler_name = 'watch'`),
     (found) => found.length === 1,
     { label: "one suspended KgRepo.watch while the run lives" },
   );
   ```

   A call to the target object is **not** a barrier for a send that **another** invocation made (for example the
   `KgRepo.release` a `KgRepo.watch` sends after its attach resumes): the call can run first. Wait on the sent
   invocation itself with `awaitSentInvocations`, which finds it with `eventually` + `queryInvocations` by its sender
   (`invoked_by_id` or `invoked_by_target`) and attaches to it, then read the state once (AII-1497):

   ```ts
   await awaitSentInvocations(env.adminAPIBaseUrl(), env.baseUrl(), { service: "KgRepo", key: slug, handler: "release" }, `invoked_by_id = '${watchId}'`);
   expect(await status(env.baseUrl(), slug)).toBeNull();
   ```

2. **A scenario never depends on wall-clock speed.** A shortened window is passed through the deps and asserted on the
   recorded delay, and a loop inside a window must be O(1) calls or concurrent (`Promise.all`), as Q5 in
   `kg-repo.restate.test.ts` does for its enqueues. A count of timer ticks inside a real window is a dependence on
   speed; prove the cadence with a unit test of the delay arithmetic.

   ```ts
   await Promise.all(Array.from({ length: MAX_TRACKED_PRS }, (_, i) => enqueue(env.baseUrl(), slug, i + 2, `br${i + 2}`)));
   ```

3. **`env.baseUrl()` and `env.adminAPIBaseUrl()` are read at the point of use**, never stored in a `const` that outlives
   a `restart()` (rebuild the client after a restart rather than reuse one built before it):

   ```ts
   await eventually(() => clientFor(env).repoStatus(slug), (marker) => marker.status === "accepted");
   ```

4. **A scenario that does not test a deadline runs with deadlines that are long against its own work; a scenario that
   tests a deadline uses its own short-deadline environment.** `kg-refresh-workflow.restate.test.ts` serves three:
   `envFor(label)` (30 s / 60 s), `deadlineEnvFor(label)` (the short deadlines), and `bootstrapEnvFor(label)` (the 1 s
   bootstrap deadline with a 30 s total, for a scenario that must act after the bootstrap deadline and has no upper bound to beat). The short deadlines are a 1 s bootstrap and a 1.8 s total, with a 100 ms watch tick. The
   bootstrap deadline is the one that cannot shrink: AII-1125's started read must arrive inside it, AII-1111 raised a 400 ms
   bootstrap to avoid that race, and AII-1028 measured invocation start delays up to 1.08 s on a loaded runner.

   A deadline counts from the point where the workflow reads the clock, often before the launch, so a launch, a registration and a runner start all count against it. A scenario that needs an event before a deadline and the deadline after it holds the workflow at a gate after the event, then waits past the deadline and releases the gate; its deadlines stay long against the work before the gate, and its stop margin stays long against the work after it, because a gate can hold only a lower bound. Example: serve `timeout` in `implementation-run-workflow.restate.test.ts`. A signal that must be there before a deadline goes in before the clock starts: `runWithEarlySignal` in `kg-refresh-workflow.restate.test.ts` holds the dispatch record for this.

5. **A wall-clock limit is never the proof.** `timeoutMs` on `eventually` is a liveness limit: the scenario must give
   the same verdict with a limit that is ten times longer. To prove that an event came before a timer, compare times
   that the engine or the code under test recorded (a journal `wake_up_time`, a stored outcome time), or hold the
   workflow at a gate (§ [Driving the race](#driving-the-race)). For example, "$event ends an unknown launch during
   its backed-off wait ($label)" in `review-fix-pilot.restate.test.ts` compares the durable `completed_at` with the
   selected backed-off sleep's `wake_up_time` in that attempt's journal. This case sets the timer ten minutes beyond the deadline:
   when proving that an event came before a timer, place the timer so far away that it cannot end during the test.
   A longer limit is not a fix for a test that fails on a busy worker.
   A test waiting for a durable command must use the same condition as its assertion on that command, so an earlier command cannot match.

6. **An assertion right after `restart()` does not read the admin `/query` API; it reads what the fake recorded, kept per run.** On 2026-12-10 a `/query` read right after `restart()` answered HTTP 500, although `restart()` had just had one successful query, and the cause is not known. The fakes are shared by every environment in a file, so record the id each call carries (for example its dispatch id) and check only the entries of this scenario. Example: `state.profileReleases` in the restart scenario of `kg-refresh-workflow-hold.restate.test.ts`. The hygiene test does not check this rule.

`settle(ms)` is the only permitted wait, and only before a **negative** assertion ("nothing more happens"). A raw
`setTimeout(` is allowed only inside a fake dependency that simulates a slow call, carrying a
`// restate-test-allow: <reason>` marker on the same or the previous line.

**A scenario does not wait out a production timer it does not test.** The suite's wall time is the sum of its waits, so a
scenario shortens each production interval through a seam, and the production composition leaves the seam unset. No
hygiene test enforces this; the seams in use are:

| Production interval | Seam | Used by |
|---|---|---|
| Review-fix collection window (5 s) and run-status tick (60 s) | `timing` argument of `createProductionReviewFixServices` (`collectionWindowMs`, `runStatusTickMs`) | `review-fix-managed.restate.test.ts` |
| Waits between scrub attempts (2 + 4 + 8 + 10 s) | `scrubInitialRetryMsOverride` on `FlyMachineProfileDeps` | `fly-machine-profile.restate.test.ts` |
| Server invoker timeouts (one minute each by default) | `invokerTimeouts` option of `startVariants` / `startBinaryEnvironment` | `self-deploy.restate.test.ts`: the build outlasts two-second server timeouts, so only the `apply` handler's own timeouts keep it alive |
| An add-on drain's bound (5 minutes, the core's boot limit) | `boundMs` in `serveAndRegisterAddons`' dependencies, which startup sets to `RESTATE_BOOT_DEADLINE_MS` rather than leaving unset | `endpoint.restate.test.ts`: the drain registers by force at a 1 s bound |

A scenario that shortens the server's timeouts to prove a handler's own must fail when the handler's are removed: without
`inactivityTimeout` and `abortTimeout` on `SelfDeploy.apply`, the server aborts the build and the scenario sees a second
`flyctl` call.

## Driving the race

This is the gated race test pattern. A scenario of an owned-run wait sets the order of events itself. Restate has no controllable clock, so a scenario never lets the clock decide which arm wins.

* **Gate a fake.** A fake dependency awaits a gate that the test holds (`gate` in `harness.ts`). The gate reports when the workflow reaches it. The test releases it at the exact point.
* **Wait for a step, then act.** Before the test sends a signal, it waits for the named step with `waitForStep`.
* **Order against a fake, not a test-body event.** In a scenario that asserts the order of a signal against a fake's answer, the fake changes its answer only on state the workflow controls (for example, the wait-call number the fixture passes in), or on a gate the test releases after the workflow has acted on the signal. It never changes on a test-body event alone: `send` returning means the signal was delivered, not consumed, and the owned-run wait reads status before it races the signals. Example: [AII-1049](https://linear.app/eudoxus/issue/AII-1049/owned-run-wait-scenario-a-second-call-after-report-returns-ended-can), the `owned-run-wait.restate.test.ts` scenario "a second call after report returns ended", where a flag set after `send` returned still raced.
* **Deadline scenarios.** Hold the workflow at a gate until the deadline has passed, then release it. Prove the scenario fails when the deadline branch, or the `peek` at the deadline, is removed. A scenario that must act after one deadline and before a later one runs where the later deadline is long against its work, because a gate can hold only the lower bound.
* **Teardown.** Await the workflow's terminal output before a test ends.
* **Tiers.** The deadline decision is tested in the unit tier with no timers. The Restate tier proves the journal, replay, and exclusivity.
* **Signals from the test body are not the producer proof.** A scenario may resolve a promise from the test body. Each promise also has a `contract: <Workflow>.<promise>` test in the default suite, and `src/__tests__/restate-producer-guard.test.ts` fails when one is missing.

## FlyMachineProfile kept-machine scenarios

`fly-machine-profile.restate.test.ts` drives `claim` / `attach` / `release` / `expire` (ADR 037) through a forwarding service (the handlers are ingress-private) with a fake Fly. The scheduled `expire` is asserted with `queryInvocations` inside `eventually`; a stale-timer scenario calls `expire` with the earlier `releasedAt` itself rather than racing a clock, and one scenario uses `idleTimeoutMsOverride` to see the engine deliver the timer.

## `feedback-loop-workflow.restate.test.ts`: the implement/review loop replayed (AII-626, AII-629)

The loop's control flow lives in `src/pipeline/feedback-loop-core.ts` (`runFeedbackLoop`), with every
effect — model calls, git reads, cycle-summary write, reporting, sleeping, clocks — injected as
`LoopEffects`. The test defines a `FeedbackLoopTest` workflow **in the test file only** and journals
each effect, then runs the production control flow against fake effects on both harness variants. No
model, callback or credential is involved.

Boundaries: the workflow is never registered in `src/restate/endpoint.ts`; nothing under
`src/pipeline/` imports `src/restate/*` or `@restatedev/*` (guarded by
`src/__tests__/restate-boundary.test.ts` in the default suite); the `*.restate.test.ts` file is excluded
from `npm test` and runs under `npm run test:restate` (container variant needs Docker; set
`RESTATE_TEST_RUNTIME=binary` for the binary variant).
