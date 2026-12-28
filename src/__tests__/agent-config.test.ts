import { accountCombinations } from "./helpers/account-combinations.js";
import { describe, expect, it } from "vitest";
import {
  describeInvocationLimit,
  projectSetsOwnStages,
  StageAccountError,
  resolveStageAgentConfig,
  stagesUnderTest,
  type AccountProfile,
  type StageAgentConfigurationV1,
} from "../agent-config.js";
import { copyAccountFallbacks } from "../run-config.js";

const orchestratorDefaults: StageAgentConfigurationV1 = {
  version: 1,
  mode: "configured",
  stages: {
    planning: {
      agent: "claude",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      accountProfileId: "claude-api",
      invocationTimeoutMs: 300_000,
    },
    implementation: {
      agent: "codex",
      provider: "openai",
      model: "gpt-5.5-codex",
      accountProfileId: "openai-api",
      invocationTimeoutMs: 900_000,
    },
    review: {
      agent: "claude",
      provider: "bedrock",
      model: "anthropic.claude-sonnet-5-5-v1:0",
      accountProfileId: "claude-bedrock",
      invocationTimeoutMs: 240_000,
    },
  },
};

const accountProfiles: AccountProfile[] = [
  {
    id: "claude-api",
    identity: "Claude API profile",
    revision: 1,
    agent: "claude",
    provider: "anthropic",
    authMode: "anthropic-api-key",
  },
  {
    id: "claude-subscription",
    identity: "Claude subscription profile",
    revision: 5,
    agent: "claude",
    provider: "anthropic",
    authMode: "claude-subscription",
  },
  {
    id: "claude-bedrock",
    identity: "Claude Bedrock profile",
    revision: 2,
    agent: "claude",
    provider: "bedrock",
    authMode: "bedrock",
  },
  {
    id: "openai-api",
    identity: "OpenAI API profile",
    revision: 3,
    agent: "codex",
    provider: "openai",
    authMode: "openai-api-key",
  },
  {
    id: "openai-subscription",
    identity: "OpenAI subscription profile",
    revision: 4,
    agent: "codex",
    provider: "openai",
    authMode: "codex-subscription",
  },
];

function configuredProject(stages: StageAgentConfigurationV1["stages"] = {}): StageAgentConfigurationV1 {
  return { version: 1, mode: "configured", stages };
}

function expectError(fn: () => unknown, message: string | RegExp): void {
  expect(fn).toThrow(message);
}

function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(Error);
    return err as Error;
  }
  throw new Error("Expected function to throw");
}

describe("resolveStageAgentConfig", () => {
  it.each(accountCombinations)("resolve combination $agent/$provider/$authMode: $permitted", ({ permitted, ...combo }) => {
    const defaults = structuredClone(orchestratorDefaults);
    defaults.stages!.planning = { ...defaults.stages!.planning!, agent: combo.agent, provider: combo.provider };
    const profiles = accountProfiles.map(profile => profile.id === "claude-api" ? { ...profile, ...combo } : profile);
    const resolve = () => resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig: configuredProject(), accountProfiles: profiles });
    if (permitted) expect(resolve().mode).toBe("configured");
    else expect(resolve).toThrow(/unsupported .* provider\/authentication combination/);
  });

  it("returns explicit legacy mode when project configuration is absent or legacy", () => {
    expect(
      resolveStageAgentConfig({
        orchestratorDefaults,
        projectConfig: null,
        accountProfiles,
      }),
    ).toEqual({ mode: "legacy" });

    expect(
      resolveStageAgentConfig({
        orchestratorDefaults,
        projectConfig: { version: 1, mode: "legacy", stages: { implementation: { model: "" } } },
        accountProfiles,
      }),
    ).toEqual({ mode: "legacy" });

    expect(
      resolveStageAgentConfig({
        orchestratorDefaults: { ...orchestratorDefaults, version: 2 as 1 },
        projectConfig: { version: 1, mode: "legacy" },
        accountProfiles,
      }),
    ).toEqual({ mode: "legacy" });
  });

  it("resolves defaults and lets a project override only the model", () => {
    const result = resolveStageAgentConfig({
      orchestratorDefaults,
      projectConfig: configuredProject({ implementation: { model: "gpt-5.6-codex" } }),
      accountProfiles,
    });

    expect(result.mode).toBe("configured");
    if (result.mode !== "configured") return;
    expect(result.stages.implementation).toEqual({
      agent: "codex",
      provider: "openai",
      model: "gpt-5.6-codex",
      accountProfileId: "openai-api",
      invocationTimeoutMs: 900_000,
    });
    expect(result.sources.implementation).toEqual({
      agent: "orchestrator-default",
      provider: "orchestrator-default",
      model: "project",
      accountProfileId: "orchestrator-default",
      invocationTimeoutMs: "orchestrator-default",
    });
  });

  it("treats a null override as cleared and restores inheritance", () => {
    const result = resolveStageAgentConfig({
      orchestratorDefaults,
      projectConfig: configuredProject({ implementation: { model: null } }),
      accountProfiles,
    });

    expect(result.mode).toBe("configured");
    if (result.mode !== "configured") return;
    expect(result.stages.implementation.model).toBe("gpt-5.5-codex");
    expect(result.sources.implementation.model).toBe("orchestrator-default");
  });

  it("projects account metadata without credential or session fields", () => {
    const result = resolveStageAgentConfig({
      orchestratorDefaults,
      projectConfig: configuredProject({ implementation: { accountProfileId: "openai-secret-bearing" } }),
      accountProfiles: [
        ...accountProfiles,
        {
          id: "openai-secret-bearing",
          identity: "OpenAI projected profile",
          revision: 1,
          agent: "codex",
          provider: "openai",
          authMode: "openai-api-key",
          apiKey: "sk-must-not-project",
        } as AccountProfile,
      ],
    });

    expect(result.mode).toBe("configured");
    if (result.mode !== "configured") return;
    expect(result.profiles.implementation).toEqual({
      id: "openai-secret-bearing",
      identity: "OpenAI projected profile",
      revision: 1,
      agent: "codex",
      provider: "openai",
      authMode: "openai-api-key",
    });
    expect(JSON.stringify(result)).not.toContain("sk-must-not-project");
  });

  it("supports explicit Claude subscription profiles for configured stages", () => {
    const result = resolveStageAgentConfig({
      orchestratorDefaults,
      projectConfig: configuredProject({ planning: { accountProfileId: "claude-subscription" } }),
      accountProfiles,
    });

    expect(result.mode).toBe("configured");
    if (result.mode !== "configured") return;
    expect(result.profiles.planning).toMatchObject({
      id: "claude-subscription",
      agent: "claude",
      provider: "anthropic",
      authMode: "claude-subscription",
    });
  });

  it("distinguishes Claude native turn limits from Codex elapsed time", () => {
    expect(describeInvocationLimit({ agent: "claude", invocationTimeoutMs: 100_000 })).toContain(
      "Claude native turn limits remain separate",
    );
    expect(describeInvocationLimit({ agent: "codex", invocationTimeoutMs: 100_000 })).toContain(
      "Codex is bounded by elapsed time",
    );
    expect(describeInvocationLimit({ agent: "codex", invocationTimeoutMs: 100_000 })).toContain(
      "existing AI-Implement loop iteration cap",
    );
  });

  it("bounds invocation time by the remaining job deadline", () => {
    const result = resolveStageAgentConfig({
      orchestratorDefaults,
      projectConfig: configuredProject(),
      accountProfiles,
      remainingJobMs: 120_000,
    });

    expect(result.mode).toBe("configured");
    if (result.mode !== "configured") return;
    expect(result.stages.implementation.invocationTimeoutMs).toBe(120_000);
    expect(result.sources.implementation.invocationTimeoutMs).toBe("job-deadline");
  });

  it("rejects unknown versions, stages, and selection fields", () => {
    expectError(
      () =>
        resolveStageAgentConfig({
          orchestratorDefaults: { ...orchestratorDefaults, version: 2 as 1 },
          projectConfig: configuredProject(),
          accountProfiles,
        }),
      /unsupported version/,
    );

    expectError(
      () =>
        resolveStageAgentConfig({
          orchestratorDefaults,
          projectConfig: { version: 1, mode: "configured", stages: { bogus: {} } } as unknown as StageAgentConfigurationV1,
          accountProfiles,
        }),
      /unknown key/,
    );

    expectError(
      () =>
        resolveStageAgentConfig({
          orchestratorDefaults,
          projectConfig: configuredProject({ implementation: { temperature: 0 } as unknown as never }),
          accountProfiles,
        }),
      /unknown key/,
    );
  });

  it("rejects incomplete and malformed selections", () => {
    expectError(
      () =>
        resolveStageAgentConfig({
          orchestratorDefaults: {
            version: 1,
            mode: "configured",
            stages: {
              ...orchestratorDefaults.stages,
              implementation: { ...orchestratorDefaults.stages?.implementation, model: undefined },
            },
          },
          projectConfig: configuredProject(),
          accountProfiles,
        }),
      /implementation.model is required/,
    );

    expectError(
      () =>
        resolveStageAgentConfig({
          orchestratorDefaults,
          projectConfig: configuredProject({ implementation: { invocationTimeoutMs: 0 } }),
          accountProfiles,
        }),
      /positive integer/,
    );

    const err = captureError(() =>
      resolveStageAgentConfig({
        orchestratorDefaults,
        projectConfig: configuredProject({ implementation: { agent: "sk-secret-agent" as "codex" } }),
        accountProfiles,
      }),
    );
    expect(err.message).toBe("implementation.agent is unsupported");
    expect(err.message).not.toContain("sk-secret-agent");
  });

  it("rejects incompatible fields and project accounts", () => {
    expectError(
      () =>
        resolveStageAgentConfig({
          orchestratorDefaults,
          projectConfig: configuredProject({ implementation: { provider: "anthropic" } }),
          accountProfiles,
        }),
      /provider does not match/,
    );

    expect(() => resolveStageAgentConfig({
      orchestratorDefaults,
      projectConfig: configuredProject({ implementation: { accountProfileId: "claude-api" } }),
      accountProfiles,
    })).toThrow(StageAccountError);
  });

  it("rejects unknown project profiles and disabled defaults", () => {
    expect(() => resolveStageAgentConfig({
      orchestratorDefaults,
      projectConfig: configuredProject({ implementation: { accountProfileId: "missing" } }),
      accountProfiles,
    })).toThrow(StageAccountError);

    expectError(
      () =>
        resolveStageAgentConfig({
          orchestratorDefaults,
          projectConfig: configuredProject(),
          accountProfiles: accountProfiles.map((profile) =>
            profile.id === "openai-api" ? { ...profile, disabled: true } : profile,
          ),
        }),
      /disabled/,
    );
  });

  it("rejects malformed profile metadata and duplicate profile ids", () => {
    expectError(
      () =>
        resolveStageAgentConfig({
          orchestratorDefaults,
          projectConfig: configuredProject(),
          accountProfiles: accountProfiles.map((profile) =>
            profile.id === "openai-api" ? { ...profile, revision: 0 } : profile,
          ),
        }),
      /revision must be a positive integer/,
    );

    expectError(
      () =>
        resolveStageAgentConfig({
          orchestratorDefaults,
          projectConfig: configuredProject(),
          accountProfiles: accountProfiles.map((profile) =>
            profile.id === "openai-api" ? { ...profile, identity: "   " } : profile,
          ),
        }),
      /identity must be a non-empty string/,
    );

    expectError(
      () =>
        resolveStageAgentConfig({
          orchestratorDefaults,
          projectConfig: configuredProject(),
          accountProfiles: [...accountProfiles, { ...accountProfiles[0] }],
        }),
      /id must be unique/,
    );
  });

  it("does not echo unknown field names when rejecting strict configuration objects", () => {
    const err = captureError(() =>
      resolveStageAgentConfig({
        orchestratorDefaults,
        projectConfig: configuredProject({ implementation: { "sk-secret-field": "x" } as unknown as never }),
        accountProfiles,
      }),
    );

    expect(err.message).toBe("projectConfig.stages.implementation contains unknown key(s)");
    expect(err.message).not.toContain("sk-secret-field");
  });
});

