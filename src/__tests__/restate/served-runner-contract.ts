// The contract suite for a run kind whose runner Restate calls (AII-2480, ADR 036). A run kind
// describes its workflow with a ServedRunnerAdapter and calls registerServedRunnerContract inside a
// describe block of its own `*.restate.test.ts` file. The file is not named `.test.ts`, so vitest
// does not collect it. Every scenario runs for Fly and local Docker on each harness variant, against
// a real HTTP/2 runner endpoint in this process.
//
// The ten scenarios are the shared behavior of `startServedRunner` and the runner call after it:
// registration, the open `run` call, the result intake, the stop paths, and the journals. A run
// kind that has not reached a scenario yet registers it as skipped through `options.pending`.
// Scenarios hold the workflow with `waitForStep` and never use a wall-clock limit as their proof;
// the deadline scenario is the one sanctioned "wait past the deadline behind a gate" case
// (docs/restate-testing.md § Timing rules, rule 4).
import type { AddressInfo } from "node:net";
import * as http2 from "node:http2";
import * as restate from "@restatedev/restate-sdk";
import { createEndpointHandler } from "@restatedev/restate-sdk/node";
import { describe, expect, it } from "vitest";
import { RUNNER_SERVICE_RETRY_POLICY } from "../../runner-service.js";
import {
  VARIANTS, cancelInvocation, eventually, journalEntries, journalText, queryInvocations, waitForStep,
  type RestateEnvironment,
} from "./harness.js";

export type ServedRunnerBackend = "fly-machines" | "local-docker";

/** One of the ten contract scenarios. */
export type ServedRunnerScenario =
  | "normal"
  | "restart"
  | "unresponsive"
  | "exited"
  | "rejected"
  | "bootstrap-timeout"
  | "cancel"
  | "deadline"
  | "intake-failure"
  | "tokens";

export const SERVED_BACKENDS: readonly ServedRunnerBackend[] = ["fly-machines", "local-docker"];

export interface ServedRunnerContext {
  backend: ServedRunnerBackend;
  scenario: ServedRunnerScenario;
  /** The workflow key and dispatch id. */
  key: string;
  env: RestateEnvironment;
  /** The URI of the in-process runner endpoint; registration readers return it in modes that register. */
  runnerUri: string;
  /**
   * Scenario 10 only: the sentinel crossing the non-journaled launch → runner boundary. The adapter's
   * launch side calls `handOff()`; the suite's runner endpoint calls `consume()`. The scenario asserts
   * `handedOff()` before it checks either journal for the sentinel.
   */
  credentials?: ServedRunnerCredentialHandoff;
}

/**
 * The launch → runner credential handoff scenario 10 exercises. The credential is deliberately
 * outside every journal step: the launch hands it over in process, and the runner (the HTTP/2
 * endpoint the suite starts) consumes it when its handler body runs. Both sides record the act,
 * so an adapter that never supplies the sentinel cannot pass the scenario by silence.
 */
export interface ServedRunnerCredentialHandoff {
  /** The sentinel value; one of `adapter.tokenSentinels`. */
  readonly token: string;
  /** Marks that the launch side received the credential. */
  handOff(): void;
  /** Marks that the runner side consumed the handed-off credential. */
  consume(): void;
  /** Whether the launch handed the credential off and the runner consumed it. */
  handedOff(): boolean;
}

