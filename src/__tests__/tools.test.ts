// Unit tests for the tool() wrapper (src/restate/tools.ts, AII-710) and the discovery/call
// client it's paired with (src/restate/tools-client.ts). No Docker, no live Restate server:
// the wrapper's role assertion is exercised by calling the handler restate.handlers.handler
// returns directly (it's a plain callable, per HandlerWrapper.transpose in the SDK), and
// discoverTools/callTool are exercised against a faked fetch. Docker-backed round-trip
// coverage through a real ingress/admin API lives in tools.restate.test.ts.
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as restate from "@restatedev/restate-sdk";
import { z } from "zod";
import { MODEL_SETTING_KEYS } from "../model-settings.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  tool,
  deliverGithubWebhookTool,
  listProjects,
  getProjectBinding,
  kgPath,
  kgRepoHistory,
  kgHybridSearch,
  kgStageForRunnerStep,
  kgStageForStep,
  GET_KG_STATUS_DESCRIPTION,
  getKgStatusTool,
  SERVED_STAMP_READ_TIMEOUT_MS,
  setFlyMachineProfileTool,
  getTenantHealth,
  listOrchestratorWarnings,
  getIssueReportCardTool,
  getFleetReportTool,
  triggerKgRefreshTool,
  decideKgRefreshTool,
  auditActor,
  setRunnerModeTool,
  pauseProjectTool,
  setProjectRunLimitTool,
  addProjectTool,
  ADD_PROJECT_DESCRIPTION,
  createIssueTool,
  CreateIssueArgsSchema,
  updateProjectSettingsTool,
  UpdateProjectSettingsArgsSchema,
  setProjectAgentModeTool,
  SetProjectAgentModeArgsSchema,
  setProjectExecutionModeTool,
  SetProjectExecutionModeArgsSchema,
  addModelAccountTool,
  setProjectStageTool,
  setAbTestShareTool,
  setModelSettingsTool,
  SET_PROJECT_STAGE_DESCRIPTION,
  AddModelAccountArgsSchema,
  SetProjectStageArgsSchema,
  SetAbTestShareArgsSchema,
  addProjectArgsSchema,
  triggerWorkflowSyncTool,
  clearDispatchDedupTool,
  setProviderRegistry,
  setKgRefreshToolDeps,
  getReviewFixAttemptTool,
  getReviewFixActivityTool,
  setReviewFixAttemptsFacade,
  setKgGraphSourceToolDeps,
  setKgGraphSourceTool,
  STARDOG_TEST_PAUSE_MS,
} from "../restate/tools.js";
import { KG_REFRESH_RUNNER_STEPS } from "../restate/kg-refresh-types.js";
import { discoverTools, tryDiscoverTools, callTool, callToolAsSystem, toolCatalog, toolIsDiscovered, toolOperation, resetToolOperationCache, toolAllowsCaller } from "../restate/tools-client.js";
import { setDeployHold, clearDeployHold } from "../deploy-hold.js";
import { serviceCaller, type Caller } from "../mcp-identity.js";
import { LinearGraphQLError, LinearLabelWriteError } from "../providers/linear.js";
import { PickupLabelCaseError } from "../providers/types.js";
import { setKgMemoryProvider } from "../kg-provider.js";
import type { MemoryProvider } from "../kg-provider.js";
import type { PreflightCheckResult, RefreshOutcome } from "../kg-refresh.js";
import type { KgRefreshToolDeps } from "../restate/kg-refresh-production.js";
import { getMappings, mappingRowExists, type RepoMapping } from "../config.js";
import { setOrchestratorSetting } from "../orchestrator-settings.js";
import { resolveKgRefreshSource, setBootKgRefreshSource } from "../kg-refresh-source.js";
import { initSettingsTable } from "../runner-mode.js";
import { FLY_MACHINE_PROFILE_DEFAULTS, mergeProfile, type FlyMachineProfileConfig } from "../restate/fly-machine-profile.js";
import { initLogTable } from "../log.js";
import { getDb } from "../dedup.js";
import { setStardogValues } from "../kg-graph-source.js";
import { getRestateStatus, setRestateStatus, resetRestateStatus } from "../restate/status.js";
import { getIssueReportCard, getFleetReport } from "../report-card.js";
import {
  setProjectAgentModeAction,
  setProjectExecutionModeAction,
  updateProjectSettingsAction,
  setRunnerModeAction,
  pauseProjectAction,
  setRunLimitAction,
  upsertMappingAction,
  triggerWorkflowSyncAction,
  clearDedupEntryAction,
} from "../admin.js";
import type * as AdmissionModule from "../dispatch-admission.js";
import type * as InFlightModule from "../in-flight-work.js";
import type * as LogModule from "../log.js";
import type * as ToolsModule from "../restate/tools.js";
import { makeAppendLogEntry, makeMapping, makeProvider, makeRegistry, makeStageAgentDefaults, makeStageAgentProfile } from "./helpers/builders.js";
import type { SetupCheckId, SetupCheckResult } from "../setup-checks/contract.js";
import type { SetupCheckRun } from "../setup-checks/index.js";
import { fakeFetch, hangUntilAborted, type Reply } from "./helpers/fake-fetch.js";
import { testDb } from "./helpers/test-db.js";
import { readDiskSpace } from "../disk-space.js";
import { sidecarHealth } from "../kg-provider.js";

vi.mock("../report-card.js", () => ({
  getIssueReportCard: vi.fn(),
  getFleetReport: vi.fn(),
}));

// Only the disk reader is replaced: kg-refresh.ts re-exports MIN_FREE_BYTES from this module.
vi.mock("../disk-space.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../disk-space.js")>()),
  readDiskSpace: vi.fn(() => ({ state: "pass", freeBytes: null, totalBytes: null })),
}));

vi.mock("../fly-machines.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fly-machines.js")>()),
  getMachine: vi.fn(),
}));

vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getMappings: vi.fn(),
  mappingRowExists: vi.fn(() => false),
}));
const { runKgRefreshPreflightMock } = vi.hoisted(() => ({ runKgRefreshPreflightMock: vi.fn() }));
vi.mock("../kg-refresh.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../kg-refresh.js")>()),
  runKgRefreshPreflight: (...args: unknown[]) => runKgRefreshPreflightMock(...args),
}));

// The six non-kg-refresh writes call these action functions verbatim (AII-713) — mocked
// wholesale (no importOriginal) since tools.ts only imports these six names from admin.ts
// and nothing here needs the rest of that module's (much heavier) real behaviour.
vi.mock("../admin.js", () => ({
  createModelAccountAction: vi.fn(),
  patchModelAccountAction: vi.fn(),
  deleteModelAccountAction: vi.fn(),
  putProjectAgentConfigAction: vi.fn(),
  setProjectAgentModeAction: vi.fn(),
  setProjectExecutionModeAction: vi.fn(),
  updateProjectSettingsAction: vi.fn(),
  setRunnerModeAction: vi.fn(),
  pauseProjectAction: vi.fn(),
  setRunLimitAction: vi.fn(),
  upsertMappingAction: vi.fn(),
  triggerWorkflowSyncAction: vi.fn(),
  clearDedupEntryAction: vi.fn(),
}));

// One call record per fakeContext instance, appended to by `run` — read back by a write
// scenario to assert the step name and options ctx.run was called with (AII-717). `run`
// invokes the closure immediately and stores its result too, mirroring the unreplayed
// (first-attempt) case; a replay is exercised only at the Restate tier (tools.restate.test.ts).
interface RunCall {
  name: string;
  options?: unknown;
  result: unknown;
}

function fakeContext(handlerName: string, runCalls: RunCall[] = []): restate.Context {
  return {
    request: () => ({ id: "inv-test", target: { handler: handlerName } }),
    // get_tenant_health reads the stored setup-check run, and none has run yet; every other object client is ModelPrices.
    objectClient: (definition: { name: string }) => (definition.name === "SetupChecks" ? { get: async () => null } : { current: async () => ({ prices: [] }) }),
    run: async (name: unknown, action?: unknown, options?: unknown) => {
      // ctx.run(action) and ctx.run(name, action) are unused by any write handler here, but
      // the fake still handles the two-arg form defensively rather than assuming three.
      const fn = typeof name === "function" ? (name as () => unknown) : (action as () => unknown);
      const stepName = typeof name === "string" ? name : "<unnamed>";
      const result = await fn();
      runCalls.push({ name: stepName, options, result });
      return result;
    },
  } as unknown as restate.Context;
}

// The admin API's service metadata read, and the ingress calls the tests below make.
const DISCOVERY = "GET /services/orchestratorTools";
const GET_WIDGET = "POST /orchestratorTools/get_widget";
const GET_TENANT_HEALTH = "POST /orchestratorTools/get_tenant_health";

/**
 * vitest's fake timers do not intercept Node's AbortSignal.timeout — verified empirically,
 * it schedules through an internal timer rather than the patchable global setTimeout — so
 * these tests bound the wait by stubbing AbortSignal.timeout's own implementation instead of
 * the clock. Asserts the exact ms value production code passes (proving the configured bound,
 * not just "some" bound), then fires the abort on the next microtask so the test does not
 * block on real wall-clock time.
 */
function stubAbortTimeout(expectedMs: number): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    expect(ms).toBe(expectedMs);
    const controller = new AbortController();
    queueMicrotask(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
    return controller.signal;
  });
}

const PREFLIGHT_OK: PreflightCheckResult = { ok: true, checkedAt: 1, results: [] } as PreflightCheckResult;

function kgToolDeps(overrides: Partial<KgRefreshToolDeps> = {}): KgRefreshToolDeps {
  return {
    kgSourceRepo: "org/kg",
    isDeployHeld: () => false,
    callbackConfigured: () => true,
    mappingExists: () => true,
    freeBytes: () => Number.MAX_SAFE_INTEGER,
    runPreflight: async () => PREFLIGHT_OK,
    persistPreflightFailure: () => {},
    readStatusRecord: () => null,
    readServedStamp: async () => null,
    ...overrides,
  };
}

const SYSTEM_ADMIN: Caller = { kind: "system", email: null, role: "admin", grants: [] };
const HUMAN_USER: Caller = { kind: "human", email: "user@example.com", role: "user", grants: [] };
const NO_ROLE: Caller = { kind: "human", email: "user@example.com", role: null, grants: [] };

describe("tool()", () => {
  it("requires operation at the type level — a declaration without one does not typecheck", async () => {
    const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] }));
    // @ts-expect-error operation is required: there is no role-derived default.
    const missingOperation = tool({ description: "d", input: z.object({}), role: "user" }, handlerBody);

    await missingOperation(fakeContext("my_tool"), { caller: HUMAN_USER, args: {} });
    expect(handlerBody).toHaveBeenCalledOnce();
  });

  it("refuses a caller with role: null against a role: \"user\" tool without invoking the handler", async () => {
    const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] }));
    const myTool = tool({ description: "d", input: z.object({}), role: "user", operation: "read" }, handlerBody);

    const result = await myTool(fakeContext("my_tool"), { caller: NO_ROLE, args: {} });

    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: my_tool requires the user role" }],
    });
    expect(handlerBody).not.toHaveBeenCalled();
  });

  it("runs the handler for a caller whose role matches exactly", async () => {
    const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] }));
    const myTool = tool({ description: "d", input: z.object({}), role: "user", operation: "read" }, handlerBody);

    const result = await myTool(fakeContext("my_tool"), { caller: HUMAN_USER, args: {} });

    expect(result).toEqual({ content: [{ type: "text", text: "ran" }] });
    expect(handlerBody).toHaveBeenCalledOnce();
  });

  it("admin satisfies a tool declared role: \"user\" (admin-superset rule)", async () => {
    const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] }));
    const myTool = tool({ description: "d", input: z.object({}), role: "user", operation: "read" }, handlerBody);

    const result = await myTool(fakeContext("my_tool"), { caller: SYSTEM_ADMIN, args: {} });

    expect(result).toEqual({ content: [{ type: "text", text: "ran" }] });
    expect(handlerBody).toHaveBeenCalledOnce();
  });

  it("returns isError rather than rethrowing when the handler throws", async () => {
    const handlerBody = vi.fn(async () => {
      throw new Error("boom");
    });
    const myTool = tool({ description: "d", input: z.object({}), role: "user", operation: "read" }, handlerBody);

    const result = await myTool(fakeContext("my_tool"), { caller: HUMAN_USER, args: {} });

    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "my_tool failed: boom" }],
    });
  });

  it("rethrows Restate's own suspension signal instead of converting it to isError", async () => {
    // 599 is the SDK's internal SUSPENDED_ERROR_CODE (not exported); isSuspendedError checks
    // `e instanceof RestateError && e.code === 599`, so this is the smallest fake that
    // satisfies the check without reaching into a real suspending await.
    const suspended = new restate.RestateError("suspended", { errorCode: 599 });
    const handlerBody = vi.fn(async () => {
      throw suspended;
    });
    const myTool = tool({ description: "d", input: z.object({}), role: "user", operation: "read" }, handlerBody);

    await expect(myTool(fakeContext("my_tool"), { caller: HUMAN_USER, args: {} })).rejects.toBe(suspended);
  });

  it("stringifies a thrown non-Error value", async () => {
    const handlerBody = vi.fn(async () => {
      throw "boom";
    });
    const myTool = tool({ description: "d", input: z.object({}), role: "user", operation: "read" }, handlerBody);

    const result = await myTool(fakeContext("my_tool"), { caller: HUMAN_USER, args: {} });

    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "my_tool failed: boom" }],
    });
  });

  // ---- AII-713: the audit line moved from src/mcp.ts's adapter into this wrapper, so it is
  // written for every entry point (POST /api/tools/<name>, callToolAsSystem) a role: "admin"
  // tool is reached through, not only a call that happens to go through /mcp.
  describe("audit logging (AII-713)", () => {
    const ADMIN: Caller = { kind: "human", email: "admin@example.com", role: "admin", grants: [] };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("logs one line for a role: \"admin\" tool call that succeeds", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "done" }] }));
      const myWrite = tool({ description: "d", input: z.object({}), role: "admin", operation: "write" }, handlerBody);

      await myWrite(fakeContext("my_write"), { caller: ADMIN, args: {} });

      expect(logSpy).toHaveBeenCalledWith(
        "[mcp] write tool=my_write actor=admin@example.com role=admin result=ok kind=human",
      );
    });

    it("logs a forbidden line without invoking the handler", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "done" }] }));
      const myWrite = tool({ description: "d", input: z.object({}), role: "admin", operation: "write" }, handlerBody);

      await myWrite(fakeContext("my_write"), { caller: HUMAN_USER, args: {} });

      expect(handlerBody).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        "[mcp] write tool=my_write actor=user@example.com role=user result=forbidden kind=human",
      );
    });

    it("logs result=error for a caught throw, and actor=system for a null-email caller", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const handlerBody = vi.fn(async () => {
        throw new Error("boom");
      });
      const myWrite = tool({ description: "d", input: z.object({}), role: "admin", operation: "write" }, handlerBody);

      await myWrite(fakeContext("my_write"), { caller: SYSTEM_ADMIN, args: {} });

      expect(logSpy).toHaveBeenCalledWith(
        "[mcp] write tool=my_write actor=system role=admin result=error kind=system",
      );
    });

    it("refuses a service caller on a write tool and audits actor=control-plane", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "done" }] }));
      const myWrite = tool({ description: "d", input: z.object({}), role: "admin", operation: "write" }, handlerBody);

      const res = await myWrite(fakeContext("my_write"), { caller: serviceCaller(), args: {} });

      expect(handlerBody).not.toHaveBeenCalled();
      expect(res.isError).toBe(true);
      expect(res.content[0]).toEqual({ type: "text", text: "forbidden: my_write requires the admin role" });
      expect(logSpy).toHaveBeenCalledWith(
        "[mcp] write tool=my_write actor=control-plane role=user result=forbidden kind=service",
      );
    });

    it("auditActor maps a service caller to control-plane at every site, keeping the email and the fallback otherwise", () => {
      expect(auditActor(serviceCaller(), "unknown")).toBe("control-plane");
      expect(auditActor({ kind: "oauth", email: "a@b.c" }, "unknown")).toBe("a@b.c");
      expect(auditActor({ kind: "system", email: null }, "system")).toBe("system");
    });

    it("lets a service caller call a read tool", async () => {
      const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "done" }] }));
      const myRead = tool({ description: "d", input: z.object({}), role: "user", operation: "read" }, handlerBody);

      const res = await myRead(fakeContext("my_read"), { caller: serviceCaller(), args: {} });

      expect(res.isError).toBeUndefined();
      expect(handlerBody).toHaveBeenCalled();
    });

    it("never logs for a role: \"user\" tool, success or refusal", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "done" }] }));
      const myRead = tool({ description: "d", input: z.object({}), role: "user", operation: "read" }, handlerBody);

      await myRead(fakeContext("my_read"), { caller: HUMAN_USER, args: {} });
      await myRead(fakeContext("my_read"), { caller: NO_ROLE, args: {} });

      expect(logSpy).not.toHaveBeenCalled();
    });

    it("does not log write audit lines for an explicit admin read", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "done" }] }));
      const myAdminRead = tool({ description: "d", input: z.object({}), role: "admin", operation: "read" }, handlerBody);

      await myAdminRead(fakeContext("my_admin_read"), { caller: SYSTEM_ADMIN, args: {} });

      expect(handlerBody).toHaveBeenCalledOnce();
      expect(logSpy).not.toHaveBeenCalled();
    });
  });

  // ---- AII-2511: a machine caller is admitted to a write only by a declared grant it
  // holds, never by its `user` role alone. The first user-role write is unpark_issue.
  describe("machine callers on writes (AII-2511)", () => {
    function userWrite(opts: { grant?: "deploy" } = {}) {
      const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] }));
      const handler = tool(
        { description: "d", input: z.object({}), role: "user", operation: "write", ...(opts.grant ? { grant: opts.grant } : {}) },
        handlerBody,
      );
      return { handler, handlerBody };
    }

    it.each([
      ["human user", HUMAN_USER],
      ["human admin", { kind: "human", email: "admin@example.com", role: "admin", grants: [] } as Caller],
      ["system", SYSTEM_ADMIN],
    ])("admits a %s to a user-role write", async (_label, caller) => {
      const { handler, handlerBody } = userWrite();
      const result = await handler(fakeContext("my_user_write"), { caller, args: {} });
      expect(result).toEqual({ content: [{ type: "text", text: "ran" }] });
      expect(handlerBody).toHaveBeenCalledOnce();
    });

    it("refuses a grantless service caller admitted only by role: user, without running the handler", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const { handler, handlerBody } = userWrite();
      const result = await handler(fakeContext("my_user_write"), { caller: serviceCaller(), args: {} });
      expect(result).toEqual({
        isError: true,
        content: [{ type: "text", text: "forbidden: my_user_write is not available to a machine caller" }],
      });
      expect(handlerBody).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        "[mcp] write tool=my_user_write actor=control-plane role=user result=forbidden kind=service",
      );
      logSpy.mockRestore();
    });

    it("refuses a service caller holding an unrelated grant", async () => {
      const { handler, handlerBody } = userWrite();
      const result = await handler(fakeContext("my_user_write"), { caller: serviceCaller({ grants: ["deploy"] }), args: {} });
      expect(result.content[0].text).toBe("forbidden: my_user_write is not available to a machine caller");
      expect(handlerBody).not.toHaveBeenCalled();
    });

    it("admits a service caller holding the grant the write declares", async () => {
      const { handler, handlerBody } = userWrite({ grant: "deploy" });
      const result = await handler(fakeContext("my_user_write"), { caller: serviceCaller({ grants: ["deploy"] }), args: {} });
      expect(result).toEqual({ content: [{ type: "text", text: "ran" }] });
      expect(handlerBody).toHaveBeenCalledOnce();
    });

    it("keeps the admin-role refusal for a service caller on an admin write", async () => {
      const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] }));
      const handler = tool({ description: "d", input: z.object({}), role: "admin", operation: "write" }, handlerBody);
      const result = await handler(fakeContext("my_admin_write"), { caller: serviceCaller(), args: {} });
      expect(result.content[0].text).toBe("forbidden: my_admin_write requires the admin role");
      expect(handlerBody).not.toHaveBeenCalled();
    });

    it("keeps the user-role refusal for a caller whose role is null", async () => {
      const { handler, handlerBody } = userWrite();
      const result = await handler(fakeContext("my_user_write"), { caller: NO_ROLE, args: {} });
      expect(result.content[0].text).toBe("forbidden: my_user_write requires the user role");
      expect(handlerBody).not.toHaveBeenCalled();
    });

    it("keeps a user read open to a grantless service caller", async () => {
      const handlerBody = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] }));
      const handler = tool({ description: "d", input: z.object({}), role: "user", operation: "read" }, handlerBody);
      const result = await handler(fakeContext("my_user_read"), { caller: serviceCaller(), args: {} });
      expect(result).toEqual({ content: [{ type: "text", text: "ran" }] });
      expect(handlerBody).toHaveBeenCalledOnce();
    });
  });
});

describe("review-fix read tools", () => {
  afterEach(() => {
    setReviewFixAttemptsFacade(null);
    vi.restoreAllMocks();
  });

  it.each([
    { backend: "github-actions" as const, githubRunId: "123", githubRunAttempt: 1 },
    { backend: "fly-machines" as const, runRef: "machine-123" },
    { backend: "local-docker" as const, runRef: "container-123" },
    null,
  ])("preserves execution %j through get_review_fix_attempt", async (execution) => {
    const getAttempt = vi.fn(async () => ({
      status: "ok" as const,
      attempt: {
        attemptId: "attempt-1",
        owner: { kind: "restate", attemptId: "attempt-1" },
        execution,
        deadlineAt: 123456,
        pendingFeedback: false,
        snapshot: { taskText: "fix it", findings: [{ findingKey: "F1", version: 2 }] },
        state: "succeeded",
        evidenceComplete: true,
        terminationConfirmed: true,
        cycles: [],
      },
    }));
    setReviewFixAttemptsFacade({ getAttempt, getActivity: vi.fn() });

    const result = await getReviewFixAttemptTool(fakeContext("get_review_fix_attempt"), {
      caller: SYSTEM_ADMIN,
      args: { attemptId: "attempt-1" },
    });

    expect(JSON.parse(result.content[0].text)).toEqual({
      status: "ok",
      attempt: expect.objectContaining({
        attemptId: "attempt-1",
        execution,
        evidenceComplete: true,
        terminationConfirmed: true,
      }),
    });
    expect(getAttempt).toHaveBeenCalledWith("attempt-1", { role: "admin", email: null });
  });

  it("forwards get_review_fix_activity pagination and preserves cursor/truncated status", async () => {
    const getActivity = vi.fn(async () => ({
      status: "ok" as const,
      page: {
        events: [
          {
            producerId: "runner",
            sequence: 7,
            cycle: 1,
            kind: "tool",
            occurredAt: 1700000000000,
            payload: "{}",
            truncated: false,
            byteCount: 2,
          },
        ],
        nextCursor: { producerId: "runner", sequence: 7 },
        truncated: true,
      },
    }));
    setReviewFixAttemptsFacade({ getAttempt: vi.fn(), getActivity });

    const result = await getReviewFixActivityTool(fakeContext("get_review_fix_activity"), {
      caller: { kind: "human", email: "admin@example.com", role: "admin", grants: [] },
      args: { attemptId: "attempt-1", pageSize: 2, cursor: { producerId: "runner", sequence: 6 } },
    });

    expect(JSON.parse(result.content[0].text)).toEqual({
      status: "ok",
      page: {
        events: [expect.objectContaining({ producerId: "runner", sequence: 7 })],
        nextCursor: { producerId: "runner", sequence: 7 },
        truncated: true,
      },
    });
    expect(getActivity).toHaveBeenCalledWith(
      "attempt-1",
      { pageSize: 2, cursor: { producerId: "runner", sequence: 6 } },
      { role: "admin", email: "admin@example.com" },
    );
  });

  it("uses activity pageSize 100 by default and preserves unavailable/not_found envelopes", async () => {
    const getActivity = vi.fn(async () => ({ status: "unavailable" as const }));
    const getAttempt = vi.fn(async () => ({ status: "not_found" as const }));
    setReviewFixAttemptsFacade({ getAttempt, getActivity });

    const attempt = await getReviewFixAttemptTool(fakeContext("get_review_fix_attempt"), {
      caller: SYSTEM_ADMIN,
      args: { attemptId: "attempt-1" },
    });
    const activity = await getReviewFixActivityTool(fakeContext("get_review_fix_activity"), {
      caller: SYSTEM_ADMIN,
      args: { attemptId: "attempt-1" },
    });

    expect(JSON.parse(attempt.content[0].text)).toEqual({ status: "not_found" });
    expect(JSON.parse(activity.content[0].text)).toEqual({ status: "unavailable" });
    expect(getActivity).toHaveBeenCalledWith("attempt-1", { pageSize: 100, cursor: undefined }, { role: "admin", email: null });
  });
});

describe("discoverTools", () => {
  it("projects one entry per handler carrying mcp.type: \"tool\", with args-only inputSchema", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [{
        json: {
          handlers: [
            {
              name: "get_widget",
              documentation: "Gets a widget",
              metadata: { "mcp.type": "tool", "mcp.role": "user", "mcp.operation": "read" },
              input_json_schema: {
                properties: {
                  caller: { type: "object" },
                  args: { type: "object", properties: { id: { type: "string" } } },
                },
              },
            },
            {
              name: "internalOnly",
              documentation: "Not a tool",
              metadata: {},
            },
          ],
        },
      }],
    });

    const tools = await discoverTools({ adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch });

    expect(tools).toEqual([
      {
        name: "get_widget",
        description: "Gets a widget",
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
        role: "user",
        operation: "read",
      },
    ]);
  });

  it("still returns a handler whose mcp.operation is missing, with operation undefined", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [{
        json: {
          handlers: [
            {
              name: "old_deployment_tool",
              documentation: "From the deployment Restate still serves before registration",
              metadata: { "mcp.type": "tool", "mcp.role": "user" },
              input_json_schema: { properties: { args: { type: "object", properties: {} } } },
            },
          ],
        },
      }],
    });

    const tools = await discoverTools({ adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch });

    expect(tools).toEqual([
      {
        name: "old_deployment_tool",
        description: "From the deployment Restate still serves before registration",
        inputSchema: { type: "object", properties: {} },
        role: "user",
        operation: undefined,
      },
    ]);
  });

  it("returns [] on a connection error", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [() => {
        throw new Error("ECONNREFUSED");
      }],
    });
    expect(await discoverTools({ adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch })).toEqual([]);
  });

  it("returns [] on a non-2xx response", async () => {
    const fake = fakeFetch({ [DISCOVERY]: [{ status: 404, json: {} }] });
    expect(await discoverTools({ adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch })).toEqual([]);
  });

  it("returns [] on an unparsable body", async () => {
    const fake = fakeFetch({ [DISCOVERY]: [{ text: "not json" }] });
    expect(await discoverTools({ adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch })).toEqual([]);
  });

  it("bounds admin discovery at 5s — a never-resolving fetch degrades to [] once the bound fires (AII-728)", async () => {
    const timeoutSpy = stubAbortTimeout(5_000);
    try {
      const fake = fakeFetch({ [DISCOVERY]: [hangUntilAborted] });
      const result = await discoverTools({ adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch });
      expect(result).toEqual([]);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("lets tryDiscoverTools tell an unreadable catalogue from an empty one", async () => {
    const fake = fakeFetch({ [DISCOVERY]: [{ status: 503, json: {} }, { json: { handlers: [] } }] });
    const deps = { adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch };
    expect(await tryDiscoverTools(deps)).toBeUndefined();
    expect(await tryDiscoverTools(deps)).toEqual([]);
  });
});

describe("callTool", () => {
  beforeEach(() => setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } }));
  afterEach(() => resetRestateStatus());

  it.each([
    ["sidecar starting", { sidecar: { state: "starting" } }],
    ["sidecar timeout", { sidecar: { state: "timeout" } }],
    ["sidecar exited", { sidecar: { state: "exited", code: 1, signal: null } }],
    ["sidecar missing-binary", { sidecar: { state: "missing-binary" } }],
    ["registration declined-conflict", { registration: { state: "declined-conflict" } }],
    ["registration unreachable", { registration: { state: "unreachable" } }],
    ["registration not-attempted", { registration: { state: "not-attempted" } }],
  ] as const)("answers unavailable without an ingress request when %s (AII-1281)", async (_label, patch) => {
    setRestateStatus(patch as Parameters<typeof setRestateStatus>[0]);
    const ingress = fakeFetch({});
    const result = await callTool("get_widget", {}, HUMAN_USER, {
      ingressBaseUrl: "http://ingress.example", fetchImpl: ingress.fetch,
    });
    expect(result).toEqual({ status: "unavailable" });
    expect(ingress.calls).toHaveLength(0);
  });

  it("answers unavailable for callToolAsSystem when registration is declined", async () => {
    setRestateStatus({ registration: { state: "declined-conflict" } });
    const ingress = fakeFetch({});
    const result = await callToolAsSystem("get_widget", {}, { fetchImpl: ingress.fetch });
    expect(result).toEqual({ status: "unavailable" });
    expect(ingress.calls).toHaveLength(0);
  });

  it("lets an injected restateReady override the status default", async () => {
    const ingress = fakeFetch({ [GET_WIDGET]: { json: { content: [] } } });
    resetRestateStatus();
    const result = await callTool("get_widget", {}, HUMAN_USER, {
      ingressBaseUrl: "http://ingress.example", fetchImpl: ingress.fetch, restateReady: () => true,
    });
    expect(result.status).toBe("ok");
    expect(ingress.calls).toHaveLength(1);
  });

  describe("deploy hold (AII-2448)", () => {
    // The tool's ingress handler answering an empty ToolResponse.
    const ingressFor = (name: string) => fakeFetch({ [`POST /orchestratorTools/${name}`]: { json: { content: [] } } });
    beforeEach(() => { initSettingsTable(); setDeployHold(); });
    afterEach(() => clearDeployHold());

    it.each(["decide_kg_refresh", "get_kg_status", "get_deploy_posture", "start_deploy", "trigger_kg_refresh", "get_widget", "set_model_settings"])(
      "%s reaches the ingress during a real hold", async (name) => {
        const ingress = ingressFor(name);
        const result = await callTool(name, {}, HUMAN_USER, { ingressBaseUrl: "http://ingress.example", fetchImpl: ingress.fetch });
        expect(result.status).toBe("ok");
        expect(ingress.calls).toHaveLength(1);
      });

    it("still answers unavailable when Restate is not ready", async () => {
      const ingress = ingressFor("get_widget");
      const result = await callTool("get_widget", {}, HUMAN_USER, { ingressBaseUrl: "http://ingress.example", fetchImpl: ingress.fetch, restateReady: () => false });
      expect(result).toEqual({ status: "unavailable" });
      expect(ingress.calls).toHaveLength(0);
    });
  });

  it("maps a 200 ToolResponse body to status: \"ok\"", async () => {
    const fake = fakeFetch({ [GET_WIDGET]: [{ json: { content: [{ type: "text", text: "hello" }] } }] });

    const result = await callTool("get_widget", { id: "1" }, HUMAN_USER, {
      ingressBaseUrl: "http://ingress.example",
      fetchImpl: fake.fetch,
    });

    expect(result).toEqual({ status: "ok", content: [{ type: "text", text: "hello" }], isError: undefined });
  });

  it("passes a nested structuredContent through on status: \"ok\"", async () => {
    const structuredContent = { answer: { rows: [{ id: "1", text: "hello" }] }, total: 1 };
    const fake = fakeFetch({ [GET_WIDGET]: [{ json: { content: [{ type: "text", text: "hello" }], structuredContent } }] });

    const result = await callTool("get_widget", {}, HUMAN_USER, {
      ingressBaseUrl: "http://ingress.example",
      fetchImpl: fake.fetch,
    });

    expect(result).toEqual({
      status: "ok",
      content: [{ type: "text", text: "hello" }],
      isError: undefined,
      structuredContent,
    });
  });

  it("retains an empty structuredContent object", async () => {
    const fake = fakeFetch({ [GET_WIDGET]: [{ json: { content: [], structuredContent: {} } }] });

    const result = await callTool("get_widget", {}, HUMAN_USER, {
      ingressBaseUrl: "http://ingress.example",
      fetchImpl: fake.fetch,
    });

    expect(result).toEqual({ status: "ok", content: [], isError: undefined, structuredContent: {} });
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["an array", [{ id: "1" }]],
    ["a string", "answer"],
    ["a number", 7],
    ["a boolean", true],
  ])("omits structuredContent when the ingress answer carries %s", async (_label, value) => {
    const body: Record<string, unknown> = { content: [{ type: "text", text: "hello" }] };
    if (value !== undefined) body.structuredContent = value;
    const fake = fakeFetch({ [GET_WIDGET]: [{ json: body }] });

    const result = await callTool("get_widget", {}, HUMAN_USER, {
      ingressBaseUrl: "http://ingress.example",
      fetchImpl: fake.fetch,
    });

    expect(result.status).toBe("ok");
    expect(result).not.toHaveProperty("structuredContent");
    expect(result).toEqual({ status: "ok", content: [{ type: "text", text: "hello" }], isError: undefined });
  });

  it("maps a thrown fetch to status: \"unavailable\"", async () => {
    const fake = fakeFetch({
      [GET_WIDGET]: [() => {
        throw new Error("ECONNREFUSED");
      }],
    });
    const result = await callTool("get_widget", {}, HUMAN_USER, {
      ingressBaseUrl: "http://ingress.example",
      fetchImpl: fake.fetch,
    });
    expect(result).toEqual({ status: "unavailable" });
  });

  it("answers a 4xx as a tool error carrying the real status, not as \"unavailable\" (AII-711)", async () => {
    const fake = fakeFetch({ [GET_WIDGET]: [{ status: 400, text: "bad args" }] });
    const result = await callTool("get_widget", {}, HUMAN_USER, { ingressBaseUrl: "http://ingress.example", fetchImpl: fake.fetch });
    expect(result).toEqual({ status: "ok", isError: true, content: [{ type: "text", text: "400 bad args" }] });
  });

  it("maps a 503 response to status: \"unavailable\"", async () => {
    const fake = fakeFetch({ [GET_WIDGET]: [{ status: 503, json: {} }] });
    const result = await callTool("get_widget", {}, HUMAN_USER, {
      ingressBaseUrl: "http://ingress.example",
      fetchImpl: fake.fetch,
    });
    expect(result).toEqual({ status: "unavailable" });
  });

  it("posts a body of exactly { caller, args } with no Authorization header", async () => {
    const fake = fakeFetch({ [GET_WIDGET]: [{ json: { content: [] } }] });

    await callTool("get_widget", { id: "1" }, HUMAN_USER, {
      ingressBaseUrl: "http://ingress.example",
      fetchImpl: fake.fetch,
    });

    expect(fake.calls).toHaveLength(1);
    const [call] = fake.calls;
    expect(call.headers.has("authorization")).toBe(false);
    const body = JSON.parse(call.body);
    expect(body).toEqual({ caller: HUMAN_USER, args: { id: "1" } });
    expect(Object.keys(body)).toEqual(["caller", "args"]);
  });

  it("percent-encodes a path-traversal name so it stays one path segment (defense in depth)", async () => {
    const fake = fakeFetch({ "POST /orchestratorTools/..%2FOperator%2Fx%2Frevoke": [{ json: { content: [] } }] });

    await callTool("../Operator/x/revoke", {}, HUMAN_USER, {
      ingressBaseUrl: "http://ingress.example",
      fetchImpl: fake.fetch,
    });

    expect(fake.calls[0].url.href).toBe("http://ingress.example/orchestratorTools/..%2FOperator%2Fx%2Frevoke");
  });

  it("bounds tool ingress at 60s — a never-resolving fetch degrades to unavailable once the bound fires (AII-728)", async () => {
    const timeoutSpy = stubAbortTimeout(60_000);
    try {
      const fake = fakeFetch({ [GET_WIDGET]: [hangUntilAborted] });
      const result = await callTool("get_widget", {}, HUMAN_USER, {
        ingressBaseUrl: "http://ingress.example",
        fetchImpl: fake.fetch,
      });
      expect(result).toEqual({ status: "unavailable" });
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});

describe("callToolAsSystem", () => {
  beforeEach(() => setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } }));
  afterEach(() => resetRestateStatus());

  it("reaches the ingress during a real deploy hold", async () => {
    initSettingsTable();
    setDeployHold();
    try {
      const fake = fakeFetch({ [GET_TENANT_HEALTH]: [{ json: { content: [] } }] });
      const result = await callToolAsSystem("get_tenant_health", {}, { ingressBaseUrl: "http://ingress.example", fetchImpl: fake.fetch });
      expect(result.status).toBe("ok");
      expect(fake.calls).toHaveLength(1);
    } finally {
      clearDeployHold();
    }
  });
  it("posts with a systemCaller() caller and returns the same result shape as callTool", async () => {
    const fake = fakeFetch({ [GET_TENANT_HEALTH]: [{ json: { content: [{ type: "text", text: "health" }] } }] });

    const result = await callToolAsSystem("get_tenant_health", {}, {
      ingressBaseUrl: "http://ingress.example",
      fetchImpl: fake.fetch,
    });

    expect(result).toEqual({ status: "ok", content: [{ type: "text", text: "health" }], isError: undefined });
    expect(JSON.parse(fake.calls[0].body)).toEqual({
      caller: { kind: "system", email: null, sub: null, provider: null, role: "admin", grants: [] },
      args: {},
    });
  });

  it("maps a connection failure to status: \"unavailable\", same as callTool", async () => {
    const fake = fakeFetch({
      [GET_TENANT_HEALTH]: [() => {
        throw new Error("ECONNREFUSED");
      }],
    });
    const result = await callToolAsSystem("get_tenant_health", {}, {
      ingressBaseUrl: "http://ingress.example",
      fetchImpl: fake.fetch,
    });
    expect(result).toEqual({ status: "unavailable" });
  });
});

