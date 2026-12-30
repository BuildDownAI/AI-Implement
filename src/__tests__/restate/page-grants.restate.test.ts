// set_user_page_grants through the real Restate ingress: the four rows of its state table, who may
// call it, and a keyed retry that returns the first answer.
//
// Run with `npm run test:restate` (binary runtime, no Docker); excluded from `npm test`.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type * as ToolsModule from "../../restate/tools.js";
import type { ToolResponse } from "../../restate/tools.js";
import type { Caller } from "../../mcp-identity.js";
import * as dedup from "../../dedup.js";
import { initAccessPageGrantsTable, listGrantedPages, listPageGrants, PAGE_ROUTES, savePageGrants } from "../../access-page-grants.js";
import { initSettingsTable } from "../../runner-mode.js";
import { callService, startVariants, stopAll, type RestateEnvironment } from "./harness.js";

const ADMIN: Caller = { kind: "human", email: "admin@example.com", sub: "sub-admin", provider: "google", role: "admin", grants: [] };
const USER: Caller = { kind: "human", email: "user@example.com", sub: "sub-user", provider: "google", role: "user", grants: [] };
const SYSTEM: Caller = { kind: "system", email: null, sub: null, provider: null, role: "admin", grants: [] };
const NO_SUB: Caller = { kind: "human", email: "nosub@example.com", sub: null, provider: "google", role: "admin", grants: [] };

let tools: typeof ToolsModule;
let environments: Map<string, RestateEnvironment>;

beforeAll(async () => {
  dedup.getDb();
  // getDb() creates neither table.
  initAccessPageGrantsTable();
  initSettingsTable();
  tools = await import("../../restate/tools.js");
  environments = await startVariants([tools.orchestratorTools]);
}, 60_000);

afterAll(async () => {
  await stopAll(environments);
});

beforeEach(() => {
  savePageGrants([], "setup@example.com");
});

async function invoke(
  caller: Caller,
  args: Record<string, unknown>,
  headers?: Record<string, string>,
): Promise<ToolResponse> {
  const env = environments.get("strict")!;
  return callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "set_user_page_grants", { caller, args }, headers);
}

function refusal(text: string): ToolResponse {
  return { isError: true, content: [{ type: "text", text }] };
}

/** Rows with a provenance no call can produce, so any rewrite shows. */
function seed(...pages: string[]): void {
  const insert = dedup.getDb().prepare("INSERT INTO access_page_grants (page, granted_at, granted_by) VALUES (?, 1, 'seed@example.com')");
  for (const page of pages) insert.run(page);
}

describe("set_user_page_grants (Restate ingress)", () => {
  it("grants a page and names the caller on the row", async () => {
    const result = await invoke(ADMIN, { grant: ["issues"], revoke: [] });

    expect(result.isError).toBeFalsy();
    const answer = { granted: ["issues"], grantable: Object.keys(PAGE_ROUTES) };
    expect(result.structuredContent).toEqual(answer);
    expect(JSON.parse(result.content[0].text)).toEqual(answer);
    expect(listPageGrants()).toEqual([{ page: "issues", grantedAt: expect.any(Number), grantedBy: ADMIN.email }]);
  });

  it("keeps the first page across a later grant and revoke of others, with its provenance", async () => {
    seed("jobs");

    await invoke(ADMIN, { grant: ["issues"], revoke: [] });
    const granted = await invoke(ADMIN, { grant: ["pulls"], revoke: [] });
    expect((granted.structuredContent as { granted: string[] }).granted).toEqual(["issues", "jobs", "pulls"]);
    const revoked = await invoke(ADMIN, { grant: [], revoke: ["issues"] });

    expect((revoked.structuredContent as { granted: string[] }).granted).toEqual(["jobs", "pulls"]);
    expect(listPageGrants()[0]).toEqual({ page: "jobs", grantedAt: 1, grantedBy: "seed@example.com" });
  });

  it("accepts a missing array as empty", async () => {
    seed("jobs");

    await invoke(ADMIN, { grant: ["issues"] });
    expect(listGrantedPages()).toEqual(["issues", "jobs"]);
    await invoke(ADMIN, { revoke: ["jobs"] });
    expect(listGrantedPages()).toEqual(["issues"]);
  });

  it("refuses an unknown argument", async () => {
    await expect(invoke(ADMIN, { grant: ["issues"], revoke: [], pages: [] })).rejects.toThrow();
    expect(listPageGrants()).toEqual([]);
  });

  it("keeps a stored page that is no longer grantable", async () => {
    seed("retired-page");

    const result = await invoke(ADMIN, { grant: ["issues"], revoke: [] });

    expect((result.structuredContent as { granted: string[] }).granted).toEqual(["issues", "retired-page"]);
  });

  it.each([
    ["an unknown key in grant", { grant: ["issues", "overview"], revoke: [] }, "not grantable: overview"],
    ["an unknown key in revoke", { grant: [], revoke: ["jobs", "overview"] }, "not grantable: overview"],
    ["unknown keys in both, each named once", { grant: ["overview", "access"], revoke: ["overview"] }, "not grantable: overview, access"],
    ["a prototype key", { grant: ["constructor"], revoke: [] }, "not grantable: constructor"],
    ["a key in both arrays", { grant: ["issues", "jobs"], revoke: ["jobs"] }, "page-grants-conflict"],
  ])("refuses %s and writes nothing", async (_label, args, text) => {
    seed("jobs");
    const before = listPageGrants();

    expect(await invoke(ADMIN, args)).toEqual(refusal(text));
    expect(listPageGrants()).toEqual(before);
  });

  it("answers the current set for two empty arrays and writes nothing", async () => {
    seed("jobs");
    const before = listPageGrants();
    // A save, even of the same set, would fail on this trigger.
    dedup.getDb().exec("CREATE TRIGGER no_grant_write BEFORE INSERT ON access_page_grants BEGIN SELECT RAISE(ABORT, 'write'); END");
    try {
      const result = await invoke(ADMIN, { grant: [], revoke: [] });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ granted: ["jobs"], grantable: Object.keys(PAGE_ROUTES) });
      expect(listPageGrants()).toEqual(before);
    } finally {
      dedup.getDb().exec("DROP TRIGGER no_grant_write");
    }
  });

  it("refuses a user caller at the wrapper's role check", async () => {
    expect(await invoke(USER, { grant: ["issues"], revoke: [] })).toEqual(
      refusal("forbidden: set_user_page_grants requires the admin role"),
    );
    expect(listPageGrants()).toEqual([]);
  });

  it.each([
    ["a system caller", SYSTEM],
    ["a human with no subject", NO_SUB],
  ] as const)("refuses %s with the human-admin refusal", async (_label, caller) => {
    expect(await invoke(caller as Caller, { grant: ["issues"], revoke: [] })).toEqual(
      refusal("page-grants-human-admin-required"),
    );
    expect(listPageGrants()).toEqual([]);
  });

  it("returns the first answer on a keyed retry and does not apply the change again", async () => {
    const headers = { "idempotency-key": "restate-set-user-page-grants-retry" };
    const args = { grant: ["issues"], revoke: [] };

    const first = await invoke(ADMIN, args, headers);
    savePageGrants(["jobs"], "other@example.com");
    const second = await invoke(ADMIN, args, headers);

    expect(second).toEqual(first);
    expect((first.structuredContent as { granted: string[] }).granted).toEqual(["issues"]);
    expect(listGrantedPages()).toEqual(["jobs"]);
  });
});
