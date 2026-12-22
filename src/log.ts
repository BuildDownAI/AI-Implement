import { linkPullRequest, recordLinkJob, type LinkSource, type TrackerKind } from "./pr-links.js";
import { sanitizeAttribution, type InvocationAttributionV1, type InvocationDetailsV1 } from "./pipeline/types.js";
import type { InvocationUsageRow } from "./agent-usage.js";
import { getDb } from "./dedup.js";
import { getMappings } from "./config.js";
import { markCommentGapfillRunTerminal, requeueGapfillAfterPushFailure } from "./comment-gapfill-queue.js";
import { isFailureRecord, type FailureRecord } from "./pipeline/failure-classification.js";
import { read as readAdmission, release as releaseAdmission } from "./dispatch-admission.js";
import { listParked } from "./dispatch-breaker.js";
import { REVIEW_FIX_EVIDENCE_RETENTION_MS } from "./review-fix-evidence.js";
import { cancelRunningSteps } from "./step-log.js";

const MAX_LOG_ENTRIES = 500;
/** A finished dispatch_log row is never pruned for this long, so its accounting record can be pulled. */
const FINISHED_JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Each job is kept for this long after its dispatch, so the Reports page's 30-day period is complete. */
const JOB_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type JobStatus =
  | "unknown"
  | "dispatched"
  | "running"
  | "completed"
  | "review_failed"
  | "failed"
  | "timed_out"
  | "dispatch-failed";

/** The statuses a job row ends in: its run is over, whatever the outcome. */
export const FINISHED_JOB_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>(["completed", "review_failed", "failed", "timed_out", "dispatch-failed"]);

export interface Job {
  id: number;
  issueId: string;
  issueIdentifier: string | null;
  issueTitle: string | null;
  teamKey: string | null;
  repo: string | null;
  dispatchedAt: number;
  dispatchId: string | null;
  admissionGeneration: number | null;
  dispatchNumber: number;
  issueState: string | null;
  runId: number | null;
  status: JobStatus;
  conclusion: string | null;
  prUrl: string | null;
  completedAt: number | null;
  notifiedAt: number | null;
  machineNonce: string | null;
  executionMode: string | null;
  machineId: string | null;
  runnerMode: string | null;
  sessionImage: string | null;
  phase: string;
  contract: string | null;
  trigger?: string | null;
  /** True when the dispatch was a grouping parent's own closing-work run (chain ends at
   *  self). Lets the monitors treat a clean exit with no PR as Case-B finalize instead of
   *  pr_not_found (AII-264 r5). */
  groupingParent: boolean;
  /** Durable approval mark set by stampJobApproved; survives any subsequent updateJobStatus
   *  call from the GHA monitor or watchdog that may overwrite conclusion with 'success'. */
  approved: boolean;
  /** Structured terminal failure reported by the runner callback, or null when the job
   *  hasn't failed (or failed before this field existed). */
  failure: FailureRecord | null;
  /** Stamped by `markJobFailureCommented` once the runner callback's own failure comment
   *  (`markPlanningFailed`/`markImplementationFailed`) has actually posted — this is the
   *  monitor's dedup key (BAC-27112 follow-up). Deliberately stamped only AFTER the provider
   *  call resolves `true`, not pre-claimed before it: an orchestrator process death between
   *  the write and the (awaited, network-bound) provider call is a real failure mode (the
   *  callback's token is one-time-use, so there is no retry), and pre-claiming would leave
   *  such a job with no ticket comment at all — silently worse than the narrow monitor-tick
   *  double-post window a pre-claim would have closed. This covers a coded unapproved run
   *  (REVIEW_UNAPPROVED/MAX_TURNS_EXHAUSTED) too: the callback still calls
   *  `markImplementationFailed` for those and stamps this field even though the job's exit
   *  code is 0 and its terminal status ends up "review_failed" rather than "failed" — so the
   *  monitor's own review_failed classification is suppressed the same way a real failure's
   *  would be, and the ticket doesn't get a second, less useful comment behind the callback's
   *  🟡 one. Distinct from `failure`, which is persisted for every phase (including
   *  gap-analysis, which the callback never comments for and so never stamps this field). */
  failureCommentedAt: number | null;
  /** Head the gap-fill pushed, stored only for a Restate-lifecycle row so the sweep re-submits it (AII-1596). */
  lateReviewHeadSha: string | null;
  /** Bounded safe projection of the latest persisted invocation record for this dispatch
   *  (`model_invocation_attribution`, AII-971); legacy dispatches read `null` with no inferred cost.
   *  Optional so undeclared `Job` literals keep compiling. */
  attribution?: InvocationAttributionV1 | null;
}

// Keep old name exported for backwards compat with admin.ts
export type LogEntry = Job;

export function initLogTable(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS dispatch_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      issue_id TEXT NOT NULL,
      issue_identifier TEXT,
      issue_title TEXT,
      team_key TEXT,
      repo TEXT,
      dispatched_at INTEGER NOT NULL,
      dispatch_number INTEGER NOT NULL DEFAULT 1,
      issue_state TEXT
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS stuck_attempts (
      issue_id TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_attempt_at INTEGER
    )
  `);
  // Kept so an older image still starts; rows it writes during a rollback move to late_review_pending at the next boot.
  db.exec(`
    CREATE TABLE IF NOT EXISTS attempt_review_pending (
      attempt_id TEXT PRIMARY KEY,
      dispatch_id TEXT NOT NULL,
      pr_url TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
  // AII-1362: one outbox for every LateExternalReview submit whose state is not in dispatch_log.
  db.exec(`
    CREATE TABLE IF NOT EXISTS late_review_pending (
      workflow_key TEXT PRIMARY KEY,
      dispatch_id TEXT NOT NULL,
      pr_url TEXT NOT NULL,
      head_sha TEXT,
      attempt_id TEXT,
      created_at INTEGER NOT NULL
    )
  `);
  // Every boot: move attempt_review_pending rows (the key matches lateExternalReviewWorkflowKey).
  db.transaction(() => {
    db.exec(`
      INSERT OR IGNORE INTO late_review_pending (workflow_key, dispatch_id, pr_url, head_sha, attempt_id, created_at)
      SELECT dispatch_id || '-' || attempt_id, dispatch_id, pr_url, NULL, attempt_id, created_at FROM attempt_review_pending
    `);
    db.exec("DELETE FROM attempt_review_pending");
  })();
  ensureLogColumns();
  ensureAccountingTriggers();
}

/** Nullable per-job accounting columns, saved on the row when the job runs (the mapping can change later). */
const ACCOUNTING_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["tracker_kind", "TEXT"],
  ["issue_url", "TEXT"],
  ["machine_cpu_kind", "TEXT"],
  ["machine_cpus", "INTEGER"],
  ["machine_memory_mb", "INTEGER"],
  ["compute_started_at", "INTEGER"],
  ["compute_stopped_at", "INTEGER"],
  ["changed_at", "INTEGER"],
];

const CHANGED_NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

/**
 * AII-1566: `changed_at` (epoch ms, set by SQLite) moves when a column a job accounting record shows is
 * written, or when an invocation row or runner report arrives; bookkeeping columns (`notified_at`,
 * `machine_nonce`, ...) do not move it. `changed_at` is deliberately absent from the `UPDATE OF` lists,
 * so these triggers never re-fire themselves. Pruning a finished row raises the one-row high-water mark
 * and drops the invocation and report rows the row owned.
 */
const DISPATCH_LOG_CHANGE_COLUMNS = [
  "status", "conclusion", "completed_at", "pr_url", "issue_identifier", "issue_title", "tracker_kind", "issue_url",
  "machine_cpu_kind", "machine_cpus", "machine_memory_mb", "compute_started_at", "compute_stopped_at",
];

