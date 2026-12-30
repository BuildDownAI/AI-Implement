import { accountCombinations } from "./helpers/account-combinations.js";
import { beforeEach, describe, expect, it } from "vitest";
import type * as StoreModule from "../agent-config-store.js";
import type * as DedupModule from "../dedup.js";
import type { StageAgentConfigurationV1 } from "../agent-config.js";
import { testDb, type TestDb } from "./helpers/test-db.js";

const MODULES = { dedup: () => import("../dedup.js"), store: () => import("../agent-config-store.js") };

let db: TestDb<typeof MODULES>;
let store: typeof StoreModule;
let dedup: typeof DedupModule;

beforeEach(async () => {
  db = await testDb({ modules: MODULES });
  ({ dedup, store } = db.modules);
});

const TABLES = [
  "model_account_profiles",
  "model_account_profile_revisions",
  "stage_agent_config_revisions",
];

function dump(): string {
  const db = dedup.getDb();
  return JSON.stringify(TABLES.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
}

const claudeProfile = (over: Partial<StoreModule.SaveAccountProfileRevisionInput> = {}): StoreModule.SaveAccountProfileRevisionInput => ({
  profileId: "claude-main",
  identity: "Claude Main",
  revision: 1,
  agent: "claude",
  provider: "anthropic",
  authMode: "anthropic-api-key",
  metadata: { credentialRef: "vault/claude-main" },
  ...over,
});

const codexProfile = (over: Partial<StoreModule.SaveAccountProfileRevisionInput> = {}): StoreModule.SaveAccountProfileRevisionInput => ({
  profileId: "codex-main",
  identity: "Codex Main",
  revision: 1,
  agent: "codex",
  provider: "openai",
  authMode: "openai-api-key",
  ...over,
});

function stage(profile: string, agent: "claude" | "codex", provider: "anthropic" | "openai") {
  return { agent, provider, model: "m-1", accountProfileId: profile, invocationTimeoutMs: 60_000 };
}

function defaults(): StageAgentConfigurationV1 {
  return {
    version: 1,
    mode: "configured",
    stages: {
      planning: stage("claude-main", "claude", "anthropic"),
      implementation: stage("codex-main", "codex", "openai"),
      review: stage("claude-main", "claude", "anthropic"),
    },
  };
}

function seed(): void {
  store.saveAccountProfileRevision(claudeProfile());
  store.saveAccountProfileRevision(codexProfile());
  store.setOrchestratorDefaults(defaults());
}

describe("stage inputs fingerprint", () => {
  it("changes with a profile revision, a retired profile and the project head", () => {
    seed();
    store.setProjectConfigured("AII", true);
    const base = store.readStageInputsFingerprint("AII");
    expect(store.readStageInputsFingerprint("AII")).toBe(base);

    store.saveAccountProfileRevision(codexProfile({ revision: 2 }));
    const afterRevision = store.readStageInputsFingerprint("AII");
    expect(afterRevision).not.toBe(base);

    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { planning: stage("codex-main", "codex", "openai") } } as StageAgentConfigurationV1);
    const afterProject = store.readStageInputsFingerprint("AII");
    expect(afterProject).not.toBe(afterRevision);

    store.retireAccountProfile("claude-main", "disabled");
    expect(store.readStageInputsFingerprint("AII")).not.toBe(afterProject);
  });
});

