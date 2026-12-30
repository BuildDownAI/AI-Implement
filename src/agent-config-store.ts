// src/agent-config-store.ts
// SQLite operations for account profiles, orchestrator defaults,
// project stage overrides and explicit opt-in (AII-943). Tables are created by dedup.ts (AII-940);
// stage-configuration semantics come from agent-config.ts (AII-941).
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { getDb } from "./dedup.js";
import {
  STAGE_AGENT_CONFIG_VERSION,
  STAGE_NAMES,
  AB_TEST_STAGE_NAMES,
  STORED_STAGE_SELECTION_FIELDS,
  validateFallbackModel,
  validateFallbackAccountProfileId,
  validateProjectFallbackAccount,
  validateAbTest,
  validateDefaultAccounts,
  validateAccounts,
  isAbTestStage,
  inspectStageAccounts,
  type ResolveStageAgentConfigInput,
  resolveStageAgentConfig,
  resolveSecondRowAccount,
  type AbTestStageName,
  type AccountAuthMode,
  type AccountProfile,
  type ModelProvider,
  type StageAgent,
  type StageAgentConfigurationV1,
  type StageConfigResolution,
  type StageName,
  type StoredStageSelectionField,
} from "./agent-config.js";

/** scope_key of the single orchestrator-wide defaults row series. */
export const ORCHESTRATOR_SCOPE_KEY = "default";

export type AccountProfileStatus = "active" | "disabled" | "archived";

const AGENTS: readonly StageAgent[] = ["claude", "codex"];
const PROVIDERS: readonly ModelProvider[] = ["anthropic", "bedrock", "openai", "openrouter"];
const AUTH_MODES: readonly AccountAuthMode[] = [
  "anthropic-api-key",
  "bedrock",
  "claude-subscription",
  "openai-api-key",
  "codex-subscription",
  "openrouter-api-key",
];
const AUTH_COMBINATIONS: Record<StageAgent, Partial<Record<ModelProvider, readonly AccountAuthMode[]>>> = {
  claude: { anthropic: ["anthropic-api-key", "claude-subscription"], bedrock: ["bedrock"], openrouter: ["openrouter-api-key"] },
  codex: { openai: ["openai-api-key", "codex-subscription"], openrouter: ["openrouter-api-key"] },
};

/** Public projection. Never carries metadata, credential references, keys or session state. */
export interface AccountProfileProjection {
  profileId: string;
  identity: string;
  revision: number;
  agent: StageAgent;
  provider: ModelProvider;
  authMode: AccountAuthMode;
  status: AccountProfileStatus;
}

export interface AccountProfileMetadata {
  /** Opaque protected reference resolved by the credential control plane; never a raw value. */
  credentialRef?: string;
}

export interface SaveAccountProfileRevisionInput {
  profileId: string;
  identity: string;
  revision: number;
  agent: StageAgent;
  provider: ModelProvider;
  authMode: AccountAuthMode;
  metadata?: AccountProfileMetadata;
  /** Defaults to the current head status (or `active` for a new profile). */
  status?: AccountProfileStatus;
}

/** Replaceable seam: maps a profile revision to an opaque credential reference, never a credential value. */
export interface CredentialReferenceResolver {
  lookup(profileId: string, revision: number): string | null;
}

/** Exact immutable config row id plus its human revision number. */
export interface ConfigReference {
  configRevisionId: string;
  revision: number;
}

export interface ConfigReferences {
  orchestratorDefault: ConfigReference;
  project: ConfigReference;
}

export interface ProjectStageResolution {
  resolution: StageConfigResolution;
  /** Keyed references to the config rows the resolution was derived from; absent when legacy. */
  configReferences?: ConfigReferences;
  /** Compatibility projection of `configReferences` ids (orchestrator, then project); empty when legacy. */
  configRevisionIds: string[];
}

export interface StoredStageConfig {
  configRevisionId: string;
  revision: number;
  config: StageAgentConfigurationV1;
  createdAt: number;
  createdBy: string | null;
  supersedesRevisionId: string | null;
}

