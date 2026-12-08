import { githubRecordingFetch, wholeGithubAnswer as answer, recording } from "./helpers/github-token-recordings.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getInstallationToken, getInstallationId, refreshInstallationToken, getInstallation, getAppInstallation, getAppSlug, readAppIdentity, appCredentialsRefused, listInstallationRepositoryNames, clearTokenCache, createAppJwt, getScopedInstallationToken, mintSourceTokenOrJwt } from "../github-app-auth.js";
import { GitHubApiError } from "../github-errors.js";
import { fakeFetch, type Reply, type ReplyInit } from "./helpers/fake-fetch.js";
import { makeAppPrivateKey } from "./helpers/builders.js";
import { githubError } from "./helpers/replies/github.js";

const privateKey = makeAppPrivateKey();
// The same key in PKCS#1, GitHub's download format.
const pkcs1Key = makeAppPrivateKey("pkcs1");

const APP_ID = "123456";

// The routes an installation token mint takes: the org installation, the user installation it falls back to on a 404,
// and the token mint for the installation id the lookup answered.
const orgInstallation = (owner: string) => `GET /orgs/${owner}/installation`;
const userInstallation = (owner: string) => `GET /users/${owner}/installation`;
const mint = (installationId: number) => `POST /app/installations/${installationId}/access_tokens`;
// GitHub's installation schema requires `permissions`, so the default carries the grants a typical install accepted.
const installation = (id: number, extra: Record<string, unknown> = {}): ReplyInit =>
  ({ json: { id, repository_selection: "selected", permissions: { contents: "write", metadata: "read" }, ...extra } });
// GitHub answers a mint with 201 and a token that expires an hour later; the default expiry is read when the routes are built.
const token = (value: string, expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()): ReplyInit =>
  ({ status: 201, json: { token: value, expires_at: expiresAt } });
const notFound = githubError(404, "Not Found");