describe("profiles", () => {
  it.each(accountCombinations)("save combination $agent/$provider/$authMode: $permitted", ({ permitted, ...combo }) => {
    const before = dump();
    const save = () => store.saveAccountProfileRevision(claudeProfile(combo));
    if (permitted) expect(save().authMode).toBe(combo.authMode);
    else { expect(save).toThrow("combination is unsupported"); expect(dump()).toBe(before); }
  });

  it.each([
    ["claude", "anthropic", "anthropic-api-key"],
    ["claude", "anthropic", "claude-subscription"],
    ["claude", "bedrock", "bedrock"],
    ["codex", "openai", "openai-api-key"],
    ["codex", "openai", "codex-subscription"],
  ] as const)("accepts %s/%s/%s", (agent, provider, authMode) => {
    const p = store.saveAccountProfileRevision(claudeProfile({ profileId: "p", agent, provider, authMode }));
    expect(p.authMode).toBe(authMode);
  });

  it.each([
    ["claude", "openai", "openai-api-key"],
    ["claude", "anthropic", "codex-subscription"],
    ["claude", "bedrock", "anthropic-api-key"],
    ["codex", "anthropic", "anthropic-api-key"],
    ["codex", "openai", "claude-subscription"],
    ["codex", "openai", "bedrock"],
  ] as const)("rejects mismatch %s/%s/%s without changes", (agent, provider, authMode) => {
    const before = dump();
    expect(() => store.saveAccountProfileRevision(claudeProfile({ agent, provider, authMode }))).toThrow("profile agent/provider/authentication combination is unsupported");
    expect(dump()).toBe(before);
  });

  it("rejects malformed input without changes", () => {
    store.saveAccountProfileRevision(claudeProfile());
    const before = dump();
    for (const bad of [
      claudeProfile({ revision: 0 }),
      claudeProfile({ revision: 1.5 }),
      claudeProfile({ revision: 1 }),
      claudeProfile({ identity: " " }),
      claudeProfile({ identity: "sk-test-abc" }),
      claudeProfile({ profileId: "" }),
      claudeProfile({ revision: 2, metadata: { credentialRef: "sk-test-abcdef" } }),
      claudeProfile({ revision: 2, metadata: { apiKey: "x" } as never }),
    ]) {
      expect(() => store.saveAccountProfileRevision(bad)).toThrow();
    }
    expect(dump()).toBe(before);
  });

  it("appends revisions, keeps old ones readable and retires without deleting", () => {
    seed();
    store.saveAccountProfileRevision(claudeProfile({ revision: 2, identity: "Claude Renamed" }));
    const revRows = () => dedup.getDb().prepare("SELECT COUNT(*) c FROM model_account_profile_revisions").get() as { c: number };
    const count = revRows().c;
    expect(store.getAccountProfileRevision("claude-main", 1)?.identity).toBe("Claude Main");
    expect(store.getAccountProfile("claude-main")?.identity).toBe("Claude Renamed");
    const retired = store.retireAccountProfile("claude-main", "archived");
    expect(retired.status).toBe("archived");
    expect(revRows().c).toBe(count);
    expect(store.getAccountProfileRevision("claude-main", 1)?.identity).toBe("Claude Main");
    expect(store.listAccountProfiles().map((p) => p.profileId)).toEqual(["claude-main", "codex-main"]);
    expect(() => store.retireAccountProfile("missing")).toThrow();
  });

  it("projections never expose metadata or credential references", () => {
    store.saveAccountProfileRevision(claudeProfile({ metadata: { credentialRef: "vault/secret-ref-1" } }));
    const json = JSON.stringify([store.getAccountProfile("claude-main"), store.listAccountProfiles(), store.getAccountProfileRevision("claude-main", 1)]);
    expect(json).not.toContain("secret-ref-1");
    expect(json).not.toContain("metadata");
    expect(store.lookupCredentialReference("claude-main", 1)).toBe("vault/secret-ref-1");
  });

  describe("deleteAccountProfile", () => {
    const PROFILE_TABLES = ["model_account_profiles", "model_account_profile_revisions", "chatgpt_pairing_codes"];
    const rowsOf = (profileId: string) => PROFILE_TABLES.map((table) =>
      dedup.getDb().prepare(`SELECT * FROM ${table} WHERE profile_id = ? ORDER BY rowid`).all(profileId));
    const run = (sql: string, ...params: unknown[]) => dedup.getDb().prepare(sql).run(...params);

    function account(profileId: string, status: "active" | "disabled" | "archived" = "archived"): void {
      store.saveAccountProfileRevision(claudeProfile({ profileId }));
      store.saveAccountProfileRevision(claudeProfile({ profileId, revision: 2, status }));
      run("INSERT INTO chatgpt_pairing_codes (code_hash, profile_id, expires_at, created_at) VALUES (?, ?, 1, 1)", `hash-${profileId}`, profileId);
    }

    const snapshot = (profileId: string) => run(
      `INSERT INTO run_agent_config_snapshots
         (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
       VALUES ('s1', 'd1', 'AII', ?, '{}', '[]', 1)`,
      JSON.stringify({ stages: { review: { accountProfileId: profileId } } }),
    );
    const configRevision = (profileId: string) => run(
      `INSERT INTO stage_agent_config_revisions
         (config_revision_id, scope_kind, scope_key, version, revision, config_json, created_at)
       VALUES ('c1', 'project', 'AII', 1, 1, ?, 1)`,
      JSON.stringify({ stages: { review: { accountProfileId: profileId } } }),
    );

    it("deletes an archived account with its revisions and pairing codes and keeps other accounts", () => {
      account("old-1");
      account("old-10");
      configRevision("old-10");
      snapshot("old-10");
      const other = JSON.stringify(rowsOf("old-10"));
      expect(store.deleteAccountProfile("old-1")).toBe("deleted");
      expect(rowsOf("old-1")).toEqual([[], [], []]);
      expect(JSON.stringify(rowsOf("old-10"))).toBe(other);
    });

    it("answers not_found for an unknown id", () => {
      expect(store.deleteAccountProfile("missing")).toBe("not_found");
    });

    it.each(["active", "disabled"] as const)("answers not_archived for an %s account", (status) => {
      account("old-1", status);
      const before = JSON.stringify(rowsOf("old-1"));
      expect(store.deleteAccountProfile("old-1")).toBe("not_archived");
      expect(JSON.stringify(rowsOf("old-1"))).toBe(before);
    });

    it.each([
      ["model_profile_reservations", () => run(
        "INSERT INTO model_profile_reservations (reservation_id, profile_id, dispatch_id, owner_generation, owner_kind, reserved_at) VALUES ('r1', 'old-1', 'd1', 1, 'run', 1)")],
      ["model_session_generations", () => run(
        "INSERT INTO model_session_generations (profile_id, owner_generation, checkpoint_sequence, encrypted_session_state, encryption_key_id, nonce, auth_tag, checkpointed_at) VALUES ('old-1', 1, 0, x'00', 'k', x'00', x'00', 1)")],
      ["model_credential_grant_profiles", () => run(
        "INSERT INTO model_credential_grant_profiles (grant_id, stage, profile_id, profile_revision) VALUES ('g1', 'review', 'old-1', 1)")],
      ["model_invocation_attribution", () => run(
        `INSERT INTO model_invocation_attribution (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at)
         VALUES ('i1', 'd1', 'review', 'old-1', 1, 'claude', 'anthropic', 'm', 'anthropic-api-key', 'succeeded', 1)`)],
      ["stage_agent_config_revisions", () => configRevision("old-1")],
      ["run_agent_config_snapshots", () => snapshot("old-1")],
    ])("answers in_use for a row in %s and deletes nothing", (_source, insert) => {
      account("old-1");
      insert();
      const before = JSON.stringify(rowsOf("old-1"));
      expect(store.deleteAccountProfile("old-1")).toBe("in_use");
      expect(JSON.stringify(rowsOf("old-1"))).toBe(before);
    });

    it("answers in_use for an account that only an older config revision names", () => {
      seed();
      store.saveAccountProfileRevision(claudeProfile({ profileId: "claude-next" }));
      const next = defaults();
      next.stages!.planning = stage("claude-next", "claude", "anthropic");
      next.stages!.review = stage("claude-next", "claude", "anthropic");
      store.setOrchestratorDefaults(next);
      store.retireAccountProfile("claude-main", "archived");
      expect(store.deleteAccountProfile("claude-main")).toBe("in_use");
    });

    it("keeps every row when one of the deletes fails", () => {
      account("old-1");
      dedup.getDb().exec("CREATE TRIGGER block_delete BEFORE DELETE ON model_account_profiles BEGIN SELECT RAISE(ABORT, 'blocked'); END");
      const before = JSON.stringify(rowsOf("old-1"));
      expect(() => store.deleteAccountProfile("old-1")).toThrow("blocked");
      expect(JSON.stringify(rowsOf("old-1"))).toBe(before);
    });
  });

  it("credential resolver seam is replaceable", () => {
    store.setCredentialReferenceResolver({ lookup: (id, rev) => `fake/${id}/${rev}` });
    expect(store.lookupCredentialReference("a", 3)).toBe("fake/a/3");
    store.setCredentialReferenceResolver(null);
    expect(store.lookupCredentialReference("a", 3)).toBeNull();
  });
});

