import { describe, it, expect, beforeEach } from "vitest";
import type * as LogModule from "../log.js";
import type * as DedupModule from "../dedup.js";
import type * as CommentGapfillQueueModule from "../comment-gapfill-queue.js";
import { testDb } from "./helpers/test-db.js";

let log: typeof LogModule;
let dedup: typeof DedupModule;
let queue: typeof CommentGapfillQueueModule;

beforeEach(async () => {
  ({ dedup, log, queue } = (
    await testDb({
      modules: {
        dedup: () => import("../dedup.js"),
        log: () => import("../log.js"),
        queue: () => import("../comment-gapfill-queue.js"),
      },
    })
  ).modules);
});

describe("jobs table", () => {
  it("appendLog persists groupingParent and round-trips it on the Job (AII-264 r5)", () => {
    const parentId = log.appendLog({ issueId: "parent-1", groupingParent: true });
    const childId = log.appendLog({ issueId: "child-1" });

    const jobs = log.listLog();
    const parent = jobs.find((j) => j.id === parentId);
    const child = jobs.find((j) => j.id === childId);
    expect(parent?.groupingParent).toBe(true);
    expect(child?.groupingParent).toBe(false);
  });

  it("re-enqueues a gap-fill run that failed at push, once (AII-922)", async () => {
    const prUrl = "https://github.com/org/repo/pull/7";
    const fail = (jobId: number) => {
      log.updateJobFailure(jobId, {
        category: "auth", code: "GIT_AUTH", stage: "push", attempt: 1, retryable: false,
        message: "denied", evidence: { truncated: false },
      });
      log.updateJobStatus(jobId, "failed", "failure", prUrl);
    };
    const dispatch = (rowId: number) => {
      queue.markCommentGapfillProcessed(rowId, "dispatched");
      return log.appendLog({ issueId: "i", repo: "org/repo", trigger: "comment", prUrl } as Parameters<typeof log.appendLog>[0]);
    };

    const rowId = queue.enqueueCommentGapfill({
      owner: "org", repo: "repo", prNumber: 7, commentId: 3001, commenter: "alice", instruction: "fix it",
    });
    fail(dispatch(rowId));
    const [retry] = queue.claimPendingCommentGapfills();
    expect(retry.commenter).toBe(queue.PUSH_RETRY_COMMENTER);

    fail(dispatch(retry.id));
    expect(queue.claimPendingCommentGapfills()).toHaveLength(0);
  });

  it("does not re-enqueue a gap-fill run that failed outside push or with a conflict (AII-922)", async () => {
    const prUrl = "https://github.com/org/repo/pull/8";
    const failAt = (rowId: number, stage: "push" | "implement", category: "auth" | "transient" | "conflict") => {
      queue.markCommentGapfillProcessed(rowId, "dispatched");
      const jobId = log.appendLog({ issueId: "i", repo: "org/repo", trigger: "comment", prUrl } as Parameters<typeof log.appendLog>[0]);
      log.updateJobFailure(jobId, {
        category, code: "X", stage, attempt: 1, retryable: false, message: "m", evidence: { truncated: false },
      });
      log.updateJobStatus(jobId, "failed", "failure", prUrl);
    };
    const row = () => queue.enqueueCommentGapfill({
      owner: "org", repo: "repo", prNumber: 8, commentId: 4001 + Math.floor(Math.random() * 1e6), commenter: "alice", instruction: "fix",
    });
    failAt(row(), "implement", "transient");
    expect(queue.claimPendingCommentGapfills()).toHaveLength(0);
    failAt(row(), "push", "conflict");
    expect(queue.claimPendingCommentGapfills()).toHaveLength(0);

    // A conflict-resolution row that dies at push is not replayed as a push retry either.
    const conflictId = queue.enqueueConflictResolution({
      owner: "org", repo: "repo", prNumber: 8, featureBranch: "ai-implement/feature/x",
    });
    failAt(conflictId, "push", "auth");
    expect(queue.claimPendingCommentGapfills()).toHaveLength(0);
  });

  it("appendLog creates a job with dispatched status and returns an id", () => {
    const jobId = log.appendLog({
      issueId: "issue-1",
      issueIdentifier: "ENG-1",
      issueTitle: "Test issue",
      teamKey: "eng",
      repo: "org/repo",
    });

    expect(jobId).toBeGreaterThan(0);

    const jobs = log.listLog();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].issueId).toBe("issue-1");
    expect(jobs[0].status).toBe("dispatched");
    expect(jobs[0].runId).toBeNull();
    expect(jobs[0].conclusion).toBeNull();
    expect(jobs[0].prUrl).toBeNull();
    expect(jobs[0].completedAt).toBeNull();
    expect(jobs[0].notifiedAt).toBeNull();
  });

  it("updateJobRunId sets run_id and status to running", () => {
    const jobId = log.appendLog({ issueId: "issue-1" });
    log.updateJobRunId(jobId, 12345);

    const jobs = log.listLog();
    expect(jobs[0].runId).toBe(12345);
    expect(jobs[0].status).toBe("running");
  });

  it("attachJobRunIdIfMissing does not replace an existing exact run", () => {
    const jobId = log.appendLog({ issueId: "issue-1" });
    log.claimJobRunId(jobId, 12345);

    const attached = log.attachJobRunIdIfMissing(jobId, 67890);

    expect(attached).toBe(false);
    expect(log.getJobById(jobId)).toMatchObject({
      runId: 12345,
      status: "running",
    });
  });

  it("attachJobRunIdIfMissing does not attach to a terminal row with no run ID", () => {
    const jobId = log.appendLog({ issueId: "issue-1" });
    log.updateJobStatus(jobId, "completed", "success");

    const attached = log.attachJobRunIdIfMissing(jobId, 67890);

    expect(attached).toBe(false);
    expect(log.getJobById(jobId)).toMatchObject({
      runId: null,
      status: "completed",
      conclusion: "success",
    });
  });

  it("claimJobRunId releases a nonterminal sibling that heuristically claimed the run", () => {
    const firstJobId = log.appendLog({ issueId: "issue-1", repo: "org/repo" });
    const secondJobId = log.appendLog({ issueId: "issue-2", repo: "org/repo" });
    log.updateJobRunId(firstJobId, 101);
    log.updateJobRunId(secondJobId, 202);

    const released = log.claimJobRunId(secondJobId, 101);

    expect(released).toBe(1);
    const jobs = log.listLog();
    expect(jobs.find((job) => job.id === firstJobId)).toMatchObject({
      runId: null,
      status: "dispatched",
    });
    expect(jobs.find((job) => job.id === secondJobId)).toMatchObject({
      runId: 101,
      status: "running",
    });
  });

  it("claimJobRunId preserves target terminal status on a late progress retry", () => {
    const jobId = log.appendLog({ issueId: "issue-1" });
    log.updateJobRunId(jobId, 101);
    log.updateJobStatus(jobId, "completed", "success");
    const completedAt = log.getJobById(jobId)?.completedAt;

    const released = log.claimJobRunId(jobId, 101);

    expect(released).toBe(0);
    expect(log.getJobById(jobId)).toMatchObject({
      runId: 101,
      status: "completed",
      conclusion: "success",
      completedAt,
    });
  });

  it("claimJobRunId repairs a target terminalized against the wrong run", () => {
    const jobId = log.appendLog({ issueId: "issue-1" });
    log.updateJobRunId(jobId, 202);
    log.updateJobStatus(jobId, "failed", "failure");
    log.markJobNotified(jobId);

    const released = log.claimJobRunId(jobId, 101);

    expect(released).toBe(0);
    expect(log.getJobById(jobId)).toMatchObject({
      runId: 101,
      status: "running",
      conclusion: null,
      completedAt: null,
      notifiedAt: null,
    });
  });

  it("claimJobRunId reopens a terminal sibling that claimed the exact run", () => {
    const siblingJobId = log.appendLog({ issueId: "issue-1", repo: "org/repo" });
    const exactJobId = log.appendLog({ issueId: "issue-2", repo: "org/repo" });
    log.updateJobRunId(siblingJobId, 101);
    log.updateJobStatus(siblingJobId, "completed", "success");
    log.markJobNotified(siblingJobId);
    log.updateJobRunId(exactJobId, 202);

    const released = log.claimJobRunId(exactJobId, 101);

    expect(released).toBe(1);
    expect(log.getJobById(siblingJobId)).toMatchObject({
      runId: null,
      status: "dispatched",
      conclusion: null,
      completedAt: null,
      notifiedAt: null,
    });
    expect(log.getJobById(exactJobId)).toMatchObject({
      runId: 101,
      status: "running",
    });
  });

  it("claimJobRunId never resets a job from another repository", () => {
    const foreignJobId = log.appendLog({ issueId: "issue-1", repo: "other/repo" });
    const exactJobId = log.appendLog({ issueId: "issue-2", repo: "org/repo" });
    log.updateJobRunId(foreignJobId, 101);
    log.updateJobStatus(foreignJobId, "completed", "success");
    log.markJobNotified(foreignJobId);
    log.updateJobRunId(exactJobId, 202);

    const released = log.claimJobRunId(exactJobId, 101);

    expect(released).toBe(0);
    expect(log.getJobById(foreignJobId)).toMatchObject({
      runId: 101,
      status: "completed",
      conclusion: "success",
    });
    expect(log.getJobById(exactJobId)).toMatchObject({
      runId: 101,
      status: "running",
    });
  });

  it("indexes run IDs used by exact and heuristic correlation", () => {
    const indexes = dedup.getDb()
      .prepare("PRAGMA index_list(dispatch_log)")
      .all() as Array<{ name: string }>;

    expect(indexes.map((index) => index.name)).toContain("idx_dispatch_log_run_id");
  });

  it("updateJobStatus sets terminal state with completion time", () => {
    const jobId = log.appendLog({ issueId: "issue-1" });
    log.updateJobRunId(jobId, 12345);
    log.updateJobStatus(jobId, "completed", "success", "https://github.com/org/repo/pull/1");

    const jobs = log.listLog();
    expect(jobs[0].status).toBe("completed");
    expect(jobs[0].conclusion).toBe("success");
    expect(jobs[0].prUrl).toBe("https://github.com/org/repo/pull/1");
    expect(jobs[0].completedAt).toBeGreaterThan(0);
  });

  it("updateJobStatus for failed does not set prUrl", () => {
    const jobId = log.appendLog({ issueId: "issue-1" });
    log.updateJobStatus(jobId, "failed", "failure");

    const jobs = log.listLog();
    expect(jobs[0].status).toBe("failed");
    expect(jobs[0].conclusion).toBe("failure");
    expect(jobs[0].prUrl).toBeNull();
    expect(jobs[0].completedAt).toBeGreaterThan(0);
  });

  it("markJobNotified sets notified_at", () => {
    const jobId = log.appendLog({ issueId: "issue-1" });
    log.updateJobStatus(jobId, "completed", "success");
    log.markJobNotified(jobId);

    const jobs = log.listLog();
    expect(jobs[0].notifiedAt).toBeGreaterThan(0);
  });

  it("getInFlightJobs returns only dispatched and running jobs", () => {
    log.appendLog({ issueId: "issue-1" });
    const id2 = log.appendLog({ issueId: "issue-2" });
    const id3 = log.appendLog({ issueId: "issue-3" });

    log.updateJobRunId(id2, 222);
    log.updateJobStatus(id3, "completed", "success");

    const inFlight = log.getInFlightJobs();
    expect(inFlight).toHaveLength(2);
    expect(inFlight.map((j) => j.issueId).sort()).toEqual(["issue-1", "issue-2"]);
  });

  it("getInFlightIssueIds returns distinct issue IDs for dispatched and running jobs", () => {
    const id1 = log.appendLog({ issueId: "issue-1" });
    log.appendLog({ issueId: "issue-1" });
    const id3 = log.appendLog({ issueId: "issue-3" });

    log.updateJobRunId(id1, 111);
    log.updateJobStatus(id3, "completed", "success");

    expect([...log.getInFlightIssueIds()].sort()).toEqual(["issue-1"]);
  });

  it("getUnnotifiedTerminalJobs returns terminal jobs that haven't been notified", () => {
    const id1 = log.appendLog({ issueId: "issue-1" });
    const id2 = log.appendLog({ issueId: "issue-2" });
    log.appendLog({ issueId: "issue-3" });

    log.updateJobStatus(id1, "completed", "success");
    log.updateJobStatus(id2, "failed", "failure");
    // id3 stays dispatched

    const unnotified = log.getUnnotifiedTerminalJobs();
    expect(unnotified).toHaveLength(2);

    // Mark one as notified
    log.markJobNotified(id1);
    const afterNotify = log.getUnnotifiedTerminalJobs();
    expect(afterNotify).toHaveLength(1);
    expect(afterNotify[0].issueId).toBe("issue-2");
  });

  it("timed_out status is treated as terminal", () => {
    const jobId = log.appendLog({ issueId: "issue-1" });
    log.updateJobStatus(jobId, "timed_out", "timed_out");

    const inFlight = log.getInFlightJobs();
    expect(inFlight).toHaveLength(0);

    const unnotified = log.getUnnotifiedTerminalJobs();
    expect(unnotified).toHaveLength(1);
    expect(unnotified[0].status).toBe("timed_out");
  });

  it("review_failed status is treated as terminal", () => {
    const jobId = log.appendLog({ issueId: "issue-1" });
    log.updateJobStatus(jobId, "review_failed", "post_push_review_not_approved", "https://github.com/org/repo/pull/1");

    const inFlight = log.getInFlightJobs();
    expect(inFlight).toHaveLength(0);

    const unnotified = log.getUnnotifiedTerminalJobs();
    expect(unnotified).toHaveLength(1);
    expect(unnotified[0].status).toBe("review_failed");
    expect(unnotified[0].prUrl).toBe("https://github.com/org/repo/pull/1");
  });

  it("appendLog persists runnerMode and executionMode for GHA dispatches", () => {
    const jobId = log.appendLog({
      issueId: "gha-issue",
      executionMode: "github-actions",
      runnerMode: "gha",
    });

    expect(jobId).toBeGreaterThan(0);

    const jobs = log.listLog();
    expect(jobs[0].executionMode).toBe("github-actions");
    expect(jobs[0].runnerMode).toBe("gha");
  });

  it("appendLog persists runnerMode for fly-machines dispatches", () => {
    log.appendLog({
      issueId: "fly-issue",
      executionMode: "fly-machines",
      machineId: "abc123",
      runnerMode: "fly",
    });

    const jobs = log.listLog();
    expect(jobs[0].executionMode).toBe("fly-machines");
    expect(jobs[0].machineId).toBe("abc123");
    expect(jobs[0].runnerMode).toBe("fly");
  });

  it("appendLog defaults runnerMode to null when not provided (back-compat)", () => {
    log.appendLog({ issueId: "legacy-issue" });

    const jobs = log.listLog();
    expect(jobs[0].runnerMode).toBeNull();
  });

  it("keeps a row younger than 30 days beyond the newest 500", () => {
    const kept = log.appendLog({ issueId: "young" });
    dedup.getDb()
      .prepare("UPDATE dispatch_log SET dispatched_at = ? WHERE id = ?")
      .run(Date.now() - 29 * 24 * 60 * 60 * 1000, kept);

    for (let i = 0; i < 501; i++) {
      log.appendLog({ issueId: `issue-${i}` });
    }

    expect(log.getJobById(kept)).not.toBeNull();
  });

  it("prunes an unguarded row older than 30 days beyond the newest 500", () => {
    const old = log.appendLog({ issueId: "old" });
    dedup.getDb()
      .prepare("UPDATE dispatch_log SET dispatched_at = ? WHERE id = ?")
      .run(Date.now() - 31 * 24 * 60 * 60 * 1000, old);

    for (let i = 0; i < 501; i++) {
      log.appendLog({ issueId: `issue-${i}` });
    }

    expect(log.getJobById(old)).toBeNull();
    const count = dedup.getDb().prepare("SELECT COUNT(*) AS c FROM dispatch_log").get() as { c: number };
    expect(count.c).toBe(501);
  });

  it("retains rows with active machine nonces beyond the log window", () => {
    const active = log.appendLog({ issueId: "active-run", machineNonce: "active-nonce" });
    // Date it past the 30-day age rule so only the nonce guard can keep it.
    dedup.getDb()
      .prepare("UPDATE dispatch_log SET dispatched_at = ? WHERE id = ?")
      .run(Date.now() - 31 * 24 * 60 * 60 * 1000, active);

    for (let i = 0; i < 501; i++) {
      log.appendLog({ issueId: `later-${i}` });
    }

    expect(log.getJobByNonce("active-nonce")?.issueId).toBe("active-run");
  });

  it("clears terminal nonces and allows their rows to be pruned", () => {
    const terminalId = log.appendLog({ issueId: "terminal-run", machineNonce: "terminal-nonce" });
    log.updateJobStatus(terminalId, "failed", "failure");
    dedup.getDb().prepare("UPDATE dispatch_log SET dispatched_at = 0, completed_at = 0 WHERE id = ?").run(terminalId);
    // The trigger stamps the wall clock on the write above; pin the change time afterwards.
    dedup.getDb().prepare("UPDATE dispatch_log SET changed_at = 0 WHERE id = ?").run(terminalId);

    expect(log.getJobByNonce("terminal-nonce")).toBeNull();
    for (let i = 0; i < 501; i++) {
      log.appendLog({ issueId: `later-terminal-${i}` });
    }
    expect(log.getJobById(terminalId)).toBeNull();
  });
});

