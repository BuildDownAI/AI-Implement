import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { splitLocalRunnerEnv } from "../local-docker.js";
import { MODEL_CREDENTIAL_KEYS, MODEL_SESSION_KEYS, PROTECTED_BOOTSTRAP_KEYS, PROTECTED_BOOTSTRAP_PREFIXES } from "../pipeline/process-env.js";
import { MODEL_AUTH_ENV } from "../model-auth-contract.js";
import { decodeRunConfig } from "../run-config.js";
import { fakeFetch } from "./helpers/fake-fetch.js";

// Prevent real git invocations for branch and origin detection.
vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

// Make existsSync return true for the workspace path. Each default is the spy's own implementation, so a reset
// returns a spy to it.
vi.mock("node:fs", () => ({
  default: { existsSync: vi.fn(() => true) },
  existsSync: vi.fn(() => true),
}));

// Prevent real filesystem writes for the artifacts directory.
vi.mock("node:fs/promises", () => ({
  chmod: vi.fn(async () => undefined),
  mkdtemp: vi.fn(async () => "/tmp/source-copy-root"),
  mkdir: vi.fn(async () => undefined),
  readFile: vi.fn(async () => "{}"),
  rm: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
}));

// Stub the session layer so startDevRun is tested in isolation.
vi.mock("../local/session.js", () => ({
  LOCAL_AUTH_BOOTSTRAP_ENV: "AI_IMPLEMENT_LOCAL_AUTH_BOOTSTRAP_FILE",
  launchLocalSession: vi.fn(),
  getSessionStatus: vi.fn(),
  streamSessionLogs: vi.fn(),
  streamSessionLogsUntilShellReady: vi.fn(),
  awaitSessionResult: vi.fn(),
  startLocalAuthBridge: vi.fn(),
  stopLocalSession: vi.fn(),
}));

vi.mock("../local/agent-config.js", () => ({
  LocalSessionOwnership: vi.fn(),
  createLocalCredentialPort: vi.fn(() => ({ load: vi.fn() })),
  loadLocalAgentConfig: vi.fn(),
}));

import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { launchLocalSession, startLocalAuthBridge } from "../local/session.js";
import { LocalSessionOwnership, loadLocalAgentConfig } from "../local/agent-config.js";
import { startDevRun } from "../dev-harness/index.js";
import { parseTaskFileFromPath } from "../dev-harness/task-file.js";

const TASK_CONTENT = `---\nidentifier: DEV-1\ntitle: Add feature\nmaxTurns: 15\n---\n\nImplement the feature.`;

vi.mock("../dev-harness/task-file.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../dev-harness/task-file.js")>();
  return {
    ...real,
    parseTaskFileFromPath: vi.fn((_path: string, defaultId?: string) =>
      real.parseTaskFile(TASK_CONTENT, defaultId),
    ),
  };
});

const DEFAULT_SESSION_HANDLE = {
  containerId: "abc123def456789",
  containerName: "ai-implement-dev-dev-1-xyz",
  startedAt: new Date(),
};

function makeSpawnSyncMock(stdout = "") {
  vi.mocked(spawnSync).mockReturnValue({
    status: 0,
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(""),
    pid: 1,
    output: [],
    signal: null,
    error: undefined,
  });
}

function configuredResolution() {
  const stage = { agent: "codex" as const, provider: "openai" as const, model: "gpt", accountProfileId: "sub-a", invocationTimeoutMs: 1000 };
  const sources = { agent: "project" as const, provider: "project" as const, model: "project" as const, accountProfileId: "project" as const, invocationTimeoutMs: "project" as const };
  const profile = { id: "sub-a", identity: "local", revision: 1, agent: "codex" as const, provider: "openai" as const, authMode: "codex-subscription" as const };
  return {
    mode: "configured" as const,
    selection: {},
    accountFallbacks: {},
    fallbackModels: {},
    fallbackModelSources: {},
    stages: { planning: stage, implementation: stage, review: stage },
    sources: { planning: sources, implementation: sources, review: sources },
    profiles: { planning: profile, implementation: profile, review: profile },
  };
}

function configuredResolutionForProfile(profileId: string) {
  const stage = { agent: "codex" as const, provider: "openai" as const, model: "gpt", accountProfileId: profileId, invocationTimeoutMs: 1000 };
  const sources = { agent: "project" as const, provider: "project" as const, model: "project" as const, accountProfileId: "project" as const, invocationTimeoutMs: "project" as const };
  const profile = { id: profileId, identity: "local", revision: 1, agent: "codex" as const, provider: "openai" as const, authMode: "codex-subscription" as const };
  return {
    mode: "configured" as const,
    selection: {},
    accountFallbacks: {},
    fallbackModels: {},
    fallbackModelSources: {},
    stages: { planning: stage, implementation: stage, review: stage },
    sources: { planning: sources, implementation: sources, review: sources },
    profiles: { planning: profile, implementation: profile, review: profile },
  };
}

function mockConfiguredSubscription(profileId = "sub-a") {
  vi.mocked(loadLocalAgentConfig).mockResolvedValue({
    resolution: configuredResolutionForProfile(profileId),
    references: new Map([
      [profileId, { profileId, authMode: "codex-subscription", kind: "session", canonicalPath: `/outside/${profileId}.json` }],
    ]),
  });
}