describe("fallback models", () => {
  it.each([
    { provider: "anthropic" },
    { provider: "bedrock", accountProfileId: "claude-bedrock" },
    { accountProfileId: "claude-api" },
    { accountProfileId: "claude-subscription" },
  ] as const)("does not inherit a fallback for project provider or account overrides: %j", patch => {
    const defaults = structuredClone(orchestratorDefaults);
    defaults.stages!.planning!.fallbackModel = "backup";
    for (const fallbackModel of [undefined, null]) {
      const result = resolveStageAgentConfig({ orchestratorDefaults: defaults,
        projectConfig: configuredProject({ planning: { ...patch, fallbackModel } }), accountProfiles });
      if (result.mode !== "configured") throw new Error("expected configured");
      expect(result.fallbackModels).toEqual({});
      expect(result.fallbackModelSources).toEqual({});
    }
  });

  it.each([{ provider: "anthropic" }, { accountProfileId: "claude-api" }] as const)("uses an explicit project fallback with an override: %j", patch => {
    const defaults = structuredClone(orchestratorDefaults);
    defaults.stages!.planning!.fallbackModel = "backup";
    const result = resolveStageAgentConfig({ orchestratorDefaults: defaults,
      projectConfig: configuredProject({ planning: { ...patch, fallbackModel: "project-backup" } }), accountProfiles });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.fallbackModels).toEqual({ planning: "project-backup" });
    expect(result.fallbackModelSources).toEqual({ planning: "project" });
  });

  it.each([{}, { model: "project-model" }] as const)("inherits the default fallback without provider or account overrides: %j", patch => {
    const defaults = structuredClone(orchestratorDefaults);
    defaults.stages!.planning!.fallbackModel = "backup";
    const result = resolveStageAgentConfig({ orchestratorDefaults: defaults,
      projectConfig: configuredProject({ planning: patch }), accountProfiles });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.fallbackModels).toEqual({ planning: "backup" });
    expect(result.fallbackModelSources).toEqual({ planning: "orchestrator-default" });
  });

  it("inherits, overrides and restores inheritance without changing selection keys", () => {
    const defaults = structuredClone(orchestratorDefaults);
    defaults.stages!.planning!.fallbackModel = "backup";
    for (const [patch, expected, source] of [
      [{}, "backup", "orchestrator-default"],
      [{ fallbackModel: "project-backup" }, "project-backup", "project"],
      [{ fallbackModel: null }, "backup", "orchestrator-default"],
    ] as const) {
      const result = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig: configuredProject({ planning: patch }), accountProfiles });
      if (result.mode !== "configured") throw new Error("expected configured");
      expect(result.fallbackModels).toEqual({ planning: expected });
      expect(result.fallbackModelSources).toEqual({ planning: source });
      expect(Object.keys(result.stages.planning)).toHaveLength(5);
      expect(Object.keys(result.sources.planning)).toHaveLength(5);
    }
    const result = resolveStageAgentConfig({ orchestratorDefaults, projectConfig: configuredProject(), accountProfiles });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.fallbackModels).toEqual({});
  });

  it("rejects inherited collisions with a project primary model", () => {
    const defaults = structuredClone(orchestratorDefaults);
    defaults.stages!.planning!.fallbackModel = "backup";
    expect(() => resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig: configuredProject({ planning: { model: "backup" } }), accountProfiles })).toThrow(/planning.*fallbackModel/);
  });

  it("drops redundant fallback metadata only while an account list is active", () => {
    const defaults = structuredClone(orchestratorDefaults);
    defaults.stages!.planning!.accounts = [{ accountProfileId: "claude-api", model: "backup" }, { accountProfileId: "claude-bedrock", model: "other" }];
    defaults.stages!.planning!.fallbackModel = "backup";
    const result = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig: configuredProject(), accountProfiles });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.fallbackModels).toEqual({});
    expect(result.fallbackModelSources).toEqual({});
    expect(() => resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig: configuredProject({ planning: { accountProfileId: "claude-api", fallbackModel: "backup" } }), accountProfiles })).toThrow("planning.fallbackModel must differ from model");
  });
});

