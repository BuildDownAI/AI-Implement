import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as restate from "@restatedev/restate-sdk";
import { loadAddons, type AddonLoadResult } from "../addon-loader.js";
import type { AddonDeploymentDeps, AddonEndpoints, AddonRecord, AddonState } from "../addon-record.js";
import type { IdleRemovalResult, RegisteredDeployment, RestateForcedRegisterResult, RestateRegisterResult } from "../restate-admin-answers.js";
import { ADDON_DRAIN_RETRIES } from "../addon-record.js";
import { makeAddonManifest } from "./helpers/builders.js";
import { ADDON_SEEN_AT, loadedAddon, seedAddonRecord } from "./helpers/fixtures/addons.js";
import { testDb } from "./helpers/test-db.js";
import { testDir } from "./helpers/test-dir.js";

let record: typeof import("../addon-record.js");
let dedup: typeof import("../dedup.js");

beforeEach(async () => {
  ({ record, dedup } = (
    await testDb({
      modules: {
        record: () => import("../addon-record.js"),
        dedup: () => import("../dedup.js"),
      },
    })
  ).modules);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** When a seeded row was last seen, before this startup. */
const EARLIER = ADDON_SEEN_AT;
const NOW = 2_000;

/** A loaded result as the loader returns it: the manifest's name is its folder's. */
function loaded(name: string, id: string = randomUUID()): Extract<AddonLoadResult, { state: "loaded" }> {
  return loadedAddon(makeAddonManifest({ id, name }));
}

/** A row as an earlier startup left it, or, when its state is not `disabled`, as an admin's action left it after that. */
function seedRow(id: string, name: string, state: AddonState): AddonRecord {
  return seedAddonRecord(dedup.getDb(), id, name, state);
}

function columns(table: string): { name: string; pk: number }[] {
  return (dedup.getDb().prepare(`PRAGMA table_info(${table})`).all() as { name: string; pk: number }[]).map(({ name, pk }) => ({ name, pk }));
}

describe("initAddonRecordTables", () => {
  it("creates both tables with their columns, and running it again changes nothing", () => {
    record.initAddonRecordTables();
    record.initAddonRecordTables();

    expect(columns("addons")).toEqual([
      { name: "id", pk: 1 },
      { name: "name", pk: 0 },
      { name: "state", pk: 0 },
      { name: "first_seen_at", pk: 0 },
      { name: "last_seen_at", pk: 0 },
      { name: "state_changed_at", pk: 0 },
      { name: "state_changed_by", pk: 0 },
    ]);
    expect(columns("addons_owned")).toEqual([
      { name: "addon_id", pk: 1 },
      { name: "kind", pk: 2 },
      { name: "name", pk: 3 },
      { name: "created_at", pk: 0 },
    ]);
  });

  it("keeps the rows of both tables when it runs again", () => {
    const row = seedRow(randomUUID(), "demo", "enabled");
    dedup.getDb().prepare("INSERT INTO addons_owned (addon_id, kind, name, created_at) VALUES (?, ?, ?, ?)").run(row.id, "table", "addon_demo_settings", EARLIER);

    record.initAddonRecordTables();

    expect(record.listAddonRecords()).toEqual([row]);
    expect(dedup.getDb().prepare("SELECT addon_id, kind, name, created_at FROM addons_owned").all()).toEqual([
      { addon_id: row.id, kind: "table", name: "addon_demo_settings", created_at: EARLIER },
    ]);
  });
});

describe("getAddonRecord", () => {
  it("returns the recorded add-on with the id asked for, an uninstalled one included", () => {
    seedRow(randomUUID(), "other", "enabled");
    const row = seedRow(randomUUID(), "demo", "uninstalled");

    expect(record.getAddonRecord(row.id)).toEqual(row);
  });

  it("returns undefined for an id no add-on has loaded with", () => {
    seedRow(randomUUID(), "demo", "enabled");

    expect(record.getAddonRecord(randomUUID())).toBeUndefined();
  });
});

describe("isAddonEnabled", () => {
  it.each<[AddonState, boolean]>([["enabled", true], ["disabled", false], ["uninstalled", false]])("answers for a stored %s add-on: %s", (state, expected) => {
    const row = seedRow(randomUUID(), "demo", state);

    expect(record.isAddonEnabled(record.getAddonRecord(row.id))).toBe(expected);
  });

  it("answers false with no record", () => {
    expect(record.isAddonEnabled(record.getAddonRecord(randomUUID()))).toBe(false);
    expect(record.isAddonEnabled(null)).toBe(false);
  });
});

describe("recordFoundAddons", () => {
  it("records a new add-on as disabled, first and last seen now", () => {
    const demo = loaded("demo");

    expect(record.recordFoundAddons([demo], NOW)).toEqual([demo]);
    expect(record.listAddonRecords()).toEqual([
      { id: demo.manifest.id, name: "demo", state: "disabled", firstSeenAt: NOW, lastSeenAt: NOW, stateChangedAt: null, stateChangedBy: null },
    ]);
  });

  it.each<AddonState>(["disabled", "enabled", "uninstalled"])("keeps a known add-on's %s state and marks it seen now", (state) => {
    const id = randomUUID();
    const row = seedRow(id, "demo", state);
    const demo = loaded("demo", id);

    expect(record.recordFoundAddons([demo], NOW)).toEqual([demo]);
    expect(record.listAddonRecords()).toEqual([{ ...row, lastSeenAt: NOW }]);
  });

  it.each<AddonState>(["enabled", "disabled"])("refuses a recorded %s add-on that loads under a new name as renamed, and leaves its row", (state) => {
    const id = randomUUID();
    const row = seedRow(id, "release", state);

    expect(record.recordFoundAddons([loaded("releases", id)], NOW)).toEqual([
      { name: "releases", state: "failed", code: "renamed", error: `it is add-on ${id}, recorded under the name "release", and it loads under its new name once its rename is confirmed`, id },
    ]);
    expect(record.listAddonRecords()).toEqual([row]);
  });

  it("lets an uninstalled add-on come back under a new name, since it owns nothing", () => {
    const id = randomUUID();
    const row = seedRow(id, "release", "uninstalled");
    const releases = loaded("releases", id);

    expect(record.recordFoundAddons([releases], NOW)).toEqual([releases]);
    expect(record.listAddonRecords()).toEqual([{ ...row, name: "releases", lastSeenAt: NOW }]);
  });

  it("refuses a new add-on whose name another add-on holds as name-in-use, and writes nothing", () => {
    const holder = seedRow(randomUUID(), "demo", "disabled");
    const demo = loaded("demo");

    expect(record.recordFoundAddons([demo], NOW)).toEqual([
      { name: "demo", state: "failed", code: "name-in-use", error: `its name is in use by add-on ${holder.id}, which is disabled`, id: demo.manifest.id },
    ]);
    expect(record.listAddonRecords()).toEqual([holder]);
  });

  it("refuses a known add-on whose new name another add-on holds as name-in-use, and leaves both rows", () => {
    const id = randomUUID();
    const own = seedRow(id, "release", "uninstalled");
    const holder = seedRow(randomUUID(), "demo", "enabled");

    expect(record.recordFoundAddons([loaded("demo", id)], NOW)).toEqual([
      { name: "demo", state: "failed", code: "name-in-use", error: `its name is in use by add-on ${holder.id}, which is enabled`, id },
    ]);
    const records = record.listAddonRecords();
    expect(records).toHaveLength(2);
    expect(records).toEqual(expect.arrayContaining([own, holder]));
  });

  it("refuses a third add-on whose name a current add-on holds after an uninstalled one held it, naming the current one", () => {
    const former = seedRow(randomUUID(), "demo", "uninstalled");
    const current = seedRow(randomUUID(), "demo", "enabled");
    const demo = loaded("demo");

    expect(record.recordFoundAddons([demo], NOW)).toEqual([
      { name: "demo", state: "failed", code: "name-in-use", error: `its name is in use by add-on ${current.id}, which is enabled`, id: demo.manifest.id },
    ]);
    const records = record.listAddonRecords();
    expect(records).toHaveLength(2);
    expect(records).toEqual(expect.arrayContaining([former, current]));
  });

  it("records an add-on whose name only an uninstalled add-on held", () => {
    const previous = seedRow(randomUUID(), "demo", "uninstalled");
    const demo = loaded("demo");

    expect(record.recordFoundAddons([demo], NOW)).toEqual([demo]);
    const records = record.listAddonRecords();
    expect(records).toHaveLength(2);
    expect(records).toEqual(expect.arrayContaining([
      previous,
      { id: demo.manifest.id, name: "demo", state: "disabled", firstSeenAt: NOW, lastSeenAt: NOW, stateChangedAt: null, stateChangedBy: null },
    ]));
  });

  it("writes nothing for an add-on that failed to load, recorded or not", () => {
    const row = seedRow(randomUUID(), "demo", "enabled");
    const failures: AddonLoadResult[] = [
      { name: "demo", state: "failed", code: "invalid-manifest", error: "title: Required" },
      { name: "other", state: "failed", code: "no-entry", error: "/app/dist/addons/other has no addon.ts or addon.js" },
    ];

    expect(record.recordFoundAddons(failures, NOW)).toEqual(failures);
    expect(record.listAddonRecords()).toEqual([row]);
  });

  it("writes nothing for a recorded add-on whose failure carries its id", () => {
    const row = seedRow(randomUUID(), "demo", "enabled");
    const failures: AddonLoadResult[] = [
      { name: "demo", state: "failed", code: "wrong-major", error: "built for orchestrator major 1, and this orchestrator is major 2", id: row.id },
    ];

    expect(record.recordFoundAddons(failures, NOW)).toEqual(failures);
    expect(record.listAddonRecords()).toEqual([row]);
  });

  it("leaves the row of a recorded add-on whose folder is gone", () => {
    const row = seedRow(randomUUID(), "gone", "enabled");

    expect(record.recordFoundAddons([], NOW)).toEqual([]);
    expect(record.listAddonRecords()).toEqual([row]);
  });
});

describe("loadAndRecordAddons", () => {
  it("leaves the load results empty before startup has loaded them", () => {
    expect(record.getAddonLoadResults()).toEqual([]);
  });

  it("records an add-on that loads, warns once for one that fails, and keeps both results", async () => {
    const root = testDir("addons");
    const valid = loaded("valid");
    mkdirSync(join(root, "valid"));
    writeFileSync(join(root, "valid", "addon.ts"), `export default ${JSON.stringify(valid.manifest)};\n`);
    mkdirSync(join(root, "broken"));
    writeFileSync(join(root, "broken", "addon.ts"), 'throw new Error("the add-on could not start");\n');
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await record.loadAndRecordAddons({ load: () => loadAddons({ root, orchestratorVersion: "2.0.1" }), now: () => NOW });

    expect(warn.mock.calls).toEqual([["[addons] broken failed to load (import-failed): the add-on could not start"]]);
    expect(record.getAddonLoadResults()).toEqual([
      { name: "broken", state: "failed", code: "import-failed", error: "the add-on could not start" },
      valid,
    ]);
    expect(record.listAddonRecords()).toMatchObject([{ name: "valid", state: "disabled", firstSeenAt: NOW }]);
  });

  it("warns on one line for a failure whose error spans lines, and keeps the error whole in the results", async () => {
    const broken: AddonLoadResult = { name: "broken", state: "failed", code: "import-failed", error: "missing dependency\nrequired by release\r\nat line 3\rcolumn 7" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await record.loadAndRecordAddons({ load: async () => [broken], now: () => NOW });

    expect(warn.mock.calls).toEqual([["[addons] broken failed to load (import-failed): missing dependency\\nrequired by release\\nat line 3\\ncolumn 7"]]);
    expect(record.getAddonLoadResults()).toEqual([broken]);
  });

  it("warns that a recorded add-on was renamed, and keeps its refusal in the results", async () => {
    const id = randomUUID();
    seedRow(id, "release", "enabled");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await record.loadAndRecordAddons({ load: async () => [loaded("releases", id)], now: () => NOW });

    const error = `it is add-on ${id}, recorded under the name "release", and it loads under its new name once its rename is confirmed`;
    expect(warn.mock.calls).toEqual([[`[addons] releases failed to load (renamed): ${error}`]]);
    expect(record.getAddonLoadResults()).toEqual([{ name: "releases", state: "failed", code: "renamed", error, id }]);
  });
});

describe("contributingAddons", () => {
  it("is empty before startup has loaded the add-ons", () => {
    expect(record.contributingAddons()).toEqual([]);
  });

  it("returns each loaded add-on recorded as disabled or enabled, and leaves out an uninstalled one and a failure", async () => {
    const fresh = loaded("fresh");
    const on = loaded("on");
    const gone = loaded("gone");
    seedRow(on.manifest.id, "on", "enabled");
    seedRow(gone.manifest.id, "gone", "uninstalled");
    const broken: AddonLoadResult = { name: "broken", state: "failed", code: "import-failed", error: "boom" };
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await record.loadAndRecordAddons({ load: async () => [fresh, on, gone, broken], now: () => NOW });

    expect(record.listAddonRecords().map(({ name, state }) => ({ name, state }))).toEqual([
      { name: "fresh", state: "disabled" },
      { name: "gone", state: "uninstalled" },
      { name: "on", state: "enabled" },
    ]);
    expect(record.contributingAddons()).toEqual([fresh, on]);
  });

  it("leaves out an add-on in any other state, one no change writes yet included", async () => {
    const pending = loaded("pending");
    seedAddonRecord(dedup.getDb(), pending.manifest.id, "pending", "uninstalling");

    await record.loadAndRecordAddons({ load: async () => [pending], now: () => NOW });

    expect(record.contributingAddons()).toEqual([]);
  });
});

describe("startup", () => {
  // That main() calls initAddonRecordTables() at all is harnesses.test.ts' check; this one pins the order and the loader's options.
  it("loads and records the add-ons, with the tool doors' names, the tool builder and an endpoint builder holding the core's identity keys, after creating the record's tables and before main() reads its configuration", () => {
    const main = readFileSync(join(import.meta.dirname, "../index.ts"), "utf8").split("async function main(")[1] ?? "";
    const init = main.search(/^\s*initAddonRecordTables\(\);$/m);
    // Without the first two, every add-on that has tools fails to load, and without the third every add-on that has services.
    // The endpoint builder must carry the core's keys: the handler it builds is the one served, and without keys it accepts unsigned requests.
    const load = main.search(new RegExp([
      String.raw`^\s*await loadAndRecordAddons\(\{`,
      String.raw`\s*load: \(\) => loadAddons\(\{`,
      String.raw`\s*isReservedToolName,`,
      String.raw`\s*buildAddonTool,`,
      String.raw`\s*buildEndpointHandler: \(services\) => createRestateEndpointHandler\(services as RestateService\[\], resolveIdentityKeys\(restateSidecar\.identityKey\)\),`,
      String.raw`\s*\}\),`,
      String.raw`\s*\}\);$`,
    ].join("\n"), "m"));
    const config = main.search(/^\s*const config = loadConfig\(\);$/m);

    expect(init, "the pattern found initAddonRecordTables() in main()").toBeGreaterThan(-1);
    expect(load, "main() awaits loadAndRecordAddons() with all three options after creating the record's tables").toBeGreaterThan(init);
    expect(config, "main() reads its configuration after the add-ons are recorded").toBeGreaterThan(load);
  });

  // The gate tests start a fake endpoint, so only this pin holds which tool service startup registers.
  it("registers the tool service built from the contributing add-ons, and no list holding the static one", () => {
    const main = readFileSync(join(import.meta.dirname, "../index.ts"), "utf8").split("async function main(")[1] ?? "";

    expect(main).toContain("restateServices(createOrchestratorTools(contributingAddons()))");
    expect(main).not.toMatch(/restateServices\(\)/);
  });

  // The gate tests pass their own registration, so only this pin holds the rule the core registers with.
  it("registers the core with the add-on tools rule, so a change limited to add-on tools never holds it", () => {
    const main = readFileSync(join(import.meta.dirname, "../index.ts"), "utf8").split("async function main(")[1] ?? "";

    expect(main).toMatch(/^\s*registerRestateEndpoint: \(\) => registerRestateEndpoint\(\{ allowForce: allowForceForAddonTools \}\),$/m);
  });

  // The gate tests start a fake endpoint, so only this pin holds the order that keeps a refused add-on's tools out.
  it("serves and registers the add-ons, with the bound alone, before it builds the tool service", () => {
    const main = readFileSync(join(import.meta.dirname, "../index.ts"), "utf8").split("async function main(")[1] ?? "";
    const registered = main.search(/const endpoints = await serveAndRegisterAddons\(\{/);
    const bound = main.search(/^\s*boundMs: RESTATE_BOOT_DEADLINE_MS,$/m);
    const built = main.search(/endpoints\.serveMain\(\[\.\.\.restateServices\(createOrchestratorTools\(contributingAddons\(\)\)\)/);

    expect(registered, "the pattern found the add-ons served and registered").toBeGreaterThan(-1);
    expect(bound, "the drain's bound is the core's boot limit").toBeGreaterThan(registered);
    expect(built, "the tool service is built after the add-ons register").toBeGreaterThan(bound);
  });

  // The cleanup's own tests pass fakes, so only this pin holds that boot hands it the admin API's listing and idle removal.
  it("hands the add-ons' registration the admin API's listing and idle removal, so leftover deployments are removed", () => {
    const main = readFileSync(join(import.meta.dirname, "../index.ts"), "utf8").split("async function main(")[1] ?? "";

    expect(main).toMatch(/^\s*deploymentsUnder: listDeploymentsUnder,\n\s*removeIfIdle: removeIdleDeployment,$/m);
  });
});

// AII-2378: the add-ons' endpoints served, and each contributing add-on's services registered as a deployment of its own, before the tool service is built.
describe("serveAndRegisterAddons", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A loaded add-on with one object named by the naming rule, its endpoint handler a stand-in for the request listener startup's builder returns. */
  function withServices(name: string): Extract<AddonLoadResult, { state: "loaded" }> {
    const gate = restate.object({ name: `addon${name[0].toUpperCase()}${name.slice(1)}Gate`, handlers: { get: async () => `${name} ok` } });
    return loadedAddon(makeAddonManifest({ name, services: [gate] }), { buildEndpointHandler: () => function endpointHandler() {} });
  }

  const registered: RestateRegisterResult = { outcome: "registered-no-force" };
  const declined = (detail: string): RestateRegisterResult => ({ outcome: "declined-conflict", detail });

  async function loadedWith(results: AddonLoadResult[]): Promise<void> {
    await record.loadAndRecordAddons({ load: async () => results, now: () => NOW });
  }

  /** Serves and registers with a stand-in server, keeping the add-on endpoints it was started with. */
  async function serve(deps: Partial<AddonDeploymentDeps<string>> & Pick<AddonDeploymentDeps<string>, "register">): Promise<{ server: string; mounted: AddonEndpoints | undefined }> {
    let mounted: AddonEndpoints | undefined;
    const server = await record.serveAndRegisterAddons<string>({
      start: async (addonEndpoints) => {
        mounted = addonEndpoints;
        return "the endpoint server";
      },
      registerByForce: vi.fn(),
      boundMs: 300_000,
      deploymentsUnder: async () => [],
      removeIfIdle: vi.fn(),
      ...deps,
    });
    return { server, mounted };
  }

  /** One turn of the event loop, which lets the background cleanup finish against fakes that answer at once; no timer is involved. */
  const backgroundSettled = () => new Promise((resolve) => setImmediate(resolve));

  it("starts the server with each contributing add-on's endpoint under /addons at its id, then registers each, side by side, and returns the server", async () => {
    const alpha = withServices("alpha");
    const beta = withServices("beta");
    const plain = loaded("plain");
    const gone = withServices("gone");
    seedRow(gone.manifest.id, "gone", "uninstalled");
    await loadedWith([alpha, beta, plain, gone]);
    const events: string[] = [];
    const pending: Array<() => void> = [];
    const register = (path: string) => new Promise<RestateRegisterResult>((resolve) => {
      events.push(`register ${path}`);
      pending.push(() => resolve(registered));
    });

    const serving = record.serveAndRegisterAddons<string>({
      start: async (addonEndpoints) => {
        events.push(`start ${addonEndpoints.prefix} ${[...addonEndpoints.handlers.keys()].join(",")}`);
        return "the endpoint server";
      },
      register,
      registerByForce: vi.fn(),
      boundMs: 300_000,
      deploymentsUnder: async () => [],
      removeIfIdle: vi.fn(),
    });
    // One turn of the event loop lets the server start and both registrations begin; no timer is involved.
    await new Promise((resolve) => setImmediate(resolve));
    expect(pending).toHaveLength(2);
    // Both are asked before either answers, so one add-on's slow registration never holds another's.
    expect(events).toEqual([
      `start /addons ${alpha.manifest.id},${beta.manifest.id}`,
      `register /addons/${alpha.manifest.id}`,
      `register /addons/${beta.manifest.id}`,
    ]);
    for (const answer of pending) answer();

    expect(await serving).toBe("the endpoint server");
    expect(record.contributingAddons()).toEqual([alpha, beta, plain]);
  });

  it("fails a refused add-on alone: its result is replaced, its endpoint withdrawn from the server's map, and it no longer contributes", async () => {
    const refused = withServices("refused");
    const healthy = withServices("healthy");
    await loadedWith([healthy, refused]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { mounted } = await serve({
      register: async (path) => path.endsWith(refused.manifest.id) ? { outcome: "unreachable", detail: "invalid value: integer `-1`, expected u64" } : registered,
    });

    const error = "its services could not be registered as a Restate deployment (invalid value: integer `-1`, expected u64)";
    expect(record.getAddonLoadResults()).toEqual([healthy, { name: "refused", state: "failed", code: "invalid-manifest", error, id: refused.manifest.id }]);
    expect(record.contributingAddons()).toEqual([healthy]);
    expect([...(mounted?.handlers.keys() ?? [])]).toEqual([healthy.manifest.id]);
    expect(warn.mock.calls).toEqual([[`[addons] refused failed to load (invalid-manifest): ${error}`]]);
  });

  it("counts a registration that throws as refused, and still registers the add-on beside it", async () => {
    const thrower = withServices("thrower");
    const healthy = withServices("healthy");
    await loadedWith([healthy, thrower]);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await serve({
      register: async (path) => {
        if (path.endsWith(thrower.manifest.id)) throw new Error("the admin API reset the connection");
        return registered;
      },
    });

    expect(record.contributingAddons()).toEqual([healthy]);
    expect(record.getAddonLoadResults()).toContainEqual(expect.objectContaining({ name: "thrower", error: "its services could not be registered as a Restate deployment (the admin API reset the connection)" }));
  });

  it("logs and stops when a declining add-on's retry throws or its registration by force is refused, since nothing awaits the drain", async () => {
    vi.useFakeTimers();
    const throwing = withServices("throwing");
    const refusedForce = withServices("forced");
    await loadedWith([throwing, refusedForce]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let retried = false;
    const register = vi.fn(async (path: string): Promise<RestateRegisterResult> => {
      if (path.endsWith(throwing.manifest.id) && retried) throw new Error("the admin API reset the connection");
      return declined("1 non-completed invocation(s)");
    });
    const registerByForce = vi.fn(async (_path: string): Promise<RestateForcedRegisterResult> => ({ registered: false, detail: "invalid value: integer `-1`, expected u64" }));

    await serve({ register, registerByForce });
    retried = true;
    await vi.advanceTimersByTimeAsync(300_000);

    expect(warn.mock.calls.flat().filter((line) => !String(line).includes("waits for its open invocations"))).toEqual([
      "[addons] throwing's deployment could not be registered: the admin API reset the connection",
      "[addons] forced's deployment could not be registered by force: invalid value: integer `-1`, expected u64",
    ]);
    expect(registerByForce.mock.calls).toEqual([[`/addons/${refusedForce.manifest.id}`]]);
  });

  it("keeps a declining add-on contributing, returns without waiting for it, and stops retrying once it registers", async () => {
    vi.useFakeTimers();
    const draining = withServices("draining");
    await loadedWith([draining]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const answers: RestateRegisterResult[] = [declined("2 non-completed invocation(s)"), declined("1 non-completed invocation(s)"), { outcome: "registered-drained-force" }];
    const register = vi.fn(async (_path: string): Promise<RestateRegisterResult> => answers.shift() ?? registered);
    const registerByForce = vi.fn();

    const { mounted } = await serve({ register, registerByForce });
    expect(record.contributingAddons()).toEqual([draining]);
    expect([...(mounted?.handlers.keys() ?? [])]).toEqual([draining.manifest.id]);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(180_000);

    expect(register).toHaveBeenCalledTimes(3);
    expect(registerByForce).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ["[addons] draining's deployment waits for its open invocations (2 non-completed invocation(s)), retrying every 60 s and registering by force after 5 min"],
      ["[addons] draining's deployment registered once its open invocations finished"],
    ]);
  });

  it("spreads the retries evenly across the bound it is given", async () => {
    vi.useFakeTimers();
    const draining = withServices("draining");
    await loadedWith([draining]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const register = vi.fn(async (_path: string): Promise<RestateRegisterResult> => declined("1 non-completed invocation(s)"));

    await serve({ register, boundMs: 120_000 });
    await vi.advanceTimersByTimeAsync(23_999);
    expect(register).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(register).toHaveBeenCalledTimes(2);
  });

  it("starts each retry at its share of the bound from the drain's start, and forces at the bound, however long each attempt takes", async () => {
    vi.useFakeTimers();
    const draining = withServices("draining");
    await loadedWith([draining]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const startedAt = Date.now();
    const retriesAt: number[] = [];
    const register = vi.fn(async (_path: string): Promise<RestateRegisterResult> => {
      if (register.mock.calls.length > 1) {
        retriesAt.push(Date.now() - startedAt);
        // Each retry takes 12 s to answer, as against a slow admin API.
        await new Promise((resolve) => setTimeout(resolve, 12_000));
      }
      return declined("1 non-completed invocation(s)");
    });
    const forcedAt: number[] = [];
    const registerByForce = vi.fn(async (_path: string): Promise<RestateForcedRegisterResult> => {
      forcedAt.push(Date.now() - startedAt);
      return { registered: true };
    });

    await serve({ register, registerByForce });
    await vi.advanceTimersByTimeAsync(400_000);

    expect(retriesAt).toEqual([60_000, 120_000, 180_000, 240_000, 300_000]);
    expect(forcedAt).toEqual([312_000]);
  });

  it("registers a declining add-on by force once its retries have run out at the bound, and says its removed handlers' invocations stay parked", async () => {
    vi.useFakeTimers();
    const draining = withServices("draining");
    await loadedWith([draining]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const register = vi.fn(async (_path: string): Promise<RestateRegisterResult> => declined("1 non-completed invocation(s)"));
    const registerByForce = vi.fn(async (_path: string): Promise<RestateForcedRegisterResult> => ({ registered: true }));

    await serve({ register, registerByForce });
    await vi.advanceTimersByTimeAsync(299_999);
    expect(registerByForce).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(register).toHaveBeenCalledTimes(1 + ADDON_DRAIN_RETRIES);
    expect(registerByForce.mock.calls).toEqual([[`/addons/${draining.manifest.id}`]]);
    expect(warn.mock.calls.at(-1)).toEqual(["[addons] draining's deployment registered by force after 5 min. Invocations of handlers it no longer has stay parked until an admin kills them or the handlers return"]);
    expect(record.contributingAddons()).toEqual([draining]);
  });

  it("stops and says so when a declining add-on is refused while it waits", async () => {
    vi.useFakeTimers();
    const draining = withServices("draining");
    await loadedWith([draining]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const answers: RestateRegisterResult[] = [declined("1 non-completed invocation(s)"), { outcome: "unreachable", detail: "the admin API answered 500" }];
    const registerByForce = vi.fn();

    await serve({ register: async () => answers.shift() ?? registered, registerByForce });
    await vi.advanceTimersByTimeAsync(300_000);

    expect(registerByForce).not.toHaveBeenCalled();
    expect(warn.mock.calls.at(-1)).toEqual(["[addons] draining's deployment was refused while it waited: the admin API answered 500"]);
  });

  describe("leftover deployments", () => {
    const at = (id: string): RegisteredDeployment => ({ id: `dp_${id}`, path: `/addons/${id}` });

    it("removes, once the registrations have settled, each deployment under /addons that no add-on is served at, and leaves the served ones", async () => {
      const served = withServices("served");
      const refused = withServices("refused");
      const plain = loaded("plain");
      const gone = withServices("gone");
      seedRow(gone.manifest.id, "gone", "uninstalled");
      await loadedWith([served, refused, plain, gone]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const unrecorded = randomUUID();
      const listed = [served, refused, plain, gone].map((result) => at(result.manifest.id)).concat(at(unrecorded));
      const deploymentsUnder = vi.fn(async (_prefix: string): Promise<readonly RegisteredDeployment[]> => listed);
      const removeIfIdle = vi.fn(async (_deployment: RegisteredDeployment): Promise<IdleRemovalResult> => ({ removed: true }));

      await serve({
        register: async (path) => path.endsWith(refused.manifest.id) ? { outcome: "unreachable", detail: "refused" } : registered,
        deploymentsUnder,
        removeIfIdle,
      });
      await backgroundSettled();

      expect(deploymentsUnder.mock.calls).toEqual([["/addons"]]);
      // The refused add-on is left over only once its registration has settled, so this also pins that the cleanup waits for the registrations.
      expect(removeIfIdle.mock.calls).toEqual([[at(refused.manifest.id)], [at(plain.manifest.id)], [at(gone.manifest.id)], [at(unrecorded)]]);
      expect(warn.mock.calls.slice(1)).toEqual([
        [`[addons] removed refused (${refused.manifest.id})'s leftover deployment, since no add-on is served at it now and no invocation is open on it`],
        [`[addons] removed plain (${plain.manifest.id})'s leftover deployment, since no add-on is served at it now and no invocation is open on it`],
        [`[addons] removed gone (${gone.manifest.id})'s leftover deployment, since no add-on is served at it now and no invocation is open on it`],
        [`[addons] removed add-on ${unrecorded}'s leftover deployment, since no add-on is served at it now and no invocation is open on it`],
      ]);
    });

    it("returns the server without waiting for the cleanup", async () => {
      await loadedWith([withServices("served")]);

      const serving = serve({ register: async () => registered, deploymentsUnder: () => new Promise<never>(() => {}) });
      // The listing never answers, so a call that waited for it would still be pending after a turn of the event loop.
      const first = await Promise.race([serving.then(({ server }) => server), backgroundSettled().then(() => "still waiting")]);

      expect(first).toBe("the endpoint server");
    });

    it("keeps and names a leftover with invocations open on it, one whose count is unknown, and one whose removal is refused, each apart from the others", async () => {
      await loadedWith([]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const open = randomUUID();
      const unknown = randomUUID();
      const refused = randomUUID();
      const idle = randomUUID();
      const answers: Record<string, () => Promise<IdleRemovalResult>> = {
        [open]: async () => ({ removed: false, openInvocations: 2 }),
        [unknown]: async () => ({ removed: false, openInvocations: null }),
        [refused]: async () => { throw new Error(`admin API removal of deployment dp_${refused} failed: HTTP 500`); },
        [idle]: async () => ({ removed: true }),
      };

      await serve({
        register: async () => registered,
        deploymentsUnder: async () => [open, unknown, refused, idle].map(at),
        removeIfIdle: (deployment) => answers[deployment.path.slice("/addons/".length)](),
      });
      await backgroundSettled();

      expect(warn.mock.calls).toEqual([
        [`[addons] kept add-on ${open}'s leftover deployment, since 2 invocation(s) are still open on it. An admin can kill them, and the next boot removes it once none are`],
        [`[addons] kept add-on ${unknown}'s leftover deployment, since the invocations open on it could not be counted. The next boot tries again`],
        [`[addons] add-on ${refused}'s leftover deployment could not be removed: admin API removal of deployment dp_${refused} failed: HTTP 500`],
        [`[addons] removed add-on ${idle}'s leftover deployment, since no add-on is served at it now and no invocation is open on it`],
      ]);
    });

    it("says so, and removes nothing, when the deployments cannot be listed", async () => {
      await loadedWith([]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const removeIfIdle = vi.fn();

      await serve({ register: async () => registered, deploymentsUnder: async () => { throw new Error("admin API query failed: HTTP 500"); }, removeIfIdle });
      await backgroundSettled();

      expect(removeIfIdle).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([["[addons] leftover deployments could not be listed: admin API query failed: HTTP 500"]]);
    });

    it("names a leftover by its id alone when the add-on record cannot be read, rather than throwing, since nothing awaits the cleanup", async () => {
      await loadedWith([]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const leftover = randomUUID();

      await serve({
        register: async () => registered,
        deploymentsUnder: async () => {
          // The record becomes unreadable once the registrations have settled, so only the cleanup's read of it fails.
          dedup.getDb().exec("DROP TABLE addons");
          return [at(leftover)];
        },
        removeIfIdle: async () => ({ removed: true }),
      });
      await backgroundSettled();

      expect(warn.mock.calls).toEqual([[`[addons] removed add-on ${leftover}'s leftover deployment, since no add-on is served at it now and no invocation is open on it`]]);
    });
  });

  it("keys each add-on's path by its id under the one prefix", () => {
    expect(record.ADDON_DEPLOYMENT_PREFIX).toBe("/addons");
    expect(record.addonDeploymentPath("2f1c9a3e-8b7d-4e21-9c0a-5d6e7f8a9b0c")).toBe("/addons/2f1c9a3e-8b7d-4e21-9c0a-5d6e7f8a9b0c");
    expect(record.ADDON_DRAIN_RETRIES).toBe(5);
  });
});
