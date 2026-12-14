import * as restate from "@restatedev/restate-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_MODEL_SETTINGS } from "../../model-settings.js";
import { modelSettings, readModelSettings } from "../../restate/model-settings.js";
import { orchestratorTools } from "../../restate/tools.js";
import { VARIANTS, callObject, callService, setObjectState, startVariants, stopAll, type RestateEnvironment } from "./harness.js";

const caller = restate.service({
  name: "ModelSettingsPrivateCaller",
  handlers: {
    set: async (ctx: restate.Context, body: { backend: string; value: unknown }): Promise<unknown> => ctx.genericCall({
      service: "ModelSettings", method: "set", key: body.backend, parameter: body.value,
      inputSerde: restate.serde.json, outputSerde: restate.serde.json,
    }),
  },
});
interface ToolResult { content: Array<{ type: string; text: string }>; isError?: boolean }
const USER = { kind: "human", email: "user@example.com", role: "user" };
const ADMIN = { ...USER, role: "admin" };

describe("ModelSettings", () => {
  let envs: Map<string, RestateEnvironment>;
  beforeAll(async () => { envs = await startVariants([modelSettings, caller, orchestratorTools]); }, 60_000);
  afterAll(async () => { await stopAll(envs); });
  it.each(VARIANTS.map(([label]) => label))("runner isolation and per-model saves (%s)", async label => {
    const baseUrl = envs.get(label)!.baseUrl();
    const get = (backend: string) => callObject(baseUrl, "ModelSettings", backend, "get", undefined);
    const set = (backend: string, value: unknown) => callService(baseUrl, "ModelSettingsPrivateCaller", "set", { backend, value });
    const invoke = (name: string, who: typeof USER, args: unknown) => callService<ToolResult>(baseUrl, "orchestratorTools", name, { caller: who, args });
    for (const backend of ["fly-machines", "github-actions", "local-docker"] as const) {
      expect(await get(backend)).toEqual(DEFAULT_MODEL_SETTINGS);
      let expected = { ...DEFAULT_MODEL_SETTINGS };
      const save = async (model: string, entry: object | null) => {
        if (entry === null) delete expected[model];
        else expected = { ...expected, [model]: entry };
        expect(await set(backend, { model, entry })).toEqual(expected);
        expect(await get(backend)).toEqual(expected);
      };
      await save("first", { contextTokens: 123 });
      for (const other of ["fly-machines", "github-actions", "local-docker"].filter(b => b !== backend)) {
        expect(await get(other)).not.toHaveProperty("first");
      }
      await save("second", { body: { temperature: 0.2 } });
      await save("third", {});
      await save("second", { contextTokens: 456 });
      await save("first", null);
      await save("absent", null);
      for (const value of [{}, [], { model: "", entry: {} }, { model: "bad" }, { model: "bad", entry: [] },
        { model: "bad", entry: { contextTokens: 0 } }, { model: "__proto__", entry: {} },
        { model: "bad", entry: { body: { text: "x".repeat(8192) } } }, { model: "bad", entry: {}, settings: {} }]) {
        await expect(set(backend, value)).rejects.toThrow(/400/);
        expect(await get(backend)).toEqual(expected);
      }
      await save("large", { body: { text: "x".repeat(4500) } });
      await expect(set(backend, { model: "large2", entry: { body: { text: "x".repeat(4000) } } })).rejects.toThrow(/400/);
      expect(await get(backend)).toEqual(expected);
      await save("large", null);
      expect(await readModelSettings(backend, { baseUrl })).toEqual(expected);
      expect(JSON.parse((await invoke("get_model_settings", USER, { backend })).content[0].text)).toEqual(expected);
      const args = { backend, model: "third", entry: { contextTokens: 789 } };
      expect((await invoke("set_model_settings", USER, args)).isError).toBe(true);
      expect(await get(backend)).toEqual(expected);
      const invalid = await invoke("set_model_settings", ADMIN, { ...args, entry: { contextTokens: 0 } });
      expect(invalid.isError).not.toBe(true);
      expect(JSON.parse(invalid.content[0].text)).toMatchObject({ status: 400, body: { error: expect.any(String) } });
      expect(await get(backend)).toEqual(expected);
      for (const bad of [{ model: "third", entry: {} }, { ...args, backend: "unknown" }, { ...args, model: "" },
        { settings: {} }, { ...args, settings: {} }, { ...args, extra: true }]) {
        await expect(invoke("set_model_settings", ADMIN, bad)).rejects.toThrow(/400/);
        expect(await get(backend)).toEqual(expected);
      }
      expected.third = args.entry;
      expect(JSON.parse((await invoke("set_model_settings", ADMIN, args)).content[0].text)).toEqual(expected);
      expect(await get(backend)).toEqual(expected);
    }
    const backends = ["fly-machines", "github-actions", "local-docker"];
    const saved = await Promise.all(backends.map(get));
    for (const args of [{}, { backend: "unknown" }, { backend: "fly-machines", extra: true }]) {
      await expect(invoke("get_model_settings", USER, args)).rejects.toThrow(/400/);
      expect(await Promise.all(backends.map(get))).toEqual(saved);
    }
    await expect(get("unknown")).rejects.toThrow(/400/);
    await expect(set("unknown", { model: "test", entry: {} })).rejects.toThrow(/400/);
  });

  it.each(VARIANTS.map(([label]) => label))("stores an unknown key and returns it from a later get (%s)", async label => {
    const baseUrl = envs.get(label)!.baseUrl();
    const get = (backend: string) => callObject<Record<string, unknown>>(baseUrl, "ModelSettings", backend, "get", undefined);
    const set = (backend: string, value: unknown) => callService(baseUrl, "ModelSettingsPrivateCaller", "set", { backend, value });
    const before = await get("fly-machines");
    const entry = { contextTokens: 123, futureTuning: { enabled: true } };
    expect(await set("fly-machines", { model: "future-model", entry })).toEqual({ ...before, "future-model": entry });
    expect(await get("fly-machines")).toEqual({ ...before, "future-model": entry });
  });

  it.each(VARIANTS.map(([label]) => label))("saves one model while another stored entry holds a bad value for a known key (%s)", async label => {
    const env = envs.get(label)!;
    const baseUrl = env.baseUrl();
    const get = (backend: string) => callObject(baseUrl, "ModelSettings", backend, "get", undefined);
    const set = (backend: string, value: unknown) => callService(baseUrl, "ModelSettingsPrivateCaller", "set", { backend, value });
    // A version that did not know `contextTokens` stored this entry, so its value was never checked.
    const seeded = { "stale/model": { contextTokens: "abc", futureTuning: true } };
    await setObjectState(env.adminAPIBaseUrl(), "ModelSettings", "local-docker", "state", seeded);
    const entry = { contextTokens: 42 };
    expect(await set("local-docker", { model: "fresh/model", entry })).toEqual({ ...seeded, "fresh/model": entry });
    expect(await get("local-docker")).toEqual({ ...seeded, "fresh/model": entry });
  });
});