describe("ordered stage accounts", () => {
  it.each(["resolution_failed", "unsupported_combination"] as const)("names the stage and preserves %s when no account resolves", code => {
    const defaults = structuredClone(orchestratorDefaults);
    defaults.stages!.planning!.accounts = [{ accountProfileId: "claude-api", model: "first" }, { accountProfileId: "claude-subscription", model: "" }];
    const resolve = () => resolveStageAgentConfig({
      orchestratorDefaults: defaults,
      projectConfig: configuredProject(),
      accountProfiles: accountProfiles.map(profile => ({ ...profile, disabled: code === "resolution_failed" && profile.id.startsWith("claude-") })),
      checkAccount: () => code === "unsupported_combination" ? code : null,
    });
    expect(resolve).toThrow(StageAccountError);
    expect(resolve).toThrow(`planning.accounts: no entry resolves (${code})`);
    try {
      resolve();
    } catch (error) {
      expect(error).toHaveProperty("code", code);
    }
  });

  it.each([
    { name: "first passes", reasons: [null, null], chosen: 0, fallbacks: ["b"] },
    { name: "second chosen", reasons: ["unsupported_combination", null], chosen: 1, fallbacks: [] },
    { name: "first failure", reasons: ["resolution_failed", "unsupported_combination"], chosen: null, fallbacks: [] },
    { name: "later split", reasons: [null, "resolution_failed", null], chosen: 0, fallbacks: ["c"] },
    { name: "blank model", reasons: [null, null], chosen: 0, fallbacks: ["b"] },
    { name: "singleton", reasons: [null], chosen: 0, fallbacks: [] },
  ])("$name", async ({ reasons, chosen, fallbacks }) => {
    const { chooseStageAccount } = await import("../agent-config.js");
    const entries = reasons.map((_, index) => ({ accountProfileId: String.fromCharCode(97 + index), model: index ? "" : "model", profileRevision: 3, agent: "claude" as const, provider: "anthropic" as const, authMode: "anthropic-api-key" as const }));
    const result = chooseStageAccount(entries, e => reasons[e.accountProfileId.charCodeAt(0) - 97] as import("../agent-config.js").AccountFailure | null);
    expect(result.chosen?.index ?? null).toBe(chosen);
    expect(result.fallbacks.map(e => e.accountProfileId)).toEqual(fallbacks);
    expect(result.fallbacks.every(e => e.model === "model" && e.profileRevision === 3)).toBe(true);
    if (chosen === null) expect(result.failure).toBe(reasons[0]);
    if (chosen === 1) expect(result.skipped).toEqual([{ index: 0, accountProfileId: "a", reason: reasons[0] }]);
  });

  it("keeps default fallbacks for model and account overrides", () => {
    const defaults = structuredClone(orchestratorDefaults);
    defaults.stages!.planning!.accounts = [{ accountProfileId: "claude-api", model: "first" }, { accountProfileId: "claude-subscription", model: "" }];
    const resolve = (patch: import("../agent-config.js").StageSelectionPatch) => resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig: configuredProject({ planning: patch }), accountProfiles });
    const model = resolve({ model: "override" });
    expect(model.mode === "configured" && model.accountFallbacks.planning?.[0].accountProfileId).toBe("claude-subscription");
    const account = resolve({ accountProfileId: "claude-api" });
    expect(account.mode === "configured" && account.accountFallbacks.planning?.map(e => e.accountProfileId)).toEqual(["claude-subscription"]);
  });
});

it("refuses an unsupported profile combination on save and skips it during resolution", async () => {
  const { validateDefaultAccounts } = await import("../agent-config.js");
  const profiles = [...accountProfiles, { id: "invalid", identity: "Invalid", revision: 1, agent: "claude" as const, provider: "openai" as const, authMode: "openai-api-key" as const }];
  const defaults = structuredClone(orchestratorDefaults);
  defaults.stages!.planning!.accounts = [{ accountProfileId: "invalid", model: "m" }, { accountProfileId: "claude-api", model: "m" }];
  expect(() => validateDefaultAccounts(defaults, profiles)).toThrow("planning.accounts[0] does not resolve");
  const resolution = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig: configuredProject(), accountProfiles: profiles });
  expect(resolution.mode === "configured" && resolution.selection.planning).toEqual({ chosen: 1, skipped: [{ index: 0, accountProfileId: "invalid", reason: "resolution_failed" }] });
});

it.each(["openai-api", "claude-api"])("drops fallback model metadata when dispatch selects another provider: %s", id => {
  const defaults = structuredClone(orchestratorDefaults);
  defaults.stages!.planning!.accounts = [{ accountProfileId: "claude-bedrock", model: "bedrock-model" }, { accountProfileId: id, model: "selected-model" }];
  defaults.stages!.planning!.fallbackModel = "claude-backup";
  defaults.stages!.review!.accountProfileId = "claude-api";
  defaults.stages!.review!.provider = "anthropic";
  const result = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig: configuredProject(), accountProfiles,
    checkAccount: entry => entry.provider === "bedrock" ? "unsupported_combination" : null });
  if (result.mode !== "configured") throw new Error("expected configured");
  expect(result.stages.planning.accountProfileId).toBe(id);
  expect(result.fallbackModels).toEqual({});
  expect(result.fallbackModelSources).toEqual({});
});

it("refuses blank fallback models across providers while allowing same-provider inheritance", async () => {
  const { validateDefaultAccounts } = await import("../agent-config.js");
  const defaults = structuredClone(orchestratorDefaults);
  defaults.stages!.planning!.accounts = [{ accountProfileId: "claude-api", model: "claude-model" }, { accountProfileId: "claude-bedrock", model: "" }];
  expect(() => validateDefaultAccounts(defaults, accountProfiles)).toThrow(/requires a model/);
  defaults.stages!.planning!.accounts[1].accountProfileId = "claude-subscription";
  expect(() => validateDefaultAccounts(defaults, accountProfiles)).not.toThrow();
});

describe("project accounts followed by orchestrator defaults", () => {
  const list = [
    { accountProfileId: "claude-api", model: "default-model" },
    { accountProfileId: "claude-subscription", model: "" },
  ];
  it.each([
    { name: "inherits a list", accounts: true, patch: {}, expected: [["claude-api", "default-model"], ["claude-subscription", "default-model"]] },
    { name: "inherits flat defaults", accounts: false, patch: {}, expected: [["claude-api", "claude-sonnet-5-5"]] },
    { name: "prepends to a list and normalizes blank default models", accounts: true, patch: { accountProfileId: "claude-bedrock", provider: "bedrock", model: "project-model" }, expected: [["claude-bedrock", "project-model"], ["claude-api", "default-model"], ["claude-subscription", "default-model"]] },
    { name: "prepends to flat defaults", accounts: false, patch: { accountProfileId: "claude-bedrock", provider: "bedrock", model: "project-model" }, expected: [["claude-bedrock", "project-model"], ["claude-api", "claude-sonnet-5-5"]] },
    { name: "deduplicates the first default before inheriting blank models", accounts: true, patch: { accountProfileId: "claude-api", model: "project-model" }, expected: [["claude-api", "project-model"], ["claude-subscription", "default-model"]] },
    { name: "preserves model-only list overrides", accounts: true, patch: { model: "project-model" }, expected: [["claude-api", "project-model"], ["claude-subscription", "project-model"]] },
    { name: "preserves model-only flat overrides", accounts: false, patch: { model: "project-model" }, expected: [["claude-api", "project-model"]] },
    { name: "deduplicates a flat default", accounts: false, patch: { accountProfileId: "claude-api", model: "project-model" }, expected: [["claude-api", "project-model"]] },
    { name: "keeps paid defaults after a subscription project", accounts: true, patch: { accountProfileId: "openai-subscription", agent: "codex", provider: "openai", model: "project-model" }, expected: [["openai-subscription", "project-model"], ["claude-api", "default-model"], ["claude-subscription", "default-model"]] },
  ])("$name", ({ accounts, patch, expected }) => {
    const defaults = structuredClone(orchestratorDefaults);
    if (accounts) defaults.stages!.planning!.accounts = structuredClone(list);
    const result = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig: configuredProject({ planning: patch as import("../agent-config.js").StageSelectionPatch }), accountProfiles });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.accountEntries!.planning!.map(e => [e.accountProfileId, e.model])).toEqual(expected);
    expect([result.stages.planning, ...(result.accountFallbacks.planning ?? [])].map(e => [e.accountProfileId, e.model])).toEqual(expected);
  });

  it("keeps paid entries after an earlier retained subscription", () => {
    const defaults = structuredClone(orchestratorDefaults);
    defaults.stages!.planning!.accounts = [...list, { accountProfileId: "openai-api", model: "paid" }];
    const result = resolveStageAgentConfig({ orchestratorDefaults: defaults,
      projectConfig: configuredProject({ planning: { accountProfileId: "claude-bedrock", provider: "bedrock" } }), accountProfiles });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.accountEntries!.planning!.map(e => e.accountProfileId)).toEqual(["claude-bedrock", "claude-api", "claude-subscription", "openai-api"]);
  });

  it.each(["missing", "disabled", "backend"] as const)("refuses a %s project account even when a default passes", reason => {
    const defaults = structuredClone(orchestratorDefaults);
    Object.assign(defaults.stages!.review!, { accountProfileId: "claude-subscription", provider: "anthropic" });
    expect(() => resolveStageAgentConfig({ orchestratorDefaults: defaults,
      projectConfig: configuredProject({ planning: { accountProfileId: reason === "missing" ? "missing" : "claude-bedrock", provider: "bedrock", model: "project-model" } }),
      accountProfiles: accountProfiles.map(p => ({ ...p, disabled: reason === "disabled" && p.id === "claude-bedrock" })),
      checkAccount: e => reason === "backend" && e.accountProfileId === "claude-bedrock" ? "unsupported_combination" : null,
    })).toThrow(new StageAccountError("planning", reason === "backend" ? "unsupported_combination" : "resolution_failed"));
  });
});

