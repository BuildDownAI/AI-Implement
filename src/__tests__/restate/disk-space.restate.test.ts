// Real Restate coverage for the DiskSpace object (AII-2438).
//
// Run with `npm run test:restate`; excluded from `npm test`.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiskSpaceReading } from "../../disk-space.js";
import { createDiskSpace } from "../../restate/disk-space.js";
import type { RestateEnvironment } from "./harness.js";
import { VARIANTS, callObject, setObjectState, setObjectStates, startRetryEnabled, startVariants, stopAll } from "./harness.js";

const TOTAL = 3 * 1024 * 1024 * 1024;
const PASS: DiskSpaceReading = { state: "pass", freeBytes: TOTAL, totalBytes: TOTAL };
const WARN: DiskSpaceReading = { state: "warn", freeBytes: 500 * 1024 * 1024, totalBytes: TOTAL };
const FAIL: DiskSpaceReading = { state: "fail", freeBytes: 100 * 1024 * 1024, totalBytes: TOTAL };
const CANNOT_VERIFY: DiskSpaceReading = { state: "cannot-verify", freeBytes: null, totalBytes: null };

const WEBHOOK = "https://hooks.example.test/disk";
const DAY_MS = 24 * 60 * 60 * 1000;

let nextReading: DiskSpaceReading = PASS;
let nextNotify: ReturnType<typeof vi.fn<(url: string, message: string, signal?: AbortSignal) => Promise<void>>>;
let retryReading: DiskSpaceReading = PASS;
let retryNotify: ReturnType<typeof vi.fn<(url: string, message: string, signal?: AbortSignal) => Promise<void>>>;
let envs: Map<string, RestateEnvironment>;
let retryEnv: RestateEnvironment;

beforeAll(async () => {
  nextNotify = vi.fn<(url: string, message: string, signal?: AbortSignal) => Promise<void>>(async () => {});
  retryNotify = vi.fn<(url: string, message: string, signal?: AbortSignal) => Promise<void>>(async () => {});
  envs = await startVariants([
    createDiskSpace({ read: () => nextReading, notifyText: (url, message, signal) => nextNotify(url, message, signal) }),
  ]);
  retryEnv = await startRetryEnabled([
    createDiskSpace({ read: () => retryReading, notifyText: (url, message, signal) => retryNotify(url, message, signal) }),
  ]);
}, 120_000);

afterAll(async () => {
  await stopAll(envs);
  await retryEnv.stop();
});

describe.each(VARIANTS.map(([label]) => label))("DiskSpace (%s)", (label) => {
  const env = () => envs.get(label)!;
  const check = () => callObject<DiskSpaceReading>(env().baseUrl(), "DiskSpace", "volume", "check", undefined);
  let logged: string[] = [];
  const logLines = () => logged.filter((line) => line.startsWith("[disk-space]"));

  beforeEach(async () => {
    nextReading = PASS;
    nextNotify.mockReset().mockResolvedValue(undefined);
    logged = [];
    vi.spyOn(console, "log").mockImplementation((line?: unknown) => { logged.push(String(line)); });
    vi.stubEnv("FLY_APP_NAME", "");
    vi.stubEnv("NOTIFY_WEBHOOK_URL", WEBHOOK);
    await setObjectStates(env().adminAPIBaseUrl(), "DiskSpace", "volume", {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("notifies once for a warn, stays quiet for the same state, escalates to fail, and repeats the same state after a day", async () => {
    nextReading = WARN;
    await check();
    expect(nextNotify).toHaveBeenCalledTimes(1);

    // Same state, less than a day old: nothing more.
    await check();
    expect(nextNotify).toHaveBeenCalledTimes(1);

    // fail is worse than warn: it sends even though the report is recent.
    nextReading = FAIL;
    await check();
    expect(nextNotify).toHaveBeenCalledTimes(2);

    // Seed a report older than 24 hours: the same state sends again.
    await setObjectState(env().adminAPIBaseUrl(), "DiskSpace", "volume", "reported", {
      state: "warn",
      at: Date.now() - DAY_MS - 60_000,
    });
    nextReading = WARN;
    await check();
    expect(nextNotify).toHaveBeenCalledTimes(3);

    expect(logLines()).toHaveLength(3);
  });

  it("sends and stores nothing for pass and cannot-verify, and a healthy read does not erase a report", async () => {
    nextReading = PASS;
    await check();
    nextReading = CANNOT_VERIFY;
    await check();
    expect(nextNotify).not.toHaveBeenCalled();

    // Nothing was stored, so the first warn sends.
    nextReading = WARN;
    await check();
    expect(nextNotify).toHaveBeenCalledTimes(1);

    // A healthy read in between must not clear the report: an immediate warn stays quiet.
    nextReading = PASS;
    await check();
    nextReading = WARN;
    await check();
    expect(nextNotify).toHaveBeenCalledTimes(1);
  });

  it("writes one log line and stores reported when no webhook is configured", async () => {
    vi.stubEnv("NOTIFY_WEBHOOK_URL", "");
    nextReading = WARN;
    await check();

    expect(logLines()).toHaveLength(1);
    expect(logLines()[0]).toContain("orchestrator");
    expect(logLines()[0]).toContain("warn");
    expect(nextNotify).not.toHaveBeenCalled();

    // reported was stored: the same state is quiet, and no second log line is written.
    await check();
    expect(nextNotify).not.toHaveBeenCalled();
    expect(logLines()).toHaveLength(1);
  });

  it("posts the report through notifyText with the app name, sizes and a 10-second limit", async () => {
    vi.stubEnv("FLY_APP_NAME", "disk-test-app");
    const timeout = vi.spyOn(AbortSignal, "timeout");
    nextReading = WARN;
    await check();

    expect(nextNotify).toHaveBeenCalledTimes(1);
    const [url, message, signal] = nextNotify.mock.calls[0]!;
    expect(url).toBe(WEBHOOK);
    expect(message).toContain("disk-test-app");
    expect(message).toContain("warn");
    expect(message).toContain("500.0 MB");
    expect(message).toContain("3.0 GB");
    expect(message).toContain("fly volumes extend");
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(timeout).toHaveBeenCalledWith(10_000);
  });
});

describe("DiskSpace retry", () => {
  const check = () => callObject<DiskSpaceReading>(retryEnv.baseUrl(), "DiskSpace", "volume", "check", undefined);

  beforeEach(async () => {
    retryReading = PASS;
    retryNotify.mockReset().mockResolvedValue(undefined);
    vi.stubEnv("FLY_APP_NAME", "");
    vi.stubEnv("NOTIFY_WEBHOOK_URL", WEBHOOK);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await setObjectStates(retryEnv.adminAPIBaseUrl(), "DiskSpace", "volume", {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("fails the call after three attempts and stores nothing, then a later check delivers and stores", async () => {
    retryReading = WARN;
    retryNotify.mockImplementation(async () => {
      throw new Error("webhook down");
    });
    await expect(check()).rejects.toThrow();
    expect(retryNotify).toHaveBeenCalledTimes(3);

    // No report was stored: the next check sends again, and this time the delivery succeeds.
    retryNotify.mockImplementation(async () => {});
    await check();
    expect(retryNotify).toHaveBeenCalledTimes(4);

    // The successful report is stored with the current time: an immediate same-state check is quiet.
    await check();
    expect(retryNotify).toHaveBeenCalledTimes(4);
  });
});
