import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type * as DedupModule from "../dedup.js";
import type * as LogModule from "../log.js";
import { makeMapping } from "./helpers/builders.js";
import { testDb } from "./helpers/test-db.js";

let dedup: typeof DedupModule;
let log: typeof LogModule;
let links: typeof import("../pr-links.js");
let config: typeof import("../config.js");

beforeEach(async () => {
  ({ dedup, log, links, config } = (await testDb({ modules: { dedup: () => import("../dedup.js"), log: () => import("../log.js"), links: () => import("../pr-links.js"), config: () => import("../config.js") } })).modules);
});

describe("updateJobStatus pr_url handling", () => {
  it("preserves an existing pr_url when the caller passes none", () => {
    const id = log.appendLog({ issueId: "i1", executionMode: "github-actions" });
    log.updateJobPrUrl(id, "https://github.com/o/r/pull/5");
    log.updateJobStatus(id, "completed", "success", null);
    expect(log.getJobById(id)?.prUrl).toBe("https://github.com/o/r/pull/5");
  });

  it("records a fresh pr_url when provided", () => {
    const id = log.appendLog({ issueId: "i2", executionMode: "github-actions" });
    log.updateJobStatus(id, "completed", "success", "https://github.com/o/r/pull/9");
    expect(log.getJobById(id)?.prUrl).toBe("https://github.com/o/r/pull/9");
  });

  it("overwrites an older pr_url when a new one is provided", () => {
    const id = log.appendLog({ issueId: "i3", executionMode: "github-actions" });
    log.updateJobPrUrl(id, "https://github.com/o/r/pull/5");
    log.updateJobStatus(id, "completed", "success", "https://github.com/o/r/pull/6");
    expect(log.getJobById(id)?.prUrl).toBe("https://github.com/o/r/pull/6");
  });
});

describe("updateJobStatus CASE guard — runner_approved conclusion survives monitor write", () => {
  it("preserves runner_approved when a subsequent success write arrives", () => {
    const id = log.appendLog({ issueId: "i-guard", executionMode: "github-actions" });
    log.updateJobStatus(id, "completed", "runner_approved", "https://github.com/o/r/pull/10");
    // Simulate GHA monitor's later write with execution-layer conclusion
    log.updateJobStatus(id, "completed", "success", null);
    const job = log.getJobById(id);
    expect(job?.status).toBe("completed");
    expect(job?.conclusion).toBe("runner_approved");
  });

  it("preserves operator_cancelled (regression — existing CASE guard entry)", () => {
    const id = log.appendLog({ issueId: "i-op", executionMode: "github-actions" });
    log.updateJobStatus(id, "failed", "operator_cancelled");
    log.updateJobStatus(id, "completed", "success", null);
    const job = log.getJobById(id);
    expect(job?.status).toBe("completed");
    expect(job?.conclusion).toBe("operator_cancelled");
  });

  it("preserves external_review_pending against monitor writes (AII-1304)", () => {
    const id = log.appendLog({ issueId: "i-pend", executionMode: "github-actions" });
    log.updateJobStatus(id, "completed", "external_review_pending", "https://github.com/o/r/pull/11");
    log.updateJobStatus(id, "failed", "failure", null);
    log.updateJobStatus(id, "completed", "success", null);
    expect(log.getJobById(id)?.conclusion).toBe("external_review_pending");
  });

  it("updates conclusion when not in the protected set", () => {
    const id = log.appendLog({ issueId: "i-plain", executionMode: "github-actions" });
    log.updateJobStatus(id, "completed", "success", null);
    log.updateJobStatus(id, "completed", "failure", null);
    expect(log.getJobById(id)?.conclusion).toBe("failure");
  });
});

