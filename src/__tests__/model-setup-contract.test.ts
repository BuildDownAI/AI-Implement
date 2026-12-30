// The recorded exchanges of the six model setup tools (AII-2520), of
// `get_chatgpt_plan_status`, of `add_model_account`, of `update_model_account`, of
// `delete_model_account`, and the `baseline-*`
// exchanges the control plane replays when it applies the BuildDown baseline to a project
// (AII-2601, CON-350): each docs/contracts/<tool>/<scenario>.json holds one
// `{ request, status, response }` made through the real route as the control-plane `service`
// caller — the request body, the HTTP status, and the exact response body the route returns
// (the MCP envelope included). The control plane copies these files, so a change to an answer
// must change them on purpose:
// regenerate with UPDATE_CONTRACT_FIXTURES=1 npx vitest run src/__tests__/model-setup-contract.test.ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalError } from "@restatedev/restate-sdk";
import { z } from "zod";
import {
  AddModelAccountArgsSchema,
  DeleteModelAccountArgsSchema,
  GetAbTestShareArgsSchema,
  GetChatGptPlanStatusArgsSchema,
  GetModelSettingsArgsSchema,
  GetProjectStageSettingsArgsSchema,
  SetAbTestShareArgsSchema,
  SetModelSettingsArgsSchema,
  SetProjectStageArgsSchema,
  UpdateModelAccountArgsSchema,
} from "../restate/tools.js";
import {
  AbTestShareAnswerSchema,
  AddModelAccountAnswerSchema,
  ChatGptPlanStatusAnswerSchema,
  DeleteModelAccountAnswerSchema,
  GetModelSettingsAnswerSchema,
  GetProjectStageSettingsAnswerSchema,
  ModelSetupRefusalSchema,
  SetModelSettingsAnswerSchema,
  SetProjectStageAnswerSchema,
} from "../model-setup-answers.js";
import { makeMapping } from "./helpers/builders.js";
import { testDb } from "./helpers/test-db.js";
import { checkExchange, recordExchange, type Exchange } from "./contract-recorder.js";

const T = 1_800_000_000_000;
// `appendConfig` mints a UUID and stamps `Date.now()`; the recorded file must not change per run.
// `revisionIds` supplies a fixed sequence for a test case that writes several config revisions in
// one database; a test that does not push ids keeps the one constant, so every existing recording
// stays as it was.
const { CONFIG_REVISION_ID, revisionIds } = vi.hoisted(() => ({
  CONFIG_REVISION_ID: "11111111-1111-4111-8111-111111111111",
  revisionIds: [] as string[],
}));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, randomUUID: () => revisionIds.shift() ?? CONFIG_REVISION_ID };
});

/** One id per config revision the baseline sequence writes: three stage saves, the defaults row, then the mode row. */
const BASELINE_REVISION_IDS = [
  "22222222-2222-4222-8222-222222222201",
  "22222222-2222-4222-8222-222222222202",
  "22222222-2222-4222-8222-222222222203",
  "22222222-2222-4222-8222-222222222204",
  "22222222-2222-4222-8222-222222222205",
];

/**
 * Literal maps, never `DEFAULT_MODEL_SETTINGS`: a later change of the default must not change
 * a recording. `set_model_settings` keeps every model it does not touch.
 */
const MERGE_FIXTURE_MAP = {
  "test/merge-model": { contextTokens: 1000000, env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } },
  "test/current-model": { contextTokens: 1000000, body: { provider: { only: ["cohere/fp8"], allow_fallbacks: true } } },
};

/**
 * The one open model the control plane's baseline provider lists reach. A literal map, never
 * `DEFAULT_MODEL_SETTINGS`: the control plane reads this answer before it saves the baseline
 * stages and has nothing to save, so the recorded file must not follow a later default change.
 */
const BASELINE_MODEL_MAP = {
  "deepseek/deepseek-v4.1-flash-1017": {
    contextTokens: 1000000,
    body: { provider: {
      only: ["cohere/fp8", "deepinfra/fp8", "morph/fp8", "inference-net/us"],
      order: ["cohere/fp8", "deepinfra/fp8", "morph/fp8", "inference-net/us"],
      allow_fallbacks: true,
    } },
  },
};

/** The active accounts the baseline recordings read; `get_project_stage_settings` lists them by profile id. */
const BASELINE_PROFILES = {
  openrouterClaude: { profileId: "adopted-env-openrouter-claude", agent: "claude", provider: "openrouter", authMode: "openrouter-api-key" },
  openrouterCodex: { profileId: "adopted-env-openrouter-codex", agent: "codex", provider: "openrouter", authMode: "openrouter-api-key" },
  claudeSubscription: { profileId: "adopted-env-claude-subscription", agent: "claude", provider: "anthropic", authMode: "claude-subscription" },
  chatgptPlan: { profileId: "customer-chatgpt-plan", agent: "codex", provider: "openai", authMode: "codex-subscription" },
} as const;

/** The ordinary model write uses another id, so its request body never matches a `provider-merge-*` one. */
const ORDINARY_MODEL = "test/set-model";

const ARG_SCHEMAS = {
  get_model_settings: GetModelSettingsArgsSchema,
  set_model_settings: SetModelSettingsArgsSchema,
  get_ab_test_share: GetAbTestShareArgsSchema,
  set_ab_test_share: SetAbTestShareArgsSchema,
  get_project_stage_settings: GetProjectStageSettingsArgsSchema,
  set_project_stage: SetProjectStageArgsSchema,
  get_chatgpt_plan_status: GetChatGptPlanStatusArgsSchema,
  add_model_account: AddModelAccountArgsSchema,
  update_model_account: UpdateModelAccountArgsSchema,
  delete_model_account: DeleteModelAccountArgsSchema,
} as const;

