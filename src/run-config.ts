import type { ModelPriceRates } from "./model-price-estimate.js";
import {
  checkModelSettings,
  unsupportedModelSettingPairs,
  type ModelSettings,
  type ModelSettingResultReason,
  type ModelSettingResults,
} from "./model-settings.js";
import type { ReferenceRepo } from "./reference-repos.js";
import { DEFAULT_RETRY_POLICY, type RetryPolicy } from "./pipeline/retry-backoff.js";
import type { RepoMapping, ReviewerSelection } from "./config.js";
import { isReviewProcessId, type ReviewProcessId } from "./review-process.js";
import { validateReviewFixMetadata, type ReviewFixMetadataV1 } from "./review-fix-contract.js";
import {
  STAGE_NAMES,
  STAGE_SELECTION_FIELDS,
  type AccountAuthMode,
  type ConfiguredStageResolution,
  type FieldSource,
  type StageAccount,
  type StageName,
  type StageSelection,
  type StageSelectionField,
} from "./agent-config.js";
import {
  parseModelAuthGrantBootstrap,
  parseModelAuthContext,
  parseExecutionPolicy,
  parseSealedModelAuthBootstrap,
  type ModelAuthGrantBootstrapV1,
  type ModelAuthContextV1,
  type ExecutionPolicyV1,
  type SealedModelAuthBootstrapV1,
} from "./model-auth-contract.js";

/** Counts from the last snapshot successfully loaded into Stardog. */
export interface KgSnapshotBaseline {
  parts: Record<string, number>;
  at: number;
  triggerId: string;
}

export const RESOLVED_AGENT_SNAPSHOT_VERSION = 1;

/**
 * Frozen, already-resolved stage configuration carried on the envelope. Distinct from the
 * unresolved `StageAgentConfigurationV1`: decoding never re-resolves defaults or permissions.
 * It is data, not proof of authorization, and never carries a credential value — credential
 * grants belong to the protected bootstrap namespace (AII-680), not this field.
 */
export interface ConfigRevisionRef {
  configRevisionId: string;
  revision: number;
}

export interface ResolvedAgentSnapshotV1 {
  version: 1;
  snapshotId: string;
  /** Immutable row id and positive revision of each configuration layer the snapshot was resolved from. */
  configRevisions: { orchestratorDefault: ConfigRevisionRef; project: ConfigRevisionRef };
  stages: ConfiguredStageResolution["stages"];
  sources: ConfiguredStageResolution["sources"];
  profiles: ConfiguredStageResolution["profiles"];
}

export interface RunModelPrices {
  prices: (ModelPriceRates & { version: string; effectiveFrom: string | null })[];
  fetchedAt: number | null;
}

/** Validate optional data and project public fields at the runner trust boundary.
 * A malformed copy is omitted wholesale so prices cannot prevent a run from starting.
 */
export function copyModelPrices(value: unknown): RunModelPrices | undefined {
  if (!isRec(value) || !Array.isArray(value.prices) || value.prices.length === 0) return undefined;
  if (value.fetchedAt !== null && (typeof value.fetchedAt !== "number"
    || !Number.isSafeInteger(value.fetchedAt) || value.fetchedAt < 0
    || !Number.isFinite(new Date(value.fetchedAt).getTime()))) return undefined;
  const prices: RunModelPrices["prices"] = [];
  for (const price of value.prices) {
    if (!isRec(price)) return undefined;
    const { model, version, effectiveFrom, inputUsd, outputUsd, cacheReadUsd, cacheWriteUsd } = price;
    // Match the public control-plane decimal and effectiveFrom contracts without importing
    // the Restate service (and its server dependencies) into the runner.
    if (typeof model !== "string" || typeof version !== "string"
      || (effectiveFrom !== null && (typeof effectiveFrom !== "string"
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(effectiveFrom)))
      || typeof inputUsd !== "string" || !/^\d+(?:\.\d+)?$/.test(inputUsd)
      || typeof outputUsd !== "string" || !/^\d+(?:\.\d+)?$/.test(outputUsd)
      || typeof cacheReadUsd !== "string" || !/^\d+(?:\.\d+)?$/.test(cacheReadUsd)
      || typeof cacheWriteUsd !== "string" || !/^\d+(?:\.\d+)?$/.test(cacheWriteUsd)) return undefined;
    prices.push({ model, version, effectiveFrom, inputUsd, outputUsd, cacheReadUsd, cacheWriteUsd });
  }
  return { prices, fetchedAt: value.fetchedAt };
}

/** Public model ids only; malformed optional maps never prevent a launch. */
export function copyModelFallbacks(value: unknown): Partial<Record<StageName, string>> | undefined {
  if (!isRec(value) || Object.keys(value).length === 0) return undefined;
  const out: Partial<Record<StageName, string>> = {};
  for (const [stage, model] of Object.entries(value)) {
    // Same character contract as ATTRIBUTION_MODEL_RE, without attribution secret filtering.
    if (!(STAGE_NAMES as readonly string[]).includes(stage)
      || typeof model !== "string" || !/^[\x21-\x7e]{1,128}$/.test(model)) return undefined;
    out[stage as StageName] = model;
  }
  return out;
}