describe("stage configuration", () => {
  it("defaults to not opted in and legacy", () => {
    expect(store.isProjectConfigured("AII")).toBe(false);
    expect(store.resolveProjectStageConfig("AII").resolution).toEqual({ mode: "legacy" });
    store.setProjectConfigured("AII", false);
    expect(store.getProjectStageConfig("AII")).toBeNull();
  });

  it("refuses an incomplete project, naming the stage and field, and writes nothing", () => {
    const before = dump();
    expect(() => store.setProjectConfigured("AII", true)).toThrow("planning.agent is required: the orchestrator has no stage defaults");
    expect(dump()).toBe(before);
    expect(store.isProjectConfigured("AII")).toBe(false);
  });

  it("preserves stages across mode changes and appends nothing for unchanged modes", () => {
    seed();
    const stages = { review: { model: "project-review" } };
    store.setProjectStageConfig("AII", { version: 1, mode: "legacy", stages });
    for (const configured of [true, false]) {
      store.setProjectConfigured("AII", configured);
      expect(store.getProjectStageConfig("AII")?.config).toEqual({
        version: 1, mode: configured ? "configured" : "legacy", stages,
      });
      const before = dump();
      store.setProjectConfigured("AII", configured);
      expect(dump()).toBe(before);
    }
    store.saveAccountProfileRevision(claudeProfile({ revision: 2, status: "disabled" }));
    const before = dump();
    expect(() => store.setProjectConfigured("AII", true)).toThrow();
    expect(dump()).toBe(before);
  });

  it("opts in, inherits defaults, and clearing an override restores inheritance", () => {
    seed();
    store.saveAccountProfileRevision(codexProfile({ profileId: "codex-alt" }));
    store.setProjectConfigured("AII", true);
    expect(store.isProjectConfigured("AII")).toBe(true);
    store.setProjectStageConfig("AII", {
      version: 1,
      mode: "configured",
      stages: { implementation: { accountProfileId: "codex-alt", model: "m-2" } },
    });
    let r = store.resolveProjectStageConfig("AII");
    if (r.resolution.mode !== "configured") throw new Error("expected configured");
    expect(r.resolution.stages.implementation.accountProfileId).toBe("codex-alt");
    expect(r.resolution.sources.implementation.model).toBe("project");
    expect(r.configRevisionIds).toHaveLength(2);
    expect(r.configRevisionIds).toEqual([r.configReferences!.orchestratorDefault.configRevisionId, r.configReferences!.project.configRevisionId]);

    const cleared = store.clearProjectStageField("AII", "implementation", "accountProfileId");
    expect(cleared.revision).toBe(3);
    expect(cleared.supersedesRevisionId).not.toBeNull();
    r = store.resolveProjectStageConfig("AII");
    if (r.resolution.mode !== "configured") throw new Error("expected configured");
    expect(r.resolution.stages.implementation.accountProfileId).toBe("codex-main");
    expect(r.resolution.sources.implementation.accountProfileId).toBe("orchestrator-default");

    store.setProjectConfigured("AII", false);
    expect(store.resolveProjectStageConfig("AII").resolution).toEqual({ mode: "legacy" });
  });

  it("rejects invalid writes atomically", () => {
    seed();
    store.setProjectConfigured("AII", true);
    const before = dump();
    const bad: StageAgentConfigurationV1[] = [
      { version: 1, mode: "configured", stages: { bogus: {} } as never },
      { version: 1, mode: "configured", stages: { review: { bogusField: 1 } as never } },
      { version: 1, mode: "configured", stages: { review: { accountProfileId: "nope" } } },
      { version: 1, mode: "configured", stages: { review: { agent: "codex" } } },
      { version: 2 as never, mode: "configured" },
    ];
    for (const config of bad) expect(() => store.setProjectStageConfig("AII", config)).toThrow();
    expect(() => store.clearProjectStageField("OTHER", "review", "model")).toThrow();
    expect(() => store.setOrchestratorDefaults({ version: 1, mode: "configured", stages: {} })).toThrow();
    expect(dump()).toBe(before);
  });

  it("disabled or archived profiles fail new resolution while retire still works", () => {
    seed();
    store.setProjectConfigured("AII", true);
    store.retireAccountProfile("codex-main");
    expect(() => store.resolveProjectStageConfig("AII")).toThrow(/disabled/);
    expect(store.getAccountProfileRevision("codex-main", 1)?.status).toBe("disabled");

    store.saveAccountProfileRevision(codexProfile({ revision: 2, status: "active" }));
    expect(store.resolveProjectStageConfig("AII").resolution.mode).toBe("configured");
    store.retireAccountProfile("codex-main", "archived");
    expect(() => store.resolveProjectStageConfig("AII")).toThrow();
  });

  it("reads reproduce writes across restart", async () => {
    seed();
    store.setProjectConfigured("AII", true);
    store.saveAccountProfileRevision(claudeProfile({ revision: 2 }));
    const profiles = store.listAccountProfiles();
    const defaultsRow = store.getOrchestratorDefaults();
    const projectRow = store.getProjectStageConfig("AII");
    const resolved = store.resolveProjectStageConfig("AII");
    ({ dedup, store } = await db.reopen());
    expect(store.listAccountProfiles()).toEqual(profiles);
    expect(store.getOrchestratorDefaults()).toEqual(defaultsRow);
    expect(store.getProjectStageConfig("AII")).toEqual(projectRow);
    expect(store.isProjectConfigured("AII")).toBe(true);
    expect(store.resolveProjectStageConfig("AII")).toEqual(resolved);
    expect(store.getAccountProfileRevision("claude-main", 1)?.revision).toBe(1);
  });

  it("snapshots of resolved profiles carry no credential references", () => {
    seed();
    store.setProjectConfigured("AII", true);
    const json = JSON.stringify(store.resolveProjectStageConfig("AII"));
    expect(json).not.toContain("vault/claude-main");
    expect(json).not.toContain("metadata");
  });
});

