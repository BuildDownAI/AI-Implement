import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { collectRunnerComments, fetchPlanningContextFromOrchestrator, postRunnerCycleSummary, postRunnerResult } from "../runner-result.js";
import type { ReferenceRepoResult } from "../reference-repos.js";
import type { FindingDisposition } from "../pipeline/finding-dispositions.js";
import { recordOpenRouterGenerations, recordTimedOutInvocation, resetJobAccounting } from "../pipeline/job-accounting.js";
import { sanitizeInvocationRecords, sanitizeProviderUse } from "../pipeline/types.js";
import { makeReviewFixResult } from "./helpers/builders.js";
import { fakeFetch, hangUntilAborted, type Reply } from "./helpers/fake-fetch.js";
import { testDir } from "./helpers/test-dir.js";

describe("collectRunnerComments", () => {
  it("sorts the dependency-install comment ahead of reviewer feedback and run autopsy/stats files", () => {
    const workspaceDir = testDir("comments");
    const commentsDir = join(workspaceDir, "ai-output", "comments");
    mkdirSync(commentsDir, { recursive: true });
    writeFileSync(join(commentsDir, "95-run-stats.md"), "stats");
    writeFileSync(join(commentsDir, "80-reviewer-feedback.md"), "feedback");
    writeFileSync(join(commentsDir, "90-run-autopsy.md"), "autopsy");
    writeFileSync(join(commentsDir, "70-dependency-install.md"), "install");

    const bodies = collectRunnerComments(workspaceDir).map((c) => c.body);
    expect(bodies).toEqual(["install", "feedback", "autopsy", "stats"]);
  });
});

