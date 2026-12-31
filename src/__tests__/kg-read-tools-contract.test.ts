// The recorded exchanges of the four KG read tools (AII-2642): each
// docs/contracts/<tool>/<scenario>.json holds one `{ request, status, response }` made through
// the real route, plus each tool's argument schema. The Restate objects, the Stardog client and
// the memory provider are typed stand-ins with pinned ids and times, so every recording is the
// same on each run. The control plane copies these files, so a change must be on purpose:
// regenerate with
// UPDATE_CONTRACT_FIXTURES=1 npx vitest run src/__tests__/kg-read-tools-contract.test.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { MemoryProvider } from "../kg-provider.js";
import type { RefreshOutcome } from "../kg-refresh.js";
import type { KgRefreshHeldView } from "../restate/kg-refresh-workflow.js";
import type { KgRefreshToolDeps } from "../restate/kg-refresh-production.js";
import type { KgGraphSourceToolDeps } from "../restate/tools.js";
import {
  GetKgGraphCountsArgsSchema,
  GetKgStatusArgsSchema,
  GetPipelineScheduleArgsSchema,
  KgToolArgsSchema,
} from "../restate/tools.js";
import {
  GetKgGraphCountsAnswerSchema,
  GetKgStatusAnswerSchema,
  GetPipelineScheduleAnswerSchema,
} from "../kg-read-answers.js";
import { KgSearchAnswer } from "../kg-search-answer.js";
import { KG_BASE_RUN_KEY } from "../kg-refresh-source.js";
import { FLY_MACHINE_PROFILE_DEFAULTS } from "../restate/fly-machine-profile.js";
import { GHA_RUN_PROFILE_DEFAULTS } from "../restate/gha-run-profile.js";
import { testDb } from "./helpers/test-db.js";
import { kgSearchSidecarFixture } from "./helpers/fixtures/kg-search.js";
import { checkExchange, recordExchange, type Exchange, type RecordOptions } from "./contract-recorder.js";

const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;
const KG_REPO = "acme/kg";

/** A `KgRepo.status()` marker: the in-flight run, or a held run with its decision view. */
interface InFlight {
  triggerId: string;
  startedAt: number;
  pending: string[];
  held: KgRefreshHeldView | null;
}

/** The `PipelineSchedule.get()` state: a stored schedule with its computed next occurrence. */
interface ScheduleState {
  enabled: boolean;
  time?: string;
  zone?: string;
  lastFiredOccurrence: string | null;
  lastStartedRunId: string | null;
  lastResult: unknown;
  nextOccurrence?: string;
}

interface World {
  inFlight: InFlight | null;
  schedule: ScheduleState | null;
}

/** The object clients `get_kg_status` and `get_pipeline_schedule` read, keyed by definition name.
 *  `expectKgRepoKey` pins the key the handler addresses, so a base-mode call must read `kg-base`. */
function objectClient(world: World, expectKgRepoKey?: string): RecordOptions["objectClient"] {
  return (definition, key) => {
    const name = (definition as { name?: string }).name;
    switch (name) {
      case "KgRepo":
        if (expectKgRepoKey !== undefined) expect(key).toBe(expectKgRepoKey);
        return { status: async () => world.inFlight };
      // The real objects answer a default view for `kg-refresh` (never null), so the recordings
      // carry the same `flyMachine` / `runProfile` a production orchestrator sends.
      case "FlyMachineProfile": {
        const fallback = FLY_MACHINE_PROFILE_DEFAULTS[key];
        return { get: async () => (fallback ? { config: { ...fallback }, source: "default" } : null) };
      }
      case "GhaRunProfile": {
        const fallback = GHA_RUN_PROFILE_DEFAULTS[key];
        return { get: async () => (fallback ? { config: { ...fallback }, source: "default" } : null) };
      }
      case "PipelineSchedule":
        return { get: async () => world.schedule };
      default:
        throw new Error(`unexpected Restate object ${String(name)}`);
    }
  };
}

function refreshDeps(over: Partial<KgRefreshToolDeps> = {}): KgRefreshToolDeps {
  return {
    kgSourceRepo: KG_REPO,
    isDeployHeld: () => false,
    callbackConfigured: () => true,
    mappingExists: () => true,
    freeBytes: () => Number.MAX_SAFE_INTEGER,
    runPreflight: async () => ({ ok: true, checkedAt: NOW, results: [] }),
    persistPreflightFailure: () => {},
    readStatusRecord: () => null,
    readServedStamp: async () => null,
    ...over,
  };
}

