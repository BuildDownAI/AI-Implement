import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { PipelineContext, StepModule, StepReporter } from "../types.js";
import type { SourceResult } from "../../kg-source-results.js";

interface KgTrackerDataInputs extends Record<string, unknown> {
  callbackUrl: string | null | undefined;
  workspaceDir: string;
  /** Test-only injectable fetch implementation. */
  fetchImpl?: typeof fetch;
  /** Test-only injectable fs.writeFileSync implementation. */
  writeFileSyncImpl?: (path: string, data: string) => void;
  /** Test-only injectable sources.yml reader. Returns team keys configured in the KG source repo. */
  sourcesYmlReaderImpl?: (workspaceDir: string) => string[];
}

interface KgTrackerDataOutputs extends Record<string, unknown> {
  /** True only when no team failed. */
  fetched: boolean;
  /** Teams whose page call answered non-OK or threw. Empty when fetched=true. */
  failedTeams: string[];
  issueCount: number;
  /** Per-team issue counts, for the kg-refresh report. Empty when fetched=false. */
  teamCounts: Array<{ team: string; count: number }>;
  /** One per-source result per team in sources.yml (see kg-source-results.ts). */
  teamResults: SourceResult[];
}

/**
 * Best-effort per-team breakdown for the dev-harness preloaded-data path, which has
 * no per-team fetch loop to count against. Groups by the identifier prefix (e.g.
 * "AII" from "AII-593") — the same convention every tracker identifier follows.
 */
function deriveTeamCountsFromIdentifiers(issues: unknown[]): Array<{ team: string; count: number }> {
  const counts = new Map<string, number>();
  for (const issue of issues) {
    if (issue === null || typeof issue !== "object") continue;
    const identifier = (issue as Record<string, unknown>).identifier;
    if (typeof identifier !== "string") continue;
    const team = identifier.split("-")[0] || "unknown";
    counts.set(team, (counts.get(team) ?? 0) + 1);
  }
  return [...counts.entries()].map(([team, count]) => ({ team, count }));
}

/** Coded failure raised when the tracker-data fetch fails in a dispatched run. */
export class KgTrackerDataFetchError extends Error {
  readonly code = "KG_TRACKER_DATA_FETCH_FAILED";
  constructor(detail: string) {
    super(`KG_TRACKER_DATA_FETCH_FAILED: ${detail}`);
  }
}

interface TrackerIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  branchName: string | null;
  /** When the issue was created, UTC ISO-8601, or null/absent when the tracker gave no usable date. */
  createdAt?: string | null;
  state: { name: string; type: string };
  labels: { nodes: Array<{ name: string }> };
  project: { name: string } | null;
  parent: { identifier: string } | null;
  comments: { nodes: Array<{ body: string; user: { name: string } | null; createdAt: string }> };
  relations: { nodes: Array<{ type: string; relatedIssue: { identifier: string } }> };
}

interface TrackerDataPage {
  issues: TrackerIssue[];
  pageInfo: {
    hasNextPage: boolean;
    endCursor: string | null;
  };
}

/**
 * Reads `trackers[].team` from sources.yml using YAML parsing with a regex fallback.
 * Returns an empty array when the file is absent or contains no tracker entries.
 */
function readTrackerTeams(workspaceDir: string): string[] {
  const filePath = join(workspaceDir, "sources.yml");
  if (!existsSync(filePath)) return [];

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  // Try YAML parsing first
  try {
    const doc = parseYaml(raw) as unknown;
    if (
      doc !== null &&
      typeof doc === "object" &&
      Array.isArray((doc as Record<string, unknown>).trackers)
    ) {
      const teams = ((doc as Record<string, unknown>).trackers as unknown[])
        .filter(
          (t): t is Record<string, unknown> =>
            t !== null && typeof t === "object" && !Array.isArray(t),
        )
        .map((t) => (typeof t.team === "string" ? t.team.trim() : null))
        .filter((t): t is string => t !== null && t.length > 0);
      if (teams.length > 0) return teams;
    }
  } catch {
    // Fall through to regex fallback
  }

  // Fallback: matches indented `team:` lines; value stops before any trailing comment
  const matches = [...raw.matchAll(/^\s+team:\s+(\S+)/gm)];
  return matches.map((m) => m[1]);
}

