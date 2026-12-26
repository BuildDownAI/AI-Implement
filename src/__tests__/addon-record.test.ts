import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAddons, type AddonLoadResult } from "../addon-loader.js";
import type { AddonRecord, AddonState } from "../addon-record.js";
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
  it("loads and records the add-ons, with the tool doors' names and the tool builder, after creating the record's tables and before main() reads its configuration", () => {
    const main = readFileSync(join(import.meta.dirname, "../index.ts"), "utf8").split("async function main(")[1] ?? "";
    const init = main.search(/^\s*initAddonRecordTables\(\);$/m);
    // Without either option, every add-on that has tools fails to load.
    const load = main.search(/^\s*await loadAndRecordAddons\(\{ load: \(\) => loadAddons\(\{ isReservedToolName, buildAddonTool \}\) \}\);$/m);
    const config = main.search(/^\s*const config = loadConfig\(\);$/m);

    expect(init, "the pattern found initAddonRecordTables() in main()").toBeGreaterThan(-1);
    expect(load, "main() awaits loadAndRecordAddons() with both options after creating the record's tables").toBeGreaterThan(init);
    expect(config, "main() reads its configuration after the add-ons are recorded").toBeGreaterThan(load);
  });

  // The gate tests start a fake endpoint, so only this pin holds which tool service startup registers.
  it("registers the tool service built from the contributing add-ons, and no list holding the static one", () => {
    const main = readFileSync(join(import.meta.dirname, "../index.ts"), "utf8").split("async function main(")[1] ?? "";

    expect(main).toContain("restateServices(createOrchestratorTools(contributingAddons()))");
    expect(main).not.toMatch(/restateServices\(\)/);
  });
});