describe("getLatestPrUrlForIssue", () => {
  it("returns the newest non-null pr_url even when a newer row for the issue has pr_url = NULL", () => {
    const older = log.appendLog({ issueId: "issue-pr", executionMode: "github-actions" });
    log.updateJobStatus(older, "completed", "success", "https://github.com/o/r/pull/5");

    // A later run for the same issue that failed before opening a PR — no pr_url recorded.
    log.appendLog({ issueId: "issue-pr", executionMode: "github-actions" });

    expect(log.getLatestPrUrlForIssue("issue-pr")).toBe("https://github.com/o/r/pull/5");
  });

  it("returns the newer pr_url when the newest row does have one", () => {
    const older = log.appendLog({ issueId: "issue-pr-2", executionMode: "github-actions" });
    log.updateJobStatus(older, "completed", "success", "https://github.com/o/r/pull/5");
    const newer = log.appendLog({ issueId: "issue-pr-2", executionMode: "github-actions" });
    log.updateJobStatus(newer, "completed", "success", "https://github.com/o/r/pull/6");

    expect(log.getLatestPrUrlForIssue("issue-pr-2")).toBe("https://github.com/o/r/pull/6");
  });

  it("returns null when no row for the issue has a pr_url", () => {
    log.appendLog({ issueId: "issue-no-pr", executionMode: "github-actions" });
    expect(log.getLatestPrUrlForIssue("issue-no-pr")).toBeNull();
  });

  it("returns null when the issue has no dispatch_log rows at all", () => {
    expect(log.getLatestPrUrlForIssue("issue-never-dispatched")).toBeNull();
  });
});

describe("hasPlanningRowNewerThanLatestPr", () => {
  it("returns false when the issue has no row with a pr_url", () => {
    log.appendLog({ issueId: "issue-no-pr-row", executionMode: "github-actions", phase: "planning", dispatchedAt: 2_000 });

    expect(log.hasPlanningRowNewerThanLatestPr("issue-no-pr-row")).toBe(false);
  });

  it("returns false when the planning row is older than the pull request row", () => {
    log.appendLog({ issueId: "issue-old-plan", executionMode: "github-actions", phase: "planning", dispatchedAt: 1_000 });
    const pr = log.appendLog({ issueId: "issue-old-plan", executionMode: "github-actions", dispatchedAt: 2_000 });
    log.updateJobStatus(pr, "completed", "success", "https://github.com/o/r/pull/5");

    expect(log.hasPlanningRowNewerThanLatestPr("issue-old-plan")).toBe(false);
  });

  it("returns true when the planning row is newer than the pull request row", () => {
    const pr = log.appendLog({ issueId: "issue-new-plan", executionMode: "github-actions", dispatchedAt: 1_000 });
    log.updateJobStatus(pr, "completed", "success", "https://github.com/o/r/pull/5");
    log.appendLog({ issueId: "issue-new-plan", executionMode: "github-actions", phase: "planning", dispatchedAt: 2_000 });

    expect(log.hasPlanningRowNewerThanLatestPr("issue-new-plan")).toBe(true);
  });

  it("compares against the newest PR-bearing row, not an older PR row", () => {
    const oldPr = log.appendLog({ issueId: "issue-anchor", executionMode: "github-actions", dispatchedAt: 1_000 });
    log.updateJobStatus(oldPr, "completed", "success", "https://github.com/o/r/pull/5");
    const newPr = log.appendLog({ issueId: "issue-anchor", executionMode: "github-actions", dispatchedAt: 1_500 });
    log.updateJobStatus(newPr, "completed", "success", "https://github.com/o/r/pull/6");
    log.appendLog({ issueId: "issue-anchor", executionMode: "github-actions", phase: "planning", dispatchedAt: 1_200 });

    expect(log.hasPlanningRowNewerThanLatestPr("issue-anchor")).toBe(false);
  });

  it("uses id order to break a tie on dispatched_at", () => {
    const pr = log.appendLog({ issueId: "issue-tie", executionMode: "github-actions", dispatchedAt: 2_000 });
    log.updateJobStatus(pr, "completed", "success", "https://github.com/o/r/pull/7");
    log.appendLog({ issueId: "issue-tie", executionMode: "github-actions", phase: "planning", dispatchedAt: 2_000 });

    expect(log.hasPlanningRowNewerThanLatestPr("issue-tie")).toBe(true);
  });
});

