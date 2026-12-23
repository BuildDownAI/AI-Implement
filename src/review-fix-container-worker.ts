import { decideImplementationSandbox } from "./implementation-launch.js";
import { getFlyProcessLevelSecrets } from "./runner-mode.js";
/** Fresh, attempt-owned containers using the established gap-fill transports (ADR 037). */
import { redactAndCap } from "./pipeline/failure-classification.js";
import { createHash } from "node:crypto";
import { getRetryPolicy } from "./orchestrator-settings.js";
import { getDb } from "./dedup.js";
import { getMappings } from "./config.js";
import { read as readAdmission } from "./dispatch-admission.js";
import { dispatchFlyGapfill, type DispatchFlyGapfillInput } from "./gapfill-launch.js";
import { dispatchLocalGapfill, type DispatchLocalGapfillInput } from "./local-gapfill.js";
import { listMachines } from "./fly-machines.js";
import { findLocalContainerIdByName, inspectLocalContainer, type LocalRunnerServeInput } from "./local-docker.js";
import { readBackendRun, stopBackendRun } from "./backend-run.js";
import { appendLogIfAbsent, getJobByDispatchId, getJobById, getJobByMachineId, setJobMachineId, updateJobStatus } from "./log.js";
import { classifyLaunchError, isManagedProject, prepareManagedDispatch, settleLaunch, type ManagedDispatchDecision } from "./managed-dispatch-auth.js";
import { githubActionsReviewFixWorkerTransport, inMemoryReviewFixWorkerScopeStore, type GithubReviewFixWorkerDeps } from "./review-fix-worker.js";
import type { ReviewFixWorkerPort } from "./review-fix-ports.js";
import type { WorkerExecutionIdentity } from "./review-fix-contract.js";

import type { ModelAuthRuntime } from "./model-auth-runtime.js";

type FlySettings = Pick<DispatchFlyGapfillInput, "flySessionsToken" | "flySessionsApp" | "flySessionsRegion" | "flyOrchestratorApp" | "sessionImage" | "runnerCallbackBaseUrl" | "tenantId" | "anthropicApiKey" | "claudeOAuthToken">;
export interface ContainerReviewFixWorkerDeps {
  modelAuthRuntime?: ModelAuthRuntime;
  credentials: GithubReviewFixWorkerDeps["credentials"];
  callbackInputs: NonNullable<GithubReviewFixWorkerDeps["callbackInputs"]>;
  scopeStore?: GithubReviewFixWorkerDeps["scopeStore"];
  fly: FlySettings;
  local: Pick<DispatchLocalGapfillInput, "image" | "orchestratorUrl" | "anthropicApiKey" | "claudeOAuthToken">;
  /**
   * Opt-in Restate service mode for the launched review fix. Production sets it with the
   * Restate sidecar's identity key, so the runner serves `Runner_<attemptId>.run`; when set,
   * the launch gives the runner its service name and the server's identity key.
   */
  serve?: LocalRunnerServeInput;
  /** Docker names are unique; the array seam also permits conservative duplicate handling. */
  localCandidates?: (name: string) => Promise<readonly string[]>;
  getPullRequestHeadSha?: typeof githubActionsReviewFixWorkerTransport.getPullRequestHeadSha;
}

// Hash the complete ID, including numbered re-admissions. 192 digest bits keep
// names bounded (59 characters) without discarding identity-bearing suffixes.
function containerName(attemptId: string): string {
  return `review-fix-${createHash("sha256").update(attemptId).digest("hex").slice(0, 48)}`;
}

/** Project evidence, never copy error text: bodies can echo tasks and one-shot credentials.
 * Only called after ownership checks confirm a definitive rejection.
 */
function rejectionReason(backend: "fly-machines" | "local-docker", started: boolean, err: unknown): string {
  let phase = "preparation";
  let category = "PREPARATION_FAILED";
  let explanation = "launch preparation failed";
  if (backend === "fly-machines" && started && err instanceof Error) {
    phase = "create";
    const status = /\((\d{3})\)/.exec(err.message)?.[1];
    category = status ? `HTTP_${status}` : "CREATE_REJECTED";
    explanation = status === "401" || status === "403" ? "Fly authorization refused"
      : status === "400" || status === "422" ? "Fly request validation refused"
      : "Fly service refused machine creation";
    // Recognize causes without retaining any backend-supplied values or fields.
    if (status !== "401" && status !== "403" && /image.*(?:not found|unauthorized|invalid)|(?:invalid|unknown) image/i.test(err.message)) {
      explanation = "Fly image validation refused";
    }
  }
  return redactAndCap(`${backend} ${phase} rejected [${category}]: ${explanation}`, 320);
}