let config: typeof import("../config.js");
let store: typeof import("../agent-config-store.js");

beforeEach(async () => {
  const loaded = await testDb({
    modules: {
      config: () => import("../config.js"),
      store: () => import("../agent-config-store.js"),
    },
  });
  config = loaded.modules.config;
  store = loaded.modules.store;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  revisionIds.length = 0;
});

/** The fake `ModelSettings` object: reads the given literal map and replaces one entry per save. */
function modelSettingsClient(fixture: Record<string, unknown> = MERGE_FIXTURE_MAP) {
  let map = structuredClone(fixture);
  return {
    get: async () => structuredClone(map),
    set: async ({ model, entry }: { model: string; entry: unknown }) => {
      map = structuredClone(map);
      if (entry === null) delete map[model];
      else map[model] = entry;
      return structuredClone(map);
    },
  };
}

/** The fake `ModelAbTest` object: the default share until a save names another. */
function modelAbTestClient() {
  let every = 2;
  let stageEvery: Record<string, number> = {};
  const shares = () => ({
    every,
    stages: {
      planning: stageEvery.planning ?? every,
      implementation: stageEvery.implementation ?? every,
      review: stageEvery.review ?? every,
    },
  });
  return {
    getEvery: async () => every,
    getShares: async () => shares(),
    setEvery: async ({ every: next, stage }: { every: number; stage?: string }) => {
      if (stage === undefined) {
        every = next;
        stageEvery = {};
      } else {
        stageEvery = { ...stageEvery, [stage]: next };
      }
      return shares();
    },
  };
}

function objectClient(definition: unknown): unknown {
  const name = (definition as { name?: string }).name;
  if (name === "ModelSettings") return modelSettingsClient();
  if (name === "ModelAbTest") return modelAbTestClient();
  throw new Error(`unexpected Restate object ${String(name)}`);
}

function expectAnswer(recorded: Exchange, schema: z.ZodType): Record<string, unknown> {
  const value = recorded.response.body.structuredContent;
  expect(value, "the answer carries structuredContent").toBeDefined();
  const parsed = schema.safeParse(value);
  expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
  return value!;
}

function expectRefusal(recorded: Exchange, status: number, error: string, code?: string): void {
  expect(recorded.response.body.isError).toBe(true);
  expect(expectAnswer(recorded, ModelSetupRefusalSchema)).toEqual({
    refused: { status, error, ...(code === undefined ? {} : { code }) },
  });
}

/** Map project `BASE` and store the given active accounts; no defaults row and no project config. */
function seedBaselineProject(profiles: ReadonlyArray<typeof BASELINE_PROFILES[keyof typeof BASELINE_PROFILES]>): void {
  config.upsertMapping("BASE", makeMapping());
  for (const profile of profiles) {
    store.saveAccountProfileRevision({
      profileId: profile.profileId, identity: `${profile.profileId} identity`, revision: 1,
      agent: profile.agent, provider: profile.provider, authMode: profile.authMode,
    });
  }
}

/** An `objectClient` that hands out one A/B object, so three share saves build on each other. */
function sharedAbTestClient() {
  const abTest = modelAbTestClient();
  return (definition: unknown): unknown =>
    (definition as { name?: string }).name === "ModelAbTest" ? abTest : objectClient(definition);
}

describe("published argument schemas", () => {
  for (const [tool, schema] of Object.entries(ARG_SCHEMAS)) {
    it(`records ${tool}'s strict argument schema`, () => {
      const dir = new URL(`../../docs/contracts/${tool}/`, import.meta.url);
      const file = new URL("args.schema.json", dir);
      const text = `${JSON.stringify(z.toJSONSchema(schema), null, 2)}\n`;
      if (process.env.UPDATE_CONTRACT_FIXTURES === "1") {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, text);
      }
      expect(readFileSync(file, "utf8")).toBe(text);
    });
  }
});

describe("get_model_settings", () => {
  it.each(["fly-machines", "github-actions", "local-docker"] as const)("records the map read on %s", async (backend) => {
    const recorded = await recordExchange("get_model_settings", { args: { backend } }, { scope: "orchestrator:projects", objectClient });
    expect(recorded.response.body.isError).toBeFalsy();
    expect(expectAnswer(recorded, GetModelSettingsAnswerSchema)).toEqual({ backend, settings: MERGE_FIXTURE_MAP });
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify(MERGE_FIXTURE_MAP, null, 2));
    checkExchange("get_model_settings", `ok-${backend}`, recorded);
  });

  it.each(["fly-machines", "github-actions", "local-docker"] as const)("records the baseline map read on %s", async (backend) => {
    const baselineClient = (definition: unknown): unknown =>
      (definition as { name?: string }).name === "ModelSettings"
        ? modelSettingsClient(BASELINE_MODEL_MAP)
        : objectClient(definition);
    const recorded = await recordExchange("get_model_settings", { args: { backend } }, { scope: "orchestrator:projects", objectClient: baselineClient });
    expect(recorded.response.body.isError).toBeFalsy();
    expect(expectAnswer(recorded, GetModelSettingsAnswerSchema)).toEqual({ backend, settings: BASELINE_MODEL_MAP });
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify(BASELINE_MODEL_MAP, null, 2));
    checkExchange("get_model_settings", `baseline-${backend}`, recorded);
  });

  it("records an argument the strict schema refuses", async () => {
    const recorded = await recordExchange("get_model_settings", { args: { backend: "not-a-backend" } }, { scope: "orchestrator:projects", objectClient });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    checkExchange("get_model_settings", "invalid-args", recorded);
  });
});