/** Frozen public account metadata only. Invalid input never echoes supplied values. */
export type AccountFallbacks = Partial<Record<StageName, StageAccount[]>>;
export function copyAccountFallbacks(value: unknown): AccountFallbacks | undefined {
  if (value === undefined) return undefined;
  const fail = (): never => { throw new Error("invalid run_config.accountFallbacks"); };
  if (!isRec(value)) return fail();
  const out: AccountFallbacks = {};
  const keys = ["accountProfileId", "profileRevision", "agent", "provider", "authMode", "model"];
  for (const [stage, entries] of Object.entries(value)) {
    if (!(STAGE_NAMES as readonly string[]).includes(stage) || !Array.isArray(entries)) return fail();
    const copied: StageAccount[] = [];
    for (const entry of entries) {
      if (!isRec(entry) || Object.keys(entry).some(k => !keys.includes(k) && k !== "otherRow")
        || (Object.prototype.hasOwnProperty.call(entry, "otherRow") && entry.otherRow !== true)
        || typeof entry.accountProfileId !== "string" || !entry.accountProfileId.trim()
        || !Number.isSafeInteger(entry.profileRevision) || (entry.profileRevision as number) < 1
        || !["claude", "codex"].includes(entry.agent as string)
        || !["anthropic", "bedrock", "openai", "openrouter"].includes(entry.provider as string)
        || !["anthropic-api-key", "bedrock", "claude-subscription", "openai-api-key", "codex-subscription", "openrouter-api-key"].includes(entry.authMode as string)
        || typeof entry.model !== "string" || !entry.model.trim()) return fail();
      copied.push({ accountProfileId: entry.accountProfileId, profileRevision: entry.profileRevision,
        agent: entry.agent, provider: entry.provider, authMode: entry.authMode, model: entry.model,
        ...(entry.otherRow === true ? { otherRow: true as const } : {}) } as StageAccount);
    }
    if (copied.length) out[stage as StageName] = copied;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Versioned orchestrator→runner config envelope. Travels as ONE
 * workflow_dispatch input (`run_config`) on GHA and as the
 * AI_IMPLEMENT_RUN_CONFIG env var on Fly/local. The generic envelope never carries
 * secrets: run_token / run_progress_token stay separate inputs so the workflow can
 * ::add-mask:: them. The optional `credentials` namespace (AII-981) is the only
 * credential-bearing field; it is reachable solely through the trusted transport
 * helpers (`encodeTrustedRunConfig` / `decodeTrustedRunConfig`), never through
 * `encodeRunConfig`, `decodeRunConfig`, `pickKnownKeys` or `diagnosticProjection`.
 */
export interface RunConfigV1 {
  modelPrices?: RunModelPrices;
  modelFallbacks?: Partial<Record<StageName, string>>;
  /** Saved request parameters, Claude Code environment variables, and context sizes keyed by exact model id (AII-2337).
   *  Absent uses runner defaults.
   *  An explicit empty map clears all overrides; a present-but-invalid map fails encode/decode rather than
   *  being dropped, since a run must not start with settings the runner cannot read. */
  modelSettings?: ModelSettings;
  /** Decode-only (AII-2414): each `modelSettings` key the runner dropped in `use` mode, naming the
   *  model id, key, status and reason only — never a setting value. `encodeRunConfig` never writes
   *  it and `pickKnownKeys` ignores a copy in input JSON, so it never crosses the envelope. */
  modelSettingsUnapplied?: UnappliedModelSetting[];
  accountFallbacks?: AccountFallbacks;
  v: 1;
  issue: { id: string; identifier: string; title: string; description: string };
  reviewOnly?: {
    reviewers: ReviewerSelection[];
    expectedHeadSha?: string;
    /** Set by the orchestrator when a roll-up parent's tracker body was read as blank:
     *  `gap-analysis` was omitted from `reviewers`, and the verdict comment renders the
     *  informational "not run" line instead of treating it as a failed reviewer. */
    gapAnalysisNotRunReason?: "blank-parent-issue";
  };
  prNumber?: string;
  baseBranch?: string;
  runnerPhase?: "implementation" | "gap-analysis" | "planning" | "kg-refresh";
  /** Refresh run identity (owner/repo): the customer KG repo in customer mode, the picked project's owner/repo in base mode. */
  kgSourceRepo?: string;
  baseline?: KgSnapshotBaseline;
  /** The triples the target Stardog database already holds, counted by the orchestrator before a base-mode
   *  dispatch that has no baseline (AII-2639). Absent when the count was not needed. */
  kgServedTriples?: number;
  kgBaseMode?: true;
  /** Capability sign (AII-2323): the orchestrator accepts `details` on each invocation record. */
  callDetails?: true;
  kgNamespace?: string;
  kgCodeRepo?: string;
  kgGraphName?: string;
  kgGraphLabel?: string;
  kgSourcesYml?: string;
  kgStardogDb?: string;

  /** True when this kg-refresh dispatch should run kg-snapshot-push in dry-run mode (AII-632). */
  kgDryRun?: true;
  /** Branch to check out instead of the KG source repo's default branch (AII-633 PR-triggered dry-run). Absent = unchanged default-branch clone. */
  kgSourceRef?: string;
  branchPrefix?: string;
  skillsRepo?: string;
  runnerCallbackUrl?: string;
  maxTurns?: number;
  maxIterations?: number;
  commentInstruction?: string;
  sensitiveFiles?: { add?: string[]; allow?: string[] };
  profiles?: string[];
  /** Issue assignee display name (Jira), used to attribute the opened PR's title. */
  assigneeName?: string;
  planningContext?: { parent?: string; siblings?: string; dependencies?: string; pastLessons?: string };
  /** True when this dispatch is a grouping parent's own closing-work run. The runner uses
   *  this to finalize cleanly when the agent produces no changes (Case B). */
  groupingParent?: boolean;
  /** Per-project dependency-repo read access. Absent = feature off. */
  dependencyTokenScope?: "installation";
  /** Reference repositories cloned read-only into the workspace. Absent on planning and kg-refresh dispatches. */
  referenceRepos?: ReferenceRepo[];
  /** `"ignore"` tells the runner to skip the prompt text and `model` front matter of the repo
   *  prompt file: `PLANNING.md` on a planning run, `WORKFLOW.md` on an implementation or
   *  gap-analysis run. The hosted implementation run still reads `WORKFLOW.md` for its
   *  `setup`/`verify`/`teardown` hooks. Only the exact string `"ignore"` is kept; any other
   *  value is dropped during decode (a new runner must survive an old orchestrator during a
   *  deploy) and absence preserves today's behavior. */
  repoPromptFiles?: "ignore";
  /** Which reviewers run on this project's PRs. Absent = runner uses DEFAULT_REVIEWER_SELECTION. */
  reviewers?: ReviewerSelection[];
  /** The project's review process (ADR 038). Absent = `ai-implement`. */
  reviewProcess?: ReviewProcessId;
  /** Extra GitHub logins trusted as review authors. Absent = the process's own authors; the list adds, never replaces. */
  trustedReviewAuthors?: string[];
  /** Global retry/backoff policy and reviewer turn cap. Absent = runner uses DEFAULT_RETRY_POLICY. */
  retryPolicy?: RetryPolicy;
  /** Restate review-fix pilot attempt identity (AII-776), the canonical shape defined by the
   *  AII-770 contract (`src/review-fix-contract.ts`). Absent = Legacy (non-pilot) dispatch.
   *  An explicit-but-malformed value fails closed from decodeRunConfig rather than being
   *  dropped — unlike the other optional envelope fields, it cannot silently degrade to Legacy.
   *  Carries no credential; repository/PR/execution authority is verified downstream against
   *  stored state, not trusted from this field. */
  reviewFix?: ReviewFixMetadataV1;
  /** Resolved per-stage agent/model snapshot (AII-944). Absent = legacy Claude behavior.
   *  Present-but-invalid fails closed from encode/decode/builder. Old runners drop this field
   *  silently (see docs/workflow-envelope.md mixed-version matrix), so no writer may set it
   *  until a readiness gate rejects configured work on runners lacking support. */
  agentConfig?: ResolvedAgentSnapshotV1;
  /** Private credential namespace (AII-981), validated independently of `agentConfig`. Only the
   *  trusted transport helpers read or write it; absent = legacy envelope. The protected Fly bootstrap path of
   *  `buildSessionMachineConfig` (src/fly-machines.ts) writes `modelAuthGrant` only. */
  credentials?: RunCredentialsV1;
}

export const RUN_CREDENTIALS_VERSION = 1;
const MAX_CREDENTIAL_TOKEN_CHARS = 4096;
const CREDENTIAL_TOKEN_FIELDS = ["resultToken", "progressToken", "publicationToken", "attemptToken"] as const;
const CREDENTIAL_FIELDS = ["version", ...CREDENTIAL_TOKEN_FIELDS, "modelAuthGrant", "modelAuthContext", "executionPolicy"] as const;

/**
 * Versioned typed credentials for trusted transport. Token fields mirror the synthetic audiences
 * run_token (result), run_progress_token, run_publication_token and run_attempt_token.
 * `modelAuthGrant` reuses the model-auth contract (plain grant or sealed Fly form); it is
 * never part of `agentConfig`.
 */
export interface RunCredentialsV1 {
  version: 1;
  resultToken?: string;
  progressToken?: string;
  publicationToken?: string;
  attemptToken?: string;
  modelAuthGrant?: ModelAuthGrantBootstrapV1 | SealedModelAuthBootstrapV1;
  /** Dispatcher-authored GHA launch context (AII-1427), independent of the grant. Protected-only. */
  modelAuthContext?: ModelAuthContextV1;
  /**
   * Operator-approved ephemeral full-access policy (AII-1437). Protected-only.
   * A `gha` policy must match `modelAuthContext`. A `fly` policy requires a sealed Fly
   * `modelAuthGrant` with the same `dispatchId` and no `modelAuthContext`; the runner
   * checks `projectKey` after it opens the grant.
   */
  executionPolicy?: ExecutionPolicyV1;
}

const MAX_DESCRIPTION_CHARS = 40_000;
const TRUNCATION_MARKER = "\n\n[truncated by ai-implement: description exceeded envelope cap]";

const AUTH_MODES: readonly AccountAuthMode[] = [
  "anthropic-api-key", "bedrock", "claude-subscription", "openai-api-key", "codex-subscription", "openrouter-api-key",
];
const FIELD_SOURCES: readonly FieldSource[] = ["orchestrator-default", "project", "job-deadline"];
const PROFILE_KEYS = ["id", "identity", "revision", "agent", "provider", "authMode"] as const;
const MAX_SNAPSHOT_STRING = 256;

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function snapshotFail(path: string, problem: string): never {
  throw new Error(`run_config.agentConfig${path} ${problem}`);
}

function snapshotKeys(v: Rec, known: readonly string[], path: string): void {
  // Report the count only: key names may themselves be attacker-chosen or credential-shaped.
  if (Object.keys(v).some((k) => !known.includes(k))) snapshotFail(path, "contains unknown field(s)");
}

function snapshotObject(v: unknown, path: string): Rec {
  if (!isRec(v)) snapshotFail(path, "must be an object");
  return v;
}

function snapshotString(v: unknown, path: string): string {
  if (typeof v !== "string" || v.trim() === "" || v.length > MAX_SNAPSHOT_STRING) {
    snapshotFail(path, "must be a non-empty bounded string");
  }
  return v;
}

function snapshotPositiveInt(v: unknown, path: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) snapshotFail(path, "must be a positive integer");
  return v;
}

function snapshotEnum<T extends string>(v: unknown, allowed: readonly T[], path: string): T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) snapshotFail(path, "is unsupported");
  return v as T;
}

