/**
 * Behavioral tests for `src/agent-run-preparation.ts` (AII-956) against a temp SQLite
 * file with the real config store, ownership layer and session store. Synthetic
 * credentials and injected fakes only: no network, no paid model calls.
 */
import { describe, it, expect, beforeEach, onTestFinished, vi } from "vitest";
import { createStageExecutor } from "../pipeline/stage-executor.js";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync, type spawn } from "node:child_process";
import { runPlanningLocally } from "../run-planning.js";
import { AB_TEST_STAGE_NAMES } from "../agent-config.js";
import { issueDispatchFields, parseIssueConfig } from "../issue-config.js";
import crypto from "node:crypto";
import { serializeChatGptPlanRecord } from "../chatgpt-plan-token.js";
import type * as DedupModule from "../dedup.js";
import type * as PrepModule from "../agent-run-preparation.js";
import type * as StoreModule from "../agent-config-store.js";
import type * as OwnershipModule from "../model-session-ownership.js";
import type * as SessionModule from "../model-session-store.js";
import { createModelSessionKeyProvider } from "../model-session-keys.js";
import { makeChatGptPlanRecord } from "./helpers/builders.js";
import { testDb, type TestDb } from "./helpers/test-db.js";
import { testDir } from "./helpers/test-dir.js";

// `events` records resolver calls and reservations in order, to assert proof timing.
let events: string[];
const mockCredentials = () => vi.doMock("../model-credentials.js", async () => {
  const actual = await vi.importActual<typeof import("../model-credentials.js")>("../model-credentials.js");
  return {
    ...actual,
    resolveModelCredential: (req: { profileId: string }, d: never) => {
      const result = actual.resolveModelCredential(req as never, d);
      events.push(`proof:${req.profileId}`);
      return result;
    },
  };
});

const API_SENTINEL = "sk-synthetic-api-SENTINEL-0001";
const SESSION_SENTINEL = "synthetic-session-SENTINEL-0002";
const OPERATOR = { synthetic: "operator" };
const REPO = "acme/app";
const WORKFLOW = `# ${"ai-implement-capability: stage-agent-config-v1"}\n# ${"ai-implement-capability: stage-agent-launch-context-v1"}\nname: implement\n`;

const MODULES = {
  dedup: () => import("../dedup.js"),
  prep: () => import("../agent-run-preparation.js"),
  store: () => import("../agent-config-store.js"),
  own: () => import("../model-session-ownership.js"),
  sessionMod: () => import("../model-session-store.js"),
  credentials: () => import("../model-credentials.js"),
};

let testDatabase: TestDb<typeof MODULES>;
let dedup: typeof DedupModule;
let prep: typeof PrepModule;
let store: typeof StoreModule;
let own: typeof OwnershipModule;
let sessions: SessionModule.ModelSessionStore;
let ownership: OwnershipModule.ModelSessionOwnership;
let deps: PrepModule.AgentRunPreparationDeps;
let files: Record<string, string | null> | "throw";
let secrets: Map<string, string | { region: string; accessKeyId: string; secretAccessKey: string }>;
let secretReads: string[];

function stage(profile: string, agent: "claude" | "codex", provider: "anthropic" | "openai" | "bedrock") {
  return { agent, provider, model: "m", accountProfileId: profile, invocationTimeoutMs: 60_000 };
}

function seedProfiles() {
  store.saveAccountProfileRevision({
    profileId: "api", identity: "Api", revision: 1, agent: "claude", provider: "anthropic",
    authMode: "anthropic-api-key", metadata: { credentialRef: "model-account:api" },
  });
  store.saveAccountProfileRevision({
    profileId: "sub", identity: "Sub", revision: 1, agent: "claude", provider: "anthropic",
    authMode: "claude-subscription", metadata: { credentialRef: "model-account:sub" },
  });
  store.saveAccountProfileRevision({
    profileId: "sub2", identity: "Sub2", revision: 1, agent: "claude", provider: "anthropic",
    authMode: "claude-subscription", metadata: { credentialRef: "model-account:sub" },
  });
  store.saveAccountProfileRevision({
    profileId: "cdx", identity: "Cdx", revision: 1, agent: "codex", provider: "openai",
    authMode: "codex-subscription",
  });
  store.saveAccountProfileRevision({
    profileId: "brk", identity: "Brk", revision: 1, agent: "claude", provider: "bedrock",
    authMode: "bedrock", metadata: { credentialRef: "model-account:brk" },
  });
  store.setOrchestratorDefaults({
    version: 1, mode: "configured",
    stages: { planning: stage("api", "claude", "anthropic"), implementation: stage("sub", "claude", "anthropic"), review: stage("api", "claude", "anthropic") },
  });
}

function useStages(planning: [string, "claude" | "codex", "anthropic" | "openai" | "bedrock"], implementation: [string, "claude" | "codex", "anthropic" | "openai" | "bedrock"]) {
  store.setOrchestratorDefaults({
    version: 1, mode: "configured",
    stages: { planning: stage(...(planning as [string, "claude", "anthropic"])), implementation: stage(...(implementation as [string, "claude", "anthropic"])), review: stage(...(planning as [string, "claude", "anthropic"])) },
  });
}

function optIn() {
  store.setProjectConfigured("AII", true);
}

/** Leaves a session state another (released) dispatch imported, as the operator CLI would. */
function seedSession(profileId: string) {
  const r = ownership.reserve({ dispatchId: `seed-${profileId}`, profiles: [{ profileId, authMode: "subscription" }] });
  if (r.status !== "reserved") throw new Error("seed reserve failed");
  const gen = r.reservations[0]!.generation;
  const res = sessions.importSession({ profileId, ownerGeneration: gen, sessionData: SESSION_SENTINEL, operator: OPERATOR });
  expect(res.ok).toBe(true);
  expect(ownership.releaseLaunchRejected({ dispatchId: `seed-${profileId}`, profileId, generation: gen }).status).toBe("ok");
}

function request(over: Partial<PrepModule.AgentRunRequest> = {}): PrepModule.AgentRunRequest {
  return {
    dispatchId: "d1", projectKey: "AII", backend: "github-actions", workflowRepository: REPO,
    workflowFile: "claude-implement.yml", ...over,
  };
}

function rows(table: string): Array<Record<string, unknown>> {
  return dedup.getDb().prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>;
}

function counts() {
  return {
    snapshots: rows("run_agent_config_snapshots").length,
    grants: rows("model_credential_grants").length,
    reservations: rows("model_profile_reservations").length,
  };
}

function ready(r: PrepModule.AgentRunPreparation) {
  if (r.status !== "ready") throw new Error(`expected ready, got ${JSON.stringify(r)}`);
  return r;
}

beforeEach(async () => {
  events = [];
  mockCredentials();
  testDatabase = await testDb({ modules: MODULES });
  ({ dedup, prep, store, own } = testDatabase.modules);
  sessions = testDatabase.modules.sessionMod.createModelSessionStore({
    keys: createModelSessionKeyProvider({ RUNNER_TOKEN_SECRET: "synthetic-prep-secret" }),
    verifyOwner: own.sessionOwnerVerifier,
    authorizeOperator: (op) => op === OPERATOR,
  });
  ownership = own.createModelSessionOwnership({ store: sessions, probe: () => "terminated" });
  // A stored ChatGPT plan record, so the real resolver proves the `cdx` profile.
  const seeded = sessions.writePlanRecord({ profileId: "cdx", expectedSequence: null, sessionData: serializeChatGptPlanRecord(makeChatGptPlanRecord()) });
  if (!seeded.ok) throw new Error("plan record seed failed");
  files = {
    ".github/workflows/claude-implement.yml": WORKFLOW,
    ".github/workflows/comment-trigger.yml": null,
    ".github/workflows/claude-kg-refresh.yml": null,
  };
  secrets = new Map<string, string | { region: string; accessKeyId: string; secretAccessKey: string }>([["model-account:sub", SESSION_SENTINEL], ["model-account:api", API_SENTINEL], ["model-account:brk", { region: "us-east-1", accessKeyId: "AKIASYNTHETIC0001", secretAccessKey: "synthetic-secret-0003" }]]);
  secretReads = [];
  deps = {
    ownership: {
      ...ownership,
      reserve: (input) => {
        events.push("reserve");
        return ownership.reserve(input);
      },
    } as typeof ownership,
    readDefaultBranchWorkflows: async () => {
      if (files === "throw") throw new Error("boom");
      return files;
    },
    credentials: {
      sessionStore: sessions,
      resolveProtectedSecret: (ref) => {
        secretReads.push(ref);
        return secrets.get(ref);
      },
    },
  };
  seedProfiles();
  optIn();
  seedSession("sub");
  seedSession("sub2");
});

describe("legacy", () => {
  it("returns legacy without writing anything when the project is not opted in", async () => {
    store.setProjectConfigured("AII", false);
    const before = counts();
    expect(await prep.prepareAgentRun(request(), deps)).toEqual({ status: "legacy" });
    expect(await prep.prepareAgentRun(request({ issueModels: { implementation: "m" } }), deps)).toEqual({
      status: "configuration-error", code: "issue_models_require_configured_project",
    });
    expect(counts()).toEqual(before);
  });

  it("returns legacy for a project with no configuration", async () => {
    expect(await prep.prepareAgentRun(request({ projectKey: "OTHER" }), deps)).toEqual({ status: "legacy" });
    expect(rows("run_agent_config_snapshots")).toHaveLength(0);
  });
});

describe("ready", () => {
  it("persists the snapshot and mints a hashed grant without reserving", async () => {
    const r = ready(await prep.prepareAgentRun(request(), deps));
    expect(r.reused).toBe(false);
    expect(r.reservations).toEqual([]);
    const refs = store.resolveProjectStageConfig("AII").configReferences!;
    expect(r.snapshot.configRevisions).toEqual({ orchestratorDefault: refs.orchestratorDefault, project: refs.project });
    expect(r.snapshot.profiles.implementation.id).toBe("sub");

    const bootstrap = r.takeBootstrap()!;
    expect(bootstrap.backend).toBe("gha");
    expect(bootstrap.snapshotId).toBe(r.snapshot.snapshotId);
    expect(bootstrap.bindings.find((b) => b.stage === "implementation")).toMatchObject({
      profileId: "sub", profileRevision: 1, authMode: "claude-subscription",
    });
    expect(bootstrap.bindings.find((b) => b.stage === "planning")!.ownerGeneration).toBeUndefined();
    expect(r.takeBootstrap()).toBeUndefined();

    const grant = rows("model_credential_grants")[0]!;
    expect(grant.bearer_hash).toBe(crypto.createHash("sha256").update(bootstrap.bearer).digest("hex"));
    const dump = JSON.stringify([rows("run_agent_config_snapshots"), rows("model_credential_grants"), rows("model_credential_grant_profiles")]);
    expect(dump).not.toContain(bootstrap.bearer);
    expect(dump).not.toContain(API_SENTINEL);
    expect(dump).not.toContain(SESSION_SENTINEL);
  });

  it("keeps secrets and the bearer out of the serialised result", async () => {
    const r = ready(await prep.prepareAgentRun(request(), deps));
    const bearer = r.takeBootstrap()!.bearer;
    const json = JSON.stringify(r);
    expect(json).not.toContain(bearer);
    expect(json).not.toContain(API_SENTINEL);
    expect(json).not.toContain(SESSION_SENTINEL);
  });

  it("does not reserve sessions for API-key-only selections", async () => {
    store.setOrchestratorDefaults({
      version: 1, mode: "configured",
      stages: { planning: stage("api", "claude", "anthropic"), implementation: stage("api", "claude", "anthropic"), review: stage("api", "claude", "anthropic") },
    });
    const r = ready(await prep.prepareAgentRun(request(), deps));
    expect(r.reservations).toEqual([]);
    expect(rows("model_profile_reservations").filter((x) => x.dispatch_id === "d1")).toHaveLength(0);
  });
});

