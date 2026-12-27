import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type * as AccountsModule from "../agent-config-store.js";
import type * as CliModule from "../model-account-cli.js";
import type * as CreationModule from "../creation-settings.js";
import type { CreationSettingResult, CreationSettingsDeps } from "../creation-settings.js";
import type * as DedupModule from "../dedup.js";
import type * as ProtectedSecretsModule from "../model-protected-secrets.js";
import { DEFAULT_MODEL } from "../pipeline/default-model.js";
import { testDb } from "./helpers/test-db.js";

const SECRET = "test-runner-token-secret";
const TOKEN = "SENTINEL-CREATION-OAUTH";
const KEY = "SENTINEL-CREATION-API-KEY";
const NUMERIC = "SENTINEL-CREATION-NUMERIC";
const ADOPTED = "adopted-env-claude-subscription";
const env = { RUNNER_TOKEN_SECRET: SECRET, CLAUDE_CODE_OAUTH_TOKEN: TOKEN };

let accounts: typeof AccountsModule;
let cli: typeof CliModule;
let creation: typeof CreationModule;
let dedup: typeof DedupModule;
let protectedSecrets: typeof ProtectedSecretsModule;
let logs: string[];

const stages = (id: string) => Object.fromEntries(["planning", "implementation", "review"].map(stage => [
  stage,
  { agent: "claude", provider: "anthropic", model: DEFAULT_MODEL, accountProfileId: id, invocationTimeoutMs: 5_400_000 },
]));

const applied = (): CreationSettingResult => ({ status: "applied" });
const unchanged = (): CreationSettingResult => ({ status: "unchanged" });
const skipped = (reason: CreationSettingResult["reason"]): CreationSettingResult => ({ status: "skipped", reason });
const unsupported = (reason: CreationSettingResult["reason"]): CreationSettingResult => ({ status: "unsupported", reason });

function applyWith(settings: Record<string, string>, deps: CreationSettingsDeps): Record<string, CreationSettingResult> {
  return creation.applyCreationSettings(settings, deps);
}

function apply(settings: Record<string, string>, e: NodeJS.ProcessEnv = env): Record<string, CreationSettingResult> {
  return applyWith(settings, {
    env: e,
    secrets: () => protectedSecrets.createModelProtectedSecrets({ env: e }),
    log: (line) => logs.push(line),
  });
}

const defaults = () => accounts.getOrchestratorDefaults();
const projectRows = () => dedup.getDb().prepare("SELECT * FROM stage_agent_config_revisions WHERE scope_kind = 'project'").all();
const tables = ["model_account_profiles", "model_account_profile_revisions", "model_protected_secrets", "stage_agent_config_revisions"];
const snapshot = () => tables.map(table => dedup.getDb().prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());

function addExistingProfile(id = "existing", authMode: "claude-subscription" | "anthropic-api-key" = "anthropic-api-key") {
  accounts.saveAccountProfileRevision({ profileId: id, identity: "Existing", revision: 1, agent: "claude", provider: "anthropic", authMode });
}

beforeEach(async () => {
  ({ dedup, cli, creation, accounts, protectedSecrets } = (await testDb({
    modules: {
      dedup: () => import("../dedup.js"),
      cli: () => import("../model-account-cli.js"),
      creation: () => import("../creation-settings.js"),
      accounts: () => import("../agent-config-store.js"),
      protectedSecrets: () => import("../model-protected-secrets.js"),
    },
  })).modules);
  logs = [];
});

afterEach(() => vi.restoreAllMocks());