function ensureAccountingTriggers(): void {
  const db = getDb();
  // Once: rows that existed before the column get their completion time. A later NULL stays NULL.
  db.exec("UPDATE dispatch_log SET changed_at = completed_at WHERE changed_at IS NULL AND completed_at IS NOT NULL");
  db.exec("UPDATE review_fix_attempts SET changed_at = completed_at WHERE changed_at IS NULL AND completed_at IS NOT NULL");
  // Dropped and recreated so a database that has the unguarded form gets the guarded one at boot. The WHEN
  // compares OLD and NEW per column: a write that stores the same values (a COALESCE that keeps its value, a
  // repeated status) must not move `changed_at`, or a polled job never settles.
  const when = DISPATCH_LOG_CHANGE_COLUMNS.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(" OR ");
  db.exec("DROP TRIGGER IF EXISTS trg_dispatch_log_changed_at");
  db.exec(`CREATE TRIGGER trg_dispatch_log_changed_at
    AFTER UPDATE OF ${DISPATCH_LOG_CHANGE_COLUMNS.join(", ")} ON dispatch_log
    WHEN ${when}
    BEGIN UPDATE dispatch_log SET changed_at = ${CHANGED_NOW} WHERE id = NEW.id; END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_invocation_attribution_changed_at
    AFTER INSERT ON model_invocation_attribution
    BEGIN
      UPDATE dispatch_log SET changed_at = ${CHANGED_NOW} WHERE dispatch_id = NEW.dispatch_id;
      UPDATE review_fix_attempts SET changed_at = ${CHANGED_NOW} WHERE dispatch_id = NEW.dispatch_id;
    END`);
  // A status upgrade is an UPDATE (insert stays the fast path for new rows), so it needs its own arm.
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_invocation_attribution_status_changed_at
    AFTER UPDATE OF status ON model_invocation_attribution
    WHEN OLD.status IS NOT NEW.status
    BEGIN
      UPDATE dispatch_log SET changed_at = ${CHANGED_NOW} WHERE dispatch_id = NEW.dispatch_id;
      UPDATE review_fix_attempts SET changed_at = ${CHANGED_NOW} WHERE dispatch_id = NEW.dispatch_id;
    END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_job_report_insert_changed_at
    AFTER INSERT ON dispatch_job_report
    BEGIN
      UPDATE dispatch_log SET changed_at = ${CHANGED_NOW} WHERE dispatch_id = NEW.dispatch_id;
      UPDATE review_fix_attempts SET changed_at = ${CHANGED_NOW} WHERE dispatch_id = NEW.dispatch_id;
    END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_job_report_update_changed_at
    AFTER UPDATE ON dispatch_job_report
    WHEN OLD.pushed_shas_json IS NOT NEW.pushed_shas_json OR OLD.invocations_complete <> NEW.invocations_complete
    BEGIN
      UPDATE dispatch_log SET changed_at = ${CHANGED_NOW} WHERE dispatch_id = NEW.dispatch_id;
      UPDATE review_fix_attempts SET changed_at = ${CHANGED_NOW} WHERE dispatch_id = NEW.dispatch_id;
    END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_dispatch_log_pruned
    AFTER DELETE ON dispatch_log
    WHEN OLD.completed_at IS NOT NULL
    BEGIN
      INSERT INTO job_accounting_pruned (id, changed_at, jid)
        VALUES (1, COALESCE(OLD.changed_at, OLD.completed_at), COALESCE(OLD.dispatch_id, 'log-' || OLD.id))
        ON CONFLICT (id) DO UPDATE SET changed_at = excluded.changed_at, jid = excluded.jid
        WHERE excluded.changed_at > job_accounting_pruned.changed_at
          OR (excluded.changed_at = job_accounting_pruned.changed_at AND excluded.jid > job_accounting_pruned.jid);
      DELETE FROM model_invocation_attribution WHERE dispatch_id = OLD.dispatch_id;
      DELETE FROM dispatch_job_report WHERE dispatch_id = OLD.dispatch_id;
    END`);
}

function ensureLogColumns(): void {
  const db = getDb();
  const info = db.prepare("PRAGMA table_info(dispatch_log)").all() as Array<{ name: string }>;
  const names = new Set(info.map((c) => c.name));
  if (!names.has("dispatch_number")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN dispatch_number INTEGER NOT NULL DEFAULT 1");
  }
  if (!names.has("issue_state")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN issue_state TEXT");
  }
  if (!names.has("run_id")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN run_id INTEGER");
  }
  if (!names.has("dispatch_id")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN dispatch_id TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS idx_dispatch_log_dispatch_id ON dispatch_log(dispatch_id)");
  }
  if (!names.has("admission_generation")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN admission_generation INTEGER");
  }
  if (!names.has("status")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN status TEXT NOT NULL DEFAULT 'unknown'");
  }
  if (!names.has("conclusion")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN conclusion TEXT");
  }
  if (!names.has("pr_url")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN pr_url TEXT");
  }
  if (!names.has("completed_at")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN completed_at INTEGER");
  }
  if (!names.has("notified_at")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN notified_at INTEGER");
  }
  if (!names.has("machine_nonce")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN machine_nonce TEXT");
  }
  if (!names.has("execution_mode")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN execution_mode TEXT DEFAULT 'github-actions'");
  }
  if (!names.has("machine_id")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN machine_id TEXT");
  }
  if (!names.has("runner_mode")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN runner_mode TEXT");
  }
  if (!names.has("session_image")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN session_image TEXT");
  }
  if (!names.has("phase")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN phase TEXT NOT NULL DEFAULT 'implementation'");
  }
  if (!names.has("contract")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN contract TEXT");
  }
  if (!names.has("trigger")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN trigger TEXT");
  }
  if (!names.has("grouping_parent")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN grouping_parent INTEGER NOT NULL DEFAULT 0");
  }
  if (!names.has("approved")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN approved INTEGER NOT NULL DEFAULT 0");
  }
  if (!names.has("failure_json")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN failure_json TEXT");
  }
  if (!names.has("callback_lifecycle_completed_at")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN callback_lifecycle_completed_at INTEGER");
  }
  if (!names.has("failure_commented_at")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN failure_commented_at INTEGER");
  }
  if (!names.has("late_review_head_sha")) {
    db.exec("ALTER TABLE dispatch_log ADD COLUMN late_review_head_sha TEXT");
  }
  for (const [column, type] of ACCOUNTING_COLUMNS) {
    if (!names.has(column)) db.exec(`ALTER TABLE dispatch_log ADD COLUMN ${column} ${type}`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_dispatch_log_run_id ON dispatch_log(run_id)");

  // Migrate legacy rows: jobs that were never actually tracked by the run
  // monitor should show 'unknown', not a misleading terminal status.
  // Exclude fly-machines jobs — they use machine_id, not run_id.
  // Only open rows are rewritten; closed rows (failed, completed, ...) keep
  // their status and conclusion.
  db.exec("UPDATE dispatch_log SET status = 'unknown' WHERE run_id IS NULL AND status IN ('dispatched', 'running') AND (execution_mode IS NULL OR execution_mode = 'github-actions')");

  // Fix data corruption: when multiple jobs share the same run_id, the
  // matching was wrong (findWorkflowRunId returned the same run for all).
  // Reset all but the earliest job per run_id back to unknown.
  db.exec(`
    UPDATE dispatch_log
    SET run_id = NULL, status = 'unknown', conclusion = NULL, completed_at = NULL
    WHERE run_id IS NOT NULL
      AND id NOT IN (
        SELECT MIN(id) FROM dispatch_log WHERE run_id IS NOT NULL GROUP BY run_id
      )
  `);
}

/** Newest dispatch_log row id for a dispatch id, if any. */
export function findLogIdByDispatchId(dispatchId: string): number | undefined {
  const row = getDb()
    .prepare("SELECT id FROM dispatch_log WHERE dispatch_id = ? ORDER BY id DESC LIMIT 1")
    .get(dispatchId) as { id: number } | undefined;
  return row?.id;
}

/** Idempotent on dispatchId: returns the existing row's id instead of inserting a duplicate. */
export function appendLogIfAbsent(entry: Parameters<typeof appendLog>[0] & { dispatchId: string }): number {
  return findLogIdByDispatchId(entry.dispatchId) ?? appendLog(entry);
}

/** The Fly guest a job was launched with. */
export interface MachineSize {
  cpuKind: string;
  cpus: number;
  memoryMb: number;
}

export function appendLog(entry: {
  issueId: string;
  issueIdentifier?: string;
  issueTitle?: string;
  teamKey?: string;
  repo?: string;
  issueState?: string;
  dispatchId?: string;
  /** Generation of the admission that owns this exact backend launch. */
  admissionGeneration?: number | null;
  dispatchNumber?: number;
  /** Original launch intent time when recovering a lost acceptance. */
  dispatchedAt?: number;
  machineNonce?: string;
  executionMode?: string;
  machineId?: string;
  runnerMode?: string;
  sessionImage?: string | null;
  phase?: string;
  /** Override the default 'dispatched' status (e.g. 'dispatch-failed'). */
  status?: JobStatus;
  /** Dispatch contract mode recorded for observability. */
  contract?: "legacy" | "envelope";
  /** Trigger source: 'comment' for orchestrator-mediated /ai-implement runs, null = orchestrator-initiated. */
  trigger?: string;
  /** True when this dispatch is a grouping parent's own closing-work run (AII-264 r5). */
  groupingParent?: boolean;
  /** Ticketing provider kind of the mapping at dispatch time. */
  trackerKind?: string | null;
  issueUrl?: string | null;
  /** Guest size actually requested from the backend; absent for GitHub Actions. */
  machineSize?: MachineSize | null;
  /** Epoch ms the compute started (Fly/local launch time). */
  computeStartedAt?: number | null;
}): number {
  const db = getDb();
  const dispatchNumber = entry.dispatchNumber ?? countPriorDispatches(entry.issueId, entry.phase ?? "implementation").count + 1;

  const result = db.prepare(
    "INSERT INTO dispatch_log (issue_id, issue_identifier, issue_title, team_key, repo, dispatched_at, dispatch_id, admission_generation, dispatch_number, issue_state, status, machine_nonce, execution_mode, machine_id, runner_mode, session_image, phase, contract, trigger, grouping_parent, tracker_kind, issue_url, machine_cpu_kind, machine_cpus, machine_memory_mb, compute_started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    entry.issueId,
    entry.issueIdentifier ?? null,
    entry.issueTitle ?? null,
    entry.teamKey ?? null,
    entry.repo ?? null,
    entry.dispatchedAt ?? Date.now(),
    entry.dispatchId ?? null,
    entry.admissionGeneration ?? null,
    dispatchNumber,
    entry.issueState ?? null,
    entry.status ?? "dispatched",
    entry.machineNonce ?? null,
    entry.executionMode ?? "github-actions",
    entry.machineId ?? null,
    entry.runnerMode ?? null,
    entry.sessionImage ?? null,
    entry.phase ?? "implementation",
    entry.contract ?? null,
    entry.trigger ?? null,
    entry.groupingParent ? 1 : 0,
    entry.trackerKind ?? null,
    entry.issueUrl ?? null,
    entry.machineSize?.cpuKind ?? null,
    entry.machineSize?.cpus ?? null,
    entry.machineSize?.memoryMb ?? null,
    entry.computeStartedAt ?? null,
  );

  // A row is deleted only when it is older than JOB_RETENTION_MS (30 days, by
  // dispatched_at), is not in the newest MAX_LOG_ENTRIES rows, and no guard keeps
  // it. The guards: an active machine nonce (token vending and callbacks depend on
  // that row for the run lifetime; invalidateNonce() makes it prunable when
  // terminal); a Restate review-fix pilot attempt correlated via dispatch_id that
  // is still unresolved (review_fix_attempts.completed_at IS NULL) or completed
  // within the last 7 days (AII-795) — a terminal attempt stays exempt while
  // reservation, result conflict, or execution identity is unresolved, matching
  // review-fix-evidence's retention guard; and a finished row (completed_at set)
  // whose last change (changed_at, else completed_at) is younger than 7 days, so
  // the control plane can pull its newest accounting record (AII-1564). Those
  // guards can hold the table above MAX_LOG_ENTRIES.
  const now = Date.now();
  db.prepare(
    `DELETE FROM dispatch_log
     WHERE machine_nonce IS NULL
       AND id NOT IN (SELECT id FROM dispatch_log ORDER BY dispatched_at DESC LIMIT ?)
       AND dispatched_at < ?
       AND NOT (completed_at IS NOT NULL AND COALESCE(changed_at, completed_at) >= ?)
       AND (
         dispatch_id IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM review_fix_attempts a
           WHERE a.dispatch_id = dispatch_log.dispatch_id
             AND (
               a.completed_at IS NULL OR a.completed_at >= ?
               OR a.result_conflict_at IS NOT NULL OR (a.github_run_id IS NULL AND a.execution_ref IS NULL)
               OR EXISTS (SELECT 1 FROM dispatch_admissions d
                          WHERE d.dispatch_id = a.dispatch_id AND d.released_at IS NULL)
             )
         )
       )`,
  ).run(MAX_LOG_ENTRIES, now - JOB_RETENTION_MS, now - FINISHED_JOB_RETENTION_MS, now - REVIEW_FIX_EVIDENCE_RETENTION_MS);

  return Number(result.lastInsertRowid);
}

/** Returns the set of run IDs already claimed by a job. */
export function getClaimedRunIds(): Set<number> {
  const rows = getDb()
    .prepare("SELECT DISTINCT run_id FROM dispatch_log WHERE run_id IS NOT NULL")
    .all() as Array<{ run_id: number }>;
  return new Set(rows.map((r) => r.run_id));
}

/**
 * Returns the merge verdict for a child PR based on the run record for the given issue identifier
 * and PR URL.
 *
 * - "in_flight": any implementation/gap-analysis row for the issue is dispatched or running — defer.
 * - "approved": the latest row matching BOTH issue_identifier AND pr_url is completed/runner_approved.
 * - "hold": no matching row, or the latest matching row lacks the approval mark.
 *
 * The in-flight check is intentionally issue-scoped (not PR-URL-scoped): any in-flight run for the
 * issue should defer the merge, because it might supersede the current row. The approval check is
 * PR-URL-scoped so that a stale approval from a prior run on the same issue does not carry over to
 * a new PR opened with the same title key (AII-460).
 *
 * Fail-closed by design: a row terminalized by the stuck watchdog, reaper, or machine sweep never
 * carries runner_approved and therefore never auto-merges.
 */
export function getRunRecordMergeVerdict(issueIdentifier: string, prUrl: string): "in_flight" | "approved" | "hold" {
  const inFlight = getDb()
    .prepare(
      "SELECT COUNT(*) as count FROM dispatch_log WHERE issue_identifier = ? AND phase IN ('implementation', 'gap-analysis') AND status IN ('dispatched', 'running')",
    )
    .get(issueIdentifier) as { count: number };
  if (inFlight.count > 0) return "in_flight";
  const latest = getDb()
    .prepare(
      "SELECT status, conclusion, approved FROM dispatch_log WHERE issue_identifier = ? AND pr_url = ? AND phase IN ('implementation', 'gap-analysis') ORDER BY id DESC LIMIT 1",
    )
    .get(issueIdentifier, prUrl) as { status: string; conclusion: string | null; approved: number } | undefined;
  if (!latest) return "hold";
  if (latest.status === "completed" && (latest.approved === 1 || latest.conclusion === "runner_approved")) return "approved";
  return "hold";
}

/** The PR's latest `implementation` / `gap-analysis` row, the one `getRunRecordMergeVerdict` reads. */
export function getLatestWorkRowForPr(prUrl: string): { id: number; dispatchId: string | null; inFlight: boolean } | null {
  const row = getDb()
    .prepare("SELECT id, dispatch_id, status FROM dispatch_log WHERE pr_url = ? AND phase IN ('implementation', 'gap-analysis') ORDER BY id DESC LIMIT 1")
    .get(prUrl) as { id: number; dispatch_id: string | null; status: string } | undefined;
  return row ? { id: row.id, dispatchId: row.dispatch_id, inFlight: row.status === "dispatched" || row.status === "running" } : null;
}

/**
 * Counts prior dispatches for an issue. When `phase` is given, only the
 * matching phase family is counted: planning dispatches number independently
 * from work dispatches (implementation + gap-analysis), so the routine
 * planning→implementation handoff is attempt #1, not a "re-dispatch #2".
 */
export function countPriorDispatches(issueId: string, phase?: string): { count: number; lastDispatchedAt: number | null } {
  const phaseClause =
    phase === undefined ? "" : phase === "planning" ? " AND phase = 'planning'" : " AND phase != 'planning'";
  const row = getDb()
    .prepare(`SELECT COUNT(*) as count, MAX(dispatched_at) as last_at FROM dispatch_log WHERE issue_id = ?${phaseClause}`)
    .get(issueId) as { count: number; last_at: number | null };
  return { count: row.count, lastDispatchedAt: row.last_at };
}

/** Gap-fill runs started on one PR since `sinceMs`. */
export function countGapfillDispatchesForPr(prUrl: string, sinceMs: number): number {
  const row = getDb()
    .prepare(
      "SELECT COUNT(*) as count FROM dispatch_log WHERE pr_url = ? AND phase = 'gap-analysis' AND dispatched_at >= ?",
    )
    .get(prUrl, sinceMs) as { count: number };
  return row.count;
}

export function updateJobRunId(jobId: number, runId: number): void {
  getDb()
    .prepare("UPDATE dispatch_log SET run_id = ?, status = 'running' WHERE id = ?")
    .run(runId, jobId);
}

/** Best-effort heuristic binding. An authenticated callback may have won the race already. */
export function attachJobRunIdIfMissing(jobId: number, runId: number): boolean {
  const result = getDb()
    .prepare("UPDATE dispatch_log SET run_id = ?, status = 'running' WHERE id = ? AND run_id IS NULL AND status IN ('dispatched', 'running')")
    .run(runId, jobId);
  return result.changes > 0;
}

/**
 * Authoritatively binds the run reported by a job's authenticated progress token.
 * Any sibling in the same repository holding that run was matched heuristically
 * and is reopened so it can discover its own run. Repository scoping prevents a
 * runner token from mutating another repository's jobs. A terminal target is
 * preserved only when it already owns this exact run, which makes late progress
 * retries harmless.
 */
export function claimJobRunId(jobId: number, runId: number): number {
  const db = getDb();
  return db.transaction(() => {
    const target = db
      .prepare("SELECT repo FROM dispatch_log WHERE id = ?")
      .get(jobId) as { repo: string | null } | undefined;

    const released = db
      .prepare(
        `UPDATE dispatch_log
         SET run_id = NULL,
             status = 'dispatched',
             conclusion = NULL,
             completed_at = NULL,
             notified_at = NULL
         WHERE run_id = ?
           AND id != ?
           AND repo = ?`,
      )
      .run(runId, jobId, target?.repo ?? null);

    db.prepare(
      `UPDATE dispatch_log
       SET status = CASE
             WHEN run_id = ? AND status IN ('completed', 'review_failed', 'failed', 'timed_out', 'dispatch-failed')
               THEN status
             ELSE 'running'
           END,
           conclusion = CASE
             WHEN run_id = ? AND status IN ('completed', 'review_failed', 'failed', 'timed_out', 'dispatch-failed')
               THEN conclusion
             ELSE NULL
           END,
           completed_at = CASE
             WHEN run_id = ? AND status IN ('completed', 'review_failed', 'failed', 'timed_out', 'dispatch-failed')
               THEN completed_at
             ELSE NULL
           END,
           notified_at = CASE
             WHEN run_id = ? AND status IN ('completed', 'review_failed', 'failed', 'timed_out', 'dispatch-failed')
               THEN notified_at
             ELSE NULL
           END,
           run_id = ?
       WHERE id = ?`,
    )
      .run(runId, runId, runId, runId, runId, jobId);

    return released.changes;
  })();
}

export function updateJobStatus(
  jobId: number,
  status: JobStatus,
  conclusion?: string | null,
  prUrl?: string | null,
  opts?: {
    /** The caller observed the exact backend execution in a terminal state. A
     * callback, timeout, or cancellation request must leave this unset. */
    backendTerminated?: boolean;
    /** Set by a caller that reached this terminal status through a best-effort stop/
     *  destroy that may itself have failed silently (the reaper's machine sweeps,
     *  stuck-watchdog's remediation paths) — i.e. "terminal status string" without
     *  "verified backend termination". Skips the admission-release hook below so the
     *  reservation stays held for `dispatch-admission.ts`'s stale-reservation sweep to
     *  resolve later, instead of releasing a slot whose backend might still be running. */
    skipAdmissionRelease?: boolean;
  },
): void {
  const isTerminal = FINISHED_JOB_STATUSES.has(status);
  // AII-277: a comment-triggered (gap-fill) run reaching a terminal state must
  // terminalize its queue row, or hasPendingConflictResolution stays true
  // forever and conflict-recovery attempt 2 is unreachable (observed livelock).
  if (isTerminal) {
    const job = getDb().prepare("SELECT repo, trigger, pr_url, dispatch_id, admission_generation, execution_mode, failure_json FROM dispatch_log WHERE id = ?").get(jobId) as
      | { failure_json: string | null; repo: string; trigger: string | null; pr_url: string | null; dispatch_id: string | null; admission_generation: number | null; execution_mode: string | null } | undefined;
    const prUrlForRow = prUrl ?? job?.pr_url ?? null;
    const m = prUrlForRow ? /\/pull\/(\d+)$/.exec(prUrlForRow) : null;
    if (job?.trigger === "comment" && m) {
      const outcome = status === "completed" ? "completed" : "failed";
      // AII-922: retry once when the run died at push (transient or auth failure; a
      // conflict has its own rail). Must run before the row leaves 'dispatched'.
      const pushFailure = outcome === "failed" ? parseFailureJson(job.failure_json) : null;
      if (pushFailure && pushFailure.stage === "push" && (pushFailure.category === "transient" || pushFailure.category === "auth")
        && requeueGapfillAfterPushFailure(job.repo, Number(m[1]))) {
        console.log(`[gapfill] push failure (${pushFailure.code}) on ${job.repo}#${m[1]}; re-enqueued once`);
      }
      const n = markCommentGapfillRunTerminal(job.repo, Number(m[1]), outcome);
      if (n > 0) console.log(`[gapfill] terminalized ${n} queue row(s) for ${job.repo}#${m[1]} -> ${outcome}`);
    }
    // A terminal business status does not prove that the backend has exited: callbacks
    // and watchdogs can write it from inside a live run. Only an exact backend monitor
    // observation may opt in to immediate release. Other rows are reconciled against
    // the backend on the next poll, with owner and generation fences.
    if (job?.dispatch_id && job.admission_generation !== null && opts?.backendTerminated && !opts.skipAdmissionRelease) {
      const current = readAdmission(job.dispatch_id);
      if (current?.lifecycleOwner.kind === "legacy" && current.backend === job.execution_mode) {
        releaseAdmission(job.dispatch_id, current.lifecycleOwner, job.admission_generation, "finalized");
      }
    }
  }
  // COALESCE keeps a pr_url recorded earlier (e.g. by the runner callback) when the
  // caller has none — the GHA monitor often can't resolve a PR for dispatch runs and
  // must not wipe the link on completion.
  // CASE preserves benign-terminal conclusions written by the runner callback (e.g.,
  // "operator_cancelled") so a subsequent monitor update cannot overwrite them with a
  // coarser execution-layer conclusion (e.g., "failure").
  getDb()
    .prepare(
      `UPDATE dispatch_log
       SET status = ?,
           conclusion = CASE WHEN conclusion IN ('operator_cancelled', 'runner_approved', 'external_review_pending') THEN conclusion ELSE ? END,
           pr_url = COALESCE(?, pr_url), completed_at = ?,
           machine_nonce = CASE WHEN ? = 1 THEN NULL ELSE machine_nonce END
       WHERE id = ?`,
    )
    .run(
      status,
      conclusion ?? null,
      prUrl ?? null,
      isTerminal ? Date.now() : null,
      isTerminal ? 1 : 0,
      jobId,
    );
  if (status === "timed_out" || conclusion === "ended_without_callback" || conclusion === "workflow_cancelled") {
    cancelRunningSteps(jobId);
  }
  if (prUrl) linkJobPullRequest(jobId, prUrl);
}

