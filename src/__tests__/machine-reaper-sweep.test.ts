import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReaperConfig } from "../reaper.js";
import { sweepMachines } from "../restate/machine-reaper.js";
import { resetRestateStatus } from "../restate/status.js";
import { testDb } from "./helpers/test-db.js";

const config: ReaperConfig = {
  flySessionsToken: "fly-token",
  flySessionsApp: "sessions-app",
  flyOrchestratorApp: "orchestrator-app",
  reaperDryRun: false,
};

describe("sweepMachines, the poll's send to MachineReaper", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetRestateStatus();
  });
  const ok = () => vi.fn(async () => new Response("{}", { status: 200 }));
  const base = { canStartWork: () => true, now: () => 1_700_000_000_000 };

  it("sends one POST to the sweep handler, carrying when it was sent", async () => {
    const fetchImpl = ok();
    await sweepMachines(config, { ...base, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>)[0];
    expect(url).toMatch(/\/MachineReaper\/fly\/sweep\/send$/);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(String(init.body))).toEqual({ sentAt: 1_700_000_000_000 });
  });

  it("bounds the one-way send at 10 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetchImpl = ok();
    await sweepMachines(config, { ...base, fetchImpl });
    expect(timeout).toHaveBeenCalledWith(10_000);
    const [, init] = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>)[0];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ["no sessions token", { ...config, flySessionsToken: null }],
    ["no sessions app", { ...config, flySessionsApp: null }],
  ] as const)("makes no call with %s", async (_case, unconfigured) => {
    const fetchImpl = ok();
    await sweepMachines(unconfigured, { ...base, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("makes no call while Restate cannot start work", async () => {
    const fetchImpl = ok();
    await sweepMachines(config, { ...base, canStartWork: () => false, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reads the orchestrator's own Restate status and deploy hold when no check is passed", async () => {
    const { modules } = await testDb({
      modules: {
        reaper: () => import("../restate/machine-reaper.js"),
        hold: () => import("../deploy-hold.js"),
        status: () => import("../restate/status.js"),
      },
    });
    const { canStartWork: _canStartWork, ...own } = base;
    const fetchImpl = ok();
    await modules.reaper.sweepMachines(config, { ...own, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    modules.status.setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } });
    modules.hold.setDeployHold();
    await modules.reaper.sweepMachines(config, { ...own, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    modules.hold.clearDeployHold();
    await modules.reaper.sweepMachines(config, { ...own, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("resolves after an HTTP failure with one warning", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => new Response("boom", { status: 503 }));
    await expect(sweepMachines(config, { ...base, fetchImpl })).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain("503");
  });

  it("resolves on a rejected fetch with one warning", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn().mockRejectedValue(new Error("connection refused"));
    await expect(sweepMachines(config, { ...base, fetchImpl })).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain("connection refused");
  });
});
