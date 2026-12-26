/**
 * `PlanningRun` — the workflow that owns one planning run after its reservation (AII-1019).
 * It launches the run in a journaled step, waits for it with `awaitOwnedRun`, confirms the run
 * ended, and releases the `dispatch_admissions` reservation. The workflow is backend-neutral:
 * every backend call is a plain function in `PlanningRunDependencies`, called inside `ctx.run`.
 *
 * Modeled on `createKgRefreshWorkflow` (`src/restate/kg-refresh-workflow.ts`): the factory, the
 * reconcile-first `dispatch` step, the `awaitOwnedRun` call with `readStatus`, and the
 * `finally` release. Contract: ADR 034 / ADR 035, `docs/restate.md` § "The owned-run wait".
 *
 * Two paths share the `dispatch` step. GitHub Actions keeps the status reads and the `report`
 * callback. Fly Machines and local Docker (`serve: true` in the journaled `dispatch` result,
 * AII-2479) register the runner's deployment, call `Runner_<dispatchId>.run` through Restate and take
 * the plan from the call's result; every end there closes the row and releases, and an end with
 * no result at all also parks the issue. A failure that the runner reports closes the row and does
 * not park it.
 * A `dispatch` result without `serve` replays on the first path, so a run in flight at a deploy
 * keeps its command sequence.
 */
import { LESSON_SEARCH_LIMIT, pastLessonsSearchArgs, renderPastLessons } from "../pipeline/past-lessons.js";
import { serviceCaller } from "../mcp-identity.js";
import type { orchestratorTools } from "./tools.js";
import { ownedRunReportFingerprint } from "./owned-run-report-fingerprint.js";
import * as restate from "@restatedev/restate-sdk";
import type { WorkflowContext, WorkflowSharedContext } from "@restatedev/restate-sdk";
import { serde } from "@restatedev/restate-sdk-zod";
import { z } from "zod";
import type { DispatchAdmissionReleaseReason } from "../dispatch-admission.js";
import { PLANNING_TTL_SECONDS } from "../runner-tokens.js";
import { recordUsage, toRecordedUsage, type RecordedUsage } from "../agent-usage.js";
import type { InvocationRecordV1 } from "../pipeline/types.js";
import { acceptOwnedRunReport, cleanupOwnedRun, readBoundedOwnedRun, readOwnedRunStatus, reportOwnedRunOutcome, reserveOwnedRun, startServedRunner, type OwnedRunReportResult } from "./owned-run-lifecycle.js";
import { awaitOwnedRun, type OwnedRunStatus } from "./owned-run-wait.js";
import type { RunnerDeploymentRegistrationOptions } from "./runner-registration.js";
import { removeDeployment } from "./admin-api.js";
import { restateRetentionMs } from "./retention.js";

export const PLANNING_CONTEXT_ISSUE_TITLE_KEY = "issueTitle";
export const PLANNING_CONTEXT_PAST_LESSONS_KEY = "pastLessons";
/** The short queries (JSON string list) the submitter built from the title and declared files. */
export const PLANNING_CONTEXT_LESSON_QUERIES_KEY = "lessonQueries";

/**
 * The key's value as a list of queries, or `undefined` when it is absent or not a
 * list of strings. Absent and malformed both fall back to the legacy title query, which
 * keeps the journal of a run started before this key existed valid.
 */
export function parseLessonQueries(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || !parsed.every((query) => typeof query === "string")) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

const ORCHESTRATOR_TOOLS: { name: "orchestratorTools" } = { name: "orchestratorTools" };

/** How often the wait reads the run's status. */
export const PLANNING_RUN_TICK_MS = 30 * 1000;
/** How often the confirm phase reads the status after a `report`. */
export const PLANNING_RUN_CONFIRM_TICK_MS = 5 * 1000;
/** How long the confirm phase waits for `ended` after a `report`. */
export const PLANNING_RUN_CONFIRM_WINDOW_MS = 2 * 60 * 1000;
/** How long a run may show no started evidence. */
export const PLANNING_RUN_BOOTSTRAP_MS = 10 * 60 * 1000;
/** How long a run may last: the planning token's lifetime. */
export const PLANNING_RUN_TOTAL_MS = PLANNING_TTL_SECONDS * 1000;
/** How long the escape path keeps looking for a run whose launch call may still complete after a cancel. */
export const PLANNING_RUN_ESCAPE_WAIT_MS = 60 * 1000;
/** How long the escape path sleeps between those lookups. */
export const PLANNING_RUN_ESCAPE_TICK_MS = 5 * 1000;
/** How long the workflow waits for `ended` after it stops a run at a deadline. */
export const PLANNING_RUN_STOP_MARGIN_MS = 10 * 60 * 1000;
/** How long the intake of a served runner's result retries: the runner repeats its callback for about 18 minutes. */
export const PLANNING_RUN_INTAKE_RETRY_MS = 15 * 60 * 1000;