function mockOwnership(acquire: ReturnType<typeof vi.fn> = vi.fn(async () => ({ profileId: "sub-a", used: false }))) {
  vi.mocked(LocalSessionOwnership).mockImplementation(function () {
    return { acquire, releaseUnused: vi.fn() } as never;
  });
  return acquire;
}

function spawnForOrigin(origin: string) {
  vi.mocked(spawnSync).mockImplementation((_cmd: unknown, args: unknown) => {
    const argv = args as string[];
    if (_cmd === "gh") {
      return { status: 0, stdout: Buffer.from("PRIVATE\n"), stderr: Buffer.from(""), pid: 1, output: [], signal: null, error: undefined };
    }
    if (argv[0] === "remote") {
      return { status: 0, stdout: Buffer.from(`${origin}\n`), stderr: Buffer.from(""), pid: 1, output: [], signal: null, error: undefined };
    }
    return { status: 0, stdout: Buffer.from("main\n"), stderr: Buffer.from(""), pid: 1, output: [], signal: null, error: undefined };
  });
}

describe("startDevRun", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    makeSpawnSyncMock("main");
    vi.mocked(launchLocalSession).mockResolvedValue(DEFAULT_SESSION_HANDLE);
    vi.mocked(startLocalAuthBridge).mockResolvedValue({
      bootstrap: {
        version: 1,
        snapshotId: "snap-1",
        projectKey: "owner/repo",
        bridge: { baseUrl: "http://host.docker.internal:1234", bearer: "b".repeat(40) },
        references: [],
        trustedRepositories: ["owner/repo"],
      },
      safeDisposition: null,
      close: vi.fn(),
      releaseAfterTermination: vi.fn(),
      releaseUnused: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("throws when neither ANTHROPIC_API_KEY nor CLAUDE_CODE_OAUTH_TOKEN is set", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    await expect(
      startDevRun({ workspace: "/tmp/repo", task: "task.md" }),
    ).rejects.toThrow(/ANTHROPIC_API_KEY.*CLAUDE_CODE_OAUTH_TOKEN/);
  });

  it("uses ANTHROPIC_API_KEY from env when not in opts", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");

    makeSpawnSyncMock("");
    vi.mocked(launchLocalSession).mockResolvedValue({ ...DEFAULT_SESSION_HANDLE, containerId: "cid1" });

    const handle = await startDevRun({ workspace: "/tmp/repo", task: "task.md" });
    expect(handle.containerId).toBe("cid1");
  });

  it("returns a handle with task, containerId, workspace, and artifactsDir", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");

    makeSpawnSyncMock("");
    vi.mocked(launchLocalSession).mockResolvedValue({ ...DEFAULT_SESSION_HANDLE, containerId: "deadbeef" });

    const handle = await startDevRun({ workspace: "/tmp/repo", task: "task.md" });

    expect(handle.task.identifier).toBe("DEV-1");
    expect(handle.task.title).toBe("Add feature");
    expect(handle.containerId).toBe("deadbeef");
    expect(handle.workspace).toBe("/tmp/repo");
    expect(handle.artifactsDir).toMatch(/\.dev-runs/);
  });

  it("passes AI_IMPLEMENT_WORKSPACE_MODE=mounted to the session via publicEnv", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    makeSpawnSyncMock("");

    await startDevRun({ workspace: "/tmp/repo", task: "task.md" });

    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.publicEnv["AI_IMPLEMENT_WORKSPACE_MODE"]).toBe("mounted");
  });

  it("passes the host uid and gid so the container user can write without chowning the mount", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    makeSpawnSyncMock("");

    await startDevRun({ workspace: "/tmp/repo", task: "task.md" });

    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.publicEnv["AI_IMPLEMENT_HOST_UID"]).toBe(String(process.getuid!()));
    expect(opts.publicEnv["AI_IMPLEMENT_HOST_GID"]).toBe(String(process.getgid!()));
  });

  it("passes the workspace path for bind-mounting at /workspace", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    makeSpawnSyncMock("");

    await startDevRun({ workspace: "/tmp/repo", task: "task.md" });

    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.workspace).toBe("/tmp/repo");
  });

  it("passes copy mode as a read-only standalone source mount instead of mounting /workspace", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    vi.mocked(spawnSync).mockImplementation((_cmd: unknown, args: unknown) => {
      const argv = args as string[];
      const stdout = argv[0] === "status" ? "" : "main";
      return {
        status: 0,
        stdout: Buffer.from(stdout),
        stderr: Buffer.from(""),
        pid: 1,
        output: [],
        signal: null,
        error: undefined,
      };
    });

    await startDevRun({ workspace: "/tmp/repo", task: "task.md", workspaceMode: "copy" });

    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.publicEnv["AI_IMPLEMENT_WORKSPACE_MODE"]).toBe("copy");
    expect(opts.workspace).toBeUndefined();
    expect(opts.extraVolumes).toContain("/tmp/source-copy-root/repo:/source-workspace:ro");
    expect(vi.mocked(spawnSync)).toHaveBeenCalledWith(
      "git",
      ["clone", "--no-local", "--no-hardlinks", "/tmp/repo", "/tmp/source-copy-root/repo"],
      expect.anything(),
    );
  });

  it("embeds RunConfigV1 envelope in publicEnv and it decodes correctly", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    makeSpawnSyncMock("");

    await startDevRun({ workspace: "/tmp/repo", task: "task.md" });

    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    const encoded = opts.publicEnv["AI_IMPLEMENT_RUN_CONFIG"];
    expect(encoded).toBeDefined();
    const cfg = decodeRunConfig(encoded!);
    expect(cfg.issue.identifier).toBe("DEV-1");
    expect(cfg.issue.title).toBe("Add feature");
    expect(cfg.maxTurns).toBe(15);
    expect(cfg.runnerPhase).toBe("implementation");
  });

  it("routes a full run to the full-loop entry while keeping a valid implementation envelope", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    makeSpawnSyncMock("");

    const handle = await startDevRun({ workspace: "/tmp/repo", task: "task.md", phase: "full" });

    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.publicEnv["RUNNER_PHASE"]).toBe("full");
    expect(decodeRunConfig(opts.publicEnv["AI_IMPLEMENT_RUN_CONFIG"]!).runnerPhase).toBe("implementation");
    expect(handle.phase).toBe("full");
  });

  it("rejects local agent configuration outside full-loop runs", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    makeSpawnSyncMock("");

    await expect(
      startDevRun({ workspace: "/tmp/repo", task: "task.md", phase: "planning", agentConfig: "/outside/agent-config.json" }),
    ).rejects.toThrow(/--phase full/);
    expect(launchLocalSession).not.toHaveBeenCalled();
  });

  it("rejects local feedback outside configured full-loop runs", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    makeSpawnSyncMock("");

    await expect(
      startDevRun({
        workspace: "/tmp/repo",
        task: "task.md",
        phase: "planning",
        localFeedback: {
          providerPort: 4100,
          bridgePort: 4200,
          networkName: "ai-implement-feedback-net",
          hostGateway: "172.18.0.1",
        },
      }),
    ).rejects.toThrow(/configured --phase full/);
    expect(startLocalAuthBridge).not.toHaveBeenCalled();
    expect(launchLocalSession).not.toHaveBeenCalled();
  });

  it("rejects invalid local feedback metadata before bridge or Docker launch", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    spawnForOrigin("https://github.com/owner/repo.git");
    mockConfiguredSubscription();
    const acquire = mockOwnership();

    await expect(
      startDevRun({
        workspace: "/tmp/repo",
        task: "task.md",
        phase: "full",
        agentConfig: "/outside/agent-config.json",
        localFeedback: {
          providerPort: 0,
          bridgePort: 4200,
          networkName: "bridge-prod",
          hostGateway: "172.18.0.1;bad",
        },
      }),
    ).rejects.toThrow(/Invalid local feedback/);
    expect(loadLocalAgentConfig).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(startLocalAuthBridge).not.toHaveBeenCalled();
    expect(launchLocalSession).not.toHaveBeenCalled();
  });

  it("rejects local feedback when the external config resolves to legacy mode", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    spawnForOrigin("https://github.com/owner/repo.git");
    vi.mocked(loadLocalAgentConfig).mockResolvedValue({
      resolution: { mode: "legacy" },
      references: new Map(),
    });
    const acquire = mockOwnership();

    await expect(
      startDevRun({
        workspace: "/tmp/repo",
        task: "task.md",
        phase: "full",
        agentConfig: "/outside/agent-config.json",
        localFeedback: {
          providerPort: 4100,
          bridgePort: 4200,
          networkName: "ai-implement-feedback-net",
          hostGateway: "172.18.0.1",
        },
      }),
    ).rejects.toThrow(/localFeedback requires an external agent config that resolves to configured stage agents/);
    expect(acquire).not.toHaveBeenCalled();
    expect(startLocalAuthBridge).not.toHaveBeenCalled();
    expect(launchLocalSession).not.toHaveBeenCalled();
  });

  it("passes local feedback bridge metadata and Docker network wiring for configured full runs", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    spawnForOrigin("https://github.com/owner/repo.git");
    mockConfiguredSubscription();
    mockOwnership();

    await startDevRun({
      workspace: "/tmp/repo",
      task: "task.md",
      phase: "full",
      agentConfig: "/outside/agent-config.json",
      localFeedback: {
        providerPort: 4100,
        bridgePort: 4200,
        networkName: "ai-implement-feedback-net",
        hostGateway: "172.18.0.1",
      },
    });

    expect(startLocalAuthBridge).toHaveBeenCalledWith(expect.objectContaining({
      listenPort: 4200,
      syntheticProvider: {
        version: 1,
        kind: "local-feedback-provider",
        port: 4100,
        profileIds: ["sub-a"],
      },
    }));
    expect(launchLocalSession).toHaveBeenCalledWith(expect.objectContaining({
      networkName: "ai-implement-feedback-net",
      hostGateway: "172.18.0.1",
    }));
  });

  it("releases already-acquired unused local session ownership when a later acquire fails before launch", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    vi.mocked(spawnSync).mockImplementation((_cmd: unknown, args: unknown) => {
      const argv = args as string[];
      if (_cmd === "gh") {
        return { status: 0, stdout: Buffer.from("PRIVATE\n"), stderr: Buffer.from(""), pid: 1, output: [], signal: null, error: undefined };
      }
      if (argv[0] === "remote") {
        return { status: 0, stdout: Buffer.from("git@github.com:owner/repo.git\n"), stderr: Buffer.from(""), pid: 1, output: [], signal: null, error: undefined };
      }
      return { status: 0, stdout: Buffer.from("main\n"), stderr: Buffer.from(""), pid: 1, output: [], signal: null, error: undefined };
    });
    vi.mocked(loadLocalAgentConfig).mockResolvedValue({
      resolution: configuredResolution(),
      references: new Map([
        ["sub-a", { profileId: "sub-a", authMode: "codex-subscription", kind: "session", canonicalPath: "/outside/a.json" }],
        ["sub-b", { profileId: "sub-b", authMode: "codex-subscription", kind: "session", canonicalPath: "/outside/b.json" }],
      ]),
    });
    const firstLease = { profileId: "sub-a", used: false };
    const acquire = vi.fn()
      .mockResolvedValueOnce(firstLease)
      .mockRejectedValueOnce(new Error("second busy"));
    const releaseUnused = vi.fn().mockResolvedValue(undefined);
    vi.mocked(LocalSessionOwnership).mockImplementation(function () {
      return {
      acquire,
      releaseUnused,
      } as never;
    });

    await expect(
      startDevRun({ workspace: "/tmp/repo", task: "task.md", phase: "full", agentConfig: "/outside/agent-config.json" }),
    ).rejects.toThrow("second busy");

    expect(launchLocalSession).not.toHaveBeenCalled();
    expect(releaseUnused).toHaveBeenCalledWith(firstLease, expect.objectContaining({ confirmTermination: expect.any(Function) }));
    await expect(releaseUnused.mock.calls[0]![1].confirmTermination()).resolves.toBe("confirmed");
  });

  it("rejects subscription config when task repo overrides the actual workspace origin", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    vi.mocked(parseTaskFileFromPath).mockReturnValueOnce({
      identifier: "DEV-PRIVATE",
      title: "Private task",
      description: "Run",
      maxTurns: undefined,
      maxIterations: undefined,
      repo: "private-org/private-repo",
      branch: undefined,
      profiles: undefined,
    });
    vi.mocked(spawnSync).mockImplementation((_cmd: unknown, args: unknown) => {
      const argv = args as string[];
      if (_cmd === "gh") {
        return { status: 0, stdout: Buffer.from("PRIVATE\n"), stderr: Buffer.from(""), pid: 1, output: [], signal: null, error: undefined };
      }
      if (argv[0] === "remote") {
        return { status: 0, stdout: Buffer.from("https://github.com/public-org/public-repo.git\n"), stderr: Buffer.from(""), pid: 1, output: [], signal: null, error: undefined };
      }
      return { status: 0, stdout: Buffer.from("main\n"), stderr: Buffer.from(""), pid: 1, output: [], signal: null, error: undefined };
    });
    vi.mocked(loadLocalAgentConfig).mockResolvedValue({
      resolution: configuredResolution(),
      references: new Map([
        ["sub-a", { profileId: "sub-a", authMode: "codex-subscription", kind: "session", canonicalPath: "/outside/a.json" }],
      ]),
    });
    const acquire = vi.fn();
    vi.mocked(LocalSessionOwnership).mockImplementation(function () {
      return { acquire, releaseUnused: vi.fn() } as never;
    });

    await expect(
      startDevRun({ workspace: "/tmp/repo", task: "task.md", phase: "full", agentConfig: "/outside/agent-config.json" }),
    ).rejects.toThrow(/actual workspace origin/);

    expect(acquire).not.toHaveBeenCalled();
    expect(launchLocalSession).not.toHaveBeenCalled();
  });

  it("rejects subscription config when the actual workspace origin is not a GitHub repository", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    vi.mocked(spawnSync).mockImplementation((_cmd: unknown, args: unknown) => {
      const argv = args as string[];
      if (argv[0] === "remote") {
        return { status: 0, stdout: Buffer.from("file:///tmp/repo.git\n"), stderr: Buffer.from(""), pid: 1, output: [], signal: null, error: undefined };
      }
      return { status: 0, stdout: Buffer.from("main\n"), stderr: Buffer.from(""), pid: 1, output: [], signal: null, error: undefined };
    });
    vi.mocked(loadLocalAgentConfig).mockResolvedValue({
      resolution: configuredResolutionForProfile("sub-a"),
      references: new Map([
        ["sub-a", { profileId: "sub-a", authMode: "codex-subscription", kind: "session", canonicalPath: "/outside/a.json" }],
      ]),
    });
    const acquire = vi.fn();
    vi.mocked(LocalSessionOwnership).mockImplementation(function () {
      return { acquire, releaseUnused: vi.fn() } as never;
    });

    await expect(
      startDevRun({ workspace: "/tmp/repo", task: "task.md", phase: "full", agentConfig: "/outside/agent-config.json" }),
    ).rejects.toThrow(/detected GitHub origin/);

    expect(acquire).not.toHaveBeenCalled();
    expect(launchLocalSession).not.toHaveBeenCalled();
  });

  it("rejects subscription config for evilgithub.com origins before acquire or Docker", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    spawnForOrigin("https://evilgithub.com/owner/repo.git");
    mockConfiguredSubscription();
    const acquire = mockOwnership();

    await expect(
      startDevRun({ workspace: "/tmp/repo", task: "task.md", phase: "full", agentConfig: "/outside/agent-config.json" }),
    ).rejects.toThrow(/detected GitHub origin/);

    expect(acquire).not.toHaveBeenCalled();
    expect(launchLocalSession).not.toHaveBeenCalled();
  });

  it.each([
    "https://github.com/owner/repo.with.dots.git",
    "ssh://git@github.com/owner/repo.with.dots.git",
    "git@github.com:owner/repo.with.dots.git",
  ])("accepts supported GitHub origin form %s with dotted repository names", async (origin) => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    vi.mocked(parseTaskFileFromPath).mockReturnValueOnce({
      identifier: "DEV-DOTTED",
      title: "Dotted repo",
      description: "Run",
      maxTurns: undefined,
      maxIterations: undefined,
      repo: "owner/repo.with.dots",
      branch: undefined,
      profiles: undefined,
    });
    spawnForOrigin(origin);
    mockConfiguredSubscription();
    mockOwnership();
    vi.mocked(launchLocalSession).mockResolvedValue({ ...DEFAULT_SESSION_HANDLE, containerId: "cid-dotted" });

    const handle = await startDevRun({ workspace: "/tmp/repo", task: "task.md", phase: "full", agentConfig: "/outside/agent-config.json" });

    expect(handle.containerId).toBe("cid-dotted");
    expect(launchLocalSession).toHaveBeenCalled();
  });

  it("routes planning-only runs through the validating local planner", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    makeSpawnSyncMock("");

    const handle = await startDevRun({ workspace: "/tmp/repo", task: "task.md", phase: "planning" });

    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.publicEnv["RUNNER_PHASE"]).toBe("local-planning");
    expect(decodeRunConfig(opts.publicEnv["AI_IMPLEMENT_RUN_CONFIG"]!).runnerPhase).toBe("planning");
    expect(handle.phase).toBe("planning");
  });

  it("includes profiles in the run config when the task file has profiles", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    makeSpawnSyncMock("");

    vi.mocked(parseTaskFileFromPath).mockReturnValueOnce({
      identifier: "DEV-2",
      title: "Profile Task",
      description: "Implement.",
      maxTurns: undefined,
      maxIterations: undefined,
      repo: undefined,
      branch: undefined,
      profiles: ["backend", "webapp"],
    });

    await startDevRun({ workspace: "/tmp/repo", task: "task.md" });

    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    const encoded = opts.publicEnv["AI_IMPLEMENT_RUN_CONFIG"];
    const cfg = decodeRunConfig(encoded!);
    expect(cfg.profiles).toEqual(["backend", "webapp"]);
  });

  it("omits profiles from the run config when the task file has none", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    makeSpawnSyncMock("");

    await startDevRun({ workspace: "/tmp/repo", task: "task.md" });

    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    const encoded = opts.publicEnv["AI_IMPLEMENT_RUN_CONFIG"];
    const cfg = decodeRunConfig(encoded!);
    expect(cfg.profiles).toBeUndefined();
  });

  it("ANTHROPIC_API_KEY is in the secret (secretEnv) bucket, not publicEnv", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-secret");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    makeSpawnSyncMock("");

    await startDevRun({ workspace: "/tmp/repo", task: "task.md" });

    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.secretEnv["ANTHROPIC_API_KEY"]).toBe("sk-ant-secret");
    expect(opts.publicEnv["ANTHROPIC_API_KEY"]).toBeUndefined();

    // Verify the split is consistent with the shared util.
    const allEnv = { ANTHROPIC_API_KEY: "sk-ant-secret", ISSUE_ID: "x" };
    const { secretEnv, publicEnv } = splitLocalRunnerEnv(allEnv);
    expect(secretEnv["ANTHROPIC_API_KEY"]).toBe("sk-ant-secret");
    expect(publicEnv["ANTHROPIC_API_KEY"]).toBeUndefined();
  });

  describe("optional host settings forwarded to a legacy run", () => {
    const FORWARDED = {
      ANTHROPIC_BASE_URL: "https://provider.example/anthropic",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "some-model",
      RUNNER_CALLBACK_URL: "http://host.docker.internal:8090",
      RUN_PROGRESS_TOKEN: "progress-token",
      RUN_TOKEN: "run-token",
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://host.docker.internal:8090",
      OTEL_RESOURCE_ATTRIBUTES: "run.id=dev-1",
    };

    it("forwards each setting that is set, whichever bucket the secret split puts it in", async () => {
      vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
      for (const [k, v] of Object.entries(FORWARDED)) vi.stubEnv(k, v);
      makeSpawnSyncMock("");

      await startDevRun({ workspace: "/tmp/repo", task: "task.md" });

      const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
      const passed = { ...opts.publicEnv, ...opts.secretEnv };
      for (const [k, v] of Object.entries(FORWARDED)) expect(passed[k]).toBe(v);
    });

    it("forwards nothing extra when the settings are not set", async () => {
      vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
      for (const k of Object.keys(FORWARDED)) vi.stubEnv(k, "");
      makeSpawnSyncMock("");

      await startDevRun({ workspace: "/tmp/repo", task: "task.md" });

      const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
      const passed = { ...opts.publicEnv, ...opts.secretEnv };
      for (const k of Object.keys(FORWARDED)) expect(passed[k]).toBeUndefined();
    });

    it("puts the callback URL in the implementation envelope only when RUNNER_CALLBACK_URL is set", async () => {
      vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
      makeSpawnSyncMock("");

      vi.stubEnv("RUNNER_CALLBACK_URL", "http://host.docker.internal:8090");
      await startDevRun({ workspace: "/tmp/repo", task: "task.md" });
      const withUrl = decodeRunConfig(vi.mocked(launchLocalSession).mock.calls[0]![0].publicEnv["AI_IMPLEMENT_RUN_CONFIG"]!);
      expect(withUrl.runnerCallbackUrl).toBe("http://host.docker.internal:8090");

      vi.clearAllMocks();
      vi.mocked(launchLocalSession).mockResolvedValue(DEFAULT_SESSION_HANDLE);
      vi.stubEnv("RUNNER_CALLBACK_URL", "");
      await startDevRun({ workspace: "/tmp/repo", task: "task.md" });
      const withoutUrl = decodeRunConfig(vi.mocked(launchLocalSession).mock.calls[0]![0].publicEnv["AI_IMPLEMENT_RUN_CONFIG"]!);
      expect(withoutUrl.runnerCallbackUrl).toBeUndefined();
    });
  });
});

