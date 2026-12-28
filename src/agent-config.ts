export const STAGE_AGENT_CONFIG_VERSION = 1;
export const STAGE_NAMES = ["planning", "implementation", "review"] as const;
/** Project stages that may store the A/B test and its named fallback account. Review joins later. */
export const AB_TEST_STAGE_NAMES = ["implementation", "planning", "review"] as const;
export const STAGE_SELECTION_FIELDS = ["agent", "provider", "model", "accountProfileId", "invocationTimeoutMs"] as const;

export const STORED_STAGE_SELECTION_FIELDS = [...STAGE_SELECTION_FIELDS, "fallbackModel", "fallbackAccountProfileId", "accounts", "abTest"] as const;
export type StoredStageSelectionField = (typeof STORED_STAGE_SELECTION_FIELDS)[number];

export type StageName = (typeof STAGE_NAMES)[number];
export type AbTestStageName = (typeof AB_TEST_STAGE_NAMES)[number];
export type StageSelectionField = (typeof STAGE_SELECTION_FIELDS)[number];
export type StageAgent = "claude" | "codex";
export type ModelProvider = "anthropic" | "bedrock" | "openai" | "openrouter";
export type AccountAuthMode =
  | "anthropic-api-key"
  | "bedrock"
  | "claude-subscription"
  | "openai-api-key"
  | "codex-subscription"
  | "openrouter-api-key";
export type StageConfigMode = "legacy" | "configured";
export type FieldSource = "orchestrator-default" | "project" | "job-deadline" | "issue";

export interface AccountProfile {
  id: string;
  identity: string;
  revision: number;
  agent: StageAgent;
  provider: ModelProvider;
  authMode: AccountAuthMode;
  disabled?: boolean;
}

export interface StageSelection {
  agent: StageAgent;
  provider: ModelProvider;
  model: string;
  accountProfileId: string;
  invocationTimeoutMs: number;
}

export type StageSelectionPatch = {
  [K in StageSelectionField]?: StageSelection[K] | null;
} & { fallbackModel?: string | null; fallbackAccountProfileId?: string | null; accounts?: AccountEntry[]; abTest?: boolean };

export interface AccountEntry { accountProfileId: string; model: string }
export interface StageAccount extends AccountEntry {
  profileRevision: number; agent: StageAgent; provider: ModelProvider; authMode: AccountAuthMode;
  /** Planning and review only: this entry is the other A/B row, for the plan check or review check call. */
  otherRow?: true;
}
export type AccountFailure = "resolution_failed" | "unsupported_combination";
export interface StageAccountSelection { chosen: number; skipped: { index: number; accountProfileId: string; reason: AccountFailure }[] }
export class StageAccountError extends Error {
  constructor(stage: StageName, public code: AccountFailure) {
    super(`${stage}.accounts: no entry resolves (${code})`);
  }
}
/** Evaluate each candidate once so selection and fallbacks share exactly the same checks. */
export function chooseStageAccount(entries: readonly StageAccount[], check: (entry: StageAccount, index: number) => AccountFailure | null) {
  const normalized = entries.map(entry => ({ ...entry, model: entry.model.trim() ? entry.model : entries[0].model }));
  const results = normalized.map((entry, index) => check(entry, index));
  const index = results.findIndex(reason => reason === null);
  if (index < 0) return { chosen: null, failure: results[0] ?? "resolution_failed", skipped: [], fallbacks: [] } as const;
  return {
    chosen: { index, ...normalized[index] },
    skipped: normalized.slice(0, index).map((entry, i) => ({ index: i, accountProfileId: entry.accountProfileId, reason: results[i]! })),
    fallbacks: normalized.filter((_, i) => i > index && results[i] === null),
  };
}

export function isAbTestStage(stage: string): stage is AbTestStageName {
  return (AB_TEST_STAGE_NAMES as readonly string[]).includes(stage);
}

/** Every project stage whose stored A/B toggle is on, in `AB_TEST_STAGE_NAMES` order. */
export function stagesUnderTest(config: StageAgentConfigurationV1 | null | undefined): AbTestStageName[] {
  return AB_TEST_STAGE_NAMES.filter(stage => config?.stages?.[stage]?.abTest === true);
}

/**
 * True when a configured project supplies every selection field for all three stages, so it
 * resolves with the orchestrator defaults off. `mode: "configured"` alone does not say this:
 * a project saved while the defaults were on may inherit fields, and dispatch refuses it once
 * the defaults are turned off without resaving it.
 */