describe("set_model_settings", () => {
  it("records one save and its per-key results", async () => {
    const recorded = await recordExchange("set_model_settings", {
      args: { backend: "fly-machines", model: ORDINARY_MODEL, entry: { contextTokens: 1000000 } },
    }, { scope: "orchestrator:projects", objectClient });
    expect(recorded.response.body.isError).toBeFalsy();
    expect(expectAnswer(recorded, SetModelSettingsAnswerSchema)).toEqual({
      backend: "fly-machines",
      settings: { ...MERGE_FIXTURE_MAP, [ORDINARY_MODEL]: { contextTokens: 1000000 } },
      results: { contextTokens: { status: "applied" } },
    });
    checkExchange("set_model_settings", "ok", recorded);
  });

  for (const backend of ["fly-machines", "github-actions", "local-docker"] as const) {
    it(`records the provider merge on ${backend}`, async () => {
      const entry = {
        contextTokens: 1000000,
        env: { CLAUDE_CODE_EFFORT_LEVEL: "low" },
        body: { provider: { only: ["cohere/fp8"], allow_fallbacks: true } },
      };
      const recorded = await recordExchange("set_model_settings", {
        args: { backend, model: "test/merge-model", entry },
      }, { scope: "orchestrator:projects", objectClient });
      expect(recorded.response.body.isError).toBeFalsy();
      const answer = expectAnswer(recorded, SetModelSettingsAnswerSchema);
      expect(answer).toMatchObject({
        backend,
        settings: {
          "test/merge-model": entry,
          // The save replaces one entry and keeps the others.
          "test/current-model": MERGE_FIXTURE_MAP["test/current-model"],
        },
      });
      checkExchange("set_model_settings", `provider-merge-${backend}`, recorded);
    });
  }

  it("records an embedded 400 without isError", async () => {
    const recorded = await recordExchange("set_model_settings", {
      args: { backend: "fly-machines", model: "test/invalid", entry: "{" },
    }, { scope: "orchestrator:projects", objectClient });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBeFalsy();
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify({
      status: 400,
      body: { error: "entry JSON text must be valid JSON representing an object or null." },
    }, null, 2));
    expect(expectAnswer(recorded, ModelSetupRefusalSchema)).toEqual({
      refused: { status: 400, error: "entry JSON text must be valid JSON representing an object or null." },
    });
    checkExchange("set_model_settings", "invalid-entry", recorded);
  });

  it("records an argument the strict schema refuses", async () => {
    const recorded = await recordExchange("set_model_settings", {
      args: { backend: "fly-machines", model: "", entry: null },
    }, { scope: "orchestrator:projects", objectClient });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    checkExchange("set_model_settings", "invalid-args", recorded);
  });

  it("records a token without the projects grant as forbidden", async () => {
    const recorded = await recordExchange("set_model_settings", {
      args: { backend: "fly-machines", model: ORDINARY_MODEL, entry: { contextTokens: 1000000 } },
    }, { scope: "orchestrator:read", objectClient });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: set_model_settings requires the admin role" }],
    });
    checkExchange("set_model_settings", "read-scope-refused", recorded);
  });
});

describe("get_ab_test_share", () => {
  it("records the share read", async () => {
    const teamKey = "ABREAD";
    config.upsertMapping(teamKey, makeMapping());
    const recorded = await recordExchange("get_ab_test_share", { args: { teamKey } }, { scope: "orchestrator:projects", objectClient });
    expect(recorded.response.body.isError).toBeFalsy();
    expect(expectAnswer(recorded, AbTestShareAnswerSchema))
      .toEqual({ teamKey, every: 2, stages: { planning: 2, implementation: 2, review: 2 } });
    checkExchange("get_ab_test_share", "ok", recorded);
  });

  it("records an unknown project", async () => {
    const recorded = await recordExchange("get_ab_test_share", { args: { teamKey: "UNKNOWN-AB" } }, { scope: "orchestrator:projects", objectClient });
    expectRefusal(recorded, 404, "mapping-not-found");
    expect(recorded.response.body.content[0].text).toBe("mapping-not-found");
    checkExchange("get_ab_test_share", "mapping-not-found", recorded);
  });

  it("records an argument the strict schema refuses", async () => {
    const recorded = await recordExchange("get_ab_test_share", { args: { teamKey: "ABREAD", extra: true } }, { scope: "orchestrator:projects", objectClient });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    checkExchange("get_ab_test_share", "invalid-args", recorded);
  });
});

