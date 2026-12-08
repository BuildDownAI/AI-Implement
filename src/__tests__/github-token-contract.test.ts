import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearTokenCache, getScopedInstallationToken, type ScopedInstallationToken } from "../github-app-auth.js";
import { GitHubApiError } from "../github-errors.js";
import { githubContractRoot, readGithubContract, recording, githubRecordingFetch, githubIssuer, githubControlSecret, githubControlBearer, wholeGithubAnswer } from "./helpers/github-token-recordings.js";

const lock = recording("contracts.lock.json") as { repo: string; commit: string; files: Record<string, string> };
const scenarios = ["bad-body.json", "github-failed.json", "ineligible-client.json", "invalid-bearer.json", "missing-settings.json", "not-connected.json", "ok-scoped.json", "ok-whole-install.json", "rate-limited.json", "wrong-scope-or-audience.json"];
const ajv = new Ajv2020.default();
const validArgs = ajv.compile(recording("args.schema.json"));
const validResponse = ajv.compile(recording("response.schema.json"));
beforeEach(() => {
  clearTokenCache();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
  for (const [key, value] of Object.entries({ GITHUB_TOKEN_SOURCE: "builddown", BUILDDOWN_OIDC_ISSUER: githubIssuer, BUILDDOWN_OIDC_CLIENT_ID: "client", BUILDDOWN_OIDC_CLIENT_SECRET: githubControlSecret })) vi.stubEnv(key, value);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("pinned BuildDown GitHub token contract", () => {
  it("pins the producer commit and complete byte-identical inventory", () => {
    expect(lock.repo).toBe("BuildDownAI/Control-Plane");
    expect(lock.commit).toBe("f1b6e64bf0441bed5edfc285aaa8a4a80a1b5df1");
    expect(Object.keys(lock.files).sort()).toEqual([...scenarios, "args.schema.json", "response.schema.json"].sort());
    expect(readdirSync(githubContractRoot).sort()).toEqual(["contracts.lock.json", ...Object.keys(lock.files)].sort());
    for (const [name, hash] of Object.entries(lock.files)) expect(createHash("sha256").update(readGithubContract(name)).digest("hex")).toBe(hash);
  });
  it.each(scenarios)("replays %s against the real client", async name => {
    const exchange = recording(name);
    const logs = ["log", "warn", "error"].map(method => vi.spyOn(console, method as "log").mockImplementation(() => {}));
    if (exchange.request.body?.repositories !== undefined) {
      githubRecordingFetch(["ok-whole-install.json"]);
      await getScopedInstallationToken("", "", "acme", { permissions: { metadata: "read" } });
    }
    const api = githubRecordingFetch([name]);
    const outcome: ScopedInstallationToken | GitHubApiError = await getScopedInstallationToken("", "", "acme", exchange.request.body ?? undefined).catch((error: unknown) => {
      expect(error instanceof GitHubApiError).toBe(true);
      if (!(error instanceof GitHubApiError)) throw new Error("Unexpected token client failure");
      return error;
    });
    expect(api.calls).toHaveLength(2);
    const [oauth, route] = api.calls;
    expect(oauth.url.href).toBe(`${githubIssuer}/api/auth/oauth2/token`);
    expect(oauth.method).toBe("POST");
    // Boolean assertions prevent credentials from appearing in failure diagnostics.
    expect(JSON.stringify(Object.fromEntries(new URLSearchParams(oauth.body))) === JSON.stringify({ grant_type: "client_credentials", client_id: "client", client_secret: githubControlSecret, scope: "connections:github", resource: `${githubIssuer}/api/connections` })).toBe(true);
    expect(route.url.href).toBe(githubIssuer + exchange.request.path);
    expect(route.method).toBe(exchange.request.method);
    expect(route.headers.get("authorization") === `Bearer ${githubControlBearer}`).toBe(true);
    expect(route.headers.get("content-type")).toBe("application/json");
    expect(route.body).toBe(exchange.request.body === null ? "" : JSON.stringify(exchange.request.body));
    // The producer's bad-body scenario deliberately violates its schema; all valid requests must pass.
    expect(validArgs(route.body === "" ? {} : JSON.parse(route.body))).toBe(name !== "bad-body.json");
    expect(validResponse(exchange.response.body)).toBe(true);
    if (exchange.response.status === 200) {
      if (outcome instanceof GitHubApiError) throw new Error("Expected successful contract response");
      expect(outcome.token === exchange.response.body.token).toBe(true);
      expect(outcome.expiresAt).toBe(exchange.response.body.expiresAt);
      expect(outcome.installationId).toBe(exchange.response.body.installationId);
    } else {
      expect(outcome instanceof GitHubApiError).toBe(true);
      if (!(outcome instanceof GitHubApiError)) throw new Error("Expected contract error");
      expect(outcome.status).toBe(exchange.response.status);
      expect(outcome.path).toBe(name === "not-connected.json" ? "/orgs/acme/installation" : exchange.request.path);
    }
    const captured = JSON.stringify(logs.flatMap(log => log.mock.calls));
    expect([wholeGithubAnswer.token, githubControlBearer, githubControlSecret].every(secret => !captured.includes(secret))).toBe(true);
  });
});
