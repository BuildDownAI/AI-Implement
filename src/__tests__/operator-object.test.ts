// Unit suite for the Operator object (AII-709). No Docker: the `unavailable` path
// against an unroutable ingress and the outcome-mapping in `RestateRefreshAuthority`
// are pure/injectable, and `decideRefresh` is the state-table branch factored out as a
// pure function of state and time — including the exact grace-window boundary, which a
// real container can only exercise with an actual 30-second wait. Concurrency and the
// alwaysReplay equivalence are covered against a real Restate container in
// operator-object.restate.test.ts, per the operator rule in docs/restate.md.
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

// Mocked so rotate()'s allowlist re-check and auth-event emission don't need the
// access_entries table or a real event sink for every test in this file — most tests
// exercise paths before either is reached. Individual tests override the return value.
vi.mock("../access-entries.js", () => ({
  getEffectiveAllowlist: vi.fn(),
  matchAccessEntryOrOrgClaim: vi.fn(),
}));
vi.mock("../mcp-auth-events.js", () => ({
  recordAuthEvent: vi.fn(),
  resolveClientPath: vi.fn(() => "unknown"),
}));

import crypto from "node:crypto";
import type { ObjectContext } from "@restatedev/restate-sdk";
import { decideRefresh, deriveNextRefreshToken, GRACE_MS, operatorObject, type FamilyState } from "../restate/operator-object.js";
import type * as OperatorObjectModule from "../restate/operator-object.js";
import type * as AccessEntriesModule from "../access-entries.js";
import type * as AuthEventsModule from "../mcp-auth-events.js";
import type * as DedupModule from "../dedup.js";
import type * as DeployHoldModule from "../deploy-hold.js";
import { fakeFetch, hangUntilAborted, type Reply, type Routes } from "./helpers/fake-fetch.js";
import { testDb } from "./helpers/test-db.js";

// An arbitrary high loopback port nothing listens on: connections fail fast with
// ECONNREFUSED rather than hanging, which is what "unroutable ingress" needs to test.
const UNROUTABLE_INGRESS = "http://127.0.0.1:59999";
const TEST_SECRET = "test-app-private-key";

const ADMITTING_ENTRY: AccessEntriesModule.AccessEntry = {
  kind: "address",
  value: "ada@eudoxus.ai",
  role: "user",
  bindings: [],
  addedAt: 0,
  addedBy: null,
};

// Imported per test after the registry reset, so each reads this test's database and each test
// configures the mocked modules the authority actually imports.
let RestateRefreshAuthority: typeof OperatorObjectModule.RestateRefreshAuthority;
let getEffectiveAllowlist: typeof AccessEntriesModule.getEffectiveAllowlist;
let matchAccessEntryOrOrgClaim: typeof AccessEntriesModule.matchAccessEntryOrOrgClaim;
let recordAuthEvent: typeof AuthEventsModule.recordAuthEvent;
let getDb: typeof DedupModule.getDb;
let deployHold: typeof DeployHoldModule;

beforeEach(async () => {
  const { modules } = await testDb({
    modules: {
      operator: () => import("../restate/operator-object.js"),
      accessEntries: () => import("../access-entries.js"),
      authEvents: () => import("../mcp-auth-events.js"),
      dedup: () => import("../dedup.js"),
      deployHold: () => import("../deploy-hold.js"),
    },
  });
  ({ RestateRefreshAuthority } = modules.operator);
  ({ getEffectiveAllowlist, matchAccessEntryOrOrgClaim } = modules.accessEntries);
  ({ recordAuthEvent } = modules.authEvents);
  ({ getDb } = modules.dedup);
  deployHold = modules.deployHold;

  // Default: the allowlist admits whoever is presented. Tests of the allowlist re-check
  // itself override this with mockReturnValueOnce.
  vi.mocked(getEffectiveAllowlist).mockReturnValue({ entries: [], source: "env" });
  vi.mocked(matchAccessEntryOrOrgClaim).mockReturnValue(ADMITTING_ENTRY);
  vi.mocked(recordAuthEvent).mockClear();
});

function authorityWithFetch(fetchImpl: typeof fetch, accessTokenTtlMs = 60 * 60 * 1000): InstanceType<typeof RestateRefreshAuthority> {
  return new RestateRefreshAuthority({ ingressBaseUrl: UNROUTABLE_INGRESS, fetchImpl, accessTokenTtlMs, refreshKeySecret: TEST_SECRET });
}

/** The Operator object's ingress for client `c1`, keyed by handler name. */
function ingress(handlers: Partial<Record<"identity" | "refresh" | "revoke" | "issue" | "describe", Reply>>) {
  const routes: Routes = {};
  for (const [handler, reply] of Object.entries(handlers)) routes[`POST /Operator/c1/${handler}`] = reply;
  return fakeFetch(routes);
}

