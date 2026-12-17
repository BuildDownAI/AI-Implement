import http from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as DedupModule from "../dedup.js";
import type * as DeployNotifyModule from "../deploy-notify.js";
import type * as NotifyModule from "../notify.js";
import type * as KgProviderModule from "../kg-provider.js";
import { testDb } from "./helpers/test-db.js";

// The image now decides the graph source; the warm-up tests below set this identity directly.
const kgImage = vi.hoisted(() => ({ remote: false }));
vi.mock("../kg-sidecar.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../kg-sidecar.js")>(),
  isRemoteKgStore: () => kgImage.remote,
}));

// The formatters are covered by notify.test.ts; here we only care that the right
// payload reaches them, so the whole notify module is replaced by a spy.
vi.mock("../notify.js", () => ({ notifyDeploy: vi.fn(), notifyKgRecovery: vi.fn() }));

const IMAGE_A = "registry.fly.io/orch:deployment-AAA";
const IMAGE_B = "registry.fly.io/orch:deployment-BBB";
const LAST_IMAGE_REF_KEY = "deploy_last_image_ref";
const LAST_SHUTDOWN_AT_KEY = "deploy_last_shutdown_at";
const DEPLOY_OUTCOME_KEY = "deploy_last_outcome";
const SIDECAR = "http://127.0.0.1:8765";

const config = { notifyType: "slack", notifyWebhookUrl: "https://hook.example.com", kgSidecarUrl: SIDECAR };

let dedup: typeof DedupModule;
let deployNotify: typeof DeployNotifyModule;
let notify: typeof NotifyModule;
let kgProvider: typeof KgProviderModule;

beforeEach(async () => {
  ({ dedup, deployNotify, notify, kgProvider } = (
    await testDb({
      modules: {
        dedup: () => import("../dedup.js"),
        deployNotify: () => import("../deploy-notify.js"),
        notify: () => import("../notify.js"),
        kgProvider: () => import("../kg-provider.js"),
      },
    })
  ).modules);
});