export function projectSetsOwnStages(config: StageAgentConfigurationV1 | null | undefined): boolean {
  if (config?.mode !== "configured") return false;
  return STAGE_NAMES.every((stage) => {
    const patch = config.stages?.[stage];
    return patch !== undefined && STAGE_SELECTION_FIELDS.every((field) => {
      const value = patch[field];
      return value !== undefined && value !== null && value !== "";
    });
  });
}

export function validateAccounts(value: unknown, stage: string): asserts value is AccountEntry[] {
  if (!Array.isArray(value) || !value.length) throw new Error(`${stage}.accounts[0] must be a non-empty account list`);
  value.forEach((entry, index) => {
    if (!isRecord(entry) || Object.keys(entry).some(k => !["accountProfileId", "model"].includes(k)) ||
        typeof entry.accountProfileId !== "string" || !entry.accountProfileId.trim() || typeof entry.model !== "string" ||
        (index === 0 && !entry.model.trim())) throw new Error(`${stage}.accounts[${index}] is malformed`);
  });
}

export function validateDefaultAccounts(config: StageAgentConfigurationV1, profiles: readonly AccountProfile[]): StageAgentConfigurationV1 {
  const result = structuredClone(config);
  for (const stage of STAGE_NAMES) {
    const patch = result.stages?.[stage];
    if (!patch?.accounts) continue;
    validateAccounts(patch.accounts, stage);
    const seen = new Set<string>();
    let first: AccountProfile | undefined;
    for (const [index, entry] of patch.accounts.entries()) {
      const context = `${stage}.accounts[${index}]`;
      const profile = profiles.find(p => p.id === entry.accountProfileId);
      try {
        if (!profile) throw new Error();
        validateAgentProvider(stage, { ...patch, ...entry, agent: profile.agent, provider: profile.provider } as StageSelection, profile);
      } catch { throw new Error(`${context} does not resolve`); }
      if (seen.has(entry.accountProfileId)) throw new Error(`${context} repeats a profile`);
      seen.add(entry.accountProfileId);
      first ??= profile;
      if (profile.agent !== first.agent && !entry.model.trim()) throw new Error(`${context} requires a model for another agent`);
      if (profile.provider !== first.provider && !entry.model.trim()) throw new Error(`${context} requires a model for another provider`);
    }
    Object.assign(patch, patch.accounts[0], { agent: first!.agent, provider: first!.provider });
    if (patch.accounts.length === 1) delete patch.accounts;
  }
  return result;
}

export interface StageAgentConfigurationV1 {
  version: 1;
  mode: StageConfigMode;
  stages?: Partial<Record<StageName, StageSelectionPatch>>;
}

export interface LegacyStageResolution {
  mode: "legacy";
}

export interface ConfiguredStageResolution {
  mode: "configured";
  stages: Record<StageName, StageSelection>;
  sources: Record<StageName, Record<StageSelectionField, FieldSource>>;
  accountEntries?: Partial<Record<StageName, { index: number; accountProfileId: string; model: string; passes: boolean; reason: AccountFailure | null }[]>>;
  selection: Partial<Record<StageName, StageAccountSelection>>;
  accountFallbacks: Partial<Record<StageName, StageAccount[]>>;
  fallbackModels: Partial<Record<StageName, string>>;
  fallbackModelSources: Partial<Record<StageName, FieldSource>>;
  profiles: Record<StageName, Pick<AccountProfile, "id" | "identity" | "revision" | "agent" | "provider" | "authMode">>;
}

export type StageConfigResolution = LegacyStageResolution | ConfiguredStageResolution;

export interface ResolveStageAgentConfigInput {
  abTestRows?: Partial<Record<AbTestStageName, "first" | "second">>;
  orchestratorDefaults: StageAgentConfigurationV1;
  projectConfig?: StageAgentConfigurationV1 | null;
  accountProfiles: readonly AccountProfile[];
  remainingJobMs?: number;
  checkAccount?: (entry: StageAccount) => AccountFailure | null;
  /** Save/readiness candidates refuse an unusable named fallback; dispatch may skip it. */
  requireFallbackAccount?: boolean;
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKnownKeys(value: UnknownRecord, known: readonly string[], context: string): void {
  const unknown = Object.keys(value).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    throw new Error(`${context} contains unknown key(s)`);
  }
}

