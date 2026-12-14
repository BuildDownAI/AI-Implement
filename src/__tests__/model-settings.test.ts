import { MODEL_CREDENTIAL_KEYS, MODEL_SESSION_KEYS } from "../pipeline/process-env.js";
import { describe, expect, it } from "vitest";
import { checkModelSettings, MODEL_SETTINGS_MAX_BYTES } from "../model-settings.js";

const example = { "moonshotai/kimi-k3.1-pro": { body: { provider: { only: ["relace/fp4"], sort: "price", allow_fallbacks: false } }, contextTokens: 1000000 } };
describe("checkModelSettings", () => {
  it("accepts the provider example, empty map, integer endpoints and 200-character ids", () => {
    for (const value of [example, {}, { model: { contextTokens: 1 } }, { ["x".repeat(200)]: { contextTokens: 10000000 } }]) {
      expect(checkModelSettings(value)).toEqual({ ok: true, value });
    }
  });
  it("accepts and independently copies Claude Code env", () => {
    const value = { model: { env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } } };
    const checked = checkModelSettings(value);
    expect(checked).toEqual({ ok: true, value });
    value.model.env.CLAUDE_CODE_EFFORT_LEVEL = "high";
    if (checked.ok) expect(checked.value.model.env).toEqual({ CLAUDE_CODE_EFFORT_LEVEL: "low" });
  });
  it.each([
    null, [], "env", new Date(), Object.create({ inherited: "value" }),
    ...[1, null, undefined, false, {}].map(value => ({ CLAUDE_CODE_EFFORT_LEVEL: value })),
    ...["EFFORT_LEVEL", ...MODEL_CREDENTIAL_KEYS, ...MODEL_SESSION_KEYS,
      "CLAUDE_CODE_USE_FUTURE_PROVIDER", "CLAUDE_CODE_MAX_CONTEXT_TOKENS", "CLAUDE_CODE_DISABLE_CLAUDE_MDS"]
      .map(name => ({ [name]: "do-not-echo" })),
  ])("rejects disallowed env %#", env => {
    const checked = checkModelSettings({ model: { env } });
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.error).not.toContain("do-not-echo");
  });
  it.each([
    null, [], "map", new Date(),
    { "": {} }, { ["x".repeat(201)]: {} }, { " padded": {} }, { "padded ": {} },
    JSON.parse('{"__proto__":{}}'), { model: null }, { model: [] }, { model: new Date() },
    { model: { other: "do-not-echo" } }, { model: { body: null } }, { model: { body: [] } },
    { model: { body: new Date() } }, JSON.parse('{"model":{"body":{"__proto__":{}}}}'),
    ...[0, 10000001, 1.5, "1", null, NaN, Infinity].map(contextTokens => ({ model: { contextTokens } })),
  ])("rejects invalid input %# without echoing parameter values", value => {
    const result = checkModelSettings(value);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("entry");
      if (value && typeof value === "object" && Object.hasOwn(value, "model")) expect(result.error).toContain('"model"');
      expect(result.error).not.toContain("do-not-echo");
    }
  });
  it("measures serialized UTF-8 bytes including the exact limit and multibyte overflow", () => {
    const overhead = Buffer.byteLength(JSON.stringify({ model: { body: { x: "" } } }));
    const exact = { model: { body: { x: "x".repeat(MODEL_SETTINGS_MAX_BYTES - overhead) } } };
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(8192);
    expect(checkModelSettings(exact).ok).toBe(true);
    expect(checkModelSettings({ model: { body: { x: exact.model.body.x + "x" } } }).ok).toBe(false);
    expect(checkModelSettings({ model: { body: { x: "é".repeat(4096) } } }).ok).toBe(false);
  });
  it("returns independent nested copies", () => {
    const value = structuredClone(example);
    const checked = checkModelSettings(value);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.value).toEqual(value);
    value["moonshotai/kimi-k3.1-pro"].body.provider.only.push("other");
    expect(checked.value).toEqual(example);
  });
});
