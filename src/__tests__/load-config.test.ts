// loadConfig's boot behaviors that share a decision with a setup check (AII-1532, pinned by AII-1544): boot reads the environment
// through the same functions the checks judge it with, so what a check reports is what boot did.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as IndexModule from "../index.js";
import { testDb } from "./helpers/test-db.js";

let index: typeof IndexModule;
let warn: ReturnType<typeof vi.spyOn>;
let output: string[];

beforeEach(async () => {
  ({ index } = (await testDb({ modules: { index: () => import("../index.js") } })).modules);
  vi.stubEnv("GITHUB_APP_ID", "1");
  vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "key");
  output = [];
  const capture = (...args: unknown[]): void => {
    output.push(args.map((arg) => (arg instanceof Error ? `${arg.message}\n${arg.stack ?? ""}` : String(arg))).join(" "));
  };
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
  warn = vi.spyOn(console, "warn").mockImplementation(capture);
});

/** Everything loadConfig wrote through console.log/warn/error, joined for a leak check. */
function diagnostics(): string {
  return output.join("\n");
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("loadConfig", () => {
  it("refuses the published placeholder access code, as env.admin-access-code reports it", () => {
    vi.stubEnv("ADMIN_ACCESS_CODE", "your-secret-access-code");
    expect(index.loadConfig().adminAccessCode).toBeNull();
    vi.stubEnv("ADMIN_ACCESS_CODE", "a-real-code");
    expect(index.loadConfig().adminAccessCode).toBe("a-real-code");
  });

  it("reads the poll interval from POLL_INTERVAL_MS with the parse env.poll-interval judges", () => {
    vi.stubEnv("POLL_INTERVAL_MS", "120000");
    expect(index.loadConfig().pollIntervalMs).toBe(120_000);
    // The shared parse keeps a value's leading digits, so the check and boot read "90000ms" alike.
    vi.stubEnv("POLL_INTERVAL_MS", "90000ms");
    expect(index.loadConfig().pollIntervalMs).toBe(90_000);
  });

  describe("GitHub token source boot requirements (AII-2184)", () => {
    const BUILD_DOWN = {
      GITHUB_TOKEN_SOURCE: "builddown",
      BUILDDOWN_OIDC_ISSUER: "https://control.example",
      BUILDDOWN_OIDC_CLIENT_ID: "client",
      BUILDDOWN_OIDC_CLIENT_SECRET: "sentinel-client-secret",
      OPERATOR_REFRESH_TOKEN_KEY: "sentinel-operator-key",
    };

    it("boots in builddown mode with no App id and no App key", () => {
      for (const [name, value] of Object.entries(BUILD_DOWN)) vi.stubEnv(name, value);
      vi.stubEnv("GITHUB_APP_ID", undefined);
      vi.stubEnv("GITHUB_APP_PRIVATE_KEY", undefined);
      const config = index.loadConfig();
      expect(config.githubAppId).toBe("");
      expect(config.githubAppPrivateKey).toBe("");
      // No credential value reaches a log line.
      expect(diagnostics()).not.toContain("sentinel-client-secret");
      expect(diagnostics()).not.toContain("sentinel-operator-key");
    });

    it.each(["BUILDDOWN_OIDC_ISSUER", "BUILDDOWN_OIDC_CLIENT_ID", "BUILDDOWN_OIDC_CLIENT_SECRET"])(
      "fails at boot in builddown mode, naming the missing %s and no secret value",
      (missing) => {
        for (const [name, value] of Object.entries(BUILD_DOWN)) vi.stubEnv(name, value);
        vi.stubEnv("GITHUB_APP_ID", undefined);
        vi.stubEnv("GITHUB_APP_PRIVATE_KEY", undefined);
        vi.stubEnv(missing, undefined);
        let message = "";
        try {
          index.loadConfig();
        } catch (error) {
          message = String(error);
        }
        expect(message).toContain(missing);
        expect(message).not.toContain("sentinel-client-secret");
        expect(message).not.toContain("sentinel-operator-key");
        const logged = diagnostics();
        expect(logged).not.toContain("sentinel-client-secret");
        expect(logged).not.toContain("sentinel-operator-key");
      },
    );

    it("fails at boot in builddown mode when neither refresh-key source is set", () => {
      for (const [name, value] of Object.entries(BUILD_DOWN)) vi.stubEnv(name, value);
      vi.stubEnv("GITHUB_TOKEN_SOURCE", "builddown");
      vi.stubEnv("OPERATOR_REFRESH_TOKEN_KEY", undefined);
      vi.stubEnv("GITHUB_APP_ID", undefined);
      vi.stubEnv("GITHUB_APP_PRIVATE_KEY", undefined);
      let message = "";
      try {
        index.loadConfig();
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain("OPERATOR_REFRESH_TOKEN_KEY");
      expect(message).not.toContain("sentinel-client-secret");
      const logged = diagnostics();
      expect(logged).not.toContain("sentinel-client-secret");
      expect(logged).not.toContain("sentinel-operator-key");
    });

    it("accepts the App-private-key fallback for the operator key in builddown mode", () => {
      for (const [name, value] of Object.entries(BUILD_DOWN)) vi.stubEnv(name, value);
      vi.stubEnv("OPERATOR_REFRESH_TOKEN_KEY", undefined);
      vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "sentinel-app-key");
      expect(() => index.loadConfig()).not.toThrow();
      expect(diagnostics()).not.toContain("sentinel-app-key");
    });

    it("own-App mode still requires both App variables and does not require OIDC", () => {
      vi.stubEnv("GITHUB_TOKEN_SOURCE", undefined);
      vi.stubEnv("GITHUB_APP_ID", undefined);
      vi.stubEnv("GITHUB_APP_PRIVATE_KEY", undefined);
      expect(() => index.loadConfig()).toThrow("Missing required env var: GITHUB_APP_ID");
      vi.stubEnv("GITHUB_APP_ID", "1");
      expect(() => index.loadConfig()).toThrow("Missing required env var: GITHUB_APP_PRIVATE_KEY");
      vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "key");
      expect(index.loadConfig().githubAppId).toBe("1");
    });
  });

  it("logs each sign-in provider it drops, naming what is missing", () => {
    vi.stubEnv("GOOGLE_OAUTH_CLIENT_ID", "client-id");
    index.loadConfig();
    expect(warn).toHaveBeenCalledWith("[main] google sign-in disabled: GOOGLE_OAUTH_CLIENT_SECRET not set");
  });
});
