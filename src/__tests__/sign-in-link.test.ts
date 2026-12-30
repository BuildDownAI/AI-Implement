// AII-2536: the one-time admin sign-in link. Covers the boot-only switch, the store, the public
// redeem route through the real server, the Access-page boundary, the additive migration, and the
// deploy guard that keeps the switch out of every toml a deploy applies.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type * as SignInLinkModule from "../sign-in-link.js";
import type * as SessionModule from "../admin-session.js";
import type * as DedupModule from "../dedup.js";
import type * as AccessEntriesModule from "../access-entries.js";
import { makeAppConfig, makeProvider, makeRegistry } from "./helpers/builders.js";
import { fakeFetch, type Routes } from "./helpers/fake-fetch.js";
import { testDb } from "./helpers/test-db.js";

const request = globalThis.fetch;

const ENV_KEYS = ["ADMIN_SIGN_IN_LINK_ENABLED", "OAUTH_REDIRECT_BASE_URL", "OAUTH_ALLOWED_EMAILS", "OAUTH_ALLOWED_DOMAINS"] as const;
const original: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) original[key] = process.env[key];

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
  vi.restoreAllMocks();
});

const ADMIN = { email: "admin@example.com", sub: "sub-admin", provider: "google", name: "Admin" };
const BASE_URL = "https://orchestrator.example";

type Loaded = {
  link: typeof SignInLinkModule;
  session: typeof SessionModule;
  dedup: typeof DedupModule;
  access: typeof AccessEntriesModule;
};

async function load(tables: "all" | "none" = "all"): Promise<Loaded> {
  const { modules } = await testDb({
    tables,
    modules: {
      link: () => import("../sign-in-link.js"),
      session: () => import("../admin-session.js"),
      dedup: () => import("../dedup.js"),
      access: () => import("../access-entries.js"),
    },
  });
  return modules;
}

function codeOf(link: string): string {
  return link.slice(link.lastIndexOf("/") + 1);
}

describe("the boot-only switch", () => {
  it.each([
    ["unset", undefined],
    ["false", "false"],
    ["TRUE", "TRUE"],
    ["1", "1"],
    ["yes", "yes"],
    ["empty", ""],
  ])("is off for %s and creates nothing", async (_label, value) => {
    if (value !== undefined) process.env.ADMIN_SIGN_IN_LINK_ENABLED = value;
    process.env.OAUTH_REDIRECT_BASE_URL = BASE_URL;
    const { link, dedup } = await load();
    expect(link.SIGN_IN_LINK_CONFIG.enabled).toBe(false);
    const result = link.createSignInLink(ADMIN, 1_000);
    expect(result).toEqual({ ok: false, error: "sign-in-link-disabled" });
    expect((dedup.getDb().prepare("SELECT COUNT(*) AS n FROM admin_sign_in_links").get() as { n: number }).n).toBe(0);
  });

  it("is on only for the exact value true", async () => {
    process.env.ADMIN_SIGN_IN_LINK_ENABLED = "true";
    process.env.OAUTH_REDIRECT_BASE_URL = BASE_URL;
    const { link } = await load();
    expect(link.SIGN_IN_LINK_CONFIG.enabled).toBe(true);
    expect(link.createSignInLink(ADMIN, 1_000).ok).toBe(true);
  });

  it("does not change when process.env changes after the module loads, in either direction", async () => {
    process.env.ADMIN_SIGN_IN_LINK_ENABLED = "true";
    process.env.OAUTH_REDIRECT_BASE_URL = BASE_URL;
    const enabled = await load();
    delete process.env.ADMIN_SIGN_IN_LINK_ENABLED;
    expect(enabled.link.SIGN_IN_LINK_CONFIG.enabled).toBe(true);
    expect(enabled.link.createSignInLink(ADMIN, 1_000).ok).toBe(true);

    process.env.ADMIN_SIGN_IN_LINK_ENABLED = "false";
    const disabled = await load();
    process.env.ADMIN_SIGN_IN_LINK_ENABLED = "true";
    expect(disabled.link.SIGN_IN_LINK_CONFIG.enabled).toBe(false);
    expect(disabled.link.createSignInLink(ADMIN, 1_000)).toEqual({ ok: false, error: "sign-in-link-disabled" });
  });
});