/**
 * Closes a kg-refresh gate row as `completed` / `awaiting_decision`, but only while it is still a fresh `running` row
 * (AII-1493). A resumed run that took the row back (`reopenHeldJob` stamps it) or closed it is never overwritten, so a
 * gate run that was parked here while a decision was made cannot leave the badge behind. Returns whether the row changed.
 */
export function markJobAwaitingDecision(jobId: number): boolean {
  return getDb()
    .prepare(
      `UPDATE dispatch_log
       SET status = 'completed', conclusion = 'awaiting_decision', completed_at = ?
       WHERE id = ? AND status = 'running' AND conclusion IS NULL`,
    )
    .run(Date.now(), jobId).changes > 0;
}

/** The conclusion a resumed kg-refresh run stamps on its `running` row when it takes it back from the decision gate. */
export const KG_RESUMED_CONCLUSION = "resumed";

/**
 * A resumed kg-refresh run takes its row back from the decision gate (AII-1493), so a killed run never leaves the
 * "awaiting decision" badge and a late gate write cannot land after the decision. A `completed` / `awaiting_decision` row
 * becomes `running`; a `running` row with no conclusion (the gate run was killed before its write) is only stamped.
 * A plain conditional write with none of `updateJobStatus`'s terminal side effects. Returns whether the row changed.
 */