describe("with the orchestrator stage defaults off", () => {
  const off: StageAgentConfigurationV1 = { version: 1, mode: "legacy" };
  const complete: StageAgentConfigurationV1 = {
    version: 1,
    mode: "configured",
    stages: {
      planning: { agent: "claude", provider: "anthropic", model: "plan", accountProfileId: "claude-api", invocationTimeoutMs: 60_000 },
      implementation: { agent: "codex", provider: "openai", model: "impl", accountProfileId: "openai-api", invocationTimeoutMs: 60_000 },
      review: { agent: "claude", provider: "bedrock", model: "review", accountProfileId: "claude-bedrock", invocationTimeoutMs: 60_000 },
    },
  };

  it("recognizes only a project that sets every stage field as running on its own stages", () => {
    expect(projectSetsOwnStages(complete)).toBe(true);
    expect(projectSetsOwnStages(off)).toBe(false);
    expect(projectSetsOwnStages(null)).toBe(false);
    const inherited = structuredClone(complete);
    delete inherited.stages!.review!.model;
    expect(projectSetsOwnStages(inherited)).toBe(false);
    const empty = structuredClone(complete);
    empty.stages = {};
    expect(projectSetsOwnStages(empty)).toBe(false);
    const blank = structuredClone(complete);
    blank.stages!.planning!.accountProfileId = "";
    expect(projectSetsOwnStages(blank)).toBe(false);
  });

  it("resolves a project that sets all three stages from its own stages", () => {
    const result = resolveStageAgentConfig({ orchestratorDefaults: off, projectConfig: complete, accountProfiles });
    if (result.mode !== "configured") throw new Error("expected configured");
    for (const stage of ["planning", "implementation", "review"] as const) {
      expect(result.sources[stage]).toEqual({
        agent: "project", provider: "project", model: "project", accountProfileId: "project", invocationTimeoutMs: "project",
      });
    }
    expect(result.accountFallbacks).toEqual({});
    expect(result.fallbackModels).toEqual({});
  });

  it("names the stage and the missing field", () => {
    const project = structuredClone(complete);
    delete project.stages!.review!.invocationTimeoutMs;
    expect(() => resolveStageAgentConfig({ orchestratorDefaults: off, projectConfig: project, accountProfiles }))
      .toThrow("review.invocationTimeoutMs is required: the orchestrator has no stage defaults");
  });

  it("ignores the stages of a legacy defaults row", () => {
    // An admin can save legacy defaults that still hold stages. They supply no field, no appended account
    // and no fallback model, so a stage the project leaves incomplete is still refused.
    const legacyWithStages = structuredClone(orchestratorDefaults);
    legacyWithStages.mode = "legacy";
    legacyWithStages.stages!.planning!.accounts = [
      { accountProfileId: "claude-api", model: "legacy-first" },
      { accountProfileId: "claude-subscription", model: "legacy-second" },
    ];
    legacyWithStages.stages!.planning!.fallbackModel = "legacy-fallback";
    const incomplete = structuredClone(complete);
    delete incomplete.stages!.planning!.invocationTimeoutMs;
    expect(() => resolveStageAgentConfig({ orchestratorDefaults: legacyWithStages, projectConfig: incomplete, accountProfiles }))
      .toThrow("planning.invocationTimeoutMs is required: the orchestrator has no stage defaults");
    const result = resolveStageAgentConfig({ orchestratorDefaults: legacyWithStages, projectConfig: complete, accountProfiles });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.accountFallbacks).toEqual({});
    expect(result.fallbackModels).toEqual({});
    expect(result.sources.planning.accountProfileId).toBe("project");
  });
});

it.each([false, true])("refuses a failed project account before handling fallback model collisions (list=%s)", accounts => {
  const defaults = structuredClone(orchestratorDefaults);
  defaults.stages!.planning!.fallbackModel = defaults.stages!.planning!.model;
  if (accounts) defaults.stages!.planning!.accounts = [{ accountProfileId: "claude-api", model: defaults.stages!.planning!.model! }];
  expect(() => resolveStageAgentConfig({ orchestratorDefaults: defaults,
    projectConfig: configuredProject({ planning: { accountProfileId: "missing", model: "project-model" } }), accountProfiles
  })).toThrow(new StageAccountError("planning", "resolution_failed"));
});

it("checks appended defaults and preserves their diagnostic failure reasons", () => {
  const defaults = structuredClone(orchestratorDefaults);
  Object.assign(defaults.stages!.review!, { accountProfileId: "claude-subscription", provider: "anthropic" });
  defaults.stages!.planning!.accounts = [
    { accountProfileId: "missing", model: "default-model" },
    { accountProfileId: "claude-bedrock", model: "bedrock-model" },
    { accountProfileId: "claude-api", model: "api-model" },
    { accountProfileId: "claude-subscription", model: "" },
  ];
  const result = resolveStageAgentConfig({ orchestratorDefaults: defaults,
    projectConfig: configuredProject({ planning: { accountProfileId: "openai-api", agent: "codex", provider: "openai", model: "project-model" } }),
    accountProfiles: accountProfiles.map(p => ({ ...p, disabled: p.id === "claude-api" })),
    checkAccount: e => e.accountProfileId === "claude-bedrock" ? "unsupported_combination" : null });
  if (result.mode !== "configured") throw new Error("expected configured");
  expect(result.accountEntries!.planning!.map(e => e.reason)).toEqual([null, "resolution_failed", "unsupported_combination", "resolution_failed", null]);
  expect(result.accountFallbacks.planning?.map(e => [e.accountProfileId, e.model])).toEqual([["claude-subscription", "default-model"]]);
});

it("refuses a failed project account before considering another provider", () => {
  expect(() => resolveStageAgentConfig({ orchestratorDefaults,
    projectConfig: configuredProject({ planning: { accountProfileId: "missing", provider: "bedrock", model: "project-model", fallbackModel: "bedrock-fallback" } }), accountProfiles
  })).toThrow(new StageAccountError("planning", "resolution_failed"));
});

it.each([false, true])("retains flat-default fallback metadata for a passing project account (provider change=%s)", changesProvider => {
  const defaults = structuredClone(orchestratorDefaults);
  defaults.stages!.planning!.fallbackModel = "default-backup";
  const result = resolveStageAgentConfig({ orchestratorDefaults: defaults,
    projectConfig: configuredProject({ planning: {
      accountProfileId: changesProvider ? "claude-bedrock" : "claude-api",
      provider: changesProvider ? "bedrock" : "anthropic", model: "project-model", fallbackModel: "project-backup",
    } }), accountProfiles });
  if (result.mode !== "configured") throw new Error("expected configured");
  expect(result.selection.planning).toEqual({ chosen: 0, skipped: [] });
  expect(result.sources.planning).toMatchObject({ accountProfileId: "project", provider: "project", model: "project" });
  expect(result.profiles.planning).toMatchObject({ id: changesProvider ? "claude-bedrock" : "claude-api" });
  expect(result.fallbackModels).toEqual({ planning: "project-backup" });
  expect(result.fallbackModelSources).toEqual({ planning: "project" });
  expect(result.accountFallbacks.planning ?? []).toEqual(changesProvider ? [expect.objectContaining({
    accountProfileId: "claude-api", model: "claude-sonnet-5-5", provider: "anthropic", profileRevision: 1, authMode: "anthropic-api-key",
  })] : []);
});

