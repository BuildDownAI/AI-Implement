import { loadStoredAbTests, loadStoredSnapshot } from "./agent-run-preparation.js";
import { estimateCallCost, type ModelPriceRates } from "./model-price-estimate.js";
import type { ProviderUseRow } from "./pipeline/types.js";
import { cut, toInvocation, toInvocationWithUsage, type ParsedInvocationUsage } from "./job-accounting.js";
import { getDb } from "./dedup.js";
import { read as readAdmission } from "./dispatch-admission.js";
import { hasHandledRollUp } from "./merge-up.js";
import { findLinkByPr } from "./pr-links.js";
import type { AbTestStageName } from "./agent-config.js";

// ---- Types ----

export interface RunEntry {
  abTests: Array<{ stage: string; row: "first" | "second"; reason?: string }>;
  invocations: Array<{ stage: string; provider: string; model: string }>;
  dispatchedAt: number;
  phase: string;
  status: string;
  conclusion: string | null;
  iterations: number;
  approved: boolean;
  terminationReason: string | null;
  costUsd: number | null;
  maxTurnsHits: number;
  postPushReview: {
    approved: boolean;
    iterations: number;
    fixPasses: number;
    terminationReason: string | null;
    findings: Record<string, number>;
  } | null;
  /** The Restate workflow/object this run is keyed by, the lookup key for the Restate UI link `/ui/workflows/<service>/<key>`; null when not Restate-owned. */
  restate: { service: "KgRefresh" | "PlanningRun" | "ImplementationRun" | "ReviewFixAttempt"; key: string } | null;
}

export interface IssueReportCard {
  issue: string;
  repo: string | null;
  runs: RunEntry[];
  totals: {
    dispatches: number;
    passes: number;
    costUsd: number | null;
    estimatedCostUsd: number | null;
    unpricedCalls: number;
    /** List-price estimate of every call, reported or not; null when no call has one. */
    listPriceCostUsd: number | null;
    /** Calls with no price row or no token totals. */
    listPriceMissingCalls: number;
    /** Calls that may reach a price tier without per-request usage. */
    tierUnknownCalls: number;
  };
  approved: boolean;
  planned: boolean;
  merged: boolean;
  merge: {
    prNumber: number;
    mergeCommitSha: string | null;
    headSha: string | null;
    additions: number | null;
    deletions: number | null;
    changedFiles: number | null;
    size: "small" | "medium" | "large" | null;
  } | null;
  escape: {
    commitsHuman: number;
    commitsBot: number;
    findings: Record<string, number>;
    reviewEscape: boolean;
  } | null;
  gapfillRounds: number;
  reviewFixRounds: number;
  parked: boolean;
}

export interface RepoAggregate {
  repo: string;
  jobs: number;
  issues: number;
  completed: number;
  failed: number;
  merged: number;
  avgPasses: number | null;
  costUsd: number | null;
  estimatedCostUsd: number | null;
}

export interface PlanningCohort {
  jobs: number;
  oneShotPct: number | null;
  avgPasses: number | null;
  avgCostUsd: number | null;
  mergedPct: number | null;
}

export interface ModelAggregate {
  stage: string;
  agent: string;
  provider: string;
  model: string;
  calls: number;
  failedCalls: number;
  timedOutCalls: number;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
  estimatedCostUsd: number | null;
  /** List-price estimate of every call, reported or not; null when no call has one. */
  listPriceCostUsd: number | null;
  /** Calls with no price row or no token totals. */
  listPriceMissingCalls: number;
  /** Calls that may reach a price tier without per-request usage. */
  tierUnknownCalls: number;
  jobs: number;
  oneShotPct: number | null;
  approvedJobs: number | null;
  approvedPct: number | null;
  avgPasses: number | null;
  avgDurationMs: number | null;
  stoppedJobs: number | null;
}

export interface AbTestKind extends Omit<CallTotals, "estimatedCostUsd"> {
  kind: string | null;
  jobs: number;
  calls: number;
  failedCalls: number;
  timedOutCalls: number;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  requests: number | null;
  durationMs: number | null;
}

export type AbTestSizeKey = "small" | "medium" | "large" | "unknown";

export interface AbTestSize {
  issues: number;
  jobs: number;
  approvedJobs: number | null;
  approvedPct: number | null;
  oneShotPct: number | null;
  avgPasses: number | null;
  costUsd: number | null;
  listPriceCostUsd: number | null;
  listPriceMissingCalls: number;
  tierUnknownCalls: number;
}

/** The figures of one stored model of an A/B group, over that model's own rows. */
export type AbTestSelectionResults = Pick<ModelAggregate, "jobs" | "oneShotPct" | "approvedJobs" | "approvedPct" | "avgPasses" | "avgDurationMs" | "stoppedJobs" | "costUsd" | "estimatedCostUsd" | "tokensIn" | "tokensOut"> & {
  issues: number;
  stageJobs: number;
  stageAvgDurationMs: number | null;
};

export interface AbTestGroup extends Pick<ModelAggregate, "jobs" | "oneShotPct" | "approvedJobs" | "approvedPct" | "avgPasses" | "avgDurationMs" | "stoppedJobs" | "costUsd" | "estimatedCostUsd" | "listPriceCostUsd" | "listPriceMissingCalls" | "tierUnknownCalls" | "tokensIn" | "tokensOut"> {
  provider: string | null;
  model: string | null;
  /** One entry per stored model; `providers` lists each provider that model ran on, once,
   *  in text order, and `provider` is those names joined with ", " for display. */
  selections: Array<{ provider: string; providers: string[]; model: string; jobs: number; results: AbTestSelectionResults }>;
  issues: number;
  movedIssues: number;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  byKind: AbTestKind[];
  bySize: Record<AbTestSizeKey, AbTestSize>;
  stageJobs: number;
  stageAvgDurationMs: number | null;
}

/** One model on one OpenRouter provider; a sum is null when no row gave a value. */
export interface ProviderAggregate {
  model: string;
  provider: string | null;
  calls: number;
  failedCalls: number;
  recoveredCalls: number;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
  generationMs: number | null;
}

export interface FleetReport {
  abTest: Array<{ projectKey: string; stage: AbTestStageName; first: AbTestGroup; second: AbTestGroup }>;
  byRepo: RepoAggregate[];
  byModel: ModelAggregate[];
  byProvider: ProviderAggregate[];
  oneShotPct: number | null;
  eventualPct: number | null;
  planning: {
    planned: PlanningCohort;
    unplanned: PlanningCohort;
  };
  escapeRate: number | null;
  runaways: Array<{
    issueIdentifier: string;
    repo: string;
    dispatches: number;
    consecutiveFailures: number;
  }>;
  dataStartsAt: number | null;
}

// ---- Internal types ----

interface DispatchRow {
  id: number;
  issue_id: string;
  repo: string | null;
  dispatched_at: number;
  phase: string;
  status: string;
  conclusion: string | null;
  pr_url: string | null;
  dispatch_id: string | null;
}

interface FeedbackLoopOutputs {
  approved?: boolean;
  iterations?: number;
  terminationReason?: string;
  passes?: Array<{
    costUsd?: number | null;
    reviewCostUsd?: number | null;
    implementOutcome?: string;
    reviewApproved?: boolean | null;
  }>;
}

interface ReviewOutputs {
  approved?: boolean;
  telemetry?: { costUsd?: number | null };
}

interface ImplementOutputs {
  telemetry?: { costUsd?: number | null; outcome?: string };
}

type Db = ReturnType<typeof getDb>;

// ---- Telemetry extraction ----

interface DerivedRunStats {
  iterations: number;
  approved: boolean;
  terminationReason: string | null;
  costUsd: number | null;
  maxTurnsHits: number;
}

/**
 * Cost that lives outside the ordinary implement/review pass accounting:
 *   - `implement.N.retryM` / `review.N.retryM` rows — a failed stage-retry attempt that got
 *     superseded by a later attempt at the same iteration. Real spend, but never a pass of
 *     its own and never the review verdict, so it must add to cost only.
 *   - `post-push-review.*` rows (`step_type = 'custom'`) — the post-push reviewer's own
 *     review and fix passes, including its own superseded retry attempts (same `.retry`
 *     shape as above — the `%` in the LIKE pattern already covers it). These run as a
 *     separate step after feedback-loop entirely, so neither the feedback-loop-outputs fast
 *     path nor the implement/review sub-step fallback ever sees them.
 *   - `post-mortem.*` rows (`step_type = 'custom'`) — the read-only post-mortem invocation run
 *     when an implement pass hits its turn cap. Also outside both paths above: it isn't a
 *     pass of its own and isn't `implement`/`review`.
 * Added on top of whatever base costUsd the caller already derived (BAC-27201).
 */