// Decodes a JWT's payload segment (header.PAYLOAD.signature) so tests can assert its claims.
function decodePayload(jwt: string): { iat: number; exp: number; iss: string } {
  const [, payload] = jwt.split(".");
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

beforeEach(() => {
  clearTokenCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getInstallationToken", () => {
  it("fetches and returns an installation token", async () => {
    const api = fakeFetch({
      [orgInstallation("my-org")]: installation(42),
      [mint(42)]: token("ghs_abc123"),
    }).install();

    const result = await getInstallationToken(APP_ID, privateKey, "my-org");
    expect(result).toBe("ghs_abc123");
    expect(api.calls).toHaveLength(2);
    expect(api.calls[0].url.href).toBe("https://api.github.com/orgs/my-org/installation");
    expect(api.calls[1].url.href).toBe("https://api.github.com/app/installations/42/access_tokens");
  });

  it("falls back to the user installation endpoint when the owner is not an org", async () => {
    const api = fakeFetch({
      [orgInstallation("my-user")]: notFound,
      [userInstallation("my-user")]: installation(43),
      [mint(43)]: token("ghs_user"),
    }).install();

    const result = await getInstallationToken(APP_ID, privateKey, "my-user");
    expect(result).toBe("ghs_user");
    expect(api.calls.map((c) => c.url.href)).toEqual([
      "https://api.github.com/orgs/my-user/installation",
      "https://api.github.com/users/my-user/installation",
      "https://api.github.com/app/installations/43/access_tokens",
    ]);
  });

  it("returns a cached token without re-fetching", async () => {
    const api = fakeFetch({
      [orgInstallation("my-org")]: [installation(42)],
      [mint(42)]: [token("ghs_cached")],
    }).install();

    const t1 = await getInstallationToken(APP_ID, privateKey, "my-org");
    const t2 = await getInstallationToken(APP_ID, privateKey, "my-org");
    expect(t1).toBe("ghs_cached");
    expect(t2).toBe("ghs_cached");
    expect(api.calls).toHaveLength(2); // only called once per token, not twice per call
  });

  it("returns the numeric installation ID from the same cached installation as the token", async () => {
    const api = fakeFetch({
      [orgInstallation("my-org")]: [installation(778899)],
      [mint(778899)]: [token("ghs_cached")],
    }).install();

    expect(await getInstallationToken(APP_ID, privateKey, "my-org")).toBe("ghs_cached");
    expect(await getInstallationId(APP_ID, privateKey, "my-org")).toBe(778899);
    expect(api.calls).toHaveLength(2);
  });

  it("force-refreshes and replaces a still-valid cached token", async () => {
    const api = fakeFetch({
      [orgInstallation("my-org")]: [installation(42), installation(42)],
      [mint(42)]: [token("ghs_boot"), token("ghs_fresh")],
    }).install();

    expect(await getInstallationToken(APP_ID, privateKey, "my-org")).toBe("ghs_boot");
    expect(await refreshInstallationToken(APP_ID, privateKey, "my-org")).toBe("ghs_fresh");
    expect(await getInstallationToken(APP_ID, privateKey, "my-org")).toBe("ghs_fresh");
    expect(api.calls).toHaveLength(4);
  });

  it("maintains separate caches per owner", async () => {
    fakeFetch({
      [orgInstallation("org1")]: installation(1),
      [mint(1)]: token("ghs_org1"),
      [orgInstallation("org2")]: installation(2),
      [mint(2)]: token("ghs_org2"),
    }).install();

    const t1 = await getInstallationToken(APP_ID, privateKey, "org1");
    const t2 = await getInstallationToken(APP_ID, privateKey, "org2");
    expect(t1).toBe("ghs_org1");
    expect(t2).toBe("ghs_org2");
  });

  it("throws if the app is not installed for either owner endpoint", async () => {
    fakeFetch({
      [orgInstallation("unknown-org")]: notFound,
      [userInstallation("unknown-org")]: notFound,
    }).install();

    await expect(getInstallationToken(APP_ID, privateKey, "unknown-org"))
      .rejects.toThrow('GitHub App not installed for owner "unknown-org"');
  });

  it("throws if the installation token request fails", async () => {
    fakeFetch({
      [orgInstallation("my-org")]: installation(99),
      [mint(99)]: githubError(500, "Internal Server Error"),
    }).install();

    await expect(getInstallationToken(APP_ID, privateKey, "my-org"))
      .rejects.toThrow('Failed to get installation token for owner "my-org"');
  });

  it("sends a JWT Authorization header to the installation endpoint", async () => {
    const api = fakeFetch({
      [orgInstallation("my-org")]: installation(1),
      [mint(1)]: token("ghs_test"),
    }).install();

    await getInstallationToken(APP_ID, privateKey, "my-org");

    expect(api.calls[0].headers.get("Authorization")).toMatch(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  it("normalises \\n literals in private key", async () => {
    fakeFetch({
      [orgInstallation("my-org")]: installation(1),
      [mint(1)]: token("ghs_norm"),
    }).install();

    // Simulate a key stored as escaped \n (common when set via env vars)
    const escapedKey = privateKey.replace(/\n/g, "\\n");
    const result = await getInstallationToken(APP_ID, escapedKey, "my-org");
    expect(result).toBe("ghs_norm");
  });

  it("handles PKCS#1 (BEGIN RSA PRIVATE KEY) format", async () => {
    fakeFetch({
      [orgInstallation("my-org")]: installation(1),
      [mint(1)]: token("ghs_pkcs1"),
    }).install();

    const result = await getInstallationToken(APP_ID, pkcs1Key, "my-org");
    expect(result).toBe("ghs_pkcs1");
  });

  it("handles PKCS#1 key with escaped newlines", async () => {
    fakeFetch({
      [orgInstallation("my-org")]: installation(1),
      [mint(1)]: token("ghs_pkcs1_esc"),
    }).install();

    const escapedKey = pkcs1Key.replace(/\n/g, "\\n");
    const result = await getInstallationToken(APP_ID, escapedKey, "my-org");
    expect(result).toBe("ghs_pkcs1_esc");
  });

  it("derives cache TTL from expires_at minus a 5-minute safety margin", async () => {
    const T0 = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(T0);

    const minutes = (n: number) => T0 + n * 60 * 1000;
    const api = fakeFetch({
      [orgInstallation("org")]: [installation(1), installation(1)],
      // Each token expires an hour after its mint; the first is minted at T0, the second at T0 + 56min.
      [mint(1)]: [token("ghs_tok1", new Date(minutes(60)).toISOString()), token("ghs_tok2", new Date(minutes(116)).toISOString())],
    }).install();

    await getInstallationToken(APP_ID, privateKey, "org");
    expect(api.calls).toHaveLength(2);

    // At T0 + 54min: cache expires at T0 + 55min (60 - 5 margin) → still valid
    vi.spyOn(Date, "now").mockReturnValue(minutes(54));
    const t2 = await getInstallationToken(APP_ID, privateKey, "org");
    expect(t2).toBe("ghs_tok1");
    expect(api.calls).toHaveLength(2); // cache hit

    // At T0 + 56min: past the 55-min cache window → re-fetch
    vi.spyOn(Date, "now").mockReturnValue(minutes(56));
    const t3 = await getInstallationToken(APP_ID, privateKey, "org");
    expect(t3).toBe("ghs_tok2");
    expect(api.calls).toHaveLength(4); // re-fetched after derived expiry
  });

  it("falls back to 50-minute TTL when expires_at is absent or invalid", async () => {
    const T0 = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(T0);

    const api = fakeFetch({
      [orgInstallation("org")]: [installation(1)],
      [mint(1)]: [{ status: 201, json: { token: "ghs_tok" } }], // no expires_at → fallback to 50 min
    }).install();

    await getInstallationToken(APP_ID, privateKey, "org");

    // At T0 + 49min: within the 50-min fallback window → cache still valid
    vi.spyOn(Date, "now").mockReturnValue(T0 + 49 * 60 * 1000);
    const t2 = await getInstallationToken(APP_ID, privateKey, "org");
    expect(t2).toBe("ghs_tok");
    expect(api.calls).toHaveLength(2); // still cached
  });
});

describe("getInstallation", () => {
  it("returns the token plus the install's repository selection", async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    fakeFetch({
      [orgInstallation("my-org")]: installation(55, { repository_selection: "selected" }),
      [mint(55)]: token("ghs_inst", expiresAt),
    }).install();

    const result = await getInstallation(APP_ID, privateKey, "my-org");

    expect(result).toEqual({
      token: "ghs_inst",
      expiresAt: Date.parse(expiresAt),
      installationId: 55,
      repositorySelection: "selected",
    });
  });

  it("normalizes 'all' selection and falls back to the user endpoint", async () => {
    fakeFetch({
      [orgInstallation("my-user")]: notFound, // org endpoint 404 -> fall back
      [userInstallation("my-user")]: installation(56, { repository_selection: "all" }),
      [mint(56)]: token("ghs_user_inst"),
    }).install();

    const result = await getInstallation(APP_ID, privateKey, "my-user");

    expect(result).toMatchObject({ installationId: 56, repositorySelection: "all" });
  });

  it("defaults repositorySelection to 'selected' when GitHub omits it", async () => {
    fakeFetch({
      [orgInstallation("my-org")]: { json: { id: 57 } }, // no repository_selection
      [mint(57)]: token("ghs_x"),
    }).install();

    const result = await getInstallation(APP_ID, privateKey, "my-org");

    expect(result).toMatchObject({ repositorySelection: "selected" });
  });

  it("is uncached — every call re-resolves and re-mints", async () => {
    const api = fakeFetch({
      [orgInstallation("my-org")]: [installation(1), installation(1)],
      [mint(1)]: [token("ghs_t1"), token("ghs_t2")],
    }).install();

    await getInstallation(APP_ID, privateKey, "my-org");
    await getInstallation(APP_ID, privateKey, "my-org");

    expect(api.calls).toHaveLength(4); // 2 requests each, no cache (unlike getInstallationToken)
  });
});

describe("getAppSlug", () => {
  it("reads GET /app and caches the slug for subsequent calls", async () => {
    const api = fakeFetch({ "GET /app": [{ json: { slug: "ai-implement" } }] }).install();

    const slug1 = await getAppSlug(APP_ID, privateKey);
    const slug2 = await getAppSlug(APP_ID, privateKey);

    expect(slug1).toBe("ai-implement");
    expect(slug2).toBe("ai-implement");
    expect(api.calls).toHaveLength(1); // cached — GET /app hit once across both calls
    expect(api.calls[0].url.href).toBe("https://api.github.com/app");
  });

  // A fresh module, since the slug cache outlives clearTokenCache and an earlier test may have filled it.
  async function freshGetAppSlug() {
    vi.resetModules();
    return (await import("../github-app-auth.js")).getAppSlug;
  }

  it("throws GitHub's refusal with its status and body, and caches nothing", async () => {
    const api = fakeFetch({ "GET /app": [githubError(401, "Bad credentials"), { json: { slug: "ai-implement" } }] }).install();
    const getSlug = await freshGetAppSlug();

    const error = await getSlug(APP_ID, privateKey).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "GitHubApiError", status: 401, path: "/app" });
    expect((error as Error).message).toMatch(/^Failed to read GitHub App metadata \(401\): .*Bad credentials/);
    await expect(getSlug(APP_ID, privateKey)).resolves.toBe("ai-implement");
    expect(api.calls).toHaveLength(2);
  });
});

describe("getAppInstallation", () => {
  it("returns the org installation with its permissions, and mints no token", async () => {
    const api = fakeFetch({
      [orgInstallation("my-org")]: installation(70, { repository_selection: "all", permissions: { contents: "write", checks: "read" } }),
    }).install();

    await expect(getAppInstallation(APP_ID, privateKey, "my-org")).resolves.toMatchObject({
      id: 70,
      repository_selection: "all",
      permissions: { contents: "write", checks: "read" },
    });
    expect(api.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(["GET /orgs/my-org/installation"]);
  });

  it("falls back to the user installation", async () => {
    fakeFetch({ [orgInstallation("my-user")]: notFound, [userInstallation("my-user")]: installation(71) }).install();

    await expect(getAppInstallation(APP_ID, privateKey, "my-user")).resolves.toMatchObject({ id: 71 });
  });

  it("answers null when neither endpoint has an installation", async () => {
    fakeFetch({ [orgInstallation("no-app")]: notFound, [userInstallation("no-app")]: notFound }).install();

    await expect(getAppInstallation(APP_ID, privateKey, "no-app")).resolves.toBeNull();
  });

  it("rethrows any other refusal, so a rejected JWT is never read as not installed", async () => {
    fakeFetch({ [orgInstallation("my-org")]: githubError(401, "A JSON web token could not be decoded") }).install();

    const error = await getAppInstallation(APP_ID, privateKey, "my-org").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect(error).toMatchObject({ status: 401 });
  });
});

describe("readAppIdentity", () => {
  const GITHUB_DATE = "Tue, 10 Nov 2026 02:42:14 GMT";

  it("returns the slug, the subscribed events and GitHub's clock beside this host's, read when the response arrived", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-11-10T02:40:00Z"));
    try {
      const responseArrives = Date.parse("2026-11-10T02:40:03Z");
      fakeFetch({
        "GET /app": () => {
          vi.setSystemTime(responseArrives);
          return { json: { slug: "ai-implement", events: ["issue_comment", "pull_request"] }, headers: { Date: GITHUB_DATE } };
        },
      }).install();

      await expect(readAppIdentity(APP_ID, privateKey)).resolves.toStrictEqual({
        status: 200,
        slug: "ai-implement",
        events: ["issue_comment", "pull_request"],
        errorBody: "",
        githubTime: Date.parse(GITHUB_DATE),
        localTime: responseArrives,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns a refused JWT as an answer, with GitHub's clock still read", async () => {
    fakeFetch({ "GET /app": { ...githubError(401, "'Expiration time' claim ('exp') is too far in the future"), headers: { Date: GITHUB_DATE } } }).install();

    const read = await readAppIdentity(APP_ID, privateKey);
    expect(read).toMatchObject({ status: 401, slug: null, events: null, githubTime: Date.parse(GITHUB_DATE) });
    expect(read.errorBody).toContain("too far in the future");
  });

  it("reports no GitHub time when the response has no Date header", async () => {
    fakeFetch({ "GET /app": { json: { slug: "ai-implement" } } }).install();

    await expect(readAppIdentity(APP_ID, privateKey)).resolves.toMatchObject({ githubTime: null });
  });

  it("is uncached, so each call reads GitHub again", async () => {
    const api = fakeFetch({ "GET /app": [{ json: { slug: "a" } }, { json: { slug: "b" } }] }).install();

    expect((await readAppIdentity(APP_ID, privateKey)).slug).toBe("a");
    expect((await readAppIdentity(APP_ID, privateKey)).slug).toBe("b");
    expect(api.calls).toHaveLength(2);
  });
});

describe("appCredentialsRefused", () => {
  // Probed live at AII-1536: a bad key or a skewed clock answers 401, a wrong App ID 404 "Integration not found".
  it.each([[401, true], [404, true], [200, false], [403, false], [429, false], [500, false], [503, false]])(
    "reads HTTP %i from GET /app as refused: %s",
    (status, refused) => {
      expect(appCredentialsRefused({ status })).toBe(refused);
    },
  );
});

describe("listInstallationRepositoryNames", () => {
  const REPOS = "GET /installation/repositories";
  const fullPage = Array.from({ length: 100 }, (_, i) => ({ name: `Repo${i}` }));

  it("reads every page with the installation token, lowercasing each name", async () => {
    const api = fakeFetch({
      [REPOS]: [
        { json: { total_count: 101, repositories: fullPage } },
        { json: { total_count: 101, repositories: [{ name: "Backend" }] } },
      ],
    }).install();

    const names = await listInstallationRepositoryNames("ghs_x");
    expect(names.size).toBe(101);
    expect(names.has("backend") && names.has("repo0")).toBe(true);
    expect(api.calls.map((c) => c.url.searchParams.get("page"))).toEqual(["1", "2"]);
    expect(api.calls[0].headers.get("authorization")).toBe("Bearer ghs_x");
  });

  it("stops after a full page that reaches total_count", async () => {
    const api = fakeFetch({ [REPOS]: [{ json: { total_count: 100, repositories: fullPage } }] }).install();

    expect((await listInstallationRepositoryNames("ghs_x")).size).toBe(100);
    expect(api.calls).toHaveLength(1);
  });

  it("throws a GitHubApiError on a refused page", async () => {
    fakeFetch({ [REPOS]: githubError(403, "Resource not accessible by integration") }).install();

    const error = await listInstallationRepositoryNames("ghs_x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect(error).toMatchObject({ status: 403 });
  });
});

describe("getScopedInstallationToken permission intersection", () => {
  const PUBLICATION = { contents: "write", pull_requests: "write", workflows: "write", checks: "read" };
  // An org installation granting `granted` (omit for a reply with no permissions field), and mints answering in order.
  // GitHub's schema requires the field, so the reply without it covers the guard, not a reply GitHub is documented to send.
  const routes = (granted: Record<string, string> | undefined, ...minted: Reply[]) => fakeFetch({
    [orgInstallation("my-org")]: installation(1, { permissions: granted }),
    [mint(1)]: minted.length > 0 ? minted : [token("t")],
  }).install();
  const mintCalls = (api: ReturnType<typeof routes>) => api.calls.filter((call) => `${call.method} ${call.path}` === mint(1));
  const installationCalls = (api: ReturnType<typeof routes>) => api.calls.filter((call) => call.path.endsWith("/installation"));
  const mintBody = (api: ReturnType<typeof routes>, n = 0) => JSON.parse(mintCalls(api)[n].body);
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  const scoped = (perms: Record<string, string> = PUBLICATION, extra: Record<string, unknown> = {}) =>
    getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: perms, ...extra });

  it("leaves the body unchanged and does not warn when everything is granted", async () => {
    const api = routes({ ...PUBLICATION, metadata: "read" });
    await scoped();
    expect(mintBody(api)).toEqual({ permissions: PUBLICATION });
    expect(warn).not.toHaveBeenCalled();
  });

  it("drops a permission the installation lacks, warns once naming it and the owner, and still mints", async () => {
    const api = routes({ contents: "write", pull_requests: "write", workflows: "write" });
    const result = await scoped();
    expect(result.token).toBe("t");
    expect(mintBody(api).permissions).toEqual({ contents: "write", pull_requests: "write", workflows: "write" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("checks");
    expect(warn.mock.calls[0][0]).toContain("my-org");
  });

  it("lowers write to read where only read is granted, leaving the others unchanged", async () => {
    const api = routes({ ...PUBLICATION, workflows: "read" });
    await scoped();
    expect(mintBody(api).permissions).toEqual({ ...PUBLICATION, workflows: "read" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("workflows");
  });

  it("keeps a read request when the installation grants write", async () => {
    const api = routes({ contents: "write" });
    await scoped({ contents: "read" });
    expect(mintBody(api).permissions).toEqual({ contents: "read" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("passes through a level the rank does not know", async () => {
    const api = routes({ contents: "write" });
    await scoped({ contents: "superuser" });
    expect(mintBody(api).permissions).toEqual({ contents: "superuser" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns once for the same owner and permission across mints, and again after clearTokenCache", async () => {
    routes({ contents: "write" }, token("t1"), token("t2"), token("t3"));
    await scoped({ contents: "write", checks: "read" });
    await scoped({ contents: "write", checks: "read" }, { forceRefresh: true });
    expect(warn).toHaveBeenCalledTimes(1);
    clearTokenCache();
    await scoped({ contents: "write", checks: "read" });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("throws the same GitHubApiError when the installation lookup fails", async () => {
    fakeFetch({ [orgInstallation("my-org")]: notFound, [userInstallation("my-org")]: notFound }).install();
    await expect(scoped()).rejects.toMatchObject({ status: 404, path: "/users/my-org/installation" });
  });

  it("passes the request through when the installation response has no permissions field", async () => {
    const api = routes(undefined);
    await scoped();
    expect(mintBody(api)).toEqual({ permissions: PUBLICATION });
    expect(warn).not.toHaveBeenCalled();
  });

  it("makes no installation request on a cache hit", async () => {
    const api = routes({ contents: "write" });
    await scoped({ contents: "write", checks: "read" });
    expect(installationCalls(api)).toHaveLength(1);
    expect(mintCalls(api)).toHaveLength(1);
    await scoped({ contents: "write", checks: "read" });
    expect(installationCalls(api)).toHaveLength(1);
    expect(mintCalls(api)).toHaveLength(1);
  });

  it("throws without a mint request when nothing requested is granted", async () => {
    const api = routes({ metadata: "read" });
    await expect(scoped({ checks: "read" })).rejects.toThrow(/my-org.*checks/);
    expect(mintCalls(api)).toHaveLength(0);
  });
});

describe("getScopedInstallationToken", () => {
  // One installation lookup and one mint for my-org's installation 1, each answering the same reply every time.
  const myOrg = (minted: Reply) => fakeFetch({ [orgInstallation("my-org")]: installation(1), [mint(1)]: minted }).install();

  it("sends permissions only in the request body", async () => {
    const api = myOrg(token("ghs_perms"));

    const result = await getScopedInstallationToken(APP_ID, privateKey, "my-org", {
      permissions: { contents: "read" },
    });
    expect(result.token).toBe("ghs_perms");

    const body = JSON.parse(api.calls[1].body);
    expect(body).toEqual({ permissions: { contents: "read" } });
    expect(body.repositories).toBeUndefined();
  });

  it("sends repositories only in the request body", async () => {
    const api = myOrg(token("ghs_repos"));

    await getScopedInstallationToken(APP_ID, privateKey, "my-org", {
      repositories: ["my-repo"],
    });

    const body = JSON.parse(api.calls[1].body);
    expect(body).toEqual({ repositories: ["my-repo"] });
    expect(body.permissions).toBeUndefined();
  });

  it("caches per-repository scoped mints separately from each other and from the broad mint", async () => {
    const api = fakeFetch({
      [orgInstallation("my-org")]: installation(1),
      [mint(1)]: [token("ghs_1"), token("ghs_2"), token("ghs_3")],
    }).install();
    const mints = () => api.calls.filter((call) => `${call.method} ${call.path}` === mint(1)).length;

    const a = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { repositories: ["repo-a"] });
    const b = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { repositories: ["repo-b"] });
    const broad = await getInstallationToken(APP_ID, privateKey, "my-org");
    expect(new Set([a.token, b.token, broad]).size).toBe(3);
    expect(mints()).toBe(3);

    expect((await getScopedInstallationToken(APP_ID, privateKey, "my-org", { repositories: ["repo-a"] })).token).toBe(a.token);
    expect((await getScopedInstallationToken(APP_ID, privateKey, "my-org", { repositories: ["repo-b"] })).token).toBe(b.token);
    expect(await getInstallationToken(APP_ID, privateKey, "my-org")).toBe(broad);
    expect(mints()).toBe(3);
  });

  it("sends both permissions and repositories in the request body", async () => {
    // The installation grants what is asked, so the mint passes both through unchanged.
    const api = fakeFetch({
      [orgInstallation("my-org")]: installation(1, { permissions: { contents: "write", issues: "write", metadata: "read" } }),
      [mint(1)]: token("ghs_both"),
    }).install();

    await getScopedInstallationToken(APP_ID, privateKey, "my-org", {
      permissions: { contents: "read", issues: "write" },
      repositories: ["repo-a", "repo-b"],
    });

    const body = JSON.parse(api.calls[1].body);
    expect(body).toEqual({
      permissions: { contents: "read", issues: "write" },
      repositories: ["repo-a", "repo-b"],
    });
  });

  it("sends no body when neither option is supplied", async () => {
    const api = myOrg(token("ghs_bare"));

    await getScopedInstallationToken(APP_ID, privateKey, "my-org");

    expect(api.calls[1].body).toBe("");
  });

  it("treats an empty permissions object as absent (no body sent)", async () => {
    const api = myOrg(token("ghs_empty_perms"));

    await getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: {} });

    expect(api.calls[1].body).toBe("");
  });

  it("treats an empty repositories array as absent (no body sent)", async () => {
    const api = myOrg(token("ghs_empty_repos"));

    await getScopedInstallationToken(APP_ID, privateKey, "my-org", { repositories: [] });

    expect(api.calls[1].body).toBe("");
  });

  it("treats both empty permissions and empty repositories as absent (no body sent)", async () => {
    const api = myOrg(token("ghs_empty_both"));

    await getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: {}, repositories: [] });

    expect(api.calls[1].body).toBe("");
  });

  it("returns a cached token on identical options (cache hit)", async () => {
    const api = fakeFetch({
      [orgInstallation("my-org")]: [installation(1)],
      [mint(1)]: [token("ghs_hit")],
    }).install();

    const t1 = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: { contents: "read" } });
    const t2 = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: { contents: "read" } });
    expect(t1.token).toBe("ghs_hit");
    expect(t2.token).toBe("ghs_hit");
    expect(t2.expiresAt).toBe(t1.expiresAt); // cache hit carries the real expiry through
    expect(t1.installationId).toBe(1);
    expect(t2.installationId).toBe(1); // and the installation id
    expect(api.calls).toHaveLength(2); // install + token, then served from cache
  });

  it("forceRefresh skips the cache read but still updates the cache", async () => {
    const api = fakeFetch({
      [orgInstallation("my-org")]: [installation(1), installation(1)],
      [mint(1)]: [token("ghs_first"), token("ghs_fresh")],
    }).install();

    const t1 = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { repositories: ["repo-a"] });
    const t2 = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { repositories: ["repo-a"], forceRefresh: true });
    const t3 = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { repositories: ["repo-a"] });
    expect(t1.token).toBe("ghs_first");
    expect(t2.token).toBe("ghs_fresh");
    expect(t3.token).toBe("ghs_fresh"); // the forced mint replaced the cached entry
    expect(api.calls).toHaveLength(4);
  });

  it("re-fetches on differing options for the same owner (cache miss)", async () => {
    const api = fakeFetch({
      [orgInstallation("my-org")]: [installation(1), installation(1)],
      [mint(1)]: [token("ghs_read"), token("ghs_write")],
    }).install();

    const t1 = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: { contents: "read" } });
    const t2 = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: { contents: "write" } });
    expect(t1.token).toBe("ghs_read");
    expect(t2.token).toBe("ghs_write");
    expect(api.calls).toHaveLength(4);
  });

  it("derives cache TTL from expires_at with a 5-minute safety margin", async () => {
    const baseMs = 1_700_000_000_000;
    const oneHourMs = 60 * 60 * 1000;
    const fiveMinMs = 5 * 60 * 1000;
    const realExpiry = new Date(baseMs + oneHourMs).toISOString();

    vi.spyOn(Date, "now").mockReturnValue(baseMs);

    const api = fakeFetch({
      [orgInstallation("my-org")]: [installation(1), installation(1)],
      // The second mint happens just past the boundary below, and its token expires an hour after that.
      [mint(1)]: [token("ghs_ttl", realExpiry), token("ghs_ttl2", new Date(baseMs + oneHourMs - fiveMinMs + 1 + oneHourMs).toISOString())],
    }).install();

    const minted = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: { contents: "read" } });
    expect(minted.expiresAt).toBe(realExpiry); // GitHub's expiry surfaces verbatim, no synthetic estimate
    expect(api.calls).toHaveLength(2);

    // Just before TTL boundary: cache still valid
    vi.spyOn(Date, "now").mockReturnValue(baseMs + oneHourMs - fiveMinMs - 1);
    const cached = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: { contents: "read" } });
    expect(cached.token).toBe("ghs_ttl");
    expect(cached.expiresAt).toBe(realExpiry);
    expect(api.calls).toHaveLength(2); // no request

    // Just past TTL boundary: cache expired → re-fetch
    vi.spyOn(Date, "now").mockReturnValue(baseMs + oneHourMs - fiveMinMs + 1);
    const fresh = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: { contents: "read" } });
    expect(fresh.token).toBe("ghs_ttl2");
    expect(api.calls).toHaveLength(4);
  });

  it("clearTokenCache() clears the scoped cache", async () => {
    const api = fakeFetch({
      [orgInstallation("my-org")]: [installation(1), installation(1)],
      [mint(1)]: [token("ghs_before"), token("ghs_after")],
    }).install();

    await getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: { contents: "read" } });
    expect(api.calls).toHaveLength(2);

    clearTokenCache();

    const result = await getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: { contents: "read" } });
    expect(result.token).toBe("ghs_after");
    expect(api.calls).toHaveLength(4); // re-fetched after cache was cleared
  });

  it("throws GitHubApiError with status and path on token-mint failure", async () => {
    myOrg(githubError(422, "Validation Failed"));

    await expect(
      getScopedInstallationToken(APP_ID, privateKey, "my-org", { permissions: { contents: "read" } }),
    ).rejects.toMatchObject({
      status: 422,
      path: "/app/installations/1/access_tokens",
    });
  });

  it("throws GitHubApiError when the installation is not found", async () => {
    fakeFetch({
      [orgInstallation("unknown-org")]: notFound,
      [userInstallation("unknown-org")]: notFound,
    }).install();

    await expect(
      getScopedInstallationToken(APP_ID, privateKey, "unknown-org", { permissions: { contents: "read" } }),
    ).rejects.toThrow('GitHub App not installed for owner "unknown-org"');
  });

  it("falls back to the user installation endpoint for non-org owners", async () => {
    const api = fakeFetch({
      [orgInstallation("my-user")]: notFound,
      [userInstallation("my-user")]: installation(5),
      [mint(5)]: token("ghs_user_scoped"),
    }).install();

    const result = await getScopedInstallationToken(APP_ID, privateKey, "my-user", {
      repositories: ["my-repo"],
    });
    expect(result.token).toBe("ghs_user_scoped");
    expect(api.calls[1].url.href).toBe("https://api.github.com/users/my-user/installation");
  });
});