describe("getRunRecordMergeVerdict", () => {
  it("returns in_flight when a row is running", () => {
    const id = log.appendLog({ issueId: "i1", issueIdentifier: "AII-100", executionMode: "github-actions" });
    log.updateJobStatus(id, "running");
    // in_flight check is issue-scoped, so any pr_url works here
    expect(log.getRunRecordMergeVerdict("AII-100", "https://github.com/o/r/pull/1")).toBe("in_flight");
  });

  it("returns in_flight when a row is dispatched", () => {
    log.appendLog({ issueId: "i2", issueIdentifier: "AII-101", executionMode: "github-actions" });
    // fresh appendLog creates rows with status 'dispatched' by default
    expect(log.getRunRecordMergeVerdict("AII-101", "https://github.com/o/r/pull/1")).toBe("in_flight");
  });

  it("returns approved when the latest row is completed/runner_approved", () => {
    const id = log.appendLog({ issueId: "i3", issueIdentifier: "AII-102", executionMode: "github-actions" });
    log.updateJobStatus(id, "completed", "runner_approved", "https://github.com/o/r/pull/1");
    expect(log.getRunRecordMergeVerdict("AII-102", "https://github.com/o/r/pull/1")).toBe("approved");
  });

  it("returns hold when the latest row is completed/success (no approval mark)", () => {
    const id = log.appendLog({ issueId: "i4", issueIdentifier: "AII-103", executionMode: "github-actions" });
    log.updateJobStatus(id, "completed", "success", "https://github.com/o/r/pull/2");
    expect(log.getRunRecordMergeVerdict("AII-103", "https://github.com/o/r/pull/2")).toBe("hold");
  });

  it("returns hold when no row exists", () => {
    expect(log.getRunRecordMergeVerdict("AII-NONEXISTENT", "https://github.com/o/r/pull/1")).toBe("hold");
  });

  it("returns hold when only a planning row exists (phase filter excludes planning)", () => {
    const id = log.appendLog({ issueId: "i5", issueIdentifier: "AII-104", executionMode: "github-actions", phase: "planning" });
    log.updateJobStatus(id, "completed", "runner_approved", null);
    expect(log.getRunRecordMergeVerdict("AII-104", "https://github.com/o/r/pull/1")).toBe("hold");
  });

  it("hold when approved row exists but pr_url doesn't match (stale approval for a different PR)", () => {
    // PR #5 was approved for AII-107 — a later PR #10 with the same issue key must not inherit that approval
    const id = log.appendLog({ issueId: "i8", issueIdentifier: "AII-107", executionMode: "github-actions" });
    log.updateJobStatus(id, "completed", "runner_approved", "https://github.com/o/r/pull/5");
    expect(log.getRunRecordMergeVerdict("AII-107", "https://github.com/o/r/pull/10")).toBe("hold");
  });

  it("latest-row wins: hold when newer gap-analysis row ended unapproved (REVIEW_UNAPPROVED leaves conclusion=success, no mark)", () => {
    // Older approved implementation row
    const old = log.appendLog({ issueId: "i6", issueIdentifier: "AII-105", executionMode: "github-actions", phase: "implementation" });
    log.updateJobStatus(old, "completed", "runner_approved", "https://github.com/o/r/pull/1");
    // Newer gap-analysis row with same pr_url — simulates a gap-fill ending REVIEW_UNAPPROVED:
    // the GHA monitor writes completed/success, but the callback never stamped runner_approved.
    const newer = log.appendLog({ issueId: "i6", issueIdentifier: "AII-105", executionMode: "github-actions", phase: "gap-analysis" });
    log.updateJobStatus(newer, "completed", "success", "https://github.com/o/r/pull/1");
    expect(log.getRunRecordMergeVerdict("AII-105", "https://github.com/o/r/pull/1")).toBe("hold");
  });

  it("approved when newer conflict-resolution gap-analysis row re-stamps runner_approved", () => {
    // Older approved implementation row
    const old = log.appendLog({ issueId: "i9", issueIdentifier: "AII-108", executionMode: "github-actions", phase: "implementation" });
    log.updateJobStatus(old, "completed", "runner_approved", "https://github.com/o/r/pull/1");
    // Newer gap-analysis row with runner_approved — every successful gap-fill re-stamps the mark (AII-460)
    const newer = log.appendLog({ issueId: "i9", issueIdentifier: "AII-108", executionMode: "github-actions", phase: "gap-analysis" });
    log.updateJobStatus(newer, "completed", "runner_approved", "https://github.com/o/r/pull/1");
    expect(log.getRunRecordMergeVerdict("AII-108", "https://github.com/o/r/pull/1")).toBe("approved");
  });

  it("in_flight trumps latest approved: returns in_flight when a newer row is dispatched", () => {
    // Older approved row
    const old = log.appendLog({ issueId: "i7", issueIdentifier: "AII-106", executionMode: "github-actions" });
    log.updateJobStatus(old, "completed", "runner_approved", "https://github.com/o/r/pull/1");
    // Newer dispatched row (re-dispatch)
    log.appendLog({ issueId: "i7", issueIdentifier: "AII-106", executionMode: "github-actions" });
    expect(log.getRunRecordMergeVerdict("AII-106", "https://github.com/o/r/pull/1")).toBe("in_flight");
  });
});

