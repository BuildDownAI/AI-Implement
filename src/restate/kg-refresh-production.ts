/** Production composition for the `KgRepo` / `KgRefresh` services (AII-895), plus the
 * ingress client the runner callback and the admin cancel path use to reach the
 * `KgRefresh` workflow from outside a Restate handler. Sibling of
 * `review-fix-production.ts` and `review-fix-client.ts`. `src/index.ts` composes and registers
 * the services; this file is the allowed SDK boundary where the orchestrator's existing
 * kg-refresh closures become Restate services. */
import { createStardogClient } from "../stardog-client.js";
import { TerminalError } from "@restatedev/restate-sdk";
import { pickKgRunProject, type KgRefreshSource } from "../kg-refresh-source.js";
import { ownedRunReportFingerprint } from "./owned-run-report-fingerprint.js";
import { createHmac } from "node:crypto";
import * as restateClients from "@restatedev/restate-sdk-clients";
import { getMappings } from "../config.js";
import type { AppConfig } from "../index.js";
import { createPipelineSchedule } from "./pipeline-schedule.js";
import { createKgSidecarHealth, probeKgSidecarIfUnavailable } from "./kg-sidecar-health.js";
import { createKgRefreshSchedulePipeline } from "./kg-refresh-schedule.js";
import { getFlySessionsConfig, getOrchestratorSettings } from "../orchestrator-settings.js";
import {
  CANARY_DEADLINE_MS,
  CANARY_RETRY_MS,
  DATA_ROOT,
  SIDECAR_MCP_URL,
  defaultFreeBytes,
  defaultLoadSnapshotSha,
  defaultPersistSnapshotSha,
  type PreflightCheckResult,
  type RefreshOutcome,
} from "../kg-refresh.js";
import { readServedStamp, type KgRailDeps } from "../kg-refresh-rail.js";
import { KG_DIR, getServedNamespace } from "../kg-sidecar.js";
import { parseKgSourceRepo } from "../deploy.js";
import { RUN_TITLE_PREFIX, listWorkflowDispatchRuns } from "../github.js";
import { resolveWorkflowCapabilities } from "../workflow-probe.js";
import { buildKgRefreshRunConfig } from "../run-config.js";
import { readBackendRun, servedRunnerReaders, stopBackendRun } from "../backend-run.js";
import { kgRefreshReportFrom } from "../runner-callback.js";
import { removeDeployment } from "./endpoint.js";
import { getRunnerMode, getKgExecutionMode, resolveKgBackend, type KgBackendResolution } from "../runner-mode.js";
import { mintLaunchTokens } from "../runner-tokens.js";
import type { JobStatus } from "../log.js";
import { appendLogIfAbsent, findLogIdByDispatchId, getJobByDispatchId, markJobAwaitingDecision, reopenHeldJob as reopenHeldJobRow, setJobCompute, setJobMachineId, setJobMachineNonce, updateJobPrUrl, updateJobRunId, updateJobStatus } from "../log.js";
import { clearMachineEnv, createMachine, destroyMachine, getMachine, listMachines, startMachine, updateMachine, waitForMachine, waitForMachineSettled, type CreateMachineOpts, type Machine, type MachineConfig, type SettleOptions } from "../fly-machines.js";
import type { RestateService } from "./endpoint.js";
import {
  createKgRefreshWorkflow,
  type KgDispatchInput,
  type KgDispatchRecord,
  type KgDispatchResult,
  type KgDispatchRowDetails,
  type KgRefreshReportBody,
  type KgRefreshStatusResult,
  type KgRefreshWorkflowDependencies,
} from "./kg-refresh-workflow.js";
import { createKgRefreshSenders, type KgRefreshSender, type KgRefreshSenderDeps } from "./kg-refresh-senders.js";
import { DURABLE_RUNNER_PURPOSE_KEY, DURABLE_RUNNER_PURPOSE_VALUE } from "../durable-runner.js";
import { createGhaRunProfile } from "./gha-run-profile.js";
import { DURABLE_RUNNER_DISPATCH_ID_KEY, createFlyMachineProfile, type FlyMachineProfileDeps } from "./fly-machine-profile.js";
import { createKgRepo, type KgRepoEnqueueInput, type KgRepoEnqueueResult, type KgRepoPrInput, type KgRepoTriggerResult } from "./kg-repo.js";
import type { Step } from "../pipeline/types.js";
import type { KgRefreshDefinition, KgRepoDefinition } from "./kg-refresh-types.js";
import { RESTATE_INGRESS_BASE_URL } from "./server.js";

/** Workflow file dispatched in the KG source repo: the shared implement template, selected by `runner_phase` (AII-556). */
export const KG_REFRESH_WORKFLOW_FILE = "claude-implement.yml";

/** Looks a kg-refresh run up by its exact title. `null` means only "GitHub answered, and no run has this
 *  title", a 404 included (`listWorkflowDispatchRuns`); any other HTTP error throws, so the workflow retries the
 *  lookup rather than dispatching a second run. */
