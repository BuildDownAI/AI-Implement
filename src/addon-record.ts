/**
 * The orchestrator's record of each add-on that has loaded, by its id, and of what each add-on owns.
 * It outlives the add-on's folder, so an uninstall can still drop what the add-on owned after its code is gone.
 */

import { randomUUID } from "node:crypto";
import { addonTableNamePattern, addonTablePrefix, errorText, failed, type AddonLoadResult } from "./addon-loader.js";
import { getDb } from "./dedup.js";
import type { IdleRemovalResult, RegisteredDeployment, RestateForcedRegisterResult, RestateRegisterResult } from "./restate-admin-answers.js";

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
      // A rename waits for an admin, since the Restate services the add-on owns are named under its recorded name. An uninstalled add-on owns nothing.
      if (recorded !== undefined && recorded.name !== result.name && recorded.state !== "uninstalled") {
        return failed(result.name, "renamed", `it is add-on ${id}, recorded under the name "${recorded.name}", and it loads under its new name once its rename is confirmed`, id);
      }
      const namesake = before.find((row) => row.id !== id && row.name === result.name && row.state !== "uninstalled");
      if (namesake !== undefined) {
        return failed(result.name, "name-in-use", `its name is in use by add-on ${namesake.id}, which is ${namesake.state}`, id);
      }
      if (recorded !== undefined) seen.run(result.name, now, id);
      else insert.run(id, result.name, "disabled" satisfies AddonState, now, now);
      return result;
    });
  })();
}

/** One row of `sqlite_master`, or of its temporary twin: a table, index, trigger or view, with the table it belongs to. */
interface SchemaObject {
  schema: "main" | "temp";
  type: string;
  name: string;
  tableName: string;
  sql: string | null;
}

/**
 * Every schema object by its schema, type and name, temporary ones included, leaving out SQLite's own (`sqlite_sequence`, an automatic index), which only follow from a table's definition.
 * An automatic index comes and goes with its table's constraints, so a change to it is a change to its table, which the comparison already sees.
 */
function schemaObjects(db: ReturnType<typeof getDb>): Map<string, SchemaObject> {
  const rows = db.prepare(`
    SELECT 'main' AS schema, type, name, tbl_name AS tableName, sql FROM main.sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
    UNION ALL
    SELECT 'temp' AS schema, type, name, tbl_name AS tableName, sql FROM temp.sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
  `).all() as SchemaObject[];
  return new Map(rows.map((row) => [`${row.schema} ${row.type} ${row.name}`, row]));
}

/**
 * What an add-on's inits did to the schema that they may not, each as `<object>: <what>`.
 * The add-on owns its declared tables and the indexes on them, named with its prefix, and an object that differs is judged both as it was and as it is now, so an index moved onto another table is caught.
 * A trigger or a temporary object is refused outright: SQLite records nothing of what a trigger's body reads, so one could block another table's rebuild, and a temporary object outlives the init on the process's one handle, where it can stand in for a built-in table.
 */
function schemaFaults(before: ReadonlyMap<string, SchemaObject>, after: ReadonlyMap<string, SchemaObject>, declared: ReadonlySet<string>, addonId: string, label: (table: string) => string): string[] {
  const namePattern = addonTableNamePattern(addonId);
  const owned = (object: SchemaObject): boolean => object.schema === "main" && declared.has(object.tableName);
  const describe = (object: SchemaObject): string => {
    const temporary = object.schema === "temp" ? "temporary " : "";
    if (object.type === "table") return `${temporary}${label(object.name)}`;
    if (object.type === "index" || object.type === "trigger") return `${temporary}${object.type} ${object.name} on ${label(object.tableName)}`;
    return `${temporary}${object.type} ${object.name}`;
  };
  /** Why an object the inits left in place may not stay there, or `null` when it may. */
  const refused = (object: SchemaObject): string | null => {
    if (object.schema === "temp") return "an init left it, and an init may leave no temporary object";
    if (object.type === "trigger") return "an init created it, and an add-on may not create a trigger";
    if (object.type !== "index") return object.type === "table" && declared.has(object.name) ? null : "an init created it, and the manifest does not declare it";
    if (!owned(object)) return "an init created it on a table the add-on does not own";
    return namePattern.test(object.name) ? null : `its name is not ${addonTablePrefix(addonId)} followed by lowercase letters, digits and underscores`;
  };
  const faults: string[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(key);
    const current = after.get(key);
    if (previous !== undefined && current !== undefined && current.sql === previous.sql && current.tableName === previous.tableName) continue;
    if (previous !== undefined && !owned(previous)) {
      faults.push(`${describe(previous)}: an init ${current === undefined ? "dropped" : "changed"} it, and the add-on does not own it`);
    } else if (current !== undefined) {
      const fault = refused(current);
      if (fault !== null) faults.push(`${describe(current)}: ${fault}`);
    }
  }
  for (const table of declared) {
    if (!after.has(`main table ${table}`)) faults.push(`${label(table)}: no init created it`);
  }
  return faults;
}

