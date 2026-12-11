import { describe, it, expect, beforeEach } from "vitest";
import { fakeFetch, type FakeFetch, type Routes } from "./helpers/fake-fetch.js";
import { testDb } from "./helpers/test-db.js";

let dedup: typeof import("../dedup.js");
let mod: typeof import("../merge-capture.js");

beforeEach(async () => {
  ({ dedup, mod } = (
    await testDb({
      modules: {
        dedup: () => import("../dedup.js"),
        mod: () => import("../merge-capture.js"),
      },
    })
  ).modules);
});

const APPROVAL_ISO = "2024-01-10T12:00:00Z";
const APPROVAL_TS = new Date(APPROVAL_ISO).getTime();
const PRE_APPROVAL_DATE = "2024-01-09T10:00:00Z";
const POST_APPROVAL_DATE = "2024-01-15T10:00:00Z";
const APP_BOT = "my-app[bot]";

// sha is optional — callers that need a specific sha for commitStats lookup should pass it.
function makeCommit(login: string | null, date: string, sha = "deadbeef") {
  return {
    sha,
    author: login ? { login } : null,
    commit: { author: { date }, committer: { date } },
  };
}

function makeReview(login: string, state: string, submittedAt = POST_APPROVAL_DATE) {
  return { user: { login }, state, submitted_at: submittedAt };
}

function makeComment(login: string, createdAt = POST_APPROVAL_DATE) {
  return { user: { login }, created_at: createdAt };
}

function makeIssueComment(login: string, body: string, createdAt = POST_APPROVAL_DATE) {
  return { user: { login }, body, created_at: createdAt };
}

interface PrData {
  /** PR metadata (must include merged_at). */
  pr?: unknown;
  /** HTTP status for the PR metadata read; 404/410 exercise `MergeGoneError`. */
  prStatus?: number;
  commits?: unknown[];
  reviews?: unknown[];
  prComments?: unknown[];
  issueComments?: unknown[];
  /** sha → single-commit payload (e.g. { stats: { additions: 5, deletions: 3 } }), one route per sha. */
  commitStats?: Record<string, unknown>;
}

/** GitHub's API for PR `prNumber` of o/r: the five reads capturePrMerge makes, and the single-commit reads in `commitStats`. */
function github(prNumber: number, data: PrData = {}): FakeFetch {
  const routes: Routes = {
    [`GET /repos/o/r/pulls/${prNumber}` as const]: {
      status: data.prStatus,
      json: data.pr ?? { merged_at: null },
    },
    [`GET /repos/o/r/pulls/${prNumber}/commits` as const]: { json: data.commits ?? [] },
    [`GET /repos/o/r/pulls/${prNumber}/reviews` as const]: { json: data.reviews ?? [] },
    [`GET /repos/o/r/pulls/${prNumber}/comments` as const]: { json: data.prComments ?? [] },
    [`GET /repos/o/r/issues/${prNumber}/comments` as const]: { json: data.issueComments ?? [] },
  };
  for (const [sha, commit] of Object.entries(data.commitStats ?? {})) {
    routes[`GET /repos/o/r/commits/${sha}` as const] = { json: commit };
  }
  return fakeFetch(routes);
}

function insertApproval(issueId: string, endedAt: string): void {
  const db = dedup.getDb();
  const result = db
    .prepare("INSERT INTO dispatch_log (issue_id, dispatched_at) VALUES (?, ?)")
    .run(issueId, Date.now());
  const jobId = Number(result.lastInsertRowid);
  db.prepare(
    "INSERT INTO step_log (job_id, step_id, step_type, status, started_at, ended_at, outputs_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    jobId,
    "review-1",
    "review",
    "completed",
    "2024-01-10T11:00:00Z",
    endedAt,
    JSON.stringify({ approved: true }),
  );
}

function getCapture(repo: string, prNumber: number) {
  return dedup.getDb()
    .prepare("SELECT * FROM pr_merge_capture WHERE repo = ? AND pr_number = ?")
    .get(repo, prNumber) as
    | {
        issue_id: string | null;
        commits_runner: number;
        commits_bot: number;
        commits_human: number;
        post_approval_lines: number;
        findings_json: string;
        review_escape: number;
        approval_ts: number | null;
        merged_at: number | null;
        captured_at: number;
        capture_rule: number | null;
        capture_sent_at: number | null;
      }
    | undefined;
}