describe("snapshot immutability and idempotence", () => {
  it("reuses rows without a fallbackModels key", async () => {
    const first = ready(await prep.prepareAgentRun(request(), deps));
    expect(JSON.parse(rows("run_agent_config_snapshots")[0]!.resolved_config_json as string)).not.toHaveProperty("fallbackModels");
    expect(first.fallbackModels).toEqual({});
    expect(first).not.toHaveProperty("accountFallbacks");
    expect(ready(await prep.prepareAgentRun(request(), deps)).fallbackModels).toEqual({});
  });

  it("pins an approved issue model through retry and refuses an unapproved new dispatch", async () => {
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { review: { fallbackModel: "backup" } } });
    const issue = issueDispatchFields(parseIssueConfig(["```yaml", "# ai-implement.yml", "models:", "  review: backup", "```"].join("\n")));
    const selected = request({ issueModels: issue.issueModels });
    expect(await prep.prepareAgentRun(selected, deps)).toMatchObject({ status: "configuration-error", code: "runner_incompatible" });
    if (files === "throw") throw new Error("expected workflow fixture");
    files = { ...(files as Record<string, string | null>),
      ".github/workflows/claude-implement.yml": WORKFLOW + "\n# ai-implement-capability: issue-models-v1" };
    const run = ready(await prep.prepareAgentRun(selected, deps));
    expect(run.snapshot.stages.review.model).toBe("backup");
    expect(run.snapshot.sources.review.model).toBe("issue");
    expect(run.snapshot.stages.implementation.model).toBe("m");
    expect(run.fallbackModels.review).toBeUndefined();
    const invoke = vi.fn(async () => ({ stdout: "", exitCode: 0, tokensUsed: 0 }));
    const executor = createStageExecutor({
      workspaceDir: ".", snapshot: run.snapshot, legacy: { invoke },
      createClaude: () => ({ invoke }),
      auth: { invoke: (_profile, runModel) => runModel({ env: {}, strippedKeys: [] }) },
    });
    await executor.invoke({ prompt: "Review", agentStage: "review", model: "caller-default" });
    expect(invoke).toHaveBeenCalledWith(expect.objectContaining({ model: "backup" }), expect.anything());

    const changed = { review: "unapproved" };
    expect(ready(await prep.prepareAgentRun(request({ issueModels: changed }), deps)).snapshot).toEqual(run.snapshot);
    expect(await prep.prepareAgentRun(request({ dispatchId: "d2", issueModels: changed }), deps)).toMatchObject({
      status: "configuration-error", code: "issue_model_unapproved",
    });
  });

  it("freezes fallbacks separately from the snapshot", async () => {
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { review: { fallbackModel: "backup" } } });
    const first = ready(await prep.prepareAgentRun(request(), deps));
    expect(first.fallbackModels).toEqual({ review: "backup" });
    expect(Object.keys(first.snapshot.stages.review)).toHaveLength(5);
    const row = rows("run_agent_config_snapshots")[0]!;
    expect(JSON.parse(row.resolved_config_json as string).fallbackModels).toEqual({ review: "backup" });
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { review: { fallbackModel: "changed" } } });
    expect(ready(await prep.prepareAgentRun(request(), deps)).fallbackModels).toEqual({ review: "backup" });
    expect(ready(await prep.prepareAgentRun(request({ dispatchId: "d2" }), deps)).fallbackModels).toEqual({ review: "changed" });
  });

  it("does not let a settings edit change a prepared snapshot; a new dispatch sees it", async () => {
    const first = ready(await prep.prepareAgentRun(request(), deps));
    const before = JSON.stringify(rows("run_agent_config_snapshots"));
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { review: { model: "changed" } } });
    store.saveAccountProfileRevision({
      profileId: "sub", identity: "Sub", revision: 2, agent: "claude", provider: "anthropic",
      authMode: "claude-subscription", metadata: { credentialRef: "model-account:sub" },
    });
    const again = ready(await prep.prepareAgentRun(request(), deps));
    expect(JSON.stringify(rows("run_agent_config_snapshots"))).toBe(before);
    expect(again.snapshot).toEqual(first.snapshot);
    expect(again.snapshot.stages.review.model).toBe("m");
    expect(again.snapshot.profiles.implementation.revision).toBe(1);

    const replacement = ready(await prep.prepareAgentRun(request({ dispatchId: "d2" }), deps));
    expect(replacement.snapshot.snapshotId).not.toBe(first.snapshot.snapshotId);
    expect(replacement.snapshot.stages.review.model).toBe("changed");
    expect(replacement.snapshot.profiles.implementation.revision).toBe(2);
  });

  it("reuses snapshot and grant without new rows or a new bearer", async () => {
    const first = ready(await prep.prepareAgentRun(request(), deps));
    const before = counts();
    const again = ready(await prep.prepareAgentRun(request(), deps));
    expect(counts()).toEqual(before);
    expect(again.reused).toBe(true);
    expect(again.snapshot.snapshotId).toBe(first.snapshot.snapshotId);
    expect(again.grant.grantId).toBe(first.grant.grantId);
    expect(again.reservations).toEqual(first.reservations);
    expect(again.takeBootstrap()).toBeUndefined();
  });

  it("mints exactly one grant when two preparations of one dispatch overlap", async () => {
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { review: { fallbackModel: "backup" } } });

    const [a, b] = await Promise.all([prep.prepareAgentRun(request(), deps), prep.prepareAgentRun(request(), deps)]);
    const ra = ready(a);
    const rb = ready(b);
    expect(rows("model_credential_grants").filter((x) => x.dispatch_id === "d1")).toHaveLength(1);
    expect(ra.grant.grantId).toBe(rb.grant.grantId);
    expect(ra.fallbackModels).toEqual({ review: "backup" });
    expect(rb.fallbackModels).toEqual(ra.fallbackModels);
    const bootstraps = [ra.takeBootstrap(), rb.takeBootstrap()].filter((x) => x !== undefined);
    expect(bootstraps).toHaveLength(1);
    expect([ra.reused, rb.reused].sort()).toEqual([false, true]);
  });

  it("fails closed when a retry changes backend or project, without reminting or touching reservations", async () => {
    deps = { ...deps, checkRunnerCapability: async () => true };
    const first = ready(await prep.prepareAgentRun(request(), deps));
    const before = counts();
    const reservationsBefore = rows("model_profile_reservations");
    for (const backend of ["local-docker", "fly-machines"] as const) {
      expect(await prep.prepareAgentRun(request({ backend }), deps)).toEqual({ status: "recovery-required", code: "grant_mismatch" });
    }
    expect(counts()).toEqual(before);
    expect(rows("model_profile_reservations")).toEqual(reservationsBefore);
    expect(rows("model_credential_grants")[0]!.revoked_at).toBeNull();
    const again = ready(await prep.prepareAgentRun(request(), deps));
    expect(again.reused).toBe(true);
    expect(again.grant.grantId).toBe(first.grant.grantId);
    expect(again.reservations).toEqual(first.reservations);
    expect(again.takeBootstrap()).toBeUndefined();
  });

  it("fails closed on a backend change in the concurrent-winner path", async () => {
    deps = { ...deps, checkRunnerCapability: async () => true };
    const results = await Promise.all([
      prep.prepareAgentRun(request(), deps),
      prep.prepareAgentRun(request({ backend: "fly-machines" }), deps),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["ready", "recovery-required"]);
    const failed = results.find((r) => r.status !== "ready");
    expect(failed).toEqual({ status: "recovery-required", code: "grant_mismatch" });
    expect(rows("model_credential_grants").filter((x) => x.dispatch_id === "d1")).toHaveLength(1);
  });

  it("reuses a stored snapshot even after the project is opted out", async () => {
    const first = ready(await prep.prepareAgentRun(request(), deps));
    store.setProjectConfigured("AII", false);
    expect(ready(await prep.prepareAgentRun(request(), deps)).snapshot.snapshotId).toBe(first.snapshot.snapshotId);
  });

  it("refuses a stored dispatch under a different project", async () => {
    ready(await prep.prepareAgentRun(request(), deps));
    expect(await prep.prepareAgentRun(request({ projectKey: "OTHER" }), deps)).toEqual({ status: "configuration-error", code: "project_mismatch" });
  });
});

describe("historical reservations", () => {
  it("ignores an existing owner and leaves its session rows untouched", async () => {
    const holder = ownership.reserve({ dispatchId: "holder", profiles: [{ profileId: "sub", authMode: "subscription" }] });
    expect(holder.status).toBe("reserved");
    const before = rows("model_profile_reservations");
    const [a, b] = await Promise.all([
      prep.prepareAgentRun(request(), deps),
      prep.prepareAgentRun(request({ dispatchId: "d2" }), deps),
    ]);
    expect(ready(a).reservations).toEqual([]);
    expect(ready(b).reservations).toEqual([]);
    expect(rows("model_profile_reservations")).toEqual(before);
  });

  it.each(["beginStop", "markRecoveryRequired", "releaseLaunchRejected"] as const)(
    "prepares and reuses a grant independently of a historical %s owner", async op => {
      const holder = ownership.reserve({ dispatchId: "holder", profiles: [{ profileId: "sub", authMode: "subscription" }] });
      if (holder.status !== "reserved") throw new Error("setup");
      ownership[op]({ dispatchId: "holder", profileId: "sub", generation: holder.reservations[0]!.generation });
      const before = rows("model_profile_reservations");
      const first = ready(await prep.prepareAgentRun(request(), deps));
      const again = ready(await prep.prepareAgentRun(request(), deps));
      expect(first.reservations).toEqual([]);
      expect(again.reused).toBe(true);
      expect(again.grant).toEqual(first.grant);
      expect(rows("model_profile_reservations")).toEqual(before);
    },
  );

  it("prepares a multi-profile Claude selection without partial reservations", async () => {
    useStages(["sub2", "claude", "anthropic"], ["sub", "claude", "anthropic"]);
    ownership.reserve({ dispatchId: "holder", profiles: [{ profileId: "sub", authMode: "subscription" }] });
    const before = rows("model_profile_reservations");
    const r = ready(await prep.prepareAgentRun(request(), deps));
    expect(r.reservations).toEqual([]);
    expect(r.grant.bindings.map(b => b.profileId)).toEqual(["sub2", "sub", "sub2"]);
    expect(rows("model_profile_reservations")).toEqual(before);
  });

  it("holds a revoked grant", async () => {
    ready(await prep.prepareAgentRun(request(), deps));
    dedup.getDb().prepare("UPDATE model_credential_grants SET revoked_at = 1").run();
    expect(await prep.prepareAgentRun(request(), deps)).toMatchObject({ status: "recovery-required", code: "grant_revoked" });
  });
});

describe("delivery and runner capability", () => {
  it.each([
    ["stale template", { ".github/workflows/claude-implement.yml": "name: old\n" }, "runner_incompatible"],
    ["missing template", { ".github/workflows/claude-implement.yml": null }, "runner_incompatible"],
    ["comment-trigger.yml present", { ".github/workflows/comment-trigger.yml": "x" }, "retired_workflow_present"],
    ["claude-kg-refresh.yml present", { ".github/workflows/claude-kg-refresh.yml": "x" }, "retired_workflow_present"],
  ])("fails before dispatch: %s", async (_name, patch, code) => {
    files = { ...(files as Record<string, string | null>), ...patch };
    const before = counts();
    expect(await prep.prepareAgentRun(request(), deps)).toEqual({ status: "configuration-error", code });
    expect(counts().reservations).toBe(before.reservations);
    expect(counts().grants).toBe(0);
  });

  it.each([
    { openrouter: true, marker: false },
    { openrouter: true, marker: true },
    { openrouter: false, marker: false },
    { openrouter: false, marker: true },
  ])("checks OpenRouter workflow support: %j", async ({ openrouter, marker }) => {
    store.saveAccountProfileRevision({
      profileId: "router", identity: "Router", revision: 1, agent: "codex", provider: "openrouter",
      authMode: "openrouter-api-key", metadata: { credentialRef: "model-account:router" },
    });
    secrets.set("model-account:router", API_SENTINEL);
    if (openrouter) {
      store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: {
        implementation: { agent: "codex", provider: "openrouter", model: "openai/gpt-oss-120b", accountProfileId: "router" },
      } });
    }
    files = { ...(files as Record<string, string | null>),
      ".github/workflows/claude-implement.yml": WORKFLOW + (marker ? "# ai-implement-capability: openrouter-accounts-v1\n" : ""),
    };
    const before = counts();
    const refused = openrouter && !marker;
    expect(await prep.inspectAgentReadiness(request(), deps)).toMatchObject(refused
      ? { status: "not-ready", code: "runner_incompatible" } : { status: "ready" });
    expect(await prep.prepareAgentRun(request(), deps)).toMatchObject(refused
      ? { status: "configuration-error", code: "runner_incompatible" } : { status: "ready" });
    if (refused) {
      expect(counts().grants).toBe(0);
      expect(counts().reservations).toBe(before.reservations);
    }
  });

  it.each([false, true])("checks OpenRouter workflow support for a fallback without an OpenRouter snapshot profile (marker: %s)", async (marker) => {
    store.saveAccountProfileRevision({
      profileId: "router", identity: "Router", revision: 1, agent: "codex", provider: "openrouter",
      authMode: "openrouter-api-key", metadata: { credentialRef: "model-account:router" },
    });
    secrets.set("model-account:router", API_SENTINEL);
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.implementation!.accounts = [
      { accountProfileId: "api", model: "primary" },
      { accountProfileId: "router", model: "openai/gpt-oss-120b" },
    ];
    store.setOrchestratorDefaults(config);
    files = { ...(files as Record<string, string | null>),
      ".github/workflows/claude-implement.yml": WORKFLOW + (marker ? "# ai-implement-capability: openrouter-accounts-v1\n" : ""),
    };
    const before = counts();
    expect(await prep.inspectAgentReadiness(request(), deps)).toMatchObject(marker
      ? { status: "ready" } : { status: "not-ready", code: "runner_incompatible" });
    expect(await prep.prepareAgentRun(request(), deps)).toMatchObject(marker
      ? { status: "ready" } : { status: "configuration-error", code: "runner_incompatible" });
    const stored = JSON.parse(rows("run_agent_config_snapshots")[0]!.resolved_config_json as string);
    expect(Object.values(stored.profiles).some((p: any) => p.authMode === "openrouter-api-key")).toBe(false);
    expect(stored.accountFallbacks.implementation).toContainEqual(expect.objectContaining({ authMode: "openrouter-api-key" }));
    if (!marker) {
      expect(counts().grants).toBe(0);
      expect(counts().reservations).toBe(before.reservations);
    }
  });

  it("requires the launch-context marker as well as the stage-agent marker on GitHub Actions", async () => {
    files = { ...(files as Record<string, string | null>), ".github/workflows/claude-implement.yml": "# ai-implement-capability: stage-agent-config-v1\n" };
    expect(await prep.prepareAgentRun(request(), deps)).toEqual({ status: "configuration-error", code: "runner_incompatible" });
    expect(counts().grants).toBe(0);
  });

  it("fails closed when the default branch is unreadable or a path is unreported", async () => {
    files = "throw";
    expect(await prep.prepareAgentRun(request(), deps)).toEqual({ status: "configuration-error", code: "delivery_unreadable" });
    files = { ".github/workflows/claude-implement.yml": WORKFLOW };
    expect(await prep.prepareAgentRun(request({ dispatchId: "d2" }), deps)).toEqual({ status: "configuration-error", code: "delivery_unreadable" });
  });

  it("rejects Bedrock off GitHub Actions and non-GHA backends without a capability check", async () => {
    store.saveAccountProfileRevision({
      profileId: "bed", identity: "Bed", revision: 1, agent: "claude", provider: "bedrock",
      authMode: "bedrock", metadata: { credentialRef: "model-account:bed" },
    });
    store.setOrchestratorDefaults({
      version: 1, mode: "configured",
      stages: { planning: stage("api", "claude", "anthropic"), implementation: { ...stage("bed", "claude", "anthropic"), provider: "bedrock" as never }, review: stage("api", "claude", "anthropic") },
    });
    expect(await prep.prepareAgentRun(request({ backend: "fly-machines" }), deps)).toEqual({ status: "configuration-error", code: "unsupported_combination" });
    store.setOrchestratorDefaults({
      version: 1, mode: "configured",
      stages: { planning: stage("api", "claude", "anthropic"), implementation: stage("api", "claude", "anthropic"), review: stage("api", "claude", "anthropic") },
    });
    expect(await prep.prepareAgentRun(request({ dispatchId: "d3", backend: "local-docker" }), deps)).toEqual({ status: "configuration-error", code: "runner_incompatible" });
    deps = { ...deps, checkRunnerCapability: async () => true };
    expect(ready(await prep.prepareAgentRun(request({ dispatchId: "d4", backend: "local-docker" }), deps)).snapshot.snapshotId).toBeTruthy();
  });

  it("maps the backend onto the grant", async () => {
    deps = { ...deps, checkRunnerCapability: async () => true };
    const r = ready(await prep.prepareAgentRun(request({ backend: "fly-machines" }), deps));
    expect(r.grant.backend).toBe("fly");
  });
});