/**
 * What an add-on's declared tables do with foreign keys that they may not, each as `<table>: <what>`, read as pragma statements on `main`, where no temporary table can stand in.
 * SQLite enforces foreign keys here: a reference may reach only the add-on's own tables, since one into a built-in table changes how the core's writes to it behave, and a broken row is caught before the commit, where its table can still be named.
 */
function foreignKeyFaults(db: ReturnType<typeof getDb>, tables: readonly string[], label: (table: string) => string): string[] {
  const own = new Set(tables);
  const faults: string[] = [];
  for (const table of tables) {
    const quoted = `"${table.replace(/"/g, '""')}"`;
    try {
      const targets = new Set((db.prepare(`PRAGMA main.foreign_key_list(${quoted})`).all() as { table: string }[]).map((row) => row.table));
      // SQLite folds only ASCII case when it matches a table's name.
      const foreign = [...targets].filter((target) => !own.has(target.replace(/[A-Z]/g, (letter) => letter.toLowerCase())));
      if (foreign.length > 0) {
        faults.push(`${label(table)}: it references ${foreign.join(", ")}, and a table may reference only its add-on's own tables`);
        continue;
      }
      const broken = db.prepare(`PRAGMA main.foreign_key_check(${quoted})`).all().length;
      if (broken > 0) faults.push(`${label(table)}: ${broken} of its rows break a foreign key`);
    } catch (err) {
      // A reference to a column that is not unique fails the check itself.
      faults.push(`${label(table)}: its foreign keys cannot be checked (${errorText(err)})`);
    }
  }
  return faults;
}

/** Why an add-on's table inits failed, thrown inside their transaction so the transaction rolls back. */
class TableInitFault extends Error {}

/**
 * Creates a loaded add-on's tables, in one transaction: runs its table inits in the manifest's order, checks what they did to the schema, and records its tables and services as what it owns, so ownership is written in one place.
 * Returns why it failed, with the schema and the add-on's owned rows as they were, or `null` once its tables are in place.
 * Running it again changes nothing an earlier run did, and an owned row keeps the time it was first written.
 * An init runs to its end inside the transaction: one that returns a promise, or ends the transaction, fails, and what it ran outside any transaction stays. One that never returns holds the thread, as a built-in init would.
 */
