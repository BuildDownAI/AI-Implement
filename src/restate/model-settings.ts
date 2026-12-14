import * as restate from "@restatedev/restate-sdk";
import * as restateClients from "@restatedev/restate-sdk-clients";
import { serde } from "@restatedev/restate-sdk-zod";
import { z } from "zod";
import { checkModelSettings, DEFAULT_MODEL_SETTINGS, type StoredModelSettings } from "../model-settings.js";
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
    get: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext): Promise<StoredModelSettings> => {
      checkBackend(ctx.key);
      return (await ctx.get<StoredModelSettings>("state")) ?? DEFAULT_MODEL_SETTINGS;
    }),
    set: restate.handlers.object.exclusive(
      { input: serde.zod(z.unknown()), ingressPrivate: true },
      async (ctx: restate.ObjectContext, value: unknown): Promise<StoredModelSettings> => {
        checkBackend(ctx.key);
        const parsed = updateSchema.safeParse(value);
        if (!parsed.success) throw new restate.TerminalError("Expected { model, entry }.", { errorCode: 400 });
        const { model, entry } = parsed.data;
        // The saved entry is the only one this save can vouch for. Check it strictly, so a bad
        // value for a known key is still refused.
        const checkedEntry = entry === null ? null : checkModelSettings({ [model]: entry }, "save");
        if (checkedEntry && !checkedEntry.ok) throw new restate.TerminalError(checkedEntry.error, { errorCode: 400 });
        const next = { ...((await ctx.get<StoredModelSettings>("state")) ?? DEFAULT_MODEL_SETTINGS) };
        if (entry === null) delete next[model];
        else Object.defineProperty(next, model, {
          value: checkedEntry!.value[model], enumerable: true, configurable: true, writable: true,
        });
        // The rest of the map may hold keys or values written by another version, so this checks
        // shape and size only. It never fails a later save of a different model.
        const checkedMap = checkModelSettings(next, "use");
        if (!checkedMap.ok) throw new restate.TerminalError(checkedMap.error, { errorCode: 400 });
        ctx.set("state", next);
        return next;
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
): Promise<StoredModelSettings> {
  const ingress = restateClients.connect({
    url: deps.baseUrl ?? RESTATE_INGRESS_BASE_URL,
    ...(deps.fetchImpl ? { fetch: deps.fetchImpl } : {}),
  });
  return ingress.objectClient(ModelSettingsObject, backend)
    .get(restateClients.rpc.opts({ timeout: 10_000 }));
}
