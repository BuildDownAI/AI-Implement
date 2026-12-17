import { listAiImplementContainers, removeLocalContainer, selectSweepableContainers } from "./local-docker.js";
import { listMachines, destroyMachine, getMachine, type Machine } from "./fly-machines.js";
import { getJobByMachineId, FINISHED_JOB_STATUSES } from "./log.js";
import { recordReaperAction } from "./dedup.js";
import { notifyReaperBurst } from "./notify.js";
import { read as readAdmission, type DispatchAdmissionRecord } from "./dispatch-admission.js";
import type { Job } from "./log.js";
import {
  DURABLE_RUNNER_DISPATCH_ID_KEY,
  DURABLE_RUNNER_PURPOSE_KEY,
  DURABLE_RUNNER_PURPOSE_VALUE,
  DURABLE_UNTIL_KEY,
} from "./restate/fly-machine-profile.js";

/** The longest a session machine is expected to run, stamped on its launch as `expected_ttl_seconds`. */
export const SWEEP_MACHINE_MAX_AGE_MS = 4 * 60 * 60 * 1000; // 4 hours
/** An untagged machine with no job row is an orphan only past this age (seconds): nothing else says whether a launch still owns it. */
export const ORPHAN_MIN_AGE_SECONDS = 600;

/**
 * AII-791: Restate owns finalization and admission release. Read the admission
 * owner before entering Legacy outcome handling; the only exception is resource
 * removal after terminal status and an explicitly released matching admission. A job with no `dispatchId`, or no matching
 * admission row (historical/unreserved dispatch), is unaffected — it keeps the existing
 * Legacy handling this function guards.
 */
function isRestateOwnedJob(job: Job): boolean {
  if (!job.dispatchId) return false;
  return readAdmission(job.dispatchId)?.lifecycleOwner.kind === "restate";
}

/** Cleanup permission is narrower than terminal status: the same admission generation
 * must have been explicitly released. Never finalize or release a Restate job here. */
export function canReapFinishedRestateJob(job: Job): boolean {
  return isReapableRestateJob(job, job.dispatchId ? readAdmission(job.dispatchId) : null);
}

/** `canReapFinishedRestateJob` on an admission already read, for a caller that keeps its reads apart from its decision. */
function isReapableRestateJob(job: ReaperJob, admission: DispatchAdmissionRecord | null): boolean {
  return admission?.lifecycleOwner.kind === "restate"
    && admission.releasedAt != null
    && admission.generation === job.admissionGeneration
    && admission.backend === job.executionMode
    && FINISHED_JOB_STATUSES.has(job.status);
}

/** Shared by boot and periodic reconciliation. Optional in-flight IDs enable the
 * existing Legacy exited-container sweep against the same ownership snapshot. */
export async function reconcileRestateLocalContainers(config: ReaperConfig, legacyInFlightIds?: string[]): Promise<string[] | null> {
  let containers;
  try {
    containers = await listAiImplementContainers();
  } catch {
    // Do not let a failed ownership census authorize the Legacy Docker sweep.
    return null;
  }
  const protectedIds: string[] = [];
  for (const container of containers) {
    const job = getJobByMachineId(container.id);
    if (!job || !isRestateOwnedJob(job)) {
      // Use the same snapshot for ownership and Legacy selection: a second Docker
      // listing could introduce a newly exited, terminal-but-held Restate container.
      if (legacyInFlightIds !== undefined
        && /^Exited\b/i.test(container.status)
        && selectSweepableContainers([container], legacyInFlightIds).length > 0) {
        try {
          await removeLocalContainer(container.id);
          console.log(`[monitor] Swept exited local container ${container.name || container.id.slice(0, 12)}`);
        } catch (err) {
          console.error(`[monitor] Failed to sweep exited local container ${container.name}:`, err);
        }
      }
      continue;
    }
    protectedIds.push(container.id);
    if (job.executionMode !== "local-docker" || !canReapFinishedRestateJob(job)) continue;
    const ageSeconds = Math.floor((Date.now() - job.dispatchedAt) / 1000);
    recordReaperAction({ ruleMatched: "stale-terminal-job", machineId: container.id,
      tenantId: job.teamKey, issueIdentifier: job.issueIdentifier, ageSeconds, dryRun: config.reaperDryRun });
    console.log(`[reaper] rule=stale-terminal-job machine=${container.id} tenant=${job.teamKey ?? "-"} issue=${job.issueIdentifier ?? "-"} age_s=${ageSeconds} dry_run=${config.reaperDryRun}`);
    if (config.reaperDryRun) continue;
    try {
      await removeLocalContainer(container.id);
    } catch (err) {
      if (!/no such container/i.test(err instanceof Error ? err.message : String(err))) {
        console.error(`[reaper] Failed to remove container=${container.id} rule=stale-terminal-job:`, err);
      }
    }
  }
  return protectedIds;
}

