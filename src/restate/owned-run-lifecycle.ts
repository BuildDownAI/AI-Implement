// The owned-run lifecycle kit (AII-1062, ADR 036). A workflow that owns a run calls these four
// steps around `awaitOwnedRun` (owned-run-wait.ts): reserve before the launch, read the status
// during the wait, then clean up, report the outcome, and (in the workflow) release. Each step is
// one named, bounded `ctx.run`. A `ctx.run` with no `maxRetryAttempts` retries without limit, and
// when a bounded step uses its last attempt `ctx.run` throws a TerminalError.
//
// The one error rule: a best-effort step swallows everything except a suspension and an invocation
// cancel (a TerminalError with code 409), because the
// release must run. `reserveOwnedRun` and report intake propagate failures; a failed reservation
// is the caller's decision and failed usage storage must not resolve the report.
//
// The kit only fixes the step names and the bound. The function the caller passes must be safe to
// run twice: a reservation keyed by dispatch id, a cleanup that accepts a machine already gone.
// Pattern anchor: `notifyOutcome` and `stopMachine` in kg-refresh-workflow.ts.
//
// `endServedRunner` is the one exception to that error rule. It is for a workflow registered with
// `explicitCancellation`, where a Restate cancel is a value the caller handles rather than an error
// that unwinds the handler. Every part must still run when a cancel or another failure arrives, so it
// lets only a suspension through: a 409 or a `CancelledError` is logged like any other failure.
import * as restate from "@restatedev/restate-sdk";
import type { WorkflowContext, WorkflowSharedContext } from "@restatedev/restate-sdk";
import { awaitOwnedRun, type OwnedRunStatus } from "./owned-run-wait.js";
import type {
  RunnerDeploymentRegistrationOptions,
  RunnerDeploymentRegistrationResult,
} from "./runner-registration.js";

const STEP_ATTEMPTS = 3;

