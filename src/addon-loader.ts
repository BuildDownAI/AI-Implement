import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";

/**
 * Strict, so a misspelled field fails the load instead of being dropped.
 * A name has no hyphen and no underscore: `<name>_<tool>` must be a valid tool name, and a tool's add-on is the part before its first underscore.
 */
export const AddonManifestSchema = z.object({
  /** The add-on's identity: a lowercase UUID, written once when the add-on is created and never changed. */
  id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "must be a lowercase UUID"),
  /** The machine name: equal to the add-on's folder name, and the prefix of the names its tools and services are called by, while its tables are named by its id. */
  name: z.string().regex(/^[a-z][a-z0-9]{0,31}$/, "must start with a lowercase letter and hold only lowercase letters and digits, at most 32"),
  /** The name an operator sees. */
  title: z.string().min(1),
  /** What enabling the add-on does, in one or two sentences for an operator. */
  description: z.string().min(1),
  /** The orchestrator major version the add-on was built for. */
  orchestratorMajor: z.number().int().nonnegative(),
  /** The add-on's tools by their full names, each declared with `addonTool()`, which the host builds as the add-on loads. */
  tools: z.record(z.string(), z.unknown()).optional(),
  /** The add-on's Restate services, objects and workflows, each named after the add-on (`addonReleaseGate`), which the host builds into an endpoint of their own as the add-on loads. */
  services: z.array(z.unknown()).optional(),
  /** The add-on's tables by their full names, each built with `addonTableName`, with the init function that creates it, which the add-on record runs (`initAddonTables`). */
  tables: z.record(z.string(), z.unknown()).optional(),
}).strict();

/** The schema is the manifest's one definition, so a field added to it is added here too. */
export type AddonManifest = z.infer<typeof AddonManifestSchema>;

/** `name-in-use`, `renamed` and `table-init-failed` are set by the add-on record at startup, never by the loader. */
export type AddonLoadFailure = "no-entry" | "import-failed" | "invalid-manifest" | "name-mismatch" | "duplicate-id" | "wrong-major" | "tool-conflict" | "name-in-use" | "renamed" | "table-init-failed";

/**
 * `name` is the name of the add-on's folder, known even when its manifest cannot be read.
 * A loaded result's `toolHandlers` are its tools as the host built them, by their full names.
 * Its `endpointHandler`, given when it declares services, is the Restate endpoint handler the host built from those services alone, which serves them.
 * Its `serviceNames`, given with it, are the names those services are registered under, read once from the copies the endpoint was built from, where its `manifest.services` keeps the objects as declared.
 * A failed result's `id` is the manifest's, given whenever its manifest was read, so the add-on record can be matched to it.
 */
export type AddonLoadResult =
  | { name: string; state: "loaded"; manifest: AddonManifest; toolHandlers: Readonly<Record<string, unknown>>; endpointHandler?: unknown; serviceNames?: readonly string[] }
  | { name: string; state: "failed"; code: AddonLoadFailure; error: string; id?: string };

export interface LoadAddonsOptions {
  /** The folder that holds one folder per add-on. */
  root?: string;
  /** The running orchestrator's version, whose major an add-on must match. */
  orchestratorVersion?: string;
  /** Imports a `file://` URL and returns the module. */
  importFn?: (url: string) => Promise<unknown>;
  /** How long one add-on's import may wait, counting only time the thread is free, before it fails. */
  importTimeLimitMs?: number;
  /**
   * Whether the tool doors already answer a tool name. The caller builds it from the doors' own rules, which the loader cannot import.
   * Without it, an add-on that has tools fails, since its names cannot be checked.
   */
  isReservedToolName?: (name: string) => boolean;
  /**
   * Builds a tool an add-on declares, with the add-on's id. The caller passes the tools module's own builder, which the loader cannot import.
   * Without it, an add-on that has tools fails, since its tools cannot be built.
   */
  buildAddonTool?: (addonId: string, declared: unknown) => unknown;
  /**
   * Builds one add-on's services into a Restate endpoint handler of their own. The caller passes the endpoint's builder with the orchestrator's request identity keys, which the loader cannot import.
   * Without it, an add-on that has services fails, since its services cannot be built.
   */
  buildEndpointHandler?: (services: readonly unknown[]) => unknown;
}

/** Long enough for any real import, and short enough that a hung add-on fails instead of stalling startup. */
export const ADDON_IMPORT_TIME_LIMIT_MS = 30_000;

// `src/addons/` under tsx, and `dist/addons/` in the image.
const DEFAULT_ROOT = fileURLToPath(new URL("./addons/", import.meta.url));