function supportedCombination(agent: string, provider: string, authMode: string): boolean {
  if (provider === "openrouter" && authMode === "openrouter-api-key") return true;
  if (agent === "claude") {
    return (provider === "anthropic" && (authMode === "anthropic-api-key" || authMode === "claude-subscription"))
      || (provider === "bedrock" && authMode === "bedrock");
  }
  return provider === "openai" && (authMode === "openai-api-key" || authMode === "codex-subscription");
}

/**
 * Pure structural validation of a resolved snapshot. Returns a rebuilt copy containing only
 * known fields; throws with path-only, bounded diagnostics that never echo input values.
 * Checks internal consistency only — it does not re-resolve defaults or check permissions.
 */
export function validateResolvedAgentSnapshot(value: unknown): ResolvedAgentSnapshotV1 {
  const root = snapshotObject(value, "");
  snapshotKeys(root, ["version", "snapshotId", "configRevisions", "stages", "sources", "profiles"], "");
  if (root.version !== RESOLVED_AGENT_SNAPSHOT_VERSION) snapshotFail(".version", "is unsupported");
  const snapshotId = snapshotString(root.snapshotId, ".snapshotId");
  const revs = snapshotObject(root.configRevisions, ".configRevisions");
  snapshotKeys(revs, ["orchestratorDefault", "project"], ".configRevisions");
  const revisionRef = (raw: unknown, path: string): ConfigRevisionRef => {
    const ref = snapshotObject(raw, path);
    snapshotKeys(ref, ["configRevisionId", "revision"], path);
    return {
      configRevisionId: snapshotString(ref.configRevisionId, `${path}.configRevisionId`),
      revision: snapshotPositiveInt(ref.revision, `${path}.revision`),
    };
  };
  const configRevisions = {
    orchestratorDefault: revisionRef(revs.orchestratorDefault, ".configRevisions.orchestratorDefault"),
    project: revisionRef(revs.project, ".configRevisions.project"),
  };
  const stagesIn = snapshotObject(root.stages, ".stages");
  const sourcesIn = snapshotObject(root.sources, ".sources");
  const profilesIn = snapshotObject(root.profiles, ".profiles");
  for (const [name, obj] of [["stages", stagesIn], ["sources", sourcesIn], ["profiles", profilesIn]] as const) {
    snapshotKeys(obj, STAGE_NAMES, `.${name}`);
    for (const stage of STAGE_NAMES) if (obj[stage] === undefined) snapshotFail(`.${name}.${stage}`, "is required");
  }
  const stages = {} as Record<StageName, StageSelection>;
  const sources = {} as Record<StageName, Record<StageSelectionField, FieldSource>>;
  const profiles = {} as ConfiguredStageResolution["profiles"];
  for (const stage of STAGE_NAMES) {
    const sp = `.stages.${stage}`;
    const sel = snapshotObject(stagesIn[stage], sp);
    snapshotKeys(sel, STAGE_SELECTION_FIELDS, sp);
    const selection: StageSelection = {
      agent: snapshotEnum(sel.agent, ["claude", "codex"], `${sp}.agent`),
      provider: snapshotEnum(sel.provider, ["anthropic", "bedrock", "openai", "openrouter"], `${sp}.provider`),
      model: snapshotString(sel.model, `${sp}.model`),
      accountProfileId: snapshotString(sel.accountProfileId, `${sp}.accountProfileId`),
      invocationTimeoutMs: snapshotPositiveInt(sel.invocationTimeoutMs, `${sp}.invocationTimeoutMs`),
    };
    const srp = `.sources.${stage}`;
    const src = snapshotObject(sourcesIn[stage], srp);
    snapshotKeys(src, STAGE_SELECTION_FIELDS, srp);
    const fieldSources = {} as Record<StageSelectionField, FieldSource>;
    for (const field of STAGE_SELECTION_FIELDS) {
      fieldSources[field] = snapshotEnum(src[field], field === "model" ? [...FIELD_SOURCES, "issue"] as const : FIELD_SOURCES, `${srp}.${field}`);
    }
    const pp = `.profiles.${stage}`;
    const prof = snapshotObject(profilesIn[stage], pp);
    snapshotKeys(prof, PROFILE_KEYS, pp);
    const profile = {
      id: snapshotString(prof.id, `${pp}.id`),
      identity: snapshotString(prof.identity, `${pp}.identity`),
      revision: snapshotPositiveInt(prof.revision, `${pp}.revision`),
      agent: snapshotEnum(prof.agent, ["claude", "codex"], `${pp}.agent`),
      provider: snapshotEnum(prof.provider, ["anthropic", "bedrock", "openai", "openrouter"], `${pp}.provider`),
      authMode: snapshotEnum(prof.authMode, AUTH_MODES, `${pp}.authMode`),
    };
    if (profile.id !== selection.accountProfileId) snapshotFail(pp, "does not match the stage accountProfileId");
    if (profile.agent !== selection.agent) snapshotFail(pp, "agent does not match the stage agent");
    if (profile.provider !== selection.provider) snapshotFail(pp, "provider does not match the stage provider");
    if (!supportedCombination(profile.agent, profile.provider, profile.authMode)) {
      snapshotFail(pp, "has an unsupported agent/provider/authMode combination");
    }
    stages[stage] = selection;
    sources[stage] = fieldSources;
    profiles[stage] = profile;
  }
  return { version: 1, snapshotId, configRevisions, stages, sources, profiles };
}