export interface ReaperConfig {
  flySessionsToken: string | null;
  flySessionsApp: string | null;
  flyOrchestratorApp: string | null;
  reaperDryRun: boolean;
  notifyType?: string;
  notifyWebhookUrl?: string | null;
  reaperAlertThreshold?: number;
}

export interface DestroyContext {
  tenantId?: string | null;
  issueIdentifier?: string | null;
  ageSeconds?: number | null;
}

/**
 * Whether a Fly call failed because the machine does not exist.
 * Fly's errors carry the status in parentheses (`Failed to get machine <id> (404): …`), so an id or body holding 404 never matches.
 */
function isFlyNotFound(err: unknown): boolean {
  return err instanceof Error && /\(404\)/.test(err.message);
}

let lastSweepAt: number | null = null;

export function getLastSweepAt(): number | null {
  return lastSweepAt;
}

/**
 * Destroys a single Fly machine, after logging its `[reaper]` line.
 * In dry-run mode it stops after the line, so no machines are actually affected.
 *
 * Returns whether the machine's death is confirmed — the API call succeeded, or it
 * 404'd (already gone) — versus a swallowed non-404 error, which leaves the machine's
 * actual state unknown. Callers that gate an admission-reservation release (AII-783) on
 * verified termination need this distinction: a caught-and-logged failure here used to
 * read identically to a real destroy from the outside.
 */
export async function safeDestroyMachine(
  config: ReaperConfig,
  machineId: string,
  reason: string,
  ctx?: DestroyContext,
): Promise<boolean> {
  if (!config.flySessionsToken || !config.flySessionsApp) return false;

  const t = ctx?.tenantId ?? "-";
  const i = ctx?.issueIdentifier ?? "-";
  const a = ctx?.ageSeconds != null ? String(ctx.ageSeconds) : "-";
  const d = config.reaperDryRun;

  console.log(
    `[reaper] rule=${reason} machine=${machineId} tenant=${t} issue=${i} age_s=${a} dry_run=${d}`,
  );

  if (d) return true;

  try {
    await destroyMachine(config.flySessionsToken, config.flySessionsApp, machineId);
    return true;
  } catch (err) {
    if (isFlyNotFound(err)) {
      return true; // already gone — confirmed dead
    }
    console.error(`[reaper] Failed to destroy machine=${machineId} rule=${reason}:`, err);
    return false;
  }
}

/** Whether the machine is owned by a FlyMachineProfile object (purpose: durable-runner). */
export function isDurableRunnerMachine(machine: { config?: { metadata?: Record<string, string> } }): boolean {
  return machine.config?.metadata?.[DURABLE_RUNNER_PURPOSE_KEY] === DURABLE_RUNNER_PURPOSE_VALUE;
}

/**
 * Reads a durable-runner machine's `durable_until` stamp (epoch seconds) against `now`. Absent keeps the machine.
 * A present value that is not a finite number is a corrupt stamp, treated as past so it cannot keep a machine for ever,
 * and returned for the destroy step to warn about.
 */
function durableExpiry(raw: string | undefined, now: number): { expired: boolean; corruptStamp?: string } {
  if (raw === undefined) return { expired: false };
  const text = String(raw).trim();
  const until = text === "" ? NaN : Number(text);
  if (!Number.isFinite(until)) return { expired: true, corruptStamp: raw };
  return { expired: until < now / 1000 };
}

/** What the sweep reads of a machine: never its env, which holds the run's tokens. */
export type ReaperMachine = Pick<Machine, "id" | "state" | "created_at"> & { config: { metadata?: Record<string, string> } };

export function toReaperMachine(machine: Machine): ReaperMachine {
  return { id: machine.id, state: machine.state, created_at: machine.created_at, config: { metadata: machine.config?.metadata } };
}

/** What the rules and the record read of a job row: never its machine nonce, which is a credential. */
export type ReaperJob = Pick<Job, "executionMode" | "status" | "admissionGeneration" | "teamKey" | "issueIdentifier">;

function toReaperJob(job: Job): ReaperJob {
  return {
    executionMode: job.executionMode,
    status: job.status,
    admissionGeneration: job.admissionGeneration,
    teamKey: job.teamKey,
    issueIdentifier: job.issueIdentifier,
  };
}