describe("the defaults row an opt-in writes", () => {
  const orchestratorRows = () => dedup.getDb().prepare(
    "SELECT config_json FROM stage_agent_config_revisions WHERE scope_kind = 'orchestrator' ORDER BY rowid",
  ).all() as { config_json: string }[];
  const completeStages = {
    planning: stage("claude-main", "claude", "anthropic"),
    implementation: stage("codex-main", "codex", "openai"),
    review: stage("claude-main", "claude", "anthropic"),
  };

  it("writes one legacy defaults row on the first successful opt-in and no second row", () => {
    store.saveAccountProfileRevision(claudeProfile());
    store.saveAccountProfileRevision(codexProfile());
    store.setProjectStageConfig("AII", { version: 1, mode: "legacy", stages: completeStages });
    expect(orchestratorRows()).toEqual([]);
    expect(store.setProjectConfigured("AII", true)).toBe(true);
    expect(orchestratorRows()).toEqual([{ config_json: JSON.stringify({ version: 1, mode: "legacy" }) }]);
    const resolution = store.resolveProjectStageConfig("AII");
    if (resolution.resolution.mode !== "configured") throw new Error("expected configured");
    for (const stage of ["planning", "implementation", "review"] as const) {
      expect(resolution.resolution.sources[stage]).toEqual({
        agent: "project", provider: "project", model: "project", accountProfileId: "project", invocationTimeoutMs: "project",
      });
    }
    expect(resolution.configReferences!.orchestratorDefault.configRevisionId).toBe(store.getOrchestratorDefaults()!.configRevisionId);
    store.setProjectConfigured("AII", false);
    store.setProjectConfigured("AII", true);
    expect(orchestratorRows()).toHaveLength(1);
  });

  it("writes no defaults row when the opt-in is refused", () => {
    store.saveAccountProfileRevision(claudeProfile());
    store.saveAccountProfileRevision(codexProfile());
    store.setProjectStageConfig("AII", { version: 1, mode: "legacy", stages: { planning: stage("claude-main", "claude", "anthropic") } });
    expect(() => store.setProjectConfigured("AII", true)).toThrow("implementation.agent is required: the orchestrator has no stage defaults");
    expect(orchestratorRows()).toEqual([]);
    expect(store.isProjectConfigured("AII")).toBe(false);
  });

  it("writes no orchestrator row when a defaults row already exists", () => {
    seed();
    const before = orchestratorRows().length;
    store.setProjectConfigured("AII", true);
    expect(orchestratorRows()).toHaveLength(before);
  });
});

describe("config references and frozen snapshots", () => {
  const rowById = (id: string) =>
    dedup.getDb().prepare("SELECT config_revision_id, revision, config_json FROM stage_agent_config_revisions WHERE config_revision_id = ?").get(id) as
      | { config_revision_id: string; revision: number; config_json: string }
      | undefined;

  function optIn(): void {
    seed();
    store.setProjectConfigured("AII", true);
  }

  it("legacy resolution has no references or ids", () => {
    expect(store.resolveProjectStageConfig("AII")).toEqual({ resolution: { mode: "legacy" }, configRevisionIds: [] });
    seed();
    expect(store.resolveProjectStageConfig("AII").configReferences).toBeUndefined();
  });

  it("returns exact row ids and revisions for both layers", () => {
    optIn();
    const r = store.resolveProjectStageConfig("AII");
    const d = store.getOrchestratorDefaults()!;
    const p = store.getProjectStageConfig("AII")!;
    expect(r.configReferences).toEqual({
      orchestratorDefault: { configRevisionId: d.configRevisionId, revision: d.revision },
      project: { configRevisionId: p.configRevisionId, revision: p.revision },
    });
    expect(r.configRevisionIds).toEqual([d.configRevisionId, p.configRevisionId]);
  });

  it("builds a snapshot from real resolution that validates and round-trips", async () => {
    optIn();
    const r = store.resolveProjectStageConfig("AII");
    if (r.resolution.mode !== "configured" || !r.configReferences) throw new Error("expected configured");
    const snapshot = {
      version: 1 as const,
      snapshotId: "snap-store",
      configRevisions: r.configReferences,
      stages: r.resolution.stages,
      sources: r.resolution.sources,
      profiles: r.resolution.profiles,
    };
    const rc = await import("../run-config.js");
    expect(rc.validateResolvedAgentSnapshot(snapshot)).toEqual(snapshot);
    const cfg = { v: 1, issue: { id: "1", identifier: "A-1", title: "t", description: "d" }, agentConfig: snapshot } as unknown as Parameters<typeof rc.encodeRunConfig>[0];
    expect(rc.decodeRunConfig(rc.encodeRunConfig(cfg)).agentConfig).toEqual(snapshot);
  });

  it("referenced rows keep identity after later edits", () => {
    optIn();
    const before = store.resolveProjectStageConfig("AII").configReferences!;
    const frozen = {
      d: rowById(before.orchestratorDefault.configRevisionId)!,
      p: rowById(before.project.configRevisionId)!,
    };
    store.setOrchestratorDefaults({ ...defaults(), stages: { ...defaults().stages, review: stage("codex-main", "codex", "openai") } });
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { review: { model: "m-9" } } });
    const after = store.resolveProjectStageConfig("AII").configReferences!;
    expect(after.orchestratorDefault.configRevisionId).not.toBe(before.orchestratorDefault.configRevisionId);
    expect(after.orchestratorDefault.revision).toBeGreaterThan(before.orchestratorDefault.revision);
    expect(after.project.configRevisionId).not.toBe(before.project.configRevisionId);
    expect(after.project.revision).toBeGreaterThan(before.project.revision);
    expect(rowById(before.orchestratorDefault.configRevisionId)).toEqual(frozen.d);
    expect(rowById(before.project.configRevisionId)).toEqual(frozen.p);
    expect(frozen.d.revision).toBe(before.orchestratorDefault.revision);
    expect(frozen.p.revision).toBe(before.project.revision);
  });
});

describe("stored fallback models", () => {
  it("rejects a project primary matching an inherited fallback without appending a revision", () => {
    store.saveAccountProfileRevision(claudeProfile());
    store.saveAccountProfileRevision(codexProfile());
    const config = defaults();
    config.stages!.review!.fallbackModel = "backup";
    store.setOrchestratorDefaults(config);
    store.setProjectConfigured("AII", true);
    const before = dump();

    expect(() => store.setProjectStageConfig("AII", {
      version: 1,
      mode: "configured",
      stages: { review: { model: "backup" } },
    })).toThrow(/review.*fallbackModel/);
    expect(dump()).toBe(before);
  });

  it("rejects malformed fallbacks even in legacy mode without appending a revision", () => {
    for (const fallbackModel of ["", "   ", 123]) {
      const before = dump();
      const config = { version: 1, mode: "legacy", stages: { review: { fallbackModel } } } as StageAgentConfigurationV1;
      expect(() => store.setOrchestratorDefaults(config)).toThrow(/review.*fallbackModel/);
      expect(() => store.setProjectStageConfig("AII", config)).toThrow(/review.*fallbackModel/);
      expect(dump()).toBe(before);
    }
  });

  it("validates resolved equality and clears project fallback to inheritance", () => {
    store.saveAccountProfileRevision(claudeProfile());
    store.saveAccountProfileRevision(codexProfile());
    const config = defaults();
    config.stages!.review!.fallbackModel = "backup";
    store.setOrchestratorDefaults(config);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { review: { fallbackModel: "project-backup" } } });
    store.clearProjectStageField("AII", "review", "fallbackModel");
    const result = store.resolveProjectStageConfig("AII").resolution;
    if (result.mode !== "configured") throw new Error("expected configured");
    expect(result.fallbackModels).toEqual({ review: "backup" });
    const before = dump();
    expect(() => store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: { review: { fallbackModel: "m-1" } } })).toThrow(/review.*fallbackModel/);
    config.stages!.review!.fallbackModel = "m-1";
    expect(() => store.setOrchestratorDefaults(config)).toThrow(/review.*fallbackModel/);
    expect(dump()).toBe(before);
  });
});

