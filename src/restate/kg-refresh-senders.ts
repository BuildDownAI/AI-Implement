/** The three KG refresh senders (AII-1148): one per backend, one signature. A sender starts the run and
 * returns what it learned; it writes nothing to SQLite, because the workflow projects the journaled result
 * to the row. Every sender is a plain function that never calls `ctx` — the workflow calls it inside
 * `ctx.run`. The machine nonce arrives in the input and is never returned, so it stays out of the journal.
 * The kg-refresh form of the backend-selected deps in `planning-run-production.ts`. */
import type { AppConfig } from "../index.js";
import { parseKgSourceRepo } from "../deploy.js";
import { buildKgRefreshGhaDispatchBody, buildPrivateKgRefreshGhaDispatchBody, postWorkflowDispatch } from "../github.js";
import { buildSessionMachineConfig, generateSessionToken, guestSize } from "../fly-machines.js";
import type { LocalRunnerServeInput, startLocalRunnerContainer } from "../local-docker.js";
import type { getInstallationToken, getScopedInstallationToken } from "../github-app-auth.js";
import { RunnerImageNotAllowedError, flyRunnerImage, type resolveRunnerImageForDispatch } from "../repo-image.js";
import { encodeRunConfig, type RunConfigV1 } from "../run-config.js";
import type { resolveWorkflowCapabilities } from "../workflow-probe.js";
import type { KgRailDeps } from "../kg-refresh-rail.js";
import { DURABLE_UNTIL_KEY, type FlyMachineProfileConfig } from "./fly-machine-profile.js";
import { KG_REFRESH_WORKFLOW_FILE, launchKeptMachine, syncRowToMachineNonce, type KeptMachineFly } from "./kg-refresh-production.js";
import type { KgDispatchResult } from "./kg-refresh-workflow.js";

export interface KgRefreshSendInput {
  envelope: RunConfigV1;
  tokens: { runToken: string; progressToken: string; publicationToken: string };
  dispatchId: string;
  machine: FlyMachineProfileConfig;
  /** The GitHub Actions job timeout from `GhaRunProfile`; null off GitHub Actions. */
  jobTimeoutMinutes: number | null;
  /** The kept machine from `FlyMachineProfile.claim`; null when none is kept. */
  machineId: string | null;
  /** The derived machine nonce the workflow already armed on the row; null for GitHub Actions. */
  machineNonce: string | null;
  /** Serve the runner as a Restate service (AII-2531); absent keeps the callback path. */
  serve?: LocalRunnerServeInput;
}

/**
 * A served refresh does not exit by itself. This backstop is the 4 hours of a refresh plus one
 * day, stamped on every Fly launch so the reaper can destroy a machine whose launch answer was lost.
 */
export const KG_REFRESH_SERVE_BACKSTOP_MS = (4 + 24) * 60 * 60 * 1000;

export type KgRefreshSender = (input: KgRefreshSendInput) => Promise<KgDispatchResult>;
export type KgExecutionMode = "fly-machines" | "local-docker" | "github-actions";

export interface KgRefreshSenderDeps {
  config: Pick<AppConfig,
    "githubAppId" | "githubAppPrivateKey" | "flySessionsToken" | "flySessionsApp" | "flySessionsRegion"
    | "localRunnerImage" | "localRunnerOrchestratorUrl" | "runnerCallbackBaseUrl" | "healthPort"
    | "sessionImage" | "runnerImageExplicit" | "kgSourceRepo">;
  getInstallationToken: typeof getInstallationToken;
  mintToken: KgRailDeps["mintToken"];
  fetchDefaultBranch: (token: string, owner: string, repo: string) => Promise<string | null | undefined>;
  resolveRunnerImage: typeof resolveRunnerImageForDispatch;
  resolveWorkflowCapabilities: typeof resolveWorkflowCapabilities;
  postWorkflowDispatch: typeof postWorkflowDispatch;
  keptMachineFly: () => KeptMachineFly;
  startLocalRunnerContainer: typeof startLocalRunnerContainer;
  /** Mints the boot token scoped to the KG source repository alone (AII-990). */
  getScopedInstallationToken: typeof getScopedInstallationToken;
}