afterEach(() => {
  kgImage.remote = false;
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

/** Puts the process in "running as a Fly Machine on this image" state. */
function onFly(imageRef: string): void {
  vi.stubEnv("FLY_IMAGE_REF", imageRef);
  vi.stubEnv("FLY_APP_NAME", "ai-implement-testing-orchestrator");
  vi.stubEnv("FLY_REGION", "iad");
}

function readKey(key: string): string | null {
  const row = dedup.getDb().prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

function writeKey(key: string, value: string): void {
  dedup.getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
}

// ---------- The decision, as a table. No database, no clock, no network. ----------

describe("decideBootNotification", () => {
  const base = { currentImageRef: IMAGE_B, prevImageRef: IMAGE_A, lastShutdownAt: 1_000, now: 4_000 };

  it("stays silent on the first boot of a fresh volume", () => {
    expect(deployNotify.decideBootNotification({ ...base, prevImageRef: null })).toBeNull();
  });

  it("reports a deploy when the image ref changed", () => {
    expect(deployNotify.decideBootNotification(base)).toEqual({ kind: "deployed", downtimeMs: 3_000 });
  });

  // A SIGKILLed process runs no handler, so there is no timestamp — but the stored ref
  // survives from the last successful boot, so the classification still holds.
  it("reports a deploy after a hard kill, without a downtime figure", () => {
    expect(deployNotify.decideBootNotification({ ...base, lastShutdownAt: null })).toEqual({
      kind: "deployed",
      downtimeMs: null,
    });
  });

  it("reports a restart when the ref is unchanged and a shutdown was announced", () => {
    expect(deployNotify.decideBootNotification({ ...base, currentImageRef: IMAGE_A })).toEqual({
      kind: "restarted",
      downtimeMs: 3_000,
    });
  });

  // Nothing told the channel this process stopped, so nothing needs to tell it we are back.
  it("stays silent when the ref is unchanged and nothing announced a stop", () => {
    expect(
      deployNotify.decideBootNotification({ ...base, currentImageRef: IMAGE_A, lastShutdownAt: null }),
    ).toBeNull();
  });

  it("clamps downtime to zero rather than reporting a negative duration", () => {
    expect(deployNotify.decideBootNotification({ ...base, now: 500 })).toEqual({
      kind: "deployed",
      downtimeMs: 0,
    });
  });
});

// ---------- The shell around it ----------

describe("recordShutdown", () => {
  it("records a timestamp when running on Fly", () => {
    onFly(IMAGE_A);
    deployNotify.recordShutdown();
    expect(Number(readKey(LAST_SHUTDOWN_AT_KEY))).toBeGreaterThan(0);
  });

  it("records nothing off Fly", () => {
    deployNotify.recordShutdown();
    expect(readKey(LAST_SHUTDOWN_AT_KEY)).toBeNull();
  });
});

describe("outcomeFromDeployRecord and onSelfDeployOutcome", () => {
  const record = (phase: "succeeded" | "failed" | "cancelled", reason: "drain-timeout" | "apply-failed" | "verify-timeout" | null = null) => ({
    deployId: "d1",
    phase,
    target: { repo: "owner/repo", branch: "testing" as const, commit: "abc1234def", image: "registry.fly.io/app:testing-abc1234", source: "published" as const },
    requestedBy: "admin@example.com",
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_100_000,
    reason,
  });

  it("maps succeeded to deployed-ok", () => {
    expect(deployNotify.outcomeFromDeployRecord(record("succeeded"))).toEqual({ kind: "deployed-ok", commit: "abc1234def", timestamp: 1_700_000_100_000 });
  });

  it("maps a failed record to deploy-failed with the reason code as detail", () => {
    expect(deployNotify.outcomeFromDeployRecord(record("failed", "drain-timeout"))).toEqual({
      kind: "deploy-failed", commit: "abc1234def", timestamp: 1_700_000_100_000, detail: "drain-timeout",
    });
  });

  it("maps cancelled to deploy-cancelled", () => {
    expect(deployNotify.outcomeFromDeployRecord(record("cancelled"))).toMatchObject({ kind: "deploy-cancelled" });
  });

  it("stores the outcome and announces a failure", async () => {
    await deployNotify.onSelfDeployOutcome(config, record("failed", "drain-timeout"));
    expect(deployNotify.getDeployOutcome()).toMatchObject({ kind: "deploy-failed", detail: "drain-timeout" });
    expect(notify.notifyDeploy).toHaveBeenCalledOnce();
    expect(vi.mocked(notify.notifyDeploy).mock.calls[0][2]).toMatchObject({ kind: "deploy-failed", detail: "drain-timeout", commit: "abc1234def" });
  });

  it("stores a success without a notice, since the new process's boot notice announces it", async () => {
    await deployNotify.onSelfDeployOutcome(config, record("succeeded"));
    expect(deployNotify.getDeployOutcome()?.kind).toBe("deployed-ok");
    expect(notify.notifyDeploy).not.toHaveBeenCalled();
  });

  it("never throws when the webhook fails, so the object does not retry and repeat the notice", async () => {
    vi.mocked(notify.notifyDeploy).mockRejectedValueOnce(new Error("boom"));
    await expect(deployNotify.onSelfDeployOutcome(config, record("cancelled"))).resolves.toBeUndefined();
    expect(deployNotify.getDeployOutcome()?.kind).toBe("deploy-cancelled");
  });

  it("no longer exports the boot-time guess", () => {
    expect("decideDeployOutcome" in deployNotify).toBe(false);
  });
});

describe("postShutdownNotice", () => {
  it("posts a shutdown notice with no downtime figure", async () => {
    onFly(IMAGE_A);
    await deployNotify.postShutdownNotice(config);

    expect(notify.notifyDeploy).toHaveBeenCalledOnce();
    const [type, url, payload] = vi.mocked(notify.notifyDeploy).mock.calls[0];
    expect(type).toBe("slack");
    expect(url).toBe(config.notifyWebhookUrl);
    expect(payload).toMatchObject({
      kind: "shutdown",
      appName: "ai-implement-testing-orchestrator",
      region: "iad",
      imageRef: IMAGE_A,
      downtimeMs: null,
    });
  });

  it("stays silent off Fly", async () => {
    await deployNotify.postShutdownNotice(config);
    expect(notify.notifyDeploy).not.toHaveBeenCalled();
  });

  it("stays silent when no webhook is configured", async () => {
    onFly(IMAGE_A);
    await deployNotify.postShutdownNotice({ ...config, notifyWebhookUrl: null });
    expect(notify.notifyDeploy).not.toHaveBeenCalled();
  });

  // A dead webhook must never wedge a shutdown that Fly is already counting down.
  it("swallows a webhook failure", async () => {
    onFly(IMAGE_A);
    vi.mocked(notify.notifyDeploy).mockRejectedValueOnce(new Error("Slack webhook failed: 500"));
    await expect(deployNotify.postShutdownNotice(config)).resolves.toBeUndefined();
  });
});

describe("postBootNotice", () => {
  it("stays silent and writes nothing off Fly", async () => {
    await deployNotify.postBootNotice(config);
    expect(notify.notifyDeploy).not.toHaveBeenCalled();
    expect(readKey(LAST_IMAGE_REF_KEY)).toBeNull();
  });

  it("records the ref silently on a first boot", async () => {
    onFly(IMAGE_A);
    await deployNotify.postBootNotice(config);

    expect(notify.notifyDeploy).not.toHaveBeenCalled();
    expect(readKey(LAST_IMAGE_REF_KEY)).toBe(IMAGE_A);
  });

  it("announces a deploy and advances the stored ref", async () => {
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    onFly(IMAGE_B);
    await deployNotify.postBootNotice(config);

    expect(vi.mocked(notify.notifyDeploy).mock.calls[0][2]).toMatchObject({ kind: "deployed", imageRef: IMAGE_B });
    expect(readKey(LAST_IMAGE_REF_KEY)).toBe(IMAGE_B);
  });

  // Otherwise a later restart would measure its downtime from a deploy that already resolved.
  it("clears the shutdown record once it has been consumed", async () => {
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    writeKey(LAST_SHUTDOWN_AT_KEY, String(Date.now() - 5_000));
    onFly(IMAGE_B);
    await deployNotify.postBootNotice(config);

    expect(readKey(LAST_SHUTDOWN_AT_KEY)).toBeNull();
  });

  // State is bookkeeping, not a side effect of notifying: if it only advanced when a webhook
  // was set, enabling notifications later would announce a deploy that happened weeks ago.
  it("advances state even when no webhook is configured", async () => {
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    onFly(IMAGE_B);
    await deployNotify.postBootNotice({ ...config, notifyWebhookUrl: null });

    expect(notify.notifyDeploy).not.toHaveBeenCalled();
    expect(readKey(LAST_IMAGE_REF_KEY)).toBe(IMAGE_B);
  });

  it("swallows a webhook failure", async () => {
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    onFly(IMAGE_B);
    vi.mocked(notify.notifyDeploy).mockRejectedValueOnce(new Error("Slack webhook failed: 500"));
    await expect(deployNotify.postBootNotice(config)).resolves.toBeUndefined();
  });

  // index.ts calls this fire-and-forget so a hanging webhook cannot stall startup, which is
  // only safe while every write sits above the first await. A webhook that never settles must
  // therefore still leave the state fully advanced once control returns.
  it("persists state synchronously, before the webhook is awaited", () => {
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    writeKey(LAST_SHUTDOWN_AT_KEY, String(Date.now() - 5_000));
    onFly(IMAGE_B);
    vi.mocked(notify.notifyDeploy).mockReturnValueOnce(new Promise(() => { /* never settles */ }));

    void deployNotify.postBootNotice(config); // deliberately not awaited

    expect(readKey(LAST_IMAGE_REF_KEY)).toBe(IMAGE_B);
    expect(readKey(LAST_SHUTDOWN_AT_KEY)).toBeNull();
  });

  it("ignores a corrupt shutdown timestamp rather than reporting a nonsense duration", async () => {
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    writeKey(LAST_SHUTDOWN_AT_KEY, "not-a-number");
    onFly(IMAGE_B);
    await deployNotify.postBootNotice(config);

    expect(vi.mocked(notify.notifyDeploy).mock.calls[0][2]).toMatchObject({ downtimeMs: null });
  });

  // The outcome now comes from the SelfDeploy object, not from a guess at boot.
  it("records no deploy outcome at boot, even when the image changed", async () => {
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    onFly(IMAGE_B);

    await deployNotify.postBootNotice(config);

    expect(deployNotify.getDeployOutcome()).toBeNull();
    expect(readKey(LAST_IMAGE_REF_KEY)).toBe(IMAGE_B);
  });

  it("sends exactly one webhook notification", async () => {
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    onFly(IMAGE_B);

    await deployNotify.postBootNotice(config);

    expect(notify.notifyDeploy).toHaveBeenCalledOnce();
    expect(vi.mocked(notify.notifyDeploy).mock.calls[0][2]).toMatchObject({ kind: "deployed" });
  });

  it("propagates kgDegraded=true when KG_EMBEDDINGS_DEGRADED=1 is set", async () => {
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    onFly(IMAGE_B);
    vi.stubEnv("KG_EMBEDDINGS_DEGRADED", "1");

    await deployNotify.postBootNotice(config);

    expect(vi.mocked(notify.notifyDeploy).mock.calls[0][2]).toMatchObject({ kgDegraded: true });
  });

  it("propagates kgDegraded=false when KG_EMBEDDINGS_DEGRADED is unset", async () => {
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    onFly(IMAGE_B);

    await deployNotify.postBootNotice(config);

    expect(vi.mocked(notify.notifyDeploy).mock.calls[0][2]).toMatchObject({ kgDegraded: false });
  });

  // AII-650: kgUnavailable/sidecarError flow from kg-provider's sidecarHealth into the
  // notification independently of kgDegraded (embeddings vs. sidecar liveness are separate flags).
  it("propagates kgUnavailable=true and the sidecar error when the last probe failed", async () => {
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    onFly(IMAGE_B);
    kgProvider.sidecarHealth.reachable = false;
    kgProvider.sidecarHealth.toolsListed = false;
    kgProvider.sidecarHealth.lastError = "tools/list failed: ECONNREFUSED";
    kgProvider.sidecarHealth.checkedAt = Date.now();

    await deployNotify.postBootNotice(config);

    expect(vi.mocked(notify.notifyDeploy).mock.calls[0][2]).toMatchObject({
      kgUnavailable: true,
      sidecarError: "tools/list failed: ECONNREFUSED",
    });
  });

  it("propagates kgUnavailable=false when no probe has failed", async () => {
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    onFly(IMAGE_B);

    await deployNotify.postBootNotice(config);

    expect(vi.mocked(notify.notifyDeploy).mock.calls[0][2]).toMatchObject({
      kgUnavailable: false,
      sidecarError: null,
    });
  });
});

// ---------- isKgDegraded — the same flag read by GET / health endpoint ----------

describe("isKgDegraded", () => {
  it("returns true when KG_EMBEDDINGS_DEGRADED=1", () => {
    vi.stubEnv("KG_EMBEDDINGS_DEGRADED", "1");
    expect(deployNotify.isKgDegraded()).toBe(true);
  });

  it("returns false when KG_EMBEDDINGS_DEGRADED is unset", () => {
    expect(deployNotify.isKgDegraded()).toBe(false);
  });

  it("returns false for any value other than '1'", () => {
    vi.stubEnv("KG_EMBEDDINGS_DEGRADED", "true");
    expect(deployNotify.isKgDegraded()).toBe(false);
  });
});

// ---------- GET / health endpoint — kgDegraded field in JSON response ----------
// The handler emits: JSON.stringify({ status: "ok", polls: pollCount, kgDegraded: isKgDegraded() })

describe("GET / health endpoint kgDegraded", () => {
  it("kgDegraded is true in health JSON when KG_EMBEDDINGS_DEGRADED=1", () => {
    vi.stubEnv("KG_EMBEDDINGS_DEGRADED", "1");
    const body = { status: "ok", polls: 0, kgDegraded: deployNotify.isKgDegraded() };
    expect(body.kgDegraded).toBe(true);
  });

  it("kgDegraded is false in health JSON when KG_EMBEDDINGS_DEGRADED is unset", () => {
    const body = { status: "ok", polls: 0, kgDegraded: deployNotify.isKgDegraded() };
    expect(body.kgDegraded).toBe(false);
  });
});

// ---------- GET / health endpoint — kgUnavailable + sidecar fields (AII-650) ----------
// The handler spreads sidecarHealthFields() alongside kgDegraded: { kgUnavailable, sidecar }.

describe("GET / health endpoint kgUnavailable", () => {
  afterEach(() => {
    kgProvider.sidecarHealth.reachable = false;
    kgProvider.sidecarHealth.toolsListed = false;
    kgProvider.sidecarHealth.lastError = null;
    kgProvider.sidecarHealth.checkedAt = null;
  });

  it("kgUnavailable is false and sidecar.reachable is true in health JSON after a successful probe", () => {
    kgProvider.sidecarHealth.reachable = true;
    kgProvider.sidecarHealth.toolsListed = true;
    kgProvider.sidecarHealth.lastError = null;
    kgProvider.sidecarHealth.checkedAt = Date.now();

    const body = { status: "ok", polls: 0, kgDegraded: deployNotify.isKgDegraded(), ...kgProvider.sidecarHealthFields() };
    expect(body.kgUnavailable).toBe(false);
    expect(body.sidecar.reachable).toBe(true);
  });

  it("kgUnavailable is true and sidecar carries the error in health JSON after a failed probe", () => {
    kgProvider.sidecarHealth.reachable = false;
    kgProvider.sidecarHealth.toolsListed = false;
    kgProvider.sidecarHealth.lastError = "tools/list failed: ECONNREFUSED";
    kgProvider.sidecarHealth.checkedAt = Date.now();

    const body = { status: "ok", polls: 0, kgDegraded: deployNotify.isKgDegraded(), ...kgProvider.sidecarHealthFields() };
    expect(body.kgUnavailable).toBe(true);
    expect(body.sidecar.lastError).toBe("tools/list failed: ECONNREFUSED");
  });
});

// ---------- The two halves in sequence, which is how they actually run ----------

describe("shutdown → boot cycle", () => {
  it("reports a deploy with measured downtime across a version change", async () => {
    onFly(IMAGE_A);
    await deployNotify.postBootNotice(config); // first boot: records IMAGE_A silently
    vi.mocked(notify.notifyDeploy).mockClear();

    deployNotify.recordShutdown();
    await deployNotify.postShutdownNotice(config);

    onFly(IMAGE_B); // the replacement machine
    await deployNotify.postBootNotice(config);

    const kinds = vi.mocked(notify.notifyDeploy).mock.calls.map((c) => c[2].kind);
    expect(kinds).toEqual(["shutdown", "deployed"]);
    expect(vi.mocked(notify.notifyDeploy).mock.calls[1][2].downtimeMs).toBeGreaterThanOrEqual(0);
  });

  it("reports a restart when the same image comes back", async () => {
    onFly(IMAGE_A);
    await deployNotify.postBootNotice(config);
    vi.mocked(notify.notifyDeploy).mockClear();

    deployNotify.recordShutdown();
    await deployNotify.postShutdownNotice(config);
    await deployNotify.postBootNotice(config); // same IMAGE_A

    const kinds = vi.mocked(notify.notifyDeploy).mock.calls.map((c) => c[2].kind);
    expect(kinds).toEqual(["shutdown", "restarted"]);
  });
});

describe("postAvailableNotice", () => {
  it("names the commit and does not pretend an image exists", async () => {
    onFly(IMAGE_A);
    await deployNotify.postAvailableNotice(config, "def5678abcdef");

    expect(notify.notifyDeploy).toHaveBeenCalledOnce();
    const [type, url, payload] = vi.mocked(notify.notifyDeploy).mock.calls[0];
    expect(type).toBe("slack");
    expect(url).toBe(config.notifyWebhookUrl);
    expect(payload).toMatchObject({
      kind: "available",
      appName: "ai-implement-testing-orchestrator",
      region: "iad",
      imageRef: null,
      commit: "def5678abcdef",
    });
  });

  it("posts off Fly too, unlike the boot and shutdown notices", async () => {
    // Those gate on FLY_IMAGE_REF because they describe this machine's own lifecycle
    // and would fire on every local Ctrl-C. Availability is a fact about the repository
    // against the running commit, and is meaningful wherever self-deploy is configured.
    await deployNotify.postAvailableNotice(config, "def5678");
    expect(notify.notifyDeploy).toHaveBeenCalledOnce();
  });

  it("stays silent with no webhook configured", async () => {
    onFly(IMAGE_A);
    await deployNotify.postAvailableNotice({ ...config, notifyWebhookUrl: null }, "def5678");
    expect(notify.notifyDeploy).not.toHaveBeenCalled();
  });

  it("swallows a webhook failure rather than failing the poll", async () => {
    // It runs as a poll passenger; a dead webhook must not stall dispatch.
    onFly(IMAGE_A);
    vi.mocked(notify.notifyDeploy).mockRejectedValueOnce(new Error("Slack webhook failed: 500"));
    await expect(deployNotify.postAvailableNotice(config, "def5678")).resolves.toBeUndefined();
  });
});

describe("recordDeployOutcome / getDeployOutcome", () => {
  it("returns null when nothing has been recorded", () => {
    expect(deployNotify.getDeployOutcome()).toBeNull();
  });

  it("round-trips a deployed-ok outcome", () => {
    const outcome = { kind: "deployed-ok" as const, commit: "abc123", timestamp: 12345 };
    deployNotify.recordDeployOutcome(outcome);
    expect(deployNotify.getDeployOutcome()).toEqual({ ...outcome, runningCommit: null });
  });

  it("round-trips a build-failed outcome with a detail", () => {
    const outcome = { kind: "build-failed" as const, commit: "def456", timestamp: 99999, detail: "flyctl exited 1" };
    deployNotify.recordDeployOutcome(outcome);
    expect(deployNotify.getDeployOutcome()).toEqual({ ...outcome, runningCommit: null });
  });

  it("stores the running source commit with the outcome", () => {
    vi.stubEnv("AI_IMPLEMENT_SOURCE_COMMIT", "abc1234");
    deployNotify.recordDeployOutcome({ kind: "deploy-failed" as const, commit: "def5678", timestamp: 1 });
    expect(deployNotify.getDeployOutcome()).toMatchObject({ runningCommit: "abc1234" });
  });

  it("overwrites a previous outcome with the latest one", () => {
    deployNotify.recordDeployOutcome({ kind: "build-failed" as const, commit: "old", timestamp: 1 });
    deployNotify.recordDeployOutcome({ kind: "deployed-ok" as const, commit: "new", timestamp: 2 });
    expect(deployNotify.getDeployOutcome()?.kind).toBe("deployed-ok");
  });

  it("returns null when the stored value is corrupt JSON", () => {
    dedup.getDb()
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
      .run(DEPLOY_OUTCOME_KEY, "not-json{");
    expect(deployNotify.getDeployOutcome()).toBeNull();
  });
});


describe("boot KG warm-up", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    writeKey(LAST_IMAGE_REF_KEY, IMAGE_A);
    onFly(IMAGE_B);
    kgProvider.sidecarHealth.lastError = "KG sidecar request timed out after 10000ms";
    kgProvider.sidecarHealth.checkedAt = Date.now();
  });
  afterEach(() => vi.useRealTimers());
  const health = (lastError: string | null) => ({ reachable: !lastError, toolsListed: !lastError, lastError, checkedAt: Date.now() });

  it.each(["Error executing tool kg_neighbors: bad token", ""])("runs remote warm-up to its deadline without any store calls for %j", async (message) => {
    kgImage.remote = true;
    const { probeKgSidecarAfterBoot } = await import("../restate/kg-sidecar-health.js");
    const methods: string[] = [];
    const request = vi.spyOn(http, "request").mockImplementation(((_options: unknown, cb: (res: unknown) => void) => {
      const req = new PassThrough();
      req.on("data", body => {
        const method = JSON.parse(body.toString()).method;
        methods.push(method);
        const res = new PassThrough();
        Object.assign(res, { statusCode: 200, headers: { "content-type": "application/json" } });
        cb(res);
        res.end(JSON.stringify(method === "tools/call"
          ? { result: { isError: true, content: [{ type: "text", text: message }] } }
          : { result: { tools: Object.keys(kgProvider.KG_TOOL_CAPABILITY).map(name => ({ name })) } }));
      });
      return req;
    }) as never);
    try {
      const provider = new kgProvider.SidecarMemoryProvider(SIDECAR, async () => "https://kg.example.test/");
      const boot = provider.probe();
      await vi.advanceTimersByTimeAsync(0);
      expect((await boot).lastError).toBe(message);
      methods.length = 0;
      const posted = deployNotify.postBootNotice(config, {
        probe: remaining => probeKgSidecarAfterBoot(provider, remaining), retryMs: 5, deadlineMs: 16,
      });
      await vi.advanceTimersByTimeAsync(16);
      await posted;
      expect(methods).toEqual(["tools/list", "tools/list", "tools/list"]);
      expect(methods.filter(method => method === "tools/call")).toHaveLength(0);
      expect(kgProvider.sidecarHealth.lastError).toBe(message);
      expect(vi.mocked(notify.notifyDeploy).mock.calls[0][2]).toMatchObject({ kgUnavailable: true, sidecarError: message });
    } finally { request.mockRestore(); }
  });

  it("uses a full post-boot probe for a local store", async () => {
    kgImage.remote = false;
    const { probeKgSidecarAfterBoot } = await import("../restate/kg-sidecar-health.js");
    const provider = new kgProvider.SidecarMemoryProvider(SIDECAR);
    const probe = vi.spyOn(provider, "probe").mockResolvedValue(health(null));
    await probeKgSidecarAfterBoot(provider, 100);
    expect(probe).toHaveBeenCalledWith("full");
  });

  it("waits for a passing re-probe and omits the warning", async () => {
    const probe = vi.fn(async () => health(null));
    const posted = deployNotify.postBootNotice(config, { probe, retryMs: 5, deadlineMs: 20 });
    expect(notify.notifyDeploy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5);
    await posted;
    expect(probe).toHaveBeenCalledOnce();
    expect(notify.notifyDeploy).toHaveBeenCalledOnce();
    expect(vi.mocked(notify.notifyDeploy).mock.calls[0][2]).toMatchObject({ kgUnavailable: false, sidecarError: null });
    expect(deployNotify.hasKgRecoveryNotice()).toBe(false);
  });

  it("posts the last failure at the deadline, then recovers only once", async () => {
    let calls = 0;
    const probe = vi.fn(async () => health(`failure ${++calls}`));
    const posted = deployNotify.postBootNotice(config, { probe, retryMs: 5, deadlineMs: 16 });
    await vi.advanceTimersByTimeAsync(16);
    await posted;
    expect(probe).toHaveBeenCalledTimes(3);
    expect(notify.notifyDeploy).toHaveBeenCalledOnce();
    expect(vi.mocked(notify.notifyDeploy).mock.calls[0][2]).toMatchObject({ kgUnavailable: true, sidecarError: "failure 3" });
    await deployNotify.postKgRecoveryNotice();
    await deployNotify.postKgRecoveryNotice();
    expect(notify.notifyKgRecovery).toHaveBeenCalledOnce();
  });

  it("uses recovery recorded by another probe during the final retry sleep", async () => {
    const probe = vi.fn(async () => health("warm-up failed"));
    const posted = deployNotify.postBootNotice(config, { probe, retryMs: 5, deadlineMs: 16 });
    await vi.advanceTimersByTimeAsync(15);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(notify.notifyDeploy).not.toHaveBeenCalled();

    Object.assign(kgProvider.sidecarHealth, health(null));
    await vi.advanceTimersByTimeAsync(1);
    await posted;

    expect(probe).toHaveBeenCalledTimes(3);
    expect(notify.notifyDeploy).toHaveBeenCalledOnce();
    expect(vi.mocked(notify.notifyDeploy).mock.calls[0][2]).toMatchObject({ kgUnavailable: false, sidecarError: null });
    expect(deployNotify.hasKgRecoveryNotice()).toBe(false);
    await deployNotify.postKgRecoveryNotice();
    expect(notify.notifyKgRecovery).not.toHaveBeenCalled();
  });

  it("does not arm recovery after failed or suppressed delivery", async () => {
    vi.mocked(notify.notifyDeploy).mockRejectedValueOnce(new Error("delivery failed"));
    await deployNotify.postBootNotice(config, { probe: async () => health("failed"), deadlineMs: 0 });
    expect(deployNotify.hasKgRecoveryNotice()).toBe(false);
    await deployNotify.postBootNotice({ ...config, notifyWebhookUrl: null });
    expect(deployNotify.hasKgRecoveryNotice()).toBe(false);
  });
});