export function createKgFindRunByTitle(opts: {
  owner: string;
  repo: string;
  getToken: () => Promise<string>;
}): KgRefreshWorkflowDependencies["findRunByTitle"] {
  return async (title) => {
    const runs = await listWorkflowDispatchRuns(await opts.getToken(), opts.owner, opts.repo, KG_REFRESH_WORKFLOW_FILE);
    const match = runs.find((r) => r.display_title === `${RUN_TITLE_PREFIX}${title}`);
    if (!match) return null;
    // A read only: the workflow projects the found run onto the row in its own `record-reconcile` step.
    return { runId: match.id, ...(match.html_url ? { logsUrl: match.html_url } : {}) };
  };
}

/** The Fly calls the kept-machine launch makes; a fake in tests. */
export interface KeptMachineFly {
  getMachine(id: string): Promise<Machine>;
  /** Every machine in the sessions app; the create path looks a dispatch's machine up here before it creates one. */
  listMachines(): Promise<Machine[]>;
  createMachine(config: CreateMachineOpts): Promise<Machine>;
  updateMachine(id: string, config: MachineConfig): Promise<unknown>;
  startMachine(id: string): Promise<void>;
  /** Polls until the machine is `stopped`, `started` or gone; null when gone. Throws past `timeoutMs`. */
  waitSettled(id: string, timeoutMs: number): Promise<Machine | null>;
  /** Fly's `/wait` for the given instance (the one an `update` answered with) to reach `stopped`. */
  waitForStopped(id: string, instanceId: string, timeoutSeconds: number): Promise<void>;
}

/** Bound on each wait for a settled machine or a finished replace. */
export const KEPT_MACHINE_SETTLE_MS = 60_000;
const UNSETTLED_STATES = new Set(["replacing", "starting", "stopping", "created"]);

export function bindKeptMachineFly(token: string, app: string): KeptMachineFly {
  return {
    getMachine: (id) => getMachine(token, app, id),
    listMachines: () => listMachines(token, app),
    createMachine: (config) => createMachine(token, app, config),
    updateMachine: (id, config) => updateMachine(token, app, id, config),
    startMachine: (id) => startMachine(token, app, id),
    waitSettled: (id, timeoutMs) => waitForMachineSettled(token, app, id, { timeoutMs, until: ["stopped", "started", "suspended", "destroyed"] }),
    waitForStopped: (id, instanceId, timeoutSeconds) => waitForMachine(token, app, id, "stopped", timeoutSeconds, instanceId),
  };
}

const isReplaceWindow = (err: unknown, status: number, text: RegExp): boolean =>
  err instanceof Error && err.message.includes(`(${status})`) && text.test(err.message);

const isFlyNotFound = (err: unknown): boolean => err instanceof Error && /\(404\)/.test(err.message);

/**
 * The dispatch step's Fly write for a kept machine (AII-1136). Every create first lists the app's machines and adopts
 * the live `durable-runner` one stamped with this dispatch id (an earlier try of the step created it and lost the ack), else creates one.
 * With one it reconciles first: `started` for this dispatch means an earlier try of the step already ran
 * (return it, no second `update`, which would reboot it); `started` for another dispatch means the hold is
 * wrong (throw); `destroyed` or 404 falls back to that adopt-or-create; anything else is `update` then `start`. A machine
 * still replacing, starting, stopping or created is waited out first (bounded). `update` makes Fly replace the instance, so
 * the launch waits for the replacement to reach `stopped` before `start`, and repeats a call Fly refused inside the
 * replace window once (409 on `update`, 412 on `start`). A lookup error, or a window that outlasts the bound,
 * throws so the step retries. `machineNonce` is the one the new config carries, or, for an
 * already-dispatched machine, the one read back from its env.
 */
