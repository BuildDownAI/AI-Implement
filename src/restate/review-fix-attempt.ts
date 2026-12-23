/** Durable coordination for one already-admitted review-fix attempt (AII-796).
 * SQLite and the worker/finalizer adapters own business state and external effects;
 * Restate owns waits, replay, and stable step identities. This module is deliberately
 * not registered at boot until AII-811 composes the production adapters. */
import * as restate from "@restatedev/restate-sdk";
import type { WorkflowContext, WorkflowSharedContext } from "@restatedev/restate-sdk";
import {
  normalizeExecutionIdentity,
  resultMatchesExecution,
  sameExecution,
  validateAttemptId,
  validateReviewFixResultMetadata,
  validateWorkerLaunchOutcome,
  type AttemptId,
  type ReviewFixResultMetadataV1,
  type ResultIntakeOutcome,
  type ScopedPrIdentity,
  type WorkerExecutionIdentity,
  type WorkerLaunchOutcome,
  type WorkerTerminalOutcome,
} from "../review-fix-contract.js";
import {
  REVIEW_FIX_UNKNOWN_LAUNCH_ALERT_MINUTES,
  type PreparedReviewFixAttempt,
  type ReviewFixAttemptStorePort,
  type ReviewFixFinalizerPort,
  type ReviewFixFindingDisposition,
  type ReviewFixReleaseReason,
  type ReviewFixWorkerPort,
  type WorkerLaunchPlan,
} from "../review-fix-ports.js";
import { awaitOwnedRun } from "./owned-run-wait.js";
import { endServedRunner, startServedRunner } from "./owned-run-lifecycle.js";
import type { RunnerDeploymentRegistrationOptions } from "./runner-registration.js";
import type { HandleRunnerResultOutput, RunnerResultBody } from "../runner-callback.js";
import { recordUsage, toRecordedUsage, type RecordedUsage } from "../agent-usage.js";
import { getJobByDispatchId } from "../log.js";
import { upsertStepRecord } from "../step-log.js";
import type { Step, InvocationRecordV1 } from "../pipeline/types.js";
import { acceptedReviewFixDispatchId } from "../review-fix-attempt-store.js";
import { ownedRunReportFingerprint } from "./owned-run-report-fingerprint.js";
import { acceptOwnedRunReport, readBoundedOwnedRun, readOwnedRunStatus } from "./owned-run-lifecycle.js";
import { reviewFixPRKey } from "./review-fix-pr.js";
import { restateRetentionMs } from "./retention.js";

const INSPECTION_INTERVAL_MS = 1_000;
const RECONCILE_INTERVAL_MS = 1_000;
const UNKNOWN_LAUNCH_GRACE_MS = 30 * 60_000;
const POST_DEADLINE_RECONCILE_INTERVAL_MS = 5 * 60_000;
const RUN_STATUS_TICK_MS = 60_000;
/** The `ImplementationRun` bootstrap budget, shared by a served runner's registration (AII-2498). */
const SERVED_RUNNER_BOOTSTRAP_MS = 10 * 60_000;
/** The registration retry interval, the same 5 seconds `PlanningRun` waits: a runner's port is
 *  nearly always unreachable on the first attempt, so a 60-second tick starts each fix up to a
 *  minute late (AII-2498). */
const SERVED_RUNNER_REGISTRATION_TICK_MS = 5_000;
/** A fixed, non-secret reason for a served run that ended without a usable answer. */
const SERVED_FAILURE_REASON = "review-fix runner ended without a usable result";
/** The intake answer that alone makes the journaled step retry (AII-2497). */
const SERVED_INTAKE_UNAVAILABLE = "review-fix result intake unavailable";

/** Delay for one unresolved-launch wait, clipped to the current phase boundary. */
export function reviewFixAttemptWaitDelay(
  now: number,
  deadlineAt: number,
  graceBoundary: number,
  reconcileIntervalMs: number,
  postDeadlineReconcileIntervalMs: number,
): number {
  const interval = now >= deadlineAt ? postDeadlineReconcileIntervalMs : reconcileIntervalMs;
  const boundary = now >= deadlineAt ? graceBoundary : deadlineAt;
  return Math.max(1, Math.min(interval, boundary - now));
}

/** The adapter supplying approval facts must read the current PR head and policy,
 * including persisted result conflicts. None may be inferred from the runner result. */
export interface ReviewFixApprovalEvidence {
  currentPrHeadSha: string;
  findingDispositions: readonly ReviewFixFindingDisposition[];
  policyAllows: boolean;
  /** Every required finding has a disposition. Kept apart from `policyAllows`, which is false while CI runs. */
  dispositionsComplete: boolean;
}

export interface ReviewFixAttemptDependencies {
  /** Test seam; production leaves it unset and reads `restate_retention_days` at build time. */
  retentionMs?: number;
  store: ReviewFixAttemptStorePort;
  worker: ReviewFixWorkerPort;
  finalizer: ReviewFixFinalizerPort;
  loadApprovalEvidence(attempt: PreparedReviewFixAttempt, result: ReviewFixResultMetadataV1): Promise<ReviewFixApprovalEvidence>;
  /** Serve readers; the shared helper owns registration retries. Read only by an attempt whose
   *  `load-prepared-attempt` result carries `serve: true` (AII-2498). */
  runnerRegistration?(attempt: PreparedReviewFixAttempt, runRef: string): Pick<RunnerDeploymentRegistrationOptions, "readUri" | "readContainerState" | "register">;
  /** Removes the runner's deployment after a served run. Required by a marked attempt. */
  removeRunnerDeployment?(deploymentId: string): Promise<void> | void;
  /** Marks the job row running after the runner registered, in the `runner-started` step. Required
   *  by a marked attempt, so the row does not stay `dispatched` for the whole served run. */
  markStarted?(attempt: PreparedReviewFixAttempt): void | Promise<void>;
  /** The AII-2497 result intake, with its own `onReviewFixResult` bound by the composition. */
  acceptReviewFixResult?(input: { body: RunnerResultBody; result: ReviewFixResultMetadataV1; dispatchId: string }): Promise<HandleRunnerResultOutput>;
  /** Closes the job row of a served run with its outcome, without releasing admission. */
  closeJobRow?(attemptId: AttemptId, terminal: WorkerTerminalOutcome): void | Promise<void>;
  /** The PR's current head, for a served answer that exited 0. */
  readPrHeadSha?(scope: ScopedPrIdentity): Promise<string | null>;
  /** Test seam; production uses the `ImplementationRun` bootstrap budget (10 minutes). */
  servedBootstrapMs?: number;
  /** Test seam for the runner registration retry interval; production uses 5 seconds. */
  servedRegistrationTickMs?: number;
  alert?(attemptId: AttemptId, reason: string): Promise<void>;
  /** Production composition registers ReviewFixPR beside this workflow. Keep
   * disabled for isolated workflow tests that register only ReviewFixAttempt. */
  notifyPrOnCompletion?: boolean;
  /** Overrides `REVIEW_FIX_UNKNOWN_LAUNCH_ALERT_MINUTES` (in milliseconds) for the
   * uncertain-launch alert threshold. Production composition must leave this unset
   * so the real two-minute threshold applies; a test exercising the alert
   * deterministically (rather than waiting two real minutes) supplies a short
   * value here, the same way a short `jobTimeoutMinutes` on an admission request
   * shrinks `deadlineAt` without touching the production buffer constant.
   * Scope callbacks must be pure: they are evaluated again on workflow replay. */
  unknownLaunchAlertMs?: number | ((scope: PreparedReviewFixAttempt["scope"]) => number);
  /** Test timing overrides; production uses a fixed 30-minute grace and five-minute backoff.
   * Scope callbacks must be pure: they are evaluated again on workflow replay. */
  unknownLaunchGraceMs?: number | ((scope: PreparedReviewFixAttempt["scope"]) => number);
  postDeadlineReconcileIntervalMs?: number | ((scope: PreparedReviewFixAttempt["scope"]) => number);
  /** Test seam for how often the workflow reads the run's status while it waits; production leaves it unset (60 s). */
  runStatusTickMs?: number;
}