// The package root's package.json, which the image copies beside `dist/`.
function packageVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
  if (typeof pkg.version !== "string") throw new Error("package.json has no version");
  return pkg.version;
}

function majorOf(version: string): number {
  const major = Number.parseInt(version, 10);
  if (!Number.isSafeInteger(major)) throw new Error(`orchestrator version "${version}" has no major`);
  return major;
}

/** A failed load result, carrying the add-on's id once its manifest was read. The add-on record builds the failures it sets with it too. */
export function failed(name: string, code: AddonLoadFailure, error: string, id?: string): Extract<AddonLoadResult, { state: "failed" }> {
  return id === undefined ? { name, state: "failed", code, error } : { name, state: "failed", code, error, id };
}

/** The text of a thrown value, whatever was thrown: `String()` itself throws on an object with no prototype. The add-on record reads an add-on's own throws with it too. */
export function errorText(err: unknown): string {
  try {
    return String(err instanceof Error ? err.message : err);
  } catch {
    return "it threw a value with no text form";
  }
}

/**
 * Rejects once `work` has waited `ms` of time the thread was free, and stops counting when `work` settles.
 * The limit is counted in firings of an interval a thirtieth of it long, rounded up to a whole millisecond, so a limit that is not a multiple of 30 ms ends within one tick after it.
 * Node fires an overdue repeating timer once, however many periods it missed, so time another module's evaluation held the thread costs an add-on waiting beside it at most one tick.
 * The timer is left referenced: a hung import holds nothing open itself, so an unreferenced timer would let Node exit before the limit fired.
 * Node cannot stop a module's evaluation, so an import given up on keeps running, and nothing reads its result.
 */
function withinTimeLimit<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  const tickMs = Math.max(1, Math.ceil(ms / 30));
  return new Promise<T>((resolve, reject) => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
      if (ticks * tickMs >= ms) {
        clearInterval(timer);
        reject(new Error(message));
      }
    }, tickMs);
    work.then(
      (value) => {
        clearInterval(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearInterval(timer);
        reject(err);
      },
    );
  });
}

/** A parse's faults as one message, each as `field: message`. Zod keeps a record key's own fault one level down in its issue, so it is read from there. */
function faultText(issues: readonly z.core.$ZodIssue[]): string {
  return issues.map((issue) => {
    const field = issue.path.map(String).join(".") || "manifest";
    const message = issue.code === "invalid_key" ? issue.issues.map((inner) => inner.message).join(", ") : issue.message;
    return `${field}: ${message}`;
  }).join("; ");
}

/**
 * The prefix of every table an add-on declares: `addon_`, its id without the hyphens an unquoted SQL name cannot hold, and `_`.
 * The id never changes with a rename and is never another add-on's, so a table is its add-on's by its name alone.
 */
export function addonTablePrefix(addonId: string): string {
  return `addon_${addonId.replace(/-/g, "")}_`;
}

/** The full name of one of an add-on's tables, as its manifest's `tables` declares it and its own statements use it. */
export function addonTableName(addonId: string, table: string): string {
  return `${addonTablePrefix(addonId)}${table}`;
}

/** What every name an add-on gives its schema matches: its table prefix, then lowercase letters, digits and underscores, as `addonTableName` builds it. The add-on record holds an init's indexes and triggers to it too. */
export function addonTableNamePattern(addonId: string): RegExp {
  return new RegExp(`^${addonTablePrefix(addonId)}[a-z0-9_]+$`);
}

/**
 * A manifest's contributions, each held to a rule that names the add-on, so the schema is built for each manifest after the base parse, which keeps the id on its faults.
 * One parse reads every part, so faults in a manifest's tools, services and tables are reported together.
 * The add-on's name holds only lowercase letters and digits by then, and its id only hex digits and hyphens, so each is safe inside a pattern, and each name a part gives can only be its own add-on's.
 */