/**
 * vitest's fake timers do not intercept Node's AbortSignal.timeout — verified empirically,
 * it schedules through an internal timer rather than the patchable global setTimeout — so
 * this bounds the wait by stubbing AbortSignal.timeout's own implementation instead of the
 * clock. Asserts the exact ms value production code passes, then fires the abort on the next
 * microtask so the test does not block on real wall-clock time.
 */
function stubAbortTimeout(expectedMs: number): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    expect(ms).toBe(expectedMs);
    const controller = new AbortController();
    queueMicrotask(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
    return controller.signal;
  });
}

describe("deriveNextRefreshToken", () => {
  it("is deterministic, 64 hex chars, and differs per token and per key", () => {
    const a = deriveNextRefreshToken("t1", "k1");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(deriveNextRefreshToken("t1", "k1")).toBe(a);
    expect(deriveNextRefreshToken("t2", "k1")).not.toBe(a);
    expect(deriveNextRefreshToken("t1", "k2")).not.toBe(a);
  });
});

describe("GRACE_MS", () => {
  it("is 30 seconds, exported for tests", () => {
    expect(GRACE_MS).toBe(30_000);
  });
});

describe("decideRefresh — the state-table branch, as a pure function", () => {
  function family(overrides: Partial<FamilyState> = {}): FamilyState {
    return {
      currentHash: "current-hash",
      previousHash: "previous-hash",
      rotatedAt: 1_000_000,
      expiresAt: 1_000_000 + 30 * 24 * 60 * 60 * 1000,
      ...overrides,
    };
  }

  it("no family (unknown/never issued) → replay, nothing to clear", () => {
    expect(decideRefresh(null, "anything", 1_000_000)).toEqual({ kind: "replay", clear: false });
  });

  it("presented hash equals current → rotate", () => {
    expect(decideRefresh(family(), "current-hash", 1_000_000)).toEqual({ kind: "rotate" });
  });

  it("presented hash equals previous, exactly at the GRACE_MS boundary (inclusive) → concurrent", () => {
    const f = family({ rotatedAt: 1_000_000 });
    expect(decideRefresh(f, "previous-hash", 1_000_000 + GRACE_MS)).toEqual({ kind: "concurrent" });
  });

  it("presented hash equals previous, one tick past the GRACE_MS boundary → replay, clears", () => {
    const f = family({ rotatedAt: 1_000_000 });
    expect(decideRefresh(f, "previous-hash", 1_000_000 + GRACE_MS + 1)).toEqual({ kind: "replay", clear: true });
  });

  it("presented hash equals previous, well within the window → concurrent", () => {
    const f = family({ rotatedAt: 1_000_000 });
    expect(decideRefresh(f, "previous-hash", 1_000_000 + 5)).toEqual({ kind: "concurrent" });
  });

  it("unknown hash against a live family → replay, does not clear (must not wipe a legitimate family)", () => {
    expect(decideRefresh(family(), "forged-hash", 1_000_000)).toEqual({ kind: "replay", clear: false });
  });

  it("expiresAt passed takes priority over a current-hash match → expired", () => {
    const f = family({ expiresAt: 999_999 });
    expect(decideRefresh(f, "current-hash", 1_000_000)).toEqual({ kind: "expired" });
  });

  it("expiresAt passed takes priority over a previous-hash-within-grace match → expired", () => {
    const f = family({ expiresAt: 999_999, rotatedAt: 999_990 });
    expect(decideRefresh(f, "previous-hash", 1_000_000)).toEqual({ kind: "expired" });
  });

  it("a family with no previousHash yet (fresh issue) never matches a previous-hash presentation", () => {
    const f = family({ previousHash: null });
    expect(decideRefresh(f, "previous-hash", 1_000_000)).toEqual({ kind: "replay", clear: false });
  });
});

// restate.object()'s public VirtualObjectDefinition type declares only `name` — the
// registered handler functions live on a runtime-only `object` property (verified against
// the installed @restatedev/restate-sdk: `object()` returns
// `Object.assign({ name, object: routes, ... }, { _kind, _handlers })`). This cast is how
// this file reaches the real `refresh` handler — the one AII-727 asks for, so a deleted
// `ctx.clearAll()` fails this suite — rather than duplicating its logic or only exercising
// decideRefresh, which doesn't call clearAll at all.
type RefreshHandler = (ctx: ObjectContext, request: { presentedHash: string; nextHash: string }) => Promise<unknown>;
type DropHandler = (ctx: ObjectContext) => Promise<boolean>;
const realDrop: DropHandler = (operatorObject as unknown as { object: { dropLegacyToken: DropHandler } }).object.dropLegacyToken;
const realRefresh: RefreshHandler = (operatorObject as unknown as { object: { refresh: RefreshHandler } }).object.refresh;

