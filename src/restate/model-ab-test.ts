import * as restate from "@restatedev/restate-sdk";
import * as restateClients from "@restatedev/restate-sdk-clients";
import { serde } from "@restatedev/restate-sdk-zod";
import { z } from "zod";
import { STAGE_NAMES, type StageName } from "../agent-config.js";
import { RESTATE_INGRESS_BASE_URL } from "./server.js";

export type ModelAbTestRow = "first" | "second";

/** One issue's persisted row per stage. A stage absent from the map has not run for the issue yet. */
export type ModelAbTestRows = Partial<Record<StageName, ModelAbTestRow>>;

/**
 * The assignment stored before rows were persisted: each stage read a fixed bit of the
 * issue's mix. Kept only to freeze an existing mix at its old row during migration.
 */
const PRE_PERSISTENCE_STAGE_BITS: Record<StageName, number> = { implementation: 0, planning: 1, review: 2 };

function rowAtBit(mix: number, bit: number): ModelAbTestRow {
  return ((mix >> bit) & 1) ? "second" : "first";
}

/**
 * Legacy issues keep their row for every stage. A new issue's row reads its mix at the
 * stage's position among the stages currently under test: with `every` 2 it is the bit
 * at that position, so one active stage alternates every issue and two use two bits for
 * all four mixes. With `every` 3 to 10 the stage is `second` once in every `every` issues
 * at `(mix + position) % every === every - 1`, so a single stage is evenly divided.
 */
export function abTestRowFor(
  stored: { mix?: number; legacy?: ModelAbTestRow },
  stage: StageName,
  stagesUnderTest: readonly StageName[] = [stage],
  every = 2,
): ModelAbTestRow {
  if (stored.legacy !== undefined) return stored.legacy;
  const mix = stored.mix ?? 0;
  const position = Math.max(0, stagesUnderTest.indexOf(stage));
  if (every === 2) return rowAtBit(mix, position);
  return (mix + position) % every === every - 1 ? "second" : "first";
}

export interface StoredAbTestAssignment {
  mix?: number;
  rows?: ModelAbTestRows;
  legacy?: ModelAbTestRow;
}

export interface AbTestAssignment {
  row: ModelAbTestRow;
  /** The issue's mix. Set from `nextTurn` when this call allocated it. */
  mix?: number;
  /** The rows to persist. Absent for a legacy issue, which keeps its single row for every stage. */
  rows?: ModelAbTestRows;
  /** True when this call allocated the issue's mix and the caller must advance the turn. */
  allocate: boolean;
}

/**
 * Resolve one call's row, reusing the issue's persisted rows. A stored mix without rows
 * predates per-issue persistence and is frozen at its old fixed-bit rows. A stage toggled
 * on after the issue started gets a row now, and every later call reuses it.
 */
export function resolveAbTestAssignment(
  stored: StoredAbTestAssignment,
  nextTurn: number,
  stage: StageName,
  stagesUnderTest: readonly StageName[] = [stage],
  every = 2,
): AbTestAssignment {
  if (stored.legacy !== undefined) return { row: stored.legacy, allocate: false };

  const active = stagesUnderTest.length > 0 ? stagesUnderTest : [stage];
  let mix = stored.mix;
  let rows = stored.rows;
  let allocate = false;

  if (mix === undefined) {
    mix = nextTurn;
    allocate = true;
    rows = {};
    for (const activeStage of active) rows[activeStage] = abTestRowFor({ mix }, activeStage, active, every);
  } else if (rows === undefined) {
    rows = {};
    for (const stageName of STAGE_NAMES) rows[stageName] = rowAtBit(mix, PRE_PERSISTENCE_STAGE_BITS[stageName]);
  }

  const assigned = rows![stage];
  if (assigned !== undefined) return { row: assigned, mix, rows, allocate };

  const row = abTestRowFor({ mix }, stage, active, every);
  rows![stage] = row;
  return { row, mix, rows, allocate };
}

const everySchema = z.number().int().min(2).max(10);

/** One project owns its next turn, each issue's permanent mix and stage rows, and its A/B share. */
export const modelAbTest = restate.object({
  name: "ModelAbTest",
  handlers: {
    getEvery: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext): Promise<number> => {
      return (await ctx.get<number>("every")) ?? 2;
    }),
    setEvery: restate.handlers.object.exclusive(
      { input: serde.zod(z.unknown()), ingressPrivate: true },
      async (ctx: restate.ObjectContext, value: unknown): Promise<number> => {
        const parsed = everySchema.safeParse(value);
        if (!parsed.success) throw new restate.TerminalError("Expected a whole number from 2 to 10.", { errorCode: 400 });
        ctx.set("every", parsed.data);
        return parsed.data;
      },
    ),
    assign: restate.handlers.object.exclusive(
      { input: serde.zod(z.object({
        issueId: z.string(),
        stage: z.enum(STAGE_NAMES).default("implementation"),
        stagesUnderTest: z.array(z.enum(STAGE_NAMES)).optional(),
      })) },
      async (
        ctx: restate.ObjectContext,
        { issueId, stage, stagesUnderTest }: { issueId: string; stage: StageName; stagesUnderTest?: StageName[] },
      ): Promise<ModelAbTestRow> => {
        const mixKey = `mix:${issueId}`;
        const rowsKey = `rows:${issueId}`;
        const stored: StoredAbTestAssignment = {
          mix: (await ctx.get<number>(mixKey)) ?? undefined,
          rows: (await ctx.get<ModelAbTestRows>(rowsKey)) ?? undefined,
          legacy: (await ctx.get<ModelAbTestRow>(`issue:${issueId}`)) ?? undefined,
        };
        const nextTurn = stored.mix === undefined && stored.legacy === undefined
          ? (await ctx.get<number>("turn")) ?? 0
          : 0;
        const every = (await ctx.get<number>("every")) ?? 2;
        const assignment = resolveAbTestAssignment(
          stored,
          nextTurn,
          stage,
          stagesUnderTest?.length ? stagesUnderTest : [stage],
          every,
        );
        if (assignment.allocate) {
          ctx.set(mixKey, assignment.mix!);
          ctx.set("turn", assignment.mix! + 1);
        }
        if (assignment.rows) ctx.set(rowsKey, assignment.rows);
        return assignment.row;
      },
    ),
  },
});

export type ModelAbTestDefinition = typeof modelAbTest;
export const ModelAbTestObject: ModelAbTestDefinition = { name: "ModelAbTest" } as ModelAbTestDefinition;

/** Waits for assignment; ingress failures and the 10 s call timeout propagate to the caller. */
export async function assignModelAbTestRow(
  projectKey: string,
  issueId: string,
  stage: StageName,
  stagesUnderTest: readonly StageName[] = [stage],
  deps: { baseUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<ModelAbTestRow> {
  const ingress = restateClients.connect({
    url: deps.baseUrl ?? RESTATE_INGRESS_BASE_URL,
    ...(deps.fetchImpl ? { fetch: deps.fetchImpl } : {}),
  });
  return ingress.objectClient<ModelAbTestDefinition>({ name: "ModelAbTest" }, projectKey)
    .assign({ issueId, stage, stagesUnderTest: [...stagesUnderTest] }, restateClients.rpc.opts({ timeout: 10_000 }));
}