describe("fetchPlanningContextFromOrchestrator", () => {
  it("GETs /runner/planning-context with the progress token and returns the context", async () => {
    const orchestrator = fakeFetch({
      "GET /runner/planning-context": { json: { planningContext: "## Planning Context\n\nUse the widget pattern." } },
    });

    const ctx = await fetchPlanningContextFromOrchestrator({
      callbackUrl: "https://orch.example.com/",
      progressToken: "ptok",
      fetchImpl: orchestrator.fetch,
    });

    expect(ctx).toBe("## Planning Context\n\nUse the widget pattern.");
    expect(orchestrator.calls[0]!.url.href).toBe("https://orch.example.com/runner/planning-context");
    expect(orchestrator.calls[0]!.headers.get("Authorization")).toBe("Bearer ptok");
  });

  it("returns empty string on a non-ok response (best-effort)", async () => {
    const orchestrator = fakeFetch({ "GET /runner/planning-context": { status: 401 } });
    const ctx = await fetchPlanningContextFromOrchestrator({
      callbackUrl: "https://orch.example.com",
      progressToken: "ptok",
      fetchImpl: orchestrator.fetch,
    });
    expect(ctx).toBe("");
  });

  it("returns empty string when the orchestrator is unreachable", async () => {
    const orchestrator = fakeFetch({
      "GET /runner/planning-context": () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const ctx = await fetchPlanningContextFromOrchestrator({
      callbackUrl: "https://orch.example.com",
      progressToken: "ptok",
      fetchImpl: orchestrator.fetch,
    });
    expect(ctx).toBe("");
  });
});

describe("postRunnerCycleSummary", () => {
  it("retries a transient response with the identical authenticated payload", async () => {
    const orchestrator = fakeFetch({ "POST /runner/cycle-summary": [{ status: 503 }, { status: 200 }] });
    const summary = { id: "feedback-loop.1", completedAt: 123 } as Parameters<typeof postRunnerCycleSummary>[0]["summary"];
    expect(await postRunnerCycleSummary({ callbackUrl: "https://cb/", progressToken: "pilot-progress", summary, fetchImpl: orchestrator.fetch })).toBe(true);
    expect(orchestrator.calls).toHaveLength(2);
    expect(orchestrator.calls[0]!.url.href).toBe("https://cb/runner/cycle-summary");
    expect(orchestrator.calls[0]!.headers.get("Authorization")).toBe("Bearer pilot-progress");
    expect(orchestrator.calls[0]!.body).toBe(orchestrator.calls[1]!.body);
  });
});

// The orchestrator's result endpoint: one reply for every request, or a list served in order.
function resultEndpoint(reply: Reply | Reply[] = {}) {
  return fakeFetch({ "POST /runner/result": reply });
}

function sentBody(endpoint: ReturnType<typeof resultEndpoint>) {
  return JSON.parse(endpoint.calls[0]!.body);
}

describe("postRunnerResult", () => {
  // The step reads ai-output/comments from its workspace, so each test gets an empty one.
  let workspaceDir: string;

  beforeEach(() => {
    vi.stubEnv("RUN_TOKEN", "run-token");
    workspaceDir = testDir("runner-result");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    // vi.spyOn returns the existing spy when a method is already mocked, so an
    // unrestored console spy carries the previous test's calls into the next one.
    vi.restoreAllMocks();
  });

  it.each([true, false])("includes timeout ids only when non-empty (%s)", async (nonempty) => {
    resetJobAccounting();
    try {
      if (nonempty) recordTimedOutInvocation("inv-timeout");
      const endpoint = resultEndpoint();
      await postRunnerResult({ workspaceDir, phase: "implementation", outcome: "success", callbackUrl: "https://cb", fetchImpl: endpoint.fetch });
      if (nonempty) expect(sentBody(endpoint).timedOutInvocations).toEqual(["inv-timeout"]);
      else expect(sentBody(endpoint)).not.toHaveProperty("timedOutInvocations");
    } finally { resetJobAccounting(); }
  });

  // Task 4: the runner now always reports an outcome — the caller (run-autonomous.ts)
  // is solely responsible for deciding success vs. coded failure. postRunnerResult
  // itself must never silently skip the callback on this shape of input anymore.
  it("sends the callback even when an implementation success has no prUrl", async () => {
    const endpoint = resultEndpoint();

    await postRunnerResult({
      workspaceDir,
      phase: "implementation",
      outcome: "success",
      callbackUrl: "https://cb",
      fetchImpl: endpoint.fetch,
    });

    expect(endpoint.calls).toHaveLength(1);
  });

  describe("invocationsDropped", () => {
    const rec = (i: number) => ({
      attribution: {
        version: 1, invocationId: `inv-${i}`, stage: "implementation", snapshotId: "snap-1", agent: "codex", provider: "openai",
        model: "m", profileId: "p", authMode: "openai-api-key", limit: null, outcome: "success", usage: null,
      },
      attempts: 1,
    });
    const post = async (invocations: unknown[]) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const endpoint = resultEndpoint();
      await postRunnerResult({
        workspaceDir, phase: "implementation", outcome: "success", callbackUrl: "https://cb",
        invocations: invocations as never, fetchImpl: endpoint.fetch,
      });
      return sentBody(endpoint);
    };

    it("reports the records past the 200 cap", async () => {
      const body = await post(Array.from({ length: 250 }, (_, i) => rec(i)));
      expect(body.invocations).toHaveLength(200);
      expect(body.invocationsDropped).toBe(50);
    });

    it("reports malformed records", async () => {
      const body = await post([...Array.from({ length: 5 }, (_, i) => rec(i)), ...Array.from({ length: 3 }, () => ({ bad: true }))]);
      expect(body.invocations).toHaveLength(5);
      expect(body.invocationsDropped).toBe(3);
    });

    it("leaves the key out when nothing was dropped", async () => {
      const body = await post(Array.from({ length: 5 }, (_, i) => rec(i)));
      expect(body.invocations).toHaveLength(5);
      expect("invocationsDropped" in body).toBe(false);
    });
  });

  it("logs the phase and outcome when the post succeeds", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const endpoint = resultEndpoint();

    await postRunnerResult({
      workspaceDir,
      phase: "implementation",
      outcome: "success",
      prUrl: "https://github.com/o/r/pull/1",
      callbackUrl: "https://cb",
      fetchImpl: endpoint.fetch,
    });

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining("POST ok phase=implementation outcome=success"),
    );
  });

  it("includes referenceRepoResults in body when non-empty", async () => {
    const endpoint = resultEndpoint();
    const referenceRepoResults: ReferenceRepoResult[] = [
      { repo: "https://github.com/a/b", path: "refs/b", ref: undefined, arrived: false, cause: "ref-not-found" },
    ];

    await postRunnerResult({
      workspaceDir,
      phase: "implementation",
      outcome: "success",
      prUrl: "https://github.com/o/r/pull/1",
      callbackUrl: "https://cb",
      referenceRepoResults,
      fetchImpl: endpoint.fetch,
    });

    expect(sentBody(endpoint).referenceRepoResults).toEqual(referenceRepoResults);
  });

  it("omits referenceRepoResults from body when array is empty", async () => {
    const endpoint = resultEndpoint();

    await postRunnerResult({
      workspaceDir,
      phase: "implementation",
      outcome: "success",
      prUrl: "https://github.com/o/r/pull/1",
      callbackUrl: "https://cb",
      referenceRepoResults: [],
      fetchImpl: endpoint.fetch,
    });

    expect(sentBody(endpoint)).not.toHaveProperty("referenceRepoResults");
  });

  it("omits referenceRepoResults from body when not provided", async () => {
    const endpoint = resultEndpoint();

    await postRunnerResult({
      workspaceDir,
      phase: "implementation",
      outcome: "success",
      prUrl: "https://github.com/o/r/pull/1",
      callbackUrl: "https://cb",
      fetchImpl: endpoint.fetch,
    });

    expect(sentBody(endpoint)).not.toHaveProperty("referenceRepoResults");
  });

  it("includes findingDispositions in body when non-empty", async () => {
    const endpoint = resultEndpoint();
    const findingDispositions: FindingDisposition[] = [
      { findingKey: "a".repeat(64), disposition: "fixed", reason: "addressed it" },
    ];

    await postRunnerResult({
      workspaceDir,
      phase: "implementation",
      outcome: "success",
      prUrl: "https://github.com/o/r/pull/1",
      callbackUrl: "https://cb",
      internalFindings: [{ source: "ai-implement-internal", severity: "blocking", body: "Fix validation" }],
      findingDispositions,
      fetchImpl: endpoint.fetch,
    });

    expect(sentBody(endpoint).internalFindings).toEqual([{ source: "ai-implement-internal", severity: "blocking", body: "Fix validation" }]);
    expect(sentBody(endpoint).findingDispositions).toEqual(findingDispositions);
  });

  it("serializes externalReviewPending only when provided", async () => {
    const endpoint = resultEndpoint();
    const base = {
      workspaceDir,
      phase: "implementation" as const,
      outcome: "failure" as const,
      callbackUrl: "https://cb",
      fetchImpl: endpoint.fetch,
    };
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    await postRunnerResult({ ...base, externalReviewPending: { headSha } });
    await postRunnerResult(base);
    const [withField, without] = endpoint.calls.map((c) => JSON.parse(c.body));
    expect(withField.externalReviewPending).toEqual({ headSha });
    expect(without).not.toHaveProperty("externalReviewPending");
  });

  it("omits findingDispositions from body when array is empty", async () => {
    const endpoint = resultEndpoint();

    await postRunnerResult({
      workspaceDir,
      phase: "implementation",
      outcome: "success",
      prUrl: "https://github.com/o/r/pull/1",
      callbackUrl: "https://cb",
      findingDispositions: [],
      fetchImpl: endpoint.fetch,
    });

    expect(sentBody(endpoint)).not.toHaveProperty("findingDispositions");
  });

  it("omits findingDispositions from body when not provided", async () => {
    const endpoint = resultEndpoint();

    await postRunnerResult({
      workspaceDir,
      phase: "implementation",
      outcome: "success",
      prUrl: "https://github.com/o/r/pull/1",
      callbackUrl: "https://cb",
      fetchImpl: endpoint.fetch,
    });

    expect(sentBody(endpoint)).not.toHaveProperty("findingDispositions");
  });

  it("includes guardVerdict and partTable in body when present (AII-632)", async () => {
    const endpoint = resultEndpoint();

    await postRunnerResult({
      workspaceDir,
      phase: "kg-refresh",
      outcome: "success",
      guardVerdict: "clean",
      partTable: [{ part: "comment.nt", prev: "9995", new: "9995" }],
      callbackUrl: "https://cb",
      fetchImpl: endpoint.fetch,
    });

    const body = sentBody(endpoint);
    expect(body.guardVerdict).toBe("clean");
    expect(body.partTable).toEqual([{ part: "comment.nt", prev: "9995", new: "9995" }]);
  });

  it("omits guardVerdict and partTable from body when not provided", async () => {
    const endpoint = resultEndpoint();

    await postRunnerResult({
      workspaceDir,
      phase: "kg-refresh",
      outcome: "success",
      callbackUrl: "https://cb",
      fetchImpl: endpoint.fetch,
    });

    const body = sentBody(endpoint);
    expect(body).not.toHaveProperty("guardVerdict");
    expect(body).not.toHaveProperty("partTable");
  });

  it("includes reviewFix in body when present (AII-777)", async () => {
    const endpoint = resultEndpoint();
    const reviewFix = makeReviewFixResult();

    await postRunnerResult({
      workspaceDir,
      phase: "gap-analysis",
      outcome: "success",
      prUrl: "https://github.com/o/r/pull/1",
      callbackUrl: "https://cb",
      reviewFix,
      fetchImpl: endpoint.fetch,
    });

    expect(sentBody(endpoint).reviewFix).toEqual(reviewFix);
  });

  describe("missing callback inputs (AII-1273)", () => {
    const base = () => ({ workspaceDir, phase: "gap-analysis", outcome: "success" } as const);

    it("warns once naming the callback URL when reviewFix is set and no URL is available", async () => {
      vi.stubEnv("RUNNER_CALLBACK_URL", "");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const unrouted = fakeFetch({});
      await postRunnerResult({ ...base(), reviewFix: makeReviewFixResult(), fetchImpl: unrouted.fetch });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("callback URL");
      expect(String(warn.mock.calls[0][0])).not.toContain("RUN_TOKEN");
      expect(unrouted.calls).toEqual([]);
    });

    it("warns once naming RUN_TOKEN when the token is missing", async () => {
      vi.stubEnv("RUN_TOKEN", "");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const unrouted = fakeFetch({});
      await postRunnerResult({ ...base(), reviewFix: makeReviewFixResult(), callbackUrl: "https://cb", fetchImpl: unrouted.fetch });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("RUN_TOKEN");
      expect(unrouted.calls).toEqual([]);
    });

    it("stays silent without reviewFix", async () => {
      vi.stubEnv("RUNNER_CALLBACK_URL", "");
      vi.stubEnv("RUN_TOKEN", "");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const unrouted = fakeFetch({});
      await postRunnerResult({ ...base(), fetchImpl: unrouted.fetch });
      expect(warn).not.toHaveBeenCalled();
      expect(unrouted.calls).toEqual([]);
    });
  });

  it("omits reviewFix from body when not provided", async () => {
    const endpoint = resultEndpoint();

    await postRunnerResult({
      workspaceDir,
      phase: "implementation",
      outcome: "success",
      prUrl: "https://github.com/o/r/pull/1",
      callbackUrl: "https://cb",
      fetchImpl: endpoint.fetch,
    });

    expect(sentBody(endpoint)).not.toHaveProperty("reviewFix");
  });

  describe("result delivery without reviewFix", () => {
    const base = () => ({ workspaceDir, phase: "implementation", outcome: "success", callbackUrl: "https://cb" } as const);

    it.each(["planning", "implementation", "kg-refresh"] as const)("retries transport, 429 and 503 then stops at the first 2xx for %s", async (phase) => {
      const secret = "secret-response-and-transport-message";
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const sleepImpl = vi.fn(async (_ms: number) => {});
      const endpoint = resultEndpoint((call) => {
        const index = endpoint.calls.indexOf(call);
        if (index === 0) throw new Error(secret);
        return { status: [0, 429, 503, 201][index] ?? 400, text: secret };
      });
      const invocations = [{
        attribution: {
          version: 1 as const, invocationId: "inv-1", stage: "implementation" as const, snapshotId: "snap-1",
          agent: "codex" as const, provider: "openai" as const, model: "m", profileId: "p",
          authMode: "openai-api-key" as const, limit: null, outcome: "success" as const,
          usage: { availability: "complete" as const, tokensIn: 10, tokensOut: 5, costUsd: 0.01, costStatus: "reported" as const },
        }, attempts: 1, cacheReadTokens: null, cacheCreationTokens: null,
        details: { kind: "implement", turns: 2, durationMs: 15, requestUsage: [[10, 0, 0, 5]] as Array<[number, number, number, number]> },
      }];
      await postRunnerResult({ ...base(), phase, invocations, fetchImpl: endpoint.fetch, sleepImpl });
      expect(endpoint.calls).toHaveLength(4);
      expect(new Set(endpoint.calls.map((call) => call.body)).size).toBe(1);
      expect(sentBody(endpoint).invocations).toEqual(invocations);
      expect(sleepImpl).toHaveBeenCalledTimes(3);
      expect(error.mock.calls.map(([line]) => line)).toEqual([
        expect.stringContaining("attempt 1 status=transport_error"),
        expect.stringContaining("attempt 2 status=429"),
        expect.stringContaining("attempt 3 status=503"),
      ]);
      expect(JSON.stringify(error.mock.calls)).not.toContain(secret);
      expect(JSON.stringify(error.mock.calls)).not.toContain(process.env.RUN_TOKEN);
    });

    it.each([400, 401, 409])("stops immediately on HTTP %s", async (status) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const sleepImpl = vi.fn(async () => {});
      const endpoint = resultEndpoint({ status });
      await postRunnerResult({ ...base(), fetchImpl: endpoint.fetch, sleepImpl });
      expect(endpoint.calls).toHaveLength(1);
      expect(sleepImpl).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining("POST ok"));
    });

    it.each([429, 503, 400, 401, 409])("handles HTTP %s without waiting for a stalled body or its cancellation", async (status) => {
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const response = new Response(new ReadableStream({ cancel }), { status });
      const readBody = vi.spyOn(response, "text");
      const fetchImpl = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(response)
        .mockResolvedValue(new Response(null, { status: 201 }));
      const sleepImpl = vi.fn(async () => {});

      await postRunnerResult({ ...base(), fetchImpl, sleepImpl });

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(readBody).not.toHaveBeenCalled();
      const retryable = status === 429 || status === 503;
      expect(fetchImpl).toHaveBeenCalledTimes(retryable ? 2 : 1);
      expect(sleepImpl).toHaveBeenCalledTimes(retryable ? 1 : 0);
    });

    it("preserves terminal status handling when body cancellation rejects", async () => {
      const cancel = vi.fn(async () => { throw new Error("secret cancellation error"); });
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(new ReadableStream({ cancel }), { status: 401 }),
      );
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const sleepImpl = vi.fn(async () => {});

      await postRunnerResult({ ...base(), fetchImpl, sleepImpl });

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(sleepImpl).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.stringContaining("HTTP 401"));
      expect(JSON.stringify(error.mock.calls)).not.toContain("secret cancellation error");
    });

    it.each([undefined, 100_000_000])("stops after eight attempts with deadline %s", async (deadlineAt) => {
      const endpoint = resultEndpoint({ status: 503 });
      const sleepImpl = vi.fn(async () => {});
      await postRunnerResult({ ...base(), deadlineAt, now: () => 0, fetchImpl: endpoint.fetch, sleepImpl });
      expect(endpoint.calls).toHaveLength(8);
      expect(sleepImpl).toHaveBeenCalledTimes(7);
    });

    it("clips backoff to deadline plus grace and sends no request at the boundary", async () => {
      const deadlineAt = 1_000_000;
      let now = deadlineAt + 15 * 60_000 - 10;
      const endpoint = resultEndpoint({ status: 503 });
      const sleepImpl = vi.fn(async (ms: number) => { now += ms; });
      await postRunnerResult({ ...base(), deadlineAt, now: () => now, fetchImpl: endpoint.fetch, sleepImpl });
      expect(endpoint.calls).toHaveLength(1);
      expect(sleepImpl).toHaveBeenCalledExactlyOnceWith(10);
    });

    it("makes no attempt when deadline plus grace has already expired", async () => {
      const endpoint = resultEndpoint();
      await postRunnerResult({ ...base(), deadlineAt: 0, now: () => 15 * 60_000, fetchImpl: endpoint.fetch });
      expect(endpoint.calls).toHaveLength(0);
    });
  });

  describe("pilot bounded retry/backoff (AII-794)", () => {
    it("retries a lost ACK and resends a byte-identical canonical body until it succeeds", async () => {
      const sleepCalls: number[] = [];
      const endpoint = resultEndpoint([{ status: 503, text: "unavailable" }, { status: 503, text: "unavailable" }, {}]);

      await postRunnerResult({
        workspaceDir,
        phase: "gap-analysis",
        outcome: "success",
        prUrl: "https://github.com/acme/widgets/pull/42",
        callbackUrl: "https://cb",
        reviewFix: makeReviewFixResult(),
        fetchImpl: endpoint.fetch,
        sleepImpl: async (ms) => { sleepCalls.push(ms); },
      });

      expect(endpoint.calls).toHaveLength(3);
      expect(new Set(endpoint.calls.map((call) => call.body)).size).toBe(1);
      expect(sleepCalls).toHaveLength(2);
    });

    it("stops immediately on a terminal 409 conflict response without retrying", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const endpoint = resultEndpoint({ status: 409, text: '{"error":"conflict"}' });

      await postRunnerResult({
        workspaceDir,
        phase: "gap-analysis",
        outcome: "success",
        callbackUrl: "https://cb",
        reviewFix: makeReviewFixResult(),
        fetchImpl: endpoint.fetch,
        sleepImpl: async () => {},
      });

      expect(endpoint.calls).toHaveLength(1);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("HTTP 409"));
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("terminal, not retrying"));
    });

    it("stops immediately on a terminal 410 stale response without retrying", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const endpoint = resultEndpoint({ status: 410, text: '{"error":"stale"}' });

      await postRunnerResult({
        workspaceDir,
        phase: "gap-analysis",
        outcome: "failure",
        callbackUrl: "https://cb",
        reviewFix: makeReviewFixResult(),
        fetchImpl: endpoint.fetch,
        sleepImpl: async () => {},
      });

      expect(endpoint.calls).toHaveLength(1);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("terminal, not retrying"));
    });

    it("gives up once the stored deadline plus delivery grace elapses, logging an explicit no-result outcome", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const endpoint = resultEndpoint({ status: 503, text: "unavailable" });
      let virtualNow = 1_000_000;
      const reviewFix = makeReviewFixResult({ deadlineAt: virtualNow });

      await postRunnerResult({
        workspaceDir,
        phase: "gap-analysis",
        outcome: "failure",
        callbackUrl: "https://cb",
        reviewFix,
        fetchImpl: endpoint.fetch,
        now: () => virtualNow,
        // Jumps 20 minutes per backoff wait — past the 15-minute delivery grace after one attempt.
        sleepImpl: async () => { virtualNow += 20 * 60_000; },
      });

      expect(endpoint.calls).toHaveLength(1);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("POST no-result"));
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("deadline exceeded"));
    });

    it("aborts a pending fetch at the per-attempt transport timeout instead of leaving it in flight (AII-794)", async () => {
      const endpoint = resultEndpoint(hangUntilAborted);

      await postRunnerResult({
        workspaceDir,
        phase: "gap-analysis",
        outcome: "success",
        callbackUrl: "https://cb",
        reviewFix: makeReviewFixResult(),
        fetchImpl: endpoint.fetch,
        transportTimeoutMs: 10,
        sleepImpl: async () => {},
      });

      // Every attempt that timed out must have actually aborted the in-flight request — not
      // merely stopped awaiting it — so a later retry never races a still-running earlier one.
      expect(endpoint.calls.every((call) => call.signal?.aborted)).toBe(true);
      expect(endpoint.calls.length).toBeGreaterThan(1);
    });

    it("never logs raw response text or a thrown error's message — only a normalized reason (AII-794)", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const secret = "Bearer sk-super-secret-token-should-never-be-logged";
      // First attempt: the credential-shaped string arrives via the response body.
      // Every later attempt: it arrives via a thrown error's message instead.
      const endpoint = resultEndpoint((call) => {
        if (endpoint.calls.indexOf(call) === 0) return { status: 503, text: secret };
        throw new Error(`upstream said: ${secret}`);
      });

      await postRunnerResult({
        workspaceDir,
        phase: "gap-analysis",
        outcome: "failure",
        callbackUrl: "https://cb",
        reviewFix: makeReviewFixResult(),
        fetchImpl: endpoint.fetch,
        sleepImpl: async () => {},
      });

      expect(endpoint.calls.length).toBeGreaterThan(1);
      for (const args of errSpy.mock.calls) {
        for (const arg of args) {
          if (typeof arg === "string") expect(arg).not.toContain(secret);
        }
      }
    });

    it("bounds retries by attempt count even when the deadline is far in the future", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const endpoint = resultEndpoint({ status: 503, text: "unavailable" });

      await postRunnerResult({
        workspaceDir,
        phase: "gap-analysis",
        outcome: "failure",
        callbackUrl: "https://cb",
        reviewFix: makeReviewFixResult({ deadlineAt: Date.now() + 24 * 60 * 60_000 }),
        fetchImpl: endpoint.fetch,
        sleepImpl: async () => {},
      });

      expect(endpoint.calls.length).toBeGreaterThan(1);
      expect(endpoint.calls.length).toBeLessThanOrEqual(8);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("POST no-result"));
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("retry attempts exhausted"));
    });
  });

  it("logs the status and does not claim success when the post is refused", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const endpoint = resultEndpoint({ status: 409, text: '{"error":"already_consumed"}' });

    await postRunnerResult({
      workspaceDir,
      phase: "implementation",
      outcome: "success",
      prUrl: "https://github.com/o/r/pull/1",
      callbackUrl: "https://cb",
      fetchImpl: endpoint.fetch,
    });

    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("POST failed HTTP 409"));
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining("POST ok"));
  });
});