describe("stampJobApproved", () => {
  it("sets approved=1 and conclusion=runner_approved", () => {
    const id = log.appendLog({ issueId: "sa1", issueIdentifier: "AII-200", executionMode: "github-actions" });
    log.stampJobApproved(id, "https://github.com/o/r/pull/1");
    const job = log.getJobById(id);
    expect(job?.approved).toBe(true);
    expect(job?.conclusion).toBe("runner_approved");
    expect(job?.status).toBe("completed");
    expect(job?.prUrl).toBe("https://github.com/o/r/pull/1");
  });

  it("approved=1 survives a subsequent updateJobStatus with conclusion=success", () => {
    const id = log.appendLog({ issueId: "sa2", issueIdentifier: "AII-201", executionMode: "github-actions" });
    log.stampJobApproved(id, "https://github.com/o/r/pull/2");
    log.updateJobStatus(id, "completed", "success", null);
    const job = log.getJobById(id);
    expect(job?.approved).toBe(true);
  });

  it("clears machine_nonce so the row is not exempt from the retention sweep", () => {
    const id = log.appendLog({ issueId: "sa3", issueIdentifier: "AII-202", executionMode: "github-actions" });
    log.setJobMachineNonce(id, "nonce-abc");
    log.setJobMachineId(id, "m1");
    expect(log.getJobById(id)?.machineNonce).toBe("nonce-abc");
    log.stampJobApproved(id, "https://github.com/o/r/pull/3");
    expect(log.getJobById(id)?.machineNonce).toBeNull();
  });
});

describe("getRunRecordMergeVerdict — write-order replay (AII-572)", () => {
  it("approved when monitor writes success first, then callback stamps approved", () => {
    const id = log.appendLog({ issueId: "wo1", issueIdentifier: "AII-210", executionMode: "github-actions" });
    log.updateJobStatus(id, "completed", "success", "https://github.com/o/r/pull/10");
    log.stampJobApproved(id, "https://github.com/o/r/pull/10");
    expect(log.getRunRecordMergeVerdict("AII-210", "https://github.com/o/r/pull/10")).toBe("approved");
  });

  it("approved when callback stamps first, then monitor writes success (approved column persists)", () => {
    const id = log.appendLog({ issueId: "wo2", issueIdentifier: "AII-211", executionMode: "github-actions" });
    log.stampJobApproved(id, "https://github.com/o/r/pull/11");
    log.updateJobStatus(id, "completed", "success", null);
    expect(log.getRunRecordMergeVerdict("AII-211", "https://github.com/o/r/pull/11")).toBe("approved");
  });

  it("approved for rows with conclusion=runner_approved and approved=0 (backward compat — OR predicate)", () => {
    const id = log.appendLog({ issueId: "wo3", issueIdentifier: "AII-212", executionMode: "github-actions" });
    log.updateJobStatus(id, "completed", "runner_approved", "https://github.com/o/r/pull/12");
    expect(log.getRunRecordMergeVerdict("AII-212", "https://github.com/o/r/pull/12")).toBe("approved");
  });

  it("hold when only monitor write exists (approved=0, conclusion=success) — the bug scenario", () => {
    const id = log.appendLog({ issueId: "wo4", issueIdentifier: "AII-213", executionMode: "github-actions" });
    log.updateJobStatus(id, "completed", "success", "https://github.com/o/r/pull/13");
    expect(log.getRunRecordMergeVerdict("AII-213", "https://github.com/o/r/pull/13")).toBe("hold");
  });
});