describe("set_ab_test_share", () => {
  it("records the share save", async () => {
    const teamKey = "ABWRITE";
    config.upsertMapping(teamKey, makeMapping());
    const recorded = await recordExchange("set_ab_test_share", { args: { teamKey, every: 4 } }, { scope: "orchestrator:projects", objectClient });
    expect(recorded.response.body.isError).toBeFalsy();
    expect(expectAnswer(recorded, AbTestShareAnswerSchema))
      .toEqual({ teamKey, every: 4, stages: { planning: 4, implementation: 4, review: 4 } });
    checkExchange("set_ab_test_share", "ok", recorded);
  });

  it("records a save with a stage", async () => {
    const teamKey = "ABSTAGE";
    config.upsertMapping(teamKey, makeMapping());
    const recorded = await recordExchange("set_ab_test_share", {
      args: { teamKey, every: 4, stage: "review" },
    }, { scope: "orchestrator:projects", objectClient });
    expect(recorded.response.body.isError).toBeFalsy();
    // A fresh object has no project number yet, so `every` stays 2 and only review changes.
    expect(expectAnswer(recorded, AbTestShareAnswerSchema))
      .toEqual({ teamKey, every: 2, stages: { planning: 2, implementation: 2, review: 4 } });
    checkExchange("set_ab_test_share", "ok-stage", recorded);
  });

  it("records an unknown project", async () => {
    const recorded = await recordExchange("set_ab_test_share", { args: { teamKey: "UNKNOWN-AB", every: 3 } }, { scope: "orchestrator:projects", objectClient });
    expectRefusal(recorded, 404, "mapping-not-found");
    expect(recorded.response.body.content[0].text).toBe("mapping-not-found");
    checkExchange("set_ab_test_share", "mapping-not-found", recorded);
  });

  it("answers an embedded 400 without isError when the object refuses the share", async () => {
    const teamKey = "ABREFUSE";
    const error = "Expected a whole number from 2 to 10.";
    config.upsertMapping(teamKey, makeMapping());
    const refusingClient = (definition: unknown): unknown => {
      if ((definition as { name?: string }).name !== "ModelAbTest") return objectClient(definition);
      return {
        getEvery: async () => 2,
        getShares: async () => ({ every: 2, stages: { planning: 2, implementation: 2, review: 2 } }),
        setEvery: async () => { throw new TerminalError(error, { errorCode: 400 }); },
      };
    };
    const recorded = await recordExchange("set_ab_test_share", { args: { teamKey, every: 4 } }, {
      scope: "orchestrator:projects", objectClient: refusingClient,
    });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body).not.toHaveProperty("isError");
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify({ status: 400, body: { error } }, null, 2));
    expect(expectAnswer(recorded, ModelSetupRefusalSchema)).toEqual({ refused: { status: 400, error } });
  });

  it("records an argument the strict schema refuses", async () => {
    const recorded = await recordExchange("set_ab_test_share", { args: { teamKey: "ABWRITE", every: 1 } }, { scope: "orchestrator:projects", objectClient });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    checkExchange("set_ab_test_share", "invalid-args", recorded);
  });

  it("records a token without the projects grant as forbidden", async () => {
    const recorded = await recordExchange("set_ab_test_share", { args: { teamKey: "ABWRITE", every: 4 } }, {
      scope: "orchestrator:read", objectClient,
    });
    expect(recorded.response.body).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: set_ab_test_share requires the admin role" }],
    });
    checkExchange("set_ab_test_share", "read-scope-refused", recorded);
  });
});

describe("get_project_stage_settings", () => {
  it("records the stored stage settings and safe accounts", async () => {
    const teamKey = "STAGEREAD";
    config.upsertMapping(teamKey, makeMapping());
    store.saveAccountProfileRevision({
      profileId: "stage-primary", revision: 1, identity: "PRIVATE PRIMARY", agent: "claude",
      provider: "anthropic", authMode: "anthropic-api-key",
    });
    store.saveAccountProfileRevision({
      profileId: "stage-read", revision: 1, identity: "PRIVATE IDENTITY", agent: "claude",
      provider: "anthropic", authMode: "anthropic-api-key",
    });
    store.setProjectStageConfig(teamKey, {
      version: 1,
      mode: "legacy",
      stages: { implementation: { model: "claude-sonnet-4-6", abTest: true } },
    }, "seed");
    const recorded = await recordExchange("get_project_stage_settings", { args: { teamKey } }, { scope: "orchestrator:projects" });
    expect(recorded.response.body.isError).toBeFalsy();
    expect(expectAnswer(recorded, GetProjectStageSettingsAnswerSchema)).toEqual({
      teamKey,
      agentMode: "legacy",
      revision: 1,
      stages: { implementation: { model: "claude-sonnet-4-6", abTest: true } },
      accounts: [
        { profileId: "stage-primary", agent: "claude", provider: "anthropic", authMode: "anthropic-api-key", status: "active" },
        { profileId: "stage-read", agent: "claude", provider: "anthropic", authMode: "anthropic-api-key", status: "active" },
      ],
    });
    checkExchange("get_project_stage_settings", "ok", recorded);
  });

  it("records an unknown project", async () => {
    const recorded = await recordExchange("get_project_stage_settings", { args: { teamKey: "UNKNOWN-STAGE" } }, { scope: "orchestrator:projects" });
    expectRefusal(recorded, 404, "mapping-not-found");
    expect(recorded.response.body.content[0].text).toBe("mapping-not-found");
    checkExchange("get_project_stage_settings", "mapping-not-found", recorded);
  });

  it("records an argument the strict schema refuses", async () => {
    const recorded = await recordExchange("get_project_stage_settings", { args: { teamKey: "STAGEREAD", extra: true } }, { scope: "orchestrator:projects" });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    checkExchange("get_project_stage_settings", "invalid-args", recorded);
  });

  it("records a token without the projects grant as forbidden", async () => {
    const recorded = await recordExchange("get_project_stage_settings", { args: { teamKey: "STAGEREAD" } }, {
      scope: "orchestrator:read",
    });
    expect(recorded.response.body).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: get_project_stage_settings requires the admin role" }],
    });
    checkExchange("get_project_stage_settings", "read-scope-refused", recorded);
  });
});

