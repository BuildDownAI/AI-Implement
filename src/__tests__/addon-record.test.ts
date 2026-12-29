import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as restate from "@restatedev/restate-sdk";
import { addonTableName, loadAddons, type AddonLoadResult } from "../addon-loader.js";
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
    const settings = addonTableName(row.id, "settings");
    dedup.getDb().prepare("INSERT INTO addons_owned (addon_id, kind, name, created_at) VALUES (?, ?, ?, ?)").run(row.id, "table", settings, EARLIER);

    record.initAddonRecordTables();

    expect(record.listAddonRecords()).toEqual([row]);
    expect(dedup.getDb().prepare("SELECT addon_id, kind, name, created_at FROM addons_owned").all()).toEqual([
      { addon_id: row.id, kind: "table", name: settings, created_at: EARLIER },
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

describe("initAddonTables", () => {
  const ID = "3f9a2c1e-9b7d-4e2a-8c1f-0d3b5a7e9c2f";
  const PREFIX = "addon_3f9a2c1e9b7d4e2a8c1f0d3b5a7e9c2f_";
  const table = (name: string): string => addonTableName(ID, name);
  const LATER = NOW + 1_000;

  /** An init as a built-in module writes one: statements run through the database handle. */
  const init = (...statements: string[]) => (): void => {
    for (const statement of statements) dedup.getDb().exec(statement);
  };
  const create = (name: string, columns = "id TEXT PRIMARY KEY"): string => `CREATE TABLE IF NOT EXISTS ${name} (${columns})`;

  /** The add-on, loaded with these tables in this order, and these services when it has any. */
  function addon(tables: Record<string, () => unknown>, services?: unknown[]): Extract<AddonLoadResult, { state: "loaded" }> {
    return loadedAddon(makeAddonManifest({ id: ID, name: "release", tables, ...(services === undefined ? {} : { services }) }), { buildEndpointHandler: () => function endpointHandler() {} });
  }

  // Startup creates the tables only of an add-on recorded as enabled, so each case starts from that record.
  beforeEach(() => {
    seedRow(ID, "release", "enabled");
  });

  function temporaryNames(): string[] {
    return (dedup.getDb().prepare("SELECT name FROM temp.sqlite_master ORDER BY name").all() as { name: string }[]).map(({ name }) => name);
  }

  function schema(): { type: string; name: string; tableName: string; sql: string | null }[] {
    return dedup.getDb().prepare("SELECT type, name, tbl_name AS tableName, sql FROM sqlite_master ORDER BY type, name").all() as { type: string; name: string; tableName: string; sql: string | null }[];
  }

  function owned(): { addon_id: string; kind: string; name: string; created_at: number }[] {
    return dedup.getDb().prepare("SELECT addon_id, kind, name, created_at FROM addons_owned ORDER BY kind, name").all() as { addon_id: string; kind: string; name: string; created_at: number }[];
  }

  it("runs the inits in the manifest's order, records its tables and services as owned, and a second run changes nothing", () => {
    const ran: string[] = [];
    const gate = restate.object({ name: "addonReleaseGate", handlers: { get: async () => "ok" } });
    const release = addon({
      [table("settings")]: () => { ran.push("settings"); init(create(table("settings")))(); },
      [table("releases")]: () => { ran.push("releases"); init(create(table("releases"), "id TEXT PRIMARY KEY, version TEXT UNIQUE"))(); },
    }, [gate]);

    expect(record.initAddonTables(release, NOW)).toBeNull();
    const prepared = schema();
    expect(ran).toEqual(["settings", "releases"]);
    expect(prepared.filter((object) => object.tableName.startsWith(PREFIX)).map(({ type, name }) => `${type} ${name}`)).toEqual([
      `index sqlite_autoindex_${table("releases")}_1`,
      `index sqlite_autoindex_${table("releases")}_2`,
      `index sqlite_autoindex_${table("settings")}_1`,
      `table ${table("releases")}`,
      `table ${table("settings")}`,
    ]);
    const rows = [
      { addon_id: ID, kind: "restate-service", name: "addonReleaseGate", created_at: NOW },
      { addon_id: ID, kind: "table", name: table("releases"), created_at: NOW },
      { addon_id: ID, kind: "table", name: table("settings"), created_at: NOW },
    ];
    expect(owned()).toEqual(rows);

    expect(record.initAddonTables(release, LATER)).toBeNull();
    expect(schema()).toEqual(prepared);
    expect(owned()).toEqual(rows);
  });

  it("records nothing for an add-on with no tables and no services", () => {
    const before = schema();

    expect(record.initAddonTables(addon({}), NOW)).toBeNull();
    expect(schema()).toEqual(before);
    expect(owned()).toEqual([]);
  });

  it("records the service names the real loader checked, not what the manifest's services answer on a later read", async () => {
    let reads = 0;
    const gate = restate.object({ name: "addonReleaseGate", handlers: { get: async () => "ok" } });
    const shifting = { ...gate, get name(): string { reads += 1; return reads === 1 ? "addonReleaseGate" : "addonOtherGate"; } };
    const root = testDir("addons");
    mkdirSync(join(root, "release"));
    writeFileSync(join(root, "release", "addon.ts"), "export default {};\n");
    const manifest = makeAddonManifest({ id: ID, name: "release", services: [shifting] });

    // The entry is imported as the manifest itself, since a getter is something JSON cannot carry, while the loader's checks all run.
    const [loaded] = await loadAddons({ root, orchestratorVersion: "2.0.1", importFn: async () => ({ default: manifest }), buildEndpointHandler: () => function endpointHandler() {} });
    if (loaded?.state !== "loaded") throw new Error(`the add-on did not load: ${JSON.stringify(loaded)}`);
    expect(record.initAddonTables(loaded, NOW)).toBeNull();
    expect(owned()).toEqual([{ addon_id: ID, kind: "restate-service", name: "addonReleaseGate", created_at: NOW }]);
  });

  it("records the services of an add-on whose manifest has no tables field", () => {
    const gate = restate.object({ name: "addonReleaseGate", handlers: { get: async () => "ok" } });
    const release = loadedAddon(makeAddonManifest({ id: ID, name: "release", services: [gate] }), { buildEndpointHandler: () => function endpointHandler() {} });

    expect(record.initAddonTables(release, NOW)).toBeNull();
    expect(owned()).toEqual([{ addon_id: ID, kind: "restate-service", name: "addonReleaseGate", created_at: NOW }]);
  });

  it("records every service an add-on declares", () => {
    const gate = restate.object({ name: "addonReleaseGate", handlers: { get: async () => "ok" } });
    const queue = restate.object({ name: "addonReleaseQueue", handlers: { get: async () => "ok" } });

    expect(record.initAddonTables(addon({}, [gate, queue]), NOW)).toBeNull();
    expect(owned()).toEqual([
      { addon_id: ID, kind: "restate-service", name: "addonReleaseGate", created_at: NOW },
      { addon_id: ID, kind: "restate-service", name: "addonReleaseQueue", created_at: NOW },
    ]);
  });

  it("rolls back an init that throws after it creates a table, naming the table and the error", () => {
    const before = schema();
    const release = addon({
      [table("settings")]: init(create(table("settings"))),
      [table("releases")]: () => { init(create(table("releases")))(); throw new Error("the release table has no version column"); },
    });

    expect(record.initAddonTables(release, NOW)).toBe(`table releases (${table("releases")}): its init failed (the release table has no version column)`);
    expect(schema()).toEqual(before);
    expect(owned()).toEqual([]);
  });

  it("answers for an init that throws a value with no text form, rather than throwing itself", () => {
    const release = addon({ [table("settings")]: () => { throw Object.create(null); } });

    expect(record.initAddonTables(release, NOW)).toBe(`table settings (${table("settings")}): its init failed (it threw a value with no text form)`);
  });

  it("rolls back when a declared table is one no init creates", () => {
    const before = schema();
    const release = addon({ [table("settings")]: init(create(table("settings"))), [table("releases")]: () => {} });

    expect(record.initAddonTables(release, NOW)).toBe(`table releases (${table("releases")}): no init created it`);
    expect(schema()).toEqual(before);
    expect(owned()).toEqual([]);
  });

  it("rolls back when an init creates a table or a view the manifest does not declare, its prefix or not", () => {
    const before = schema();
    const release = addon({
      [table("settings")]: init(create(table("settings")), create(table("extra")), create("notes"), `CREATE VIEW ${table("summary")} AS SELECT 1`),
    });

    expect(record.initAddonTables(release, NOW)?.split("; ").sort()).toEqual([
      `table extra (${table("extra")}): an init created it, and the manifest does not declare it`,
      "table notes: an init created it, and the manifest does not declare it",
      `view ${table("summary")}: an init created it, and the manifest does not declare it`,
    ]);
    expect(schema()).toEqual(before);
    expect(owned()).toEqual([]);
  });

  it("rolls back an init that changes, drops or adds to a table the add-on does not own, naming each, its prefix on an index included", () => {
    dedup.getDb().exec("CREATE TABLE host_notes (id TEXT PRIMARY KEY); CREATE TABLE host_marks (id TEXT)");
    const before = schema();
    const release = addon({
      [table("settings")]: init(
        create(table("settings")),
        "ALTER TABLE host_notes ADD COLUMN extra TEXT",
        "DROP TABLE host_marks",
        `CREATE TRIGGER ${table("watch")} AFTER INSERT ON host_notes BEGIN SELECT 1; END`,
        `CREATE INDEX ${table("by_id")} ON host_notes (id)`,
      ),
    });

    expect(record.initAddonTables(release, NOW)?.split("; ").sort()).toEqual([
      `index ${table("by_id")} on table host_notes: an init created it on a table the add-on does not own`,
      "table host_marks: an init dropped it, and the add-on does not own it",
      "table host_notes: an init changed it, and the add-on does not own it",
      `trigger ${table("watch")} on table host_notes: an init created it, and an add-on may not create a trigger`,
    ]);
    expect(schema()).toEqual(before);
    expect(owned()).toEqual([]);
  });

  it("rolls back an index it owned that a later run recreates under its name on a table it does not own", () => {
    dedup.getDb().exec("CREATE TABLE host_notes (id TEXT)");
    expect(record.initAddonTables(addon({ [table("settings")]: init(create(table("settings")), `CREATE INDEX IF NOT EXISTS ${table("by_id")} ON ${table("settings")} (id)`) }), NOW)).toBeNull();
    const before = schema();
    const moved = addon({
      [table("settings")]: init(`DROP INDEX ${table("by_id")}`, `CREATE UNIQUE INDEX ${table("by_id")} ON host_notes (id)`),
    });

    expect(record.initAddonTables(moved, LATER)).toBe(`index ${table("by_id")} on table host_notes: an init created it on a table the add-on does not own`);
    expect(schema()).toEqual(before);
  });

  it("rolls back an init that drops a table carrying its prefix that the manifest no longer declares", () => {
    // As an earlier version of the add-on would have left it.
    dedup.getDb().exec(`CREATE TABLE ${table("old")} (id TEXT)`);
    const before = schema();
    const release = addon({ [table("settings")]: init(create(table("settings")), `DROP TABLE ${table("old")}`) });

    expect(record.initAddonTables(release, NOW)).toBe(`table old (${table("old")}): an init dropped it, and the add-on does not own it`);
    expect(schema()).toEqual(before);
  });

  it("lets a later run change its own table and add an index on it named with its prefix, keeping each owned row's first time", () => {
    expect(record.initAddonTables(addon({ [table("settings")]: init(create(table("settings"))) }), NOW)).toBeNull();
    const upgraded = addon({
      [table("settings")]: init(
        `ALTER TABLE ${table("settings")} ADD COLUMN note TEXT`,
        `CREATE INDEX IF NOT EXISTS ${table("settings_by_note")} ON ${table("settings")} (note)`,
      ),
    });

    expect(record.initAddonTables(upgraded, LATER)).toBeNull();
    expect(schema().filter((object) => object.type !== "table" && object.tableName === table("settings")).map(({ type, name }) => `${type} ${name}`)).toEqual([
      `index ${table("settings_by_note")}`,
      `index sqlite_autoindex_${table("settings")}_1`,
    ]);
    expect(owned()).toEqual([{ addon_id: ID, kind: "table", name: table("settings"), created_at: NOW }]);
  });

  it("rolls back an index on its own table whose name is not one its tables could have, the bare prefix and a quoted name included", () => {
    const before = schema();
    const release = addon({
      [table("settings")]: init(
        create(table("settings")),
        `CREATE INDEX settings_by_id ON ${table("settings")} (id)`,
        `CREATE INDEX ${PREFIX} ON ${table("settings")} (id)`,
        `CREATE INDEX "${PREFIX}Bad-Name" ON ${table("settings")} (id)`,
      ),
    });

    const rule = `its name is not ${PREFIX} followed by lowercase letters, digits and underscores`;
    expect(record.initAddonTables(release, NOW)?.split("; ").sort()).toEqual([
      `index ${PREFIX} on table settings (${table("settings")}): ${rule}`,
      `index ${PREFIX}Bad-Name on table settings (${table("settings")}): ${rule}`,
      `index settings_by_id on table settings (${table("settings")}): ${rule}`,
    ]);
    expect(schema()).toEqual(before);
  });

  it("rolls back a trigger, even one on its own table named with its prefix", () => {
    const before = schema();
    const release = addon({
      [table("settings")]: init(create(table("settings")), `CREATE TRIGGER ${table("settings_watch")} AFTER INSERT ON ${table("settings")} BEGIN SELECT 1; END`),
    });

    expect(record.initAddonTables(release, NOW)).toBe(`trigger ${table("settings_watch")} on table settings (${table("settings")}): an init created it, and an add-on may not create a trigger`);
    expect(schema()).toEqual(before);
  });

  it("rolls back a table that references a table the add-on does not own, so the core's writes to that table go on as before", () => {
    const before = schema();
    const release = addon({ [table("settings")]: init(create(table("settings"), "id TEXT PRIMARY KEY, addon_name TEXT REFERENCES addons(name)")) });

    expect(record.initAddonTables(release, NOW)).toBe(`table settings (${table("settings")}): it references addons, and a table may reference only its add-on's own tables`);
    expect(schema()).toEqual(before);
    // A reference to the record's names, which are not unique, would fail the record's own write at the next start.
    expect(() => record.recordFoundAddons([], LATER)).not.toThrow();
  });

  it("lets a table reference another of its add-on's own tables, by its name in any case", () => {
    const release = addon({
      [table("releases")]: init(create(table("releases"))),
      [table("settings")]: init(create(table("settings"), `id TEXT PRIMARY KEY, release_id TEXT REFERENCES ${table("releases").toUpperCase()}(id)`)),
    });

    expect(record.initAddonTables(release, NOW)).toBeNull();
  });

  it("answers for rows that break a deferred foreign key, which SQLite would refuse only at the commit, rather than throwing", () => {
    const before = schema();
    const release = addon({
      [table("settings")]: init(
        create(table("settings"), `id INTEGER PRIMARY KEY, parent INTEGER REFERENCES ${table("settings")}(id) DEFERRABLE INITIALLY DEFERRED`),
        `INSERT INTO ${table("settings")} (id, parent) VALUES (1, 99)`,
      ),
    });

    expect(record.initAddonTables(release, NOW)).toBe(`table settings (${table("settings")}): 1 of its rows break a foreign key`);
    expect(schema()).toEqual(before);
  });

  it("checks the rows of a table an earlier run created, not only a new one's", () => {
    const settings = (statements: string[]) => addon({
      [table("settings")]: init(create(table("settings"), `id INTEGER PRIMARY KEY, parent INTEGER REFERENCES ${table("settings")}(id) DEFERRABLE INITIALLY DEFERRED`), ...statements),
    });
    expect(record.initAddonTables(settings([]), NOW)).toBeNull();

    expect(record.initAddonTables(settings([`INSERT INTO ${table("settings")} (id, parent) VALUES (1, 99)`]), LATER)).toBe(`table settings (${table("settings")}): 1 of its rows break a foreign key`);
  });

  it("answers for a commit SQLite refuses for a foreign key, as a rebuild of a table a deferred key references meets, rather than throwing", () => {
    const release = (rebuild: boolean) => addon({
      [table("releases")]: rebuild
        ? init(
          `CREATE TABLE ${table("releases_new")} (id INTEGER PRIMARY KEY, note TEXT)`,
          `INSERT INTO ${table("releases_new")} (id) SELECT id FROM ${table("releases")}`,
          `DROP TABLE ${table("releases")}`,
          `ALTER TABLE ${table("releases_new")} RENAME TO ${table("releases")}`,
        )
        : init(create(table("releases"), "id INTEGER PRIMARY KEY"), `INSERT OR IGNORE INTO ${table("releases")} (id) VALUES (1)`),
      [table("settings")]: init(
        create(table("settings"), `id INTEGER PRIMARY KEY, release_id INTEGER REFERENCES ${table("releases")}(id) DEFERRABLE INITIALLY DEFERRED`),
        `INSERT OR IGNORE INTO ${table("settings")} (id, release_id) VALUES (1, 1)`,
      ),
    });
    expect(record.initAddonTables(release(false), NOW)).toBeNull();
    const before = schema();

    // SQLite refuses this commit, though the rebuild puts every row back and no row breaks a foreign key.
    expect(record.initAddonTables(release(true), LATER)).toBe("SQLite refused the commit of its tables, since a foreign key is broken (FOREIGN KEY constraint failed)");
    expect(schema()).toEqual(before);
  });

  it("checks the declared table's foreign keys, not those of a temporary table an init leaves beside it under its name", () => {
    const release = addon({
      [table("settings")]: init(
        `CREATE TEMP TABLE ${table("settings")} (id TEXT)`,
        `CREATE TABLE main.${table("settings")} (id TEXT PRIMARY KEY, addon_name TEXT REFERENCES addons(name))`,
      ),
    });

    expect(record.initAddonTables(release, NOW)?.split("; ").sort()).toEqual([
      `table settings (${table("settings")}): it references addons, and a table may reference only its add-on's own tables`,
      `temporary table settings (${table("settings")}): an init left it, and an init may leave no temporary object`,
    ]);
  });

  it("answers for an init that leaves a temporary table named as a pragma's table-valued form, rather than throwing", () => {
    const release = addon({ [table("settings")]: init(create(table("settings")), "CREATE TEMP TABLE pragma_foreign_key_list (x)") });

    expect(record.initAddonTables(release, NOW)).toBe("temporary table pragma_foreign_key_list: an init left it, and an init may leave no temporary object");
    expect(temporaryNames()).toEqual([]);
  });

  it("rolls back a reference SQLite cannot resolve, though a letter outside ASCII would lower-case to one of its tables' names", () => {
    const kelvin = `${PREFIX}\u212Aeys`;
    const release = addon({
      [table("keys")]: init(create(table("keys"))),
      [table("settings")]: init(create(table("settings"), `id TEXT PRIMARY KEY, key_id TEXT REFERENCES ${kelvin}(id)`)),
    });

    expect(record.initAddonTables(release, NOW)).toBe(`table settings (${table("settings")}): it references ${kelvin}, and a table may reference only its add-on's own tables`);
  });

  it("answers for a table whose foreign key cannot be checked, rather than throwing", () => {
    const release = addon({
      [table("releases")]: init(create(table("releases"), "id TEXT PRIMARY KEY, version TEXT")),
      [table("settings")]: init(create(table("settings"), `id TEXT PRIMARY KEY, version TEXT REFERENCES ${table("releases")}(version)`)),
    });

    expect(record.initAddonTables(release, NOW)).toMatch(new RegExp(`^table settings \\(${table("settings")}\\): its foreign keys cannot be checked \\(foreign key mismatch`));
  });

  it("lets an init run a transaction of its own inside the one its tables are created in", () => {
    const release = addon({
      [table("settings")]: () => { dedup.getDb().transaction(() => { init(create(table("settings")))(); })(); },
    });

    expect(record.initAddonTables(release, NOW)).toBeNull();
  });

  it("stops at the first init that fails, so a later one never runs", () => {
    const later = vi.fn();
    const release = addon({
      [table("settings")]: () => { throw new Error("the settings table could not be created"); },
      [table("releases")]: later,
    });

    expect(record.initAddonTables(release, NOW)).toBe(`table settings (${table("settings")}): its init failed (the settings table could not be created)`);
    expect(later).not.toHaveBeenCalled();
  });

  it.each([
    ["commits the transaction", "COMMIT"],
    ["rolls the transaction back", "ROLLBACK"],
    ["commits the transaction and begins another", "COMMIT; BEGIN"],
    ["commits the transaction, begins another and takes a savepoint by the guard's old name", "COMMIT; BEGIN; SAVEPOINT addon_table_init"],
  ])("answers for an init that %s, rather than throwing, and records nothing", (_how, statement) => {
    const release = addon({ [table("settings")]: init(create(table("settings")), statement) });

    expect(record.initAddonTables(release, NOW)).toBe(`table settings (${table("settings")}): its init ended the transaction, so what it ran after that is outside the check`);
    expect(dedup.getDb().inTransaction).toBe(false);
    expect(owned()).toEqual([]);
  });

  it("handles the rejection of an async init that ended the transaction before its first wait", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const release = addon({
        [table("settings")]: async () => {
          init(create(table("settings")), "ROLLBACK")();
          throw new Error("the init failed after it rolled back");
        },
      });

      expect(record.initAddonTables(release, NOW)).toBe(`table settings (${table("settings")}): its init ended the transaction, so what it ran after that is outside the check`);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("handles the rejection of a native promise whose then cannot be read a second time, rather than throwing", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const release = addon({
        [table("settings")]: () => {
          const rejected = Promise.reject(new Error("the init's later step failed"));
          let reads = 0;
          Object.defineProperty(rejected, "then", {
            get(): unknown {
              reads += 1;
              if (reads === 1) return Promise.prototype.then;
              throw new Error("then was read a second time");
            },
          });
          return rejected;
        },
      });

      expect(record.initAddonTables(release, NOW)).toBe(`table settings (${table("settings")}): its init returned a promise, and an init must finish before it returns`);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("answers for an init that returns a value whose then cannot be read, rather than throwing", () => {
    const release = addon({ [table("settings")]: () => ({ get then(): never { throw new Error("then could not be read"); } }) });

    expect(record.initAddonTables(release, NOW)).toBe(`table settings (${table("settings")}): its init failed (then could not be read)`);
  });

  it("rolls back a temporary table or trigger an init leaves, which would last as long as the database handle", () => {
    const before = schema();
    const release = addon({
      [table("settings")]: init(
        create(table("settings")),
        "CREATE TEMP TABLE dispatched (shadow TEXT)",
        "CREATE TEMP TRIGGER watch_addons AFTER INSERT ON main.addons BEGIN SELECT 1; END",
      ),
    });

    expect(record.initAddonTables(release, NOW)?.split("; ").sort()).toEqual([
      "temporary table dispatched: an init left it, and an init may leave no temporary object",
      "temporary trigger watch_addons on table addons: an init left it, and an init may leave no temporary object",
    ]);
    expect(schema()).toEqual(before);
    expect(temporaryNames()).toEqual([]);
  });

  it("lets an init use a temporary table it drops again before it returns", () => {
    const release = addon({
      [table("settings")]: init(create(table("settings")), "CREATE TEMP TABLE scratch (id TEXT)", "DROP TABLE temp.scratch"),
    });

    expect(record.initAddonTables(release, NOW)).toBeNull();
    expect(temporaryNames()).toEqual([]);
  });

  it("rolls back an init that returns a promise, and handles the promise so its later rejection reaches nothing", async () => {
    const before = schema();
    let rejectLater: (reason: Error) => void = () => {};
    const release = addon({
      [table("settings")]: () => {
        init(create(table("settings")))();
        return new Promise((_resolve, reject) => { rejectLater = reject; });
      },
    });

    expect(record.initAddonTables(release, NOW)).toBe(`table settings (${table("settings")}): its init returned a promise, and an init must finish before it returns`);
    expect(schema()).toEqual(before);
    expect(owned()).toEqual([]);

    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      rejectLater(new Error("the init's later step failed"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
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

  describe("an add-on's tables", () => {
    /** A loaded add-on with one table, `settings`, whose init runs `body` and is a spy. */
    function withTable(name: string, id: string, body: (table: string) => void = (table) => dedup.getDb().exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY)`)) {
      const table = addonTableName(id, "settings");
      const init = vi.fn(() => body(table));
      return { result: loadedAddon(makeAddonManifest({ id, name, tables: { [table]: init } })), table, init };
    }

    function tableExists(table: string): boolean {
      return dedup.getDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
    }

    it("creates the tables of an enabled add-on that comes through the real loader", async () => {
      const root = testDir("addons");
      mkdirSync(join(root, "release"));
      writeFileSync(join(root, "release", "addon.ts"), "export default {};\n");
      const id = randomUUID();
      const table = addonTableName(id, "settings");
      const manifest = makeAddonManifest({ id, name: "release", tables: { [table]: () => { dedup.getDb().exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY)`); } } });
      seedRow(id, "release", "enabled");

      // The entry is imported as the manifest itself, since its init is a function JSON cannot carry, while the loader's checks all run.
      await record.loadAndRecordAddons({ load: () => loadAddons({ root, orchestratorVersion: "2.0.1", importFn: async () => ({ default: manifest }) }), now: () => NOW });

      expect(record.getAddonLoadResults()).toMatchObject([{ name: "release", state: "loaded" }]);
      expect(tableExists(table)).toBe(true);
      expect(dedup.getDb().prepare("SELECT kind, name FROM addons_owned WHERE addon_id = ?").all(id)).toEqual([{ kind: "table", name: table }]);
    });

    it("creates an enabled add-on's tables, and not a disabled, an uninstalled or a new add-on's", async () => {
      const on = withTable("on", randomUUID());
      const off = withTable("off", randomUUID());
      const gone = withTable("gone", randomUUID());
      const fresh = withTable("fresh", randomUUID());
      seedRow(on.result.manifest.id, "on", "enabled");
      seedRow(off.result.manifest.id, "off", "disabled");
      seedRow(gone.result.manifest.id, "gone", "uninstalled");

      await record.loadAndRecordAddons({ load: async () => [on.result, off.result, gone.result, fresh.result], now: () => NOW });

      expect([on, off, gone, fresh].map(({ init }) => init.mock.calls.length)).toEqual([1, 0, 0, 0]);
      expect([on, off, gone, fresh].map(({ table }) => tableExists(table))).toEqual([true, false, false, false]);
      expect(record.getAddonLoadResults()).toEqual([on.result, off.result, gone.result, fresh.result]);
    });

    it("fails an enabled add-on whose tables cannot be created as table-init-failed, warns once, keeps its recorded state, and still creates the tables of the enabled add-on beside it", async () => {
      const broken = withTable("broken", randomUUID(), (table) => {
        dedup.getDb().exec(`CREATE TABLE ${table} (id TEXT)`);
        throw new Error("the settings table has no version column");
      });
      const healthy = withTable("healthy", randomUUID());
      const brokenRow = seedRow(broken.result.manifest.id, "broken", "enabled");
      seedRow(healthy.result.manifest.id, "healthy", "enabled");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      await record.loadAndRecordAddons({ load: async () => [broken.result, healthy.result], now: () => NOW });

      const error = `table settings (${broken.table}): its init failed (the settings table has no version column)`;
      expect(record.getAddonLoadResults()).toEqual([
        { name: "broken", state: "failed", code: "table-init-failed", error, id: broken.result.manifest.id },
        healthy.result,
      ]);
      expect(warn.mock.calls).toEqual([[`[addons] broken failed to load (table-init-failed): ${error}`]]);
      expect(record.getAddonRecord(broken.result.manifest.id)).toEqual({ ...brokenRow, lastSeenAt: NOW });
      expect([tableExists(broken.table), tableExists(healthy.table)]).toEqual([false, true]);
      expect(record.contributingAddons().map((result) => result.name)).toEqual(["healthy"]);
    });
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