export function reopenHeldJob(jobId: number): boolean {
  return getDb()
    .prepare(
      `UPDATE dispatch_log
       SET status = 'running', conclusion = ?, completed_at = NULL
       WHERE id = ? AND ((status = 'completed' AND conclusion = 'awaiting_decision') OR (status = 'running' AND conclusion IS NULL))`,
    )
    .run(KG_RESUMED_CONCLUSION, jobId).changes > 0;
}

/**
 * Durably stamps the run row as runner-approved. Sets both `approved = 1` and
 * `conclusion = 'runner_approved'` in a single SQL statement so no partial-stamp
 * window exists. Unlike updateJobStatus, subsequent monitor or watchdog writes
 * cannot clear `approved` — the column is only written here.
 */
export function stampJobApproved(jobId: number, prUrl: string): void {
  getDb()
    .prepare(
      `UPDATE dispatch_log
       SET status = 'completed',
           conclusion = 'runner_approved',
           approved = 1,
           pr_url = COALESCE(?, pr_url),
           completed_at = COALESCE(completed_at, ?),
           machine_nonce = NULL
       WHERE id = ?`,
    )
    .run(prUrl, Date.now(), jobId);
  if (prUrl) linkJobPullRequest(jobId, prUrl);
}

/** Stores the head a Restate-lifecycle gap-fill pushed, for the late-review sweep to re-submit (AII-1596). */
export function setLateReviewHeadSha(rowId: number, headSha: string): void {
  getDb().prepare("UPDATE dispatch_log SET late_review_head_sha = ? WHERE id = ?").run(headSha, rowId);
}

/**
 * Writes how a LateExternalReview ended to the gap-fill row it was submitted for (AII-1524):
 * `conclusion = late_review_<ending>`, and `approved = 1` only for `approved`. Guarded on the row
 * still being `external_review_pending` and unapproved, so it never replaces a later mark
 * (including the `runner_approved` the workflow's own stamp wrote). Returns whether a row changed.
 */
export function recordLateReviewEnding(rowId: number, ending: string): boolean {
  return getDb()
    .prepare(
      `UPDATE dispatch_log SET conclusion = ?, approved = ?
       WHERE id = ? AND conclusion = 'external_review_pending' AND approved = 0`,
    )
    .run(`late_review_${ending}`, ending === "approved" ? 1 : 0, rowId).changes > 0;
}

/**
 * Finalizes planning jobs left in 'unknown' (the boot-time reset for GHA jobs whose
 * run was never attached — e.g. the orchestrator restarted mid-run). Called when the
 * same issue's IMPLEMENTATION phase dispatches: implementation only follows plan
 * approval, so any still-'unknown' planning row demonstrably finished. Jobs the
 * monitor still tracks ('dispatched'/'running') are left alone — the monitor will
 * record their real outcome. Returns the number of rows finalized.
 */
export function completeOrphanedPlanningJobs(issueId: string): number {
  const result = getDb()
    .prepare(
      "UPDATE dispatch_log SET status = 'completed', conclusion = COALESCE(conclusion, 'inferred_from_plan_approval'), completed_at = COALESCE(completed_at, ?) WHERE issue_id = ? AND phase = 'planning' AND status = 'unknown'",
    )
    .run(Date.now(), issueId);
  return result.changes;
}

export function markJobNotified(jobId: number): void {
  getDb()
    .prepare("UPDATE dispatch_log SET notified_at = ? WHERE id = ?")
    .run(Date.now(), jobId);
}

/**
 * Marks any unnotified terminal jobs for the given issue as notified, EXCEPT
 * the one identified by `excludeJobId`. Called when a new dispatch happens so
 * we don't keep notifying about stale earlier attempts.
 * Returns the number of jobs marked.
 */
export function suppressStaleNotifications(issueId: string, excludeJobId: number): number {
  const result = getDb()
    .prepare(
      "UPDATE dispatch_log SET notified_at = ? WHERE issue_id = ? AND id != ? AND status IN ('completed', 'review_failed', 'failed', 'timed_out') AND notified_at IS NULL",
    )
    .run(Date.now(), issueId, excludeJobId);
  return result.changes;
}