describe("mintSourceTokenOrJwt", () => {
  it("returns an installation token when the App is installed (auth=installation)", async () => {
    fakeFetch({
      [orgInstallation("my-org")]: installation(1),
      [mint(1)]: token("ghs_installed"),
    }).install();

    const result = await mintSourceTokenOrJwt(APP_ID, privateKey, "my-org", {
      permissions: { contents: "read" }, repositories: ["my-repo"],
    });

    expect(result.token).toBe("ghs_installed");
    expect(result.authMode).toBe("installation");
  });

  // The App is not installed on the watched owner, which both installation endpoints answer with 404.
  const notInstalledOnBuildDown = { [orgInstallation("BuildDownAI")]: notFound, [userInstallation("BuildDownAI")]: notFound };
  // GET /app/installations as GitHub answers it, one installation on the client's own organization.
  const appInstallations = (...logins: string[]): ReplyInit => ({
    json: logins.map((login, i) => ({
      id: 7 + i,
      account: { login, type: "Organization" },
      repository_selection: "selected",
      permissions: { contents: "write", metadata: "read" },
      target_type: "Organization",
    })),
  });

  it("reads another owner's public repository with a token from an account the App is installed on, metadata only and unscoped", async () => {
    const api = fakeFetch({
      ...notInstalledOnBuildDown,
      "GET /app/installations": appInstallations("client-org"),
      [orgInstallation("client-org")]: installation(7),
      [mint(7)]: token("ghs_own"),
    }).install();

    const result = await mintSourceTokenOrJwt(APP_ID, privateKey, "BuildDownAI", {
      permissions: { statuses: "read" }, repositories: ["AI-Implement"],
    });

    expect(result).toEqual({ token: "ghs_own", authMode: "public" });
    // GitHub refuses a mint naming a repository outside the installation (422), and a public repository needs no permission but metadata.
    const minted = api.calls.find((call) => `${call.method} ${call.path}` === mint(7))!;
    expect(JSON.parse(minted.body)).toEqual({ permissions: { metadata: "read" } });
  });

  it("reuses that installation's token on the next read", async () => {
    const api = fakeFetch({
      ...notInstalledOnBuildDown,
      "GET /app/installations": appInstallations("client-org"),
      [orgInstallation("client-org")]: installation(7),
      [mint(7)]: token("ghs_own"),
    }).install();
    const mints = () => api.calls.filter((call) => `${call.method} ${call.path}` === mint(7)).length;

    await mintSourceTokenOrJwt(APP_ID, privateKey, "BuildDownAI", { permissions: { contents: "read" }, repositories: ["AI-Implement"] });
    const again = await mintSourceTokenOrJwt(APP_ID, privateKey, "BuildDownAI", { permissions: { statuses: "read" }, repositories: ["AI-Implement"] });

    expect(again.token).toBe("ghs_own");
    expect(mints()).toBe(1);
  });

  it("reads with no token only when the App is installed nowhere", async () => {
    const api = fakeFetch({ ...notInstalledOnBuildDown, "GET /app/installations": appInstallations() }).install();

    const result = await mintSourceTokenOrJwt(APP_ID, privateKey, "BuildDownAI", {
      permissions: { contents: "read" }, repositories: ["AI-Implement"],
    });

    expect(result).toEqual({ token: null, authMode: "public" });
    expect(api.calls.map((call) => `${call.method} ${call.path}`)).toEqual([orgInstallation("BuildDownAI"), userInstallation("BuildDownAI"), "GET /app/installations"]);
  });

  it("rethrows a failed installation listing rather than reading with no token", async () => {
    fakeFetch({ ...notInstalledOnBuildDown, "GET /app/installations": githubError(500, "Internal Server Error") }).install();

    await expect(
      mintSourceTokenOrJwt(APP_ID, privateKey, "BuildDownAI", { permissions: { contents: "read" } }),
    ).rejects.toMatchObject({ status: 500 });
  });

  it("rethrows non-404 mint errors without falling back", async () => {
    fakeFetch({
      [orgInstallation("my-org")]: installation(1),
      [mint(1)]: githubError(422, "Validation Failed"),
    }).install();

    await expect(
      mintSourceTokenOrJwt(APP_ID, privateKey, "my-org", { permissions: { contents: "read" } }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("rethrows a 500 from the installation endpoint without falling back", async () => {
    // No user-installation route: a fallback request would fail the test.
    fakeFetch({ [orgInstallation("my-org")]: githubError(500, "Internal Server Error") }).install();

    await expect(
      mintSourceTokenOrJwt(APP_ID, privateKey, "my-org"),
    ).rejects.toMatchObject({ status: 500 });
  });
});

describe("createAppJwt clock-skew tolerance", () => {
  // A fixed reference second (~2027) to reason about relative to GitHub's clock.
  const REF = 1_800_000_000;

  it("backdates iat and pulls exp below GitHub's cap by the tolerance; iss is the app id", () => {
    vi.spyOn(Date, "now").mockReturnValue(REF * 1000);

    const payload = decodePayload(createAppJwt(APP_ID, privateKey));
    expect(payload.iat).toBe(REF - 300); // backdated by the tolerance
    expect(payload.exp).toBe(REF + 300); // 300s below GitHub's 600s cap
    expect(payload.iss).toBe(APP_ID);
  });

  // GitHub validates against ITS clock. Simulate a host running `skew` seconds ahead of GitHub
  // (REF = GitHub's now): iat must not be in GitHub's future, exp must be <= GitHub's now + 600.
  it.each([0, 60, 120, 300])(
    "stays within GitHub's bounds when the host clock is %i s ahead",
    (skew) => {
      vi.spyOn(Date, "now").mockReturnValue((REF + skew) * 1000);

      const payload = decodePayload(createAppJwt(APP_ID, privateKey));
      expect(payload.iat).toBeLessThanOrEqual(REF);       // not in GitHub's future
      expect(payload.exp).toBeLessThanOrEqual(REF + 600); // within GitHub's 10-min exp cap
    },
  );

  it("exceeds GitHub's exp cap one second past the tolerance (pins the margin)", () => {
    vi.spyOn(Date, "now").mockReturnValue((REF + 301) * 1000); // 1s past CLOCK_SKEW_TOLERANCE_S

    const payload = decodePayload(createAppJwt(APP_ID, privateKey));
    // exp = (REF + 301) + 300 = REF + 601 → 1s over GitHub's cap: the failure the margin defends
    // against. Widening or removing CLOCK_SKEW_TOLERANCE_S makes this assertion fail — the guard.
    expect(payload.exp).toBeGreaterThan(REF + 600);
  });

  it("emits the widened claims on the real mint path (through getInstallation)", async () => {
    vi.spyOn(Date, "now").mockReturnValue(REF * 1000);
    const api = fakeFetch({
      [orgInstallation("my-org")]: installation(7),
      [mint(7)]: token("ghs_x"),
    }).install();

    await getInstallation(APP_ID, privateKey, "my-org");

    const auth = api.calls[0].headers.get("Authorization") ?? "";
    const payload = decodePayload(auth.replace(/^Bearer /, ""));
    expect(payload.iat).toBe(REF - 300);
    expect(payload.exp).toBe(REF + 300);
  });
});

describe("BuildDown GitHub authentication transport", () => {
  beforeEach(() => {
    vi.stubEnv("GITHUB_TOKEN_SOURCE", "builddown");
    vi.stubEnv("BUILDDOWN_OIDC_ISSUER", "https://control.example");
    vi.stubEnv("BUILDDOWN_OIDC_CLIENT_ID", "client");
    vi.stubEnv("BUILDDOWN_OIDC_CLIENT_SECRET", "test-client-secret");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    "http://control.example", "https://user:password@control.example",
    "https://control.example?query=value", "https://control.example#fragment", "invalid",
  ])("rejects unsafe issuer %s before sending credentials", async (issuer) => {
    vi.stubEnv("BUILDDOWN_OIDC_ISSUER", issuer);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(getInstallationToken("", "", "owner")).rejects.toThrow("valid HTTPS");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requests the GitHub audience and scope with redirects disabled and redacts OAuth errors", async () => {
    let requestIsCorrect = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const body = init.body as URLSearchParams;
      // Compare without emitting credential-bearing requests on assertion failure.
      requestIsCorrect = url === "https://control.example/api/auth/oauth2/token"
        && init.method === "POST" && init.redirect === "error"
        && body.get("grant_type") === "client_credentials"
        && body.get("client_id") === "client"
        && body.get("client_secret") === "test-client-secret"
        && body.get("scope") === "connections:github"
        && body.get("resource") === "https://control.example/api/connections";
      return Response.json({ error: "test-client-secret" }, { status: 401 });
    }));
    const error = await getScopedInstallationToken("", "", "owner").catch((err: unknown) => err);
    expect(requestIsCorrect).toBe(true);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect(error).toMatchObject({ status: 401, bodyText: "" });
    expect(String(error).includes("test-client-secret")).toBe(false);
    expect(JSON.stringify(error).includes("test-client-secret")).toBe(false);
  });

  it("redacts transport errors and makes them retryable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("test-client-secret")));
    const error = await getInstallationToken("", "", "owner").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect(error).toMatchObject({ status: 503, bodyText: "" });
    expect(String(error).includes("test-client-secret")).toBe(false);
    expect(JSON.stringify(error).includes("test-client-secret")).toBe(false);
  });

  it.each(["oauth-body", "oauth-transport", "route-body", "route-transport"])(
    "does not expose upstream credential echoes from %s",
    async (failure) => {
      const credentials = ["test-client-secret", "control-access-credential", "github-installation-credential"];
      const echo = credentials.join(" ");
      const logs = ["log", "warn", "error", "info", "debug"].map((method) =>
        vi.spyOn(console, method as "log").mockImplementation(() => {}));
      let requests = 0;
      let redirectsDisabled = true;
      vi.stubGlobal("fetch", vi.fn(async (_input: string, init: RequestInit) => {
        requests++;
        redirectsDisabled &&= init.redirect === "error";
        if (requests === 1 && failure.startsWith("route")) {
          return Response.json({ access_token: credentials[1] });
        }
        if (failure.endsWith("transport")) throw new Error(echo);
        // This is an adversarial error echo, not a substitute for a producer route recording.
        return Response.json({ error: echo, message: echo }, { status: 503 });
      }));
      const error = await getInstallationToken("", "", "owner").catch((err: unknown) => err);
      expect(error).toBeInstanceOf(GitHubApiError);
      expect(error).toMatchObject({ status: 503, bodyText: "" });
      expect(requests).toBe(failure.startsWith("route") ? 2 : 1);
      expect(redirectsDisabled).toBe(true);
      const captured = [String(error), JSON.stringify(error), ...logs.map(log => JSON.stringify(log.mock.calls))];
      // Boolean assertions keep credentials out of failure diagnostics too.
      expect(captured.every(text => credentials.every(credential => !text.includes(credential)))).toBe(true);
    },
  );

});