describe("startDevRun — kg-refresh phase", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    makeSpawnSyncMock("main");
    vi.mocked(launchLocalSession).mockResolvedValue(DEFAULT_SESSION_HANDLE);
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "ghs-operator-token");
    vi.stubEnv("GITHUB_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("launches without model credentials and preserves the kg-ingest stop", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    await startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh", trackerData: "/tmp/td.json", untilStep: "kg-ingest" });
    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.publicEnv["AI_IMPLEMENT_UNTIL_STEP"]).toBe("kg-ingest");
  });

  it.each([false, true])("omits model credentials even with explicit env overrides=%s", async (overrides) => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-test");
    const modelEnv = {
      ...Object.fromEntries([
        ...MODEL_CREDENTIAL_KEYS, ...MODEL_SESSION_KEYS, ...PROTECTED_BOOTSTRAP_KEYS,
        ...Object.values(MODEL_AUTH_ENV),
        ...PROTECTED_BOOTSTRAP_PREFIXES.map((prefix) => `${prefix}SYNTHETIC_SECRET`),
      ].flatMap((key) => [[key, "synthetic-nonempty"], [key.toLowerCase(), "synthetic-lowercase"]])),
      ANTHROPIC_API_KEY: "explicit-key",
      CLAUDE_CODE_OAUTH_TOKEN: "explicit-oauth",
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_BEDROCK_ROLE_ARN: "test-role",
    };
    await startDevRun({
      workspace: "/tmp/repo", phase: "kg-refresh", trackerData: "/tmp/td.json",
      anthropicApiKey: "option-key", claudeOAuthToken: "option-oauth", githubToken: "github-token",
      ...(overrides ? { env: { ...modelEnv, RUN_TOKEN: "run-token", RUN_PROGRESS_TOKEN: "progress-token", RUN_PUBLICATION_TOKEN: "publication-token" } } : {}),
    });
    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    for (const key of Object.keys(modelEnv).filter((key) => key !== "AI_IMPLEMENT_RUN_CONFIG")) {
      expect(opts.publicEnv).not.toHaveProperty(key);
      expect(opts.secretEnv).not.toHaveProperty(key);
    }
    const allEnv = { ...opts.publicEnv, ...opts.secretEnv };
    expect(decodeRunConfig(allEnv.AI_IMPLEMENT_RUN_CONFIG!).runnerPhase).toBe("kg-refresh");
    expect(allEnv["AI_IMPLEMENT_DEP_TOKEN_OVERRIDE"]).toBe("ghs-operator-token");
    expect(allEnv["GITHUB_TOKEN"]).toBe("github-token");
    if (overrides) {
      expect(allEnv).toMatchObject({ RUN_TOKEN: "run-token", RUN_PROGRESS_TOKEN: "progress-token", RUN_PUBLICATION_TOKEN: "publication-token" });
    }
  });

  it("sets RUNNER_PHASE=kg-refresh", async () => {
    await startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh", trackerData: "/tmp/td.json" });
    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.publicEnv["RUNNER_PHASE"]).toBe("kg-refresh");
  });

  it("does not set AI_IMPLEMENT_WORKSPACE_MODE (non-mounted mode)", async () => {
    await startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh", trackerData: "/tmp/td.json" });
    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.publicEnv["AI_IMPLEMENT_WORKSPACE_MODE"]).toBeUndefined();
    expect(opts.secretEnv["AI_IMPLEMENT_WORKSPACE_MODE"]).toBeUndefined();
  });

  it("sets AI_IMPLEMENT_KG_DRY_RUN=true", async () => {
    await startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh", trackerData: "/tmp/td.json" });
    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.publicEnv["AI_IMPLEMENT_KG_DRY_RUN"]).toBe("true");
  });

  it("mounts workspace at /kg-source:ro (not /workspace)", async () => {
    await startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh", trackerData: "/tmp/td.json" });
    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.workspace).toBeUndefined();
    expect(opts.extraVolumes).toContain("/tmp/repo:/kg-source:ro");
  });

  it("mounts trackerData file at /dev-tracker-data.json:ro", async () => {
    await startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh", trackerData: "/tmp/td.json" });
    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.extraVolumes).toContain("/tmp/td.json:/dev-tracker-data.json:ro");
  });

  it("sets KG_TRACKER_DATA_FILE=/dev-tracker-data.json", async () => {
    await startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh", trackerData: "/tmp/td.json" });
    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.publicEnv["KG_TRACKER_DATA_FILE"]).toBe("/dev-tracker-data.json");
  });

  it("injects GH_TOKEN as AI_IMPLEMENT_DEP_TOKEN_OVERRIDE", async () => {
    await startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh", trackerData: "/tmp/td.json" });
    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    const allEnv = { ...opts.publicEnv, ...opts.secretEnv };
    expect(allEnv["AI_IMPLEMENT_DEP_TOKEN_OVERRIDE"]).toBe("ghs-operator-token");
  });

  it("returns handle with phase=kg-refresh", async () => {
    const handle = await startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh", trackerData: "/tmp/td.json" });
    expect(handle.phase).toBe("kg-refresh");
  });
});