function contributionsSchema(manifest: AddonManifest) {
  const { name } = manifest;
  const servicePrefix = `addon${name.charAt(0).toUpperCase()}${name.slice(1)}`;
  const tablePrefix = addonTablePrefix(manifest.id);
  return z.object({
    /** Each named after its add-on, at most 64 characters so it fits `TOOL_NAME_SHAPE` (`src/mcp.ts`), and declared with `addonTool()`, as its options and its handler. */
    tools: z.record(
      z.string()
        .max(64, "is longer than 64 characters")
        .regex(new RegExp(`^${name}_[a-z0-9_]+$`), `is not named ${name}_ followed by lowercase letters, digits and underscores`),
      z.strictObject({
        options: z.looseObject({}, { error: "must be the tool's options, as addonTool() takes them" }),
        handler: z.custom<object>((value) => typeof value === "function", "must be the tool's handler, as addonTool() takes it"),
      }, { error: "must be declared with addonTool()" }),
    ),
    /**
     * Each named `addon`, then the add-on's name with its first letter in upper case, then an upper case letter and only letters and digits.
     * No built-in service name begins with `addon`, so none can be taken.
     * Whether each is a Restate definition is the endpoint build's to judge, so only the name its rule needs is read.
     */
    services: z.array(z.looseObject({
      name: z.string().regex(new RegExp(`^${servicePrefix}[A-Z][A-Za-z0-9]*$`), {
        error: (issue) => `${JSON.stringify(issue.input)} is not named ${servicePrefix} followed by an upper case letter, then letters and digits`,
      }),
    })),
    /**
     * Each named with the add-on's table prefix, then lowercase letters, digits and underscores, as `addonTableName` builds it, with the init function that creates it.
     * The loader cannot run an init, which writes to the orchestrator's database, so only the names and that each init is a function are checked.
     */
    tables: z.record(
      z.string().regex(addonTableNamePattern(manifest.id), `is not named ${tablePrefix} followed by lowercase letters, digits and underscores, as addonTableName builds it`),
      z.custom<() => void>((value) => typeof value === "function", "must be the table's init function"),
    ),
  });
}

/** An add-on's services built into one Restate endpoint handler, with the names they register under, none when it declares no services, or why they cannot be built. Without the builder, an add-on that has services fails. */
function buildAddonServices(services: readonly { name: string }[], buildEndpointHandler: LoadAddonsOptions["buildEndpointHandler"]): { endpointHandler?: unknown; serviceNames?: readonly string[] } | { fault: string } {
  if (services.length === 0) return {};
  if (buildEndpointHandler === undefined) {
    return { fault: "add-on services (orchestrator fault): cannot be built, since the orchestrator loaded its add-ons without its Restate endpoint builder" };
  }
  try {
    return { endpointHandler: buildEndpointHandler(services), serviceNames: services.map((service) => service.name) };
  } catch (err) {
    return { fault: `services: cannot be built into a Restate endpoint (${errorText(err)})` };
  }
}

/**
 * Each tool an add-on's manifest declares, built with the add-on's id by the orchestrator's add-on tool builder, or why one cannot be.
 * Without the builder, no add-on tool can be built, so an add-on that has any fails.
 */
function buildAddonTools(addonId: string, declared: Readonly<Record<string, unknown>>, buildAddonTool: LoadAddonsOptions["buildAddonTool"]): { handlers: Record<string, unknown> } | { fault: string } {
  const toolNames = Object.keys(declared);
  if (toolNames.length === 0) return { handlers: {} };
  if (buildAddonTool === undefined) {
    return { fault: "add-on tools (orchestrator fault): cannot be built, since the orchestrator loaded its add-ons without its add-on tool builder" };
  }
  const handlers: Record<string, unknown> = {};
  for (const toolName of toolNames) {
    try {
      handlers[toolName] = buildAddonTool(addonId, declared[toolName]);
    } catch (err) {
      return { fault: `tools.${toolName}: cannot be built from its declaration (${errorText(err)})` };
    }
  }
  return { handlers };
}

/** Why a manifest's tools conflict with the names the tool doors answer, or `null` when none does. Without the doors' rules, none can be checked, so every tool conflicts. */
function toolConflict(toolNames: readonly string[], isReservedToolName: ((name: string) => boolean) | undefined): string | null {
  if (toolNames.length === 0) return null;
  if (isReservedToolName === undefined) {
    return "add-on tools (orchestrator fault): cannot be checked against the tool names the orchestrator already serves, since the orchestrator loaded its add-ons without those names";
  }
  const taken = toolNames.filter((toolName) => isReservedToolName(toolName));
  return taken.length === 0 ? null : taken.map((toolName) => `tools.${toolName}: is a name the tool doors already answer`).join("; ");
}

/** `loadAddons`' options with each default applied, as every add-on's load reads them. */
type LoadSettings = Required<Pick<LoadAddonsOptions, "root" | "importFn" | "importTimeLimitMs">> & Pick<LoadAddonsOptions, "isReservedToolName" | "buildAddonTool" | "buildEndpointHandler"> & { major: number };

