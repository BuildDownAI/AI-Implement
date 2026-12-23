// Real Restate coverage for the owned-run lifecycle kit (src/restate/owned-run-lifecycle.ts,
// AII-1062, ADR 036). A small fixture workflow uses the four kit functions and awaitOwnedRun, and
// the shared contract suite runs against it on both variants. The fixture's effects are in-process
// fakes keyed by workflow key that record every call.
//
// Run with `npm run test:restate`; excluded from `npm test`.
import * as restate from "@restatedev/restate-sdk";
import type { WorkflowContext, WorkflowSharedContext } from "@restatedev/restate-sdk";
import type { RestateEnvironment } from "./harness.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { acceptOwnedRunReport, cleanupOwnedRun, endServedRunner, readOwnedRunStatus, reportOwnedRunOutcome, reserveOwnedRun } from "../../restate/owned-run-lifecycle.js";
import { awaitOwnedRun, type OwnedRunStatus } from "../../restate/owned-run-wait.js";
import { registerOwnedRunContract, type OwnedRunAdapter, type OwnedRunFaults } from "./owned-run-contract.js";
import { VARIANTS, callWorkflow, crashAfterFirstCall, eventually, gate, journalEntries, queryInvocations, type Gate, startVariants, stopAll } from "./harness.js";

interface FixtureInput {
  totalMs: number;
}

interface World {
  calls: string[];
  faults: OwnedRunFaults;
  reserved: boolean;
  accepted: number;
  runId: string | null;
  launch: () => Promise<string>;
}

const worlds = new Map<string, World>();

function world(key: string): World {
  const found = worlds.get(key);
  if (!found) throw new Error(`no world for ${key}`);
  return found;
}

function newWorld(key: string, faults: OwnedRunFaults): World {
  const w: World = { calls: [], faults, accepted: 0, reserved: false, runId: null, launch: async () => "" };
  const launch = async (): Promise<string> => {
    w.calls.push("launch");
    w.runId = runIdFor(key);
    return w.runId;
  };
  w.launch = faults.crashAfterLaunch ? crashAfterFirstCall(launch) : launch;
  return w;
}

const runIdFor = (key: string) => `run-${key}`;

const fixture = restate.workflow({
  name: "OwnedRunLifecycleFixture",
  handlers: {
    run: async (ctx: WorkflowContext, input: FixtureInput): Promise<{ outcome: string }> => {
      const w = world(ctx.key);

      // The reservation is idempotent per key, so a retry after a commit still answers true.
      const held = await reserveOwnedRun(ctx, async () => {
        w.calls.push("reserve");
        if (w.faults.refuseReservation) return false;
        w.reserved = true;
        return true;
      });
      if (!held) return { outcome: "refused" };

      // Check, then launch, in one step: a retry after a crash adopts the run the first try started.
      const runId = await ctx.run("launch", async () => w.runId ?? (await w.launch()), { maxRetryAttempts: 3 });

      const totalDeadlineAt = (await ctx.date.now()) + input.totalMs;
      ctx.set("step", "waiting");
      let reads = 0;
      const event = await awaitOwnedRun(ctx, {
        signals: ["report"],
        resultSignal: "report",
        totalDeadlineAt,
        tickMs: 50,
        readStatus: () =>
          readOwnedRunStatus(ctx, `status-${reads++}`, async (): Promise<OwnedRunStatus> => {
            w.calls.push("status");
            if (w.faults.failStatusRead) throw new Error("injected status read failure");
            return "unknown";
          }),
      });

      let outcome = "reported";
      if (event.kind !== "signal") {
        await ctx.run("stop", async () => {
          w.calls.push("stop");
        });
        outcome = "timed_out";
      }

      await cleanupOwnedRun(ctx, async () => {
        w.calls.push(`cleanup:${runId}`);
        if (w.faults.failCleanup) throw new Error("injected cleanup failure");
      });
      await reportOwnedRunOutcome(ctx, async () => {
        w.calls.push("outcome");
        if (w.faults.failOutcome) throw new Error("injected outcome failure");
      });
      await ctx.run("release", async () => {
        w.calls.push("release");
      });
      ctx.set("step", "done");
      return { outcome };
    },
    report: restate.handlers.workflow.shared(async (ctx: WorkflowSharedContext, value: unknown) =>
      acceptOwnedRunReport(ctx, "report", value, () => { world(ctx.key).accepted++; })),
    status: restate.handlers.workflow.shared(async (ctx: WorkflowSharedContext) => ({
      step: (await ctx.get<string>("step")) ?? null,
    })),
  },
});