const discovery = (handlers: Array<{ name: string; operation?: string }>): Reply => ({
  json: {
    handlers: handlers.map((handler) => ({
      name: handler.name,
      metadata: {
        "mcp.type": "tool",
        "mcp.role": "user",
        ...(handler.operation ? { "mcp.operation": handler.operation } : {}),
      },
      input_json_schema: { properties: { args: { type: "object", properties: {} } } },
    })),
  },
});

describe("toolOperation", () => {
  beforeEach(() => resetToolOperationCache());

  it("returns a published operation, and undefined for an unknown handler or one with no operation", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [discovery([
        { name: "set_runner_mode", operation: "write" },
        { name: "get_runner_mode", operation: "read" },
        { name: "old_deployment_tool" },
      ])],
    });
    const deps = { adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch };
    expect(await toolOperation("set_runner_mode", deps)).toBe("write");
    expect(await toolOperation("get_runner_mode", deps)).toBe("read");
    expect(await toolOperation("old_deployment_tool", deps)).toBeUndefined();
    expect(await toolOperation("no_such_tool", deps)).toBeUndefined();
    // All four answers came from one cached discovery: one admin-API request.
    expect(fake.calls).toHaveLength(1);
  });

  it("keeps a non-empty result for 60 seconds, then reads it again", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [
        discovery([{ name: "set_runner_mode", operation: "write" }]),
        discovery([{ name: "set_runner_mode", operation: "read" }]),
      ],
    });
    let clock = 1_000;
    const deps = { adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch, now: () => clock };
    expect(await toolOperation("set_runner_mode", deps)).toBe("write");
    clock += 59_999;
    expect(await toolOperation("set_runner_mode", deps)).toBe("write");
    expect(fake.calls).toHaveLength(1);
    clock += 1;
    expect(await toolOperation("set_runner_mode", deps)).toBe("read");
    expect(fake.calls).toHaveLength(2);
  });

  it("keys the cache by admin base URL", async () => {
    const fakeA = fakeFetch({ [DISCOVERY]: [discovery([{ name: "set_runner_mode", operation: "write" }])] });
    const fakeB = fakeFetch({ [DISCOVERY]: [discovery([{ name: "set_runner_mode", operation: "read" }])] });
    let clock = 0;
    const now = () => clock;
    expect(await toolOperation("set_runner_mode", { adminBaseUrl: "http://a.example", fetchImpl: fakeA.fetch, now })).toBe("write");
    expect(await toolOperation("set_runner_mode", { adminBaseUrl: "http://b.example", fetchImpl: fakeB.fetch, now })).toBe("read");
    expect(fakeA.calls).toHaveLength(1);
    expect(fakeB.calls).toHaveLength(1);
  });

  it("does not keep a failed or empty discovery, and retries on the next call", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [
        () => { throw new Error("ECONNREFUSED"); },
        { json: { handlers: [] } },
        discovery([{ name: "set_runner_mode", operation: "write" }]),
      ],
    });
    let clock = 0;
    const deps = { adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch, now: () => clock };
    expect(await toolOperation("set_runner_mode", deps)).toBeUndefined();
    clock += 1;
    expect(await toolOperation("set_runner_mode", deps)).toBeUndefined();
    clock += 1;
    expect(await toolOperation("set_runner_mode", deps)).toBe("write");
    expect(fake.calls).toHaveLength(3);
    // The successful result is now cached.
    clock += 1;
    expect(await toolOperation("set_runner_mode", deps)).toBe("write");
    expect(fake.calls).toHaveLength(3);
  });

  it("keeps answering from the old list for another 60 seconds after a failed refresh", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [
        discovery([{ name: "set_runner_mode", operation: "write" }]),
        () => { throw new Error("ECONNREFUSED"); },
      ],
    });
    let clock = 0;
    const deps = { adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch, now: () => clock };
    expect(await toolOperation("set_runner_mode", deps)).toBe("write");
    clock += 60_000;
    // The refresh fails, so the old list answers and its expiry moves out by another window.
    expect(await toolOperation("set_runner_mode", deps)).toBe("write");
    clock += 59_999;
    expect(await toolOperation("set_runner_mode", deps)).toBe("write");
    expect(fake.calls).toHaveLength(2);
  });

  it("resetToolOperationCache forces the next call to discover again", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [discovery([{ name: "set_runner_mode", operation: "write" }]), discovery([{ name: "set_runner_mode", operation: "read" }])],
    });
    const deps = { adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch, now: () => 0 };
    expect(await toolOperation("set_runner_mode", deps)).toBe("write");
    resetToolOperationCache();
    expect(await toolOperation("set_runner_mode", deps)).toBe("read");
    expect(fake.calls).toHaveLength(2);
  });
});

describe("toolIsDiscovered", () => {
  beforeEach(() => resetToolOperationCache());

  const deps = (fake: ReturnType<typeof fakeFetch>, now: () => number) => ({
    adminBaseUrl: "http://admin.example",
    fetchImpl: fake.fetch,
    now,
  });

  it("answers true from the cached list without a second read", async () => {
    const fake = fakeFetch({ [DISCOVERY]: [discovery([{ name: "set_runner_mode", operation: "write" }])] });
    const d = deps(fake, () => 0);
    expect(await toolIsDiscovered("set_runner_mode", d)).toBe(true);
    expect(await toolIsDiscovered("set_runner_mode", d)).toBe(true);
    expect(fake.calls).toHaveLength(1);
  });

  it("forces exactly one new read for a name missing from a fresh cached list, and answers from it", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [
        discovery([{ name: "get_runner_mode", operation: "read" }]),
        discovery([{ name: "get_runner_mode", operation: "read" }, { name: "new_tool", operation: "read" }]),
      ],
    });
    const d = deps(fake, () => 0);
    expect(await toolIsDiscovered("get_runner_mode", d)).toBe(true);
    expect(await toolIsDiscovered("new_tool", d)).toBe(true);
    expect(fake.calls).toHaveLength(2);
    // The forced read replaced the cached list, so the new name is cached too.
    expect(await toolIsDiscovered("new_tool", d)).toBe(true);
    expect(fake.calls).toHaveLength(2);
  });

  it("answers false for a missing name from a list this call has just read, with no second read", async () => {
    const fake = fakeFetch({ [DISCOVERY]: [discovery([{ name: "get_runner_mode", operation: "read" }])] });
    const d = deps(fake, () => 0);
    expect(await toolIsDiscovered("no_such_tool", d)).toBe(false);
    expect(fake.calls).toHaveLength(1);
  });

  it("answers unavailable for a missing name from a stale list, with no second read", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [
        discovery([{ name: "set_runner_mode", operation: "write" }]),
        () => { throw new Error("ECONNREFUSED"); },
      ],
    });
    let clock = 0;
    const d = deps(fake, () => clock);
    expect(await toolIsDiscovered("set_runner_mode", d)).toBe(true);
    clock += 60_000;
    expect(await toolIsDiscovered("no_such_tool", d)).toBeUndefined();
    expect(fake.calls).toHaveLength(2);
  });

  it("serves a stale list for another 60 seconds after a failed refresh", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [
        discovery([{ name: "set_runner_mode", operation: "write" }]),
        () => { throw new Error("ECONNREFUSED"); },
      ],
    });
    let clock = 0;
    const d = deps(fake, () => clock);
    expect(await toolIsDiscovered("set_runner_mode", d)).toBe(true);
    clock += 60_000;
    expect(await toolIsDiscovered("set_runner_mode", d)).toBe(true);
    clock += 59_999;
    expect(await toolIsDiscovered("set_runner_mode", d)).toBe(true);
    expect(fake.calls).toHaveLength(2);
  });

  it("answers unavailable when there is no cached list and the read fails", async () => {
    const fake = fakeFetch({ [DISCOVERY]: [() => { throw new Error("ECONNREFUSED"); }] });
    expect(await toolIsDiscovered("set_runner_mode", deps(fake, () => 0))).toBeUndefined();
    expect(fake.calls).toHaveLength(1);
  });

  it("answers unavailable when a missing name's forced read fails, with no second read", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [
        discovery([{ name: "get_runner_mode", operation: "read" }]),
        () => { throw new Error("ECONNREFUSED"); },
      ],
    });
    const d = deps(fake, () => 0);
    expect(await toolIsDiscovered("get_runner_mode", d)).toBe(true);
    expect(await toolIsDiscovered("no_such_tool", d)).toBeUndefined();
    expect(fake.calls).toHaveLength(2);
  });

  it("extends the cached list's expiry after a missing name's forced read fails", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [
        discovery([{ name: "set_runner_mode", operation: "write" }]),
        () => { throw new Error("ECONNREFUSED"); },
      ],
    });
    let clock = 0;
    const d = deps(fake, () => clock);
    expect(await toolIsDiscovered("set_runner_mode", d)).toBe(true);
    clock += 59_000;
    // The missing name forces a read that fails: this call is unavailable, but the retained
    // list's expiry moves out by a full window.
    expect(await toolIsDiscovered("no_such_tool", d)).toBeUndefined();
    expect(fake.calls).toHaveLength(2);
    // Two seconds later, and past the original 60 s window, the known name is served from the
    // retained list: no third read.
    clock += 2_000;
    expect(await toolIsDiscovered("set_runner_mode", d)).toBe(true);
    expect(fake.calls).toHaveLength(2);
  });

  it("treats a readable empty catalogue as an answer and removes the older list", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [
        discovery([{ name: "set_runner_mode", operation: "write" }]),
        { json: { handlers: [] } },
        discovery([{ name: "set_runner_mode", operation: "write" }]),
      ],
    });
    let clock = 0;
    const d = deps(fake, () => clock);
    expect(await toolIsDiscovered("set_runner_mode", d)).toBe(true);
    clock += 60_000;
    expect(await toolIsDiscovered("set_runner_mode", d)).toBe(false);
    // The empty answer was not cached, so the next call reads again.
    expect(await toolIsDiscovered("set_runner_mode", d)).toBe(true);
    expect(fake.calls).toHaveLength(3);
  });

  it("shares one cached list with toolOperation", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [discovery([
        { name: "set_runner_mode", operation: "write" },
        { name: "get_runner_mode", operation: "read" },
      ])],
    });
    const d = deps(fake, () => 0);
    expect(await toolIsDiscovered("set_runner_mode", d)).toBe(true);
    expect(await toolOperation("set_runner_mode", d)).toBe("write");
    expect(await toolOperation("get_runner_mode", d)).toBe("read");
    expect(fake.calls).toHaveLength(1);
  });

  it("lets a forced read that finds a new tool feed toolOperation without another read", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [
        discovery([{ name: "get_runner_mode", operation: "read" }]),
        discovery([{ name: "get_runner_mode", operation: "read" }, { name: "new_write", operation: "write" }]),
      ],
    });
    const d = deps(fake, () => 0);
    expect(await toolIsDiscovered("get_runner_mode", d)).toBe(true);
    expect(await toolIsDiscovered("new_write", d)).toBe(true);
    expect(await toolOperation("new_write", d)).toBe("write");
    expect(fake.calls).toHaveLength(2);
  });
});

describe("toolCatalog", () => {
  it("returns the same discovered names and schemas as discoverTools, sourced from the registry", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [{
        json: {
          handlers: [
            {
              name: "get_tenant_health",
              documentation: "Health summary",
              metadata: { "mcp.type": "tool", "mcp.role": "user", "mcp.operation": "read" },
              input_json_schema: { properties: { args: { type: "object", properties: {} } } },
            },
          ],
        },
      }],
    });

    const catalog = await toolCatalog({ adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch });

    expect(catalog).toEqual([
      {
        name: "get_tenant_health",
        description: "Health summary",
        inputSchema: { type: "object", properties: {} },
        role: "user",
        operation: "read",
      },
    ]);
  });

  it("returns [] when discovery cannot reach the admin API", async () => {
    const fake = fakeFetch({
      [DISCOVERY]: [() => {
        throw new Error("ECONNREFUSED");
      }],
    });
    expect(await toolCatalog({ adminBaseUrl: "http://admin.example", fetchImpl: fake.fetch })).toEqual([]);
  });
});

// ---- The read handlers AII-711 migrated, with the same fakes the adapter tests use.
describe("migrated read handlers (AII-711)", () => {
  const stubProvider = (caps: Partial<MemoryProvider["capabilities"]>, callKgTool: MemoryProvider["callKgTool"]): MemoryProvider => ({
    id: "stub",
    capabilities: { hybridSearch: true, neighbors: true, path: true, provenance: true, stalenessStamp: false, ...caps },
    listTools: async () => [],
    callKgTool,
  });
  const system: Caller = SYSTEM_ADMIN;

  it("list_projects selects its fields explicitly — extraEnv never leaves the handler", async () => {
    vi.mocked(getMappings).mockReturnValue({
      BDS: makeMapping({
        owner: "BuildDownAI", repo: "skills", machineCpuKind: "performance", extraEnv: { SUPER_SECRET: "leak-me" },
        trustedReviewAuthors: ["codex-reviewer[bot]"], reviewProcess: "claude-code-review",
      }),
    });
    const result = await listProjects(fakeContext("list_projects"), { caller: system, args: {} });
    expect(result.isError).toBeUndefined();
    const rows = JSON.parse(result.content[0].text) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0].machineCpuKind).toBe("performance");
    expect(rows[0].teamKey).toBe("BDS");
    expect(rows[0].repo).toBe("BuildDownAI/skills");
    expect(rows[0].trustedReviewAuthors).toEqual(["codex-reviewer[bot]"]);
    expect(rows[0].reviewProcess).toBe("claude-code-review");
    expect(result.content[0].text).not.toContain("extraEnv");
    expect(result.content[0].text).not.toContain("leak-me");
    // The code caller reads structuredContent; it carries the same entries, and no extraEnv.
    expect(result.structuredContent).toEqual({ projects: rows });
    expect(JSON.stringify(result.structuredContent)).not.toContain("extraEnv");
    expect(JSON.stringify(result.structuredContent)).not.toContain("leak-me");
  });

  it("a kg_* handler with no provider answers isError with the pre-migration wording and never calls the sidecar", async () => {
    setKgMemoryProvider(null);
    const result = await kgHybridSearch(fakeContext("kg_hybrid_search"), { caller: system, args: { query: "x" } });
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "no memory provider is configured" }] });
  });

  it("a kg_* handler whose provider lacks the capability answers isError and never calls the sidecar", async () => {
    const callKgTool = vi.fn();
    setKgMemoryProvider(stubProvider({ path: false }, callKgTool));
    const result = await kgPath(fakeContext("kg_path"), { caller: system, args: { from: "a", to: "b" } });
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "Tool not supported by this memory provider: kg_path" }] });
    expect(callKgTool).not.toHaveBeenCalled();
    setKgMemoryProvider(null);
  });

  it("a kg_* handler forwards args to callKgTool and returns the sidecar's result verbatim, degraded flag included", async () => {
    const callKgTool = vi.fn(async () => ({ ok: true as const, result: { degraded: true, hits: [] } }));
    setKgMemoryProvider(stubProvider({}, callKgTool));
    const result = await kgHybridSearch(fakeContext("kg_hybrid_search"), { caller: system, args: { query: "x", k: 3 } });
    expect(callKgTool).toHaveBeenCalledWith("kg_hybrid_search", { query: "x", k: 3 });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({ degraded: true, hits: [] });
    setKgMemoryProvider(null);
  });

  it("kgRepoHistory forwards its args to callKgTool and returns the result", async () => {
    const args = { repo: "o/r", branch: "main", since: "2026-01-01", until: "2026-02-01", pr: 7, kind: "pr", limit: 5 };
    const callKgTool = vi.fn(async () => ({ ok: true as const, result: { items: [] } }));
    setKgMemoryProvider(stubProvider({}, callKgTool));
    const result = await kgRepoHistory(fakeContext("kg_repo_history"), { caller: system, args });
    expect(callKgTool).toHaveBeenCalledWith("kg_repo_history", args);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({ items: [] });
    setKgMemoryProvider(null);
  });

  it("a kg_* handler answers the sidecar's own error text when callKgTool fails", async () => {
    setKgMemoryProvider(stubProvider({}, async () => ({ ok: false as const, error: "KG sidecar unavailable: connection refused" })));
    const result = await kgHybridSearch(fakeContext("kg_hybrid_search"), { caller: system, args: { query: "x" } });
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "KG sidecar unavailable: connection refused" }] });
    setKgMemoryProvider(null);
  });

  it("get_kg_status without kg-refresh tool deps answers the unconfigured error object", async () => {
    setKgRefreshToolDeps(null);
    const result = await getKgStatusTool(fakeContext("get_kg_status"), { caller: system, args: {} });
    expect(JSON.parse(result.content[0].text)).toEqual({ error: "KG refresh is not configured" });
  });

  describe("get_kg_status stage table (AII-683)", () => {
    const ok: RefreshOutcome = { ok: true, at: 1, detail: "d", stampBefore: "a", stampAfter: "b" };
    const failed = (gate: string): RefreshOutcome =>
      ({ ok: false, at: 1, gate, detail: "d", stampBefore: "a", stampAfter: null }) as RefreshOutcome;

    async function stageFor(opts: {
      last?: RefreshOutcome | null; inFlight?: { triggerId: string; startedAt: number; held?: unknown } | null; step?: string | null; statusThrows?: boolean;
      runnerStep?: { id: string; status: string } | null;
      decisions?: string[]; held?: unknown; calls?: string[];
      readServedStamp?: () => Promise<string | null>;
    }) {
      setKgRefreshToolDeps(kgToolDeps({
        readStatusRecord: () => opts.last ?? null,
        ...(opts.readServedStamp ? { readServedStamp: opts.readServedStamp } : {}),
      }));
      const ctx = {
        ...fakeContext("get_kg_status"),
        objectClient: () => ({
          status: async () => { opts.calls?.push("KgRepo.status"); return opts.inFlight ?? null; },
          get: async () => ({ config: { cpuKind: "performance", cpus: 2, memoryMb: 8192, idleTimeoutMs: 1 }, source: "default" }),
        }),
        workflowClient: () => ({
          status: async () => {
            opts.calls?.push("KgRefresh.status");
            if (opts.statusThrows) throw new Error("no such workflow");
            return {
              step: opts.step ?? null, startedAt: 1, triggerId: "t1", runId: null, dryRun: false, runnerStep: opts.runnerStep ?? null,
              decisions: opts.decisions ?? [], held: opts.held ?? null,
            };
          },
        }),
      } as unknown as restate.Context;
      const result = await getKgStatusTool(ctx, { caller: system, args: {} });
      return JSON.parse(result.content[0].text);
    }

    it("kgStageForRunnerStep answers every (runner step x status) pair", () => {
      const statuses = ["running", "passed", "failed", "skipped", "cancelled"] as const;
      const expected = (id: string, status: string) => {
        if (id === "kg-ingest") return "ingest-running";
        if (id === "kg-snapshot-push") return status === "passed" ? "snapshot-landed" : "ingest-running";
        return "checking";
      };
      for (const id of KG_REFRESH_RUNNER_STEPS) {
        for (const status of statuses) expect(kgStageForRunnerStep(id, status), `${id}/${status}`).toBe(expected(id, status));
      }
    });

    it("an in-flight runnerStep sets stage and is reported; without one the workflow step maps as before", async () => {
      const inFlight = { triggerId: "t1", startedAt: 1 };
      const live = await stageFor({ inFlight, step: "await-progress", runnerStep: { id: "kg-ingest", status: "running" } });
      expect(live.stage).toBe("ingest-running");
      expect(live.runnerStep).toEqual({ id: "kg-ingest", status: "running" });
      const early = await stageFor({ inFlight, step: "await-progress", runnerStep: { id: "clone", status: "passed" } });
      expect(early.stage).toBe("checking");
      const none = await stageFor({ inFlight, step: "merge", runnerStep: null });
      expect(none.stage).toBe("snapshot-landed");
      expect(none).not.toHaveProperty("runnerStep");
    });

    it.each([
      ["no record", null, "idle"],
      ["ok", ok, "serving"],
      ["answers", failed("answers"), "reverted"],
      ["vectors", failed("vectors"), "reverted"],
      ["canary", failed("canary"), "reverted"],
      ["stamp", failed("stamp"), "reverted"],
      ["ingest-needed", failed("ingest-needed"), "idle"],
      ["preflight", failed("preflight"), "failed"],
    ])("idle: %s → %s", async (_name, last, stage) => {
      const status = await stageFor({ last });
      expect(status.stage).toBe(stage);
      expect(status.running).toBe(false);
    });

    it.each([
      ["reserve", "checking"], ["dispatch", "checking"],
      ["await-progress", "ingest-running"], ["cancelling", "ingest-running"], ["dry-run-report", "ingest-running"],
      ["merge", "snapshot-landed"], ["delete-branch", "snapshot-landed"],
      ["fetch", "staging"], ["stage", "staging"], ["swap", "staging"], ["verify", "staging"], ["revert", "staging"],
      ["persist", "staging"], ["close-row", "staging"], ["outcome", "staging"], ["settled", "staging"],
    ])("in flight: step %s → %s", async (step, stage) => {
      const status = await stageFor({ inFlight: { triggerId: "t1", startedAt: 1 }, step });
      expect(status.stage).toBe(stage);
      expect(status.running).toBe(true);
    });

    describe("currentRun and awaiting-decision (AII-1258)", () => {
      const inFlight = { triggerId: "t1", startedAt: 1 };
      const held = { snapshotPr: 77, partTable: [{ part: "graph", prev: "100", new: "40" }], decideBy: 99 };

      it("kgStageForStep maps held to awaiting-decision and resume to snapshot-landed", () => {
        expect(kgStageForStep("held")).toBe("awaiting-decision");
        expect(kgStageForStep("resume")).toBe("snapshot-landed");
      });

      it("kgStageForStep maps decision to awaiting-decision", () => {
        expect(kgStageForStep("decision")).toBe("awaiting-decision");
      });

      it("no run in flight: currentRun is null and stage comes from the last refresh", async () => {
        const status = await stageFor({ last: ok });
        expect(status.currentRun).toBeNull();
        expect(status.stage).toBe("serving");
      });

      it("exposes stardog-ready while sign-in waits", async () => {
        const status = await stageFor({ inFlight, step: "stardog-ready" });
        expect(status.currentRun).toEqual({ triggerId: "t1", step: "stardog-ready", decisions: [], held: null });
      });

      it("in flight before the gate: currentRun is set with no decisions", async () => {
        const status = await stageFor({ inFlight, step: "await-progress", runnerStep: { id: "kg-ingest", status: "running" } });
        expect(status.currentRun).toEqual({ triggerId: "t1", step: "await-progress", decisions: [], held: null });
        expect(status.stage).toBe("ingest-running");
      });

      it("held: the hold comes from KgRepo, awaiting-decision, and no workflow is read", async () => {
        const calls: string[] = [];
        const status = await stageFor({ inFlight: { ...inFlight, held }, calls });
        expect(status.stage).toBe("awaiting-decision");
        expect(status.currentRun).toEqual({ triggerId: "t1", step: "decision", decisions: ["accept", "cancel"], held: { ...held, snapshotPrUrl: "https://github.com/org/kg/pull/77" } });
        expect(calls).not.toContain("KgRefresh.status");
      });

      it("a base hold exposes a null snapshot PR URL", async () => {
        const status = await stageFor({ inFlight: { ...inFlight, held: { ...held, snapshotPr: null } } });
        expect(status.currentRun.held.snapshotPr).toBeNull();
        expect(status.currentRun.held.snapshotPrUrl).toBeNull();
      });

      it("a blocked hold offers cancel only", async () => {
        const status = await stageFor({ inFlight: { ...inFlight, held: { ...held, acceptBlocked: true } } });
        expect(status.currentRun.decisions).toEqual(["cancel"]);
      });

      it("decided: the hold is gone and the resumed run's own status shows", async () => {
        const status = await stageFor({ inFlight, step: "resume" });
        expect(status.stage).toBe("snapshot-landed");
        expect(status.currentRun).toEqual({ triggerId: "t1", step: "resume", decisions: [], held: null });
      });

      it("a run that has ended leaves currentRun null", async () => {
        const status = await stageFor({ inFlight: null, last: failed("preflight") });
        expect(status.currentRun).toBeNull();
        expect(status.running).toBe(false);
      });

      it("a workflow status failure leaves currentRun null and stage ingest-running", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const status = await stageFor({ inFlight, statusThrows: true });
        expect(status.currentRun).toBeNull();
        expect(status.stage).toBe("ingest-running");
        warn.mockRestore();
      });

      it("makes no Restate call beyond the existing reads", async () => {
        const calls: string[] = [];
        await stageFor({ inFlight, step: "await-progress", calls });
        expect(calls.filter((c) => c === "KgRefresh.status")).toHaveLength(1);
      });

      it("the description names currentRun and awaiting-decision", () => {
        expect(GET_KG_STATUS_DESCRIPTION).toContain("currentRun");
        expect(GET_KG_STATUS_DESCRIPTION).toContain("awaiting-decision");
      });
    });

    it("in flight with a workflow status failure reports ingest-running, still running, no error", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const status = await stageFor({ inFlight: { triggerId: "t1", startedAt: 1 }, statusThrows: true });
      expect(status.stage).toBe("ingest-running");
      expect(status.running).toBe(true);
      warn.mockRestore();
    });

    it("has no dry-run key", async () => {
      expect(Object.keys(await stageFor({}))).not.toContain("last" + "DryRun");
    });

    it("servedStamp falls back to readServedStamp when the record has no stamp", async () => {
      const read = vi.fn(async () => "live-stamp");
      const failedEarly = { ok: false, at: 1, detail: "timed out", stampBefore: null, stampAfter: null } as RefreshOutcome;
      expect((await stageFor({ last: failedEarly, readServedStamp: read })).servedStamp).toBe("live-stamp");
      expect((await stageFor({ last: null, readServedStamp: read })).servedStamp).toBe("live-stamp");
      expect(read).toHaveBeenCalledTimes(2);
    });

    it("servedStamp does not call readServedStamp when the record has a stamp", async () => {
      const read = vi.fn(async () => "live-stamp");
      expect((await stageFor({ last: ok, readServedStamp: read })).servedStamp).toBe("b");
      expect(read).not.toHaveBeenCalled();
    });

    it("servedStamp is null when readServedStamp rejects", async () => {
      const status = await stageFor({ readServedStamp: async () => { throw new Error("sidecar down"); } });
      expect(status.servedStamp).toBeNull();
    });

    describe("the time limit of the live stamp read (AII-2643)", () => {
      const noStamp = { ok: false, at: 1, detail: "timed out", stampBefore: null, stampAfter: null } as RefreshOutcome;

      beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
      afterEach(() => { vi.useRealTimers(); });

      it("servedStamp is null when readServedStamp never settles", async () => {
        const pending = stageFor({ last: noStamp, readServedStamp: () => new Promise<string | null>(() => {}) });
        await vi.advanceTimersByTimeAsync(SERVED_STAMP_READ_TIMEOUT_MS);
        const status = await pending;
        expect(SERVED_STAMP_READ_TIMEOUT_MS).toBe(5_000);
        expect(status.servedStamp).toBeNull();
        expect(status.stage).toBe("failed");
      });

      it("a read that rejects after the limit leaves servedStamp null", async () => {
        let reject!: (err: Error) => void;
        const pending = stageFor({ last: noStamp, readServedStamp: () => new Promise<string | null>((_resolve, rej) => { reject = rej; }) });
        await vi.advanceTimersByTimeAsync(SERVED_STAMP_READ_TIMEOUT_MS);
        expect((await pending).servedStamp).toBeNull();
        // Vitest fails the run if this rejection is unhandled.
        reject(new Error("sidecar down"));
        await vi.advanceTimersByTimeAsync(0);
      });

      it("a read that wins leaves no pending timer", async () => {
        const status = await stageFor({ last: noStamp, readServedStamp: async () => "live-stamp" });
        expect(status.servedStamp).toBe("live-stamp");
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    it("restate: marker triggerId wins, else lastRefresh.dispatchId, else null", async () => {
      const withId = { ...ok, dispatchId: "d-last" } as RefreshOutcome;
      expect((await stageFor({ inFlight: { triggerId: "t1", startedAt: 1 }, last: withId })).restate).toEqual({ service: "KgRefresh", key: "t1" });
      expect((await stageFor({ last: withId })).restate).toEqual({ service: "KgRefresh", key: "d-last" });
      expect((await stageFor({ last: ok })).restate).toBeNull();
      expect((await stageFor({})).restate).toBeNull();
    });

    it("a stored last-refresh record without steps still reads, and one with steps passes them through", async () => {
      const status = await stageFor({ last: ok });
      expect(status.lastRefresh).toBeTruthy();
      expect(status.lastRefresh).not.toHaveProperty("steps");
      const steps = [{ id: "clone", status: "passed", startedAt: "t0", endedAt: "t1", durationMs: 1 }];
      const withSteps = await stageFor({ last: { ...ok, steps } as RefreshOutcome });
      expect((withSteps.lastRefresh as { steps?: unknown }).steps).toEqual(steps);
    });

    it.each([true, false])("answers a held push as held without changing storage (ok=%s)", async (success) => {
      const last: RefreshOutcome = {
        ...ok, ok: success, held: true,
        steps: [
          { id: "kg-snapshot-push", status: "failed", startedAt: "t0", endedAt: "t1", durationMs: 42 },
          { id: "kg-ingest", status: "failed", startedAt: "t0", endedAt: "t1", durationMs: 7 },
          { id: "clone", status: "passed", startedAt: "t0", endedAt: "t1", durationMs: 1 },
        ],
      };
      const stored = structuredClone(last);
      const status = await stageFor({ last });
      expect(status.lastRefresh).toEqual({
        ...stored,
        steps: stored.steps!.map((step) => step.id === "kg-snapshot-push" ? { ...step, status: "held" } : step),
      });
      expect(last).toEqual(stored);
    });

    it.each([undefined, false])("keeps a failed push when held=%s", async (held) => {
      const last: RefreshOutcome = {
        ...ok, ...(held === undefined ? {} : { held }),
        steps: [{ id: "kg-snapshot-push", status: "failed", startedAt: "t0", endedAt: null, durationMs: null }],
      };
      expect((await stageFor({ last })).lastRefresh).toEqual(last);
    });

    it.each(["running", "passed", "skipped", "cancelled"] as const)("keeps a held push's %s status", async (status) => {
      const last: RefreshOutcome = {
        ...ok, held: true,
        steps: [{ id: "kg-snapshot-push", status, startedAt: "t0", endedAt: null, durationMs: null }],
      };
      expect((await stageFor({ last })).lastRefresh).toEqual(last);
    });

    it("keeps null and held outcomes without steps", async () => {
      expect((await stageFor({})).lastRefresh).toBeNull();
      const last = { ...ok, held: true };
      expect((await stageFor({ last })).lastRefresh).toEqual(last);
    });

    it("keeps the KgRefreshStatus shape", async () => {
      const status = await stageFor({ last: ok });
      expect(Object.keys(status).sort()).toEqual(
        ["currentRun", "deployHeld", "executionMode", "flyMachine", "kgDegraded", "kgUnavailable", "lastRefresh", "materialize", "restate", "runProfile", "running", "servedStamp", "sidecar", "stage"].sort(),
      );
    });
  });
});

