import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as RunnerModeModule from "../runner-mode.js";
import type * as DedupModule from "../dedup.js";
import type * as SeedOnceSettingsModule from "../seed-once-settings.js";
import { testDb } from "./helpers/test-db.js";

let runnerMode: typeof RunnerModeModule;
let dedup: typeof DedupModule;
let seeds: typeof SeedOnceSettingsModule;

beforeEach(async () => {
  delete process.env.RUNNER_MODE;
  delete process.env.FLY_PROCESS_LEVEL_SECRETS;
  delete process.env.KG_MATERIALIZE_DIRECT;
  ({ runnerMode, dedup, seeds } = (
    await testDb({
      modules: {
        runnerMode: () => import("../runner-mode.js"),
        dedup: () => import("../dedup.js"),
        seeds: () => import("../seed-once-settings.js"),
      },
    })
  ).modules);
});

afterEach(() => {
  delete process.env.RUNNER_MODE;
  delete process.env.FLY_PROCESS_LEVEL_SECRETS;
  delete process.env.KG_MATERIALIZE_DIRECT;
});

describe("runner-mode", () => {
  describe("getRunnerMode – defaults", () => {
    it("returns default as default when no env var and no DB entry", () => {
      const { mode, source } = runnerMode.getRunnerMode();
      expect(mode).toBe("default");
      expect(source).toBe("default");
    });
  });

  describe("getRunnerMode – env var wins", () => {
    it("returns env mode when RUNNER_MODE is set to default", () => {
      process.env.RUNNER_MODE = "default";
      const { mode, source } = runnerMode.getRunnerMode();
      expect(mode).toBe("default");
      expect(source).toBe("env");
    });

    it("returns env mode when RUNNER_MODE is set to gha", () => {
      process.env.RUNNER_MODE = "gha";
      const { mode, source } = runnerMode.getRunnerMode();
      expect(mode).toBe("gha");
      expect(source).toBe("env");
    });

    it("returns env mode when RUNNER_MODE is set to fly", () => {
      process.env.RUNNER_MODE = "fly";
      const { mode, source } = runnerMode.getRunnerMode();
      expect(mode).toBe("fly");
      expect(source).toBe("env");
    });

    it("returns env mode when RUNNER_MODE is set to local", () => {
      process.env.RUNNER_MODE = "local";
      const { mode, source } = runnerMode.getRunnerMode();
      expect(mode).toBe("local");
      expect(source).toBe("env");
    });

    it("reads RUNNER_MODE=shadow as gha from the env, without reading a different row", () => {
      runnerMode.setRunnerMode("fly");
      process.env.RUNNER_MODE = "shadow";
      const prepareSpy = vi.spyOn(dedup.getDb(), "prepare");
      expect(runnerMode.getRunnerMode()).toEqual({ mode: "gha", source: "env" });
      expect(prepareSpy).not.toHaveBeenCalled();
      prepareSpy.mockRestore();
      expect(runnerMode.resolveRunnerMode("shadow", "fly")).toEqual({ mode: "gha", source: "env" });
    });

    it("keeps the fallback for other invalid values", () => {
      process.env.RUNNER_MODE = "Shadow";
      expect(runnerMode.getRunnerMode()).toEqual({ mode: "default", source: "default" });
    });

    it("env var overrides a DB setting", () => {
      runnerMode.setRunnerMode("fly");
      process.env.RUNNER_MODE = "gha";
      const { mode, source } = runnerMode.getRunnerMode();
      expect(mode).toBe("gha");
      expect(source).toBe("env");
    });

    it("falls through to DB when env var is invalid", () => {
      process.env.RUNNER_MODE = "turbo";
      runnerMode.setRunnerMode("fly");
      const { mode, source } = runnerMode.getRunnerMode();
      expect(mode).toBe("fly");
      expect(source).toBe("db");
    });
  });

  describe("setRunnerMode and DB persistence", () => {
    it("stores and retrieves default mode", () => {
      runnerMode.setRunnerMode("default");
      const { mode, source } = runnerMode.getRunnerMode();
      expect(mode).toBe("default");
      expect(source).toBe("db");
    });

    it("stores and retrieves gha mode", () => {
      runnerMode.setRunnerMode("gha");
      const { mode, source } = runnerMode.getRunnerMode();
      expect(mode).toBe("gha");
      expect(source).toBe("db");
    });

    it("stores and retrieves fly mode", () => {
      runnerMode.setRunnerMode("fly");
      const { mode, source } = runnerMode.getRunnerMode();
      expect(mode).toBe("fly");
      expect(source).toBe("db");
    });

    it("stores and retrieves local mode", () => {
      runnerMode.setRunnerMode("local");
      const { mode, source } = runnerMode.getRunnerMode();
      expect(mode).toBe("local");
      expect(source).toBe("db");
    });

    it("reads a stored shadow row as gha and leaves the row as it is", () => {
      dedup.getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(runnerMode.RUNNER_MODE_SETTING_KEY, "shadow");
      expect(runnerMode.getRunnerMode()).toEqual({ mode: "gha", source: "db" });
      expect(dedup.getDb().prepare("SELECT value FROM settings WHERE key = ?").get(runnerMode.RUNNER_MODE_SETTING_KEY)).toEqual({ value: "shadow" });
    });

    it("overwrites a previous DB setting", () => {
      runnerMode.setRunnerMode("fly");
      runnerMode.setRunnerMode("gha");
      const { mode } = runnerMode.getRunnerMode();
      expect(mode).toBe("gha");
    });
  });

  describe("fly secrets minimum version", () => {
    it("defaults to null when unset", () => {
      expect(runnerMode.getFlySecretsMinVersion()).toBeNull();
    });

    it("stores and retrieves the last minimum secret version", () => {
      runnerMode.setFlySecretsMinVersion(44);
      expect(runnerMode.getFlySecretsMinVersion()).toBe(44);
    });

    it("returns null when the DB is unavailable", () => {
      dedup.closeDb();
      vi.spyOn(dedup, "getDb").mockImplementation(() => {
        throw new Error("db unavailable");
      });

      expect(runnerMode.getFlySecretsMinVersion()).toBeNull();
    });
  });

  describe("parseFlyProcessLevelSecretsEnv", () => {
    it("accepts truthy values", () => {
      for (const val of ["true", "1", "yes", "TRUE", "YES", "True", "YES"]) {
        expect(runnerMode.parseFlyProcessLevelSecretsEnv(val)).toBe(true);
      }
    });

    it("returns false for explicit falsy values", () => {
      for (const val of ["false", "0", "no", "FALSE", "No", "NO"]) {
        expect(runnerMode.parseFlyProcessLevelSecretsEnv(val)).toBe(false);
      }
    });

    it("returns undefined for absent or empty values", () => {
      for (const val of [undefined, "", " "]) {
        expect(runnerMode.parseFlyProcessLevelSecretsEnv(val)).toBeUndefined();
      }
    });

    it("returns undefined for unrecognised values", () => {
      expect(runnerMode.parseFlyProcessLevelSecretsEnv("anything-else")).toBeUndefined();
    });
  });

  describe("getFlyProcessLevelSecrets / setFlyProcessLevelSecrets", () => {
    it("returns enabled default when neither env var nor DB entry is present", () => {
      const { enabled, source } = runnerMode.getFlyProcessLevelSecrets();
      expect(enabled).toBe(true);
      expect(source).toBe("default");
    });

    it("stores true and retrieves from DB", () => {
      runnerMode.setFlyProcessLevelSecrets(true);
      const { enabled, source } = runnerMode.getFlyProcessLevelSecrets();
      expect(enabled).toBe(true);
      expect(source).toBe("db");
    });

    it("stores false and retrieves from DB", () => {
      runnerMode.setFlyProcessLevelSecrets(false);
      const { enabled, source } = runnerMode.getFlyProcessLevelSecrets();
      expect(enabled).toBe(false);
      expect(source).toBe("db");
    });

    it("overwrites a previous DB setting", () => {
      runnerMode.setFlyProcessLevelSecrets(true);
      runnerMode.setFlyProcessLevelSecrets(false);
      const { enabled } = runnerMode.getFlyProcessLevelSecrets();
      expect(enabled).toBe(false);
    });

    it("env var wins over DB when set to truthy value", () => {
      runnerMode.setFlyProcessLevelSecrets(false);
      process.env.FLY_PROCESS_LEVEL_SECRETS = "1";
      const { enabled, source } = runnerMode.getFlyProcessLevelSecrets();
      expect(enabled).toBe(true);
      expect(source).toBe("env");
    });

    it.each(["true", "1", "yes", "TRUE", "YES"])(
      "env var value %s is truthy → source: env, enabled: true",
      (val) => {
        process.env.FLY_PROCESS_LEVEL_SECRETS = val;
        const { enabled, source } = runnerMode.getFlyProcessLevelSecrets();
        expect(enabled).toBe(true);
        expect(source).toBe("env");
      },
    );

    it.each(["false", "0", "no"])(
      "env var value %j is an explicit off → source: env, enabled: false",
      (val) => {
        process.env.FLY_PROCESS_LEVEL_SECRETS = val;
        const { enabled, source } = runnerMode.getFlyProcessLevelSecrets();
        expect(enabled).toBe(false);
        expect(source).toBe("env");
      },
    );

    it.each(["", " "])(
      "env var value %j is blank, falls through to DB/default",
      (val) => {
        process.env.FLY_PROCESS_LEVEL_SECRETS = val;
        const { source } = runnerMode.getFlyProcessLevelSecrets();
        expect(source).not.toBe("env");
      },
    );

    it("returns enabled default when DB is unavailable", () => {
      dedup.closeDb();
      vi.spyOn(dedup, "getDb").mockImplementation(() => {
        throw new Error("db unavailable");
      });

      const { enabled, source } = runnerMode.getFlyProcessLevelSecrets();
      expect(enabled).toBe(true);
      expect(source).toBe("default");
    });
  });

  describe("parseKgMaterializeDirectEnv", () => {
    it("returns true only for the exact value 'true'", () => {
      expect(runnerMode.parseKgMaterializeDirectEnv("true")).toBe(true);
    });

    it("returns false for any other non-blank value", () => {
      for (const val of ["false", "1", "yes", "TRUE", "anything-else"]) {
        expect(runnerMode.parseKgMaterializeDirectEnv(val)).toBe(false);
      }
    });

    it("returns undefined for absent or blank values", () => {
      for (const val of [undefined, "", " "]) {
        expect(runnerMode.parseKgMaterializeDirectEnv(val)).toBeUndefined();
      }
    });
  });

  describe("getKgMaterializeDirect / setKgMaterializeDirect", () => {
    it("returns disabled default when neither env var nor DB entry is present", () => {
      const { enabled, source } = runnerMode.getKgMaterializeDirect();
      expect(enabled).toBe(false);
      expect(source).toBe("default");
    });

    it("stores true and retrieves from DB", () => {
      runnerMode.setKgMaterializeDirect(true);
      const { enabled, source } = runnerMode.getKgMaterializeDirect();
      expect(enabled).toBe(true);
      expect(source).toBe("db");
    });

    it("stores false and retrieves from DB", () => {
      runnerMode.setKgMaterializeDirect(false);
      const { enabled, source } = runnerMode.getKgMaterializeDirect();
      expect(enabled).toBe(false);
      expect(source).toBe("db");
    });

    it("overwrites a previous DB setting", () => {
      runnerMode.setKgMaterializeDirect(true);
      runnerMode.setKgMaterializeDirect(false);
      const { enabled } = runnerMode.getKgMaterializeDirect();
      expect(enabled).toBe(false);
    });

    it("ignores the env var at read time", () => {
      process.env.KG_MATERIALIZE_DIRECT = "true";
      expect(runnerMode.getKgMaterializeDirect()).toEqual({ enabled: false, source: "default" });
    });

    describe("seeding KG_MATERIALIZE_DIRECT (AII-1109)", () => {
      const rowCount = () =>
        (dedup.getDb().prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'kg_materialize_direct'").get() as { n: number }).n;

      it("env true, no row → seeds the row", () => {
        seeds.seedSettingsFromEnv({ KG_MATERIALIZE_DIRECT: "true" });
        expect(runnerMode.getKgMaterializeDirect()).toEqual({ enabled: true, source: "db" });
      });

      it("env false, no row → seeds a false row", () => {
        seeds.seedSettingsFromEnv({ KG_MATERIALIZE_DIRECT: "false" });
        expect(rowCount()).toBe(1);
        expect(runnerMode.getKgMaterializeDirect()).toEqual({ enabled: false, source: "db" });
      });

      it("env true, row false → row stays false", () => {
        runnerMode.setKgMaterializeDirect(false);
        seeds.seedSettingsFromEnv({ KG_MATERIALIZE_DIRECT: "true" });
        expect(runnerMode.getKgMaterializeDirect()).toEqual({ enabled: false, source: "db" });
      });

      it.each([undefined, "", "  "])("env %j writes no row", (val) => {
        seeds.seedSettingsFromEnv({ KG_MATERIALIZE_DIRECT: val });
        expect(rowCount()).toBe(0);
        expect(runnerMode.getKgMaterializeDirect()).toEqual({ enabled: false, source: "default" });
      });
    });

    describe("kg execution mode (AII-1218)", () => {
      const rowCount = () =>
        (dedup.getDb().prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'kg_execution_mode'").get() as { n: number }).n;

      it("defaults to today's behaviour by Fly configuration", () => {
        expect(runnerMode.getKgExecutionMode(true)).toEqual({ mode: "fly-machines", source: "default" });
        expect(runnerMode.getKgExecutionMode(false)).toEqual({ mode: "github-actions", source: "default" });
      });

      it("parses only the two values", () => {
        expect(runnerMode.parseKgExecutionModeEnv("github-actions")).toBe("github-actions");
        expect(runnerMode.parseKgExecutionModeEnv("fly-machines")).toBe("fly-machines");
        for (const v of [undefined, "", "  ", "local-docker", "both", "fly"]) {
          expect(runnerMode.parseKgExecutionModeEnv(v)).toBeUndefined();
        }
      });

      it("a saved value wins over the default", () => {
        runnerMode.setKgExecutionMode("github-actions");
        expect(runnerMode.getKgExecutionMode(true)).toEqual({ mode: "github-actions", source: "db" });
      });

      it("seeds once and is inert after a save", () => {
        seeds.seedSettingsFromEnv({ KG_EXECUTION_MODE: "fly-machines" });
        expect(runnerMode.getKgExecutionMode(false)).toEqual({ mode: "fly-machines", source: "db" });
        runnerMode.setKgExecutionMode("github-actions");
        seeds.seedSettingsFromEnv({ KG_EXECUTION_MODE: "fly-machines" });
        expect(runnerMode.getKgExecutionMode(false).mode).toBe("github-actions");
      });

      it.each([undefined, "", "  ", "bogus"])("env %j writes no row", (val) => {
        seeds.seedSettingsFromEnv({ KG_EXECUTION_MODE: val });
        expect(rowCount()).toBe(0);
      });
    });

    it("returns disabled default when DB is unavailable", () => {
      dedup.closeDb();
      vi.spyOn(dedup, "getDb").mockImplementation(() => {
        throw new Error("db unavailable");
      });

      const { enabled, source } = runnerMode.getKgMaterializeDirect();
      expect(enabled).toBe(false);
      expect(source).toBe("default");
    });
  });

  describe("VALID_RUNNER_MODES", () => {
    it("contains exactly default, gha, fly, local", () => {
      expect(runnerMode.VALID_RUNNER_MODES).toEqual(["default", "gha", "fly", "local"]);
    });
  });

  describe("isRunnerMode", () => {
    it("accepts default", () => {
      expect(runnerMode.isRunnerMode("default")).toBe(true);
    });

    it("accepts gha, fly, local", () => {
      expect(runnerMode.isRunnerMode("gha")).toBe(true);
      expect(runnerMode.isRunnerMode("fly")).toBe(true);
      expect(runnerMode.isRunnerMode("local")).toBe(true);
    });

    it("rejects the removed shadow value", () => {
      expect(runnerMode.isRunnerMode("shadow")).toBe(false);
    });

    it("rejects unknown values", () => {
      expect(runnerMode.isRunnerMode("turbo")).toBe(false);
      expect(runnerMode.isRunnerMode(undefined)).toBe(false);
      expect(runnerMode.isRunnerMode(null)).toBe(false);
    });
  });

  describe("resolveRunnerCallbackBaseUrl", () => {
    it("returns the explicit env value regardless of mode", () => {
      expect(
        runnerMode.resolveRunnerCallbackBaseUrl({
          RUNNER_CALLBACK_BASE_URL: "https://orch.example.com",
          RUNNER_MODE: "local",
          PORT: "9999",
        }),
      ).toEqual({ url: "https://orch.example.com", source: "env" });
    });

    it("defaults to host.docker.internal on the configured port when RUNNER_MODE=local", () => {
      expect(
        runnerMode.resolveRunnerCallbackBaseUrl({ RUNNER_MODE: "local", PORT: "3000" }),
      ).toEqual({ url: "http://host.docker.internal:3000", source: "local-default" });
    });

    it("defaults the port to 8080 when PORT is unset", () => {
      expect(
        runnerMode.resolveRunnerCallbackBaseUrl({ RUNNER_MODE: "local" }),
      ).toEqual({ url: "http://host.docker.internal:8080", source: "local-default" });
    });

    it("stays unset for non-local modes", () => {
      for (const RUNNER_MODE of [undefined, "default", "gha", "fly"]) {
        expect(
          runnerMode.resolveRunnerCallbackBaseUrl({ RUNNER_MODE, PORT: "3000" }),
        ).toEqual({ url: null, source: "unset" });
      }
    });
  });

  describe("checkForcedPathEligibility (AII-306)", () => {
    const ghaMapping = { executionMode: "github-actions" as const, provider: "anthropic" };
    const bedrockMapping = { executionMode: "github-actions" as const, provider: "bedrock" };

    it("forced fly + bedrock mapping → ineligible, reason names bedrock", () => {
      const r = runnerMode.checkForcedPathEligibility("fly", bedrockMapping, true);
      expect(r.eligible).toBe(false);
      expect(r.reason).toMatch(/bedrock/i);
    });

    it("forced fly + no sessions app → ineligible, reason names FLY_SESSIONS_APP", () => {
      const r = runnerMode.checkForcedPathEligibility("fly", ghaMapping, false);
      expect(r.eligible).toBe(false);
      expect(r.reason).toMatch(/FLY_SESSIONS_APP/);
    });

    it("ephemeral full-access opt-in is ineligible on fly, local and fly-machines mappings, eligible on gha", () => {
      const optIn = { ...ghaMapping, extraEnv: { AI_IMPLEMENT_EPHEMERAL_FULL_ACCESS: "ephemeral-runner-asserted-v1" } };
      for (const mode of ["fly", "local"] as const) {
        const r = runnerMode.checkForcedPathEligibility(mode, optIn, true);
        expect(r.eligible).toBe(false);
        expect(r.reason).toMatch(/GitHub Actions/);
      }
      expect(runnerMode.checkForcedPathEligibility("default", { ...optIn, executionMode: "fly-machines" }, true).eligible).toBe(false);
      expect(runnerMode.checkForcedPathEligibility("default", optIn, true).eligible).toBe(true);
      expect(runnerMode.checkForcedPathEligibility("gha", optIn, true).eligible).toBe(true);
    });

    it.each(["github-actions", "fly-machines"] as const)("ephemeral full-access opt-in is eligible under gha mode for a %s mapping", (executionMode) => {
      const optIn = { ...ghaMapping, executionMode, extraEnv: { AI_IMPLEMENT_EPHEMERAL_FULL_ACCESS: "ephemeral-runner-asserted-v1" } };
      expect(runnerMode.checkForcedPathEligibility("gha", optIn, true)).toEqual({ eligible: true, reason: null });
    });

    it("forced fly + fly-capable mapping → eligible", () => {
      const r = runnerMode.checkForcedPathEligibility("fly", ghaMapping, true);
      expect(r).toEqual({ eligible: true, reason: null });
    });

    it("non-forcing modes are always eligible (default/gha), even for bedrock without sessions app", () => {
      for (const mode of ["default", "gha"] as const) {
        expect(runnerMode.checkForcedPathEligibility(mode, bedrockMapping, false).eligible).toBe(true);
      }
    });

    it("names the setup check that explains each ineligible mapping", () => {
      const optIn = { ...ghaMapping, extraEnv: { AI_IMPLEMENT_EPHEMERAL_FULL_ACCESS: "ephemeral-runner-asserted-v1" } };
      expect(runnerMode.checkForcedPathEligibility("fly", bedrockMapping, true).check).toBe("runner.project-backend");
      expect(runnerMode.checkForcedPathEligibility("fly", optIn, true).check).toBe("runner.project-backend");
      expect(runnerMode.checkForcedPathEligibility("fly", ghaMapping, false).check).toBe("runner.fly-sessions");
    });

    it("bedrock ineligibility wins over missing sessions app in the reason", () => {
      const r = runnerMode.checkForcedPathEligibility("fly", bedrockMapping, false);
      expect(r.eligible).toBe(false);
      expect(r.reason).toMatch(/bedrock/i);
    });
  });

});
