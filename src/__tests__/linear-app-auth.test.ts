import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  configureLinearAuth,
  configureLinearAuthFromEnv,
  isLinearAuthConfigured,
  LinearApiError,
  getLinearToken,
  withLinearToken,
  clearLinearTokenCache,
  __setLinearTokenForTest,
  __resetLinearAuthForTest,
} from "../linear-app-auth.js";
import { fakeFetch, type FakeFetch, type Reply } from "./helpers/fake-fetch.js";

const TOKEN_ENDPOINT = "https://api.linear.app/oauth/token";
const THIRTY_DAYS_S = 2591999;

// The module only ever uses the global fetch for minting, so each reply is a mint response.
// With no replies, any mint fails the test.
function mintEndpoint(...replies: Reply[]): FakeFetch {
  return fakeFetch({ "POST /oauth/token": replies }).install();
}

function minted(accessToken: string): Reply {
  return { json: { access_token: accessToken, expires_in: THIRTY_DAYS_S } };
}

beforeEach(() => {
  clearLinearTokenCache();
  configureLinearAuth("client-id-123", "client-secret-abc");
});

describe("getLinearToken", () => {
  it("mints an app-actor token via the client-credentials grant", async () => {
    const fake = mintEndpoint(minted("lin_app_token"));

    const token = await getLinearToken();
    expect(token).toBe("lin_app_token");
    expect(fake.calls).toHaveLength(1);

    const [call] = fake.calls;
    expect(call.url.href).toBe(TOKEN_ENDPOINT);
    expect(call.method).toBe("POST");
    expect(call.headers.get("content-type")).toBe("application/x-www-form-urlencoded");

    // The body is form-encoded (URLSearchParams), not JSON — assert each field.
    const body = new URLSearchParams(call.body);
    expect(body.get("grant_type")).toBe("client_credentials");
    expect(body.get("client_id")).toBe("client-id-123");
    expect(body.get("client_secret")).toBe("client-secret-abc");
    expect(body.get("scope")).toBe("read,write");
    expect(body.get("actor")).toBe("app");
  });

  it("returns a cached token without re-minting", async () => {
    const fake = mintEndpoint(minted("cached_token"));

    const t1 = await getLinearToken();
    const t2 = await getLinearToken();
    expect(t1).toBe("cached_token");
    expect(t2).toBe("cached_token");
    expect(fake.calls).toHaveLength(1); // minted once, reused on the second call
  });

  it("de-dups concurrent mints into a single request", async () => {
    const fake = mintEndpoint(minted("token_a"), minted("token_b"));

    // Two callers race past an empty cache in the same tick. The in-flight guard should
    // collapse them onto one mint, so both see token_a and the second queued response
    // (token_b) is never consumed — without the guard, each would fire its own fetch.
    const [t1, t2] = await Promise.all([getLinearToken(), getLinearToken()]);
    expect(t1).toBe("token_a");
    expect(t2).toBe("token_a");
    expect(fake.calls).toHaveLength(1);
  });

  it("re-mints after the cache is cleared", async () => {
    const fake = mintEndpoint(minted("token_a"), minted("token_b"));

    expect(await getLinearToken()).toBe("token_a");
    clearLinearTokenCache();
    expect(await getLinearToken()).toBe("token_b");
    expect(fake.calls).toHaveLength(2);
  });

  it("throws when the mint request fails", async () => {
    mintEndpoint({ status: 401, text: "invalid_client" });
    await expect(getLinearToken()).rejects.toThrow(/401/);
  });

  it("throws a refused mint as a LinearApiError carrying Linear's status and body", async () => {
    mintEndpoint({ status: 401, text: "invalid_client" });
    const err = await getLinearToken().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearApiError);
    expect(err).toMatchObject({ status: 401, bodyText: "invalid_client", message: "Linear token mint failed (401): invalid_client" });
  });
});

