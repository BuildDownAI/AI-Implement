// The answer shapes of the three KG read tools that a code caller reads from `structuredContent`
// (AII-2642). No Restate import: the handlers in src/restate/tools.ts and the contract test both
// import this module, and a code caller reads only the fields named here.
//
// These schemas are a compile-time check and a test assertion, never a parse of a completed
// answer: the handler serves the whole object it already built, so a field that this schema does
// not name is still in the answer (docs/mcp-server.md § "A tool that code calls").
import { z } from "zod";

const StepStatusSchema = z.enum(["running", "passed", "failed", "skipped", "cancelled", "completed"]);

const SidecarHealthSchema = z.object({
  reachable: z.boolean(),
  toolsListed: z.boolean(),
  lastError: z.string().nullable(),
  checkedAt: z.number().nullable(),
});

const ExecutionModeSchema = z.object({
  effective: z.enum(["github-actions", "fly-machines", "local-docker"]),
  source: z.enum(["runner-mode", "kg-setting", "default", "fly-unconfigured"]),
  setting: z.enum(["github-actions", "fly-machines"]),
});

/** `get_kg_status`: the unconfigured error object, or the full rail status. */
export const GetKgStatusAnswerSchema = z.union([
  z.object({ error: z.string() }),
  z.object({
    running: z.boolean(),
    deployHeld: z.boolean(),
    kgDegraded: z.boolean(),
    kgUnavailable: z.boolean(),
    sidecar: SidecarHealthSchema,
    servedStamp: z.string().nullable(),
    lastRefresh: z.unknown().nullable(),
    stage: z.enum([
      "idle",
      "checking",
      "ingest-running",
      "snapshot-landed",
      "awaiting-decision",
      "staging",
      "serving",
      "reverted",
      "failed",
    ]),
    currentRun: z.unknown().nullable(),
    runnerStep: z.object({ id: z.string(), status: StepStatusSchema }).optional(),
    materialize: z.enum(["rdflib", "direct"]),
    executionMode: ExecutionModeSchema,
    flyMachine: z
      .object({
        cpuKind: z.enum(["shared", "performance"]),
        cpus: z.number(),
        memoryMb: z.number(),
        idleTimeoutMs: z.number(),
        source: z.enum(["profile", "default"]),
      })
      .optional(),
    runProfile: z
      .object({
        backend: z.enum(["fly-machines", "github-actions"]),
        config: z.unknown(),
        source: z.enum(["profile", "default"]),
      })
      .optional(),
    restate: z.object({ service: z.literal("KgRefresh"), key: z.string() }).nullable(),
  }),
]);
export type GetKgStatusAnswer = z.infer<typeof GetKgStatusAnswerSchema>;

/** `get_kg_graph_counts`: a refusal code, or the per-graph counts and their total. */
export const GetKgGraphCountsAnswerSchema = z.union([
  z.object({ error: z.string(), detail: z.string().optional() }),
  z.object({
    db: z.string(),
    graphs: z.array(z.object({ graph: z.string(), triples: z.number() })),
    totalTriples: z.number(),
  }),
]);
export type GetKgGraphCountsAnswer = z.infer<typeof GetKgGraphCountsAnswerSchema>;

const PipelineScheduleStateSchema = z.object({
  enabled: z.boolean(),
  time: z.string().optional(),
  zone: z.string().optional(),
  lastFiredOccurrence: z.string().nullable(),
  lastStartedRunId: z.string().nullable(),
  lastResult: z.unknown().nullable(),
});

/** `get_pipeline_schedule`: the schedule, the not-available answer, or a null schedule. */
export const GetPipelineScheduleAnswerSchema = z.object({
  pipeline: z.string(),
  schedule: PipelineScheduleStateSchema.nullable(),
  nextOccurrence: z.string().nullable(),
  available: z.boolean().optional(),
});
export type GetPipelineScheduleAnswer = z.infer<typeof GetPipelineScheduleAnswerSchema>;
