// Must stay first: sets RESTATE_LOGGING before the Restate SDK loads and reads it (AII-1189).
import "./restate/log-level-boot.js";
import { buildClaudeReviewRepairInput } from "./claude-review-start.js";
import { createClaudeReviewRepair, claudeReviewRepairClient } from "./restate/claude-review-repair.js";
import { createClaudeReviewStart, claudeReviewStartClient } from "./restate/claude-review-start.js";
import { createMergeCapture, createMergeCaptureSender, mergeCaptureClient } from "./restate/merge-capture.js";
import { capturePrMerge, markCaptureGone } from "./merge-capture.js";
import { handleKgPackageUpload } from "./kg-package-upload.js";
import { DATA_ROOT as KG_PACKAGE_DATA_ROOT } from "./kg-refresh.js";
import { resolveKgRefreshSource, setBootKgRefreshSource, kgRefreshRunRepo, getBootKgRefreshSource } from "./kg-refresh-source.js";
import { getStardogValues } from "./kg-graph-source.js";
import { bindKey, clearKeyBinding } from "./restate/key-binding.js";
import { initKeyBindingsTable } from "./key-bindings.js";
import { checkTrackerWrites } from "./tracker-write-gate.js";
import { buildHealthBody } from "./health-body.js";
import { readDiskSpace } from "./disk-space.js";
import { BEFORE_FIRST_SYNC, getCachedSetupCheckRun, getSetupCheckProgress, runProjectSetupChecks, setupChecksHealthField } from "./setup-checks/index.js";
import { gitHubAppErrorChecks, pointAtSetupChecks, readOnSetupPage, setSetupCheckRecheckSender } from "./setup-checks/recheck.js";
import { createSetupCheckChangeDetector, readSavedSetup } from "./setup-checks/change-detector.js";
import { managedRunConfigFields } from "./managed-dispatch-auth.js";
import { armModelPricesSchedule } from "./restate/model-prices.js";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import http from "node:http";
import crypto from "node:crypto";
import {
  getMappings,
  initMappingsTable,
  resolvePrDispatchBudget,
} from "./config.js";
import type { RepoMapping } from "./config.js";
import { recordReaperAction, markDispatched, closeDb, getDb, getDispatchedRows, deleteDispatched } from "./dedup.js";
import { reconcileDispatched } from "./dedup-reconcile.js";
import { canDispatch, acquireDispatch, type DispatchKind, type AcquireDispatchOutcome } from "./dispatch-gate.js";
import {
  acquire as acquireAdmission,
  count as countAdmissionReservations,
  sweepStaleAdmissions,
  reconcileTerminalCallbackAdmissions,
  read as readAdmission,
  release as releaseAdmission,
  type StaleAdmissionCandidate,
} from "./dispatch-admission.js";
import { reconcileFilesystemFailures } from "./filesystem-ticket-lifecycle.js";
import { dispatchWorkflow, getClaudeReviewPullRequest, postWorkflowDispatch, findWorkflowRunId, getWorkflowRunStatus, findPrForRun, providerDispatchFields, capDispatchFields, skillsRepoDispatchFields, getPullRequestState, buildEnvelopeDispatchInputs, assertPrivateTransportForCredentials, assertExecutionPolicyCapability, postPrComment, listPrComments, defaultFetchSignal, fetchRepoTarball, getRefSha, mergePullRequest, closePullRequest, deleteBranch, postOrUpdateStickyComment, setCommitStatus, cancelWorkflowRun, listAllOpenPullRequests, type DispatchInputs } from "./github.js";
import { resolveWorkflowCapabilities, type WorkflowContract } from "./workflow-probe.js";
import { breakerSetupChecks, surfaceDispatchFailure } from "./dispatch-failure.js";
import { providerConfigFromEnv, ProviderRegistry } from "./providers/index.js";
import { dispatchLocalGapfill } from "./local-gapfill.js";
import { getIssueEnrichment, getLatestDispatchForPr, getLatestPrUrlForIssue, getLatestTeamKeyForIssue, hasPlanningRowNewerThanLatestPr } from "./log.js";
import { listOpenLinksForIssue, type TrackerKind } from "./pr-links.js";
import type { TicketingProvider, FeatureNodeRollUp } from "./providers/types.js";
import type { TicketIssue } from "./providers/types.js";
import { logSkipReasons, rememberCandidates, mappingForProvider, fetchProviderSnapshots, trackerReadChecks, resolveInFlightSiblings, selectIssuesToDispatch, selectFileOverlapDeferrals, getOrFetchPlanningContexts, parseDeclaredFiles } from "./poll-selection.js";
import { pastLessonsQueries } from "./pipeline/past-lessons.js";
import { notify, notifyCompletion, notifyText, notifyKgRefreshOutcome } from "./notify.js";
import type { KgRefreshOutcomeNotification } from "./notify.js";
import { isKgDegraded, onSelfDeployOutcome, postAvailableNotice, postBootNotice, postShutdownNotice, recordShutdown } from "./deploy-notify.js";
import { anonymousImageReadable, availableHeadDeployable, githubImagePublished, refreshAvailability, readStampedTarget, resolveDeployTarget, type SelfDeployTarget, getAvailability } from "./deploy-availability.js";
import { clearDeployHold, getDeployStartedAt, isDeployHeld, setDeployHold } from "./deploy-hold.js";
import { decideAvailabilityAction, getDeployPolicy, getLastActedCommit, setLastActedCommit } from "./deploy-policy.js";
import { canSelfDeploy, createRestateDrainProbes, readKgSourceRepo, parseKgSourceRepo, runSelfDeployFlyctl } from "./deploy.js";
import { selfDeployRecovery, createSelfDeploy, createSelfDeployIngressClient, isActiveSelfDeploy, type SelfDeployClient } from "./restate/self-deploy.js";
import { getInFlightWork } from "./in-flight-work.js";
import { remediateStuckJob } from "./stuck-watchdog.js";
import { finalizeImplementation } from "./implementation-finalize.js";
import type { StuckWatchdogConfig } from "./stuck-watchdog.js";
import { handleAdminRequest } from "./admin.js";
import type { AdminDeps } from "./admin.js";
import { trackerAccounting, type TrackerAccounting } from "./job-accounting.js";
import { initLogTable, appendLog, recordGhaRunCompleted, type MachineSize, countPriorDispatches, completeOrphanedPlanningJobs, attachJobRunIdIfMissing, updateJobRunId, updateJobStatus, updateJobPrUrl, markJobNotified, getInFlightJobs, getInFlightIssueIds, getUnnotifiedTerminalJobs, getClaimedRunIds, suppressStaleNotifications, invalidateNonce, getJobById, getJobByMachineId, getJobByDispatchId, getRecentFailedRunUrls } from "./log.js";
import { listParked, recordDispatchFailure, recordDispatchSuccess, shouldCountFailure, initDispatchBreakerTable, parkIssue, prBudgetParkMessage, isParked, breakerPhaseFor, breakerProject, claimPrBudgetNotice, prBudgetMarker, releasePrBudgetNotice, prBudgetTrackerCommentOwed, markTripNotified, type BreakerSubject } from "./dispatch-breaker.js";
import type { Job, JobStatus } from "./log.js";
import { getInstallationToken, getInstallationId, getAppSlug, getScopedInstallationToken, mintSourceTokenOrJwt, githubTokenSourceBootRequirements, operatorRefreshTokenKey } from "./github-app-auth.js";
import { configureLinearAuthFromEnv } from "./linear-app-auth.js";
import { configureOAuthProviders, isOAuthConfigured, resolveProviders } from "./oauth/providers.js";
import { handleOAuthCallback, handleOAuthLogout, handleOAuthProviders, handleOAuthStart } from "./oauth/routes.js";
import { clearAccessBindingsViaObject } from "./restate/access-binding.js";
import { createProductionBootSetupChecks, createSetupChecksHydration, createSetupChecksIngressClient, productionSetupCheckContext } from "./restate/setup-checks.js";
import { allowlistHasNoAdmin, initAccessEntriesTable } from "./access-entries.js";
import { initAccessAuditTable } from "./access-audit.js";
import { initAuthEventsTable } from "./mcp-auth-events.js";
import { initAccessPageGrantsTable } from "./access-page-grants.js";
import { createModelAuthRoutes } from "./model-auth-routes.js";
import { createAgentConfigAdminDeps, getModelAuthRuntime, type ModelAuthRuntime } from "./model-auth-runtime.js";
import {
  classifyLaunchError,
  ghaLaunchOutcome,
  ghaManagedCredentials,
  isManagedProject,
  prepareManagedDispatch,
  refusalText,
  settleLaunch,
  type ManagedDispatchDecision,
} from "./managed-dispatch-auth.js";
import { readChatGptPlanState, requestChatGptPlanRefresh } from "./restate/chatgpt-plan-account.js";
import { PAIRING_OPERATOR, handlePairingUpload, latestPlanSequence, orchestratorHostId } from "./chatgpt-pairing.js";
import { getAccountProfile } from "./agent-config-store.js";
import { createModelSessionStore } from "./model-session-store.js";
import { createModelSessionKeyProvider } from "./model-session-keys.js";
import { handleTokenRequest } from "./token-vending.js";
import { handleDependencyTokenRequest } from "./dependency-token-vending.js";
import { handlePublicationAuthorityCheck, handlePublicationTokenRequest } from "./publication-token-vending.js";
import { handleReferenceTokenRequest } from "./reference-token-vending.js";
import { handleStatusUpdate, handleStepReport } from "./session-api.js";
import { postStatusComment } from "./status-events.js";
import { buildRunUrl, classifyCompletion, deriveLastSuccessfulStage, monitorFailureCommentPrefix, renderClassification, shouldPostMonitorClassificationComment } from "./completion-classification.js";
import { classifyFlyMachine, classifyLocalContainer, destroyMachineRecorded } from "./backend-run.js";
import { getMachine, listMachines, updateMachine, generateSessionToken, generateMachineNonce, fetchMachineLogs, updateMachineMetadata, readMachineExitCode } from "./fly-machines.js";
import { reconcileRestateMachine, reconcileRestateLocalContainers, isDurableRunnerMachine, safeDestroyMachine, sweepOrphanedMachines } from "./reaper.js";
import type { ReaperHelpers } from "./reaper.js";
import { getRunnerMode, initSettingsTable, resolveExecutionBackend, resolveRunnerCallbackBaseUrl, checkForcedPathEligibility, type ExecutionBackend } from "./runner-mode.js";
import { handleGitHubWebhook, type GitHubEventDependencies, type KgPrCheckConfig } from "./webhook.js";
import { initReconciliationTable } from "./reconciliation.js";
import { runReconciliations, resolvePrMapping } from "./reconcile-merged.js";
import { resolveDefaultRunnerImage, resolveRunnerImageForDispatch, type SessionImageStatus } from "./repo-image.js";
import { getStepRecord, getStepsByJobId, initStepLogTable } from "./step-log.js";
import { getOrchestratorSettings, getFlySessionsConfig, getRetryPolicy, getRepoPromptFiles, getRunnerBackendSource, seedRunnerBackends, refreshRunnerBackendCache, readFlyMachinesViaAdminQuery } from "./orchestrator-settings.js";
import { seedSettingsFromEnv } from "./seed-once-settings.js";
import { handleRunnerReviewPublication, createReviewPublicationIngressClient, handleRunnerPlanningContext, handleRunnerProgress, handleRunnerCycleSummary, handleRunnerResult, resubmitPendingGapFillReviews, ReviewFixIntakeUnavailableError, handleRunnerActivity, handleKgTrackerDataRequest, handleKgScopeRequest, planningDispatchBlockReason } from "./runner-callback.js";
import { CYCLE_SUMMARY_MAX_BYTES } from "./pipeline/cycle-summary.js";
import type { RunnerProgressBody, RunnerResultBody, RunnerActivityBody, ActivityIntakeOutcome } from "./runner-callback.js";
import { mintLaunchTokens, implementationTtlSeconds, type LaunchTokens } from "./runner-tokens.js";
import { SqliteReviewFixAttemptStore } from "./review-fix-attempt-store.js";
import { createReviewFixAdminFacade } from "./review-fix-admin-facade.js";
import { GithubReviewFixWorker, createGithubAppCredentialResolver, reviewFixAttemptStoreScopeStore } from "./review-fix-worker.js";
import { listActiveRestateReviewFixPrs, queueReviewFixCancellationForClosedPr } from "./review-fix-close.js";
import { createReviewFixIngressClient, reviewFixResultIntakeFromForward } from "./restate/review-fix-client.js";
import { appendReviewFixActivityBatch, isReviewFixEvidenceTombstoned } from "./review-fix-evidence.js";
import type { ReviewFixResultMetadataV1, ResultIntakeOutcome } from "./review-fix-contract.js";
import { handleMcpRequest } from "./mcp.js";
import { resolveMemoryProvider, providerUnconfiguredReason, SidecarMemoryProvider, REQUIRED_KG_TOOL_COUNT, BOOT_PROBE_TIMEOUT_MS, probeWithTimeout, sidecarHealthFields, setKgMemoryProvider, getKgMemoryProvider } from "./kg-provider.js";
import type { MemoryProvider } from "./kg-provider.js";
import { parseHealthPort, withRequestErrorBoundary } from "./http-server.js";
import { initMcpOAuthTables, routeMcpOAuth } from "./mcp-oauth.js";
import { preparePlanningLaunch, launchPlanningRun, launchPlanningSession } from "./planning-launch.js";
import { prepareImplementationLaunch, launchImplementationRun, launchImplementationFlySession, launchImplementationLocalSession } from "./implementation-launch.js";
import {
  fetchLocalContainerLogs,
  inspectLocalContainer,
  removeLocalContainer,
  startLocalRunnerContainer,
} from "./local-docker.js";
import { clearPrNotFoundGrace, decideCleanExitOutcome, shouldSkipCompletionNotice, workflowFileForJob } from "./monitor-status.js";
import type { RunPrCandidate, RunPrMatch } from "./monitor-status.js";
import { pickPrForRun } from "./monitor-status.js";
import { type RunCredentialsV1 } from "./run-config.js";
import { resolveBaseBranch, findOpenRollUpPr, resolvePlanningBranch } from "./feature-branch.js";
import { validateIssueBaseBranch, postBranchComment } from "./base-branch.js";
import { runMergeUps, reconcileRollupReviewChildren, clearRollUpHandledMarkersByIdentifier } from "./merge-up.js";
import { runAutoMerges } from "./auto-merge.js";
import { getPendingReviewFixes, listReviewFixEvents, recordReviewFixDispatch, updateReviewFixStatus, shouldSkipReviewFix, acceptReviewFixWebhookEvent, prepareReviewFixTask, previewReviewFixText } from "./review-fix-queue.js";
import { initReviewFixEvidenceTable, sweepExpiredReviewFixEvidence } from "./review-fix-evidence.js";
import { drainCommentGapfillQueue } from "./comment-gapfill-drain.js";
import { sweepOrphanedGapfillRows } from "./comment-gapfill-queue.js";
import { processPendingWorkflowSyncs } from "./workflow-sync-queue.js";
import { listOpenReviewFindings } from "./review-ledger-store.js";
import { sweepUnlinkedPulls } from "./pr-link-sweep.js";
import { detectMergedPrs } from "./poll-merged-prs.js";
import {
  githubActionsWatchdogDecision,
  jobTtlDecision,
  normalizeGithubActionsJobTimeoutMinutes,
} from "./github-actions-watchdog.js";
import { KgSidecar } from "./kg-sidecar.js";
import type { KgRefreshIngressClient } from "./restate/kg-refresh-production.js";
import { createKgRefreshIngressClient } from "./restate/kg-refresh-production.js";
import { RestateSidecar } from "./restate/server.js";
import { handleRestateUiRequest } from "./restate/ui-proxy.js";
import { startRestateEndpoint, register as registerRestateEndpoint, RESTATE_SERVICES } from "./restate/endpoint.js";
import {
  getRestateRetentionDays,
  getVolumeSnapshotRetentionDays,
  RESTATE_RETENTION_DAYS_DEFAULT,
  RESTATE_RETENTION_DAYS_MAX,
  RESTATE_RETENTION_DAYS_MIN,
  setRestateRetentionDays,
  setVolumeSnapshotRetentionDays,
} from "./restate/retention.js";
import { applyVolumeSnapshotRetention, applyVolumeSnapshotRetentionAtBoot } from "./fly-volumes.js";
import { createProductionReviewFixServices } from "./restate/review-fix-production.js";
import { sweepOnRegistered } from "./webhook-redelivery.js";
import { findKgMapping, createKgFindRunByTitle, createProductionKgRefreshServices, bindKeptMachineFly } from "./restate/kg-refresh-production.js";
import { createKgRepo } from "./restate/kg-repo.js";
import { IMPLEMENTATION_CONTEXT_BASE_BRANCH_KEY, IMPLEMENTATION_CONTEXT_BASE_BRANCH_FIELD_VALUE_KEY, IMPLEMENTATION_CONTEXT_RUNNER_MODE_KEY, IMPLEMENTATION_CONTEXT_GROUPING_PARENT_KEY, IMPLEMENTATION_CONTEXT_ISSUE_MODELS_KEY, createProductionImplementationRunServices } from "./restate/implementation-run-production.js";
import { createImplementationAdmissionTerminationHook, createImplementationRunIngressClient } from "./restate/implementation-run-client.js";
import { createProductionPlanningRunServices, PLANNING_CONTEXT_ISSUE_TITLE_KEY, PLANNING_CONTEXT_BRANCH_KEY, PLANNING_CONTEXT_FIELD_VALUE_KEY } from "./restate/planning-run-production.js";
import { PLANNING_CONTEXT_LESSON_QUERIES_KEY } from "./restate/planning-run-workflow.js";
import { createPlanningAdmissionTerminationHook, createPlanningRunIngressClient } from "./restate/planning-run-client.js";
import { setKgRefreshToolDeps, setKgGraphSourceToolDeps, STARDOG_TEST_PAUSE_MS, type KgGraphSourceToolDeps } from "./restate/tools.js";
import { setGithubWebhookToolDeps } from "./restate/tools.js";
import { createStardogClient } from "./stardog-client.js";
import { isRemoteKgStore, KG_DIR } from "./kg-sidecar.js";
import { setKgGraphSource, type KgGraphSource } from "./kg-graph-source.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkPipelineSchedules } from "./restate/pipeline-schedule.js";
import { checkKgSidecarHealth, probeKgSidecarAfterBoot } from "./restate/kg-sidecar-health.js";
import { checkDiskSpace } from "./restate/disk-space.js";
import type { RestateRegisterOutcome, RestateRegisterResult } from "./restate/endpoint.js";
import { resolveReviewProcess } from "./review-process.js";
import { createProductionTrackerExportServices, createTrackerExportIngressClient } from "./restate/tracker-export.js";
import { MAX_PUBLICATION_BYTES, createPostPushReviewPublication, createProductionPostPushReviewPublicationDependencies } from "./restate/post-push-review-publication.js";
import { createLateExternalReviewIngressClient, createLateExternalReviewSubmitHook, createProductionLateExternalReviewServices } from "./restate/late-external-review.js";
import { startOpenRouterCostSweep } from "./openrouter-costs.js";
import { getRestateStatus, restateCanServe, restateCanStartWork, setRestateStatus } from "./restate/status.js";
import type { RestateStatus, RestateRegistrationStatus } from "./restate/status.js";
import { setAdmissionTerminationCheck, setProviderRegistry, setReviewFixAttemptsFacade, openRouterCostCredentialDeps } from "./restate/tools.js";
import { callTool, callToolAsSystem, toolOperation } from "./restate/tools-client.js";
import { makeKgRefresh, migrateLegacyDryRunOutcomes, runKgRefreshPreflight, defaultFetchDefaultBranch, defaultFetchSnapshotCommitSha, defaultMaterialize, defaultMcpToolCall, defaultPersistLastRefresh, defaultLoadLastRefresh } from "./kg-refresh.js";
import type { KgRefreshHandle } from "./kg-refresh.js";
import { beginCycle, isCurrentCycle, getPollStats, parsePollIntervalMs, runWithDeadline } from "./poll-cycle.js";
import { effectiveAccessCode, PLACEHOLDER_ACCESS_CODE } from "./admin-session.js";
import { scrubOperatorLegacyTokens } from "./restate/operator-legacy-scrub.js";

/**
 * The reaper's helper callbacks. The KgRefresh workflow owns kg-refresh rows, so the
 * reaper has no kg-refresh hook (AII-901).
 */
export function makeReaperHelpers(config: AppConfig, registry: ProviderRegistry): ReaperHelpers {
  return {
    resetTicket: async (job) => {
      const provider = await providerForJob(registry, job);
      if (provider) await resetTicket(provider, job);
    },
    postSessionLogs: async (job, context) => {
      const provider = await providerForJob(registry, job);
      if (provider) await postSessionLogs(config, provider, job, context);
    },
    findPrForIssue: async (repo, issueIdentifier) =>
      (await findPrForIssue(config, repo, issueIdentifier))?.url ?? null,
  };
}

// ---------- Configuration ----------

export interface AppConfig {
  githubAppId: string;
  githubAppPrivateKey: string;
  notifyWebhookUrl: string | null;
  notifyType: string;
  adminAccessCode: string | null;
  oauthRedirectBaseUrl: string | null;
  pollIntervalMs: number;
  pollCycleTimeoutMs: number;
  healthPort: number;
  // Fly Machines (optional — only needed if any mapping uses fly-machines mode)
  flySessionsToken: string | null;
  flySessionsApp: string | null;
  flySessionsRegion: string | null;
  flyOrchestratorApp: string | null;
  flyDeployToken: string | null;
  tenantId: string | null;
  sessionImage: string;
  /** Deprecation state of SESSION_IMAGE, used for the startup warning. */
  sessionImageStatus: SessionImageStatus;
  /** True when an explicit orchestrator-wide default image was set (either runner-image env var); drives GHA dispatch forwarding. */
  runnerImageExplicit: boolean;
  /** True when the default image was derived from the `testing` source-branch stamp (no image variable set). */
  runnerImageChannelDefault: boolean;
  anthropicApiKey: string | null;
  claudeOAuthToken: string | null;
  githubWebhookSecret: string | null;
  reaperDryRun: boolean;
  reaperAlertThreshold: number;
  runnerCallbackBaseUrl: string | null;
  runnerTokenSecret: string | null;
  localRunnerImage: string;
  localRunnerOrchestratorUrl: string | null;
  kgSidecarUrl: string | null;
  kgSourceRepo: string | null;
  memoryProviderId: string | null;
  selfDeployTarget: SelfDeployTarget | null; // build-stamped; null when the image carries no stamps
}

export function loadConfig(): AppConfig {
  const required = (key: string): string => {
    const val = process.env[key];
    if (!val) throw new Error(`Missing required env var: ${key}`);
    return val;
  };
  
  const { providers: oauthProviders, dropped: droppedProviders } = resolveProviders(process.env);
  for (const { id, reason } of droppedProviders) console.warn(`[main] ${id} sign-in disabled: ${reason}`);
  
  // Resolved admin-auth posture — now that both access-code and SSO are known.
  const adminAccessCode = effectiveAccessCode(process.env.ADMIN_ACCESS_CODE);
  if (process.env.ADMIN_ACCESS_CODE === PLACEHOLDER_ACCESS_CODE) {
    console.warn("[main] ADMIN_ACCESS_CODE is the published .env.example placeholder, so it is refused. Set a real code, or sign in with SSO.");
  }
  const oauthConfigured = oauthProviders.length > 0; // derive from the list, not the not-yet-seeded singleton
  if (!adminAccessCode && !oauthConfigured) {
    console.warn("[main] admin UI disabled — set ADMIN_ACCESS_CODE and/or configure OAuth providers");
  } else {
    const modes: string[] = [];
    if (oauthConfigured) {
      configureOAuthProviders(oauthProviders);

      modes.push(`SSO (${oauthProviders.map((p) => p.id).join(", ")})`);
    }
    if (adminAccessCode) modes.push("access code");

    console.log(`[main] admin auth: ${modes.join(" + ")}`);
  }

  const oauthRedirectBaseUrl = process.env.OAUTH_REDIRECT_BASE_URL || null;
  if (oauthConfigured && !oauthRedirectBaseUrl) {
    console.warn("[main] OAuth providers configured but OAUTH_REDIRECT_BASE_URL not set — SSO redirect URIs can't be built");
  }
  if (allowlistHasNoAdmin()) {
    console.warn("[main] no admin in the sign-in allowlist — /api/ routes will 403; only addresses in OAUTH_ALLOWED_EMAILS can be admin");
  }

  const notifyWebhookUrl = process.env.NOTIFY_WEBHOOK_URL || null;
  const notifyType = process.env.NOTIFY_TYPE || "slack";

  if (!notifyWebhookUrl) {
    console.warn("[main] NOTIFY_WEBHOOK_URL not set — notifications disabled");
  }

  const githubWebhookSecret = process.env.GITHUB_WEBHOOK_SECRET || null;
  if (!githubWebhookSecret) {
    console.warn("[main] GITHUB_WEBHOOK_SECRET not set — webhook endpoint will reject all requests");
  }

  const callbackResolution = resolveRunnerCallbackBaseUrl(process.env);
  const runnerCallbackBaseUrl = callbackResolution.url;
  if (callbackResolution.source === "local-default") {
    console.log(`[main] RUNNER_CALLBACK_BASE_URL not set — defaulting to ${runnerCallbackBaseUrl} (RUNNER_MODE=local)`);
  }
  const runnerTokenSecret = process.env.RUNNER_TOKEN_SECRET || null;

  // Resolve the default runner image once; main() reads the status for the deprecation warning.
  const defaultRunner = resolveDefaultRunnerImage(process.env);

  if (!runnerCallbackBaseUrl || !runnerTokenSecret) {
    console.warn("[main] runner callback path disabled (RUNNER_CALLBACK_BASE_URL or RUNNER_TOKEN_SECRET not set)");
  }

  if (!configureLinearAuthFromEnv()) {
    console.warn("[main] Configure LINEAR_CLIENT_ID/LINEAR_CLIENT_SECRET or LINEAR_TOKEN_SOURCE=builddown with BUILDDOWN_OIDC_ISSUER/BUILDDOWN_OIDC_CLIENT_ID/BUILDDOWN_OIDC_CLIENT_SECRET — Linear mappings will be skipped (the ProviderRegistry tolerates missing per-provider config)");
  }

  // A builddown-mode orchestrator holds no GitHub App of its own: it reaches GitHub through the
  // BuildDown control plane, so the App pair is not a boot requirement and the OIDC client is.
  // The operator refresh-token key has no own-App value to fall back to here, so one source must be set.
  const builddownTokenSource = process.env.GITHUB_TOKEN_SOURCE === "builddown";
  if (builddownTokenSource) {
    for (const name of githubTokenSourceBootRequirements(process.env)) required(name);
    if (!operatorRefreshTokenKey(process.env)) {
      throw new Error("Missing required env var: OPERATOR_REFRESH_TOKEN_KEY (GITHUB_APP_PRIVATE_KEY fallback is not set)");
    }
  }

  return {
    githubAppId: builddownTokenSource ? process.env.GITHUB_APP_ID ?? "" : required("GITHUB_APP_ID"),
    githubAppPrivateKey: builddownTokenSource ? process.env.GITHUB_APP_PRIVATE_KEY ?? "" : required("GITHUB_APP_PRIVATE_KEY"),
    notifyWebhookUrl,
    notifyType,
    adminAccessCode,
    oauthRedirectBaseUrl,
    pollIntervalMs: parsePollIntervalMs(process.env.POLL_INTERVAL_MS),
    pollCycleTimeoutMs: Number(process.env.POLL_CYCLE_TIMEOUT_MS) || 10 * 60 * 1000,
    healthPort: parseHealthPort(process.env.PORT),
    get flySessionsToken() {
      return getFlySessionsConfig().token;
    },
    get flySessionsApp() {
      return getFlySessionsConfig().app;
    },
    get flySessionsRegion() {
      return getFlySessionsConfig().region;
    },
    flyOrchestratorApp: process.env.FLY_APP_NAME || null,
    flyDeployToken: process.env.FLY_DEPLOY_TOKEN || null,
    tenantId: process.env.CLIENT_SLUG || process.env.FLY_APP_NAME || null,
    sessionImage: defaultRunner.image,
    sessionImageStatus: defaultRunner.sessionImageStatus,
    runnerImageExplicit: defaultRunner.explicit || defaultRunner.channelDefault,
    runnerImageChannelDefault: defaultRunner.channelDefault,
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || null,
    claudeOAuthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN || null,
    githubWebhookSecret,
    reaperDryRun: process.env.REAPER_DRY_RUN === "true",
    reaperAlertThreshold: parseInt(process.env.REAPER_ALERT_THRESHOLD || "10", 10),
    runnerCallbackBaseUrl,
    runnerTokenSecret,
    localRunnerImage: process.env.LOCAL_RUNNER_IMAGE || "ai-implement-runner:local",
    localRunnerOrchestratorUrl: process.env.LOCAL_RUNNER_ORCHESTRATOR_URL || null,
    kgSidecarUrl: process.env.KG_SIDECAR_URL || null,
    kgSourceRepo: readKgSourceRepo(process.env.KG_SOURCE_REPO),
    memoryProviderId: process.env.MEMORY_PROVIDER || null,
    selfDeployTarget: readStampedTarget(process.env),
  };
}

// ---------- Polling logic ----------

type DispatchableIssue = TicketIssue;

/**
 * True when the dispatch is a grouping parent's own closing-work run. Detected by checking
 * whether featureBranchChain ends at the issue itself (providers set this when all AI-Implement
 * children are terminal and the parent's own work can now run on its own feature branch).
 * Used to set groupingParent=true in the run config so the runner can finalize cleanly when
 * the agent produces no changes (Case B: pure container parents like AII-222).
 */
function isGroupingParentDispatch(issue: DispatchableIssue): boolean {
  const chain = issue.featureBranchChain;
  if (!chain || chain.length === 0) return false;
  return chain[chain.length - 1].identifier === issue.identifier;
}

/** Parses a stored PR URL of the shape https://github.com/<owner>/<repo>/pull/<n>. Returns
 *  null for anything else, so a malformed record falls through to "no PR" rather than
 *  throwing and aborting the whole poll tick. */
function parseGitHubPrUrl(url: string): { owner: string; repo: string; prNumber: number } | null {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url);
  if (!m) return null;
  return { owner: m[1]!, repo: m[2]!, prNumber: Number(m[3]) };
}

type PrTarget = { owner: string; repo: string; prNumber: number };

/** Newest open stored implementation link for an issue, or null. listOpenLinksForIssue orders by
 *  ascending id, so the last implementation match is newest. A `roll-up` link belongs to the
 *  parent's feature branch and is never an implementation target. */
function newestOpenImplementationLink(trackerKind: TrackerKind, issueId: string) {
  const links = listOpenLinksForIssue(trackerKind, issueId).filter((link) => link.role === "implementation");
  return links[links.length - 1] ?? null;
}

/** Parses a stored link's `owner/repo` into a PR target, or null when the repository is malformed. */
function targetFromStoredLink(link: { repository: string; number: number }): PrTarget | null {
  const [owner, repo] = link.repository.split("/");
  if (!owner || !repo) return null;
  return { owner, repo, prNumber: link.number };
}

/** Queues a review-fix run for an open PR and marks the issue dispatched, so the next poll tick
 *  does not re-select and re-enqueue it. Both the fallback and the newer-link check route here. */
function routeOpenPrToReviewFix(issue: DispatchableIssue, target: PrTarget): boolean {
  const previousDispatch = getLatestDispatchForPr(target.owner, target.repo, target.prNumber);
  acceptReviewFixWebhookEvent({
    // A poll retry sees the same source dispatch. A new fix run gets a new log id,
    // so an open PR can legitimately be queued again after that run.
    eventId: `internal:open_pr:${issue.id}:${target.prNumber}:${previousDispatch?.id ?? "initial"}`,
    issueId: issue.id,
    issueIdentifier: issue.identifier,
    repo: `${target.owner}/${target.repo}`,
    prNumber: target.prNumber,
    reason: "open_pr",
    actor: null,
  });
  markDispatched(issue.id, issue.scopeKey, issue.identifier, issue.title);
  console.log(`[poll] ${issue.identifier} has open PR #${target.prNumber}; routed to a review-fix run`);
  return true;
}

/**
 * AII-2409: a job-row PR that is closed, or merged behind a newer planning run, would otherwise
 * let a fresh implementation start — even when a newer run already opened a PR whose result
 * callback never reached the job row. Before dispatching over it, consult the stored links: when
 * the newest open `implementation` link names a different PR, that PR decides. Open routes to a
 * review-fix run; an unavailable state blocks this tick; closed or merged keeps the fresh
 * dispatch. Returns true when the caller must skip dispatching this tick.
 */
async function storedLinkBlocksFreshImplementation(
  ghToken: string,
  issue: DispatchableIssue,
  trackerKind: TrackerKind,
  jobRowTarget: PrTarget,
): Promise<boolean> {
  const link = newestOpenImplementationLink(trackerKind, issue.id);
  if (!link) return false;
  const linked = targetFromStoredLink(link);
  if (!linked) return false;
  // The same PR the job row named: its state is already known (closed or merged), so no new answer.
  if (linked.owner === jobRowTarget.owner && linked.repo === jobRowTarget.repo && linked.prNumber === jobRowTarget.prNumber) {
    return false;
  }
  const linkedState = await getPullRequestState(ghToken, linked.owner, linked.repo, linked.prNumber);
  if (linkedState === null) {
    console.log(`[poll] ${issue.identifier}: PR #${linked.prNumber} state unavailable; retrying next poll`);
    return true;
  }
  if (linkedState.state === "open") {
    return routeOpenPrToReviewFix(issue, linked);
  }
  return false;
}