/** Returns all jobs that are in a non-terminal state and have not yet been notified. */
export function getInFlightJobs(): Job[] {
  return mapRows(
    getDb()
      .prepare(
        "SELECT * FROM dispatch_log WHERE status IN ('dispatched', 'running') ORDER BY dispatched_at ASC",
      )
      .all() as RawRow[],
  );
}

/**
 * Gap-fill rows still waiting on their late external review: completed with the pending
 * conclusion, no approval mark, a PR, and finished at or after `sinceMs` (AII-1304).
 */
export function getGapFillRowsAwaitingLateReview(sinceMs: number): Job[] {
  return mapRows(
    getDb()
      .prepare(
        "SELECT * FROM dispatch_log WHERE phase = 'gap-analysis' AND status = 'completed' AND conclusion = 'external_review_pending' AND approved = 0 AND pr_url IS NOT NULL AND dispatch_id IS NOT NULL AND completed_at >= ? ORDER BY completed_at ASC",
      )
      .all(sinceMs) as RawRow[],
  );
}

export interface PendingLateReview {
  workflowKey: string;
  dispatchId: string;
  prUrl: string;
  headSha: string | null;
  attemptId: string | null;
}

/**
 * Records a LateExternalReview submit that still needs to settle (AII-1362). Idempotent per workflow key; a repeat only fills a head the existing row lacks, never replaces one.
 * The caller computes `workflowKey` with `lateExternalReviewWorkflowKey` (importing it here would be circular).
 */
export function recordPendingLateReview(
  input: { workflowKey: string; dispatchId: string; prUrl: string; headSha?: string; attemptId?: string },
  now = Date.now(),
): void {
  getDb()
    .prepare(
      "INSERT INTO late_review_pending (workflow_key, dispatch_id, pr_url, head_sha, attempt_id, created_at) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(workflow_key) DO UPDATE SET head_sha = excluded.head_sha WHERE late_review_pending.head_sha IS NULL AND excluded.head_sha IS NOT NULL",
    )
    .run(input.workflowKey, input.dispatchId, input.prUrl, input.headSha ?? null, input.attemptId ?? null, now);
}

/** Pending late reviews recorded at or after `sinceMs`, oldest first. */
export function getPendingLateReviews(sinceMs: number): PendingLateReview[] {
  // A record older than the window is never retried again; drop it rather than keep dead data.
  const expired = getDb().prepare("DELETE FROM late_review_pending WHERE created_at < ?").run(sinceMs).changes;
  if (expired > 0) console.log(`[late-review] Dropped ${expired} expired pending late review(s)`);
  const rows = getDb()
    .prepare("SELECT workflow_key, dispatch_id, pr_url, head_sha, attempt_id FROM late_review_pending WHERE created_at >= ? ORDER BY created_at ASC")
    .all(sinceMs) as Array<{ workflow_key: string; dispatch_id: string; pr_url: string; head_sha: string | null; attempt_id: string | null }>;
  return rows.map((r) => ({ workflowKey: r.workflow_key, dispatchId: r.dispatch_id, prUrl: r.pr_url, headSha: r.head_sha, attemptId: r.attempt_id }));
}

export function clearPendingLateReview(workflowKey: string): void {
  getDb().prepare("DELETE FROM late_review_pending WHERE workflow_key = ?").run(workflowKey);
}

export function getInFlightIssueIds(): Set<string> {
  const rows = getDb()
    .prepare(
      "SELECT DISTINCT issue_id FROM dispatch_log WHERE status IN ('dispatched', 'running')",
    )
    .all() as Array<{ issue_id: string }>;
  return new Set(rows.map((row) => row.issue_id));
}

/** Returns jobs that reached a terminal state but haven't been notified yet. */
export function getUnnotifiedTerminalJobs(): Job[] {
  return mapRows(
    getDb()
      .prepare(
        "SELECT * FROM dispatch_log WHERE status IN ('completed', 'review_failed', 'failed', 'timed_out') AND notified_at IS NULL ORDER BY completed_at ASC",
      )
      .all() as RawRow[],
  );
}

export function listLog(opts: { since?: number; until?: number; limit?: number } = {}): Job[] {
  const { since, until } = opts;
  // A time-filtered call returns every matching row (LIMIT -1 is SQLite's "no
  // limit"), so a range query isn't silently truncated. Without a filter the
  // default stays the newest 100 rows.
  const limit = opts.limit ?? (since !== undefined || until !== undefined ? -1 : 100);
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (since !== undefined) { conditions.push("dispatched_at >= ?"); params.push(since); }
  if (until !== undefined) { conditions.push("dispatched_at <= ?"); params.push(until); }
  const where = conditions.length ? " WHERE " + conditions.join(" AND ") : "";
  params.push(limit);
  const jobs = mapRows(
    getDb()
      .prepare("SELECT * FROM dispatch_log" + where + " ORDER BY dispatched_at DESC LIMIT ?")
      .all(...params) as RawRow[],
  );
  // List responses drop the (potentially 8 KB-per-side) evidence tails — a
  // single job read (getJobByDispatchId, etc.) keeps the full record.
  return jobs.map((job) => (job.failure ? { ...job, failure: stripEvidenceTails(job.failure) } : job));
}

function stripEvidenceTails(failure: FailureRecord): FailureRecord {
  const { llmSubtype, llmIsError, llmOutcome, captureError } = failure.evidence;
  // Always true here, regardless of the original value: the tails themselves are
  // dropped below, so a list row must never read as if it held the full evidence.
  return { ...failure, evidence: { truncated: true, llmSubtype, llmIsError, llmOutcome, captureError } };
}

export function getJobByDispatchId(dispatchId: string): Job | null {
  const row = getDb()
    .prepare(
      "SELECT * FROM dispatch_log WHERE dispatch_id = ? ORDER BY dispatched_at DESC, id DESC LIMIT 1",
    )
    .get(dispatchId) as RawRow | undefined;
  if (!row) return null;
  return mapRows([row])[0];
}

/** Best-effort link write shared by result setters and authenticated step reports. */
export function linkJobPullRequest(jobId: number, url: string, source: LinkSource = "result"): void {
  const match = /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/([1-9]\d*)$/.exec(url);
  if (!match) return;
  try {
    const job = getDb().prepare(`SELECT issue_id, issue_identifier, issue_title, issue_url,
      team_key, tracker_kind, grouping_parent, dispatched_at FROM dispatch_log WHERE id = ?`).get(jobId) as {
      issue_id: string; issue_identifier: string | null; issue_title: string | null;
      issue_url: string | null; team_key: string | null; tracker_kind: TrackerKind | null;
      grouping_parent: number; dispatched_at: number;
    } | undefined;
    if (!job?.team_key) return;
    const mapping = getMappings()[job.team_key];
    if (!mapping) return;
    const link = linkPullRequest({
      repository: `${match[1]}/${match[2]}`, number: Number(match[3]), url,
      source, role: "implementation",
      issue: {
        trackerKind: job.tracker_kind ?? mapping.ticketingConfig.kind,
        mappingKey: job.team_key, trackerIssueId: job.issue_id,
        identifier: job.issue_identifier, title: job.issue_title, url: job.issue_url,
      },
    });
    if (link.issue.trackerIssueId === job.issue_id &&
        link.issue.trackerKind === (job.tracker_kind ?? mapping.ticketingConfig.kind)) {
      recordLinkJob(link, job.grouping_parent === 1, job.dispatched_at, jobId);
    }
  } catch (err) {
    console.error(`[log] Failed to link pull request for job ${jobId}:`, err);
  }
}

export function updateJobPrUrl(jobId: number, prUrl: string): void {
  getDb()
    .prepare("UPDATE dispatch_log SET pr_url = ? WHERE id = ?")
    .run(prUrl, jobId);
  if (prUrl) linkJobPullRequest(jobId, prUrl);
}

/**
 * Returns the most recent dispatch log entry for a given PR.
 * Used to recover issue metadata for orchestrator-mediated comment gap-fills.
 */
export function getLatestDispatchForPr(owner: string, repo: string, prNumber: number): Job | null {
  const fullRepo = `${owner}/${repo}`;
  const prUrl = `https://github.com/${owner}/${repo}/pull/${prNumber}`;
  const row = getDb()
    .prepare(
      "SELECT * FROM dispatch_log WHERE repo = ? AND pr_url = ? ORDER BY dispatched_at DESC LIMIT 1",
    )
    .get(fullRepo, prUrl) as RawRow | undefined;
  if (!row) return null;
  return mapRows([row])[0];
}

/**
 * Returns the newest recorded PR URL for an issue, across all repos and phases, skipping
 * any newer dispatch_log row that has no pr_url (e.g. a later run that failed before
 * opening a PR). AII-752: the poll loop uses this to detect an issue that already has a
 * PR before dispatching a fresh implementation that would force-overwrite it.
 */
export function getLatestPrUrlForIssue(issueId: string): string | null {
  const row = getDb()
    .prepare(
      "SELECT pr_url FROM dispatch_log WHERE issue_id = ? AND pr_url IS NOT NULL ORDER BY dispatched_at DESC, id DESC LIMIT 1",
    )
    .get(issueId) as { pr_url: string } | undefined;
  return row?.pr_url ?? null;
}

