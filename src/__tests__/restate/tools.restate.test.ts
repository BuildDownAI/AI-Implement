import { modelSettings } from "../../restate/model-settings.js";
import { MODEL_SETTING_KEYS } from "../../model-settings.js";
import { initAccessEntriesTable } from "../../access-entries.js";
import { kgSearchSidecarFixture, recordedKgSearchRow } from "../helpers/fixtures/kg-search.js";
import { expectDurationMs } from "./kg-refresh-workflow-fixture.js";
import { OPENROUTER_COST_TOOL_TIMEOUT_MS } from "../../openrouter-cost-limits.js";
import { initKeyBindingsTable } from "../../key-bindings.js";
import { fakeFetch } from "../helpers/fake-fetch.js";
import { createModelAuthRuntime } from "../../model-auth-runtime.js";
import { discoverTools, toolAllowsCaller, toolOperation, resetToolOperationCache, callTool, type DiscoverToolsDeps } from "../../restate/tools-client.js";
import { getReviewerScorecard } from "../../report-card.js";
import { createModelProtectedSecrets } from "../../model-protected-secrets.js";
import { makeStageAgentDefaults, makeStageAgentProfile, makeMapping, makeProvider, makeRegistry, makeAddonManifest } from "../helpers/builders.js";
import { loadedAddon, seedAddonRecord } from "../helpers/fixtures/addons.js";
import { initAddonRecordTables } from "../../addon-record.js";
import { getProjectStageConfig, listAccountProfiles, getOrchestratorDefaults, saveAccountProfileRevision, setOrchestratorDefaults, setProjectConfigured } from "../../agent-config-store.js";
import { createSession } from "../../admin-session.js";
import { handleAdminRequest } from "../../admin.js";
import { initReconciliationTable } from "../../reconciliation.js";
import { readFileSync } from "node:fs";
import { createModelPrices, type ModelPrice } from "../../restate/model-prices.js";
import { setObjectState } from "./harness.js";
// Binary-backed round-trip coverage for the orchestratorTools service (src/restate/tools.ts,
// AII-710) — a real Restate server (the binary) journals the ingress body and
// delivers it to our in-process endpoint, proving the role assertion and the discovery
// metadata work through the real wire, not just against the unit-level fakes in
// tools.test.ts. Shape mirrors src/__tests__/restate/harness.restate.test.ts exactly.
//
// Run with `npm run test:restate` (binary runtime, no Docker); excluded from `npm test`.
import * as restate from "@restatedev/restate-sdk";
import type { RestateEnvironment } from "./harness.js";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { orchestratorTools, tool, addonTool, buildAddonTool, createOrchestratorTools, setGithubWebhookToolDeps, setOpenRouterCostCredentialDeps, setReviewFixAttemptsFacade, setProviderRegistry, type ToolResponse } from "../../restate/tools.js";
import type { ReviewFixAttemptsFacade, ReviewFixAttemptDetail } from "../../admin.js";
import type { SelfDeployRecord, SelfDeployStartResult, SelfDeployStatus } from "../../restate/self-deploy.js";
import { serviceCaller, systemCaller, type Caller } from "../../mcp-identity.js";
import { PickupLabelCaseError } from "../../providers/types.js";
import * as dedup from "../../dedup.js";
import { initDispatchBreakerTable } from "../../dispatch-breaker.js";
import { initLogTable } from "../../log.js";
import { initMappingsTable, getMappings, upsertMapping } from "../../config.js";
import { initSettingsTable, setRunnerMode } from "../../runner-mode.js";
import { getFlySessionsConfig, refreshRunnerBackendCache, resetRunnerBackendCache } from "../../orchestrator-settings.js";
import { EPHEMERAL_FULL_ACCESS_EXTRA_ENV, EPHEMERAL_FULL_ACCESS_ASSERTION } from "../../model-auth-contract.js";
import { setKgMemoryProvider, type KgToolResult, type MemoryProvider } from "../../kg-provider.js";
import { createSetupChecks } from "../../restate/setup-checks.js";
import type { SetupCheckRun } from "../../setup-checks/index.js";
import { VARIANTS, attachInvocation, eventually, journalEntries, journalText, callObject, callService, gate, queryInvocations, replaceEndpoint, startRetryEnabled, startVariants, stopAll } from "./harness.js";
import { queryNonCompletedInvocations } from "../../restate/admin-api.js";
import { getWorkflowSyncByTeam } from "../../workflow-sync-queue.js";

// Supply valid inputs so registry-wide grant checks reach authorization even for
// strict schemas, which reject unrelated shared fixture fields at ingress.
function adminToolArgs(name: string, fallback: Record<string, unknown>): Record<string, unknown> {
  if (name === "set_builddown_access") return { subject: "grant-test", on: true };
  switch (name) {
    case "set_model_settings": return { backend: "fly-machines", model: "test", entry: {} };
    case "set_ab_test_share": return { teamKey: "BDS", every: 3 };
    case "create_issue": return { teamKey: "BDS", title: "Grant test", body: "" };
    case "get_fly_setup": return {};
    case "get_run_details": return { jobId: 1 };
    case "check_openrouter_costs": return { dispatchId: "cost-check" };
    case "get_project_stage_settings": return { teamKey: "BDS" };
    case "unpark_issue": return { identifier: "CON-146" };
    case "set_project_agent_mode": return { teamKey: "BDS", mode: "legacy" };
    case "apply_creation_settings": return { settings: { stageDefaults: "legacy" } };
    case "set_project_execution_mode": return { teamKey: "BDS", mode: "github-actions" };
    case "update_project_settings": return { teamKey: "BDS", settings: { maxTurns: 10 } };
    case "start_deploy": return { branch: "testing", requestedBy: "test" };
    case "add_model_account": return {
      profileId: "grant-test", identity: "operator", agent: "claude",
      provider: "openrouter", authMode: "openrouter-api-key",
    };
    case "set_project_stage": return { teamKey: "BDS", stage: "implementation" };
    case "set_kg_graph_source": return { source: "sidecar" };
    case "deliver_github_webhook": return { event: "pull_request", deliveryId: "grant-test-delivery", payload: {} };
    // Strict empty args: the shared permissive fields would be an ingress 400, not a role refusal.
    case "create_admin_sign_in_link": return {};
    default: return fallback;
  }
}

// The refusal a caller without authority gets for `name`. Most admin tools require the
// admin role; `deliver_github_webhook` is grant-only, so its message names the grant.
function forbiddenText(name: string): string {
  if (name === "set_builddown_access") return "forbidden: set_builddown_access requires the access grant";
  return name === "deliver_github_webhook"
    ? "forbidden: deliver_github_webhook requires the webhooks grant"
    : `forbidden: ${name} requires the admin role`;
}

// A second service, built with tool(), whose only handler throws — proves the wrapper's
// try/catch (not just get_tenant_health's own well-behaved body) turns a thrown error into
// an isError result instead of letting Restate retry a hung handler forever.
const alwaysThrows = tool(
  { description: "always throws, for the isError-not-retried regression test", input: z.object({}), role: "user", operation: "read" },
  async (): Promise<ToolResponse> => {
    throw new Error("boom");
  },
);

const failingTools = restate.service({
  name: "failingTools",
  handlers: { always_throws: alwaysThrows },
});

// A third service whose handler awaits ctx.sleep() — a real durable timer that can force
// the current attempt to suspend. Proves the wrapper's try/catch does not intercept
// Restate's own suspension signal (thrown internally while unwinding a suspending await)
// and convert it into a false isError result; the SDK must be left to suspend and resume
// the invocation on its own.
const sleepThenSucceed = tool(
  {
    description: "sleeps via ctx.sleep, then succeeds — regression test for the wrapper not swallowing suspension",
    input: z.object({}),
    role: "user",
    operation: "read",
  },
  async (ctx): Promise<ToolResponse> => {
    await ctx.sleep(50);
    return { content: [{ type: "text", text: "done" }] };
  },
);

const suspendingTools = restate.service({
  name: "suspendingTools",
  handlers: { sleep_then_succeed: sleepThenSucceed },
});

// A fourth service, deliberately built WITHOUT tool() — tool() converts every handler throw
// into a completed isError result specifically so a /mcp call is never held open by Restate's
// own retry loop (its own doc comment), which means none of the six real write tools ever let
// Restate retry an invocation. Demonstrating the retry+idempotency-key primitive those writes
// now carry a key for (AII-713) needs a raw handler that lets a throw reach the SDK instead.
let idempotentAttempts = 0;
const idempotentTools = restate.service({
  name: "idempotentTools",
  handlers: {
    throws_once_then_succeeds: async (): Promise<{ attempt: number }> => {
      idempotentAttempts += 1;
      if (idempotentAttempts === 1) {
        throw new Error("transient failure on the first attempt");
      }
      return { attempt: idempotentAttempts };
    },
  },
});

// A fifth service, built WITH tool() (unlike idempotentTools above), whose handler increments
// one module counter inside ctx.run and a second outside it. This is the observable proof
// behind AII-717's rule (docs/restate.md § "Every side effect in a handler goes inside
// ctx.run..."): under the alwaysReplay container variant the server forces a replay at the
// handler's one durable step, so code before that step (outsideCounter) runs again on the
// replay while the step itself (insideCounter, journaled by ctx.run) is recovered from the
// journal and not re-executed. Only run against the "alwaysReplay" environment — disableRetries
// gives no replay to observe.
let replayInsideCounter = 0;
let replayOutsideCounter = 0;
const replayCounterTool = tool(
  {
    description: "increments a counter inside ctx.run and one outside, for the alwaysReplay regression test",
    input: z.object({}),
    role: "user",
    operation: "read",
  },
  async (ctx): Promise<ToolResponse> => {
    replayOutsideCounter += 1;
    await ctx.run("increment-inside", () => {
      replayInsideCounter += 1;
      return replayInsideCounter;
    });
    return { content: [{ type: "text", text: "done" }] };
  },
);

const replayCounterTools = restate.service({
  name: "replayCounterTools",
  handlers: { increment: replayCounterTool },
});

// Echoing the caller proves grants survive serde; execution counts prove denials
// return before the handler body, including on the replay runtime.
let authorizationExecutions = 0;
const authorizationHandler = async (_ctx: restate.Context, input: { caller: Caller }): Promise<ToolResponse> => {
  authorizationExecutions += 1;
  return { content: [{ type: "text", text: JSON.stringify(input.caller) }] };
};
const authorizationTools = restate.service({
  name: "authorizationTools",
  handlers: {
    read: tool({ description: "test read", input: z.object({}), role: "user", operation: "read" }, authorizationHandler),
    admin: tool({ description: "test admin", input: z.object({}), role: "admin", operation: "write" }, authorizationHandler),
    projects: tool({ description: "test projects", input: z.object({}), role: "admin", grant: "projects", operation: "write" }, authorizationHandler),
    secrets: tool({ description: "test secrets", input: z.object({}), role: "admin", grant: "secrets", operation: "write" }, authorizationHandler),
    deploy: tool({ description: "test deploy", input: z.object({}), role: "admin", grant: "deploy", operation: "write" }, authorizationHandler),
    // AII-2511: the user-role write shapes — one with no declared grant (unpark_issue's
    // shape) and one that declares a grant, so a machine caller can be admitted by it.
    userwrite: tool({ description: "test user write", input: z.object({}), role: "user", operation: "write" }, authorizationHandler),
    usergrant: tool({ description: "test user write with a grant", input: z.object({}), role: "user", grant: "deploy", operation: "write" }, authorizationHandler),
  },
});

// A counting stand-in for the SelfDeploy object that start_deploy and get_deploy_posture address.
let selfDeployStarts = 0;
let selfDeployStatusThrows = false;
let selfDeployRecord: SelfDeployRecord | null = null;
let applyGate = gate("apply");
const stubDeployRecord: SelfDeployRecord = {
  deployId: "deploy-1", phase: "draining", target: { repo: "owner/repo", branch: "testing", commit: "a".repeat(40), image: "registry.fly.io/img:testing-aaaaaaa", source: "published" },
  requestedBy: "cp", startedAt: 1, finishedAt: null, reason: null,
};
const selfDeployStub = restate.object({
  name: "SelfDeploy",
  handlers: {
    apply: async (ctx: restate.ObjectContext) => { await ctx.run("blocked apply", () => applyGate.wait()); },
    start: async (_ctx: restate.ObjectContext, _input: unknown): Promise<SelfDeployStartResult> => {
      selfDeployStarts++;
      return { deployId: stubDeployRecord.deployId, commit: stubDeployRecord.target.commit, image: stubDeployRecord.target.image, alreadyActive: false };
    },
    status: restate.handlers.object.shared(async (_ctx: restate.ObjectSharedContext): Promise<SelfDeployStatus> => {
      if (selfDeployStatusThrows) throw new restate.TerminalError("unavailable");
      return { deploy: selfDeployRecord, options: { applyFlyToml: false, buildOnFly: false } };
    }),
  },
});