/**
 * AII-752: an issue with an open PR must never get a fresh implementation dispatch — the
 * initial run's push leases against the remote SHA it reads just before pushing
 * (pipeline/steps/push.ts), so a fresh run force-overwrites the open PR's branch. Looks up
 * the issue's newest recorded PR and, when it is still open, routes the issue to a
 * review-fix run instead. Never called for planning dispatches.
 * Returns true when the caller must skip dispatching an implementation this tick.
 *
 * The job row's PR URL is read first. A run that times out after its push never sends the
 * result callback that writes that column, so when it is absent the newest open stored link
 * with the `implementation` role supplies the PR — the branch sweep links it before the
 * restarted issue is considered. A `roll-up` link belongs to the parent's feature branch and
 * must never route a child to a review-fix run.
 *
 * AII-2409: a closed job-row PR, or a merged one behind a newer planning run, is only a fresh
 * dispatch when no newer open `implementation` link names another PR. That linked PR is
 * checked on GitHub and routed exactly like the job-row PR when open.
 */
export async function guardOpenPrBeforeImplementationDispatch(
  ghToken: string,
  issue: DispatchableIssue,
  trackerKind: TrackerKind,
): Promise<boolean> {
  let target: PrTarget | null = null;

  const prUrl = getLatestPrUrlForIssue(issue.id);
  if (prUrl) {
    target = parseGitHubPrUrl(prUrl);
    if (!target) return false;
  } else {
    const link = newestOpenImplementationLink(trackerKind, issue.id);
    if (!link) return false;
    target = targetFromStoredLink(link);
    if (!target) return false;
  }

  const prState = await getPullRequestState(ghToken, target.owner, target.repo, target.prNumber);
  if (prState === null) {
    console.log(`[poll] ${issue.identifier}: PR state unavailable; retrying next poll`);
    return true;
  }

  if (prState.merged) {
    if (hasPlanningRowNewerThanLatestPr(issue.id)) {
      if (prUrl && await storedLinkBlocksFreshImplementation(ghToken, issue, trackerKind, target)) return true;
      console.log(`[poll] ${issue.identifier}: PR #${target.prNumber} is merged but a newer planning run exists; dispatching a fresh implementation`);
      return false;
    }
    console.log(`[poll] ${issue.identifier}: PR #${target.prNumber} is merged; skipping dispatch, reconciliation will complete the issue`);
    return true;
  }

  if (prState.state === "open") {
    return routeOpenPrToReviewFix(issue, target);
  }

  // Closed, not merged — a human closed the PR to start over. Unless a newer open link names
  // the PR a later run already opened, today's behavior is to dispatch.
  if (prUrl && await storedLinkBlocksFreshImplementation(ghToken, issue, trackerKind, target)) return true;
  return false;
}

/**
 * Mint the GitHub token a Fly or local-Docker child runner boots with, scoped to the
 * mapping's target repository alone. Throws on failure so the launch aborts; there is
 * deliberately no fallback to the installation-wide token.
 */
async function getTargetRepoToken(
  config: Pick<AppConfig, "githubAppId" | "githubAppPrivateKey">,
  owner: string,
  repo: string,
): Promise<string> {
  const scoped = await getScopedInstallationToken(config.githubAppId, config.githubAppPrivateKey, owner, {
    repositories: [repo],
  });
  return scoped.token;
}

/** True once the KG composition (and so the `PipelineSchedule` service) is bound at boot. */
let kgScheduleBound = false;

/** Fills this process's cache of the stored setup-check run: at registration, then each cycle until a read answers. */
const setupChecksClient = createSetupChecksIngressClient();
const hydrateSetupChecks = createSetupChecksHydration(() => setupChecksClient.read());
/** The setup checks' change detector. Each cycle compares with the one before, so its memory lives as long as the process. */
const setupCheckChangeDetector = createSetupCheckChangeDetector({
  readSavedSetup: () => readSavedSetup(productionSetupCheckContext()),
  send: (run) => setupChecksClient.send(run),
  log: (line) => { console.log(line); },
});

/** Tracker kind and issue URL for a review-fix job row; a lookup failure never blocks the row. */
async function reviewFixAccounting(
  registry: ProviderRegistry,
  mapping: RepoMapping,
  fix: { issueId: string; issueIdentifier?: string | null },
): Promise<TrackerAccounting> {
  const provider = await registry.forMapping(mapping).catch(() => null);
  return trackerAccounting(mapping, provider, { id: fix.issueId, identifier: fix.issueIdentifier });
}

const claudeReviewRepair = createClaudeReviewRepair();
const reviewRepairClient = claudeReviewRepairClient();
const claudeReviewClient = claudeReviewStartClient();

export async function poll(config: AppConfig, registry: ProviderRegistry): Promise<void> {
  const cycle = beginCycle();
  if (!cycle) {
    console.log(`[poll] Skipping poll cycle — previous poll still running`);
    return;
  }
  const { cycleId, started } = cycle;
  console.log(`[poll] Starting poll cycle #${cycleId}`);

  const timeoutMs = config.pollCycleTimeoutMs;
  await refreshRunnerBackendCache();
  // Outside the cycle deadline: the check has its own timeout and never throws. Only bound when the KG composition exists.
  if (kgScheduleBound) {
    await checkPipelineSchedules(["kg-refresh"]);
    await checkKgSidecarHealth();
  }
  // Outside the KG guard: every orchestrator has a data volume. Outside the cycle deadline too.
  await checkDiskSpace({ onStuck: () => restateExit.onUnexpectedExit({ code: null, signal: null }) });
  // Outside the cycle deadline too: neither throws, and each bounds its own reads.
  void hydrateSetupChecks();
  await setupCheckChangeDetector.onPollCycle();
  await runWithDeadline(
    cycleId,
    started,
    timeoutMs,
    async () => {

  // Independent of tracker providers so self-deploy still works on an orchestrator with none configured.
  // Best-effort — never blocks the poll.
  const resolvedPollTarget = resolveDeployTarget(config.selfDeployTarget, getDeployPolicy());
  if (resolvedPollTarget) {
    try {
      await refreshAvailability({
        appId: config.githubAppId,
        privateKey: config.githubAppPrivateKey,
        ...resolvedPollTarget,
      });
    } catch (err) {
      console.error("[deploy] availability check failed:", err);
    }

    // Act on what the refresh above found.
    try {
      const resolvedConfig = { ...config, selfDeployTarget: resolvedPollTarget };
      const availability = getAvailability();
      const head = availability?.headCommit ?? null;
      const configured = canSelfDeploy(resolvedConfig);
      const lastActedCommit = getLastActedCommit();

      // One status read, made whenever this cycle has a new head. It answers two things the
      // published path cannot: with `buildOnFly` on, SelfDeploy builds the image itself, so no
      // published image is waited for; and a deploy already running must block the cycle before
      // it records a commit. A build holds no hold yet, so without this the poll would start a
      // newer commit, get `alreadyActive`, and record a commit that deploy will never apply.
      // Reading it for a head already acted on is deliberate: `buildOnFly` then makes the
      // publication check below unnecessary, and decideAvailabilityAction still refuses a second
      // start for that head.
      let imageReady: boolean | null = null;
      let deployActive = false;
      if (configured && availability?.available === true && head) {
        try {
          const status = await selfDeployClient.status();
          if (isActiveSelfDeploy(status.deploy)) deployActive = true;
          else if (status.options.buildOnFly && !config.kgSourceRepo) imageReady = true;
        } catch (err) {
          // Acting on a state it could not read is worse than waiting: the next cycle tries again.
          console.warn(`[deploy] Self-deploy status read failed, trying again next cycle: ${err instanceof Error ? err.message : String(err)}`);
          deployActive = true;
        }
      }

      const action = deployActive ? "none" : decideAvailabilityAction({
        configured,
        available: availability?.available ?? null,
        headCommit: head,
        held: isDeployHeld(),
        policy: getDeployPolicy(),
        lastActedCommit,
        // With buildOnFly on the image counts as ready as it is, so the published image is not read.
        imageReady: imageReady ?? await availableHeadDeployable({
          availability,
          target: resolvedPollTarget,
          kgSourceRepo: config.kgSourceRepo,
          imageApp: process.env.FLY_IMAGE_APP || undefined,
          reads: {
            published: (commit, context) => githubImagePublished(config.githubAppId, config.githubAppPrivateKey, resolvedPollTarget, commit, context),
            readable: (image) => anonymousImageReadable(image),
          },
        }),
      });

      if (action !== "none" && head) {
        // Recorded before acting, not after: it bounds the automatic attempt, which a
        // failing deploy must not repeat every cycle. A new push re-arms it.
        setLastActedCommit(head);

        if (action === "deploy") {
          console.log(`[deploy] Auto-deploying ${head.slice(0, 7)} — dispatch pauses now`);
          const branch = resolvedPollTarget.branch;
          if (branch !== "testing" && branch !== "main") {
            console.warn(`[deploy] Auto-deploy skipped: watched ref '${branch}' has no published image channel`);
          } else {
            const result = await selfDeployClient.start({ branch, requestedBy: "auto-deploy" });
            if ("reason" in result) {
              console.warn(`[deploy] Auto-deploy did not start: ${result.reason}`);
            } else if (result.alreadyActive) {
              // Another caller started a deploy between our status read and this call, so this
              // cycle did not act on the observed head. Restore the previous value: leaving the
              // head recorded would lose it, because the active deploy applies an older commit
              // and the next cycle would see the newer head as already acted on.
              setLastActedCommit(lastActedCommit);
              console.log(`[deploy] Auto-deploy already active for ${result.commit.slice(0, 7)}; will retry ${head.slice(0, 7)} after it ends`);
            } else if (result.commit !== head) {
              // The object resolves HEAD itself, one round trip after the cached read above. A push
              // landing in that window means the commit recorded as acted on is not the commit being
              // deployed, so correct it to what actually went out.
              console.log(`[deploy] head moved during the trigger: deploying ${result.commit.slice(0, 7)}`);
              setLastActedCommit(result.commit);
            }
          }
        } else {
          await postAvailableNotice(config, head);
        }
      }
    } catch (err) {
      console.error("[deploy] availability action failed:", err);
    }
  }
  // Read once for the surfaces this poll owns, so they agree even if the hold is set part-way through a tick.
  // runWorkflowSync reads it independently — the admin fire-immediately path has no tick to share.
  const deployHeld = isDeployHeld();

  const allMappings = Object.values(getMappings());
  const providers = await registry.forAllMappings(allMappings);

  // Reconcile dedup table: each tracker is asked only about the rows it owns (docs/dispatch-dedup.md).
  try {
    const r = await reconcileDispatched({
      rows: getDispatchedRows(),
      mappings: getMappings(),
      latestJobTeamKey: getLatestTeamKeyForIssue,
      providerFor: (m) => registry.forMapping(m),
      clear: (id) => { deleteDispatched(id); },
      recordNotFound: async (id) => {
        // The dedup row is already cleared, so the issue's newest dispatch row is the one place left that names it.
        const br = recordDispatchFailure(id, "implementation", "reconcile_not found",
          { project: getLatestTeamKeyForIssue(id), identifier: getIssueEnrichment(id, "implementation").issueIdentifier });
        if (br.tripped) {
          await fireBreakerTrip(config, null, id, null, "implementation", br.failures, "reconcile_not found");
        }
      },
    });
    if (Object.values(r).some((n) => n > 0)) {
      console.log(`[reconcile] kept=${r.kept} terminal=${r.clearedTerminal} notFound=${r.clearedNotFound} mappingRemoved=${r.clearedMappingRemoved} unplaced=${r.keptUnplaced} providerError=${r.keptProviderError}`);
    }
  } catch (err) {
    console.error("[reconcile] Failed, skipping reconciliation:", err);
  }

  try {
    // Parking changes pickup eligibility. Reconcile before taking either planning or
    // implementation snapshots so this poll cannot dispatch a child just handed to a person.
    const reconciliationFailedScopes = new Set<string>();
    // Children the tidy-up could not confirm; they must not dispatch, but the rest of their mapping may.
    const heldRollupChildIds = new Set<string>();
    for (const provider of providers) {
      for (const [scopeKey, mapping] of Object.entries(getMappings())) {
        if (mapping.ticketingProvider !== provider.id) continue;
        try {
          const { heldIssueIds } = await reconcileRollupReviewChildren(provider, { ...mapping, teamKey: scopeKey }, scopeKey, config);
          for (const id of heldIssueIds) heldRollupChildIds.add(id);
        } catch (err) {
          reconciliationFailedScopes.add(scopeKey);
          const pointer = pointAtSetupChecks({ ids: trackerReadChecks(provider.id), project: scopeKey, cause: "tracker-read" });
          console.error(`[roll-up-review] ${provider.id}/${scopeKey} reconciliation failed; its issues sit out this cycle${pointer}:`, err);
        }
      }
    }
    const { entries, snapshot: mergedSnapshot, foreign, failed } = await fetchProviderSnapshots(providers, getMappings());
    for (const { providerId, error } of failed) {
      const pointer = pointAtSetupChecks({ ids: trackerReadChecks(providerId), cause: "tracker-read" });
      console.error(`[poll] ${providerId} snapshot failed, its issues sit out this cycle${pointer}:`, error);
    }

    // Finalize empty grouping parents (all children terminal, blank spec) — markMerged so the
    // existing roll-up path opens the top-of-tree PR without dispatching a junk implement pass.
    for (const { provider, snapshot } of entries) {
      for (const entry of snapshot.parentsToFinalize) {
        if (reconciliationFailedScopes.has(entry.scopeKey)) continue;
        // An entry whose key belongs to another tracker's mapping must not touch that repo.
        if (getMappings()[entry.scopeKey] && !mappingForProvider(provider.id, entry.scopeKey, getMappings())) continue;
        console.log(`[${provider.id}] Finalizing empty grouping parent ${entry.identifier} (no own work)`);
        // AII-349 reopen re-arm: clear any stale handled markers so merge-up re-runs and opens
        // a new roll-up PR when the parent was previously finalized and then reopened.
        const m = getMappings()[entry.scopeKey];
        if (m) clearRollUpHandledMarkersByIdentifier(m.owner, m.repo, entry.identifier);
        await provider.markMerged(entry.issueId, entry.scopeKey).catch((err) => {
          console.error(`[${provider.id}] Failed to finalize empty grouping parent ${entry.identifier}:`, err);
        });
      }
    }

    for (const f of foreign) {
      console.log(`[poll] ${f.issue.identifier} (${f.providerId}) matches ${f.mappingProvider} mapping ${f.issue.scopeKey}; skipped`);
    }
    const { inProgressCountsByScope } = mergedSnapshot;
    const needsPlanning = mergedSnapshot.needsPlanning.filter((i) => !heldRollupChildIds.has(i.id));
    const readyForImplementation = mergedSnapshot.readyForImplementation.filter((i) => !heldRollupChildIds.has(i.id));
    // Tracker-label counts are retained as a diagnostic only — see the poll() call to
    // selectIssuesToDispatch below, which now sizes slots from the DB-backed
    // dispatch_admissions count (src/dispatch-admission.ts) rather than this snapshot.
    const inProgressCountsByTeam = inProgressCountsByScope;
    console.log(`[poll] Found ${needsPlanning.length} needing planning, ${readyForImplementation.length} ready for implementation`);
    console.log(`[poll] Tracker-label in-progress counts (diagnostic only, not admission authority): ${JSON.stringify(inProgressCountsByTeam)}`);

    // Build the dispatch view of mappings: hide paused ones so the poller
    // skips them entirely (no new dispatches, no planning, no gap-fill). The
    // unfiltered `getMappings()` is still used elsewhere for reconciliation
    // and runner-callback handling, so in-flight runs that started before
    // pause finish normally.
    const allMappingsForDispatch = getMappings();
    const teamRepoMap: Record<string, RepoMapping> = {};
    for (const [k, m] of Object.entries(allMappingsForDispatch)) {
      if (reconciliationFailedScopes.has(k)) continue;
      if (m.paused) {
        console.log(`[poll] Skipping paused project ${k} (${m.owner}/${m.repo})`);
        continue;
      }
      teamRepoMap[k] = m;
    }

    // Feature-branch roll-up: merge each completed feature-node branch into its parent
    // (auto-merge for internal levels; a human PR at the feature→base top). Runs before
    // dispatch so a parent's own closing work clones a branch that already contains its
    // children's merged work. Best-effort — never blocks the poll.
    if (providers.length > 0) {
      try {
        for (const provider of providers) {
          const rollUps = await provider.fetchFeatureNodeRollUps().catch((err) => {
            console.error("[merge-up] Provider fetchFeatureNodeRollUps failed:", err);
            return [] as FeatureNodeRollUp[];
          });
          if (rollUps.length > 0) {
            await runMergeUps(rollUps, {
              githubAppId: config.githubAppId,
              githubAppPrivateKey: config.githubAppPrivateKey,
              resolveMapping: (scopeKey) => mappingForProvider(provider.id, scopeKey, teamRepoMap),
              finalizeMerged: (id, scopeKey) => provider.markMerged(id, scopeKey),
            });
          }
        }
      } catch (err) {
        console.error("[merge-up] roll-up step failed:", err);
      }
    }

    // Merge approved child PRs into grouping branches (cascade self-healing). Runs for all
    // non-paused projects whose Auto-merge setting is on (runAutoMerges checks the flag); a project
    // with it off leaves approved children for a person. The top-of-tree feature→base PR still requires human review.
    try {
      const nonPausedMappings = Object.values(teamRepoMap);
      if (nonPausedMappings.length > 0) {
        await runAutoMerges(nonPausedMappings, {
          githubAppId: config.githubAppId,
          githubAppPrivateKey: config.githubAppPrivateKey,
          notify: config.notifyWebhookUrl
            ? (message) => notifyText(config.notifyWebhookUrl!, message)
            : undefined,
        });
      }
    } catch (err) {
      console.error("[auto-merge] step failed:", err);
    }

    // Implementation issues have priority over planning issues for slot allocation.
    // Both consume slots from the same per-team capacity pool.
    const allCandidates = [...readyForImplementation, ...needsPlanning];
    const needsPlanningIds = new Set(needsPlanning.map((i) => i.id));

    const inFlightIssueIds = getInFlightIssueIds();
    const candidateScopeKeyById = new Map(allCandidates.map((issue) => [issue.id, issue.scopeKey]));
    const dispatchDecision = (issueId: string) => {
      const kind: DispatchKind = needsPlanningIds.has(issueId) && teamRepoMap[candidateScopeKeyById.get(issueId) ?? ""]?.planningEnabled ? "planning" : "implementation";
      const teamKey = candidateScopeKeyById.get(issueId) ?? "";
      const maxInProgressAiIssues = teamRepoMap[teamKey]?.maxInProgressAiIssues ?? 0;
      return { kind, decision: canDispatch({ issueId, kind, teamKey, maxInProgressAiIssues }) };
    };
    const isDispatchBlocked = (issueId: string) => !dispatchDecision(issueId).decision.ok;

    // A deploy is holding new work back. Skipping selection cannot lose work:
    // selectIssuesToDispatch is pure, and markDispatched runs only after a
    // successful dispatch — so every candidate stays queued with dedup untouched.
    if (deployHeld && allCandidates.length > 0) {
      console.log(`[deploy] Dispatch paused — ${allCandidates.length} candidate(s) stay queued`);
    }

    // Slot sizing for this tick's selection comes from the DB-backed dispatch_admissions
    // count, not the tracker-label snapshot above — this is only a soft pre-filter for how
    // many candidates to attempt; acquireDispatch's transaction is the real authority at
    // dispatch time, per-issue, right before launch.
    const admissionCountsByTeam: Record<string, number> = {};
    for (const teamKey of Object.keys(teamRepoMap)) {
      admissionCountsByTeam[teamKey] = countAdmissionReservations(teamKey);
    }

    const toProcess = deployHeld
      ? []
      : selectIssuesToDispatch(
          allCandidates,
          teamRepoMap,
          admissionCountsByTeam,
          isDispatchBlocked,
        );

    // Log each candidate's skip reason once, when it starts or changes (and when it clears).
    {
      const reasons = allCandidates.map((issue) => {
        const { kind, decision } = dispatchDecision(issue.id);
        return { issue, kind, reason: decision.ok ? null : decision.reason };
      });
      const parkedRows = reasons.some((r) => r.reason === "parked") ? listParked() : [];
      for (const line of logSkipReasons(
        reasons.map(({ issue, kind, reason }) => ({
          id: issue.id,
          identifier: issue.identifier,
          phase: kind === "planning" ? "planning" : "implementation",
          reason,
          failures: parkedRows.find((p) => p.issueId === issue.id && p.phase === kind)?.failures,
        })), { pruneAbsent: failed.length === 0 })
      ) console.log(line);
    }

    // AII-278 Finding 3: in-flight issues carry AI-Working and drop OUT of the
    // candidate snapshot, so filtering allCandidates made the in-flight set
    // near-always empty. Remember every candidate we've seen this process and
    // resolve in-flight ids through that cache instead (shared with the admin
    // blockers preview via poll-selection.ts).
    rememberCandidates(allCandidates);
    const inFlightSiblings = resolveInFlightSiblings(inFlightIssueIds);

    // AII-388: fetch planning contexts for candidates and in-flight siblings whose
    // description carries no file bullets — the planning block lives in the planning
    // *comment*, not the description, so the guard needs the assembled comment text.
    const planningContexts = await getOrFetchPlanningContexts(
      [...toProcess, ...inFlightSiblings],
      teamRepoMap,
      registry,
    );
    const fileOverlapDeferrals = selectFileOverlapDeferrals(toProcess, inFlightSiblings, planningContexts);
    const deferredIds = new Set(fileOverlapDeferrals.map((b) => b.issueId));
    for (const b of fileOverlapDeferrals) {
      console.log(`[poll] Deferring ${b.issueIdentifier}: ${b.detail}`);
    }
    const readyToDispatch = deferredIds.size > 0 ? toProcess.filter((i) => !deferredIds.has(i.id)) : toProcess;

    for (const issue of allCandidates) {
      if (teamRepoMap[issue.scopeKey]) continue;
      console.log(`[poll] No repo mapping for team ${issue.scopeKey}, skipping ${issue.identifier}`);
    }

    for (const issue of readyToDispatch) {
      if (!isCurrentCycle(cycleId)) {
        console.warn(`[poll] Cycle #${cycleId} abandoned — skipping dispatch for ${issue.identifier}`);
        break;
      }
      try {
        const storedMapping = teamRepoMap[issue.scopeKey]!;
        const mapping = {
          ...storedMapping,
          maxTurns: issue.maxTurns ?? storedMapping.maxTurns,
          maxIterations: issue.maxIterations ?? storedMapping.maxIterations,
        };
        const issueProvider = await registry.forMapping(mapping);
        const isPlanning = needsPlanningIds.has(issue.id) && mapping.planningEnabled;

        if (await checkTrackerWrites({
          provider: issueProvider, issue, phase: isPlanning ? "planning" : "implementation",
          park: parkIssue, comment: (id, body) => issueProvider.postComment(id, body),
          log: (message) => console.log(message),
        }) === "skip") continue;

        if (isPlanning) {
          const planningCtx = await preparePlanningDispatch(config, issueProvider, issue, mapping);
          if (!planningCtx) continue;
          await dispatchPlanning(config, issueProvider, issue, mapping, planningCtx);
        } else {
          const prior = countPriorDispatches(issue.id, "implementation");

          // Implementation only dispatches after plan approval, so any planning row
          // still stuck in 'unknown' (orphaned by an orchestrator restart before its
          // run was attached) demonstrably finished — finalize it so the pipelines
          // UI doesn't show 'unknown' forever.
          const finalizedPlans = completeOrphanedPlanningJobs(issue.id);
          if (finalizedPlans > 0) {
            console.log(
              `[poll] Finalized ${finalizedPlans} orphaned planning job(s) for ${issue.identifier} (implementation dispatching)`,
            );
          }

          if (prior.count > 0) {
            const ago = prior.lastDispatchedAt
              ? `${Math.round((Date.now() - prior.lastDispatchedAt) / 60000)}m ago`
              : "unknown";
            console.warn(
              `[poll] RE-DISPATCH #${prior.count + 1} for ${issue.identifier} (last dispatch: ${ago}). ` +
                `State: ${issue.nativeStatus}, team: ${issue.scopeKey}. ` +
                `Issue was dispatchable because: no dedup entry, state not terminal, ` +
                `no AI-Working label, no Ready for Review label, not blocked.`,
            );
          }

          const { mode: runnerMode } = getRunnerMode();
          const backend = resolveExecutionBackend(runnerMode, mapping.executionMode);

          // AII-306: a forced global mode can point at a backend this mapping
          // cannot run on (bedrock is GHA-only; Fly needs a sessions app).
          // Skip — issue stays queued, dedup untouched — instead of
          // dispatching a run that cannot work.
          const eligibility = checkForcedPathEligibility(runnerMode, mapping, Boolean(config.flySessionsApp));
          if (!eligibility.eligible) {
            const pointer = pointAtSetupChecks({ ids: [eligibility.check], project: issue.scopeKey, cause: "launch-refused" });
            console.log(
              `[poll] Skipping ${issue.identifier}: forced runner mode "${runnerMode}" but team ${issue.scopeKey} is ineligible — ${eligibility.reason}${pointer}`,
            );
            continue;
          }

          // Resolve the base branch once per issue (feature-branch grouping). Doing it
          // here — before the exec-path switch — guarantees the "both" shadow path's two
          // dispatches agree on one base, and never creates the branch twice. The token
          // is per-owner cached, so the in-dispatch-fn fetches below are cache hits.
          const baseGhToken = await getInstallationToken(config.githubAppId, config.githubAppPrivateKey, mapping.owner);

          // AII-752: an issue with an already-open PR is never re-implemented — route it
          // to a review-fix run instead. Checked before any of the dispatch prep below so
          // a redirected issue doesn't also validate/resolve a base branch it won't use.
          if (await guardOpenPrBeforeImplementationDispatch(baseGhToken, issue, mapping.ticketingConfig.kind)) {
            continue;
          }

          // Validate the "AI-Implement Base Branch" field before dispatch. On refusal
          // markImplementationFailed has already been called — skip this issue.
          // Deliberately runs BEFORE the grouping roll-up hold below: the
          // field-plus-grouping conflict is exactly one of the refusals, so a
          // misconfigured grouping parent must surface that error rather than being
          // silently held forever.
          const implValidated = await validateIssueBaseBranch({
            ghToken: baseGhToken,
            owner: mapping.owner,
            repo: mapping.repo,
            issue,
            markFailed: (id, sk, reason) => issueProvider.markImplementationFailed(id, sk, reason),
          });
          if (implValidated.refused) continue;

          // AII-264 r3: a grouping parent with an OPEN top-of-tree roll-up PR has no
          // dispatchable work — hold it (dedup untouched) until the PR merges or closes.
          // Checked BEFORE resolveBaseBranch so the hold never (re)creates branches.
          if (isGroupingParentDispatch(issue)) {
            const rollUp = await findOpenRollUpPr({ ghToken: baseGhToken, issue, mapping });
            if (rollUp) {
              console.log(`[poll] Holding ${issue.identifier}: roll-up PR #${rollUp.number} is open — no parent work until it merges/closes`);
              continue;
            }
          }

          // When the field was set and validated, it wins; otherwise fall through to
          // feature-branch grouping resolution (featureBranchChain → feature branch).
          const baseBranch = implValidated.branch ?? await resolveBaseBranch({ ghToken: baseGhToken, issue, mapping });

          // The validated field value (null when unset) — threaded separately from
          // baseBranch so each dispatch path can gate its branch comment on the FIELD,
          // not on the fully-resolved base (which also covers the unrelated
          // feature-branch-grouping fallback and must not trigger a comment).
          const implFieldValue = implValidated.branch;

          await submitImplementationRun(config, issue, mapping, {
            backend, runnerMode, baseBranch, baseBranchFieldValue: implFieldValue,
          });
        }
      } catch (err) {
        // The token mint and the base-branch reads are GitHub App reads, so a setup fault shows here by its status and path.
        const pointer = pointAtSetupChecks({ ids: gitHubAppErrorChecks(err), project: issue.scopeKey, cause: "github-read" });
        console.error(`[poll] Error processing ${issue.identifier}${pointer}:`, err);
      }
    }

  } catch (err) {
    console.error(`[poll] Fatal error during poll cycle:`, err);
  }

  // Monitor in-flight jobs and send completion notifications
  await monitorJobs(config, registry);

  // AII-1304: retry LateExternalReview for gap-fill rows submitted while Restate was not ready.
  try {
    await resubmitPendingGapFillReviews({
      ready: restateCanServe,
      submit: lateExternalReviewSubmitHook,
      getState: (key) => lateExternalReviewIngress.getState(key),
      getPrClosed: async ({ owner, repo, prNumber }) => {
        const token = await getInstallationToken(config.githubAppId, config.githubAppPrivateKey, owner);
        const pr = await getPullRequestState(token, owner, repo, prNumber);
        return pr ? pr.merged || pr.state !== "open" : null;
      },
    });
  } catch (err) {
    console.error("[poll] late-review sweep failed:", err);
  }

  // Local mode: reap exited containers no in-flight job owns. A planning job
  // finalized by the runner callback goes terminal before the monitor's
  // completion pass, so the monitor never removes its container.
  if (getRunnerMode().mode === "local") {
    const inFlightMachineIds = getInFlightJobs()
      .map((j) => j.machineId)
      .filter((id): id is string => Boolean(id));
    await reconcileRestateLocalContainers(reaperConfig(config, registry), inFlightMachineIds);
  }

  // Sweep for orphaned/stale/aged-out Fly machines
  await sweepOrphanedMachines(reaperConfig(config, registry), makeReaperHelpers(config, registry));

  // Reconciliation for admission reservations whose launch response or process was lost
  // (AII-783 review): a committed reservation with no confirmed release eventually frees
  // its slot here, mirroring the reaper's own machine max-age sweep above. Each candidate
  // is checked against its actual backend state before release — age alone is not proof
  // of termination (PR #681 review).
  for (const released of await sweepStaleAdmissions((candidate) => confirmAdmissionTerminated(config, candidate))) {
    console.log(
      `[admission] released stale reservation dispatch=${released.dispatchId} mapping=${released.mappingKey} age_ms=${released.ageMs}`,
    );
  }

  // A terminal business status can arrive while its backend still runs, dropping the job
  // out of the ordinary monitor set. Reconcile every terminal Legacy job with a held
  // reservation on each poll, confirming the exact backend before release. There is no
  // age floor; unknown status stays held for a later poll or the stale sweep.
  for (const released of await reconcileTerminalCallbackAdmissions((candidate) => confirmAdmissionTerminated(config, candidate))) {
    console.log(
      `[admission] released terminal-callback reservation dispatch=${released.dispatchId} mapping=${released.mappingKey} conclusion=${released.conclusion}`,
    );
  }

  // Share list promises (including failures) between both sweeps for this poll only.
  const reviewPullLists = new Map<string, ReturnType<typeof listAllOpenPullRequests>>();
  const listReviewPulls = (owner: string, repo: string) => {
    const key = `${owner}/${repo}`;
    let listed = reviewPullLists.get(key);
    if (!listed) {
      listed = getInstallationToken(config.githubAppId, config.githubAppPrivateKey, owner)
        .then(token => listAllOpenPullRequests(token, owner, repo));
      reviewPullLists.set(key, listed);
    }
    return listed;
  };
  const reviewRepairInput = await buildClaudeReviewRepairInput(config.selfDeployTarget ?? undefined, listReviewPulls);
  if (restateCanStartWork() && reviewRepairInput.repositories.length > 0) {
    try { await reviewRepairClient.send(reviewRepairInput); }
    catch { console.warn("[claude-review-repair] send failed"); }
  }

  // Fill in OpenRouter's real cost for stored generation ids without waiting: cost data must
  // never block a dispatch, and a row with no cost is the only work a sweep can find.
  startOpenRouterCostSweep({ credentials: openRouterCostCredentialDeps });

  // Bounded cleanup of Restate review-fix pilot evidence (AII-795): purges activity/cycle
  // rows past the 7-day-since-completion retention floor, skipping any attempt whose
  // ownership is still unresolved (active reservation, result conflict, or unbound
  // execution). SQLite-only and synchronous — safe on every poll regardless of
  // runner mode.
  const evidenceSweep = sweepExpiredReviewFixEvidence();
  if (evidenceSweep.purgedAttemptIds.length > 0) {
    console.log(`[review-fix-evidence] expired ${evidenceSweep.purgedAttemptIds.length} attempt(s): ${evidenceSweep.purgedAttemptIds.join(", ")}`);
  }

  try {
    let appBotLogin: string | undefined;
    try {
      appBotLogin = `${await getAppSlug(config.githubAppId, config.githubAppPrivateKey)}[bot]`;
    } catch {
      // Unknown App identity prevents new branch-based links; existing links still reopen.
    }
    await sweepUnlinkedPulls({
      mappings: getMappings(),
      appBotLogin,
      providerFor: (mapping) => registry.forMapping(mapping),
      listRepoPulls: listReviewPulls,
    });
  } catch (err) {
    console.error("[poll] PR link sweep failed:", err);
  }

  // Guaranteed (webhook-independent) merge detector: enqueue reconciliations
  // for merged PRs the webhook may have missed.
  await detectMergedPrs({
    cancelIssue: async (link) => {
      const entry = resolvePrMapping(getMappings(), link.repository, link.number);
      if (!entry) {
        throw new Error(`No mapping resolves for ${link.issue.identifier} (${link.repository} #${link.number}); not cancelling`);
      }
      const provider = await registry.forMapping(entry.mapping);
      return provider.markPrClosedUnmerged(link.issue.trackerIssueId, entry.scopeKey, link.url);
    },
    mappingForRepo: (repo) =>
      Object.values(getMappings()).find((m) => `${m.owner}/${m.repo}` === repo),
    tokenForOwner: (owner) =>
      getInstallationToken(config.githubAppId, config.githubAppPrivateKey, owner),
    getPullRequestState,
    // AII-1294: a parent's own PR closed unmerged must not block its roll-up.
    finalizeGroupingParent: async (link) => {
      const entry = resolvePrMapping(getMappings(), link.repository, link.number);
      if (!entry) {
        console.error(`[merge-poll] No mapping resolves for grouping parent ${link.issue.identifier} (${link.repository} #${link.number}); not finalizing`);
        return false;
      }
      const provider = await registry.forMapping(entry.mapping);
      await provider.markMerged(link.issue.trackerIssueId, entry.scopeKey);
      return true;
    },
  });

  // Process any pending reconciliation jobs triggered by merged PRs
  await processReconciliations(registry);

  // Recover a missed close webhook for an active Restate owner. Cancellation
  // remains durable during deploy hold; unknown GitHub state leaves authority
  // and capacity untouched until a later observation can confirm closure.
  for (const active of listActiveRestateReviewFixPrs()) {
    const [owner, repo] = active.repository.split("/");
    if (!owner || !repo) continue;
    try {
      const token = await getInstallationToken(config.githubAppId, config.githubAppPrivateKey, owner);
      const state = await getPullRequestState(token, owner, repo, active.prNumber);
      if (state && shouldSkipReviewFix(state)) {
        await queueReviewFixCancellationForClosedPr(active.repository, active.prNumber, reviewFixIngressClient);
      }
    } catch (err) {
      console.warn(`[review-fix] Could not reconcile PR closure for ${active.repository}#${active.prNumber}:`, err);
    }
  }

  // Both of these launch runner jobs, so they pause with issue dispatch —
  // otherwise the hold would block on work it is itself still creating.
  if (deployHeld) {
    console.log("[deploy] Review-fix and gap-fill drains paused. self-deployment in progress");
  } else {
    // Process pending late review feedback that arrived after the original run.
    await processReviewFixQueue(config, registry);

    // Drain orchestrator-mediated /ai-implement comment gap-fills.
    await drainCommentGapfillQueue({
      getMappings,
      runnerMode: getRunnerMode().mode,
      notifyType: config.notifyType,
      notifyWebhookUrl: config.notifyWebhookUrl,
      runnerCallbackBaseUrl: config.runnerCallbackBaseUrl,
      runnerTokenSecret: config.runnerTokenSecret,
      getInstallationToken: (owner) => getInstallationToken(config.githubAppId, config.githubAppPrivateKey, owner),
      getTargetRepoToken: (owner, repo) => getTargetRepoToken(config, owner, repo),
      getInstallationId: (owner) => getInstallationId(config.githubAppId, config.githubAppPrivateKey, owner),
      resolveRunnerImage: (mapping, ghToken) => resolveDispatchRunnerImage(config, mapping, ghToken),
      checkContract: (params) => resolveWorkflowCapabilities(params),
      dispatch: dispatchWorkflow,
      postComment: postPrComment,
      listPrComments: (token, owner, repo, prNumber) => listPrComments(token, owner, repo, prNumber, { strict: true }),
      postTrackerComment: async (mapping, issueId, body) => {
        const provider = await registry.forMapping(mapping);
        await provider.postComment(issueId, body);
      },
      trackerAccounting: async (mapping, issue) => trackerAccounting(mapping, await registry.forMapping(mapping), issue),
      onDispatchFailure: surfaceDispatchFailure,
      flySessionsToken: config.flySessionsToken,
      flySessionsApp: config.flySessionsApp,
      flySessionsRegion: config.flySessionsRegion,
      flyOrchestratorApp: config.flyOrchestratorApp,
      tenantId: config.tenantId,
      anthropicApiKey: config.anthropicApiKey,
      claudeOAuthToken: config.claudeOAuthToken,
      sessionImage: config.sessionImage,
      localRunnerImage: config.localRunnerImage,
      localRunnerOrchestratorUrl: config.localRunnerOrchestratorUrl ?? config.runnerCallbackBaseUrl ?? `http://host.docker.internal:${config.healthPort}`,
      modelAuthRuntime: getModelAuthRuntime(config),
    });
  }

  // Crash-recovery safety net for workflow syncs. (NOT the primary trigger. the admin handlers fire runWorkflowSync immediately on save) 
  // this only re-runs jobs that lost their runner to a restart or a wedge.
  await processPendingWorkflowSyncs(config);
  },
  (id, elapsed) => {
    console.warn(
      `[poll] Cycle #${id} deadline reached after ${elapsed}s — abandoning, next tick will start a new cycle`,
    );
    if (config.notifyWebhookUrl) {
      notifyText(
        config.notifyWebhookUrl,
        `[poll] Cycle #${id} abandoned after ${elapsed}s — next tick will start a fresh cycle`,
      ).catch((err) => console.error("[poll] Failed to send deadline notification:", err));
    }
  },
  );
}

