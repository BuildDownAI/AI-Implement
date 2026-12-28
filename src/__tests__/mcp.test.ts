import { PassThrough, Writable } from "node:stream";
import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as restate from "@restatedev/restate-sdk";
import { handleMcpRequest } from "../mcp.js";
import { SidecarMemoryProvider, sidecarHealth, sidecarHealthFields, setKgMemoryProvider } from "../kg-provider.js";
import type { MemoryProvider, KgToolResult } from "../kg-provider.js";
import { setKgRefreshToolDeps } from "../restate/tools.js";
import { getIssueReportCard, getFleetReport, getReviewerScorecard } from "../report-card.js";
import { refreshRunnerBackendCache } from "../orchestrator-settings.js";
import type { PreflightCheckResult } from "../kg-refresh.js";
import type { Caller } from "../mcp-identity.js";
import { makeMapping } from "./helpers/builders.js";
import { fakeFetch, type Reply } from "./helpers/fake-fetch.js";
import {
  GET_TENANT_HEALTH_DESCRIPTION,
  getTenantHealth,
  listOrchestratorWarnings,
  getRunnerModeTool,
  listProjects,
  listInFlightJobs,
  getSessionMachine,
  listSessionMachines,
  getFlySetup,
  getIssueDispatchStatus,
  getIssueReportCardTool,
  getFleetReportTool,
  getReviewerScorecardTool,
  getDeployPostureTool,
  getKgStatusTool,
  getReviewFixAttemptTool,
  getReviewFixActivityTool,
  listJobAccountingTool,
  listOpenPullsTool,
  listIssueStatusesTool,
  setReviewFixAttemptsFacade,
  kgHybridSearch,
  kgSearch,
  kgSemanticSearch,
  kgNeighbors,
  kgPath,
  kgProvenance,
  kgRepoHistory,
  triggerKgRefreshTool,
  setRunnerModeTool,
  setFlyMachineProfileTool,
  setRunProfileTool,
  pauseProjectTool,
  setProjectRunLimitTool,
  importEnvironmentCredentialTool,
  addProjectTool,
  createIssueTool,
  updateProjectSettingsTool,
  setProjectExecutionModeTool,
  setKgBaseSettingsTool,
  triggerWorkflowSyncTool,
  clearDispatchDedupTool,
  listDispatchReservationsTool,
  releaseDispatchReservationTool,
  unparkIssueTool,
  listParkedIssuesTool,
  createAdminSignInLinkTool,
  deliverGithubWebhookTool,
  type ToolResponse,
} from "../restate/tools.js";
import {
  setRunnerModeAction,
  pauseProjectAction,
  upsertMappingAction,
  triggerWorkflowSyncAction,
  clearDedupEntryAction,
  setProjectExecutionModeAction,
} from "../admin.js";

// The five non-kg-refresh writes call these action functions verbatim (AII-713) — mocked
// wholesale, same as tools.test.ts, since src/restate/tools.ts only imports these five names
// from admin.ts.
vi.mock("../agent-config-store.js", () => ({
  getOrchestratorDefaults: vi.fn(() => null),
  isProjectConfigured: vi.fn(() => false),
}));

vi.mock("../admin.js", () => ({
  setRunnerModeAction: vi.fn(),
  pauseProjectAction: vi.fn(),
  setRunLimitAction: vi.fn(),
  upsertMappingAction: vi.fn(),
  triggerWorkflowSyncAction: vi.fn(),
  clearDedupEntryAction: vi.fn(),
  setProjectExecutionModeAction: vi.fn(),
  updateProjectSettingsAction: vi.fn(),
}));

/**
 * Every tool bound to the orchestratorTools Restate service, keyed by wire name — mirrors
 * `orchestratorTools`'s own handlers map (src/restate/tools.ts). The mocked
 * `restate/tools-client.js`'s `callTool` dispatches through this table so a tools/call test
 * exercises the real handler body (and, through it, the same mocked modules — getRunnerMode,
 * getMappings, getDb, etc. — a unit test for that handler in tools.test.ts already exercises
 * directly) rather than a second, hand-duplicated expectation. The six writes (AII-713) are
 * real handler bodies too — calling one here exercises the real tool() wrapper's role check
 * and audit line, not just a stub.
 */
// The transport fixture erases individual argument shapes, as the ingress does before
// each handler's serde validation. Method variance permits that heterogeneous catalog.
type FixtureToolHandler = {
  invoke(ctx: restate.Context, input: { caller: Caller; args: Record<string, unknown> }): Promise<ToolResponse>;
}["invoke"];
const TOOL_HANDLERS: Record<string, FixtureToolHandler> = {
  get_tenant_health: getTenantHealth,
  list_orchestrator_warnings: listOrchestratorWarnings,
  get_runner_mode: getRunnerModeTool,
  list_projects: listProjects,
  list_in_flight_jobs: listInFlightJobs,
  get_session_machine: getSessionMachine,
  list_session_machines: listSessionMachines,
  get_fly_setup: getFlySetup,
  get_issue_dispatch_status: getIssueDispatchStatus,
  get_issue_report_card: getIssueReportCardTool,
  get_fleet_report: getFleetReportTool,
  get_reviewer_scorecard: getReviewerScorecardTool,
  get_deploy_posture: getDeployPostureTool,
  get_kg_status: getKgStatusTool,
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
  set_runner_mode: setRunnerModeTool,
  set_fly_machine_profile: setFlyMachineProfileTool,
  set_run_profile: setRunProfileTool,
  pause_project: pauseProjectTool,
  set_project_run_limit: setProjectRunLimitTool,
  import_environment_credential: importEnvironmentCredentialTool,
  add_project: addProjectTool,
  create_issue: createIssueTool,
  update_project_settings: updateProjectSettingsTool,
  set_project_execution_mode: setProjectExecutionModeTool,
  set_kg_base_settings: setKgBaseSettingsTool,
  trigger_workflow_sync: triggerWorkflowSyncTool,
  clear_dispatch_dedup: clearDispatchDedupTool,
  list_dispatch_reservations: listDispatchReservationsTool,
  release_dispatch_reservation: releaseDispatchReservationTool,
  unpark_issue: unparkIssueTool,
  list_parked_issues: listParkedIssuesTool,
  create_admin_sign_in_link: createAdminSignInLinkTool,
};

/** The admin writes plus three privileged reads declare role: "admin"; every other discoverable tool is "user". */
const WRITE_TOOL_NAMES = new Set([
  "trigger_kg_refresh",
  "set_runner_mode",
  "set_fly_machine_profile",
  "set_run_profile",
  "pause_project",
  "set_project_run_limit",
  "import_environment_credential",
  "add_project",
  "create_issue",
  "update_project_settings",
  "trigger_workflow_sync",
  "clear_dispatch_dedup",
  "set_project_execution_mode",
  "set_kg_base_settings",
  "release_dispatch_reservation",
  "create_admin_sign_in_link",
]);
/** AII-2511: the sole user-role write; it is still a write for discovery and idempotency. */
const USER_WRITE_TOOL_NAMES = new Set(["unpark_issue"]);
const ADMIN_READ_TOOL_NAMES = new Set(["get_review_fix_attempt", "get_review_fix_activity", "get_fly_setup"]);

const DISCOVERED_TOOLS = Object.keys(TOOL_HANDLERS).map((name) => ({
  name,
  description: name === "get_tenant_health" ? GET_TENANT_HEALTH_DESCRIPTION : name,
  inputSchema: { type: "object", properties: {} },
  role: (WRITE_TOOL_NAMES.has(name) || ADMIN_READ_TOOL_NAMES.has(name) ? "admin" : "user") as "admin" | "user",
  operation: (WRITE_TOOL_NAMES.has(name) || USER_WRITE_TOOL_NAMES.has(name) ? "write" : "read") as "read" | "write",
}));

// AII-717: every write handler now runs its side effect through ctx.run — this fake just
// invokes the closure immediately and returns its result, the same first-attempt behaviour a
// real (non-replayed) Restate invocation has. Replay-specific behaviour is exercised only at
// the Restate tier (tools.restate.test.ts's alwaysReplay counter fixture).
// AII-683: the kg-refresh handlers call the KgRepo object / KgRefresh workflow natively; these
// fakes stand in for both clients. Reset in beforeEach.
let fleetPrices: { model: string; inputUsd: string; outputUsd: string; cacheReadUsd: string; cacheWriteUsd: string }[] = [];
let kgTriggerFake: ((opts: { actorEmail?: string }) => Promise<unknown>) | null = null;

function fakeRestateContext(handlerName: string): restate.Context {
  return {
    request: () => ({ target: { handler: handlerName } }),
    // SetupChecks has its own client: get_tenant_health reads the stored run, and none has run yet.
    objectClient: (definition: { name: string }) => (definition.name === "SetupChecks" ? { get: async () => null } : {
      current: async () => ({ prices: fleetPrices }),
      trigger: (opts: { actorEmail?: string }) => kgTriggerFake!(opts),
      status: async () => null,
      get: async () => ({ config: { cpuKind: "performance", cpus: 2, memoryMb: 8192, idleTimeoutMs: 604800000 }, source: "default" }),
    }),
    run: async (name: unknown, action?: unknown) => {
      const fn = typeof name === "function" ? (name as () => unknown) : (action as () => unknown);
      return fn();
    },
  } as unknown as restate.Context;
}

vi.mock("../mcp-oauth.js", () => ({
  verifyMcpToken: vi.fn(),
  resolveClientPath: vi.fn(),
  getRefreshExpiry: vi.fn(),
}));

vi.mock("../mcp-auth-events.js", () => ({
  recordAuthEvent: vi.fn(),
}));

vi.mock("../access-entries.js", () => ({
  recheckIdentity: vi.fn(),
}));

vi.mock("../runner-mode.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runner-mode.js")>()),
  getRunnerMode: vi.fn(),
  getKgMaterializeDirect: vi.fn(() => ({ enabled: true, source: "db" as const })),
  getKgExecutionMode: vi.fn(() => ({ mode: "github-actions" as const, source: "db" as const })),
}));

vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getMappings: vi.fn(() => ({})),
  mappingRowExists: vi.fn(() => false),
}));

vi.mock("../log.js", async (importOriginal) => ({
  getInFlightJobs: vi.fn(),
  parseFailureJson: (await importOriginal<typeof import("../log.js")>()).parseFailureJson,
}));

vi.mock("../dedup.js", () => ({
  getDb: vi.fn(),
}));

vi.mock("../deploy-notify.js", () => ({
  isKgDegraded: vi.fn(),
}));

vi.mock("../deploy-posture.js", () => ({
  getDeployPosture: vi.fn(),
}));

vi.mock("../report-card.js", () => ({
  getIssueReportCard: vi.fn(),
  getFleetReport: vi.fn(),
  getReviewerScorecard: vi.fn(),
}));

// An in-memory stand-in for the settings-table hold: set/clear drive what the readers answer.
const holdState = vi.hoisted(() => ({ startedAt: null as number | null }));
vi.mock("../deploy-hold.js", () => ({
  getDeployStartedAt: vi.fn(() => holdState.startedAt),
  isDeployHeld: vi.fn(() => holdState.startedAt !== null),
  setDeployHold: vi.fn(() => { holdState.startedAt ??= 1_700_000_000_000; }),
  clearDeployHold: vi.fn(() => { holdState.startedAt = null; }),
}));

vi.mock("../orchestrator-settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../orchestrator-settings.js")>()),
  refreshRunnerBackendCache: vi.fn(async () => {}),
}));

vi.mock("../restate/tools-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../restate/tools-client.js")>()),
  discoverTools: vi.fn(),
  tryDiscoverTools: vi.fn(),
  toolIsDiscovered: vi.fn(),
  toolOperation: vi.fn(),
  callTool: vi.fn(),
}));

const BASE_URL = "https://orchestrator.example.com";
const SIDECAR_URL = "http://127.0.0.1:8765/mcp";
const DEFAULT_PROVIDER = new SidecarMemoryProvider(SIDECAR_URL);

// The verifyMcpToken mock's `token` field for a valid-token test double (AII-714) — a fixed
// fixture rather than a live token, since these tests never mint one through mcp-oauth.ts.
const FIXTURE_TOKEN_INFO = { issuedAt: 1_700_000_000_000, expiresAt: 1_700_003_600_000, clientId: null, clientPath: "unknown" as const };

class MockRequest extends PassThrough {
  url = "/mcp";
  method: string;
  headers: Record<string, string>;

  constructor(method = "POST", headers: Record<string, string> = {}, body?: string) {
    super();
    this.method = method;
    this.headers = headers;
    process.nextTick(() => {
      if (body) this.push(body);
      this.push(null);
    });
  }
}

class MockResponse extends Writable {
  statusCode = 200;
  responseHeaders: Record<string, string> = {};
  headersSent = false;
  private _chunks: Buffer[] = [];
  done: Promise<void>;
  private _resolver!: () => void;

  constructor() {
    super();
    this.done = new Promise<void>((resolve) => {
      this._resolver = resolve;
    });
    this.on("finish", () => this._resolver());
    this.on("close", () => this._resolver());
  }

  _write(chunk: Buffer, _enc: string, cb: () => void): void {
    this._chunks.push(chunk);
    cb();
  }

  _destroy(_err: Error | null, cb: (error?: Error | null) => void): void {
    cb();
  }

  writeHead(status: number, hdrs: Record<string, string>): this {
    this.statusCode = status;
    Object.assign(this.responseHeaders, hdrs);
    this.headersSent = true;
    return this;
  }

  get body(): string {
    return Buffer.concat(this._chunks).toString();
  }
}

let mockHttpRequest: ReturnType<typeof vi.fn>;
let mcpOauth: typeof import("../mcp-oauth.js");
let accessMock: typeof import("../access-entries.js");
let runnerModeMock: typeof import("../runner-mode.js");
let configMock: typeof import("../config.js");
let logMock: typeof import("../log.js");
let dedupMock: typeof import("../dedup.js");
let deployNotifyMock: typeof import("../deploy-notify.js");
let deployPostureMock: typeof import("../deploy-posture.js");
let authEventsMock: typeof import("../mcp-auth-events.js");
let toolsClientMock: typeof import("../restate/tools-client.js");

/**
 * The health payload get_tenant_health produced before AII-710 moved it onto the
 * orchestratorTools Restate service — computed here from the same mocked modules
 * (getRunnerMode, getInFlightJobs, getDb, isKgDegraded) plus the real sidecarHealthFields(),
 * so every pre-migration get_tenant_health assertion keeps exercising the values it always
 * checked, now via the mocked Restate client instead of the removed inline handler.
 */
