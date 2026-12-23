import { getDb } from "./dedup.js";
import { ROLLUP_REVIEW_COMMENTER, rollupReviewExpectedHead } from "./comment-gapfill-queue.js";
import { resolveReviewerSelection } from "./config.js";
import { createImplementationRunIngressClient, type ImplementationRunIngressClient } from "./restate/implementation-run-client.js";
import { restateCanServe } from "./restate/status.js";
import { normalizeGithubActionsJobTimeoutMinutes } from "./github-actions-watchdog.js";
import crypto from "node:crypto";
import type { RepoMapping } from "./config.js";
import { resolvePrDispatchBudget } from "./config.js";
import type { DispatchFailureContext } from "./dispatch-failure.js";
import { gitHubAppErrorChecks, pointAtSetupChecks } from "./setup-checks/recheck.js";
import { canDispatch } from "./dispatch-gate.js";
import { isParked, claimPrBudgetNotice, parkIssue, prBudgetMarker, prBudgetParkMessage, prBudgetTrackerCommentOwed, releasePrBudgetNotice, type BreakerSubject } from "./dispatch-breaker.js";
import {
  checkAdmission,
  acquire as acquireAdmission,
  release as releaseAdmission,
} from "./dispatch-admission.js";
import { MAX_COMMENT_GAPFILL_REFUSALS, getCommentGapfillItem, recordCommentGapfillRefusal, claimPendingCommentGapfills, markCommentGapfillSubmitted, markCommentGapfillProcessed } from "./comment-gapfill-queue.js";
import { getLatestDispatchForPr, getLatestDispatchForIssueIdentifier, getInFlightJobs, type Job } from "./log.js";
import { findLinkByPr } from "./pr-links.js";
import { hasEphemeralFullAccessOptIn } from "./model-auth-contract.js";
import { checkForcedPathEligibility, resolveExecutionBackend, type RunnerMode } from "./runner-mode.js";
import { trackerAccounting as defaultTrackerAccounting, type TrackerAccounting } from "./job-accounting.js";
import { getPullRequestState, type DispatchResult } from "./github.js";
import type { RunCredentialsV1 } from "./run-config.js";
import { MAX_TASK_FINDINGS, formatTaskFinding, type ReviewFixTaskFinding } from "./review-fix-queue.js";
import {
  isManagedProject,
  prepareManagedDispatch,
  refusalText,
  type ManagedDispatchDecision,
} from "./managed-dispatch-auth.js";
import type { ModelAuthRuntime } from "./model-auth-runtime.js";
import { branchMatchesIssueIdentifier } from "./pipeline/branch-name.js";
import type { WorkflowCapabilities, WorkflowContract } from "./workflow-probe.js";

type ContractProbeResult = WorkflowContract | WorkflowCapabilities;

/**
 * Cap on the open-findings block. `commentInstruction` rides run_config (a workflow_dispatch
 * input) with no length cap of its own, so the block carries one.
 */
export const MAX_COMMENT_FINDINGS_BLOCK_CHARS = 12_000;

/**
 * The operator instruction for an `/ai-implement` run: the comment's own text, followed by
 * the PR's open review findings. A human's inline comment is recorded in the ledger and
 * waits for a run, and the agent cannot read the PR itself, so without this block those
 * comments never reach an `/ai-implement` run. Each finding is rendered whole under its
 * `finding_key`, so the agent's `fixed` / `invalid` disposition resolves it and every
 * other finding stays open for the next fix run. A finding that would push the block over
 * its cap is left out (still open), never clipped.
 */
export function buildCommentGapfillInstruction(
  instruction: string,
  findings: ReviewFixTaskFinding[],
): string | undefined {
  const text = instruction.trim();
  if (findings.length === 0) return text || undefined;

  const sections: string[] = [
    "## Open review findings on this PR",
    text
      ? "Reviewers left these findings on the PR and they are not yet resolved. Address them unless the instruction above says otherwise."
      : "Reviewers left these findings on the PR and they are not yet resolved. Address them.",
  ];
  let size = sections.join("\n\n").length;
  let included = 0;
  for (const finding of findings.slice(0, MAX_TASK_FINDINGS)) {
    const rendered = formatTaskFinding(finding);
    if (size + 2 + rendered.length > MAX_COMMENT_FINDINGS_BLOCK_CHARS) continue;
    sections.push(rendered);
    size += 2 + rendered.length;
    included += 1;
  }
  const omitted = findings.length - included;
  if (omitted > 0) {
    sections.push(`${omitted} more open finding${omitted === 1 ? " was" : "s were"} left out of this run; ${omitted === 1 ? "it stays" : "they stay"} open for a later fix run.`);
  }

  const block = sections.join("\n\n");
  return text ? `${text}\n\n${block}` : block;
}