type Wake =
  | { kind: "result"; result: ReviewFixResultMetadataV1 }
  | { kind: "cancel" }
  | { kind: "conflict" };

/** Whether a served stop observed a cancel: the `cancel` handler (or a conflicting result) resolved
 *  the `cancel` promise, or a Restate cancel was raced into the pause. */
type ServedStopCancel = "none" | "restate" | "handler";

export type ReviewFixAttemptCompletion =
  | { status: "finalized"; terminal: WorkerTerminalOutcome; approval: "applied" | "withheld" | "not_applicable"; approvalReason?: "terminal_result_head_mismatch" }
  | { status: "launch_unresolved" }
  | { status: "launch_rejected" }
  | { status: "deadline_before_launch" }
  | { status: "not_owner" };

function validKey(key: string, attemptId: unknown): AttemptId {
  const result = validateAttemptId(attemptId);
  if (!result.ok || result.value !== key) {
    throw new restate.TerminalError("review-fix attempt identity does not match workflow key");
  }
  return result.value;
}

function sameScope(a: PreparedReviewFixAttempt, b: ReviewFixResultMetadataV1): boolean {
  return a.attemptId === b.attemptId && a.scope.installationId === b.installationId
    && a.scope.repository === b.repository && a.scope.prNumber === b.prNumber;
}

/** Factory keeps tests' fake business state outside the endpoint. Recreating the
 * endpoint with these same durable doubles must not erase the admitted attempt. */
