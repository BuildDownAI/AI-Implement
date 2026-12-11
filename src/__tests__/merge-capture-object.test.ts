import { describe, it, expect, vi } from "vitest";
import * as restate from "@restatedev/restate-sdk";
import {
  createMergeCapture,
  createMergeCaptureSender,
  type MergeCaptureInput,
} from "../restate/merge-capture.js";

const key = "org/repo#42";

type MergeCaptureDeps = Parameters<typeof createMergeCapture>[0];

function handler(overrides: Partial<MergeCaptureDeps> = {}) {
  const getInstallationToken = vi.fn(async () => "token");
  const getAppSlug = vi.fn(async () => "my-app");
  const capturePrMerge = vi.fn(async () => {});
  const service = createMergeCapture({ appId: "app", privateKey: "key",
    getInstallationToken, getAppSlug, capturePrMerge, ...overrides });
  // The implementation handlers live beside the descriptor at runtime; the public type omits them.
  const capture = (service as unknown as {
    object: { capture: (ctx: never, input: MergeCaptureInput) => Promise<string> };
  }).object.capture;
  return { capture, getInstallationToken, getAppSlug, capturePrMerge };
}

function context(objectKey = key) {
  return {
    key: objectKey,
    run: vi.fn(async (_name: string, fn: () => Promise<unknown>, _opts?: { maxRetryAttempts?: number }) => fn()),
    console: { info: vi.fn(), warn: vi.fn() },
  };
}

describe("MergeCapture handler", () => {
  it("runs one bounded step and captures with the parsed key and its dependencies", async () => {
    const h = handler();
    const ctx = context();

    expect(await h.capture(ctx as never, { issueId: "issue-1" })).toBe("captured");
    expect(ctx.run).toHaveBeenCalledTimes(1);
    expect(ctx.run.mock.calls[0]![0]).toBe("capture merge");
    expect(ctx.run.mock.calls[0]![2]).toEqual({ maxRetryAttempts: 5 });
    expect(h.getInstallationToken).toHaveBeenCalledExactlyOnceWith("app", "key", "org");
    expect(h.getAppSlug).toHaveBeenCalledExactlyOnceWith("app", "key");
    expect(h.capturePrMerge).toHaveBeenCalledExactlyOnceWith({
      repo: "org/repo",
      prNumber: 42,
      issueId: "issue-1",
      token: "token",
      appBotLogin: "my-app[bot]",
    });
  });

  it("passes an absent issue id as undefined", async () => {
    const h = handler();
    await h.capture(context() as never, { issueId: null });
    expect(h.capturePrMerge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ issueId: undefined }));
  });

  it("captures without a login when the App slug lookup fails", async () => {
    const h = handler({ getAppSlug: vi.fn(async () => { throw new Error("no slug"); }) });

    expect(await h.capture(context() as never, { issueId: "issue-1" })).toBe("captured");
    expect(h.capturePrMerge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      token: "token",
      appBotLogin: undefined,
    }));
  });

  it("fails a malformed key without running the step or calling a dependency", async () => {
    const h = handler();
    const ctx = context("not-a-key");

    expect(await h.capture(ctx as never, { issueId: "issue-1" })).toBe("failed");
    expect(ctx.run).not.toHaveBeenCalled();
    expect(h.getInstallationToken).not.toHaveBeenCalled();
    expect(h.getAppSlug).not.toHaveBeenCalled();
    expect(h.capturePrMerge).not.toHaveBeenCalled();
  });

  it("logs and fails when the step exhausts a non-cancellation terminal error", async () => {
    const h = handler();
    const ctx = context();
    ctx.run.mockRejectedValue(new restate.TerminalError("exhausted"));

    expect(await h.capture(ctx as never, { issueId: "issue-1" })).toBe("failed");
    expect(ctx.console.warn).toHaveBeenCalledExactlyOnceWith(`[merge-capture] ${key} failed`);
  });

  it("propagates a cancellation terminal error", async () => {
    const h = handler();
    const ctx = context();
    const cancelled = new restate.TerminalError("cancelled", { errorCode: 409 });
    ctx.run.mockRejectedValue(cancelled);

    await expect(h.capture(ctx as never, { issueId: "issue-1" })).rejects.toBe(cancelled);
    expect(ctx.console.warn).not.toHaveBeenCalled();
  });

  it("propagates every other error, including a suspension", async () => {
    const h = handler();
    const ctx = context();
    const suspended = new Error("suspended");
    ctx.run.mockRejectedValue(suspended);

    await expect(h.capture(ctx as never, { issueId: "issue-1" })).rejects.toBe(suspended);
    expect(ctx.console.warn).not.toHaveBeenCalled();
  });
});

describe("createMergeCaptureSender", () => {
  it("sends nothing and logs one warning when Restate cannot start work", async () => {
    const send = vi.fn(async () => ({}));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const captureMerge = createMergeCaptureSender({ canStartWork: () => false, send });
      await captureMerge({ repo: "o/r", prNumber: 7, issueId: "i1", id: 12 });
      expect(send).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("sends the key, the input and the idempotency key when work may start", async () => {
    const send = vi.fn(async () => ({}));
    const captureMerge = createMergeCaptureSender({ canStartWork: () => true, send });

    await captureMerge({ repo: "o/r", prNumber: 7, issueId: "i1", id: 12 });

    expect(send).toHaveBeenCalledExactlyOnceWith("o/r#7", { issueId: "i1" }, { idempotencyKey: "merge-capture:12" });
  });
});