function credentialsFail(path: string, problem: string): never {
  throw new Error(`run_config.credentials${path} ${problem}`);
}

/**
 * Pure validation of the credentials namespace. Rebuilds a copy from known fields only; errors are
 * path-only and bounded, and never echo values or key names (both may be attacker-chosen). Grant
 * parser errors are replaced by a fixed message for the same reason.
 */
export function validateRunCredentials(value: unknown): RunCredentialsV1 {
  if (!isRec(value)) credentialsFail("", "must be an object");
  if (Object.keys(value).some((k) => !(CREDENTIAL_FIELDS as readonly string[]).includes(k))) {
    credentialsFail("", "contains unknown field(s)");
  }
  if (value.version !== RUN_CREDENTIALS_VERSION) credentialsFail(".version", "is unsupported");
  const out: RunCredentialsV1 = { version: 1 };
  for (const field of CREDENTIAL_TOKEN_FIELDS) {
    const token = value[field];
    if (token === undefined) continue;
    if (typeof token !== "string" || token.length === 0 || token.length > MAX_CREDENTIAL_TOKEN_CHARS
        || /\s/.test(token)) {
      credentialsFail(`.${field}`, "must be a non-empty bounded token");
    }
    out[field] = token;
  }
  if (value.modelAuthGrant !== undefined) {
    const grant = value.modelAuthGrant;
    const parsed = isRec(grant) && "algorithm" in grant
      ? parseSealedModelAuthBootstrap(grant)
      : parseModelAuthGrantBootstrap(grant);
    if (!parsed.ok) credentialsFail(".modelAuthGrant", "is invalid");
    out.modelAuthGrant = parsed.value;
  }
  if (value.modelAuthContext !== undefined) {
    const parsed = parseModelAuthContext(value.modelAuthContext);
    if (!parsed.ok) credentialsFail(".modelAuthContext", "is invalid");
    out.modelAuthContext = parsed.value;
  }
  if (value.executionPolicy !== undefined) {
    const parsed = parseExecutionPolicy(value.executionPolicy);
    if (!parsed.ok) credentialsFail(".executionPolicy", "is invalid");
    const ctx = out.modelAuthContext;
    const policy = parsed.value;
    if (policy.backend === "gha") {
      if (!ctx || ctx.dispatchId !== policy.dispatchId || ctx.projectKey !== policy.projectKey
          || ctx.backend !== policy.backend) {
        credentialsFail(".executionPolicy", "does not match the launch context");
      }
    } else {
      const grant = out.modelAuthGrant;
      // The sealed wrapper binds dispatch/backend; project binding is checked after opening it.
      if (ctx || !grant || !("algorithm" in grant) || grant.backend !== "fly"
          || grant.dispatchId !== policy.dispatchId) {
        credentialsFail(".executionPolicy", "does not match the sealed launch grant");
      }
    }
    out.executionPolicy = parsed.value;
  }
  return out;
}