export async function launchKeptMachine(
  fly: KeptMachineFly,
  opts: { keptMachineId: string | null; dispatchId: string; machineConfig: CreateMachineOpts; machineNonce: string; settleMs?: number },
): Promise<{ machineId: string; machineNonce: string; created: boolean; reused: boolean; adopted?: boolean; replaced?: string; waitedSeconds?: number }> {
  const { keptMachineId, dispatchId, machineConfig, machineNonce, settleMs = KEPT_MACHINE_SETTLE_MS } = opts;
  const create = async (replaced?: string) => {
    // A lookup error throws before any create, so the step retries rather than making a second machine.
    const machines = await fly.listMachines();
    const found = machines.find((m) =>
      m.id !== keptMachineId
      && m.state !== "destroyed"
      && m.config?.metadata?.[DURABLE_RUNNER_DISPATCH_ID_KEY] === dispatchId
      && m.config?.metadata?.[DURABLE_RUNNER_PURPOSE_KEY] === DURABLE_RUNNER_PURPOSE_VALUE);
    if (found) {
      return {
        machineId: found.id, machineNonce: found.config?.env?.MACHINE_NONCE ?? machineNonce, created: true, reused: false, adopted: true,
        ...(replaced !== undefined && { replaced }),
      };
    }
    const machine = await fly.createMachine(machineConfig);
    return { machineId: machine.id, machineNonce, created: true, reused: false, ...(replaced !== undefined && { replaced }) };
  };
  if (keptMachineId === null) return create();

  let existing: Machine;
  try {
    existing = await fly.getMachine(keptMachineId);
  } catch (err) {
    if (!isFlyNotFound(err)) throw err;
    console.log(`[kg-refresh] kept machine ${keptMachineId} is gone (404); creating a new one`);
    return create(keptMachineId);
  }
  let waitedMs = 0;
  const timed = async <T>(work: Promise<T>): Promise<T> => {
    const t0 = Date.now();
    try { return await work; } finally { waitedMs += Date.now() - t0; }
  };
  const gone = () => {
    console.log(`[kg-refresh] kept machine ${keptMachineId} is gone; creating a new one`);
    return create(keptMachineId);
  };
  if (UNSETTLED_STATES.has(existing.state)) {
    const settled = await timed(fly.waitSettled(keptMachineId, settleMs));
    if (settled === null) return gone();
    existing = settled;
  }
  if (existing.state === "destroyed") return gone();
  if (existing.state === "started") {
    if (existing.config?.metadata?.[DURABLE_RUNNER_DISPATCH_ID_KEY] === dispatchId) {
      return { machineId: keptMachineId, machineNonce: existing.config.env?.MACHINE_NONCE ?? machineNonce, created: false, reused: true };
    }
    throw new Error(`kept machine ${keptMachineId} is started for another dispatch; the hold is wrong`);
  }
  let updated: unknown;
  try {
    updated = await fly.updateMachine(keptMachineId, machineConfig.config);
  } catch (err) {
    if (!isReplaceWindow(err, 409, /concurrent update in progress|machine is replacing/i)) throw err;
    // An earlier update is still applying: wait it out, then update once more.
    const settled = await timed(fly.waitSettled(keptMachineId, settleMs));
    if (settled === null || settled.state === "destroyed") return gone();
    updated = await fly.updateMachine(keptMachineId, machineConfig.config);
  }
  const instanceId = (updated as { instance_id?: unknown } | null | undefined)?.instance_id;
  if (typeof instanceId === "string" && instanceId !== "") {
    await timed(fly.waitForStopped(keptMachineId, instanceId, Math.ceil(settleMs / 1000)));
  }
  try {
    await fly.startMachine(keptMachineId);
  } catch (err) {
    if (!isReplaceWindow(err, 412, /replac/i)) throw err;
    const settled = await timed(fly.waitSettled(keptMachineId, settleMs));
    if (settled === null || settled.state === "destroyed") return gone();
    await fly.startMachine(keptMachineId);
  }
  const waitedSeconds = Math.round(waitedMs / 1000);
  return { machineId: keptMachineId, machineNonce, created: false, reused: true, ...(waitedSeconds > 0 && { waitedSeconds }) };
}

/** The machine nonce for one attempt: HMAC-SHA256 of `${dispatchId}:${attempt}` under the token secret, 32 hex characters
 *  (the length `generateMachineNonce` produces). A credential: derived inside a step, never returned from one. */
export function deriveMachineNonce(secret: string, dispatchId: string, attempt: number): string {
  if (!secret) throw new Error("RUNNER_TOKEN_SECRET is not configured");
  return createHmac("sha256", secret).update(`${dispatchId}:${attempt}`).digest("hex").slice(0, 32);
}

/** Re-arms the row to the nonce a reused kept machine actually carries. A no-op when it equals the derived one or the row is
 *  missing. Written inside the dispatch step and never returned, so the credential stays out of the journal. */
export function syncRowToMachineNonce(dispatchId: string, derivedNonce: string, machineNonce: string): void {
  if (machineNonce === derivedNonce) return;
  const jobId = findLogIdByDispatchId(dispatchId);
  if (jobId !== undefined) setJobMachineNonce(jobId, machineNonce);
}

/**
 * Projects a kg-refresh dispatch's journaled machine and run details onto its job row. The machine id
 * is a plain write: the row stays `dispatched` until the machine read moves it. A dispatch id with no row is a no-op.
 */
export function recordKgDispatchDetails(dispatchId: string, d: KgDispatchRowDetails): void {
  const jobId = findLogIdByDispatchId(dispatchId);
  if (jobId === undefined) return;
  if (d.machineId) {
    setJobMachineId(jobId, d.machineId);
    // The start is this run's dispatch, not the kept machine's creation.
    setJobCompute(jobId, d.machineSize ?? null, Date.now());
  }
  if (d.logsUrl) updateJobPrUrl(jobId, d.logsUrl);
  if (d.workflowRunId !== undefined) updateJobRunId(jobId, d.workflowRunId);
}

/** Writes the `dispatch_log` row from the journaled record. Idempotent on the dispatch id. */
export function recordKgDispatchRow(record: KgDispatchRecord): void {
  appendLogIfAbsent({
    issueId: record.issueId, phase: record.phase, dispatchId: record.dispatchId,
    executionMode: record.executionMode, repo: record.repo, trigger: record.trigger,
  });
}

