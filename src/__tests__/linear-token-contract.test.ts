import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureLinearAuthFromEnv, clearLinearTokenCache, __resetLinearAuthForTest, getLinearToken, LinearApiError } from "../linear-app-auth.js";

const root = new URL("./fixtures/contracts/linear-token/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, root));
const lock = JSON.parse(read("contracts.lock.json").toString()) as { repo: string; commit: string; files: Record<string, string> };
const issuer = "https://control.example";
const env = { LINEAR_TOKEN_SOURCE: "builddown", BUILDDOWN_OIDC_ISSUER: issuer, BUILDDOWN_OIDC_CLIENT_ID: "client", BUILDDOWN_OIDC_CLIENT_SECRET: "secret" };
beforeEach(() => { clearLinearTokenCache(); __resetLinearAuthForTest(); });

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("pinned BuildDown Linear token contract", () => {
  it("pins the producer commit and complete byte-identical inventory", () => {
    expect(lock.repo).toBe("BuildDownAI/Control-Plane");
    expect(lock.commit).toBe("7c57c7bbfda2148bf5053535d87043c4061f7dd4");
    expect(readdirSync(root).sort()).toEqual(["contracts.lock.json", ...Object.keys(lock.files)].sort());
    expect(Object.keys(lock.files).sort()).toEqual(["ineligible-client.json", "invalid-bearer.json", "missing-settings.json", "not-connected.json", "ok.json", "reconnect-needed.json", "refresh-failed.json", "response.schema.json", "wrong-scope-or-audience.json"]);
    for (const [name, hash] of Object.entries(lock.files)) expect(createHash("sha256").update(read(name)).digest("hex")).toBe(hash);
  });
  for (const name of Object.keys(lock.files).filter(name => name !== "response.schema.json")) {
    it(`replays ${name} with strict request matching`, async () => {
      const recording = JSON.parse(read(name).toString());
      const logs = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {}), vi.spyOn(console, "error").mockImplementation(() => {})];
      const bearer = recording.request.headers.authorization.slice("Bearer ".length);
      let exchanges = 0;
      const fake = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url === `${issuer}/api/auth/oauth2/token`) {
          expect(req.method).toBe("POST");
          expect(Object.fromEntries(req.headers)).toEqual({ "content-type": "application/x-www-form-urlencoded" });
          expect(Object.fromEntries(new URLSearchParams(await req.text()))).toEqual({ grant_type: "client_credentials", client_id: "client", client_secret: "secret", resource: `${issuer}/api/connections`, scope: "connections:linear" });
          return Response.json({ access_token: bearer });
        }
        expect(req.url).toBe(issuer + recording.request.path);
        expect(req.method).toBe(recording.request.method);
        expect(Object.fromEntries(req.headers)).toEqual(recording.request.headers);
        expect(await req.text()).toBe(recording.request.body === null ? "" : JSON.stringify(recording.request.body));
        exchanges++;
        return Response.json(recording.response.body, { status: recording.response.status, headers: recording.response.headers });
      });
      vi.stubGlobal("fetch", fake);
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
      configureLinearAuthFromEnv(env);
      if (recording.response.status === 200) {
        expect(await getLinearToken()).toBe(recording.response.body.accessToken);
        vi.setSystemTime(new Date(Date.parse(recording.response.body.expiresAt) - 3600001));
        await getLinearToken();
        expect(exchanges).toBe(1);
        vi.advanceTimersByTime(1);
        await getLinearToken();
        expect(exchanges).toBe(2);
      } else {
        const error = await getLinearToken().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(LinearApiError);
        expect(error).toMatchObject({ status: recording.response.status });
        if ([404, 409].includes(recording.response.status)) expect((error as Error).message).toContain(`${recording.response.body.error}: connect Linear on the BuildDown control plane`);
        expect(exchanges).toBe(1);
      }
      for (const log of logs) {
        expect(JSON.stringify(log.mock.calls)).not.toContain(bearer);
        expect(JSON.stringify(log.mock.calls)).not.toContain("<ACCESS_TOKEN>");
      }
    });
  }
});

it.each(["oauth", "linear"])("does not expose echoed credentials on %s failure", async (stage) => {
  const secretText = "control-token linear-token secret";
  const logs = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {}), vi.spyOn(console, "error").mockImplementation(() => {})];
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (input.endsWith("/api/auth/oauth2/token") && stage === "linear") return Response.json({ access_token: "control-token" });
    return Response.json({ error: secretText }, { status: 500 });
  }));
  configureLinearAuthFromEnv(env);
  const error = await getLinearToken().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(LinearApiError);
  for (const token of secretText.split(" ")) {
    expect(JSON.stringify(error)).not.toContain(token);
    expect((error as Error).message).not.toContain(token);
    for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(token);
  }
});