/** Row fields for tracker kind and issue URL; a lookup failure never blocks the job row. */
export async function gapfillAccounting(
  opts: Pick<DrainCommentGapfillsInput, "trackerAccounting">,
  mapping: RepoMapping,
  issue: { issueId: string; issueIdentifier?: string | null; issueTitle?: string | null },
): Promise<TrackerAccounting> {
  const ref = { id: issue.issueId, identifier: issue.issueIdentifier, title: issue.issueTitle };
  try {
    if (opts.trackerAccounting) return await opts.trackerAccounting(mapping, ref);
  } catch (err) {
    console.error(`[comment-gapfill] tracker accounting lookup failed for ${issue.issueId}:`, err);
  }
  return defaultTrackerAccounting(mapping, null, ref);
}

export interface DrainCommentGapfillsInput {
  implementationRun?: Pick<ImplementationRunIngressClient, "submit">;
  restateCanServe?: () => boolean;
  getMappings(): Record<string, RepoMapping>;
  runnerMode: RunnerMode;
  notifyType: string;
  notifyWebhookUrl: string | null;
  runnerCallbackBaseUrl: string | null;
  runnerTokenSecret: string | null;
  getInstallationToken(owner: string): Promise<string>;
  /** Token scoped to the target repository alone; the only token a Fly or local child runner boots with. */
  getTargetRepoToken(owner: string, repo: string): Promise<string>;
  getInstallationId(owner: string): Promise<number>;
  resolveRunnerImage(mapping: RepoMapping, ghToken: string): Promise<string | undefined>;
  checkContract(opts: { owner: string; repo: string; workflowFile: string; token: string; ref: string }): Promise<ContractProbeResult>;
  dispatch(token: string, mapping: RepoMapping, inputs: Record<string, string | undefined>, opts?: { returnRunDetails?: boolean }): Promise<DispatchResult>;
  postComment(token: string, owner: string, repo: string, prNumber: number, body: string): Promise<void>;
  /** The PR's comments, so the budget notice skips one that already reached GitHub. Must throw on an unreadable list. */
  listPrComments(token: string, owner: string, repo: string, prNumber: number): Promise<Array<{ body: string }>>;
  postTrackerComment(mapping: RepoMapping, issueId: string, body: string): Promise<void>;
  /** Tracker kind and issue URL for the job row; absent, the row keeps the kind and a null URL. */
  trackerAccounting?(mapping: RepoMapping, issue: { id: string; identifier?: string | null; title?: string | null }): Promise<TrackerAccounting>;
  onDispatchFailure(failure: { status: number; error?: string }, notifyType: string, notifyWebhookUrl: string | null, ctx: DispatchFailureContext): Promise<void>;
  // Fly Machines config
  flySessionsToken: string | null;
  flySessionsApp: string | null;
  flySessionsRegion: string | null;
  flyOrchestratorApp: string | null;
  tenantId: string | null;
  anthropicApiKey: string | null;
  claudeOAuthToken: string | null;
  sessionImage: string;
  localRunnerImage?: string;
  localRunnerOrchestratorUrl?: string | null;
  /** Typed trusted-preparation seam (AII-958): private credentials for GHA gap-fill dispatch.
   *  Requires supportsPrivateRunConfig at the exact workflow/ref or the item fails pre-launch. */
  getTrustedCredentials?(item: { owner: string; repo: string; prNumber: number }): RunCredentialsV1 | undefined;
  /** Model-auth runtime for opted-in projects. Absent, an opted-in item is refused as `phase_not_wired`. */
  modelAuthRuntime?: ModelAuthRuntime;
}

