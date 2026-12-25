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
 * stage's position among the stages currently under test. With the stage's number 2 it is
 * the bit at that position, so one active stage alternates every issue and two use two bits
 * for all four mixes. With a number 3 to 10 the stage is `second` once in every block of
 * that many turns, when `(mix + position - Math.floor(mix / every)) % every === every - 1`.
 * All stages read the same turn. Without the subtraction, two stages with different numbers
 * can line up: with implementation at 2 and review at 10, each row 2 review is on a row 2
 * build. The subtraction moves the place of row 2 by one in each block, so both cases
 * occur. Each block still has exactly one `second`; the accepted effect is that two issues
 * that follow each other can both get row 2 at the edge of a block.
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
  return (mix + position - Math.floor(mix / every)) % every === every - 1 ? "second" : "first";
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
  shares: Partial<Record<StageName, number>> = {},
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
    for (const activeStage of active) {
      rows[activeStage] = abTestRowFor({ mix }, activeStage, active, shares[activeStage] ?? 2);
    }
  } else if (rows === undefined) {
    rows = {};
    for (const stageName of STAGE_NAMES) rows[stageName] = rowAtBit(mix, PRE_PERSISTENCE_STAGE_BITS[stageName]);
  }

  const assigned = rows![stage];
  if (assigned !== undefined) return { row: assigned, mix, rows, allocate };

  const row = abTestRowFor({ mix }, stage, active, shares[stage] ?? 2);
  rows![stage] = row;
  return { row, mix, rows, allocate };
}

const everySchema = z.number().int().min(2).max(10);

/** A project's A/B test share: the project number and the number each stage uses. */
export interface AbTestShares {
  every: number;
  stages: Record<StageName, number>;
}

/** A per-stage number a save with a `stage` stored; a stage absent from it uses the project number. */
export type StageEvery = Partial<Record<StageName, number>>;

/**
 * Resolve the number each stage uses: its own `stageEvery` entry, then the project number,
 * then 2. `every` stays the project number, not any stage's number.
 */
export function resolveAbTestShares(every: number | undefined, stageEvery: StageEvery | undefined): AbTestShares {
  const projectEvery = every ?? 2;
  return {
    every: projectEvery,
    stages: {
      planning: stageEvery?.planning ?? projectEvery,
      implementation: stageEvery?.implementation ?? projectEvery,
      review: stageEvery?.review ?? projectEvery,
    },
  };
}

/** One project owns its next turn, each issue's permanent mix and stage rows, and its per-stage A/B share. */
export const modelAbTest = restate.object({
  name: "ModelAbTest",
  handlers: {
    // No production caller: kept so a getEvery call that was open during the deploy can finish and does not block the object's deployment.
    getEvery: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext): Promise<number> => {
      return (await ctx.get<number>("every")) ?? 2;
    }),
    getShares: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext): Promise<AbTestShares> => {
      const every = (await ctx.get<number>("every")) ?? undefined;
      const stageEvery = (await ctx.get<StageEvery>("stageEvery")) ?? undefined;
      return resolveAbTestShares(every, stageEvery);
    }),
    setEvery: restate.handlers.object.exclusive(
      { input: serde.zod(z.unknown()), ingressPrivate: true },
      async (ctx: restate.ObjectContext, value: unknown): Promise<AbTestShares> => {
        const input = typeof value === "object" && value !== null ? value as { every?: unknown; stage?: unknown } : {};
        const parsed = everySchema.safeParse(input.every);
        if (!parsed.success) throw new restate.TerminalError("Expected a whole number from 2 to 10.", { errorCode: 400 });
        const stage = input.stage;
        if (stage !== undefined && !STAGE_NAMES.includes(stage as StageName)) {
          throw new restate.TerminalError("Expected a stage of planning, implementation or review.", { errorCode: 400 });
        }
        const every = parsed.data;
        if (stage === undefined) {
          ctx.set("every", every);
          ctx.clear("stageEvery");
          return resolveAbTestShares(every, undefined);
        }
        const projectEvery = (await ctx.get<number>("every")) ?? undefined;
        const stored = (await ctx.get<StageEvery>("stageEvery")) ?? undefined;
        const stageEvery = { ...(stored ?? {}), [stage as StageName]: every };
        ctx.set("stageEvery", stageEvery);
        return resolveAbTestShares(projectEvery, stageEvery);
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
        const every = (await ctx.get<number>("every")) ?? undefined;
        const stageEvery = (await ctx.get<StageEvery>("stageEvery")) ?? undefined;
        const assignment = resolveAbTestAssignment(
          stored,
          nextTurn,
          stage,
          stagesUnderTest?.length ? stagesUnderTest : [stage],
          resolveAbTestShares(every, stageEvery).stages,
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