describe("completeOrphanedPlanningJobs", () => {
  it("marks an 'unknown' planning job completed for the issue", () => {
    const id = log.appendLog({ issueId: "i1", executionMode: "github-actions", phase: "planning" });
    // Simulate the boot-time orphan reset for untracked GHA jobs.
    log.updateJobStatus(id, "unknown");
    expect(log.completeOrphanedPlanningJobs("i1")).toBe(1);
    const job = log.getJobById(id);
    expect(job?.status).toBe("completed");
    expect(job?.completedAt).not.toBeNull();
  });

  it("leaves running planning jobs alone (monitor still owns them)", () => {
    const id = log.appendLog({ issueId: "i2", executionMode: "github-actions", phase: "planning" });
    log.updateJobStatus(id, "running");
    expect(log.completeOrphanedPlanningJobs("i2")).toBe(0);
    expect(log.getJobById(id)?.status).toBe("running");
  });

  it("never touches implementation jobs or other issues", () => {
    const impl = log.appendLog({ issueId: "i3", executionMode: "github-actions" });
    log.updateJobStatus(impl, "unknown");
    const otherIssue = log.appendLog({ issueId: "i4", executionMode: "github-actions", phase: "planning" });
    log.updateJobStatus(otherIssue, "unknown");
    expect(log.completeOrphanedPlanningJobs("i3")).toBe(0);
    expect(log.getJobById(impl)?.status).toBe("unknown");
    expect(log.getJobById(otherIssue)?.status).toBe("unknown");
  });

  it("returns 0 when the issue has no planning rows", () => {
    expect(log.completeOrphanedPlanningJobs("nope")).toBe(0);
  });
});

