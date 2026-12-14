import { MODEL_CREDENTIAL_KEYS, MODEL_SESSION_KEYS } from "../pipeline/process-env.js";
import { describe, expect, it } from "vitest";
import type { CreationSettingResult } from "../creation-settings.js";
import {
  checkModelSettings,
  CODEX_CONFIG_VALUES,
  MODEL_SETTING_KEYS,
  MODEL_SETTINGS_MAX_BYTES,
  unsupportedModelSettingPairs,
} from "../model-settings.js";

const example = { "moonshotai/kimi-k3.1-pro": { body: { provider: { only: ["relace/fp4"], sort: "price", allow_fallbacks: false } }, contextTokens: 1000000 } };
const MODES = ["save", "use"] as const;

describe("MODEL_SETTING_KEYS", () => {
  it("publishes each allowed key with its value type, harness and a description", () => {
    expect(MODEL_SETTING_KEYS.map((key) => [key.name, key.valueType, key.harness])).toEqual([
      ["turnLimits", "object", "claude"],
      ["codexConfig", "object", "codex"],
      ["body", "object", "both"],
      ["contextTokens", "integer", "claude"],
      ["env", "string-map", "claude"],
    ]);
    for (const key of MODEL_SETTING_KEYS) expect(key.description.length).toBeGreaterThan(0);
  });
});