describe("listLog time filtering", () => {
  /** Appends a job and pins its dispatched_at to the given timestamp. */
  function seedJobAt(issueId: string, dispatchedAt: number): number {
    const jobId = log.appendLog({ issueId });
    dedup.getDb()
      .prepare("UPDATE dispatch_log SET dispatched_at = ? WHERE id = ?")
      .run(dispatchedAt, jobId);
    return jobId;
  }

  it("since returns only jobs dispatched at or after the bound (inclusive)", () => {
    seedJobAt("old", 1_000);
    seedJobAt("boundary", 2_000);
    seedJobAt("new", 3_000);

    const jobs = log.listLog({ since: 2_000 });
    expect(jobs.map((j) => j.issueId)).toEqual(["new", "boundary"]);
  });

  it("until returns only jobs dispatched at or before the bound (inclusive)", () => {
    seedJobAt("old", 1_000);
    seedJobAt("boundary", 2_000);
    seedJobAt("new", 3_000);

    const jobs = log.listLog({ until: 2_000 });
    expect(jobs.map((j) => j.issueId)).toEqual(["boundary", "old"]);
  });

  it("since + until returns the inclusive window, newest first", () => {
    seedJobAt("too-old", 1_000);
    seedJobAt("in-window-1", 2_000);
    seedJobAt("in-window-2", 2_500);
    seedJobAt("too-new", 3_000);

    const jobs = log.listLog({ since: 2_000, until: 2_500 });
    expect(jobs.map((j) => j.issueId)).toEqual(["in-window-2", "in-window-1"]);
  });

  it("limit option applies together with a time filter", () => {
    seedJobAt("a", 1_000);
    seedJobAt("b", 2_000);
    seedJobAt("c", 3_000);

    const jobs = log.listLog({ since: 1_000, limit: 2 });
    expect(jobs.map((j) => j.issueId)).toEqual(["c", "b"]);
  });

  it("defaults to 100 rows without a filter but the full retained window with one", () => {
    for (let i = 0; i < 150; i++) {
      log.appendLog({ issueId: `issue-${i}` });
    }

    expect(log.listLog()).toHaveLength(100);
    expect(log.listLog({ since: 0 })).toHaveLength(150);
  });

  it("returns every matching row for a time filter, and keeps the default and explicit limits", () => {
    const now = Date.now();
    for (let i = 0; i < 600; i++) {
      log.appendLog({ issueId: `issue-${i}`, dispatchedAt: now - i });
    }

    expect(log.listLog({ since: now - 24 * 60 * 60 * 1000 })).toHaveLength(600);
    expect(log.listLog({ since: now - 24 * 60 * 60 * 1000, limit: 50 })).toHaveLength(50);
    expect(log.listLog()).toHaveLength(100);
  });
});

