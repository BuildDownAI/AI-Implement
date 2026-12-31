import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type * as RunnerTokensModule from "../runner-tokens.js";
import type * as DepTokenModule from "../dependency-token-vending.js";
import type { RepoMapping } from "../config.js";
import { makeMapping } from "./helpers/builders.js";
import { testDb } from "./helpers/test-db.js";
import { recordRechecks } from "./helpers/fixtures/setup-checks.js";

vi.mock("../github-app-auth.js", () => ({
  getScopedInstallationToken: vi.fn(),
  clearTokenCache: vi.fn(),
}));

const SECRET = "test-secret-with-enough-entropy-for-hmac";

let runnerTokens: typeof RunnerTokensModule;
let depToken: typeof DepTokenModule;
let mockGetScopedToken: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  const { modules } = await testDb({
    modules: {
      runnerTokens: () => import("../runner-tokens.js"),
      depToken: () => import("../dependency-token-vending.js"),
      ghAuth: () => import("../github-app-auth.js"),
    },
  });
  ({ runnerTokens, depToken } = modules);
  mockGetScopedToken = vi.mocked(modules.ghAuth.getScopedInstallationToken);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const mapping = (overrides: Partial<RepoMapping> = {}) =>
  makeMapping({ owner: "acme", dependencyTokenScope: "installation", ...overrides });

function mintProgressToken(mappingTeamKey = "ENG"): string {
  const { token } = runnerTokens.mintRunToken({
    issueId: "issue-1",
    mappingTeamKey,
    phase: "implementation",
    audience: "progress",
    ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
    secret: SECRET,
  });
  return token;
}

function mintKgRefreshProgressToken(mappingTeamKey = "KGA"): string {
  const { token } = runnerTokens.mintRunToken({
    issueId: "kg-refresh",
    mappingTeamKey,
    phase: "kg-refresh",
    audience: "progress",
    ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
    secret: SECRET,
  });
  return token;
}