function buildTenantHealth(): Record<string, unknown> {
  const { mode, source } = runnerModeMock.getRunnerMode();
  const inFlight = logMock.getInFlightJobs();
  const db = dedupMock.getDb();
  const { n: pendingGapfillCount } = db.prepare("pending gap-fill count").get() as { n: number };
  const projectCount = Object.keys(configMock.getMappings()).length;
  return {
    runnerMode: { mode, source },
    inFlightJobCount: inFlight.length,
    pendingGapfillCount,
    projectCount,
    kgDegraded: deployNotifyMock.isKgDegraded(),
    ...sidecarHealthFields(),
    kgRefreshPreflight: null,
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockHttpRequest = vi.fn();
  vi.spyOn(http, "request").mockImplementation(mockHttpRequest as never);

  mcpOauth = await import("../mcp-oauth.js");
  accessMock = await import("../access-entries.js");
  runnerModeMock = await import("../runner-mode.js");
  configMock = await import("../config.js");
  logMock = await import("../log.js");
  dedupMock = await import("../dedup.js");
  deployNotifyMock = await import("../deploy-notify.js");
  deployPostureMock = await import("../deploy-posture.js");
  authEventsMock = await import("../mcp-auth-events.js");
  toolsClientMock = await import("../restate/tools-client.js");
  (deployNotifyMock.isKgDegraded as ReturnType<typeof vi.fn>).mockReturnValue(false);
  sidecarHealth.reachable = false;
  sidecarHealth.toolsListed = false;
  sidecarHealth.lastError = null;
  sidecarHealth.checkedAt = null;
  (deployPostureMock.getDeployPosture as ReturnType<typeof vi.fn>).mockResolvedValue({
    autoDeploy: true,
    watchedRepo: "BuildDownAI/AI-Implement",
    watchedRef: "testing",
    runningCommit: "aaa",
    headCommit: "bbb",
    upToDate: false,
    deploy: { held: false, inFlight: false, lastOutcome: "deployed-ok" },
    runnerChannel: {
      image: "ghcr.io/builddownai/ai-implement-runner",
      channelTag: "next",
      channelCommit: null,
      matchesHead: null,
    },
    mergeCost: "deploy+image",
  });

  // Sensible defaults for diagnostic tool mocks
  (runnerModeMock.getRunnerMode as ReturnType<typeof vi.fn>).mockReturnValue({
    mode: "default",
    source: "default",
  });
  (configMock.getMappings as ReturnType<typeof vi.fn>).mockReturnValue({});
  (logMock.getInFlightJobs as ReturnType<typeof vi.fn>).mockReturnValue([]);
  (dedupMock.getDb as ReturnType<typeof vi.fn>).mockReturnValue({
    prepare: vi.fn(() => ({
      get: vi.fn(() => ({ n: 0 })),
      all: vi.fn(() => []),
    })),
  });

  // Every read tool is sourced from the orchestratorTools Restate service (AII-711); the
  // mocked client stands in for discovery/ingress so tests don't need a real admin API, but
  // dispatches to the real handler bodies (TOOL_HANDLERS above) so a test still exercises
  // production logic end to end.
  (toolsClientMock.discoverTools as ReturnType<typeof vi.fn>).mockResolvedValue(DISCOVERED_TOOLS);
  vi.mocked(toolsClientMock.tryDiscoverTools).mockImplementation(() => toolsClientMock.discoverTools());
  vi.mocked(toolsClientMock.toolIsDiscovered).mockImplementation(
    async (name: string) => (await toolsClientMock.tryDiscoverTools())?.some((tool) => tool.name === name),
  );
  (toolsClientMock.toolOperation as ReturnType<typeof vi.fn>).mockImplementation(
    async (name: string) => DISCOVERED_TOOLS.find((tool) => tool.name === name)?.operation,
  );
  (toolsClientMock.callTool as ReturnType<typeof vi.fn>).mockImplementation(
    async (name: string, args: Record<string, unknown>, caller: Caller) => {
      const handler = TOOL_HANDLERS[name];
      if (!handler) return { status: "unavailable" };
      const result = await handler(fakeRestateContext(name), { caller, args });
      return {
        status: "ok",
        content: result.content,
        isError: result.isError,
        ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      };
    },
  );
  setKgMemoryProvider(null);
  setKgRefreshToolDeps(null);
  kgTriggerFake = null;
  fleetPrices = [];

  (mcpOauth.resolveClientPath as ReturnType<typeof vi.fn>).mockReturnValue("unknown");
  (mcpOauth.getRefreshExpiry as ReturnType<typeof vi.fn>).mockResolvedValue(null);

  // The gate re-checks the token's identity on every request; allow it unless a test says otherwise.
  (accessMock.recheckIdentity as ReturnType<typeof vi.fn>).mockReturnValue({
    status: "ok",
    entry: {
      kind: "address",
      value: "ada@eudoxus.ai",
      role: "admin",
      provider: null,
      subject: null,
      addedAt: 0,
      addedBy: null,
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setReviewFixAttemptsFacade(null);
});

async function callMcp(
  headers: Record<string, string>,
  tokenValid: boolean,
  provider: MemoryProvider | null = DEFAULT_PROVIDER,
  baseUrl: string | null = BASE_URL,
  method = "POST",
  body?: string,
  providerDiagnostic?: string | null,
  _legacyRunKgRefreshPreflight?: unknown,
  _legacyGetKgStatus?: unknown,
  triggerKgRefresh?: (actorEmail?: string) => Promise<{ status: number; body: Record<string, unknown> }>,
  writeContext?: {
    setRunnerMode?: (patch: { mode?: string }) => { status: number; body: Record<string, unknown> };
    pauseProject?: (teamKey: string, paused: boolean) => { status: number; body: Record<string, unknown> };
    addProject?: (body: Record<string, unknown>) => { status: number; body: Record<string, unknown> };
    triggerWorkflowSync?: (teamKey: string) => { status: number; body: Record<string, unknown> };
    clearDispatchDedup?: (issueId: string) => { status: number; body: Record<string, unknown> };
  },
  /** Set false to leave the live provider as the caller installed it (the after-boot case). */
  installProvider = true,
): Promise<{ statusCode: number; body: string; responseHeaders: Record<string, string> }> {
  // AII-713: the write tools are Restate handlers that call the admin actions and the
  // kg-refresh handle directly, not closures threaded through handleMcpRequest. The write-tier
  // cases below still hand their fakes in positionally, so translate them into the module
  // mocks the handlers actually read. The two `_legacy*` slots keep older call sites aligned.
  if (triggerKgRefresh) {
    setKgRefreshToolDeps({
      kgSourceRepo: "org/kg",
      isDeployHeld: () => false,
      callbackConfigured: () => true,
      mappingExists: () => true,
      freeBytes: () => Number.MAX_SAFE_INTEGER,
      runPreflight: async () => ({ ok: true, checkedAt: 0, results: [] }) as PreflightCheckResult,
      persistPreflightFailure: () => {},
      readStatusRecord: () => null,
      readServedStamp: async () => null,
    });
    kgTriggerFake = async ({ actorEmail }) => {
      await triggerKgRefresh(actorEmail);
      return { triggerId: "trig-1" };
    };
  }
  if (writeContext?.setRunnerMode) (setRunnerModeAction as ReturnType<typeof vi.fn>).mockImplementation((_cfg: unknown, patch: { mode?: string }) => writeContext.setRunnerMode!(patch));
  if (writeContext?.pauseProject) (pauseProjectAction as ReturnType<typeof vi.fn>).mockImplementation((teamKey: string, paused: boolean) => writeContext.pauseProject!(teamKey, paused));
  if (writeContext?.addProject) (upsertMappingAction as ReturnType<typeof vi.fn>).mockImplementation((body: Record<string, unknown>) => writeContext.addProject!(body));
  if (writeContext?.triggerWorkflowSync) (triggerWorkflowSyncAction as ReturnType<typeof vi.fn>).mockImplementation((_cfg: unknown, teamKey: string) => writeContext.triggerWorkflowSync!(teamKey));
  if (writeContext?.clearDispatchDedup) (clearDedupEntryAction as ReturnType<typeof vi.fn>).mockImplementation((issueId: string) => writeContext.clearDispatchDedup!(issueId));
  (mcpOauth.verifyMcpToken as ReturnType<typeof vi.fn>).mockReturnValue(
    tokenValid
      ? {
          ok: true,
          identity: { kind: "human", email: "user@example.com", sub: "sub1", provider: "google", clientId: null },
          token: FIXTURE_TOKEN_INFO,
        }
      : { ok: false, reason: "invalid", clientId: null },
  );
  // tools/list reads the live provider (AII-1974), set once at boot in production; mirror that here.
  if (installProvider) setKgMemoryProvider(provider);
  const req = new MockRequest(method, headers, body);
  const res = new MockResponse();
  handleMcpRequest(
    req as never,
    res as never,
    provider,
    baseUrl,
    providerDiagnostic,
  );
  await res.done;
  return { statusCode: res.statusCode, body: res.body, responseHeaders: res.responseHeaders };
}

/**
 * Override the recheckIdentity mock for one test's role. `null` simulates an entry-less
 * identity (a service-class token, per AII-442) — RecheckResult's "ok" variant types `entry`
 * as required, but the mock is untyped and the write-tier code must treat a missing role
 * defensively regardless.
 */
function mockRole(role: "user" | "admin" | null): void {
  (accessMock.recheckIdentity as ReturnType<typeof vi.fn>).mockReturnValue({
    status: "ok",
    entry: {
      kind: "address",
      value: "user@example.com",
      role,
      provider: null,
      subject: null,
      addedAt: 0,
      addedBy: null,
    },
  });
}

describe("handleMcpRequest", () => {
  describe("not configured (missing baseUrl)", () => {
    it("returns 503 when baseUrl is null", async () => {
      const result = await callMcp({ authorization: "Bearer tok" }, true, DEFAULT_PROVIDER, null);
      expect(result.statusCode).toBe(503);
      expect(JSON.parse(result.body).error).toContain("OAUTH_REDIRECT_BASE_URL");
    });
  });

  describe("token validation", () => {
    it("returns 401 with WWW-Authenticate when token is missing", async () => {
      const result = await callMcp({}, false);
      expect(result.statusCode).toBe(401);
      expect(result.responseHeaders["WWW-Authenticate"]).toContain("oauth-protected-resource");
      expect(JSON.parse(result.body).error).toBe("unauthorized");
    });

    it("returns 401 for invalid bearer token", async () => {
      const result = await callMcp({ authorization: "Bearer invalid" }, false);
      expect(result.statusCode).toBe(401);
      expect(result.responseHeaders["WWW-Authenticate"]).toContain(BASE_URL);
    });

    it("does not proxy on auth failure", async () => {
      await callMcp({ authorization: "Bearer invalid" }, false);
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("returns 401 for a valid token whose identity is no longer admitted", async () => {
      (accessMock.recheckIdentity as ReturnType<typeof vi.fn>).mockReturnValue({ status: "denied" });
      // The token itself is still valid — an access token would otherwise outlive a removal by an hour.
      const result = await callMcp({ authorization: "Bearer tok" }, true);
      expect(result.statusCode).toBe(401);
      expect(result.responseHeaders["WWW-Authenticate"]).toContain("oauth-protected-resource");
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("returns 503 rather than 401 when the allowlist cannot be read", async () => {
      (accessMock.recheckIdentity as ReturnType<typeof vi.fn>).mockReturnValue({ status: "unavailable" });
      const result = await callMcp({ authorization: "Bearer tok" }, true);
      expect(result.statusCode).toBe(503);
      // Not an authentication failure, so no challenge to re-authenticate against.
      expect(result.responseHeaders["WWW-Authenticate"]).toBeUndefined();
    });
  });

  describe("token validation — auth events (AII-708)", () => {
    it("records a 401 event with cause 'invalid' for a garbage token", async () => {
      (mcpOauth.verifyMcpToken as ReturnType<typeof vi.fn>).mockReturnValue({
        ok: false, reason: "invalid", clientId: null,
      });
      const result = await callMcp({ authorization: "Bearer garbage" }, false);
      expect(result.statusCode).toBe(401);
      expect(authEventsMock.recordAuthEvent).toHaveBeenCalledTimes(1);
      expect(authEventsMock.recordAuthEvent).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "401", cause: "invalid", clientId: null, email: null }),
      );
    });

    it("records a 401 event with cause 'expired' and the token's client_id for an expired token", async () => {
      (mcpOauth.verifyMcpToken as ReturnType<typeof vi.fn>).mockReturnValue({
        ok: false, reason: "expired", clientId: "client-1",
      });
      const req = new MockRequest("GET", { authorization: "Bearer expiredtok" });
      const res = new MockResponse();
      handleMcpRequest(req as never, res as never, DEFAULT_PROVIDER, BASE_URL);
      await res.done;
      expect(res.statusCode).toBe(401);
      expect(authEventsMock.recordAuthEvent).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "401", cause: "expired", clientId: "client-1" }),
      );
    });

    it("records a 401 event with cause 'allowlist' when a valid token's identity is no longer admitted", async () => {
      (accessMock.recheckIdentity as ReturnType<typeof vi.fn>).mockReturnValue({ status: "denied" });
      const result = await callMcp({ authorization: "Bearer tok" }, true);
      expect(result.statusCode).toBe(401);
      expect(authEventsMock.recordAuthEvent).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "401", cause: "allowlist", email: "user@example.com" }),
      );
    });

    it("derives clientPath from resolveClientPath for the 401 event", async () => {
      (mcpOauth.resolveClientPath as ReturnType<typeof vi.fn>).mockReturnValue("loopback");
      (mcpOauth.verifyMcpToken as ReturnType<typeof vi.fn>).mockReturnValue({
        ok: false, reason: "expired", clientId: "loopback-client",
      });
      const req = new MockRequest("GET", { authorization: "Bearer expiredtok" });
      const res = new MockResponse();
      handleMcpRequest(req as never, res as never, DEFAULT_PROVIDER, BASE_URL);
      await res.done;
      expect(mcpOauth.resolveClientPath).toHaveBeenCalledWith("loopback-client");
      expect(authEventsMock.recordAuthEvent).toHaveBeenCalledWith(
        expect.objectContaining({ clientPath: "loopback" }),
      );
    });

    it("does not record an auth event when the allowlist cannot be read (503, not a 401)", async () => {
      (accessMock.recheckIdentity as ReturnType<typeof vi.fn>).mockReturnValue({ status: "unavailable" });
      await callMcp({ authorization: "Bearer tok" }, true);
      expect(authEventsMock.recordAuthEvent).not.toHaveBeenCalled();
    });
  });

  describe("initialize / ping / notifications/initialized", () => {
    it("answers initialize without a memory provider", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}',
      );
      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.id).toBe(1);
      expect(parsed.result.protocolVersion).toBe("2025-03-26");
      expect(parsed.result.serverInfo.name).toBeTruthy();
      expect(parsed.result.serverInfo.version).toBeTruthy();
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("answers initialize the same way when a provider is configured, never proxying it", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        DEFAULT_PROVIDER,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
      );
      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.serverInfo).toBeDefined();
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("still requires auth for initialize", async () => {
      const result = await callMcp(
        { authorization: "Bearer invalid" },
        false,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
      );
      expect(result.statusCode).toBe(401);
    });

    it("answers ping without a memory provider", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":2,"method":"ping","params":{}}',
      );
      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.id).toBe(2);
      expect(parsed.result).toEqual({});
    });

    it("acknowledges notifications/initialized without a provider call", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}',
      );
      expect(result.statusCode).toBe(202);
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });
  });

  describe("tools/list", () => {
    it("omits a grant-only webhook from an admin session without the grant", async () => {
      mockRole("admin");
      vi.mocked(toolsClientMock.discoverTools).mockResolvedValue([{
        name: "deliver_github_webhook", description: "webhook", inputSchema: {},
        role: "admin", operation: "write", grant: "webhooks", grantOnly: true,
      }]);
      const result = await callMcp({ authorization: "Bearer tok" }, true, null, BASE_URL,
        "POST", '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
      expect(JSON.parse(result.body).result.tools.map((t: { name: string }) => t.name))
        .not.toContain("deliver_github_webhook");
    });

    it("returns every discovered read tool when sidecar is not configured", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.tools).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "get_tenant_health" }),
        expect.objectContaining({ name: "get_runner_mode" }),
        expect.objectContaining({ name: "list_projects" }),
        expect.objectContaining({ name: "list_in_flight_jobs" }),
        expect.objectContaining({ name: "get_issue_dispatch_status" }),
        expect.objectContaining({ name: "get_deploy_posture" }),
        expect.objectContaining({ name: "get_kg_status" }),
      ]));
    });

    it("does not call the sidecar for tools/list (discovery no longer touches the provider)", async () => {
      await callMcp(
        { authorization: "Bearer tok" },
        true,
        DEFAULT_PROVIDER,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("omits kg_* tools when no provider is configured, and lists them when it is (AII-641 courtesy kept after discovery)", async () => {
      const without = await callMcp({ authorization: "Bearer tok" }, true, null, BASE_URL, "POST", '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}');
      const namesWithout = JSON.parse(without.body).result.tools.map((t: { name: string }) => t.name);
      expect(namesWithout.some((n: string) => n.startsWith("kg_"))).toBe(false);
      expect(namesWithout).toContain("get_runner_mode");

      const withProvider = await callMcp({ authorization: "Bearer tok" }, true, DEFAULT_PROVIDER, BASE_URL, "POST", '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}');
      const namesWith = JSON.parse(withProvider.body).result.tools.map((t: { name: string }) => t.name);
      expect(namesWith).toContain("kg_hybrid_search");
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("a provider installed after boot makes kg_* visible with no restart (AII-1974)", async () => {
      const before = await callMcp({ authorization: "Bearer tok" }, true, null, BASE_URL, "POST", '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}');
      expect(JSON.parse(before.body).result.tools.some((t: { name: string }) => t.name.startsWith("kg_"))).toBe(false);

      // A set_kg_graph_source restart installs a provider through the same setter. The kg_*
      // handler itself reads that getter (src/restate/tools.ts), so a call reaches it too.
      const provider = {
        id: "sidecar",
        capabilities: { hybridSearch: true, neighbors: true, path: true, provenance: true, stalenessStamp: true },
        listTools: async () => [],
        callKgTool: async () => ({ ok: true as const, result: { hits: [] } }),
      };
      setKgMemoryProvider(provider);
      try {
        const after = await callMcp({ authorization: "Bearer tok" }, true, null, BASE_URL, "POST", '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}',
          null, undefined, undefined, undefined, undefined, false);
        expect(JSON.parse(after.body).result.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(["kg_hybrid_search", "kg_neighbors"]));
      } finally {
        setKgMemoryProvider(null);
      }
    });

    it("preserves the JSON-RPC id in the tools/list response", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        DEFAULT_PROVIDER,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":42,"method":"tools/list","params":{}}',
      );
      const parsed = JSON.parse(result.body);
      expect(parsed.id).toBe(42);
    });

    it("still answers 200 without get_tenant_health when discoverTools resolves an empty list", async () => {
      (toolsClientMock.discoverTools as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      const names = parsed.result.tools.map((t: { name: string }) => t.name);
      expect(names).not.toContain("get_tenant_health");
      // get_session_identity is listed unconditionally, independent of discoverTools.
      expect(names).toContain("get_session_identity");
    });
  });

  describe("tools/call — diagnostic tools", () => {
    it("handles get_tenant_health without calling the sidecar", async () => {
      (logMock.getInFlightJobs as ReturnType<typeof vi.fn>).mockReturnValue([{}, {}]);
      (configMock.getMappings as ReturnType<typeof vi.fn>).mockReturnValue({ proj1: {}, proj2: {} });
      (runnerModeMock.getRunnerMode as ReturnType<typeof vi.fn>).mockReturnValue({ mode: "gha", source: "db" });
      (dedupMock.getDb as ReturnType<typeof vi.fn>).mockReturnValue({
        prepare: vi.fn(() => ({ get: vi.fn(() => ({ n: 5 })), all: vi.fn(() => []) })),
      });

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_tenant_health", arguments: {} } }),
      );

      expect(mockHttpRequest).not.toHaveBeenCalled();
      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.runnerMode).toEqual({ mode: "gha", source: "db" });
      expect(data.inFlightJobCount).toBe(2);
      expect(data.pendingGapfillCount).toBe(5);
      expect(data.projectCount).toBe(2);
      expect(data.kgDegraded).toBe(false);
    });

    it("get_tenant_health includes kgDegraded=true when KG_EMBEDDINGS_DEGRADED=1", async () => {
      (deployNotifyMock.isKgDegraded as ReturnType<typeof vi.fn>).mockReturnValue(true);

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "get_tenant_health", arguments: {} } }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.kgDegraded).toBe(true);
    });

    it("get_tenant_health includes kgDegraded=false when KG_EMBEDDINGS_DEGRADED is unset", async () => {
      (deployNotifyMock.isKgDegraded as ReturnType<typeof vi.fn>).mockReturnValue(false);

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "get_tenant_health", arguments: {} } }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.kgDegraded).toBe(false);
    });

    it("get_tenant_health includes kgUnavailable=false and a reachable sidecar record when the last probe succeeded", async () => {
      sidecarHealth.reachable = true;
      sidecarHealth.toolsListed = true;
      sidecarHealth.lastError = null;
      sidecarHealth.checkedAt = 1_700_000_000_000;

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "get_tenant_health", arguments: {} } }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.kgUnavailable).toBe(false);
      expect(data.sidecar).toEqual({ reachable: true, toolsListed: true, lastError: null, checkedAt: 1_700_000_000_000 });
    });

    it("get_tenant_health includes kgUnavailable=true and the sidecar error when the last probe failed", async () => {
      sidecarHealth.reachable = false;
      sidecarHealth.toolsListed = false;
      sidecarHealth.lastError = "tools/list failed: ECONNREFUSED";
      sidecarHealth.checkedAt = 1_700_000_001_000;

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "get_tenant_health", arguments: {} } }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.kgUnavailable).toBe(true);
      expect(data.sidecar.lastError).toBe("tools/list failed: ECONNREFUSED");
    });

    it("get_tenant_health kgRefreshPreflight is null when runKgRefreshPreflight is not wired", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 15, method: "tools/call", params: { name: "get_tenant_health", arguments: {} } }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.kgRefreshPreflight).toBeNull();
    });

    it("get_tenant_health round-trips a populated kgRefreshPreflight from the orchestratorTools service", async () => {
      // get_tenant_health now reads its own KG_SOURCE_REPO env and calls runKgRefreshPreflight
      // directly inside src/restate/tools.ts (AII-710) rather than through a wired callback —
      // tools/call just has to pass the Restate response's content through untouched.
      const preflightResult: PreflightCheckResult = {
        ok: false,
        checkedAt: 1700000000000,
        results: [
          { repo: "org/kg-repo", grant: "contents:write", ok: true, status: 200 },
          { repo: "org/code-repo", grant: "contents:read", ok: false, status: 404 },
          {
            repo: "org/kg-repo",
            grant: "workflow:envelope",
            ok: false,
            status: 200,
            hint: "re-run workflow sync for the KG repo mapping (POST /api/mappings/<team>/sync-workflows)",
          },
          {
            repo: "BuildDownAI/bd-knowledge-graph-base",
            grant: "base:drift",
            ok: true,
            status: 200,
            hint: "derivative is 12 commits behind base; run bd-mega-kg-refresh to merge",
          },
        ],
      };
      (toolsClientMock.callTool as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        status: "ok",
        content: [{ type: "text", text: JSON.stringify({ ...buildTenantHealth(), kgRefreshPreflight: preflightResult }, null, 2) }],
      });

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 16, method: "tools/call", params: { name: "get_tenant_health", arguments: {} } }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.kgRefreshPreflight).toEqual(preflightResult);
    });

    it("returns 503 restate-unavailable when callTool reports the sidecar is unreachable", async () => {
      (toolsClientMock.callTool as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: "unavailable" });
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 17, method: "tools/call", params: { name: "get_tenant_health", arguments: {} } }),
      );
      expect(result.statusCode).toBe(503);
      expect(JSON.parse(result.body)).toEqual({ error: "restate-unavailable" });
    });

    it("carries the verified provider and subject into the caller", async () => {
      mockRole("user");
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 19, method: "tools/call", params: { name: "get_tenant_health", arguments: {} } }),
      );
      expect(result.statusCode).toBe(200);
      expect(toolsClientMock.callTool).toHaveBeenCalledWith(
        "get_tenant_health",
        {},
        expect.objectContaining({ kind: "human", email: "user@example.com", sub: "sub1", provider: "google", role: "user" }),
        undefined,
      );
    });

    it("passes structuredContent through when present and omits it when absent", async () => {
      (toolsClientMock.callTool as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        status: "ok",
        content: [{ type: "text", text: "created" }],
        structuredContent: { link: "https://o.example/api/auth/link/code", expiresAt: 61_000 },
      });
      const withContent = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "get_tenant_health", arguments: {} } }),
      );
      expect(JSON.parse(withContent.body).result.structuredContent).toEqual({
        link: "https://o.example/api/auth/link/code",
        expiresAt: 61_000,
      });

      (toolsClientMock.callTool as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        status: "ok",
        content: [{ type: "text", text: "plain" }],
      });
      const without = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "get_tenant_health", arguments: {} } }),
      );
      expect(JSON.parse(without.body).result).not.toHaveProperty("structuredContent");
    });

    it.each([
      ["get_tenant_health", {}],
      ["set_model_settings", { backend: "anthropic", model: "claude-sonnet-5-5", entry: null }],
    ])("passes %s to the ingress and returns its answer during a real hold", async (tool, toolArgs) => {
      const { callTool: realCallTool } = await vi.importActual<typeof import("../restate/tools-client.js")>("../restate/tools-client.js");
      // The production hold: the real deploy-hold module over a real settings table.
      const deployHold = await vi.importActual<typeof import("../deploy-hold.js")>("../deploy-hold.js");
      const { default: Database } = await import("better-sqlite3");
      const db = new Database(":memory:");
      db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      (dedupMock.getDb as ReturnType<typeof vi.fn>).mockReturnValue(db);
      deployHold.setDeployHold();
      const fake = fakeFetch({ [`POST /orchestratorTools/${tool}`]: [{ json: { content: [{ type: "text", text: "done" }] } }] });
      (toolsClientMock.callTool as ReturnType<typeof vi.fn>).mockImplementationOnce(
        (name: string, args: Record<string, unknown>, caller: Caller) =>
          realCallTool(name, args, caller, { fetchImpl: fake.fetch, restateReady: () => true }),
      );
      try {
        expect(deployHold.isDeployHeld()).toBe(true);
        const result = await callMcp(
          { authorization: "Bearer tok" },
          true,
          null,
          BASE_URL,
          "POST",
          JSON.stringify({ jsonrpc: "2.0", id: 18, method: "tools/call", params: { name: tool, arguments: toolArgs } }),
        );
        expect(result.statusCode).toBe(200);
        expect(JSON.stringify(JSON.parse(result.body))).toContain("done");
        expect(fake.calls).toHaveLength(1);
        expect(fake.calls[0].url.pathname).toBe(`/orchestratorTools/${tool}`);
      } finally {
        deployHold.clearDeployHold();
        expect(deployHold.isDeployHeld()).toBe(false);
        db.close();
      }
    });

    it.each<[string, Reply]>([
      ["a refused connection", () => {
        throw new Error("ECONNREFUSED");
      }],
      ["a 5xx answer", { status: 502, text: "boom" }],
    ])("keeps 503 restate-unavailable with no hold and %s", async (_label, ingressReply) => {
      const { callTool: realCallTool } = await vi.importActual<typeof import("../restate/tools-client.js")>("../restate/tools-client.js");
      const fake = fakeFetch({ "POST /orchestratorTools/get_tenant_health": [ingressReply] });
      (toolsClientMock.callTool as ReturnType<typeof vi.fn>).mockImplementationOnce(
        (name: string, args: Record<string, unknown>, caller: Caller) =>
          realCallTool(name, args, caller, { fetchImpl: fake.fetch, restateReady: () => true }),
      );
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 19, method: "tools/call", params: { name: "get_tenant_health", arguments: {} } }),
      );
      expect(fake.calls).toHaveLength(1);
      expect(result.statusCode).toBe(503);
      expect(JSON.parse(result.body)).toEqual({ error: "restate-unavailable" });
    });

    it("handles get_runner_mode", async () => {
      (runnerModeMock.getRunnerMode as ReturnType<typeof vi.fn>).mockReturnValue({ mode: "fly", source: "env" });

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_runner_mode", arguments: {} } }),
      );

      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toEqual({ mode: "fly", source: "env" });
    });

    it("handles list_projects — existing seven fields preserved", async () => {
      vi.mocked(configMock.getMappings).mockReturnValue({
        "AII": makeMapping({
          owner: "BuildDownAI",
          repo: "AI-Implement",
          paused: true,
          executionMode: "fly-machines",
          planningEnabled: true,
          maxInProgressAiIssues: 5,
        }),
      });

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_projects", arguments: {} } }),
      );

      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toHaveLength(1);
      expect(data[0].teamKey).toBe("AII");
      expect(data[0].repo).toBe("BuildDownAI/AI-Implement");
      expect(data[0].paused).toBe(true);
      expect(data[0].executionMode).toBe("fly-machines");
      expect(data[0].provider).toBe("anthropic");
      expect(data[0].planningEnabled).toBe(true);
      expect(data[0].maxInProgressAiIssues).toBe(5);
    });

    it("handles list_projects — extended per-project settings", async () => {
      vi.mocked(configMock.getMappings).mockReturnValue({
        "AII": makeMapping({
          defaultBranch: "develop",
          workflowFile: "custom-implement.yml",
          sessionMode: "hybrid",
          autoMerge: true,
          maxTurns: 40,
          maxIterations: 2,
          maxJobMinutes: 60,
          branchPrefix: "feat",
          skillsRepo: "org/skills",
          referenceRepos: [{ repo: "https://github.com/org/source", path: "refs/source", ref: "v1.1.0" }],
          dependencyTokenScope: "installation",
          sensitiveAddPatterns: ["*.pem", "secrets/**"],
          sensitiveAllowPatterns: ["public/**"],
          machineCpus: 4,
          machineMemoryMb: 8192,
          awsRegion: "us-east-1",
          planningWorkflowFile: "custom-plan.yml",
          autoApprovePlans: false,
        }),
      });

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_projects", arguments: {} } }),
      );

      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toHaveLength(1);
      const p = data[0];
      expect(p.defaultBranch).toBe("develop");
      expect(p.workflowFile).toBe("custom-implement.yml");
      expect(p.sessionMode).toBe("hybrid");
      expect(p.autoMerge).toBe(true);
      expect(p.maxTurns).toBe(40);
      expect(p.maxIterations).toBe(2);
      expect(p.maxJobMinutes).toBe(60);
      expect(p.branchPrefix).toBe("feat");
      expect(p.skillsRepo).toBe("org/skills");
      // Entries round-trip whole: the tool projects named fields, so a dropped one is silent.
      expect(p.referenceRepos).toEqual([
        { repo: "https://github.com/org/source", path: "refs/source", ref: "v1.1.0" },
      ]);
      expect(p.dependencyTokenScope).toBe("installation");
      expect(p.sensitiveAddPatterns).toEqual(["*.pem", "secrets/**"]);
      expect(p.sensitiveAllowPatterns).toEqual(["public/**"]);
      expect(p.machineCpus).toBe(4);
      expect(p.machineMemoryMb).toBe(8192);
      expect(p.awsRegion).toBe("us-east-1");
      expect(p.planningWorkflowFile).toBe("custom-plan.yml");
      expect(p.autoApprovePlans).toBe(false);
    });

    it("handles list_projects — null-able caps return null, not fabricated defaults", async () => {
      vi.mocked(configMock.getMappings).mockReturnValue({ "AII": makeMapping() });

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_projects", arguments: {} } }),
      );

      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      const p = data[0];
      expect(p.maxTurns).toBeNull();
      expect(p.maxIterations).toBeNull();
      expect(p.maxJobMinutes).toBeNull();
      expect(p.branchPrefix).toBeNull();
      expect(p.skillsRepo).toBeNull();
      expect(p.dependencyTokenScope).toBeNull();
      expect(p.awsRegion).toBeNull();
      expect(p.sensitiveAddPatterns).toBeNull();
      expect(p.sensitiveAllowPatterns).toBeNull();
    });

    it("handles list_projects — extraEnv is absent from output", async () => {
      vi.mocked(configMock.getMappings).mockReturnValue({
        "AII": makeMapping({ extraEnv: { API_KEY: "do-not-expose", DB_PASS: "also-secret" } }),
      });

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_projects", arguments: {} } }),
      );

      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data[0]).not.toHaveProperty("extraEnv");
      // Also verify key names are not exposed
      expect(JSON.stringify(data)).not.toContain("API_KEY");
      expect(JSON.stringify(data)).not.toContain("DB_PASS");
    });

    it("handles list_in_flight_jobs", async () => {
      const now = Date.now();
      (logMock.getInFlightJobs as ReturnType<typeof vi.fn>).mockReturnValue([
        {
          id: 7,
          issueIdentifier: "AII-99",
          issueTitle: "Add feature",
          repo: "org/repo",
          phase: "implementation",
          status: "running",
          dispatchedAt: now - 60_000,
        },
      ]);

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_in_flight_jobs", arguments: {} } }),
      );

      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toHaveLength(1);
      expect(data[0].issueIdentifier).toBe("AII-99");
      expect(data[0].elapsedSeconds).toBeGreaterThanOrEqual(60);
    });

    it("list_in_flight_jobs tolerates null issueIdentifier for kg-refresh rows", async () => {
      const now = Date.now();
      (logMock.getInFlightJobs as ReturnType<typeof vi.fn>).mockReturnValue([
        {
          id: 42,
          issueIdentifier: null,
          issueTitle: null,
          repo: null,
          phase: "kg-refresh",
          status: "dispatched",
          dispatchedAt: now - 30_000,
        },
      ]);

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "list_in_flight_jobs", arguments: {} } }),
      );

      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toHaveLength(1);
      expect(data[0].issueIdentifier).toBeNull();
      expect(data[0].phase).toBe("kg-refresh");
      expect(data[0].elapsedSeconds).toBeGreaterThanOrEqual(30);
    });

    // Through /mcp only the route is proven here; the handler's reads of real rows are tools.test.ts's.
    it("handles get_issue_dispatch_status for an unknown issue", async () => {
      (dedupMock.getDb as ReturnType<typeof vi.fn>).mockReturnValue({
        prepare: (_sql: string) => ({
          all: vi.fn(() => []),
          get: vi.fn(() => undefined),
        }),
      });

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({
          jsonrpc: "2.0", id: 6, method: "tools/call",
          params: { name: "get_issue_dispatch_status", arguments: { identifier: "AII-999" } },
        }),
      );

      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.identifier).toBe("AII-999");
      expect(data.inFlight).toBe(false);
      expect(data.inDedupWindow).toBe(false);
      expect(data.recentDispatches).toHaveLength(0);
    });

    it("returns error content when identifier is missing", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({
          jsonrpc: "2.0", id: 7, method: "tools/call",
          params: { name: "get_issue_dispatch_status", arguments: {} },
        }),
      );

      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.error).toContain("identifier is required");
    });

    it("handles get_deploy_posture — returns all required fields", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "get_deploy_posture", arguments: {} } }),
      );

      expect(mockHttpRequest).not.toHaveBeenCalled();
      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toMatchObject({
        autoDeploy: true,
        watchedRepo: "BuildDownAI/AI-Implement",
        watchedRef: "testing",
        upToDate: false,
        mergeCost: "deploy+image",
      });
      expect(data).toHaveProperty("deploy");
      expect(data).toHaveProperty("runnerChannel");
      expect(data.runnerChannel).toMatchObject({ channelTag: "next" });
    });

    it("get_deploy_posture — registry failure yields channelCommit null without error", async () => {
      (deployPostureMock.getDeployPosture as ReturnType<typeof vi.fn>).mockResolvedValue({
        autoDeploy: true,
        watchedRepo: "BuildDownAI/AI-Implement",
        watchedRef: "testing",
        runningCommit: "aaa",
        headCommit: "bbb",
        upToDate: false,
        deploy: { held: false, inFlight: false, lastOutcome: null },
        runnerChannel: { image: "ghcr.io/builddownai/ai-implement-runner", channelTag: "next", channelCommit: null, matchesHead: null },
        mergeCost: "deploy+image",
      });

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "get_deploy_posture", arguments: {} } }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.runnerChannel.channelCommit).toBeNull();
      expect(data.runnerChannel.matchesHead).toBeNull();
    });

    it("get_deploy_posture — unauthenticated request returns 401", async () => {
      const result = await callMcp({ authorization: "Bearer invalid" }, false);
      expect(result.statusCode).toBe(401);
    });

    it("handles get_kg_status — composes the status from the KgRepo marker and the last-refresh record", async () => {
      const lastRefresh = { ok: true as const, at: 1735689600000, detail: "no diff", stampBefore: "a", stampAfter: "b" };
      // AII-683: get_kg_status reads the boot-time tool deps and the KgRepo object, not a handle.
      setKgRefreshToolDeps({
        kgSourceRepo: "org/kg",
        isDeployHeld: () => false,
        callbackConfigured: () => true,
        mappingExists: () => true,
        freeBytes: () => Number.MAX_SAFE_INTEGER,
        runPreflight: async () => ({ ok: true, checkedAt: 0, results: [] }) as PreflightCheckResult,
        persistPreflightFailure: () => {},
        readStatusRecord: () => lastRefresh,
        readServedStamp: async () => null,
      });
      const status = {
        running: false,
        deployHeld: false,
        kgDegraded: false,
        ...sidecarHealthFields(),
        servedStamp: "b",
        lastRefresh,
        stage: "serving",
        materialize: "direct",
        executionMode: { effective: "github-actions", source: "kg-setting", setting: "github-actions" },
        runProfile: { backend: "github-actions", config: { cpuKind: "performance", cpus: 2, memoryMb: 8192, idleTimeoutMs: 604800000 }, source: "default" },
        flyMachine: { cpuKind: "performance", cpus: 2, memoryMb: 8192, idleTimeoutMs: 604800000, source: "default" },
        restate: null,
        currentRun: null,
      };

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "get_kg_status", arguments: {} } }),
      );

      expect(mockHttpRequest).not.toHaveBeenCalled();
      expect(result.statusCode).toBe(200);
      expect(toolsClientMock.callTool).toHaveBeenCalledWith("get_kg_status", {}, expect.objectContaining({ kind: "human" }), undefined);
      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toEqual(status);
    });

    it("get_kg_status — returns a graceful error when getKgStatus is not wired (KG unconfigured)", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "get_kg_status", arguments: {} } }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.error).toContain("KG refresh is not configured");
    });

    it("get_kg_status — unauthenticated request returns 401", async () => {
      const result = await callMcp({ authorization: "Bearer invalid" }, false);
      expect(result.statusCode).toBe(401);
    });

    it("get_session_identity returns email, provider, and role for a user identity", async () => {
      mockRole("user");
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: "get_session_identity", arguments: {} } }),
      );
      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toEqual({
        kind: "human",
        email: "user@example.com",
        provider: "google",
        role: "user",
        token: FIXTURE_TOKEN_INFO,
        refresh: null,
      });
    });

    it("get_session_identity returns role: null for an entry-less identity", async () => {
      mockRole(null);
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "get_session_identity", arguments: {} } }),
      );
      expect(result.statusCode).toBe(200);
      const data = JSON.parse(JSON.parse(result.body).result.content[0].text);
      expect(data).toEqual({
        kind: "human",
        email: "user@example.com",
        provider: "google",
        role: null,
        token: FIXTURE_TOKEN_INFO,
        refresh: null,
      });
    });

    it("get_session_identity returns kind: 'human' for an OAuth identity", async () => {
      mockRole("user");
      (mcpOauth.verifyMcpToken as ReturnType<typeof vi.fn>).mockReturnValue({
        ok: true,
        identity: { kind: "human", email: "user@example.com", sub: "sub1", provider: "google", clientId: null },
        token: FIXTURE_TOKEN_INFO,
      });
      const req = new MockRequest("POST", { authorization: "Bearer tok" }, JSON.stringify({
        jsonrpc: "2.0", id: 32, method: "tools/call", params: { name: "get_session_identity", arguments: {} },
      }));
      const res = new MockResponse();
      handleMcpRequest(req as never, res as never, null, BASE_URL);
      await res.done;
      expect(res.statusCode).toBe(200);
      const data = JSON.parse(JSON.parse(res.body).result.content[0].text);
      expect(data).toEqual({
        kind: "human",
        email: "user@example.com",
        provider: "google",
        role: "user",
        token: FIXTURE_TOKEN_INFO,
        refresh: null,
      });
    });

    it("get_session_identity returns refresh.expiresAt when the refresh authority reports a live refresh token", async () => {
      mockRole("user");
      (mcpOauth.getRefreshExpiry as ReturnType<typeof vi.fn>).mockResolvedValue(1_700_100_000_000);
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "get_session_identity", arguments: {} } }),
      );
      expect(result.statusCode).toBe(200);
      const data = JSON.parse(JSON.parse(result.body).result.content[0].text);
      expect(data.refresh).toEqual({ expiresAt: 1_700_100_000_000 });
    });

    it("get_session_identity answers refresh: null, not an error, when the refresh authority (Operator/Restate) is unavailable", async () => {
      mockRole("user");
      (mcpOauth.getRefreshExpiry as ReturnType<typeof vi.fn>).mockResolvedValue(null);
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 34, method: "tools/call", params: { name: "get_session_identity", arguments: {} } }),
      );
      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.refresh).toBeNull();
    });
  });

  describe("tools/list — write tier", () => {
    it("includes trigger_kg_refresh for an admin identity", async () => {
      mockRole("admin");
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      const names = JSON.parse(result.body).result.tools.map((t: { name: string }) => t.name);
      expect(names).toContain("trigger_kg_refresh");
    });

    it("omits trigger_kg_refresh for a user identity", async () => {
      mockRole("user");
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      const names = JSON.parse(result.body).result.tools.map((t: { name: string }) => t.name);
      expect(names).not.toContain("trigger_kg_refresh");
    });

    it("tools/list as admin lists all six write tools", async () => {
      mockRole("admin");
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      const names = JSON.parse(result.body).result.tools.map((t: { name: string }) => t.name);
      expect(names).toEqual(expect.arrayContaining([
        "trigger_kg_refresh",
        "set_runner_mode",
        "pause_project",
        "set_project_run_limit",
        "import_environment_credential",
        "add_project",
        "trigger_workflow_sync",
        "clear_dispatch_dedup",
        "release_dispatch_reservation",
        "set_kg_base_settings",
      ]));
    });

    it("tools/list as user lists none of the six write tools", async () => {
      mockRole("user");
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      const names = JSON.parse(result.body).result.tools.map((t: { name: string }) => t.name);
      for (const writeTool of [
        "trigger_kg_refresh",
        "set_runner_mode",
        "pause_project",
        "set_project_run_limit",
        "import_environment_credential",
        "add_project",
        "trigger_workflow_sync",
        "clear_dispatch_dedup",
        "release_dispatch_reservation",
        "set_kg_base_settings",
      ]) {
        expect(names).not.toContain(writeTool);
      }
    });

    it("tools/list as user lists unpark_issue and no other write tool", async () => {
      mockRole("user");
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      const names = JSON.parse(result.body).result.tools.map((t: { name: string }) => t.name);
      const writeNames = DISCOVERED_TOOLS.filter((t) => t.operation === "write").map((t) => t.name);
      expect(writeNames).toContain("unpark_issue");
      expect(names.filter((name: string) => writeNames.includes(name))).toEqual(["unpark_issue"]);
    });

    it("lists get_session_identity and every existing read tool for both roles", async () => {
      const expectedReads = [
        "get_tenant_health",
        "list_orchestrator_warnings",
        "get_runner_mode",
        "list_projects",
        "list_in_flight_jobs",
        "get_session_machine",
        "list_session_machines",
        "get_issue_dispatch_status",
        "list_parked_issues",
        "get_issue_report_card",
        "get_fleet_report",
        "get_reviewer_scorecard",
        "get_deploy_posture",
        "get_kg_status",
        "get_session_identity",
      ];

      mockRole("admin");
      const adminResult = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      const adminNames = JSON.parse(adminResult.body).result.tools.map((t: { name: string }) => t.name);

      mockRole("user");
      const userResult = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      const userNames = JSON.parse(userResult.body).result.tools.map((t: { name: string }) => t.name);

      for (const name of expectedReads) {
        expect(adminNames).toContain(name);
        expect(userNames).toContain(name);
      }
    });

    it("lists privileged read tools for admins only", async () => {
      mockRole("admin");
      const adminResult = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      const adminNames = JSON.parse(adminResult.body).result.tools.map((t: { name: string }) => t.name);

      mockRole("user");
      const userResult = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      const userNames = JSON.parse(userResult.body).result.tools.map((t: { name: string }) => t.name);

      expect(adminNames).toEqual(expect.arrayContaining(["get_review_fix_attempt", "get_review_fix_activity", "get_fly_setup"]));
      expect(userNames).not.toContain("get_review_fix_attempt");
      expect(userNames).not.toContain("get_review_fix_activity");
      expect(userNames).not.toContain("get_fly_setup");
    });
  });

  describe("tools/call — review-fix read tools", () => {
    afterEach(() => {
      setReviewFixAttemptsFacade(null);
    });

    it("routes get_fly_setup for an admin", async () => {
      mockRole("admin");
      const result = await callMcp(
        { authorization: "Bearer tok" }, true, null, BASE_URL, "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_fly_setup", arguments: {} } }),
      );
      const reply = JSON.parse(result.body).result;
      expect(reply.isError).toBeFalsy();
      expect(JSON.parse(reply.content[0].text)).toHaveProperty("reachable", null);
    });

    it("as admin, calls get_review_fix_attempt and returns the status envelope", async () => {
      mockRole("admin");
      setReviewFixAttemptsFacade({
        getAttempt: vi.fn(async () => ({
          status: "ok" as const,
          attempt: {
            attemptId: "attempt-1",
            owner: { kind: "restate", attemptId: "attempt-1" },
            execution: null,
            deadlineAt: 1,
            pendingFeedback: false,
            snapshot: null,
            state: "running",
            evidenceComplete: false,
            terminationConfirmed: false,
            cycles: [],
          },
        })),
        getActivity: vi.fn(),
      });

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({
          jsonrpc: "2.0",
          id: 80,
          method: "tools/call",
          params: {
            name: "get_review_fix_attempt",
            arguments: { attemptId: "attempt-1" },
            _meta: { idempotencyKey: "not-validated-for-reads!" },
          },
        }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      expect(JSON.parse(parsed.result.content[0].text)).toEqual({
        status: "ok",
        attempt: expect.objectContaining({
          attemptId: "attempt-1",
          evidenceComplete: false,
          terminationConfirmed: false,
        }),
      });
      expect(toolsClientMock.callTool).toHaveBeenLastCalledWith(
        "get_review_fix_attempt",
        { attemptId: "attempt-1" },
        { kind: "human", email: "user@example.com", sub: "sub1", provider: "google", role: "admin", grants: [] },
        undefined,
      );
    });

    it("as user, refuses get_review_fix_activity before the facade runs", async () => {
      mockRole("user");
      const getActivity = vi.fn();
      setReviewFixAttemptsFacade({ getAttempt: vi.fn(), getActivity });

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({
          jsonrpc: "2.0",
          id: 81,
          method: "tools/call",
          params: { name: "get_review_fix_activity", arguments: { attemptId: "attempt-1" } },
        }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toBe("forbidden: get_review_fix_activity requires the admin role");
      expect(getActivity).not.toHaveBeenCalled();
    });
  });

  describe("tools/call — write tier (trigger_kg_refresh)", () => {
    it("trigger_kg_refresh is listed exactly once for an admin", async () => {
      mockRole("admin");
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      const names = JSON.parse(result.body).result.tools.map((t: { name: string }) => t.name);
      const writeToolNames = names.filter((n: string) => n === "trigger_kg_refresh");
      expect(writeToolNames).toEqual(["trigger_kg_refresh"]);
    });

    it("as admin, returns the injected triggerKgRefresh result verbatim", async () => {
      mockRole("admin");
      const triggerMock = vi.fn(async () => ({ status: 202, body: { accepted: true } }));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 40, method: "tools/call", params: { name: "trigger_kg_refresh", arguments: {} } }),
        undefined,
        undefined,
        undefined,
        triggerMock,
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toEqual({ status: 202, body: { refreshing: true, triggerId: "trig-1" } });
      expect(triggerMock).toHaveBeenCalledOnce();
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\[mcp\] write tool=trigger_kg_refresh actor=user@example\.com role=admin result=ok/),
      );
    });

    it("as user, returns isError forbidden and never calls triggerKgRefresh", async () => {
      mockRole("user");
      const triggerMock = vi.fn(async () => ({ status: 202, body: { accepted: true } }));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "trigger_kg_refresh", arguments: {} } }),
        undefined,
        undefined,
        undefined,
        triggerMock,
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toBe("forbidden: trigger_kg_refresh requires the admin role");
      expect(triggerMock).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\[mcp\] write tool=trigger_kg_refresh actor=user@example\.com role=user result=forbidden/),
      );
    });




    it.each(["dryRun", "acceptNewBaseline"])("as admin, %s:true is refused with option-removed and triggerKgRefresh is never called (AII-1263)", async (option) => {
      mockRole("admin");
      const triggerMock = vi.fn(async () => ({ status: 202, body: { accepted: true } }));

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 45, method: "tools/call", params: { name: "trigger_kg_refresh", arguments: { [option]: true } } }),
        undefined,
        undefined,
        undefined,
        triggerMock,
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(JSON.parse(parsed.result.content[0].text)).toEqual({ status: 400, body: { error: "option-removed", option } });
      expect(triggerMock).not.toHaveBeenCalled();
    });

    it.each([{}, { dryRun: false, acceptNewBaseline: false }])("as admin, %j runs a real refresh with the actor's email", async (args) => {
      mockRole("admin");
      const triggerMock = vi.fn(async () => ({ status: 202, body: { accepted: true } }));

      await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 46, method: "tools/call", params: { name: "trigger_kg_refresh", arguments: args } }),
        undefined,
        undefined,
        undefined,
        triggerMock,
      );

      expect(triggerMock).toHaveBeenCalledWith("user@example.com");
    });

    it("as user, acceptNewBaseline:true is refused and triggerKgRefresh is never called (AII-628)", async () => {
      mockRole("user");
      const triggerMock = vi.fn(async () => ({ status: 202, body: { accepted: true } }));

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 51, method: "tools/call", params: { name: "trigger_kg_refresh", arguments: { acceptNewBaseline: true } } }),
        undefined,
        undefined,
        undefined,
        triggerMock,
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toBe("forbidden: trigger_kg_refresh requires the admin role");
      expect(triggerMock).not.toHaveBeenCalled();
    });

    it("when the kg-refresh tool deps are not set, answers 501 kg-source-repo-not-configured", async () => {
      mockRole("admin");
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 43, method: "tools/call", params: { name: "trigger_kg_refresh", arguments: {} } }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      expect(JSON.parse(parsed.result.content[0].text)).toEqual({ status: 501, body: { error: "kg-source-repo-not-configured" } });
    });

    it("unauthenticated request returns 401 before any tool dispatch", async () => {
      const triggerMock = vi.fn(async () => ({ status: 202, body: { accepted: true } }));
      const result = await callMcp(
        { authorization: "Bearer invalid" },
        false,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 44, method: "tools/call", params: { name: "trigger_kg_refresh", arguments: {} } }),
        undefined,
        undefined,
        undefined,
        triggerMock,
      );
      expect(result.statusCode).toBe(401);
      expect(triggerMock).not.toHaveBeenCalled();
    });

  });

  describe("tools/call — write tier (set_runner_mode, pause_project, add_project, trigger_workflow_sync, clear_dispatch_dedup)", () => {
    it("set_kg_base_settings: forwards admin arguments and the caller-scoped idempotency key", async () => {
      mockRole("admin");
      const args = { codeRepo: "owner/kg", graphLabel: "Knowledge graph" };
      vi.mocked(toolsClientMock.callTool).mockResolvedValueOnce({
        status: "ok",
        content: [{ type: "text", text: JSON.stringify({ saved: true, ...args, restartNeeded: true }) }],
      });
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({
          jsonrpc: "2.0", id: 60, method: "tools/call",
          params: { name: "set_kg_base_settings", arguments: args, _meta: { idempotencyKey: "kg-base-1" } },
        }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      expect(JSON.parse(parsed.result.content[0].text)).toMatchObject({
        saved: true, codeRepo: args.codeRepo, graphLabel: args.graphLabel, restartNeeded: true,
      });
      expect(toolsClientMock.callTool).toHaveBeenCalledExactlyOnceWith(
        "set_kg_base_settings", args,
        expect.objectContaining({ kind: "human", email: "user@example.com", role: "admin" }),
        { idempotencyKey: "user@example.com:kg-base-1" },
      );
    });

    it("set_project_execution_mode: as admin, forwards the team key and mode with an idempotency key", async () => {
      mockRole("admin");
      vi.mocked(setProjectExecutionModeAction).mockReturnValue({ ok: true, teamKey: "AII", executionMode: "github-actions" });
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({
          jsonrpc: "2.0", id: 59, method: "tools/call",
          params: { name: "set_project_execution_mode", arguments: { teamKey: "AII", mode: "github-actions" }, _meta: { idempotencyKey: "switch-1" } },
        }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      expect(JSON.parse(parsed.result.content[0].text)).toEqual({ teamKey: "AII", executionMode: "github-actions" });
      expect(setProjectExecutionModeAction).toHaveBeenCalledWith(expect.any(Object), "AII", "github-actions");
      expect(toolsClientMock.callTool).toHaveBeenLastCalledWith(
        "set_project_execution_mode", { teamKey: "AII", mode: "github-actions" },
        expect.objectContaining({ role: "admin" }), { idempotencyKey: "user@example.com:switch-1" },
      );
      expect(logSpy).toHaveBeenCalledWith(
        "[mcp] write tool=set_project_execution_mode actor=user@example.com role=admin result=ok kind=human teamKey=AII mode=github-actions",
      );
    });

    it("set_runner_mode: as admin, calls setRunnerMode with the parsed args and returns its result", async () => {
      mockRole("admin");
      const setRunnerModeMock = vi.fn(() => ({ status: 200, body: { mode: "gha", source: "db" } }));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 60, method: "tools/call", params: { name: "set_runner_mode", arguments: { mode: "gha" } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { setRunnerMode: setRunnerModeMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toEqual({ status: 200, body: { mode: "gha", source: "db" } });
      expect(setRunnerModeMock).toHaveBeenCalledWith({ mode: "gha" });
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\[mcp\] write tool=set_runner_mode actor=user@example\.com role=admin result=ok/),
      );
    });

    it("set_runner_mode: as admin, passes mode \"local\" through to setRunnerMode unchanged (the action validates the mode, not the tool)", async () => {
      mockRole("admin");
      const setRunnerModeMock = vi.fn(() => ({ status: 200, body: { mode: "local", source: "db" } }));
      vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 62, method: "tools/call", params: { name: "set_runner_mode", arguments: { mode: "local" } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { setRunnerMode: setRunnerModeMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      expect(JSON.parse(parsed.result.content[0].text)).toEqual({ status: 200, body: { mode: "local", source: "db" } });
      expect(setRunnerModeMock).toHaveBeenCalledWith({ mode: "local" });
    });

    it.each(["bogus", "shadow"])("set_runner_mode: as admin, the mode %s reaches setRunnerMode and returns the action's own 400", async (mode) => {
      mockRole("admin");
      const setRunnerModeMock = vi.fn(() => ({ status: 400, body: { error: "mode must be one of: default, gha, fly, local" } }));
      vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 63, method: "tools/call", params: { name: "set_runner_mode", arguments: { mode } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { setRunnerMode: setRunnerModeMock },
      );

      const parsed = JSON.parse(result.body);
      expect(JSON.parse(parsed.result.content[0].text)).toEqual({ status: 400, body: { error: "mode must be one of: default, gha, fly, local" } });
      expect(setRunnerModeMock).toHaveBeenCalledWith({ mode });
    });

    it("set_runner_mode: as user, returns isError forbidden and never calls setRunnerMode", async () => {
      mockRole("user");
      const setRunnerModeMock = vi.fn(() => ({ status: 200, body: { mode: "gha", source: "db" } }));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 61, method: "tools/call", params: { name: "set_runner_mode", arguments: { mode: "gha" } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { setRunnerMode: setRunnerModeMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toBe("forbidden: set_runner_mode requires the admin role");
      expect(setRunnerModeMock).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\[mcp\] write tool=set_runner_mode actor=user@example\.com role=user result=forbidden/),
      );
    });

    it("pause_project: as admin, calls pauseProject with teamKey and paused and returns its result", async () => {
      mockRole("admin");
      const pauseProjectMock = vi.fn(() => ({ status: 200, body: { updated: true, paused: true } }));

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 62, method: "tools/call", params: { name: "pause_project", arguments: { teamKey: "AII", paused: true } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { pauseProject: pauseProjectMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toEqual({ status: 200, body: { updated: true, paused: true } });
      expect(pauseProjectMock).toHaveBeenCalledWith("AII", true);
    });

    it("pause_project: as user, returns isError forbidden and never calls pauseProject", async () => {
      mockRole("user");
      const pauseProjectMock = vi.fn(() => ({ status: 200, body: { updated: true, paused: true } }));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 63, method: "tools/call", params: { name: "pause_project", arguments: { teamKey: "AII", paused: true } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { pauseProject: pauseProjectMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toBe("forbidden: pause_project requires the admin role");
      expect(pauseProjectMock).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\[mcp\] write tool=pause_project actor=user@example\.com role=user result=forbidden/),
      );
    });

    it("add_project: as admin, calls addProject with the parsed args and returns its result", async () => {
      mockRole("admin");
      const addProjectMock = vi.fn(() => ({ status: 202, body: { teamKey: "AII", syncJobId: 5 } }));
      const args = { teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main" };

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 64, method: "tools/call", params: { name: "add_project", arguments: args } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { addProject: addProjectMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toEqual({ status: 202, body: { teamKey: "AII", syncJobId: 5 } });
      expect(addProjectMock).toHaveBeenCalledWith(args);
    });

    it("add_project: as admin, refuses an existing project with the typed error and logs result=error", async () => {
      mockRole("admin");
      vi.mocked(configMock.mappingRowExists).mockReturnValueOnce(true);
      const addProjectMock = vi.fn(() => ({ status: 202, body: { teamKey: "AII", syncJobId: 5 } }));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 66, method: "tools/call", params: { name: "add_project", arguments: { teamKey: "AII" } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { addProject: addProjectMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toBe("project-exists: AII. Use update_project_settings to change it.");
      expect(addProjectMock).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\[mcp\] write tool=add_project actor=user@example\.com role=admin result=error/),
      );
    });

    it("add_project: as user, returns isError forbidden and never calls addProject", async () => {
      mockRole("user");
      const addProjectMock = vi.fn(() => ({ status: 202, body: { teamKey: "AII", syncJobId: 5 } }));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({
          jsonrpc: "2.0", id: 65, method: "tools/call",
          params: { name: "add_project", arguments: { teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main" } },
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        { addProject: addProjectMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toBe("forbidden: add_project requires the admin role");
      expect(addProjectMock).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\[mcp\] write tool=add_project actor=user@example\.com role=user result=forbidden/),
      );
    });

    it("trigger_workflow_sync: as admin, calls triggerWorkflowSync with teamKey and returns its result", async () => {
      mockRole("admin");
      const triggerWorkflowSyncMock = vi.fn(() => ({ status: 202, body: { teamKey: "AII", syncJobId: 7 } }));

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 66, method: "tools/call", params: { name: "trigger_workflow_sync", arguments: { teamKey: "AII" } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { triggerWorkflowSync: triggerWorkflowSyncMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toEqual({ status: 202, body: { teamKey: "AII", syncJobId: 7 } });
      expect(triggerWorkflowSyncMock).toHaveBeenCalledWith("AII");
    });

    it("trigger_workflow_sync: as user, returns isError forbidden and never calls triggerWorkflowSync", async () => {
      mockRole("user");
      const triggerWorkflowSyncMock = vi.fn(() => ({ status: 202, body: { teamKey: "AII", syncJobId: 7 } }));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 67, method: "tools/call", params: { name: "trigger_workflow_sync", arguments: { teamKey: "AII" } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { triggerWorkflowSync: triggerWorkflowSyncMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toBe("forbidden: trigger_workflow_sync requires the admin role");
      expect(triggerWorkflowSyncMock).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\[mcp\] write tool=trigger_workflow_sync actor=user@example\.com role=user result=forbidden/),
      );
    });

    it("clear_dispatch_dedup: as admin, calls clearDispatchDedup with issueId and returns its result", async () => {
      mockRole("admin");
      const clearDispatchDedupMock = vi.fn(() => ({ status: 200, body: { deleted: true } }));

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 68, method: "tools/call", params: { name: "clear_dispatch_dedup", arguments: { issueId: "uuid-1" } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { clearDispatchDedup: clearDispatchDedupMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data).toEqual({ status: 200, body: { deleted: true } });
      expect(clearDispatchDedupMock).toHaveBeenCalledWith("uuid-1");
    });

    it("clear_dispatch_dedup: as user, returns isError forbidden and never calls clearDispatchDedup", async () => {
      mockRole("user");
      const clearDispatchDedupMock = vi.fn(() => ({ status: 200, body: { deleted: true } }));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 69, method: "tools/call", params: { name: "clear_dispatch_dedup", arguments: { issueId: "uuid-1" } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { clearDispatchDedup: clearDispatchDedupMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toBe("forbidden: clear_dispatch_dedup requires the admin role");
      expect(clearDispatchDedupMock).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\[mcp\] write tool=clear_dispatch_dedup actor=user@example\.com role=user result=forbidden/),
      );
    });

    it("set_runner_mode: missing mode returns 400 and never calls setRunnerMode", async () => {
      mockRole("admin");
      const setRunnerModeMock = vi.fn(() => ({ status: 200, body: { mode: "gha", source: "db" } }));

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 70, method: "tools/call", params: { name: "set_runner_mode", arguments: {} } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { setRunnerMode: setRunnerModeMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.status).toBe(400);
      expect(data.body.error).toContain("mode is required");
      expect(setRunnerModeMock).not.toHaveBeenCalled();
    });

    it("pause_project: missing teamKey returns 400 and never calls pauseProject", async () => {
      mockRole("admin");
      const pauseProjectMock = vi.fn(() => ({ status: 200, body: { updated: true, paused: true } }));

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 72, method: "tools/call", params: { name: "pause_project", arguments: { paused: true } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { pauseProject: pauseProjectMock },
      );

      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.status).toBe(400);
      expect(data.body.error).toContain("teamKey is required");
      expect(pauseProjectMock).not.toHaveBeenCalled();
    });

    it("pause_project: missing paused returns 400 and never calls pauseProject", async () => {
      mockRole("admin");
      const pauseProjectMock = vi.fn(() => ({ status: 200, body: { updated: true, paused: true } }));

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 73, method: "tools/call", params: { name: "pause_project", arguments: { teamKey: "AII" } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { pauseProject: pauseProjectMock },
      );

      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.status).toBe(400);
      expect(data.body.error).toContain("paused is required");
      expect(pauseProjectMock).not.toHaveBeenCalled();
    });

    it("add_project: the action's own 400 for a missing owner flows back as the tool result (AII-713: upsertMappingAction validates)", async () => {
      mockRole("admin");
      const addProjectMock = vi.fn(() => ({ status: 400, body: { error: "owner is required" } }));
      vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 70, method: "tools/call", params: { name: "add_project", arguments: { teamKey: "AII", repo: "repo", defaultBranch: "main" } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { addProject: addProjectMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(JSON.parse(parsed.result.content[0].text)).toEqual({ status: 400, body: { error: "owner is required" } });
      expect(addProjectMock).toHaveBeenCalledWith({ teamKey: "AII", repo: "repo", defaultBranch: "main" });
    });

    it("add_project: the action's own 400 for a missing defaultBranch flows back as the tool result", async () => {
      mockRole("admin");
      const addProjectMock = vi.fn(() => ({ status: 400, body: { error: "defaultBranch is required" } }));
      vi.spyOn(console, "log").mockImplementation(() => {});

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 71, method: "tools/call", params: { name: "add_project", arguments: { teamKey: "AII", owner: "o", repo: "repo" } } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { addProject: addProjectMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(JSON.parse(parsed.result.content[0].text)).toEqual({ status: 400, body: { error: "defaultBranch is required" } });
      expect(addProjectMock).toHaveBeenCalledWith({ teamKey: "AII", owner: "o", repo: "repo" });
    });

    it("trigger_workflow_sync: missing teamKey returns 400 and never calls triggerWorkflowSync", async () => {
      mockRole("admin");
      const triggerWorkflowSyncMock = vi.fn(() => ({ status: 202, body: { teamKey: "AII", syncJobId: 7 } }));

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 76, method: "tools/call", params: { name: "trigger_workflow_sync", arguments: {} } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { triggerWorkflowSync: triggerWorkflowSyncMock },
      );

      const parsed = JSON.parse(result.body);
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.status).toBe(400);
      expect(data.body.error).toContain("teamKey is required");
      expect(triggerWorkflowSyncMock).not.toHaveBeenCalled();
    });

    it("clear_dispatch_dedup: missing issueId returns 400 and never calls clearDispatchDedup", async () => {
      mockRole("admin");
      const clearDispatchDedupMock = vi.fn(() => ({ status: 200, body: { deleted: true } }));

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "clear_dispatch_dedup", arguments: {} } }),
        undefined,
        undefined,
        undefined,
        undefined,
        { clearDispatchDedup: clearDispatchDedupMock },
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).not.toBe(true);
      expect(parsed.result.content[0].text).toContain('"status": 400');
      expect(parsed.result.content[0].text).toContain("issueId is required");
      const data = JSON.parse(parsed.result.content[0].text);
      expect(data.status).toBe(400);
      expect(data.body.error).toContain("issueId is required");
      expect(clearDispatchDedupMock).not.toHaveBeenCalled();
    });
  });

  describe("tools/call — capability enforcement", () => {
    it("returns -32601 when a tool is called that the provider's capability flags exclude", async () => {
      const stubProvider: MemoryProvider = {
        id: "stub",
        capabilities: {
          hybridSearch: true,
          neighbors: true,
          path: false,
          provenance: false,
          stalenessStamp: false,
        },
        listTools: async () => [],
        callKgTool: async () => ({ ok: true, result: {} }),
      };
      // AII-711: the capability gate runs inside the kg_* handler, which reads the boot-time
      // singleton; the refusal is a tool result, not a JSON-RPC -32601 envelope.
      setKgMemoryProvider(stubProvider);

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        stubProvider,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "kg_path", arguments: {} } }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toBe("Tool not supported by this memory provider: kg_path");
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("returns -32601 for kg_provenance when provider has provenance: false", async () => {
      const stubProvider: MemoryProvider = {
        id: "stub",
        capabilities: {
          hybridSearch: true,
          neighbors: true,
          path: false,
          provenance: false,
          stalenessStamp: false,
        },
        listTools: async () => [],
        callKgTool: async () => ({ ok: true, result: {} }),
      };
      setKgMemoryProvider(stubProvider);

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        stubProvider,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "kg_provenance", arguments: {} } }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toBe("Tool not supported by this memory provider: kg_provenance");
    });

    it("proxies kg_hybrid_search when provider has hybridSearch: true", async () => {
      const stubProvider: MemoryProvider = {
        id: "stub",
        capabilities: {
          hybridSearch: true,
          neighbors: true,
          path: false,
          provenance: false,
          stalenessStamp: false,
        },
        listTools: async () => [],
        callKgTool: async () => ({ ok: true, result: {} }),
      };

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        stubProvider,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "kg_hybrid_search", arguments: { query: "test" } } }),
      );

      expect(result.statusCode).toBe(200);
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("degrades a kg_* tools/call to an isError result with the existing no-provider wording, rather than failing the whole request", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "kg_hybrid_search", arguments: { query: "test" } } }),
        "sidecar: KG_SIDECAR_URL unset",
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toBe("no memory provider is configured");
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });
  });

  describe("full handshake sequence without a memory provider", () => {
    it("connects, lists orchestrator tools, and only degrades the kg_* call", async () => {
      const init = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}',
      );
      expect(init.statusCode).toBe(200);

      const notified = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}',
      );
      expect(notified.statusCode).toBe(202);

      const list = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}',
      );
      expect(list.statusCode).toBe(200);
      const names = JSON.parse(list.body).result.tools.map((t: { name: string }) => t.name);
      expect(names).toContain("get_runner_mode");
      expect(names.some((n: string) => n.startsWith("kg_"))).toBe(false);

      const diagCall = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_runner_mode","arguments":{}}}',
      );
      expect(diagCall.statusCode).toBe(200);

      const kgCall = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"kg_search","arguments":{}}}',
      );
      expect(kgCall.statusCode).toBe(200);
      expect(JSON.parse(kgCall.body).result.isError).toBe(true);
    });
  });

  describe("report-card reads through the tools service (AII-711)", () => {
    it("get_issue_report_card threads `issue` through /mcp and returns the card verbatim", async () => {
      (getIssueReportCard as ReturnType<typeof vi.fn>).mockReturnValue({ issue: "AII-1", dispatches: 2, passes: 3, costUsd: 1.5, merged: true });
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "get_issue_report_card", arguments: { issue: "AII-1" } } }),
      );
      expect(result.statusCode).toBe(200);
      expect(getIssueReportCard).toHaveBeenCalledWith("AII-1", []);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBeUndefined();
      expect(JSON.parse(parsed.result.content[0].text)).toEqual({ issue: "AII-1", dispatches: 2, passes: 3, costUsd: 1.5, merged: true });
    });

    it("get_reviewer_scorecard forwards days and repo for a user", async () => {
      mockRole("user");
      const scores = [{ source: "github-review", total: 1, fixed: 1, rejected: 0, deferred: 0, ignored: 0, rejectedRate: 0 }];
      vi.mocked(getReviewerScorecard).mockReturnValue(scores);
      const result = await callMcp(
        { authorization: "Bearer tok" }, true, null, BASE_URL, "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "get_reviewer_scorecard", arguments: { days: 7, repo: "org/repo" } } }),
      );
      expect(getReviewerScorecard).toHaveBeenCalledWith({ days: 7, repo: "org/repo" });
      expect(JSON.parse(JSON.parse(result.body).result.content[0].text)).toEqual(scores);
    });

    it("get_fleet_report threads `days` through /mcp and returns the report verbatim", async () => {
      fleetPrices = [{ model: "fleet-model", inputUsd: "1", outputUsd: "2", cacheReadUsd: "0", cacheWriteUsd: "0" }];
      (getFleetReport as ReturnType<typeof vi.fn>).mockReturnValue({ byRepo: [], oneShotPct: 1, eventualPct: 1, planning: {}, escapeRate: 0, runaways: [] });
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 32, method: "tools/call", params: { name: "get_fleet_report", arguments: { days: 7 } } }),
      );
      expect(result.statusCode).toBe(200);
      expect(getFleetReport).toHaveBeenCalledWith({ days: 7 }, fleetPrices);
      const parsed = JSON.parse(result.body);
      expect(Object.keys(JSON.parse(parsed.result.content[0].text)).sort()).toEqual(["byRepo", "escapeRate", "eventualPct", "oneShotPct", "planning", "runaways"]);
    });
  });

  describe("kg_* reads through the tools service (AII-711)", () => {
    const KG_TOOLS = ["kg_hybrid_search", "kg_search", "kg_semantic_search", "kg_neighbors", "kg_path", "kg_provenance", "kg_repo_history"];

    it.each(KG_TOOLS)("%s returns the sidecar's result verbatim through /mcp, degraded flag intact", async (name) => {
      const callKgTool = vi.fn(async (): Promise<KgToolResult> => ({ ok: true, result: { degraded: true, tool: name } }));
      const stubProvider: MemoryProvider = {
        id: "stub",
        capabilities: { hybridSearch: true, neighbors: true, path: true, provenance: true, stalenessStamp: false },
        listTools: async () => [],
        callKgTool,
      };
      setKgMemoryProvider(stubProvider);

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        stubProvider,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 30, method: "tools/call", params: { name, arguments: { q: "x" } } }),
      );

      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.result.isError).toBeUndefined();
      expect(JSON.parse(parsed.result.content[0].text)).toEqual({ degraded: true, tool: name });
      expect(callKgTool).toHaveBeenCalledWith(name, { q: "x" });
      expect(toolsClientMock.callTool).toHaveBeenCalledWith(name, { q: "x" }, expect.objectContaining({ kind: "human" }), undefined);
      expect(mockHttpRequest).not.toHaveBeenCalled();
      setKgMemoryProvider(null);
    });
  });

  it("routes get_project_stage_settings through tools/call as an admin read", async () => {
    mockRole("admin");
    const args = { teamKey: "AII" };
    const content = [{ type: "text" as const, text: JSON.stringify({ teamKey: "AII", stages: {} }) }];
    vi.mocked(toolsClientMock.callTool).mockResolvedValueOnce({ status: "ok", content });
    const response = await callMcp(
      { authorization: "Bearer tok" }, true, null, BASE_URL, "POST",
      JSON.stringify({
        jsonrpc: "2.0", id: 61, method: "tools/call",
        params: { name: "get_project_stage_settings", arguments: args, _meta: { idempotencyKey: "invalid key!" } },
      }),
    );
    expect(response.statusCode).toBe(200);
    const parsed = JSON.parse(response.body);
    expect(parsed.error).toBeUndefined();
    expect(parsed.result).toEqual({ content });
    expect(toolsClientMock.callTool).toHaveBeenCalledExactlyOnceWith(
      "get_project_stage_settings", args,
      { kind: "human", email: "user@example.com", sub: "sub1", provider: "google", role: "admin", grants: [] }, undefined,
    );
    // The key is supplied, so the door asks for the operation; a "read" answer leaves the key off.
    expect(toolsClientMock.toolOperation).toHaveBeenCalledWith("get_project_stage_settings");
  });

  describe("list_open_pulls through /mcp (AII-1964)", () => {
    it("stays discoverable for users after failure and routes empty arguments as a read", async () => {
      mockRole("user");
      const api = await import("../open-pulls.js");
      const reader = vi.spyOn(api, "listOpenPulls").mockRejectedValueOnce(new Error("GitHub unavailable"));
      const request = (method: string, params: Record<string, unknown>) => callMcp(
        { authorization: "Bearer tok" }, true, null, BASE_URL, "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      );
      const listed = async () => {
        const response = await request("tools/list", {});
        expect(JSON.parse(response.body).result.tools.map((t: { name: string }) => t.name)).toContain("list_open_pulls");
      };
      await listed();
      expect(reader).not.toHaveBeenCalled();
      const failed = JSON.parse((await request("tools/call", { name: "list_open_pulls", arguments: {} })).body).result;
      expect(failed.isError).toBe(true);
      expect(failed.content[0].text).toContain("list_open_pulls");
      await listed();
      expect(reader).toHaveBeenCalledTimes(1);
      reader.mockResolvedValue([]);
      const result = JSON.parse((await request("tools/call", {
        name: "list_open_pulls", arguments: {}, _meta: { idempotencyKey: "invalid key!" },
      })).body).result;
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.content[0].text)).toEqual([]);
      expect(toolsClientMock.callTool).toHaveBeenLastCalledWith(
        "list_open_pulls", {}, expect.objectContaining({ role: "user" }), undefined,
      );
      expect(toolsClientMock.toolOperation).toHaveBeenCalledWith("list_open_pulls");
    });
  });

  describe("list_issue_statuses through /mcp (AII-1966)", () => {
    it("stays discoverable for users after failure and routes empty arguments as a read", async () => {
      mockRole("user");
      const api = await import("../issue-statuses.js");
      const reader = vi.spyOn(api, "listIssueStatuses").mockRejectedValueOnce(new Error("tracker unavailable"));
      const request = (method: string, params: Record<string, unknown>) => callMcp(
        { authorization: "Bearer tok" }, true, null, BASE_URL, "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      );
      const listed = async () => {
        const response = await request("tools/list", {});
        expect(JSON.parse(response.body).result.tools.map((t: { name: string }) => t.name)).toContain("list_issue_statuses");
      };
      await listed();
      expect(reader).not.toHaveBeenCalled();
      const failed = JSON.parse((await request("tools/call", { name: "list_issue_statuses", arguments: {} })).body).result;
      expect(failed.isError).toBe(true);
      expect(failed.content[0].text).toContain("list_issue_statuses");
      await listed();
      expect(reader).toHaveBeenCalledTimes(1);
      reader.mockResolvedValue([]);
      const result = JSON.parse((await request("tools/call", {
        name: "list_issue_statuses", arguments: {}, _meta: { idempotencyKey: "invalid key!" },
      })).body).result;
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.content[0].text)).toEqual([]);
      expect(toolsClientMock.callTool).toHaveBeenLastCalledWith(
        "list_issue_statuses", {}, expect.objectContaining({ role: "user" }), undefined,
      );
      expect(toolsClientMock.toolOperation).toHaveBeenCalledWith("list_issue_statuses");
    });
  });

  describe("list_job_accounting through /mcp (AII-1564)", () => {
    it("is listed for a user and a call reaches the tools service as a read", async () => {
      mockRole("user");
      const list = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      );
      const names = JSON.parse(list.body).result.tools.map((t: { name: string }) => t.name);
      expect(names).toContain("list_job_accounting");

      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        null,
        BASE_URL,
        "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_job_accounting", arguments: { pageSize: 5 } } }),
      );
      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.error).toBeUndefined();
      expect(parsed.result.isError).not.toBe(true);
      expect(toolsClientMock.callTool).toHaveBeenCalledWith(
        "list_job_accounting",
        { pageSize: 5 },
        expect.objectContaining({ kind: "human", role: "user" }),
        undefined,
      );
    });
  });

  describe("non-tool requests after the sidecar proxy left (AII-711)", () => {
    it("answers 405 with Allow: POST to a GET — the door offers no SSE channel", async () => {
      const result = await callMcp({ authorization: "Bearer tok" }, true, DEFAULT_PROVIDER, BASE_URL, "GET");
      expect(result.statusCode).toBe(405);
      expect(result.responseHeaders["allow"] ?? result.responseHeaders["Allow"]).toBe("POST");
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("answers 405 to a DELETE — there is no server-side session to end", async () => {
      const result = await callMcp({ authorization: "Bearer tok" }, true, DEFAULT_PROVIDER, BASE_URL, "DELETE");
      expect(result.statusCode).toBe(405);
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("acknowledges any notification with 202 and no body", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        DEFAULT_PROVIDER,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}',
      );
      expect(result.statusCode).toBe(202);
      expect(result.body).toBe("");
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("answers -32601 to an unknown JSON-RPC method instead of proxying it", async () => {
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        DEFAULT_PROVIDER,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":5,"method":"resources/list","params":{}}',
      );
      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.id).toBe(5);
      expect(parsed.error.code).toBe(-32601);
      expect(parsed.error.message).toContain("resources/list");
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });

    it("sends a well-formed name in no list to callTool and returns its 404 as a tool error", async () => {
      (toolsClientMock.callTool as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        status: "ok",
        isError: true,
        content: [{ type: "text", text: "404 handler not found" }],
      });
      const result = await callMcp(
        { authorization: "Bearer tok" },
        true,
        DEFAULT_PROVIDER,
        BASE_URL,
        "POST",
        '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"no_such_tool","arguments":{}}}',
      );
      expect(result.statusCode).toBe(200);
      const parsed = JSON.parse(result.body);
      expect(parsed.error).toBeUndefined();
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toMatch(/^404/);
      expect(toolsClientMock.callTool).toHaveBeenCalledWith(
        "no_such_tool", {}, expect.objectContaining({ kind: "human" }), undefined,
      );
      expect(mockHttpRequest).not.toHaveBeenCalled();
    });
  });
});

