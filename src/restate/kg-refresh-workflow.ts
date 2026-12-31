/**
 * `KgRefresh` — the workflow that runs one kg-refresh dispatch end to end (AII-894).
 * It replaces the state machine, TTL watchdog, and GHA monitor that used to live in
 * `src/kg-refresh.ts` / `src/reaper.ts` / `src/monitor-gha.ts` (all since deleted): Restate owns the waits, the deadlines, and the
 * replay, while this module owns only the sequencing of already-pure functions —
 * `deps.rail`'s gates (`src/kg-refresh-rail.ts`, AII-684) run the same fetch/stage/swap/
 * verify steps the orchestrator runs today, one activity at a time, so a Restate replay
 * proves the real rail rather than a copy of it.
 *
 * kg-refresh is migrated: `src/index.ts` composes this workflow through
 * `createProductionKgRefreshServices` and registers it on the endpoint (`src/restate/endpoint.ts`).
 *
 * Modeled on `createReviewFixAttempt` (`src/restate/review-fix-attempt.ts:88`): a factory
 * over a plain-function dependency object, one retention constant, `ctx.run` around every
 * side effect, and durable promises for the signals a runner callback delivers
 * asynchronously. kg-refresh has one owner, so none of the pilot's admission/selector
 * machinery is needed here — see `docs/adr/032-a-fully-migrated-run-kind-coordinates-through-a-virtual-object.md`.
 */
import { readFile, stat, rm } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { isStardogConfigFailure, type StardogClient, type StardogTarget } from "../stardog-client.js";
import { ownedRunReportFingerprint } from "./owned-run-report-fingerprint.js";
import { isDeepStrictEqual } from "node:util";
import { recordUsage, type RecordedUsage } from "../agent-usage.js";
import type { SourceResult } from "../kg-source-results.js";
import * as restate from "@restatedev/restate-sdk";
import type { WorkflowContext, WorkflowSharedContext } from "@restatedev/restate-sdk";
import { serde } from "@restatedev/restate-sdk-zod";
import { z } from "zod";
import type { KgDryRunReportTarget, KgRefreshStepRecord, RefreshGate, RefreshOutcome } from "../kg-refresh.js";
import {
  type KgRailDeps,
  type RailContext,
  RailGateError,
  closeSnapshotPr,
  postBaselineAcceptNote,
  deleteSnapshotBranch,
  fetchGate,
  discardStaging,
  mergeSnapshotPr,
  postDryRunReport,
  revertRail,
  stageGate,
  swapGate,
  verifyGate,
} from "../kg-refresh-rail.js";
import { FlyMachineProfile, type FlyMachineProfileConfig } from "./fly-machine-profile.js";
import { GhaRunProfile } from "./gha-run-profile.js";
import type { BackendRunRead } from "../backend-run.js";
import type { MachineExit } from "../fly-machines.js";
import type { LocalRunnerServeInput } from "../local-docker.js";
import { parseKgSourceRepo } from "../deploy.js";
import type { Step } from "../pipeline/types.js";
import type { RunConfigV1 } from "../run-config.js";
import type { RunnerResultBody } from "../runner-callback.js";
import { KG_REFRESH_RUNNER_STEPS, type KgRepoDefinition } from "./kg-refresh-types.js";
import { acceptOwnedRunReport, endServedRunner, readBoundedOwnedRun, startServedRunner } from "./owned-run-lifecycle.js";
import type { RunnerDeploymentRegistrationOptions } from "./runner-registration.js";
import { awaitOwnedRun, type OwnedRunStatus } from "./owned-run-wait.js";
import { restateRetentionMs } from "./retention.js";

/** The value of `KG_REFRESH_TTL_MS` of the dispatch watch — how long a dispatch may run before it is treated as lost. */
export const KG_REFRESH_TOTAL_DEADLINE_MS = 4 * 60 * 60 * 1000;
/** How long a dispatch may run with no `progress` signal before the workflow treats it as lost. */
export const KG_REFRESH_BOOTSTRAP_DEADLINE_MS = 10 * 60 * 1000;
/** How often the GHA backend's watch loop reads the dispatched run's status (ADR 033). A run that ends with no
 *  report is found by this read; the same interval paces the reconcile read and the cancel-confirm read. */
export const KG_REFRESH_WATCH_INTERVAL_MS = 60 * 1000;
/** How long a held snapshot waits for a `decide` before the run closes the PR and records `decision_timeout`. Fixed by decision, not a setting. */
export const KG_REFRESH_DECISION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** Allow a slow Stardog Run endpoint to start before risking the non-repeatable upload. */
export const STARDOG_READY_BUDGET_MS = 10 * 60 * 1000;

/** Keep the fixed poll interval explicit: the SDK otherwise caps it at ten seconds. */
export function stardogWaitOptions(pollMs: number, maxRetryDuration = 20 * 60 * 1000) {
  return { maxRetryDuration, initialRetryInterval: pollMs, maxRetryInterval: pollMs, retryIntervalFactor: 1 };
}

/** Call inside the `ctx.run` callback: outside it, the retries have already run. */
function stardogStepError(err: unknown): unknown {
  return err instanceof Error && isStardogConfigFailure(err) ? new restate.TerminalError(err.message) : err;
}

const GHA_EXECUTION_MODE = "github-actions";

/** First wait between dispatch-step attempts; doubles. Fly's replace window after an `update` lasts seconds (AII-1192). */
export const DISPATCH_RETRY_INITIAL_INTERVAL = { seconds: 3 };

/**
 * The served runner's registration retry interval (AII-2532). A runner's port is nearly always
 * unreachable on the first attempt; the 60-second watch tick would start each refresh a minute
 * late, so the shared registration helper retries every five seconds, as `PlanningRun` does.
 */
export const SERVED_RUNNER_REGISTRATION_TICK_MS = 5_000;

/** The PR a dry-run reports back to — the wire shape of `KgDryRunReportTarget` (`src/kg-refresh.ts`). */
export const kgDryRunReportSchema = z.object({
  repo: z.string(),
  prNumber: z.number(),
  sha: z.string(),
  acceptBaseline: z.boolean().optional(), // tolerated for queued inputs; remove after 2026-12-01
});

/** Options a caller may set on one refresh; `KgRepo.trigger` validates exactly these. */
export const kgRefreshOptionsSchema = z.object({
  dryRun: z.boolean().optional(),
  kgSourceRef: z.string().optional(),
  acceptNewBaseline: z.boolean().optional(), // tolerated for in-flight inputs; remove after 2026-11-13
  actorEmail: z.string().optional(),
  trigger: z.enum(["schedule", "manual"]).optional(),
}).strict();

/** The `decide` actor: who decided, as it appears on the PR note and in the log. */
export const kgDeciderSchema = z.string().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/, "actor must not contain control characters");

/**
 * A snapshot held at the decision gate (AII-1489). The gate run ends after `KgRepo.hold` stores this;
 * `KgRepo.decide` hands it back to a new `KgRefresh.run` as `resume.hold`. The object stores it verbatim.
 */
export const kgHoldSchema = z.object({
  /** The gate run's trigger id: the lock holder while the hold stands, and the name a decision or timer gives. */
  triggerId: z.string().min(1),
  /** The gate run's dispatch id: the `dispatch_log` row the resumed run closes. */
  dispatchId: z.string().min(1),
  decideBy: z.number(),
  /** Absent on legacy holds; those cannot safely import with replace=true. */
  stardogTarget: z.object({ db: z.string().trim().min(1), graphName: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/) }).strict().optional(),
  report: z.custom<KgRefreshReportBody>((v) => typeof v === "object" && v !== null),
  /** The runner's step table, built at the gate from the gate run's step promises. */
  steps: z.array(z.custom<KgRefreshStepRecord>((v) => typeof v === "object" && v !== null)),
  /**
   * Set by `KgRepo.decide` while the resumed run acts on the hold (AII-1493): the hold stays until that run ends, so a
   * killed run leaves something to decide again. Absent on a hold nobody has decided.
   */
  decided: z.object({ action: z.enum(["accept", "cancel", "timeout"]), triggerId: z.string().min(1) }).strict().optional(),
}).strict();

export type KgHold = z.infer<typeof kgHoldSchema>;

/** What `KgRepo.decide` hands the resumed run: the hold, and how it was decided. */
export const kgResumeSchema = z.object({
  hold: kgHoldSchema,
  action: z.enum(["accept", "cancel", "timeout"]),
  /** Who accepted; required for `accept`, which names them on the PR. */
  actor: kgDeciderSchema.optional(),
  /** A cancel reason; only the schedule's `superseded_by_schedule` changes the gate close. */
  reason: z.string().optional(),
}).strict();

export type KgRefreshResume = z.infer<typeof kgResumeSchema>;

/** The `KgRefresh.run` input — `KgRepo.submit` sends `{ ...options, triggerId }`, plus `resume` for a held snapshot's decision. */
export const kgRefreshRunInputSchema = kgRefreshOptionsSchema.extend({
  triggerId: z.string(),
  baseMode: z.literal(true).optional(),
  baseline: z.object({ parts: z.record(z.string(), z.number()), at: z.number(), triggerId: z.string() }).optional(),
  report: kgDryRunReportSchema.optional(),
  resume: kgResumeSchema.optional(),
}).strict();

export type KgRefreshRunInput = z.infer<typeof kgRefreshRunInputSchema> & { report?: KgDryRunReportTarget };

/** The decision a person makes on a held snapshot: who decided, and whether it lands or is dropped. */
export const kgRefreshDecideSchema = z.object({
  action: z.enum(["accept", "cancel"]),
  actor: kgDeciderSchema,
}).strict();

export type KgRefreshDecideInput = z.infer<typeof kgRefreshDecideSchema>;

export interface KgRefreshReportBody {
  usage?: RecordedUsage;
  ok: boolean;
  failureCode?: string;
  failureReason?: string;
  snapshotPr?: number;
  snapshotCommit?: string;
  snapshotBranch?: string;
  partCounts?: Record<string, number>;
  partTable?: Array<{ part: string; prev: string; new: string }>;
  /** Absent on a report from a runner that predates the field; reads as "shrink". */
  cause?: "shrink" | "tracker-missing" | "source-failed" | "no-baseline";
  failedTeams?: string[];
  /** Absent from a runner that predates the field; reads as unblocked. */
  acceptBlocked?: boolean;
  lostTeams?: Array<{ team: string; servedIssues: number }>;
  /** Warnings on a completed run; copied onto the success outcome. */
  warnings?: string[];
  /** The snapshot guard's verdict; `warnings` marks an ok run with skipped or failed sources. Absent from a runner that predates the field. */
  guardVerdict?: "clean" | "warnings" | "refused" | "held";
  /** Per-source results; absent from a runner that predates the field. */
  sources?: SourceResult[];
}

export interface KgDispatchInput {
  /** The run's configuration, built once by the journaled `envelope` step. Carries no token. */
  envelope: RunConfigV1;
  tokens: { runToken: string; progressToken: string; publicationToken: string };
  /** The workflow's own dispatch id — the one its run tokens and `dispatch_log` row carry. */
  dispatchId: string;
  /** The Fly machine size for this run, read once from `FlyMachineProfile/kg-refresh` before the dispatch step. */
  machine: FlyMachineProfileConfig;
  /** The GitHub Actions job timeout, read once from `GhaRunProfile/kg-refresh` before the dispatch step; null off GitHub Actions. */
  jobTimeoutMinutes: number | null;
  /** The pipeline's kept Fly machine from `FlyMachineProfile.claim`; null when none is kept. */
  machineId: string | null;
  /** The backend the `resolve` step journaled; the dispatch acts on it and does not resolve again. */
  executionMode: string;
  /** The machine nonce derived for this attempt; null for GitHub Actions. A credential: it reaches the dispatcher and never a step result. */
  machineNonce: string | null;
  /** Serve the runner as a Restate service (AII-2531/2532); absent keeps the callback path. */
  serve?: LocalRunnerServeInput;
}

/** Explicit caller category covers admin sessions without email; older inputs use actorEmail. */
export function kgRefreshTrigger(options: { actorEmail?: string; trigger?: "schedule" | "manual" }): "schedule" | "manual" {
  return options.trigger ?? (options.actorEmail !== undefined ? "manual" : "schedule");
}

/** The dispatch row journaled by resolve and projected by reserve; older records omit trigger. */
export interface KgDispatchRecord {
  dispatchId: string;
  trigger?: "schedule" | "manual";
  issueId: "kg-refresh";
  phase: "kg-refresh";
  repo: string;
  executionMode: string;
}