// ---------- Dispatch breaker ----------

/**
 * Fires after recordDispatchFailure returns tripped=true. Posts a tracker
 * comment and a webhook notification, both best-effort. Never throws.
 * Exported for direct testing.
 */
export async function fireBreakerTrip(
  config: AppConfig,
  provider: TicketingProvider | null,
  issueId: string,
  issueIdentifier: string | null,
  phase: string,
  failures: number,
  conclusion: string,
): Promise<void> {
  console.warn(
    `[breaker] Parked ${issueIdentifier ?? issueId} (phase: ${phase}, failures: ${failures}, conclusion: ${conclusion})`,
  );

  const runUrls = getRecentFailedRunUrls(issueId, phase, 3);
  // Names only: a tracker comment's readers are the tracker's, so a check's detail and fix stay on the Setup page.
  const setup = breakerSetupChecks(getCachedSetupCheckRun(), conclusion, breakerProject(issueId, phase));
  const named = `${setup.ids.map((id) => `\`${id}\``).join(", ")}. ${readOnSetupPage(setup.ids.length)}.`;
  const commentLines = [
    `**⛔ AI-Implement parked this issue**`,
    ``,
    `This issue has been parked after ${failures} consecutive failed dispatches.`,
    ``,
    `- Phase: \`${phase}\``,
    `- Failures: ${failures}`,
    `- Last conclusion: \`${conclusion}\``,
    ...(setup.ids.length === 0 ? [] : setup.failing
      ? [`- ${setup.ids.length === 1 ? "Setup check" : "Setup checks"} failing for this project: ${named}`]
      : [`- Setup checks that explain it: ${named}`]),
    ...(runUrls.length > 0
      ? [`- Failed runs:`, ...runUrls.map((u) => `  - ${u}`)]
      : []),
    ``,
    `Unpark: admin → Runners → Unpark, or ask the operator.`,
    ...(phase === "gap-analysis"
      ? [``, `A person can still comment \`/ai-implement\` on the pull request to start one fix run.`]
      : []),
  ];

  if (provider) {
    try {
      await provider.postComment(issueId, commentLines.join("\n"));
      markTripNotified(issueId, phase);
    } catch (err) {
      console.error(`[breaker] Failed to post park comment for ${issueIdentifier ?? issueId}:`, err);
    }
  }

  if (config.notifyWebhookUrl) {
    try {
      await notifyText(
        config.notifyWebhookUrl,
        `⛔ AI-Implement parked ${issueIdentifier ?? issueId} (phase: ${phase}, failures: ${failures}, last: ${conclusion}). Unpark: admin → Runners → Unpark.${phase === "gap-analysis" ? " A person can still comment /ai-implement on the pull request to run one fix run." : ""}`,
      );
    } catch (err) {
      console.error(`[breaker] Failed to send park notification for ${issueIdentifier ?? issueId}:`, err);
    }
  }
}

/**
 * Fires whenever the gate returns `pr_budget` for a gap-fill dispatch, whoever
 * parked the row. Posts one PR comment per park (also when the breaker parked
 * first) and a tracker comment unless the breaker's trip comment already reached
 * the tracker, both best-effort. Never throws.
 */
async function firePrBudgetPark(
  config: AppConfig,
  registry: ProviderRegistry,
  mapping: RepoMapping,
  issueId: string,
  subject: BreakerSubject,
  repo: string,
  prNumber: number,
  budget: number,
): Promise<void> {
  const newlyParked = parkIssue(issueId, "gap-analysis", "pr_budget", subject);
  const parkedAt = claimPrBudgetNotice(issueId, "gap-analysis");
  if (parkedAt == null) return;

  console.warn(
    newlyParked
      ? `[dispatch-gate] Parked PR #${prNumber} in ${repo} at its dispatch budget (${budget}/24h)`
      : `[dispatch-gate] PR #${prNumber} in ${repo} is at its dispatch budget (${budget}/24h); already parked, posting the budget notice`,
  );

  const body = prBudgetParkMessage(budget);
  const marker = prBudgetMarker(parkedAt);
  const [owner, repoName] = repo.split("/");

  try {
    const ghToken = await getInstallationToken(config.githubAppId, config.githubAppPrivateKey, owner);
    // A previous tick of this park may have posted the comment and then failed on the tracker.
    // The strict read throws on an unreadable list, so a retry never posts blind.
    const existing = await listPrComments(ghToken, owner, repoName, prNumber, { strict: true });
    if (!existing.some((c) => c.body.includes(marker))) {
      await postPrComment(ghToken, owner, repoName, prNumber, `${marker}\n${body}`);
    }
  } catch (err) {
    console.error(`[dispatch-gate] Failed to post PR budget comment on ${repo}#${prNumber}:`, err);
    // Give the claim back so the next tick retries the notice.
    releasePrBudgetNotice(issueId, "gap-analysis");
    return;
  }

  // The breaker's trip comment already told the tracker when it parked the row first.
  if (!prBudgetTrackerCommentOwed(issueId, "gap-analysis")) return;

  try {
    const provider = await registry.forMapping(mapping);
    await provider.postComment(issueId, body);
  } catch (err) {
    console.error(`[dispatch-gate] Failed to post tracker comment for PR budget park (${issueId}):`, err);
    // Retry next tick; the PR comment's marker keeps that retry from posting it twice.
    releasePrBudgetNotice(issueId, "gap-analysis");
  }
}

/** Preserve the proven park/notice mechanism for PRs with no tracker identity. */
export async function parkRestatePrBudget(
  config: AppConfig, registry: ProviderRegistry, mapping: RepoMapping,
  trackerIssueId: string | null, subject: BreakerSubject, repo: string, prNumber: number, budget: number,
): Promise<void> {
  // Only tracker delivery is suppressed. No provider needs to be configured for
  // an issueless PR; the stable PR identity still owns its park and notice claim.
  const noticeRegistry = trackerIssueId ? registry : new Proxy(registry, {
    get(target, property, receiver) {
      if (property === "forMapping") return async () => ({ postComment: async () => {} });
      return Reflect.get(target, property, receiver);
    },
  });
  await firePrBudgetPark(config, noticeRegistry, mapping, trackerIssueId || `${repo}#${prNumber}`,
    subject, repo, prNumber, budget);
}

// ---------- Dispatch: GitHub Actions ----------

/**
 * Resolves the runner image to forward on an orchestrator-initiated workflow
 * dispatch. Returns the value for the `runner_image` workflow_dispatch input,
 * or undefined to leave the target workflow's own image resolution in place
 * (its AI_IMPLEMENT_RUNNER_IMAGE variable, then built-in default).
 *
 * This is the GitHub Actions counterpart to the Fly Machines image resolution
 * at the session-machine dispatch: both honor a per-repo `.ai-implement/image.yml`
 * override and the orchestrator's SESSION_IMAGE, so a testing orchestrator
 * pinned to `:next` dispatches `:next` workflows.
 */
async function resolveDispatchRunnerImage(
  config: AppConfig,
  mapping: RepoMapping,
  ghToken: string,
): Promise<string | undefined> {
  return resolveRunnerImageForDispatch({
    owner: mapping.owner,
    repo: mapping.repo,
    token: ghToken,
    defaultImage: config.sessionImage,
    runnerImageExplicit: config.runnerImageExplicit,
  });
}

// Exported for direct testing of the pre-launch-failure release path — see
// "real entry-point/monitor regressions" in dispatch-routing.test.ts. Not part of the
// module's public API otherwise; every production call site is within this file.
/** "both" mode: GHA is primary, Fly the shadow. Decision 6: an opted-in project gets no Fly shadow
 *  (the GHA primary refused it), so the shadow is skipped rather than promoted. */
export async function dispatchBothMode(
  config: AppConfig,
  provider: TicketingProvider,
  issue: DispatchableIssue,
  mapping: RepoMapping,
  prior: { count: number; lastDispatchedAt: number | null },
  runnerMode: string,
  baseBranch: string,
  baseBranchFieldValue: string | null,
): Promise<void> {
  await dispatchGitHubActions(config, provider, issue, mapping, prior, runnerMode, baseBranch, baseBranchFieldValue);
  if (issue.issueModels === undefined && !isManagedProject(issue.scopeKey)) {
    await dispatchFlyMachine(config, provider, issue, mapping, prior, runnerMode, baseBranch, baseBranchFieldValue, true);
  }
}

export async function dispatchGitHubActions(
  config: AppConfig,
  provider: TicketingProvider,
  issue: DispatchableIssue,
  mapping: RepoMapping,
  prior: { count: number; lastDispatchedAt: number | null },
  runnerMode: string,
  baseBranch: string,
  /** The validated "AI-Implement Base Branch" field value, or null when unset. Distinct
   *  from baseBranch, which also covers the feature-branch-grouping fallback. */
  baseBranchFieldValue: string | null,
  /** Typed trusted-preparation seam (AII-958 composes it): private credentials such as a
   *  model-auth grant. Requires supportsPrivateRunConfig at the exact workflow/ref; an
   *  unsupported reader fails before launch rather than dropping them. */
  trustedCredentials?: RunCredentialsV1,
): Promise<void> {
  // Final admission authority: one transaction reserves team capacity and per-issue
  // occupancy before any credential mint or launch call. canDispatch (checked earlier,
  // in poll()) is only the preview.
  const dispatchId = crypto.randomUUID();
  const admission = acquireDispatch({
    dispatchId,
    issueId: issue.id,
    issueIdentifier: issue.identifier,
    kind: "implementation",
    teamKey: issue.scopeKey,
    maxInProgressAiIssues: mapping.maxInProgressAiIssues,
    backend: "github-actions",
  });
  if (!admission.ok) return;

  // Managed model authentication (AII-1420): decided after admission and before any run token is minted.
  // The decision carries the frozen snapshot and the one-shot bootstrap; a refusal launches nothing.
  const managedRuntime = getModelAuthRuntime(config);
  let managedDecision: Extract<ManagedDispatchDecision, { kind: "legacy" | "launch" }> = { kind: "legacy" };
  if (issue.issueModels !== undefined || isManagedProject(issue.scopeKey, dispatchId)) {
    let decision: ManagedDispatchDecision;
    try {
      decision = await prepareManagedDispatch(
        { dispatchId, projectKey: issue.scopeKey, issueModels: issue.issueModels, backend: "github-actions", owner: mapping.owner, repo: mapping.repo, workflowFile: mapping.workflowFile },
        managedRuntime,
      );
    } catch (err) {
      admission.release("launch_rejected");
      throw err;
    }
    console.log(`[poll] Managed dispatch for ${issue.identifier}: ${decision.kind}${"code" in decision ? ` (${decision.code})` : ""}`);
    if (decision.kind === "legacy" || decision.kind === "launch") {
      managedDecision = decision;
    } else {
      admission.release("launch_rejected");
      if (decision.kind === "refuse") {
        await provider.markImplementationFailed(issue.id, issue.scopeKey, refusalText(decision));
        // Count the refusal so a persistently refused issue parks instead of re-commenting every poll.
        const breakerRefuse = recordDispatchFailure(issue.id, "implementation", decision.code, { project: issue.scopeKey, identifier: issue.identifier });
        if (breakerRefuse.tripped) {
          await fireBreakerTrip(config, provider, issue.id, issue.identifier, "implementation", breakerRefuse.failures, decision.code);
        }
      } else {
        console.log(`[poll] ${refusalText(decision)} (${issue.identifier})`);
      }
      return;
    }
  }

  // True whenever base_branch is forwarded as a legacy workflow input — set by the
  // field OR by feature-branch grouping. Used only to attribute a 422 below.
  const implSentBaseBranch = baseBranch !== mapping.defaultBranch;

  // Pure prep — no launch call has fired yet. A throw anywhere in here (e.g. an
  // installation-token mint failure) is by construction a definitive non-launch, so
  // the grant is revoked by the prep and the reservation is released here, unlike the
  // launch call after it, whose failure modes are deliberately not all definitive.
  const launch = await prepareImplementationLaunch({
    config, issue, mapping, dispatchId, baseBranch, managedDecision, managedRuntime,
    trustedCredentials,
    resolveRunnerImage: resolveDispatchRunnerImage,
    isGroupingParentDispatch,
  }).catch((err) => {
    admission.release("launch_rejected");
    throw err;
  });
  const { ghToken, runnerImage, contract } = launch;

  const launched = await launchImplementationRun({
    config, provider, issue, mapping, launch, implSentBaseBranch, managedDecision, managedRuntime,
    fireBreakerTrip,
    onRejected: () => admission.release("launch_rejected"),
  });
  if (launched.outcome !== "accepted") return;

  markDispatched(issue.id, issue.scopeKey, issue.identifier, issue.title);
  const jobId = appendLog({
    issueId: issue.id,
    issueIdentifier: issue.identifier,
    issueTitle: issue.title,
    teamKey: issue.scopeKey,
    repo: `${mapping.owner}/${mapping.repo}`,
    issueState: issue.nativeStatus,
    dispatchId,
    admissionGeneration: admission.admissionGeneration,
    dispatchNumber: prior.count + 1,
    executionMode: "github-actions",
    runnerMode,
    sessionImage: runnerImage ?? null,
    contract,
    groupingParent: isGroupingParentDispatch(issue),
    trackerKind: mapping.ticketingProvider ?? null,
    issueUrl: provider.issueUrl(issue),
  });

  // Suppress pending notifications for earlier failed attempts — they're stale.
  const suppressed = suppressStaleNotifications(issue.id, jobId);
  if (suppressed > 0) {
    console.log(`[poll] Suppressed ${suppressed} stale notification(s) for ${issue.identifier} (superseded by new dispatch)`);
  }

  await postDispatch(config, provider, issue, mapping, ghToken, jobId, "github-actions");

  postBranchComment(provider, issue, baseBranchFieldValue, mapping.defaultBranch, "implementation");

  console.log(`[poll] Dispatched ${issue.identifier} -> ${mapping.owner}/${mapping.repo} (github-actions, image: ${runnerImage ?? "workflow-default"})`);
}

// ---------- Dispatch: Planning ----------

/**
 * Dispatch the planning workflow for an issue that needs planning.
 * Routes via resolveExecutionBackend: GHA (primary, also handles shadow to avoid
 * double-posting Linear comments), Fly Machines, or local Docker. Uses
 * AI-Planning label as the in-progress marker and intentionally does NOT call
 * markDispatched() so the dedup table stays clear for the subsequent
 * implementation dispatch.
 */
export type PlanningDispatchContext = {
  backend: ExecutionBackend;
  runnerMode: string;
  /** Validated "AI-Implement Base Branch" field value, the resolved feature-branch
   *  chain target (when the field is unset and the chain's branch already exists),
   *  or the mapping default — in that precedence order. */
  resolvedPlanningBranch: string;
  /** The validated field value itself, or null when unset — distinct from
   *  resolvedPlanningBranch, which may instead resolve to the feature-branch chain
   *  target or fall back to the mapping default. */
  planningFieldValue: string | null;
};

/**
 * Pre-admission checks and the base-branch credential mint for planning dispatch,
 * run once in poll() before dispatchPlanning is called — mirroring the
 * implementation path, where this same work (checkForcedPathEligibility,
 * validateIssueBaseBranch) happens in poll() ahead of dispatchGitHubActions /
 * dispatchFlyMachine / dispatchLocalDocker.
 *
 * dispatchPlanning itself also defers `buildPlanningContextInputs` — a real Linear
 * GraphQL call — until after its own admission check succeeds (acquireDispatch
 * directly on the GHA path, or dispatchSession's internal acquireDispatch on the
 * fly-machines/local-docker path), so no network call of any kind runs before capacity
 * is reserved (AII-783 second review round on PR #681: an earlier version of this
 * refactor moved the pre-admission checks here but left buildPlanningContextInputs as
 * dispatchPlanning's actual first statement).
 * Returns null when the issue must not be dispatched this tick — every reason is
 * already logged/marked by this function, so the caller only needs to skip.
 */
export async function preparePlanningDispatch(
  config: AppConfig,
  provider: TicketingProvider,
  issue: DispatchableIssue,
  mapping: RepoMapping,
): Promise<PlanningDispatchContext | null> {
  if (!mapping.planningWorkflowFile) {
    console.warn(
      `[poll] Planning enabled for team ${issue.scopeKey} but planningWorkflowFile is not set — skipping ${issue.identifier}`,
    );
    return null;
  }

  const { mode: runnerMode } = getRunnerMode();
  const backend = resolveExecutionBackend(runnerMode, mapping.executionMode);

  // AII-306: same forced-mode eligibility guard as implementation dispatch.
  const planningEligibility = checkForcedPathEligibility(runnerMode, mapping, Boolean(config.flySessionsApp));
  if (!planningEligibility.eligible) {
    const pointer = pointAtSetupChecks({ ids: [planningEligibility.check], project: issue.scopeKey, cause: "launch-refused" });
    console.log(
      `[poll] Skipping planning for ${issue.identifier}: forced runner mode "${runnerMode}" but team ${issue.scopeKey} is ineligible — ${planningEligibility.reason}${pointer}`,
    );
    return null;
  }

  // AII-430: every planning execution path (GHA, Fly, local Docker) advances the
  // ticket through the runner callback. Without it the run cannot report, the
  // label never reaches Plan-Complete, and planning re-dispatches every poll.
  const callbackBlockReason = planningDispatchBlockReason(config);
  if (callbackBlockReason) {
    console.error(
      `[poll] Refusing to dispatch planning for ${issue.identifier}: ${callbackBlockReason}${pointAtSetupChecks({ ids: ["callback.config"], cause: "planning-refused" })}`,
    );
    return null;
  }

  // Validate the "AI-Implement Base Branch" field before planning dispatch: planning
  // clones this branch, so the check must run before any dispatch work. Placed after
  // the early returns above so an unrelated skip (bedrock, missing credential, missing
  // Fly config) still reports its own reason rather than an installation error.
  // The token is only fetched when there is a value to validate — validateIssueBaseBranch
  // short-circuits without touching ghToken when issue.baseBranch is unset, which is
  // always the case for Linear (the field is Jira-only). getInstallationToken is
  // per-owner cached, so the later unconditional fetches are cache hits.
  const planningValidated = await validateIssueBaseBranch({
    ghToken: issue.baseBranch
      ? await getInstallationToken(config.githubAppId, config.githubAppPrivateKey, mapping.owner)
      : "",
    owner: mapping.owner,
    repo: mapping.repo,
    issue,
    markFailed: (id, sk, reason) => provider.markPlanningFailed(id, sk, reason),
  });
  if (planningValidated.refused) return null;

  // Resolve the planning base the same way the implementation base is resolved
  // (AII-898): the Jira per-issue field wins when set (validateIssueBaseBranch already
  // refuses the field+chain combination above, so branch !== null here implies an empty
  // chain); otherwise a non-empty featureBranchChain resolves to the feature branch the
  // implementation run will build on, read-only (resolvePlanningBranch never creates
  // branches — only resolveBaseBranch, on the implementation path, does that). The token
  // is only minted when there's a chain to check, keeping this a no-op for flat issues.
  let resolvedPlanningBranch: string;
  if (planningValidated.branch) {
    resolvedPlanningBranch = planningValidated.branch;
  } else if ((issue.featureBranchChain ?? []).length > 0) {
    const chainGhToken = await getInstallationToken(config.githubAppId, config.githubAppPrivateKey, mapping.owner);
    resolvedPlanningBranch =
      (await resolvePlanningBranch({ ghToken: chainGhToken, issue, mapping })) ?? mapping.defaultBranch;
  } else {
    resolvedPlanningBranch = mapping.defaultBranch;
  }

  return { backend, runnerMode, resolvedPlanningBranch, planningFieldValue: planningValidated.branch };
}

// Submit only safe launch context; credentials are resolved by the workflow at launch.
export async function submitImplementationRun(
  _config: AppConfig,
  issue: DispatchableIssue,
  mapping: RepoMapping,
  ctx: {
    backend: ExecutionBackend;
    runnerMode: string;
    baseBranch: string;
    baseBranchFieldValue: string | null;
  },
): Promise<void> {
  if (!restateCanServe()) {
    console.log(`[poll] Implementation for ${issue.identifier} skipped: Restate unavailable`);
    return;
  }
  const dispatchId = crypto.randomUUID();
  const { backend } = ctx;
  // Advisory only: the workflow's reserve step owns admission and deduplication.
  const decision = canDispatch({
    issueId: issue.id,
    kind: "implementation",
    teamKey: issue.scopeKey,
    maxInProgressAiIssues: mapping.maxInProgressAiIssues,
  });
  if (!decision.ok) return;
  const launchContext: Record<string, string> = {
    [IMPLEMENTATION_CONTEXT_BASE_BRANCH_KEY]: ctx.baseBranch,
    [IMPLEMENTATION_CONTEXT_RUNNER_MODE_KEY]: ctx.runnerMode,
    [IMPLEMENTATION_CONTEXT_GROUPING_PARENT_KEY]: String(isGroupingParentDispatch(issue)),
  };
  if (issue.issueModels !== undefined) launchContext[IMPLEMENTATION_CONTEXT_ISSUE_MODELS_KEY] = "true";
  if (ctx.baseBranchFieldValue) {
    launchContext[IMPLEMENTATION_CONTEXT_BASE_BRANCH_FIELD_VALUE_KEY] = ctx.baseBranchFieldValue;
  }
  const submitted = await createImplementationRunIngressClient().submit(dispatchId, {
    dispatchId, teamKey: issue.scopeKey, issueId: issue.id, issueIdentifier: issue.identifier,
    launchContext, maxJobMinutes: normalizeGithubActionsJobTimeoutMinutes(mapping.maxJobMinutes), backend,
  });
  if (submitted.status === "unavailable") {
    console.log(`[poll] Implementation for ${issue.identifier} skipped: Restate unavailable`);
    return;
  }
  if (submitted.status === "not-found") {
    console.log(`[poll] Implementation for ${issue.identifier} skipped: the ImplementationRun service is not registered`);
    return;
  }
  console.log(`[poll] Submitted ImplementationRun for ${issue.identifier} dispatch=${dispatchId} backend=${backend} (${submitted.status})`);
  if (submitted.status === "conflict") {
    console.log(`[poll] Existing ImplementationRun owns dispatch=${dispatchId}`);
  }
}

// The poll submits safe context; PlanningRun owns reservation and launch on every backend.
export async function dispatchPlanning(
  _config: AppConfig,
  _provider: TicketingProvider,
  issue: DispatchableIssue,
  mapping: RepoMapping,
  ctx: PlanningDispatchContext,
): Promise<void> {
  const { backend, resolvedPlanningBranch, planningFieldValue } = ctx;

  if (!restateCanServe()) {
    console.log(`[poll] Planning for ${issue.identifier} skipped: Restate unavailable`);
    return;
  }
  const dispatchId = crypto.randomUUID();
  // Non-binding pre-check only: the workflow takes the reservation in its first step, so a crash here leaves no row.
  const decision = canDispatch({
    issueId: issue.id,
    kind: "planning",
    teamKey: issue.scopeKey,
    maxInProgressAiIssues: mapping.maxInProgressAiIssues,
  });
  if (!decision.ok) return;
  const planningContext: Record<string, string> = { [PLANNING_CONTEXT_BRANCH_KEY]: resolvedPlanningBranch };
  if (backend !== "github-actions") {
    planningContext[PLANNING_CONTEXT_ISSUE_TITLE_KEY] = issue.title;
    // Short queries from the title and the issue's declared files; a list with no query keeps
    // the workflow on its legacy single title search (AII-2427).
    const lessonQueries = pastLessonsQueries({ title: issue.title, files: [...parseDeclaredFiles(issue.description)] });
    if (lessonQueries.length > 0) planningContext[PLANNING_CONTEXT_LESSON_QUERIES_KEY] = JSON.stringify(lessonQueries);
  }
  if (planningFieldValue) planningContext[PLANNING_CONTEXT_FIELD_VALUE_KEY] = planningFieldValue;
  const submitted = await createPlanningRunIngressClient().submit(dispatchId, {
    dispatchId,
    teamKey: issue.scopeKey,
    issueId: issue.id,
    issueIdentifier: issue.identifier,
    backend,
    planningContext,
  });
  if (submitted.status === "unavailable") {
    console.log(`[poll] Planning for ${issue.identifier} skipped: Restate unavailable`);
    return;
  }
  if (submitted.status === "not-found") {
    console.log(`[poll] Planning for ${issue.identifier} skipped: the PlanningRun service is not registered`);
    return;
  }
  console.log(`[poll] Submitted PlanningRun for ${issue.identifier} dispatch=${dispatchId} backend=${backend} (${submitted.status})`);
}

// ---------- Shared session-dispatch core ----------

// Fly's createMachine throws a generic Error with the HTTP status embedded in the
// message ("Failed to create machine in <app> (<status>): <body>"). A 4xx means Fly's
// API rejected the request before creating anything — a definitive non-launch safe to
// release. A 5xx, a network/timeout error, or any other shape is ambiguous (the machine
// may have been created despite the failed response) and must stay held.
function isDefinitiveFlyRejectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const match = /\((\d{3})\)/.exec(err.message);
  if (!match) return false;
  const status = Number(match[1]);
  return status >= 400 && status < 500;
}

// startLocalRunnerContainer runs `docker run -d` over the local Docker socket and awaits
// its exit before returning. That is not immune to a lost response the way a remote HTTP
// call is not immune either: the daemon can create the container and the CLI process can
// still fail to report success back to us (killed, socket dropped, daemon restart mid-call).
// Unlike Fly's HTTP status, the docker CLI gives no structured signal that distinguishes
// "rejected before creation" from "created but the response was lost", so — mirroring the
// conservative default `shouldReleaseAdmissionOnDispatchError` already applies when no
// classifier is given — every post-`markLaunchAttempted` throw here stays uncertain rather
// than being treated as proof nothing launched (AII-783 review, second round, on PR #681).
function isDefinitiveLocalDockerLaunchFailure(): boolean {
  return false;
}

interface SessionBackendResult {
  machineId: string;
  sessionImage: string;
  ghToken: string;
  executionMode: "fly-machines" | "local-docker";
  statusComment: { machineName: string; logsUrl?: string } | null;
  dispatchedLogLine?: string;
  machineSize?: MachineSize;
  computeStartedAt?: number;
}

/**
 * Whether a `dispatchSession` backend's thrown error is a proven non-launch, safe to
 * release the admission reservation for. A throw before the backend ever called
 * `markLaunchAttempted` is always a definitive non-launch — the actual launch call was
 * never reached. Once launchAttempted, fall back to the backend's own classifier
 * (undefined means "stay uncertain"). Exported as a pure seam for direct testing — see
 * dispatch-routing.test.ts.
 */
export function shouldReleaseAdmissionOnDispatchError(
  launchAttempted: boolean,
  err: unknown,
  isDefinitiveLaunchFailure?: (err: unknown) => boolean,
): boolean {
  return !launchAttempted || (isDefinitiveLaunchFailure?.(err) ?? false);
}

/** A reservation the caller of `dispatchSession` already holds. The caller owns it, so
 * `dispatchSession` neither acquires nor releases it. */
export interface HeldReservation {
  dispatchId: string;
  admission: Extract<AcquireDispatchOutcome, { ok: true }>;
}

/** What `dispatchSession` reports to a caller that cares (the shadow and implementation
 * callers ignore it). `admitted: false` means `acquireDispatch` refused and nothing ran. */
export type DispatchSessionResult =
  | { admitted: false; refusal?: string }
  | { admitted: true; machineId: string; executionMode: "fly-machines" | "local-docker" };

