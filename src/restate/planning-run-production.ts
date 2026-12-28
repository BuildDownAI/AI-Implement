/** Production composition for the `PlanningRun` service (AII-1020): the real deps
 * for `createPlanningRunWorkflow`. Sibling of `kg-refresh-production.ts`; `src/index.ts` composes
 * and registers the service and owns what this file takes as input. One deps set serves all three
 * backends: each backend-selected dep switches on `input.backend`. A container launch (Fly Machines,
 * local Docker) starts its runner in serve mode and the workflow calls it through Restate (AII-2479);
 * GitHub Actions keeps the callback and the status reads. */
import type { RepoMapping } from "../config.js";
import { getMappings } from "../config.js";
import { acquireDispatch } from "../dispatch-gate.js";
import { read as readAdmission, releaseByDispatchId } from "../dispatch-admission.js";
import type { AppConfig, HeldReservation } from "../index.js";
import { classifyFlyMachine, classifyLocalContainer, destroyMachineRecorded, servedRunnerReaders, stopBackendRun } from "../backend-run.js";
import { acceptRunnerCallResult } from "../runner-callback.js";
import { getRunnerMode } from "../runner-mode.js";
import type { TicketIssue, TicketingProvider } from "../providers/types.js";
import { APP_TOKEN_STEP, cancelWorkflowRun, getFailedRunStepJob, getWorkflowRunStatus, listWorkflowDispatchRuns } from "../github.js";
import { pointAtSetupChecks } from "../setup-checks/recheck.js";
import { getInstallationToken } from "../github-app-auth.js";
import { findLogIdByDispatchId, getJobByDispatchId, markJobFailureCommented, recordGhaRunCompleted, updateJobRunId, updateJobStatus, type Job } from "../log.js";
import { upsertStepRecord } from "../step-log.js";
import { redactStepCredentials } from "../pipeline/step-redaction.js";
import type { Step } from "../pipeline/types.js";
import type { PlanningStudyResult } from "../planning-study.js";
import { planningSessionName, type launchPlanningRun, type launchPlanningSession, type preparePlanningLaunch } from "../planning-launch.js";
import { listMachines, getMachine, machineNeverStarted } from "../fly-machines.js";
import { findLocalContainerIdByName, removeLocalContainer } from "../local-docker.js";
import { parkIssue } from "../dispatch-breaker.js";
import { APP_TOKEN_STEP_FAILED, APP_TOKEN_STEP_FAILED_REMEDIATION, buildRunUrl, FLY_MACHINE_NEVER_STARTED, FLY_MACHINE_NEVER_STARTED_REMEDIATION } from "../completion-classification.js";
import type { RestateService } from "./endpoint.js";
import type { OwnedRunStatus } from "./owned-run-wait.js";
import {
  createPlanningRunWorkflow,
  PLANNING_CONTEXT_PAST_LESSONS_KEY,
  type PlanningFinishOutcome,
  type PlanningLaunchResult,
  type PlanningRunDependencies,
  type PlanningRunInput,
} from "./planning-run-workflow.js";

/** The display title of a planning run: `<prefix><issueIdentifier>`. It must equal the `run-name`
 *  in `workflows/claude-plan.yml`; a test reads that file and fails on a drift. */
export const PLANNING_RUN_TITLE_PREFIX = "Claude AI Planning — ";

/** Optional `planningContext` keys used by the submitter, workflow and launch. */
export { PLANNING_CONTEXT_ISSUE_TITLE_KEY, PLANNING_CONTEXT_PAST_LESSONS_KEY } from "./planning-run-workflow.js";
export const PLANNING_CONTEXT_BRANCH_KEY = "resolvedPlanningBranch";
export const PLANNING_CONTEXT_FIELD_VALUE_KEY = "planningFieldValue";

const GHA_BACKEND = "github-actions";
const TERMINAL_JOB_STATUSES: ReadonlySet<string> = new Set(["completed", "review_failed", "failed", "timed_out", "dispatch-failed"]);
/** The conclusions `finishJob` writes: its own close, then the cause a backend read found. */
const FINISH_JOB_CONCLUSIONS: ReadonlySet<string> = new Set(["deadline_exceeded", "ended_without_callback", FLY_MACHINE_NEVER_STARTED, APP_TOKEN_STEP_FAILED]);