describe("write idempotency key names one request, not one JSON-RPC id (AII-719, 2026-09-17)", () => {
  // /mcp is stateless and MCP clients restart their JSON-RPC ids on every connection, so
  // nothing in the request names "one connection's attempt at this call" except what the
  // caller states explicitly via params._meta.idempotencyKey. The server never derives one.
  const setRunnerModeCall = (id: number, mode: string, idempotencyKey?: string) =>
    callMcp(
      { authorization: "Bearer tok" },
      true,
      null,
      BASE_URL,
      "POST",
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: "set_runner_mode",
          arguments: { mode },
          ...(idempotencyKey !== undefined ? { _meta: { idempotencyKey } } : {}),
        },
      }),
    );

  function idempotencyKeys(): (string | undefined)[] {
    return (toolsClientMock.callTool as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => (c[3] as { idempotencyKey?: string } | undefined)?.idempotencyKey,
    );
  }

  beforeEach(() => {
    mockRole("admin");
    (toolsClientMock.callTool as ReturnType<typeof vi.fn>).mockResolvedValue({ status: "ok", content: [{ type: "text", text: "{}" }] });
  });

  it("no _meta.idempotencyKey: two calls with the same rpc id and arguments produce two dispatches, neither carrying a key", async () => {
    await setRunnerModeCall(7, "fly");
    await setRunnerModeCall(7, "fly");
    expect(toolsClientMock.callTool).toHaveBeenCalledTimes(2);
    expect(idempotencyKeys()).toEqual([undefined, undefined]);
    // A call with no key does no operation discovery at all.
    expect(toolsClientMock.toolOperation).not.toHaveBeenCalled();
  });

  it("an unknown name with an invalid key is still sent, with no key and no validation, because toolOperation answers undefined", async () => {
    (toolsClientMock.toolOperation as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined);
    (toolsClientMock.callTool as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: "ok", content: [{ type: "text", text: "{}" }] });
    const result = await callMcp(
      { authorization: "Bearer tok" }, true, null, BASE_URL, "POST",
      JSON.stringify({ jsonrpc: "2.0", id: 70, method: "tools/call", params: { name: "no_such_tool", arguments: {}, _meta: { idempotencyKey: "has a space" } } }),
    );
    const parsed = JSON.parse(result.body);
    expect(parsed.error).toBeUndefined();
    expect(parsed.result.content).toEqual([{ type: "text", text: "{}" }]);
    expect(toolsClientMock.toolOperation).toHaveBeenCalledWith("no_such_tool");
    expect(toolsClientMock.callTool).toHaveBeenCalledWith(
      "no_such_tool", {}, expect.objectContaining({ kind: "human" }), undefined,
    );
  });

  it("a write through toolOperation = \"write\" attaches the scoped key even for a name outside any old list", async () => {
    (toolsClientMock.toolOperation as ReturnType<typeof vi.fn>).mockResolvedValueOnce("write");
    await callMcp(
      { authorization: "Bearer tok" }, true, null, BASE_URL, "POST",
      JSON.stringify({ jsonrpc: "2.0", id: 71, method: "tools/call", params: { name: "import_environment_credential", arguments: {}, _meta: { idempotencyKey: "retry-abc" } } }),
    );
    expect(toolsClientMock.callTool).toHaveBeenCalledWith(
      "import_environment_credential", {}, expect.objectContaining({ kind: "human" }), { idempotencyKey: "user@example.com:retry-abc" },
    );
  });

  it("a non-string or malformed tool name answers -32602 and never reaches callTool", async () => {
    const cases = [
      { name: 42, message: "Unknown tool: 42" },
      { name: null, message: "Unknown tool: " },
      { name: "Not_A_Tool", message: "Unknown tool: Not_A_Tool" },
      { name: "../operator", message: "Unknown tool: ../operator" },
      { name: { toString: null }, message: 'Unknown tool: {"toString":null}' },
      { name: [{ toString: null }], message: 'Unknown tool: [{"toString":null}]' },
    ];
    for (const { name, message } of cases) {
      const result = await callMcp(
        { authorization: "Bearer tok" }, true, null, BASE_URL, "POST",
        JSON.stringify({ jsonrpc: "2.0", id: 72, method: "tools/call", params: { name, arguments: {} } }),
      );
      const parsed = JSON.parse(result.body);
      expect(parsed.error.code).toBe(-32602);
      expect(parsed.error.message).toBe(message);
    }
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
    expect(toolsClientMock.toolOperation).not.toHaveBeenCalled();
  });

  // The forwarded key is the caller's identity, then the caller's own key (scopeIdempotencyKey):
  // Restate scopes a key by (service, handler, key) with no notion of caller, so without the
  // prefix two callers reusing one literal key would attach to each other's cached result.
  it("same caller, same _meta.idempotencyKey: both calls forward the same scoped key, with the caller's key as the suffix", async () => {
    await setRunnerModeCall(7, "fly", "retry-abc");
    await setRunnerModeCall(7, "default", "retry-abc");
    expect(idempotencyKeys()).toEqual(["user@example.com:retry-abc", "user@example.com:retry-abc"]);
  });

  it("two callers with different identities supplying the same _meta.idempotencyKey forward different keys", async () => {
    await setRunnerModeCall(7, "fly", "retry-abc");
    // callMcp sets the verifyMcpToken default to user@example.com on every call; a queued
    // once-value takes precedence, so the second call resolves as a different identity.
    (mcpOauth.verifyMcpToken as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      ok: true,
      identity: { kind: "human", email: "other@example.com", sub: "sub2", provider: "google", clientId: null },
      token: FIXTURE_TOKEN_INFO,
    });
    await setRunnerModeCall(7, "fly", "retry-abc");
    expect(toolsClientMock.callTool).toHaveBeenCalledTimes(2);
    expect(idempotencyKeys()).toEqual(["user@example.com:retry-abc", "other@example.com:retry-abc"]);
  });

  it("a key that fails the shape check answers -32602 and never reaches callTool", async () => {
    const result = await setRunnerModeCall(7, "fly", "has a space");
    expect(result.statusCode).toBe(200);
    const parsed = JSON.parse(result.body);
    expect(parsed.error.code).toBe(-32602);
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
  });

  it("an empty or over-length key both fail the shape check", async () => {
    const empty = await setRunnerModeCall(7, "fly", "");
    expect(JSON.parse(empty.body).error.code).toBe(-32602);

    const tooLong = await setRunnerModeCall(8, "fly", "a".repeat(129));
    expect(JSON.parse(tooLong.body).error.code).toBe(-32602);

    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
  });

  it("a read tool ignores a supplied _meta.idempotencyKey — no error, no key forwarded", async () => {
    const result = await callMcp(
      { authorization: "Bearer tok" },
      true,
      null,
      BASE_URL,
      "POST",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "get_runner_mode", arguments: {}, _meta: { idempotencyKey: "has a space" } },
      }),
    );
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).error).toBeUndefined();
    expect(toolsClientMock.callTool).toHaveBeenCalledWith("get_runner_mode", {}, expect.objectContaining({ kind: "human" }), undefined);
  });
});

