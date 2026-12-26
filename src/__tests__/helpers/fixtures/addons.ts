import type Database from "better-sqlite3";
import type { AddonLoadResult, AddonManifest, LoadAddonsOptions } from "../../../addon-loader.js";
import type { AddonRecord, AddonState } from "../../../addon-record.js";

/**
 * The result the loader gives for a manifest that loads: each tool it declares built with `build`, as startup's loader builds it with `buildAddonTool`.
 * A manifest that declares tools needs `build`, which a test passes from the tools module.
 */
export function loadedAddon(manifest: AddonManifest, build?: NonNullable<LoadAddonsOptions["buildAddonTool"]>): Extract<AddonLoadResult, { state: "loaded" }> {
  const builder = build ?? ((): never => {
    throw new Error(`loadedAddon: ${manifest.name} declares tools, so it needs the tools module's buildAddonTool`);
  });
  const toolHandlers = Object.fromEntries(Object.entries(manifest.tools ?? {}).map(([name, declared]) => [name, builder(manifest.id, declared)]));
  return { name: manifest.name, state: "loaded", manifest, toolHandlers };
}

/** When a seeded row was first and last seen, and when an admin's action changed it. */
export const ADDON_SEEN_AT = 1_000;
/** Who changed a seeded row's state, when its state is not `disabled`. */
export const ADDON_STATE_CHANGED_BY = "admin@example.com";

/**
 * Writes an `addons` row as startup leaves it, or, when its state is not `disabled`, as an admin's action left it after that, and returns the record `getAddonRecord` reads back.
 * The state may be one no change has written yet, which the table's missing CHECK allows a hand-edited row to hold.
 */
export function seedAddonRecord(db: Database.Database, id: string, name: string, state: AddonState | (string & {})): AddonRecord {
  const changed = state === "disabled" ? { at: null, by: null } : { at: ADDON_SEEN_AT, by: ADDON_STATE_CHANGED_BY };
  db.prepare("INSERT INTO addons (id, name, state, first_seen_at, last_seen_at, state_changed_at, state_changed_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, name, state, ADDON_SEEN_AT, ADDON_SEEN_AT, changed.at, changed.by);
  // The record as the table holds it, so a state no change has written is returned as written.
  return { id, name, state: state as AddonState, firstSeenAt: ADDON_SEEN_AT, lastSeenAt: ADDON_SEEN_AT, stateChangedAt: changed.at, stateChangedBy: changed.by };
}
