/**
 * The runner's Restate endpoint (AII-2034): one service per run, named
 * `Runner_<runId>`, serving the one `run` handler a workflow calls. The
 * pipeline itself is unchanged: `runAutonomous()` reads the same RunConfig
 * environment it reads from `run-autonomous.js` today. This module owns only
 * the bridge from that pipeline to Restate. `RUNNER_PIPELINES` maps `RUNNER_PHASE`
 * to the pipeline and the workflow that receives its events.
 *
 * The bridge is a flight per invocation id plus a queue of events. The handler
 * takes one event at a time through a journaled `ctx.run("ev-i")`, so every
 * Restate command has a fixed order and a server restart replays the journal
 * instead of starting the pipeline again. Events carry step progress, model
 * invocations, results, settlement, or a sanitized failure message.
 *
 * `ImplementationRun`, `PlanningRun` and a review-fix attempt call `run` for a local Docker run and for a Fly run.
 */
import * as http2 from "node:http2";
import * as restate from "@restatedev/restate-sdk";
import { createEndpointHandler } from "@restatedev/restate-sdk/node";
import type { ServiceDefinition } from "@restatedev/restate-sdk";
import { serde } from "@restatedev/restate-sdk-zod";
import { z } from "zod";
import { setInvocationListener } from "./pipeline/job-accounting.js";
import { RestateStepReporter } from "./pipeline/reporter.js";
import type { Step, InvocationRecordV1 } from "./pipeline/types.js";
import { serviceCaller } from "./mcp-identity.js";
import { runPlanning } from "./run-planning.js";
import { runKgRefresh } from "./pipeline/kg-refresh-run.js";
import { runAutonomous, type RunAutonomousResult, type RunnerToolAnswer } from "./run-autonomous.js";
import { decodeRunConfig, type RunConfigV1 } from "./run-config.js";

/** The run id is the dispatch id, set by the launch (AII-2048). */
export const RUNNER_ID_ENV = "AI_IMPLEMENT_RUNNER_ID";
/** The public half of the Restate server's request-identity key (`publickeyv1_...`). */
export const RUNNER_IDENTITY_KEY_ENV = "RESTATE_IDENTITY_KEY";
/** The container has no other listener; the orchestrator's server dials this port. */
export const RUNNER_SERVICE_PORT = 9080;
/** The fallback host: `::` reaches the container through a Docker published port. */
export const RUNNER_SERVICE_HOST = "::";
/**
 * Fly sets this in every machine to the machine's private IPv6 address, and
 * `session/entrypoint.sh`'s `su -p` keeps it. Binding that address instead of
 * `::` leaves `127.0.0.1:9080` free for a project's tests; the orchestrator
 * dials the same address through the machine's `.internal` hostname.
 */
export const FLY_PRIVATE_IP_ENV = "FLY_PRIVATE_IP";

/**
 * The longest configured job timeout is 360 minutes (`MAX_JOB_TIMEOUT_MINUTES`),
 * and ImplementationRun gives a stopped run a 10-minute margin. The event loop
 * must outlast both, or Restate suspends a handler that is waiting for the next
 * pipeline event and restarts it forever (AII-2033 T4).
 */
export const RUNNER_SERVICE_INACTIVITY_TIMEOUT_MS = 7 * 60 * 60 * 1000;
export const RUNNER_SERVICE_ABORT_TIMEOUT_MS = 8 * 60 * 60 * 1000;

/** A dead runner must end the workflow; unbounded retries would never let it end (AII-2033 T2). */
export const RUNNER_SERVICE_RETRY_POLICY = { maxAttempts: 3, onMaxAttempts: "kill" } as const;

/** The only orchestrator tool the runner may ask for. The pipeline asks the flight; the handler calls Restate. */
export const RUNNER_TOOL_ALLOWLIST: readonly string[] = ["kg_hybrid_search"];
/** A tool call longer than this is answered with the error result; the Restate timer is the durable bound. */
export const RUNNER_TOOL_TIMEOUT_MS = 20_000;
/** Local backstop after the Restate timer, because that timer cannot run while the server is down. */
export const RUNNER_TOOL_LOCAL_GRACE_MS = 10_000;
export const RUNNER_TOOL_ERROR_ANSWER: RunnerToolAnswer = {
  isError: true,
  content: [{ type: "text", text: "The knowledge graph did not answer." }],
};

