// AII-2536: create_admin_sign_in_link through the real Restate ingress. The switch is a boot
// snapshot, so this file sets the environment before it imports the tools service — the shared
// tools.restate.test.ts imports the registry statically and must keep the feature off.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type * as ToolsModule from "../../restate/tools.js";
import type { ToolResponse } from "../../restate/tools.js";
import type { Caller } from "../../mcp-identity.js";
import * as dedup from "../../dedup.js";
import { callService, startVariants, stopAll, type RestateEnvironment } from "./harness.js";

const BASE_URL = "https://orchestrator.example";
const ADMIN: Caller = { kind: "human", email: "admin@example.com", sub: "sub-admin", provider: "google", role: "admin", grants: [] };
const USER: Caller = { kind: "human", email: "user@example.com", sub: "sub-user", provider: "google", role: "user", grants: [] };
const SYSTEM: Caller = { kind: "system", email: null, sub: null, provider: null, role: "admin", grants: [] };
const SERVICE_ADMIN: Caller = { kind: "service", email: null, sub: null, provider: null, role: "admin", grants: [] };

let tools: typeof ToolsModule;
let environments: Map<string, RestateEnvironment>;

beforeAll(async () => {
  process.env.ADMIN_SIGN_IN_LINK_ENABLED = "true";
  process.env.OAUTH_REDIRECT_BASE_URL = BASE_URL;
  dedup.getDb();
  tools = await import("../../restate/tools.js");
  environments = await startVariants([tools.orchestratorTools]);
}, 60_000);

afterAll(async () => {
  await stopAll(environments);
  delete process.env.ADMIN_SIGN_IN_LINK_ENABLED;
  delete process.env.OAUTH_REDIRECT_BASE_URL;
});

beforeEach(() => {
  dedup.getDb().prepare("DELETE FROM admin_sign_in_links").run();
});

function rowCount(): number {
  return (dedup.getDb().prepare("SELECT COUNT(*) AS n FROM admin_sign_in_links").get() as { n: number }).n;
}

async function invoke(
  caller: Caller,
  args: Record<string, unknown> = {},
  headers?: Record<string, string>,
): Promise<ToolResponse> {
  const env = environments.get("strict")!;
  return callService<ToolResponse>(env.baseUrl(), "orchestratorTools", "create_admin_sign_in_link", { caller, args }, headers);
}

describe("create_admin_sign_in_link (Restate ingress)", () => {
  it("succeeds for a human admin and returns the link and expiry in structuredContent", async () => {
    const before = Date.now();
    const result = await invoke(ADMIN);
    const after = Date.now();

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toBeDefined();
    const answer = result.structuredContent as { link: string; expiresAt: number };
    expect(JSON.parse(result.content[0].text)).toEqual(answer);
    expect(answer.link).toMatch(new RegExp(`^${BASE_URL}/api/auth/link/[A-Za-z0-9_-]+$`));
    expect(answer.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(answer.expiresAt).toBeLessThanOrEqual(after + 60_000);

    expect(rowCount()).toBe(1);
    const row = dedup.getDb().prepare("SELECT code_hash FROM admin_sign_in_links").get() as { code_hash: string };
    const code = answer.link.slice(answer.link.lastIndexOf("/") + 1);
    expect(row.code_hash).toBe(createHash("sha256").update(code).digest("hex"));
    expect(row.code_hash).not.toBe(code);
  });

  it("rejects any argument: identity arrives only in caller", async () => {
    const env = environments.get("strict")!;
    const response = await fetch(`${env.baseUrl()}/orchestratorTools/create_admin_sign_in_link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ caller: ADMIN, args: { email: ADMIN.email } }),
    });
    expect(response.ok).toBe(false);
    expect(rowCount()).toBe(0);
  });

  it("refuses a human user at the wrapper's role check", async () => {
    const result = await invoke(USER);
    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: create_admin_sign_in_link requires the admin role" }],
    });
    expect(rowCount()).toBe(0);
  });

  it("refuses an ordinary control-plane service caller at the wrapper's role check", async () => {
    const result = await invoke({ ...SERVICE_ADMIN, role: "user" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("forbidden: create_admin_sign_in_link requires the admin role");
    expect(rowCount()).toBe(0);
  });

  it("refuses a system caller even though it carries the admin role", async () => {
    const result = await invoke(SYSTEM);
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "sign-in-link-human-admin-required" }] });
    expect(rowCount()).toBe(0);
  });

  it("refuses a forged-admin service caller before the handler runs", async () => {
    // AII-2511: the tool() wrapper refuses a service caller on a write with no declared grant,
    // so this caller no longer reaches the handler's own human-admin check.
    const result = await invoke(SERVICE_ADMIN);
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "forbidden: create_admin_sign_in_link is not available to a machine caller" }] });
    expect(rowCount()).toBe(0);
  });

  it.each([
    ["no email", { kind: "human", email: null, sub: "s", provider: "google", role: "admin", grants: [] }],
    ["no subject", { kind: "human", email: "a@example.com", sub: null, provider: "google", role: "admin", grants: [] }],
    ["no provider", { kind: "human", email: "a@example.com", sub: "s", provider: null, role: "admin", grants: [] }],
    ["access-code shape", { kind: "human", email: null, sub: null, provider: null, role: "admin", grants: [] }],
  ] as const)("refuses an incomplete human identity (%s)", async (_label, caller) => {
    const result = await invoke(caller as Caller);
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "sign-in-link-human-admin-required" }] });
    expect(rowCount()).toBe(0);
  });

  it("returns the original answer on a keyed retry and writes one row", async () => {
    const headers = { "idempotency-key": "restate-sign-in-link-retry" };
    const first = await invoke(ADMIN, {}, headers);
    const second = await invoke(ADMIN, {}, headers);
    expect(second).toEqual(first);
    expect(rowCount()).toBe(1);
  });
});