interface ToolCallResult {
  content?: Array<{ type: string; text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

const SYSTEM = { kind: "system", email: null, role: "admin" } as const;

/** get_tenant_health reads SetupChecks, so it is registered beside the tools, running these canned checks. */
const SETUP_RUN: SetupCheckRun = {
  checkedAt: 4242,
  results: [{ id: "restate", title: "Restate engine", group: "orchestrator", tier: "core", onAdminPath: true, state: "fail", detail: "The sidecar is exited", fix: "Read the [restate] lines" }],
};
const setupChecks = createSetupChecks({
  runChecks: async () => SETUP_RUN,
  runChecksQuietly: async () => SETUP_RUN,
  runProjectChecks: async () => null,
  runOrchestratorWideChecks: async () => SETUP_RUN,
  mappedProjects: () => [],
  runScope: async () => null,
});

describe("orchestratorTools (Restate)", () => {
  let environments: Map<string, RestateEnvironment>;

  beforeAll(async () => {
    // get_tenant_health reads comment_gapfill_queue via dedup.getDb(); DEDUP_DB_PATH is
    // ":memory:" in vitest.restate.config.ts, so this just needs the schema created once.
    dedup.getDb();
    // getInFlightJobs (src/log.ts) reads dispatch_log, which getDb() does not create.
    initLogTable();
    initAccessEntriesTable();
    initKeyBindingsTable();
    initReconciliationTable();
    // get_tenant_health also reads `mappings` (getMappings) and `settings` (getRunnerMode).
    initMappingsTable();
    initSettingsTable();
    // get_issue_dispatch_status reads the breaker for every identifier, as boot's table always allows.
    initDispatchBreakerTable();
    // One fixture mapping for list_projects, with a non-empty extra_env the handler must drop.
    dedup.getDb().prepare(
      "INSERT INTO mappings (team_key, owner, repo, workflow_file, default_branch, extra_env) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("BDS", "BuildDownAI", "skills", "claude.yml", "testing", JSON.stringify({ SUPER_SECRET: "leak-me" }));
    setKgMemoryProvider(null);

    environments = await startVariants([modelSettings, createModelPrices({ issuer: () => "https://prices.example", fetch: (...args) => fetch(...args) }), orchestratorTools, failingTools, suspendingTools, idempotentTools, replayCounterTools, authorizationTools, selfDeployStub, setupChecks]);
  }, 60_000);

  afterAll(async () => {
    await stopAll(environments);
  });

  it.each(VARIANTS.map(([label]) => label))("model settings JSON text saves, validates and removes (%s)", async (label) => {
    const env = environments.get(label)!;
    const backend = "fly-machines";
    const model = `aii-2402-json-test-${label}`;
    const invoke = (name: string, args: Record<string, unknown>) =>
      callService<ToolResponse>(env.baseUrl(), "orchestratorTools", name, { caller: SYSTEM, args });
    const save = (entry: unknown) => invoke("set_model_settings", { backend, model, entry });
    // The read helper keeps selecting content[0]: the map must stay the first item.
    const read = async () => JSON.parse((await invoke("get_model_settings", { backend })).content[0].text);
    const beforeAnswer = await invoke("get_model_settings", { backend });
    expect(beforeAnswer.content).toHaveLength(2);
    expect(JSON.parse(beforeAnswer.content[1].text)).toEqual({ allowedKeys: MODEL_SETTING_KEYS });
    const before = await read();
    try {
      const objectAnswer = await save({ contextTokens: 1000000 });
      expect(objectAnswer.content).toHaveLength(2);
      expect(JSON.parse(objectAnswer.content[1].text)).toEqual({ results: { contextTokens: { status: "applied" } } });
      expect(await read()).toEqual({ ...before, [model]: { contextTokens: 1000000 } });
      const textAnswer = await save('{"contextTokens":1000000}');
      expect(textAnswer).toEqual(objectAnswer);
      const unknownAnswer = await save({ contextTokens: 1000000, aii2410Unknown: true });
      expect(unknownAnswer.content).toHaveLength(2);
      expect(JSON.parse(unknownAnswer.content[0].text)).toEqual({ ...before, [model]: { contextTokens: 1000000, aii2410Unknown: true } });
      expect(JSON.parse(unknownAnswer.content[1].text)).toEqual({
        results: {
          contextTokens: { status: "applied" },
          aii2410Unknown: { status: "unsupported", reason: "unknown_setting" },
        },
      });
      const saved = await read();
      expect(saved).toEqual({ ...before, [model]: { contextTokens: 1000000, aii2410Unknown: true } });
      for (const entry of ["{", "[]", "1", '"text"']) {
        const answer = await save(entry);
        expect(answer.content).toHaveLength(1);
        expect(JSON.parse(answer.content[0].text)).toEqual({ status: 400, body: { error: expect.stringMatching(/JSON.*object or null/) } });
        expect(await read()).toEqual(saved);
      }
      const invalidObject = await save({ contextTokens: 0 });
      expect(invalidObject.content).toHaveLength(1);
      expect(JSON.parse(invalidObject.content[0].text)).toEqual({ status: 400, body: { error: expect.any(String) } });
      expect(await save('{"contextTokens":0}')).toEqual(invalidObject);
      expect(await read()).toEqual(saved);
      const removed = await save("null");
      expect(removed.content).toHaveLength(1);
      expect(JSON.parse(removed.content[0].text)).toEqual(before);
      expect(await read()).toEqual(before);
      await save({ contextTokens: 1000000 });
      const removedObject = await save(null);
      expect(removedObject.content).toHaveLength(1);
      expect(removedObject).toEqual(removed);
      expect(await read()).toEqual(before);
    } finally {
      await save(null);
    }
  });

  it.each(VARIANTS.map(([label]) => label))("reads stored stage settings with safe accounts (%s)", async (label) => {
    const env = environments.get(label)!;
    const teamKey = "STAGEREAD";
    upsertMapping(teamKey, makeMapping());
    const request = { caller: SYSTEM, args: { teamKey } };
    const invoke = (key = teamKey) => callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "get_project_stage_settings", { ...request, args: { teamKey: key } });
    try {
      const accounts = () => listAccountProfiles().map(({ profileId, agent, provider, authMode, status }) => ({ profileId, agent, provider, authMode, status }));
      expect(JSON.parse((await invoke()).content[0].text)).toEqual({ teamKey, agentMode: "legacy", revision: null, accounts: accounts() });
      saveAccountProfileRevision({ profileId: "stage-read", revision: 1, identity: "PRIVATE IDENTITY", agent: "claude",
        provider: "anthropic", authMode: "anthropic-api-key", metadata: { credentialRef: "model-account:stage-read" } });
      saveAccountProfileRevision({ profileId: "stage-primary", revision: 1, identity: "PRIVATE PRIMARY", agent: "claude",
        provider: "anthropic", authMode: "anthropic-api-key" });
      const secrets = createModelProtectedSecrets({ env: { RUNNER_TOKEN_SECRET: "stage-read-encryption" } });
      expect(secrets.write("model-account:stage-read", "PRIVATE-STORED-API-KEY").ok).toBe(true);
      const written = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "set_project_stage", {
        caller: SYSTEM, args: { teamKey, stage: "implementation", agent: "claude", provider: "anthropic", model: "claude-sonnet-4-6", accountProfileId: "stage-primary", invocationTimeoutMs: 60000, abTest: true, fallbackModel: "claude-sonnet-4-6", fallbackAccountProfileId: "stage-read" },
      });
      expect(written.isError, written.content[0].text).toBeFalsy();
      const response = await invoke();
      const answer = JSON.parse(response.content[0].text);
      const stored = getProjectStageConfig(teamKey)!;
      expect(answer).toEqual({ teamKey, agentMode: stored.config.mode, revision: stored.revision, stages: stored.config.stages, accounts: accounts() });
      expect(Object.keys(answer).sort()).toEqual(["accounts", "agentMode", "revision", "stages", "teamKey"]);
      expect(answer.stages).toEqual({ implementation: { agent: "claude", provider: "anthropic", model: "claude-sonnet-4-6", accountProfileId: "stage-primary", invocationTimeoutMs: 60000, abTest: true, fallbackModel: "claude-sonnet-4-6", fallbackAccountProfileId: "stage-read" } });
      for (const account of answer.accounts) expect(Object.keys(account).sort()).toEqual(["agent", "authMode", "profileId", "provider", "status"]);
      for (const secret of ["PRIVATE-STORED-API-KEY", "PRIVATE IDENTITY", "model-account:stage-read"]) expect(response.content[0].text).not.toContain(secret);
      expect(await invoke("UNKNOWN-STAGE-READ")).toEqual({
        isError: true,
        structuredContent: { refused: { status: 404, error: "mapping-not-found" } },
        content: [{ type: "text", text: "mapping-not-found" }],
      });
      const denied = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "get_project_stage_settings", {
        caller: { kind: "human", email: "user@example.com", role: "user" }, args: { teamKey },
      });
      expect(denied).toEqual({ isError: true, content: [{ type: "text", text: "forbidden: get_project_stage_settings requires the admin role" }] });
      const invalid = await fetch(env.baseUrl() + "/orchestratorTools/get_project_stage_settings", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...request, args: { teamKey, extra: true } }),
      });
      expect(invalid.ok).toBe(false);
    } finally {
      const db = dedup.getDb();
      db.prepare("DELETE FROM stage_agent_config_revisions WHERE scope_kind = 'project' AND scope_key = ?").run(teamKey);
      db.prepare("DELETE FROM mappings WHERE team_key = ?").run(teamKey);
      db.prepare("DELETE FROM model_protected_secrets WHERE secret_ref = ?").run("model-account:stage-read");
      db.prepare("DELETE FROM model_account_profile_revisions WHERE profile_id = ?").run("stage-read");
      db.prepare("DELETE FROM model_account_profiles WHERE profile_id = ?").run("stage-read");
      db.prepare("DELETE FROM model_account_profile_revisions WHERE profile_id = ?").run("stage-primary");
      db.prepare("DELETE FROM model_account_profiles WHERE profile_id = ?").run("stage-primary");

    }
  });

  it.each(VARIANTS.map(([label]) => label))("returns reviewer scores to a user with nested args (%s)", async (label) => {
      const env = environments.get(label)!;
      const args = { days: 7, repo: "scorecard/repo" };
      dedup.getDb().prepare(`INSERT OR IGNORE INTO review_findings
        (repo, pr_number, finding_key, source, severity, body, status, disposition, first_seen_at, last_seen_at)
        VALUES ('scorecard/repo', 1, 'scorecard-key', 'ai-implement-internal', 'blocking', 'fix', 'resolved', 'fixed', ?, ?)`).run(Date.now(), Date.now());
      const expected = getReviewerScorecard(args);
      const result = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "get_reviewer_scorecard", {
        caller: { kind: "human", email: "user@example.com", role: "user", grants: [] }, args,
      });
      expect(result).toEqual({ content: [{ type: "text", text: JSON.stringify(expected, null, 2) }] });
    });

  it.each(VARIANTS.map(([label]) => label))("estimates report-card costs from ModelPrices state (%s)", async (label) => {
    const env = environments.get(label)!;
    const identifier = `AII-EST-${label}`;
    const dispatchId = `estimate-${label}`;
    dedup.getDb().prepare(`INSERT INTO dispatch_log (issue_id, issue_identifier, dispatched_at, phase, status, dispatch_id)
      VALUES (?, ?, 1, 'implementation', 'completed', ?)`).run(identifier, identifier, dispatchId);
    dedup.getDb().prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, ?, 'project', ?, '{}', '{}', 1)`).run(dispatchId, dispatchId, JSON.stringify({
      selection: { implementation: { chosen: 1 }, review: { chosen: 0 } },
      abTests: [
        { stage: "implementation", row: "second", issueId: identifier },
        { stage: "review", row: "first", issueId: identifier, reason: "no-second-row" },
      ],
    }));
    dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, 'implementation', 'test', 1, 'codex', 'openai', 'a-dated', 'test', 'succeeded', 1, ?)`)
      .run(dispatchId, dispatchId, JSON.stringify({ tokensIn: 100, tokensOut: 10, costStatus: "unavailable" }));
    const prices: ModelPrice[] = JSON.parse(readFileSync(new URL("../fixtures/contracts/model-prices/several-models.json", import.meta.url), "utf8")).response.body.prices;
    for (const available of [true, false]) {
      await setObjectState(env.adminAPIBaseUrl(), "ModelPrices", "builddown", "state", {
        prices: available ? prices : [], fetchedAt: 1, lastError: null, nextAt: 9999999999999,
      });
      const result = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "get_issue_report_card", {
        caller: systemCaller(), args: { issue: identifier },
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const card = JSON.parse(result.content[0]!.text);
      expect(card.totals).toEqual({
        dispatches: 1, passes: 0, costUsd: null,
        estimatedCostUsd: available ? 0.00031234567890123456789 : null,
        unpricedCalls: available ? 0 : 1,
        listPriceCostUsd: available ? 0.00031234567890123456789 : null,
        listPriceMissingCalls: available ? 0 : 1,
        tierUnknownCalls: 0,
      });
      expect(card.runs[0].abTests).toEqual([
        { stage: "implementation", row: "second" },
        { stage: "review", row: "first", reason: "no-second-row" },
      ]);
      expect(card.runs[0]).not.toHaveProperty("abTest");
    }
  });

  it.each(VARIANTS.map(([label]) => label))("enforces every authorization state-table cell (%s)", async (label) => {
    const env = environments.get(label)!;
    // Column order: read, admin, deploy, projects, secrets, userwrite, usergrant.
    const rows: Array<[string, Caller, boolean[]]> = [
      ["projects token", serviceCaller({ grants: ["projects"] }), [true, false, false, true, false, false, false]],
      ["projects + deploy token", serviceCaller({ grants: ["deploy", "projects"] }), [true, false, true, true, false, false, true]],
      ["read token", serviceCaller(), [true, false, false, false, false, false, false]],
      ["deploy token", serviceCaller({ grants: ["deploy"] }), [true, false, true, false, false, false, true]],
      ["read + deploy token", serviceCaller({ grants: ["deploy"] }), [true, false, true, false, false, false, true]],
      ["human user", { kind: "human", email: "user@example.com", role: "user", grants: [] }, [true, false, false, false, false, true, true]],
      ["human admin", { kind: "human", email: "admin@example.com", role: "admin", grants: [] }, [true, true, true, true, true, true, true]],
      ["system", systemCaller(), [true, true, true, true, true, true, true]],
      ["secrets token", serviceCaller({ grants: ["secrets"] }), [true, false, false, false, true, false, false]],
      ["all grants token", serviceCaller({ grants: ["deploy", "projects", "secrets"] }), [true, false, true, true, true, false, true]],
      ["role null", { kind: "human", email: "user@example.com", role: null, grants: [] }, [false, false, false, false, false, false, false]],
    ];
    const userWriteNames = new Set(["userwrite", "usergrant"]);
    const refusalText = (name: string, caller: Caller): string => {
      if (caller.role === null) {
        return `forbidden: ${name} requires the ${name === "read" || userWriteNames.has(name) ? "user" : "admin"} role`;
      }
      // A service caller admitted by its user role but holding no matching grant is
      // refused as a machine caller, not with the role text (AII-2511).
      if (userWriteNames.has(name) && caller.kind === "service") {
        return `forbidden: ${name} is not available to a machine caller`;
      }
      return `forbidden: ${name} requires the admin role`;
    };
    for (const [row, caller, allowed] of rows) {
      for (const [index, name] of ["read", "admin", "deploy", "projects", "secrets", "userwrite", "usergrant"].entries()) {
        const before = authorizationExecutions;
        const result = await callService<ToolCallResult>(env.baseUrl(), "authorizationTools", name, { caller, args: {} });
        if (allowed[index]) {
          expect(result.isError, `${row}: ${name}`).not.toBe(true);
          expect(JSON.parse(result.content![0]!.text)).toEqual(caller);
          expect(authorizationExecutions).toBeGreaterThan(before);
        } else {
          expect(result.isError, `${row}: ${name}`).toBe(true);
          expect(result.content?.[0]?.text).toBe(refusalText(name, caller));
          expect(authorizationExecutions).toBe(before);
        }
      }
    }
    // Journaled calls from before grants existed retain empty grants and no authority.
    const legacy = { kind: "service", email: null, role: "user" };
    const read = await callService<ToolCallResult>(env.baseUrl(), "authorizationTools", "read", { caller: legacy, args: {} });
    expect(JSON.parse(read.content![0]!.text).grants).toEqual([]);
    const denied = await callService<ToolCallResult>(env.baseUrl(), "authorizationTools", "deploy", { caller: legacy, args: {} });
    expect(denied.isError).toBe(true);
  });

  it.each(VARIANTS.map(([label]) => label))("discovery admits a service caller to a user write only with a matching declared grant (%s)", async (label) => {
    const env = environments.get(label)!;
    const discovered = await discoverTools({ adminBaseUrl: env.adminAPIBaseUrl() });
    const unpark = discovered.find((tool) => tool.name === "unpark_issue");
    expect(unpark).toMatchObject({ role: "user", operation: "write" });
    expect(unpark!.grant).toBeUndefined();
    // A service caller's `user` role is not enough; an unrelated grant does not help.
    expect(toolAllowsCaller(unpark!, serviceCaller())).toBe(false);
    expect(toolAllowsCaller(unpark!, serviceCaller({ grants: ["deploy", "projects"] }))).toBe(false);
    // Human user, human admin and system callers still see it.
    expect(toolAllowsCaller(unpark!, { kind: "human", email: "user@example.com", role: "user", grants: [] })).toBe(true);
    expect(toolAllowsCaller(unpark!, { kind: "human", email: "admin@example.com", role: "admin", grants: [] })).toBe(true);
    expect(toolAllowsCaller(unpark!, systemCaller())).toBe(true);
    // A read stays visible to a grantless service caller.
    const read = discovered.find((tool) => tool.name === "get_runner_mode")!;
    expect(toolAllowsCaller(read, serviceCaller())).toBe(true);
    // Against the real registry, a human user sees exactly one write and a grantless
    // service caller sees none.
    const humanUser = { kind: "human" as const, email: "user@example.com", role: "user" as const, grants: [] };
    expect(discovered.filter((tool) => tool.operation === "write" && toolAllowsCaller(tool, humanUser)).map((tool) => tool.name))
      .toEqual(["unpark_issue"]);
    expect(discovered.filter((tool) => tool.operation === "write" && toolAllowsCaller(tool, serviceCaller())).map((tool) => tool.name))
      .toEqual([]);
  });

  it.each(VARIANTS.map(([label]) => label))("start_deploy: deploy token and human admin start a deploy; read token and human user are forbidden (%s)", async (label) => {
    const env = environments.get(label)!;
    const args = { branch: "testing", requestedBy: "cp" };
    const call = (caller: Caller) => callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "start_deploy", { caller, args });
    const before = selfDeployStarts;
    for (const caller of [serviceCaller({ grants: ["deploy"] }), { kind: "human", email: "a@example.com", role: "admin", grants: [] } as Caller]) {
      const result = await call(caller);
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.content![0]!.text)).toEqual({ deployId: "deploy-1", commit: "a".repeat(40), image: stubDeployRecord.target.image, alreadyActive: false });
    }
    expect(selfDeployStarts).toBe(before + 2);
    for (const caller of [serviceCaller(), { kind: "human", email: "u@example.com", role: "user", grants: [] } as Caller]) {
      const result = await call(caller);
      expect(result.isError).toBe(true);
      expect(result.content?.[0]?.text).toBe("forbidden: start_deploy requires the admin role");
    }
    expect(selfDeployStarts).toBe(before + 2);
  });

  it.each(VARIANTS.map(([label]) => label))("start_deploy: two calls with one idempotency key run SelfDeploy.start once (%s)", async (label) => {
    const env = environments.get(label)!;
    const key = `start-deploy-dedup-${label}`;
    const before = selfDeployStarts;
    const body = { caller: serviceCaller({ grants: ["deploy"] }), args: { branch: "main", requestedBy: "cp" } };
    const first = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "start_deploy", body, { "idempotency-key": key });
    const second = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "start_deploy", body, { "idempotency-key": key });
    expect(second).toEqual(first);
    expect(selfDeployStarts).toBe(before + 1);
  });

  it.each(VARIANTS.map(([label]) => label))("start_deploy answers while exclusive apply is blocked without queueing start (%s)", async (label) => {
    const env = environments.get(label)!;
    selfDeployRecord = { ...stubDeployRecord, phase: "applying" };
    applyGate = gate("exclusive apply");
    const before = selfDeployStarts;
    const starts = () => queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'SelfDeploy' AND target_handler_name = 'start'");
    const previous = (await starts()).map(row => row.id);
    const applying = callObject(env.baseUrl(), "SelfDeploy", process.env.FLY_APP_NAME ?? "orchestrator", "apply", {});
    let pending: Promise<ToolCallResult> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await applyGate.reached();
      pending = callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "start_deploy", {
        caller: serviceCaller({ grants: ["deploy"] }), args: { branch: "main", requestedBy: "cp" },
      });
      const result = await Promise.race([pending, new Promise<never>((_, reject) => {
        // restate-test-allow: enforce the one-second response deadline while apply stays blocked, not a sleep.
        timer = setTimeout(() => reject(new Error("start_deploy did not return within one second")), 1_000);
      })]);
      expect(JSON.parse(result.content![0]!.text)).toEqual({
        deployId: stubDeployRecord.deployId, commit: stubDeployRecord.target.commit,
        image: stubDeployRecord.target.image, alreadyActive: true,
      });
      expect((await starts()).map(row => row.id)).toEqual(previous);
      expect(selfDeployStarts).toBe(before);
    } finally {
      clearTimeout(timer);
      applyGate.release();
      await applying;
      await pending;
      selfDeployRecord = null;
    }
    expect((await starts()).map(row => row.id)).toEqual(previous);
    expect(selfDeployStarts).toBe(before);
  });

  it.each(VARIANTS.map(([label]) => label))("get_deploy_posture carries the SelfDeploy record, and null when the object is unreadable (%s)", async (label) => {
    const env = environments.get(label)!;
    selfDeployRecord = stubDeployRecord;
    const read = async () => JSON.parse((await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "get_deploy_posture", { caller: serviceCaller(), args: {} })).content![0]!.text);
    expect((await read()).selfDeploy).toEqual(stubDeployRecord);
    selfDeployStatusThrows = true;
    try {
      const posture = await read();
      expect(posture.selfDeploy).toBeNull();
      expect(posture).toHaveProperty("deploy");
    } finally { selfDeployStatusThrows = false; selfDeployRecord = null; }
  });

  it.each(VARIANTS.map(([label]) => label))("deploy grants cannot reach any registered admin tool (%s)", async (label) => {
    const env = environments.get(label)!;
    // Bootstrap discovery with a harmless read, then select from the actual registry.
    await callService(env.baseUrl(), "orchestratorTools", "get_runner_mode", { caller: SYSTEM, args: {} });
    const response = await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools`);
    expect(response.ok).toBe(true);
    const { handlers } = await response.json() as { handlers: Array<{ name: string; metadata?: Record<string, string> }> };
    const admins = handlers.filter((handler) => handler.metadata?.["mcp.role"] === "admin");
    expect(admins.length).toBeGreaterThan(0);
    // Shared fields cover permissive admin schemas; strict schemas get their own
    // arguments below so ingress validation reaches the authorization check.
    const args = { action: "cancel", attemptId: "test-attempt", pipeline: "kg-refresh",
      backend: "fly-machines", patch: {}, schedule: null, mode: "default", teamKey: "BDS",
      paused: true, issueId: "test-issue", dispatchId: "test-dispatch" };
    // start_deploy is the one admin tool the deploy grant reaches (its own cases are below).
    for (const { name } of admins.filter((handler) => handler.name !== "start_deploy")) {
      const result = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", name, {
        caller: serviceCaller({ grants: ["deploy"] }), args: adminToolArgs(name, args),
      });
      expect(result.isError, name).toBe(true);
      expect(result.content?.[0]?.text).toBe(forbiddenText(name));
    }
  });

  it.each(VARIANTS.map(([label]) => label))("projects grants cannot reach any other registered admin tool (%s)", async (label) => {
    const env = environments.get(label)!;
    // Bootstrap discovery with a harmless read, then select from the actual registry.
    await callService(env.baseUrl(), "orchestratorTools", "get_runner_mode", { caller: SYSTEM, args: {} });
    const response = await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools`);
    expect(response.ok).toBe(true);
    const { handlers } = await response.json() as { handlers: Array<{ name: string; metadata?: Record<string, string> }> };
    const admins = handlers.filter((handler) => handler.metadata?.["mcp.role"] === "admin");
    expect(admins.length).toBeGreaterThan(0);
    // Shared fields cover permissive admin schemas; strict schemas get their own
    // arguments below so ingress validation reaches the authorization check.
    const args = { action: "cancel", attemptId: "test-attempt", pipeline: "kg-refresh",
      backend: "fly-machines", patch: {}, schedule: null, mode: "default", teamKey: "BDS",
      paused: true, issueId: "test-issue", dispatchId: "test-dispatch" };
    // Only the project tools are reachable with the projects grant.
    for (const { name } of admins.filter((handler) => !["set_project_agent_mode", "set_project_execution_mode", "apply_creation_settings",
      "get_project_stage_settings", "set_project_stage", "set_model_settings", "set_ab_test_share", "add_project", "create_issue"].includes(handler.name))) {
      const result = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", name, {
        caller: serviceCaller({ grants: ["projects"] }), args: adminToolArgs(name, args),
      });
      expect(result.isError, name).toBe(true);
      expect(result.content?.[0]?.text).toBe(forbiddenText(name));
    }
  });

  it.each(VARIANTS.map(([label]) => label))("create_issue creates one issue through the journaled step, also on replay (%s)", async (label) => {
    const env = environments.get(label)!;
    let creates = 0;
    const provider = makeProvider({
      createIssue: async () => {
        creates += 1;
        return { id: "created-id", identifier: "BDS-1", url: "https://linear.app/issue/BDS-1" };
      },
    });
    setProviderRegistry(makeRegistry({ provider }));
    try {
      const body = {
        caller: serviceCaller({ grants: ["projects"] }),
        args: { teamKey: "BDS", title: "Replay test", body: "" },
      };
      const headers = { "idempotency-key": `create-issue-${label}` };
      const first = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "create_issue", body, headers);
      expect(first.isError).not.toBe(true);
      expect(first.content?.[0]?.text).toBe(JSON.stringify({ identifier: "BDS-1", url: "https://linear.app/issue/BDS-1" }));
      // The same key gets the first answer back, with no second provider call.
      const second = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "create_issue", body, headers);
      expect(second).toEqual(first);
      expect(creates).toBe(1);
    } finally {
      setProviderRegistry(null);
    }
  });

  it.each(VARIANTS.map(([label]) => label))("create_issue keeps a label-case refusal for its key (%s)", async (label) => {
    const env = environments.get(label)!;
    let creates = 0;
    const provider = makeProvider({
      createIssue: async () => {
        creates += 1;
        throw new PickupLabelCaseError("AI-Implement", "ai-implement");
      },
    });
    setProviderRegistry(makeRegistry({ provider }));
    try {
      const body = {
        caller: serviceCaller({ grants: ["projects"] }),
        args: { teamKey: "BDS", title: "Refusal test", body: "" },
      };
      const headers = { "idempotency-key": `create-issue-label-case-${label}` };
      const first = await callService<ToolCallResult & { structuredContent?: unknown }>(env.baseUrl(), "orchestratorTools", "create_issue", body, headers);
      expect(first.isError).toBe(true);
      expect(first.structuredContent).toEqual({ refused: { status: 409, error: "pickup-label-case-mismatch" } });
      const second = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "create_issue", body, headers);
      expect(second).toEqual(first);
      expect(creates).toBe(1);
    } finally {
      setProviderRegistry(null);
    }
  });

  it.each(VARIANTS.map(([label]) => label))("a keyed webhook delivery dispatches once (%s)", async (label) => {
    const env = environments.get(label)!;
    const previous = process.env.GITHUB_TOKEN_SOURCE;
    let dispatches = 0;
    process.env.GITHUB_TOKEN_SOURCE = "builddown";
    setGithubWebhookToolDeps(() => { dispatches++; return {}; });
    try {
      const body = {
        caller: serviceCaller({ grants: ["webhooks"] }),
        args: { event: "ping", deliveryId: `keyed-${label}`, payload: {} },
      };
      const headers = { "idempotency-key": `webhook-${label}` };
      const first = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "deliver_github_webhook", body, headers);
      const second = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "deliver_github_webhook", body, headers);
      expect(first.isError).not.toBe(true);
      expect(second).toEqual(first);
      expect(dispatches).toBe(1);
      const refused = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "deliver_github_webhook", { ...body, caller: SYSTEM });
      expect(refused.isError).toBe(true);
      expect(refused.content?.[0]?.text).toBe(forbiddenText("deliver_github_webhook"));
      expect(dispatches).toBe(1);
    } finally {
      setGithubWebhookToolDeps(null);
      if (previous === undefined) delete process.env.GITHUB_TOKEN_SOURCE;
      else process.env.GITHUB_TOKEN_SOURCE = previous;
    }
  });

  it.each(VARIANTS.map(([label]) => label))("the webhooks grant reaches only deliver_github_webhook (%s)", async (label) => {
    const env = environments.get(label)!;
    // Bootstrap discovery with a harmless read, then select from the actual registry.
    await callService(env.baseUrl(), "orchestratorTools", "get_runner_mode", { caller: SYSTEM, args: {} });
    const response = await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools`);
    expect(response.ok).toBe(true);
    const { handlers } = await response.json() as { handlers: Array<{ name: string; metadata?: Record<string, string> }> };
    const admins = handlers.filter((handler) => handler.metadata?.["mcp.role"] === "admin");
    expect(admins.length).toBeGreaterThan(0);
    const discovered = await discoverTools({ adminBaseUrl: env.adminAPIBaseUrl() });
    expect(discovered.find(t => t.name === "deliver_github_webhook")).toMatchObject({
      operation: "write", grant: "webhooks", grantOnly: true,
    });
    expect(discovered.filter(t => toolAllowsCaller(t, serviceCaller({ grants: ["webhooks"] })))
      .map(t => t.name)).toContain("deliver_github_webhook");
    expect(discovered.filter(t => toolAllowsCaller(t, systemCaller()))
      .map(t => t.name)).not.toContain("deliver_github_webhook");
    const args = { action: "cancel", attemptId: "test-attempt", pipeline: "kg-refresh",
      backend: "fly-machines", patch: {}, schedule: null, mode: "default", teamKey: "BDS",
      paused: true, issueId: "test-issue", dispatchId: "test-dispatch" };
    // The one admin tool the webhooks grant reaches; assert it reached the handler body
    // (GITHUB_TOKEN_SOURCE is unset here, so the handler answers its terminal status).
    const delivered = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "deliver_github_webhook", {
      caller: serviceCaller({ grants: ["webhooks"] }), args: adminToolArgs("deliver_github_webhook", args),
    });
    expect(delivered.isError, "deliver_github_webhook").not.toBe(true);
    expect(JSON.parse(delivered.content?.[0]?.text as string)).toEqual({ status: "not in builddown mode" });
    // Every other admin tool refuses the webhooks grant with its normal refusal text.
    for (const { name } of admins.filter((handler) => handler.name !== "deliver_github_webhook")) {
      const result = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", name, {
        caller: serviceCaller({ grants: ["webhooks"] }), args: adminToolArgs(name, args),
      });
      expect(result.isError, name).toBe(true);
      expect(result.content?.[0]?.text).toBe(forbiddenText(name));
    }
  });

  it.each(VARIANTS.map(([label]) => label))("the access grant reaches only set_builddown_access (%s)", async (label) => {
    const env = environments.get(label)!;
    // Bootstrap discovery with a harmless read, then select from the actual registry.
    await callService(env.baseUrl(), "orchestratorTools", "get_runner_mode", { caller: SYSTEM, args: {} });
    const response = await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools`);
    expect(response.ok).toBe(true);
    const { handlers } = await response.json() as { handlers: Array<{ name: string; metadata?: Record<string, string> }> };
    const admins = handlers.filter((handler) => handler.metadata?.["mcp.role"] === "admin");
    expect(admins.length).toBeGreaterThan(0);
    const discovered = await discoverTools({ adminBaseUrl: env.adminAPIBaseUrl() });
    expect(discovered.find(t => t.name === "set_builddown_access")).toMatchObject({
      operation: "write", grant: "access", grantOnly: true,
    });
    expect(discovered.filter(t => toolAllowsCaller(t, serviceCaller({ grants: ["access"] })))
      .map(t => t.name)).toContain("set_builddown_access");
    expect(discovered.filter(t => toolAllowsCaller(t, systemCaller()))
      .map(t => t.name)).not.toContain("set_builddown_access");
    const args = { action: "cancel", attemptId: "test-attempt", pipeline: "kg-refresh",
      backend: "fly-machines", patch: {}, schedule: null, mode: "default", teamKey: "BDS",
      paused: true, issueId: "test-issue", dispatchId: "test-dispatch" };
    // The access-only caller reaches the real save handler.
    const delivered = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "set_builddown_access", {
      caller: serviceCaller({ grants: ["access"] }), args: adminToolArgs("set_builddown_access", args),
    });
    expect(delivered.isError, "set_builddown_access").not.toBe(true);
    expect(JSON.parse(delivered.content?.[0]?.text as string)).toEqual({ status: "saved" });
    const invocations = await queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'orchestratorTools' AND target_handler_name = 'set_builddown_access'");
    const journals = await Promise.all(invocations.map(invocation => journalEntries(env.adminAPIBaseUrl(), String(invocation.id))));
    expect(journals.map(entries => journalText(entries)).join("\n")).toContain("save builddown access");
    // Every other admin tool refuses the access grant with its normal refusal text.
    for (const { name } of admins.filter((handler) => handler.name !== "set_builddown_access")) {
      const result = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", name, {
        caller: serviceCaller({ grants: ["access"] }), args: adminToolArgs(name, args),
      });
      expect(result.isError, name).toBe(true);
      expect(result.content?.[0]?.text).toBe(forbiddenText(name));
    }
  });

  it.each(VARIANTS.map(([label]) => label))(
    "a direct ingress call with an admin caller returns the health payload (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);

      const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "get_tenant_health", {
        caller: { kind: "system", email: null, role: "admin" },
        args: {},
      });

      const text = body?.content?.[0]?.text;
      expect(text).toBeTruthy();
      const health = JSON.parse(text as string) as Record<string, unknown>;
      expect(health).toHaveProperty("runnerMode");
      expect(health).toHaveProperty("inFlightJobCount");
      expect(health).toHaveProperty("pendingGapfillCount");
      expect(health).toHaveProperty("projectCount");
      expect(health).toHaveProperty("kgDegraded");
      expect(health).toHaveProperty("kgRefreshPreflight");
    },
  );

  it.each(VARIANTS.map(([label]) => label))("changes project agent modes through ingress (%s)", async (label) => {
    const env = environments.get(label)!;
    const change = (mode: string, caller: Caller = systemCaller()) => callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "set_project_agent_mode", { caller, args: { teamKey: "BDS", mode } });
    try {
      setProjectConfigured("BDS", false);
      if (!dedup.getDb().prepare("SELECT 1 FROM model_account_profiles WHERE profile_id = 'health-test'").get()) {
        saveAccountProfileRevision(makeStageAgentProfile());
      }
      setOrchestratorDefaults(makeStageAgentDefaults());
      for (const mode of ["configured", "legacy"]) {
        const result = await change(mode, serviceCaller({ grants: ["projects"] }));
        expect(result.isError).toBeFalsy();
        expect(JSON.parse(result.content[0].text)).toEqual({ teamKey: "BDS", agentMode: mode });
        const health = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "get_tenant_health", { caller: SYSTEM, args: {} });
        expect(JSON.parse(health.content[0].text).stageAgents.projects).toContainEqual({ teamKey: "BDS", agentMode: mode });
      }
      setOrchestratorDefaults({ version: 1, mode: "legacy" });
      expect(await change("configured")).toEqual({ isError: true, content: [{ type: "text", text: "resolution-failed" }] });
      const refused = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "set_project_agent_mode", {
        caller: { kind: "human", email: "user@example.com", role: "user" }, args: { teamKey: "BDS", mode: "legacy" },
      });
      expect(refused).toEqual({ isError: true, content: [{ type: "text", text: "forbidden: set_project_agent_mode requires the admin role" }] });
    } finally {
      setProjectConfigured("BDS", false);
      setOrchestratorDefaults({ version: 1, mode: "legacy" });
    }
  });

  it.each(VARIANTS.map(([label]) => label))("apply_creation_settings applies for a projects token and refuses other callers (%s)", async (label) => {
    const env = environments.get(label)!;
    const previous = {
      RUNNER_TOKEN_SECRET: process.env.RUNNER_TOKEN_SECRET,
      CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    };
    process.env.RUNNER_TOKEN_SECRET = "restate-creation-test-secret";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "restate-creation-test-token";
    delete process.env.ANTHROPIC_API_KEY;
    try {
      setOrchestratorDefaults({ version: 1, mode: "legacy" });
      const call = (caller: Caller) => callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "apply_creation_settings", {
        caller, args: { settings: { stageDefaults: "configured" } },
      });
      const projects = serviceCaller({ grants: ["projects"] });
      const applied = await call(projects);
      expect(applied.isError).toBeFalsy();
      expect(JSON.parse(applied.content[0].text)).toEqual({ results: { stageDefaults: { status: "applied" } } });
      const unchanged = await call(projects);
      expect(JSON.parse(unchanged.content[0].text)).toEqual({ results: { stageDefaults: { status: "unchanged" } } });
      for (const caller of [serviceCaller(), serviceCaller({ grants: ["deploy"] }), { kind: "human", email: "u@example.com", role: "user", grants: [] } as Caller]) {
        const refused = await call(caller);
        expect(refused.isError).toBe(true);
        expect(refused.content?.[0]?.text).toBe("forbidden: apply_creation_settings requires the admin role");
      }
    } finally {
      setOrchestratorDefaults({ version: 1, mode: "legacy" });
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it.each(VARIANTS.map(([label]) => label))("set_project_execution_mode switches a project both ways and changes only execution_mode (%s)", async (label) => {
    const env = environments.get(label)!;
    const db = dedup.getDb();
    const teamKey = "EXECMODE";
    const seeded = makeMapping({
      owner: "BuildDownAI", repo: "skills", workflowFile: "claude.yml", defaultBranch: "testing",
      maxInProgressAiIssues: 7, executionMode: "fly-machines", sessionMode: "hybrid",
      machineCpuKind: "performance", machineCpus: 4, machineMemoryMb: 8192,
      planningEnabled: true, planningWorkflowFile: "plan.yml", autoApprovePlans: false, autoMerge: true,
      extraEnv: { SUPER_SECRET: "leak-me", OTHER: "kept" }, provider: "anthropic",
      paused: true, maxTurns: 12, maxIterations: 3, maxJobMinutes: 45, branchPrefix: "pr",
      skillsRepo: "BuildDownAI/skills", dependencyTokenScope: "installation", memoryProviderId: "sidecar",
      reviewers: [{ id: "gap-analysis", gates: true }], prDispatchBudget: 2,
      reviewFixLifecycle: "restate", trustedReviewAuthors: ["trusted"], reviewProcess: "ai-implement",
    });
    const row = () => db.prepare("SELECT * FROM mappings WHERE team_key = ?").get(teamKey) as Record<string, unknown>;
    const unknownRow = () => db.prepare("SELECT * FROM mappings WHERE team_key = ?").get("NOPE") as Record<string, unknown> | undefined;
    const switchMode = (mode: string, caller: Caller = systemCaller()) =>
      callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "set_project_execution_mode", { caller, args: { teamKey, mode } });
    try {
      upsertMapping(teamKey, seeded);
      setRunnerMode("default");
      resetRunnerBackendCache();
      await refreshRunnerBackendCache({ readFlyMachines: async () => ({ app: "sessions-app", region: "iad" }) });
      for (const mode of ["github-actions", "fly-machines", "github-actions"] as const) {
        const before = row();
        const result = await switchMode(mode);
        expect(result.isError).toBeFalsy();
        expect(JSON.parse(result.content[0].text)).toEqual({ teamKey, executionMode: mode });
        expect(row()).toEqual({ ...before, execution_mode: mode });
      }

      const beforeRefusals = row();
      const unknownKey = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "set_project_execution_mode", {
        caller: systemCaller(), args: { teamKey: "NOPE", mode: "fly-machines" },
      });
      expect(unknownKey).toEqual({ isError: true, content: [{ type: "text", text: "mapping-not-found" }] });
      expect(row()).toEqual(beforeRefusals);
      expect(unknownRow()).toBeUndefined();

      const user = await switchMode("fly-machines", { kind: "human", email: "user@example.com", role: "user", grants: [] });
      expect(user).toEqual({ isError: true, content: [{ type: "text", text: "forbidden: set_project_execution_mode requires the admin role" }] });
      expect(row()).toEqual(beforeRefusals);

      for (const mode of ["fly-machines", "github-actions"] as const) {
        const result = await switchMode(mode, serviceCaller({ grants: ["projects"] }));
        expect(result.isError).toBeFalsy();
        expect(JSON.parse(result.content[0].text)).toEqual({ teamKey, executionMode: mode });
        expect(row()).toEqual({ ...beforeRefusals, execution_mode: mode });
      }
    } finally {
      db.prepare("DELETE FROM mappings WHERE team_key = ?").run(teamKey);
      resetRunnerBackendCache();
      setRunnerMode("default");
    }
  });

  it.each(VARIANTS.map(([label]) => label))("set_project_execution_mode refuses Fly under the global default mode when eligibility fails, and changes nothing (%s)", async (label) => {
    const env = environments.get(label)!;
    const db = dedup.getDb();
    const teamKey = "EXECMODE2";
    const seeded = makeMapping({
      owner: "BuildDownAI", repo: "skills", workflowFile: "claude.yml", defaultBranch: "testing",
      executionMode: "github-actions", autoMerge: true, extraEnv: { SUPER_SECRET: "leak-me" }, provider: "anthropic",
    });
    const row = () => db.prepare("SELECT * FROM mappings WHERE team_key = ?").get(teamKey) as Record<string, unknown>;
    const switchMode = (mode: string) => callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "set_project_execution_mode", {
      caller: systemCaller(), args: { teamKey, mode },
    });
    try {
      setRunnerMode("default");
      upsertMapping(teamKey, seeded);
      resetRunnerBackendCache();
      const beforeNoApp = row();
      const noApp = await switchMode("fly-machines");
      expect(noApp).toEqual({ isError: true, content: [{ type: "text", text: "fly-not-eligible: no Fly sessions app configured (FLY_SESSIONS_APP)" }] });
      expect(row()).toEqual(beforeNoApp);

      upsertMapping(teamKey, { ...seeded, provider: "bedrock", awsRegion: "us-east-1" });
      await refreshRunnerBackendCache({ readFlyMachines: async () => ({ app: "sessions-app", region: "iad" }) });
      expect(getFlySessionsConfig().app).toBe("sessions-app");
      const beforeBedrock = row();
      const bedrock = await switchMode("fly-machines");
      expect(bedrock).toEqual({ isError: true, content: [{ type: "text", text: "fly-not-eligible: provider=bedrock is GHA-only (no role-assumption on Fly)" }] });
      expect(row()).toEqual(beforeBedrock);

      upsertMapping(teamKey, { ...seeded, extraEnv: { [EPHEMERAL_FULL_ACCESS_EXTRA_ENV]: EPHEMERAL_FULL_ACCESS_ASSERTION } });
      const beforeFullAccess = row();
      const fullAccess = await switchMode("fly-machines");
      expect(fullAccess).toEqual({ isError: true, content: [{ type: "text", text: "fly-not-eligible: ephemeral full-access opt-in requires GitHub Actions execution" }] });
      expect(row()).toEqual(beforeFullAccess);
    } finally {
      db.prepare("DELETE FROM mappings WHERE team_key = ?").run(teamKey);
      resetRunnerBackendCache();
      setRunnerMode("default");
    }
  });


  it.each(VARIANTS.map(([label]) => label))(
    "get_tenant_health reads the stored setup-check run from the SetupChecks object, without its detail or fix (%s)",
    async (label) => {
      const env = environments.get(label)!;
      const health = async () => {
        const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "get_tenant_health", {
          caller: { kind: "human", email: "user@example.com", role: "user" },
          args: {},
        });
        return JSON.parse(body?.content?.[0]?.text as string) as { setupChecks: unknown };
      };

      expect((await health()).setupChecks).toBeNull();
      await callObject(env.baseUrl(), "SetupChecks", "orchestrator", "run", undefined);
      expect((await health()).setupChecks).toStrictEqual({
        checkedAt: 4242,
        failingCore: 1,
        rows: [{ id: "restate", title: "Restate engine", state: "fail" }],
      });
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "the same call with caller.role: null is refused inside the wrapper (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);

      const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "get_tenant_health", {
        caller: { kind: "human", email: "user@example.com", role: null },
        args: {},
      });

      expect(body?.isError).toBe(true);
      expect(body?.content?.[0]?.text).toBe("forbidden: get_tenant_health requires the user role");
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "the admin API lists get_tenant_health with mcp.type: tool and mcp.role: user (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);

      // Deployment metadata only appears after the handler has been invoked at least
      // once against this environment (noted in harness.restate.test.ts too).
      await callService(env.baseUrl(), "orchestratorTools", "get_tenant_health", {
        caller: { kind: "system", email: null, role: "admin" },
        args: {},
      });

      const response = await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools`);
      expect(response.ok).toBe(true);
      const metadata = (await response.json()) as {
        handlers: Array<{ name: string; metadata?: Record<string, string> }>;
      };
      const handler = metadata.handlers.find((h) => h.name === "get_tenant_health");
      expect(handler?.metadata?.["mcp.type"]).toBe("tool");
      expect(handler?.metadata?.["mcp.role"]).toBe("user");
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "every handler publishes mcp.type/mcp.role/mcp.operation and discovery returns the same role and operation (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);

      // One harmless read refreshes the deployment record, which then carries every handler's metadata.
      await callService(env.baseUrl(), "orchestratorTools", "get_runner_mode", {
        caller: SYSTEM,
        args: {},
      });

      const response = await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools`);
      expect(response.ok).toBe(true);
      const metadata = (await response.json()) as {
        handlers: Array<{ name: string; metadata?: Record<string, string> }>;
      };
      const handlerNames = Object.keys((orchestratorTools as unknown as { service: Record<string, unknown> }).service);
      expect(metadata.handlers.map((handler) => handler.name).sort()).toEqual([...handlerNames].sort());

      for (const handler of metadata.handlers) {
        expect(handler.metadata?.["mcp.type"], handler.name).toBe("tool");
        expect(["user", "admin"], handler.name).toContain(handler.metadata?.["mcp.role"]);
        expect(["read", "write"], handler.name).toContain(handler.metadata?.["mcp.operation"]);
      }

      const deps: DiscoverToolsDeps = { adminBaseUrl: env.adminAPIBaseUrl() };
      const discovered = await discoverTools(deps);
      expect(discovered.map((tool) => tool.name).sort()).toEqual([...handlerNames].sort());
      for (const handler of metadata.handlers) {
        const entry = discovered.find((tool) => tool.name === handler.name);
        expect(entry?.role, handler.name).toBe(handler.metadata?.["mcp.role"]);
        expect(entry?.operation, handler.name).toBe(handler.metadata?.["mcp.operation"]);
      }
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "toolOperation reads each handler's published operation from the variant's admin API (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);

      // One harmless read refreshes the deployment record, which then carries every handler's metadata.
      await callService(env.baseUrl(), "orchestratorTools", "get_runner_mode", { caller: SYSTEM, args: {} });
      resetToolOperationCache();
      const deps = { adminBaseUrl: env.adminAPIBaseUrl() };
      expect(await toolOperation("set_runner_mode", deps)).toBe("write");
      expect(await toolOperation("get_runner_mode", deps)).toBe("read");
      expect(await toolOperation("no_such_handler", deps)).toBeUndefined();
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "callTool against the real ingress answers a missing well-formed handler with a 404 tool error (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);

      const result = await callTool("no_such_handler", {}, { ...SYSTEM, grants: [] }, {
        ingressBaseUrl: env.baseUrl(),
        restateReady: () => true,
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("unreachable");
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/^404/);
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "a throwing handler answers 200 with isError: true instead of retrying (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);

      const body = await callService<ToolCallResult>(env.baseUrl(), "failingTools", "always_throws", {
        caller: { kind: "system", email: null, role: "admin" },
        args: {},
      });

      expect(body?.isError).toBe(true);
      expect(body?.content?.[0]?.text).toBe("always_throws failed: boom");
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "a handler that suspends via ctx.sleep() still completes successfully, not as isError (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);

      const body = await callService<ToolCallResult>(env.baseUrl(), "suspendingTools", "sleep_then_succeed", {
        caller: { kind: "system", email: null, role: "admin" },
        args: {},
      });

      expect(body?.isError).toBeFalsy();
      expect(body?.content?.[0]?.text).toBe("done");
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "privileged attempt reads preserve fresh state and activity cursors over ingress (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      let reads = 0;
      const detail: ReviewFixAttemptDetail = {
        attemptId: "exact-attempt", owner: { kind: "restate", attemptId: "exact-attempt" },
        execution: { backend: "github-actions", githubRunId: "123", githubRunAttempt: 2 }, deadlineAt: 42,
        pendingFeedback: true, snapshot: null, state: "running", evidenceComplete: false,
        terminationConfirmed: false, cycles: [],
        attribution: {
          version: 1, invocationId: "implementation-managed", stage: "implementation", snapshotId: "snapshot-managed",
          agent: "codex", provider: "openai", model: "gpt-managed", profileId: "selected-plan", authMode: "codex-subscription",
          limit: null, outcome: "success",
          usage: { availability: "complete", tokensIn: 100, tokensOut: 10, costUsd: null, costStatus: "unavailable" },
        },
      };
      const calls: unknown[] = [];
      const facade: Pick<ReviewFixAttemptsFacade, "getAttempt" | "getActivity"> = {
        async getAttempt(id, caller) {
          calls.push({ id, caller });
          reads += 1;
          return { status: "ok", attempt: { ...detail, terminationConfirmed: reads > 1 } };
        },
        async getActivity(id, opts, caller) {
          calls.push({ id, opts, caller });
          return { status: "ok", page: { events: [],
            nextCursor: { producerId: "worker", sequence: 4 }, truncated: true } };
        },
      };
      setReviewFixAttemptsFacade(facade);
      try {
        for (const name of ["get_review_fix_attempt", "get_review_fix_activity", "get_fly_setup", "get_run_details"]) {
          const denied = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", name, {
            caller: { kind: "human", email: "reader@example.com", role: "user" },
            args: name === "get_run_details" ? { jobId: 1 } : name === "get_fly_setup" ? {} : { attemptId: "exact-attempt" },
          });
          expect(denied.isError).toBe(true);
          expect(denied.content?.[0]?.text).toBe(`forbidden: ${name} requires the admin role`);
        }
        for (const args of [
          { attemptId: "" },
          { attemptId: "a".repeat(129) },
          { attemptId: "../attempt" },
          { attemptId: "exact-attempt", cursor: { producerId: "p".repeat(129), sequence: 0 } },
          { attemptId: "exact-attempt", cursor: { producerId: "../worker", sequence: 0 } },
          { attemptId: "exact-attempt", pageSize: 501 },
          { attemptId: "exact-attempt", cursor: { producerId: "worker", sequence: -1 } },
        ]) {
          const invalid = await fetch(`${env.baseUrl()}/orchestratorTools/get_review_fix_activity`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ caller: SYSTEM, args }),
          });
          expect(invalid.status).toBe(400);
          await invalid.arrayBuffer();
        }
        expect(calls).toEqual([]);
        const first = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "get_review_fix_attempt", {
          caller: SYSTEM, args: { attemptId: "exact-attempt" },
        });
        expect(JSON.parse(first.content?.[0]?.text ?? "null")).toEqual({ status: "ok", attempt: detail });
        const second = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "get_review_fix_attempt", {
          caller: SYSTEM, args: { attemptId: "exact-attempt" },
        });
        expect(JSON.parse(second.content?.[0]?.text ?? "null").attempt.terminationConfirmed).toBe(true);
        const cursor = { producerId: "worker", sequence: 3 };
        const activity = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "get_review_fix_activity", {
          caller: SYSTEM, args: { attemptId: "exact-attempt", pageSize: 2, cursor },
        });
        expect(JSON.parse(activity.content?.[0]?.text ?? "null")).toEqual({ status: "ok", page: {
          events: [], nextCursor: { producerId: "worker", sequence: 4 }, truncated: true,
        } });
        expect(calls).toContainEqual({ id: "exact-attempt", opts: { pageSize: 2, cursor },
          caller: { role: "admin", email: null } });
        const response = await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools`);
        expect(response.ok).toBe(true);
        const catalog = await response.json() as { handlers: Array<{ name: string; metadata?: Record<string, string> }> };
        for (const name of ["get_review_fix_attempt", "get_review_fix_activity", "get_fly_setup", "get_run_details"]) {
          expect(catalog.handlers.find((h) => h.name === name)?.metadata).toMatchObject({
            "mcp.type": "tool", "mcp.role": "admin",
          });
        }
      } finally {
        setReviewFixAttemptsFacade(null);
      }
    },
  );

  // ---- AII-711: the migrated read handlers through the real ingress.
  it.each(VARIANTS.map(([label]) => label))(
    "get_runner_mode returns { mode, source } (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "get_runner_mode", {
        caller: SYSTEM,
        args: {},
      });
      expect(body?.isError).toBeUndefined();
      expect(Object.keys(JSON.parse(body?.content?.[0]?.text as string)).sort()).toEqual(["mode", "source"]);
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "list_projects returns the fixture mapping without extraEnv (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "list_projects", {
        caller: SYSTEM,
        args: {},
      });
      const text = body?.content?.[0]?.text as string;
      const rows = JSON.parse(text) as Array<{ teamKey: string; repo: string }>;
      expect(rows.map((r) => r.teamKey)).toEqual(["BDS"]);
      expect(rows[0].repo).toBe("BuildDownAI/skills");
      expect(text).not.toContain("extraEnv");
      expect(text).not.toContain("leak-me");
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "get_project_binding resolves the fixture mapping by repo with the live pickup label, and omits extraEnv (AII-715) (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      dedup.getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('linear_pickup_label', ?)").run("AI-Implement-Restate");

      const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "get_project_binding", {
        caller: SYSTEM,
        args: { repo: "BuildDownAI/skills" },
      });

      const text = body?.content?.[0]?.text as string;
      const binding = JSON.parse(text) as Record<string, unknown>;
      expect(binding.team).toBe("BDS");
      expect(binding.repo).toBe("BuildDownAI/skills");
      expect(binding.pickupLabel).toBe("AI-Implement-Restate");
      expect(text).not.toContain("extraEnv");
      expect(text).not.toContain("leak-me");
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "get_issue_dispatch_status returns the dispatch shape for a valid identifier and lets zod refuse a non-string one (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      const ok = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "get_issue_dispatch_status", {
        caller: SYSTEM,
        args: { identifier: "AII-1" },
      });
      const shape = JSON.parse(ok?.content?.[0]?.text as string) as Record<string, unknown>;
      expect(Object.keys(shape).sort()).toEqual([
        "breakers",
        "dedupEntry",
        "identifier",
        "inDedupWindow",
        "inFlight",
        "mergeVerdict",
        "projectSetupChecks",
        "recentDispatches",
      ]);
      expect(shape.inFlight).toBe(false);
      // An issue with no dispatch rows has no breaker and no project to read setup checks for.
      expect(shape.breakers).toEqual([]);
      expect(shape.projectSetupChecks).toBeNull();
      // The control plane reads the structured answer; it carries the three fields it uses.
      expect(ok?.structuredContent).toEqual({ identifier: "AII-1", inFlight: false, recentDispatches: [] });

      // zod rejects a number before the handler body runs: the ingress answers 4xx, which
      // callService surfaces as a thrown error carrying the status.
      await expect(
        callService(env.baseUrl(), "orchestratorTools", "get_issue_dispatch_status", {
          caller: SYSTEM,
          args: { identifier: 5 },
        }),
      ).rejects.toThrow(/orchestratorTools\/get_issue_dispatch_status failed: 4\d\d/);
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "kg_hybrid_search with no provider answers isError with the pre-migration wording (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "kg_hybrid_search", {
        caller: SYSTEM,
        args: { query: "x" },
      });
      expect(body?.isError).toBe(true);
      expect(body?.content?.[0]?.text).toBe("no memory provider is configured");
    },
  );

  // ---- AII-1223: the other three answers kgTool gives, against a fake MemoryProvider. The
  // endpoint runs in this process, so the fake's recorded calls are visible to assertions.
  function fakeKgProvider(
    answer: KgToolResult,
    capabilities: Partial<MemoryProvider["capabilities"]> = {},
  ): { provider: MemoryProvider; calls: Array<{ name: string; args: Record<string, unknown> }> } {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const provider: MemoryProvider = {
      id: "fake",
      capabilities: { hybridSearch: true, neighbors: true, path: true, provenance: true, stalenessStamp: true, ...capabilities },
      listTools: async () => [],
      callKgTool: async (name, args) => {
        calls.push({ name, args });
        return answer;
      },
    };
    return { provider, calls };
  }

  it.each(VARIANTS.map(([label]) => label))(
    "kg_hybrid_search passes the provider's answer through, degraded flag included (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      const result = { results: [{ id: "n1", score: 0.9 }], degraded: true };
      const { provider, calls } = fakeKgProvider({ ok: true, result });
      setKgMemoryProvider(provider);
      try {
        const args = { query: "x", limit: 3 };
        const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "kg_hybrid_search", {
          caller: SYSTEM,
          args,
        });
        expect(body?.isError).toBeFalsy();
        expect(JSON.parse(body?.content?.[0]?.text ?? "null")).toEqual(result);
        expect(calls).toEqual([{ name: "kg_hybrid_search", args }]);
      } finally {
        setKgMemoryProvider(null);
      }
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "kg_hybrid_search adds typed rows through ingress and preserves unreadable output (%s)",
    async label => {
      const env = environments.get(label)!;
      const { score: _score, matched_by: _matchedBy, ...projected } = recordedKgSearchRow;
      const missingSnippet = { iri: "bad", type: "Learning", title: "Missing snippet" };
      for (const result of [
        kgSearchSidecarFixture([recordedKgSearchRow, { ...recordedKgSearchRow, type: null }, missingSnippet]),
        { content: [{ type: "text", text: "invalid JSON" }] },
      ]) {
        const { provider } = fakeKgProvider({ ok: true, result });
        setKgMemoryProvider(provider);
        try {
          const body = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "kg_hybrid_search", {
            caller: SYSTEM, args: { query: "lessons" },
          });
          expect(body?.content).toEqual([{ type: "text", text: JSON.stringify(result, null, 2) }]);
          expect(body?.isError).toBeUndefined();
          if (result.content[0].text === "invalid JSON") {
            expect(body).not.toHaveProperty("structuredContent");
          } else {
            expect(body?.structuredContent).toEqual({ results: [projected] });
          }
        } finally {
          setKgMemoryProvider(null);
        }
      }
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "kg_semantic_search answers isError without calling a provider that lacks the capability (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      // kg_semantic_search is gated by the hybridSearch capability (KG_TOOL_CAPABILITY).
      const { provider, calls } = fakeKgProvider({ ok: true, result: { results: [] } }, { hybridSearch: false });
      setKgMemoryProvider(provider);
      try {
        const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "kg_semantic_search", {
          caller: SYSTEM,
          args: { query: "x" },
        });
        expect(body?.isError).toBe(true);
        expect(body?.content?.[0]?.text).toBe("Tool not supported by this memory provider: kg_semantic_search");
        expect(calls).toHaveLength(0);
      } finally {
        setKgMemoryProvider(null);
      }
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "kg_hybrid_search answers isError with the provider's error text on failure (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      const { provider } = fakeKgProvider({ ok: false, error: "KG sidecar unavailable: connection refused" });
      setKgMemoryProvider(provider);
      try {
        const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "kg_hybrid_search", {
          caller: SYSTEM,
          args: { query: "x" },
        });
        expect(body?.isError).toBe(true);
        expect(body?.content?.[0]?.text).toBe("KG sidecar unavailable: connection refused");
      } finally {
        setKgMemoryProvider(null);
      }
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "kg_hybrid_search with an empty result is not an error (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      const { provider } = fakeKgProvider({ ok: true, result: { results: [] } });
      setKgMemoryProvider(provider);
      try {
        const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "kg_hybrid_search", {
          caller: SYSTEM,
          args: { query: "nothing matches" },
        });
        expect(body?.isError).toBeFalsy();
        expect(JSON.parse(body?.content?.[0]?.text ?? "null")).toEqual({ results: [] });
      } finally {
        setKgMemoryProvider(null);
      }
    },
  );

  // ---- AII-713: the six writes, migrated off WRITE_TOOLS in src/mcp.ts onto this same
  // service. Business-logic parity (each action's own status codes and validation) is unit
  // tested in tools.test.ts against a mocked src/admin.ts; what's real-ingress-only here is
  // discovery metadata, the forbidden path over the wire, and Restate's own idempotency-key
  // and retry mechanics.
  it.each(VARIANTS.map(([label]) => label))(
    "the admin API lists pause_project with mcp.type: tool and mcp.role: admin (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      await callService(env.baseUrl(), "orchestratorTools", "pause_project", {
        caller: SYSTEM,
        args: { teamKey: "no-such-team", paused: true },
      });
      const response = await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools`);
      expect(response.ok).toBe(true);
      const metadata = (await response.json()) as {
        handlers: Array<{ name: string; metadata?: Record<string, string> }>;
      };
      const handler = metadata.handlers.find((h) => h.name === "pause_project");
      expect(handler?.metadata?.["mcp.type"]).toBe("tool");
      expect(handler?.metadata?.["mcp.role"]).toBe("admin");
    },
  );

  // AII-717, AII-2447: the retry policy that keeps a dead attempt from ever being re-delivered
  // (applied inside tool(), for every tool) has to actually reach each deployed handler's config,
  // not just exist in our source. The per-handler admin route
  // (`GET /services/{service}/handlers/{handler}`, restate-server 1.7.10) is the deployment record
  // for one handler; it uses snake_case keys (`retry_policy`, `max_attempts`, `on_max_attempts`),
  // consistent with `input_json_schema` above. restate-server 1.7.10 reports on_max_attempts as
  // "Kill" (capitalised enum), so the comparison below is case-insensitive.
  it.each(VARIANTS.map(([label]) => label))(
    "the admin API's per-handler record of every orchestratorTools handler carries max_attempts 1 and on_max_attempts kill (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      // Deployment metadata only appears once the handler has been invoked at least once
      // against this environment (same precondition as the mcp.type/mcp.role check above).
      await callService(env.baseUrl(), "orchestratorTools", "pause_project", {
        caller: SYSTEM,
        args: { teamKey: "no-such-team", paused: true },
      });
      const service = (await (await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools`)).json()) as {
        handlers: Array<{ name: string }>;
      };
      const names = service.handlers.map((h) => h.name);
      // A read, a write and the set is not empty: the loop below must not pass vacuously.
      expect(names).toEqual(expect.arrayContaining(["get_tenant_health", "pause_project"]));
      expect(names.length).toBeGreaterThanOrEqual(26);
      for (const name of names) {
        const response = await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools/handlers/${name}`);
        expect(response.ok, `handler record for ${name}`).toBe(true);
        const handler = (await response.json()) as Record<string, unknown>;
        const retryPolicy = (handler.retry_policy ?? handler.retryPolicy) as Record<string, unknown> | undefined;
        expect(retryPolicy, `${name}: no retry_policy field on the handler record: ${JSON.stringify(handler)}`).toBeDefined();
        expect(retryPolicy?.max_attempts ?? retryPolicy?.maxAttempts, `${name} max_attempts`).toBe(1);
        expect(String(retryPolicy?.on_max_attempts ?? retryPolicy?.onMaxAttempts).toLowerCase(), `${name} on_max_attempts`).toBe("kill");
      }
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "trigger_kg_refresh's discovered schema still declares the removed dryRun/acceptNewBaseline booleans (so zod does not strip them), and add_project's reviewers array matches the pre-migration shape (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      // Deployment metadata only appears once each handler has been invoked at least once.
      await callService(env.baseUrl(), "orchestratorTools", "trigger_kg_refresh", { caller: SYSTEM, args: {} });
      await callService(env.baseUrl(), "orchestratorTools", "add_project", { caller: SYSTEM, args: {} });

      const response = await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools`);
      const metadata = (await response.json()) as {
        handlers: Array<{ name: string; input_json_schema?: { properties?: { args?: { properties?: Record<string, unknown> } } } }>;
      };

      const kgRefreshArgs = metadata.handlers.find((h) => h.name === "trigger_kg_refresh")?.input_json_schema?.properties?.args
        ?.properties as Record<string, { type?: string }> | undefined;
      expect(kgRefreshArgs?.dryRun?.type).toBe("boolean");
      expect(kgRefreshArgs?.acceptNewBaseline?.type).toBe("boolean");

      const addProjectArgs = metadata.handlers.find((h) => h.name === "add_project")?.input_json_schema?.properties?.args?.properties;
      expect(addProjectArgs).toBeDefined();
      expect(addProjectArgs).not.toHaveProperty("reviewFixLifecycle");
      // AII-720: reviewers is now `.nullable()`, so zod's JSON schema wraps the array
      // variant in `anyOf` alongside `{ type: "null" }` instead of exposing `items` directly.
      const reviewers = addProjectArgs?.reviewers as
        | { anyOf?: Array<{ type?: string; items?: { required?: string[]; properties?: Record<string, unknown> } }> }
        | undefined;
      expect(reviewers?.anyOf).toContainEqual(expect.objectContaining({ type: "null" }));
      const reviewersArrayVariant = reviewers?.anyOf?.find((v) => v.items !== undefined);
      expect(reviewersArrayVariant?.items?.required).toEqual(["id", "gates"]);
      expect(reviewersArrayVariant?.items?.properties?.maxTurns).toMatchObject({ type: "integer", minimum: 1, maximum: 200 });
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "trigger_kg_refresh refuses dryRun: true and acceptNewBaseline: true with 400 option-removed before any dispatch (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      for (const option of ["dryRun", "acceptNewBaseline"] as const) {
        const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "trigger_kg_refresh", {
          caller: SYSTEM,
          args: { [option]: true },
        });
        // The refusal runs before the deploy-held check, preflight and KgRepo.trigger, so it is
        // the 400 answer and not the 501/409 a later gate would give.
        const result = JSON.parse(body?.content?.[0]?.text as string) as { status: number; body: Record<string, unknown> };
        expect(result.status).toBe(400);
        expect(result.body).toEqual({ error: "option-removed", option });
      }
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "add_project with reviewers: null and maxTurns: null reaches upsertMappingAction instead of the ingress's 4xx (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);

      const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "add_project", {
        caller: SYSTEM,
        args: {
          teamKey: `NULLTEST-${label}`,
          owner: "BuildDownAI",
          repo: "null-reset-fixture",
          defaultBranch: "main",
          reviewers: null,
          maxTurns: null,
        },
      });

      const result = JSON.parse(body?.content?.[0]?.text as string) as { status: number; body: Record<string, unknown> };
      expect(result.status).toBe(202);
      expect(result.body.reviewers).toBeNull();
      expect(result.body.maxTurns).toBeNull();
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "add_project creates a Codex project and ignores a retired lifecycle through real ingress (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "add_project", {
        caller: SYSTEM,
        args: { teamKey: `CODEX-${label}`, owner: "BuildDownAI", repo: "codex-fixture", defaultBranch: "main",
          reviewProcess: "codex-code-review", reviewFixLifecycle: "legacy" },
      });
      const result = JSON.parse(body?.content?.[0]?.text as string) as { status: number; body: Record<string, unknown> };
      expect(result.status).toBe(202);
      expect(result.body).toMatchObject({ reviewProcess: "codex-code-review", reviewFixLifecycle: null });
      expect(result.body.syncJobId).toBeDefined();
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "add_project lets a projects-grant service caller create a project, answering structuredContent (%s)",
    async (label) => {
      const env = environments.get(label)!;
      const db = dedup.getDb();
      const teamKey = `SVCADD-${label}`;
      try {
        const result = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "add_project", {
          caller: serviceCaller({ grants: ["projects"] }),
          args: { teamKey, owner: "BuildDownAI", repo: "svc-fixture", defaultBranch: "main" },
        });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toEqual({
          teamKey, owner: "BuildDownAI", repo: "svc-fixture", defaultBranch: "main", syncJobId: expect.any(Number),
        });
        expect(Object.keys(result.structuredContent!)).toEqual(["teamKey", "owner", "repo", "defaultBranch", "syncJobId"]);
        // The text is the whole upsert result, unchanged.
        const text = JSON.parse(result.content[0].text) as { status: number; body: Record<string, unknown> };
        expect(text.status).toBe(202);
        expect(text.body.teamKey).toBe(teamKey);
        expect(text.body.syncJobId).toBe(result.structuredContent!.syncJobId);
      } finally {
        db.prepare("DELETE FROM mappings WHERE team_key = ?").run(teamKey);
        db.prepare("DELETE FROM workflow_sync_queue WHERE team_key = ?").run(teamKey);
      }
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "add_project keeps an admin caller's extraEnv, stores it, and leaves it out of structuredContent (%s)",
    async (label) => {
      const env = environments.get(label)!;
      const db = dedup.getDb();
      const teamKey = `ADMINENV-${label}`;
      const row = () => db.prepare("SELECT extra_env FROM mappings WHERE team_key = ?").get(teamKey) as
        { extra_env: string | null } | undefined;
      try {
        const result = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "add_project", {
          caller: SYSTEM,
          args: {
            teamKey, owner: "BuildDownAI", repo: "admin-env-fixture", defaultBranch: "main",
            extraEnv: { KEEP_ME: "stored-value" },
          },
        });
        expect(result.isError).not.toBe(true);
        expect(JSON.parse(row()!.extra_env!)).toEqual({ KEEP_ME: "stored-value" });
        expect(result.structuredContent).toEqual({
          teamKey, owner: "BuildDownAI", repo: "admin-env-fixture", defaultBranch: "main", syncJobId: expect.any(Number),
        });
        expect(JSON.stringify(result.structuredContent)).not.toContain("stored-value");
      } finally {
        db.prepare("DELETE FROM mappings WHERE team_key = ?").run(teamKey);
        db.prepare("DELETE FROM workflow_sync_queue WHERE team_key = ?").run(teamKey);
      }
    },
  );

  it.each(VARIANTS.map(([label]) => label))(
    "add_project refuses an existing project, leaves its row untouched and starts no workflow sync (%s)",
    async (label) => {
      const env = environments.get(label)!;
      const db = dedup.getDb();
      const teamKey = `EXISTS-${label}`;
      const row = () => db.prepare("SELECT * FROM mappings WHERE team_key = ?").get(teamKey);
      try {
        upsertMapping(teamKey, makeMapping({
          owner: "BuildDownAI", repo: "exists-fixture", workflowFile: "claude.yml", defaultBranch: "main",
          extraEnv: { KEEP_ME: "yes" }, maxTurns: 12, maxIterations: 5,
        }));
        const before = row();

        const result = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "add_project", {
          caller: SYSTEM, args: { teamKey },
        });

        expect(result).toEqual({
          isError: true,
          structuredContent: { refused: { status: 409, error: "project-exists" } },
          content: [{ type: "text", text: `project-exists: ${teamKey}. Use update_project_settings to change it.` }],
        });
        expect(row()).toEqual(before);
        expect(getWorkflowSyncByTeam(teamKey)).toBeNull();
      } finally {
        db.prepare("DELETE FROM mappings WHERE team_key = ?").run(teamKey);
        db.prepare("DELETE FROM workflow_sync_queue WHERE team_key = ?").run(teamKey);
      }
    },
  );

  it("add_project refuses an existing project whose stored tracker configuration cannot be read", async () => {
    // getMappings() drops a row with a bad ticketing_config, so a guard that reads it would
    // let a valid create call replace the row and lose its Extra Env.
    const env = environments.get("strict")!;
    const db = dedup.getDb();
    const teamKey = "EXISTS-UNREADABLE";
    const row = () => db.prepare("SELECT * FROM mappings WHERE team_key = ?").get(teamKey);
    try {
      upsertMapping(teamKey, makeMapping({
        owner: "BuildDownAI", repo: "unreadable-fixture", workflowFile: "claude.yml", defaultBranch: "main",
        extraEnv: { KEEP_ME: "yes" }, maxTurns: 12,
      }));
      db.prepare("UPDATE mappings SET ticketing_config = ? WHERE team_key = ?").run("{bad json", teamKey);
      expect(getMappings()[teamKey]).toBeUndefined();
      const before = row();

      const result = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "add_project", {
        caller: SYSTEM, args: { teamKey, owner: "BuildDownAI", repo: "unreadable-fixture", defaultBranch: "main" },
      });

      expect(result).toEqual({
        isError: true,
        structuredContent: { refused: { status: 409, error: "project-exists" } },
        content: [{ type: "text", text: `project-exists: ${teamKey}. Use update_project_settings to change it.` }],
      });
      expect(row()).toEqual(before);
      expect(getWorkflowSyncByTeam(teamKey)).toBeNull();
    } finally {
      db.prepare("DELETE FROM mappings WHERE team_key = ?").run(teamKey);
      db.prepare("DELETE FROM workflow_sync_queue WHERE team_key = ?").run(teamKey);
    }
  }, 60_000);

  it.each(VARIANTS.map(([label]) => label))("add_project starts configured with defaults on (%s)", async (label) => {
    const env = environments.get(label)!;
    const teamKey = `CONFIGURED-${label}`;
    try {
      if (!dedup.getDb().prepare("SELECT 1 FROM model_account_profiles WHERE profile_id = 'health-test'").get()) saveAccountProfileRevision(makeStageAgentProfile());
      setOrchestratorDefaults(makeStageAgentDefaults());
      const result = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "add_project", {
        caller: SYSTEM, args: { teamKey, owner: "BuildDownAI", repo: "configured-fixture", defaultBranch: "main" },
      });
      expect(JSON.parse(result.content![0].text).status).toBe(202);
      const health = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "get_tenant_health", { caller: SYSTEM, args: {} });
      expect(JSON.parse(health.content[0].text).stageAgents.projects).toContainEqual({ teamKey, agentMode: "configured" });
    } finally {
      setProjectConfigured(teamKey, false);
      setOrchestratorDefaults({ version: 1, mode: "legacy" });
    }
  });

  it.each(VARIANTS.map(([label]) => label))("reports configured and legacy stage agents through ingress (%s)", async (label) => {
    const env = environments.get(label)!;
    try {
      if (!dedup.getDb().prepare("SELECT 1 FROM model_account_profiles WHERE profile_id = 'health-test'").get()) {
        saveAccountProfileRevision(makeStageAgentProfile());
      }
      setOrchestratorDefaults(makeStageAgentDefaults());
      dedup.getDb().prepare("INSERT OR IGNORE INTO mappings (team_key, owner, repo, workflow_file, default_branch) VALUES ('AII', 'acme', 'widgets', 'claude.yml', 'main')").run();
      setProjectConfigured("AII", true);
      setProjectConfigured("BDS", false);
      const result = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "get_tenant_health", {
        caller: { kind: "human", email: "user@example.com", role: "user", grants: [] }, args: {},
      });
      expect(result.isError).toBeFalsy();
      const stageAgents = JSON.parse(result.content[0].text).stageAgents;
      expect(stageAgents.defaultsMode).toBe("configured");
      expect(stageAgents.projects.filter((project: { teamKey: string }) => ["AII", "BDS"].includes(project.teamKey))).toEqual([{ teamKey: "AII", agentMode: "configured" }, { teamKey: "BDS", agentMode: "legacy" }]);
    } finally {
      setProjectConfigured("AII", false);
      setProjectConfigured("BDS", false);
      setOrchestratorDefaults({ version: 1, mode: "legacy" });
      dedup.getDb().prepare("DELETE FROM mappings WHERE team_key = 'AII'").run();
    }
  });

  it.each(VARIANTS.map(([label]) => label))(
    "a user caller is refused a write tool over the real ingress and never runs the action (%s)",
    async (label) => {
      const env = environments.get(label);
      if (!env) throw new Error(`environment "${label}" did not start`);
      const body = await callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "clear_dispatch_dedup", {
        caller: { kind: "human", email: "user@example.com", role: "user" },
        args: { issueId: "some-issue" },
      });
      expect(body?.isError).toBe(true);
      expect(body?.content?.[0]?.text).toBe("forbidden: clear_dispatch_dedup requires the admin role");
    },
  );

  it("strict (alwaysReplay): ctx.run runs its closure once while the code outside it re-executes on replay (AII-717)", async () => {
    const env = environments.get("strict");
    if (!env) throw new Error('environment "strict" did not start');
    replayInsideCounter = 0;
    replayOutsideCounter = 0;

    await callService(env.baseUrl(), "replayCounterTools", "increment", { caller: SYSTEM, args: {} });

    // insideCounter is journaled by ctx.run: recovered from the journal on every replay after
    // the first, never re-run. outsideCounter runs again on each replay the strict (0s inactivity)
    // server forces at the handler's one durable step — this is the same mechanism that
    // would double-run a bare admin action call outside ctx.run after a real crash (AII-717's
    // concrete failure: a replayed clear_dispatch_dedup deleting a dedup row the first poll
    // had just written).
    expect(replayInsideCounter).toBe(1);
    expect(replayOutsideCounter).toBeGreaterThan(1);
  });

  it.each(VARIANTS.map(([label]) => label))("checks a slow multi-invocation OpenRouter batch with a secret-free journal and admin discovery (%s)", async label => {
    const env = environments.get(label)!;
    const key = "SENTINEL-RESTATE-OPENROUTER-KEY";
    const body = "SENTINEL-RESTATE-OPENROUTER-BODY";
    const dispatchId = `cost-check-${label}`;
    saveAccountProfileRevision({ ...makeStageAgentProfile(), profileId: dispatchId, provider: "openrouter",
      authMode: "openrouter-api-key", metadata: { credentialRef: `model-account:${dispatchId}` } });
    dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, 'implementation', ?, 1, 'claude', 'openrouter', 'test-model', 'openrouter-api-key', 'succeeded', 1, ?)`)
      .run(dispatchId, dispatchId, dispatchId, JSON.stringify({ costUsd: 0.3, openrouterGenerations: ["gen-1", "gen-2"] }));
    for (let i = 0; i < 6; i++) {
      dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
        (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
        VALUES (?, ?, 'implementation', ?, 1, 'claude', 'openrouter', 'test-model', 'openrouter-api-key', 'succeeded', 1, ?)`)
        .run(`${dispatchId}-${i}`, dispatchId, dispatchId, JSON.stringify({ costUsd: 0.1, openrouterGenerations: ["gen-1"] }));
    }
    const credentials = createModelAuthRuntime({ config: { githubAppId: "", githubAppPrivateKey: "", sessionImage: "" } }).credentials;
    credentials.resolveProtectedSecret = () => key;
    const fake = fakeFetch({ "GET /api/v1/generation": async ({ url, headers }) => {
      await new Promise(resolve => setTimeout(resolve, 9_000)); // restate-test-allow: slow HTTP dependency exercises the dispatch-wide pool
      expect(headers.get("authorization")).toBe(`Bearer ${key}`);
      return { json: { data: { total_cost: url.searchParams.get("id") === "gen-1" ? 0.1 : 0.2 }, extra: body } };
    } });
    setOpenRouterCostCredentialDeps(credentials, fake.fetch);
    try {
      const invoke = (caller: Caller) => callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "check_openrouter_costs", { caller, args: { dispatchId } });
      expect((await invoke(serviceCaller())).isError).toBe(true);
      expect(fake.calls).toHaveLength(0);
      const result = await invoke(systemCaller());
      expect(JSON.parse(result.content[0]!.text).invocations[0]).toMatchObject({ status: "match", differenceUsd: "0" });
      expect(fake.calls).toHaveLength(8);
      const comparisons = JSON.parse(result.content[0]!.text).invocations;
      expect(comparisons).toHaveLength(7);
      expect(comparisons.every((comparison: { status: string }) => comparison.status === "match")).toBe(true);
      const metadata = await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools/handlers/check_openrouter_costs`).then(r => r.json());
      expect(OPENROUTER_COST_TOOL_TIMEOUT_MS).toBe(560_000);
      expectDurationMs(metadata.inactivity_timeout, OPENROUTER_COST_TOOL_TIMEOUT_MS, "inactivity_timeout");
      expectDurationMs(metadata.abort_timeout, OPENROUTER_COST_TOOL_TIMEOUT_MS + 300_000, "abort_timeout");
      expect(metadata.abort_timeout).not.toEqual(metadata.inactivity_timeout);
      const catalog = await discoverTools({ adminBaseUrl: env.adminAPIBaseUrl() });
      expect(catalog.find(t => t.name === "check_openrouter_costs")).toMatchObject({ role: "admin" });
      const invocations = await queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'orchestratorTools' AND target_handler_name = 'check_openrouter_costs'");
      const journals: string[] = [];
      for (const invocation of invocations) {
        const entries = await journalEntries(env.adminAPIBaseUrl(), String(invocation.id));
        expect(entries.length).toBeGreaterThan(0);
        const text = journalText(entries);
        journals.push(text);
        expect(text).not.toContain(key);
        expect(text).not.toContain(body);
      }
      expect(journals.join("\n")).toContain("check-openrouter-costs");
      expect(journals.join("\n")).toContain("match");
    } finally { setOpenRouterCostCredentialDeps(null); }
  }, 90_000);

  it("imports an environment account through one secret-free journal step", async () => {
    const env = environments.get("strict")!;
    const names = ["RUNNER_TOKEN_SECRET", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
    const previous = names.map(name => process.env[name]);
    const token = "SENTINEL-RESTATE-ENV-IMPORT";
    const ref = "model-account:adopted-env-claude-subscription";
    const defaults = getOrchestratorDefaults();
    const mappings = getMappings();
    const projects = dedup.getDb().prepare("SELECT * FROM stage_agent_config_revisions WHERE scope_kind = 'project'").all();
    try {
      process.env.RUNNER_TOKEN_SECRET = "test-environment-import-secret";
      process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
      delete process.env.ANTHROPIC_API_KEY;
      const invoke = (caller = SYSTEM as Caller) => callService<ToolCallResult>(env.baseUrl(), "orchestratorTools", "import_environment_credential", { caller, args: {} });
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      expect(JSON.parse((await invoke()).content![0]!.text)).toEqual({ status: 404, body: { error: "no model credential in the environment" } });
      process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
      delete process.env.RUNNER_TOKEN_SECRET;
      expect(JSON.parse((await invoke()).content![0]!.text)).toEqual({ status: 503, body: { error: "RUNNER_TOKEN_SECRET is not set; the encryption key derives from it" } });
      process.env.RUNNER_TOKEN_SECRET = "test-environment-import-secret";
      const first = await invoke();
      expect(JSON.parse(first.content![0]!.text)).toMatchObject({ status: 201, body: { result: "created", profileId: "adopted-env-claude-subscription" } });
      const store = createModelProtectedSecrets({ env: process.env });
      expect(store.delete(ref).ok).toBe(true);
      expect(store.open(ref).ok).toBe(false);
      const repaired = await invoke();
      expect(JSON.parse(repaired.content![0]!.text)).toMatchObject({ status: 201, body: { result: "created" } });
      expect(store.resolve(ref)).toBe(token);
      const second = await invoke();
      expect(JSON.parse(second.content![0]!.text)).toMatchObject({ status: 200, body: { result: "already-imported" } });
      expect((await invoke({ kind: "human", email: "user@example.com", role: "user", grants: [] })).isError).toBe(true);
      expect(getOrchestratorDefaults()).toEqual(defaults);
      expect(getMappings()).toEqual(mappings);
      expect(dedup.getDb().prepare("SELECT * FROM stage_agent_config_revisions WHERE scope_kind = 'project'").all()).toEqual(projects);
      let status = 0;
      let body = "";
      handleAdminRequest({ url: "/api/model-accounts", method: "GET", headers: { authorization: `Bearer ${createSession()}` } } as never,
        { writeHead: (code: number) => { status = code; }, end: (data: string) => { body = data; } } as never,
        { adminAccessCode: "test" } as never, {} as never);
      expect(status).toBe(200);
      expect(body).toContain('"credentialSet":true');
      expect(body).toContain("adopted-env-claude-subscription");
      const invocations = await queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'orchestratorTools' AND target_handler_name = 'import_environment_credential'");
      expect(invocations.length).toBeGreaterThanOrEqual(3);
      const journals: string[] = [];
      for (const invocation of invocations) {
        const entries = await journalEntries(env.adminAPIBaseUrl(), String(invocation.id));
        const text = journalText(entries);
        journals.push(text);
        expect(text).not.toContain(token);
        expect(text).not.toContain(ref);
      }
      // Prove the absence checks searched the decoded import result, not an empty journal.
      expect(journals.join("\n")).toContain("adopted-env-claude-subscription");
      expect(journals.join("\n")).toContain("import-environment-credential");
      expect(JSON.stringify([first, repaired, second, body])).not.toContain(token);
      expect(JSON.stringify([first, repaired, second, body])).not.toContain(ref);
      const metadata = await fetch(`${env.adminAPIBaseUrl()}/services/orchestratorTools/handlers/import_environment_credential`).then(r => r.json());
      expect(metadata).toMatchObject({ retry_policy: { max_attempts: 1, on_max_attempts: "Kill" } });
    } finally {
      names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
    }
  });

  it("journals base settings without refresh dependencies and exposes them on the settings API", async () => {
    const env = environments.get("strict")!;
    const input = { caller: SYSTEM, args: { codeRepo: "owner/base", graphLabel: "Base label" } };
    const first = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "set_kg_base_settings", input, { "idempotency-key": "base-settings" });
    expect(JSON.parse(first.content[0].text)).toMatchObject({ saved: true, codeRepo: "owner/base", graphLabel: "Base label" });
    const second = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "set_kg_base_settings", { caller: SYSTEM, args: { codeRepo: null } }, { "idempotency-key": "base-settings" });
    expect(second).toEqual(first);
    let status = 0;
    let body = "";
    handleAdminRequest({ url: "/api/settings", method: "GET", headers: { authorization: `Bearer ${createSession()}` } } as never,
      { writeHead: (code: number) => { status = code; }, end: (data: string) => { body = data; } } as never,
      { adminAccessCode: "test" } as never, {} as never);
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ kg_code_repo: "owner/base", kg_graph_label: "Base label" });
    const cleared = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "set_kg_base_settings", { caller: SYSTEM, args: { graphLabel: null } });
    const missing = JSON.parse(cleared.content[0].text).missing;
    expect(missing).not.toContain("kg_graph_label");
    expect(missing).toEqual(expect.arrayContaining(["kg_namespace", "kg_graph_name", "kg_stardog_db"]));
    // Authorization scenarios also invoke this handler; their journals have no write step.
    // Select this save explicitly rather than relying on the admin query's row order.
    const invocations = await queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'orchestratorTools' AND target_handler_name = 'set_kg_base_settings' AND idempotency_key = 'base-settings'");
    expect(invocations).toHaveLength(1);
    const entries = await journalEntries(env.adminAPIBaseUrl(), String(invocations[0].id));
    expect(journalText(entries)).toContain("set-kg-base-settings");
  });

  it("AII-2448: a real deploy hold lets reads, writes and a sync trigger through the ingress, and the sync row stays pending", async () => {
    const env = environments.get("strict")!;
    const teamKey = "HOLD-SYNC";
    const hold = await import("../../deploy-hold.js");
    const queue = await import("../../workflow-sync-queue.js");
    upsertMapping(teamKey, makeMapping({ owner: "BuildDownAI", repo: "hold-sync" }));
    hold.setDeployHold();
    try {
      const call = (name: string, args: Record<string, unknown>) =>
        callTool(name, args, systemCaller(), { ingressBaseUrl: env.baseUrl(), restateReady: () => true });
      const read = await call("list_projects", {});
      expect(read.status).toBe("ok");
      const write = await call("set_project_run_limit", { teamKey, maxInProgressAiIssues: 5 });
      expect(write.status).toBe("ok");
      if (write.status !== "ok") throw new Error("unreachable");
      expect(JSON.parse(write.content[0].text)).toEqual({ status: 200, body: { updated: true } });
      const model = "aii-2448-hold-test";
      const saved = await call("set_model_settings", { backend: "fly-machines", model, entry: { contextTokens: 1000000 } });
      try {
        expect(saved.status).toBe("ok");
        if (saved.status !== "ok") throw new Error("unreachable");
        expect(JSON.parse(saved.content[0].text)).toMatchObject({ [model]: { contextTokens: 1000000 } });
      } finally {
        await call("set_model_settings", { backend: "fly-machines", model, entry: null });
      }
      const sync = await call("trigger_workflow_sync", { teamKey });
      if (sync.status !== "ok") throw new Error("unreachable");
      const { body } = JSON.parse(sync.content[0].text) as { body: { syncJobId: number } };
      expect(queue.getWorkflowSyncById(body.syncJobId)?.status).toBe("pending");
    } finally {
      hold.clearDeployHold();
    }
  });

  it("set_project_run_limit changes only the cap and refuses invalid or unauthorized calls", async () => {
    const env = environments.get("strict")!;
    const db = dedup.getDb();
    const teamKey = "RUN-LIMIT";
    const seeded = makeMapping({
      owner: "BuildDownAI", repo: "skills", workflowFile: "claude.yml", defaultBranch: "testing",
      maxInProgressAiIssues: 7, executionMode: "fly-machines", sessionMode: "hybrid",
      machineCpuKind: "performance", machineCpus: 4, machineMemoryMb: 8192,
      planningEnabled: true, planningWorkflowFile: "plan.yml", autoApprovePlans: false, autoMerge: true,
      extraEnv: { SUPER_SECRET: "leak-me", OTHER: "kept" }, provider: "anthropic",
      paused: true, maxTurns: 12, maxIterations: 3, maxJobMinutes: 45, branchPrefix: "pr",
      skillsRepo: "BuildDownAI/skills", dependencyTokenScope: "installation", memoryProviderId: "sidecar",
      reviewers: [{ id: "gap-analysis", gates: true }], prDispatchBudget: 2,
      reviewFixLifecycle: "restate", trustedReviewAuthors: ["trusted"], reviewProcess: "ai-implement",
    });
    const row = () => db.prepare("SELECT * FROM mappings WHERE team_key = ?").get(teamKey);
    const invoke = (args: Record<string, unknown>, caller: Caller = systemCaller()) =>
      callTool("set_project_run_limit", args, caller, {
        ingressBaseUrl: env.baseUrl(), restateReady: () => true,
      });
    try {
      upsertMapping(teamKey, seeded);
      const before = row() as Record<string, unknown>;
      const success = await invoke({ teamKey, maxInProgressAiIssues: 6 });
      expect(success.status).toBe("ok");
      if (success.status !== "ok") throw new Error("unreachable");
      expect(JSON.parse(success.content[0].text)).toEqual({ status: 200, body: { updated: true } });
      expect(row()).toEqual({ ...before, max_in_progress_ai_issues: 6 });
      const projects = await callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "list_projects", { caller: SYSTEM, args: {} });
      expect(JSON.parse(projects.content[0].text)).toContainEqual(expect.objectContaining({ teamKey, maxInProgressAiIssues: 6 }));
      const updated = row();
      for (const max of [0, -1, 1.5, "6"]) {
        const result = await invoke({ teamKey, maxInProgressAiIssues: max });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("unreachable");
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/^400/);
        expect(row()).toEqual(updated);
      }
      const missing = await invoke({ teamKey: "NO-SUCH-RUN-LIMIT", maxInProgressAiIssues: 6 });
      if (missing.status !== "ok") throw new Error("unreachable");
      expect(JSON.parse(missing.content[0].text)).toEqual({ status: 404, body: { updated: false } });
      expect(db.prepare("SELECT * FROM mappings WHERE team_key = ?").get("NO-SUCH-RUN-LIMIT")).toBeUndefined();
      const forbidden = await invoke({ teamKey, maxInProgressAiIssues: 9 }, { ...systemCaller(), role: "user" });
      if (forbidden.status !== "ok") throw new Error("unreachable");
      expect(forbidden.isError).toBe(true);
      expect(forbidden.content[0].text).toBe("forbidden: set_project_run_limit requires the admin role");
      expect(row()).toEqual(updated);
    } finally {
      db.prepare("DELETE FROM mappings WHERE team_key = ?").run(teamKey);
    }
  });

  it("pause_project: a second ingress call with the same idempotency key attaches to the first result instead of running pauseProjectAction again", async () => {
    const env = environments.get("strict");
    if (!env) throw new Error('environment "strict" did not start');
    const key = "pause-project-dedup-test";

    const first = await callService<ToolCallResult>(
      env.baseUrl(),
      "orchestratorTools",
      "pause_project",
      { caller: SYSTEM, args: { teamKey: "BDS", paused: true } },
      { "idempotency-key": key },
    );
    expect(JSON.parse(first.content?.[0]?.text as string)).toEqual({ status: 200, body: { updated: true, paused: true } });

    // Same key, opposite `paused` value — if this ran pauseProjectAction again the mapping
    // would flip back to false; instead Restate returns the first call's cached result and
    // the second `args` are never seen by the handler.
    const second = await callService<ToolCallResult>(
      env.baseUrl(),
      "orchestratorTools",
      "pause_project",
      { caller: SYSTEM, args: { teamKey: "BDS", paused: false } },
      { "idempotency-key": key },
    );
    expect(JSON.parse(second.content?.[0]?.text as string)).toEqual({ status: 200, body: { updated: true, paused: true } });

    expect(getMappings().BDS?.paused).toBe(true);
  });

  // Uses a retry-enabled server: the strict variant kills a throwing handler on its first
  // attempt, so it cannot demonstrate a retry succeeding — see idempotentTools' comment
  // for why this bypasses tool() to prove it.
  it(
    "throws_once_then_succeeds: Restate retries the raw handler until it succeeds, then a second call with the same idempotency key doesn't run it a third time",
    async () => {
      const env = await startRetryEnabled([idempotentTools], { variant: "alwaysReplay", storage: "memory" });
      try {
        const key = "throws-once-dedup-test";

        const first = await callService<{ attempt: number }>(
          env.baseUrl(),
          "idempotentTools",
          "throws_once_then_succeeds",
          {},
          { "idempotency-key": key },
        );
        expect(first).toEqual({ attempt: 2 });
        expect(idempotentAttempts).toBe(2);

        const second = await callService<{ attempt: number }>(
          env.baseUrl(),
          "idempotentTools",
          "throws_once_then_succeeds",
          {},
          { "idempotency-key": key },
        );
        expect(second).toEqual({ attempt: 2 });
        expect(idempotentAttempts).toBe(2);
      } finally {
        await env.stop();
      }
    },
    30_000,
  );
});