describe("credential readiness", () => {
  it("returns authentication-required for a missing API key before reserving", async () => {
    secrets.clear();
    const before = counts();
    expect(await prep.prepareAgentRun(request(), deps)).toMatchObject({ status: "authentication-required", code: "credential_unavailable", profileId: "api" });
    expect(counts().reservations).toBe(before.reservations);
  });

  it("returns authentication-required for a missing Claude token without a lease", async () => {
    store.saveAccountProfileRevision({
      profileId: "fresh", identity: "Fresh", revision: 1, agent: "claude", provider: "anthropic",
      authMode: "claude-subscription",
    });
    store.setOrchestratorDefaults({
      version: 1, mode: "configured",
      stages: { planning: stage("api", "claude", "anthropic"), implementation: stage("fresh", "claude", "anthropic"), review: stage("api", "claude", "anthropic") },
    });
    const r = await prep.prepareAgentRun(request(), deps);
    expect(r).toMatchObject({ status: "authentication-required", code: "session_unavailable", profileId: "fresh" });
    expect(rows("model_credential_grants")).toHaveLength(0);
    const live = rows("model_profile_reservations").filter((x) => x.profile_id === "fresh" && x.released_at === null);
    expect(live).toHaveLength(0);
    // Another dispatch can now reserve the profile: the lease was not left behind.
    expect(ownership.reserve({ dispatchId: "other", profiles: [{ profileId: "fresh", authMode: "subscription" }] }).status).toBe("reserved");
  });

  it("proves the protected Claude token without reading historical session state", async () => {
    const status = testDatabase.modules.credentials.getCredentialStatus(
      { profileId: "sub", revision: 1, provider: "anthropic", authMode: "claude-subscription" },
      deps.credentials,
    );
    expect(status.usable).toBe(true);
    // Historical session state is unused, even when it exists.
    let reads = 0;
    const counting = { ...sessions, read: (p: string, g: number) => { reads++; return sessions.read(p, g); } } as SessionModule.ModelSessionStore;
    ready(await prep.prepareAgentRun(request(), { ...deps, credentials: { ...deps.credentials, sessionStore: counting } }));
    expect(reads).toBe(0);
  });

  it("reads the Claude token from the protected store", async () => {
    ready(await prep.prepareAgentRun(request(), deps));
    expect(secretReads).toContain("model-account:sub");
  });

  it("fails resolution for a new dispatch once a selected profile is retired", async () => {
    store.retireAccountProfile("api");
    expect(await prep.prepareAgentRun(request({ dispatchId: "dy" }), deps)).toEqual({ status: "configuration-error", code: "resolution_failed" });
    expect(rows("run_agent_config_snapshots")).toHaveLength(0);
  });
});

describe("cleanup", () => {
  it("releases a certain launch rejection, revokes the grant, and is idempotent", async () => {
    const r = ready(await prep.prepareAgentRun(request(), deps));
    const out = prep.releaseRejectedLaunch("d1", r.reservations, deps);
    expect(out.complete).toBe(true);
    expect(rows("model_credential_grants")[0]!.revoked_at).not.toBeNull();
    expect(prep.releaseRejectedLaunch("d1", r.reservations, deps).complete).toBe(true);
    expect(ownership.reserve({ dispatchId: "next", profiles: [{ profileId: "sub", authMode: "subscription" }] }).status).toBe("reserved");
  });
  it("finishes a terminated run without owners and leaves historical session ownership alone", async () => {
    const before = rows("model_profile_reservations");
    const r = ready(await prep.prepareAgentRun(request(), deps));
    expect((await prep.releaseTerminated("d1", r.reservations, deps)).complete).toBe(true);
    expect(rows("model_credential_grants")[0]!.revoked_at).not.toBeNull();
    expect(rows("model_profile_reservations")).toEqual(before);
  });

});

describe("cleanup ownership completeness", () => {
  for (const name of ["releaseRejectedLaunch", "releaseTerminated"] as const) {
    it(`${name}: an API-only dispatch completes with no owners and repeats idempotently`, async () => {
      useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
      const before = rows("model_profile_reservations");
      const r = ready(await prep.prepareAgentRun(request(), deps));
      expect(r.reservations).toEqual([]);
      expect((await prep[name]("d1", [], deps)).complete).toBe(true);
      expect(rows("model_credential_grants")[0]!.revoked_at).not.toBeNull();
      expect((await prep[name]("d1", [], deps)).complete).toBe(true);
      expect(rows("model_profile_reservations")).toEqual(before);
    });

    it(`${name}: rejects unexpected, duplicate and wrong-dispatch owners without touching historical state`, async () => {
      const r = ready(await prep.prepareAgentRun(request(), deps));
      const historical = ownership.reserve({ dispatchId: "holder", profiles: [{ profileId: "sub", authMode: "subscription" }] });
      if (historical.status !== "reserved") throw new Error("setup");
      const owner = historical.reservations[0]!;
      const before = rows("model_profile_reservations");
      for (const supplied of [[owner], [owner, owner], [{ ...owner, generation: owner.generation + 1 }]]) {
        expect((await prep[name]("d1", supplied, deps)).complete).toBe(false);
        expect(rows("model_credential_grants")[0]!.revoked_at).toBeNull();
        expect(rows("model_profile_reservations")).toEqual(before);
      }
      expect((await prep[name]("other", [], deps)).complete).toBe(false);
      expect(rows("model_credential_grants")[0]!.revoked_at).toBeNull();
      expect((await prep[name]("d1", r.reservations, deps)).complete).toBe(true);
      expect(rows("model_credential_grants")[0]!.revoked_at).not.toBeNull();
      expect((await prep[name]("d1", r.reservations, deps)).complete).toBe(true);
      expect(rows("model_profile_reservations")).toEqual(before);
    });
  }
});

