import { getStepsByJobId, getStepRecord, type StepRecord } from "../step-log.js";
import { readRunCalls } from "./run-journal.js";
import { kgSearchAnswerFromSidecar } from "../kg-search-answer.js";
import { OPENROUTER_COST_TOOL_TIMEOUT_MS } from "../openrouter-cost-limits.js";
import { checkOpenRouterCosts } from "../openrouter-costs.js";
import type { ModelCredentialDeps } from "../model-credentials.js";
import { isDeepStrictEqual } from "node:util";
import { kgRefreshRunRepo, getBootKgRefreshSource, resolveKgRefreshSource, validateKgGraphLabel, pickKgRunProject } from "../kg-refresh-source.js";
import { unpark } from "../dispatch-breaker.js";
import { resolveDefaultRunnerImage } from "../repo-image.js";
import { STAGE_NAMES } from "../agent-config.js";
import { createAgentConfigAdminDeps } from "../model-auth-runtime.js";
import { importEnvironmentCredential } from "../model-account-cli.js";
import { createModelProtectedSecrets } from "../model-protected-secrets.js";
import { applyCreationSettings } from "../creation-settings.js";
import { createSignInLink, SIGN_IN_LINK_CONFIG, type SignInLinkAnswer } from "../sign-in-link.js";
import { modelPrices } from "./model-prices.js";
// The tools service skeleton (AII-710): a tool() wrapper that attaches a zod input
// schema, the fixed ToolResponse output shape, and the "mcp.type"/"mcp.role"/"mcp.operation" metadata
// Restate's admin API surfaces to src/restate/tools-client.ts's discoverTools(). The
// wrapper is the trust boundary — the role assertion runs inside it, before the handler
// body, so a caller that reaches a tool any other way (a raw ingress POST, not just
// tools/call on /mcp) is still checked (docs/mcp-server.md § "Identity: kind, role and
// the caller" — the check no longer depends solely on the /mcp adapter).
//
// get_tenant_health was the first migrated handler (AII-710) — moved verbatim from
// src/mcp.ts's callDiagnosticTool. AII-711 migrates the rest of the read surface,
// including the six kg_* tools (built on kg-provider.ts's non-streaming callKgTool
// rather than the HTTP-response-writing proxyCall), and deletes DIAG_TOOLS/
// callDiagnosticTool from src/mcp.ts entirely — every remaining handler here is a
// verbatim port of a former DIAG_TOOLS case body.
import * as restate from "@restatedev/restate-sdk";
import { serde } from "@restatedev/restate-sdk-zod";
import { z } from "zod";
import { addAccessAddress, setBuilddownAccess, type AccessRole } from "../access-entries.js";
import { listGrantedPages, PAGE_ROUTES, savePageGrants } from "../access-page-grants.js";
import { effectiveAccessCode } from "../admin-session.js";
import { getRunnerMode, resolveExecutionPath, getFlyProcessLevelSecrets, getKgMaterializeDirect, getKgExecutionMode, resolveKgBackend } from "../runner-mode.js";
import { getMappings, mappingRowExists, resolveReviewProcessId, type RepoMapping } from "../config.js";
import { getLatestIssueIdForIdentifier, getInFlightJobs, getRunRecordMergeVerdict, getJobById, getJobByDispatchId, getJobByMachineId, listParkedIssues, parseFailureJson, type Job } from "../log.js";
import {
  classifyFlySecretNames, listAppSecrets, FlyApiError, getMachine, listMachines, fetchMachineLogs, readMachineExit,
  type Machine,
} from "../fly-machines.js";
import { getDb } from "../dedup.js";
import { getAccountProfile, getOrchestratorDefaults, getProjectStageConfig, listAccountProfiles, isProjectConfigured } from "../agent-config-store.js";
import { PAIRING_OPERATOR, readPairingStatus } from "../chatgpt-pairing.js";
import { createModelSessionKeyProvider } from "../model-session-keys.js";
import { createModelSessionStore } from "../model-session-store.js";
import { chatGptPlanAccount } from "./chatgpt-plan-account.js";
import { summarizeSetupChecks } from "../setup-checks/index.js";
import { rowNeedsAttention } from "../setup-checks/recheck.js";
import { breakersForIssue } from "../dispatch-breaker.js";
import { breakerSetupChecks } from "../dispatch-failure.js";
import { listOpenPulls } from "../open-pulls.js";
import { listIssueStatuses } from "../issue-statuses.js";
import { JobAccountingArgsSchema, listJobAccounting, toInvocationWithUsage } from "../job-accounting.js";
import {
  listHeldReservations,
  read as readDispatchAdmission,
  releaseHeldReservation,
  type StaleAdmissionCandidate,
} from "../dispatch-admission.js";
import { isKgDegraded } from "../deploy-notify.js";
import { readDiskSpace } from "../disk-space.js";
import { isKgUnavailable, sidecarHealthFields, getKgMemoryProvider, KG_TOOL_CAPABILITY } from "../kg-provider.js";
import { getStardogValues, type KgGraphSource } from "../kg-graph-source.js";
import { StardogConfigError } from "../stardog-client.js";
import { isRemoteKgStore } from "../kg-sidecar.js";
import { getRestateRetentionDays, getVolumeSnapshotRetentionDays } from "./retention.js";
import { getRestateStatus } from "./status.js";
import { SETUP_CHECKS_KEY, SetupChecks } from "./setup-checks.js";
import { readKgSourceRepo } from "../deploy.js";
import { runKgRefreshPreflight, MIN_FREE_BYTES, type KgRefreshStage, type KgRefreshStatus } from "../kg-refresh.js";
import type { StepStatus } from "../pipeline/types.js";
import { FlyMachineProfile } from "./fly-machine-profile.js";
import { RUN_PROFILE_OBJECTS, isRunProfileBackend, type RunProfileBackend } from "./run-profile.js";
import { ModelSettingsObject, modelSettingsBackendSchema } from "./model-settings.js";
import { ModelAbTestObject, type AbTestShares } from "./model-ab-test.js";
import { MODEL_SETTING_KEYS, checkModelSettings, type StoredModelSettings } from "../model-settings.js";
import type {
  AbTestShareAnswer,
  GetModelSettingsAnswer,
  ChatGptPlanStatusAnswer,
  GetProjectStageSettingsAnswer,
  AddModelAccountAnswer,
  DeleteModelAccountAnswer,
  ModelSetupRefusal,
  SetModelSettingsAnswer,
} from "../model-setup-answers.js";
import type {
  GetKgGraphCountsAnswer,
  GetKgStatusAnswer,
  GetPipelineScheduleAnswer,
} from "../kg-read-answers.js";
import type { AddProjectAnswer, CreateIssueAnswer, IssueDispatchStatusAnswer, ListProjectsAnswer, UpdateProjectSettingsAnswer } from "../project-tool-answers.js";
import { RunnerBackend } from "./runner-backend.js";
import { PipelineSchedule } from "./pipeline-schedule.js";
import type { KgRefreshToolDeps } from "./kg-refresh-production.js";
import { KG_GRAPH_SOURCE_SWITCH_REPO_KEY, type KgRefreshDefinition, type KgRepoDefinition } from "./kg-refresh-types.js";
import { getOrchestratorSettings, setOrchestratorSetting, getFlySessionsConfig, getRunnerBackendSource, getLinearPickupLabel } from "../orchestrator-settings.js";
import { restateRefForJob, getIssueReportCard, getFleetReport, getReviewerScorecard } from "../report-card.js";
import { getDeployPosture, type DeployPosture } from "../deploy-posture.js";
import { isActiveSelfDeploy, type SelfDeployDefinition, type SelfDeployRecord } from "./self-deploy.js";
import {
  createModelAccountAction,
  patchModelAccountAction,
  deleteModelAccountAction,
  putProjectAgentConfigAction,
  setProjectAgentModeAction,
  setProjectExecutionModeAction,
  updateProjectSettingsAction,
  setRunnerModeAction,
  pauseProjectAction,
  setRunLimitAction,
  upsertMappingAction,
  triggerWorkflowSyncAction,
  clearDedupEntryAction,
  type AdminConfig,
  type ReviewFixAttemptsFacade,
  type UpsertMappingBody,
  type UpdateProjectSettingsPatch,
} from "../admin.js";
import { providerConfigFromEnv, ProviderRegistry } from "../providers/index.js";
import { LinearLabelWriteError } from "../providers/linear.js";
import { PickupLabelCaseError } from "../providers/types.js";
import { dispatchGitHubEvent, type GitHubEventDependencies } from "../webhook.js";

const CallerSchema = z.object({
  kind: z.enum(["human", "system", "service"]),
  email: z.string().nullable(),
  // Optional on the wire so a caller journaled before AII-2536 still parses; new callers send both.
  sub: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
  role: z.enum(["user", "admin"]).nullable(),
  grants: z.array(z.enum(["deploy", "projects", "secrets", "webhooks", "access"])).readonly().default([]),
});

const ToolResponse = z.object({
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  content: z.array(z.object({ type: z.string(), text: z.string() })),
  isError: z.boolean().optional(),
});

export type ToolResponse = z.infer<typeof ToolResponse>;

// admin is a strict superset of user (docs/access-model.md § Roles) — same rule as
// mcp.ts's roleAllows, kept local here so this module has no downward dependency on the
// transport layer.
const roleAllows = (have: AccessRole | null, need: AccessRole): boolean =>
  have === "admin" || have === need;

interface ToolOptions<I extends z.ZodType> {
  description: string;
  input: I;
  role: AccessRole;
  /** Alternate authority, accepted only by tools that explicitly request it. */
  grant?: "deploy" | "projects" | "secrets" | "webhooks" | "access";
  /**
   * When true, the grant is the *only* authority: a role (including `admin`) never admits the
   * caller. `deliver_github_webhook` uses this because it forwards an event with no HMAC check,
   * so a signed-in admin must not be able to inject one.
   */
  grantOnly?: boolean;
  /** Declares mutability for wrapper write-audit logging and the published `mcp.operation` metadata. */
  operation: "read" | "write";
  /** Invoker budgets for tools whose single journal step performs a long batch. */
  inactivityTimeout?: number;
  abortTimeout?: number;
  /** Extra `key=value` text appended to this tool's write-audit line, for a write whose audit must name its target. */
  auditDetail?: (input: WireInput<I>, response?: ToolResponse) => string;
}

function wireInputSchema<I extends z.ZodType>(input: I) {
  return z.object({ caller: CallerSchema, args: input });
}

/**
 * The wire shape a tool handler is invoked with — `{ caller, args }` — inferred straight
 * from `wireInputSchema` so it matches what `serde.zod` actually produces. `caller` is
 * structurally the `Caller` interface (src/mcp-identity.ts); it isn't spelled that way
 * because zod's generated type doesn't reduce to a plain object type that unifies with a
 * hand-written interface.
 */
export type WireInput<I extends z.ZodType> = z.infer<ReturnType<typeof wireInputSchema<I>>>;

/** The audit actor for a caller: its email, `control-plane` for a service caller, else `fallback`. */
export function auditActor(caller: { email: string | null; kind: string }, fallback: string): string {
  return caller.email ?? (caller.kind === "service" ? "control-plane" : fallback);
}

/** A caller-supplied audit value is written only when it cannot forge a second line. */
const AUDIT_VALUE = /^[A-Za-z0-9._:/-]{1,200}$/;
const auditValue = (value: string): string => (AUDIT_VALUE.test(value) ? value : "invalid");

/**
 * A caller identity field for a write-audit line. Unlike `auditValue`, which drops anything
 * outside a narrow set (a BuildDown subject such as `bd|1` would read as `invalid`), this
 * percent-encodes the value: no whitespace or control character can split the line or forge a
 * second one, and the subject stays recoverable. Capped so a hostile value cannot bloat the log.
 */
const auditIdentity = (value: string): string => encodeURIComponent(value).slice(0, 200);

/** The one retry policy every tool handler gets; ToolOptions has no way to change it. */
const TOOL_RETRY_POLICY: restate.RetryPolicy = { maxAttempts: 1, onMaxAttempts: "kill" };

/**
 * Wraps `restate.handlers.handler` with a zod input/output serde and the discovery
 * metadata (`mcp.type`, `mcp.role`, `mcp.operation`) tools-client.ts's discoverTools() reads back. The
 * wire input is `{ caller, args }` — the credential never travels with the request
 * (the ingress journals bodies), only the already-verified `Caller`. A caller must satisfy
 * `role` (equal, or admin) or hold the explicitly requested grant before `handler` runs. A handler
 * that throws is caught here and returned as an `isError` result rather than rethrown —
 * Restate retries a thrown error by default, but a tool has one attempt, so Restate kills
 * a tool call whose error leaves the handler and the caller gets no answer instead of the
 * error result `/mcp` expects.
 * Restate's own suspension signal (thrown internally while an attempt awaits e.g.
 * `ctx.sleep()`/`ctx.call()`/`ctx.get()` across a not-yet-resolved journal entry, or a
 * dropped connection) is not a handler error — `restate.internal.isSuspendedError` detects
 * it and it is rethrown unconverted so the SDK can suspend and resume the invocation.
 *
 * A declared write is audited here — inside the wrapper, not the `/mcp` adapter — so a call
 * that reaches a handler through `POST /api/tools/<name>` or `callToolAsSystem` (AII-712),
 * which never passes through the adapter, is still audited. `WRITE_TOOLS` in `src/mcp.ts`
 * used to be the only place this line was written (AII-713 retired it). Every handler
 * states its own `operation`; there is no role-derived default.
 */