/** The `run` input. It holds no token or secret: model keys stay in `/runner/model-auth/*`, GitHub tokens in nonce vending. */
export const runnerRunInputSchema = z.object({ workflowKey: z.string().min(1) }).strict();
export type RunnerRunInput = z.infer<typeof runnerRunInputSchema>;

export type RunnerEvent =
  | { kind: "step"; step: Step }
  | { kind: "invocation"; record: InvocationRecordV1 }
  | { kind: "tool"; name: string; args: Record<string, unknown> }
  | { kind: "result"; result: import("./runner-callback.js").RunnerResultBody }
  /**
   * `exitCode` is journaled with settlement because a review fix's answer carries it: the result
   * body alone cannot distinguish a failure that waited for an external review (exit 0) from a
   * pipeline that failed. `planCheck` is journaled too, so a replay answers the same as the
   * process that ran the pipeline (AII-2492).
   */
  | { kind: "settled"; exitCode: number; planCheck?: true }
  | { kind: "failed"; message: string };

/** The `check` handler's answer when this process no longer holds the function the pipeline returned. */
export const PLAN_CHECK_UNAVAILABLE_MESSAGE = "the runner has no kept plan check";

/** The seam shared by both run kinds: the flight supplies the sink and the tool call. */
export type RunnerPipeline = (
  options: Pick<import("./run-autonomous.js").RunAutonomousOptions, "reporter" | "resultSink" | "callTool">,
) => Promise<RunAutonomousResult>;

/** Which of a pipeline's events a served runner forwards to its workflow. */
export type RunnerEventSelection = "step" | "invocation" | "both";

/** The workflow a review fix's events go to; it is the implementation row with another target. */
export const REVIEW_FIX_SERVICE = "ReviewFixAttempt";

/** One pipeline a served runner can run: the function, the workflow, and the events it gets. */
export interface RunnerPipelineRow {
  readonly pipeline: RunnerPipeline;
  /** The Restate service that receives this pipeline's events when the run config does not redirect them. */
  readonly service: string;
  /**
   * A row whose event target depends on the call's decoded run config resolves it here. The
   * implementation row uses it to send a review fix's events to `ReviewFixAttempt`; every other
   * row has one fixed target. Read when the call starts, never when the service is built.
   */
  readonly serviceForConfig?: (config: RunConfigV1) => string;
  /** `step` and `recordInvocation` are the handler names on each workflow. */
  readonly events: RunnerEventSelection;
  /**
   * How a `step` event is delivered. A send (the default) has no order; a call waits for the
   * workflow's answer, so a step cannot arrive after the result that follows it. `KgRefresh`
   * builds its table of steps when the result arrives, so its row uses a call.
   */
  readonly stepDelivery?: "send" | "call";
}

/**
 * The one table of pipelines a served runner can run, keyed by `RUNNER_PHASE`. A later pipeline
 * adds one row; `createRunnerService` reads the pipeline and its event target from here alone.
 * A phase with no row uses the implementation row. Planning has no `step` handler, so it receives
 * `invocation` events only (AII-2492). A review fix has no phase of its own: when the call's run
 * config carries `reviewFix`, the implementation row's own resolver redirects its events to
 * `ReviewFixAttempt`. A refresh row delivers its `step` events with a call (AII-2531), because
 * `KgRefresh` builds its table of steps when the result arrives and a send has no order.
 */
export const RUNNER_PIPELINES: Readonly<Record<string, RunnerPipelineRow>> = {
  implementation: {
    pipeline: runAutonomous,
    service: "ImplementationRun",
    serviceForConfig: (config) => config.reviewFix !== undefined ? REVIEW_FIX_SERVICE : "ImplementationRun",
    events: "both",
  },
  planning: { pipeline: runPlanning, service: "PlanningRun", events: "invocation" },
  "kg-refresh": { pipeline: runKgRefresh, service: "KgRefresh", events: "step", stepDelivery: "call" },
};

