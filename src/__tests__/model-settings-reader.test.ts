import { expect, it, vi } from "vitest";
import { readModelSettings } from "../restate/model-settings.js";

it("uses the injected fetch and propagates ingress failures", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("ingress unavailable"));
  await expect(readModelSettings("local-docker", { baseUrl: "http://settings.example", fetchImpl })).rejects.toThrow("ingress unavailable");
  expect(fetchImpl).toHaveBeenCalledOnce();
  const request = fetchImpl.mock.calls[0][0] as Request;
  expect(typeof request === "string" ? request : request instanceof URL ? request.href : request.url).toBe("http://settings.example/ModelSettings/local-docker/get");
});

it("bounds the ingress read to ten seconds", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    expect(ms).toBe(10000);
    const controller = new AbortController();
    queueMicrotask(() => controller.abort(new Error("read timed out")));
    return controller.signal;
  });
  try {
    const fetchImpl: typeof fetch = async (input, init) => {
      const signal = init?.signal ?? (input as Request).signal;
      return new Promise((_resolve, reject) => {
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    await expect(readModelSettings("local-docker", { baseUrl: "http://settings.example", fetchImpl })).rejects.toThrow("read timed out");
    expect(timeout).toHaveBeenCalledWith(10000);
  } finally { timeout.mockRestore(); }
});