/**
 * Reads `trackers[].{team,kind}` from sources.yml — the full records, unlike
 * `readTrackerTeams` (team names only). Used by kg-scope-reconcile to diff the mapped
 * team set against what's already configured. Returns entries with a non-empty `team`
 * after trimming; `kind` defaults to "unknown" when absent. No regex fallback: this is
 * a best-effort diffing input, and an unparseable file already degrades to "no teams
 * configured" the same way every other reader here does.
 */
export function readTrackerRecords(workspaceDir: string): Array<{ team: string; kind: string }> {
  const filePath = join(workspaceDir, "sources.yml");
  if (!existsSync(filePath)) return [];

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  try {
    const doc = parseYaml(raw) as unknown;
    if (
      doc !== null &&
      typeof doc === "object" &&
      Array.isArray((doc as Record<string, unknown>).trackers)
    ) {
      return ((doc as Record<string, unknown>).trackers as unknown[])
        .filter(
          (t): t is Record<string, unknown> =>
            t !== null && typeof t === "object" && !Array.isArray(t),
        )
        .flatMap((t) => {
          const team = typeof t.team === "string" ? t.team.trim() : "";
          if (!team) return [];
          const kind = typeof t.kind === "string" && t.kind.trim() ? t.kind.trim() : "unknown";
          return [{ team, kind }];
        });
    }
  } catch {
    // malformed YAML → empty
  }
  return [];
}

/** Returns v when it looks like "owner/repo" (non-empty on both sides, no whitespace), else null. */
export function ownerRepo(v: string): string | null {
  return /^[^\s/]+\/[^\s/]+$/.test(v) ? v : null;
}

/**
 * Returns true when a trimmed branch value is safe to pass to git as a bare positional
 * argument or inside a `refs/heads/<branch>` refspec: does not start with "-" (would be
 * parsed as a flag), and contains no internal whitespace, ".." (ref-traversal ambiguity),
 * or ":" (would turn a refspec into a two-sided source:destination mapping).
 */
export function isSafeBranch(v: string): boolean {
  return !v.startsWith("-") && !/\s/.test(v) && !v.includes("..") && !v.includes(":");
}

/**
 * Validates a trimmed, possibly-empty branch value against `isSafeBranch`, logging and
 * dropping it when unsafe. Returns `undefined` for an empty or rejected value.
 */
function sanitizeBranch(branchRaw: string, slug: string): string | undefined {
  if (branchRaw.length === 0) return undefined;
  if (isSafeBranch(branchRaw)) return branchRaw;
  console.warn(`[kg-tracker-data] rejecting unsafe branch for ${slug}: ${JSON.stringify(branchRaw)}`);
  return undefined;
}

/**
 * Reads `secondary_repos[].slug` and optional `branch` from sources.yml.
 * Returns entries where `slug` passes the "owner/repo" validation.
 * When `branch` is present and non-empty after trimming, it is included in the
 * returned entry unless it fails `isSafeBranch` (leading `-`, internal whitespace,
 * `..`, or `:`), in which case it is logged and dropped; otherwise the entry has no
 * `branch` key.
 * Returns an empty array when the file is absent, the key is missing, the list
 * is empty, or the file cannot be parsed.
 */
export function readSecondaryReposFromSourcesYml(workspaceDir: string): Array<{ slug: string; branch?: string }> {
  const filePath = join(workspaceDir, "sources.yml");
  if (!existsSync(filePath)) return [];

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  try {
    const doc = parseYaml(raw) as unknown;
    if (doc !== null && typeof doc === "object") {
      const secondaryRepos = (doc as Record<string, unknown>).secondary_repos;
      if (Array.isArray(secondaryRepos)) {
        return secondaryRepos
          .filter(
            (r): r is Record<string, unknown> =>
              r !== null && typeof r === "object" && !Array.isArray(r),
          )
          .flatMap((r) => {
            const slug = typeof r.slug === "string" ? ownerRepo(r.slug.trim()) : null;
            if (slug === null) return [];
            const branchRaw = typeof r.branch === "string" ? r.branch.trim() : "";
            const branch = sanitizeBranch(branchRaw, slug);
            return [{ slug, ...(branch !== undefined ? { branch } : {}) }];
          });
      }
    }
  } catch {
    // malformed YAML → return empty
  }

  return [];
}

