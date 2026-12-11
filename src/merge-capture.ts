import { getMappings } from "./config.js";
import { parseDeclaredFiles } from "./poll-selection.js";
import { classifyReviewIssueComment } from "./pipeline/review-ledger.js";
import { resolveReviewProcess, isTrustedReviewAuthor, REVIEW_PROCESSES, type ReviewProcessDefinition } from "./review-process.js";
import { getDb } from "./dedup.js";

/** The capture rule the current code writes. A later change to what the capture stores raises
 *  this by one, and `mergesToCapture` then selects every row captured under an older rule. */
export const CAPTURE_RULE = 3;

/** The pull request cannot be read: GitHub answered 404 or 410, so the row is marked gone. */
export class MergeGoneError extends Error {
  constructor(readonly status: number) {
    super(`PR fetch failed: HTTP ${status}`);
    this.name = "MergeGoneError";
  }
}

const GH_HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "linear-dispatch-worker",
} as const;

function ghHeaders(token: string): Record<string, string> {
  return { ...GH_HEADERS, Authorization: `Bearer ${token}` };
}

function initMergeCaptureTable(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS pr_merge_capture (
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      issue_id TEXT,
      merged_at INTEGER,
      merge_commit_sha TEXT,
      head_sha TEXT,
      additions INTEGER,
      deletions INTEGER,
      changed_files INTEGER,
      approval_ts INTEGER,
      commits_runner INTEGER NOT NULL DEFAULT 0,
      commits_bot INTEGER NOT NULL DEFAULT 0,
      commits_human INTEGER NOT NULL DEFAULT 0,
      post_approval_lines INTEGER NOT NULL DEFAULT 0,
      findings_json TEXT NOT NULL DEFAULT '{}',
      review_escape INTEGER NOT NULL DEFAULT 0,
      captured_at INTEGER NOT NULL,
      capture_rule INTEGER,
      capture_sent_at INTEGER,
      declared_files INTEGER,
      declared_criteria INTEGER,
      PRIMARY KEY (repo, pr_number)
    )
  `);
  // Nullable columns, added only when an older database lacks them (docs/sqlite-schema.md
  // section 6, rules 1 and 2).
  const columns = new Set(
    (db.prepare("PRAGMA table_info(pr_merge_capture)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );
  if (!columns.has("merge_commit_sha")) {
    db.exec("ALTER TABLE pr_merge_capture ADD COLUMN merge_commit_sha TEXT");
  }
  if (!columns.has("head_sha")) {
    db.exec("ALTER TABLE pr_merge_capture ADD COLUMN head_sha TEXT");
  }
  if (!columns.has("additions")) {
    db.exec("ALTER TABLE pr_merge_capture ADD COLUMN additions INTEGER");
  }
  if (!columns.has("deletions")) {
    db.exec("ALTER TABLE pr_merge_capture ADD COLUMN deletions INTEGER");
  }
  if (!columns.has("changed_files")) {
    db.exec("ALTER TABLE pr_merge_capture ADD COLUMN changed_files INTEGER");
  }
  if (!columns.has("capture_rule")) {
    db.exec("ALTER TABLE pr_merge_capture ADD COLUMN capture_rule INTEGER");
  }
  if (!columns.has("capture_sent_at")) {
    db.exec("ALTER TABLE pr_merge_capture ADD COLUMN capture_sent_at INTEGER");
  }
  if (!columns.has("declared_files")) {
    db.exec("ALTER TABLE pr_merge_capture ADD COLUMN declared_files INTEGER");
  }
  if (!columns.has("declared_criteria")) {
    db.exec("ALTER TABLE pr_merge_capture ADD COLUMN declared_criteria INTEGER");
  }
}

/** Counts the checkbox lines inside the body's `## Acceptance Criteria` section. The section opens
 *  on the exact heading line and closes at the next line that starts with `## `, or at the end of
 *  the text. Checkbox lines outside the section do not count. Only `[ ]` and lowercase `[x]`
 *  markers after a `-` or `*` bullet count; an uppercase `[X]` does not. A body with no such
 *  heading has 0. */
function countDeclaredCriteria(description: string): number {
  const lines = description.split("\n");
  const start = lines.findIndex((line) => line.replace(/\r$/, "") === "## Acceptance Criteria");
  if (start === -1) return 0;
  let count = 0;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (line.startsWith("## ")) break;
    if (/^\s*[-*] \[[ x]\]/.test(line)) count++;
  }
  return count;
}