describe("get_chatgpt_plan_status", () => {
  const TOOL = "get_chatgpt_plan_status";

  function seedChatGptPlan(): void {
    store.saveAccountProfileRevision({
      profileId: "chatgpt-plan", revision: 1, identity: "ChatGPT plan", agent: "codex",
      provider: "openai", authMode: "codex-subscription",
    });
  }

  it("records a plan account with no record", async () => {
    seedChatGptPlan();
    const recorded = await recordExchange(TOOL, { args: { profileId: "chatgpt-plan" } }, {
      scope: "orchestrator:projects",
      objectClient: (definition, key) => {
        expect((definition as { name?: string }).name).toBe("ChatGptPlanAccount");
        expect(key).toBe("chatgpt-plan");
        return { lastOutcome: async () => null };
      },
    });
    expect(recorded.response.body.isError).toBeFalsy();
    const expected = { connected: false, email: null, secondsLeft: null, lastRefresh: "never run" };
    expect(expectAnswer(recorded, ChatGptPlanStatusAnswerSchema)).toEqual(expected);
    expect(JSON.parse(recorded.response.body.content[0].text)).toEqual(expected);
    checkExchange(TOOL, "ok-not-connected", recorded);
  });

  it("accepts a connected state, an expired one included", () => {
    const connected = { connected: true, email: "a@example.com", secondsLeft: -60, lastRefresh: "reauth_required" };
    expect(ChatGptPlanStatusAnswerSchema.parse(connected)).toEqual(connected);
  });

  it("records an unknown profile", async () => {
    const recorded = await recordExchange(TOOL, { args: { profileId: "unknown-plan" } }, { scope: "orchestrator:projects" });
    expectRefusal(recorded, 404, "account-profile-not-found");
    expect(recorded.response.body.content[0].text).toBe("account-profile-not-found");
    checkExchange(TOOL, "profile-not-found", recorded);
  });

  it("records a profile of another auth mode", async () => {
    store.saveAccountProfileRevision({
      profileId: "claude-key", revision: 1, identity: "Claude key", agent: "claude",
      provider: "anthropic", authMode: "anthropic-api-key",
    });
    const recorded = await recordExchange(TOOL, { args: { profileId: "claude-key" } }, { scope: "orchestrator:projects" });
    expectRefusal(recorded, 400, "not-a-chatgpt-plan-account");
    expect(recorded.response.body.content[0].text).toBe("not-a-chatgpt-plan-account");
    checkExchange(TOOL, "not-a-chatgpt-plan-account", recorded);
  });

  it.each([
    ["an extra", { profileId: "chatgpt-plan", extra: true }],
    ["a missing", {}],
  ])("refuses %s argument with the strict schema", async (label, args) => {
    const recorded = await recordExchange(TOOL, { args }, { scope: "orchestrator:projects" });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    if (label === "an extra") checkExchange(TOOL, "invalid-args", recorded);
  });

  it("records a token without the projects grant as forbidden", async () => {
    seedChatGptPlan();
    const recorded = await recordExchange(TOOL, { args: { profileId: "chatgpt-plan" } }, { scope: "orchestrator:read" });
    expect(recorded.response.body).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: get_chatgpt_plan_status requires the admin role" }],
    });
    checkExchange(TOOL, "read-scope-refused", recorded);
  });
});

describe("add_model_account", () => {
  const TOOL = "add_model_account";
  // The control plane replays this request.
  const PLAN_ARGS = {
    profileId: "chatgpt-plan", identity: "ChatGPT plan", agent: "codex", provider: "openai", authMode: "codex-subscription",
  };
  const record = (args: Record<string, unknown>, scope = "orchestrator:projects") =>
    recordExchange(TOOL, { args }, { scope });

  it("records a ChatGPT plan account created by a projects token", async () => {
    const recorded = await record(PLAN_ARGS);
    expect(recorded.response.body.isError).toBeFalsy();
    const answer = expectAnswer(recorded, AddModelAccountAnswerSchema);
    expect(answer).toMatchObject({ ...PLAN_ARGS, profileStatus: "active" });
    // The schema lets the fields a caller does not use pass through.
    expect(AddModelAccountAnswerSchema.parse(answer)).toEqual(answer);
    expect(answer).toHaveProperty("revision");
    expect(answer).toHaveProperty("account");
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify(answer));
    expect(store.getAccountProfile(PLAN_ARGS.profileId)).toEqual({ ...PLAN_ARGS, revision: 1, status: "active" });
    checkExchange(TOOL, "ok", recorded);
  });

  it("records a second call with the same profile id", async () => {
    await record(PLAN_ARGS);
    const recorded = await record(PLAN_ARGS);
    const error = "account profile already exists; PATCH it to append a revision";
    expectRefusal(recorded, 409, error);
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify({ status: 409, body: { error } }));
    checkExchange(TOOL, "already-exists", recorded);
  });

  it("records an unsupported agent, provider and authentication combination", async () => {
    const recorded = await record({
      profileId: "wrong-plan", identity: "ChatGPT plan", agent: "claude", provider: "anthropic", authMode: "codex-subscription",
    });
    const error = "profile agent/provider/authentication combination is unsupported";
    expectRefusal(recorded, 400, error);
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify({ status: 400, body: { error } }));
    expect(store.listAccountProfiles()).toEqual([]);
    checkExchange(TOOL, "unsupported-combination", recorded);
  });

  it("records an argument the strict schema refuses", async () => {
    const recorded = await record({ ...PLAN_ARGS, credentialRef: "model-account:chatgpt-plan" });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    expect(store.listAccountProfiles()).toEqual([]);
    checkExchange(TOOL, "invalid-args", recorded);
  });

  it("records a token without the projects grant as forbidden", async () => {
    const recorded = await record(PLAN_ARGS, "orchestrator:read");
    expect(recorded.response.body).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: add_model_account requires the admin role" }],
    });
    expect(store.listAccountProfiles()).toEqual([]);
    checkExchange(TOOL, "read-scope-refused", recorded);
  });
});