// The breaker and the project's setup-check rows beside an issue's dispatches (AII-1546).
describe("get_issue_dispatch_status on the real tables", () => {
  let tools: typeof ToolsModule;
  let log: typeof LogModule;
  let breaker: typeof import("../dispatch-breaker.js");
  let dedup: typeof import("../dedup.js");

  beforeEach(async () => {
    ({ tools, log, breaker, dedup } = (await testDb({ modules: {
      tools: () => import("../restate/tools.js"),
      log: () => import("../log.js"),
      breaker: () => import("../dispatch-breaker.js"),
      dedup: () => import("../dedup.js"),
    } })).modules);
  });

  const row = (id: SetupCheckId, state: SetupCheckResult["state"], project?: string): SetupCheckResult =>
    ({ id, title: `Title of ${id}`, group: "github", tier: "core", onAdminPath: false, state, ...(project ? { project } : {}) });
  const STORED: SetupCheckRun = { checkedAt: 1234, results: [
    row("github.installation", "fail", "SAN"),
    row("github.workflow-default-branch", "fail", "OPS"),
    row("github.app-identity", "warn"),
    row("github.permissions", "pass", "SAN"),
  ] };
  async function answer(args: { identifier?: string }, stored: SetupCheckRun | null) {
    const ctx = { ...fakeContext("get_issue_dispatch_status"), objectClient: () => ({ get: async () => stored }) } as unknown as restate.Context;
    return tools.getIssueDispatchStatus(ctx, { caller: SYSTEM_ADMIN, args });
  }
  async function status(identifier: string, stored: SetupCheckRun | null) {
    return JSON.parse((await answer({ identifier }, stored)).content[0].text);
  }
  const dispatchRow = (overrides: Partial<Parameters<typeof log.appendLog>[0]> = {}) =>
    log.appendLog(makeAppendLogEntry({ issueId: "issue-7", issueIdentifier: "SAN-7", teamKey: "SAN", repo: "acme/app", ...overrides }));

  it("a 404 breaker reads as a configuration problem naming the checks failing for its project, beside the project's rows needing attention", async () => {
    dispatchRow({ status: "dispatch-failed" });
    breaker.recordDispatchFailure("issue-7", "implementation", "workflow_dispatch_not_found", { project: "SAN", identifier: null });
    const data = await status("SAN-7", STORED);
    expect(data.breakers).toEqual([{
      phase: "implementation", failures: 1, lastConclusion: "workflow_dispatch_not_found", lastFailureAt: expect.any(Number),
      parked: false, parkedAt: null, project: "SAN", configurationProblem: true, setupChecks: ["github.installation"],
    }]);
    expect(data.projectSetupChecks).toEqual({ project: "SAN", checkedAt: 1234, needingAttention: [
      { id: "github.installation", title: "Title of github.installation", state: "fail" },
      { id: "github.app-identity", title: "Title of github.app-identity", state: "warn" },
    ] });
  });

  it("with no stored run, names every check that can cause a 404 and no project rows", async () => {
    dispatchRow();
    breaker.recordDispatchFailure("issue-7", "implementation", "workflow_dispatch_not_found", { project: "SAN", identifier: null });
    const data = await status("SAN-7", null);
    expect(data.breakers[0].setupChecks).toEqual(["github.installation", "github.workflow-default-branch", "github.workflow-mapping-branch"]);
    expect(data.projectSetupChecks).toBeNull();
  });

  it("a parked breaker with a conclusion no setup fault explains names no check, and the project comes from the dispatch rows", async () => {
    dispatchRow();
    breaker.recordDispatchFailure("issue-7", "planning", "dispatch_error", null);
    breaker.parkIssue("issue-7", "planning", "dispatch_error", null);
    const data = await status("SAN-7", STORED);
    expect(data.breakers).toEqual([expect.objectContaining({ phase: "planning", parked: true, parkedAt: expect.any(Number), project: null, configurationProblem: false, setupChecks: [] })]);
    expect(data.projectSetupChecks.project).toBe("SAN");
  });

  it("finds the breaker of an issue known only by its dedup row, and takes the project from the breaker", async () => {
    dedup.markDispatched("issue-7", "SAN", "SAN-7", "Fix it");
    breaker.recordDispatchFailure("issue-7", "implementation", "workflow_dispatch_not_found", { project: "SAN", identifier: null });
    const data = await status("SAN-7", STORED);
    expect(data.breakers).toEqual([expect.objectContaining({ project: "SAN", setupChecks: ["github.installation"] })]);
    expect(data.projectSetupChecks.project).toBe("SAN");
  });

  // A managed refusal writes no dispatch row, and a refused dispatch's rows are pruned in time, so the breaker names the issue itself.
  it("finds a parked issue's breaker by its identifier when no dispatch or dedup row names the issue", async () => {
    for (let i = 0; i < 3; i++) breaker.recordDispatchFailure("issue-7", "implementation", "MANAGED_REFUSED", { project: "SAN", identifier: "SAN-7" });
    const data = await status("SAN-7", STORED);
    expect(data.recentDispatches).toEqual([]);
    expect(data.breakers).toEqual([expect.objectContaining({ phase: "implementation", failures: 3, parked: true, project: "SAN" })]);
    expect(data.projectSetupChecks.project).toBe("SAN");
  });

  it("shows no breaker and no project rows for an issue it has no record of", async () => {
    breaker.recordDispatchFailure("issue-8", "implementation", "workflow_dispatch_not_found", { project: "SAN", identifier: "SAN-8" });
    const data = await status("NONE-1", STORED);
    expect(data.breakers).toEqual([]);
    expect(data.projectSetupChecks).toBeNull();
  });

  it("an issue with a dispatch still going is in flight, and in the dedup window while its dedup row holds", async () => {
    dispatchRow();
    dedup.markDispatched("issue-7", "SAN", "SAN-7", "Fix it");
    const data = await status("SAN-7", null);
    expect(data).toEqual(expect.objectContaining({ identifier: "SAN-7", inFlight: true, inDedupWindow: true }));
    expect(data.recentDispatches).toHaveLength(1);
  });

  it("each dispatch carries its failure record's message, null for one with none", async () => {
    const failed = dispatchRow({ phase: "planning" });
    log.updateJobFailure(failed, { category: "config", code: "PLAN_STATUS_WRITE_FAILED", stage: "planning-callback", attempt: 1, retryable: false, message: "Jira answered 400: bad option", evidence: { truncated: false } });
    log.updateJobStatus(failed, "failed", "plan_status_write_failed");
    log.updateJobStatus(dispatchRow({ phase: "planning", dispatchedAt: Date.now() - 1000 }), "completed");
    const data = await status("SAN-7", null);
    expect(data.inFlight).toBe(false);
    expect(data.recentDispatches.map((d: { failureMessage: string | null }) => d.failureMessage)).toEqual(["Jira answered 400: bad option", null]);
  });

  it("carries exactly the control plane's fields in structuredContent, equal to the text", async () => {
    const failed = dispatchRow({ phase: "planning", dispatchedAt: 1_700_000_000_000 });
    log.updateJobFailure(failed, { category: "config", code: "PLAN_STATUS_WRITE_FAILED", stage: "planning-callback", attempt: 1, retryable: false, message: "Jira answered 400: bad option", evidence: { truncated: false } });
    log.updateJobStatus(failed, "failed", "plan_status_write_failed");
    const prUrl = "https://github.com/acme/app/pull/9";
    log.updateJobStatus(dispatchRow({ phase: "implementation", dispatchedAt: 1_700_000_001_000 }), "completed", "success", prUrl);
    const response = await answer({ identifier: "SAN-7" }, null);
    const text = JSON.parse(response.content[0].text);
    const structured = response.structuredContent as {
      identifier: string;
      inFlight: boolean;
      recentDispatches: Array<Record<string, unknown>>;
    };
    expect(Object.keys(structured)).toEqual(["identifier", "inFlight", "recentDispatches"]);
    for (const entry of structured.recentDispatches) {
      expect(Object.keys(entry)).toEqual(["dispatchedAt", "phase", "status", "conclusion", "prUrl", "failureMessage"]);
    }
    // Newest first: the completed implementation run, then the failed planning run.
    expect(structured.recentDispatches.map((entry) => entry.dispatchedAt)).toEqual([1_700_000_001_000, 1_700_000_000_000]);
    expect(structured.recentDispatches.map((entry) => entry.failureMessage)).toEqual([null, "Jira answered 400: bad option"]);
    expect(structured.recentDispatches[0].prUrl).toBe(prUrl);
    // Every structured value equals the same-named value in the text answer.
    expect(structured).toEqual({
      identifier: text.identifier,
      inFlight: text.inFlight,
      recentDispatches: text.recentDispatches.map((entry: Record<string, unknown>) => ({
        dispatchedAt: entry.dispatchedAt,
        phase: entry.phase,
        status: entry.status,
        conclusion: entry.conclusion,
        prUrl: entry.prUrl,
        failureMessage: entry.failureMessage,
      })),
    });
  });

  it("an unknown identifier is an empty answer, not a refusal", async () => {
    const response = await answer({ identifier: "NONE-1" }, null);
    expect(response.isError).toBeUndefined();
    expect(response.structuredContent).toEqual({ identifier: "NONE-1", inFlight: false, recentDispatches: [] });
  });

  it.each([{}, { identifier: "" }])("answers %j with the unchanged text and a structured refusal", async (args) => {
    const response = await answer(args, null);
    expect(response.isError).toBeUndefined();
    expect(JSON.parse(response.content[0].text)).toEqual({ error: "identifier is required and must be a non-empty string" });
    expect(response.structuredContent).toEqual({
      refused: { status: 400, error: "identifier is required and must be a non-empty string" },
    });
  });
});

describe("get_tenant_health stageAgents", () => {
  let tools: typeof ToolsModule;
  let store: typeof import("../agent-config-store.js");

  beforeEach(async () => {
    ({ tools, store } = (await testDb({ modules: {
      tools: () => import("../restate/tools.js"),
      store: () => import("../agent-config-store.js"),
    } })).modules);
    vi.mocked(getMappings).mockReturnValue({});
  });

  const health = async () => JSON.parse((await tools.getTenantHealth(fakeContext("get_tenant_health"), { caller: SYSTEM_ADMIN, args: {} })).content[0].text);

  it("defaults to legacy without a defaults row and returns no projects without mappings", async () => {
    expect((await health()).stageAgents).toEqual({ defaultsMode: "legacy", projects: [] });
  });

  it("reports mapped keys only, sorted, with missing project rows treated as legacy", async () => {
    store.saveAccountProfileRevision(makeStageAgentProfile());
    store.setOrchestratorDefaults(makeStageAgentDefaults());
    store.setProjectConfigured("UNMAPPED", true);
    store.setProjectConfigured("AII", true);
    store.setProjectConfigured("EXPLICIT", true);
    store.setProjectConfigured("EXPLICIT", false);
    vi.mocked(getMappings).mockReturnValue({
      EXPLICIT: makeMapping(), BDS: makeMapping(),
      AII: makeMapping({ extraEnv: { SECRET: "must-not-leak" } }),
    });
    expect((await health()).stageAgents).toEqual({
      defaultsMode: "configured",
      projects: [
        { teamKey: "AII", agentMode: "configured" },
        { teamKey: "BDS", agentMode: "legacy" },
        { teamKey: "EXPLICIT", agentMode: "legacy" },
      ],
    });
    store.setOrchestratorDefaults({ version: 1, mode: "legacy" });
    expect((await health()).stageAgents.defaultsMode).toBe("legacy");
  });
});

describe("get_tenant_health base-mode preflight", () => {
  let tools: typeof import("../restate/tools.js");
  let source: typeof import("../kg-refresh-source.js");

  beforeEach(async () => {
    ({ tools, source } = (await testDb({ modules: {
      tools: () => import("../restate/tools.js"),
      source: () => import("../kg-refresh-source.js"),
    } })).modules);
    runKgRefreshPreflightMock.mockReset();
  });
  afterEach(() => {
    source.setBootKgRefreshSource(undefined as never);
    runKgRefreshPreflightMock.mockReset();
  });

  const health = async () => JSON.parse((await tools.getTenantHealth(fakeContext("get_tenant_health"), { caller: SYSTEM_ADMIN, args: {} })).content[0].text);
  const baseBoot = () => source.setBootKgRefreshSource(
    source.resolveKgRefreshSource(null, { kgNamespace: "https://kg.example/", kgGraphName: "graph", kgStardogDb: "db" }),
  );

  it("reports null with no project, without running a preflight", async () => {
    vi.mocked(getMappings).mockReturnValue({});
    baseBoot();
    expect((await health()).kgRefreshPreflight).toBeNull();
    expect(runKgRefreshPreflightMock).not.toHaveBeenCalled();
  });

  it("probes the picked project's repo and passes no dependency scope", async () => {
    vi.mocked(getMappings).mockReturnValue({
      B: makeMapping({ owner: "acme", repo: "x" }),
      A: makeMapping({ owner: "acme", repo: "y" }),
      C: makeMapping({ owner: "other", repo: "z" }),
    });
    runKgRefreshPreflightMock.mockResolvedValue(PREFLIGHT_OK);
    baseBoot();
    expect((await health()).kgRefreshPreflight).toEqual(PREFLIGHT_OK);
    expect(runKgRefreshPreflightMock).toHaveBeenCalledWith(expect.objectContaining({
      kgSourceRepo: "acme/y", kgBaseMode: true,
    }));
    expect(runKgRefreshPreflightMock.mock.calls[0]![0]).not.toHaveProperty("dependencyTokenScope");
  });
});

// ---- get_tenant_health's restate field (AII-807): reports the shared status contract
// (src/restate/status.ts, AII-773) the same way GET / does — same source of truth, no
// second copy of sidecar/registration state.
describe("get_tenant_health restate health field (AII-807)", () => {
  const system: Caller = SYSTEM_ADMIN;

  beforeAll(() => {
    initSettingsTable();
    initLogTable();
  });

  afterEach(() => {
    resetRestateStatus();
  });

  it("reports the not-attempted/starting default before any sidecar write", async () => {
    vi.mocked(getMappings).mockReturnValue({});
    const result = await getTenantHealth(fakeContext("get_tenant_health"), { caller: system, args: {} });
    const parsed = JSON.parse(result.content[0].text) as { restate: unknown };
    expect(parsed.restate).toEqual({ sidecar: { state: "starting" }, registration: { state: "not-attempted" } });
  });

  it("includes both retention settings", async () => {
    vi.mocked(getMappings).mockReturnValue({});
    const result = await getTenantHealth(fakeContext("get_tenant_health"), { caller: system, args: {} });
    const parsed = JSON.parse(result.content[0].text) as { restateRetentionDays: unknown; volumeSnapshotRetentionDays: unknown };
    expect(typeof parsed.restateRetentionDays).toBe("number");
    expect(typeof parsed.volumeSnapshotRetentionDays).toBe("number");
  });

  it("shows setupChecks as null before the first setup-check run", async () => {
    vi.mocked(getMappings).mockReturnValue({});
    const result = await getTenantHealth(fakeContext("get_tenant_health"), { caller: system, args: {} });
    expect(JSON.parse(result.content[0].text).setupChecks).toBeNull();
  });

  it("shows the stored setup-check run's summary, read from SetupChecks/orchestrator", async () => {
    vi.mocked(getMappings).mockReturnValue({});
    const stored = {
      checkedAt: 1234,
      results: [
        { id: "restate", title: "Restate engine", group: "orchestrator", tier: "core", onAdminPath: true, state: "fail", detail: "The sidecar is exited", fix: "Read the [restate] lines" },
        { id: "tracker.linear.team-access", title: "Linear team access", group: "tracker", tier: "core", onAdminPath: false, project: "ENG", state: "pass", detail: "The app can see team ENG" },
      ],
    };
    const reads: Array<[string, string]> = [];
    const ctx = {
      ...fakeContext("get_tenant_health"),
      objectClient: (definition: { name: string }, key: string) => {
        reads.push([definition.name, key]);
        return { get: async () => stored };
      },
    } as unknown as restate.Context;

    const result = await getTenantHealth(ctx, { caller: system, args: {} });

    expect(reads).toEqual([["SetupChecks", "orchestrator"]]);
    expect(JSON.parse(result.content[0].text).setupChecks).toStrictEqual({
      checkedAt: 1234,
      failingCore: 1,
      rows: [
        { id: "restate", title: "Restate engine", state: "fail" },
        { id: "tracker.linear.team-access", title: "Linear team access", state: "pass", project: "ENG" },
      ],
    });
  });

  it("reflects a ready sidecar with a declined-conflict registration", async () => {
    vi.mocked(getMappings).mockReturnValue({});
    setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "declined-conflict" } });

    const result = await getTenantHealth(fakeContext("get_tenant_health"), { caller: system, args: {} });
    const parsed = JSON.parse(result.content[0].text) as { restate: unknown };

    expect(parsed.restate).toEqual(getRestateStatus());
    expect(parsed.restate).toEqual({ sidecar: { state: "ready" }, registration: { state: "declined-conflict" } });
  });

  it("reflects an exited sidecar with code/signal and an unreachable registration", async () => {
    vi.mocked(getMappings).mockReturnValue({});
    setRestateStatus({ sidecar: { state: "exited", code: 1, signal: null }, registration: { state: "unreachable" } });

    const result = await getTenantHealth(fakeContext("get_tenant_health"), { caller: system, args: {} });
    const parsed = JSON.parse(result.content[0].text) as { restate: unknown };

    expect(parsed.restate).toEqual({ sidecar: { state: "exited", code: 1, signal: null }, registration: { state: "unreachable" } });
  });
});

describe("list_orchestrator_warnings", () => {
  const NOW = 1_700_000_000_000;
  const admin: Caller = SYSTEM_ADMIN;
  const user: Caller = { kind: "human", email: "u@example.com", role: "user", grants: [] };

  function ctxWith(run: unknown): restate.Context {
    return { ...fakeContext("list_orchestrator_warnings"), objectClient: () => ({ get: async () => run }) } as unknown as restate.Context;
  }
  async function warnings(run: unknown, caller: Caller = admin) {
    const result = await listOrchestratorWarnings(ctxWith(run), { caller, args: {} });
    return JSON.parse(result.content[0].text).warnings;
  }
  const row = (fields: Record<string, unknown>) => ({ group: "orchestrator", tier: "core", onAdminPath: false, detail: "secret-detail", fix: "secret-fix", fixUrl: "https://x", cause: "secret-cause", ...fields });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    Object.assign(sidecarHealth, { reachable: true, toolsListed: true, lastError: null });
    vi.mocked(readDiskSpace).mockReturnValue({ state: "pass", freeBytes: null, totalBytes: null });
    vi.stubEnv("KG_EMBEDDINGS_DEGRADED", "");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("lists the disk, KG and stored warnings in order, with only the public keys", async () => {
    vi.mocked(readDiskSpace).mockReturnValue({ state: "warn", freeBytes: 1, totalBytes: 10 });
    Object.assign(sidecarHealth, { reachable: false, lastError: "down" });
    vi.stubEnv("KG_EMBEDDINGS_DEGRADED", "1");
    const run = {
      checkedAt: 5000,
      results: [
        row({ id: "a", title: "A", state: "pass" }),
        row({ id: "b", title: "B", state: "warn" }),
        row({ id: "c", title: "C", state: "cannot-verify" }),
        row({ id: "d", title: "D", state: "not-applicable" }),
        row({ id: "e", title: "E", state: "fail", project: "ENG", checkedAt: 4000 }),
      ],
    };
    expect(await warnings(run)).toStrictEqual([
      { id: "disk.free-space", title: "Free disk space is low", state: "warn", checkedAt: NOW },
      { id: "kg.unavailable", title: "Knowledge graph unavailable", state: "fail", checkedAt: NOW },
      { id: "kg.degraded", title: "Knowledge graph degraded", state: "warn", checkedAt: NOW },
      { id: "b", title: "B", state: "warn", checkedAt: 5000 },
      { id: "e", title: "E", state: "fail", project: "ENG", checkedAt: 4000 },
    ]);
  });

  it.each([
    ["fail", true],
    ["warn", true],
    ["pass", false],
    ["cannot-verify", false],
  ] as const)("disk state %s", async (state, listed) => {
    vi.mocked(readDiskSpace).mockReturnValue({ state, freeBytes: null, totalBytes: null });
    const result = await warnings(null);
    expect(result).toStrictEqual(listed ? [{ id: "disk.free-space", title: "Free disk space is low", state, checkedAt: NOW }] : []);
  });

  it("still answers the live warnings before the first setup-check run", async () => {
    vi.mocked(readDiskSpace).mockReturnValue({ state: "fail", freeBytes: 1, totalBytes: 10 });
    expect((await warnings(null)).map((w: { id: string }) => w.id)).toStrictEqual(["disk.free-space"]);
  });

  it("answers an empty list when no source reports a warning", async () => {
    expect(await warnings(null)).toStrictEqual([]);
  });

  it("gives an admin and a user the same answer", async () => {
    const run = { checkedAt: 5000, results: [row({ id: "b", title: "B", state: "warn" })] };
    expect(await warnings(run, user)).toStrictEqual(await warnings(run, admin));
  });
});

describe("get_tenant_health awaitingDecisionCount (AII-1490)", () => {
  const system: Caller = SYSTEM_ADMIN;
  let log: typeof LogModule;
  let tools: typeof ToolsModule;

  beforeEach(async () => {
    ({ log, tools } = (await testDb({ modules: { log: () => import("../log.js"), tools: () => import("../restate/tools.js") } })).modules);
  });

  it("counts a held kg-refresh, not in flight, until its resumed run takes the row back", async () => {
    vi.mocked(getMappings).mockReturnValue({});
    // The row recordKgDispatchRow writes, closed at the gate as the hold's dispatch row.
    const held = log.appendLog({ issueId: "kg-refresh", phase: "kg-refresh", dispatchId: "kg-1", repo: "BuildDownAI/knowledge-graph-ai-implement", executionMode: "github-actions", status: "running" });
    log.markJobAwaitingDecision(held);
    const dispatched = log.appendLog(makeAppendLogEntry());
    // Only a kg-refresh row is ever held, so an implementation row in that state shows the count reads the phase.
    log.updateJobStatus(log.appendLog(makeAppendLogEntry()), "completed", "awaiting_decision");

    const health = async () => JSON.parse((await tools.getTenantHealth(fakeContext("get_tenant_health"), { caller: system, args: {} })).content[0].text) as { awaitingDecisionCount: number; inFlightJobCount: number };
    expect(await health()).toMatchObject({ awaitingDecisionCount: 1, inFlightJobCount: 1 });

    const list = JSON.parse((await tools.listInFlightJobs(fakeContext("list_in_flight_jobs"), { caller: system, args: {} })).content[0].text) as Array<{ id: number }>;
    expect(list.map((j) => j.id)).toEqual([dispatched]);

    // A decided hold's resumed run takes the row back before it acts, then closes it (resumeFromHold).
    log.reopenHeldJob(held);
    expect(await health()).toMatchObject({ awaitingDecisionCount: 0, inFlightJobCount: 2 });
    log.updateJobStatus(held, "completed", "passed");
    expect(await health()).toMatchObject({ awaitingDecisionCount: 0, inFlightJobCount: 1 });
  });
});

// ---- get_project_binding (AII-715): the binding a skill needs for its own project, so
// CLAUDE.md in a bound repo can keep only the client-side server name. Pattern anchor:
// list_projects' explicit field selection (extraEnv never leaves a read).
describe("get_project_binding (AII-715)", () => {
  const system: Caller = SYSTEM_ADMIN;

  const fixtureMapping = (overrides: Partial<RepoMapping> = {}) =>
    makeMapping({ owner: "BuildDownAI", repo: "skills", defaultBranch: "testing", extraEnv: { NPM_TOKEN: "leak-me" }, ...overrides });

  beforeAll(() => {
    initSettingsTable();
  });

  afterEach(() => {
    delete process.env.KG_SOURCE_REPO;
    delete process.env.RUNNER_CALLBACK_BASE_URL;
    setOrchestratorSetting("linearPickupLabel", null);
    setOrchestratorSetting("kgBaseRepo", null);
  });

  it("resolves the BDS mapping by repo, with the live pickup label and orchestrator-wide kg binding (AC1, AC2, AC3)", async () => {
    vi.mocked(getMappings).mockReturnValue({ BDS: fixtureMapping() });
    setOrchestratorSetting("linearPickupLabel", "AI-Implement-Custom");
    setOrchestratorSetting("kgBaseRepo", "BuildDownAI/bd-knowledge-graph-base");
    process.env.KG_SOURCE_REPO = "BuildDownAI/knowledge-graph-ai-implement";
    process.env.RUNNER_CALLBACK_BASE_URL = "https://ai-implement-testing-orchestrator.fly.dev";

    const result = await getProjectBinding(fakeContext("get_project_binding"), {
      caller: system,
      args: { repo: "BuildDownAI/skills" },
    });

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({
      team: "BDS",
      repo: "BuildDownAI/skills",
      defaultBranch: "testing",
      tracker: { kind: "linear", team: "BDS" },
      pickupLabel: "AI-Implement-Custom",
      reviewProcess: "ai-implement",
      kg: {
        present: true,
        orchestratorUrl: "https://ai-implement-testing-orchestrator.fly.dev",
        sourceRepo: "BuildDownAI/knowledge-graph-ai-implement",
        baseRepo: "BuildDownAI/bd-knowledge-graph-base",
        searchTool: "kg_hybrid_search",
      },
    });
  });

  it("reports base mode as present with no source repo", async () => {
    vi.mocked(getMappings).mockReturnValue({ BDS: fixtureMapping() });
    setBootKgRefreshSource(resolveKgRefreshSource(null, { kgNamespace: "https://kg.example/", kgGraphName: "graph", kgStardogDb: "db" }));
    try {
      const result = await getProjectBinding(fakeContext("get_project_binding"), { caller: system, args: { team: "BDS" } });
      expect(JSON.parse(result.content[0].text).kg).toMatchObject({ present: true, sourceRepo: null });
    } finally {
      setBootKgRefreshSource(undefined as never);
    }
  });

  it("returns the resolved reviewProcess in the single and list shapes", async () => {
    (getMappings as ReturnType<typeof vi.fn>).mockReturnValue({
      BDS: fixtureMapping({ reviewProcess: "claude-code-review" }),
    });
    const single = await getProjectBinding(fakeContext("get_project_binding"), { caller: system, args: { team: "BDS" } });
    expect(JSON.parse(single.content[0].text).reviewProcess).toBe("claude-code-review");
    const all = await getProjectBinding(fakeContext("get_project_binding"), { caller: system, args: {} });
    expect(JSON.parse(all.content[0].text)[0].reviewProcess).toBe("claude-code-review");
  });

  it("reflects a pickup-label change on the very next call in the same process, no restart (AII-696 criterion 1)", async () => {
    vi.mocked(getMappings).mockReturnValue({ BDS: fixtureMapping() });
    setOrchestratorSetting("linearPickupLabel", "First-Label");

    const first = await getProjectBinding(fakeContext("get_project_binding"), { caller: system, args: { team: "BDS" } });
    expect(JSON.parse(first.content[0].text).pickupLabel).toBe("First-Label");

    setOrchestratorSetting("linearPickupLabel", "Second-Label");
    const second = await getProjectBinding(fakeContext("get_project_binding"), { caller: system, args: { team: "BDS" } });
    expect(JSON.parse(second.content[0].text).pickupLabel).toBe("Second-Label");
  });

  it("never includes extraEnv or a token, in the single-project or the all-mappings shape (AC5)", async () => {
    vi.mocked(getMappings).mockReturnValue({ BDS: fixtureMapping() });

    const single = await getProjectBinding(fakeContext("get_project_binding"), { caller: system, args: { team: "BDS" } });
    expect(single.content[0].text).not.toContain("extraEnv");
    expect(single.content[0].text).not.toContain("leak-me");

    const all = await getProjectBinding(fakeContext("get_project_binding"), { caller: system, args: {} });
    expect(all.content[0].text).not.toContain("extraEnv");
    expect(all.content[0].text).not.toContain("leak-me");
  });

  it("returns every mapping as an array when neither repo nor team is given (AC6)", async () => {
    vi.mocked(getMappings).mockReturnValue({
      BDS: fixtureMapping(),
      AII: fixtureMapping({ repo: "AI-Implement" }),
    });

    const result = await getProjectBinding(fakeContext("get_project_binding"), { caller: system, args: {} });
    const rows = JSON.parse(result.content[0].text) as Array<{ team: string }>;
    expect(rows.map((r) => r.team).sort()).toEqual(["AII", "BDS"]);
  });

  it("answers isError for an unmatched repo or team, rather than silently returning every mapping (AC7)", async () => {
    vi.mocked(getMappings).mockReturnValue({ BDS: fixtureMapping() });

    const byRepo = await getProjectBinding(fakeContext("get_project_binding"), { caller: system, args: { repo: "nope/nope" } });
    expect(byRepo.isError).toBe(true);

    const byTeam = await getProjectBinding(fakeContext("get_project_binding"), { caller: system, args: { team: "NOPE" } });
    expect(byTeam.isError).toBe(true);
  });

  it("returns pickupLabel: null for a non-Linear (Jira) mapping, regardless of the Linear setting", async () => {
    vi.mocked(getMappings).mockReturnValue({
      // A Jira config as the mappings store reads one back: every field override present, unset as null.
      AII: fixtureMapping({
        ticketingProvider: "jira",
        ticketingConfig: {
          kind: "jira",
          jql: "project = AII",
          repoFieldValue: "BuildDownAI/skills",
          statusFieldOverride: null,
          repoFieldOverride: null,
          profilesFieldOverride: null,
          baseBranchFieldOverride: null,
        },
      }),
    });
    setOrchestratorSetting("linearPickupLabel", "AI-Implement-Custom");

    const result = await getProjectBinding(fakeContext("get_project_binding"), { caller: system, args: { team: "AII" } });

    expect(JSON.parse(result.content[0].text).pickupLabel).toBeNull();
    expect(JSON.parse(result.content[0].text).tracker).toEqual({ kind: "jira", team: "AII" });
  });
});

describe("get_issue_report_card and get_fleet_report thread their arguments (AII-711)", () => {
  const system: Caller = SYSTEM_ADMIN;

  it("get_issue_report_card passes `issue` through and returns the card verbatim", async () => {
    const card = { issue: "AII-1", runs: [{ abTests: [{ stage: "implementation", row: "second" }] }], dispatches: 2, passes: 3, costUsd: 1.5 };
    (getIssueReportCard as ReturnType<typeof vi.fn>).mockReturnValue(card);
    const result = await getIssueReportCardTool(fakeContext("get_issue_report_card"), { caller: system, args: { issue: "AII-1" } });
    expect(getIssueReportCard).toHaveBeenCalledWith("AII-1", []);
    expect(JSON.parse(result.content[0].text)).toEqual(card);
    expect(JSON.parse(result.content[0].text).runs[0]).not.toHaveProperty("abTest");
  });

  it("get_issue_report_card answers the pre-migration error object when the issue is missing or unknown", async () => {
    (getIssueReportCard as ReturnType<typeof vi.fn>).mockClear().mockReturnValue(null);
    const missing = await getIssueReportCardTool(fakeContext("get_issue_report_card"), { caller: system, args: {} });
    expect(JSON.parse(missing.content[0].text)).toEqual({ error: "issue is required and must be a non-empty string" });
    expect(getIssueReportCard).not.toHaveBeenCalled();
    const unknown = await getIssueReportCardTool(fakeContext("get_issue_report_card"), { caller: system, args: { issue: "AII-404" } });
    expect(JSON.parse(unknown.content[0].text)).toEqual({ error: "No dispatch records found for issue: AII-404" });
  });

  it("get_fleet_report passes `days` through when numeric and omits it otherwise", async () => {
    (getFleetReport as ReturnType<typeof vi.fn>).mockReturnValue({ byRepo: [], oneShotPct: 1, eventualPct: 1, escapeRate: 0, runaways: [] });
    const prices = [{ model: "fleet-model", inputUsd: "1", outputUsd: "2", cacheReadUsd: "0", cacheWriteUsd: "0" }];
    const ctx = { ...fakeContext("get_fleet_report"), objectClient: () => ({ current: async () => ({ prices }) }) } as unknown as restate.Context;
    const withDays = await getFleetReportTool(ctx, { caller: system, args: { days: 7 } });
    expect(getFleetReport).toHaveBeenLastCalledWith({ days: 7 }, prices);
    expect(Object.keys(JSON.parse(withDays.content[0].text)).sort()).toEqual(["byRepo", "escapeRate", "eventualPct", "oneShotPct", "runaways"]);
    await getFleetReportTool(ctx, { caller: system, args: {} });
    expect(getFleetReport).toHaveBeenLastCalledWith({ days: undefined }, prices);
  });
});