export interface KgRefreshProductionInput {
  /**
   * The Restate request-identity public key (`restateSidecar.identityKey`). A Fly or local Docker
   * refresh launched with it serves its runner as a Restate service (AII-2531/2532); absent keeps
   * every launch on the callback path.
   */
  restateIdentityKey?: string;
  source?: Exclude<KgRefreshSource, { mode: "unavailable" }>;
  kgSourceRepo: string;
  config: Pick<AppConfig,
    "githubAppId" | "githubAppPrivateKey" | "sessionImage" | "runnerImageExplicit"
    | "runnerCallbackBaseUrl" | "runnerTokenSecret" | "flySessionsToken" | "flySessionsApp"
    | "flySessionsRegion" | "localRunnerImage" | "localRunnerOrchestratorUrl" | "healthPort">;
  mintToken: KgRailDeps["mintToken"];
  fetchTarball: KgRailDeps["fetchTarball"];
  fetchDefaultBranch: KgRailDeps["fetchDefaultBranch"];
  fetchSnapshotCommitSha: KgRailDeps["fetchSnapshotCommitSha"];
  materialize: KgRailDeps["materialize"];
  mcpToolCall: KgRailDeps["mcpToolCall"];
  sidecar: KgRailDeps["sidecar"];
  postPrCommentFn: KgRailDeps["postPrCommentFn"];
  postOrUpdateStickyCommentFn: KgRailDeps["postOrUpdateStickyCommentFn"];
  setCommitStatusFn: KgRailDeps["setCommitStatusFn"];
  mergePullRequestFn: KgRailDeps["mergePullRequestFn"];
  closePullRequestFn: KgRailDeps["closePullRequestFn"];
  getPullRequestStateFn: KgRailDeps["getPullRequestStateFn"];
  deleteBranchFn: KgRailDeps["deleteBranchFn"];
  /** The sender deps the backends need and `config` cannot supply (AII-1148). */
  getInstallationToken: KgRefreshSenderDeps["getInstallationToken"];
  getScopedInstallationToken: KgRefreshSenderDeps["getScopedInstallationToken"];
  resolveRunnerImage: KgRefreshSenderDeps["resolveRunnerImage"];
  postWorkflowDispatch: KgRefreshSenderDeps["postWorkflowDispatch"];
  keptMachineFly: KgRefreshSenderDeps["keptMachineFly"];
  startLocalRunnerContainer: KgRefreshSenderDeps["startLocalRunnerContainer"];
  /** Overrides `resolveKgExecutionMode` for the dispatch. A test seam: the workflow's `resolveDispatchRecord` dependency calls it. */
  resolveExecutionMode?: () => string;
  /** Probes the KG source repo's dispatch workflow for `run_publication_token` support. Defaults to `resolveWorkflowCapabilities`. */
  resolveWorkflowCapabilities?: typeof resolveWorkflowCapabilities;
  updateJobStatus: (jobId: number, status: JobStatus, conclusion?: string | null) => void;
  /** Projects journaled machine and run details onto the job row for `dispatchId` (a missing row is a no-op). */
  recordDispatchDetails?: (dispatchId: string, details: KgDispatchRowDetails) => void;
  /** Recovers the dispatch_log id after a restart (journaled `reserve` does not re-run).
   *  Defaults to a `dispatch_log.dispatch_id` lookup. */
  findJobId?: (dispatchId: string) => number | undefined;
  /** Already bound to the KG source repo (the workflow only knows a run id). */
  getWorkflowRunStatus: KgRefreshWorkflowDependencies["getWorkflowRunStatus"];
  findRunByTitle: KgRefreshWorkflowDependencies["findRunByTitle"];
  cancelWorkflowRun: KgRefreshWorkflowDependencies["cancelWorkflowRun"];
  persistLastRefresh: (outcome: RefreshOutcome) => void;
  /** `handleKgRefreshOutcome` with `config` and the provider registry already applied. */
  handleKgRefreshOutcome: (
    outcome: "success" | "no-new-data" | "failure",
    data: { failureCode?: string; failureReason?: string; dispatchId?: string; timedOut?: boolean },
  ) => void | Promise<void>;
  isDeployHeld: () => boolean;
  readStatusRecord: () => RefreshOutcome | null;
  runPreflight: () => Promise<PreflightCheckResult>;
}

/** What the two tool handlers in `src/restate/tools.ts` read once AII-683 lands. */
export interface KgRefreshToolDeps {
  kgSourceRepo: string;
  isDeployHeld: () => boolean;
  /** True when both the runner callback URL and the token secret are set. */
  callbackConfigured: () => boolean;
  /** True when a project mapping exists for the KG source repo. */
  mappingExists: () => boolean;
  /** Free bytes on the KG data volume. */
  freeBytes: () => number;
  runPreflight: () => Promise<PreflightCheckResult>;
  /** Records a failed preflight as the last refresh, as `trigger()` does today. */
  persistPreflightFailure: (result: PreflightCheckResult) => void;
  readStatusRecord: () => RefreshOutcome | null;
  /** Reads the stamp of the graph that serves now; `null` when none can be read. */
  readServedStamp: () => Promise<string | null>;
}