/** What the rules read beyond the machine itself, read by the caller so the decision is a pure function of its inputs. */
export interface ReaperFacts {
  /** The sweep's clock, epoch milliseconds. */
  now: number;
  /** This orchestrator's app; a machine stamped for another orchestrator sharing the sessions app is left to it. */
  ownerApp: string | null;
  /** The job row recorded with this machine's id. */
  job: ReaperJob | null;
  /** The admission of `job.dispatchId`, when the job has one. */
  jobAdmission: DispatchAdmissionRecord | null;
  /** When no job row names the machine, the admission of the dispatch it is tagged with. */
  dispatchAdmission: DispatchAdmissionRecord | null;
}

/** Every rule the reaper destroys by, in the order the Reaper page lists them; `/api/reaper/summary` sends it. */
export const REAPER_RULES = ["orphan", "stale-terminal-job", "durable-expired"] as const;

export type ReaperRule = (typeof REAPER_RULES)[number];

/** A machine the sweep destroys. */
export interface ReaperDestroy {
  action: "destroy";
  rule: ReaperRule;
  ageSeconds: number;
  /** The finished job whose machine this is; null for an orphan or a durable runner. */
  job: ReaperJob | null;
  /** A durable runner's corrupt `durable_until`, which the decision treated as past; the destroy step warns about it. */
  corruptStamp?: string;
}

export type ReaperDecision = { action: "keep" } | ReaperDestroy;

/** Every reaper rule, in the order the sweep applies them; the caller records and carries out a destroy. */
export function decideReaperAction(machine: ReaperMachine, facts: ReaperFacts): ReaperDecision {
  const keep: ReaperDecision = { action: "keep" };
  if (machine.state === "destroyed") return keep;

  // With our app name known, only machines stamped with it are ours:
  // an untagged machine and another orchestrator's (a local dev orchestrator sharing the sessions app) are both skipped.
  const metadata = machine.config.metadata;
  if (facts.ownerApp && metadata?.orchestrator_app !== facts.ownerApp) return keep;

  const ageSeconds = Math.floor((facts.now - new Date(machine.created_at).getTime()) / 1000);
  const destroy = (rule: ReaperRule, job: ReaperJob | null): ReaperDestroy => ({ action: "destroy", rule, ageSeconds, job });

  // A durable runner is owned by its FlyMachineProfile object, not a job row: its row is terminal or absent by design,
  // so no rule below may see it. The reaper is only the backstop for an owner lost with the Restate store.
  if (isDurableRunnerMachine(machine)) {
    const { expired, corruptStamp } = durableExpiry(metadata?.[DURABLE_UNTIL_KEY], facts.now);
    if (!expired) return keep;
    return corruptStamp === undefined ? destroy("durable-expired", null) : { ...destroy("durable-expired", null), corruptStamp };
  }

  const { job } = facts;
  if (!job) return launchStillHolds(machine, facts.dispatchAdmission, ageSeconds) ? keep : destroy("orphan", null);

  // A job's machine is its workflow's to stop (AII-791):
  // the reaper removes only one that a finished run left behind after releasing its admission.
  return job.executionMode === "fly-machines" && isReapableRestateJob(job, facts.jobAdmission) ? destroy("stale-terminal-job", job) : keep;
}

/**
 * Whether a launch may still own a machine no job row names: a launch creates its machine before it writes the row.
 * A machine tagged with its dispatch id is held while that dispatch's admission is unreleased,
 * since a launch reserves it before the create.
 * An untagged one, launched before every launch was tagged, is held only for ORPHAN_MIN_AGE_SECONDS.
 */
function launchStillHolds(machine: ReaperMachine, admission: DispatchAdmissionRecord | null, ageSeconds: number): boolean {
  if (machine.config.metadata?.[DURABLE_RUNNER_DISPATCH_ID_KEY] === undefined) return ageSeconds <= ORPHAN_MIN_AGE_SECONDS;
  return admission !== null && admission.releasedAt === null;
}

/** One sweep's listing: the sessions app it read, and that app's machines without their env. */
export interface ReaperListing {
  app: string;
  machines: ReaperMachine[];
}

/** Lists the sessions app's machines, naming the app; null when no Fly sessions app is configured. */
export async function listReaperMachines(config: ReaperConfig): Promise<ReaperListing | null> {
  const { flySessionsToken: token, flySessionsApp: app } = config;
  if (!token || !app) return null;
  return { app, machines: (await listMachines(token, app)).map(toReaperMachine) };
}