/** The backend details a journaled dispatch or reconcile result projects onto the row. */
export interface KgDispatchRowDetails {
  machineId?: string;
  logsUrl?: string;
  workflowRunId?: number;
  /** The Fly guest the dispatch requested; saved with the compute start when a machine id is. */
  machineSize?: { cpuKind: string; cpus: number; memoryMb: number };
}

/** What a status reader may see of the held snapshot; the commit and branch stay inside the workflow. */
export interface KgRefreshHeldView {
  snapshotPr: number | null;
  partTable: Array<{ part: string; prev: string; new: string }>;
  /** Why the run waits. */
  cause: "shrink" | "tracker-missing" | "source-failed" | "no-baseline";
  /** Teams whose tracker fetch failed; empty for a shrink. */
  failedTeams: string[];
  /** True when accepting would publish a graph without `lostTeams`' issues; the gate then offers cancel only. */
  acceptBlocked: boolean;
  /** Skipped or failed teams that have issues in the served snapshot. */
  lostTeams: Array<{ team: string; servedIssues: number }>;
  /** Per-source results of the run, so the operator decides from them. */
  sources: SourceResult[];
  decideBy: number;
}

/** The status view of a hold: what a reader may see, without the commit and branch. */
export function heldViewOf(hold: KgHold): KgRefreshHeldView {
  const r = hold.report;
  return {
    snapshotPr: r.snapshotPr ?? null,
    partTable: r.partTable ?? [],
    cause: r.cause ?? "shrink",
    failedTeams: r.failedTeams ?? [],
    acceptBlocked: r.acceptBlocked === true,
    lostTeams: r.lostTeams ?? [],
    sources: r.sources ?? [],
    decideBy: hold.decideBy,
  };
}

/** The cancel reason a pipeline schedule sends to replace its own run held at the decision gate (AII-1432). */
export const KG_REFRESH_SUPERSEDED_REASON = "superseded_by_schedule";

export interface KgRefreshStatusResult {
  step: string | null;
  startedAt: number | null;
  triggerId: string | null;
  runId: number | null;
  dryRun: boolean;
  /** The last runner step with a resolved step promise, in pipeline order; `null` before the first report. */
  runnerStep: { id: string; status: string } | null;
  /** `["accept", "cancel"]` while the decision gate is open and undecided (`["cancel"]` when the held run is `acceptBlocked`); `[]` otherwise. */
  decisions: Array<"accept" | "cancel">;
  /** The held snapshot PR and its part table while step is `decision`; `null` otherwise. */
  held: KgRefreshHeldView | null;
  /** Per-source results the runner reported; `[]` before the report and for runners that send none. */
  sources: SourceResult[];
  /** True once the run passed its commit point (the merge started); `KgRepo.watch` never reopens a hold for such a run. */
  committed: boolean;
  /** True once a resumed run started closing the held PR; `KgRepo.watch` never reopens a hold for such a run. */
  holdConsumed: boolean;
}

export interface KgDispatchResult {
  outcome: "accepted" | "rejected" | "unknown";
  /** Short, safe text saying why a `rejected` dispatch was refused; shown in the dry-run comment and status. */
  reason?: string;
  runId?: number;
  runUrl?: string;
  /** The backend's job id when it reported one; `null` means unknown (the workflow keys its own row by dispatch id). */
  jobId: string | null;
  executionMode: string;
  /** The kept Fly machine the run executes on; null or absent for GHA and local Docker. */
  machineId?: string | null;
  /** True when the dispatch created the machine, so the workflow must `attach` it. */
  created?: boolean;
  /** The Fly app the machine was created or reused in, read inside the dispatch step. */
  app?: string;
  /** The kept machine id the dispatch found destroyed or 404 and replaced; sent as `replaces` on `attach`. */
  replaced?: string;
  /** The Fly guest the dispatch requested, for the job row. */
  machineSize?: { cpuKind: string; cpus: number; memoryMb: number };
  /**
   * True when the launch served the runner as a Restate service (AII-2531): the machine or
   * container got the serve variables. Absent for GitHub Actions and for a Fly launch whose
   * repository image is not the paired runner image.
   */
  serve?: true;
}

/** What a status read that failed every attempt reports: not completed, not started — no new evidence. */
const NO_EVIDENCE: { status: string; conclusion: string | null } = { status: "unknown", conclusion: null };

/** What a machine read that failed every attempt reports: no new evidence. */
const NO_MACHINE_EVIDENCE: BackendRunRead = { state: "unknown", exit: null };

/** The failure detail for a machine that ended with no report. A signal is named as the signal (never
 *  folded into an exit code); a null exit code and no signal beside an exit event is a clean exit (Fly
 *  omits it); no event at all names no exit. */
function describeMachineExit(exit: MachineExit | null): string {
  const base = "machine stopped with no report";
  if (!exit || (exit.exitCode === null && exit.signal === null && exit.oomKilled === null && exit.timestamp === null)) return base;
  const parts: string[] = [];
  if (exit.exitCode !== null) parts.push(`exit ${exit.exitCode}`);
  if (exit.signal !== null) parts.push(`signal ${exit.signal}`);
  if (parts.length === 0) parts.push("exit 0");
  if (exit.oomKilled) parts.push("oomKilled");
  return `${base} (${parts.join(", ")})`;
}

/** Plain functions, every one called inside `ctx.run` — none of them may call `ctx` themselves. */
export type KgOutcomeKind = "success" | "no-new-data" | "failure";
export interface KgOutcomeMeta { failureCode?: string; timedOut?: boolean; dispatchId?: string }

export interface KgRefreshWorkflowDependencies {
  /** Test seam; production leaves it unset and reads `restate_retention_days` at build time. */
  retentionMs?: number;
  stardog?: StardogClient;
  dataRoot?: string;
  stardogPollMs?: number;
  /** Test seam for deterministic budget exhaustion; production uses twenty minutes. */
  stardogWaitBudgetMs?: number;
  /** Test seam for readiness exhaustion; production uses ten minutes. */
  stardogReadyBudgetMs?: number;
  rail: KgRailDeps;
  kgSourceRepo: string;
  /** `record` is the journaled `resolve` result; base mode reads its `repo` so one refresh uses one project. */
  mintRunTokens(input: { dispatchId: string; ttlSeconds: number }, record?: KgDispatchRecord): { runToken: string; progressToken: string; publicationToken: string };
  dispatch(input: KgDispatchInput): Promise<KgDispatchResult>;
  /** Builds the run's `RunConfigV1` from the run input and the run title. Pure; the `envelope` step journals the result. */
  buildEnvelope(run: KgRefreshRunInput, issueIdentifier: string, record?: KgDispatchRecord): RunConfigV1;
  /** Computes the row's values from config and the environment, with no store I/O; the `resolve` step journals the answer. */
  resolveDispatchRecord(dispatchId: string): KgDispatchRecord;
  /** The Fly sessions app a new kept machine would be created in; `claim` destroys a kept machine recorded in another app. Absent: no app check. */
  resolveFlyApp?(): string | null;
  /** Projects the journaled record onto the `dispatch_log` row. Idempotent on `dispatchId`. */
  recordDispatchRow(record: KgDispatchRecord): void;
  /** Derives the attempt's machine nonce from the token secret and journaled inputs. Pure; the result is a credential and never a step result. */
  deriveMachineNonce(dispatchId: string, attempt: number): string;
  /** Derives the nonce and writes it on the row, before the dispatch creates the machine. Returns nothing: a step result is journaled. */
  armMachineNonce(dispatchId: string, attempt: number): void;
  /** Projects journaled dispatch or reconcile values onto the row. */
  recordDispatchDetails(dispatchId: string, details: KgDispatchRowDetails): void;
  closeJobLog(jobId: string, status: "completed" | "failed" | "timed_out", conclusion?: string): void;
  /** Writes the gate row `completed` / `awaiting_decision`, only while it is still `running` (AII-1493): a resumed run that closed the row is never overwritten. */
  markJobHeld(jobId: string): void | Promise<void>;
  /** Takes a held row back to `running` (only from `completed` / `awaiting_decision`) before a resumed run acts, so a killed run never leaves the badge. */
  reopenHeldJob(jobId: string): void | Promise<void>;
  getWorkflowRunStatus(runId: number): Promise<{ status: string; conclusion: string | null }>;
  findRunByTitle(title: string): Promise<{ runId: number; logsUrl?: string } | null>;
  cancelWorkflowRun(runId: number): Promise<boolean>;
  /** One status read of a non-GitHub-Actions run by its backend id: its state, plus the machine's exit. */
  readMachineRun(executionMode: string, jobId: string): Promise<BackendRunRead>;
  /** Stops a non-GitHub-Actions run (a Fly machine or a local container) by its backend id. `keep` stops a kept Fly machine instead of destroying it. */
  stopMachineRun(executionMode: string, jobId: string, keep?: boolean): Promise<boolean>;
  /**
   * The serve input the dispatch carries (AII-2532). Production supplies the Restate sidecar's
   * identity key for Fly and local Docker; absent keeps every launch on the callback path.
   */
  serve?: LocalRunnerServeInput;
  /**
   * The serve readers for a marked run (AII-2532), bound by production to `servedRunnerReaders`.
   * Required by a marked run: a marked run without them fails loudly rather than polling.
   */
  runnerRegistration?(executionMode: string, jobId: string): Pick<RunnerDeploymentRegistrationOptions, "readUri" | "readContainerState" | "register">;
  /** Removes the runner's deployment after a served run. Required by a marked run. */
  removeRunnerDeployment?(deploymentId: string): Promise<void> | void;
  /** The one result conversion (`kgRefreshReportFrom`); required by a marked run. */
  kgRefreshReportFrom?(body: RunnerResultBody): ReturnType<typeof import("../runner-callback.js").kgRefreshReportFrom>;
  /** Moves the job row from `dispatched` to `running` after the runner registered. Required by a marked run. */
  markStarted?(dispatchId: string): void | Promise<void>;
  /**
   * Test seam for the served intake's usage write. Production leaves it unset and uses
   * `recordUsage`; the contract's intake-failure scenario makes the write fail through it.
   */
  recordUsage?(dispatchId: string, usage: RecordedUsage): void;
  /** Test seam for the runner registration retry interval; production uses five seconds. */
  servedRegistrationTickMs?: number;
  persistLastRefresh(outcome: RefreshOutcome): void;
  /** The served graph's stamp, stored on a base-mode success record; absent stores `null`. */
  readServedStamp?(): Promise<string | null>;
  /** The kind is decided by the workflow, never inferred from `outcome.detail`. `meta.dispatchId` is the workflow key. */
  onOutcome(kind: KgOutcomeKind, outcome: RefreshOutcome, meta: KgOutcomeMeta): void | Promise<void>;
  /** Overrides `KG_REFRESH_BOOTSTRAP_DEADLINE_MS` for a deterministic timeout test.
   *  Production composition must leave this unset so the real ten-minute deadline applies —
   *  the same test-seam shape as `ReviewFixAttemptDependencies.unknownLaunchAlertMs`
   *  (`src/restate/review-fix-attempt.ts:49`). */
  bootstrapDeadlineMs?: number;
  /** Overrides `KG_REFRESH_TOTAL_DEADLINE_MS` for a deterministic timeout test. Production leaves this unset. */
  totalDeadlineMs?: number;
  /** Overrides `KG_REFRESH_WATCH_INTERVAL_MS` for a deterministic watch-loop test. Production leaves this unset. */
  watchIntervalMs?: number;
  /** Overrides `KG_REFRESH_DECISION_TIMEOUT_MS` for a deterministic decision-timeout test. Production leaves this unset. */
  decisionTimeoutMs?: number;
  /** Overrides `DISPATCH_RETRY_INITIAL_INTERVAL` for fast dispatch-retry tests. Production leaves this unset. */
  dispatchRetryInitialIntervalMs?: number;
  /** Invoked, via its own `ctx.run` entry, once the "stage" gate's own result is already
   *  durable — before "swap" begins. A fault-injection test uses this to simulate a process
   *  crash in that exact window: the four gate functions convert any dependency throw into a
   *  definitive gate-failure result (correct for a real staging failure, wrong for
   *  simulating an infra crash), so the injected fault needs a step of its own, positioned
   *  after "stage" is already committed, to get a genuine (retryable) engine failure instead.
   *  It cannot move onto a rail fake: a crash inside "stage" would re-run "stage" itself.
   *  ("swap" and "revert" are safe to replay — they key off the marker `stageGate` wrote.)
   *  Production leaves this unset; `createProductionKgRefreshServices` is asserted to. */
  afterStageCommitted?(): void | Promise<void>;
}