function boundedDescription(config: RunConfigV1): RunConfigV1["issue"] {
  const description = config.issue.description.length > MAX_DESCRIPTION_CHARS
    ? config.issue.description.slice(0, MAX_DESCRIPTION_CHARS) + TRUNCATION_MARKER
    : config.issue.description;
  return { ...config.issue, description };
}

/**
 * Generic encoder (logging, persistence, diagnostics-adjacent paths). Never emits credentials:
 * the payload is built from the known-key allowlist, so the namespace and any unknown field
 * (including an encoded private envelope on a spread config) are dropped, not rejected. Use `encodeTrustedRunConfig` for private transport.
 */
export function encodeRunConfig(config: RunConfigV1): string {
  if (config.agentConfig !== undefined) validateResolvedAgentSnapshot(config.agentConfig);
  const payload = { ...pickKnownKeys(config), issue: boundedDescription(config) };
  return Buffer.from(JSON.stringify(payload), "utf-8").toString("base64");
}

/** Trusted-transport encoder: generic payload plus the validated credentials namespace when present. */
export function encodeTrustedRunConfig(config: RunConfigV1): string {
  const generic = JSON.parse(Buffer.from(encodeRunConfig(config), "base64").toString("utf-8")) as Rec;
  if (config.credentials !== undefined) generic.credentials = validateRunCredentials(config.credentials);
  return Buffer.from(JSON.stringify(generic), "utf-8").toString("base64");
}

/**
 * Credential-free projection safe to log or persist. Built from the known-key allowlist, so
 * unknown keys (including any encoded private envelope held on a spread config) are dropped;
 * credential presence is reported by field name only.
 */
export function diagnosticProjection(config: RunConfigV1): RunConfigV1 & { credentialFields?: string[] } {
  const projected: RunConfigV1 & { credentialFields?: string[] } = pickKnownKeys(config);
  const creds: unknown = config.credentials;
  if (isRec(creds)) {
    const present = CREDENTIAL_TOKEN_FIELDS.filter((f) => creds[f] !== undefined) as string[];
    if (creds.modelAuthGrant !== undefined) present.push("modelAuthGrant");
    if (creds.modelAuthContext !== undefined) present.push("modelAuthContext");
    if (creds.executionPolicy !== undefined) present.push("executionPolicy");
    projected.credentialFields = present;
  }
  return projected;
}

/**
 * Generic decoder. A present `credentials` namespace is validated (fail closed) but never
 * returned; `decodeTrustedRunConfig` is the only reader.
 */
export function decodeRunConfig(encoded: string, options: { quietModelSettings?: boolean } = {}): RunConfigV1 {
  return decodeEnvelope(encoded, false, options);
}

/** Trusted-transport decoder: also returns the validated credentials namespace when present. */
export function decodeTrustedRunConfig(encoded: string, options: { quietModelSettings?: boolean } = {}): RunConfigV1 {
  return decodeEnvelope(encoded, true, options);
}