/**
 * A minimal fake ObjectContext: only the calls the real `refresh` handler makes.
 * `clearAllCalls()` is a callback rather than a plain field — a destructured field would
 * capture clearAllCalls's value at fake-construction time, before the handler under test
 * has run, and never update.
 */
function fakeObjectContext(
  state: { email?: string; sub?: string; provider?: string; family?: FamilyState | null },
  now: number | (() => number),
): { ctx: ObjectContext; clearAllCalls: () => number; store: Map<string, unknown> } {
  const clock = typeof now === "function" ? now : () => now;
  const store = new Map<string, unknown>(
    Object.entries(state).filter(([, value]) => value !== undefined) as Array<[string, unknown]>,
  );
  let clearAllCalls = 0;
  const ctx = {
    get: async <T>(key: string): Promise<T | null> => (store.has(key) ? (store.get(key) as T) : null),
    set: <T>(key: string, value: T): void => {
      store.set(key, value);
    },
    clearAll: (): void => {
      clearAllCalls += 1;
      store.clear();
    },
    date: { now: async (): Promise<number> => clock() },
  } as unknown as ObjectContext;
  return { ctx, clearAllCalls: () => clearAllCalls, store };
}

describe("refresh (real handler, via a fake ObjectContext) — stale-hash clearAll (AII-727)", () => {
  function staleFamily(rotatedAt: number): FamilyState {
    return {
      currentHash: "current-hash",
      previousHash: "previous-hash",
      rotatedAt,
      expiresAt: rotatedAt + 30 * 24 * 60 * 60 * 1000,
    };
  }

  it("one tick past GRACE_MS: the real handler calls ctx.clearAll() and reports replay", async () => {
    const rotatedAt = 1_000_000;
    const { ctx, clearAllCalls } = fakeObjectContext({ family: staleFamily(rotatedAt) }, rotatedAt + GRACE_MS + 1);

    const result = await realRefresh(ctx, { presentedHash: "previous-hash", nextHash: "current-hash" });

    expect(result).toEqual({ status: "replay" });
    expect(clearAllCalls()).toBe(1);
  });

  it("exactly at the GRACE_MS boundary: the real handler does not call ctx.clearAll() and hands back the current pair", async () => {
    const rotatedAt = 1_000_000;
    const { ctx, clearAllCalls } = fakeObjectContext(
      { email: "ada@eudoxus.ai", sub: "sub-1", provider: "google", family: staleFamily(rotatedAt) },
      rotatedAt + GRACE_MS,
    );

    const result = await realRefresh(ctx, { presentedHash: "previous-hash", nextHash: "current-hash" });

    expect(result).toMatchObject({ status: "ok" });
    expect(result).not.toHaveProperty("token");
    expect(clearAllCalls()).toBe(0);
  });

  it("a concurrent call whose nextHash differs from currentHash answers unavailable and changes nothing", async () => {
    const rotatedAt = 1_000_000;
    const { ctx, clearAllCalls, store } = fakeObjectContext({ family: staleFamily(rotatedAt) }, rotatedAt + 1);
    const before = structuredClone(store.get("family"));

    const result = await realRefresh(ctx, { presentedHash: "previous-hash", nextHash: "other-hash" });

    expect(result).toEqual({ status: "unavailable" });
    expect(clearAllCalls()).toBe(0);
    expect(store.get("family")).toEqual(before);
  });

  it("rotate stores nextHash as current and the presented hash as previous; a legacy family is rewritten without currentToken", async () => {
    const legacy = { ...staleFamily(1_000_000), currentToken: "legacy-raw" } as FamilyState;
    const { ctx, store } = fakeObjectContext({ family: legacy }, 1_000_500);

    const result = await realRefresh(ctx, { presentedHash: "current-hash", nextHash: "next-hash" });

    expect(result).toMatchObject({ status: "ok" });
    const written = store.get("family") as Record<string, unknown>;
    expect(written).toMatchObject({ currentHash: "next-hash", previousHash: "current-hash", rotatedAt: 1_000_500 });
    expect(written).not.toHaveProperty("currentToken");
  });

  it("dropLegacyToken removes only a non-empty currentToken", async () => {
    const legacy = { ...staleFamily(1_000_000), currentToken: "legacy-raw" };
    const a = fakeObjectContext({ family: legacy as FamilyState }, 1);
    await expect(realDrop(a.ctx)).resolves.toBe(true);
    expect(a.store.get("family")).toEqual(staleFamily(1_000_000));

    const b = fakeObjectContext({ family: staleFamily(1_000_000) }, 1);
    await expect(realDrop(b.ctx)).resolves.toBe(false);
    expect(b.store.get("family")).toEqual(staleFamily(1_000_000));

    const c = fakeObjectContext({ family: { ...staleFamily(1_000_000), currentToken: "" } as FamilyState }, 1);
    await expect(realDrop(c.ctx)).resolves.toBe(false);
  });
});