function extraCostUsd(db: Db, jobId: number): number | null {
  let rows: Array<{ outputs_json: string }> = [];
  try {
    rows = db
      .prepare(
        `SELECT outputs_json FROM step_log
         WHERE job_id = ?
           AND (
             (step_type IN ('implement', 'review') AND step_id LIKE '%.retry%')
             OR (step_type = 'custom' AND step_id LIKE 'post-push-review.%')
             OR (step_type = 'custom' AND step_id LIKE 'post-mortem.%')
           )`,
      )
      .all(jobId) as typeof rows;
  } catch {
    // step_log table may not exist in older deployments
  }
  let costUsd: number | null = null;
  for (const row of rows) {
    try {
      const out = JSON.parse(row.outputs_json) as { telemetry?: { costUsd?: number | null } };
      const c = out.telemetry?.costUsd;
      if (c != null) costUsd = (costUsd ?? 0) + c;
    } catch { /* malformed JSON */ }
  }
  return costUsd;
}

// Call kinds that use the other A/B row on purpose. Exact kinds: the other reviewers' calls
// on another model are real moves.
const OTHER_ROW_CHECK_KINDS: ReadonlySet<string> = new Set([
  "plan-check", "post-push:review-check", "roll-up:review-check",
]);

function addCost(a: number | null, b: number | null): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}

/**
 * The real OpenRouter charge the orchestrator stored by generation id. Step telemetry has no cost
 * for these calls, so it is added separately from pass accounting: a job that carries only this
 * cost has no pass data and must not gain a synthetic approval record (AII-2248).
 */
function generationCostUsd(db: Db, jobId: number): number | null {
  let rows: Array<{ usage_json: string }> = [];
  try {
    rows = db
      .prepare(
        `SELECT a.usage_json FROM model_invocation_attribution a
         WHERE EXISTS (SELECT 1 FROM dispatch_log d WHERE d.id = ? AND d.dispatch_id = a.dispatch_id)`,
      )
      .all(jobId) as typeof rows;
  } catch {
    return null; // attribution table absent
  }
  let costUsd: number | null = null;
  for (const row of rows) {
    try {
      const usage = JSON.parse(row.usage_json) as { costUsd?: unknown; costSource?: unknown };
      if (usage.costSource !== "openrouter-generation") continue;
      const c = usage.costUsd;
      if (typeof c === "number" && Number.isFinite(c) && c >= 0) costUsd = (costUsd ?? 0) + c;
    } catch { /* malformed JSON */ }
  }
  return costUsd;
}

function statsFromFeedbackLoop(outputs: FeedbackLoopOutputs): DerivedRunStats {
  const passes = outputs.passes ?? [];
  let costUsd: number | null = null;
  let maxTurnsHits = 0;
  for (const p of passes) {
    if (p.costUsd != null) costUsd = (costUsd ?? 0) + p.costUsd;
    if (p.reviewCostUsd != null) costUsd = (costUsd ?? 0) + p.reviewCostUsd;
    if (p.implementOutcome === "max_turns") maxTurnsHits++;
  }
  return {
    iterations: outputs.iterations ?? passes.length,
    approved: outputs.approved ?? false,
    terminationReason: outputs.terminationReason ?? null,
    costUsd,
    maxTurnsHits,
  };
}

function statsFromSubSteps(db: Db, jobId: number): DerivedRunStats {
  let rows: Array<{ step_type: string; outputs_json: string }> = [];
  try {
    rows = db
      .prepare(
        `SELECT step_type, outputs_json FROM step_log
         WHERE job_id = ? AND step_type IN ('implement', 'review')
           AND step_id NOT LIKE '%.retry%'
         ORDER BY id ASC`,
      )
      .all(jobId) as typeof rows;
  } catch {
    // step_log table may not exist in older deployments
  }

  let iterations = 0;
  let approved = false;
  let costUsd: number | null = null;
  let maxTurnsHits = 0;
  for (const row of rows) {
    try {
      if (row.step_type === "implement") {
        iterations++;
        const out = JSON.parse(row.outputs_json) as ImplementOutputs;
        const c = out.telemetry?.costUsd;
        if (c != null) costUsd = (costUsd ?? 0) + c;
        if (out.telemetry?.outcome === "max_turns") maxTurnsHits++;
      } else {
        const out = JSON.parse(row.outputs_json) as ReviewOutputs;
        approved = out.approved ?? false;
        const c = out.telemetry?.costUsd;
        if (c != null) costUsd = (costUsd ?? 0) + c;
      }
    } catch { /* malformed JSON */ }
  }
  return { iterations, approved, terminationReason: null, costUsd, maxTurnsHits };
}

function derivedStatsForJob(db: Db, jobId: number): DerivedRunStats {
  let flRow: { outputs_json: string } | undefined;
  try {
    flRow = db
      .prepare(
        `SELECT outputs_json FROM step_log
         WHERE job_id = ? AND step_id = 'feedback-loop'
           AND outputs_json != '{}'
           AND json_extract(outputs_json, '$.iterations') IS NOT NULL
         LIMIT 1`,
      )
      .get(jobId) as typeof flRow;
  } catch { /* step_log may not exist */ }

  let base: DerivedRunStats | undefined;
  if (flRow) {
    try {
      base = statsFromFeedbackLoop(JSON.parse(flRow.outputs_json) as FeedbackLoopOutputs);
    } catch { /* fallthrough */ }
  }
  if (!base) base = statsFromSubSteps(db, jobId);
  // Neither path above sees retry-attempt or post-push-review cost — the former reports
  // only from feedback-loop's own outputs.passes (which never carries retry cost) or from
  // implement/review sub-steps with retry rows explicitly excluded; add it on top here so
  // every job's total agrees regardless of which path derived the base figures.
  return { ...base, costUsd: addCost(addCost(base.costUsd, extraCostUsd(db, jobId)), generationCostUsd(db, jobId)) };
}

/** Project the stored aggregate step result without changing feedback-loop statistics. */
function postPushReviewForJob(db: Db, jobId: number): RunEntry["postPushReview"] {
  try {
    const row = db.prepare(
      "SELECT outputs_json FROM step_log WHERE job_id = ? AND step_id = 'post-push-review'",
    ).get(jobId) as { outputs_json: string } | undefined;
    if (!row) return null;
    const outputs: unknown = JSON.parse(row.outputs_json);
    if (outputs === null || typeof outputs !== "object" || Array.isArray(outputs)) return null;
    const out = outputs as Record<string, unknown>;
    if (typeof out.approved !== "boolean" || typeof out.iterations !== "number") return null;

    const findings: Record<string, number> = Object.create(null);
    if (Array.isArray(out.internalFindings)) {
      for (const finding of out.internalFindings) {
        if (finding !== null && typeof finding === "object" && typeof finding.severity === "string") {
          findings[finding.severity] = (findings[finding.severity] ?? 0) + 1;
        }
      }
    }
    return {
      approved: out.approved,
      iterations: out.iterations,
      fixPasses: typeof out.forcePushedRevisions === "number" ? out.forcePushedRevisions : 0,
      terminationReason: typeof out.terminationReason === "string" ? out.terminationReason : null,
      findings,
    };
  } catch {
    return null; // Malformed JSON or step_log absent in an older deployment.
  }
}

// ---- Restate lookup key ----

/** Same rule as `isRestateOwnedJob` in index.ts (copied: this module must not import it). */
function isRestateOwned(dispatchId: string): boolean {
  try {
    return readAdmission(dispatchId)?.lifecycleOwner.kind === "restate";
  } catch {
    return false; // admissions table absent
  }
}

/** Resolve the owning workflow using durable admission and review-fix attempt records. */
export function restateRefForJob(dispatchId: string | null, phase: string): RunEntry["restate"] {
  if (!dispatchId) return null;
  if (phase === "kg-refresh") return { service: "KgRefresh", key: dispatchId };
  if (!isRestateOwned(dispatchId)) return null;
  if (phase === "implementation") return { service: "ImplementationRun", key: dispatchId };
  if (phase === "gap-analysis") {
    const attempt = getDb().prepare("SELECT 1 FROM review_fix_attempts WHERE dispatch_id = ?").get(dispatchId);
    return { service: attempt ? "ReviewFixAttempt" : "ImplementationRun", key: dispatchId };
  }
  return { service: phase === "planning" ? "PlanningRun" : "ReviewFixAttempt", key: dispatchId };
}

// ---- Cost estimates ----

/** Fixed size boundaries derived from 245 merged AII pull requests. */
export function sizeClass(
  additions: number | null,
  deletions: number | null,
  changedFiles: number | null,
): "small" | "medium" | "large" | null {
  if (additions === null || deletions === null || changedFiles === null) return null;
  const lines = additions + deletions;
  if (lines <= 90 && changedFiles <= 4) return "small";
  if (lines > 260 || changedFiles > 8) return "large";
  return "medium";
}

