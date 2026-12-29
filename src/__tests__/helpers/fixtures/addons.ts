import type Database from "better-sqlite3";
import type { AddonLoadResult, AddonManifest, LoadAddonsOptions } from "../../../addon-loader.js";
import type { AddonRecord, AddonState } from "../../../addon-record.js";

/**
 * The result the loader gives for a manifest that loads, built as startup's loader builds it: each tool it declares with `buildAddonTool`, and its services, when it declares any, with `buildEndpointHandler`, beside their names.
 * The services are built and named from copies, each name read once, as the loader's parse copies them, so a getter on the manifest answers its later reads alone, and a name that is not enumerable is kept.
 * A manifest that declares tools needs `buildAddonTool`, which a test passes from the tools module, and one that declares services needs `buildEndpointHandler`.
 */
export function loadedAddon(manifest: AddonManifest, builders: Pick<LoadAddonsOptions, "buildAddonTool" | "buildEndpointHandler"> = {}): Extract<AddonLoadResult, { state: "loaded" }> {
  const buildTool = builders.buildAddonTool ?? ((): never => {
    throw new Error(`loadedAddon: ${manifest.name} declares tools, so it needs the tools module's buildAddonTool`);
  });
  const toolHandlers = Object.fromEntries(Object.entries(manifest.tools ?? {}).map(([name, declared]) => [name, buildTool(manifest.id, declared)]));
  const services = manifest.services ?? [];
  if (services.length === 0) return { name: manifest.name, state: "loaded", manifest, toolHandlers };
  if (builders.buildEndpointHandler === undefined) throw new Error(`loadedAddon: ${manifest.name} declares services, so it needs an endpoint builder`);
  const copies = services.map((service) => {
    const { name, ...rest } = service as { name: string };
    return { ...rest, name };
  });
  return { name: manifest.name, state: "loaded", manifest, toolHandlers, endpointHandler: builders.buildEndpointHandler(copies), serviceNames: copies.map((copy) => copy.name) };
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