export function validateFallbackModel(value: unknown, stage: string): void {
  if (value !== undefined && value !== null && (typeof value !== "string" || value.trim() === "")) {
    throw new Error(`${stage}.fallbackModel must be a non-empty string`);
  }
}

/**
 * A named fallback account may share entry 1's account only as the other A/B row, which
 * needs its own model: an identical account and model cannot help after a usage limit.
 */
function fallbackAccountCollision(stage: string): string {
  return `${stage}.fallbackAccountProfileId must differ from the account of entry 1 when fallbackModel equals the model of entry 1`;
}

/** Project account paired with the project fallback model on an A/B-testable stage. */
export function validateFallbackAccountProfileId(patch: StageSelectionPatch, stage: string, project: boolean): void {
  if (!Object.prototype.hasOwnProperty.call(patch, "fallbackAccountProfileId")) return;
  if (!project || !isAbTestStage(stage)) {
    throw new Error(`fallbackAccountProfileId is only supported in project ${AB_TEST_STAGE_NAMES.join(" and ")} settings`);
  }
  const value = patch.fallbackAccountProfileId;
  if (value !== null && (typeof value !== "string" || value.trim() === "")) {
    throw new Error(`${stage}.fallbackAccountProfileId must be a non-empty string or null`);
  }
  if (value !== null && (patch.fallbackModel === undefined || patch.fallbackModel === null)) {
    throw new Error(`${stage}.fallbackAccountProfileId requires ${stage}.fallbackModel`);
  }
  // The stored model is all that is known here; an inherited entry 1 model is checked
  // against its effective value in `stageAccountCandidates`.
  if (value !== null && patch.accountProfileId != null && patch.accountProfileId === value && patch.model === patch.fallbackModel) {
    throw new Error(fallbackAccountCollision(stage));
  }
}

/**
 * Save-time checks for each project stage's named fallback account. These apply
 * in legacy mode too, where the field is stored but execution ignores it.
 */
export function validateProjectFallbackAccount(
  projectConfig: StageAgentConfigurationV1,
  orchestratorDefaults: StageAgentConfigurationV1,
  accountProfiles: readonly AccountProfile[],
  checkAccount?: ResolveStageAgentConfigInput["checkAccount"],
): void {
  const profileById = new Map(accountProfiles.map(profile => [profile.id, profile]));
  for (const stage of AB_TEST_STAGE_NAMES) {
    const patch = projectConfig.stages?.[stage];
    const fallbackAccountProfileId = patch?.fallbackAccountProfileId;
    if (fallbackAccountProfileId == null) continue;
    if (patch?.fallbackModel == null) {
      throw new Error(`${stage}.fallbackAccountProfileId requires ${stage}.fallbackModel`);
    }
    if (!profileById.has(fallbackAccountProfileId)) {
      throw new Error(`${stage}.fallbackAccountProfileId does not reference a known profile`);
    }
    const input: ResolveStageAgentConfigInput = {
      orchestratorDefaults,
      projectConfig,
      accountProfiles,
      checkAccount,
      requireFallbackAccount: true,
    };
    // Validation forms the named entry as row 2 would, before any issue has a row.
    // `stageAccountCandidates` refuses the entry only when its account and effective model
    // both equal entry 1's, so a shared account with another model is accepted here.
    stageAccountCandidates({ ...input, abTestRows: { [stage]: "second" } }, stage, profileById);
  }
}

/** Project toggle of the A/B test; read it through `stagesUnderTest`. */
export function validateAbTest(patch: object, stage: string, project: boolean): void {
  if (!Object.prototype.hasOwnProperty.call(patch, "abTest")) return;
  if (!project || !isAbTestStage(stage)) {
    throw new Error(`abTest is only supported in project ${AB_TEST_STAGE_NAMES.join(" and ")} settings`);
  }
  if (typeof (patch as Record<string, unknown>).abTest !== "boolean") {
    throw new Error(`${stage}.abTest must be a boolean`);
  }
}