/**
 * The row for one phase. Only the table's own keys count: an inherited property name such as
 * `toString`, `constructor` or `__proto__` is an unknown phase, not a row, and uses implementation.
 */
export function runnerPipelineRow(phase: string | undefined): RunnerPipelineRow {
  return phase !== undefined && Object.hasOwn(RUNNER_PIPELINES, phase)
    ? RUNNER_PIPELINES[phase]
    : RUNNER_PIPELINES.implementation;
}

/** One call's resolved pipeline and event target; a review fix is the implementation row redirected. */
interface RunnerCallRoute {
  readonly pipeline: RunnerPipeline;
  readonly service: string;
  readonly events: RunnerEventSelection;
  /** Whether a `step` event is sent or delivered with a call the handler waits for. */
  readonly stepDelivery: "send" | "call";
  /** True when the call's run config carries `reviewFix`; its answer then carries the exit code. */
  readonly reviewFix: boolean;
}

export interface RunnerServiceDeps {
  /** The dispatch id this service is named for. */
  runId: string;
  /** The pipeline. Tests pass a fake; production leaves it unset. */
  runAutonomous?: RunnerPipeline;
  /** The planning pipeline, chosen when `RUNNER_PHASE` is `planning` (AII-2476). Tests pass a fake. */
  runPlanning?: RunnerPipeline;
  /** The KG refresh pipeline, chosen when `RUNNER_PHASE` is `kg-refresh`. Tests pass a fake. */
  runKgRefresh?: RunnerPipeline;
  /**
   * Observes each execution of an `ev-i` step's callback. The engine does not run a
   * callback whose completion is already journaled, so a count above one proves the
   * step was retried. Tests use it; production leaves it unset.
   */
  onEventStep?: (index: number) => void;
  /** Test seams; production keeps the values above. */
  retryInitialIntervalMs?: number;
  inactivityTimeoutMs?: number;
  abortTimeoutMs?: number;
  toolTimeoutMs?: number;
  toolLocalGraceMs?: number;
  /** Test seam for the event payload scrubber; production reads `process.env`. */
  env?: NodeJS.ProcessEnv;
  onPipelineActivity?: (active: boolean) => void;
}

const MAX_FAILURE_MESSAGE_CHARS = 2_000;
const SECRET_ENV_NAME = /(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE|PEM|NONCE|API_KEY|ACCESS_KEY)/i;
const TOKEN_LIKE = [
  /\b(?:ghs|ghp|gho|ghu|ghr|github_pat)_[A-Za-z0-9_]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bnpm_[A-Za-z0-9]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
];

/**
 * A failure event carries a message, never a raw error or its stack. Remove any
 * configured secret value and token-shaped strings before the message reaches
 * the journal: a pipeline error can quote a URL or a process environment.
 */
export function sanitizeRunnerFailure(err: unknown, env: NodeJS.ProcessEnv = process.env): string {
  let message: string;
  try {
    message = err instanceof Error ? err.message : String(err);
  } catch {
    message = "pipeline failed";
  }
  message = redactRunnerString(message, env);
  message = message.replace(/\s+/g, " ").trim();
  if (message.length === 0) return "pipeline failed";
  return message.length > MAX_FAILURE_MESSAGE_CHARS ? `${message.slice(0, MAX_FAILURE_MESSAGE_CHARS)}…` : message;
}

/** Redact values without folding whitespace or truncating result/comment bodies. */
function redactRunnerString(text: string, env: NodeJS.ProcessEnv): string {
  // Replace longer values first so an overlapping short secret cannot expose a suffix.
  const secrets = Object.entries(env)
    .filter(([name, value]) => value && SECRET_ENV_NAME.test(name))
    .map(([, value]) => value!)
    .sort((a, b) => b.length - a.length);
  for (const value of secrets) text = text.split(value).join("[redacted]");
  for (const pattern of TOKEN_LIKE) text = text.replace(pattern, "[redacted]");
  return text;
}