describe("inspectAgentReadiness", () => {
  it("reports a locked database as resolution_unavailable and recovers without a configuration edit", async () => {
    const db = dedup.getDb();
    db.pragma("journal_mode = DELETE");
    db.pragma("busy_timeout = 1");
    const { default: Database } = await import("better-sqlite3");
    const other = new Database(testDatabase.path);
    other.exec("BEGIN EXCLUSIVE");
    try {
      expect(await prep.inspectAgentReadiness(request(), deps)).toEqual({ status: "not-ready", code: "resolution_unavailable" });
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    expect(await prep.inspectAgentReadiness(request(), deps)).toMatchObject({ status: "ready" });
  });

  it("is read-only and reports configured credential references", async () => {
    const before = counts();
    const r = await prep.inspectAgentReadiness(request(), deps);
    expect(r).toMatchObject({ status: "ready" });
    if (r.status === "ready") {
      expect(r.profiles.find((p) => p.stage === "implementation")!.credential).toBe("reference-configured");
      expect(r.profiles.find((p) => p.stage === "planning")!.credential).toBe("reference-configured");
    }
    expect(counts()).toEqual(before);
    expect(secretReads).toEqual([]);
  });

  it("reports ready for every stage on a Codex subscription on a public repository", async () => {
    store.setOrchestratorDefaults({
      version: 1, mode: "configured",
      stages: { planning: stage("cdx", "codex", "openai"), implementation: stage("cdx", "codex", "openai"), review: stage("cdx", "codex", "openai") },
    });
    const before = counts();
    expect(await prep.inspectAgentReadiness(request({ workflowRepository: "BuildDownAI/AI-Implement" }), deps)).toMatchObject({ status: "ready" });
    expect(counts()).toEqual(before);
    expect(secretReads).toEqual([]);
  });

  it("reports legacy, and fails closed on unknown readiness", async () => {
    expect(await prep.inspectAgentReadiness(request({ projectKey: "OTHER" }), deps)).toEqual({ status: "legacy" });
    files = "throw";
    expect(await prep.inspectAgentReadiness(request(), deps)).toEqual({ status: "not-ready", code: "delivery_unreadable" });
    files = { ".github/workflows/claude-implement.yml": WORKFLOW, ".github/workflows/comment-trigger.yml": "x", ".github/workflows/claude-kg-refresh.yml": null };
    expect(await prep.inspectAgentReadiness(request(), deps)).toEqual({ status: "not-ready", code: "retired_workflow_present" });
    expect(counts().snapshots).toBe(0);
    expect(counts().grants).toBe(0);
  });

  it("reports an unconfigured API credential reference as not ready", async () => {
    store.saveAccountProfileRevision({
      profileId: "api", identity: "Api", revision: 2, agent: "claude", provider: "anthropic",
      authMode: "anthropic-api-key",
    });
    store.setOrchestratorDefaults({
      version: 1, mode: "configured",
      stages: { planning: stage("api", "claude", "anthropic"), implementation: stage("sub", "claude", "anthropic"), review: stage("api", "claude", "anthropic") },
    });
    expect(await prep.inspectAgentReadiness(request(), deps)).toEqual({ status: "not-ready", code: "credential_unavailable" });
  });

  it("rejects malformed requests", async () => {
    expect(await prep.inspectAgentReadiness(request({ dispatchId: "bad id!" }), deps)).toEqual({ status: "not-ready", code: "invalid_request" });
    expect(await prep.prepareAgentRun(request({ backend: "nope" as never }), deps)).toEqual({ status: "configuration-error", code: "invalid_request" });
  });
});

describe("codex-subscription is not reserved", () => {
  const CODEX = ["cdx", "codex", "openai"] as ["cdx", "codex", "openai"];
  const API = ["api", "claude", "anthropic"] as ["api", "claude", "anthropic"];

  it("prepares without a reservation or ownerGeneration, and proves the credential", async () => {
    useStages(API, CODEX);
    const before = counts().reservations;
    const r = ready(await prep.prepareAgentRun(request(), deps));
    expect(r.reservations).toEqual([]);
    expect(counts().reservations).toBe(before);
    const b = r.takeBootstrap()!.bindings.find((x) => x.stage === "implementation")!;
    expect(b).toMatchObject({ profileId: "cdx", authMode: "codex-subscription" });
    expect(b.ownerGeneration).toBeUndefined();
    expect(rows("model_credential_grant_profiles").find((x) => x.profile_id === "cdx")!.owner_generation).toBeNull();
  });

  it("lets two dispatches share one codex profile concurrently", async () => {
    useStages(API, CODEX);
    ready(await prep.prepareAgentRun(request({ dispatchId: "d1" }), deps));
    ready(await prep.prepareAgentRun(request({ dispatchId: "d2" }), deps));
  });

  it("reserves neither profile in a mixed snapshot", async () => {
    useStages(CODEX, ["sub", "claude", "anthropic"]);
    const r = ready(await prep.prepareAgentRun(request(), deps));
    expect(r.reservations).toEqual([]);
    const bindings = r.takeBootstrap()!.bindings;
    expect(bindings.find((x) => x.stage === "planning")!.ownerGeneration).toBeUndefined();
    expect(bindings.find((x) => x.stage === "implementation")!.ownerGeneration).toBeUndefined();
  });

  it("retries an existing codex grant without grant_mismatch", async () => {
    useStages(API, CODEX);
    ready(await prep.prepareAgentRun(request(), deps));
    expect(ready(await prep.prepareAgentRun(request(), deps)).reused).toBe(true);
  });

  it("fails a codex credential proof as session_unavailable before reserving anything", async () => {
    useStages(API, CODEX);
    dedup.getDb().prepare("DELETE FROM model_session_generations WHERE profile_id = 'cdx'").run();
    const before = counts().reservations;
    expect(await prep.prepareAgentRun(request(), deps)).toEqual({
      status: "authentication-required", code: "session_unavailable", stage: "implementation", profileId: "cdx",
    });
    expect(events).not.toContain("reserve");
    expect(counts().reservations).toBe(before);
    expect(rows("model_credential_grants")).toHaveLength(0);
    expect(rows("model_profile_reservations").filter((x) => x.dispatch_id === "d1")).toHaveLength(0);
  });

  it("reserves nothing in a mixed snapshot when the codex proof fails", async () => {
    useStages(CODEX, ["sub", "claude", "anthropic"]);
    dedup.getDb().prepare("DELETE FROM model_session_generations WHERE profile_id = 'cdx'").run();
    const before = counts().reservations;
    const r = await prep.prepareAgentRun(request(), deps);
    expect(r).toMatchObject({ status: "authentication-required", code: "session_unavailable", profileId: "cdx" });
    expect(events).not.toContain("reserve");
    expect(counts().reservations).toBe(before);
  });

  it("reports configured references for both subscriptions", async () => {
    useStages(CODEX, ["sub", "claude", "anthropic"]);
    const r = await prep.inspectAgentReadiness(request(), deps);
    if (r.status !== "ready") throw new Error(JSON.stringify(r));
    expect(r.profiles.find((p) => p.stage === "planning")!.credential).toBe("reference-configured");
    expect(r.profiles.find((p) => p.stage === "implementation")!.credential).toBe("reference-configured");
  });
});

describe("auth mode state table", () => {
  const cases = [
    { name: "claude-subscription", profile: ["sub", "claude", "anthropic"], reserved: false },
    { name: "codex-subscription", profile: ["cdx", "codex", "openai"], reserved: false },
    { name: "API key", profile: ["api", "claude", "anthropic"], reserved: false },
    { name: "bedrock", profile: ["brk", "claude", "bedrock"], reserved: false },
  ] as const;

  it.each(cases)("$name", async (c) => {
    useStages(["api", "claude", "anthropic"], c.profile as never);
    events.length = 0;
    const r = ready(await prep.prepareAgentRun(request({ dispatchId: "d9" }), deps));
    // Proof timing: the profile's credential is proven after reserve for Claude plans, before it otherwise.
    const proof = events.indexOf(`proof:${c.profile[0]}`);
    const reserveAt = events.indexOf("reserve");
    expect(proof).toBeGreaterThanOrEqual(0);
    expect(reserveAt).toBeGreaterThanOrEqual(0);
    if (c.reserved) expect(proof).toBeGreaterThan(reserveAt);
    else expect(proof).toBeLessThan(reserveAt);
    expect(r.reservations.length).toBe(c.reserved ? 1 : 0);
    const b = r.takeBootstrap()!.bindings.find((x) => x.stage === "implementation")!;
    expect(b.ownerGeneration !== undefined).toBe(c.reserved);
  });
});

describe("ordered account preparation", () => {
  function configure() {
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.planning = stage("sub", "claude", "anthropic");
    config.stages!.review = stage("sub", "claude", "anthropic");
    config.stages!.implementation = { invocationTimeoutMs: 60_000, accounts: [{ accountProfileId: "brk", model: "m" }, { accountProfileId: "api", model: "m" }] };
    store.setOrchestratorDefaults(config);
  }
  it.each([false, true])("fits frozen fallbacks into sixteen bindings (overflow=%s)", async overflow => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const accounts = ["api", ...Array.from({ length: 9 }, (_, i) => `fallback-${i}`)];
    for (const profileId of accounts.slice(1)) {
      store.saveAccountProfileRevision({
        profileId, identity: profileId, revision: 1, agent: "claude", provider: "anthropic",
        authMode: "anthropic-api-key", metadata: { credentialRef: `model-account:${profileId}` },
      });
      secrets.set(`model-account:${profileId}`, API_SENTINEL);
    }
    // Planning's default accounts are no longer frozen (its only entry is the other A/B
    // row), so implementation and review carry the bindings up to the sixteen-entry cap.
    const perStage = overflow
      ? { planning: 1, implementation: 10, review: 9 }
      : { planning: 1, implementation: 8, review: 7 };
    const config = store.getOrchestratorDefaults()!.config;
    for (const stage of ["planning", "implementation", "review"] as const) {
      config.stages![stage] = {
        invocationTimeoutMs: 60_000,
        accounts: accounts.slice(0, perStage[stage]).map(accountProfileId => ({ accountProfileId, model: "m" })),
      };
    }
    store.setOrchestratorDefaults(config);
    const first = ready(await prep.prepareAgentRun(request(), deps));
    expect(first.grant.bindings).toHaveLength(16);
    expect(first.takeBootstrap()!.bindings).toEqual(first.grant.bindings);
    expect(first.grant.bindings.filter(b => b.stage === "planning").map(b => b.profileId)).toEqual(["api"]);
    expect(first.accountFallbacks?.planning).toBeUndefined();
    for (const [stage, kept] of [["implementation", 8], ["review", 7]] as const) {
      expect(first.grant.bindings.filter(b => b.stage === stage).map(b => b.profileId)).toEqual(accounts.slice(0, kept));
      expect(first.accountFallbacks?.[stage]?.map(b => b.accountProfileId)).toEqual(accounts.slice(1, kept));
    }
    const bindings = rows("model_credential_grant_profiles");
    expect(bindings).toHaveLength(16);
    expect(JSON.parse(rows("run_agent_config_snapshots")[0]!.resolved_config_json as string).accountFallbacks).toEqual(first.accountFallbacks);
    const drops = log.mock.calls.map(call => call[0] as string).filter(line => line.startsWith("Stage account fallback dropped "));
    expect(drops).toEqual(overflow ? [
      ["implementation", "fallback-8"], ["review", "fallback-7"],
      ["implementation", "fallback-7"], ["review", "fallback-6"],
    ].map(([stage, profileId]) => `Stage account fallback dropped ${JSON.stringify({ stage, profileId })}`) : []);
    config.stages!.planning!.accounts = [{ accountProfileId: "api", model: "changed" }];
    store.setOrchestratorDefaults(config);
    store.retireAccountProfile("fallback-0");
    const logCount = log.mock.calls.length;
    const again = ready(await prep.prepareAgentRun(request(), deps));
    expect(log).toHaveBeenCalledTimes(logCount);
    expect(again.grant.bindings).toEqual(first.grant.bindings);
    expect(again.accountFallbacks).toEqual(first.accountFallbacks);
    expect(rows("model_credential_grant_profiles")).toEqual(bindings);
    expect(bindings.map(b => `${b.stage}:${b.profile_id}`).sort()).toEqual(first.grant.bindings.map(b => `${b.stage}:${b.profileId}`).sort());
    log.mockRestore();
  });
  it.each([false, true])("drops an API fallback with missing credentials (reference=%s)", async reference => {
    store.saveAccountProfileRevision({ profileId: "missing", identity: "Missing", revision: 1,
      agent: "codex", provider: "openai", authMode: "openai-api-key",
      metadata: reference ? { credentialRef: "model-account:missing" } : {} });
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.implementation!.accounts = [
      { accountProfileId: "api", model: "primary" },
      { accountProfileId: "missing", model: "backup" },
      { accountProfileId: "brk", model: "valid" },
    ];
    store.setOrchestratorDefaults(config);
    const first = ready(await prep.prepareAgentRun(request(), deps));
    expect(first.accountFallbacks?.implementation?.map(p => p.accountProfileId)).toEqual(["brk"]);
    expect(first.grant.bindings.some(p => p.profileId === "missing")).toBe(false);
    const persisted = JSON.parse(rows("run_agent_config_snapshots")[0]!.resolved_config_json as string);
    expect(persisted.droppedAccountFallbacks).toEqual([
      { stage: "implementation", profileId: "missing", reason: expect.any(String) },
    ]);
    expect(JSON.stringify(persisted)).not.toContain("model-account:missing");
    secrets.set("model-account:missing", API_SENTINEL);
    expect(ready(await prep.prepareAgentRun(request(), deps)).grant.bindings).toEqual(first.grant.bindings);
  });
  it("checks unreserved fallback credentials and reuses the frozen list", async () => {
    configure();
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.implementation!.accounts = [
      { accountProfileId: "api", model: "primary" },
      { accountProfileId: "brk", model: "backup-b" },
      { accountProfileId: "sub2", model: "backup-c" },
    ];
    store.setOrchestratorDefaults(config);
    events.length = 0;
    const first = ready(await prep.prepareAgentRun(request(), deps));
    const expected = { implementation: [
      { accountProfileId: "brk", profileRevision: 1, agent: "claude", provider: "bedrock", authMode: "bedrock", model: "backup-b" },
      { accountProfileId: "sub2", profileRevision: 1, agent: "claude", provider: "anthropic", authMode: "claude-subscription", model: "backup-c" },
    ] };
    expect(first.accountFallbacks).toEqual(expected);
    expect(events).toContain("proof:sub2");
    expect(events).toContain("proof:brk");
    expect(first.grant.bindings.filter(b => b.stage === "implementation").map(b => b.profileId)).toEqual(["api", "brk", "sub2"]);
    const bindings = rows("model_credential_grant_profiles");
    store.retireAccountProfile("sub2");
    const again = ready(await prep.prepareAgentRun(request(), deps));
    expect(again.accountFallbacks).toEqual(expected);
    expect(again.grant.bindings).toEqual(first.grant.bindings);
    expect(rows("model_credential_grant_profiles")).toEqual(bindings);
    expect(JSON.stringify(expected)).not.toContain("credentialRef");
  });
  it.each(["fly-machines", "github-actions"] as const)("omits a model fallback made redundant by account selection on %s", async backend => {
    configure();
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.implementation!.accounts = [{ accountProfileId: "brk", model: "primary" }, { accountProfileId: "api", model: "backup" }];
    config.stages!.implementation!.fallbackModel = "backup";
    store.setOrchestratorDefaults(config);
    deps.checkRunnerCapability = async () => true;
    const first = ready(await prep.prepareAgentRun(request({ backend }), deps));
    expect(first.snapshot.stages.implementation.model).toBe(backend === "fly-machines" ? "backup" : "primary");
    expect(first.fallbackModels).toEqual(backend === "fly-machines" ? {} : { implementation: "backup" });
    const persisted = JSON.parse(rows("run_agent_config_snapshots")[0]!.resolved_config_json as string);
    expect(persisted.fallbackModels ?? {}).toEqual(first.fallbackModels);
    expect(ready(await prep.prepareAgentRun(request({ backend }), deps)).fallbackModels).toEqual(first.fallbackModels);
  });
  it.each(["fly-machines", "github-actions"] as const)("freezes choices on %s and reuses them after retirement", async backend => {
    configure();
    deps.checkRunnerCapability = async () => true;
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const first = ready(await prep.prepareAgentRun(request({ backend }), deps));
    expect(first.snapshot.stages.implementation.accountProfileId).toBe(backend === "fly-machines" ? "api" : "brk");
    expect(first.selection.implementation).toEqual(backend === "fly-machines" ? { chosen: 1, skipped: [{ index: 0, accountProfileId: "brk", reason: "unsupported_combination" }] } : { chosen: 0, skipped: [] });
    if (backend === "github-actions") expect(first.accountFallbacks?.implementation).toEqual([{ accountProfileId: "api", profileRevision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key", model: "m" }]);
    expect(log).toHaveBeenCalledTimes(backend === "fly-machines" ? 1 : 0);
    if (backend === "fly-machines") {
      const line = log.mock.calls[0][0] as string;
      expect(line).toContain('"stage":"implementation"');
      expect(line).toContain('"chosen":1');
      expect(line).toContain('"accountProfileId":"api"');
      expect(line).toContain('"index":0,"accountProfileId":"brk","reason":"unsupported_combination"');
      expect(line).not.toContain("\n");
      expect(line).not.toContain(API_SENTINEL);
      expect(line).not.toContain(SESSION_SENTINEL);
    }
    store.retireAccountProfile(backend === "fly-machines" ? "brk" : "api");
    const again = ready(await prep.prepareAgentRun(request({ backend }), deps));
    expect(again.snapshot).toEqual(first.snapshot);
    expect(again.selection).toEqual(first.selection);
    expect(again.accountFallbacks).toEqual(first.accountFallbacks);
    log.mockRestore();
  });
  it.each([true, false])("freezes fallback inheritance for account override=%s", async accountOverride => {
    configure();
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { implementation: accountOverride ? { accountProfileId: "brk" } : { model: "project-model" } } });
    const result = ready(await prep.prepareAgentRun(request(), deps));
    expect(result.accountFallbacks?.implementation?.map(entry => entry.accountProfileId)).toEqual(["api"]);
    expect(result.snapshot.stages.implementation.model).toBe(accountOverride ? "m" : "project-model");
    const persisted = JSON.parse(rows("run_agent_config_snapshots")[0]!.resolved_config_json as string);
    expect(persisted.accountFallbacks).toEqual(result.accountFallbacks);
    store.retireAccountProfile("api");
    expect(ready(await prep.prepareAgentRun(request(), deps)).accountFallbacks).toEqual(result.accountFallbacks);
  });
  it("returns the concurrent insert winner's metadata rather than its candidate", async () => {
    configure();
    const db = dedup.getDb();
    const originalPrepare = db.prepare.bind(db);
    const winnerSelection = { implementation: { chosen: 1, skipped: [{ index: 0, accountProfileId: "retired", reason: "resolution_failed" }] } };
    const winnerFallbacks = { implementation: [{ accountProfileId: "sub2", profileRevision: 1, agent: "claude", provider: "anthropic", authMode: "claude-subscription", model: "winner-model" }] };
    let inserted = false;
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      const statement = originalPrepare(sql);
      if (sql.includes("INSERT OR IGNORE INTO run_agent_config_snapshots")) {
        const run = statement.run.bind(statement);
        statement.run = ((...args: unknown[]) => {
          if (!inserted) {
            inserted = true;
            const winner = [...args];
            const payload = JSON.parse(winner[3] as string);
            payload.abTest = { stage: "implementation", row: "first", issueId: "winner", reason: "no-second-row" };
            payload.selection = winnerSelection;
            payload.accountFallbacks = winnerFallbacks;
            winner[3] = JSON.stringify(payload);
            run(...winner as never[]);
          }
          return run(...args as never[]);
        }) as typeof statement.run;
      }
      return statement;
    }) as typeof db.prepare);
    try {
      const result = ready(await prep.prepareAgentRun(request(), deps));
      const stored = JSON.parse(rows("run_agent_config_snapshots")[0].resolved_config_json as string);
      expect(prep.loadStoredAbTests("d1")).toEqual([{ stage: "implementation", row: "first", issueId: "winner", reason: "no-second-row", projectKey: "AII", chosen: 1 }]);
      expect(stored.selection).toEqual(winnerSelection);
      expect(stored.accountFallbacks).toEqual(winnerFallbacks);
      expect(result.selection).toEqual(stored.selection);
      expect(result.accountFallbacks).toEqual(stored.accountFallbacks);
    } finally { spy.mockRestore(); }
  });

  it("does not skip a chosen account with an unreadable credential", async () => {
    configure();
    // The stored value cannot be decoded as a Bedrock credential.
    secrets.set("model-account:brk", "unreadable-bedrock-record");
    expect(await prep.prepareAgentRun(request(), deps)).toMatchObject({ status: "authentication-required", profileId: "brk" });
    expect(prep.loadStoredSnapshot("d1")!.stages.implementation.accountProfileId).toBe("brk");
    expect(secretReads).toContain("model-account:brk");
    expect(secretReads).toContain("model-account:api");
    expect(events).toContain("proof:api");
  });
  it("does not skip a chosen account with a missing credential", async () => {
    configure();
    secrets.delete("model-account:brk");
    expect(await prep.prepareAgentRun(request(), deps)).toMatchObject({ status: "authentication-required", profileId: "brk" });
    expect(prep.loadStoredSnapshot("d1")!.stages.implementation.accountProfileId).toBe("brk");
    expect(secretReads).toContain("model-account:api");
  });
});