export async function dispatchSession(
  config: AppConfig,
  provider: TicketingProvider,
  issue: DispatchableIssue,
  mapping: RepoMapping,
  prior: { count: number; lastDispatchedAt: number | null },
  runnerMode: string,
  opts: {
    phase: "implementation" | "planning";
    tokenTtlSeconds: number;
    doMarkDispatched: boolean;
    shadow: boolean;
    /** Admission backend label for the acquire call. Ignored when shadow is true —
     *  the shadow Fly dispatch mirrors an already-admitted GHA primary and must not
     *  compete for (or be blocked by) the same issue's reservation. */
    backendKind: "fly-machines" | "local-docker";
    /** Managed model authentication (AII-958). Absent means the caller is not wired: an
     *  opted-in project then refuses with `phase_not_wired` instead of launching legacy. */
    managedAuth?: { runtime: ModelAuthRuntime; workflowFile: string };
    /** Classifies a thrown backend() error, once the backend has called
     *  `markLaunchAttempted`, as a proven non-launch (safe to release the reservation)
     *  versus an ambiguous failure (must stay held for the matching Legacy monitor to
     *  resolve). Omit when the backend has no reliable "never launched" signal for its
     *  actual launch call — every post-attempt throw then stays uncertain. Irrelevant to
     *  a throw before `markLaunchAttempted` is called: that is always definitive, since
     *  the launch call itself was never reached. */
    isDefinitiveLaunchFailure?: (err: unknown) => boolean;
    backend: (input: {
      sessionToken: string;
      machineNonce: string;
      runnerCallbackUrl: string;
      runToken: string;
      runProgressToken: string;
      runPublicationToken?: string;
      /** `legacy` for today's path; `launch` carries the snapshot and the one-shot bootstrap. */
      managedAuth: Extract<ManagedDispatchDecision, { kind: "legacy" | "launch" }>;
      /** Call immediately before the actual launch call (createMachine / the local
       *  Docker spawn) — everything the backend does before this point (minting a
       *  credential, resolving an image) is provably side-effect-free for the
       *  reservation, so a throw before this call is always a definitive non-launch. */
      markLaunchAttempted: () => void;
    }) => Promise<SessionBackendResult>;
    onPostDispatch?: (
      config: AppConfig,
      provider: TicketingProvider,
      issue: DispatchableIssue,
      mapping: RepoMapping,
      ghToken: string,
      jobId: number,
      executionMode: "github-actions" | "fly-machines" | "local-docker",
    ) => Promise<void>;
    /** When set, post a ticket comment naming the base branch, gated on the validated
     *  "AI-Implement Base Branch" field value (fieldValue), NOT on the fully-resolved
     *  base — see postBranchComment for why that distinction matters. Uses opts.phase
     *  for the comment text. */
    branchInfo?: { fieldValue: string | null; defaultBranch: string };
  },
  /** A reservation the caller already holds. When given, its dispatch id is used,
   *  `acquireDispatch` is not called, and the reservation is never released here. */
  reservation?: HeldReservation,
): Promise<DispatchSessionResult> {
  const sessionToken = generateSessionToken();
  const machineNonce = generateMachineNonce();
  const dispatchId = reservation?.dispatchId ?? crypto.randomUUID();

  // Final admission authority — see the matching comment in dispatchGitHubActions.
  // Skipped for the shadow Fly mirror: the primary (GHA) dispatch already holds the
  // reservation for this issue, and the shadow run is not a competing dispatch path.
  let admission: Extract<AcquireDispatchOutcome, { ok: true }> | null = null;
  if (!opts.shadow && !reservation) {
    const decision = acquireDispatch({
      dispatchId,
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      kind: opts.phase,
      teamKey: issue.scopeKey,
      maxInProgressAiIssues: mapping.maxInProgressAiIssues,
      backend: opts.backendKind,
    });
    if (!decision.ok) return { admitted: false };
    admission = decision;
  }

  // Managed model authentication: decided before any run token is minted. Only an
  // admission acquired here is released; a caller-held reservation is never ours to free.
  let managedDecision: Extract<ManagedDispatchDecision, { kind: "legacy" | "launch" }> = { kind: "legacy" };
  if (!opts.managedAuth) {
    if (issue.issueModels !== undefined || isManagedProject(issue.scopeKey, dispatchId)) {
      admission?.release("launch_rejected");
      console.warn(`[poll] Managed dispatch for ${issue.identifier}: phase_not_wired (${opts.phase}); nothing launched`);
      return { admitted: false, refusal: "phase_not_wired" };
    }
  } else if (opts.shadow && isManagedProject(issue.scopeKey, dispatchId)) {
    return { admitted: false };
  } else {
    const decision = await prepareManagedDispatch(
      { dispatchId, projectKey: issue.scopeKey, issueModels: issue.issueModels, backend: opts.backendKind, owner: mapping.owner, repo: mapping.repo, workflowFile: opts.managedAuth.workflowFile },
      opts.managedAuth.runtime,
    );
    console.log(
      `[poll] Managed dispatch for ${issue.identifier}: ${decision.kind}${"code" in decision ? ` (${decision.code})` : ""}`,
    );
    if (decision.kind === "legacy" || decision.kind === "launch") {
      managedDecision = decision;
    } else {
      admission?.release("launch_rejected");
      if (decision.kind === "refuse") {
        const text = refusalText(decision);
        // A failed write must not skip the count below, or the refusal repeats every poll without parking.
        await (opts.phase === "implementation"
          ? provider.markImplementationFailed(issue.id, issue.scopeKey, text)
          : provider.markPlanningFailed(issue.id, issue.scopeKey, text))
          .catch((err) => console.error(`[poll] Refusal comment failed for ${issue.identifier}:`, err));
        // Count the refusal so a persistently refused issue parks instead of re-commenting every poll.
        const breakerRefuse = recordDispatchFailure(issue.id, opts.phase, decision.code, { project: issue.scopeKey, identifier: issue.identifier });
        if (breakerRefuse.tripped) {
          await fireBreakerTrip(config, provider, issue.id, issue.identifier, opts.phase, breakerRefuse.failures, decision.code);
        }
      } else {
        console.log(`[poll] ${refusalText(decision)} (${issue.identifier})`);
      }
      return { admitted: false, refusal: decision.code };
    }
  }

  let launchAttempted = false;
  const markLaunchAttempted = () => {
    launchAttempted = true;
  };

  let result: SessionBackendResult;
  try {
    let runnerCallbackUrl = "";
    let tokens: Partial<LaunchTokens> = {};
    if (config.runnerCallbackBaseUrl && config.runnerTokenSecret) {
      tokens = mintLaunchTokens({
        issueId: issue.id,
        mappingTeamKey: issue.scopeKey,
        phase: opts.phase,
        dispatchId,
        repository: `${mapping.owner}/${mapping.repo}`,
        ttlSeconds: opts.tokenTtlSeconds,
        secret: config.runnerTokenSecret,
      });
      runnerCallbackUrl = config.runnerCallbackBaseUrl;
    }
    result = await opts.backend({
      sessionToken,
      machineNonce,
      runnerCallbackUrl,
      runToken: tokens.runToken ?? "",
      runProgressToken: tokens.runProgressToken ?? "",
      runPublicationToken: tokens.runPublicationToken,
      managedAuth: managedDecision,
      markLaunchAttempted,
    });
  } catch (err) {
    if (managedDecision.kind === "launch" && opts.managedAuth) {
      settleLaunch(managedDecision, classifyLaunchError(opts.backendKind, launchAttempted, err), opts.managedAuth.runtime);
    }
    if (admission && shouldReleaseAdmissionOnDispatchError(launchAttempted, err, opts.isDefinitiveLaunchFailure)) {
      admission.release("launch_rejected");
    }
    throw err;
  }

  if (opts.doMarkDispatched) {
    markDispatched(issue.id, issue.scopeKey, issue.identifier, issue.title);
  }

  // AII-194: if anything after markDispatched throws, clean up the orphaned dedup row
  // so the issue can be re-dispatched and the failure is counted.
  try {
    const jobId = appendLog({
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      issueTitle: issue.title,
      teamKey: issue.scopeKey,
      repo: `${mapping.owner}/${mapping.repo}`,
      issueState: issue.nativeStatus,
      dispatchId,
      admissionGeneration: (admission ?? reservation?.admission)?.admissionGeneration ?? null,
      dispatchNumber: prior.count + 1,
      executionMode: result.executionMode,
      machineNonce,
      machineId: result.machineId,
      runnerMode,
      sessionImage: result.sessionImage,
      phase: opts.phase,
      groupingParent: opts.phase === "implementation" && isGroupingParentDispatch(issue),
      trackerKind: mapping.ticketingProvider ?? null,
      issueUrl: provider.issueUrl(issue),
      machineSize: result.machineSize ?? null,
      computeStartedAt: result.computeStartedAt ?? null,
    });

    if (!opts.shadow) {
      const suppressed = suppressStaleNotifications(issue.id, jobId);
      if (suppressed > 0) {
        console.log(`[poll] Suppressed ${suppressed} stale notification(s) for ${issue.identifier} (superseded by new dispatch)`);
      }

      const doPostDispatch = opts.onPostDispatch ?? postDispatch;
      await doPostDispatch(config, provider, issue, mapping, result.ghToken, jobId, result.executionMode);

      // No-op unless the caller passed branchInfo — the shadow Fly dispatch
      // deliberately passes none, so "both" mode posts exactly once.
      if (opts.branchInfo) {
        postBranchComment(provider, issue, opts.branchInfo.fieldValue, opts.branchInfo.defaultBranch, opts.phase);
      }

      if (result.statusComment) {
        postStatusComment(provider, issue.id, {
          type: "machine_created",
          machineName: result.statusComment.machineName,
        }, result.statusComment.logsUrl).catch((err) => {
          console.error(`[poll] Failed to post machine_created status for ${issue.identifier}:`, err);
        });
      }
    }

    if (result.dispatchedLogLine) {
      console.log(result.dispatchedLogLine);
    }
  } catch (err) {
    if (opts.doMarkDispatched) {
      deleteDispatched(issue.id);
    }
    const _brSession = recordDispatchFailure(issue.id, opts.phase, "dispatch_error", { project: issue.scopeKey, identifier: issue.identifier });
    if (_brSession.tripped) {
      await fireBreakerTrip(config, provider, issue.id, issue.identifier, opts.phase, _brSession.failures, "dispatch_error");
    }
    throw err;
  }

  return { admitted: true, machineId: result.machineId, executionMode: result.executionMode };
}

// ---------- Dispatch: Fly Machines ----------

// Exported for direct testing of the launch contract — see the matching comment on
// dispatchGitHubActions. Not part of the module's public API otherwise.
export async function dispatchFlyMachine(
  config: AppConfig,
  provider: TicketingProvider,
  issue: DispatchableIssue,
  mapping: RepoMapping,
  prior: { count: number; lastDispatchedAt: number | null },
  runnerMode: string,
  baseBranch: string,
  /** The validated "AI-Implement Base Branch" field value, or null when unset. */
  baseBranchFieldValue: string | null,
  shadow = false,
): Promise<void> {
  if (mapping.provider === "bedrock") {
    const level = shadow ? "warn" : "error";
    console[level](
      `[poll] ${shadow ? "Shadow Fly dispatch skipped" : "Cannot dispatch"} ${issue.identifier} via Fly Machines: provider=bedrock is not supported on fly-machines`,
    );
    return;
  }

  if (!config.flySessionsToken || !config.flySessionsApp) {
    const level = shadow ? "warn" : "error";
    console[level](`[poll] ${shadow ? "Shadow Fly dispatch skipped" : "Cannot dispatch"} ${issue.identifier} via Fly Machines: FLY_SESSIONS_TOKEN or FLY_SESSIONS_APP not set`);
    return;
  }

  if (!config.anthropicApiKey && !config.claudeOAuthToken && issue.issueModels === undefined && !isManagedProject(issue.scopeKey)) {
    const level = shadow ? "warn" : "error";
    console[level](`[poll] ${shadow ? "Shadow Fly dispatch skipped" : "Cannot dispatch"} ${issue.identifier} via Fly Machines: neither ANTHROPIC_API_KEY nor CLAUDE_CODE_OAUTH_TOKEN is set`);
    return;
  }

  await dispatchSession(config, provider, issue, mapping, prior, runnerMode, {
    phase: "implementation",
    tokenTtlSeconds: implementationTtlSeconds(mapping.maxJobMinutes),
    doMarkDispatched: !shadow,
    shadow,
    backendKind: "fly-machines",
    managedAuth: { runtime: getModelAuthRuntime(config), workflowFile: mapping.workflowFile },
    isDefinitiveLaunchFailure: isDefinitiveFlyRejectionError,
    branchInfo: shadow ? undefined : { fieldValue: baseBranchFieldValue, defaultBranch: mapping.defaultBranch },
    backend: async (input) => {
      const launched = await launchImplementationFlySession({ config, issue, mapping, baseBranch, shadow, input, isGroupingParentDispatch });
      // postDispatch reads ghToken only for GitHub Actions, so the session result never carries one.
      return { ...launched, ghToken: "" };
    },
  });
}

// ---------- Dispatch: Local Docker ----------

// Exported for direct testing of the pre-launch-failure release path — see the matching
// comment on dispatchGitHubActions.
export async function dispatchLocalDocker(
  config: AppConfig,
  provider: TicketingProvider,
  issue: DispatchableIssue,
  mapping: RepoMapping,
  prior: { count: number; lastDispatchedAt: number | null },
  runnerMode: string,
  baseBranch: string,
  /** The validated "AI-Implement Base Branch" field value, or null when unset. Distinct
   *  from baseBranch, which also covers the feature-branch-grouping fallback. */
  baseBranchFieldValue: string | null,
): Promise<void> {
  if (mapping.provider === "bedrock") {
    console.error(`[poll] Cannot dispatch ${issue.identifier} via local Docker: provider=bedrock is not supported on container runners`);
    return;
  }

  if (!config.anthropicApiKey && !config.claudeOAuthToken && issue.issueModels === undefined && !isManagedProject(issue.scopeKey)) {
    console.error(`[poll] Cannot dispatch ${issue.identifier} via local Docker: neither ANTHROPIC_API_KEY nor CLAUDE_CODE_OAUTH_TOKEN is set`);
    return;
  }

  await dispatchSession(config, provider, issue, mapping, prior, runnerMode, {
    phase: "implementation",
    tokenTtlSeconds: implementationTtlSeconds(mapping.maxJobMinutes),
    doMarkDispatched: true,
    shadow: false,
    backendKind: "local-docker",
    managedAuth: { runtime: getModelAuthRuntime(config), workflowFile: mapping.workflowFile },
    isDefinitiveLaunchFailure: isDefinitiveLocalDockerLaunchFailure,
    branchInfo: { fieldValue: baseBranchFieldValue, defaultBranch: mapping.defaultBranch },
    backend: async (input) => {
      const launched = await launchImplementationLocalSession({ config, issue, mapping, baseBranch, input, isGroupingParentDispatch });
      // postDispatch reads ghToken only for GitHub Actions, so the session result never carries one.
      return { ...launched, ghToken: "" };
    },
  });
}

// ---------- Shared post-dispatch logic ----------

async function postDispatch(
  config: AppConfig,
  provider: TicketingProvider,
  issue: DispatchableIssue,
  mapping: RepoMapping,
  ghToken: string,
  jobId: number,
  actualExecutionMode: "github-actions" | "fly-machines" | "local-docker",
): Promise<void> {
  // Mark implementing — add AI-Working label and move issue state if needed.
  await provider.markImplementing(issue.id, issue.scopeKey);

  // Send dispatch notification
  if (config.notifyWebhookUrl) {
    notify(config.notifyType, config.notifyWebhookUrl, {
      issueIdentifier: issue.identifier,
      issueTitle: issue.title,
      issueUrl: provider.issueUrl(issue),
      repoFullName: `${mapping.owner}/${mapping.repo}`,
      phase: "implementation",
    }).catch((err) => console.error(`[poll] Notification failed:`, err));
  }

  // For GitHub Actions: try to find the run ID (best-effort).
  // Use the actual execution path rather than mapping.executionMode — the global
  // runner mode may override the per-team setting (e.g. gha override for a
  // fly-machines mapping), and we still need to link the run ID.
  if (actualExecutionMode === "github-actions") {
    try {
      const dispatchTime = new Date(Date.now() - 30_000);
      // Exclude already-claimed run IDs so concurrent dispatches in the same
      // poll cycle don't both bind to the same run.
      const runId = await findWorkflowRunId(
        ghToken,
        mapping.owner,
        mapping.repo,
        mapping.workflowFile,
        mapping.defaultBranch,
        dispatchTime,
        getClaimedRunIds(),
        issue.identifier,
      );
      if (runId) {
        if (attachJobRunIdIfMissing(jobId, runId)) {
          console.log(`[poll] Linked ${issue.identifier} to run ${runId}`);
        } else {
          console.log(`[poll] Skipped heuristic run link for ${issue.identifier}; job already has a run ID`);
        }
      } else {
        console.log(`[poll] Run ID not yet available for ${issue.identifier}, will retry next cycle`);
      }
    } catch (err) {
      console.error(`[poll] Failed to find run ID for ${issue.identifier}:`, err);
    }
  }
}

// ---------- Job monitoring ----------

/** Maximum age (ms) before a dispatched job without a run ID is marked timed_out. */
const RUN_ID_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

/** Job age limit (ms) for the Fly and local-docker monitors: the mapping's Job Timeout, same as GHA. */
function jobTimeoutMs(job: Job): number {
  const mapping = mappingForJob(getMappings(), job);
  return normalizeGithubActionsJobTimeoutMinutes(mapping?.maxJobMinutes) * 60_000;
}

/** Maximum characters to include in a Linear "Session Logs" comment. */
const LOG_MAX_CHARS = 5_000;

/**
 * Fetches the last 100 log lines from a Fly Machine and posts them to Linear
 * as a "Session Logs" comment.  Only called on failure/timeout paths — never
 * on successful sessions.
 *
 * Note: when a machine was already auto-destroyed (machineConclusion ===
 * "destroyed") the logs lookup may fail with 404 and no log dump is possible.  Callers
 * must skip this function for that path.
 */
async function postSessionLogs(
  config: AppConfig,
  provider: TicketingProvider,
  job: Job,
  context: string,
): Promise<void> {
  if (!config.flySessionsToken || !config.flySessionsApp || !job.machineId || !job.issueId) return;
  try {
    const logs = await fetchMachineLogs(config.flySessionsToken, config.flySessionsApp, job.machineId);
    if (!logs) return;

    const raw = logs.length > LOG_MAX_CHARS ? logs.slice(-LOG_MAX_CHARS) : logs;
    // Drop a possible partial first line introduced by the character-level slice
    const body = logs.length > LOG_MAX_CHARS ? raw.replace(/^[^\n]*\n/, "") : raw;

    await provider.postComment(
      job.issueId,
      `**Session Logs** (${context})\n\`\`\`\n${body}\n\`\`\``,
    );
    console.log(`[monitor] Posted session logs for ${job.issueIdentifier} (${context})`);
  } catch (err) {
    console.error(`[monitor] Failed to post session logs for ${job.issueIdentifier} (${context}):`, err);
  }
}

async function postLocalContainerLogs(
  provider: TicketingProvider,
  job: Job,
  context: string,
): Promise<void> {
  if (!job.machineId || !job.issueId) return;
  try {
    const logs = await fetchLocalContainerLogs(job.machineId);
    if (!logs) return;

    const raw = logs.length > LOG_MAX_CHARS ? logs.slice(-LOG_MAX_CHARS) : logs;
    const body = logs.length > LOG_MAX_CHARS ? raw.replace(/^[^\n]*\n/, "") : raw;

    await provider.postComment(
      job.issueId,
      `**Local Docker Logs** (${context})\n\`\`\`\n${body}\n\`\`\``,
    );
    console.log(`[monitor] Posted local Docker logs for ${job.issueIdentifier} (${context})`);
  } catch (err) {
    console.error(`[monitor] Failed to post local Docker logs for ${job.issueIdentifier} (${context}):`, err);
  }
}

function postPushReviewNeedsAttention(jobId: number): boolean {
  const postPush = getStepRecord(jobId, "post-push-review");
  if (!postPush) return false;
  if (postPush.status === "failed") return true;

  try {
    const outputs = JSON.parse(postPush.outputsJson) as { approved?: unknown };
    return outputs.approved !== true;
  } catch {
    return false;
  }
}

/**
 * Resolve the TicketingProvider for a job using its teamKey to look up the
 * mapping. Returns null if no mapping is found (orphaned job after a mapping
 * was deleted).
 */
async function providerForJob(
  registry: ProviderRegistry,
  job: Job,
): Promise<TicketingProvider | null> {
  if (!job.teamKey) return null;
  const mapping = getMappings()[job.teamKey];
  if (!mapping) return null;
  return registry.forMapping(mapping);
}

/** Resolves a job's mapping by teamKey, falling back to a repo match (orphaned teamKey). */
function mappingForJob(
  teamRepoMap: Record<string, RepoMapping>,
  job: Job,
): RepoMapping | undefined {
  if (job.teamKey && teamRepoMap[job.teamKey]) return teamRepoMap[job.teamKey];
  if (!job.repo) return undefined;
  return Object.values(teamRepoMap).find((m) => `${m.owner}/${m.repo}` === job.repo);
}

/**
 * AII-791: before any Legacy monitor/boot-recovery outcome action (a status write, a
 * destroy/remove, a ticket reset), read the row's immutable admission owner and skip
 * entirely when it names a Restate attempt — Restate's own workflow owns confirming that
 * attempt's termination and releasing its reservation, not this poller. A job with no
 * `dispatchId`, or no matching admission row (historical/unreserved dispatch, or one that
 * never went through `acquireDispatch`), is unaffected — it keeps the existing Legacy
 * handling this function guards.
 */
function isRestateOwnedJob(job: Job): boolean {
  if (!job.dispatchId) return false;
  return readAdmission(job.dispatchId)?.lifecycleOwner.kind === "restate";
}

/**
 * Resolves a mode-appropriate stopRunner for a TTL-expired job, mirroring
 * monitorFlyMachineJob's and monitorLocalDockerJob's own timeout stopRunner
 * callbacks. Returns undefined for GHA jobs (and for fly/local jobs missing
 * the fields needed to stop them), which leaves remediateStuckJob's default
 * GHA-cancel path as the fallback.
 *
 * The returned callback resolves to whether the stop is confirmed (destroy/remove
 * succeeded, or 404/"already gone") — remediateStuckJob (AII-783) uses this to decide
 * whether the job's admission reservation may be released.
 */
function ttlStopRunnerForJob(config: AppConfig, job: Job): (() => Promise<boolean>) | undefined {
  if (job.executionMode === "fly-machines") {
    if (!config.flySessionsToken || !config.flySessionsApp || !job.machineId) return undefined;
    const machineId = job.machineId;
    return async () => {
      let confirmed = false;
      try {
        await destroyMachineRecorded(config, machineId, "ttl-stop", { issueIdentifier: job.issueIdentifier });
        confirmed = true;
        console.log(`[monitor] Destroyed timed-out machine ${machineId}`);
      } catch (err) {
        // Machine may already be gone — that's fine, and still confirmed.
        if (err instanceof Error && err.message.includes("404")) {
          confirmed = true;
        } else {
          console.error(`[monitor] Failed to destroy timed-out machine ${machineId}:`, err);
        }
      }
      invalidateNonce(job.id);
      return confirmed;
    };
  }
  if (job.executionMode === "local-docker") {
    if (!job.machineId) return undefined;
    const machineId = job.machineId;
    return async () => {
      let confirmed = false;
      try {
        await removeLocalContainer(machineId);
        confirmed = true;
        console.log(`[monitor] Removed timed-out local Docker container ${machineId}`);
      } catch (err) {
        console.error(`[monitor] Failed to remove timed-out local Docker container ${machineId}:`, err);
      }
      invalidateNonce(job.id);
      return confirmed;
    };
  }
  return undefined;
}

/**
 * `sweepStaleAdmissions`'s confirmation oracle (AII-783 review on PR #681): checks
 * whether the backend behind a stale, still-reserved admission has actually terminated,
 * rather than letting the sweep infer death from age alone. Looks up the matching
 * `dispatch_log` row by `dispatchId` and, per execution mode, asks the backend itself:
 *
 * - No matching job row at all: this is genuinely ambiguous, not proof of anything. It
 *   covers both "the launch was never attempted" (safe to confirm) AND "GitHub/Fly/local
 *   accepted the launch but the process crashed before `appendLog` recorded the job row"
 *   (a live run with no way to look it up — the exact gap the second review round on PR
 *   #681 flagged: `dispatchGitHubActions` calls `dispatchWorkflow` before `appendLog`, and
 *   the Fly/local session backends create the machine/container before returning the ID
 *   `appendLog` records). The admission row alone carries no owner/repo/workflow/machine
 *   identity to check against a backend directly, so there is no way to tell these two
 *   cases apart here — this resolves to unconfirmed rather than risk freeing a live run's
 *   capacity slot.
 * - github-actions: confirmed only once the run's own status is `completed` — a prior
 *   cancellation request being accepted (202/409) is not by itself proof of termination.
 *   A job that never got its runId linked is NOT treated as "never launched": the
 *   best-effort link (postDispatch / monitorGitHubActionsJob's own retry loop) can fail
 *   to ever resolve for a run that is genuinely still executing — a transient GitHub API
 *   hiccup, a getClaimedRunIds() exclusion, or a workflowFile/defaultBranch mismatch
 *   after a resync — so a missing runId gets one more lookup attempt here before this
 *   resolves to unconfirmed rather than confirmed (AII-783 PR #681 second review round).
 * - fly-machines / local-docker: confirmed once the machine/container is actually
 *   observed stopped, or (404 / "no such container") already gone. A missing machineId on
 *   an existing job row is treated the same way as the no-job-row case above — unconfirmed,
 *   not proof nothing launched — since a lost launch response could just as easily have
 *   left the ID unrecorded on the row as left the row itself unwritten. Missing Fly
 *   credentials mean the backend simply cannot be asked right now, which is also uncertain,
 *   not confirmed-dead.
 *
 * An unrecognized execution mode resolves to unconfirmed for the same reason — this
 * function never has enough information to prove a negative, only a positive (an
 * explicitly observed terminal backend state). Any other lookup failure (network error,
 * unexpected state) also resolves to unconfirmed, since an error here must never read as
 * proof the backend is dead.
 */
export async function confirmAdmissionTerminated(
  config: AppConfig,
  candidate: StaleAdmissionCandidate,
): Promise<boolean> {
  const job = getJobByDispatchId(candidate.dispatchId);
  if (!job) return false;
  if (candidate.lifecycleOwner.kind !== "legacy" || job.executionMode !== candidate.backend) return false;
  if (candidate.generation !== undefined && job.admissionGeneration !== candidate.generation) return false;

  if (job.executionMode === "github-actions") {
    if (!job.repo) return false;
    const [owner, repo] = job.repo.split("/");
    if (!owner || !repo) return false;

    let token: string;
    try {
      token = await getInstallationToken(config.githubAppId, config.githubAppPrivateKey, owner);
    } catch (err) {
      console.error(`[admission] Failed to mint installation token for dispatch=${candidate.dispatchId}:`, err);
      return false;
    }

    let runId = job.runId;
    if (!runId) {
      const mapping = mappingForJob(getMappings(), job);
      if (!mapping) return false;
      try {
        const found = await findWorkflowRunId(
          token,
          owner,
          repo,
          workflowFileForJob(job, mapping),
          mapping.defaultBranch,
          new Date(job.dispatchedAt - 30_000),
          getClaimedRunIds(),
          job.issueIdentifier ?? undefined,
        );
        if (!found) return false;
        attachJobRunIdIfMissing(job.id, found);
        runId = found;
      } catch (err) {
        console.error(`[admission] Failed to look up run ID for dispatch=${candidate.dispatchId}:`, err);
        return false;
      }
    }

    try {
      const status = await getWorkflowRunStatus(token, owner, repo, runId);
      if (status) recordGhaRunCompleted(runId, status);
      return status?.status === "completed";
    } catch (err) {
      console.error(`[admission] Failed to check GHA run status for dispatch=${candidate.dispatchId}:`, err);
      return false;
    }
  }

  if (job.executionMode === "fly-machines") {
    if (!job.machineId) return false;
    return (await classifyFlyMachine(config, job.machineId)) === "ended";
  }

  if (job.executionMode === "local-docker") {
    if (!job.machineId) return false;
    return (await classifyLocalContainer(job.machineId)) === "ended";
  }

  return false;
}

// stuck_review_fix: remediateStuckJob already closed out a review-fix run and alerted the human.
const TTL_STALE_CONCLUSIONS = new Set(["operator_cancelled", "runner_approved", "external_review_pending", "stuck_review_fix"]);

export async function monitorJobs(config: AppConfig, registry: ProviderRegistry): Promise<void> {
  const inFlightJobs = getInFlightJobs();
  if (inFlightJobs.length === 0 && getUnnotifiedTerminalJobs().length === 0) {
    await reconcileFilesystemFailures(registry);
    return;
  }

  console.log(`[monitor] Checking ${inFlightJobs.length} in-flight jobs`);

  const teamRepoMap = getMappings();
  const claimedRunIds = getClaimedRunIds();
  const watchdogConfig: StuckWatchdogConfig = {
    githubAppId: config.githubAppId,
    githubAppPrivateKey: config.githubAppPrivateKey,
    notifyType: config.notifyType,
    notifyWebhookUrl: config.notifyWebhookUrl,
  };

  for (const job of inFlightJobs) {
    try {
      // kg-refresh has its own lifecycle (the KgRefresh workflow) — never TTL it here.
      // A Restate-owned job is never TTL-finalized here either (AII-791) — it falls
      // through to the per-mode monitor below, which carries the same owner fence at
      // its own terminal branch.
      if (job.phase !== "kg-refresh" && !isRestateOwnedJob(job)) {
        const mapping = mappingForJob(teamRepoMap, job);
        const ttl = jobTtlDecision({
          dispatchedAtMs: job.dispatchedAt,
          nowMs: Date.now(),
          maxJobMinutes: mapping?.maxJobMinutes,
        });
        // A runner callback can set conclusion to operator_cancelled/runner_approved
        // concurrently with this tick reading the (now-stale) in-flight snapshot.
        // updateJobStatus only guards `conclusion`, not `status`, so writing here
        // without checking would stomp a legitimate terminal status. Skip the TTL
        // branch entirely for a stale job — same guard remediateStuckJob applies
        // itself — and let normal per-mode monitoring below handle it as before.
        const freshConclusion = ttl.expired ? getJobById(job.id)?.conclusion : undefined;
        if (ttl.expired && !TTL_STALE_CONCLUSIONS.has(freshConclusion ?? "")) {
          console.warn(`[monitor] Job ${job.id} (${job.issueIdentifier}) exceeded its time limit; marking timed_out`);
          const provider = await providerForJob(registry, job);
          const stopRunner = ttlStopRunnerForJob(config, job);
          const stopConfirmed = await remediateStuckJob(watchdogConfig, provider, job, "ttl_expired", stopRunner);
          // remediateStuckJob's own bookkeeping (requeue/give-up) unconditionally
          // overwrites conclusion with stuck_requeued/stuck_giveup — reassert
          // ttl_expired as the row's final, observable conclusion, unless
          // remediateStuckJob itself detected staleness mid-flight and bailed
          // without writing (in which case its guard's outcome must stand).
          const postConclusion = getJobById(job.id)?.conclusion;
          if (!TTL_STALE_CONCLUSIONS.has(postConclusion ?? "")) {
            // Mirror remediateStuckJob's own release gating (AII-783): this reassertion
            // re-triggers updateJobStatus's terminal hook, so it must not release the
            // admission reservation when the backend's death wasn't actually confirmed.
            if (stopConfirmed) {
              updateJobStatus(job.id, "timed_out", "ttl_expired", undefined, { backendTerminated: true });
            } else {
              updateJobStatus(job.id, "timed_out", "ttl_expired", undefined, { skipAdmissionRelease: true });
            }
          }
          continue;
        }
      }

      if (job.executionMode === "fly-machines") {
        const provider = await providerForJob(registry, job);
        if (!provider) {
          console.warn(`[monitor] No mapping for job ${job.id} (teamKey=${job.teamKey ?? "<none>"}); skipping`);
          continue;
        }
        await monitorFlyMachineJob(config, provider, job);
      } else if (job.executionMode === "local-docker") {
        const provider = await providerForJob(registry, job);
        if (!provider) {
          console.warn(`[monitor] No mapping for job ${job.id} (teamKey=${job.teamKey ?? "<none>"}); skipping`);
          continue;
        }
        await monitorLocalDockerJob(config, provider, job);
      } else {
        await monitorGitHubActionsJob(config, job, teamRepoMap, claimedRunIds, registry);
      }
    } catch (err) {
      console.error(`[monitor] Error checking job ${job.id}:`, err);
    }
  }

  // Send notifications + post comments for newly terminal jobs
  await reportJobCompletion(config, registry);
  await reconcileFilesystemFailures(registry);
}