export function initAddonTables(addon: Extract<AddonLoadResult, { state: "loaded" }>, now: number): string | null {
  const { manifest } = addon;
  const declared = manifest.tables ?? {};
  const prefix = addonTablePrefix(manifest.id);
  // A table is shown by its own part first, so an operator reads `settings`, with the full name beside it to find it by.
  const label = (table: string): string => table.startsWith(prefix) ? `table ${table.slice(prefix.length)} (${table})` : `table ${table}`;
  const db = getDb();
  // A savepoint whose name only this call knows, so an init that ends the transaction, even one that then begins another, leaves none of that name to release.
  const guard = `addon_table_init_${randomUUID().replace(/-/g, "")}`;
  try {
    db.transaction(() => {
      const before = schemaObjects(db);
      db.exec(`SAVEPOINT ${guard}`);
      for (const [table, init] of Object.entries(declared)) {
        let returned: unknown;
        let then: unknown;
        try {
          returned = (init as () => unknown)();
          // Read here, so a `then` that throws when read fails its add-on as its init's own error.
          then = (returned as { then?: unknown } | null | undefined)?.then;
        } catch (err) {
          throw new TableInitFault(`${label(table)}: its init failed (${errorText(err)})`);
        }
        // Its rejection is handled before any check can fail the add-on, so a later rejection never ends the process, and a native promise's through `Promise.prototype.then`, which never reads the promise's own `then`.
        if (typeof then === "function") {
          try {
            if (returned instanceof Promise) Promise.prototype.then.call(returned, undefined, () => {});
            else Promise.resolve(returned).catch(() => {});
          } catch (err) {
            throw new TableInitFault(`${label(table)}: its init returned a promise whose rejection cannot be handled (${errorText(err)})`);
          }
        }
        // The guard is gone once an init has ended the transaction, whose commit below would then throw past the add-on.
        try {
          db.exec(`RELEASE ${guard}`);
        } catch {
          throw new TableInitFault(`${label(table)}: its init ended the transaction, so what it ran after that is outside the check`);
        }
        if (typeof then === "function") throw new TableInitFault(`${label(table)}: its init returned a promise, and an init must finish before it returns`);
        db.exec(`SAVEPOINT ${guard}`);
      }
      db.exec(`RELEASE ${guard}`);
      const after = schemaObjects(db);
      const tables = Object.keys(declared);
      const faults = [
        ...schemaFaults(before, after, new Set(tables), manifest.id, label),
        ...foreignKeyFaults(db, tables.filter((table) => after.has(`main table ${table}`)), label),
      ];
      if (faults.length > 0) throw new TableInitFault(faults.join("; "));
      const own = db.prepare("INSERT OR IGNORE INTO addons_owned (addon_id, kind, name, created_at) VALUES (?, ?, ?, ?)");
      for (const table of tables) own.run(manifest.id, "table", table, now);
      for (const service of addon.serviceNames ?? []) own.run(manifest.id, "restate-service", service, now);
    })();
  } catch (err) {
    if (err instanceof TableInitFault) return err.message;
    // Only the add-on's statements can break a foreign key in this transaction, so a commit refused for one, as a rebuild under a deferred key meets, is its fault.
    if ((err as { code?: unknown } | null)?.code === "SQLITE_CONSTRAINT_FOREIGNKEY") return `SQLite refused the commit of its tables, since a foreign key is broken (${errorText(err)})`;
    throw err;
  }
  return null;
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

/** The add-ons' endpoints as the endpoint server mounts them: each handler under the prefix at its add-on's id. */
export interface AddonEndpoints {
  prefix: string;
  handlers: ReadonlyMap<string, unknown>;
}

export interface AddonDeploymentDeps<Server> {
  /** Starts the endpoint server with the add-ons' endpoints mounted; the server reads the handlers on every request. */
  start: (addonEndpoints: AddonEndpoints) => Promise<Server>;
  /** Registers the deployment at the path, declining while its services changed and invocations are open on its old deployment. */
  register: (path: string) => Promise<RestateRegisterResult>;
  /** Registers the deployment at the path by force, parking the open invocations of handlers its new version removed. */
  registerByForce: (path: string) => Promise<RestateForcedRegisterResult>;
  /** How long a declining add-on keeps trying before it registers by force; its retries are spread evenly across it. */
  boundMs: number;
  /** The deployments registered under the prefix on the endpoint server, each with its path. */
  deploymentsUnder: (prefix: string) => Promise<readonly RegisteredDeployment[]>;
  /** Removes the deployment when no invocation is open on it, or keeps it and says how many are open, `null` when they could not be counted. */
  removeIfIdle: (deployment: RegisteredDeployment) => Promise<IdleRemovalResult>;
}

/** How many times a declining add-on retries within its bound before it registers by force. */
export const ADDON_DRAIN_RETRIES = 5;

/** The path under which every add-on's deployment is served, each at its id. */
export const ADDON_DEPLOYMENT_PREFIX = "/addons";

/** The path an add-on's deployment is served and registered at, keyed by its id, so an add-on that reuses an uninstalled one's name never registers over its leftover deployment. */
export function addonDeploymentPath(id: string): string {
  return `${ADDON_DEPLOYMENT_PREFIX}/${id}`;
}

/** Writes a line break as `\n`, so a warning stays one line, tied to its add-on by the prefix. */
function oneLine(text: string): string {
  return text.replace(/\r\n|\r|\n/g, "\\n");
}

/** An unreferenced timer, so a drain still waiting never holds the process open. */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/**
 * Starts the endpoint server with each contributing add-on's endpoint mounted, and registers each add-on's deployment, side by side, before startup builds the tool service.
 * A refused registration fails that add-on alone: its result is replaced and its endpoint withdrawn, so it contributes nothing more, and the others carry on.
 * A declining add-on keeps contributing, since its new code already serves at its address, and retries until the bound, then registers by force.
 * Once the registrations have settled, it removes each leftover deployment under the prefix that no add-on is served at now.
 * The wait and the removal run on after this returns, so boot never waits on an add-on's own drain or on a leftover.
 */
export async function serveAndRegisterAddons<Server>(deps: AddonDeploymentDeps<Server>): Promise<Server> {
  const withServices = contributingAddons().filter((result) => result.endpointHandler !== undefined);
  const handlers = new Map(withServices.map((result) => [result.manifest.id, result.endpointHandler] as const));
  const server = await deps.start({ prefix: ADDON_DEPLOYMENT_PREFIX, handlers });
  const settled = await Promise.allSettled(withServices.map(async (result) => deps.register(addonDeploymentPath(result.manifest.id))));
  withServices.forEach((result, index) => {
    const registration = settled[index];
    const answer: RestateRegisterResult = registration.status === "fulfilled"
      ? registration.value
      : { outcome: "unreachable", detail: errorText(registration.reason) };
    if (answer.outcome === "unreachable") {
      const error = `its services could not be registered as a Restate deployment (${answer.detail ?? "the admin API did not answer"})`;
      const refused = failed(result.name, "invalid-manifest", error, result.manifest.id);
      loadResults = loadResults.map((current) => current === result ? refused : current);
      handlers.delete(result.manifest.id);
      warnLoadFailure(refused);
    } else if (answer.outcome === "declined-conflict") {
      console.warn(`[addons] ${result.name}'s deployment waits for its open invocations (${oneLine(answer.detail ?? "open invocations on its old deployment")}), retrying every ${deps.boundMs / ADDON_DRAIN_RETRIES / 1000} s and registering by force after ${deps.boundMs / 60_000} min`);
      void drainThenForce(result.name, addonDeploymentPath(result.manifest.id), deps);
    }
  });
  void removeLeftoverDeployments(new Set([...handlers.keys()].map(addonDeploymentPath)), deps);
  return server;
}

/**
 * Removes each deployment under the prefix that is not at a served add-on's path: an uninstalled add-on's, one whose folder is gone, one that failed to load or was refused, or one that no longer declares services.
 * One with invocations still open on it is kept and named, since removing it would strand them. A removal keeps its objects' state, so an add-on that comes back at its path finds its state again.
 * It never throws, and only logs, since boot has moved on.
 */
async function removeLeftoverDeployments(servedPaths: ReadonlySet<string>, deps: AddonDeploymentDeps<unknown>): Promise<void> {
  let leftovers: readonly RegisteredDeployment[];
  try {
    leftovers = (await deps.deploymentsUnder(ADDON_DEPLOYMENT_PREFIX)).filter((deployment) => !servedPaths.has(deployment.path));
  } catch (err) {
    console.warn(`[addons] leftover deployments could not be listed: ${oneLine(errorText(err))}`);
    return;
  }
  const settled = await Promise.allSettled(leftovers.map((deployment) => deps.removeIfIdle(deployment)));
  leftovers.forEach((deployment, index) => {
    const label = leftoverLabel(deployment.path);
    const removal = settled[index];
    if (removal.status === "rejected") {
      console.warn(`[addons] ${label}'s leftover deployment could not be removed: ${oneLine(errorText(removal.reason))}`);
    } else if (removal.value.removed) {
      console.warn(`[addons] removed ${label}'s leftover deployment, since no add-on is served at it now and no invocation is open on it`);
    } else if (removal.value.openInvocations === null) {
      console.warn(`[addons] kept ${label}'s leftover deployment, since the invocations open on it could not be counted. The next boot tries again`);
    } else {
      console.warn(`[addons] kept ${label}'s leftover deployment, since ${removal.value.openInvocations} invocation(s) are still open on it. An admin can kill them, and the next boot removes it once none are`);
    }
  });
}

/** Names a leftover deployment by its add-on's recorded name and id, or by its id alone when no add-on with that id was recorded. */
function leftoverLabel(path: string): string {
  const id = path.slice(ADDON_DEPLOYMENT_PREFIX.length + 1);
  try {
    const recorded = getAddonRecord(id);
    return recorded === undefined ? `add-on ${id}` : `${recorded.name} (${id})`;
  } catch {
    // Nothing awaits the cleanup, so a record it cannot read names the deployment by its id rather than throwing.
    return `add-on ${id}`;
  }
}

/** Retries a declining add-on's registration until the bound, then registers it by force. It never throws, and only logs, since boot has moved on. */
async function drainThenForce(name: string, path: string, deps: AddonDeploymentDeps<unknown>): Promise<void> {
  try {
    const startedAt = Date.now();
    for (let retry = 1; retry <= ADDON_DRAIN_RETRIES; retry += 1) {
      // Each retry is due at its share of the bound from the drain's start, however long the attempts before it took, so the force comes at the bound.
      await wait(Math.max(0, startedAt + (deps.boundMs / ADDON_DRAIN_RETRIES) * retry - Date.now()));
      const retried = await deps.register(path);
      if (retried.outcome === "unreachable") {
        console.warn(`[addons] ${name}'s deployment was refused while it waited: ${oneLine(retried.detail ?? "the admin API did not answer")}`);
        return;
      }
      if (retried.outcome !== "declined-conflict") {
        console.warn(`[addons] ${name}'s deployment registered once its open invocations finished`);
        return;
      }
    }
    const forced = await deps.registerByForce(path);
    console.warn(forced.registered
      ? `[addons] ${name}'s deployment registered by force after ${deps.boundMs / 60_000} min. Invocations of handlers it no longer has stay parked until an admin kills them or the handlers return`
      : `[addons] ${name}'s deployment could not be registered by force: ${oneLine(forced.detail)}`);
  } catch (err) {
    console.warn(`[addons] ${name}'s deployment could not be registered: ${oneLine(errorText(err))}`);
  }
}

/**
 * Loads the add-ons with `load`, records them, creates each enabled add-on's tables, and logs one line per add-on that fails. It never throws for an add-on's own fault.
 * An enabled add-on whose tables cannot be created fails as `table-init-failed` with its recorded state kept, so it contributes nothing this run and its inits run again at the next start.
 * A disabled add-on's tables wait until an admin enables it, so a new add-on creates nothing on its own.
 * `load` has no default: the loader needs startup's builders and the tool doors' names to load an add-on that has tools or services.
 */
export async function loadAndRecordAddons(deps: { load: () => Promise<AddonLoadResult[]>; now?: () => number }): Promise<void> {
  const found = await deps.load();
  const now = (deps.now ?? Date.now)();
  loadResults = recordFoundAddons(found, now).map((result) => {
    if (result.state !== "loaded" || !isAddonEnabled(getAddonRecord(result.manifest.id))) return result;
    const fault = initAddonTables(result, now);
    return fault === null ? result : failed(result.name, "table-init-failed", fault, result.manifest.id);
  });
  for (const result of loadResults) {
    if (result.state === "failed") warnLoadFailure(result);
  }
}

/** The one line an add-on that fails logs, at its load or its registration. The warning is one line, and the result keeps the error as it was. */
function warnLoadFailure(result: Extract<AddonLoadResult, { state: "failed" }>): void {
  console.warn(`[addons] ${result.name} failed to load (${result.code}): ${oneLine(result.error)}`);
}