// AII-2447: a read that a restart cuts off is killed, not retried forever, so it cannot hold the
// next version's registration. The server is the retry-enabled one (not `strict`, whose
// server-wide single attempt would pass without the policy). The replacement endpoint lacks the
// handler, so Restate's retry reaches RT0018: without the policy the invocation keeps backing off.
describe("a read cut off by a restart (AII-2447)", () => {
  const held = gate("held read");
  const heldRead = tool(
    { description: "a read held open by a gate", input: z.object({}), role: "user", operation: "read" },
    async (): Promise<ToolResponse> => {
      await held.wait();
      return { content: [{ type: "text", text: "released" }] };
    },
  );
  const heldTools = restate.service({ name: "restartReadTools", handlers: { held_read: heldRead } });
  const changedTools = restate.service({
    name: "restartReadTools",
    handlers: { other_read: tool({ description: "changed", input: z.object({}), role: "user", operation: "read" }, async () => ({ content: [{ type: "text", text: "changed" }] })) },
  });

  it("is completed (killed) after the restart and leaves no non-completed invocation", async () => {
    const env = await startRetryEnabled([heldTools]);
    let replacement: Awaited<ReturnType<typeof replaceEndpoint>> | undefined;
    try {
      const uri = `http://127.0.0.1:${env.endpointPort()}`;
      const sent = await fetch(`${env.baseUrl()}/restartReadTools/held_read/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ caller: SYSTEM, args: {} }),
      });
      expect(sent.ok).toBe(true);
      const { invocationId } = (await sent.json()) as { invocationId: string };
      await held.reached();
      replacement = await replaceEndpoint(env, [changedTools]);
      await env.startedRestateServer.restart();
      await expect(attachInvocation(env.baseUrl(), invocationId)).rejects.toThrow(/attach .* failed/);
      await eventually(
        () => queryNonCompletedInvocations(fetch, env.adminAPIBaseUrl(), uri),
        (n) => n === 0,
        { label: "no open invocation" },
      );
    } finally {
      held.release();
      replacement?.close();
      await env.stop();
    }
  }, 90_000);
});

// AII-2455: the second outcome of a restart. A write cut off inside `ctx.run` meets a new endpoint that
// still has the handler, so Restate runs the call once more instead of killing it. Either way no
// invocation stays open. The run count of the step is not asserted: it depends on which of the two
// processes is ready first.
describe("a write cut off inside ctx.run by a restart, with the same handler in the new endpoint (AII-2455)", () => {
  const held = gate("held write step");
  const heldWrite = tool(
    { description: "a write held open inside ctx.run", input: z.object({}), role: "admin", operation: "write" },
    async (ctx): Promise<ToolResponse> => {
      await ctx.run("held step", async () => {
        await held.wait();
        return "done";
      }, { maxRetryAttempts: 1 });
      return { content: [{ type: "text", text: "released" }] };
    },
  );
  const sameTools = () => restate.service({ name: "restartWriteTools", handlers: { held_write: heldWrite } });

  it("is completed with success after the restart and leaves no non-completed invocation", async () => {
    const env = await startRetryEnabled([sameTools()]);
    let replacement: Awaited<ReturnType<typeof replaceEndpoint>> | undefined;
    try {
      const uri = `http://127.0.0.1:${env.endpointPort()}`;
      const sent = await fetch(`${env.baseUrl()}/restartWriteTools/held_write/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ caller: SYSTEM, args: {} }),
      });
      expect(sent.ok).toBe(true);
      const { invocationId } = (await sent.json()) as { invocationId: string };
      await held.reached();
      replacement = await replaceEndpoint(env, [sameTools()]);
      await env.startedRestateServer.restart();
      // The gate does not re-arm, so the rerun on the new endpoint passes straight through.
      held.release();
      await attachInvocation(env.baseUrl(), invocationId);
      await eventually(
        () => queryNonCompletedInvocations(fetch, env.adminAPIBaseUrl(), uri),
        (n) => n === 0,
        { label: "no open invocation" },
      );
    } finally {
      held.release();
      replacement?.close();
      await env.stop();
    }
  }, 90_000);
});

// AII-2377: an add-on's tools reach callTool through the one tool service startup builds, from the loaded add-ons.
describe("an add-on's tools in the service startup builds (Restate, AII-2377)", () => {
  const addonId = "6d1e0f2a-3b4c-4d5e-8f60-718293a4b5c6";
  const USER: Caller = { kind: "human", email: "user@example.com", role: "user", grants: [] };
  const ADMIN: Caller = { kind: "human", email: "admin@example.com", role: "admin", grants: [] };
  let environments: Map<string, RestateEnvironment>;

  const setAddonState = (state: string): void => {
    dedup.getDb().prepare("UPDATE addons SET state = ? WHERE id = ?").run(state, addonId);
  };

  beforeAll(async () => {
    dedup.getDb();
    initAddonRecordTables();
    seedAddonRecord(dedup.getDb(), addonId, "demo", "enabled");
    const declared = {
      demo_status: addonTool({ description: "demo status", input: z.object({}), role: "user", operation: "read" }, async () => ({ content: [{ type: "text", text: "demo status ran" }] })),
      demo_admin: addonTool({ description: "demo admin read", input: z.object({}), role: "admin", operation: "read" }, async () => ({ content: [{ type: "text", text: "demo admin ran" }] })),
    };
    const service = createOrchestratorTools([loadedAddon(makeAddonManifest({ id: addonId, name: "demo", tools: declared }), { buildAddonTool })]);
    environments = await startVariants([service]);
  }, 60_000);

  afterAll(async () => {
    await stopAll(environments);
  });

  const call = (label: string, name: string, caller: Caller) =>
    callTool(name, {}, caller, { ingressBaseUrl: environments.get(label)!.baseUrl(), restateReady: () => true });

  it.each(VARIANTS.map(([label]) => label))("answers a call to an add-on's tool while its add-on is enabled, and refuses it while it is disabled (%s)", async (label) => {
    setAddonState("enabled");
    expect(await call(label, "demo_status", USER)).toEqual({ status: "ok", content: [{ type: "text", text: "demo status ran" }] });

    setAddonState("disabled");
    const refusal = `demo_status is not available because its add-on demo (${addonId}) is disabled`;
    expect(await call(label, "demo_status", USER)).toEqual({
      status: "ok",
      isError: true,
      content: [{ type: "text", text: refusal }],
      structuredContent: { refused: { status: 409, error: refusal, code: "addon-not-enabled" } },
    });
  });

  it.each(VARIANTS.map(([label]) => label))("gives a user calling a disabled add-on's admin tool tool()'s refusal, before the add-on's state is read (%s)", async (label) => {
    setAddonState("disabled");

    expect(await call(label, "demo_admin", USER)).toEqual({ status: "ok", isError: true, content: [{ type: "text", text: "forbidden: demo_admin requires the admin role" }] });
    const refusal = `demo_admin is not available because its add-on demo (${addonId}) is disabled`;
    expect(await call(label, "demo_admin", ADMIN)).toEqual({
      status: "ok",
      isError: true,
      content: [{ type: "text", text: refusal }],
      structuredContent: { refused: { status: 409, error: refusal, code: "addon-not-enabled" } },
    });
  });

  it.each(VARIANTS.map(([label]) => label))("discovers an add-on's tools with their add-on's id through the real registration, whatever its state, beside the built-in tools (%s)", async (label) => {
    setAddonState("disabled");

    const discovered = await discoverTools({ adminBaseUrl: environments.get(label)!.adminAPIBaseUrl() });
    const addonTools = discovered
      .filter((tool) => tool.addonId !== undefined)
      .map(({ name, addonId: id, role }) => ({ name, addonId: id, role }))
      .sort((a, b) => a.name.localeCompare(b.name));

    expect(addonTools).toEqual([
      { name: "demo_admin", addonId, role: "admin" },
      { name: "demo_status", addonId, role: "user" },
    ]);
    expect(discovered.map((tool) => tool.name)).toContain("list_projects");
  });
});