const TWO_GRAPHS = [
  { graph: "urn:graph:a", triples: 3 },
  { graph: "urn:graph:b", triples: 4 },
];

function graphDeps(over: Partial<KgGraphSourceToolDeps> = {}): KgGraphSourceToolDeps {
  return {
    countTriples: async () => 0,
    countTriplesPerGraph: async () => ({ db: "kg-contract-db", graphs: TWO_GRAPHS }),
    saveGraphSource: () => {},
    restartSidecar: async () => {},
    sidecarGraphPresent: () => false,
    stardogQueryCodePresent: () => true,
    testPauseMs: 0,
    ...over,
  };
}

function provider(callKgTool: MemoryProvider["callKgTool"]): MemoryProvider {
  return {
    id: "kg-contract-stub",
    capabilities: { hybridSearch: true, neighbors: true, path: true, provenance: true, stalenessStamp: true },
    listTools: async () => [],
    callKgTool,
  };
}

/** The parsed first text item; `structuredContent` must carry the same object. */
function expectStructuredMatchesText(recorded: Exchange): Record<string, unknown> {
  expect(recorded.response.body.isError).toBeFalsy();
  const text = JSON.parse(recorded.response.body.content[0].text) as Record<string, unknown>;
  expect(recorded.response.body.structuredContent).toEqual(text);
  return text;
}

function expectAnswer(recorded: Exchange, schema: z.ZodType): Record<string, unknown> {
  const value = recorded.response.body.structuredContent;
  expect(value, "the answer carries structuredContent").toBeDefined();
  const parsed = schema.safeParse(value);
  expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
  return value!;
}

function expectRefusal(recorded: Exchange, text: string): void {
  expect(recorded.response.body.isError).toBe(true);
  expect(recorded.response.body.structuredContent).toBeUndefined();
  expect(recorded.response.body.content[0].text).toBe(text);
}

let tools: typeof import("../restate/tools.js");
let kgGraphSource: typeof import("../kg-graph-source.js");
let kgProvider: typeof import("../kg-provider.js");

beforeEach(async () => {
  const loaded = await testDb({
    modules: {
      tools: () => import("../restate/tools.js"),
      kgGraphSource: () => import("../kg-graph-source.js"),
      kgProvider: () => import("../kg-provider.js"),
    },
  });
  tools = loaded.modules.tools;
  kgGraphSource = loaded.modules.kgGraphSource;
  kgProvider = loaded.modules.kgProvider;

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("RUNNER_MODE", "default");
  vi.stubEnv("KG_EMBEDDINGS_DEGRADED", "");
  vi.stubEnv("FLY_SESSIONS_TOKEN", "");
  vi.stubEnv("KG_SOURCE_REPO", "");
  // Password mode: the Stardog values are stored, but no token is written to the database.
  vi.stubEnv("KG_STARDOG_ENDPOINT", "https://stardog.contract.test");
  vi.stubEnv("KG_STARDOG_USER", "contract-user");
  vi.stubEnv("KG_STARDOG_PASSWORD", "contract-password");
  Object.assign(kgProvider.sidecarHealth, { reachable: true, toolsListed: true, lastError: null, checkedAt: NOW });
  kgGraphSource.setStardogValues({ db: "kg-contract-db", namespace: "https://kg.contract.test/" });
});