describe("default account list writes", () => {
  beforeEach(() => {
    store.saveAccountProfileRevision(claudeProfile());
    store.saveAccountProfileRevision(codexProfile());
  });
  it("flattens one entry", () => {
    const config = defaults();
    config.stages!.planning!.accounts = [{ accountProfileId: "claude-main", model: "chosen" }];
    const saved = store.setOrchestratorDefaults(config);
    expect(saved.config.stages!.planning).not.toHaveProperty("accounts");
    expect(saved.config.stages!.planning!.model).toBe("chosen");
  });
  it.each([
    { entries: {} as never, message: "planning.accounts[0] must be a non-empty account list" },
    { entries: [null] as never, message: "planning.accounts[0] is malformed" },
    { entries: [{ accountProfileId: "claude-main" }] as never, message: "planning.accounts[0] is malformed" },
    { entries: [{ accountProfileId: "claude-main", model: "m", extra: true }] as never, message: "planning.accounts[0] is malformed" },
    { entries: [], message: "planning.accounts[0] must be a non-empty account list" },
    { entries: [{ accountProfileId: "missing", model: "m" }], message: "planning.accounts[0] does not resolve" },
    { entries: [{ accountProfileId: "claude-main", model: "m" }, { accountProfileId: "claude-main", model: "m" }], message: "planning.accounts[1] repeats a profile" },
    { entries: [{ accountProfileId: "claude-main", model: "m" }, { accountProfileId: "codex-main", model: "" }], message: "planning.accounts[1] requires a model for another agent" },
  ])("refuses $message without writing", ({ entries, message }) => {
    const config = defaults();
    config.stages!.planning!.accounts = entries;
    const before = dump();
    expect(() => store.setOrchestratorDefaults(config)).toThrow(new Error(message));
    expect(dump()).toBe(before);
  });
  it("keeps a subscription account followed by paid accounts, in order", () => {
    store.saveAccountProfileRevision(claudeProfile({ profileId: "plan", authMode: "claude-subscription" }));
    store.saveAccountProfileRevision(claudeProfile({ profileId: "router", provider: "openrouter", authMode: "openrouter-api-key" }));
    store.saveAccountProfileRevision(claudeProfile({ profileId: "brk", provider: "bedrock", authMode: "bedrock" }));
    const config = defaults();
    config.stages!.planning!.accounts = [
      { accountProfileId: "plan", model: "m" },
      { accountProfileId: "router", model: "m" },
      { accountProfileId: "brk", model: "m" },
    ];
    const saved = store.setOrchestratorDefaults(config);
    expect(saved.config.stages!.planning!.accounts).toEqual([
      { accountProfileId: "plan", model: "m" },
      { accountProfileId: "router", model: "m" },
      { accountProfileId: "brk", model: "m" },
    ]);
  });

  it("keeps a paid entry after a Claude subscription, and the stored order", () => {
    store.saveAccountProfileRevision(claudeProfile({ profileId: "plan", authMode: "claude-subscription" }));
    const config = defaults();
    config.stages!.planning!.accounts = [{ accountProfileId: "claude-main", model: "m" }, { accountProfileId: "plan", model: "" }];
    expect(store.setOrchestratorDefaults(config).config.stages!.planning!.accounts).toEqual([
      { accountProfileId: "claude-main", model: "m" },
      { accountProfileId: "plan", model: "" },
    ]);
    config.stages!.planning!.accounts = [{ accountProfileId: "plan", model: "m" }, { accountProfileId: "claude-main", model: "m" }];
    expect(store.setOrchestratorDefaults(config).config.stages!.planning!.accounts).toEqual([
      { accountProfileId: "plan", model: "m" },
      { accountProfileId: "claude-main", model: "m" },
    ]);
  });
});

it("refuses disabled entries even when a preceding entry passes", () => {
  store.saveAccountProfileRevision(claudeProfile());
  store.saveAccountProfileRevision(codexProfile());
  store.retireAccountProfile("codex-main");
  const config = defaults();
  config.stages!.planning!.accounts = [{ accountProfileId: "claude-main", model: "m" }, { accountProfileId: "codex-main", model: "codex" }];
  const before = dump();
  expect(() => store.setOrchestratorDefaults(config)).toThrow(new Error("planning.accounts[1] does not resolve"));
  expect(dump()).toBe(before);
});


it("refuses a historical incompatible profile without writing", () => {
  store.saveAccountProfileRevision(claudeProfile());
  dedup.getDb().exec("DROP TRIGGER trg_model_account_profile_revisions_immutable");
  dedup.getDb().prepare("UPDATE model_account_profile_revisions SET provider = 'openai' WHERE profile_id = 'claude-main'").run();
  const config = defaults();
  config.stages!.planning!.accounts = [{ accountProfileId: "claude-main", model: "m" }];
  const before = dump();
  expect(() => store.setOrchestratorDefaults(config)).toThrow(new Error("planning.accounts[0] does not resolve"));
  expect(dump()).toBe(before);
});