describe("the tool", () => {
  function fakeCtx() {
    return {
      run: async (_name: string, fn: () => unknown) => fn(),
      request: () => ({ target: { handler: "create_admin_sign_in_link" } }),
    } as never;
  }

  async function loadTool() {
    const { modules } = await testDb({
      modules: {
        tools: () => import("../restate/tools.js"),
        link: () => import("../sign-in-link.js"),
        dedup: () => import("../dedup.js"),
      },
    });
    return modules;
  }

  function countLinks(dedup: typeof DedupModule): number {
    return (dedup.getDb().prepare("SELECT COUNT(*) AS n FROM admin_sign_in_links").get() as { n: number }).n;
  }

  // Acceptance claim 1: every value except the exact string `true` is off, proven through the real
  // tool (not only `createSignInLink`), with a fresh module load per value.
  it.each([
    ["unset", undefined],
    ["false", "false"],
    ["TRUE", "TRUE"],
    ["1", "1"],
  ])("refuses with sign-in-link-disabled and creates no row for %s", async (_label, value) => {
    if (value !== undefined) process.env.ADMIN_SIGN_IN_LINK_ENABLED = value;
    process.env.OAUTH_REDIRECT_BASE_URL = BASE_URL;
    const { tools, link, dedup } = await loadTool();
    expect(link.SIGN_IN_LINK_CONFIG.enabled).toBe(false);
    const result = await tools.createAdminSignInLinkTool(fakeCtx(), {
      caller: { kind: "human", email: ADMIN.email, sub: ADMIN.sub, provider: ADMIN.provider, role: "admin", grants: [] },
      args: {},
    });
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "sign-in-link-disabled" }] });
    expect(countLinks(dedup)).toBe(0);
  });

  it("keeps the boot snapshot when process.env changes after import, in both directions", async () => {
    // Off at import, turned on afterwards: the tool still refuses and creates no row.
    process.env.OAUTH_REDIRECT_BASE_URL = BASE_URL;
    const off = await loadTool();
    process.env.ADMIN_SIGN_IN_LINK_ENABLED = "true";
    expect(off.link.SIGN_IN_LINK_CONFIG.enabled).toBe(false);
    expect(await off.tools.createAdminSignInLinkTool(fakeCtx(), {
      caller: { kind: "human", email: ADMIN.email, sub: ADMIN.sub, provider: ADMIN.provider, role: "admin", grants: [] },
      args: {},
    })).toEqual({
      isError: true,
      content: [{ type: "text", text: "sign-in-link-disabled" }],
    });
    expect(countLinks(off.dedup)).toBe(0);

    // On at import, unset afterwards: the tool still creates a link.
    process.env.ADMIN_SIGN_IN_LINK_ENABLED = "true";
    const on = await loadTool();
    delete process.env.ADMIN_SIGN_IN_LINK_ENABLED;
    expect(on.link.SIGN_IN_LINK_CONFIG.enabled).toBe(true);
    const created = await on.tools.createAdminSignInLinkTool(fakeCtx(), {
      caller: { kind: "human", email: ADMIN.email, sub: ADMIN.sub, provider: ADMIN.provider, role: "admin", grants: [] },
      args: {},
    });
    expect(created.isError).toBeFalsy();
    expect(countLinks(on.dedup)).toBe(1);
  });

  it("writes exactly one wrapper audit line, and no code or link, when the switch is on", async () => {
    process.env.ADMIN_SIGN_IN_LINK_ENABLED = "true";
    process.env.OAUTH_REDIRECT_BASE_URL = BASE_URL;
    const { modules } = await testDb({
      modules: { tools: () => import("../restate/tools.js"), dedup: () => import("../dedup.js") },
    });
    const result = await modules.tools.createAdminSignInLinkTool(fakeCtx(), {
      caller: { kind: "human", email: ADMIN.email, sub: ADMIN.sub, provider: ADMIN.provider, role: "admin", grants: [] },
      args: {},
    });
    expect(result.isError).toBeFalsy();
    const answer = result.structuredContent as { link: string; expiresAt: number };
    const code = codeOf(answer.link);
    const lines = vi.mocked(console.log).mock.calls.map((call) => String(call[0]));
    const audit = lines.filter((line) => line.startsWith("[mcp] write tool=create_admin_sign_in_link"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toContain("result=ok");
    // The one write line names the caller's full identity: email (the wrapper's actor), provider, subject.
    expect(audit[0]).toContain(`actor=${ADMIN.email}`);
    expect(audit[0]).toContain(`provider=${ADMIN.provider}`);
    expect(audit[0]).toContain(`sub=${ADMIN.sub}`);
    for (const line of lines) {
      expect(line).not.toContain(code);
      expect(line).not.toContain(answer.link);
    }
  });
});