/** Reads the protected reference stored in profile metadata; the default until a control plane replaces it. */
export const storedMetadataCredentialResolver: CredentialReferenceResolver = {
  lookup(profileId, revision) {
    const row = getDb()
      .prepare("SELECT metadata_json FROM model_account_profile_revisions WHERE profile_id = ? AND profile_revision = ?")
      .get(profileId, revision) as { metadata_json: string } | undefined;
    if (!row) return null;
    const parsed = safeParse(row.metadata_json);
    return typeof parsed?.credentialRef === "string" ? parsed.credentialRef : null;
  },
};

let credentialResolver: CredentialReferenceResolver = storedMetadataCredentialResolver;

export function setCredentialReferenceResolver(resolver: CredentialReferenceResolver | null): void {
  credentialResolver = resolver ?? storedMetadataCredentialResolver;
}

export function lookupCredentialReference(profileId: string, revision: number): string | null {
  return credentialResolver.lookup(profileId, revision);
}

// --- validation ---

function safeParse(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const KEY_SHAPED = /^(sk|pk|rk|ghp|gho|ghs|xox[a-z])[-_]|^eyJ|^AKIA|-----BEGIN/i;

function assertNotKeyShaped(value: string, what: string): void {
  if (KEY_SHAPED.test(value.trim())) throw new Error(`${what} must not contain a credential value`);
}

function assertNonEmptyString(value: unknown, what: string): asserts value is string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${what} must be a non-empty string`);
}

function validateProfileInput(input: SaveAccountProfileRevisionInput): void {
  assertNonEmptyString(input.profileId, "profile id");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(input.profileId)) throw new Error("profile id is malformed");
  assertNonEmptyString(input.identity, "profile identity");
  assertNotKeyShaped(input.identity, "profile identity");
  if (!Number.isInteger(input.revision) || input.revision <= 0) {
    throw new Error("profile revision must be a positive integer");
  }
  if (!AGENTS.includes(input.agent)) throw new Error("profile agent is unsupported");
  if (!PROVIDERS.includes(input.provider)) throw new Error("profile provider is unsupported");
  if (!AUTH_MODES.includes(input.authMode)) throw new Error("profile authentication mode is unsupported");
  if (!AUTH_COMBINATIONS[input.agent][input.provider]?.includes(input.authMode)) {
    throw new Error("profile agent/provider/authentication combination is unsupported");
  }
  if (input.status !== undefined && !["active", "disabled", "archived"].includes(input.status)) {
    throw new Error("profile status is unsupported");
  }
  const metadata: unknown = input.metadata ?? {};
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    throw new Error("profile metadata must be an object");
  }
  for (const [key, value] of Object.entries(metadata)) {
    if (key !== "credentialRef") throw new Error("profile metadata contains unsupported key");
    if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,199}$/.test(value)) {
      throw new Error("profile metadata credentialRef is malformed");
    }
    assertNotKeyShaped(value, "profile metadata credentialRef");
  }
}

function assertConfigShape(
  config: StageAgentConfigurationV1,
  name: string,
  db?: Database.Database,
  checkAccount?: ResolveStageAgentConfigInput["checkAccount"],
): void {
  if (typeof config !== "object" || config === null || Array.isArray(config)) throw new Error(`${name} must be an object`);
  const extra = Object.keys(config).filter((k) => !["version", "mode", "stages"].includes(k));
  if (extra.length > 0) throw new Error(`${name} contains unknown key(s)`);
  if (config.version !== STAGE_AGENT_CONFIG_VERSION) throw new Error(`${name} has unsupported version`);
  if (config.mode !== "legacy" && config.mode !== "configured") throw new Error(`${name}.mode must be legacy or configured`);
  if (config.stages === undefined) return;
  if (typeof config.stages !== "object" || config.stages === null || Array.isArray(config.stages)) {
    throw new Error(`${name}.stages must be an object`);
  }
  for (const [stage, patch] of Object.entries(config.stages)) {
    if (!(STAGE_NAMES as readonly string[]).includes(stage)) throw new Error(`${name}.stages contains unknown key(s)`);
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) throw new Error(`${name}.stages.${stage} must be an object`);
    if (patch.accounts !== undefined) {
      if (name === "projectConfig") throw new Error("accounts is only supported in orchestrator defaults");
      validateAccounts(patch.accounts, stage);
    }
    validateAbTest(patch, stage, name === "projectConfig");
    validateFallbackModel(patch.fallbackModel, stage);
    validateFallbackAccountProfileId(patch, stage, name === "projectConfig");
    if (patch.fallbackAccountProfileId != null && db && !loadProfiles(db).some(profile => profile.id === patch.fallbackAccountProfileId)) {
      throw new Error(`${name}.stages.${stage}.fallbackAccountProfileId does not reference a known profile`);
    }
    if (Object.keys(patch).some((f) => !(STORED_STAGE_SELECTION_FIELDS as readonly string[]).includes(f))) {
      throw new Error(`${name}.stages.${stage} contains unknown key(s)`);
    }
  }
  if (name === "projectConfig" && db) {
    validateProjectFallbackAccount(
      config,
      parseConfig(currentDefaults(db)) ?? LEGACY_CONFIG,
      loadProfiles(db),
      checkAccount,
    );
  }
}

// --- row access ---

interface HeadRow {
  profile_id: string;
  current_profile_revision: number;
  status: AccountProfileStatus;
}

interface RevisionRow {
  profile_id: string;
  profile_revision: number;
  agent: StageAgent;
  provider: ModelProvider;
  auth_mode: AccountAuthMode;
  display_name: string;
}

function project(rev: RevisionRow, status: AccountProfileStatus): AccountProfileProjection {
  return {
    profileId: rev.profile_id,
    identity: rev.display_name,
    revision: rev.profile_revision,
    agent: rev.agent,
    provider: rev.provider,
    authMode: rev.auth_mode,
    status,
  };
}

function getHead(db: Database.Database, profileId: string): HeadRow | undefined {
  return db.prepare("SELECT profile_id, current_profile_revision, status FROM model_account_profiles WHERE profile_id = ?").get(profileId) as
    | HeadRow
    | undefined;
}

function getRevisionRow(db: Database.Database, profileId: string, revision: number): RevisionRow | undefined {
  return db
    .prepare(
      `SELECT profile_id, profile_revision, agent, provider, auth_mode, display_name
       FROM model_account_profile_revisions WHERE profile_id = ? AND profile_revision = ?`,
    )
    .get(profileId, revision) as RevisionRow | undefined;
}

// --- profiles ---

/** Appends an immutable revision, and moves the head in one transaction. */
export function saveAccountProfileRevision(input: SaveAccountProfileRevisionInput): AccountProfileProjection {
  validateProfileInput(input);
  const db = getDb();
  return db
    .transaction(() => {
      const now = Date.now();
      const head = getHead(db, input.profileId);
      if (head && input.revision <= head.current_profile_revision) {
        throw new Error("profile revision must be greater than the current revision");
      }
      if (getRevisionRow(db, input.profileId, input.revision)) throw new Error("profile revision already exists");
      const status = input.status ?? head?.status ?? "active";
      db.prepare(
        `INSERT INTO model_account_profile_revisions
           (profile_id, profile_revision, agent, provider, auth_mode, display_name, created_at, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.profileId,
        input.revision,
        input.agent,
        input.provider,
        input.authMode,
        input.identity,
        now,
        JSON.stringify(input.metadata ?? {}),
      );
      if (head) {
        db.prepare("UPDATE model_account_profiles SET current_profile_revision = ?, status = ?, updated_at = ? WHERE profile_id = ?").run(
          input.revision,
          status,
          now,
          input.profileId,
        );
      } else {
        db.prepare(
          "INSERT INTO model_account_profiles (profile_id, current_profile_revision, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        ).run(input.profileId, input.revision, status, now, now);
      }
      const rev = getRevisionRow(db, input.profileId, input.revision)!;
      return project(rev, status);
    })
    .immediate();
}