function validateConfigShape(config: StageAgentConfigurationV1, name: string): void {
  if (!isRecord(config)) throw new Error(`${name} must be an object`);
  assertKnownKeys(config, ["version", "mode", "stages"], name);
  if (config.version !== STAGE_AGENT_CONFIG_VERSION) {
    throw new Error(`${name} has unsupported version`);
  }
  if (config.mode !== "legacy" && config.mode !== "configured") {
    throw new Error(`${name}.mode must be legacy or configured`);
  }
  if (config.stages === undefined) return;
  if (!isRecord(config.stages)) throw new Error(`${name}.stages must be an object`);
  assertKnownKeys(config.stages, STAGE_NAMES, `${name}.stages`);
  for (const stage of STAGE_NAMES) {
    const patch = config.stages[stage];
    if (patch === undefined) continue;
    if (!isRecord(patch)) throw new Error(`${name}.stages.${stage} must be an object`);
    if (patch.accounts !== undefined) {
      if (name === "projectConfig") throw new Error("accounts is only supported in orchestrator defaults");
      validateAccounts(patch.accounts, stage);
    }
    validateAbTest(patch, stage, name === "projectConfig");
    validateFallbackModel(patch.fallbackModel, stage);
    validateFallbackAccountProfileId(patch, stage, name === "projectConfig");
    assertKnownKeys(patch, STORED_STAGE_SELECTION_FIELDS, `${name}.stages.${stage}`);
  }
}

function asStageSelection(value: Partial<Record<StageSelectionField, unknown>>, stage: StageName, defaultsOff: boolean): StageSelection {
  const suffix = defaultsOff ? ": the orchestrator has no stage defaults" : "";
  for (const field of STAGE_SELECTION_FIELDS) {
    if (value[field] === undefined || value[field] === null || value[field] === "") {
      throw new Error(`${stage}.${field} is required${suffix}`);
    }
  }
  const selection = value as StageSelection;
  if (selection.agent !== "claude" && selection.agent !== "codex") {
    throw new Error(`${stage}.agent is unsupported`);
  }
  if (selection.provider !== "anthropic" && selection.provider !== "bedrock" && selection.provider !== "openai" && selection.provider !== "openrouter") {
    throw new Error(`${stage}.provider is unsupported`);
  }
  if (typeof selection.model !== "string" || selection.model.trim() === "") {
    throw new Error(`${stage}.model must be a non-empty string`);
  }
  if (typeof selection.accountProfileId !== "string" || selection.accountProfileId.trim() === "") {
    throw new Error(`${stage}.accountProfileId must be a non-empty string`);
  }
  if (
    typeof selection.invocationTimeoutMs !== "number" ||
    !Number.isInteger(selection.invocationTimeoutMs) ||
    selection.invocationTimeoutMs <= 0
  ) {
    throw new Error(`${stage}.invocationTimeoutMs must be a positive integer`);
  }
  return {
    agent: selection.agent,
    provider: selection.provider,
    model: selection.model,
    accountProfileId: selection.accountProfileId,
    invocationTimeoutMs: selection.invocationTimeoutMs,
  };
}

function validateAgentProvider(stage: StageName, selection: StageSelection, profile: AccountProfile): void {
  validateAccountProfile(profile);
  if (profile.disabled) throw new Error(`${stage}.accountProfileId is disabled`);
  if (profile.agent !== selection.agent) {
    throw new Error(`${stage}.accountProfileId agent does not match selected agent`);
  }
  if (profile.provider !== selection.provider) {
    throw new Error(`${stage}.accountProfileId provider does not match selected provider`);
  }
  if (selection.provider === "openrouter" && profile.authMode === "openrouter-api-key") return;
  if (selection.agent === "claude") {
    if (selection.provider === "anthropic" && profile.authMode === "anthropic-api-key") return;
    if (selection.provider === "anthropic" && profile.authMode === "claude-subscription") return;
    if (selection.provider === "bedrock" && profile.authMode === "bedrock") return;
    throw new Error(`${stage} has unsupported Claude provider/authentication combination`);
  }
  if (selection.provider === "openai" && (profile.authMode === "openai-api-key" || profile.authMode === "codex-subscription")) {
    return;
  }
  throw new Error(`${stage} has unsupported Codex provider/authentication combination`);
}