/** Message of the 404 `TerminalError` `report` throws for a key no `run` has started under. */
export const PLANNING_RUN_NOT_FOUND_MESSAGE = "planning-run workflow not found";

/** The `PlanningRun.run` input: plain JSON that names the dispatch. It holds no token and no secret. */
export const planningRunInputSchema = z.object({
  dispatchId: z.string().min(1),
  teamKey: z.string(),
  issueId: z.string(),
  issueIdentifier: z.string(),
  /** The planning context values the launch needs (repository, branch, models, ...). */
  planningContext: z.record(z.string(), z.string()).default({}),
  backend: z.enum(["github-actions", "fly-machines", "local-docker"]),
}).strict();

export type PlanningRunInput = z.infer<typeof planningRunInputSchema>;

export interface PlanningLaunchResult {
  outcome: "accepted" | "rejected" | "unknown";
  jobId?: string;
  /** Frozen launch-time mode: the runner is a Restate service the workflow calls. Absent in historical dispatch journals. */
  serve?: boolean;
  /**
   * Frozen with `serve`: this orchestrator made the dispatch, so it may make the second call when the
   * runner asks for one. Absent in a historical dispatch journal, whose run keeps its old command
   * sequence (AII-2534).
   */
  planCheck?: true;
}

export type PlanningFinishOutcome = { kind: "run_ended" } | { kind: "deadline" } | { kind: "cancelled" };

export interface PlanningRunStatusResult {
  step: string | null;
  dispatchId: string | null;
  jobId: string | null;
}

export interface PlanningRunResult {
  /** `refused`: the reservation was refused, so nothing launched and nothing was released. */
  reason: DispatchAdmissionReleaseReason | "refused";
}

/** Plain functions, every one called inside `ctx.run` — none of them may call `ctx` themselves. */
export interface PlanningRunDependencies {
  /** Test seam; production leaves it unset and reads `restate_retention_days` at build time. */
  retentionMs?: number;
  /** Test seam; production bounds the search at 20 seconds. */
  lessonsTimeoutMs?: number;
  /** Takes the reservation for this dispatch id: `true` when held, `false` when refused. Idempotent per dispatch id. */
  reserve(input: PlanningRunInput): boolean | Promise<boolean>;
  /** The run or machine id of a launch that already happened for this dispatch, or `null`.
   *  `dispatchedAt` is the journaled dispatch time (epoch ms): a run created before it is not this launch. */
  findExistingRun(input: PlanningRunInput, dispatchedAt: number): Promise<string | null>;
  launch(input: PlanningRunInput): Promise<PlanningLaunchResult>;
  /** The status of the exact run or machine. */
  readStatus(input: PlanningRunInput, jobId: string): Promise<OwnedRunStatus>;
  /** Serve readers; the shared helper owns registration retries. Called only for a served run. */
  runnerRegistration?(input: PlanningRunInput, jobId: string): Pick<RunnerDeploymentRegistrationOptions, "readUri" | "readContainerState" | "register">;
  /** The shared callback lifecycle intake for the plan the runner call returned. Throws when the intake did not accept it. */
  acceptRunnerResult?(input: PlanningRunInput, body: import("../runner-callback.js").RunnerResultBody): Promise<void>;
  /** Called after the runner registered, in the `runner-started` step. */
  markStarted?(input: PlanningRunInput): void | Promise<void>;
  /** Test seam; production uses `removeDeployment`. */
  removeRunnerDeployment?: typeof removeDeployment;
  /** Stops the exact run or machine. */
  stop(input: PlanningRunInput, jobId: string): Promise<boolean>;
  /** Closes the job row when the callback did not. */
  finishJob(dispatchId: string, outcome: PlanningFinishOutcome): void | Promise<void>;
  /** Removes the machine or container of the exact run after it ended (a no-op on GitHub Actions). Safe to run twice. */
  cleanup(input: PlanningRunInput, jobId: string): void | Promise<void>;
  /** The completion notice, failure comment, and breaker count for the job row of this dispatch. Once-only per dispatch. */
  onOutcome(dispatchId: string): void | Promise<void>;
  release(dispatchId: string, reason: DispatchAdmissionReleaseReason): void | Promise<void>;
  /** Test seams: production leaves every one of these unset. */
  tickMs?: number;
  confirmTickMs?: number;
  confirmWindowMs?: number;
  bootstrapMs?: number;
  totalMs?: number;
  stopMarginMs?: number;
  escapeWaitMs?: number;
  escapeTickMs?: number;
  /** Replaces `PLANNING_RUN_INTAKE_RETRY_MS`. */
  intakeMaxRetryDurationMs?: number;
}