export function findKgMapping(kgSourceRepo: string) {
  return Object.entries(getMappings()).find(([, m]) => `${m.owner}/${m.repo}` === kgSourceRepo);
}

/** The backend a kg-refresh run uses, resolved one time by the workflow's `reserve` step (the journaled result is the record).
 *  Rule: runner mode (`local`, `gha`, `fly`) wins, else the KG page's Backend setting (default: Fly when configured, else
 *  GitHub Actions). Fly without configuration falls back to GitHub Actions (retrying cannot configure Fly). */
export function resolveKgExecutionMode(fly: Pick<AppConfig, "flySessionsToken" | "flySessionsApp">, baseMode = false): KgBackendResolution {
  const flyConfigured = !!(fly.flySessionsToken && fly.flySessionsApp);
  const resolved = resolveKgBackend(getRunnerMode().mode, getKgExecutionMode(flyConfigured), flyConfigured);
  if (baseMode && resolved.mode === "github-actions") throw new TerminalError("base-mode-needs-fly-or-local");
  return resolved;
}

/** Builds the dispatch the workflow calls inside `ctx.run`: a lookup in the sender table keyed by the journaled
 *  `executionMode`. An unknown mode is a definitive `rejected`, since a throw would retry a value that cannot change. */
export function createKgRefreshDispatch(input: KgRefreshProductionInput): (dispatch: KgDispatchInput) => Promise<KgDispatchResult> {
  const runRepo = input.source?.runRepo ?? input.kgSourceRepo;
  const senders = createKgRefreshSenders({
    // Inherit from the live config: a spread would read every getter once and freeze the Fly values at boot.
    config: Object.create(input.config, { kgSourceRepo: { value: runRepo, enumerable: true } }) as AppConfig,
    getInstallationToken: input.getInstallationToken,
    getScopedInstallationToken: input.getScopedInstallationToken,
    mintToken: input.mintToken,
    fetchDefaultBranch: input.fetchDefaultBranch,
    resolveRunnerImage: input.resolveRunnerImage,
    resolveWorkflowCapabilities: input.resolveWorkflowCapabilities ?? resolveWorkflowCapabilities,
    postWorkflowDispatch: input.postWorkflowDispatch,
    keptMachineFly: input.keptMachineFly,
    startLocalRunnerContainer: input.startLocalRunnerContainer,
  });
  return async (dispatch) => {
    const send = (senders as Record<string, KgRefreshSender | undefined>)[dispatch.executionMode];
    if (!send) return { outcome: "rejected", jobId: null, executionMode: dispatch.executionMode, reason: `unknown execution mode ${dispatch.executionMode}` };
    return send(dispatch);
  };
}