/**
 * True when the issue has a planning row newer than the row `getLatestPrUrlForIssue` selects.
 * A reopened issue that was planned again carries this signal even when its newest PR is
 * already merged, so the poll guard can tell a restarted issue from one awaiting
 * reconciliation. Same order as the PR reader: dispatched_at, then id.
 */
export function hasPlanningRowNewerThanLatestPr(issueId: string): boolean {
  const row = getDb()
    .prepare(
      `WITH latest_pr AS (
         SELECT dispatched_at, id FROM dispatch_log
         WHERE issue_id = ? AND pr_url IS NOT NULL
         ORDER BY dispatched_at DESC, id DESC LIMIT 1
       )
       SELECT EXISTS (
         SELECT 1 FROM dispatch_log AS planning, latest_pr
         WHERE planning.issue_id = ?
           AND planning.phase = 'planning'
           AND (planning.dispatched_at > latest_pr.dispatched_at
             OR (planning.dispatched_at = latest_pr.dispatched_at AND planning.id > latest_pr.id))
       ) AS found`,
    )
    .get(issueId, issueId) as { found: number } | undefined;
  return row?.found === 1;
}

/** Newest non-null mapping key recorded for an issue; placement fallback for legacy dedup rows. */
export function getLatestTeamKeyForIssue(issueId: string): string | null {
  const row = getDb()
    .prepare("SELECT team_key FROM dispatch_log WHERE issue_id = ? AND team_key IS NOT NULL ORDER BY id DESC LIMIT 1")
    .get(issueId) as { team_key: string } | undefined;
  return row?.team_key ?? null;
}

/** Latest dispatch for an issue in a repo, matched case-insensitively on the tracker
 *  identifier. Recovery path for PRs the orchestrator opened WITHOUT a dispatch —
 *  a grouping roll-up PR encodes its feature-node parent's key in the head branch,
 *  and that parent's own past dispatches carry the tracker identity the comment
 *  gap-fill rail needs. */
export function getLatestDispatchForIssueIdentifier(owner: string, repo: string, identifier: string): Job | null {
  const row = getDb()
    .prepare(
      "SELECT * FROM dispatch_log WHERE repo = ? AND issue_identifier = ? COLLATE NOCASE ORDER BY dispatched_at DESC LIMIT 1",
    )
    .get(`${owner}/${repo}`, identifier) as RawRow | undefined;
  if (!row) return null;
  return mapRows([row])[0];
}

/** Resolve a tracker issue ID from the newest dispatch across all repositories. */
export function getLatestIssueIdForIdentifier(identifier: string): string | null {
  const row = getDb()
    .prepare(
      "SELECT issue_id FROM dispatch_log WHERE issue_identifier = ? COLLATE NOCASE ORDER BY dispatched_at DESC, id DESC LIMIT 1",
    )
    .get(identifier) as { issue_id: string } | undefined;
  return row?.issue_id ?? null;
}

/**
 * Returns the identifier, title, and repo for a parked issue, or null fields when
 * no record exists. dispatch_log is pruned, so the lookup falls back: newest row
 * for the issue+phase, newest row for the issue in any phase, then the dispatched
 * table (repo mapped from its team_key when a mapping exists).
 */
export function getIssueEnrichment(
  issueId: string,
  phase: string,
): { issueIdentifier: string | null; issueTitle: string | null; repo: string | null } {
  type LogRow = { issue_identifier: string | null; issue_title: string | null; repo: string | null };
  const db = getDb();
  const select = `SELECT issue_identifier, issue_title, repo FROM dispatch_log`;
  const row =
    (db.prepare(`${select} WHERE issue_id = ? AND phase = ? ORDER BY id DESC LIMIT 1`).get(issueId, phase) as
      | LogRow
      | undefined) ??
    (db.prepare(`${select} WHERE issue_id = ? ORDER BY id DESC LIMIT 1`).get(issueId) as LogRow | undefined);
  if (row?.issue_identifier) {
    return {
      issueIdentifier: row.issue_identifier,
      issueTitle: row.issue_title ?? null,
      repo: row.repo ?? null,
    };
  }

  const dispatched = db
    .prepare("SELECT issue_identifier, issue_title, team_key FROM dispatched WHERE issue_id = ?")
    .get(issueId) as
    | { issue_identifier: string | null; issue_title: string | null; team_key: string | null }
    | undefined;
  if (dispatched?.issue_identifier) {
    let repo: string | null = null;
    if (dispatched.team_key) {
      try {
        const m = getMappings()[dispatched.team_key];
        if (m) repo = `${m.owner}/${m.repo}`;
      } catch {
        // mappings table unavailable: leave the repo unknown
      }
    }
    return {
      issueIdentifier: dispatched.issue_identifier,
      issueTitle: dispatched.issue_title ?? null,
      repo: repo ?? row?.repo ?? null,
    };
  }

  return {
    issueIdentifier: null,
    issueTitle: row?.issue_title ?? null,
    repo: row?.repo ?? null,
  };
}

/** One parked issue as the admin page and `list_parked_issues` show it. */
export interface ParkedIssue {
  issueId: string;
  /** The breaker's recorded identifier, else the enrichment fallback; null when neither knows it. */
  identifier: string | null;
  title: string | null;
  /** The mapping key the breaker row recorded; null for a park written without one. */
  teamKey: string | null;
  repo: string | null;
  phase: string;
  failures: number;
  lastConclusion: string | null;
  lastFailureAt: number | null;
  parkedAt: number;
}

/**
 * Every currently-parked issue, newest park first, enriched with the identifier, title and
 * repo `getIssueEnrichment` can find. The admin page and the `list_parked_issues` tool both
 * read this one list, so they cannot disagree.
 *
 * `teamKey` filters on the breaker row's recorded project, never the dispatch log's team
 * key: a park written before its first dispatch has no log row at all, and a row with no
 * recorded project appears only in the unfiltered list.
 */
export function listParkedIssues(teamKey?: string): ParkedIssue[] {
  return listParked()
    .filter((row) => teamKey === undefined || row.project === teamKey)
    .map((row) => {
      const enrichment = getIssueEnrichment(row.issueId, row.phase);
      return {
        issueId: row.issueId,
        identifier: row.identifier ?? enrichment.issueIdentifier,
        title: enrichment.issueTitle,
        teamKey: row.project,
        repo: enrichment.repo,
        phase: row.phase,
        failures: row.failures,
        lastConclusion: row.lastConclusion,
        lastFailureAt: row.lastFailureAt,
        parkedAt: row.parkedAt,
      };
    });
}

/**
 * Returns GitHub Actions run URLs for the most recent failed/timed-out jobs for
 * an issue+phase. Fly Machines and local-Docker jobs are excluded (no stable URL).
 * Used by the dispatch-breaker trip comment.
 */
export function getRecentFailedRunUrls(issueId: string, phase: string, limit = 3): string[] {
  const rows = getDb()
    .prepare(
      `SELECT repo, run_id FROM dispatch_log
       WHERE issue_id = ? AND phase = ?
         AND status IN ('failed', 'timed_out')
         AND execution_mode = 'github-actions'
         AND run_id IS NOT NULL AND repo IS NOT NULL
       ORDER BY dispatched_at DESC LIMIT ?`,
    )
    .all(issueId, phase, limit) as Array<{ repo: string; run_id: number }>;
  return rows.map((r) => `https://github.com/${r.repo}/actions/runs/${r.run_id}`);
}

interface RawRow {
  id: number;
  issue_id: string;
  issue_identifier: string | null;
  issue_title: string | null;
  team_key: string | null;
  repo: string | null;
  dispatched_at: number;
  dispatch_id: string | null;
  admission_generation: number | null;
  dispatch_number: number;
  issue_state: string | null;
  run_id: number | null;
  status: string | null;
  conclusion: string | null;
  pr_url: string | null;
  completed_at: number | null;
  notified_at: number | null;
  machine_nonce: string | null;
  execution_mode: string | null;
  machine_id: string | null;
  runner_mode: string | null;
  session_image: string | null;
  phase: string | null;
  contract: string | null;
  trigger: string | null;
  grouping_parent: number | null;
  approved: number | null;
  failure_json: string | null;
  failure_commented_at: number | null;
  late_review_head_sha: string | null;
}

function mapRows(rows: RawRow[]): Job[] {
  const attributions = readAttributionsByDispatch(rows.map((r) => r.dispatch_id));
  return rows.map((row) => ({
    id: row.id,
    issueId: row.issue_id,
    issueIdentifier: row.issue_identifier,
    issueTitle: row.issue_title,
    teamKey: row.team_key,
    repo: row.repo,
    dispatchedAt: row.dispatched_at,
    dispatchId: row.dispatch_id ?? null,
    admissionGeneration: row.admission_generation ?? null,
    dispatchNumber: row.dispatch_number ?? 1,
    issueState: row.issue_state ?? null,
    runId: row.run_id ?? null,
    status: (row.status as JobStatus) || "unknown",
    conclusion: row.conclusion ?? null,
    prUrl: row.pr_url ?? null,
    completedAt: row.completed_at ?? null,
    notifiedAt: row.notified_at ?? null,
    machineNonce: row.machine_nonce ?? null,
    executionMode: row.execution_mode ?? "github-actions",
    machineId: row.machine_id ?? null,
    runnerMode: row.runner_mode ?? null,
    sessionImage: (row.session_image as string | null) ?? null,
    phase: row.phase ?? "implementation",
    contract: row.contract ?? null,
    trigger: row.trigger ?? null,
    groupingParent: row.grouping_parent === 1,
    approved: row.approved === 1,
    failure: parseFailureJson(row.failure_json),
    failureCommentedAt: row.failure_commented_at ?? null,
    lateReviewHeadSha: row.late_review_head_sha ?? null,
    attribution: (row.dispatch_id && attributions.get(row.dispatch_id)) || null,
  }));
}