/** Event payloads are JSON; copy recursively so pipeline-owned objects stay intact. */
function redactRunnerPayload<T>(value: T, env: NodeJS.ProcessEnv): T {
  if (typeof value === "string") return redactRunnerString(value, env) as T;
  if (Array.isArray(value)) return value.map(item => redactRunnerPayload(item, env)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactRunnerPayload(item, env)])) as T;
  }
  return value;
}

/**
 * One pipeline run for one invocation id. The pipeline starts once; retries and
 * replayed steps read the same events. A retry after a kill must not start it a
 * second time in this process: the workflow's container cleanup, not the
 * handler, is what ends a killed run.
 */
export class RunnerFlight {
  private readonly events: RunnerEvent[] = [];
  private readonly waiters = new Map<number, Array<{ resolve: (event: RunnerEvent) => void; reject: (err: Error) => void }>>();
  private readonly pendingTools = new Map<number, { resolve: (answer: RunnerToolAnswer) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly detachInvocationListener: () => void;
  private started = false;
  private terminal = false;
  private cancelled: Error | undefined;
  private sawResult = false;
  /** The second function a planning pipeline returned, kept for the service's `check` handler (AII-2492). */
  private check: RunnerPipeline | undefined;

  constructor(
    private readonly run: RunnerPipeline,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly onPipelineActivity?: (active: boolean) => void,
    private readonly toolTimeouts: { toolTimeoutMs: number; toolLocalGraceMs: number } = {
      toolTimeoutMs: RUNNER_TOOL_TIMEOUT_MS,
      toolLocalGraceMs: RUNNER_TOOL_LOCAL_GRACE_MS,
    },
  ) {
    // Installed for this flight, not for the process: `runAutonomous()` resets the
    // accounting list when it starts, and `resetJobAccounting()` must leave the
    // listener attached so calls made after the reset still reach the journal.
    this.detachInvocationListener = setInvocationListener((record) => this.push({ kind: "invocation", record }));
  }

  /** Starts the pipeline on the first call; every later call, including a retry, is a no-op. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.onPipelineActivity?.(true);
    void this.execute();
  }

  private async execute(): Promise<void> {
    try {
      const result = await this.run({
        reporter: new RestateStepReporter((event) => this.push(event)),
        resultSink: (result) => { this.push({ kind: "result", result }); },
        callTool: (name, args) => this.callTool(name, args),
      });
      if (result.check) this.check = result.check;
      // The journaled fact, not the process memory: a replay of this event answers `planCheck` the same way.
      this.push(this.check && this.sawResult
        ? { kind: "settled", exitCode: result.exitCode, planCheck: true }
        : { kind: "settled", exitCode: result.exitCode });
    } catch (err) {
      this.push({ kind: "failed", message: sanitizeRunnerFailure(err, this.env) });
    } finally {
      this.detachInvocationListener();
      this.onPipelineActivity?.(false);
    }
  }

  /** Hands the kept function to the service's `check` handler once; a later call gets nothing. */
  takeCheck(): RunnerPipeline | undefined {
    const check = this.check;
    this.check = undefined;
    return check;
  }

  private push(event: RunnerEvent): number {
    if (this.terminal) return -1;
    if (event.kind === "step") {
      event = { kind: "step", step: redactRunnerPayload(event.step, this.env) };
    } else if (event.kind === "result") {
      this.sawResult = true;
      event = { kind: "result", result: redactRunnerPayload(event.result, this.env) };
    }
    const index = this.events.length;
    this.events.push(event);
    if (event.kind === "settled" || event.kind === "failed") {
      this.terminal = true;
      this.resolvePendingTools(RUNNER_TOOL_ERROR_ANSWER);
    }
    const waiting = this.waiters.get(index);
    if (waiting) {
      this.waiters.delete(index);
      for (const waiter of waiting) waiter.resolve(event);
    }
    return index;
  }

  /** The pipeline's one way to ask for an orchestrator tool; the handler makes the Restate call. */
  callTool(name: string, args: Record<string, unknown>): Promise<RunnerToolAnswer> {
    if (!RUNNER_TOOL_ALLOWLIST.includes(name)) return Promise.resolve(RUNNER_TOOL_ERROR_ANSWER);
    if (this.cancelled || this.terminal) return Promise.resolve(RUNNER_TOOL_ERROR_ANSWER);
    const index = this.push({ kind: "tool", name, args: redactRunnerPayload(args, this.env) });
    if (index < 0) return Promise.resolve(RUNNER_TOOL_ERROR_ANSWER);
    return new Promise<RunnerToolAnswer>((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pendingTools.get(index);
        if (!pending) return;
        this.pendingTools.delete(index);
        pending.resolve(RUNNER_TOOL_ERROR_ANSWER);
      }, this.toolTimeouts.toolTimeoutMs + this.toolTimeouts.toolLocalGraceMs);
      this.pendingTools.set(index, { resolve, timer });
    });
  }

  /** A replay can deliver one index again; only the first delivery while waiting counts. */
  deliverTool(index: number, answer: RunnerToolAnswer): void {
    const pending = this.pendingTools.get(index);
    if (!pending) return;
    this.pendingTools.delete(index);
    clearTimeout(pending.timer);
    pending.resolve(answer);
  }

  private resolvePendingTools(answer: RunnerToolAnswer): void {
    for (const pending of this.pendingTools.values()) {
      clearTimeout(pending.timer);
      pending.resolve(answer);
    }
    this.pendingTools.clear();
  }

  /** Event `index`, waiting for the live queue when the pipeline has not pushed it yet. */
  next(index: number): Promise<RunnerEvent> {
    if (this.cancelled) return Promise.reject(this.cancelled);
    const event = this.events[index];
    if (event) return Promise.resolve(event);
    return new Promise<RunnerEvent>((resolve, reject) => {
      const waiting = this.waiters.get(index) ?? [];
      waiting.push({ resolve, reject });
      this.waiters.set(index, waiting);
    });
  }

  /** Only a Restate cancellation aborts a flight; an attempt abort (kill or retry) must not. */
  cancel(reason = "runner invocation cancelled"): void {
    if (this.cancelled) return;
    this.cancelled = new restate.TerminalError(reason, { errorCode: 409 });
    this.resolvePendingTools(RUNNER_TOOL_ERROR_ANSWER);
    for (const waiting of this.waiters.values()) {
      for (const waiter of waiting) waiter.reject(this.cancelled);
    }
    this.waiters.clear();
  }
}