/**
 * Reads the top-level `code_repo:` key from sources.yml.
 * Accepts two forms:
 *   - string:  `code_repo: owner/name`
 *   - mapping: `code_repo:\n  slug: owner/name\n  branch: <b>\n  ...`
 * Returns `{ slug, branch? }` or null when the key is absent, the file
 * is missing, or the file cannot be parsed.
 * When `branch` is present in the mapping form and non-empty after trimming,
 * it is included unless it fails `isSafeBranch` (leading `-`, internal
 * whitespace, `..`, or `:`), in which case it is logged and dropped. The string
 * form never carries a branch.
 */
export function readCodeRepoFromSourcesYml(workspaceDir: string): { slug: string; branch?: string } | null {
  const filePath = join(workspaceDir, "sources.yml");
  if (!existsSync(filePath)) return null;

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  try {
    const doc = parseYaml(raw) as unknown;
    if (doc !== null && typeof doc === "object") {
      const codeRepo = (doc as Record<string, unknown>).code_repo;
      if (typeof codeRepo === "string") {
        const slug = ownerRepo(codeRepo.trim());
        return slug !== null ? { slug } : null;
      }
      if (
        codeRepo !== null &&
        typeof codeRepo === "object" &&
        !Array.isArray(codeRepo) &&
        typeof (codeRepo as Record<string, unknown>).slug === "string"
      ) {
        const slug = ownerRepo(((codeRepo as Record<string, unknown>).slug as string).trim());
        if (slug === null) return null;
        const branchRaw = typeof (codeRepo as Record<string, unknown>).branch === "string"
          ? ((codeRepo as Record<string, unknown>).branch as string).trim()
          : "";
        const branch = sanitizeBranch(branchRaw, slug);
        return { slug, ...(branch !== undefined ? { branch } : {}) };
      }
    }
  } catch {
    // Fall through to regex fallback
  }

  // String form fallback: code_repo: owner/name (value on the same line)
  // If ownerRepo returns null (e.g. the match captured "slug:" from a mapping form
  // where \s+ crossed the newline), fall through to the mapping-form regex.
  const matchStr = raw.match(/^code_repo:\s+(\S+)/m);
  if (matchStr) {
    const slug = ownerRepo(matchStr[1]);
    if (slug !== null) return { slug };
  }
  // Mapping form fallback: code_repo:\n  slug: owner/name
  // Use [ \t]* (not \s*) so the trailing \n is not consumed by the whitespace class.
  // Branch is not captured in the regex fallback path (broken-YAML best-effort).
  const matchMapping = raw.match(/^code_repo:[ \t]*\n[ \t]+slug:[ \t]+(\S+)/m);
  if (matchMapping) {
    const slug = ownerRepo(matchMapping[1]);
    return slug !== null ? { slug } : null;
  }
  return null;
}

/** Default base template repo when `sources.yml` has no `base_repo:` key (AII-598). */
export const DEFAULT_BASE_REPO = "BuildDownAI/bd-knowledge-graph-base";

/**
 * Reads the top-level `base_repo:` key from sources.yml — the base template repo this KG
 * repo derives from, used for the advisory `base:drift` preflight row (AII-598). Accepts the
 * same string/mapping forms as `code_repo`. Unlike `readCodeRepoFromSourcesYml`, this reader
 * never returns null: an absent key, absent file, or unexpected shape all fall back to
 * `DEFAULT_BASE_REPO` rather than "no base repo configured", since every KG repo has one.
 */