describe("invalidateNonce", () => {
  it("clears machine_nonce so subsequent token requests are rejected", () => {
    const jobId = log.appendLog({
      issueId: "issue-nonce",
      repo: "org/repo",
      machineNonce: "abc123",
    });

    // Nonce should be visible before invalidation
    const before = log.getJobByNonce("abc123");
    expect(before).not.toBeNull();

    log.invalidateNonce(jobId);

    // Nonce lookup should return null after invalidation
    const after = log.getJobByNonce("abc123");
    expect(after).toBeNull();
  });

  it("is idempotent — invalidating again does not throw", () => {
    const jobId = log.appendLog({ issueId: "issue-idem", machineNonce: "xyz" });
    log.invalidateNonce(jobId);
    expect(() => log.invalidateNonce(jobId)).not.toThrow();
  });
});

describe("getJobByMachineId", () => {
  it("returns the job matching the given machine ID", () => {
    log.appendLog({
      issueId: "issue-m1",
      issueIdentifier: "ENG-100",
      machineId: "machine-abc",
      executionMode: "fly-machines",
    });

    const job = log.getJobByMachineId("machine-abc");
    expect(job).not.toBeNull();
    expect(job!.issueId).toBe("issue-m1");
    expect(job!.issueIdentifier).toBe("ENG-100");
    expect(job!.machineId).toBe("machine-abc");
  });

  it("returns null when no job has that machine ID", () => {
    expect(log.getJobByMachineId("nonexistent-machine")).toBeNull();
  });

  it("returns the most recent job when multiple entries share a machine ID", () => {
    log.appendLog({ issueId: "issue-old", machineId: "machine-dup" });
    log.appendLog({ issueId: "issue-new", machineId: "machine-dup" });

    const job = log.getJobByMachineId("machine-dup");
    expect(job!.issueId).toBe("issue-new");
  });

  it("returns terminal jobs (not just in-flight ones)", () => {
    const jobId = log.appendLog({
      issueId: "issue-term",
      machineId: "machine-term",
      executionMode: "fly-machines",
    });
    log.updateJobStatus(jobId, "completed", "success");

    const job = log.getJobByMachineId("machine-term");
    expect(job).not.toBeNull();
    expect(job!.status).toBe("completed");
  });
});

