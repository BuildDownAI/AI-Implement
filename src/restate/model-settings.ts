import * as restate from "@restatedev/restate-sdk";
import * as restateClients from "@restatedev/restate-sdk-clients";
import { serde } from "@restatedev/restate-sdk-zod";
import { z } from "zod";
import { checkModelSettings, DEFAULT_MODEL_SETTINGS, type ModelSettings } from "../model-settings.js";
import { RESTATE_INGRESS_BASE_URL } from "./server.js";

export const modelSettings = restate.object({
  name: "ModelSettings",
  handlers: {
    get: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext): Promise<ModelSettings> =>
      (await ctx.get<ModelSettings>("state")) ?? DEFAULT_MODEL_SETTINGS),
    set: restate.handlers.object.exclusive(
      { input: serde.zod(z.unknown()), ingressPrivate: true },
      async (ctx: restate.ObjectContext, value: unknown): Promise<ModelSettings> => {
        const checked = checkModelSettings(value);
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
  deps: { baseUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<ModelSettings> {
  const ingress = restateClients.connect({
    url: deps.baseUrl ?? RESTATE_INGRESS_BASE_URL,
    ...(deps.fetchImpl ? { fetch: deps.fetchImpl } : {}),
  });
  return ingress.objectClient(ModelSettingsObject, "orchestrator")
    .get(restateClients.rpc.opts({ timeout: 10_000 }));
}
