// Real Restate coordination tests for the FlyMachineProfile object (AII-1126).
import { GONE_BEFORE_SCRUB } from "../../fly-machines.js";
import { randomUUID } from "node:crypto";
import * as restate from "@restatedev/restate-sdk";
import type { RestateEnvironment } from "./harness.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CLEAR_MACHINE_ENV_MAX_MS } from "../../fly-machines.js";
import { CLEAR_ATTEMPTS, MAX_RATE_LIMIT_WAIT_MS } from "../../fly-machines.js";
import { SCRUB_BUDGET_MS, SCRUB_CALL_MAX_MS, SCRUB_MAX_RETRY_DURATION_MS, SCRUB_SETTLE_MS, FLY_MACHINE_PROFILE_DEFAULTS, OBJECT_ABORT_TIMEOUT_MS, OBJECT_INACTIVITY_TIMEOUT_MS, createFlyMachineProfile, type FlyMachineProfileConfig, type FlyMachineProfileDeps, type KeptMachineState } from "../../restate/fly-machine-profile.js";
import { VARIANTS, callObject, callService, eventually, queryInvocations, startVariants, stopAll } from "./harness.js";

// `set` is ingressPrivate: this forwarder plays the tools service's part.
const profileCaller = restate.service({
  name: "FlyMachineProfilePrivateCaller",
  handlers: {
    set: async (ctx: restate.Context, input: { key: string; body: unknown }): Promise<unknown> =>
      ctx.genericCall({
        service: "FlyMachineProfile",
        method: "set",
        key: input.key,
        parameter: input.body,
        inputSerde: restate.serde.json as restate.Serde<unknown>,
        outputSerde: restate.serde.json as restate.Serde<unknown>,
      }),
    call: async (ctx: restate.Context, input: { key: string; method: string; body: unknown }): Promise<unknown> =>
      ctx.genericCall({
        service: "FlyMachineProfile",
        method: input.method,
        key: input.key,
        parameter: input.body,
        inputSerde: restate.serde.json as restate.Serde<unknown>,
        outputSerde: restate.serde.json as restate.Serde<unknown>,
      }),
  },
});

interface FakeFly extends FlyMachineProfileDeps {
  calls: string[];
  failClear: boolean;
  failClearOnce409: boolean;
  /** Models a machine that never reaches `stopped`: the scrub's settle times out. */
  stayStarted: boolean;
  /** Models a machine Fly reports as destroyed: the scrub ends as gone. */
  gone: boolean;
  settles: unknown[];
  /** The app each Fly call was made with, keyed `clear:<id>` / `destroy:<id>`; undefined is the accessor's app. */
  apps: Record<string, (string | undefined)[]>;
  fail404OnDestroy: boolean;
  /** Fails every destroy with this message when set. */
  failDestroyWith: string | null;
}
function fakeFly(idleTimeoutMsOverride?: number): FakeFly {
  const calls: string[] = [];
  const fake: FakeFly = {
    calls,
    failClear: false,
    failClearOnce409: false,
    stayStarted: false,
    gone: false,
    settles: [],
    apps: {},
    fail404OnDestroy: false,
    failDestroyWith: null,
    idleTimeoutMsOverride,
    // Production waits 2 + 4 + 8 + 10 s between the five scrub attempts; the scenarios assert the outcome, not those waits.
    scrubInitialRetryMsOverride: 50,
    fly: {
      getMachine: async () => { throw new Error("unexpected getMachine"); },
      clearMachineEnv: async (id, metadata, settle, app) => {
        (fake.apps[`clear:${id}`] ??= []).push(app);
        calls.push(metadata ? `clear:${id}:${JSON.stringify(metadata)}` : `clear:${id}`);
        fake.settles.push(settle);
        if (fake.stayStarted) throw new Error(`Timeout waiting for machine ${id} to settle (state=started)`);
        if (fake.gone) throw new Error(`Machine ${id} is destroyed (404): ${GONE_BEFORE_SCRUB}`);
        if (fake.failClear) throw new Error("fly down");
        if (fake.failClearOnce409) {
          fake.failClearOnce409 = false;
          throw new Error(`Failed to update machine ${id} (409): {"error":"aborted: machine is replacing: concurrent update in progress"}`);
        }
      },
      destroyMachine: async (id, app) => {
        (fake.apps[`destroy:${id}`] ??= []).push(app);
        calls.push(`destroy:${id}`);
        if (fake.failDestroyWith) throw new Error(`Failed to destroy machine ${id} ${fake.failDestroyWith}`);
        if (fake.fail404OnDestroy) throw new Error(`Failed to destroy machine ${id} (404): gone`);
      },
    },
  };
  return fake;
}