// ---- The five writes AII-713 moved off WRITE_TOOLS in src/mcp.ts. Each action call, its args
// validation, and its status-to-text mapping are unchanged — see mcp.test.ts for the same
// cases exercised through the /mcp adapter, and tools.restate.test.ts for the idempotency
// scenario and the forbidden-role case over a real ingress.
//
// AII-717: every one of these writes also now runs its side effect through ctx.run with
// { maxRetryAttempts: 1 }; tool() gives it the one-attempt retry policy — see the "the tool
// retry policy (AII-2447)" describe below. fakeContext's `run` records each call so a scenario here can assert the step
// name and options the closure was reached through, not just the closure's own return value.
describe("migrated write handlers (AII-713)", () => {
  const admin: Caller = SYSTEM_ADMIN;

  describe("trigger_kg_refresh", () => {
    const answer = (result: { content: { text: string }[] }) => JSON.parse(result.content[0].text);
    const trigger = vi.fn();
    function ctxWithKgRepo(runCalls: RunCall[] = []): restate.Context {
      return { ...fakeContext("trigger_kg_refresh", runCalls), objectClient: () => ({ trigger }) } as unknown as restate.Context;
    }
    const call = (args: Record<string, unknown> = {}, caller: Caller = admin, runCalls: RunCall[] = []) =>
      triggerKgRefreshTool(ctxWithKgRepo(runCalls), { caller, args });

    beforeEach(() => {
      trigger.mockReset();
      trigger.mockResolvedValue({ triggerId: "trig-1" });
      setKgRefreshToolDeps(kgToolDeps());
    });
    afterEach(() => setKgRefreshToolDeps(null));

    it("answers 501 when the tool deps are unset", async () => {
      setKgRefreshToolDeps(null);
      expect(answer(await call())).toEqual({ status: 501, body: { error: "kg-source-repo-not-configured" } });
    });

    it("answers 409 deploy-in-progress first, even when every later gate also fails", async () => {
      setKgRefreshToolDeps(kgToolDeps({
        isDeployHeld: () => true, callbackConfigured: () => false, mappingExists: () => false, freeBytes: () => 0,
        runPreflight: async () => ({ ...PREFLIGHT_OK, ok: false }),
      }));
      expect(answer(await call())).toEqual({
        status: 409, body: { error: "deploy-in-progress", detail: "a deploy holds the machine; refresh refused" },
      });
      expect(trigger).not.toHaveBeenCalled();
    });

    it("answers 501 when no KG source repo is configured, before the callback check", async () => {
      setKgRefreshToolDeps(kgToolDeps({ kgSourceRepo: null as unknown as string, callbackConfigured: () => false }));
      expect(answer(await call())).toEqual({ status: 501, body: { error: "kg-source-repo-not-configured" } });
    });

    it("answers 422 callback-unconfigured before the mapping check", async () => {
      setKgRefreshToolDeps(kgToolDeps({ callbackConfigured: () => false, mappingExists: () => false }));
      const res = answer(await call());
      expect(res.status).toBe(422);
      expect(res.body.error).toBe("callback-unconfigured");
      expect(res.body.precondition).toBe("callback-unconfigured");
      expect(res.body.detail).toContain("RUNNER_CALLBACK_BASE_URL and RUNNER_TOKEN_SECRET");
    });

    it("answers 422 kg-mapping-not-found before the disk check", async () => {
      setKgRefreshToolDeps(kgToolDeps({ mappingExists: () => false, freeBytes: () => 0 }));
      const res = answer(await call());
      expect(res).toEqual({
        status: 422,
        body: {
          error: "kg-mapping-not-found",
          precondition: "kg-mapping-not-found",
          detail: "no project mapping found for kgSourceRepo=org/kg — add it at /admin and set dependencyTokenScope=installation",
        },
      });
    });

    it("answers 422 kg-no-projects in base mode when no project exists, and dispatches nothing", async () => {
      setBootKgRefreshSource(resolveKgRefreshSource(null, { kgNamespace: "https://kg.example/", kgGraphName: "graph", kgStardogDb: "db" }));
      try {
        setKgRefreshToolDeps(kgToolDeps({ mappingExists: () => false, freeBytes: () => 0 }));
        expect(answer(await call())).toEqual({
          status: 422,
          body: {
            error: "kg-no-projects",
            precondition: "kg-no-projects",
            detail: "add a project; the knowledge graph reads its repositories",
          },
        });
        expect(trigger).not.toHaveBeenCalled();
      } finally {
        setBootKgRefreshSource(undefined as never);
      }
    });

    it("answers 507 insufficient-storage before the preflight", async () => {
      const runPreflight = vi.fn(async () => PREFLIGHT_OK);
      setKgRefreshToolDeps(kgToolDeps({ freeBytes: () => 1, runPreflight }));
      const res = answer(await call());
      expect(res.status).toBe(507);
      expect(res.body.error).toBe("insufficient-storage");
      expect(res.body.detail).toMatch(/^less than \d+ bytes free on the volume$/);
      expect(runPreflight).not.toHaveBeenCalled();
    });

    it("a throwing freeBytes does not refuse", async () => {
      setKgRefreshToolDeps(kgToolDeps({ freeBytes: () => { throw new Error("statfs"); } }));
      expect(answer(await call()).status).toBe(202);
    });

    it("answers 422 preflight-failed and persists the failure inside the same ctx.run step", async () => {
      const failing = {
        ok: false, checkedAt: 5,
        results: [{ repo: "org/dep", grant: "contents", ok: false, status: 404, hint: "grant it" }, { repo: "org/kg", grant: "contents", ok: true, status: 200 }],
      } as PreflightCheckResult;
      const persistPreflightFailure = vi.fn();
      setKgRefreshToolDeps(kgToolDeps({ runPreflight: async () => failing, persistPreflightFailure }));
      const runCalls: RunCall[] = [];
      const res = answer(await call({}, admin, runCalls));
      const detail = "org/dep — contents — HTTP 404 — grant it";
      expect(res).toEqual({ status: 422, body: { error: "preflight-failed", precondition: "preflight-failed", detail } });
      expect(persistPreflightFailure).toHaveBeenCalledWith(failing);
      expect(runCalls.find((c) => c.name === "preflight")).toMatchObject({ options: { maxRetryAttempts: 1 }, result: detail });
      expect(trigger).not.toHaveBeenCalled();
    });

    it("answers 202 { refreshing, triggerId } and forwards ref and the actor to KgRepo.trigger", async () => {
      const res = answer(await call(
        { ref: "feature/x" },
        { kind: "human", email: "user@example.com", role: "admin", grants: [] },
      ));
      expect(res).toEqual({ status: 202, body: { refreshing: true, triggerId: "trig-1" } });
      expect(trigger).toHaveBeenCalledWith({ kgSourceRef: "feature/x", actorEmail: "user@example.com", trigger: "manual" });
    });

    it("records a manual trigger for an admin session without an email", async () => {
      await call({}, { kind: "human", email: null, role: "admin", grants: [] });
      expect(trigger).toHaveBeenCalledWith({ actorEmail: undefined, trigger: "manual" });
    });

    it("passes ref through as kgSourceRef to KgRepo.trigger", async () => {
      await call({ ref: "release/1.2" });
      expect(trigger).toHaveBeenCalledWith(expect.objectContaining({ kgSourceRef: "release/1.2" }));
    });

    it("omits ref and leaves actorEmail undefined for a null-email caller", async () => {
      await call();
      expect(trigger).toHaveBeenCalledWith({ actorEmail: undefined, trigger: "schedule" });
    });

    it.each(["dryRun", "acceptNewBaseline"])("refuses %s:true with option-removed before any other gate, with no side effect", async (option) => {
      const runPreflight = vi.fn(async () => PREFLIGHT_OK);
      setKgRefreshToolDeps(kgToolDeps({ isDeployHeld: () => true, runPreflight }));
      const runCalls: RunCall[] = [];
      expect(answer(await call({ [option]: true }, admin, runCalls))).toEqual({ status: 400, body: { error: "option-removed", option } });
      expect(runCalls).toEqual([]);
      expect(runPreflight).not.toHaveBeenCalled();
      expect(trigger).not.toHaveBeenCalled();
    });

    it("runs a real refresh for dryRun:false and acceptNewBaseline:false", async () => {
      expect(answer(await call({ dryRun: false, acceptNewBaseline: false })).status).toBe(202);
      expect(trigger).toHaveBeenCalledWith({ actorEmail: undefined, trigger: "schedule" });
    });

    it("answers 409 refresh-in-progress when KgRepo reports a live refresh", async () => {
      trigger.mockResolvedValue({ status: "refresh-in-progress", triggerId: "other" });
      expect(answer(await call())).toEqual({ status: 409, body: { error: "refresh-in-progress" } });
    });

    it("answers isError with the wrapper's standard wording when ctx.run rejects with a TerminalError", async () => {
      const failingCtx = {
        request: () => ({ target: { handler: "trigger_kg_refresh" } }),
        run: async () => {
          throw new restate.TerminalError("kg-refresh dispatch rejected");
        },
      } as unknown as restate.Context;

      const result = await triggerKgRefreshTool(failingCtx, { caller: admin, args: {} });

      expect(result).toEqual({
        isError: true,
        content: [{ type: "text", text: "trigger_kg_refresh failed: kg-refresh dispatch rejected" }],
      });
      expect(trigger).not.toHaveBeenCalled();
    });
  });

  describe("decide_kg_refresh", () => {
    const answer = (result: { content: { text: string }[]; isError?: boolean }) => ({ isError: result.isError === true, text: result.content[0].text });
    const status = vi.fn();
    const decide = vi.fn();
    const cancel = vi.fn();
    const ctx = () => ({
      ...fakeContext("decide_kg_refresh"),
      objectClient: () => ({ status, decide }),
      workflowClient: () => ({ cancel }),
    }) as unknown as restate.Context;
    const call = (args: { action: "accept" | "cancel"; triggerId?: string }, caller: Caller = { kind: "human", email: "ada@example.com", role: "admin", grants: [] }) =>
      decideKgRefreshTool(ctx(), { caller, args });
    const terminal = (code: number, message: string) => new restate.TerminalError(message, { errorCode: code });

    beforeEach(() => {
      status.mockReset().mockResolvedValue({ triggerId: "trig-1", startedAt: 1 });
      decide.mockReset().mockResolvedValue({ triggerId: "trig-2" });
      cancel.mockReset().mockResolvedValue(undefined);
      setKgRefreshToolDeps(kgToolDeps());
    });
    afterEach(() => setKgRefreshToolDeps(null));

    it("is role: admin and refuses a user caller without touching the workflow", async () => {
      const result = await call({ action: "accept" }, HUMAN_USER);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("requires the admin role");
      expect(status).not.toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
    });

    it("answers no-refresh-in-flight with no run in flight, and decides nothing", async () => {
      status.mockResolvedValue(null);
      expect(answer(await call({ action: "accept" }))).toEqual({ isError: true, text: "no-refresh-in-flight" });
      expect(decide).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
    });

    it("answers not configured when the tool deps are unset", async () => {
      setKgRefreshToolDeps(null);
      expect(answer(await call({ action: "accept" }))).toEqual({ isError: true, text: "KG refresh is not configured" });
    });

    it("decides through KgRepo.decide, with the caller's email as the actor", async () => {
      expect(answer(await call({ action: "accept" }))).toEqual({ isError: false, text: JSON.stringify({ decided: "accept" }, null, 2) });
      expect(decide).toHaveBeenCalledWith({ action: "accept", actor: "ada@example.com" });
    });

    it("passes the named hold's triggerId to KgRepo.decide", async () => {
      await call({ action: "accept", triggerId: "trig-1" });
      expect(decide).toHaveBeenCalledWith({ action: "accept", actor: "ada@example.com", triggerId: "trig-1" });
    });

    it("never sends an undefined actor when the caller has no email", async () => {
      await call({ action: "accept" }, SYSTEM_ADMIN);
      expect(decide).toHaveBeenCalledWith({ action: "accept", actor: "system" });
    });

    it("answers no-decision-open for accept when no hold is open", async () => {
      decide.mockRejectedValue(terminal(409, "no-decision-open"));
      expect(answer(await call({ action: "accept" }))).toEqual({ isError: true, text: "no-decision-open" });
      expect(cancel).not.toHaveBeenCalled();
    });

    it("answers no-decision-open for a stale triggerId, and never cancels whatever runs now", async () => {
      decide.mockRejectedValue(terminal(409, "no-decision-open"));
      expect(answer(await call({ action: "cancel", triggerId: "old" }))).toEqual({ isError: true, text: "no-decision-open" });
      expect(cancel).not.toHaveBeenCalled();
    });

    it("sends the cancel signal to the run now in flight for cancel when no hold is open", async () => {
      decide.mockRejectedValue(terminal(409, "no-decision-open"));
      status.mockResolvedValueOnce({ triggerId: "trig-1", startedAt: 1 }).mockResolvedValueOnce({ triggerId: "trig-2", startedAt: 2 });
      expect(JSON.parse(answer(await call({ action: "cancel" })).text)).toEqual({ cancelled: true });
      expect(cancel).toHaveBeenCalledWith({ reason: "operator_cancelled" });
    });

    it("answers accept-blocked from decide for a blocked hold, and never falls through to cancel", async () => {
      decide.mockRejectedValue(terminal(409, "accept-blocked"));
      expect(answer(await call({ action: "accept" }))).toEqual({ isError: true, text: "accept-blocked" });
      expect(cancel).not.toHaveBeenCalled();
    });

    it("answers past-merge, not no-refresh-in-flight, when the cancel signal is past the merge", async () => {
      decide.mockRejectedValue(terminal(409, "no-decision-open"));
      cancel.mockRejectedValue(terminal(409, "past-merge"));
      expect(answer(await call({ action: "cancel" }))).toEqual({ isError: true, text: "past-merge" });
    });

    it("answers no-refresh-in-flight when the run finished before the cancel signal", async () => {
      decide.mockRejectedValue(terminal(409, "no-decision-open"));
      cancel.mockRejectedValue(terminal(404, "not found"));
      expect(answer(await call({ action: "cancel" }))).toEqual({ isError: true, text: "no-refresh-in-flight" });
    });

    it("answers no-refresh-in-flight when the run ended between the decision and the cancel", async () => {
      decide.mockRejectedValue(terminal(409, "no-decision-open"));
      status.mockResolvedValueOnce({ triggerId: "trig-1", startedAt: 1 }).mockResolvedValueOnce(null);
      expect(answer(await call({ action: "cancel" }))).toEqual({ isError: true, text: "no-refresh-in-flight" });
      expect(cancel).not.toHaveBeenCalled();
    });

    it("cancels through KgRepo.decide a hold that a kill reopened after the workflow cancel succeeded (AII-1496)", async () => {
      decide.mockRejectedValueOnce(terminal(409, "no-decision-open")).mockResolvedValueOnce(undefined);
      status
        .mockResolvedValueOnce({ triggerId: "trig-1", startedAt: 1 })
        .mockResolvedValueOnce({ triggerId: "trig-2", startedAt: 2 })
        .mockResolvedValueOnce({ triggerId: "trig-1", startedAt: 1, held: { triggerId: "trig-1" } });
      expect(answer(await call({ action: "cancel" }))).toEqual({ isError: false, text: JSON.stringify({ cancelled: true }, null, 2) });
      expect(cancel).toHaveBeenCalledWith({ reason: "operator_cancelled" });
      expect(decide).toHaveBeenLastCalledWith({ action: "cancel", actor: "ada@example.com", triggerId: "trig-1" });
    });

    it("answers no-decision-open when the reopened hold is decided by someone else first (AII-1496)", async () => {
      decide.mockRejectedValueOnce(terminal(409, "no-decision-open")).mockRejectedValueOnce(terminal(409, "no-decision-open"));
      status
        .mockResolvedValueOnce({ triggerId: "trig-1", startedAt: 1 })
        .mockResolvedValueOnce({ triggerId: "trig-2", startedAt: 2 })
        .mockResolvedValueOnce({ triggerId: "trig-1", startedAt: 1, held: { triggerId: "trig-1" } });
      expect(answer(await call({ action: "cancel" }))).toEqual({ isError: true, text: "no-decision-open" });
    });

    it("cancels a hold stored after the first decide through KgRepo.decide, not the workflow cancel", async () => {
      decide.mockRejectedValueOnce(terminal(409, "no-decision-open")).mockResolvedValueOnce(undefined);
      status.mockResolvedValue({ triggerId: "trig-1", startedAt: 1, held: { triggerId: "trig-1" } });
      expect(answer(await call({ action: "cancel" }))).toEqual({ isError: false, text: JSON.stringify({ cancelled: true }, null, 2) });
      expect(decide).toHaveBeenCalledTimes(2);
      expect(decide).toHaveBeenLastCalledWith({ action: "cancel", actor: "ada@example.com", triggerId: "trig-1" });
      expect(cancel).not.toHaveBeenCalled();
    });

    it("cancels through KgRepo.decide when the gate run stored its hold and ended between the status read and the workflow cancel (AII-1493)", async () => {
      decide.mockRejectedValueOnce(terminal(409, "no-decision-open")).mockResolvedValueOnce({ triggerId: "trig-2" });
      status
        .mockResolvedValueOnce({ triggerId: "trig-1", startedAt: 1 })
        .mockResolvedValueOnce({ triggerId: "trig-1", startedAt: 1 })
        .mockResolvedValueOnce({ triggerId: "trig-1", startedAt: 1, held: { snapshotPr: 7 } });
      cancel.mockRejectedValue(terminal(409, "no-refresh-in-flight"));
      expect(answer(await call({ action: "cancel" }))).toEqual({ isError: false, text: JSON.stringify({ cancelled: true }, null, 2) });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(decide).toHaveBeenLastCalledWith({ action: "cancel", actor: "ada@example.com", triggerId: "trig-1" });
    });

    it("does not report success or a conflict when Restate is unavailable", async () => {
      decide.mockRejectedValue(new Error("connect ECONNREFUSED"));
      await expect(call({ action: "accept" })).resolves.toMatchObject({ isError: true });
    });
  });

  describe("set_runner_mode", () => {
    it("returns an embedded 400 and never calls the action when mode is missing", async () => {
      const result = await setRunnerModeTool(fakeContext("set_runner_mode"), { caller: admin, args: {} });
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 400, body: { error: "mode is required" } });
      expect(setRunnerModeAction).not.toHaveBeenCalled();
    });

    it.each(["bogus", "shadow"])("calls setRunnerModeAction through ctx.run with the parsed mode %s and returns its result verbatim, whatever the status", async (mode) => {
      (setRunnerModeAction as ReturnType<typeof vi.fn>).mockReturnValue({ status: 400, body: { error: "mode must be one of: default, gha, fly, local" } });
      const runCalls: RunCall[] = [];
      const result = await setRunnerModeTool(fakeContext("set_runner_mode", runCalls), { caller: admin, args: { mode } });
      expect(setRunnerModeAction).toHaveBeenCalledWith(expect.any(Object), { mode });
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 400, body: { error: "mode must be one of: default, gha, fly, local" } });
      expect(runCalls).toEqual([{
        name: "set-runner-mode",
        options: { maxRetryAttempts: 1 },
        result: { status: 400, body: { error: "mode must be one of: default, gha, fly, local" } },
      }]);
    });
  });

  describe("set_project_run_limit", () => {
    it("returns an embedded 400 and never calls the action when teamKey is missing", async () => {
      const result = await setProjectRunLimitTool(fakeContext("set_project_run_limit"), { caller: admin, args: { maxInProgressAiIssues: 6 } });
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 400, body: { error: "teamKey is required" } });
      expect(setRunLimitAction).not.toHaveBeenCalled();
    });

    it("returns an embedded 400 and never calls the action when maxInProgressAiIssues is missing", async () => {
      const result = await setProjectRunLimitTool(fakeContext("set_project_run_limit"), { caller: admin, args: { teamKey: "AII" } });
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 400, body: { error: "maxInProgressAiIssues is required" } });
      expect(setRunLimitAction).not.toHaveBeenCalled();
    });

    it("calls setRunLimitAction through ctx.run with teamKey and maxInProgressAiIssues, returning its result verbatim", async () => {
      (setRunLimitAction as ReturnType<typeof vi.fn>).mockReturnValue({ status: 200, body: { updated: true } });
      const runCalls: RunCall[] = [];
      const result = await setProjectRunLimitTool(fakeContext("set_project_run_limit", runCalls), { caller: admin, args: { teamKey: "AII", maxInProgressAiIssues: 6 } });
      expect(setRunLimitAction).toHaveBeenCalledWith("AII", 6);
      expect(setRunLimitAction).toHaveBeenCalledTimes(1);
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 200, body: { updated: true } });
      expect(runCalls).toEqual([{
        name: "set-project-run-limit",
        options: { maxRetryAttempts: 1 },
        result: { status: 200, body: { updated: true } },
      }]);
    });

  });

  describe("pause_project", () => {
    it("returns an embedded 400 and never calls the action when teamKey is missing", async () => {
      const result = await pauseProjectTool(fakeContext("pause_project"), { caller: admin, args: { paused: true } });
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 400, body: { error: "teamKey is required" } });
      expect(pauseProjectAction).not.toHaveBeenCalled();
    });

    it("returns an embedded 400 and never calls the action when paused is missing", async () => {
      const result = await pauseProjectTool(fakeContext("pause_project"), { caller: admin, args: { teamKey: "AII" } });
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 400, body: { error: "paused is required" } });
      expect(pauseProjectAction).not.toHaveBeenCalled();
    });

    it("calls pauseProjectAction through ctx.run with teamKey and paused, returning its result verbatim", async () => {
      (pauseProjectAction as ReturnType<typeof vi.fn>).mockReturnValue({ status: 200, body: { updated: true, paused: true } });
      const runCalls: RunCall[] = [];
      const result = await pauseProjectTool(fakeContext("pause_project", runCalls), { caller: admin, args: { teamKey: "AII", paused: true } });
      expect(pauseProjectAction).toHaveBeenCalledWith("AII", true);
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 200, body: { updated: true, paused: true } });
      expect(runCalls).toEqual([{
        name: "pause-project",
        options: { maxRetryAttempts: 1 },
        result: { status: 200, body: { updated: true, paused: true } },
      }]);
    });

    it("answers isError with the wrapper's standard wording when ctx.run rejects with a TerminalError", async () => {
      (pauseProjectAction as ReturnType<typeof vi.fn>).mockClear();
      const failingCtx = {
        request: () => ({ target: { handler: "pause_project" } }),
        run: async () => {
          throw new restate.TerminalError("pause rejected");
        },
      } as unknown as restate.Context;

      const result = await pauseProjectTool(failingCtx, { caller: admin, args: { teamKey: "AII", paused: true } });

      expect(result).toEqual({
        isError: true,
        content: [{ type: "text", text: "pause_project failed: pause rejected" }],
      });
      expect(pauseProjectAction).not.toHaveBeenCalled();
    });
  });

  describe("set_project_agent_mode", () => {
    it("journals the action once with its mode and actor", async () => {
      vi.mocked(setProjectAgentModeAction).mockReturnValue({ ok: true, teamKey: "AII", agentMode: "configured" });
      const calls: RunCall[] = [];
      const result = await setProjectAgentModeTool(fakeContext("set_project_agent_mode", calls), {
        caller: admin, args: { teamKey: "AII", mode: "configured" },
      });
      expect(setProjectAgentModeAction).toHaveBeenCalledWith("AII", "configured", "system");
      expect(result).toEqual({ content: [{ type: "text", text: '{"teamKey":"AII","agentMode":"configured"}' }] });
      expect(calls).toEqual([{ name: "set-project-agent-mode", options: { maxRetryAttempts: 1 },
        result: { ok: true, teamKey: "AII", agentMode: "configured" } }]);
    });
    it.each(["mapping-not-found", "resolution-failed"] as const)("returns the bare refusal %s", async (code) => {
      vi.mocked(setProjectAgentModeAction).mockReturnValue({ ok: false, code });
      expect(await setProjectAgentModeTool(fakeContext("set_project_agent_mode"), {
        caller: admin, args: { teamKey: "AII", mode: "configured" },
      })).toEqual({ isError: true, content: [{ type: "text", text: code }] });
    });
    it.each(["action", "attemptId", "pipeline", "backend", "patch", "schedule", "paused", "issueId", "dispatchId"])("rejects unknown argument %s", (key) => {
      expect(SetProjectAgentModeArgsSchema.safeParse({ teamKey: "AII", mode: "legacy", [key]: "x" }).success).toBe(false);
    });
  });

  describe("set_project_execution_mode", () => {
    it("journals the action once with the config, team key and mode", async () => {
      vi.mocked(setProjectExecutionModeAction).mockReturnValue({ ok: true, teamKey: "AII", executionMode: "github-actions" });
      const calls: RunCall[] = [];
      const result = await setProjectExecutionModeTool(fakeContext("set_project_execution_mode", calls), {
        caller: admin, args: { teamKey: "AII", mode: "github-actions" },
      });
      expect(setProjectExecutionModeAction).toHaveBeenCalledWith(expect.any(Object), "AII", "github-actions");
      expect(result).toEqual({ content: [{ type: "text", text: '{"teamKey":"AII","executionMode":"github-actions"}' }] });
      expect(calls).toEqual([{ name: "set-project-execution-mode", options: { maxRetryAttempts: 1 },
        result: { ok: true, teamKey: "AII", executionMode: "github-actions" } }]);
    });

    it("returns the bare mapping-not-found refusal", async () => {
      vi.mocked(setProjectExecutionModeAction).mockReturnValue({ ok: false, code: "mapping-not-found" });
      expect(await setProjectExecutionModeTool(fakeContext("set_project_execution_mode"), {
        caller: admin, args: { teamKey: "NOPE", mode: "fly-machines" },
      })).toEqual({ isError: true, content: [{ type: "text", text: "mapping-not-found" }] });
    });

    it("returns fly-not-eligible with the eligibility reason", async () => {
      vi.mocked(setProjectExecutionModeAction).mockReturnValue({
        ok: false, code: "fly-not-eligible", reason: "no Fly sessions app configured (FLY_SESSIONS_APP)",
      });
      expect(await setProjectExecutionModeTool(fakeContext("set_project_execution_mode"), {
        caller: admin, args: { teamKey: "AII", mode: "fly-machines" },
      })).toEqual({ isError: true, content: [{ type: "text", text: "fly-not-eligible: no Fly sessions app configured (FLY_SESSIONS_APP)" }] });
    });

    it("audits the team key and mode", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.mocked(setProjectExecutionModeAction).mockReturnValue({ ok: true, teamKey: "AII", executionMode: "fly-machines" });
      await setProjectExecutionModeTool(fakeContext("set_project_execution_mode"), {
        caller: { kind: "human", email: "admin@example.com", role: "admin", grants: [] }, args: { teamKey: "AII", mode: "fly-machines" },
      });
      expect(logSpy).toHaveBeenCalledWith(
        "[mcp] write tool=set_project_execution_mode actor=admin@example.com role=admin result=ok kind=human teamKey=AII mode=fly-machines",
      );
      logSpy.mockRestore();
    });

    it("refuses a caller without the admin role or projects grant before the action runs", async () => {
      vi.mocked(setProjectExecutionModeAction).mockClear();
      expect(await setProjectExecutionModeTool(fakeContext("set_project_execution_mode"), {
        caller: HUMAN_USER, args: { teamKey: "AII", mode: "github-actions" },
      })).toEqual({ isError: true, content: [{ type: "text", text: "forbidden: set_project_execution_mode requires the admin role" }] });
      expect(setProjectExecutionModeAction).not.toHaveBeenCalled();
    });

    it("accepts a projects-granted service caller", async () => {
      vi.mocked(setProjectExecutionModeAction).mockReturnValue({ ok: true, teamKey: "AII", executionMode: "github-actions" });
      const result = await setProjectExecutionModeTool(fakeContext("set_project_execution_mode"), {
        caller: serviceCaller({ grants: ["projects"] }), args: { teamKey: "AII", mode: "github-actions" },
      });
      expect(result.isError).toBeUndefined();
    });

    it.each(["action", "attemptId", "pipeline", "backend", "patch", "schedule", "paused", "issueId", "dispatchId"])("rejects unknown argument %s", (key) => {
      expect(SetProjectExecutionModeArgsSchema.safeParse({ teamKey: "AII", mode: "fly-machines", [key]: "x" }).success).toBe(false);
    });

    it("rejects a mode outside the two execution modes", () => {
      expect(SetProjectExecutionModeArgsSchema.safeParse({ teamKey: "AII", mode: "local-docker" }).success).toBe(false);
    });
  });

  describe("add_project", () => {
    it("has no separate pre-validation — a partial args object reaches upsertMappingAction through ctx.run, whose own 400 comes back verbatim", async () => {
      vi.mocked(getMappings).mockReturnValue({});
      (upsertMappingAction as ReturnType<typeof vi.fn>).mockReturnValue({ status: 400, body: { error: "teamKey, owner, and repo are required" } });
      const runCalls: RunCall[] = [];
      const result = await addProjectTool(fakeContext("add_project", runCalls), { caller: admin, args: { teamKey: "AII" } });
      expect(upsertMappingAction).toHaveBeenCalledWith({ teamKey: "AII" }, expect.any(Object), expect.any(Object));
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 400, body: { error: "teamKey, owner, and repo are required" } });
      // The structured refusal is additive; a save's 400 stays a plain answer (no isError).
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({
        refused: { status: 400, error: "teamKey, owner, and repo are required" },
      });
      expect(runCalls).toEqual([{
        name: "upsert-mapping",
        options: { maxRetryAttempts: 1 },
        result: { status: 400, body: { error: "teamKey, owner, and repo are required" } },
      }]);
    });

    it("on a full args set, calls upsertMappingAction and returns its success body verbatim", async () => {
      vi.mocked(getMappings).mockReturnValue({});
      const body = {
        teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main", syncJobId: 5,
        extraEnv: { SUPER_SECRET: "leak-me" },
      };
      (upsertMappingAction as ReturnType<typeof vi.fn>).mockReturnValue({ status: 202, body });
      const args = { teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main" };
      const runCalls: RunCall[] = [];
      const result = await addProjectTool(fakeContext("add_project", runCalls), { caller: admin, args });
      expect(upsertMappingAction).toHaveBeenCalledWith(args, expect.any(Object), expect.any(Object));
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 202, body });
      // Exactly the five fields: the body's extraEnv must not leave through the answer.
      expect(result.structuredContent).toEqual({
        teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main", syncJobId: 5,
      });
      expect(Object.keys(result.structuredContent!)).toEqual(["teamKey", "owner", "repo", "defaultBranch", "syncJobId"]);
      expect(JSON.stringify(result.structuredContent)).not.toContain("leak-me");
      expect(runCalls).toEqual([{
        name: "upsert-mapping",
        options: { maxRetryAttempts: 1 },
        result: { status: 202, body },
      }]);
    });

    it("passes the save's warnings through when the body has them", async () => {
      vi.mocked(getMappings).mockReturnValue({});
      const body = {
        teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main", syncJobId: 5,
        warnings: ["Project saved in legacy mode: resolution-failed"],
      };
      (upsertMappingAction as ReturnType<typeof vi.fn>).mockReturnValue({ status: 202, body });
      const result = await addProjectTool(fakeContext("add_project"), {
        caller: admin, args: { teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main" },
      });
      expect(result.structuredContent).toEqual({
        teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main", syncJobId: 5,
        warnings: ["Project saved in legacy mode: resolution-failed"],
      });
    });

    it("refuses a service caller's extraEnv before the step, saving nothing", async () => {
      (upsertMappingAction as ReturnType<typeof vi.fn>).mockClear();
      const runCalls: RunCall[] = [];
      const result = await addProjectTool(fakeContext("add_project", runCalls), {
        caller: serviceCaller({ grants: ["projects"] }),
        args: { teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main", extraEnv: { A: "1" } },
      });
      expect(result).toEqual({
        isError: true,
        structuredContent: { refused: { status: 400, error: "extra-env-not-allowed" } },
        content: [{ type: "text", text: "extra-env-not-allowed" }],
      });
      expect(upsertMappingAction).not.toHaveBeenCalled();
      expect(runCalls).toEqual([]);
    });

    it("refuses a service caller's empty extraEnv too", async () => {
      (upsertMappingAction as ReturnType<typeof vi.fn>).mockClear();
      const result = await addProjectTool(fakeContext("add_project"), {
        caller: serviceCaller({ grants: ["projects"] }),
        args: { teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main", extraEnv: {} },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ refused: { status: 400, error: "extra-env-not-allowed" } });
      expect(upsertMappingAction).not.toHaveBeenCalled();
    });

    it("lets an admin caller keep extraEnv, and keeps it out of the structured answer", async () => {
      vi.mocked(getMappings).mockReturnValue({});
      const body = {
        teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main", syncJobId: 5,
        extraEnv: { SUPER_SECRET: "leak-me" },
      };
      (upsertMappingAction as ReturnType<typeof vi.fn>).mockReturnValue({ status: 202, body });
      const args = { teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main", extraEnv: { SUPER_SECRET: "leak-me" } };
      const result = await addProjectTool(fakeContext("add_project"), { caller: admin, args });
      expect(upsertMappingAction).toHaveBeenCalledWith(args, expect.any(Object), expect.any(Object));
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({
        teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main", syncJobId: 5,
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain("leak-me");
    });

    it("refuses an existing project before the action, journals null, and changes nothing", async () => {
      (upsertMappingAction as ReturnType<typeof vi.fn>).mockClear();
      vi.mocked(mappingRowExists).mockReturnValueOnce(true);
      const runCalls: RunCall[] = [];
      const result = await addProjectTool(fakeContext("add_project", runCalls), { caller: admin, args: { teamKey: "AII" } });
      expect(result).toEqual({
        isError: true,
        structuredContent: { refused: { status: 409, error: "project-exists" } },
        content: [{ type: "text", text: "project-exists: AII. Use update_project_settings to change it." }],
      });
      expect(upsertMappingAction).not.toHaveBeenCalled();
      expect(runCalls).toEqual([{ name: "upsert-mapping", options: { maxRetryAttempts: 1 }, result: null }]);
    });

    it("audits teamKey only — never another argument value", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.mocked(getMappings).mockReturnValue({});
      (upsertMappingAction as ReturnType<typeof vi.fn>).mockReturnValue({
        status: 202, body: { teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main", syncJobId: 5 },
      });
      await addProjectTool(fakeContext("add_project"), {
        caller: { kind: "human", email: "admin@example.com", role: "admin", grants: [] },
        args: { teamKey: "AII", owner: "org", repo: "repo", defaultBranch: "main", extraEnv: { SUPER_SECRET: "leak-me" } },
      });
      expect(logSpy).toHaveBeenCalledWith(
        "[mcp] write tool=add_project actor=admin@example.com role=admin result=ok kind=human teamKey=AII",
      );
      const logged = logSpy.mock.calls.flat().join(" ");
      expect(logged).not.toContain("leak-me");
      logSpy.mockRestore();
    });

    it("audits teamKey=- without one, and teamKey=invalid for a value that could forge a line", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.mocked(getMappings).mockReturnValue({});
      (upsertMappingAction as ReturnType<typeof vi.fn>).mockReturnValue({ status: 400, body: { error: "x" } });
      const caller = { kind: "human", email: "admin@example.com", role: "admin", grants: [] } as const;
      await addProjectTool(fakeContext("add_project"), { caller, args: { owner: "org" } });
      await addProjectTool(fakeContext("add_project"), { caller, args: { teamKey: "AII\nforged", owner: "org" } });
      const lines = logSpy.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[mcp] write tool=add_project"));
      expect(lines).toEqual([
        "[mcp] write tool=add_project actor=admin@example.com role=admin result=ok kind=human teamKey=-",
        "[mcp] write tool=add_project actor=admin@example.com role=admin result=ok kind=human teamKey=invalid",
      ]);
      logSpy.mockRestore();
    });

    it("treats only stored rows as projects, so an inherited name such as constructor reaches the action", async () => {
      vi.mocked(getMappings).mockReturnValue({});
      (upsertMappingAction as ReturnType<typeof vi.fn>).mockReturnValue({ status: 202, body: { teamKey: "constructor", syncJobId: 6 } });
      const result = await addProjectTool(fakeContext("add_project"), {
        caller: admin, args: { teamKey: "constructor", owner: "org", repo: "repo", defaultBranch: "main" },
      });
      expect(result.isError).toBeUndefined();
      expect(upsertMappingAction).toHaveBeenCalledWith(
        { teamKey: "constructor", owner: "org", repo: "repo", defaultBranch: "main" },
        expect.any(Object),
        expect.any(Object),
      );
    });

    it("describes add as create-only, while update keeps the stored-value guidance", () => {
      expect(ADD_PROJECT_DESCRIPTION).toContain("Create a project mapping");
      expect(ADD_PROJECT_DESCRIPTION).toContain("project-exists");
      expect(ADD_PROJECT_DESCRIPTION).toContain("update_project_settings");
      for (const key of ["reviewers", "trustedReviewAuthors", "reviewProcess"] as const) {
        expect(addProjectArgsSchema.shape[key].description).not.toContain("Omit to keep the stored value");
        expect(UpdateProjectSettingsArgsSchema.shape.settings.shape[key].description).toContain("Omit to keep the stored value");
      }
    });

    // AII-720: the tool description promises "pass null to reset to the default" for
    // reviewers and the description upsertMappingAction (src/admin.ts) actually treats as
    // reset-on-null. The ingress runs this schema before the handler ever sees the call, so
    // a field the action accepts as null but the schema declares only .optional() is refused
    // as a 4xx before it reaches the mock above — safeParse against the exported schema is
    // what would have caught that (no live ingress needed).
    it("safeParse on the exported args schema accepts every documented null-reset field, and still rejects wrong shapes", () => {
      const nullResetArgs = {
        teamKey: "AII",
        owner: "org",
        repo: "repo",
        reviewers: null,
        trustedReviewAuthors: null,
        maxTurns: null,
        maxIterations: null,
        prDispatchBudget: null,
        maxJobMinutes: null,
        branchPrefix: null,
        skillsRepo: null,
        dependencyTokenScope: null,
        sensitiveAddPatterns: null,
        sensitiveAllowPatterns: null,
      };
      expect(addProjectArgsSchema.safeParse(nullResetArgs).success).toBe(true);

      expect(addProjectArgsSchema.safeParse({ teamKey: null, owner: "org", repo: "repo" }).success).toBe(false);
      expect(addProjectArgsSchema.safeParse({ teamKey: "AII", owner: "org", repo: "repo", reviewers: "x" }).success).toBe(false);
    });

    it("safeParse accepts the reviewProcess ids, null, and omission, and rejects github", () => {
      const base = { teamKey: "AII", owner: "org", repo: "repo" };
      for (const reviewProcess of ["claude-code-review", "ai-implement", null]) {
        expect(addProjectArgsSchema.safeParse({ ...base, reviewProcess }).success).toBe(true);
      }
      expect(addProjectArgsSchema.safeParse(base).success).toBe(true);
      expect(addProjectArgsSchema.safeParse({ ...base, reviewProcess: "github" }).success).toBe(false);
    });

    it("safeParse accepts a valid trustedReviewAuthors list and rejects a non-string entry", () => {
      expect(addProjectArgsSchema.safeParse({
        teamKey: "AII", owner: "org", repo: "repo",
        trustedReviewAuthors: ["codex-reviewer[bot]"],
      }).success).toBe(true);

      expect(addProjectArgsSchema.safeParse({
        teamKey: "AII", owner: "org", repo: "repo",
        trustedReviewAuthors: [123],
      }).success).toBe(false);
    });
  });

  describe("create_issue", () => {
    const team = makeMapping({ teamKey: "TEAM" });
    const answer = { identifier: "TEAM-1", url: "https://linear.app/issue/TEAM-1" };
    const success = () => vi.fn(async () => ({ id: "internal-id", ...answer }));

    afterEach(() => setProviderRegistry(null));

    function useProvider(provider: ReturnType<typeof makeProvider>): void {
      vi.mocked(getMappings).mockReturnValue({ TEAM: team });
      setProviderRegistry(makeRegistry({ provider }));
    }

    it("calls the provider once inside create-issue and answers only identifier and url", async () => {
      const createIssue = success();
      useProvider(makeProvider({ createIssue }));
      const runCalls: RunCall[] = [];
      const result = await createIssueTool(fakeContext("create_issue", runCalls), {
        caller: admin, args: { teamKey: "TEAM", title: "Title", body: "Body" },
      });
      expect(createIssue).toHaveBeenCalledTimes(1);
      expect(createIssue).toHaveBeenCalledWith("TEAM", { title: "Title", body: "Body" });
      expect(runCalls).toHaveLength(1);
      expect(runCalls[0].name).toBe("create-issue");
      expect(runCalls[0].options).toEqual({ maxRetryAttempts: 1 });
      // The step holds only these two fields, never the internal id.
      expect(runCalls[0].result).toEqual(answer);
      expect(Object.keys(runCalls[0].result as object)).toEqual(["identifier", "url"]);
      expect(result).toEqual({
        structuredContent: answer,
        content: [{ type: "text", text: JSON.stringify(answer) }],
      });
    });

    it("refuses an unknown teamKey before any step or provider call", async () => {
      vi.mocked(getMappings).mockReturnValue({});
      const provider = makeProvider({ createIssue: success() });
      setProviderRegistry(makeRegistry({ provider }));
      const runCalls: RunCall[] = [];
      const result = await createIssueTool(fakeContext("create_issue", runCalls), {
        caller: admin, args: { teamKey: "NOPE", title: "Title", body: "Body" },
      });
      expect(result).toEqual({
        isError: true,
        structuredContent: { refused: { status: 404, error: "mapping-not-found" } },
        content: [{ type: "text", text: "mapping-not-found" }],
      });
      expect(runCalls).toEqual([]);
      expect(provider.createIssue).not.toHaveBeenCalled();
    });

    it("refuses a Jira project before any step or provider call", async () => {
      vi.mocked(getMappings).mockReturnValue({
        JIRA: makeMapping({
          ticketingProvider: "jira",
          ticketingConfig: { kind: "jira", jql: "", repoFieldValue: null },
        }),
      });
      const provider = makeProvider({ createIssue: success() });
      setProviderRegistry(makeRegistry({ provider }));
      const runCalls: RunCall[] = [];
      const result = await createIssueTool(fakeContext("create_issue", runCalls), {
        caller: admin, args: { teamKey: "JIRA", title: "Title", body: "Body" },
      });
      expect(result).toEqual({
        isError: true,
        structuredContent: { refused: { status: 400, error: "tracker-not-supported" } },
        content: [{ type: "text", text: "tracker-not-supported" }],
      });
      expect(runCalls).toEqual([]);
      expect(provider.createIssue).not.toHaveBeenCalled();
    });

    it("answers isError with no structuredContent when the provider throws", async () => {
      useProvider(makeProvider({ createIssue: vi.fn(async () => { throw new Error("Linear issue creation failed"); }) }));
      const result = await createIssueTool(fakeContext("create_issue"), {
        caller: admin, args: { teamKey: "TEAM", title: "Title", body: "Body" },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe("create_issue failed: Linear issue creation failed");
      expect(result.structuredContent).toBeUndefined();
    });

    it("answers a label-case mismatch as a structured refusal returned from the step", async () => {
      const error = new PickupLabelCaseError("AI-Implement", "ai-implement");
      useProvider(makeProvider({ createIssue: vi.fn(async () => { throw error; }) }));
      const runCalls: RunCall[] = [];
      const result = await createIssueTool(fakeContext("create_issue", runCalls), {
        caller: admin, args: { teamKey: "TEAM", title: "Title", body: "Body" },
      });
      expect(runCalls).toHaveLength(1);
      expect(runCalls[0].result).toEqual({ refused: "pickup-label-case-mismatch", message: error.message });
      expect(result).toEqual({
        isError: true,
        structuredContent: { refused: { status: 409, error: "pickup-label-case-mismatch" } },
        content: [{ type: "text", text: `pickup-label-case-mismatch: ${error.message}` }],
      });
    });

    it("answers a refused label creation as a structured refusal returned from the step", async () => {
      const error = new LinearLabelWriteError(
        "AI-Implement", "TEAM", new LinearGraphQLError("issueLabelCreate", "not allowed to take action"),
      );
      useProvider(makeProvider({ createIssue: vi.fn(async () => { throw error; }) }));
      const runCalls: RunCall[] = [];
      const result = await createIssueTool(fakeContext("create_issue", runCalls), {
        caller: admin, args: { teamKey: "TEAM", title: "Title", body: "Body" },
      });
      expect(runCalls).toHaveLength(1);
      expect(runCalls[0].name).toBe("create-issue");
      expect(runCalls[0].options).toEqual({ maxRetryAttempts: 1 });
      expect(runCalls[0].result).toEqual({ refused: "label-write-refused", message: error.message });
      expect(result).toEqual({
        isError: true,
        structuredContent: { refused: { status: 409, error: "label-write-refused" } },
        content: [{ type: "text", text: 'label-write-refused: Linear refused to create label "AI-Implement" on team TEAM: not allowed to take action A possible cause: the Linear app is not a member of the team. Add the app to the team\'s members in Linear, then call again with a new Idempotency-Key. No issue was created.' }],
      });
    });

    it("reads a step journaled with only the refusal text as the label-case refusal", async () => {
      const error = new PickupLabelCaseError("AI-Implement", "ai-implement");
      useProvider(makeProvider());
      const ctx = fakeContext("create_issue");
      vi.spyOn(ctx, "run").mockImplementation((() => Promise.resolve({ refused: error.message })) as unknown as typeof ctx.run);
      const result = await createIssueTool(ctx, {
        caller: admin, args: { teamKey: "TEAM", title: "Title", body: "Body" },
      });
      expect(result).toEqual({
        isError: true,
        structuredContent: { refused: { status: 409, error: "pickup-label-case-mismatch" } },
        content: [{ type: "text", text: `pickup-label-case-mismatch: ${error.message}` }],
      });
    });

    it("answers isError when the project's provider has no createIssue", async () => {
      useProvider(makeProvider());
      const result = await createIssueTool(fakeContext("create_issue"), {
        caller: admin, args: { teamKey: "TEAM", title: "Title", body: "Body" },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/cannot create an issue/);
      expect(result.structuredContent).toBeUndefined();
    });

    it("audits the team key only, never the title or body, and writes a line break as invalid", async () => {
      useProvider(makeProvider({ createIssue: success() }));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      await createIssueTool(fakeContext("create_issue"), {
        caller: admin, args: { teamKey: "TEAM", title: "secret title", body: "secret body" },
      });
      vi.mocked(getMappings).mockReturnValue({});
      await createIssueTool(fakeContext("create_issue"), {
        caller: admin, args: { teamKey: "TEAM\nforged", title: "t", body: "" },
      });
      const lines = logSpy.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[mcp] write tool=create_issue"));
      logSpy.mockRestore();
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain("teamKey=TEAM");
      expect(lines[0]).not.toContain("secret title");
      expect(lines[0]).not.toContain("secret body");
      expect(lines[1]).toContain("teamKey=invalid");
    });

    it("strictly bounds its arguments", () => {
      const base = { teamKey: "TEAM", title: "Title", body: "" };
      expect(CreateIssueArgsSchema.safeParse(base).success).toBe(true);
      expect(CreateIssueArgsSchema.safeParse({ ...base, body: "x".repeat(20000) }).success).toBe(true);
      expect(CreateIssueArgsSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
      expect(CreateIssueArgsSchema.safeParse({ ...base, teamKey: "" }).success).toBe(false);
      expect(CreateIssueArgsSchema.safeParse({ ...base, teamKey: "x".repeat(65) }).success).toBe(false);
      expect(CreateIssueArgsSchema.safeParse({ ...base, title: "" }).success).toBe(false);
      expect(CreateIssueArgsSchema.safeParse({ ...base, title: "x".repeat(201) }).success).toBe(false);
      expect(CreateIssueArgsSchema.safeParse({ ...base, body: "x".repeat(20001) }).success).toBe(false);
    });
  });

  describe("update_project_settings", () => {
    it("journals one ctx.run with the team key, settings and dryRun, and returns the action's reply", async () => {
      vi.mocked(updateProjectSettingsAction).mockReturnValue({
        ok: true, teamKey: "AII", dryRun: false, changed: { maxTurns: { from: 12, to: 30 } },
      });
      const runCalls: RunCall[] = [];
      const result = await updateProjectSettingsTool(fakeContext("update_project_settings", runCalls), {
        caller: admin, args: { teamKey: "AII", settings: { maxTurns: 30 } },
      });
      expect(updateProjectSettingsAction).toHaveBeenCalledWith("AII", { maxTurns: 30 }, false, expect.any(Object), expect.any(Object));
      expect(JSON.parse(result.content[0].text)).toEqual({
        teamKey: "AII", dryRun: false, changed: { maxTurns: { from: 12, to: 30 } },
      });
      expect(result.structuredContent).toEqual(JSON.parse(result.content[0].text));
      expect(runCalls).toEqual([{
        name: "update-project-settings",
        options: { maxRetryAttempts: 1 },
        result: { ok: true, teamKey: "AII", dryRun: false, changed: { maxTurns: { from: 12, to: 30 } } },
      }]);
    });

    it.each([
      ["no-settings", 400, { ok: false, code: "no-settings" }],
      ["mapping-not-found", 404, { ok: false, code: "mapping-not-found" }],
    ] as const)("returns the bare refusal %s", async (text, status, result) => {
      vi.mocked(updateProjectSettingsAction).mockReturnValue(result);
      expect(await updateProjectSettingsTool(fakeContext("update_project_settings"), {
        caller: admin, args: { teamKey: "AII", settings: { maxTurns: 30 } },
      })).toEqual({
        isError: true,
        structuredContent: { refused: { status, error: text } },
        content: [{ type: "text", text }],
      });
    });

    it("returns the save's own message for a refused value", async () => {
      vi.mocked(updateProjectSettingsAction).mockReturnValue({ ok: false, code: "invalid", error: "CPUs must be a whole number of 1 or more." });
      expect(await updateProjectSettingsTool(fakeContext("update_project_settings"), {
        caller: admin, args: { teamKey: "AII", settings: { machineCpus: 0 } },
      })).toEqual({
        isError: true,
        structuredContent: { refused: { status: 400, error: "CPUs must be a whole number of 1 or more." } },
        content: [{ type: "text", text: "CPUs must be a whole number of 1 or more." }],
      });
    });

    it("prefixes a Fly refusal with fly-not-eligible", async () => {
      vi.mocked(updateProjectSettingsAction).mockReturnValue({
        ok: false, code: "fly-not-eligible", reason: "no Fly sessions app configured (FLY_SESSIONS_APP)",
      });
      expect(await updateProjectSettingsTool(fakeContext("update_project_settings"), {
        caller: admin, args: { teamKey: "AII", settings: { executionMode: "fly-machines" } },
      })).toEqual({
        isError: true,
        structuredContent: { refused: { status: 409, error: "fly-not-eligible" } },
        content: [{ type: "text", text: "fly-not-eligible: no Fly sessions app configured (FLY_SESSIONS_APP)" }],
      });
    });

    it("passes dryRun: true through and omits syncJobId when the action returns none", async () => {
      vi.mocked(updateProjectSettingsAction).mockReturnValue({
        ok: true, teamKey: "AII", dryRun: true, changed: { maxTurns: { from: 12, to: 30 } },
      });
      const result = await updateProjectSettingsTool(fakeContext("update_project_settings"), {
        caller: admin, args: { teamKey: "AII", settings: { maxTurns: 30 }, dryRun: true },
      });
      expect(updateProjectSettingsAction).toHaveBeenCalledWith("AII", { maxTurns: 30 }, true, expect.any(Object), expect.any(Object));
      expect(JSON.parse(result.content[0].text)).not.toHaveProperty("syncJobId");
      expect(JSON.parse(result.content[0].text).dryRun).toBe(true);
      expect(result.structuredContent).not.toHaveProperty("syncJobId");
      expect(result.structuredContent).toEqual(JSON.parse(result.content[0].text));
    });

    it("includes syncJobId when the action returns one", async () => {
      vi.mocked(updateProjectSettingsAction).mockReturnValue({
        ok: true, teamKey: "AII", dryRun: false,
        changed: { workflowFile: { from: "a.yml", to: "b.yml" } }, syncJobId: 17,
      });
      const result = await updateProjectSettingsTool(fakeContext("update_project_settings"), {
        caller: admin, args: { teamKey: "AII", settings: { workflowFile: "b.yml" } },
      });
      expect(JSON.parse(result.content[0].text)).toMatchObject({ syncJobId: 17 });
      expect(result.structuredContent).toEqual(JSON.parse(result.content[0].text));
    });

    it("audits the changed field names and dryRun, never an Extra Env name or value", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.mocked(updateProjectSettingsAction).mockReturnValue({
        ok: true, teamKey: "AII", dryRun: true, changed: { maxTurns: { from: 12, to: 30 } },
      });
      await updateProjectSettingsTool(fakeContext("update_project_settings"), {
        caller: { kind: "human", email: "admin@example.com", role: "admin", grants: [] },
        args: { teamKey: "AII", settings: { maxTurns: 30 }, dryRun: true },
      });
      expect(logSpy).toHaveBeenCalledWith(
        "[mcp] write tool=update_project_settings actor=admin@example.com role=admin result=ok kind=human teamKey=AII changed=maxTurns dryRun=true",
      );
      const logged = logSpy.mock.calls.flat().join(" ");
      expect(logged).not.toContain("SUPER_SECRET");
      expect(logged).not.toContain("leak-me");
      logSpy.mockRestore();
    });

    it("audits changed=none for a refused call", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.mocked(updateProjectSettingsAction).mockReturnValue({ ok: false, code: "no-settings" });
      await updateProjectSettingsTool(fakeContext("update_project_settings"), {
        caller: { kind: "human", email: "admin@example.com", role: "admin", grants: [] },
        args: { teamKey: "AII", settings: {} },
      });
      expect(logSpy).toHaveBeenCalledWith(
        "[mcp] write tool=update_project_settings actor=admin@example.com role=admin result=error kind=human teamKey=AII changed=none dryRun=false",
      );
      logSpy.mockRestore();
    });

    it("audits teamKey=invalid for a value that could forge a line", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.mocked(updateProjectSettingsAction).mockReturnValue({ ok: false, code: "mapping-not-found" });
      await updateProjectSettingsTool(fakeContext("update_project_settings"), {
        caller: { kind: "service", email: null, role: null, grants: ["projects"] },
        args: { teamKey: "AII\n[mcp] write tool=forged", settings: { maxTurns: 30 } },
      });
      expect(logSpy.mock.calls).toEqual([[
        "[mcp] write tool=update_project_settings actor=control-plane role=null result=error kind=service teamKey=invalid changed=none dryRun=false",
      ]]);
      logSpy.mockRestore();
    });

    it("refuses a caller without the admin role before the action runs", async () => {
      vi.mocked(updateProjectSettingsAction).mockClear();
      expect(await updateProjectSettingsTool(fakeContext("update_project_settings"), {
        caller: HUMAN_USER, args: { teamKey: "AII", settings: { maxTurns: 30 } },
      })).toEqual({ isError: true, content: [{ type: "text", text: "forbidden: update_project_settings requires the admin role" }] });
      expect(updateProjectSettingsAction).not.toHaveBeenCalled();
    });

    it("requires teamKey and settings at the schema level", () => {
      expect(UpdateProjectSettingsArgsSchema.safeParse({}).success).toBe(false);
      expect(UpdateProjectSettingsArgsSchema.safeParse({ teamKey: "AII" }).success).toBe(false);
      expect(UpdateProjectSettingsArgsSchema.safeParse({ settings: {} }).success).toBe(false);
      expect(UpdateProjectSettingsArgsSchema.safeParse({ teamKey: "AII", settings: {} }).success).toBe(true);
    });

    it("refuses unknown and excluded setting names rather than stripping them", () => {
      for (const settings of [
        { notASetting: 1 },
        { extraEnv: { A: "b" } },
        { owner: "org" },
        { repo: "repo" },
        { ticketingProvider: "jira" },
        { ticketingConfig: { kind: "jira" } },
      ]) {
        expect(UpdateProjectSettingsArgsSchema.safeParse({ teamKey: "AII", settings }).success, JSON.stringify(settings)).toBe(false);
      }
      expect(UpdateProjectSettingsArgsSchema.safeParse({ teamKey: "AII", settings: { maxTurns: 30 }, extra: 1 }).success).toBe(false);
    });

    it("accepts null to clear awsRegion and referenceRepos", () => {
      expect(UpdateProjectSettingsArgsSchema.safeParse({
        teamKey: "AII", settings: { awsRegion: null, referenceRepos: null },
      }).success).toBe(true);
    });
  });

  describe("trigger_workflow_sync", () => {
    it("returns an embedded 400 and never calls the action when teamKey is missing", async () => {
      const result = await triggerWorkflowSyncTool(fakeContext("trigger_workflow_sync"), { caller: admin, args: {} });
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 400, body: { error: "teamKey is required" } });
      expect(triggerWorkflowSyncAction).not.toHaveBeenCalled();
    });

    it("calls triggerWorkflowSyncAction through ctx.run with teamKey, returning its result verbatim", async () => {
      (triggerWorkflowSyncAction as ReturnType<typeof vi.fn>).mockReturnValue({ status: 202, body: { teamKey: "AII", syncJobId: 7 } });
      const runCalls: RunCall[] = [];
      const result = await triggerWorkflowSyncTool(fakeContext("trigger_workflow_sync", runCalls), { caller: admin, args: { teamKey: "AII" } });
      expect(triggerWorkflowSyncAction).toHaveBeenCalledWith(expect.any(Object), "AII");
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 202, body: { teamKey: "AII", syncJobId: 7 } });
      expect(runCalls).toEqual([{
        name: "trigger-workflow-sync",
        options: { maxRetryAttempts: 1 },
        result: { status: 202, body: { teamKey: "AII", syncJobId: 7 } },
      }]);
    });
  });

  describe("clear_dispatch_dedup", () => {
    it("returns an embedded 400 and never calls the action when issueId is missing", async () => {
      const result = await clearDispatchDedupTool(fakeContext("clear_dispatch_dedup"), { caller: admin, args: {} });
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 400, body: { error: "issueId is required" } });
      expect(clearDedupEntryAction).not.toHaveBeenCalled();
    });

    it("calls clearDedupEntryAction through ctx.run with issueId, returning its result verbatim", async () => {
      (clearDedupEntryAction as ReturnType<typeof vi.fn>).mockReturnValue({ status: 200, body: { deleted: true } });
      const runCalls: RunCall[] = [];
      const result = await clearDispatchDedupTool(fakeContext("clear_dispatch_dedup", runCalls), { caller: admin, args: { issueId: "uuid-1" } });
      expect(clearDedupEntryAction).toHaveBeenCalledWith("uuid-1");
      expect(JSON.parse(result.content[0].text)).toEqual({ status: 200, body: { deleted: true } });
      expect(runCalls).toEqual([{
        name: "clear-dedup-entry",
        options: { maxRetryAttempts: 1 },
        result: { status: 200, body: { deleted: true } },
      }]);
    });

    it("answers isError with the wrapper's standard wording when ctx.run rejects with a TerminalError", async () => {
      (clearDedupEntryAction as ReturnType<typeof vi.fn>).mockClear();
      const failingCtx = {
        request: () => ({ target: { handler: "clear_dispatch_dedup" } }),
        run: async () => {
          throw new restate.TerminalError("dedup delete rejected");
        },
      } as unknown as restate.Context;

      const result = await clearDispatchDedupTool(failingCtx, { caller: admin, args: { issueId: "uuid-1" } });

      expect(result).toEqual({
        isError: true,
        content: [{ type: "text", text: "clear_dispatch_dedup failed: dedup delete rejected" }],
      });
      expect(clearDedupEntryAction).not.toHaveBeenCalled();
    });
  });
});