export function createProductionKgRefreshServices(
  input: KgRefreshProductionInput,
): { services: RestateService[]; toolDeps: KgRefreshToolDeps } {
  const { config } = input;
  const runRepo = input.source?.runRepo ?? input.kgSourceRepo;
  const baseMode = input.source?.mode === "base";
  const freeBytes = () => defaultFreeBytes(DATA_ROOT);
  /** The slug of the project this refresh runs under, picked once inside the journaled `resolve` step. */
  const baseRunProjectSlug = (): string => {
    const picked = pickKgRunProject(getMappings());
    if (!picked) throw new TerminalError("kg-no-projects");
    return `${picked.owner}/${picked.repo}`;
  };

  const rail: KgRailDeps = {
    sidecar: input.sidecar,
    githubAppId: config.githubAppId,
    githubAppPrivateKey: config.githubAppPrivateKey,
    kgSourceRepo: runRepo,
    dataRoot: DATA_ROOT,
    kgDir: KG_DIR,
    sidecarMcpUrl: SIDECAR_MCP_URL,
    canaryDeadlineMs: CANARY_DEADLINE_MS,
    canaryRetryMs: CANARY_RETRY_MS,
    mintToken: input.mintToken,
    fetchTarball: input.fetchTarball,
    fetchDefaultBranch: input.fetchDefaultBranch,
    fetchSnapshotCommitSha: input.fetchSnapshotCommitSha,
    materialize: input.materialize,
    mcpToolCall: input.mcpToolCall,
    persistSnapshotSha: defaultPersistSnapshotSha,
    loadSnapshotSha: defaultLoadSnapshotSha,
    mergePullRequestFn: input.mergePullRequestFn,
    closePullRequestFn: input.closePullRequestFn,
    getPullRequestStateFn: input.getPullRequestStateFn,
    deleteBranchFn: input.deleteBranchFn,
    postPrCommentFn: input.postPrCommentFn,
    postOrUpdateStickyCommentFn: input.postOrUpdateStickyCommentFn,
    setCommitStatusFn: input.setCommitStatusFn,
  };
  const readLiveStamp = async () => readServedStamp(rail, await getServedNamespace());

  // dispatch_log ids are numeric; the workflow keys its row by dispatch id string.
  const findJobId = input.findJobId ?? findLogIdByDispatchId;

  const deps: KgRefreshWorkflowDependencies = {
    rail,
    stardog: createStardogClient(),
    dataRoot: DATA_ROOT,
    stardogPollMs: 30_000,
    kgSourceRepo: runRepo,
    mintRunTokens: ({ dispatchId, ttlSeconds }, record) => {
      if (!config.runnerTokenSecret) throw new Error("RUNNER_TOKEN_SECRET is not configured");
      // Base mode mints for the project the `resolve` step journaled, never a fresh pick.
      const repository = baseMode ? record?.repo : runRepo;
      if (!repository) throw new Error("base-mode kg-refresh has no run project");
      const mappingTeamKey = findKgMapping(repository)?.[0];
      if (mappingTeamKey === undefined) throw new Error(`no project mapping found for kgSourceRepo=${repository}`);
      // mintLaunchTokens clears the dispatch's unconsumed rows first, so a replay re-mints for the same dispatch id.
      const minted = mintLaunchTokens({
        issueId: "kg-refresh", mappingTeamKey, phase: "kg-refresh", dispatchId, ttlSeconds,
        secret: config.runnerTokenSecret, repository,
      });
      return {
        runToken: minted.runToken,
        progressToken: minted.runProgressToken,
        publicationToken: minted.runPublicationToken!,
      };
    },
    dispatch: createKgRefreshDispatch(input),
    buildEnvelope: (run, issueIdentifier, record) => {
      const settings = getOrchestratorSettings();
      const kgSourcesYml = settings.kgSourcesYml;
      // Base mode builds the envelope for the project the `resolve` step journaled, never a fresh pick.
      const repository = baseMode ? record?.repo : runRepo;
      if (!repository) throw new Error("base-mode kg-refresh has no run project");
      return buildKgRefreshRunConfig({
        ...(kgSourcesYml ? { kgSourcesYml } : {}),
        kgSourceRepo: repository,
        issueIdentifier,
        runnerCallbackUrl: config.runnerCallbackBaseUrl ?? undefined,
        dependencyTokenScope: baseMode ? "installation" : findKgMapping(repository)?.[1]?.dependencyTokenScope ?? undefined,
        ...(baseMode && input.source?.mode === "base"
          ? {
            ...input.source, kgBaseMode: true as const,
            kgCodeRepo: repository,
            // Read at envelope time so a label stored after boot applies to the next refresh.
            kgGraphLabel: settings.kgGraphLabel?.trim() || input.source.kgGraphName,
            ...(run.baseline ? { baseline: run.baseline } : {}),
          }
          : {}),
        dryRun: run.dryRun,
        kgSourceRef: run.kgSourceRef,
      });
    },
    // Idempotent on dispatch_id: a replay after a crash between the insert and the journal write reuses the row.
    resolveDispatchRecord: (dispatchId) => {
      const executionMode = (input.resolveExecutionMode ?? (() => resolveKgExecutionMode(config, baseMode).mode))();
      if (baseMode && executionMode === "github-actions") throw new TerminalError("base-mode-needs-fly-or-local");
      const repo = baseMode ? baseRunProjectSlug() : parseKgSourceRepo(runRepo).fullName;
      return { dispatchId, issueId: "kg-refresh", phase: "kg-refresh", repo, executionMode };
    },
    resolveFlyApp: () => config.flySessionsApp,
    recordDispatchRow: recordKgDispatchRow,
    deriveMachineNonce: (dispatchId, attempt) => deriveMachineNonce(config.runnerTokenSecret ?? "", dispatchId, attempt),
    armMachineNonce: (dispatchId, attempt) => {
      const jobId = findJobId(dispatchId);
      if (jobId === undefined) throw new Error(`no dispatch_log row for ${dispatchId}; reserve must run first`);
      setJobMachineNonce(jobId, deriveMachineNonce(config.runnerTokenSecret ?? "", dispatchId, attempt));
    },
    recordDispatchDetails: input.recordDispatchDetails ?? recordKgDispatchDetails,
    closeJobLog: (jobId, status, conclusion) => {
      const id = findJobId(jobId);
      if (id === undefined) return;
      input.updateJobStatus(id, status, conclusion);
    },
    markJobHeld: (jobId) => {
      const id = findJobId(jobId);
      if (id === undefined) return;
      markJobAwaitingDecision(id);
    },
    reopenHeldJob: (jobId) => {
      const id = findJobId(jobId);
      if (id === undefined) return;
      reopenHeldJobRow(id);
    },
    getWorkflowRunStatus: input.getWorkflowRunStatus,
    findRunByTitle: input.findRunByTitle,
    cancelWorkflowRun: input.cancelWorkflowRun,
    readMachineRun: (executionMode, jobId) => readBackendRun(config, executionMode, jobId),
    stopMachineRun: (executionMode, jobId, keep) => stopBackendRun(config, executionMode, jobId, { keep }),
    // A served refresh (AII-2532). The readers are bound to this orchestrator's Fly config; the
    // serve input carries the sidecar identity key. Absent, a marked dispatch never occurs.
    ...(input.restateIdentityKey ? { serve: { identityKey: input.restateIdentityKey } } : {}),
    runnerRegistration: (executionMode, jobId) => servedRunnerReaders(
      executionMode === "fly-machines" ? "fly-machines" : "local-docker",
      jobId,
      () => config,
    ),
    removeRunnerDeployment: (deploymentId) => removeDeployment(deploymentId),
    kgRefreshReportFrom,
    markStarted: (dispatchId) => {
      // The row stays `dispatched` until the runner registers; the `runner-started` step corrects
      // it, so a held refresh can move to `awaiting_decision` (AII-2532).
      const job = getJobByDispatchId(dispatchId);
      if (job?.status === "dispatched") updateJobStatus(job.id, "running");
    },
    persistLastRefresh: input.persistLastRefresh,
    readServedStamp: readLiveStamp,
    onOutcome: (kind, outcome, meta) => {
      // Returned so the workflow's `outcome` step awaits (and retries) the notification.
      return Promise.resolve(input.handleKgRefreshOutcome(kind, {
        ...(meta.failureCode ? { failureCode: meta.failureCode } : {}),
        ...(kind === "failure" ? { failureReason: outcome.detail } : {}),
        ...(meta.timedOut ? { timedOut: true } : {}),
        ...(meta.dispatchId ? { dispatchId: meta.dispatchId } : {}),
      }));
    },
  };

  const toolDeps: KgRefreshToolDeps = {
    kgSourceRepo: runRepo,
    isDeployHeld: input.isDeployHeld,
    callbackConfigured: () => Boolean(config.runnerCallbackBaseUrl && config.runnerTokenSecret),
    mappingExists: () => baseMode ? pickKgRunProject(getMappings()) !== null : findKgMapping(runRepo) !== undefined,
    freeBytes,
    runPreflight: input.runPreflight,
    persistPreflightFailure: (result) => {
      input.persistLastRefresh({
        ok: false,
        at: result.checkedAt,
        gate: "preflight",
        detail: result.results
          .filter((r) => !r.ok)
          .map((r) => `${r.repo} — ${r.grant} — HTTP ${r.status}${r.hint ? ` — ${r.hint}` : ""}`)
          .join("\n"),
        stampBefore: null,
        stampAfter: null,
      });
    },
    readStatusRecord: input.readStatusRecord,
    readServedStamp: readLiveStamp,
  };

  return {
    services: [createKgRepo({ workflowName: "KgRefresh", baseMode }), createFlyMachineProfile(buildFlyMachineProfileDeps()), createGhaRunProfile(), createKgRefreshWorkflow(deps), createPipelineSchedule({ pipelines: { "kg-refresh": createKgRefreshSchedulePipeline(runRepo, baseMode ? { time: "23:30", zone: "America/Denver" } : undefined) } }), createKgSidecarHealth({ probe: probeKgSidecarIfUnavailable })],
    toolDeps,
  };
}