describe("stored A/B test toggle", () => {
  it.each(["legacy", "configured"] as const)("clears optional implementation metadata in %s mode", (mode) => {
    seed();
    for (const abTest of [true, false]) {
      const saved = store.setProjectStageConfig("AII", {
        version: 1, mode, stages: { implementation: { model: "custom-model", abTest }, review: { model: "review-model" } },
      });
      const beforeResolution = store.resolveProjectStageConfig("AII").resolution;
      const cleared = store.clearProjectStageField("AII", "implementation", "abTest");
      expect(cleared.revision).toBe(saved.revision + 1);
      expect(cleared.supersedesRevisionId).toBe(saved.configRevisionId);
      expect(cleared.config).toEqual({
        version: 1, mode, stages: { implementation: { model: "custom-model" }, review: { model: "review-model" } },
      });
      expect(store.getProjectStageConfig("AII")!.config).toEqual(cleared.config);
      expect(store.resolveProjectStageConfig("AII").resolution).toEqual(beforeResolution);
    }
  });
  it.each(["legacy", "configured"] as const)("clears review metadata and rejects unknown stages in %s mode", (mode) => {
    seed();
    store.setProjectStageConfig("AII", { version: 1, mode, stages: { implementation: { abTest: true } } });
    for (const stage of ["review"] as const) {
      expect(() => store.clearProjectStageField("AII", stage, "abTest")).not.toThrow();
    }
    expect(() => store.clearProjectStageField("AII", "planning", "abTest")).not.toThrow();
    expect(() => store.clearProjectStageField("AII", "unknown" as never, "abTest")).toThrow("unknown stage");
  });
  it.each(["legacy", "configured"] as const)("round-trips booleans and old configs in %s mode", (mode) => {
    seed();
    for (const patch of [{}, { abTest: true }, { abTest: false }]) {
      const config: StageAgentConfigurationV1 = { version: 1, mode, stages: { implementation: patch } };
      store.setProjectStageConfig("AII", config);
      expect(store.getProjectStageConfig("AII")!.config).toEqual(config);
    }
  });
  it.each(["legacy", "configured"] as const)("rejects invalid project writes atomically in %s mode", (mode) => {
    seed();
    const before = dump();
    for (const [stage, value] of [["implementation", null], ["implementation", "true"], ["implementation", 1], ["review", "true"]]) {
      expect(() => store.setProjectStageConfig("AII", {
        version: 1, mode, stages: { [stage as string]: { abTest: value } },
      } as StageAgentConfigurationV1)).toThrow();
      expect(dump()).toBe(before);
    }
    expect(() => store.setProjectStageConfig("AII", { version: 1, mode, stages: { planning: { abTest: true } } })).not.toThrow();
  });
  it.each(["planning", "implementation", "review"])("rejects defaults %s without appending a revision", (stage) => {
    seed();
    const before = dump();
    expect(() => store.setOrchestratorDefaults({
      ...defaults(), stages: { ...defaults().stages, [stage]: { abTest: false } },
    })).toThrow("only supported");
    expect(dump()).toBe(before);
  });

  it.each(["legacy", "configured"] as const)("accepts planning and review metadata in %s mode", (mode) => {
    seed();
    store.saveAccountProfileRevision(claudeProfile({ profileId: "claude-fallback" }));
    const config: StageAgentConfigurationV1 = {
      version: 1, mode, stages: { planning: { abTest: true, fallbackAccountProfileId: "claude-fallback", fallbackModel: "m" }, review: { abTest: true, fallbackAccountProfileId: "claude-fallback", fallbackModel: "m" } },
    };
    expect(() => store.setProjectStageConfig("AII", config)).not.toThrow();
    expect(store.getProjectStageConfig("AII")!.config).toEqual(config);
  });

  it.each(["legacy", "configured"] as const)("accepts and retains two stages under test in %s mode", (mode) => {
    seed();
    store.saveAccountProfileRevision(claudeProfile({ profileId: "claude-fallback" }));
    store.setProjectStageConfig("AII", { version: 1, mode, stages: { implementation: { abTest: true } } });
    const saved = store.setProjectStageConfig("AII", {
      version: 1, mode, stages: { implementation: { abTest: true }, planning: { abTest: true } },
    });
    expect(saved.config.stages).toEqual({ implementation: { abTest: true }, planning: { abTest: true } });
    expect(store.getProjectStageConfig("AII")!.config.stages).toEqual({ implementation: { abTest: true }, planning: { abTest: true } });
  });

  it.each(["legacy", "configured"] as const)("accepts moving the test from implementation to planning in one request in %s mode", (mode) => {
    seed();
    store.setProjectStageConfig("AII", { version: 1, mode, stages: { implementation: { abTest: true } } });
    const saved = store.setProjectStageConfig("AII", {
      version: 1, mode, stages: { implementation: { abTest: false }, planning: { abTest: true } },
    });
    expect(saved.config.stages).toEqual({ implementation: { abTest: false }, planning: { abTest: true } });
  });
});