export function readBaseRepoFromSourcesYml(workspaceDir: string): { slug: string; branch?: string } {
  const filePath = join(workspaceDir, "sources.yml");
  if (!existsSync(filePath)) return { slug: DEFAULT_BASE_REPO };

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return { slug: DEFAULT_BASE_REPO };
  }

  try {
    const doc = parseYaml(raw) as unknown;
    if (doc !== null && typeof doc === "object") {
      const baseRepo = (doc as Record<string, unknown>).base_repo;
      if (typeof baseRepo === "string") {
        const slug = ownerRepo(baseRepo.trim());
        return { slug: slug ?? DEFAULT_BASE_REPO };
      }
      if (
        baseRepo !== null &&
        typeof baseRepo === "object" &&
        !Array.isArray(baseRepo) &&
        typeof (baseRepo as Record<string, unknown>).slug === "string"
      ) {
        const slug = ownerRepo(((baseRepo as Record<string, unknown>).slug as string).trim());
        if (slug === null) return { slug: DEFAULT_BASE_REPO };
        const branchRaw = typeof (baseRepo as Record<string, unknown>).branch === "string"
          ? ((baseRepo as Record<string, unknown>).branch as string).trim()
          : "";
        const branch = sanitizeBranch(branchRaw, slug);
        return { slug, ...(branch !== undefined ? { branch } : {}) };
      }
    }
  } catch {
    // Fall through to regex fallback
  }

  // String form fallback: base_repo: owner/name (value on the same line)
  const matchStr = raw.match(/^base_repo:\s+(\S+)/m);
  if (matchStr) {
    const slug = ownerRepo(matchStr[1]);
    if (slug !== null) return { slug };
  }
  // Mapping form fallback: base_repo:\n  slug: owner/name
  const matchMapping = raw.match(/^base_repo:[ \t]*\n[ \t]+slug:[ \t]+(\S+)/m);
  if (matchMapping) {
    const slug = ownerRepo(matchMapping[1]);
    if (slug !== null) return { slug };
  }
  return { slug: DEFAULT_BASE_REPO };
}

function trackerResult(team: string, status: SourceResult["status"], reason: string, issues?: number): SourceResult {
  return {
    source: `tracker:${team}`,
    kind: "tracker",
    status,
    reason,
    counts: issues === undefined ? {} : { issues },
  };
}