export function createPlanningRunWorkflow(deps: PlanningRunDependencies) {
  const retentionMs = deps.retentionMs ?? restateRetentionMs();
  const tickMs = deps.tickMs ?? PLANNING_RUN_TICK_MS;
  const confirmTickMs = deps.confirmTickMs ?? PLANNING_RUN_CONFIRM_TICK_MS;
  const confirmWindowMs = deps.confirmWindowMs ?? PLANNING_RUN_CONFIRM_WINDOW_MS;
  const bootstrapMs = deps.bootstrapMs ?? PLANNING_RUN_BOOTSTRAP_MS;
  const totalMs = deps.totalMs ?? PLANNING_RUN_TOTAL_MS;
  const stopMarginMs = deps.stopMarginMs ?? PLANNING_RUN_STOP_MARGIN_MS;
  const escapeWaitMs = deps.escapeWaitMs ?? PLANNING_RUN_ESCAPE_WAIT_MS;
  const escapeTickMs = deps.escapeTickMs ?? PLANNING_RUN_ESCAPE_TICK_MS;
  const intakeMaxRetryDurationMs = deps.intakeMaxRetryDurationMs ?? PLANNING_RUN_INTAKE_RETRY_MS;

  async function run(ctx: WorkflowContext, input: PlanningRunInput): Promise<PlanningRunResult> {
    if (input?.dispatchId !== ctx.key) {
      throw new restate.TerminalError("planning-run dispatch id does not match workflow key");
    }
    const dispatchId = input.dispatchId;
    ctx.set("dispatchId", dispatchId);
    ctx.set("step", "reserve");

    let releaseStarted = false;

    async function release(reason: DispatchAdmissionReleaseReason): Promise<PlanningRunResult> {
      releaseStarted = true;
      ctx.set("step", "release");
      await ctx.run("release", () => deps.release(dispatchId, reason), { maxRetryAttempts: 5 });
      ctx.set("step", "released");
      return { reason };
    }

    // The first step. A refusal returns before the `try`, so no `finally` releases a row this dispatch does not hold.
    // A cancel or a failed step after a possible commit releases the row of this dispatch id: the function may have
    // committed the reservation without the result being journaled, and a release with nothing held is safe.
    let held: boolean;
    try {
      held = await reserveOwnedRun(ctx, () => deps.reserve(input));
    } catch (err) {
      if (!restate.internal.isSuspendedError(err)) await release("cancelled");
      throw err;
    }
    if (!held) {
      ctx.console.log(`[planning-run] reservation refused dispatch=${dispatchId} issue=${input.issueIdentifier}`);
      ctx.set("step", "refused");
      return { reason: "refused" };
    }
    ctx.set("step", "dispatch");

    let serve = false;
    let runnerCall: restate.InvocationPromise<unknown> | undefined;
    let deploymentId: string | undefined;
    let suspended = false;
    // Set when the `dispatch` step started and did not return `rejected`: a run may exist.
    let mayHaveLaunched = false;
    let currentJobId: string | null = null;
    let stopTried = false;
    let rowCloseTried = false;
    let cleanupStarted = false;
    let outcomeStarted = false;
    // Set when the run is known to have ended (`endedPath`, `deadlinePath`): an escape then does not stop it.
    let runEnded = false;
    let dispatchedAtForEscape = 0;
    let pendingReason: DispatchAdmissionReleaseReason | null = null;

    /** Cleanup, then the outcome one time, for a run that was launched; each step name is journaled once. */
    async function wrapUp(): Promise<void> {
      const id = currentJobId;
      if (id !== null && !cleanupStarted) {
        cleanupStarted = true;
        ctx.set("step", "cleanup");
        if (serve) await cleanupServedRun(id);
        else await cleanupOwnedRun(ctx, () => deps.cleanup(input, id));
      }
      if (!outcomeStarted) {
        outcomeStarted = true;
        ctx.set("step", "outcome");
        await reportOwnedRunOutcome(ctx, () => deps.onOutcome(dispatchId));
      }
    }

    /** The machine or container first, then the deployment, which goes even when the machine removal failed.
     *  Best effort like `cleanupOwnedRun`: only a suspension and a cancel propagate. */
    async function cleanupServedRun(id: string): Promise<void> {
      try {
        await ctx.run("cleanup", async () => {
          try {
            await deps.cleanup(input, id);
          } finally {
            if (deploymentId) await (deps.removeRunnerDeployment ?? removeDeployment)(deploymentId);
          }
        }, { maxRetryAttempts: 3 });
      } catch (err) {
        if (restate.internal.isSuspendedError(err) || err instanceof restate.CancelledError) throw err;
        ctx.console.error(`[planning-run] cleanup failed after 3 attempts dispatch=${dispatchId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    /** Cancels the open runner call. Best effort; a killed runner call ends with a 409 too, so callers never read the code. */
    async function cancelRunnerCall(): Promise<void> {
      if (!runnerCall) return;
      try {
        ctx.cancel(await runnerCall.invocationId);
      } catch (err) {
        if (restate.internal.isSuspendedError(err)) throw err;
        ctx.console.error(`[planning-run] cancelling the runner call failed dispatch=${dispatchId}`);
      }
    }

    /** Waits for the open call to settle, or for the stop margin. A settled call fails or succeeds; both end the wait. */
    async function awaitCallSettled(): Promise<void> {
      if (!runnerCall) return;
      await awaitOwnedRun(ctx, {
        signals: [],
        resultSignal: "runner-stop",
        totalDeadlineAt: (await ctx.date.now()) + stopMarginMs,
        tickMs: confirmTickMs,
        startedSeen: true,
        callArm: runnerCall,
      });
    }

    async function wrapUpAndRelease(reason: DispatchAdmissionReleaseReason): Promise<PlanningRunResult> {
      await wrapUp();
      return release(reason);
    }

    /** An escape after a launch: stop the run when its id is known, close the row, wrap up. Best effort throughout. */
    async function escape(): Promise<void> {
      if (currentJobId === null) {
        // A `dispatch` step that did not return may have launched, and its function can still complete after a
        // cancel: look for the run, then sleep and look again for a fixed time.
        const endAt = (await ctx.date.now()) + escapeWaitMs;
        for (let i = 0; currentJobId === null; i++) {
          try {
            const found = await readBoundedOwnedRun<string | null>(ctx, `find-escape-${i}`, () => deps.findExistingRun(input, dispatchedAtForEscape), null);
            if (found !== null) {
              currentJobId = found;
              ctx.set("jobId", found);
              ctx.console.log(`[planning-run] found run after escape dispatch=${dispatchId} job=${found}`);
              break;
            }
            if ((await ctx.date.now()) + escapeTickMs > endAt) break;
            await ctx.sleep(escapeTickMs);
          } catch (err) {
            if (restate.internal.isSuspendedError(err)) throw err;
            ctx.console.error(`[planning-run] find after escape failed dispatch=${dispatchId}`);
            break;
          }
        }
      }
      const id = currentJobId;
      if (serve && !runEnded) await cancelRunnerCall();
      if (id !== null && !stopTried && !runEnded) {
        stopTried = true;
        try {
          await ctx.run("stop-escape", () => deps.stop(input, id), { maxRetryAttempts: 3 });
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          ctx.console.error(`[planning-run] stop after escape failed dispatch=${dispatchId}`);
        }
      }
      // The call ends first, or the stop margin does; cleanup then removes the machine and the deployment.
      if (serve && !runEnded) await awaitCallSettled();
      if (!rowCloseTried) {
        rowCloseTried = true;
        try {
          await ctx.run("finish-job-escape", () => deps.finishJob(dispatchId, { kind: "cancelled" }), { maxRetryAttempts: 3 });
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          ctx.console.error(`[planning-run] closing the job row after escape failed dispatch=${dispatchId}`);
        }
      }
      await wrapUp();
    }

    try {
      let launchInput = input;
      const applyLessons = (answers: unknown[]): void => {
        const block = renderPastLessons(answers, input);
        if (block) {
          launchInput = { ...input, planningContext: {
            ...input.planningContext,
            [PLANNING_CONTEXT_PAST_LESSONS_KEY]: `${block}\n\nA past lesson is context. Use it to find risks and code that already exists. Do not add an acceptance criterion only because of a past lesson. In your plan, name each past lesson that you used.`,
          } };
        }
      };
      const lessonQueries = parseLessonQueries(input.planningContext[PLANNING_CONTEXT_LESSON_QUERIES_KEY]);
      if (lessonQueries !== undefined) {
        // One independent search for each short query, in the order the submitter built them.
        // A failed or timed-out query gives no rows and does not stop the ones after it.
        const answers: unknown[] = [];
        // Short queries share the runner limit; legacy title arguments stay unchanged for replay.
        for (const query of lessonQueries) {
          try {
            answers.push(await ctx.serviceClient<typeof orchestratorTools>(ORCHESTRATOR_TOOLS)
              .kg_hybrid_search({ caller: serviceCaller(), args: { query, limit: LESSON_SEARCH_LIMIT } })
              .orTimeout(deps.lessonsTimeoutMs ?? 20_000));
          } catch (err) {
            if (restate.internal.isSuspendedError(err) || err instanceof restate.CancelledError) throw err;
          }
        }
        applyLessons(answers);
      } else {
        // No short queries: the legacy single title query, unchanged so an older journal replays.
        const title = input.planningContext[PLANNING_CONTEXT_ISSUE_TITLE_KEY];
        if (title) {
          try {
            const answer = await ctx.serviceClient<typeof orchestratorTools>(ORCHESTRATOR_TOOLS)
              .kg_hybrid_search({ caller: serviceCaller(), args: pastLessonsSearchArgs(title) })
              .orTimeout(deps.lessonsTimeoutMs ?? 20_000);
            applyLessons([answer]);
          } catch (err) {
            if (restate.internal.isSuspendedError(err) || err instanceof restate.CancelledError) throw err;
          }
        }
      }
      const dispatchedAt = await ctx.date.now();
      dispatchedAtForEscape = dispatchedAt;
      mayHaveLaunched = true;
      const launched = await ctx.run(
        "dispatch",
        async (): Promise<PlanningLaunchResult> => {
          // Reconcile first: a retry after a committed-but-unacknowledged launch must adopt that run.
          // A container backend serves its runner; GitHub Actions never does, so its result keeps its shape.
          const serveLaunch = input.backend !== "github-actions";
          const existing = await deps.findExistingRun(input, dispatchedAt);
          if (existing !== null) return { outcome: "accepted", jobId: existing, ...(serveLaunch ? { serve: true, planCheck: true } : {}) };
          const result = await deps.launch(launchInput);
          return {
            outcome: result.outcome,
            ...(result.jobId === undefined ? {} : { jobId: result.jobId }),
            ...(serveLaunch && result.outcome !== "rejected" ? { serve: true, planCheck: true } : {}),
          };
        },
        { maxRetryAttempts: 3 },
      );

      // A result without `serve` (a historical journal, or GitHub Actions) keeps the polling/callback sequence.
      serve = launched.serve === true;
      if (launched.outcome === "rejected") {
        mayHaveLaunched = false;
        return await release("launch_rejected");
      }

      let jobId: string | null = launched.jobId ?? null;
      if (jobId !== null) {
        currentJobId = jobId;
        ctx.set("jobId", jobId);
      }
      const bootstrapDeadlineAt = dispatchedAt + bootstrapMs;
      const totalDeadlineAt = dispatchedAt + totalMs;

      let startedSeen = false;
      let reported = false;
      let findIndex = 0;
      let readIndex = 0;
      // A re-call after a `started` status read must not read again at once: that read just ran.
      let skipNextRead = false;

      const readStatus = async (): Promise<OwnedRunStatus> => {
        if (skipNextRead) {
          skipNextRead = false;
          return "started";
        }
        if (jobId === null) {
          // A find that fails on each attempt counts as "not found yet"; the wait goes on to its deadline.
          const found = await readBoundedOwnedRun<string | null>(ctx, `find-${findIndex++}`, () => deps.findExistingRun(input, dispatchedAt), null);
          if (found !== null) {
            jobId = found;
            currentJobId = found;
            ctx.set("jobId", found);
          }
          return "unknown";
        }
        const id = jobId;
        return readOwnedRunStatus(ctx, `read-${readIndex++}`, () => deps.readStatus(input, id));
      };

      /** The run ended: a `report` already in the promise means the callback closed the job row. */
      async function endedPath(): Promise<PlanningRunResult> {
        runEnded = true;
        const reportNow = reported || (await ctx.promise<{ ok: true }>("report").peek()) !== undefined;
        if (!reportNow) {
          pendingReason = "finalized";
          rowCloseTried = true;
          await ctx.run("finish-job", () => deps.finishJob(dispatchId, { kind: "run_ended" }), { maxRetryAttempts: 3 });
        }
        return wrapUpAndRelease("finalized");
      }

      async function deadlinePath(): Promise<PlanningRunResult> {
        pendingReason = "deadline_exceeded";
        ctx.set("step", "stop");
        if (serve) await cancelRunnerCall();
        if (jobId !== null) {
          const id = jobId;
          try {
            const stopped = await ctx.run("stop", () => deps.stop(input, id), { maxRetryAttempts: 3 });
            stopTried = true;
            ctx.console.log(`[planning-run] stop after deadline dispatch=${dispatchId} stopped=${stopped}`);
          } catch (err) {
            if (restate.internal.isSuspendedError(err)) throw err;
            if (!(err instanceof restate.TerminalError) || err.code === 409) throw err;
            stopTried = true;
            ctx.console.error(`[planning-run] stop failed dispatch=${dispatchId}: ${err.message}`);
          }
          // The helper returns at `ended` or at the margin; either way the deadline outcome stands.
          skipNextRead = false;
          const marginEnd = (await ctx.date.now()) + stopMarginMs;
          await awaitOwnedRun(ctx, {
            signals: [],
            resultSignal: serve ? "runner-stop" : "report",
            totalDeadlineAt: marginEnd,
            tickMs: confirmTickMs,
            startedSeen: true,
            ...(serve && runnerCall ? { callArm: runnerCall } : { readStatus }),
          });
        }
        rowCloseTried = true;
        runEnded = true;
        await ctx.run("finish-job-deadline", () => deps.finishJob(dispatchId, { kind: "deadline" }), { maxRetryAttempts: 3 });
        return wrapUpAndRelease("deadline_exceeded");
      }

      /** The body a runner result must have to reach the intake; `undefined` for anything else (a `null` result). */
      function resultBody(value: unknown): import("../runner-callback.js").RunnerResultBody | undefined {
        return value && typeof value === "object" && "phase" in value
          ? value as import("../runner-callback.js").RunnerResultBody
          : undefined;
      }

      /**
       * The second call a planning pipeline asked for (AII-2492). It opens `Runner_<dispatchId>.check` on the
       * same runner and waits on it under the run's total deadline, while this call is the open runner call:
       * a cancel of the workflow cancels it and stops the machine, as it does during the first call.
       *
       * The answer is the body to use — the check's own successful result — or `undefined`, which means the
       * first plan. At the deadline the call is cancelled and the runner stopped first, so a runner that does
       * not answer cannot hold a good plan for the stop margin; the run then ends as a normal run.
       */
      async function awaitPlanCheck(): Promise<unknown | undefined> {
        ctx.set("step", "check");
        const call = ctx.genericCall({
          service: `Runner_${dispatchId}`,
          method: "check",
          parameter: { workflowKey: ctx.key },
          inputSerde: restate.serde.json,
          outputSerde: restate.serde.json,
        });
        runnerCall = call;
        const event = await awaitOwnedRun(ctx, {
          signals: [],
          resultSignal: "runner-check-ended",
          totalDeadlineAt,
          tickMs,
          startedSeen: true,
          callArm: call,
        });
        if (event.kind === "call_ended") {
          try {
            return await call;
          } catch (err) {
            if (restate.internal.isSuspendedError(err) || err instanceof restate.CancelledError) throw err;
            ctx.console.error(`[planning-run] plan check call failed dispatch=${dispatchId}: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
          }
        }
        if (event.kind === "call_failed") {
          ctx.console.error(`[planning-run] plan check call failed dispatch=${dispatchId}: ${event.message}`);
          return undefined;
        }
        // The run's total deadline. Cancel the call and stop the runner, then wait for the call to settle,
        // exactly as the first call's deadline does; the first plan is still good.
        ctx.set("step", "stop");
        await cancelRunnerCall();
        if (jobId !== null) {
          const id = jobId;
          try {
            const stopped = await ctx.run("stop-check", () => deps.stop(input, id), { maxRetryAttempts: 3 });
            stopTried = true;
            ctx.console.log(`[planning-run] stop after the plan check deadline dispatch=${dispatchId} stopped=${stopped}`);
          } catch (err) {
            if (restate.internal.isSuspendedError(err)) throw err;
            if (!(err instanceof restate.TerminalError) || err.code === 409) throw err;
            stopTried = true;
            ctx.console.error(`[planning-run] stop after the plan check deadline failed dispatch=${dispatchId}: ${err.message}`);
          }
        }
        await awaitCallSettled();
        return undefined;
      }

      /** The served run ended: the call's result is the plan. Without one, the row closes as an ended run. */
      async function servedEndedPath(): Promise<PlanningRunResult> {
        let body: unknown;
        if (runnerCall) {
          try {
            body = await runnerCall;
          } catch (err) {
            // A killed runner call ends with a 409 too: only the class tells a workflow cancel from it.
            if (restate.internal.isSuspendedError(err) || err instanceof restate.CancelledError) throw err;
            ctx.console.error(`[planning-run] runner call failed dispatch=${dispatchId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const first = resultBody(body);
        let intakeBody = first;
        let checkStarted = false;
        // Two markers must agree: this orchestrator journaled that it made a served dispatch
        // (`launched.planCheck`, set with `serve`), and the runner says it kept a second function.
        // A historical dispatch journal has no such field, so its run keeps its old command sequence;
        // and a missing `check` handler would make the workflow retry for ever instead of answering an error.
        if (launched.planCheck === true && first?.outcome === "success" && first.planCheck === true) {
          checkStarted = true;
          const improved = resultBody(await awaitPlanCheck());
          if (improved?.outcome === "success") {
            // A successful check with no plan text must not replace a good first plan.
            if (Array.isArray(improved.comments) && improved.comments.length > 0) intakeBody = improved;
            else ctx.console.error(`[planning-run] successful check supplied no plan text dispatch=${dispatchId}; keeping the first plan`);
          }
        }
        // `runEnded` only after the second call ended: until then the escape path must cancel it and stop the runner.
        runEnded = true;
        if (intakeBody) {
          const result = intakeBody;
          let accepted = false;
          try {
            await ctx.run("accept-runner-result", async () => {
              if (!deps.acceptRunnerResult) throw new Error("runner result intake unavailable");
              await deps.acceptRunnerResult(input, result);
            }, { maxRetryDuration: intakeMaxRetryDurationMs });
            accepted = true;
          } catch (err) {
            if (restate.internal.isSuspendedError(err) || err instanceof restate.CancelledError) throw err;
            ctx.console.error(`[planning-run] runner result intake failed dispatch=${dispatchId}: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (accepted) {
            try {
              const usage = toRecordedUsage(result);
              // The first plan was made before the second call started, so its list of model calls is not
              // the whole list: it must not mark the list complete.
              await report(ctx, { usage: checkStarted && result === first ? { ...usage, listWhole: false } : usage });
            } catch (err) {
              // The plan is posted: a usage failure must not hold cleanup or the release.
              if (restate.internal.isSuspendedError(err) || err instanceof restate.CancelledError) throw err;
              ctx.console.error(`[planning-run] usage report failed dispatch=${dispatchId}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
        // PlanningRun has no recovery object: the row always closes, which parks the issue when no plan arrived.
        // A row the intake already closed stays as it is.
        pendingReason = "finalized";
        rowCloseTried = true;
        await ctx.run("finish-job", () => deps.finishJob(dispatchId, { kind: "run_ended" }), { maxRetryAttempts: 3 });
        return wrapUpAndRelease("finalized");
      }

      if (serve) {
        // An ambiguous launch can become discoverable later. Adopt it without launching again,
        // sharing the original bootstrap budget with registration.
        while (jobId === null) {
          const remaining = Math.min(bootstrapDeadlineAt, totalDeadlineAt) - await ctx.date.now();
          if (remaining <= 0) return await deadlinePath();
          await readStatus();
          if (jobId === null) await ctx.sleep(Math.min(tickMs, remaining));
        }
        if (!deps.runnerRegistration) throw new restate.TerminalError("runner registration requires readers");
        const started = await startServedRunner(ctx, {
          ...deps.runnerRegistration(input, jobId),
          expectedServiceName: `Runner_${dispatchId}`,
          bootstrapDeadlineAt: Math.min(bootstrapDeadlineAt, totalDeadlineAt),
          sleepMs: confirmTickMs,
          // Own the deployment before the journaled record step: a cancel inside it must still leave
          // the escape path the deployment to remove.
          onAccepted: (acceptedDeploymentId) => { deploymentId = acceptedDeploymentId; },
        });
        if (!started.ok) {
          if (started.reason === "exited") return await servedEndedPath();
          if (started.reason === "bootstrap timeout") return await deadlinePath();
          // A rejected registration: stop the runner, close the row and park. Not the escape path,
          // which writes `operator_cancelled` and would let the next poll plan the issue again.
          pendingReason = "launch_rejected";
          stopTried = true;
          const id = jobId;
          try {
            await ctx.run("stop-escape", () => deps.stop(input, id), { maxRetryAttempts: 3 });
          } catch (err) {
            if (restate.internal.isSuspendedError(err) || err instanceof restate.CancelledError) throw err;
            ctx.console.error(`[planning-run] stop after a rejected registration failed dispatch=${dispatchId}`);
          }
          runEnded = true;
          rowCloseTried = true;
          await ctx.run("finish-job", () => deps.finishJob(dispatchId, { kind: "run_ended" }), { maxRetryAttempts: 3 });
          return await wrapUpAndRelease("launch_rejected");
        }
        // Store both before the journaled `runner-started` step: a cancel inside it must still find the open call.
        deploymentId = started.deploymentId;
        runnerCall = started.call;
        await ctx.run("runner-started", async () => { await deps.markStarted?.(input); });
        ctx.set("step", "wait");
        // Registration is the started evidence; the call is the only event besides the deadline.
        const event = await awaitOwnedRun(ctx, {
          signals: [],
          resultSignal: "runner-ended",
          totalDeadlineAt,
          tickMs,
          startedSeen: true,
          callArm: runnerCall,
        });
        if (event.kind === "total_timeout" || event.kind === "bootstrap_timeout") return await deadlinePath();
        return await servedEndedPath();
      }

      for (;;) {
        ctx.set("step", "wait");
        // Once `report` is resolved it must leave `signals`: a resolved promise would win every call at once.
        const event = await awaitOwnedRun(ctx, {
          signals: reported ? [] : ["report"],
          resultSignal: "report",
          bootstrapDeadlineAt,
          totalDeadlineAt,
          tickMs,
          startedSeen,
          readStatus,
        });

        if (event.kind === "bootstrap_timeout" || event.kind === "total_timeout") return await deadlinePath();
        if (event.kind === "status") {
          if (event.status === "started") {
            startedSeen = true;
            skipNextRead = true;
            continue;
          }
          return await endedPath();
        }

        // A `signal` event is `report`.
        if (reported) {
          // The helper peeks the resolved `report` at the total deadline, so a signal here is that deadline.
          if ((await ctx.date.now()) >= totalDeadlineAt) return await deadlinePath();
          continue;
        }
        reported = true;
        startedSeen = true; // a report is proof the run executed
        ctx.console.log(`[planning-run] report received dispatch=${dispatchId}`);

        // Confirm: the report alone never releases. A second call watches the status for the window.
        ctx.set("step", "confirm");
        const confirmEnd = Math.min((await ctx.date.now()) + confirmWindowMs, totalDeadlineAt);
        const confirmed = await awaitOwnedRun(ctx, {
          signals: [],
          resultSignal: "report",
          totalDeadlineAt: confirmEnd,
          tickMs: confirmTickMs,
          startedSeen: true,
          readStatus,
        });
        if (confirmed.kind === "status" && confirmed.status === "ended") return await endedPath();
        // Any other event is the window ending (a peeked `report` at its deadline): back to `wait`.
      }
    } catch (err) {
      if (restate.internal.isSuspendedError(err)) suspended = true;
      throw err;
    } finally {
      // Every escape owes the reservation a release; a suspension is not an escape, and a release
      // step that already ran (and failed) is not journaled a second time. An error from the escape
      // (a second cancel) does not skip the release; it is re-thrown after it.
      if (!suspended && !releaseStarted) {
        let escapeFailed = false;
        let escapeError: unknown;
        if (mayHaveLaunched) {
          try {
            await escape();
          } catch (err) {
            if (restate.internal.isSuspendedError(err)) throw err;
            escapeFailed = true;
            escapeError = err;
          }
        }
        await release(pendingReason ?? "cancelled");
        if (escapeFailed) throw escapeError;
      }
    }
  }

  async function requireStarted(ctx: WorkflowSharedContext): Promise<void> {
    if ((await ctx.get<string>("dispatchId")) == null) {
      throw new restate.TerminalError(PLANNING_RUN_NOT_FOUND_MESSAGE, { errorCode: 404 });
    }
  }

  async function report(ctx: WorkflowSharedContext, body?: { usage?: RecordedUsage }): Promise<OwnedRunReportResult> {
    await requireStarted(ctx);
    // Producer: handleRunnerResult in src/runner-callback.ts, through createPlanningAdmissionTerminationHook.
    // The promise resolves with a body: awaitOwnedRun reads `undefined` as "not resolved".
    const result = await acceptOwnedRunReport(ctx, "report", { ok: true, ...(body?.usage ? { usage: body.usage } : {}) },
      (value) => value.usage && recordUsage(ctx.key, value.usage));
    return { ...result, fingerprint: ownedRunReportFingerprint(body ?? {}) };
  }

  /**
   * One finished model call, sent by a served planning runner while the run is still live (AII-2476).
   * A singleton list is not a whole list: only the final result may mark usage complete.
   */
  async function recordInvocation(ctx: WorkflowSharedContext, record: InvocationRecordV1): Promise<void> {
    await ctx.run("record-invocation", () => {
      recordUsage(ctx.key, { ...toRecordedUsage({ invocations: [record] }), listWhole: false });
    });
  }

  async function status(ctx: WorkflowSharedContext): Promise<PlanningRunStatusResult> {
    const [step, dispatchId, jobId] = await Promise.all([
      ctx.get<string>("step"),
      ctx.get<string>("dispatchId"),
      ctx.get<string>("jobId"),
    ]);
    return { step: step ?? null, dispatchId: dispatchId ?? null, jobId: jobId ?? null };
  }

  return restate.workflow({
    name: "PlanningRun",
    handlers: {
      run: restate.handlers.workflow.workflow({
        input: serde.zod(planningRunInputSchema),
        journalRetention: retentionMs,
      }, run),
      report: restate.handlers.workflow.shared<OwnedRunReportResult, { usage?: RecordedUsage }>({
        journalRetention: retentionMs,
        idempotencyRetention: retentionMs,
      }, report),
      recordInvocation: restate.handlers.workflow.shared<void, InvocationRecordV1>({
        journalRetention: retentionMs,
      }, recordInvocation),
      status: restate.handlers.workflow.shared(status),
    },
    options: {
      workflowRetention: retentionMs,
      journalRetention: retentionMs,
      inactivityTimeout: 15 * 60 * 1000,
      abortTimeout: 20 * 60 * 1000,
    },
  });
}

export type PlanningRunDefinition = ReturnType<typeof createPlanningRunWorkflow>;