const adapter: OwnedRunAdapter = {
  name: "OwnedRunLifecycleFixture",
  start(baseUrl, key, { faults, totalMs }) {
    worlds.set(key, newWorld(key, faults));
    return {
      runId: runIdFor(key),
      done: callWorkflow(baseUrl, "OwnedRunLifecycleFixture", key, "run", { totalMs } satisfies FixtureInput),
      read: () => callWorkflow<{ step: string | null }>(baseUrl, "OwnedRunLifecycleFixture", key, "status"),
      report: (value) => callWorkflow(baseUrl, "OwnedRunLifecycleFixture", key, "report", value),
      acceptedCount: () => world(key).accepted,
      finish: async () => {
        await callWorkflow(baseUrl, "OwnedRunLifecycleFixture", key, "report");
      },
    };
  },
  calls: (key) => [...world(key).calls],
};

// `endServedRunner` fixture: a workflow ends a served runner that is one open call to a service.
// The call handler sleeps until the workflow cancels it, and the in-process world records every
// effect so a test can prove each part ran.
interface EndInput {
  withCall: boolean;
  callEnded?: boolean;
  callEndsImmediately?: boolean;
  failCancel?: boolean;
  failStop?: boolean;
  failSettle?: boolean;
  failRemove?: boolean;
  stopMarginMs?: number;
  tickMs?: number;
}

interface EndWorld { calls: string[] }

const endWorlds = new Map<string, EndWorld>();

const endCallService = restate.service({
  name: "EndServedRunnerCall",
  handlers: {
    run: async (ctx: restate.Context, body: { quick?: boolean } | undefined) => {
      if (body?.quick) return { ok: true };
      await ctx.sleep(600_000);
      return { ok: true };
    },
  },
});

/**
 * Records the helper's `ctx.cancel` call and injects the failure a test asks for. The helper only
 * reads `ctx.cancel`, `ctx.date`, `ctx.run`, `ctx.console` and `ctx.sleep`, so binding the rest to
 * the real context keeps every journaled step intact.
 */