describe("appendLog retains pilot-correlated rows beyond MAX_LOG_ENTRIES (AII-795)", () => {
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

  function insertReviewFixAttempt(
    attemptId: string, dispatchId: string, completedAt: number | null,
    opts: { prNumber?: number; githubRunId?: number | null; resultConflictAt?: number | null } = {},
  ) {
    const githubRunId = opts.githubRunId === undefined ? 1 : opts.githubRunId;
    dedup.getDb().prepare(`INSERT INTO review_fix_attempts
      (attempt_id, dispatch_id, mapping_key, installation_id, repository, pr_number,
       issue_scope, issue_id, owner, state, created_at, deadline_at,
       task_snapshot_json, finding_versions_json, completed_at, github_run_id,
       github_run_attempt, result_conflict_at)
      VALUES (@attemptId, @dispatchId, 'APP', '7', 'acme/app', @prNumber,
              'team', 'issue-1', @attemptId, 'completed', 10, 1000, '{}', '[]',
              @completedAt, @githubRunId, @githubRunAttempt, @resultConflictAt)`)
      .run({
        attemptId, dispatchId, completedAt, prNumber: opts.prNumber ?? 42,
        githubRunId, githubRunAttempt: githubRunId === null ? null : 1,
        resultConflictAt: opts.resultConflictAt ?? null,
      });
  }

  /** Pushes a row out of the top-MAX_LOG_ENTRIES-by-dispatched_at window so only the
   *  pilot-attempt exemption (not recency) can keep it around. */
  function ageOut(jobId: number) {
    dedup.getDb().prepare("UPDATE dispatch_log SET dispatched_at = 0 WHERE id = ?").run(jobId);
  }

  function floodWithUnrelatedJobs(count: number) {
    for (let i = 0; i < count; i++) log.appendLog({ issueId: `unrelated-${i}` });
  }

  it("survives 501 unrelated jobs while its pilot attempt is unresolved (completed_at NULL)", () => {
    const id = log.appendLog({ issueId: "pilot-active", dispatchId: "dispatch-active" });
    insertReviewFixAttempt("attempt-active", "dispatch-active", null);
    ageOut(id);

    floodWithUnrelatedJobs(501);

    expect(log.getJobById(id)).not.toBeNull();
  });

  it("survives 501 unrelated jobs when its pilot attempt completed within the last 7 days", () => {
    const id = log.appendLog({ issueId: "pilot-recent", dispatchId: "dispatch-recent" });
    insertReviewFixAttempt("attempt-recent", "dispatch-recent", Date.now() - 24 * 60 * 60 * 1000);
    ageOut(id);

    floodWithUnrelatedJobs(501);

    expect(log.getJobById(id)).not.toBeNull();
  });

  it("is pruned once its pilot attempt completed more than 7 days ago — the window is measured from completion, not dispatch", () => {
    const id = log.appendLog({ issueId: "pilot-expired", dispatchId: "dispatch-expired" });
    // Dispatched "recently" (relative to the DB clock) but completed over 7 days ago:
    // proves the 7-day clock reads completed_at, not dispatched_at.
    insertReviewFixAttempt("attempt-expired", "dispatch-expired", Date.now() - SEVEN_DAYS_MS - 1_000);
    ageOut(id);

    floodWithUnrelatedJobs(501);

    expect(log.getJobById(id)).toBeNull();
  });

  it.each(["fly-machines", "local-docker"])("prunes bound %s history and retains unbound history", (backend) => {
    const db = dedup.getDb();
    const old = Date.now() - SEVEN_DAYS_MS - 1_000;
    const ids = [null, "execution-1"].map((executionRef, index) => {
      const dispatchId = `dispatch-backend-${index}`;
      const attemptId = `attempt-backend-${index}`;
      const id = log.appendLog({ issueId: `backend-${index}`, dispatchId });
      insertReviewFixAttempt(attemptId, dispatchId, old, { githubRunId: null, prNumber: 60 + index });
      db.prepare("UPDATE review_fix_attempts SET execution_backend = ?, execution_ref = ? WHERE attempt_id = ?")
        .run(backend, executionRef, attemptId);
      db.prepare(`INSERT INTO dispatch_admissions
        (dispatch_id, mapping_key, issue_scope, issue_id, lifecycle_owner, phase, backend, created_at, released_at)
        VALUES (?, 'APP', 'pr', ?, 'restate', 'implementation', ?, 10, ?)`)
        .run(dispatchId, `backend-${index}`, backend, old);
      log.updateJobStatus(id, "completed");
      db.prepare("UPDATE dispatch_log SET completed_at = ? WHERE id = ?").run(old, id);
      db.prepare("UPDATE dispatch_log SET changed_at = ? WHERE id = ?").run(old, id);
      ageOut(id);
      return id;
    });
    floodWithUnrelatedJobs(501);
    expect(log.getJobById(ids[0]!)).not.toBeNull();
    expect(log.getJobById(ids[1]!)).toBeNull();
  });

  it("holds old pilot history while ownership evidence remains unresolved", () => {
    const db = dedup.getDb();
    const old = Date.now() - SEVEN_DAYS_MS - 1_000;
    const cases = [
      { name: "reservation", prNumber: 51 },
      { name: "conflict", prNumber: 53 },
      { name: "execution", prNumber: 54 },
    ];
    const ids = cases.map(({ name, prNumber }) => {
      const dispatchId = `dispatch-${name}`;
      const id = log.appendLog({ issueId: `pilot-${name}`, dispatchId });
      insertReviewFixAttempt(`attempt-${name}`, dispatchId, old, {
        prNumber,
        githubRunId: name === "execution" ? null : 1,
        resultConflictAt: name === "conflict" ? old : null,
      });
      ageOut(id);
      return id;
    });
    db.prepare(`INSERT INTO dispatch_admissions
      (dispatch_id, mapping_key, issue_scope, issue_id, installation_id, repository,
       pr_number, lifecycle_owner, phase, backend, created_at)
      VALUES ('dispatch-reservation', 'APP', 'pr', 'issue-reservation', '7', 'acme/app',
              51, 'restate', 'implementation', 'github-actions', 10)`).run();

    floodWithUnrelatedJobs(501);
    for (const id of ids) expect(log.getJobById(id)).not.toBeNull();
  });

  it("does not exempt unrelated rows with no dispatch_id — old, non-pilot history keeps today's pruning", () => {
    const id = log.appendLog({ issueId: "plain-old" });
    ageOut(id);

    floodWithUnrelatedJobs(501);

    expect(log.getJobById(id)).toBeNull();
  });

  it("trims unrelated rows to MAX_LOG_ENTRIES even while an exempt pilot row is retained", () => {
    const id = log.appendLog({ issueId: "pilot-active-2", dispatchId: "dispatch-active-2" });
    insertReviewFixAttempt("attempt-active-2", "dispatch-active-2", null);
    ageOut(id);

    // Date the unrelated rows past the 30-day age rule, in rising order, so the
    // trim (not the age rule) is what removes the oldest of them.
    const base = Date.now() - 40 * 24 * 60 * 60 * 1000;
    for (let i = 0; i < 501; i++) log.appendLog({ issueId: `unrelated-${i}`, dispatchedAt: base + i });

    const total = dedup.getDb().prepare("SELECT COUNT(*) as c FROM dispatch_log").get() as { c: number };
    expect(total.c).toBe(501);
    expect(log.getJobById(id)).not.toBeNull();
  });
});