describe("update_model_account", () => {
  const TOOL = "update_model_account";
  const SEED = {
    profileId: "chatgpt-plan", identity: "ChatGPT plan", agent: "codex", provider: "openai", authMode: "codex-subscription",
  } as const;
  const SEEDED_HEAD = { ...SEED, revision: 1, status: "active" };
  const record = (args: Record<string, unknown>, scope = "orchestrator:projects") =>
    recordExchange(TOOL, { args }, { scope });

  beforeEach(() => {
    store.saveAccountProfileRevision({ ...SEED, revision: 1 });
  });

  it("records a rename and archive by a projects token", async () => {
    const args = { profileId: SEED.profileId, identity: "Retired ChatGPT plan", status: "archived" };
    const recorded = await record(args);
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBeFalsy();
    const answer = expectAnswer(recorded, AddModelAccountAnswerSchema);
    expect(answer).toMatchObject({ ...SEED, identity: args.identity, revision: 2, profileStatus: "archived" });
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify(answer));
    expect(store.getAccountProfile(SEED.profileId)).toEqual({ ...SEEDED_HEAD, identity: args.identity, revision: 2, status: "archived" });
    checkExchange(TOOL, "ok", recorded);
  });

  it("records an unknown profile", async () => {
    const recorded = await record({ profileId: "unknown-account", status: "archived" });
    const error = "account profile not found";
    expectRefusal(recorded, 404, error);
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify({ status: 404, body: { error } }));
    checkExchange(TOOL, "profile-not-found", recorded);
  });

  it("records the store's refusal of an empty identity", async () => {
    const recorded = await record({ profileId: SEED.profileId, identity: "" });
    const error = "profile identity must be a non-empty string";
    expectRefusal(recorded, 400, error);
    expect(store.getAccountProfile(SEED.profileId)).toEqual(SEEDED_HEAD);
    checkExchange(TOOL, "invalid-identity", recorded);
  });

  it("records an argument the strict schema refuses", async () => {
    const recorded = await record({ profileId: SEED.profileId, status: "archived", credentialRef: "model-account:chatgpt-plan" });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    expect(store.getAccountProfile(SEED.profileId)).toEqual(SEEDED_HEAD);
    checkExchange(TOOL, "invalid-args", recorded);
  });

  it("records a token without the projects grant as forbidden", async () => {
    const recorded = await record({ profileId: SEED.profileId, status: "archived" }, "orchestrator:read");
    expect(recorded.response.body).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: update_model_account requires the admin role" }],
    });
    expect(store.getAccountProfile(SEED.profileId)).toEqual(SEEDED_HEAD);
    checkExchange(TOOL, "read-scope-refused", recorded);
  });
});

describe("delete_model_account", () => {
  const TOOL = "delete_model_account";
  const record = (args: Record<string, unknown>, scope = "orchestrator:projects") =>
    recordExchange(TOOL, { args }, { scope });

  function seedAccount(profileId: string, status: "active" | "archived" = "active"): void {
    store.saveAccountProfileRevision({
      profileId, revision: 1, identity: `${profileId} identity`, agent: "claude",
      provider: "anthropic", authMode: "anthropic-api-key",
    });
    if (status === "archived") store.retireAccountProfile(profileId, "archived");
  }

  it("records the delete of an archived, never-used account", async () => {
    seedAccount("delete-ok", "archived");
    const recorded = await record({ profileId: "delete-ok" });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBeFalsy();
    const answer = expectAnswer(recorded, DeleteModelAccountAnswerSchema);
    expect(answer).toEqual({ profileId: "delete-ok", deleted: true });
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify(answer));
    expect(store.getAccountProfile("delete-ok")).toBeNull();
    checkExchange(TOOL, "ok", recorded);
  });

  it("records an unknown profile", async () => {
    const recorded = await record({ profileId: "delete-missing" });
    const error = "account profile not found";
    expectRefusal(recorded, 404, error);
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify({ status: 404, body: { error } }));
    checkExchange(TOOL, "profile-not-found", recorded);
  });

  it("records an active account, which stays", async () => {
    seedAccount("delete-active");
    const recorded = await record({ profileId: "delete-active" });
    const error = "only an archived account can be deleted";
    expectRefusal(recorded, 409, error);
    expect(store.getAccountProfile("delete-active")).toMatchObject({ profileId: "delete-active", status: "active" });
    checkExchange(TOOL, "not-archived", recorded);
  });

  it("records an archived account a stage setting names", async () => {
    seedAccount("delete-in-use");
    store.setProjectStageConfig("DELETE", {
      version: 1, mode: "legacy", stages: { implementation: { accountProfileId: "delete-in-use" } },
    }, "seed");
    store.retireAccountProfile("delete-in-use", "archived");
    const recorded = await record({ profileId: "delete-in-use" });
    const error = "the account was used and cannot be deleted; keep it archived";
    expectRefusal(recorded, 409, error);
    expect(store.getAccountProfile("delete-in-use")).toMatchObject({ profileId: "delete-in-use", status: "archived" });
    checkExchange(TOOL, "in-use", recorded);
  });

  it("records an argument the strict schema refuses", async () => {
    seedAccount("delete-invalid", "archived");
    const recorded = await record({ profileId: "delete-invalid", force: true });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    expect(store.getAccountProfile("delete-invalid")).toMatchObject({ status: "archived" });
    checkExchange(TOOL, "invalid-args", recorded);
  });

  it("records a token without the projects grant as forbidden", async () => {
    seedAccount("delete-refused", "archived");
    const recorded = await record({ profileId: "delete-refused" }, "orchestrator:read");
    expect(recorded.response.body).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: delete_model_account requires the admin role" }],
    });
    expect(store.getAccountProfile("delete-refused")).toMatchObject({ status: "archived" });
    checkExchange(TOOL, "read-scope-refused", recorded);
  });
});