/** The table as it looked before this change: no `capture_rule`, no `capture_sent_at`. */
function createOldShapeTable(): void {
  dedup.getDb().exec(`
    CREATE TABLE pr_merge_capture (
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
      PRIMARY KEY (repo, pr_number)
    )
  `);
}

function columnNames(): string[] {
  return (
    dedup.getDb().prepare("PRAGMA table_info(pr_merge_capture)").all() as Array<{ name: string }>
  ).map((column) => column.name);
}

describe("capturePrMerge — commit bucketing", () => {
  it("buckets app slug → runner, x[bot] → bot, other → human", async () => {
    const api = github(1, {
      commits: [
        makeCommit(APP_BOT, POST_APPROVAL_DATE),
        makeCommit("dependabot[bot]", POST_APPROVAL_DATE),
        makeCommit("alice", POST_APPROVAL_DATE),
      ],
    });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 1,
      token: "tok",
      appBotLogin: APP_BOT,
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 1);
    expect(row?.commits_runner).toBe(1);
    expect(row?.commits_bot).toBe(1);
    expect(row?.commits_human).toBe(1);
  });
});

describe("capturePrMerge — review_escape", () => {
  it("review_escape=1 for approved PR with one post-approval human commit", async () => {
    insertApproval("issue-2", APPROVAL_ISO);
    const api = github(2, {
      commits: [makeCommit("alice", POST_APPROVAL_DATE)],
      // A post-approval commit's lines are read from the single-commit endpoint.
      commitStats: { deadbeef: { stats: { additions: 0, deletions: 0 } } },
    });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 2,
      issueId: "issue-2",
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 2);
    expect(row?.review_escape).toBe(1);
    expect(row?.commits_human).toBe(1);
    expect(row?.approval_ts).toBe(APPROVAL_TS);
  });

  it("review_escape=1 for approved PR with zero post-approval commits but two external findings", async () => {
    insertApproval("issue-3", APPROVAL_ISO);
    const api = github(3, {
      commits: [makeCommit("alice", PRE_APPROVAL_DATE)],
      prComments: [makeComment("bob"), makeComment("carol")],
    });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 3,
      issueId: "issue-3",
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 3);
    expect(row?.review_escape).toBe(1);
    expect(row?.commits_human).toBe(0);
    const findings = JSON.parse(row!.findings_json) as Record<string, number>;
    expect(findings["human"]).toBe(2);
  });

  it("review_escape=1 for approved PR with CHANGES_REQUESTED review from external reviewer", async () => {
    insertApproval("issue-5", APPROVAL_ISO);
    const api = github(5, { reviews: [makeReview("external-reviewer", "CHANGES_REQUESTED")] });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 5,
      issueId: "issue-5",
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 5);
    expect(row?.review_escape).toBe(1);
    const findings = JSON.parse(row!.findings_json) as Record<string, number>;
    expect(findings["human"]).toBe(1);
  });

  it("review_escape=0 when no approved review exists", async () => {
    const api = github(4, { commits: [makeCommit("alice", POST_APPROVAL_DATE)] });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 4,
      issueId: "issue-4",
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 4);
    expect(row?.review_escape).toBe(0);
    expect(row?.approval_ts).toBeNull();
    expect(row?.commits_human).toBe(1);
  });
});

describe("capturePrMerge — upsert", () => {
  it("re-capture of same (repo, pr_number) upserts, not duplicates", async () => {
    const api = github(10);

    await mod.capturePrMerge({ repo: "o/r", prNumber: 10, token: "tok", fetchImpl: api.fetch });
    await mod.capturePrMerge({ repo: "o/r", prNumber: 10, token: "tok", fetchImpl: api.fetch });

    const count = (
      dedup
        .getDb()
        .prepare(
          "SELECT COUNT(*) as cnt FROM pr_merge_capture WHERE repo = ? AND pr_number = ?",
        )
        .get("o/r", 10) as { cnt: number }
    ).cnt;
    expect(count).toBe(1);
  });
});