describe("postRunnerResult attribution", () => {
  beforeEach(() => { vi.stubEnv("RUN_TOKEN", "run-token"); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  const attr = {
    version: 1 as const, invocationId: "inv-1", stage: "review" as const, snapshotId: "snap-1",
    agent: "claude" as const, provider: "anthropic" as const, model: "claude-synthetic", profileId: "p1",
    authMode: "anthropic-api-key" as const, limit: null, outcome: "success" as const, usage: null,
  };
  const send = async (attribution: unknown) => {
    const endpoint = resultEndpoint();
    await postRunnerResult({
      workspaceDir: testDir("runner-result"), phase: "implementation", outcome: "success", callbackUrl: "https://cb",
      fetchImpl: endpoint.fetch, attribution: attribution as never,
    });
    return sentBody(endpoint) as Record<string, unknown>;
  };

  it("omits attribution for legacy bodies", async () => {
    expect(await send(undefined)).not.toHaveProperty("attribution");
  });

  it("preserves valid attribution with null usage", async () => {
    const body = await send(attr);
    expect((body.attribution as { usage: unknown }).usage).toBeNull();
    expect((body.attribution as { stage: string }).stage).toBe("review");
  });

  it("carries attribution on capped and failed outcomes, with the actual limit", async () => {
    for (const [outcome, failureCode, limit] of [
      ["failure", "MAX_TURNS_EXHAUSTED", { kind: "max_turns", value: 50 }],
      ["failure", "INVOCATION_TIMEOUT", { kind: "timeout_ms", value: 60000 }],
    ] as const) {
      const endpoint = resultEndpoint();
      await postRunnerResult({
        workspaceDir: testDir("runner-result"), phase: "implementation", outcome, failureCode, failureReason: "x", callbackUrl: "https://cb",
        fetchImpl: endpoint.fetch, attribution: { ...attr, outcome: "error", limit } as never,
      });
      const body = sentBody(endpoint) as { attribution: { limit: unknown; outcome: string } };
      expect(body.attribution.limit).toEqual(limit);
      expect(body.attribution.outcome).toBe("error");
      expect(JSON.stringify(body)).not.toContain("numTurns");
    }
  });

  it("drops credential-bearing attribution before it is serialized but still delivers the result", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const body = await send({ ...attr, authorization: "Bearer sk-SYNTHETICSECRET123456" });
    expect(body).not.toHaveProperty("attribution");
    expect(JSON.stringify(body)).not.toContain("SYNTHETICSECRET");
    expect(body.outcome).toBe("success");
  });
});

describe("postRunnerResult openrouterGenerations", () => {
  beforeEach(() => { vi.stubEnv("RUN_TOKEN", "run-token"); resetJobAccounting(); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); resetJobAccounting(); });

  const post = async () => {
    const endpoint = resultEndpoint();
    await postRunnerResult({ workspaceDir: testDir("runner-result"), phase: "implementation", outcome: "success", callbackUrl: "https://cb", fetchImpl: endpoint.fetch });
    return sentBody(endpoint) as Record<string, unknown>;
  };

  it("carries the collector's sanitized ordered entries", async () => {
    recordOpenRouterGenerations({ invocationId: "impl-1", generationIds: ["gen-a", "gen-b"] });
    recordOpenRouterGenerations({ invocationId: "review-1", generationIds: ["gen-c"] });
    const body = await post();
    expect(body.openrouterGenerations).toEqual([
      { invocationId: "impl-1", generationIds: ["gen-a", "gen-b"] },
      { invocationId: "review-1", generationIds: ["gen-c"] },
    ]);
  });

  it("omits the key when the collector holds nothing", async () => {
    const body = await post();
    expect(body).not.toHaveProperty("openrouterGenerations");
  });

  it("drops malformed entries rather than failing the callback", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    recordOpenRouterGenerations({ invocationId: "impl-1", generationIds: ["gen-a"] });
    // A malformed id is rejected whole; the valid entry still ships.
    recordOpenRouterGenerations({ invocationId: "bad", generationIds: ["not-a-generation"] });
    const body = await post();
    expect(body.openrouterGenerations).toEqual([{ invocationId: "impl-1", generationIds: ["gen-a"] }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("invalid OpenRouter generation"));
  });
});