it.each([false, true])("checks fallback model collisions with a passing project account (list=%s)", accounts => {
  const defaults = structuredClone(orchestratorDefaults);
  defaults.stages!.planning!.fallbackModel = "default-backup";
  if (accounts) defaults.stages!.planning!.accounts = [{ accountProfileId: "claude-api", model: "default-model" }];
  const resolve = (model: string) => resolveStageAgentConfig({ orchestratorDefaults: defaults,
    projectConfig: configuredProject({ planning: { accountProfileId: "claude-bedrock", provider: "bedrock", model, fallbackModel: "default-backup" } }), accountProfiles });
  const result = resolve("project-model");
  if (result.mode !== "configured") throw new Error("expected configured");
  expect(result.fallbackModels).toEqual({ planning: "default-backup" });
  expect(result.fallbackModelSources).toEqual({ planning: "project" });
  expect(result.accountFallbacks.planning?.[0].accountProfileId).toBe("claude-api");
  expect(() => resolve("default-backup")).toThrow("planning.fallbackModel must differ from model");
});

describe("A/B test stored toggle", () => {
  const resolve = (patch: Record<string, unknown>) => resolveStageAgentConfig({
    orchestratorDefaults, accountProfiles,
    projectConfig: { version: 1, mode: "configured", stages: { implementation: patch } } as StageAgentConfigurationV1,
  });

  it.each([true, false, undefined])("accepts project implementation value %s without changing resolution", (value) => {
    expect(resolve(value === undefined ? {} : { abTest: value })).toEqual(resolve({}));
  });
  it("resolves true and false identically, including account selections and fallbacks", () => {
    const resolveWithAccounts = (abTest: boolean) => resolveStageAgentConfig({
      orchestratorDefaults: {
        ...orchestratorDefaults,
        stages: {
          ...orchestratorDefaults.stages,
          implementation: {
            ...orchestratorDefaults.stages!.implementation,
            accounts: [
              { accountProfileId: "openai-api", model: "gpt-5.5-codex" },
              { accountProfileId: "openai-subscription", model: "" },
            ],
          },
        },
      },
      accountProfiles,
      projectConfig: { version: 1, mode: "configured", stages: { implementation: { abTest } } },
    });
    const enabled = resolveWithAccounts(true);
    expect(enabled).toEqual(resolveWithAccounts(false));
    expect(enabled.mode).toBe("configured");
    if (enabled.mode === "configured") {
      expect(enabled.accountFallbacks.implementation).toHaveLength(1);
      expect(enabled.stages.implementation).not.toHaveProperty("abTest");
      expect(enabled.sources.implementation).not.toHaveProperty("abTest");
    }
  });
  it.each([null, "true", 1, {}, []])("rejects nonboolean %s", (value) => {
    expect(() => resolve({ abTest: value })).toThrow("must be a boolean");
  });
  it("accepts project planning and review presence", () => {
    expect(() => resolveStageAgentConfig({
      orchestratorDefaults, accountProfiles,
      projectConfig: { version: 1, mode: "configured", stages: { planning: { abTest: false } } },
    })).not.toThrow();
    expect(() => resolveStageAgentConfig({
      orchestratorDefaults, accountProfiles,
      projectConfig: { version: 1, mode: "configured", stages: { review: { abTest: true } } },
    })).not.toThrow();
  });
  it.each(["planning", "implementation", "review"] as const)("rejects defaults %s presence", (stage) => {
    expect(() => resolveStageAgentConfig({
      orchestratorDefaults: { ...orchestratorDefaults, stages: { ...orchestratorDefaults.stages, [stage]: { abTest: false } } },
      accountProfiles, projectConfig: { version: 1, mode: "configured" },
    })).toThrow("only supported");
  });
});