async function monitorGitHubActionsJob(
  config: AppConfig,
  job: Job,
  teamRepoMap: Record<string, RepoMapping>,
  claimedRunIds: Set<number>,
  registry: ProviderRegistry,
): Promise<void> {
  const repoFullName = job.repo;
  if (!repoFullName) {
    console.warn(`[monitor] Job ${job.id} (${job.issueIdentifier}) has no repo; skipping`);
    return;
  }

  const [owner, repo] = repoFullName.split("/");
  if (!owner || !repo) return;

  // AII-791: Restate finalizes its own attempts — this poller never acts on one, no
  // matter what GHA itself reports for the run.
  if (isRestateOwnedJob(job)) return;

  const mapping = Object.values(teamRepoMap).find(
    (m) => `${m.owner}/${m.repo}` === repoFullName,
  );
  const ghToken = await getInstallationToken(config.githubAppId, config.githubAppPrivateKey, owner);

  const watchdogConfig: StuckWatchdogConfig = {
    githubAppId: config.githubAppId,
    githubAppPrivateKey: config.githubAppPrivateKey,
    notifyType: config.notifyType,
    notifyWebhookUrl: config.notifyWebhookUrl,
  };

  // kg-refresh GHA rows are owned by the KgRefresh workflow, which watches the run (AII-901).
  if (job.phase === "kg-refresh") return;

  // If we don't have a run ID yet, try to find it
  if (!job.runId) {
    if (!mapping) {
      console.warn(`[monitor] Job ${job.id} (${job.issueIdentifier}) has no mapping for ${repoFullName}; skipping`);
      return;
    }

    const dispatchTime = new Date(job.dispatchedAt - 30_000);
    const workflowFile = workflowFileForJob(job, mapping);

    const runId = await findWorkflowRunId(
      ghToken,
      owner,
      repo,
      workflowFile,
      mapping.defaultBranch,
      dispatchTime,
      claimedRunIds,
      job.issueIdentifier ?? undefined,
    );

    if (runId) {
      if (attachJobRunIdIfMissing(job.id, runId)) {
        claimedRunIds.add(runId);
        job.runId = runId;
        console.log(`[monitor] Found run ID ${runId} for job ${job.id} (${job.issueIdentifier})`);
      } else {
        console.log(`[monitor] Skipped heuristic run link for job ${job.id} (${job.issueIdentifier}); job already has a run ID`);
        return;
      }
    } else if (Date.now() - job.dispatchedAt > RUN_ID_TIMEOUT_MS) {
      if (!isMonitorRunIdStillCurrent(job)) return;
      console.warn(`[monitor] Job ${job.id} (${job.issueIdentifier}) timed out waiting for run ID`);
      const provider = await providerForJob(registry, job);
      if (!isMonitorRunIdStillCurrent(job)) return;
      await remediateStuckJob(watchdogConfig, provider, job, "run_not_found");
      return;
    } else {
      return; // Still waiting
    }
  }

  // Check run status
  const runStatus = await getWorkflowRunStatus(ghToken, owner, repo, job.runId);
  if (!runStatus) {
    console.warn(`[monitor] Job ${job.id} (${job.issueIdentifier}) run status unavailable for run ${job.runId}; skipping`);
    return;
  }
  if (!isMonitorRunIdStillCurrent(job)) return;
  recordGhaRunCompleted(job.runId, runStatus);

  // Detect stuck: non-terminal past the configured workflow timeout plus reconciliation grace.
  const watchdog = githubActionsWatchdogDecision({
    status: runStatus.status,
    dispatchedAtMs: job.dispatchedAt,
    nowMs: Date.now(),
    maxJobMinutes: mapping?.maxJobMinutes ?? null,
  });
  if (watchdog.overdue) {
    const elapsedMin = Math.round(watchdog.elapsedMs / 60000);
    console.warn(
      `[monitor] Job ${job.id} (${job.issueIdentifier}) stuck in ${runStatus.status} after ${elapsedMin}m ` +
        `(threshold ${watchdog.jobTimeoutMinutes}m + ${watchdog.graceMinutes}m grace)`,
    );
    const provider = await providerForJob(registry, job);
    if (!isMonitorRunIdStillCurrent(job)) return;
    await remediateStuckJob(watchdogConfig, provider, job, runStatus.status);
    return;
  }

  if (runStatus.status === "completed") {
    let jobStatus: JobStatus;
    if (runStatus.conclusion === "success") {
      jobStatus = "completed";
    } else if (runStatus.conclusion === "timed_out") {
      jobStatus = "timed_out";
    } else {
      jobStatus = "failed";
    }

    // Try to find PR URL for successful runs
    let prUrl: string | null = null;
    let fallbackPrMatch: RunPrMatch | null = null;
    if (jobStatus === "completed") {
      try {
        prUrl = await findPrForRun(ghToken, owner, repo, job.runId);
      } catch {
        // Non-critical
      }
      // workflow_dispatch runs report the ref they were dispatched on (the default
      // branch) as head_branch, so findPrForRun misses the PR the runner created
      // during the run. Fall back to matching a PR (open or already merged — AII-264 r6)
      // by the issue's branch naming. Planning runs never open PRs — skip them so an
      // implementation PR from an earlier dispatch is not misattributed to a planning row.
      if (!prUrl && job.phase !== "planning") {
        fallbackPrMatch = await findPrForIssue(config, job.repo, job.issueIdentifier);
        prUrl = fallbackPrMatch?.url ?? null;
      }
    }

    if (!isMonitorRunIdStillCurrent(job)) return;
    updateJobStatus(job.id, jobStatus, runStatus.conclusion, prUrl, { backendTerminated: true });
    console.log(`[monitor] Job ${job.id} (${job.issueIdentifier}) → ${jobStatus} (${runStatus.conclusion})`);

    // AII-264 r6: the run's PR already merged (auto-merge beat this check) — route straight
    // to the Done-reconcile so the ticket completes even if the merge-poll never sees it.
    if (fallbackPrMatch?.merged && prUrl) {
      await finalizeImplementation({ kind: "merged", prUrl }, null, watchdogConfig, job);
    }

    // AII-264 r5: a grouping parent's clean GHA run with no PR is Case-B (the runner's push
    // step no-op'd because the agent produced no changes). Without a reachable callback the
    // parent would strand In Progress — finalize it here so merge-up opens the roll-up PR.
    if (jobStatus === "completed" && !prUrl && job.phase !== "planning" && job.groupingParent) {
      const provider = await providerForJob(registry, job);
      if (!isMonitorRunIdStillCurrent(job)) return;
      await finalizeImplementation({ kind: "no_work" }, provider, watchdogConfig, job);
    }

    if (jobStatus === "failed") {
      const provider = await providerForJob(registry, job);
      if (!isMonitorRunIdStillCurrent(job)) return;
      await finalizeImplementation({ kind: "failed", conclusion: runStatus.conclusion ?? "failure" }, provider, watchdogConfig, job);
    }
  }
  // If status is queued or in_progress, ensure job is marked running
  else if (job.status === "dispatched") {
    updateJobRunId(job.id, job.runId);
  }
}

function isMonitorRunIdStillCurrent(job: Job): boolean {
  const current = getJobById(job.id);
  if (!current) return false;
  if (current.runId === job.runId) return true;
  console.log(
    `[monitor] Skipping stale cycle for job ${job.id} (${job.issueIdentifier}); run ID changed from ${job.runId ?? "none"} to ${current.runId ?? "none"}`,
  );
  return false;
}

/**
 * Search for an open PR whose branch starts with the issue identifier. Surfaces the PR's
 * `draft` flag so callers can tell an unapproved-run draft PR apart from a normal one (see
 * monitor-status.ts and the fly-machines/local-docker monitors).
 */
async function findPrForIssue(
  config: AppConfig,
  repo: string | null,
  issueIdentifier: string | null,
): Promise<RunPrMatch | null> {
  const [owner, repoName] = (repo || "").split("/");
  if (!owner || !repoName || !issueIdentifier) return null;

  try {
    const ghToken = await getInstallationToken(config.githubAppId, config.githubAppPrivateKey, owner);
    // AII-264 r6: state=all, not state=open — auto-merge routinely lands a fast child's PR
    // before the monitor's first post-exit check, and a merged PR is a SUCCESS, not
    // pr_not_found. Matching/selection (incl. skipping closed-unmerged PRs from torn-down
    // earlier attempts) lives in pickPrForRun.
    const prSearchUrl = `https://api.github.com/repos/${owner}/${repoName}/pulls?state=all&sort=updated&direction=desc&per_page=30`;
    const prRes = await fetch(prSearchUrl, {
      headers: {
        Authorization: `Bearer ${ghToken}`,
        Accept: "application/vnd.github+json",
      },
      signal: defaultFetchSignal(),
    });
    if (prRes.ok) {
      const prs = (await prRes.json()) as RunPrCandidate[];
      return pickPrForRun(prs, issueIdentifier);
    }
  } catch {
    // Non-critical
  }
  return null;
}

async function monitorFlyMachineJob(
  config: AppConfig,
  provider: TicketingProvider,
  job: Job,
): Promise<void> {
  if (!config.flySessionsToken || !config.flySessionsApp || !job.machineId) return;

  // AII-791: Restate finalizes its own attempts — this poller never acts on one, whether
  // the machine looks timed-out or has already stopped.
  if (isRestateOwnedJob(job)) return;

  // Check machine age timeout — also destroy the machine to stop accruing cost
  if (Date.now() - job.dispatchedAt > jobTimeoutMs(job)) {
    // Fetch logs before destroying so the machine is still accessible
    if (job.runnerMode !== "shadow") {
      await postSessionLogs(config, provider, job, "machine_timeout");
    }

    const elapsedMin = Math.round((Date.now() - job.dispatchedAt) / 60000);

    // Post timeout status comment to Linear (best-effort, skip shadow jobs)
    if (job.runnerMode !== "shadow" && job.issueId) {
      const machineLogsUrl = `https://fly.io/apps/${config.flySessionsApp}/machines/${job.machineId}`;
      postStatusComment(provider, job.issueId, {
        type: "timeout",
        reason: `machine timed out after ${elapsedMin}m`,
      }, machineLogsUrl).catch((err) => {
        console.error(`[monitor] Failed to post timeout status for ${job.issueIdentifier}:`, err);
      });
    }

    const watchdogConfig: StuckWatchdogConfig = {
      githubAppId: config.githubAppId,
      githubAppPrivateKey: config.githubAppPrivateKey,
      notifyType: config.notifyType,
      notifyWebhookUrl: config.notifyWebhookUrl,
    };

    const stopRunner = async () => {
      let confirmed = false;
      try {
        await destroyMachineRecorded(config, job.machineId!, "monitor-timeout", { issueIdentifier: job.issueIdentifier });
        confirmed = true;
        console.log(`[monitor] Destroyed timed-out machine ${job.machineId}`);
      } catch (err) {
        // Machine may already be gone — that's fine, and still confirmed.
        if (err instanceof Error && err.message.includes("404")) {
          confirmed = true;
        } else {
          console.error(`[monitor] Failed to destroy timed-out machine ${job.machineId}:`, err);
        }
      }
      invalidateNonce(job.id);
      return confirmed;
    };

    await remediateStuckJob(watchdogConfig, provider, job, "machine_timeout", stopRunner);
    return;
  }

  let machineDone = false;
  let machineConclusion = "unknown";
  let machineExitCode: number | null = null;

  try {
    const machine = await getMachine(config.flySessionsToken, config.flySessionsApp, job.machineId);

    if (machine.state === "started" || machine.state === "created") {
      // Still running — ensure job is marked running
      if (job.status === "dispatched") {
        updateJobStatus(job.id, "running" as JobStatus);
        console.log(`[monitor] Fly machine ${job.machineId} (${job.issueIdentifier}) is running`);
      }
      return;
    }

    if (machine.state === "stopped" || machine.state === "destroyed") {
      machineDone = true;
      machineConclusion = machine.state;
      machineExitCode = readMachineExitCode(machine);
    }
  } catch (err) {
    // 404 means machine was already destroyed (auto_destroy)
    if (err instanceof Error && err.message.includes("404")) {
      machineDone = true;
      machineConclusion = "destroyed";
    } else {
      throw err;
    }
  }

  if (machineDone) {
    // Determine success/failure before destroying: move findPrForIssue before
    // destroyMachineRecorded so we can decide whether to fetch logs while the machine
    // is still accessible.
    const matchedPr = await findPrForIssue(config, job.repo, job.issueIdentifier);
    const prUrl = matchedPr?.url ?? null;
    // An unapproved run still pushes and opens a PR (exit 0), but leaves it a draft — the
    // matched PR being a draft is as much "needs attention" as the pre-existing post-push-review
    // check below, but the two must be handled differently: see the markReadyForReview guard.
    const isDraftPr = matchedPr?.draft === true;
    // Use PR existence to distinguish success from failure:
    // if a PR was created, the session completed its job; otherwise it failed.
    // A PR that already MERGED (auto-merge beat this check) is unconditionally a success —
    // the review stage is over, so needs-attention no longer applies.
    const reviewNeedsAttention = !matchedPr?.merged && !!prUrl && postPushReviewNeedsAttention(job.id);
    // AII-264 r5: a grouping parent's clean no-PR exit is Case-B finalize, not pr_not_found;
    // a child's clean no-PR exit gets a bounded grace re-check (PR-visibility race).
    const decision = decideCleanExitOutcome(job, machineExitCode, prUrl, reviewNeedsAttention, isDraftPr, Date.now());
    if (decision.deferForPrRecheck) {
      console.log(`[monitor] Fly machine ${job.machineId} (${job.issueIdentifier}) exited 0 with no PR — re-checking before declaring pr_not_found`);
      return;
    }
    const jobStatus: JobStatus = decision.jobStatus;

    // Stamp pr_number on the machine before it's destroyed so reaper/audit
    // tools can read it. Only possible when machine is still accessible.
    if (prUrl && machineConclusion !== "destroyed" && job.machineId && config.flySessionsToken && config.flySessionsApp) {
      const prNumberMatch = prUrl.match(/\/pull\/(\d+)$/);
      if (prNumberMatch) {
        updateMachineMetadata(config.flySessionsToken, config.flySessionsApp, job.machineId, "pr_number", prNumberMatch[1]).catch((err) => {
          console.warn(`[monitor] Failed to stamp pr_number on machine ${job.machineId}:`, err);
        });
      }
    }

    if (machineConclusion !== "destroyed") {
      // Fetch logs before destroy on failure — machine is still accessible here.
      // Skip for "destroyed" (manual/external destroy; machine is already gone).
      if (jobStatus === "failed" && job.runnerMode !== "shadow") {
        await postSessionLogs(config, provider, job, "session_failed");
      } else if (reviewNeedsAttention && job.runnerMode !== "shadow") {
        await postSessionLogs(config, provider, job, "post_push_review_not_approved");
      }

      try {
        await destroyMachineRecorded(config, job.machineId, "monitor-stopped", { issueIdentifier: job.issueIdentifier });
        console.log(`[monitor] Destroyed stopped machine ${job.machineId}`);
      } catch (err) {
        if (!(err instanceof Error && err.message.includes("404"))) {
          console.error(`[monitor] Failed to destroy stopped machine ${job.machineId}:`, err);
        }
      }
    }

    const durationMs = Date.now() - job.dispatchedAt;
    updateJobStatus(job.id, jobStatus, decision.finalizeGroupingParent ? "no_op_finalized" : machineConclusion, prUrl, { backendTerminated: true });
    invalidateNonce(job.id);
    clearPrNotFoundGrace(job.id);
    console.log(`[monitor] Fly machine ${job.machineId} (${job.issueIdentifier}) → ${jobStatus} (${machineConclusion}, PR: ${prUrl || "none"})`);
    const flyWatchdogConfig: StuckWatchdogConfig = {
      githubAppId: config.githubAppId,
      githubAppPrivateKey: config.githubAppPrivateKey,
      notifyType: config.notifyType,
      notifyWebhookUrl: config.notifyWebhookUrl,
    };
    if (decision.finalizeGroupingParent) {
      await finalizeImplementation({ kind: "no_work" }, provider, flyWatchdogConfig, job);
    }

    // Post machine_destroyed status comment to Linear (best-effort, skip shadow jobs)
    if (job.runnerMode !== "shadow" && job.issueId) {
      const machineLogsUrl = `https://fly.io/apps/${config.flySessionsApp}/machines/${job.machineId}`;
      postStatusComment(provider, job.issueId, {
        type: "machine_destroyed",
        durationMs,
      }, machineLogsUrl).catch((err) => {
        console.error(`[monitor] Failed to post machine_destroyed status for ${job.issueIdentifier}:`, err);
      });
    }

    if (matchedPr?.merged && prUrl) {
      // AII-264 r6: the PR already merged — Ready for Review would be a lie and a reset
      // would loop an already-landed child. Route straight to the Done-reconcile.
      await finalizeImplementation({ kind: "merged", prUrl }, provider, flyWatchdogConfig, job);
    } else if ((jobStatus === "completed" || jobStatus === "review_failed") && prUrl) {
      if (isDraftPr) {
        // Unapproved run: the runner callback (or, absent one, this job row + the
        // status comment already posted above) owns the ticket transition for a
        // draft PR. Overriding it with Ready for Review would silently promote an
        // unreviewed change; resetting it would fight the callback's failure
        // transition. Leave the ticket alone.
      } else {
        // On success, mark the Linear issue ready for review (swap AI-Working
        // label for Ready for Review, post a PR-link comment). The poller won't
        // re-dispatch issues with Ready for Review, so we don't need to clear
        // the dedup entry.
        await finalizeImplementation({ kind: "ready", prUrl }, provider, flyWatchdogConfig, job);
      }
    } else if (jobStatus === "failed") {
      await finalizeImplementation({ kind: "failed", conclusion: machineConclusion }, provider, flyWatchdogConfig, job);
    }
  }
}

async function monitorLocalDockerJob(
  config: AppConfig,
  provider: TicketingProvider,
  job: Job,
): Promise<void> {
  if (!job.machineId) return;

  // AII-791: Restate finalizes its own attempts — this poller never acts on one, no
  // matter what the container itself reports.
  if (isRestateOwnedJob(job)) return;

  if (Date.now() - job.dispatchedAt > jobTimeoutMs(job)) {
    await postLocalContainerLogs(provider, job, "container_timeout");

    const elapsedMin = Math.round((Date.now() - job.dispatchedAt) / 60000);

    if (job.issueId) {
      postStatusComment(provider, job.issueId, {
        type: "timeout",
        reason: `local Docker container timed out after ${elapsedMin}m`,
      }).catch((err) => {
        console.error(`[monitor] Failed to post local timeout status for ${job.issueIdentifier}:`, err);
      });
    }

    const watchdogConfig: StuckWatchdogConfig = {
      githubAppId: config.githubAppId,
      githubAppPrivateKey: config.githubAppPrivateKey,
      notifyType: config.notifyType,
      notifyWebhookUrl: config.notifyWebhookUrl,
    };

    const stopRunner = async () => {
      let confirmed = false;
      try {
        await removeLocalContainer(job.machineId!);
        confirmed = true;
        console.log(`[monitor] Removed timed-out local Docker container ${job.machineId}`);
      } catch (err) {
        console.error(`[monitor] Failed to remove timed-out local Docker container ${job.machineId}:`, err);
      }
      invalidateNonce(job.id);
      return confirmed;
    };

    await remediateStuckJob(watchdogConfig, provider, job, "container_timeout", stopRunner);
    return;
  }

  const state = await inspectLocalContainer(job.machineId);
  if (state.running) {
    if (job.status === "dispatched") {
      updateJobStatus(job.id, "running" as JobStatus);
      console.log(`[monitor] Local Docker container ${job.machineId} (${job.issueIdentifier}) is running`);
    }
    return;
  }

  if (state.exitCode === null) return;

  const matchedPr = state.exitCode === 0
    ? await findPrForIssue(config, job.repo, job.issueIdentifier)
    : null;
  const prUrl = matchedPr?.url ?? null;
  // See the fly-machines monitor for why draft-ness is tracked separately from
  // reviewNeedsAttention: both resolve to "review_failed", but only a draft PR must skip
  // markReadyForReview/resetTicket below.
  const isDraftPr = matchedPr?.draft === true;
  // A PR that already MERGED (auto-merge beat this check) is unconditionally a success.
  const reviewNeedsAttention = !matchedPr?.merged && state.exitCode === 0 && !!prUrl && postPushReviewNeedsAttention(job.id);
  // AII-264 r5: a grouping parent's clean no-PR exit is Case-B finalize, not pr_not_found;
  // a child's clean no-PR exit gets a bounded grace re-check (PR-visibility race). The
  // exited container is left in place while deferred so the next pass can re-inspect it.
  const decision = decideCleanExitOutcome(job, state.exitCode, prUrl, reviewNeedsAttention, isDraftPr, Date.now());
  if (decision.deferForPrRecheck) {
    console.log(`[monitor] Local Docker container ${job.machineId} (${job.issueIdentifier}) exited 0 with no PR — re-checking before declaring pr_not_found`);
    return;
  }
  const jobStatus = decision.jobStatus;

  if (jobStatus === "failed") {
    await postLocalContainerLogs(provider, job, state.exitCode === 0 ? "pr_not_found" : "container_failed");
  } else if (reviewNeedsAttention) {
    await postLocalContainerLogs(provider, job, "post_push_review_not_approved");
  }

  try {
    await removeLocalContainer(job.machineId);
    console.log(`[monitor] Removed local Docker container ${job.machineId}`);
  } catch (err) {
    console.error(`[monitor] Failed to remove local Docker container ${job.machineId}:`, err);
  }

  const durationMs = Date.now() - job.dispatchedAt;
  updateJobStatus(job.id, jobStatus, decision.finalizeGroupingParent ? "no_op_finalized" : `exit_${state.exitCode}`, prUrl, { backendTerminated: true });
  invalidateNonce(job.id);
  clearPrNotFoundGrace(job.id);
  console.log(`[monitor] Local Docker container ${job.machineId} (${job.issueIdentifier}) → ${jobStatus} (exit ${state.exitCode}, PR: ${prUrl || "none"})`);

  if (job.issueId) {
    postStatusComment(provider, job.issueId, {
      type: "machine_destroyed",
      durationMs,
    }).catch((err) => {
      console.error(`[monitor] Failed to post local cleanup status for ${job.issueIdentifier}:`, err);
    });
  }

  const localWatchdogConfig: StuckWatchdogConfig = {
    githubAppId: config.githubAppId,
    githubAppPrivateKey: config.githubAppPrivateKey,
    notifyType: config.notifyType,
    notifyWebhookUrl: config.notifyWebhookUrl,
  };
  if (decision.finalizeGroupingParent) {
    await finalizeImplementation({ kind: "no_work" }, provider, localWatchdogConfig, job);
  } else if (matchedPr?.merged && prUrl) {
    // AII-264 r6: the PR already merged — route straight to the Done-reconcile,
    // never Ready for Review, never reset.
    await finalizeImplementation({ kind: "merged", prUrl }, provider, localWatchdogConfig, job);
  } else if ((jobStatus === "completed" || jobStatus === "review_failed") && prUrl) {
    if (isDraftPr) {
      // Unapproved run: the runner callback (or, absent one, this job row + the
      // status comment already posted above) owns the ticket transition for a
      // draft PR — don't override it with Ready for Review.
    } else {
      await finalizeImplementation({ kind: "ready", prUrl }, provider, localWatchdogConfig, job);
    }
  } else {
    await finalizeImplementation({ kind: "failed", conclusion: `exit_${state.exitCode}` }, provider, localWatchdogConfig, job);
  }
}

/** Remove AI-Working label and reset issue state after a failed/timed-out job. */
async function resetTicket(provider: TicketingProvider, job: Job): Promise<void> {
  if (!job.issueId) return;
  // See markReadyForReview: guard the scope rather than passing "" downstream.
  if (!job.teamKey) {
    console.error(`[monitor] Cannot reset ticket ${job.issueIdentifier}: job has no teamKey`);
    return;
  }
  try {
    const applied = await provider.clearWorkingState(job.issueId, job.teamKey, job.phase === "planning" ? "planning" : "implementation");

    // Clear the dedup entry so the issue can be re-dispatched. Safe even when the
    // reset was refused (issue already Merged): the dispatch bucket only selects
    // Ready/"Plan Approved", so a Merged issue cannot re-dispatch.
    deleteDispatched(job.issueId);

    if (applied) {
      console.log(`[monitor] Reset ticket ${job.issueIdentifier}: cleared working state and dedup`);
    } else {
      console.log(`[monitor] ${job.issueIdentifier} already Merged — reset suppressed, dedup cleared`);
    }
  } catch (err) {
    console.error(`[monitor] Failed to reset Linear issue ${job.issueIdentifier}:`, err);
  }
}

// ---------- Completion notifications ----------

/**
 * The completion handling for one terminal job: the breaker count, the failure comment on the ticket,
 * and the completion notice. `reportJobCompletion` runs it for each Legacy job; the `PlanningRun`
 * workflow runs it for the job it owns, with `ownerCall` (the same pattern as `remediateFailedJob`).
 * An owner call throws instead of logging, so the workflow's step retries, and it counts the breaker
 * and marks the job notified in one transaction, so a retry after the count never counts a second time.
 */
export async function reportTerminalJob(
  config: AppConfig,
  registry: ProviderRegistry,
  jobRow: Job,
  opts?: { ownerCall?: boolean },
): Promise<void> {
  let job = jobRow;
  if (opts?.ownerCall) {
    const fresh = getJobById(job.id);
    if (!fresh || fresh.notifiedAt != null) return;
    job = fresh;
  }
  const mappings = getMappings();
  // Record dispatch breaker state for every Legacy terminal job before any other
  // early-continue. This path sees every Legacy backend and result source (GHA callback,
  // GHA monitor, Fly, local-docker).
  let pendingBreakerTrip = null as { phase: string; failures: number; conclusion: string } | null;
  // kg-refresh dispatch never calls isParked(), so breaker bookkeeping here is dead weight that silently mutates DB without notification.
  const recordBreaker = (): void => {
    if (job.issueId && job.phase !== "kg-refresh") {
      // A fix run counts in the bucket the fix-run dispatch gate reads (isParked(…, "gap-analysis")).
      const breakerPhase = breakerPhaseFor(job.phase);
      if (job.status === "completed") {
        recordDispatchSuccess(job.issueId, breakerPhase);
      } else if (
        job.status === "failed" ||
        job.status === "timed_out" ||
        // review_failed on a fix run is the normal outcome of a round that pushed but still has
        // findings; the PR Dispatch Budget limits that loop, not the breaker.
        (job.status === "review_failed" && breakerPhase !== "gap-analysis")
      ) {
        // Skip the breaker entirely for operator_cancelled — it was a human decision,
        // not a system failure. Recording it could park the issue and permanently
        // suppress future genuine-failure alerts even after the breaker trips from
        // accumulated operator-cancel events (alreadyParked stays true forever).
        if (job.conclusion !== "operator_cancelled") {
          const breakerConclusion = job.conclusion ?? job.status;
          // stuck_giveup already fires notifyStuckGiveUp — don't double-fire. A stuck_review_fix
          // alert says the run stopped; the trip notice says fix runs are now paused, so it is sent.
          const isStuck = job.conclusion === "stuck_giveup" || job.conclusion === "stuck_requeued";
          // A classified transient failure (provider overload) is the provider's outage, not
          // the ticket's — don't count it toward the breaker, or three unlucky retries against
          // a flaky provider parks the issue (BAC-27134). Jobs with no classified failure at
          // all (pre-BAC-27112, or a synthetic dispatch-error conclusion) count as before.
          if (!job.failure || shouldCountFailure(job.failure)) {
            const br = recordDispatchFailure(job.issueId, breakerPhase, breakerConclusion, { project: job.teamKey, identifier: job.issueIdentifier });
            if (br.tripped && !isStuck) {
              pendingBreakerTrip = { phase: breakerPhase, failures: br.failures, conclusion: breakerConclusion };
            }
          }
        }
      }
    }
  };
  if (opts?.ownerCall) getDb().transaction(() => { recordBreaker(); markJobNotified(job.id); })();
  else recordBreaker();

  // Resolve provider via the job's teamKey -> mapping so the URL matches
  // the issue's ticketing system. Fall back to the legacy Linear URL if
  // the mapping is gone (orphaned job).
  const identifier = job.issueIdentifier || job.issueId;
  let issueUrl = `https://linear.app/issue/${identifier}`;
  let provider: TicketingProvider | null = null;
  const mapping = job.teamKey ? mappings[job.teamKey] : undefined;
  if (mapping) {
    try {
      provider = await registry.forMapping(mapping);
      issueUrl = provider.issueUrl({
        id: job.issueId,
        identifier,
        title: job.issueTitle || "",
        description: null,
        scopeKey: job.teamKey ?? "",
        nativeStatus: "",
      });
    } catch (err) {
      console.warn(`[monitor] Failed to resolve provider for job ${job.id}, using fallback URL:`, err);
    }
  }

  // Suppress ordinary completion notice for stuck conclusions — stuck_giveup
  // already fires notifyStuckGiveUp, and stuck_requeued is a transparent
  // requeue that will produce its own dispatch notice on the next cycle, and
  // stuck_review_fix already alerted a human from the watchdog.
  if (job.conclusion === "stuck_giveup" || job.conclusion === "stuck_requeued" || job.conclusion === "stuck_review_fix") {
    // A stuck fix run that tripped the gap-analysis breaker still sends the trip notice.
    if (pendingBreakerTrip && job.issueId) {
      await fireBreakerTrip(
        config,
        provider,
        job.issueId,
        job.issueIdentifier,
        pendingBreakerTrip.phase,
        pendingBreakerTrip.failures,
        pendingBreakerTrip.conclusion,
      );
    }
    markJobNotified(job.id);
    return;
  }

  // Operator-cancelled: one informational notice, no failure/stuck/parked triple.
  if (job.conclusion === "operator_cancelled") {
    if (config.notifyWebhookUrl) {
      const identifier = job.issueIdentifier || job.issueId;
      const prNum = job.prUrl ? job.prUrl.match(/\/pull\/(\d+)/)?.[1] : undefined;
      const prRef = prNum ? ` (PR #${prNum})` : "";
      try {
        await notifyText(
          config.notifyWebhookUrl,
          `ℹ️ AI-Implement run cancelled by operator${prRef} — ${identifier}. PR was closed mid-run; ticket label cleared — issue excluded from automatic re-dispatch.`,
        );
      } catch (err) {
        console.error(`[monitor] Failed to send operator-cancelled notice for job ${job.id}:`, err);
      }
    }
    console.log(`[monitor] Job ${job.id} (${job.issueIdentifier}) operator_cancelled — benign terminal, one informational notice sent`);
    markJobNotified(job.id);
    return;
  }

  // kg-refresh outcome notification is owned by notifyKgRefreshOutcome (AII-496).
  if (shouldSkipCompletionNotice(job)) {
    markJobNotified(job.id);
    return;
  }

  const repoFullName = job.repo || "unknown";

  const runUrl = buildRunUrl(job);

  const durationMs =
    job.completedAt != null ? job.completedAt - job.dispatchedAt : null;

  // Fire breaker trip notification now that provider is resolved.
  if (pendingBreakerTrip && job.issueId) {
    await fireBreakerTrip(
      config,
      provider,
      job.issueId,
      job.issueIdentifier,
      pendingBreakerTrip.phase,
      pendingBreakerTrip.failures,
      pendingBreakerTrip.conclusion,
    );
  }

  // Tracker comment — ALWAYS, independent of the Slack/Teams webhook (failures only)
  // classifyCompletion returns null on a clean success, so successes stay quiet everywhere
  const willPostMonitorComment = Boolean(provider) && shouldPostMonitorClassificationComment(job);
  // getStepsByJobId is a step_log query — worth skipping when nothing downstream will
  // render the "last successful stage" line: not the monitor comment (already posted by
  // the callback) and not the webhook notification below (unconfigured).
  const lastSuccessfulStage =
    job.failure && (willPostMonitorComment || config.notifyWebhookUrl)
      ? deriveLastSuccessfulStage(getStepsByJobId(job.id), job.failure.stage)
      : null;
  const classification = classifyCompletion(job, lastSuccessfulStage);
  if (classification && provider && willPostMonitorComment) {
    try {
      // The phase-naming prefix mirrors markImplementationFailed/markPlanningFailed's own
      // comment, so it must only apply where those would have posted the same-shaped
      // comment: an actual failure (job.status === "failed", including a gap-analysis
      // failure — the only phase the callback never comments for at all). review_failed
      // and timed_out are not failures — the run completed and (for review_failed) opened
      // a PR the ticket already got a "ready for review" comment about — so prepending
      // "Implementation failed:" there would contradict the run's own outcome.
      const rendered = renderClassification(classification);
      const body = job.status === "failed" ? monitorFailureCommentPrefix(job.phase) + rendered : rendered;
      await provider.postComment(job.issueId, body);
    } catch (err) {
      console.warn(`[monitor] Failed to post classification comment for job ${job.id}:`, err);
    }
  }

  if (config.notifyWebhookUrl) {
    try {
      await notifyCompletion(config.notifyType, config.notifyWebhookUrl, {
        issueIdentifier: identifier,
        issueTitle: job.issueTitle || "Unknown",
        issueUrl,
        repoFullName,
        status: job.status as "completed" | "review_failed" | "failed" | "timed_out",
        conclusion: job.conclusion,
        prUrl: job.prUrl,
        runUrl,
        durationMs,
        phase: job.phase === "planning" ? "planning" : "implementation", // job.phase is a wider string (planning|implementation|gap-analysis) — narrow, don't cast
        summary: classification?.summary,
        detail: classification?.detail,
        remediation: classification?.remediation,
        docsUrl: classification?.docsUrl,
      });
      console.log(`[monitor] Sent ${job.status} notification for ${job.issueIdentifier} (job #${job.id}, dispatch #${job.dispatchNumber})`);
    } catch (err) {
      console.error(`[monitor] Failed to send notification for job ${job.id}:`, err);
    }
  }

  markJobNotified(job.id);
}

export async function reportJobCompletion(config: AppConfig, registry: ProviderRegistry): Promise<void> {
  const terminalJobs = getUnnotifiedTerminalJobs();
  for (const job of terminalJobs) {
    try {
      // Restate owns the outcome, breaker, and notification path for its attempts.
      if (isRestateOwnedJob(job)) continue;
      await reportTerminalJob(config, registry, job);
    } catch (err) {
      console.error(`[monitor] Failed to process completed job #${job.id}:`, err);
    }
  }
}

// ---------- Startup reconciliation ----------

/**
 * On orchestrator startup, lists all running Fly machines and reconciles them
 * against the dispatch log.  Orphans and stale machines are destroyed
 * immediately; valid in-progress machines are left for the normal monitor.
 */
function reaperConfig(config: AppConfig, registry: ProviderRegistry) {
  return {
    flySessionsToken: config.flySessionsToken,
    flySessionsApp: config.flySessionsApp,
    flyOrchestratorApp: config.flyOrchestratorApp,
    registry,
    getMappings,
    reaperDryRun: config.reaperDryRun,
    notifyType: config.notifyType,
    notifyWebhookUrl: config.notifyWebhookUrl,
    reaperAlertThreshold: config.reaperAlertThreshold,
  };
}

async function startupReconciliation(config: AppConfig, registry: ProviderRegistry): Promise<void> {
  if (getRunnerMode().mode === "local") {
    await reconcileRestateLocalContainers(reaperConfig(config, registry));
  }
  if (!config.flySessionsToken || !config.flySessionsApp) return;

  console.log("[startup] Running machine reconciliation...");

  let machines;
  try {
    machines = await listMachines(config.flySessionsToken, config.flySessionsApp);
  } catch (err) {
    console.error("[startup] Failed to list machines for reconciliation:", err);
    return;
  }

  if (machines.length === 0) {
    console.log("[startup] No machines found, reconciliation complete");
    return;
  }

  console.log(`[startup] Reconciling ${machines.length} machine(s)...`);

  let destroyed = 0;
  let resumed = 0;

  for (const machine of machines) {
    if (machine.state === "destroyed") continue;

    // Skip machines not owned by this orchestrator (same logic as reaper.ts).
    const machineOrchestrator = machine.config?.metadata?.orchestrator_app;
    if (config.flyOrchestratorApp && machineOrchestrator !== config.flyOrchestratorApp) {
      continue;
    }

    // A durable-runner machine is owned by a FlyMachineProfile object, not a dispatch_log
    // row: a missing or terminal row is its normal state, so neither rule below may see it.
    // Only the object's expire and the reaper's durable-expired may destroy it.
    if (isDurableRunnerMachine(machine)) {
      console.log(`[startup] Keeping durable-runner machine ${machine.id} (owned by FlyMachineProfile)`);
      try {
        recordReaperAction({
          ruleMatched: "durable-skip:startup-reconcile",
          machineId: machine.id,
          tenantId: null,
          issueIdentifier: null,
          ageSeconds: Math.floor((Date.now() - new Date(machine.created_at).getTime()) / 1000),
          dryRun: config.reaperDryRun,
        });
      } catch (err) {
        console.error("[startup] Failed to record durable-skip:", err);
      }
      continue;
    }

    const job = getJobByMachineId(machine.id);

    if (!job) {
      // No dispatch log entry — orphan
      await safeDestroyMachine(reaperConfig(config, registry), machine.id, "startup-orphan");
      if (!config.reaperDryRun) destroyed++;
      continue;
    }

    // AII-791: boot recovery never finalizes a Restate-owned attempt, even one that
    // looks orphaned or stale from this row's own status — Restate's own workflow
    // owns confirming its termination.
    if (await reconcileRestateMachine(reaperConfig(config, registry), job, machine.id,
      Math.floor((Date.now() - new Date(machine.created_at).getTime()) / 1000), "startup-stale-terminal")) continue;

    const isTerminal =
      job.status === "completed" || job.status === "review_failed" || job.status === "failed" || job.status === "timed_out";
    if (isTerminal) {
      // Job is done but machine was left running (e.g. service crashed mid-cleanup)
      await safeDestroyMachine(reaperConfig(config, registry), machine.id, "startup-stale-terminal");
      if (!config.reaperDryRun) {
        invalidateNonce(job.id);
        destroyed++;
      }
      continue;
    }

    // Valid in-progress machine — the normal poll monitor will pick it up
    console.log(
      `[startup] Resuming monitoring for machine ${machine.id} (job ${job.id}, ${job.issueIdentifier})`,
    );
    resumed++;
  }

  console.log(`[startup] Reconciliation complete: ${destroyed} destroyed, ${resumed} resumed`);
}

