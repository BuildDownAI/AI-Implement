import { afterEach, describe, expect, it, vi } from "vitest";
import { checkDiskSpace } from "../restate/disk-space.js";
import { resetRestateStatus, setRestateStatus } from "../restate/status.js";

const TOTAL = 3 * 1024 * 1024 * 1024;
const pass = () => ({ state: "pass" as const, freeBytes: TOTAL, totalBytes: TOTAL });
const warn = () => ({ state: "warn" as const, freeBytes: 500 * 1024 * 1024, totalBytes: TOTAL });
const fail = () => ({ state: "fail" as const, freeBytes: 100 * 1024 * 1024, totalBytes: TOTAL });
const cannotVerify = () => ({ state: "cannot-verify" as const, freeBytes: null, totalBytes: null });

describe("checkDiskSpace", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetRestateStatus();
  });
  const ok = () => vi.fn(async () => new Response("{}", { status: 200 }));
  const base = { deployHeld: () => false, restateReady: () => true, read: warn };

  it("reads the orchestrator's own Restate status when no readiness is passed", async () => {
    const { restateReady: _ready, ...unready } = base;
    const fetchImpl = ok();
    await checkDiskSpace({ ...unready, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } });
    await checkDiskSpace({ ...unready, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([["warn", warn], ["fail", fail]] as const)("sends one POST to the check handler for %s", async (_state, read) => {
    const fetchImpl = ok();
    await checkDiskSpace({ ...base, read, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>)[0];
    expect(url).toMatch(/\/DiskSpace\/volume\/check\/send$/);
    expect(init.method).toBe("POST");
  });

  it("bounds the one-way check at 10 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetchImpl = ok();
    await checkDiskSpace({ ...base, fetchImpl });
    expect(timeout).toHaveBeenCalledWith(10_000);
    const [, init] = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>)[0];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([["pass", pass], ["cannot-verify", cannotVerify]] as const)("makes no call when the disk is %s", async (_state, read) => {
    const fetchImpl = ok();
    await checkDiskSpace({ ...base, read, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("makes no call while a deploy holds", async () => {
    const fetchImpl = ok();
    await checkDiskSpace({ ...base, deployHeld: () => true, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("makes no call while Restate is not ready", async () => {
    const fetchImpl = ok();
    await checkDiskSpace({ ...base, restateReady: () => false, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("resolves after an HTTP failure with one warning", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => new Response("boom", { status: 503 }));
    await expect(checkDiskSpace({ ...base, fetchImpl })).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain("503");
  });

  it("resolves on a rejected fetch with one warning", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn().mockRejectedValue(new Error("connection refused"));
    await expect(checkDiskSpace({ ...base, fetchImpl })).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("never throws when the disk read throws", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = ok();
    const read = () => {
      throw new Error("statfs failed");
    };
    await expect(checkDiskSpace({ ...base, read, fetchImpl })).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});