export function createKgRefreshSenders(deps: KgRefreshSenderDeps): Record<KgExecutionMode, KgRefreshSender> {
  const { config } = deps;

  const sourceRepo = (input: KgRefreshSendInput) => {
    // Base mode runs under the project the `resolve` step journaled; the boot key is not a repository.
    if (input.envelope.kgBaseMode === true) return parseKgSourceRepo(input.envelope.kgCodeRepo);
    if (!config.kgSourceRepo) throw new Error("KG_SOURCE_REPO not configured");
    return parseKgSourceRepo(config.kgSourceRepo);
  };

  /** The token a Fly or local runner boots with, scoped to the KG repository alone (AII-990). A failure aborts
   *  the launch; there is deliberately no fallback to the installation-wide control-plane token. */
  const repoBootToken = async (repo: { owner: string; repo: string }): Promise<string> => {
    const scoped = await deps.getScopedInstallationToken(config.githubAppId, config.githubAppPrivateKey, repo.owner, { repositories: [repo.repo] });
    return scoped.token;
  };

  const requireNonce = (input: KgRefreshSendInput): string => {
    if (input.machineNonce === null) throw new Error("[kg-refresh] machineNonce is required for a machine backend");
    return input.machineNonce;
  };

  const flyMachines: KgRefreshSender = async (input) => {
    const executionMode = "fly-machines";
    if (input.envelope.agentConfig !== undefined || input.envelope.credentials?.modelAuthGrant !== undefined) {
      console.error("[kg-refresh] refused: a KG refresh envelope carries model authentication");
      return { outcome: "rejected", jobId: null, executionMode, reason: "envelope carries model authentication" };
    }
    if (!config.flySessionsToken || !config.flySessionsApp) {
      // A definitive rejection: retrying cannot configure the app, and the workflow ends the run dispatch_rejected.
      console.error("[kg-refresh] fly-machines execution path selected but FLY_SESSIONS_TOKEN + FLY_SESSIONS_APP are not configured");
      return { outcome: "rejected", jobId: null, executionMode, reason: "FLY_SESSIONS_TOKEN or FLY_SESSIONS_APP is not configured" };
    }
    const machineNonce = requireNonce(input);
    const repo = sourceRepo(input);
    // Narrow mint first: a failure aborts the launch with no fallback to the broad token.
    const bootToken = await repoBootToken(repo);
    const baseMode = input.envelope.kgBaseMode === true;
    const defaultBranch = baseMode ? "main" : (await deps.fetchDefaultBranch(
      await deps.getInstallationToken(config.githubAppId, config.githubAppPrivateKey, repo.owner), repo.owner, repo.repo,
    )) ?? "main";
    const sessionToken = generateSessionToken();
    const extraEnv: Record<string, string> = {
      AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig(input.envelope),
      ...(baseMode ? { AI_IMPLEMENT_WORKSPACE_MODE: "kg-base" } : {}),
    };
    // Fly only: a stamped orchestrator boots its paired runner image. The fallback uses the
    // same value because an implicit default resolves to undefined; a resolved override is
    // left untouched.
    const flyDefaultImage = flyRunnerImage(config.sessionImage);
    let flySessionImage: string;
    try {
      flySessionImage = baseMode ? flyDefaultImage : (await deps.resolveRunnerImage({
        owner: repo.owner,
        repo: repo.repo,
        token: bootToken,
        defaultImage: flyDefaultImage,
        runnerImageExplicit: config.runnerImageExplicit,
      })) ?? flyDefaultImage;
    } catch (err) {
      if (err instanceof RunnerImageNotAllowedError) return { outcome: "rejected", jobId: null, executionMode, reason: "runner image not allowed" };
      throw err;
    }
    // Serve only on the paired runner image: a KG repository can pin an older image with no
    // `kg-refresh` row, which would start a build pipeline. That launch keeps the callback path.
    const serveForLaunch = input.serve !== undefined && flySessionImage === flyDefaultImage ? input.serve : undefined;
    const machineConfig = buildSessionMachineConfig({
      image: flySessionImage,
      serve: serveForLaunch,
      issueId: "kg-refresh",
      issueIdentifier: input.envelope.issue.identifier,
      issueTitle: "KG ingest",
      issueDescription: "",
      owner: repo.owner,
      repo: repo.repo,
      defaultBranch,
      githubToken: bootToken,
      sessionToken,
      machineNonce,
      phase: "kg-refresh",
      orchestratorUrl: config.runnerCallbackBaseUrl ?? undefined,
      runnerCallbackUrl: config.runnerCallbackBaseUrl ?? undefined,
      runToken: input.tokens.runToken,
      runProgressToken: input.tokens.progressToken,
      runPublicationToken: input.tokens.publicationToken,
      orchestratorApp: process.env.FLY_APP_NAME,
      expectedTtlSeconds: 4 * 60 * 60,
      extraEnv,
      // KG uses env/run tokens, so exclude every app secret, regardless of the global kill switch.
      flyProcessLevelSecrets: true,
      teamSecretNames: [],
      cpuKind: input.machine.cpuKind,
      cpus: input.machine.cpus,
      memoryMb: input.machine.memoryMb,
      region: config.flySessionsRegion ?? undefined,
      teamKey: "kg-refresh",
      purpose: "durable-runner",
      pipeline: "kg-refresh",
      dispatchId: input.dispatchId,
    });
    // A served runner does not exit by itself. The launch stamps the same backstop `release`
    // replaces after each run, so a machine whose launch answer was lost is not kept for ever.
    machineConfig.config.metadata = {
      ...machineConfig.config.metadata,
      [DURABLE_UNTIL_KEY]: String(Math.floor((Date.now() + KG_REFRESH_SERVE_BACKSTOP_MS) / 1000)),
    };
    // Read once, inside the step: this is the app the machine lives in, whatever the accessor says later.
    const app = config.flySessionsApp;
    const launched = await launchKeptMachine(deps.keptMachineFly(), {
      keptMachineId: input.machineId, dispatchId: input.dispatchId, machineConfig, machineNonce,
    });
    // A reused, already-started machine keeps the nonce it was launched with; re-arm the row to it so /api/token matches.
    syncRowToMachineNonce(input.dispatchId, machineNonce, launched.machineNonce);
    console.log(`[kg-refresh] dispatched via Fly (${launched.adopted ? "adopted" : launched.reused ? "reused" : "created"} machine ${launched.machineId})${launched.waitedSeconds ? ` (waited ${launched.waitedSeconds} s for the replace)` : ""} (dispatchId=${input.dispatchId})`);
    // The nonce authenticates the machine to /api/token: the workflow armed it on the row, and it never enters the journaled result.
    return {
      outcome: "accepted",
      runUrl: `https://fly.io/apps/${config.flySessionsApp}/machines/${launched.machineId}`,
      jobId: launched.machineId,
      executionMode,
      machineId: launched.machineId,
      created: launched.created,
      machineSize: guestSize(machineConfig),
      app,
      ...(launched.created && launched.replaced !== undefined && { replaced: launched.replaced }),
      ...(serveForLaunch ? { serve: true as const } : {}),
    };
  };

  const localDocker: KgRefreshSender = async (input) => {
    const executionMode = "local-docker";
    if (input.envelope.agentConfig !== undefined || input.envelope.credentials?.modelAuthGrant !== undefined) {
      console.error("[kg-refresh] refused: a KG refresh envelope carries model authentication");
      return { outcome: "rejected", jobId: null, executionMode, reason: "envelope carries model authentication" };
    }
    if (!config.localRunnerImage) {
      throw new Error(
        "[kg-refresh] local-docker execution path selected but LOCAL_RUNNER_IMAGE is not configured",
      );
    }
    const machineNonce = requireNonce(input);
    const repo = sourceRepo(input);
    const bootToken = await repoBootToken(repo);
    const baseMode = input.envelope.kgBaseMode === true;
    const defaultBranch = baseMode ? "main" : (await deps.fetchDefaultBranch(
      await deps.getInstallationToken(config.githubAppId, config.githubAppPrivateKey, repo.owner), repo.owner, repo.repo,
    )) ?? "main";
    const sessionToken = generateSessionToken();
    const extraEnv: Record<string, string> = {
      AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig(input.envelope),
      ...(baseMode ? { AI_IMPLEMENT_WORKSPACE_MODE: "kg-base" } : {}),
    };
    const localOrchestratorUrl =
      config.localRunnerOrchestratorUrl ??
      config.runnerCallbackBaseUrl ??
      `http://host.docker.internal:${config.healthPort}`;
    const { containerId } = await deps.startLocalRunnerContainer({
      image: config.localRunnerImage,
      issueId: "kg-refresh",
      issueIdentifier: input.envelope.issue.identifier,
      issueTitle: "KG ingest",
      issueDescription: "",
      owner: repo.owner,
      repo: repo.repo,
      defaultBranch,
      githubToken: bootToken,
      sessionToken,
      machineNonce,
      dispatchId: input.dispatchId,
      phase: "kg-refresh",
      orchestratorUrl: localOrchestratorUrl,
      runnerCallbackUrl: config.runnerCallbackBaseUrl ?? undefined,
      runToken: input.tokens.runToken,
      runProgressToken: input.tokens.progressToken,
      runPublicationToken: input.tokens.publicationToken,
      extraEnv,
      serve: input.serve,
    });
    console.log(`[kg-refresh] dispatched via local Docker (dispatchId=${input.dispatchId})`);
    return {
      outcome: "accepted", jobId: containerId, executionMode, machineId: null, created: false,
      ...(input.serve ? { serve: true as const } : {}),
    };
  };

  const githubActions: KgRefreshSender = async (input) => {
    const executionMode = "github-actions";
    if (input.envelope.agentConfig !== undefined || input.envelope.credentials?.modelAuthGrant !== undefined) {
      console.error("[kg-refresh] refused: a KG refresh envelope carries model authentication");
      return { outcome: "rejected", jobId: null, executionMode, reason: "envelope carries model authentication" };
    }
    if (input.envelope.kgBaseMode) return { outcome: "rejected", jobId: null, executionMode, reason: "base-mode-needs-fly-or-local" };
    const repo = sourceRepo(input);
    const encoded = encodeRunConfig(input.envelope);
    const { token } = await deps.mintToken(config.githubAppId, config.githubAppPrivateKey, repo.owner);
    const defaultBranch = await deps.fetchDefaultBranch(token, repo.owner, repo.repo).catch(() => "main");
    let runnerImage: string | undefined;
    try {
      runnerImage = await deps.resolveRunnerImage({
        owner: repo.owner, repo: repo.repo, token,
        defaultImage: config.sessionImage, runnerImageExplicit: config.runnerImageExplicit,
      });
    } catch (err) {
      if (err instanceof RunnerImageNotAllowedError) return { outcome: "rejected", jobId: null, executionMode, reason: "runner image not allowed" };
      throw err;
    }
    const ref = input.envelope.kgSourceRef ?? defaultBranch ?? "main";
    const { supportsRunPublicationToken, supportsPrivateRunConfig } = await deps.resolveWorkflowCapabilities({
      owner: repo.owner, repo: repo.repo, workflowFile: KG_REFRESH_WORKFLOW_FILE, token, ref,
    });
    if (input.jobTimeoutMinutes === null) throw new Error("GitHub Actions dispatch needs jobTimeoutMinutes from GhaRunProfile");
    const kgBodyOpts = {
      runConfig: encoded, runToken: input.tokens.runToken, runProgressToken: input.tokens.progressToken,
      ...(supportsRunPublicationToken ? { runPublicationToken: input.tokens.publicationToken } : {}),
      runnerImage,
      jobTimeoutMinutes: String(input.jobTimeoutMinutes), issueIdentifier: input.envelope.issue.identifier,
    };
    // A strictly capable reader takes the bearers in the private run config; anything else keeps the masked inputs.
    const inputs = supportsPrivateRunConfig === true
      ? buildPrivateKgRefreshGhaDispatchBody({ ...kgBodyOpts, trustedConfig: input.envelope })
      : buildKgRefreshGhaDispatchBody(kgBodyOpts);
    const result = await deps.postWorkflowDispatch({
      token, owner: repo.owner, repo: repo.repo, workflowFile: KG_REFRESH_WORKFLOW_FILE,
      ref, inputs, returnRunDetails: true,
    });
    const outcome = result.outcome ?? (result.success ? "accepted" : "unknown");
    return {
      outcome,
      // GitHub's 4xx response body, bounded; carries no credential.
      ...(outcome === "rejected" && result.error ? { reason: result.error.slice(0, 200) } : {}),
      runId: result.runId,
      runUrl: result.runUrl,
      // The GitHub run id once known; the workflow keys its own job row by dispatch id.
      jobId: result.runId !== undefined ? String(result.runId) : null,
      executionMode,
    };
  };

  return { "fly-machines": flyMachines, "local-docker": localDocker, "github-actions": githubActions };
}