function decodeEnvelope(
  encoded: string,
  trusted: boolean,
  options: { quietModelSettings?: boolean } = {},
): RunConfigV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf-8"));
  } catch (err) {
    throw new Error(`run_config is not valid base64 JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const cfg = parsed as Partial<RunConfigV1> & { v?: unknown };
  if (cfg.v !== 1) throw new Error(`unsupported run_config version: ${String(cfg.v)}`);
  const issue = cfg.issue as RunConfigV1["issue"] | undefined;
  if (!issue || typeof issue.id !== "string" || typeof issue.identifier !== "string"
      || typeof issue.title !== "string" || typeof issue.description !== "string") {
    throw new Error("run_config missing required issue block");
  }
  // reviewFix is an explicit pilot marker: unlike every other optional envelope field, a
  // present-but-invalid value must throw rather than be dropped and fall back to Legacy
  // (AII-776). Validated against the canonical AII-770 contract, not a local reimplementation,
  // so the envelope and result sides of the pilot agree on one shape.
  if (cfg.reviewFix !== undefined) {
    const result = validateReviewFixMetadata(cfg.reviewFix);
    if (!result.ok) throw new Error(`run_config.reviewFix is invalid: ${result.error}`);
    cfg.reviewFix = result.value;
  }
  // agentConfig fails closed like reviewFix: a malformed snapshot must never degrade to legacy.
  if (cfg.agentConfig !== undefined) cfg.agentConfig = validateResolvedAgentSnapshot(cfg.agentConfig);
  // Independent of agentConfig; validated whenever present so malformed credentials never pass silently.
  const credentials = cfg.credentials === undefined ? undefined : validateRunCredentials(cfg.credentials);
  const picked = pickKnownKeysWithModelSettingsResults(cfg as RunConfigV1, options.quietModelSettings !== true);
  const known = picked.config;
  if (picked.modelSettingsUnapplied.length > 0) known.modelSettingsUnapplied = picked.modelSettingsUnapplied;
  if (trusted && credentials !== undefined) known.credentials = credentials;
  return known;
}

/** One `modelSettings` key dropped on use, carrying names and reason only — never a value. */
export interface UnappliedModelSetting {
  model: string;
  key: string;
  status: "unsupported";
  reason: ModelSettingResultReason;
}

/** Parameters accepted by a portable task document (subset of RunConfigV1). */
export interface TaskDocumentParams {
  title: string;
  description: string;
  identifier?: string;
  baseBranch?: string;
  profiles?: string[];
  maxTurns?: number;
  maxIterations?: number;
}

/**
 * Build a minimal local RunConfigV1 from a parsed task document.
 * The caller is responsible for supplying a stable `issueId` (UUID).
 * When `params.identifier` is absent, a timestamp-based fallback is used.
 */
export function runConfigFromTaskDocument(params: TaskDocumentParams, issueId: string): RunConfigV1 {
  const config: RunConfigV1 = {
    v: 1,
    issue: {
      id: issueId,
      identifier: params.identifier ?? `DEV-${Date.now()}`,
      title: params.title,
      description: params.description,
    },
  };
  if (params.baseBranch !== undefined) config.baseBranch = params.baseBranch;
  if (params.profiles !== undefined) config.profiles = params.profiles;
  if (params.maxTurns !== undefined) config.maxTurns = params.maxTurns;
  if (params.maxIterations !== undefined) config.maxIterations = params.maxIterations;
  return config;
}

export interface ImplRunConfigInput {
  modelPrices?: RunModelPrices;
  modelFallbacks?: Partial<Record<StageName, string>>;
  modelSettings?: ModelSettings;
  accountFallbacks?: AccountFallbacks;
  issue: { id: string; identifier: string; title: string; description?: string | null; profiles?: string[]; assigneeName?: string };
  mapping: RepoMapping;
  baseBranch: string;
  runnerCallbackUrl?: string;
  groupingParent?: boolean;
  retryPolicy: RetryPolicy;
  /** Already-resolved snapshot, validated and copied as-is; the builder never resolves settings. */
  agentConfig?: ResolvedAgentSnapshotV1;
  repoPromptFiles?: "ignore";
}

/**
 * Builds the RunConfigV1 envelope for a Fly Machines or local Docker implementation
 * dispatch (mirroring buildEnvelopeDispatchInputs in github.ts for the GHA path) so
 * the envelope's shape is unit-testable without mocking the Fly API / Docker CLI
 * calls that surround it at the call site. Shared by both backends since the shape
 * is otherwise identical between them.
 */
export function buildImplRunConfig(input: ImplRunConfigInput): RunConfigV1 {
  const { issue, mapping, baseBranch, runnerCallbackUrl, groupingParent, retryPolicy, agentConfig } = input;
  return buildRunConfig({
    modelPrices: input.modelPrices,
    modelFallbacks: input.modelFallbacks,
    modelSettings: input.modelSettings,
    accountFallbacks: input.accountFallbacks,
    runnerPhase: "implementation",
    issue,
    mapping,
    baseBranch: baseBranch !== mapping.defaultBranch ? baseBranch : undefined,
    runnerCallbackUrl,
    groupingParent,
    retryPolicy,
    agentConfig,
    repoPromptFiles: input.repoPromptFiles,
  });
}

export interface RunConfigBuildInput {
  modelPrices?: RunModelPrices;
  modelFallbacks?: Partial<Record<StageName, string>>;
  /** Passed through unchecked by the builders; `pickKnownKeys` validates it on encode/decode. */
  modelSettings?: ModelSettings;
  accountFallbacks?: AccountFallbacks;
  runnerPhase: "implementation" | "gap-analysis" | "planning" | "kg-refresh";
  issue: { id: string; identifier: string; title: string; description?: string | null; profiles?: string[]; assigneeName?: string };
  mapping: RepoMapping;
  baseBranch?: string;
  runnerCallbackUrl?: string;
  reviewOnly?: RunConfigV1["reviewOnly"];
  prNumber?: string;
  /** Operator instruction forwarded from an /ai-implement PR comment. */
  commentInstruction?: string;
  planningContext?: { parent?: string; siblings?: string; dependencies?: string; pastLessons?: string };
  groupingParent?: boolean;
  /** Required (nullable), as in EnvelopeDispatchOpts: every caller states its intent. */
  retryPolicy: RetryPolicy | null;
  reviewFix?: ReviewFixMetadataV1;
  /** Already-resolved snapshot, validated and copied as-is; the builder never resolves settings. */
  agentConfig?: ResolvedAgentSnapshotV1;
  repoPromptFiles?: "ignore";
  /** Private run credentials (AII-983). Only the GitHub Actions envelope sets this, with private
   *  transport; encode the result with `encodeTrustedRunConfig`, since `encodeRunConfig` drops it. */
  credentials?: RunCredentialsV1;
}

/**
 * Builds the RunConfigV1 envelope from a run phase, an issue, a mapping and the per-run
 * values. Key order is part of the contract: encodeRunConfig is JSON.stringify, so the
 * encoded bytes follow it. `baseBranch` is included when truthy; the caller decides
 * whether to omit the default branch.
 */
export function buildRunConfig(input: RunConfigBuildInput): RunConfigV1 {
  const { issue, mapping } = input;
  const modelPrices = copyModelPrices(input.modelPrices);
  const modelFallbacks = copyModelFallbacks(input.modelFallbacks);
  const accountFallbacks = copyAccountFallbacks(input.accountFallbacks);
  return {
    ...(modelPrices ? { modelPrices } : {}),
    ...(modelFallbacks ? { modelFallbacks } : {}),
    ...(input.modelSettings !== undefined ? { modelSettings: input.modelSettings } : {}),
    ...(accountFallbacks ? { accountFallbacks } : {}),
    v: 1,
    issue: {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      description: issue.description || issue.title,
    },
    runnerPhase: input.runnerPhase,
    callDetails: true,
    ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
    ...(mapping.branchPrefix ? { branchPrefix: mapping.branchPrefix } : {}),
    ...(mapping.skillsRepo ? { skillsRepo: mapping.skillsRepo } : {}),
    ...(input.runnerCallbackUrl ? { runnerCallbackUrl: input.runnerCallbackUrl } : {}),
    ...(mapping.maxTurns != null ? { maxTurns: mapping.maxTurns } : {}),
    ...(mapping.maxIterations != null ? { maxIterations: mapping.maxIterations } : {}),
    ...(input.reviewOnly ? { reviewOnly: input.reviewOnly } : {}),
    ...(input.prNumber ? { prNumber: input.prNumber } : {}),
    ...(input.commentInstruction ? { commentInstruction: input.commentInstruction } : {}),
    ...(mapping.sensitiveAddPatterns != null || mapping.sensitiveAllowPatterns != null
      ? { sensitiveFiles: { add: mapping.sensitiveAddPatterns ?? undefined, allow: mapping.sensitiveAllowPatterns ?? undefined } }
      : {}),
    ...(mapping.dependencyTokenScope != null && input.runnerPhase !== "planning" ? { dependencyTokenScope: mapping.dependencyTokenScope } : {}),
    ...(mapping.referenceRepos != null && input.runnerPhase !== "kg-refresh" ? { referenceRepos: mapping.referenceRepos } : {}),
    ...(mapping.reviewers != null ? { reviewers: mapping.reviewers } : {}),
    ...(mapping.reviewProcess != null ? { reviewProcess: mapping.reviewProcess } : {}),
    ...(mapping.trustedReviewAuthors != null ? { trustedReviewAuthors: mapping.trustedReviewAuthors } : {}),
    ...(issue.profiles && issue.profiles.length > 0 ? { profiles: issue.profiles } : {}),
    ...(issue.assigneeName ? { assigneeName: issue.assigneeName } : {}),
    ...(input.planningContext ? { planningContext: input.planningContext } : {}),
    ...(input.groupingParent ? { groupingParent: true } : {}),
    ...(input.credentials !== undefined ? { credentials: input.credentials } : {}),
    ...(input.runnerPhase !== "planning" && input.runnerPhase !== "kg-refresh"
      ? { retryPolicy: input.retryPolicy ?? DEFAULT_RETRY_POLICY }
      : {}),
    ...(input.reviewFix ? { reviewFix: input.reviewFix } : {}),
    ...(input.agentConfig !== undefined ? { agentConfig: validateResolvedAgentSnapshot(input.agentConfig) } : {}),
    ...(input.repoPromptFiles === "ignore" ? { repoPromptFiles: "ignore" as const } : {}),
  };
}

export interface KgRefreshRunConfigInput {
  baseline?: KgSnapshotBaseline;
  kgBaseMode?: true;
  kgNamespace?: string;
  kgCodeRepo?: string;
  kgGraphName?: string;
  kgGraphLabel?: string;
  kgSourcesYml?: string;
  kgStardogDb?: string;

  kgSourceRepo: string;
  /** The run title the workflow reconciles by: `KG-REFRESH · <triggerId>`. */
  issueIdentifier: string;
  runnerCallbackUrl?: string;
  dependencyTokenScope?: "installation";
  dryRun?: boolean;
  kgSourceRef?: string;
}

/**
 * Builds the RunConfigV1 envelope for a kg-refresh dispatch. Holds the run identity
 * (issue id and title) in one place; senders read it from `envelope.issue`. Pure: the
 * caller supplies every value. Optional keys are absent, never `undefined`, because the
 * envelope is journaled and encoded.
 */
export function buildKgRefreshRunConfig(input: KgRefreshRunConfigInput): RunConfigV1 {
  const { kgSourceRepo, issueIdentifier, runnerCallbackUrl, dependencyTokenScope,
    dryRun, kgSourceRef } = input;
  return {
    v: 1,
    issue: { id: "kg-refresh", identifier: issueIdentifier, title: "KG ingest", description: "" },
    runnerPhase: "kg-refresh",
    kgSourceRepo,
    ...(input.baseline !== undefined ? { baseline: input.baseline } : {}),
    ...(input.kgBaseMode !== undefined ? { kgBaseMode: input.kgBaseMode } : {}),
    ...(input.kgNamespace !== undefined ? { kgNamespace: input.kgNamespace } : {}),
    ...(input.kgCodeRepo !== undefined ? { kgCodeRepo: input.kgCodeRepo } : {}),
    ...(input.kgGraphName !== undefined ? { kgGraphName: input.kgGraphName } : {}),
    ...(input.kgGraphLabel !== undefined ? { kgGraphLabel: input.kgGraphLabel } : {}),
    ...(input.kgSourcesYml !== undefined ? { kgSourcesYml: input.kgSourcesYml } : {}),
    ...(input.kgStardogDb !== undefined ? { kgStardogDb: input.kgStardogDb } : {}),
    ...(runnerCallbackUrl ? { runnerCallbackUrl } : {}),
    ...(dependencyTokenScope != null ? { dependencyTokenScope } : {}),
    ...(dryRun ? { kgDryRun: true as const } : {}),
    ...(kgSourceRef ? { kgSourceRef } : {}),
  };
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((s) => typeof s === "string" && s.length > 0);
}

function isReviewerSelectionArray(value: unknown): value is ReviewerSelection[] {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const entry of value) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
    const { id, gates, maxTurns } = entry as { id?: unknown; gates?: unknown; maxTurns?: unknown };
    if (typeof id !== "string" || id.length === 0) return false;
    if (typeof gates !== "boolean") return false;
    if (maxTurns !== undefined && !validReviewerMaxTurns(maxTurns)) return false;
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

function validReviewerMaxTurns(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 200;
}

function unappliedModelSettings(results: ModelSettingResults): UnappliedModelSetting[] {
  const out: UnappliedModelSetting[] = [];
  for (const [model, keys] of Object.entries(results)) {
    for (const [key, result] of Object.entries(keys)) {
      if (result.status === "unsupported") {
        out.push({ model, key, status: "unsupported", reason: result.reason ?? "unknown_setting" });
      }
    }
  }
  return out;
}

function pickKnownKeys(cfg: RunConfigV1): RunConfigV1 {
  return pickKnownKeysWithModelSettingsResults(cfg).config;
}

function pickKnownKeysWithModelSettingsResults(
  cfg: RunConfigV1,
  reportUnsupportedModelSettings = true,
): { config: RunConfigV1; modelSettingsUnapplied: UnappliedModelSetting[] } {
  const { v, issue, prNumber, baseBranch, runnerPhase, branchPrefix, skillsRepo,
    runnerCallbackUrl, maxTurns, maxIterations, commentInstruction, sensitiveFiles,
    profiles, assigneeName, planningContext, groupingParent, dependencyTokenScope, repoPromptFiles, kgSourceRepo,
    kgDryRun, kgSourceRef, referenceRepos, baseline, kgServedTriples, kgBaseMode, kgNamespace, kgCodeRepo, kgGraphName, kgGraphLabel, kgSourcesYml, kgStardogDb,
    reviewers, reviewProcess, trustedReviewAuthors, retryPolicy, reviewFix, agentConfig } = cfg;
  const out: RunConfigV1 = { v, issue };
  const prices = copyModelPrices(cfg.modelPrices);
  if (prices) out.modelPrices = prices;
  const fallbacks = copyModelFallbacks(cfg.modelFallbacks);
  if (fallbacks) out.modelFallbacks = fallbacks;
  let modelSettingsUnapplied: UnappliedModelSetting[] = [];
  if (cfg.modelSettings !== undefined) {
    // Only structural faults fail closed; a key this runner cannot apply is dropped with a warning.
    const checked = checkModelSettings(cfg.modelSettings, "use");
    if (!checked.ok) throw new Error(`invalid run_config.modelSettings: ${checked.error}`);
    modelSettingsUnapplied = unappliedModelSettings(checked.results);
    const unsupported = unsupportedModelSettingPairs(checked.results);
    if (unsupported.length > 0 && reportUnsupportedModelSettings) {
      // Names only: a setting value never reaches a log line. A trusted decode that only reads
      // credentials passes reportUnsupportedModelSettings=false, so a run logs this once.
      console.warn(`[run-config] Ignoring unsupported model settings keys: ${unsupported.join(", ")}`);
    }
    out.modelSettings = checked.value;
  }
  const accounts = copyAccountFallbacks(cfg.accountFallbacks);
  if (accounts) out.accountFallbacks = accounts;
  if (prNumber !== undefined) out.prNumber = prNumber;
  if (cfg.reviewOnly !== undefined) {
    if (!isRec(cfg.reviewOnly) || !isReviewerSelectionArray(cfg.reviewOnly.reviewers) || cfg.reviewOnly.reviewers.length === 0
      || (cfg.reviewOnly.expectedHeadSha !== undefined && (typeof cfg.reviewOnly.expectedHeadSha !== "string" || !/^[a-f0-9]{40,64}$/i.test(cfg.reviewOnly.expectedHeadSha)))
      || (cfg.reviewOnly.gapAnalysisNotRunReason !== undefined && cfg.reviewOnly.gapAnalysisNotRunReason !== "blank-parent-issue")
      || !prNumber || runnerPhase !== "gap-analysis" || reviewFix !== undefined) {
      throw new Error("invalid run_config.reviewOnly");
    }
    out.reviewOnly = { reviewers: cfg.reviewOnly.reviewers,
      ...(cfg.reviewOnly.expectedHeadSha !== undefined ? { expectedHeadSha: cfg.reviewOnly.expectedHeadSha } : {}),
      ...(cfg.reviewOnly.gapAnalysisNotRunReason !== undefined ? { gapAnalysisNotRunReason: cfg.reviewOnly.gapAnalysisNotRunReason } : {}) };
  }
  if (baseBranch !== undefined) out.baseBranch = baseBranch;
  if (runnerPhase !== undefined) out.runnerPhase = runnerPhase;
  if (branchPrefix !== undefined) out.branchPrefix = branchPrefix;
  if (skillsRepo !== undefined) out.skillsRepo = skillsRepo;
  if (runnerCallbackUrl !== undefined) out.runnerCallbackUrl = runnerCallbackUrl;
  if (maxTurns !== undefined) out.maxTurns = maxTurns;
  if (maxIterations !== undefined) out.maxIterations = maxIterations;
  if (commentInstruction !== undefined) out.commentInstruction = commentInstruction;
  if (sensitiveFiles !== undefined) out.sensitiveFiles = sensitiveFiles;
  if (profiles !== undefined) out.profiles = profiles;
  if (assigneeName !== undefined) out.assigneeName = assigneeName;
  if (planningContext !== undefined) out.planningContext = planningContext;
  if (groupingParent !== undefined) out.groupingParent = groupingParent;
  if (dependencyTokenScope !== undefined) out.dependencyTokenScope = dependencyTokenScope;
  // Drop-on-invalid: only the exact string is meaningful, and an unexpected value must not fail
  // a run (an old orchestrator and a new runner can meet during a deploy).
  if (repoPromptFiles === "ignore") out.repoPromptFiles = "ignore";
  if (kgSourceRepo !== undefined) out.kgSourceRepo = kgSourceRepo;
  if (baseline !== undefined) out.baseline = baseline;
  if (kgServedTriples !== undefined) out.kgServedTriples = kgServedTriples;
  if (kgBaseMode !== undefined) out.kgBaseMode = kgBaseMode;
  // A capability sign, not a setting: only the literal true is kept, never a truthy look-alike.
  if (cfg.callDetails === true) out.callDetails = true;
  if (kgNamespace !== undefined) out.kgNamespace = kgNamespace;
  if (kgCodeRepo !== undefined) out.kgCodeRepo = kgCodeRepo;
  if (kgGraphName !== undefined) out.kgGraphName = kgGraphName;
  if (kgGraphLabel !== undefined) out.kgGraphLabel = kgGraphLabel;
  if (kgSourcesYml !== undefined) out.kgSourcesYml = kgSourcesYml;
  if (kgStardogDb !== undefined) out.kgStardogDb = kgStardogDb;
  if (kgDryRun !== undefined) out.kgDryRun = kgDryRun;
  if (kgSourceRef !== undefined) out.kgSourceRef = kgSourceRef;
  if (referenceRepos !== undefined) out.referenceRepos = referenceRepos;
  if (reviewers !== undefined) {
    if (isReviewerSelectionArray(reviewers)) {
      out.reviewers = reviewers;
    } else {
      console.warn("[run-config] Ignoring invalid reviewers field; using default reviewer selection");
    }
  }
  if (reviewProcess !== undefined) {
    if (isReviewProcessId(reviewProcess)) {
      out.reviewProcess = reviewProcess;
    } else {
      console.warn("[run-config] Ignoring invalid reviewProcess field; using ai-implement");
    }
  }
  if (trustedReviewAuthors !== undefined) {
    if (isNonEmptyStringArray(trustedReviewAuthors)) {
      out.trustedReviewAuthors = trustedReviewAuthors;
    } else {
      console.warn("[run-config] Ignoring invalid trustedReviewAuthors field; using the process's own authors");
    }
  }
  if (retryPolicy !== undefined) out.retryPolicy = retryPolicy;
  if (reviewFix !== undefined) out.reviewFix = reviewFix;
  if (agentConfig !== undefined) out.agentConfig = validateResolvedAgentSnapshot(agentConfig);
  return { config: out, modelSettingsUnapplied };
}