it("A/B test toggle leaves resolved selections and stored model records unchanged", async () => {
  // API accounts allow two independent dispatches without session ownership conflicts.
  useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
  const prepare = async (abTest: boolean) => {
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { implementation: { abTest } } });
    const dispatchId = `ab-test-${abTest}`;
    const result = ready(await prep.prepareAgentRun(request({ dispatchId }), deps));
    const row = dedup.getDb().prepare("SELECT resolved_config_json FROM run_agent_config_snapshots WHERE dispatch_id = ?")
      .get(dispatchId) as { resolved_config_json: string };
    return { selections: result.snapshot.stages, selection: result.selection, stored: JSON.parse(row.resolved_config_json) };
  };
  expect(await prepare(true)).toEqual(await prepare(false));
});


describe("explicit A/B rows", () => {
  function configure(accounts = [{ accountProfileId: "api", model: "first" }, { accountProfileId: "brk", model: "second" }, { accountProfileId: "sub", model: "third" }]) {
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.implementation = { invocationTimeoutMs: 60_000, accounts };
    store.setOrchestratorDefaults(config);
    optIn();
  }
  function payload(dispatchId: string) {
    return JSON.parse((dedup.getDb().prepare("SELECT resolved_config_json FROM run_agent_config_snapshots WHERE dispatch_id = ?") .get(dispatchId) as { resolved_config_json: string }).resolved_config_json);
  }
  it("uses ordinary resolution when entry 2 fails even if entry 3 is usable", async () => {
    configure();
    deps.checkRunnerCapability = async () => true;
    const result = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "implementation", row: "second", issueId: "issue" }],
    }), deps));
    expect(result.snapshot.stages.implementation).toMatchObject({ accountProfileId: "api", model: "first" });
    expect(prep.loadStoredAbTests("d1")).toEqual([{
      stage: "implementation", row: "second", issueId: "issue", projectKey: "AII", reason: "no-second-row", chosen: 0,
    }]);
  });

  it("selects the second entry and freezes entry 1 before the later fallbacks", async () => {
    configure();
    const baseline = ready(await prep.prepareAgentRun(request({ dispatchId: "base" }), deps));
    const result = ready(await prep.prepareAgentRun(request({ abTests: [{ stage: "implementation", row: "second", issueId: "issue" }] }), deps));
    expect(result.snapshot.stages.implementation).toMatchObject({ accountProfileId: "brk", provider: "bedrock", model: "second" });
    expect(result.snapshot.sources.implementation).toMatchObject({ accountProfileId: "orchestrator-default", agent: "orchestrator-default", provider: "orchestrator-default" });
    expect(result.selection.implementation).toEqual({ chosen: 1, skipped: [] });
    // One order: own account (entry 2), then the other A/B row (entry 1), then the rest.
    expect(result.accountFallbacks!.implementation!.map(x => x.accountProfileId)).toEqual(["api", "sub"]);
    for (const stage of ["planning", "review"] as const) expect(result.snapshot.stages[stage]).toEqual(baseline.snapshot.stages[stage]);
    expect(payload("d1").abTests[0]).toEqual({ stage: "implementation", row: "second", issueId: "issue" });
    const frozen = payload("d1");
    ready(await prep.prepareAgentRun(request({ abTests: [{ stage: "implementation", row: "first", issueId: "other" }] }), deps));
    expect(payload("d1")).toEqual(frozen);
    expect(prep.loadStoredAbTests("d1")).toEqual([{ stage: "implementation", row: "second", issueId: "issue", projectKey: "AII", reason: undefined, chosen: 1 }]);
    expect(prep.loadStoredAbTests("base")).toEqual([]);
    const legacy = payload("d1");
    delete legacy.selection;
    dedup.getDb().prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      SELECT 'legacy', 'legacy', project_key, ?, source_map_json, config_revision_ids_json, created_at
      FROM run_agent_config_snapshots WHERE dispatch_id = 'd1'`).run(JSON.stringify(legacy));
    expect(prep.loadStoredAbTests("legacy")[0]!.chosen).toBe(0);
  });
  it("first differs only by metadata", async () => {
    configure();
    ready(await prep.prepareAgentRun(request({ dispatchId: "base" }), deps));
    ready(await prep.prepareAgentRun(request({ abTests: [{ stage: "implementation", row: "first", issueId: "issue" }] }), deps));
    const { abTests, ...rest } = payload("d1");
    expect(rest).toEqual(payload("base"));
    expect(abTests[0].row).toBe("first");

  });

  it("uses the project fallback account for the second A/B row", async () => {
    store.saveAccountProfileRevision({ profileId: "fallback", identity: "Fallback", revision: 1,
      agent: "claude", provider: "anthropic", authMode: "anthropic-api-key", metadata: { credentialRef: "model-account:fallback" } });
    secrets.set("model-account:fallback", API_SENTINEL);
    configure();
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { implementation: {
      fallbackAccountProfileId: "fallback", fallbackModel: "project-fallback",
    } } });
    const result = ready(await prep.prepareAgentRun(request({ abTests: [{ stage: "implementation", row: "second", issueId: "issue" }] }), deps));
    expect(result.snapshot.stages.implementation).toMatchObject({
      accountProfileId: "fallback", provider: "anthropic", model: "project-fallback",
    });
    expect(result.selection.implementation).toEqual({ chosen: 1, skipped: [] });
    expect(prep.loadStoredAbTests("d1")).toEqual([{ stage: "implementation", row: "second", issueId: "issue", projectKey: "AII", reason: undefined, chosen: 1 }]);
  });

  it("puts the project fallback account first among the first row's stored fallbacks", async () => {
    store.saveAccountProfileRevision({ profileId: "fallback", identity: "Fallback", revision: 1,
      agent: "claude", provider: "anthropic", authMode: "anthropic-api-key", metadata: { credentialRef: "model-account:fallback" } });
    secrets.set("model-account:fallback", API_SENTINEL);
    configure();
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { implementation: {
      fallbackAccountProfileId: "fallback", fallbackModel: "project-fallback",
    } } });
    const result = ready(await prep.prepareAgentRun(request({ abTests: [{ stage: "implementation", row: "first", issueId: "issue" }] }), deps));
    expect(result.accountFallbacks!.implementation!.map(entry => [entry.accountProfileId, entry.model])).toEqual([
      ["fallback", "project-fallback"], ["brk", "second"], ["sub", "third"],
    ]);
  });

  it("prepares row 1 and row 2 on one account with two models, one binding each", async () => {
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.implementation = {
      invocationTimeoutMs: 60_000,
      accounts: [{ accountProfileId: "api", model: "first" }, { accountProfileId: "sub", model: "third" }],
    };
    store.setOrchestratorDefaults(config);
    optIn();
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { implementation: {
      fallbackAccountProfileId: "api", fallbackModel: "second",
    } } });

    const row1 = ready(await prep.prepareAgentRun(request({
      dispatchId: "shared-row-1", abTests: [{ stage: "implementation", row: "first", issueId: "issue" }],
    }), deps));
    expect(row1.snapshot.stages.implementation).toMatchObject({ accountProfileId: "api", model: "first" });
    expect(row1.accountFallbacks?.implementation?.map(entry => entry.accountProfileId)).toEqual(["sub"]);
    expect(row1.takeBootstrap()!.bindings.filter(binding => binding.stage === "implementation" && binding.profileId === "api")).toHaveLength(1);
    // The other row's model is the fallback, and the runner receives it.
    expect(row1.fallbackModels).toEqual({ implementation: "second" });
    expect(payload("shared-row-1").fallbackModels).toEqual({ implementation: "second" });

    const noRow = ready(await prep.prepareAgentRun(request({ dispatchId: "shared-no-row" }), deps));
    expect(noRow.snapshot.stages.implementation).toMatchObject({ accountProfileId: "api", model: "first" });
    expect(noRow.accountFallbacks?.implementation?.map(entry => entry.accountProfileId)).toEqual(["sub"]);
    expect(noRow.fallbackModels).toEqual({ implementation: "second" });
    expect(payload("shared-no-row").fallbackModels).toEqual({ implementation: "second" });

    const row2 = ready(await prep.prepareAgentRun(request({
      dispatchId: "shared-row-2", abTests: [{ stage: "implementation", row: "second", issueId: "issue" }],
    }), deps));
    expect(row2.snapshot.stages.implementation).toMatchObject({ accountProfileId: "api", model: "second" });
    expect(row2.selection.implementation).toEqual({ chosen: 1, skipped: [] });
    expect(row2.accountFallbacks?.implementation?.map(entry => entry.accountProfileId)).toEqual(["sub"]);
    expect(prep.loadStoredAbTests("shared-row-2")).toEqual([
      { stage: "implementation", row: "second", issueId: "issue", projectKey: "AII", reason: undefined, chosen: 1 },
    ]);
    expect(row2.takeBootstrap()!.bindings.filter(binding => binding.stage === "implementation" && binding.profileId === "api")).toHaveLength(1);
    expect(row2.fallbackModels).toEqual({ implementation: "first" });
    expect(payload("shared-row-2").fallbackModels).toEqual({ implementation: "first" });
  });

  it("runs row 1 and falls back with no-second-row when a defaults change makes the models equal", async () => {
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.implementation = { invocationTimeoutMs: 60_000, accounts: [{ accountProfileId: "api", model: "first" }] };
    store.setOrchestratorDefaults(config);
    optIn();
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { implementation: {
      fallbackAccountProfileId: "api", fallbackModel: "second",
    } } });
    const changed = store.getOrchestratorDefaults()!.config;
    changed.stages!.implementation = { ...changed.stages!.implementation!, accounts: [{ accountProfileId: "api", model: "second" }] };
    store.setOrchestratorDefaults(changed);

    const row1 = ready(await prep.prepareAgentRun(request({
      dispatchId: "equal-row-1", abTests: [{ stage: "implementation", row: "first", issueId: "issue" }],
    }), deps));
    expect(row1.snapshot.stages.implementation).toMatchObject({ accountProfileId: "api", model: "second" });
    // Equal models give no fallback model for either row.
    expect(row1.fallbackModels).toEqual({});
    expect(payload("equal-row-1")).not.toHaveProperty("fallbackModels");
    const row2 = ready(await prep.prepareAgentRun(request({
      dispatchId: "equal-row-2", abTests: [{ stage: "implementation", row: "second", issueId: "issue" }],
    }), deps));
    expect(row2.snapshot.stages.implementation).toMatchObject({ accountProfileId: "api", model: "second" });
    expect(row2.fallbackModels).toEqual({});
    expect(prep.loadStoredAbTests("equal-row-2")).toEqual([
      { stage: "implementation", row: "second", issueId: "issue", projectKey: "AII", reason: "no-second-row", chosen: 0 },
    ]);
  });
});

describe("loadStoredAbTests", () => {
  function insert(dispatchId: string, resolved: unknown, projectKey = "AII") {
    dedup.getDb().prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, ?, ?, ?, '{}', '{}', 1)`)
      .run(dispatchId, dispatchId, projectKey, typeof resolved === "string" ? resolved : JSON.stringify(resolved));
  }

  it("reads a legacy single abTest object as a one-record list", () => {
    insert("legacy", {
      selection: { review: { chosen: 1 } },
      abTest: { stage: "review", row: "second", issueId: "issue", reason: "no-second-row" },
    });
    expect(prep.loadStoredAbTests("legacy")).toEqual([{
      stage: "review", row: "second", issueId: "issue", reason: "no-second-row", projectKey: "AII", chosen: 1,
    }]);
  });

  it("reads every record of an abTests list in order with its stage's chosen index", () => {
    insert("list", {
      selection: { implementation: { chosen: 1 }, review: { chosen: 0 } },
      abTests: [
        { stage: "implementation", row: "second", issueId: "issue" },
        { stage: "review", row: "first", issueId: "issue", reason: "no-second-row" },
      ],
    }, "OTHER");
    expect(prep.loadStoredAbTests("list")).toEqual([
      { stage: "implementation", row: "second", issueId: "issue", reason: undefined, projectKey: "OTHER", chosen: 1 },
      { stage: "review", row: "first", issueId: "issue", reason: "no-second-row", projectKey: "OTHER", chosen: 0 },
    ]);
  });

  it("returns an empty list for a snapshot with neither key, a missing snapshot and malformed JSON", () => {
    insert("neither", { selection: { implementation: { chosen: 1 } } });
    insert("malformed", "{");
    expect(prep.loadStoredAbTests("neither")).toEqual([]);
    expect(prep.loadStoredAbTests("malformed")).toEqual([]);
    expect(prep.loadStoredAbTests("missing")).toEqual([]);
  });

  it("lets an explicit empty list override a legacy record", () => {
    insert("empty-list", {
      abTest: { stage: "implementation", row: "first", issueId: "issue" },
      abTests: [],
    });
    expect(prep.loadStoredAbTests("empty-list")).toEqual([]);
  });

  it("drops invalid records individually and defaults a missing or invalid stage to implementation", () => {
    insert("mixed", {
      selection: { implementation: { chosen: 1 } },
      abTests: [
        { row: "first", issueId: "no-stage" },
        { stage: "bogus", row: "second", issueId: "bad-stage" },
        { stage: "review", row: "third", issueId: "bad-row" },
        null,
        { stage: "review", row: "first" },
        { stage: "review", row: "first", issueId: "kept", reason: "no-second-row" },
      ],
    });
    expect(prep.loadStoredAbTests("mixed")).toEqual([
      { stage: "implementation", row: "first", issueId: "no-stage", reason: undefined, projectKey: "AII", chosen: 1 },
      { stage: "implementation", row: "second", issueId: "bad-stage", reason: undefined, projectKey: "AII", chosen: 1 },
      { stage: "review", row: "first", issueId: "kept", reason: "no-second-row", projectKey: "AII", chosen: 0 },
    ]);
  });
});