/** Disables or archives the head. History is kept; works even when settings reference the profile. */
export function retireAccountProfile(profileId: string, status: "disabled" | "archived" = "disabled"): AccountProfileProjection {
  if (status !== "disabled" && status !== "archived") throw new Error("retire status must be disabled or archived");
  const db = getDb();
  return db
    .transaction(() => {
      const head = getHead(db, profileId);
      if (!head) throw new Error("account profile not found");
      db.prepare("UPDATE model_account_profiles SET status = ?, updated_at = ? WHERE profile_id = ?").run(status, Date.now(), profileId);
      return project(getRevisionRow(db, profileId, head.current_profile_revision)!, status);
    })
    .immediate();
}

export type DeleteAccountProfileResult = "deleted" | "not_found" | "not_archived" | "in_use";

/** Removes an archived account that no row names. Stored keys and bindings are the caller's check. */
export function deleteAccountProfile(profileId: string): DeleteAccountProfileResult {
  const db = getDb();
  return db
    .transaction((): DeleteAccountProfileResult => {
      const head = getHead(db, profileId);
      if (!head) return "not_found";
      if (head.status !== "archived") return "not_archived";
      const quoted = `"${profileId}"`;
      const used = db
        .prepare(
          `SELECT 1 WHERE
             EXISTS (SELECT 1 FROM model_profile_reservations WHERE profile_id = @profileId)
             OR EXISTS (SELECT 1 FROM model_session_generations WHERE profile_id = @profileId)
             OR EXISTS (SELECT 1 FROM model_credential_grant_profiles WHERE profile_id = @profileId)
             OR EXISTS (SELECT 1 FROM model_invocation_attribution WHERE profile_id = @profileId)
             OR EXISTS (SELECT 1 FROM stage_agent_config_revisions WHERE instr(config_json, @quoted) > 0)
             OR EXISTS (SELECT 1 FROM run_agent_config_snapshots WHERE instr(resolved_config_json, @quoted) > 0)`,
        )
        .get({ profileId, quoted });
      if (used) return "in_use";
      for (const table of ["chatgpt_pairing_codes", "model_account_profile_revisions", "model_account_profiles"]) {
        db.prepare(`DELETE FROM ${table} WHERE profile_id = ?`).run(profileId);
      }
      return "deleted";
    })
    .immediate();
}