export const kgTrackerDataStep: StepModule<KgTrackerDataInputs, KgTrackerDataOutputs> = {
  async run(
    _context: PipelineContext,
    inputs: KgTrackerDataInputs,
    _reporter: StepReporter,
  ): Promise<KgTrackerDataOutputs> {
    const {
      callbackUrl,
      workspaceDir,
      fetchImpl: fetchFn = fetch,
      writeFileSyncImpl: writeFn = writeFileSync,
      sourcesYmlReaderImpl: readTeams = readTrackerTeams,
    } = inputs;

    // Dev-harness kg-refresh: when KG_TRACKER_DATA_FILE points to a pre-fetched file,
    // copy it into the workspace and return fetched=true without calling the orchestrator.
    const preloadedFile = process.env.KG_TRACKER_DATA_FILE?.trim() || null;
    if (preloadedFile && existsSync(preloadedFile)) {
      const content = readFileSync(preloadedFile, "utf-8");
      let issueCount = 0;
      try {
        const parsed = JSON.parse(content) as unknown;
        issueCount = Array.isArray(parsed) ? parsed.length : 0;
      } catch {
        // malformed JSON → report 0 issues but still write the file
      }
      writeFn(join(workspaceDir, "tracker-data.json"), content);
      console.log(`[kg-tracker-data] using pre-fetched data from ${preloadedFile}: ${issueCount} issues`);
      let teamCounts: Array<{ team: string; count: number }> = [];
      try {
        const parsed = JSON.parse(content) as unknown;
        teamCounts = deriveTeamCountsFromIdentifiers(Array.isArray(parsed) ? parsed : []);
      } catch {
        // malformed JSON — leave teamCounts empty
      }
      const teamResults: SourceResult[] = teamCounts.map((t) => trackerResult(t.team, "success", "", t.count));
      return { fetched: true, failedTeams: [], issueCount, teamCounts, teamResults };
    }

    // Read the bearer secret directly from the environment so it never appears
    // in step inputs, which are persisted to the step log and exposed via the admin API.
    const progressToken = process.env.RUN_PROGRESS_TOKEN?.trim() || null;

    if (!callbackUrl) {
      console.log("[kg-tracker-data] no callback URL; skipping");
      return { fetched: false, failedTeams: [], issueCount: 0, teamCounts: [], teamResults: [] };
    }
    if (!progressToken) {
      console.log("[kg-tracker-data] no progress token (RUN_PROGRESS_TOKEN); skipping");
      return { fetched: false, failedTeams: [], issueCount: 0, teamCounts: [], teamResults: [] };
    }

    const teams = readTeams(workspaceDir);
    if (teams.length === 0) {
      console.warn("[kg-tracker-data] no teams found in sources.yml; skipping");
      return {
        fetched: false,
        failedTeams: [],
        issueCount: 0,
        teamCounts: [],
        teamResults: [{ source: "tracker", kind: "tracker", status: "skipped", reason: "no trackers in sources.yml", counts: {} }],
      };
    }
    console.log(`[kg-tracker-data] teams from sources.yml: ${teams.join(", ")}`);

    const base = callbackUrl.replace(/\/+$/, "");
    const url = `${base}/api/runner/kg-tracker-data`;
    const allIssues: TrackerIssue[] = [];
    const teamCounts: Array<{ team: string; count: number }> = [];
    const failedTeams: string[] = [];
    const teamResults: SourceResult[] = [];

    for (const team of teams) {
      let cursor: string | null = null;
      const teamIssues: TrackerIssue[] = [];

      let failure: string | null = null;
      let skipped = false;
      try {
        do {
          const body: Record<string, string> = { teamKey: team };
          if (cursor) body.cursor = cursor;
          const res = await fetchFn(url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${progressToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          });
          if (!res.ok) {
            if (res.status === 404) {
              skipped = true;
              break;
            }
            if (res.status === 401 || res.status === 403) {
              throw new KgTrackerDataFetchError(`team ${team}: unauthorized (${res.status})`);
            }
            failure = String(res.status);
            break;
          }
          let page: TrackerDataPage;
          try {
            page = (await res.json()) as TrackerDataPage;
          } catch (err) {
            throw new KgTrackerDataFetchError(
              `team ${team}: malformed response: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          if (!page || !Array.isArray(page.issues) || !page.pageInfo) {
            throw new KgTrackerDataFetchError(`team ${team}: malformed response body`);
          }
          teamIssues.push(...page.issues);
          cursor = page.pageInfo.hasNextPage ? (page.pageInfo.endCursor ?? null) : null;
        } while (cursor !== null);
      } catch (err) {
        if (err instanceof KgTrackerDataFetchError) throw err;
        failure = `error: ${err instanceof Error ? err.message : String(err)}`;
      }

      if (skipped) {
        console.log(`[kg-tracker-data] team ${team}: skipped (no orchestrator mapping)`);
        teamResults.push(trackerResult(team, "skipped", "no mapping"));
        continue;
      }

      if (failure !== null) {
        console.log(`[kg-tracker-data] team ${team}: failed (${failure})`);
        failedTeams.push(team);
        teamResults.push(trackerResult(team, "failed", failure));
        continue;
      }

      console.log(`[kg-tracker-data] team ${team}: ${teamIssues.length} issues`);
      teamCounts.push({ team, count: teamIssues.length });
      teamResults.push(trackerResult(team, "success", "", teamIssues.length));
      allIssues.push(...teamIssues);
    }

    writeFn(join(workspaceDir, "tracker-data.json"), JSON.stringify(allIssues));
    console.log(`[kg-tracker-data] fetched ${allIssues.length} issues`);
    return { fetched: failedTeams.length === 0, failedTeams, issueCount: allIssues.length, teamCounts, teamResults };
  },
};