describe("sanitizeInvocationRecords details", () => {
  const attribution = {
    version: 1 as const, invocationId: "inv-1", stage: "implementation" as const, snapshotId: "snap-1",
    agent: "claude" as const, provider: "anthropic" as const, model: "claude-x", profileId: "p",
    authMode: "anthropic-api-key" as const, limit: null, outcome: "success" as const, usage: null,
  };
  const record = (over: Record<string, unknown> = {}) => ({
    attribution, cacheReadTokens: 1, cacheCreationTokens: 2, attempts: 1, ...over,
  });
  const sanitizeOne = (entry: Record<string, unknown>) => {
    const result = sanitizeInvocationRecords([entry]);
    expect(result.dropped).toBe(0);
    expect(result.valid).toHaveLength(1);
    return result.valid[0]!;
  };

  it("never adds details, and drops a details value that is not an object", () => {
    for (const entry of [
      record(),
      record({ details: null }),
      record({ details: ["kind", "review"] }),
      record({ details: "details" }),
      record({ details: 7 }),
    ]) {
      const output = sanitizeOne(entry);
      expect(Object.keys(output)).toEqual(["attribution", "cacheReadTokens", "cacheCreationTokens", "attempts"]);
      expect(output).toEqual({ attribution, cacheReadTokens: 1, cacheCreationTokens: 2, attempts: 1 });
    }
  });

  it("projects exactly the four inner keys and ignores an unknown inner key", () => {
    const output = sanitizeOne(record({
      details: { kind: "in-loop-review", turns: 3, durationMs: 1000, requestUsage: [[100, 20, 5, 10]], extra: "ignored" },
    }));
    expect(Object.keys(output.details!)).toEqual(["kind", "turns", "durationMs", "requestUsage"]);
    expect(output.details).toEqual({
      kind: "in-loop-review", turns: 3, durationMs: 1000, requestUsage: [[100, 20, 5, 10]],
    });
  });

  it("nulls a bad inner value alone, keeping the record and the other values", () => {
    const allBad = sanitizeOne(record({
      details: { kind: "sk-abcdefghijklmnop", turns: -1, durationMs: 1.5, requestUsage: [[1, 2, 3]], other: true },
    }));
    expect(allBad.details).toEqual({ kind: null, turns: null, durationMs: null, requestUsage: null });
    expect([allBad.cacheReadTokens, allBad.cacheCreationTokens, allBad.attempts]).toEqual([1, 2, 1]);

    const oneBad = sanitizeOne(record({
      details: { kind: "review", turns: -1, durationMs: 5, requestUsage: [[1, 0, 0, 2]] },
    }));
    expect(oneBad.details).toEqual({ kind: "review", turns: null, durationMs: 5, requestUsage: [[1, 0, 0, 2]] });

    for (const turns of [Number.MAX_SAFE_INTEGER + 1, 2.5, -0.5]) {
      expect(sanitizeOne(record({ details: { turns } })).details!.turns).toBeNull();
    }
    expect(sanitizeOne(record({ details: { kind: 42 } })).details!.kind).toBeNull();
  });

  it("keeps zero values, empty and 2000-row request lists, and bounds the rest", () => {
    const zeros = sanitizeOne(record({
      details: { kind: null, turns: 0, durationMs: 0, requestUsage: [[0, 0, 0, 0]] },
    }));
    expect(zeros.details).toEqual({ kind: null, turns: 0, durationMs: 0, requestUsage: [[0, 0, 0, 0]] });

    const empty = sanitizeOne(record({ details: { requestUsage: [] } }));
    expect(empty.details).toEqual({ kind: null, turns: null, durationMs: null, requestUsage: [] });

    const ordered = [[500, 200, 50, 80], [10, 0, 0, 5]];
    expect(sanitizeOne(record({ details: { requestUsage: ordered } })).details!.requestUsage).toEqual(ordered);

    const full = Array.from({ length: 2000 }, (_, i) => [i, i + 1, i + 2, i + 3]);
    expect(sanitizeOne(record({ details: { requestUsage: full } })).details!.requestUsage).toEqual(full);

    for (const requestUsage of [
      Array.from({ length: 2001 }, () => [1, 2, 3, 4]),
      [[1, 2, 3]],
      [[1, 2, 3, -1]],
      [[1.5, 2, 3, 4]],
      [[Number.MAX_SAFE_INTEGER + 1, 0, 0, 0]],
      [[1, 0, 0, 2], [1, 2, 3]],
    ]) {
      const output = sanitizeOne(record({ details: { kind: "review", requestUsage } }));
      expect(output.details).toEqual({ kind: "review", turns: null, durationMs: null, requestUsage: null });
    }
  });

  it("drops a record with an unknown outer key, as before", () => {
    const result = sanitizeInvocationRecords([record({ extra: true })]);
    expect(result).toEqual({ valid: [], dropped: 1 });
  });
});