export interface ServedRunnerHandle {
  /** The id the launch gives the run; `cleanup` must receive exactly this. */
  runId: string;
  /** Settles when the workflow's `run` invocation returns. */
  done: Promise<unknown>;
  /** Re-attach to the workflow after an ingress disconnect (a server restart). */
  attach(): Promise<unknown>;
  /** The workflow's status read; `step` is the named step (`wait`, `confirm`, `termination_unconfirmed`, ...). */
  read(): Promise<{ step: string | null }>;
  /** The total deadline the run kind applies, from the dispatch clock (the deadline scenario). */
  totalDeadlineMs: number;
  /** Epoch ms when the workflow parked on its started step. */
  startedStepReachedAt(): number;
  /** Resolves when the workflow parks on its started step. */
  awaitStartedStep(): Promise<void>;
  /** Releases the parked started step. */
  releaseStartedStep(): void;
  /** The interval at which the wait ticks, for the journal-wake proof. */
  tickMs: number;
  /** A threshold the wait must outlast in the long variant of scenario 1. */
  longWaitThresholdMs: number;
  /** One stored model call through the run kind's own path (the unresponsive scenario). */
  seedModelCall(): Promise<void>;
  /** How many stored model calls remain (the unresponsive scenario). */
  storedModelCalls(): number;
  /** Whether the runner result was retained after its intake failed (the intake-failure scenario). */
  storedResult(): boolean;
}

export interface ServedRunnerAdapter {
  /** Names the describe block. */
  name: string;
  /** The Restate workflow service the adapter starts. */
  service: string;
  /** The scenario numbers that apply to this run kind; all ten when absent. */
  scenarios?: number[];
  /** What an intake failure that exhausts its attempts does: keep the reservation for recovery, or close and release. */
  intakePolicy: "retain" | "release";
  /**
   * True when a Restate cancel ends the run with an outcome instead of failing the invocation. The
   * contract's scenario 7 expects a failed run by default; a run kind whose cancel is a handled
   * value (ReviewFixAttempt) sets this so the scenario awaits its completion instead.
   */
  cancelResolves?: boolean;
  /**
   * How often an intake that fails on every attempt is tried before the run kind gives up: a count
   * (three by default, the attempt cap of the `retain` kinds) or `"until-duration"` for a kind whose
   * retry is bounded by time (PlanningRun, 15 minutes in production), which is tried at least twice.
   */
  intakeAttempts?: number | "until-duration";
  /**
   * True when the run kind has one stop that is also its cleanup: the suite counts a `stop`
   * call as the cleanup, expects no separate `cleanup:<runId>`, and expects exactly one stop
   * after a runner that exited before it registered. `KgRefresh` ends every served exit through
   * `endServedRunner`, whose stop is the kept machine's stop.
   */
  stopIsCleanup?: boolean;
  /**
   * False when a cancelled run sends no outcome notice, as `KgRefresh` does: its cancel cleanup
   * skips the notification, because the run was cancelled by the operator who asked for it.
   */
  cancelOutcomeNotice?: boolean;
  /** A runner result body the run kind's intake accepts. */
  resultBody(ctx: ServedRunnerContext): unknown;
  /** Starts the workflow for one scenario, with the registration readers and faults this scenario needs. */
  start(ctx: ServedRunnerContext): ServedRunnerHandle;
  /**
   * The effect calls of one scenario, in order, one string per attempt: `reserve`, `launch`,
   * `register`, `record-deployment`, `mark-started`, `status`, `stop`, `cleanup:<runId>`,
   * `record-result`, `accept-result`, `finish`, `outcome`, `release:<reason>`,
   * `remove-deployment`.
   */
  calls(key: string): string[];
  /**
   * Token values that must never appear in the workflow's or the runner's journal. The first is the
   * sentinel scenario 10 hands across the non-journaled launch → runner boundary.
   */
  tokenSentinels: string[];
}

/** Scenarios a run kind has not reached yet, by number, each with the issue that adds it. They register as skipped. */
export interface ServedRunnerContractOptions {
  pending?: Record<number, string>;
}

const SCENARIO_NAMES: Record<number, ServedRunnerScenario> = {
  1: "normal", 2: "restart", 3: "unresponsive", 4: "exited", 5: "rejected",
  6: "bootstrap-timeout", 7: "cancel", 8: "deadline", 9: "intake-failure", 10: "tokens",
};