export class ContainerReviewFixWorker implements ReviewFixWorkerPort {
  private readonly scopes;
  constructor(private readonly deps: ContainerReviewFixWorkerDeps) {
    this.scopes = deps.scopeStore ?? inMemoryReviewFixWorkerScopeStore();
  }
  prepare: ReviewFixWorkerPort["prepare"] = async (attempt) => {
    await this.scopes.rememberAttempt(attempt.attemptId, attempt.scope);
    return { executionBackend: attempt.executionBackend, ...(attempt.serve === true ? { serve: true } : {}),
      attemptId: attempt.attemptId, scope: attempt.scope, taskText: attempt.taskText, deadlineAt: attempt.deadlineAt };
  };
  launch: ReviewFixWorkerPort["launch"] = async (plan) => {
    const backend = plan.executionBackend;
    if (backend !== "fly-machines" && backend !== "local-docker") return { status: "rejected", reason: "Container worker requires a container backend" };
    // A plan the workflow marked served must reach a runner that serves the Restate call. Without
    // the identity key there is no such runner, so fail closed rather than launch a polling one.
    if (plan.serve === true && !this.deps.serve) return { status: "unknown" };
    let decision: ManagedDispatchDecision = { kind: "legacy" };
    const runtime = this.deps.modelAuthRuntime;
    let started = false;
    let created = false;
    let staged: { id: number; nonce: string; generation: number } | undefined;
    try {
      const admission = readAdmission(plan.attemptId);
      if (!admission || admission.releasedAt !== null || admission.backend !== backend) return { status: "unknown" };
      const teamKey = admission.mappingKey;
      const mapping = getMappings()[teamKey];
      if (!mapping || admission.scope.kind !== "pr" || admission.scope.repository !== plan.scope.repository || `${mapping.owner}/${mapping.repo}` !== admission.scope.repository) return { status: "unknown" };
      // A durable launch intent must be reconciled, never launched again with a new nonce.
      if (getJobByDispatchId(plan.attemptId)) return { status: "unknown" };
      const credential = await this.deps.credentials.resolve(plan.scope);
      if (credential.installationId !== plan.scope.installationId) return { status: "unknown" };
      const tokens = await this.deps.callbackInputs(plan.attemptId);
      // Without a callback URL and result token, the runner cannot report an approvable result.
      if (!tokens.runner_callback_url?.trim() || !tokens.run_token?.trim()) return { status: "unknown" };
      if (isManagedProject(teamKey, plan.attemptId)) {
        if (!runtime) return { status: "unknown" };
        decision = await prepareManagedDispatch({ dispatchId: plan.attemptId, projectKey: teamKey,
          backend, owner: mapping.owner, repo: mapping.repo, workflowFile: mapping.workflowFile }, runtime);
        if (decision.kind === "refuse") return { status: "rejected", reason: `${backend} preparation rejected [MANAGED_REFUSED]: managed dispatch preparation refused` };
        if (decision.kind !== "launch") return { status: "unknown" };
      }
      const runName = containerName(plan.attemptId);
      const issue = { id: `review-fix:${plan.attemptId}`, identifier: `review-fix-${plan.scope.prNumber}`, title: `Review-fix for ${plan.scope.repository}#${plan.scope.prNumber}`, description: plan.taskText };
      const common = { mapping, prNumber: plan.scope.prNumber, githubToken: credential.token, runName, dispatchId: plan.attemptId,
        reviewFix: { version: 1 as const, attemptId: plan.attemptId, installationId: plan.scope.installationId, repository: plan.scope.repository, prNumber: plan.scope.prNumber, deadlineAt: plan.deadlineAt, executionBackend: backend },
        runnerCallbackUrl: tokens.runner_callback_url, runToken: tokens.run_token, runProgressToken: tokens.run_progress_token, runPublicationToken: tokens.run_publication_token, commentInstruction: plan.taskText };
      let jobId: number | undefined;
      const beforeLaunch = (nonce: string, machineSize?: Parameters<typeof appendLogIfAbsent>[0]["machineSize"]) => {
        jobId = appendLogIfAbsent({ issueId: issue.id, issueIdentifier: issue.identifier, issueTitle: issue.title, teamKey, repo: plan.scope.repository, dispatchId: plan.attemptId, admissionGeneration: admission.generation, executionMode: backend, machineNonce: nonce, machineSize, phase: "gap-analysis", computeStartedAt: Date.now() });
        staged = { id: jobId, nonce, generation: admission.generation };
        started = true;
      };
      // The serve variables follow the *plan*, not the composition: a plan replayed from a
      // pre-change journal (or prepared for GitHub Actions) carries no mark, so its runner must
      // keep the polling/callback path even when this deployment can serve.
      const serve = plan.serve === true ? this.deps.serve : undefined;
      let id: string;
      if (backend === "fly-machines") {
        const result = await dispatchFlyGapfill({ implementationSandbox: decideImplementationSandbox({ protectedLaunch: decision.kind === "launch", processLevelSecrets: getFlyProcessLevelSecrets().enabled }), ...this.deps.fly, ...common, ...(serve ? { serve } : {}), issue: { issueId: issue.id, issueIdentifier: issue.identifier, issueTitle: issue.title }, owner: mapping.owner, repo: mapping.repo, issueIdentifier: issue.identifier, scopeKey: teamKey, allTeamKeys: Object.keys(getMappings()), decision,
          runnerCallbackUrl: tokens.runner_callback_url ?? "", runToken: tokens.run_token ?? "", runProgressToken: tokens.run_progress_token ?? "", onBeforeLaunch: (size, n) => beforeLaunch(n, size) });
        id = result.machine.id;
      } else {
        const result = await dispatchLocalGapfill({ ...this.deps.local, ...common, ...(serve ? { serve } : {}), issue, retryPolicy: getRetryPolicy(), ...(decision.kind === "launch" ? { managed: { decision, modelAuthUrl: tokens.runner_callback_url! } } : {}), onBeforeLaunch: beforeLaunch });
        id = result.containerId;
      }
      created = true;
      if (runtime) settleLaunch(decision, "accepted", runtime);
      if (jobId === undefined) return { status: "unknown" };
      setJobMachineId(jobId, id);
      const execution = { backend, runRef: id } as const;
      await this.scopes.rememberExecution(execution, plan.scope);
      console.log(`[review-fix] dispatched via ${backend} (attempt ${plan.attemptId}, run ${id})`);
      return { status: "accepted", execution };
    } catch (err) {
      let status = created ? "unknown" : classifyLaunchError(backend, started, err);
      if (status === "rejected" && staged) {
        const owned = staged;
        try {
          const settled = getDb().transaction(() => {
            const row = getJobById(owned.id);
            const admission = readAdmission(plan.attemptId);
            if (!admission || admission.generation !== owned.generation || admission.backend !== backend
              || !row || row.dispatchId !== plan.attemptId || row.admissionGeneration !== owned.generation
              || row.executionMode !== backend || row.machineNonce !== owned.nonce || row.machineId !== null
              || row.completedAt !== null || (row.status !== "dispatched" && row.status !== "running")) return false;
            // Definite refusal proves no execution was created. The workflow still owns admission release.
            updateJobStatus(row.id, "dispatch-failed", "failure", undefined, { skipAdmissionRelease: true });
            return true;
          }).immediate();
          if (!settled) status = "unknown";
        } catch { status = "unknown"; }
      }
      if (runtime) settleLaunch(decision, created ? "accepted" : status, runtime);
      return status === "rejected" ? { status, reason: rejectionReason(backend, started, err) } : { status };
    }
  };
  reconcile: ReviewFixWorkerPort["reconcile"] = async (attemptId, scope) => {
    try {
      const admission = readAdmission(attemptId);
      const backend = admission?.backend;
      if (!admission || (backend !== "fly-machines" && backend !== "local-docker")) return { status: "unknown" };
      const row = getJobByDispatchId(attemptId);
      if (!row?.machineNonce || row.admissionGeneration !== admission.generation || row.executionMode !== backend) return { status: "unknown" };
      let id = row.machineId;
      if (!id) {
        const name = containerName(attemptId);
        const candidates = backend === "fly-machines"
          ? (await listMachines(this.deps.fly.flySessionsToken, this.deps.fly.flySessionsApp)).filter(m => m.name === name).map(m => m.id)
          : await (this.deps.localCandidates ?? (async (n) => { const found = await findLocalContainerIdByName(n); return found ? [found] : []; }))(name);
        if (candidates.length !== 1) return { status: "unknown" };
        id = candidates[0];
        setJobMachineId(row.id, id);
      }
      const execution = { backend, runRef: id } as const;
      await this.scopes.rememberExecution(execution, scope);
      return { status: "found", execution };
    } catch { return { status: "unknown" }; }
  };
  inspectTerminal: ReviewFixWorkerPort["inspectTerminal"] = async (execution) => {
    if (execution.backend !== "fly-machines" && execution.backend !== "local-docker") return { reached: false };
    try {
      // Snapshot ownership before the asynchronous backend read; recheck every binding on settlement.
      const owned = getJobByMachineId(execution.runRef);
      let exit: number | null;
      if (execution.backend === "fly-machines") {
        const read = await readBackendRun(this.deps.fly, execution.backend, execution.runRef);
        if (read.state !== "ended") return { reached: false };
        exit = read.exit?.exitCode ?? null;
      } else {
        try {
          const read = await inspectLocalContainer(execution.runRef);
          // A zero exit code can also be reported before Docker has terminated.
          if (read.running || read.status !== "exited") return { reached: false };
          exit = read.exitCode;
        } catch (err) {
          if (!(err instanceof Error && /No such container/i.test(err.message))) return { reached: false };
          exit = null;
        }
      }
      if (!owned) return { reached: false };
      {
        const settled = getDb().transaction(() => {
          const row = getJobById(owned.id);
          const admission = owned.dispatchId ? readAdmission(owned.dispatchId) : null;
          if (!row || !admission || admission.lifecycleOwner.kind !== "restate"
            || admission.lifecycleOwner.attemptId !== owned.dispatchId
            || admission.generation !== owned.admissionGeneration || admission.backend !== execution.backend
            || row.dispatchId !== owned.dispatchId || row.admissionGeneration !== owned.admissionGeneration
            || row.executionMode !== execution.backend || row.machineId !== execution.runRef
            || row.machineNonce !== owned.machineNonce || row.status !== owned.status
            || row.completedAt !== owned.completedAt) return false;
          // Preserve callback outcomes and approval. Transport completion never grants approval or releases admission.
          if (row.completedAt !== null) return true;
          if (!row.machineNonce || (row.status !== "dispatched" && row.status !== "running")) return false;
          updateJobStatus(row.id, exit === 0 ? "completed" : "failed", exit === 0 ? "success" : "failure", undefined, { skipAdmissionRelease: true });
          return true;
        }).immediate();
        if (!settled) return { reached: false };
      }
      if (exit !== 0) return { reached: true, outcome: { status: "failed", reason: "Container review-fix run failed" } };
      const scope = await this.scopes.scopeForExecution(execution);
      if (!scope) return { reached: false };
      const credential = await this.deps.credentials.resolve(scope);
      if (credential.installationId !== scope.installationId) return { reached: false };
      const [owner, repo] = scope.repository.split("/");
      const head = await (this.deps.getPullRequestHeadSha ?? githubActionsReviewFixWorkerTransport.getPullRequestHeadSha)({ token: credential.token, owner, repo, prNumber: scope.prNumber });
      return head && /^[0-9a-f]{40}$/.test(head) ? { reached: true, outcome: { status: "succeeded", outputCommit: head } } : { reached: false };
    } catch { return { reached: false }; }
  };
  cancel: ReviewFixWorkerPort["cancel"] = async (attemptId, execution: WorkerExecutionIdentity) => {
    if (execution.backend !== "fly-machines" && execution.backend !== "local-docker") return { status: "unknown" };
    try {
      const row = getJobByMachineId(execution.runRef);
      if (row && row.dispatchId !== attemptId) return { status: "unknown" };
      const acknowledged = await stopBackendRun(this.deps.fly, execution.backend, execution.runRef);
      // A stop acknowledgement is not proof of termination. Only the subsequent read can settle bookkeeping.
      await this.inspectTerminal(execution);
      return { status: acknowledged ? "cancelled" : "unknown" };
    }
    catch { return { status: "unknown" }; }
  };
}