/** Writes the row a capture starts from. `INSERT OR IGNORE` never disturbs a row that already
 *  exists, so a merge recorded twice keeps its first capture state.
 *
 *  `issueDescription` supplies the issue's declared size: the count of distinct file paths
 *  `parseDeclaredFiles` finds, and the count of checkbox lines in its acceptance section. When it
 *  is absent or null both counts are NULL, meaning "not known". */
export function recordMergeForCapture(opts: {
  repo: string;
  prNumber: number;
  issueId: string | null;
  issueDescription?: string | null;
}): void {
  initMergeCaptureTable();
  const description = opts.issueDescription;
  const declaredFiles = description == null ? null : parseDeclaredFiles(description).size;
  const declaredCriteria = description == null ? null : countDeclaredCriteria(description);
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO pr_merge_capture
         (repo, pr_number, issue_id, captured_at, declared_files, declared_criteria)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(opts.repo, opts.prNumber, opts.issueId, Date.now(), declaredFiles, declaredCriteria);
}

/**
 * The rows a tick should send: not captured under the current rule, and either never sent or
 * last sent at least an hour ago. `capture_sent_at` NULL sorts first, then the newest
 * `captured_at`.
 */
export function mergesToCapture(
  limit: number,
  now: number,
): Array<{ repo: string; prNumber: number; issueId: string | null }> {
  initMergeCaptureTable();
  return getDb()
    .prepare(
      `SELECT repo, pr_number AS prNumber, issue_id AS issueId
       FROM pr_merge_capture
       WHERE (capture_rule IS NULL OR capture_rule < ?)
         AND (capture_sent_at IS NULL OR capture_sent_at < ?)
       ORDER BY capture_sent_at ASC, captured_at DESC
       LIMIT ?`,
    )
    .all(CAPTURE_RULE, now - 3_600_000, limit) as Array<{
    repo: string;
    prNumber: number;
    issueId: string | null;
  }>;
}

export function markCaptureSent(repo: string, prNumber: number, now: number): void {
  initMergeCaptureTable();
  getDb()
    .prepare("UPDATE pr_merge_capture SET capture_sent_at = ? WHERE repo = ? AND pr_number = ?")
    .run(now, repo, prNumber);
}

/** Marks a row whose pull request is gone: captured under the current rule, so it is never sent
 *  again. `merged_at` stays because the reviewer scorecard reads it. */
export function markCaptureGone(repo: string, prNumber: number): void {
  initMergeCaptureTable();
  getDb()
    .prepare(
      `UPDATE pr_merge_capture
       SET capture_rule = ?, approval_ts = NULL, review_escape = 0
       WHERE repo = ? AND pr_number = ?`,
    )
    .run(CAPTURE_RULE, repo, prNumber);
}

function queryApprovalTs(prUrl: string): number | null {
  const db = getDb();
  const row = db.prepare(`SELECT MIN(completed_at) AS ts FROM dispatch_log
    WHERE pr_url = ? AND completed_at IS NOT NULL AND
      (approved = 1 OR conclusion = 'external_review_pending' OR conclusion LIKE 'late_review_%')`)
    .get(prUrl) as { ts: number | null };
  let stepTs: number | null = null;
  // step_log is optional on capture-only databases. Keep the other predicates usable.
  try {
    stepTs = (db.prepare(`SELECT MIN(dl.completed_at) AS ts FROM dispatch_log dl
      WHERE dl.pr_url = ? AND dl.completed_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM step_log sl WHERE sl.job_id = dl.id AND sl.step_id = 'post-push-review'
        AND json_extract(sl.outputs_json, '$.terminationReason') = 'external_review_pending')`)
      .get(prUrl) as { ts: number | null }).ts;
  } catch {
    // No step history available.
  }
  const times = [row.ts, stepTs].filter((ts): ts is number => ts !== null);
  return times.length ? Math.min(...times) : null;
}

function bucketCommit(
  login: string,
  appBotLogin: string | undefined,
): "runner" | "bot" | "human" {
  if (login === "ai-implement[bot]" || (appBotLogin && login === appBotLogin)) return "runner";
  if (login.endsWith("[bot]")) return "bot";
  return "human";
}