interface RunnerEndpoint {
  service: ReturnType<typeof restate.service>;
  isStarted(): boolean;
  /** Actual runner-work starts, as `RunnerFlight.start()` counts them: one per invocation, not one per invocation id. */
  starts(): number;
  /** Distinct invocation ids the engine sent, kept separately from the work-start count. */
  invocations(): number;
  finish(): void;
  aborted(): boolean;
}

/**
 * A real runner endpoint: one `Runner_<key>.run` handler that starts the run once, waits for
 * `finish`, and answers `result`. The start counter lives inside the journaled `gated-run`
 * operation whose callback replays after a server restart, and uses a start-once latch like
 * `RunnerFlight.start()`, so it measures the runner work rather than the invocations that drove it.
 */
function createRunnerEndpoint(key: string, result: unknown, credentials?: ServedRunnerCredentialHandoff): RunnerEndpoint {
  const invocationIds = new Set<string>();
  let workStarts = 0;
  let aborted = false;
  let releaseFinish!: () => void;
  const finished = new Promise<void>((resolve) => { releaseFinish = resolve; });
  // Mirrors RunnerFlight.start(): the run starts once even when a replayed journal re-enters the step.
  let work: Promise<void> | undefined;
  const startWork = (): Promise<void> => {
    if (!work) {
      workStarts++;
      work = finished;
    }
    return work;
  };

  const service = restate.service({
    name: `Runner_${key}`,
    options: {
      retryPolicy: RUNNER_SERVICE_RETRY_POLICY,
      explicitCancellation: true,
      inactivityTimeout: 60_000,
      abortTimeout: 120_000,
    },
    handlers: {
      run: async (ctx: restate.Context) => {
        // The runner consumes its credential out of band, never through a journaled step.
        credentials?.consume();
        invocationIds.add(ctx.request().id);
        const cancellation = (): restate.RestatePromise<never> =>
          (ctx as unknown as restate.internal.ContextInternal).cancellation().map((): never => {
            aborted = true;
            throw new restate.TerminalError("Cancelled", { errorCode: 409 });
          });
        // A journaled wait: a server restart replays the started step instead of starting the run again.
        await restate.RestatePromise.race([
          ctx.run("gated-run", () => startWork()),
          cancellation(),
        ]);
        return result;
      },
    },
  });

  return {
    service,
    isStarted: () => work !== undefined,
    starts: () => workStarts,
    invocations: () => invocationIds.size,
    finish: releaseFinish,
    aborted: () => aborted,
  };
}

/** The `run` invocation rows of one service and key, in the harness's `sys_invocation` shape. */
function runInvocations(env: RestateEnvironment, service: string, key: string): Promise<Array<Record<string, unknown>>> {
  return queryInvocations(
    env.adminAPIBaseUrl(),
    `target_service_name = '${service}' AND target_service_key = '${key}' AND target_handler_name = 'run'`,
  );
}

async function workflowJournal(env: RestateEnvironment, service: string, key: string): Promise<Array<Record<string, unknown>>> {
  const rows = await runInvocations(env, service, key);
  if (rows.length !== 1) return [];
  return journalEntries(env.adminAPIBaseUrl(), String(rows[0].id));
}

/** The span between the earliest and latest journaled sleep wake-up; zero under two sleeps. */
function sleepWakeSpan(entries: Array<Record<string, unknown>>): number {
  const wakes = entries
    .filter((entry) => entry.entry_type === "Command: Sleep")
    .map((entry) => (JSON.parse(String(entry.entry_json)) as { Command: { Sleep: { wake_up_time: number } } }).Command.Sleep.wake_up_time);
  return wakes.length < 2 ? 0 : Math.max(...wakes) - Math.min(...wakes);
}

/** The runner invocation rows. A plain service has no key, so this query must not add one. */
function runnerInvocations(env: RestateEnvironment, key: string): Promise<Array<Record<string, unknown>>> {
  return queryInvocations(
    env.adminAPIBaseUrl(),
    `target_service_name = 'Runner_${key}' AND target_handler_name = 'run'`,
  );
}