// ---- AII-717, AII-2447: the retry policy lives once, inside tool(), and every tool gets it.
// Read off the handler function's own closed-over options isn't possible from outside the
// module, so this checks the source; tools.restate.test.ts reads Restate's own record.
describe("the tool retry policy (AII-2447)", () => {
  const TOOLS_SOURCE = readFileSync("src/restate/tools.ts", "utf8");

  it("tool() holds { maxAttempts: 1, onMaxAttempts: \"kill\" } once and passes it to the handler", () => {
    expect(TOOLS_SOURCE.match(/maxAttempts:\s*1/g)).toHaveLength(1);
    expect(TOOLS_SOURCE).toMatch(/const TOOL_RETRY_POLICY[^=]*=\s*\{\s*maxAttempts:\s*1,\s*onMaxAttempts:\s*"kill"\s*\}/);
    expect(TOOLS_SOURCE).toMatch(/retryPolicy:\s*TOOL_RETRY_POLICY,/);
  });

  it("no tool declares its own retryPolicy and ToolOptions has no such option", () => {
    expect(TOOLS_SOURCE.match(/retryPolicy/g)).toHaveLength(1);
  });
});

describe("add_project uses the registry the boot shares (AII-713 review)", () => {
  it("passes the registry given to setProviderRegistry() to upsertMappingAction, so its invalidate() reaches the real one", async () => {
    const registry = makeRegistry();
    setProviderRegistry(registry);
    try {
      vi.mocked(getMappings).mockReturnValue({});
      (upsertMappingAction as ReturnType<typeof vi.fn>).mockReturnValue({ status: 202, body: { teamKey: "AII" } });
      await addProjectTool(fakeContext("add_project"), { caller: SYSTEM_ADMIN, args: { teamKey: "AII", owner: "o", repo: "r", defaultBranch: "main" } });
      expect(upsertMappingAction).toHaveBeenLastCalledWith(expect.objectContaining({ teamKey: "AII" }), expect.anything(), registry);
    } finally {
      setProviderRegistry(null);
    }
  });
});

