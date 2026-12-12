/** Saved request parameters and Claude Code context sizes, keyed by exact model id. */
export type ModelSettings = Record<string, {
  body?: Record<string, unknown>;
  contextTokens?: number;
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
    if (Object.keys(entry).some(key => key !== "body" && key !== "contextTokens")) return bad(id, "unknown settings key");
    if (Object.hasOwn(entry, "body") && (!isPlainObject(entry.body) || Object.hasOwn(entry.body, "__proto__"))) {
      return bad(id, "body must be a plain object without a __proto__ key");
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