function validateAccountProfile(profile: AccountProfile): void {
  if (!isRecord(profile)) throw new Error("account profile must be an object");
  if (typeof profile.id !== "string" || profile.id.trim() === "") {
    throw new Error("account profile id must be a non-empty string");
  }
  if (typeof profile.identity !== "string" || profile.identity.trim() === "") {
    throw new Error("account profile identity must be a non-empty string");
  }
  if (!Number.isInteger(profile.revision) || profile.revision <= 0) {
    throw new Error("account profile revision must be a positive integer");
  }
  if (profile.agent !== "claude" && profile.agent !== "codex") {
    throw new Error("account profile agent is unsupported");
  }
  if (profile.provider !== "anthropic" && profile.provider !== "bedrock" && profile.provider !== "openai" && profile.provider !== "openrouter") {
    throw new Error("account profile provider is unsupported");
  }
  if (
    profile.authMode !== "anthropic-api-key" &&
    profile.authMode !== "bedrock" &&
    profile.authMode !== "claude-subscription" &&
    profile.authMode !== "openai-api-key" &&
    profile.authMode !== "codex-subscription" &&
    profile.authMode !== "openrouter-api-key"
  ) {
    throw new Error("account profile authentication mode is unsupported");
  }
  if (profile.disabled !== undefined && typeof profile.disabled !== "boolean") {
    throw new Error("account profile disabled flag must be a boolean");
  }
}

function resolveStage(
  stage: StageName,
  defaults: StageSelectionPatch | undefined,
  override: StageSelectionPatch | undefined,
  remainingJobMs: number | undefined,
  defaultsOff: boolean,
): { selection: StageSelection; sources: Record<StageSelectionField, FieldSource> } {
  const merged: Partial<Record<StageSelectionField, unknown>> = {};
  const sources = {} as Record<StageSelectionField, FieldSource>;
  for (const field of STAGE_SELECTION_FIELDS) {
    const projectValue = override?.[field];
    if (projectValue !== undefined && projectValue !== null) {
      merged[field] = projectValue;
      sources[field] = "project";
      continue;
    }
    merged[field] = defaults?.[field];
    sources[field] = "orchestrator-default";
  }
  const selection = asStageSelection(merged, stage, defaultsOff);
  if (remainingJobMs !== undefined) {
    if (!Number.isInteger(remainingJobMs) || remainingJobMs <= 0) throw new Error("remainingJobMs must be a positive integer");
    if (selection.invocationTimeoutMs > remainingJobMs) {
      selection.invocationTimeoutMs = remainingJobMs;
      sources.invocationTimeoutMs = "job-deadline";
    }
  }
  return { selection, sources };
}

/**
 * A stage keeps its named fallback account when it is implementation, when the
 * project stored `abTest: true` on that stage, or when the call names it.
 */
function usesNamedFallbackAccount(input: ResolveStageAgentConfigInput, stage: StageName): boolean {
  return stage === "implementation"
    || input.projectConfig?.stages?.[stage]?.abTest === true
    || Object.prototype.hasOwnProperty.call(input.abTestRows ?? {}, stage);
}

/** A stage's orchestrator defaults, or none while the defaults are off: a legacy row supplies nothing. */
function defaultsStage(input: ResolveStageAgentConfigInput, stage: StageName): StageSelectionPatch | undefined {
  return input.orchestratorDefaults.mode === "configured" ? input.orchestratorDefaults.stages?.[stage] : undefined;
}