describe("configureLinearAuthFromEnv", () => {
  it("configures the credential from both variables, and says so", async () => {
    __resetLinearAuthForTest();
    const fake = mintEndpoint(minted("from_env"));

    expect(configureLinearAuthFromEnv({ LINEAR_CLIENT_ID: "env-id", LINEAR_CLIENT_SECRET: "env-secret" })).toBe(true);
    expect(isLinearAuthConfigured()).toBe(true);
    await getLinearToken();
    const sent = new URLSearchParams(fake.calls[0].body);
    expect([sent.get("client_id"), sent.get("client_secret")]).toEqual(["env-id", "env-secret"]);
  });

  it.each([
    ["neither variable", {}],
    ["only the id", { LINEAR_CLIENT_ID: "env-id" }],
    ["only the secret", { LINEAR_CLIENT_SECRET: "env-secret" }],
    ["a blank id", { LINEAR_CLIENT_ID: "", LINEAR_CLIENT_SECRET: "env-secret" }],
  ])("leaves the credential unconfigured, and says so, with %s", (_case, env) => {
    __resetLinearAuthForTest();
    expect(configureLinearAuthFromEnv(env)).toBe(false);
    expect(isLinearAuthConfigured()).toBe(false);
  });
});

describe("withLinearToken", () => {
  it("hands the current token to the callback and returns its response", async () => {
    __setLinearTokenForTest("seeded_token"); // pre-seed so no mint round-trip fires
    const fake = mintEndpoint();
    const doFetch = vi.fn().mockResolvedValue({ status: 200, ok: true } as Response);

    const res = await withLinearToken(doFetch);
    expect(res.status).toBe(200);
    expect(doFetch).toHaveBeenCalledTimes(1);
    expect(doFetch).toHaveBeenCalledWith("seeded_token");
    expect(fake.calls).toHaveLength(0); // token was cached → no mint
  });

  it("re-mints and retries once on a 401", async () => {
    __setLinearTokenForTest("stale_token");
    // The re-mint (global fetch) yields a fresh token.
    const fake = mintEndpoint(minted("fresh_token"));
    const doFetch = vi
      .fn()
      .mockResolvedValueOnce({ status: 401, ok: false } as Response)
      .mockResolvedValueOnce({ status: 200, ok: true } as Response);

    const res = await withLinearToken(doFetch);
    expect(res.status).toBe(200);
    expect(doFetch).toHaveBeenCalledTimes(2);
    expect(doFetch).toHaveBeenNthCalledWith(1, "stale_token");
    expect(doFetch).toHaveBeenNthCalledWith(2, "fresh_token");
    expect(fake.calls).toHaveLength(1); // exactly one re-mint
  });

  it("does not retry past the second attempt", async () => {
    __setLinearTokenForTest("t1");
    mintEndpoint(minted("t2"));
    const doFetch = vi.fn().mockResolvedValue({ status: 401, ok: false } as Response);

    const res = await withLinearToken(doFetch);
    expect(res.status).toBe(401); // a second 401 is returned as-is for the caller to handle
    expect(doFetch).toHaveBeenCalledTimes(2);
  });
});

describe("isLinearAuthConfigured", () => {
  it("is true when both credentials are set", () => {
    expect(isLinearAuthConfigured()).toBe(true); // configured in beforeEach
  });

  it("is false, and getLinearToken throws, when unconfigured", async () => {
    __resetLinearAuthForTest(); // genuine null (never-configured) state, not a synthetic "" input
    mintEndpoint();
    expect(isLinearAuthConfigured()).toBe(false);
    await expect(getLinearToken()).rejects.toThrow(/not configured/);
  });
});

const builddownEnv = {
  LINEAR_TOKEN_SOURCE: "builddown", BUILDDOWN_OIDC_ISSUER: "https://control.example",
  BUILDDOWN_OIDC_CLIENT_ID: "oidc-id", BUILDDOWN_OIDC_CLIENT_SECRET: "oidc-secret",
};

