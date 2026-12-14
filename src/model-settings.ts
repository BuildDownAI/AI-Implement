import { MODEL_CREDENTIAL_KEYS, MODEL_SESSION_KEYS } from "./pipeline/process-env.js";

/** Saved request parameters and Claude Code environment and context sizes, keyed by exact model id. */
export type ModelSettings = Record<string, {
  body?: Record<string, unknown>;
  contextTokens?: number;
  env?: Record<string, string>;
}>;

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

export function checkModelSettings(value: unknown): { ok: true; value: ModelSettings } | { ok: false; error: string } {
  const bad = (entry: string, reason: string): { ok: false; error: string } =>
    ({ ok: false, error: `Invalid model settings entry ${JSON.stringify(entry)}: ${reason}.` });
  if (!isPlainObject(value)) return bad("(map)", "expected a plain object");
  for (const [id, entry] of Object.entries(value)) {
    if (!id || id.length > 200 || id.trim() !== id || id === "__proto__") return bad(id, "invalid model id");
    if (!isPlainObject(entry)) return bad(id, "expected a plain object");
    if (Object.keys(entry).some(key => key !== "body" && key !== "contextTokens" && key !== "env")) return bad(id, "unknown settings key");
    if (Object.hasOwn(entry, "body") && (!isPlainObject(entry.body) || Object.hasOwn(entry.body, "__proto__"))) {
      return bad(id, "body must be a plain object without a __proto__ key");
    }
    if (Object.hasOwn(entry, "env")) {
      if (!isPlainObject(entry.env)) return bad(id, "env must be a plain object");
      for (const [name, value] of Object.entries(entry.env)) {
        if (typeof value !== "string") return bad(id, "env values must be strings");
        if (!name.startsWith("CLAUDE_CODE_")
          || [...MODEL_CREDENTIAL_KEYS, ...MODEL_SESSION_KEYS].some(key => key === name)
          || name.startsWith("CLAUDE_CODE_USE_")
          || name === "CLAUDE_CODE_MAX_CONTEXT_TOKENS"
          || name === "CLAUDE_CODE_DISABLE_CLAUDE_MDS") {
          return bad(id, "env contains a disallowed variable name");
        }
      }
    }
    if (Object.hasOwn(entry, "contextTokens") && (!Number.isInteger(entry.contextTokens)
      || (entry.contextTokens as number) < 1 || (entry.contextTokens as number) > 10000000)) {
      return bad(id, "contextTokens must be an integer from 1 to 10000000");
    }
  }
  try {
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json, "utf8") > MODEL_SETTINGS_MAX_BYTES) return bad("(map)", "serialized size exceeds 8192 bytes");
    return { ok: true, value: JSON.parse(json) as ModelSettings };
  } catch {
    return bad("(map)", "expected JSON-serializable settings");
  }
}