/** Shared effective merge and checks for preparation and current diagnostics. */
function stageAccountCandidates(input: ResolveStageAgentConfigInput, stage: StageName, profileById: Map<string, AccountProfile>) {
  const defaults = defaultsStage(input, stage);
  const override = input.projectConfig?.stages?.[stage];
  const first = defaults?.accounts?.[0];
  const firstProfile = first && profileById.get(first.accountProfileId);
  const base = first ? { ...defaults, ...first, agent: firstProfile?.agent ?? defaults?.agent ?? "claude", provider: firstProfile?.provider ?? defaults?.provider ?? "anthropic" } : defaults;
  const resolved = resolveStage(stage, base, override, input.remainingJobMs, input.orchestratorDefaults.mode !== "configured");
  const projectAccount = override?.accountProfileId != null;
  // Implementation keeps its named fallback account with the test off. Planning
  // applies its named entry only while planning is the stage under test.
  const fallbackAccountProfileId = isAbTestStage(stage) && usesNamedFallbackAccount(input, stage)
    ? override?.fallbackAccountProfileId ?? undefined : undefined;
  const defaultEntries = defaults?.accounts ?? (defaults?.accountProfileId && defaults.model
    ? [{ accountProfileId: defaults.accountProfileId, model: defaults.model }] : []);
  const raw: AccountEntry[] = defaults?.accounts && !projectAccount && fallbackAccountProfileId == null
    ? [...defaults.accounts]
    : [{ accountProfileId: resolved.selection.accountProfileId, model: resolved.selection.model }];
  if (fallbackAccountProfileId != null) {
    raw.splice(1, 0, { accountProfileId: fallbackAccountProfileId, model: override?.fallbackModel ?? "" });
  }
  if (projectAccount || fallbackAccountProfileId != null) {
    // Normalize defaults before appending: blank models belong to the defaults,
    // even when their first entry is deduplicated against the project account.
    const seen = new Set(raw.map(entry => entry.accountProfileId));
    for (const entry of defaultEntries) {
      if (seen.has(entry.accountProfileId)) continue;
      seen.add(entry.accountProfileId);
      raw.push({ ...entry, model: entry.model.trim() ? entry.model : defaultEntries[0].model });
    }
  }
  const entries = raw.map((entry, index) => {
    const p = profileById.get(entry.accountProfileId);
    return { ...entry, ...(index === 0 ? resolved.selection : {}), profileRevision: p?.revision ?? 0,
      agent: index === 0 ? resolved.selection.agent : p?.agent!, provider: index === 0 ? resolved.selection.provider : p?.provider!, authMode: p?.authMode! };
  });
  // A named fallback on entry 1's account is the other A/B row, so it needs its own model;
  // an identical account and model cannot help after a usage limit or an auth failure.
  const sharedAccount = fallbackAccountProfileId != null && entries[1]?.accountProfileId === entries[0].accountProfileId;
  const secondModel = entries[1] && (entries[1].model.trim() ? entries[1].model : entries[0].model);
  const identical = sharedAccount && secondModel === entries[0].model;
  const check = (entry: StageAccount, index?: number): AccountFailure | null => {
    if (identical && index === 1) return "resolution_failed";
    const p = profileById.get(entry.accountProfileId);
    try { if (!p) throw new Error(); validateAgentProvider(stage, { ...resolved.selection, ...entry }, p); }
    catch { return "resolution_failed"; }
    return input.checkAccount?.(entry) ?? null;
  };
  if (fallbackAccountProfileId != null && input.requireFallbackAccount) {
    if (identical) throw new Error(fallbackAccountCollision(stage));
    const reason = check(entries[1], 1);
    if (reason) throw new StageAccountError(stage, reason);
  }
  return { resolved, entries, check, sharedAccount };
}

/** Inspect only this stage's second entry; unrelated stages may have unusable primaries. */
export function resolveSecondRowAccount(input: ResolveStageAgentConfigInput, stage: AbTestStageName): StageAccount | null {
  if (input.projectConfig?.mode !== "configured") return null;
  const profileById = new Map(input.accountProfiles.map(profile => [profile.id, profile]));
  const { entries, check } = stageAccountCandidates({ ...input, abTestRows: { [stage]: "second" } }, stage, profileById);
  const first = entries[0];
  const second = entries[1];
  if (!second) return null;
  const entry = { ...second, model: second.model.trim() ? second.model : first.model };
  if (check(entry, 1)) return null;
  if (entry.model === first.model && entry.provider === profileById.get(first.accountProfileId)?.provider) return null;
  return entry;
}