describe("schema migration", () => {
  it("adds new columns to existing table without data loss", () => {
    // Simulate an old-schema table by inserting directly
    const db = dedup.getDb();

    // The table was already created by initLogTable with new columns.
    // Insert a row without explicit status (simulates a legacy row that
    // predates the status column). The migration in ensureLogColumns should
    // mark it as 'unknown' since it has no run_id.
    db.prepare(
      "INSERT INTO dispatch_log (issue_id, dispatched_at) VALUES ('old-issue', ?)",
    ).run(Date.now());

    // Re-run init to trigger the migration
    log.initLogTable();

    const jobs = log.listLog();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].issueId).toBe("old-issue");
    expect(jobs[0].status).toBe("unknown");
    expect(jobs[0].runId).toBeNull();
  });

  it("migration only rewrites open GitHub Actions rows with no run id", () => {
    const db = dedup.getDb();
    const ins = db.prepare(
      "INSERT INTO dispatch_log (issue_id, dispatched_at, status, conclusion, execution_mode) VALUES (?, ?, ?, ?, ?)",
    );
    const now = Date.now();
    for (const st of ["failed", "completed", "timed_out", "review_failed", "dispatch-failed"]) {
      ins.run(`closed-${st}`, now, st, "dispatch_rejected", "github-actions");
    }
    ins.run("open-dispatched", now, "dispatched", null, "github-actions");
    ins.run("open-running", now, "running", null, null);
    ins.run("fly-open", now, "running", null, "fly-machines");

    log.initLogTable();

    const byIssue = new Map(log.listLog().map((j) => [j.issueId, j]));
    for (const st of ["failed", "completed", "timed_out", "review_failed", "dispatch-failed"]) {
      expect(byIssue.get(`closed-${st}`)?.status).toBe(st);
      expect(byIssue.get(`closed-${st}`)?.conclusion).toBe("dispatch_rejected");
    }
    expect(byIssue.get("open-dispatched")?.status).toBe("unknown");
    expect(byIssue.get("open-running")?.status).toBe("unknown");
    expect(byIssue.get("fly-open")?.status).toBe("running");
  });

  it("backfills runner_mode column on existing tables and leaves legacy rows null", () => {
    // Insert a row before the runner_mode column would have existed.
    // The migration in ensureLogColumns should add the column; legacy rows
    // get NULL, which mapRows surfaces as runnerMode === null.
    const db = dedup.getDb();
    db.prepare(
      "INSERT INTO dispatch_log (issue_id, dispatched_at, execution_mode) VALUES ('legacy', ?, 'github-actions')",
    ).run(Date.now());

    log.initLogTable();

    const jobs = log.listLog();
    expect(jobs.find((j) => j.issueId === "legacy")?.runnerMode).toBeNull();
  });
});