describe("RestateRefreshAuthority — calls the ingress during a real deploy hold", () => {
  it("calls the ingress during a real deploy hold", async () => {
    const { setDeployHold, clearDeployHold } = deployHold;
    const sidecar = ingress({ describe: { json: { expiresAt: null } } });
    const authority = new RestateRefreshAuthority({ ingressBaseUrl: UNROUTABLE_INGRESS, fetchImpl: sidecar.fetch, accessTokenTtlMs: 3600_000 });
    setDeployHold();
    try {
      expect(await authority.describe("c1")).toEqual({ status: "ok", expiresAt: null });
      expect(sidecar.calls).toHaveLength(1);
    } finally {
      clearDeployHold();
    }
  });
  it("issue() posts to the ingress and succeeds during a real deploy hold", async () => {
    const { setDeployHold, clearDeployHold } = deployHold;
    const sidecar = ingress({ issue: { json: null } });
    const authority = new RestateRefreshAuthority({ ingressBaseUrl: UNROUTABLE_INGRESS, fetchImpl: sidecar.fetch, accessTokenTtlMs: 3600_000 });
    setDeployHold();
    try {
      const outcome = await authority.issue({ clientId: "c1", email: "ada@eudoxus.ai", sub: "sub-1", provider: "google" });
      expect(outcome).toMatchObject({ status: "ok" });
      expect(sidecar.calls.map((c) => c.url.pathname)).toEqual(["/Operator/c1/issue"]);
    } finally {
      clearDeployHold();
    }
  });

  it("rotate() reads the identity and posts to refresh during a real deploy hold", async () => {
    vi.stubEnv("OPERATOR_REFRESH_TOKEN_KEY", "hold-test-refresh-key");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { setDeployHold, clearDeployHold } = deployHold;
    const sidecar = ingress({ identity: identityOk, refresh: refreshOk });
    const authority = new RestateRefreshAuthority({ ingressBaseUrl: UNROUTABLE_INGRESS, fetchImpl: sidecar.fetch, accessTokenTtlMs: 3600_000 });
    setDeployHold();
    try {
      const outcome = await authority.rotate({ refreshToken: "old-raw-token", clientId: "c1" });
      expect(outcome).toMatchObject({ status: "ok" });
      expect(sidecar.calls.map((c) => c.url.pathname)).toEqual(["/Operator/c1/identity", "/Operator/c1/refresh"]);
    } finally {
      clearDeployHold();
    }
  });
});

describe("RestateRefreshAuthority — unavailable against an unroutable ingress", () => {
  it("rotate() resolves to unavailable (cause restate) rather than throwing", async () => {
    const authority = new RestateRefreshAuthority({ ingressBaseUrl: UNROUTABLE_INGRESS, accessTokenTtlMs: 3600_000 });
    await expect(authority.rotate({ refreshToken: "sometoken", clientId: "client-1" })).resolves.toEqual({
      status: "unavailable",
      cause: "restate",
    });
  });

  it("issue() resolves to unavailable rather than throwing", async () => {
    const authority = new RestateRefreshAuthority({ ingressBaseUrl: UNROUTABLE_INGRESS, accessTokenTtlMs: 3600_000 });
    await expect(
      authority.issue({ clientId: "client-1", email: "ada@eudoxus.ai", sub: "sub-1", provider: "google" }),
    ).resolves.toEqual({ status: "unavailable" });
  });

  it("revokeFamily() resolves without throwing", async () => {
    const authority = new RestateRefreshAuthority({ ingressBaseUrl: UNROUTABLE_INGRESS, accessTokenTtlMs: 3600_000 });
    await expect(authority.revokeFamily("client-1")).resolves.toBeUndefined();
  });
});

/** The `refresh` handler's success response: a rotation the caller converged on. */
const refreshOk: Reply = () => ({
  json: { status: "ok", expiresAt: Date.now() + 1000, email: "ada@eudoxus.ai", sub: "sub-1", provider: "google" },
});

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Captures console.error/warn for a leak check, restored when the test finishes. */
function captureDiagnostics(): () => string {
  const lines: string[] = [];
  const capture = (...args: unknown[]): void => {
    lines.push(args.map(String).join(" "));
  };
  const error = vi.spyOn(console, "error").mockImplementation(capture);
  const warn = vi.spyOn(console, "warn").mockImplementation(capture);
  onTestFinished(() => {
    error.mockRestore();
    warn.mockRestore();
  });
  return () => lines.join("\n");
}

/** The body the authority sent to the refresh handler. */
function refreshBody(sidecar: { calls: { url: URL; body: string }[] }): Record<string, string> {
  const call = sidecar.calls.find((candidate) => candidate.url.href.endsWith("/refresh"));
  expect(call).toBeDefined();
  return JSON.parse(call!.body) as Record<string, string>;
}