export interface PlanningRunProductionInput {
  /** The full config: `preparePlanningLaunch` reads from it. */
  config: AppConfig;
  /** The Restate request-identity public key (`restateSidecar.identityKey`), the same value
   *  `startRestateEndpoints` receives. Launches Fly and local Docker planning runners in serve mode.
   *  It is the public half, not a secret. */
  restateIdentityKey?: string;
  /** Maps a team key to its mapping. Defaults to `getMappings()[teamKey]`. */
  getMapping?: (teamKey: string) => RepoMapping | undefined;
  /** The provider lookup (`ProviderRegistry.forMapping`). */
  resolveProvider: (mapping: RepoMapping) => Promise<TicketingProvider>;
  /** `resolveDispatchRunnerImage` from `src/index.ts`. */
  resolveRunnerImage: Parameters<typeof preparePlanningLaunch>[0]["resolveRunnerImage"];
  /** `fireBreakerTrip` from `src/index.ts`. */
  fireBreakerTrip: Parameters<typeof launchPlanningRun>[0]["fireBreakerTrip"];
  preparePlanningLaunch: typeof preparePlanningLaunch;
  launchPlanningRun: typeof launchPlanningRun;
  /** The Fly Machines / local Docker launch (AII-1053). */
  launchPlanningSession: typeof launchPlanningSession;
  /** `reportTerminalJob` from `src/index.ts`, called as an owner call: the completion notice, failure comment, and breaker count. */
  reportTerminalJob: (job: Job) => Promise<void>;
  /** The `index.ts` helpers `launchPlanningSession` takes, passed in to avoid an import cycle. */
  sessionDeps: Parameters<typeof launchPlanningSession>[0]["deps"];
  /** Test seam: awaited after the reservation was taken, inside the `reserve` step. Production leaves it unset. */
  afterReserve?: (run: PlanningRunInput) => Promise<void>;
}

/** A study makes at most three calls of at most three searches, each with at most eight kept rows. */
const MAX_PLANNING_STUDY_SEARCHES = 9;
const MAX_PLANNING_STUDY_RESULTS = 8;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The runner's study record, rebuilt from only the declared fields: `calls`, an optional `list`, and one
 * entry per search in order. `results` holds `{ iri, title }` rows; `failed` may only be `true`. Extra
 * fields at every level are dropped rather than passed on, so neither the search/result limits nor the
 * step store's redaction and size limit can be bypassed by data the runner did not declare.
 */
function parsePlanningStudy(raw: unknown): PlanningStudyResult | null {
  if (!isPlainObject(raw)) return null;
  const calls = raw.calls;
  if (typeof calls !== "number" || !Number.isSafeInteger(calls) || calls < 0) return null;
  const list = raw.list;
  if (list !== undefined && typeof list !== "string") return null;
  const rawSearches = raw.searches;
  if (!Array.isArray(rawSearches) || rawSearches.length > MAX_PLANNING_STUDY_SEARCHES) return null;

  const searches: PlanningStudyResult["searches"] = [];
  for (const search of rawSearches) {
    if (!isPlainObject(search)) return null;
    const query = search.query;
    if (typeof query !== "string") return null;
    const rawResults = search.results;
    if (!Array.isArray(rawResults) || rawResults.length > MAX_PLANNING_STUDY_RESULTS) return null;
    const results: Array<{ iri: string; title: string }> = [];
    for (const row of rawResults) {
      if (!isPlainObject(row) || typeof row.iri !== "string" || typeof row.title !== "string") return null;
      results.push({ iri: row.iri, title: row.title });
    }
    const failed = search.failed;
    if (failed !== undefined && failed !== true) return null;
    searches.push(failed === true ? { query, results, failed: true } : { query, results });
  }

  return list === undefined ? { calls, searches } : { calls, list, searches };
}

/**
 * Stores a study record as the run's `planning-study` step. Best-effort: a malformed record, or any
 * failure while redacting or writing it, is dropped with one warning line and the accepted plan stands,
 * because evidence for a study must never lose a plan. The upsert is idempotent, so a second delivery
 * of the same result keeps one row.
 */