describe("listLog evidence stripping", () => {
  it("strips evidence tails in listLog() but keeps them on a single-job read", () => {
    const dispatchId = "dispatch-evidence-1";
    const jobId = log.appendLog({ issueId: "issue-evidence", dispatchId });
    log.updateJobFailure(jobId, {
      category: "crash",
      code: "PROCESS_EXIT_NONZERO",
      stage: "push",
      attempt: 1,
      retryable: false,
      message: "boom",
      evidence: {
        stdoutTail: "a".repeat(100),
        stderrTail: "b".repeat(100),
        truncated: false,
        llmSubtype: null,
        llmIsError: null,
      },
    });

    const listed = log.listLog().find((j) => j.id === jobId);
    expect(listed?.failure?.category).toBe("crash");
    expect(listed?.failure?.code).toBe("PROCESS_EXIT_NONZERO");
    expect(listed?.failure?.stage).toBe("push");
    expect(listed?.failure?.evidence.stdoutTail).toBeUndefined();
    expect(listed?.failure?.evidence.stderrTail).toBeUndefined();

    const single = log.getJobByDispatchId(dispatchId);
    expect(single?.failure?.evidence.stdoutTail).toBe("a".repeat(100));
    expect(single?.failure?.evidence.stderrTail).toBe("b".repeat(100));
  });
});