describe("/mcp runner-backend writes (AII-1271)", () => {
  const callNamed = (name: string, args: Record<string, unknown>) =>
    callMcp(
      { authorization: "Bearer tok" },
      true,
      null,
      BASE_URL,
      "POST",
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    );
  let callToolMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    callToolMock = toolsClientMock.callTool as ReturnType<typeof vi.fn>;
    mockRole("admin");
    (refreshRunnerBackendCache as ReturnType<typeof vi.fn>).mockClear();
  });

  it("set_run_profile reaches the tools service for an admin", async () => {
    callToolMock.mockResolvedValueOnce({ status: "ok", content: [{ type: "text", text: "{}" }] });
    const result = await callNamed("set_run_profile", { pipeline: "kg-refresh", backend: "github-actions", patch: {} });
    expect(JSON.parse(result.body).error).toBeUndefined();
    expect(callToolMock).toHaveBeenCalledWith("set_run_profile", expect.any(Object), expect.objectContaining({ kind: "human" }), undefined);
    expect(refreshRunnerBackendCache).not.toHaveBeenCalled();
  });

  it("set_run_profile is refused for a user role by the tool wrapper", async () => {
    mockRole("user");
    const result = await callNamed("set_run_profile", { pipeline: "kg-refresh", backend: "github-actions", patch: {} });
    expect(JSON.parse(result.body).result.isError).toBe(true);
  });

  it("set_runner_backend refreshes the cache after callTool resolves and before the response", async () => {
    const log: string[] = [];
    callToolMock.mockImplementationOnce(async () => {
      log.push("callTool");
      return { status: "ok", content: [{ type: "text", text: "{}" }] };
    });
    (refreshRunnerBackendCache as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      log.push("refresh");
    });
    const result = await callNamed("set_runner_backend", { backend: "fly-machines", patch: { app: "x" } });
    log.push("response");
    expect(result.statusCode).toBe(200);
    expect(log).toEqual(["callTool", "refresh", "response"]);
  });

  it.each([
    ["unavailable", { status: "unavailable" }],
    ["isError", { status: "ok", content: [], isError: true }],
  ])("set_runner_backend skips the refresh on %s", async (_label, outcome) => {
    callToolMock.mockResolvedValueOnce(outcome);
    await callNamed("set_runner_backend", { backend: "fly-machines", patch: {} });
    expect(refreshRunnerBackendCache).not.toHaveBeenCalled();
  });

  it("another write does not trigger the refresh", async () => {
    callToolMock.mockResolvedValueOnce({ status: "ok", content: [{ type: "text", text: "{}" }] });
    await callNamed("set_runner_mode", { mode: "fly" });
    expect(refreshRunnerBackendCache).not.toHaveBeenCalled();
  });
});