/** The `identity` handler's response for an admitted, already-issued client. */
const identityOk: Reply = () => ({
  json: { email: "ada@eudoxus.ai", sub: "sub-1", provider: "google", expiresAt: Date.now() + 1000 },
});

const refreshConnectionError: Reply = () => {
  throw new Error("connect ECONNREFUSED 127.0.0.1:59999");
};

describe("RestateRefreshAuthority — invoke() bounded at 10s (AII-728)", () => {
  it("a never-resolving identity call degrades to unavailable (cause restate) once the bound fires", async () => {
    const timeoutSpy = stubAbortTimeout(10_000);
    try {
      const authority = authorityWithFetch(ingress({ identity: hangUntilAborted }).fetch);
      await expect(authority.rotate({ refreshToken: "x", clientId: "c1" })).resolves.toEqual({
        status: "unavailable",
        cause: "restate",
      });
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("a never-resolving refresh call (after a successful identity read) degrades to unavailable once the bound fires", async () => {
    const timeoutSpy = stubAbortTimeout(10_000);
    try {
      const authority = authorityWithFetch(ingress({ identity: identityOk, refresh: hangUntilAborted }).fetch);
      await expect(authority.rotate({ refreshToken: "x", clientId: "c1" })).resolves.toEqual({
        status: "unavailable",
        cause: "restate",
      });
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});

describe("RestateRefreshAuthority — outcome mapping", () => {
  it("answers unavailable (cause restate) without calling refresh when no secret is available", async () => {
    vi.stubEnv("GITHUB_APP_PRIVATE_KEY", undefined);
    vi.stubEnv("OPERATOR_REFRESH_TOKEN_KEY", undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const sidecar = ingress({ identity: identityOk, refresh: { json: {} } });
    const authority = new RestateRefreshAuthority({
      ingressBaseUrl: UNROUTABLE_INGRESS,
      fetchImpl: sidecar.fetch,
      accessTokenTtlMs: 3600_000,
    });
    await expect(authority.rotate({ refreshToken: "x", clientId: "c1" })).resolves.toEqual({
      status: "unavailable",
      cause: "restate",
    });
    expect(sidecar.calls.some((call) => call.url.href.endsWith("/refresh"))).toBe(false);
  });

  it("uses OPERATOR_REFRESH_TOKEN_KEY for the next-token key when it is set, over the App private key", async () => {
    vi.stubEnv("OPERATOR_REFRESH_TOKEN_KEY", "dedicated-refresh-key");
    vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "sentinel-app-private-key");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const diagnostics = captureDiagnostics();
    const sidecar = ingress({ identity: identityOk, refresh: refreshOk });
    const authority = new RestateRefreshAuthority({ ingressBaseUrl: UNROUTABLE_INGRESS, fetchImpl: sidecar.fetch, accessTokenTtlMs: 3600_000 });
    const outcome = await authority.rotate({ refreshToken: "old-raw-token", clientId: "c1" });
    expect(outcome).toMatchObject({ status: "ok", refreshToken: deriveNextRefreshToken("old-raw-token", "dedicated-refresh-key") });
    expect(refreshBody(sidecar).nextHash).toBe(sha256Hex(deriveNextRefreshToken("old-raw-token", "dedicated-refresh-key")));
    expect(JSON.stringify(sidecar.calls)).not.toContain("dedicated-refresh-key");
    expect(diagnostics()).not.toContain("dedicated-refresh-key");
    expect(diagnostics()).not.toContain("sentinel-app-private-key");
  });

  it("accepts a pre-change session with OPERATOR_REFRESH_TOKEN_KEY absent: the seeded legacy family rotates, and a grace-window retry returns the same successor", async () => {
    vi.stubEnv("OPERATOR_REFRESH_TOKEN_KEY", undefined);
    vi.stubEnv("GITHUB_APP_PRIVATE_KEY", TEST_SECRET);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const diagnostics = captureDiagnostics();

    // A family issued before this change: its current hash is sha256 of the raw token, a fixed
    // legacy vector computed independently rather than by calling the code under test.
    const LEGACY_RAW_TOKEN = "pre-change-issued-token";
    const LEGACY_CURRENT_HASH = "b86b47503a288d4ac24d64640a53e21e1ea4a6262dd3a94c93fa991e6f3efa8b";
    // The successor under the App key (HKDF-SHA256 over the key, then HMAC-SHA256 of the token),
    // likewise a fixed vector rather than a call to deriveNextRefreshToken.
    const LEGACY_SUCCESSOR = "31c6a4294e16f21fb91e3d301104e0209d04b02743e2c48413498352b26b4992";
    const state = {
      email: "ada@eudoxus.ai",
      sub: "sub-1",
      provider: "google",
      family: {
        currentHash: LEGACY_CURRENT_HASH,
        previousHash: null as string | null,
        rotatedAt: 1_000_000,
        expiresAt: 1_000_000 + 30 * 24 * 60 * 60 * 1000,
      },
    };

    // The authority's ingress is backed by the real `refresh` handler over a fake ObjectContext
    // whose state is the seeded legacy family, so persisted-state checks and the grace window run.
    let now = 1_000_500;
    const fake = fakeObjectContext(state, () => now);
    const sidecar = fakeFetch({
      "POST /Operator/c1/identity": identityOk,
      "POST /Operator/c1/refresh": async (call) => {
        const result = await realRefresh(fake.ctx, JSON.parse(call.body));
        return { json: result };
      },
    });
    const authority = new RestateRefreshAuthority({ ingressBaseUrl: UNROUTABLE_INGRESS, fetchImpl: sidecar.fetch, accessTokenTtlMs: 3600_000 });

    const first = await authority.rotate({ refreshToken: LEGACY_RAW_TOKEN, clientId: "c1" });
    expect(first).toMatchObject({ status: "ok" });
    if (first.status !== "ok") throw new Error("expected ok");
    // The successor is the legacy derivation under the App key: the fallback kept the session valid.
    expect(first.refreshToken).toBe(LEGACY_SUCCESSOR);
    const rotated = fake.store.get("family") as FamilyState;
    expect(rotated).toMatchObject({ currentHash: sha256Hex(first.refreshToken), previousHash: LEGACY_CURRENT_HASH });
    expect(rotated.currentHash).toBe(sha256Hex(LEGACY_SUCCESSOR));
    expect(JSON.stringify(sidecar.calls)).not.toContain(TEST_SECRET);
    expect(diagnostics()).not.toContain(TEST_SECRET);

    // A retry inside the grace window presenting the pre-rotation token converges on the same
    // successor: decideRefresh's "concurrent" branch checks the stored hash and hands it back.
    now = rotated.rotatedAt + GRACE_MS;
    const retry = await authority.rotate({ refreshToken: LEGACY_RAW_TOKEN, clientId: "c1" });
    expect(retry).toMatchObject({ status: "ok", refreshToken: first.refreshToken });
    expect(fake.store.get("family")).toEqual(rotated);
  });

  it("also falls back to GITHUB_APP_PRIVATE_KEY when OPERATOR_REFRESH_TOKEN_KEY is empty", async () => {
    vi.stubEnv("OPERATOR_REFRESH_TOKEN_KEY", "");
    vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "app-private-key");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const sidecar = ingress({ identity: identityOk, refresh: refreshOk });
    const authority = new RestateRefreshAuthority({ ingressBaseUrl: UNROUTABLE_INGRESS, fetchImpl: sidecar.fetch, accessTokenTtlMs: 3600_000 });
    const outcome = await authority.rotate({ refreshToken: "old-raw-token", clientId: "c1" });
    expect(outcome).toMatchObject({ status: "ok", refreshToken: deriveNextRefreshToken("old-raw-token", "app-private-key") });
  });

  it("maps a 5xx ingress response on the identity read to unavailable (cause restate), never reaching refresh", async () => {
    const sidecar = ingress({ identity: { status: 503 } });
    const authority = authorityWithFetch(sidecar.fetch);
    await expect(authority.rotate({ refreshToken: "x", clientId: "c1" })).resolves.toEqual({
      status: "unavailable",
      cause: "restate",
    });
    expect(sidecar.calls).toHaveLength(1);
    expect(sidecar.calls[0]!.url.href).toBe(`${UNROUTABLE_INGRESS}/Operator/c1/identity`);
  });

  it("maps a thrown connection error to unavailable (cause restate), never rejects", async () => {
    const authority = authorityWithFetch(ingress({ identity: refreshConnectionError }).fetch);
    await expect(authority.rotate({ refreshToken: "x", clientId: "c1" })).resolves.toEqual({
      status: "unavailable",
      cause: "restate",
    });
  });

  it("maps a non-JSON 200 body on the identity read to unavailable rather than throwing", async () => {
    const authority = authorityWithFetch(ingress({ identity: { text: "not json" } }).fetch);
    await expect(authority.rotate({ refreshToken: "x", clientId: "c1" })).resolves.toEqual({
      status: "unavailable",
      cause: "restate",
    });
  });

  it("maps a replay result from refresh straight through, after a successful identity read", async () => {
    const sidecar = ingress({ identity: identityOk, refresh: { json: { status: "replay" } } });
    const authority = authorityWithFetch(sidecar.fetch);
    await expect(authority.rotate({ refreshToken: "x", clientId: "c1" })).resolves.toEqual({ status: "replay" });
    expect(sidecar.calls).toHaveLength(2);
  });

  it("maps an expired result from refresh straight through, after a successful identity read", async () => {
    const authority = authorityWithFetch(ingress({ identity: identityOk, refresh: { json: { status: "expired" } } }).fetch);
    await expect(authority.rotate({ refreshToken: "x", clientId: "c1" })).resolves.toEqual({ status: "expired" });
  });

  it("maps a successful rotation to ok and mints the access token in SQLite, reading identity then refresh, in order", async () => {
    const sidecar = ingress({
      identity: identityOk,
      refresh: (call) => {
        expect(JSON.parse(call.body)).toEqual({
          presentedHash: crypto.createHash("sha256").update("old-raw-token").digest("hex"),
          nextHash: crypto.createHash("sha256").update(deriveNextRefreshToken("old-raw-token", TEST_SECRET)).digest("hex"),
        });
        return {
          json: {
            status: "ok",
            expiresAt: Date.now() + 1000,
            email: "ada@eudoxus.ai",
            sub: "sub-1",
            provider: "google",
          },
        };
      },
    });
    const authority = authorityWithFetch(sidecar.fetch, 3600_000);
    const outcome = await authority.rotate({ refreshToken: "old-raw-token", clientId: "c1" });
    expect(outcome).toEqual({
      status: "ok",
      accessToken: expect.any(String),
      refreshToken: deriveNextRefreshToken("old-raw-token", TEST_SECRET),
      expiresInSeconds: 3600,
    });
    expect(sidecar.calls.map((call) => call.url.href)).toEqual([
      `${UNROUTABLE_INGRESS}/Operator/c1/identity`,
      `${UNROUTABLE_INGRESS}/Operator/c1/refresh`,
    ]);
    if (outcome.status === "ok") {
      const row = getDb().prepare("SELECT email, sub, provider, client_id FROM mcp_tokens WHERE token = ?").get(outcome.accessToken);
      expect(row).toEqual({ email: "ada@eudoxus.ai", sub: "sub-1", provider: "google", client_id: "c1" });
    }
  });

  it("issue() sends only the hash of the newly minted refresh token, never the raw value", async () => {
    // `issue` is a void handler — the real ingress answers with an empty body, never JSON.
    const sidecar = ingress({ issue: {} });
    const authority = authorityWithFetch(sidecar.fetch);
    const outcome = await authority.issue({ clientId: "c1", email: "ada@eudoxus.ai", sub: "sub-1", provider: "google" });
    expect(sidecar.calls.map((call) => call.url.href)).toEqual([`${UNROUTABLE_INGRESS}/Operator/c1/issue`]);
    const capturedBody = JSON.parse(sidecar.calls[0]!.body) as Record<string, unknown>;
    expect(outcome.status).toBe("ok");
    if (outcome.status === "ok") {
      expect(capturedBody.hash).toBe(crypto.createHash("sha256").update(outcome.refreshToken).digest("hex"));
      expect(JSON.stringify(capturedBody)).not.toContain(outcome.refreshToken);
    }
    expect(capturedBody.email).toBe("ada@eudoxus.ai");
    expect(capturedBody.sub).toBe("sub-1");
    expect(capturedBody.provider).toBe("google");
    expect(typeof capturedBody.expiresAt).toBe("number");
  });

  it("issue() maps a non-empty, non-JSON 200 body to unavailable rather than throwing", async () => {
    const authority = authorityWithFetch(ingress({ issue: { text: "not json" } }).fetch);
    const outcome = await authority.issue({ clientId: "c1", email: "ada@eudoxus.ai", sub: "sub-1", provider: "google" });
    expect(outcome).toEqual({ status: "unavailable" });
  });
});

describe("RestateRefreshAuthority.describe (AII-714)", () => {
  it("maps the object's describe result to expiresAt", async () => {
    const sidecar = ingress({ describe: { json: { email: "ada@eudoxus.ai", rotatedAt: 1000, expiresAt: 1_700_000_000_000 } } });
    const authority = authorityWithFetch(sidecar.fetch);
    await expect(authority.describe("c1")).resolves.toEqual({ status: "ok", expiresAt: 1_700_000_000_000 });
    expect(sidecar.calls.map((call) => call.url.href)).toEqual([`${UNROUTABLE_INGRESS}/Operator/c1/describe`]);
  });

  it("maps a family with no live refresh token (expiresAt: null) straight through", async () => {
    const authority = authorityWithFetch(ingress({ describe: { json: { email: null, rotatedAt: null, expiresAt: null } } }).fetch);
    await expect(authority.describe("c1")).resolves.toEqual({ status: "ok", expiresAt: null });
  });

  it("maps an unroutable ingress to unavailable rather than throwing", async () => {
    const authority = new RestateRefreshAuthority({ ingressBaseUrl: UNROUTABLE_INGRESS, accessTokenTtlMs: 3600_000 });
    await expect(authority.describe("c1")).resolves.toEqual({ status: "unavailable" });
  });

  it("maps a thrown connection error to unavailable, never rejects", async () => {
    const authority = authorityWithFetch(ingress({ describe: refreshConnectionError }).fetch);
    await expect(authority.describe("c1")).resolves.toEqual({ status: "unavailable" });
  });
});

describe("RestateRefreshAuthority.rotate — unknown/never-issued client id (AII-718 parity)", () => {
  it("returns replay, without checking the allowlist or revoking, when the identity read comes back all-null", async () => {
    // Only the identity route exists: any other handler call fails the test.
    const sidecar = ingress({ identity: { json: { email: null, sub: null, provider: null, expiresAt: null } } });
    const authority = authorityWithFetch(sidecar.fetch);
    const allowlistCallsBefore = vi.mocked(getEffectiveAllowlist).mock.calls.length;
    await expect(authority.rotate({ refreshToken: "old-raw-token", clientId: "c1" })).resolves.toEqual({ status: "replay" });
    expect(sidecar.calls).toHaveLength(1);
    expect(vi.mocked(getEffectiveAllowlist).mock.calls.length).toBe(allowlistCallsBefore);
  });
});

describe("RestateRefreshAuthority.rotate — allowlist re-check (AII-687 parity)", () => {
  it("returns unavailable (cause allowlist) without revoking or calling refresh when the allowlist cannot be loaded", async () => {
    vi.mocked(getEffectiveAllowlist).mockReturnValue(null);
    // Only the identity route exists: a revoke or refresh call fails the test.
    const sidecar = ingress({ identity: identityOk });
    const authority = authorityWithFetch(sidecar.fetch);
    await expect(authority.rotate({ refreshToken: "old-raw-token", clientId: "c1" })).resolves.toEqual({
      status: "unavailable",
      cause: "allowlist",
    });
    // Only the identity read happened — nothing durable was touched.
    expect(sidecar.calls).toHaveLength(1);
    expect(sidecar.calls[0]!.url.href).toBe(`${UNROUTABLE_INGRESS}/Operator/c1/identity`);
  });

  it("revokes the family and returns denied, without calling refresh, when the allowlist no longer admits the identity", async () => {
    vi.mocked(getEffectiveAllowlist).mockReturnValue({ entries: [], source: "env" });
    vi.mocked(matchAccessEntryOrOrgClaim).mockReturnValue(null);
    // No refresh route: a denied identity must not be rotated.
    const sidecar = ingress({ identity: identityOk, revoke: {} });
    const authority = authorityWithFetch(sidecar.fetch);
    await expect(authority.rotate({ refreshToken: "old-raw-token", clientId: "c1" })).resolves.toEqual({
      status: "denied",
      description: "Identity no longer authorized",
    });
    expect(sidecar.calls.map((call) => call.url.href)).toEqual([
      `${UNROUTABLE_INGRESS}/Operator/c1/identity`,
      `${UNROUTABLE_INGRESS}/Operator/c1/revoke`,
    ]);
  });
});

describe("RestateRefreshAuthority.rotate — auth events (AII-708 parity)", () => {
  it("emits exactly one 'ok' event on a successful rotation", async () => {
    const rotated: Reply = () => ({
      json: { status: "ok", expiresAt: Date.now() + 1000, email: "ada@eudoxus.ai", sub: "sub-1", provider: "google" },
    });
    const authority = authorityWithFetch(ingress({ identity: rotated, refresh: rotated }).fetch);
    await authority.rotate({ refreshToken: "old-raw-token", clientId: "c1" });
    expect(recordAuthEvent).toHaveBeenCalledTimes(1);
    expect(recordAuthEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "refresh", cause: "ok", clientId: "c1", familyId: "c1", email: "ada@eudoxus.ai", identityKind: "human" }),
    );
  });

  it("emits exactly one 'replay' event, with no identity, when the object reports replay", async () => {
    const replay: Reply = { json: { status: "replay" } };
    const authority = authorityWithFetch(ingress({ identity: replay, refresh: replay }).fetch);
    await authority.rotate({ refreshToken: "old-raw-token", clientId: "c1" });
    expect(recordAuthEvent).toHaveBeenCalledTimes(1);
    expect(recordAuthEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "refresh", cause: "replay", clientId: "c1", familyId: "c1", email: null, identityKind: null }),
    );
  });

  it("emits exactly one 'unavailable' event when the ingress is unreachable", async () => {
    const authority = authorityWithFetch(ingress({ identity: refreshConnectionError }).fetch);
    await authority.rotate({ refreshToken: "old-raw-token", clientId: "c1" });
    expect(recordAuthEvent).toHaveBeenCalledTimes(1);
    expect(recordAuthEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "refresh", cause: "unavailable", clientId: "c1", familyId: "c1", email: null, identityKind: null }),
    );
  });
});