function storePlanningStudy(dispatchId: string, raw: unknown): void {
  if (raw === undefined) return;
  try {
    const study = parsePlanningStudy(raw);
    if (!study) {
      console.warn(`[planning-run] dropping malformed planning study record dispatch=${dispatchId}`);
      return;
    }
    const job = getJobByDispatchId(dispatchId);
    if (!job) {
      console.warn(`[planning-run] planning study record has no job row dispatch=${dispatchId}`);
      return;
    }
    const now = new Date().toISOString();
    const step: Step = {
      id: "planning-study",
      type: "custom",
      status: "completed",
      started_at: now,
      ended_at: now,
      parent_step_id: null,
      inputs: {},
      outputs: study as unknown as Record<string, unknown>,
      logs_url: null,
    };
    upsertStepRecord(job.id, redactStepCredentials(step));
  } catch (err) {
    console.warn(
      `[planning-run] dropping planning study record after an error dispatch=${dispatchId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** The two container backends; the GitHub Actions path has its own deps. */
function containerBackend(input: PlanningRunInput): "fly-machines" | "local-docker" | null {
  return input.backend === GHA_BACKEND ? null : input.backend;
}

function requireMapping(getMapping: (teamKey: string) => RepoMapping | undefined, teamKey: string): RepoMapping {
  const mapping = getMapping(teamKey);
  if (!mapping) throw new Error(`no project mapping found for team ${teamKey}`);
  return mapping;
}

/** Looks a planning run up: a container backend by the row's id, else by the name derived from the dispatch id;
 *  GitHub Actions by its exact title and creation time. `null` means only "GitHub answered, and
 *  no run matches", a 404 included (`listWorkflowDispatchRuns`); any other HTTP error throws, so the workflow
 *  retries the lookup rather than launching a second run.
 *  GitHub stamps `created_at` to the second, so the dispatch time is floored to the second before the compare. */
export function createPlanningFindExistingRun(opts: {
  getMapping: (teamKey: string) => RepoMapping | undefined;
  getToken: (owner: string) => Promise<string>;
  /** The Fly sessions credentials for the by-name machine lookup; absent values throw. */
  getFlySessions?: () => { token: string | null; app: string | null };
}): PlanningRunDependencies["findExistingRun"] {
  return async (input, dispatchedAt) => {
    const backend = containerBackend(input);
    if (backend) {
      // The launch records the id on the dispatch row; a crash before that leaves only the name.
      const recorded = getJobByDispatchId(input.dispatchId)?.machineId;
      if (recorded) return recorded;
      const name = planningSessionName(input.dispatchId);
      if (backend === "local-docker") return findLocalContainerIdByName(name);
      const fly = opts.getFlySessions?.();
      if (!fly?.token || !fly.app) {
        throw new Error("findExistingRun: FLY_SESSIONS_TOKEN or FLY_SESSIONS_APP not set");
      }
      const machines = await listMachines(fly.token, fly.app);
      return machines.find((m) => m.name === name)?.id ?? null;
    }
    const mapping = requireMapping(opts.getMapping, input.teamKey);
    const title = `${PLANNING_RUN_TITLE_PREFIX}${input.issueIdentifier}`;
    const floor = Math.floor(dispatchedAt / 1000) * 1000;
    const runs = await listWorkflowDispatchRuns(await opts.getToken(mapping.owner), mapping.owner, mapping.repo, mapping.planningWorkflowFile);
    const match = runs.find(
      (r) => r.display_title === title && r.created_at !== undefined && Date.parse(r.created_at) >= floor,
    );
    return match ? String(match.id) : null;
  };
}

export function createProductionPlanningRunServices(input: PlanningRunProductionInput): { services: RestateService[] } {
  const { config } = input;
  const getMapping = input.getMapping ?? ((teamKey: string) => getMappings()[teamKey]);
  const getToken = (owner: string) => getInstallationToken(config.githubAppId, config.githubAppPrivateKey, owner);

  /** The run's mapping key is the source of truth: a provider's `findByKey` may return an empty `scopeKey` (Jira). */
  function withRunScope(issue: TicketIssue, run: PlanningRunInput): TicketIssue {
    return { ...issue, scopeKey: run.teamKey };
  }

  async function launchSession(run: PlanningRunInput, execPath: "fly-machines" | "local-docker"): Promise<PlanningLaunchResult> {
    let ctx: { mapping: RepoMapping; provider: TicketingProvider; issue: TicketIssue; reservation: HeldReservation };
    try {
      const mapping = requireMapping(getMapping, run.teamKey);
      const provider = await input.resolveProvider(mapping);
      const found = await provider.findByKey(run.issueIdentifier, run.teamKey);
      if (!found) throw new Error(`issue ${run.issueIdentifier} not found`);
      const issue = withRunScope(found, run);
      const admission = readAdmission(run.dispatchId);
      if (!admission || admission.releasedAt !== null) throw new Error(`no active reservation for dispatch ${run.dispatchId}`);
      // The workflow owns the reservation: the `release` here is never called by the launch.
      ctx = { mapping, provider, issue, reservation: { dispatchId: run.dispatchId, admission: { ok: true, admissionGeneration: admission.generation, release: () => {} } } };
    } catch (err) {
      console.error(`[planning-run] launch preparation failed dispatch=${run.dispatchId}:`, err);
      return { outcome: "rejected" };
    }
    const launched = await input.launchPlanningSession({
      config, provider: ctx.provider, issue: ctx.issue, mapping: ctx.mapping, execPath,
      runnerMode: getRunnerMode().mode,
      resolvedPlanningBranch: run.planningContext[PLANNING_CONTEXT_BRANCH_KEY] || ctx.mapping.defaultBranch,
      planningFieldValue: run.planningContext[PLANNING_CONTEXT_FIELD_VALUE_KEY] || null,
      pastLessons: run.planningContext[PLANNING_CONTEXT_PAST_LESSONS_KEY],
      serve: { identityKey: input.restateIdentityKey ?? "" },
      reservation: ctx.reservation,
      deps: input.sessionDeps,
    });
    // Only the outcome and the machine id: the step result is journaled, so no nonce or token.
    return launched.machineId === undefined ? { outcome: launched.outcome } : { outcome: launched.outcome, jobId: launched.machineId };
  }

  async function launch(run: PlanningRunInput): Promise<PlanningLaunchResult> {
    const execPath = containerBackend(run);
    if (execPath) return launchSession(run, execPath);
    // Everything up to `preparePlanningLaunch` is pure preparation: a throw is a definitive non-launch.
    let prepared: Awaited<ReturnType<typeof preparePlanningLaunch>>;
    let ctx: { mapping: RepoMapping; provider: TicketingProvider; issue: TicketIssue; generation: number };
    try {
      const mapping = requireMapping(getMapping, run.teamKey);
      const provider = await input.resolveProvider(mapping);
      const found = await provider.findByKey(run.issueIdentifier, run.teamKey);
      if (!found) throw new Error(`issue ${run.issueIdentifier} not found`);
      const issue = withRunScope(found, run);
      const admission = readAdmission(run.dispatchId);
      if (!admission || admission.releasedAt !== null) throw new Error(`no active reservation for dispatch ${run.dispatchId}`);
      ctx = { mapping, provider, issue, generation: admission.generation };
      prepared = await input.preparePlanningLaunch({
        config, provider, issue, mapping, dispatchId: run.dispatchId,
        resolvedPlanningBranch: run.planningContext[PLANNING_CONTEXT_BRANCH_KEY] || mapping.defaultBranch,
        resolveRunnerImage: input.resolveRunnerImage,
        fireBreakerTrip: input.fireBreakerTrip,
      });
    } catch (err) {
      console.error(`[planning-run] launch preparation failed dispatch=${run.dispatchId}:`, err);
      return { outcome: "rejected" };
    }

    // A throw from here on propagates: the launch may have happened, and the retry reconciles by title first.
    // The workflow owns the reservation, so there is no `onRejected` release here.
    const launched = await input.launchPlanningRun({
      ...prepared,
      config, provider: ctx.provider, issue: ctx.issue, mapping: ctx.mapping, dispatchId: run.dispatchId,
      admissionGeneration: ctx.generation,
      planningFieldValue: run.planningContext[PLANNING_CONTEXT_FIELD_VALUE_KEY] || null,
      fireBreakerTrip: input.fireBreakerTrip,
    });
    if (launched.runId === undefined) return { outcome: launched.outcome };
    const rowId = findLogIdByDispatchId(run.dispatchId);
    if (rowId !== undefined) updateJobRunId(rowId, launched.runId);
    // Only the outcome and the run id are returned: the step result is journaled, and the token stays in `prepared`.
    return { outcome: launched.outcome, jobId: String(launched.runId) };
  }

  async function readStatus(run: PlanningRunInput, jobId: string): Promise<OwnedRunStatus> {
    // The same `ended` rule as the Legacy release (`confirmAdmissionTerminated`).
    if (run.backend === "fly-machines") return classifyFlyMachine(config, jobId);
    if (run.backend === "local-docker") return classifyLocalContainer(jobId);
    const mapping = requireMapping(getMapping, run.teamKey);
    const status = await getWorkflowRunStatus(await getToken(mapping.owner), mapping.owner, mapping.repo, Number(jobId));
    if (status) recordGhaRunCompleted(Number(jobId), status);
    if (status?.status === "completed") return "ended";
    if (status?.status === "in_progress") return "started";
    return "unknown";
  }

  async function stop(run: PlanningRunInput, jobId: string): Promise<boolean> {
    if (containerBackend(run)) return stopBackendRun(config, run.backend, jobId);
    const mapping = requireMapping(getMapping, run.teamKey);
    return cancelWorkflowRun(await getToken(mapping.owner), mapping.owner, mapping.repo, Number(jobId));
  }

  async function finishJob(dispatchId: string, outcome: PlanningFinishOutcome): Promise<void> {
    const job = getJobByDispatchId(dispatchId);
    if (!job) return;
    // An invocation cancel is an operator decision: close the row with the conclusion `reportTerminalJob` already
    // exempts from the breaker count, and add no stuck attempt. A retry finds the terminal row and does nothing.
    if (outcome.kind === "cancelled") {
      if (!TERMINAL_JOB_STATUSES.has(job.status)) updateJobStatus(job.id, "failed", "operator_cancelled");
      // Clear the planning label, as the Legacy operator-cancel path does (`handleRunnerResult`), or the
      // ticket stays in `AI-Planning` and no poll picks it up again. Safe to run twice; a throw retries the step.
      const cancelledMapping = job.teamKey ? getMapping(job.teamKey) : undefined;
      if (cancelledMapping && job.issueId) {
        const cancelledProvider = await input.resolveProvider(cancelledMapping);
        await cancelledProvider.clearWorkingState(job.issueId, job.teamKey ?? "", "planning");
      }
      return;
    }
    const status = outcome.kind === "deadline" ? "timed_out" : "failed";
    const conclusion = outcome.kind === "deadline" ? "deadline_exceeded" : "ended_without_callback";
    // A terminal row closed by the planning callback needs no handling. A row carrying this function's own marker
    // means an earlier attempt closed it and then threw before the handling finished, so the retry runs it again.
    const closedByThisStep = job.conclusion !== null && FINISH_JOB_CONCLUSIONS.has(job.conclusion);
    if (TERMINAL_JOB_STATUSES.has(job.status) && !closedByThisStep) return;
    // Local writes first (they cannot fail on the network): close the row, then park. From here no poll dispatches
    // planning for the issue on any tracker, even if every tracker write below fails. Both are idempotent.
    if (!TERMINAL_JOB_STATUSES.has(job.status)) updateJobStatus(job.id, status, conclusion);
    if (job.issueId) parkIssue(job.issueId, "planning", conclusion, { project: job.teamKey, identifier: job.issueIdentifier });
    // A comment already recorded by an earlier attempt means the tracker write is done.
    if (job.failureCommentedAt) return;
    const mapping = job.teamKey ? getMapping(job.teamKey) : undefined;
    if (!mapping || !job.issueId) return;
    let neverStarted = false;
    let tokenStepFailed = false;
    let cause = outcome.kind === "deadline" ? "the run deadline passed before a planning result arrived" : "the run ended with no planning result";
    if (outcome.kind === "run_ended" && job.executionMode === "fly-machines" && job.machineId) {
      try {
        if (config.flySessionsToken && config.flySessionsApp &&
            machineNeverStarted(await getMachine(config.flySessionsToken, config.flySessionsApp, job.machineId, 10_000))) {
          neverStarted = true;
          cause = "Fly removed the machine before it started";
        }
      } catch {
        // Diagnostic only: a failed read must never delay admission release.
      }
    } else if (outcome.kind === "run_ended" && job.executionMode === "github-actions" && job.runId) {
      try {
        tokenStepFailed = (await getFailedRunStepJob(await getToken(mapping.owner), mapping.owner, mapping.repo, job.runId, APP_TOKEN_STEP)) !== null;
      } catch {
        // Diagnostic only, as the Fly read is.
      }
      if (tokenStepFailed) {
        cause = "GitHub Actions could not create the run's GitHub App token, so the run stopped before it started";
        const pointer = pointAtSetupChecks({ ids: ["github.target-secrets"], project: job.teamKey, cause: "token-step" });
        console.warn(`[planning-run] dispatch=${dispatchId} issue=${job.issueIdentifier} run=${job.runId} failed at its "${APP_TOKEN_STEP}" step${pointer}`);
      }
    }
    // The row carries the cause too, so the outcome step's own comment names it if the tracker refuses the one below.
    if (neverStarted || tokenStepFailed) updateJobStatus(job.id, status, neverStarted ? FLY_MACHINE_NEVER_STARTED : APP_TOKEN_STEP_FAILED);
    const runUrl = buildRunUrl(job);
    const reason =
      `${cause}${runUrl ? ` (run: ${runUrl})` : ""}. The issue is parked and will not be retried by itself. ` +
      (neverStarted ? FLY_MACHINE_NEVER_STARTED_REMEDIATION + " " : "") +
      (tokenStepFailed ? APP_TOKEN_STEP_FAILED_REMEDIATION + " " : "") +
      "Next: press Unpark at /admin#runners, then set the status to `Ready` (Jira) or keep the AI-Implement label (Linear).";
    try {
      const provider = await input.resolveProvider(mapping);
      const commented = await provider.markPlanningFailed(job.issueId, job.teamKey ?? "", reason);
      if (commented) markJobFailureCommented(job.id);
    } catch (err) {
      // Visibility only: the issue is parked and the release must not wait on the tracker. The outcome step comments.
      console.error(`[planning-run] markPlanningFailed failed dispatch=${dispatchId}:`, err);
    }
  }

  async function cleanup(run: PlanningRunInput, jobId: string): Promise<void> {
    try {
      if (run.backend === "fly-machines") {
        if (!config.flySessionsToken || !config.flySessionsApp) throw new Error("FLY_SESSIONS_TOKEN + FLY_SESSIONS_APP are not configured");
        await destroyMachineRecorded(config, jobId, "planning-end");
      } else if (run.backend === "local-docker") {
        await removeLocalContainer(jobId);
      }
    } catch (err) {
      // A machine or container that is already gone is the goal of the step, so a retry succeeds.
      const message = err instanceof Error ? err.message : String(err);
      if (/\(404\)|no such container/i.test(message)) return;
      throw err;
    }
  }

  async function onOutcome(dispatchId: string): Promise<void> {
    const job = getJobByDispatchId(dispatchId);
    if (job) await input.reportTerminalJob(job);
  }

  /** Takes the reservation in the workflow's first step. `acquireDispatch` returns the active row of this dispatch id
   *  when a step retry follows a committed reservation, so a retry never takes a second one. */
  async function reserve(run: PlanningRunInput): Promise<boolean> {
    const mapping = requireMapping(getMapping, run.teamKey);
    const held = acquireDispatch({
      dispatchId: run.dispatchId,
      issueId: run.issueId,
      issueIdentifier: run.issueIdentifier,
      kind: "planning",
      teamKey: run.teamKey,
      maxInProgressAiIssues: mapping.maxInProgressAiIssues,
      backend: run.backend,
      lifecycleOwner: { kind: "restate", attemptId: run.dispatchId },
    }).ok;
    if (held && input.afterReserve) await input.afterReserve(run);
    return held;
  }

  /** The plan the runner call returned goes through the callback's lifecycle intake, without a report forwarded back. */
  async function acceptRunnerResult(run: PlanningRunInput, body: import("../runner-callback.js").RunnerResultBody): Promise<void> {
    const result = await acceptRunnerCallResult(
      {
        body,
        resolveProvider: async (teamKey) => {
          const mapping = getMapping(teamKey);
          return mapping ? input.resolveProvider(mapping) : null;
        },
        watchdogConfig: {
          githubAppId: config.githubAppId,
          githubAppPrivateKey: config.githubAppPrivateKey,
          notifyType: config.notifyType,
          notifyWebhookUrl: config.notifyWebhookUrl,
        },
      },
      { dispatchId: run.dispatchId, issueId: run.issueId, teamKey: run.teamKey, phase: "planning" },
    );
    if (result.status >= 300) throw new Error(`runner result intake failed: ${result.status}`);
    // Only after the plan is accepted: a refused intake must store nothing, and a malformed record
    // must never turn an accepted plan into a retry.
    storePlanningStudy(run.dispatchId, body.planningStudy);
  }

  const deps: PlanningRunDependencies = {
    reserve,
    // The Fly config is read inside each read because it can throw, and a throw is `unreachable`.
    runnerRegistration: (run, jobId) => servedRunnerReaders(
      run.backend === "fly-machines" ? "fly-machines" : "local-docker",
      jobId,
      () => config,
    ),
    acceptRunnerResult,
    findExistingRun: createPlanningFindExistingRun({ getMapping, getToken, getFlySessions: () => ({ token: config.flySessionsToken, app: config.flySessionsApp }) }),
    launch,
    readStatus,
    stop,
    finishJob,
    cleanup,
    onOutcome,
    release: (dispatchId, reason) => {
      releaseByDispatchId(dispatchId, reason);
    },
  };

  return { services: [createPlanningRunWorkflow(deps)] };
}
