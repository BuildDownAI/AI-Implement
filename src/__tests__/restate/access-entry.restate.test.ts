// AII-2622: add_access_entry through the real Restate ingress. A human admin admits one address;
// a user is refused by the wrapper's role check, and a system caller or an incomplete human
// identity by the handler's human-admin check. A keyed retry returns the first answer and writes
// one audit row.
//
// Run with `npm run test:restate` (binary runtime, no Docker); excluded from `npm test`.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type * as ToolsModule from "../../restate/tools.js";
import type { ToolResponse } from "../../restate/tools.js";
import type { Caller } from "../../mcp-identity.js";
import * as dedup from "../../dedup.js";
import { initAccessAuditTable } from "../../access-audit.js";
import { initAccessEntriesTable, saveAccessEntries } from "../../access-entries.js";
import { callService, startVariants, stopAll, type RestateEnvironment } from "./harness.js";

const ADMIN: Caller = { kind: "human", email: "admin@example.com", sub: "sub-admin", provider: "google", role: "admin", grants: [] };
const USER: Caller = { kind: "human", email: "user@example.com", sub: "sub-user", provider: "google", role: "user", grants: [] };
const SYSTEM: Caller = { kind: "system", email: null, sub: null, provider: null, role: "admin", grants: [] };
const NO_SUB: Caller = { kind: "human", email: "nosub@example.com", sub: null, provider: "google", role: "admin", grants: [] };

let tools: typeof ToolsModule;
let environments: Map<string, RestateEnvironment>;

beforeAll(async () => {
  dedup.getDb();
  // getDb() does not create access_entries or access_audit, and every save writes both.
  initAccessEntriesTable();
  initAccessAuditTable();
  tools = await import("../../restate/tools.js");
  environments = await startVariants([tools.orchestratorTools]);
}, 60_000);

afterAll(async () => {
  await stopAll(environments);
});

beforeEach(() => {
  const db = dedup.getDb();
  db.prepare("DELETE FROM access_entries").run();
  db.prepare("DELETE FROM access_entry_bindings").run();
  db.prepare("DELETE FROM access_audit").run();
  // The self-lockout guard evaluates the saved list, so the admin caller must already be admitted.
  saveAccessEntries([{ kind: "address", value: ADMIN.email!, role: "admin" }], "setup@example.com");
});

function auditRowsBy(actor: string): number {
  return (dedup.getDb().prepare("SELECT COUNT(*) AS n FROM access_audit WHERE actor = ?").get(actor) as { n: number }).n;
}

function entryCount(value: string): number {
  return (dedup.getDb().prepare("SELECT COUNT(*) AS n FROM access_entries WHERE value = ?").get(value) as { n: number }).n;
}

async function invoke(
  caller: Caller,
  args: Record<string, unknown>,
  headers?: Record<string, string>,
): Promise<ToolResponse> {
  const env = environments.get("strict")!;
  return callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "add_access_entry", { caller, args }, headers);
}

describe("add_access_entry (Restate ingress)", () => {
  it("lets a human admin add an address, with one audit row naming the caller", async () => {
    const result = await invoke(ADMIN, { email: " New@Example.com ", role: "user" });

    expect(result.isError).toBeFalsy();
    const answer = result.structuredContent as { status: string; email: string; role: string };
    expect(answer).toEqual({ status: "added", email: "new@example.com", role: "user" });
    expect(JSON.parse(result.content[0].text)).toEqual(answer);
    expect(dedup.getDb().prepare("SELECT value, role FROM access_entries WHERE value = ?").get("new@example.com")).toEqual({
      value: "new@example.com",
      role: "user",
    });
    expect(auditRowsBy(ADMIN.email!)).toBe(1);
  });

  it("refuses a user caller at the wrapper's role check", async () => {
    const result = await invoke(USER, { email: "new@example.com", role: "user" });

    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: add_access_entry requires the admin role" }],
    });
    expect(entryCount("new@example.com")).toBe(0);
  });

  it.each([
    ["a system caller", SYSTEM],
    ["a human with no subject", NO_SUB],
  ] as const)("refuses %s with the human-admin refusal", async (_label, caller) => {
    const result = await invoke(caller as Caller, { email: "new@example.com", role: "user" });

    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "access-entry-human-admin-required" }],
    });
    expect(entryCount("new@example.com")).toBe(0);
  });

  it("returns the first answer on a keyed retry and writes one audit row", async () => {
    const headers = { "idempotency-key": "restate-add-access-entry-retry" };

    const first = await invoke(ADMIN, { email: "retry@example.com", role: "user" }, headers);
    const second = await invoke(ADMIN, { email: "retry@example.com", role: "user" }, headers);

    expect(second).toEqual(first);
    // `added` both times: `unchanged` would mean the step ran again.
    expect((first.structuredContent as { status: string }).status).toBe("added");
    expect(entryCount("retry@example.com")).toBe(1);
    expect(auditRowsBy(ADMIN.email!)).toBe(1);
  });
});