describe("stored project fallback account", () => {
  it("stores, resolves and clears the implementation fallback account", () => {
    seed();
    store.saveAccountProfileRevision(claudeProfile({ profileId: "claude-fallback", identity: "Fallback" }));
    store.setProjectConfigured("AII", true);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: {
      implementation: { fallbackAccountProfileId: "claude-fallback", fallbackModel: "fallback-model" },
    } });
    const resolved = store.resolveProjectStageConfig("AII").resolution;
    if (resolved.mode !== "configured") throw new Error("expected configured");
    expect(resolved.accountEntries!.implementation!.map(e => [e.accountProfileId, e.model])).toEqual([
      ["codex-main", "m-1"], ["claude-fallback", "fallback-model"],
    ]);
    expect(resolved.fallbackModels).toEqual({});

    const cleared = store.clearProjectStageField("AII", "implementation", "fallbackAccountProfileId");
    expect(cleared.config.stages!.implementation).not.toHaveProperty("fallbackAccountProfileId");
    expect(cleared.config.stages!.implementation).toEqual({ fallbackModel: "fallback-model" });
    // The cleared key is absent in the stored config too, not stored as null.
    expect(store.getProjectStageConfig("AII")!.config.stages!.implementation).not.toHaveProperty("fallbackAccountProfileId");
    const after = store.resolveProjectStageConfig("AII").resolution;
    if (after.mode !== "configured") throw new Error("expected configured");
    expect(after.fallbackModels).toEqual({ implementation: "fallback-model" });
  });

  it.each([
    { name: "defaults", stage: "implementation", patch: { fallbackAccountProfileId: "claude-main", fallbackModel: "m" }, defaults: true },
    { name: "review defaults", stage: "review", patch: { fallbackAccountProfileId: "claude-main", fallbackModel: "m" }, defaults: true },
    { name: "review", stage: "review", patch: { fallbackAccountProfileId: "claude-main", fallbackModel: "m-1" }, defaults: false },
    { name: "missing model", stage: "implementation", patch: { fallbackAccountProfileId: "claude-main" }, defaults: false },
    { name: "entry 1", stage: "implementation", patch: { fallbackAccountProfileId: "codex-main", fallbackModel: "m-1" }, defaults: false },
    { name: "unknown profile", stage: "implementation", patch: { fallbackAccountProfileId: "missing", fallbackModel: "m" }, defaults: false },
  ])("refuses $name without writing", ({ stage, patch, defaults: isDefaults }) => {
    seed();
    const config = isDefaults
      ? { ...defaults(), stages: { ...defaults().stages, [stage]: { ...defaults().stages![stage as "planning"], ...patch } } }
      : { version: 1 as const, mode: "configured" as const, stages: { [stage]: patch } };
    const before = dump();
    expect(() => isDefaults ? store.setOrchestratorDefaults(config as StageAgentConfigurationV1) : store.setProjectStageConfig("AII", config as StageAgentConfigurationV1)).toThrow(stage === "review" && !isDefaults ? "must differ from the account of entry 1" : undefined);
    expect(dump()).toBe(before);
  });

  it("stores a planning fallback account without changing planning resolution", () => {
    seed();
    store.saveAccountProfileRevision(claudeProfile({ profileId: "claude-fallback" }));
    const withPlanningFallback = defaults();
    withPlanningFallback.stages!.planning!.fallbackModel = "default-planning-fallback";
    store.setOrchestratorDefaults(withPlanningFallback);
    store.setProjectConfigured("AII", true);
    const baseline = store.resolveProjectStageConfig("AII").resolution;
    const saved = store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: {
      planning: { fallbackAccountProfileId: "claude-fallback", fallbackModel: "paired-model" },
    } });
    expect(saved.config.stages!.planning).toEqual({ fallbackAccountProfileId: "claude-fallback", fallbackModel: "paired-model" });
    const resolved = store.resolveProjectStageConfig("AII").resolution;
    if (resolved.mode !== "configured" || baseline.mode !== "configured") throw new Error("expected configured");
    expect(resolved.stages.planning).toEqual(baseline.stages.planning);
    expect(resolved.sources.planning).toEqual(baseline.sources.planning);
    expect(resolved.fallbackModels).toEqual(baseline.fallbackModels);
    expect(resolved.fallbackModelSources).toEqual(baseline.fallbackModelSources);
    expect(resolved.selection.planning).toEqual(baseline.selection.planning);
    expect(resolved.accountFallbacks.planning).toEqual(baseline.accountFallbacks.planning);
    expect(resolved.accountEntries!.planning).toEqual(baseline.accountEntries!.planning);
    expect(resolved.fallbackModels).toEqual({ planning: "default-planning-fallback" });
    expect(resolved.fallbackModels).not.toHaveProperty("planning", "paired-model");
  });

  it("clears the planning fallback account so the key is absent", () => {
    seed();
    store.saveAccountProfileRevision(claudeProfile({ profileId: "claude-fallback" }));
    store.setProjectConfigured("AII", true);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: {
      planning: { abTest: true, fallbackAccountProfileId: "claude-fallback", fallbackModel: "paired-model" },
    } });
    const cleared = store.clearProjectStageField("AII", "planning", "fallbackAccountProfileId");
    expect(cleared.config.stages!.planning).not.toHaveProperty("fallbackAccountProfileId");
    expect(cleared.config.stages!.planning).toEqual({ abTest: true, fallbackModel: "paired-model" });
    expect(store.getProjectStageConfig("AII")!.config.stages!.planning).not.toHaveProperty("fallbackAccountProfileId");
  });

  it("refuses an unknown profile in legacy mode", () => {
    seed();
    const before = dump();
    expect(() => store.setProjectStageConfig("AII", { version: 1, mode: "legacy", stages: {
      implementation: { fallbackAccountProfileId: "missing", fallbackModel: "m" },
    } })).toThrow(/known profile/);
    expect(dump()).toBe(before);
  });

  it.each(["disabled", "archived"] as const)("refuses a %s fallback profile in legacy mode", (status) => {
    seed();
    store.saveAccountProfileRevision(claudeProfile({ profileId: "claude-fallback", revision: 1, status }));
    const before = dump();
    expect(() => store.setProjectStageConfig("AII", { version: 1, mode: "legacy", stages: {
      implementation: { fallbackAccountProfileId: "claude-fallback", fallbackModel: "m" },
    } })).toThrow(/implementation.*resolution_failed/);
    expect(dump()).toBe(before);
  });

  it("refuses a legacy fallback equal to the inherited primary account and model", () => {
    seed();
    const before = dump();
    expect(() => store.setProjectStageConfig("AII", { version: 1, mode: "legacy", stages: {
      implementation: { fallbackAccountProfileId: "codex-main", fallbackModel: "m-1" },
    } })).toThrow("implementation.fallbackAccountProfileId must differ from the account of entry 1");
    expect(dump()).toBe(before);
  });

  it("accepts a legacy fallback on the inherited primary account with another model", () => {
    seed();
    const saved = store.setProjectStageConfig("AII", { version: 1, mode: "legacy", stages: {
      implementation: { fallbackAccountProfileId: "codex-main", fallbackModel: "m" },
    } });
    expect(saved.config.stages!.implementation).toEqual({ fallbackAccountProfileId: "codex-main", fallbackModel: "m" });
  });

  it("accepts a shared-account stage through setProjectConfigured and a later save", () => {
    seed();
    // The seeded implementation entry 1 is codex-main at m-1; the named fallback names that
    // same account with another model, which is the other A/B row.
    store.setProjectStageConfig("AII", { version: 1, mode: "legacy", stages: {
      implementation: { fallbackAccountProfileId: "codex-main", fallbackModel: "fallback-model" },
    } });
    expect(store.setProjectConfigured("AII", true)).toBe(true);
    const resolved = store.resolveProjectStageConfig("AII").resolution;
    if (resolved.mode !== "configured") throw new Error("expected configured");
    expect(resolved.accountEntries!.implementation!.map(e => [e.accountProfileId, e.model])).toEqual([
      ["codex-main", "m-1"], ["codex-main", "fallback-model"],
    ]);
    const later = store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: {
      implementation: { fallbackAccountProfileId: "codex-main", fallbackModel: "fallback-model-2" },
    } });
    expect(later.config.stages!.implementation).toMatchObject({ fallbackAccountProfileId: "codex-main", fallbackModel: "fallback-model-2" });
  });

  it("refuses a save that makes a shared account's account and model equal", () => {
    seed();
    store.setProjectConfigured("AII", true);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: {
      implementation: {
        agent: "claude", provider: "anthropic", accountProfileId: "claude-main", model: "first-model",
        fallbackAccountProfileId: "claude-main", fallbackModel: "second-model",
      },
    } });
    const before = dump();
    expect(() => store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: {
      implementation: {
        agent: "claude", provider: "anthropic", accountProfileId: "claude-main", model: "second-model",
        fallbackAccountProfileId: "claude-main", fallbackModel: "second-model",
      },
    } })).toThrow("implementation.fallbackAccountProfileId must differ from the account of entry 1 when fallbackModel equals the model of entry 1");
    expect(dump()).toBe(before);
  });

  it("refuses clearing the model when the inherited model equals the fallback model", () => {
    seed();
    store.setProjectConfigured("AII", true);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: {
      implementation: {
        agent: "claude", provider: "anthropic", accountProfileId: "claude-main", model: "first-model",
        fallbackAccountProfileId: "claude-main", fallbackModel: "second-model",
      },
    } });
    const changed = defaults();
    changed.stages!.implementation = {
      ...changed.stages!.implementation!, agent: "claude", provider: "anthropic", accountProfileId: "claude-main", model: "second-model",
    };
    store.setOrchestratorDefaults(changed);
    const before = dump();
    expect(() => store.clearProjectStageField("AII", "implementation", "model"))
      .toThrow("implementation.fallbackAccountProfileId must differ from the account of entry 1 when fallbackModel equals the model of entry 1");
    expect(dump()).toBe(before);
  });

  it("refuses removing a fallback model still required by the stored account", () => {
    seed();
    store.saveAccountProfileRevision(claudeProfile({ profileId: "claude-fallback" }));
    store.setProjectStageConfig("AII", { version: 1, mode: "legacy", stages: {
      implementation: { fallbackAccountProfileId: "claude-fallback", fallbackModel: "m" },
    } });
    const before = dump();
    expect(() => store.clearProjectStageField("AII", "implementation", "fallbackModel")).toThrow(
      "implementation.fallbackAccountProfileId requires implementation.fallbackModel",
    );
    expect(dump()).toBe(before);
  });

  it("skips a saved fallback that collides after an orchestrator defaults change", () => {
    seed();
    store.saveAccountProfileRevision(claudeProfile({ profileId: "claude-subscription", authMode: "claude-subscription" }));
    store.setProjectConfigured("AII", true);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: {
      implementation: { fallbackAccountProfileId: "claude-main", fallbackModel: "fallback-model" },
    } });

    const changed = defaults();
    changed.stages!.implementation = {
      ...changed.stages!.implementation!, agent: "claude", provider: "anthropic", accountProfileId: "claude-main",
      accounts: [
        { accountProfileId: "claude-main", model: "m-1" },
        { accountProfileId: "claude-subscription", model: "m-2" },
      ],
    };
    store.setOrchestratorDefaults(changed);

    const first = store.resolveProjectStageConfig("AII").resolution;
    if (first.mode !== "configured") throw new Error("expected configured");
    expect(first.accountEntries!.implementation!.map(entry => [entry.accountProfileId, entry.model, entry.passes])).toEqual([
      ["claude-main", "m-1", true], ["claude-main", "fallback-model", true], ["claude-subscription", "m-2", true],
    ]);
    expect(first.stages.implementation).toMatchObject({ accountProfileId: "claude-main", model: "m-1" });
    // Row 1 never lists the same-account entry as an account fallback.
    expect(first.accountFallbacks.implementation?.map(entry => entry.accountProfileId)).toEqual(["claude-subscription"]);
    // The other row's model is the model fallback instead.
    expect(first.fallbackModels).toEqual({ implementation: "fallback-model" });
    expect(first.fallbackModelSources).toEqual({ implementation: "project" });

    const second = store.resolveProjectStageConfig("AII", undefined, undefined, { implementation: "second" }).resolution;
    if (second.mode !== "configured") throw new Error("expected configured");
    expect(second.stages.implementation).toMatchObject({ accountProfileId: "claude-main", model: "fallback-model" });
    expect(second.selection.implementation).toEqual({ chosen: 1, skipped: [] });
    expect(second.accountFallbacks.implementation?.map(entry => entry.accountProfileId)).toEqual(["claude-subscription"]);
    expect(second.fallbackModels).toEqual({ implementation: "m-1" });
    expect(second.fallbackModelSources).toEqual({ implementation: "project" });
  });

  it("keeps row 2 unavailable when a defaults change makes a shared account's models equal", () => {
    seed();
    store.setProjectConfigured("AII", true);
    store.setProjectStageConfig("AII", { version: 1, mode: "configured", stages: {
      implementation: { fallbackAccountProfileId: "claude-main", fallbackModel: "fallback-model" },
    } });
    const changed = defaults();
    changed.stages!.implementation = {
      ...changed.stages!.implementation!, agent: "claude", provider: "anthropic", accountProfileId: "claude-main", model: "fallback-model",
    };
    store.setOrchestratorDefaults(changed);

    const resolved = store.resolveProjectStageConfig("AII").resolution;
    if (resolved.mode !== "configured") throw new Error("expected configured");
    expect(resolved.stages.implementation).toMatchObject({ accountProfileId: "claude-main", model: "fallback-model" });
    expect(resolved.accountEntries!.implementation!.map(entry => entry.passes)).toEqual([true, false]);
    // Equal models give no fallback model, and resolution still does not throw.
    expect(resolved.fallbackModels).toEqual({});
    expect(resolved.fallbackModelSources).toEqual({});
    expect(store.resolveProjectSecondRowAccount("AII", "implementation")).toBeNull();
  });
});