export function tool<I extends z.ZodType>(
  opts: ToolOptions<I>,
  handler: (ctx: restate.Context, input: WireInput<I>) => Promise<ToolResponse>,
) {
  const wireInput = wireInputSchema(opts.input);
  return restate.handlers.handler(
    {
      description: opts.description,
      input: serde.zod(wireInput),
      output: serde.zod(ToolResponse),
      metadata: {
        "mcp.type": "tool", "mcp.role": opts.role, "mcp.operation": opts.operation,
        ...(opts.grant ? { "mcp.grant": opts.grant } : {}),
        ...(opts.grantOnly ? { "mcp.grantOnly": "true" } : {}),
      },
      // Every tool, read or write, gets one attempt (AII-717, AII-2447, ADR 025 amendments): a person
      // waits on the answer and can repeat the call. A call a restart cuts off does not stay open:
      // Restate kills it, or runs it once more when the new version is already up and still has the
      // handler. An open retrying read would block the next version's registration.
      retryPolicy: TOOL_RETRY_POLICY,
      inactivityTimeout: opts.inactivityTimeout,
      abortTimeout: opts.abortTimeout,
    },
    async (ctx: restate.Context, input: WireInput<I>): Promise<ToolResponse> => {
      const name = ctx.request().target.handler;
      const operation = opts.operation;
      const audit = (result: "forbidden" | "ok" | "error", response?: ToolResponse): void => {
        if (operation !== "write") return;
        const actor = auditActor(input.caller, "system");
        let detail = "";
        try {
          detail = opts.auditDetail ? ` ${opts.auditDetail(input, response)}` : "";
        } catch {
          detail = "";
        }
        console.log(
          `[mcp] write tool=${name} actor=${actor} role=${input.caller.role ?? "null"} result=${result} kind=${input.caller.kind}${detail}`,
        );
      };
      const granted = opts.grant !== undefined && input.caller.grants.includes(opts.grant);
      if (opts.grantOnly ? !granted : !roleAllows(input.caller.role, opts.role) && !granted) {
        audit("forbidden");
        const requirement = opts.grantOnly ? `the ${opts.grant} grant` : `the ${opts.role} role`;
        return {
          isError: true,
          content: [{ type: "text", text: `forbidden: ${name} requires ${requirement}` }],
        };
      }
      // A machine caller is never admitted to a write by its role alone (AII-2511). A
      // control-plane token carries `role: "user"`, so a role-only write — the first is
      // `unpark_issue` — would otherwise be reachable by a read-scoped token. A service
      // caller may write only when the tool declares a grant it holds; the grant-only
      // tools above keep their own rule. Every other refusal keeps its existing text.
      if (operation === "write" && input.caller.kind === "service" && !granted) {
        audit("forbidden");
        return {
          isError: true,
          content: [{ type: "text", text: `forbidden: ${name} is not available to a machine caller` }],
        };
      }
      try {
        const result = await handler(ctx, input);
        audit(result.isError ? "error" : "ok", result);
        return result;
      } catch (err) {
        if (restate.internal.isSuspendedError(err)) {
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        audit("error");
        return {
          isError: true,
          content: [{ type: "text", text: `${name} failed: ${message}` }],
        };
      }
    },
  );
}

export const GET_TENANT_HEALTH_DESCRIPTION =
  "Returns an orchestrator health summary: runner mode, in-flight job count, `awaitingDecisionCount` (kg-refresh rows held at the decision gate, which are not in flight), pending gap-fill queue count, project count, stage agent modes (`stageAgents`: defaultsMode and projects with teamKey and agentMode only, sorted by teamKey; missing defaults or project rows mean legacy; only mapped projects appear), and (when a KG source repo is configured) a live credential preflight for the kg-refresh rail (`kgRefreshPreflight` with one row per repo and grant), and the last setup-check run (`setupChecks`: each check's id, title and state, and the count of failing core checks; null before the first run). Use as a first-pass check before digging deeper.";

export const GetTenantHealthArgsSchema = z.object({});

export const getTenantHealth = tool(
  {
    description: GET_TENANT_HEALTH_DESCRIPTION,
    input: GetTenantHealthArgsSchema,
    role: "user",
    operation: "read",
  },
  async (ctx): Promise<ToolResponse> => {
    const { mode, source } = getRunnerMode();
    const inFlight = getInFlightJobs();
    const db = getDb();
    const { n: pendingGapfillCount } = db
      .prepare("SELECT COUNT(*) as n FROM comment_gapfill_queue WHERE status = 'pending'")
      .get() as { n: number };
    const { n: awaitingDecisionCount } = db
      .prepare("SELECT COUNT(*) as n FROM dispatch_log WHERE phase = 'kg-refresh' AND status = 'completed' AND conclusion = 'awaiting_decision'")
      .get() as { n: number };
    const projectKeys = Object.keys(getMappings()).sort();
    const projectCount = projectKeys.length;
    // Explicit projection: mapping values can contain runner environment secrets.
    const stageAgents = {
      defaultsMode: getOrchestratorDefaults()?.config.mode ?? "legacy",
      projects: projectKeys.map(teamKey => ({
        teamKey,
        agentMode: isProjectConfigured(teamKey) ? "configured" : "legacy",
      })),
    };
    const kgSourceRepo = kgRefreshRunRepo(readKgSourceRepo(process.env.KG_SOURCE_REPO));
    const kgBaseMode = getBootKgRefreshSource()?.mode === "base";
    // Base mode probes the project a refresh would pick; no project reports `null`, not a failure.
    const basePicked = kgBaseMode ? pickKgRunProject(getMappings()) : null;
    const kgRefreshPreflight = kgBaseMode
      ? (basePicked
        ? await runKgRefreshPreflight({
            githubAppId: process.env.GITHUB_APP_ID ?? "",
            githubAppPrivateKey: process.env.GITHUB_APP_PRIVATE_KEY ?? "",
            kgSourceRepo: `${basePicked.owner}/${basePicked.repo}`,
            kgBaseMode: true,
            kgBaseRepo: getOrchestratorSettings().kgBaseRepo,
          })
        : null)
      : kgSourceRepo
        ? await runKgRefreshPreflight({
            githubAppId: process.env.GITHUB_APP_ID ?? "",
            githubAppPrivateKey: process.env.GITHUB_APP_PRIVATE_KEY ?? "",
            kgSourceRepo,
            kgBaseMode: false,
            kgBaseRepo: getOrchestratorSettings().kgBaseRepo,
          })
        : null;
    const setupChecks = summarizeSetupChecks(await ctx.objectClient(SetupChecks, SETUP_CHECKS_KEY).get());
    const result = {
      runnerMode: { mode, source },
      inFlightJobCount: inFlight.length,
      awaitingDecisionCount,
      pendingGapfillCount,
      projectCount,
      stageAgents,
      kgDegraded: isKgDegraded(),
      ...sidecarHealthFields(),
      restate: getRestateStatus(),
      restateRetentionDays: getRestateRetentionDays(),
      volumeSnapshotRetentionDays: getVolumeSnapshotRetentionDays(),
      kgRefreshPreflight,
      setupChecks,
    };
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const LIST_ORCHESTRATOR_WARNINGS_DESCRIPTION =
  "Returns one short list of what is wrong on this orchestrator: low disk space on the data volume, a knowledge graph fault, and each setup check whose last stored state is warn or fail. Each warning has `id`, `title`, `state`, `checkedAt` (epoch milliseconds) and, for a check of one project, `project`. The list is the same for every caller and carries no detail or fix text (an admin reads those on the Setup page). An empty list means that no source reports a warning; a cannot-verify check is not a warning.";

export const listOrchestratorWarnings = tool(
  { description: LIST_ORCHESTRATOR_WARNINGS_DESCRIPTION, input: z.object({}), role: "user", operation: "read" },
  async (ctx): Promise<ToolResponse> => {
    const now = Date.now();
    const warnings: { id: string; title: string; state: string; project?: string; checkedAt: number }[] = [];
    const disk = readDiskSpace();
    if (disk.state === "warn" || disk.state === "fail") {
      warnings.push({ id: "disk.free-space", title: "Free disk space is low", state: disk.state, checkedAt: now });
    }
    if (isKgUnavailable()) {
      warnings.push({ id: "kg.unavailable", title: "Knowledge graph unavailable", state: "fail", checkedAt: now });
    }
    if (isKgDegraded()) {
      warnings.push({ id: "kg.degraded", title: "Knowledge graph degraded", state: "warn", checkedAt: now });
    }
    const run = await ctx.objectClient(SetupChecks, SETUP_CHECKS_KEY).get();
    // Named fields only: detail, fix, fixUrl and cause are for admins (ADR 047).
    for (const row of run?.results ?? []) {
      if (row.state !== "warn" && row.state !== "fail") continue;
      warnings.push({
        id: row.id,
        title: row.title,
        state: row.state,
        ...(row.project === undefined ? {} : { project: row.project }),
        checkedAt: row.checkedAt ?? run!.checkedAt,
      });
    }
    return { content: [{ type: "text", text: JSON.stringify({ warnings }, null, 2) }] };
  },
);

export const GET_RUNNER_MODE_DESCRIPTION =
  "Returns the current global runner mode (default/gha/fly/local) and whether it came from an env var, database setting, or built-in default.";

export const getRunnerModeTool = tool(
  { description: GET_RUNNER_MODE_DESCRIPTION, input: z.object({}), role: "user", operation: "read" },
  async (): Promise<ToolResponse> => {
    const { mode, source } = getRunnerMode();
    return { content: [{ type: "text", text: JSON.stringify({ mode, source }, null, 2) }] };
  },
);

export const LIST_PROJECTS_DESCRIPTION =
  "Lists all configured project mappings: team key, repo, execution mode, provider, paused state, and per-project capacity cap.";

export const ListProjectsArgsSchema = z.object({});

export const listProjects = tool(
  { description: LIST_PROJECTS_DESCRIPTION, input: ListProjectsArgsSchema, role: "user", operation: "read" },
  async (): Promise<ToolResponse> => {
    const mappings = getMappings();
    // Named fields only, deliberately excluding extraEnv — a mapping row carries runner
    // environment values that must never leak through a read tool. Project this list from
    // the Mapping type and the field list must be re-audited, not regenerated (AII-711).
    const result = Object.entries(mappings).map(([key, m]) => ({
      teamKey: key,
      repo: `${m.owner}/${m.repo}`,
      executionMode: m.executionMode,
      provider: m.provider,
      paused: m.paused,
      planningEnabled: m.planningEnabled,
      maxInProgressAiIssues: m.maxInProgressAiIssues,
      defaultBranch: m.defaultBranch,
      workflowFile: m.workflowFile,
      sessionMode: m.sessionMode,
      autoMerge: m.autoMerge,
      maxTurns: m.maxTurns,
      maxIterations: m.maxIterations,
      prDispatchBudget: m.prDispatchBudget,
      maxJobMinutes: m.maxJobMinutes,
      branchPrefix: m.branchPrefix,
      skillsRepo: m.skillsRepo,
      referenceRepos: m.referenceRepos,
      dependencyTokenScope: m.dependencyTokenScope,
      sensitiveAddPatterns: m.sensitiveAddPatterns,
      sensitiveAllowPatterns: m.sensitiveAllowPatterns,
      machineCpuKind: m.machineCpuKind,
      machineCpus: m.machineCpus,
      machineMemoryMb: m.machineMemoryMb,
      awsRegion: m.awsRegion,
      planningWorkflowFile: m.planningWorkflowFile,
      autoApprovePlans: m.autoApprovePlans,
      reviewers: m.reviewers,
      trustedReviewAuthors: m.trustedReviewAuthors,
      reviewProcess: resolveReviewProcessId(m),
    }));
    // The code caller reads only `structuredContent`; the array is wrapped because that
    // field is a record. Both answers carry the same entries, and neither carries extraEnv.
    return {
      structuredContent: { projects: result } satisfies ListProjectsAnswer,
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  },
);

export const GET_PROJECT_BINDING_DESCRIPTION =
  "Returns the binding a skill needs for its own project: team key, repo, default branch, tracker kind, the resolved review process (reviewProcess: ai-implement, claude-code-review, claude-code-review-repository-fix, or codex-code-review), the effective pickup label (the live ADR 022 settings value, not a hardcoded default), and the knowledge-graph binding (present, orchestratorUrl, sourceRepo, baseRepo, searchTool). Pass `repo` (owner/repo) or `team` to select one project, returned as a single object; omit both to list every mapping as an array. Never includes extraEnv or a token.";

export const getProjectBinding = tool(
  {
    description: GET_PROJECT_BINDING_DESCRIPTION,
    input: z.object({
      repo: z.string().optional().describe("owner/repo of the target repo, e.g. \"BuildDownAI/skills\""),
      team: z.string().optional().describe("Team key of the mapping"),
    }),
    role: "user",
    operation: "read",
  },
  async (_ctx, input): Promise<ToolResponse> => {
    const mappings = getMappings();
    // kg.* reflects orchestrator-wide config, not the mapping — the KG is one graph, not
    // per-project, so every result shares the same kg object regardless of which project
    // (or how many) matched.
    const kgSourceRepo = kgRefreshRunRepo(readKgSourceRepo(process.env.KG_SOURCE_REPO));
    // A base-mode orchestrator has no KG repository of a customer, so `sourceRepo` is null there.
    const kgBaseMode = getBootKgRefreshSource()?.mode === "base";
    const kg = {
      present: kgSourceRepo !== null,
      orchestratorUrl: process.env.RUNNER_CALLBACK_BASE_URL || null,
      sourceRepo: kgBaseMode ? null : kgSourceRepo,
      baseRepo: getOrchestratorSettings().kgBaseRepo,
      searchTool: "kg_hybrid_search" as const,
    };
    // Read fresh on every call (no caching, per ADR 022 / getLinearPickupLabel) so a
    // settings-page change takes effect on the next call with no restart. The setting is
    // a Linear-only row: a Jira or filesystem tracker's pickup signal is its own
    // `AI-Implement-Status` field, so a non-Linear mapping gets null rather than a value
    // that doesn't apply to it.
    const binding = (key: string, m: RepoMapping) => ({
      team: key,
      repo: `${m.owner}/${m.repo}`,
      defaultBranch: m.defaultBranch,
      tracker: { kind: m.ticketingConfig.kind, team: key },
      pickupLabel: m.ticketingConfig.kind === "linear" ? getLinearPickupLabel() : null,
      reviewProcess: resolveReviewProcessId(m),
      kg,
    });

    const repo = input.args.repo;
    if (typeof repo === "string" && repo) {
      const match = Object.entries(mappings).find(([, m]) => `${m.owner}/${m.repo}` === repo);
      if (!match) {
        return { isError: true, content: [{ type: "text", text: `No project mapping found for repo: ${repo}` }] };
      }
      return { content: [{ type: "text", text: JSON.stringify(binding(match[0], match[1]), null, 2) }] };
    }
    const team = input.args.team;
    if (typeof team === "string" && team) {
      const match = Object.entries(mappings).find(([key]) => key === team);
      if (!match) {
        return { isError: true, content: [{ type: "text", text: `No project mapping found for team: ${team}` }] };
      }
      return { content: [{ type: "text", text: JSON.stringify(binding(match[0], match[1]), null, 2) }] };
    }
    const result = Object.entries(mappings).map(([key, m]) => binding(key, m));
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const LIST_IN_FLIGHT_JOBS_DESCRIPTION =
  "Lists all currently dispatching or running jobs with their issue identifier, repo, phase, and elapsed seconds since dispatch. A kg-refresh held for a decision is not in flight; it appears in `get_kg_status`.";

export const listInFlightJobs = tool(
  { description: LIST_IN_FLIGHT_JOBS_DESCRIPTION, input: z.object({}), role: "user", operation: "read" },
  async (): Promise<ToolResponse> => {
    const now = Date.now();
    const result = getInFlightJobs().map((j) => ({
      id: j.id,
      issueIdentifier: j.issueIdentifier,
      issueTitle: j.issueTitle,
      repo: j.repo,
      phase: j.phase,
      status: j.status,
      machineId: j.machineId,
      dispatchedAt: j.dispatchedAt,
      elapsedSeconds: Math.round((now - j.dispatchedAt) / 1000),
    }));
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

const RUNNING_MACHINE_STATES = new Set(["started", "starting", "created"]);
const MAX_MACHINE_LOG_LINES = 200;

/** A Fly 404 (machine destroyed). fly-machines throws plain Errors, so match the status in the text. */
function isFlyNotFound(err: unknown): boolean {
  return err instanceof Error && /\(404\)/.test(err.message);
}

/**
 * Exit details for a stopped machine; null while it is still running. `probableOom` covers the
 * case where Fly does not set oom_killed: a kill shows as signal 9 or exit code -1 / 137.
 */
function describeMachineExit(machine: Machine) {
  if (RUNNING_MACHINE_STATES.has(machine.state)) return null;
  const exit = readMachineExit(machine);
  const probableOom =
    exit.oomKilled === true || exit.signal === 9 || exit.exitCode === -1 || exit.exitCode === 137;
  return { ...exit, probableOom };
}

function latestJobForIssue(issueIdentifier: string): Job | null {
  const row = getDb()
    .prepare(
      "SELECT id FROM dispatch_log WHERE issue_identifier = ? AND machine_id IS NOT NULL ORDER BY dispatched_at DESC, id DESC LIMIT 1",
    )
    .get(issueIdentifier) as { id: number } | undefined;
  return row ? getJobById(row.id) : null;
}

function toolError(text: string): ToolResponse {
  return { isError: true, content: [{ type: "text", text }] };
}

/** The `structuredContent` of a model setup refusal; `error` and `code` are copied when present. */
function refusalDetail(status: number, body?: { error?: unknown; code?: unknown }): ModelSetupRefusal {
  return {
    refused: {
      status,
      ...(typeof body?.error === "string" ? { error: body.error } : {}),
      ...(typeof body?.code === "string" ? { code: body.code } : {}),
    },
  };
}

export const GET_SESSION_MACHINE_DESCRIPTION =
  "Reads one session machine from the Fly Machines API. Answers 'did the machine run out of memory' (exit.oomKilled, exit.probableOom, exit signal/code) and 'what memory size did it get' (guest.memoryMb). Also returns state, region, CPUs, and the matching issue, phase, and job status. Pass issueIdentifier (e.g. 'AII-123', newest job) or machineId. exit is null while the machine runs; a destroyed machine returns state 'destroyed'. Optional logLines (0-200) returns the last log lines.";

export const getSessionMachine = tool(
  {
    description: GET_SESSION_MACHINE_DESCRIPTION,
    input: z.object({
      issueIdentifier: z.string().optional(),
      machineId: z.string().optional(),
      logLines: z.number().int().min(0).max(MAX_MACHINE_LOG_LINES).optional(),
    }),
    role: "user",
    operation: "read",
  },
  async (_ctx, input): Promise<ToolResponse> => {
    const { issueIdentifier, machineId: machineIdArg } = input.args;
    const logLines = Math.min(Math.max(input.args.logLines ?? 0, 0), MAX_MACHINE_LOG_LINES);
    if (!!issueIdentifier === !!machineIdArg) {
      return toolError("Provide exactly one of issueIdentifier or machineId");
    }
    const config = mcpAdminConfig();
    if (!config.flySessionsToken || !config.flySessionsApp) {
      return { content: [{ type: "text", text: JSON.stringify({ error: "Fly sessions app is not configured" }, null, 2) }] };
    }

    let job: Job | null = null;
    let machineId = machineIdArg as string | undefined;
    if (issueIdentifier) {
      job = latestJobForIssue(issueIdentifier);
      if (!job?.machineId) return toolError(`No job with a session machine found for ${issueIdentifier}`);
      machineId = job.machineId;
    } else if (machineId) {
      job = getJobByMachineId(machineId);
    }
    if (!machineId) return toolError("machineId is required");

    const jobFields = {
      issueIdentifier: job?.issueIdentifier ?? null,
      phase: job?.phase ?? null,
      jobStatus: job?.status ?? null,
    };

    let machine: Machine;
    try {
      machine = await getMachine(config.flySessionsToken, config.flySessionsApp, machineId);
    } catch (err) {
      if (isFlyNotFound(err)) {
        const result = {
          machineId, name: null, state: "destroyed", region: null, createdAt: null, updatedAt: null,
          guest: null, exit: null, ...jobFields,
        };
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }
      return toolError(`Failed to read machine ${machineId}: ${err instanceof Error ? err.message : String(err)}`);
    }

    const result: Record<string, unknown> = {
      machineId: machine.id,
      name: machine.name,
      state: machine.state,
      region: machine.region,
      createdAt: machine.created_at,
      updatedAt: machine.updated_at,
      guest: {
        cpus: machine.config?.guest?.cpus ?? null,
        cpuKind: machine.config?.guest?.cpu_kind ?? null,
        memoryMb: machine.config?.guest?.memory_mb ?? null,
      },
      exit: describeMachineExit(machine),
      ...jobFields,
    };
    if (logLines > 0) {
      try {
        result.logs = await fetchMachineLogs(config.flySessionsToken, config.flySessionsApp, machineId, logLines);
      } catch (err) {
        result.logsError = err instanceof Error ? err.message : String(err);
      }
    }
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const GetRunDetailsArgsSchema = z.object({
  jobId: z.number().int().positive().optional(),
  dispatchId: z.string().min(1).optional(),
  stepId: z.string().min(1).optional(),
}).strict();

function stepMetadata(step: StepRecord) {
  const { stepId, stepType, status, startedAt, endedAt, parentStepId } = step;
  return { stepId, stepType, status, startedAt, endedAt, parentStepId };
}

export const getRunDetailsTool = tool(
  {
    description: "Reads one run's steps and Restate call and journal metadata, and modelCalls: one entry for each stored model call (kind, stage, model, status, durationMs, costUsd and providerUse, the OpenRouter provider rows with status and error text; null when none), in stored order, which is not always the order of the calls. Supply jobId or dispatchId; add stepId for stored inputs and outputs (the reply then has no modelCalls). A kg-refresh job has no stored steps (steps is []); use get_kg_status for those.",
    input: GetRunDetailsArgsSchema,
    role: "admin",
    operation: "read",
  },
  async (_ctx, { args }): Promise<ToolResponse> => {
    const reply = (value: unknown): ToolResponse => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
    if ((args.jobId === undefined) === (args.dispatchId === undefined)) return toolError(JSON.stringify({ error: "give jobId or dispatchId, not both" }));
    const job = args.jobId !== undefined ? getJobById(args.jobId) : getJobByDispatchId(args.dispatchId!);
    if (!job) return toolError(JSON.stringify({ error: "job not found" }));
    if (args.stepId !== undefined) {
      const step = getStepRecord(job.id, args.stepId);
      if (!step) return toolError(JSON.stringify({ error: "step not found" }));
      const payload = (text: string) => text.length > 100_000
        ? { value: text.slice(0, 100_000), truncated: true }
        : { value: JSON.parse(text) as unknown, truncated: false };
      const inputs = payload(step.inputsJson), outputs = payload(step.outputsJson);
      return reply({ step: { ...stepMetadata(step), inputs: inputs.value, inputsTruncated: inputs.truncated,
        outputs: outputs.value, outputsTruncated: outputs.truncated } });
    }
    const steps = getStepsByJobId(job.id).map(stepMetadata);
    const ref = restateRefForJob(job.dispatchId, job.phase);
    let restate = null;
    if (ref) {
      try { restate = { ...ref, calls: await readRunCalls(ref) }; }
      catch (error) { restate = { ...ref, error: error instanceof Error ? error.message : String(error) }; }
    }
    const { id, dispatchId, issueIdentifier, repo, phase, status, conclusion, dispatchedAt } = job;
    const modelCalls = dispatchId === null ? [] : (getDb()
      .prepare(`SELECT dispatch_id, stage, agent, provider, model, status, usage_json
        FROM model_invocation_attribution WHERE dispatch_id = ? ORDER BY rowid`)
      .all(dispatchId) as Parameters<typeof toInvocationWithUsage>[0][]).map((row) => {
      const { invocation, providerUse } = toInvocationWithUsage(row);
      const { kind, stage, model, status, durationMs, costUsd } = invocation;
      return { kind, stage, model, status, durationMs, costUsd, providerUse };
    });
    return reply({ job: { id, dispatchId, issueIdentifier, repo, phase, status, conclusion, dispatchedAt }, steps, restate, modelCalls });
  },
);

export const GetFlySetupArgsSchema = z.object({}).strict();

export const getFlySetup = tool(
  {
    description: "Reports live Fly sessions connectivity and secret names by group, never values.",
    input: GetFlySetupArgsSchema,
    role: "admin",
    grant: "secrets",
    operation: "read",
  },
  async (): Promise<ToolResponse> => {
    const config = mcpAdminConfig();
    const mappings = getMappings();
    const appSource = getRunnerBackendSource();
    const configured = appSource !== "not-loaded" && !!config.flySessionsToken && !!config.flySessionsApp;
    const result = {
      usedBy: Object.keys(mappings).filter((key) => {
        const path = resolveExecutionPath(getRunnerMode().mode, mappings[key].executionMode);
        return path === "fly-machines";
      }).sort(),
      appSource, configured, app: config.flySessionsApp || null,
      processLevelSecrets: getFlyProcessLevelSecrets(),
      reachable: null as boolean | null,
      reachError: null as string | null,
      names: [] as Array<{ name: string; group: string; projects: string[]; createdAt: string }>,
    };
    if (configured) {
      try {
        const secrets = await listAppSecrets(config.flySessionsToken!, config.flySessionsApp!, 10_000);
        result.names = secrets.map((secret) => {
          const { group, projects } = classifyFlySecretNames([secret.name], Object.keys(mappings))[0];
          return { name: secret.name, group, projects, createdAt: secret.created_at };
        }).sort((a, b) => a.name.localeCompare(b.name));
        result.reachable = true;
      } catch (err) {
        result.reachable = false;
        result.reachError = err instanceof FlyApiError ? `http-${err.status}`
          : err instanceof Error && err.name === "AbortError" ? "timeout" : "error";
      }
    }
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const LIST_SESSION_MACHINES_DESCRIPTION =
  "Lists the newest session machines in the Fly sessions app (default 10, newest first) with state, createdAt, memoryMb (the memory size each got), oomKilled (did the machine run out of memory), and the matching issueIdentifier when a job recorded the machine. Use get_session_machine for one machine's full exit details.";

export const listSessionMachines = tool(
  {
    description: LIST_SESSION_MACHINES_DESCRIPTION,
    input: z.object({ limit: z.number().int().min(1).max(50).optional() }),
    role: "user",
    operation: "read",
  },
  async (_ctx, input): Promise<ToolResponse> => {
    const limit = input.args.limit ?? 10;
    const config = mcpAdminConfig();
    if (!config.flySessionsToken || !config.flySessionsApp) {
      return { content: [{ type: "text", text: JSON.stringify({ error: "Fly sessions app is not configured" }, null, 2) }] };
    }
    let machines: Machine[];
    try {
      machines = await listMachines(config.flySessionsToken, config.flySessionsApp);
    } catch (err) {
      return toolError(`Failed to list session machines: ${err instanceof Error ? err.message : String(err)}`);
    }
    const rows = [...machines]
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .slice(0, limit)
      .map((m) => ({
        machineId: m.id,
        state: m.state,
        createdAt: m.created_at,
        memoryMb: m.config?.guest?.memory_mb ?? null,
        oomKilled: readMachineExit(m).oomKilled,
        issueIdentifier: getJobByMachineId(m.id)?.issueIdentifier ?? null,
      }));
    return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
  },
);

export const GET_ISSUE_DISPATCH_STATUS_DESCRIPTION =
  "Returns the dispatch status for a specific issue identifier (e.g. 'AII-123'): in-flight flag, dedup-window flag, the last five dispatch log entries, "
  + "the dispatch breaker for each phase (failures, last conclusion, whether it is parked, and the project), "
  + "and the setup-check rows the last run shows needing attention for the issue's project (projectSetupChecks: each check's id, title and state). "
  + "A breaker whose last conclusion a setup fault explains, such as a 404 from the workflow dispatch, has configurationProblem true and names its setupChecks: "
  + "the ones failing for the project, otherwise every check that can cause it. Use this to diagnose why a ticket is not being picked up.";

export const GetIssueDispatchStatusArgsSchema = z.object({ identifier: z.string().optional() });

export const getIssueDispatchStatus = tool(
  {
    description: GET_ISSUE_DISPATCH_STATUS_DESCRIPTION,
    input: GetIssueDispatchStatusArgsSchema,
    role: "user",
    operation: "read",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const identifier = input.args.identifier;
    if (typeof identifier !== "string" || !identifier) {
      const result = { error: "identifier is required and must be a non-empty string" };
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: refusalDetail(400, result),
      };
    }
    const db = getDb();
    const recentRows = db
      .prepare(
        "SELECT id, issue_id, team_key, status, dispatched_at, repo, phase, pr_url, conclusion, failure_json FROM dispatch_log WHERE issue_identifier = ? ORDER BY dispatched_at DESC LIMIT 5",
      )
      .all(identifier) as Array<{
        id: number;
        issue_id: string;
        team_key: string | null;
        status: string | null;
        dispatched_at: number;
        repo: string | null;
        phase: string | null;
        pr_url: string | null;
        conclusion: string | null;
        failure_json: string | null;
      }>;
    const dedupRow = db
      .prepare("SELECT issue_id, dispatched_at FROM dispatched WHERE issue_identifier = ?")
      .get(identifier) as { issue_id: string; dispatched_at: number } | undefined;
    const issueIds = [...new Set([...recentRows.map((j) => j.issue_id), ...(dedupRow ? [dedupRow.issue_id] : [])])];
    const breakerRows = breakersForIssue(identifier, issueIds);
    const setupRun = await ctx.objectClient(SetupChecks, SETUP_CHECKS_KEY).get();
    const project = breakerRows.find((b) => b.project)?.project ?? recentRows.find((j) => j.team_key)?.team_key ?? null;
    const inFlight = recentRows.some((j) => j.status === "dispatched" || j.status === "running");
    const latestPrUrl = recentRows.find((j) => j.pr_url)?.pr_url ?? null;
    const mergeVerdict = latestPrUrl
      ? { verdict: getRunRecordMergeVerdict(identifier, latestPrUrl), prUrl: latestPrUrl }
      : null;
    const result = {
      identifier,
      inFlight,
      inDedupWindow: !!dedupRow,
      dedupEntry: dedupRow ?? null,
      mergeVerdict,
      recentDispatches: recentRows.map((j) => ({
        id: j.id,
        status: j.status,
        dispatchedAt: j.dispatched_at,
        repo: j.repo,
        phase: j.phase,
        prUrl: j.pr_url,
        conclusion: j.conclusion,
        failureMessage: parseFailureJson(j.failure_json)?.message ?? null,
      })),
      breakers: breakerRows.map((b) => {
        const setup = breakerSetupChecks(setupRun, b.lastConclusion, b.project);
        return {
          phase: b.phase,
          failures: b.failures,
          lastConclusion: b.lastConclusion,
          lastFailureAt: b.lastFailureAt,
          parked: b.parkedAt !== null,
          parkedAt: b.parkedAt,
          project: b.project,
          configurationProblem: setup.ids.length > 0,
          setupChecks: setup.ids,
        };
      }),
      projectSetupChecks: project === null || setupRun === null ? null : {
        project,
        checkedAt: setupRun.checkedAt,
        needingAttention: setupRun.results
          .filter((row) => rowNeedsAttention(row, project))
          .map(({ id, title, state }) => ({ id, title, state })),
      },
    };
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      structuredContent: {
        identifier: result.identifier,
        inFlight: result.inFlight,
        recentDispatches: result.recentDispatches.map((dispatch) => ({
          dispatchedAt: dispatch.dispatchedAt,
          phase: dispatch.phase,
          status: dispatch.status,
          conclusion: dispatch.conclusion,
          prUrl: dispatch.prUrl,
          failureMessage: dispatch.failureMessage,
        })),
      } satisfies IssueDispatchStatusAnswer,
    };
  },
);

export const GET_ISSUE_REPORT_CARD_DESCRIPTION =
  "Returns a full report card for a specific issue: all dispatch runs with per-pass telemetry, totals (dispatches, passes, reported costUsd, estimated estimatedCostUsd, unpricedCalls, listPriceCostUsd, listPriceMissingCalls, tierUnknownCalls), approval/merge/escape status, gap-fill rounds, and review-fix rounds. listPriceCostUsd estimates every call, reported or not, at the current price list and applies a price tier per request when the call carries request usage; it is null when no call has an estimate. The list-price estimate uses base rates until a price row has a tier. listPriceMissingCalls counts calls with no price row or no token totals. tierUnknownCalls counts calls whose token total may reach a tier whose per-request usage was not recorded. Each run adds `abTests: Array<{ stage, row, reason? }>` from its stored dispatch records (an empty array with no record or dispatch id), and `invocations: [{ stage, provider, model }]` from stored invocation rows in recorded order, including fallback calls; empty when no invocation exists. The issue’s newest merge capture is `merge: { prNumber, mergeCommitSha, headSha, additions, deletions, changedFiles, size }` (null without a capture; metadata and size may be null). Size uses added plus deleted lines: small at <=90 lines and <=4 files, large at >260 lines or >8 files, medium otherwise. Each run includes `postPushReview: { approved, iterations, fixPasses, terminationReason, findings }` or null when the post-push-review step is absent or invalid. Its iterations are separate from feedback-loop passes; fixPasses counts force-pushed revisions and findings counts internal findings by severity. Use this to understand the full history and outcome of an issue.";

export const getIssueReportCardTool = tool(
  {
    description: GET_ISSUE_REPORT_CARD_DESCRIPTION,
    input: z.object({ issue: z.string().optional() }),
    role: "user",
    operation: "read",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const issue = input.args.issue;
    if (typeof issue !== "string" || !issue) {
      const result = { error: "issue is required and must be a non-empty string" };
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    const { prices } = await ctx.objectClient(modelPrices, "builddown").current();
    const card = getIssueReportCard(issue, prices);
    const result = card ?? { error: `No dispatch records found for issue: ${issue}` };
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const GET_FLEET_REPORT_DESCRIPTION =
  "Returns an aggregated fleet report: per-repo job/issue/cost/pass counts (each byRepo entry has costUsd and estimatedCostUsd over the same calls as byModel, planning included), byModel call usage, byProvider (one entry per model and OpenRouter provider, sorted by model, then calls high to low, then provider with null last: calls, failedCalls for a status other than 200, recoveredCalls, tokensIn, tokensOut, costUsd and generationMs; a sum is null without a value), reported, estimated and list-price costs and implementation outcomes grouped by stage/agent/provider/model, abTest first/second groups per stored project and stage (planning, implementation or review) with issue counts and moved issues excluded from outcome and cost comparisons, stageJobs and stageAvgDurationMs for the stage under test, one-shot and eventual approval rates, planning A/B cohort comparison, review escape rate, and a ranked list of runaway issues. For a planning entry, result jobs are implementation jobs of the group's issues in the same stored project and repository, dispatched at or after the issue's first planning dispatch that has the entry's stored A/B record, excluding dispatch-failed rows; implementation entry values are unchanged. For a review entry, result jobs are its issues' implementation and review-fix jobs carrying the review record; usage, tokens and cost come only from review calls. Review has no job of its own, so stageJobs and stageAvgDurationMs repeat jobs and avgDurationMs. Each abTest group includes selections, one entry per stored model of its unmoved runs with the job count of that model and its own results figures over its runs (a model that ran on two providers is one entry whose providers lists each provider once in text order, whose provider is the same names joined with `, `, and whose figures cover both): issues, stageJobs, stageAvgDurationMs, jobs, oneShotPct, approvedJobs, approvedPct, avgPasses, avgDurationMs, stoppedJobs, costUsd, estimatedCostUsd, tokensIn and tokensOut; a run with no stored selection adds to the group only. Each abTest group includes cacheReadTokens, cacheCreationTokens and byKind, sorted by kind with null last (missing or invalid stored kind). byKind splits the same stage calls into distinct dispatch jobs, calls, failedCalls, timedOutCalls, input/cache/output tokens, reported costUsd, listPriceCostUsd, listPriceMissingCalls, tierUnknownCalls, requests (request-usage row count; null without rows), and durationMs (null without values). Kinds include plan, plan-study, plan-check, implement, post-push-fix, in-loop-review, post-mortem, post-push:<reviewer id> and roll-up:<reviewer id>; jobs may overlap between kinds. Each abTest group also includes bySize, keyed exactly small, medium, large and unknown; each part has that size's distinct unmoved issues, result jobs, approvedJobs, approvedPct, oneShotPct, avgPasses, reported costUsd, listPriceCostUsd, listPriceMissingCalls and tierUnknownCalls. An issue's size comes from its own newest pr_merge_capture row by merged_at: small when lines (additions + deletions) <= 90 and changed files <= 4, large when lines > 260 or files > 8, and medium otherwise; an issue with no capture, or with a null size input, is unknown. Part issues are the group's distinct unmoved issues, part jobs are the group's result jobs for those issues (a planning entry resolves a downstream job's issue through its stored record or PR link), and part costs come only from the stage's calls of those issues' stage jobs. byModel and every abTest group carry listPriceCostUsd (the estimate of every call, reported or not, at the current price list, applying a price tier per request when request usage is recorded), listPriceMissingCalls (calls with no price row or no token totals) and tierUnknownCalls (calls whose token total may reach a tier whose per-request usage is absent). The list-price estimate uses base rates until a price row has a tier. costUsd stays the reported total and is complete only when estimatedCostUsd is null and both listPriceMissingCalls and tierUnknownCalls are 0. dataStartsAt is the dispatch time of the oldest job in the look-back window, in epoch milliseconds, or null when the window has no job. Optional `days` parameter (default 30) controls the look-back window.";

export const GetFleetReportArgsSchema = z.object({ days: z.number().optional() });

export const getFleetReportTool = tool(
  {
    description: GET_FLEET_REPORT_DESCRIPTION,
    input: GetFleetReportArgsSchema,
    role: "user",
    operation: "read",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const days = typeof input.args.days === "number" ? input.args.days : undefined;
    const { prices } = await ctx.objectClient(modelPrices, "builddown").current();
    const result = getFleetReport({ days }, prices);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

let openRouterCostCredentials: ModelCredentialDeps | null = null;
let openRouterCostFetch: typeof fetch | undefined;

export function setOpenRouterCostCredentialDeps(deps: ModelCredentialDeps | null, fetchImpl?: typeof fetch): void {
  openRouterCostCredentials = deps;
  openRouterCostFetch = fetchImpl;
}

/** The cost checker and the background store read the same account credential source. */
export function openRouterCostCredentialDeps(): ModelCredentialDeps {
  return openRouterCostCredentials ?? modelAdminDeps().agentConfig.credentials;
}

export const checkOpenRouterCostsTool = tool(
  {
    description: "Operator-only: compare a dispatch's stored invocation costs with OpenRouter generation total_cost in USD. Checks at most 200 ids; differences are OpenRouter minus stored.",
    input: z.object({ dispatchId: z.string().min(1).max(200) }).strict(),
    role: "admin",
    operation: "read",
    // Keep the secret-bearing HTTP batch in one step without default invoker interruption.
    inactivityTimeout: OPENROUTER_COST_TOOL_TIMEOUT_MS,
    abortTimeout: OPENROUTER_COST_TOOL_TIMEOUT_MS + 5 * 60_000,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const result = await ctx.run("check-openrouter-costs", () => checkOpenRouterCosts(
      input.args.dispatchId, openRouterCostCredentialDeps, openRouterCostFetch,
    ), { maxRetryAttempts: 1 });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  },
);

export const getReviewerScorecardTool = tool(
  {
    description: "Counts findings per source over a first-seen look-back window (days default 30), optionally filtered by repo. Returns total, fixed (explicit disposition), rejected, deferred, ignored (open on a merged PR or resolved without fixed evidence), and rejectedRate (rejected / total). Active open findings count only in total. No paging.",
    input: z.object({ days: z.number().finite().nonnegative().optional(), repo: z.string().optional() }),
    role: "user",
    operation: "read",
  },
  async (_ctx, input): Promise<ToolResponse> => ({
    content: [{ type: "text", text: JSON.stringify(getReviewerScorecard(input.args), null, 2) }],
  }),
);

/**
 * Resolves the dependencies for `deliver_github_webhook`. src/index.ts binds the same closure the
 * HTTP route evaluates per request, so a forwarded event and a direct webhook see the same live
 * settings (for example a `kgBaseRepo` changed through /admin without a restart).
 */
let githubWebhookToolDeps: (() => GitHubEventDependencies) | null = null;

export function setGithubWebhookToolDeps(deps: (() => GitHubEventDependencies) | null): void {
  githubWebhookToolDeps = deps;
}

/** The serialized `args` cap for `deliver_github_webhook`: 1 MiB of UTF-8. */
export const DELIVER_GITHUB_WEBHOOK_MAX_BYTES = 1024 * 1024;

export const SetBuilddownAccessArgsSchema = z.object({
  subject: z.string().min(1).max(255),
  on: z.boolean(),
}).strict();

export const setBuilddownAccessTool = tool(
  {
    description: "Sets a BuildDown subject's access on or off. Only the control plane's access grant may call this tool. Answers { status: saved }.",
    input: SetBuilddownAccessArgsSchema,
    role: "admin",
    grant: "access",
    grantOnly: true,
    operation: "write",
    auditDetail: (input) => `subject=${input.args.subject} on=${input.args.on}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    await ctx.run("save builddown access", () => setBuilddownAccess(input.args.subject, input.args.on));
    return { content: [{ type: "text", text: JSON.stringify({ status: "saved" }) }] };
  },
);

export const DeliverGithubWebhookArgsSchema = z.object({
  event: z.string().min(1),
  deliveryId: z.string().min(1),
  payload: z.looseObject({}),
}).strict();

export const DELIVER_GITHUB_WEBHOOK_DESCRIPTION =
  "Hands one GitHub webhook event forwarded by the BuildDown control plane to the orchestrator's existing webhook handler. Arguments: event (the x-github-event name), deliveryId (x-github-delivery), payload (the parsed JSON body). No HMAC check: the caller is the authenticated control plane, so this tool is allowed only for the webhooks grant (never a user or admin session). Answers a JSON object: { status: \"handled\" } when handled, { status: \"ignored\", reason } when ignored, { status: \"duplicate\" } when the event was already recorded, { status: \"not in builddown mode\" } when GITHUB_TOKEN_SOURCE is not builddown (nothing is handled), or { status: \"unavailable\" } when the event cannot be handled now and the control plane should retry. A dispatch 4xx is a typed isError; a serialized args over 1 MiB (UTF-8) is a typed isError (payload-too-large).";

export const deliverGithubWebhookTool = tool(
  {
    description: DELIVER_GITHUB_WEBHOOK_DESCRIPTION,
    input: DeliverGithubWebhookArgsSchema,
    // The grant is the only authority: a signed-in user or admin must not be able to inject an event.
    role: "admin",
    grant: "webhooks",
    grantOnly: true,
    operation: "write",
    auditDetail: (input) => `event=${input.args.event} delivery=${input.args.deliveryId}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const { event, deliveryId, payload } = input.args;
    const argsBytes = Buffer.byteLength(JSON.stringify(input.args), "utf8");
    if (argsBytes > DELIVER_GITHUB_WEBHOOK_MAX_BYTES) return toolError("payload-too-large");
    // A non-builddown orchestrator still runs its own App's webhook, so forwarding here would
    // handle each event twice during a migration. Answer terminally and handle nothing.
    if (process.env.GITHUB_TOKEN_SOURCE !== "builddown") {
      return { content: [{ type: "text", text: JSON.stringify({ status: "not in builddown mode" }) }] };
    }
    // One journaled step with no re-delivery: the dispatch writes SQLite and forwards to Restate,
    // so a crash must not run it twice (the control plane retries the tool instead).
    const result = await ctx.run("dispatch-github-event",
      () => dispatchGitHubEvent({ event, deliveryId, payload }, githubWebhookToolDeps?.() ?? {}),
      { maxRetryAttempts: 1 });
    // The dispatcher's status is derived from the HTTP answer and treats a KG 502 as handled.
    // The control plane retries on any 5xx, so classify by code: 5xx -> unavailable, 4xx -> typed error.
    if (result.code >= 500) {
      return { content: [{ type: "text", text: JSON.stringify({ status: "unavailable" }) }] };
    }
    if (result.code >= 400) {
      return toolError(`webhook-dispatch-failed: ${result.code} ${JSON.stringify(result.body)}`);
    }
    const answer = result.status === "ignored"
      ? { status: result.status, reason: result.reason }
      : { status: result.status };
    return { content: [{ type: "text", text: JSON.stringify(answer) }] };
  },
);

/** What `get_deploy_posture` serves: the posture plus the SelfDeploy record (null when none or unreadable). */
type DeployPostureReport = DeployPosture & { selfDeploy: SelfDeployRecord | null };

export const GET_DEPLOY_POSTURE_DESCRIPTION =
  "Returns the current deploy posture: selfDeploy (the SelfDeploy record: deployId, phase, target, requestedBy, times, reason; null when none or unreadable), whether autoDeploy is on, the watched repo/branch, running vs head commit, deploy hold and in-flight state, runner channel image and commit, and a mergeCost field summarising the landing cost of a merge (deploy+image / image / none). Use this before filing or merging to understand the blast radius.";

export const GetDeployPostureArgsSchema = z.object({});

export const getDeployPostureTool = tool(
  { description: GET_DEPLOY_POSTURE_DESCRIPTION, input: GetDeployPostureArgsSchema, role: "user", operation: "read" },
  async (ctx): Promise<ToolResponse> => {
    // No defaultImage passed: getDeployPosture's own fallback re-derives it from
    // process.env the same way config.sessionImage was computed at boot (AII-711) — a
    // Restate handler has no per-request injection the way handleMcpRequest did.
    const posture = await getDeployPosture({});
    // Additive: an unreadable SelfDeploy object must not take the whole posture down, so it reads as null.
    let selfDeploy: SelfDeployRecord | null = null;
    try {
      selfDeploy = (await ctx.objectClient(SelfDeploy, selfDeployKey()).status()).deploy;
    } catch (err) {
      if (restate.internal.isSuspendedError(err)) throw err;
    }
    const result: DeployPostureReport = { ...posture, selfDeploy };
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const START_DEPLOY_DESCRIPTION =
  "Start a self-deploy of this orchestrator to the build of the head of `branch` (the published image, or with the option buildOnFly a build on Fly first) (testing | main) (admin role, or the control plane's deploy-scoped token). Args: branch, requestedBy (1..200 characters). Returns { deployId, commit, image, alreadyActive }. Shared SelfDeploy.status is read first: during draining, applying or verifying, returns the active deploy immediately with alreadyActive true without calling SelfDeploy.start. Otherwise calls SelfDeploy.start, which retains its alreadyActive race check. A refusal is one fixed code as the error text: image-not-published, head-unknown or not-configured. Progress is get_deploy_posture's selfDeploy record.";

/** The SelfDeploy object key: the same fallback as createSelfDeployIngressClient, so the tool and the admin routes address one object. */
const selfDeployKey = (): string => process.env.FLY_APP_NAME ?? "orchestrator";

export const StartDeployArgsSchema = z.object({ branch: z.enum(["testing", "main"]), requestedBy: z.string().min(1).max(200) }).strict();

export const startDeployTool = tool(
  {
    description: START_DEPLOY_DESCRIPTION,
    input: StartDeployArgsSchema,
    role: "admin",
    grant: "deploy",
    operation: "write",
    auditDetail: (input) => `branch=${input.args.branch}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const client = ctx.objectClient(SelfDeploy, selfDeployKey());
    // Shared status stays available while exclusive apply holds the object.
    const { deploy } = await client.status();
    if (isActiveSelfDeploy(deploy)) {
      const result = { deployId: deploy.deployId, commit: deploy.target.commit, image: deploy.target.image, alreadyActive: true };
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    }
    const result = await client.start(input.args);
    if ("reason" in result) return toolError(result.reason);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  },
);

export const GET_KG_STATUS_DESCRIPTION =
  "Returns the KG refresh rail state: stage (idle | checking | ingest-running | snapshot-landed | awaiting-decision | staging | serving | reverted | failed), the served snapshot stamp, the materialize path the next refresh will stage (rdflib | direct), the last refresh outcome with its gate. In lastRefresh.steps, a held run's kg-snapshot-push step reads held instead of failed; the stored runner record is unchanged. The served stamp falls back to a live read when the last-refresh record carries none. currentRun is the in-flight run only (triggerId, step, decisions, held), or null with no run in flight; decisions is [\"accept\", \"cancel\"] only while the run waits at the decision gate (stage awaiting-decision), or [\"cancel\"] for a blocked hold (held.acceptBlocked), and held carries the snapshot PR, its part table, and the decide-by time. Poll it after `POST /api/kg/refresh`.";

// Type-only client handles: the real definitions are built with dependencies at boot
// (createProductionKgRefreshServices); a client needs only the service name and handler types.
const SelfDeploy: SelfDeployDefinition = { name: "SelfDeploy" } as SelfDeployDefinition;
const KgRepo: KgRepoDefinition = { name: "KgRepo" } as KgRepoDefinition;
const KgRefresh: KgRefreshDefinition = { name: "KgRefresh" } as KgRefreshDefinition;

let kgRefreshToolDeps: KgRefreshToolDeps | null = null;

/**
 * Dependencies for `set_kg_graph_source` (AII-1974), bound in src/index.ts. Unlike the
 * refresh handlers above these are present even when no KG source repo is configured: the
 * Stardog image starts its sidecar through the switch.
 */
export interface KgGraphSourceToolDeps {
  /** The Stardog client's one real query. Each try is billed; the Restate step repeats it. */
  countTriples(): Promise<number>;
  /** Counts triples in every named graph. Each call is one billed Stardog query. */
  countTriplesPerGraph(): Promise<{ db: string; graphs: { graph: string; triples: number }[] }>;
  /** Writes the `kg_graph_source` row. Called inside a journaled step; the row no longer selects serving behavior. */
  saveGraphSource(source: KgGraphSource): void;
  /** Restarts the sidecar (starting it if it did not start at boot) and ensures a probed provider exists. */
  restartSidecar(): Promise<void>;
  /** True unless the image carries the `/app/kg/.base-only` marker. The image is the only source selector. */
  sidecarGraphPresent(): boolean;
  /** True when the image includes query code with a Stardog store. */
  stardogQueryCodePresent(): boolean;
  /** The effective source for the log line: `isRemoteKgStore()`, not the raw row. Defaults to the real test. */
  effectiveSource?(): KgGraphSource;
  /** Pause between test tries in production; 0 in tests. */
  testPauseMs: number;
  /** The test step's total budget. Defaults to the production 6 minutes; a test shortens it. */
  testMaxRetryDurationMs?: number;
  /** One sanitized line per switch; never receives a value. Defaults to `console.log`. */
  log?(from: KgGraphSource, to: KgGraphSource, ok: boolean): void;
}

let kgGraphSourceToolDeps: KgGraphSourceToolDeps | null = null;

export function setKgGraphSourceToolDeps(deps: KgGraphSourceToolDeps | null): void {
  kgGraphSourceToolDeps = deps;
}

/**
 * Set once at boot (src/index.ts's main()) from `createProductionKgRefreshServices`. The tools
 * service stays setter-based, like `setProviderRegistry`, until AII-888. Unset (KG_SOURCE_REPO
 * absent, tests) leaves both kg-refresh handlers answering "not configured".
 */
export function setKgRefreshToolDeps(deps: KgRefreshToolDeps | null): void {
  kgRefreshToolDeps = deps;
}

/** Maps the in-flight workflow step onto the stage vocabulary `get_kg_status` has always used. */
export function kgStageForStep(step: string | null): KgRefreshStage {
  if (step === null || step === "reserve" || step === "dispatch") return "checking";
  if (step === "await-progress" || step === "cancelling" || step === "dry-run-report") return "ingest-running";
  if (step === "decision" || step === "held") return "awaiting-decision";
  // `resume` is a decided hold's run: it merges, or closes the held PR.
  if (step === "merge" || step === "delete-branch" || step === "resume") return "snapshot-landed";
  // fetch, stage, swap, verify, revert, persist, close-row, outcome, settled, and the
  // short-lived terminal steps (failed, closed, no-new-data) whose marker is about to clear.
  return "staging";
}

/**
 * Maps the in-flight runner step onto a stage (AII-1134). Full table (id x status):
 *   clone, kg-scope-reconcile, dependency-auth, clone-code-repo,
 *   clone-secondary-repos, kg-tracker-data -> checking, for every status
 *   kg-ingest                              -> ingest-running, for every status
 *   kg-snapshot-push                       -> snapshot-landed when passed; ingest-running otherwise
 *   any other id                           -> ingest-running (the runner phase is in flight)
 */
export function kgStageForRunnerStep(id: string, status: StepStatus): KgRefreshStage {
  switch (id) {
    case "clone":
    case "kg-scope-reconcile":
    case "dependency-auth":
    case "clone-code-repo":
    case "clone-secondary-repos":
    case "kg-tracker-data":
      return "checking";
    case "kg-ingest":
      return "ingest-running";
    case "kg-snapshot-push":
      return status === "passed" ? "snapshot-landed" : "ingest-running";
    default:
      return "ingest-running";
  }
}

const REVERT_GATES = new Set(["answers", "vectors", "canary", "stamp"]);

export const DECIDE_KG_REFRESH_DESCRIPTION =
  "Decide the current KG refresh (admin role). Acts only on the run KgRepo reports in flight; a past run cannot be decided. A snapshot held at the decision gate is a KgRepo record, not a running workflow: `accept` lands it and `cancel` drops it, each as a new KgRefresh run. Pass `triggerId` (the held run's trigger id from get_kg_status) to decide only that hold; a hold that is gone or replaced answers no-decision-open. When no decision is open, `accept` answers no-decision-open and `cancel` stops the run in flight through the cancel signal. `accept` on a blocked hold answers accept-blocked. A second accept answers no-decision-open (the hold is marked decided). A `cancel` after an accept stops the run until the merge starts and answers past-merge from then on (the merge is the point of no return; the run finishes). With no run in flight the answer is no-refresh-in-flight.";

export const decideKgRefreshTool = tool(
  {
    description: DECIDE_KG_REFRESH_DESCRIPTION,
    input: z.object({
      action: z.enum(["accept", "cancel"]).describe("accept lands the held snapshot; cancel drops it (or stops the run when no decision is open)."),
      triggerId: z.string().min(1).optional().describe("The trigger id of the hold being decided, as get_kg_status shows it. Omit to decide the current hold."),
    }),
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const reply = (value: unknown): ToolResponse => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
    const toolDeps = kgRefreshToolDeps;
    if (!toolDeps) return toolError("KG refresh is not configured");
    const repo = ctx.objectClient(KgRepo, toolDeps.kgSourceRepo);
    if ((await repo.status()) == null) return toolError("no-refresh-in-flight");
    const { action, triggerId: heldTrigger } = input.args;
    const actor = auditActor(input.caller, input.caller.kind === "system" ? "system" : "unknown");
    try {
      await repo.decide({ action, actor, ...(heldTrigger !== undefined ? { triggerId: heldTrigger } : {}) });
      return reply({ decided: action });
    } catch (err) {
      if (!(err instanceof restate.TerminalError) || err.code !== 409) throw err;
      if (err.message === "accept-blocked") return toolError("accept-blocked");
      if (err.message !== "no-decision-open") throw err;
    }
    // A caller that named a hold meant that hold only: never fall back to whatever runs now.
    if (action === "accept" || heldTrigger !== undefined) return toolError("no-decision-open");
    // No decision is open, so `cancel` stops the run in flight. Read it again: an accept may have resumed it as a new run.
    const current = await repo.status();
    if (current == null) return toolError("no-refresh-in-flight");
    if (current.held) {
      // The hold was stored after the first decide: the run has ended, so only the decision door can stop it.
      try {
        await repo.decide({ action: "cancel", actor, triggerId: current.triggerId });
      } catch (err) {
        if (err instanceof restate.TerminalError && err.code === 409) return toolError("no-decision-open");
        throw err;
      }
      return reply({ cancelled: true });
    }
    try {
      await ctx.workflowClient(KgRefresh, current.triggerId).cancel({ reason: "operator_cancelled" });
    } catch (err) {
      if (err instanceof restate.TerminalError && err.code === 409 && err.message === "past-merge") return toolError("past-merge");
      // The run finished between the status read and the signal.
      if (err instanceof restate.TerminalError && (err.code === 404 || err.code === 409)) {
        // A gate run that stored its hold and ended in between left a hold, not nothing (AII-1493): the decision door stops it.
        const after = await repo.status();
        if (after?.held) {
          try {
            await repo.decide({ action: "cancel", actor, triggerId: after.triggerId });
          } catch (decideErr) {
            if (decideErr instanceof restate.TerminalError && decideErr.code === 409) return toolError("no-decision-open");
            throw decideErr;
          }
          return reply({ cancelled: true });
        }
        return toolError("no-refresh-in-flight");
      }
      throw err;
    }
    // A kill after the signal may have reopened a hold the signal never reached: the decision door stops it.
    const reopened = await repo.status();
    if (reopened?.held) {
      try {
        await repo.decide({ action: "cancel", actor, triggerId: reopened.triggerId });
      } catch (err) {
        if (err instanceof restate.TerminalError && err.code === 409) return toolError("no-decision-open");
        throw err;
      }
    }
    return reply({ cancelled: true });
  },
);

function kgStageFromLastRefresh(last: KgRefreshStatus["lastRefresh"]): KgRefreshStage {
  if (!last) return "idle";
  if (last.ok) return "serving";
  const gate: string | undefined = last.gate;
  if (gate && REVERT_GATES.has(gate)) return "reverted";
  if (gate === "ingest-needed") return "idle";
  return "failed";
}

export const GetKgStatusArgsSchema = z.object({});

/** Less than the control plane's 10 s limit per tool call. The sidecar call itself is not stopped. */
export const SERVED_STAMP_READ_TIMEOUT_MS = 5_000;

export const getKgStatusTool = tool(
  { description: GET_KG_STATUS_DESCRIPTION, input: GetKgStatusArgsSchema, role: "user", operation: "read" },
  async (ctx): Promise<ToolResponse> => {
    const toolDeps = kgRefreshToolDeps;
    if (!toolDeps) {
      const unconfigured: GetKgStatusAnswer = { error: "KG refresh is not configured" };
      return { structuredContent: unconfigured, content: [{ type: "text", text: JSON.stringify(unconfigured, null, 2) }] };
    }
    const inFlight = await ctx.objectClient(KgRepo, toolDeps.kgSourceRepo).status();
    const flyProfile = await ctx.objectClient(FlyMachineProfile, "kg-refresh").get();
    const storedLastRefresh = toolDeps.readStatusRecord();
    const lastRefresh: KgRefreshStatus["lastRefresh"] = storedLastRefresh?.held === true && storedLastRefresh.steps
      ? {
          ...storedLastRefresh,
          steps: storedLastRefresh.steps.map((step) =>
            step.id === "kg-snapshot-push" && step.status === "failed"
              ? { ...step, status: "held" }
              : step),
        }
      : storedLastRefresh;
    let recordStamp = lastRefresh ? (lastRefresh.ok ? lastRefresh.stampAfter : lastRefresh.stampBefore) : null;
    if (!recordStamp) {
      // A failure before the rail leaves no stamp on the record while a graph still serves.
      recordStamp = await ctx.run("read-served-stamp", async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            toolDeps.readServedStamp(),
            new Promise<null>((resolve) => {
              timer = setTimeout(() => resolve(null), SERVED_STAMP_READ_TIMEOUT_MS);
            }),
          ]);
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
        }
      });
    }
    let stage: KgRefreshStage;
    let runnerStep: KgRefreshStatus["runnerStep"];
    let currentRun: KgRefreshStatus["currentRun"] = null;
    if (inFlight === null || inFlight === undefined) {
      stage = kgStageFromLastRefresh(lastRefresh);
    } else {
      if (inFlight.held) {
        // A hold is a `KgRepo` record: no run is in flight, so there is no workflow to read.
        const held = inFlight.held;
        currentRun = {
          triggerId: inFlight.triggerId,
          step: "decision",
          decisions: held.acceptBlocked ? ["cancel"] : ["accept", "cancel"],
          held: { ...held, snapshotPrUrl: held.snapshotPr === null ? null : `https://github.com/${toolDeps.kgSourceRepo}/pull/${held.snapshotPr}` },
        };
        stage = "awaiting-decision";
      } else {
        try {
          const wf = await ctx.workflowClient(KgRefresh, inFlight.triggerId).status();
          currentRun = { triggerId: inFlight.triggerId, step: wf.step, decisions: [], held: null };
          if (wf.runnerStep) {
            runnerStep = { id: wf.runnerStep.id, status: wf.runnerStep.status as StepStatus };
            stage = kgStageForRunnerStep(runnerStep.id, runnerStep.status);
          } else {
            stage = kgStageForStep(wf.step);
          }
        } catch (err) {
          // A retained-but-finished or unreachable workflow: the marker is the truth.
          if (!kgStatusFallbackLogged) {
            kgStatusFallbackLogged = true;
            console.warn(`[kg-refresh] workflow status unavailable for ${inFlight.triggerId}; reporting ingest-running: ${String(err)}`);
          }
          stage = "ingest-running";
        }
      }
    }
    const restateKey = inFlight?.triggerId ?? lastRefresh?.dispatchId;
    const flyCfg = mcpAdminConfig();
    const flyConfigured = !!(flyCfg.flySessionsToken && flyCfg.flySessionsApp);
    const kgSetting = getKgExecutionMode(flyConfigured);
    const kgBackend = resolveKgBackend(getRunnerMode().mode, kgSetting, flyConfigured);
    // The effective backend's profile; local-docker has none.
    let runProfile: { backend: RunProfileBackend; config: unknown; source: "profile" | "default" } | undefined;
    if (isRunProfileBackend(kgBackend.mode)) {
      const view = kgBackend.mode === "fly-machines"
        ? flyProfile
        : await ctx.objectClient(RUN_PROFILE_OBJECTS["github-actions"], "kg-refresh").get();
      if (view) runProfile = { backend: kgBackend.mode, config: view.config, source: view.source };
    }
    const result: KgRefreshStatus = {
      running: inFlight !== null && inFlight !== undefined,
      deployHeld: toolDeps.isDeployHeld(),
      kgDegraded: isKgDegraded(),
      ...sidecarHealthFields(),
      servedStamp: recordStamp ?? null,
      lastRefresh,
      stage,
      currentRun,
      ...(runnerStep ? { runnerStep } : {}),
      materialize: getKgMaterializeDirect().enabled ? "direct" : "rdflib",
      executionMode: { effective: kgBackend.mode, source: kgBackend.source, setting: kgSetting.mode },
      ...(runProfile ? { runProfile } : {}),
      ...(flyProfile ? { flyMachine: { ...flyProfile.config, source: flyProfile.source } } : {}),
      restate: restateKey ? { service: "KgRefresh", key: restateKey } : null,
    };
    const answer: GetKgStatusAnswer = result;
    return { structuredContent: answer, content: [{ type: "text", text: JSON.stringify(answer, null, 2) }] };
  },
);

let kgStatusFallbackLogged = false;

const REVIEW_FIX_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REVIEW_FIX_ID_MAX_LENGTH = 128;
const ReviewFixIdSchema = z
  .string()
  .min(1)
  .max(REVIEW_FIX_ID_MAX_LENGTH)
  .regex(REVIEW_FIX_ID_PATTERN);

const ReviewFixCursorSchema = z.object({
  producerId: ReviewFixIdSchema,
  sequence: z.number().int().nonnegative().safe(),
});

const ReviewFixAttemptArgsSchema = z.object({
  attemptId: ReviewFixIdSchema,
});

const ReviewFixActivityArgsSchema = z.object({
  attemptId: ReviewFixIdSchema,
  pageSize: z.number().int().min(1).max(500).optional(),
  cursor: ReviewFixCursorSchema.optional(),
});

type ReviewFixReadFacade = Pick<ReviewFixAttemptsFacade, "getAttempt" | "getActivity">;

let reviewFixAttemptsFacade: ReviewFixReadFacade | null = null;

export function setReviewFixAttemptsFacade(facade: ReviewFixReadFacade | null): void {
  reviewFixAttemptsFacade = facade;
}

function reviewFixCaller(input: { caller: { role: AccessRole | null; email: string | null } }) {
  return { role: input.caller.role ?? "user", email: input.caller.email };
}

export const GET_REVIEW_FIX_ATTEMPT_DESCRIPTION =
  "Returns one Restate review-fix attempt detail by attemptId: owner, execution, deadline, pending feedback, snapshot, state, evidenceComplete, terminationConfirmed, cycle summaries, and nullable snapshot-validated invocation attribution. Admin read.";

export const getReviewFixAttemptTool = tool(
  {
    description: GET_REVIEW_FIX_ATTEMPT_DESCRIPTION,
    input: ReviewFixAttemptArgsSchema,
    role: "admin",
    operation: "read",
  },
  async (_ctx, input): Promise<ToolResponse> => {
    if (!reviewFixAttemptsFacade) {
      return { content: [{ type: "text", text: JSON.stringify({ status: "unavailable" }, null, 2) }] };
    }
    const result = await reviewFixAttemptsFacade.getAttempt(input.args.attemptId, reviewFixCaller(input));
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const GET_REVIEW_FIX_ACTIVITY_DESCRIPTION =
  "Returns one page of stored Restate review-fix activity for an attempt. Args: attemptId, optional pageSize 1..500 (default 100), optional cursor { producerId, sequence }. Admin read.";

export const getReviewFixActivityTool = tool(
  {
    description: GET_REVIEW_FIX_ACTIVITY_DESCRIPTION,
    input: ReviewFixActivityArgsSchema,
    role: "admin",
    operation: "read",
  },
  async (_ctx, input): Promise<ToolResponse> => {
    if (!reviewFixAttemptsFacade) {
      return { content: [{ type: "text", text: JSON.stringify({ status: "unavailable" }, null, 2) }] };
    }
    const result = await reviewFixAttemptsFacade.getActivity(
      input.args.attemptId,
      { cursor: input.args.cursor, pageSize: input.args.pageSize ?? 100 },
      reviewFixCaller(input),
    );
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const LIST_OPEN_PULLS_DESCRIPTION =
  "One entry per open PR in every mapped repository. Returns a JSON array. GitHub lists are cached for 60 s; a failed refresh serves the last good repository copy only while it is less than 5 minutes old, otherwise the whole call fails. workflow is absent when the orchestrator has no verdict; workflow.state is active when work remains and settled when it does not. Times are epoch ms. Read.";

export const listOpenPullsTool = tool(
  {
    description: LIST_OPEN_PULLS_DESCRIPTION,
    input: z.object({}),
    role: "user",
    operation: "read",
  },
  async (ctx): Promise<ToolResponse> => {
    const entries = await ctx.run("list-open-pulls", () => listOpenPulls(), { maxRetryAttempts: 1 });
    return { content: [{ type: "text", text: JSON.stringify(entries) }] };
  },
);

export const LIST_ISSUE_STATUSES_DESCRIPTION =
  "Returns a JSON array with one entry per in-scope issue: open issues matching the pickup query in any state, plus merged and failed issues from the last 7 days. States: ready, planning, awaiting-approval, plan-approved, implementing, pr-ready, merged, failed, unknown. changedAt is the tracker's last-updated time, or a newer job time when there is one (epoch ms). Breaker parks mark nonmerged issues failed; jobs supply missing failure phase and newer changedAt. Tracker reads are cached for 60 s; a failed refresh serves the last good team copy only while it is less than 5 minutes old, otherwise the whole call fails. Linear and filesystem never report awaiting-approval. Read.";

export const listIssueStatusesTool = tool(
  {
    description: LIST_ISSUE_STATUSES_DESCRIPTION,
    input: z.object({}),
    role: "user",
    operation: "read",
  },
  async (ctx): Promise<ToolResponse> => {
    const entries = await ctx.run("list-issue-statuses", () => listIssueStatuses({
      providerFor: (m) => providerRegistryForTools().forMapping(m),
      now: Date.now,
    }), { maxRetryAttempts: 1 });
    return { content: [{ type: "text", text: JSON.stringify(entries) }] };
  },
);

export const LIST_JOB_ACCOUNTING_DESCRIPTION =
  "Returns one page of finished-job accounting records, oldest change first: dispatch id, phase, status, conclusion, lifecycle owner, times, changedAt, issue, PR, pushed SHAs, every model invocation (kind, turns, duration in milliseconds, the number of stored per-request usage rows as requests, tokens, cost, cost status, attempts) and compute (backend, size, start, stop). Each invocation's kind, turns, durationMs and requests are null when the stored value is absent or of the wrong type. A kind is one of plan, plan-study, plan-check, implement, post-push-fix, in-loop-review, post-mortem, post-push:<reviewer id> or roll-up:<reviewer id>. The per-request usage rows themselves are never served. A job that changes after it was served (a second terminal write, a late review conclusion, a late invocation row) is served again with a newer changedAt: the newest copy of a job replaces older ones. usage is reported only when the runner's invocation list arrived whole, partial when some invocation rows exist without that, unknown when none exist. Args: optional cursor { changedAt, dispatchId }, optional pageSize 1..200 (default 100), optional includeUnsettled (boolean; also serves jobs that changed in the last 10 minutes — only for a caller about to lose the orchestrator; such records may still change and are replaced by changedAt). Returns records, nextCursor, oldestRetainedCompletedAt (information only) and prunedThrough ({ changedAt, dispatchId } of the newest finished job pruned, or null). Without includeUnsettled a record is returned 10 minutes after its last change. Read.";

export const listJobAccountingTool = tool(
  {
    description: LIST_JOB_ACCOUNTING_DESCRIPTION,
    input: JobAccountingArgsSchema,
    role: "user",
    operation: "read",
  },
  async (_ctx, input): Promise<ToolResponse> => {
    const page = listJobAccounting({
      cursor: input.args.cursor,
      pageSize: input.args.pageSize,
      includeUnsettled: input.args.includeUnsettled,
    });
    // Compact, to keep the page small. A full page can still pass the consumer's 2 MiB limit; it halves the page size.
    return { content: [{ type: "text", text: JSON.stringify(page) }] };
  },
);

const KG_TOOL_DESCRIPTIONS: Record<string, string> = {
  kg_hybrid_search: "Hybrid (lexical + vector) search over the knowledge graph. Falls back to lexical-only when embeddings are degraded (see get_tenant_health's kgDegraded).",
  kg_search: "Lexical search over the knowledge graph.",
  kg_semantic_search: "Vector similarity search over the knowledge graph.",
  kg_neighbors: "Returns the immediate neighbors of a graph node by IRI.",
  kg_path: "Returns a path between two graph nodes by IRI.",
  kg_provenance: "Returns the provenance (source commit/file) of a graph node by IRI.",
  kg_repo_history:
    "Returns a repository's commits and merged PRs. Args: repo, and optionally branch, since, until, pr, kind, limit.",
};

/** The open argument record every `kg_*` tool accepts: each sidecar tool validates its own fields. */
export const KgToolArgsSchema = z.record(z.string(), z.unknown());

/**
 * Builds one Restate handler per `kg_*` tool name. Each forwards its raw `args` to
 * `SidecarMemoryProvider.callKgTool` (src/kg-provider.ts) — the non-streaming counterpart
 * to the HTTP-response-writing `proxyCall` src/mcp.ts used before AII-711 — after the same
 * `KG_TOOL_CAPABILITY` gate `/mcp` used to run itself. Absent a configured provider or an
 * unsupported capability, the handler answers `isError` with the same wording `/mcp` always
 * has, rather than the JSON-RPC `-32601` envelope that wording used to travel in: a Restate
 * tool's response is always `{ content, isError }` (the `tool()` wrapper's fixed contract),
 * never a top-level JSON-RPC `error`.
 */
function kgTool(name: string) {
  return tool(
    { description: KG_TOOL_DESCRIPTIONS[name] ?? name, input: KgToolArgsSchema, role: "user", operation: "read" },
    async (_ctx, input): Promise<ToolResponse> => {
      const provider = getKgMemoryProvider();
      if (!provider) {
        return { isError: true, content: [{ type: "text", text: "no memory provider is configured" }] };
      }
      const capKey = KG_TOOL_CAPABILITY[name];
      if (capKey !== undefined && !provider.capabilities[capKey]) {
        return { isError: true, content: [{ type: "text", text: `Tool not supported by this memory provider: ${name}` }] };
      }
      const outcome = await provider.callKgTool(name, input.args);
      if (!outcome.ok) {
        return { isError: true, content: [{ type: "text", text: outcome.error }] };
      }
      const structuredContent = name === "kg_hybrid_search" ? kgSearchAnswerFromSidecar(outcome.result) : undefined;
      return {
        content: [{ type: "text", text: JSON.stringify(outcome.result, null, 2) }],
        ...(structuredContent === undefined ? {} : { structuredContent }),
      };
    },
  );
}

export const kgHybridSearch = kgTool("kg_hybrid_search");
export const kgSearch = kgTool("kg_search");
export const kgSemanticSearch = kgTool("kg_semantic_search");
export const kgNeighbors = kgTool("kg_neighbors");
export const kgPath = kgTool("kg_path");
export const kgProvenance = kgTool("kg_provenance");
export const kgRepoHistory = kgTool("kg_repo_history");

// ---- Writes (AII-713): moved verbatim off WRITE_TOOLS in src/mcp.ts. Each admin action
// call, its args validation, and its status-to-text mapping are unchanged — only the caller
// (this handler, reached via /mcp, POST /api/tools/<name>, or callToolAsSystem) and the
// audit line (now in tool()'s wrapper, above) moved. `docs/adr/015-...md` amendment.

/**
 * The `AdminConfig` subset the five non-kg-refresh writes need, re-derived from process.env
 * on every call rather than injected — the same "no per-request injection" tradeoff
 * getDeployPostureTool and getTenantHealth already make (both comment on it above). This is
 * deliberately *not* the orchestrator's own `loadConfig()` (src/index.ts): that function logs
 * boot warnings and configures OAuth/Linear auth as a side effect and must run exactly once.
 */
function mcpAdminConfig(): AdminConfig {
  const fly = getFlySessionsConfig();
  return {
    adminAccessCode: effectiveAccessCode(process.env.ADMIN_ACCESS_CODE),
    flySessionsToken: fly.token,
    flySessionsApp: fly.app,
    flySessionsRegion: fly.region,
    githubAppId: process.env.GITHUB_APP_ID ?? "",
    githubAppPrivateKey: process.env.GITHUB_APP_PRIVATE_KEY ?? "",
    notifyWebhookUrl: process.env.NOTIFY_WEBHOOK_URL || null,
    kgSourceRepo: kgRefreshRunRepo(readKgSourceRepo(process.env.KG_SOURCE_REPO)),
  };
}

// One registry for the tools that resolve a project's provider (`add_project`'s
// upsertMappingAction call and `create_issue`'s create call), built the same way the
// orchestrator's own boot-time registry is (src/index.ts) — env config plus a live getMappings()
// closure — and kept as a module singleton so its per-provider caching
// (src/providers/registry.ts) isn't discarded between calls.
let sharedProviderRegistry: ProviderRegistry | null = null;

/**
 * Set once at boot (src/index.ts's main()) to the same `ProviderRegistry` the poll loop, the
 * reconciler and the admin HTTP routes share, so `add_project` over MCP invalidates the
 * registry the orchestrator actually reads — the "same as POST /api/mappings" claim in the
 * tool's description holds only when it is the same instance — and `create_issue` resolves
 * providers from that same instance. Restate handlers have no
 * per-request injection, hence the setter (same pattern as setKgMemoryProvider). A process
 * that never calls it (tests, a boot that failed before the registry existed) falls back to a
 * local instance so the handler still answers.
 */
export function setProviderRegistry(registry: ProviderRegistry | null): void {
  sharedProviderRegistry = registry;
}

function providerRegistryForTools(): ProviderRegistry {
  return sharedProviderRegistry ?? new ProviderRegistry(providerConfigFromEnv(), () => getMappings());
}

export const TRIGGER_KG_REFRESH_DESCRIPTION =
  "Trigger the KG refresh rail (admin role). Same handler as POST /api/kg/refresh: runs the credential preflight, then dispatches the refresh. Poll get_kg_status afterwards. There is no dry-run and no trigger-time accept: dryRun=true and acceptNewBaseline=true are refused with the error option-removed. A refresh whose snapshot shrinks holds the run at a decision gate (get_kg_status shows it as awaiting-decision, with the snapshot PR and its part table); decide it with decide_kg_refresh.";

export const triggerKgRefreshTool = tool(
  {
    description: TRIGGER_KG_REFRESH_DESCRIPTION,
    input: z.object({
      dryRun: z.boolean().optional().describe("Removed: true is refused with option-removed. Omit it."),
      acceptNewBaseline: z.boolean().optional().describe("Removed: true is refused with option-removed. Decide a held run with decide_kg_refresh."),
      ref: z.string().optional().describe(
        "Dispatch against this branch instead of the KG source repo's default branch (used to run the rail against a PR head).",
      ),
    }),
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const answer = (status: number, body: Record<string, unknown>): ToolResponse =>
      ({ content: [{ type: "text", text: JSON.stringify({ status, body }, null, 2) }] });
    // Refuse before any side effect: zod would strip an unknown key, and a real refresh pushes to the KG repo.
    for (const option of ["dryRun", "acceptNewBaseline"] as const) {
      if (input.args[option] === true) return answer(400, { error: "option-removed", option });
    }
    const toolDeps = kgRefreshToolDeps;
    const deployHeld = await ctx.run("deploy-held", () => toolDeps ? toolDeps.isDeployHeld() : false);
    if (deployHeld) {
      return answer(409, { error: "deploy-in-progress", detail: "a deploy holds the machine; refresh refused" });
    }
    if (!toolDeps || toolDeps.kgSourceRepo === null) {
      return answer(501, { error: "kg-source-repo-not-configured" });
    }
    if (!toolDeps.callbackConfigured()) {
      return answer(422, {
        error: "callback-unconfigured",
        precondition: "callback-unconfigured",
        detail: "runner dispatch requires RUNNER_CALLBACK_BASE_URL and RUNNER_TOKEN_SECRET to be set — dispatching without it would stall the refresh with no way to report completion",
      });
    }
    const hasMapping = await ctx.run("mapping", () => toolDeps.mappingExists());
    if (!hasMapping) {
      if (getBootKgRefreshSource()?.mode === "base") {
        return answer(422, {
          error: "kg-no-projects",
          precondition: "kg-no-projects",
          detail: "add a project; the knowledge graph reads its repositories",
        });
      }
      return answer(422, {
        error: "kg-mapping-not-found",
        precondition: "kg-mapping-not-found",
        detail: `no project mapping found for kgSourceRepo=${toolDeps.kgSourceRepo} — add it at /admin and set dependencyTokenScope=installation`,
      });
    }
    const lowDisk = await ctx.run("disk", () => {
      try {
        return toolDeps.freeBytes() < MIN_FREE_BYTES;
      } catch {
        // statfs failing is not a reason to refuse; disk pressure will surface in staging.
        return false;
      }
    });
    if (lowDisk) {
      return answer(507, { error: "insufficient-storage", detail: `less than ${MIN_FREE_BYTES} bytes free on the volume` });
    }
    const preflightFailure = await ctx.run("preflight", async () => {
      const result = await toolDeps.runPreflight();
      if (result.ok) return null;
      toolDeps.persistPreflightFailure(result);
      return result.results
        .filter((r) => !r.ok)
        .map((r) => `${r.repo} — ${r.grant} — HTTP ${r.status}${r.hint ? ` — ${r.hint}` : ""}`)
        .join("\n");
    }, { maxRetryAttempts: 1 });
    if (preflightFailure !== null) {
      return answer(422, { error: "preflight-failed", precondition: "preflight-failed", detail: preflightFailure });
    }
    const opts = {
      ...(input.args.ref !== undefined ? { kgSourceRef: input.args.ref } : {}),
      actorEmail: input.caller.email ?? undefined,
      trigger: input.caller.kind === "human" ? "manual" as const : "schedule" as const,
    };
    const result = await ctx.objectClient(KgRepo, toolDeps.kgSourceRepo).trigger(opts);
    if ("status" in result) return answer(409, { error: "refresh-in-progress" });
    return answer(202, { refreshing: true, triggerId: result.triggerId });
  },
);

export const SET_RUNNER_MODE_DESCRIPTION =
  "Set the global runner mode (admin role). Same handler as POST /api/runner-mode: forces all new dispatches onto the given execution path.";

export const setRunnerModeTool = tool(
  {
    description: SET_RUNNER_MODE_DESCRIPTION,
    input: z.object({
      mode: z.string().optional().describe(
        "Global runner mode: default restores per-project modes, gha/fly force that execution path, local runs dispatches in local Docker (a developer-machine mode the admin UI does not offer). Validated by the same check as POST /api/runner-mode.",
      ),
    }),
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    if (typeof input.args.mode !== "string") {
      return { content: [{ type: "text", text: JSON.stringify({ status: 400, body: { error: "mode is required" } }, null, 2) }] };
    }
    // The mode set is not repeated here: setRunnerModeAction validates with isRunnerMode, the
    // same check POST /api/runner-mode runs, so the tool answers what the route answers.
    const config = mcpAdminConfig();
    const mode = input.args.mode;
    const result = await ctx.run("set-runner-mode", () => setRunnerModeAction(config, { mode }), { maxRetryAttempts: 1 });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const SET_FLY_MACHINE_PROFILE_DESCRIPTION =
  "Set a pipeline's Fly machine profile (admin role): pipeline (kg-refresh), cpuKind (shared, performance), cpus (1, 2, 4, 8, 16), memoryMb (256-65536), idleTimeoutMs (at least 60000). Given fields merge into the stored profile; the merged result must be valid (performance needs 2048 MB per CPU). Applies to the next run, not one in flight. Returns the profile as { config, source }.";

export const setFlyMachineProfileTool = tool(
  {
    description: SET_FLY_MACHINE_PROFILE_DESCRIPTION,
    input: z.object({
      pipeline: z.string().describe("The pipeline phase whose profile to set, e.g. kg-refresh"),
      cpuKind: z.enum(["shared", "performance"]).optional().describe("CPU kind: shared or performance"),
      cpus: z.number().optional().describe("CPUs: one of 1, 2, 4, 8, 16"),
      memoryMb: z.number().optional().describe("Memory in MB: an integer from 256 to 65536"),
      idleTimeoutMs: z.number().optional().describe("Idle timeout in ms: at least 60000"),
    }),
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const reply = (value: unknown): ToolResponse => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
    const { pipeline, cpuKind, cpus, memoryMb, idleTimeoutMs } = input.args;
    const fields = {
      ...(cpuKind !== undefined ? { cpuKind } : {}),
      ...(cpus !== undefined ? { cpus } : {}),
      ...(memoryMb !== undefined ? { memoryMb } : {}),
      ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    };
    return reply(await runProfileSet(() => ctx.objectClient(FlyMachineProfile, pipeline).set(fields)));
  },
);

/** Runs a run-profile `set`; a 400 comes back as a reply body, as the other set tools do. */
async function runProfileSet(set: () => Promise<unknown>): Promise<unknown> {
  try {
    return await set();
  } catch (err) {
    if (err instanceof restate.TerminalError && err.code === 400) return { status: 400, body: { error: err.message } };
    throw err;
  }
}

export const SET_RUN_PROFILE_DESCRIPTION =
  "Set a pipeline's run profile on one backend (admin role): pipeline (kg-refresh), backend (fly-machines, github-actions) and patch. fly-machines takes cpuKind, cpus, memoryMb, idleTimeoutMs; github-actions takes jobTimeoutMinutes (an integer from 10 to 360). Given fields merge into the stored profile; an unknown field or out-of-range value is refused with 400. Applies to the next run, not one in flight. Returns the profile as { config, source }.";

export const setRunProfileTool = tool(
  {
    description: SET_RUN_PROFILE_DESCRIPTION,
    input: z.object({
      pipeline: z.string().describe("The pipeline phase whose profile to set, e.g. kg-refresh"),
      backend: z.enum(["fly-machines", "github-actions"]).describe("The backend whose profile to set"),
      patch: z.record(z.string(), z.unknown()).describe("Fields to merge, e.g. { jobTimeoutMinutes } for github-actions"),
    }),
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const { pipeline, backend, patch } = input.args;
    const result = await runProfileSet(() => ctx.objectClient(RUN_PROFILE_OBJECTS[backend], pipeline).set(patch));
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const GetModelSettingsArgsSchema = z.object({ backend: modelSettingsBackendSchema }).strict();

export const getModelSettingsTool = tool(
  {
    description: "Read a runner backend’s model settings map, or its default before the first save. Returns two text items: the map as JSON, then {\"allowedKeys\": [...]} naming every key an entry may carry, each with its description, valueType and harness.",
    input: GetModelSettingsArgsSchema,
    role: "user",
    operation: "read",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const settings = await ctx.objectClient(ModelSettingsObject, input.args.backend).get();
    return {
      structuredContent: { backend: input.args.backend, settings } satisfies GetModelSettingsAnswer,
      content: [
        { type: "text", text: JSON.stringify(settings, null, 2) },
        { type: "text", text: JSON.stringify({ allowedKeys: MODEL_SETTING_KEYS }, null, 2) },
      ],
    };
  },
);

const modelSettingsEntrySchema = z.record(z.string(), z.unknown()).nullable();

export const SetModelSettingsArgsSchema = z.object({
  backend: modelSettingsBackendSchema,
  model: z.string().min(1),
  entry: z.union([modelSettingsEntrySchema, z.string()]),
}).strict();

export const setModelSettingsTool = tool(
  {
    description: "Save one model entry for a runner backend; entry accepts an object, null, or JSON text representing an object or null. null removes that model. Returns the full runner map. A save also returns a second text item, {\"results\": {<key>: {status, reason?}}}, with one result per key of the saved entry and one dotted result <key>.<name> for each nested name of codexConfig or turnLimits; a top-level key that contains a dot is refused with 400, because dotted names are reserved for nested results; a removal returns only the map.",
    input: SetModelSettingsArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "write",
    auditDetail: (input) => `backend=${input.args.backend} model=${auditValue(input.args.model)}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const refusal = (status: number, body: { error: string }): ToolResponse => ({
      structuredContent: refusalDetail(status, body),
      content: [{ type: "text", text: JSON.stringify({ status, body }, null, 2) }],
    });
    let entry = input.args.entry;
    if (typeof entry === "string") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(entry);
      } catch {
        return refusal(400, { error: "entry JSON text must be valid JSON representing an object or null." });
      }
      const checked = modelSettingsEntrySchema.safeParse(parsed);
      if (!checked.success) {
        return refusal(400, { error: "entry JSON text must represent an object or null." });
      }
      entry = checked.data;
    }
    let saved: StoredModelSettings;
    try {
      saved = await ctx.objectClient(ModelSettingsObject, input.args.backend).set({ model: input.args.model, entry });
    } catch (err) {
      if (err instanceof restate.TerminalError && err.code === 400) return refusal(400, { error: err.message });
      throw err;
    }
    const mapAnswer = { backend: input.args.backend, settings: saved } satisfies SetModelSettingsAnswer;
    const mapReply = (): ToolResponse => ({
      structuredContent: mapAnswer,
      content: [{ type: "text", text: JSON.stringify(saved, null, 2) }],
    });
    if (entry === null) return mapReply();
    // The set succeeded, so this repeats the object's own check: a result per key of the saved
    // entry, unknown keys reported rather than dropped.
    const checkedEntry = checkModelSettings({ [input.args.model]: entry }, "save");
    if (!checkedEntry.ok) return mapReply();
    const results = checkedEntry.results[input.args.model];
    return {
      structuredContent: { ...mapAnswer, results } satisfies SetModelSettingsAnswer,
      content: [
        ...mapReply().content,
        { type: "text", text: JSON.stringify({ results }, null, 2) },
      ],
    };
  },
);

export const GET_AB_TEST_SHARE_DESCRIPTION =
  "Read a project's A/B test share: how often row 2 gets a new issue, and the number each stage uses. Returns { teamKey, every, stages: { planning, implementation, review } }; `every` is the project number, and each `stages` entry is that stage's number; 2 is 50/50 and 10 is 90/10. A save with `stage` changes one stage, and a save with no `stage` sets all three. An unknown project answers mapping-not-found.";

export const GetAbTestShareArgsSchema = z.object({ teamKey: z.string() }).strict();

export const getAbTestShareTool = tool(
  {
    description: GET_AB_TEST_SHARE_DESCRIPTION,
    input: GetAbTestShareArgsSchema,
    role: "user",
    operation: "read",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const { teamKey } = input.args;
    const known = await ctx.run("ab-test-share-mapping", () => Object.hasOwn(getMappings(), teamKey));
    if (!known) {
      return {
        isError: true,
        structuredContent: refusalDetail(404, { error: "mapping-not-found" }),
        content: [{ type: "text", text: "mapping-not-found" }],
      };
    }
    const shares = await ctx.objectClient(ModelAbTestObject, teamKey).getShares();
    const answer = { teamKey, ...shares };
    return {
      structuredContent: answer satisfies AbTestShareAnswer,
      content: [{ type: "text", text: JSON.stringify(answer, null, 2) }],
    };
  },
);

export const SET_AB_TEST_SHARE_DESCRIPTION =
  "Set a project's A/B test share. With `stage`, `every` is the number of that stage; without `stage`, `every` is the project number and the call sets all three stages. Row 2 gets one new issue in every `every` new issues; 2 is 50/50 and 10 is 90/10. In the answer, `every` is always the project number, and `stages` has the number of each stage. Applies to new issues only; issues that already have a row keep it. An unknown project answers mapping-not-found.";

export const SetAbTestShareArgsSchema = z.object({
  teamKey: z.string(),
  every: z.number().int().min(2).max(10),
  stage: z.enum(STAGE_NAMES).optional(),
}).strict();

export const setAbTestShareTool = tool(
  {
    description: SET_AB_TEST_SHARE_DESCRIPTION,
    input: SetAbTestShareArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "write",
    auditDetail: (input) =>
      `teamKey=${auditValue(input.args.teamKey)} every=${input.args.every}${input.args.stage === undefined ? "" : ` stage=${input.args.stage}`}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const { teamKey, every, stage } = input.args;
    const known = await ctx.run("ab-test-share-mapping", () => Object.hasOwn(getMappings(), teamKey));
    if (!known) {
      return {
        isError: true,
        structuredContent: refusalDetail(404, { error: "mapping-not-found" }),
        content: [{ type: "text", text: "mapping-not-found" }],
      };
    }
    let shares: AbTestShares;
    try {
      shares = await ctx.objectClient(ModelAbTestObject, teamKey)
        .setEvery(stage === undefined ? { every } : { every, stage });
    } catch (err) {
      if (err instanceof restate.TerminalError && err.code === 400) {
        return {
          structuredContent: refusalDetail(400, { error: err.message }),
          content: [{ type: "text", text: JSON.stringify({ status: 400, body: { error: err.message } }, null, 2) }],
        };
      }
      throw err;
    }
    const answer = { teamKey, ...shares };
    return {
      structuredContent: answer satisfies AbTestShareAnswer,
      content: [{ type: "text", text: JSON.stringify(answer, null, 2) }],
    };
  },
);

export const SET_RUNNER_BACKEND_DESCRIPTION =
  "Set a runner backend's deployment-wide settings (admin role): backend (fly-machines, github-actions) and patch. fly-machines takes app and region (a string or null); github-actions takes no fields. Given fields merge into the stored state; an unknown backend or field is refused with 400. No secret is accepted. Returns the stored state.";

export const setRunnerBackendTool = tool(
  {
    description: SET_RUNNER_BACKEND_DESCRIPTION,
    input: z.object({
      backend: z.string().describe("The backend whose settings to set: fly-machines or github-actions"),
      patch: z.record(z.string(), z.unknown()).describe("Fields to merge, e.g. { app, region } for fly-machines"),
    }),
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const reply = (value: unknown): ToolResponse => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
    const { backend, patch } = input.args;
    try {
      return reply(await ctx.objectClient(RunnerBackend, backend).set(patch));
    } catch (err) {
      if (err instanceof restate.TerminalError && err.code === 400) return reply({ status: 400, body: { error: err.message } });
      throw err;
    }
  },
);

export const GET_RUNNER_BACKEND_DESCRIPTION =
  "Returns a runner backend's deployment-wide settings (fly-machines: app, region), or null when none were stored yet.";

export const getRunnerBackendTool = tool(
  {
    description: GET_RUNNER_BACKEND_DESCRIPTION,
    input: z.object({ backend: z.string().describe("The backend to read: fly-machines or github-actions") }),
    role: "user",
    operation: "read",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const reply = (value: unknown): ToolResponse => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
    try {
      return reply(await ctx.objectClient(RunnerBackend, input.args.backend).get());
    } catch (err) {
      if (err instanceof restate.TerminalError && err.code === 400) return reply({ status: 400, body: { error: err.message } });
      throw err;
    }
  },
);

export const SET_PIPELINE_SCHEDULE_DESCRIPTION =
  "Set a pipeline's daily schedule (admin role): pipeline (kg-refresh) and patch { enabled, time, zone }. time is HH:MM, zone an IANA zone name such as America/Denver. Given fields merge into the stored schedule; enabling needs both time and zone. A bad time, bad zone, unknown pipeline or unknown field is refused with 400 naming the field. Returns the stored schedule.";

export const setPipelineScheduleTool = tool(
  {
    description: SET_PIPELINE_SCHEDULE_DESCRIPTION,
    input: z.object({
      pipeline: z.string().describe("The scheduled pipeline, e.g. kg-refresh"),
      patch: z.record(z.string(), z.unknown()).describe("Fields to merge: { enabled?: boolean, time?: \"HH:MM\", zone?: IANA zone }"),
    }),
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const reply = (value: unknown): ToolResponse => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
    const { pipeline, patch } = input.args;
    // PipelineSchedule is bound only with the KG composition; without it there is no service to call.
    if (kgRefreshToolDeps === null) return reply({ status: 501, body: { error: "kg-source-repo-not-configured" } });
    try {
      return reply(await ctx.objectClient(PipelineSchedule, pipeline).set(patch));
    } catch (err) {
      if (err instanceof restate.TerminalError && err.code === 400) return reply({ status: 400, body: { error: err.message } });
      throw err;
    }
  },
);

export const GET_PIPELINE_SCHEDULE_DESCRIPTION =
  "Returns a pipeline's schedule as { pipeline, schedule, nextOccurrence }. schedule is null when none was set and the pipeline has no default; nextOccurrence is the next fire time (ISO), or null when the schedule is off. When no KG source repo is configured the answer carries available: false and a null schedule.";

export const GetPipelineScheduleArgsSchema = z.object({
  pipeline: z.string().describe("The scheduled pipeline, e.g. kg-refresh"),
});

export const getPipelineScheduleTool = tool(
  {
    description: GET_PIPELINE_SCHEDULE_DESCRIPTION,
    input: GetPipelineScheduleArgsSchema,
    role: "user",
    operation: "read",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const { pipeline } = input.args;
    if (kgRefreshToolDeps === null) {
      const unbound: GetPipelineScheduleAnswer = { pipeline, schedule: null, nextOccurrence: null, available: false };
      return { structuredContent: unbound, content: [{ type: "text", text: JSON.stringify(unbound, null, 2) }] };
    }
    const state = await ctx.objectClient(PipelineSchedule, pipeline).get();
    if (!state) {
      const empty: GetPipelineScheduleAnswer = { pipeline, schedule: null, nextOccurrence: null };
      return { structuredContent: empty, content: [{ type: "text", text: JSON.stringify(empty, null, 2) }] };
    }
    const { nextOccurrence, ...schedule } = state;
    const result: GetPipelineScheduleAnswer = { pipeline, schedule, nextOccurrence: nextOccurrence ?? null };
    return { structuredContent: result, content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const importEnvironmentCredentialTool = tool(
  {
    description: "Import the orchestrator environment credential into an account profile without changing stage defaults (admin role).",
    input: z.object({}),
    role: "admin",
    operation: "write",
  },
  async (ctx): Promise<ToolResponse> => {
    let reply;
    try {
      const body = await ctx.run("import-environment-credential", () => importEnvironmentCredential(process.env, createModelProtectedSecrets({ env: process.env })), { maxRetryAttempts: 1 });
      reply = { status: body.result === "created" ? 201 : 200, body };
    } catch (error) {
      if (restate.internal.isSuspendedError(error)) throw error;
      reply = { status: error instanceof restate.TerminalError ? error.code : 500,
        body: { error: error instanceof restate.TerminalError ? error.message : "could not import the environment credential" } };
    }
    return { content: [{ type: "text", text: JSON.stringify(reply, null, 2) }] };
  },
);

export const PAUSE_PROJECT_DESCRIPTION =
  "Pause or resume a project mapping (admin role). Same as the paused update of PATCH /api/mappings/<teamKey>.";

export const pauseProjectTool = tool(
  {
    description: PAUSE_PROJECT_DESCRIPTION,
    input: z.object({
      teamKey: z.string().optional().describe("Team key of the mapping"),
      paused: z.boolean().optional().describe("Whether dispatch for this project should be paused"),
    }),
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    if (typeof input.args.teamKey !== "string" || !input.args.teamKey) {
      return { content: [{ type: "text", text: JSON.stringify({ status: 400, body: { error: "teamKey is required" } }, null, 2) }] };
    }
    if (typeof input.args.paused !== "boolean") {
      return { content: [{ type: "text", text: JSON.stringify({ status: 400, body: { error: "paused is required" } }, null, 2) }] };
    }
    const teamKey = input.args.teamKey;
    const paused = input.args.paused;
    const result = await ctx.run("pause-project", () => pauseProjectAction(teamKey, paused), { maxRetryAttempts: 1 });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const SET_PROJECT_RUN_LIMIT_DESCRIPTION =
  "Set the run limit of a project mapping (admin role). Same as the maxInProgressAiIssues update of PATCH /api/mappings/<teamKey>.";

export const setProjectRunLimitTool = tool(
  {
    description: SET_PROJECT_RUN_LIMIT_DESCRIPTION,
    input: z.object({
      teamKey: z.string().optional().describe("Team key of the mapping"),
      maxInProgressAiIssues: z.number().int().min(1).optional().describe("Maximum parallel AI issues for this project"),
    }),
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    if (typeof input.args.teamKey !== "string" || !input.args.teamKey) {
      return { content: [{ type: "text", text: JSON.stringify({ status: 400, body: { error: "teamKey is required" } }, null, 2) }] };
    }
    if (input.args.maxInProgressAiIssues === undefined) {
      return { content: [{ type: "text", text: JSON.stringify({ status: 400, body: { error: "maxInProgressAiIssues is required" } }, null, 2) }] };
    }
    const teamKey = input.args.teamKey;
    const max = input.args.maxInProgressAiIssues;
    const result = await ctx.run("set-project-run-limit", () => setRunLimitAction(teamKey, max), { maxRetryAttempts: 1 });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const ADD_PROJECT_DESCRIPTION =
  "Create a project mapping (admin role). Refuses a project that already exists with `project-exists: <teamKey>. Use update_project_settings to change it.`; update_project_settings changes an existing project's settings. Same as POST /api/mappings, the mapping upsert behind the admin UI's New project stepper.";

/**
 * Exported so the unit tier can `safeParse` the documented "pass null to reset" contract
 * without going through the Restate ingress (AII-720). The nullable fields here must match
 * `upsertMappingAction`'s null-accepting set exactly (src/admin.ts) — reviewers,
 * trustedReviewAuthors, reviewProcess, and the four caps, branchPrefix, skillsRepo, dependencyTokenScope,
 * and the two sensitive-glob fields.
 */
export const addProjectArgsSchema = z.object({
  teamKey: z.string().optional().describe("Team key, e.g. the Linear team key or Jira project key"),
  owner: z.string().optional().describe("GitHub repo owner/org"),
  repo: z.string().optional().describe("GitHub repo name"),
  defaultBranch: z.string().optional().describe("Base branch PRs are opened against"),
  workflowFile: z.string().optional(),
  maxInProgressAiIssues: z.number().optional(),
  executionMode: z.enum(["github-actions", "fly-machines"]).optional(),
  sessionMode: z.enum(["autonomous", "interactive", "hybrid"]).optional(),
  machineCpuKind: z.enum(["shared", "performance"]).optional(),
  machineCpus: z.number().optional(),
  machineMemoryMb: z.number().optional(),
  planningEnabled: z.boolean().optional(),
  planningWorkflowFile: z.string().optional(),
  autoApprovePlans: z.boolean().optional(),
  autoMerge: z.boolean().optional(),
  extraEnv: z.record(z.string(), z.string()).optional().describe("Passed through to the model process; visible to the agent"),
  provider: z.enum(["anthropic", "bedrock"]).optional(),
  awsRegion: z.string().optional().describe("Required when provider is 'bedrock'"),
  ticketingProvider: z.string().optional(),
  ticketingConfig: z.record(z.string(), z.unknown()).optional(),
  paused: z.boolean().optional(),
  maxTurns: z.number().nullable().optional(),
  maxIterations: z.number().nullable().optional(),
  prDispatchBudget: z.number().nullable().optional(),
  maxJobMinutes: z.number().nullable().optional(),
  branchPrefix: z.string().nullable().optional(),
  skillsRepo: z.string().nullable().optional(),
  referenceRepos: z.array(z.unknown()).optional(),
  sensitiveAddPatterns: z.union([z.string(), z.array(z.string())]).nullable().optional().describe("String or array of glob strings; pass null to reset to the default (none)"),
  sensitiveAllowPatterns: z.union([z.string(), z.array(z.string())]).nullable().optional().describe("String or array of glob strings; pass null to reset to the default (none)"),
  dependencyTokenScope: z.enum(["installation"]).nullable().optional(),
  reviewers: z.array(z.object({
    id: z.string(),
    gates: z.boolean(),
    maxTurns: z.number().int().min(1).max(200).optional().describe(
      "Optional per-reviewer turn cap. Omit to inherit the reviewer default or the review model's turn limit.",
    ),
  })).nullable().optional().describe(
    "Which reviewers run on this project's PRs. A new project starts with the default (gap-analysis and code-review, both gating); pass null for the same default.",
  ),
  trustedReviewAuthors: z.array(z.string()).nullable().optional().describe(
    "Extra GitHub logins trusted as review authors for this project, additive to the built-in trusted authors (ai-implement, ai-implement[bot], and the Claude logins — github-actions[bot] is trusted separately). A new project starts with built-ins only; pass null for the same default.",
  ),
  reviewProcess: z.enum(["ai-implement", "claude-code-review", "claude-code-review-repository-fix", "codex-code-review"]).nullable().optional().describe(
    "The project's review process. Restate coordinates AI-Implement fixes for every project. A new project starts with the default; pass null or \"ai-implement\" for the same default. All review processes apply to every project.",
  ),
});

/**
 * Derived from `addProjectArgsSchema` so a setting added to `add_project` reaches this tool too.
 * Strict at both levels: an unknown or excluded name is refused rather than silently stripped, since
 * silently dropping a mistyped name would tell the agent a change happened when it did not.
 */
export const UpdateProjectSettingsArgsSchema = z.object({
  teamKey: z.string().describe("Team key of the mapping"),
  settings: addProjectArgsSchema
    .omit({
      teamKey: true,
      owner: true,
      repo: true,
      extraEnv: true,
      ticketingProvider: true,
      ticketingConfig: true,
    })
    .extend({
      awsRegion: z.string().nullable().optional().describe("Required when provider is 'bedrock'; pass null to clear it"),
      referenceRepos: z.array(z.unknown()).nullable().optional().describe("Repositories cloned as reference source; pass null to clear them"),
      // The add schema describes a project that does not exist yet; these three settings keep
      // their stored-value wording only on the update surface.
      reviewers: addProjectArgsSchema.shape.reviewers.describe(
        "Which reviewers run on this project's PRs. Omit to keep the stored value; pass null to reset to the default (gap-analysis and code-review, both gating).",
      ),
      trustedReviewAuthors: addProjectArgsSchema.shape.trustedReviewAuthors.describe(
        "Extra GitHub logins trusted as review authors for this project, additive to the built-in trusted authors (ai-implement, ai-implement[bot], and the Claude logins — github-actions[bot] is trusted separately). Omit to keep the stored value; pass null to reset to built-ins only.",
      ),
      reviewProcess: addProjectArgsSchema.shape.reviewProcess.describe(
        "The project's review process. Restate coordinates AI-Implement fixes for every project. Omit to keep the stored value; pass null or \"ai-implement\" for the default. All review processes apply to every project.",
      ),
    })
    .strict()
    .describe("Only the settings this call names change; every other stored value is kept"),
  dryRun: z.boolean().optional().describe("Validate the settings and show the changes without writing"),
}).strict();

function modelAdminDeps() {
  return { agentConfig: createAgentConfigAdminDeps({
    ...mcpAdminConfig(), sessionImage: resolveDefaultRunnerImage(process.env).image,
  }) };
}

export const AddModelAccountArgsSchema = z.object({
  profileId: z.string(), identity: z.string(), agent: z.string(),
  provider: z.string(), authMode: z.string(),
}).strict();

export const UpdateModelAccountArgsSchema = z.object({
  profileId: z.string(),
  identity: z.string().optional(),
  status: z.enum(["active", "disabled", "archived"]).optional(),
}).strict();

export const DeleteModelAccountArgsSchema = z.object({ profileId: z.string() }).strict();

export const SetProjectStageArgsSchema = z.object({
  teamKey: z.string(),
  stage: z.enum(STAGE_NAMES),
  agent: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  fallbackModel: z.string().nullable().optional(),
  fallbackAccountProfileId: z.string().nullable().optional(),
  accountProfileId: z.string().nullable().optional(),
  invocationTimeoutMs: z.number().int().positive().nullable().optional(),
  abTest: z.boolean().optional(),
}).strict();

export const addModelAccountTool = tool(
  {
    description: "Create an active model account profile. No credential values are accepted; use Set key on /admin#models.",
    input: AddModelAccountArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const result = await ctx.run("add-model-account", () =>
      createModelAccountAction(input.args, modelAdminDeps()), { maxRetryAttempts: 1 });
    if (result.status >= 400) {
      return {
        ...toolError(JSON.stringify(result)),
        structuredContent: refusalDetail(result.status, result.body),
      };
    }
    return {
      structuredContent: result.body,
      content: [{ type: "text", text: JSON.stringify(result.body) }],
    };
  },
);

export const updateModelAccountTool = tool(
  {
    description: "Change the name (identity) or the status (active, disabled, archived) of a model account. Every call saves a new revision. disabled and archived stop the account's use: a project stage that uses the account as its own then fails until the account is active again or the stage gets another account. It does not check whether a stage uses the account. It does not remove a stored credential or a ChatGPT plan sign-in.",
    input: UpdateModelAccountArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "write",
    auditDetail: (input) =>
      `profileId=${auditValue(input.args.profileId)} status=${input.args.status ?? "unchanged"}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const { profileId, identity, status } = input.args;
    // An omitted field must be absent: the shared merge copies every key it is given.
    const body = {
      ...(identity === undefined ? {} : { identity }),
      ...(status === undefined ? {} : { status }),
    };
    const result = Object.keys(body).length === 0
      ? { status: 400, body: { error: "nothing to change" } }
      : await ctx.run("update-model-account", () =>
        patchModelAccountAction(profileId, body, modelAdminDeps()), { maxRetryAttempts: 1 });
    if (result.status >= 400) {
      return {
        ...toolError(JSON.stringify(result)),
        structuredContent: refusalDetail(result.status, result.body),
      };
    }
    return {
      structuredContent: result.body as AddModelAccountAnswer,
      content: [{ type: "text", text: JSON.stringify(result.body) }],
    };
  },
);

export const deleteModelAccountTool = tool(
  {
    description: "Delete a model account for ever. Only an archived account that was never used and holds no stored key can be deleted. A refusal with status 409 gives the reason. A refusal with status 404 means that the account does not exist, which is also the answer when a first call did the delete.",
    input: DeleteModelAccountArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "write",
    auditDetail: (input) => `profileId=${auditValue(input.args.profileId)}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const { profileId } = input.args;
    const result = await ctx.run("delete-model-account", () =>
      deleteModelAccountAction(profileId, auditActor(input.caller, "system"), modelAdminDeps()), { maxRetryAttempts: 1 });
    if (result.status >= 400) {
      return {
        ...toolError(JSON.stringify(result)),
        structuredContent: refusalDetail(result.status, result.body),
      };
    }
    return {
      structuredContent: result.body as DeleteModelAccountAnswer,
      content: [{ type: "text", text: JSON.stringify(result.body) }],
    };
  },
);

export const GetProjectStageSettingsArgsSchema = z.object({ teamKey: z.string() }).strict();

export const getProjectStageSettingsTool = tool(
  {
    description: "Read stored project stage settings and safe model account profiles, without resolving defaults.",
    input: GetProjectStageSettingsArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "read",
  },
  async (_ctx, input): Promise<ToolResponse> => {
    const result = (() => {
      const { teamKey } = input.args;
      if (!Object.hasOwn(getMappings(), teamKey)) return null;
      const stored = getProjectStageConfig(teamKey);
      return {
        teamKey,
        agentMode: stored?.config.mode ?? "legacy",
        revision: stored?.revision ?? null,
        ...(stored?.config.stages === undefined ? {} : { stages: stored.config.stages }),
        accounts: listAccountProfiles().map(({ profileId, agent, provider, authMode, status }) =>
          ({ profileId, agent, provider, authMode, status })),
      } satisfies GetProjectStageSettingsAnswer;
    })();
    if (!result) {
      return {
        isError: true,
        structuredContent: refusalDetail(404, { error: "mapping-not-found" }),
        content: [{ type: "text", text: "mapping-not-found" }],
      };
    }
    return {
      structuredContent: result,
      content: [{ type: "text", text: JSON.stringify(result) }],
    };
  },
);

export const GetChatGptPlanStatusArgsSchema = z.object({ profileId: z.string() }).strict();

export const getChatGptPlanStatusTool = tool(
  {
    description: "Read the state of a ChatGPT plan (codex-subscription) account: connected, email, secondsLeft, lastRefresh. connected is false also when the stored record cannot be read. No token is returned.",
    input: GetChatGptPlanStatusArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "read",
  },
  async (ctx, input): Promise<ToolResponse> => {
    const { profileId } = input.args;
    const refuse = (status: number, error: string): ToolResponse =>
      ({ ...toolError(error), structuredContent: refusalDetail(status, { error }) });
    const head = getAccountProfile(profileId);
    if (!head) return refuse(404, "account-profile-not-found");
    if (head.authMode !== "codex-subscription") return refuse(400, "not-a-chatgpt-plan-account");
    // The object call stays outside readPairingStatus, which catches every readState error
    // and so would hide Restate's suspension signal.
    let readState: Parameters<typeof readPairingStatus>[1]["readState"];
    try {
      const state = await ctx.objectClient(chatGptPlanAccount, profileId).lastOutcome();
      readState = async () => state;
    } catch (err) {
      if (restate.internal.isSuspendedError(err)) throw err;
    }
    try {
      const status = await readPairingStatus(profileId, {
        store: () => createModelSessionStore({
          keys: createModelSessionKeyProvider(),
          verifyOwner: () => false,
          authorizeOperator: (operator) => operator === PAIRING_OPERATOR,
          db: () => getDb(),
        }),
        readState,
        now: () => Date.now(),
      });
      const result = { ...status } satisfies ChatGptPlanStatusAnswer;
      return { structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (err) {
      if (restate.internal.isSuspendedError(err)) throw err;
      return toolError("could-not-read-the-status");
    }
  },
);

export const SET_PROJECT_STAGE_DESCRIPTION = "Overlay one project agent stage, preserving other stages and mode, with the admin UI readiness checks. abTest and fallbackAccountProfileId apply only to the implementation, planning and review stages; a project may have more than one stage under test.";

export const setProjectStageTool = tool(
  {
    description: SET_PROJECT_STAGE_DESCRIPTION,
    input: SetProjectStageArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "write",
    auditDetail: (input) => `teamKey=${auditValue(input.args.teamKey)} stage=${input.args.stage}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const { teamKey, stage, ...patch } = input.args;
    const result = await ctx.run("set-project-stage", () =>
      putProjectAgentConfigAction(teamKey, modelAdminDeps(), auditActor(input.caller, "system"), {
        stages: { [stage]: patch },
      }), { maxRetryAttempts: 1 });
    if (result.status >= 400) {
      return {
        isError: true,
        structuredContent: refusalDetail(result.status, result.body),
        content: [{ type: "text", text: JSON.stringify(result) }],
      };
    }
    return {
      structuredContent: result.body,
      content: [{ type: "text", text: JSON.stringify(result.body) }],
    };
  },
);

export const SetProjectAgentModeArgsSchema = z.object({
  teamKey: z.string(),
  mode: z.enum(["configured", "legacy"]),
}).strict();

export const setProjectAgentModeTool = tool(
  {
    description: "Change a project's agent mode to configured or legacy without readiness inspection. Refusals: mapping-not-found, resolution-failed.",
    input: SetProjectAgentModeArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "write",
    auditDetail: (input) => `teamKey=${auditValue(input.args.teamKey)} mode=${input.args.mode}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const result = await ctx.run("set-project-agent-mode", () =>
      setProjectAgentModeAction(input.args.teamKey, input.args.mode, auditActor(input.caller, "system")),
    { maxRetryAttempts: 1 });
    if (!result.ok) return toolError(result.code);
    return { content: [{ type: "text", text: JSON.stringify({ teamKey: result.teamKey, agentMode: result.agentMode }) }] };
  },
);

const CREATION_SETTING_NAME = /^[a-zA-Z][a-zA-Z0-9]{0,63}$/;
const CREATION_SETTINGS_MAX_NAMES = 32;
const CREATION_SETTING_VALUE_MAX = 64;

export const ApplyCreationSettingsArgsSchema = z.object({
  settings: z.record(
    z.string().regex(CREATION_SETTING_NAME),
    z.string().min(1).max(CREATION_SETTING_VALUE_MAX),
  ).meta({ minProperties: 1, maxProperties: CREATION_SETTINGS_MAX_NAMES }).refine(
    (settings) => {
      const count = Object.keys(settings).length;
      return count >= 1 && count <= CREATION_SETTINGS_MAX_NAMES;
    },
    `settings must hold between 1 and ${CREATION_SETTINGS_MAX_NAMES} names`,
  ),
}).strict();

export const applyCreationSettingsTool = tool(
  {
    description: "Applies creation settings the control plane sends when it creates an orchestrator or an admin presses Apply. Returns one result per sent setting name; an unknown name or bad value is unsupported for that name only. Idempotent: a repeated call reports unchanged where the first applied. Refusals are per name, never for the whole call.",
    input: ApplyCreationSettingsArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "write",
    auditDetail: (input) => `names=${Object.keys(input.args.settings).join(",")}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const results = await ctx.run("apply-creation-settings", () =>
      applyCreationSettings(input.args.settings),
    { maxRetryAttempts: 1 });
    return { content: [{ type: "text", text: JSON.stringify({ results }) }] };
  },
);

export const SetProjectExecutionModeArgsSchema = z.object({
  teamKey: z.string(),
  mode: z.enum(["fly-machines", "github-actions"]),
}).strict();

export const setProjectExecutionModeTool = tool(
  {
    description: "Change only a project's execution mode to fly-machines or github-actions. Refusals: mapping-not-found; fly-not-eligible with the eligibility reason. Runs already in flight keep their backend; the next dispatch uses the new mode.",
    input: SetProjectExecutionModeArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "write",
    auditDetail: (input) => `teamKey=${auditValue(input.args.teamKey)} mode=${input.args.mode}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const result = await ctx.run("set-project-execution-mode", () =>
      setProjectExecutionModeAction(mcpAdminConfig(), input.args.teamKey, input.args.mode),
    { maxRetryAttempts: 1 });
    if (!result.ok) {
      return toolError(result.code === "fly-not-eligible" ? `fly-not-eligible: ${result.reason}` : result.code);
    }
    return { content: [{ type: "text", text: JSON.stringify({ teamKey: result.teamKey, executionMode: result.executionMode }) }] };
  },
);

export const addProjectTool = tool(
  {
    description: ADD_PROJECT_DESCRIPTION,
    input: addProjectArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "write",
    auditDetail: (input) => `teamKey=${auditValue(input.args.teamKey ?? "-")}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    // A `service` caller must not send extraEnv: the ingress journals the request before the
    // handler runs, so the value would land in this orchestrator's own journal, and the
    // control plane must never write a runner environment value there. Refuse before the
    // `upsert-mapping` step, so nothing is saved and no workflow sync starts. A human or
    // system caller keeps extraEnv, as before.
    if (input.caller.kind === "service" && input.args.extraEnv !== undefined) {
      return {
        isError: true,
        structuredContent: refusalDetail(400, { error: "extra-env-not-allowed" }),
        content: [{ type: "text", text: "extra-env-not-allowed" }],
      };
    }
    // teamKey/owner/repo/defaultBranch are validated by upsertMappingAction itself (the same
    // 400 text) — no separate pre-check here, unlike the other four writes, whose actions
    // don't validate their own required fields.
    const args = input.args as UpsertMappingBody;
    const config = mcpAdminConfig();
    const registry = providerRegistryForTools();
    // A project this tool already created is refused rather than overwritten: a sparse call
    // would otherwise reset every setting it leaves out. The check reads the mappings table
    // itself, not getMappings(), which drops a row whose tracker configuration it cannot
    // decode. It journals null so a replay restores the same decision. An absent or empty
    // teamKey stays on upsertMappingAction's own 400 path.
    const teamKey = args.teamKey;
    const result = await ctx.run("upsert-mapping", async () => {
      if (typeof teamKey === "string" && teamKey && mappingRowExists(teamKey)) return null;
      return upsertMappingAction(args, config, registry);
    }, { maxRetryAttempts: 1 });
    if (result === null) {
      return {
        isError: true,
        structuredContent: refusalDetail(409, { error: "project-exists" }),
        content: [{ type: "text", text: `project-exists: ${teamKey}. Use update_project_settings to change it.` }],
      };
    }
    if (result.status >= 400) {
      // A save's own 400 stays a plain answer (no isError), as before; the structured
      // refusal is additive.
      return {
        structuredContent: refusalDetail(result.status, result.body),
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
    // Take the five fields by name; the body also holds extraEnv, which must not leave
    // through the structured answer.
    const body = result.body;
    const answer = {
      teamKey: body.teamKey as string,
      owner: body.owner as string,
      repo: body.repo as string,
      defaultBranch: body.defaultBranch as string,
      syncJobId: body.syncJobId as number,
      ...(body.warnings === undefined ? {} : { warnings: body.warnings as string[] }),
    } satisfies AddProjectAnswer;
    return {
      structuredContent: answer,
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  },
);

export const CreateIssueArgsSchema = z.object({
  teamKey: z.string().min(1).max(64),
  title: z.string().min(1).max(200),
  body: z.string().min(0).max(20000),
}).strict();

export const CREATE_ISSUE_DESCRIPTION =
  "Create one top-level issue in a Linear project's team, carrying the pickup label, so the next poll dispatches a job on it (admin role; Linear projects only). Refusals: `mapping-not-found` (unknown teamKey, 404) and `tracker-not-supported` (a Jira or filesystem project, 400). Answers `{ identifier, url }` as `structuredContent` and as JSON text. `pickup-label-case-mismatch` (409): the only usable pickup label differs in case, so no issue is created; fix the label, then retry with a new Idempotency-Key. `label-write-refused` (409): Linear refused to create the pickup label, so no issue is created; add the Linear app to the team's members, then retry with a new Idempotency-Key. A failed create is 'not confirmed': Linear can create the issue and then fail to answer.";

/** The journaled `create-issue` result. An entry journaled before `message` holds the label-case text in `refused`. */
type CreateIssueStep =
  | (CreateIssueAnswer & { refused?: never })
  | { refused: "pickup-label-case-mismatch" | "label-write-refused"; message: string }
  | { refused: string; message?: never };

export const createIssueTool = tool(
  {
    description: CREATE_ISSUE_DESCRIPTION,
    input: CreateIssueArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "write",
    auditDetail: (input) => `teamKey=${auditValue(input.args.teamKey)}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const { teamKey, title, body } = input.args;
    // Read the mappings once, and refuse before resolving a provider or making any tracker call.
    const mappings = getMappings();
    if (!Object.hasOwn(mappings, teamKey)) {
      return {
        isError: true,
        structuredContent: refusalDetail(404, { error: "mapping-not-found" }),
        content: [{ type: "text", text: "mapping-not-found" }],
      };
    }
    const mapping = mappings[teamKey];
    if (mapping.ticketingProvider !== "linear") {
      return {
        isError: true,
        structuredContent: refusalDetail(400, { error: "tracker-not-supported" }),
        content: [{ type: "text", text: "tracker-not-supported" }],
      };
    }
    // The side effect is journaled so a replay does not create a second issue. The label-case and
    // label-write refusals are returned as values; any other throw leaves the step, and the wrapper
    // turns it into `isError` text with no structured answer.
    const created = await ctx.run("create-issue", async (): Promise<CreateIssueStep> => {
      const provider = await providerRegistryForTools().forMapping(mapping);
      if (!provider.createIssue) throw new Error("The project's ticketing provider cannot create an issue");
      try {
        const issue = await provider.createIssue(teamKey, { title, body });
        // Only these two fields leave the step: `id` is internal.
        return { identifier: issue.identifier, url: issue.url };
      } catch (error) {
        if (error instanceof PickupLabelCaseError) return { refused: "pickup-label-case-mismatch", message: error.message };
        if (error instanceof LinearLabelWriteError) return { refused: "label-write-refused", message: error.message };
        throw error;
      }
    }, { maxRetryAttempts: 1 });
    if (created.refused !== undefined) {
      const code = created.message === undefined ? "pickup-label-case-mismatch" : created.refused;
      const remedy = code === "label-write-refused"
        ? " A possible cause: the Linear app is not a member of the team. Add the app to the team's members in Linear, then call again with a new Idempotency-Key. No issue was created."
        : "";
      return {
        isError: true,
        structuredContent: refusalDetail(409, { error: code }),
        content: [{ type: "text", text: `${code}: ${created.message ?? created.refused}${remedy}` }],
      };
    }
    const answer = { identifier: created.identifier, url: created.url } satisfies CreateIssueAnswer;
    return {
      structuredContent: answer,
      content: [{ type: "text", text: JSON.stringify(answer) }],
    };
  },
);

export const UPDATE_PROJECT_SETTINGS_DESCRIPTION =
  "Change only the named settings of a project mapping (admin role). Every setting the call does not name keeps its stored value; null resets a nullable setting to its default. dryRun: true validates the settings and reports the changes with no write. Extra Env, the repository (owner/repo) and the tracker configuration change only on the admin Projects page; read current values with list_projects. Answers { teamKey, dryRun, changed: { <field>: { from, to } } }, plus syncJobId when the change starts a workflow sync. Refusals: no-settings; mapping-not-found; the save's own message for a value it refuses; fly-not-eligible: <reason> when the change would put a project that cannot use Fly on fly-machines.";

/** The changed field names from a successful reply, for the audit line. Never a value. */
function updateProjectSettingsChangedNames(response?: ToolResponse): string[] {
  if (!response || response.isError) return [];
  try {
    const parsed = JSON.parse(response.content[0]?.text ?? "") as { changed?: unknown };
    if (parsed?.changed === null || typeof parsed?.changed !== "object") return [];
    return Object.keys(parsed.changed as Record<string, unknown>);
  } catch {
    return [];
  }
}

export const updateProjectSettingsTool = tool(
  {
    description: UPDATE_PROJECT_SETTINGS_DESCRIPTION,
    input: UpdateProjectSettingsArgsSchema,
    grant: "projects",
    role: "admin",
    operation: "write",
    auditDetail: (input, response) => {
      const names = updateProjectSettingsChangedNames(response);
      return `teamKey=${auditValue(input.args.teamKey)} changed=${names.length ? names.join(",") : "none"} dryRun=${input.args.dryRun === true}`;
    },
  },
  async (ctx, input): Promise<ToolResponse> => {
    const config = mcpAdminConfig();
    const registry = providerRegistryForTools();
    const result = await ctx.run("update-project-settings", () =>
      updateProjectSettingsAction(
        input.args.teamKey,
        input.args.settings as UpdateProjectSettingsPatch,
        input.args.dryRun === true,
        config,
        registry,
      ),
    { maxRetryAttempts: 1 });
    if (!result.ok) {
      const refuse = (status: number, error: string, text: string): ToolResponse =>
        ({ ...toolError(text), structuredContent: refusalDetail(status, { error }) });
      switch (result.code) {
        case "fly-not-eligible": return refuse(409, result.code, `fly-not-eligible: ${result.reason}`);
        case "invalid": return refuse(400, result.error, result.error);
        case "mapping-not-found": return refuse(404, result.code, result.code);
        case "no-settings": return refuse(400, result.code, result.code);
      }
    }
    const answer = {
      teamKey: result.teamKey,
      dryRun: result.dryRun,
      changed: result.changed,
      ...(result.syncJobId !== undefined ? { syncJobId: result.syncJobId } : {}),
    } satisfies UpdateProjectSettingsAnswer;
    return {
      structuredContent: answer,
      content: [{ type: "text", text: JSON.stringify(answer) }],
    };
  },
);

export const TRIGGER_WORKFLOW_SYNC_DESCRIPTION =
  "Trigger a workflow-template sync for a project (admin role). Same as POST /api/mappings/<teamKey>/sync-workflows.";

export const triggerWorkflowSyncTool = tool(
  {
    description: TRIGGER_WORKFLOW_SYNC_DESCRIPTION,
    input: z.object({
      teamKey: z.string().optional().describe("Team key of the mapping"),
    }),
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    if (typeof input.args.teamKey !== "string" || !input.args.teamKey) {
      return { content: [{ type: "text", text: JSON.stringify({ status: 400, body: { error: "teamKey is required" } }, null, 2) }] };
    }
    const config = mcpAdminConfig();
    const teamKey = input.args.teamKey;
    const result = await ctx.run("trigger-workflow-sync", () => triggerWorkflowSyncAction(config, teamKey), { maxRetryAttempts: 1 });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const CLEAR_DISPATCH_DEDUP_DESCRIPTION =
  "Clear a dedup entry so the issue can be re-dispatched (admin role). Same as DELETE /api/dedup/<issueId>.";

export const clearDispatchDedupTool = tool(
  {
    description: CLEAR_DISPATCH_DEDUP_DESCRIPTION,
    input: z.object({
      issueId: z.string().optional().describe("The tracker issue id (not the human identifier) of the dedup entry"),
    }),
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    if (typeof input.args.issueId !== "string" || !input.args.issueId) {
      return { content: [{ type: "text", text: JSON.stringify({ status: 400, body: { error: "issueId is required" } }, null, 2) }] };
    }
    const issueId = input.args.issueId;
    const result = await ctx.run("clear-dedup-entry", () => clearDedupEntryAction(issueId), { maxRetryAttempts: 1 });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

// The "did the backend run end" rule is `confirmAdmissionTerminated` (src/index.ts), which needs
// the orchestrator's AppConfig; tools.ts cannot import index.ts, so main() injects it here (same
// pattern as setProviderRegistry). Unset (tests, a failed boot) means nothing is ever confirmed.
type AdmissionTerminationCheck = (candidate: StaleAdmissionCandidate) => Promise<boolean>;
let admissionTerminationCheck: AdmissionTerminationCheck | null = null;

export function setAdmissionTerminationCheck(check: AdmissionTerminationCheck | null): void {
  admissionTerminationCheck = check;
}

export const LIST_DISPATCH_RESERVATIONS_DESCRIPTION =
  "Lists every held (unreleased) dispatch reservation: dispatch id, team, issue identifier, phase, backend, lifecycle owner, age in seconds, and the status and conclusion of its job row (null when none). These are the rows a self-deploy drain waits on. Pair with release_dispatch_reservation to free a stuck one.";

export const listDispatchReservationsTool = tool(
  { description: LIST_DISPATCH_RESERVATIONS_DESCRIPTION, input: z.object({}), role: "user", operation: "read" },
  async (): Promise<ToolResponse> => {
    const result = listHeldReservations().map(({ ageMs, ...rest }) => ({ ...rest, ageSeconds: Math.round(ageMs / 1000) }));
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const RELEASE_DISPATCH_RESERVATION_DESCRIPTION =
  "Release a stuck dispatch reservation (admin role), with reason 'cancelled'. Without force it releases only when the backend run is confirmed ended (a terminal job row alone is not enough), and otherwise refuses with a reason and leaves the row held. With force=true it releases with no confirmation — use only when you know the run is dead. A missing or already-released dispatch id changes nothing. A Restate-owned row's workflow later answers not_owner on its own release and ends.";

export const releaseDispatchReservationTool = tool(
  {
    description: RELEASE_DISPATCH_RESERVATION_DESCRIPTION,
    input: z.object({
      dispatchId: z.string().optional().describe("The dispatch id of the held reservation (from list_dispatch_reservations)"),
      force: z.boolean().optional().describe("Release without confirming the run ended"),
    }),
    role: "admin",
    operation: "write",
    auditDetail: (input) => {
      const id = typeof input.args.dispatchId === "string" ? input.args.dispatchId : "";
      const owner = id ? (() => { const r = readDispatchAdmission(id); return r ? (r.lifecycleOwner.kind === "legacy" ? "legacy" : `restate:${r.lifecycleOwner.attemptId}`) : "none"; })() : "none";
      return `dispatch=${id} owner=${owner} force=${input.args.force === true}`;
    },
  },
  async (ctx, input): Promise<ToolResponse> => {
    if (typeof input.args.dispatchId !== "string" || !input.args.dispatchId) {
      return { isError: true, content: [{ type: "text", text: "dispatchId is required" }] };
    }
    const dispatchId = input.args.dispatchId;
    const force = input.args.force === true;
    const result = await ctx.run(
      "release-dispatch-reservation",
      () =>
        releaseHeldReservation(dispatchId, {
          force,
          confirmTerminated: (candidate) => (admissionTerminationCheck ? admissionTerminationCheck(candidate) : Promise.resolve(false)),
        }),
      { maxRetryAttempts: 1 },
    );
    const isError = result.status === "refused";
    return { ...(isError ? { isError: true } : {}), content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

export const unparkIssueTool = tool(
  {
    description: "Unpark an issue by its tracker identifier, resolved case-insensitively from its newest dispatch across all repositories, or, when no dispatch exists, from a currently parked issue whose identifier matches case-insensitively (a park that happened before the first dispatch). Omit phase to clear all phases. Returns { identifier, issueId, unparked }; a nonparked issue is unchanged.",
    input: z.object({
      identifier: z.string().min(1),
      phase: z.string().optional(),
    }),
    // The first user-role write (AII-2511, ADR 015 amendment 2026-12-18): a user may
    // unpark any issue in any project because users already read every project. A
    // machine caller is still kept out by the wrapper's write rule.
    role: "user",
    operation: "write",
    auditDetail: (input, response) => {
      const issueId = response && !response.isError ? JSON.parse(response.content[0].text).issueId : "none";
      return `identifier=${input.args.identifier} issue=${issueId} phase=${input.args.phase ?? "all"}`;
    },
  },
  async (ctx, input): Promise<ToolResponse> => {
    const { identifier, phase } = input.args;
    const result = await ctx.run("unpark-issue", () => {
      // Read the parked rows once: they both resolve an identifier that has no dispatch
      // row (a pre-first-dispatch park, or a pruned log) and decide whether a matching phase
      // is parked. This is the list list_parked_issues shows, so every identifier it shows
      // is one this tool accepts.
      const parkedRows = listParkedIssues();
      const wanted = identifier.toLowerCase();
      const issueId = getLatestIssueIdForIdentifier(identifier)
        ?? parkedRows.find(row => row.identifier !== null && row.identifier.toLowerCase() === wanted)?.issueId
        ?? null;
      if (issueId === null) return null;
      // unpark also resets nonparked rows; call it only when a matching phase is parked.
      const parked = parkedRows.some(row => row.issueId === issueId && (phase === undefined || row.phase === phase));
      return { identifier, issueId, unparked: parked ? unpark(issueId, phase) : false };
    }, { maxRetryAttempts: 1 });
    if (result === null) {
      return { isError: true, content: [{ type: "text", text: `no dispatch record for ${identifier}` }] };
    }
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  },
);

export const LIST_PARKED_ISSUES_DESCRIPTION =
  "Lists every issue the dispatch breaker has parked, newest park first: dispatch has stopped for that phase until someone unparks it. Each entry holds identifier, title, teamKey, repo, phase, failures, lastConclusion, lastFailureAt, parkedAt and issueId; a value the orchestrator does not know is null. Optional teamKey keeps only the parks whose breaker row recorded that project; a park with no recorded project appears only in the unfiltered list, and an unknown teamKey returns an empty array. Clear a park with unpark_issue, but fix its cause first or the issue parks again.";

export const listParkedIssuesTool = tool(
  {
    description: LIST_PARKED_ISSUES_DESCRIPTION,
    input: z.object({ teamKey: z.string().optional() }).strict(),
    role: "user",
    operation: "read",
  },
  async (_ctx, input): Promise<ToolResponse> => {
    const result = listParkedIssues(input.args.teamKey);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

/** The Stardog test step's budget: long enough for a sleeping endpoint (2–5 min) to wake. */
export const STARDOG_TEST_MAX_RETRY_DURATION_MS = 6 * 60_000;
/** Production pause between tries. Tests pass 0. */
export const STARDOG_TEST_PAUSE_MS = 15_000;

export const SET_KG_GRAPH_SOURCE_DESCRIPTION =
  "Switch which graph answers the kg_* tools (admin role). The image decides the graph source: `stardog_run` on an image with a local graph is refused with `local-graph-image` after the lock answer and before any values check, query, save or restart, and `sidecar` on the Stardog image is refused with `no-sidecar-graph`. The switch holds the KG refresh lock for its whole test, save and restart: a refresh or another switch already holding it answers refresh-in-flight or switch-in-flight without waiting. On the Stardog image `stardog_run` first sends one real COUNT query with the stored Stardog values, retrying for up to 6 minutes so a sleeping endpoint can wake; only when it passes are the source saved and the sidecar restarted. A failed test changes nothing and returns { switched: false, error }. `sidecar` saves and restarts with no test. There is nothing to undo.";

/**
 * The source answering `kg_*` right now: `isRemoteKgStore()`, the image marker. The stored
 * row does not select it and is only kept as a record of the last write.
 */
function effectiveKgGraphSource(deps: KgGraphSourceToolDeps): KgGraphSource {
  return (deps.effectiveSource ?? (() => (isRemoteKgStore() ? "stardog_run" : "sidecar")))();
}

function kgGraphSourceError(error: string, message?: string): ToolResponse {
  // Not an `isError`: the shape is the contract, and a caller must read `switched` either way.
  return {
    content: [{
      type: "text",
      text: JSON.stringify(message === undefined ? { switched: false, error } : { switched: false, error, message }),
    }],
  };
}

export const setKgBaseSettingsTool = tool(
  {
    description: "Store the base-mode graph label. Null or empty clears it; an omitted field stays unchanged. Reports missing settings and whether an orchestrator restart is needed; does not restart.",
    input: z.object({ graphLabel: z.string().nullable().optional() }),
    role: "admin",
    operation: "write",
  },
  async (ctx, input): Promise<ToolResponse> => {
    // Validate the label before entering the write step: a bad value must not be stored.
    const graphLabel = input.args.graphLabel === undefined ? undefined : validateKgGraphLabel(input.args.graphLabel);
    const result = await ctx.run("set-kg-base-settings", () => {
      if (graphLabel !== undefined) setOrchestratorSetting("kgGraphLabel", graphLabel);
      const rows = getOrchestratorSettings();
      const graph = getStardogValues();
      const base = { ...rows, kgNamespace: graph.namespace, kgGraphName: graph.graphName, kgStardogDb: graph.db };
      const source = resolveKgRefreshSource(process.env.KG_SOURCE_REPO, base);
      const bootSource = getBootKgRefreshSource() ?? { mode: "unavailable" as const, reason: "KG refresh source has not been initialized" };
      const names = { kgNamespace: "kg_namespace", kgGraphName: "kg_graph_name", kgStardogDb: "kg_stardog_db" } as const;
      const missing = source.mode === "customer" ? [] : Object.entries(names).filter(([key]) => !base[key as keyof typeof names]?.trim()).map(([, name]) => name);
      return {
        saved: graphLabel !== undefined,
        graphLabel: rows.kgGraphLabel, missing, bootSource,
        restartNeeded: source.mode !== "customer" && !isDeepStrictEqual(source, bootSource),
      };
    });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  },
);

export const setKgGraphSourceTool = tool(
  {
    description: SET_KG_GRAPH_SOURCE_DESCRIPTION,
    input: z.object({ source: z.enum(["sidecar", "stardog_run"]) }),
    role: "admin",
    operation: "write",
    auditDetail: (input) => `source=${input.args.source}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    const deps = kgGraphSourceToolDeps;
    if (!deps) return kgGraphSourceError("kg-graph-source-not-configured");
    const to = input.args.source;
    // Journaled so a replay logs the state the first attempt saw, not the saved row.
    const from = await ctx.run("read-source", () => effectiveKgGraphSource(deps), { maxRetryAttempts: 1 });
    const log = deps.log ?? ((f: KgGraphSource, t: KgGraphSource, ok: boolean) => console.log(`[kg] graph source ${f} -> ${t}: ${ok ? "ok" : "failed"}`));
    // Journaled so the release call's replay cannot log one failure twice.
    const failLogged = async (error: string, message?: string): Promise<ToolResponse> => {
      await ctx.run("log-source", () => log(from, to, false), { maxRetryAttempts: 1 });
      return kgGraphSourceError(error, message);
    };

    // The switch holds the same lock as a refresh for its whole test, save and restart. Without a
    // refresh rail there is no source-repo key, so one fixed key still serializes switches.
    const toolDeps = kgRefreshToolDeps;
    const switchInvocationId = ctx.request().id;
    const repo = ctx.objectClient(KgRepo, toolDeps?.kgSourceRepo ?? KG_GRAPH_SOURCE_SWITCH_REPO_KEY);
    const admission = await repo.acquireSwitch({ switchId: switchInvocationId });
    if (!("acquired" in admission)) return failLogged(admission.status);

    let suspended = false;
    try {
      // The image decides the source. A local graph is the only source there, so refuse Stardog
      // before the values check or the billed test query: no query, save or restart happens.
      if (to === "stardog_run" && deps.sidecarGraphPresent()) return await failLogged("local-graph-image", "This image has a local graph. The local graph is the only graph source on this image.");
      if (to === "sidecar" && !deps.sidecarGraphPresent()) return await failLogged("no-sidecar-graph", "This image has no local graph. Stardog is the only graph source on this image.");

      let triples: number | undefined;
      if (to === "stardog_run") {
        if (!deps.stardogQueryCodePresent()) return await failLogged("no-stardog-query-code", "The query code in this image has no Stardog store. Deploy an orchestrator image built from a newer base KG repository.");
        const values = getStardogValues();
        if (!values.db || !values.namespace || !values.credentialSet) return await failLogged("stardog-values-missing", "Enter Database, Namespace and the token, then save.");
        try {
          // One journaled step: Restate repeats it within the budget, and the pause between
          // tries is bounded by maxRetryInterval (15 s in production, not the SDK's 10 s cap).
          triples = await ctx.run("stardog-test", async () => {
            try {
              return await deps.countTriples();
            } catch (err) {
              // A StardogConfigError names a bad setting, so no retry can pass; end the step now.
              if (err instanceof StardogConfigError) throw new restate.TerminalError(err.message);
              throw err;
            }
          }, {
            maxRetryDuration: deps.testMaxRetryDurationMs ?? STARDOG_TEST_MAX_RETRY_DURATION_MS,
            initialRetryInterval: deps.testPauseMs,
            maxRetryInterval: deps.testPauseMs,
            retryIntervalFactor: 1,
          });
        } catch (err) {
          // Exhausted retries arrive as a TerminalError; a suspended invocation unwinds instead.
          if (!(err instanceof restate.TerminalError)) throw err;
          return await failLogged(err.message);
        }
      }

      await ctx.run("save", () => deps.saveGraphSource(to), { maxRetryAttempts: 1 });
      try {
        await ctx.run("restart", () => deps.restartSidecar(), { maxRetryAttempts: 1 });
      } catch (err) {
        // A suspended invocation unwinds so Restate can resume it; any other failure means the
        // restart step could not prove a serving sidecar. The save already ran, so say so.
        if (restate.internal.isSuspendedError(err)) throw err;
        return await failLogged(
          "sidecar-restart-failed",
          "the source row was already saved, but the sidecar did not come up; retry the switch or restart the orchestrator",
        );
      }
      // Journaled so a replay after the release call logs the outcome once, not once per attempt.
      await ctx.run("log-source", () => log(from, to, true), { maxRetryAttempts: 1 });
      const result = triples === undefined ? { switched: true, source: to } : { switched: true, source: to, triples };
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (err) {
      if (restate.internal.isSuspendedError(err)) suspended = true;
      throw err;
    } finally {
      // A suspension is a replay, not an end: the lock stays held, and the invocation releases
      // it when it resumes and ends. The `watchSwitch` send is the backstop for a kill or a
      // cancel that never reaches this finally; this path is the fast one otherwise.
      if (!suspended) await repo.releaseSwitch({ switchId: switchInvocationId });
    }
  },
);

export const GET_KG_GRAPH_COUNTS_DESCRIPTION =
  "Count triples in every named graph of the Stardog KG database (user role, read-only). Use it to find which graph holds extra or missing data after a refresh. Answers { db, graphs: [{ graph, triples }], totalTriples }; totalTriples sums every named graph and can exceed the stardog-verify count because Stardog's own graphs (tag:stardog:...) are included. Refusals: kg-graph-source-not-configured, not-stardog (a local-graph image), stardog-values-missing. A Stardog failure answers { error: \"stardog-query-failed\", detail }. Each call is one billed Stardog query.";

export const GetKgGraphCountsArgsSchema = z.object({});

export const getKgGraphCountsTool = tool(
  { description: GET_KG_GRAPH_COUNTS_DESCRIPTION, input: GetKgGraphCountsArgsSchema, role: "user", operation: "read" },
  async (ctx): Promise<ToolResponse> => {
    const reply = (result: GetKgGraphCountsAnswer): ToolResponse => ({
      structuredContent: result,
      content: [{ type: "text", text: JSON.stringify(result) }],
    });
    const deps = kgGraphSourceToolDeps;
    if (!deps) return reply({ error: "kg-graph-source-not-configured" });
    // A local graph is the only source on that image; refuse before any billed Stardog query.
    if (deps.sidecarGraphPresent()) return reply({ error: "not-stardog" });
    const values = getStardogValues();
    if (!values.db || !values.namespace || !values.credentialSet) return reply({ error: "stardog-values-missing" });
    // One journaled, nonthrowing step: the journal holds the exact message, and a billed query
    // is never retried. A suspension still unwinds through the wrapper, so no outer catch.
    const result = await ctx.run("stardog-graph-counts", async () => {
      try {
        const counts = await deps.countTriplesPerGraph();
        return { ok: true as const, db: counts.db, graphs: counts.graphs };
      } catch (err) {
        return { ok: false as const, detail: err instanceof Error ? err.message : String(err) };
      }
    }, { maxRetryAttempts: 1 });
    if (!result.ok) return reply({ error: "stardog-query-failed", detail: result.detail });
    const totalTriples = result.graphs.reduce((sum, row) => sum + row.triples, 0);
    return reply({ db: result.db, graphs: result.graphs, totalTriples });
  },
);

export const CREATE_ADMIN_SIGN_IN_LINK_DESCRIPTION =
  "Mint a one-time link that opens an ordinary 24-hour admin browser session for the caller's own identity (AII-2536). Refused unless ADMIN_SIGN_IN_LINK_ENABLED was exactly `true` at boot, and only a human `admin` caller with a verified email, provider and subject may use it. Returns `{ link, expiresAt }`; the code is shown once, only its hash is stored, and it expires after 60 seconds.";

export const CreateAdminSignInLinkArgsSchema = z.object({}).strict();

export const createAdminSignInLinkTool = tool(
  {
    description: CREATE_ADMIN_SIGN_IN_LINK_DESCRIPTION,
    input: CreateAdminSignInLinkArgsSchema,
    role: "admin",
    operation: "write",
    // Names the caller's provider and subject on the wrapper's one write line; the actor already
    // carries the email. Reads only `caller`, never the response, so no link or code is logged.
    auditDetail: (input) =>
      `provider=${auditIdentity(input.caller.provider ?? "")} sub=${auditIdentity(input.caller.sub ?? "")}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    // Read the boot snapshot, never process.env: no tool, settings row or UI control can turn this on.
    if (!SIGN_IN_LINK_CONFIG.enabled) return toolError("sign-in-link-disabled");
    // Role alone is not the human boundary: a system caller carries admin, and a service or
    // control-plane caller carries no identity. Identity fields arrive only in `caller`.
    const { kind, email, sub, provider, role } = input.caller;
    if (kind !== "human" || role !== "admin" || !email || !sub || !provider) {
      return toolError("sign-in-link-human-admin-required");
    }
    // One journaled step: generation, expiry, insertion and the sweep replay from the journal,
    // so a keyed retry returns the original answer and writes no second row.
    const created = await ctx.run(
      "create-sign-in-link",
      () => createSignInLink({ email, sub, provider, name: null }, Date.now(), SIGN_IN_LINK_CONFIG),
      { maxRetryAttempts: 1 },
    );
    if (!created.ok) return toolError(created.error);
    // The shared schema's inferred type, checked at compile time: never parsed after the write,
    // where a failure would report an error for a link that was already stored.
    const answer: SignInLinkAnswer = created.answer;
    return { structuredContent: answer, content: [{ type: "text", text: JSON.stringify(answer) }] };
  },
);

export const ADD_ACCESS_ENTRY_DESCRIPTION =
  "Add one email address to this orchestrator's sign-in access list with role `user` or `admin`. Admin role, human caller only. It only adds: it never removes an entry, adds a domain, or changes a role — a listed address keeps its role. Answers `{ status, email, role }` (`status` is `added` or `unchanged`), also in structuredContent. Refusals: `access-entry-invalid-email` (not an email address), `access-list-full` (the 200-entry cap), `access-entry-not-saved` (a lockout guard refused the save), and `access-entry-human-admin-required` (a non-human or non-admin caller, or an identity with no email, provider or subject).";

export const AddAccessEntryArgsSchema = z
  .object({ email: z.string().min(1).max(320), role: z.enum(["user", "admin"]) })
  .strict();

export const addAccessEntryTool = tool(
  {
    description: ADD_ACCESS_ENTRY_DESCRIPTION,
    input: AddAccessEntryArgsSchema,
    role: "admin",
    operation: "write",
    // The target address and the role are the write's subject; the actor already carries the caller.
    auditDetail: (input) => `email=${auditIdentity(input.args.email)} role=${input.args.role}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    // Role alone is not the human boundary: a system caller carries admin, and a service or
    // control-plane caller carries no identity. Identity fields arrive only in `caller`.
    const { kind, email, sub, provider, role } = input.caller;
    if (kind !== "human" || role !== "admin" || !email || !sub || !provider) {
      return toolError("access-entry-human-admin-required");
    }
    // One journaled step: a keyed retry returns the original answer and writes no second audit
    // row, because the first answer is replayed instead of the function running again.
    const result = await ctx.run(
      "add access entry",
      () => addAccessAddress(input.args.email, input.args.role, { provider, sub, email }),
      { maxRetryAttempts: 1 },
    );
    if (!result.ok) return toolError(result.error);
    const answer = { status: result.status, email: result.email, role: result.role };
    return { structuredContent: answer, content: [{ type: "text", text: JSON.stringify(answer) }] };
  },
);

export const SET_USER_PAGE_GRANTS_DESCRIPTION =
  "Grant and revoke admin pages for every `user` of this orchestrator. Admin role, human caller only. The grant set is one set for all users, not one for each person. The arguments are a change, not the full set: `grant` adds page keys, `revoke` removes them, and a page named in neither stays as it is. Send both arrays; an empty one changes nothing. Answers `{ granted, grantable }` (the granted pages after the change, and every page key that can be granted), also in structuredContent. Refusals: `not grantable: <keys>` (a key that is not a grantable page), `page-grants-conflict` (a key in both arrays), and `page-grants-human-admin-required` (a non-human or non-admin caller, or an identity with no email, provider or subject).";

export const SetUserPageGrantsArgsSchema = z
  .object({
    grant: z.array(z.string().min(1).max(64)).max(50).default([]),
    revoke: z.array(z.string().min(1).max(64)).max(50).default([]),
  })
  .strict();

export const setUserPageGrantsTool = tool(
  {
    description: SET_USER_PAGE_GRANTS_DESCRIPTION,
    input: SetUserPageGrantsArgsSchema,
    role: "admin",
    operation: "write",
    auditDetail: (input) =>
      `grant=${input.args.grant.map(auditIdentity).join(",")} revoke=${input.args.revoke.map(auditIdentity).join(",")}`,
  },
  async (ctx, input): Promise<ToolResponse> => {
    // A change to what non-admins see must name a person; role alone does not (a system caller is admin).
    const { kind, email, sub, provider, role } = input.caller;
    if (kind !== "human" || role !== "admin" || !email || !sub || !provider) {
      return toolError("page-grants-human-admin-required");
    }
    // Synchronous, so no other save lands between the read and the save.
    const result = await ctx.run(
      "save page grants",
      () => {
        const { grant, revoke } = input.args;
        // `hasOwn`, not `in`: a stored `constructor` would break the route check for every non-admin.
        const unknown = [...new Set([...grant, ...revoke])].filter((key) => !Object.hasOwn(PAGE_ROUTES, key));
        if (unknown.length > 0) return { ok: false as const, error: `not grantable: ${unknown.join(", ")}` };
        if (grant.some((key) => revoke.includes(key))) return { ok: false as const, error: "page-grants-conflict" };
        if (grant.length > 0 || revoke.length > 0) {
          const kept = listGrantedPages().filter((page) => !revoke.includes(page));
          savePageGrants([...new Set([...kept, ...grant])], email);
        }
        return { ok: true as const, answer: { granted: listGrantedPages(), grantable: Object.keys(PAGE_ROUTES) } };
      },
      { maxRetryAttempts: 1 },
    );
    if (!result.ok) return toolError(result.error);
    return { structuredContent: result.answer, content: [{ type: "text", text: JSON.stringify(result.answer) }] };
  },
);

export const orchestratorTools = restate.service({
  name: "orchestratorTools",
  handlers: {
    get_tenant_health: getTenantHealth,
    list_orchestrator_warnings: listOrchestratorWarnings,
    get_runner_mode: getRunnerModeTool,
    list_projects: listProjects,
    get_project_binding: getProjectBinding,
    list_in_flight_jobs: listInFlightJobs,
    get_session_machine: getSessionMachine,
    list_session_machines: listSessionMachines,
    get_fly_setup: getFlySetup,
    get_run_details: getRunDetailsTool,
    deliver_github_webhook: deliverGithubWebhookTool,
    set_builddown_access: setBuilddownAccessTool,
    get_issue_dispatch_status: getIssueDispatchStatus,
    get_issue_report_card: getIssueReportCardTool,
    get_fleet_report: getFleetReportTool,
    check_openrouter_costs: checkOpenRouterCostsTool,
    get_reviewer_scorecard: getReviewerScorecardTool,
    get_deploy_posture: getDeployPostureTool,
    get_kg_status: getKgStatusTool,
    get_kg_graph_counts: getKgGraphCountsTool,
    get_review_fix_attempt: getReviewFixAttemptTool,
    get_review_fix_activity: getReviewFixActivityTool,
    list_job_accounting: listJobAccountingTool,
    list_open_pulls: listOpenPullsTool,
    list_issue_statuses: listIssueStatusesTool,
    kg_hybrid_search: kgHybridSearch,
    kg_search: kgSearch,
    kg_semantic_search: kgSemanticSearch,
    kg_neighbors: kgNeighbors,
    kg_path: kgPath,
    kg_provenance: kgProvenance,
    kg_repo_history: kgRepoHistory,
    trigger_kg_refresh: triggerKgRefreshTool,
    decide_kg_refresh: decideKgRefreshTool,
    set_kg_base_settings: setKgBaseSettingsTool,
    set_kg_graph_source: setKgGraphSourceTool,
    set_runner_mode: setRunnerModeTool,
    set_fly_machine_profile: setFlyMachineProfileTool,
    set_run_profile: setRunProfileTool,
    get_model_settings: getModelSettingsTool,
    set_model_settings: setModelSettingsTool,
    get_ab_test_share: getAbTestShareTool,
    set_ab_test_share: setAbTestShareTool,
    set_runner_backend: setRunnerBackendTool,
    get_runner_backend: getRunnerBackendTool,
    set_pipeline_schedule: setPipelineScheduleTool,
    get_pipeline_schedule: getPipelineScheduleTool,
    import_environment_credential: importEnvironmentCredentialTool,
    pause_project: pauseProjectTool,
    set_project_run_limit: setProjectRunLimitTool,
    start_deploy: startDeployTool,
    add_project: addProjectTool,
    create_issue: createIssueTool,
    update_project_settings: updateProjectSettingsTool,
    add_model_account: addModelAccountTool,
    update_model_account: updateModelAccountTool,
    delete_model_account: deleteModelAccountTool,
    get_project_stage_settings: getProjectStageSettingsTool,
    get_chatgpt_plan_status: getChatGptPlanStatusTool,
    set_project_stage: setProjectStageTool,
    set_project_agent_mode: setProjectAgentModeTool,
    apply_creation_settings: applyCreationSettingsTool,
    set_project_execution_mode: setProjectExecutionModeTool,
    trigger_workflow_sync: triggerWorkflowSyncTool,
    clear_dispatch_dedup: clearDispatchDedupTool,
    list_dispatch_reservations: listDispatchReservationsTool,
    release_dispatch_reservation: releaseDispatchReservationTool,
    unpark_issue: unparkIssueTool,
    list_parked_issues: listParkedIssuesTool,
    create_admin_sign_in_link: createAdminSignInLinkTool,
    add_access_entry: addAccessEntryTool,
    set_user_page_grants: setUserPageGrantsTool,
  },
});