type GapfillAdmission = Extract<ReturnType<typeof acquireAdmission>, { ok: true }>;

function releaseGapfillAdmission(admission: GapfillAdmission): void {
  releaseAdmission(admission.record.dispatchId, admission.record.lifecycleOwner, admission.record.generation, "launch_rejected");
}

/**
 * Managed-dispatch decision for an admitted item. Opted-out projects resolve to `legacy` without
 * touching the runtime. Any non-launch decision releases the admission, fails the item on `refuse`
 * (and leaves it pending otherwise), and resolves to null so the caller `continue`s.
 * Restate supplies its settlement hook and owns admission release in its workflow.
 * Legacy callers omit the hook and retain shared admission release semantics.
 */
export async function resolveManagedDecision(
  opts: Pick<DrainCommentGapfillsInput, "modelAuthRuntime">,
  item: { id: number },
  req: { dispatchId: string; projectKey: string; backend: "local-docker" | "fly-machines" | "github-actions"; owner: string; repo: string; workflowFile: string },
  admission: GapfillAdmission,
  identifier: string,
  beforeNonLaunch?: (decision: Exclude<ManagedDispatchDecision, { kind: "legacy" | "launch" }>) => void,
): Promise<Extract<ManagedDispatchDecision, { kind: "legacy" | "launch" }> | null> {
  if (!isManagedProject(req.projectKey, req.dispatchId)) return { kind: "legacy" };
  let decision: ManagedDispatchDecision;
  if (!opts.modelAuthRuntime) {
    decision = { kind: "refuse", category: "configuration-error", code: "phase_not_wired" };
  } else {
    try {
      decision = await prepareManagedDispatch(req, opts.modelAuthRuntime);
    } catch (err) {
      if (!beforeNonLaunch) releaseGapfillAdmission(admission);
      throw err;
    }
  }
  console.log(`[comment-gapfill] Managed dispatch for ${identifier}: ${decision.kind}${"code" in decision ? ` (${decision.code})` : ""}`);
  if (decision.kind === "legacy" || decision.kind === "launch") return decision;
  beforeNonLaunch?.(decision);
  if (!beforeNonLaunch) releaseGapfillAdmission(admission);
  console.log(`[comment-gapfill] ${refusalText(decision)} (${identifier})`);
  if (decision.kind === "refuse") markCommentGapfillProcessed(item.id, "failed");
  return null;
}

/** Grouping branch → the feature-node parent's identifier slug, or null for any other
 *  branch shape. `buildGroupingBranchName` emits ai-implement/<mode>/<slugified-key>;
 *  tracker keys (`ABC-123`) slugify losslessly to lowercase, so the slug IS the
 *  identifier up to case. */
export function parseGroupingBranchIdentifier(headRef: string | null): string | null {
  if (!headRef) return null;
  const m = /^ai-implement\/(?:feature|multi-issue)\/([A-Za-z0-9_-]+)$/.exec(headRef);
  return m ? m[1] : null;
}

/** Recover tracker identity for a grouping roll-up PR from its feature-node parent's
 *  latest dispatch, given the PR's head branch. Best-effort: any failure resolves to
 *  null and the caller refuses exactly as before. */
function resolveRollUpParentDispatch(
  owner: string,
  repo: string,
  prNumber: number,
  headRef: string | null,
): Job | null {
  try {
    const identifier = parseGroupingBranchIdentifier(headRef);
    if (!identifier) return null;
    const parentLog = getLatestDispatchForIssueIdentifier(owner, repo, identifier);
    if (!parentLog) {
      console.warn(
        `[comment-gapfill] PR #${prNumber} is a roll-up for ${identifier}, but no dispatch of that issue is in the log`,
      );
      return null;
    }
    console.log(
      `[comment-gapfill] PR #${prNumber} has no dispatch row; recovered identity from roll-up parent ${parentLog.issueIdentifier} (branch ${headRef})`,
    );
    return parentLog;
  } catch (err) {
    console.warn(`[comment-gapfill] roll-up fallback failed for PR #${prNumber}:`, err);
    return null;
  }
}