describe("set_project_stage", () => {
  it("records a stage overlay in legacy mode with a pinned revision id and time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T);
    const teamKey = "STAGEWRITE";
    config.upsertMapping(teamKey, makeMapping());
    const args = {
      teamKey, stage: "implementation", agent: "claude", provider: "anthropic",
      model: "claude-sonnet-4-6", invocationTimeoutMs: 60000,
    };
    const recorded = await recordExchange("set_project_stage", { args }, { scope: "orchestrator:projects" });
    expect(recorded.response.body.isError).toBeFalsy();
    expect(expectAnswer(recorded, SetProjectStageAnswerSchema)).toEqual({
      projectKey: teamKey,
      enabled: false,
      mode: "legacy",
      stages: { implementation: {
        agent: "claude", provider: "anthropic", model: "claude-sonnet-4-6", invocationTimeoutMs: 60000,
      } },
      abTestStages: ["implementation", "planning", "review"],
      revision: 1,
      configRevisionId: CONFIG_REVISION_ID,
      updatedAt: T,
    });
    checkExchange("set_project_stage", "ok", recorded);
  });

  it("records a 400 from the project config action", async () => {
    const teamKey = "STAGEWRITE";
    config.upsertMapping(teamKey, makeMapping());
    const recorded = await recordExchange("set_project_stage", {
      args: { teamKey, stage: "implementation", model: "" },
    }, { scope: "orchestrator:projects" });
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify({
      status: 400,
      body: { error: "stages.implementation.model is malformed" },
    }));
    expect(expectAnswer(recorded, ModelSetupRefusalSchema)).toEqual({
      refused: { status: 400, error: "stages.implementation.model is malformed" },
    });
    checkExchange("set_project_stage", "refused", recorded);
  });

  it("records an argument the strict schema refuses", async () => {
    const recorded = await recordExchange("set_project_stage", { args: { teamKey: "STAGEWRITE", stage: "unknown" } }, { scope: "orchestrator:projects" });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    checkExchange("set_project_stage", "invalid-args", recorded);
  });

  it("records a token without the projects grant as forbidden", async () => {
    const recorded = await recordExchange("set_project_stage", {
      args: { teamKey: "STAGEWRITE", stage: "implementation" },
    }, { scope: "orchestrator:read" });
    expect(recorded.response.body).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: set_project_stage requires the admin role" }],
    });
    checkExchange("set_project_stage", "read-scope-refused", recorded);
  });
});