describe("capturePrMerge — Gap 1: app-bot review excluded from findings", () => {
  it("review_escape=0 when only finding is the app-bot COMMENTED review", async () => {
    insertApproval("issue-gap1", APPROVAL_ISO);
    const api = github(100, { reviews: [makeReview(APP_BOT, "COMMENTED")] });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 100,
      issueId: "issue-gap1",
      token: "tok",
      appBotLogin: APP_BOT,
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 100);
    expect(row?.review_escape).toBe(0);
    const findings = JSON.parse(row!.findings_json) as Record<string, number>;
    expect(findings["human"]).toBe(0);
    expect(findings["claude-review"]).toBe(0);
  });
});

describe("capturePrMerge — Gap 2: external Claude review via issue comment", () => {
  it("github-actions[bot] issue comment with 'Claude finished' body → claude-review finding and review_escape=1", async () => {
    insertApproval("issue-gap2", APPROVAL_ISO);
    const api = github(101, {
      issueComments: [makeIssueComment("github-actions[bot]", "**Claude finished** reviewing this PR.\n\nFindings: none.")],
    });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 101,
      issueId: "issue-gap2",
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 101);
    expect(row?.review_escape).toBe(1);
    const findings = JSON.parse(row!.findings_json) as Record<string, number>;
    expect(findings["claude-review"]).toBe(1);
    expect(findings["human"]).toBe(0);
  });

  it("github-actions[bot] issue comment without 'Claude finished' body is bucketed as human", async () => {
    insertApproval("issue-gap2b", APPROVAL_ISO);
    const api = github(102, { issueComments: [makeIssueComment("github-actions[bot]", "Some unrelated automation comment.")] });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 102,
      issueId: "issue-gap2b",
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 102);
    const findings = JSON.parse(row!.findings_json) as Record<string, number>;
    expect(findings["claude-review"]).toBe(0);
    expect(findings["human"]).toBe(1);
  });

  it("human login containing 'claude' is not misbucketed as claude-review", async () => {
    insertApproval("issue-gap2c", APPROVAL_ISO);
    const api = github(103, { reviews: [makeReview("claudia", "CHANGES_REQUESTED")] });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 103,
      issueId: "issue-gap2c",
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 103);
    const findings = JSON.parse(row!.findings_json) as Record<string, number>;
    expect(findings["claude-review"]).toBe(0);
    expect(findings["human"]).toBe(1);
  });
});

describe("capturePrMerge — Gap 4: findings time-filtered by approval_ts", () => {
  it("inline PR comment before approval_ts is not counted", async () => {
    insertApproval("issue-gap4a", APPROVAL_ISO);
    const api = github(110, { prComments: [makeComment("bob", PRE_APPROVAL_DATE)] });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 110,
      issueId: "issue-gap4a",
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 110);
    expect(row?.review_escape).toBe(0);
    const findings = JSON.parse(row!.findings_json) as Record<string, number>;
    expect(findings["human"]).toBe(0);
  });

  it("review before approval_ts is not counted", async () => {
    insertApproval("issue-gap4b", APPROVAL_ISO);
    const api = github(111, { reviews: [makeReview("reviewer", "CHANGES_REQUESTED", PRE_APPROVAL_DATE)] });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 111,
      issueId: "issue-gap4b",
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 111);
    expect(row?.review_escape).toBe(0);
    const findings = JSON.parse(row!.findings_json) as Record<string, number>;
    expect(findings["human"]).toBe(0);
  });

  it("issue comment before approval_ts is not counted", async () => {
    insertApproval("issue-gap4c", APPROVAL_ISO);
    const api = github(112, {
      issueComments: [makeIssueComment("github-actions[bot]", "**Claude finished** with findings.", PRE_APPROVAL_DATE)],
    });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 112,
      issueId: "issue-gap4c",
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 112);
    expect(row?.review_escape).toBe(0);
    const findings = JSON.parse(row!.findings_json) as Record<string, number>;
    expect(findings["claude-review"]).toBe(0);
  });
});