export function runnerServiceName(runId: string): string {
  return `Runner_${runId}`;
}

export function createRunnerService(deps: RunnerServiceDeps): ServiceDefinition<string, unknown> {
  const runId = deps.runId.trim();
  if (!runId) throw new Error(`${RUNNER_ID_ENV} is required to name a runner service`);
  const env = deps.env ?? process.env;
  const phase = env.RUNNER_PHASE?.trim();
  // The table is the only source: an unknown phase, and no phase, both use the implementation row.
  const row = runnerPipelineRow(phase);
  const planning = row === RUNNER_PIPELINES.planning;
  const runPipeline: RunnerPipeline = planning
    ? (deps.runPlanning ?? row.pipeline)
    : row === RUNNER_PIPELINES["kg-refresh"]
      ? (deps.runKgRefresh ?? row.pipeline)
      : (deps.runAutonomous ?? row.pipeline);
  const toolTimeoutMs = deps.toolTimeoutMs ?? RUNNER_TOOL_TIMEOUT_MS;
  const toolLocalGraceMs = deps.toolLocalGraceMs ?? RUNNER_TOOL_LOCAL_GRACE_MS;
  const flights = new Map<string, RunnerFlight>();
  /** The check handler's flights, one per invocation id, so a retry reuses the flight it started. */
  const checkFlights = new Map<string, RunnerFlight>();
  /** The function the last `run` pipeline returned. One service serves one run, so one slot is enough. */
  let keptCheck: RunnerPipeline | undefined;

  /** The route for this service's phase, before any run config redirects it. */
  const baseRoute: RunnerCallRoute = {
    pipeline: runPipeline,
    service: row.service,
    events: row.events,
    stepDelivery: row.stepDelivery ?? "send",
    reviewFix: false,
  };

  /**
   * The route for one `run` call. Only a row whose target depends on the run config reads it,
   * and it does so when the call starts, never when the service is built: a malformed envelope
   * fails this call as the pipeline would have. A planning row keeps its fixed target and never
   * decodes an envelope, as today. The selected row supplies the destination.
   */
  const routeForCall = (): RunnerCallRoute => {
    if (!row.serviceForConfig) return baseRoute;
    const raw = env.AI_IMPLEMENT_RUN_CONFIG;
    if (!raw) return baseRoute;
    let config: RunConfigV1;
    try {
      config = decodeRunConfig(raw);
    } catch (err) {
      // The pipeline reads the same envelope and throws the same message; this call must fail
      // before it starts, and a terminal error is not retried. The decoder echoes supplied
      // envelope values in some errors, so it crosses the same sanitizer as a pipeline failure:
      // a malformed envelope must never put a secret or token-shaped value in the journal.
      throw new restate.TerminalError(sanitizeRunnerFailure(err, env));
    }
    return {
      ...baseRoute,
      service: row.serviceForConfig(config),
      reviewFix: config.reviewFix !== undefined,
    };
  };

  const newFlight = (pipeline: RunnerPipeline): RunnerFlight =>
    new RunnerFlight(pipeline, env, deps.onPipelineActivity, { toolTimeoutMs, toolLocalGraceMs });

  const flightFor = (invocationId: string, route: RunnerCallRoute): RunnerFlight => {
    let flight = flights.get(invocationId);
    if (!flight) {
      flight = newFlight(route.pipeline);
      flights.set(invocationId, flight);
    }
    flight.start();
    return flight;
  };

  /** A terminal rejection, checked before a flight exists so invalid input never starts a pipeline. */
  const requireWorkflowKey = (input: RunnerRunInput | undefined): void => {
    if (!input?.workflowKey?.trim()) throw new restate.TerminalError("workflowKey is required");
  };

  /**
   * The one event loop both handlers run: steps, model calls, tool calls, cancellation and the result.
   * `run` and `check` differ only in which pipeline's flight they drive (AII-2492).
   */
  async function drive(
    ctx: restate.Context,
    input: RunnerRunInput,
    flight: RunnerFlight,
    route: RunnerCallRoute,
  ): Promise<import("./runner-callback.js").RunnerResultBody | { exitCode: number } | null> {
    requireWorkflowKey(input);
    // `explicitCancellation` keeps an attempt abort (a kill or a retry) from
    // reaching the pipeline. Only the cancellation arm below aborts a flight.
    const cancellation = (): restate.RestatePromise<never> =>
      (ctx as unknown as restate.internal.ContextInternal).cancellation().map((): never => {
        flight.cancel();
        throw new restate.TerminalError("Cancelled", { errorCode: 409 });
      });

    let result: import("./runner-callback.js").RunnerResultBody | null = null;
    for (let i = 0; ; i++) {
      const event = await restate.RestatePromise.race([
        ctx.run(`ev-${i}`, () => {
          deps.onEventStep?.(i);
          return flight.next(i);
        }),
        cancellation(),
      ]);
      if (event.kind === "result") result = event.result;
      if (event.kind === "settled") {
        if (event.planCheck === true) {
          // Journaled, so a replay takes the same branch; the kept function is process memory and may be gone.
          // Only a function still held is stored: a replay after the `check` call took it must not clear the
          // slot the check invocation is already running from.
          const kept = flight.takeCheck();
          if (kept) keptCheck = kept;
          return result ? { ...result, planCheck: true } : result;
        }
        // A review fix answers with its exit code: a failure that waited for an external review
        // has exit 0, which the result body alone cannot show. Other runs answer as before.
        return route.reviewFix
          ? (result ? { ...result, exitCode: event.exitCode } : { exitCode: event.exitCode })
          : result;
      }
      if (event.kind === "failed") throw new restate.TerminalError(event.message);
      // The row says which events this pipeline reports; a planning run sends no step event.
      if (event.kind === "step" && route.events !== "invocation") {
        if (route.stepDelivery === "call") {
          // A call is ordered before the result that follows it. The step is not allowed to end
          // the run: a failed or unanswered call is one warning line, and the pipeline continues.
          const delivered = await restate.RestatePromise.race([
            ctx.genericCall({
              service: route.service,
              method: "step",
              key: input.workflowKey,
              parameter: event.step,
              inputSerde: restate.serde.json,
              outputSerde: restate.serde.json,
            }).orTimeout(toolTimeoutMs).map((_value, failure) => failure === undefined),
            cancellation(),
          ]);
          if (!delivered) console.warn(`[runner-service] step ${event.step.id} was not delivered to ${route.service}; the run continues`);
        } else {
          ctx.genericSend({
            service: route.service,
            method: "step",
            key: input.workflowKey,
            parameter: event.step,
            inputSerde: restate.serde.json,
          });
        }
      }
      if (event.kind === "invocation" && route.events !== "step") {
        ctx.genericSend({
          service: route.service,
          method: "recordInvocation",
          key: input.workflowKey,
          parameter: event.record,
          inputSerde: restate.serde.json,
        });
      }
      if (event.kind === "tool") {
        if (!RUNNER_TOOL_ALLOWLIST.includes(event.name)) {
          flight.deliverTool(i, RUNNER_TOOL_ERROR_ANSWER);
          continue;
        }
        const answer = await restate.RestatePromise.race([
          ctx.genericCall({
            service: "orchestratorTools",
            method: event.name,
            parameter: { caller: serviceCaller(), args: event.args },
            inputSerde: restate.serde.json,
            outputSerde: restate.serde.json,
          }).orTimeout(toolTimeoutMs).map((value, failure) => (failure ? RUNNER_TOOL_ERROR_ANSWER : value)),
          cancellation(),
        ]);
        flight.deliverTool(i, answer);
      }
    }
  }

  async function run(ctx: restate.Context, input: RunnerRunInput): Promise<import("./runner-callback.js").RunnerResultBody | { exitCode: number } | null> {
    // Validate before `flightFor` starts the pipeline: a rejection must not leave a run behind (AII-2492).
    requireWorkflowKey(input);
    const route = routeForCall();
    return drive(ctx, input, flightFor(ctx.request().id, route), route);
  }

  /**
   * The planning run's second call (AII-2492). It drives the function the `run` pipeline returned,
   * through the same loop. The function is taken once: an invocation retry reuses its flight, and a
   * fresh call after the process restarted has nothing to take and ends with a `TerminalError`.
   */
  async function check(ctx: restate.Context, input: RunnerRunInput): Promise<import("./runner-callback.js").RunnerResultBody | { exitCode: number } | null> {
    requireWorkflowKey(input);
    const invocationId = ctx.request().id;
    let flight = checkFlights.get(invocationId);
    if (!flight) {
      const kept = keptCheck;
      keptCheck = undefined;
      if (!kept) throw new restate.TerminalError(PLAN_CHECK_UNAVAILABLE_MESSAGE);
      flight = newFlight(kept);
      checkFlights.set(invocationId, flight);
    }
    flight.start();
    return drive(ctx, input, flight, baseRoute);
  }

  return restate.service({
    name: runnerServiceName(runId),
    handlers: {
      run: restate.handlers.handler({ input: serde.zod(runnerRunInputSchema) }, run),
      // Only a planning service has the second call: an implementation pipeline never returns a check.
      ...(planning ? { check: restate.handlers.handler({ input: serde.zod(runnerRunInputSchema) }, check) } : {}),
    },
    options: {
      retryPolicy: {
        ...RUNNER_SERVICE_RETRY_POLICY,
        ...(deps.retryInitialIntervalMs === undefined ? {} : { initialInterval: deps.retryInitialIntervalMs }),
      },
      inactivityTimeout: deps.inactivityTimeoutMs ?? RUNNER_SERVICE_INACTIVITY_TIMEOUT_MS,
      abortTimeout: deps.abortTimeoutMs ?? RUNNER_SERVICE_ABORT_TIMEOUT_MS,
      explicitCancellation: true,
    },
  }) as ServiceDefinition<string, unknown>;
}

