import { EventEmitter } from "node:events";
import type { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { encodeRunConfig, encodeTrustedRunConfig } from "../run-config.js";
import { runLocalFullLoop } from "../local/full-loop.js";
import { formatLocalFullLoopEntrypointError, runLocalFullLoopFromEnv } from "../run-local-full-loop.js";
import { EXPECTED, fakeClient, makeGrant, makeSnapshot } from "./helpers/fixtures/configured-run.js";
import { testDir } from "./helpers/test-dir.js";

/** `encodeRunConfig`/`encodeTrustedRunConfig` drop an unknown model-settings key, so raw-write it after encoding. */
function withUnknownModelSetting(encoded: string, modelSettings: unknown): string {
  const cfg = JSON.parse(Buffer.from(encoded, "base64").toString("utf-8")) as Record<string, unknown>;
  cfg.modelSettings = modelSettings;
  return Buffer.from(JSON.stringify(cfg), "utf-8").toString("base64");
}

const unknownSettingWarnings = (warn: { mock: { calls: unknown[][] } }): string[] =>
  warn.mock.calls.map(([line]) => String(line))
    .filter((line) => line.includes("[run-config] Ignoring unsupported model settings keys"));

/** A spawn that fails immediately, so the real configured planning phase ends without model work. */
function failingSpawn(): typeof spawn {
  return ((_cmd: string, _args: readonly string[]) => {
    const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const stream = () => Object.assign(new EventEmitter(), { destroy: () => {}, end: () => {} });
    proc.stdout = stream();
    proc.stderr = stream();
    proc.stdin = Object.assign(stream(), { write: () => undefined, end: () => undefined });
    proc.pid = 0;
    proc.kill = () => true;
    setImmediate(() => proc.emit("close", 1, null));
    return proc;
  }) as unknown as typeof spawn;
}

describe("runLocalFullLoopFromEnv", () => {
  it("runs planning and implementation from the dev-run task envelope", async () => {
    const runFullLoop = vi.fn().mockResolvedValue({
      exitCode: 0,
      classification: "success",
      planningExitCode: 0,
      implementationExitCode: 0,
      reviewApproved: true,
      iterations: 1,
    });
    const output: string[] = [];
    const runConfig = encodeRunConfig({
      v: 1,
      issue: {
        id: "issue-1",
        identifier: "LOCAL-1",
        title: "Add health check",
        description: "Implement the endpoint.",
      },
      runnerPhase: "implementation",
      maxTurns: 25,
      maxIterations: 2,
    });

    const exitCode = await runLocalFullLoopFromEnv(
      {
        AI_IMPLEMENT_RUN_CONFIG: runConfig,
        WORKSPACE_DIR: "/workspace",
        CLAUDE_MODEL: "claude-test-model",
      },
      {
        runFullLoop,
        writeStdout: (text) => output.push(text),
      },
    );

    expect(runFullLoop).toHaveBeenCalledWith(expect.objectContaining({
      workspaceDir: "/workspace",
      issueId: "issue-1",
      issueIdentifier: "LOCAL-1",
      issueTitle: "Add health check",
      issueDescription: "Implement the endpoint.",
      maxTurns: 25,
      maxIterations: 2,
      model: "claude-test-model",
    }));
    expect(exitCode).toBe(0);
    expect(output.join("\n")).toContain("planning -> implementation -> review");
    expect(output.join("\n")).toContain("classification=success");
  });

  it("loads local session bootstrap for configured full-loop envelopes", async () => {
    const snapshot = makeSnapshot();
    const configured = { agentConfig: snapshot, localCredentialPort: { load: vi.fn() } };
    const onConfiguredFinish = vi.fn(async () => undefined);
    const loadLocalSessionBootstrap = vi.fn(async () => ({ configured, onConfiguredFinish }));
    const runFullLoop = vi.fn().mockResolvedValue({
      exitCode: 0,
      classification: "success",
      planningExitCode: 0,
      implementationExitCode: 0,
      reviewApproved: true,
      iterations: 1,
    });
    const runConfig = encodeRunConfig({
      v: 1,
      issue: {
        id: "issue-1",
        identifier: "LOCAL-1",
        title: "Add health check",
        description: "Implement the endpoint.",
      },
      runnerPhase: "implementation",
      agentConfig: snapshot,
    });

    await runLocalFullLoopFromEnv(
      {
        AI_IMPLEMENT_RUN_CONFIG: runConfig,
        WORKSPACE_DIR: "/workspace",
        AI_IMPLEMENT_LOCAL_AUTH_BOOTSTRAP_FILE: "/tmp/bootstrap.json",
      },
      {
        runFullLoop,
        loadLocalSessionBootstrap,
        writeStdout: vi.fn(),
      },
    );

    expect(loadLocalSessionBootstrap).toHaveBeenCalledWith({ env: expect.any(Object), snapshot, workspaceDir: "/workspace" });
    expect(runFullLoop).toHaveBeenCalledWith(expect.objectContaining({
      agentConfig: snapshot,
      configured,
      onConfiguredFinish,
    }));
  });

  it("passes hosted central grant envelopes through without demanding a local bootstrap file", async () => {
    const snapshot = makeSnapshot();
    const runFullLoop = vi.fn().mockResolvedValue({
      exitCode: 0,
      classification: "success",
      planningExitCode: 0,
      implementationExitCode: 0,
      reviewApproved: true,
      iterations: 1,
    });
    const loadLocalSessionBootstrap = vi.fn();
    const env = {
      AI_IMPLEMENT_RUN_CONFIG: encodeTrustedRunConfig({
        v: 1,
        issue: {
          id: "issue-1",
          identifier: "LOCAL-1",
          title: "Add health check",
          description: "Implement the endpoint.",
        },
        runnerPhase: "implementation",
        agentConfig: snapshot,
        credentials: { version: 1, modelAuthGrant: makeGrant(snapshot) },
      }),
      WORKSPACE_DIR: "/workspace",
    };

    await runLocalFullLoopFromEnv(env, {
      runFullLoop,
      loadLocalSessionBootstrap,
      writeStdout: vi.fn(),
    });

    expect(loadLocalSessionBootstrap).not.toHaveBeenCalled();
    expect(runFullLoop).toHaveBeenCalledWith(expect.objectContaining({
      agentConfig: snapshot,
      configured: undefined,
      configuredEnv: env,
    }));
  });

  it("logs the unknown model settings key warning once with a hosted grant", async () => {
    const snapshot = makeSnapshot();
    const workspaceDir = testDir("local-full-loop-hosted");
    const env = {
      AI_IMPLEMENT_RUN_CONFIG: withUnknownModelSetting(
        encodeTrustedRunConfig({
          v: 1,
          issue: { id: "issue-1", identifier: "LOCAL-1", title: "T", description: "D" },
          runnerPhase: "implementation",
          agentConfig: snapshot,
          credentials: { version: 1, modelAuthGrant: makeGrant(snapshot, { expiresAt: Date.now() + 60_000 }) },
        }),
        { "gpt-impl": { futureTuning: "SENTINEL-WARN" } },
      ),
      WORKSPACE_DIR: workspaceDir,
      AI_IMPLEMENT_MODEL_AUTH_DISPATCH_ID: EXPECTED.dispatchId,
      AI_IMPLEMENT_MODEL_AUTH_PROJECT_KEY: EXPECTED.projectKey,
      AI_IMPLEMENT_MODEL_AUTH_BACKEND: EXPECTED.backend,
      AI_IMPLEMENT_MODEL_AUTH_URL: "https://orchestrator.invalid/model-auth",
    };
    // The real full loop and preparation run; only the model transport and child spawn are doubled.
    const runFullLoop = vi.fn((opts: Parameters<typeof runLocalFullLoop>[0]) =>
      runLocalFullLoop({ ...opts, configured: { modelAuthClient: fakeClient() }, spawnImpl: failingSpawn() }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runLocalFullLoopFromEnv(env, { runFullLoop, writeStdout: vi.fn() });
      const lines = unknownSettingWarnings(warn);
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain("SENTINEL-WARN");
    } finally {
      warn.mockRestore();
    }
  });

  it("logs the unknown model settings key warning once with a local bootstrap", async () => {
    const snapshot = makeSnapshot();
    const workspaceDir = testDir("local-full-loop-bootstrap");
    const configured = { agentConfig: snapshot, modelAuthClient: fakeClient() };
    const loadLocalSessionBootstrap = vi.fn(async () => ({ configured, onConfiguredFinish: vi.fn(async () => undefined) }));
    // The real full loop and preparation run; only the child spawn is doubled.
    const runFullLoop = vi.fn((opts: Parameters<typeof runLocalFullLoop>[0]) =>
      runLocalFullLoop({ ...opts, spawnImpl: failingSpawn() }));
    const env = {
      AI_IMPLEMENT_RUN_CONFIG: withUnknownModelSetting(
        encodeRunConfig({
          v: 1,
          issue: { id: "issue-1", identifier: "LOCAL-1", title: "T", description: "D" },
          runnerPhase: "implementation",
          agentConfig: snapshot,
        }),
        { "gpt-impl": { futureTuning: "SENTINEL-WARN" } },
      ),
      WORKSPACE_DIR: workspaceDir,
      AI_IMPLEMENT_LOCAL_AUTH_BOOTSTRAP_FILE: "/tmp/bootstrap.json",
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runLocalFullLoopFromEnv(env, { runFullLoop, loadLocalSessionBootstrap, writeStdout: vi.fn() });
      const lines = unknownSettingWarnings(warn);
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain("SENTINEL-WARN");
      expect(runFullLoop.mock.calls[0][0].configuredRunConfig).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects hosted grants without snapshots before running the full loop", async () => {
    const snapshot = makeSnapshot();
    const runFullLoop = vi.fn();
    const env = {
      AI_IMPLEMENT_RUN_CONFIG: encodeTrustedRunConfig({
        v: 1,
        issue: {
          id: "issue-1",
          identifier: "LOCAL-1",
          title: "Add health check",
          description: "Implement the endpoint.",
        },
        runnerPhase: "implementation",
        credentials: { version: 1, modelAuthGrant: makeGrant(snapshot) },
      }),
      WORKSPACE_DIR: "/workspace",
    };

    await expect(runLocalFullLoopFromEnv(env, {
      runFullLoop,
      loadLocalSessionBootstrap: vi.fn(),
      writeStdout: vi.fn(),
    })).rejects.toThrow("configured local full loop rejected before execution");
    expect(runFullLoop).not.toHaveBeenCalled();
  });

  it("rejects malformed local bootstrap configured intent before running the full loop", async () => {
    const runFullLoop = vi.fn();
    const env = {
      AI_IMPLEMENT_RUN_CONFIG: Buffer.from(JSON.stringify({
        v: 1,
        issue: {
          id: "issue-1",
          identifier: "LOCAL-1",
          title: "Add health check",
          description: "Implement the endpoint.",
        },
        runnerPhase: "implementation",
        agentConfig: { version: 1, snapshotId: "incomplete" },
      }), "utf8").toString("base64"),
      WORKSPACE_DIR: "/workspace",
      AI_IMPLEMENT_LOCAL_AUTH_BOOTSTRAP_FILE: "/tmp/bootstrap.json",
    };

    await expect(runLocalFullLoopFromEnv(env, {
      runFullLoop,
      loadLocalSessionBootstrap: vi.fn(),
      writeStdout: vi.fn(),
    })).rejects.toThrow();
    expect(runFullLoop).not.toHaveBeenCalled();
  });

  it("rejects a local bootstrap pointer with a legacy envelope before running the full loop", async () => {
    const runFullLoop = vi.fn();
    const env = {
      AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
        v: 1,
        issue: {
          id: "issue-1",
          identifier: "LOCAL-1",
          title: "Add health check",
          description: "Implement the endpoint.",
        },
        runnerPhase: "implementation",
      }),
      WORKSPACE_DIR: "/workspace",
      AI_IMPLEMENT_LOCAL_AUTH_BOOTSTRAP_FILE: "/private/bootstrap-secret.json",
    };

    await expect(runLocalFullLoopFromEnv(env, {
      runFullLoop,
      loadLocalSessionBootstrap: vi.fn(),
      writeStdout: vi.fn(),
    })).rejects.toThrow("configured local full loop rejected before execution");
    expect(runFullLoop).not.toHaveBeenCalled();
  });

  it("uses static configured error text for configured entrypoint failures", () => {
    const snapshot = makeSnapshot();
    const configuredEnv = {
      AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
        v: 1,
        issue: { id: "issue-1", identifier: "LOCAL-1", title: "T", description: "D" },
        agentConfig: snapshot,
      }),
    };
    expect(formatLocalFullLoopEntrypointError(configuredEnv, new Error("secret-ish detail"))).toBe(
      "configured local full loop rejected before execution",
    );
    expect(formatLocalFullLoopEntrypointError({ AI_IMPLEMENT_LOCAL_AUTH_BOOTSTRAP_FILE: "/private/x" }, new Error("secret-ish detail"))).toBe(
      "configured local full loop rejected before execution",
    );
    expect(formatLocalFullLoopEntrypointError({}, new Error("Missing required env var: X"))).toBe("Missing required env var: X");
  });
});
