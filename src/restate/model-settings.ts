import * as restate from "@restatedev/restate-sdk";
import * as restateClients from "@restatedev/restate-sdk-clients";
import { serde } from "@restatedev/restate-sdk-zod";
import { z } from "zod";
import { checkModelSettings, DEFAULT_MODEL_SETTINGS, type ModelSettings } from "../model-settings.js";
import type { ExecutionBackend } from "../runner-mode.js";
import { RESTATE_INGRESS_BASE_URL } from "./server.js";

export const modelSettingsBackendSchema = z.enum(["fly-machines", "github-actions", "local-docker"]);
const updateSchema = z.object({
  model: z.string().min(1),
  entry: z.record(z.string(), z.unknown()).nullable(),
}).strict();

function checkBackend(key: string): void {
  if (!modelSettingsBackendSchema.safeParse(key).success) {
    throw new restate.TerminalError(`unknown runner backend "${key}"`, { errorCode: 400 });
  }
}

export const modelSettings = restate.object({
  name: "ModelSettings",
  handlers: {
    get: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext): Promise<ModelSettings> => {
      checkBackend(ctx.key);
      return (await ctx.get<ModelSettings>("state")) ?? DEFAULT_MODEL_SETTINGS;
    }),
    set: restate.handlers.object.exclusive(
      { input: serde.zod(z.unknown()), ingressPrivate: true },
      async (ctx: restate.ObjectContext, value: unknown): Promise<ModelSettings> => {
        checkBackend(ctx.key);
        const parsed = updateSchema.safeParse(value);
        if (!parsed.success) throw new restate.TerminalError("Expected { model, entry }.", { errorCode: 400 });
        const next = { ...((await ctx.get<ModelSettings>("state")) ?? DEFAULT_MODEL_SETTINGS) };
        const { model, entry } = parsed.data;
        if (entry === null) delete next[model];
        else Object.defineProperty(next, model, { value: entry, enumerable: true, configurable: true, writable: true });
        const checked = checkModelSettings(next);
        if (!checked.ok) throw new restate.TerminalError(checked.error, { errorCode: 400 });
        ctx.set("state", checked.value);
        return checked.value;
      },
    ),
  },
});

export type ModelSettingsDefinition = typeof modelSettings;
export const ModelSettingsObject: ModelSettingsDefinition = { name: "ModelSettings" } as ModelSettingsDefinition;

/** Ingress failures and the ten-second caller timeout propagate to the caller. */
export async function readModelSettings(
  backend: ExecutionBackend,
  deps: { baseUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<ModelSettings> {
  const ingress = restateClients.connect({
    url: deps.baseUrl ?? RESTATE_INGRESS_BASE_URL,
    ...(deps.fetchImpl ? { fetch: deps.fetchImpl } : {}),
  });
  return ingress.objectClient(ModelSettingsObject, backend)
    .get(restateClients.rpc.opts({ timeout: 10_000 }));
}