interface AttributionRow {
  invocation_id: string;
  dispatch_id: string;
  stage: string;
  profile_id: string;
  agent: string;
  provider: string;
  model: string;
  auth_mode: string;
  snapshot_id: string | null;
  usage_json: string;
}

const attributionReadWarned = new Set<string>();

/** A failed attribution read degrades to "no attribution". Warns once per process per error class, by
 *  class name only (never message or values). A missing table (pre-migration database) stays silent. */
function warnAttributionReadFailure(err: unknown): void {
  const message = err instanceof Error ? err.message : "";
  if (/no such table/i.test(message)) return;
  const cls = err instanceof Error ? err.constructor.name || err.name : typeof err;
  if (attributionReadWarned.has(cls)) return;
  attributionReadWarned.add(cls);
  console.warn(`[log] attribution read failed (${cls}); jobs will show no attribution`);
}

/** Projects stored invocation rows through `sanitizeAttribution`, so Job reads, callbacks and local
 *  summaries share one bounded shape. The latest row per dispatch wins; a malformed row reads as absent. */
function readAttributionsByDispatch(dispatchIds: Array<string | null>): Map<string, InvocationAttributionV1> {
  const out = new Map<string, InvocationAttributionV1>();
  const ids = [...new Set(dispatchIds.filter((d): d is string => typeof d === "string"))];
  if (ids.length === 0) return out;
  let rows: AttributionRow[];
  try {
    rows = getDb()
      .prepare(
        `SELECT invocation_id, dispatch_id, stage, profile_id, agent, provider, model, auth_mode, snapshot_id, usage_json
         FROM model_invocation_attribution WHERE dispatch_id IN (${ids.map(() => "?").join(",")}) ORDER BY rowid`,
      )
      .all(...ids) as AttributionRow[];
  } catch (err) {
    warnAttributionReadFailure(err);
    return out;
  }
  for (const row of rows) {
    try {
      const u = JSON.parse(row.usage_json) as Record<string, unknown>;
      const hasUsage = typeof u.availability === "string";
      const projected = sanitizeAttribution({
        version: 1,
        invocationId: row.invocation_id,
        stage: row.stage,
        snapshotId: row.snapshot_id,
        agent: row.agent,
        provider: row.provider,
        model: row.model,
        profileId: row.profile_id,
        authMode: row.auth_mode,
        limit: u.limit ?? null,
        outcome: u.outcome,
        usage: hasUsage
          ? { availability: u.availability, tokensIn: u.tokensIn, tokensOut: u.tokensOut, costUsd: u.costUsd ?? null, costStatus: u.costStatus }
          : null,
      });
      if (projected) out.set(row.dispatch_id, projected);
    } catch {
      // unreadable usage_json reads as absent
    }
  }
  return out;
}

/** The same bounded projection as Job.attribution, also for dispatches without a legacy job. */
export function getInvocationAttribution(dispatchId: string): InvocationAttributionV1 | null {
  return readAttributionsByDispatch([dispatchId]).get(dispatchId) ?? null;
}

/**
 * Stores the SHAs a job pushed (oldest first; may be empty) on the dispatch's runner report. The first
 * report wins, so a retried callback never rewrites them. Returns whether the SHAs were stored now.
 */
export function recordPushedCommits(dispatchId: string, shas: readonly string[], now: number = Date.now()): boolean {
  const info = getDb()
    .prepare(
      `INSERT INTO dispatch_job_report (dispatch_id, pushed_shas_json, recorded_at) VALUES (?, ?, ?)
       ON CONFLICT (dispatch_id) DO UPDATE SET pushed_shas_json = excluded.pushed_shas_json
       WHERE dispatch_job_report.pushed_shas_json IS NULL`,
    )
    .run(dispatchId, JSON.stringify(shas), now);
  return info.changes > 0;
}

/**
 * Marks a dispatch's `invocations` list as having arrived whole: the result carried it, none was dropped,
 * and every record was stored (AII-1566). Only ever sets the flag, so a retried callback cannot clear it.
 */
export function recordInvocationsComplete(dispatchId: string, now: number = Date.now()): void {
  getDb()
    .prepare(
      `INSERT INTO dispatch_job_report (dispatch_id, invocations_complete, recorded_at) VALUES (?, 1, ?)
       ON CONFLICT (dispatch_id) DO UPDATE SET invocations_complete = 1`,
    )
    .run(dispatchId, now);
}

/** The SHAs stored for a dispatch, in push order; `null` when the runner never reported them (distinct from `[]`). */
export function getPushedCommits(dispatchId: string): string[] | null {
  try {
    const row = getDb().prepare(`SELECT pushed_shas_json FROM dispatch_job_report WHERE dispatch_id = ?`).get(dispatchId) as
      | { pushed_shas_json: string | null }
      | undefined;
    if (!row || row.pushed_shas_json === null) return null;
    const parsed: unknown = JSON.parse(row.pushed_shas_json);
    return Array.isArray(parsed) && parsed.every((v) => typeof v === "string") ? (parsed as string[]) : null;
  } catch (err) {
    warnAttributionReadFailure(err);
    return null;
  }
}

const INVOCATION_STATUS: Record<InvocationUsageRow["outcome"], string> = {
  success: "succeeded",
  max_turns: "failed",
  error: "failed",
  unknown: "failed",
};

/**
 * Persists one normalized invocation record (AII-954 `normalizeInvocation` output) for a dispatch.
 * Repeated deliveries never double-count. A final timeout classification may upgrade an existing
 * row's status in place, but its usage is never replaced. Rows without an invocation id cannot be
 * deduplicated and are not stored. Returns whether a row was inserted or its status upgraded.
 */
export function recordInvocationAttribution(
  dispatchId: string,
  row: Omit<InvocationUsageRow, "snapshotId" | "configRevisions" | "authMode"> & {
    authMode: InvocationUsageRow["authMode"] | "unknown";
    snapshotId: string | null;
    configRevisions: InvocationUsageRow["configRevisions"] | null;
  },
  opts: { timedOut?: boolean; now?: number; details?: InvocationDetailsV1 } = {},
): boolean {
  if (row.invocationId === null) return false;
  const now = opts.now ?? Date.now();
  const status = opts.timedOut ? "timed_out" : INVOCATION_STATUS[row.outcome];
  const usage = {
    availability: row.usage.availability,
    tokensIn: row.usage.tokensIn,
    tokensOut: row.usage.tokensOut,
    cacheReadTokens: row.usage.cacheReadTokens,
    cacheCreationTokens: row.usage.cacheCreationTokens,
    costUsd: row.usage.costUsd,
    costStatus: row.usage.costStatus,
    limit: row.limit,
    outcome: row.outcome,
    attempts: row.attempts,
    attribution: row.attribution,
    mismatches: row.mismatches,
    // Insert-only call metadata (AII-2323); null when the runner did not report it.
    kind: opts.details?.kind ?? null,
    turns: opts.details?.turns ?? null,
    durationMs: opts.details?.durationMs ?? null,
    requestUsage: opts.details?.requestUsage ?? null,
    // Present only when the runner reported provider-use rows; absent keeps legacy usage_json.
    ...(opts.details?.providerUse !== undefined ? { providerUse: opts.details.providerUse } : {}),
  };
  const info = getDb()
    .prepare(
      `INSERT INTO model_invocation_attribution
         (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode,
          config_revision_id, snapshot_id, status, started_at, completed_at, usage_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(invocation_id) DO UPDATE SET status = excluded.status
       WHERE excluded.status = 'timed_out'
         AND model_invocation_attribution.dispatch_id = excluded.dispatch_id
         AND model_invocation_attribution.status <> 'timed_out'`,
    )
    .run(
      row.invocationId, dispatchId, row.stage, row.profileId, row.profileRevision, row.agent, row.provider,
      row.model, row.authMode, row.configRevisions?.project.configRevisionId ?? null, row.snapshotId, status, now, now,
      JSON.stringify(usage),
    );
  return info.changes > 0;
}

/** Make an accepted final attribution the dispatch's latest row without replacing stored usage.
 * The caller's result transaction includes both insertion and promotion. Already-last rows
 * stay in place on replay; invocation ids belonging to another dispatch cannot be promoted.
 */
export function promoteInvocationAttribution(dispatchId: string, invocationId: string): void {
  getDb().prepare(`
    UPDATE model_invocation_attribution
    SET rowid = (SELECT MAX(rowid) + 1 FROM model_invocation_attribution)
    WHERE dispatch_id = ? AND invocation_id = ?
      AND rowid < (SELECT MAX(rowid) FROM model_invocation_attribution WHERE dispatch_id = ?)
  `).run(dispatchId, invocationId, dispatchId);
}

/** Best-effort parse: a malformed or pre-migration row reads as "no failure" rather than throwing. */
export function parseFailureJson(raw: string | null): FailureRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isFailureRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Callback lifecycle completion is independent of the owning workflow closing the job. */
export function hasCompletedCallbackLifecycle(dispatchId: string): boolean {
  return getDb().prepare(
    "SELECT 1 FROM dispatch_log WHERE dispatch_id = ? AND callback_lifecycle_completed_at IS NOT NULL",
  ).get(dispatchId) !== undefined;
}