async function loadOne(name: string, settings: LoadSettings): Promise<AddonLoadResult> {
  const dir = join(settings.root, name);
  // Checked before the import, since a missing module inside an existing entry throws the same ERR_MODULE_NOT_FOUND.
  if (!existsSync(join(dir, "addon.ts")) && !existsSync(join(dir, "addon.js"))) {
    return failed(name, "no-entry", `${dir} has no addon.ts or addon.js`);
  }
  let mod: unknown;
  try {
    // Always the .js URL: tsx serves addon.ts for it, and the image holds the compiled addon.js.
    mod = await withinTimeLimit(
      settings.importFn(pathToFileURL(join(dir, "addon.js")).href),
      settings.importTimeLimitMs,
      `did not finish importing within ${settings.importTimeLimitMs} ms`,
    );
  } catch (err) {
    return failed(name, "import-failed", errorText(err));
  }
  const exported = (mod as { default?: unknown } | null)?.default;
  if (exported === undefined) return failed(name, "invalid-manifest", "its entry, addon.ts (addon.js once built), has no default export");
  const parsed = AddonManifestSchema.safeParse(exported);
  if (!parsed.success) return failed(name, "invalid-manifest", faultText(parsed.error.issues));
  const manifest = parsed.data;
  if (manifest.name !== name) {
    return failed(name, "name-mismatch", `the manifest's name is "${manifest.name}" and its folder is "${name}"`, manifest.id);
  }
  if (manifest.orchestratorMajor !== settings.major) {
    return failed(name, "wrong-major", `built for orchestrator major ${manifest.orchestratorMajor}, and this orchestrator is major ${settings.major}`, manifest.id);
  }
  // safeParse reports only the schema's own faults, so a getter on a tool or a service that throws is caught here, where the failure can keep the manifest's id.
  let contributions: z.ZodSafeParseResult<z.output<ReturnType<typeof contributionsSchema>>>;
  try {
    contributions = contributionsSchema(manifest).safeParse({ tools: manifest.tools ?? {}, services: manifest.services ?? [], tables: manifest.tables ?? {} });
  } catch (err) {
    return failed(name, "import-failed", errorText(err), manifest.id);
  }
  if (!contributions.success) return failed(name, "invalid-manifest", faultText(contributions.error.issues), manifest.id);
  const { tools, services } = contributions.data;
  const conflict = toolConflict(Object.keys(tools), settings.isReservedToolName);
  if (conflict !== null) return failed(name, "tool-conflict", conflict, manifest.id);
  // Built from the parsed copies, whose values the parse has already read, so a service is registered under the name its rule checked, and only once every check has passed.
  const built = buildAddonTools(manifest.id, tools, settings.buildAddonTool);
  if ("fault" in built) return failed(name, "invalid-manifest", built.fault, manifest.id);
  const builtServices = buildAddonServices(services, settings.buildEndpointHandler);
  if ("fault" in builtServices) return failed(name, "invalid-manifest", builtServices.fault, manifest.id);
  return { name, state: "loaded", manifest, toolHandlers: built.handlers, ...builtServices };
}

/**
 * One result per add-on folder under `root`, sorted by name.
 * The add-ons load side by side, and an add-on's own fault, an import that never settles included, fails that add-on alone and never throws.
 * Nothing about a failure is kept, so the next start loads every add-on again.
 * Two folders with one id both fail: usually a copied folder whose id was never changed, and nothing tells which of them the id belongs to.
 */
export async function loadAddons(options: LoadAddonsOptions = {}): Promise<AddonLoadResult[]> {
  const root = options.root ?? DEFAULT_ROOT;
  if (!existsSync(root)) return [];
  const settings: LoadSettings = {
    root,
    major: majorOf(options.orchestratorVersion ?? packageVersion()),
    importFn: options.importFn ?? ((url: string) => import(url)),
    importTimeLimitMs: options.importTimeLimitMs ?? ADDON_IMPORT_TIME_LIMIT_MS,
    isReservedToolName: options.isReservedToolName,
    buildAddonTool: options.buildAddonTool,
    buildEndpointHandler: options.buildEndpointHandler,
  };
  const names = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const settled = await Promise.allSettled(names.map((name) => loadOne(name, settings)));
  const results = settled.map((outcome, index): AddonLoadResult => outcome.status === "fulfilled"
    ? outcome.value
    : failed(names[index], "import-failed", errorText(outcome.reason)));

  const namesById = new Map<string, string[]>();
  for (const result of results) {
    if (result.state === "loaded") namesById.set(result.manifest.id, [...(namesById.get(result.manifest.id) ?? []), result.name]);
  }
  return results.map((result) => {
    if (result.state !== "loaded") return result;
    const others = (namesById.get(result.manifest.id) ?? []).filter((name) => name !== result.name);
    return others.length === 0 ? result : failed(result.name, "duplicate-id", `its id ${result.manifest.id} is also the id of ${others.join(", ")}`, result.manifest.id);
  });
}
