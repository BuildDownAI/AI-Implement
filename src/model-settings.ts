import { MODEL_CREDENTIAL_KEYS, MODEL_SESSION_KEYS } from "./pipeline/process-env.js";

/** Saved request parameters and Claude Code environment and context sizes, keyed by exact model id. */
export type ModelSettings = Record<string, {
  body?: Record<string, unknown>;
  contextTokens?: number;
  env?: Record<string, string>;
  codexConfig?: CodexConfig;
  turnLimits?: TurnLimits;
}>;

/**
 * The map as stored by the orchestrator. Unlike `ModelSettings`, an entry may carry keys this
 * version does not know: a save keeps them so a later version can apply them.
 */
export type StoredModelSettings = Record<string, Record<string, unknown>>;

/** Who consumes a model setting key: one harness or both. */
export type ModelSettingHarness = "claude" | "codex" | "both";

export type ModelSettingValueType = "object" | "integer" | "string-map";

/** One allowed key of a model settings entry. */
export interface ModelSettingKeyDefinition {
  readonly name: "body" | "contextTokens" | "env" | "codexConfig" | "turnLimits";
  readonly description: string;
  readonly valueType: ModelSettingValueType;
  readonly harness: ModelSettingHarness;
}

/**
 * Every key an entry may carry. The check and the admin tools read this constant; a new tuning
 * value is a new key here, not a new tool.
 */
export const MODEL_SETTING_KEYS: readonly ModelSettingKeyDefinition[] = [
  {
    name: "turnLimits",
    description: "Claude Code turn limits for planning, implementation, review and fix.",
    valueType: "object",
    harness: "claude",
  },
  {
    name: "codexConfig",
    description: "Allowlisted Codex reasoning effort and summary configuration, applied per call.",
    valueType: "object",
    harness: "codex",
  },
  {
    name: "body",
    description: "Request-body parameters added to a model request when the request does not already set them.",
    valueType: "object",
    harness: "both",
  },
  {
    name: "contextTokens",
    description: "Claude Code context size, exported as CLAUDE_CODE_MAX_CONTEXT_TOKENS.",
    valueType: "integer",
    harness: "claude",
  },
  {
    name: "env",
    description: "CLAUDE_CODE_* variables applied to the Claude Code process before it starts.",
    valueType: "string-map",
    harness: "claude",
  },
];

/** The only model-owned configuration allowed onto trusted Codex argv. */
export const CODEX_CONFIG_VALUES = {
  model_reasoning_effort: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  model_reasoning_summary: ["auto", "concise", "detailed", "none"],
} as const;
export type CodexConfig = Partial<{ [K in keyof typeof CODEX_CONFIG_VALUES]: (typeof CODEX_CONFIG_VALUES)[K][number] }>;

export function filterCodexConfig(value: unknown): CodexConfig {
  const clean: CodexConfig = {};
  if (!isPlainObject(value)) return clean;
  for (const [name, allowed] of Object.entries(CODEX_CONFIG_VALUES)) {
    if (Object.hasOwn(value, name) && typeof value[name] === "string"
      && (allowed as readonly string[]).includes(value[name])) {
      Object.defineProperty(clean, name, { value: value[name], enumerable: true });
    }
  }
  return clean;
}

function checkCodexConfig(
  value: unknown,
  perKey: Record<string, ModelSettingResult>,
): { clean: CodexConfig; invalid: boolean; result: ModelSettingResult } {
  const clean = filterCodexConfig(value);
  let invalid = !isPlainObject(value) || Object.keys(value).length === 0;
  if (isPlainObject(value)) {
    for (const name of Object.keys(value)) {
      const known = Object.hasOwn(CODEX_CONFIG_VALUES, name);
      const applied = Object.hasOwn(clean, name);
      if (known && !applied) invalid = true;
      setOwnResult(perKey, `codexConfig.${name}`, applied
        ? { status: "applied" }
        : { status: "unsupported", reason: known ? "invalid_value" : "unknown_setting" });
    }
  }
  return {
    clean,
    invalid,
    // The parent result is written after every nested result, so a literal top-level key of the
    // same dotted name is never overwritten by it.
    result: Object.keys(clean).length
      ? { status: "applied" }
      : { status: "unsupported", reason: invalid ? "invalid_value" : "unknown_setting" },
  };
}

/** Review matches retryPolicy.reviewMaxTurns: normalization rejects values below 5. */
export const TURN_LIMIT_RANGES = {
  planning: [1, 200],
  implementation: [1, 200],
  review: [5, 200],
  fix: [1, 200],
} as const;
export type TurnLimits = Partial<Record<keyof typeof TURN_LIMIT_RANGES, number>>;