export interface RunnerServiceEndpointConfig {
  runId: string;
  identityKey: string;
}

export type RunnerServiceConfigResult = { ok: true; config: RunnerServiceEndpointConfig } | { ok: false; missing: string[] };

/** Fail closed: a host-reachable runner port must not accept an unsigned call from any local process. */
export function resolveRunnerServiceConfig(env: NodeJS.ProcessEnv = process.env): RunnerServiceConfigResult {
  const runId = env[RUNNER_ID_ENV]?.trim();
  const identityKey = env[RUNNER_IDENTITY_KEY_ENV]?.trim();
  const missing: string[] = [];
  if (!runId) missing.push(RUNNER_ID_ENV);
  if (!identityKey) missing.push(RUNNER_IDENTITY_KEY_ENV);
  if (!runId || !identityKey) return { ok: false, missing };
  return { ok: true, config: { runId, identityKey } };
}

/**
 * The address the listener binds, read once when the server starts. On Fly this
 * is the machine's private IPv6 address, so a project's tests can bind
 * `127.0.0.1:9080`; local Docker has no `FLY_PRIVATE_IP` and keeps `::` and its
 * published port. A test that binds `::` on 9080 still fails on Fly: the
 * wildcard overlaps the runner's address listener.
 */
export function resolveRunnerServiceHost(env: NodeJS.ProcessEnv = process.env): string {
  return env[FLY_PRIVATE_IP_ENV]?.trim() || RUNNER_SERVICE_HOST;
}