// ---------- Reconciliation ----------

/**
 * Thin wrapper: adapts registry + mappings to runReconciliations.
 */
async function processReconciliations(registry: ProviderRegistry): Promise<void> {
  const teamRepoMap = getMappings();
  await runReconciliations({
    mappingForRepo: (repo, prNumber) => resolvePrMapping(teamRepoMap, repo, prNumber),
    resolveProvider: (mapping) => registry.forMapping(mapping),
    captureMerge: createMergeCaptureSender({ canStartWork: restateCanStartWork, send: mergeCaptureClient().send }),
  });
}

// ---------- Late Review Fix Queue ----------

/**
 * Final admission authority for gap-fill dispatch (review-fix and comment gap-fill):
 * one transaction reserves per-team capacity and PR-scoped occupancy, and records the
 * dispatch identity, before any credential mint or launch call. `canDispatch` (checked
 * earlier by both callers) is only the non-transactional preview — this closes the race
 * window between that preview and the actual launch (AII-787).
 */
function acquireGapfillAdmission(input: {
  dispatchId: string;
  issueId: string;
  teamKey: string;
  maxInProgressAiIssues: number;
  backend: "github-actions" | "fly-machines" | "local-docker";
  installationId: string;
  repository: string;
  prNumber: number;
  prDispatchBudget?: number;
  humanRequested?: boolean;
}): ReturnType<typeof acquireAdmission> {
  return acquireAdmission({
    dispatchId: input.dispatchId,
    mappingKey: input.teamKey,
    scope: {
      kind: "pr",
      issueId: input.issueId,
      installationId: input.installationId,
      repository: input.repository,
      prNumber: input.prNumber,
    },
    kind: "gap-fill",
    backend: input.backend,
    lifecycleOwner: { kind: "legacy" },
    cap: input.maxInProgressAiIssues,
    prDispatchBudget: input.prDispatchBudget,
    humanRequested: input.humanRequested,
    parked: isParked(input.issueId, "gap-analysis"),
  });
}

export async function processReviewFixQueue(config: AppConfig, _registry: ProviderRegistry): Promise<void> {
  const pending = getPendingReviewFixes();
  if (pending.length === 0) return;

  console.log(`[review-fix] Processing ${pending.length} pending review fix run(s)`);

  const teamRepoMap = getMappings();

  for (const fix of pending) {
    try {
      const [fixOwner, fixRepo] = fix.repo.split("/");
      const previousDispatch = getLatestDispatchForPr(fixOwner, fixRepo, fix.prNumber);
      const mappingEntry = Object.entries(teamRepoMap).find(
        ([key, mapping]) => `${mapping.owner}/${mapping.repo}` === fix.repo &&
          (!previousDispatch?.teamKey || key === previousDispatch.teamKey),
      );

      if (!mappingEntry) {
        console.warn(`[review-fix] No mapping found for repo ${fix.repo}, skipping review fix #${fix.id}`);
        updateReviewFixStatus(fix.id, "skipped");
        continue;
      }

      const [, mapping] = mappingEntry;
      {
        if (mapping.paused || !config.runnerCallbackBaseUrl || !config.runnerTokenSecret) continue;
        if (!restateCanServe()) continue;
        try {
          const token = await getInstallationToken(config.githubAppId, config.githubAppPrivateKey, mapping.owner);
          const prState = await getPullRequestState(token, mapping.owner, mapping.repo, fix.prNumber);
          if (!prState) continue;
          if (shouldSkipReviewFix(prState)) {
            updateReviewFixStatus(fix.id, "skipped");
            continue;
          }
          const installationId = await getInstallationId(config.githubAppId, config.githubAppPrivateKey, mapping.owner);
          const lastEvent = listReviewFixEvents(fix.id).at(-1);
          if (!lastEvent) continue;
          // Periodic, identity-stable nudges repair a missed signal or a project
          // unpaused while the same queue row waits.
          // ReviewFixPR's existing wake never extends its first 5-second window.
          const nudge = await reviewFixIngressClient.feedback(
            { installationId, repository: fix.repo, prNumber: fix.prNumber },
            undefined,
            { idempotencyKey: `${fix.id}.${lastEvent.id}.${Math.floor(Date.now() / 30_000)}` },
          );
          if (nudge.status !== "accepted") console.error(`[review-fix] Could not queue Restate feedback for #${fix.id}: ${nudge.status}`);
        } catch (err) {
          console.warn(`[review-fix] Could not signal Restate feedback for #${fix.id}; keeping pending:`, err);
        }
        continue;
      }
    } catch (err) {
      console.warn(`[review-fix] Could not process feedback for #${fix.id}; keeping pending:`, err);
    }
  }
}

// C7a rollback boundary: retained without a caller until C7b removes the Legacy drain.
// Referencing the function keeps noUnusedLocals enabled without invoking it.
void processLegacyReviewFixQueue;

async function processLegacyReviewFixQueue(config: AppConfig, registry: ProviderRegistry): Promise<void> {
  const pending = getPendingReviewFixes();
  if (pending.length === 0) return;

  console.log(`[review-fix] Processing ${pending.length} pending review fix run(s)`);

  const teamRepoMap = getMappings();

  for (const fix of pending) {
    try {
      const [fixOwner, fixRepo] = fix.repo.split("/");
      const previousDispatch = getLatestDispatchForPr(fixOwner, fixRepo, fix.prNumber);
      const mappingEntry = Object.entries(teamRepoMap).find(
        ([key, mapping]) => `${mapping.owner}/${mapping.repo}` === fix.repo &&
          (!previousDispatch?.teamKey || key === previousDispatch.teamKey),
      );

      if (!mappingEntry) {
        console.warn(`[review-fix] No mapping found for repo ${fix.repo}, skipping review fix #${fix.id}`);
        updateReviewFixStatus(fix.id, "skipped");
        continue;
      }

      const [scopeKey, mapping] = mappingEntry;
      const runnerMode = getRunnerMode().mode;
      // The repository's auto-fix owns the PR: the ledger findings stay for LateExternalReview, nothing dispatches.
      if (resolveReviewProcess(mapping.reviewProcess).fixer === "repository") {
        updateReviewFixStatus(fix.id, "skipped");
        console.log(`[review-fix] Project ${fix.repo} delegates fixes to the repository `
          + `(${resolveReviewProcess(mapping.reviewProcess).id}), skipping review fix #${fix.id}`);
        continue;
      }
      if (mapping.ticketingProvider === "filesystem" && runnerMode !== "local") {
        console.warn(`[review-fix] Filesystem project ${scopeKey} requires local runner mode`);
        updateReviewFixStatus(fix.id, "skipped");
        continue;
      }
      if (mapping.paused) {
        console.log(`[review-fix] Project ${mapping.owner}/${mapping.repo} is paused, skipping review fix #${fix.id}`);
        updateReviewFixStatus(fix.id, "skipped");
        continue;
      }

      const prBudget = resolvePrDispatchBudget(mapping);
      const gateDecision = canDispatch({
        issueId: fix.issueId,
        kind: "gap-fill",
        teamKey: scopeKey,
        maxInProgressAiIssues: mapping.maxInProgressAiIssues,
        prUrl: `https://github.com/${fix.repo}/pull/${fix.prNumber}`,
        prDispatchBudget: prBudget,
        humanRequested: false,
      });
      if (!gateDecision.ok) {
        if (gateDecision.reason === "pr_budget") {
          await firePrBudgetPark(config, registry, mapping, fix.issueId, { project: scopeKey, identifier: fix.issueIdentifier }, fix.repo, fix.prNumber, prBudget);
        }
        console.log(`[review-fix] Deferring review fix #${fix.id} for PR #${fix.prNumber}: ${gateDecision.reason}`);
        continue;
      }

      let runnerCallbackUrl = "";
      let runToken = "";
      let runProgressToken = "";
      let mintedPublicationToken: string | undefined;
      let dispatchId: string | undefined;
      // This snapshot defines the findings this specific gap-fill dispatch is
      // allowed to resolve. Findings that arrive after the snapshot remain open
      // for a later queue event rather than being cleared by an older run.
      const openFindings = listOpenReviewFindings(fix.repo, fix.prNumber);
      const [owner] = fix.repo.split("/");
      const ghToken = await getInstallationToken(config.githubAppId, config.githubAppPrivateKey, owner);
      const installationId = String(await getInstallationId(config.githubAppId, config.githubAppPrivateKey, owner));

      let prState: Awaited<ReturnType<typeof getPullRequestState>>;
      try {
        prState = await getPullRequestState(ghToken, mapping.owner, mapping.repo, fix.prNumber);
      } catch {
        // A transport error or timeout is as inconclusive as an HTTP error.
        // The outer catch marks items failed, so handle lookup failures here
        // to preserve this item for a later poll.
        console.warn(`[review-fix] PR state lookup failed for #${fix.prNumber}; deferring review fix #${fix.id}`);
        continue;
      }
      if (prState === null) {
        // A transient GitHub lookup failure is not evidence that this PR is
        // still open. Leave the item pending for a later poll instead of
        // launching a runner against a PR that may already have merged.
        console.warn(`[review-fix] PR state unavailable for #${fix.prNumber}; deferring review fix #${fix.id}`);
        continue;
      }
      if (shouldSkipReviewFix(prState)) {
        console.log(`[review-fix] PR #${fix.prNumber} is ${prState?.merged ? "merged" : "closed"}, skipping review fix #${fix.id}`);
        updateReviewFixStatus(fix.id, "skipped");
        continue;
      }

      let issueDescription: string | null = null;
      if (fix.issueIdentifier) {
        try {
          const provider = await registry.forMapping(mapping);
          const issue = await provider.findByKey(fix.issueIdentifier);
          issueDescription = issue?.description ?? null;
        } catch (err) {
          console.error(`[review-fix] Failed to fetch issue ${fix.issueIdentifier} for review fix #${fix.id}:`, err);
        }
      }

      // One admission contract shared with the durable path: every open finding is rendered
      // in full or the item stays pending. The installation token above is for repository
      // reads only; preparation precedes admission and runner launch-token minting, so an
      // overflow leaks neither, and dispatchFindingIds is exactly the rendered set.
      const prepared = prepareReviewFixTask({
        prNumber: fix.prNumber,
        reason: fix.reason,
        findings: openFindings.map((finding) => ({
          finding_key: finding.findingKey,
          source: finding.source,
          severity: finding.severity,
          path: finding.path ?? null,
          line: finding.line ?? null,
          body: finding.body,
          url: finding.url ?? null,
        })),
        issueDescription,
      });
      if (prepared.status === "incomplete") {
        console.warn(`[review-fix] Incomplete feedback (${prepared.category}) for PR #${fix.prNumber}; keeping review fix #${fix.id} pending: ${previewReviewFixText(prepared.reason)}`);
        continue;
      }
      const taskDescription = prepared.text;
      const dispatchFindingIds = openFindings.map((finding) => finding.id);

      if (config.runnerCallbackBaseUrl && config.runnerTokenSecret) {
        // Gap-fill dispatches run the implementation workflow and can take as
        // long as the initial implementation, even though they report back as
        // gap-analysis so Linear status does not regress.
        dispatchId = crypto.randomUUID();
        const minted = mintLaunchTokens({
          issueId: fix.issueId,
          mappingTeamKey: scopeKey,
          phase: "gap-analysis",
          dispatchId,
          ttlSeconds: implementationTtlSeconds(mapping.maxJobMinutes),
          secret: config.runnerTokenSecret,
          repository: `${mapping.owner}/${mapping.repo}`,
        });
        runnerCallbackUrl = config.runnerCallbackBaseUrl;
        runToken = minted.runToken;
        runProgressToken = minted.runProgressToken;
        mintedPublicationToken = minted.runPublicationToken;
      }

      if (runnerMode === "local") {
        if (mapping.provider === "bedrock") {
          console.error(`[review-fix] Cannot dispatch ${fix.issueIdentifier ?? fix.issueId} via local Docker: provider=bedrock not supported`);
          updateReviewFixStatus(fix.id, "failed");
          continue;
        }
        if (!dispatchId) dispatchId = crypto.randomUUID();
        const admission = acquireGapfillAdmission({
          dispatchId,
          issueId: fix.issueId,
          teamKey: scopeKey,
          maxInProgressAiIssues: mapping.maxInProgressAiIssues,
          backend: "local-docker",
          installationId,
          repository: fix.repo,
          prNumber: fix.prNumber,
          prDispatchBudget: prBudget,
          humanRequested: false,
        });
        if (!admission.ok) {
          if (admission.reason === "budget_exhausted") {
            await firePrBudgetPark(config, registry, mapping, fix.issueId, { project: scopeKey, identifier: fix.issueIdentifier }, fix.repo, fix.prNumber, prBudget);
          }
          console.log(`[review-fix] Deferring local review fix #${fix.id} for PR #${fix.prNumber}: ${admission.reason}`);
          continue;
        }
        let reviewFixDecision: Extract<ManagedDispatchDecision, { kind: "legacy" | "launch" }> = { kind: "legacy" };
        const reviewFixRuntime = getModelAuthRuntime(config);
        if (isManagedProject(scopeKey)) {
          let decision: ManagedDispatchDecision;
          try {
            decision = await prepareManagedDispatch(
              { dispatchId, projectKey: scopeKey, backend: "local-docker", owner: mapping.owner, repo: mapping.repo, workflowFile: mapping.workflowFile },
              reviewFixRuntime,
            );
          } catch (err) {
            releaseAdmission(admission.record.dispatchId, admission.record.lifecycleOwner, admission.record.generation, "launch_rejected");
            throw err;
          }
          console.log(`[review-fix] Managed dispatch for review fix #${fix.id}: ${decision.kind}${"code" in decision ? ` (${decision.code})` : ""}`);
          if (decision.kind === "legacy" || decision.kind === "launch") {
            reviewFixDecision = decision;
          } else {
            releaseAdmission(admission.record.dispatchId, admission.record.lifecycleOwner, admission.record.generation, "launch_rejected");
            console.log(`[review-fix] ${refusalText(decision)} (${fix.issueIdentifier ?? fix.issueId})`);
            if (decision.kind === "refuse") updateReviewFixStatus(fix.id, "failed");
            continue;
          }
        }
        let launchStarted = false;
        let localMachineNonce: string | undefined;
        let container: Awaited<ReturnType<typeof dispatchLocalGapfill>>;
        try {
          // The child boots repo-scoped; a mint failure aborts the launch (no broad fallback).
          const childToken = await getTargetRepoToken(config, mapping.owner, mapping.repo);
          container = await dispatchLocalGapfill({
            mapping,
            issue: {
              id: fix.issueId,
              identifier: fix.issueIdentifier ?? fix.issueId,
              title: `Review feedback fix for PR #${fix.prNumber}`,
              description: taskDescription,
            },
            prNumber: fix.prNumber,
            githubToken: childToken,
            image: config.localRunnerImage,
            orchestratorUrl: config.localRunnerOrchestratorUrl ?? config.runnerCallbackBaseUrl ?? `http://host.docker.internal:${config.healthPort}`,
            runnerCallbackUrl: runnerCallbackUrl || undefined,
            runToken: runToken || undefined,
            runProgressToken: runProgressToken || undefined,
            runPublicationToken: mintedPublicationToken,
            anthropicApiKey: reviewFixDecision.kind === "launch" ? undefined : config.anthropicApiKey,
            claudeOAuthToken: reviewFixDecision.kind === "launch" ? undefined : config.claudeOAuthToken,
            retryPolicy: getRetryPolicy(),
            onBeforeLaunch: (nonce) => { localMachineNonce = nonce; launchStarted = true; },
            ...(reviewFixDecision.kind === "launch"
              ? {
                  managed: {
                    decision: reviewFixDecision,
                    modelAuthUrl: config.localRunnerOrchestratorUrl ?? config.runnerCallbackBaseUrl ?? `http://host.docker.internal:${config.healthPort}`,
                  },
                }
              : {}),
          });
        } catch (err) {
          settleLaunch(reviewFixDecision, classifyLaunchError("local-docker", launchStarted, err), reviewFixRuntime);
          if (!launchStarted) releaseAdmission(admission.record.dispatchId, admission.record.lifecycleOwner, admission.record.generation, "launch_rejected");
          throw err;
        }
        const prior = countPriorDispatches(fix.issueId, "implementation");
        const jobId = appendLog({
          issueId: fix.issueId,
          issueIdentifier: fix.issueIdentifier ?? undefined,
          issueTitle: `Review feedback fix for PR #${fix.prNumber}`,
          teamKey: scopeKey,
          repo: fix.repo,
          dispatchId,
          admissionGeneration: admission.record.generation,
          dispatchNumber: prior.count + 1,
          executionMode: "local-docker",
          runnerMode,
          sessionImage: config.localRunnerImage,
          machineNonce: localMachineNonce,
          machineId: container.containerId,
          computeStartedAt: Date.now(),
          phase: "gap-analysis",
          ...(await reviewFixAccounting(registry, mapping, fix)),
        });
        updateJobPrUrl(jobId, `https://github.com/${fix.repo}/pull/${fix.prNumber}`);
        if (dispatchId) {
          recordReviewFixDispatch({ queueId: fix.id, dispatchId, repo: fix.repo,
            prNumber: fix.prNumber, findingIds: dispatchFindingIds });
        }
        suppressStaleNotifications(fix.issueId, jobId);
        updateReviewFixStatus(fix.id, "dispatched");
        console.log(`[review-fix] Dispatched local review fix for ${fix.issueIdentifier ?? fix.issueId} (PR #${fix.prNumber}, container: ${container.containerId})`);
        continue;
      }

      // Final admission authority: one transaction reserves team capacity and PR-scoped
      // occupancy before any credential mint or launch call. gateDecision (checked above)
      // is only the preview. Reuse a dispatchId already minted above (callback configured);
      // otherwise mint one now so the reservation and this launch share one stable identity.
      if (!dispatchId) dispatchId = crypto.randomUUID();
      const admission = acquireGapfillAdmission({
        dispatchId,
        issueId: fix.issueId,
        teamKey: scopeKey,
        maxInProgressAiIssues: mapping.maxInProgressAiIssues,
        backend: "github-actions",
        installationId,
        repository: fix.repo,
        prNumber: fix.prNumber,
        prDispatchBudget: prBudget,
        humanRequested: false,
      });
      if (!admission.ok) {
        if (admission.reason === "budget_exhausted") {
          await firePrBudgetPark(config, registry, mapping, fix.issueId, { project: scopeKey, identifier: fix.issueIdentifier }, fix.repo, fix.prNumber, prBudget);
        }
        console.log(`[review-fix] Deferring review fix #${fix.id} for PR #${fix.prNumber}: ${admission.reason}`);
        continue;
      }

      // Managed model authentication (AII-1420): decided after admission and before any launch call.
      let ghaFixDecision: Extract<ManagedDispatchDecision, { kind: "legacy" | "launch" }> = { kind: "legacy" };
      const ghaFixRuntime = getModelAuthRuntime(config);
      if (isManagedProject(scopeKey, dispatchId)) {
        let decision: ManagedDispatchDecision;
        try {
          decision = await prepareManagedDispatch(
            { dispatchId, projectKey: scopeKey, backend: "github-actions", owner: mapping.owner, repo: mapping.repo, workflowFile: mapping.workflowFile },
            ghaFixRuntime,
          );
        } catch (err) {
          releaseAdmission(admission.record.dispatchId, admission.record.lifecycleOwner, admission.record.generation, "launch_rejected");
          throw err;
        }
        console.log(`[review-fix] Managed dispatch for review fix #${fix.id}: ${decision.kind}${"code" in decision ? ` (${decision.code})` : ""}`);
        if (decision.kind === "legacy" || decision.kind === "launch") {
          ghaFixDecision = decision;
        } else {
          releaseAdmission(admission.record.dispatchId, admission.record.lifecycleOwner, admission.record.generation, "launch_rejected");
          console.log(`[review-fix] ${refusalText(decision)} (${fix.issueIdentifier ?? fix.issueId})`);
          if (decision.kind === "refuse") updateReviewFixStatus(fix.id, "failed");
          continue;
        }
      }

      // Everything below is pure prep — no launch call has fired yet. A throw anywhere in
      // here (e.g. a workflow-capabilities probe failure) is by construction a definitive
      // non-launch, so it releases the reservation and rethrows for the outer per-item catch
      // to log and mark the item failed, unlike dispatchWorkflow below, whose failure is
      // handled explicitly (release only on !result.success, held otherwise).
      let runnerImage: string | undefined;
      let reviewFixContract: WorkflowContract;
      let reviewFixInputs: DispatchInputs;
      try {
        runnerImage = await resolveDispatchRunnerImage(config, mapping, ghToken);

        const reviewFixCapabilities = await resolveWorkflowCapabilities({
          owner: mapping.owner,
          repo: mapping.repo,
          workflowFile: mapping.workflowFile,
          token: ghToken,
          ref: mapping.defaultBranch,
        });
        reviewFixContract = reviewFixCapabilities.contract;
        const ghaFixCredentials = ghaManagedCredentials(ghaFixDecision, config.runnerCallbackBaseUrl, { extraEnv: mapping.extraEnv });
        assertPrivateTransportForCredentials(
          ghaFixCredentials, reviewFixCapabilities,
          `${mapping.owner}/${mapping.repo}/${mapping.workflowFile}@${mapping.defaultBranch}`,
        );
        assertExecutionPolicyCapability(
          ghaFixCredentials, reviewFixCapabilities,
          `${mapping.owner}/${mapping.repo}/${mapping.workflowFile}@${mapping.defaultBranch}`,
        );
        const runPublicationToken = reviewFixContract === "envelope" && reviewFixCapabilities.supportsRunPublicationToken
          ? mintedPublicationToken
          : undefined;

        const fixIssue = {
          id: fix.issueId,
          identifier: fix.issueIdentifier ?? fix.issueId,
          title: `Review feedback fix for PR #${fix.prNumber}`,
          description: taskDescription,
        };

        reviewFixInputs = reviewFixContract === "envelope"
          ? buildEnvelopeDispatchInputs(mapping, fixIssue, {
              runnerPhase: "gap-analysis",
              prNumber: String(fix.prNumber),
              runnerCallbackUrl: runnerCallbackUrl || undefined,
              runToken,
              runProgressToken,
              runPublicationToken,
              privateTransport: reviewFixCapabilities.supportsPrivateRunConfig === true,
              credentials: ghaFixCredentials,
              ...managedRunConfigFields(ghaFixDecision),
              runnerImage,
              retryPolicy: getRetryPolicy(),
              repoPromptFiles: getRepoPromptFiles() === "ignore" ? "ignore" : undefined,
            })
          : {
              issue_id: fix.issueId,
              issue_identifier: fix.issueIdentifier ?? fix.issueId,
              issue_title: `Review feedback fix for PR #${fix.prNumber}`,
              issue_description: taskDescription,
              pr_number: String(fix.prNumber),
              runner_phase: "gap-analysis" as const,
              ...providerDispatchFields(mapping),
              ...capDispatchFields(mapping),
              ...skillsRepoDispatchFields(mapping),
              // No profilesDispatchFields here: profiles are per-issue (read off the fresh
              // TicketIssue at poll time), and review-fix queue entries only persist the
              // issue id — re-fetching the ticket just for profiles isn't worth it for a
              // gap-fill pass on a PR the profile-aware initial run already produced.
              runner_callback_url: runnerCallbackUrl,
              run_token: runToken,
              run_progress_token: runProgressToken,
              ...(runnerImage ? { runner_image: runnerImage } : {}),
            };
      } catch (err) {
        settleLaunch(ghaFixDecision, "rejected", ghaFixRuntime);
        releaseAdmission(admission.record.dispatchId, admission.record.lifecycleOwner, admission.record.generation, "launch_rejected");
        throw err;
      }

      let result: Awaited<ReturnType<typeof dispatchWorkflow>>;
      try {
        result = await dispatchWorkflow(ghToken, mapping, reviewFixInputs, { returnRunDetails: true });
      } catch (err) {
        settleLaunch(ghaFixDecision, "unknown", ghaFixRuntime);
        throw err;
      }
      settleLaunch(ghaFixDecision, ghaLaunchOutcome(result), ghaFixRuntime);

      if (!result.success) {
        if (result.outcome !== "rejected") {
          // GitHub may have started the run despite a lost/5xx response. Leave a job
          // identity for the monitor and stale-admission oracle to reconcile.
          const prior = countPriorDispatches(fix.issueId, "gap-analysis");
          const jobId = appendLog({
            issueId: fix.issueId,
            issueIdentifier: fix.issueIdentifier ?? undefined,
            issueTitle: `Review feedback fix for PR #${fix.prNumber}`,
            teamKey: scopeKey,
            repo: fix.repo,
            dispatchId,
            admissionGeneration: admission.record.generation,
            dispatchNumber: prior.count + 1,
            executionMode: "github-actions",
            runnerMode: "default",
            contract: reviewFixContract,
            phase: "gap-analysis",
            ...(await reviewFixAccounting(registry, mapping, fix)),
          });
          updateJobPrUrl(jobId, `https://github.com/${fix.repo}/pull/${fix.prNumber}`);
          recordReviewFixDispatch({ queueId: fix.id, dispatchId, repo: fix.repo,
            prNumber: fix.prNumber, findingIds: dispatchFindingIds });
          suppressStaleNotifications(fix.issueId, jobId);
          console.warn(`[review-fix] Unknown GitHub launch outcome for PR #${fix.prNumber}; retained dispatch ${dispatchId} for reconciliation`);
        }
        if (result.outcome === "rejected") {
          try {
            await surfaceDispatchFailure(
              result, config.notifyType, config.notifyWebhookUrl,
              {
                site: "review-fix",
                issueId: fix.issueId,
                issueIdentifier: fix.issueIdentifier ?? undefined,
                issueTitle: `Review feedback fix for PR #${fix.prNumber}`,
                teamKey: scopeKey,
                repo: fix.repo,
                workflowFile: mapping.workflowFile,
                contract: reviewFixContract,
                phase: "gap-analysis",
                ...(await reviewFixAccounting(registry, mapping, fix)),
              },
            );
          } catch (err) {
            console.error(`[review-fix] Failed to report rejected dispatch for PR #${fix.prNumber}:`, err);
          } finally {
            releaseAdmission(admission.record.dispatchId, admission.record.lifecycleOwner, admission.record.generation, "launch_rejected");
          }
        }
        updateReviewFixStatus(fix.id, result.outcome === "rejected" ? "failed" : "dispatched");
        continue;
      }

      const prior = countPriorDispatches(fix.issueId, "gap-analysis");
      const jobId = appendLog({
        issueId: fix.issueId,
        issueIdentifier: fix.issueIdentifier ?? undefined,
        issueTitle: `Review feedback fix for PR #${fix.prNumber}`,
        teamKey: scopeKey,
        repo: fix.repo,
        dispatchId,
        admissionGeneration: admission.record.generation,
        dispatchNumber: prior.count + 1,
        executionMode: "github-actions",
        runnerMode: "default",
        contract: reviewFixContract,
        phase: "gap-analysis",
        ...(await reviewFixAccounting(registry, mapping, fix)),
      });
      updateJobPrUrl(jobId, `https://github.com/${fix.repo}/pull/${fix.prNumber}`);
      if (dispatchId) {
        recordReviewFixDispatch({
          queueId: fix.id,
          dispatchId,
          repo: fix.repo,
          prNumber: fix.prNumber,
          findingIds: dispatchFindingIds,
        });
      }
      suppressStaleNotifications(fix.issueId, jobId);
      updateReviewFixStatus(fix.id, "dispatched");
      console.log(`[review-fix] Dispatched review fix for ${fix.issueIdentifier ?? fix.issueId} (PR #${fix.prNumber} in ${fix.repo}, image: ${runnerImage ?? "workflow-default"})`);
    } catch (err) {
      console.error(`[review-fix] Error processing review fix #${fix.id}:`, err);
      updateReviewFixStatus(fix.id, "failed");
    }
  }
}

// ---------- HTTP server ----------

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