function checkTurnLimits(
  value: unknown,
  perKey: Record<string, ModelSettingResult>,
): { clean: TurnLimits; invalid: boolean; result: ModelSettingResult } {
  const clean: TurnLimits = {};
  let invalid = !isPlainObject(value) || Object.keys(value).length === 0;
  if (isPlainObject(value)) {
    for (const [name, limit] of Object.entries(value)) {
      const known = Object.hasOwn(TURN_LIMIT_RANGES, name);
      const range = known ? TURN_LIMIT_RANGES[name as keyof TurnLimits] : undefined;
      const applied = range !== undefined && typeof limit === "number"
        && Number.isInteger(limit) && limit >= range[0] && limit <= range[1];
      if (applied) setOwnResult(clean, name, limit);
      else if (known) invalid = true;
      setOwnResult(perKey, `turnLimits.${name}`, applied
        ? { status: "applied" }
        : { status: "unsupported", reason: known ? "invalid_value" : "unknown_setting" });
    }
  }
  return {
    clean,
    invalid,
    // Parent result after the nested results, matching checkCodexConfig.
    result: Object.keys(clean).length
      ? { status: "applied" }
      : { status: "unsupported", reason: invalid ? "invalid_value" : "unknown_setting" },
  };
}

const KNOWN_MODEL_SETTING_KEYS = new Set<string>(MODEL_SETTING_KEYS.map((key) => key.name));

export type ModelSettingResultStatus = "applied" | "unsupported";

/** The same words as `CreationSettingReason`; this module stays free of the database it imports. */
export type ModelSettingResultReason = "unknown_setting" | "invalid_value";

export interface ModelSettingResult {
  status: ModelSettingResultStatus;
  reason?: ModelSettingResultReason;
}

/** One result per key, keyed by model id and then by entry key. */
export type ModelSettingResults = Record<string, Record<string, ModelSettingResult>>;

export type CheckedModelSettings<T> =
  | { ok: true; value: T; results: ModelSettingResults }
  | { ok: false; error: string };

