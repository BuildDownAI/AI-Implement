import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { cloneStep } from "../pipeline/steps/clone.js";
import { NoopStepReporter } from "../pipeline/reporter.js";
import { encodeRunConfig } from "../run-config.js";
import { makeContext, makeReviewFixRunConfig } from "./helpers/builders.js";
import { fakeFetch } from "./helpers/fake-fetch.js";

// The clone step's git calls run through runGit. runner-token.ts still makes its
// own short `remote set-url` with spawnSync, so that module stays mocked too.
vi.mock("node:child_process", () => ({
  spawnSync: vi.fn(),
}));

vi.mock("../pipeline/git-run.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pipeline/git-run.js")>();
  return { ...actual, runGit: vi.fn(actual.runGit) };
});

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  default: {
    existsSync: vi.fn(),
    mkdirSync: vi.fn(),
  },
}));

vi.mock("../pipeline/scratch-exclude.js", () => ({
  prepareScratchExclusion: vi.fn(),
  SCRATCH_PATHS: ["ai-output/"],
}));

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { prepareScratchExclusion } from "../pipeline/scratch-exclude.js";
import { runGit } from "../pipeline/git-run.js";

/** Every git invocation the step made, in `["git", args, options]` form. */
let spawnCalls: Array<[string, string[], Record<string, unknown>]> = [];

function mockSpawn(calls: Array<{ status: number; stdout?: string; stderr?: string }>) {
  let call = 0;
  spawnCalls = [];
  // runner-token.ts still uses spawnSync for its short `remote set-url`; keep it succeeding.
  vi.mocked(spawnSync).mockImplementation(() => ({
    status: 0,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    pid: 0,
    output: [],
    signal: null,
    error: undefined,
  }));
  vi.mocked(runGit).mockImplementation(async (args, options) => {
    spawnCalls.push(["git", args, options as unknown as Record<string, unknown>]);
    const c = calls[call++] ?? { status: 0, stdout: "", stderr: "" };
    return {
      status: c.status,
      stdout: Buffer.from(c.stdout ?? ""),
      stderr: Buffer.from(c.stderr ?? ""),
    };
  });
}

const BASE_INPUTS = {
  repoOwner: "acme",
  repoRepo: "app",
  branch: "main",
  githubToken: "secret-token",
  workspaceDir: "/tmp/workspace",
};

const PR_INPUTS = {
  ...BASE_INPUTS,
  branch: "ai-implement/eng-1-test",
  prNumber: "42",
  baseBranch: "main",
};