describe("startDevRun — kg-refresh tracker-data source resolution (AII-608)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    makeSpawnSyncMock("main");
    vi.mocked(launchLocalSession).mockResolvedValue(DEFAULT_SESSION_HANDLE);
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "ghs-operator-token");
    vi.stubEnv("GITHUB_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects naming both options when neither --tracker-data nor the orchestrator env is available", async () => {
    vi.stubEnv("ORCHESTRATOR_URL", "");
    vi.stubEnv("ADMIN_ACCESS_CODE", "");
    vi.stubEnv("AI_IMPLEMENT_ADMIN_TOKEN", "");

    await expect(
      startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh" }),
    ).rejects.toThrow(/--tracker-data[\s\S]*ORCHESTRATOR_URL/);
  });

  it("mints an admin session via POST /api/auth when only ADMIN_ACCESS_CODE is set, then fetches the export", async () => {
    vi.stubEnv("ORCHESTRATOR_URL", "https://orch.example.com");
    vi.stubEnv("ADMIN_ACCESS_CODE", "secret-code");
    vi.stubEnv("AI_IMPLEMENT_ADMIN_TOKEN", "");
    const orchestrator = fakeFetch({
      "POST /api/auth": { json: { token: "session-token" } },
      "GET /api/kg/tracker-data": { json: [{ id: "1" }] },
    });
    orchestrator.install();

    const handle = await startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh", artifactsDir: "/tmp/artifacts" });

    expect(orchestrator.calls.map((c) => `${c.method} ${c.url.href}`)).toEqual([
      "POST https://orch.example.com/api/auth",
      "GET https://orch.example.com/api/kg/tracker-data",
    ]);
    expect(Object.fromEntries(orchestrator.calls[0].headers)).toEqual({ "content-type": "application/json" });
    expect(orchestrator.calls[0].body).toBe(JSON.stringify({ code: "secret-code" }));
    expect(Object.fromEntries(orchestrator.calls[1].headers)).toEqual({ authorization: "Bearer session-token" });
    expect(vi.mocked(writeFile)).toHaveBeenCalledWith(
      "/tmp/artifacts/tracker-data.json",
      JSON.stringify([{ id: "1" }]),
    );
    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.extraVolumes).toContain("/tmp/artifacts/tracker-data.json:/dev-tracker-data.json:ro");
    expect(handle.phase).toBe("kg-refresh");
  });

  it("uses AI_IMPLEMENT_ADMIN_TOKEN directly as a bearer, without minting a session", async () => {
    vi.stubEnv("ORCHESTRATOR_URL", "https://orch.example.com");
    vi.stubEnv("ADMIN_ACCESS_CODE", "");
    vi.stubEnv("AI_IMPLEMENT_ADMIN_TOKEN", "bearer-token");
    const orchestrator = fakeFetch({ "GET /api/kg/tracker-data": { json: [] } });
    orchestrator.install();

    await startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh", artifactsDir: "/tmp/artifacts" });

    expect(orchestrator.calls).toHaveLength(1);
    expect(orchestrator.calls[0].url.href).toBe("https://orch.example.com/api/kg/tracker-data");
    expect(Object.fromEntries(orchestrator.calls[0].headers)).toEqual({ authorization: "Bearer bearer-token" });
  });

  it("--tracker-data always wins over the orchestrator env when both are present", async () => {
    vi.stubEnv("ORCHESTRATOR_URL", "https://orch.example.com");
    vi.stubEnv("ADMIN_ACCESS_CODE", "secret-code");
    const orchestrator = fakeFetch({});
    orchestrator.install();

    await startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh", trackerData: "/tmp/td.json" });

    expect(orchestrator.calls).toHaveLength(0);
    const opts = vi.mocked(launchLocalSession).mock.calls[0]![0];
    expect(opts.extraVolumes).toContain("/tmp/td.json:/dev-tracker-data.json:ro");
  });

  it("rejects when the tracker-data fetch fails", async () => {
    vi.stubEnv("ORCHESTRATOR_URL", "https://orch.example.com");
    vi.stubEnv("AI_IMPLEMENT_ADMIN_TOKEN", "bearer-token");
    fakeFetch({ "GET /api/kg/tracker-data": { status: 500 } }).install();

    await expect(
      startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh" }),
    ).rejects.toThrow(/kg\/tracker-data.*500/);
  });

  it("rejects when the admin session mint fails", async () => {
    vi.stubEnv("ORCHESTRATOR_URL", "https://orch.example.com");
    vi.stubEnv("ADMIN_ACCESS_CODE", "bad-code");
    fakeFetch({ "POST /api/auth": { status: 403 } }).install();

    await expect(
      startDevRun({ workspace: "/tmp/repo", phase: "kg-refresh" }),
    ).rejects.toThrow(/api\/auth.*403/);
  });
});