/** The PR's own run while it is still in flight: its row carries the branch identifier
 *  but no `pr_url` yet, so the PR-url lookup misses it. Newest in-flight row in this repo
 *  whose issue identifier matches the head branch; ended runs already have `pr_url`. */
function resolveInFlightDispatch(owner: string, repo: string, headRef: string | null): Job | null {
  if (!headRef) return null;
  const fullRepo = `${owner}/${repo}`;
  const matches = getInFlightJobs().filter(
    (job) => job.repo === fullRepo && branchMatchesIssueIdentifier(headRef, job.issueIdentifier ?? undefined),
  );
  return matches.length > 0 ? matches[matches.length - 1]! : null;
}

export async function notifyCommentGapfillSkipped(
  opts: Pick<DrainCommentGapfillsInput, "getInstallationToken" | "listPrComments" | "postComment">,
  itemId: number,
): Promise<void> {
  const item = getCommentGapfillItem(itemId);
  if (!item || item.status !== "skipped" || item.refusalCount < MAX_COMMENT_GAPFILL_REFUSALS || item.commentId <= 0 || item.commenter === ROLLUP_REVIEW_COMMENTER) return;
  const marker = `<!-- ai-implement:gapfill-refusal:${item.id} -->`;
  try {
    const token = await opts.getInstallationToken(item.owner);
    const comments = await opts.listPrComments(token, item.owner, item.repo, item.prNumber);
    if (!comments.some(c => c.body.includes(marker))) {
      await opts.postComment(token, item.owner, item.repo, item.prNumber,
        `${marker}\n@${item.commenter} AI-Implement stopped retrying your request after ${item.refusalCount} admission refusals. Last reason: ${item.lastRefusalReason}. Please post /ai-implement again when this condition clears.`);
    }
  } catch (err) {
    console.error(`[comment-gapfill] Failed to post refusal notice for item #${item.id}:`, err);
  }
}

/**
 * Fires whenever the gate returns `pr_budget` for a gap-fill dispatch, whoever
 * parked the row. Posts one PR comment per park (also when the breaker parked
 * first) and a tracker comment unless the breaker's trip comment already reached
 * the tracker, both best-effort. Never throws.
 */
export async function firePrBudgetPark(
  opts: Pick<DrainCommentGapfillsInput, "getInstallationToken" | "listPrComments" | "postComment" | "postTrackerComment">,
  mapping: RepoMapping,
  issueId: string,
  subject: BreakerSubject,
  owner: string,
  repo: string,
  prNumber: number,
  budget: number,
): Promise<void> {
  const newlyParked = parkIssue(issueId, "gap-analysis", "pr_budget", subject);
  const parkedAt = claimPrBudgetNotice(issueId, "gap-analysis");
  if (parkedAt == null) return;

  console.warn(
    newlyParked
      ? `[comment-gapfill] Parked PR #${prNumber} in ${owner}/${repo} at its dispatch budget (${budget}/24h)`
      : `[comment-gapfill] PR #${prNumber} in ${owner}/${repo} is at its dispatch budget (${budget}/24h); already parked, posting the budget notice`,
  );

  const body = prBudgetParkMessage(budget);
  const marker = prBudgetMarker(parkedAt);

  try {
    const ghToken = await opts.getInstallationToken(owner);
    // A previous tick of this park may have posted the comment and then failed on the tracker.
    // `listPrComments` must throw on an unreadable list, so a retry never posts blind.
    const existing = await opts.listPrComments(ghToken, owner, repo, prNumber);
    if (!existing.some((c) => c.body.includes(marker))) {
      await opts.postComment(ghToken, owner, repo, prNumber, `${marker}\n${body}`);
    }
  } catch (err) {
    console.error(`[comment-gapfill] Failed to post PR budget comment on ${owner}/${repo}#${prNumber}:`, err);
    // Give the claim back so the next tick retries the notice.
    releasePrBudgetNotice(issueId, "gap-analysis");
    return;
  }

  // The breaker's trip comment already told the tracker when it parked the row first.
  if (!prBudgetTrackerCommentOwed(issueId, "gap-analysis")) return;

  try {
    await opts.postTrackerComment(mapping, issueId, body);
  } catch (err) {
    console.error(`[comment-gapfill] Failed to post tracker comment for PR budget park (${issueId}):`, err);
    // Retry next tick; the PR comment's marker keeps that retry from posting it twice.
    releasePrBudgetNotice(issueId, "gap-analysis");
  }
}