// ---- getIssueReportCard ----

export function getIssueReportCard(identifier: string, prices: readonly ModelPriceRates[] = []): IssueReportCard | null {
  const db = getDb();

  const dispatches = db
    .prepare(
      `SELECT id, issue_id, repo, dispatched_at, phase, status, conclusion, pr_url, dispatch_id
       FROM dispatch_log
       WHERE issue_identifier = ?
       ORDER BY dispatched_at ASC`,
    )
    .all(identifier) as DispatchRow[];

  if (dispatches.length === 0) return null;

  let estimatedCostUsd: number | null = null;
  let unpricedCalls = 0;
  let listPriceCostUsd: number | null = null;
  let listPriceMissingCalls = 0;
  let tierUnknownCalls = 0;
  const calls = db.prepare(`
    SELECT a.* FROM model_invocation_attribution a
    WHERE a.dispatch_id IN (
      SELECT dispatch_id FROM dispatch_log WHERE issue_identifier = ?
    ) ORDER BY a.rowid
  `).all(identifier) as Parameters<typeof toInvocation>[0][];
  for (const row of calls) {
    const { invocation: call, requestUsage } = toInvocationWithUsage(row);
    const estimate = estimateCallCost({ ...call, requestUsage }, prices);
    if (estimate.costUsd !== null) listPriceCostUsd = (listPriceCostUsd ?? 0) + estimate.costUsd;
    if (estimate.reason === "no-price" || estimate.reason === "no-tokens") listPriceMissingCalls++;
    if (estimate.reason === "tier-unknown") tierUnknownCalls++;
    if (call.costStatus !== "unavailable") continue;
    if (estimate.costUsd === null) unpricedCalls++;
    else estimatedCostUsd = (estimatedCostUsd ?? 0) + estimate.costUsd;
  }

  const repo = dispatches.find((d) => d.repo != null)?.repo ?? null;

  const runs: RunEntry[] = dispatches.map((d) => ({
    abTests: (d.dispatch_id ? loadStoredAbTests(d.dispatch_id) : [])
      .map(({ stage, row, reason }) => ({ stage, row, ...(reason === undefined ? {} : { reason }) })),
    invocations: calls.filter(call => call.dispatch_id === d.dispatch_id)
      .map(({ stage, provider, model }) => ({ stage, provider, model })),
    dispatchedAt: d.dispatched_at,
    phase: d.phase,
    status: d.status,
    conclusion: d.conclusion,
    ...derivedStatsForJob(db, d.id),
    postPushReview: postPushReviewForJob(db, d.id),
    restate: restateRefForJob(d.dispatch_id, d.phase),
  }));

  const implRuns = runs.filter((r) => r.phase !== "planning");
  const totalPasses = implRuns.reduce((s, r) => s + r.iterations, 0);
  let totalCostUsd: number | null = null;
  for (const r of runs) {
    if (r.costUsd != null) totalCostUsd = (totalCostUsd ?? 0) + r.costUsd;
  }

  const approved = runs.some((r) => r.approved);
  const planned = dispatches.some((d) => d.phase === "planning");

  const mergedRow = db
    .prepare(`SELECT 1 FROM reconciliation_queue WHERE issue_identifier = ? AND status = 'dispatched' LIMIT 1`)
    .get(identifier);
  // A finished feature-node parent carries a roll-up marker instead of a queue row.
  const merged = mergedRow !== undefined || (repo !== null && hasHandledRollUp(repo, identifier));

  // Merge metadata includes unmeasured captures, independently of escape eligibility.
  let merge: IssueReportCard["merge"] = null;
  const issueId = dispatches[0]?.issue_id ?? null;
  if (issueId) {
    try {
      const row = db.prepare(`
        SELECT pr_number, merge_commit_sha, head_sha, additions, deletions, changed_files
        FROM pr_merge_capture WHERE issue_id = ? ORDER BY merged_at DESC LIMIT 1
      `).get(issueId) as {
        pr_number: number;
        merge_commit_sha: string | null;
        head_sha: string | null;
        additions: number | null;
        deletions: number | null;
        changed_files: number | null;
      } | undefined;
      if (row) {
        merge = {
          prNumber: row.pr_number,
          mergeCommitSha: row.merge_commit_sha,
          headSha: row.head_sha,
          additions: row.additions,
          deletions: row.deletions,
          changedFiles: row.changed_files,
          size: sizeClass(row.additions, row.deletions, row.changed_files),
        };
      }
    } catch { /* pr_merge_capture is lazily initialised and may be absent. */ }
  }

  // pr_merge_capture is lazily initialised; return null escape if table absent
  let escape: IssueReportCard["escape"] = null;
  if (issueId) {
    try {
      const captureRow = db
        .prepare(
          `SELECT commits_human, commits_bot, findings_json, review_escape
           FROM pr_merge_capture
           WHERE issue_id = ? AND capture_rule >= 2 AND approval_ts IS NOT NULL
           LIMIT 1`,
        )
        .get(issueId) as {
        commits_human: number;
        commits_bot: number;
        findings_json: string;
        review_escape: number;
      } | undefined;
      if (captureRow) {
        let findings: Record<string, number> = {};
        try { findings = JSON.parse(captureRow.findings_json) as Record<string, number>; } catch { /* ignore */ }
        escape = {
          commitsHuman: captureRow.commits_human,
          commitsBot: captureRow.commits_bot,
          findings,
          reviewEscape: captureRow.review_escape === 1,
        };
      }
    } catch { /* table absent */ }
  }

  // gapfill rounds: comment_gapfill_queue rows tied to this issue's PR(s) via repo + pr_number
  const gapfillRow = db
    .prepare(
      `SELECT COUNT(*) as n FROM comment_gapfill_queue cgq
       WHERE EXISTS (
         SELECT 1 FROM dispatch_log dl
         WHERE dl.issue_identifier = ?
           AND cgq.owner || '/' || cgq.repo = dl.repo
           AND dl.pr_url LIKE '%/pull/' || cgq.pr_number
       )`,
    )
    .get(identifier) as { n: number };
  const gapfillRounds = gapfillRow.n;

  // review fix rounds: through review_fix_queue.issue_identifier
  const reviewFixRow = db
    .prepare(
      `SELECT COUNT(*) as n FROM review_fix_dispatches rfd
       JOIN review_fix_queue rfq ON rfd.queue_id = rfq.id
       WHERE rfq.issue_identifier = ?`,
    )
    .get(identifier) as { n: number };
  const restateReviewFixRow = db
    .prepare(
      `SELECT COUNT(*) as n FROM review_fix_attempts rfa
       JOIN review_fix_queue rfq ON json_extract(rfa.task_snapshot_json, '$.queueCursor.queueId') = rfq.id
       WHERE rfq.issue_identifier = ?`,
    )
    .get(identifier) as { n: number };
  const reviewFixRounds = reviewFixRow.n + restateReviewFixRow.n;

  // parked: dedup entry exists with no in-flight run
  const dedupRow = db
    .prepare(`SELECT 1 FROM dispatched WHERE issue_identifier = ? LIMIT 1`)
    .get(identifier);
  const inFlight = dispatches.some((d) => d.status === "dispatched" || d.status === "running");
  const parked = dedupRow !== undefined && !inFlight;

  return {
    issue: identifier,
    repo,
    runs,
    totals: {
      dispatches: dispatches.length, passes: totalPasses, costUsd: totalCostUsd, estimatedCostUsd, unpricedCalls,
      listPriceCostUsd, listPriceMissingCalls, tierUnknownCalls,
    },
    approved,
    planned,
    merged,
    merge,
    escape,
    gapfillRounds,
    reviewFixRounds,
    parked,
  };
}

// ---- getFleetReport helpers ----

interface FleetDispatchRow {
  dispatch_id: string | null;
  completed_at: number | null;
  conclusion: string | null;
  id: number;
  issue_id: string;
  issue_identifier: string | null;
  repo: string;
  dispatched_at: number;
  phase: string;
  status: string;
}

interface JobPassStats {
  passes: number;
  oneShot: boolean | null;
  costUsd: number | null;
  approved: boolean;
  /** False only for the post-push-review-only synthetic fallback below, where `passes` is a
   *  placeholder 0 rather than real pass data. Callers must exclude such a job from the
   *  avgPasses numerator/denominator the same way `oneShot: null` is already excluded from the
   *  one-shot denominator — otherwise a job that never ran a feedback-loop/implement/review
   *  step silently drags avgPasses toward zero (BAC-27201 round 2). */
  passesKnown: boolean;
}

/** The most recent non-retry post-push-review.N sub-step's own `approved` output, for the
 *  synthetic fallback below where no implement/review/feedback-loop row exists to derive
 *  `approved` from otherwise. Mirrors the sub-step fallback's `lastApproved` derivation. */