export function getAccountProfile(profileId: string): AccountProfileProjection | null {
  const db = getDb();
  const head = getHead(db, profileId);
  if (!head) return null;
  const rev = getRevisionRow(db, profileId, head.current_profile_revision);
  return rev ? project(rev, head.status) : null;
}

/** A retained revision; status reflects the current head, not the historical moment. */
export function getAccountProfileRevision(profileId: string, revision: number): AccountProfileProjection | null {
  const db = getDb();
  const head = getHead(db, profileId);
  const rev = head ? getRevisionRow(db, profileId, revision) : undefined;
  return head && rev ? project(rev, head.status) : null;
}

export function listAccountProfiles(): AccountProfileProjection[] {
  const db = getDb();
  const heads = db.prepare("SELECT profile_id FROM model_account_profiles ORDER BY profile_id").all() as { profile_id: string }[];
  return heads.map((h) => getAccountProfile(h.profile_id)).filter((p): p is AccountProfileProjection => p !== null);
}

// --- stage configuration ---

interface ConfigRow {
  config_revision_id: string;
  revision: number;
  config_json: string;
  created_at: number;
  created_by: string | null;
  supersedes_revision_id: string | null;
}

function latestConfigRow(db: Database.Database, scopeKind: "orchestrator" | "project", scopeKey: string): ConfigRow | undefined {
  return db
    .prepare(
      `SELECT config_revision_id, revision, config_json, created_at, created_by, supersedes_revision_id
       FROM stage_agent_config_revisions WHERE scope_kind = ? AND scope_key = ? ORDER BY revision DESC LIMIT 1`,
    )
    .get(scopeKind, scopeKey) as ConfigRow | undefined;
}

/** Discard retired metadata on read without rewriting historical revisions. */
function removeRetiredStageFields(config: StageAgentConfigurationV1): StageAgentConfigurationV1 {
  for (const stage of Object.values(config.stages ?? {})) {
    if (stage && typeof stage === "object") delete (stage as Record<string, unknown>).preferOpenModel;
  }
  return config;
}

function toStored(row: ConfigRow): StoredStageConfig {
  return {
    configRevisionId: row.config_revision_id,
    revision: row.revision,
    config: removeRetiredStageFields(JSON.parse(row.config_json) as StageAgentConfigurationV1),
    createdAt: row.created_at,
    createdBy: row.created_by,
    supersedesRevisionId: row.supersedes_revision_id,
  };
}