describe("creation", () => {
  beforeEach(() => {
    process.env.ADMIN_SIGN_IN_LINK_ENABLED = "true";
    process.env.OAUTH_REDIRECT_BASE_URL = BASE_URL;
  });

  it("returns the configured base, the route path and an expiry exactly 60 seconds away", async () => {
    const { link, dedup } = await load();
    const now = 1_000_000;
    const result = link.createSignInLink(ADMIN, now);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.answer.link).toMatch(new RegExp(`^${BASE_URL}/api/auth/link/[A-Za-z0-9_-]+$`));
    expect(result.answer.expiresAt).toBe(now + 60_000);
    expect(link.SignInLinkAnswerSchema.parse(result.answer)).toEqual(result.answer);

    const rows = dedup.getDb().prepare("SELECT * FROM admin_sign_in_links").all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    const row = rows[0];
    const code = codeOf(result.answer.link);
    expect(row.code_hash).toBe(createHash("sha256").update(code).digest("hex"));
    expect(String(row.code_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(row).sort()).toEqual(["code_hash", "created_at", "email", "expires_at", "name", "provider", "sub"]);
    // The plaintext code, the link and any role snapshot are absent from the row.
    expect(JSON.stringify(row)).not.toContain(code);
    expect(JSON.stringify(row)).not.toContain(result.answer.link);
    expect(row).not.toHaveProperty("role");
    expect(row).toMatchObject({ email: ADMIN.email, sub: ADMIN.sub, provider: ADMIN.provider, name: ADMIN.name, created_at: now });
  });

  it("refuses before generating or storing when the base URL is missing", async () => {
    delete process.env.OAUTH_REDIRECT_BASE_URL;
    const { link, dedup } = await load();
    expect(link.SIGN_IN_LINK_CONFIG.baseUrl).toBeNull();
    expect(link.createSignInLink(ADMIN, 1_000)).toEqual({ ok: false, error: "sign-in-link-not-configured" });
    expect((dedup.getDb().prepare("SELECT COUNT(*) AS n FROM admin_sign_in_links").get() as { n: number }).n).toBe(0);
  });

  it("refuses an identity without an email, subject or provider", async () => {
    const { link } = await load();
    expect(link.createSignInLink({ email: "", sub: "s", provider: "google", name: null }, 1_000)).toEqual({ ok: false, error: "sign-in-link-identity-required" });
    expect(link.createSignInLink({ email: "a@b.c", sub: "", provider: "google", name: null }, 1_000)).toEqual({ ok: false, error: "sign-in-link-identity-required" });
    expect(link.createSignInLink({ email: "a@b.c", sub: "s", provider: "", name: null }, 1_000)).toEqual({ ok: false, error: "sign-in-link-identity-required" });
  });

  it("sweeps expired rows on creation", async () => {
    const { link, dedup } = await load();
    dedup.getDb().prepare(
      "INSERT INTO admin_sign_in_links (code_hash, email, sub, provider, name, created_at, expires_at) VALUES (?, ?, ?, ?, NULL, ?, ?)",
    ).run("a".repeat(64), "old@example.com", "s", "google", 1, 2);
    link.createSignInLink(ADMIN, 1_000);
    const rows = dedup.getDb().prepare("SELECT code_hash FROM admin_sign_in_links").all() as Array<{ code_hash: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].code_hash).not.toBe("a".repeat(64));
  });
});

describe("consumption", () => {
  beforeEach(() => {
    process.env.ADMIN_SIGN_IN_LINK_ENABLED = "true";
    process.env.OAUTH_REDIRECT_BASE_URL = BASE_URL;
  });

  it("works one time only", async () => {
    const { link } = await load();
    const created = link.createSignInLink(ADMIN, 1_000);
    if (!created.ok) throw new Error("creation failed");
    const code = codeOf(created.answer.link);
    expect(link.consumeSignInLink(code, 1_001)).toEqual({ email: ADMIN.email, sub: ADMIN.sub, provider: ADMIN.provider, name: ADMIN.name });
    expect(link.consumeSignInLink(code, 1_001)).toBeNull();
  });

  it("treats a code at or after the 60-second expiry as invalid and burns it", async () => {
    const { link, dedup } = await load();
    const created = link.createSignInLink(ADMIN, 1_000);
    if (!created.ok) throw new Error("creation failed");
    const code = codeOf(created.answer.link);
    expect(link.consumeSignInLink(code, created.answer.expiresAt)).toBeNull();
    expect((dedup.getDb().prepare("SELECT COUNT(*) AS n FROM admin_sign_in_links").get() as { n: number }).n).toBe(0);
  });

  it("returns null for an unknown or malformed code", async () => {
    const { link } = await load();
    expect(link.consumeSignInLink("unknown", 1_000)).toBeNull();
    expect(link.consumeSignInLink("", 1_000)).toBeNull();
  });
});