describe("cloneStep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("performs a fresh clone and returns cloneMethod=fresh when .git does not exist", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    // clone, git config user.name, git config user.email, rev-parse
    mockSpawn([
      { status: 0 },
      { status: 0 },
      { status: 0 },
      { status: 0, stdout: "abc123\n" },
    ]);

    const outputs = await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

    expect(outputs.cloneMethod).toBe("fresh");
    expect(outputs.clonedRef).toBe("abc123");
    expect(outputs.repoOwner).toBe("acme");
    expect(outputs.repoRepo).toBe("app");
    expect(outputs.branch).toBe("main");
  });

  it("performs incremental fetch when .git already exists", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    // fetch, reset, git config user.name, git config user.email, rev-parse
    mockSpawn([
      { status: 0 },
      { status: 0 },
      { status: 0 },
      { status: 0 },
      { status: 0, stdout: "def456\n" },
    ]);

    const outputs = await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

    expect(outputs.cloneMethod).toBe("incremental");
    expect(outputs.clonedRef).toBe("def456");
  });

  it("throws and redacts token when clone fails", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    mockSpawn([
      { status: 128, stderr: "fatal: secret-token not authorized" },
    ]);

    let thrownMessage = "";
    try {
      await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());
    } catch (err) {
      thrownMessage = err instanceof Error ? err.message : String(err);
    }

    expect(thrownMessage).toMatch(/git clone failed/);
    expect(thrownMessage).toContain("***");
    expect(thrownMessage).not.toContain("secret-token");
  });

  it("attaches an auth/GIT_AUTH failure record when clone fails with an authentication error", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    mockSpawn([
      { status: 128, stderr: "fatal: Authentication failed for 'https://github.com/acme/app.git/'" },
    ]);

    let failure: unknown;
    try {
      await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());
    } catch (err) {
      failure = (err as { failure?: unknown }).failure;
    }
    expect(failure).toMatchObject({ category: "auth", code: "GIT_AUTH" });
  });

  it("attaches a transient/GIT_REMOTE_TRANSIENT failure record when an incremental fetch times out reading from the remote", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    mockSpawn([
      {
        status: 128,
        stderr: "error: RPC failed; curl 56\nfatal: could not read from remote repository, timeout while accessing",
      },
    ]);

    let failure: unknown;
    try {
      await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());
    } catch (err) {
      failure = (err as { failure?: unknown }).failure;
    }
    expect(failure).toMatchObject({ category: "transient", code: "GIT_REMOTE_TRANSIENT" });
  });

  it("throws when rev-parse fails", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    // clone, config user.name, config user.email, rev-parse (fails)
    mockSpawn([
      { status: 0 },
      { status: 0 },
      { status: 0 },
      { status: 128, stderr: "fatal: not a git repo" },
    ]);

    await expect(
      cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter()),
    ).rejects.toThrow(/git rev-parse HEAD failed/);
  });

  it("seeds scratch exclusion for the workspace on a fresh clone", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    mockSpawn([{ status: 0 }, { status: 0 }, { status: 0 }, { status: 0, stdout: "sha1\n" }]);

    await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

    expect(prepareScratchExclusion).toHaveBeenCalledWith("/tmp/workspace");
  });

  it("seeds scratch exclusion for the workspace on an incremental fetch", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    mockSpawn([{ status: 0 }, { status: 0 }, { status: 0 }, { status: 0 }, { status: 0, stdout: "sha2\n" }]);

    await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

    expect(prepareScratchExclusion).toHaveBeenCalledWith("/tmp/workspace");
  });

  it("passes through repoOwner, repoRepo, branch, githubToken in outputs", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    mockSpawn([{ status: 0 }, { status: 0 }, { status: 0 }, { status: 0, stdout: "sha1\n" }]);

    const outputs = await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

    expect(outputs.githubToken).toBe("secret-token");
    expect(outputs.workspaceDir).toBe("/tmp/workspace");
  });

  it("refreshes credentials after clone so gap-fill runs inherit a current token", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.stubEnv("GITHUB_TOKEN", "secret-token");
    vi.stubEnv("GH_TOKEN", "secret-token");
    fakeFetch({ "POST /api/token": [{ json: { token: "fresh-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() } }] }).install();
    mockSpawn([
      { status: 0 },
      { status: 0 },
      { status: 0 },
      { status: 0, stdout: "sha1\n" },
      { status: 0 },
    ]);

    try {
      const outputs = await cloneStep.run(makeContext(), {
        ...PR_INPUTS,
        orchestratorUrl: "https://orchestrator.example",
        machineNonce: "machine-nonce",
        baseBranch: undefined,
      }, new NoopStepReporter());

      expect(outputs.githubToken).toBe("fresh-token");
      expect(process.env.GH_TOKEN).toBe("fresh-token");
      expect(spawnSync).toHaveBeenLastCalledWith(
        "git",
        ["remote", "set-url", "origin", "https://x-access-token:fresh-token@github.com/acme/app.git"],
        expect.objectContaining({ cwd: "/tmp/workspace" }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the boot token when credential vending rejects the refresh", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    fakeFetch({ "POST /api/token": [{ status: 403, json: { error: "Invalid or expired nonce" } }] }).install();
    mockSpawn([
      { status: 0 },
      { status: 0 },
      { status: 0 },
      { status: 0, stdout: "sha1\n" },
      { status: 0 },
    ]);

    const outputs = await cloneStep.run(makeContext(), {
      ...PR_INPUTS,
      orchestratorUrl: "https://orchestrator.example",
      machineNonce: "machine-nonce",
      baseBranch: undefined,
    }, new NoopStepReporter());

    expect(outputs.githubToken).toBe("secret-token");
    expect(spawnSync).toHaveBeenLastCalledWith(
      "git",
      ["remote", "set-url", "origin", "https://x-access-token:secret-token@github.com/acme/app.git"],
      expect.objectContaining({ cwd: "/tmp/workspace" }),
    );
  });

  describe("pilot publication authority", () => {
    // A pilot attempt on PR_INPUTS' PR, launched as a GitHub Actions run; returns the callback URL its envelope carries.
    function stubPilot(): string {
      const config = makeReviewFixRunConfig({ repository: "acme/app", prNumber: 42 });
      vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", encodeRunConfig(config));
      vi.stubEnv("RUN_TOKEN", "result-token");
      vi.stubEnv("GITHUB_RUN_ID", "555");
      vi.stubEnv("GITHUB_RUN_ATTEMPT", "1");
      return config.runnerCallbackUrl!;
    }

    it("checks publication authority with the callback URL on a pilot run", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      const callbackUrl = stubPilot();
      const orchestrator = fakeFetch({ "POST /api/runner/publication-authority": { json: { authorized: true } } }).install();
      mockSpawn([{ status: 0 }, { status: 0 }, { status: 0 }, { status: 0, stdout: "sha1\n" }, { status: 0 }]);
      try {
        await cloneStep.run(makeContext(), {
          ...PR_INPUTS, callbackUrl, baseBranch: undefined,
        }, new NoopStepReporter());
        expect(orchestrator.calls).toHaveLength(1);
        expect(orchestrator.calls[0]!.url.href).toBe(`${callbackUrl}/api/runner/publication-authority`);
        expect(Object.fromEntries(orchestrator.calls[0]!.headers)).toEqual({
          authorization: "Bearer result-token", "x-run-repository": "acme/app",
          "x-github-run-id": "555", "x-github-run-attempt": "1",
        });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("fails without the callback URL on a pilot run", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      stubPilot();
      mockSpawn([{ status: 0 }, { status: 0 }, { status: 0 }, { status: 0, stdout: "sha1\n" }, { status: 0 }]);
      try {
        await expect(cloneStep.run(makeContext(), { ...PR_INPUTS, baseBranch: undefined }, new NoopStepReporter()))
          .rejects.toThrow("Pilot publication authority unavailable");
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe("PR-targeted (gap-fill) runs: base branch fetch", () => {
    it("fetches base branch after clone and verifies merge-base on a fresh clone", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      // clone, fetch-base, merge-base (ok), config user.name, config user.email, rev-parse
      mockSpawn([
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "deadbeef\n" },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "abc123\n" },
      ]);

      const outputs = await cloneStep.run(makeContext(), PR_INPUTS, new NoopStepReporter());

      expect(outputs.cloneMethod).toBe("fresh");
      expect(outputs.clonedRef).toBe("abc123");
      const calls = spawnCalls;
      expect(calls[1][1]).toEqual(["fetch", "--depth", "1", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
      expect(calls[2][1]).toEqual(["merge-base", "origin/main", "HEAD"]);
    });

    it("fetches base branch after incremental fetch and verifies merge-base", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      // fetch-branch, reset, fetch-base, merge-base (ok), config user.name, config user.email, rev-parse
      mockSpawn([
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "deadbeef\n" },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "def456\n" },
      ]);

      const outputs = await cloneStep.run(makeContext(), PR_INPUTS, new NoopStepReporter());

      expect(outputs.cloneMethod).toBe("incremental");
      const calls = spawnCalls;
      expect(calls[2][1]).toEqual(["fetch", "--depth", "1", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
      expect(calls[3][1]).toEqual(["merge-base", "origin/main", "HEAD"]);
    });

    it("runs git fetch --unshallow when merge-base finds no common ancestor", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      // clone, fetch-base, merge-base (fail), unshallow, config user.name, config user.email, rev-parse
      mockSpawn([
        { status: 0 },
        { status: 0 },
        { status: 1, stderr: "fatal: Not a valid commit name" },
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "abc123\n" },
      ]);

      const outputs = await cloneStep.run(makeContext(), PR_INPUTS, new NoopStepReporter());

      expect(outputs.clonedRef).toBe("abc123");
      const calls = spawnCalls;
      expect(calls[3][1]).toEqual(["fetch", "--unshallow", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
    });

    it("logs and continues when base-branch fetch fails (fail soft)", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      // clone, fetch-base (fail), config user.name, config user.email, rev-parse
      // merge-base and unshallow are NOT called
      mockSpawn([
        { status: 0 },
        { status: 128, stderr: "fatal: secret-token could not read Username" },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "abc123\n" },
      ]);

      const outputs = await cloneStep.run(makeContext(), PR_INPUTS, new NoopStepReporter());

      expect(outputs.clonedRef).toBe("abc123");
      const calls = spawnCalls;
      // 5 calls: clone, fetch-base, config×2, rev-parse (no merge-base or unshallow)
      expect(calls.length).toBe(5);
    });

    it("logs and continues when unshallow also fails (fail soft)", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      // clone, fetch-base, merge-base (fail), unshallow (fail), config user.name, config user.email, rev-parse
      mockSpawn([
        { status: 0 },
        { status: 0 },
        { status: 1 },
        { status: 1, stderr: "fatal: server does not support shallow requests" },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "abc123\n" },
      ]);

      const outputs = await cloneStep.run(makeContext(), PR_INPUTS, new NoopStepReporter());

      expect(outputs.clonedRef).toBe("abc123");
    });

    it("does not fetch base branch when prNumber is absent", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      // clone, config user.name, config user.email, rev-parse
      mockSpawn([
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "abc123\n" },
      ]);

      await cloneStep.run(makeContext(), { ...BASE_INPUTS, baseBranch: "main" }, new NoopStepReporter());

      const calls = spawnCalls;
      expect(calls.length).toBe(4);
      expect(calls[3][1]).toEqual(["rev-parse", "HEAD"]);
    });

    it("does not fetch base branch when baseBranch is absent", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      // clone, config user.name, config user.email, rev-parse
      mockSpawn([
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "abc123\n" },
      ]);

      await cloneStep.run(makeContext(), { ...BASE_INPUTS, prNumber: "42" }, new NoopStepReporter());

      const calls = spawnCalls;
      expect(calls.length).toBe(4);
    });

    it("redacts token in base-branch fetch error message", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      // clone, fetch-base (fail), config user.name, config user.email, rev-parse
      mockSpawn([
        { status: 0 },
        { status: 128, stderr: "fatal: secret-token auth failed" },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "abc123\n" },
      ]);

      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      await cloneStep.run(makeContext(), PR_INPUTS, new NoopStepReporter());
      const errorMsg = consoleSpy.mock.calls[0]?.[0] as string;
      expect(errorMsg).toContain("[clone] base-branch fetch failed");
      expect(errorMsg).not.toContain("secret-token");
      consoleSpy.mockRestore();
    });
  });

  describe("workspace-local git identity", () => {
    it("sets user.name and user.email without --global after a fresh clone", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      mockSpawn([{ status: 0 }, { status: 0 }, { status: 0 }, { status: 0, stdout: "sha1\n" }]);

      await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

      const calls = spawnCalls;
      expect(calls[1][1]).toEqual(["config", "user.name", "ai-implement[bot]"]);
      expect(calls[1][2]).toEqual(expect.objectContaining({ cwd: "/tmp/workspace" }));
      expect(calls[2][1]).toEqual(["config", "user.email", "ai-implement[bot]@users.noreply.github.com"]);
      expect(calls[2][2]).toEqual(expect.objectContaining({ cwd: "/tmp/workspace" }));
      // Neither config call should include --global
      expect((calls[1][1] as string[]).join(" ")).not.toContain("--global");
      expect((calls[2][1] as string[]).join(" ")).not.toContain("--global");
    });

    it("sets workspace-local git identity in gap-fill (PR-targeted) runs", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      // clone, fetch-base, merge-base, config user.name, config user.email, rev-parse
      mockSpawn([
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "deadbeef\n" },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "abc123\n" },
      ]);

      await cloneStep.run(makeContext(), PR_INPUTS, new NoopStepReporter());

      const calls = spawnCalls;
      // After clone(0), fetch-base(1), merge-base(2), identity calls are at indices 3 and 4
      expect(calls[3][1]).toEqual(["config", "user.name", "ai-implement[bot]"]);
      expect(calls[4][1]).toEqual(["config", "user.email", "ai-implement[bot]@users.noreply.github.com"]);
    });
  });

  describe("secondary clone (targetDir set)", () => {
    const SECONDARY_INPUTS = {
      repoOwner: "acme",
      repoRepo: "code-repo",
      branch: "",
      githubToken: "",
      workspaceDir: "/tmp/workspace",
      targetDir: "code-repo",
    };

    it("performs fresh clone into targetDir when .git does not exist there", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      // git clone, git rev-parse HEAD
      mockSpawn([{ status: 0 }, { status: 0, stdout: "abc123\n" }]);

      const outputs = await cloneStep.run(makeContext(), SECONDARY_INPUTS, new NoopStepReporter());

      expect(outputs.cloneMethod).toBe("fresh");
      expect(outputs.clonedRef).toBe("abc123");
      expect(outputs.workspaceDir).toBe("/tmp/workspace/code-repo");
      expect(outputs.repoOwner).toBe("acme");
      expect(outputs.repoRepo).toBe("code-repo");
    });

    it("performs incremental fetch+reset when .git already exists in targetDir", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      // git fetch, git reset --hard, git rev-parse HEAD
      mockSpawn([{ status: 0 }, { status: 0 }, { status: 0, stdout: "def456\n" }]);

      const outputs = await cloneStep.run(makeContext(), SECONDARY_INPUTS, new NoopStepReporter());

      expect(outputs.cloneMethod).toBe("incremental");
      expect(outputs.clonedRef).toBe("def456");
      expect(outputs.workspaceDir).toBe("/tmp/workspace/code-repo");
    });

    it("incremental fetch with a branch set uses an explicit refspec, never a bare positional", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      // git fetch, git reset --hard, git rev-parse HEAD
      mockSpawn([{ status: 0 }, { status: 0 }, { status: 0, stdout: "def456\n" }]);

      await cloneStep.run(makeContext(), { ...SECONDARY_INPUTS, branch: "testing" }, new NoopStepReporter());

      const calls = spawnCalls;
      expect(calls[0][1]).toEqual(["fetch", "--depth", "1", "origin", "refs/heads/testing"]);
      expect(calls[1][1]).toEqual(["reset", "--hard", "FETCH_HEAD"]);
    });

    it("incremental fetch with a hostile flag-like branch value fetches via explicit refspec, never as a bare positional", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      mockSpawn([{ status: 0 }, { status: 0 }, { status: 0, stdout: "def456\n" }]);

      await cloneStep.run(
        makeContext(),
        { ...SECONDARY_INPUTS, branch: "--upload-pack=x" },
        new NoopStepReporter(),
      );

      const calls = spawnCalls;
      expect(calls[0][1]).toEqual(["fetch", "--depth", "1", "origin", "refs/heads/--upload-pack=x"]);
      expect(calls[0][1]).not.toContain("--upload-pack=x");
    });

    it("throws when secondary git clone fails", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      mockSpawn([{ status: 128, stderr: "repository not found" }]);

      await expect(
        cloneStep.run(makeContext(), SECONDARY_INPUTS, new NoopStepReporter()),
      ).rejects.toThrow(/git clone failed/);
    });

    it("throws when secondary git fetch fails", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      mockSpawn([{ status: 128, stderr: "authentication required" }]);

      await expect(
        cloneStep.run(makeContext(), SECONDARY_INPUTS, new NoopStepReporter()),
      ).rejects.toThrow(/git fetch failed/);
    });

    it("does not call prepareScratchExclusion for a secondary clone", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      mockSpawn([{ status: 0 }, { status: 0, stdout: "sha1\n" }]);

      await cloneStep.run(makeContext(), SECONDARY_INPUTS, new NoopStepReporter());

      expect(prepareScratchExclusion).not.toHaveBeenCalled();
    });

    it("skips clone and returns cloneMethod=mounted when in mounted workspace mode", async () => {
      vi.stubEnv("AI_IMPLEMENT_WORKSPACE_MODE", "mounted");
      try {
        const outputs = await cloneStep.run(makeContext(), SECONDARY_INPUTS, new NoopStepReporter());

        expect(outputs.cloneMethod).toBe("mounted");
        expect(outputs.clonedRef).toBe("unknown");
        expect(outputs.workspaceDir).toBe("/tmp/workspace/code-repo");
        expect(runGit).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("omits --depth from git clone args when depth is 'full'", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      mockSpawn([{ status: 0 }, { status: 0, stdout: "abc123\n" }]);

      await cloneStep.run(makeContext(), { ...SECONDARY_INPUTS, depth: "full" }, new NoopStepReporter());

      const calls = spawnCalls;
      const cloneArgs = calls[0][1] as string[];
      expect(cloneArgs[0]).toBe("clone");
      expect(cloneArgs).not.toContain("--depth");
    });

    it("passes --depth 1 from git clone args when depth is explicitly 1", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      mockSpawn([{ status: 0 }, { status: 0, stdout: "abc123\n" }]);

      await cloneStep.run(makeContext(), { ...SECONDARY_INPUTS, depth: 1 }, new NoopStepReporter());

      const calls = spawnCalls;
      const cloneArgs = calls[0][1] as string[];
      expect(cloneArgs[0]).toBe("clone");
      const depthIdx = cloneArgs.indexOf("--depth");
      expect(depthIdx).toBeGreaterThan(-1);
      expect(cloneArgs[depthIdx + 1]).toBe("1");
    });

    it("omits --depth from git fetch and checks shallowness when depth is 'full' (not shallow)", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      // is-shallow-repository → "false", fetch (no depth), reset, rev-parse
      mockSpawn([
        { status: 0, stdout: "false\n" },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "def456\n" },
      ]);

      const outputs = await cloneStep.run(makeContext(), { ...SECONDARY_INPUTS, depth: "full" }, new NoopStepReporter());

      const calls = spawnCalls;
      expect(calls[0][1]).toEqual(["rev-parse", "--is-shallow-repository"]);
      const fetchArgs = calls[1][1] as string[];
      expect(fetchArgs[0]).toBe("fetch");
      expect(fetchArgs).not.toContain("--depth");
      expect(outputs.cloneMethod).toBe("incremental");
    });

    it("calls git fetch --unshallow before full fetch when depth is 'full' and repo is shallow", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      // is-shallow-repository → "true", unshallow, fetch, reset, rev-parse
      mockSpawn([
        { status: 0, stdout: "true\n" },
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "def456\n" },
      ]);

      const outputs = await cloneStep.run(makeContext(), { ...SECONDARY_INPUTS, depth: "full" }, new NoopStepReporter());

      const calls = spawnCalls;
      expect(calls[0][1]).toEqual(["rev-parse", "--is-shallow-repository"]);
      expect(calls[1][1]).toEqual(["fetch", "--unshallow", "origin"]);
      const fetchArgs = calls[2][1] as string[];
      expect(fetchArgs[0]).toBe("fetch");
      expect(fetchArgs).not.toContain("--depth");
      expect(outputs.cloneMethod).toBe("incremental");
    });

    it("throws when git fetch --unshallow fails", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      mockSpawn([
        { status: 0, stdout: "true\n" },
        { status: 1, stderr: "fatal: server does not support --unshallow" },
      ]);

      await expect(
        cloneStep.run(makeContext(), { ...SECONDARY_INPUTS, depth: "full" }, new NoopStepReporter()),
      ).rejects.toThrow(/git fetch --unshallow failed/);
    });
  });

  describe("primary clone depth", () => {
    it("omits --depth when depth is 'full' on a fresh primary clone", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      // clone, config user.name, config user.email, rev-parse
      mockSpawn([{ status: 0 }, { status: 0 }, { status: 0 }, { status: 0, stdout: "abc123\n" }]);

      await cloneStep.run(makeContext(), { ...BASE_INPUTS, depth: "full" as const }, new NoopStepReporter());

      const calls = spawnCalls;
      const cloneArgs = calls[0][1] as string[];
      expect(cloneArgs[0]).toBe("clone");
      expect(cloneArgs).not.toContain("--depth");
    });

    it("uses --depth 1 when depth is not set on a fresh primary clone (regression guard)", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      mockSpawn([{ status: 0 }, { status: 0 }, { status: 0 }, { status: 0, stdout: "abc123\n" }]);

      await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

      const calls = spawnCalls;
      const cloneArgs = calls[0][1] as string[];
      expect(cloneArgs[0]).toBe("clone");
      const depthIdx = cloneArgs.indexOf("--depth");
      expect(depthIdx).toBeGreaterThan(-1);
      expect(cloneArgs[depthIdx + 1]).toBe("1");
    });

    it("runs unshallow + full fetch when depth is 'full' on an incremental primary clone (shallow)", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      // rev-parse --is-shallow-repository, fetch --unshallow, fetch origin branch, reset, config×2, rev-parse
      mockSpawn([
        { status: 0, stdout: "true\n" },
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "def456\n" },
      ]);

      const outputs = await cloneStep.run(makeContext(), { ...BASE_INPUTS, depth: "full" as const }, new NoopStepReporter());

      const calls = spawnCalls;
      expect(calls[0][1]).toEqual(["rev-parse", "--is-shallow-repository"]);
      expect(calls[1][1]).toEqual(["fetch", "--unshallow", "origin"]);
      expect(calls[2][1]).toEqual(["fetch", "origin", "main"]);
      expect(calls[3][1]).toEqual(["reset", "--hard", "origin/main"]);
      expect(outputs.cloneMethod).toBe("incremental");
    });

    it("skips unshallow and does full fetch when depth is 'full' on an incremental primary clone (already full)", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      // rev-parse --is-shallow-repository, fetch origin branch, reset, config×2, rev-parse
      mockSpawn([
        { status: 0, stdout: "false\n" },
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "def456\n" },
      ]);

      const outputs = await cloneStep.run(makeContext(), { ...BASE_INPUTS, depth: "full" as const }, new NoopStepReporter());

      const calls = spawnCalls;
      expect(calls[0][1]).toEqual(["rev-parse", "--is-shallow-repository"]);
      expect(calls[1][1]).toEqual(["fetch", "origin", "main"]);
      expect(calls[2][1]).toEqual(["reset", "--hard", "origin/main"]);
      expect(outputs.cloneMethod).toBe("incremental");
    });

    it("uses --depth 1 when depth is not set on an incremental primary clone (regression guard)", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      // fetch --depth 1, reset, config×2, rev-parse
      mockSpawn([
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "def456\n" },
      ]);

      await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

      const calls = spawnCalls;
      expect(calls[0][1]).toEqual(["fetch", "--depth", "1", "origin", "main"]);
    });

    it("throws when unshallow fails on the primary incremental path", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      // rev-parse → shallow, unshallow fails
      mockSpawn([
        { status: 0, stdout: "true\n" },
        { status: 1, stderr: "server does not support --unshallow" },
      ]);

      await expect(
        cloneStep.run(makeContext(), { ...BASE_INPUTS, depth: "full" as const }, new NoopStepReporter()),
      ).rejects.toThrow(/git fetch --unshallow failed/);
    });
  });

  describe("multi-target clones (targets input)", () => {
    const THREE_TARGETS = [
      { repoOwner: "BuildDownAI", repoRepo: "bd-knowledge-graph-base", targetDir: "repos/bd-knowledge-graph-base" },
      { repoOwner: "BuildDownAI", repoRepo: "docs", targetDir: "repos/docs" },
      { repoOwner: "BuildDownAI", repoRepo: "skills", targetDir: "repos/skills" },
    ];

    const TARGETS_INPUTS = {
      repoOwner: "",
      repoRepo: "",
      branch: "",
      githubToken: "",
      workspaceDir: "/tmp/workspace",
      targets: THREE_TARGETS,
    };

    it("returns clonedCount 0 when targets is an empty array", async () => {
      const outputs = await cloneStep.run(makeContext(), {
        ...TARGETS_INPUTS,
        targets: [],
      }, new NoopStepReporter());

      expect(outputs.clonedCount).toBe(0);
      expect(runGit).not.toHaveBeenCalled();
    });

    it("clones all three targets via git clone and returns clonedCount 3", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      // Three fresh clones, one git clone call per target
      mockSpawn([
        { status: 0 },
        { status: 0 },
        { status: 0 },
      ]);

      const outputs = await cloneStep.run(makeContext(), TARGETS_INPUTS, new NoopStepReporter());

      expect(outputs.clonedCount).toBe(3);
      const calls = spawnCalls;
      expect(calls).toHaveLength(3);
      // Each call is a git clone with the bare remote and effectiveDir
      expect(calls[0][1]).toContain("clone");
      expect(calls[0][1]).toContain("https://github.com/BuildDownAI/bd-knowledge-graph-base.git");
      expect(calls[1][1]).toContain("https://github.com/BuildDownAI/docs.git");
      expect(calls[2][1]).toContain("https://github.com/BuildDownAI/skills.git");
    });

    it("logs warning and continues when one target clone fails, returns clonedCount 2", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      let callIndex = 0;
      vi.mocked(runGit).mockImplementation(async () => {
        const status = callIndex++ === 1 ? 128 : 0;
        return { status, stdout: Buffer.from(""), stderr: Buffer.from("not found") };
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const outputs = await cloneStep.run(makeContext(), TARGETS_INPUTS, new NoopStepReporter());

      expect(outputs.clonedCount).toBe(2);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("clone failed for BuildDownAI/docs"),
      );
      warnSpy.mockRestore();
    });

    it("creates parent directory before each clone", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      mockSpawn([{ status: 0 }, { status: 0 }, { status: 0 }]);

      await cloneStep.run(makeContext(), TARGETS_INPUTS, new NoopStepReporter());

      // mkdirSync should be called once per target with the parent dir
      expect(fs.mkdirSync).toHaveBeenCalledTimes(3);
      expect(fs.mkdirSync).toHaveBeenCalledWith("/tmp/workspace/repos", { recursive: true });
    });

    it("skips all clones and warns when AI_IMPLEMENT_WORKSPACE_MODE=mounted", async () => {
      vi.stubEnv("AI_IMPLEMENT_WORKSPACE_MODE", "mounted");
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const outputs = await cloneStep.run(makeContext(), TARGETS_INPUTS, new NoopStepReporter());

        expect(outputs.clonedCount).toBe(0);
        expect(runGit).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith("[clone] mounted mode: skipping secondary clones");
      } finally {
        vi.unstubAllEnvs();
        warnSpy.mockRestore();
      }
    });

    it("uses incremental fetch+reset when .git already exists in targetDir", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      // Incremental: fetch + reset per target (2 calls each × 3 targets = 6)
      mockSpawn([
        { status: 0 }, { status: 0 },
        { status: 0 }, { status: 0 },
        { status: 0 }, { status: 0 },
      ]);

      const outputs = await cloneStep.run(makeContext(), TARGETS_INPUTS, new NoopStepReporter());

      expect(outputs.clonedCount).toBe(3);
      const calls = spawnCalls;
      expect(calls).toHaveLength(6);
      // Each even call is a fetch, each odd call is a reset
      expect(calls[0][1]).toEqual(["fetch", "--depth", "1", "origin"]);
      expect(calls[1][1]).toEqual(["reset", "--hard", "FETCH_HEAD"]);
    });

    it("skips and warns when slug basename resolves to '..'", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const outputs = await cloneStep.run(makeContext(), {
        ...TARGETS_INPUTS,
        targets: [
          { repoOwner: "org", repoRepo: "evil", targetDir: "repos/.." },
          { repoOwner: "BuildDownAI", repoRepo: "bd-knowledge-graph-base", targetDir: "repos/bd-knowledge-graph-base" },
        ],
      }, new NoopStepReporter());

      expect(outputs.clonedCount).toBe(1);
      expect(runGit).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("targetDir basename '..' is unsafe"),
      );
      warnSpy.mockRestore();
    });

    it("continues past a failed incremental fetch and counts only successful repos", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      let callIndex = 0;
      vi.mocked(runGit).mockImplementation(async () => {
        // Fail fetch on the second target (call index 2)
        const status = callIndex++ === 2 ? 128 : 0;
        return { status, stdout: Buffer.from(""), stderr: Buffer.from("auth error") };
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const outputs = await cloneStep.run(makeContext(), TARGETS_INPUTS, new NoopStepReporter());

      expect(outputs.clonedCount).toBe(2);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("clone failed for BuildDownAI/docs"),
      );
      warnSpy.mockRestore();
    });

    describe("branch and depth on targets", () => {
      it("fresh clone with branch and depth: 'full' uses --branch --single-branch and no --depth", async () => {
        vi.mocked(fs.existsSync).mockReturnValue(false);
        mockSpawn([{ status: 0 }]);

        await cloneStep.run(makeContext(), {
          ...TARGETS_INPUTS,
          targets: [{ repoOwner: "BuildDownAI", repoRepo: "skills", targetDir: "repos/skills", branch: "testing" }],
          depth: "full" as const,
        }, new NoopStepReporter());

        const calls = spawnCalls;
        expect(calls[0][1]).toEqual([
          "clone", "--branch", "testing", "--single-branch",
          "https://github.com/BuildDownAI/skills.git",
          "/tmp/workspace/repos/skills",
        ]);
      });

      it("fresh clone with branch and numeric depth uses --depth and --branch --single-branch", async () => {
        vi.mocked(fs.existsSync).mockReturnValue(false);
        mockSpawn([{ status: 0 }]);

        await cloneStep.run(makeContext(), {
          ...TARGETS_INPUTS,
          targets: [{ repoOwner: "BuildDownAI", repoRepo: "skills", targetDir: "repos/skills", branch: "testing" }],
          depth: 2,
        }, new NoopStepReporter());

        const calls = spawnCalls;
        expect(calls[0][1]).toEqual([
          "clone", "--depth", "2", "--branch", "testing", "--single-branch",
          "https://github.com/BuildDownAI/skills.git",
          "/tmp/workspace/repos/skills",
        ]);
      });

      it("fresh clone with no branch and no depth uses --depth 1 and no --branch (regression guard)", async () => {
        vi.mocked(fs.existsSync).mockReturnValue(false);
        mockSpawn([{ status: 0 }]);

        await cloneStep.run(makeContext(), {
          ...TARGETS_INPUTS,
          targets: [{ repoOwner: "BuildDownAI", repoRepo: "skills", targetDir: "repos/skills" }],
        }, new NoopStepReporter());

        const calls = spawnCalls;
        expect(calls[0][1]).toEqual([
          "clone", "--depth", "1",
          "https://github.com/BuildDownAI/skills.git",
          "/tmp/workspace/repos/skills",
        ]);
      });

      it("existing-dir with branch and depth: 'full' (shallow) runs unshallow then fetch origin branch then reset to FETCH_HEAD", async () => {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        // rev-parse --is-shallow-repository, fetch --unshallow, fetch origin testing, reset
        mockSpawn([
          { status: 0, stdout: "true\n" },
          { status: 0 },
          { status: 0 },
          { status: 0 },
        ]);

        const outputs = await cloneStep.run(makeContext(), {
          ...TARGETS_INPUTS,
          targets: [{ repoOwner: "BuildDownAI", repoRepo: "skills", targetDir: "repos/skills", branch: "testing" }],
          depth: "full" as const,
        }, new NoopStepReporter());

        const calls = spawnCalls;
        expect(calls[0][1]).toEqual(["rev-parse", "--is-shallow-repository"]);
        expect(calls[1][1]).toEqual(["fetch", "--unshallow", "origin"]);
        expect(calls[2][1]).toEqual(["fetch", "origin", "refs/heads/testing"]);
        expect(calls[3][1]).toEqual(["reset", "--hard", "FETCH_HEAD"]);
        expect(outputs.clonedCount).toBe(1);
      });

      it("existing-dir with branch and depth: 'full' (already full) runs fetch origin branch then reset to FETCH_HEAD", async () => {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        // rev-parse --is-shallow-repository, fetch origin testing, reset
        mockSpawn([
          { status: 0, stdout: "false\n" },
          { status: 0 },
          { status: 0 },
        ]);

        const outputs = await cloneStep.run(makeContext(), {
          ...TARGETS_INPUTS,
          targets: [{ repoOwner: "BuildDownAI", repoRepo: "skills", targetDir: "repos/skills", branch: "testing" }],
          depth: "full" as const,
        }, new NoopStepReporter());

        const calls = spawnCalls;
        expect(calls[0][1]).toEqual(["rev-parse", "--is-shallow-repository"]);
        expect(calls[1][1]).toEqual(["fetch", "origin", "refs/heads/testing"]);
        expect(calls[2][1]).toEqual(["reset", "--hard", "FETCH_HEAD"]);
        expect(outputs.clonedCount).toBe(1);
      });

      it("existing-dir with branch and no depth uses --depth 1 fetch with branch and resets to FETCH_HEAD", async () => {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        // fetch --depth 1 origin testing, reset
        mockSpawn([{ status: 0 }, { status: 0 }]);

        await cloneStep.run(makeContext(), {
          ...TARGETS_INPUTS,
          targets: [{ repoOwner: "BuildDownAI", repoRepo: "skills", targetDir: "repos/skills", branch: "testing" }],
        }, new NoopStepReporter());

        const calls = spawnCalls;
        expect(calls[0][1]).toEqual(["fetch", "--depth", "1", "origin", "refs/heads/testing"]);
        expect(calls[1][1]).toEqual(["reset", "--hard", "FETCH_HEAD"]);
      });

      it("existing-dir with hostile flag-like branch value fetches via explicit refspec, never as a bare positional", async () => {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        mockSpawn([{ status: 0 }, { status: 0 }]);

        await cloneStep.run(makeContext(), {
          ...TARGETS_INPUTS,
          targets: [{ repoOwner: "BuildDownAI", repoRepo: "skills", targetDir: "repos/skills", branch: "--upload-pack=x" }],
        }, new NoopStepReporter());

        const calls = spawnCalls;
        expect(calls[0][1]).toEqual(["fetch", "--depth", "1", "origin", "refs/heads/--upload-pack=x"]);
        expect(calls[0][1]).not.toContain("--upload-pack=x");
        expect(calls[1][1]).toEqual(["reset", "--hard", "FETCH_HEAD"]);
      });

      it("existing-dir with no branch and no depth uses --depth 1 fetch and resets to FETCH_HEAD (regression guard)", async () => {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        // fetch --depth 1 origin, reset FETCH_HEAD
        mockSpawn([{ status: 0 }, { status: 0 }]);

        await cloneStep.run(makeContext(), {
          ...TARGETS_INPUTS,
          targets: [{ repoOwner: "BuildDownAI", repoRepo: "skills", targetDir: "repos/skills" }],
        }, new NoopStepReporter());

        const calls = spawnCalls;
        expect(calls[0][1]).toEqual(["fetch", "--depth", "1", "origin"]);
        expect(calls[1][1]).toEqual(["reset", "--hard", "FETCH_HEAD"]);
      });

      it("soft-skips entry and continues when unshallow fails in depth: 'full' existing-dir", async () => {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        // is-shallow → true, unshallow fails
        mockSpawn([
          { status: 0, stdout: "true\n" },
          { status: 1, stderr: "server does not support --unshallow" },
        ]);

        const outputs = await cloneStep.run(makeContext(), {
          ...TARGETS_INPUTS,
          targets: [{ repoOwner: "BuildDownAI", repoRepo: "skills", targetDir: "repos/skills", branch: "testing" }],
          depth: "full" as const,
        }, new NoopStepReporter());

        expect(outputs.clonedCount).toBe(0);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("clone failed for BuildDownAI/skills"),
        );
        warnSpy.mockRestore();
      });
    });
  });

  describe("mounted workspace mode (AI_IMPLEMENT_WORKSPACE_MODE=mounted)", () => {
    beforeEach(() => {
      vi.stubEnv("AI_IMPLEMENT_WORKSPACE_MODE", "mounted");
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("skips git fetch/clone and returns cloneMethod=mounted", async () => {
      mockSpawn([{ status: 0, stdout: "mountedsha\n" }]); // only rev-parse is called

      const outputs = await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

      expect(outputs.cloneMethod).toBe("mounted");
      expect(outputs.clonedRef).toBe("mountedsha");
    });

    it("does not call existsSync or attempt a clone/fetch", async () => {
      mockSpawn([{ status: 0, stdout: "sha\n" }]);

      await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

      expect(fs.existsSync).not.toHaveBeenCalled();
      // Only one git call (rev-parse HEAD), not the two/three from a real clone.
      expect(spawnCalls.length).toBe(1);
      expect(spawnCalls[0][1]).toEqual(["rev-parse", "HEAD"]);
    });

    it("still calls prepareScratchExclusion in mounted mode", async () => {
      mockSpawn([{ status: 0, stdout: "sha\n" }]);

      await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

      expect(prepareScratchExclusion).toHaveBeenCalledWith("/tmp/workspace");
    });

    it("passes through all inputs in outputs even when mounted", async () => {
      mockSpawn([{ status: 0, stdout: "sha\n" }]);

      const outputs = await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

      expect(outputs.repoOwner).toBe("acme");
      expect(outputs.repoRepo).toBe("app");
      expect(outputs.branch).toBe("main");
      expect(outputs.githubToken).toBe("secret-token");
      expect(outputs.workspaceDir).toBe("/tmp/workspace");
    });

    it("returns clonedRef=unknown when rev-parse fails in mounted mode", async () => {
      mockSpawn([{ status: 128, stderr: "not a git repo" }]);

      const outputs = await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());

      expect(outputs.cloneMethod).toBe("mounted");
      expect(outputs.clonedRef).toBe("unknown");
    });
  });

  // Every other test in this file asserts runGit *argv* against a mock — it can't see
  // whether git actually does what the argv implies. This describe instead points the
  // mocked runGit at a real spawnSync and fs.existsSync/fs.mkdirSync at their real
  // implementations (via vi.importActual, never vi.unmock/resetModules) and runs cloneStep
  // against a throwaway bare repo served over file://, then asserts on git's real state.
  // A bare local path (no scheme) would make git silently ignore --depth, so the fixture
  // is served over file:// to keep the shallow-clone assertions meaningful.
  describe("real git (throwaway repo, file:// remote)", () => {
    const FIXED_OWNER = "realgit-owner";
    const FIXED_REPO = "realgit-repo";
    const FIXED_TOKEN = "test-token";

    let gitAvailable = true;
    let realSpawnSync: typeof import("node:child_process").spawnSync;
    let realFs: typeof import("node:fs");
    let tmpRoot = "";
    let bareRepoDir = "";
    let mainTipSha = "";
    let fileUrl = "";

    function runRealGit(args: string[], cwd: string): string {
      const result = realSpawnSync("git", args, {
        cwd,
        env: { ...process.env, GIT_CONFIG_SYSTEM: "/dev/null" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (result.status !== 0) {
        throw new Error(`git ${args.join(" ")} failed (exit ${result.status ?? "null"}): ${result.stderr?.toString()}`);
      }
      return (result.stdout ?? Buffer.from("")).toString().trim();
    }

    beforeAll(async () => {
      const cp = await vi.importActual<typeof import("node:child_process")>("node:child_process");
      realSpawnSync = cp.spawnSync;
      realFs = await vi.importActual<typeof import("node:fs")>("node:fs");

      const check = realSpawnSync("git", ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
      if (check.error || check.status !== 0) {
        gitAvailable = false;
        return;
      }

      tmpRoot = realFs.mkdtempSync(path.join(os.tmpdir(), "clone-step-real-git-"));
      const srcDir = path.join(tmpRoot, "src");
      realFs.mkdirSync(srcDir);

      runRealGit(["init", "-q"], srcDir);
      runRealGit(["symbolic-ref", "HEAD", "refs/heads/main"], srcDir);
      runRealGit(["config", "user.name", "Test"], srcDir);
      runRealGit(["config", "user.email", "test@example.com"], srcDir);
      runRealGit(["commit", "--allow-empty", "-q", "-m", "main-1"], srcDir);
      runRealGit(["commit", "--allow-empty", "-q", "-m", "main-2"], srcDir);
      runRealGit(["commit", "--allow-empty", "-q", "-m", "main-3"], srcDir);
      mainTipSha = runRealGit(["rev-parse", "HEAD"], srcDir);
      runRealGit(["checkout", "-q", "-b", "testing"], srcDir);
      runRealGit(["commit", "--allow-empty", "-q", "-m", "testing-1"], srcDir);

      bareRepoDir = path.join(tmpRoot, "bare.git");
      runRealGit(["clone", "-q", "--bare", srcDir, bareRepoDir], tmpRoot);
      runRealGit(["symbolic-ref", "HEAD", "refs/heads/main"], bareRepoDir);

      fileUrl = `file://${bareRepoDir}`;
    });

    afterAll(() => {
      if (tmpRoot) {
        realFs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    beforeEach(() => {
      if (!gitAvailable) return;
      // Redirect the exact URLs cloneStep constructs (both the token-embedded primary-clone
      // form and the bare targetDir/targets form) to the local bare repo, via git's
      // env-based config injection — no real GitHub host is ever contacted.
      const primaryAlias = `https://x-access-token:${FIXED_TOKEN}@github.com/${FIXED_OWNER}/${FIXED_REPO}.git`;
      const secondaryAlias = `https://github.com/${FIXED_OWNER}/${FIXED_REPO}.git`;
      vi.stubEnv("GIT_CONFIG_COUNT", "2");
      vi.stubEnv("GIT_CONFIG_KEY_0", `url.${fileUrl}.insteadOf`);
      vi.stubEnv("GIT_CONFIG_VALUE_0", primaryAlias);
      vi.stubEnv("GIT_CONFIG_KEY_1", `url.${fileUrl}.insteadOf`);
      vi.stubEnv("GIT_CONFIG_VALUE_1", secondaryAlias);
      vi.mocked(runGit).mockImplementation(async (args, options) => {
        const r = realSpawnSync("git", args, {
          cwd: options?.cwd,
          env: options?.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        return {
          status: r.status,
          stdout: r.stdout ?? Buffer.alloc(0),
          stderr: r.stderr ?? Buffer.alloc(0),
        };
      });
      vi.mocked(fs.existsSync).mockImplementation(realFs.existsSync);
      vi.mocked(fs.mkdirSync).mockImplementation(realFs.mkdirSync);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.mocked(runGit).mockReset();
      vi.mocked(fs.existsSync).mockReset();
      vi.mocked(fs.mkdirSync).mockReset();
    });

    it("primary path, fresh clone with depth: full has full history and is not shallow", async () => {
      if (!gitAvailable) return;
      const workspaceDir = path.join(tmpRoot, "primary-fresh-full");

      const outputs = await cloneStep.run(makeContext(), {
        repoOwner: FIXED_OWNER,
        repoRepo: FIXED_REPO,
        branch: "main",
        githubToken: FIXED_TOKEN,
        workspaceDir,
        depth: "full" as const,
      }, new NoopStepReporter());

      expect(outputs.cloneMethod).toBe("fresh");
      expect(runRealGit(["rev-list", "--count", "HEAD"], workspaceDir)).toBe("3");
      expect(runRealGit(["rev-parse", "--is-shallow-repository"], workspaceDir)).toBe("false");
    });

    it("primary path, fresh clone with depth unset is shallow with a single commit (regression guard)", async () => {
      if (!gitAvailable) return;
      const workspaceDir = path.join(tmpRoot, "primary-fresh-shallow");

      const outputs = await cloneStep.run(makeContext(), {
        repoOwner: FIXED_OWNER,
        repoRepo: FIXED_REPO,
        branch: "main",
        githubToken: FIXED_TOKEN,
        workspaceDir,
      }, new NoopStepReporter());

      expect(outputs.cloneMethod).toBe("fresh");
      expect(runRealGit(["rev-list", "--count", "HEAD"], workspaceDir)).toBe("1");
      expect(runRealGit(["rev-parse", "--is-shallow-repository"], workspaceDir)).toBe("true");
    });

    it("primary path, existing shallow directory unshallows to full history when depth: full is requested", async () => {
      if (!gitAvailable) return;
      const workspaceDir = path.join(tmpRoot, "primary-existing-unshallow");
      const inputsBase = {
        repoOwner: FIXED_OWNER,
        repoRepo: FIXED_REPO,
        branch: "main",
        githubToken: FIXED_TOKEN,
        workspaceDir,
      };

      await cloneStep.run(makeContext(), inputsBase, new NoopStepReporter());
      expect(runRealGit(["rev-list", "--count", "HEAD"], workspaceDir)).toBe("1");

      const outputs = await cloneStep.run(
        makeContext(),
        { ...inputsBase, depth: "full" as const },
        new NoopStepReporter(),
      );

      expect(outputs.cloneMethod).toBe("incremental");
      expect(runRealGit(["rev-list", "--count", "HEAD"], workspaceDir)).toBe("3");
      expect(runRealGit(["rev-parse", "--is-shallow-repository"], workspaceDir)).toBe("false");
    });

    it("targetDir path clones with depth: 2", async () => {
      if (!gitAvailable) return;
      const workspaceDir = path.join(tmpRoot, "targetdir-depth2");
      const effectiveDir = path.join(workspaceDir, "repo");

      const outputs = await cloneStep.run(makeContext(), {
        repoOwner: FIXED_OWNER,
        repoRepo: FIXED_REPO,
        branch: "",
        githubToken: "",
        workspaceDir,
        targetDir: "repo",
        depth: 2,
      }, new NoopStepReporter());

      expect(outputs.cloneMethod).toBe("fresh");
      expect(outputs.workspaceDir).toBe(effectiveDir);
      expect(runRealGit(["rev-list", "--count", "HEAD"], effectiveDir)).toBe("2");
    });

    it("targets path clones an explicit branch with depth: full (AII-582)", async () => {
      if (!gitAvailable) return;
      const workspaceDir = path.join(tmpRoot, "targets-branch-full");
      const effectiveDir = path.join(workspaceDir, "repo");

      const outputs = await cloneStep.run(makeContext(), {
        repoOwner: "",
        repoRepo: "",
        branch: "",
        githubToken: "",
        workspaceDir,
        targets: [{ repoOwner: FIXED_OWNER, repoRepo: FIXED_REPO, targetDir: "repo", branch: "testing" }],
        depth: "full" as const,
      }, new NoopStepReporter());

      expect(outputs.clonedCount).toBe(1);
      expect(runRealGit(["rev-list", "--count", "HEAD"], effectiveDir)).toBe("4");
      expect(runRealGit(["rev-parse", "--abbrev-ref", "HEAD"], effectiveDir)).toBe("testing");
    });

    it("targets path without a branch clones the default branch shallowly", async () => {
      if (!gitAvailable) return;
      const workspaceDir = path.join(tmpRoot, "targets-no-branch");
      const effectiveDir = path.join(workspaceDir, "repo");

      const outputs = await cloneStep.run(makeContext(), {
        repoOwner: "",
        repoRepo: "",
        branch: "",
        githubToken: "",
        workspaceDir,
        targets: [{ repoOwner: FIXED_OWNER, repoRepo: FIXED_REPO, targetDir: "repo" }],
      }, new NoopStepReporter());

      expect(outputs.clonedCount).toBe(1);
      expect(runRealGit(["rev-parse", "HEAD"], effectiveDir)).toBe(mainTipSha);
      expect(runRealGit(["rev-parse", "--is-shallow-repository"], effectiveDir)).toBe("true");
    });
  });
});

describe("cloneStep git subprocess environment", () => {
  const SENTINELS: Record<string, string> = {
    ANTHROPIC_API_KEY: "sentinel-anthropic",
    CLAUDE_CODE_OAUTH_TOKEN: "sentinel-oauth",
    RUN_PROGRESS_TOKEN: "sentinel-progress",
    RUN_PUBLICATION_TOKEN: "sentinel-publication",
    RUN_TOKEN: "sentinel-run",
    NPM_TOKEN: "sentinel-npm",
    GH_TOKEN: "sentinel-gh",
    GITHUB_TOKEN: "sentinel-github",
    // AI_IMPLEMENT_RUN_CONFIG is read by the step itself (refreshRunnerGithubCredentials)
    // and must decode; its stripping is covered by the gitProcessEnv helper tests.
    AI_IMPLEMENT_FORWARDED_SECRETS: "SENTINEL_FORWARDED",
    SENTINEL_FORWARDED: "sentinel-forwarded",
  };
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    vi.clearAllMocks();
    for (const [k, v] of Object.entries(SENTINELS)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // Secondary (bare-URL) network ops intentionally restore the progress bearer for the
  // dependency credential helper; every other call must stay fully sanitized.
  function expectAllCallsSanitized(opts: { dependencyOptIn?: boolean } = {}): void {
    const calls = spawnCalls;
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const env = (call[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env;
      expect(env, `git ${String(call[1]?.[0])} must pass an explicit env`).toBeDefined();
      const optIn = opts.dependencyOptIn && ["clone", "fetch"].includes(String(call[1]?.[0]));
      for (const key of Object.keys(SENTINELS)) {
        if (optIn && key === "RUN_PROGRESS_TOKEN") {
          expect(env![key]).toBe("sentinel-progress");
        } else if (key === "AI_IMPLEMENT_FORWARDED_SECRETS" || key === "SENTINEL_FORWARDED") {
          expect(env![key]).toBeUndefined();
        } else if (key !== "GIT_PASSWORD") {
          expect(env![key], key).toBeUndefined();
        }
      }
    }
  }

  it("fresh clone, gap-fill base fetch, config and rev-parse", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    mockSpawn([]);
    await cloneStep.run(makeContext(), PR_INPUTS, new NoopStepReporter());
    expectAllCallsSanitized();
  });

  it("incremental fetch with full depth (shallow check, unshallow, fetch, reset)", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    mockSpawn([{ status: 0, stdout: "true\n" }]);
    await cloneStep.run(makeContext(), { ...BASE_INPUTS, depth: "full" }, new NoopStepReporter());
    expectAllCallsSanitized();
    const fetchCall = spawnCalls.find((c) => c[1]?.[0] === "fetch");
    expect((fetchCall![2] as { env: NodeJS.ProcessEnv }).env.GIT_PASSWORD).toBe("secret-token");
  });

  it("secondary clone into a subdirectory, fresh and incremental", async () => {
    for (const exists of [false, true]) {
      vi.clearAllMocks();
      vi.mocked(fs.existsSync).mockReturnValue(exists);
      mockSpawn([]);
      await cloneStep.run(
        makeContext(),
        { ...BASE_INPUTS, targetDir: "code-repo", depth: "full" },
        new NoopStepReporter(),
      );
      expectAllCallsSanitized({ dependencyOptIn: true });
    }
  });

  it("multi-target secondary clones, fresh and incremental", async () => {
    for (const exists of [false, true]) {
      vi.clearAllMocks();
      vi.mocked(fs.existsSync).mockReturnValue(exists);
      mockSpawn([{ status: 0, stdout: "true\n" }]);
      await cloneStep.run(
        makeContext(),
        {
          ...BASE_INPUTS,
          depth: "full",
          targets: [{ repoOwner: "acme", repoRepo: "lib", targetDir: "lib", branch: "main" }],
        },
        new NoopStepReporter(),
      );
      expectAllCallsSanitized({ dependencyOptIn: true });
    }
  });

  it("mounted mode rev-parse", async () => {
    process.env.AI_IMPLEMENT_WORKSPACE_MODE = "mounted";
    try {
      mockSpawn([{ status: 0, stdout: "abc\n" }]);
      await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());
      expectAllCallsSanitized();
    } finally {
      delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
    }
  });

  describe("dependency credential fencing", () => {
    const DEP_VARS: Record<string, string> = {
      GIT_DEPENDENCY_TOKEN_FILE: "/sentinel/cache.json",
      GIT_DEPENDENCY_CALLBACK_URL: "https://sentinel.invalid",
      RUN_PROGRESS_TOKEN: "sentinel-progress",
      COMPOSER_AUTH: '{"sentinel":"composer"}',
      RUN_TOKEN: "sentinel-run",
      GH_TOKEN: "sentinel-gh",
    };
    const saved: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const [k, v] of Object.entries(DEP_VARS)) {
        saved[k] = process.env[k];
        process.env[k] = v;
      }
    });
    afterEach(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    function envOf(call: unknown[]): NodeJS.ProcessEnv {
      return (call[2] as { env: NodeJS.ProcessEnv }).env;
    }

    function expectDependencyOptIn(env: NodeJS.ProcessEnv) {
      expect(env.GIT_DEPENDENCY_TOKEN_FILE).toBe("/sentinel/cache.json");
      expect(env.GIT_DEPENDENCY_CALLBACK_URL).toBe("https://sentinel.invalid");
      expect(env.RUN_PROGRESS_TOKEN).toBe("sentinel-progress");
      expect(env.COMPOSER_AUTH).toBeUndefined();
      expect(env.RUN_TOKEN).toBeUndefined();
      expect(env.GH_TOKEN).toBeUndefined();
    }

    function expectFenced(env: NodeJS.ProcessEnv) {
      for (const k of Object.keys(DEP_VARS)) expect(env[k], k).toBeUndefined();
    }

    it("targetDir fresh clone opts in; rev-parse does not", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      mockSpawn([{ status: 0 }, { status: 0, stdout: "abc\n" }]);
      await cloneStep.run(
        makeContext(),
        { repoOwner: "acme", repoRepo: "code", branch: "", githubToken: "", workspaceDir: "/tmp/workspace", targetDir: "code" },
        new NoopStepReporter(),
      );
      const calls = spawnCalls;
      expect(calls[0][1]).toContain("clone");
      expectDependencyOptIn(envOf(calls[0]));
      expect(calls[1][1]).toContain("rev-parse");
      expectFenced(envOf(calls[1]));
    });

    it("targetDir full-depth incremental: fetches opt in; local ops do not", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      mockSpawn([
        { status: 0, stdout: "true\n" },
        { status: 0 },
        { status: 0 },
        { status: 0 },
        { status: 0, stdout: "abc\n" },
      ]);
      await cloneStep.run(
        makeContext(),
        { repoOwner: "acme", repoRepo: "code", branch: "main", githubToken: "", workspaceDir: "/tmp/workspace", targetDir: "code", depth: "full" },
        new NoopStepReporter(),
      );
      const calls = spawnCalls;
      expect(calls).toHaveLength(5);
      const byKind = (c: unknown[]) => (c[1] as string[]).slice(0, 2).join(" ");
      for (const c of calls) {
        const kind = byKind(c);
        if (kind.startsWith("fetch")) expectDependencyOptIn(envOf(c));
        else expectFenced(envOf(c));
      }
      expect(calls.map(byKind)).toEqual([
        "rev-parse --is-shallow-repository",
        "fetch --unshallow",
        "fetch origin",
        "reset --hard",
        "rev-parse HEAD",
      ]);
    });

    it("targets: fresh clone and incremental fetch opt in; reset does not", async () => {
      vi.mocked(fs.existsSync).mockReturnValueOnce(false).mockReturnValue(true);
      mockSpawn([{ status: 0 }, { status: 0 }, { status: 0 }]);
      await cloneStep.run(
        makeContext(),
        {
          repoOwner: "", repoRepo: "", branch: "", githubToken: "", workspaceDir: "/tmp/workspace",
          targets: [
            { repoOwner: "acme", repoRepo: "a", targetDir: "repos/a" },
            { repoOwner: "acme", repoRepo: "b", targetDir: "repos/b" },
          ],
        },
        new NoopStepReporter(),
      );
      const calls = spawnCalls;
      expect(calls.map((c) => (c[1] as string[])[0])).toEqual(["clone", "fetch", "reset"]);
      expectDependencyOptIn(envOf(calls[0]));
      expectDependencyOptIn(envOf(calls[1]));
      expectFenced(envOf(calls[2]));
    });

    it("primary workspace clone path never receives dependency credentials", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      mockSpawn([]);
      await cloneStep.run(makeContext(), BASE_INPUTS, new NoopStepReporter());
      const calls = spawnCalls;
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) {
        const env = envOf(c);
        expect(env, `git ${(c[1] as string[])[0]} must pass explicit env`).toBeDefined();
        expectFenced(env);
      }
    });
  });
});

describe("kg-base workspace", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("primary clone returns the baked workspace without git", async () => {
    vi.stubEnv("AI_IMPLEMENT_WORKSPACE_MODE", "kg-base");
    vi.mocked(runGit).mockClear();
    const result = await cloneStep.run(makeContext(), { ...BASE_INPUTS, workspaceDir: "/opt/kg-base" }, new NoopStepReporter());
    expect(result).toMatchObject({ workspaceDir: "/opt/kg-base", repoOwner: "acme", repoRepo: "app", githubToken: "secret-token" });
    expect(runGit).not.toHaveBeenCalled();
  });
});


describe("kg-base data repository clones", () => {
  afterEach(() => vi.unstubAllEnvs());
  it.each([false, true])("still clones secondary repositories (multi=%s)", async multi => {
    vi.stubEnv("AI_IMPLEMENT_WORKSPACE_MODE", "kg-base");
    vi.mocked(runGit).mockClear();
    vi.mocked(fs.existsSync).mockReturnValue(false);
    mockSpawn([{ status: 0 }, { status: 0, stdout: "abc123" }]);
    await cloneStep.run(makeContext(), {
      ...BASE_INPUTS,
      workspaceDir: "/opt/kg-base",
      ...(multi ? { targets: [{ repoOwner: "acme", repoRepo: "sibling", targetDir: "repos/sibling" }] } : { targetDir: "code-repo" }),
    }, new NoopStepReporter());
    expect(spawnCalls.some(([cmd, args]) => cmd === "git" && Array.isArray(args) && args[0] === "clone")).toBe(true);
  });
});