/**
 * The process entry's listener. The host is resolved here, once, so the bind
 * and both listen diagnostics cannot disagree. `::` is the Docker path: the
 * orchestrator endpoint binds `127.0.0.1`, which a published port never reaches
 * from the host; `::` covers both a published IPv4 port and the Fly private
 * network. On Fly `FLY_PRIVATE_IP` narrows the bind to the machine's private
 * address.
 */
export function startRunnerServiceServer(
  config: RunnerServiceEndpointConfig,
  deps: Pick<RunnerServiceDeps, "runAutonomous" | "onPipelineActivity"> = {},
  port = RUNNER_SERVICE_PORT,
  host = resolveRunnerServiceHost(),
): http2.Http2Server {
  const service = createRunnerService({ runId: config.runId, ...deps });
  const server = http2.createServer(createEndpointHandler({ services: [service], identityKeys: [config.identityKey] }));
  server.listen(port, host);
  return server;
}

/** Observe interruption without changing Node's default signal termination. */
export function installRunnerStopDiagnostics(isRunInFlight: () => boolean): () => void {
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const handler = () => {
      if (isRunInFlight()) console.error(`[runner-service] received ${signal} while a pipeline run was in flight`);
      dispose();
      process.kill(process.pid, signal);
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  function dispose(): void {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  }
  return dispose;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const resolved = resolveRunnerServiceConfig();
  if (!resolved.ok) {
    console.error(`[runner-service] refusing to start: missing ${resolved.missing.join(", ")}`);
    process.exitCode = 1;
  } else {
    try {
      // Only the test process can override the production port; no operator setting.
      const testPort = process.env.NODE_ENV === "test"
        ? process.argv.find(arg => /^--test-port=\d+$/.test(arg))?.split("=")[1]
        : undefined;
      const port = testPort === undefined ? RUNNER_SERVICE_PORT : Number(testPort);
      // Resolve once so both diagnostics name the address that was actually bound.
      const host = resolveRunnerServiceHost();
      let activePipelines = 0;
      const server = startRunnerServiceServer(resolved.config, {
        onPipelineActivity: active => { activePipelines += active ? 1 : -1; },
      }, port, host);
      const dispose = installRunnerStopDiagnostics(() => activePipelines > 0);
      server.once("close", dispose);
      server.once("error", (err) => {
        console.error(`[runner-service] failed to listen on ${host}:${port}: ${err.message}`);
        dispose();
        process.exitCode = 1;
      });
      server.once("listening", () => {
        const address = server.address() as import("node:net").AddressInfo;
        console.log(`[runner-service] ${runnerServiceName(resolved.config.runId)} listening on ${host}:${address.port}`);
      });
    } catch (err) {
      console.error(`[runner-service] failed to start: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  }
}