type WaitOutcome =
  | { kind: "report"; value: KgRefreshReportBody }
  | { kind: "cancel"; reason: string }
  | { kind: "bootstrap_timeout" }
  | { kind: "total_timeout" }
  | { kind: "dispatch_lost"; conclusion: string | null; exit?: MachineExit | null };

function validKey(key: string, triggerId: unknown): string {
  if (typeof triggerId !== "string" || triggerId !== key) {
    throw new restate.TerminalError("kg-refresh trigger id does not match workflow key");
  }
  return triggerId;
}

function buildFailureOutcome(at: number, detail: string, stampBefore: string | null = null): RefreshOutcome {
  return { ok: false, at, detail, stampBefore, stampAfter: stampBefore };
}

/** A gate step's result: the next rail context, or a definitive gate failure. A returned
 *  failure is journaled as a success, so the engine never retries it; any other throw still
 *  retries up to `maxRetryAttempts`. */
type GateResult = { ok: true; railCtx: RailContext } | { ok: false; gate: RefreshGate; detail: string; stampBefore?: string | null; namespace?: string | null };

/** Message of the 404 `TerminalError` `report`/`progress` throw for a key no `run` has started under. */
export const KG_REFRESH_NOT_FOUND_MESSAGE = "kg-refresh workflow not found";

/**
 * The reserved value `run` writes to its own `cancel` promise when the merge starts (AII-1296). The
 * first of this write and an operator cancel wins; the `cancel` handler refuses it as a reason.
 */
export const KG_REFRESH_COMMITTED = "__kg-refresh-committed__";

/** Message of the 409 a cancel gets once the merge has started. */
export const KG_REFRESH_PAST_MERGE_MESSAGE = "past-merge";
/** The `cancel` answer (409) when no refresh is in flight: the run finished, or no workflow knows the dispatch. */
export const KG_REFRESH_NO_REFRESH_MESSAGE = "no-refresh-in-flight";