describe("getJobById", () => {
  it("returns the inserted row by id", () => {
    const id = log.appendLog({
      issueId: "issue-by-id",
      issueIdentifier: "ENG-42",
      issueTitle: "Get by ID test",
      teamKey: "eng",
      repo: "org/repo",
    });
    const job = log.getJobById(id);
    expect(job).not.toBeNull();
    expect(job!.id).toBe(id);
    expect(job!.issueId).toBe("issue-by-id");
    expect(job!.issueIdentifier).toBe("ENG-42");
    expect(job!.status).toBe("dispatched");
  });

  it("returns null for unknown id", () => {
    expect(log.getJobById(99999999)).toBeNull();
  });
});

describe("getPulls", () => {
  it("carries reviewer failure classification without raw log tails", () => {
    const id = log.appendLog({ issueId: "review-incomplete", issueIdentifier: "ENG-9" });
    log.updateJobStatus(id, "review_failed", "REVIEWER_TURNS_EXHAUSTED", "https://github.com/org/repo/pull/9");
    log.updateJobFailure(id, {
      category: "invalid_output", code: "REVIEWER_TURNS_EXHAUSTED", stage: "post-push-review", attempt: 1,
      retryable: false, reviewMaxTurns: 30, message: "Turn limit reached", evidence: { stderrTail: "private logs", truncated: false },
    });
    const [pull] = log.getPulls();
    expect(pull.conclusion).toBe("REVIEWER_TURNS_EXHAUSTED");
    expect(pull.failure).toMatchObject({ code: "REVIEWER_TURNS_EXHAUSTED", reviewMaxTurns: 30 });
    expect(pull.failure?.evidence.stderrTail).toBeUndefined();
  });

  it("returns one entry per unique prUrl, latest wins", () => {
    const id1 = log.appendLog({
      issueId: "issue-pr-1",
      issueIdentifier: "ENG-10",
      repo: "org/repo",
      teamKey: "ENG",
      dispatchNumber: 1,
    });
    log.updateJobStatus(id1, "completed", "success", "https://github.com/org/repo/pull/100");

    // Insert a second row with the same prUrl but later timestamp (by manipulating dispatched_at directly)
    const db = dedup.getDb();
    db.prepare(
      "INSERT INTO dispatch_log (issue_id, issue_identifier, repo, team_key, dispatched_at, dispatch_number, status, pr_url) VALUES (?, ?, ?, ?, ?, ?, 'completed', ?)",
    ).run("issue-pr-1", "ENG-10", "org/repo", "ENG", Date.now() + 5000, 2, "https://github.com/org/repo/pull/100");

    const pulls = log.getPulls();
    expect(pulls.length).toBe(1);
    expect(pulls[0].dispatchNumber).toBe(2);
  });

  it("filters out null prUrl", () => {
    log.appendLog({
      issueId: "issue-no-pr",
      issueIdentifier: "ENG-20",
      repo: "org/repo",
      teamKey: "ENG",
    });
    // No prUrl set — should not appear in getPulls
    const pulls = log.getPulls();
    expect(pulls.length).toBe(0);
  });

  it("prNumber parsing extracts the numeric segment from the prUrl", () => {
    const id = log.appendLog({
      issueId: "issue-pr-num",
      issueIdentifier: "ENG-30",
      repo: "org/repo",
      teamKey: "ENG",
    });
    log.updateJobStatus(id, "completed", "success", "https://github.com/acme/repo/pull/123");

    const pulls = log.getPulls();
    expect(pulls.length).toBe(1);
    expect(pulls[0].prNumber).toBe(123);
  });
});

