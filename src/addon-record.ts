/**
 * The orchestrator's record of each add-on that has loaded, by its id, and of what each add-on owns.
 * It outlives the add-on's folder, so an uninstall can still drop what the add-on owned after its code is gone.
 */

import { loadAddons, type AddonLoadResult } from "./addon-loader.js";
import { getDb } from "./dedup.js";

/** A new add-on starts `disabled`, and only an admin's action changes its state. */
export type AddonState = "disabled" | "enabled" | "uninstalled";

export interface AddonRecord {
  id: string;
  name: string;
  state: AddonState;
  firstSeenAt: number;
  lastSeenAt: number;
  stateChangedAt: number | null;
  stateChangedBy: string | null;
}

let loadResults: readonly AddonLoadResult[] = [];

export function initAddonRecordTables(): void {
  // No CHECK on state or kind, since widening a CHECK list later rebuilds the table: this module writes only the values its types allow.
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS addons (
      id               TEXT PRIMARY KEY,
      name             TEXT NOT NULL,
      state            TEXT NOT NULL,
      first_seen_at    INTEGER NOT NULL,
      last_seen_at     INTEGER NOT NULL,
      state_changed_at INTEGER,
      state_changed_by TEXT
    );
    CREATE TABLE IF NOT EXISTS addons_owned (
      addon_id   TEXT NOT NULL,
      kind       TEXT NOT NULL,
      name       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (addon_id, kind, name)
    );
  `);
}

/** Every column, named as `AddonRecord`'s fields, for the reads that return whole records. */
const SELECT_RECORDS = `SELECT id, name, state, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt,
  state_changed_at AS stateChangedAt, state_changed_by AS stateChangedBy FROM addons`;

/** Every recorded add-on, uninstalled ones included. */
export function listAddonRecords(): AddonRecord[] {
  return getDb().prepare(`${SELECT_RECORDS} ORDER BY name, id`).all() as AddonRecord[];
}

/** The recorded add-on with this id, an uninstalled one included, or `undefined` when none with it has loaded. */
export function getAddonRecord(id: string): AddonRecord | undefined {
  return getDb().prepare(`${SELECT_RECORDS} WHERE id = ?`).get(id) as AddonRecord | undefined;
}

/** Whether a recorded add-on may run its tools and show them: only while it is `enabled`, and never with no record. */
export function isAddonEnabled(record: AddonRecord | null | undefined): boolean {
  return record?.state === "enabled";
}

/**
 * Records each add-on that loaded: a new one as `disabled`, and a known one by the time it was seen, its state kept.
 * Returns the results with a failure in place of each add-on it refuses: `renamed` when the add-on's own row holds another name and is not uninstalled,
 * and `name-in-use` when another add-on's row that is not uninstalled holds its name.
 * An add-on that failed to load, or whose folder is gone, leaves its row as it was.
 */
export function recordFoundAddons(results: readonly AddonLoadResult[], now: number): AddonLoadResult[] {
  const db = getDb();
  return db.transaction(() => {
    const before = db.prepare("SELECT id, name, state FROM addons").all() as Pick<AddonRecord, "id" | "name" | "state">[];
    const insert = db.prepare("INSERT INTO addons (id, name, state, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)");
    const seen = db.prepare("UPDATE addons SET name = ?, last_seen_at = ? WHERE id = ?");
    return results.map((result): AddonLoadResult => {
      if (result.state !== "loaded") return result;
      const { id } = result.manifest;
      const recorded = before.find((row) => row.id === id);
      // A rename waits for an admin, since everything the add-on owns is named under its recorded name. An uninstalled add-on owns nothing.
      if (recorded !== undefined && recorded.name !== result.name && recorded.state !== "uninstalled") {
        return { name: result.name, state: "failed", code: "renamed", error: `it is add-on ${id}, recorded under the name "${recorded.name}", and it loads under its new name once its rename is confirmed`, id };
      }
      const namesake = before.find((row) => row.id !== id && row.name === result.name && row.state !== "uninstalled");
      if (namesake !== undefined) {
        return { name: result.name, state: "failed", code: "name-in-use", error: `its name is in use by add-on ${namesake.id}, which is ${namesake.state}`, id };
      }
      if (recorded !== undefined) seen.run(result.name, now, id);
      else insert.run(id, result.name, "disabled" satisfies AddonState, now, now);
      return result;
    });
  })();
}

/** This process's load results, as recorded at startup, and empty before startup has loaded them. */
export function getAddonLoadResults(): readonly AddonLoadResult[] {
  return loadResults;
}

/**
 * The add-ons whose tools and other contributions this process registers: each one that loaded and is recorded as `disabled` or `enabled`.
 * A disabled add-on contributes, so enabling it needs no restart. An uninstalled one contributes nothing, even when its folder loads again.
 */
export function contributingAddons(): Extract<AddonLoadResult, { state: "loaded" }>[] {
  const contributing = new Set(listAddonRecords().filter((row) => row.state === "disabled" || row.state === "enabled").map((row) => row.id));
  return loadResults.filter((result): result is Extract<AddonLoadResult, { state: "loaded" }> => result.state === "loaded" && contributing.has(result.manifest.id));
}

/** Loads the add-ons, records them, and logs one line per add-on that fails. It never throws for an add-on's own fault. */
export async function loadAndRecordAddons(deps: { load?: () => Promise<AddonLoadResult[]>; now?: () => number } = {}): Promise<void> {
  const found = await (deps.load ?? loadAddons)();
  loadResults = recordFoundAddons(found, (deps.now ?? Date.now)());
  // Every line break is written as `\n`, so a warning stays one line, tied to its add-on by the prefix. The result keeps the error as it was.
  const oneLine = (text: string): string => text.replace(/\r\n|\r|\n/g, "\\n");
  for (const result of loadResults) {
    if (result.state === "failed") console.warn(`[addons] ${result.name} failed to load (${result.code}): ${oneLine(result.error)}`);
  }
}