describe("project fallback account", () => {
  const defaults = structuredClone(orchestratorDefaults);
  defaults.stages!.implementation = {
    ...defaults.stages!.implementation,
    accounts: [
      { accountProfileId: "openai-api", model: "default-first" },
      { accountProfileId: "claude-subscription", model: "" },
    ],
  };
  const project = (patch: Record<string, unknown>) => configuredProject({
    implementation: {
      agent: "codex", provider: "openai", model: "project-first", accountProfileId: "openai-api", ...patch,
    } as never,
  });

  it("inserts the named account and its fallback model before deduplicated defaults", () => {
    const result = resolveStageAgentConfig({
      orchestratorDefaults: defaults,
      projectConfig: project({ fallbackAccountProfileId: "claude-api", fallbackModel: "claude-fallback" }),
      accountProfiles,
    });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.accountEntries!.implementation!.map(e => [e.accountProfileId, e.model])).toEqual([
      ["openai-api", "project-first"],
      ["claude-api", "claude-fallback"],
      ["claude-subscription", "default-first"],
    ]);
    expect([result.stages.implementation, ...(result.accountFallbacks.implementation ?? [])].map(e => [e.accountProfileId, e.model])).toEqual([
      ["openai-api", "project-first"], ["claude-api", "claude-fallback"], ["claude-subscription", "default-first"],
    ]);
    expect(result.stages.implementation).toMatchObject({ agent: "codex", provider: "openai", model: "project-first" });
    expect(result.accountFallbacks.implementation?.[0]).toMatchObject({ accountProfileId: "claude-api", model: "claude-fallback", agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" });
    expect(result.fallbackModels).toEqual({});
    expect(result.fallbackModelSources).toEqual({});
  });

  it("keeps the named fallback and deduplicates its own account", () => {
    const subscriptionDefaults = structuredClone(orchestratorDefaults);
    subscriptionDefaults.stages!.implementation = {
      ...subscriptionDefaults.stages!.implementation,
      accounts: [
        { accountProfileId: "openai-subscription", model: "subscription-default" },
        { accountProfileId: "claude-api", model: "paid-default" },
      ],
    };
    const result = resolveStageAgentConfig({
      orchestratorDefaults: subscriptionDefaults,
      projectConfig: project({
        accountProfileId: "openai-subscription",
        fallbackAccountProfileId: "claude-api",
        fallbackModel: "claude-fallback",
      }),
      accountProfiles,
    });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.accountEntries!.implementation!.map(e => [e.accountProfileId, e.model])).toEqual([
      ["openai-subscription", "project-first"],
      ["claude-api", "claude-fallback"],
    ]);
    expect(result.accountFallbacks.implementation?.[0]).toMatchObject({
      accountProfileId: "claude-api", agent: "claude", provider: "anthropic", authMode: "anthropic-api-key",
    });
  });

  it("accepts review fallback settings and rejects a missing model", () => {
    const resolveReview = (patch: Record<string, unknown>) => resolveStageAgentConfig({
      orchestratorDefaults: defaults, accountProfiles, requireFallbackAccount: true,
      projectConfig: configuredProject({ review: patch }),
    });
    expect(() => resolveReview({ fallbackAccountProfileId: "claude-api", fallbackModel: "m" })).not.toThrow();
    expect(() => resolveReview({ fallbackAccountProfileId: "claude-api" })).toThrow();
  });

  it("keeps the model fallback when no fallback account is set", () => {
    const withModel = structuredClone(defaults);
    withModel.stages!.implementation!.fallbackModel = "model-fallback";
    const result = resolveStageAgentConfig({
      orchestratorDefaults: withModel,
      projectConfig: project({ fallbackModel: "project-fallback" }),
      accountProfiles,
    });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.fallbackModels).toEqual({ implementation: "project-fallback" });
    expect(result.fallbackModelSources).toEqual({ implementation: "project" });
  });

  it("skips a named fallback that becomes unusable after save", () => {
    const profiles = [...accountProfiles, { id: "claude-retired", identity: "Retired", revision: 1, agent: "claude" as const, provider: "anthropic" as const, authMode: "anthropic-api-key" as const, disabled: true }];
    const result = resolveStageAgentConfig({
      orchestratorDefaults: defaults,
      projectConfig: project({ fallbackAccountProfileId: "claude-retired", fallbackModel: "claude-fallback" }),
      accountProfiles: profiles,
    });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.accountEntries!.implementation!.map(e => [e.accountProfileId, e.passes])).toEqual([
      ["openai-api", true], ["claude-retired", false], ["claude-subscription", true],
    ]);
    expect(result.accountFallbacks.implementation?.map(e => e.accountProfileId)).toEqual(["claude-subscription"]);
  });

  it.each([
    { name: "orchestrator defaults", build: () => ({ orchestratorDefaults: { ...defaults, stages: { ...defaults.stages, implementation: { ...defaults.stages!.implementation!, fallbackAccountProfileId: "claude-api" } } }, projectConfig: configuredProject(), accountProfiles, requireFallbackAccount: true }) },
    { name: "review defaults", build: () => ({ orchestratorDefaults: { ...defaults, stages: { ...defaults.stages, review: { ...defaults.stages!.review!, fallbackAccountProfileId: "claude-api", fallbackModel: "m" } } }, projectConfig: configuredProject(), accountProfiles, requireFallbackAccount: true }) },
    { name: "missing fallback model", build: () => ({ orchestratorDefaults: defaults, projectConfig: project({ fallbackAccountProfileId: "claude-api" }), accountProfiles, requireFallbackAccount: true }) },
    { name: "entry 1 account", build: () => ({ orchestratorDefaults: defaults, projectConfig: project({ fallbackAccountProfileId: "openai-api", fallbackModel: "project-first" }), accountProfiles, requireFallbackAccount: true }) },
    { name: "inherited entry 1 account", build: () => ({ orchestratorDefaults: defaults, projectConfig: configuredProject({ implementation: { fallbackAccountProfileId: "openai-api", fallbackModel: "default-first" } }), accountProfiles, requireFallbackAccount: true }) },
    { name: "unknown profile", build: () => ({ orchestratorDefaults: defaults, projectConfig: project({ fallbackAccountProfileId: "missing", fallbackModel: "m" }), accountProfiles, requireFallbackAccount: true }) },
  ])("refuses $name", ({ build }) => {
    expect(() => resolveStageAgentConfig(build() as Parameters<typeof resolveStageAgentConfig>[0])).toThrow();
  });

  it.each([
    { name: "project entry 1 model", projectConfig: project({ fallbackAccountProfileId: "openai-api", fallbackModel: "project-first" }) },
    { name: "inherited entry 1 model", projectConfig: configuredProject({ implementation: { fallbackAccountProfileId: "openai-api", fallbackModel: "default-first" } }) },
  ])("refuses a same-account fallback that equals entry 1's model: $name", ({ projectConfig }) => {
    expect(() => resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig, accountProfiles, requireFallbackAccount: true }))
      .toThrow("implementation.fallbackAccountProfileId must differ from the account of entry 1 when fallbackModel equals the model of entry 1");
  });

  it("accepts row 2 on entry 1's account with another model, as the other row only", () => {
    const projectConfig = project({ fallbackAccountProfileId: "openai-api", fallbackModel: "project-second" });
    const row1 = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig, accountProfiles, abTestRows: { implementation: "first" } });
    if (row1.mode !== "configured") throw new Error("expected configured");
    expect(row1.accountEntries!.implementation!.map(e => [e.accountProfileId, e.model, e.passes, e.reason])).toEqual([
      ["openai-api", "project-first", true, null],
      ["openai-api", "project-second", true, null],
      ["claude-subscription", "default-first", true, null],
    ]);
    expect(row1.stages.implementation).toMatchObject({ accountProfileId: "openai-api", model: "project-first" });
    expect(row1.selection.implementation).toEqual({ chosen: 0, skipped: [] });
    // A same account cannot help after a usage limit, so it is never an account fallback.
    expect(row1.accountFallbacks.implementation!.map(e => e.accountProfileId)).toEqual(["claude-subscription"]);
    // The other row's model is the model fallback: one account, one binding, a second model.
    expect(row1.fallbackModels).toEqual({ implementation: "project-second" });
    expect(row1.fallbackModelSources).toEqual({ implementation: "project" });

    const noRow = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig, accountProfiles });
    if (noRow.mode !== "configured") throw new Error("expected configured");
    expect(noRow.stages.implementation).toEqual(row1.stages.implementation);
    expect(noRow.selection.implementation).toEqual(row1.selection.implementation);
    expect(noRow.accountFallbacks.implementation).toEqual(row1.accountFallbacks.implementation);
    expect(noRow.fallbackModels).toEqual(row1.fallbackModels);

    const row2 = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig, accountProfiles, abTestRows: { implementation: "second" } });
    if (row2.mode !== "configured") throw new Error("expected configured");
    expect(row2.stages.implementation).toMatchObject({ accountProfileId: "openai-api", model: "project-second" });
    expect(row2.selection.implementation).toEqual({ chosen: 1, skipped: [] });
    // Entry 1 is not prepended: the accounts are equal.
    expect(row2.accountFallbacks.implementation!.map(e => e.accountProfileId)).toEqual(["claude-subscription"]);
    expect(row2.fallbackModels).toEqual({ implementation: "project-first" });
    expect(row2.fallbackModelSources).toEqual({ implementation: "project" });
  });

  it("accepts an inherited entry 1 on the shared account with another model", () => {
    const projectConfig = configuredProject({ implementation: { fallbackAccountProfileId: "openai-api", fallbackModel: "inherited-second" } });
    const row1 = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig, accountProfiles, abTestRows: { implementation: "first" } });
    if (row1.mode !== "configured") throw new Error("expected configured");
    expect(row1.stages.implementation).toMatchObject({ accountProfileId: "openai-api", model: "default-first" });
    expect(row1.accountFallbacks.implementation!.map(e => e.accountProfileId)).toEqual(["claude-subscription"]);
    expect(row1.fallbackModels).toEqual({ implementation: "inherited-second" });
    expect(row1.fallbackModelSources).toEqual({ implementation: "project" });
    const row2 = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig, accountProfiles, abTestRows: { implementation: "second" } });
    if (row2.mode !== "configured") throw new Error("expected configured");
    expect(row2.stages.implementation).toMatchObject({ accountProfileId: "openai-api", model: "inherited-second" });
    expect(row2.selection.implementation).toEqual({ chosen: 1, skipped: [] });
    // Row 2's fallback model is row 1's model, inherited from the orchestrator defaults.
    expect(row2.fallbackModels).toEqual({ implementation: "default-first" });
    expect(row2.fallbackModelSources).toEqual({ implementation: "project" });
  });

  it("does not select a same-account entry 2 when entry 1 fails its check", () => {
    const profiles = accountProfiles.map(profile => profile.id === "openai-api" ? { ...profile, disabled: true } : profile);
    const result = resolveStageAgentConfig({
      orchestratorDefaults: defaults,
      projectConfig: configuredProject({ implementation: { fallbackAccountProfileId: "openai-api", fallbackModel: "inherited-second" } }),
      accountProfiles: profiles,
    });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.stages.implementation).toMatchObject({ accountProfileId: "claude-subscription", model: "default-first" });
    expect(result.selection.implementation).toEqual({ chosen: 2, skipped: [
      { index: 0, accountProfileId: "openai-api", reason: "resolution_failed" },
      { index: 1, accountProfileId: "openai-api", reason: "resolution_failed" },
    ] });
    // The resolved view still reports the disabled same-account entry as failing.
    expect(result.accountEntries!.implementation![1]).toEqual({
      index: 1, accountProfileId: "openai-api", model: "inherited-second", passes: false, reason: "resolution_failed",
    });
    // The run moved to another account, so it does not get the shared account's other model.
    expect(result.fallbackModels).not.toHaveProperty("implementation");
    expect(result.fallbackModelSources).not.toHaveProperty("implementation");
  });

  it("gives no shared-account model when the run moves to a later entry of the same agent and provider", () => {
    const sameProviderDefaults = structuredClone(defaults);
    sameProviderDefaults.stages!.implementation = {
      ...sameProviderDefaults.stages!.implementation,
      accounts: [
        { accountProfileId: "openai-api", model: "default-first" },
        { accountProfileId: "openai-subscription", model: "default-third" },
      ],
    };
    const profiles = accountProfiles.map(profile => profile.id === "openai-api" ? { ...profile, disabled: true } : profile);
    const result = resolveStageAgentConfig({
      orchestratorDefaults: sameProviderDefaults,
      projectConfig: configuredProject({ implementation: { fallbackAccountProfileId: "openai-api", fallbackModel: "inherited-second" } }),
      accountProfiles: profiles,
    });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.stages.implementation).toMatchObject({ accountProfileId: "openai-subscription", model: "default-third" });
    expect(result.selection.implementation).toEqual({ chosen: 2, skipped: [
      { index: 0, accountProfileId: "openai-api", reason: "resolution_failed" },
      { index: 1, accountProfileId: "openai-api", reason: "resolution_failed" },
    ] });
    expect(result.fallbackModels).not.toHaveProperty("implementation");
    expect(result.fallbackModelSources).not.toHaveProperty("implementation");
  });

  it("fails a same-account entry 2 whose profile the backend does not support", () => {
    const result = resolveStageAgentConfig({
      orchestratorDefaults: defaults,
      projectConfig: configuredProject({ implementation: { fallbackAccountProfileId: "openai-api", fallbackModel: "inherited-second" } }),
      accountProfiles,
      checkAccount: entry => entry.accountProfileId === "openai-api" ? "unsupported_combination" : null,
    });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.accountEntries!.implementation![1]).toEqual({
      index: 1, accountProfileId: "openai-api", model: "inherited-second", passes: false, reason: "unsupported_combination",
    });
  });

  it.each([
    { stage: "planning", accountProfileId: "claude-api", fallbackModel: "planning-second", firstModel: "claude-sonnet-5-5" },
    { stage: "review", accountProfileId: "claude-bedrock", fallbackModel: "review-second", firstModel: "anthropic.claude-sonnet-5-5-v1:0" },
  ] as const)("marks no other row when $stage shares one account", ({ stage, accountProfileId, fallbackModel, firstModel }) => {
    for (const row of ["first", "second"] as const) {
      const result = resolveStageAgentConfig({
        orchestratorDefaults: defaults,
        projectConfig: stage === "planning"
          ? configuredProject({ planning: { fallbackAccountProfileId: accountProfileId, fallbackModel } })
          : configuredProject({ review: { fallbackAccountProfileId: accountProfileId, fallbackModel } }),
        accountProfiles,
        abTestRows: stage === "planning" ? { planning: row } : { review: row },
      });
      if (result.mode !== "configured") throw new Error("expected configured");
      expect(result.accountFallbacks[stage] ?? []).not.toContainEqual(expect.objectContaining({ otherRow: true }));
      // Each row's fallback model is the other row's model on the shared account.
      expect(result.fallbackModels).toEqual({ [stage]: row === "first" ? fallbackModel : firstModel });
      expect(result.fallbackModelSources).toEqual({ [stage]: "project" });
    }
  });

  it("accepts a planning fallback account without applying it to the planning run", () => {
    const defaultsWithPlanningFallback = structuredClone(defaults);
    defaultsWithPlanningFallback.stages!.planning!.fallbackModel = "default-planning-fallback";
    const result = resolveStageAgentConfig({
      orchestratorDefaults: defaultsWithPlanningFallback,
      projectConfig: configuredProject({ planning: { fallbackAccountProfileId: "claude-api", fallbackModel: "paired-model" } }),
      accountProfiles,
      requireFallbackAccount: true,
    });
    if (result.mode !== "configured") throw new Error("expected configured");
    const baseline = resolveStageAgentConfig({
      orchestratorDefaults: defaultsWithPlanningFallback,
      projectConfig: configuredProject(),
      accountProfiles,
    });
    if (baseline.mode !== "configured") throw new Error("expected configured");
    expect(result.stages.planning).toEqual(baseline.stages.planning);
    expect(result.sources.planning).toEqual(baseline.sources.planning);
    expect(result.fallbackModels).toEqual(baseline.fallbackModels);
    expect(result.fallbackModelSources).toEqual(baseline.fallbackModelSources);
    expect(result.selection.planning).toEqual(baseline.selection.planning);
    expect(result.accountFallbacks.planning).toEqual(baseline.accountFallbacks.planning);
    expect(result.accountEntries!.planning).toEqual(baseline.accountEntries!.planning);
    expect(result.fallbackModels).toEqual({ planning: "default-planning-fallback" });
    expect(result.fallbackModels).not.toHaveProperty("planning", "paired-model");
  });
});