async function callHandler(opts: {
  authorization?: string;
  resolveMapping?: (key: string) => RepoMapping | undefined;
  kgBaseMode?: boolean;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  return depToken.handleDependencyTokenRequest({
    authorization: opts.authorization,
    secret: SECRET,
    githubAppId: "app-id",
    githubAppPrivateKey: "fake-key",
    resolveMapping: opts.resolveMapping ?? (() => mapping()),
    kgBaseMode: opts.kgBaseMode ?? false,
  });
}

describe("handleDependencyTokenRequest", () => {
  it("returns 200 with token and GitHub's real expires_at for valid progress token + enabled scope", async () => {
    const token = mintProgressToken();
    const realExpiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    mockGetScopedToken.mockResolvedValueOnce({ token: "ghs_installation_token", expiresAt: realExpiry });

    const result = await callHandler({ authorization: `Bearer ${token}` });

    expect(result.status).toBe(200);
    expect(result.body.token).toBe("ghs_installation_token");
    expect(result.body.expires_at).toBe(realExpiry);
  });

  it("force-mints with { contents: 'read', pull_requests: 'read' } permissions and no repositories field", async () => {
    const token = mintProgressToken();
    mockGetScopedToken.mockResolvedValueOnce({ token: "ghs_token", expiresAt: "2030-01-01T00:00:00Z" });

    await callHandler({ authorization: `Bearer ${token}` });

    expect(mockGetScopedToken).toHaveBeenCalledWith(
      "app-id",
      "fake-key",
      "acme",
      { permissions: { contents: "read", pull_requests: "read" }, forceRefresh: true },
    );
    const opts = mockGetScopedToken.mock.calls[0][3] as Record<string, unknown>;
    expect(opts).not.toHaveProperty("repositories");
  });

  it("uses owner from the mapping, not anything from the request", async () => {
    const token = mintProgressToken();
    mockGetScopedToken.mockResolvedValueOnce({ token: "ghs_token", expiresAt: "2030-01-01T00:00:00Z" });

    await callHandler({
      authorization: `Bearer ${token}`,
      resolveMapping: () => mapping({ owner: "real-owner" }),
    });

    expect(mockGetScopedToken).toHaveBeenCalledWith(
      "app-id", "fake-key", "real-owner", expect.any(Object),
    );
  });

  it("progress token can be used more than once (multi-use)", async () => {
    const token = mintProgressToken();
    mockGetScopedToken.mockResolvedValue({ token: "ghs_token", expiresAt: "2030-01-01T00:00:00Z" });

    const first = await callHandler({ authorization: `Bearer ${token}` });
    const second = await callHandler({ authorization: `Bearer ${token}` });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
  });

  it("returns 403 for missing Authorization header", async () => {
    const result = await callHandler({ authorization: undefined });
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: "Unauthorized" });
  });

  it("returns 403 for blank Authorization header", async () => {
    const result = await callHandler({ authorization: "" });
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: "Unauthorized" });
  });

  it("returns 403 for malformed token (bad signature)", async () => {
    const result = await callHandler({ authorization: "Bearer bad.token" });
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: "Unauthorized" });
  });

  it("returns 403 for expired token", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { token } = runnerTokens.mintRunToken({
      issueId: "issue-1",
      mappingTeamKey: "ENG",
      phase: "implementation",
      audience: "progress",
      ttlSeconds: 1,
      secret: SECRET,
    });
    now += 2000;

    const result = await callHandler({ authorization: `Bearer ${token}` });
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: "Unauthorized" });
  });

  it("returns 403 for result-audience token (wrong audience)", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "issue-1",
      mappingTeamKey: "ENG",
      phase: "implementation",
      audience: "result",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });

    const result = await callHandler({ authorization: `Bearer ${token}` });
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: "Unauthorized" });
  });

  it("result-audience token is not consumed as a side effect of being rejected", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "issue-1",
      mappingTeamKey: "ENG",
      phase: "implementation",
      audience: "result",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });

    await callHandler({ authorization: `Bearer ${token}` });

    const consumed = runnerTokens.verifyAndConsumeRunToken(token, SECRET);
    expect(consumed.ok).toBe(true);
  });

  it("returns 403 for unknown mappingTeamKey", async () => {
    const token = mintProgressToken();

    const result = await callHandler({
      authorization: `Bearer ${token}`,
      resolveMapping: () => undefined,
    });

    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: "Unauthorized" });
  });

  it("returns 403 when dependencyTokenScope is null", async () => {
    const token = mintProgressToken();

    const result = await callHandler({
      authorization: `Bearer ${token}`,
      resolveMapping: () => mapping({ dependencyTokenScope: null }),
    });

    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: "Unauthorized" });
  });

  it("all auth/authz failure modes return byte-identical error body", async () => {
    const expectedBody = { error: "Unauthorized" };

    const progressToken = mintProgressToken();
    const { token: resultToken } = runnerTokens.mintRunToken({
      issueId: "issue-2",
      mappingTeamKey: "ENG",
      phase: "implementation",
      audience: "result",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });

    const cases = await Promise.all([
      callHandler({ authorization: undefined }),
      callHandler({ authorization: "" }),
      callHandler({ authorization: "Bearer bad.token" }),
      callHandler({ authorization: `Bearer ${resultToken}` }),
      callHandler({ authorization: `Bearer ${progressToken}`, resolveMapping: () => undefined }),
      callHandler({ authorization: `Bearer ${progressToken}`, resolveMapping: () => mapping({ dependencyTokenScope: null }) }),
    ]);

    for (const result of cases) {
      expect(result.status).toBe(403);
      expect(result.body).toEqual(expectedBody);
    }
  });

  it("returns 500 when GitHub API fails", async () => {
    const token = mintProgressToken();
    mockGetScopedToken.mockRejectedValueOnce(new Error("GitHub API error"));

    const result = await callHandler({ authorization: `Bearer ${token}` });
    expect(result.status).toBe(500);
  });

  it("names the checks behind a GitHub App error in its line and asks for them to run again for the project", async () => {
    const { GitHubApiError } = await import("../github-errors.js");
    const send = await recordRechecks();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mockGetScopedToken.mockRejectedValueOnce(new GitHubApiError({ status: 401, path: "/app/installations/1/access_tokens" }));
    expect((await callHandler({ authorization: `Bearer ${mintProgressToken()}` })).status).toBe(500);
    expect(send.mock.calls).toEqual([
      [{ id: "github.app-identity", project: "ENG", cause: "token-vending" }],
      [{ id: "github.clock", project: "ENG", cause: "token-vending" }],
    ]);
    expect(String(error.mock.calls[0]?.[0])).toContain("github.app-identity");
  });

  it("token value does not appear in 403 error body", async () => {
    const token = mintProgressToken();
    const result = await callHandler({
      authorization: `Bearer ${token}`,
      resolveMapping: () => mapping({ dependencyTokenScope: null }),
    });

    expect(JSON.stringify(result.body)).not.toContain(token);
  });

  describe("kg-refresh phase tokens", () => {
    it("returns 200 when kg-refresh progress token carries real team key and mapping has scope=installation", async () => {
      const token = mintKgRefreshProgressToken("KGA");
      mockGetScopedToken.mockResolvedValueOnce({ token: "ghs_kg_token", expiresAt: "2030-01-01T00:00:00Z" });

      const result = await callHandler({
        authorization: `Bearer ${token}`,
        resolveMapping: () => mapping({ dependencyTokenScope: "installation" }),
      });

      expect(result.status).toBe(200);
      expect(result.body.token).toBe("ghs_kg_token");
    });

    it("returns 403 when kg-refresh progress token carries real team key but mapping has scope=null", async () => {
      const token = mintKgRefreshProgressToken("KGA");

      const result = await callHandler({
        authorization: `Bearer ${token}`,
        resolveMapping: () => mapping({ dependencyTokenScope: null }),
      });

      expect(result.status).toBe(403);
      expect(result.body).toEqual({ error: "Unauthorized" });
    });

    it("returns 403 when kg-refresh progress token resolves to no mapping", async () => {
      const token = mintKgRefreshProgressToken("KGA");

      const result = await callHandler({
        authorization: `Bearer ${token}`,
        resolveMapping: () => undefined,
      });

      expect(result.status).toBe(403);
      expect(result.body).toEqual({ error: "Unauthorized" });
    });
  });

  describe("base mode", () => {
    const unscoped = () => mapping({ dependencyTokenScope: null });
    beforeEach(() => mockGetScopedToken.mockReset());

    it("vends the read-only, full-lifetime owner token to a kg-refresh token whose project has no scope", async () => {
      mockGetScopedToken.mockResolvedValueOnce({ token: "ghs_kg_token", expiresAt: "2030-01-01T00:00:00Z" });

      const result = await callHandler({ authorization: `Bearer ${mintKgRefreshProgressToken()}`, resolveMapping: unscoped, kgBaseMode: true });

      expect(result).toEqual({ status: 200, body: { token: "ghs_kg_token", expires_at: "2030-01-01T00:00:00Z" } });
      expect(mockGetScopedToken.mock.calls).toEqual([
        ["app-id", "fake-key", "acme", { permissions: { contents: "read", pull_requests: "read" }, forceRefresh: true }],
      ]);
    });

    it("returns 403 to a token of another phase whose project has no scope", async () => {
      const result = await callHandler({ authorization: `Bearer ${mintProgressToken()}`, resolveMapping: unscoped, kgBaseMode: true });

      expect(result).toEqual({ status: 403, body: { error: "Unauthorized" } });
      expect(mockGetScopedToken).not.toHaveBeenCalled();
    });

    it("returns 403 to a kg-refresh token whose project no longer exists", async () => {
      const result = await callHandler({ authorization: `Bearer ${mintKgRefreshProgressToken()}`, resolveMapping: () => undefined, kgBaseMode: true });

      expect(result).toEqual({ status: 403, body: { error: "Unauthorized" } });
      expect(mockGetScopedToken).not.toHaveBeenCalled();
    });
  });
});