/**
 * Binds the profile object's Fly calls to `getFlySessionsConfig()`, read at call time. When either is unset
 * the object still registers (boot stays non-fatal) and a handler that needs Fly fails when it runs.
 */
export function buildFlyMachineProfileDeps(): FlyMachineProfileDeps {
  // `appOf` picks the per-call app override out of the arguments; the accessor's app is the fallback.
  const bound = <A extends unknown[], R>(fn: (token: string, app: string, ...args: A) => Promise<R>, appOf: (args: A) => string | undefined) => async (...args: A): Promise<R> => {
    const { token, app } = getFlySessionsConfig();
    const useApp = appOf(args) ?? app;
    if (!token || !useApp) throw new Error("FLY_SESSIONS_TOKEN + FLY_SESSIONS_APP are not configured");
    return fn(token, useApp, ...args);
  };
  return {
    fly: {
      getMachine: bound((t, a, id: string) => getMachine(t, a, id), () => undefined),
      clearMachineEnv: bound(
        (t, a, id: string, metadata?: Record<string, string>, settle?: SettleOptions, _app?: string) => clearMachineEnv(t, a, id, metadata, settle),
        (args) => args[3],
      ),
      destroyMachine: bound((t, a, id: string, _app?: string) => destroyMachine(t, a, id), (args) => args[1]),
    },
  };
}

// ---------------------------------------------------------------------------
// Ingress client
// ---------------------------------------------------------------------------

/** `accepted` carries the handler's JSON result when it returned one (an empty 2xx body has none). */
export type KgIngressResult<T = undefined> =
  | { readonly status: "accepted"; readonly value?: T }
  | { readonly status: "conflict"; readonly error?: string }
  | { readonly status: "not-found" }
  | { readonly status: "unavailable" };