export function createReviewFixAttempt(deps: ReviewFixAttemptDependencies) {
  const { store, worker, finalizer } = deps;
  const retentionMs = deps.retentionMs ?? restateRetentionMs();
  const alertThreshold = deps.unknownLaunchAlertMs;
  const unknownLaunchAlertMs: (scope: PreparedReviewFixAttempt["scope"]) => number =
    typeof alertThreshold === "function"
      ? alertThreshold
      : () => alertThreshold ?? REVIEW_FIX_UNKNOWN_LAUNCH_ALERT_MINUTES * 60_000;

  async function alert(ctx: WorkflowSharedContext, attemptId: AttemptId, reason: string, step: string): Promise<void> {
    await ctx.run(step, async () => {
      if (deps.alert) await deps.alert(attemptId, reason);
      else console.warn(`[review-fix] ${attemptId}: ${reason}`);
    });
  }

  async function runAttempt(ctx: WorkflowContext, input: { attemptId: string }): Promise<{ completion: ReviewFixAttemptCompletion; scope: PreparedReviewFixAttempt["scope"]; endAlertDue: boolean }> {
    const attemptId = validKey(ctx.key, input?.attemptId);
    // The first journaled step also freezes whether the runner is a Restate service this
    // workflow calls. The mark comes from the backend alone: Fly Machines and local Docker are
    // served; GitHub Actions never is. An attempt whose step was recorded before this deploy has
    // no mark and keeps the polling path. Stored nowhere else: the launch plan and the wait both
    // read it from this journaled result. The composition's dependencies decide only whether a
    // *marked* attempt can run; they never change the mark, so a missing dependency fails loudly
    // instead of silently leaving a container attempt on the polling path.
    const attempt = await ctx.run("load-prepared-attempt", async () => {
      const found = await store.getPreparedAttempt(attemptId);
      if (!found) return null;
      const backend = found.executionBackend ?? "github-actions";
      return backend === "github-actions" ? found : { ...found, serve: true as const };
    });
    if (!attempt || attempt.attemptId !== attemptId || attempt.owner !== attemptId) {
      throw new restate.TerminalError("review-fix attempt is not prepared under this workflow key");
    }
    const serve = attempt.serve === true;
    // Every dependency a marked attempt needs. A pre-change journal result carries no mark, so it
    // never reaches this check; a marked attempt without them is a composition fault, not a reason
    // to fall back to polling (which would lose the runner's live model calls and its death).
    if (serve && (deps.runnerRegistration === undefined || deps.removeRunnerDeployment === undefined
      || deps.acceptReviewFixResult === undefined || deps.closeJobRow === undefined
      || deps.readPrHeadSha === undefined || deps.markStarted === undefined)) {
      throw new restate.TerminalError("served review-fix run requires the served dependencies");
    }

    const startedAt = await ctx.date.now();
    if (startedAt >= attempt.deadlineAt) {
      const revokedAt = startedAt;
      await ctx.run("revoke-expired-before-launch", () => store.revokeAuthority(attemptId, revokedAt));
      const recordedAt = await ctx.date.now();
      await ctx.run("record-expired-before-launch", () => finalizer.recordOutcome({
        attemptId, scope: attempt.scope, terminal: { status: "cancelled" },
      }, recordedAt));
      await ctx.run("release-expired-before-launch", () => store.releaseOwner(attempt.owner, "deadline_exceeded"));
      return { completion: { status: "deadline_before_launch" }, scope: attempt.scope, endAlertDue: false };
    }

    // A cancellation or conflicting early result can revoke authority before run starts.
    if (!await ctx.run("check-prelaunch-authority", () => store.hasCurrentAuthority(attemptId))) {
      const recordedAt = await ctx.date.now();
      await ctx.run("record-cancelled-before-launch", () => finalizer.recordOutcome({
        attemptId, scope: attempt.scope, terminal: { status: "cancelled" },
      }, recordedAt));
      await ctx.run("release-before-launch", () => store.releaseOwner(attempt.owner, "cancelled"));
      return { completion: { status: "not_owner" }, scope: attempt.scope, endAlertDue: false };
    }

    // The run is registered with `explicitCancellation`: Restate never throws at a pending await, so a
    // cancel is seen only where this arm is raced. Called fresh for each race, because the SDK hands out
    // a new promise after one resolves.
    const cancelArm = (): restate.RestatePromise<never> =>
      (ctx as unknown as restate.internal.ContextInternal).cancellation().map((): never => {
        throw new restate.TerminalError("Cancelled", { errorCode: 409 });
      });

    /**
     * The served path (AII-2498): the runner is a Restate service this workflow calls, so a fix's
     * model calls are journaled at once and its death is seen at once. It shares the launch,
     * binding, intake, approval and release rules with the polling path; only the wait and the
     * terminal read differ. Every exit ends through `endServedRunner`, so the machine is removed
     * inside `recordOutcome` before the deployment is removed.
     */
    async function runServed(
      ctx: WorkflowContext,
      attempt: PreparedReviewFixAttempt,
      execution: Extract<WorkerExecutionIdentity, { backend: "fly-machines" | "local-docker" }>,
      boundAt: number,
    ): Promise<{ completion: ReviewFixAttemptCompletion; scope: PreparedReviewFixAttempt["scope"]; endAlertDue: boolean }> {
      const scope = attempt.scope;
      const tickMs = deps.runStatusTickMs ?? RUN_STATUS_TICK_MS;
      const registrationTickMs = deps.servedRegistrationTickMs ?? SERVED_RUNNER_REGISTRATION_TICK_MS;
      const bootstrapDeadlineAt = Math.min(boundAt + (deps.servedBootstrapMs ?? SERVED_RUNNER_BOOTSTRAP_MS), attempt.deadlineAt);

      let deploymentId: string | undefined;
      let call: restate.InvocationPromise<unknown> | undefined;
      let callEnded = false;
      let stopBackend = true;
      let rowClosed = false;
      let outcomeRecorded = false;
      let validResult: ReviewFixResultMetadataV1 | null = null;
      let terminal: WorkerTerminalOutcome | null = null;
      let approval: Extract<ReviewFixAttemptCompletion, { status: "finalized" }>["approval"] = "not_applicable";
      let approvalReason: Extract<ReviewFixAttemptCompletion, { status: "finalized" }>["approvalReason"];
      // `endServedRunner` is the only failure that must escape: its stop error tells the caller the
      // backend may still be running, so the reservation stays. Every other error in the served path
      // ends the run through `finishUnusable`, so no stop, outcome, deployment removal or release is
      // skipped. `ending` is set before the helper is called; `ended` only once it returned.
      let ending = false;
      let ended = false;

      if (!deps.runnerRegistration || !deps.removeRunnerDeployment) {
        throw new restate.TerminalError("served review-fix run requires registration and deployment removal");
      }

      async function revoke(step: string): Promise<void> {
        const revokedAt = await ctx.date.now();
        await ctx.run(step, () => store.revokeAuthority(attempt.attemptId, revokedAt));
      }

      async function closeRow(outcome: WorkerTerminalOutcome): Promise<void> {
        if (rowClosed) return;
        rowClosed = true;
        if (!deps.closeJobRow) throw new restate.TerminalError("served review-fix run requires a job-row closer");
        await ctx.run("close-served-job-row", () => deps.closeJobRow!(attempt.attemptId, outcome));
      }

      /** Requests the stop in each round until the backend confirms the end, and alerts once at the deadline.
       *  With `watchCancel`, a run that produced a result is watched for a cancel until the stop is
       *  confirmed: the `cancel` handler (and a conflicting result) resolves the `cancel` promise,
       *  and a Restate cancel is raced into the pause. A Restate cancel revokes authority once here;
       *  the `cancel` handler already revoked it. After the first cancel the pause is a plain sleep,
       *  so a repeated cancel cannot make a fast loop. */
      async function stopAndConfirm(watchCancel = false): Promise<ServedStopCancel> {
        let warnedStop = false;
        let cancelled: ServedStopCancel = "none";
        for (let index = 0; ; index++) {
          if (watchCancel && cancelled === "none" && await ctx.promise<boolean>("cancel").peek()) {
            cancelled = "handler";
          }
          // The stop is about the machine, not the call: a registration that never opened one still
          // has a launched machine to stop. Only a runner that exited before registering skips it.
          // `worker.cancel` answers `unknown` when the stop fails, so each round requests it again.
          if (stopBackend) {
            await ctx.run(`cancel-served-worker-${index}`, () => worker.cancel(attempt.attemptId, execution));
          }
          const inspection = await ctx.run(`inspect-served-terminal-${index}`, () => worker.inspectTerminal(execution));
          if (inspection.reached) return cancelled;
          if (!warnedStop && await ctx.date.now() >= attempt.deadlineAt) {
            await alert(ctx, attempt.attemptId, "backend termination unconfirmed; occupancy retained", "alert-unconfirmed-stop");
            warnedStop = true;
          }
          if (watchCancel && cancelled === "none") {
            try {
              await restate.RestatePromise.race([ctx.sleep(INSPECTION_INTERVAL_MS), cancelArm()]);
            } catch (err) {
              if (restate.internal.isSuspendedError(err)) throw err;
              if (!(err instanceof restate.TerminalError && err.code === 409)) throw err;
              // A Restate cancel after a result still stops the runner and withholds approval. The
              // handler's revoke step is not journaled on this path, so revoke here once. After the
              // loop's last wait a Restate cancel has no effect; the `cancel` handler remains the
              // way to stop then, as it does on the path without the mark.
              await revoke("revoke-served-restate-cancel");
              cancelled = "restate";
            }
          } else {
            await ctx.sleep(INSPECTION_INTERVAL_MS);
          }
        }
      }

      async function recordOutcome(outcome: WorkerTerminalOutcome): Promise<void> {
        if (outcomeRecorded) return;
        outcomeRecorded = true;
        const recordedAt = await ctx.date.now();
        await ctx.run("record-served-outcome", () => finalizer.recordOutcome({
          attemptId: attempt.attemptId, scope, terminal: outcome,
        }, recordedAt));
      }

      /** A run without a usable answer: revoke, stop, confirm, record the given outcome. */
      async function stopUnusable(outcome: WorkerTerminalOutcome): Promise<void> {
        await revoke("revoke-served-unusable");
        await closeRow(outcome);
        await stopAndConfirm();
        await recordOutcome(outcome);
      }

      /** A run that gave a result: close the row, stop and confirm without revoking, then record.
       *  A cancel seen during the stop is returned so the caller withholds approval and releases
       *  as `cancelled`, while the recorded outcome stays the one the run produced. */
      async function stopResult(outcome: WorkerTerminalOutcome): Promise<ServedStopCancel> {
        await closeRow(outcome);
        const cancel = await stopAndConfirm(true);
        await recordOutcome(outcome);
        return cancel;
      }

      async function endServed(stop: () => Promise<void>): Promise<void> {
        ending = true;
        await endServedRunner(ctx, {
          ...(call ? { call } : {}),
          callEnded,
          stop,
          removeDeployment: deps.removeRunnerDeployment!,
          ...(deploymentId === undefined ? {} : { deploymentId }),
          label: "review-fix",
        });
        ended = true;
      }

      async function release(reason: ReviewFixReleaseReason): Promise<void> {
        await ctx.run("release-served-run", () => store.releaseOwner(attempt.owner, reason));
      }

      function completion(): { completion: ReviewFixAttemptCompletion; scope: PreparedReviewFixAttempt["scope"]; endAlertDue: boolean } {
        return {
          completion: { status: "finalized", terminal: terminal!, approval, ...(approvalReason ? { approvalReason } : {}) },
          scope, endAlertDue: false,
        };
      }

      async function finishUnusable(outcome: WorkerTerminalOutcome, reason: ReviewFixReleaseReason): Promise<ReturnType<typeof completion>> {
        terminal = outcome;
        await endServed(() => stopUnusable(outcome));
        await release(reason);
        return completion();
      }

      /** The served path's work. Every failure it raises that is not a suspension is handled by
       *  `runServed`'s catch, which ends the run through `finishUnusable` unless `endServedRunner`
       *  itself failed. */
      async function body(): Promise<{ completion: ReviewFixAttemptCompletion; scope: PreparedReviewFixAttempt["scope"]; endAlertDue: boolean }> {
        // 1. Register the deployment and open the call. A cancel during registration is seen when
        // the registration ends: the wait's cancel arm fires at once, at the latest at its deadline.
        let started: Awaited<ReturnType<typeof startServedRunner>> | undefined;
        try {
          started = await startServedRunner(ctx, {
            ...deps.runnerRegistration!(attempt, execution.runRef),
            expectedServiceName: `Runner_${attempt.attemptId}`,
            bootstrapDeadlineAt,
            sleepMs: registrationTickMs,
            onAccepted: (accepted) => { deploymentId = accepted; },
          });
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          started = undefined;
        }

        // A `cancel` signal or a Restate cancel that arrived during registration wins over how the
        // registration ended: the attempt ends as cancelled, with whatever the registration returned.
        let cancelledDuringStart = (await ctx.promise<boolean>("cancel").peek()) !== undefined;
        try {
          await restate.RestatePromise.race([cancelArm(), ctx.sleep(1)]);
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          if (!(err instanceof restate.TerminalError && err.code === 409)) throw err;
          cancelledDuringStart = true;
        }
        if (cancelledDuringStart) {
          if (started?.ok) {
            deploymentId = started.deploymentId;
            call = started.call;
          } else {
            stopBackend = !(started?.ok === false && started.reason === "exited");
          }
          return await finishUnusable({ status: "cancelled" }, "cancelled");
        }

        if (!started || !started.ok) {
          // A runner that exited before it registered is only confirmed; the stop is skipped.
          stopBackend = !(started?.ok === false && started.reason === "exited");
          const reason: ReviewFixReleaseReason = started?.ok === false && started.reason === "bootstrap timeout"
            ? "deadline_exceeded"
            : started?.ok === false && started.reason === "rejected" ? "launch_rejected" : "finalized";
          return await finishUnusable({ status: "failed", reason: SERVED_FAILURE_REASON }, reason);
        }

        deploymentId = started.deploymentId;
        call = started.call;
        await ctx.run("runner-started", async () => { await deps.markStarted!(attempt); });
        ctx.set("step", "wait");

        // 2. Wait on the call. A result arriving before the call ends is not an event: the exit code
        // is not known until the call settles, so only the call, a cancel, or the deadline ends it.
        let event: Awaited<ReturnType<typeof awaitOwnedRun>> | undefined;
        let cancelled = false;
        try {
          event = await awaitOwnedRun(ctx, {
            signals: ["cancel"],
            resultSignal: "runner-ended",
            totalDeadlineAt: attempt.deadlineAt,
            tickMs,
            startedSeen: true,
            callArm: call,
            cancelArm,
          });
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          if (!(err instanceof restate.TerminalError && err.code === 409)) throw err;
          cancelled = true;
        }

        if (cancelled || (event?.kind === "signal" && event.name === "cancel")) {
          // A Restate cancel and the `cancel` handler (and a conflicting result, which resolves the
          // same signal) end the attempt as cancelled, as the polling path does.
          return await finishUnusable({ status: "cancelled" }, "cancelled");
        }
        if (!event) throw new restate.TerminalError("served review-fix wait produced no event");
        if (event.kind === "total_timeout") {
          return await finishUnusable({ status: "failed", reason: SERVED_FAILURE_REASON }, "deadline_exceeded");
        }
        if (event.kind === "call_failed") {
          callEnded = true;
          return await finishUnusable({ status: "failed", reason: SERVED_FAILURE_REASON }, "finalized");
        }
        if (event.kind !== "call_ended") {
          throw new restate.TerminalError(`served review-fix wait returned unexpected event: ${event.kind}`);
        }

        callEnded = true;
        let body: unknown;
        try { body = await call; } catch { body = undefined; }
        const record = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
        const exitCode = typeof record?.exitCode === "number" ? record.exitCode : undefined;
        const rawMarker = record?.reviewFix;

        if (rawMarker === undefined) {
          // No marker: the fix pushed no commit. Its usage and reason are the whole answer; it can
          // never approve, and the row closes as failed even when the exit code is 0. Lost usage
          // must not hold the reservation, so an exhausted usage step is logged and the cleanup
          // continues; a malformed body that makes `toRecordedUsage` throw is handled by the
          // outer catch, which takes the same cleanup path.
          const usage = toRecordedUsage(body as Parameters<typeof toRecordedUsage>[0]);
          try {
            await ctx.run("record-served-usage", () => { recordUsage(attempt.attemptId, usage); }, { maxRetryAttempts: 3 });
          } catch (err) {
            if (restate.internal.isSuspendedError(err)) throw err;
            console.error(`[review-fix] recording served usage failed for ${attempt.attemptId}`);
          }
          const reason = typeof record?.failureReason === "string" ? record.failureReason : SERVED_FAILURE_REASON;
          return await finishUnusable({ status: "failed", reason }, "finalized");
        }

        const checked = validateReviewFixResultMetadata(rawMarker);
        if (!checked.ok) {
          return await finishUnusable({ status: "failed", reason: SERVED_FAILURE_REASON }, "finalized");
        }
        // The web callback compares the marker with the authenticated attempt before it stores the
        // result. Apply the same binding here: a valid marker naming another attempt (or another
        // execution) must never reach the intake, because `recordResult` would store it under the
        // attempt the marker names.
        if (!sameScope(attempt, checked.value) || !resultMatchesExecution(checked.value, execution)) {
          return await finishUnusable({ status: "failed", reason: SERVED_FAILURE_REASON }, "finalized");
        }
        validResult = checked.value;

        // 3. The AII-2497 intake. Its journaled step throws only for the 503 answer, so it retries
        // only then; stored, duplicate, conflict and stale are durable answers. A persistence
        // failure uses the step's three attempts and then reaches the outer catch.
        if (!deps.acceptReviewFixResult) throw new restate.TerminalError("served review-fix run requires result intake");
        let intake: HandleRunnerResultOutput | undefined;
        try {
          intake = await ctx.run("accept-served-runner-result", async () => {
            const answer = await deps.acceptReviewFixResult!({
              body: body as RunnerResultBody, result: checked.value, dispatchId: attempt.attemptId,
            });
            // A plain Error is retried by the engine; only the 503 answer takes this path, so the
            // intake tries again only then. A terminal error would not be retried at all.
            if (answer.status === 503) throw new Error(SERVED_INTAKE_UNAVAILABLE);
            return answer;
          }, { maxRetryAttempts: 3 });
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          // The exhausted step surfaces as a TerminalError wrapping the last message. Anything
          // else (a persistence failure, a cancel) is not the intake's own 503 answer.
          if (!(err instanceof Error) || !err.message.includes(SERVED_INTAKE_UNAVAILABLE)) throw err;
          intake = undefined;
        }
        if (!intake) {
          return await finishUnusable({ status: "failed", reason: SERVED_FAILURE_REASON }, "finalized");
        }

        // 4. The answer's exit code decides the terminal outcome, because the stop gives no exit
        // code 0. A conflict or a stale answer keeps the existing rules: never approve.
        if (exitCode === 0) {
          // The head is read inside a named, bounded step: a replay reuses the recorded value
          // instead of issuing a second GitHub request that could pick a different terminal outcome,
          // and an exhausted read becomes `failed` (never an approval) while cleanup still runs.
          const head = await readBoundedOwnedRun<string | null>(ctx, "read-pr-head",
            () => deps.readPrHeadSha!(scope), null);
          terminal = head ? { status: "succeeded", outputCommit: head } : { status: "failed", reason: SERVED_FAILURE_REASON };
        } else {
          terminal = { status: "failed", reason: SERVED_FAILURE_REASON };
        }
        if (!(intake.status === 200 && (intake.body.outcome === "stored" || intake.body.outcome === "duplicate"))) {
          validResult = null;
        }

        let stopCancel: ServedStopCancel = "none";
        await endServed(async () => { stopCancel = await stopResult(terminal!); });

        // 5. The present approval rules, with the outcome already recorded by the stop. A cancel
        // seen before the stop was confirmed withholds approval and releases as `cancelled`, as the
        // path without the mark does; the recorded outcome stays the one the run produced.
        if (stopCancel === "none" && terminal.status === "succeeded" && validResult && terminal.outputCommit === validResult.outputCommit) {
          const currentAuthority = await ctx.run("check-final-authority", () => store.hasCurrentAuthority(attempt.attemptId));
          if (currentAuthority) {
            const evidence = await ctx.run("load-approval-evidence", () => deps.loadApprovalEvidence(attempt, validResult!));
            const effect = await ctx.run("apply-approval-once", () => finalizer.applyApproval({
              attemptId: attempt.attemptId, scope, result: validResult!,
              currentAuthority,
              currentPrHeadSha: evidence.currentPrHeadSha,
              findingDispositions: evidence.findingDispositions,
              policyAllows: evidence.policyAllows,
              dispositionsComplete: evidence.dispositionsComplete,
            }));
            approval = effect.status === "applied" || effect.status === "already_applied" ? "applied" : "withheld";
          } else {
            approval = "withheld";
          }
        } else if (stopCancel === "none" && terminal.status === "succeeded" && validResult && terminal.outputCommit !== validResult.outputCommit) {
          approval = "withheld";
          approvalReason = "terminal_result_head_mismatch";
        }
        await release(stopCancel === "none" ? "finalized" : "cancelled");
        return completion();
      }

      try {
        return await body();
      } catch (err) {
        if (restate.internal.isSuspendedError(err)) throw err;
        // `endServedRunner` failed (its stop error) or the run already ended: keep the present
        // behavior and let the reservation stay, because the backend may still be running.
        if (ending || ended) throw err;
        return await finishUnusable({ status: "failed", reason: SERVED_FAILURE_REASON }, "finalized");
      }
    }

    const plan: WorkerLaunchPlan = await worker.prepare(attempt); // pure, deterministic adapter obligation
    if (plan.attemptId !== attemptId || plan.scope.installationId !== attempt.scope.installationId
      || plan.scope.repository !== attempt.scope.repository || plan.scope.prNumber !== attempt.scope.prNumber
      || (plan.executionBackend ?? "github-actions") !== (attempt.executionBackend ?? "github-actions")
      || (plan.serve === true) !== serve
      || plan.deadlineAt !== attempt.deadlineAt || plan.taskText !== attempt.taskText) {
      throw new restate.TerminalError("worker launch plan differs from immutable prepared attempt");
    }

    // Intent and dispatch MUST share a single ctx.run closure. If the external
    // dispatch succeeded but the journal write or response was lost, re-execution
    // sees already_recorded and reconciles; it never calls launch a second time.
    const launch: WorkerLaunchOutcome = await ctx.run("launch-once", async () => {
      const intent = await store.recordLaunchIntent(attemptId);
      if (intent.status === "already_recorded") return { status: "unknown" };
      try {
        const raw = await worker.launch(plan);
        const checked = validateWorkerLaunchOutcome(raw);
        return checked.ok ? checked.value : { status: "unknown" };
      } catch {
        return { status: "unknown" };
      }
    });

    if (launch.status === "rejected") {
      const recordedAt = await ctx.date.now();
      await ctx.run("record-rejected-outcome", () => finalizer.recordOutcome({
        attemptId, scope: attempt.scope, terminal: { status: "failed", reason: launch.reason },
      }, recordedAt));
      await ctx.run("release-rejected-launch", () => store.releaseOwner(attempt.owner, "launch_rejected"));
      return { completion: { status: "launch_rejected" }, scope: attempt.scope, endAlertDue: false };
    }

    let execution: WorkerExecutionIdentity;
    if (launch.status === "accepted") {
      execution = normalizeExecutionIdentity(launch.execution);
    } else {
      const unknownSince = await ctx.date.now();
      const unknownLaunchGraceMs = typeof deps.unknownLaunchGraceMs === "function"
        ? deps.unknownLaunchGraceMs(attempt.scope)
        : deps.unknownLaunchGraceMs ?? UNKNOWN_LAUNCH_GRACE_MS;
      const postDeadlineReconcileIntervalMs = typeof deps.postDeadlineReconcileIntervalMs === "function"
        ? deps.postDeadlineReconcileIntervalMs(attempt.scope)
        : deps.postDeadlineReconcileIntervalMs ?? POST_DEADLINE_RECONCILE_INTERVAL_MS;
      const unresolvedUntil = attempt.deadlineAt + unknownLaunchGraceMs;
      let revoked = false;
      let warned = false;
      let lookupIndex = 0;
      let restateCancelled = false;
      for (;;) {
        const checkedAt = await ctx.date.now();
        if (restateCancelled || await ctx.promise<boolean>("cancel").peek() || checkedAt >= unresolvedUntil) {
          await ctx.run("revoke-terminal-unresolved-launch", () => store.revokeAuthority(attemptId, checkedAt));
          await ctx.run("record-unresolved-launch", () => finalizer.recordOutcome({
            attemptId, scope: attempt.scope, terminal: { status: "launch_unresolved" },
          }, checkedAt));
          // No execution identity means no proof of termination. Only an operator
          // may release this reservation after checking GitHub.
          return { completion: { status: "launch_unresolved" }, scope: attempt.scope, endAlertDue: !warned };
        }
        const lookup = await ctx.run(`reconcile-${lookupIndex++}`, () => worker.reconcile(attemptId, attempt.scope));
        if (lookup.status === "found") {
          execution = normalizeExecutionIdentity(lookup.execution);
          break;
        }
        // Even an empty exact search cannot prove the dispatch never started.
        // A deadline or cancellation revokes authority, not occupancy.
        const now = await ctx.date.now();
        if (!warned && now - unknownSince >= unknownLaunchAlertMs(attempt.scope)) {
          await alert(ctx, attemptId, "launch identity still unresolved; occupancy retained", "alert-unknown-launch");
          warned = true;
        }
        if (now >= attempt.deadlineAt && !revoked) {
          await ctx.run("revoke-unresolved-launch", () => store.revokeAuthority(attemptId, now));
          revoked = true;
        }
        try {
          await restate.RestatePromise.race([
            ctx.promise<boolean>("cancel").get(),
            ctx.sleep(reviewFixAttemptWaitDelay(
              now, attempt.deadlineAt, unresolvedUntil, RECONCILE_INTERVAL_MS, postDeadlineReconcileIntervalMs,
            )),
            cancelArm(),
          ]);
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          if (!(err instanceof restate.TerminalError && err.code === 409)) throw err;
          // A Restate cancel takes the same path as the `cancel` handler: the loop's next check records
          // `launch_unresolved` and keeps the reservation, because no execution identity was found.
          restateCancelled = true;
        }
      }
    }

    /**
     * A served runner whose reservation was lost during the launch is still live, and a served
     * runner does not exit by itself. Stop it once and close its job row as failed: the release
     * that made the binding answer `not_owner` and the failed row let the machine reaper remove
     * the machine. The stop is not retried, because nothing is left to release; a failed stop
     * still closes the row. Nothing is recorded or released for the attempt here.
     */
    async function stopUnownedServedRunner(boundExecution: WorkerExecutionIdentity): Promise<void> {
      if (boundExecution.backend !== "fly-machines" && boundExecution.backend !== "local-docker") {
        throw new restate.TerminalError("served review-fix run requires a container execution");
      }
      try {
        await ctx.run("cancel-unowned-served-worker", () => worker.cancel(attemptId, boundExecution), { maxRetryAttempts: 1 });
      } catch (err) {
        if (restate.internal.isSuspendedError(err)) throw err;
        if (!(err instanceof restate.TerminalError) || err.code === 409) throw err;
        console.error(`[review-fix] stopping the unowned served runner failed for ${attemptId}`);
      }
      await ctx.run("close-unowned-served-job-row", () => deps.closeJobRow!(attemptId, {
        status: "failed", reason: SERVED_FAILURE_REASON,
      }));
    }

    const boundAt = await ctx.date.now();
    const bound = await ctx.run("bind-exact-execution", () => store.bindExecution(attemptId, execution, boundAt));
    if (bound.status === "not_owner") {
      if (serve) await stopUnownedServedRunner(execution);
      return { completion: { status: "not_owner" }, scope: attempt.scope, endAlertDue: false };
    }
    if (bound.status === "already_bound" && !sameExecution(normalizeExecutionIdentity(bound.execution), execution)) {
      const revokedAt = await ctx.date.now();
      await ctx.run("revoke-conflicting-execution", () => store.revokeAuthority(attemptId, revokedAt));
      await alert(ctx, attemptId, "different execution already bound; occupancy retained", "alert-conflicting-execution");
      throw new restate.TerminalError("attempt was already bound to a different execution");
    }

    if (serve) {
      if (execution.backend !== "fly-machines" && execution.backend !== "local-docker") {
        throw new restate.TerminalError("served review-fix run requires a container execution");
      }
      return await runServed(ctx, attempt, execution, boundAt);
    }

    let wake: Wake;
    let readIndex = 0;
    try {
      const event = await awaitOwnedRun(ctx, {
        signals: ["wake"],
        resultSignal: "wake",
        totalDeadlineAt: attempt.deadlineAt,
        tickMs: deps.runStatusTickMs ?? RUN_STATUS_TICK_MS,
        readStatus: () => readOwnedRunStatus(ctx, `read-run-status-${readIndex++}`, async () => {
          const inspection = await worker.inspectTerminal(execution);
          return inspection.reached ? "ended" : "unknown";
        }),
        cancelArm,
      });
      if (event.kind === "signal" && event.name === "wake") {
        wake = event.value as Wake;
      } else if (event.kind === "status" && event.status === "ended") {
        // The run ended: a result that already arrived wins; otherwise take the stop-and-confirm path.
        const peeked = await ctx.promise<Wake>("wake").peek();
        wake = peeked ?? { kind: "cancel" };
      } else if (event.kind === "total_timeout") {
        wake = { kind: "cancel" }; // deadline follows the same stop-and-confirm path
      } else {
        throw new restate.TerminalError(`review-fix wait returned unexpected event: ${event.kind}`);
      }
    } catch (err) {
      if (restate.internal.isSuspendedError(err)) throw err;
      if (!(err instanceof restate.TerminalError && err.code === 409)) throw err;
      // A Restate cancel takes the same path as the `cancel` handler: revoke, stop the runner, confirm,
      // record and release as `cancelled`. `run` never resolves the `cancel` and `wake` promises itself,
      // because the handler may resolve them at the same moment and the second resolution fails.
      wake = { kind: "cancel" };
    }

    let validResult: ReviewFixResultMetadataV1 | null = null;
    if (wake.kind === "result" && sameScope(attempt, wake.result)
      && resultMatchesExecution(wake.result, execution)) {
      validResult = wake.result;
    } else {
      const revokedAt = await ctx.date.now();
      await ctx.run("revoke-after-cancel-or-invalid-result", () => store.revokeAuthority(attemptId, revokedAt));
    }

    // Cancellation can arrive after a valid result woke the main workflow. Its
    // handler revokes authority immediately; this loop still requests stop and
    // never releases capacity until the backend itself confirms terminal.
    let cancelled = validResult === null;
    let inspectionIndex = 0;
    let warnedStop = false;
    let terminal: WorkerTerminalOutcome;
    for (;;) {
      if (!cancelled && await ctx.promise<boolean>("cancel").peek()) {
        cancelled = true;
      }
      const checkedAt = await ctx.date.now();
      if (!cancelled && checkedAt >= attempt.deadlineAt) {
        cancelled = true;
        await ctx.run("revoke-at-deadline", () => store.revokeAuthority(attemptId, checkedAt));
      }
      if (cancelled) {
        await ctx.run(`cancel-worker-${inspectionIndex}`, () => worker.cancel(attemptId, execution));
      }
      const inspection = await ctx.run(`inspect-terminal-${inspectionIndex++}`, () => worker.inspectTerminal(execution));
      if (inspection.reached) {
        terminal = inspection.outcome;
        break;
      }
      if (!warnedStop && await ctx.date.now() >= attempt.deadlineAt) {
        await alert(ctx, attemptId, "backend termination unconfirmed; occupancy retained", "alert-unconfirmed-stop");
        warnedStop = true;
      }
      try {
        // Once cancelled there is nothing more to see, so the pause never depends on how the SDK
        // repeats a cancel; only an uncancelled wait races the arm.
        await (cancelled
          ? ctx.sleep(INSPECTION_INTERVAL_MS)
          : restate.RestatePromise.race([ctx.sleep(INSPECTION_INTERVAL_MS), cancelArm()]));
      } catch (err) {
        if (restate.internal.isSuspendedError(err)) throw err;
        if (!(err instanceof restate.TerminalError && err.code === 409)) throw err;
        // A Restate cancel after a valid result still stops the runner and withholds approval. The
        // handler's revoke step is not journaled on this path, so revoke here once. After the loop's
        // last wait, a Restate cancel has no effect; the `cancel` handler remains the way to stop then.
        const revokedAt = await ctx.date.now();
        await ctx.run("revoke-restate-cancel", () => store.revokeAuthority(attemptId, revokedAt));
        cancelled = true;
      }
    }

    let approval: Extract<ReviewFixAttemptCompletion, { status: "finalized" }>["approval"] = "not_applicable";
    let approvalReason: Extract<ReviewFixAttemptCompletion, { status: "finalized" }>["approvalReason"];
    if (terminal.status === "succeeded" && validResult && !cancelled
      && terminal.outputCommit === validResult.outputCommit) {
      const recordedAt = await ctx.date.now();
      await ctx.run("record-success-outcome", () => finalizer.recordOutcome({
        attemptId, scope: attempt.scope, terminal,
      }, recordedAt));
      const currentAuthority = await ctx.run("check-final-authority", () => store.hasCurrentAuthority(attemptId));
      if (currentAuthority) {
        const evidence = await ctx.run("load-approval-evidence", () => deps.loadApprovalEvidence(attempt, validResult));
        const effect = await ctx.run("apply-approval-once", () => finalizer.applyApproval({
          attemptId, scope: attempt.scope, result: validResult,
          currentAuthority,
          currentPrHeadSha: evidence.currentPrHeadSha,
          findingDispositions: evidence.findingDispositions,
          policyAllows: evidence.policyAllows,
          dispositionsComplete: evidence.dispositionsComplete,
        }));
        approval = effect.status === "applied" || effect.status === "already_applied" ? "applied" : "withheld";
      } else {
        approval = "withheld";
      }
    } else {
      if (terminal.status === "succeeded" && validResult && !cancelled
        && terminal.outputCommit !== validResult.outputCommit) {
        // Preserve the backend fact and accepted callback separately. Neither
        // head can authorize approval while these observations disagree.
        approval = "withheld";
        approvalReason = "terminal_result_head_mismatch";
      }
      const recordedAt = await ctx.date.now();
      await ctx.run("record-terminal-outcome", () => finalizer.recordOutcome({
        attemptId, scope: attempt.scope, terminal,
      }, recordedAt));
    }

    await ctx.run("release-confirmed-terminal", () => store.releaseOwner(
      attempt.owner, cancelled ? "cancelled" : "finalized",
    ));
    return { completion: { status: "finalized", terminal, approval, ...(approvalReason ? { approvalReason } : {}) }, scope: attempt.scope, endAlertDue: false };
  }

  async function run(ctx: WorkflowContext, input: { attemptId: string }): Promise<ReviewFixAttemptCompletion> {
    const { completion, scope, endAlertDue } = await runAttempt(ctx, input);
    if (deps.notifyPrOnCompletion) {
      // The durable send is recorded after the terminal business state. A
      // replay cannot clear a successor: ReviewFixPR.completed compares IDs.
      ctx.genericSend({
        service: "ReviewFixPR", method: "completed", key: reviewFixPRKey(scope),
        parameter: { attemptId: input.attemptId }, inputSerde: restate.serde.json,
      });
    }
    // Append after every existing command, including the completion send, so
    // in-flight journals replay without inserting a step before recorded work.
    // Journaled loop values rebuild warned, excluding the threshold alert.
    if (endAlertDue) {
      await alert(ctx, input.attemptId, "launch identity still unresolved; occupancy retained", "alert-unknown-launch-at-end");
    }
    return completion;
  }

  async function result(ctx: WorkflowSharedContext, raw: ReviewFixResultMetadataV1 & { usage?: RecordedUsage }): Promise<ResultIntakeOutcome & { fingerprint: string }> {
    const checked = validateReviewFixResultMetadata(raw);
    // Validator details can contain an attacker-supplied field value. Keep the
    // journal-visible error generic; authenticated callback logs can use a
    // separate redacted diagnostic path at the adapter boundary.
    if (!checked.ok) throw new restate.TerminalError("invalid review-fix result metadata");
    const attemptId = validKey(ctx.key, checked.value.attemptId);
    const receivedAt = await ctx.date.now();
    const outcome = await ctx.run("store-result", () => store.recordResult(attemptId, checked.value, receivedAt));
    if (outcome.status === "stored" || outcome.status === "duplicate") {
      await acceptOwnedRunReport(ctx, "report", { ...(raw.usage ? { usage: raw.usage } : {}) }, (value) => {
        if (!value.usage) return;
        const dispatchId = acceptedReviewFixDispatchId(checked.value);
        if (dispatchId) recordUsage(dispatchId, value.usage);
      });
      // The runner callback forwards here over the ingress and writes nothing itself, so
      // `store-result` is the only writer of the accepted result. A first call stores; an
      // identical retry (a fresh key past the idempotency retention) returns `duplicate`
      // without a second write. Either way the workflow must wake.
      const wake = ctx.promise<Wake>("wake");
      if (await wake.peek() === undefined) await wake.resolve({ kind: "result", result: outcome.status === "stored" ? outcome.result : checked.value });
    } else if (outcome.status === "conflict") {
      const revokedAt = await ctx.date.now();
      await ctx.run("revoke-conflicting-result", () => store.revokeAuthority(attemptId, revokedAt));
      const cancellation = ctx.promise<boolean>("cancel");
      if (await cancellation.peek() === undefined) await cancellation.resolve(true);
      const wake = ctx.promise<Wake>("wake");
      if (await wake.peek() === undefined) await wake.resolve({ kind: "conflict" });
    } else if (outcome.status === "stale") {
      // A stale result after the final outcome is already recorded (store.recordResult
      // returns "stale" only once the dispatch is inactive or the row is already
      // finalized) must never rewrite that outcome — this branch does nothing to
      // durable state beyond the alert itself, which is the only required signal.
      await alert(ctx, attemptId, `stale result rejected: ${outcome.reason}`, "alert-stale-result");
    }
    return { ...outcome, fingerprint: ownedRunReportFingerprint(raw) };
  }

  async function cancel(ctx: WorkflowSharedContext, raw: { attemptId: string }): Promise<void> {
    const attemptId = validKey(ctx.key, raw?.attemptId);
    const revokedAt = await ctx.date.now();
    await ctx.run("revoke-cancelled-attempt", () => store.revokeAuthority(attemptId, revokedAt));
    const cancellation = ctx.promise<boolean>("cancel");
    if (await cancellation.peek() === undefined) await cancellation.resolve(true);
    const wake = ctx.promise<Wake>("wake");
    if (await wake.peek() === undefined) await wake.resolve({ kind: "cancel" });
  }

  /**
   * One step report from a served runner (AII-2497). The workflow key is the attempt id, which
   * is also the dispatch id its launch recorded in `dispatch_log`; writing the same row the
   * implementation workflow writes keeps the live step view identical.
   */
  async function step(ctx: WorkflowSharedContext, value: Step): Promise<void> {
    await ctx.run("write-step", () => {
      const job = getJobByDispatchId(ctx.key);
      if (!job) throw new restate.TerminalError("job_not_found", { errorCode: 404 });
      upsertStepRecord(job.id, value);
    });
  }

  /**
   * One finished model call, sent while the run is live. A singleton list is not the whole
   * list, so this never marks usage complete; the accepted result does that.
   */
  async function recordInvocation(ctx: WorkflowSharedContext, record: InvocationRecordV1): Promise<void> {
    await ctx.run("record-invocation", () => {
      recordUsage(ctx.key, { ...toRecordedUsage({ invocations: [record] }), listWhole: false });
    });
  }

  return restate.workflow({
    name: "ReviewFixAttempt",
    handlers: {
      run: restate.handlers.workflow.workflow({
        journalRetention: retentionMs,
        // A cancel is seen only through `cancelArm`, so it never interrupts a step. The workflow then
        // stops and confirms the runner itself instead of leaving the reservation held.
        explicitCancellation: true,
      }, run),
      result: restate.handlers.workflow.shared({
        journalRetention: retentionMs,
        idempotencyRetention: retentionMs,
      }, result),
      cancel: restate.handlers.workflow.shared({
        journalRetention: retentionMs,
        idempotencyRetention: retentionMs,
      }, cancel),
      // Served runners report live progress and finished model calls to these (AII-2497), the
      // same handler names `ImplementationRun` exposes.
      step: restate.handlers.workflow.shared<void, Step>({ journalRetention: retentionMs }, step),
      recordInvocation: restate.handlers.workflow.shared<void, InvocationRecordV1>({ journalRetention: retentionMs }, recordInvocation),
    },
    options: { workflowRetention: retentionMs },
  });
}
