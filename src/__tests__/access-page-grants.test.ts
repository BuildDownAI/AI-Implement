import { describe, expect, it } from "vitest";
import { testDb, type LoadedModules } from "./helpers/test-db.js";

const loaders = {
  grants: () => import("../access-page-grants.js"),
  dedup: () => import("../dedup.js"),
};
type Modules = LoadedModules<typeof loaders>;

async function setup(): Promise<Modules> {
  const db = await testDb({ modules: loaders, mode: "memory" });
  return db.modules;
}

/** A row that savePageGrants cannot produce: it writes the saved marker too. */
function insertGrant(modules: Modules, page: string): void {
  modules.dedup.getDb()
    .prepare("INSERT INTO access_page_grants (page, granted_at, granted_by) VALUES (?, 1, 'seed@example.com')")
    .run(page);
}

function insertSavedMarker(modules: Modules): void {
  modules.dedup.getDb()
    .prepare("INSERT INTO settings (key, value) VALUES ('access_page_grants_saved', '1')")
    .run();
}

describe("the page-grant set in force", () => {
  it("uses the default set while no marker and no row exist", async () => {
    const { grants } = await setup();
    expect(grants.pageGrantsSource()).toBe("default");
    expect(grants.listGrantedPages()).toEqual(grants.DEFAULT_GRANTED_PAGES);
  });

  it("uses a directly stored row while no marker exists, so a grant saved before the default is kept", async () => {
    const modules = await setup();
    insertGrant(modules, "issues");
    expect(modules.grants.pageGrantsSource()).toBe("stored");
    expect(modules.grants.listGrantedPages()).toEqual(["issues"]);
  });

  it("grants no page when the marker exists and no row does", async () => {
    const modules = await setup();
    insertSavedMarker(modules);
    expect(modules.grants.pageGrantsSource()).toBe("stored");
    expect(modules.grants.listGrantedPages()).toEqual([]);
  });

  it("uses the stored rows when both the marker and rows exist", async () => {
    const modules = await setup();
    insertSavedMarker(modules);
    insertGrant(modules, "issues");
    insertGrant(modules, "pulls");
    expect(modules.grants.pageGrantsSource()).toBe("stored");
    expect(modules.grants.listGrantedPages()).toEqual(["issues", "pulls"]);
  });

  it("leaves no page in force after savePageGrants([]), because the save writes the marker", async () => {
    const { grants } = await setup();
    grants.savePageGrants([], "ada@eudoxus.ai");
    expect(grants.pageGrantsSource()).toBe("stored");
    expect(grants.listGrantedPages()).toEqual([]);
    expect(grants.listPageGrants()).toEqual([]);
  });

  it("falls back to the default when the settings table does not exist, and does not throw", async () => {
    const modules = await setup();
    modules.dedup.getDb().exec("DROP TABLE settings");
    expect(modules.grants.pageGrantsSource()).toBe("default");
    expect(modules.grants.listGrantedPages()).toEqual(modules.grants.DEFAULT_GRANTED_PAGES);
  });

  it("throws and keeps the earlier rows when the marker write fails, so a save never silently reopens the default", async () => {
    const modules = await setup();
    const { grants, dedup } = modules;
    grants.savePageGrants(["issues"], "first@eudoxus.ai");
    dedup.getDb().exec(
      "CREATE TRIGGER no_settings_write BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'write'); END",
    );
    expect(() => grants.savePageGrants(["pulls"], "second@eudoxus.ai")).toThrow();
    expect(grants.pageGrantsSource()).toBe("stored");
    expect(grants.listGrantedPages()).toEqual(["issues"]);
  });
});

describe("DEFAULT_GRANTED_PAGES", () => {
  it("names only grantable pages, and leaves reports and setup to an admin", async () => {
    const { grants } = await setup();
    for (const page of grants.DEFAULT_GRANTED_PAGES) {
      expect(grants.PAGE_ROUTES).toHaveProperty(page);
    }
    expect(grants.DEFAULT_GRANTED_PAGES).not.toContain("reports");
    expect(grants.DEFAULT_GRANTED_PAGES).not.toContain("setup");
  });
});
