import * as restate from "@restatedev/restate-sdk";
import * as restateClients from "@restatedev/restate-sdk-clients";
import { serde } from "@restatedev/restate-sdk-zod";
import { z } from "zod";
import { STAGE_NAMES, type StageName } from "../agent-config.js";
import { RESTATE_INGRESS_BASE_URL } from "./server.js";

export type ModelAbTestRow = "first" | "second";

const STAGE_BITS: Record<StageName, number> = { implementation: 0, planning: 1, review: 2 };

/** Legacy issues keep their row for every stage; new issues use a fixed bit per stage. */
export function abTestRowFor(
  stored: { mix?: number; legacy?: ModelAbTestRow },
  stage: StageName,
): ModelAbTestRow {
  if (stored.legacy !== undefined) return stored.legacy;
  return ((stored.mix ?? 0) >> STAGE_BITS[stage]) & 1 ? "second" : "first";
}

/** One project owns its next turn and each issue's permanent mix. */
export const modelAbTest = restate.object({
  name: "ModelAbTest",
  handlers: {
    assign: restate.handlers.object.exclusive(
      { input: serde.zod(z.object({ issueId: z.string(), stage: z.enum(STAGE_NAMES).default("implementation") })) },
      async (ctx: restate.ObjectContext, { issueId, stage }: { issueId: string; stage: StageName }): Promise<ModelAbTestRow> => {
        const mixKey = `mix:${issueId}`;
        let mix = (await ctx.get<number>(mixKey)) ?? undefined;
        const legacy = (await ctx.get<ModelAbTestRow>(`issue:${issueId}`)) ?? undefined;
        if (mix === undefined && legacy === undefined) {
          mix = (await ctx.get<number>("turn")) ?? 0;
          ctx.set(mixKey, mix);
          ctx.set("turn", mix + 1);
        }
        return abTestRowFor({ mix, legacy }, stage);
      },
    ),
  },
});

export type ModelAbTestDefinition = typeof modelAbTest;

/** Waits for assignment; ingress failures and the 10 s call timeout propagate to the caller. */
export async function assignModelAbTestRow(
  projectKey: string,
  issueId: string,
  stage: StageName,
  deps: { baseUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<ModelAbTestRow> {
  const ingress = restateClients.connect({
    url: deps.baseUrl ?? RESTATE_INGRESS_BASE_URL,
    ...(deps.fetchImpl ? { fetch: deps.fetchImpl } : {}),
  });
  return ingress.objectClient<ModelAbTestDefinition>({ name: "ModelAbTest" }, projectKey)
    .assign({ issueId, stage }, restateClients.rpc.opts({ timeout: 10_000 }));
}