function bucketFinding(login: string, process: ReviewProcessDefinition, extraAuthors: readonly string[]): "claude-review" | "codex" | "human" {
  if (REVIEW_PROCESSES["codex-code-review"].trustedAuthors.includes(login.trim().toLowerCase())) return "codex";
  if (isTrustedReviewAuthor(login, process, extraAuthors)) return "claude-review";
  return "human";
}

type GhPullRequest = {
  merged_at: string | null;
  merge_commit_sha?: unknown;
  head?: unknown;
  additions?: unknown;
  deletions?: unknown;
  changed_files?: unknown;
};

type GhCommit = {
  sha: string;
  parents?: unknown[];
  author: { login: string } | null;
  commit: { author: { date: string }; committer?: { date: string } };
};

type GhSingleCommit = {
  stats?: { additions?: number; deletions?: number };
};

type GhReview = {
  user: { login: string } | null;
  state: string;
  submitted_at: string;
};

type GhComment = {
  user: { login: string; type?: string } | null;
  body: string;
  html_url?: string;
  created_at: string;
};

type GhIssueComment = GhComment;

export async function capturePrMerge(opts: {
  repo: string;
  prNumber: number;
  issueId?: string;
  token: string;
  appBotLogin?: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const { repo, prNumber, issueId, token, appBotLogin, fetchImpl = fetch } = opts;

  initMergeCaptureTable();

  const approvalTs = queryApprovalTs(`https://github.com/${repo}/pull/${prNumber}`);
  const [owner, repoName] = repo.split("/");
  const mapping = Object.values(getMappings()).find((m) => m.owner === owner && m.repo === repoName);
  const options = { process: resolveReviewProcess(mapping?.reviewProcess), extraAuthors: mapping?.trustedReviewAuthors ?? [] };
  const { process, extraAuthors } = options;

  const base = `https://api.github.com/repos/${repo}`;
  const headers = ghHeaders(token);

  const [prRes, commitsRes, reviewsRes, prCommentsRes, issueCommentsRes] = await Promise.all([
    fetchImpl(`${base}/pulls/${prNumber}`, { headers }),
    fetchImpl(`${base}/pulls/${prNumber}/commits?per_page=100`, { headers }),
    fetchImpl(`${base}/pulls/${prNumber}/reviews?per_page=100`, { headers }),
    fetchImpl(`${base}/pulls/${prNumber}/comments?per_page=100`, { headers }),
    fetchImpl(`${base}/issues/${prNumber}/comments?per_page=100`, { headers }),
  ]);

  if (!prRes.ok) {
    if (prRes.status === 404 || prRes.status === 410) throw new MergeGoneError(prRes.status);
    throw new Error(`PR fetch failed: HTTP ${prRes.status}`);
  }
  if (!commitsRes.ok) throw new Error(`commits fetch failed: HTTP ${commitsRes.status}`);
  if (!reviewsRes.ok) throw new Error(`reviews fetch failed: HTTP ${reviewsRes.status}`);
  if (!prCommentsRes.ok) throw new Error(`PR comments fetch failed: HTTP ${prCommentsRes.status}`);
  if (!issueCommentsRes.ok)
    throw new Error(`issue comments fetch failed: HTTP ${issueCommentsRes.status}`);

  const pr = (await prRes.json()) as GhPullRequest;
  const commits = (await commitsRes.json()) as GhCommit[];
  const reviews = (await reviewsRes.json()) as GhReview[];
  const prComments = (await prCommentsRes.json()) as GhComment[];
  const issueComments = (await issueCommentsRes.json()) as GhIssueComment[];

  const mergedAtMs = pr.merged_at ? new Date(pr.merged_at).getTime() : null;
  const mergedAt = mergedAtMs !== null && !isNaN(mergedAtMs) ? mergedAtMs : null;

  let commitsRunner = 0;
  let commitsBot = 0;
  let commitsHuman = 0;
  let postApprovalLines = 0;

  const postApprovalShas: string[] = [];

  for (const c of commits) {
    const login = c.author?.login ?? "";
    const commitDateStr = c.commit.committer?.date ?? c.commit.author.date;
    const commitTs = new Date(commitDateStr).getTime();

    if (approvalTs === null || commitTs <= approvalTs || (c.parents?.length ?? 0) >= 2) continue;

    postApprovalShas.push(c.sha);

    const bucket = login ? bucketCommit(login, appBotLogin) : "human";
    if (bucket === "runner") commitsRunner++;
    else if (bucket === "bot") commitsBot++;
    else commitsHuman++;
  }

  // Fetch per-commit stats from the single-commit endpoint; the list endpoint omits stats.
  for (const sha of postApprovalShas) {
    const res = await fetchImpl(`${base}/commits/${sha}`, { headers });
    if (res.ok) {
      const data = (await res.json()) as GhSingleCommit;
      postApprovalLines += (data.stats?.additions ?? 0) + (data.stats?.deletions ?? 0);
    }
  }

  const findings: Record<string, number> = { "claude-review": 0, codex: 0, human: 0 };

  for (const comment of prComments) {
    const login = comment.user?.login ?? "";
    if (appBotLogin && login === appBotLogin) continue;
    const commentTs = new Date(comment.created_at).getTime();
    if (approvalTs === null || commentTs <= approvalTs) continue;
    if (isTrustedReviewAuthor(login, process, extraAuthors) && process.classifyInline?.(comment.body) === "blocking") {
      findings[bucketFinding(login, process, extraAuthors)]!++;
    }
  }

  for (const comment of issueComments) {
    const login = comment.user?.login ?? "";
    if (appBotLogin && login === appBotLogin) continue;
    const commentTs = new Date(comment.created_at).getTime();
    if (approvalTs === null || commentTs <= approvalTs) continue;
    const classified = classifyReviewIssueComment(comment, options);
    if (classified && !classified.findingsUnavailable && (classified.verdict === "changes_requested" || classified.findings.some((f) => f.severity === "blocking"))) {
      findings[bucketFinding(login, process, extraAuthors)]!++;
    }
  }

  for (const review of reviews) {
    if (review.state !== "CHANGES_REQUESTED") continue;
    const login = review.user?.login ?? "";
    if (appBotLogin && login === appBotLogin) continue;
    const reviewTs = new Date(review.submitted_at).getTime();
    if (approvalTs === null || reviewTs <= approvalTs) continue;
    findings[bucketFinding(login, process, extraAuthors)]!++;
  }

  const externalFindings =
    (findings["claude-review"] ?? 0) + (findings["codex"] ?? 0) + (findings["human"] ?? 0);

  const reviewEscape =
    approvalTs !== null && (commitsHuman > 0 || externalFindings > 0) ? 1 : 0;

  const headSha = typeof pr.head === "object" && pr.head !== null && "sha" in pr.head
    ? pr.head.sha : undefined;

  getDb()
    .prepare(
      `INSERT INTO pr_merge_capture
         (repo, pr_number, issue_id, merged_at, approval_ts, commits_runner, commits_bot, commits_human,
          post_approval_lines, findings_json, review_escape, captured_at, capture_rule,
          merge_commit_sha, head_sha, additions, deletions, changed_files)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo, pr_number) DO UPDATE SET
         issue_id = excluded.issue_id,
         merged_at = excluded.merged_at,
         approval_ts = excluded.approval_ts,
         commits_runner = excluded.commits_runner,
         commits_bot = excluded.commits_bot,
         commits_human = excluded.commits_human,
         post_approval_lines = excluded.post_approval_lines,
         findings_json = excluded.findings_json,
         review_escape = excluded.review_escape,
         captured_at = excluded.captured_at,
         capture_rule = excluded.capture_rule,
         merge_commit_sha = excluded.merge_commit_sha,
         head_sha = excluded.head_sha,
         additions = excluded.additions,
         deletions = excluded.deletions,
         changed_files = excluded.changed_files`,
    )
    .run(
      repo,
      prNumber,
      issueId ?? null,
      mergedAt,
      approvalTs,
      commitsRunner,
      commitsBot,
      commitsHuman,
      postApprovalLines,
      JSON.stringify(findings),
      reviewEscape,
      Date.now(),
      CAPTURE_RULE,
      typeof pr.merge_commit_sha === "string" ? pr.merge_commit_sha : null,
      typeof headSha === "string" ? headSha : null,
      typeof pr.additions === "number" ? pr.additions : null,
      typeof pr.deletions === "number" ? pr.deletions : null,
      typeof pr.changed_files === "number" ? pr.changed_files : null,
    );
}