it.each(["legacy", "configured"] as const)("discards preferOpenModel from every stage in both read paths (%s)", (mode) => {
  seed();
  const config: StageAgentConfigurationV1 = {
    version: 1, mode, stages: { planning: { model: "plan" }, implementation: { abTest: true }, review: { model: "review" } },
  };
  const saved = store.setProjectStageConfig("AII", config);
  const historical = JSON.parse(JSON.stringify(config));
  for (const stage of Object.values(historical.stages) as Record<string, unknown>[]) stage.preferOpenModel = "retired";
  dedup.getDb().prepare("UPDATE stage_agent_config_revisions SET config_json = ? WHERE config_revision_id = ?")
    .run(JSON.stringify(historical), saved.configRevisionId);
  expect(store.getProjectStageConfig("AII")!.config).toEqual(config);
  // setProjectConfigured uses parseConfig and preserves unrelated metadata.
  store.setProjectConfigured("AII", mode !== "configured");
  const expected = { ...config, mode: mode === "configured" ? "legacy" : "configured" };
  expect(store.getProjectStageConfig("AII")!.config).toEqual(expected);
  const row = dedup.getDb().prepare("SELECT config_json FROM stage_agent_config_revisions ORDER BY rowid DESC LIMIT 1").get() as { config_json: string };
  expect(row.config_json).not.toContain("preferOpenModel");
});