describe("list_orchestrator_tools and call_orchestrator_tool (AII-2590)", () => {
  type Listed = { name: string; description: string; inputSchema: unknown; annotations?: unknown };
  type Meta = Record<string, unknown>;

  const rpc = (method: string, params: Record<string, unknown>) =>
    callMcp({ authorization: "Bearer tok" }, true, null, BASE_URL, "POST", JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  const direct = (name: unknown, args?: unknown, meta?: Meta) =>
    rpc("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
  const wrapped = (name: unknown, args?: unknown, meta?: Meta) =>
    direct("call_orchestrator_tool", { name, arguments: args }, meta);
  const listed = async (): Promise<Listed[]> => JSON.parse((await rpc("tools/list", {})).body).result.tools;
  const callToolCalls = () => vi.mocked(toolsClientMock.callTool).mock.calls;
  const alsoDiscover = (name: string) =>
    vi.mocked(toolsClientMock.discoverTools).mockResolvedValue([
      ...DISCOVERED_TOOLS, { name, description: name, inputSchema: {}, role: "admin", operation: "write" },
    ]);

  beforeEach(() => {
    mockRole("admin");
    vi.mocked(setRunnerModeAction).mockReturnValue({ status: 200, body: { mode: "fly" } } as never);
  });

  it("pins the names, arguments and annotations of the two tools", async () => {
    const frozen = (await listed())
      .filter((t) => t.name === "list_orchestrator_tools" || t.name === "call_orchestrator_tool")
      .map(({ name, inputSchema, annotations }) => ({ name, inputSchema, annotations }));
    expect(frozen).toEqual([
      {
        name: "list_orchestrator_tools",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      },
      {
        name: "call_orchestrator_tool",
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" }, arguments: { type: "object", additionalProperties: true } },
          required: ["name"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
    ]);
  });

  it.each(["user", "admin"] as const)("lists for a human %s what tools/list gives, directly and wrapped", async (role) => {
    mockRole(role);
    const expected = await listed();
    for (const answer of [await direct("list_orchestrator_tools"), await wrapped("list_orchestrator_tools")]) {
      const result = JSON.parse(answer.body).result;
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual({ tools: expected });
      expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    }
    expect(expected.some((t) => t.name === "set_runner_mode")).toBe(role === "admin");
    expect(expected.filter((t) => t.annotations !== undefined).map((t) => t.name))
      .toEqual(["list_orchestrator_tools", "call_orchestrator_tool"]);
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
  });

  it("reads the list at call time, so a new tool appears", async () => {
    const names = async () =>
      (JSON.parse((await direct("list_orchestrator_tools")).body).result.structuredContent.tools as Listed[]).map((t) => t.name);
    expect(await names()).not.toContain("brand_new_tool");
    vi.mocked(toolsClientMock.discoverTools).mockResolvedValue([
      { name: "brand_new_tool", description: "new", inputSchema: { type: "object" }, role: "user", operation: "read" },
    ]);
    expect(await names()).toContain("brand_new_tool");
  });

  it("lists both fixed tools when discovery finds nothing", async () => {
    vi.mocked(toolsClientMock.discoverTools).mockResolvedValue([]);
    expect((await listed()).map((t) => t.name))
      .toEqual(["get_session_identity", "list_orchestrator_tools", "call_orchestrator_tool"]);
  });

  it.each([
    ["a read", "get_runner_mode", {}],
    ["a write", "set_runner_mode", { mode: "fly" }],
  ])("gives the same answer for %s on both paths", async (_label, name, args) => {
    const a = await direct(name, args);
    const b = await wrapped(name, args);
    expect(b.body).toBe(a.body);
    expect(JSON.parse(a.body).result.isError).toBeFalsy();
    expect(callToolCalls()).toHaveLength(2);
    expect(callToolCalls()[1]).toEqual(callToolCalls()[0]);
  });

  it("passes structuredContent and isError through the wrapper", async () => {
    vi.mocked(toolsClientMock.callTool).mockResolvedValue({
      status: "ok", isError: true, content: [{ type: "text", text: "no" }], structuredContent: { reason: "x" },
    });
    const b = await wrapped("get_runner_mode");
    expect(callToolCalls()[0][0]).toBe("get_runner_mode");
    expect(b.body).toBe((await direct("get_runner_mode")).body);
    expect(JSON.parse(b.body).result).toEqual({ content: [{ type: "text", text: "no" }], isError: true, structuredContent: { reason: "x" } });
  });

  it("refuses a user an admin write with the direct refusal", async () => {
    mockRole("user");
    const a = await direct("set_runner_mode", { mode: "fly" });
    const b = await wrapped("set_runner_mode", { mode: "fly" });
    expect(b.body).toBe(a.body);
    expect(JSON.parse(b.body).result.content[0].text).toBe("forbidden: set_runner_mode requires the admin role");
    expect(setRunnerModeAction).not.toHaveBeenCalled();
  });

  it("refuses an admin a grant-only tool with the direct refusal", async () => {
    alsoDiscover("deliver_github_webhook");
    vi.mocked(toolsClientMock.callTool).mockImplementation(async (name, args, caller) => {
      const result = await (deliverGithubWebhookTool as unknown as FixtureToolHandler)(fakeRestateContext(name), { caller, args });
      return { status: "ok", content: result.content, isError: result.isError };
    });
    const a = await direct("deliver_github_webhook", {});
    const b = await wrapped("deliver_github_webhook", {});
    expect(b.body).toBe(a.body);
    expect(JSON.parse(b.body).result.content[0].text).toBe("forbidden: deliver_github_webhook requires the webhooks grant");
  });

  it("forwards the same scoped idempotency key for a write on both paths", async () => {
    await direct("set_runner_mode", { mode: "fly" }, { idempotencyKey: "retry-abc" });
    await wrapped("set_runner_mode", { mode: "fly" }, { idempotencyKey: "retry-abc" });
    expect(callToolCalls().map((c) => c[3])).toEqual([
      { idempotencyKey: "user@example.com:retry-abc" },
      { idempotencyKey: "user@example.com:retry-abc" },
    ]);
    expect(toolsClientMock.toolOperation).toHaveBeenLastCalledWith("set_runner_mode");
  });

  it("ignores a key on a wrapped read", async () => {
    const result = await wrapped("get_runner_mode", {}, { idempotencyKey: "has a space" });
    expect(JSON.parse(result.body).error).toBeUndefined();
    expect(callToolCalls()[0][3]).toBeUndefined();
  });

  it("refuses a malformed key on a wrapped write as on the direct path", async () => {
    const a = await direct("set_runner_mode", { mode: "fly" }, { idempotencyKey: "has a space" });
    const b = await wrapped("set_runner_mode", { mode: "fly" }, { idempotencyKey: "has a space" });
    expect(b.body).toBe(a.body);
    expect(JSON.parse(b.body).error.code).toBe(-32602);
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
  });

  it("refuses its own name before any other work", async () => {
    const result = await wrapped("call_orchestrator_tool", { name: "set_runner_mode" }, { idempotencyKey: "k" });
    expect(JSON.parse(result.body).error).toEqual({ code: -32602, message: "call_orchestrator_tool cannot call itself" });
    expect(toolsClientMock.toolOperation).not.toHaveBeenCalled();
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["non-string", 42],
    ["malformed", "../operator"],
  ])("refuses a %s inner name before any other work", async (_label, name) => {
    const result = await wrapped(name, {}, { idempotencyKey: "k" });
    expect(result.body).toBe((await direct(name, {}, { idempotencyKey: "k" })).body);
    expect(JSON.parse(result.body).error.code).toBe(-32602);
    expect(toolsClientMock.toolOperation).not.toHaveBeenCalled();
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
  });

  it.each([[undefined], [null], ["get_runner_mode"]])("refuses outer arguments of %j as an unknown tool", async (args) => {
    const result = await direct("call_orchestrator_tool", args);
    expect(JSON.parse(result.body).error).toEqual({ code: -32602, message: "Unknown tool: " });
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
  });

  it("refuses a well-formed unknown name before any other work", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await wrapped("no_such_tool", {}, { idempotencyKey: "k" });
    expect(JSON.parse(result.body).error).toEqual({ code: -32602, message: "Unknown tool: no_such_tool" });
    expect(toolsClientMock.toolOperation).not.toHaveBeenCalled();
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
    expect(log.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes("via="))).toEqual([]);
  });

  it.each(["get_runner_mode", "no_such_tool"])("dispatches nothing for %s when the catalogue cannot be read", async (name) => {
    vi.mocked(toolsClientMock.tryDiscoverTools).mockResolvedValue(undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await wrapped(name, {}, { idempotencyKey: "k" });
    expect(result.statusCode).toBe(503);
    expect(JSON.parse(result.body)).toEqual({ error: "restate-unavailable" });
    expect(toolsClientMock.toolOperation).not.toHaveBeenCalled();
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
    expect(log.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes("via="))).toEqual([]);
  });

  it("refuses a name as unknown when the catalogue is readable and empty", async () => {
    vi.mocked(toolsClientMock.discoverTools).mockResolvedValue([]);
    const result = await wrapped("get_runner_mode");
    expect(JSON.parse(result.body).error).toEqual({ code: -32602, message: "Unknown tool: get_runner_mode" });
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
  });

  it.each(["get_session_identity", "list_orchestrator_tools"])("serves a wrapped %s when the catalogue cannot be read", async (name) => {
    vi.mocked(toolsClientMock.discoverTools).mockResolvedValue([]);
    vi.mocked(toolsClientMock.tryDiscoverTools).mockResolvedValue(undefined);
    const result = await wrapped(name);
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).error).toBeUndefined();
  });

  it("logs the inner name with a via mark and no argument value or key", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await wrapped("set_runner_mode", { mode: "arg-marker-value" }, { idempotencyKey: "key-marker-value" });
    const lines = log.mock.calls.map((c) => c.join(" "));
    expect(lines.filter((l) => l.includes("via="))).toEqual(["[mcp] call tool=set_runner_mode via=call_orchestrator_tool kind=human"]);
    expect(lines.join("\n")).not.toContain("marker-value");
  });

  it("serves a wrapped get_session_identity", async () => {
    const b = await wrapped("get_session_identity");
    expect(b.body).toBe((await direct("get_session_identity")).body);
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
  });

  it("refreshes the runner-backend cache after a wrapped set_runner_backend", async () => {
    alsoDiscover("set_runner_backend");
    vi.mocked(toolsClientMock.callTool).mockResolvedValueOnce({ status: "ok", content: [{ type: "text", text: "{}" }] });
    await wrapped("set_runner_backend", { backend: "fly-machines", patch: {} });
    expect(refreshRunnerBackendCache).toHaveBeenCalledTimes(1);
  });

  it("answers 503 restate-unavailable for a wrapped call during an outage", async () => {
    vi.mocked(toolsClientMock.callTool).mockResolvedValueOnce({ status: "unavailable" });
    const result = await wrapped("get_runner_mode");
    expect(callToolCalls()[0][0]).toBe("get_runner_mode");
    expect(result.statusCode).toBe(503);
    expect(JSON.parse(result.body)).toEqual({ error: "restate-unavailable" });
  });
});