describe("BuildDown GitHub request bodies", () => {
  beforeEach(() => {
    vi.stubEnv("GITHUB_TOKEN_SOURCE", "builddown");
    vi.stubEnv("GITHUB_APP_ID", undefined);
    vi.stubEnv("GITHUB_APP_PRIVATE_KEY", undefined);
    vi.stubEnv("BUILDDOWN_OIDC_ISSUER", "https://control.example");
    vi.stubEnv("BUILDDOWN_OIDC_CLIENT_ID", "client");
    vi.stubEnv("BUILDDOWN_OIDC_CLIENT_SECRET", "test-client-secret");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  // Stop at the route boundary: successful route answers must come from producer recordings.
  const wholeInstallationCalls = {
    getInstallation: () => getInstallation("", "", "owner"),
    getInstallationToken: () => getInstallationToken("", "", "owner"),
    refreshInstallationToken: () => refreshInstallationToken("", "", "owner"),
    getScopedInstallationToken: () => getScopedInstallationToken("", "", "owner"),
    getInstallationId: () => getInstallationId("", "", "owner"),
    getAppInstallation: () => getAppInstallation("", "", "owner"),
    getAppSlug: () => getAppSlug("", ""),
  };

  it.each(Object.entries(wholeInstallationCalls))("%s sends no whole-installation body without App credentials", async (_name, call) => {
    let reachedRoute = false;
    let bodyAbsent = false;
    let redirectsDisabled = true;
    vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
      redirectsDisabled &&= init.redirect === "error";
      if (input === "https://control.example/api/auth/oauth2/token") {
        return Response.json({ access_token: "control-access-credential" });
      }
      reachedRoute = input === "https://control.example/api/connections/github/token" && init.method === "POST";
      bodyAbsent = init.body === undefined;
      throw new Error("stop before route response");
    }));
    await expect(call()).rejects.toMatchObject({ status: 503 });
    expect(reachedRoute).toBe(true);
    expect(bodyAbsent).toBe(true);
    expect(redirectsDisabled).toBe(true);
  });
});


