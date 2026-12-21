/**
 * Contract: kg-refresh envelope runnerCallbackUrl is the bare base URL.
 * Every runner-side client appends its own path segment.
 *
 * Served routes (src/index.ts):
 *   POST /runner/result
 *   POST /api/runner/kg-tracker-data
 *   POST /api/runner/dependency-token
 *   GET  /runner/planning-context
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { postRunnerResult } from "../runner-result.js";
import { kgTrackerDataStep } from "../pipeline/steps/kg-tracker-data.js";
import { fakeFetch } from "./helpers/fake-fetch.js";
import { kgRefreshResultAccepted, progressAccepted } from "./helpers/replies/orchestrator.js";
import { testDb } from "./helpers/test-db.js";
import { testDir } from "./helpers/test-dir.js";

const BASE = "http://orchestrator.test";

// Routes served by src/index.ts — every resolved kg-refresh callback path must be in this set.
const SERVED_ROUTES = new Set([
  "POST /runner/result",
  "POST /api/runner/kg-tracker-data",
  "POST /api/runner/dependency-token",
  "GET /runner/planning-context",
]);

describe("kg-refresh callback-URL contract", () => {
  let dataRoot: string;

  beforeEach(() => {
    dataRoot = testDir("kgroot");
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // ---- Runner-side client contracts ----

  it("postRunnerResult resolves to POST /runner/result — a served route", async () => {
    const orchestrator = fakeFetch({ "POST /runner/result": kgRefreshResultAccepted });

    const savedToken = process.env.RUN_TOKEN;
    process.env.RUN_TOKEN = "tok-123";
    try {
      await postRunnerResult({
        phase: "kg-refresh",
        workspaceDir: dataRoot,
        outcome: "success",
        callbackUrl: BASE,
        fetchImpl: orchestrator.fetch,
      });
    } finally {
      if (savedToken === undefined) delete process.env.RUN_TOKEN;
      else process.env.RUN_TOKEN = savedToken;
    }

    expect(orchestrator.calls).toHaveLength(1);
    expect(orchestrator.calls[0].path).toBe("/runner/result");
    expect(SERVED_ROUTES.has(`${orchestrator.calls[0].method} ${orchestrator.calls[0].path}`)).toBe(true);
  });

  it("kgTrackerDataStep resolves to POST /api/runner/kg-tracker-data — a served route", async () => {
    const orchestrator = fakeFetch({
      "POST /api/runner/kg-tracker-data": {
        json: { issues: [{ id: "1", identifier: "AII-1", title: "t", description: "", state: { name: "Todo", type: "unstarted" }, comments: [] }], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    });

    const savedToken = process.env.RUN_PROGRESS_TOKEN;
    process.env.RUN_PROGRESS_TOKEN = "prog-tok";
    try {
      await kgTrackerDataStep.run(
        {} as never,
        {
          callbackUrl: BASE,
          workspaceDir: dataRoot,
          fetchImpl: orchestrator.fetch,
          writeFileSyncImpl: () => {},
          sourcesYmlReaderImpl: () => ["AII"],
        },
        {} as never,
      );
    } finally {
      if (savedToken === undefined) delete process.env.RUN_PROGRESS_TOKEN;
      else process.env.RUN_PROGRESS_TOKEN = savedToken;
    }

    expect(orchestrator.calls).toHaveLength(1);
    expect(orchestrator.calls[0].path).toBe("/api/runner/kg-tracker-data");
    expect(SERVED_ROUTES.has(`${orchestrator.calls[0].method} ${orchestrator.calls[0].path}`)).toBe(true);
  });
});

// AII-899: the kg-refresh result/progress callbacks verify without consuming and hand off to the workflow.
describe("kg-refresh callback is verify-only and reports to the KgRefresh workflow (AII-899)", () => {
  const SECRET = "s3cret";
  const SLUG = "acme/kg-source";
  let dedup: typeof import("../dedup.js");
  let tokens: typeof import("../runner-tokens.js");
  let callback: typeof import("../runner-callback.js");

  beforeEach(async () => {
    ({ dedup, tokens, callback } = (
      await testDb({
        modules: {
          dedup: () => import("../dedup.js"),
          tokens: () => import("../runner-tokens.js"),
          callback: () => import("../runner-callback.js"),
        },
      })
    ).modules);
  });

  function client(over: Record<string, unknown> = {}) {
    return {
      repoStatus: vi.fn(async () => ({ status: "accepted", value: { triggerId: "trg-1", startedAt: 1 } })),
      report: vi.fn(async () => ({ status: "accepted", value: { status: "accepted" } })),
      progress: vi.fn(async () => ({ status: "accepted" })),
      ...over,
    };
  }

  function mint(audience: "result" | "progress" = "result", phase: "kg-refresh" | "planning" = "kg-refresh") {
    return tokens.mintRunToken({
      issueId: "kg", phase, audience, secret: SECRET, ttlSeconds: 600, mappingTeamKey: "KG",
    } as never);
  }

  const resultBody = { phase: "kg-refresh", outcome: "success", comments: [], snapshotPr: 7, snapshotCommit: "abc" } as never;

  const INVALID_PART_COUNTS = [
    null, [], "counts", 3, true,
    { "issue.nt": "25" }, { "issue.nt": -1 }, { "issue.nt": 1.5 },
    { "issue.nt": NaN }, { "issue.nt": Infinity }, { "issue.nt": -Infinity },
    { "issue.nt": null }, { "issue.nt": {} },
    { "issue.nt": 25, "comment.nt": -1 },
  ];
  const VALID_PART_COUNTS = [{}, { "issue.nt": 0, "comment.nt": 25 }];

  function run(token: string, c: ReturnType<typeof client>, body = resultBody) {
    return callback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body,
      secret: SECRET,
      resolveProvider: async () => null,
      kgRefreshClient: c as never,
      kgSourceRepo: SLUG,
    });
  }

  function consumedAt(dispatchId: string): number | null {
    const row = dedup.getDb().prepare("SELECT consumed_at FROM runner_tokens WHERE dispatch_id = ? AND audience = 'result'").get(dispatchId) as { consumed_at: number | null };
    return row.consumed_at;
  }

  it("accepts an identical callback twice without consuming the token", async () => {
    const { token, dispatchId } = mint();
    const c = client();
    expect(await run(token, c)).toEqual({ status: 200, body: kgRefreshResultAccepted.json });
    expect(consumedAt(dispatchId)).toBeNull();
    expect(await run(token, c)).toEqual({ status: 200, body: kgRefreshResultAccepted.json });
    expect(consumedAt(dispatchId)).toBeNull();
    expect(c.repoStatus).not.toHaveBeenCalled();
    expect(c.report).toHaveBeenCalledWith(
      dispatchId,
      expect.objectContaining({ ok: true, snapshotPr: 7, snapshotCommit: "abc" }),
      { idempotencyKey: dispatchId },
    );
  });

  it.each(INVALID_PART_COUNTS)("rejects malformed partCounts %j before reporting", async partCounts => {
    const { token, dispatchId } = mint();
    const c = client();
    for (const outcome of ["success", "failure"]) {
      expect(await run(token, c, {
        phase: "kg-refresh", outcome, comments: [], partCounts,
        failureCode: outcome === "failure" ? "KG_SNAPSHOT_HELD" : undefined,
      } as never)).toEqual({ status: 400, body: { error: "invalid_part_counts" } });
    }
    expect(c.report).not.toHaveBeenCalled();
    expect(consumedAt(dispatchId)).toBeNull();
  });

  it.each(VALID_PART_COUNTS)("accepts valid partCounts %j", async partCounts => {
    const { token, dispatchId } = mint();
    const c = client();
    expect((await run(token, c, { phase: "kg-refresh", outcome: "success", comments: [], partCounts } as never)).status).toBe(200);
    expect(c.report).toHaveBeenCalledWith(dispatchId, expect.objectContaining({ partCounts }), { idempotencyKey: dispatchId });
  });

  // The one conversion the callback and a served runner's signed call share (AII-2531).
  describe("kgRefreshReportFrom", () => {
    it.each(VALID_PART_COUNTS)("converts valid partCounts %j", partCounts => {
      expect(callback.kgRefreshReportFrom({
        phase: "kg-refresh", outcome: "success", comments: [], partCounts,
      } as never)).toEqual({
        ok: true,
        report: expect.objectContaining({ ok: true, partCounts }),
      });
    });

    it.each(INVALID_PART_COUNTS)("refuses malformed partCounts %j", partCounts => {
      expect(callback.kgRefreshReportFrom({
        phase: "kg-refresh", outcome: "success", comments: [], partCounts,
      } as never)).toEqual({ ok: false, error: "invalid_part_counts" });
    });

    it("converts the held fields and the usage", () => {
      const attribution = {
        version: 1, invocationId: "kg-inv-1", stage: "implementation", snapshotId: "kg-snapshot",
        agent: "codex", provider: "openai", model: "gpt-5", profileId: "kg-profile",
        authMode: "openai-api-key", limit: null, outcome: "success",
        usage: { availability: "complete", tokensIn: 100, tokensOut: 10, costUsd: 0.5, costStatus: "reported" },
      };
      const record = { attribution, cacheReadTokens: 0, cacheCreationTokens: 0, attempts: 1 };
      const partTable = [{ part: "comment.nt", prev: "9995", new: "3793" }];
      const sources = [{ source: "tracker:X", kind: "tracker", status: "failed", reason: "503", counts: {} }];
      const converted = callback.kgRefreshReportFrom({
        phase: "kg-refresh", outcome: "failure", comments: [],
        failureCode: "KG_SNAPSHOT_HELD", failureReason: "held", guardVerdict: "held",
        partCounts: { "comment.nt": 3793 }, partTable, cause: "tracker-missing",
        failedTeams: ["X"], acceptBlocked: true, lostTeams: [{ team: "X", servedIssues: 40 }],
        warnings: ["w"], sources, snapshotPr: 21, snapshotCommit: "abc", snapshotBranch: "b",
        attribution, invocations: [record],
      } as never);
      expect(converted).toEqual({
        ok: true,
        report: expect.objectContaining({
          ok: false, failureCode: "KG_SNAPSHOT_HELD", failureReason: "held", guardVerdict: "held",
          partCounts: { "comment.nt": 3793 }, partTable, cause: "tracker-missing",
          failedTeams: ["X"], acceptBlocked: true, lostTeams: [{ team: "X", servedIssues: 40 }],
          warnings: ["w"], sources, snapshotPr: 21, snapshotCommit: "abc", snapshotBranch: "b",
          usage: expect.objectContaining({ attribution: expect.objectContaining({ invocationId: "kg-inv-1" }), records: [record] }),
        }),
      });
    });
  });

  it("rejects a bad signature before converting partCounts", async () => {
    const { token } = mint();
    const c = client();
    expect((await run(`${token}x`, c, {
      phase: "kg-refresh", outcome: "success", comments: [], partCounts: { "issue.nt": -1 },
    } as never)).status).toBe(401);
    expect(c.report).not.toHaveBeenCalled();
  });

  it("rejects a phase mismatch before converting partCounts", async () => {
    const { token } = mint("result", "planning");
    const c = client();
    expect(await run(token, c, {
      phase: "kg-refresh", outcome: "success", comments: [], partCounts: { "issue.nt": -1 },
    } as never)).toEqual({ status: 400, body: { error: "phase_mismatch" } });
    expect(c.report).not.toHaveBeenCalled();
  });

  it.each(["success", "failure"] as const)("forwards sanitized usage on %s and identical retries", async (outcome) => {
    const { token, dispatchId } = mint();
    const c = client();
    const attribution = {
      version: 1, invocationId: "kg-inv-1", stage: "implementation", snapshotId: "kg-snapshot",
      agent: "codex", provider: "openai", model: "gpt-5", profileId: "kg-profile",
      authMode: "openai-api-key", limit: null, outcome: "success",
      usage: { availability: "complete", tokensIn: 100, tokensOut: 10, costUsd: 0.5, costStatus: "reported" },
    };
    const record = { attribution, cacheReadTokens: 0, cacheCreationTokens: 0, attempts: 1 };
    const body = {
      phase: "kg-refresh", outcome, comments: [], attribution, invocations: [record],
      failureCode: outcome === "failure" ? "INVOCATION_TIMEOUT" : undefined,
    } as never;
    for (let i = 0; i < 2; i++) expect((await run(token, c, body)).status).toBe(200);
    expect(c.report).toHaveBeenCalledTimes(2);
    expect(c.report).toHaveBeenNthCalledWith(1, dispatchId, expect.objectContaining({
      usage: { attribution, records: [record], pushedCommits: null, listWhole: true, timedOut: outcome === "failure" },
    }), { idempotencyKey: dispatchId });
    expect(c.report.mock.calls[0]).toEqual(c.report.mock.calls[1]);
    expect(consumedAt(dispatchId)).toBeNull();
  });

  it("drops malformed usage diagnostics while delivering the KG result", async () => {
    const { token, dispatchId } = mint();
    const c = client();
    expect((await run(token, c, {
      phase: "kg-refresh", outcome: "success", comments: [],
      attribution: { version: 99 }, invocations: [{}],
    } as never)).status).toBe(200);
    expect(c.report).toHaveBeenCalledWith(dispatchId, expect.objectContaining({
      usage: { attribution: null, records: [], pushedCommits: null, listWhole: false, timedOut: false },
    }), { idempotencyKey: dispatchId });
  });

  it("refuses bad signature, wrong audience, and unknown rows with 401 and never calls the client", async () => {
    const c = client();
    const { token } = mint();
    expect((await run(`${token}x`, c)).status).toBe(401);
    expect((await run(mint("progress").token, c)).status).toBe(401);
    const forged = tokens.mintRunToken({ issueId: "kg", phase: "kg-refresh", audience: "result", secret: SECRET, ttlSeconds: 600, mappingTeamKey: "KG" } as never);
    dedup.getDb().prepare("DELETE FROM runner_tokens WHERE dispatch_id = ?").run(forged.dispatchId);
    expect((await run(forged.token, c)).status).toBe(401);
    expect(c.repoStatus).not.toHaveBeenCalled();
    expect(c.report).not.toHaveBeenCalled();
  });

  it("maps unavailable to 503 and conflict to 409", async () => {
    const { token } = mint();
    expect((await run(token, client({ report: vi.fn(async () => ({ status: "unavailable" })) }))).status).toBe(503);
    expect((await run(token, client({ report: vi.fn(async () => ({ status: "conflict" })) }))).status).toBe(409);
  });

  it("answers 409 no-refresh-in-flight when the workflow has no such key", async () => {
    const { token } = mint();
    const c = client({ report: vi.fn(async () => ({ status: "not-found" })) });
    expect(await run(token, c)).toEqual({ status: 409, body: { error: "no-refresh-in-flight" } });
  });

  it("answers 503 when the client or source repo is not configured", async () => {
    const { token } = mint();
    const out = await callback.handleRunnerResult({
      authorization: `Bearer ${token}`, body: resultBody, secret: SECRET, resolveProvider: async () => null,
    });
    expect(out.status).toBe(503);
  });

  it("progress calls progress(dispatchId) and maps not-found, conflict and unavailable", async () => {
    const { token, dispatchId } = mint("progress");
    const c = client();
    const out = await callback.handleRunnerProgress({
      authorization: `Bearer ${token}`, body: {}, secret: SECRET, kgRefreshClient: c as never, kgSourceRepo: SLUG,
    });
    expect(out).toEqual({ status: 200, body: progressAccepted.json });
    expect(c.progress).toHaveBeenCalledWith(dispatchId);
    expect(c.repoStatus).not.toHaveBeenCalled();

    const statusFor = async (status: string) => (await callback.handleRunnerProgress({
      authorization: `Bearer ${token}`, body: {}, secret: SECRET, kgSourceRepo: SLUG,
      kgRefreshClient: client({ progress: vi.fn(async () => ({ status })) }) as never,
    })).status;
    expect(await statusFor("not-found")).toBe(409);
    expect(await statusFor("conflict")).toBe(409);
    expect(await statusFor("unavailable")).toBe(503);
  });

  // ADR 034 rule 4 producer proofs: start at the real sender, end at the real receiver.
  it("contract: KgRefresh.report — a real postRunnerResult is accepted by handleRunnerResult and reports to the workflow", async () => {
    const { token, dispatchId } = mint();
    const c = client();
    const seen: Array<{ url: string; status: number }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      const out = await callback.handleRunnerResult({
        authorization: headers.Authorization,
        body: JSON.parse(String(init.body)),
        secret: SECRET,
        resolveProvider: async () => null,
        kgRefreshClient: c as never,
        kgSourceRepo: SLUG,
      });
      seen.push({ url, status: out.status });
      return new Response(JSON.stringify(out.body), { status: out.status });
    });
    const workspaceDir = testDir("kgreport");
    const savedToken = process.env.RUN_TOKEN;
    process.env.RUN_TOKEN = token;
    try {
      await postRunnerResult({
        phase: "kg-refresh",
        workspaceDir,
        outcome: "success",
        partCounts: { "issue.nt": 25 },
        snapshotPr: 7,
        snapshotCommit: "abc",
        callbackUrl: "http://orch.test",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
    } finally {
      if (savedToken === undefined) delete process.env.RUN_TOKEN;
      else process.env.RUN_TOKEN = savedToken;
    }
    expect(seen).toEqual([{ url: "http://orch.test/runner/result", status: 200 }]);
    expect(c.report).toHaveBeenCalledTimes(1);
    expect(c.report).toHaveBeenCalledWith(
      dispatchId,
      expect.objectContaining({ ok: true, snapshotPr: 7, snapshotCommit: "abc", partCounts: { "issue.nt": 25 } }),
      { idempotencyKey: dispatchId },
    );
  });

  it("contract: KgRefresh.report — a real KG_SNAPSHOT_HELD failure body reaches the workflow with ok:false, the PR fields and the part table (AII-1253)", async () => {
    const { token, dispatchId } = mint();
    const c = client();
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      const out = await callback.handleRunnerResult({
        authorization: headers.Authorization,
        body: JSON.parse(String(init.body)),
        secret: SECRET,
        resolveProvider: async () => null,
        kgRefreshClient: c as never,
        kgSourceRepo: SLUG,
      });
      return new Response(JSON.stringify(out.body), { status: out.status });
    });
    const workspaceDir = testDir("kgreport-held");
    const savedToken = process.env.RUN_TOKEN;
    process.env.RUN_TOKEN = token;
    const partTable = [{ part: "comment.nt", prev: "9995", new: "3793" }];
    const sources = [{ source: "tracker:X", kind: "tracker", status: "failed" as const, reason: "503", counts: {} }];
    try {
      await postRunnerResult({
        phase: "kg-refresh",
        workspaceDir,
        outcome: "failure",
        failureCode: "KG_SNAPSHOT_HELD",
        failureReason: "KG_SNAPSHOT_HELD: content regression detected",
        guardVerdict: "held",
        partCounts: { "comment.nt": 3793 },
        partTable,
        cause: "tracker-missing",
        failedTeams: ["X"],
        acceptBlocked: true,
        lostTeams: [{ team: "X", servedIssues: 40 }],
        warnings: ["Tracker data was skipped or failed for team(s): X"],
        sources,
        snapshotPr: 21,
        snapshotCommit: "abc",
        snapshotBranch: "kg-refresh/20260912T100000Z",
        callbackUrl: "http://orch.test",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
    } finally {
      if (savedToken === undefined) delete process.env.RUN_TOKEN;
      else process.env.RUN_TOKEN = savedToken;
    }
    expect(c.report).toHaveBeenCalledTimes(1);
    expect(c.report).toHaveBeenCalledWith(
      dispatchId,
      expect.objectContaining({
        ok: false,
        failureCode: "KG_SNAPSHOT_HELD",
        snapshotPr: 21,
        snapshotCommit: "abc",
        snapshotBranch: "kg-refresh/20260912T100000Z",
        partCounts: { "comment.nt": 3793 },
        partTable,
        cause: "tracker-missing",
        failedTeams: ["X"],
        acceptBlocked: true,
        lostTeams: [{ team: "X", servedIssues: 40 }],
        warnings: ["Tracker data was skipped or failed for team(s): X"],
        sources,
        guardVerdict: "held",
      }),
      { idempotencyKey: dispatchId },
    );
  });

  it("contract: KgRefresh.cancel — the real admin cancel dep cancels the clicked row's dispatchId and answers 200", async () => {
    const idx = await import("../index.js");
    const ingress = { repoStatus: vi.fn(), cancel: vi.fn().mockResolvedValue({ status: "accepted" }) };
    const deps = idx.makeKgRefreshAdminDeps(SLUG, ingress as never, vi.fn() as never, () => false);
    expect(await deps.cancel({ jobId: 1, dispatchId: "t-clicked", reason: "operator_cancelled" })).toEqual({
      status: 200,
      body: { cancelled: true },
    });
    expect(ingress.cancel).toHaveBeenCalledTimes(1);
    expect(ingress.cancel).toHaveBeenCalledWith("t-clicked", "operator_cancelled");

    ingress.cancel.mockClear();
    expect(await deps.cancel({ jobId: 2, dispatchId: null, reason: "operator_cancelled" })).toEqual({
      status: 409,
      body: { error: "no-refresh-in-flight" },
    });
    expect(ingress.cancel).not.toHaveBeenCalled();
  });

  it("contract: KgRefresh.cancel — a handler 409 reaches the route as 409 with its text, not 503", async () => {
    const idx = await import("../index.js");
    const ingress = { repoStatus: vi.fn(), cancel: vi.fn().mockResolvedValue({ status: "conflict", error: "past-merge" }) };
    const deps = idx.makeKgRefreshAdminDeps(SLUG, ingress as never, vi.fn() as never, () => false);
    expect(await deps.cancel({ jobId: 1, dispatchId: "t-merge", reason: "operator_cancelled" })).toEqual({
      status: 409,
      body: { error: "past-merge" },
    });
  });
});