afterEach(() => {
  tools.setKgRefreshToolDeps(null);
  tools.setKgGraphSourceToolDeps(null);
  kgProvider.setKgMemoryProvider(null);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("recorded get_kg_status exchanges", () => {
  it("serving", async () => {
    const last: RefreshOutcome = {
      ok: true,
      at: NOW,
      detail: "refresh served",
      stampBefore: "stamp-before",
      stampAfter: "stamp-after",
    };
    tools.setKgRefreshToolDeps(refreshDeps({ readStatusRecord: () => last }));
    const recorded = await recordExchange("get_kg_status", { args: {} }, { objectClient: objectClient({ inFlight: null, schedule: null }) });
    const answer = expectStructuredMatchesText(recorded);
    expect(answer.stage).toBe("serving");
    expect(answer.servedStamp).toBe("stamp-after");
    expect(answer.flyMachine).toEqual({ ...FLY_MACHINE_PROFILE_DEFAULTS["kg-refresh"], source: "default" });
    expect(answer.runProfile).toEqual({ backend: "github-actions", config: GHA_RUN_PROFILE_DEFAULTS["kg-refresh"], source: "default" });
    expectAnswer(recorded, GetKgStatusAnswerSchema);
    checkExchange("get_kg_status", "serving", recorded);
  });

  it("held", async () => {
    const held: KgRefreshHeldView = {
      snapshotPr: 42,
      partTable: [{ part: "issues", prev: "100", new: "90" }],
      cause: "shrink",
      failedTeams: [],
      acceptBlocked: false,
      lostTeams: [],
      sources: [],
      decideBy: NOW + HOUR,
    };
    tools.setKgRefreshToolDeps(refreshDeps({ readServedStamp: async () => "stamp-served" }));
    const recorded = await recordExchange(
      "get_kg_status",
      { args: {} },
      { objectClient: objectClient({ inFlight: { triggerId: "trigger-fixed", startedAt: NOW, pending: [], held }, schedule: null }) },
    );
    const answer = expectStructuredMatchesText(recorded);
    expect(answer.stage).toBe("awaiting-decision");
    expect(answer.flyMachine).toEqual({ ...FLY_MACHINE_PROFILE_DEFAULTS["kg-refresh"], source: "default" });
    expect(answer.runProfile).toEqual({ backend: "github-actions", config: GHA_RUN_PROFILE_DEFAULTS["kg-refresh"], source: "default" });
    expect(answer.currentRun).toMatchObject({
      triggerId: "trigger-fixed",
      step: "decision",
      decisions: ["accept", "cancel"],
      held: { ...held, snapshotPrUrl: `https://github.com/${KG_REPO}/pull/42` },
    });
    expectAnswer(recorded, GetKgStatusAnswerSchema);
    checkExchange("get_kg_status", "held", recorded);
  });

  it("no-refresh", async () => {
    // Base mode (no customer KG source repo): the run is addressed by the fixed `kg-base` key,
    // and base mode supports only Fly or local Docker, never GitHub Actions.
    vi.stubEnv("RUNNER_MODE", "local");
    tools.setKgRefreshToolDeps(refreshDeps({ kgSourceRepo: KG_BASE_RUN_KEY }));
    const recorded = await recordExchange(
      "get_kg_status",
      { args: {} },
      { objectClient: objectClient({ inFlight: null, schedule: null }, KG_BASE_RUN_KEY) },
    );
    const answer = expectStructuredMatchesText(recorded);
    expect(answer.stage).toBe("idle");
    expect(answer.lastRefresh).toBeNull();
    expect(answer.servedStamp).toBeNull();
    expect(answer.executionMode).toEqual({ effective: "local-docker", source: "runner-mode", setting: "github-actions" });
    // Local Docker has no run profile, but the Fly machine profile is still the one the next
    // Fly run would use, so a real orchestrator always sends `flyMachine`.
    expect(answer.flyMachine).toEqual({ ...FLY_MACHINE_PROFILE_DEFAULTS["kg-refresh"], source: "default" });
    expect(answer.runProfile).toBeUndefined();
    expectAnswer(recorded, GetKgStatusAnswerSchema);
    checkExchange("get_kg_status", "no-refresh", recorded);
  });

  it("not-configured", async () => {
    tools.setKgRefreshToolDeps(null);
    const recorded = await recordExchange("get_kg_status", { args: {} });
    expect(expectStructuredMatchesText(recorded)).toEqual({ error: "KG refresh is not configured" });
    expectAnswer(recorded, GetKgStatusAnswerSchema);
    checkExchange("get_kg_status", "not-configured", recorded);
  });
});

describe("recorded get_kg_graph_counts exchanges", () => {
  it("ok", async () => {
    tools.setKgGraphSourceToolDeps(graphDeps());
    const recorded = await recordExchange("get_kg_graph_counts", { args: {} });
    expect(expectStructuredMatchesText(recorded)).toEqual({
      db: "kg-contract-db",
      graphs: TWO_GRAPHS,
      totalTriples: 7,
    });
    expectAnswer(recorded, GetKgGraphCountsAnswerSchema);
    checkExchange("get_kg_graph_counts", "ok", recorded);
  });

  it("empty", async () => {
    tools.setKgGraphSourceToolDeps(graphDeps({ countTriplesPerGraph: async () => ({ db: "kg-contract-db", graphs: [] }) }));
    const recorded = await recordExchange("get_kg_graph_counts", { args: {} });
    expect(expectStructuredMatchesText(recorded)).toEqual({ db: "kg-contract-db", graphs: [], totalTriples: 0 });
    expectAnswer(recorded, GetKgGraphCountsAnswerSchema);
    checkExchange("get_kg_graph_counts", "empty", recorded);
  });

  it("query-failed", async () => {
    tools.setKgGraphSourceToolDeps(graphDeps({
      countTriplesPerGraph: async () => {
        throw new Error("Stardog Run count query answered HTTP 500");
      },
    }));
    const recorded = await recordExchange("get_kg_graph_counts", { args: {} });
    expect(expectStructuredMatchesText(recorded)).toEqual({
      error: "stardog-query-failed",
      detail: "Stardog Run count query answered HTTP 500",
    });
    expectAnswer(recorded, GetKgGraphCountsAnswerSchema);
    checkExchange("get_kg_graph_counts", "query-failed", recorded);
  });

  it("not-configured", async () => {
    tools.setKgGraphSourceToolDeps(null);
    const recorded = await recordExchange("get_kg_graph_counts", { args: {} });
    expect(expectStructuredMatchesText(recorded)).toEqual({ error: "kg-graph-source-not-configured" });
    expectAnswer(recorded, GetKgGraphCountsAnswerSchema);
    checkExchange("get_kg_graph_counts", "not-configured", recorded);
  });

  // The two exits with no recorded scenario still carry structuredContent (AII-2642).
  it.each([
    ["not-stardog", graphDeps({ sidecarGraphPresent: () => true }), { error: "not-stardog" }],
  ] as const)("carries structuredContent for %s", async (_label, deps, expected) => {
    tools.setKgGraphSourceToolDeps(deps);
    const recorded = await recordExchange("get_kg_graph_counts", { args: {} });
    expect(expectStructuredMatchesText(recorded)).toEqual(expected);
    expectAnswer(recorded, GetKgGraphCountsAnswerSchema);
  });

  it("carries structuredContent for stardog-values-missing", async () => {
    tools.setKgGraphSourceToolDeps(graphDeps());
    kgGraphSource.setStardogValues({ db: "", namespace: "" });
    const recorded = await recordExchange("get_kg_graph_counts", { args: {} });
    expect(expectStructuredMatchesText(recorded)).toEqual({ error: "stardog-values-missing" });
    expectAnswer(recorded, GetKgGraphCountsAnswerSchema);
  });
});

describe("recorded get_pipeline_schedule exchanges", () => {
  it("default", async () => {
    tools.setKgRefreshToolDeps(refreshDeps());
    const schedule: ScheduleState = {
      enabled: true,
      time: "23:30",
      zone: "America/Denver",
      lastFiredOccurrence: null,
      lastStartedRunId: null,
      lastResult: null,
      nextOccurrence: "2030-01-02T06:30:00.000Z",
    };
    const recorded = await recordExchange(
      "get_pipeline_schedule",
      { args: { pipeline: "kg-refresh" } },
      { objectClient: objectClient({ inFlight: null, schedule }) },
    );
    const answer = expectStructuredMatchesText(recorded);
    expect(answer).toMatchObject({ pipeline: "kg-refresh", nextOccurrence: "2030-01-02T06:30:00.000Z" });
    expect(answer.schedule).toMatchObject({ enabled: true, time: "23:30", zone: "America/Denver" });
    expectAnswer(recorded, GetPipelineScheduleAnswerSchema);
    checkExchange("get_pipeline_schedule", "default", recorded);
  });

  it("none", async () => {
    tools.setKgRefreshToolDeps(refreshDeps());
    const recorded = await recordExchange(
      "get_pipeline_schedule",
      { args: { pipeline: "kg-refresh" } },
      { objectClient: objectClient({ inFlight: null, schedule: null }) },
    );
    expect(expectStructuredMatchesText(recorded)).toEqual({ pipeline: "kg-refresh", schedule: null, nextOccurrence: null });
    expectAnswer(recorded, GetPipelineScheduleAnswerSchema);
    checkExchange("get_pipeline_schedule", "none", recorded);
  });

  it("not-available", async () => {
    tools.setKgRefreshToolDeps(null);
    const recorded = await recordExchange("get_pipeline_schedule", { args: { pipeline: "kg-refresh" } });
    expect(expectStructuredMatchesText(recorded)).toEqual({
      pipeline: "kg-refresh",
      schedule: null,
      nextOccurrence: null,
      available: false,
    });
    expectAnswer(recorded, GetPipelineScheduleAnswerSchema);
    checkExchange("get_pipeline_schedule", "not-available", recorded);
  });

  it("invalid-args", async () => {
    const recorded = await recordExchange("get_pipeline_schedule", { args: {} });
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    expect(recorded.response.body.content[0].text).toContain("400");
    checkExchange("get_pipeline_schedule", "invalid-args", recorded);
  });
});

describe("recorded kg_hybrid_search exchanges", () => {
  const rows = [
    { iri: "https://kg.contract.test/resource/a", type: "Learning", title: "First row", snippet: "snippet-a" },
    { iri: "https://kg.contract.test/resource/b", type: "Decision", title: "Second row", snippet: "snippet-b" },
  ];

  it("ok", async () => {
    kgProvider.setKgMemoryProvider(provider(async () => ({ ok: true, result: kgSearchSidecarFixture(rows) })));
    const recorded = await recordExchange("kg_hybrid_search", { args: { query: "contract", limit: 2 } });
    const answer = expectAnswer(recorded, KgSearchAnswer);
    expect(answer.results).toEqual(rows);
    checkExchange("kg_hybrid_search", "ok", recorded);
  });

  it("empty", async () => {
    kgProvider.setKgMemoryProvider(provider(async () => ({ ok: true, result: kgSearchSidecarFixture([]) })));
    const recorded = await recordExchange("kg_hybrid_search", { args: { query: "contract", limit: 2 } });
    expect(expectAnswer(recorded, KgSearchAnswer)).toEqual({ results: [] });
    checkExchange("kg_hybrid_search", "empty", recorded);
  });

  it("sidecar-error", async () => {
    kgProvider.setKgMemoryProvider(provider(async () => ({ ok: false, error: "KG sidecar unavailable: connection refused" })));
    const recorded = await recordExchange("kg_hybrid_search", { args: { query: "contract" } });
    expectRefusal(recorded, "KG sidecar unavailable: connection refused");
    checkExchange("kg_hybrid_search", "sidecar-error", recorded);
  });

  it("no-provider", async () => {
    kgProvider.setKgMemoryProvider(null);
    const recorded = await recordExchange("kg_hybrid_search", { args: { query: "contract" } });
    expectRefusal(recorded, "no memory provider is configured");
    checkExchange("kg_hybrid_search", "no-provider", recorded);
  });
});

describe("published argument schemas", () => {
  const ARG_SCHEMAS = {
    get_kg_status: GetKgStatusArgsSchema,
    get_kg_graph_counts: GetKgGraphCountsArgsSchema,
    get_pipeline_schedule: GetPipelineScheduleArgsSchema,
    kg_hybrid_search: KgToolArgsSchema,
  } as const;

  for (const [tool, schema] of Object.entries(ARG_SCHEMAS)) {
    it(`records ${tool}'s argument schema`, () => {
      const dir = new URL(`../../docs/contracts/${tool}/`, import.meta.url);
      const file = new URL("args.schema.json", dir);
      const text = `${JSON.stringify(z.toJSONSchema(schema), null, 2)}\n`;
      if (process.env.UPDATE_CONTRACT_FIXTURES === "1") {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, text);
        return;
      }
      const hint = `Regenerate with UPDATE_CONTRACT_FIXTURES=1 npx vitest run src/__tests__/kg-read-tools-contract.test.ts, and tell the control plane: it copies this file.`;
      if (!existsSync(file)) throw new Error(`docs/contracts/${tool}/args.schema.json is missing. ${hint}`);
      if (readFileSync(file, "utf8") !== text) throw new Error(`args.schema.json differs from the ${tool} input. ${hint}\nActual:\n${text}`);
    });
  }
});
