import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { clearDeployHold, isDeployHeld, setDeployHold } from "../deploy-hold.js";
import { testDb } from "./helpers/test-db.js";
import { checkDiskSpace, resetDiskSpaceCheckState } from "../restate/disk-space.js";
import { stubAbortTimeout } from "./helpers/fake-fetch.js";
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
    resetDiskSpaceCheckState();
  });
  const ok = () => vi.fn(async () => new Response("{}", { status: 200 }));
  const base = { restateReady: () => true, read: warn };

  it("reads the orchestrator's own Restate status when no readiness is passed", async () => {
    const { restateReady: _ready, ...unready } = base;
    const fetchImpl = ok();
    await checkDiskSpace({ ...unready, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } });
    await checkDiskSpace({ ...unready, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([["pass", pass], ["warn", warn], ["fail", fail], ["cannot-verify", cannotVerify]] as const)("sends one POST to the check handler for %s", async (_state, read) => {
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

  it("sends one check while a deploy holds, with Restate's own status deciding readiness", async () => {
    await testDb({ mode: "memory" });
    setDeployHold();
    onTestFinished(() => { clearDeployHold(); });
    expect(isDeployHeld()).toBe(true);
    setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } });
    const fetchImpl = ok();
    const { restateReady: _ready, ...unready } = base;
    await checkDiskSpace({ ...unready, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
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

  describe("when Restate gives no answer", () => {
    const refused = () => vi.fn().mockRejectedValue(new Error("connection refused"));
    const run = async (n: number, deps: Parameters<typeof checkDiskSpace>[0]) => {
      for (let i = 0; i < n; i++) await checkDiskSpace(deps);
    };
    beforeEach(() => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("does not call onStuck after 9 checks, and calls it once on the 10th with one error line", async () => {
      const onStuck = vi.fn();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      await run(9, { ...base, read: pass, fetchImpl: refused(), onStuck });
      expect(onStuck).not.toHaveBeenCalled();
      await checkDiskSpace({ ...base, read: pass, fetchImpl: refused(), onStuck });
      expect(onStuck).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it("calls onStuck for warn", async () => {
      const onStuck = vi.fn();
      await run(10, { ...base, read: warn, fetchImpl: refused(), onStuck });
      expect(onStuck).toHaveBeenCalledTimes(1);
    });

    it.each([["fail", fail], ["cannot-verify", cannotVerify]] as const)("never calls onStuck for %s", async (_state, read) => {
      const onStuck = vi.fn();
      await run(12, { ...base, read, fetchImpl: refused(), onStuck });
      expect(onStuck).not.toHaveBeenCalled();
    });

    it("keeps the count across a fail period, and calls onStuck on the first pass cycle", async () => {
      const onStuck = vi.fn();
      await run(12, { ...base, read: fail, fetchImpl: refused(), onStuck });
      expect(onStuck).not.toHaveBeenCalled();
      await checkDiskSpace({ ...base, read: pass, fetchImpl: refused(), onStuck });
      expect(onStuck).toHaveBeenCalledTimes(1);
    });

    it("resets the count on an HTTP error status", async () => {
      const onStuck = vi.fn();
      await run(9, { ...base, read: pass, fetchImpl: refused(), onStuck });
      await checkDiskSpace({ ...base, read: pass, fetchImpl: vi.fn(async () => new Response("x", { status: 503 })), onStuck });
      await run(9, { ...base, read: pass, fetchImpl: refused(), onStuck });
      expect(onStuck).not.toHaveBeenCalled();
    });

    it("resets the count on a cycle where Restate is not ready", async () => {
      const onStuck = vi.fn();
      await run(9, { ...base, read: pass, fetchImpl: refused(), onStuck });
      await checkDiskSpace({ ...base, read: pass, restateReady: () => false, fetchImpl: ok(), onStuck });
      await run(9, { ...base, read: pass, fetchImpl: refused(), onStuck });
      expect(onStuck).not.toHaveBeenCalled();
    });

    it("counts a timeout like a connection error", async () => {
      stubAbortTimeout(10_000);
      const onStuck = vi.fn();
      const fetchImpl = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_res, rej) => {
        init.signal!.addEventListener("abort", () => rej(init.signal!.reason), { once: true });
      }));
      await run(10, { ...base, read: pass, fetchImpl: fetchImpl as unknown as typeof fetch, onStuck });
      expect(onStuck).toHaveBeenCalledTimes(1);
    });
  });
});