describe("listLog strips evidence tails", () => {
  it("marks a list row's evidence truncated:true even when the persisted record was untruncated", () => {
    const id = log.appendLog({ issueId: "i5", executionMode: "github-actions" });
    log.updateJobFailure(id, {
      category: "unknown",
      code: "UNKNOWN",
      stage: "implement",
      attempt: 1,
      retryable: false,
      message: "m",
      evidence: { truncated: false, stdoutTail: "full tail, not actually truncated" },
    });

    const [row] = log.listLog({ limit: 10 });
    expect(row?.failure?.evidence.stdoutTail).toBeUndefined();
    expect(row?.failure?.evidence.truncated).toBe(true);

    // The single-job read keeps the full record, untouched.
    expect(log.getJobById(id)?.failure?.evidence.truncated).toBe(false);
    expect(log.getJobById(id)?.failure?.evidence.stdoutTail).toBe("full tail, not actually truncated");
  });
});

describe("parseFailureJson", () => {
  const record = { category: "config", code: "PLAN_STATUS_WRITE_FAILED", stage: "planning-callback", attempt: 1, retryable: false, message: "Jira answered 400: bad option", evidence: { truncated: false } };

  it("reads a stored record back, and anything else as no record", () => {
    expect(log.parseFailureJson(JSON.stringify(record))).toEqual(record);
    for (const raw of [null, "", "{not json", JSON.stringify({ message: "no category or code" })]) expect(log.parseFailureJson(raw)).toBeNull();
  });
});