function postPushReviewOnlyApproved(db: Db, jobId: number): boolean {
  let row: { outputs_json: string } | undefined;
  try {
    row = db
      .prepare(
        `SELECT outputs_json FROM step_log
         WHERE job_id = ? AND step_type = 'custom' AND step_id LIKE 'post-push-review.%'
           AND step_id NOT LIKE '%.retry%'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(jobId) as typeof row;
  } catch { /* step_log absent */ }
  if (!row) return false;
  try {
    return (JSON.parse(row.outputs_json) as { approved?: boolean }).approved === true;
  } catch {
    return false;
  }
}

function jobPassStats(db: Db, jobId: number): JobPassStats | null {
  let flRow: { outputs_json: string } | undefined;
  try {
    flRow = db
      .prepare(
        `SELECT outputs_json FROM step_log
         WHERE job_id = ? AND step_id = 'feedback-loop'
           AND outputs_json != '{}'
           AND json_extract(outputs_json, '$.iterations') IS NOT NULL
         LIMIT 1`,
      )
      .get(jobId) as typeof flRow;
  } catch { /* step_log absent */ }

  // Neither path below sees retry-attempt or post-push-review cost — add it on top of
  // whichever base figures get derived, so every job's total agrees (BAC-27201). The
  // generation cost is kept apart from `extra` so it never creates a record on its own.
  const extra = extraCostUsd(db, jobId);
  const generationCost = generationCostUsd(db, jobId);

  if (flRow) {
    try {
      const out = JSON.parse(flRow.outputs_json) as FeedbackLoopOutputs;
      const passes = out.passes ?? [];
      let costUsd: number | null = null;
      for (const p of passes) {
        if (p.costUsd != null) costUsd = (costUsd ?? 0) + p.costUsd;
        if (p.reviewCostUsd != null) costUsd = (costUsd ?? 0) + p.reviewCostUsd;
      }
      costUsd = addCost(addCost(costUsd, extra), generationCost);
      const iterations = out.iterations ?? passes.length;
      const approved = out.approved ?? false;

      // Use passes[0].reviewApproved if present; fall back to review.1 sub-step.
      // Return null when neither source is available — first-pass approval is unknowable.
      const firstPassFromPasses = passes[0]?.reviewApproved ?? null;
      let oneShot: boolean | null;
      if (firstPassFromPasses != null) {
        oneShot = firstPassFromPasses;
      } else {
        let review1Approved: boolean | null = null;
        try {
          const r1Row = db
            .prepare(`SELECT outputs_json FROM step_log WHERE job_id = ? AND step_id = 'review.1' LIMIT 1`)
            .get(jobId) as { outputs_json: string } | undefined;
          if (r1Row) {
            review1Approved = (JSON.parse(r1Row.outputs_json) as ReviewOutputs).approved ?? null;
          }
        } catch { /* step_log absent */ }
        oneShot = review1Approved;
      }

      return { passes: iterations, oneShot, costUsd, approved, passesKnown: true };
    } catch { /* fallthrough */ }
  }

  // Sub-step fallback
  let rows: Array<{ step_id: string; step_type: string; outputs_json: string }> = [];
  try {
    rows = db
      .prepare(
        `SELECT step_id, step_type, outputs_json FROM step_log
         WHERE job_id = ? AND step_type IN ('implement', 'review')
           AND step_id NOT LIKE '%.retry%'
         ORDER BY id ASC`,
      )
      .all(jobId) as typeof rows;
  } catch { /* absent */ }

  // A job can carry only post-push-review/post-mortem cost and no implement/review sub-step
  // at all (e.g. post-push-review costs on a job whose feedback-loop row is otherwise absent
  // from step_log) — returning null here would drop `extra` on the floor and leave it out of
  // the fleet total entirely, rather than merely uncounted towards passes/oneShot (BAC-27201).
  // `passesKnown: false` keeps that same cost contribution while telling callers this job's
  // `passes: 0` is a placeholder, not real pass data, and `approved` is derived from the
  // post-push-review step's own outcome rather than hardcoded (BAC-27201 round 2).
  if (rows.length === 0) {
    return extra != null
      ? { passes: 0, oneShot: null, costUsd: addCost(extra, generationCost), approved: postPushReviewOnlyApproved(db, jobId), passesKnown: false }
      : null;
  }

  let iterations = 0;
  let lastApproved = false;
  let firstPassApproved: boolean | null = null;
  let costUsd: number | null = null;
  for (const row of rows) {
    try {
      if (row.step_type === "implement") {
        iterations++;
        const c = (JSON.parse(row.outputs_json) as ImplementOutputs).telemetry?.costUsd;
        if (c != null) costUsd = (costUsd ?? 0) + c;
      } else {
        const reviewOut = JSON.parse(row.outputs_json) as ReviewOutputs;
        lastApproved = reviewOut.approved ?? false;
        if (row.step_id === "review.1") {
          firstPassApproved = reviewOut.approved ?? null;
        }
        const c = reviewOut.telemetry?.costUsd;
        if (c != null) costUsd = (costUsd ?? 0) + c;
      }
    } catch { /* skip */ }
  }
  return {
    passes: iterations,
    oneShot: firstPassApproved,
    costUsd: addCost(addCost(costUsd, extra), generationCost),
    approved: lastApproved,
    passesKnown: true,
  };
}

function implementationMetrics(db: Db, jobs: FleetDispatchRow[]) {
  const result = { jobs: jobs.length, approvedJobs: 0, approvedPct: null as number | null,
    oneShotPct: null as number | null, avgPasses: null as number | null,
    avgDurationMs: null as number | null, stoppedJobs: 0 };
  const stats = jobs.map(d => jobPassStats(db, d.id));
  const measured = stats.filter(s => s != null);
  result.approvedJobs = measured.filter(s => s.approved).length;
  result.approvedPct = measured.length ? result.approvedJobs / measured.length : null;
  const eligible = stats.filter(s => s != null && s.oneShot !== null);
  const passes = stats.filter(s => s != null && s.passesKnown);
  const durations = jobs.filter(d => d.completed_at !== null);
  result.oneShotPct = eligible.length ? eligible.filter(s => s!.oneShot).length / eligible.length : null;
  result.avgPasses = passes.length ? passes.reduce((sum, s) => sum + s!.passes, 0) / passes.length : null;
  result.avgDurationMs = durations.length ? durations.reduce((sum, d) => sum + d.completed_at! - d.dispatched_at, 0) / durations.length : null;
  result.stoppedJobs = jobs.filter(d => d.status === "timed_out" || d.conclusion === "ended_without_callback" || d.conclusion === "workflow_cancelled").length;
  return result;
}

type CallTotals = Pick<ModelAggregate, "tokensIn" | "tokensOut" | "costUsd" | "estimatedCostUsd" | "listPriceCostUsd" | "listPriceMissingCalls" | "tierUnknownCalls">;
function addCallTotals(totals: CallTotals, parsed: ParsedInvocationUsage, prices: readonly ModelPriceRates[]) {
  const call = parsed.invocation;
  totals.tokensIn = addCost(totals.tokensIn, call.tokensIn);
  totals.tokensOut = addCost(totals.tokensOut, call.tokensOut);
  // Every call, reported or not, contributes to the list-price estimate and its counters.
  const estimate = estimateCallCost({ ...call, requestUsage: parsed.requestUsage }, prices);
  if (estimate.costUsd !== null) totals.listPriceCostUsd = addCost(totals.listPriceCostUsd, estimate.costUsd);
  if (estimate.reason === "no-price" || estimate.reason === "no-tokens") totals.listPriceMissingCalls++;
  if (estimate.reason === "tier-unknown") totals.tierUnknownCalls++;
  if (call.costStatus === "reported") totals.costUsd = addCost(totals.costUsd, call.costUsd);
  else totals.estimatedCostUsd = addCost(totals.estimatedCostUsd, estimate.costUsd);
}

// ---- getFleetReport ----

export function getFleetReport(opts: { days?: number; repo?: string } = {}, prices: readonly ModelPriceRates[] = []): FleetReport {
  const days = opts.days ?? 30;
  const since = Date.now() - days * 24 * 60 * 60 * 1000;
  const repoFilter = opts.repo ?? null;
  const db = getDb();

  const dispatches = db
    .prepare(
      `SELECT id, issue_id, issue_identifier, repo, dispatched_at, phase, status, dispatch_id, completed_at, conclusion
       FROM dispatch_log
       WHERE dispatched_at >= ?
         AND repo IS NOT NULL
         AND repo NOT LIKE 'test-org/%'
         AND (? IS NULL OR repo = ?)
       ORDER BY dispatched_at ASC`,
    )
    .all(since, repoFilter, repoFilter) as FleetDispatchRow[];

  // Select calls through the same dispatch window, excluding orphan and legacy calls.
  const calls = db.prepare(`SELECT a.* FROM model_invocation_attribution a
    WHERE EXISTS (SELECT 1 FROM dispatch_log d WHERE d.dispatch_id = a.dispatch_id
      AND d.dispatched_at >= ? AND d.repo IS NOT NULL AND d.repo NOT LIKE 'test-org/%'
      AND (? IS NULL OR d.repo = ?)) ORDER BY a.rowid
  `).all(since, repoFilter, repoFilter) as Parameters<typeof toInvocation>[0][];

  // Size per issue from its own newest merge capture. pr_merge_capture is lazily
  // initialised, so an absent table leaves every issue with no size (`unknown`).
  const issueSizes = new Map<string, "small" | "medium" | "large" | null>();
  try {
    const captureRows = db
      .prepare(
        `SELECT issue_id, additions, deletions, changed_files
         FROM pr_merge_capture
         WHERE issue_id IS NOT NULL
         ORDER BY merged_at ASC`,
      )
      .all() as Array<{
        issue_id: string;
        additions: number | null;
        deletions: number | null;
        changed_files: number | null;
      }>;
    // Ascending merged_at means a later row overwrites an earlier one, so the
    // newest capture is the value kept regardless of insertion order.
    for (const row of captureRows) {
      issueSizes.set(row.issue_id, sizeClass(row.additions, row.deletions, row.changed_files));
    }
  } catch { /* pr_merge_capture is lazily initialised and may be absent. */ }

  const groups = new Map<string, { entry: ModelAggregate; dispatchIds: Set<string> }>();
  const modelGroup = (selection: Pick<ModelAggregate, "stage" | "agent" | "provider" | "model">) => {
    selection = {
      stage: cut(selection.stage), agent: cut(selection.agent),
      provider: cut(selection.provider), model: cut(selection.model),
    };
    const key = JSON.stringify([selection.stage, selection.agent, selection.provider, selection.model]);
    let group = groups.get(key);
    if (!group) {
      group = { dispatchIds: new Set(), entry: {
        stage: selection.stage, agent: selection.agent, provider: selection.provider, model: selection.model,
        calls: 0, failedCalls: 0, timedOutCalls: 0, tokensIn: null, tokensOut: null,
        costUsd: null, estimatedCostUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 0, tierUnknownCalls: 0,
        jobs: 0, oneShotPct: null, approvedJobs: null, approvedPct: null,
        avgPasses: null, avgDurationMs: null, stoppedJobs: null,
      } };
      groups.set(key, group);
    }
    return group;
  };
  const providerGroups = new Map<string, ProviderAggregate>();
  const addProviderUse = (model: string, rows: ProviderUseRow[] | null) => {
    for (const use of rows ?? []) {
      const key = JSON.stringify([model, use.provider]);
      let entry = providerGroups.get(key);
      if (!entry) {
        entry = { model, provider: use.provider, calls: 0, failedCalls: 0, recoveredCalls: 0, tokensIn: null, tokensOut: null, costUsd: null, generationMs: null };
        providerGroups.set(key, entry);
      }
      entry.calls += use.calls;
      if (use.status !== 200) entry.failedCalls += use.calls;
      if (use.recovered) entry.recoveredCalls += use.calls;
      if (use.tokensIn !== null) entry.tokensIn = (entry.tokensIn ?? 0) + use.tokensIn;
      if (use.tokensOut !== null) entry.tokensOut = (entry.tokensOut ?? 0) + use.tokensOut;
      if (use.costUsd !== null) entry.costUsd = (entry.costUsd ?? 0) + use.costUsd;
      if (use.generationMs !== null) entry.generationMs = (entry.generationMs ?? 0) + use.generationMs;
    }
  };
  for (const row of calls) {
    const group = modelGroup(row);
    group.dispatchIds.add(row.dispatch_id);
    const a = group.entry;
    a.calls++;
    if (row.status === "failed") a.failedCalls++;
    if (row.status === "timed_out") a.timedOutCalls++;
    const parsed = toInvocationWithUsage(row);
    addCallTotals(a, parsed, prices);
    addProviderUse(cut(row.model), parsed.providerUse);
  }
  const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const byProvider = Array.from(providerGroups.values()).sort((a, b) =>
    compareText(a.model, b.model)
    || b.calls - a.calls
    || (a.provider === null ? (b.provider === null ? 0 : 1) : b.provider === null ? -1 : compareText(a.provider, b.provider)));
  // A frozen implementation selection can attribute a stopped job before its first call.
  // Any real call remains authoritative, even when it belongs to another stage.
  const calledDispatchIds = new Set(calls.map(row => row.dispatch_id));
  for (const dispatch of dispatches) {
    if (dispatch.phase !== "implementation") continue;
    if (dispatch.dispatch_id === null || calledDispatchIds.has(dispatch.dispatch_id)) continue;
    if (!(dispatch.status === "timed_out" || dispatch.conclusion === "ended_without_callback" || dispatch.conclusion === "workflow_cancelled")) continue;
    const snapshot = loadStoredSnapshot(dispatch.dispatch_id);
    if (!snapshot) continue;
    modelGroup({ stage: "implementation", ...snapshot.stages.implementation }).dispatchIds.add(dispatch.dispatch_id);
  }
  const byModel = Array.from(groups.values(), ({ entry, dispatchIds }) => {
    const jobs = dispatches.filter(d => d.dispatch_id !== null && dispatchIds.has(d.dispatch_id));
    entry.jobs = jobs.length;
    if (entry.stage === "implementation") {
      Object.assign(entry, implementationMetrics(db, jobs));
    }
    return entry;
  });

  const projects = new Map<string, { projectKey: string; stage: AbTestStageName; rows: Record<"first" | "second", Array<{
    job: FleetDispatchRow; issueId: string; chosen: number; reason?: string; selection: { provider: string; model: string } | null;
  }>> }>();
  const callsByDispatch = new Map<string, typeof calls>();
  for (const call of calls) {
    const rows = callsByDispatch.get(call.dispatch_id) ?? [];
    rows.push(call);
    callsByDispatch.set(call.dispatch_id, rows);
  }
  for (const job of dispatches) {
    if (!job.dispatch_id) continue;
    for (const stored of loadStoredAbTests(job.dispatch_id)) {
      const key = JSON.stringify([stored.projectKey, stored.stage]);
      let project = projects.get(key);
      if (!project) { project = { projectKey: stored.projectKey, stage: stored.stage, rows: { first: [], second: [] } }; projects.set(key, project); }
      const selection = loadStoredSnapshot(job.dispatch_id)?.stages[stored.stage] ?? null;
      project.rows[stored.row].push({ job, issueId: stored.issueId, chosen: stored.chosen, reason: stored.reason, selection });
    }
  }
  // Review-fix dispatches use synthetic issue IDs. Their admission scope retains
  // the PR identity even after completion, so resolve it through the tracker link.
  const issueIdForJob = (job: FleetDispatchRow): string => {
    if (!job.dispatch_id) return job.issue_id;
    // Every record of one run carries the same issue id.
    const stored = loadStoredAbTests(job.dispatch_id);
    if (stored.length > 0) return stored[0]!.issueId;
    const scope = readAdmission(job.dispatch_id)?.scope;
    return (scope?.kind === "pr"
      ? findLinkByPr(scope.repository, scope.prNumber)?.issue.trackerIssueId
      : undefined) ?? job.issue_id;
  };
  const snapshotProjectKeyStmt = db.prepare("SELECT project_key FROM run_agent_config_snapshots WHERE dispatch_id = ?");
  const storedProjectKey = (job: FleetDispatchRow): string | null => {
    if (!job.dispatch_id) return null;
    return (snapshotProjectKeyStmt.get(job.dispatch_id) as { project_key: string } | undefined)?.project_key ?? null;
  };
  // A retained issue identity may have planning retries; the earliest stored plan
  // in the entry is the first one that can explain a downstream outcome.
  const planStartsByProject = new Map<string, Map<string, number>>();
  for (const entry of projects.values()) {
    if (entry.stage !== "planning") continue;
    const byIssue = planStartsByProject.get(entry.projectKey) ?? new Map<string, number>();
    for (const row of [...entry.rows.first, ...entry.rows.second]) {
      if (row.job.phase !== "planning") continue;
      byIssue.set(row.issueId, Math.min(row.job.dispatched_at, byIssue.get(row.issueId) ?? Infinity));
    }
    planStartsByProject.set(entry.projectKey, byIssue);
  }
  const abTest = Array.from(projects.values(), ({ projectKey, stage, rows: project }) => {
    const stageCalls = (id: string) => (callsByDispatch.get(id) ?? []).filter(call => call.stage === stage);
    const aggregate = (rows: typeof project.first, expectedChosen: number): AbTestGroup => {
      const moved = new Set(rows.filter(({ job, selection, chosen, reason }) => {
        if (reason === "no-second-row" || chosen !== expectedChosen) return true;
        if (!selection) return false;
        // A call on another model or provider moves the issue, except the deliberate
        // other-row checks. Check the mismatch first, so a matching call is not parsed.
        return stageCalls(job.dispatch_id!).some(call => {
          if (call.model === selection.model && call.provider === selection.provider) return false;
          const { kind } = toInvocationWithUsage(call).invocation;
          return kind === null || !OTHER_ROW_CHECK_KINDS.has(kind);
        });
      }).map(row => row.issueId));
      const eligibleRows = rows.filter(row => !moved.has(row.issueId));
      const stageJobs = eligibleRows.map(row => row.job);
      // A planning result counts only implementation jobs in the same stored
      // project, dispatched no earlier than the issue's first plan for this entry,
      // and never a row that failed before it started.
      const planStarts = planStartsByProject.get(projectKey);
      const jobs = stage === "planning" ? dispatches.filter(job => {
        if (job.phase === "planning" || job.status === "dispatch-failed") return false;
        if (storedProjectKey(job) !== projectKey) return false;
        const issueId = issueIdForJob(job);
        const start = planStarts?.get(issueId);
        return start !== undefined && eligibleRows.some(row => row.issueId === issueId && row.job.repo === job.repo) &&
          job.dispatched_at >= start;
      }) : stageJobs;
      // Size parts split the group's own eligible issues, result jobs and stage
      // calls, so their issues, jobs and costs reconcile with the group's.
      const sizeKey = (issueId: string): AbTestSizeKey => issueSizes.get(issueId) ?? "unknown";
      const issueByJob = new Map<FleetDispatchRow, string>();
      for (const row of eligibleRows) issueByJob.set(row.job, row.issueId);
      const issueOfJob = (job: FleetDispatchRow): string =>
        stage === "planning" ? issueIdForJob(job) : issueByJob.get(job) ?? job.issue_id;
      const sizeKeys: AbTestSizeKey[] = ["small", "medium", "large", "unknown"];
      const sizeBuckets = Object.fromEntries(sizeKeys.map(key => [key, {
        issues: 0, jobs: [] as FleetDispatchRow[], stageJobs: [] as FleetDispatchRow[],
      }])) as Record<AbTestSizeKey, { issues: number; jobs: FleetDispatchRow[]; stageJobs: FleetDispatchRow[] }>;
      for (const issueId of new Set(eligibleRows.map(row => row.issueId)))
        sizeBuckets[sizeKey(issueId)].issues++;
      for (const row of eligibleRows) sizeBuckets[sizeKey(row.issueId)].stageJobs.push(row.job);
      for (const job of jobs) sizeBuckets[sizeKey(issueOfJob(job))].jobs.push(job);
      const bySize = Object.fromEntries(sizeKeys.map(key => {
        const bucket = sizeBuckets[key];
        const metrics = implementationMetrics(db, bucket.jobs);
        const partTotals: CallTotals = {
          costUsd: null, estimatedCostUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 0,
          tierUnknownCalls: 0, tokensIn: null, tokensOut: null,
        };
        const partIds = new Set(bucket.stageJobs.map(job => job.dispatch_id));
        for (const id of partIds) for (const row of stageCalls(id!)) addCallTotals(partTotals, toInvocationWithUsage(row), prices);
        return [key, {
          issues: bucket.issues,
          jobs: metrics.jobs,
          approvedJobs: metrics.approvedJobs,
          approvedPct: metrics.approvedPct,
          oneShotPct: metrics.oneShotPct,
          avgPasses: metrics.avgPasses,
          costUsd: partTotals.costUsd,
          listPriceCostUsd: partTotals.listPriceCostUsd,
          listPriceMissingCalls: partTotals.listPriceMissingCalls,
          tierUnknownCalls: partTotals.tierUnknownCalls,
        }];
      })) as Record<AbTestSizeKey, AbTestSize>;
      const completed = stageJobs.filter(job => job.completed_at !== null);
      const totals: CallTotals = {
        costUsd: null, estimatedCostUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 0, tierUnknownCalls: 0,
        tokensIn: null, tokensOut: null,
      };
      const ids = new Set(stageJobs.map(job => job.dispatch_id));
      const kinds = new Map<string | null, { entry: AbTestKind & Pick<CallTotals, "estimatedCostUsd">; ids: Set<string> }>();
      for (const id of ids) for (const row of stageCalls(id!)) {
        const parsed = toInvocationWithUsage(row);
        const call = parsed.invocation;
        const kind = call.kind;
        let bucket = kinds.get(kind);
        if (!bucket) {
          bucket = { ids: new Set(), entry: {
            kind, jobs: 0, calls: 0, failedCalls: 0, timedOutCalls: 0,
            tokensIn: null, tokensOut: null, cacheReadTokens: null, cacheCreationTokens: null,
            costUsd: null, estimatedCostUsd: null, listPriceCostUsd: null,
            listPriceMissingCalls: 0, tierUnknownCalls: 0, requests: null, durationMs: null,
          } };
          kinds.set(kind, bucket);
        }
        bucket.ids.add(row.dispatch_id);
        const entry = bucket.entry;
        entry.calls++;
        if (row.status === "failed") entry.failedCalls++;
        if (row.status === "timed_out") entry.timedOutCalls++;
        addCallTotals(entry, parsed, prices);
        entry.cacheReadTokens = addCost(entry.cacheReadTokens, call.cacheReadTokens);
        entry.cacheCreationTokens = addCost(entry.cacheCreationTokens, call.cacheCreationTokens);
        entry.durationMs = addCost(entry.durationMs, call.durationMs);
        entry.requests = addCost(entry.requests, call.requests);
      }
      const sortedKinds = [...kinds.values()].sort((a, b) =>
        a.entry.kind === null ? (b.entry.kind === null ? 0 : 1) :
          b.entry.kind === null ? -1 : a.entry.kind < b.entry.kind ? -1 : a.entry.kind > b.entry.kind ? 1 : 0);
      const caches = { cacheReadTokens: null as number | null, cacheCreationTokens: null as number | null };
      const byKind = sortedKinds.map(({ entry, ids }) => {
        entry.jobs = ids.size;
        for (const field of ["tokensIn", "tokensOut", "costUsd", "listPriceCostUsd", "estimatedCostUsd"] as const)
          totals[field] = addCost(totals[field], entry[field]);
        totals.listPriceMissingCalls += entry.listPriceMissingCalls;
        totals.tierUnknownCalls += entry.tierUnknownCalls;
        for (const field of ["cacheReadTokens", "cacheCreationTokens"] as const)
          caches[field] = addCost(caches[field], entry[field]);
        const { estimatedCostUsd: _, ...result } = entry;
        return result;
      });
      const labels = (field: "provider" | "model") => {
        const values = new Set(eligibleRows.map(row => row.selection?.[field] ?? null));
        return values.size === 1 ? cut([...values][0] ?? "") || null : null;
      };
      // Every stored selection among the eligible rows, distinct by the normalized model
      // alone, with the providers it ran on, the rows, stage jobs and result jobs that
      // belong to it. Keying by model gives one part per model even when that model ran on
      // two providers; a row with no stored selection belongs to no part.
      const selectionBuckets = new Map<string, {
        model: string; providers: Set<string>; jobs: number;
        issueIds: Set<string>; stageJobs: FleetDispatchRow[]; resultJobs: FleetDispatchRow[];
      }>();
      for (const row of eligibleRows) {
        if (!row.selection) continue;
        const provider = cut(row.selection.provider);
        const model = cut(row.selection.model);
        const key = model;
        let entry = selectionBuckets.get(key);
        if (!entry) {
          entry = { model, providers: new Set(), jobs: 0, issueIds: new Set(), stageJobs: [], resultJobs: [] };
          selectionBuckets.set(key, entry);
        }
        entry.providers.add(provider);
        entry.jobs++;
        entry.issueIds.add(row.issueId);
        entry.stageJobs.push(row.job);
      }
      // Split the group's own result jobs into the same buckets. Implementation and
      // review result jobs are their row's job; a planning result job belongs to the
      // plan row that governed it: the newest plan for its issue and repository at or
      // before it, or the earliest such plan when none precedes it. A governing row
      // with no stored selection leaves the job in the group total only.
      if (stage === "planning") {
        const planRows = new Map<string, typeof eligibleRows>();
        for (const row of eligibleRows) {
          if (row.job.phase !== "planning") continue;
          const key = JSON.stringify([row.issueId, row.job.repo]);
          const list = planRows.get(key) ?? [];
          list.push(row);
          planRows.set(key, list);
        }
        for (const job of jobs) {
          const candidates = planRows.get(JSON.stringify([issueIdForJob(job), job.repo]));
          if (!candidates || candidates.length === 0) continue;
          let governing: (typeof eligibleRows)[number] | undefined;
          for (const candidate of candidates) {
            if (candidate.job.dispatched_at <= job.dispatched_at
              && (!governing || candidate.job.dispatched_at > governing.job.dispatched_at)) governing = candidate;
          }
          if (!governing) governing = candidates.reduce((a, b) => (b.job.dispatched_at < a.job.dispatched_at ? b : a));
          if (!governing.selection) continue;
          selectionBuckets.get(cut(governing.selection.model))?.resultJobs.push(job);
        }
      } else {
        for (const row of eligibleRows) {
          if (!row.selection) continue;
          selectionBuckets.get(cut(row.selection.model))?.resultJobs.push(row.job);
        }
      }
      const providerLabel = (providers: Set<string>) => [...providers].sort(compareText).join(", ");
      const selections = [...selectionBuckets.values()].sort((a, b) =>
        b.jobs - a.jobs || compareText(providerLabel(a.providers), providerLabel(b.providers)) || compareText(a.model, b.model)).map(bucket => {
        const metrics = implementationMetrics(db, bucket.resultJobs);
        const partTotals: CallTotals = {
          costUsd: null, estimatedCostUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 0,
          tierUnknownCalls: 0, tokensIn: null, tokensOut: null,
        };
        const partIds = new Set(bucket.stageJobs.map(job => job.dispatch_id));
        for (const id of partIds) for (const row of stageCalls(id!)) addCallTotals(partTotals, toInvocationWithUsage(row), prices);
        const partCompleted = bucket.stageJobs.filter(job => job.completed_at !== null);
        const providers = [...bucket.providers].sort(compareText);
        return {
          provider: providerLabel(bucket.providers), providers, model: bucket.model, jobs: bucket.jobs,
          results: {
            issues: bucket.issueIds.size,
            stageJobs: bucket.stageJobs.length,
            stageAvgDurationMs: partCompleted.length
              ? partCompleted.reduce((sum, job) => sum + job.completed_at! - job.dispatched_at, 0) / partCompleted.length
              : null,
            jobs: metrics.jobs,
            oneShotPct: metrics.oneShotPct,
            approvedJobs: metrics.approvedJobs,
            approvedPct: metrics.approvedPct,
            avgPasses: metrics.avgPasses,
            avgDurationMs: metrics.avgDurationMs,
            stoppedJobs: metrics.stoppedJobs,
            costUsd: partTotals.costUsd,
            estimatedCostUsd: partTotals.estimatedCostUsd,
            tokensIn: partTotals.tokensIn,
            tokensOut: partTotals.tokensOut,
          },
        };
      });
      return { provider: labels("provider"), model: labels("model"), selections,
        issues: new Set(rows.map(row => row.issueId)).size, movedIssues: moved.size,
        ...implementationMetrics(db, jobs), ...totals, ...caches, byKind, bySize, stageJobs: stageJobs.length,
        stageAvgDurationMs: completed.length ? completed.reduce((sum, job) => sum + job.completed_at! - job.dispatched_at, 0) / completed.length : null };
    };
    return { projectKey, stage, first: aggregate(project.first, 0), second: aggregate(project.second, 1) };
  });

  // --- Per-repo aggregates ---

  const repoMap = new Map<
    string,
    {
      jobs: number;
      issueSet: Set<string>;
      completed: number;
      failed: number;
      totalPasses: number;
      passCount: number;
      totals: CallTotals;
    }
  >();

  const implDispatches = dispatches.filter((d) => d.phase !== "planning");

  for (const d of dispatches) {
    if (!repoMap.has(d.repo)) {
      repoMap.set(d.repo, {
        jobs: 0,
        issueSet: new Set(),
        completed: 0,
        failed: 0,
        totalPasses: 0,
        passCount: 0,
        totals: { tokensIn: null, tokensOut: null, costUsd: null, estimatedCostUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 0, tierUnknownCalls: 0 },
      });
    }
    const agg = repoMap.get(d.repo)!;
    agg.jobs++;
    agg.issueSet.add(d.issue_identifier ?? d.issue_id);
    if (d.status === "completed") agg.completed++;
    if (d.status === "failed" || d.status === "review_failed") agg.failed++;
  }

  for (const d of implDispatches) {
    const agg = repoMap.get(d.repo);
    if (!agg) continue;
    const stats = jobPassStats(db, d.id);
    if (stats) {
      // passesKnown: false is the post-push-review-only synthetic fallback's placeholder
      // passes: 0 — excluded here the same way oneShot: null is excluded from its own
      // denominator below, so it doesn't drag avgPasses toward zero (BAC-27201 round 2).
      if (stats.passesKnown) {
        agg.totalPasses += stats.passes;
        agg.passCount++;
      }
    }
  }

  // The repo cost uses the same call rows as byModel, so both tables agree. Every
  // phase counts, planning included; the window above guarantees each call has one repo.
  const repoByDispatchId = new Map<string, string>();
  for (const d of dispatches) {
    if (d.dispatch_id !== null) repoByDispatchId.set(d.dispatch_id, d.repo);
  }
  for (const row of calls) {
    const repo = repoByDispatchId.get(row.dispatch_id);
    if (repo === undefined) continue;
    const agg = repoMap.get(repo);
    if (!agg) continue;
    addCallTotals(agg.totals, toInvocationWithUsage(row), prices);
  }

  // Merged count per repo
  let mergedByRepoRows: Array<{ repo: string; cnt: number }> = [];
  try {
    mergedByRepoRows = db
      .prepare(
        `SELECT dl.repo, COUNT(DISTINCT dl.issue_identifier) as cnt
         FROM dispatch_log dl
         WHERE dl.dispatched_at >= ?
           AND dl.repo IS NOT NULL AND dl.repo NOT LIKE 'test-org/%'
           AND (? IS NULL OR dl.repo = ?)
           AND dl.issue_identifier IS NOT NULL
           AND dl.phase != 'planning'
           AND EXISTS (
             SELECT 1 FROM reconciliation_queue rq
             WHERE rq.issue_identifier = dl.issue_identifier
               AND rq.status = 'dispatched'
           )
         GROUP BY dl.repo`,
      )
      .all(since, repoFilter, repoFilter) as typeof mergedByRepoRows;
  } catch { /* table absent */ }

  // Finished feature-node parents have no queue row: they carry a roll-up marker. Take the
  // distinct issues of the window with no `dispatched` row (so one that has one is not counted
  // twice) and add each whose marker exists.
  let unmergedPairs: Array<{ repo: string; issue_identifier: string }> = [];
  try {
    unmergedPairs = db
      .prepare(
        `SELECT DISTINCT dl.repo, dl.issue_identifier
         FROM dispatch_log dl
         WHERE dl.dispatched_at >= ?
           AND dl.repo IS NOT NULL AND dl.repo NOT LIKE 'test-org/%'
           AND (? IS NULL OR dl.repo = ?)
           AND dl.issue_identifier IS NOT NULL
           AND dl.phase != 'planning'
           AND NOT EXISTS (
             SELECT 1 FROM reconciliation_queue rq
             WHERE rq.issue_identifier = dl.issue_identifier
               AND rq.status = 'dispatched'
           )`,
      )
      .all(since, repoFilter, repoFilter) as typeof unmergedPairs;
  } catch { /* reconciliation_queue absent */ }

  const mergedByRepo = new Map<string, number>();
  for (const r of mergedByRepoRows) mergedByRepo.set(r.repo, r.cnt);
  for (const p of unmergedPairs) {
    if (hasHandledRollUp(p.repo, p.issue_identifier)) {
      mergedByRepo.set(p.repo, (mergedByRepo.get(p.repo) ?? 0) + 1);
    }
  }

  const byRepo: RepoAggregate[] = [];
  for (const [repo, agg] of repoMap) {
    byRepo.push({
      repo,
      jobs: agg.jobs,
      issues: agg.issueSet.size,
      completed: agg.completed,
      failed: agg.failed,
      merged: mergedByRepo.get(repo) ?? 0,
      avgPasses: agg.passCount > 0 ? agg.totalPasses / agg.passCount : null,
      costUsd: agg.totals.costUsd,
      estimatedCostUsd: agg.totals.estimatedCostUsd,
    });
  }

  // --- Fleet-level one-shot / eventual ---

  // Count distinct issues for eventualPct denominator
  const issueKeys = new Set<string>();
  for (const d of implDispatches) issueKeys.add(d.issue_identifier ?? d.issue_id);
  const totalIssues = issueKeys.size;

  // oneShotPct: one row per implement dispatch, matching SQL §2 (FROM impl_jobs WHERE iterations IS NOT NULL).
  // Every dispatch with a determinable review.1 outcome counts — including re-dispatches of the same issue.
  let oneShotCount = 0;
  let oneShotEligible = 0;
  const approvedIssues = new Set<string>();

  for (const d of implDispatches) {
    const stats = jobPassStats(db, d.id);
    if (stats === null) continue;
    if (stats.oneShot !== null) {
      oneShotEligible++;
      if (stats.oneShot) oneShotCount++;
    }
    if (stats.approved) approvedIssues.add(d.issue_identifier ?? d.issue_id);
  }

  const eventualCount = approvedIssues.size;
  const oneShotPct = oneShotEligible > 0 ? oneShotCount / oneShotEligible : null;
  const eventualPct = totalIssues > 0 ? eventualCount / totalIssues : null;

  // --- Planning cohort ---

  // Track earliest planning dispatch per issue.
  // Each impl dispatch is classified individually: planned = planning preceded *this* dispatch (SQL §3).
  const planningByIssue = new Map<string, number>();
  for (const d of dispatches) {
    if (d.phase !== "planning") continue;
    const key = d.issue_identifier ?? d.issue_id;
    const prev = planningByIssue.get(key);
    if (prev === undefined || d.dispatched_at < prev) planningByIssue.set(key, d.dispatched_at);
  }

  function cohortFor(planned: boolean): PlanningCohort {
    let jobs = 0;
    let eligibleJobs = 0;
    let passEligibleJobs = 0;
    let oneShotEligibleJobs = 0;
    let oneShotC = 0;
    let totalPassesC = 0;
    let totalCostC: number | null = null;
    // Issue key → the repo of its dispatch, so a roll-up marker can be looked up per issue.
    const cohortIssues = new Map<string, string>();

    for (const d of implDispatches) {
      const key = d.issue_identifier ?? d.issue_id;
      const planAt = planningByIssue.get(key);
      if ((planAt !== undefined && planAt <= d.dispatched_at) !== planned) continue;
      jobs++;
      cohortIssues.set(key, d.repo);

      const stats = jobPassStats(db, d.id);
      if (stats) {
        eligibleJobs++;
        // passesKnown: false is the post-push-review-only synthetic fallback's placeholder
        // passes: 0 — excluded from avgPasses the same way oneShot: null is excluded from
        // its own denominator just below (BAC-27201 round 2). avgCostUsd's denominator
        // (eligibleJobs) is deliberately unaffected: that job's cost is real.
        if (stats.passesKnown) {
          passEligibleJobs++;
          totalPassesC += stats.passes;
        }
        if (stats.costUsd != null) totalCostC = (totalCostC ?? 0) + stats.costUsd;
        // Only count in one-shot denominator when first-pass approval is determinable.
        if (stats.oneShot !== null) {
          oneShotEligibleJobs++;
          if (stats.oneShot) oneShotC++;
        }
      }
    }

    let mergedC = 0;
    for (const [key, issueRepo] of cohortIssues) {
      let hasRow = false;
      try {
        const row = db
          .prepare(`SELECT 1 FROM reconciliation_queue WHERE issue_identifier = ? AND status = 'dispatched' LIMIT 1`)
          .get(key);
        hasRow = row !== undefined;
      } catch { /* absent */ }
      // Outside the catch, so a marker read error is not mistaken for an absent table.
      if (hasRow || hasHandledRollUp(issueRepo, key)) mergedC++;
    }

    return {
      jobs,
      oneShotPct: oneShotEligibleJobs > 0 ? oneShotC / oneShotEligibleJobs : null,
      avgPasses: passEligibleJobs > 0 ? totalPassesC / passEligibleJobs : null,
      avgCostUsd: eligibleJobs > 0 && totalCostC != null ? totalCostC / eligibleJobs : null,
      mergedPct: cohortIssues.size > 0 ? mergedC / cohortIssues.size : null,
    };
  }

  // --- Escape rate ---

  let escapeRate: number | null = null;
  try {
    const escRow = db
      .prepare(
        `SELECT COUNT(*) as total, SUM(review_escape) as escaped
         FROM pr_merge_capture pmc
         WHERE pmc.repo IS NOT NULL AND pmc.repo NOT LIKE 'test-org/%'
           AND pmc.capture_rule >= 2 AND pmc.approval_ts IS NOT NULL
           AND (? IS NULL OR pmc.repo = ?)
           AND EXISTS (
             SELECT 1 FROM dispatch_log dl
             WHERE dl.issue_id = pmc.issue_id AND dl.dispatched_at >= ?
           )`,
      )
      .get(repoFilter, repoFilter, since) as { total: number; escaped: number | null } | undefined;
    if (escRow && escRow.total > 0) {
      escapeRate = (escRow.escaped ?? 0) / escRow.total;
    }
  } catch { /* pr_merge_capture absent */ }

  // --- Runaways ---

  const FAILURE_STATUSES = new Set(["failed", "timed_out"]);

  interface RunawaySummary {
    issue_identifier: string;
    repo: string;
    dispatches: number;
  }

  let runawayRows: RunawaySummary[] = [];
  try {
    runawayRows = db
      .prepare(
        `SELECT dl.issue_identifier, dl.repo, COUNT(*) as dispatches
         FROM dispatch_log dl
         WHERE dl.dispatched_at >= ?
           AND dl.issue_identifier IS NOT NULL
           AND dl.repo IS NOT NULL AND dl.repo NOT LIKE 'test-org/%'
           AND (? IS NULL OR dl.repo = ?)
           AND NOT EXISTS (
             SELECT 1 FROM reconciliation_queue rq
             WHERE rq.issue_identifier = dl.issue_identifier
           )
         GROUP BY dl.issue_identifier
         ORDER BY COUNT(*) DESC`,
      )
      .all(since, repoFilter, repoFilter) as RunawaySummary[];
  } catch { /* reconciliation_queue absent */ }

  const runaways: FleetReport["runaways"] = [];
  for (const r of runawayRows) {
    // Get per-dispatch statuses ordered by time to compute consecutive trailing failures
    const statusRows = db
      .prepare(
        `SELECT status FROM dispatch_log
         WHERE issue_identifier = ? AND dispatched_at >= ?
         ORDER BY dispatched_at ASC`,
      )
      .all(r.issue_identifier, since) as Array<{ status: string }>;

    let consecutive = 0;
    for (let i = statusRows.length - 1; i >= 0; i--) {
      if (FAILURE_STATUSES.has(statusRows[i]!.status)) consecutive++;
      else break;
    }

    if (r.dispatches >= 3 || consecutive >= 3) {
      // A finished feature-node parent's roll-up marker counts as merged, so it is not a runaway.
      if (hasHandledRollUp(r.repo, r.issue_identifier)) continue;
      runaways.push({
        issueIdentifier: r.issue_identifier,
        repo: r.repo,
        dispatches: r.dispatches,
        consecutiveFailures: consecutive,
      });
    }
  }

  return {
    byRepo,
    byModel,
    byProvider,
    abTest,
    oneShotPct,
    eventualPct,
    planning: { planned: cohortFor(true), unplanned: cohortFor(false) },
    escapeRate,
    runaways,
    dataStartsAt: dispatches[0]?.dispatched_at ?? null,
  };
}

export interface ReviewerScore {
  source: string;
  total: number;
  fixed: number;
  rejected: number;
  deferred: number;
  ignored: number;
  rejectedRate: number;
}

/** First-seen cohort; active open findings contribute to total but not ignored. */
export function getReviewerScorecard(opts: { days?: number; repo?: string } = {}): ReviewerScore[] {
  const now = Date.now();
  const since = now - (opts.days ?? 30) * 86_400_000;
  const db = getDb();
  const hasMergeCapture = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pr_merge_capture'").get();
  const merged = hasMergeCapture
    ? "EXISTS (SELECT 1 FROM pr_merge_capture m WHERE m.repo = f.repo AND m.pr_number = f.pr_number AND m.merged_at IS NOT NULL AND m.merged_at <= @now)"
    : "0";
  const rows = db.prepare(`
    SELECT source, COUNT(*) AS total,
      SUM(status = 'resolved' AND COALESCE(disposition = 'fixed', 0)) AS fixed,
      SUM(status = 'rejected') AS rejected,
      SUM(status = 'deferred') AS deferred,
      SUM((status = 'resolved' AND (disposition IS NULL OR disposition != 'fixed'))
        OR (status = 'open' AND ${merged})) AS ignored
    FROM review_findings f
    WHERE first_seen_at >= @since AND first_seen_at <= @now
      AND (@repo IS NULL OR repo = @repo)
    GROUP BY source ORDER BY source
  `).all({ since, now, repo: opts.repo ?? null }) as Omit<ReviewerScore, "rejectedRate">[];
  return rows.map(row => ({ ...row, rejectedRate: row.rejected / row.total }));
}