/**
 * Reads what the rules need about one machine, just before its decision:
 * nothing guards a job row's status against a write, so a run can finish between one machine's read and the next.
 */
export function readReaperFacts(config: ReaperConfig, machine: ReaperMachine): ReaperFacts {
  const job = getJobByMachineId(machine.id);
  const tag = machine.config.metadata?.[DURABLE_RUNNER_DISPATCH_ID_KEY];
  return {
    now: Date.now(),
    ownerApp: config.flyOrchestratorApp,
    job: job ? toReaperJob(job) : null,
    jobAdmission: job?.dispatchId ? readAdmission(job.dispatchId) : null,
    dispatchAdmission: !job && tag !== undefined ? readAdmission(tag) : null,
  };
}

/**
 * Records a destroy as a `reaper_actions` row at `recordedAt`, marked as a dry run under dry run.
 * The row is written once per `actionKey`, so a record step that runs again after its write adds no second row.
 */
export function recordReaperDecision(
  config: ReaperConfig,
  machineId: string,
  decision: ReaperDestroy,
  recordedAt: number,
  actionKey: string,
): void {
  const { rule, job, ageSeconds } = decision;
  recordReaperAction({
    ruleMatched: rule,
    machineId,
    tenantId: job?.teamKey ?? null,
    issueIdentifier: job?.issueIdentifier ?? null,
    ageSeconds,
    dryRun: config.reaperDryRun,
    createdAt: recordedAt,
    actionKey,
  });
}

/** What a destroy step did: removed the machine (or, under dry run, would have), kept it on a fresh read, or failed. */
export type ReaperDestroyOutcome = "destroyed" | "kept" | "failed";

/**
 * Carries out a destroy decision; under dry run it only logs.
 * A durable runner is read again first, since its owner can hand it to a new run after the sweep listed it:
 * one whose current metadata no longer makes it `durable-expired` is kept.
 * A corrupt `durable_until` is warned of before its destroy.
 */
export async function destroyForReaperDecision(
  config: ReaperConfig,
  machineId: string,
  decision: ReaperDestroy,
): Promise<ReaperDestroyOutcome> {
  if (!config.flySessionsToken || !config.flySessionsApp) return "failed";
  let current = decision;
  if (decision.rule === "durable-expired") {
    let fresh: ReaperDecision;
    try {
      const machine = toReaperMachine(await getMachine(config.flySessionsToken, config.flySessionsApp, machineId));
      fresh = decideReaperAction(machine, {
        now: Date.now(), ownerApp: config.flyOrchestratorApp, job: null, jobAdmission: null, dispatchAdmission: null,
      });
    } catch (err) {
      // Already gone counts as destroyed, as in `safeDestroyMachine`; an unread machine is never destroyed blind.
      if (isFlyNotFound(err)) return "destroyed";
      console.error(`[reaper] Failed to read machine=${machineId} before its destroy rule=durable-expired:`, err);
      return "failed";
    }
    // Only a machine still past its stamp is destroyed: another rule is the next sweep's to judge, with its job facts.
    if (fresh.action !== "destroy" || fresh.rule !== "durable-expired") {
      console.log(`[reaper] rule=durable-expired machine=${machineId} kept: its current metadata no longer qualifies`);
      return "kept";
    }
    current = fresh;
  }
  const { rule, job, ageSeconds, corruptStamp } = current;
  if (corruptStamp !== undefined) {
    console.warn(
      `[reaper] machine=${machineId} has a corrupt ${DURABLE_UNTIL_KEY}=${JSON.stringify(corruptStamp)}; treating as expired`,
    );
  }
  const destroyed = await safeDestroyMachine(config, machineId, rule,
    job ? { tenantId: job.teamKey, issueIdentifier: job.issueIdentifier, ageSeconds } : { ageSeconds });
  return destroyed ? "destroyed" : "failed";
}

/** Sends the burst alert when a live sweep destroyed more machines than the threshold and a webhook is set. */
export async function alertReaperBurst(config: ReaperConfig, destroyCount: number): Promise<void> {
  const threshold = config.reaperAlertThreshold ?? 10;
  if (config.reaperDryRun || destroyCount <= threshold || !config.notifyWebhookUrl) return;
  await notifyReaperBurst(config.notifyType ?? "slack", config.notifyWebhookUrl, { count: destroyCount, threshold });
}

/** Marks the end of a sweep, at `at`, for `/admin#reaper`. */
export function markSweepEnded(at: number): void {
  lastSweepAt = at;
}