describe("capturePrMerge — Gap 5: merged_at populated", () => {
  it("merged_at is stored as epoch ms from PR data", async () => {
    const mergedAtIso = "2024-01-20T15:00:00Z";
    const api = github(120, { pr: { merged_at: mergedAtIso } });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 120,
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 120);
    expect(row?.merged_at).toBe(new Date(mergedAtIso).getTime());
  });

  it("merged_at is null when PR has not been merged", async () => {
    const api = github(121, { pr: { merged_at: null } });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 121,
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 121);
    expect(row?.merged_at).toBeNull();
  });
});

describe("capturePrMerge — Gap 6: post_approval_lines from single-commit endpoint", () => {
  it("post_approval_lines sums additions+deletions from per-SHA fetch", async () => {
    insertApproval("issue-gap6", APPROVAL_ISO);
    const sha = "cafebabe";
    const api = github(130, {
      commits: [makeCommit("alice", POST_APPROVAL_DATE, sha)],
      commitStats: { [sha]: { stats: { additions: 10, deletions: 4 } } },
    });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 130,
      issueId: "issue-gap6",
      token: "tok",
      appBotLogin: APP_BOT,
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 130);
    expect(row?.post_approval_lines).toBe(14);
  });

  it("post_approval_lines is 0 when no approval timestamp exists", async () => {
    const sha = "cafebabe";
    const api = github(131, {
      commits: [makeCommit("alice", POST_APPROVAL_DATE, sha)],
      commitStats: { [sha]: { stats: { additions: 10, deletions: 4 } } },
    });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 131,
      token: "tok",
      fetchImpl: api.fetch,
    });

    const row = getCapture("o/r", 131);
    expect(row?.post_approval_lines).toBe(0);
  });
});