export const MODEL_SETTINGS_MAX_BYTES = 8192;
export const DEFAULT_MODEL_SETTINGS: ModelSettings = {
  "deepseek/deepseek-v4.1-flash-1017": { contextTokens: 1000000 },
  "moonshotai/kimi-k3.1-pro": { contextTokens: 1000000 },
  "z-ai/glm-5.4": { contextTokens: 1000000 },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function isValidModelId(id: string): boolean {
  return id.length > 0 && id.length <= 200 && id.trim() === id && id !== "__proto__";
}

/**
 * Defines an own enumerable property. A JSON-parsed entry can carry `__proto__` as a key, and a
 * plain assignment would invoke the prototype setter instead, losing its result from enumeration.
 */
function setOwnResult(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

/** The reason a known key's value is unusable, or null when it is good. */
function invalidKnownSettingReason(key: string, value: unknown): string | null {
  switch (key) {
    case "body":
      return isPlainObject(value) && !Object.hasOwn(value, "__proto__")
        ? null
        : "body must be a plain object without a __proto__ key";
    case "contextTokens":
      return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 10000000
        ? null
        : "contextTokens must be an integer from 1 to 10000000";
    case "env":
      if (!isPlainObject(value)) return "env must be a plain object";
      for (const [name, envValue] of Object.entries(value)) {
        if (typeof envValue !== "string") return "env values must be strings";
        if (!name.startsWith("CLAUDE_CODE_")
          || [...MODEL_CREDENTIAL_KEYS, ...MODEL_SESSION_KEYS].some((credential) => credential === name)
          || name.startsWith("CLAUDE_CODE_USE_")
          || name === "CLAUDE_CODE_MAX_CONTEXT_TOKENS"
          || name === "CLAUDE_CODE_DISABLE_CLAUDE_MDS") {
          return "env contains a disallowed variable name";
        }
      }
      return null;
    default:
      return null;
  }
}

/**
 * Validates a model settings map for one of its two uses.
 *
 * `save` keeps every unknown key in `value` (a later version may apply it) and rejects a bad
 * value for a key this version knows. `use` drops every key it cannot apply and reports it, so a
 * run or a launch continues. A structural fault and an over-size map fail closed in both modes.
 */
export function checkModelSettings(value: unknown, mode: "save"): CheckedModelSettings<StoredModelSettings>;
export function checkModelSettings(value: unknown, mode: "use"): CheckedModelSettings<ModelSettings>;
export function checkModelSettings(
  value: unknown,
  mode: "save" | "use",
): CheckedModelSettings<StoredModelSettings | ModelSettings>;
export function checkModelSettings(
  value: unknown,
  mode: "save" | "use",
): CheckedModelSettings<StoredModelSettings | ModelSettings> {
  const bad = (entry: string, reason: string): { ok: false; error: string } =>
    ({ ok: false, error: `Invalid model settings entry ${JSON.stringify(entry)}: ${reason}.` });
  if (!isPlainObject(value)) return bad("(map)", "expected a plain object");
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    return bad("(map)", "expected JSON-serializable settings");
  }
  // Measured on the input map, before a use-mode drop can shrink it.
  if (Buffer.byteLength(json, "utf8") > MODEL_SETTINGS_MAX_BYTES) {
    return bad("(map)", "serialized size exceeds 8192 bytes");
  }

  const results: ModelSettingResults = {};
  if (mode === "save") {
    for (const [id, entry] of Object.entries(value)) {
      if (!isValidModelId(id)) return bad(id, "invalid model id");
      if (!isPlainObject(entry)) return bad(id, "expected a plain object");
      const keys = Object.keys(entry);
      // Dotted names are reserved for the nested results below (codexConfig.<name>,
      // turnLimits.<name>); a literal top-level key of that shape would collide with one.
      for (const key of keys) {
        if (key.includes(".")) {
          return bad(id, `key ${JSON.stringify(key)} contains a dot; dotted names are reserved for nested results`);
        }
      }
      const perKey: Record<string, ModelSettingResult> = {};
      const nestedResults: Record<string, ModelSettingResult> = {};
      for (const key of keys) {
        if (key === "turnLimits") {
          const { invalid, result } = checkTurnLimits(entry[key], perKey);
          if (invalid) return bad(id, "turnLimits must be a nonempty plain object with valid known values");
          setOwnResult(nestedResults, key, result);
          continue;
        }
        if (key === "codexConfig") {
          const { invalid, result } = checkCodexConfig(entry[key], perKey);
          if (invalid) return bad(id, "codexConfig must be a nonempty plain object with valid known values");
          setOwnResult(nestedResults, key, result);
        }
      }
      // Every top-level result comes after the nested results, so a literal key that shares a
      // nested result's name is reported as its own (unsupported) key.
      for (const key of keys) {
        if (key === "turnLimits" || key === "codexConfig") {
          setOwnResult(perKey, key, nestedResults[key]!);
          continue;
        }
        if (!KNOWN_MODEL_SETTING_KEYS.has(key)) {
          setOwnResult(perKey, key, { status: "unsupported", reason: "unknown_setting" });
          continue;
        }
        const reason = invalidKnownSettingReason(key, entry[key]);
        if (reason) return bad(id, reason);
        setOwnResult(perKey, key, { status: "applied" });
      }
      setOwnResult(results, id, perKey);
    }
    return { ok: true, value: JSON.parse(json) as StoredModelSettings, results };
  }

  const cleaned: ModelSettings = {};
  for (const [id, entry] of Object.entries(value)) {
    if (!isValidModelId(id)) return bad(id, "invalid model id");
    if (!isPlainObject(entry)) return bad(id, "expected a plain object");
    const keys = Object.keys(entry);
    const perKey: Record<string, ModelSettingResult> = {};
    const cleanedEntry: ModelSettings[string] = {};
    const nestedResults: Record<string, ModelSettingResult> = {};
    for (const key of keys) {
      if (key === "turnLimits") {
        const { clean, result } = checkTurnLimits(entry[key], perKey);
        if (Object.keys(clean).length) cleanedEntry.turnLimits = clean;
        setOwnResult(nestedResults, key, result);
        continue;
      }
      if (key === "codexConfig") {
        const { clean, result } = checkCodexConfig(entry[key], perKey);
        if (Object.keys(clean).length) cleanedEntry.codexConfig = clean;
        setOwnResult(nestedResults, key, result);
      }
    }
    // Same ordering rule as save mode. A literal top-level `codexConfig.<name>` (or
    // `turnLimits.<name>`) is unknown here and replaces the nested result of the same name; the
    // valid nested values still apply.
    for (const key of keys) {
      if (key === "turnLimits" || key === "codexConfig") {
        setOwnResult(perKey, key, nestedResults[key]!);
        continue;
      }
      if (!KNOWN_MODEL_SETTING_KEYS.has(key)) {
        setOwnResult(perKey, key, { status: "unsupported", reason: "unknown_setting" });
        continue;
      }
      if (invalidKnownSettingReason(key, entry[key])) {
        // A blocked env name removes the whole env key, not just the name.
        setOwnResult(perKey, key, { status: "unsupported", reason: "invalid_value" });
        continue;
      }
      if (key === "body") cleanedEntry.body = entry.body as Record<string, unknown>;
      else if (key === "contextTokens") cleanedEntry.contextTokens = entry.contextTokens as number;
      else if (key === "env") cleanedEntry.env = entry.env as Record<string, string>;
      setOwnResult(perKey, key, { status: "applied" });
    }
    setOwnResult(cleaned, id, cleanedEntry);
    setOwnResult(results, id, perKey);
  }
  return { ok: true, value: JSON.parse(JSON.stringify(cleaned)) as ModelSettings, results };
}

/** One `model:key (reason)` pair per unsupported key; never a setting value. */
export function unsupportedModelSettingPairs(results: ModelSettingResults): string[] {
  const pairs: string[] = [];
  for (const [model, keys] of Object.entries(results)) {
    for (const [key, result] of Object.entries(keys)) {
      if (result.status === "unsupported") pairs.push(`${model}:${key} (${result.reason ?? "unsupported"})`);
    }
  }
  return pairs;
}