describe("stagesUnderTest", () => {
  const config = (stages: StageAgentConfigurationV1["stages"]): StageAgentConfigurationV1 => ({ version: 1, mode: "configured", stages });

  it("returns every enabled stage in AB_TEST_STAGE_NAMES order", () => {
    expect(stagesUnderTest(config({ planning: { abTest: true }, implementation: { abTest: true } })))
      .toEqual(["implementation", "planning"]);
    expect(stagesUnderTest(config({ planning: { abTest: true } }))).toEqual(["planning"]);
    expect(stagesUnderTest(config({ implementation: { abTest: true } }))).toEqual(["implementation"]);
  });

  it("returns no stages for absent, false or missing settings", () => {
    expect(stagesUnderTest(undefined)).toEqual([]);
    expect(stagesUnderTest(null)).toEqual([]);
    expect(stagesUnderTest(config({}))).toEqual([]);
    expect(stagesUnderTest(config({ implementation: { abTest: false }, planning: { abTest: false } }))).toEqual([]);
  });
});


it("rebases second-row indexes and bypasses mandatory project accounts only in implementation", () => {
  const defaults = structuredClone(orchestratorDefaults);
  defaults.stages!.implementation = { invocationTimeoutMs: 60_000, accounts: [
    { accountProfileId: "openai-api", model: "second" },
    { accountProfileId: "claude-bedrock", model: "third" },
  ] };
  const input = { orchestratorDefaults: defaults, accountProfiles,
    projectConfig: { version: 1 as const, mode: "configured" as const, stages: {
      implementation: { agent: "claude" as const, provider: "anthropic" as const, accountProfileId: "claude-api", model: "first" },
    } } };
  const baseline = resolveStageAgentConfig(input);
  const result = resolveStageAgentConfig({ ...input, abTestRows: { implementation: "second" } });
  if (result.mode !== "configured" || baseline.mode !== "configured") throw new Error("expected configured");
  expect(result.stages.implementation.accountProfileId).toBe("openai-api");
  expect(result.selection.implementation).toEqual({ chosen: 1, skipped: [] });
  expect(result.stages.planning).toEqual(baseline.stages.planning);
  expect(result.stages.review).toEqual(baseline.stages.review);
  const skipped = resolveStageAgentConfig({ ...input, abTestRows: { implementation: "second" }, checkAccount: entry => entry.accountProfileId === "openai-api" ? "unsupported_combination" : null });
  if (skipped.mode !== "configured") throw new Error("expected configured");
  expect(skipped.selection.implementation).toEqual({ chosen: 2, skipped: [{ index: 1, accountProfileId: "openai-api", reason: "unsupported_combination" }] });
  expect(resolveStageAgentConfig({ ...input, abTestRows: { implementation: "first" } })).toEqual(baseline);
  expect(resolveStageAgentConfig({ ...input, abTestRows: undefined })).toEqual(baseline);
});

describe("stage-under-test resolution", () => {
  const configWith = (stage: "planning" | "implementation"): StageAgentConfigurationV1 => ({
    version: 1, mode: "configured", stages: { [stage]: { abTest: true } },
  });
  const secondAccounts = (stage: "planning" | "implementation") => {
    const defaults = structuredClone(orchestratorDefaults);
    defaults.stages![stage] = { invocationTimeoutMs: 60_000, accounts: [
      { accountProfileId: stage === "planning" ? "claude-api" : "openai-api", model: "first" },
      { accountProfileId: stage === "planning" ? "claude-bedrock" : "openai-subscription", model: "second" },
      { accountProfileId: "claude-subscription", model: "third" },
    ] };
    return defaults;
  };

  it.each(["planning", "implementation"] as const)("applies row 2 and its indexes only to %s", stage => {
    const input = { orchestratorDefaults: secondAccounts(stage), accountProfiles, projectConfig: configWith(stage) };
    const baseline = resolveStageAgentConfig(input);
    const result = resolveStageAgentConfig({ ...input, abTestRows: { [stage]: "second" } });
    if (result.mode !== "configured" || baseline.mode !== "configured") throw new Error("expected configured");
    expect(result.selection[stage]).toEqual({ chosen: 1, skipped: [] });
    const others = (["planning", "implementation"] as const).filter(s => s !== stage);
    for (const other of others) expect(result.stages[other]).toEqual(baseline.stages[other]);
    expect(result.stages.review).toEqual(baseline.stages.review);
    expect(resolveStageAgentConfig({ ...input, abTestRows: { implementation: "first" } })).toEqual(baseline);
    expect(resolveStageAgentConfig({ ...input, abTestRows: undefined })).toEqual(baseline);
  });

  it("applies a planning named fallback account only while planning is under test", () => {
    const defaults = secondAccounts("planning");
    defaults.stages!.planning = { invocationTimeoutMs: 60_000, accounts: [
      { accountProfileId: "claude-api", model: "first" },
      { accountProfileId: "claude-subscription", model: "third" },
    ] };
    const project = { version: 1 as const, mode: "configured" as const, stages: {
      planning: { fallbackAccountProfileId: "claude-bedrock", fallbackModel: "named" },
    } };
    const notUnderTest = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig: project, accountProfiles });
    if (notUnderTest.mode !== "configured") throw new Error("expected configured");
    expect(notUnderTest.accountEntries!.planning!.map(entry => entry.accountProfileId)).toEqual(["claude-api", "claude-subscription"]);
    expect(notUnderTest.fallbackModels).toEqual({});
    for (const row of ["first", "second"] as const) {
      const named = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig: project, accountProfiles, abTestRows: { planning: row, implementation: "first" } });
      if (named.mode !== "configured") throw new Error("expected configured");
      expect(named.accountEntries!.planning![1]).toMatchObject({ accountProfileId: "claude-bedrock", model: "named" });
      expect(named.selection.planning?.chosen).toBe(row === "second" ? 1 : 0);
      expect(named.stages.implementation).toEqual(notUnderTest.stages.implementation);
    }
  });

  it("keeps planning's named fallback account when planning and implementation are both under test", () => {
    const defaults = structuredClone(orchestratorDefaults);
    defaults.stages!.planning = { invocationTimeoutMs: 60_000, accounts: [
      { accountProfileId: "claude-api", model: "first" },
      { accountProfileId: "claude-subscription", model: "third" },
    ] };
    const project: StageAgentConfigurationV1 = { version: 1, mode: "configured", stages: {
      implementation: { abTest: true },
      planning: { abTest: true, fallbackAccountProfileId: "claude-bedrock", fallbackModel: "named" },
    } };
    // The readiness check names no stage and no row.
    const result = resolveStageAgentConfig({ orchestratorDefaults: defaults, projectConfig: project, accountProfiles });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.accountEntries!.planning!.map(entry => entry.accountProfileId))
      .toEqual(["claude-api", "claude-bedrock", "claude-subscription"]);
    expect(result.accountEntries!.planning![1]).toMatchObject({ accountProfileId: "claude-bedrock", model: "named" });
  });
});