describe("stageDefaults = configured with defaults off", () => {
  const defaultsStates = ["none", "legacy"] as const;
  const seedDefaults = (state: "none" | "legacy") => {
    if (state === "legacy") accounts.setOrchestratorDefaults({ version: 1, mode: "legacy" });
  };

  it.each(["none", "legacy"] as const)("applies from the environment credential when defaults are %s", (state) => {
    if (state === "legacy") accounts.setOrchestratorDefaults({ version: 1, mode: "legacy" });
    expect(defaults()?.config.mode ?? "none").toBe(state);
    expect(projectRows()).toEqual([]);

    expect(apply({ stageDefaults: "configured" })).toStrictEqual({ stageDefaults: applied() });

    const stored = defaults()!;
    expect(stored.config).toStrictEqual({ version: 1, mode: "configured", stages: stages(ADOPTED) });
    expect(accounts.getAccountProfile(ADOPTED)).toMatchObject({ authMode: "claude-subscription", revision: 1 });
    expect(protectedSecrets.createModelProtectedSecrets({ env }).resolve(`model-account:${ADOPTED}`)).toBe(TOKEN);
    expect(projectRows()).toEqual([]);
    expect(logs).toEqual(["[creation-settings] stageDefaults=applied"]);
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  it("applies from an API key when no OAuth token is set", () => {
    expect(apply({ stageDefaults: "configured" }, { RUNNER_TOKEN_SECRET: SECRET, ANTHROPIC_API_KEY: KEY })).toStrictEqual({
      stageDefaults: applied(),
    });
    expect(accounts.getAccountProfile("adopted-env-anthropic-api-key")).toMatchObject({ authMode: "anthropic-api-key" });
    expect(protectedSecrets.createModelProtectedSecrets({ env: { RUNNER_TOKEN_SECRET: SECRET, ANTHROPIC_API_KEY: KEY } })
      .resolve("model-account:adopted-env-anthropic-api-key")).toBe(KEY);
  });

  it.each(["none", "legacy"] as const)("skips with no_credential when defaults are %s and no credential exists", (state) => {
    seedDefaults(state);
    const before = snapshot();

    expect(apply({ stageDefaults: "configured" }, { RUNNER_TOKEN_SECRET: SECRET })).toStrictEqual({
      stageDefaults: skipped("no_credential"),
    });
    expect(snapshot()).toEqual(before);
  });

  it.each(["none", "legacy"] as const)("preserves existing project revisions when defaults are %s", (state) => {
    seedDefaults(state);
    accounts.setProjectStageConfig("existing-project", {
      version: 1, mode: "legacy", stages: { implementation: { model: "existing-model" } },
    });
    const before = projectRows();

    expect(apply({ stageDefaults: "configured" })).toStrictEqual({ stageDefaults: applied() });
    expect(projectRows()).toEqual(before);
    expect(accounts.resolveProjectStageConfig("existing-project").resolution.mode).toBe("legacy");
  });

  it.each(defaultsStates)("skips with resolution_failed when the credential import fails with 409 (defaults: %s)", (state) => {
    // Import the credential and retire its profile without configuring defaults.
    cli.importEnvironmentCredential(env, protectedSecrets.createModelProtectedSecrets({ env }));
    accounts.retireAccountProfile(ADOPTED);
    seedDefaults(state);
    const before = snapshot();

    expect(apply({ stageDefaults: "configured" })).toStrictEqual({ stageDefaults: skipped("resolution_failed") });
    expect(snapshot()).toEqual(before);
  });

  it.each(defaultsStates)("skips with resolution_failed and rolls back when the credential import fails with 500 (defaults: %s)", (state) => {
    seedDefaults(state);
    const secrets = protectedSecrets.createModelProtectedSecrets({ env });
    vi.spyOn(secrets, "write").mockReturnValue({ ok: false, code: "write_failed" });
    const before = snapshot();

    const result = applyWith({ stageDefaults: "configured" }, { env, secrets: () => secrets, log: (line) => logs.push(line) });
    expect(result).toStrictEqual({ stageDefaults: skipped("resolution_failed") });
    expect(snapshot()).toEqual(before);
  });

  it.each(defaultsStates)("skips with resolution_failed when the credential import fails with 503 (defaults: %s)", (state) => {
    seedDefaults(state);
    const before = snapshot();

    expect(apply({ stageDefaults: "configured" }, { CLAUDE_CODE_OAUTH_TOKEN: TOKEN })).toStrictEqual({
      stageDefaults: skipped("resolution_failed"),
    });
    expect(snapshot()).toEqual(before);
  });

  it.each(defaultsStates)("skips with resolution_failed and rolls back the import when the defaults do not resolve (defaults: %s)", (state) => {
    seedDefaults(state);
    vi.spyOn(accounts, "setOrchestratorDefaults").mockImplementation(() => {
      throw new Error("defaults do not resolve");
    });
    const before = snapshot();

    expect(apply({ stageDefaults: "configured" })).toStrictEqual({ stageDefaults: skipped("resolution_failed") });
    expect(snapshot()).toEqual(before);
    expect(accounts.listAccountProfiles()).toEqual([]);
    expect(defaults()?.config.mode ?? "none").toBe(state);
  });
});

describe("stageDefaults = configured with configured defaults", () => {
  it("is unchanged when the adopted profile is active, without reading a credential", () => {
    apply({ stageDefaults: "configured" });
    const before = snapshot();

    expect(apply({ stageDefaults: "configured" }, {})).toStrictEqual({ stageDefaults: unchanged() });
    expect(snapshot()).toEqual(before);
  });

  it("is unchanged when no adopted profile is referenced", () => {
    addExistingProfile();
    accounts.setOrchestratorDefaults({ version: 1, mode: "configured", stages: stages("existing") });
    const before = snapshot();

    expect(apply({ stageDefaults: "configured" }, {})).toStrictEqual({ stageDefaults: unchanged() });
    expect(snapshot()).toEqual(before);
  });

  it("skips with adopted_profile_disabled when a referenced adopted profile is disabled", () => {
    apply({ stageDefaults: "configured" });
    accounts.retireAccountProfile(ADOPTED);
    const before = snapshot();

    expect(apply({ stageDefaults: "configured" })).toStrictEqual({
      stageDefaults: skipped("adopted_profile_disabled"),
    });
    expect(snapshot()).toEqual(before);
  });
});

describe("stageDefaults = legacy", () => {
  it("is unchanged when there are no configured defaults", () => {
    const before = snapshot();
    expect(apply({ stageDefaults: "legacy" })).toStrictEqual({ stageDefaults: unchanged() });
    expect(snapshot()).toEqual(before);
    expect(defaults()).toBeNull();
  });

  it("is unchanged when the defaults row is already legacy", () => {
    accounts.setOrchestratorDefaults({ version: 1, mode: "legacy" });
    const before = snapshot();
    expect(apply({ stageDefaults: "legacy" })).toStrictEqual({ stageDefaults: unchanged() });
    expect(snapshot()).toEqual(before);
    expect(defaults()?.config.mode).toBe("legacy");
  });

  it("keeps configured defaults instead of stranding configured projects", () => {
    apply({ stageDefaults: "configured" });
    addExistingProfile();
    accounts.setProjectConfigured("configured-project", true);
    const before = snapshot();

    expect(apply({ stageDefaults: "legacy" })).toStrictEqual({
      stageDefaults: skipped("configured_defaults_kept"),
    });
    expect(snapshot()).toEqual(before);
    expect(defaults()?.config.mode).toBe("configured");
    expect(accounts.resolveProjectStageConfig("configured-project").resolution.mode).toBe("configured");
  });
});

describe("invalid and unknown settings", () => {
  it.each(["enabled", "", "true", "Config"])("reports an invalid stageDefaults value %j as unsupported", (value) => {
    const before = snapshot();
    expect(apply({ stageDefaults: value })).toStrictEqual({
      stageDefaults: unsupported("invalid_value"),
    });
    expect(snapshot()).toEqual(before);
  });

  it("reports a name it does not know as unsupported", () => {
    expect(apply({ futureThing: "x" })).toStrictEqual({
      futureThing: unsupported("unknown_setting"),
    });
  });

  it("applies a known name while reporting an unknown one", () => {
    expect(apply({ stageDefaults: "configured", futureThing: "x" })).toStrictEqual({
      stageDefaults: applied(),
      futureThing: unsupported("unknown_setting"),
    });
  });

  it("still reports an unknown name when the known setting fails", () => {
    expect(apply({ stageDefaults: "bogus", futureThing: "x" })).toStrictEqual({
      stageDefaults: unsupported("invalid_value"),
      futureThing: unsupported("unknown_setting"),
    });
  });
});

describe("logging and project opt-in", () => {
  it("logs exactly one line per call with names and statuses only", () => {
    apply({ stageDefaults: "configured", futureThing: "x" });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toBe("[creation-settings] stageDefaults=applied futureThing=unsupported");
    expect(logs.join("\n")).not.toContain(TOKEN);
    expect(logs.join("\n")).not.toContain(ADOPTED);
  });

  it("logs one empty line for empty input", () => {
    expect(apply({})).toStrictEqual({});
    expect(logs).toEqual(["[creation-settings]"]);
  });

  it("logs no credential value when a failure carries one", () => {
    const secrets = protectedSecrets.createModelProtectedSecrets({ env });
    vi.spyOn(secrets, "write").mockImplementation(() => {
      throw new Error(`${TOKEN} ${KEY} ${NUMERIC}`);
    });
    applyWith({ stageDefaults: "configured" }, { env, secrets: () => secrets, log: (line) => logs.push(line) });
    expect(logs).toHaveLength(1);
    const text = logs.join("\n");
    for (const value of [TOKEN, KEY, NUMERIC]) expect(text).not.toContain(value);
  });

  it("keeps every project legacy until a project is mapped", () => {
    expect(apply({ stageDefaults: "configured" })).toStrictEqual({ stageDefaults: applied() });
    expect(accounts.getOrchestratorDefaults()?.config.mode).toBe("configured");
    expect(accounts.getProjectStageConfig("new-project")).toBeNull();
    expect(projectRows()).toEqual([]);
  });

  it("lets a project mapped after applied resolve as configured", () => {
    expect(apply({ stageDefaults: "configured" })).toStrictEqual({ stageDefaults: applied() });

    // The rule `upsertMappingAction` applies to a new mapping: absent project config, configured defaults.
    accounts.setProjectConfigured("new-project", true);

    expect(projectRows()).toHaveLength(1);
    const resolution = accounts.resolveProjectStageConfig("new-project").resolution;
    expect(resolution.mode).toBe("configured");
    if (resolution.mode !== "configured") throw new Error("unreachable");
    for (const stage of ["planning", "implementation", "review"] as const) {
      expect(resolution.stages[stage]).toMatchObject({
        agent: "claude", provider: "anthropic", model: DEFAULT_MODEL,
        accountProfileId: ADOPTED, invocationTimeoutMs: 5_400_000,
      });
    }
  });
});

describe("shared defaults function", () => {
  it("applies through the exported helper that adopt-env also calls", () => {
    const shared = vi.spyOn(cli, "importEnvironmentCredentialDefaults");
    expect(apply({ stageDefaults: "configured" })).toStrictEqual({ stageDefaults: applied() });
    expect(shared).toHaveBeenCalledTimes(1);
    expect(shared).toHaveBeenCalledWith(env, expect.anything());
  });
});

describe("openRouterAccount", () => {
  const ROUTER_KEY = "SENTINEL-CREATION-OPENROUTER";
  const ROUTER_IDS = ["adopted-env-openrouter-claude", "adopted-env-openrouter-codex"];
  const routerEnv = { RUNNER_TOKEN_SECRET: SECRET, OPENROUTER_API_KEY: ROUTER_KEY };
  const profileIds = () => accounts.listAccountProfiles().map(profile => profile.profileId).sort();

  it("applies, then reports unchanged, then applies a changed key, without logging it", () => {
    expect(apply({ openRouterAccount: "adopt" }, routerEnv)).toStrictEqual({ openRouterAccount: applied() });
    expect(profileIds()).toEqual(ROUTER_IDS);
    expect(apply({ openRouterAccount: "adopt" }, routerEnv)).toStrictEqual({ openRouterAccount: unchanged() });
    expect(apply({ openRouterAccount: "adopt" }, { ...routerEnv, OPENROUTER_API_KEY: `${ROUTER_KEY}-2` }))
      .toStrictEqual({ openRouterAccount: applied() });
    expect(defaults()).toBeNull();
    expect(logs).toEqual([
      "[creation-settings] openRouterAccount=applied",
      "[creation-settings] openRouterAccount=unchanged",
      "[creation-settings] openRouterAccount=applied",
    ]);
  });

  it("skips with no_credential and creates nothing without the key", () => {
    const before = snapshot();
    expect(apply({ openRouterAccount: "adopt" })).toStrictEqual({ openRouterAccount: skipped("no_credential") });
    expect(snapshot()).toEqual(before);
  });

  it("skips with adopted_profile_disabled and changes nothing", () => {
    apply({ openRouterAccount: "adopt" }, routerEnv);
    accounts.retireAccountProfile(ROUTER_IDS[0]!);
    const before = snapshot();
    expect(apply({ openRouterAccount: "adopt" }, { ...routerEnv, OPENROUTER_API_KEY: `${ROUTER_KEY}-2` }))
      .toStrictEqual({ openRouterAccount: skipped("adopted_profile_disabled") });
    expect(snapshot()).toEqual(before);
  });

  it.each(["no RUNNER_TOKEN_SECRET", "a profile of a different kind"])("skips with resolution_failed with %s", (state) => {
    if (state === "a profile of a different kind") addExistingProfile(ROUTER_IDS[1]);
    const before = snapshot();
    const e = state === "no RUNNER_TOKEN_SECRET" ? { OPENROUTER_API_KEY: ROUTER_KEY } : routerEnv;
    expect(apply({ openRouterAccount: "adopt" }, e)).toStrictEqual({ openRouterAccount: skipped("resolution_failed") });
    expect(snapshot()).toEqual(before);
  });

  it.each(["disabled", "archived"] as const)("skips with resolution_failed when a %s profile of a different kind holds an adopted id", (status) => {
    addExistingProfile(ROUTER_IDS[0]);
    accounts.retireAccountProfile(ROUTER_IDS[0]!, status);
    const before = snapshot();
    expect(apply({ openRouterAccount: "adopt" }, routerEnv)).toStrictEqual({ openRouterAccount: skipped("resolution_failed") });
    expect(snapshot()).toEqual(before);
  });

  it("skips with resolution_failed when the secret store cannot be built", () => {
    const before = snapshot();
    expect(applyWith({ openRouterAccount: "adopt" }, {
      env: routerEnv, secrets: () => { throw new Error(ROUTER_KEY); }, log: (line) => logs.push(line),
    })).toStrictEqual({ openRouterAccount: skipped("resolution_failed") });
    expect(snapshot()).toEqual(before);
    expect(logs.join("\n")).not.toContain(ROUTER_KEY);
  });

  it.each(["configured", "", "Adopt"])("reports the value %j as unsupported and writes nothing", (value) => {
    const before = snapshot();
    expect(apply({ openRouterAccount: value }, routerEnv)).toStrictEqual({ openRouterAccount: unsupported("invalid_value") });
    expect(snapshot()).toEqual(before);
  });

  it("gives its own result beside stageDefaults when only the OpenRouter key is set", () => {
    expect(apply({ stageDefaults: "configured", openRouterAccount: "adopt" }, routerEnv)).toStrictEqual({
      stageDefaults: skipped("no_credential"), openRouterAccount: applied(),
    });
    expect(profileIds()).toEqual(ROUTER_IDS);
    expect(defaults()).toBeNull();
  });

  it("applies when defaults are already configured and leaves them unchanged", () => {
    apply({ stageDefaults: "configured" });
    const before = defaults();
    expect(apply({ stageDefaults: "configured", openRouterAccount: "adopt" }, { ...env, OPENROUTER_API_KEY: ROUTER_KEY }))
      .toStrictEqual({ stageDefaults: unchanged(), openRouterAccount: applied() });
    expect(defaults()).toStrictEqual(before);
    expect(projectRows()).toEqual([]);
  });
});

describe("repoPromptFiles", () => {
  it.each(["ignore", "use"])("persists %s, repeats unchanged, and switches values", async (value) => {
    const { REPO_PROMPT_FILES_KEY } = await import("../orchestrator-settings.js");
    const stored = () => dedup.getDb().prepare("SELECT value FROM settings WHERE key = ?").get(REPO_PROMPT_FILES_KEY);
    expect(apply({ repoPromptFiles: value })).toEqual({ repoPromptFiles: applied() });
    expect(stored()).toEqual({ value });
    expect(apply({ repoPromptFiles: value })).toEqual({ repoPromptFiles: unchanged() });
    const next = value === "ignore" ? "use" : "ignore";
    expect(apply({ repoPromptFiles: next })).toEqual({ repoPromptFiles: applied() });
    expect(stored()).toEqual({ value: next });
  });

  it("rejects other without writing", () => {
    const before = dedup.getDb().prepare("SELECT * FROM settings").all();
    expect(apply({ repoPromptFiles: "other" })).toEqual({ repoPromptFiles: unsupported("invalid_value") });
    expect(dedup.getDb().prepare("SELECT * FROM settings").all()).toEqual(before);
  });

  it("isolates a settings write failure from other names", () => {
    dedup.getDb().exec(`CREATE TRIGGER fail_repo_prompt_files BEFORE INSERT ON settings
      WHEN NEW.key = 'repo_prompt_files' BEGIN SELECT RAISE(FAIL, 'write failed'); END`);
    expect(apply({ repoPromptFiles: "ignore", stageDefaults: "configured", futureThing: "x" })).toEqual({
      repoPromptFiles: skipped("resolution_failed"),
      stageDefaults: applied(),
      futureThing: unsupported("unknown_setting"),
    });
  });

  it("still applies repoPromptFiles when stageDefaults fails", () => {
    expect(apply({ stageDefaults: "configured", repoPromptFiles: "ignore" }, {})).toEqual({
      stageDefaults: skipped("no_credential"), repoPromptFiles: applied(),
    });
  });
});

describe("a legacy defaults row written by a project opt-in", () => {
  it("does not block stageDefaults = configured", () => {
    addExistingProfile();
    accounts.setProjectStageConfig("opt-in-project", { version: 1, mode: "legacy", stages: stages("existing") });
    expect(accounts.setProjectConfigured("opt-in-project", true)).toBe(true);
    expect(accounts.getOrchestratorDefaults()?.config.mode).toBe("legacy");

    expect(apply({ stageDefaults: "configured" })).toStrictEqual({ stageDefaults: applied() });
    expect(accounts.getOrchestratorDefaults()?.config.mode).toBe("configured");
  });
});