describe("checkModelSettings", () => {
  it.each(MODES)("accepts the provider example, empty map, integer endpoints and 200-character ids (%s)", (mode) => {
    const checked = checkModelSettings(example, mode);
    expect(checked).toEqual({
      ok: true,
      value: example,
      results: { "moonshotai/kimi-k3.1-pro": { body: { status: "applied" }, contextTokens: { status: "applied" } } },
    });
    expect(checkModelSettings({}, mode)).toEqual({ ok: true, value: {}, results: {} });
    expect(checkModelSettings({ model: { contextTokens: 1 } }, mode)).toEqual({
      ok: true, value: { model: { contextTokens: 1 } }, results: { model: { contextTokens: { status: "applied" } } },
    });
    expect(checkModelSettings({ ["x".repeat(200)]: { contextTokens: 10000000 } }, mode)).toEqual({
      ok: true,
      value: { ["x".repeat(200)]: { contextTokens: 10000000 } },
      results: { ["x".repeat(200)]: { contextTokens: { status: "applied" } } },
    });
  });

  it.each(MODES)("applies every known key with a good value (%s)", (mode) => {
    const value = { model: { body: { temperature: 0.2 }, contextTokens: 1000, env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } } };
    expect(checkModelSettings(value, mode)).toEqual({
      ok: true,
      value,
      results: { model: {
        body: { status: "applied" },
        contextTokens: { status: "applied" },
        env: { status: "applied" },
      } },
    });
  });

  it("keeps an unknown key on save and drops it on use", () => {
    const value = { model: { contextTokens: 10, cache: true } };
    expect(checkModelSettings(value, "save")).toEqual({
      ok: true,
      value,
      results: { model: { contextTokens: { status: "applied" }, cache: { status: "unsupported", reason: "unknown_setting" } } },
    });
    expect(checkModelSettings(value, "use")).toEqual({
      ok: true,
      value: { model: { contextTokens: 10 } },
      results: { model: { contextTokens: { status: "applied" }, cache: { status: "unsupported", reason: "unknown_setting" } } },
    });
  });

  // A JSON-parsed `__proto__` key is an own key of the entry; its result must be an own property
  // too, or assigning it to a normal object would set the prototype and hide it from enumeration.
  it.each(MODES)("reports a JSON-parsed __proto__ key as an unsupported own result (%s)", (mode) => {
    const value = JSON.parse('{"model":{"__proto__":true,"contextTokens":10}}');
    const checked = checkModelSettings(value, mode);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(Object.hasOwn(checked.results.model!, "__proto__")).toBe(true);
    expect(checked.results.model!["__proto__"]).toEqual({ status: "unsupported", reason: "unknown_setting" });
    expect(checked.results.model!.contextTokens).toEqual({ status: "applied" });
    expect(unsupportedModelSettingPairs(checked.results)).toEqual(["model:__proto__ (unknown_setting)"]);
    if (mode === "save") {
      expect(Object.hasOwn(checked.value.model!, "__proto__")).toBe(true);
    } else {
      expect(Object.hasOwn(checked.value.model!, "__proto__")).toBe(false);
      expect(checked.value).toEqual({ model: { contextTokens: 10 } });
    }
  });

  it("rejects a bad value for a known key on save and drops it on use", () => {
    for (const contextTokens of [0, 10000001, 1.5, "1", null, NaN, Infinity]) {
      const value = { model: { contextTokens, body: { temperature: 0.2 } } };
      const saved = checkModelSettings(value, "save");
      expect(saved.ok).toBe(false);
      if (!saved.ok) expect(saved.error).toContain("contextTokens");
      expect(checkModelSettings(value, "use")).toEqual({
        ok: true,
        value: { model: { body: { temperature: 0.2 } } },
        results: { model: {
          contextTokens: { status: "unsupported", reason: "invalid_value" },
          body: { status: "applied" },
        } },
      });
    }
    for (const body of [null, [], new Date(), JSON.parse('{"__proto__":{}}')]) {
      expect(checkModelSettings({ model: { body } }, "save").ok).toBe(false);
      expect(checkModelSettings({ model: { body } }, "use")).toEqual({
        ok: true,
        value: { model: {} },
        results: { model: { body: { status: "unsupported", reason: "invalid_value" } } },
      });
    }
  });

  it("rejects a blocked env name on save and drops the whole env key on use", () => {
    const env = { CLAUDE_CODE_EFFORT_LEVEL: "SENTINEL-ENV", CLAUDE_CODE_USE_FUTURE_PROVIDER: "1" };
    const saved = checkModelSettings({ model: { env, contextTokens: 5 } }, "save");
    expect(saved.ok).toBe(false);
    if (!saved.ok) expect(saved.error).not.toContain("SENTINEL-ENV");
    expect(checkModelSettings({ model: { env, contextTokens: 5 } }, "use")).toEqual({
      ok: true,
      value: { model: { contextTokens: 5 } },
      results: { model: {
        env: { status: "unsupported", reason: "invalid_value" },
        contextTokens: { status: "applied" },
      } },
    });
    // A non-string value blocks the whole env key too.
    expect(checkModelSettings({ model: { env: { CLAUDE_CODE_EFFORT_LEVEL: 1 } } }, "save").ok).toBe(false);
    expect(checkModelSettings({ model: { env: { CLAUDE_CODE_EFFORT_LEVEL: 1 } } }, "use")).toEqual({
      ok: true,
      value: { model: {} },
      results: { model: { env: { status: "unsupported", reason: "invalid_value" } } },
    });
  });

  it.each(MODES)("accepts and independently copies Claude Code env (%s)", (mode) => {
    const value = { model: { env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } } };
    const checked = checkModelSettings(value, mode);
    expect(checked).toEqual({ ok: true, value, results: { model: { env: { status: "applied" } } } });
    value.model.env.CLAUDE_CODE_EFFORT_LEVEL = "high";
    if (checked.ok) expect(checked.value.model.env).toEqual({ CLAUDE_CODE_EFFORT_LEVEL: "low" });
  });

  it("rejects disallowed env names on save without echoing the value", () => {
    for (const env of [
      ...[1, null, undefined, false, {}].map((value) => ({ CLAUDE_CODE_EFFORT_LEVEL: value })),
      ...["EFFORT_LEVEL", ...MODEL_CREDENTIAL_KEYS, ...MODEL_SESSION_KEYS,
        "CLAUDE_CODE_USE_FUTURE_PROVIDER", "CLAUDE_CODE_MAX_CONTEXT_TOKENS", "CLAUDE_CODE_DISABLE_CLAUDE_MDS"]
        .map((name) => ({ [name]: "do-not-echo" })),
    ]) {
      const checked = checkModelSettings({ model: { env } }, "save");
      expect(checked.ok).toBe(false);
      if (!checked.ok) expect(checked.error).not.toContain("do-not-echo");
      // Every env name above is blocked, so use mode drops the whole key rather than failing.
      expect(checkModelSettings({ model: { env } }, "use")).toEqual({
        ok: true,
        value: { model: {} },
        results: { model: { env: { status: "unsupported", reason: "invalid_value" } } },
      });
    }
  });

  const structural: unknown[] = [
    null, [], "map", new Date(),
    { "": {} }, { ["x".repeat(201)]: {} }, { " padded": {} }, { "padded ": {} },
    JSON.parse('{"__proto__":{}}'), { model: null }, { model: [] }, { model: new Date() },
  ];

  it.each(MODES)("rejects structural faults without echoing parameter values (%s)", (mode) => {
    for (const value of structural) {
      const result = checkModelSettings(value, mode);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("entry");
        if (value && typeof value === "object" && Object.hasOwn(value, "model")) expect(result.error).toContain('"model"');
      }
    }
  });

  it.each(MODES)("measures serialized UTF-8 bytes including the exact limit and multibyte overflow (%s)", (mode) => {
    const overhead = Buffer.byteLength(JSON.stringify({ model: { body: { x: "" } } }));
    const exact = { model: { body: { x: "x".repeat(MODEL_SETTINGS_MAX_BYTES - overhead) } } };
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(8192);
    expect(checkModelSettings(exact, mode).ok).toBe(true);
    expect(checkModelSettings({ model: { body: { x: exact.model.body.x + "x" } } }, mode).ok).toBe(false);
    expect(checkModelSettings({ model: { body: { x: "é".repeat(4096) } } }, mode).ok).toBe(false);
  });

  it.each(MODES)("measures an oversized unknown key before dropping it (%s)", (mode) => {
    for (const unknownSetting of ["x".repeat(MODEL_SETTINGS_MAX_BYTES), "é".repeat(4096)]) {
      const checked = checkModelSettings({ model: { unknownSetting } }, mode);
      expect(checked.ok).toBe(false);
      if (!checked.ok) expect(checked.error).toContain("8192");
    }
  });

  it.each(MODES)("returns independent nested copies (%s)", (mode) => {
    const value = structuredClone(example);
    const checked = checkModelSettings(value, mode);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.value).toEqual(value);
    value["moonshotai/kimi-k3.1-pro"].body.provider.only.push("other");
    expect(checked.value).toEqual(example);
  });

  it("reports per-key results assignable to CreationSettingResult", () => {
    const checked = checkModelSettings({ model: { contextTokens: 10, cache: true } }, "save");
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const perKey: CreationSettingResult = checked.results.model!.cache!;
    expect(perKey).toEqual({ status: "unsupported", reason: "unknown_setting" });
  });

  it("requires an explicit mode at compile time", () => {
    // @ts-expect-error `mode` is required so every call site must choose save or use.
    const omitted = () => checkModelSettings({});
    expect(omitted).toBeTypeOf("function");
  });
});