export async function drainCommentGapfillQueue(opts: DrainCommentGapfillsInput): Promise<void> {
  const pending = claimPendingCommentGapfills();
  if (pending.length === 0) return;

  console.log(`[comment-gapfill] Processing ${pending.length} pending comment gap-fill(s)`);

  const teamRepoMap = opts.getMappings();

  for (const item of pending) {
    try {
      const fullRepo = `${item.owner}/${item.repo}`;

      const repoMappingEntries = Object.entries(teamRepoMap).filter(
        ([, mapping]) => `${mapping.owner}/${mapping.repo}` === fullRepo,
      );

      if (repoMappingEntries.length === 0) {
        console.warn(`[comment-gapfill] No mapping found for repo ${fullRepo}, skipping item #${item.id}`);
        markCommentGapfillProcessed(item.id, "skipped");
        continue;
      }

      // Share one read between terminal-state detection and branch identity recovery.
      // A failed read keeps the flow that existed before the terminal check: an item
      // with a dispatch log goes on to the gate, and an item without one gets the
      // "could not read" reply and ends `failed`, so it cannot be read again forever.
      // A token failure affects every row, so it leaves this row pending for the next tick.
      let ghToken: string;
      try {
        ghToken = await opts.getInstallationToken(item.owner);
      } catch (err) {
        // For the repository's project, or every project when several share the repository.
        const project = repoMappingEntries.length === 1 ? repoMappingEntries[0][0] : undefined;
        const pointer = pointAtSetupChecks({ ids: gitHubAppErrorChecks(err), project, cause: "github-read" });
        console.warn(`[comment-gapfill] could not get a token for ${fullRepo}; item #${item.id} stays pending${pointer}:`, err);
        continue;
      }
      let pr: Awaited<ReturnType<typeof getPullRequestState>> = null;
      try {
        pr = await getPullRequestState(ghToken, item.owner, item.repo, item.prNumber);
      } catch (err) {
        console.warn(`[comment-gapfill] could not read PR #${item.prNumber} in ${fullRepo}:`, err);
      }
      if (pr && (pr.merged || pr.state === "closed")) {
        const reason = pr.merged ? "pr_merged" : "pr_closed";
        getDb().prepare(`UPDATE comment_gapfill_queue SET status = 'skipped',
          last_refusal_reason = ?, processed_at = MAX(?, COALESCE(processed_at + 1, 0))
          WHERE id = ? AND status = 'pending'`).run(reason, Date.now(), item.id);
        console.log(`[comment-gapfill] Skipped item #${item.id} for PR #${item.prNumber}: ${reason}`);
        continue;
      }

      let prLog: Pick<Job, "issueId" | "issueIdentifier" | "teamKey"> | null =
        getLatestDispatchForPr(item.owner, item.repo, item.prNumber);
      if (!prLog) {
        // Link identity survives job pruning; all mapping and admission checks below
        // still apply, including the live GitHub terminal-state check above.
        const link = findLinkByPr(fullRepo, item.prNumber);
        if (link) prLog = {
          issueId: link.issue.trackerIssueId,
          issueIdentifier: link.issue.identifier,
          teamKey: link.issue.mappingKey,
        };
      }
      if (!prLog) {
        if (!pr) {
          await opts.postComment(
            ghToken, item.owner, item.repo, item.prNumber,
            "AI-Implement could not read this PR from GitHub just now, so it cannot tell which run it belongs to. Please repost the `/ai-implement` comment.",
          );
          markCommentGapfillProcessed(item.id, "failed");
          continue;
        }
        const headRef = pr.headRef;
        // Roll-up fallback: the top-of-tree feature→base PR is opened by merge-up, not
        // by a dispatch, so it has no row of its own — but its head branch encodes the
        // feature-node parent's key (ai-implement/<mode>/<key-slug>), and that parent's
        // own past dispatches carry the tracker identity this rail needs. The gap-fill
        // then runs against the roll-up PR's branch and reports against the parent.
        prLog = resolveRollUpParentDispatch(item.owner, item.repo, item.prNumber, headRef);
        // The PR's own run still in flight: canDispatch's in_flight refusal below leaves
        // the item pending, and a later drain retries it once the run sets pr_url.
        if (!prLog) prLog = resolveInFlightDispatch(item.owner, item.repo, headRef);
        if (!prLog && item.commenter === ROLLUP_REVIEW_COMMENTER) {
          console.log(`[comment-gapfill] Roll-up review for ${fullRepo} PR #${item.prNumber} skipped: no parent dispatch log`);
          markCommentGapfillProcessed(item.id, "skipped");
          continue;
        }
        if (!prLog) {
          console.warn(`[comment-gapfill] No dispatch log for ${fullRepo} PR #${item.prNumber}`);
          await opts.postComment(
            ghToken, item.owner, item.repo, item.prNumber,
            "AI-Implement has no record of this PR. Please trigger a new implementation run from the issue tracker first.",
          );
          markCommentGapfillProcessed(item.id, "failed");
          continue;
        }
      }

      const mappingEntry = repoMappingEntries.find(([key]) => key === prLog.teamKey)
        ?? (!prLog.teamKey && repoMappingEntries.length === 1 ? repoMappingEntries[0] : undefined);
      if (!mappingEntry) {
        console.warn(`[comment-gapfill] PR #${item.prNumber} in ${fullRepo} belongs to mapping ${prLog.teamKey}, but no matching mapping exists`);
        markCommentGapfillProcessed(item.id, "failed");
        continue;
      }

      const [scopeKey, mapping] = mappingEntry;
      if (mapping.paused) {
        console.log(`[comment-gapfill] Project ${fullRepo} is paused, skipping item #${item.id}`);
        markCommentGapfillProcessed(item.id, "skipped");
        continue;
      }

      if (mapping.ticketingProvider === "filesystem" && opts.runnerMode !== "local") {
        console.warn(`[comment-gapfill] Filesystem mapping ${scopeKey} requires RUNNER_MODE=local; skipping item #${item.id}`);
        markCommentGapfillProcessed(item.id, "skipped");
        continue;
      }

      const prBudget = resolvePrDispatchBudget(mapping);
      // The roll-up review is read-only and has its own bound (one row per head plus one
      // retry, and at most two children per PR), so it passes the run limit and the park.
      const humanRequested = item.commentId > 0 || item.commenter === ROLLUP_REVIEW_COMMENTER;
      const gateDecision = canDispatch({
        issueId: prLog.issueId,
        kind: "gap-fill",
        teamKey: scopeKey,
        maxInProgressAiIssues: mapping.maxInProgressAiIssues,
        prUrl: `https://github.com/${item.owner}/${item.repo}/pull/${item.prNumber}`,
        prDispatchBudget: prBudget,
        humanRequested,
      });
      // The dispatch log can detect work not represented by an admission yet.
      // Policy refusals must reach the shared preview and bounded refusal path.
      if (!gateDecision.ok && gateDecision.reason === "in_flight") {
        console.log(`[comment-gapfill] Deferring item #${item.id} for PR #${item.prNumber}: ${gateDecision.reason}`);
        continue;
      }

      const backend = resolveExecutionBackend(opts.runnerMode, mapping.executionMode);

      // AII-1437: an ephemeral full-access opt-in cannot run off GHA; defer rather than throw at launch.
      const pathEligibility = checkForcedPathEligibility(opts.runnerMode, mapping, true);
      if (!pathEligibility.eligible && hasEphemeralFullAccessOptIn(mapping.extraEnv)) {
        const pointer = pointAtSetupChecks({ ids: [pathEligibility.check], project: scopeKey, cause: "launch-refused" });
        console.log(`[comment-gapfill] Deferring item #${item.id} for PR #${item.prNumber}: ${pathEligibility.reason}${pointer}`);
        continue;
      }

      if (!(opts.restateCanServe ?? restateCanServe)()) {
        console.log(`[comment-gapfill] Gap-fill for PR #${item.prNumber} skipped: Restate unavailable`);
        continue;
      }
      const installationId = String(await opts.getInstallationId(item.owner));
      const dispatchId = crypto.randomUUID();
      const admission = checkAdmission({ dispatchId, mappingKey: scopeKey,
        scope: { kind: "pr", issueId: prLog.issueId, installationId, repository: fullRepo, prNumber: item.prNumber },
        kind: "gap-fill", backend, lifecycleOwner: { kind: "restate", attemptId: dispatchId },
        cap: mapping.maxInProgressAiIssues, prDispatchBudget: prBudget, humanRequested,
        parked: isParked(prLog.issueId, "gap-analysis") });
      if (!admission.ok) {
        recordCommentGapfillRefusal(item.id, admission.reason, dispatchId);
        await notifyCommentGapfillSkipped(opts, item.id);
        if (admission.reason === "budget_exhausted" || (!gateDecision.ok && gateDecision.reason === "pr_budget")) {
          await firePrBudgetPark(opts, mapping, prLog.issueId, { project: scopeKey, identifier: prLog.issueIdentifier }, item.owner, item.repo, item.prNumber, prBudget);
        }
        continue;
      }
      // Preserve safeguards for historical dispatch-log rows which predate admissions,
      // but count those policy refusals too rather than leaving rows pending forever.
      if (!gateDecision.ok) {
        const reason = gateDecision.reason === "pr_budget" ? "budget_exhausted"
          : gateDecision.reason === "team_capacity" ? "at_capacity" : gateDecision.reason;
        recordCommentGapfillRefusal(item.id, reason, dispatchId);
        await notifyCommentGapfillSkipped(opts, item.id);
        if (reason === "budget_exhausted") {
          await firePrBudgetPark(opts, mapping, prLog.issueId, { project: scopeKey, identifier: prLog.issueIdentifier }, item.owner, item.repo, item.prNumber, prBudget);
        }
        console.log(`[comment-gapfill] Deferring item #${item.id} for PR #${item.prNumber}: ${gateDecision.reason}`);
        continue;
      }
      const submitted = await (opts.implementationRun ?? createImplementationRunIngressClient()).submit(dispatchId, {
        dispatchId,
        teamKey: scopeKey,
        issueId: prLog.issueId,
        issueIdentifier: prLog.issueIdentifier ?? prLog.issueId,
        launchContext: { runnerMode: opts.runnerMode },
        maxJobMinutes: normalizeGithubActionsJobTimeoutMinutes(mapping.maxJobMinutes),
        backend,
        gapFill: {
          queueItemId: item.id,
          repository: fullRepo,
          installationId,
          prNumber: item.prNumber,
          prDispatchBudget: prBudget,
          humanRequested,
        },
      });
      if (submitted.status === "unavailable") {
        console.log(`[comment-gapfill] Gap-fill for PR #${item.prNumber} skipped: Restate unavailable`);
        continue;
      }
      if (submitted.status === "not-found") {
        console.log(`[comment-gapfill] Gap-fill for PR #${item.prNumber} skipped: the ImplementationRun service is not registered`);
        continue;
      }
      markCommentGapfillSubmitted(item);
      console.log(`[comment-gapfill] Submitted ImplementationRun for PR #${item.prNumber} dispatch=${dispatchId} backend=${backend} (${submitted.status})`);
      if (submitted.status === "conflict") {
        console.log(`[comment-gapfill] Existing ImplementationRun owns dispatch=${dispatchId}`);
      }
    } catch (err) {
      console.error(`[comment-gapfill] Error processing comment gap-fill #${item.id}:`, err);
      markCommentGapfillProcessed(item.id, "failed");
    }
  }
}

/** Advisory roll-up review selection; project authority is retained for trusted resolution only. */
export function rollupReviewMode(commenter: string, mapping: RepoMapping, instruction?: string) {
  if (commenter !== ROLLUP_REVIEW_COMMENTER) return undefined;
  const reviewers = new Map(resolveReviewerSelection(mapping)
    .filter(r => r.gates).map(r => [r.id, r]));
  reviewers.set("integration-review", { id: "integration-review", gates: true });
  return { reviewers: [...reviewers.values()],
    ...(instruction !== undefined ? { expectedHeadSha: rollupReviewExpectedHead(instruction) } : {}) };
}