function instrumentEndContext(ctx: WorkflowContext, input: EndInput, w: EndWorld): WorkflowContext {
  return new Proxy(ctx, {
    get(target, property) {
      if (property === "cancel") {
        return (invocationId: restate.InvocationId) => {
          w.calls.push("cancel");
          // Cancellation-shaped: a TerminalError with code 409, which the helper must log, not throw.
          if (input.failCancel) throw new restate.CancelledError();
          return target.cancel(invocationId);
        };
      }
      if (property === "date" && input.failSettle) {
        return { now: async (): Promise<number> => { throw new Error("injected settle-wait failure"); } };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as WorkflowContext;
}

const endFixture = restate.workflow({
  name: "EndServedRunnerFixture",
  handlers: {
    // The helper is for a workflow registered with `explicitCancellation`, so the fixture is too.
    run: restate.handlers.workflow.workflow(
      { explicitCancellation: true },
      async (ctx: WorkflowContext, input: EndInput): Promise<{ outcome: string }> => {
        const w = endWorlds.get(ctx.key) ?? { calls: [] };
        endWorlds.set(ctx.key, w);
        const call = input.withCall ? ctx.genericCall({
          service: "EndServedRunnerCall",
          method: "run",
          parameter: input.callEndsImmediately ? { quick: true } : {},
          inputSerde: restate.serde.json as restate.Serde<unknown>,
          outputSerde: restate.serde.json as restate.Serde<unknown>,
        }) : undefined;
        await endServedRunner(instrumentEndContext(ctx, input, w), {
          call,
          callEnded: input.callEnded,
          // A real caller journals its stop (as `PlanningRun` does), so a replay does not repeat it.
          stop: () => ctx.run("fixture-stop", async () => {
            w.calls.push("stop");
            if (input.failStop) throw new restate.TerminalError("injected stop failure");
          }, { maxRetryAttempts: 1 }),
          removeDeployment: async (deploymentId) => {
            w.calls.push(`remove:${deploymentId}`);
            if (input.failRemove) throw new Error("injected remove failure");
          },
          deploymentId: "deployment-1",
          stopMarginMs: input.stopMarginMs ?? 5_000,
          tickMs: input.tickMs ?? 50,
          label: "EndServedRunnerFixture",
        });
        w.calls.push("done");
        return { outcome: "done" };
      },
    ),
  },
});

async function endInvocation(env: RestateEnvironment, key: string): Promise<Record<string, unknown>> {
  const rows = await eventually(
    () => queryInvocations(env.adminAPIBaseUrl(),
      `target_service_name = 'EndServedRunnerFixture' AND target_service_key = '${key}' AND target_handler_name = 'run'`),
    (found) => found.length === 1,
    { label: `EndServedRunnerFixture run invocation for ${key}` },
  );
  return rows[0];
}

async function endInvocationJournal(env: RestateEnvironment, key: string): Promise<Array<Record<string, unknown>>> {
  return journalEntries(env.adminAPIBaseUrl(), String((await endInvocation(env, key)).id));
}

let environments: Map<string, RestateEnvironment>;

beforeAll(async () => {
  environments = await startVariants([fixture, intakeFixture, endFixture, endCallService]);
}, 60_000);

afterAll(async () => {
  await stopAll(environments);
});

registerOwnedRunContract(adapter, (label) => {
  const env = environments.get(label);
  if (!env) throw new Error(`environment "${label}" did not start`);
  return env;
});

// Isolated intake fixture exposes the promise without starting an owning run.
const intakeWorlds = new Map<string, { count: number; attempts: number; crashed: boolean; fail?: boolean; crash?: boolean; gate?: Gate; resolveChecks?: number; claimants?: Set<string> }>();
const intakeFixture = restate.workflow({
  name: "OwnedRunIntakeFixture",
  handlers: {
    run: async (ctx: WorkflowContext) => ctx.promise("report"),
    report: restate.handlers.workflow.shared({ retryPolicy: { maxAttempts: 3, initialInterval: 10 } }, async (ctx: WorkflowSharedContext, input: { value: unknown; omit?: boolean }) => {
      const w = intakeWorlds.get(ctx.key)!;
      // Throw precisely after the successful record-usage step, before ResolvePromise is issued.
      const wrapped = new Proxy(ctx, {
        get(target, property) {
          if (property === "promise") return (name: string) => {
            const promise = target.promise(name);
            return new Proxy(promise, {
              get(p, prop) {
                if (prop === "resolve" && name === "owned-run-report-owner:report") return async (value: string) => {
                  w.claimants?.add(value);
                  return p.resolve(value);
                };
                if (prop === "resolve" && name === "report") return async (value: unknown) => {
                  expect(w.count).toBe(input.omit ? 0 : 1);
                  w.resolveChecks = (w.resolveChecks ?? 0) + 1;
                  if (w.crash && !w.crashed) { w.crashed = true; throw new Error("crash after record-usage"); }
                  return p.resolve(value);
                };
                const result = Reflect.get(p, prop);
                return typeof result === "function" ? result.bind(p) : result;
              },
            });
          };
          const result = Reflect.get(target, property);
          return typeof result === "function" ? result.bind(target) : result;
        },
      });
      return acceptOwnedRunReport(wrapped, "report", input.value, input.omit ? undefined : async () => {
        w.attempts++;
        if (w.fail) throw new Error("usage storage unavailable");
        await w.gate?.wait();
        w.count++;
      });
    }),
    peek: restate.handlers.workflow.shared(async (ctx: WorkflowSharedContext) => {
      const value = await ctx.promise("report").peek();
      return { resolved: value !== undefined, value: value ?? null };
    }),
  },
});

it.each(VARIANTS)("intake JSON states, omitted callback, crash recovery and exhausted storage (%s)", async (label) => {
  const baseUrl = environments.get(label)!.baseUrl();
  for (const [index, value] of [null, [1, 2], { nested: { z: 1, a: 2 } }].entries()) {
    const key = `json-${label}-${index}`;
    const w = { count: 0, attempts: 0, crashed: false };
    intakeWorlds.set(key, w);
    const report = (value: unknown) => callWorkflow(baseUrl, "OwnedRunIntakeFixture", key, "report", { value });
    expect(await report(value)).toEqual({ status: "accepted" });
    expect(await callWorkflow(baseUrl, "OwnedRunIntakeFixture", key, "peek")).toEqual({ resolved: true, value });
    expect(w.count).toBe(1);
    expect(await report(index === 2 ? { nested: { a: 2, z: 1 } } : value)).toEqual({ status: "duplicate" });
    await expect(report(index === 1 ? [2, 1] : "different")).rejects.toThrow(/409/);
    expect(w.count).toBe(1);
  }
  for (const mode of ["omit", "crash", "fail"] as const) {
    const key = `${mode}-${label}`;
    const w = { count: 0, attempts: 0, crashed: false, resolveChecks: 0, crash: mode === "crash", fail: mode === "fail" };
    intakeWorlds.set(key, w);
    const result = callWorkflow(baseUrl, "OwnedRunIntakeFixture", key, "report", { value: { ok: true }, omit: mode === "omit" });
    if (mode === "fail") {
      await expect(result).rejects.toThrow();
      expect(w.attempts).toBe(3);
      expect(await callWorkflow(baseUrl, "OwnedRunIntakeFixture", key, "peek")).toEqual({ resolved: false, value: null });
      w.fail = false;
      const recoveredValue = { recovered: true };
      expect(await callWorkflow(baseUrl, "OwnedRunIntakeFixture", key, "report", { value: recoveredValue })).toEqual({ status: "accepted" });
      expect(w.count).toBe(1);
      expect(w.attempts).toBe(4);
      expect(await callWorkflow(baseUrl, "OwnedRunIntakeFixture", key, "peek")).toEqual({ resolved: true, value: recoveredValue });
      expect(await callWorkflow(baseUrl, "OwnedRunIntakeFixture", key, "report", { value: recoveredValue })).toEqual({ status: "duplicate" });
      expect(w.count).toBe(1);
    } else {
      expect(await result).toEqual({ status: "accepted" });
      expect(w.count).toBe(mode === "omit" ? 0 : 1);
      expect(w.crashed).toBe(mode === "crash");
      expect(w.resolveChecks).toBeGreaterThanOrEqual(mode === "crash" ? 2 : 1);
      expect(await callWorkflow(baseUrl, "OwnedRunIntakeFixture", key, "peek")).toEqual({ resolved: true, value: { ok: true } });
    }
  }
}, 60_000);


it.each(VARIANTS)("endServedRunner runs every part once and cancels the open call (%s)", async (label) => {
  const key = `end-happy-${label}`;
  endWorlds.set(key, { calls: [] });
  const env = environments.get(label)!;
  expect(await callWorkflow(env.baseUrl(), "EndServedRunnerFixture", key, "run",
    { withCall: true } satisfies EndInput)).toEqual({ outcome: "done" });
  // A replay re-issues `ctx.cancel`, which is not journaled, so only its presence is asserted; the
  // journaled parts after it must each appear once.
  const calls = endWorlds.get(key)!.calls;
  expect(calls).toContain("cancel");
  expect(calls.filter((call) => call !== "cancel")).toEqual(["stop", "remove:deployment-1", "done"]);
  // The cancel part ended the open call; nothing else in the test cancels it.
  const fixture = await endInvocation(env, key);
  await eventually(
    () => queryInvocations(env.adminAPIBaseUrl(),
      `target_service_name = 'EndServedRunnerCall' AND invoked_by_id = '${String(fixture.id)}'`),
    // A cancelled service call ends `completed` with the 409 as its failure, not with status `cancelled`.
    (rows) => rows.length === 1 && rows[0].completion_result === "failure"
      && String(rows[0].completion_failure ?? "").includes("Cancelled"),
    { label: "cancelled runner call" },
  );
  // The settle wait ran between the stop and the deployment removal: its tick is journaled.
  const entries = await endInvocationJournal(env, key);
  const sleepIndex = entries.findIndex((entry) => entry.entry_type === "Command: Sleep");
  const removeIndex = entries.findIndex((entry) => entry.name === "remove-runner-deployment");
  expect(sleepIndex).toBeGreaterThanOrEqual(0);
  expect(removeIndex).toBeGreaterThan(sleepIndex);
  // Each journaled part ran once; a replay reuses the journal instead of repeating the effect.
  expect(entries.filter((entry) => entry.name === "fixture-stop")).toHaveLength(1);
  expect(entries.filter((entry) => entry.name === "remove-runner-deployment")).toHaveLength(1);
});

it.each(VARIANTS)("endServedRunner throws the stop error after removing the deployment (%s)", async (label) => {
  const key = `end-stop-fails-${label}`;
  endWorlds.set(key, { calls: [] });
  const env = environments.get(label)!;
  await expect(callWorkflow(env.baseUrl(), "EndServedRunnerFixture", key, "run",
    { withCall: true, failStop: true } satisfies EndInput)).rejects.toThrow(/injected stop failure/);
  const calls = endWorlds.get(key)!.calls;
  expect(calls).toContain("cancel");
  expect(calls.filter((call) => call !== "cancel")).toEqual(["stop", "remove:deployment-1"]);
  const entries = await endInvocationJournal(env, key);
  expect(entries.some((entry) => entry.name === "remove-runner-deployment")).toBe(true);
});

it.each(VARIANTS)("endServedRunner logs a deployment-removal failure and still returns (%s)", async (label) => {
  const key = `end-remove-fails-${label}`;
  endWorlds.set(key, { calls: [] });
  const env = environments.get(label)!;
  expect(await callWorkflow(env.baseUrl(), "EndServedRunnerFixture", key, "run",
    { withCall: true, failRemove: true } satisfies EndInput)).toEqual({ outcome: "done" });
  const calls = endWorlds.get(key)!.calls;
  expect(calls).toContain("cancel");
  expect(calls).toContain("remove:deployment-1");
  expect(calls.at(-1)).toBe("done");
});

it.each(VARIANTS)("endServedRunner logs a cancellation-shaped cancel failure and still runs every later part (%s)", async (label) => {
  const key = `end-cancel-fails-${label}`;
  endWorlds.set(key, { calls: [] });
  const env = environments.get(label)!;
  expect(await callWorkflow(env.baseUrl(), "EndServedRunnerFixture", key, "run",
    { withCall: true, failCancel: true, stopMarginMs: 200, tickMs: 50 } satisfies EndInput)).toEqual({ outcome: "done" });
  // The stop, the settle wait and the removal all still run; only the stop's error may escape.
  // `ctx.cancel` is re-issued on a replay and is not journaled, so only its presence is asserted.
  const calls = endWorlds.get(key)!.calls;
  expect(calls).toContain("cancel");
  expect(calls.filter((call) => call !== "cancel")).toEqual(["stop", "remove:deployment-1", "done"]);
  const entries = await endInvocationJournal(env, key);
  expect(entries.filter((entry) => entry.name === "fixture-stop")).toHaveLength(1);
  expect(entries.filter((entry) => entry.name === "remove-runner-deployment")).toHaveLength(1);
});

it.each(VARIANTS)("endServedRunner logs a settle-wait failure and still removes the deployment (%s)", async (label) => {
  const key = `end-settle-fails-${label}`;
  endWorlds.set(key, { calls: [] });
  const env = environments.get(label)!;
  expect(await callWorkflow(env.baseUrl(), "EndServedRunnerFixture", key, "run",
    { withCall: true, failSettle: true } satisfies EndInput)).toEqual({ outcome: "done" });
  const calls = endWorlds.get(key)!.calls;
  expect(calls).toContain("cancel");
  expect(calls.filter((call) => call !== "cancel")).toEqual(["stop", "remove:deployment-1", "done"]);
  const entries = await endInvocationJournal(env, key);
  expect(entries.filter((entry) => entry.name === "fixture-stop")).toHaveLength(1);
  expect(entries.filter((entry) => entry.name === "remove-runner-deployment")).toHaveLength(1);
});

it.each(VARIANTS)("endServedRunner does not cancel a call the caller reports ended, and still stops and removes (%s)", async (label) => {
  const key = `end-call-ended-${label}`;
  endWorlds.set(key, { calls: [] });
  const env = environments.get(label)!;
  expect(await callWorkflow(env.baseUrl(), "EndServedRunnerFixture", key, "run",
    { withCall: true, callEnded: true, callEndsImmediately: true } satisfies EndInput)).toEqual({ outcome: "done" });
  // No "cancel" entry: the helper skipped it because the caller reported the call ended.
  expect(endWorlds.get(key)!.calls).toEqual(["stop", "remove:deployment-1", "done"]);
  // The call really ended on its own; it was not cancelled.
  const fixture = await endInvocation(env, key);
  await eventually(
    () => queryInvocations(env.adminAPIBaseUrl(),
      `target_service_name = 'EndServedRunnerCall' AND invoked_by_id = '${String(fixture.id)}'`),
    (rows) => rows.length === 1 && rows[0].completion_result === "success",
    { label: "runner call that ended on its own" },
  );
});

it.each(VARIANTS)("endServedRunner skips the cancel and the wait with no open call (%s)", async (label) => {
  const key = `end-no-call-${label}`;
  endWorlds.set(key, { calls: [] });
  const env = environments.get(label)!;
  expect(await callWorkflow(env.baseUrl(), "EndServedRunnerFixture", key, "run",
    { withCall: false } satisfies EndInput)).toEqual({ outcome: "done" });
  expect(endWorlds.get(key)!.calls).toEqual(["stop", "remove:deployment-1", "done"]);
  const fixture = await endInvocation(env, key);
  expect(await queryInvocations(env.adminAPIBaseUrl(),
    `target_service_name = 'EndServedRunnerCall' AND invoked_by_id = '${String(fixture.id)}'`)).toEqual([]);
  const entries = await endInvocationJournal(env, key);
  expect(entries.some((entry) => entry.entry_type === "Command: Sleep")).toBe(false);
  expect(entries.some((entry) => entry.name === "remove-runner-deployment")).toBe(true);
});

it.each(VARIANTS)("concurrent equal and different reports record once (%s)", async (label) => {
  const baseUrl = environments.get(label)!.baseUrl();
  for (const different of [false, true]) {
    const key = `concurrent-${label}-${different}`;
    const callbackGate = gate(`record-usage ${key}`);
    const w = { count: 0, attempts: 0, crashed: false, gate: callbackGate, claimants: new Set<string>() };
    intakeWorlds.set(key, w);
    const report = (value: unknown) => callWorkflow(baseUrl, "OwnedRunIntakeFixture", key, "report", { value });
    const first = report({ tokens: 1 });
    await callbackGate.reached();
    // Start the contender while the winner is still inside its recording step.
    const second = report({ tokens: different ? 2 : 1 });
    const settled = Promise.allSettled([first, second]);
    try {
      await eventually(() => w.claimants.size, (size) => size === 2, { label: "both concurrent reports claiming intake" });
      expect(await callWorkflow(baseUrl, "OwnedRunIntakeFixture", key, "peek")).toEqual({ resolved: false, value: null });
      expect(w.count).toBe(0);
    } finally {
      callbackGate.release();
    }
    const outcomes = await settled;
    expect(outcomes[0]).toEqual({ status: "fulfilled", value: { status: "accepted" } });
    if (different) {
      expect(outcomes[1].status).toBe("rejected");
      if (outcomes[1].status === "rejected") expect(String(outcomes[1].reason)).toMatch(/409/);
    } else {
      expect(outcomes[1]).toEqual({ status: "fulfilled", value: { status: "duplicate" } });
    }
    expect(w.count).toBe(1);
    expect(w.attempts).toBe(1);
    expect(await callWorkflow(baseUrl, "OwnedRunIntakeFixture", key, "peek")).toEqual({ resolved: true, value: { tokens: 1 } });
  }
});
