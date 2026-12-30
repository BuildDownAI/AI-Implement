/**
 * Which admin pages a `user` may see.
 * Admins are unconditional, so a row here only ever widens what a non-admin reaches.
 * Until an admin saves a grant set, DEFAULT_GRANTED_PAGES is in force; a saved set replaces
 * it, including an empty one.
 */

import { getDb } from "./dedup.js";

/** Marks that an admin has saved a grant set, so an empty save is distinguishable from no save. */
const SAVED_MARKER_KEY = "access_page_grants_saved";

/**
 * The pages every `user` may open while no grant set has been saved.
 * A page left out here — and a page added to PAGE_ROUTES later — stays closed until an admin
 * grants it. `reports` shows dollar values and `setup` shows each check's detail and fix, which
 * ADR 047 makes the operator's decision.
 */
export const DEFAULT_GRANTED_PAGES: readonly string[] = [
  "issues", "jobs", "pulls", "blockers", "pipelines", "sessions", "reaper", "audit", "customizations",
];

export interface PageGrant {
  page: string;
  grantedAt: number;
  grantedBy: string | null;
}

interface PageGrantRow {
  page: string;
  granted_at: number;
  granted_by: string | null;
}

/**
 * Which paths each grantable page may read. A path absent from every entry is Admin-only, so an
 * endpoint added later is closed until someone lists it here.
 */
export const PAGE_ROUTES: Record<string, readonly string[]> = {
  issues: ["/api/issues"],
  jobs: ["/api/log"],
  pulls: ["/api/pulls"],
  blockers: ["/api/blockers"],
  reports: ["/api/log"],  // /api/log feeds the Agent attribution card
  pipelines: ["/api/pipelines-steps"],
  sessions: ["/api/sessions"],
  reaper: ["/api/reaper/recent", "/api/reaper/summary"],
  audit: ["/api/dedup"],
  customizations: ["/api/customizations"],
  setup: ["/api/setup-checks"],           // its run route is a POST, so a grant shows results but never starts a run
};

export function initAccessPageGrantsTable(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS access_page_grants (
      page       TEXT PRIMARY KEY,
      granted_at INTEGER NOT NULL,
      granted_by TEXT
    )
  `);
}

/** Every granted page, with its provenance. */
export function listPageGrants(): PageGrant[] {
  const rows = getDb()
    .prepare("SELECT page, granted_at, granted_by FROM access_page_grants ORDER BY page")
    .all() as PageGrantRow[];
  return rows.map((r) => ({ page: r.page, grantedAt: r.granted_at, grantedBy: r.granted_by }));
}

/** Whether an admin has ever saved a grant set. A missing settings table means no marker. */
function grantsSaved(): boolean {
  try {
    const row = getDb()
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(SAVED_MARKER_KEY) as { value: string } | undefined;
    return row !== undefined;
  } catch {
    return false;
  }
}

/**
 * Where the set in force comes from. `default` only while no grant set has been saved and no
 * stored row exists, so a save of an empty set — or a grant saved before this default existed —
 * keeps its own set.
 */
export function pageGrantsSource(): "default" | "stored" {
  if (grantsSaved()) return "stored";
  return listPageGrants().length > 0 ? "stored" : "default";
}

/** The page keys in force — what a session needs to know. */
export function listGrantedPages(): string[] {
  // A copy, so a caller cannot mutate the shared constant.
  if (pageGrantsSource() === "default") return [...DEFAULT_GRANTED_PAGES];
  return listPageGrants().map((g) => g.page);
}

/** Replace the grant set. Callers validate the keys; this stores what it is given. */
export function savePageGrants(pages: string[], actor: string | null): void {
  const db = getDb();
  const now = Date.now();
  const keep = new Set(pages);

  db.transaction(() => {
    for (const existing of listPageGrants()) {
      if (!keep.has(existing.page)) {
        db.prepare("DELETE FROM access_page_grants WHERE page = ?").run(existing.page);
      }
    }
    // Provenance survives a re-save, so a page granted once keeps who granted it and when.
    const insert = db.prepare(
      "INSERT INTO access_page_grants (page, granted_at, granted_by) VALUES (?, ?, ?) ON CONFLICT(page) DO NOTHING",
    );
    for (const page of keep) insert.run(page, now, actor);
    // Written on every save, so an empty save is distinguishable from no save. A failure here
    // rolls the save back rather than silently reopening the default pages.
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, '1')").run(SAVED_MARKER_KEY);
  })();
}