describe("sanitizeInvocationRecords providerUse", () => {
  const attribution = {
    version: 1 as const, invocationId: "inv-1", stage: "implementation" as const, snapshotId: "snap-1",
    agent: "claude" as const, provider: "openrouter" as const, model: "claude-x", profileId: "p",
    authMode: "openrouter-api-key" as const, limit: null, outcome: "success" as const, usage: null,
  };
  const record = (details: Record<string, unknown>) => ({
    attribution, cacheReadTokens: 3, cacheCreationTokens: 4, attempts: 2, details,
  });
  const sanitizeOne = (entry: Record<string, unknown>) => {
    const result = sanitizeInvocationRecords([entry]);
    expect(result.dropped).toBe(0);
    expect(result.valid).toHaveLength(1);
    return result.valid[0]!;
  };
  const providerRow = (index = 0) => ({
    provider: "Wafer", status: 200, error: null, recovered: false, calls: 1, generationId: null,
    tokensIn: 10 + index, tokensOut: 2, costUsd: 0.01, generationMs: 5,
  });
  const baseDetails = { kind: "in-loop-review", turns: 3, durationMs: 1000, requestUsage: [[100, 20, 5, 10]] };

  it("accepts 50 valid rows and preserves the rest of the record", () => {
    const rows = Array.from({ length: 50 }, (_, index) => providerRow(index));
    expect(sanitizeProviderUse(rows)).toEqual(rows);

    const output = sanitizeOne(record({ ...baseDetails, providerUse: rows }));

    expect(output.details).toEqual({ ...baseDetails, providerUse: rows });
    expect([output.cacheReadTokens, output.cacheCreationTokens, output.attempts]).toEqual([3, 4, 2]);
  });

  it("drops only an oversized providerUse list, keeping the other details", () => {
    const output = sanitizeOne(record({
      ...baseDetails,
      providerUse: Array.from({ length: 51 }, (_, index) => providerRow(index)),
    }));
    expect(output.details).toEqual(baseDetails);
  });

  it.each([
    ["a non-array value", "rows"],
    ["an unknown key", [{ ...providerRow(), extra: true }]],
    ["an oversized provider name", [{ ...providerRow(), provider: "p".repeat(65) }]],
    ["an oversized error", [{ ...providerRow(), error: "e".repeat(201) }]],
    ["a negative status", [{ ...providerRow(), status: -1 }]],
    ["a non-integer status", [{ ...providerRow(), status: 200.5 }]],
    ["zero calls", [{ ...providerRow(), calls: 0 }]],
    ["a non-boolean recovered", [{ ...providerRow(), recovered: "yes" }]],
    ["a non-string generation id", [{ ...providerRow(), generationId: 5 }]],
    ["a negative token count", [{ ...providerRow(), tokensIn: -1 }]],
    ["a fractional token count", [{ ...providerRow(), tokensIn: 10.5 }]],
    ["a negative cost", [{ ...providerRow(), costUsd: -0.01 }]],
    ["an infinite duration", [{ ...providerRow(), generationMs: Number.POSITIVE_INFINITY }]],
  ])("drops only a malformed providerUse with %s", (_label, providerUse) => {
    const output = sanitizeOne(record({ ...baseDetails, providerUse }));
    expect(output.details).toEqual(baseDetails);
    expect(output.details).not.toHaveProperty("providerUse");
  });

  it("does not synthesize providerUse when it is absent", () => {
    const output = sanitizeOne(record(baseDetails));
    expect(Object.keys(output.details!)).toEqual(["kind", "turns", "durationMs", "requestUsage"]);
  });
});
