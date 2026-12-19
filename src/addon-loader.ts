import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";

export interface AddonManifest {
  /** The add-on's identity: a lowercase UUID, written once when the add-on is created and never changed. */
  id: string;
  /** The machine name: equal to the add-on's folder name, and the prefix of the names the add-on adds. */
  name: string;
  /** The name an operator sees. */
  title: string;
  /** What enabling the add-on does, in one or two sentences for an operator. */
  description: string;
  /** The orchestrator major version the add-on was built for. */
  orchestratorMajor: number;
}

/** `name-in-use` is set by the add-on record at startup, never by the loader. */
export type AddonLoadFailure = "no-entry" | "import-failed" | "invalid-manifest" | "name-mismatch" | "duplicate-id" | "wrong-major" | "name-in-use";

/** `name` is the name of the add-on's folder, known even when its manifest cannot be read. */
export type AddonLoadResult =
  | { name: string; state: "loaded"; manifest: AddonManifest }
  | { name: string; state: "failed"; code: AddonLoadFailure; error: string };

/**
 * Strict, so a misspelled field fails the load instead of being dropped.
 * A name has no hyphen and no underscore: `<name>_<tool>` must be a valid tool name, and a tool's add-on is the part before its first underscore.
 */
export const AddonManifestSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "must be a lowercase UUID"),
  name: z.string().regex(/^[a-z][a-z0-9]{0,31}$/, "must start with a lowercase letter and hold only lowercase letters and digits, at most 32"),
  title: z.string().min(1),
  description: z.string().min(1),
  orchestratorMajor: z.number().int().nonnegative(),
}).strict() satisfies z.ZodType<AddonManifest>;

export interface LoadAddonsOptions {
  /** The folder that holds one folder per add-on. */
  root?: string;
  /** The running orchestrator's version, whose major an add-on must match. */
  orchestratorVersion?: string;
  /** Imports a `file://` URL and returns the module. */
  importFn?: (url: string) => Promise<unknown>;
  /** How long one add-on's import may take before it fails. */
  importTimeLimitMs?: number;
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

function failed(name: string, code: AddonLoadFailure, error: string): AddonLoadResult {
  return { name, state: "failed", code, error };
}

/**
 * Rejects once `ms` pass without `work` settling, and clears its timer when `work` settles.
 * The timer is left referenced: a hung import holds nothing open itself, so an unreferenced timer would let Node exit before the limit fired.
 * Node cannot stop a module's evaluation, so an import given up on keeps running, and nothing reads its result.
 */
function withinTimeLimit<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function loadOne(root: string, name: string, major: number, importFn: (url: string) => Promise<unknown>, timeLimitMs: number): Promise<AddonLoadResult> {
  const dir = join(root, name);
  // Checked before the import, since a missing module inside an existing entry throws the same ERR_MODULE_NOT_FOUND.
  if (!existsSync(join(dir, "addon.ts")) && !existsSync(join(dir, "addon.js"))) {
    return failed(name, "no-entry", `${dir} has no addon.ts or addon.js`);
  }
  let mod: unknown;
  try {
    // Always the .js URL: tsx serves addon.ts for it, and the image holds the compiled addon.js.
    mod = await withinTimeLimit(importFn(pathToFileURL(join(dir, "addon.js")).href), timeLimitMs, `did not finish importing within ${timeLimitMs} ms`);
  } catch (err) {
    return failed(name, "import-failed", err instanceof Error ? err.message : String(err));
  }
  const exported = (mod as { default?: unknown } | null)?.default;
  if (exported === undefined) return failed(name, "invalid-manifest", "addon.ts has no default export");
  const parsed = AddonManifestSchema.safeParse(exported);
  if (!parsed.success) {
    return failed(name, "invalid-manifest", parsed.error.issues.map((issue) => `${issue.path.join(".") || "manifest"}: ${issue.message}`).join("; "));
  }
  const manifest = parsed.data;
  if (manifest.name !== name) {
    return failed(name, "name-mismatch", `the manifest's name is "${manifest.name}" and its folder is "${name}"`);
  }
  if (manifest.orchestratorMajor !== major) {
    return failed(name, "wrong-major", `built for orchestrator major ${manifest.orchestratorMajor}, and this orchestrator is major ${major}`);
  }
  return { name, state: "loaded", manifest };
}

/**
 * One result per add-on folder under `root`, sorted by name.
 * The add-ons load side by side, and an add-on's own fault, a hang included, fails that add-on alone and never throws.
 * Nothing about a failure is kept, so the next start loads every add-on again.
 * Two folders with one id both fail: usually a copied folder whose id was never changed, and nothing tells which of them the id belongs to.
 */
export async function loadAddons(options: LoadAddonsOptions = {}): Promise<AddonLoadResult[]> {
  const root = options.root ?? DEFAULT_ROOT;
  if (!existsSync(root)) return [];
  const major = majorOf(options.orchestratorVersion ?? packageVersion());
  const importFn = options.importFn ?? ((url: string) => import(url));
  const timeLimitMs = options.importTimeLimitMs ?? ADDON_IMPORT_TIME_LIMIT_MS;
  const names = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const settled = await Promise.allSettled(names.map((name) => loadOne(root, name, major, importFn, timeLimitMs)));
  const results = settled.map((outcome, index): AddonLoadResult => outcome.status === "fulfilled"
    ? outcome.value
    : failed(names[index], "import-failed", outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)));

  const namesById = new Map<string, string[]>();
  for (const result of results) {
    if (result.state === "loaded") namesById.set(result.manifest.id, [...(namesById.get(result.manifest.id) ?? []), result.name]);
  }
  return results.map((result) => {
    if (result.state !== "loaded") return result;
    const others = (namesById.get(result.manifest.id) ?? []).filter((name) => name !== result.name);
    return others.length === 0 ? result : failed(result.name, "duplicate-id", `its id ${result.manifest.id} is also the id of ${others.join(", ")}`);
  });
}