describe("one fallback order for every stage", () => {
  const profiles: AccountProfile[] = ["A", "B", "C"].map((id, index) => ({
    id, identity: `Profile ${id}`, revision: index + 1, agent: "claude" as const,
    provider: "anthropic" as const, authMode: "anthropic-api-key" as const,
  }));
  const accounts = [
    { accountProfileId: "A", model: "model-a" },
    { accountProfileId: "B", model: "model-b" },
    { accountProfileId: "C", model: "model-c" },
  ];
  const stageSelection = (list = accounts) => ({
    agent: "claude" as const, provider: "anthropic" as const, model: list[0]!.model,
    accountProfileId: list[0]!.accountProfileId, invocationTimeoutMs: 60_000, accounts: list,
  });
  const defaultsFor = (list = accounts): StageAgentConfigurationV1 => ({
    version: 1, mode: "configured", stages: {
      planning: stageSelection(list), implementation: stageSelection(list), review: stageSelection(list),
    },
  });
  const inputFor = (stage: import("../agent-config.js").StageName, list = accounts) => ({
    orchestratorDefaults: defaultsFor(list),
    projectConfig: configuredProject({ [stage]: { abTest: true } }),
    accountProfiles: profiles,
  });
  const fallbackIds = (result: ReturnType<typeof resolveStageAgentConfig>, stage: import("../agent-config.js").StageName) => {
    if (result.mode !== "configured") throw new Error("expected configured");
    return result.accountFallbacks[stage]?.map(entry => entry.accountProfileId);
  };

  it.each(["planning", "implementation", "review"] as const)("gives %s row 1 [B, C] and row 2 [A, C]", stage => {
    const input = inputFor(stage);
    expect(fallbackIds(resolveStageAgentConfig({ ...input, abTestRows: { [stage]: "first" } }), stage)).toEqual(["B", "C"]);
    expect(fallbackIds(resolveStageAgentConfig({ ...input, abTestRows: { [stage]: "second" } }), stage)).toEqual(["A", "C"]);
  });

  it.each(["planning", "implementation", "review"] as const)("leaves out a %s entry that fails its check", stage => {
    const input = inputFor(stage);
    expect(fallbackIds(resolveStageAgentConfig({ ...input, abTestRows: { [stage]: "first" },
      checkAccount: entry => entry.accountProfileId === "B" ? "unsupported_combination" : null }), stage)).toEqual(["C"]);
    expect(fallbackIds(resolveStageAgentConfig({ ...input, abTestRows: { [stage]: "second" },
      checkAccount: entry => entry.accountProfileId === "A" ? "unsupported_combination" : null }), stage)).toEqual(["C"]);
  });

  it("keeps entry 1 first in a row 2 list even after a subscription account", () => {
    const subscriptionProfiles = profiles.map(profile =>
      profile.id === "B" ? { ...profile, authMode: "claude-subscription" as const } : profile);
    const result = resolveStageAgentConfig({
      orchestratorDefaults: defaultsFor(),
      projectConfig: configuredProject({ implementation: {
        accountProfileId: "A", agent: "claude", provider: "anthropic", model: "model-a",
        fallbackAccountProfileId: "B", fallbackModel: "model-b",
      } }),
      accountProfiles: subscriptionProfiles,
      abTestRows: { implementation: "second" },
    });
    // Entry 1 is the operator's main account and stays in front of the list, and every
    // appended default follows it whatever its auth mode.
    expect(fallbackIds(result, "implementation")).toEqual(["A", "C"]);
  });

  it.each(["planning", "implementation", "review"] as const)("copies row 2 entry 1 with only the StageAccount keys for %s", stage => {
    const result = resolveStageAgentConfig({ ...inputFor(stage), abTestRows: { [stage]: "second" } });
    if (result.mode !== "configured") throw new Error("expected configured");
    const first = result.accountFallbacks[stage]![0]!;
    const six = ["accountProfileId", "agent", "authMode", "model", "profileRevision", "provider"];
    expect(Object.keys(first).sort()).toEqual(stage === "implementation" ? six : [...six, "otherRow"].sort());
    expect(first).not.toHaveProperty("invocationTimeoutMs");
    // The stored list must survive the runner's strict copier for every stage.
    expect(() => copyAccountFallbacks(result.accountFallbacks)).not.toThrow();
  });

  it.each(["planning", "review"] as const)("marks exactly the other A/B row for %s on row 1 and row 2", stage => {
    const input = inputFor(stage);
    const row1 = resolveStageAgentConfig({ ...input, abTestRows: { [stage]: "first" } });
    const row2 = resolveStageAgentConfig({ ...input, abTestRows: { [stage]: "second" } });
    if (row1.mode !== "configured" || row2.mode !== "configured") throw new Error("expected configured");
    expect(row1.accountFallbacks[stage]!.map(entry => [entry.accountProfileId, entry.otherRow === true])).toEqual([["B", true], ["C", false]]);
    expect(row2.accountFallbacks[stage]!.map(entry => [entry.accountProfileId, entry.otherRow === true])).toEqual([["A", true], ["C", false]]);
  });

  it.each(["implementation"] as const)("never marks a %s entry even under its own A/B row", stage => {
    const input = inputFor(stage);
    for (const row of ["first", "second"] as const) {
      const result = resolveStageAgentConfig({ ...input, abTestRows: { [stage]: row } });
      if (result.mode !== "configured") throw new Error("expected configured");
      expect(result.accountFallbacks[stage]?.some(entry => entry.otherRow)).toBe(false);
    }
  });

  it.each(["planning", "review"] as const)("sets no mark without a %s A/B row", stage => {
    const result = resolveStageAgentConfig({ ...inputFor(stage), abTestRows: undefined });
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.accountFallbacks[stage]?.map(entry => [entry.accountProfileId, entry.otherRow === true]))
      .toEqual([["B", false], ["C", false]]);
  });

  it.each([
    ["planning", "first"], ["planning", "second"], ["review", "first"], ["review", "second"],
  ] as const)("keeps the %s other row but does not mark it when it matches the run on row %s", (stage, row) => {
    const list = row === "first"
      ? [{ accountProfileId: "A", model: "model-a" }, { accountProfileId: "B", model: "model-a" }, { accountProfileId: "C", model: "model-c" }]
      : [{ accountProfileId: "A", model: "model-b" }, { accountProfileId: "B", model: "model-b" }, { accountProfileId: "C", model: "model-c" }];
    const result = resolveStageAgentConfig({ ...inputFor(stage, list), abTestRows: { [stage]: row } });
    if (result.mode !== "configured") throw new Error("expected configured");
    const other = row === "first" ? "B" : "A";
    expect(result.accountFallbacks[stage]?.map(entry => entry.accountProfileId)).toContain(other);
    expect(result.accountFallbacks[stage]?.some(entry => entry.otherRow)).toBe(false);
  });
});