describe("pr_merge_capture — stored outbox", () => {
  const HOUR_MS = 3_600_000;
  const NOW = 1_800_000_000_000;

  it("adds both nullable columns to an old-shape table, twice, and keeps its row eligible", () => {
    createOldShapeTable();
    dedup
      .getDb()
      .prepare("INSERT INTO pr_merge_capture (repo, pr_number, captured_at) VALUES (?, ?, ?)")
      .run("o/old", 1, 1_000);

    mod.recordMergeForCapture({ repo: "o/new", prNumber: 2, issueId: "issue-new" });

    // Two calls through a public helper are two boots of the same database.
    const first = mod.mergesToCapture(10, NOW);
    const second = mod.mergesToCapture(10, NOW);

    expect(first).toEqual(
      expect.arrayContaining([
        { repo: "o/old", prNumber: 1, issueId: null },
        { repo: "o/new", prNumber: 2, issueId: "issue-new" },
      ]),
    );
    expect(second).toEqual(first);
    expect(columnNames()).toEqual(expect.arrayContaining(["capture_rule", "capture_sent_at"]));
    expect(getCapture("o/old", 1)?.capture_rule).toBeNull();
    expect(getCapture("o/old", 1)?.capture_sent_at).toBeNull();
  });

  it("records the row a capture starts from and ignores a duplicate recording", () => {
    mod.recordMergeForCapture({ repo: "o/r", prNumber: 1, issueId: "issue-1" });
    const before = getCapture("o/r", 1)!;

    mod.recordMergeForCapture({ repo: "o/r", prNumber: 1, issueId: "issue-other" });
    const after = getCapture("o/r", 1)!;

    expect(after.issue_id).toBe("issue-1");
    expect(after.captured_at).toBe(before.captured_at);
    expect(after.capture_rule).toBeNull();
    expect(mod.mergesToCapture(10, NOW)).toEqual([
      { repo: "o/r", prNumber: 1, issueId: "issue-1" },
    ]);
  });

  it("orders never-sent rows first by newest capture, then by sent marker, and honours the limit", () => {
    mod.mergesToCapture(1, NOW); // create the table
    const insert = dedup
      .getDb()
      .prepare(
        `INSERT INTO pr_merge_capture (repo, pr_number, captured_at, capture_rule, capture_sent_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
    insert.run("o/a", 1, 100, null, null);
    insert.run("o/b", 2, 300, null, null);
    insert.run("o/c", 3, 200, null, NOW - 2 * HOUR_MS);
    insert.run("o/d", 4, 400, mod.CAPTURE_RULE - 1, null);

    expect(mod.mergesToCapture(3, NOW).map((row) => row.repo)).toEqual(["o/d", "o/b", "o/a"]);
    expect(mod.mergesToCapture(10, NOW).map((row) => row.repo)).toEqual([
      "o/d",
      "o/b",
      "o/a",
      "o/c",
    ]);
  });

  it("does not return a sent row until one hour has passed, using the supplied time", () => {
    mod.recordMergeForCapture({ repo: "o/r", prNumber: 2, issueId: "issue-2" });
    mod.markCaptureSent("o/r", 2, NOW);

    expect(mod.mergesToCapture(10, NOW + HOUR_MS - 1)).toEqual([]);
    // Exactly one hour is still the exclusion boundary.
    expect(mod.mergesToCapture(10, NOW + HOUR_MS)).toEqual([]);
    expect(mod.mergesToCapture(10, NOW + HOUR_MS + 1)).toEqual([
      { repo: "o/r", prNumber: 2, issueId: "issue-2" },
    ]);
  });

  it("captures the stored row under the current rule and stops selecting it", async () => {
    mod.recordMergeForCapture({ repo: "o/r", prNumber: 3, issueId: "issue-3" });

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 3,
      issueId: "issue-3",
      token: "tok",
      fetchImpl: github(3).fetch,
    });

    expect(getCapture("o/r", 3)?.capture_rule).toBe(mod.CAPTURE_RULE);
    expect(mod.mergesToCapture(10, NOW)).toEqual([]);
  });

  it("updates in place, keeping a scratch column and the send marker", async () => {
    mod.recordMergeForCapture({ repo: "o/r", prNumber: 20, issueId: "issue-20" });
    const db = dedup.getDb();
    db.exec("ALTER TABLE pr_merge_capture ADD COLUMN scratch TEXT");
    db.prepare(
      "UPDATE pr_merge_capture SET scratch = ?, capture_sent_at = ? WHERE repo = ? AND pr_number = ?",
    ).run("keep-me", 12_345, "o/r", 20);

    await mod.capturePrMerge({
      repo: "o/r",
      prNumber: 20,
      issueId: "issue-20",
      token: "tok",
      fetchImpl: github(20).fetch,
    });

    const row = db
      .prepare(
        "SELECT scratch, capture_sent_at, capture_rule FROM pr_merge_capture WHERE repo = ? AND pr_number = ?",
      )
      .get("o/r", 20) as { scratch: string; capture_sent_at: number | null; capture_rule: number };
    expect(row).toEqual({
      scratch: "keep-me",
      capture_sent_at: 12_345,
      capture_rule: mod.CAPTURE_RULE,
    });
  });

  it.each([404, 410])("throws MergeGoneError when the PR fetch answers %i", async (status) => {
    const prNumber = 40 + status;
    await expect(
      mod.capturePrMerge({
        repo: "o/r",
        prNumber,
        token: "tok",
        fetchImpl: github(prNumber, { prStatus: status }).fetch,
      }),
    ).rejects.toBeInstanceOf(mod.MergeGoneError);
    expect(getCapture("o/r", prNumber)).toBeUndefined();
  });

  it("marks a gone pull request under the rule, clearing approval and escape but keeping merged_at", () => {
    mod.mergesToCapture(1, NOW); // create the table
    dedup
      .getDb()
      .prepare(
        `INSERT INTO pr_merge_capture
           (repo, pr_number, issue_id, merged_at, approval_ts, review_escape, captured_at, capture_rule)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("o/r", 50, "issue-50", 111, 222, 1, 333, 0);

    mod.markCaptureGone("o/r", 50);

    const row = getCapture("o/r", 50)!;
    expect(row.capture_rule).toBe(mod.CAPTURE_RULE);
    expect(row.approval_ts).toBeNull();
    expect(row.review_escape).toBe(0);
    expect(row.merged_at).toBe(111);
    expect(mod.mergesToCapture(10, NOW)).toEqual([]);
  });
});
