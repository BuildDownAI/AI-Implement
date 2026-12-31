import { parseDocument, isMap } from "yaml";
import { posix, win32 } from "node:path";
import type { RepoMapping } from "./config.js";

/** The `KgRepo` key of a base-mode refresh. A fixed key, not a repository: the run project is picked for each refresh. */
export const KG_BASE_RUN_KEY = "kg-base";

/** Base-mode inputs. Base code comes from the runner image; the run project is picked from the mappings. */
export interface KgBaseSettings {
  kgCodeRepo?: string | null;
  kgNamespace?: string | null;
  kgGraphName?: string | null;
  kgGraphLabel?: string | null;
  kgStardogDb?: string | null;
}
export type KgRefreshSource =
  | { mode: "customer"; runRepo: string }
  | { mode: "base"; runRepo: string; kgNamespace: string; kgGraphName: string; kgStardogDb: string }
  | { mode: "unavailable"; reason: string };

export function resolveKgRefreshSource(kgSourceRepo: string | null | undefined, base: KgBaseSettings): KgRefreshSource {
  if (kgSourceRepo?.trim()) return { mode: "customer", runRepo: kgSourceRepo.trim() };
  const names = { kgNamespace: "kg_namespace", kgGraphName: "kg_graph_name", kgStardogDb: "kg_stardog_db" } as const;
  const missing = (Object.keys(names) as Array<keyof typeof names>).filter(k => !base[k]?.trim());
  if (missing.length) return { mode: "unavailable", reason: `KG_SOURCE_REPO is unset; missing base-mode values: ${missing.map(k => names[k]).join(", ")}` };
  return {
    mode: "base", runRepo: KG_BASE_RUN_KEY,
    kgNamespace: base.kgNamespace!.trim(), kgGraphName: base.kgGraphName!.trim(), kgStardogDb: base.kgStardogDb!.trim(),
  };
}

/**
 * The project a base-mode refresh runs under, picked once for each refresh. Pure and independent of
 * mapping order: the owner with the most projects wins (ties go to the name that sorts first), and
 * within that owner the team key that sorts first wins. `null` when no project exists.
 */
export function pickKgRunProject(
  mappings: Record<string, Pick<RepoMapping, "owner" | "repo">>,
): { teamKey: string; owner: string; repo: string } | null {
  const entries = Object.entries(mappings);
  if (entries.length === 0) return null;
  const counts = new Map<string, number>();
  for (const [, mapping] of entries) counts.set(mapping.owner, (counts.get(mapping.owner) ?? 0) + 1);
  let owner = "";
  let count = -1;
  for (const [candidate, candidateCount] of counts) {
    if (candidateCount > count || (candidateCount === count && candidate < owner)) {
      owner = candidate;
      count = candidateCount;
    }
  }
  let picked: { teamKey: string; owner: string; repo: string } | null = null;
  for (const [teamKey, mapping] of entries) {
    if (mapping.owner !== owner) continue;
    if (picked === null || teamKey < picked.teamKey) picked = { teamKey, owner: mapping.owner, repo: mapping.repo };
  }
  return picked;
}

let bootSource: KgRefreshSource | undefined;
export function setBootKgRefreshSource(source: KgRefreshSource): void { bootSource = source; }
export function getBootKgRefreshSource(): KgRefreshSource | undefined { return bootSource; }
export function kgRefreshRunRepo(customerRepo?: string | null): string | null {
  return bootSource ? (bootSource.mode === "unavailable" ? null : bootSource.runRepo) : customerRepo ?? null;
}

/** Shared settings-page/MCP validation; errors retain the settings API field names. */
export function validateKgCodeRepo(raw: unknown): string | null {
  if (raw !== null && typeof raw !== "string") throw new Error("kg_code_repo must be a string or null");
  const value = raw?.trim() ?? "";
  if (value && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/.test(value)) {
    throw new Error("kg_code_repo must be an owner/name GitHub repository");
  }
  return value || null;
}

export function validateKgGraphLabel(raw: unknown): string | null {
  if (raw !== null && typeof raw !== "string") throw new Error("kg_graph_label must be a string or null");
  const value = raw ?? "";
  // Validate before trim so whitespace cannot hide controls or excessive length.
  if (value.length > 200) throw new Error("kg_graph_label must be 200 characters or fewer");
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("kg_graph_label must not contain control characters");
  return value.trim() || null;
}

/** Validate only the stored document boundary, retaining the original text verbatim. */
export function validateKgSourcesDocument(raw: unknown): string | null {
  if (raw !== null && typeof raw !== "string") throw new Error("kg_sources_yml must be a string or null");
  if (raw === null || raw === "") return null;
  if (Buffer.byteLength(JSON.stringify(raw), "utf8") > 32768) throw new Error("kg_sources_yml must be 32,768 bytes or fewer");
  const document = parseDocument(raw, { merge: true });
  if (document.errors.length) throw new Error("kg_sources_yml contains invalid YAML: " + document.errors[0].message);
  if (!isMap(document.contents)) throw new Error("kg_sources_yml must be a YAML map");
  const sources = document.toJS({ maxAliasCount: 100 }) as Record<string, unknown>;
  const checkRepo = (repo: unknown, name: string): void => {
    if (!repo || typeof repo !== "object") return;
    for (const field of ["doc_globs", "doc_exclude"]) {
      const entries = (repo as Record<string, unknown>)[field];
      for (const entry of Array.isArray(entries) ? entries : [entries]) {
        if (typeof entry !== "string") continue;
        if (posix.isAbsolute(entry) || win32.isAbsolute(entry)) {
          throw new Error(`kg_sources_yml ${name}.${field} must not contain an absolute path`);
        }
        if (entry.split(/[\\/]/).includes("..")) {
          throw new Error(`kg_sources_yml ${name}.${field} must not contain a .. segment`);
        }
      }
    }
  };
  checkRepo(sources.code_repo, "code_repo");
  if (Array.isArray(sources.secondary_repos)) sources.secondary_repos.forEach((repo, index) => checkRepo(repo, `secondary_repos[${index}]`));
  return raw;
}
