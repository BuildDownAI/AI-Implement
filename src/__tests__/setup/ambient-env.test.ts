// Both vitest configs collect this file, so the guard below checks the scrub each config loads.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, inject, it, onTestFinished } from "vitest";
import { BASE_ENV_ALLOWLIST, isAllowedEnvName, scrubAmbientEnv, type EnvAllowlist } from "./ambient-env.js";

describe("the environment a test sees", () => {
  it("holds no variable outside the base allowlist", () => {
    const outside = Object.keys(process.env).filter((name) => !isAllowedEnvName(BASE_ENV_ALLOWLIST, name));
    expect(
      outside,
      "Reached a test past the scrub. If a test really needs one, add it to BASE_ENV_ALLOWLIST in " +
        "src/__tests__/setup/ambient-env.ts with its reason; otherwise set it inside that test.",
    ).toEqual([]);
  });

  it("inherits the provided global config in a newly initialized repository", () => {
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(inject("gitConfigGlobal"));
    const repo = mkdtempSync(join(tmpdir(), "git-inheritance-"));
    onTestFinished(() => rmSync(repo, { recursive: true, force: true }));
    const git = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git(["init", "-q"]);
    expect(git(["config", "--local", "--list"])).not.toContain("maintenance.auto");
    expect(git(["config", "--get", "maintenance.auto"])).toBe("false");
  });

  it("shows maintenance.auto false in a bare repository that receives a push", () => {
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(inject("gitConfigGlobal"));
    const parent = mkdtempSync(join(tmpdir(), "git-push-inheritance-"));
    onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
    const working = join(parent, "working");
    const bare = join(parent, "bare.git");
    const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

    git(parent, ["init", "-q", working]);
    git(parent, ["init", "-q", "--bare", bare]);

    expect(git(working, ["config", "--local", "--list"])).not.toContain("maintenance.auto");
    expect(git(bare, ["config", "--local", "--list"])).not.toContain("maintenance.auto");

    git(working, [
      "-c", "user.name=Test User",
      "-c", "user.email=test@example.com",
      "commit", "-q", "--allow-empty", "-m", "initial",
    ]);
    git(working, ["push", "-q", bare, "HEAD:refs/heads/main"]);

    expect(git(bare, ["rev-parse", "refs/heads/main"])).toBe(git(working, ["rev-parse", "HEAD"]));
    expect(git(bare, ["config", "--get", "maintenance.auto"])).toBe("false");
  });

  it("holds every pinned value, whatever the machine set", () => {
    for (const [name, { value }] of Object.entries(BASE_ENV_ALLOWLIST.pinned)) {
      expect(process.env[name], name).toBe(value);
    }
  });

  it("points every temp-root variable, and so os.tmpdir(), at this file's own directory inside the run's", () => {
    const runRoot = inject("runTempRoot");
    expect(isAbsolute(runRoot), runRoot).toBe(true);
    expect(dirname(tmpdir())).toBe(runRoot);
    expect(basename(tmpdir())).toMatch(/^ambient-env\.test\.ts-/);
    for (const name of Object.keys(BASE_ENV_ALLOWLIST.tempRoot)) {
      expect(process.env[name], name).toBe(tmpdir());
    }
  });
});

describe("scrubAmbientEnv", () => {
  const allowlist: EnvAllowlist = {
    names: { KEPT: "kept by name" },
    prefixes: { KEPT_PREFIX_: "kept by prefix" },
    pinned: { PINNED: { value: "fixed", reason: "pinned" } },
    tempRoot: { TMPDIR: "set to the run temp root", TEMP: "set to the run temp root" },
  };
  const GIT_CONFIG = "/run/gitconfig";
  const RUN_TEMP = "/run/temp";

  it("deletes every variable the allowlist does not cover, and keeps the ones it does", () => {
    const env: NodeJS.ProcessEnv = { KEPT: "a", KEPT_PREFIX_ONE: "b", RUN_TOKEN: "secret", FLY_IMAGE_REF: "x" };
    scrubAmbientEnv(allowlist, RUN_TEMP, GIT_CONFIG, env);
    expect(env).toEqual({ KEPT: "a", KEPT_PREFIX_ONE: "b", PINNED: "fixed", TMPDIR: RUN_TEMP, TEMP: RUN_TEMP, GIT_CONFIG_GLOBAL: GIT_CONFIG });
  });

  it("keeps a covered variable whatever the case of its name, as Windows lists PATH as Path", () => {
    const env: NodeJS.ProcessEnv = { Kept: "a", kept_prefix_two: "b", Run_Token: "secret" };
    scrubAmbientEnv(allowlist, RUN_TEMP, GIT_CONFIG, env);
    expect(env).toMatchObject({ Kept: "a", kept_prefix_two: "b" });
    expect(env).not.toHaveProperty("Run_Token");
  });

  it("overwrites the machine's global git config path", () => {
    const env = { GIT_CONFIG_GLOBAL: "/machine/gitconfig" };
    scrubAmbientEnv(allowlist, RUN_TEMP, GIT_CONFIG, env);
    expect(env.GIT_CONFIG_GLOBAL).toBe(GIT_CONFIG);
  });

  it("overwrites a pinned variable the machine set to something else", () => {
    const env: NodeJS.ProcessEnv = { PINNED: "machine value" };
    scrubAmbientEnv(allowlist, RUN_TEMP, GIT_CONFIG, env);
    expect(env.PINNED).toBe("fixed");
  });

  it("overwrites a temp-root variable the machine set, so the machine's temp directory is never used", () => {
    const env: NodeJS.ProcessEnv = { TMPDIR: "/machine/temp", TEMP: "C:\\Users\\dev\\AppData\\Local\\Temp" };
    scrubAmbientEnv(allowlist, RUN_TEMP, GIT_CONFIG, env);
    expect(env).toMatchObject({ TMPDIR: RUN_TEMP, TEMP: RUN_TEMP, GIT_CONFIG_GLOBAL: GIT_CONFIG });
  });
});

describe("allowlist entries", () => {
  it("each entry in BASE_ENV_ALLOWLIST states its reason", () => {
    const reasons = [
      ...Object.values(BASE_ENV_ALLOWLIST.names),
      ...Object.values(BASE_ENV_ALLOWLIST.prefixes),
      ...Object.values(BASE_ENV_ALLOWLIST.pinned).map((pin) => pin.reason),
      ...Object.values(BASE_ENV_ALLOWLIST.tempRoot),
    ];
    for (const reason of reasons) expect(reason.trim()).not.toBe("");
  });
});