describe("codexConfig", () => {
  const applied = { status: "applied" };
  const unsupported = (reason: string) => ({ status: "unsupported", reason });
  for (const mode of MODES) {
    it.each([null, [], "low", 123, {}])(`rejects non-object/empty %j (${mode})`, (codexConfig) => {
      const out = checkModelSettings({ model: { codexConfig } }, mode);
      expect(out).toEqual(mode === "save" ? { ok: false, error: expect.stringContaining("codexConfig") }
        : { ok: true, value: { model: {} }, results: { model: { codexConfig: unsupported("invalid_value") } } });
    });
    it.each([
      [{ model_reasoning_effort: "low", model_reasoning_summary: "concise" }, { model_reasoning_effort: "low", model_reasoning_summary: "concise" }, false],
      [{ future: "anything" }, {}, false],
      [{ model_reasoning_effort: "low", future: "anything" }, { model_reasoning_effort: "low" }, false],
      [{ model_reasoning_effort: "bogus" }, {}, true],
      [{ model_reasoning_effort: 123, model_reasoning_summary: "concise", future: true }, { model_reasoning_summary: "concise" }, true],
      [{ model_reasoning_summary: "bogus" }, {}, true],
    ])(`checks nested names and overall results %j (${mode})`, (codexConfig, clean, invalid) => {
      const out = checkModelSettings({ model: { codexConfig } }, mode);
      if (mode === "save" && invalid) {
        expect(out).toEqual({ ok: false, error: expect.stringContaining("codexConfig") });
        return;
      }
      const results: Record<string, unknown> = {};
      for (const name of Object.keys(codexConfig)) {
        results[`codexConfig.${name}`] = Object.hasOwn(clean, name) ? applied
          : unsupported(name === "future" ? "unknown_setting" : "invalid_value");
      }
      results.codexConfig = Object.keys(clean).length ? applied : unsupported(invalid ? "invalid_value" : "unknown_setting");
      expect(out).toEqual({ ok: true, value: { model: mode === "save" ? { codexConfig } : Object.keys(clean).length ? { codexConfig: clean } : {} }, results: { model: results } });
    });
    for (const [name, values] of Object.entries(CODEX_CONFIG_VALUES)) {
      it.each(values)(`accepts ${name}=%s (${mode})`, (value) => {
        expect(checkModelSettings({ model: { codexConfig: { [name]: value } } }, mode)).toMatchObject({
          ok: true, value: { model: { codexConfig: { [name]: value } } },
          results: { model: { codexConfig: applied, [`codexConfig.${name}`]: applied } },
        });
      });
    }
  }
});