describe("stuck_attempts counter", () => {
  it("returns 0 for an issue with no record", () => {
    expect(log.getStuckAttempts("unknown-issue")).toBe(0);
  });

  it("incrementStuckAttempts returns 1 on first call", () => {
    const count = log.incrementStuckAttempts("issue-stuck-1");
    expect(count).toBe(1);
    expect(log.getStuckAttempts("issue-stuck-1")).toBe(1);
  });

  it("incrementStuckAttempts increments on subsequent calls", () => {
    log.incrementStuckAttempts("issue-stuck-2");
    const count = log.incrementStuckAttempts("issue-stuck-2");
    expect(count).toBe(2);
    expect(log.getStuckAttempts("issue-stuck-2")).toBe(2);
  });

  it("resetStuckAttempts removes the row so getStuckAttempts returns 0", () => {
    log.incrementStuckAttempts("issue-stuck-3");
    log.incrementStuckAttempts("issue-stuck-3");
    log.resetStuckAttempts("issue-stuck-3");
    expect(log.getStuckAttempts("issue-stuck-3")).toBe(0);
  });

  it("resetStuckAttempts is idempotent", () => {
    log.incrementStuckAttempts("issue-stuck-4");
    log.resetStuckAttempts("issue-stuck-4");
    expect(() => log.resetStuckAttempts("issue-stuck-4")).not.toThrow();
    expect(log.getStuckAttempts("issue-stuck-4")).toBe(0);
  });

  it("incrementStuckAttempts stamps last_attempt_at", () => {
    const before = Date.now();
    log.incrementStuckAttempts("issue-ts");
    const db = dedup.getDb();
    const row = db.prepare("SELECT last_attempt_at FROM stuck_attempts WHERE issue_id = ?").get("issue-ts") as { last_attempt_at: number };
    expect(row.last_attempt_at).toBeGreaterThanOrEqual(before);
  });

  it("full lifecycle: 0 → increment → increment → reset → 0", () => {
    const id = "issue-lifecycle";
    expect(log.getStuckAttempts(id)).toBe(0);
    expect(log.incrementStuckAttempts(id)).toBe(1);
    expect(log.incrementStuckAttempts(id)).toBe(2);
    log.resetStuckAttempts(id);
    expect(log.getStuckAttempts(id)).toBe(0);
  });
});