function appendConfig(
  db: Database.Database,
  scopeKind: "orchestrator" | "project",
  scopeKey: string,
  config: StageAgentConfigurationV1,
  createdBy: string | null,
): StoredStageConfig {
  const latest = latestConfigRow(db, scopeKind, scopeKey);
  const id = randomUUID();
  db.prepare(
    `INSERT INTO stage_agent_config_revisions
       (config_revision_id, scope_kind, scope_key, version, revision, config_json, created_at, created_by, supersedes_revision_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, scopeKind, scopeKey, STAGE_AGENT_CONFIG_VERSION, (latest?.revision ?? 0) + 1, JSON.stringify(config), Date.now(), createdBy, latest?.config_revision_id ?? null);
  return toStored(latestConfigRow(db, scopeKind, scopeKey)!);
}

/** Current profile heads as resolver input; `disabled` reflects head status. */
function loadProfiles(db: Database.Database): AccountProfile[] {
  const heads = db.prepare("SELECT profile_id, current_profile_revision, status FROM model_account_profiles").all() as HeadRow[];
  const profiles: AccountProfile[] = [];
  for (const head of heads) {
    const rev = getRevisionRow(db, head.profile_id, head.current_profile_revision);
    if (!rev) continue;
    profiles.push({
      id: head.profile_id,
      identity: rev.display_name,
      revision: rev.profile_revision,
      agent: rev.agent,
      provider: rev.provider,
      authMode: rev.auth_mode,
      disabled: head.status !== "active",
    });
  }
  return profiles;
}

const LEGACY_CONFIG: StageAgentConfigurationV1 = { version: STAGE_AGENT_CONFIG_VERSION, mode: "legacy" };

function currentDefaults(db: Database.Database): ConfigRow | undefined {
  return latestConfigRow(db, "orchestrator", ORCHESTRATOR_SCOPE_KEY);
}

function parseConfig(row: ConfigRow | undefined): StageAgentConfigurationV1 | null {
  return row ? removeRetiredStageFields(JSON.parse(row.config_json) as StageAgentConfigurationV1) : null;
}

/** Throws unless a configured project config resolves against the stored defaults, profiles. */
function assertProjectResolves(
  db: Database.Database,
  projectConfig: StageAgentConfigurationV1,
  checkAccount?: ResolveStageAgentConfigInput["checkAccount"],
): void {
  resolveStageAgentConfig({
    orchestratorDefaults: parseConfig(currentDefaults(db)) ?? LEGACY_CONFIG,
    projectConfig,
    accountProfiles: loadProfiles(db),
    checkAccount,
    requireFallbackAccount: true,
  });
}

function assertNonEmptyProjectKey(projectKey: string): void {
  assertNonEmptyString(projectKey, "project key");
}

export function setOrchestratorDefaults(config: StageAgentConfigurationV1, createdBy: string | null = null): StoredStageConfig {
  const db = getDb();
  assertConfigShape(config, "orchestratorDefaults", db);
  return db
    .transaction(() => {
      config = validateDefaultAccounts(config, loadProfiles(db));
      if (config.mode === "configured") {
        // Complete, compatible and enabled for every stage.
        resolveStageAgentConfig({
          orchestratorDefaults: config,
          projectConfig: { version: STAGE_AGENT_CONFIG_VERSION, mode: "configured" },
          accountProfiles: loadProfiles(db),
        });
      }
      return appendConfig(db, "orchestrator", ORCHESTRATOR_SCOPE_KEY, config, createdBy);
    })
    .immediate();
}

export function getOrchestratorDefaults(): StoredStageConfig | null {
  const row = currentDefaults(getDb());
  return row ? toStored(row) : null;
}

/** Thrown by a compare-and-set write when the inputs readiness was inspected against have since changed. */
export class StaleStageInputsError extends Error {
  constructor() {
    super("stage configuration inputs changed while readiness was inspected");
    this.name = "StaleStageInputsError";
  }
}

function inputsFingerprint(db: Database.Database, projectKey: string): string {
  return JSON.stringify({
    defaults: currentDefaults(db)?.config_revision_id ?? null,
    project: latestConfigRow(db, "project", projectKey)?.config_revision_id ?? null,
    profiles: loadProfiles(db).map((p) => [p.id, p.revision, p.disabled]),
  });
}

/**
 * Identity of everything a project's resolution reads: the defaults head, the project head, and every profile's head
 * revision and status. Read-only. Take it before inspecting a candidate and pass it back as
 * `expectedInputs` to `setProjectStageConfig`, which refuses the write if any of it moved.
 */
export function readStageInputsFingerprint(projectKey: string): string {
  assertNonEmptyProjectKey(projectKey);
  const db = getDb();
  return db.transaction(() => inputsFingerprint(db, projectKey))();
}

/**
 * Resolves an uncommitted project config against the current defaults, profiles without writing
 * anything. The project reference is a placeholder for the revision the candidate would become. Throws when it does not resolve.
 */
export function resolveCandidateProjectStageConfig(
  projectKey: string,
  candidate: StageAgentConfigurationV1,
  remainingJobMs?: number,
  checkAccount?: ResolveStageAgentConfigInput["checkAccount"],
  abTestRows?: ResolveStageAgentConfigInput["abTestRows"],
): ProjectStageResolution {
  assertNonEmptyProjectKey(projectKey);
  const db = getDb();
  assertConfigShape(candidate, "projectConfig", db, checkAccount);
  return db.transaction(() => {
    const projectRow = latestConfigRow(db, "project", projectKey);
    const defaultsRow = currentDefaults(db);
    const resolution = resolveStageAgentConfig({
      orchestratorDefaults: parseConfig(defaultsRow) ?? LEGACY_CONFIG,
      projectConfig: candidate,
      accountProfiles: loadProfiles(db),
      remainingJobMs,
      checkAccount,
      abTestRows,
      requireFallbackAccount: true,
    });
    if (resolution.mode !== "configured") return { resolution, configRevisionIds: [] };
    if (!defaultsRow) throw new Error("configured resolution requires orchestrator config row");
    const configReferences: ConfigReferences = {
      orchestratorDefault: { configRevisionId: defaultsRow.config_revision_id, revision: defaultsRow.revision },
      project: { configRevisionId: "candidate", revision: (projectRow?.revision ?? 0) + 1 },
    };
    return {
      resolution,
      configReferences,
      configRevisionIds: [configReferences.orchestratorDefault.configRevisionId, configReferences.project.configRevisionId],
    };
  })();
}

export function setProjectStageConfig(
  projectKey: string,
  config: StageAgentConfigurationV1,
  createdBy: string | null = null,
  expectedInputs?: string,
  checkAccount?: ResolveStageAgentConfigInput["checkAccount"],
): StoredStageConfig {
  assertNonEmptyProjectKey(projectKey);
  const db = getDb();
  assertConfigShape(config, "projectConfig", db, checkAccount);
  return db
    .transaction(() => {
      if (expectedInputs !== undefined && inputsFingerprint(db, projectKey) !== expectedInputs) throw new StaleStageInputsError();
      if (config.mode === "configured") assertProjectResolves(db, config, checkAccount);
      return appendConfig(db, "project", projectKey, config, createdBy);
    })
    .immediate();
}

export function getProjectStageConfig(projectKey: string): StoredStageConfig | null {
  const row = latestConfigRow(getDb(), "project", projectKey);
  return row ? toStored(row) : null;
}

/** Clears a stage override (removes optional project metadata); appends a revision. */
export function clearProjectStageField(
  projectKey: string,
  stage: StageName,
  field: StoredStageSelectionField,
  createdBy: string | null = null,
): StoredStageConfig {
  assertNonEmptyProjectKey(projectKey);
  if (!(STAGE_NAMES as readonly string[]).includes(stage)) throw new Error("unknown stage");
  if (!(STORED_STAGE_SELECTION_FIELDS as readonly string[]).includes(field)) throw new Error("unknown stage field");
  if (field === "abTest" && !isAbTestStage(stage)) {
    throw new Error(`abTest is only supported in project ${AB_TEST_STAGE_NAMES.join(" and ")} settings`);
  }
  if (field === "fallbackAccountProfileId" && !isAbTestStage(stage)) {
    throw new Error(`fallbackAccountProfileId is only supported in project ${AB_TEST_STAGE_NAMES.join(" and ")} settings`);
  }
  const db = getDb();
  return db
    .transaction(() => {
      const current = parseConfig(latestConfigRow(db, "project", projectKey));
      if (!current) throw new Error("project has no stage configuration");
      const next: StageAgentConfigurationV1 = {
        ...current,
        stages: { ...current.stages, [stage]: { ...current.stages?.[stage], [field]: null } },
      };
      if (field === "abTest" || field === "fallbackAccountProfileId") delete next.stages![stage]![field];
      assertConfigShape(next, "projectConfig", db);
      if (next.mode === "configured") assertProjectResolves(db, next);
      return appendConfig(db, "project", projectKey, next, createdBy);
    })
    .immediate();
}

/** A project is configured when its config `mode` is configured; absent config means false. */
export function isProjectConfigured(projectKey: string): boolean {
  return parseConfig(latestConfigRow(getDb(), "project", projectKey))?.mode === "configured";
}

export function setProjectConfigured(projectKey: string, configured: boolean, createdBy: string | null = null): boolean {
  assertNonEmptyProjectKey(projectKey);
  if (typeof configured !== "boolean") throw new Error("configured must be a boolean");
  const db = getDb();
  return db
    .transaction(() => {
      const current = parseConfig(latestConfigRow(db, "project", projectKey));
      const currentlyConfigured = current?.mode === "configured";
      if (currentlyConfigured === configured) return configured;
      const next: StageAgentConfigurationV1 = { ...(current ?? LEGACY_CONFIG), mode: configured ? "configured" : "legacy" };
      if (configured) {
        assertProjectResolves(db, next);
        // The run snapshot names a defaults revision, so a configured project needs a defaults row even when
        // the project supplies every stage. Write it once, here, and only after the project resolves: resolution
        // itself stays read-only. A legacy row supplies nothing and does not stop a later Claude adoption.
        if (!currentDefaults(db)) appendConfig(db, "orchestrator", ORCHESTRATOR_SCOPE_KEY, LEGACY_CONFIG, createdBy);
      }
      appendConfig(db, "project", projectKey, next, createdBy);
      return configured;
    })
    .immediate();
}

/** Read a stage-local row-2 candidate from one consistent configuration view. */
export function resolveProjectSecondRowAccount(
  projectKey: string,
  stage: AbTestStageName,
  remainingJobMs?: number,
  checkAccount?: ResolveStageAgentConfigInput["checkAccount"],
) {
  assertNonEmptyProjectKey(projectKey);
  const db = getDb();
  return db.transaction(() => resolveSecondRowAccount({
    orchestratorDefaults: parseConfig(currentDefaults(db)) ?? LEGACY_CONFIG,
    projectConfig: parseConfig(latestConfigRow(db, "project", projectKey)),
    accountProfiles: loadProfiles(db),
    remainingJobMs,
    checkAccount,
  }, stage))();
}

/**
 * Resolves a project's stage configuration from current heads. Legacy (no row or mode=legacy) resolves as such;
 * a disabled, archived, or unknown profile throws.
 */
export function resolveProjectStageConfig(
  projectKey: string,
  remainingJobMs?: number,
  checkAccount?: ResolveStageAgentConfigInput["checkAccount"],
  abTestRows?: ResolveStageAgentConfigInput["abTestRows"],
): ProjectStageResolution {
  assertNonEmptyProjectKey(projectKey);
  const db = getDb();
  return db.transaction(() => {
    const projectRow = latestConfigRow(db, "project", projectKey);
    const defaultsRow = currentDefaults(db);
    const resolution = resolveStageAgentConfig({
      orchestratorDefaults: parseConfig(defaultsRow) ?? LEGACY_CONFIG,
      projectConfig: parseConfig(projectRow),
      accountProfiles: loadProfiles(db),
      remainingJobMs,
      checkAccount,
      abTestRows,
    });
    if (resolution.mode !== "configured") return { resolution, configRevisionIds: [] };
    if (!defaultsRow || !projectRow) throw new Error("configured resolution requires orchestrator and project config rows");
    const configReferences: ConfigReferences = {
      orchestratorDefault: { configRevisionId: defaultsRow.config_revision_id, revision: defaultsRow.revision },
      project: { configRevisionId: projectRow.config_revision_id, revision: projectRow.revision },
    };
    return {
      resolution,
      configReferences,
      configRevisionIds: [configReferences.orchestratorDefault.configRevisionId, configReferences.project.configRevisionId],
    };
  })();
}

export function inspectProjectStageAccounts(projectKey: string, checkAccount?: ResolveStageAgentConfigInput["checkAccount"]) {
  return inspectStageAccounts({ orchestratorDefaults: getOrchestratorDefaults()?.config ?? LEGACY_CONFIG,
    projectConfig: getProjectStageConfig(projectKey)?.config,
    accountProfiles: loadProfiles(getDb()), checkAccount });
}