async function invocationJournalText(env: RestateEnvironment, service: string, key: string): Promise<string> {
  const rows = await runInvocations(env, service, key);
  const texts = await Promise.all(rows.map(async (row) => journalText(await journalEntries(env.adminAPIBaseUrl(), String(row.id)))));
  return texts.join("\n");
}

async function runnerJournalText(env: RestateEnvironment, key: string): Promise<string> {
  const rows = await runnerInvocations(env, key);
  const texts = await Promise.all(rows.map(async (row) => journalText(await journalEntries(env.adminAPIBaseUrl(), String(row.id)))));
  return texts.join("\n");
}

/** The number of transient (retried) events the engine journaled for the runner invocation. */
async function runnerTransientErrors(env: RestateEnvironment, key: string): Promise<number> {
  const rows = await runnerInvocations(env, key);
  if (rows.length === 0) return 0;
  const response = await fetch(`${env.adminAPIBaseUrl()}/query`, { // restate-test-allow: sys_journal_events read, not an invocation lookup
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query: `SELECT * FROM sys_journal_events WHERE id = '${String(rows[0].id)}'` }),
  });
  if (!response.ok) throw new Error(`sys_journal_events read failed: HTTP ${response.status}`);
  const { rows: events } = await response.json() as { rows: Array<{ event_type: string }> };
  return events.filter((event) => event.event_type === "TransientError").length;
}

async function cancelRun(env: RestateEnvironment, service: string, key: string): Promise<void> {
  const rows = await eventually(
    () => runInvocations(env, service, key),
    (found) => found.length === 1,
    { label: "the run invocation" },
  );
  await cancelInvocation(env.adminAPIBaseUrl(), String(rows[0].id));
}

/** A scenario-10 handoff whose two sides are recorded independently. */
function createCredentialHandoff(token: string): ServedRunnerCredentialHandoff {
  let handedOff = false;
  let consumed = false;
  return {
    token,
    handOff: () => { handedOff = true; },
    consume: () => { consumed = true; },
    handedOff: () => handedOff && consumed,
  };
}

const count = (calls: string[], token: string): number => calls.filter((call) => call === token).length;
/** The cleanup is `cleanup:<runId>`, or for a run kind with one combined stop, that stop. */
const cleanupAt = (adapter: ServedRunnerAdapter, calls: string[], runId: string): number =>
  adapter.stopIsCleanup ? calls.indexOf("stop") : calls.indexOf(`cleanup:${runId}`);
const hasCleanup = (adapter: ServedRunnerAdapter, calls: string[], runId: string): boolean => cleanupAt(adapter, calls, runId) >= 0;
const releaseReasons = (calls: string[]): string[] => calls.filter((call) => call.startsWith("release:"));

interface ScenarioArgs {
  ctx: ServedRunnerContext;
  handle: ServedRunnerHandle;
  runner: RunnerEndpoint;
  key: string;
  closeEndpoint: () => Promise<void>;
}