describe("redemption handler", () => {
  class FakeResponse {
    statusCode = 200;
    headers: Record<string, string> = {};
    body = "";
    writeHead(statusCode: number, headers: Record<string, string>): this {
      this.statusCode = statusCode;
      this.headers = headers;
      return this;
    }
    end(body = ""): void {
      this.body = body;
    }
  }

  function redeem(link: typeof SignInLinkModule, code: string, deps: Parameters<typeof link.handleSignInLinkRedeem>[4] = {}) {
    const res = new FakeResponse();
    link.handleSignInLinkRedeem({} as never, res as never, code, false, deps);
    return res;
  }

  beforeEach(() => {
    process.env.ADMIN_SIGN_IN_LINK_ENABLED = "true";
    process.env.OAUTH_REDIRECT_BASE_URL = BASE_URL;
  });

  it("answers the same 404 with both security headers when the switch is off and consumes nothing", async () => {
    const { link, dedup } = await load();
    const created = link.createSignInLink(ADMIN, 1_000);
    if (!created.ok) throw new Error("creation failed");
    const disabled = { ...link.SIGN_IN_LINK_CONFIG, enabled: false };
    const res = redeem(link, codeOf(created.answer.link), { config: disabled });
    expect(res.statusCode).toBe(404);
    expect(res.body).toBe(JSON.stringify({ error: "Not found" }));
    expect(res.headers["Cache-Control"]).toBe("no-store");
    expect(res.headers["Referrer-Policy"]).toBe("no-referrer");
    expect(res.headers["Set-Cookie"]).toBeUndefined();
    expect((dedup.getDb().prepare("SELECT COUNT(*) AS n FROM admin_sign_in_links").get() as { n: number }).n).toBe(1);
  });

  it("refuses and consumes when the allowlist is unavailable", async () => {
    const { link } = await load();
    const created = link.createSignInLink(ADMIN, 1_000);
    if (!created.ok) throw new Error("creation failed");
    const res = redeem(link, codeOf(created.answer.link), {
      now: () => 1_001,
      recheck: () => ({ status: "unavailable" }),
      allowlistAvailable: () => true,
    });
    expect(res.statusCode).toBe(404);
    expect(res.headers["Set-Cookie"]).toBeUndefined();
    expect(link.consumeSignInLink(codeOf(created.answer.link), 1_001)).toBeNull();
  });

  it("refuses and consumes when a real allowlist refresh fails while a cached admin match remains", async () => {
    process.env.OAUTH_ALLOWED_EMAILS = ADMIN.email;
    const { link, access, dedup } = await load();
    // Prime the cache with a successful read; the admin is admitted from it.
    access.refreshEffectiveAllowlist();
    expect(access.isAllowlistReadAvailable()).toBe(true);
    expect(access.recheckIdentity(ADMIN)).toMatchObject({ status: "ok" });

    const created = link.createSignInLink(ADMIN, 1_000);
    if (!created.ok) throw new Error("creation failed");

    // Make the next read fail for real: the tables the allowlist reads are gone.
    dedup.getDb().exec("ALTER TABLE access_entries RENAME TO access_entries_unavailable");
    dedup.getDb().exec("ALTER TABLE access_entry_bindings RENAME TO access_entry_bindings_unavailable");
    access.refreshEffectiveAllowlist();
    expect(access.isAllowlistReadAvailable()).toBe(false);
    // The last good list still names the admin — the exact gap this guards: recheck alone answers ok.
    expect(access.recheckIdentity(ADMIN)).toMatchObject({ status: "ok" });

    const res = redeem(link, codeOf(created.answer.link), { now: () => 1_001 });
    expect(res.statusCode).toBe(404);
    expect(res.body).toBe(JSON.stringify({ error: "Not found" }));
    expect(res.headers["Set-Cookie"]).toBeUndefined();
    // The presented code is spent even though it was never accepted.
    expect(link.consumeSignInLink(codeOf(created.answer.link), 1_001)).toBeNull();
    expect((dedup.getDb().prepare("SELECT COUNT(*) AS n FROM admin_sessions").get() as { n: number }).n).toBe(0);
  });

  it("refuses and consumes when the identity is denied or no longer an admin", async () => {
    const { link } = await load();
    for (const role of ["user"] as const) {
      const created = link.createSignInLink(ADMIN, 1_000);
      if (!created.ok) throw new Error("creation failed");
      const code = codeOf(created.answer.link);
      const res = redeem(link, code, {
        now: () => 1_001,
        recheck: () => ({ status: "ok", entry: { kind: "address", value: ADMIN.email, role, bindings: [], addedAt: 0, addedBy: null } }),
        allowlistAvailable: () => true,
      });
      expect(res.statusCode).toBe(404);
      expect(res.headers["Set-Cookie"]).toBeUndefined();
      expect(link.consumeSignInLink(code, 1_001)).toBeNull();
    }
    const created = link.createSignInLink(ADMIN, 1_000);
    if (!created.ok) throw new Error("creation failed");
    expect(redeem(link, codeOf(created.answer.link), {
      now: () => 1_001,
      recheck: () => ({ status: "denied" }),
      allowlistAvailable: () => true,
    }).statusCode).toBe(404);
  });

  it("mints a marked session, sets the cookie and redirects to /admin on a good code", async () => {
    const { link } = await load();
    const created = link.createSignInLink(ADMIN, 1_000);
    if (!created.ok) throw new Error("creation failed");
    const sessions: unknown[] = [];
    const lines: string[] = [];
    const res = redeem(link, codeOf(created.answer.link), {
      now: () => 1_001,
      recheck: () => ({ status: "ok", entry: { kind: "address", value: ADMIN.email, role: "admin", bindings: [], addedAt: 0, addedBy: null } }),
      allowlistAvailable: () => true,
      createSession: ((identity: unknown, opts: unknown) => {
        sessions.push({ identity, opts });
        return "token-123";
      }) as never,
      log: (line) => lines.push(line),
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.Location).toBe("/admin");
    expect(res.headers["Cache-Control"]).toBe("no-store");
    expect(res.headers["Referrer-Policy"]).toBe("no-referrer");
    expect(res.headers["Set-Cookie"]).toContain("ai_admin_session=token-123");
    expect(res.headers["Set-Cookie"]).toContain("HttpOnly");
    expect(res.headers["Set-Cookie"]).toContain("SameSite=Lax");
    expect(res.headers["Set-Cookie"]).toContain("Path=/");
    expect(res.headers["Set-Cookie"]).toContain("Max-Age=86400");
    expect(sessions).toEqual([{ identity: { email: ADMIN.email, sub: ADMIN.sub, provider: ADMIN.provider, name: ADMIN.name }, opts: { signInLink: true } }]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(ADMIN.email);
    expect(lines[0]).toContain(ADMIN.provider);
    expect(lines[0]).toContain(ADMIN.sub);
    expect(lines[0]).not.toContain(codeOf(created.answer.link));
    expect(lines[0]).not.toContain(created.answer.link);
  });
});

describe("the real server route", () => {
  async function serve(env: { enabled?: string; emails?: string } = {}, routes: Routes = {}) {
    if (env.enabled !== undefined) process.env.ADMIN_SIGN_IN_LINK_ENABLED = env.enabled;
    process.env.OAUTH_REDIRECT_BASE_URL = BASE_URL;
    process.env.OAUTH_ALLOWED_EMAILS = env.emails ?? ADMIN.email;
    const { modules } = await testDb({
      modules: {
        index: () => import("../index.js"),
        link: () => import("../sign-in-link.js"),
        session: () => import("../admin-session.js"),
        access: () => import("../access-entries.js"),
        dedup: () => import("../dedup.js"),
      },
    });
    fakeFetch(routes).install();
    const server = modules.index.startServer(
      makeAppConfig({ healthPort: 0, adminAccessCode: "test-access-code", oauthRedirectBaseUrl: BASE_URL }),
      makeRegistry({ provider: makeProvider() }),
      null,
      null,
    );
    onTestFinished(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
    if (!server.listening) await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base, ...modules };
  }

  async function mint(link: typeof SignInLinkModule, now = Date.now()) {
    const created = link.createSignInLink(ADMIN, now);
    if (!created.ok) throw new Error(`creation failed: ${created.error}`);
    return created.answer;
  }

  // Acceptance claim 1: the public route is inert for every value except the exact string
  // `true`, proven with a fresh server and module load per value.
  it.each([
    ["unset", undefined],
    ["false", "false"],
    ["TRUE", "TRUE"],
    ["1", "1"],
  ])("answers the same 404, with no cookie and no row, for the switch value %s", async (_label, value) => {
    const { base, link, dedup } = await serve({ enabled: value });
    expect(link.SIGN_IN_LINK_CONFIG.enabled).toBe(false);
    expect(link.createSignInLink(ADMIN, Date.now())).toEqual({ ok: false, error: "sign-in-link-disabled" });

    // An unknown code is the ordinary case: the request creates no row and sets no cookie.
    const unknown = await request(`${base}/api/auth/link/anything`, { redirect: "manual" });
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toBe(JSON.stringify({ error: "Not found" }));
    expect(unknown.headers.get("set-cookie")).toBeNull();
    expect(unknown.headers.get("cache-control")).toBe("no-store");
    expect(unknown.headers.get("referrer-policy")).toBe("no-referrer");
    expect((dedup.getDb().prepare("SELECT COUNT(*) AS n FROM admin_sign_in_links").get() as { n: number }).n).toBe(0);

    // Even a code that really is in the store is refused and left unconsumed, so the route is
    // provably short-circuiting on the switch rather than merely failing to find the code.
    const storedCode = `stored-while-${_label}`;
    insertCode(dedup, storedCode);
    const stored = await request(`${base}/api/auth/link/${storedCode}`, { redirect: "manual" });
    expect(stored.status).toBe(404);
    expect(await stored.text()).toBe(JSON.stringify({ error: "Not found" }));
    expect(stored.headers.get("set-cookie")).toBeNull();
    expect((dedup.getDb().prepare("SELECT COUNT(*) AS n FROM admin_sign_in_links").get() as { n: number }).n).toBe(1);
    expect((dedup.getDb().prepare("SELECT COUNT(*) AS n FROM admin_sessions").get() as { n: number }).n).toBe(0);
  });

  it("sets a 24-hour session cookie, redirects, and that session reads /api/mappings", async () => {
    const { base, link } = await serve({ enabled: "true" });
    const answer = await mint(link);
    const res = await request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("ai_admin_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=86400");
    expect(setCookie).not.toContain("Secure");

    const cookie = setCookie.split(";")[0];
    const mappings = await request(`${base}/api/mappings`, { headers: { cookie } });
    expect(mappings.status).toBe(200);

    const identity = (await (await request(`${base}/api/session-identity`, { headers: { cookie } })).json()) as { authMethod: string; email: string };
    expect(identity.authMethod).toBe("sign-in-link");
    expect(identity.email).toBe(ADMIN.email);

    // A second GET on the same link is indistinguishable from an unknown code.
    const replay = await request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" });
    expect(replay.status).toBe(404);
    expect(replay.headers.get("set-cookie")).toBeNull();
    expect(await replay.text()).toBe(JSON.stringify({ error: "Not found" }));
  });

  it("answers 404 for an expired link", async () => {
    const { base, link } = await serve({ enabled: "true" });
    const answer = await mint(link, Date.now() - 60_001);
    const res = await request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("refuses a link whose identity is removed from the allowlist between create and redeem", async () => {
    const { base, link, access } = await serve({ enabled: "true" });
    const answer = await mint(link);
    access.saveAccessEntries([{ kind: "address", value: "boss@example.com", role: "admin" }], null);
    const res = await request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("refuses a link whose identity is demoted between create and redeem", async () => {
    const { base, link, access } = await serve({ enabled: "true" });
    const answer = await mint(link);
    access.saveAccessEntries([
      { kind: "address", value: ADMIN.email, role: "user" },
      { kind: "address", value: "boss@example.com", role: "admin" },
    ], null);
    const res = await request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  function insertCode(dedup: Loaded["dedup"], code: string, expiresAt = Date.now() + 60_000): void {
    dedup.getDb().prepare(
      "INSERT INTO admin_sign_in_links (code_hash, email, sub, provider, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(createHash("sha256").update(code).digest("hex"), ADMIN.email, ADMIN.sub, ADMIN.provider, ADMIN.name, Date.now(), expiresAt);
  }

  it("refuses a link whose bound subject was rebound to someone else between create and redeem", async () => {
    const { base, link, access, dedup } = await serve({ enabled: "true" });
    const answer = await mint(link);
    access.saveAccessEntries([{ kind: "address", value: ADMIN.email, role: "admin" }], null);
    dedup.getDb().prepare(
      "INSERT OR REPLACE INTO access_entry_bindings (value, provider, subject, bound_at) VALUES (?, ?, ?, ?)",
    ).run(ADMIN.email, "google", "someone-else", Date.now());
    access.refreshEffectiveAllowlist();
    const res = await request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("answers the same 404 for unknown and malformed codes, with both security headers", async () => {
    const { base } = await serve({ enabled: "true" });
    for (const code of ["no-such-code", "%E0%A4%A"]) {
      const res = await request(`${base}/api/auth/link/${code}`, { redirect: "manual" });
      expect(res.status, code).toBe(404);
      expect(await res.text()).toBe(JSON.stringify({ error: "Not found" }));
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    }
  });

  it("lets exactly one of two concurrent GETs win", async () => {
    const { base, link } = await serve({ enabled: "true" });
    const answer = await mint(link);
    const [a, b] = await Promise.all([
      request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" }),
      request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([302, 404]);
    const winner = a.status === 302 ? a : b;
    const loser = a.status === 302 ? b : a;
    expect(winner.headers.get("set-cookie")).toContain("ai_admin_session=");
    expect(loser.headers.get("set-cookie")).toBeNull();
  });

  it("adds Secure to the cookie only when the request arrives over forwarded HTTPS", async () => {
    const { base, link } = await serve({ enabled: "true" });
    const answer = await mint(link);
    const res = await request(`${base}/api/auth/link/${codeOf(answer.link)}`, {
      redirect: "manual",
      headers: { "x-forwarded-proto": "https" },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("set-cookie")).toContain("Secure");
  });

  it("keeps the boot snapshot when process.env changes after import, in both directions", async () => {
    const off = await serve({ enabled: "false" });
    process.env.ADMIN_SIGN_IN_LINK_ENABLED = "true";
    insertCode(off.dedup, "code-while-off");
    expect((await request(`${off.base}/api/auth/link/code-while-off`, { redirect: "manual" })).status).toBe(404);

    const on = await serve({ enabled: "true" });
    const answer = await mint(on.link);
    delete process.env.ADMIN_SIGN_IN_LINK_ENABLED;
    expect((await request(`${on.base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" })).status).toBe(302);
  });

  it("revokes the link session when the identity is removed after a successful redeem", async () => {
    const { base, link, access } = await serve({ enabled: "true" });
    const answer = await mint(link);
    const redeemed = await request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" });
    const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0];
    expect((await request(`${base}/api/mappings`, { headers: { cookie } })).status).toBe(200);

    access.saveAccessEntries([{ kind: "address", value: "boss@example.com", role: "admin" }], null);
    expect((await request(`${base}/api/mappings`, { headers: { cookie } })).status).toBe(401);
  });

  it("removes admin-only access when the identity is demoted after a successful redeem", async () => {
    const { base, link, access } = await serve({ enabled: "true" });
    const answer = await mint(link);
    const redeemed = await request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" });
    const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0];
    expect((await request(`${base}/api/access`, { headers: { cookie } })).status).toBe(200);

    access.saveAccessEntries([
      { kind: "address", value: ADMIN.email, role: "user" },
      { kind: "address", value: "boss@example.com", role: "admin" },
    ], null);
    expect((await request(`${base}/api/access`, { headers: { cookie } })).status).toBe(403);
  });

  it("keeps the Access page read-only for a link session, server-side", async () => {
    const { base, link } = await serve({ enabled: "true" });
    const answer = await mint(link);
    const redeemed = await request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" });
    const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0];

    const page = (await (await request(`${base}/api/access`, { headers: { cookie } })).json()) as { canEdit: boolean };
    expect(page.canEdit).toBe(false);

    for (const [path, body] of [
      ["/api/access", { entries: [] }],
      ["/api/access/clear-bindings", { value: ADMIN.email }],
      ["/api/access-grants", { pages: [] }],
    ] as const) {
      const res = await request(`${base}${path}`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(res.status, path).toBe(403);
    }
    // Refused before the body is parsed: a malformed body is still 403, not 400.
    const malformed = await request(`${base}/api/access`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: "{not json",
    });
    expect(malformed.status).toBe(403);

    // Other ordinary admin routes stay usable.
    expect((await request(`${base}/api/mappings`, { headers: { cookie } })).status).toBe(200);
  });

  it("refuses add_access_entry for a link session, direct and wrapped, server-side", async () => {
    const { base, link, dedup } = await serve(
      { enabled: "true" },
      {
        // The wrapped path checks the inner name against the discovered catalogue first.
        "GET /services/orchestratorTools": {
          json: {
            handlers: [
              {
                name: "add_access_entry",
                documentation: "add_access_entry.",
                metadata: { "mcp.type": "tool", "mcp.role": "admin", "mcp.operation": "write" },
                input_json_schema: { properties: { args: { type: "object", properties: {} } } },
              },
            ],
          },
        },
      },
    );
    const answer = await mint(link);
    const redeemed = await request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" });
    const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0];

    const add = { email: "newcomer@example.com", role: "admin" };
    const refusal = { error: "A sign-in-link session cannot edit the access list" };

    const direct = await request(`${base}/api/tools/add_access_entry`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ args: add }),
    });
    expect(direct.status).toBe(403);
    expect(await direct.json()).toEqual(refusal);

    const wrapped = await request(`${base}/api/tools/call_orchestrator_tool`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ args: { name: "add_access_entry", arguments: add } }),
    });
    expect(wrapped.status).toBe(403);
    expect(await wrapped.json()).toEqual(refusal);

    // Neither path reached the handler, so no address was stored.
    expect((dedup.getDb().prepare("SELECT COUNT(*) AS n FROM access_entries").get() as { n: number }).n).toBe(0);
  });

  it("refuses set_user_page_grants for a link session, direct and wrapped, server-side", async () => {
    const { base, link, dedup } = await serve(
      { enabled: "true" },
      {
        // The wrapped path checks the inner name against the discovered catalogue first.
        "GET /services/orchestratorTools": {
          json: {
            handlers: [
              {
                name: "set_user_page_grants",
                documentation: "set_user_page_grants.",
                metadata: { "mcp.type": "tool", "mcp.role": "admin", "mcp.operation": "write" },
                input_json_schema: { properties: { args: { type: "object", properties: {} } } },
              },
            ],
          },
        },
      },
    );
    const { initAccessPageGrantsTable } = await import("../access-page-grants.js");
    initAccessPageGrantsTable();
    const answer = await mint(link);
    const redeemed = await request(`${base}/api/auth/link/${codeOf(answer.link)}`, { redirect: "manual" });
    const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0];

    const change = { grant: ["issues"], revoke: [] };
    const refusal = { error: "A sign-in-link session cannot edit grants" };

    const direct = await request(`${base}/api/tools/set_user_page_grants`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ args: change }),
    });
    expect(direct.status).toBe(403);
    expect(await direct.json()).toEqual(refusal);

    const wrapped = await request(`${base}/api/tools/call_orchestrator_tool`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ args: { name: "set_user_page_grants", arguments: change } }),
    });
    expect(wrapped.status).toBe(403);
    expect(await wrapped.json()).toEqual(refusal);

    expect((dedup.getDb().prepare("SELECT COUNT(*) AS n FROM access_page_grants").get() as { n: number }).n).toBe(0);
  });

  it("keeps an ordinary SSO session editable on the Access page", async () => {
    const { base, session } = await serve({ enabled: "false" });
    const token = session.createSession(ADMIN);
    const cookie = `ai_admin_session=${encodeURIComponent(token)}`;
    const page = (await (await request(`${base}/api/access`, { headers: { cookie } })).json()) as { canEdit: boolean };
    expect(page.canEdit).toBe(true);
    const identity = (await (await request(`${base}/api/session-identity`, { headers: { cookie } })).json()) as { authMethod: string };
    expect(identity.authMethod).toBe("sso");
  });
});

describe("the additive migration", () => {
  it("adds the marker with a default and keeps an old two-column row", async () => {
    const { modules, path, reopen } = await testDb({
      tables: "none",
      modules: {
        dedup: () => import("../dedup.js"),
        session: () => import("../admin-session.js"),
      },
    });
    const old = new Database(path);
    old.exec("CREATE TABLE admin_sessions (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)");
    old.prepare("INSERT INTO admin_sessions (token, expires_at) VALUES (?, ?)").run("old-token", Date.now() + 60_000);
    old.exec(`
      CREATE TABLE admin_sign_in_links (
        code_hash TEXT PRIMARY KEY, email TEXT NOT NULL, sub TEXT NOT NULL, provider TEXT NOT NULL,
        name TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
      )
    `);
    old.prepare(
      "INSERT INTO admin_sign_in_links (code_hash, email, sub, provider, name, created_at, expires_at) VALUES (?, ?, ?, ?, NULL, ?, ?)",
    ).run("b".repeat(64), ADMIN.email, ADMIN.sub, ADMIN.provider, 1, 2);
    old.close();

    const db = modules.dedup.getDb();
    const columns = db.prepare("PRAGMA table_info(admin_sessions)").all() as Array<{ name: string }>;
    expect(columns.map((c) => c.name)).toContain("sign_in_link");
    const row = db.prepare("SELECT token, sign_in_link FROM admin_sessions WHERE token = ?").get("old-token") as { token: string; sign_in_link: number };
    expect(row).toEqual({ token: "old-token", sign_in_link: 0 });
    expect(modules.session.resolveSession("old-token")).toEqual({ identity: null, signInLink: false });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'admin_sign_in_links'").get()).toBeTruthy();
    // Boot sweeps the expired row the old database carried.
    expect(db.prepare("SELECT COUNT(*) AS n FROM admin_sign_in_links").get()).toEqual({ n: 0 });
    // The named insert still works, so an older orchestrator can write after a rollback.
    db.prepare("INSERT INTO admin_sessions (token, expires_at) VALUES (?, ?)").run("rollback-token", Date.now() + 60_000);
    expect(modules.session.resolveSession("rollback-token")).toEqual({ identity: null, signInLink: false });

    // A second initialization preserves both rows and the column's meaning.
    const reopened = await reopen();
    expect(reopened.session.resolveSession("old-token")).toEqual({ identity: null, signInLink: false });
    expect(reopened.session.resolveSession("rollback-token")).toEqual({ identity: null, signInLink: false });
  });
});

describe("the deploy guard", () => {
  function tomlFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...tomlFiles(full));
      else if (entry.isFile() && entry.name.endsWith(".toml")) out.push(full);
    }
    return out;
  }

  it("finds ADMIN_SIGN_IN_LINK_ENABLED in no fly.toml or clients/**/*.toml", () => {
    const files = [join(process.cwd(), "fly.toml"), ...tomlFiles(join(process.cwd(), "clients"))];
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(file, "utf8"), file).not.toContain("ADMIN_SIGN_IN_LINK_ENABLED");
    }
  });
});