interface View { config: FlyMachineProfileConfig; source: "profile" | "default" }
const defaults = FLY_MACHINE_PROFILE_DEFAULTS["kg-refresh"];

describe("FlyMachineProfile object options", () => {
  it("sets timeouts that outlast one clearMachineEnv call", () => {
    const def = createFlyMachineProfile(fakeFly()) as unknown as { options?: { inactivityTimeout?: number; abortTimeout?: number } };
    expect(def.options?.inactivityTimeout).toBe(OBJECT_INACTIVITY_TIMEOUT_MS);
    expect(def.options?.abortTimeout).toBe(OBJECT_ABORT_TIMEOUT_MS);
    expect(OBJECT_INACTIVITY_TIMEOUT_MS).toBeGreaterThan(CLEAR_MACHINE_ENV_MAX_MS);
    expect(OBJECT_ABORT_TIMEOUT_MS).toBeGreaterThanOrEqual(OBJECT_INACTIVITY_TIMEOUT_MS);
  });
});

describe("FlyMachineProfile", () => {
  let envs: Map<string, RestateEnvironment>;
  beforeAll(async () => {
    envs = await startVariants([createFlyMachineProfile(fakeFly()), profileCaller]);
  }, 60_000);
  afterAll(async () => {
    if (envs) await stopAll(envs);
  });

  const url = (label: string): string => envs.get(label)!.baseUrl();
  const get = (label: string, key: string) => callObject<View | null>(url(label), "FlyMachineProfile", key, "get", undefined);
  const set = (label: string, key: string, body: unknown) => callService<View | null>(url(label), "FlyMachineProfilePrivateCaller", "set", { key, body });
  const seed = (label: string, key: string, body: unknown) => callObject<{ seeded: boolean }>(url(label), "FlyMachineProfile", key, "seed", body);
  const labels = VARIANTS.map(([label]) => label);
  const fresh = (): string => `kg-refresh-${randomUUID()}`;

  it.each(labels)("get answers the default for kg-refresh and null for an unknown key (%s)", async (label) => {
    expect(await get(label, "kg-refresh")).toEqual({ config: defaults, source: "default" });
    expect(await get(label, "unknown-pipeline")).toBeNull();
  });

  it.each(labels)("two concurrent sets both land (%s)", async (label) => {
    // A fresh key would have no default, so seed it first.
    const key = fresh();
    await seed(label, key, defaults);
    await Promise.all([set(label, key, { memoryMb: 16384, cpus: 4 }), set(label, key, { idleTimeoutMs: 120_000 })]);
    const view = await get(label, key);
    expect(view).toEqual({ config: { ...defaults, memoryMb: 16384, cpus: 4, idleTimeoutMs: 120_000 }, source: "profile" });
  });

  it.each(labels)("set on kg-refresh: concurrent memoryMb and cpus both land (%s)", async (label) => {
    // memoryMb 4096 with default cpus 2 is valid; cpus 4 alone would not be on 4096, so the
    // serialized order decides validity: send the cpuKind switch first to make both orders valid.
    await set(label, "kg-refresh", { cpuKind: "shared" });
    await Promise.all([set(label, "kg-refresh", { memoryMb: 4096 }), set(label, "kg-refresh", { cpus: 4 })]);
    const view = await get(label, "kg-refresh");
    expect(view?.source).toBe("profile");
    expect(view?.config).toMatchObject({ memoryMb: 4096, cpus: 4 });
  });

  it.each(labels)("an invalid set is a terminal 400 and leaves state unchanged (%s)", async (label) => {
    const key = fresh();
    await seed(label, key, defaults);
    await expect(set(label, key, { cpus: 3 })).rejects.toThrow(/cpus/);
    expect(await get(label, key)).toEqual({ config: defaults, source: "profile" });
  });

  it.each(labels)("seed writes once and set blocks a later seed (%s)", async (label) => {
    const a = fresh();
    const first = { ...defaults, memoryMb: 16384 };
    expect(await seed(label, a, first)).toEqual({ seeded: true });
    expect(await seed(label, a, { ...defaults, memoryMb: 32768 })).toEqual({ seeded: false });
    expect(await get(label, a)).toEqual({ config: first, source: "profile" });

    const b = fresh();
    await set(label, b, defaults);
    expect(await seed(label, b, first)).toEqual({ seeded: false });
  });

  it.each(labels)("set is not reachable through the ingress; get and seed are (%s)", async (label) => {
    const key = fresh();
    await expect(callObject(url(label), "FlyMachineProfile", key, "set", { memoryMb: 4096 })).rejects.toThrow();
    expect(await seed(label, key, defaults)).toEqual({ seeded: true });
    expect(await get(label, key)).toEqual({ config: defaults, source: "profile" });
    expect(await set(label, key, { memoryMb: 4096 })).toMatchObject({ config: { memoryMb: 4096 } });
  });

  it.each(labels)("an unknown field is rejected by set and seed, not stripped (%s)", async (label) => {
    const key = fresh();
    await expect(seed(label, key, { ...defaults, memoryMB: 4096 })).rejects.toThrow();
    expect(await get(label, key)).toBeNull();
    await seed(label, key, defaults);
    await expect(set(label, key, { memoryMB: 4096 })).rejects.toThrow();
    expect(await get(label, key)).toEqual({ config: defaults, source: "profile" });
  });
});