describe("BuildDown GitHub producer answers", () => {
  const owner = "acme";
  const scoped = recording("ok-scoped.json").request.body;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    for (const [key, value] of Object.entries({ GITHUB_TOKEN_SOURCE: "builddown", BUILDDOWN_OIDC_ISSUER: "https://control.example", BUILDDOWN_OIDC_CLIENT_ID: "client", BUILDDOWN_OIDC_CLIENT_SECRET: "test-client-secret" })) vi.stubEnv(key, value);
    vi.stubEnv("GITHUB_APP_ID", undefined);
    vi.stubEnv("GITHUB_APP_PRIVATE_KEY", undefined);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  const calls = {
    getInstallation: () => getInstallation("", "", owner),
    getInstallationToken: () => getInstallationToken("", "", owner),
    refreshInstallationToken: () => refreshInstallationToken("", "", owner),
    getScopedInstallationToken: () => getScopedInstallationToken("", "", owner, scoped),
    getInstallationId: () => getInstallationId("", "", owner),
    getAppInstallation: () => getAppInstallation("", "", owner),
    getAppSlug: () => getAppSlug("", ""),
  };
  it.each(Object.entries(calls))("%s answers from the route with empty App credentials", async (name, call) => {
    if (name === "getScopedInstallationToken") {
      githubRecordingFetch(["ok-whole-install.json"]);
      await getAppSlug("", "");
    }
    const api = githubRecordingFetch([name === "getScopedInstallationToken" ? "ok-scoped.json" : "ok-whole-install.json"]);
    const result = await call();
    if (["getInstallationToken", "refreshInstallationToken"].includes(name)) expect(result === answer.token).toBe(true);
    if (name === "getInstallationId") expect(result).toBe(answer.installationId);
    if (name === "getAppSlug") expect(result).toBe(answer.appSlug);
    if (name === "getAppInstallation") expect(result).toEqual({ id: answer.installationId, repository_selection: answer.repositorySelection, permissions: answer.installationPermissions });
    if (name === "getInstallation" || name === "getScopedInstallationToken") {
      const details = result as Awaited<ReturnType<typeof getInstallation>> | Awaited<ReturnType<typeof getScopedInstallationToken>>;
      expect(details.token === answer.token).toBe(true);
      expect(details.installationId).toBe(answer.installationId);
      expect(details.expiresAt).toBe(name === "getInstallation" ? Date.parse(answer.expiresAt) : answer.expiresAt);
      if ("repositorySelection" in details) expect(details.repositorySelection).toBe(answer.repositorySelection);
    }
    expect(api.calls).toHaveLength(2);
  });

  it("learns a mismatched source account before repository scope, including after identity expiry", async () => {
    const api = githubRecordingFetch(["ok-whole-install.json", "ok-whole-install.json"]);
    const options = { permissions: { contents: "read" }, repositories: ["AI-Implement"] };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await mintSourceTokenOrJwt("", "", "BuildDownAI", options))
        .toEqual({ token: null, authMode: "public" });
      expect(api.calls.filter(call => call.path === "/api/connections/github/token").map(call => JSON.parse(call.body)))
        .toEqual(Array(attempt + 1).fill({ permissions: { metadata: "read" } }));
      vi.advanceTimersByTime(5 * 60 * 1000);
    }
  });

  it("learns a matching account then caches only the repository token", async () => {
    const api = githubRecordingFetch(["ok-whole-install.json", "ok-scoped.json", "ok-scoped.json"]);
    const result = await getScopedInstallationToken("", "", "ACME", scoped);
    expect(result).toEqual(expect.objectContaining({ token: recording("ok-scoped.json").response.body.token, permissions: recording("ok-scoped.json").response.body.permissions }));
    expect(await getScopedInstallationToken("", "", "ACME", scoped)).toEqual(result);
    expect(api.calls).toHaveLength(4);
    await getScopedInstallationToken("", "", owner, { ...scoped, repositories: ["other"] });
    expect(api.calls.filter(call => call.path === "/api/connections/github/token").map(call => JSON.parse(call.body)))
      .toEqual([{ permissions: { metadata: "read" } }, scoped, { ...scoped, repositories: ["other"] }]);
  });

  it("throws an account discovery 503 without public fallback or a repository request", async () => {
    const api = githubRecordingFetch(["github-failed.json"]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(mintSourceTokenOrJwt("", "", "BuildDownAI", { repositories: ["AI-Implement"] }))
      .rejects.toMatchObject({ status: 503 });
    expect(api.calls).toHaveLength(2);
    expect(JSON.parse(api.calls[1].body)).toEqual({ permissions: { metadata: "read" } });
    expect(log).not.toHaveBeenCalled();
  });

  it("reuses the BuildDown app slug on repeated calls", async () => {
    const api = githubRecordingFetch(["ok-whole-install.json"]);
    expect(await getAppSlug("", "")).toBe(answer.appSlug);
    expect(await getAppSlug("", "")).toBe(answer.appSlug);
    expect(api.calls).toHaveLength(2);
  });

  it("reads the public source repository with no token when the BuildDown installation is not connected, never listing App installations", async () => {
    const api = githubRecordingFetch(["not-connected.json"]);

    expect(await mintSourceTokenOrJwt("", "", "BuildDownAI", { permissions: { contents: "read" }, repositories: ["AI-Implement"] }))
      .toEqual({ token: null, authMode: "public" });
    expect(api.calls).toHaveLength(2);
    expect(api.calls.every((call) => !/^\/app(?:\/|$)/.test(call.path))).toBe(true);
  });

  it("uses the BuildDown installation token when it covers the source owner", async () => {
    const api = githubRecordingFetch(["ok-whole-install.json", "ok-scoped.json"]).install();

    expect(await mintSourceTokenOrJwt("", "", owner, { permissions: { contents: "read" }, repositories: ["AI-Implement"] }))
      .toEqual({ token: answer.token, authMode: "installation" });
    expect(api.calls.every((call) => !/^\/app(?:\/|$)/.test(call.path))).toBe(true);
  });

  it.each([["github-failed.json", 503], ["rate-limited.json", 429]])(
    "preserves a non-404 control-plane failure (%s) instead of reading anonymously",
    async (name, status) => {
      const api = githubRecordingFetch([name]).install();

      await expect(mintSourceTokenOrJwt("", "", "BuildDownAI", { permissions: { contents: "read" } }))
        .rejects.toMatchObject({ status });
      expect(api.calls.every((call) => !/^\/app(?:\/|$)/.test(call.path))).toBe(true);
    },
  );

  it.each(Object.entries(calls).filter(([name]) => name !== "getAppSlug"))("reuses the app slug after %s succeeds", async (name, call) => {
    if (name === "getScopedInstallationToken") {
      githubRecordingFetch(["ok-whole-install.json"]);
      await getAppSlug("", "");
    }
    const api = githubRecordingFetch([name === "getScopedInstallationToken" ? "ok-scoped.json" : "ok-whole-install.json"]);
    await call();
    expect(await getAppSlug("", "")).toBe(answer.appSlug);
    expect(api.calls).toHaveLength(2);
  });

  it("requests the app slug again after not_connected clears the cache", async () => {
    const api = githubRecordingFetch(["ok-whole-install.json", "not-connected.json", "ok-whole-install.json"]);
    expect(await getAppSlug("", "")).toBe(answer.appSlug);
    await expect(refreshInstallationToken("", "", owner)).rejects.toMatchObject({ status: 404 });
    expect(api.calls).toHaveLength(4);
    expect(await getAppSlug("", "")).toBe(answer.appSlug);
    expect(api.calls).toHaveLength(6);
  });

  it("keeps broad and scoped caches separate, reuses entries and renews at the expiry margin", async () => {
    const api = githubRecordingFetch(["ok-whole-install.json", "ok-scoped.json", "ok-whole-install.json", "ok-scoped.json"]);
    expect(await getInstallationToken("", "", owner) === answer.token).toBe(true);
    expect((await getScopedInstallationToken("", "", owner, scoped)).token === answer.token).toBe(true);
    expect(api.calls).toHaveLength(4);
    vi.setSystemTime(Date.parse(answer.expiresAt) - 5 * 60 * 1000 - 1);
    expect(await getInstallationToken("", "", owner) === answer.token).toBe(true);
    expect(await getInstallationId("", "", owner)).toBe(answer.installationId);
    expect((await getScopedInstallationToken("", "", owner, scoped)).token === answer.token).toBe(true);
    expect(api.calls).toHaveLength(4);
    vi.advanceTimersByTime(1);
    await getInstallationToken("", "", owner);
    await getScopedInstallationToken("", "", owner, scoped);
    expect(api.calls).toHaveLength(8);
  });

  it("isolates repository and permission keys, normalizes ordering, and honors forced refresh", async () => {
    githubRecordingFetch(["ok-whole-install.json"]);
    await getAppSlug("", "");
    const api = githubRecordingFetch(Array(6).fill("ok-scoped.json"));
    await getScopedInstallationToken("", "", owner, scoped);
    await getScopedInstallationToken("", "", owner, { ...scoped, permissions: { actions: "read", contents: "write" } });
    expect(api.calls).toHaveLength(2);
    await getScopedInstallationToken("", "", owner, { ...scoped, repositories: ["other"] });
    await getScopedInstallationToken("", "", owner, { ...scoped, permissions: { contents: "read" } });
    await getScopedInstallationToken("", "", owner, { ...scoped, forceRefresh: true });
    expect(api.calls).toHaveLength(8);
    await getInstallationToken("", "", owner);
    await refreshInstallationToken("", "", owner);
    expect(api.calls).toHaveLength(12);
  });

  it("uses the producer's granted installation permissions rather than requested permissions", async () => {
    githubRecordingFetch(["ok-whole-install.json", "ok-scoped.json", "ok-scoped.json"]);
    const result = await getScopedInstallationToken("", "", owner, scoped);
    expect(result.permissions).toEqual(recording("ok-scoped.json").response.body.permissions);
    expect(result.permissions?.contents).toBe("read");
    const cached = await getScopedInstallationToken("", "", owner, scoped);
    expect(cached.permissions).toEqual(result.permissions);
    const installation = await getAppInstallation("", "", owner);
    expect(installation?.permissions).toEqual(recording("ok-scoped.json").response.body.installationPermissions);
    expect(installation?.permissions.contents).toBe("read");
  });

  it.each(Object.entries(calls).filter(([name]) => name !== "getAppSlug"))("%s rejects a cached owner mismatch without a mint", async (name) => {
    const api = githubRecordingFetch(["ok-whole-install.json"]);
    await getInstallationToken("", "", owner);
    const other = "other-owner";
    const mismatches: Record<string, () => Promise<unknown>> = {
      getInstallation: () => getInstallation("", "", other),
      getInstallationToken: () => getInstallationToken("", "", other),
      refreshInstallationToken: () => refreshInstallationToken("", "", other),
      getScopedInstallationToken: () => getScopedInstallationToken("", "", other),
      getInstallationId: () => getInstallationId("", "", other),
      getAppInstallation: () => getAppInstallation("", "", other),
    };
    for (let i = 0; i < 2; i++) {
      const error = await mismatches[name]().catch((error: unknown) => error);
      expect(error).toBeInstanceOf(GitHubApiError);
      expect(error).toMatchObject({ status: 404, path: `/orgs/${other}/installation` });
    }
    expect(api.calls).toHaveLength(2);
  });

  it("checks the first response owner and accepts case-insensitive matches", async () => {
    const api = githubRecordingFetch(["ok-whole-install.json", "ok-whole-install.json"]);
    await expect(getInstallationToken("", "", "other-owner")).rejects.toMatchObject({ status: 404, path: "/orgs/other-owner/installation" });
    await expect(getInstallationId("", "", "other-owner")).rejects.toMatchObject({ status: 404 });
    expect(api.calls).toHaveLength(2);
    expect(await getInstallationToken("", "", "ACME") === answer.token).toBe(true);
    expect(api.calls).toHaveLength(4);
  });

  it("not_connected clears both caches and login; reconnect replaces login", async () => {
    const api = githubRecordingFetch(["ok-whole-install.json", "ok-scoped.json", "not-connected.json", "ok-whole-install.json", "ok-scoped.json"]);
    await getInstallationToken("", "", owner);
    await getScopedInstallationToken("", "", owner, scoped);
    await expect(refreshInstallationToken("", "", owner)).rejects.toMatchObject({ status: 404, path: "/orgs/acme/installation" });
    // A new owner must reach the route after disconnect, proving the cached login was dropped.
    await expect(getInstallationToken("", "", "other-owner")).rejects.toMatchObject({ status: 404 });
    expect(api.calls).toHaveLength(8);
    // The successful answer reinstated acme, so the next miss costs no request.
    await expect(getInstallationId("", "", "other-owner")).rejects.toMatchObject({ status: 404 });
    expect(api.calls).toHaveLength(8);
    // Both old token entries must have been removed, even though their expiry is still in the future.
    await getScopedInstallationToken("", "", owner, scoped);
    expect(api.calls).toHaveLength(10);
    // No broad token was cached by the mismatched reconnect answer.
    const broad = githubRecordingFetch(["ok-whole-install.json"]);
    await getInstallationToken("", "", owner);
    expect(broad.calls).toHaveLength(2);
  });

  it.each(["broad", "scoped", "identity", "installation"])("discovers a new account after the owner cache expires through %s", async (path) => {
    const reconnected = { ...answer, token: "new-account-token", installationId: 987,
      account: { ...answer.account, login: "new-account" } };
    const api = fakeFetch({
      "POST /api/auth/oauth2/token": { json: { access_token: "test-control-bearer" } },
      "POST /api/connections/github/token": [
        { json: answer }, { json: answer }, { json: reconnected }, { json: reconnected },
      ],
    }).install();
    await getInstallationToken("", "", owner);
    await getScopedInstallationToken("", "", owner, scoped);
    vi.advanceTimersByTime(5 * 60 * 1000);
    if (path === "broad") expect(await getInstallationToken("", "", "new-account")).toBe(reconnected.token);
    if (path === "scoped") expect((await getScopedInstallationToken("", "", "new-account", scoped)).token).toBe(reconnected.token);
    if (path === "identity") expect(await getInstallationId("", "", "new-account")).toBe(reconnected.installationId);
    if (path === "installation") expect((await getAppInstallation("", "", "new-account"))?.id).toBe(reconnected.installationId);
    expect(api.calls).toHaveLength(path === "scoped" ? 8 : 6);
    await expect(getInstallationToken("", "", owner)).rejects.toMatchObject({ status: 404 });
    await expect(getScopedInstallationToken("", "", owner, scoped)).rejects.toMatchObject({ status: 404 });
    expect(api.calls).toHaveLength(path === "scoped" ? 8 : 6);
  });

  it("replaces the account after reconnect and retires its predecessor's cached tokens", async () => {
    const reconnected = { ...answer, account: { ...answer.account, login: "new-account" } };
    // Vary only account identity to exercise reconnect; all route fields come from the producer recording.
    const api = fakeFetch({
      "POST /api/auth/oauth2/token": { json: { access_token: "test-control-bearer" } },
      "POST /api/connections/github/token": [
        { json: answer }, { json: answer },
        { status: 404, json: recording("not-connected.json").response.body },
        { json: reconnected }, { json: reconnected },
      ],
    }).install();
    await getInstallationToken("", "", owner);
    await getScopedInstallationToken("", "", owner, scoped);
    await expect(refreshInstallationToken("", "", owner)).rejects.toMatchObject({ status: 404 });
    expect(await getInstallationToken("", "", "new-account") === answer.token).toBe(true);
    await expect(getInstallationToken("", "", owner)).rejects.toMatchObject({ status: 404 });
    await expect(getScopedInstallationToken("", "", owner, scoped)).rejects.toMatchObject({ status: 404 });
    expect(api.calls).toHaveLength(8);
    await getScopedInstallationToken("", "", "new-account", scoped);
    expect(api.calls).toHaveLength(10);
  });

  it.each([["rate-limited.json", 429], ["github-failed.json", 503]] as const)("maps %s to a retryable HTTP status", async (name, status) => {
    githubRecordingFetch([name]);
    const error = await getInstallationToken("", "", owner).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect(error).toMatchObject({ status, path: "/api/connections/github/token" });
  });
});