describe("late_review_pending outbox (AII-1362)", () => {
  const rows = () => dedup.getDb().prepare("SELECT * FROM late_review_pending").all() as Array<Record<string, unknown>>;

  it("moves attempt_review_pending rows at every boot without overwriting", () => {
    const db = dedup.getDb();
    const ins = db.prepare("INSERT INTO attempt_review_pending (attempt_id, dispatch_id, pr_url, created_at) VALUES (?, ?, ?, ?)");
    ins.run("a", "d", "https://github.com/o/r/pull/1", 1234);
    log.initLogTable();
    expect(rows()).toEqual([{ workflow_key: "d-a", dispatch_id: "d", pr_url: "https://github.com/o/r/pull/1", head_sha: null, attempt_id: "a", created_at: 1234 }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM attempt_review_pending").get()).toEqual({ n: 0 });
    ins.run("a", "d", "https://github.com/o/r/pull/1", 9999);
    log.initLogTable();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.created_at).toBe(1234);
  });

  it("is idempotent per key, drops rows older than the window and clears by key", () => {
    log.recordPendingLateReview({ workflowKey: "k", dispatchId: "k", prUrl: "u", headSha: "s" }, 100);
    log.recordPendingLateReview({ workflowKey: "k", dispatchId: "k", prUrl: "u", headSha: "s" }, 500);
    log.recordPendingLateReview({ workflowKey: "old", dispatchId: "old", prUrl: "u" }, 10);
    expect(log.getPendingLateReviews(50)).toEqual([{ workflowKey: "k", dispatchId: "k", prUrl: "u", headSha: "s", attemptId: null }]);
    expect(rows()).toHaveLength(1);
    log.clearPendingLateReview("k");
    expect(rows()).toEqual([]);
  });
});

describe("late_review_pending head upgrade (AII-1596)", () => {
  const head = (k: string) => log.getPendingLateReviews(0).find((r) => r.workflowKey === k)?.headSha;

  it("fills a headless row from a repeat record and keeps an existing head", () => {
    log.recordPendingLateReview({ workflowKey: "h", dispatchId: "h", prUrl: "u" }, 100);
    expect(head("h")).toBeNull();
    log.recordPendingLateReview({ workflowKey: "h", dispatchId: "h", prUrl: "u", headSha: "a".repeat(40) }, 200);
    expect(head("h")).toBe("a".repeat(40));
    log.recordPendingLateReview({ workflowKey: "h", dispatchId: "h", prUrl: "u", headSha: "b".repeat(40) }, 300);
    expect(head("h")).toBe("a".repeat(40));
    log.recordPendingLateReview({ workflowKey: "h", dispatchId: "h", prUrl: "u" }, 400);
    expect(head("h")).toBe("a".repeat(40));
  });
});

describe("prune keeps recently finished rows (AII-1564)", () => {
  it("keeps a finished row younger than 7 days beyond 500 rows and prunes an older one", () => {
    const db = dedup.getDb();
    const recent = log.appendLog({ issueId: "recent", dispatchId: "recent" });
    const old = log.appendLog({ issueId: "old", dispatchId: "old" });
    const now = Date.now();
    db.prepare("UPDATE dispatch_log SET completed_at = ?, status = 'completed' WHERE id = ?").run(now - 24 * 3600_000, recent);
    db.prepare("UPDATE dispatch_log SET completed_at = ?, status = 'completed' WHERE id = ?").run(now - 8 * 24 * 3600_000, old);
    // The trigger stamps the wall clock on the writes above; pin the change times afterwards.
    db.prepare("UPDATE dispatch_log SET changed_at = ? WHERE id = ?").run(now - 24 * 3600_000, recent);
    db.prepare("UPDATE dispatch_log SET changed_at = ? WHERE id = ?").run(now - 8 * 24 * 3600_000, old);
    // Date both rows past the 30-day age rule so only the 7-day guard decides.
    const aged = now - 31 * 24 * 3600_000;
    db.prepare("UPDATE dispatch_log SET dispatched_at = ? WHERE id = ?").run(aged, recent);
    db.prepare("UPDATE dispatch_log SET dispatched_at = ? WHERE id = ?").run(aged, old);
    for (let i = 0; i < 510; i++) log.appendLog({ issueId: `n${i}` });
    expect(log.getJobById(recent)).not.toBeNull();
    expect(log.getJobById(old)).toBeNull();
  });
});


afterEach(() => vi.restoreAllMocks());

describe("job pull request links", () => {
  const url = "https://github.com/o/r/pull/42";
  function job(teamKey: string | undefined = "ENG", trackerKind?: string) {
    config.upsertMapping("ENG", makeMapping());
    return log.appendLog({ issueId: "issue-link", issueIdentifier: "ENG-42",
      issueTitle: "Link the PR", issueUrl: "https://tracker/42", teamKey, trackerKind });
  }
  const setters = [
    (id: number) => log.updateJobPrUrl(id, url),
    (id: number) => log.stampJobApproved(id, url),
    (id: number) => log.updateJobStatus(id, "completed", "success", url),
  ];

  it.each(setters)("links the job issue from each setter", (set) => {
    links.listLinksByOutcome("open");
    const id = job("ENG", "jira");
    set(id);
    expect(links.findLinkByPr("o/r", 42)).toMatchObject({
      repository: "o/r", number: 42, url, source: "result", role: "implementation",
      issue: { trackerKind: "jira", mappingKey: "ENG", trackerIssueId: "issue-link",
        identifier: "ENG-42", title: "Link the PR", url: "https://tracker/42" },
    });
    expect(log.getJobById(id)?.prUrl).toBe(url);
  });

  it("uses the mapping tracker kind when the stored kind is null", () => {
    log.updateJobPrUrl(job(), url);
    expect(links.findLinkByPr("o/r", 42)?.issue.trackerKind).toBe("linear");
  });

  it.each(["https://github.com/o/r/actions/runs/42", "https://github.com/o/r/pull/42/extra",
    "https://example.com/o/r/pull/42", "garbage", ""])("ignores non-PR URL %s", (input) => {
    log.updateJobPrUrl(job(), input);
    expect(links.listLinksByOutcome("open")).toEqual([]);
  });

  it.each([null, "missing"])("ignores absent mapping %s", (teamKey) => {
    const id = job();
    dedup.getDb().prepare("UPDATE dispatch_log SET team_key = ? WHERE id = ?").run(teamKey, id);
    log.updateJobPrUrl(id, url);
    expect(links.listLinksByOutcome("open")).toEqual([]);
  });

  it("does not link a stored URL when the status caller supplies none", () => {
    links.listLinksByOutcome("open");
    const id = job();
    dedup.getDb().prepare("UPDATE dispatch_log SET pr_url = ? WHERE id = ?").run(url, id);
    log.updateJobStatus(id, "completed", "success");
    expect(links.listLinksByOutcome("open")).toEqual([]);
  });

  it.each(setters)("keeps the setter update when linking throws", (set) => {
    const id = job();
    vi.spyOn(links, "linkPullRequest").mockImplementation(() => { throw new Error("link fault"); });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => set(id)).not.toThrow();
    expect(log.getJobById(id)?.prUrl).toBe(url);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Failed to link"), expect.any(Error));
  });
});