describe("scrub budget", () => {
  it("worst case (maxRetryDuration plus one call) fits SCRUB_BUDGET_MS, which is below the inactivity timeout", () => {
    expect(SCRUB_CALL_MAX_MS).toBe(CLEAR_ATTEMPTS * (2 * SCRUB_SETTLE_MS + MAX_RATE_LIMIT_WAIT_MS));
    expect(SCRUB_MAX_RETRY_DURATION_MS + SCRUB_CALL_MAX_MS).toBeLessThanOrEqual(SCRUB_BUDGET_MS);
    expect(SCRUB_BUDGET_MS).toBeLessThan(OBJECT_INACTIVITY_TIMEOUT_MS);
  });
});

describe("FlyMachineProfile kept machine", () => {
  const fly = fakeFly();
  const shortFly = fakeFly(300);
  let production: Map<string, RestateEnvironment>;
  let short: Map<string, RestateEnvironment>;
  beforeAll(async () => {
    production = await startVariants([createFlyMachineProfile(fly), profileCaller]);
    short = await startVariants([createFlyMachineProfile(shortFly), profileCaller]);
  }, 120_000);
  afterAll(async () => {
    if (production) await stopAll(production);
    if (short) await stopAll(short);
  });

  const labels = VARIANTS.map(([label]) => label);
  const fresh = (): string => `kg-refresh-${randomUUID()}`;
  const mk = (envs: () => Map<string, RestateEnvironment>, label: string, key: string) => {
    const env = (): RestateEnvironment => envs().get(label)!;
    const call = <T>(method: string, body: unknown) => callService<T>(env().baseUrl(), "FlyMachineProfilePrivateCaller", "call", { key, method, body });
    const status = () => callObject<{ machine: KeptMachineState | null }>(env().baseUrl(), "FlyMachineProfile", key, "status", undefined).then((r) => r.machine);
    const expires = () => queryInvocations(env().adminAPIBaseUrl(), `target_service_name = 'FlyMachineProfile' AND target_service_key = '${key}' AND target_handler_name = 'expire'`);
    return { call, status, expires };
  };
  const forKey = (label: string, key: string) => mk(() => production, label, key);
  const mark = (f: FakeFly): number => f.calls.length;

  it.each(labels)("claim, attach, re-claim at attempt 2, replace, release: no Fly call until release (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const before = mark(fly);
    expect(await h.call("claim", { dispatchId: "d1", attempt: 1 })).toEqual({ machineId: null });
    await h.call("attach", { dispatchId: "d1", machineId: "A", attempt: 1 });
    expect(await h.call("claim", { dispatchId: "d1", attempt: 2 })).toEqual({ machineId: "A" });
    await h.call("attach", { dispatchId: "d1", machineId: "B", attempt: 2 });
    expect(await h.status()).toMatchObject({ machineId: "B", heldBy: { dispatchId: "d1", attempt: 2 } });
    expect(fly.calls.length).toBe(before);
    await expect(h.call("claim", { dispatchId: "d1", attempt: 1 })).rejects.toThrow(/stale/);
    await h.call("release", { dispatchId: "d1" });
    expect((await h.status())?.heldBy).toBeNull();
    expect(fly.calls.slice(before).filter((c) => c.startsWith("clear:B"))).toHaveLength(1);
  });

  it.each(labels)("claim twice answers the same value with no Fly call; another dispatch gets 409 (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const before = mark(fly);
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId: "A" });
    expect(await h.call("claim", { dispatchId: "d1" })).toEqual({ machineId: "A" });
    expect(await h.call("claim", { dispatchId: "d1" })).toEqual({ machineId: "A" });
    await expect(h.call("claim", { dispatchId: "d2" })).rejects.toThrow(/held by d1 attempt 1/);
    await expect(h.call("attach", { dispatchId: "d2", machineId: "B" })).rejects.toThrow();
    expect(fly.calls.length).toBe(before);
  });

  it.each(labels)("AII-1276: a same-machine attach backfills a missing app, keeps the hold, and never changes a recorded app (%s)", async (label) => {
    const h = forKey(label, fresh());
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId });
    expect((await h.status())?.app).toBeUndefined();
    await h.call("attach", { dispatchId: "d1", machineId, app: "app-a" });
    expect(await h.status()).toMatchObject({ machineId, app: "app-a", heldBy: { dispatchId: "d1" } });
    await h.call("attach", { dispatchId: "d1", machineId, app: "app-b" });
    expect(await h.status()).toMatchObject({ machineId, app: "app-a", heldBy: { dispatchId: "d1" } });
    await expect(h.call("attach", { dispatchId: "d2", machineId, app: "app-b" })).rejects.toThrow();
  });

  it.each(labels)("attach then release scrubs once, clears the hold, and schedules one expire (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId });
    await h.call("release", { dispatchId: "d1" });
    const mine = fly.calls.filter((c) => c.includes(machineId));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatch(new RegExp(`^clear:${machineId}:\\{"durable_until":"\\d{10}"\\}$`));
    expect(mine.some((c) => c.startsWith("meta:"))).toBe(false);
    expect((await h.status())).toMatchObject({ machineId, heldBy: null });
    const { expiresAt, lastUsedAt } = (await h.status())!;
    expect(expiresAt).toBe(lastUsedAt + FLY_MACHINE_PROFILE_DEFAULTS["kg-refresh"].idleTimeoutMs);
    const rows = await eventually(() => h.expires(), (found) => found.length === 1, { label: "one scheduled FlyMachineProfile.expire", timeoutMs: 30_000 });
    expect(rows).toHaveLength(1);
  }, 30_000);

  it.each(labels)("the recorded app is used by release and expire, and survives a re-claim (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId, app: "app-a" });
    await h.call("release", { dispatchId: "d1" });
    expect(fly.apps[`clear:${machineId}`]).toEqual(["app-a"]);
    expect(await h.status()).toMatchObject({ machineId, app: "app-a", heldBy: null });
    await h.call("claim", { dispatchId: "d2" });
    expect(await h.status()).toMatchObject({ machineId, app: "app-a" });
    await h.call("release", { dispatchId: "d2" });
    expect(fly.apps[`clear:${machineId}`]).toEqual(["app-a", "app-a"]);
  }, 30_000);

  it.each(labels)("a claim with another app destroys the machine in its recorded app and answers null (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId, app: "app-a" });
    await h.call("release", { dispatchId: "d1" });
    expect(await h.call("claim", { dispatchId: "d2", app: "app-b" })).toEqual({ machineId: null });
    expect(fly.apps[`destroy:${machineId}`]).toEqual(["app-a"]);
    const machine = await h.status();
    expect(machine).toMatchObject({ heldBy: { dispatchId: "d2", attempt: 1 } });
    expect(machine?.machineId).toBeUndefined();
    expect(machine?.app).toBeUndefined();
    await h.call("attach", { dispatchId: "d2", machineId: `${machineId}-new`, app: "app-b" });
    expect(await h.status()).toMatchObject({ machineId: `${machineId}-new`, app: "app-b" });
  }, 30_000);

  it.each(labels)("a claim with another app treats a 404 from the destroy as done (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId, app: "app-a" });
    await h.call("release", { dispatchId: "d1" });
    fly.fail404OnDestroy = true;
    try {
      expect(await h.call("claim", { dispatchId: "d2", app: "app-b" })).toEqual({ machineId: null });
    } finally {
      fly.fail404OnDestroy = false;
    }
    expect((await h.status())?.machineId).toBeUndefined();
  }, 30_000);

  it.each(labels.flatMap((l) => ["401", "403"].map((s) => [l, s] as const)))("a claim with another app clears the machine without retrying when the destroy answers (%s) %s", async (label, status) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId, app: "app-a" });
    await h.call("release", { dispatchId: "d1" });
    const warn = vi.spyOn(console, "warn");
    fly.failDestroyWith = `(${status}): denied`;
    try {
      expect(await h.call("claim", { dispatchId: "d2", app: "app-b" })).toEqual({ machineId: null });
    } finally {
      fly.failDestroyWith = null;
    }
    const logged = warn.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes(machineId));
    warn.mockRestore();
    expect(fly.apps[`destroy:${machineId}`]).toEqual(["app-a"]);
    const machine = await h.status();
    expect(machine).toMatchObject({ heldBy: { dispatchId: "d2", attempt: 1 } });
    expect(machine?.machineId).toBeUndefined();
    expect(machine?.app).toBeUndefined();
    expect(logged.length).toBe(1);
    expect(logged[0]).toMatch(/app-a.*token cannot reach.*by hand/);
  }, 30_000);

  it.each(labels)("a claim with another app fails and keeps the machine when the destroy fails otherwise (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId, app: "app-a" });
    await h.call("release", { dispatchId: "d1" });
    fly.failDestroyWith = "(500): boom 401";
    try {
      await expect(h.call("claim", { dispatchId: "d2", app: "app-b" })).rejects.toThrow();
    } finally {
      fly.failDestroyWith = null;
    }
    expect(await h.status()).toMatchObject({ machineId, app: "app-a" });
  }, 60_000);

  it.each(labels)("a claim with the same app, or with no recorded app, returns the machine and destroys nothing (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId, app: "app-a" });
    await h.call("release", { dispatchId: "d1" });
    expect(await h.call("claim", { dispatchId: "d2", app: "app-a" })).toEqual({ machineId });
    expect(fly.apps[`destroy:${machineId}`]).toBeUndefined();

    const key2 = fresh();
    const h2 = forKey(label, key2);
    const legacyId = `m-${randomUUID()}`;
    await h2.call("claim", { dispatchId: "d1" });
    await h2.call("attach", { dispatchId: "d1", machineId: legacyId });
    await h2.call("release", { dispatchId: "d1" });
    expect(await h2.call("claim", { dispatchId: "d2", app: "app-b" })).toEqual({ machineId: legacyId });
    expect(fly.apps[`destroy:${legacyId}`]).toBeUndefined();
  }, 30_000);

  it.each(labels)("a claim by another dispatch with another app still 409s and destroys nothing (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId, app: "app-a" });
    await expect(h.call("claim", { dispatchId: "d2", app: "app-b" })).rejects.toThrow(/held by d1/);
    expect(fly.apps[`destroy:${machineId}`]).toBeUndefined();
  }, 30_000);

  it.each(labels)("expire destroys in the recorded app (%s)", async (label) => {
    const key = fresh();
    const h = mk(() => short, label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId, app: "app-a" });
    await h.call("release", { dispatchId: "d1" });
    await eventually(() => h.status(), (m) => m === null, { label: "machine cleared by expire", timeoutMs: 20_000, intervalMs: 50 });
    expect(shortFly.apps[`clear:${machineId}`]).toEqual(["app-a"]);
    expect(shortFly.apps[`destroy:${machineId}`]).toEqual(["app-a"]);
  }, 30_000);

  it.each(labels)("a state with no app releases with the accessor's app (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId });
    await h.call("release", { dispatchId: "d1" });
    expect(fly.apps[`clear:${machineId}`]).toEqual([undefined]);
    expect((await h.status())?.app).toBeUndefined();
  }, 30_000);

  it.each(labels)("destroy-unscrubbed uses the recorded app (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId, app: "app-a" });
    fly.gone = true;
    try {
      await h.call("release", { dispatchId: "d1" });
    } finally {
      fly.gone = false;
    }
    expect(fly.apps[`destroy:${machineId}`]).toEqual(["app-a"]);
  }, 60_000);

  it.each(labels)("release by a non-holder is a no-op (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId: "A" });
    const before = mark(fly);
    await h.call("release", { dispatchId: "d2" });
    expect(fly.calls.length).toBe(before);
    expect((await h.status())?.heldBy).toEqual({ dispatchId: "d1", attempt: 1 });
  });

  it.each(labels)("claim without attach, then release: no Fly call, hold and machine cleared, no expire (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const before = mark(fly);
    expect(await h.call("claim", { dispatchId: "d1", attempt: 1 })).toEqual({ machineId: null });
    await h.call("release", { dispatchId: "d1" });
    expect(fly.calls.length).toBe(before);
    expect(await h.status()).toBeNull();
    expect(await h.expires()).toHaveLength(0);
  });

  it.each(labels)("an expire for an earlier release leaves a re-held, re-released machine alone (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId });
    await h.call("release", { dispatchId: "d1" });
    const first = (await h.status())!.lastUsedAt;
    await h.call("claim", { dispatchId: "d2" });
    await h.call("release", { dispatchId: "d2" });
    const second = (await h.status())!.lastUsedAt;
    expect(second).not.toBe(first);
    await h.call("expire", { releasedAt: first });
    expect(fly.calls).not.toContain(`destroy:${machineId}`);
    expect((await h.status())?.machineId).toBe(machineId);
    await h.call("expire", { releasedAt: second });
    expect(fly.calls).toContain(`destroy:${machineId}`);
    expect(await h.status()).toBeNull();
  });

  it.each(labels)("with a short idle timeout the scheduled expire destroys the machine (%s)", async (label) => {
    const key = fresh();
    const h = mk(() => short, label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId });
    await h.call("release", { dispatchId: "d1" });
    await eventually(() => h.status(), (m) => m === null, { label: "machine cleared by expire", timeoutMs: 20_000, intervalMs: 50 });
    expect(shortFly.calls).toContain(`destroy:${machineId}`);
  }, 30_000);

  it.each(labels)("a claim after a failed expire answers null and leaves the expired machine behind (%s)", async (label) => {
    const key = fresh();
    const h = mk(() => short, label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId });
    shortFly.failDestroyWith = "(500)";
    try {
      await h.call("release", { dispatchId: "d1" });
      const [expire] = await eventually(() => h.expires(), (rows) => rows.length === 1 && rows[0].status === "completed",
        { label: "the scheduled expire ended", timeoutMs: 20_000, intervalMs: 50 });
      expect(expire.completion_result).toBe("failure");
    } finally {
      shortFly.failDestroyWith = null;
    }
    expect(await h.status()).toMatchObject({ machineId, heldBy: null });
    const before = mark(shortFly);
    expect(await h.call("claim", { dispatchId: "d2" })).toEqual({ machineId: null });
    expect(await h.status()).toEqual({ lastUsedAt: expect.any(Number), heldBy: { dispatchId: "d2", attempt: 1 } });
    expect(shortFly.calls.length).toBe(before);
  }, 30_000);

  it.each(labels)("a scrub that always fails still destroys the machine, clears it, and releases (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId });
    fly.failClear = true;
    try {
      await h.call("release", { dispatchId: "d1" });
    } finally {
      fly.failClear = false;
    }
    expect(fly.calls).toContain(`destroy:${machineId}`);
    expect(await h.status()).toBeNull();
    await eventually(() => h.expires(), (found) => found.length === 1, { label: "expire still scheduled", timeoutMs: 30_000 });
  }, 60_000);

  it.each(labels)("a machine that stays started ends release through destroy-unscrubbed inside the budget, and a claim is answered (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId });
    const before = mark(fly);
    fly.stayStarted = true;
    const startedAt = Date.now();
    try {
      await h.call("release", { dispatchId: "d1" });
    } finally {
      fly.stayStarted = false;
    }
    expect(Date.now() - startedAt).toBeLessThan(SCRUB_BUDGET_MS);
    expect(fly.settles.at(-1)).toEqual({ until: ["stopped", "destroyed"], timeoutMs: SCRUB_SETTLE_MS });
    expect(fly.calls.slice(before).filter((c) => c === `destroy:${machineId}`)).toHaveLength(1);
    expect(await h.status()).toBeNull();
    expect(await h.call("claim", { dispatchId: "d2" })).toEqual({ machineId: null });
  }, 90_000);

  it.each(labels)("a destroyed machine ends release through destroy-unscrubbed after one scrub attempt, and a claim is answered (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId });
    const before = mark(fly);
    fly.gone = true;
    const startedAt = Date.now();
    try {
      await h.call("release", { dispatchId: "d1" });
    } finally {
      fly.gone = false;
    }
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    const calls = fly.calls.slice(before);
    expect(calls.filter((c) => c.startsWith("clear:"))).toHaveLength(1);
    expect(calls.filter((c) => c === `destroy:${machineId}`)).toHaveLength(1);
    expect(await h.status()).toBeNull();
    expect(await h.call("claim", { dispatchId: "d2" })).toEqual({ machineId: null });
  }, 60_000);

  it.each(labels)("a scrub that fails once with a 409 is retried and keeps the machine (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId });
    fly.failClearOnce409 = true;
    try {
      await h.call("release", { dispatchId: "d1" });
    } finally {
      fly.failClearOnce409 = false;
    }
    expect(fly.calls.filter((c) => c.startsWith(`clear:${machineId}`))).toHaveLength(2);
    expect(fly.calls).not.toContain(`destroy:${machineId}`);
    expect(await h.status()).toMatchObject({ machineId, heldBy: null });
    await eventually(() => h.expires(), (found) => found.length === 1, { label: "expire scheduled", timeoutMs: 30_000 });
  }, 60_000);

  it.each(labels)("a 404 from Fly counts as destroyed in expire (%s)", async (label) => {
    const key = fresh();
    const h = forKey(label, key);
    const machineId = `m-${randomUUID()}`;
    await h.call("claim", { dispatchId: "d1" });
    await h.call("attach", { dispatchId: "d1", machineId });
    await h.call("release", { dispatchId: "d1" });
    const stamp = (await h.status())!.lastUsedAt;
    fly.fail404OnDestroy = true;
    try {
      await h.call("expire", { releasedAt: stamp });
    } finally {
      fly.fail404OnDestroy = false;
    }
    expect(await h.status()).toBeNull();
  });
});