export interface KgRefreshIngressClient {
  report(triggerId: string, body: KgRefreshReportBody, opts?: { idempotencyKey?: string }): Promise<KgIngressResult<{ status: "accepted" | "duplicate" }>>;
  progress(triggerId: string, step?: Step): Promise<KgIngressResult>;
  cancel(triggerId: string, reason: string): Promise<KgIngressResult>;
  status(triggerId: string): Promise<KgIngressResult<KgRefreshStatusResult>>;
  repoStatus(slug: string): Promise<KgIngressResult<{ triggerId: string; startedAt: number } | null>>;
  /** Hands a PR-check dry-run to the `KgRepo` object: it runs now (`{ triggerId }`) or is held (`{ queued }`). */
  enqueueDryRun(
    slug: string,
    entry: KgRepoEnqueueInput,
    opts?: { idempotencyKey?: string },
  ): Promise<Exclude<KgIngressResult<KgRepoEnqueueResult>, { readonly status: "not-found" }>>;
  /** Drops a closed PR's held dry-run head. */
  forgetPr(slug: string, pr: KgRepoPrInput): Promise<KgIngressResult>;
}

export interface KgRefreshIngressClientDeps {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const INGRESS_TIMEOUT_MS = 10_000;

/** The handler's `TerminalError` text: the ingress answers `{ code, message }`, which `HttpCallError.message` wraps. */
function handlerErrorText(err: InstanceType<typeof restateClients.HttpCallError>): string {
  try {
    const parsed = JSON.parse(err.responseText) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message) return parsed.message;
  } catch {
    // Not JSON: fall back to the raw text.
  }
  return err.responseText || err.message;
}

/** Real client for the Restate ingress, on the SDK's typed client. Never throws: a connection error or timeout resolves `unavailable`. */
export function createKgRefreshIngressClient(
  baseUrl: string = RESTATE_INGRESS_BASE_URL,
  deps: KgRefreshIngressClientDeps = {},
): KgRefreshIngressClient {
  const ingress = restateClients.connect({ url: baseUrl, ...(deps.fetchImpl ? { fetch: deps.fetchImpl } : {}) });
  const timeout = deps.timeoutMs ?? INGRESS_TIMEOUT_MS;
  const callOpts = <I, O>(idempotencyKey?: string) => restateClients.rpc.opts<I, O>({ timeout, ...(idempotencyKey ? { idempotencyKey } : {}) });

  const refresh = (triggerId: string) => ingress.workflowClient<KgRefreshDefinition>({ name: "KgRefresh" }, triggerId);
  const repo = (slug: string) => ingress.objectClient<KgRepoDefinition>({ name: "KgRepo" }, slug);

  /** 404 is `not-found` for the workflow only; 409 is `conflict` where the caller asked for it. */
  async function invoke<T = undefined>(
    call: () => PromiseLike<unknown>,
    statuses: { notFound?: boolean; conflict?: boolean; conflictText?: boolean } = {},
  ): Promise<KgIngressResult<T>> {
    try {
      const value = await call();
      // `T` is the caller's declared result; a handler returning nothing yields no `value`.
      return value === undefined ? { status: "accepted" } : { status: "accepted", value: value as T };
    } catch (err) {
      if (err instanceof restateClients.HttpCallError) {
        if (statuses.notFound && err.status === 404) return { status: "not-found" };
        if (statuses.conflict && err.status === 409) return statuses.conflictText ? { status: "conflict", error: handlerErrorText(err) } : { status: "conflict" };
      }
      return { status: "unavailable" };
    }
  }

  return {
    report: async (triggerId, body, opts): Promise<KgIngressResult<{ status: "accepted" | "duplicate" }>> => {
      const result = await invoke<{ status: "accepted" | "duplicate"; fingerprint?: string }>(() => refresh(triggerId).report(body, callOpts(opts?.idempotencyKey)), { notFound: true, conflict: true });
      if (result.status === "accepted" && body.usage && !result.value?.fingerprint) return { status: "unavailable" };
      if (result.status === "accepted" && result.value?.fingerprint &&
          result.value.fingerprint !== ownedRunReportFingerprint(body)) return { status: "conflict" };
      return result;
    },
    progress: (triggerId, step) => invoke(() => refresh(triggerId).progress(step ? { step } : {}, callOpts()), { notFound: true }),
    cancel: (triggerId, reason) => invoke(() => refresh(triggerId).cancel({ reason }, callOpts()), { notFound: true, conflict: true, conflictText: true }),
    status: (triggerId) => invoke<KgRefreshStatusResult>(() => refresh(triggerId).status(callOpts()), { notFound: true }),
    repoStatus: (slug) => invoke<{ triggerId: string; startedAt: number } | null>(() => repo(slug).status(callOpts())),
    enqueueDryRun: (slug, entry, opts) =>
      invoke<KgRepoEnqueueResult>(() => repo(slug).enqueueDryRun(entry, callOpts(opts?.idempotencyKey))) as ReturnType<KgRefreshIngressClient["enqueueDryRun"]>,
    forgetPr: (slug, pr) => invoke(() => repo(slug).forgetPr(pr, callOpts())),
  };
}

export type { KgRepoTriggerResult };