function readBodyLimited(req: http.IncomingMessage, maxBytes: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= maxBytes) chunks.push(chunk);
    });
    req.on("end", () => resolve(bytes > maxBytes ? null : Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

async function handleKgRefreshOutcome(
  config: AppConfig,
  registry: ProviderRegistry,
  outcome: "success" | "no-new-data" | "failure",
  data: { failureCode?: string; failureReason?: string; dispatchId?: string; timedOut?: boolean },
): Promise<void> {
  // Operator-cancel: the admin endpoint sends its own notification; skip here to avoid a second alert.
  if (outcome === "failure" && data.failureCode === "operator_cancelled") return;

  // One notification per outcome.
  if (config.notifyWebhookUrl) {
    try {
      const notif: KgRefreshOutcomeNotification = { outcome };
      if (outcome === "failure") {
        const syntheticJob = {
          status: data.timedOut ? "timed_out" : "failed",
          phase: "kg-refresh",
          conclusion: data.failureCode ?? null,
          prUrl: null,
        } as unknown as Job;
        const classification = classifyCompletion(syntheticJob);
        if (classification?.summary) notif.summary = classification.summary;
        if (data.failureCode) notif.detail = `Failure code: ${data.failureCode}`;
        else if (data.failureReason) notif.detail = data.failureReason;
      }
      await notifyKgRefreshOutcome(config.notifyType, config.notifyWebhookUrl, notif);
    } catch (err) {
      console.error("[kg-refresh] Failed to send outcome notification:", err);
    }
  }

  if (outcome !== "failure") return;

  const reportIssue = getOrchestratorSettings().kgRefreshReportIssue;
  if (!reportIssue) return;

  try {
    const result = await registry.findByKeyInAnyTracker(reportIssue);
    if (result.kind === "ambiguous") {
      console.warn(`[kg-refresh] report issue ${reportIssue} exists in ${result.providerIds.join(", ")} — skipping failure comment`);
      return;
    }
    if (result.kind === "none") {
      const failed = result.failedProviderIds.length > 0 ? ` (could not check ${result.failedProviderIds.join(", ")})` : "";
      console.warn(`[kg-refresh] Could not find report issue ${reportIssue}${failed} — skipping failure comment`);
      return;
    }
    if (result.failedProviderIds.length > 0) {
      console.warn(`[kg-refresh] report issue ${reportIssue} found in ${result.provider.id}; could not check ${result.failedProviderIds.join(", ")}`);
    }
    const provider = result.provider;
    const reportTicket = result.issue;

    const syntheticJob = {
      status: data.timedOut ? "timed_out" : "failed",
      phase: "kg-refresh",
      conclusion: data.failureCode ?? null,
      prUrl: null,
    } as unknown as Job;
    const classification = classifyCompletion(syntheticJob);

    const commentParts: string[] = [];
    if (classification) {
      commentParts.push(renderClassification(classification));
    } else {
      commentParts.push("KG Refresh failed.");
    }
    if (data.failureCode) commentParts.push(`Failure code: \`${data.failureCode}\``);
    else if (data.failureReason) commentParts.push(`Reason: ${data.failureReason}`);
    if (data.dispatchId) commentParts.push(`Dispatch ID: \`${data.dispatchId}\``);

    await provider.postComment(reportTicket.id, commentParts.join("\n\n"));
  } catch (err) {
    console.error("[kg-refresh] Failed to post failure comment to report issue:", err);
  }
}

// ---------------------------------------------------------------------------
// Restate review-fix pilot callback wiring (AII-769/AII-803): the injected,
// non-SDK seams handleRunnerResult/handleRunnerActivity call. Results and
// cancellations reach Restate through the ingress client with the sender's
// event id as the idempotency key; an unavailable sidecar answers the caller
// rather than being stored for later.
// ---------------------------------------------------------------------------

const reviewFixAttemptStore = new SqliteReviewFixAttemptStore();
const kgRefreshIngressClient = createKgRefreshIngressClient();
const selfDeployClient = createSelfDeployIngressClient();
const trackerExportClient = createTrackerExportIngressClient();
const reviewPublicationIngress = createReviewPublicationIngressClient();
const lateExternalReviewIngress = createLateExternalReviewIngressClient();
const submitLateExternalReview = createLateExternalReviewSubmitHook({
  ingress: lateExternalReviewIngress,
  // AII-1227: starts LateExternalReview only while the sidecar is ready and the endpoint registered.
  restateReady: restateCanServe,
});
// A repository-fix project's workflow follows the auto-fix to its new head (ADR 038); the mode rides the input.
export const lateExternalReviewSubmitHook: typeof submitLateExternalReview = (input) => {
  const mapping = Object.values(getMappings()).find((m) => m.owner === input.owner && m.repo === input.repo);
  const followHead = resolveReviewProcess(mapping?.reviewProcess).fixer === "repository";
  return submitLateExternalReview(followHead ? { ...input, followHead } : input);
};
const reviewFixIngressClient = createReviewFixIngressClient();

/** Maps a `callToolAsSystem` result carrying `{ status, body }` text onto the REST shape (AII-901). */
function kgToolAnswer(
  result: Awaited<ReturnType<typeof callToolAsSystem>>,
  isDeployHeld: () => boolean,
): { status: number; body: Record<string, unknown> } {
  if (result.status === "unavailable") return kgUnavailableAnswer(isDeployHeld);
  const text = result.content[0]?.text ?? "";
  if (result.isError) return { status: 500, body: { error: text } };
  try {
    return JSON.parse(text) as { status: number; body: Record<string, unknown> };
  } catch {
    return { status: 500, body: { error: text } };
  }
}

/** An unreachable Restate: 409 `deploy-in-progress` while a deploy hold is set (the restart is the likely cause), else 503. */
function kgUnavailableAnswer(isDeployHeld: () => boolean): { status: number; body: Record<string, unknown> } {
  return isDeployHeld()
    ? { status: 409, body: { error: "deploy-in-progress" } }
    : { status: 503, body: { error: "restate-unavailable" } };
}

/** The hold fields on `GET /`; unauthenticated, and neither field holds a secret. */
export function deployHealth(): { held: boolean; startedAt: number | null } {
  return { held: isDeployHeld(), startedAt: getDeployStartedAt() };
}

/**
 * The KG-repo PR webhook's `enqueueDryRun` dependency (AII-1405). It answers `unavailable` with no
 * KG source repo, and while Restate is not ready (sidecar not `ready` or registration not
 * `registered`) it skips the dry run: `submit` sends the new `KgRepo.watch` handler, which a
 * declined registration cannot serve, so the send would retry forever and block the key.
 */
export function makeKgDryRunEnqueue(
  kgSourceRepo: string | null | undefined,
  ingress: Pick<KgRefreshIngressClient, "enqueueDryRun">,
  ready: () => boolean,
): KgPrCheckConfig["enqueueDryRun"] {
  return async (key, entry, opts) => {
    if (!kgSourceRepo) return { status: "unavailable" as const };
    if (!ready()) {
      console.warn(`[kg-refresh] skipping dry run for ${key}: Restate registration is not registered`);
      return { status: "unavailable" as const };
    }
    return ingress.enqueueDryRun(parseKgSourceRepo(kgSourceRepo).fullName, { key, ...entry }, opts);
  };
}

/**
 * `AdminDeps.kgRefresh` over the Restate services: trigger and status go through the tool
 * handlers as the in-process system caller; cancel calls the `cancel` of the workflow keyed
 * by the clicked row's `dispatchId` (a kg-refresh row's dispatchId is its trigger id) and
 * reads no marker. While a deploy hold is set, an unreachable Restate answers
 * `409 deploy-in-progress` instead of `503`.
 */
export function makeKgRefreshAdminDeps(
  _kgSourceRepo: string,
  client: KgRefreshIngressClient,
  callAsSystem: typeof callToolAsSystem = callToolAsSystem,
  deployHeld: () => boolean = isDeployHeld,
  callAsCaller: typeof callTool = callTool,
): NonNullable<AdminDeps["kgRefresh"]> {
  return {
    trigger: async (opts, caller) => kgToolAnswer(await (caller
      ? callAsCaller("trigger_kg_refresh", { ...opts }, caller)
      : callAsSystem("trigger_kg_refresh", { ...opts })), deployHeld),
    status: async () => {
      const r = await callAsSystem("get_kg_status", {});
      if (r.status === "unavailable") {
        const answer = kgUnavailableAnswer(deployHeld);
        return answer.status === 409 ? { status: 409, body: { ...answer.body, deployHeld: true } } : answer;
      }
      const text = r.content[0]?.text ?? "";
      try {
        return { status: r.isError ? 500 : 200, body: JSON.parse(text) };
      } catch {
        return { status: 500, body: { error: text } };
      }
    },
    cancel: async ({ dispatchId, reason }) => {
      if (!dispatchId) return { status: 409, body: { error: "no-refresh-in-flight" } };
      const out = await client.cancel(dispatchId, reason);
      if (out.status === "unavailable") return kgUnavailableAnswer(deployHeld);
      const noRun = out.status === "not-found" || (out.status === "conflict" && out.error === "no-refresh-in-flight");
      if (noRun) {
        // The gate run has ended once its snapshot is held, and the hold is a KgRepo record: the Stop goes through the
        // decision door, naming this row's trigger id so it never stops a different hold.
        const decided = await callAsSystem("decide_kg_refresh", { action: "cancel", triggerId: dispatchId });
        if (decided.status === "unavailable") return kgUnavailableAnswer(deployHeld);
        if (!decided.isError) return { status: 200, body: { cancelled: true } };
        return { status: 409, body: { error: "no-refresh-in-flight" } };
      }
      if (out.status === "conflict") return { status: 409, body: { error: out.error ?? "conflict" } };
      return { status: 200, body: { cancelled: true } };
    },
  };
}

/**
 * The `set_kg_graph_source` dependencies (AII-1974), extracted from `main()` so the switch's
 * restart step is testable without booting the orchestrator. Bound even when no KG source
 * repo is configured: the Stardog image starts its sidecar through the switch.
 *
 * The restart step starts a sidecar that did not start at boot (for example the Stardog image
 * whose Stardog values arrived later), then installs a probed provider so `/mcp`'s `tools/list`
 * advertises `kg_*` with no orchestrator restart. It keeps a provider that already exists.
 */
export function createKgGraphSourceToolDeps(opts: {
  /** Only `restart()` is used; a fake in tests can be a bare object. */
  sidecar: Pick<KgSidecar, "restart">;
  memoryProviderId?: string | null;
  /** Defaults to `KG_DIR`; a test points it at a temp directory. */
  kgDir?: string;
  /** Test seam for the production global `fetch`. */
  fetchImpl?: typeof fetch;
}): KgGraphSourceToolDeps {
  const stardogClient = createStardogClient(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {});
  return {
    countTriples: () => stardogClient.countTriples(),
    countTriplesPerGraph: () => stardogClient.countTriplesPerGraph(),
    saveGraphSource: (source: KgGraphSource) => setKgGraphSource(source),
    restartSidecar: async () => {
      await opts.sidecar.restart();
      // KgSidecar.restart() resolves even when the sidecar never became ready, leaving the
      // URL unset. A switch that reports success there would leave every kg_* call down.
      const sidecarUrl = process.env.KG_SIDECAR_URL || null;
      if (sidecarUrl === null) throw new Error("sidecar restart left KG_SIDECAR_URL unset");
      const current = getKgMemoryProvider();
      const provider = current instanceof SidecarMemoryProvider
        ? current
        : resolveMemoryProvider(sidecarUrl, opts.memoryProviderId);
      if (provider === null) throw new Error("sidecar restart installed no memory provider");
      if (provider !== current) setKgMemoryProvider(provider);
      if (provider instanceof SidecarMemoryProvider) {
        // The restart runs only after the Stardog test passed, so an error cached against the
        // store that test just reached is stale. Clear it before the probe reads it (no query).
        // A switch back to the local graph clears it in probe() instead.
        if (isRemoteKgStore()) provider.clearStoreError();
        // list-only for a remote store: the restart must not bill another store query.
        const health = await probeWithTimeout(provider, undefined, isRemoteKgStore() ? "list-only" : "full");
        if (!health.reachable) throw new Error("sidecar restart probe found the sidecar unreachable");
        if (!health.toolsListed) throw new Error("sidecar restart probe listed no kg_* tools");
      }
    },
    sidecarGraphPresent: () => !existsSync(join(opts.kgDir ?? KG_DIR, ".base-only")),
    stardogQueryCodePresent: () => existsSync(join(opts.kgDir ?? KG_DIR, "kg_query", "stardog_search.py")),
    testPauseMs: STARDOG_TEST_PAUSE_MS,
  };
}

// The settings key the deleted legacy state machine persisted its stage under.
const LEGACY_KG_STAGE_SETTINGS_KEY = "kg_refresh_stage";

/**
 * One-shot boot sweep (AII-901): the legacy state machine persisted its stage under a
 * settings key. Its presence means legacy-owned rows may linger, so close every in-flight
 * kg-refresh row and delete the key. With the key absent this does nothing.
 */
export function sweepLegacyKgRefreshRows(): number {
  const db = getDb();
  const key = db.prepare("SELECT 1 FROM settings WHERE key = ?").get(LEGACY_KG_STAGE_SETTINGS_KEY);
  if (!key) return 0;
  const rows = getInFlightJobs().filter((j) => j.phase === "kg-refresh");
  for (const job of rows) updateJobStatus(job.id, "timed_out", "legacy row closed at migration boot");
  db.prepare("DELETE FROM settings WHERE key = ?").run(LEGACY_KG_STAGE_SETTINGS_KEY);
  console.log(`[kg-refresh] boot sweep closed ${rows.length} legacy row(s) and removed ${LEGACY_KG_STAGE_SETTINGS_KEY}`);
  return rows.length;
}

async function onReviewFixResult(result: ReviewFixResultMetadataV1 & { usage?: import("./agent-usage.js").RecordedUsage }, opts: { idempotencyKey: string }): Promise<ResultIntakeOutcome> {
  // Verify-only (AII-1185): the callback forwards the validated result to
  // ReviewFixAttempt.result, whose `store-result` step is the sole SQLite writer.
  // Restate unreachable throws, which the route answers 503 with nothing written;
  // the runner retries the same body under the same key.
  const out = await reviewFixIngressClient.result(result.attemptId, result, opts);
  const outcome = reviewFixResultIntakeFromForward(result.attemptId, out);
  if (!outcome) throw new ReviewFixIntakeUnavailableError();
  return outcome;
}

function onReviewFixActivity(batch: RunnerActivityBody): ActivityIntakeOutcome {
  if (isReviewFixEvidenceTombstoned(batch.attemptId)) {
    return { status: "stale", attemptId: batch.attemptId, reason: "attempt evidence has expired" };
  }
  const result = appendReviewFixActivityBatch({
    attemptId: batch.attemptId,
    producerId: batch.producerId,
    events: batch.events,
    finalSequence: batch.finalSequence,
  });
  if (result.tombstoned) {
    return { status: "stale", attemptId: batch.attemptId, reason: "attempt evidence has expired" };
  }
  if (result.conflicts.length > 0) {
    console.error(
      `[runner-activity] conflicting activity payload attempt=${batch.attemptId} producer=${batch.producerId} sequences=${result.conflicts.join(",")}`,
    );
    return {
      status: "conflict",
      attemptId: batch.attemptId,
      reason: `conflicting payload at sequence(s) ${result.conflicts.join(",")}`,
    };
  }
  if (result.stored === 0 && result.duplicates > 0) {
    return { status: "duplicate", attemptId: batch.attemptId };
  }
  return { status: "accepted", attemptId: batch.attemptId };
}

/** HTTP boundary shared by the production route and route-level tests. */
export function handleReviewPublicationRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: {
    secret: string | null | undefined;
    ingress: Parameters<typeof handleRunnerReviewPublication>[0]["ingress"];
    restateReady: () => boolean;
  },
): void {
  (async () => {
    if (!deps.secret) {
      res.writeHead(501, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Runner callback not configured" }));
      return;
    }
    const body = await readBodyLimited(req, MAX_PUBLICATION_BYTES + 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Review publication too large" }));
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON" }));
      return;
    }
    const result = await handleRunnerReviewPublication({
      authorization: req.headers.authorization, secret: deps.secret,
      body: parsed, ingress: deps.ingress, restateReady: deps.restateReady,
    });
    res.writeHead(result.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result.body));
  })().catch((err) => {
    console.error("[runner-review-publication] Unhandled error:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Internal server error" }));
    }
  });
}