// ---- AII-1069: list_dispatch_reservations / release_dispatch_reservation.
describe("dispatch reservation tools (AII-1069)", () => {
  const admin: Caller = { kind: "human", email: "op@example.com", role: "admin", grants: [] };
  const parse = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text);
  let admission: typeof AdmissionModule;
  let log: typeof LogModule;
  let inFlight: typeof InFlightModule;
  let tools: typeof ToolsModule;
  let issues = 0;

  beforeEach(async () => {
    ({ admission, log, inFlight, tools } = (await testDb({
      modules: {
        admission: () => import("../dispatch-admission.js"),
        log: () => import("../log.js"),
        inFlight: () => import("../in-flight-work.js"),
        tools: () => import("../restate/tools.js"),
      },
    })).modules);
    issues = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // A GitHub Actions planning reservation for a new issue, owned as dispatchPlanning (Legacy) or PlanningRun's reserve (Restate) owns it.
  // With a job status, the row launchPlanningRun writes once the run is dispatched.
  async function hold(owner: "legacy" | "restate" = "legacy", jobStatus?: "running" | "completed") {
    const n = ++issues;
    const dispatchId = crypto.randomUUID();
    const decision = admission.acquire({
      dispatchId,
      mappingKey: "AII",
      scope: { kind: "issue", issueScope: "AII", issueId: `issue-${n}` },
      kind: "planning",
      backend: "github-actions",
      lifecycleOwner: owner === "legacy" ? { kind: "legacy" } : { kind: "restate", attemptId: dispatchId },
      cap: 100,
    });
    if (!decision.ok) throw new Error("acquire failed");
    if (jobStatus) {
      const id = log.appendLog(makeAppendLogEntry({ issueId: `issue-${n}`, issueIdentifier: `AII-${n}`, teamKey: "AII", dispatchId, admissionGeneration: decision.record.generation, phase: "planning" }));
      if (jobStatus === "completed") log.updateJobStatus(id, "completed", "success");
    }
    return dispatchId;
  }
  const heldNow = async (dispatchId: string) => admission.read(dispatchId)?.releasedAt === null;
  const runnerJobCount = async () => inFlight.getInFlightWork().find((w) => w.kind === "runner-job")?.count ?? 0;

  it("lists held rows and not released ones, for a user caller", async () => {
    const held = await hold("legacy", "running");
    const gone = await hold();
    admission.releaseByDispatchId(gone, "finalized");
    const result = await tools.listDispatchReservationsTool(fakeContext("list_dispatch_reservations"), { caller: HUMAN_USER, args: {} });
    const rows = parse(result) as Array<Record<string, unknown>>;
    const row = rows.find((r) => r.dispatchId === held);
    expect(row).toMatchObject({ team: "AII", issueIdentifier: "AII-1", phase: "planning", backend: "github-actions", lifecycleOwner: "legacy", jobStatus: "dispatched", jobConclusion: null });
    expect(typeof row?.ageSeconds).toBe("number");
    expect(rows.some((r) => r.dispatchId === gone)).toBe(false);
  });

  it("refuses a user caller as forbidden and leaves the row held", async () => {
    const id = await hold();
    const result = await tools.releaseDispatchReservationTool(fakeContext("release_dispatch_reservation"), { caller: HUMAN_USER, args: { dispatchId: id, force: true } });
    expect(result.content[0].text).toBe("forbidden: release_dispatch_reservation requires the admin role");
    expect(await heldNow(id)).toBe(true);
  });

  it("refuses a row whose job is terminal without force, naming the status, and the row stays held", async () => {
    const id = await hold("restate", "completed");
    tools.setAdmissionTerminationCheck(async () => false);
    const before = await runnerJobCount();
    const result = await tools.releaseDispatchReservationTool(fakeContext("release_dispatch_reservation"), { caller: admin, args: { dispatchId: id } });
    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({ status: "refused", dispatchId: id });
    expect(parse(result).reason).toMatch(/completed/);
    expect(parse(result).reason).toMatch(/force/);
    expect(await heldNow(id)).toBe(true);
    expect(await runnerJobCount()).toBe(before);
  });

  it("refuses without force while the run executes, then releases with force", async () => {
    const id = await hold("legacy", "running");
    tools.setAdmissionTerminationCheck(async () => false);
    const refused = await tools.releaseDispatchReservationTool(fakeContext("release_dispatch_reservation"), { caller: admin, args: { dispatchId: id } });
    expect(refused.isError).toBe(true);
    expect(parse(refused)).toMatchObject({ status: "refused", dispatchId: id });
    expect(parse(refused).reason).toMatch(/force/);
    expect(await heldNow(id)).toBe(true);

    const forced = await tools.releaseDispatchReservationTool(fakeContext("release_dispatch_reservation"), { caller: admin, args: { dispatchId: id, force: true } });
    expect(parse(forced)).toMatchObject({ status: "released", forced: true, basis: "forced" });
    expect(await heldNow(id)).toBe(false);
  });

  it("releases without force when the backend run is confirmed ended", async () => {
    const id = await hold("legacy", "running");
    tools.setAdmissionTerminationCheck(async (c) => c.dispatchId === id);
    const result = await tools.releaseDispatchReservationTool(fakeContext("release_dispatch_reservation"), { caller: admin, args: { dispatchId: id } });
    expect(parse(result)).toMatchObject({ status: "released", basis: "backend_confirmed" });
  });

  it("answers nothing_to_release for an unknown or already released id", async () => {
    const id = await hold();
    await tools.releaseDispatchReservationTool(fakeContext("release_dispatch_reservation"), { caller: admin, args: { dispatchId: id, force: true } });
    for (const dispatchId of [id, "no-such-dispatch"]) {
      const result = await tools.releaseDispatchReservationTool(fakeContext("release_dispatch_reservation"), { caller: admin, args: { dispatchId, force: true } });
      expect(result.isError).toBeUndefined();
      expect(parse(result)).toEqual({ status: "nothing_to_release", dispatchId });
    }
  });

  it("writes one audit line naming actor, dispatch id, owner and force", async () => {
    const id = await hold("restate");
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    await tools.releaseDispatchReservationTool(fakeContext("release_dispatch_reservation"), { caller: admin, args: { dispatchId: id, force: true } });
    const lines = consoleLog.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[mcp] write tool=release_dispatch_reservation"));
    expect(lines).toEqual([
      `[mcp] write tool=release_dispatch_reservation actor=op@example.com role=admin result=ok kind=human dispatch=${id} owner=restate:${id} force=true`,
    ]);
  });
});

describe("set_fly_machine_profile / get_kg_status flyMachine (AII-1130)", () => {
  // A stand-in for the FlyMachineProfile object that runs the real merge/validation.
  const store: { current: FlyMachineProfileConfig | null } = { current: null };
  const setKeys: string[] = [];
  const profileClient = (key: string) => ({
    get: async () => ({ config: store.current ?? { ...FLY_MACHINE_PROFILE_DEFAULTS["kg-refresh"] }, source: store.current ? "profile" : "default" }),
    set: async (patch: Partial<FlyMachineProfileConfig>) => {
      setKeys.push(key);
      store.current = mergeProfile(store.current ?? FLY_MACHINE_PROFILE_DEFAULTS["kg-refresh"], patch);
      return { config: store.current, source: "profile" };
    },
  });
  const ctxFor = (name: string) => ({
    ...fakeContext(name),
    objectClient: (_def: unknown, key: string) => profileClient(key),
  }) as unknown as restate.Context;

  beforeEach(() => {
    store.current = null;
    setKeys.length = 0;
    setKgRefreshToolDeps(kgToolDeps());
  });
  afterEach(() => setKgRefreshToolDeps(null));

  const call = async (args: Record<string, unknown>, caller: Caller = SYSTEM_ADMIN) =>
    JSON.parse((await setFlyMachineProfileTool(ctxFor("set_fly_machine_profile"), { caller, args: { pipeline: "kg-refresh", ...args } })).content[0].text);

  it("sets on the pipeline's key and returns the object's answer", async () => {
    const res = await call({ memoryMb: 4096 });
    expect(setKeys).toEqual(["kg-refresh"]);
    expect(res).toEqual({ config: { cpuKind: "performance", cpus: 2, memoryMb: 4096, idleTimeoutMs: FLY_MACHINE_PROFILE_DEFAULTS["kg-refresh"].idleTimeoutMs }, source: "profile" });
  });

  it.each([
    [{ cpus: 3 }, "cpus"],
    [{ memoryMb: 100 }, "memoryMb"],
    [{ memoryMb: 70000 }, "memoryMb"],
  ])("answers 400 naming %s from the object's rejection", async (args, field) => {
    const res = await call(args);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain(field);
  });

  it("refuses a user caller", async () => {
    const result = await setFlyMachineProfileTool(ctxFor("set_fly_machine_profile"), { caller: HUMAN_USER, args: { pipeline: "kg-refresh", cpus: 2 } });
    expect(result.content[0].text).toBe("forbidden: set_fly_machine_profile requires the admin role");
    expect(setKeys).toEqual([]);
  });

  it("get_kg_status reports flyMachine as the profile's config and source", async () => {
    await call({ memoryMb: 4096 });
    const ctx = {
      ...fakeContext("get_kg_status"),
      objectClient: (def: { name: string }, key: string) =>
        def.name === "FlyMachineProfile" ? profileClient(key) : { status: async () => null, get: async () => ({ config: { jobTimeoutMinutes: 240 }, source: "default" }) },
    } as unknown as restate.Context;
    const status = JSON.parse((await getKgStatusTool(ctx, { caller: SYSTEM_ADMIN, args: {} })).content[0].text);
    expect(status.flyMachine).toEqual({
      cpuKind: "performance", cpus: 2, memoryMb: 4096, idleTimeoutMs: FLY_MACHINE_PROFILE_DEFAULTS["kg-refresh"].idleTimeoutMs, source: "profile",
    });
  });

  it("get_kg_status reports executionMode with the effective backend, its source and the setting", async () => {
    const ctx = {
      ...fakeContext("get_kg_status"),
      objectClient: (def: { name: string }, key: string) =>
        def.name === "FlyMachineProfile" ? profileClient(key) : { status: async () => null, get: async () => ({ config: { jobTimeoutMinutes: 240 }, source: "default" }) },
    } as unknown as restate.Context;
    const status = JSON.parse((await getKgStatusTool(ctx, { caller: SYSTEM_ADMIN, args: {} })).content[0].text);
    expect(status.executionMode).toMatchObject({ effective: expect.any(String), source: expect.any(String), setting: expect.any(String) });
    expect(status.runProfile.backend).toBe(status.executionMode.effective);
  });
});

describe("list_job_accounting (AII-1564)", () => {
  let log: typeof LogModule;
  let tools: typeof ToolsModule;

  beforeEach(async () => {
    ({ log, tools } = (await testDb({
      modules: { log: () => import("../log.js"), tools: () => import("../restate/tools.js") },
    })).modules);
  });

  it("lets the service caller and a user page the finished jobs", async () => {
    const id = log.appendLog({ issueId: "i", dispatchId: "00000000-0000-4000-8000-0000000000d1" });
    const done = Date.now() - 3600_000;
    log.updateJobStatus(id, "completed", "success", null);
    (await import("../dedup.js")).getDb().prepare("UPDATE dispatch_log SET completed_at = ?").run(done);
    (await import("../dedup.js")).getDb().prepare("UPDATE dispatch_log SET changed_at = ?").run(done);
    for (const caller of [serviceCaller(), { kind: "human", email: "u@example.com", role: "user", grants: [] } as Caller]) {
      const res = await tools.listJobAccountingTool(fakeContext("list_job_accounting"), { caller, args: {} });
      expect(res.isError).toBeUndefined();
      const page = JSON.parse(res.content[0].text);
      expect(page.records.map((r: { dispatchId: string }) => r.dispatchId)).toEqual(["00000000-0000-4000-8000-0000000000d1"]);
      expect(page.oldestRetainedCompletedAt).toBe(done);
    }
  });
});

describe("list_open_pulls (AII-1964)", () => {
  afterEach(() => vi.restoreAllMocks());
  let api: typeof import("../open-pulls.js");
  let tools: typeof ToolsModule;
  let github: typeof import("../github.js");

  beforeEach(async () => {
    ({ modules: { api, tools, github } } = await testDb({
      modules: {
        api: () => import("../open-pulls.js"),
        tools: () => import("../restate/tools.js"),
        github: () => import("../github.js"),
      },
    }));
    vi.mocked(getMappings).mockReturnValue({ APP: makeMapping({ owner: "acme", repo: "app" }) });
    api.clearOpenPullsCache();
    const auth = await import("../github-app-auth.js");
    vi.spyOn(auth, "getInstallationToken").mockResolvedValue("token");
  });

  it.each([false, true])("returns a top-level array (populated: %s) inside the named step", async (populated) => {
    const reader = vi.spyOn(github, "listAllOpenPullRequests").mockResolvedValue(populated ? [{
      number: 42, url: "https://github.com/acme/app/pull/42", head: "work",
      base: "main", headSha: "sha", author: null, draft: false, title: "Title", createdAt: 123,
    }] : []);
    let insideStep = false;
    const read = api.listOpenPulls;
    vi.spyOn(api, "listOpenPulls").mockImplementation(() => {
      expect(insideStep).toBe(true);
      return read();
    });
    const calls: RunCall[] = [];
    const ctx = fakeContext("list_open_pulls", calls);
    const run = ctx.run;
    ctx.run = ((name: string, action: () => unknown, options: Parameters<typeof run>[2]) => {
      insideStep = true;
      return run(name, action, options);
    }) as typeof ctx.run;
    const result = await tools.listOpenPullsTool(ctx, { caller: HUMAN_USER, args: {} });
    expect(result.isError).toBeUndefined();
    const entries = JSON.parse(result.content[0].text);
    expect(Array.isArray(entries)).toBe(true);
    expect(entries).toHaveLength(populated ? 1 : 0);
    if (populated) expect(entries[0]).toMatchObject({ repo: "acme/app", pr: { number: 42 } });
    expect(reader).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([{ name: "list-open-pulls", options: { maxRetryAttempts: 1 }, result: entries }]);
  });

  it("uses a recorded step result without reading the cache or GitHub again", async () => {
    const reader = vi.spyOn(api, "listOpenPulls");
    const recorded = [{ repo: "recorded/app" }];
    const run = vi.fn(async () => recorded);
    const ctx = { ...fakeContext("list_open_pulls"), run } as unknown as restate.Context;
    const result = await tools.listOpenPullsTool(ctx, { caller: HUMAN_USER, args: {} });
    expect(JSON.parse(result.content[0].text)).toEqual(recorded);
    expect(run).toHaveBeenCalledWith("list-open-pulls", expect.any(Function), { maxRetryAttempts: 1 });
    expect(reader).not.toHaveBeenCalled();
  });

  it.each(["credential", "GitHub"])("surfaces a %s failure as a named tool error with bounded retries", async (source) => {
    const detail = `${source} unavailable`;
    if (source === "credential") {
      const auth = await import("../github-app-auth.js");
      vi.mocked(auth.getInstallationToken).mockRejectedValue(new Error(detail));
    } else {
      vi.spyOn(github, "listAllOpenPullRequests").mockRejectedValue(new Error(detail));
    }
    const ctx = fakeContext("list_open_pulls");
    const run = vi.spyOn(ctx, "run");
    const result = await tools.listOpenPullsTool(ctx, { caller: HUMAN_USER, args: {} });
    expect(run).toHaveBeenCalledWith("list-open-pulls", expect.any(Function), { maxRetryAttempts: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("list_open_pulls");
    expect(result.content[0].text).toContain(detail);
  });
});


describe("list_issue_statuses (AII-1966)", () => {
  let tools: typeof ToolsModule;
  let api: typeof import("../issue-statuses.js");

  beforeEach(async () => {
    ({ modules: { tools, api } } = await testDb({
      modules: {
        tools: () => import("../restate/tools.js"),
        api: () => import("../issue-statuses.js"),
      },
    }));
    api.clearIssueStatusesCache();
  });

  afterEach(() => {
    tools.setProviderRegistry(null);
    api.clearIssueStatusesCache();
    vi.restoreAllMocks();
  });

  it("returns a populated top-level array through the shared registry inside the named step", async () => {
    const mapping = makeMapping();
    vi.mocked(getMappings).mockReturnValue({ APP: mapping });
    let insideStep = false;
    const reader = vi.fn(async () => {
      expect(insideStep).toBe(true);
      return [{
        id: "internal", identifier: "APP-1", title: "Issue", url: null,
        state: "ready" as const, phase: null, labels: [], workflowState: null, updatedAt: 123,
      }];
    });
    const registry = makeRegistry({ provider: makeProvider({ listIssueStatuses: reader }) });
    const providerFor = vi.spyOn(registry, "forMapping");
    tools.setProviderRegistry(registry);
    const calls: RunCall[] = [];
    const ctx = fakeContext("list_issue_statuses", calls);
    const run = ctx.run;
    ctx.run = ((name: string, action: () => unknown, options: Parameters<typeof run>[2]) => {
      insideStep = true;
      return run(name, action, options);
    }) as typeof ctx.run;
    const result = await tools.listIssueStatusesTool(ctx, { caller: HUMAN_USER, args: {} });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual([{
      teamKey: "APP", tracker: mapping.ticketingConfig.kind,
      issue: { identifier: "APP-1", title: "Issue", url: null },
      state: "ready", phase: null, raw: { labels: [], workflowState: null }, changedAt: 123,
    }]);
    const providerMapping = { ...mapping, teamKey: "APP" };
    expect(providerFor).toHaveBeenCalledWith(providerMapping);
    expect(reader).toHaveBeenCalledWith(providerMapping);
    expect(mapping.teamKey).toBeUndefined();
    expect(calls).toEqual([{ name: "list-issue-statuses", options: { maxRetryAttempts: 1 }, result: JSON.parse(result.content[0].text) }]);
  });

  it("returns an empty array successfully when there are no mappings", async () => {
    vi.mocked(getMappings).mockReturnValue({});
    const result = await tools.listIssueStatusesTool(fakeContext("list_issue_statuses"), { caller: HUMAN_USER, args: {} });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual([]);
  });

  it.each(["resolution", "unsupported", "read"])("surfaces a provider %s failure as a named tool error with bounded retries", async (failure) => {
    vi.mocked(getMappings).mockReturnValue({ APP: makeMapping() });
    const registry = makeRegistry({ provider: makeProvider({
      listIssueStatuses: failure === "unsupported" ? undefined : vi.fn().mockRejectedValue(new Error("tracker unavailable")),
    }) });
    if (failure === "resolution") vi.spyOn(registry, "forMapping").mockImplementation(() => { throw new Error("provider unavailable"); });
    tools.setProviderRegistry(registry);
    const ctx = fakeContext("list_issue_statuses");
    const run = vi.spyOn(ctx, "run");
    const result = await tools.listIssueStatusesTool(ctx, { caller: HUMAN_USER, args: {} });
    expect(run).toHaveBeenCalledWith("list-issue-statuses", expect.any(Function), { maxRetryAttempts: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("list_issue_statuses");
    expect(result.content[0].text).toContain(failure === "resolution" ? "provider unavailable" : failure === "unsupported" ? "cannot list issue statuses" : "tracker unavailable");
  });
});


it("add_project accepts CPU kinds without defaulting omitted input", () => {
  const base = { teamKey: "AII", owner: "org", repo: "repo" };
  for (const machineCpuKind of ["shared", "performance"]) {
    expect(addProjectArgsSchema.safeParse({ ...base, machineCpuKind }).success).toBe(true);
  }
  expect(addProjectArgsSchema.safeParse({ ...base, machineCpuKind: "invalid" }).success).toBe(false);
  expect(addProjectArgsSchema.parse(base)).not.toHaveProperty("machineCpuKind");
});

describe("model administration tools", () => {
  const account = { profileId: "openrouter", identity: "operator", agent: "claude", provider: "openrouter", authMode: "openrouter-api-key" };

  it.each(["key", "apiKey", "credentialRef", "status", "unexpected"])("rejects extra account field %s", (field) => {
    expect(AddModelAccountArgsSchema.safeParse({ ...account, [field]: "secret" }).success).toBe(false);
  });

  it("rejects unknown stages and fields", () => {
    expect(SetProjectStageArgsSchema.safeParse({ teamKey: "AII", stage: "unknown" }).success).toBe(false);
    expect(SetProjectStageArgsSchema.safeParse({ teamKey: "AII", stage: "review", key: "secret" }).success).toBe(false);
    expect(SetProjectStageArgsSchema.safeParse({ teamKey: "AII", stage: "implementation", fallbackAccountProfileId: "acct" }).success).toBe(true);
    expect(SetProjectStageArgsSchema.safeParse({ teamKey: "AII", stage: "implementation", fallbackAccountProfileId: null }).success).toBe(true);
    expect(SetProjectStageArgsSchema.safeParse({ teamKey: "AII", stage: "implementation", fallbackAccountProfileId: 1 }).success).toBe(false);
  });

  it("accepts an optional stage on the A/B test share and refuses an unknown one", () => {
    expect(SetAbTestShareArgsSchema.safeParse({ teamKey: "AII", every: 4 }).success).toBe(true);
    expect(SetAbTestShareArgsSchema.safeParse({ teamKey: "AII", every: 4, stage: "review" }).success).toBe(true);
    expect(SetAbTestShareArgsSchema.safeParse({ teamKey: "AII", every: 4, stage: "unknown" }).success).toBe(false);
    expect(SetAbTestShareArgsSchema.safeParse({ teamKey: "AII", every: 4, extra: true }).success).toBe(false);
  });

  it("forbids user callers before journaling", async () => {
    const calls: RunCall[] = [];
    const results = [
      await addModelAccountTool(fakeContext("add_model_account", calls), { caller: HUMAN_USER, args: account }),
      await setProjectStageTool(fakeContext("set_project_stage", calls), {
        caller: HUMAN_USER, args: { teamKey: "AII", stage: "implementation" },
      }),
    ];
    for (const result of results) {
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("forbidden");
    }
    expect(calls).toEqual([]);
  });

  it("creates active profiles and shares duplicate and combination refusals", async () => {
    await testDb();
    const admin = await vi.importActual<typeof import("../admin.js")>("../admin.js");
    const store = await import("../agent-config-store.js");
    const created = admin.createModelAccountAction(account, {});
    expect(created.status).toBe(201);
    expect(store.getAccountProfile(account.profileId)?.status).toBe("active");
    expect(created.body.profileStatus).toBe("active");
    expect(admin.createModelAccountAction(account, {}).status).toBe(409);
    expect(admin.createModelAccountAction({ ...account, profileId: "bad", authMode: "bedrock" }, {}).status).toBe(400);
  });

  it("overlays only one stage and preserves legacy mode", async () => {
    await testDb();
    vi.mocked(getMappings).mockReturnValue({ AII: makeMapping() });
    const admin = await vi.importActual<typeof import("../admin.js")>("../admin.js");
    const store = await import("../agent-config-store.js");
    const before = store.setProjectStageConfig("AII", {
      version: 1, mode: "legacy", stages: {
        planning: { model: "planning" }, implementation: { model: "old" }, review: { model: "review" },
      },
    }, "seed");
    const result = await admin.putProjectAgentConfigAction("AII", {}, "operator", {
      stages: { implementation: { model: "new", fallbackModel: null, fallbackAccountProfileId: null, abTest: true } },
    });
    expect(result.status).toBe(200);
    const after = store.getProjectStageConfig("AII")!;
    expect(after.config.mode).toBe(before.config.mode);
    expect(after.config.stages?.planning).toEqual(before.config.stages?.planning);
    expect(after.config.stages?.review).toEqual(before.config.stages?.review);
    expect(after.config.stages?.implementation).toMatchObject({ model: "new", fallbackModel: null, fallbackAccountProfileId: null, abTest: true });
    expect((await admin.putProjectAgentConfigAction("missing", {}, null, {})).status).toBe(404);
    expect((await admin.putProjectAgentConfigAction("AII", {}, null, { stages: { unknown: {} } })).status).toBe(400);
  });
});

describe("model tools shared action dispatch", () => {
  it("journals once, forwards actor, and returns shared refusals", async () => {
    const admin = await import("../admin.js");
    const calls: RunCall[] = [];
    vi.mocked(admin.putProjectAgentConfigAction).mockResolvedValue({
      status: 409, body: { code: "stale_inputs" },
    });
    const result = await setProjectStageTool(fakeContext("set_project_stage", calls), {
      caller: SYSTEM_ADMIN, args: { teamKey: "AII", stage: "implementation", model: "open/model", accountProfileId: null },
    });
    expect(calls).toHaveLength(1);
    expect(admin.putProjectAgentConfigAction).toHaveBeenCalledWith("AII", expect.any(Object), "system", {
      stages: { implementation: { model: "open/model", accountProfileId: null } },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("stale_inputs");
    // `code` is copied without an `error`: the two fields are independently optional.
    expect(result.structuredContent).toEqual({ refused: { status: 409, code: "stale_inputs" } });
    vi.mocked(admin.createModelAccountAction).mockReturnValue({ status: 201, body: { profileStatus: "active" } });
    const accountCalls: RunCall[] = [];
    const created = await addModelAccountTool(fakeContext("add_model_account", accountCalls), {
      caller: SYSTEM_ADMIN, args: { profileId: "router", identity: "operator", agent: "claude", provider: "openrouter", authMode: "openrouter-api-key" },
    });
    expect(accountCalls).toHaveLength(1);
    expect(JSON.parse(created.content[0].text)).toEqual({ profileStatus: "active" });
    expect(created.structuredContent).toEqual({ profileStatus: "active" });
  });

  it("names each write target in the audit line and never the entry", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const entry = { contextTokens: 1000000, body: { provider: { only: ["cohere/fp8"] } } };
      await setProjectStageTool(fakeContext("set_project_stage"), {
        caller: HUMAN_USER, args: { teamKey: "AII", stage: "implementation" },
      });
      await setAbTestShareTool(fakeContext("set_ab_test_share"), {
        caller: HUMAN_USER, args: { teamKey: "AII", every: 4 },
      });
      await setAbTestShareTool(fakeContext("set_ab_test_share"), {
        caller: HUMAN_USER, args: { teamKey: "AII", every: 5, stage: "review" },
      });
      await setModelSettingsTool(fakeContext("set_model_settings"), {
        caller: HUMAN_USER, args: { backend: "fly-machines", model: "open/model", entry },
      });
      const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[mcp] write"));
      expect(lines.some((line) => line.includes("tool=set_project_stage") && line.includes("teamKey=AII stage=implementation"))).toBe(true);
      const shareLines = lines.filter((line) => line.includes("tool=set_ab_test_share"));
      // A save with no stage has no ` stage=`; a save with a stage names it.
      expect(shareLines.some((line) => line.includes("teamKey=AII every=4") && !line.includes(" stage="))).toBe(true);
      expect(shareLines.some((line) => line.includes("teamKey=AII every=5 stage=review"))).toBe(true);
      expect(lines.some((line) => line.includes("tool=set_model_settings") && line.includes("backend=fly-machines model=open/model"))).toBe(true);
      for (const line of lines) {
        expect(line).not.toContain("contextTokens");
        expect(line).not.toContain("provider");
      }
    } finally { log.mockRestore(); }
  });

  it("writes invalid for a caller value that could forge an audit line", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      for (const teamKey of ["AII forged", "AII\nforged", "x".repeat(201)]) {
        await setProjectStageTool(fakeContext("set_project_stage"), {
          caller: HUMAN_USER, args: { teamKey, stage: "implementation" },
        });
      }
      for (const model of ["open model", "open\nmodel", "x".repeat(201)]) {
        await setModelSettingsTool(fakeContext("set_model_settings"), {
          caller: HUMAN_USER, args: { backend: "fly-machines", model, entry: { contextTokens: 1 } },
        });
      }
      for (const teamKey of ["AII forged", "AII\nforged", "x".repeat(201)]) {
        await setProjectAgentModeTool(fakeContext("set_project_agent_mode"), {
          caller: HUMAN_USER, args: { teamKey, mode: "configured" },
        });
        await setProjectExecutionModeTool(fakeContext("set_project_execution_mode"), {
          caller: HUMAN_USER, args: { teamKey, mode: "fly-machines" },
        });
      }
      const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[mcp] write"));
      const agentModeLines = lines.filter((line) => line.includes("tool=set_project_agent_mode"));
      expect(agentModeLines).toHaveLength(3);
      for (const line of agentModeLines) expect(line).toContain("teamKey=invalid mode=configured");
      const executionModeLines = lines.filter((line) => line.includes("tool=set_project_execution_mode"));
      expect(executionModeLines).toHaveLength(3);
      for (const line of executionModeLines) expect(line).toContain("teamKey=invalid mode=fly-machines");
      expect(lines.filter((line) => line.includes("tool=set_project_stage")))
        .toHaveLength(3);
      for (const line of lines.filter((line) => line.includes("tool=set_project_stage"))) {
        expect(line).toContain("teamKey=invalid stage=implementation");
      }
      for (const line of lines.filter((line) => line.includes("tool=set_model_settings"))) {
        expect(line).toContain("backend=fly-machines model=invalid");
      }
    } finally { log.mockRestore(); }
  });

  it("preserves configured state on readiness and stale-input refusals", async () => {
    await testDb();
    vi.mocked(getMappings).mockReturnValue({ AII: makeMapping() });
    const admin = await vi.importActual<typeof import("../admin.js")>("../admin.js");
    const store = await import("../agent-config-store.js");
    store.saveAccountProfileRevision(makeStageAgentProfile());
    store.setOrchestratorDefaults(makeStageAgentDefaults());
    const before = store.setProjectStageConfig("AII", { version: 1, mode: "configured" }, "seed");
    const unavailable = await admin.putProjectAgentConfigAction("AII", {}, null, { stages: { implementation: {} } });
    expect(unavailable.body.code).toBe("readiness_unavailable");
    const deps = { agentConfig: {
      credentials: {},
      inspectReadiness: vi.fn().mockResolvedValue({ status: "not-ready", code: "runner_incompatible" }),
    } } as unknown as import("../admin.js").AdminDeps;
    expect((await admin.putProjectAgentConfigAction("AII", deps, null, { stages: { implementation: {} } })).body.code).toBe("runner_incompatible");
    vi.mocked(deps.agentConfig!.inspectReadiness).mockImplementation(async () => {
      store.setOrchestratorDefaults(makeStageAgentDefaults());
      return { status: "ready" } as Awaited<ReturnType<NonNullable<typeof deps.agentConfig>["inspectReadiness"]>>;
    });
    expect((await admin.putProjectAgentConfigAction("AII", deps, null, { stages: { implementation: {} } })).body.code).toBe("stale_inputs");
    expect(store.getProjectStageConfig("AII")?.configRevisionId).toBe(before.configRevisionId);
  });
});

// Exercise the SDK's actual input deserializer, rather than bypassing it by calling
// the transposed handler directly. This also checks strict refusals precede ctx.run.
function invokeModelTool(handler: Function, name: string, args: unknown, calls: RunCall[] = [], caller: Caller = SYSTEM_ADMIN) {
  const wrapper = Object.getOwnPropertySymbols(handler)
    .map(symbol => (handler as unknown as Record<symbol, unknown>)[symbol])
    .find(value => typeof value === "object" && value !== null && "invoke" in value) as {
      invoke(ctx: restate.Context, bytes: Uint8Array): Promise<Uint8Array>;
    };
  return wrapper.invoke(fakeContext(name, calls), Buffer.from(JSON.stringify({ caller, args })))
    .then(bytes => JSON.parse(Buffer.from(bytes).toString()) as import("../restate/tools.js").ToolResponse);
}

describe("model administration acceptance through shared actions", () => {
  const account = { profileId: "router", identity: "Operator", agent: "claude", provider: "openrouter", authMode: "openrouter-api-key" };
  async function setup() {
    await testDb();
    const admin = await vi.importActual<typeof import("../admin.js")>("../admin.js");
    const mocked = await import("../admin.js");
    vi.mocked(mocked.createModelAccountAction).mockImplementation(admin.createModelAccountAction);
    vi.mocked(mocked.patchModelAccountAction).mockReset().mockImplementation(admin.patchModelAccountAction);
    vi.mocked(mocked.deleteModelAccountAction).mockReset().mockImplementation(admin.deleteModelAccountAction);
    vi.mocked(mocked.putProjectAgentConfigAction).mockImplementation(admin.putProjectAgentConfigAction);
    const store = await import("../agent-config-store.js");
    vi.mocked(getMappings).mockReturnValue({ AII: makeMapping() });
    const runtime = await import("../model-auth-runtime.js");
    const inspectReadiness = vi.fn().mockResolvedValue({ status: "ready" });
    const agentConfig = { credentials: {}, inspectReadiness } as unknown as NonNullable<import("../admin.js").AdminDeps["agentConfig"]>;
    vi.spyOn(runtime, "createAgentConfigAdminDeps").mockReturnValue(agentConfig);
    const tools = await import("../restate/tools.js");
    return { admin, store, tools, inspectReadiness, deps: { agentConfig } };
  }

  it.each(["key", "apiKey", "credential", "credentialRef", "status", "unexpected"])("rejects %s at the SDK boundary without writing", async field => {
    const { store, tools } = await setup();
    const calls: RunCall[] = [];
    await expect(invokeModelTool(tools.addModelAccountTool, "add_model_account", { ...account, [field]: "secret" }, calls)).rejects.toThrow("deserialize");
    expect(calls).toEqual([]);
    expect(store.listAccountProfiles()).toEqual([]);
  });

  it("returns the entire shared HTTP action result and stores exactly active revision one", async () => {
    const { store, admin, deps } = await setup();
    // Compare identical requests in fresh stores so duplicate detection does not interfere.
    const sessions = await import("../admin-session.js");
    const token = sessions.createSession();
    const expected = await new Promise<{ status: number; body: unknown }>(resolve => {
      const req = Readable.from([Buffer.from(JSON.stringify(account))]);
      Object.assign(req, { method: "POST", url: "/api/model-accounts", headers: { authorization: `Bearer ${token}` } });
      let status = 0;
      const res = { writeHead(code: number) { status = code; }, end(body: string) { resolve({ status, body: JSON.parse(body) }); } };
      admin.handleAdminRequest(req as IncomingMessage, res as ServerResponse, { adminAccessCode: "test" } as never, makeRegistry(), deps);
    });
    expect(expected.status).toBe(201);
    const expectedHead = store.getAccountProfile(account.profileId);
    const fresh = await setup();
    const calls: RunCall[] = [];
    const result = await invokeModelTool(fresh.tools.addModelAccountTool, "add_model_account", account, calls);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual(expected.body);
    expect(result.structuredContent).toEqual(expected.body);
    expect(fresh.store.getAccountProfile(account.profileId)).toEqual(expectedHead);
    expect(expectedHead).toEqual({ ...account, revision: 1, status: "active" });
    expect(fresh.store.getAccountProfileRevision(account.profileId, 2)).toBeNull();
    expect(calls).toHaveLength(1);
    for (const args of [account, { ...account, profileId: "bad", authMode: "bedrock" }]) {
      const refusal = fresh.admin.createModelAccountAction(args, fresh.deps);
      const refused = await invokeModelTool(fresh.tools.addModelAccountTool, "add_model_account", args);
      expect(refused.isError).toBe(true);
      expect(JSON.parse(refused.content[0].text)).toEqual(refusal);
      expect(refused.structuredContent).toEqual({ refused: { status: args === account ? 409 : 400, error: refusal.body.error } });
      expect(fresh.store.listAccountProfiles()).toEqual([expectedHead]);
    }
  });

  const stored = { ...account, revision: 1, status: "active" } as const;

  async function setupUpdate() {
    const context = await setup();
    context.store.saveAccountProfileRevision({ ...account, agent: "claude", provider: "openrouter", authMode: "openrouter-api-key", revision: 1 });
    context.store.saveAccountProfileRevision({
      profileId: "referenced", identity: "Referenced", revision: 1,
      agent: "claude", provider: "openrouter", authMode: "openrouter-api-key",
      metadata: { credentialRef: "model-account:shared" },
    });
    const mocked = await import("../admin.js");
    return { ...context, action: vi.mocked(mocked.patchModelAccountAction) };
  }

  it.each([
    { status: "archived" }, { status: "disabled" }, { identity: "Renamed" },
  ])("updates a model account through the shared action with only %j", async patch => {
    const { store, tools, action } = await setupUpdate();
    const calls: RunCall[] = [];
    const result = await invokeModelTool(tools.updateModelAccountTool, "update_model_account", { profileId: "router", ...patch }, calls);
    expect(result.isError).toBeUndefined();
    expect(action).toHaveBeenCalledTimes(1);
    expect(action.mock.calls[0][0]).toBe("router");
    expect(action.mock.calls[0][1]).toStrictEqual(patch);
    expect(calls).toEqual([expect.objectContaining({ name: "update-model-account", options: { maxRetryAttempts: 1 } })]);
    expect(store.getAccountProfile("router")).toEqual({ ...stored, ...patch, revision: 2 });
    const { status = "active", identity = account.identity } = patch as { status?: string; identity?: string };
    expect(result.structuredContent).toMatchObject({ identity, revision: 2, profileStatus: status });
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  it("keeps the stored credential reference across a model account update", async () => {
    const { store, tools } = await setupUpdate();
    await invokeModelTool(tools.updateModelAccountTool, "update_model_account", { profileId: "referenced", status: "disabled" });
    expect(store.getAccountProfile("referenced")).toMatchObject({ revision: 2, status: "disabled" });
    expect(store.lookupCredentialReference("referenced", 2)).toBe("model-account:shared");
  });

  it("refuses a model account update that names nothing to change, without a step", async () => {
    const { store, tools, action } = await setupUpdate();
    const calls: RunCall[] = [];
    const result = await invokeModelTool(tools.updateModelAccountTool, "update_model_account", { profileId: "router" }, calls);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ refused: { status: 400, error: "nothing to change" } });
    expect(action).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(store.getAccountProfile("router")).toEqual(stored);
  });

  it.each([
    { args: { profileId: "missing", status: "archived" }, status: 404, error: "account profile not found" },
    { args: { profileId: "router", identity: "" }, status: 400, error: "profile identity must be a non-empty string" },
  ])("keeps the status $status of a model account update refusal", async ({ args, status, error }) => {
    const { store, tools } = await setupUpdate();
    const result = await invokeModelTool(tools.updateModelAccountTool, "update_model_account", args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ refused: { status, error } });
    expect(store.getAccountProfile("router")).toEqual(stored);
  });

  it.each([
    { credentialRef: "model-account:router" }, { agent: "codex" }, { provider: "openai" },
    { authMode: "openai-api-key" }, { status: "deleted" },
  ])("refuses %j on a model account update at the SDK boundary", async patch => {
    const { store, tools, action } = await setupUpdate();
    const calls: RunCall[] = [];
    await expect(invokeModelTool(tools.updateModelAccountTool, "update_model_account", { profileId: "router", identity: "Renamed", ...patch }, calls))
      .rejects.toThrow("deserialize");
    expect(action).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(store.getAccountProfile("router")).toEqual(stored);
  });

  it("describes the effects of a model account update", async () => {
    const source = readFileSync("src/restate/tools.ts", "utf8");
    const description = source.slice(source.indexOf("export const updateModelAccountTool")).split("input:")[0];
    for (const statement of [
      "Change the name (identity) or the status",
      "Every call saves a new revision",
      "a project stage that uses the account as its own then fails until the account is active again or the stage gets another account",
      "does not check whether a stage uses the account",
      "does not remove a stored credential or a ChatGPT plan sign-in",
    ]) expect(description).toContain(statement);
  });

  const DELETED = { profileId: "gone", deleted: true } as const;

  function seedDeleteAccount(
    store: typeof import("../agent-config-store.js"),
    profileId: string,
    over: { archived?: boolean; credentialRef?: string } = {},
  ) {
    store.saveAccountProfileRevision({
      profileId, identity: `${profileId} identity`, revision: 1, agent: "claude",
      provider: "anthropic", authMode: "anthropic-api-key",
      ...(over.credentialRef === undefined ? {} : { metadata: { credentialRef: over.credentialRef } }),
    });
    if (over.archived) store.retireAccountProfile(profileId, "archived");
  }

  it("deletes a never-used archived account through the shared action in one step", async () => {
    const { store, tools } = await setup();
    seedDeleteAccount(store, "gone", { archived: true });
    const mocked = await import("../admin.js");
    const action = vi.mocked(mocked.deleteModelAccountAction);
    const calls: RunCall[] = [];
    const result = await invokeModelTool(tools.deleteModelAccountTool, "delete_model_account", { profileId: "gone" }, calls);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(DELETED);
    expect(JSON.parse(result.content[0].text)).toEqual(DELETED);
    expect(action).toHaveBeenCalledTimes(1);
    expect(action.mock.calls[0][0]).toBe("gone");
    expect(action.mock.calls[0][1]).toBe("system");
    expect(calls).toEqual([expect.objectContaining({ name: "delete-model-account", options: { maxRetryAttempts: 1 } })]);
    expect(store.getAccountProfile("gone")).toBeNull();
  });

  it("passes the human admin's email as the audit actor", async () => {
    const { store, tools } = await setup();
    seedDeleteAccount(store, "gone", { archived: true });
    const mocked = await import("../admin.js");
    const action = vi.mocked(mocked.deleteModelAccountAction);
    await invokeModelTool(tools.deleteModelAccountTool, "delete_model_account", { profileId: "gone" }, [], {
      kind: "human", email: "a@example.com", role: "admin", grants: [],
    } as Caller);
    expect(action.mock.calls[0][1]).toBe("a@example.com");
    expect(store.getAccountProfile("gone")).toBeNull();
  });

  it("answers 404 for a second call after a success", async () => {
    const { store, tools } = await setup();
    seedDeleteAccount(store, "gone", { archived: true });
    await invokeModelTool(tools.deleteModelAccountTool, "delete_model_account", { profileId: "gone" });
    const result = await invokeModelTool(tools.deleteModelAccountTool, "delete_model_account", { profileId: "gone" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ refused: { status: 404, error: "account profile not found" } });
    expect(store.getAccountProfile("gone")).toBeNull();
  });

  it.each([
    { label: "an unknown account", seed: () => {}, args: { profileId: "missing" }, status: 404, error: "account profile not found", kept: false },
    {
      label: "an active account", seed: (store: typeof import("../agent-config-store.js")) => seedDeleteAccount(store, "gone"),
      args: { profileId: "gone" }, status: 409, error: "only an archived account can be deleted", kept: true,
    },
    {
      label: "an adopted account",
      seed: (store: typeof import("../agent-config-store.js")) => seedDeleteAccount(store, "adopted-env-spare", { archived: true }),
      args: { profileId: "adopted-env-spare" }, status: 409,
      error: "this account is created from the environment and cannot be deleted", kept: true,
    },
    {
      label: "an account with a stored key",
      seed: async (store: typeof import("../agent-config-store.js")) => {
        seedDeleteAccount(store, "gone", { archived: true });
        const dedup = await import("../dedup.js");
        dedup.getDb().prepare("INSERT INTO model_protected_secrets VALUES (?, x'00', x'00', x'00', 'k', 1)")
          .run("model-account:gone");
      },
      args: { profileId: "gone" }, status: 409, error: "remove the stored key first", kept: true,
    },
    {
      label: "an account a stage setting names",
      seed: (store: typeof import("../agent-config-store.js")) => {
        seedDeleteAccount(store, "gone");
        store.setProjectStageConfig("AII", {
          version: 1, mode: "legacy", stages: { implementation: { accountProfileId: "gone" } },
        }, "seed");
        store.retireAccountProfile("gone", "archived");
      },
      args: { profileId: "gone" }, status: 409, error: "the account was used and cannot be deleted; keep it archived", kept: true,
    },
  ])("keeps the status of a model account delete refusal for $label", async ({ seed, args, status, error, kept }) => {
    const { store, tools } = await setup();
    await seed(store);
    const result = await invokeModelTool(tools.deleteModelAccountTool, "delete_model_account", args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ refused: { status, error } });
    if (kept) expect(store.getAccountProfile(args.profileId)).not.toBeNull();
    else expect(store.getAccountProfile(args.profileId)).toBeNull();
  });

  it.each([
    ["an extra field", { profileId: "gone", force: true }],
    ["a missing profileId", {}],
  ])("refuses %s on a model account delete at the SDK boundary", async (_label, args) => {
    const { store, tools } = await setup();
    seedDeleteAccount(store, "gone", { archived: true });
    const calls: RunCall[] = [];
    await expect(invokeModelTool(tools.deleteModelAccountTool, "delete_model_account", args, calls)).rejects.toThrow("deserialize");
    expect(calls).toEqual([]);
    expect(store.getAccountProfile("gone")).toMatchObject({ status: "archived" });
  });

  it("refuses a human user without a step and leaves the account", async () => {
    const { store, tools } = await setup();
    seedDeleteAccount(store, "gone", { archived: true });
    const calls: RunCall[] = [];
    const result = await invokeModelTool(tools.deleteModelAccountTool, "delete_model_account", { profileId: "gone" }, calls, {
      kind: "human", email: "u@example.com", role: "user", grants: [],
    } as Caller);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("forbidden: delete_model_account requires the admin role");
    expect(calls).toEqual([]);
    expect(store.getAccountProfile("gone")).toMatchObject({ status: "archived" });
  });

  it("admits a control-plane token with the projects grant and refuses one with only read scope", async () => {
    const { store, tools } = await setup();
    seedDeleteAccount(store, "gone", { archived: true });
    const mocked = await import("../admin.js");
    const action = vi.mocked(mocked.deleteModelAccountAction);
    const service = { kind: "service", email: null, role: "user", grants: ["projects"] } as Caller;
    const result = await invokeModelTool(tools.deleteModelAccountTool, "delete_model_account", { profileId: "gone" }, [], service);
    expect(result.isError).toBeUndefined();
    expect(action.mock.calls[0][1]).toBe("control-plane");
    expect(store.getAccountProfile("gone")).toBeNull();

    seedDeleteAccount(store, "kept", { archived: true });
    const calls: RunCall[] = [];
    const refused = await invokeModelTool(tools.deleteModelAccountTool, "delete_model_account", { profileId: "kept" }, calls, {
      kind: "service", email: null, role: "user", grants: [],
    } as Caller);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe("forbidden: delete_model_account requires the admin role");
    expect(calls).toEqual([]);
    expect(store.getAccountProfile("kept")).toMatchObject({ status: "archived" });
  });

  it.each([
    { profileId: "gone", line: "profileId=gone" },
    { profileId: "gone\nforged", line: "profileId=invalid" },
  ])("audits a model account delete as $line", async ({ profileId, line }) => {
    const { tools } = await setup();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    for (const caller of [SYSTEM_ADMIN, { kind: "human", email: "u@example.com", role: "user", grants: [] }]) {
      log.mockClear();
      await invokeModelTool(tools.deleteModelAccountTool, "delete_model_account", { profileId }, [], caller as Caller);
      const lines = log.mock.calls.map(call => call.join(" ")).filter(text => text.includes("tool=delete_model_account"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(line);
      expect(lines[0]).not.toContain("\n");
    }
  });

  it("describes the permanent delete and its refusals", async () => {
    const source = readFileSync("src/restate/tools.ts", "utf8");
    const description = source.slice(source.indexOf("export const deleteModelAccountTool")).split("input:")[0];
    for (const statement of [
      "Delete a model account for ever",
      "Only an archived account that was never used and holds no stored key can be deleted",
      "A refusal with status 409 gives the reason",
      "A refusal with status 404 means that the account does not exist, which is also the answer when a first call did the delete",
    ]) expect(description).toContain(statement);
  });

  it.each([
    { args: { profileId: "router", identity: "PRIVATE NAME", status: "archived" }, line: "profileId=router status=archived" },
    { args: { profileId: "router", identity: "PRIVATE NAME" }, line: "profileId=router status=unchanged" },
    { args: { profileId: "router\nforged", identity: "PRIVATE NAME" }, line: "profileId=invalid status=unchanged" },
  ])("audits a model account update as $line without the identity", async ({ args, line }) => {
    const { tools } = await setupUpdate();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    for (const caller of [SYSTEM_ADMIN, { kind: "human", email: "u@example.com", role: "user", grants: [] }]) {
      log.mockClear();
      await invokeModelTool(tools.updateModelAccountTool, "update_model_account", args, [], caller as Caller);
      const lines = log.mock.calls.map(call => call.join(" ")).filter(text => text.includes("tool=update_model_account"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(line);
      expect(lines[0]).not.toContain("PRIVATE NAME");
      expect(lines[0]).not.toContain("\n");
    }
  });

  it.each(["legacy", "configured"] as const)("preserves %s mode and other stages while clearing every inherited field", async mode => {
    const { store, tools, inspectReadiness } = await setup();
    store.saveAccountProfileRevision(makeStageAgentProfile());
    store.setOrchestratorDefaults(makeStageAgentDefaults());
    const before = store.setProjectStageConfig("AII", { version: 1, mode, stages: {
      planning: { model: "plan" }, review: { model: "review" },
      implementation: { ...makeStageAgentDefaults().stages!.implementation, fallbackModel: "fallback" },
    } }, "seed");
    const patch = { agent: null, provider: null, model: null, fallbackModel: null, fallbackAccountProfileId: null, accountProfileId: null, invocationTimeoutMs: null, abTest: true };
    const calls: RunCall[] = [];
    const result = await invokeModelTool(tools.setProjectStageTool, "set_project_stage", { teamKey: "AII", stage: "implementation", ...patch }, calls);
    expect(result.isError).toBeUndefined();
    const after = store.getProjectStageConfig("AII")!;
    expect(after.config).toEqual({ ...before.config, stages: { ...before.config.stages, implementation: patch } });
    expect(after.revision).toBe(before.revision + 1);
    expect(calls).toHaveLength(1);
    expect(inspectReadiness).toHaveBeenCalledTimes(mode === "configured" ? 1 : 0);
  });

  it.each(["legacy", "configured"] as const)("stores and clears a real fallback account through set_project_stage in %s mode", async mode => {
    const { store, tools } = await setup();
    store.saveAccountProfileRevision(makeStageAgentProfile());
    store.saveAccountProfileRevision({
      profileId: "fallback", identity: "Fallback", revision: 1,
      agent: "claude", provider: "anthropic", authMode: "anthropic-api-key",
    });
    store.setOrchestratorDefaults(makeStageAgentDefaults());
    store.setProjectStageConfig("AII", { version: 1, mode, stages: {
      implementation: { ...makeStageAgentDefaults().stages!.implementation, fallbackModel: "primary-fallback" },
    } }, "seed");
    const stored = await invokeModelTool(tools.setProjectStageTool, "set_project_stage", {
      teamKey: "AII", stage: "implementation", fallbackAccountProfileId: "fallback", fallbackModel: "fallback-model",
    });
    expect(stored.isError).toBeUndefined();
    expect(store.getProjectStageConfig("AII")!.config.stages!.implementation).toMatchObject({
      fallbackAccountProfileId: "fallback", fallbackModel: "fallback-model",
    });
    const cleared = await invokeModelTool(tools.setProjectStageTool, "set_project_stage", {
      teamKey: "AII", stage: "implementation", fallbackAccountProfileId: null,
    });
    expect(cleared.isError).toBeUndefined();
    expect(store.getProjectStageConfig("AII")!.config.stages!.implementation).toMatchObject({
      fallbackAccountProfileId: null, fallbackModel: "fallback-model",
    });
  });

  it("refuses a Bedrock fallback for a legacy Fly project through set_project_stage", async () => {
    const { admin, store, tools, deps } = await setup();
    vi.mocked(getMappings).mockReturnValue({ AII: makeMapping({ executionMode: "fly-machines" }) });
    store.saveAccountProfileRevision(makeStageAgentProfile());
    store.saveAccountProfileRevision({
      profileId: "bedrock", identity: "Bedrock", revision: 1,
      agent: "claude", provider: "bedrock", authMode: "bedrock",
    });
    store.setOrchestratorDefaults(makeStageAgentDefaults());
    const before = store.setProjectStageConfig("AII", { version: 1, mode: "legacy" }, "seed");
    const args = { teamKey: "AII", stage: "implementation", fallbackAccountProfileId: "bedrock", fallbackModel: "bedrock-model" };
    const expected = await admin.putProjectAgentConfigAction("AII", deps, "system", { stages: { implementation: {
      fallbackAccountProfileId: "bedrock", fallbackModel: "bedrock-model",
    } } });
    expect(expected).toEqual({ status: 400, body: { error: "implementation.accounts: no entry resolves (unsupported_combination)" } });
    const result = await invokeModelTool(tools.setProjectStageTool, "set_project_stage", args);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual(expected);
    expect(store.getProjectStageConfig("AII")).toEqual(before);
    expect((await admin.putProjectAgentConfigAction("AII", deps, "system", { stages: { implementation: {
      fallbackAccountProfileId: "bedrock", fallbackModel: "bedrock-model",
    } } })).status).toBe(400);
  });

  it("describes all eligible project stages", () => {
    expect(SET_PROJECT_STAGE_DESCRIPTION).toContain("abTest and fallbackAccountProfileId apply only to the implementation, planning and review stages; a project may have more than one stage under test.");
  });

  it("stores a review A/B test and fallback account through set_project_stage", async () => {
    const { store, tools } = await setup();
    store.saveAccountProfileRevision(makeStageAgentProfile());
    store.saveAccountProfileRevision({
      profileId: "fallback", identity: "Fallback", revision: 1,
      agent: "claude", provider: "anthropic", authMode: "anthropic-api-key",
    });
    store.setOrchestratorDefaults(makeStageAgentDefaults());
    store.setProjectStageConfig("AII", { version: 1, mode: "legacy" }, "seed");
    const result = await invokeModelTool(tools.setProjectStageTool, "set_project_stage", {
      teamKey: "AII", stage: "review", abTest: true, fallbackAccountProfileId: "fallback", fallbackModel: "fallback-model",
    });
    expect(result.isError).toBeUndefined();
    expect(store.getProjectStageConfig("AII")!.config.stages!.review).toMatchObject({
      abTest: true, fallbackAccountProfileId: "fallback", fallbackModel: "fallback-model",
    });
  });

  it.each(["legacy", "configured"] as const)("stores a fallback account shared with entry 1 in %s mode through set_project_stage", async mode => {
    const { store, tools } = await setup();
    store.saveAccountProfileRevision(makeStageAgentProfile());
    store.setOrchestratorDefaults(makeStageAgentDefaults());
    store.setProjectStageConfig("AII", { version: 1, mode: "legacy" }, "seed");
    if (mode === "configured") store.setProjectConfigured("AII", true);
    const result = await invokeModelTool(tools.setProjectStageTool, "set_project_stage", {
      teamKey: "AII", stage: "implementation", fallbackAccountProfileId: "health-test", fallbackModel: "second-model",
    });
    expect(result.isError).toBeUndefined();
    expect(store.getProjectStageConfig("AII")!.config.stages!.implementation).toMatchObject({
      fallbackAccountProfileId: "health-test", fallbackModel: "second-model",
    });
  });

  it("refuses a shared-account fallback with entry 1's model through set_project_stage", async () => {
    const { store, tools } = await setup();
    store.saveAccountProfileRevision(makeStageAgentProfile());
    store.setOrchestratorDefaults(makeStageAgentDefaults());
    const before = store.setProjectStageConfig("AII", { version: 1, mode: "legacy" }, "seed");
    const result = await invokeModelTool(tools.setProjectStageTool, "set_project_stage", {
      teamKey: "AII", stage: "implementation", fallbackAccountProfileId: "health-test", fallbackModel: "test-model",
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 400,
      body: { error: "implementation.fallbackAccountProfileId must differ from the account of entry 1 when fallbackModel equals the model of entry 1" },
    });
    expect(store.getProjectStageConfig("AII")).toEqual(before);
  });

  it.each([
    { name: "unknown profile", patch: { fallbackAccountProfileId: "missing", fallbackModel: "m" } },
    { name: "disabled profile", patch: { fallbackAccountProfileId: "disabled", fallbackModel: "m" } },
    { name: "missing model", patch: { fallbackAccountProfileId: "fallback" } },
    { name: "entry 1 account", patch: { fallbackAccountProfileId: "health-test", fallbackModel: "test-model" } },
    { name: "review missing model", stage: "review", patch: { fallbackAccountProfileId: "fallback" } },
  ])("matches the admin route refusal for $name through set_project_stage", async ({ stage = "implementation", patch }) => {
    const { admin, store, tools, deps } = await setup();
    store.saveAccountProfileRevision(makeStageAgentProfile());
    store.saveAccountProfileRevision({
      profileId: "fallback", identity: "Fallback", revision: 1,
      agent: "claude", provider: "anthropic", authMode: "anthropic-api-key",
    });
    store.saveAccountProfileRevision({
      profileId: "disabled", identity: "Disabled", revision: 1, status: "disabled",
      agent: "claude", provider: "anthropic", authMode: "anthropic-api-key",
    });
    store.setOrchestratorDefaults(makeStageAgentDefaults());
    const before = store.setProjectStageConfig("AII", { version: 1, mode: "legacy" }, "seed");
    const args = { teamKey: "AII", stage, ...patch };
    const expected = await admin.putProjectAgentConfigAction("AII", deps, "system", { stages: { [stage]: patch } });
    expect(expected.status).toBe(400);
    const result = await invokeModelTool(tools.setProjectStageTool, "set_project_stage", args);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual(expected);
    expect(store.getProjectStageConfig("AII")).toEqual(before);
  });

  it.each([
    { stage: "unknown" }, { stage: "review", key: "secret" },
    { model: 42 }, { invocationTimeoutMs: 0 }, { invocationTimeoutMs: 1.5 },
    { abTest: null },
  ])("rejects malformed stage input %j before writing", async patch => {
    const { store, tools } = await setup();
    const before = store.setProjectStageConfig("AII", { version: 1, mode: "legacy" }, "seed");
    const calls: RunCall[] = [];
    await expect(invokeModelTool(tools.setProjectStageTool, "set_project_stage", { teamKey: "AII", stage: "implementation", ...patch }, calls)).rejects.toThrow("deserialize");
    expect(calls).toEqual([]);
    expect(store.getProjectStageConfig("AII")).toEqual(before);
  });

  it.each([
    { teamKey: "missing", stage: "implementation" },
    { teamKey: "AII", stage: "review", fallbackAccountProfileId: "missing", fallbackModel: "m" },
    { teamKey: "AII", stage: "implementation", model: " " },
  ])("matches route validation refusal without writing: %j", async args => {
    const { admin, store, tools, deps } = await setup();
    const before = store.setProjectStageConfig("AII", { version: 1, mode: "legacy" }, "seed");
    const { teamKey, stage, ...patch } = args;
    const expected = await admin.putProjectAgentConfigAction(teamKey, deps, "system", { stages: { [stage]: patch } });
    expect(expected.status).toBe(teamKey === "missing" ? 404 : 400);
    const result = await invokeModelTool(tools.setProjectStageTool, "set_project_stage", args);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual(expected);
    expect(store.getProjectStageConfig("AII")).toEqual(before);
  });

  it.each(["runner_incompatible", "stale_inputs", "readiness_unavailable"])("exercises real %s refusal through the tool without changing the project", async code => {
    const { admin, store, tools, deps, inspectReadiness } = await setup();
    store.saveAccountProfileRevision(makeStageAgentProfile());
    store.setOrchestratorDefaults(makeStageAgentDefaults());
    const before = store.setProjectStageConfig("AII", { version: 1, mode: "configured" }, "seed");
    inspectReadiness.mockImplementation(async () => {
      if (code === "readiness_unavailable") throw new Error("unavailable");
      if (code === "stale_inputs") {
        store.setOrchestratorDefaults(makeStageAgentDefaults());
        return { status: "ready" };
      }
      return { status: "not-ready", code };
    });
    const expected = await admin.putProjectAgentConfigAction("AII", deps, "system", { stages: { implementation: {} } });
    expect(expected.body.code).toBe(code);
    const result = await invokeModelTool(tools.setProjectStageTool, "set_project_stage", { teamKey: "AII", stage: "implementation" });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual(expected);
    expect(store.getProjectStageConfig("AII")).toEqual(before);
  });

  it("routes every orchestratorTools handler through the MCP door", async () => {
    const { tools } = await setup();
    const source = readFileSync("src/mcp.ts", "utf8");
    // The door keeps no tool list: every well-formed name is sent to Restate, so there is
    // nothing to keep in sync with the registry. The only inline tool is the door's own identity.
    expect(source).not.toMatch(/RESTATE_(TOOL|WRITE_TOOL)_NAMES/);
    expect(source).toContain("TOOL_NAME_SHAPE");
    expect((tools.orchestratorTools as unknown as { service: Record<string, unknown> }).service).toBeTruthy();
    // Every registered handler's name is a well-formed name the door will forward.
    const handlers = Object.keys((tools.orchestratorTools as unknown as { service: Record<string, unknown> }).service);
    expect(handlers.length).toBeGreaterThan(0);
    const shape = /^[a-z][a-z0-9_]{0,63}$/;
    expect(handlers.filter((name) => !shape.test(name))).toEqual([]);
  });

  it("routes every orchestratorTools handler through the MCP door and keeps documented counts accurate", async () => {
    const { tools } = await setup();
    const docs = readFileSync("docs/mcp-server.md", "utf8");
    for (const [name, handler] of [["add_model_account", tools.addModelAccountTool], ["update_model_account", tools.updateModelAccountTool], ["delete_model_account", tools.deleteModelAccountTool], ["set_project_stage", tools.setProjectStageTool], ["unpark_issue", tools.unparkIssueTool]] as const) {
      expect((tools.orchestratorTools as unknown as { service: Record<string, unknown> }).service[name]).toBe(handler);
      // unpark_issue is the sole user-role write (AII-2511); every other write is admin.
      expect(docs).toContain(`| \`${name}\` | ${name === "unpark_issue" ? "user" : "admin"} |`);
    }
    const declarations = readFileSync("src/restate/tools.ts", "utf8");
    const writes = [...declarations.matchAll(/= tool\(\s*\{([\s\S]*?)\n  async \(/g)]
      .filter(([, options]) => options.includes('operation: "write"')).length;
    expect(writes).toBe(34);
    expect(docs).toContain("thirty-four declared write handlers");
    // The operation comes from the published metadata, never from a list in the door.
    expect(docs).toContain("the door keeps no tool list");
  });
});

describe("set_kg_graph_source (AII-1974)", () => {
  const admin: Caller = { kind: "human", email: "admin@example.com", role: "admin", grants: [] };
  const parse = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text);

  beforeEach(() => {
    setKgRefreshToolDeps(kgToolDeps());
    initSettingsTable();
    for (const key of ["kg_graph_source", "kg_stardog_db", "kg_namespace"]) {
      getDb().prepare("DELETE FROM settings WHERE key = ?").run(key);
    }
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('kg_stardog_db', 'graph')").run();
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('kg_namespace', 'https://kg.example/')").run();
    vi.stubEnv("RUNNER_TOKEN_SECRET", "kg-switch-unit-key");
    setStardogValues({ token: "unit-test-token" });
  });

  function stage(opts: {
    runCalls?: RunCall[];
    status?: unknown;
    countTriples?: () => Promise<number>;
    sidecarGraphPresent?: boolean;
    stardogQueryCodePresent?: () => boolean;
    testPauseMs?: number;
    effectiveSource?: () => "sidecar" | "stardog_run";
  } = {}) {
    const restarts: string[] = [];
    const logs: string[] = [];
    setKgGraphSourceToolDeps({
      countTriples: opts.countTriples ?? (async () => 7),
      countTriplesPerGraph: async () => ({ db: "graph", graphs: [] }),
      saveGraphSource: () => {},
      restartSidecar: async () => { restarts.push("restart"); },
      stardogQueryCodePresent: opts.stardogQueryCodePresent ?? (() => true),
      sidecarGraphPresent: () => opts.sidecarGraphPresent ?? true,
      effectiveSource: opts.effectiveSource,
      testPauseMs: opts.testPauseMs ?? STARDOG_TEST_PAUSE_MS,
      log: (from, to, ok) => { logs.push(`[kg] graph source ${from} -> ${to}: ${ok ? "ok" : "failed"}`); },
    });
    const ctx = {
      ...fakeContext("set_kg_graph_source", opts.runCalls ?? []),
      objectClient: () => ({
        acquireSwitch: async () => opts.status ? { status: "refresh-in-flight" } : { acquired: true },
        releaseSwitch: async () => {},
      }),
    } as unknown as restate.Context;
    return { ctx, restarts, logs };
  }

  afterEach(() => {
    setKgGraphSourceToolDeps(null);
    setKgRefreshToolDeps(null);
    vi.unstubAllEnvs();
  });

  it("keeps the production pause at 15 s, not the SDK's 10 s cap", async () => {
    const runCalls: RunCall[] = [];
    const { ctx } = stage({ runCalls, sidecarGraphPresent: false });
    await setKgGraphSourceTool(ctx, { caller: admin, args: { source: "stardog_run" } });
    const test = runCalls.find((c) => c.name === "stardog-test");
    expect(test?.options).toMatchObject({
      maxRetryDuration: 6 * 60_000,
      initialRetryInterval: STARDOG_TEST_PAUSE_MS,
      maxRetryInterval: STARDOG_TEST_PAUSE_MS,
      retryIntervalFactor: 1,
    });
    expect(STARDOG_TEST_PAUSE_MS).toBe(15_000);
    expect((test?.options as { maxRetryInterval: number }).maxRetryInterval)
      .toBe((test?.options as { initialRetryInterval: number }).initialRetryInterval);
  });

  it("logs the effective source the caller read, not the raw row", async () => {
    // The image marker makes the effective source Stardog; the row may still say sidecar.
    getDb().prepare("DELETE FROM settings WHERE key = 'kg_graph_source'").run();
    const runCalls: RunCall[] = [];
    const { ctx, logs } = stage({ runCalls, effectiveSource: () => "stardog_run" });
    const result = await setKgGraphSourceTool(ctx, { caller: admin, args: { source: "sidecar" } });
    expect(parse(result)).toEqual({ switched: true, source: "sidecar" });
    expect(logs).toEqual(["[kg] graph source stardog_run -> sidecar: ok"]);
  });

  it("logs the source on a Stardog image", async () => {
    const runCalls: RunCall[] = [];
    const { ctx, logs } = stage({ runCalls, sidecarGraphPresent: false, effectiveSource: () => "sidecar" });
    await setKgGraphSourceTool(ctx, { caller: admin, args: { source: "stardog_run" } });
    expect(logs).toEqual(["[kg] graph source sidecar -> stardog_run: ok"]);
  });

  it("refuses stardog_run on an image with a local graph before values, query, save or restart", async () => {
    const runCalls: RunCall[] = [];
    const countTriples = vi.fn(async () => 7);
    // No stored Stardog values: the refusal must not depend on them.
    getDb().prepare("DELETE FROM settings WHERE key IN ('kg_stardog_db', 'kg_namespace')").run();
    const { ctx, restarts } = stage({ runCalls, countTriples, sidecarGraphPresent: true });
    const result = await setKgGraphSourceTool(ctx, { caller: admin, args: { source: "stardog_run" } });
    expect(parse(result)).toEqual({
      switched: false,
      error: "local-graph-image",
      message: "This image has a local graph. The local graph is the only graph source on this image.",
    });
    expect(countTriples).not.toHaveBeenCalled();
    expect(runCalls.map((c) => c.name)).toEqual(["read-source", "log-source"]);
    expect(restarts).toEqual([]);
    expect(getDb().prepare("SELECT value FROM settings WHERE key = 'kg_graph_source'").get()).toBeUndefined();
  });

  it("refuses stardog_run on a local graph image before the Stardog capability check", async () => {
    const runCalls: RunCall[] = [];
    const stardogQueryCodePresent = vi.fn(() => { throw new Error("the capability check must not run"); });
    const { ctx } = stage({
      runCalls,
      sidecarGraphPresent: true,
      stardogQueryCodePresent,
    });
    const result = await setKgGraphSourceTool(ctx, { caller: admin, args: { source: "stardog_run" } });
    expect(parse(result)).toMatchObject({ switched: false, error: "local-graph-image" });
    expect(stardogQueryCodePresent).not.toHaveBeenCalled();
  });

  it("a sidecar switch tests nothing and saves and restarts once", async () => {
    const runCalls: RunCall[] = [];
    const countTriples = vi.fn(async () => 7);
    const { ctx, restarts } = stage({ runCalls, countTriples });
    const result = await setKgGraphSourceTool(ctx, { caller: admin, args: { source: "sidecar" } });
    expect(parse(result)).toEqual({ switched: true, source: "sidecar" });
    expect(countTriples).not.toHaveBeenCalled();
    expect(runCalls.map((c) => c.name)).toEqual(["read-source", "save", "restart", "log-source"]);
    expect(restarts).toEqual(["restart"]);
  });

  it("refuses sidecar with no local graph and changes nothing", async () => {
    const runCalls: RunCall[] = [];
    const { ctx, restarts } = stage({ runCalls, sidecarGraphPresent: false });
    const result = await setKgGraphSourceTool(ctx, { caller: admin, args: { source: "sidecar" } });
    expect(parse(result)).toEqual({
      switched: false,
      error: "no-sidecar-graph",
      message: "This image has no local graph. Stardog is the only graph source on this image.",
    });
    expect(runCalls.map((c) => c.name)).toEqual(["read-source", "log-source"]);
    expect(restarts).toEqual([]);
  });

  it("refuses while a refresh is in flight", async () => {
    const runCalls: RunCall[] = [];
    const { ctx, restarts } = stage({ runCalls, status: { triggerId: "t1", startedAt: 1, pending: [], held: null } });
    const result = await setKgGraphSourceTool(ctx, { caller: admin, args: { source: "stardog_run" } });
    expect(parse(result)).toEqual({ switched: false, error: "refresh-in-flight" });
    expect(runCalls.map((c) => c.name)).toEqual(["read-source", "log-source"]);
    expect(restarts).toEqual([]);
  });

  it("a non-admin caller is refused before any step", async () => {
    const runCalls: RunCall[] = [];
    const { ctx } = stage({ runCalls });
    const result = await setKgGraphSourceTool(ctx, { caller: HUMAN_USER, args: { source: "stardog_run" } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("forbidden: set_kg_graph_source requires the admin role");
    expect(runCalls).toEqual([]);
  });

  it("a restart that cannot prove a serving sidecar returns sidecar-restart-failed", async () => {
    const runCalls: RunCall[] = [];
    const logs: string[] = [];
    setKgGraphSourceToolDeps({
      countTriples: async () => 7,
      countTriplesPerGraph: async () => ({ db: "graph", graphs: [] }),
      saveGraphSource: () => {},
      restartSidecar: async () => { throw new Error("sidecar restart left KG_SIDECAR_URL unset"); },
      stardogQueryCodePresent: () => true,
      sidecarGraphPresent: () => false,
      testPauseMs: 0,
      log: (from, to, ok) => { logs.push(`[kg] graph source ${from} -> ${to}: ${ok ? "ok" : "failed"}`); },
    });
    const ctx = {
      ...fakeContext("set_kg_graph_source", runCalls),
      objectClient: () => ({ acquireSwitch: async () => ({ acquired: true }), releaseSwitch: async () => {} }),
    } as unknown as restate.Context;
    const result = await setKgGraphSourceTool(ctx, { caller: admin, args: { source: "stardog_run" } });
    expect(parse(result)).toMatchObject({ switched: false, error: "sidecar-restart-failed" });
    expect(parse(result).message).toContain("source row was already saved");
    expect(result.isError).not.toBe(true);
    // The save ran before the restart failed; only the restart step's logged result is absent.
    expect(runCalls.map((c) => c.name)).toEqual(["read-source", "stardog-test", "save", "log-source"]);
    expect(logs).toEqual(["[kg] graph source sidecar -> stardog_run: failed"]);
  });

  it("a refused Stardog test changes nothing and returns switched:false", async () => {
    const runCalls: RunCall[] = [];
    const { ctx, restarts } = stage({
      runCalls,
      sidecarGraphPresent: false,
      countTriples: async () => { throw new restate.TerminalError("Stardog Run count query answered HTTP 503"); },
    });
    const result = await setKgGraphSourceTool(ctx, { caller: admin, args: { source: "stardog_run" } });
    expect(parse(result)).toEqual({ switched: false, error: "Stardog Run count query answered HTTP 503" });
    // The fake records a step only after it resolves, so the failed `stardog-test` is absent.
    expect(runCalls.map((c) => c.name)).toEqual(["read-source", "log-source"]);
    expect(runCalls.some((c) => c.name === "save" || c.name === "restart")).toBe(false);
    expect(restarts).toEqual([]);
  });
});

describe("unpark_issue (AII-2018)", () => {
  let tools: typeof ToolsModule;
  let log: typeof LogModule;
  let breaker: typeof import("../dispatch-breaker.js");
  let db: ReturnType<typeof import("../dedup.js").getDb>;
  const parse = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text);
  const rows = () => db.prepare("SELECT * FROM dispatch_breaker ORDER BY issue_id, phase").all();
  const call = (args: { identifier: string; phase?: string; issueId?: string }, caller = SYSTEM_ADMIN, calls: RunCall[] = []) =>
    tools.unparkIssueTool(fakeContext("unpark_issue", calls), { caller, args });

  beforeEach(async () => {
    const fixture = await testDb({ modules: {
      tools: () => import("../restate/tools.js"),
      log: () => import("../log.js"),
      breaker: () => import("../dispatch-breaker.js"),
      dedup: () => import("../dedup.js"),
    } });
    ({ tools, log, breaker } = fixture.modules);
    db = fixture.modules.dedup.getDb();
    log.appendLog(makeAppendLogEntry({ issueId: "tracker-id", issueIdentifier: "CON-146" }));
  });
  afterEach(() => vi.restoreAllMocks());

  function park(issueId = "tracker-id", phase = "implementation") {
    breaker.recordDispatchFailure(issueId, phase, "failure", null);
    breaker.parkIssue(issueId, phase, "failure", null);
    breaker.claimPrBudgetNotice(issueId, phase);
    breaker.markTripNotified(issueId, phase);
  }

  it("clears all phases, counters and notices for a human user and audits exactly one success line", async () => {
    park();
    park("tracker-id", "planning");
    const audit = vi.spyOn(console, "log").mockImplementation(() => {});
    const calls: RunCall[] = [];
    const result = await call({ identifier: "con-146" }, HUMAN_USER, calls);
    expect(result.isError).toBeUndefined();
    expect(parse(result)).toEqual({ identifier: "con-146", issueId: "tracker-id", unparked: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: "unpark-issue", options: { maxRetryAttempts: 1 } });
    for (const phase of ["implementation", "planning"]) expect(breaker.isParked("tracker-id", phase)).toBe(false);
    expect(rows()).toHaveLength(2);
    for (const row of rows()) expect(row).toMatchObject({
      parked_at: null, consecutive_failures: 0, trip_notified_at: null, pr_budget_notified_at: null,
    });
    expect(audit.mock.calls.map(c => String(c[0])).filter(line => line.startsWith("[mcp] write tool=unpark_issue")))
      .toEqual([
        "[mcp] write tool=unpark_issue actor=user@example.com role=user result=ok kind=human identifier=con-146 issue=tracker-id phase=all",
      ]);
  });

  it("clears only the specified phase", async () => {
    park();
    park("tracker-id", "planning");
    const before = rows();
    expect(parse(await call({ identifier: "CON-146", phase: "planning" })).unparked).toBe(true);
    expect(breaker.isParked("tracker-id", "planning")).toBe(false);
    expect(breaker.isParked("tracker-id", "implementation")).toBe(true);
    expect(rows()[0]).toEqual(before[0]);
  });

  it("returns the exact unknown-identifier error without changing any row", async () => {
    park();
    const before = rows();
    const result = await call({ identifier: "CON-999" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("no dispatch record for CON-999");
    expect(rows()).toEqual(before);
  });

  it("unparks an issue parked before its first dispatch through the breaker row's identifier", async () => {
    db.prepare("DELETE FROM dispatch_log").run();
    breaker.parkIssue("parked-id", "implementation", "tracker_setup_refused", { project: "owner/repo", identifier: "MED-125" });
    expect(breaker.isParked("parked-id", "implementation")).toBe(true);
    const result = await call({ identifier: "med-125" });
    expect(result.isError).toBeUndefined();
    expect(parse(result)).toEqual({ identifier: "med-125", issueId: "parked-id", unparked: true });
    expect(breaker.isParked("parked-id", "implementation")).toBe(false);
  });

  it("unparks by the identifier list_parked_issues shows when only the dispatched table knows it", async () => {
    // A breaker row with no recorded identifier, and a pruned dispatch log: the list still
    // names the issue from the dispatched table, so unpark_issue must accept that name.
    db.prepare("DELETE FROM dispatch_log").run();
    breaker.parkIssue("old-park-id", "implementation", "failure", null);
    db.prepare("INSERT INTO dispatched (issue_id, dispatched_at, issue_identifier) VALUES (?, ?, ?)").run("old-park-id", 1, "MED-126");
    const { listParkedIssues } = await import("../log.js");
    expect(listParkedIssues().map(p => p.identifier)).toEqual(["MED-126"]);
    const result = await call({ identifier: "med-126" });
    expect(result.isError).toBeUndefined();
    expect(parse(result)).toEqual({ identifier: "med-126", issueId: "old-park-id", unparked: true });
    expect(breaker.isParked("old-park-id", "implementation")).toBe(false);
  });

  it("returns the exact unknown-identifier error when neither a dispatch nor a parked breaker row matches", async () => {
    db.prepare("DELETE FROM dispatch_log").run();
    breaker.parkIssue("parked-id", "implementation", "tracker_setup_refused", { project: "owner/repo", identifier: "MED-125" });
    const before = rows();
    const result = await call({ identifier: "MED-999" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("no dispatch record for MED-999");
    expect(rows()).toEqual(before);
  });

  it("leaves nonparked rows and missing breaker rows unchanged", async () => {
    expect(parse(await call({ identifier: "CON-146" })).unparked).toBe(false);
    expect(rows()).toEqual([]);
    breaker.recordDispatchFailure("tracker-id", "planning", "failure", null);
    park("tracker-id", "implementation");
    const before = rows();
    expect(parse(await call({ identifier: "CON-146", phase: "planning" })).unparked).toBe(false);
    expect(rows()).toEqual(before);
    breaker.unpark("tracker-id");
    breaker.recordDispatchFailure("tracker-id", "planning", "failure", null);
    const nonparked = rows();
    expect(parse(await call({ identifier: "CON-146" })).unparked).toBe(false);
    expect(rows()).toEqual(nonparked);
  });

  it("rejects an unresolved identifier even when an extra tracker issueId is supplied", async () => {
    park();
    park("tracker-id", "planning");
    db.prepare("DELETE FROM dispatch_log").run();
    const before = rows();
    const calls: RunCall[] = [];
    const result = await call({ identifier: "CON-146", issueId: "tracker-id", phase: "planning" }, SYSTEM_ADMIN, calls);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("no dispatch record for CON-146");
    expect(calls).toHaveLength(1);
    expect(rows()).toEqual(before);
  });

  it("refuses a machine caller without a declared grant before running the mutation", async () => {
    park();
    const before = rows();
    const calls: RunCall[] = [];
    const result = await call({ identifier: "CON-146" }, serviceCaller(), calls);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("forbidden: unpark_issue is not available to a machine caller");
    expect(calls).toEqual([]);
    expect(rows()).toEqual(before);
  });

  it("refuses a service caller holding an unrelated grant without running the mutation", async () => {
    park();
    const before = rows();
    const calls: RunCall[] = [];
    const result = await call({ identifier: "CON-146" }, serviceCaller({ grants: ["deploy"] }), calls);
    expect(result.content[0].text).toBe("forbidden: unpark_issue is not available to a machine caller");
    expect(calls).toEqual([]);
    expect(rows()).toEqual(before);
  });

  it("resolves across repositories by timestamp, breaking ties by newest row id", async () => {
    db.prepare("UPDATE dispatch_log SET dispatched_at = 100").run();
    const newest = log.appendLog(makeAppendLogEntry({ issueId: "newest", issueIdentifier: "con-146", repo: "another/repo" }));
    const older = log.appendLog(makeAppendLogEntry({ issueId: "older", issueIdentifier: "CON-146" }));
    db.prepare("UPDATE dispatch_log SET dispatched_at = 200 WHERE id = ?").run(newest);
    db.prepare("UPDATE dispatch_log SET dispatched_at = 150 WHERE id = ?").run(older);
    expect(parse(await call({ identifier: "Con-146" })).issueId).toBe("newest");
    db.prepare("UPDATE dispatch_log SET dispatched_at = 200 WHERE id = ?").run(older);
    expect(parse(await call({ identifier: "Con-146" })).issueId).toBe("older");
  });
});

describe("list_parked_issues (AII-2510)", () => {
  let tools: typeof ToolsModule;
  let log: typeof LogModule;
  let breaker: typeof import("../dispatch-breaker.js");
  let db: ReturnType<typeof import("../dedup.js").getDb>;
  const parse = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text);
  const call = (args: { teamKey?: string } = {}, caller = HUMAN_USER) =>
    tools.listParkedIssuesTool(fakeContext("list_parked_issues"), { caller, args });

  /** Three failures trip the breaker at its default threshold, recording the phase and project. */
  function parkThree(issueId: string, project: string, identifier: string): void {
    for (let i = 0; i < 3; i++) {
      breaker.recordDispatchFailure(issueId, "implementation", "MAX_TURNS_EXHAUSTED", { project, identifier });
    }
  }
  /** Distinct park times, since Date.now() can return the same millisecond twice. */
  function setTimes(issueId: string, parkedAt: number, lastFailureAt: number | null): void {
    db.prepare("UPDATE dispatch_breaker SET parked_at = ?, last_failure_at = ? WHERE issue_id = ?")
      .run(parkedAt, lastFailureAt, issueId);
  }

  beforeEach(async () => {
    const fixture = await testDb({ modules: {
      tools: () => import("../restate/tools.js"),
      log: () => import("../log.js"),
      breaker: () => import("../dispatch-breaker.js"),
      dedup: () => import("../dedup.js"),
    } });
    ({ tools, log, breaker } = fixture.modules);
    db = fixture.modules.dedup.getDb();

    // The log's team_key deliberately disagrees with the breaker's project: the filter must
    // read the breaker row, because a pre-first-dispatch park has no log row at all.
    log.appendLog(makeAppendLogEntry({
      issueId: "issue-logged", issueIdentifier: "AII-1", issueTitle: "Logged issue",
      repo: "org/logged", teamKey: "OTHER", phase: "implementation",
    }));
    parkThree("issue-logged", "AII", "AII-1");
    setTimes("issue-logged", 2000, 9001);

    // No dispatch_log row: the identifier and title come only from the breaker row.
    parkThree("issue-no-log", "BET", "BET-2");
    setTimes("issue-no-log", 1000, 8002);

    // A park written with no project at all.
    breaker.parkIssue("issue-null-project", "planning", "DISPATCH_FAILED", null);
    setTimes("issue-null-project", 1500, null);

    // A breaker row that never reached the threshold is not parked and must not appear.
    breaker.recordDispatchFailure("issue-not-parked", "implementation", "FAILED", { project: "AII", identifier: "AII-9" });
  });
  afterEach(() => vi.restoreAllMocks());

  it("returns every parked issue newest first with every field, to a user", async () => {
    const result = await call();
    expect(result.isError).toBeUndefined();
    expect(parse(result)).toEqual([
      {
        issueId: "issue-logged", identifier: "AII-1", title: "Logged issue", teamKey: "AII",
        repo: "org/logged", phase: "implementation", failures: 3,
        lastConclusion: "MAX_TURNS_EXHAUSTED", lastFailureAt: 9001, parkedAt: 2000,
      },
      {
        issueId: "issue-null-project", identifier: null, title: null, teamKey: null,
        repo: null, phase: "planning", failures: 0,
        lastConclusion: "DISPATCH_FAILED", lastFailureAt: null, parkedAt: 1500,
      },
      {
        issueId: "issue-no-log", identifier: "BET-2", title: null, teamKey: "BET",
        repo: null, phase: "implementation", failures: 3,
        lastConclusion: "MAX_TURNS_EXHAUSTED", lastFailureAt: 8002, parkedAt: 1000,
      },
    ]);
  });

  it("filters on the breaker's project, keeps the null-project row unfiltered, and excludes nonparked rows", async () => {
    const issueIds = (rows: Array<{ issueId: string }>) => rows.map((r) => r.issueId);
    const unfiltered = parse(await call());
    expect(issueIds(unfiltered)).toEqual(["issue-logged", "issue-null-project", "issue-no-log"]);
    expect(issueIds(unfiltered)).not.toContain("issue-not-parked");

    expect(issueIds(parse(await call({ teamKey: "AII" })))).toEqual(["issue-logged"]);
    expect(issueIds(parse(await call({ teamKey: "BET" })))).toEqual(["issue-no-log"]);
    expect(parse(await call({ teamKey: "NOPE" }))).toEqual([]);
    expect(issueIds(parse(await call({ teamKey: "AII" })))).not.toContain("issue-null-project");
  });

  it("rejects extra arguments at the strict SDK boundary", async () => {
    const calls: RunCall[] = [];
    await expect(invokeModelTool(tools.listParkedIssuesTool, "list_parked_issues", { unexpected: true }, calls))
      .rejects.toThrow("deserialize");
    expect(calls).toEqual([]);
  });
});

describe("set_kg_base_settings", () => {
  const caller: Caller = { kind: "human", email: "admin@example.com", role: "admin", grants: [] };
  let api: typeof import("../restate/tools.js");
  let source: typeof import("../kg-refresh-source.js");
  let settings: typeof import("../orchestrator-settings.js");
  const invoke = (args: { graphLabel?: string | null }, role: "admin" | "user" = "admin") =>
    api.setKgBaseSettingsTool(fakeContext("set_kg_base_settings"), { caller: { ...caller, role }, args });
  const read = async (args = {}) => JSON.parse((await invoke(args)).content[0].text);
  // The SDK attaches its handler options with a private symbol; the same seam as invokeModelTool.
  const options = (handler: Function) => (Object.getOwnPropertySymbols(handler)
    .map(symbol => (handler as unknown as Record<symbol, unknown>)[symbol])
    .find(value => typeof value === "object" && value !== null && "options" in value) as {
      options: { description: string; input: { jsonSchema: { properties: { args: { properties: Record<string, unknown> } } } } };
    }).options;
  beforeEach(async () => {
    const fixture = await testDb({ modules: {
      api: () => import("../restate/tools.js"), source: () => import("../kg-refresh-source.js"),
      settings: () => import("../orchestrator-settings.js"), runner: () => import("../runner-mode.js"),
    } });
    ({ api, source, settings } = fixture.modules);
    fixture.modules.runner.initSettingsTable();
    vi.stubEnv("KG_SOURCE_REPO", "");
    source.setBootKgRefreshSource(source.resolveKgRefreshSource(null, {}));
  });
  afterEach(() => vi.unstubAllEnvs());
  it("declares the issue's description and a graphLabel-only input", () => {
    const opts = options(api.setKgBaseSettingsTool);
    expect(opts.description).toBe("Store the base-mode graph label. Null or empty clears it; an omitted field stays unchanged. Reports missing settings and whether an orchestrator restart is needed; does not restart.");
    expect(Object.keys(opts.input.jsonSchema.properties.args.properties)).toEqual(["graphLabel"]);
  });
  it("reads without writes, preserves an omitted value and clears a supplied value", async () => {
    const setter = vi.spyOn(settings, "setOrchestratorSetting");
    expect(await read()).toMatchObject({ saved: false, graphLabel: null,
      missing: ["kg_namespace", "kg_graph_name", "kg_stardog_db"], restartNeeded: false });
    expect(await read()).not.toHaveProperty("codeRepo");
    expect(setter).not.toHaveBeenCalled();
    expect(await read({ graphLabel: " Label " })).toMatchObject({ saved: true, graphLabel: "Label" });
    expect(await read({})).toMatchObject({ saved: false, graphLabel: "Label" });
    expect(settings.getOrchestratorSettings()).toMatchObject({ kgGraphLabel: "Label" });
    expect(await read({ graphLabel: "" })).toMatchObject({ graphLabel: null });
  });
  it.each(["x".repeat(201), "\ntext", "text\x7f"])("rejects a bad label before writing: %j", async graphLabel => {
    const result = await invoke({ graphLabel });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("kg_graph_label");
    expect(await read()).toMatchObject({ graphLabel: null });
  });
  it("reports complete sources, unchanged boot identity and customer mode", async () => {
    const graph = await import("../kg-graph-source.js");
    graph.setStardogValues({ namespace: "https://example.org/", graphName: "graph", db: "db" });
    const boot = source.getBootKgRefreshSource();
    expect(await read({ graphLabel: "x".repeat(200) })).toMatchObject({ missing: [], restartNeeded: true, bootSource: boot });
    expect(source.getBootKgRefreshSource()).toEqual(boot);
    source.setBootKgRefreshSource(source.resolveKgRefreshSource(null, { ...settings.getOrchestratorSettings(), kgNamespace: "https://example.org/", kgGraphName: "graph", kgStardogDb: "db" }));
    expect(await read()).toMatchObject({ restartNeeded: false });
    // The label is read when the envelope is built, so a label change needs no restart.
    expect(await read({ graphLabel: "changed" })).toMatchObject({ restartNeeded: false });
    // A required value still needs one.
    const graphRow = await import("../kg-graph-source.js");
    graphRow.setStardogValues({ namespace: "https://changed.example.org/" });
    expect(await read()).toMatchObject({ restartNeeded: true });
    graphRow.setStardogValues({ namespace: "https://example.org/" });
    vi.stubEnv("KG_SOURCE_REPO", "customer/repo");
    expect(await read()).toMatchObject({ missing: [], restartNeeded: false });
  });
  it("refuses a user", async () => {
    expect((await invoke({ graphLabel: "Base graph" }, "user")).isError).toBe(true);
    expect((await read()).graphLabel).toBeNull();
  });
  it("changes only the base row and leaves the running source unchanged", async () => {
    const graph = await import("../kg-graph-source.js");
    graph.setStardogValues({ namespace: "https://example.org/", graphName: "graph", db: "db" });
    const before = graph.getStardogValues();
    const boot = source.getBootKgRefreshSource();
    const setter = vi.spyOn(settings, "setOrchestratorSetting");

    expect(await read({ graphLabel: "Base graph" })).toMatchObject({
      saved: true, missing: [], restartNeeded: true,
    });

    expect(setter.mock.calls).toEqual([["kgGraphLabel", "Base graph"]]);
    expect(graph.getStardogValues()).toEqual(before);
    expect(source.getBootKgRefreshSource()).toEqual(boot);
  });
});


function adminToolArgs(name: string, fallback: Record<string, unknown>): Record<string, unknown> {
  if (name === "set_builddown_access") return { subject: "grant-test", on: true };
  return name === "deliver_github_webhook"
    ? { event: "pull_request", deliveryId: "unit-delivery", payload: {} }
    : fallback;
}

describe("deliver_github_webhook", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([SYSTEM_ADMIN, HUMAN_USER, NO_ROLE, serviceCaller({ grants: ["deploy"] })])("refuses a caller without the webhooks grant: %j", async caller => {
    const calls: RunCall[] = [];
    const result = await deliverGithubWebhookTool(fakeContext("deliver_github_webhook", calls), {
      caller, args: adminToolArgs("deliver_github_webhook", {}) as { event: string; deliveryId: string; payload: Record<string, unknown> },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("forbidden: deliver_github_webhook requires the webhooks grant");
    expect(calls).toEqual([]);
  });

  it("admits a webhooks-only caller and leaves non-builddown mode untouched", async () => {
    vi.stubEnv("GITHUB_TOKEN_SOURCE", "local");
    const calls: RunCall[] = [];
    const result = await deliverGithubWebhookTool(fakeContext("deliver_github_webhook", calls), {
      caller: serviceCaller({ grants: ["webhooks"] }),
      args: { event: "ping", deliveryId: "unit-delivery", payload: {} },
    });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({ status: "not in builddown mode" });
    expect(calls).toEqual([]);
  });

  it("rejects oversized UTF-8 args before dispatch", async () => {
    const calls: RunCall[] = [];
    const result = await deliverGithubWebhookTool(fakeContext("deliver_github_webhook", calls), {
      caller: serviceCaller({ grants: ["webhooks"] }),
      args: { event: "ping", deliveryId: "unit-delivery", payload: { text: "é".repeat(600_000) } },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("payload-too-large");
    expect(calls).toEqual([]);
  });

  it("rejects extra fields at the strict SDK boundary", async () => {
    const calls: RunCall[] = [];
    await expect(invokeModelTool(deliverGithubWebhookTool, "deliver_github_webhook", {
      ...adminToolArgs("deliver_github_webhook", {}), unexpected: true,
    }, calls)).rejects.toThrow("deserialize");
    expect(calls).toEqual([]);
  });
});

describe("grant-only discovery", () => {
  it("propagates published authority and lists a webhook only for its grant", async () => {
    const fake = fakeFetch({ [DISCOVERY]: [{ json: { handlers: [{
      name: "deliver_github_webhook",
      metadata: { "mcp.type": "tool", "mcp.role": "admin", "mcp.operation": "write", "mcp.grant": "webhooks", "mcp.grantOnly": "true" },
    }] } }] });
    const tools = await discoverTools({ fetchImpl: fake.fetch });
    expect(tools[0]).toMatchObject({ operation: "write", grant: "webhooks", grantOnly: true });
    expect(tools.filter(t => toolAllowsCaller(t, serviceCaller({ grants: ["webhooks"] })))).toHaveLength(1);
    expect(tools.filter(t => toolAllowsCaller(t, SYSTEM_ADMIN))).toEqual([]);
    expect(tools.filter(t => toolAllowsCaller(t, HUMAN_USER))).toEqual([]);
    expect(toolAllowsCaller({ ...tools[0], grant: undefined }, SYSTEM_ADMIN)).toBe(false);
  });
});

describe("toolAllowsCaller — machine callers on writes (AII-2511)", () => {
  const userWrite = (grant?: "deploy") => ({
    name: "user_write",
    description: "",
    inputSchema: {},
    role: "user" as const,
    operation: "write" as const,
    ...(grant ? { grant } : {}),
  });

  it("hides a role-user write from a grantless service caller and from an unrelated grant", () => {
    const tool = userWrite();
    expect(toolAllowsCaller(tool, serviceCaller())).toBe(false);
    expect(toolAllowsCaller(tool, serviceCaller({ grants: ["deploy", "projects"] }))).toBe(false);
  });

  it("shows a role-user write to a service caller holding the declared grant", () => {
    expect(toolAllowsCaller(userWrite("deploy"), serviceCaller({ grants: ["deploy"] }))).toBe(true);
    expect(toolAllowsCaller(userWrite("deploy"), serviceCaller({ grants: ["projects"] }))).toBe(false);
  });

  it("shows a role-user write to human user, human admin and system callers", () => {
    const tool = userWrite();
    expect(toolAllowsCaller(tool, HUMAN_USER)).toBe(true);
    expect(toolAllowsCaller(tool, { kind: "human", email: "admin@example.com", role: "admin", grants: [] })).toBe(true);
    expect(toolAllowsCaller(tool, SYSTEM_ADMIN)).toBe(true);
  });

  it("keeps a user read visible to a grantless service caller", () => {
    expect(toolAllowsCaller({ ...userWrite(), name: "user_read", operation: "read" }, serviceCaller())).toBe(true);
  });

  it("keeps an admin write hidden from a service caller and visible to an admin", () => {
    const adminWrite = { ...userWrite(), role: "admin" as const };
    expect(toolAllowsCaller(adminWrite, serviceCaller())).toBe(false);
    expect(toolAllowsCaller(adminWrite, { kind: "human", email: "admin@example.com", role: "admin", grants: [] })).toBe(true);
  });
});

describe("set_builddown_access", () => {
  it("saves in one named step, audits the opaque subject, and declares access-only write authority", async () => {
    const { modules: { tools, access } } = await testDb({ modules: {
      tools: () => import("../restate/tools.js"), access: () => import("../access-entries.js"),
    } });
    const calls: RunCall[] = [];
    const audit = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const result = await tools.setBuilddownAccessTool(fakeContext("set_builddown_access", calls), {
        caller: serviceCaller({ grants: ["access"] }), args: { subject: "u-9", on: false },
      });
      expect(JSON.parse(result.content[0].text)).toEqual({ status: "saved" });
      expect(calls.map(c => c.name)).toEqual(["save builddown access"]);
      expect(access.isBuilddownAccessOff({ provider: "builddown", sub: "u-9" })).toBe(true);
      expect(audit.mock.calls.some(c => String(c[0]).includes("subject=u-9 on=false"))).toBe(true);
      const source = readFileSync("src/restate/tools.ts", "utf8");
      const block = source.slice(source.indexOf("export const setBuilddownAccessTool"), source.indexOf("export const DeliverGithubWebhookArgsSchema"));
      expect(block).toContain('role: "admin"');
      expect(block).toContain('grant: "access"');
      expect(block).toContain('grantOnly: true');
      expect(block).toContain('operation: "write"');
    } finally { audit.mockRestore(); }
  });
});

describe("model settings tools", () => {
  it("reads for users, saves one model for admins, refuses user writes and returns JSON 400 envelopes", async () => {
    const { getModelSettingsTool, setModelSettingsTool } = await import("../restate/tools.js");
    const settings = { model: { contextTokens: 123 } };
    const get = vi.fn().mockResolvedValue(settings);
    const set = vi.fn().mockResolvedValue(settings);
    const objectClient = vi.fn().mockReturnValue({ get, set });
    const ctx = { ...fakeContext("get_model_settings"), objectClient } as unknown as restate.Context;
    const result = await getModelSettingsTool(ctx, { caller: HUMAN_USER, args: { backend: "fly-machines" } });
    expect(result.structuredContent).toEqual({ backend: "fly-machines", settings });
    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual({ type: "text", text: JSON.stringify(settings, null, 2) });
    expect(JSON.parse(result.content[1].text)).toEqual({ allowedKeys: MODEL_SETTING_KEYS });
    expect(JSON.parse(result.content[1].text).allowedKeys).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "body", description: expect.any(String), valueType: "object", harness: "both" }),
      expect.objectContaining({ name: "contextTokens", description: expect.any(String), valueType: "integer", harness: "claude" }),
      expect.objectContaining({ name: "env", description: expect.any(String), valueType: "string-map", harness: "claude" }),
    ]));
    expect(objectClient).toHaveBeenCalledWith(expect.objectContaining({ name: "ModelSettings" }), "fly-machines");
    expect((await setModelSettingsTool(ctx, { caller: HUMAN_USER, args: { backend: "fly-machines", model: "model", entry: settings.model } })).isError).toBe(true);
    expect(set).not.toHaveBeenCalled();
    const saved = await setModelSettingsTool(ctx, { caller: SYSTEM_ADMIN, args: { backend: "fly-machines", model: "model", entry: settings.model } });
    expect(saved.content).toHaveLength(2);
    expect(saved.content[0]).toEqual(result.content[0]);
    expect(JSON.parse(saved.content[1].text)).toEqual({ results: { contextTokens: { status: "applied" } } });
    expect(saved.structuredContent).toEqual({
      backend: "fly-machines", settings, results: { contextTokens: { status: "applied" } },
    });
    expect(set).toHaveBeenCalledWith({ model: "model", entry: settings.model });
    set.mockRejectedValue(new restate.TerminalError('Invalid entry "model".', { errorCode: 400 }));
    const bad = await setModelSettingsTool(ctx, { caller: SYSTEM_ADMIN, args: { backend: "fly-machines", model: "model", entry: settings.model } });
    expect(bad.content).toHaveLength(1);
    expect(JSON.parse(bad.content[0].text)).toEqual({ status: 400, body: { error: 'Invalid entry "model".' } });
    expect(bad.structuredContent).toEqual({ refused: { status: 400, error: 'Invalid entry "model".' } });
  });
  it("reports one result per key of a save, including a JSON-text entry", async () => {
    const { setModelSettingsTool } = await import("../restate/tools.js");
    const entry = { contextTokens: 123, aii2410Unknown: true };
    const stored = { model: entry };
    const set = vi.fn().mockResolvedValue(stored);
    const ctx = { ...fakeContext("set_model_settings"), objectClient: vi.fn().mockReturnValue({ set }) } as unknown as restate.Context;
    for (const input of [entry, JSON.stringify(entry)]) {
      const result = await setModelSettingsTool(ctx, { caller: SYSTEM_ADMIN, args: { backend: "fly-machines", model: "model", entry: input } });
      expect(result.content).toHaveLength(2);
      expect(JSON.parse(result.content[0].text)).toEqual(stored);
      expect(JSON.parse(result.content[1].text)).toEqual({
        results: {
          contextTokens: { status: "applied" },
          aii2410Unknown: { status: "unsupported", reason: "unknown_setting" },
        },
      });
    }
    expect(set).toHaveBeenCalledWith({ model: "model", entry });
  });
  it.each(['{"contextTokens":1000000}', "null"])("normalizes JSON text %s before saving", async (entry) => {
    const { setModelSettingsTool } = await import("../restate/tools.js");
    const set = vi.fn().mockResolvedValue({});
    const ctx = { ...fakeContext("set_model_settings"), objectClient: vi.fn().mockReturnValue({ set }) } as unknown as restate.Context;
    const result = await setModelSettingsTool(ctx, { caller: SYSTEM_ADMIN, args: { backend: "fly-machines", model: "test-json", entry } });
    expect(set).toHaveBeenCalledWith({ model: "test-json", entry: JSON.parse(entry) });
    // A removal answers with the map alone; a save adds the per-key results.
    expect(result.content).toHaveLength(JSON.parse(entry) === null ? 1 : 2);
  });
  it("answers a removal and a refused save with one text item", async () => {
    const { setModelSettingsTool } = await import("../restate/tools.js");
    const before = { model: { contextTokens: 123 } };
    const set = vi.fn().mockResolvedValue(before);
    const ctx = { ...fakeContext("set_model_settings"), objectClient: vi.fn().mockReturnValue({ set }) } as unknown as restate.Context;
    const removed = await setModelSettingsTool(ctx, { caller: SYSTEM_ADMIN, args: { backend: "fly-machines", model: "model", entry: null } });
    expect(removed.content).toHaveLength(1);
    expect(removed.content[0]).toEqual({ type: "text", text: JSON.stringify(before, null, 2) });
    // A removal answers with the map alone, so no `results` key is added.
    expect(removed.structuredContent).toEqual({ backend: "fly-machines", settings: before });
    expect(set).toHaveBeenCalledWith({ model: "model", entry: null });
  });

  it.each(["{", "[]", "1", '"text"'])("refuses bad JSON entry %s without saving", async (entry) => {
    const { setModelSettingsTool } = await import("../restate/tools.js");
    const set = vi.fn();
    const ctx = { ...fakeContext("set_model_settings"), objectClient: vi.fn().mockReturnValue({ set }) } as unknown as restate.Context;
    const result = await setModelSettingsTool(ctx, { caller: SYSTEM_ADMIN, args: { backend: "fly-machines", model: "test-json", entry } });
    expect(result.content).toHaveLength(1);
    expect(JSON.parse(result.content[0].text)).toEqual({ status: 400, body: { error: expect.stringMatching(/JSON.*object or null/) } });
    expect(set).not.toHaveBeenCalled();
  });

  it("declares read/write roles", () => {
    const source = readFileSync("src/restate/tools.ts", "utf8");
    const read = source.split("export const getModelSettingsTool = tool(")[1].split("\n  async (")[0];
    const write = source.split("export const setModelSettingsTool = tool(")[1].split("\n  async (")[0];
    expect(read).toContain('role: "user"');
    expect(read).toContain('operation: "read"');
    expect(write).toContain("JSON text");
    expect(write).toContain('role: "admin"');
    expect(write).toContain('operation: "write"');
  });
});

describe("get_chatgpt_plan_status", () => {
  let tools: typeof ToolsModule;
  let pairing: typeof import("../chatgpt-pairing.js");

  beforeEach(async () => {
    const { modules } = await testDb({
      modules: {
        tools: () => import("../restate/tools.js"),
        store: () => import("../agent-config-store.js"),
        pairing: () => import("../chatgpt-pairing.js"),
      },
    });
    ({ tools, pairing } = modules);
    modules.store.saveAccountProfileRevision({
      profileId: "chatgpt-plan", revision: 1, identity: "ChatGPT plan", agent: "codex",
      provider: "openai", authMode: "codex-subscription",
    });
  });

  afterEach(() => { vi.restoreAllMocks(); });

  function read(lastOutcome: () => Promise<unknown>) {
    const ctx = { ...fakeContext("get_chatgpt_plan_status"), objectClient: () => ({ lastOutcome }) } as unknown as restate.Context;
    return tools.getChatGptPlanStatusTool(ctx, { caller: serviceCaller({ grants: ["projects"] }), args: { profileId: "chatgpt-plan" } });
  }

  it("answers a fixed text, with no error detail or log line of it, when the status read throws", async () => {
    vi.spyOn(pairing, "readPairingStatus").mockRejectedValue(new Error("secret-token-value"));
    const logs = ["log", "warn", "error"].map((level) => vi.spyOn(console, level as "log").mockImplementation(() => {}));

    const result = await read(async () => null);

    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "could-not-read-the-status" }] });
    expect(JSON.stringify(logs.flatMap((spy) => spy.mock.calls))).not.toContain("secret-token-value");
  });

  it("reports lastRefresh unknown when the object call fails", async () => {
    const result = await read(async () => { throw new Error("ingress down"); });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ connected: false, email: null, secondsLeft: null, lastRefresh: "unknown" });
  });

  it("rethrows a suspension of the object call", async () => {
    const suspended = new restate.RestateError("suspended", { errorCode: 599 });

    await expect(read(async () => { throw suspended; })).rejects.toBe(suspended);
  });
});