export function markCallbackLifecycleCompleted(dispatchId: string): void {
  getDb().prepare(
    "UPDATE dispatch_log SET callback_lifecycle_completed_at = COALESCE(callback_lifecycle_completed_at, ?) WHERE dispatch_id = ?",
  ).run(Date.now(), dispatchId);
}

/** Persists the structured terminal failure reported by the runner callback. */
export function updateJobFailure(jobId: number, failure: FailureRecord): void {
  getDb()
    .prepare("UPDATE dispatch_log SET failure_json = ? WHERE id = ?")
    .run(JSON.stringify(failure), jobId);
}

/**
 * Stamps `failure_commented_at` after the runner callback's own failure comment
 * (`markPlanningFailed`/`markImplementationFailed`) has actually posted — never before the
 * provider call resolves. See the field's doc comment on `Job` for why this is post-success
 * only: a pre-claim would leave a job with no ticket comment at all if the orchestrator died
 * between the claim and the provider call resolving, since the callback's token is
 * one-time-use and there is no retry.
 */
export function markJobFailureCommented(jobId: number): void {
  getDb()
    .prepare("UPDATE dispatch_log SET failure_commented_at = ? WHERE id = ?")
    .run(Date.now(), jobId);
}

export interface PullSummary {
  prUrl: string;
  prNumber: number | null;
  repo: string | null;
  teamKey: string | null;
  issueIdentifier: string | null;
  issueTitle: string | null;
  jobStatus: string;
  conclusion?: string | null;
  failure?: FailureRecord | null;
  dispatchNumber: number;
  lastDispatchedAt: number;
  jobId: number;
}

export function getPulls(): PullSummary[] {
  const rows = listLog({ limit: 500 }).filter((j) => j.prUrl);
  const byUrl = new Map<string, PullSummary>();
  for (const j of rows) {
    const ts = j.dispatchedAt;
    const prUrl = j.prUrl as string;
    const existing = byUrl.get(prUrl);
    if (existing && existing.lastDispatchedAt >= ts) continue;
    const tail = prUrl.split("/").pop() ?? "";
    const prNumber = /^\d+$/.test(tail) ? Number.parseInt(tail, 10) : null;
    byUrl.set(prUrl, {
      prUrl,
      prNumber,
      repo: j.repo ?? null,
      teamKey: j.teamKey ?? null,
      issueIdentifier: j.issueIdentifier ?? null,
      issueTitle: j.issueTitle ?? null,
      jobStatus: j.status ?? "unknown",
      conclusion: j.conclusion,
      failure: j.failure ? stripEvidenceTails(j.failure) : null,
      dispatchNumber: j.dispatchNumber ?? 1,
      lastDispatchedAt: ts,
      jobId: j.id,
    });
  }
  return Array.from(byUrl.values()).sort((a, b) => b.lastDispatchedAt - a.lastDispatchedAt);
}

/** Returns the job with the given id, or null if not found. */
export function getJobById(id: number): Job | null {
  const row = getDb()
    .prepare(
      "SELECT * FROM dispatch_log WHERE id = ?",
    )
    .get(id) as RawRow | undefined;
  if (!row) return null;
  return mapRows([row])[0];
}

/** Finds the most recent job for a given Fly machine ID. Returns null if not found. */
export function getJobByMachineId(machineId: string): Job | null {
  const row = getDb()
    .prepare(
      "SELECT * FROM dispatch_log WHERE machine_id = ? ORDER BY dispatched_at DESC, id DESC LIMIT 1",
    )
    .get(machineId) as RawRow | undefined;
  if (!row) return null;
  return mapRows([row])[0];
}

/** Finds an in-flight job by its machine nonce. Returns null if not found or job is terminal. */
export function getJobByNonce(nonce: string): Job | null {
  const row = getDb()
    .prepare(
      "SELECT * FROM dispatch_log WHERE machine_nonce = ? AND status IN ('dispatched', 'running')",
    )
    .get(nonce) as RawRow | undefined;
  if (!row) return null;
  return mapRows([row])[0];
}

export function updateJobMachineId(jobId: number, machineId: string): void {
  getDb()
    .prepare("UPDATE dispatch_log SET machine_id = ?, status = 'running' WHERE id = ?")
    .run(machineId, jobId);
}

/** Sets a job's machine id without touching its status (`updateJobMachineId` also marks it running). */
export function setJobMachineId(jobId: number, machineId: string): void {
  getDb()
    .prepare("UPDATE dispatch_log SET machine_id = ? WHERE id = ?")
    .run(machineId, jobId);
}

/** Records the guest size and compute start of a job whose row already exists. */
export function setJobCompute(jobId: number, size: MachineSize | null, startedAt: number): void {
  getDb()
    .prepare("UPDATE dispatch_log SET machine_cpu_kind = ?, machine_cpus = ?, machine_memory_mb = ?, compute_started_at = COALESCE(compute_started_at, ?) WHERE id = ?")
    .run(size?.cpuKind ?? null, size?.cpus ?? null, size?.memoryMb ?? null, startedAt, jobId);
}

/** Stamps the stop time on the newest open row of a machine or container. The first stop wins; `gone` (the
 *  backend answered 404 / no such container) falls back to the row's `completed_at`. */
export function recordComputeStoppedByMachine(machineId: string, opts: { gone?: boolean; at?: number } = {}): void {
  const now = opts.at ?? Date.now();
  getDb()
    .prepare(
      `UPDATE dispatch_log SET compute_stopped_at = ${opts.gone ? "COALESCE(completed_at, ?)" : "?"}
       WHERE id = (SELECT id FROM dispatch_log WHERE machine_id = ? AND compute_stopped_at IS NULL ORDER BY dispatched_at DESC, id DESC LIMIT 1)`,
    )
    .run(now, machineId);
}

/** Best-effort accounting stamp: never throws into a destroy path. */
export function stampComputeStopped(machineId: string, gone: boolean): void {
  try {
    recordComputeStoppedByMachine(machineId, { gone });
  } catch (err) {
    console.error(`[log] Failed to record compute stop for ${machineId}:`, err);
  }
}

/** Records a GitHub Actions run's API start and end times (epoch ms) on the row holding that run id. First write wins. */
function recordGhaComputeTimes(runId: number, startedAt: number | null, stoppedAt: number | null): void {
  getDb()
    .prepare(
      "UPDATE dispatch_log SET compute_started_at = COALESCE(compute_started_at, ?), compute_stopped_at = COALESCE(compute_stopped_at, ?) WHERE run_id = ?",
    )
    .run(startedAt, stoppedAt, runId);
}

/** Writes a GitHub Actions run's API times onto the job row holding that run id, only once the run is `completed`. */
export function recordGhaRunCompleted(runId: number, run: { status: string; run_started_at?: string | null; updated_at?: string | null }): void {
  if (run.status !== "completed") return;
  const ms = (iso?: string | null) => {
    const t = iso ? Date.parse(iso) : NaN;
    return Number.isNaN(t) ? null : t;
  };
  recordGhaComputeTimes(runId, ms(run.run_started_at), ms(run.updated_at));
}

/** Writes only the nonce, leaving machine_id and the rest of the row untouched. */
export function setJobMachineNonce(jobId: number, machineNonce: string): void {
  getDb().prepare("UPDATE dispatch_log SET machine_nonce = ? WHERE id = ?").run(machineNonce, jobId);
}

/** Clears a job's nonce (called when machine is destroyed). */
export function invalidateNonce(jobId: number): void {
  getDb()
    .prepare("UPDATE dispatch_log SET machine_nonce = NULL WHERE id = ?")
    .run(jobId);
}

/** Returns the current stuck-attempt count for an issue, or 0 if none. */
export function getStuckAttempts(issueId: string): number {
  const row = getDb()
    .prepare("SELECT attempts FROM stuck_attempts WHERE issue_id = ?")
    .get(issueId) as { attempts: number } | undefined;
  return row?.attempts ?? 0;
}

/** When the latest stuck attempt for an issue was counted (epoch ms), or null if none. */
export function getStuckAttemptStampedAt(issueId: string): number | null {
  const row = getDb()
    .prepare("SELECT last_attempt_at FROM stuck_attempts WHERE issue_id = ?")
    .get(issueId) as { last_attempt_at: number | null } | undefined;
  return row?.last_attempt_at ?? null;
}

/** Increments the stuck-attempt counter, stamps last_attempt_at, and returns the new count. */
export function incrementStuckAttempts(issueId: string): number {
  const db = getDb();
  db.prepare(`
    INSERT INTO stuck_attempts (issue_id, attempts, last_attempt_at)
    VALUES (?, 1, ?)
    ON CONFLICT(issue_id) DO UPDATE SET
      attempts = attempts + 1,
      last_attempt_at = excluded.last_attempt_at
  `).run(issueId, Date.now());
  const row = db
    .prepare("SELECT attempts FROM stuck_attempts WHERE issue_id = ?")
    .get(issueId) as { attempts: number };
  return row.attempts;
}

/** Resets the stuck-attempt counter for an issue (call on success). */
export function resetStuckAttempts(issueId: string): void {
  getDb()
    .prepare("DELETE FROM stuck_attempts WHERE issue_id = ?")
    .run(issueId);
}