export function startServer(
  config: AppConfig,
  registry: ProviderRegistry,
  memoryProvider: MemoryProvider | null,
  memoryProviderDiagnostic: string | null,
): http.Server {
  const runRepo = kgRefreshRunRepo(config.kgSourceRepo);
  const kgRefreshAdminDeps = runRepo ? makeKgRefreshAdminDeps(runRepo, kgRefreshIngressClient) : undefined;
  const reviewFixAttempts = createReviewFixAdminFacade(reviewFixAttemptStore, new GithubReviewFixWorker({
    credentials: createGithubAppCredentialResolver(config.githubAppId, config.githubAppPrivateKey),
    scopeStore: reviewFixAttemptStoreScopeStore(reviewFixAttemptStore),
  }), reviewFixIngressClient);
  setReviewFixAttemptsFacade(reviewFixAttempts);
  setSetupCheckRecheckSender((request) => setupChecksClient.recheck(request));
  const kgRefresh: KgRefreshHandle = makeKgRefresh({
    githubAppId: config.githubAppId,
    githubAppPrivateKey: config.githubAppPrivateKey,
    kgSourceRepo: runRepo,
    dryRunOutcomes: kgRefreshIngressClient,
  });
  migrateLegacyDryRunOutcomes();
  // One source for the HTTP webhook route and the control-plane `deliver_github_webhook` tool:
  // a forwarded event and a direct webhook must reach `dispatchGitHubEvent` with the same values.
  const githubWebhookDeps = (): GitHubEventDependencies => ({
    appId: config.githubAppId,
    privateKey: config.githubAppPrivateKey,
    selfDeploy: config.selfDeployTarget ?? undefined,
    kgPrCheck: getBootKgRefreshSource()?.mode === "base" ? undefined : {
      kgSourceRepo: config.kgSourceRepo,
      kgBaseRepo: getOrchestratorSettings().kgBaseRepo,
      githubAppId: config.githubAppId,
      githubAppPrivateKey: config.githubAppPrivateKey,
      enqueueDryRun: makeKgDryRunEnqueue(config.kgSourceRepo, kgRefreshIngressClient, restateCanServe),
      forgetKgPr: (repo, prNumber) => kgRefresh.forgetPr(repo, prNumber),
    },
    onReviewFixPrClosed: async (repository, prNumber) => {
      await queueReviewFixCancellationForClosedPr(repository, prNumber, reviewFixIngressClient);
    },
    reviewFixIngress: reviewFixIngressClient,
    claudeReviewStart: { send: claudeReviewClient.send },
  });
  setGithubWebhookToolDeps(githubWebhookDeps);
  const modelAuthRoutes = createModelAuthRoutes({
    runtime: getModelAuthRuntime(config),
    onFly: config.flyOrchestratorApp !== null,
    requestPlanRefresh: (id) => requestChatGptPlanRefresh(id),
  });

  const handleRequest: http.RequestListener = (req, res) => {
    const url = req.url || "/";
    const pathname = url.split("?")[0];

    // Health check
    if (url === "/" && req.method === "GET") {
      return buildHealthBody({
        sourceCommit: () => process.env.AI_IMPLEMENT_SOURCE_COMMIT || null,
        pollStats: getPollStats,
        kgDegraded: isKgDegraded,
        disk: readDiskSpace,
        sidecarHealthFields,
        restateStatus: getRestateStatus,
        deployHealth,
        setupChecks: () => setupChecksHealthField(getCachedSetupCheckRun(), productionSetupCheckContext()),
      }).then((body) => {
        const json = JSON.stringify(body);
        res.writeHead(body.status === "unavailable" ? 503 : 200, { "Content-Type": "application/json" });
        res.end(json);
      });
    }

    // Model-auth routes — every method is routed so the handler answers 405; before the general runner routes.
    if (modelAuthRoutes.matches(pathname)) {
      void modelAuthRoutes.handle(req, res).catch((err) => {
        console.error("[model-auth] Unhandled error:", err instanceof Error ? err.name : "unknown");
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ error: "Internal error" }));
        } else {
          res.end();
        }
      });
      return;
    }

    // Token vending — no admin auth (used by session machines)
    if (url === "/api/token" && req.method === "POST") {
      handleTokenRequest(req, res, config.githubAppId, config.githubAppPrivateKey);
      return;
    }

    // Dependency token vending — runner progress token authenticated, scoped contents:read mint
    if (url === "/api/runner/dependency-token" && req.method === "POST") {
      (async () => {
        if (!config.runnerTokenSecret) {
          res.writeHead(501, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Runner callback not configured" }));
          return;
        }
        const result = await handleDependencyTokenRequest({
          authorization: req.headers.authorization,
          secret: config.runnerTokenSecret,
          githubAppId: config.githubAppId,
          githubAppPrivateKey: config.githubAppPrivateKey,
          resolveMapping: (key) => getMappings()[key],
        });
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
      })().catch((err) => {
        console.error("[dependency-token] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // Publication token vending — dedicated, single-use runner credential;
    // returns a fresh token scoped to the exact repository signed at dispatch.
    if ((url === "/api/runner/publication-token" || url === "/api/runner/publication-authority") && req.method === "POST") {
      (async () => {
        if (!config.runnerTokenSecret) {
          res.writeHead(501, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Runner callback not configured" }));
          return;
        }
        const request = {
          authorization: req.headers.authorization,
          secret: config.runnerTokenSecret,
          githubAppId: config.githubAppId,
          githubAppPrivateKey: config.githubAppPrivateKey,
          repository: typeof req.headers["x-run-repository"] === "string"
            ? req.headers["x-run-repository"] : undefined,
          githubRunId: typeof req.headers["x-github-run-id"] === "string"
            ? Number(req.headers["x-github-run-id"]) : NaN,
          githubRunAttempt: typeof req.headers["x-github-run-attempt"] === "string"
            ? Number(req.headers["x-github-run-attempt"]) : NaN,
        };
        const result = url === "/api/runner/publication-authority"
          ? handlePublicationAuthorityCheck(request)
          : await handlePublicationTokenRequest(request);
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
      })().catch((err) => {
        console.error("[publication-token] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // Reference token vending — progress token authenticated, per-owner contents:read mints for declared referenceRepos
    if (url === "/api/runner/reference-token" && req.method === "POST") {
      (async () => {
        if (!config.runnerTokenSecret) {
          res.writeHead(501, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Runner callback not configured" }));
          return;
        }
        const result = await handleReferenceTokenRequest({
          authorization: req.headers.authorization,
          secret: config.runnerTokenSecret,
          githubAppId: config.githubAppId,
          githubAppPrivateKey: config.githubAppPrivateKey,
          resolveMapping: (key) => getMappings()[key],
        });
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
      })().catch((err) => {
        console.error("[reference-token] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // KG tracker data proxy — progress token authenticated, kg-refresh phase only
    if (url === "/api/runner/kg-tracker-data" && req.method === "POST") {
      (async () => {
        if (!config.runnerTokenSecret) {
          res.writeHead(501, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Runner callback not configured" }));
          return;
        }
        let cursor: string | null = null;
        let teamKey = "";
        try {
          const chunks: Buffer[] = [];
          await new Promise<void>((resolve, reject) => {
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", resolve);
            req.on("error", reject);
          });
          const raw = Buffer.concat(chunks).toString();
          if (raw.trim()) {
            const parsed = JSON.parse(raw) as { cursor?: unknown; teamKey?: unknown };
            if (typeof parsed.cursor === "string") cursor = parsed.cursor;
            if (typeof parsed.teamKey === "string") teamKey = parsed.teamKey;
          }
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        const result = await handleKgTrackerDataRequest({
          authorization: req.headers.authorization,
          secret: config.runnerTokenSecret,
          cursor,
          teamKey,
          getMappings,
          trackerExport: trackerExportClient,
        });
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
      })().catch((err) => {
        console.error("[kg-tracker-data] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    if (url.startsWith("/api/runner/kg-package/") && req.method === "POST") {
      void handleKgPackageUpload(req, res, {
        secret: config.runnerTokenSecret ?? "",
        baseMode: getBootKgRefreshSource()?.mode === "base",
        dataRoot: KG_PACKAGE_DATA_ROOT,
      }).catch(err => {
        console.error("[kg-package] Unhandled error", err);
        if (!res.headersSent) { res.writeHead(500); res.end(); }
      });
      return;
    }

    // KG scope proxy — progress token authenticated, kg-refresh phase only. Returns the
    // orchestrator's full mapping set so kg-scope-reconcile can reconcile sources.yml.
    if (url === "/api/runner/kg-scope" && req.method === "POST") {
      (async () => {
        if (!config.runnerTokenSecret) {
          res.writeHead(501, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Runner callback not configured" }));
          return;
        }
        const result = await handleKgScopeRequest({
          authorization: req.headers.authorization,
          secret: config.runnerTokenSecret,
          getMappings,
        });
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
      })().catch((err) => {
        console.error("[kg-scope] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // Status events from session machines — no admin auth, nonce-validated
    if (url === "/api/status" && req.method === "POST") {
      handleStatusUpdate(req, res, registry, getMappings, config.flySessionsApp ?? undefined).catch((err) => {
        console.error("[session-api] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // Step progress reports from pipeline runners — no admin auth, nonce-validated
    if (url === "/api/step-report" && req.method === "POST") {
      handleStepReport(req, res).catch((err) => {
        console.error("[session-api] Unhandled error in step-report:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // GitHub webhook — no admin auth, but requires valid HMAC signature
    if (url === "/api/github/webhook" && req.method === "POST") {
      if (!config.githubWebhookSecret) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Webhook endpoint not configured: GITHUB_WEBHOOK_SECRET is not set" }));
        return;
      }
      const deps = githubWebhookDeps();
      handleGitHubWebhook(req, res, config.githubWebhookSecret, deps.appId, deps.privateKey, deps.selfDeploy, deps.kgPrCheck, deps.onReviewFixPrClosed, deps.reviewFixIngress, deps.claudeReviewStart).catch((err) => {
        console.error("[webhook] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // Pilot cycle evidence uses a reusable, attempt-scoped progress bearer and commits
    // independently of the result callback, including runs with no output commit.
    if (url === "/runner/cycle-summary" && req.method === "POST") {
      (async () => {
        if (!config.runnerTokenSecret) {
          res.writeHead(501, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Runner callback not configured" }));
          return;
        }
        const body = await readBodyLimited(req, CYCLE_SUMMARY_MAX_BYTES + 1024);
        if (body === null) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Cycle summary too large" }));
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        const result = handleRunnerCycleSummary({ authorization: req.headers.authorization, body: parsed, secret: config.runnerTokenSecret });
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
      })().catch((err) => {
        console.error("[runner-cycle-summary] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // Runner result callback — HMAC bearer token authenticated
    if (url === "/runner/result" && req.method === "POST") {
      (async () => {
        if (!config.runnerTokenSecret) {
          res.writeHead(501, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Runner callback not configured" }));
          return;
        }
        let body: string;
        try {
          body = await readBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Failed to read body" }));
          return;
        }
        let parsed: RunnerResultBody;
        try {
          parsed = JSON.parse(body) as RunnerResultBody;
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        const result = await handleRunnerResult({
          authorization: req.headers.authorization,
          body: parsed,
          secret: config.runnerTokenSecret,
          resolveProvider: async (mappingTeamKey) => {
            const mapping = getMappings()[mappingTeamKey];
            if (!mapping) return null;
            return await registry.forMapping(mapping);
          },
          watchdogConfig: {
            githubAppId: config.githubAppId,
            githubAppPrivateKey: config.githubAppPrivateKey,
            notifyType: config.notifyType,
            notifyWebhookUrl: config.notifyWebhookUrl,
          },
          checkPlanningAdmissionTermination: createPlanningAdmissionTerminationHook({
            ingress: createPlanningRunIngressClient(),
          }),
          checkImplementationAdmissionTermination: createImplementationAdmissionTerminationHook({
            ingress: createImplementationRunIngressClient(),
            // The Legacy monitors own a reservation no workflow holds; the callback never releases it.
            legacy: async () => {},
          }),
          submitLateExternalReview: lateExternalReviewSubmitHook,
          onReviewFixResult,
          kgRefreshClient: kgRefreshIngressClient,
          kgSourceRepo: runRepo,
        });
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
      })().catch((err) => {
        console.error("[runner-callback] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // Runner planning-context fetch — reusable progress token authenticated.
    // Lets the runner pull planning context provider-agnostically instead of
    // calling the ticketing system directly with an API key.
    if (url === "/runner/planning-context" && req.method === "GET") {
      (async () => {
        if (!config.runnerTokenSecret) {
          res.writeHead(501, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Runner callback not configured" }));
          return;
        }
        const result = await handleRunnerPlanningContext({
          authorization: req.headers.authorization,
          secret: config.runnerTokenSecret,
          resolveProvider: async (mappingTeamKey) => {
            const mapping = getMappings()[mappingTeamKey];
            if (!mapping) return null;
            return await registry.forMapping(mapping);
          },
        });
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
      })().catch((err) => {
        console.error("[runner-planning-context] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // Publish a post-push review through the durable publication object.
    if (url === "/runner/review-publication" && req.method === "POST") {
      handleReviewPublicationRequest(req, res, { secret: config.runnerTokenSecret, ingress: reviewPublicationIngress, restateReady: restateCanServe });
      return;
    }

    // Runner progress callback — scoped bearer token authenticated
    if (url === "/runner/progress" && req.method === "POST") {
      (async () => {
        if (!config.runnerTokenSecret) {
          res.writeHead(501, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Runner callback not configured" }));
          return;
        }
        let body: string;
        try {
          body = await readBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Failed to read body" }));
          return;
        }
        let parsed: RunnerProgressBody;
        try {
          parsed = JSON.parse(body) as RunnerProgressBody;
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        const result = await handleRunnerProgress({
          authorization: req.headers.authorization,
          body: parsed,
          secret: config.runnerTokenSecret,
          kgRefreshClient: kgRefreshIngressClient,
          kgSourceRepo: runRepo,
        });
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
      })().catch((err) => {
        console.error("[runner-progress] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // Runner activity callback (AII-769/AII-803) — reusable "progress" bearer
    // bound to a live prepared review-fix attempt, same credential family as
    // /runner/cycle-summary above. Bounded read: a batch may carry many
    // redacted events, each already capped by the contract validator, but the
    // raw body is still read under a defensive ceiling before it is parsed.
    if (url === "/runner/activity" && req.method === "POST") {
      (async () => {
        if (!config.runnerTokenSecret) {
          res.writeHead(501, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Runner callback not configured" }));
          return;
        }
        const body = await readBodyLimited(req, 2 * 1024 * 1024);
        if (body === null) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Activity batch too large" }));
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        const result = await handleRunnerActivity({
          authorization: req.headers.authorization,
          secret: config.runnerTokenSecret,
          body: parsed,
          onReviewFixActivity,
        });
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
      })().catch((err) => {
        console.error("[runner-activity] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // MCP well-known metadata and OAuth routes (public — no auth required): dynamic client
    // registration, authorization, OIDC callback, token exchange.
    if (routeMcpOAuth(req, res, pathname, config.oauthRedirectBaseUrl)) return;

    // MCP endpoint — OAuth bearer token authenticated. The six write tools used to be wired
    // in here as bound closures over this request's config/registry; AII-713 moved them onto
    // the orchestratorTools Restate service (src/restate/tools.ts), which re-derives its own
    // AdminConfig/ProviderRegistry the same way the read handlers already did (AII-711) — see
    // that file's mcpAdminConfig() and providerRegistry.
    if (pathname === "/mcp") {
      handleMcpRequest(
        req,
        res,
        memoryProvider,
        config.oauthRedirectBaseUrl,
        memoryProviderDiagnostic,
      ).catch((err) => {
        console.error("[mcp] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // OAuth / SSO — its own auth model (public providers endpoint + the OAuth flow);
    // mounted before the admin 503-gate so it works when ADMIN_ACCESS_CODE is unset.
    if (url.startsWith("/api/auth/")) {
      // `secure` reflects the real scheme from Fly's proxy-set x-forwarded-proto.
      // The app is only reachable through that proxy, so the header is trusted; don't copy this to a directly-exposed server.
      const secure = String(req.headers["x-forwarded-proto"] ?? "").includes("https");

      if (pathname === "/api/auth/providers" && req.method === "GET") {
        handleOAuthProviders(res, config.adminAccessCode !== null);
        return;
      }
      if (pathname === "/api/auth/logout" && req.method === "POST") {
        handleOAuthLogout(req, res, secure);
        return;
      }
      const m = pathname.match(/^\/api\/auth\/([^/]+)\/(start|callback)$/);
      if (m && req.method === "GET") {
        const [, providerId, action] = m;
        if (!config.oauthRedirectBaseUrl) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "OAuth is not configured (OAUTH_REDIRECT_BASE_URL is unset)." }));
          return;
        }
        const oauthResult = action === "start"
          ? handleOAuthStart(req, res, providerId, config.oauthRedirectBaseUrl)
          : handleOAuthCallback(req, res, providerId, config.oauthRedirectBaseUrl, secure);
        oauthResult.catch((err) => {
          console.error("[oauth] Unhandled error:", err);
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Internal server error" }));
          }
        });
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    // ChatGPT plan pairing upload (AII-1501): authenticated by the single-use bearer code alone, so it sits before the admin gate.
    if (pathname === "/api/chatgpt-pairing/upload" && req.method === "POST") {
      handlePairingUpload(req, res, {
        env: process.env,
        now: () => Date.now(),
        import: {
          store: () => createModelSessionStore({
            keys: createModelSessionKeyProvider(),
            verifyOwner: () => false,
            authorizeOperator: (operator) => operator === PAIRING_OPERATOR,
            db: () => getDb(),
          }),
          hostId: () => orchestratorHostId(),
          planSequence: (id) => latestPlanSequence(id),
          getProfile: getAccountProfile,
          requestRefresh: (id) => requestChatGptPlanRefresh(id),
          readState: (id) => readChatGptPlanState(id),
          now: () => Date.now(),
          operator: PAIRING_OPERATOR,
        },
      }).catch((err) => {
        console.error("[chatgpt-pairing] Unhandled error:", err instanceof Error ? err.name : "unknown");
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
      return;
    }

    // Restate UI, its admin API paths and ingress (AII-1261, ADR 040): admin role only.
    if (handleRestateUiRequest(req, res, { adminConfigured: Boolean(config.adminAccessCode) || isOAuthConfigured() })) return;

    // Admin routes - match on the path only, so query params can still be read when needed
    if (url.split("?")[0] === "/admin" || url.startsWith("/api/")) {
      if (!config.adminAccessCode && !isOAuthConfigured()) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "Admin UI is disabled. Configure SSO (OAuth providers + the OAUTH_ALLOWED_* allowlist) or set ADMIN_ACCESS_CODE, then redeploy to enable the Admin UI.",
        }));
        return;
      }
      if (handleAdminRequest(req, res, {
        adminAccessCode: config.adminAccessCode,
        flySessionsToken: config.flySessionsToken,
        flySessionsApp: config.flySessionsApp,
        flySessionsRegion: config.flySessionsRegion,
        githubAppId: config.githubAppId,
        githubAppPrivateKey: config.githubAppPrivateKey,
        kgSourceRepo: config.kgSourceRepo,
        pollNow: () => {
          // poll() claims beginCycle synchronously before its first await.
          const before = getPollStats().pollCount;
          void poll(config, registry).catch((err) => console.error("[poll] Immediate poll failed:", err));
          return { started: getPollStats().pollCount > before };
        },
        notifyWebhookUrl: config.notifyWebhookUrl,
      }, registry, { selfDeploy: canSelfDeploy(config) ? selfDeployClient : undefined, selfDeployTarget: config.selfDeployTarget, kgRefresh: kgRefreshAdminDeps, callTool, toolOperation, trackerExport: trackerExportClient, readChatGptPlanState, clearAccessBindings: clearAccessBindingsViaObject, bindKey, clearKeyBinding, readSetupChecks: () => setupChecksClient.read(), startSetupChecks: () => setupChecksClient.start(), setupCheckProgress: getSetupCheckProgress,
        runCandidateChecks: (key, mapping) => runProjectSetupChecks(productionSetupCheckContext({ key, mapping }), key, BEFORE_FIRST_SYNC),
        runProjectSetupChecks: (project) => setupChecksClient.runProject(project),
        retention: {
          getRestateDays: getRestateRetentionDays,
          setRestateDays: setRestateRetentionDays,
          getVolumeDays: getVolumeSnapshotRetentionDays,
          setVolumeDays: setVolumeSnapshotRetentionDays,
          applyVolume: async (days) => {
            if (!config.flyDeployToken || !process.env.FLY_APP_NAME) {
              return { applied: [], skipped: !config.flyDeployToken ? "FLY_DEPLOY_TOKEN is not set" : "FLY_APP_NAME is not set" };
            }
            return applyVolumeSnapshotRetention(config.flyDeployToken, process.env.FLY_APP_NAME, days);
          },
          default: RESTATE_RETENTION_DAYS_DEFAULT,
          min: RESTATE_RETENTION_DAYS_MIN,
          max: RESTATE_RETENTION_DAYS_MAX,
        },
        reviewFixAttempts,
        agentConfig: createAgentConfigAdminDeps(config) })) return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  };
  const server = http.createServer(withRequestErrorBoundary(handleRequest));

  server.listen(config.healthPort, () => {
    console.log(`[server] Listening on port ${config.healthPort}`);
    if (config.adminAccessCode) {
      console.log(`[server] Admin UI available at /admin`);
    }
  });

  return server;
}

/** Maps the fine-grained registration outcome (src/restate/endpoint.ts) onto the shared, coarser status contract (src/restate/status.ts, AII-773). */
function restateRegistrationStatusFor(outcome: RestateRegisterOutcome): RestateRegistrationStatus {
  switch (outcome) {
    case "registered-no-force":
    case "registered-drained-force":
      return { state: "registered" };
    case "declined-conflict":
      return { state: "declined-conflict" };
    case "unreachable":
      return { state: "unreachable" };
  }
}

/** For testing: override the SDK endpoint start/register calls. */
export interface RestateEndpointWireDeps {
  startRestateEndpoint: () => Promise<unknown>;
  registerRestateEndpoint: () => Promise<RestateRegisterResult>;
  /** Runs once the endpoint registers, before boot settles as serving. A throw settles boot as `hook-failed`. */
  onRegistered?: () => Promise<void>;
  /**
   * Fills the Fly sessions cache from `RunnerBackend/fly-machines`. Runs once the sidecar
   * serves, before registration, and again on each conflict retry until `cacheLoaded()`
   * says the cache is filled. Never throws; the production refresher keeps its last value.
   */
  refreshCache?: () => Promise<void>;
  /** Whether the Fly sessions cache has loaded at least once. */
  cacheLoaded?: () => boolean;
  /** Retry timer seam; production uses the global interval functions. */
  setInterval?: (callback: () => void | Promise<void>, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
}

/** Recover legacy/crashed deploys only after this boot has successfully registered with Restate. */
export async function releaseUnownedDeployHoldAtBoot(
  client: Pick<SelfDeployClient, "releaseUnownedHold"> = selfDeployClient,
): Promise<void> {
  if (!isDeployHeld()) return;
  try {
    const { released } = await client.releaseUnownedHold();
    if (released) console.log("[self-deploy] released an unowned deploy hold at boot");
  } catch (err) {
    console.error("[self-deploy] keeping deploy hold at boot: hold ownership could not be checked:", err);
  }
}

/** Production registration hook; only successful registration may recover the hold. */
export async function onRestateRegistered(deps: {
  releaseHold?: () => Promise<void>;
  armPrices?: () => Promise<void>;
  sweep: () => void;
  scrub: () => Promise<void>;
  seed: () => Promise<void>;
  refresh: () => Promise<void>;
}): Promise<void> {
  await (deps.releaseHold ?? releaseUnownedDeployHoldAtBoot)();
  await (deps.armPrices ?? armModelPricesSchedule)();
  deps.sweep();
  await deps.scrub();
  await deps.seed();
  await deps.refresh();
}

/** How often a declined registration retries (AII-721) — the old deployment's non-completed invocations are expected to drain on their own; this just keeps checking back. */
/** Adapt transient apply diagnostics to the notice without changing the durable record. */
export function createSelfDeployOutcomeHandler(config: Parameters<typeof onSelfDeployOutcome>[0]) {
  return (record: import("./restate/self-deploy.js").SelfDeployRecord, detail?: string) =>
    onSelfDeployOutcome(config, detail ? { ...record, reason: `${record.reason}: ${detail}` } : record);
}

const RESTATE_REGISTRATION_RETRY_MS = 60_000;

/**
 * Starts the Restate SDK endpoint and registers it with the sidecar's admin API. Called
 * from a `RestateSidecar.whenReady()` continuation (main(), below) rather than a single
 * boot-time check, so a sidecar that only becomes ready after an initial readiness timeout
 * (AII-724's late readiness) still gets wired up — `whenReady()` resolves true both for an
 * immediate boot-time ready and for one recovered later in the background.
 *
 * `attempt()` is idempotent — it registers at most once per gate — and refuses once
 * `isShuttingDown()` answers true: a late readiness signal must not start an endpoint, or
 * register it, after shutdown has begun. The two checks share one closure so a late
 * callback and the shutdown handler race over the same latch rather than two.
 *
 * A `declined-conflict` outcome (from either the initial attempt or a retry) arms a single
 * unref'd `setInterval` that re-runs `registerRestateEndpoint()` every
 * RESTATE_REGISTRATION_RETRY_MS — the endpoint itself is already up, so a retry only needs
 * to re-register, not restart it. The timer clears itself once an attempt stops being
 * `declined-conflict` (success or a distinct failure), and `stopRetrying()` clears it
 * unconditionally — main()'s shutdown closure calls that so a shutdown doesn't leave a
 * pending retry, and `.unref()` means an armed timer never keeps the process alive on its
 * own either way.
 *
 * The Fly sessions cache loads as soon as the endpoint is up and before the first
 * registration attempt. That early read calls `readFlyMachinesViaAdminQuery`, which reads
 * the stored `RunnerBackend/fly-machines` state without starting an invocation, so it can
 * work while registration is `declined-conflict`. "reads RunnerBackend state through the
 * admin query while registration is declined-conflict" in
 * src/__tests__/restate/endpoint.restate.test.ts proves it against the pinned 1.7.10
 * runtime, holding a workflow on a durable promise that stays non-completed across the
 * read and asserting the `RunnerBackend` invocation count is unchanged. So an invocation
 * resumed after a restart can classify its machine instead of reading an empty cache until
 * its deadline. A conflict tick repeats the refresh before retrying registration, only
 * until the cache loads; dispatch and the poll loop still wait for registration and its
 * hook.
 */
export function createRestateRegistrationGate(
  isShuttingDown: () => boolean,
  deps: RestateEndpointWireDeps = { startRestateEndpoint, registerRestateEndpoint },
) {
  let settle!: (result: RestateGateResult) => void;
  const settled = new Promise<RestateGateResult>(resolve => { settle = resolve; });
  let attempted = false;
  let retryTimer: ReturnType<typeof setInterval> | null = null;
  let cacheRefreshPending: Promise<void> | null = null;
  let earlyCacheLogged = false;
  const setIntervalImpl = deps.setInterval ?? setInterval;
  const clearIntervalImpl = deps.clearInterval ?? clearInterval;

  function refreshCacheBeforeRegistration(reason: string): Promise<void> {
    if (deps.cacheLoaded?.() === true) {
      if (!earlyCacheLogged) {
        earlyCacheLogged = true;
        console.log("[main] Fly sessions cache loaded before registration");
      }
      return Promise.resolve();
    }
    if (cacheRefreshPending !== null) return cacheRefreshPending;
    cacheRefreshPending = (async () => {
      try {
        await deps.refreshCache?.();
        if (deps.cacheLoaded?.() === true && !earlyCacheLogged) {
          earlyCacheLogged = true;
          console.log("[main] Fly sessions cache loaded before registration");
        }
      } catch (err) {
        // refreshRunnerBackendCache never throws, but an injected implementation might.
        // A failed read must not stop registration retries.
        console.warn(`[main] Fly sessions cache refresh before registration failed (${reason}): ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        cacheRefreshPending = null;
      }
    })();
    return cacheRefreshPending;
  }

  function clearRetry(): void {
    if (retryTimer !== null) {
      clearIntervalImpl(retryTimer);
      retryTimer = null;
    }
  }

  async function attemptRegistration(label: string): Promise<void> {
    let hookStarted = false;
    try {
      const result = await deps.registerRestateEndpoint();
      if (isShuttingDown()) return;
      setRestateStatus({ registration: restateRegistrationStatusFor(result.outcome) });
      console.log(`[restate] ${label}: ${result.outcome}${result.detail ? ` (${result.detail})` : ""}`);
      if (result.outcome === "declined-conflict") {
        if (retryTimer === null && !isShuttingDown()) {
          retryTimer = setIntervalImpl(async () => {
            await refreshCacheBeforeRegistration("registration retry");
            if (isShuttingDown()) return;
            await attemptRegistration("registration retry");
          }, RESTATE_REGISTRATION_RETRY_MS);
          retryTimer.unref();
        }
      } else {
        clearRetry();
        if (result.outcome === "unreachable") {
          settle("unreachable");
        } else {
          hookStarted = true;
          await deps.onRegistered?.();
          settle("serving");
        }
      }
    } catch (err) {
      if (isShuttingDown()) return;
      setRestateStatus({ registration: { state: "unreachable" } });
      clearRetry();
      settle(hookStarted ? "hook-failed" : "unreachable");
      console.error(`[restate] ${label} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    whenSettled: () => settled,
    async attempt(): Promise<void> {
      if (attempted || isShuttingDown()) return;
      attempted = true;
      try {
        await deps.startRestateEndpoint();
        // Shutdown may begin while the endpoint is opening. Never start a registration
        // after that await if the process is already draining.
        if (isShuttingDown()) return;
        await refreshCacheBeforeRegistration("before registration");
        if (isShuttingDown()) return;
        await attemptRegistration("boot registration");
      } catch (err) {
        if (isShuttingDown()) return;
        setRestateStatus({ registration: { state: "unreachable" } });
        settle("unreachable");
        console.error(`[restate] SDK endpoint failed to start: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    /** Clears any armed retry timer. Called from main()'s shutdown closure. */
    stopRetrying(): void {
      clearRetry();
    },
  };
}

export const RESTATE_BOOT_DEADLINE_MS = 5 * 60_000;
export type RestateGateResult = "serving" | "unreachable" | "hook-failed";

/**
 * Wait for the registration hook as well as readiness; conflicts may drain beyond the deadline.
 *
 * While registration is `declined-conflict` the limit restarts from now on every check, so the
 * wait itself never expires during a drain. The restart also carries the deadline past the
 * moment registration succeeds: the gate marks `registered` before awaiting its start work
 * (sweep, scrub, seed, refresh), so without the restart the first check after a decline longer
 * than the limit would find the deadline from process start already passed and exit 1
 * (AII-2471). The start work then gets the whole limit again from the last declined check.
 */
export async function waitForRestateServing(deps: {
  status: () => RestateStatus;
  gate: { whenSettled(): Promise<RestateGateResult> };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  deadlineMs?: number;
  isShuttingDown?: () => boolean;
}): Promise<RestateGateResult | "deadline" | "missing-binary" | "exited" | "shutdown"> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const limitMs = deps.deadlineMs ?? RESTATE_BOOT_DEADLINE_MS;
  let deadline = now() + limitMs;
  let settled: RestateGateResult | undefined;
  void deps.gate.whenSettled().then(result => { settled = result; });
  for (;;) {
    if (deps.isShuttingDown?.()) return "shutdown";
    const status = deps.status();
    if (status.sidecar.state === "missing-binary" || status.sidecar.state === "exited") return status.sidecar.state;
    if (settled === "hook-failed" || settled === "unreachable") return settled;
    if (status.sidecar.state === "ready" && settled === "serving") return "serving";
    if (status.registration.state === "declined-conflict") {
      deadline = now() + limitMs;
    } else if (now() >= deadline) {
      return "deadline";
    }
    await sleep(50);
  }
}

/** For testing: stops both sidecars concurrently rather than one after the other, so neither's stopTimeoutMs adds to the other's inside the shutdown budget. */
export async function stopSidecarsConcurrently(
  sidecar: { stop(): Promise<void> },
  restateSidecar: { stop(): Promise<void> },
): Promise<void> {
  await Promise.all([sidecar.stop(), restateSidecar.stop()]);
}

/** Shared shutdown path for signals and fatal Restate boot outcomes. */
export function createMainShutdown(deps: {
  isShuttingDown: () => boolean;
  markShuttingDown: () => void;
  stopPolling: () => void;
  stopRetrying: () => void;
  recordShutdown: () => void;
  postShutdownNotice: () => Promise<void>;
  stopSidecars: () => Promise<void>;
  closeServer: (done: () => void) => void;
  closeDb: () => void;
  exit: (code: number) => void;
}) {
  const SHUTDOWN_BUDGET_MS = 10_000;
  return async (reason: string, exitCode = 0, notify = exitCode === 0): Promise<void> => {
    if (deps.isShuttingDown()) {
      console.log(`[main] Received ${reason} while already shutting down; ignoring`);
      return;
    }
    deps.markShuttingDown();
    if (exitCode === 0) console.log(`[main] Received ${reason}, shutting down...`);
    deps.stopPolling();
    deps.stopRetrying();

    // Arm before awaiting: a hanging notice, child, or HTTP connection cannot prevent exit.
    const forcedExit = setTimeout(() => {
      console.error(`[main] Forced shutdown after timeout`);
      deps.closeDb();
      deps.exit(1);
    }, SHUTDOWN_BUDGET_MS);
    forcedExit.unref();

    if (notify) {
      deps.recordShutdown();
      await Promise.race([
        deps.postShutdownNotice(),
        new Promise(resolve => setTimeout(resolve, SHUTDOWN_BUDGET_MS * 0.3).unref()),
      ]);
    }
    await deps.stopSidecars();
    deps.closeServer(() => {
      clearTimeout(forcedExit);
      deps.closeDb();
      console.log(`[main] Shutdown complete`);
      deps.exit(exitCode);
    });
  };
}

/** Arm only after boot serves: early exits remain fatal boot outcomes. */
export function createRestateExitHandler() {
  let shutdown: ReturnType<typeof createMainShutdown> | undefined;
  return {
    arm: (handler: ReturnType<typeof createMainShutdown>): void => { shutdown = handler; },
    onUnexpectedExit: ({ code }: { code: number | null; signal: string | null }): void => {
      if (!shutdown) return;
      console.error(`[main] Restate sidecar exited (code=${code ?? "null"}); shutting down`);
      void shutdown("restate-exited", 1, true);
    },
  };
}

/** The one handler: `main` arms it once boot serves, and the poll's disk check calls it when Restate stays stuck. */
export const restateExit = createRestateExitHandler();

/** The production boot sequence, with effects injected for ordering and shutdown tests. */
export async function runMainBoot(deps: {
  registerSignal: (signal: "SIGTERM" | "SIGINT", handler: () => void) => void;
  startServer: () => void;
  wait: () => ReturnType<typeof waitForRestateServing>;
  isShuttingDown: () => boolean;
  shutdown: (reason: string, exitCode?: number) => Promise<void>;
  onServing?: () => void;
  /** Starts the setup checks boot logs while Restate starts. Boot never waits for them. */
  setupChecksBeforeRestate?: () => void;
  /** Starts the setup checks boot stores once Restate serves. Boot never waits for them. */
  setupChecksAfterServing?: () => void;
  logFly: () => void;
  refreshCache: () => Promise<void>;
  reconcile: () => Promise<void>;
  postBootNotice: () => void;
  poll: () => Promise<void>;
  startInterval: () => void;
  now?: () => number;
}): Promise<void> {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    deps.registerSignal(signal, () => { void deps.shutdown(signal); });
  }
  deps.startServer();
  deps.setupChecksBeforeRestate?.();
  const now = deps.now ?? Date.now;
  const started = now();
  const result = await deps.wait();
  if (deps.isShuttingDown() || result === "shutdown") return;
  if (result !== "serving") {
    console.error(`[main] Restate boot failed: ${result}`);
    await deps.shutdown(`Restate ${result}`, 1);
    return;
  }
  deps.onServing?.();
  deps.setupChecksAfterServing?.();
  console.log(`[main] Restate serving after ${now() - started} ms`);
  deps.logFly();
  await deps.refreshCache();
  if (deps.isShuttingDown()) return;
  await deps.reconcile();
  if (deps.isShuttingDown()) return;
  deps.postBootNotice();
  await deps.poll();
  if (deps.isShuttingDown()) return;
  deps.startInterval();
}

// ---------- Main ----------

async function main(): Promise<void> {
  // Fly can send a second signal before the first shutdown finishes. The forced-exit timer
  // armed inside shutdown() below guarantees the process always dies regardless. Hoisted
  // above the Restate sidecar construction so its late-readiness continuation can see the
  // same latch as the shutdown handler — the two can't race past each other (AII-807).
  let shuttingDown = false;

  // Initialize DB tables before loadConfig() so DB-backed settings are readable on first boot
  initMappingsTable();
  initLogTable();
  initDispatchBreakerTable();
  sweepOrphanedGapfillRows(); // AII-279: heal rows wedged before the AII-277 terminal hook existed
  initSettingsTable();
  seedSettingsFromEnv(); // SEED_ONCE_SETTINGS: each seeds once, inert thereafter (ADR 022)
  initAccessEntriesTable();
  initKeyBindingsTable();
  initReconciliationTable();
  initStepLogTable();
  initMcpOAuthTables();
  initAccessAuditTable();
  initAccessPageGrantsTable();
  initAuthEventsTable();
  initReviewFixEvidenceTable();
  try {
    sweepLegacyKgRefreshRows();
  } catch (err) {
    console.error("[kg-refresh] boot sweep failed; continuing boot:", err);
  }

  // The deploy hold is deliberately not cleared here: a boot during a drain would re-open dispatch
  // in the middle of a deploy. After registration we check SelfDeploy ownership (docs/deployment.md).

  // Start sidecar before loadConfig() so KG_SIDECAR_URL and KG_EMBEDDINGS_DEGRADED are
  // in process.env when loadConfig() reads them. Failure is non-fatal (logged, /mcp degraded).
  const sidecar = new KgSidecar();
  await sidecar.start();

  // Restate is required: HTTP routes open below, but dispatch waits for registration and its hook.
  const restateSidecar = new RestateSidecar({ onUnexpectedExit: restateExit.onUnexpectedExit });
  await restateSidecar.start();

  const config = loadConfig();
  const graph = getStardogValues();
  const stored = getOrchestratorSettings();
  const refreshSource = resolveKgRefreshSource(config.kgSourceRepo, {
    kgCodeRepo: stored.kgCodeRepo, kgNamespace: graph.namespace, kgGraphName: graph.graphName,
    kgGraphLabel: stored.kgGraphLabel, kgStardogDb: graph.db,
  });
  setBootKgRefreshSource(refreshSource);
  console.log(refreshSource.mode === "unavailable" ? `[kg-refresh] ${refreshSource.reason}` : `KG source: ${refreshSource.runRepo} (${refreshSource.mode})`);
  if (refreshSource.mode === "unavailable") console.log("[kg] KG refresh unavailable");

  // Resolved once here (rather than inside startServer) so its boot-time liveness probe can
  // run, and complete, before postBootNotice below decides the deploy outcome (AII-648). The
  // same instance is then passed into startServer so /mcp reuses it rather than negotiating a
  // second, independent MCP session.
  const memoryProvider = resolveMemoryProvider(config.kgSidecarUrl, config.memoryProviderId);
  const memoryProviderDiagnostic = providerUnconfiguredReason(config.kgSidecarUrl, config.memoryProviderId);
  // Also reachable from src/restate/tools.ts's kg_* handlers, which — unlike handleMcpRequest
  // below — have no per-request dependency injection; sharing this instance means they
  // negotiate the same MCP session rather than a second, independent one.
  setKgMemoryProvider(memoryProvider);
  if (memoryProvider instanceof SidecarMemoryProvider) {
    const health = await probeWithTimeout(memoryProvider);
    if (health.lastError !== null) {
      console.error(`[kg] sidecar probe FAILED: ${health.lastError}`);
    } else {
      console.error(`[kg] sidecar probe: ok (${REQUIRED_KG_TOOL_COUNT} required tools)`);
    }
  }

  // Phase 2: per-mapping provider resolution. The registry caches one
  // TicketingProvider per provider id (linear, jira) and resolves on demand
  // for each mapping. Snapshot polling iterates unique providers; verb calls
  // (markPlanningStarted, markImplementing, …) resolve at the call site.
  const registry = new ProviderRegistry(providerConfigFromEnv(), () => getMappings());
  // The add_project Restate handler (src/restate/tools.ts) must invalidate this registry, not
  // a private one, when a mapping changes (AII-713).
  setProviderRegistry(registry);
  // release_dispatch_reservation applies the same "did the run end" rule as the stale sweep.
  setAdmissionTerminationCheck((candidate) => confirmAdmissionTerminated(config, candidate));

  // Compose the production adapters after configuration and provider setup. The
  // services are registered even with every mapping on the Legacy default;
  // selecting Restate later only changes ownership of *new* automatic GHA work.
  console.log(`[restate] retention ${getRestateRetentionDays()} days`);
  // Fire-and-forget: the helper never throws, and boot must not wait on Fly.
  void applyVolumeSnapshotRetentionAtBoot(config.flyDeployToken, process.env.FLY_APP_NAME, getVolumeSnapshotRetentionDays);
  const reviewFixServices = createProductionReviewFixServices(config, registry, reviewFixAttemptStore, submitLateExternalReview, getModelAuthRuntime(config),
    (mapping, issueId, subject, repo, prNumber, budget) => parkRestatePrBudget(config, registry, mapping, issueId, subject, repo, prNumber, budget));
  // Register refresh services when boot resolved a customer or base run identity.
  const kgSourceRepo = kgRefreshRunRepo(config.kgSourceRepo);
  const source = getBootKgRefreshSource();
  const kgSlug = kgSourceRepo ? parseKgSourceRepo(kgSourceRepo) : null;
  const kgWorkflowToken = () => getInstallationToken(config.githubAppId, config.githubAppPrivateKey, kgSlug!.owner);
  const kgComposition = kgSourceRepo && kgSlug
    ? createProductionKgRefreshServices({
      source: source?.mode !== "unavailable" ? source : undefined,
      kgSourceRepo,
      config,
      mintToken: getScopedInstallationToken,
      fetchTarball: fetchRepoTarball,
      fetchDefaultBranch: defaultFetchDefaultBranch,
      fetchSnapshotCommitSha: defaultFetchSnapshotCommitSha,
      materialize: defaultMaterialize,
      mcpToolCall: defaultMcpToolCall,
      sidecar,
      postPrCommentFn: postPrComment,
      postOrUpdateStickyCommentFn: postOrUpdateStickyComment,
      setCommitStatusFn: setCommitStatus,
      mergePullRequestFn: mergePullRequest,
      closePullRequestFn: closePullRequest,
      getPullRequestStateFn: getPullRequestState,
      deleteBranchFn: deleteBranch,
      getInstallationToken,
      getScopedInstallationToken,
      resolveRunnerImage: resolveRunnerImageForDispatch,
      postWorkflowDispatch,
      keptMachineFly: () => bindKeptMachineFly(config.flySessionsToken!, config.flySessionsApp!),
      startLocalRunnerContainer,
      updateJobStatus,
      getWorkflowRunStatus: async (runId) => {
        const run = await getWorkflowRunStatus(await kgWorkflowToken(), kgSlug.owner, kgSlug.repo, runId);
        if (!run) throw new Error(`workflow run ${runId} status unavailable`);
        recordGhaRunCompleted(runId, run);
        return { status: run.status, conclusion: run.conclusion };
      },
      findRunByTitle: createKgFindRunByTitle({ owner: kgSlug.owner, repo: kgSlug.repo, getToken: kgWorkflowToken }),
      cancelWorkflowRun: async (runId) => cancelWorkflowRun(await kgWorkflowToken(), kgSlug.owner, kgSlug.repo, runId),
      persistLastRefresh: defaultPersistLastRefresh,
      handleKgRefreshOutcome: (outcome, data) => handleKgRefreshOutcome(config, registry, outcome, data),
      isDeployHeld,
      readStatusRecord: defaultLoadLastRefresh,
      runPreflight: () => runKgRefreshPreflight({
        githubAppId: config.githubAppId,
        githubAppPrivateKey: config.githubAppPrivateKey,
        kgSourceRepo,
        kgBaseMode: source?.mode === "base",
        dependencyTokenScope: findKgMapping(kgSourceRepo)?.[1]?.dependencyTokenScope ?? undefined,
        kgBaseRepo: getOrchestratorSettings().kgBaseRepo,
      }),
    })
    : null;
  setKgRefreshToolDeps(kgComposition?.toolDeps ?? null);
  // set_kg_graph_source (AII-1974): bound even without KG_SOURCE_REPO, because the Stardog
  // image starts its sidecar through the switch.
  setKgGraphSourceToolDeps(createKgGraphSourceToolDeps({ sidecar, memoryProviderId: config.memoryProviderId }));
  kgScheduleBound = kgComposition !== null;
  const kgServices = kgComposition?.services ?? [];
  // set_kg_graph_source holds the KG refresh lock even without a source repo. Register the
  // object for the switch's fixed key when the refresh composition did not already add it.
  const kgSwitchLockServices = kgComposition === null ? [createKgRepo({ workflowName: "KgRefresh" })] : [];
  // The PlanningRun workflow (AII-1020, AII-1054): registered; `dispatchPlanning` submits it for every project on every backend.
  const planningRunServices = createProductionPlanningRunServices({
    config,
    resolveProvider: (mapping) => registry.forMapping(mapping),
    resolveRunnerImage: resolveDispatchRunnerImage,
    fireBreakerTrip,
    preparePlanningLaunch,
    launchPlanningRun,
    launchPlanningSession,
    reportTerminalJob: (job) => reportTerminalJob(config, registry, job, { ownerCall: true }),
    sessionDeps: { dispatchSession, isDefinitiveFlyRejectionError, isDefinitiveLocalDockerLaunchFailure, shouldReleaseAdmissionOnDispatchError },
  }).services;
  // The ImplementationRun workflow (AII-1557): registered; the poll submits first-time implementations for every project; comment gap-fill also submits this workflow.
  const implementationRunServices = createProductionImplementationRunServices({
    submitLateExternalReview: lateExternalReviewSubmitHook,
    config,
    restateIdentityKey: restateSidecar.identityKey,
    resolveProvider: (mapping, recoveryScopeKey) => recoveryScopeKey ? registry.forRecovery(mapping, recoveryScopeKey) : registry.forMapping(mapping),
    resolveRunnerImage: resolveDispatchRunnerImage,
    isGroupingParentDispatch,
    fireBreakerTrip,
    prepareImplementationLaunch,
    launchImplementationRun,
    launchImplementationFlySession,
    launchImplementationLocalSession,
    postDispatch,
    finalizeImplementation,
    remediateStuckJob,
    reportTerminalJob: (job) => reportTerminalJob(config, registry, job, { ownerCall: true }),
  }).services;
  const postPushReviewPublication = createPostPushReviewPublication(createProductionPostPushReviewPublicationDependencies(config));
  const lateExternalReviewServices = createProductionLateExternalReviewServices(config).services;
  const trackerExportServices = createProductionTrackerExportServices().services;
  const selfDeployServices = [selfDeployRecovery, createSelfDeploy({
    config: () => ({
      flyDeployToken: config.flyDeployToken ?? undefined,
      flyOrchestratorApp: config.flyOrchestratorApp ?? undefined,
      selfDeployTarget: config.selfDeployTarget,
      imageApp: process.env.FLY_IMAGE_APP || undefined,
      kgSourceRepo: config.kgSourceRepo,
      flySessionsToken: config.flySessionsToken ?? undefined,
      flySessionsApp: config.flySessionsApp ?? undefined,
    }),
    head: async (target, branch) => {
      const { token } = await mintSourceTokenOrJwt(config.githubAppId, config.githubAppPrivateKey, target.owner, { permissions: { contents: "read" }, repositories: [target.repo] });
      return getRefSha(token, target.owner, target.repo, branch);
    },
    getDeployPolicy,
    imagePublished: (target, commit, context) => githubImagePublished(config.githubAppId, config.githubAppPrivateKey, target, commit, context),
    imageReadable: (image) => anonymousImageReadable(image),
    fly: { listMachines, getMachine, updateMachine },
    flyctl: async (record, args, token, signal) => {
      const [owner, repo] = record.target.repo.split("/");
      await runSelfDeployFlyctl({ owner, repo, commit: record.target.commit, githubAppId: config.githubAppId, githubAppPrivateKey: config.githubAppPrivateKey, args, flyDeployToken: token, signal });
    },
    kgToken: async () => {
      const kg = parseKgSourceRepo(config.kgSourceRepo);
      return (await getScopedInstallationToken(config.githubAppId, config.githubAppPrivateKey, kg.owner, { permissions: { contents: "read" }, repositories: [kg.repo] })).token;
    },
    getInFlightWork,
    drainProbes: createRestateDrainProbes,
    setHold: async (held) => { if (held) setDeployHold(); else clearDeployHold(); },
    sourceCommit: () => process.env.AI_IMPLEMENT_SOURCE_COMMIT || undefined,
    // Only the notification/outcome copy carries diagnostic text; the durable record stays stable.
    onOutcome: createSelfDeployOutcomeHandler(config),
  })];
  const claudeReviewStart = createClaudeReviewStart({ appId: config.githubAppId,
    privateKey: config.githubAppPrivateKey, getInstallationToken,
    getPullRequest: getClaudeReviewPullRequest, postWorkflowDispatch });
  const mergeCapture = createMergeCapture({ appId: config.githubAppId,
    privateKey: config.githubAppPrivateKey, getInstallationToken, getAppSlug, capturePrMerge, markCaptureGone });
  const restateRegistration = createRestateRegistrationGate(() => shuttingDown, {
    startRestateEndpoint: () => startRestateEndpoint([...RESTATE_SERVICES, claudeReviewStart, mergeCapture, claudeReviewRepair, ...reviewFixServices, ...kgServices, ...kgSwitchLockServices, ...planningRunServices, ...implementationRunServices, ...lateExternalReviewServices, postPushReviewPublication, ...trackerExportServices, ...selfDeployServices], restateSidecar.identityKey),
    registerRestateEndpoint,
    refreshCache: () => refreshRunnerBackendCache({ readFlyMachines: readFlyMachinesViaAdminQuery }),
    cacheLoaded: () => getRunnerBackendSource() === "restate",
    onRegistered: async () => {
      // Boot settles as serving only once this hook returns, and the first poll waits for that.
      void hydrateSetupChecks();
      await onRestateRegistered({
        sweep: () => sweepOnRegistered(config),
        scrub: async () => { await scrubOperatorLegacyTokens(); },
        seed: seedRunnerBackends,
        refresh: refreshRunnerBackendCache,
      });
    },
  });
  // A sidecar which becomes ready after its initial timeout still registers the
  // same fully composed service set; the gate starts the endpoint only once.
  void restateSidecar.whenReady().then((ready) => {
    if (ready) void restateRegistration.attempt();
  });

  const teamRepoMap = getMappings();

  const { mode: initialRunnerMode, source: runnerModeSource } = getRunnerMode();
  console.log(`[main] Starting AI-Implement dispatcher`);
  console.log(`[main] Runner mode: ${initialRunnerMode} (source: ${runnerModeSource})`);
  if (initialRunnerMode === "default") {
    const teamRunners = Object.entries(teamRepoMap)
      .map(([key, m]) => `${key}→${m.executionMode}`)
      .join(", ");
    console.log(`[main] Per-team runners: ${teamRunners || "(none configured)"}`);
  }
  console.log(`[main] Poll interval: ${config.pollIntervalMs}ms`);
  if (config.sessionImageStatus === "active") {
    console.warn(
      "[main] SESSION_IMAGE is deprecated; rename it to AI_IMPLEMENT_RUNNER_IMAGE (same value). SESSION_IMAGE still works for now.",
    );
  } else if (config.sessionImageStatus === "shadowed") {
    console.warn(
      "[main] SESSION_IMAGE is set but ignored because AI_IMPLEMENT_RUNNER_IMAGE takes precedence. Remove SESSION_IMAGE.",
    );
  }
  if (config.runnerImageChannelDefault) {
    console.log(
      `[main] Runner image ${config.sessionImage} derived from source branch "testing" (no AI_IMPLEMENT_RUNNER_IMAGE set)`,
    );
  }
  console.log(`[main] Mapped teams: ${Object.keys(teamRepoMap).join(", ")}`);
  console.log(`[main] Notification type: ${config.notifyType}`);
  if (initialRunnerMode === "local") {
    console.log(`[main] Local Docker runner image: ${config.localRunnerImage}`);
  }

  let interval: ReturnType<typeof setInterval> | null = null;

  const shutdown = createMainShutdown({
    isShuttingDown: () => shuttingDown,
    markShuttingDown: () => { shuttingDown = true; },
    stopPolling: () => { if (interval !== null) clearInterval(interval); },
    stopRetrying: () => restateRegistration.stopRetrying(),
    recordShutdown,
    postShutdownNotice: () => postShutdownNotice(config),
    stopSidecars: () => stopSidecarsConcurrently(sidecar, restateSidecar),
    closeServer: done => { server.close(done); },
    closeDb,
    exit: code => { process.exit(code); },
  });

  let server: ReturnType<typeof startServer>;
  const bootSetupChecks = createProductionBootSetupChecks(setupChecksClient);
  await runMainBoot({
    registerSignal: (signal, handler) => { process.on(signal, handler); },
    startServer: () => { server = startServer(config, registry, memoryProvider, memoryProviderDiagnostic); },
    wait: () => waitForRestateServing({
      status: getRestateStatus,
      gate: restateRegistration,
      isShuttingDown: () => shuttingDown,
    }),
    isShuttingDown: () => shuttingDown,
    shutdown,
    onServing: () => restateExit.arm(shutdown),
    setupChecksBeforeRestate: () => { void bootSetupChecks.beforeRestate(); },
    setupChecksAfterServing: () => { void bootSetupChecks.afterServing(); },
    logFly: () => {
      // Check if Fly config is needed
      const hasFlyMappings = Object.values(teamRepoMap).some((m) => m.executionMode === "fly-machines");
      if (hasFlyMappings) {
        if (!config.flySessionsToken || !config.flySessionsApp) {
          console.warn("[main] WARNING: fly-machines mappings exist but FLY_SESSIONS_TOKEN or FLY_SESSIONS_APP is not set");
        } else {
          console.log(`[main] Fly sessions app: ${config.flySessionsApp}`);
          console.log(`[main] Session image: ${config.sessionImage}`);
        }
      }
    },
    refreshCache: refreshRunnerBackendCache,
    reconcile: () => startupReconciliation(config, registry),
    // Notice settings writes happen synchronously before its first await.
    // A hanging webhook must not delay the first poll.
    postBootNotice: () => { void postBootNotice(config, memoryProvider instanceof SidecarMemoryProvider
      ? { probe: remainingMs => probeKgSidecarAfterBoot(memoryProvider, Math.min(BOOT_PROBE_TIMEOUT_MS, remainingMs)) }
      : undefined); },
    poll: () => poll(config, registry),
    startInterval: () => {
      interval = setInterval(() => { void poll(config, registry); }, config.pollIntervalMs);
    },
  });
}

// True only when this file is the process entrypoint (`tsx src/index.ts`, `node dist/index.js`).
// Lets vitest import the module (e.g. to exercise reportJobCompletion directly) without
// booting the server and poll loop — the same convention as run-autonomous.ts and
// refresh-runner-github-credentials.ts, rather than a test-runner env var that would
// silently skip startup on any host that happened to carry it.
// realpath both sides: Node resolves the entry module through symlinks before it becomes
// import.meta.url, so a symlinked dist/ or node_modules/.bin shim must not read as "not main".
function entryModuleHref(): string | null {
  const arg = process.argv[1];
  if (!arg) return null;
  try {
    return pathToFileURL(realpathSync(resolve(arg))).href;
  } catch {
    return pathToFileURL(resolve(arg)).href;
  }
}
const invokedAsMain = entryModuleHref() === import.meta.url;
if (invokedAsMain) {
  main().catch((err) => {
    console.error("[main] Fatal startup error:", err);
    process.exit(1);
  });
} else {
  // Never silent: an orchestrator that exits 0 without booting looks like a restart loop on
  // Fly/ECS. Say why the server and poll loop were not started.
  console.log(`[main] index.ts imported as a module (entry ${entryModuleHref() ?? "unknown"}); server and poll loop not started`);
}