export function createKgRefreshWorkflow(deps: KgRefreshWorkflowDependencies) {
  // Parsed only when a snapshot-PR path first needs it: a base-mode key (`kg-base`) is not a repository.
  const sourceSlug = () => parseKgSourceRepo(deps.kgSourceRepo);
  const retentionMs = deps.retentionMs ?? restateRetentionMs();
  const bootstrapDeadlineMs = deps.bootstrapDeadlineMs ?? KG_REFRESH_BOOTSTRAP_DEADLINE_MS;
  const totalDeadlineMs = deps.totalDeadlineMs ?? KG_REFRESH_TOTAL_DEADLINE_MS;
  const watchIntervalMs = deps.watchIntervalMs ?? KG_REFRESH_WATCH_INTERVAL_MS;
  const decisionTimeoutMs = deps.decisionTimeoutMs ?? KG_REFRESH_DECISION_TIMEOUT_MS;
  const servedRegistrationTickMs = deps.servedRegistrationTickMs ?? SERVED_RUNNER_REGISTRATION_TICK_MS;

  async function runGate(
    ctx: WorkflowContext,
    name: string,
    gate: (rail: KgRailDeps, input: RailContext) => Promise<RailContext>,
    input: RailContext,
  ): Promise<GateResult> {
    return ctx.run(
      name,
      async (): Promise<GateResult> => {
        try {
          return { ok: true, railCtx: await gate(deps.rail, input) };
        } catch (err) {
          if (err instanceof RailGateError) {
            // Keep what the gate had already read: the served graph did not change, so its stamp still stands.
            const failed: GateResult = { ok: false, gate: err.gate, detail: err.detail };
            if (err.context.stampBefore !== undefined) failed.stampBefore = err.context.stampBefore;
            if (err.context.namespace !== undefined) failed.namespace = err.context.namespace;
            return failed;
          }
          // A terminal error from a rail dependency is as definitive as a gate error; it was never retried.
          if (err instanceof restate.TerminalError) return { ok: false, gate: "preflight", detail: err.message };
          throw err;
        }
      },
      { maxRetryAttempts: 3 },
    );
  }

  /**
   * The one release site: every exit except a suspension frees `KgRepo` and the kept machine, once.
   * `release` is sent only after the body's `persist` and `close-row` (ADR 032, Consequences), so a
   * new refresh can never start while this run still has a last-refresh write pending.
   */
  async function run(ctx: WorkflowContext, input: KgRefreshRunInput): Promise<RefreshOutcome> {
    let suspended = false;
    try {
      return await runBody(ctx, input);
    } catch (err) {
      if (restate.internal.isSuspendedError(err)) suspended = true;
      throw err;
    } finally {
      if (!suspended) {
        ctx.objectSendClient<KgRepoDefinition>({ name: "KgRepo" }, deps.kgSourceRepo).release({ triggerId: ctx.key });
        ctx.objectSendClient(FlyMachineProfile, "kg-refresh").release({ dispatchId: ctx.key });
      }
    }
  }

  async function runBody(ctx: WorkflowContext, input: KgRefreshRunInput): Promise<RefreshOutcome> {
    const triggerId = validKey(ctx.key, input?.triggerId);
    const startedAt = await ctx.date.now();
    ctx.set("triggerId", triggerId);
    ctx.set("startedAt", startedAt);
    ctx.set("dryRun", input.dryRun === true);
    ctx.set("step", "reserve");

    // The workflow key is the dispatch id, so a runner callback addresses `KgRefresh/{dispatchId}` directly.
    // A resumed run (AII-1489) has a key of its own but closes the held run's row, so its dispatch id is the hold's.
    const resume = input.resume;
    const dispatchId = resume ? resume.hold.dispatchId : triggerId;
    const jobId = dispatchId;

    async function finish(outcome: RefreshOutcome): Promise<RefreshOutcome> {
      if (input.baseMode && outcome.conclusion !== "awaiting_decision") {
        await ctx.run("package-cleanup", () => rm(join(deps.dataRoot ?? deps.rail.dataRoot, "stardog"), { recursive: true, force: true }));
      }
      ctx.set("completed", true);
      return outcome;
    }

    /** Awaits the notification in its own retried step; a notifier outage must not turn a finished refresh into a failure. */
    async function notifyOutcome(kind: KgOutcomeKind, outcome: RefreshOutcome, meta: KgOutcomeMeta = {}): Promise<void> {
      try {
        await ctx.run("outcome", () => deps.onOutcome(kind, outcome, { ...meta, dispatchId }), { maxRetryAttempts: 3 });
      } catch (err) {
        if (restate.internal.isSuspendedError(err)) throw err;
        if (err instanceof restate.TerminalError && err.code === 409) throw err; // invocation cancelled
        ctx.console.error(`[KgRefresh] outcome notification failed for ${triggerId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Built once, after `report`; pre-report failures (timeout, lost) carry no table.
    let stepTable: KgRefreshStepRecord[] = [];
    let reportedSources: SourceResult[] = [];
    let reportedWarnings: string[] = [];
    let reportedGuardVerdict: KgRefreshReportBody["guardVerdict"];
    const withSteps = (o: RefreshOutcome): RefreshOutcome => {
      const withTable = stepTable.length > 0 && !o.steps ? { ...o, steps: stepTable } : o;
      return reportedSources.length > 0 && !withTable.sources ? { ...withTable, sources: reportedSources } : withTable;
    };

    // Set once the run reaches the decision gate; unlike `heldPr` it survives the merge, so every later end is marked held.
    let heldGate = false;

    async function failurePath(
      rawOutcome: RefreshOutcome,
      conclusion: string,
      opts: { timedOut?: boolean; skipOutcome?: boolean } = {},
    ): Promise<RefreshOutcome> {
      const outcome: RefreshOutcome = { ...withSteps(rawOutcome), conclusion, ...(heldGate ? { held: true } : {}) };
      // A dry-run is not a refresh: it never writes the last-refresh record or notifies the operator.
      if (!input.dryRun) await ctx.run("persist", () => deps.persistLastRefresh({ ...outcome, dispatchId }));
      await ctx.run("close-row", () => deps.closeJobLog(jobId, opts.timedOut ? "timed_out" : "failed", conclusion));
      if (input.dryRun) {
        if (input.report) {
          const dryOutcome: RefreshOutcome = { ...outcome, dryRun: true };
          ctx.objectSendClient<KgRepoDefinition>({ name: "KgRepo" }, deps.kgSourceRepo).recordDryRunOutcome({ report: input.report, outcome: dryOutcome });
          await ctx.run("dry-run-report", () => postDryRunReport(deps.rail, input.report!, dryOutcome));
        }
      } else if (!opts.skipOutcome) {
        await notifyOutcome("failure", outcome, { failureCode: conclusion, ...(opts.timedOut ? { timedOut: true } : {}) });
      }
      return outcome;
    }

    // The run is registered with `explicitCancellation`: Restate never throws at a pending await, so a
    // cancel is seen only where this arm is raced. Called fresh for each race, because the SDK hands out a
    // new promise after one resolves. After the commit point nothing races it.
    const cancelArm = (): restate.RestatePromise<never> =>
      (ctx as unknown as restate.internal.ContextInternal).cancellation().map((): never => {
        throw new restate.TerminalError("Cancelled", { errorCode: 409 });
      });
    // Throws the 409 when a Restate cancel has already arrived; otherwise continues after a 1 ms timer.
    const checkCancelled = async (): Promise<void> => {
      await restate.RestatePromise.race([cancelArm(), ctx.sleep(1)]);
    };

    // State the cancel cleanup reads; set as the run advances, so a cancel before dispatch makes no stop call.
    let dispatched: KgDispatchResult | undefined;
    let runId: number | undefined;
    let totalDeadlineAt = 0;
    // Resumed runs skip envelope creation and use the held package identity.
    let stardogTarget: StardogTarget | undefined = resume?.hold.stardogTarget;
    let lockLost = false; // KgRepo.hold refused: the outer 409 catch must not read it as a Restate cancel
    // The snapshot PR a cancel must close: set at the decision gate, cleared once the merge starts.
    let heldPr: { number: number; branch: string | undefined } | undefined;
    // Set when the runner's report arrives: the machine is finished and may already belong to another run.
    let reported = false;
    // The served runner (AII-2532): the mark is journaled in the dispatch result, so a run whose
    // dispatch predates it keeps the callback path. These hold what the one end must release.
    let serve = false;
    let servedCall: restate.InvocationPromise<unknown> | undefined;
    let servedCallEnded = false;
    let servedDeploymentId: string | undefined;
    let servedEnding = false;
    let servedEnded = false;
    let recordReconcile: (n: number | string, found: { runId: number; logsUrl?: string }) => Promise<void> = async () => {};

    // Stops a Fly machine or local container. The run's result is already decided, so a
    // failed stop is logged and never changes the outcome.
    async function stopMachine(reason: string): Promise<void> {
      if (!dispatched || dispatched.executionMode === GHA_EXECUTION_MODE) return;
      const { jobId: machineJobId, executionMode, machineId } = dispatched;
      if (!machineJobId) {
        ctx.console.warn(`[KgRefresh] no machine id to stop after ${reason} for dispatch ${dispatchId}`);
        return;
      }
      // A kept Fly machine is stopped, not destroyed: the next refresh reuses it.
      const keep = (machineId ?? null) !== null;
      try {
        const stopped = await ctx.run("stop-machine-run", () => deps.stopMachineRun(executionMode, machineJobId, keep), { maxRetryAttempts: 3 });
        ctx.console.log(`[KgRefresh] stop after ${reason}: dispatch ${dispatchId} backend ${executionMode} stopped=${stopped}`);
      } catch (err) {
        if (restate.internal.isSuspendedError(err)) throw err;
        if (!(err instanceof restate.TerminalError)) throw err;
        ctx.console.error(`[KgRefresh] stop after ${reason} failed: dispatch ${dispatchId} backend ${executionMode}: ${err.message}`);
      }
    }

    /**
     * The one end of a served runner (AII-2532). It runs on every exit that had a runner, and only
     * once: the stop is the kept machine's stop, and the deployment is removed after it. A reported
     * refresh is never stopped a second time, because by then the machine may belong to the next run.
     * A stop failure is logged and never escapes, so the release still runs.
     */
    async function endServed(): Promise<void> {
      if (servedEnding || servedEnded) return;
      servedEnding = true;
      try {
        await endServedRunner(ctx, {
          ...(servedCall ? { call: servedCall } : {}),
          callEnded: servedCallEnded,
          stop: () => stopMachine("served"),
          removeDeployment: deps.removeRunnerDeployment!,
          ...(servedDeploymentId !== undefined ? { deploymentId: servedDeploymentId } : {}),
          label: "kg-refresh",
        });
      } catch (err) {
        if (restate.internal.isSuspendedError(err)) throw err;
        ctx.console.error(`[KgRefresh] ending the served runner failed for ${triggerId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      servedEnded = true;
    }

    /**
     * The one close of a held snapshot PR, best effort: the step is capped, a failure is logged and
     * swallowed, and `heldPr` is cleared so no later path closes it again. The closing comment is posted
     * once inside the step, and a close GitHub refuses (already merged or closed) does not fail it.
     */
    async function closeHeldPr(gate: string): Promise<void> {
      if (resume && input.baseMode) ctx.set("holdConsumed", true);
      if (!heldPr) return;
      const { number, branch } = heldPr;
      heldPr = undefined;
      // A resumed run that starts the close has consumed the hold: a kill must not reopen it for an Accept on a closed PR.
      if (resume) ctx.set("holdConsumed", true);
      const { owner, repo: repoName } = sourceSlug();
      try {
        await ctx.run("close-snapshot-pr", () => closeSnapshotPr(deps.rail, owner, repoName, number, gate, branch), { maxRetryAttempts: 3 });
      } catch (err) {
        if (restate.internal.isSuspendedError(err)) throw err;
        // `run` is registered with `explicitCancellation`, so no step is interrupted by a Restate cancel: a failure here is a close failure.
        ctx.console.error(`[KgRefresh] closing snapshot PR #${number} failed for ${triggerId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    /**
     * The one cancel cleanup, shared by the `cancel` signal and a Restate cancel of this invocation:
     * stop the runner, close any held snapshot PR, close the row, finish. Each step is best effort
     * when `bestEffort` is set (a Restate cancel must still reach the release), and a signal cancel
     * additionally waits for the GitHub run to terminate.
     */
    async function cleanupCancelled(mode: "signal" | "restate", gate = "operator_cancelled"): Promise<RefreshOutcome> {
      const bestEffort = mode === "restate";
      const attempt = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
        if (!bestEffort) {
          await fn();
          return;
        }
        try {
          await fn();
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          ctx.console.error(`[KgRefresh] cancel cleanup step ${name} failed for ${triggerId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      };
      ctx.set("step", "cancelling");
      // A finished run's machine may already belong to another run; only a run still working is stopped.
      if (dispatched && !reported) {
        const isGha = dispatched.executionMode === GHA_EXECUTION_MODE;
        if (serve) {
          // The served end cancels the open call, stops the machine and removes the deployment.
          await attempt("end-served", () => endServed());
        } else {
          if (runId !== undefined) {
            await attempt("cancel-run", () => ctx.run("cancel-run", () => deps.cancelWorkflowRun(runId!)));
          }
          await attempt("stop-machine", () => stopMachine("cancel"));
        }
        if (isGha && !serve && !bestEffort) {
          let watchIndex = 0;
          let reconcileIndex = 0;
          const cancelAt = await ctx.date.now();
          // With no run id the wait is bounded by the bootstrap window rather than the total deadline.
          const noRunDeadlineAt = Math.min(totalDeadlineAt, cancelAt + bootstrapDeadlineMs);
          for (;;) {
            if (runId === undefined) {
              const n = reconcileIndex++;
              const found = await readBoundedOwnedRun(ctx, `reconcile-cancel-${n}`, () => deps.findRunByTitle(`KG-REFRESH · ${triggerId}`), null);
              if (found) {
                await recordReconcile(`cancel-${n}`, found);
                runId = found.runId;
                ctx.set("runId", runId);
                const foundId = runId;
                await ctx.run("cancel-run-found", () => deps.cancelWorkflowRun(foundId));
                continue;
              }
            } else {
              const status = await readBoundedOwnedRun(ctx, `watch-cancel-${watchIndex++}`, () => deps.getWorkflowRunStatus(runId!), NO_EVIDENCE);
              if (status.status === "completed") break;
            }
            const now = await ctx.date.now();
            if (now >= (runId === undefined ? noRunDeadlineAt : totalDeadlineAt)) break;
            await ctx.sleep(watchIntervalMs);
          }
        }
      }
      await closeHeldPr(gate);
      ctx.set("step", "failed");
      const at = await ctx.date.now();
      let cancelled = buildFailureOutcome(at, "cancelled by operator");
      await attempt("failure-path", async () => {
        cancelled = await failurePath(cancelled, "operator_cancelled", { skipOutcome: true });
      });
      return finish(cancelled);
    }

    // Every escape from here on — a non-gate error surfacing after a bounded ctx.run
    // exhausts its retries (dispatch, a rail gate's own ctx.run rethrow), or any other
    // unexpected throw — still owes KgRepo a release. A path that has already reasoned
    // about its own failure (dispatch rejection, a timeout, a gate revert, a cancel, a
    // merge/delete-branch failure) returns through `finish` normally and never reaches
    // this catch.
    try {
      // A decision on a held snapshot: no dispatch and no runner wait. `resumeFromHold` and the `mergeAndRunGates`
      // it ends in are function declarations below, hoisted to the top of this block.
      if (resume) return await resumeFromHold(resume);

      const record = await ctx.run("resolve", () => ({ ...deps.resolveDispatchRecord(dispatchId), trigger: kgRefreshTrigger(input) }));
      await ctx.run("reserve", () => deps.recordDispatchRow(record));
      const { executionMode } = record;

      const ttlSeconds = Math.ceil(totalDeadlineMs / 1000);
      const issueIdentifier = `KG-REFRESH · ${triggerId}`;
      // Journaled once: every retry of the dispatch step sends this same envelope.
      const envelope = await ctx.run("envelope", () => deps.buildEnvelope(input, issueIdentifier, record));
      if (input.baseMode && envelope.kgStardogDb && envelope.kgGraphName) {
        stardogTarget = kgHoldSchema.shape.stardogTarget.parse({ db: envelope.kgStardogDb, graphName: envelope.kgGraphName });
      }
      // A live base-mode run with no baseline cannot tell an empty database from a full one, so the
      // orchestrator counts what the target already serves and sends the number in the envelope
      // (AII-2639). The runner cannot reach Stardog. A dry run publishes nothing, a run with a
      // baseline compares against it, and a resume returned above: none of them count.
      // Journaled once, so a dispatch retry or a replay sends the same number and never counts again.
      let dispatchEnvelope = envelope;
      if (input.baseMode && !input.dryRun && !input.baseline) {
        const servedTriples = await ctx.run("served-triples", async () => {
          if (!deps.stardog) throw new restate.TerminalError("Stardog client is not configured");
          if (!stardogTarget) throw new restate.TerminalError("Base refresh has no Stardog target");
          try {
            const { graphs } = await deps.stardog.countTriplesPerGraph(stardogTarget);
            // Stardog's own graphs start with `tag:stardog:`; everything else is ours.
            return graphs.filter((g) => !g.graph.startsWith("tag:stardog:")).reduce((sum, g) => sum + g.triples, 0);
          } catch (err) {
            throw stardogStepError(err);
          }
        }, { ...stardogWaitOptions(deps.stardogPollMs ?? 30_000), maxRetryAttempts: 3 });
        dispatchEnvelope = { ...envelope, kgServedTriples: servedTriples };
      }

      // Tokens are minted inside the journaled step and never leave it: the step result
      // carries no secret, so none reaches the Restate journal. Minted at most once per
      // process (the token rows are keyed by dispatch id + audience, so a second mint would collide).
      let minted: ReturnType<typeof deps.mintRunTokens> | undefined;
      ctx.set("step", "dispatch");
      // A journaled call outside the dispatch step: a replay reuses this size, and the step's retries share it.
      const profile = await ctx.objectClient(FlyMachineProfile, "kg-refresh").get();
      if (!profile) throw new restate.TerminalError("no FlyMachineProfile default exists for kg-refresh", { errorCode: 500 });
      const machine = profile.config;
      // Journaled like the Fly read: a replay after a later `set` keeps this run's timeout. Only a GitHub Actions run needs it.
      let jobTimeoutMinutes: number | null = null;
      if (executionMode === GHA_EXECUTION_MODE) {
        const ghaProfile = await ctx.objectClient(GhaRunProfile, "kg-refresh").get();
        if (!ghaProfile) throw new restate.TerminalError("no GhaRunProfile default exists for kg-refresh", { errorCode: 500 });
        jobTimeoutMinutes = ghaProfile.config.jobTimeoutMinutes;
      }
      // The resume path that raises this is AII-1032's; the claim, the step names and `attach` carry it.
      const attempt = 1;
      // A journaled call: a replay reuses the claim. The Fly write stays in the dispatch step, which holds the run's tokens.
      // Only a Fly run holds the kept machine.
      let claim: { machineId: string | null } = { machineId: null };
      if (executionMode === "fly-machines") {
        const flyApp = deps.resolveFlyApp ? await ctx.run("fly-app", () => deps.resolveFlyApp!()) : null;
        claim = await ctx.objectClient(FlyMachineProfile, "kg-refresh").claim({ dispatchId, attempt, ...(flyApp ? { app: flyApp } : {}) });
      }
      // Armed before the dispatch creates the machine, so `/api/token` never sees a row with no nonce.
      if (executionMode !== GHA_EXECUTION_MODE) await ctx.run(`nonce-${attempt}`, () => deps.armMachineNonce(dispatchId, attempt));
      // A cancel during `reserve` and the steps before it still makes no dispatch.
      await checkCancelled();
      const dispatchResult = await ctx.run(
        `dispatch-${attempt}`,
        async (): Promise<KgDispatchResult> => {
          // A lookup error throws and retries the step; only a definitive "no run" may reach the dispatch.
          // Reconcile first: a retry after a committed-but-unacknowledged dispatch must adopt that run.
          const existing = await deps.findRunByTitle(issueIdentifier);
          if (existing) {
            return {
              outcome: "accepted", runId: existing.runId, jobId: String(existing.runId), executionMode: GHA_EXECUTION_MODE,
              ...(existing.logsUrl ? { runUrl: existing.logsUrl } : {}),
            };
          }
          minted ??= deps.mintRunTokens({ dispatchId, ttlSeconds }, record);
          const machineNonce = executionMode === GHA_EXECUTION_MODE ? null : deps.deriveMachineNonce(dispatchId, attempt);
          const result = await deps.dispatch({
            envelope: dispatchEnvelope, tokens: minted, dispatchId, machine, jobTimeoutMinutes, machineId: claim.machineId, executionMode, machineNonce,
            ...(deps.serve !== undefined && { serve: deps.serve }),
          });
          return {
            outcome: result.outcome, runId: result.runId, runUrl: result.runUrl,
            ...(result.reason !== undefined && { reason: result.reason }),
            jobId: result.jobId, executionMode: result.executionMode,
            machineId: result.machineId ?? null, created: result.created === true,
            ...(result.app !== undefined && { app: result.app }),
            ...(result.replaced !== undefined && { replaced: result.replaced }),
            // The sender's guest is what the job row needs for compute cost (AII-2546): a dispatch
            // journaled before this deploy has none, and the recorder keeps the row as it was.
            ...(result.machineSize !== undefined && { machineSize: result.machineSize }),
            // The sender's serve mark is the one the journal keeps (AII-2532): a run whose
            // dispatch was journaled before this deploy has none and keeps the callback path.
            ...(result.serve === true && { serve: true as const }),
          };
        },
        // Spaced so the retries can outlast a Fly replace window (AII-1192): 3 s, then 6 s.
        {
          maxRetryAttempts: 3,
          initialRetryInterval: deps.dispatchRetryInitialIntervalMs !== undefined
            ? { milliseconds: deps.dispatchRetryInitialIntervalMs }
            : DISPATCH_RETRY_INITIAL_INTERVAL,
          retryIntervalFactor: 2,
        },
      );

      dispatched = dispatchResult;
      // The journaled mark decides the path: a dispatch recorded before this deploy has none.
      serve = dispatchResult.serve === true;

      // One-way and idempotent in the object; a replay after a crash here sends it again.
      // A reuse that carries the app also sends it, so a machine recorded without an app gets one.
      if (dispatchResult.machineId && (dispatchResult.created || dispatchResult.app !== undefined)) {
        ctx.objectSendClient(FlyMachineProfile, "kg-refresh").attach({ dispatchId, machineId: dispatchResult.machineId, attempt,
          ...(dispatchResult.app !== undefined && { app: dispatchResult.app }),
          ...(dispatchResult.replaced !== undefined && { replaces: dispatchResult.replaced }) });
      }

      await ctx.run(`record-dispatch-${attempt}`, () => deps.recordDispatchDetails(dispatchId, {
        ...(dispatchResult.jobId && dispatchResult.executionMode !== GHA_EXECUTION_MODE ? { machineId: dispatchResult.jobId } : {}),
        ...(dispatchResult.runUrl ? { logsUrl: dispatchResult.runUrl } : {}),
        ...(dispatchResult.runId !== undefined ? { workflowRunId: dispatchResult.runId } : {}),
        ...(dispatchResult.machineSize ? { machineSize: dispatchResult.machineSize } : {}),
      }));

      if (dispatchResult.runId !== undefined) ctx.set("runId", dispatchResult.runId);
      runId = dispatchResult.runId;

      if (dispatchResult.outcome === "rejected") {
        ctx.set("step", "failed");
        const at = await ctx.date.now();
        const outcome = await failurePath(buildFailureOutcome(at, dispatchResult.reason ? `dispatch was rejected: ${dispatchResult.reason}` : "dispatch was rejected"), "dispatch_rejected");
        return finish(outcome);
      }

      // "unknown" (dispatch's own ack was lost) falls through to the same path as "accepted":
      // the GHA branch below reconciles the real runId via findRunByTitle, and fly-machines
      // has no such backend to reconcile against, so it simply proceeds without one.
      const isGha = dispatchResult.executionMode === GHA_EXECUTION_MODE;
      const dispatchedAt = await ctx.date.now();
      const bootstrapDeadlineAt = dispatchedAt + bootstrapDeadlineMs;
      totalDeadlineAt = dispatchedAt + totalDeadlineMs;

      /** Projects a run the reconcile found onto the row, in its own step; the read itself writes nothing. */
      recordReconcile = async (n, found) => {
        await ctx.run(`record-reconcile-${n}`, () => deps.recordDispatchDetails(dispatchId, {
          workflowRunId: found.runId,
          ...(found.logsUrl ? { logsUrl: found.logsUrl } : {}),
        }));
      };

      async function waitForOutcome(): Promise<WaitOutcome> {
        let startedSeen = false;
        let watchIndex = 0;
        let reconcileIndex = 0;
        let lastConclusion: string | null = null;
        let lastExit: MachineExit | null = null;
        const machineJobId = !isGha ? dispatchResult.jobId : null;
        // A re-call after a `started` status read must not read again at once: that read just ran.
        let skipNextRead = false;

        const readStatus = async (): Promise<OwnedRunStatus> => {
          if (skipNextRead) {
            skipNextRead = false;
            return "started";
          }
          if (runId === undefined) {
            const n = reconcileIndex++;
            const found = await readBoundedOwnedRun(ctx, `reconcile-${n}`, () => deps.findRunByTitle(issueIdentifier), null);
            if (found) {
              await recordReconcile(n, found);
              runId = found.runId;
              ctx.set("runId", runId);
            }
            return "unknown";
          }
          const status = await readBoundedOwnedRun(ctx, `watch-${watchIndex++}`, () => deps.getWorkflowRunStatus(runId!), NO_EVIDENCE);
          if (status.status === "completed") {
            lastConclusion = status.conclusion;
            return "ended";
          }
          // Started evidence the orchestrator owns (ADR 034): the run left the queue. `queued` does not count.
          return status.status === "in_progress" ? "started" : "unknown";
        };

        // Fly machine or local container with a known id: one bounded status read per tick.
        const readMachineStatus = async (): Promise<OwnedRunStatus> => {
          if (skipNextRead) {
            skipNextRead = false;
            return "started";
          }
          const read = await readBoundedOwnedRun(ctx, `watch-${watchIndex++}`, () => deps.readMachineRun(dispatchResult.executionMode, machineJobId!), NO_MACHINE_EVIDENCE);
          if (read.exit) lastExit = read.exit;
          return read.state;
        };

        for (;;) {
          const event = await awaitOwnedRun(ctx, {
            signals: ["report", "cancel", "progress"],
            resultSignal: "report",
            startedSignal: "progress",
            bootstrapDeadlineAt,
            totalDeadlineAt,
            tickMs: watchIntervalMs,
            startedSeen,
            cancelArm,
            ...(isGha ? { readStatus } : machineJobId ? { readStatus: readMachineStatus } : {}),
          });

          if (event.kind === "bootstrap_timeout" || event.kind === "total_timeout") return { kind: event.kind };
          if (event.kind === "signal") {
            if (event.name === "report") return { kind: "report", value: event.value as KgRefreshReportBody };
            if (event.name === "cancel") return { kind: "cancel", reason: event.value as string };
            startedSeen = true; // "progress"
            continue;
          }
          if (event.kind === "status" && event.status === "started") {
            startedSeen = true;
            skipNextRead = true;
            continue;
          }
          const reportNow = await ctx.promise<KgRefreshReportBody>("report").peek();
          if (reportNow !== undefined) return { kind: "report", value: reportNow };
          return { kind: "dispatch_lost", conclusion: lastConclusion, exit: lastExit };
        }
      }

      async function commitPoint(afterCancelCheck?: () => void): Promise<RefreshOutcome | undefined> {
        // The commit point (AII-1296): merge or import is the point of no return. A Restate
        // cancel that arrived earlier (during the accept note, say) stops the run here.
        await checkCancelled();
        afterCancelCheck?.();
        // The first of this write and an operator cancel wins; the loser sees the other's value.
        try {
          await ctx.promise<string>("cancel").resolve(KG_REFRESH_COMMITTED);
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          if (!(err instanceof restate.TerminalError && err.code === 409)) throw err; // "promise was already completed"
        }
        const cancelValue = await ctx.promise<string>("cancel").get();
        if (cancelValue !== KG_REFRESH_COMMITTED) {
          return cleanupCancelled("signal", cancelValue === KG_REFRESH_SUPERSEDED_REASON ? KG_REFRESH_SUPERSEDED_REASON : undefined);
        }
        // Durable commit point: requestCancel reads this key to answer past-merge.
        ctx.set("committed", true);
      }

      /** The merge, branch delete and four rail gates for a snapshot PR the run may land: the success path and the accepted decision both end here. */
      async function mergeAndRunGates(report: KgRefreshReportBody): Promise<RefreshOutcome> {
        // Success: a fresh snapshot landed. Merge it, then run the four rail gates one at a time.
        // mergeSnapshotPr resolves "blocked"/"conflict" rather than throwing (the same contract
        // src/kg-refresh.ts's pre-migration caller checks explicitly) — a merge conflict or an
        // already-closed PR must fail the run, not be treated as a silent success, and must not
        // retry forever. Neither step has staged or swapped anything yet, so `revertRail` does
        // not apply to either failure.
        const cancelled = await commitPoint(() => {
          // On a clean, not-resumed run, Restate cancellation leaves the snapshot PR open.
          // A resumed accept already owns heldPr and still closes it on cancellation.
          // Assign before the promise write so an operator signal still owns cleanup.
          heldPr = report.snapshotPr !== undefined ? { number: report.snapshotPr, branch: report.snapshotBranch } : undefined;
        });
        if (cancelled) return cancelled;
        heldPr = undefined; // merging: a cancel past here must not close the PR
        ctx.set("step", "merge");
        const { owner, repo: repoName } = sourceSlug();
        try {
          const mergeResult = await ctx.run(
            "merge",
            () => mergeSnapshotPr(deps.rail, owner, repoName, report.snapshotPr!, report.snapshotCommit!),
            { maxRetryAttempts: 3 },
          );
          if (mergeResult !== "merged") {
            throw new Error(`merging snapshot PR #${report.snapshotPr} returned '${mergeResult}'`);
          }
          ctx.set("step", "delete-branch");
          await ctx.run(
            "delete-branch",
            () => deleteSnapshotBranch(deps.rail, owner, repoName, report.snapshotBranch ?? ""),
            { maxRetryAttempts: 3 },
          );
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          // `run` is registered with `explicitCancellation`, and nothing races a cancel after the commit point: a failure here is a merge failure.
          ctx.set("step", "failed");
          const at = await ctx.date.now();
          const detail = err instanceof Error ? err.message : String(err);
          const outcome = await failurePath(buildFailureOutcome(at, detail), "merge_failed");
          return finish(outcome);
        }

        let railCtx: RailContext = {};
        let gateFailure: { gate: RefreshGate; detail: string } | null = null;
        let failedGate: string | null = null;
        const gates: Array<[string, (rail: KgRailDeps, input: RailContext) => Promise<RailContext>]> = [
          ["fetch", fetchGate],
          ["stage", stageGate],
          ["swap", swapGate],
          ["verify", verifyGate],
        ];
        for (const [name, gate] of gates) {
          ctx.set("step", name);
          const result = await runGate(ctx, name, gate, railCtx);
          if (!result.ok) {
            gateFailure = { gate: result.gate, detail: result.detail };
            failedGate = name;
            if (result.stampBefore !== undefined) railCtx = { ...railCtx, stampBefore: result.stampBefore };
            if (result.namespace !== undefined) railCtx = { ...railCtx, namespace: result.namespace };
            break;
          }
          railCtx = result.railCtx;

          // fetchGate's documented short-circuit (kg-refresh-rail.ts:164-196): the just-fetched
          // source's snapshot/-touching commit already matches the persisted SHA, so there is
          // nothing to stage/swap/verify. Feeding a `sourceDir`-less context into
          // `stageGate` would throw and trigger a spurious revert of a healthy overlay.
          if (name === "fetch" && railCtx.gate === "ingest-needed") {
            ctx.set("step", "no-new-data");
            const at = await ctx.date.now();
            const outcome: RefreshOutcome = {
              ok: true, at,
              detail: railCtx.detail ?? "Graph is current — a new ingest is required to refresh",
              stampBefore: railCtx.stampBefore ?? null, stampAfter: railCtx.stampBefore ?? null,
            };
            await ctx.run("close-row", () => deps.closeJobLog(jobId, "completed", "passed"));
            await notifyOutcome("no-new-data", outcome, { failureCode: "ingest-needed" });
            return finish(outcome);
          }

          if (name === "stage") {
            await ctx.run("stage-committed", () => deps.afterStageCommitted?.());
          }
        }

        if (gateFailure && (failedGate === "fetch" || failedGate === "stage")) {
          // Nothing was swapped: only staging/ needs removing. Reverting here would move the
          // healthy current/ aside and put an older overlay into service.
          ctx.set("step", "discard-staging");
          await ctx.run("discard-staging", () => discardStaging(deps.rail));
          ctx.set("step", "failed");
          const at = await ctx.date.now();
          const stampBefore = railCtx.stampBefore ?? null;
          const outcome = await failurePath(
            { ok: false, at, gate: gateFailure.gate, detail: gateFailure.detail, stampBefore, stampAfter: stampBefore },
            gateFailure.gate,
          );
          return finish(outcome);
        }

        if (gateFailure) {
          ctx.set("step", "revert");
          const revertOutcome = await ctx.run("revert", () => revertRail(deps.rail, {
            namespace: railCtx.namespace ?? null,
            gate: gateFailure!.gate,
            detail: gateFailure!.detail,
            stampBefore: railCtx.stampBefore ?? null,
            stagedAt: railCtx.stagedAt ?? null,
          }));
          ctx.set("step", "failed");
          const outcome = await failurePath(revertOutcome, gateFailure.gate);
          return finish(outcome);
        }

        ctx.set("step", "persist");
        const at = await ctx.date.now();
        const successOutcome: RefreshOutcome = {
          ok: true, at,
          detail: `refreshed: ${railCtx.stampBefore ?? "baked"} -> ${railCtx.stampAfter}`,
          stampBefore: railCtx.stampBefore ?? null, stampAfter: railCtx.stampAfter ?? null,
        };
        if (stepTable.length > 0) successOutcome.steps = stepTable;
        if (reportedSources.length > 0) successOutcome.sources = reportedSources;
        if (reportedWarnings.length > 0) successOutcome.warnings = reportedWarnings;
        if (heldGate) successOutcome.held = true;
        await ctx.run("persist", () => deps.persistLastRefresh({ ...successOutcome, dispatchId }));
        ctx.set("step", "close-row");
        const successConclusion = reportedWarnings.length > 0 || reportedGuardVerdict === "warnings" ? "warnings" : "passed";
        await ctx.run("close-row", () => deps.closeJobLog(jobId, "completed", successConclusion));
        ctx.set("step", "outcome");
        await notifyOutcome("success", successOutcome);
        return finish(successOutcome);
      }

      async function importToStardog(report: KgRefreshReportBody): Promise<RefreshOutcome> {
        const cancelled = await commitPoint();
        if (cancelled) return cancelled;
        if (resume) ctx.set("holdConsumed", true);
        let importStartedSuccessfully = false;
        try {
          ctx.set("step", "stardog-ready");
          await ctx.run("stardog-ready", async () => {
            if (!deps.stardog) throw new restate.TerminalError("Stardog client is not configured");
            try {
              await deps.stardog.ready(stardogTarget);
            } catch (err) {
              throw stardogStepError(err);
            }
          }, stardogWaitOptions(deps.stardogPollMs ?? 30_000, deps.stardogReadyBudgetMs ?? STARDOG_READY_BUDGET_MS));
          ctx.set("step", "stardog-import");
          const imported = await ctx.run("stardog-import", async () => {
            if (!deps.stardog) throw new Error("Stardog client is not configured");
            if (!stardogTarget) throw new Error("Package has no frozen Stardog target; start a new refresh");
            const dir = join(deps.dataRoot ?? deps.rail.dataRoot, "stardog", dispatchId);
            const kit = parseYaml(await readFile(join(dir, "kit.yaml"), "utf8"));
            const metadata = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
            if (!Array.isArray(kit?.data) || !kit.data.every((entry: unknown) => {
              if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
              const file = (entry as { file?: unknown }).file;
              return typeof file === "string" && /^(ontology\.ttl|data\/[A-Za-z0-9._-]+\.nt)$/.test(file) && !file.includes("..");
            })) {
              throw new Error("kit.yaml has an invalid data list");
            }
            const expectedTriples = metadata.expectedTriples;
            if (!Number.isSafeInteger(expectedTriples) || expectedTriples < 0) throw new Error("package.json has invalid expectedTriples");
            if (!report.partCounts) throw new Error("report has no partCounts");
            const files = ["kit.yaml", ...kit.data.map((entry: { file: string }) => entry.file)];
            for (const file of files) if (!(await stat(join(dir, file))).isFile()) throw new Error(`package file is missing: ${file}`);
            const { kitId, publishId } = await deps.stardog.startImport(dir, files, stardogTarget);
            return { kitId, publishId, expectedTriples, target: stardogTarget };
          }, { maxRetryAttempts: 1 });
          // Set outside the journaled callback so replay restores the same failure detail.
          importStartedSuccessfully = true;
          ctx.console.log(`stardog import started ${imported.kitId}`);
          const importStarted = await ctx.date.now();
          ctx.set("step", "stardog-wait");
          const event = await ctx.run("stardog-wait", async () => {
            try {
              const result = await deps.stardog!.readEvents(imported.kitId, imported.publishId, { maxMs: 4 * 60 * 1000 });
              if (result === null) throw new Error("Stardog import has no end event yet");
              return result;
            } catch (err) {
              throw stardogStepError(err);
            }
          }, stardogWaitOptions(deps.stardogPollMs ?? 30_000, deps.stardogWaitBudgetMs));
          if (event !== "done") throw new Error(event.failed);
          ctx.console.log(`stardog import done in ${((await ctx.date.now()) - importStarted) / 1000} s`);
          ctx.set("step", "stardog-verify");
          const count = await ctx.run("stardog-verify", async () => {
            try {
              const actual = await deps.stardog!.countTriples(imported.target);
              if (actual !== imported.expectedTriples) throw new Error(`Stardog triples ${actual} (expected ${imported.expectedTriples})`);
              return actual;
            } catch (err) {
              throw stardogStepError(err);
            }
          }, { maxRetryAttempts: 3 });
          ctx.console.log(`stardog triples ${count} (expected ${imported.expectedTriples})`);
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          ctx.set("step", "failed");
          const message = err instanceof Error ? err.message : String(err);
          const detail = importStartedSuccessfully ? `${message}. Stardog has no good graph until a new import passes.` : message;
          return finish(await failurePath(buildFailureOutcome(await ctx.date.now(), detail), "stardog-import-failed"));
        }
        ctx.set("step", "baseline");
        await ctx.objectClient<KgRepoDefinition>({ name: "KgRepo" }, deps.kgSourceRepo).recordBaseline({ parts: report.partCounts!, at: await ctx.date.now(), triggerId }, restate.rpc.opts({ name: "baseline" }));
        ctx.set("step", "read-served-stamp");
        // Best effort: the import is good, so a failed read must neither fail nor retry the run.
        const stampAfter = await ctx.run("read-served-stamp", async () => {
          try {
            return (await deps.readServedStamp?.()) ?? null;
          } catch {
            return null;
          }
        });
        const outcome: RefreshOutcome = {
          ok: true, at: await ctx.date.now(), detail: "Stardog import verified",
          stampBefore: null, stampAfter,
          ...(stepTable.length ? { steps: stepTable } : {}),
          ...(reportedSources.length ? { sources: reportedSources } : {}),
          ...(reportedWarnings.length ? { warnings: reportedWarnings } : {}),
          ...(heldGate ? { held: true } : {}),
        };
        await ctx.run("persist", () => deps.persistLastRefresh({ ...outcome, dispatchId }));
        await ctx.run("close-row", () => deps.closeJobLog(jobId, "completed", reportedWarnings.length || reportedGuardVerdict === "warnings" ? "warnings" : "passed"));
        await notifyOutcome("success", outcome);
        return finish(outcome);
      }

      /** The decision on a held snapshot, run as its own `KgRefresh` run: the commit point, `past-merge`, and `status` are the ordinary ones. */
      async function resumeFromHold(resumed: KgRefreshResume): Promise<RefreshOutcome> {
        const { hold, action, actor } = resumed;
        const held = hold.report;
        const heldPrNumber = held.snapshotPr!;
        // The runner finished at the gate and its machine was released there: nothing is left to stop.
        reported = true;
        reportedSources = held.sources ?? [];
        ctx.set("sources", reportedSources);
        reportedWarnings = held.warnings ?? [];
        reportedGuardVerdict = held.guardVerdict;
        stepTable = hold.steps;
        heldPr = !input.baseMode && held.snapshotPr !== undefined ? { number: heldPrNumber, branch: held.snapshotBranch } : undefined;
        heldGate = true;
        ctx.set("step", "resume");
        // Take the row back first (AII-1493): the row reads `awaiting_decision` only while a hold is open and undecided.
        await ctx.run("reopen-row", () => deps.reopenHeldJob(jobId));

        if (action === "accept" && held.acceptBlocked === true) {
          // Defence in depth: `KgRepo.decide` already refuses this. Treat it as a cancel.
          ctx.console.error(`[KgRefresh] accept refused, snapshot is accept-blocked: dispatch ${dispatchId} snapshot PR #${heldPrNumber}`);
          return cleanupCancelled("signal");
        }
        if (action === "accept" && input.baseMode) return importToStardog(held);
        if (action === "accept") {
          ctx.console.log(`[KgRefresh] decided accept by ${actor ?? "unknown"}: dispatch ${dispatchId} snapshot PR #${heldPrNumber}`);
          // The note is best effort: the merge is what matters. The step is never interrupted by a Restate
          // cancel; the commit point sees a cancel that arrives during it.
          const { owner, repo: repoName } = sourceSlug();
          try {
            await ctx.run("baseline-accept-note", () => postBaselineAcceptNote(deps.rail, owner, repoName, heldPrNumber, actor ?? "unknown"), { maxRetryAttempts: 3 });
          } catch (err) {
            if (restate.internal.isSuspendedError(err)) throw err;
            ctx.console.error(`[KgRefresh] baseline accept note failed for PR #${heldPrNumber}: ${err instanceof Error ? err.message : String(err)}`);
          }
          return await mergeAndRunGates(held);
        }
        if (action === "cancel") {
          ctx.console.log(`[KgRefresh] decided cancel${actor ? ` by ${actor}` : ""}: dispatch ${dispatchId} snapshot PR #${heldPrNumber}`);
          // Only the gate close names the schedule; the run's failure classification stays operator_cancelled.
          return cleanupCancelled("signal", resumed.reason === KG_REFRESH_SUPERSEDED_REASON ? KG_REFRESH_SUPERSEDED_REASON : undefined);
        }

        ctx.console.log(`[KgRefresh] decision timeout: dispatch ${dispatchId} snapshot PR #${heldPrNumber}`);
        ctx.set("step", "closing");
        await closeHeldPr("decision_timeout");
        ctx.set("step", "failed");
        const at = await ctx.date.now();
        const outcome = await failurePath(buildFailureOutcome(at, "no decision within the decision timeout"), "decision_timeout");
        return finish(outcome);
      }

      /**
       * The served path (AII-2532): the runner is a Restate service this workflow calls, so its
       * steps are journaled as they happen and its death is seen at once. Every exit ends through
       * `endServed`; a usable answer is converted and taken in exactly as the callback does.
       */
      async function runServed(
        result: KgDispatchResult,
      ): Promise<{ kind: "report"; value: KgRefreshReportBody } | { kind: "finished"; outcome: RefreshOutcome }> {
        // A marked run without these is a composition fault, not a reason to fall back to polling.
        const runnerRegistration = deps.runnerRegistration;
        const removeRunnerDeployment = deps.removeRunnerDeployment;
        const kgRefreshReportFrom = deps.kgRefreshReportFrom;
        const markStarted = deps.markStarted;
        if (!runnerRegistration || !removeRunnerDeployment || !kgRefreshReportFrom || !markStarted) {
          throw new restate.TerminalError("served kg-refresh run requires the served dependencies");
        }
        const executionMode = result.executionMode;
        const machineJobId = result.jobId;
        const dispatchedAt = await ctx.date.now();
        const bootstrapDeadlineAt = dispatchedAt + bootstrapDeadlineMs;
        totalDeadlineAt = dispatchedAt + totalDeadlineMs;

        async function finishFailure(code: string, detail: string, timedOut = false): Promise<{ kind: "finished"; outcome: RefreshOutcome }> {
          ctx.set("step", "failed");
          const at = await ctx.date.now();
          const outcome = await failurePath(buildFailureOutcome(at, detail), code, timedOut ? { timedOut: true } : {});
          return { kind: "finished", outcome: await finish(outcome) };
        }

        /**
         * A served exit with no usable result: one terminal machine read, the stop, then
         * `dispatch_lost`. The text keeps the machine's exit (including an OOM); with no exit it is
         * the failed call's message, or the helper's no-exit text.
         */
        async function lost(callMessage?: string): Promise<{ kind: "finished"; outcome: RefreshOutcome }> {
          const read = machineJobId
            ? await readBoundedOwnedRun(ctx, "read-terminal-machine", () => deps.readMachineRun(executionMode, machineJobId), NO_MACHINE_EVIDENCE)
            : NO_MACHINE_EVIDENCE;
          await endServed();
          const detail = read.exit ? describeMachineExit(read.exit) : (callMessage ?? describeMachineExit(null));
          return finishFailure("dispatch_lost", detail);
        }

        try {
          let started: Awaited<ReturnType<typeof startServedRunner>> | undefined;
          try {
            started = await startServedRunner(ctx, {
              ...runnerRegistration(executionMode, machineJobId ?? dispatchId),
              expectedServiceName: `Runner_${dispatchId}`,
              bootstrapDeadlineAt,
              sleepMs: servedRegistrationTickMs,
              onAccepted: (accepted) => { servedDeploymentId = accepted; },
            });
          } catch (err) {
            if (restate.internal.isSuspendedError(err)) throw err;
            started = undefined;
          }

          // A Stop or a Restate cancel during registration is seen when the registration ends.
          // Both end in the present cancel cleanup, with whatever the registration returned.
          const stopSignal = await ctx.promise<string>("cancel").peek();
          let restateCancelled = false;
          try {
            await restate.RestatePromise.race([cancelArm(), ctx.sleep(1)]);
          } catch (err) {
            if (restate.internal.isSuspendedError(err)) throw err;
            if (!(err instanceof restate.TerminalError && err.code === 409)) throw err;
            restateCancelled = true;
          }
          if (stopSignal !== undefined || restateCancelled) {
            if (started?.ok) {
              servedDeploymentId = started.deploymentId;
              servedCall = started.call;
            }
            return { kind: "finished", outcome: await cleanupCancelled(stopSignal !== undefined ? "signal" : "restate") };
          }

          if (!started) {
            // A registration error that is not a suspension: end the runner, then let the outer
            // catch classify it as a workflow error.
            await endServed();
            throw new restate.TerminalError("served kg-refresh registration failed");
          }
          if (!started.ok) {
            // A runner that exited before it registered has no result: read the machine, stop it.
            if (started.reason === "exited") return await lost();
            await endServed();
            if (started.reason === "bootstrap timeout") {
              return finishFailure("bootstrap_timeout", "no progress signal within the bootstrap deadline", true);
            }
            return finishFailure("dispatch_rejected", "dispatch was rejected: runner registration was rejected");
          }

          // Store both before the journaled step: a cancel inside it must still find the open call.
          servedDeploymentId = started.deploymentId;
          servedCall = started.call;
          await ctx.run("runner-started", async () => { await markStarted(dispatchId); });
          ctx.set("step", "wait");

          let event: Awaited<ReturnType<typeof awaitOwnedRun>>;
          try {
            event = await awaitOwnedRun(ctx, {
              signals: ["cancel"],
              resultSignal: "runner-ended",
              totalDeadlineAt,
              tickMs: watchIntervalMs,
              startedSeen: true,
              callArm: servedCall,
              cancelArm,
            });
          } catch (err) {
            if (restate.internal.isSuspendedError(err)) throw err;
            if (!(err instanceof restate.TerminalError && err.code === 409)) throw err;
            // A Restate cancel. A killed call is reported as `call_failed`, never as this throw.
            return { kind: "finished", outcome: await cleanupCancelled("restate") };
          }

          if (event.kind === "signal" && event.name === "cancel") {
            return { kind: "finished", outcome: await cleanupCancelled("signal") };
          }
          if (event.kind === "total_timeout" || event.kind === "bootstrap_timeout") {
            await endServed();
            return finishFailure(
              event.kind === "bootstrap_timeout" ? "bootstrap_timeout" : "timed_out",
              event.kind === "bootstrap_timeout" ? "no progress signal within the bootstrap deadline" : "no report within the total deadline",
              true,
            );
          }
          if (event.kind === "call_failed") {
            servedCallEnded = true;
            return await lost(event.message);
          }
          if (event.kind !== "call_ended") {
            // This wait has no status read, so no other event can occur.
            servedCallEnded = true;
            return await lost();
          }

          servedCallEnded = true;
          let body: unknown;
          try {
            body = await servedCall;
          } catch (err) {
            if (restate.internal.isSuspendedError(err)) throw err;
            return await lost(err instanceof Error ? err.message : undefined);
          }

          // The callback path's checks on a refresh result, in its order: object, phase, outcome,
          // comments, a `reviewFix` marker (which the callback routes before kg-refresh), then the
          // conversion. Ownership is by construction: this is `Runner_<dispatchId>`.
          const record = body !== null && typeof body === "object" && !Array.isArray(body) ? body as RunnerResultBody : undefined;
          if (!record || record.phase !== "kg-refresh") return await lost();
          if (record.outcome !== "success" && record.outcome !== "failure") return await lost();
          if (!Array.isArray(record.comments)) return await lost();
          for (const comment of record.comments) {
            if (!comment || typeof comment !== "object" || typeof (comment as { body?: unknown }).body !== "string") return await lost();
          }
          if ((record as { reviewFix?: unknown }).reviewFix !== undefined) return await lost();
          const converted = kgRefreshReportFrom(record);
          if (!converted.ok) return await lost();

          // The runner is finished: end it before the report is taken in, so the machine is free
          // for the next refresh. `reported` then keeps every later path from stopping it again.
          await endServed();
          reported = true;
          try {
            await acceptOwnedRunReport(ctx, "report", converted.report, (value) => {
              if (value.usage) (deps.recordUsage ?? recordUsage)(dispatchId, value.usage);
            });
          } catch (err) {
            // A conflicting report is a failed intake, never a Restate cancel: the outer catch
            // classifies every other error, and a 409 here would be read as a cancel.
            if (restate.internal.isSuspendedError(err)) throw err;
            if (err instanceof restate.TerminalError && err.code === 409) {
              throw new restate.TerminalError(`kg-refresh report intake failed: ${err.message}`);
            }
            throw err;
          }
          return { kind: "report", value: converted.report };
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          if (err instanceof restate.TerminalError && err.code === 409 && !lockLost) {
            // A Restate cancel that surfaced outside the wait: still a cancel, never a failure.
            return { kind: "finished", outcome: await cleanupCancelled("restate") };
          }
          // Every other error still ends the runner; the outer catch writes the workflow error.
          await endServed();
          throw err;
        }
      }

      ctx.set("step", "await-progress");
      let waitResult: WaitOutcome;
      if (serve) {
        const served = await runServed(dispatchResult);
        if (served.kind === "finished") return served.outcome;
        waitResult = served;
      } else {
        waitResult = await waitForOutcome();
      }

      if (waitResult.kind === "bootstrap_timeout" || waitResult.kind === "total_timeout") {
        if (isGha && runId !== undefined) {
          try {
            await ctx.run("cancel-run", () => deps.cancelWorkflowRun(runId!), { maxRetryAttempts: 3 });
          } catch (err) {
            if (restate.internal.isSuspendedError(err)) throw err;
            if (!(err instanceof restate.TerminalError) || err.code === 409) throw err;
            ctx.console.error(`[KgRefresh] cancelling run ${runId} after timeout failed for ${triggerId}: ${err.message}`);
          }
        }
        await stopMachine("timeout");
        ctx.set("step", "failed");
        const at = await ctx.date.now();
        const code = waitResult.kind === "bootstrap_timeout" ? "bootstrap_timeout" : "timed_out";
        const detail = waitResult.kind === "bootstrap_timeout"
          ? "no progress signal within the bootstrap deadline"
          : "no report within the total deadline";
        const outcome = await failurePath(buildFailureOutcome(at, detail), code, { timedOut: true });
        return finish(outcome);
      }

      if (waitResult.kind === "dispatch_lost") {
        ctx.set("step", "failed");
        const at = await ctx.date.now();
        const detail = isGha ? `run concluded ${waitResult.conclusion ?? "unknown"} with no report` : describeMachineExit(waitResult.exit ?? null);
        const outcome = await failurePath(buildFailureOutcome(at, detail), "dispatch_lost");
        return finish(outcome);
      }

      if (waitResult.kind === "cancel") return cleanupCancelled("signal");

      // waitResult.kind === "report"
      const report = waitResult.value;
      reported = true;
      reportedSources = report.sources ?? [];
      ctx.set("sources", reportedSources);
      reportedWarnings = report.warnings ?? [];
      reportedGuardVerdict = report.guardVerdict;
      // Journaled peeks, so a replay rebuilds the same table.
      stepTable = [];
      for (const id of KG_REFRESH_RUNNER_STEPS) {
        const body = (await ctx.promise<Step>(`step:${id}:ended`).peek()) ?? (await ctx.promise<Step>(`step:${id}:running`).peek());
        if (body !== undefined) stepTable.push(toStepRecord(body));
      }

      if (input.dryRun) {
        ctx.set("step", "dry-run-report");
        const at = await ctx.date.now();
        const outcome: RefreshOutcome = {
          ok: report.ok, at, detail: report.failureReason ?? (report.ok ? "dry run passed" : "dry run guard refused"),
          stampBefore: null, stampAfter: null, dryRun: true, partTable: report.partTable,
        };
        if (stepTable.length > 0) outcome.steps = stepTable;
        if (reportedSources.length > 0) outcome.sources = reportedSources;
        if (reportedWarnings.length > 0) outcome.warnings = reportedWarnings;
        if (input.report) {
          // Stored on `KgRepo` so the outcome can be re-reported; journaled, so a replay sends once.
          ctx.objectSendClient<KgRepoDefinition>({ name: "KgRepo" }, deps.kgSourceRepo).recordDryRunOutcome({ report: input.report, outcome });
          await ctx.run("dry-run-report", () => postDryRunReport(deps.rail, input.report!, outcome));
        }
        ctx.set("step", "closed");
        // A refused dry run is a failure, never "completed".
        const dryConclusion = reportedWarnings.length > 0 || reportedGuardVerdict === "warnings" ? "warnings" : "passed";
        await ctx.run("close-row", () => report.ok
          ? deps.closeJobLog(jobId, "completed", dryConclusion)
          : deps.closeJobLog(jobId, "failed", report.failureCode ?? "dry_run_refused"));
        return finish(outcome);
      }

      if (report.failureCode === "KG_SNAPSHOT_STALE") {
        ctx.set("step", "no-new-data");
        const at = await ctx.date.now();
        const outcome: RefreshOutcome = {
          ok: true, at, detail: report.failureReason ?? "Graph is current — a new ingest is required to refresh",
          stampBefore: null, stampAfter: null,
        };
        await ctx.run("close-row", () => deps.closeJobLog(jobId, "completed", "passed"));
        await notifyOutcome("no-new-data", outcome, { failureCode: report.failureCode });
        return finish(outcome);
      }

      // A held dry-run never reaches here: the dry-run branch above has already returned.
      if (!report.ok && report.failureCode === "KG_SNAPSHOT_HELD" && (input.baseMode || report.snapshotPr !== undefined)) {
        // Decision gate: the runner opened the snapshot PR and finished. Free the machine, hand the hold to
        // `KgRepo`, and end the run: nothing waits here, so a deploy need not drain it (AII-1489).
        const heldPrNumber = report.snapshotPr;
        heldPr = !input.baseMode && heldPrNumber !== undefined ? { number: heldPrNumber, branch: report.snapshotBranch } : undefined;
        heldGate = true;
        const heldAt = await ctx.date.now();
        const decideBy = heldAt + decisionTimeoutMs;
        ctx.console.log(`[KgRefresh] held: dispatch ${dispatchId} snapshot PR #${heldPrNumber} awaits a decision until ${new Date(decideBy).toISOString()}`);
        ctx.objectSendClient(FlyMachineProfile, "kg-refresh").release({ dispatchId });
        ctx.set("step", "held");
        // A call, not a send: the hold is stored before this run ends, so the `release` that follows the run always sees it.
        // `KgRepo`'s exclusive handlers never call this workflow synchronously, so the call cannot deadlock.
        // The hold goes first (AII-1493): a kill after it leaves a hold with the row still `running`, which a decision closes.
        try {
          await ctx.objectClient<KgRepoDefinition>({ name: "KgRepo" }, deps.kgSourceRepo).hold({
            triggerId, dispatchId, decideBy, report, steps: stepTable,
            ...(stardogTarget ? { stardogTarget } : {}),
          });
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          // The marker belongs to another trigger: a lost lock is a workflow error, never a Restate cancel.
          if (err instanceof restate.TerminalError && err.code === 409 && err.message === "lock-lost") {
            lockLost = true;
          }
          throw err;
        }
        // Then the row, guarded twice: not once a decision has been made on the hold (`status` reports no hold then, and the
        // resumed run owns the row), and, in the write itself, only while the row is still `running`.
        const heldNow = await ctx.objectClient<KgRepoDefinition>({ name: "KgRepo" }, deps.kgSourceRepo).status();
        if (heldNow?.held && heldNow.triggerId === triggerId) {
          await ctx.run("close-row-held", () => deps.markJobHeld(jobId));
        }
        heldPr = undefined; // the hold owns the PR now
        // A Stop that arrived after the report was taken (or while the hold was being stored) has no run to read it
        // any more. The hold exists now, so it goes through the one decision door.
        const stop = await ctx.promise<string>("cancel").peek();
        // A Restate cancel during `close-row-held` or `hold` is seen only here: this run never races the arm there.
        let restateCancelled = false;
        try {
          await restate.RestatePromise.race([cancelArm(), ctx.sleep(1)]);
        } catch (err) {
          if (restate.internal.isSuspendedError(err)) throw err;
          if (!(err instanceof restate.TerminalError && err.code === 409)) throw err;
          restateCancelled = true;
        }
        if (stop === undefined && restateCancelled) {
          ctx.console.log(`[KgRefresh] cancelled by Restate at the gate: dispatch ${dispatchId}`);
          ctx.objectSendClient<KgRepoDefinition>({ name: "KgRepo" }, deps.kgSourceRepo).decide({ action: "cancel", triggerId });
        }
        if (stop !== undefined) {
          ctx.objectSendClient<KgRepoDefinition>({ name: "KgRepo" }, deps.kgSourceRepo).decide({
            action: "cancel", triggerId,
            ...(stop === KG_REFRESH_SUPERSEDED_REASON ? { reason: KG_REFRESH_SUPERSEDED_REASON } : {}),
          });
        }
        const at = await ctx.date.now();
        return finish({
          ok: false, at, detail: `held for a decision until ${new Date(decideBy).toISOString()}`,
          stampBefore: null, stampAfter: null, conclusion: "awaiting_decision", held: true,
        });
      }

      if (input.baseMode && report.ok) return await importToStardog(report);

      if (!report.ok || report.snapshotPr === undefined || report.snapshotCommit === undefined) {
        // A held report with no PR number still pushed its branch; nothing else will delete it.
        if (!input.baseMode && report.failureCode === "KG_SNAPSHOT_HELD" && report.snapshotPr === undefined && report.snapshotBranch) {
          const branch = report.snapshotBranch;
          const { owner, repo: repoName } = sourceSlug();
          try {
            await ctx.run("delete-held-branch", () => deleteSnapshotBranch(deps.rail, owner, repoName, branch), { maxRetryAttempts: 3 });
          } catch (err) {
            if (restate.internal.isSuspendedError(err)) throw err;
            ctx.console.error(`[KgRefresh] deleting held branch ${branch} failed for ${triggerId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        ctx.set("step", "failed");
        const at = await ctx.date.now();
        const outcome = await failurePath(
          buildFailureOutcome(at, report.failureReason ?? "runner reported failure"),
          report.failureCode ?? "report_failed",
        );
        if (!input.baseMode && report.snapshotPr !== undefined) {
          const { owner, repo: repoName } = sourceSlug();
          await ctx.run("close-snapshot-pr", () =>
            closeSnapshotPr(deps.rail, owner, repoName, report.snapshotPr!, report.failureCode ?? "failed", report.snapshotBranch));
        }
        return finish(outcome);
      }

      return await mergeAndRunGates(report);
    } catch (err) {
      if (restate.internal.isSuspendedError(err)) throw err;
      if (err instanceof restate.TerminalError && err.code === 409 && !lockLost) {
        // A Restate cancel of this invocation: the same cleanup as the `cancel` signal, at whatever step it landed.
        ctx.console.log(`[KgRefresh] cancelled by Restate at step ${(await ctx.get<string>("step")) ?? "unknown"}: dispatch ${dispatchId}`);
        return cleanupCancelled("restate");
      }
      // A served runner is ended before the failure path, so no error leaves a working runner behind.
      if (serve) await endServed();
      // A held PR is closed before the failure path, so the run never ends leaving it open with no owner.
      if (heldPr) {
        ctx.set("step", "closing");
        await closeHeldPr("workflow_error");
      }
      // `release` goes out from `run`'s finally, after failurePath has written `persist` and `close-row`.
      ctx.set("step", "failed");
      const at = await ctx.date.now();
      const detail = err instanceof Error ? err.message : String(err);
      const outcome = await failurePath(buildFailureOutcome(at, detail), "workflow_error");
      return finish(outcome);
    }
  }

  /** A callback for a key whose `run` never started must not pre-resolve a promise a later `run` would consume. */
  async function requireStarted(ctx: WorkflowSharedContext): Promise<void> {
    if ((await ctx.get<string>("triggerId")) == null) {
      throw new restate.TerminalError(KG_REFRESH_NOT_FOUND_MESSAGE, { errorCode: 404 });
    }
  }

  // Producer: handleRunnerResult in src/runner-callback.ts (the verify-only runner callback).
  async function report(ctx: WorkflowSharedContext, raw: unknown): Promise<{ status: "accepted" | "duplicate"; fingerprint?: string }> {
    const body = raw as KgRefreshReportBody;
    await requireStarted(ctx);
    if (await ctx.get<boolean>("completed")) {
      // Retried callbacks remain duplicates, including reordered JSON object keys.
      const existing = await ctx.promise<KgRefreshReportBody>("report").peek();
      if (existing !== undefined && isDeepStrictEqual(existing, body)) return { status: "duplicate", fingerprint: ownedRunReportFingerprint(body) };
      throw new restate.TerminalError("kg-refresh report received after run completed", { errorCode: 409 });
    }
    // Only original runs dispatch a runner; resumed runs consume the held report instead.
    const dispatchId = (await ctx.get<string>("triggerId"))!;
    try {
      const result = await acceptOwnedRunReport(ctx, "report", body, (value) => value.usage && (deps.recordUsage ?? recordUsage)(dispatchId, value.usage));
      return { ...result, fingerprint: ownedRunReportFingerprint(body) };
    } catch (err) {
      // Preserve the KG callback's existing conflict diagnostic; intake owns the decision.
      if (err instanceof restate.TerminalError && err.code === 409 && err.message === "conflicting owned-run report") {
        const existing = await ctx.promise<KgRefreshReportBody>("report").peek();
        throw new restate.TerminalError(
          `conflicting report: existing=${JSON.stringify(existing)} incoming=${JSON.stringify(body)}`,
          { errorCode: 409 },
        );
      }
      throw err;
    }
  }

  /**
   * The one step recorder shared by the HTTP callback's `progress` and the served runner's `step`
   * (AII-2532). Step promises are evidence for `status`, never wait signals (ADR 034), and a shared
   * handler cannot write state. Promise names stay bounded (ids x 2): an id outside the pipeline is
   * accepted and ignored. A late report from a machine that is shutting down is not an error.
   */
  async function recordRunnerStep(ctx: WorkflowSharedContext, step: Step | undefined): Promise<void> {
    if (!step || typeof step.id !== "string") return;
    if (!(KG_REFRESH_RUNNER_STEPS as readonly string[]).includes(step.id)) return;
    if (await ctx.get<boolean>("completed")) return;
    const stepPromise = ctx.promise<Step>(`step:${step.id}:${step.status === "running" ? "running" : "ended"}`);
    if (await stepPromise.peek() === undefined) await stepPromise.resolve(step);
  }

  async function progress(ctx: WorkflowSharedContext, raw: { step?: Step }): Promise<void> {
    await requireStarted(ctx);
    // Producers: handleRunnerProgress in src/runner-callback.ts, and the `watch` read in waitForOutcome (this file).
    const promise = ctx.promise<boolean>("progress");
    if (await promise.peek() === undefined) await promise.resolve(true);
    // Producer: handleRunnerProgress in src/runner-callback.ts (the step body arrives redacted).
    await recordRunnerStep(ctx, raw?.step);
  }

  /** A served runner's step (AII-2532). The runner sends a bare `Step`, unlike the callback's `{ step }`. */
  async function step(ctx: WorkflowSharedContext, value: Step): Promise<void> {
    await requireStarted(ctx);
    await recordRunnerStep(ctx, value);
  }

  const pastMerge = () => new restate.TerminalError(KG_REFRESH_PAST_MERGE_MESSAGE, { errorCode: 409 });

  /** The one cancel write, shared by `cancel` and `decide`: an operator cancel, or `past-merge` once `run` has committed. */
  async function requestCancel(ctx: WorkflowSharedContext, reason: string): Promise<void> {
    // Producer: the callers of the `cancel` handler (operator stop and newer-trigger paths).
    if (await ctx.get<boolean>("committed")) throw pastMerge();
    const promise = ctx.promise<string>("cancel");
    const existing = await promise.peek();
    if (existing === KG_REFRESH_COMMITTED) throw pastMerge();
    if (existing !== undefined) return;
    try {
      await promise.resolve(reason);
    } catch (err) {
      if (restate.internal.isSuspendedError(err)) throw err;
      if (!(err instanceof restate.TerminalError && err.code === 409)) throw err;
      // `run` committed in between (or another cancel won): look again.
      if ((await promise.peek()) === KG_REFRESH_COMMITTED) throw pastMerge();
    }
  }

  async function cancel(ctx: WorkflowSharedContext, raw: { reason?: string }): Promise<void> {
    await requireStarted(ctx);
    // First: a finished run's `cancel` promise also holds COMMITTED, so the peek in requestCancel would answer past-merge.
    if (await ctx.get<boolean>("completed")) throw new restate.TerminalError(KG_REFRESH_NO_REFRESH_MESSAGE, { errorCode: 409 });
    const reason = raw?.reason ?? "cancelled";
    if (reason === KG_REFRESH_COMMITTED) {
      throw new restate.TerminalError("cancel reason is reserved", { errorCode: 400 });
    }
    await requestCancel(ctx, reason);
    // Once the run has handed its hold to KgRepo nothing reads the promise, so a Stop goes through the one decision door.
    // The post-`hold` peek covers a Stop that landed before the hold was stored; a second decide answers no-decision-open.
    if ((await ctx.get<string>("step")) === "held") {
      ctx.objectSendClient<KgRepoDefinition>({ name: "KgRepo" }, deps.kgSourceRepo).decide({
        action: "cancel", triggerId: ctx.key,
        ...(reason === KG_REFRESH_SUPERSEDED_REASON ? { reason: KG_REFRESH_SUPERSEDED_REASON } : {}),
      });
    }
  }

function toStepRecord(step: Step): KgRefreshStepRecord {
  const duration = step.ended_at ? Date.parse(step.ended_at) - Date.parse(step.started_at) : NaN;
  return {
    id: step.id,
    status: step.status,
    startedAt: step.started_at,
    endedAt: step.ended_at ?? null,
    durationMs: Number.isFinite(duration) ? duration : null,
  };
}

  async function status(ctx: WorkflowSharedContext): Promise<KgRefreshStatusResult> {
    const [step, startedAt, triggerId, runId, dryRun, sources, committed, holdConsumed, cancelPromise] = await Promise.all([
      ctx.get<string>("step"),
      ctx.get<number>("startedAt"),
      ctx.get<string>("triggerId"),
      ctx.get<number>("runId"),
      ctx.get<boolean>("dryRun"),
      ctx.get<SourceResult[]>("sources"),
      ctx.get<boolean>("committed"),
      ctx.get<boolean>("holdConsumed"),
      // peek, never get: `status` is a shared handler and must not block.
      ctx.promise<string>("cancel").peek(),
    ]);
    let runnerStep: KgRefreshStatusResult["runnerStep"] = null;
    for (const id of KG_REFRESH_RUNNER_STEPS) {
      const ended = await ctx.promise<Step>(`step:${id}:ended`).peek();
      if (ended !== undefined) {
        runnerStep = { id, status: ended.status };
        continue;
      }
      const running = await ctx.promise<Step>(`step:${id}:running`).peek();
      if (running !== undefined) runnerStep = { id, status: running.status };
    }
    return { step: step ?? null, startedAt: startedAt ?? null, triggerId: triggerId ?? null, runId: runId ?? null, dryRun: dryRun === true, runnerStep, decisions: [], held: null, sources: sources ?? [], committed: committed === true || cancelPromise === KG_REFRESH_COMMITTED, holdConsumed: holdConsumed === true };
  }

  return restate.workflow({
    name: "KgRefresh",
    handlers: {
      run: restate.handlers.workflow.workflow({
        input: serde.zod(kgRefreshRunInputSchema),
        journalRetention: retentionMs,
        ingressPrivate: true,
        // A cancel is seen only through `cancelArm`, so it never orphans a step and never reaches the merge (AII-1296).
        explicitCancellation: true,
      }, run),
      report: restate.handlers.workflow.shared({
        journalRetention: retentionMs,
        idempotencyRetention: retentionMs,
      }, report),
      progress: restate.handlers.workflow.shared(progress),
      // A served runner reports each step with a call (AII-2531/2532), because the report builds
      // its table from these promises and a send has no order.
      step: restate.handlers.workflow.shared<void, Step>({ journalRetention: retentionMs }, step),
      cancel: restate.handlers.workflow.shared({
        journalRetention: retentionMs,
        idempotencyRetention: retentionMs,
      }, cancel),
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