describe("A/B stage selection", () => {
  function configureStage(stage: "planning" | "implementation" | "review", accounts = [
    { accountProfileId: "api", model: "first" },
    { accountProfileId: "brk", model: "second" },
    { accountProfileId: "sub2", model: "third" },
  ]) {
    const config = store.getOrchestratorDefaults()!.config;
    config.stages![stage] = { invocationTimeoutMs: 60_000, accounts };
    store.setOrchestratorDefaults(config);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { [stage]: { abTest: true } } });
    optIn();
  }

  function payload(dispatchId: string) {
    return JSON.parse((dedup.getDb().prepare("SELECT resolved_config_json FROM run_agent_config_snapshots WHERE dispatch_id = ?") .get(dispatchId) as { resolved_config_json: string }).resolved_config_json);
  }

  it.each([
    { implementation: "first", review: "second", unusable: false, capability: true },
    { implementation: "second", review: "second", unusable: true, capability: true },
    { implementation: "second", review: "second", unusable: false, capability: false },
  ] as const)("resolves independent rows: %j", async scenario => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    store.saveAccountProfileRevision({ profileId: "router", identity: "Router", revision: 1,
      agent: "codex", provider: "openrouter", authMode: "openrouter-api-key",
      metadata: { credentialRef: "model-account:router" } });
    secrets.set("model-account:router", API_SENTINEL);
    for (const stage of ["implementation", "review"] as const) configureStage(stage, [
      { accountProfileId: "api", model: "first" },
      { accountProfileId: scenario.unusable && stage === "review" ? "brk" : "router", model: "second" },
    ]);
    if (scenario.capability) files = { ...(files as Record<string, string | null>),
      ".github/workflows/claude-implement.yml": WORKFLOW + "# ai-implement-capability: openrouter-accounts-v1\n" };
    if (scenario.unusable) secrets.delete("model-account:brk");
    const abTests = (["implementation", "review"] as const).map(stage => ({ stage, row: scenario[stage], issueId: stage }));
    const result = ready(await prep.prepareAgentRun(request({ abTests }), deps));
    for (const record of abTests) {
      const moved = record.row === "second" && (!scenario.capability || (scenario.unusable && record.stage === "review"));
      expect(result.snapshot.stages[record.stage].model).toBe(record.row === "second" && !moved ? "second" : "first");
      expect(payload("d1").abTests.find((entry: { stage: string }) => entry.stage === record.stage)).toEqual({ ...record, ...(moved ? { reason: "no-second-row" } : {}) });
      if (!scenario.capability) expect(result.accountFallbacks?.[record.stage]?.map(entry => entry.accountProfileId) ?? []).not.toContain("router");
    }
    expect(payload("d1")).not.toHaveProperty("abTest");
    const frozen = payload("d1");
    ready(await prep.prepareAgentRun(request({ abTests: [] }), deps));
    expect(payload("d1")).toEqual(frozen);
  });

  it("uses both second rows when mandatory Bedrock primaries cannot run locally", async () => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: {
      implementation: { ...stage("brk", "claude", "bedrock"), fallbackAccountProfileId: "api", fallbackModel: "second", abTest: true },
      review: { ...stage("brk", "claude", "bedrock"), fallbackAccountProfileId: "api", fallbackModel: "second", abTest: true },
    } });
    const abTests = (["implementation", "review"] as const).map(stage => ({ stage, row: "second" as const, issueId: stage }));
    const result = ready(await prep.prepareAgentRun(request({ backend: "local-docker", abTests }), { ...deps, checkRunnerCapability: async () => true }));
    for (const stage of ["implementation", "review"] as const) {
      expect(result.snapshot.stages[stage]).toMatchObject({ accountProfileId: "api", model: "second" });
      expect(result.selection[stage]?.chosen).toBe(1);
    }
    expect(payload("d1").abTests).toEqual(abTests);
  });

  it("writes neither record key for absent or fully overridden rows", async () => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    configureStage("review");
    files = { ...(files as Record<string, string | null>),
      ".github/workflows/claude-implement.yml": WORKFLOW + "\n# ai-implement-capability: issue-models-v1" };
    for (const overridden of [false, true]) {
      const dispatchId = overridden ? "overridden" : "absent";
      ready(await prep.prepareAgentRun(request({ dispatchId, ...(overridden ? {
        issueModels: { review: "first" }, abTests: [{ stage: "review" as const, row: "second" as const, issueId: "review" }],
      } : {}) }), deps));
      expect(payload(dispatchId)).not.toHaveProperty("abTests");
      expect(payload(dispatchId)).not.toHaveProperty("abTest");
    }
  });

  it("rejects duplicate stages before filtering issue overrides", async () => {
    const result = await prep.prepareAgentRun(request({ issueModels: { review: "override" }, abTests: [
      { stage: "review", row: "first", issueId: "one" },
      { stage: "review", row: "second", issueId: "two" },
    ] }), deps);
    expect(result).toHaveProperty("code", "invalid_request");
  });

  it.each(AB_TEST_STAGE_NAMES)("applies the second row only to %s", async stage => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    configureStage(stage);
    const baseline = ready(await prep.prepareAgentRun(request({ dispatchId: "base" }), deps));
    const result = ready(await prep.prepareAgentRun(request({ abTests: [{ stage, row: "second", issueId: "issue" }] }), deps));
    expect(result.snapshot.stages[stage]).toMatchObject({ accountProfileId: "brk", model: "second" });
    expect(result.selection[stage]).toEqual({ chosen: 1, skipped: [] });
    for (const other of (["planning", "implementation", "review"] as const).filter(s => s !== stage)) {
      expect(result.snapshot.stages[other]).toEqual(baseline.snapshot.stages[other]);
    }
    expect(payload("d1").abTests[0]).toEqual({ stage, row: "second", issueId: "issue" });
    expect(prep.loadStoredAbTests("d1")).toEqual([{ stage, row: "second", issueId: "issue", projectKey: "AII", reason: undefined, chosen: 1 }]);
  });

  /** A real managed planning child: captures the guarded argv and the write policy it runs under. */
  function planningSpawn(workspaceDir: string) {
    const captures: Array<{ args: string[]; guard: string; settings: string; allowWrite: number; denyWrite: number }> = [];
    const impl = ((_cmd: string, args: readonly string[]) => {
      const settingsPath = args[args.indexOf("--settings") + 1]!;
      const guardPath = join(dirname(settingsPath), "guard.mjs");
      const guard = readFileSync(guardPath, "utf8");
      const settings = readFileSync(settingsPath, "utf8");
      const verdict = (tool_input: unknown) => spawnSync(process.execPath, [guardPath, workspaceDir], {
        input: JSON.stringify({ tool_name: "Write", tool_input }),
      }).status ?? -1;
      captures.push({ args: [...args], guard, settings,
        allowWrite: verdict({ file_path: "ai-output/comments/99-evidence.md" }),
        denyWrite: verdict({ file_path: "src/a.ts" }),
      });
      const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
      const stream = () => Object.assign(new EventEmitter(), { destroy: () => {}, end: () => {} });
      proc.stdout = stream();
      proc.stderr = stream();
      proc.stdin = Object.assign(stream(), { write: () => undefined, end: () => undefined });
      proc.pid = 0;
      proc.kill = () => true;
      setImmediate(() => {
        const dir = join(workspaceDir, "ai-output", "comments");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "01-plan.md"), "# Plan\n");
        const line = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", num_turns: 1 }) + "\n";
        (proc.stdout as EventEmitter).emit("data", Buffer.from(line));
        proc.emit("close", 0, null);
      });
      return proc;
    }) as unknown as typeof spawn;
    return { impl, captures };
  }

  it("keeps planning's tool list and read-only policy identical on rows 1 and 2", async () => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    store.saveAccountProfileRevision({ profileId: "api2", identity: "Api2", revision: 1, agent: "claude", provider: "anthropic",
      authMode: "anthropic-api-key", metadata: { credentialRef: "model-account:api2" } });
    configureStage("planning", [{ accountProfileId: "api", model: "first" }, { accountProfileId: "api2", model: "second" }]);
    const local = () => ({ localCredentialPort: { load: async () => ({ kind: "api-key" as const, apiKey: "sk-synthetic-planning-key" }) } });
    const plan = async (row: "first" | "second", issueId: string) => {
      const prepared = ready(await prep.prepareAgentRun(request({ dispatchId: `plan-${row}`, abTests: [{ stage: "planning", row, issueId }] }), deps));
      const workspaceDir = testDir("ab-policy");
      const spawn = planningSpawn(workspaceDir);
      const result = await runPlanningLocally({
        workspaceDir, issueIdentifier: "AII-0", issueTitle: "Plan", issueDescription: "Plan it",
        agentConfig: prepared.snapshot, configuredEnv: {}, configured: local(), spawnImpl: spawn.impl,
      });
      expect(result.exitCode).toBe(0);
      expect(spawn.captures).toHaveLength(1);
      return { snapshot: prepared.snapshot, ...spawn.captures[0]! };
    };
    const first = await plan("first", "a");
    const second = await plan("second", "b");
    // Row 2 changes only the account and model; the policy-bearing selection and argv do not move.
    expect(second.snapshot.stages.planning.agent).toBe(first.snapshot.stages.planning.agent);
    expect(second.snapshot.stages.planning.invocationTimeoutMs).toBe(first.snapshot.stages.planning.invocationTimeoutMs);
    const policy = (args: string[]) => ({
      tools: args[args.indexOf("--tools") + 1],
      disallowed: args[args.indexOf("--disallowed-tools") + 1],
      settingSources: args[args.indexOf("--setting-sources") + 1],
      settings: args.includes("--settings"),
    });
    expect(policy(second.args)).toEqual(policy(first.args));
    expect(policy(first.args)).toEqual({ tools: "Read,Glob,Grep,Write", disallowed: "Bash,Edit,NotebookEdit,Task,Agent,Skill,mcp__*", settingSources: "", settings: true });
    // The trusted write guard is byte-identical and its settings differ only in the temp paths.
    expect(second.guard).toBe(first.guard);
    const normalize = (settings: string) => settings.replace(/planning-guard-[^/'"]+|ai-implement-ab-policy-[^/'"]+/g, "<path>");
    expect(normalize(second.settings)).toBe(normalize(first.settings));
    expect(JSON.parse(second.settings)).toMatchObject({ disableAllHooks: false });
    for (const row of [first, second]) expect([row.allowWrite, row.denyWrite]).toEqual([0, 2]);
  });

  // Every stage in the list gets the same unusable-row safety matrix. Entry 3 is present and usable
  // in each case, so "row 1, never entry 3" is proved rather than implied.
  const SAFETY_SCENARIOS = [
    { name: "unsupported on the backend", backend: "local-docker" as const,
      accounts: [{ accountProfileId: "api", model: "first" }, { accountProfileId: "brk", model: "second" }, { accountProfileId: "sub2", model: "third" }] },
    { name: "missing credentials", backend: "github-actions" as const,
      accounts: [{ accountProfileId: "api", model: "first" }, { accountProfileId: "brk", model: "second" }, { accountProfileId: "sub2", model: "third" }] },
    { name: "unreadable credentials", backend: "github-actions" as const,
      accounts: [{ accountProfileId: "api", model: "first" }, { accountProfileId: "brk", model: "second" }, { accountProfileId: "sub2", model: "third" }] },
    { name: "a reserved account", backend: "github-actions" as const,
      accounts: [{ accountProfileId: "api", model: "first" }, { accountProfileId: "sub", model: "second" }, { accountProfileId: "sub2", model: "third" }] },
    { name: "the same provider and model as entry 1", backend: "github-actions" as const,
      accounts: [{ accountProfileId: "api", model: "first" }, { accountProfileId: "api2", model: "" }, { accountProfileId: "sub2", model: "third" }] },
  ];
  const SAFETY_MATRIX = AB_TEST_STAGE_NAMES.flatMap(stage => SAFETY_SCENARIOS.map(scenario => ({ stage, ...scenario })));

  it.each(SAFETY_MATRIX)("$stage on $name: keeps row 1 with reason no-second-row, never the usable entry 3", async ({ stage, name, backend, accounts }) => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    if (name === "the same provider and model as entry 1") {
      store.saveAccountProfileRevision({ profileId: "api2", identity: "Api2", revision: 1, agent: "claude", provider: "anthropic",
        authMode: "anthropic-api-key", metadata: { credentialRef: "model-account:api" } });
    }
    configureStage(stage, accounts);
    deps.checkRunnerCapability = async () => true;
    if (name === "a reserved account") {
      const contract = await import("../model-auth-contract.js");
      const spy = vi.spyOn(contract, "reservesModelAccount").mockImplementation(mode => mode === "claude-subscription");
      onTestFinished(() => spy.mockRestore());
    }
    if (name === "missing credentials") {
      const original = deps.credentials.resolveProtectedSecret;
      deps.credentials.resolveProtectedSecret = ref => ref === "model-account:brk" ? null : original(ref);
    }
    if (name === "unreadable credentials") {
      const original = deps.credentials.resolveProtectedSecret;
      deps.credentials.resolveProtectedSecret = ref => { if (ref === "model-account:brk") throw new Error("unavailable"); return original(ref); };
    }
    const result = ready(await prep.prepareAgentRun(request({
      backend, abTests: [{ stage, row: "second", issueId: "issue" }],
    }), deps));
    // Ordinary resolution keeps entry 1, never the still-usable entry 3, and records why.
    expect(result.snapshot.stages[stage]).toMatchObject({ accountProfileId: "api", model: "first" });
    expect(prep.loadStoredAbTests("d1")).toEqual([{ stage, row: "second", issueId: "issue", projectKey: "AII", reason: "no-second-row", chosen: 0 }]);
  });

  it.each(AB_TEST_STAGE_NAMES)("falls back to row 1 on %s when the runner cannot run the OpenRouter row 2", async stage => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    store.saveAccountProfileRevision({ profileId: "router", identity: "Router", revision: 1,
      agent: "codex", provider: "openrouter", authMode: "openrouter-api-key",
      metadata: { credentialRef: "model-account:router" } });
    secrets.set("model-account:router", API_SENTINEL);
    configureStage(stage, [
      { accountProfileId: "api", model: "first" },
      { accountProfileId: "router", model: "openai/gpt-oss-120b" },
    ]);
    // The workflow cannot deliver an OpenRouter account, but row 1 can run.
    const result = ready(await prep.prepareAgentRun(request({ abTests: [{ stage, row: "second", issueId: "issue" }] }), deps));
    expect(result.snapshot.stages[stage]).toMatchObject({ accountProfileId: "api", model: "first" });
    expect(result.selection[stage]).toEqual({ chosen: 0, skipped: [] });
    expect(prep.loadStoredAbTests("d1")).toEqual([{ stage, row: "second", issueId: "issue", projectKey: "AII", reason: "no-second-row", chosen: 0 }]);
    // The unusable row-2 account is not carried as a fallback that would refuse the row-1 launch.
    expect(result.accountFallbacks?.[stage]?.map(entry => entry.accountProfileId) ?? []).not.toContain("router");
    const stored = payload("d1");
    expect(stored.abTests[0]).toEqual({ stage, row: "second", issueId: "issue", reason: "no-second-row" });
  });

  it.each(AB_TEST_STAGE_NAMES)("uses row 2 on %s when the runner supports OpenRouter, and never re-resolves a frozen snapshot", async stage => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    store.saveAccountProfileRevision({ profileId: "router", identity: "Router", revision: 1,
      agent: "codex", provider: "openrouter", authMode: "openrouter-api-key",
      metadata: { credentialRef: "model-account:router" } });
    secrets.set("model-account:router", API_SENTINEL);
    configureStage(stage, [
      { accountProfileId: "api", model: "first" },
      { accountProfileId: "router", model: "openai/gpt-oss-120b" },
    ]);
    files = { ...(files as Record<string, string | null>),
      ".github/workflows/claude-implement.yml": WORKFLOW + "# ai-implement-capability: openrouter-accounts-v1\n",
    };
    const result = ready(await prep.prepareAgentRun(request({ abTests: [{ stage, row: "second", issueId: "issue" }] }), deps));
    expect(result.snapshot.stages[stage]).toMatchObject({ accountProfileId: "router", model: "openai/gpt-oss-120b" });
    expect(result.selection[stage]).toEqual({ chosen: 1, skipped: [] });
    expect(prep.loadStoredAbTests("d1")).toEqual([{ stage, row: "second", issueId: "issue", projectKey: "AII", reason: undefined, chosen: 1 }]);
    // The stored dispatch is frozen: a retry does not re-resolve or rewrite it.
    const frozen = payload("d1");
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { [stage]: { abTest: true, model: "changed" } } });
    const again = ready(await prep.prepareAgentRun(request({ abTests: [{ stage, row: "second", issueId: "issue" }] }), deps));
    expect(again.snapshot).toEqual(result.snapshot);
    expect(payload("d1")).toEqual(frozen);
  });

  it.each(AB_TEST_STAGE_NAMES)("uses row 2 on %s when a later fallback has no credential but cannot run anyway", async stage => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    store.saveAccountProfileRevision({ profileId: "api2", identity: "Api2", revision: 1,
      agent: "claude", provider: "anthropic", authMode: "anthropic-api-key",
      metadata: { credentialRef: "model-account:api2" } });
    store.saveAccountProfileRevision({ profileId: "router", identity: "Router", revision: 1,
      agent: "codex", provider: "openrouter", authMode: "openrouter-api-key",
      metadata: { credentialRef: "model-account:router" } });
    secrets.set("model-account:api2", API_SENTINEL);
    configureStage(stage, [
      { accountProfileId: "api", model: "first" },
      { accountProfileId: "api2", model: "second" },
      { accountProfileId: "router", model: "third" },
    ]);
    // The workflow cannot deliver OpenRouter, but persistence drops the uncredentialed
    // row-3 fallback before capability checking, so the runnable row 2 must still run.
    const result = ready(await prep.prepareAgentRun(request({ abTests: [{ stage, row: "second", issueId: "issue" }] }), deps));
    expect(result.snapshot.stages[stage]).toMatchObject({ accountProfileId: "api2", model: "second" });
    expect(result.selection[stage]).toEqual({ chosen: 1, skipped: [] });
    expect(result.accountFallbacks?.[stage]?.map(entry => entry.accountProfileId) ?? []).not.toContain("router");
    expect(prep.loadStoredAbTests("d1")).toEqual([{ stage, row: "second", issueId: "issue", projectKey: "AII", reason: undefined, chosen: 1 }]);
    // GitHub Actions carries no planning list, so planning drops nothing here; the other
    // stages' lists include the remaining accounts and record the uncredentialed row 3.
    if (stage === "planning") expect(payload("d1")).not.toHaveProperty("droppedAccountFallbacks");
    else expect(payload("d1").droppedAccountFallbacks).toEqual([
      { stage, profileId: "router", reason: expect.any(String) },
    ]);
  });

  it.each(AB_TEST_STAGE_NAMES)("keeps a row 1 that fails the capability check on %s a configuration error", async stage => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    store.saveAccountProfileRevision({ profileId: "router", identity: "Router", revision: 1,
      agent: "codex", provider: "openrouter", authMode: "openrouter-api-key",
      metadata: { credentialRef: "model-account:router" } });
    secrets.set("model-account:router", API_SENTINEL);
    configureStage(stage, [
      { accountProfileId: "router", model: "openai/gpt-oss-120b" },
      { accountProfileId: "api", model: "second" },
    ]);
    // Row 1 itself is the OpenRouter account, so this is not a row-2 fallback.
    expect(await prep.prepareAgentRun(request({ abTests: [{ stage, row: "first", issueId: "issue" }] }), deps)).toEqual({
      status: "configuration-error", code: "runner_incompatible",
    });
  });

  it("uses the project fallback account for planning's second row", async () => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    store.saveAccountProfileRevision({ profileId: "fallback", identity: "Fallback", revision: 1,
      agent: "claude", provider: "anthropic", authMode: "anthropic-api-key", metadata: { credentialRef: "model-account:fallback" } });
    secrets.set("model-account:fallback", API_SENTINEL);
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.planning = { invocationTimeoutMs: 60_000, accounts: [
      { accountProfileId: "api", model: "first" },
      { accountProfileId: "sub2", model: "third" },
    ] };
    store.setOrchestratorDefaults(config);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { planning: {
      abTest: true, fallbackAccountProfileId: "fallback", fallbackModel: "project-fallback",
    } } });
    const result = ready(await prep.prepareAgentRun(request({ abTests: [{ stage: "planning", row: "second", issueId: "issue" }] }), deps));
    expect(result.snapshot.stages.planning).toMatchObject({ accountProfileId: "fallback", model: "project-fallback" });
    expect(result.selection.planning).toEqual({ chosen: 1, skipped: [] });
    expect(prep.loadStoredAbTests("d1")).toEqual([{ stage: "planning", row: "second", issueId: "issue", projectKey: "AII", reason: undefined, chosen: 1 }]);
  });

  it("keeps a planning run on row 1 when row 2 cannot be used", async () => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    configureStage("planning", [
      { accountProfileId: "api", model: "first" },
      { accountProfileId: "brk", model: "second" },
      { accountProfileId: "sub2", model: "third" },
    ]);
    deps.checkRunnerCapability = async () => true;
    const result = ready(await prep.prepareAgentRun(request({ backend: "local-docker", abTests: [{ stage: "planning", row: "second", issueId: "issue" }] }), deps));
    expect(result.snapshot.stages.planning).toMatchObject({ accountProfileId: "api", model: "first" });
    expect(prep.loadStoredAbTests("d1")).toEqual([{ stage: "planning", row: "second", issueId: "issue", projectKey: "AII", reason: "no-second-row", chosen: 0 }]);
  });

  it("reads a record stored before the stage was a value as implementation", async () => {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    configureStage("implementation");
    ready(await prep.prepareAgentRun(request({ abTests: [{ stage: "implementation", row: "first", issueId: "issue" }] }), deps));
    const legacy = payload("d1");
    delete legacy.abTests[0].stage;
    dedup.getDb().prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      SELECT 'legacy-stage', 'legacy-stage', project_key, ?, source_map_json, config_revision_ids_json, created_at
      FROM run_agent_config_snapshots WHERE dispatch_id = 'd1'`).run(JSON.stringify(legacy));
    expect(prep.loadStoredAbTests("legacy-stage")).toEqual([{ stage: "implementation", row: "first", issueId: "issue", projectKey: "AII", reason: undefined, chosen: 0 }]);
  });
});

describe("planning other-row fallback", () => {
  function configure(accounts = [
    { accountProfileId: "api", model: "first" },
    { accountProfileId: "api2", model: "second" },
    { accountProfileId: "sub2", model: "third" },
  ]) {
    useStages(["api", "claude", "anthropic"], ["api", "claude", "anthropic"]);
    store.saveAccountProfileRevision({
      profileId: "api2", identity: "Api2", revision: 1, agent: "claude", provider: "anthropic",
      authMode: "anthropic-api-key", metadata: { credentialRef: "model-account:api2" },
    });
    secrets.set("model-account:api2", API_SENTINEL);
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.planning = { invocationTimeoutMs: 60_000, accounts };
    store.setOrchestratorDefaults(config);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { planning: { abTest: true } } });
    optIn();
  }

  function localDeps() {
    deps.checkRunnerCapability = async () => true;
    return deps;
  }

  const SIX_KEYS = ["accountProfileId", "agent", "authMode", "model", "profileRevision", "provider"];

  it("stores the one order and grants every fallback for a row 1 run", async () => {
    configure();
    const result = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "planning", row: "first", issueId: "issue" }],
    }), localDeps()));
    expect(result.snapshot.stages.planning).toMatchObject({ accountProfileId: "api", model: "first" });
    const entry = result.accountFallbacks!.planning!;
    // Row 1: own account (entry 1), then the other A/B row (entry 2, marked), then entry 3.
    expect(entry.map(e => e.accountProfileId)).toEqual(["api2", "sub2"]);
    expect(entry[0]).toEqual({
      accountProfileId: "api2", profileRevision: 1, agent: "claude", provider: "anthropic",
      authMode: "anthropic-api-key", model: "second", otherRow: true,
    });
    expect(Object.keys(entry[0]!).sort()).toEqual([...SIX_KEYS, "otherRow"].sort());
    expect(Object.keys(entry[1]!).sort()).toEqual(SIX_KEYS);
    const bootstrap = result.takeBootstrap()!;
    expect(bootstrap.bindings.filter(b => b.stage === "planning").map(b => b.profileId)).toEqual(["api", "api2", "sub2"]);
    expect(rows("model_credential_grant_profiles").filter(r => r.stage === "planning").map(r => r.profile_id))
      .toEqual(["api", "api2", "sub2"]);
  });

  it("stores the one order and grants every fallback for a row 2 run", async () => {
    configure();
    const result = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "planning", row: "second", issueId: "issue" }],
    }), localDeps()));
    expect(result.snapshot.stages.planning).toMatchObject({ accountProfileId: "api2", model: "second" });
    // Row 2: own account (entry 2), then the other A/B row (entry 1, marked), then entry 3.
    expect(result.accountFallbacks!.planning!.map(e => e.accountProfileId)).toEqual(["api", "sub2"]);
    expect(result.accountFallbacks!.planning![0]).toEqual({
      accountProfileId: "api", profileRevision: 1, agent: "claude", provider: "anthropic",
      authMode: "anthropic-api-key", model: "first", otherRow: true,
    });
    expect(Object.keys(result.accountFallbacks!.planning![0]!).sort()).toEqual([...SIX_KEYS, "otherRow"].sort());
    expect(Object.keys(result.accountFallbacks!.planning![1]!).sort()).toEqual(SIX_KEYS);
    const bootstrap = result.takeBootstrap()!;
    expect(bootstrap.bindings.filter(b => b.stage === "planning").map(b => b.profileId)).toEqual(["api2", "api", "sub2"]);
  });

  it("keeps a valid grant and no other-row entry when row 2 is unusable", async () => {
    configure([
      { accountProfileId: "api", model: "first" },
      { accountProfileId: "brk", model: "second" },
    ]);
    const result = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "planning", row: "second", issueId: "issue" }],
    }), localDeps()));
    expect(result.snapshot.stages.planning).toMatchObject({ accountProfileId: "api", model: "first" });
    expect(result.accountFallbacks?.planning).toBeUndefined();
    expect(prep.loadStoredAbTests("d1")[0]!.reason).toBe("no-second-row");
    expect(result.grant.bindings.filter(b => b.stage === "planning").map(b => b.profileId)).toEqual(["api"]);
  });

  it("marks nothing when a row 1 run already chose entry 2 and keeps the later accounts", async () => {
    configure([
      { accountProfileId: "brk", model: "first" },
      { accountProfileId: "api2", model: "second" },
      { accountProfileId: "sub2", model: "third" },
    ]);
    const result = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "planning", row: "first", issueId: "issue" }],
    }), localDeps()));
    // Bedrock cannot run locally, so entry 2 is chosen even for row 1; the other row is
    // the run's own account, so it is not marked, and only the remaining accounts are left.
    expect(result.snapshot.stages.planning).toMatchObject({ accountProfileId: "api2", model: "second" });
    expect(result.accountFallbacks?.planning?.map(e => e.accountProfileId)).toEqual(["sub2"]);
    expect(result.accountFallbacks?.planning?.some(e => e.otherRow)).toBe(false);
    expect(result.grant.bindings.filter(b => b.stage === "planning").map(b => b.profileId)).toEqual(["api2", "sub2"]);
  });

  it("drops an unresolved other row, keeps the later accounts, and still fails on a database fault", async () => {
    configure();
    store.retireAccountProfile("api2");
    const result = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "planning", row: "first", issueId: "issue" }],
    }), localDeps()));
    // The retired entry 2 is not a fallback and cannot be marked; entry 3 remains.
    expect(result.accountFallbacks?.planning?.map(e => e.accountProfileId)).toEqual(["sub2"]);
    expect(result.accountFallbacks?.planning?.some(e => e.otherRow)).toBe(false);

    const db = dedup.getDb();
    db.pragma("journal_mode = DELETE");
    db.pragma("busy_timeout = 1");
    const { default: Database } = await import("better-sqlite3");
    const other = new Database(testDatabase.path);
    other.exec("BEGIN EXCLUSIVE");
    try {
      expect(await prep.prepareAgentRun(request({
        dispatchId: "d2", backend: "local-docker", abTests: [{ stage: "planning", row: "first", issueId: "issue" }],
      }), localDeps())).toEqual({ status: "configuration-error", code: "resolution_unavailable" });
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
  });

  it("keeps the marked other-row fallback when the binding budget trims unmarked tails", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    // Planning's only fallback is entry 2, the other A/B row, and it carries the mark.
    configure([{ accountProfileId: "api", model: "first" }, { accountProfileId: "api2", model: "second" }]);
    const extras = Array.from({ length: 8 }, (_, i) => `extra-${i}`);
    for (const profileId of extras) {
      store.saveAccountProfileRevision({
        profileId, identity: profileId, revision: 1, agent: "claude", provider: "anthropic",
        authMode: "anthropic-api-key", metadata: { credentialRef: `model-account:${profileId}` },
      });
      secrets.set(`model-account:${profileId}`, API_SENTINEL);
    }
    const config = store.getOrchestratorDefaults()!.config;
    // Eight implementation and seven review fallbacks put the grant three over the cap.
    config.stages!.implementation = { invocationTimeoutMs: 60_000, accounts: [
      { accountProfileId: "api", model: "impl" },
      ...extras.map(accountProfileId => ({ accountProfileId, model: "impl" })),
    ] };
    config.stages!.review = { invocationTimeoutMs: 60_000, accounts: [
      { accountProfileId: "api", model: "rev" },
      ...extras.slice(0, 7).map(accountProfileId => ({ accountProfileId, model: "rev" })),
    ] };
    store.setOrchestratorDefaults(config);

    const result = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "planning", row: "first", issueId: "issue" }],
    }), localDeps()));

    expect(result.grant.bindings).toHaveLength(16);
    // The marked other-row entry survives with its mark and its grant binding.
    expect(result.accountFallbacks?.planning).toEqual([
      expect.objectContaining({ accountProfileId: "api2", model: "second", otherRow: true }),
    ]);
    expect(result.grant.bindings.filter(b => b.stage === "planning").map(b => b.profileId)).toEqual(["api", "api2"]);
    expect(rows("model_credential_grant_profiles").filter(r => r.stage === "planning").map(r => r.profile_id))
      .toEqual(["api", "api2"]);
    expect(prep.loadStoredAccountFallbacks("d1")?.planning).toEqual([
      expect.objectContaining({ accountProfileId: "api2", otherRow: true }),
    ]);
    // Only unmarked tails are trimmed: implementation and review lose their last entries.
    expect(result.accountFallbacks?.implementation?.map(e => e.accountProfileId)).toEqual(extras.slice(0, 6));
    expect(result.accountFallbacks?.review?.map(e => e.accountProfileId)).toEqual(extras.slice(0, 6));
    const dropped = JSON.parse(rows("run_agent_config_snapshots")[0]!.resolved_config_json as string).droppedAccountFallbacks;
    expect(dropped).toEqual([
      { stage: "implementation", profileId: "extra-7", reason: "binding_budget_full" },
      { stage: "review", profileId: "extra-6", reason: "binding_budget_full" },
      { stage: "implementation", profileId: "extra-6", reason: "binding_budget_full" },
    ]);
    log.mockRestore();
  });

  it("leaves the implementation and review lists unchanged", async () => {
    configure();
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.implementation = { invocationTimeoutMs: 60_000, accounts: [
      { accountProfileId: "api", model: "impl" }, { accountProfileId: "api2", model: "impl-2" },
    ] };
    config.stages!.review = { invocationTimeoutMs: 60_000, accounts: [
      { accountProfileId: "api", model: "rev" }, { accountProfileId: "api2", model: "rev-2" },
    ] };
    store.setOrchestratorDefaults(config);
    const result = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "planning", row: "first", issueId: "issue" }],
    }), localDeps()));
    expect(result.accountFallbacks?.implementation?.map(entry => entry.accountProfileId)).toEqual(["api2"]);
    expect(result.accountFallbacks?.review?.map(entry => entry.accountProfileId)).toEqual(["api2"]);
  });

  it.each(["fly-machines", "local-docker"] as const)("keeps the one order without a mark without a planning A/B record on %s", async backend => {
    configure();
    const result = ready(await prep.prepareAgentRun(request({ backend }), localDeps()));
    expect(result.snapshot.stages.planning).toMatchObject({ accountProfileId: "api", model: "first" });
    // No A/B row: the list still holds the remaining accounts, and nothing is marked.
    expect(result.accountFallbacks?.planning?.map(e => e.accountProfileId)).toEqual(["api2", "sub2"]);
    expect(result.accountFallbacks?.planning?.some(e => e.otherRow)).toBe(false);
  });

  it("has no planning list when the issue names its planning model", async () => {
    configure();
    const result = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", issueModels: { planning: "first" },
      abTests: [{ stage: "planning", row: "second", issueId: "issue" }],
    }), localDeps()));
    expect(result.snapshot.sources.planning.model).toBe("issue");
    expect(result.accountFallbacks?.planning).toBeUndefined();
    expect(prep.loadStoredAbTests("d1")).toEqual([]);
  });

  it("has no planning list on GitHub Actions and keeps the other stages' lists", async () => {
    configure();
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.implementation = { invocationTimeoutMs: 60_000, accounts: [
      { accountProfileId: "api", model: "impl" }, { accountProfileId: "api2", model: "impl-2" },
    ] };
    config.stages!.review = { invocationTimeoutMs: 60_000, accounts: [
      { accountProfileId: "api", model: "rev" }, { accountProfileId: "api2", model: "rev-2" },
    ] };
    store.setOrchestratorDefaults(config);
    const result = ready(await prep.prepareAgentRun(request({
      abTests: [{ stage: "planning", row: "first", issueId: "issue" }],
    }), deps));
    expect(result.accountFallbacks?.planning).toBeUndefined();
    expect(result.grant.bindings.filter(b => b.stage === "planning").map(b => b.profileId)).toEqual(["api"]);
    expect(result.accountFallbacks?.implementation?.map(e => e.accountProfileId)).toEqual(["api2"]);
    expect(result.accountFallbacks?.review?.map(e => e.accountProfileId)).toEqual(["api2"]);
  });

  it("drops an unusable other row on row 1 and leaves no mark", async () => {
    configure();
    secrets.delete("model-account:api2");
    const result = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "planning", row: "first", issueId: "issue" }],
    }), localDeps()));
    expect(result.snapshot.stages.planning).toMatchObject({ accountProfileId: "api", model: "first" });
    expect(result.accountFallbacks?.planning?.map(e => e.accountProfileId)).toEqual(["sub2"]);
    expect(result.accountFallbacks?.planning?.some(e => e.otherRow)).toBe(false);
    expect(result.grant.bindings.filter(b => b.stage === "planning").map(b => b.profileId)).toEqual(["api", "sub2"]);
  });

  it("keeps row 2 and drops an unusable entry 1 without a mark", async () => {
    // Entry 1's account must not be a primary of another stage, or its missing credential
    // would fail that stage's readiness before the planning list is pruned.
    useStages(["sub", "claude", "anthropic"], ["sub", "claude", "anthropic"]);
    store.saveAccountProfileRevision({ profileId: "api2", identity: "Api2", revision: 1, agent: "claude", provider: "anthropic",
      authMode: "anthropic-api-key", metadata: { credentialRef: "model-account:api2" } });
    secrets.set("model-account:api2", API_SENTINEL);
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.planning = { invocationTimeoutMs: 60_000, accounts: [
      { accountProfileId: "api", model: "first" },
      { accountProfileId: "api2", model: "second" },
      { accountProfileId: "sub2", model: "third" },
    ] };
    store.setOrchestratorDefaults(config);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { planning: { abTest: true } } });
    optIn();
    secrets.delete("model-account:api");
    const result = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "planning", row: "second", issueId: "issue" }],
    }), localDeps()));
    expect(result.snapshot.stages.planning).toMatchObject({ accountProfileId: "api2", model: "second" });
    expect(result.selection.planning).toEqual({ chosen: 1, skipped: [] });
    expect(result.accountFallbacks?.planning?.map(e => e.accountProfileId)).toEqual(["sub2"]);
    expect(result.accountFallbacks?.planning?.some(e => e.otherRow)).toBe(false);
    expect(prep.loadStoredAbTests("d1")).toEqual([{
      stage: "planning", row: "second", issueId: "issue", projectKey: "AII", reason: undefined, chosen: 1,
    }]);
  });

  it.each(AB_TEST_STAGE_NAMES)("stores a row 2 list that passes the runner copier on %s", async stage => {
    configure();
    const accounts = [
      { accountProfileId: "api", model: "first" },
      { accountProfileId: "api2", model: "second" },
      { accountProfileId: "sub2", model: "third" },
    ];
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.implementation = { invocationTimeoutMs: 60_000, accounts };
    config.stages!.review = { invocationTimeoutMs: 60_000, accounts };
    store.setOrchestratorDefaults(config);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { [stage]: { abTest: true } } });
    deps.checkRunnerCapability = async () => true;
    ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage, row: "second", issueId: "issue" }],
    }), deps));
    const stored = prep.loadStoredAccountFallbacks("d1")!;
    expect(stored[stage]?.map(e => e.accountProfileId)).toEqual(["api", "sub2"]);
    if (stage === "implementation") expect(stored[stage]!.every(e => e.otherRow === undefined)).toBe(true);
    else expect(stored[stage]!.map(e => e.otherRow)).toEqual([true, undefined]);
  });

  it("drops an other-row entry with an unusable credential and logs it", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    store.saveAccountProfileRevision({
      profileId: "missing", identity: "Missing", revision: 1, agent: "claude", provider: "anthropic",
      authMode: "anthropic-api-key",
    });
    configure([
      { accountProfileId: "api", model: "first" },
      { accountProfileId: "missing", model: "second" },
    ]);
    const result = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "planning", row: "first", issueId: "issue" }],
    }), localDeps()));
    expect(result.accountFallbacks?.planning).toBeUndefined();
    expect(JSON.parse(rows("run_agent_config_snapshots")[0]!.resolved_config_json as string).droppedAccountFallbacks).toEqual([
      { stage: "planning", profileId: "missing", reason: expect.any(String) },
    ]);
    expect(log.mock.calls.map(call => call[0] as string).some(line =>
      line.startsWith("Stage account fallback dropped ") && line.includes('"stage":"planning"') && line.includes('"profileId":"missing"'))).toBe(true);
    log.mockRestore();
  });

  it("keeps a frozen other-row entry across a retry", async () => {
    configure();
    const first = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "planning", row: "first", issueId: "issue" }],
    }), localDeps()));
    const config = store.getOrchestratorDefaults()!.config;
    config.stages!.planning = { invocationTimeoutMs: 60_000, accounts: [{ accountProfileId: "api", model: "changed" }] };
    store.setOrchestratorDefaults(config);
    const again = ready(await prep.prepareAgentRun(request({
      backend: "local-docker", abTests: [{ stage: "planning", row: "first", issueId: "issue" }],
    }), localDeps()));
    expect(again.accountFallbacks?.planning).toEqual(first.accountFallbacks?.planning);
    expect(again.snapshot).toEqual(first.snapshot);
  });
});

describe("a project with three complete stages and no orchestrator defaults row", () => {
  it("opts in, resolves from its own stages, and names the defaults revision it writes", async () => {
    dedup.getDb().prepare("DELETE FROM stage_agent_config_revisions").run();
    store.setProjectStageConfig("AII", {
      version: 1,
      mode: "legacy",
      stages: {
        planning: stage("api", "claude", "anthropic"),
        implementation: stage("sub", "claude", "anthropic"),
        review: stage("api", "claude", "anthropic"),
      },
    });
    expect(store.getOrchestratorDefaults()).toBeNull();
    expect(store.setProjectConfigured("AII", true)).toBe(true);
    const defaults = store.getOrchestratorDefaults();
    expect(defaults?.config.mode).toBe("legacy");
    const run = ready(await prep.prepareAgentRun(request(), deps));
    expect(run.snapshot.configRevisions.orchestratorDefault).toEqual({
      configRevisionId: defaults!.configRevisionId,
      revision: defaults!.revision,
    });
    expect(run.snapshot.sources.planning.accountProfileId).toBe("project");
  });
});