import { runDevHarnessCli } from "../dev-harness/cli.js";
import type { DevHarnessCliDependencies } from "../dev-harness/cli.js";
import { makeDevHarnessCliDeps, makeDevRunHandle, makeTaskFile } from "./helpers/fixtures/dev-harness.js";

// startDevRun's kg-refresh run: the built-in task, and no workspace mode, since the KG source is cloned, not mounted.
const KG_REFRESH_HANDLE = makeDevRunHandle({
  task: makeTaskFile({ identifier: "KG-DEV", title: "KG refresh (local dev)", description: "Local dev kg-refresh run" }),
  workspace: "/tmp/repo",
  phase: "kg-refresh",
  workspaceMode: undefined,
});

function makeCliDeps(overrides: Partial<DevHarnessCliDependencies> = {}): DevHarnessCliDependencies {
  return makeDevHarnessCliDeps({ startDevRun: vi.fn(async () => KG_REFRESH_HANDLE), ...overrides });
}

describe("runDevHarnessCli — kg-refresh phase", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("passes trackerData=undefined through when --tracker-data is omitted for kg-refresh — startDevRun decides whether a source is available", async () => {
    const deps = makeCliDeps();
    const result = await runDevHarnessCli(
      ["--workspace", "/tmp/repo", "--phase", "kg-refresh"],
      deps,
    );
    expect(result).toBe(0);
    expect(deps.startDevRun).toHaveBeenCalledWith(expect.objectContaining({ trackerData: undefined }));
  });

  it("surfaces a startDevRun rejection (e.g. no tracker data source available) as exit 1 with a stderr message, not an unhandled rejection", async () => {
    const writeStderr = vi.fn();
    const result = await runDevHarnessCli(
      ["--workspace", "/tmp/repo", "--phase", "kg-refresh"],
      makeCliDeps({
        writeStderr,
        startDevRun: vi.fn().mockRejectedValue(new Error(
          "kg-refresh needs tracker data: pass --tracker-data <file>, or set ORCHESTRATOR_URL plus " +
          "ADMIN_ACCESS_CODE or AI_IMPLEMENT_ADMIN_TOKEN in the operator's env so the harness can fetch it.",
        )),
      }),
    );
    expect(result).toBe(1);
    expect(writeStderr).toHaveBeenCalledWith(expect.stringContaining("--tracker-data"));
    expect(writeStderr).toHaveBeenCalledWith(expect.stringContaining("ORCHESTRATOR_URL"));
  });

  it("does not block --until for kg-refresh (guard only applies to planning/full)", async () => {
    const deps = makeCliDeps();
    const result = await runDevHarnessCli(
      ["--workspace", "/tmp/repo", "--phase", "kg-refresh", "--until", "clone"],
      deps,
    );
    expect(result).toBe(0);
    const calls = vi.mocked(deps.writeStderr).mock.calls.map((c) => c[0] as string);
    const hasUntilGuard = calls.some((msg) => msg.includes("--until and --shell are only supported"));
    expect(hasUntilGuard).toBe(false);
    expect(deps.startDevRun).toHaveBeenCalledWith(expect.objectContaining({ untilStep: "clone" }));
  });

  it("still blocks --until for --phase planning", async () => {
    const writeStderr = vi.fn();
    const result = await runDevHarnessCli(
      ["--workspace", "/tmp/repo", "--task", "task.md", "--phase", "planning", "--until", "clone"],
      makeCliDeps({ writeStderr }),
    );
    expect(result).toBe(1);
    expect(writeStderr).toHaveBeenCalledWith(expect.stringContaining("--until and --shell are only supported"));
  });

  it("rejects unknown --phase value", async () => {
    const writeStderr = vi.fn();
    const result = await runDevHarnessCli(
      ["--workspace", "/tmp/repo", "--task", "task.md", "--phase", "unknown"],
      makeCliDeps({ writeStderr }),
    );
    expect(result).toBe(1);
    expect(writeStderr).toHaveBeenCalledWith(expect.stringContaining("Invalid --phase"));
  });
});