describe("turnLimits", () => {
  const applied = { status: "applied" };
  const invalid = { status: "unsupported", reason: "invalid_value" };
  const unknown = { status: "unsupported", reason: "unknown_setting" };
  const cases: { value: unknown; clean: Record<string, number>; bad: boolean; results: Record<string, unknown> }[] = [
    ...[null, [], "20", 20, new Date(), {}].map((value) => ({ value, clean: {}, bad: true, results: { turnLimits: invalid } })),
    { value: { planning: 1, implementation: 200, review: 5, fix: 200 }, clean: { planning: 1, implementation: 200, review: 5, fix: 200 }, bad: false,
      results: { turnLimits: applied, "turnLimits.planning": applied, "turnLimits.implementation": applied, "turnLimits.review": applied, "turnLimits.fix": applied } },
    { value: { future: 20 }, clean: {}, bad: false, results: { turnLimits: unknown, "turnLimits.future": unknown } },
    { value: { planning: 20, future: 20 }, clean: { planning: 20 }, bad: false,
      results: { turnLimits: applied, "turnLimits.planning": applied, "turnLimits.future": unknown } },
  ];
  for (const name of ["planning", "implementation", "review", "fix"]) {
    for (const value of ["20", 20.5, name === "review" ? 4 : 0, 201, null, NaN, Infinity]) {
      for (const besideValid of [false, true]) {
        const good = name === "fix" ? "planning" : "fix";
        cases.push({ value: { [name]: value, ...(besideValid ? { [good]: 10 } : {}) },
          clean: besideValid ? { [good]: 10 } : {}, bad: true,
          results: { turnLimits: besideValid ? applied : invalid, [`turnLimits.${name}`]: invalid,
            ...(besideValid ? { [`turnLimits.${good}`]: applied } : {}) } });
      }
    }
    for (const value of [name === "review" ? 5 : 1, 200]) {
      cases.push({ value: { [name]: value }, clean: { [name]: value }, bad: false,
        results: { turnLimits: applied, [`turnLimits.${name}`]: applied } });
    }
  }
  for (const mode of MODES) {
    it.each(cases)(`checks $value (${mode})`, ({ value, clean, bad, results }) => {
      const out = checkModelSettings({ model: { turnLimits: value } }, mode);
      if (mode === "save" && bad) {
        expect(out).toEqual({ ok: false, error: expect.stringContaining("turnLimits") });
      } else {
        expect(out).toEqual({ ok: true,
          value: { model: mode === "save" ? { turnLimits: value } : Object.keys(clean).length ? { turnLimits: clean } : {} },
          results: { model: results } });
      }
    });
  }
});

describe("dotted top-level keys", () => {
  // Dotted names are reserved for nested results, so a literal top-level key of that shape is
  // refused on save. On use it is an unknown key, and it must win over the nested result it shares
  // a name with whatever the entry's key order.
  const collisions = [
    {
      nested: { codexConfig: { model_reasoning_effort: "low" } },
      literal: { "codexConfig.model_reasoning_effort": "high" },
      cleaned: { codexConfig: { model_reasoning_effort: "low" } },
      key: "codexConfig.model_reasoning_effort",
      parent: "codexConfig",
    },
    {
      nested: { turnLimits: { planning: 20 } },
      literal: { "turnLimits.planning": 99 },
      cleaned: { turnLimits: { planning: 20 } },
      key: "turnLimits.planning",
      parent: "turnLimits",
    },
  ];

  it.each(collisions)("refuses a top-level $key key on save", ({ literal, key }) => {
    for (const entry of [literal, { ...literal, codexConfig: { model_reasoning_effort: "low" }, turnLimits: { planning: 20 } }]) {
      const out = checkModelSettings({ model: entry }, "save");
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.error).toContain("dot");
    }
    expect(key).toContain(".");
  });

  it.each(collisions)("reports $key unsupported in both key orders on use and keeps the nested value", ({ nested, literal, cleaned, key, parent }) => {
    for (const entry of [{ ...literal, ...nested }, { ...nested, ...literal }]) {
      expect(checkModelSettings({ model: entry }, "use")).toEqual({
        ok: true,
        value: { model: cleaned },
        results: { model: {
          [key]: { status: "unsupported", reason: "unknown_setting" },
          [parent]: { status: "applied" },
        } },
      });
    }
  });
});