/** A suspension and an invocation cancel (a TerminalError with code 409) are never swallowed by a best-effort step. */
function mustPropagate(err: unknown): boolean {
  return restate.internal.isSuspendedError(err) || (err instanceof restate.TerminalError && err.code === 409);
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Takes the reservation inside the workflow. `reserve` returns true when the reservation is held
 * and false when it is refused. It must be idempotent for the dispatch id: a step retry after a
 * committed reservation has to return true and not take a second one. A step that fails all
 * attempts throws; nothing is held, so the caller does not release.
 */
export async function reserveOwnedRun(ctx: WorkflowContext, reserve: () => Promise<boolean> | boolean): Promise<boolean> {
  // A suspension is not caught here, so it propagates.
  return ctx.run("reserve", async () => reserve(), { maxRetryAttempts: STEP_ATTEMPTS });
}

/** What `startServedRunner` needs beyond the registration attempt sequence. */
export interface ServedRunnerOptions extends RunnerDeploymentRegistrationOptions {
  /**
   * Runs in the journaled `record-runner-deployment` step with the accepted deployment id.
   * It must be safe to run twice: the step can retry after a committed write.
   */
  recordDeployment?: (deploymentId: string) => Promise<void> | void;
  /**
   * Called with the accepted deployment id before the journaled record step starts. The caller
   * stores it immediately, so an interruption or failure during `record-runner-deployment` still
   * leaves its escape path the deployment it must remove.
   */
  onAccepted?: (deploymentId: string) => void;
}

/**
 * The open call a served runner answers, or the registration reason it never opened one.
 * The caller decides what each reason means: `exited` and `bootstrap timeout` are two
 * different outcomes, and `rejected` is the caller's own policy (release, escape, retry).
 */
export type ServedRunnerStartResult =
  | { ok: true; deploymentId: string; call: restate.InvocationPromise<unknown> }
  | Extract<RunnerDeploymentRegistrationResult, { ok: false }>;

/**
 * Registers the runner's deployment with retry, records it and opens the `run` call — the one
 * sequence every workflow that Restate calls into a runner shares (AII-2480, ADR 036). The
 * journaled step order is fixed: `register-N` (and its `state-N` and `sleep-N` retries),
 * `record-runner-deployment`, then the `Call`. The caller journals its own `runner-started`
 * step after it has stored both returned values, so an interruption during that step still
 * leaves the escape path the open call and deployment it must await and remove. The accepted
 * deployment id is handed to `onAccepted` before the record step, so an interruption during
 * that step leaves the caller's escape path the deployment it must remove as well. A run kind
 * that calls a runner through Restate uses this helper; none keeps its own copy.
 */
export async function startServedRunner(
  ctx: WorkflowContext,
  opts: ServedRunnerOptions,
): Promise<ServedRunnerStartResult> {
  // Loaded here, not at module load: `runner-registration` imports `endpoint`, whose service
  // registry pulls in setup checks. The kit is imported by run kinds other than served runners
  // (ReviewFixAttempt), and they must not inherit that graph just to use the lifecycle functions.
  const { registerRunnerDeploymentWithRetry } = await import("./runner-registration.js");
  const registered = await registerRunnerDeploymentWithRetry(ctx, opts);
  if (!registered.ok) return registered;
  // Ownership is taken before the journaled step: a cancel or a failure inside the step must not
  // lose the deployment the caller's escape path removes.
  opts.onAccepted?.(registered.deploymentId);
  await ctx.run("record-runner-deployment", async () => { await opts.recordDeployment?.(registered.deploymentId); });
  // The same call a hand-rolled workflow made: one call, created here so every run kind
  // journals it in the same place.
  const call = ctx.genericCall({
    service: opts.expectedServiceName,
    method: "run",
    parameter: { workflowKey: ctx.key },
    inputSerde: restate.serde.json,
    outputSerde: restate.serde.json,
  });
  return { ok: true, deploymentId: registered.deploymentId, call };
}

/** Default time to wait for a cancelled call to settle; the same margin `PlanningRun` uses. */
export const END_SERVED_RUNNER_STOP_MARGIN_MS = 10 * 60 * 1000;
/** Default interval of the settle wait; the same tick `PlanningRun` uses. */
export const END_SERVED_RUNNER_TICK_MS = 5 * 1000;

/** What `endServedRunner` needs. */
export interface EndServedRunnerOptions {
  /** The open call the runner answers. Absent when the run never opened one: the cancel and the wait are skipped. */
  call?: restate.InvocationPromise<unknown>;
  /**
   * True when the caller already knows the call ended. The cancel is skipped, as `PlanningRun` skips it
   * for a run it saw end; the stop, the settle wait and the removal still run. Absent means the call may
   * still be open, so it is cancelled.
   */
  callEnded?: boolean;
  /** Stops the machine or container. It must be safe to run twice. */
  stop: () => Promise<void> | void;
  /** Removes the runner's deployment. The caller supplies it because this file must not load `endpoint.ts`. */
  removeDeployment: (deploymentId: string) => Promise<void> | void;
  /** The deployment to remove. Absent skips the removal step. */
  deploymentId?: string;
  /** How long the call may take to settle. Defaults to `END_SERVED_RUNNER_STOP_MARGIN_MS`. */
  stopMarginMs?: number;
  /** The settle wait's tick. Defaults to `END_SERVED_RUNNER_TICK_MS`. */
  tickMs?: number;
  /** A name for the log lines, for example the workflow name. */
  label?: string;
}

/**
 * Ends a runner that Restate calls, for a workflow registered with `explicitCancellation`. Unlike the
 * best-effort steps above, it does not let a cancel through: a Restate cancel is what the caller may be
 * handling, and every part must run. Only a suspension propagates.
 *
 * The parts, in order, each one still run when an earlier one failed:
 * 1. cancel the open call, when one was opened and the caller did not report it ended;
 * 2. run the caller's stop;
 * 3. wait for the call to settle, for at most the stop margin;
 * 4. remove the deployment in the `remove-runner-deployment` step.
 *
 * A failure of `stop` is kept and thrown after the last part. Every other failure, including a 409 and a
 * `CancelledError`, is logged and swallowed. The caller passes `removeDeployment` because this file must
 * not load `endpoint.ts`.
 */
export async function endServedRunner(ctx: WorkflowContext, opts: EndServedRunnerOptions): Promise<void> {
  const label = opts.label ?? "owned-run";
  let stopError: unknown;
  let stopFailed = false;

  // 1. Cancel the open call, unless the caller already saw it end. A call that ended fails this
  // too; that is logged, not thrown.
  if (opts.call && !opts.callEnded) {
    try {
      ctx.cancel(await opts.call.invocationId);
    } catch (err) {
      if (restate.internal.isSuspendedError(err)) throw err;
      ctx.console.error(`[${label}] cancelling the runner call failed: ${describeError(err)}`);
    }
  }

  // 2. Stop the machine or container. Its error is the only one the caller sees, after every part.
  try {
    await opts.stop();
  } catch (err) {
    if (restate.internal.isSuspendedError(err)) throw err;
    stopFailed = true;
    stopError = err;
    ctx.console.error(`[${label}] stop failed: ${describeError(err)}`);
  }

  // 3. Let the cancelled call settle, at most for the margin.
  if (opts.call) {
    try {
      await awaitOwnedRun(ctx, {
        signals: [],
        resultSignal: "runner-stop",
        totalDeadlineAt: (await ctx.date.now()) + (opts.stopMarginMs ?? END_SERVED_RUNNER_STOP_MARGIN_MS),
        tickMs: opts.tickMs ?? END_SERVED_RUNNER_TICK_MS,
        startedSeen: true,
        callArm: opts.call,
      });
    } catch (err) {
      if (restate.internal.isSuspendedError(err)) throw err;
      ctx.console.error(`[${label}] waiting for the runner call to settle failed: ${describeError(err)}`);
    }
  }

  // 4. Remove the deployment, even when the machine or container removal failed.
  if (opts.deploymentId !== undefined) {
    const deploymentId = opts.deploymentId;
    try {
      await ctx.run("remove-runner-deployment", async () => { await opts.removeDeployment(deploymentId); },
        { maxRetryAttempts: STEP_ATTEMPTS });
    } catch (err) {
      if (restate.internal.isSuspendedError(err)) throw err;
      ctx.console.error(`[${label}] removing runner deployment ${deploymentId} failed: ${describeError(err)}`);
    }
  }

  if (stopFailed) throw stopError;
}

/**
 * Reads the run status in a step named by the caller (the name must be unique per read). When all
 * attempts fail it logs and returns `unknown`, so a failing read never blocks the wait.
 */
export async function readOwnedRunStatus(
  ctx: WorkflowContext,
  stepName: string,
  read: () => Promise<OwnedRunStatus> | OwnedRunStatus,
): Promise<OwnedRunStatus> {
  return readBoundedOwnedRun<OwnedRunStatus>(ctx, stepName, read, "unknown");
}

/**
 * The bounded read for a step whose result is not a run status (a `{ status, conclusion }` pair, a
 * lookup by title). Same rule as `readOwnedRunStatus`: when all attempts fail it logs one line and
 * returns `fallback`, "no new evidence", so a failing read never holds the workflow. The step name
 * is the journal name; keep it stable.
 */
export async function readBoundedOwnedRun<T>(
  ctx: WorkflowContext,
  stepName: string,
  read: () => Promise<T> | T,
  fallback: T,
): Promise<T> {
  try {
    return await ctx.run(stepName, async () => read(), { maxRetryAttempts: STEP_ATTEMPTS });
  } catch (err) {
    if (mustPropagate(err)) throw err;
    ctx.console.error(`[owned-run] read "${stepName}" failed after ${STEP_ATTEMPTS} attempts: ${describeError(err)}`);
    return fallback;
  }
}

/** Removes the machine or container after the run ended. Best effort: logs and returns when every attempt fails. */
export async function cleanupOwnedRun(ctx: WorkflowContext, cleanup: () => Promise<void> | void): Promise<void> {
  try {
    await ctx.run("cleanup", async () => cleanup(), { maxRetryAttempts: STEP_ATTEMPTS });
  } catch (err) {
    if (mustPropagate(err)) throw err;
    ctx.console.error(`[owned-run] cleanup failed after ${STEP_ATTEMPTS} attempts: ${describeError(err)}`);
  }
}

/** Runs the outcome function (notice, breaker count) once. Logs and returns when every attempt fails; the release still runs. */
export async function reportOwnedRunOutcome(ctx: WorkflowContext, outcome: () => Promise<void> | void): Promise<void> {
  try {
    await ctx.run("outcome", async () => outcome(), { maxRetryAttempts: STEP_ATTEMPTS });
  } catch (err) {
    if (mustPropagate(err)) throw err;
    ctx.console.error(`[owned-run] outcome failed after ${STEP_ATTEMPTS} attempts: ${describeError(err)}`);
  }
}

/** The first accepted value wins. The same value again is a duplicate; a different value is a conflict. */
export type OwnedRunReportResult = { status: "accepted" | "duplicate"; fingerprint?: string };

// Sort object keys recursively; array order remains significant. Values must be plain JSON.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Accepts plain JSON (no secrets: Restate journals it). The callback must tolerate retries of an unfinished step. */
export async function acceptOwnedRunReport<T>(
  ctx: WorkflowSharedContext,
  promiseName: string,
  value: T,
  onAccept?: (value: T) => void,
): Promise<OwnedRunReportResult> {
  // ResolvePromise atomically elects one invocation per generation. Advance only
  // after attaching proves the previous owner has definitively failed; a crash
  // or suspension keeps its ownership and its journaled record-usage step.
  const invocationId = ctx.request().id;
  const promise = ctx.promise<T>(promiseName);
  for (let generation = 0; ; generation++) {
    const claim = ctx.promise<string>(`owned-run-report-owner:${promiseName}${generation === 0 ? "" : `:${generation}`}`);
    try {
      await claim.resolve(invocationId);
    } catch (err) {
      if (!(err instanceof restate.TerminalError && err.code === 409)) throw err;
      if (await claim.peek() === undefined) throw err;
    }
    const owner = await claim;
    if (owner === invocationId) break;
    try {
      await ctx.invocation(owner as restate.InvocationId).attach();
      break;
    } catch (err) {
      // Attach journals the completed invocation's failure. Do not mistake a
      // local suspension for proof that the owner has finished.
      if (!(err instanceof restate.TerminalError)) throw err;
    }
  }
  const existing = await promise.peek();
  if (existing !== undefined) {
    if (canonicalJson(existing) === canonicalJson(value)) return { status: "duplicate" };
    throw new restate.TerminalError("conflicting owned-run report", { errorCode: 409 });
  }
  // Do not swallow exhausted storage failures: unresolved means usage was not recorded.
  await ctx.run("record-usage", async () => { await onAccept?.(value); }, { maxRetryAttempts: STEP_ATTEMPTS });
  await promise.resolve(value);
  return { status: "accepted" };
}