describe("token source selection", () => {
  it.each([{}, { LINEAR_CLIENT_ID: "own-id", LINEAR_CLIENT_SECRET: "own-secret" }])("selects BuildDown ahead of own credentials %j", async (own) => {
    const fake = fakeFetch({ "POST /api/auth/oauth2/token": [{ json: { access_token: "control-token" } }], "POST /api/connections/linear/token": [{ json: { accessToken: "linear-token", expiresAt: "2027-01-01T00:00:00.000Z" } }] }).install();
    expect(configureLinearAuthFromEnv({ ...builddownEnv, ...own })).toBe(true);
    expect(isLinearAuthConfigured()).toBe(true);
    expect(await getLinearToken()).toBe("linear-token");
    expect(new URLSearchParams(fake.calls[0].body).get("client_id")).toBe("oidc-id");
  });
  it.each(["BUILDDOWN_OIDC_ISSUER", "BUILDDOWN_OIDC_CLIENT_ID", "BUILDDOWN_OIDC_CLIENT_SECRET"])("refuses BuildDown missing %s without fallback", (key) => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(configureLinearAuthFromEnv({ ...builddownEnv, [key]: "", LINEAR_CLIENT_ID: "own", LINEAR_CLIENT_SECRET: "secret" })).toBe(false);
    expect(isLinearAuthConfigured()).toBe(false);
    expect(log).toHaveBeenCalledWith("LINEAR_TOKEN_SOURCE=builddown needs BUILDDOWN_OIDC_ISSUER, BUILDDOWN_OIDC_CLIENT_ID and BUILDDOWN_OIDC_CLIENT_SECRET");
  });
  it.each([
    "http://control.example", "not-a-url", "https://", "ftp://control.example",
    "https://user:password@control.example", "https://control.example?redirect=http://other.example",
    "https://control.example#fragment",
  ])("rejects unsafe BuildDown issuer %s before sending credentials", async (issuer) => {
    const fake = fakeFetch({}).install();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(configureLinearAuthFromEnv({
      ...builddownEnv, BUILDDOWN_OIDC_ISSUER: issuer,
      LINEAR_CLIENT_ID: "own-id", LINEAR_CLIENT_SECRET: "own-secret",
    })).toBe(false);
    expect(isLinearAuthConfigured()).toBe(false);
    await expect(getLinearToken()).rejects.toThrow("Linear auth not configured");
    expect(fake.calls).toHaveLength(0);
    expect(log).toHaveBeenCalledWith("LINEAR_TOKEN_SOURCE=builddown needs a valid HTTPS BUILDDOWN_OIDC_ISSUER without credentials, query or fragment");
  });
  it.each([307, 308].flatMap(status => ["oauth", "linear"].map(stage => ({ status, stage }))))(
    "rejects $status redirects at the $stage step without forwarding credentials", async ({ status, stage }) => {
      const nativeFetch = globalThis.fetch;
      const paths: string[] = [];
      const server = createServer((req, res) => {
        paths.push(req.url!);
        if (req.url === "/api/auth/oauth2/token" && stage === "linear") {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ access_token: "control-token" }));
        } else {
          res.writeHead(status, { Location: "/credential-receiver" });
          res.end();
        }
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      // Route the validated HTTPS issuer to a local server while preserving native fetch's redirect handling.
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
        nativeFetch(String(input).replace("https://control.example", origin), init));
      try {
        configureLinearAuthFromEnv(builddownEnv);
        await expect(getLinearToken()).rejects.toThrow();
        expect(paths).toEqual(stage === "oauth"
          ? ["/api/auth/oauth2/token"]
          : ["/api/auth/oauth2/token", "/api/connections/linear/token"]);
        for (const [, init] of fetchSpy.mock.calls) expect(init?.redirect).toBe("error");
      } finally {
        fetchSpy.mockRestore();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    },
  );
  it.each([undefined, "other"])("keeps own-app selection for %s", (source) => {
    __resetLinearAuthForTest();
    expect(configureLinearAuthFromEnv({ ...builddownEnv, LINEAR_TOKEN_SOURCE: source })).toBe(false);
    expect(configureLinearAuthFromEnv({ ...builddownEnv, LINEAR_TOKEN_SOURCE: source, LINEAR_CLIENT_ID: "own", LINEAR_CLIENT_SECRET: "secret" })).toBe(true);
  });
});