describe("BuildDown baseline recordings", () => {
  const STAGE_TIMEOUT = 5_400_000;

  it("records the eight exchanges of the adopted OpenRouter baseline in one database", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T);
    // No defaults row and no project config: stage defaults are off and the project is legacy.
    seedBaselineProject([BASELINE_PROFILES.openrouterClaude, BASELINE_PROFILES.openrouterCodex]);

    // 1. The read the control plane makes before it saves a stage.
    const read = await recordExchange("get_project_stage_settings", { args: { teamKey: "BASE" } }, { scope: "orchestrator:projects" });
    expect(read.response.body.isError).toBeFalsy();
    expect(expectAnswer(read, GetProjectStageSettingsAnswerSchema)).toEqual({
      teamKey: "BASE",
      agentMode: "legacy",
      revision: null,
      accounts: [
        { profileId: "adopted-env-openrouter-claude", agent: "claude", provider: "openrouter", authMode: "openrouter-api-key", status: "active" },
        { profileId: "adopted-env-openrouter-codex", agent: "codex", provider: "openrouter", authMode: "openrouter-api-key", status: "active" },
      ],
    });
    checkExchange("get_project_stage_settings", "baseline-openrouter", read);

    // The read above loaded every module that draws a UUID at import; give this case its own sequence.
    revisionIds.push(...BASELINE_REVISION_IDS);

    // 2-4. One stage save each; a legacy save overlays the stage and keeps the earlier ones.
    const stages = [
      { stage: "planning", selection: {
        agent: "claude", provider: "openrouter", model: "anthropic/claude-opus-5.5",
        accountProfileId: "adopted-env-openrouter-claude",
        fallbackAccountProfileId: "adopted-env-openrouter-codex", fallbackModel: "openai/gpt-6.1-sol",
        abTest: true, invocationTimeoutMs: STAGE_TIMEOUT,
      } },
      { stage: "implementation", selection: {
        agent: "claude", provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1017",
        accountProfileId: "adopted-env-openrouter-claude",
        fallbackAccountProfileId: "adopted-env-openrouter-claude", fallbackModel: "anthropic/claude-sonnet-5.6",
        abTest: true, invocationTimeoutMs: STAGE_TIMEOUT,
      } },
      { stage: "review", selection: {
        agent: "codex", provider: "openrouter", model: "openai/gpt-6.1-sol",
        accountProfileId: "adopted-env-openrouter-codex",
        fallbackAccountProfileId: "adopted-env-openrouter-claude", fallbackModel: "anthropic/claude-sonnet-5.6",
        abTest: true, invocationTimeoutMs: STAGE_TIMEOUT,
      } },
    ] as const;
    const accumulated: Record<string, Record<string, unknown>> = {};
    for (const [index, { stage, selection }] of stages.entries()) {
      accumulated[stage] = selection;
      const recorded = await recordExchange("set_project_stage", {
        args: { teamKey: "BASE", stage, ...selection },
      }, { scope: "orchestrator:projects" });
      expect(recorded.response.body.isError).toBeFalsy();
      expect(expectAnswer(recorded, SetProjectStageAnswerSchema)).toEqual({
        projectKey: "BASE",
        enabled: false,
        mode: "legacy",
        stages: structuredClone(accumulated),
        abTestStages: ["implementation", "planning", "review"],
        revision: index + 1,
        configRevisionId: BASELINE_REVISION_IDS[index],
        updatedAt: T,
      });
      checkExchange("set_project_stage", `baseline-${stage}`, recorded);
    }

    // 5. The project turns configured, which writes the defaults row and then the mode row.
    const mode = await recordExchange("set_project_agent_mode", {
      args: { teamKey: "BASE", mode: "configured" },
    }, { scope: "orchestrator:projects" });
    expect(mode.response.status).toBe(200);
    expect(mode.response.body.isError).toBeFalsy();
    expect(JSON.parse(mode.response.body.content[0].text)).toEqual({ teamKey: "BASE", agentMode: "configured" });
    expect(revisionIds).toEqual([]);
    checkExchange("set_project_agent_mode", "baseline", mode);

    // 6. One A/B object for the three saves, so each answer shows the stages the earlier ones set.
    const shareClient = sharedAbTestClient();
    const expectedShares = {
      planning: { every: 2, stages: { planning: 10, implementation: 2, review: 2 } },
      implementation: { every: 2, stages: { planning: 10, implementation: 10, review: 2 } },
      review: { every: 2, stages: { planning: 10, implementation: 10, review: 10 } },
    };
    for (const stage of ["planning", "implementation", "review"] as const) {
      const recorded = await recordExchange("set_ab_test_share", {
        args: { teamKey: "BASE", every: 10, stage },
      }, { scope: "orchestrator:projects", objectClient: shareClient });
      expect(recorded.response.body.isError).toBeFalsy();
      expect(expectAnswer(recorded, AbTestShareAnswerSchema)).toEqual({ teamKey: "BASE", ...expectedShares[stage] });
      checkExchange("set_ab_test_share", `baseline-${stage}`, recorded);
    }
  });

  it("records the baseline read with the adopted Claude plan", async () => {
    seedBaselineProject([
      BASELINE_PROFILES.openrouterClaude, BASELINE_PROFILES.openrouterCodex, BASELINE_PROFILES.claudeSubscription,
    ]);
    const recorded = await recordExchange("get_project_stage_settings", { args: { teamKey: "BASE" } }, { scope: "orchestrator:projects" });
    expect(recorded.response.body.isError).toBeFalsy();
    expect(expectAnswer(recorded, GetProjectStageSettingsAnswerSchema)).toEqual({
      teamKey: "BASE",
      agentMode: "legacy",
      revision: null,
      accounts: [
        { profileId: "adopted-env-claude-subscription", agent: "claude", provider: "anthropic", authMode: "claude-subscription", status: "active" },
        { profileId: "adopted-env-openrouter-claude", agent: "claude", provider: "openrouter", authMode: "openrouter-api-key", status: "active" },
        { profileId: "adopted-env-openrouter-codex", agent: "codex", provider: "openrouter", authMode: "openrouter-api-key", status: "active" },
      ],
    });
    checkExchange("get_project_stage_settings", "baseline-claude-plan", recorded);
  });

  it("records the baseline read with both subscription plans", async () => {
    seedBaselineProject([
      BASELINE_PROFILES.openrouterClaude, BASELINE_PROFILES.openrouterCodex,
      BASELINE_PROFILES.claudeSubscription, BASELINE_PROFILES.chatgptPlan,
    ]);
    const recorded = await recordExchange("get_project_stage_settings", { args: { teamKey: "BASE" } }, { scope: "orchestrator:projects" });
    expect(recorded.response.body.isError).toBeFalsy();
    expect(expectAnswer(recorded, GetProjectStageSettingsAnswerSchema)).toEqual({
      teamKey: "BASE",
      agentMode: "legacy",
      revision: null,
      accounts: [
        { profileId: "adopted-env-claude-subscription", agent: "claude", provider: "anthropic", authMode: "claude-subscription", status: "active" },
        { profileId: "adopted-env-openrouter-claude", agent: "claude", provider: "openrouter", authMode: "openrouter-api-key", status: "active" },
        { profileId: "adopted-env-openrouter-codex", agent: "codex", provider: "openrouter", authMode: "openrouter-api-key", status: "active" },
        { profileId: "customer-chatgpt-plan", agent: "codex", provider: "openai", authMode: "codex-subscription", status: "active" },
      ],
    });
    checkExchange("get_project_stage_settings", "baseline-both-plans", recorded);
  });
});