export function resolveStageAgentConfig(input: ResolveStageAgentConfigInput): StageConfigResolution {
  if (input.projectConfig === null || input.projectConfig === undefined) return { mode: "legacy" };
  validateConfigShape(input.projectConfig, "projectConfig");
  if (input.projectConfig.mode === "legacy") return { mode: "legacy" };
  validateConfigShape(input.orchestratorDefaults, "orchestratorDefaults");

  const profileById = new Map<string, AccountProfile>();
  for (const profile of input.accountProfiles) {
    validateAccountProfile(profile);
    if (profileById.has(profile.id)) throw new Error("account profile id must be unique");
    profileById.set(profile.id, profile);
  }
  const stages = {} as Record<StageName, StageSelection>;
  const sources = {} as Record<StageName, Record<StageSelectionField, FieldSource>>;
  const profiles = {} as ConfiguredStageResolution["profiles"];
  const fallbackModels: ConfiguredStageResolution["fallbackModels"] = {};
  const fallbackModelSources: ConfiguredStageResolution["fallbackModelSources"] = {};

  const selection: ConfiguredStageResolution["selection"] = {};
  const accountFallbacks: ConfiguredStageResolution["accountFallbacks"] = {};
  for (const stage of STAGE_NAMES) {
    const defaults = defaultsStage(input, stage);
    const { resolved, entries, check, sharedAccount } = stageAccountCandidates(input, stage, profileById);
    const projectFallback = input.projectConfig.stages?.[stage]?.fallbackModel;
    const namedFallbackAccountProfileId = input.projectConfig.stages?.[stage]?.fallbackAccountProfileId;
    const fallbackAccountProfileId = isAbTestStage(stage) && usesNamedFallbackAccount(input, stage)
      ? namedFallbackAccountProfileId ?? undefined : undefined;
    // A stored named pair outside the utility stage is inert, including its paired fallback model.
    const storesUnappliedNamedFallback = namedFallbackAccountProfileId != null && fallbackAccountProfileId == null;
    const inheritsFallback = resolved.sources.provider !== "project" && resolved.sources.accountProfileId !== "project";
    const appliedProjectFallback = storesUnappliedNamedFallback ? undefined : projectFallback;
    const fallback = appliedProjectFallback ?? (inheritsFallback ? defaults?.fallbackModel : undefined);
    if (fallback != null && fallbackAccountProfileId == null) {
      fallbackModels[stage] = fallback;
      fallbackModelSources[stage] = appliedProjectFallback != null ? "project" : "orchestrator-default";
    }
    const secondRow = isAbTestStage(stage) && input.abTestRows?.[stage] === "second";
    const candidates = secondRow
      ? entries.map(entry => ({ ...entry, model: entry.model.trim() ? entry.model : entries[0].model })).slice(1)
      : entries;
    // A named fallback on entry 1's account is the other A/B row only: a run that is not
    // row 2 never selects it and never lists it as an account fallback. A row 2 run accepts
    // it as its selection, and its candidates already start at entry 2.
    const choice = chooseStageAccount(candidates, secondRow
      ? (entry, index) => check(entry, index + 1)
      : (entry, index) => sharedAccount && index === 1 ? "resolution_failed" : check(entry, index));
    if (secondRow && choice.chosen) {
      choice.chosen.index += 1;
      for (const skipped of choice.skipped) skipped.index += 1;
    }
    // A project account is mandatory; appended defaults are runtime fallbacks.
    if (!secondRow && input.projectConfig.stages?.[stage]?.accountProfileId != null &&
        (!choice.chosen || choice.chosen.index !== 0)) {
      throw new StageAccountError(stage, choice.chosen ? choice.skipped[0].reason : choice.failure);
    }
    if (!choice.chosen) {
      // Preserve the existing fixed resolver messages for flat configurations.
      if (!defaults?.accounts && choice.failure === "resolution_failed") {
        const p = profileById.get(resolved.selection.accountProfileId);
        if (!p) throw new Error(`${stage}.accountProfileId does not reference a known profile`);
        validateAgentProvider(stage, resolved.selection, p);
      }
      throw new StageAccountError(stage, choice.failure);
    }
    // One order for every stage: its own account (the chosen entry), then the other A/B
    // row, then the remaining accounts. A row 2 run starts its candidates at entry 2, so
    // entry 1 is prepended when it passes its check. Entry 1 is the account the operator
    // selected as the main one, so it stays in front of the list whatever its auth mode,
    // as does a named fallback account. An entry on entry 1's own account is the other A/B
    // row alone: it is never prepended (the accounts are equal) and row 1 never lists it.
    // Copy exactly the six `StageAccount` keys:
    // entry 1 in `entries` also carries `invocationTimeoutMs`, which `copyAccountFallbacks`
    // refuses, so spreading it would make every row-2 launch fail.
    if (secondRow) {
      const primary = entries[0];
      if (primary.accountProfileId !== choice.chosen.accountProfileId && check(primary, 0) === null) {
        choice.fallbacks.unshift({
          accountProfileId: primary.accountProfileId,
          profileRevision: primary.profileRevision,
          agent: primary.agent,
          provider: primary.provider,
          authMode: primary.authMode,
          model: primary.model,
        });
      }
    }
    // Planning and review carry the mark, for the plan check and the review check;
    // implementation never does. The other A/B row is entry 2 on row 1 and entry 1 on row 2.
    // Mark it only while it is in the list, differs from the run's account, and can supply a
    // different model or provider.
    if ((stage === "planning" || stage === "review") && input.abTestRows?.[stage] !== undefined) {
      const other = entries[secondRow ? 0 : 1];
      const marked = other && choice.fallbacks.find(entry => entry.accountProfileId === other.accountProfileId);
      if (marked && marked.accountProfileId !== choice.chosen.accountProfileId
          && (marked.model !== choice.chosen.model || marked.provider !== choice.chosen.provider)) {
        marked.otherRow = true;
      }
    }
    if (defaults?.accounts || input.projectConfig.stages?.[stage]?.accountProfileId != null || fallbackAccountProfileId != null) {
      selection[stage] = { chosen: choice.chosen.index, skipped: choice.skipped };
      if (choice.fallbacks.length) accountFallbacks[stage] = choice.fallbacks;
    }
    if (choice.chosen.index > 0) {
      // Later entries supply their own profile fields; a blank model inherits
      // the first candidate's effective model for model-only overrides.
      // Appended defaults have already had their blank models resolved.
      for (const field of ["accountProfileId", "agent", "provider"] as const) {
        resolved.sources[field] = fallbackAccountProfileId != null && choice.chosen.index === 1 ? "project" : "orchestrator-default";
      }
      if (entries[choice.chosen.index].model.trim()) {
        resolved.sources.model = fallbackAccountProfileId != null && choice.chosen.index === 1 ? "project" : "orchestrator-default";
      }
    }
    for (const field of ["accountProfileId", "agent", "provider", "model"] as const) resolved.selection[field] = choice.chosen[field] as never;
    // Rows on one account need no second binding: the other row's model is the model fallback.
    // Only while the run stays on that account (entry 1 for row 1, entry 2 for row 2).
    if (sharedAccount && choice.chosen.index === (secondRow ? 1 : 0)) {
      const otherModel = entries[secondRow ? 0 : 1].model;
      if (otherModel.trim() && otherModel !== choice.chosen.model) {
        fallbackModels[stage] = otherModel;
        fallbackModelSources[stage] = "project";
      }
    }
    if (choice.chosen.agent !== entries[0].agent || choice.chosen.provider !== entries[0].provider) {
      delete fallbackModels[stage];
      delete fallbackModelSources[stage];
    } else if (fallbackAccountProfileId == null && fallback === resolved.selection.model) {
      if (choice.chosen.index === 0 && (!defaults?.accounts || input.projectConfig.stages?.[stage]?.accountProfileId != null)) {
        throw new Error(`${stage}.fallbackModel must differ from model`);
      }
      // Backend selection can make the stage fallback redundant for this run.
      delete fallbackModels[stage];
      delete fallbackModelSources[stage];
    }
    const profile = profileById.get(resolved.selection.accountProfileId);
    if (!profile) throw new Error(`${stage}.accountProfileId does not reference a known profile`);
    validateAgentProvider(stage, resolved.selection, profile);
    stages[stage] = resolved.selection;
    sources[stage] = resolved.sources;
    profiles[stage] = {
      id: profile.id,
      identity: profile.identity,
      revision: profile.revision,
      agent: profile.agent,
      provider: profile.provider,
      authMode: profile.authMode,
    };
  }

  return { mode: "configured", stages, sources, profiles, fallbackModels, fallbackModelSources, selection, accountFallbacks, accountEntries: inspectStageAccounts(input) };
}

