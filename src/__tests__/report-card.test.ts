import { readFileSync } from "node:fs";
import type { ModelPrice } from "../restate/model-prices.js";
import { describe, it, expect, beforeEach, vi } from "vitest";
import type * as DedupModule from "../dedup.js";
import type * as RcModule from "../report-card.js";
import type * as AccountingModule from "../job-accounting.js";
import type * as MergeUpModule from "../merge-up.js";
import { testDb } from "./helpers/test-db.js";

let dedup: typeof DedupModule;
let rc: typeof RcModule;
let accounting: typeof AccountingModule;
let mergeUp: typeof MergeUpModule;

beforeEach(async () => {
  ({ dedup, rc, accounting, mergeUp } = (
    await testDb({
      modules: {
        dedup: () => import("../dedup.js"),
        rc: () => import("../report-card.js"),
        accounting: () => import("../job-accounting.js"),
        mergeUp: () => import("../merge-up.js"),
      },
    })
  ).modules);

  // Roll-up markers live in `settings`; a fresh database starts empty, but a memory-mode
  // clone could carry a prior test's row. Reset explicitly so each test owns its markers.
  mergeUp.resetRollUpHandledMarkers();

  // Initialise pr_merge_capture manually (normally lazy-init inside capturePrMerge)
  dedup.getDb().exec(`
    CREATE TABLE IF NOT EXISTS pr_merge_capture (
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      issue_id TEXT,
      merged_at INTEGER,
      approval_ts INTEGER,
      commits_runner INTEGER NOT NULL DEFAULT 0,
      commits_bot INTEGER NOT NULL DEFAULT 0,
      commits_human INTEGER NOT NULL DEFAULT 0,
      post_approval_lines INTEGER NOT NULL DEFAULT 0,
      findings_json TEXT NOT NULL DEFAULT '{}',
      review_escape INTEGER NOT NULL DEFAULT 0,
      captured_at INTEGER NOT NULL,
      capture_rule INTEGER,
      merge_commit_sha TEXT,
      head_sha TEXT,
      additions INTEGER,
      deletions INTEGER,
      changed_files INTEGER,
      PRIMARY KEY (repo, pr_number)
    )
  `);
});

// ---- Helpers ----