describe("per-job accounting columns", () => {
  const NEW_COLUMNS = ["tracker_kind", "issue_url", "machine_cpu_kind", "machine_cpus", "machine_memory_mb", "compute_started_at", "compute_stopped_at"];
  const columns = () => (dedup.getDb().prepare("PRAGMA table_info(dispatch_log)").all() as Array<{ name: string; notnull: number }>);
  const row = (id: number) => dedup.getDb().prepare("SELECT * FROM dispatch_log WHERE id = ?").get(id) as Record<string, unknown>;

  it("creates nullable columns, and a second init changes nothing", () => {
    const before = columns();
    for (const name of NEW_COLUMNS) expect(before.find((c) => c.name === name)?.notnull).toBe(0);
    log.initLogTable();
    expect(columns()).toEqual(before);
  });

  it("adds the columns to an old table, leaving old rows null", () => {
    const db = dedup.getDb();
    // The guarded trigger's WHEN names these columns, so SQLite refuses to drop them while it exists; boot recreates it.
    db.exec("DROP TRIGGER trg_dispatch_log_changed_at");
    for (const name of NEW_COLUMNS) db.exec(`ALTER TABLE dispatch_log DROP COLUMN ${name}`);
    db.prepare("INSERT INTO dispatch_log (issue_id, dispatched_at) VALUES ('old', ?)").run(Date.now());
    log.initLogTable();
    log.initLogTable();
    const names = columns().map((c) => c.name);
    for (const name of NEW_COLUMNS) expect(names).toContain(name);
    const old = db.prepare("SELECT * FROM dispatch_log WHERE issue_id = 'old'").get() as Record<string, unknown>;
    for (const name of NEW_COLUMNS) expect(old[name]).toBeNull();
  });

  it("adds late_review_head_sha as a nullable column to an old table, idempotently, outside the accounting trigger (AII-1596)", () => {
    const db = dedup.getDb();
    db.exec("DROP TRIGGER trg_dispatch_log_changed_at");
    db.exec("ALTER TABLE dispatch_log DROP COLUMN late_review_head_sha");
    db.prepare("INSERT INTO dispatch_log (issue_id, dispatched_at) VALUES ('old-head', ?)").run(Date.now());
    log.initLogTable();
    log.initLogTable();
    const col = columns().find((c) => c.name === "late_review_head_sha");
    expect(col?.notnull).toBe(0);
    expect((db.prepare("PRAGMA table_info(dispatch_log)").all() as Array<{ name: string; type: string }>).find((c) => c.name === "late_review_head_sha")?.type).toBe("TEXT");
    const old = db.prepare("SELECT * FROM dispatch_log WHERE issue_id = 'old-head'").get() as Record<string, unknown>;
    expect(old.late_review_head_sha).toBeNull();
    const id = old.id as number;
    db.prepare("UPDATE dispatch_log SET changed_at = 0 WHERE id = ?").run(id);
    log.setLateReviewHeadSha(id, "a".repeat(40));
    expect(row(id).late_review_head_sha).toBe("a".repeat(40));
    expect(row(id).changed_at).toBe(0);
  });

  it("saves tracker kind, issue URL, size and start on append", () => {
    const id = log.appendLog({
      issueId: "i", trackerKind: "linear", issueUrl: "https://linear.app/x/issue/A-1",
      machineSize: { cpuKind: "shared", cpus: 4, memoryMb: 8192 }, computeStartedAt: 1000,
    });
    expect(row(id)).toMatchObject({
      tracker_kind: "linear", issue_url: "https://linear.app/x/issue/A-1",
      machine_cpu_kind: "shared", machine_cpus: 4, machine_memory_mb: 8192, compute_started_at: 1000, compute_stopped_at: null,
    });
    expect(row(log.appendLog({ issueId: "j" })).tracker_kind).toBeNull();
  });

  it("stamps the stop once per machine; a gone backend falls back to completed_at", () => {
    const id = log.appendLog({ issueId: "i", machineId: "m1", computeStartedAt: 1000 });
    log.recordComputeStoppedByMachine("m1", { at: 5000 });
    log.recordComputeStoppedByMachine("m1", { at: 9000 });
    log.recordComputeStoppedByMachine("m1", { gone: true, at: 9500 });
    expect(row(id).compute_stopped_at).toBe(5000);

    const other = log.appendLog({ issueId: "k", machineId: "m2" });
    dedup.getDb().prepare("UPDATE dispatch_log SET completed_at = 7000 WHERE id = ?").run(other);
    log.recordComputeStoppedByMachine("m2", { gone: true, at: 9500 });
    expect(row(other).compute_stopped_at).toBe(7000);
  });

  it("stamps only the newest open row of a reused machine", () => {
    const first = log.appendLog({ issueId: "i", machineId: "m" });
    log.recordComputeStoppedByMachine("m", { at: 100 });
    const second = log.appendLog({ issueId: "i", machineId: "m" });
    log.recordComputeStoppedByMachine("m", { at: 200 });
    expect(row(first).compute_stopped_at).toBe(100);
    expect(row(second).compute_stopped_at).toBe(200);
  });

  it("records GHA times as epoch ms only once the run is completed, first stop wins", () => {
    const id = log.appendLog({ issueId: "i" });
    log.updateJobRunId(id, 77);
    const times = { run_started_at: "2026-10-26T10:00:00Z", updated_at: "2026-10-26T10:05:00Z" };
    log.recordGhaRunCompleted(77, { status: "in_progress", ...times });
    expect(row(id).compute_stopped_at).toBeNull();
    log.recordGhaRunCompleted(77, { status: "completed", ...times });
    log.recordGhaRunCompleted(77, { status: "completed", run_started_at: times.run_started_at, updated_at: "2026-10-26T11:00:00Z" });
    expect(row(id)).toMatchObject({
      compute_started_at: Date.parse(times.run_started_at), compute_stopped_at: Date.parse(times.updated_at),
      machine_cpus: null, machine_memory_mb: null,
    });
  });
});