/** Current checks for the resolved admin view, including stages with no usable account. */
export function inspectStageAccounts(input: ResolveStageAgentConfigInput): NonNullable<ConfiguredStageResolution["accountEntries"]> {
  const entries: NonNullable<ConfiguredStageResolution["accountEntries"]> = {};
  for (const stage of STAGE_NAMES) {
    let candidates: ReturnType<typeof stageAccountCandidates>;
    try {
      candidates = stageAccountCandidates(input, stage, new Map(input.accountProfiles.map(p => [p.id, p])));
    } catch {
      // Diagnostics must remain available when a stage cannot form a complete
      // selection (for example after defaults are returned to legacy mode).
      entries[stage] = [];
      continue;
    }
    const firstModel = candidates.entries[0].model;
    entries[stage] = candidates.entries.map((entry, index) => {
      const normalized = { ...entry, model: entry.model.trim() ? entry.model : firstModel };
      const reason = candidates.check(normalized, index);
      return { index, accountProfileId: entry.accountProfileId, model: normalized.model, passes: reason === null, reason };
    });
  }
  return entries;
}

export function describeInvocationLimit(selection: Pick<StageSelection, "agent" | "invocationTimeoutMs">): string {
  if (selection.agent === "claude") {
    return `Claude native turn limits remain separate; this stage also has an elapsed timeout of ${selection.invocationTimeoutMs}ms.`;
  }
  return `Codex is bounded by elapsed time (${selection.invocationTimeoutMs}ms) and the existing AI-Implement loop iteration cap.`;
}