function insertDispatch(opts: {
  teamKey?: string;
  issueId?: string;
  issueIdentifier?: string;
  repo?: string;
  phase?: string;
  status?: string;
  conclusion?: string;
  prUrl?: string;
  dispatchedAt?: number;
  dispatchId?: string;
}): number {
  const db = dedup.getDb();
  const now = opts.dispatchedAt ?? Date.now();
  const result = db
    .prepare(
      `INSERT INTO dispatch_log
         (team_key, issue_id, issue_identifier, repo, dispatched_at, phase, status, conclusion, pr_url, dispatch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.teamKey ?? "project",
      opts.issueId ?? "issue-default",
      opts.issueIdentifier ?? null,
      opts.repo ?? null,
      now,
      opts.phase ?? "implementation",
      opts.status ?? "completed",
      opts.conclusion ?? null,
      opts.prUrl ?? null,
      opts.dispatchId ?? null,
    );
  return Number(result.lastInsertRowid);
}

function insertFeedbackLoopStep(
  jobId: number,
  outputs: {
    approved: boolean;
    iterations: number;
    terminationReason: string;
    passes: Array<{ iteration: number; costUsd: number | null; reviewCostUsd?: number | null; implementOutcome: string; reviewApproved: boolean | null }>;
  },
): void {
  dedup.getDb()
    .prepare(
      `INSERT INTO step_log (job_id, step_id, step_type, status, started_at, inputs_json, outputs_json)
       VALUES (?, 'feedback-loop', 'custom', 'passed', '2024-01-01T00:00:00Z', '{}', ?)`,
    )
    .run(jobId, JSON.stringify(outputs));
}

function insertAttribution(
  invocationId: string,
  dispatchId: string,
  provider: string,
  usage: Record<string, unknown>,
): void {
  dedup.getDb()
    .prepare(
      `INSERT INTO model_invocation_attribution
         (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
       VALUES (?, ?, 'implementation', 'cost-test', 1, 'claude', ?, 'test-model', 'openrouter-api-key', 'succeeded', 1, ?)`,
    )
    .run(invocationId, dispatchId, provider, JSON.stringify(usage));
}

function insertSubStep(
  jobId: number,
  stepId: string,
  stepType: string,
  outputs: Record<string, unknown>,
): void {
  dedup.getDb()
    .prepare(
      `INSERT INTO step_log (job_id, step_id, step_type, status, started_at, inputs_json, outputs_json)
       VALUES (?, ?, ?, 'passed', '2024-01-01T00:00:00Z', '{}', ?)`,
    )
    .run(jobId, stepId, stepType, JSON.stringify(outputs));
}

function insertCapture(opts: {
  issueId: string;
  prNumber: number;
  repo?: string;
  mergedAt?: number | null;
  additions?: number | null;
  deletions?: number | null;
  changedFiles?: number | null;
}): void {
  dedup.getDb().prepare(
    `INSERT INTO pr_merge_capture
       (repo, pr_number, issue_id, merged_at, captured_at, additions, deletions, changed_files)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
  ).run(
    opts.repo ?? "acme/repo", opts.prNumber, opts.issueId, opts.mergedAt ?? Date.now(),
    opts.additions ?? null, opts.deletions ?? null, opts.changedFiles ?? null,
  );
}

describe("sizeClass", () => {
  it.each([
    [45, 45, 4, "small"],
    [45, 46, 4, "medium"],
    [45, 45, 5, "medium"],
    [130, 130, 8, "medium"],
    [130, 131, 1, "large"],
    [5, 5, 9, "large"],
    [null, 5, 1, null],
    [5, null, 1, null],
    [5, 5, null, null],
  ] as const)("classifies additions=%s deletions=%s files=%s as %s", (additions, deletions, files, expected) => {
    expect(rc.sizeClass(additions, deletions, files)).toBe(expected);
  });
});

// ---- getIssueReportCard tests ----

describe("getIssueReportCard", () => {
  describe("merge metadata", () => {
    it("returns explicit null without a capture or the lazy-created table", () => {
      insertDispatch({ issueIdentifier: "AII-MERGE" });
      expect(rc.getIssueReportCard("AII-MERGE")!.merge).toBeNull();
      dedup.getDb().exec("DROP TABLE pr_merge_capture");
      expect(rc.getIssueReportCard("AII-MERGE")!.merge).toBeNull();
    });

    it("retains a legacy capture with all five nullable columns null", () => {
      insertDispatch({ issueIdentifier: "AII-MERGE" });
      dedup.getDb().prepare(`INSERT INTO pr_merge_capture
        (repo, pr_number, issue_id, merged_at, captured_at) VALUES ('org/r', 1, 'issue-default', 100, 100)`
      ).run();
      expect(rc.getIssueReportCard("AII-MERGE")!.merge).toEqual({
        prNumber: 1, mergeCommitSha: null, headSha: null,
        additions: null, deletions: null, changedFiles: null, size: null,
      });
    });

    it("uses the newest own capture even when unmeasured and inserted before older captures", () => {
      insertDispatch({ issueIdentifier: "AII-MERGE", issueId: "own" });
      const insert = dedup.getDb().prepare(`INSERT INTO pr_merge_capture
        (repo, pr_number, issue_id, merged_at, captured_at, capture_rule, approval_ts,
         merge_commit_sha, head_sha, additions, deletions, changed_files)
        VALUES ('org/r', ?, ?, ?, 100, ?, ?, ?, ?, ?, ?, ?)`);
      insert.run(2009, "own", 300, null, null, "82962468merge", "head-sha", 200, 52, 15);
      insert.run(2008, "own", 200, 2, 150, "older-merge", "older-head", 10, 10, 1);
      insert.run(2010, "other", 400, 2, 350, "other-merge", "other-head", 1, 1, 1);
      const card = rc.getIssueReportCard("AII-MERGE")!;
      expect(card.merge).toEqual({
        prNumber: 2009, mergeCommitSha: "82962468merge", headSha: "head-sha",
        additions: 200, deletions: 52, changedFiles: 15, size: "large",
      });
      expect(card.escape).toEqual({ commitsHuman: 0, commitsBot: 0, findings: {}, reviewEscape: false });
    });
  });

  describe("post-push review result", () => {
    it("projects the parent result separately from feedback-loop stats and child costs", () => {
      const job = insertDispatch({ issueIdentifier: "AII-PPR" });
      insertFeedbackLoopStep(job, { approved: true, iterations: 1, terminationReason: "approved", passes: [
        { iteration: 1, costUsd: 2, implementOutcome: "success", reviewApproved: true },
      ] });
      insertSubStep(job, "post-push-review", "custom", {
        approved: true, iterations: 2, forcePushedRevisions: 1, terminationReason: "approved",
        internalFindings: [{ reviewerId: "one", severity: "medium" }, { reviewerId: "two", severity: "minor" }],
      });
      insertSubStep(job, "post-push-review.1", "custom", { approved: false, iterations: 99, telemetry: { costUsd: 3 } });
      const card = rc.getIssueReportCard("AII-PPR")!;
      expect(card.runs[0]!.postPushReview).toEqual({
        approved: true, iterations: 2, fixPasses: 1, terminationReason: "approved", findings: { medium: 1, minor: 1 },
      });
      expect(card.runs[0]).toMatchObject({ iterations: 1, approved: true, costUsd: 5 });
      expect(card.totals).toMatchObject({ passes: 1, costUsd: 5 });
    });

    it.each([
      undefined, "{broken", "null", "[]", '"text"', "42", "true", "{}",
      '{"approved":"true","iterations":2}', '{"approved":true,"iterations":"2"}',
      '{"approved":true}', '{"iterations":2}',
    ])("returns an explicit null for absent or invalid outputs %s", (raw) => {
      const job = insertDispatch({ issueIdentifier: "AII-PPR", phase: "planning" });
      // A child row must never substitute for the aggregate parent row.
      insertSubStep(job, "post-push-review.1", "custom", { approved: true, iterations: 2 });
      if (raw !== undefined) {
        insertSubStep(job, "post-push-review", "custom", {});
        dedup.getDb().prepare("UPDATE step_log SET outputs_json = ? WHERE job_id = ? AND step_id = 'post-push-review'").run(raw, job);
      }
      expect(rc.getIssueReportCard("AII-PPR")!.runs[0]).toHaveProperty("postPushReview", null);
    });

    it.each([undefined, null, {}, "invalid", []])("defaults optional fields with internalFindings %s on a gap-analysis run", (internalFindings) => {
      const job = insertDispatch({ issueIdentifier: "AII-PPR", phase: "gap-analysis" });
      insertSubStep(job, "post-push-review", "custom", {
        approved: false, iterations: 0, forcePushedRevisions: "1", terminationReason: 42, internalFindings,
      });
      expect(rc.getIssueReportCard("AII-PPR")!.runs[0]!.postPushReview).toEqual({
        approved: false, iterations: 0, fixPasses: 0, terminationReason: null, findings: {},
      });
    });

    it("counts only text severities, including repeated and arbitrary names", () => {
      const job = insertDispatch({ issueIdentifier: "AII-PPR" });
      insertSubStep(job, "post-push-review", "custom", {
        approved: true, iterations: 1,
        internalFindings: [null, false, "medium", {}, { severity: null }, { severity: 2 },
          { severity: "medium" }, { severity: "medium" }, { severity: "" },
          { severity: "__proto__" }, { severity: "constructor" }],
      });
      expect(rc.getIssueReportCard("AII-PPR")!.runs[0]!.postPushReview).toEqual({
        approved: true, iterations: 1, fixPasses: 0, terminationReason: null,
        findings: { medium: 2, "": 1, ["__proto__"]: 1, constructor: 1 },
      });
    });
  });

  it("reads each dispatch's A/B row and actual stage invocations", () => {
    const db = dedup.getDb();
    for (const [i, dispatchId] of ["ab", "fallback", "missing", undefined].entries()) {
      insertDispatch({ issueIdentifier: "AII-AB", dispatchId, dispatchedAt: 100 + i });
    }
    storeSnapshot("ab", "frozen", false, { row: "second", issueId: "issue" });
    storeSnapshot("fallback", "frozen", false, { row: "first", issueId: "issue", reason: "no-second-row" });
    const insert = db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at)
      VALUES (?, ?, ?, 'test', 1, 'codex', ?, ?, 'test', 'succeeded', 1)`);
    insert.run("planning", "ab", "planning", "openai", "planner");
    insert.run("primary", "ab", "implementation", "openai", "primary");
    insert.run("fallback", "ab", "implementation", "openrouter", "fallback");
    insert.run("other", "fallback", "review", "openai", "reviewer");
    const runs = rc.getIssueReportCard("AII-AB")!.runs;
    expect(runs.map(run => run.abTests)).toEqual([
      [{ stage: "implementation", row: "second" }],
      [{ stage: "implementation", row: "first", reason: "no-second-row" }], [], [],
    ]);
    expect(runs.some(run => "abTest" in run)).toBe(false);
    expect(runs.map(run => run.invocations)).toEqual([
      [{ stage: "planning", provider: "openai", model: "planner" },
        { stage: "implementation", provider: "openai", model: "primary" },
        { stage: "implementation", provider: "openrouter", model: "fallback" }],
      [{ stage: "review", provider: "openai", model: "reviewer" }], [], [],
    ]);
  });

  it("reads every A/B record of one run in order", () => {
    insertDispatch({ issueIdentifier: "AII-2AB", dispatchId: "two-ab", dispatchedAt: 1 });
    storeSnapshot("two-ab", "frozen", false, [
      { row: "first", issueId: "issue", stage: "planning" },
      { row: "second", issueId: "issue", stage: "implementation" },
    ]);
    const runs = rc.getIssueReportCard("AII-2AB")!.runs;
    expect(runs[0]!.abTests).toEqual([
      { stage: "planning", row: "first" },
      { stage: "implementation", row: "second" },
    ]);
    expect(runs[0]).not.toHaveProperty("abTest");
  });

  it("keeps reported totals separate from estimates across dispatches without storing estimates", () => {
    const prices: ModelPrice[] = JSON.parse(readFileSync(new URL("./fixtures/contracts/model-prices/several-models.json", import.meta.url), "utf8")).response.body.prices;
    const first = insertDispatch({ issueIdentifier: "AII-EST", dispatchId: "estimate-first" });
    insertDispatch({ issueIdentifier: "AII-EST", dispatchId: "estimate-second" });
    insertFeedbackLoopStep(first, { approved: true, iterations: 1, terminationReason: "approved", passes: [
      { iteration: 1, costUsd: 2, implementOutcome: "success", reviewApproved: true },
    ] });
    const db = dedup.getDb();
    const insert = db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, 'implementation', 'test', 1, 'codex', 'openai', ?, 'test', 'succeeded', 1, ?)`);
    const usages = [
      { tokensIn: 100, tokensOut: 10, costUsd: 2, costStatus: "reported" },
      { tokensIn: 100, tokensOut: 10, costStatus: "unavailable" },
      { tokensIn: 0, tokensOut: 0, costStatus: "unavailable" },
      { tokensIn: 100, tokensOut: null, costStatus: "unavailable" },
      { tokensIn: 100, tokensOut: 10, costStatus: "unavailable" },
    ];
    usages.forEach((usage, i) => insert.run(`est-${i}`, i < 2 ? "estimate-first" : "estimate-second", i === 4 ? "unknown" : "a-dated", JSON.stringify(usage)));
    const before = db.prepare("SELECT * FROM model_invocation_attribution").all();
    expect(rc.getIssueReportCard("AII-EST", prices)!.totals).toEqual({
      dispatches: 2, passes: 1, costUsd: 2, estimatedCostUsd: 0.00031234567890123456789, unpricedCalls: 2,
      // Every call with an estimate counts, including the reported call: 2 × the 100/10 estimate.
      listPriceCostUsd: 0.00062469135780246913578, listPriceMissingCalls: 2, tierUnknownCalls: 0,
    });
    expect(rc.getIssueReportCard("AII-EST")!.totals).toMatchObject({
      costUsd: 2, estimatedCostUsd: null, unpricedCalls: 4, listPriceCostUsd: null, listPriceMissingCalls: 5, tierUnknownCalls: 0,
    });
    expect(db.prepare("SELECT * FROM model_invocation_attribution").all()).toEqual(before);
    db.prepare("DELETE FROM model_invocation_attribution WHERE invocation_id != 'est-2'").run();
    expect(rc.getIssueReportCard("AII-EST", prices)!.totals).toMatchObject({ estimatedCostUsd: 0, listPriceCostUsd: 0, listPriceMissingCalls: 0 });
    expect(before.map(row => (row as { usage_json: string }).usage_json)).toEqual(usages.map(usage => JSON.stringify(usage)));
  });

  it("counts a tier-unknown call without adding it to the estimates", () => {
    insertDispatch({ issueIdentifier: "AII-TIER", dispatchId: "tier-issue" });
    insertAttribution("tier-report", "tier-issue", "openai", { tokensIn: 100, tokensOut: 10, costStatus: "unavailable" });
    insertAttribution("tier-known", "tier-issue", "openai", {
      tokensIn: 100, tokensOut: 10, costStatus: "unavailable", requestUsage: [[100, 0, 0, 10]],
    });
    const prices = [{
      model: "test-model", inputUsd: "1", outputUsd: "2", cacheReadUsd: "0", cacheWriteUsd: "0",
      tier: { minPromptTokens: 100, inputUsd: "10", outputUsd: "20", cacheReadUsd: "0", cacheWriteUsd: "0" },
    }];

    const totals = rc.getIssueReportCard("AII-TIER", prices)!.totals;
    expect(totals.tierUnknownCalls).toBe(1);
    expect(totals.listPriceCostUsd).toBe(1200);
    expect(totals.listPriceMissingCalls).toBe(0);
    // Only the request-priced call contributes an estimate; the unknown one is counted as unpriced.
    expect(totals.estimatedCostUsd).toBe(1200);
    expect(totals.unpricedCalls).toBe(1);
  });

  it("counts an empty request list as tier-unknown unless the call has no tokens", () => {
    insertDispatch({ issueIdentifier: "AII-EMPTY-USAGE", dispatchId: "empty-usage" });
    insertAttribution("empty-tier", "empty-usage", "openai", {
      tokensIn: 100, tokensOut: 10, costStatus: "unavailable", requestUsage: [],
    });
    insertAttribution("empty-zero", "empty-usage", "openai", {
      tokensIn: 0, tokensOut: 0, costStatus: "unavailable", requestUsage: [],
    });
    const prices = [{
      model: "test-model", inputUsd: "1", outputUsd: "2", cacheReadUsd: "0", cacheWriteUsd: "0",
      tier: { minPromptTokens: 100, inputUsd: "10", outputUsd: "20", cacheReadUsd: "0", cacheWriteUsd: "0" },
    }];

    const totals = rc.getIssueReportCard("AII-EMPTY-USAGE", prices)!.totals;
    expect(totals.tierUnknownCalls).toBe(1);
    expect(totals.listPriceMissingCalls).toBe(0);
    // The zero-token call stays a measured zero; the unknown one adds no estimate.
    expect(totals.listPriceCostUsd).toBe(0);
    expect(totals.estimatedCostUsd).toBe(0);
    expect(totals.unpricedCalls).toBe(1);
  });

  it("parses each call's stored usage once in the issue report loop", () => {
    insertDispatch({ issueIdentifier: "AII-PARSE-CARD", dispatchId: "parse-card" });
    insertAttribution("parse-card-one", "parse-card", "openai", { tokensIn: 10, tokensOut: 2 });
    insertAttribution("parse-card-two", "parse-card", "openai", { tokensIn: 20, tokensOut: 5 });
    const parse = vi.spyOn(accounting, "toInvocationWithUsage");
    try {
      rc.getIssueReportCard("AII-PARSE-CARD");
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      parse.mockRestore();
    }
  });

  describe("review-fix rounds", () => {
    it.each([
      { legacy: 0, restate: 2, expected: 2 },
      { legacy: 1, restate: 1, expected: 2 },
      { legacy: 2, restate: 0, expected: 2 },
      { legacy: 0, restate: 0, expected: 0 },
      { legacy: 2, restate: 3, expected: 5 },
    ])("counts $legacy Legacy dispatches and $restate Restate attempts as $expected rounds", ({ legacy, restate, expected }) => {
      insertDispatch({ issueIdentifier: "AII-ROUNDS" });
      const db = dedup.getDb();
      const queue = db.prepare(`INSERT INTO review_fix_queue
        (issue_id, issue_identifier, repo, pr_number, reason, created_at, updated_at)
        VALUES ('issue-rounds', ?, 'org/repo', ?, 'review', 1, 1)`);
      const queueId = Number(queue.run("AII-ROUNDS", 1).lastInsertRowid);
      const otherQueueId = Number(queue.run("AII-OTHER", 2).lastInsertRowid);
      const dispatch = db.prepare(`INSERT INTO review_fix_dispatches
        (queue_id, dispatch_id, repo, pr_number, created_at)
        VALUES (?, ?, 'org/repo', 1, 1)`);
      for (let i = 0; i < legacy; i++) dispatch.run(queueId, `legacy-${i}`);
      const attempt = db.prepare(`INSERT INTO review_fix_attempts
        (attempt_id, dispatch_id, mapping_key, installation_id, repository, pr_number,
         issue_scope, issue_id, owner, state, created_at, deadline_at, task_snapshot_json, finding_versions_json)
        VALUES (?, ?, 'mapping', '1', 'org/repo', 1, 'linear', 'issue-rounds', 'restate', 'created', 1, 2, ?, '[]')`);
      const snapshots = [
        ...Array.from({ length: restate }, () => ({ taskText: "Fix review", queueCursor: { queueId, eventId: 1 } })),
        { taskText: "Fix review", queueCursor: null },
        { taskText: "Fix review" },
        { taskText: "Fix review", queueCursor: { queueId: otherQueueId, eventId: 2 } },
        { taskText: "Fix review", queueCursor: { queueId: otherQueueId + 1, eventId: 3 } },
      ];
      snapshots.forEach((snapshot, i) => attempt.run(`attempt-${i}`, `restate-${i}`, JSON.stringify(snapshot)));

      expect(rc.getIssueReportCard("AII-ROUNDS")!.reviewFixRounds).toBe(expected);
    });
  });

  it("returns null for unknown identifier", () => {
    expect(rc.getIssueReportCard("AII-999")).toBeNull();
  });

  describe("era 1 — legacy rows with no telemetry", () => {
    it("returns a card with zero iterations and null cost", () => {
      insertDispatch({ issueId: "issue-1", issueIdentifier: "AII-1", repo: "org/repo", status: "completed" });

      const card = rc.getIssueReportCard("AII-1");
      expect(card).not.toBeNull();
      expect(card!.issue).toBe("AII-1");
      expect(card!.repo).toBe("org/repo");
      expect(card!.runs).toHaveLength(1);
      expect(card!.runs[0]!.iterations).toBe(0);
      expect(card!.runs[0]!.costUsd).toBeNull();
      expect(card!.runs[0]!.approved).toBe(false);
      expect(card!.runs[0]!.terminationReason).toBeNull();
      expect(card!.totals.dispatches).toBe(1);
      expect(card!.totals.passes).toBe(0);
      expect(card!.totals.costUsd).toBeNull();
    });

    it("escape is null when no pr_merge_capture row", () => {
      insertDispatch({ issueId: "issue-1", issueIdentifier: "AII-1", repo: "org/repo" });
      const card = rc.getIssueReportCard("AII-1");
      expect(card!.escape).toBeNull();
    });

    it("merged is false when no reconciliation_queue row", () => {
      insertDispatch({ issueId: "issue-1", issueIdentifier: "AII-1", repo: "org/repo" });
      const card = rc.getIssueReportCard("AII-1");
      expect(card!.merged).toBe(false);
    });
  });

  describe("era 2 — sub-step-only rows", () => {
    it("counts iterations from review sub-steps and sums cost from implement sub-steps", () => {
      const jobId = insertDispatch({
        issueId: "issue-2", issueIdentifier: "AII-2", repo: "org/repo", status: "completed",
      });
      insertSubStep(jobId, "implement.1", "implement", {
        telemetry: { costUsd: 0.10, numTurns: 20, outcome: "success" },
      });
      insertSubStep(jobId, "review.1", "review", { approved: false, score: 60 });
      insertSubStep(jobId, "implement.2", "implement", {
        telemetry: { costUsd: 0.05, numTurns: 10, outcome: "success" },
      });
      insertSubStep(jobId, "review.2", "review", { approved: true, score: 95 });

      const card = rc.getIssueReportCard("AII-2");
      expect(card!.runs[0]!.iterations).toBe(2);
      expect(card!.runs[0]!.approved).toBe(true);
      expect(card!.runs[0]!.costUsd).toBeCloseTo(0.15);
      expect(card!.runs[0]!.terminationReason).toBeNull();
      expect(card!.runs[0]!.maxTurnsHits).toBe(0);
      expect(card!.totals.passes).toBe(2);
      expect(card!.approved).toBe(true);
    });

    it("skips NULL telemetry in cost sums (era 2)", () => {
      const jobId = insertDispatch({ issueId: "issue-2b", issueIdentifier: "AII-2B", repo: "org/repo" });
      insertSubStep(jobId, "implement.1", "implement", {}); // no telemetry
      insertSubStep(jobId, "review.1", "review", { approved: false });

      const card = rc.getIssueReportCard("AII-2B");
      expect(card!.runs[0]!.costUsd).toBeNull();
      expect(card!.runs[0]!.iterations).toBe(1);
    });

    it("counts maxTurnsHits from implement sub-steps with outcome=max_turns", () => {
      const jobId = insertDispatch({ issueId: "issue-2mx", issueIdentifier: "AII-2MX", repo: "org/repo" });
      insertSubStep(jobId, "implement.1", "implement", {
        telemetry: { costUsd: 0.10, numTurns: 50, outcome: "max_turns" },
      });
      insertSubStep(jobId, "review.1", "review", { approved: false });
      insertSubStep(jobId, "implement.2", "implement", {
        telemetry: { costUsd: 0.05, numTurns: 50, outcome: "max_turns" },
      });
      insertSubStep(jobId, "review.2", "review", { approved: false });

      const card = rc.getIssueReportCard("AII-2MX");
      expect(card!.runs[0]!.maxTurnsHits).toBe(2);
    });

    it("excludes .retry rows from iterations and approval, but includes their cost (BAC-27201)", () => {
      const jobId = insertDispatch({ issueId: "issue-2rt", issueIdentifier: "AII-2RT", repo: "org/repo" });
      insertSubStep(jobId, "implement.1", "implement", {
        telemetry: { costUsd: 0.10, numTurns: 20, outcome: "success" },
      });
      insertSubStep(jobId, "review.1.retry1", "review", { approved: false, telemetry: { costUsd: 1.00 } });
      insertSubStep(jobId, "review.1", "review", { approved: true, telemetry: { costUsd: 0.05 } });

      const card = rc.getIssueReportCard("AII-2RT");
      // The retry row is a real, failed attempt — never a pass of its own and never the
      // approval verdict, so iterations/passes/approved are unaffected by it.
      expect(card!.runs[0]!.iterations).toBe(1);
      expect(card!.totals.passes).toBe(1);
      expect(card!.runs[0]!.approved).toBe(true);
      expect(card!.approved).toBe(true);
      // 0.10 (implement) + 1.00 (the retried, failed review.1 attempt) + 0.05 (review.1) —
      // the retry row's cost is real spend and now sums in, unlike its pass/approval effect.
      expect(card!.runs[0]!.costUsd).toBeCloseTo(1.15);
    });

    it("adds a stored OpenRouter generation cost exactly once, with no estimate (AII-2248)", () => {
      const jobId = insertDispatch({ issueId: "issue-gen", issueIdentifier: "AII-GEN", repo: "org/repo", dispatchId: "dispatch-gen" });
      insertSubStep(jobId, "implement.1", "implement", { telemetry: { costUsd: 0.10, outcome: "success" } });
      insertSubStep(jobId, "review.1", "review", { approved: true, telemetry: { costUsd: 0.05 } });
      // The step telemetry has no cost for this OpenRouter call; only the stored generation sum does.
      insertAttribution("gen-call", "dispatch-gen", "openrouter", {
        tokensIn: 1000, tokensOut: 1000, costUsd: 0.02, costStatus: "reported", costSource: "openrouter-generation",
      });
      // A second, unavailable call is still estimated; it has no generation source or stored cost.
      insertAttribution("other-call", "dispatch-gen", "openrouter", { costUsd: 99, costStatus: "unavailable", tokensIn: 1, tokensOut: 1 });

      const card = rc.getIssueReportCard("AII-GEN", [{ model: "test-model", inputUsd: "0.001", outputUsd: "0.001", cacheReadUsd: "0", cacheWriteUsd: "0" }]);
      expect(card!.runs[0]!.costUsd).toBeCloseTo(0.15 + 0.02);
      expect(card!.totals.costUsd).toBeCloseTo(0.15 + 0.02);
      // The generation call is reported, so it is not estimated; the other unreported call is.
      expect(card!.totals.estimatedCostUsd).toBeCloseTo(0.002);
      expect(card!.totals.unpricedCalls).toBe(0);
      // Both calls have an estimate; the reported one is 1000*0.001 + 1000*0.001, the other 1*0.001 + 1*0.001.
      expect(card!.totals.listPriceCostUsd).toBeCloseTo(2.002);
      expect(card!.totals.listPriceMissingCalls).toBe(0);
      expect(card!.totals.tierUnknownCalls).toBe(0);
    });

    it("does not turn a generation-cost-only job into an approval record (AII-2248)", () => {
      insertDispatch({ issueId: "issue-only", issueIdentifier: "AII-ONLY", repo: "org/repo", dispatchId: "dispatch-only" });
      insertAttribution("only-call", "dispatch-only", "openrouter", {
        tokensIn: 1, tokensOut: 1, costUsd: 0.02, costStatus: "reported", costSource: "openrouter-generation",
      });
      const card = rc.getIssueReportCard("AII-ONLY");
      expect(card!.runs[0]!.costUsd).toBeCloseTo(0.02);
      expect(card!.runs[0]!.approved).toBe(false);
      expect(card!.approved).toBe(false);
      // jobPassStats stays null for a job with no step rows, and the generation cost must not
      // create the synthetic record that would change approvedPct.
      const report = rc.getFleetReport({ days: 365 });
      const r = report.byRepo.find((x) => x.repo === "org/repo");
      expect(r!.costUsd).toBeCloseTo(0.02);
      expect(r!.estimatedCostUsd).toBeNull();
      expect(r!.avgPasses).toBeNull();
      // The call itself is still a model call; its job gains no approval record.
      expect(report.byModel[0]).toMatchObject({ costUsd: 0.02, approvedJobs: 0, approvedPct: null });
    });

    it("includes post-push-review custom sub-step cost — review and fix passes — in the total (BAC-27201)", () => {
      const jobId = insertDispatch({ issueId: "issue-2ppr", issueIdentifier: "AII-2PPR", repo: "org/repo" });
      insertSubStep(jobId, "implement.1", "implement", {
        telemetry: { costUsd: 0.10, numTurns: 20, outcome: "success" },
      });
      insertSubStep(jobId, "review.1", "review", { approved: true, telemetry: { costUsd: 0.05 } });
      // The post-push reviewer's own review and fix sub-steps report as `custom`, never
      // `implement`/`review` — they must not affect iterations/approval, only cost.
      insertSubStep(jobId, "post-push-review.1", "custom", { approved: false, telemetry: { costUsd: 0.30 } });
      insertSubStep(jobId, "post-push-review.fix-1", "custom", { telemetry: { costUsd: 0.15 } });

      const card = rc.getIssueReportCard("AII-2PPR");
      expect(card!.runs[0]!.iterations).toBe(1);
      expect(card!.totals.passes).toBe(1);
      expect(card!.runs[0]!.approved).toBe(true);
      // 0.10 (implement) + 0.05 (in-loop review) + 0.30 (post-push review) + 0.15 (fix pass)
      expect(card!.runs[0]!.costUsd).toBeCloseTo(0.60);
    });

    it("includes post-mortem custom sub-step cost in the total (BAC-27201)", () => {
      const jobId = insertDispatch({ issueId: "issue-2pm", issueIdentifier: "AII-2PM", repo: "org/repo" });
      insertSubStep(jobId, "implement.1", "implement", {
        telemetry: { costUsd: 0.10, numTurns: 50, outcome: "max_turns" },
      });
      // The post-mortem sub-step reports as `custom`, never `implement`/`review` — it must not
      // affect iterations/approval, only cost.
      insertSubStep(jobId, "post-mortem.1", "custom", { length: 500, telemetry: { costUsd: 0.42 } });

      const card = rc.getIssueReportCard("AII-2PM");
      expect(card!.runs[0]!.iterations).toBe(1);
      // 0.10 (implement) + 0.42 (post-mortem)
      expect(card!.runs[0]!.costUsd).toBeCloseTo(0.52);
    });
  });

  describe("era 3 — full feedback-loop outputs", () => {
    it("uses feedback-loop outputs directly", () => {
      const jobId = insertDispatch({
        issueId: "issue-3", issueIdentifier: "AII-3", repo: "org/repo", status: "completed",
      });
      insertFeedbackLoopStep(jobId, {
        approved: true,
        iterations: 1,
        terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.20, implementOutcome: "success", reviewApproved: true }],
      });

      const card = rc.getIssueReportCard("AII-3");
      expect(card!.runs[0]!.approved).toBe(true);
      expect(card!.runs[0]!.iterations).toBe(1);
      expect(card!.runs[0]!.terminationReason).toBe("approved");
      expect(card!.runs[0]!.costUsd).toBeCloseTo(0.20);
      expect(card!.runs[0]!.maxTurnsHits).toBe(0);
    });

    it("adds post-push-review sub-step cost on top of feedback-loop outputs (BAC-27201)", () => {
      const jobId = insertDispatch({
        issueId: "issue-3ppr", issueIdentifier: "AII-3PPR", repo: "org/repo", status: "completed",
      });
      insertFeedbackLoopStep(jobId, {
        approved: true,
        iterations: 1,
        terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.20, reviewCostUsd: 0.05, implementOutcome: "success", reviewApproved: true }],
      });
      // feedback-loop's own outputs.passes never carries the post-push reviewer's cost — that
      // stage runs afterward, as its own step. Its custom sub-steps must still be added on top.
      insertSubStep(jobId, "post-push-review.1", "custom", { approved: true, telemetry: { costUsd: 0.40 } });

      const card = rc.getIssueReportCard("AII-3PPR");
      expect(card!.runs[0]!.iterations).toBe(1);
      expect(card!.runs[0]!.costUsd).toBeCloseTo(0.65);
    });

    it("agrees with formatRunStats' ticket-facing total for the same run (BAC-27201)", async () => {
      const { formatRunStats } = await import("../run-autopsy.js");
      const jobId = insertDispatch({
        issueId: "issue-3parity", issueIdentifier: "AII-3PARITY", repo: "org/repo", status: "completed",
      });
      insertFeedbackLoopStep(jobId, {
        approved: true,
        iterations: 1,
        terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.20, reviewCostUsd: 0.05, implementOutcome: "success", reviewApproved: true }],
      });
      // A superseded review retry attempt — real spend feedback-loop's own outputs.passes
      // never carries (BAC-27134/BAC-27201) — plus the post-push reviewer's review and fix
      // sub-steps, which run as their own step entirely outside feedback-loop.
      insertSubStep(jobId, "review.1.retry1", "review", { approved: false, telemetry: { costUsd: 0.10 } });
      insertSubStep(jobId, "post-push-review.1", "custom", { approved: false, telemetry: { costUsd: 0.30 } });
      insertSubStep(jobId, "post-push-review.fix-1", "custom", { telemetry: { costUsd: 0.15 } });

      const card = rc.getIssueReportCard("AII-3PARITY");
      // 0.20 + 0.05 (pass) + 0.10 (review retry) + 0.30 + 0.15 (post-push review + fix)
      expect(card!.runs[0]!.costUsd).toBeCloseTo(0.80);

      // run-autonomous.ts derives the ticket-facing RunStats from the exact same sources: the
      // feedback-loop pass, plus feedback-loop's own extraCostUsd (retry cost) and the
      // post-push reviewer's own costUsd (review+fix cost) — see the wiring in run-autonomous.ts.
      const md = formatRunStats({
        issueIdentifier: "AII-3PARITY",
        passes: [{ iteration: 1, implementTurns: 1, implementOutcome: "success", costUsd: 0.20, reviewCostUsd: 0.05, reviewApproved: true }],
        plannedFiles: [],
        filesChanged: null,
        extraCostUsd: 0.10 + 0.30 + 0.15,
      });
      const totalLine = md.split("\n").find((l) => l.startsWith("**Total cost:**"));
      const ticketTotal = Number(totalLine!.replace("**Total cost:** $", ""));
      expect(ticketTotal).toBeCloseTo(card!.runs[0]!.costUsd!);
    });

    it("counts maxTurnsHits from passes with implementOutcome=max_turns", () => {
      const jobId = insertDispatch({ issueId: "issue-3b", issueIdentifier: "AII-3B", repo: "org/repo" });
      insertFeedbackLoopStep(jobId, {
        approved: false,
        iterations: 2,
        terminationReason: "max_turns",
        passes: [
          { iteration: 1, costUsd: 0.10, implementOutcome: "max_turns", reviewApproved: null },
          { iteration: 2, costUsd: 0.05, implementOutcome: "max_turns", reviewApproved: null },
        ],
      });

      const card = rc.getIssueReportCard("AII-3B");
      expect(card!.runs[0]!.maxTurnsHits).toBe(2);
      expect(card!.runs[0]!.terminationReason).toBe("max_turns");
    });

    it("skips NULL costUsd passes in total but counts non-null ones", () => {
      const jobId = insertDispatch({ issueId: "issue-3c", issueIdentifier: "AII-3C", repo: "org/repo" });
      insertFeedbackLoopStep(jobId, {
        approved: true,
        iterations: 2,
        terminationReason: "approved",
        passes: [
          { iteration: 1, costUsd: null, implementOutcome: "success", reviewApproved: false },
          { iteration: 2, costUsd: 0.30, implementOutcome: "success", reviewApproved: true },
        ],
      });

      const card = rc.getIssueReportCard("AII-3C");
      // Only the non-null pass contributes
      expect(card!.runs[0]!.costUsd).toBeCloseTo(0.30);
    });

    it("sums reviewCostUsd alongside costUsd per pass, matching the sub-step fallback for equivalent data", () => {
      const jobId = insertDispatch({
        issueId: "issue-3d", issueIdentifier: "AII-3D", repo: "org/rcost2", status: "completed",
      });
      insertFeedbackLoopStep(jobId, {
        approved: true,
        iterations: 1,
        terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.10, reviewCostUsd: 0.20, implementOutcome: "success", reviewApproved: true }],
      });

      const card = rc.getIssueReportCard("AII-3D");
      expect(card!.runs[0]!.costUsd).toBeCloseTo(0.30);
      expect(card!.totals.costUsd).toBeCloseTo(0.30);

      const report = rc.getFleetReport({ days: 365 });
      const r = report.byRepo.find((x) => x.repo === "org/rcost2");
      // The repo cost comes from call rows, so a step-only job adds none.
      expect(r!.costUsd).toBeNull();
      expect(report.planning.unplanned.avgCostUsd).toBeCloseTo(0.30);

      // Equivalent sub-step rows for the same job shape must compute the same total —
      // the fallback and the primary feedback-loop path must never disagree.
      const fallbackJobId = insertDispatch({
        issueId: "issue-3d-fallback", issueIdentifier: "AII-3D-FALLBACK", repo: "org/rcost2fb", status: "completed",
      });
      insertSubStep(fallbackJobId, "implement.1", "implement", { telemetry: { costUsd: 0.10, outcome: "success" } });
      insertSubStep(fallbackJobId, "review.1", "review", { approved: true, telemetry: { costUsd: 0.20 } });
      const fallbackReport = rc.getFleetReport({ days: 365 });
      const fallbackR = fallbackReport.byRepo.find((x) => x.repo === "org/rcost2fb");
      expect(fallbackR!.costUsd).toBeNull();
      // The step cost still feeds the planning cohort's average, which is the guard for
      // the two paths agreeing now that byRepo carries only call cost.
      expect(fallbackReport.planning.unplanned.avgCostUsd).toBeCloseTo(report.planning.unplanned.avgCostUsd!);
    });
  });

  describe("totals and multi-run aggregation", () => {
    it("sums passes across multiple dispatches", () => {
      const j1 = insertDispatch({ issueId: "issue-m", issueIdentifier: "AII-M", repo: "org/repo", status: "failed" });
      insertFeedbackLoopStep(j1, {
        approved: false, iterations: 2, terminationReason: "iterations_exhausted",
        passes: [
          { iteration: 1, costUsd: 0.10, implementOutcome: "success", reviewApproved: false },
          { iteration: 2, costUsd: 0.10, implementOutcome: "success", reviewApproved: false },
        ],
      });
      const j2 = insertDispatch({ issueId: "issue-m", issueIdentifier: "AII-M", repo: "org/repo", status: "completed" });
      insertFeedbackLoopStep(j2, {
        approved: true, iterations: 1, terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.05, implementOutcome: "success", reviewApproved: true }],
      });

      const card = rc.getIssueReportCard("AII-M");
      expect(card!.totals.dispatches).toBe(2);
      expect(card!.totals.passes).toBe(3);
      expect(card!.totals.costUsd).toBeCloseTo(0.25);
      expect(card!.approved).toBe(true);
    });
  });

  describe("planned flag", () => {
    it("is true when there is a planning-phase dispatch", () => {
      insertDispatch({ issueId: "issue-p", issueIdentifier: "AII-P", repo: "org/repo", phase: "planning" });
      insertDispatch({ issueId: "issue-p", issueIdentifier: "AII-P", repo: "org/repo", phase: "implementation" });
      const card = rc.getIssueReportCard("AII-P");
      expect(card!.planned).toBe(true);
    });

    it("is false when there is only an implementation dispatch", () => {
      insertDispatch({ issueId: "issue-p2", issueIdentifier: "AII-P2", repo: "org/repo", phase: "implementation" });
      const card = rc.getIssueReportCard("AII-P2");
      expect(card!.planned).toBe(false);
    });
  });

  describe("merged flag", () => {
    it("is true when reconciliation_queue has a dispatched row for the issue", () => {
      insertDispatch({ issueId: "issue-mg", issueIdentifier: "AII-MG", repo: "org/repo" });
      dedup.getDb()
        .prepare(
          `INSERT INTO reconciliation_queue (issue_id, issue_identifier, pr_number, repo, merge_commit_sha, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("issue-mg", "AII-MG", 42, "org/repo", "abc123", "dispatched", Date.now());

      const card = rc.getIssueReportCard("AII-MG");
      expect(card!.merged).toBe(true);
    });

    it.each([["pending", 200], ["skipped", 201], ["failed", 202]] as const)(
      "is false when reconciliation_queue row has status=%s",
      (status, prNumber) => {
        const id = `issue-mg-${status}`;
        const key = `AII-MG-${status.toUpperCase()}`;
        insertDispatch({ issueId: id, issueIdentifier: key, repo: "org/repo" });
        dedup.getDb()
          .prepare(
            `INSERT INTO reconciliation_queue (issue_id, issue_identifier, pr_number, repo, merge_commit_sha, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, key, prNumber, "org/repo", "", status, Date.now());

        const card = rc.getIssueReportCard(key);
        expect(card!.merged).toBe(false);
      },
    );

    it("is true when the feature roll-up marker exists and reconciliation_queue has no row", () => {
      insertDispatch({ issueId: "issue-mk", issueIdentifier: "AII-MK", repo: "org/repo" });
      mergeUp.markRollUpHandled("org", "repo", "ai-implement/feature/aii-mk");

      const card = rc.getIssueReportCard("AII-MK");
      expect(card!.merged).toBe(true);
    });

    it("counts a multi-issue roll-up marker too", () => {
      insertDispatch({ issueId: "issue-mk-mi", issueIdentifier: "AII-MK-MI", repo: "org/repo" });
      mergeUp.markRollUpHandled("org", "repo", "ai-implement/multi-issue/aii-mk-mi");

      const card = rc.getIssueReportCard("AII-MK-MI");
      expect(card!.merged).toBe(true);
    });

    it("is true for a non-dispatched queue row alongside a marker", () => {
      insertDispatch({ issueId: "issue-mk-skip", issueIdentifier: "AII-MK-SKIP", repo: "org/repo" });
      dedup.getDb()
        .prepare(
          `INSERT INTO reconciliation_queue (issue_id, issue_identifier, pr_number, repo, merge_commit_sha, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("issue-mk-skip", "AII-MK-SKIP", 203, "org/repo", "", "skipped", Date.now());
      mergeUp.markRollUpHandled("org", "repo", "ai-implement/feature/aii-mk-skip");

      const card = rc.getIssueReportCard("AII-MK-SKIP");
      expect(card!.merged).toBe(true);
    });

    it("does not throw and stays unmerged when no dispatch of the issue has a repo", () => {
      insertDispatch({ issueId: "issue-mk-norepo", issueIdentifier: "AII-MK-NOREPO" });

      const card = rc.getIssueReportCard("AII-MK-NOREPO");
      expect(card!.merged).toBe(false);
    });
  });

  describe("escape field", () => {
    it("is null when no pr_merge_capture row exists", () => {
      insertDispatch({ issueId: "issue-e", issueIdentifier: "AII-E", repo: "org/repo" });
      const card = rc.getIssueReportCard("AII-E");
      expect(card!.escape).toBeNull();
    });

    it("returns capture data when the pr_merge_capture row is measured", () => {
      insertDispatch({ issueId: "issue-e2", issueIdentifier: "AII-E2", repo: "org/repo" });
      dedup.getDb()
        .prepare(
          `INSERT INTO pr_merge_capture
             (repo, pr_number, issue_id, approval_ts, commits_human, commits_bot, findings_json, review_escape, captured_at, capture_rule)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("org/repo", 10, "issue-e2", Date.now(), 2, 0, JSON.stringify({ human: 3, "claude-review": 0, codex: 0 }), 1, Date.now(), 2);

      const card = rc.getIssueReportCard("AII-E2");
      expect(card!.escape).not.toBeNull();
      expect(card!.escape!.commitsHuman).toBe(2);
      expect(card!.escape!.commitsBot).toBe(0);
      expect(card!.escape!.findings).toEqual({ human: 3, "claude-review": 0, codex: 0 });
      expect(card!.escape!.reviewEscape).toBe(true);
    });

    it("is null for a row captured under the old rule", () => {
      insertDispatch({ issueId: "issue-e3", issueIdentifier: "AII-E3", repo: "org/repo" });
      dedup.getDb()
        .prepare(
          `INSERT INTO pr_merge_capture
             (repo, pr_number, issue_id, approval_ts, commits_human, commits_bot, findings_json, review_escape, captured_at, capture_rule)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("org/repo", 11, "issue-e3", Date.now(), 2, 0, JSON.stringify({ human: 3 }), 1, Date.now(), null);

      const card = rc.getIssueReportCard("AII-E3");
      expect(card!.escape).toBeNull();
    });

    it("is null for a rule-2 row with no approval", () => {
      insertDispatch({ issueId: "issue-e4", issueIdentifier: "AII-E4", repo: "org/repo" });
      dedup.getDb()
        .prepare(
          `INSERT INTO pr_merge_capture
             (repo, pr_number, issue_id, approval_ts, commits_human, commits_bot, findings_json, review_escape, captured_at, capture_rule)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("org/repo", 12, "issue-e4", null, 2, 0, JSON.stringify({ human: 3 }), 0, Date.now(), 2);

      const card = rc.getIssueReportCard("AII-E4");
      expect(card!.escape).toBeNull();
    });
  });

  describe("runaways in fleet", () => {
    it("lists a seeded 3-failure unmerged issue and omits merged ones", () => {
      const now = Date.now();
      for (let i = 0; i < 3; i++) {
        insertDispatch({
          issueId: "issue-run", issueIdentifier: "AII-RUN", repo: "org/repo",
          status: "failed", dispatchedAt: now - (3 - i) * 1000,
        });
      }
      // Merged issue — should be excluded
      insertDispatch({ issueId: "issue-done", issueIdentifier: "AII-DONE", repo: "org/repo", status: "failed" });
      insertDispatch({ issueId: "issue-done", issueIdentifier: "AII-DONE", repo: "org/repo", status: "failed" });
      insertDispatch({ issueId: "issue-done", issueIdentifier: "AII-DONE", repo: "org/repo", status: "failed" });
      dedup.getDb()
        .prepare(
          `INSERT INTO reconciliation_queue (issue_id, issue_identifier, pr_number, repo, merge_commit_sha, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("issue-done", "AII-DONE", 99, "org/repo", "sha999", Date.now());

      const report = rc.getFleetReport({ days: 365 });
      const identifiers = report.runaways.map((r) => r.issueIdentifier);
      expect(identifiers).toContain("AII-RUN");
      expect(identifiers).not.toContain("AII-DONE");
    });

    it("omits a 3-job issue whose feature roll-up is merged and has no queue row", () => {
      const now = Date.now();
      for (let i = 0; i < 3; i++) {
        insertDispatch({
          issueId: "issue-mrk", issueIdentifier: "AII-MRK", repo: "org/repo",
          status: "completed", dispatchedAt: now - (3 - i) * 1000,
        });
      }
      mergeUp.markRollUpHandled("org", "repo", "ai-implement/feature/aii-mrk");

      const report = rc.getFleetReport({ days: 365 });
      expect(report.runaways.map((r) => r.issueIdentifier)).not.toContain("AII-MRK");
    });

    it("omits a 3-job issue whose multi-issue roll-up is merged", () => {
      const now = Date.now();
      for (let i = 0; i < 3; i++) {
        insertDispatch({
          issueId: "issue-mrk-mi", issueIdentifier: "AII-MRK-MI", repo: "org/repo",
          status: "completed", dispatchedAt: now - (3 - i) * 1000,
        });
      }
      mergeUp.markRollUpHandled("org", "repo", "ai-implement/multi-issue/aii-mrk-mi");

      const report = rc.getFleetReport({ days: 365 });
      expect(report.runaways.map((r) => r.issueIdentifier)).not.toContain("AII-MRK-MI");
    });

    it("keeps a 3-job issue with neither a queue row nor a marker in runaways", () => {
      const now = Date.now();
      for (let i = 0; i < 3; i++) {
        insertDispatch({
          issueId: "issue-nomk", issueIdentifier: "AII-NOMK", repo: "org/repo",
          status: "completed", dispatchedAt: now - (3 - i) * 1000,
        });
      }

      const report = rc.getFleetReport({ days: 365 });
      expect(report.runaways.map((r) => r.issueIdentifier)).toContain("AII-NOMK");
    });
  });

  describe("report reads do not create the settings table (AII-2574)", () => {
    const settingsTable = () => dedup.getDb()
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get();

    it("getIssueReportCard answers and leaves a missing settings table absent", () => {
      insertDispatch({ issueId: "issue-noset", issueIdentifier: "AII-NOSET", repo: "org/repo" });
      // Drop immediately before the call: the template creates `settings`, so without this
      // the test would prove nothing.
      dedup.getDb().exec("DROP TABLE settings");
      expect(settingsTable()).toBeUndefined();

      const card = rc.getIssueReportCard("AII-NOSET");

      expect(card).not.toBeNull();
      // With no marker table there is no roll-up marker, so the issue is unmerged.
      expect(card!.merged).toBe(false);
      expect(settingsTable()).toBeUndefined();
    });

    it("getFleetReport answers and leaves a missing settings table absent", () => {
      const now = Date.now();
      // Three unmerged implementation jobs for one issue reach every fleet marker read: the
      // byRepo merged count, the planning cohort and the runaways filter.
      for (let i = 0; i < 3; i++) {
        insertDispatch({
          issueId: "issue-noset-fleet", issueIdentifier: "AII-NOSET-FLEET", repo: "org/repo",
          status: "completed", dispatchedAt: now - (3 - i) * 1000,
        });
      }
      dedup.getDb().exec("DROP TABLE settings");
      expect(settingsTable()).toBeUndefined();

      const report = rc.getFleetReport({ days: 365 });

      // The issue has no marker, so it stays in runaways — the read answered, unmerged.
      expect(report.runaways.map((r) => r.issueIdentifier)).toContain("AII-NOSET-FLEET");
      expect(settingsTable()).toBeUndefined();
    });

    it("throws on a settings table with no key column rather than hiding the error", () => {
      dedup.getDb().exec("DROP TABLE settings");
      // A table of the right name but the wrong shape is a different database error, not an
      // absent marker table, so the read must not swallow it.
      dedup.getDb().exec("CREATE TABLE settings (value TEXT)");

      expect(() => mergeUp.hasHandledRollUp("org/repo", "AII-BADSHAPE")).toThrow(/no such column/);
    });
  });

  describe("gapfillRounds", () => {
    it("counts comment_gapfill_queue entries linked to the issue PR", () => {
      insertDispatch({
        issueId: "issue-gf", issueIdentifier: "AII-GF", repo: "org/repo",
        prUrl: "https://github.com/org/repo/pull/7",
      });
      dedup.getDb()
        .prepare(
          `INSERT INTO comment_gapfill_queue
             (owner, repo, pr_number, comment_id, commenter, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("org", "repo", 7, 1001, "user", "done", Date.now());

      const card = rc.getIssueReportCard("AII-GF");
      expect(card!.gapfillRounds).toBe(1);
    });
  });

  describe("parked flag", () => {
    it("is true when dedup entry exists and run is not in-flight", () => {
      insertDispatch({ issueId: "issue-pk", issueIdentifier: "AII-PK", repo: "org/repo", status: "failed" });
      dedup.getDb()
        .prepare("INSERT INTO dispatched (issue_id, dispatched_at, issue_identifier) VALUES (?, ?, ?)")
        .run("issue-pk", Date.now(), "AII-PK");

      const card = rc.getIssueReportCard("AII-PK");
      expect(card!.parked).toBe(true);
    });

    it("is false when run is in-flight", () => {
      insertDispatch({ issueId: "issue-pk2", issueIdentifier: "AII-PK2", repo: "org/repo", status: "running" });
      dedup.getDb()
        .prepare("INSERT INTO dispatched (issue_id, dispatched_at, issue_identifier) VALUES (?, ?, ?)")
        .run("issue-pk2", Date.now(), "AII-PK2");

      const card = rc.getIssueReportCard("AII-PK2");
      expect(card!.parked).toBe(false);
    });
  });
});

// ---- getFleetReport tests ----

describe("getFleetReport", () => {
  it("returns empty fleet for empty database", () => {
    const report = rc.getFleetReport({ days: 30 });
    expect(report.byRepo).toEqual([]);
    expect(report.oneShotPct).toBeNull();
    expect(report.eventualPct).toBeNull();
    expect(report.escapeRate).toBeNull();
    expect(report.runaways).toEqual([]);
    expect(report.dataStartsAt).toBeNull();
  });

  describe("byProvider", () => {
    const row = (over: Record<string, unknown>) => ({
      provider: "Mistral", status: 200, error: null, recovered: false, calls: 1, generationId: null,
      tokensIn: null, tokensOut: null, costUsd: null, generationMs: null, ...over,
    });
    const seed = (id: string, model: string, usage: Record<string, unknown>) => {
      dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
        (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
        VALUES (?, 'bp-d', 'implementation', 'p', 1, 'claude', 'openrouter', ?, 'openrouter-api-key', 'succeeded', 1, ?)`)
        .run(id, model, JSON.stringify(usage));
    };
    const seedJob = () => insertDispatch({ issueId: "bp", repo: "org/r", dispatchId: "bp-d" });

    it("compares the providers of one model, counting a refused and recovered try", () => {
      seedJob();
      seed("c1", "m1", { tokensIn: 100, tokensOut: 10, providerUse: [
        row({ status: 429, error: "rate limited", recovered: true }),
        row({ provider: "Baseten", tokensIn: 100, tokensOut: 10, costUsd: 0.25, generationMs: 400 }),
      ] });
      seed("c2", "m1", { tokensIn: 50, tokensOut: 5, providerUse: [
        row({ tokensIn: 50, tokensOut: 5, costUsd: 0.5, generationMs: 100 }),
      ] });
      const { byProvider } = rc.getFleetReport({ days: 365 });
      expect(byProvider).toEqual([
        { model: "m1", provider: "Mistral", calls: 2, failedCalls: 1, recoveredCalls: 1, tokensIn: 50, tokensOut: 5, costUsd: 0.5, generationMs: 100 },
        { model: "m1", provider: "Baseten", calls: 1, failedCalls: 0, recoveredCalls: 0, tokensIn: 100, tokensOut: 10, costUsd: 0.25, generationMs: 400 },
      ]);
    });

    it("keeps a sum null without a value, and orders by model, calls, then provider with null last", () => {
      seedJob();
      seed("c1", "m2", { providerUse: [row({ provider: null }), row({ provider: "Zed" }), row({ provider: "Abe" })] });
      seed("c2", "m1", { providerUse: [row({ provider: "Zed", calls: 3, status: 500, error: "boom" })] });
      const { byProvider } = rc.getFleetReport({ days: 365 });
      expect(byProvider.map(e => [e.model, e.provider, e.calls])).toEqual([
        ["m1", "Zed", 3], ["m2", "Abe", 1], ["m2", "Zed", 1], ["m2", null, 1],
      ]);
      expect(byProvider[0]).toMatchObject({ failedCalls: 3, tokensIn: null, tokensOut: null, costUsd: null, generationMs: null });
    });

    it("counts the cost OpenRouter reported for a failed provider row", () => {
      seedJob();
      seed("c1", "m1", { providerUse: [
        row({ provider: "Mistral", status: 500, error: "boom", costUsd: 0.01 }),
      ] });
      const { byProvider } = rc.getFleetReport({ days: 365 });
      expect(byProvider).toEqual([
        { model: "m1", provider: "Mistral", calls: 1, failedCalls: 1, recoveredCalls: 0, tokensIn: null, tokensOut: null, costUsd: 0.01, generationMs: null },
      ]);
    });

    it("gives [] for an empty window", () => {
      expect(rc.getFleetReport({ days: 30 }).byProvider).toEqual([]);
    });

    it("ignores a call with no or malformed providerUse and leaves byModel as it is", () => {
      seedJob();
      seed("c1", "m1", { tokensIn: 10, providerUse: [row({ tokensIn: 10 })] });
      const before = rc.getFleetReport({ days: 365 });
      seed("c2", "m1", { tokensIn: 7 });
      seed("c3", "m1", { tokensIn: 7, providerUse: [row({ calls: 0 })] });
      seed("c4", "m1", { tokensIn: 7, providerUse: [{ ...row({}), extra: true }] });
      const after = rc.getFleetReport({ days: 365 });
      expect(after.byProvider).toEqual(before.byProvider);
      expect(after.byProvider).toHaveLength(1);
      expect(after.byModel[0].calls).toBe(4);
    });
  });

  it("excludes test-org repos", () => {
    insertDispatch({ issueId: "issue-t", issueIdentifier: "AII-T", repo: "test-org/sandbox", status: "completed" });
    const report = rc.getFleetReport({ days: 365 });
    expect(report.byRepo.map((r) => r.repo)).not.toContain("test-org/sandbox");
  });

  it("excludes rows older than days window", () => {
    const oldTs = Date.now() - 40 * 24 * 60 * 60 * 1000;
    insertDispatch({ issueId: "issue-old", issueIdentifier: "AII-OLD", repo: "org/repo", dispatchedAt: oldTs });
    const report = rc.getFleetReport({ days: 30 });
    expect(report.byRepo.map((r) => r.repo)).not.toContain("org/repo");
  });

  it("starts the data at the oldest job inside the window", () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const cutoff = now - 30 * 86400000;
      insertDispatch({ repo: "org/repo", dispatchedAt: cutoff - 1 });
      const oldest = cutoff + 1000;
      insertDispatch({ repo: "org/repo", dispatchedAt: oldest });
      insertDispatch({ repo: "org/repo", dispatchedAt: cutoff + 2000 });
      insertDispatch({ repo: "org/repo", dispatchedAt: cutoff + 3000 });
      expect(rc.getFleetReport({ days: 30 }).dataStartsAt).toBe(oldest);
    } finally { clock.mockRestore(); }
  });

  it("has no data start when the window has no job", () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      insertDispatch({ repo: "org/repo", dispatchedAt: now - 40 * 86400000 });
      expect(rc.getFleetReport({ days: 30 }).dataStartsAt).toBeNull();
    } finally { clock.mockRestore(); }
  });

  it("ignores test-org, no-repo and other-repo rows when it finds the start", () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const cutoff = now - 30 * 86400000;
      insertDispatch({ repo: "test-org/sandbox", dispatchedAt: cutoff + 100 });
      insertDispatch({ dispatchedAt: cutoff + 200 });
      insertDispatch({ repo: "other/repo", dispatchedAt: cutoff + 300 });
      const oldest = cutoff + 400;
      insertDispatch({ repo: "org/repo", dispatchedAt: oldest });
      expect(rc.getFleetReport({ days: 30, repo: "org/repo" }).dataStartsAt).toBe(oldest);
    } finally { clock.mockRestore(); }
  });

  it("computes per-repo aggregates correctly", () => {
    insertDispatch({ issueId: "ia", issueIdentifier: "AII-A", repo: "org/r", status: "completed" });
    insertDispatch({ issueId: "ib", issueIdentifier: "AII-B", repo: "org/r", status: "failed" });

    const report = rc.getFleetReport({ days: 365 });
    const r = report.byRepo.find((x) => x.repo === "org/r");
    expect(r).toBeDefined();
    expect(r!.jobs).toBe(2);
    expect(r!.issues).toBe(2);
    expect(r!.completed).toBe(1);
    expect(r!.failed).toBe(1);
  });

  it("builds the repo cost from the same calls as the model cost, planning included", () => {
    // One repo with a planning job, an implementation job and a job that has call
    // rows but no step_log rows, so jobPassStats is null for it.
    insertDispatch({ issueId: "plan-issue", issueIdentifier: "AII-PLAN", repo: "acme/mixed", phase: "planning", dispatchId: "plan-job" });
    insertDispatch({ issueId: "impl-issue", issueIdentifier: "AII-IMPL", repo: "acme/mixed", phase: "implementation", dispatchId: "impl-job" });
    insertDispatch({ issueId: "call-issue", issueIdentifier: "AII-CALL", repo: "acme/mixed", phase: "implementation", dispatchId: "call-job" });
    const insert = dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, ?, 'test', 1, 'codex', 'openai', ?, 'test', 'succeeded', 1, ?)`);
    insert.run("plan-call", "plan-job", "planning", "reported-model", JSON.stringify({ tokensIn: 10, tokensOut: 2, costUsd: 0.5, costStatus: "reported" }));
    insert.run("impl-call", "impl-job", "implementation", "reported-model", JSON.stringify({ tokensIn: 10, tokensOut: 2, costUsd: 0.25, costStatus: "reported" }));
    insert.run("call-reported", "call-job", "implementation", "reported-model", JSON.stringify({ tokensIn: 10, tokensOut: 2, costUsd: 0.1, costStatus: "reported" }));
    insert.run("call-estimated", "call-job", "implementation", "priced-model", JSON.stringify({ tokensIn: 100, tokensOut: 10, costStatus: "unavailable" }));
    const prices = [{ model: "priced-model", inputUsd: "0.01", outputUsd: "0.02", cacheReadUsd: "0", cacheWriteUsd: "0" }];

    const report = rc.getFleetReport({ days: 365 }, prices);
    const repoCost = report.byRepo.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);
    const repoEstimate = report.byRepo.reduce((sum, r) => sum + (r.estimatedCostUsd ?? 0), 0);
    const modelCost = report.byModel.reduce((sum, m) => sum + (m.costUsd ?? 0), 0);
    const modelEstimate = report.byModel.reduce((sum, m) => sum + (m.estimatedCostUsd ?? 0), 0);
    expect(repoCost).toBeCloseTo(modelCost);
    expect(repoEstimate).toBeCloseTo(modelEstimate);
    expect(repoCost).toBeGreaterThan(0);
    expect(repoEstimate).toBeGreaterThan(0);

    // The call-only job's cost reaches the repo despite having no step_log rows.
    const repo = report.byRepo.find((r) => r.repo === "acme/mixed")!;
    expect(repo.costUsd).toBeCloseTo(0.85);
    expect(repo.estimatedCostUsd).toBeCloseTo(1.2);
  });

  it("sums review sub-step cost alongside implement cost in the per-repo total (sub-step fallback path)", () => {
    const jobId = insertDispatch({
      issueId: "issue-cost", issueIdentifier: "AII-COST", repo: "org/rcost", status: "completed",
    });
    insertSubStep(jobId, "implement.1", "implement", { telemetry: { costUsd: 0.10, outcome: "success" } });
    insertSubStep(jobId, "review.1", "review", { approved: true, telemetry: { costUsd: 0.20 } });

    const report = rc.getFleetReport({ days: 365 });
    const r = report.byRepo.find((x) => x.repo === "org/rcost");
    // A job with step rows but no call rows adds no repo cost.
    expect(r!.costUsd).toBeNull();
    expect(r!.estimatedCostUsd).toBeNull();
  });

  it("includes post-push-review custom sub-step cost in the fleet total, unaffected pass count (BAC-27201)", () => {
    const jobId = insertDispatch({
      issueId: "issue-ppr-fleet", issueIdentifier: "AII-PPR-FLEET", repo: "org/rppr", status: "completed",
    });
    insertSubStep(jobId, "implement.1", "implement", { telemetry: { costUsd: 0.10, outcome: "success" } });
    insertSubStep(jobId, "review.1", "review", { approved: true, telemetry: { costUsd: 0.05 } });
    insertSubStep(jobId, "post-push-review.1", "custom", { approved: true, telemetry: { costUsd: 0.40 } });

    const report = rc.getFleetReport({ days: 365 });
    const r = report.byRepo.find((x) => x.repo === "org/rppr");
    expect(r!.costUsd).toBeNull();
    expect(r!.avgPasses).toBeCloseTo(1);
  });

  it("adds a stored generation cost to the feedback-loop fleet cost without changing approval (AII-2248)", () => {
    const jobId = insertDispatch({
      issueId: "issue-gen-fl", issueIdentifier: "AII-GEN-FL", repo: "org/rgenfl", dispatchId: "gen-fl", status: "completed",
    });
    insertFeedbackLoopStep(jobId, {
      approved: true, iterations: 1, terminationReason: "approved",
      passes: [{ iteration: 1, costUsd: 0.10, reviewCostUsd: 0.05, implementOutcome: "success", reviewApproved: true }],
    });
    insertAttribution("gen-fl-call", "gen-fl", "openrouter", {
      costUsd: 0.02, costStatus: "reported", costSource: "openrouter-generation",
    });

    const report = rc.getFleetReport({ days: 365 });
    const r = report.byRepo.find((x) => x.repo === "org/rgenfl");
    expect(r!.costUsd).toBeCloseTo(0.02);
    expect(r!.avgPasses).toBeCloseTo(1);
    expect(report.byModel.find((m) => m.model === "test-model")).toMatchObject({
      costUsd: 0.02, approvedJobs: 1, approvedPct: 1, avgPasses: 1,
    });
  });

  it("adds a stored generation cost to the sub-step fleet cost without changing approval (AII-2248)", () => {
    const jobId = insertDispatch({
      issueId: "issue-gen-sub", issueIdentifier: "AII-GEN-SUB", repo: "org/rgensub", dispatchId: "gen-sub", status: "completed",
    });
    insertSubStep(jobId, "implement.1", "implement", { telemetry: { costUsd: 0.10, outcome: "success" } });
    insertSubStep(jobId, "review.1", "review", { approved: true, telemetry: { costUsd: 0.20 } });
    insertAttribution("gen-sub-call", "gen-sub", "openrouter", {
      costUsd: 0.02, costStatus: "reported", costSource: "openrouter-generation",
    });

    const report = rc.getFleetReport({ days: 365 });
    const r = report.byRepo.find((x) => x.repo === "org/rgensub");
    expect(r!.costUsd).toBeCloseTo(0.02);
    expect(r!.avgPasses).toBeCloseTo(1);
    expect(report.byModel.find((m) => m.model === "test-model")).toMatchObject({
      costUsd: 0.02, approvedJobs: 1, approvedPct: 1, avgPasses: 1,
    });
  });

  it("adds a stored generation cost on the extra-only path and keeps post-push approval (AII-2248)", () => {
    const jobId = insertDispatch({
      issueId: "issue-gen-extra", issueIdentifier: "AII-GEN-EXTRA", repo: "org/rgenextra", dispatchId: "gen-extra", status: "completed",
    });
    insertSubStep(jobId, "post-push-review.1", "custom", { approved: true, telemetry: { costUsd: 0.40 } });
    insertAttribution("gen-extra-call", "gen-extra", "openrouter", {
      costUsd: 0.02, costStatus: "reported", costSource: "openrouter-generation",
    });

    const report = rc.getFleetReport({ days: 365 });
    const r = report.byRepo.find((x) => x.repo === "org/rgenextra");
    expect(r!.costUsd).toBeCloseTo(0.02);
    // The synthetic extra-only record keeps its post-push approval and never invents passes.
    expect(r!.avgPasses).toBeNull();
    expect(report.eventualPct).toBeCloseTo(1);
  });

  it("uses the final post-push aggregate row for approval while pricing per-reviewer rows once", () => {
    const jobId = insertDispatch({
      issueId: "issue-ppr-reviewers", issueIdentifier: "AII-PPR-REVIEWERS", repo: "org/rpprreviewers", status: "completed",
    });
    insertSubStep(jobId, "post-push-review.1.gap-analysis", "custom", { approved: true, telemetry: { costUsd: 0.10 } });
    insertSubStep(jobId, "post-push-review.1.code-review", "custom", { approved: false, telemetry: { costUsd: 0.20 } });
    insertSubStep(jobId, "post-push-review.1", "custom", { approved: true });

    const report = rc.getFleetReport({ days: 365 });
    const r = report.byRepo.find((x) => x.repo === "org/rpprreviewers");
    expect(r!.costUsd).toBeNull();
    expect(report.eventualPct).toBeCloseTo(1.0);
  });

  it("counts a job with only post-push-review sub-steps (no feedback-loop or implement/review rows at all) toward the fleet cost total (BAC-27201)", () => {
    const jobId = insertDispatch({
      issueId: "issue-ppr-only", issueIdentifier: "AII-PPR-ONLY", repo: "org/rppronly", status: "completed",
    });
    // No feedback-loop row and no implement/review sub-steps — jobPassStats' sub-step
    // fallback query returns zero rows. Its cost must still reach the fleet total instead of
    // being dropped by an early `return null` that ran before `extra` was applied.
    insertSubStep(jobId, "post-push-review.1", "custom", { approved: true, telemetry: { costUsd: 0.40 } });

    const report = rc.getFleetReport({ days: 365 });
    const r = report.byRepo.find((x) => x.repo === "org/rppronly");
    expect(r!.costUsd).toBeNull();
    // The synthetic fallback's placeholder `passes: 0` must not count toward avgPasses —
    // with no other job in this repo, the denominator stays at zero (null), not 0 (BAC-27201 round 2).
    expect(r!.avgPasses).toBeNull();
  });

  it("does not dilute avgPasses or undercount eventualPct with a post-push-review-only approved job alongside a normal 1-pass job (BAC-27201 round 2)", () => {
    const normalJob = insertDispatch({
      issueId: "issue-normal", issueIdentifier: "AII-NORMAL", repo: "org/rmixed", status: "completed",
    });
    insertFeedbackLoopStep(normalJob, {
      approved: true,
      iterations: 1,
      terminationReason: "approved",
      passes: [{ iteration: 1, costUsd: 0.10, reviewCostUsd: 0.05, implementOutcome: "success", reviewApproved: true }],
    });

    const pprOnlyJob = insertDispatch({
      issueId: "issue-ppr-mixed", issueIdentifier: "AII-PPR-MIXED", repo: "org/rmixed", status: "completed",
    });
    // No feedback-loop row and no implement/review sub-steps — only a post-push-review pass
    // that the reviewer itself approved. jobPassStats' synthetic fallback must not report this
    // as 0 passes counted toward avgPasses, nor as unapproved for eventualPct.
    insertSubStep(pprOnlyJob, "post-push-review.1", "custom", { approved: true, telemetry: { costUsd: 0.40 } });

    const report = rc.getFleetReport({ days: 365 });
    const r = report.byRepo.find((x) => x.repo === "org/rmixed");
    expect(r!.avgPasses).toBeCloseTo(1);
    expect(report.eventualPct).toBeCloseTo(1.0);
  });

  describe("one-shot percentage", () => {
    it("counts only jobs with loop data", () => {
      // Job with feedback-loop: approved in 1 pass
      const j1 = insertDispatch({ issueId: "os1", issueIdentifier: "AII-OS1", repo: "org/r", status: "completed" });
      insertFeedbackLoopStep(j1, {
        approved: true, iterations: 1, terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.01, implementOutcome: "success", reviewApproved: true }],
      });

      // Job with NO loop data (legacy) — excluded from denominator
      insertDispatch({ issueId: "os2", issueIdentifier: "AII-OS2", repo: "org/r", status: "completed" });

      const report = rc.getFleetReport({ days: 365 });
      // Only 1 issue has loop data; 1 of 1 is one-shot → 100%
      expect(report.oneShotPct).toBeCloseTo(1.0);
    });

    it("is null when no issues have loop data", () => {
      insertDispatch({ issueId: "nld", issueIdentifier: "AII-NLD", repo: "org/r", status: "completed" });
      const report = rc.getFleetReport({ days: 365 });
      expect(report.oneShotPct).toBeNull();
    });

    it("is 0 when first dispatch required multiple passes", () => {
      const j1 = insertDispatch({ issueId: "mp", issueIdentifier: "AII-MP", repo: "org/r", status: "completed" });
      insertFeedbackLoopStep(j1, {
        approved: true, iterations: 2, terminationReason: "approved",
        passes: [
          { iteration: 1, costUsd: 0.10, implementOutcome: "success", reviewApproved: false },
          { iteration: 2, costUsd: 0.05, implementOutcome: "success", reviewApproved: true },
        ],
      });
      const report = rc.getFleetReport({ days: 365 });
      expect(report.oneShotPct).toBeCloseTo(0.0);
    });

    it("excludes from denominator when first-pass approval is unknowable (null reviewApproved, no review.1 sub-step)", () => {
      // Job with loop data but no first-pass approval info — oneShot must be null, excluded from denominator
      const j1 = insertDispatch({ issueId: "unk1", issueIdentifier: "AII-UNK1", repo: "org/r", status: "completed" });
      insertFeedbackLoopStep(j1, {
        approved: true, iterations: 1, terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.01, implementOutcome: "success", reviewApproved: null }],
      });

      // Job with known first-pass approval
      const j2 = insertDispatch({ issueId: "unk2", issueIdentifier: "AII-UNK2", repo: "org/r", status: "completed" });
      insertFeedbackLoopStep(j2, {
        approved: true, iterations: 1, terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.01, implementOutcome: "success", reviewApproved: true }],
      });

      const report = rc.getFleetReport({ days: 365 });
      // j1 excluded from denominator (first-pass approval unknown); j2 included → 1/1 = 100%
      // If j1 were counted as a failure: 1/2 = 50%
      expect(report.oneShotPct).toBeCloseTo(1.0);
    });

    it("uses review.1 sub-step as fallback when passes[0].reviewApproved is absent", () => {
      // Feedback-loop step without reviewApproved but review.1 sub-step is present
      const j1 = insertDispatch({ issueId: "r1fb", issueIdentifier: "AII-R1FB", repo: "org/r", status: "completed" });
      insertFeedbackLoopStep(j1, {
        approved: true, iterations: 1, terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.01, implementOutcome: "success", reviewApproved: null }],
      });
      insertSubStep(j1, "review.1", "review", { approved: true });

      const report = rc.getFleetReport({ days: 365 });
      // review.1 sub-step settles first-pass approval → included in denominator as one-shot
      expect(report.oneShotPct).toBeCloseTo(1.0);
    });

    it("excludes from denominator when sub-step path has no review.1", () => {
      // Sub-step job where the only review step is not review.1
      const j1 = insertDispatch({ issueId: "nor1", issueIdentifier: "AII-NOR1", repo: "org/r", status: "completed" });
      insertSubStep(j1, "implement.1", "implement", { telemetry: { costUsd: 0.10, outcome: "success" } });
      insertSubStep(j1, "review.2", "review", { approved: true }); // review.2, not review.1

      // Job with review.1
      const j2 = insertDispatch({ issueId: "hasr1", issueIdentifier: "AII-HASR1", repo: "org/r", status: "completed" });
      insertSubStep(j2, "implement.1", "implement", { telemetry: { costUsd: 0.10, outcome: "success" } });
      insertSubStep(j2, "review.1", "review", { approved: true });

      const report = rc.getFleetReport({ days: 365 });
      // j1 has no review.1 → excluded from denominator; j2 → denominator=1, numerator=1 → 100%
      expect(report.oneShotPct).toBeCloseTo(1.0);
    });

    it("counts re-dispatches of the same issue as separate jobs", () => {
      // Two dispatches for the same issue: first not one-shot, second one-shot.
      // Per-job (correct): 2 eligible, 1 one-shot → 50%.
      // Per-issue-first-job (old bug): 1 eligible (first), 0 one-shot → 0%.
      const j1 = insertDispatch({ issueId: "multi-i", issueIdentifier: "AII-MULTI", repo: "org/r", status: "completed" });
      insertFeedbackLoopStep(j1, {
        approved: true, iterations: 2, terminationReason: "approved",
        passes: [
          { iteration: 1, costUsd: 0.05, implementOutcome: "success", reviewApproved: false },
          { iteration: 2, costUsd: 0.05, implementOutcome: "success", reviewApproved: true },
        ],
      });
      const j2 = insertDispatch({ issueId: "multi-i", issueIdentifier: "AII-MULTI", repo: "org/r", status: "completed" });
      insertFeedbackLoopStep(j2, {
        approved: true, iterations: 1, terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.05, implementOutcome: "success", reviewApproved: true }],
      });

      const report = rc.getFleetReport({ days: 365 });
      // 2 eligible jobs, 1 one-shot → 50%; would be 0% if only the first job counted
      expect(report.oneShotPct).toBeCloseTo(0.5);
    });
  });

  describe("planning cohort", () => {
    it("classifies planned vs unplanned by planning dispatch before first impl dispatch", () => {
      const base = Date.now() - 10000;
      // Planned: planning dispatch before impl
      insertDispatch({ issueId: "plan-issue", issueIdentifier: "AII-PL", repo: "org/r", phase: "planning", dispatchedAt: base });
      const j1 = insertDispatch({ issueId: "plan-issue", issueIdentifier: "AII-PL", repo: "org/r", phase: "implementation", dispatchedAt: base + 1000, status: "completed" });
      insertFeedbackLoopStep(j1, {
        approved: true, iterations: 1, terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.10, implementOutcome: "success", reviewApproved: true }],
      });

      // Unplanned: impl only
      const j2 = insertDispatch({ issueId: "noplan-issue", issueIdentifier: "AII-NP", repo: "org/r", phase: "implementation", dispatchedAt: base + 2000, status: "completed" });
      insertFeedbackLoopStep(j2, {
        approved: true, iterations: 2, terminationReason: "approved",
        passes: [
          { iteration: 1, costUsd: 0.05, implementOutcome: "success", reviewApproved: false },
          { iteration: 2, costUsd: 0.05, implementOutcome: "success", reviewApproved: true },
        ],
      });

      const report = rc.getFleetReport({ days: 365 });
      expect(report.planning.planned.jobs).toBe(1);
      expect(report.planning.planned.oneShotPct).toBeCloseTo(1.0);
      expect(report.planning.unplanned.jobs).toBe(1);
      expect(report.planning.unplanned.oneShotPct).toBeCloseTo(0.0);
    });

    it("assigns each dispatch to its cohort based on whether planning preceded that dispatch", () => {
      // Issue "PL-LATE": impl dispatch 1 at base (before planning), planning at base+1000,
      // impl dispatch 2 at base+2000 (after planning).
      // Per-dispatch (correct): dispatch 1 → unplanned, dispatch 2 → planned.
      // Per-issue (old bug): firstImplAt=base, planAt=base+1000 > base → whole issue unplanned;
      //   both dispatches would land in unplanned, leaving planned.jobs=0.
      const base = Date.now() - 20000;
      const j1 = insertDispatch({ issueId: "pllate", issueIdentifier: "AII-PLLATE", repo: "org/r",
        phase: "implementation", dispatchedAt: base, status: "completed" });
      insertFeedbackLoopStep(j1, {
        approved: true, iterations: 2, terminationReason: "approved",
        passes: [
          { iteration: 1, costUsd: 0.05, implementOutcome: "success", reviewApproved: false },
          { iteration: 2, costUsd: 0.05, implementOutcome: "success", reviewApproved: true },
        ],
      });
      insertDispatch({ issueId: "pllate", issueIdentifier: "AII-PLLATE", repo: "org/r",
        phase: "planning", dispatchedAt: base + 1000 });
      const j2 = insertDispatch({ issueId: "pllate", issueIdentifier: "AII-PLLATE", repo: "org/r",
        phase: "implementation", dispatchedAt: base + 2000, status: "completed" });
      insertFeedbackLoopStep(j2, {
        approved: true, iterations: 1, terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.05, implementOutcome: "success", reviewApproved: true }],
      });

      const report = rc.getFleetReport({ days: 365 });
      expect(report.planning.planned.jobs).toBe(1);   // j2 only
      expect(report.planning.unplanned.jobs).toBe(1); // j1 only
      expect(report.planning.planned.oneShotPct).toBeCloseTo(1.0);   // j2 was one-shot
      expect(report.planning.unplanned.oneShotPct).toBeCloseTo(0.0); // j1 was not one-shot
    });

    it("counts an issue with a roll-up marker and no queue row in its cohort mergedPct", () => {
      const base = Date.now() - 10000;
      const j = insertDispatch({ issueId: "plan-mk", issueIdentifier: "AII-PMK", repo: "org/r",
        phase: "implementation", dispatchedAt: base, status: "completed" });
      insertFeedbackLoopStep(j, {
        approved: true, iterations: 1, terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 0.10, implementOutcome: "success", reviewApproved: true }],
      });
      mergeUp.markRollUpHandled("org", "r", "ai-implement/feature/aii-pmk");

      const report = rc.getFleetReport({ days: 365 });
      expect(report.planning.unplanned.jobs).toBe(1);
      expect(report.planning.unplanned.mergedPct).toBeCloseTo(1.0);
    });

    it("counts a non-dispatched queue row plus a marker in mergedPct", () => {
      const base = Date.now() - 10000;
      insertDispatch({ issueId: "plan-mk-skip", issueIdentifier: "AII-PMKSKIP", repo: "org/r",
        phase: "implementation", dispatchedAt: base, status: "completed" });
      dedup.getDb()
        .prepare(
          `INSERT INTO reconciliation_queue (issue_id, issue_identifier, pr_number, repo, merge_commit_sha, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("plan-mk-skip", "AII-PMKSKIP", 204, "org/r", "", "skipped", Date.now());
      mergeUp.markRollUpHandled("org", "r", "ai-implement/feature/aii-pmkskip");

      const report = rc.getFleetReport({ days: 365 });
      expect(report.planning.unplanned.jobs).toBe(1);
      expect(report.planning.unplanned.mergedPct).toBeCloseTo(1.0);
    });
  });

  describe("escape rate", () => {
    function insertCapture(opts: {
      prNumber: number;
      issueId: string;
      reviewEscape: number;
      captureRule: number | null;
      approvalTs: number | null;
    }): void {
      dedup.getDb()
        .prepare(
          `INSERT INTO pr_merge_capture
             (repo, pr_number, issue_id, approval_ts, commits_human, commits_bot, findings_json, review_escape, captured_at, capture_rule)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("org/r", opts.prNumber, opts.issueId, opts.approvalTs, 0, 0, "{}", opts.reviewEscape, Date.now(), opts.captureRule);
    }

    it("returns the escape fraction over measured merges only", () => {
      insertDispatch({ issueId: "esc-a", issueIdentifier: "AII-ESCA", repo: "org/r" });
      insertDispatch({ issueId: "esc-b", issueIdentifier: "AII-ESCB", repo: "org/r" });
      insertDispatch({ issueId: "esc-c", issueIdentifier: "AII-ESCC", repo: "org/r" });

      insertCapture({ prNumber: 1, issueId: "esc-a", reviewEscape: 1, captureRule: 2, approvalTs: Date.now() });
      insertCapture({ prNumber: 2, issueId: "esc-b", reviewEscape: 0, captureRule: 2, approvalTs: Date.now() });
      // Not measured: an old row with no capture rule.
      insertCapture({ prNumber: 3, issueId: "esc-c", reviewEscape: 1, captureRule: null, approvalTs: Date.now() });

      const report = rc.getFleetReport({ days: 365 });
      expect(report.escapeRate).toBeCloseTo(0.5);
    });

    it("is null when no capture is measured", () => {
      insertDispatch({ issueId: "esc-n1", issueIdentifier: "AII-ESCN1", repo: "org/r" });
      insertDispatch({ issueId: "esc-n2", issueIdentifier: "AII-ESCN2", repo: "org/r" });
      insertDispatch({ issueId: "esc-n3", issueIdentifier: "AII-ESCN3", repo: "org/r" });

      // Old row with no recorded rule.
      insertCapture({ prNumber: 10, issueId: "esc-n1", reviewEscape: 1, captureRule: null, approvalTs: Date.now() });
      // Current rule, but no approval to measure from.
      insertCapture({ prNumber: 11, issueId: "esc-n2", reviewEscape: 1, captureRule: 2, approvalTs: null });
      // Earlier rule, approved.
      insertCapture({ prNumber: 12, issueId: "esc-n3", reviewEscape: 0, captureRule: 1, approvalTs: Date.now() });

      const report = rc.getFleetReport({ days: 365 });
      expect(report.escapeRate).toBeNull();
    });

    it("counts a later rule as measured", () => {
      insertDispatch({ issueId: "esc-l1", issueIdentifier: "AII-ESCL1", repo: "org/r" });
      insertDispatch({ issueId: "esc-l2", issueIdentifier: "AII-ESCL2", repo: "org/r" });

      insertCapture({ prNumber: 1, issueId: "esc-l1", reviewEscape: 1, captureRule: 3, approvalTs: Date.now() });
      insertCapture({ prNumber: 2, issueId: "esc-l2", reviewEscape: 0, captureRule: 2, approvalTs: Date.now() });

      const report = rc.getFleetReport({ days: 365 });
      expect(report.escapeRate).toBeCloseTo(0.5);
    });

    it("returns a measured zero escape as 0", () => {
      insertDispatch({ issueId: "esc-z", issueIdentifier: "AII-ESCZ", repo: "org/r" });
      insertCapture({ prNumber: 1, issueId: "esc-z", reviewEscape: 0, captureRule: 2, approvalTs: Date.now() });

      const report = rc.getFleetReport({ days: 365 });
      expect(report.escapeRate).toBe(0);
    });
  });

  describe("failed count semantics", () => {
    it("counts review_failed as failed and excludes timed_out", () => {
      insertDispatch({ issueId: "fa", issueIdentifier: "AII-FA", repo: "org/rfail", status: "failed" });
      insertDispatch({ issueId: "fb", issueIdentifier: "AII-FB", repo: "org/rfail", status: "review_failed" });
      insertDispatch({ issueId: "fc", issueIdentifier: "AII-FC", repo: "org/rfail", status: "timed_out" });
      insertDispatch({ issueId: "fd", issueIdentifier: "AII-FD", repo: "org/rfail", status: "review_failed" });

      const report = rc.getFleetReport({ days: 365 });
      const r = report.byRepo.find((x) => x.repo === "org/rfail");
      // failed(1) + review_failed(2) = 3; timed_out must not be counted
      expect(r!.failed).toBe(3);
    });
  });

  describe("merged count semantics", () => {
    it("counts distinct issues (not dispatch jobs) for merged", () => {
      insertDispatch({ issueId: "mg-a", issueIdentifier: "AII-MGA", repo: "org/rmg", status: "failed" });
      insertDispatch({ issueId: "mg-a", issueIdentifier: "AII-MGA", repo: "org/rmg", status: "completed" });
      insertDispatch({ issueId: "mg-b", issueIdentifier: "AII-MGB", repo: "org/rmg", status: "completed" });
      dedup.getDb()
        .prepare(
          `INSERT INTO reconciliation_queue (issue_id, issue_identifier, pr_number, repo, merge_commit_sha, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("mg-a", "AII-MGA", 55, "org/rmg", "sha55", "dispatched", Date.now());

      const report = rc.getFleetReport({ days: 365 });
      const r = report.byRepo.find((x) => x.repo === "org/rmg");
      expect(r!.merged).toBe(1);
      expect(r!.issues).toBe(2);
    });

    it("adds a parent issue with a feature roll-up marker and no queue row", () => {
      const now = Date.now();
      insertDispatch({ issueId: "mg-parent", issueIdentifier: "AII-MGPARENT", repo: "org/rmgp", phase: "planning", status: "completed", dispatchedAt: now - 3000 });
      insertDispatch({ issueId: "mg-parent", issueIdentifier: "AII-MGPARENT", repo: "org/rmgp", phase: "implementation", status: "completed", dispatchedAt: now - 2000 });
      insertDispatch({ issueId: "mg-parent", issueIdentifier: "AII-MGPARENT", repo: "org/rmgp", phase: "implementation", status: "completed", dispatchedAt: now - 1000 });
      mergeUp.markRollUpHandled("org", "rmgp", "ai-implement/feature/aii-mgparent");

      const report = rc.getFleetReport({ days: 365 });
      const r = report.byRepo.find((x) => x.repo === "org/rmgp");
      expect(r!.merged).toBe(1);
    });

    it("counts a multi-issue roll-up marker in the repo count", () => {
      insertDispatch({ issueId: "mg-parent-mi", issueIdentifier: "AII-MGMI", repo: "org/rmgmi", phase: "implementation", status: "completed" });
      mergeUp.markRollUpHandled("org", "rmgmi", "ai-implement/multi-issue/aii-mgmi");

      const report = rc.getFleetReport({ days: 365 });
      const r = report.byRepo.find((x) => x.repo === "org/rmgmi");
      expect(r!.merged).toBe(1);
    });

    it("counts a skipped queue row plus a marker once", () => {
      insertDispatch({ issueId: "mg-skip", issueIdentifier: "AII-MGSKIP", repo: "org/rmgskip", phase: "implementation", status: "completed" });
      dedup.getDb()
        .prepare(
          `INSERT INTO reconciliation_queue (issue_id, issue_identifier, pr_number, repo, merge_commit_sha, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("mg-skip", "AII-MGSKIP", 56, "org/rmgskip", "", "skipped", Date.now());
      mergeUp.markRollUpHandled("org", "rmgskip", "ai-implement/feature/aii-mgskip");

      const report = rc.getFleetReport({ days: 365 });
      const r = report.byRepo.find((x) => x.repo === "org/rmgskip");
      expect(r!.merged).toBe(1);
    });

    it("counts a dispatched row plus a marker once", () => {
      insertDispatch({ issueId: "mg-both", issueIdentifier: "AII-MGBOTH", repo: "org/rmgboth", phase: "implementation", status: "completed" });
      dedup.getDb()
        .prepare(
          `INSERT INTO reconciliation_queue (issue_id, issue_identifier, pr_number, repo, merge_commit_sha, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("mg-both", "AII-MGBOTH", 57, "org/rmgboth", "sha57", "dispatched", Date.now());
      mergeUp.markRollUpHandled("org", "rmgboth", "ai-implement/feature/aii-mgboth");

      const report = rc.getFleetReport({ days: 365 });
      const r = report.byRepo.find((x) => x.repo === "org/rmgboth");
      expect(r!.merged).toBe(1);
    });
  });

  describe("feedback-loop row filters", () => {
    it("excludes feedback-loop rows with empty outputs_json and falls back to sub-steps", () => {
      const j = insertDispatch({
        issueId: "fe", issueIdentifier: "AII-FE", repo: "org/rfe", status: "completed",
      });
      dedup.getDb()
        .prepare(
          `INSERT INTO step_log (job_id, step_id, step_type, status, started_at, inputs_json, outputs_json)
           VALUES (?, 'feedback-loop', 'custom', 'passed', '2024-01-01T00:00:00Z', '{}', '{}')`,
        )
        .run(j);
      insertSubStep(j, "implement.1", "implement", { telemetry: { costUsd: 0.10, outcome: "success" } });
      insertSubStep(j, "review.1", "review", { approved: true });

      const report = rc.getFleetReport({ days: 365 });
      const r = report.byRepo.find((x) => x.repo === "org/rfe");
      expect(r!.avgPasses).toBeCloseTo(1.0);
    });
  });

  it("estimates every call at list price and counts missing and tier-unknown calls", () => {
    insertDispatch({ repo: "acme/repo", dispatchId: "list-price" });
    const insert = dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, 'list-price', 'implementation', 'test', 1, 'codex', 'openai', ?, 'test', 'succeeded', 1, ?)`);
    // A reported call at the tier minimum pays the tier: 100*10 + 10*20.
    insert.run("reported", "tiered", JSON.stringify({
      tokensIn: 100, tokensOut: 10, costUsd: 1, costStatus: "reported", requestUsage: [[100, 0, 0, 10]],
    }));
    // An unavailable call above the minimum also pays the tier: 150*10 + 10*20.
    insert.run("above", "tiered", JSON.stringify({
      tokensIn: 150, tokensOut: 10, costStatus: "unavailable", requestUsage: [[150, 0, 0, 10]],
    }));
    // An unavailable call below the minimum pays base rates: 50*1 + 10*2.
    insert.run("below", "tiered", JSON.stringify({ tokensIn: 50, tokensOut: 10, costStatus: "unavailable" }));
    // An unavailable call at the minimum with no request usage cannot be priced per request.
    insert.run("unknown", "tiered", JSON.stringify({ tokensIn: 100, tokensOut: 10, costStatus: "unavailable" }));
    // An empty request list is absent too: tokens no stored request accounts for may reach the tier.
    insert.run("empty", "tiered", JSON.stringify({
      tokensIn: 100, tokensOut: 10, costStatus: "unavailable", requestUsage: [],
    }));

    // ModelPrices.current-shaped rows: the report reads the optional tier directly.
    const prices: ModelPrice[] = [{
      model: "tiered", version: "2026-10-29", effectiveFrom: "2026-10-29T10:34:56.000Z",
      inputUsd: "1", outputUsd: "2", cacheReadUsd: "0", cacheWriteUsd: "0",
      tier: { minPromptTokens: 100, inputUsd: "10", outputUsd: "20", cacheReadUsd: "0", cacheWriteUsd: "0" },
    }];
    const model = rc.getFleetReport({}, prices).byModel.find((m) => m.model === "tiered")!;
    // A reported call contributes to both costUsd and listPriceCostUsd; tier and base calls both add.
    expect(model.costUsd).toBe(1);
    expect(model.listPriceCostUsd).toBe(2970);
    expect(model.estimatedCostUsd).toBe(1770);
    expect(model.listPriceMissingCalls).toBe(0);
    // The calls with absent or empty request rows at the minimum add no estimate.
    expect(model.tierUnknownCalls).toBe(2);
    // No price row at all: no estimates, every call missing, and no measured zero.
    const without = rc.getFleetReport({}).byModel.find((m) => m.model === "tiered")!;
    expect(without).toMatchObject({ listPriceCostUsd: null, listPriceMissingCalls: 5, tierUnknownCalls: 0 });
  });
});

describe("getIssueReportCard restate (AII-1129)", () => {
  async function admitPlanning(dispatchId: string, lifecycleOwner: { kind: "legacy" } | { kind: "restate"; attemptId: string }) {
    const admission = await import("../dispatch-admission.js");
    const res = admission.acquire({
      dispatchId,
      mappingKey: "m",
      scope: { kind: "issue", issueScope: "s", issueId: `issue-${dispatchId}` },
      kind: "planning",
      backend: "fly-machines",
      lifecycleOwner,
      cap: 5,
    });
    expect(res.ok).toBe(true);
    return admission;
  }

  it("returns null for a planning row with a real Legacy admission (AII-1425)", async () => {
    await admitPlanning("plan-legacy", { kind: "legacy" });
    insertDispatch({ issueIdentifier: "AII-PL", phase: "planning", dispatchId: "plan-legacy" });
    expect(rc.getIssueReportCard("AII-PL")!.runs[0].restate).toBeNull();
  });

  it("returns PlanningRun for a Restate-owned planning row, even after release (AII-1425)", async () => {
    const admission = await admitPlanning("plan-rs", { kind: "restate", attemptId: "att-1" });
    admission.releaseByDispatchId("plan-rs", "finalized");
    insertDispatch({ issueIdentifier: "AII-PR", phase: "planning", dispatchId: "plan-rs", status: "completed", conclusion: "success" });
    expect(rc.getIssueReportCard("AII-PR")!.runs[0].restate).toEqual({ service: "PlanningRun", key: "plan-rs" });
  });

  it("does not fabricate or throw when the admissions table is absent (AII-1425)", () => {
    dedup.getDb().exec("DROP TABLE IF EXISTS dispatch_admissions");
    insertDispatch({ issueIdentifier: "AII-NT", phase: "planning", dispatchId: "plan-x" });
    expect(rc.getIssueReportCard("AII-NT")!.runs[0].restate).toBeNull();
  });

  it("returns null without a dispatch id", () => {
    insertDispatch({ issueIdentifier: "AII-NO-ID", phase: "kg-refresh" });
    expect(rc.getIssueReportCard("AII-NO-ID")!.runs[0].restate).toBeNull();
  });

  it("maps kg-refresh to KgRefresh without admissions", () => {
    dedup.getDb().exec("DROP TABLE dispatch_admissions");
    insertDispatch({ issueIdentifier: "AII-KG", phase: "kg-refresh", dispatchId: "kg-1" });
    expect(rc.getIssueReportCard("AII-KG")!.runs[0].restate).toEqual({ service: "KgRefresh", key: "kg-1" });
  });

  it("maps a restate-owned implementation row to ImplementationRun and a legacy one to null", async () => {
    const admission = await import("../dispatch-admission.js");
    for (const [id, lifecycleOwner] of [["impl-r", { kind: "restate", attemptId: "att-ir" }], ["impl-l", { kind: "legacy" }]] as const) {
      admission.acquire({
        dispatchId: id,
        mappingKey: "m",
        scope: { kind: "issue", issueScope: "s", issueId: `issue-${id}` },
        kind: "implementation",
        backend: "github-actions",
        lifecycleOwner,
        cap: 5,
      });
    }
    insertDispatch({ issueIdentifier: "AII-IR", phase: "implementation", dispatchId: "impl-r", dispatchedAt: 1 });
    insertDispatch({ issueIdentifier: "AII-IR", phase: "implementation", dispatchId: "impl-l", dispatchedAt: 2 });
    expect(rc.getIssueReportCard("AII-IR")!.runs.map((r) => r.restate)).toEqual([{ service: "ImplementationRun", key: "impl-r" }, null]);
  });

  it.each([
    ["rf-1", "ReviewFixAttempt"],
    ["impl-gap", "ImplementationRun"],
  ])("maps Restate gap-analysis %s to %s by matching attempt dispatch id", async (dispatchId, service) => {
    dedup.getDb().prepare(`INSERT INTO review_fix_attempts
      (attempt_id, dispatch_id, mapping_key, installation_id, repository, pr_number,
       issue_scope, issue_id, owner, state, created_at, deadline_at, task_snapshot_json, finding_versions_json)
      VALUES ('att-rf', 'rf-1', 'm', '1', 'org/repo', 1, 's', 'issue-default',
              'restate', 'created', 1, 2, '{}', '[]')`).run();
    const admission = await import("../dispatch-admission.js");
    admission.acquire({
      dispatchId,
      mappingKey: "m",
      scope: { kind: "issue", issueScope: "s", issueId: "issue-default" },
      kind: "gap-fill",
      backend: "fly-machines",
      lifecycleOwner: { kind: "restate", attemptId: "att-rf" },
      cap: 5,
    });
    insertDispatch({ issueIdentifier: "AII-RF", phase: "gap-analysis", dispatchId });
    expect(rc.getIssueReportCard("AII-RF")!.runs[0].restate).toEqual({ service, key: dispatchId });
  });
});


describe("getReviewerScorecard", () => {
  it("returns zero fixed for a source containing only legacy resolved findings", () => {
    const now = Date.now();
    dedup.getDb().prepare(`INSERT INTO review_findings
      (repo, pr_number, finding_key, source, severity, body, status, first_seen_at, last_seen_at)
      VALUES ('org/legacy', 1, 'legacy', 'github-review', 'blocking', 'legacy', 'resolved', ?, ?)`).run(now, now);
    expect(rc.getReviewerScorecard()).toEqual([{
      source: "github-review", total: 1, fixed: 0, rejected: 0, deferred: 0, ignored: 1, rejectedRate: 0,
    }]);
  });

  it("counts first-seen cohorts, explicit fixes and merged open rows across sources and repos", () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const db = dedup.getDb();
      const insert = db.prepare(`INSERT INTO review_findings
        (repo, pr_number, finding_key, source, severity, body, status, disposition, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, 'blocking', 'finding', ?, ?, ?, ?)`);
      let key = 0;
      const sources = ["claude-review-summary", "github-review-thread", "ai-implement-internal"];
      for (const source of sources) {
        for (const repo of ["org/a", "org/b"]) {
          for (const [status, disposition, pr] of [
            ["resolved", "fixed", 1], ["resolved", null, 1], ["rejected", null, 1],
            ["deferred", null, 1], ["open", null, 1], ["open", null, 2],
          ] as const) insert.run(repo, pr, String(++key), source, status, disposition, now - 86_400_000, now);
          insert.run(repo, 1, String(++key), source, "resolved", "fixed", now - 86_400_001, now);
          insert.run(repo, 1, String(++key), source, "resolved", "fixed", now + 1, now);
          db.prepare("INSERT OR IGNORE INTO pr_merge_capture (repo, pr_number, merged_at, captured_at) VALUES (?, 1, ?, ?)").run(repo, now, now);
        }
      }
      expect(rc.getReviewerScorecard({ days: 1 })).toEqual([...sources].sort().map(source => ({
        source, total: 12, fixed: 2, rejected: 2, deferred: 2, ignored: 4, rejectedRate: 1 / 6,
      })));
      expect(rc.getReviewerScorecard({ days: 1, repo: "org/a" })).toEqual([...sources].sort().map(source => ({
        source, total: 6, fixed: 1, rejected: 1, deferred: 1, ignored: 2, rejectedRate: 1 / 6,
      })));
      expect(rc.getReviewerScorecard({ repo: "missing" })).toEqual([]);
      db.exec("DROP TABLE pr_merge_capture");
      expect(rc.getReviewerScorecard({ days: 1 })[0]!.ignored).toBe(2);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

type StoredAbTestFixture = { row: "first" | "second"; issueId: string; reason?: "no-second-row"; chosen?: number; stage?: "planning" | "implementation" | "review" };

// A part with no issues, jobs or calls: the fixed shape of every empty bySize key.
const emptySizePart = {
  issues: 0, jobs: 0, approvedJobs: 0, approvedPct: null, oneShotPct: null,
  avgPasses: null, costUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 0,
  tierUnknownCalls: 0,
};
const emptyBySize = {
  small: emptySizePart, medium: emptySizePart, large: emptySizePart, unknown: emptySizePart,
};

// A selection's results with no measured outcome or usage; override what a test asserts.
function selectionResults(overrides: Partial<RcModule.AbTestSelectionResults> = {}): RcModule.AbTestSelectionResults {
  return {
    issues: 0, stageJobs: 0, stageAvgDurationMs: null, jobs: 0, oneShotPct: null,
    approvedJobs: 0, approvedPct: null, avgPasses: null, avgDurationMs: null,
    stoppedJobs: 0, costUsd: null, estimatedCostUsd: null, tokensIn: null, tokensOut: null,
    ...overrides,
  };
}

function storeSnapshot(dispatchId: string, model = "frozen", malformed = false, abTest?: StoredAbTestFixture | StoredAbTestFixture[], provider = "openai", fallbackModel?: string, projectKey = "project") {
  const records = abTest === undefined ? [] : Array.isArray(abTest) ? abTest : [abTest];
  const first = records[0];
  // The snapshot must name a supported agent/provider/authMode combination, so
  // derive it from the provider the caller selected.
  const agent = provider === "anthropic" || provider === "bedrock" ? "claude" : "codex";
  const authMode = provider === "anthropic" ? "anthropic-api-key"
    : provider === "bedrock" ? "bedrock"
      : provider === "openrouter" ? "openrouter-api-key" : "openai-api-key";
  const stages = Object.fromEntries(["planning", "implementation", "review"].map(stage => [stage, {
    agent, provider, model: stage === (first?.stage ?? "implementation") ? model : stage,
    accountProfileId: "profile", invocationTimeoutMs: 1000,
  }]));
  const sources = Object.fromEntries(Object.entries(stages).map(([stage, selection]) =>
    [stage, Object.fromEntries(Object.keys(selection).map(field => [field, "project"]))]));
  const profiles = Object.fromEntries(Object.keys(stages).map(stage => [stage, {
    id: "profile", identity: "profile", revision: 1, agent, provider, authMode,
  }]));
  const revision = { configRevisionId: "revision", revision: 1 };
  const chosenFor = (record: StoredAbTestFixture) => record.chosen ?? (record.row === "second" && !record.reason ? 1 : 0);
  const storedAbTest = records.length === 0 ? {} : Array.isArray(abTest) ? {
    selection: Object.fromEntries(records.map(record => [record.stage ?? "implementation", { chosen: chosenFor(record) }])),
    abTests: records,
  } : {
    selection: { [first!.stage ?? "implementation"]: { chosen: chosenFor(first!) } },
    abTest: { stage: "implementation", ...first! },
  };
  dedup.getDb().prepare(`INSERT INTO run_agent_config_snapshots
    (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1)`).run(dispatchId, dispatchId, projectKey,
      malformed ? "{" : JSON.stringify({ stages, profiles, ...(fallbackModel ? { fallbackModels: { implementation: fallbackModel } } : {}), ...storedAbTest }), JSON.stringify(sources),
      JSON.stringify({ orchestratorDefault: revision, project: revision }));
}

describe("fleet model grouping", () => {
  it.each(["model", "m".repeat(1999)])("sanitizes model labels before grouping (%#)", (model) => {
    const dirtyModel = model === "model" ? "mo\u0000del" : model + "\u0000😀tail";
    insertDispatch({ repo: "acme/repo", dispatchId: "dirty-call" });
    insertDispatch({ repo: "acme/repo", dispatchId: "dirty-snapshot", status: "timed_out" });
    storeSnapshot("dirty-snapshot", "model");
    dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES ('dirty', 'dirty-call', 'implementation', 'profile', 1, 'codex', 'openai', ?, 'api-key', 'succeeded', 1, '{}')`).run(dirtyModel);
    const groups = rc.getFleetReport().byModel;
    expect(groups).toHaveLength(model === "model" ? 1 : 2);
    expect(groups[0]).toMatchObject({ model, calls: 1, jobs: model === "model" ? 2 : 1 });
  });

  it("attributes call-free stopped jobs to frozen implementation models within the dispatch filters", () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const before = rc.getFleetReport();
      const cutoff = now - 30 * 86400000;
      for (const [i, conclusion] of [undefined, "ended_without_callback", "workflow_cancelled"].entries()) {
        const dispatchId = `stopped-${i}`;
        const job = insertDispatch({ repo: "acme/repo", dispatchId, status: i === 0 ? "timed_out" : "failed", conclusion, dispatchedAt: cutoff });
        dedup.getDb().prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 500 WHERE id = ?").run(job);
        storeSnapshot(dispatchId, i === 2 ? "separate" : "frozen");
      }
      for (const [dispatchId, options] of [
        ["other", { repo: "other/repo" }], ["test", { repo: "test-org/repo" }],
        ["old", { dispatchedAt: cutoff - 1 }], ["malformed", {}], ["missing", {}],
      ] as Array<[string, Parameters<typeof insertDispatch>[0]]>) {
        insertDispatch({ repo: "acme/repo", status: "timed_out", dispatchId, ...options });
        if (dispatchId !== "missing") storeSnapshot(dispatchId, "excluded", dispatchId === "malformed");
      }
      insertDispatch({ repo: "acme/repo", status: "timed_out" });
      insertDispatch({ repo: "acme/repo", dispatchId: "completed" });
      storeSnapshot("completed", "excluded");
      const report = rc.getFleetReport({ repo: "acme/repo" });
      const empty = { stage: "implementation", agent: "codex", provider: "openai", calls: 0, failedCalls: 0,
        timedOutCalls: 0, tokensIn: null, tokensOut: null, costUsd: null, estimatedCostUsd: null,
        listPriceCostUsd: null, listPriceMissingCalls: 0, tierUnknownCalls: 0,
        oneShotPct: null, approvedJobs: 0, approvedPct: null, avgPasses: null, avgDurationMs: 500 };
      expect(report.byModel).toEqual([
        { ...empty, model: "frozen", jobs: 2, stoppedJobs: 2 },
        { ...empty, model: "separate", jobs: 1, stoppedJobs: 1 },
      ]);
      expect(rc.getFleetReport({ repo: "other/repo" }).byModel).toMatchObject([{ model: "excluded", jobs: 1, stoppedJobs: 1 }]);
      expect(before.byModel).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it.each(["planning", "kg-refresh"])("does not attribute call-free stopped %s dispatches to implementation models", (phase) => {
    for (const [i, conclusion] of [undefined, "ended_without_callback", "workflow_cancelled"].entries()) {
      const dispatchId = `${phase}-${i}`;
      insertDispatch({ repo: "acme/repo", phase, dispatchId, status: i === 0 ? "timed_out" : "failed", conclusion });
      storeSnapshot(dispatchId);
    }
    expect(rc.getFleetReport().byModel).toEqual([]);

    insertDispatch({ repo: "acme/repo", dispatchId: "implementation", status: "timed_out" });
    storeSnapshot("implementation");
    expect(rc.getFleetReport().byModel).toMatchObject([
      { stage: "implementation", model: "frozen", calls: 0, jobs: 1, stoppedJobs: 1 },
    ]);
  });

  it("keeps actual calls authoritative over snapshots, including calls in other stages", () => {
    for (const dispatchId of ["actual", "planning-only"]) {
      insertDispatch({ repo: "acme/repo", dispatchId, status: "timed_out" });
      storeSnapshot(dispatchId);
    }
    const before = rc.getFleetReport();
    const insert = dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, ?, 'profile', 1, 'codex', 'openai', 'actual-model', 'api-key', 'failed', 1, '{}')`);
    insert.run("a", "actual", "implementation");
    insert.run("b", "actual", "implementation");
    insert.run("c", "planning-only", "planning");
    const report = rc.getFleetReport();
    expect(report.byModel).toMatchObject([
      { model: "actual-model", calls: 2, jobs: 1, stoppedJobs: 1 },
      { stage: "planning", calls: 1, jobs: 1, stoppedJobs: null },
    ]);
    expect({ ...report, byModel: [] }).toEqual({ ...before, byModel: [] });
  });

  it("deduplicates jobs, separates outcomes and measured costs, and filters dispatches", () => {
    const now = Date.now();
    const a = insertDispatch({ repo: "acme/repo", dispatchId: "a", dispatchedAt: now - 1000 });
    const b = insertDispatch({ repo: "acme/repo", dispatchId: "b", status: "timed_out", dispatchedAt: now - 2000 });
    insertDispatch({ repo: "other/repo", dispatchId: "other" });
    insertDispatch({ repo: "test-org/repo", dispatchId: "test" });
    insertDispatch({ repo: "acme/repo", dispatchId: "old", dispatchedAt: now - 40 * 86400000 });
    insertDispatch({ repo: "acme/repo" }); // legacy job has no calls
    dedup.getDb().prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 500 WHERE id = ?").run(a);
    insertFeedbackLoopStep(a, { approved: true, iterations: 1, terminationReason: "approved", passes: [{ iteration: 1, implementOutcome: "success", reviewApproved: true, costUsd: 1 }] });
    insertFeedbackLoopStep(b, { approved: false, iterations: 3, terminationReason: "timeout", passes: [{ iteration: 1, implementOutcome: "success", reviewApproved: false, costUsd: 3 }] });
    const before = rc.getFleetReport();
    const insert = dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, ?, 'test', 1, 'codex', 'openai', ?, 'test', ?, 1, ?)`);
    let id = 0;
    const call = (dispatch: string, model: string, usage: object, status = "succeeded", stage = "implementation") =>
      insert.run(`call-${id++}`, dispatch, stage, model, status, JSON.stringify(usage));
    call("a", "A", { tokensIn: 10, tokensOut: 2, costUsd: 1, costStatus: "reported" });
    call("a", "A", { tokensIn: 0, tokensOut: 0, costUsd: 0, costStatus: "reported" }, "failed");
    call("b", "B", { tokensIn: 20, tokensOut: 4, costUsd: 3, costStatus: "reported" }, "timed_out");
    call("a", "B", { tokensIn: 10, tokensOut: 2 }); // same job, second model
    call("a", "C", { tokensIn: 10, tokensOut: 2, costUsd: 999, costStatus: "unavailable" }, "succeeded", "planning");
    call("a", "missing", {});
    for (const dispatch of ["orphan", "other", "test", "old"]) call(dispatch, "excluded", {});
    const prices = [{ model: "C", inputUsd: "0.1", outputUsd: "0.2", cacheReadUsd: "0", cacheWriteUsd: "0" }];
    const report = rc.getFleetReport({}, prices);
    // The repo cost now follows the calls, so it changes with the inserted rows too.
    expect({ ...report, byModel: [], byRepo: [] }).toEqual({ ...before, byRepo: [] });
    const acme = report.byRepo.find((r) => r.repo === "acme/repo")!;
    expect(acme.costUsd).toBeCloseTo(4);
    expect(acme.estimatedCostUsd).toBeCloseTo(1.4);
    const [modelA, modelB, modelC, missing] = report.byModel;
    expect(modelA).toEqual({ stage: "implementation", agent: "codex", provider: "openai", model: "A", calls: 2, failedCalls: 1, timedOutCalls: 0, tokensIn: 10, tokensOut: 2, costUsd: 1, estimatedCostUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 2, tierUnknownCalls: 0, jobs: 1, oneShotPct: 1, approvedJobs: 1, approvedPct: 1, avgPasses: 1, avgDurationMs: 500, stoppedJobs: 0 });
    expect(modelB).toEqual({ ...modelA, model: "B", calls: 2, failedCalls: 0, timedOutCalls: 1, tokensIn: 30, tokensOut: 6, costUsd: 3, jobs: 2, oneShotPct: 0.5, approvedJobs: 1, approvedPct: 0.5, avgPasses: 2, stoppedJobs: 1 });
    expect(modelC).toEqual({ ...modelA, stage: "planning", model: "C", calls: 1, failedCalls: 0, costUsd: null, estimatedCostUsd: 1.4, listPriceCostUsd: 1.4, listPriceMissingCalls: 0, approvedJobs: null, approvedPct: null, oneShotPct: null, avgPasses: null, avgDurationMs: null, stoppedJobs: null });
    expect(missing).toEqual({ ...modelA, model: "missing", calls: 1, failedCalls: 0, listPriceMissingCalls: 1, tokensIn: null, tokensOut: null, costUsd: null });
    expect(rc.getFleetReport().byModel[2].estimatedCostUsd).toBeNull();
    expect(rc.getFleetReport({}, []).byModel[2].estimatedCostUsd).toBeNull();
    expect(rc.getFleetReport({ repo: "other/repo" }).byModel.map(m => m.model)).toEqual(["excluded"]);
    expect(rc.getFleetReport({ days: 0 }).byModel).toEqual([]);
  });

  it("distinguishes later approval and includes every non-null statistic in approval rates", () => {
    const insert = dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, 'implementation', 'test', 1, 'codex', 'openai', ?, 'test', 'succeeded', 1, '{}')`);
    for (const model of ["later", "never"]) {
      const job = insertDispatch({ repo: "acme/repo", dispatchId: model });
      insertFeedbackLoopStep(job, { approved: model === "later", iterations: 2, terminationReason: model === "later" ? "approved" : "stopped", passes: [
        { iteration: 1, implementOutcome: "success", reviewApproved: false, costUsd: null },
        { iteration: 2, implementOutcome: "success", reviewApproved: model === "later", costUsd: null },
      ] });
      insert.run(model, model, model);
    }
    expect(rc.getFleetReport().byModel).toMatchObject([
      { model: "later", oneShotPct: 0, approvedJobs: 1, approvedPct: 1 },
      { model: "never", oneShotPct: 0, approvedJobs: 0, approvedPct: 0 },
    ]);
    for (const [dispatchId, approved] of [["unknown-approved", true], ["unknown-rejected", false], ["no-stats", null]] as const) {
      const job = insertDispatch({ repo: "acme/repo", dispatchId });
      if (approved !== null) insertSubStep(job, "post-push-review.1", "custom", { approved, telemetry: { costUsd: 0.1 } });
      insert.run(dispatchId, dispatchId, "later");
    }
    expect(rc.getFleetReport().byModel[0]).toMatchObject({ jobs: 4, oneShotPct: 0, avgPasses: 2, approvedJobs: 2, approvedPct: 2 / 3 });
  });

  it("includes the exact cutoff, stopped conclusions, unknown statistics and measured zero", () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const cutoff = now - 30 * 86400000;
      const approved = insertDispatch({ repo: "acme/repo", dispatchId: "cutoff", dispatchedAt: cutoff });
      insertFeedbackLoopStep(approved, { approved: true, iterations: 1, terminationReason: "approved", passes: [
        { iteration: 1, implementOutcome: "success", reviewApproved: true, costUsd: 0 },
      ] });
      const unknown = insertDispatch({ repo: "acme/repo", dispatchId: "unknown", conclusion: "ended_without_callback" });
      // Known passes but no first-pass approval measurement.
      insertFeedbackLoopStep(unknown, { approved: false, iterations: 3, terminationReason: "stopped", passes: [] });
      const ppr = insertDispatch({ repo: "acme/repo", dispatchId: "ppr", conclusion: "workflow_cancelled" });
      // This invokes jobPassStats' passesKnown:false fallback.
      insertSubStep(ppr, "post-push-review.1", "custom", { approved: true, telemetry: { costUsd: 0.4 } });
      insertDispatch({ repo: "acme/repo", dispatchId: "outside", dispatchedAt: cutoff - 1 });
      const insert = dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
        (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
        VALUES (?, ?, 'implementation', 'test', 1, 'codex', 'openai', ?, 'test', 'succeeded', 1, ?)`);
      for (const dispatch of ["cutoff", "unknown", "ppr", "outside"]) {
        insert.run(dispatch, dispatch, "zero", JSON.stringify({ tokensIn: 0, tokensOut: 0, costUsd: 0, costStatus: "reported" }));
      }
      insert.run("unpriced", "unknown", "unpriced", JSON.stringify({ tokensIn: 10, tokensOut: 2, costStatus: "unavailable" }));
      const prices = [{ model: "another-model", inputUsd: "1", outputUsd: "2", cacheReadUsd: "0", cacheWriteUsd: "0" }];
      const report = rc.getFleetReport({}, prices);
      expect(report.byModel).toEqual([
        { stage: "implementation", agent: "codex", provider: "openai", model: "zero", calls: 3, failedCalls: 0, timedOutCalls: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, estimatedCostUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 3, tierUnknownCalls: 0, jobs: 3, oneShotPct: 1, approvedJobs: 2, approvedPct: 2 / 3, avgPasses: 2, avgDurationMs: null, stoppedJobs: 2 },
        { stage: "implementation", agent: "codex", provider: "openai", model: "unpriced", calls: 1, failedCalls: 0, timedOutCalls: 0, tokensIn: 10, tokensOut: 2, costUsd: null, estimatedCostUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 1, tierUnknownCalls: 0, jobs: 1, oneShotPct: null, approvedJobs: 0, approvedPct: 0, avgPasses: 3, avgDurationMs: null, stoppedJobs: 1 },
      ]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("fleet A/B comparison", () => {
  it("splits overlapping review dispatches by kind and folds sorted nullable totals", () => {
    const db = dedup.getDb();
    for (const id of ["kind-a", "kind-b"]) {
      insertDispatch({ repo: "acme/repo", dispatchId: id });
      storeSnapshot(id, "reviewer", false, { row: "first", issueId: id, stage: "review" });
    }
    const insert = db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, 'review', 'test', 1, 'codex', 'openai', 'reviewer', 'test', ?, 1, ?)`);
    const samples = [
      ["kind-a", "roll-up:integration-review", "succeeded"],
      ["kind-a", "in-loop-review", "failed"],
      ["kind-b", "in-loop-review", "timed_out"],
      ["kind-a", "post-push:gap-analysis", "succeeded"],
      ["kind-a", "in-loop-review", "succeeded"],
    ];
    samples.forEach(([id, kind, status], index) => insert.run(String(index), id, status,
      JSON.stringify({ kind, tokensIn: 10, tokensOut: 2, cacheReadTokens: index, cacheCreationTokens: 0,
        costUsd: (index + 1) / 10, costStatus: index === 0 ? "unavailable" : "reported",
        requestUsage: index === 0 ? [] : [{}, {}], durationMs: index })));
    for (const [index, usage] of ["{", "null", "[]", JSON.stringify({ kind: 7, durationMs: "3", requestUsage: {}, cacheReadTokens: "2" })].entries())
      insert.run("bad-" + index, "kind-b", "succeeded", usage);
    const prices = [{ model: "reviewer", inputUsd: "0.01", outputUsd: "0.02", cacheReadUsd: "0", cacheWriteUsd: "0" }];
    const { first: group, second: empty } = rc.getFleetReport({}, prices).abTest[0]!;
    expect(group.jobs).toBe(2);
    expect(group.stageJobs).toBe(2);
    expect(group.byKind.map(k => [k.kind, k.calls, k.jobs, k.failedCalls, k.timedOutCalls])).toEqual([
      ["in-loop-review", 3, 2, 1, 1], ["post-push:gap-analysis", 1, 1, 0, 0],
      ["roll-up:integration-review", 1, 1, 0, 0], [null, 4, 1, 0, 0],
    ]);
    expect(group.byKind[0]).toMatchObject({ tokensIn: 30, tokensOut: 6, cacheReadTokens: 7,
      cacheCreationTokens: 0, costUsd: 0.2 + 0.3 + 0.5, requests: 6, durationMs: 7 });
    expect(group.byKind[2]).toMatchObject({ costUsd: null, requests: 0, durationMs: 0 });
    expect(group.byKind[3]).toMatchObject({ tokensIn: null, cacheReadTokens: null, cacheCreationTokens: null,
      costUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 4, tierUnknownCalls: 0, requests: null, durationMs: null });
    for (const field of ["tokensIn", "tokensOut", "cacheReadTokens", "cacheCreationTokens", "costUsd",
      "listPriceCostUsd", "listPriceMissingCalls", "tierUnknownCalls"] as const) {
      const total = group.byKind.reduce<number | null>((sum, entry) =>
        entry[field] === null ? sum : (sum ?? 0) + entry[field]!, null);
      expect(group[field]).toBe(total);
      expect(empty[field]).toBe(field.endsWith("Calls") ? 0 : null);
    }
    expect(empty.byKind).toEqual([]);
  });

  it("adds reported and unavailable stage calls to the group's list price", () => {
    insertDispatch({ repo: "acme/repo", dispatchId: "ab-list" });
    storeSnapshot("ab-list", "ab-model", false, { row: "first", issueId: "ab-issue" });
    const call = dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, 'ab-list', 'implementation', 'test', 1, 'codex', 'openai', 'ab-model', 'test', 'succeeded', 1, ?)`);
    call.run("ab-reported", JSON.stringify({ tokensIn: 10, tokensOut: 2, costUsd: 3, costStatus: "reported" }));
    call.run("ab-unavailable", JSON.stringify({ tokensIn: 10, tokensOut: 2, costStatus: "unavailable" }));
    const prices = [{ model: "ab-model", inputUsd: "1", outputUsd: "2", cacheReadUsd: "0", cacheWriteUsd: "0" }];

    const group = rc.getFleetReport({}, prices).abTest[0]!.first;
    // Both calls are estimated (14 each); the reported one also keeps its real cost.
    expect(group.costUsd).toBe(3);
    expect(group.estimatedCostUsd).toBe(14);
    expect(group.listPriceCostUsd).toBe(28);
    expect(group.listPriceMissingCalls).toBe(0);
    expect(group.tierUnknownCalls).toBe(0);
  });

  it("counts an empty request list at the tier minimum as tier-unknown in byKind", () => {
    insertDispatch({ repo: "acme/repo", dispatchId: "empty-kind" });
    storeSnapshot("empty-kind", "test-model", false, { row: "first", issueId: "empty-kind-issue" });
    insertAttribution("empty-kind-call", "empty-kind", "openai", {
      kind: "implement", tokensIn: 100, tokensOut: 10, costStatus: "unavailable", requestUsage: [],
    });
    const prices = [{
      model: "test-model", inputUsd: "1", outputUsd: "2", cacheReadUsd: "0", cacheWriteUsd: "0",
      tier: { minPromptTokens: 100, inputUsd: "10", outputUsd: "20", cacheReadUsd: "0", cacheWriteUsd: "0" },
    }];

    const group = rc.getFleetReport({}, prices).abTest[0]!.first;
    expect(group.byKind).toMatchObject([{
      kind: "implement", requests: 0, tierUnknownCalls: 1,
      listPriceCostUsd: null, listPriceMissingCalls: 0,
    }]);
    expect(group.tierUnknownCalls).toBe(1);
    expect(group.listPriceCostUsd).toBeNull();
  });

  it("parses each call's stored usage once in the fleet model, size, kind, selection and repo loops", () => {
    insertDispatch({ repo: "acme/repo", dispatchId: "parse-fleet" });
    storeSnapshot("parse-fleet", "test-model", false, { row: "first", issueId: "parse-fleet-issue" });
    insertAttribution("parse-fleet-call", "parse-fleet", "openai", {
      kind: "implement", tokensIn: 10, tokensOut: 2,
    });
    const parse = vi.spyOn(accounting, "toInvocationWithUsage");
    try {
      rc.getFleetReport({});
      // One parse for byModel, one for bySize, one for byKind, one for the selection
      // part and one for byRepo.
      expect(parse).toHaveBeenCalledTimes(5);
    } finally {
      parse.mockRestore();
    }
  });

  it("counts implementation and review-fix outcomes with review-only usage", () => {
    const db = dedup.getDb();
    const call = db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, ?, 'test', 1, 'codex', 'openai', ?, 'test', 'succeeded', 1, ?)`);
    for (const [index, phase] of ["implementation", "review-fix"].entries()) {
      const dispatchId = `review-${phase}`;
      const job = insertDispatch({ repo: "acme/repo", dispatchId, issueId: "shared", phase });
      storeSnapshot(dispatchId, "reviewer", false, { row: "first", issueId: "shared", stage: "review" });
      db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + ? WHERE id = ?").run(100 + index * 100, job);
      insertFeedbackLoopStep(job, { approved: true, iterations: 1, terminationReason: "approved",
        passes: [{ iteration: 1, costUsd: 99, implementOutcome: "success", reviewApproved: true }] });
      call.run(`${dispatchId}-review`, dispatchId, "review", "reviewer",
        JSON.stringify({ tokensIn: 10 + index, tokensOut: 2 + index, costUsd: 3 + index, costStatus: "reported" }));
      call.run(`${dispatchId}-impl`, dispatchId, "implementation", "implementer",
        JSON.stringify({ tokensIn: 999, tokensOut: 888, costUsd: 99, costStatus: "reported" }));
    }
    expect(rc.getFleetReport().abTest).toMatchObject([{ stage: "review", first: {
      issues: 1, movedIssues: 0, jobs: 2, stageJobs: 2, approvedJobs: 2,
      avgDurationMs: 150, stageAvgDurationMs: 150, costUsd: 7, tokensIn: 21, tokensOut: 5,
    } }]);
  });

  it("counts review outcomes from its own jobs rather than linked implementation jobs", () => {
    insertDispatch({ repo: "acme/repo", dispatchId: "review-plan", issueId: "shared", phase: "planning", dispatchedAt: Date.now() - 1000 });
    storeSnapshot("review-plan", "planner", false, { row: "first", issueId: "shared", stage: "planning" });
    const own = insertDispatch({ repo: "acme/repo", dispatchId: "review-own", issueId: "shared" });
    storeSnapshot("review-own", "reviewer", false, { row: "first", issueId: "shared", stage: "review" });
    insertFeedbackLoopStep(own, { approved: true, iterations: 1, terminationReason: "approved",
      passes: [{ iteration: 1, costUsd: null, implementOutcome: "success", reviewApproved: true }] });
    const linked = insertDispatch({ repo: "acme/repo", dispatchId: "linked", issueId: "shared", status: "timed_out" });
    storeSnapshot("linked");
    insertFeedbackLoopStep(linked, { approved: false, iterations: 3, terminationReason: "timeout",
      passes: [{ iteration: 1, costUsd: null, implementOutcome: "success", reviewApproved: false }] });
    expect(rc.getFleetReport().abTest.find(entry => entry.stage === "review")).toMatchObject({ stage: "review", first: {
      jobs: 1, stageJobs: 1, approvedJobs: 1, approvedPct: 1, oneShotPct: 1,
    } });
  });

  it("adds a run once per stored record, under each record's project and stage", () => {
    const at = Date.now() - 10000;
    insertDispatch({ repo: "acme/repo", dispatchId: "mixed-records", issueId: "dispatch-identity", dispatchedAt: at });
    storeSnapshot("mixed-records", "mixed-model", false, [
      { row: "first", issueId: "issue", stage: "implementation" },
      { row: "second", issueId: "issue", stage: "review", chosen: 1 },
    ], "openai", undefined, "two-record-project");
    const entries = rc.getFleetReport().abTest.filter(entry => entry.projectKey === "two-record-project");
    expect(entries.map(entry => [entry.stage, entry.first.issues, entry.first.jobs, entry.second.issues, entry.second.jobs]).sort()).toEqual([
      ["implementation", 1, 1, 0, 0],
      ["review", 0, 0, 1, 1],
    ]);
  });

  it("includes PR-scoped review-fix outcomes without implementation A/B metadata", async () => {
    const admission = await import("../dispatch-admission.js");
    const links = await import("../pr-links.js");
    const db = dedup.getDb();
    const plan = insertDispatch({ repo: "acme/repo", dispatchId: "plan", phase: "planning", issueId: "tracker-id" });
    storeSnapshot("plan", "planner", false, { row: "first", issueId: "tracker-id", stage: "planning" });
    db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 50 WHERE id = ?").run(plan);
    for (const [n, linked] of [[1, true], [2, true], [3, false]] as const) {
      const dispatchId = `attempt-${n}`;
      links.linkPullRequest({ repository: "acme/repo", number: n, url: `https://github.com/acme/repo/pull/${n}`,
        role: "implementation", source: "result", issue: { trackerKind: "linear", mappingKey: "project",
          trackerIssueId: linked ? "tracker-id" : "other-issue", identifier: null, title: null, url: null } });
      expect(admission.acquire({ dispatchId, mappingKey: "project", kind: "gap-fill", backend: "local-docker",
        scope: { kind: "pr", issueId: `pr-${n}`, installationId: "1", repository: "acme/repo", prNumber: n },
        lifecycleOwner: { kind: "restate", attemptId: dispatchId }, cap: 5 }).ok).toBe(true);
      const job = insertDispatch({ repo: "acme/repo", dispatchId, issueId: `review-fix:${dispatchId}`,
        phase: "gap-analysis", status: n === 1 ? "completed" : "timed_out" });
      storeSnapshot(dispatchId, "implementer");
      db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + ? WHERE id = ?").run(n * 100, job);
      insertFeedbackLoopStep(job, { approved: n === 1, iterations: n, terminationReason: "done",
        passes: [{ iteration: 1, costUsd: 99, implementOutcome: "success", reviewApproved: n === 1 }] });
      admission.releaseByDispatchId(dispatchId, "finalized");
    }
    expect(rc.getFleetReport().abTest[0]).toMatchObject({ stage: "planning", first: {
      issues: 1, movedIssues: 0, jobs: 2, approvedJobs: 1, approvedPct: 0.5,
      oneShotPct: 0.5, avgPasses: 1.5, avgDurationMs: 150, stoppedJobs: 1,
      stageJobs: 1, stageAvgDurationMs: 50, tokensIn: null, costUsd: null,
    } });
  });

  it("counts only outcomes at or after a qualifying plan in the same mapping and repo", () => {
    const db = dedup.getDb();
    const at = Date.now() - 10000;
    insertDispatch({ repo: "acme/repo", dispatchId: "plan", phase: "planning", issueId: "shared", dispatchedAt: at });
    storeSnapshot("plan", "planner", false, { row: "first", issueId: "shared", stage: "planning" });
    for (const [name, offset, projectKey, repo] of [
      ["before", -1, "project", "acme/repo"],
      ["boundary", 0, "project", "acme/repo"],
      ["after", 1, "project", "acme/repo"],
      ["other-mapping", 2, "other", "acme/repo"],
      ["other-repo", 3, "project", "other/repo"],
    ] as const) {
      const included = name === "boundary" || name === "after";
      const job = insertDispatch({ repo, teamKey: projectKey, dispatchId: name, issueId: "shared", dispatchedAt: at + offset,
        phase: name === "after" ? "review-fix" : "implementation" });
      // Stored project ownership is what scopes a planning result, not the row's team key.
      storeSnapshot(name, "implementer", false, undefined, "openai", undefined, projectKey);
      db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + ? WHERE id = ?").run(included ? 100 : 900, job);
      insertFeedbackLoopStep(job, { approved: included, iterations: included ? 1 : 4, terminationReason: "done",
        passes: [{ iteration: 1, costUsd: 0, implementOutcome: "success", reviewApproved: included }] });
    }
    expect(db.prepare("SELECT dispatched_at FROM dispatch_log ORDER BY id").all()).toEqual(
      [at, at - 1, at, at + 1, at + 2, at + 3].map(dispatched_at => ({ dispatched_at })));
    expect(rc.getFleetReport().abTest[0]!.first).toMatchObject({ jobs: 2, approvedJobs: 2,
      approvedPct: 1, oneShotPct: 1, avgPasses: 1, avgDurationMs: 100 });
  });

  it("keeps a planning comparison inside the stored project of the entry", () => {
    const db = dedup.getDb();
    const at = Date.now() - 10000;
    for (const projectKey of ["project-a", "project-b"]) {
      const plan = insertDispatch({ repo: "acme/repo", dispatchId: `plan-${projectKey}`, phase: "planning",
        issueId: `${projectKey}-dispatch`, dispatchedAt: at });
      // Both projects share one tracker issue identity.
      storeSnapshot(`plan-${projectKey}`, "planner", false, { row: "first", issueId: "shared", stage: "planning" },
        "openai", undefined, projectKey);
      db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 10 WHERE id = ?").run(plan);
      const job = insertDispatch({ repo: "acme/repo", dispatchId: `impl-${projectKey}`, issueId: "shared",
        dispatchedAt: at + 100, status: "completed" });
      // A snapshot without A/B metadata still establishes project ownership.
      storeSnapshot(`impl-${projectKey}`, "implementer", false, undefined, "openai", undefined, projectKey);
      insertFeedbackLoopStep(job, { approved: true, iterations: 1, terminationReason: "done",
        passes: [{ iteration: 1, costUsd: 0, implementOutcome: "success", reviewApproved: true }] });
    }
    const entries = rc.getFleetReport().abTest;
    expect(entries.map(entry => entry.projectKey)).toEqual(["project-a", "project-b"]);
    for (const entry of entries) expect(entry.first).toMatchObject({ issues: 1, jobs: 1, approvedJobs: 1 });
  });

  it("gives one A/B entry per stage when one project stores a planning row and an implementation row", () => {
    const at = Date.now() - 10000;
    for (const [dispatchId, phase, stage, row] of [
      ["plan", "planning", "planning", "first"],
      ["impl", "implementation", "implementation", "second"],
    ] as const) {
      insertDispatch({ repo: "acme/repo", dispatchId, phase, issueId: "shared", dispatchedAt: at });
      storeSnapshot(dispatchId, `${stage}-model`, false, { row, issueId: "shared", stage }, "openai", undefined, "two-stage-project");
    }
    const entries = rc.getFleetReport().abTest.filter(entry => entry.projectKey === "two-stage-project");
    expect(entries).toHaveLength(2);
    expect(new Set(entries.map(entry => entry.stage))).toEqual(new Set(["planning", "implementation"]));
  });

  it("compares both stages of one project on balanced cohorts without letting either stage's row decide the other's result", () => {
    const db = dedup.getDb();
    const at = Date.now() - 10000;
    const projectKey = "two-stage-project";
    // Four new issues receive the four mixes: planning rows first, first, second,
    // second and implementation rows first, second, first, second. Outcomes follow
    // the planning row, so a planning group that wrongly grouped by the
    // implementation row would report 1/2 approval for both stages instead.
    for (const [index, { issueId, planRow, implRow, approved }] of ([
      { issueId: "issue-0", planRow: "first", implRow: "first", approved: true },
      { issueId: "issue-1", planRow: "first", implRow: "second", approved: true },
      { issueId: "issue-2", planRow: "second", implRow: "first", approved: false },
      { issueId: "issue-3", planRow: "second", implRow: "second", approved: false },
    ] as const).entries()) {
      const plan = insertDispatch({ repo: "acme/repo", dispatchId: `plan-${index}`, phase: "planning",
        issueId: `dispatch-${index}`, dispatchedAt: at });
      db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 50 WHERE id = ?").run(plan);
      storeSnapshot(`plan-${index}`, "planner", false,
        { row: planRow, issueId, stage: "planning" }, "openai", undefined, projectKey);
      const impl = insertDispatch({ repo: "acme/repo", dispatchId: `impl-${index}`, phase: "implementation",
        issueId: `dispatch-${index}`, dispatchedAt: at + 100 + index });
      storeSnapshot(`impl-${index}`, "implementer", false,
        { row: implRow, issueId, stage: "implementation" }, "openai", undefined, projectKey);
      db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 200 WHERE id = ?").run(impl);
      insertFeedbackLoopStep(impl, { approved, iterations: approved ? 1 : 3, terminationReason: "done",
        passes: [{ iteration: 1, costUsd: 0, implementOutcome: "success", reviewApproved: approved }] });
    }

    const entries = rc.getFleetReport().abTest.filter(entry => entry.projectKey === projectKey);
    expect(entries).toHaveLength(2);
    const byStage = Object.fromEntries(entries.map(entry => [entry.stage, entry]));

    // Both stages split their own issues evenly and use the same outcome measures.
    expect(byStage.planning!.first).toMatchObject({ issues: 2, movedIssues: 0, jobs: 2, stageJobs: 2,
      stageAvgDurationMs: 50, approvedJobs: 2, approvedPct: 1, oneShotPct: 1, avgPasses: 1 });
    expect(byStage.planning!.second).toMatchObject({ issues: 2, movedIssues: 0, jobs: 2, stageJobs: 2,
      stageAvgDurationMs: 50, approvedJobs: 0, approvedPct: 0, oneShotPct: 0, avgPasses: 3 });
    // The implementation groups are chosen by the implementation row alone, so each
    // contains one issue of each planning row.
    expect(byStage.implementation!.first).toMatchObject({ issues: 2, movedIssues: 0, jobs: 2,
      approvedJobs: 1, approvedPct: 0.5, oneShotPct: 0.5, avgPasses: 2 });
    expect(byStage.implementation!.second).toMatchObject({ issues: 2, movedIssues: 0, jobs: 2,
      approvedJobs: 1, approvedPct: 0.5, oneShotPct: 0.5, avgPasses: 2 });
  });

  it("does not count a job whose stored project is unknown", () => {
    const at = Date.now() - 10000;
    insertDispatch({ repo: "acme/repo", dispatchId: "plan", phase: "planning", issueId: "shared", dispatchedAt: at });
    storeSnapshot("plan", "planner", false, { row: "first", issueId: "shared", stage: "planning" });
    // Same issue identity and a qualifying timestamp, but no snapshot record.
    insertDispatch({ repo: "acme/repo", dispatchId: "no-snapshot", issueId: "shared", dispatchedAt: at + 1 });
    // A stored project_key still establishes ownership even when the config is malformed.
    insertDispatch({ repo: "acme/repo", dispatchId: "malformed", issueId: "shared", dispatchedAt: at + 2 });
    storeSnapshot("malformed", "implementer", true);
    expect(rc.getFleetReport().abTest[0]!.first).toMatchObject({ issues: 1, jobs: 1 });
  });

  it("does not count a dispatch-failed row in a planning group", () => {
    const at = Date.now() - 10000;
    insertDispatch({ repo: "acme/repo", dispatchId: "plan", phase: "planning", issueId: "shared", dispatchedAt: at });
    storeSnapshot("plan", "planner", false, { row: "first", issueId: "shared", stage: "planning" });
    insertDispatch({ repo: "acme/repo", dispatchId: "failed", issueId: "shared", dispatchedAt: at + 1,
      status: "dispatch-failed" });
    storeSnapshot("failed", "implementer");
    expect(rc.getFleetReport().abTest[0]!.first).toMatchObject({ issues: 1, jobs: 0 });
  });

  it("compares planning cohorts using implementation outcomes and planning usage", () => {
    const db = dedup.getDb();
    const call = db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, ?, 'test', 1, 'codex', 'openai', ?, 'test', 'succeeded', 1, ?)`);
    for (const row of ["first", "second"] as const) {
      for (let i = 0; i < 3; i++) {
        const issueId = `${row}-${i}`;
        const plan = `plan-${issueId}`;
        const id = insertDispatch({ repo: "acme/repo", dispatchId: plan, phase: "planning", issueId: "dispatch-identity" });
        db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 50 WHERE id = ?").run(id);
        storeSnapshot(plan, "planner", false, { row, issueId, stage: "planning" });
        call.run(plan, plan, "planning", i === 2 ? "moved" : "planner", JSON.stringify({ tokensIn: 10, tokensOut: 2, costUsd: i ? null : 3, costStatus: i ? "unknown" : "reported" }));
        for (let n = 0; n < 2; n++) {
          const dispatchId = `impl-${issueId}-${n}`;
          const job = insertDispatch({ repo: "acme/repo", dispatchId, issueId: "unrelated", phase: n ? "review-fix" : "implementation", status: n ? "timed_out" : "completed" });
          storeSnapshot(dispatchId, "implementer", false, { row, issueId });
          db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 100 WHERE id = ?").run(job);
          insertFeedbackLoopStep(job, { approved: !n, iterations: n + 1, terminationReason: "done",
            passes: [{ iteration: 1, costUsd: 99, implementOutcome: "success", reviewApproved: !n }] });
          call.run(dispatchId, dispatchId, "implementation", "implementer", JSON.stringify({ tokensIn: 999, costUsd: 99, costStatus: "reported" }));
        }
      }
    }
    const entries = rc.getFleetReport({}, [{ model: "planner", inputUsd: "0.01", outputUsd: "0.02", cacheReadUsd: "0", cacheWriteUsd: "0" }]).abTest;
    expect(entries.map(entry => entry.stage)).toEqual(["planning", "implementation"]);
    for (const row of ["first", "second"] as const) {
      expect(entries[0]![row]).toMatchObject({ issues: 3, movedIssues: 1, provider: "openai", model: "planner",
        jobs: 4, approvedJobs: 2, approvedPct: 0.5, oneShotPct: 0.5, avgPasses: 1.5,
        avgDurationMs: 100, stoppedJobs: 2, stageJobs: 2, stageAvgDurationMs: 50,
        tokensIn: 20, tokensOut: 4, costUsd: 3, estimatedCostUsd: 0.14,
        listPriceCostUsd: 0.28, listPriceMissingCalls: 0, tierUnknownCalls: 0 });
      expect(entries[1]![row].stageJobs).toBe(entries[1]![row].jobs);
      expect(entries[1]![row].stageAvgDurationMs).toBe(entries[1]![row].avgDurationMs);
    }
  });

  it.each(["provider", "chosen", "no-second-row"] as const)(
    "excludes whole planning issues moved by %s, including all-moved and empty rows",
    (movement) => {
      const db = dedup.getDb();
      const call = db.prepare(`INSERT INTO model_invocation_attribution
        (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
        VALUES (?, ?, ?, 'test', 1, 'codex', ?, ?, 'test', 'succeeded', 1, ?)`);
      const usage = JSON.stringify({ tokensIn: 10, tokensOut: 2, costUsd: 3, costStatus: "reported" });
      // The moved issue has a matching retry too: movement must exclude both runs.
      for (const name of ["moved", "retry", "stable"]) {
        const moved = name !== "stable";
        const issueId = moved ? "moved-identity" : "stable-identity";
        const id = insertDispatch({ repo: "acme/repo", dispatchId: name, phase: "planning", issueId: "unrelated" });
        db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + ? WHERE id = ?").run(moved ? 900 : 50, id);
        storeSnapshot(name, moved ? "excluded-planner" : "planner", false, {
          row: "second", issueId, stage: "planning",
          ...(name === "moved" && movement === "chosen" ? { chosen: 0 } : {}),
          ...(name === "moved" && movement === "no-second-row" ? { reason: "no-second-row" as const } : {}),
        }, "openai");
        call.run(name, name, "planning", name === "moved" && movement === "provider" ? "anthropic" : "openai",
          moved ? "excluded-planner" : "planner", usage);
        if (moved) call.run(`${name}-estimated`, name, "planning", "openai", "excluded-planner",
          JSON.stringify({ tokensIn: 100, tokensOut: 20, costStatus: "unavailable" }));
        // Other-stage calls must not mark a stable planning issue as moved.
        call.run(`${name}-other`, name, "implementation", "bedrock", "other-model", usage);
        const impl = `impl-${name}`;
        const job = insertDispatch({ repo: "acme/repo", dispatchId: impl, issueId,
          status: moved ? "timed_out" : "completed" });
        // Implementation jobs carry the entry's stored project key so the plan scopes them.
        storeSnapshot(impl, "implementer");
        db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + ? WHERE id = ?").run(moved ? 800 : 100, job);
        insertFeedbackLoopStep(job, { approved: !moved, iterations: moved ? 4 : 1, terminationReason: "done",
          passes: [{ iteration: 1, costUsd: 99, implementOutcome: "success", reviewApproved: !moved }] });
        call.run(impl, impl, "implementation", "bedrock", "implementer", usage);
      }
      const empty = { provider: null, model: null, selections: [], issues: 0, movedIssues: 0,
        jobs: 0, approvedJobs: 0, approvedPct: null, oneShotPct: null, avgPasses: null,
        avgDurationMs: null, stoppedJobs: 0, tokensIn: null, tokensOut: null,
        costUsd: null, estimatedCostUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 0,
        tierUnknownCalls: 0, cacheReadTokens: null, cacheCreationTokens: null, byKind: [], bySize: emptyBySize, stageJobs: 0, stageAvgDurationMs: null };
      const prices = [{ model: "excluded-planner", inputUsd: "1", outputUsd: "2", cacheReadUsd: "0", cacheWriteUsd: "0" }];
      expect(rc.getFleetReport({}, prices).abTest).toEqual([{ projectKey: "project", stage: "planning",
        first: empty, second: { provider: "openai", model: "planner",
          selections: [{ provider: "openai", providers: ["openai"], model: "planner", jobs: 1, results: selectionResults({
            issues: 1, stageJobs: 1, stageAvgDurationMs: 50, jobs: 1, oneShotPct: 1,
            approvedJobs: 1, approvedPct: 1, avgPasses: 1, avgDurationMs: 100,
            costUsd: 3, tokensIn: 10, tokensOut: 2,
          }) }], issues: 2, movedIssues: 1,
          jobs: 1, approvedJobs: 1, approvedPct: 1, oneShotPct: 1, avgPasses: 1,
          avgDurationMs: 100, stoppedJobs: 0, tokensIn: 10, tokensOut: 2,
          costUsd: 3, estimatedCostUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 1,
          tierUnknownCalls: 0, cacheReadTokens: null, cacheCreationTokens: null, byKind: [{ kind: null, jobs: 1, calls: 1, failedCalls: 0, timedOutCalls: 0, tokensIn: 10, tokensOut: 2, cacheReadTokens: null, cacheCreationTokens: null, costUsd: 3, listPriceCostUsd: null, listPriceMissingCalls: 1, tierUnknownCalls: 0, requests: null, durationMs: null }],
          bySize: { ...emptyBySize, unknown: { issues: 1, jobs: 1, approvedJobs: 1, approvedPct: 1,
            oneShotPct: 1, avgPasses: 1, costUsd: 3, listPriceCostUsd: null, listPriceMissingCalls: 1,
            tierUnknownCalls: 0 } },
          stageJobs: 1, stageAvgDurationMs: 50 } }]);
      db.prepare("DELETE FROM run_agent_config_snapshots WHERE dispatch_id = 'stable'").run();
      expect(rc.getFleetReport({}, prices).abTest).toEqual([{ projectKey: "project", stage: "planning",
        first: empty, second: { ...empty, issues: 1, movedIssues: 1 } }]);
    },
  );

  it("moves an issue with one implementation call on the stored stage fallback model", () => {
    insertDispatch({ repo: "acme/repo", dispatchId: "stage-fallback" });
    storeSnapshot("stage-fallback", "primary", false, { row: "second", issueId: "issue" }, "openai", "stage-fallback-model");
    const db = dedup.getDb();
    db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES ('call', 'stage-fallback', 'implementation', 'profile', 1, 'codex', 'openai',
        'stage-fallback-model', 'openai-api-key', 'succeeded', 1, ?)`)
      .run(JSON.stringify({ costUsd: 5, tokensIn: 100, tokensOut: 10, costStatus: "reported" }));
    expect(rc.getFleetReport().abTest[0]!.second).toMatchObject({
      issues: 1, movedIssues: 1, jobs: 0, costUsd: null, tokensIn: null, tokensOut: null,
    });
  });

  it("moves no-second-row issues even when the chosen entry and calls match", () => {
    const db = dedup.getDb();
    for (const [dispatchId, cost] of [["stable", 2], ["fallback", 50], ["retry", 20]] as const) {
      const id = insertDispatch({ repo: "acme/repo", dispatchId });
      insertFeedbackLoopStep(id, { approved: dispatchId === "stable", iterations: cost,
        terminationReason: "done", passes: [{ iteration: 1, costUsd: cost, implementOutcome: "success", reviewApproved: true }] });
      storeSnapshot(dispatchId, "second-model", false, { row: "second", chosen: 1,
        issueId: dispatchId === "stable" ? "stable" : "moved",
        ...(dispatchId === "fallback" ? { reason: "no-second-row" as const } : {}) });
      db.prepare(`INSERT INTO model_invocation_attribution
        (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
        VALUES (?, ?, 'implementation', 'test', 1, 'codex', 'openai', 'second-model', 'test', 'succeeded', 1, ?)`)
        .run(dispatchId, dispatchId, JSON.stringify({ costUsd: cost, tokensIn: cost * 10, tokensOut: cost, costStatus: "reported" }));
    }
    expect(rc.getFleetReport().abTest[0]!.second).toMatchObject({
      provider: "openai", model: "second-model", issues: 2, movedIssues: 1, jobs: 1,
      approvedJobs: 1, approvedPct: 1, avgPasses: 2, stoppedJobs: 0,
      costUsd: 2, estimatedCostUsd: null, tokensIn: 20, tokensOut: 2,
    });
  });

  it("takes labels only from unmoved issues, excluding every run of a moved issue", () => {
    for (const dispatchId of ["stable", "fallback", "retry"]) insertDispatch({ repo: "acme/repo", dispatchId });
    storeSnapshot("stable", "second-model", false, { row: "second", issueId: "stable" });
    storeSnapshot("fallback", "first-model", false,
      { row: "second", issueId: "moved", reason: "no-second-row" }, "anthropic");
    storeSnapshot("retry", "other-model", false, { row: "second", issueId: "moved" }, "anthropic");
    expect(rc.getFleetReport().abTest[0]!.second).toMatchObject({
      provider: "openai", model: "second-model", issues: 2, movedIssues: 1, jobs: 1,
    });
  });

  it("names each stored selection with its job count when a group's model changed", () => {
    for (const [dispatchId, provider, model] of [
      ["sel-a1", "openai", "model-a"],
      ["sel-a2", "openai", "model-a"],
      ["sel-b", "anthropic", "model-b"],
    ] as const) {
      insertDispatch({ repo: "acme/repo", dispatchId });
      storeSnapshot(dispatchId, model, false, { row: "second", issueId: dispatchId }, provider);
    }
    const group = rc.getFleetReport().abTest[0]!.second;
    expect(group.provider).toBeNull();
    expect(group.model).toBeNull();
    expect(group.stageJobs).toBe(3);
    expect(group.selections).toEqual([
      { provider: "openai", providers: ["openai"], model: "model-a", jobs: 2, results: selectionResults({ issues: 2, stageJobs: 2, jobs: 2 }) },
      { provider: "anthropic", providers: ["anthropic"], model: "model-b", jobs: 1, results: selectionResults({ issues: 1, stageJobs: 1, jobs: 1 }) },
    ]);
  });

  it("keeps one selection's labels and an empty group's selections", () => {
    insertDispatch({ repo: "acme/repo", dispatchId: "single-selection" });
    storeSnapshot("single-selection", "only-model", false, { row: "second", issueId: "only-issue" }, "openai");
    const report = rc.getFleetReport().abTest[0]!;
    expect(report.second.provider).toBe("openai");
    expect(report.second.model).toBe("only-model");
    expect(report.second.stageJobs).toBe(1);
    expect(report.second.selections).toEqual([
      { provider: "openai", providers: ["openai"], model: "only-model", jobs: 1, results: selectionResults({ issues: 1, stageJobs: 1, jobs: 1 }) },
    ]);
    expect(report.first.provider).toBeNull();
    expect(report.first.model).toBeNull();
    expect(report.first.selections).toEqual([]);
  });

  it("skips a row with no stored selection and keeps one entry with null labels", () => {
    const db = dedup.getDb();
    const real = insertDispatch({ repo: "acme/repo", dispatchId: "real-selection" });
    db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 100 WHERE id = ?").run(real);
    insertFeedbackLoopStep(real, { approved: true, iterations: 1, terminationReason: "done",
      passes: [{ iteration: 1, costUsd: 9, implementOutcome: "success", reviewApproved: true }] });
    storeSnapshot("real-selection", "real-model", false, { row: "second", issueId: "real-issue" }, "openai");
    const plain = insertDispatch({ repo: "acme/repo", dispatchId: "no-selection" });
    db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 300 WHERE id = ?").run(plain);
    insertFeedbackLoopStep(plain, { approved: false, iterations: 3, terminationReason: "done",
      passes: [{ iteration: 1, costUsd: 1, implementOutcome: "success", reviewApproved: false }] });
    const call = db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, 'implementation', 'test', 1, 'codex', 'openai', ?, 'test', 'succeeded', 1, ?)`);
    call.run("real-call", "real-selection", "real-model",
      JSON.stringify({ costUsd: 2, tokensIn: 10, tokensOut: 2, costStatus: "reported" }));
    call.run("plain-call", "no-selection", "plain-model",
      JSON.stringify({ costUsd: 5, tokensIn: 100, tokensOut: 10, costStatus: "reported" }));
    // A record whose snapshot does not validate yields a row with no stored selection.
    db.prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1)`).run("no-selection-snapshot", "no-selection", "project",
      JSON.stringify({
        abTests: [{ row: "second", issueId: "no-selection-issue" }],
        selection: { implementation: { chosen: 1 } },
      }), "{}", "{}");
    const group = rc.getFleetReport().abTest[0]!.second;
    expect(group.stageJobs).toBe(2);
    // The absent selection counts as another value in the legacy labels.
    expect(group.provider).toBeNull();
    expect(group.model).toBeNull();
    expect(group.selections).toEqual([
      { provider: "openai", providers: ["openai"], model: "real-model", jobs: 1, results: selectionResults({
        issues: 1, stageJobs: 1, stageAvgDurationMs: 100, jobs: 1, oneShotPct: 1, approvedJobs: 1,
        approvedPct: 1, avgPasses: 1, avgDurationMs: 100, costUsd: 2, tokensIn: 10, tokensOut: 2,
      }) },
    ]);
    // The unselected row is in the group total only, so the selected part is smaller.
    expect(group).toMatchObject({
      jobs: 2, approvedJobs: 1, approvedPct: 0.5, oneShotPct: 0.5, avgPasses: 2,
      avgDurationMs: 200, stageAvgDurationMs: 200, costUsd: 7, tokensIn: 110, tokensOut: 12,
    });
    const part = group.selections[0]!.results;
    expect(part.jobs).toBeLessThan(group.jobs);
    expect(part.stageJobs).toBeLessThan(group.stageJobs);
    expect(part.costUsd).toBeLessThan(group.costUsd!);
    expect(part.tokensIn).toBeLessThan(group.tokensIn!);
    expect(part.tokensOut).toBeLessThan(group.tokensOut!);
  });

  it("gives each selection of an implementation group its own figures and reconciles to the group", () => {
    const db = dedup.getDb();
    const call = db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, 'implementation', 'test', 1, 'codex', ?, ?, 'test', 'succeeded', 1, ?)`);
    const fixtures: Array<{
      id: string; provider: string; model: string; approved: boolean; passes: number;
      duration: number; status?: string; usage: Record<string, unknown>;
    }> = [
      { id: "two-sel-a1", provider: "openai", model: "model-a", approved: true, passes: 1, duration: 100,
        usage: { costUsd: 2, tokensIn: 10, tokensOut: 2, costStatus: "reported" } },
      { id: "two-sel-a2", provider: "openai", model: "model-a", approved: false, passes: 3, duration: 300,
        usage: { tokensIn: 20, tokensOut: 4, costStatus: "unavailable" } },
      { id: "two-sel-b1", provider: "anthropic", model: "model-b", approved: true, passes: 1, duration: 200,
        usage: { costUsd: 7, tokensIn: 30, tokensOut: 6, costStatus: "reported" } },
      // Only model-b stops, so a mixed figure cannot pass for either selection.
      { id: "two-sel-b2", provider: "anthropic", model: "model-b", approved: false, passes: 2, duration: 400,
        status: "timed_out", usage: { costUsd: 3, tokensIn: 40, tokensOut: 8, costStatus: "reported" } },
    ];
    for (const fixture of fixtures) {
      const job = insertDispatch({ repo: "acme/repo", dispatchId: fixture.id, status: fixture.status });
      db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + ? WHERE id = ?").run(fixture.duration, job);
      insertFeedbackLoopStep(job, { approved: fixture.approved, iterations: fixture.passes, terminationReason: "done",
        passes: [{ iteration: 1, costUsd: 0, implementOutcome: "success", reviewApproved: fixture.approved }] });
      storeSnapshot(fixture.id, fixture.model, false,
        { row: "second", issueId: `${fixture.id}-issue` }, fixture.provider);
      call.run(`${fixture.id}-call`, fixture.id, fixture.provider, fixture.model, JSON.stringify(fixture.usage));
    }
    const prices = [{ model: "model-a", inputUsd: "0.01", outputUsd: "0.02", cacheReadUsd: "0", cacheWriteUsd: "0" }];
    const group = rc.getFleetReport({}, prices).abTest[0]!.second;
    // Equal job counts sort by provider, so anthropic's model-b comes first.
    expect(group.selections).toEqual([
      { provider: "anthropic", providers: ["anthropic"], model: "model-b", jobs: 2, results: selectionResults({
        issues: 2, stageJobs: 2, stageAvgDurationMs: 300, jobs: 2, oneShotPct: 0.5, approvedJobs: 1,
        approvedPct: 0.5, avgPasses: 1.5, avgDurationMs: 300, stoppedJobs: 1, costUsd: 10,
        tokensIn: 70, tokensOut: 14,
      }) },
      { provider: "openai", providers: ["openai"], model: "model-a", jobs: 2, results: selectionResults({
        issues: 2, stageJobs: 2, stageAvgDurationMs: 200, jobs: 2, oneShotPct: 0.5, approvedJobs: 1,
        approvedPct: 0.5, avgPasses: 2, avgDurationMs: 200, stoppedJobs: 0, costUsd: 2, estimatedCostUsd: 0.28,
        tokensIn: 30, tokensOut: 6,
      }) },
    ]);
    // Distinct stopped-job counts and average durations prove each part is its own rows.
    expect(group.selections[0]!.results.stoppedJobs).not.toBe(group.selections[1]!.results.stoppedJobs);
    expect(group.selections[0]!.results.stageAvgDurationMs).not.toBe(group.selections[1]!.results.stageAvgDurationMs);
    expect(group).toMatchObject({ stageJobs: 4, jobs: 4, stoppedJobs: 1, approvedJobs: 2,
      avgDurationMs: 250, costUsd: 12, estimatedCostUsd: 0.28, tokensIn: 100, tokensOut: 20 });
    const parts = group.selections.map(entry => entry.results);
    expect(parts.reduce((sum, part) => sum + part.stageJobs, 0)).toBe(group.stageJobs);
    expect(parts.reduce((sum, part) => sum + part.jobs, 0)).toBe(group.jobs);
    expect(parts.reduce((sum, part) => sum + (part.costUsd ?? 0), 0)).toBeCloseTo(group.costUsd!, 10);
    expect(parts.reduce((sum, part) => sum + (part.estimatedCostUsd ?? 0), 0)).toBeCloseTo(group.estimatedCostUsd!, 10);
    expect(parts.reduce((sum, part) => sum + (part.tokensIn ?? 0), 0)).toBe(group.tokensIn);
    expect(parts.reduce((sum, part) => sum + (part.tokensOut ?? 0), 0)).toBe(group.tokensOut);
  });

  it("attributes each planning result job to the plan row that governed it", () => {
    const db = dedup.getDb();
    const base = Date.now() - 100_000;
    const call = db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, 'planning', 'test', 1, 'codex', ?, ?, 'test', 'succeeded', 1, ?)`);
    const plan = (dispatchId: string, repo: string, issueId: string, at: number,
      provider: string, model: string, duration: number, costUsd: number) => {
      const job = insertDispatch({ repo, dispatchId, issueId, phase: "planning", dispatchedAt: at });
      db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + ? WHERE id = ?").run(duration, job);
      storeSnapshot(dispatchId, model, false, { row: "second", issueId, stage: "planning" }, provider);
      call.run(`${dispatchId}-call`, dispatchId, provider, model,
        JSON.stringify({ costUsd, tokensIn: 10, tokensOut: 1, costStatus: "reported" }));
    };
    // The issue's first plan lives in another repository; the same-repository plan is
    // later. planStartsByProject admits a same-repository result job before that plan.
    plan("plan-other-repo", "other/repo", "issue-2", base, "openai", "model-a", 100, 1);
    plan("plan-first", "acme/repo", "issue-1", base + 1000, "openai", "model-a", 100, 1);
    plan("plan-second", "acme/repo", "issue-1", base + 3000, "anthropic", "model-b", 200, 2);
    plan("plan-same-repo", "acme/repo", "issue-2", base + 2000, "anthropic", "model-b", 200, 2);
    const impl = (dispatchId: string, issueId: string, at: number, approved: boolean, passes: number, duration: number) => {
      const job = insertDispatch({ repo: "acme/repo", dispatchId, issueId, dispatchedAt: at });
      db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + ? WHERE id = ?").run(duration, job);
      insertFeedbackLoopStep(job, { approved, iterations: passes, terminationReason: "done",
        passes: [{ iteration: 1, costUsd: 0, implementOutcome: "success", reviewApproved: approved }] });
      storeSnapshot(dispatchId, "implementer");
    };
    // Before the same-repository plan, so the earliest same-repository plan governs it.
    impl("impl-early", "issue-2", base + 1500, true, 1, 80);
    // Between the issue's two plans, at the second plan's dispatch time, and after it.
    impl("impl-before", "issue-1", base + 2000, false, 2, 50);
    impl("impl-at", "issue-1", base + 3000, true, 1, 60);
    impl("impl-after", "issue-1", base + 4000, true, 1, 70);
    const group = rc.getFleetReport().abTest[0]!.second;
    const byModel = Object.fromEntries(group.selections.map(entry => [entry.model, entry]));
    expect(byModel["model-a"]).toEqual({ provider: "openai", providers: ["openai"], model: "model-a", jobs: 2, results: selectionResults({
      issues: 2, stageJobs: 2, stageAvgDurationMs: 100, jobs: 1, oneShotPct: 0, approvedJobs: 0,
      approvedPct: 0, avgPasses: 2, avgDurationMs: 50, costUsd: 2, tokensIn: 20, tokensOut: 2,
    }) });
    expect(byModel["model-b"]).toEqual({ provider: "anthropic", providers: ["anthropic"], model: "model-b", jobs: 2, results: selectionResults({
      issues: 2, stageJobs: 2, stageAvgDurationMs: 200, jobs: 3, oneShotPct: 1, approvedJobs: 3,
      approvedPct: 1, avgPasses: 1, avgDurationMs: 70, costUsd: 4, tokensIn: 20, tokensOut: 2,
    }) });
    expect(group).toMatchObject({ stageJobs: 4, jobs: 4, issues: 2, movedIssues: 0, costUsd: 6,
      tokensIn: 40, tokensOut: 4 });
    // Each result job is in exactly one selection, and the parts add up to the group.
    expect(group.selections.reduce((sum, entry) => sum + entry.results.jobs, 0)).toBe(group.jobs);
    expect(group.selections.reduce((sum, entry) => sum + entry.results.stageJobs, 0)).toBe(group.stageJobs);
  });

  it("normalizes and orders selections by jobs, then provider, then model", () => {
    for (const [dispatchId, provider, model] of [
      ["tie-a", "openai", "coa\u0000lesced"],
      ["tie-b", "openai", "coalesced"],
      ["tie-c", "anthropic", "zeta"],
      ["tie-d", "openai", "alpha"],
      ["tie-e", "openai", "beta"],
    ] as const) {
      insertDispatch({ repo: "acme/repo", dispatchId });
      storeSnapshot(dispatchId, model, false, { row: "second", issueId: dispatchId }, provider);
    }
    expect(rc.getFleetReport().abTest[0]!.second.selections).toEqual([
      { provider: "openai", providers: ["openai"], model: "coalesced", jobs: 2, results: selectionResults({ issues: 2, stageJobs: 2, jobs: 2 }) },
      { provider: "anthropic", providers: ["anthropic"], model: "zeta", jobs: 1, results: selectionResults({ issues: 1, stageJobs: 1, jobs: 1 }) },
      { provider: "openai", providers: ["openai"], model: "alpha", jobs: 1, results: selectionResults({ issues: 1, stageJobs: 1, jobs: 1 }) },
      { provider: "openai", providers: ["openai"], model: "beta", jobs: 1, results: selectionResults({ issues: 1, stageJobs: 1, jobs: 1 }) },
    ]);
  });

  it("gives one model used on two providers one part with figures over both", () => {
    const db = dedup.getDb();
    const call = db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, 'implementation', 'test', 1, 'codex', ?, ?, 'test', 'succeeded', 1, ?)`);
    const fixtures: Array<{
      id: string; provider: string; model: string; issueId: string;
      approved: boolean; passes: number; duration: number;
      costUsd: number; tokensIn: number; tokensOut: number;
    }> = [
      // The same issue ran on two providers, so the model's distinct issue count must
      // not add the two rows; and one row is not a one-shot, so its rate is not 1.
      { id: "shared-openai-1", provider: "openai", model: "shared", issueId: "shared-1",
        approved: true, passes: 1, duration: 100, costUsd: 2, tokensIn: 10, tokensOut: 2 },
      { id: "shared-anthropic-1", provider: "anthropic", model: "shared", issueId: "shared-1",
        approved: false, passes: 3, duration: 300, costUsd: 5, tokensIn: 20, tokensOut: 4 },
      { id: "shared-anthropic-2", provider: "anthropic", model: "shared", issueId: "shared-2",
        approved: true, passes: 1, duration: 200, costUsd: 7, tokensIn: 30, tokensOut: 6 },
      { id: "other-openai-1", provider: "openai", model: "other", issueId: "other-1",
        approved: true, passes: 1, duration: 400, costUsd: 11, tokensIn: 40, tokensOut: 8 },
    ];
    for (const fixture of fixtures) {
      const job = insertDispatch({ repo: "acme/repo", dispatchId: fixture.id });
      db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + ? WHERE id = ?").run(fixture.duration, job);
      insertFeedbackLoopStep(job, { approved: fixture.approved, iterations: fixture.passes, terminationReason: "done",
        passes: [{ iteration: 1, costUsd: 0, implementOutcome: "success", reviewApproved: fixture.approved }] });
      storeSnapshot(fixture.id, fixture.model, false,
        { row: "second", issueId: fixture.issueId }, fixture.provider);
      call.run(`${fixture.id}-call`, fixture.id, fixture.provider, fixture.model,
        JSON.stringify({ costUsd: fixture.costUsd, tokensIn: fixture.tokensIn, tokensOut: fixture.tokensOut, costStatus: "reported" }));
    }
    // A row whose snapshot carries no valid selection is in the group total only.
    const unselected = insertDispatch({ repo: "acme/repo", dispatchId: "unselected" });
    db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 500 WHERE id = ?").run(unselected);
    insertFeedbackLoopStep(unselected, { approved: true, iterations: 1, terminationReason: "done",
      passes: [{ iteration: 1, costUsd: 0, implementOutcome: "success", reviewApproved: true }] });
    db.prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1)`).run("unselected-snapshot", "unselected", "project",
      JSON.stringify({ abTests: [{ row: "second", issueId: "unselected-issue" }], selection: { implementation: { chosen: 1 } } }),
      "{}", "{}");
    call.run("unselected-call", "unselected", "openai", "unselected-model",
      JSON.stringify({ costUsd: 13, tokensIn: 50, tokensOut: 10, costStatus: "reported" }));

    const group = rc.getFleetReport().abTest[0]!.second;
    // One part per model: the shared model is one entry naming both providers, not two.
    expect(group.selections).toEqual([
      { provider: "anthropic, openai", providers: ["anthropic", "openai"], model: "shared", jobs: 3, results: selectionResults({
        // Two distinct issues, not three rows; the overlapping issue counts once.
        issues: 2, stageJobs: 3, stageAvgDurationMs: 200, jobs: 3, oneShotPct: 2 / 3, approvedJobs: 2,
        approvedPct: 2 / 3, avgPasses: 5 / 3, avgDurationMs: 200, stoppedJobs: 0, costUsd: 14,
        tokensIn: 60, tokensOut: 12,
      }) },
      { provider: "openai", providers: ["openai"], model: "other", jobs: 1, results: selectionResults({
        issues: 1, stageJobs: 1, stageAvgDurationMs: 400, jobs: 1, oneShotPct: 1, approvedJobs: 1,
        approvedPct: 1, avgPasses: 1, avgDurationMs: 400, stoppedJobs: 0, costUsd: 11,
        tokensIn: 40, tokensOut: 8,
      }) },
    ]);
    expect(group).toMatchObject({
      stageJobs: 5, jobs: 5, issues: 4, movedIssues: 0, approvedJobs: 4, approvedPct: 0.8,
      oneShotPct: 0.8, avgPasses: 1.4, avgDurationMs: 300, stoppedJobs: 0,
      costUsd: 38, tokensIn: 150, tokensOut: 30,
    });
    // The unselected row stays in the group total, so the parts add up to less.
    expect(group.selections.reduce((sum, entry) => sum + entry.results.jobs, 0)).toBe(4);
    expect(group.selections.reduce((sum, entry) => sum + entry.results.stageJobs, 0)).toBe(4);
  });

  it("excludes moved issues from selections and reconciles to stageJobs", () => {
    for (const dispatchId of ["sel-stable", "sel-fallback", "sel-retry"]) {
      insertDispatch({ repo: "acme/repo", dispatchId });
    }
    storeSnapshot("sel-stable", "second-model", false, { row: "second", issueId: "stable" });
    storeSnapshot("sel-fallback", "first-model", false,
      { row: "second", issueId: "moved", reason: "no-second-row" }, "anthropic");
    storeSnapshot("sel-retry", "other-model", false, { row: "second", issueId: "moved" }, "anthropic");
    const group = rc.getFleetReport().abTest[0]!.second;
    expect(group.selections).toEqual([
      { provider: "openai", providers: ["openai"], model: "second-model", jobs: 1, results: selectionResults({ issues: 1, stageJobs: 1, jobs: 1 }) },
    ]);
    expect(group.selections.reduce((sum, entry) => sum + entry.jobs, 0)).toBe(group.stageJobs);
  });

  it("uses stored issue identity, excludes whole moved issues, and shares model denominators", () => {
    const db = dedup.getDb();
    const call = db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, ?, 'test', 1, 'codex', 'openai', ?, 'test', 'succeeded', 1, ?)`);
    const fixtures: Array<{ row: "first" | "second"; issue: number; passes: number; approved: boolean; duration: number; cost: number; tokens: number }> = [];
    for (const row of ["first", "second"] as const) {
      for (let issue = 0; issue < 4; issue++) {
        for (let repeat = 0; repeat < (issue < 2 ? 2 : 1); repeat++) {
          const f = { row, issue, passes: issue + 1, approved: issue % 2 === 0, duration: (issue + 1) * 100, cost: issue + 0.5, tokens: issue * 10 };
          fixtures.push(f);
          const dispatchId = `${row}-${issue}-${repeat}`;
          // Review-fix rows deliberately have no tracker identifier and share an unrelated job issue id.
          const id = insertDispatch({ repo: "acme/repo", dispatchId, phase: repeat ? "review-fix" : "implementation" });
          db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + ? WHERE id = ?").run(f.duration, id);
          insertFeedbackLoopStep(id, { approved: f.approved, iterations: f.passes, terminationReason: "done", passes: [{ iteration: 1, implementOutcome: "success", reviewApproved: issue === 2, costUsd: 999 }] });
          storeSnapshot(dispatchId, row, false, { row, issueId: `${row}-issue-${issue}` });
          call.run(dispatchId, dispatchId, "implementation", issue === 0 && repeat ? "fallback" : row,
            JSON.stringify({ tokensIn: f.tokens, tokensOut: 2, costUsd: f.cost, costStatus: issue === 3 ? "unavailable" : "reported" }));
          call.run(`${dispatchId}-review`, dispatchId, "review", "different-review", JSON.stringify({ costUsd: 100, costStatus: "reported" }));
        }
      }
    }
    const prices = ["first", "second"].map(model => ({ model, inputUsd: "0.01", outputUsd: "0.02", cacheReadUsd: "0", cacheWriteUsd: "0" }));
    const baseline = rc.getFleetReport({}, prices);
    for (const row of ["first", "second"] as const) {
      const eligible = fixtures.filter(f => f.row === row && f.issue !== 0);
      const group = baseline.abTest[0]![row];
      expect(baseline.abTest[0]!.stage).toBe("implementation");
      expect(group).toEqual({ cacheReadTokens: null, cacheCreationTokens: null, byKind: [{ kind: null, jobs: eligible.length, calls: eligible.length, failedCalls: 0, timedOutCalls: 0, cacheReadTokens: null, cacheCreationTokens: null, requests: null, durationMs: null, tokensIn: eligible.reduce((n, f) => n + f.tokens, 0), tokensOut: eligible.length * 2, costUsd: eligible.filter(f => f.issue !== 3).reduce((n, f) => n + f.cost, 0), listPriceCostUsd: eligible.reduce((n, f) => n + (f.tokens + 2 * 2) / 100, 0), listPriceMissingCalls: 0, tierUnknownCalls: 0 }], stageJobs: eligible.length, stageAvgDurationMs: eligible.reduce((n, f) => n + f.duration, 0) / eligible.length, provider: "openai", model: row,
        selections: [{ provider: "openai", providers: ["openai"], model: row, jobs: eligible.length, results: {
          issues: 3, stageJobs: eligible.length,
          stageAvgDurationMs: eligible.reduce((n, f) => n + f.duration, 0) / eligible.length,
          jobs: eligible.length,
          oneShotPct: eligible.filter(f => f.issue === 2).length / eligible.length,
          approvedJobs: eligible.filter(f => f.approved).length,
          approvedPct: eligible.filter(f => f.approved).length / eligible.length,
          avgPasses: eligible.reduce((n, f) => n + f.passes, 0) / eligible.length,
          avgDurationMs: eligible.reduce((n, f) => n + f.duration, 0) / eligible.length,
          stoppedJobs: 0,
          costUsd: eligible.filter(f => f.issue !== 3).reduce((n, f) => n + f.cost, 0),
          estimatedCostUsd: eligible.filter(f => f.issue === 3).reduce((n, f) => n + (f.tokens + 2 * 2) / 100, 0),
          tokensIn: eligible.reduce((n, f) => n + f.tokens, 0), tokensOut: eligible.length * 2,
        } }], issues: 4, movedIssues: 1,
        jobs: eligible.length, oneShotPct: eligible.filter(f => f.issue === 2).length / eligible.length,
        approvedJobs: eligible.filter(f => f.approved).length,
        approvedPct: eligible.filter(f => f.approved).length / eligible.length,
        avgPasses: eligible.reduce((n, f) => n + f.passes, 0) / eligible.length,
        avgDurationMs: eligible.reduce((n, f) => n + f.duration, 0) / eligible.length,
        stoppedJobs: 0, costUsd: eligible.filter(f => f.issue !== 3).reduce((n, f) => n + f.cost, 0),
        estimatedCostUsd: eligible.filter(f => f.issue === 3).reduce((n, f) => n + (f.tokens + 2 * 2) / 100, 0),
        listPriceCostUsd: eligible.reduce((n, f) => n + (f.tokens + 2 * 2) / 100, 0),
        listPriceMissingCalls: 0, tierUnknownCalls: 0,
        tokensIn: eligible.reduce((n, f) => n + f.tokens, 0), tokensOut: eligible.length * 2,
        // No size capture is stored in this test, so every eligible issue is unknown.
        bySize: { ...emptyBySize, unknown: {
          issues: 3, jobs: eligible.length,
          approvedJobs: eligible.filter(f => f.approved).length,
          approvedPct: eligible.filter(f => f.approved).length / eligible.length,
          oneShotPct: eligible.filter(f => f.issue === 2).length / eligible.length,
          avgPasses: eligible.reduce((n, f) => n + f.passes, 0) / eligible.length,
          costUsd: eligible.filter(f => f.issue !== 3).reduce((n, f) => n + f.cost, 0),
          listPriceCostUsd: eligible.reduce((n, f) => n + (f.tokens + 2 * 2) / 100, 0),
          listPriceMissingCalls: 0, tierUnknownCalls: 0,
        } } });
    }
    db.prepare("DELETE FROM run_agent_config_snapshots").run();
    const without = rc.getFleetReport({}, prices);
    expect(without.abTest).toEqual([]);
    expect({ ...baseline, abTest: [] }).toEqual(without);
    expect(rc.getFleetReport({ days: 0 }).abTest).toEqual([]);
    expect(rc.getFleetReport({ repo: "missing" }).abTest).toEqual([]);
  });

  it.each([
    { name: "first row choosing entry 2 without calls", row: "first", chosen: 1, provider: null, moved: 1 },
    { name: "second row choosing entry 3 without calls", row: "second", chosen: 2, provider: null, moved: 1 },
    { name: "same model with another provider", row: "second", chosen: 1, provider: "anthropic", moved: 1 },
    { name: "matching entry, model and provider", row: "second", chosen: 1, provider: "openai", moved: 0 },
  ] as const)("$name", ({ row, chosen, provider, moved }) => {
    insertDispatch({ repo: "acme/repo", dispatchId: "run" });
    storeSnapshot("run", "chosen", false, { row, chosen, issueId: "issue" });
    if (provider) dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES ('call', 'run', 'implementation', 'test', 1, 'codex', ?, 'chosen', 'test', 'succeeded', 1, ?)`)
      .run(provider, JSON.stringify({ costUsd: 5, tokensIn: 10, costStatus: "reported" }));
    const project = rc.getFleetReport().abTest[0]!;
    expect(project[row]).toMatchObject({ issues: 1, movedIssues: moved, jobs: 1 - moved,
      costUsd: provider && !moved ? 5 : null, tokensIn: provider && !moved ? 10 : null });
    expect(project[row === "first" ? "second" : "first"]).toMatchObject({ issues: 0, movedIssues: 0, jobs: 0 });
  });

  it("counts no-second-row and call-free stopped jobs, preserving unknown measurements", () => {
    insertDispatch({ repo: "acme/repo", dispatchId: "only", status: "timed_out" });
    storeSnapshot("only", "chosen", false, { row: "second", issueId: "stored", reason: "no-second-row" });
    for (const [dispatchId, repo, dispatchedAt] of [
      ["old-ab", "acme/repo", Date.now() - 40 * 86400000],
      ["test-ab", "test-org/repo", Date.now()],
      ["other-ab", "other/repo", Date.now()],
    ] as const) {
      insertDispatch({ repo, dispatchId, dispatchedAt });
      storeSnapshot(dispatchId, "excluded", false, { row: "first", issueId: dispatchId });
    }
    const [project] = rc.getFleetReport({ repo: "acme/repo" }).abTest;
    expect(project!.second).toMatchObject({ provider: null, model: null, issues: 1, jobs: 0, movedIssues: 1, stoppedJobs: 0,
      approvedJobs: 0, oneShotPct: null, avgPasses: null, avgDurationMs: null, costUsd: null, tokensIn: null });
    expect(project!.first).toMatchObject({ issues: 0, jobs: 0, provider: null, model: null });
  });

  it("keeps an issue whose other-row call is plan-check and charges it under that kind", () => {
    insertDispatch({ repo: "acme/repo", dispatchId: "plan-check", phase: "planning", issueId: "issue" });
    storeSnapshot("plan-check", "planner", false, { row: "second", issueId: "issue", stage: "planning" });
    dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES ('check', 'plan-check', 'planning', 'other', 1, 'claude', 'anthropic', 'other-model', 'anthropic-api-key', 'succeeded', 1, ?)`)
      .run(JSON.stringify({ kind: "plan-check", tokensIn: 10, tokensOut: 2, costUsd: 5, costStatus: "reported" }));
    const group = rc.getFleetReport().abTest[0]!.second;
    // The deliberate other-row check is not movement, so the issue stays in the group.
    expect(group).toMatchObject({ issues: 1, movedIssues: 0, stageJobs: 1, costUsd: 5, tokensIn: 10, tokensOut: 2 });
    expect(group.byKind).toMatchObject([{
      kind: "plan-check", jobs: 1, calls: 1, costUsd: 5, tokensIn: 10, tokensOut: 2,
    }]);
    // The deliberate other-model check stays in the selection of the row that planned.
    expect(group.selections).toEqual([{ provider: "openai", providers: ["openai"], model: "planner", jobs: 1, results: selectionResults({
      issues: 1, stageJobs: 1, costUsd: 5, tokensIn: 10, tokensOut: 2,
    }) }]);
  });

  const insertReviewCall = (kind: string) => {
    insertDispatch({ repo: "acme/repo", dispatchId: "reviewed", issueId: "issue" });
    storeSnapshot("reviewed", "reviewer", false, { row: "second", issueId: "issue", stage: "review" });
    dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES ('check', 'reviewed', 'review', 'other', 1, 'claude', 'anthropic', 'other-model', 'anthropic-api-key', 'succeeded', 1, ?)`)
      .run(JSON.stringify({ kind, tokensIn: 10, tokensOut: 2, costUsd: 5, costStatus: "reported" }));
    return rc.getFleetReport().abTest[0]!.second;
  };

  it.each(["post-push:review-check", "roll-up:review-check"])("keeps an issue whose other-row call is %s and charges it under that kind", (kind) => {
    const group = insertReviewCall(kind);
    expect(group).toMatchObject({ issues: 1, movedIssues: 0, stageJobs: 1, costUsd: 5, tokensIn: 10, tokensOut: 2 });
    expect(group.byKind).toMatchObject([{ kind, jobs: 1, calls: 1, costUsd: 5, tokensIn: 10, tokensOut: 2 }]);
  });

  it("still moves an issue with a post-push:code-review call on another model", () => {
    const group = insertReviewCall("post-push:code-review");
    expect(group).toMatchObject({ issues: 1, movedIssues: 1, stageJobs: 0, costUsd: null, tokensIn: null, tokensOut: null });
    expect(group.byKind).toEqual([]);
  });

  it.each([
    ["implement", JSON.stringify({ kind: "implement", tokensIn: 10, tokensOut: 2, costUsd: 5, costStatus: "reported" })],
    ["a missing kind", JSON.stringify({ tokensIn: 10, tokensOut: 2, costUsd: 5, costStatus: "reported" })],
    ["a malformed kind", JSON.stringify({ kind: 7, tokensIn: 10, tokensOut: 2, costUsd: 5, costStatus: "reported" })],
  ])("still moves an issue with %s call on another model", (_name, usage) => {
    insertDispatch({ repo: "acme/repo", dispatchId: "moved", phase: "planning", issueId: "issue" });
    storeSnapshot("moved", "planner", false, { row: "second", issueId: "issue", stage: "planning" });
    dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES ('call', 'moved', 'planning', 'other', 1, 'claude', 'anthropic', 'other-model', 'anthropic-api-key', 'succeeded', 1, ?)`)
      .run(usage);
    const group = rc.getFleetReport().abTest[0]!.second;
    expect(group).toMatchObject({ issues: 1, movedIssues: 1, stageJobs: 0, costUsd: null, tokensIn: null, tokensOut: null });
    expect(group.byKind).toEqual([]);
  });
});

describe("fleet A/B bySize", () => {
  const sizeKeys = ["small", "medium", "large", "unknown"] as const;

  it("splits a group's issues, jobs and costs by size, with unknown for missing and null sizes", () => {
    const db = dedup.getDb();
    const at = Date.now() - 10_000;
    const call = db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, 'implementation', 'test', 1, 'codex', 'openai', ?, 'test', 'succeeded', 1, ?)`);
    const addJob = (dispatchId: string, issueId: string, model = "model", reason?: "no-second-row") => {
      const id = insertDispatch({ repo: "acme/repo", dispatchId, dispatchedAt: at });
      storeSnapshot(dispatchId, model, false, { row: "first", issueId, ...(reason ? { reason } : {}) });
      return id;
    };
    const addCall = (dispatchId: string, invocationId: string, model: string, usage: Record<string, unknown>) =>
      call.run(invocationId, dispatchId, model, JSON.stringify(usage));

    const small1 = addJob("job-small-1", "issue-small");
    const small2 = addJob("job-small-2", "issue-small");
    const large = addJob("job-large", "issue-large", "unpriced");
    const nullSize = addJob("job-null", "issue-null");
    addJob("job-unmerged", "issue-unmerged");
    addJob("job-moved", "issue-moved", "model", "no-second-row");
    insertFeedbackLoopStep(small1, { approved: true, iterations: 1, terminationReason: "done",
      passes: [{ iteration: 1, costUsd: 0, implementOutcome: "success", reviewApproved: true }] });
    insertFeedbackLoopStep(small2, { approved: false, iterations: 3, terminationReason: "done",
      passes: [{ iteration: 1, costUsd: 0, implementOutcome: "success", reviewApproved: false }] });
    insertFeedbackLoopStep(large, { approved: true, iterations: 2, terminationReason: "done",
      passes: [{ iteration: 1, costUsd: 0, implementOutcome: "success", reviewApproved: true }] });
    insertFeedbackLoopStep(nullSize, { approved: true, iterations: 1, terminationReason: "done",
      passes: [{ iteration: 1, costUsd: 0, implementOutcome: "success", reviewApproved: true }] });

    insertCapture({ prNumber: 1, issueId: "issue-small", additions: 50, deletions: 30, changedFiles: 2 });
    insertCapture({ prNumber: 2, issueId: "issue-large", additions: 300, deletions: 50, changedFiles: 3 });
    insertCapture({ prNumber: 3, issueId: "issue-null", additions: null, deletions: null, changedFiles: null });
    insertCapture({ prNumber: 4, issueId: "issue-moved", additions: 10, deletions: 5, changedFiles: 1 });
    // issue-unmerged has no capture at all.
    addCall("job-small-1", "c-small-1", "model", { tokensIn: 10, tokensOut: 2, costUsd: 1, costStatus: "reported" });
    addCall("job-small-2", "c-small-2", "model", { tokensIn: 20, tokensOut: 4, costUsd: 2, costStatus: "reported" });
    addCall("job-large", "c-large", "unpriced", { tokensIn: 30, tokensOut: 6, costUsd: 3, costStatus: "reported" });
    addCall("job-null", "c-null", "model", { tokensIn: 40, tokensOut: 8, costUsd: 4, costStatus: "reported" });
    addCall("job-unmerged", "c-unmerged", "model", { tokensIn: 50, tokensOut: 10, costUsd: 5, costStatus: "reported" });
    addCall("job-moved", "c-moved", "model", { tokensIn: 999, tokensOut: 0, costUsd: 99, costStatus: "reported" });

    const prices = [{ model: "model", inputUsd: "0.01", outputUsd: "0.02", cacheReadUsd: "0", cacheWriteUsd: "0" }];
    const group = rc.getFleetReport({}, prices).abTest[0]!.first;

    // The group's existing keys and values do not change; the moved issue is excluded.
    expect(group).toMatchObject({ issues: 5, movedIssues: 1, jobs: 5, costUsd: 15,
      listPriceMissingCalls: 1, tierUnknownCalls: 0 });
    expect(group.listPriceCostUsd).toBeCloseTo(1.68);

    expect(Object.keys(group.bySize)).toEqual([...sizeKeys]);
    for (const part of Object.values(group.bySize)) {
      expect(Object.keys(part)).toEqual(["issues", "jobs", "approvedJobs", "approvedPct",
        "oneShotPct", "avgPasses", "costUsd", "listPriceCostUsd", "listPriceMissingCalls",
        "tierUnknownCalls"]);
    }
    expect(group.bySize.small).toMatchObject({ issues: 1, jobs: 2, approvedJobs: 1, approvedPct: 0.5,
      oneShotPct: 0.5, avgPasses: 2, costUsd: 3, listPriceMissingCalls: 0 });
    expect(group.bySize.small.listPriceCostUsd).toBeCloseTo(0.42);
    expect(group.bySize.medium).toEqual(emptySizePart);
    expect(group.bySize.large).toMatchObject({ issues: 1, jobs: 1, approvedJobs: 1, approvedPct: 1,
      oneShotPct: 1, avgPasses: 2, costUsd: 3, listPriceMissingCalls: 1 });
    expect(group.bySize.large.listPriceCostUsd).toBeNull();
    expect(group.bySize.unknown).toMatchObject({ issues: 2, jobs: 2, approvedJobs: 1, approvedPct: 1,
      oneShotPct: 1, avgPasses: 1, costUsd: 9, listPriceMissingCalls: 0 });
    expect(group.bySize.unknown.listPriceCostUsd).toBeCloseTo(1.26);

    const parts = sizeKeys.map(key => group.bySize[key]);
    expect(parts.reduce((sum, part) => sum + part.issues, 0)).toBe(group.issues - group.movedIssues);
    expect(parts.reduce((sum, part) => sum + part.jobs, 0)).toBe(group.jobs);
    expect(parts.reduce((sum, part) => sum + (part.costUsd ?? 0), 0)).toBe(group.costUsd);
    expect(parts.reduce((sum, part) => sum + (part.listPriceCostUsd ?? 0), 0)).toBe(group.listPriceCostUsd);
    expect(parts.reduce((sum, part) => sum + part.listPriceMissingCalls, 0)).toBe(group.listPriceMissingCalls);
    expect(parts.reduce((sum, part) => sum + part.tierUnknownCalls, 0)).toBe(group.tierUnknownCalls);
  });

  it("counts a tier-unknown call in its size part without adding it to list price", () => {
    const db = dedup.getDb();
    const at = Date.now() - 10_000;
    insertDispatch({ repo: "acme/repo", dispatchId: "tier-small", dispatchedAt: at });
    storeSnapshot("tier-small", "tiered", false, { row: "first", issueId: "tier-issue" });
    insertCapture({ prNumber: 1, issueId: "tier-issue", additions: 10, deletions: 5, changedFiles: 1 });
    db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES ('tier-call', 'tier-small', 'implementation', 'test', 1, 'codex', 'openai', 'tiered', 'test', 'succeeded', 1, ?)`)
      .run(JSON.stringify({ tokensIn: 1_500_000, tokensOut: 10, costUsd: 1, costStatus: "reported" }));
    const prices = [{
      model: "tiered", inputUsd: "0.01", outputUsd: "0.02", cacheReadUsd: "0", cacheWriteUsd: "0",
      tier: { minPromptTokens: 272000, inputUsd: "0.02", outputUsd: "0.04", cacheReadUsd: "0", cacheWriteUsd: "0" },
    }];

    const group = rc.getFleetReport({}, prices).abTest[0]!.first;
    // The call is over the tier minimum with no request rows, so it has no estimate.
    expect(group.bySize.small).toMatchObject({
      tierUnknownCalls: 1, listPriceMissingCalls: 0, listPriceCostUsd: null,
    });
    expect(group.bySize.medium).toEqual(emptySizePart);
    expect(group.bySize.large).toEqual(emptySizePart);
    expect(group.bySize.unknown).toEqual(emptySizePart);
    expect(group.tierUnknownCalls).toBe(1);
    const parts = sizeKeys.map(key => group.bySize[key]);
    expect(parts.reduce((sum, part) => sum + part.tierUnknownCalls, 0)).toBe(group.tierUnknownCalls);
  });

  it("takes the newest capture's size regardless of insertion order, including a newest null size", () => {
    const at = Date.now() - 10_000;
    for (const [dispatchId, issueId] of [["order-a", "order-null-newest"], ["order-b", "order-large-newest"]] as const) {
      insertDispatch({ repo: "acme/repo", dispatchId, dispatchedAt: at });
      storeSnapshot(dispatchId, "model", false, { row: "first", issueId });
    }
    // Newest first, then an older small capture.
    insertCapture({ prNumber: 1, issueId: "order-null-newest", mergedAt: 200,
      additions: null, deletions: null, changedFiles: null });
    insertCapture({ prNumber: 2, issueId: "order-null-newest", mergedAt: 100,
      additions: 10, deletions: 5, changedFiles: 1 });
    // Older small first, then a newer large capture.
    insertCapture({ prNumber: 3, issueId: "order-large-newest", mergedAt: 100,
      additions: 10, deletions: 5, changedFiles: 1 });
    insertCapture({ prNumber: 4, issueId: "order-large-newest", mergedAt: 200,
      additions: 300, deletions: 50, changedFiles: 3 });

    const group = rc.getFleetReport().abTest[0]!.first;
    expect(group.bySize.small.issues).toBe(0);
    expect(group.bySize.large.issues).toBe(1);
    expect(group.bySize.unknown.issues).toBe(1);
  });

  it("marks every issue unknown without throwing when the capture table is absent", () => {
    const at = Date.now() - 10_000;
    for (const [dispatchId, issueId] of [["no-table-a", "no-table-a"], ["no-table-b", "no-table-b"]] as const) {
      insertDispatch({ repo: "acme/repo", dispatchId, dispatchedAt: at });
      storeSnapshot(dispatchId, "model", false, { row: "first", issueId });
    }
    dedup.getDb().exec("DROP TABLE pr_merge_capture");

    const group = rc.getFleetReport().abTest[0]!.first;
    expect(group.bySize.unknown).toEqual({ issues: 2, jobs: 2, approvedJobs: 0, approvedPct: null,
      oneShotPct: null, avgPasses: null, costUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 0,
      tierUnknownCalls: 0 });
    expect(group.bySize.small).toEqual(emptySizePart);
    expect(() => rc.getFleetReport()).not.toThrow();
  });

  it("puts a planning entry's downstream jobs in their issue's part and keeps planning-only costs", async () => {
    const admission = await import("../dispatch-admission.js");
    const links = await import("../pr-links.js");
    const db = dedup.getDb();
    const at = Date.now() - 10_000;
    const call = db.prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, ?, 'test', 1, 'codex', 'openai', ?, 'test', 'succeeded', 1, ?)`);
    for (const [issueId, dispatchId] of [["small-issue", "plan-small"], ["large-issue", "plan-large"]] as const) {
      const plan = insertDispatch({ repo: "acme/repo", dispatchId, phase: "planning",
        issueId: `dispatch-${issueId}`, dispatchedAt: at });
      storeSnapshot(dispatchId, "planner", false, { row: "first", issueId, stage: "planning" });
      db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 50 WHERE id = ?").run(plan);
      call.run(`plan-${issueId}`, dispatchId, "planning", "planner",
        JSON.stringify({ tokensIn: 10, tokensOut: 2, costUsd: issueId === "small-issue" ? 2 : 3, costStatus: "reported" }));
    }
    insertCapture({ prNumber: 11, issueId: "small-issue", additions: 10, deletions: 5, changedFiles: 1 });
    insertCapture({ prNumber: 12, issueId: "large-issue", additions: 300, deletions: 50, changedFiles: 3 });

    const addImplementation = (dispatchId: string, issueId: string) => {
      const job = insertDispatch({ repo: "acme/repo", dispatchId, issueId: "unrelated", dispatchedAt: at + 100 });
      storeSnapshot(dispatchId, "implementer", false, { row: "first", issueId });
      db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 100 WHERE id = ?").run(job);
      insertFeedbackLoopStep(job, { approved: true, iterations: 1, terminationReason: "done",
        passes: [{ iteration: 1, costUsd: 99, implementOutcome: "success", reviewApproved: true }] });
      call.run(`${dispatchId}-impl`, dispatchId, "implementation", "implementer",
        JSON.stringify({ tokensIn: 999, costUsd: 99, costStatus: "reported" }));
      return job;
    };
    addImplementation("impl-small", "small-issue");
    addImplementation("impl-large", "large-issue");

    // A review-fix job's synthetic identity resolves to its linked tracker issue.
    links.linkPullRequest({ repository: "acme/repo", number: 9, url: "https://github.com/acme/repo/pull/9",
      role: "implementation", source: "result", issue: { trackerKind: "linear", mappingKey: "project",
        trackerIssueId: "small-issue", identifier: null, title: null, url: null } });
    expect(admission.acquire({ dispatchId: "fix-small", mappingKey: "project", kind: "gap-fill",
      backend: "local-docker", scope: { kind: "pr", issueId: "pr-9", installationId: "1",
        repository: "acme/repo", prNumber: 9 }, lifecycleOwner: { kind: "restate", attemptId: "fix-small" },
      cap: 5 }).ok).toBe(true);
    const fixJob = insertDispatch({ repo: "acme/repo", dispatchId: "fix-small",
      issueId: "review-fix:fix-small", phase: "review-fix", dispatchedAt: at + 200 });
    storeSnapshot("fix-small", "implementer", false);
    db.prepare("UPDATE dispatch_log SET completed_at = dispatched_at + 100 WHERE id = ?").run(fixJob);
    insertFeedbackLoopStep(fixJob, { approved: false, iterations: 2, terminationReason: "done",
      passes: [{ iteration: 1, costUsd: 99, implementOutcome: "success", reviewApproved: false }] });
    call.run("fix-small-impl", "fix-small", "implementation", "implementer",
      JSON.stringify({ tokensIn: 999, costUsd: 99, costStatus: "reported" }));
    admission.releaseByDispatchId("fix-small", "finalized");

    const prices = [{ model: "planner", inputUsd: "0.01", outputUsd: "0.02", cacheReadUsd: "0", cacheWriteUsd: "0" }];
    const entry = rc.getFleetReport({}, prices).abTest.find(candidate => candidate.stage === "planning")!;
    expect(entry.first).toMatchObject({ issues: 2, movedIssues: 0, jobs: 3, stageJobs: 2 });
    expect(entry.first.bySize.small).toMatchObject({ issues: 1, jobs: 2, approvedJobs: 1, approvedPct: 0.5,
      oneShotPct: 0.5, avgPasses: 1.5, costUsd: 2, listPriceMissingCalls: 0 });
    expect(entry.first.bySize.small.listPriceCostUsd).toBeCloseTo(0.14);
    expect(entry.first.bySize.large).toMatchObject({ issues: 1, jobs: 1, approvedJobs: 1, approvedPct: 1,
      oneShotPct: 1, avgPasses: 1, costUsd: 3, listPriceMissingCalls: 0 });
    expect(entry.first.bySize.large.listPriceCostUsd).toBeCloseTo(0.14);
    expect(entry.first.bySize.medium).toEqual(emptySizePart);
    expect(entry.first.bySize.unknown).toEqual(emptySizePart);
    const parts = sizeKeys.map(key => entry.first.bySize[key]);
    expect(parts.reduce((sum, part) => sum + part.jobs, 0)).toBe(entry.first.jobs);
    expect(parts.reduce((sum, part) => sum + (part.costUsd ?? 0), 0)).toBe(entry.first.costUsd);
  });
});
