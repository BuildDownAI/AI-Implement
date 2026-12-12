import * as restate from "@restatedev/restate-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_MODEL_SETTINGS } from "../../model-settings.js";
import { modelSettings, readModelSettings } from "../../restate/model-settings.js";
import { orchestratorTools } from "../../restate/tools.js";
import { VARIANTS, callObject, callService, startVariants, stopAll, type RestateEnvironment } from "./harness.js";

const caller = restate.service({
  name: "ModelSettingsPrivateCaller",
  handlers: {
    set: async (ctx: restate.Context, body: unknown): Promise<unknown> => ctx.genericCall({
      service: "ModelSettings", method: "set", key: "orchestrator", parameter: body,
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
  it.each(VARIANTS.map(([label]) => label))("defaults, replacement, rejection without mutation, clearing, ingress and tool roles (%s)", async label => {
    const baseUrl = envs.get(label)!.baseUrl();
    const get = () => callObject(baseUrl, "ModelSettings", "orchestrator", "get", undefined);
    const set = (body: unknown) => callService(baseUrl, "ModelSettingsPrivateCaller", "set", body);
    expect(await get()).toEqual(DEFAULT_MODEL_SETTINGS);
    const first = { first: { contextTokens: 123 } };
    expect(await set(first)).toEqual(first);
    expect(await get()).toEqual(first);
    const next = { next: { body: { provider: { only: ["relace/fp4"] } } } };
    await set(next);
    expect(await get()).toEqual(next);
    for (const bad of [{ next: { unknown: 1 } }, { next: { contextTokens: 0 } }, []]) {
      await expect(set(bad)).rejects.toThrow(/400/);
      expect(await get()).toEqual(next);
    }
    expect(await readModelSettings({ baseUrl })).toEqual(next);
    const invoke = (name: string, who: typeof USER, args: unknown) => callService<ToolResult>(baseUrl, "orchestratorTools", name, { caller: who, args });
    expect((await invoke("set_model_settings", USER, { settings: {} })).isError).toBe(true);
    expect(JSON.parse((await invoke("get_model_settings", USER, {})).content[0].text)).toEqual(next);
    const invalid = await invoke("set_model_settings", ADMIN, { settings: { bad: { contextTokens: 0 } } });
    expect(JSON.parse(invalid.content[0].text)).toMatchObject({ status: 400, body: { error: expect.stringContaining('"bad"') } });
    expect(await get()).toEqual(next);
    expect(JSON.parse((await invoke("set_model_settings", ADMIN, { settings: {} })).content[0].text)).toEqual({});
    expect(await get()).toEqual({});
  });
});