export function registerServedRunnerContract(
  adapter: ServedRunnerAdapter,
  envFor: (label: string, scenario: ServedRunnerScenario) => RestateEnvironment,
  options: ServedRunnerContractOptions = {},
): void {
  const labels = VARIANTS.map(([label]) => label);
  const cases = SERVED_BACKENDS.flatMap((backend) => labels.map((label) => ({ backend, label })));
  let counter = 0;

  const applies = (n: number) => adapter.scenarios === undefined || adapter.scenarios.includes(n);
  // A scenario that does not apply registers nothing; one a run kind has not reached yet registers as skipped.
  const scenario = (n: number) => (!applies(n) ? it.each([] as typeof cases) : options.pending?.[n] ? it.skip.each(cases) : it.each(cases));

  async function withScenario(
    n: number,
    backend: ServedRunnerBackend,
    label: string,
    body: (args: ScenarioArgs) => Promise<void>,
  ): Promise<void> {
    const scenarioName = SCENARIO_NAMES[n];
    const key = `served-${n}-${backend}-${label}-${counter++}`;
    const env = envFor(label, scenarioName);
    const base = { backend, scenario: scenarioName, key, env } as const;
    const result = adapter.resultBody({ ...base, runnerUri: "" });
    // Scenario 10 hands a sentinel across the launch → runner boundary. The value is the adapter's
    // own sentinel, so the journal checks and the handoff check cover the same string.
    let credentials: ServedRunnerCredentialHandoff | undefined;
    if (n === 10) {
      const token = adapter.tokenSentinels[0];
      if (!token) throw new Error("scenario 10 requires a token sentinel");
      credentials = createCredentialHandoff(token);
    }
    const runner = createRunnerEndpoint(key, result, credentials);
    const sessions = new Set<http2.ServerHttp2Session>();
    const server = http2.createServer(createEndpointHandler({ services: [runner.service] }));
    server.on("session", (session) => { sessions.add(session); session.on("close", () => sessions.delete(session)); });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    const ctx: ServedRunnerContext = { ...base, runnerUri: `http://127.0.0.1:${address.port}`, credentials };
    const handle = adapter.start(ctx);
    // A scenario that expects the run to fail reads `done` itself; keep the early rejection from being unhandled.
    handle.done.catch(() => undefined);
    let closed = false;
    const closeEndpoint = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => { server.close(() => resolve()); for (const session of sessions) session.destroy(); });
    };
    try {
      await body({ ctx, handle, runner, key, closeEndpoint });
    } finally {
      runner.finish();
      await closeEndpoint();
    }
  }

  describe(`served-runner contract: ${adapter.name}`, () => {
    scenario(1)("1. a normal end registers once, calls run once, keeps no status read and intakes the result once; the machine is removed before the deployment ($backend, %s)", async ({ backend, label }) => {
      await withScenario(1, backend, label, async ({ ctx, handle, runner, key }) => {
        await eventually(() => runner.isStarted(), Boolean, { label: "the runner to start" });
        // The long variant: the runner stays gated while the workflow ticks past its bootstrap threshold.
        await eventually(
          async () => sleepWakeSpan(await workflowJournal(ctx.env, adapter.service, key)),
          (span) => span - handle.tickMs > handle.longWaitThresholdMs,
          { label: "wait ticks past the bootstrap threshold while the runner is gated" },
        );
        expect(count(adapter.calls(key), "status")).toBe(0);
        runner.finish();
        expect(await handle.done).toMatchObject({ reason: "finalized" });
        const calls = adapter.calls(key);
        expect(count(calls, "register")).toBe(1);
        expect(runner.starts()).toBe(1);
        // `starts()` is a start-once latch, so it cannot see a second invocation. Count the actual
        // invocations both in the endpoint and in the engine's own rows: exactly one `run` call.
        expect(runner.invocations()).toBe(1);
        expect(await runnerInvocations(ctx.env, key)).toHaveLength(1);
        expect(count(calls, "accept-result")).toBe(1);
        expect(count(calls, "status")).toBe(0);
        expect(hasCleanup(adapter, calls, handle.runId)).toBe(true);
        expect(cleanupAt(adapter, calls, handle.runId)).toBeLessThan(calls.indexOf("remove-deployment"));
      });
    }, 30_000);

    scenario(2)("2. a Restate server restart during the call starts the runner once and intakes the result once ($backend, %s)", async ({ backend, label }) => {
      await withScenario(2, backend, label, async ({ ctx, handle, runner, key }) => {
        await eventually(() => runner.isStarted(), Boolean, { label: "the runner to start" });
        await ctx.env.startedRestateServer.restart();
        await waitForStep(handle.read, "wait");
        runner.finish();
        await handle.attach();
        expect(runner.starts()).toBe(1);
        expect(runner.invocations()).toBe(1);
        expect(count(adapter.calls(key), "accept-result")).toBe(1);
      });
    }, 30_000);

    scenario(3)("3. a runner that stops answering ends the call after the retry limit and keeps the stored model calls ($backend, %s)", async ({ backend, label }) => {
      await withScenario(3, backend, label, async ({ ctx, handle, runner, closeEndpoint }) => {
        await eventually(() => runner.isStarted(), Boolean, { label: "the runner to start" });
        await handle.seedModelCall();
        expect(handle.storedModelCalls()).toBe(1);
        await closeEndpoint();
        expect(await handle.done).toMatchObject({ reason: "finalized" });
        expect(await runnerTransientErrors(ctx.env, ctx.key)).toBe(RUNNER_SERVICE_RETRY_POLICY.maxAttempts - 1);
        expect(handle.storedModelCalls()).toBe(1);
      });
    }, 30_000);

    scenario(4)("4. a runner that exits before it registers finalizes the launched run and stops nothing ($backend, %s)", async ({ backend, label }) => {
      await withScenario(4, backend, label, async ({ handle, key }) => {
        expect(await handle.done).toMatchObject({ reason: "finalized" });
        const calls = adapter.calls(key);
        expect(count(calls, "finish")).toBe(1);
        expect(hasCleanup(adapter, calls, handle.runId)).toBe(true);
        // A combined stop still stops the machine after a runner that exited before it registered.
        expect(count(calls, "stop")).toBe(adapter.stopIsCleanup ? 1 : 0);
        expect(count(calls, "accept-result")).toBe(0);
      });
    }, 30_000);

    scenario(5)("5. a rejected registration releases as launch_rejected ($backend, %s)", async ({ backend, label }) => {
      await withScenario(5, backend, label, async ({ handle, key }) => {
        expect(await handle.done).toMatchObject({ reason: "launch_rejected" });
        const calls = adapter.calls(key);
        expect(count(calls, "finish")).toBe(1);
        expect(hasCleanup(adapter, calls, handle.runId)).toBe(true);
        expect(count(calls, "stop")).toBe(1);
        expect(releaseReasons(calls)).toEqual(["release:launch_rejected"]);
      });
    }, 30_000);

    scenario(6)("6. a runner that never registers before the bootstrap deadline ends as deadline_exceeded ($backend, %s)", async ({ backend, label }) => {
      await withScenario(6, backend, label, async ({ handle, key }) => {
        expect(await handle.done).toMatchObject({ reason: "deadline_exceeded" });
        const calls = adapter.calls(key);
        expect(count(calls, "finish")).toBe(1);
        expect(hasCleanup(adapter, calls, handle.runId)).toBe(true);
        expect(count(calls, "stop")).toBe(1);
        expect(releaseReasons(calls)).toEqual(["release:deadline_exceeded"]);
      });
    }, 30_000);

    scenario(7)("7. a cancel during the call stops the runner ($backend, %s)", async ({ backend, label }) => {
      await withScenario(7, backend, label, async ({ ctx, handle, runner, key }) => {
        await eventually(() => runner.isStarted(), Boolean, { label: "the runner to start" });
        await cancelRun(ctx.env, adapter.service, key);
        if (adapter.cancelResolves) await handle.done;
        else await expect(handle.done).rejects.toThrow();
        await eventually(() => releaseReasons(adapter.calls(key)), (reasons) => reasons.includes("release:cancelled"), { label: "the release after the cancel" });
        await eventually(() => runner.aborted(), Boolean, { label: "the runner to observe its cancellation" });
        const calls = adapter.calls(key);
        expect(hasCleanup(adapter, calls, handle.runId)).toBe(true);
        expect(count(calls, "outcome")).toBe(adapter.cancelOutcomeNotice === false ? 0 : 1);
        expect(count(calls, "remove-deployment")).toBe(1);
      });
    }, 30_000);

    scenario(8)("8. the total deadline during the call stops the runner ($backend, %s)", async ({ backend, label }) => {
      await withScenario(8, backend, label, async ({ handle, runner, key }) => {
        await handle.awaitStartedStep();
        // Rule 4: hold the workflow at a gate, wait past the deadline, then release it. The outcome is the proof.
        const afterDeadline = handle.startedStepReachedAt() + handle.totalDeadlineMs;
        await eventually(() => Date.now(), (now) => now > afterDeadline, { label: "the wall clock past the total deadline" });
        handle.releaseStartedStep();
        expect(await handle.done).toMatchObject({ reason: "deadline_exceeded" });
        const calls = adapter.calls(key);
        expect(count(calls, "stop")).toBe(1);
        await eventually(() => runner.aborted(), Boolean, { label: "the runner to observe its cancellation" });
        expect(hasCleanup(adapter, calls, handle.runId)).toBe(true);
        expect(count(calls, "remove-deployment")).toBe(1);
      });
    }, 30_000);

    scenario(9)("9. an intake that fails on every attempt follows the run kind's policy ($backend, %s)", async ({ backend, label }) => {
      await withScenario(9, backend, label, async ({ handle, runner, key }) => {
        await eventually(() => runner.isStarted(), Boolean, { label: "the runner to start" });
        runner.finish();
        if (adapter.intakePolicy === "retain") {
          await expect(handle.done).rejects.toThrow();
          await waitForStep(handle.read, "termination_unconfirmed");
          const calls = adapter.calls(key);
          expect(count(calls, "accept-result")).toBe(3);
          expect(releaseReasons(calls)).toEqual([]);
          expect(calls.some((call) => call.startsWith("cleanup:"))).toBe(false);
          expect(count(calls, "finish")).toBe(0);
          expect(count(calls, "remove-deployment")).toBe(0);
          expect(count(calls, "stop")).toBe(0);
          expect(handle.storedResult()).toBe(true);
          return;
        }
        await handle.done;
        const calls = adapter.calls(key);
        // The release policy still retries intake to exhaustion before it closes the run.
        if (adapter.intakeAttempts === "until-duration") expect(count(calls, "accept-result")).toBeGreaterThanOrEqual(2);
        else expect(count(calls, "accept-result")).toBe(adapter.intakeAttempts ?? 3);
        expect(releaseReasons(calls)).toHaveLength(1);
        expect(hasCleanup(adapter, calls, handle.runId)).toBe(true);
        // The run closes through the adapter's finish effect before the reservation is released.
        expect(count(calls, "finish")).toBe(1);
        const finishAt = calls.indexOf("finish");
        const releaseAt = calls.findIndex((call) => call.startsWith("release:"));
        expect(finishAt).toBeGreaterThanOrEqual(0);
        expect(releaseAt).toBeGreaterThan(finishAt);
      });
    }, 30_000);

    scenario(10)("10. neither the workflow's nor the runner's journal holds a token ($backend, %s)", async ({ backend, label }) => {
      await withScenario(10, backend, label, async ({ ctx, handle, runner }) => {
        await eventually(() => runner.isStarted(), Boolean, { label: "the runner to start" });
        runner.finish();
        await handle.done;
        // Positive evidence first: an empty journal would make the absence check useless, and a
        // credential that never reached the launch and the runner would make the token check vacuous.
        expect(ctx.credentials?.handedOff()).toBe(true);
        const workflow = await invocationJournalText(ctx.env, adapter.service, ctx.key);
        const runnerJournal = await runnerJournalText(ctx.env, ctx.key);
        expect(workflow).toContain(ctx.key);
        expect(runnerJournal).toContain(ctx.key);
        for (const token of adapter.tokenSentinels) {
          expect(workflow).not.toContain(token);
          expect(runnerJournal).not.toContain(token);
        }
      });
    }, 30_000);
  });
}
