import * as http from "node:http";
import { DEFAULT_RETRY_POLICY } from "../pipeline/retry-backoff.js";
import { startOpenRouterMeter, type OpenRouterMeterCall, type StartOpenRouterMeterOptions } from "../pipeline/openrouter-meter.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { CODEX_SKILLS_SUBDIR } from "../pipeline/steps/install-skills.js";
import { AgentRecoveryRequiredError, AgentStageError, createLegacyRecordingExecutor, createStageExecutor, nextAccount, safeLimitLabel, safeModelLabel, selectOtherRowAccount } from "../pipeline/stage-executor.js";
import { ClaudeCliExecutor } from "../pipeline/executor.js";
import { CodexRecoveryRequiredError } from "../pipeline/codex-executor.js";
import { collectedInvocations, collectedTimedOutInvocations, collectedOpenRouterGenerations, resetJobAccounting } from "../pipeline/job-accounting.js";
import { normalizeInvocation } from "../agent-usage.js";
import type { ResolvedAgentSnapshotV1 } from "../run-config.js";
import { classifyLlmResult, classifyThrown } from "../pipeline/failure-classification.js";
import { DEFAULT_MODEL_SETTINGS, type ModelSettings } from "../model-settings.js";
import { ModelAuthClientError } from "../model-auth-client.js";
import type { ModelAuthClient, ModelInvocation } from "../model-auth-client.js";
import { sanitizeAttribution, sanitizeInvocationRecords, type InvokeParams, type LLMExecutor, type LLMResult } from "../pipeline/types.js";
import { testDir, testTempRoot } from "./helpers/test-dir.js";

const codexCtorOptions = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("../pipeline/codex-executor.js", async (orig) => {
  const actual = await orig<typeof import("../pipeline/codex-executor.js")>();
  class CapturingCodex extends actual.CodexExecutor {
    constructor(ws: string, options: ConstructorParameters<typeof actual.CodexExecutor>[1]) {
      super(ws, options);
      codexCtorOptions.push(options as unknown as Record<string, unknown>);
    }
  }
  return { ...actual, CodexExecutor: CapturingCodex };
});

const rev = { configRevisionId: "rev-1", revision: 1 };
const snapshot: ResolvedAgentSnapshotV1 = {
  version: 1,
  snapshotId: "snap-1",
  configRevisions: { orchestratorDefault: rev, project: rev },
  stages: {
    planning: { agent: "codex", provider: "openai", model: "gpt-plan", accountProfileId: "p-plan", invocationTimeoutMs: 1000 },
    implementation: { agent: "claude", provider: "anthropic", model: "claude-impl", accountProfileId: "p-impl", invocationTimeoutMs: 2000 },
    review: { agent: "codex", provider: "openai", model: "gpt-rev", accountProfileId: "p-rev", invocationTimeoutMs: 3000 },
  },
  sources: {} as ResolvedAgentSnapshotV1["sources"],
  profiles: {
    planning: { id: "p-plan", identity: "a", revision: 1, agent: "codex", provider: "openai", authMode: "openai-api-key" },
    implementation: { id: "p-impl", identity: "b", revision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" },
    review: { id: "p-rev", identity: "c", revision: 1, agent: "codex", provider: "openai", authMode: "codex-subscription" },
  },
};

const ok: LLMResult = { stdout: "ok", exitCode: 0, tokensUsed: 3, telemetry: { outcome: "success", numTurns: 1, durationMs: 5, costUsd: null, tokensIn: 2, tokensOut: 1 } };

function fakeAuth(events: string[] = []) {
  const invoke = vi.fn(async <T>(profileId: string, run: (i: ModelInvocation) => Promise<T>): Promise<T> => {
    events.push(`invoke:${profileId}`);
    try {
      return await run({ env: { PATH: "/bin", ANTHROPIC_API_KEY: "synthetic-selected-key-0000" }, strippedKeys: [] });
    } finally {
      events.push("checkpoint");
    }
  });
  return { invoke } as unknown as Pick<ModelAuthClient, "invoke"> & { invoke: typeof invoke };
}

function fakeExec(result: LLMResult | Error = ok) {
  const invoke = vi.fn(async (_p: InvokeParams, _o?: unknown) => {
    if (result instanceof Error) throw result;
    return result;
  });
  return { invoke } as LLMExecutor & { invoke: typeof invoke };
}

const base: InvokeParams = { prompt: "p", model: "caller-model", invocationTimeoutMs: 99, maxTurns: 7 };

/**
 * The world a real CodexExecutor runs in: its app-server views under a temp root the test removes (a view it holds for a
 * possibly-live child is kept on purpose), and a home with no skills for planning and review to copy. Returns the workspace.
 */
function codexWorld(): string {
  testTempRoot("stage-executor");
  vi.stubEnv("HOME", testDir("home"));
  return testDir("workspace");
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function fakeMeter(calls: OpenRouterMeterCall[] = []) {
  return { settingsProblem: () => null, refused: () => false, baseUrl: "http://127.0.0.1:39999/api/v1", calls: vi.fn(() => calls.map(c => ({ ...c }))), providerUse: vi.fn(() => []), close: vi.fn(async () => {}) };
}
const meteredSnapshot: ResolvedAgentSnapshotV1 = {
  ...snapshot,
  stages: { ...snapshot.stages, implementation: { ...snapshot.stages.implementation, agent: "codex", provider: "openrouter" } },
  profiles: { ...snapshot.profiles, implementation: { ...snapshot.profiles.implementation, agent: "codex", provider: "openrouter", authMode: "openrouter-api-key" } },
};

describe("createStageExecutor", () => {
  it("returns the exact injected executor without a snapshot", () => {
    const legacy = fakeExec();
    expect(createStageExecutor({ workspaceDir: "/tmp", legacy })).toBe(legacy);
  });

  it("requires an auth client when a snapshot is supplied", () => {
    expect(() => createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot })).toThrow(AgentStageError);
  });

  it("selects agent, model, profile and timeout independently per stage and ignores caller values", async () => {
    const events: string[] = [];
    const auth = fakeAuth(events);
    const claude = fakeExec();
    const codex = new Map<string, ReturnType<typeof fakeExec>>();
    const ex = createStageExecutor({
      workspaceDir: "/tmp",
      legacy: fakeExec(),
      snapshot,
      auth,
      createClaude: () => claude as never,
      createCodex: (id) => codex.set(id, fakeExec()).get(id)!,
    });

    // Diagnostic labels that look like other stages must not influence selection.
    await ex.invoke({ ...base, agentStage: "planning", stage: "review" });
    await ex.invoke({ ...base, agentStage: "implementation", stage: "plan" });
    await ex.invoke({ ...base, agentStage: "review", stage: "implement" });

    const plan = codex.get("p-plan")!.invoke.mock.calls[0][0];
    expect(plan).toMatchObject({ model: "gpt-plan", invocationTimeoutMs: 1000, agentStage: "planning" });
    expect(plan.maxTurns).toBeUndefined();
    const rv = codex.get("p-rev")!.invoke.mock.calls[0][0];
    expect(rv).toMatchObject({ model: "gpt-rev", invocationTimeoutMs: 3000 });
    // Codex has a time budget, not a native turn cap: the caller's maxTurns is
    // stripped even though the in-loop review now sends one for Claude.
    expect(rv.maxTurns).toBeUndefined();
    expect(claude.invoke.mock.calls[0][0]).toMatchObject({ model: "claude-impl", invocationTimeoutMs: 2000, maxTurns: 7 });
    // Codex wraps its own auth; only Claude goes through the selector's single auth.invoke.
    expect(events).toEqual(["invoke:p-impl", "checkpoint"]);
  });

  it("records every invocation for job accounting, including repeated stage calls, failures and missing usage", async () => {
    resetJobAccounting();
    const withCache: LLMResult = {
      ...ok,
      attempts: 2,
      telemetry: { outcome: "success", numTurns: 1, durationMs: 5, costUsd: 0.25, tokensIn: 20, tokensOut: 4, cacheReadTokens: 12, cacheCreationTokens: 6 },
    };
    const noUsage: LLMResult = { stdout: "ok", exitCode: 0, tokensUsed: 0 };
    const results = [withCache, withCache, noUsage];
    const claude = { invoke: vi.fn(async () => results.shift()!) };
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(), createClaude: () => claude as never });
    await ex.invoke({ ...base, agentStage: "implementation" });
    await ex.invoke({ ...base, agentStage: "implementation" });
    await ex.invoke({ ...base, agentStage: "implementation" });
    claude.invoke.mockRejectedValueOnce(Object.assign(new Error("boom"), { attempts: 3 }));
    await expect(ex.invoke({ ...base, agentStage: "implementation" })).rejects.toThrow("boom");

    const recorded = collectedInvocations();
    expect(recorded).toHaveLength(4);
    expect(new Set(recorded.map((r) => r.attribution.invocationId)).size).toBe(4);
    expect(recorded[0]).toMatchObject({ cacheReadTokens: 12, cacheCreationTokens: 6, attempts: 2, attribution: { usage: { costUsd: 0.25, tokensIn: 20 } } });
    expect(recorded[2]).toMatchObject({ cacheReadTokens: null, attempts: 1, attribution: { usage: null } });
    expect(recorded[3]).toMatchObject({ attempts: 3, attribution: { outcome: "error" } });
    resetJobAccounting();
  });

  it("collects non-null OpenRouter generation ids tagged with each invocation id, on success and failure", async () => {
    resetJobAccounting();
    const okCalls: LLMResult & { calls: OpenRouterMeterCall[] } = { stdout: "ok", exitCode: 0, tokensUsed: 3, telemetry: ok.telemetry, calls: [
      { generationId: "gen-a", costUsd: "0.1" }, { generationId: null, costUsd: "0.2" },
    ] };
    const claude = { invoke: vi.fn(async () => okCalls) };
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: meteredSnapshot, auth: fakeAuth(), createCodex: () => claude, startMeter: async () => fakeMeter(okCalls.calls) });
    const result = await ex.invoke({ ...base, agentStage: "implementation" });
    const invocationId = result.attribution!.invocationId;
    expect(collectedOpenRouterGenerations()).toEqual([{ invocationId, generationIds: ["gen-a"] }]);

    okCalls.calls = [{ generationId: "gen-b", costUsd: "0.1" }, { generationId: "gen-c", costUsd: null }];
    // A thrown invocation still reports the calls observed by its meter.
    claude.invoke.mockRejectedValueOnce(Object.assign(new Error("boom"), {
      telemetry: { ...ok.telemetry },
    }));
    const err = await ex.invoke({ ...base, agentStage: "implementation" }).catch((e) => e);
    const failedId = err.attribution.invocationId;
    expect(collectedOpenRouterGenerations()).toEqual([
      { invocationId, generationIds: ["gen-a"] },
      { invocationId: failedId, generationIds: ["gen-b", "gen-c"] },
    ]);
    expect(failedId).not.toBe(invocationId);
    resetJobAccounting();
  });

  it("records reported costStatus for a metered OpenRouter invocation", async () => {
    resetJobAccounting();
    const metered = {
      ...ok,
      telemetry: { ...ok.telemetry!, costUsd: 0.00012 },
      calls: [{ generationId: "gen-a", costUsd: "0.0001" }, { generationId: "gen-b", costUsd: "0.00002" }],
    };
    const claude = { invoke: vi.fn(async () => metered) };
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: meteredSnapshot, auth: fakeAuth(), createCodex: () => claude, startMeter: async () => fakeMeter(metered.calls) });
    const result = await ex.invoke({ ...base, agentStage: "implementation" });
    expect(result.attribution?.usage).toMatchObject({ costUsd: 0.00012, costStatus: "reported" });
    expect(collectedInvocations()[0].attribution.usage).toMatchObject({ costUsd: 0.00012, costStatus: "reported" });
    resetJobAccounting();
  });

  it("records unavailable costStatus when a metered invocation has no cost", async () => {
    resetJobAccounting();
    const unavailable = {
      ...ok,
      telemetry: { ...ok.telemetry!, costUsd: null },
      calls: [{ generationId: "gen-a", costUsd: null }],
    };
    const claude = { invoke: vi.fn(async () => unavailable) };
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: meteredSnapshot, auth: fakeAuth(), createCodex: () => claude, startMeter: async () => fakeMeter(unavailable.calls) });
    const result = await ex.invoke({ ...base, agentStage: "implementation" });
    expect(result.attribution?.usage).toMatchObject({ costUsd: null, costStatus: "unavailable" });
    expect(collectedInvocations()[0].attribution.usage).toMatchObject({ costUsd: null, costStatus: "unavailable" });
    resetJobAccounting();
  });

  it("adds no generation entry when an invocation made no OpenRouter calls", async () => {
    resetJobAccounting();
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: meteredSnapshot, auth: fakeAuth(), createCodex: () => fakeExec(), startMeter: async () => fakeMeter() });
    await ex.invoke({ ...base, agentStage: "implementation" });
    expect(collectedInvocations()).toHaveLength(1);
    expect(collectedOpenRouterGenerations()).toEqual([]);
    resetJobAccounting();
  });

  it.each([undefined, "bogus", "implement", "Planning"])("rejects agentStage %s before any auth or executor call", async (agentStage) => {
    const auth = fakeAuth();
    const claude = fakeExec();
    const createCodex = vi.fn();
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth, createClaude: () => claude as never, createCodex });
    await expect(ex.invoke({ ...base, stage: "review", agentStage: agentStage as never })).rejects.toBeInstanceOf(AgentStageError);
    expect(auth.invoke).not.toHaveBeenCalled();
    expect(claude.invoke).not.toHaveBeenCalled();
    expect(createCodex).not.toHaveBeenCalled();
  });

  it("caches one executor per agent/profile across calls", async () => {
    const createCodex = vi.fn(() => fakeExec());
    const createClaude = vi.fn(() => fakeExec() as never);
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(), createClaude, createCodex });
    for (let i = 0; i < 2; i++) {
      await ex.invoke({ ...base, agentStage: "implementation" });
      await ex.invoke({ ...base, agentStage: "review" });
    }
    expect(createClaude).toHaveBeenCalledTimes(1);
    expect(createCodex).toHaveBeenCalledTimes(1);
  });

  it("attaches verified attribution with the actual agent and limit", async () => {
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(), createClaude: () => fakeExec() as never, createCodex: () => fakeExec() });
    const claudeRes = await ex.invoke({ ...base, agentStage: "implementation" });
    expect(claudeRes.attribution).toMatchObject({ agent: "claude", model: "claude-impl", profileId: "p-impl", limit: { kind: "max_turns", value: 7 }, outcome: "success" });
    expect(claudeRes.telemetry?.attribution).toEqual(claudeRes.attribution);
    const codexRes = await ex.invoke({ ...base, agentStage: "review" });
    expect(codexRes.attribution).toMatchObject({ agent: "codex", authMode: "codex-subscription", limit: { kind: "timeout_ms", value: 3000 } });
    const row = normalizeInvocation(snapshot, { stage: "review", telemetry: codexRes.telemetry, attribution: codexRes.attribution });
    expect(row).toMatchObject({ attribution: "verified", mismatches: [] });
  });

  it("keeps a failed result's attribution as error", async () => {
    const failed: LLMResult = { ...ok, exitCode: 1, telemetry: { ...ok.telemetry!, outcome: "error" }, failure: { category: "crash", code: "INVOCATION_TIMEOUT", retryable: false, message: "x", stage: "s", attempt: 1 } as never };
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(), createCodex: () => fakeExec(failed) });
    const res = await ex.invoke({ ...base, agentStage: "planning" });
    expect(res.attribution).toMatchObject({ outcome: "error", limit: { kind: "timeout_ms", value: 1000 } });
  });

  it("attaches attribution to a rejected error and propagates recovery errors unchanged", async () => {
    const held = new CodexRecoveryRequiredError("child_not_terminated");
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(), createCodex: () => fakeExec(held) });
    const err = await ex.invoke({ ...base, agentStage: "review" }).catch((e) => e);
    expect(err).toBe(held);
    expect(err.reason).toBe("child_not_terminated");
    expect(err.attribution).toMatchObject({ outcome: "error", agent: "codex", profileId: "p-rev" });
  });

  it("does not finish or dispose a profile", async () => {
    const auth = { ...fakeAuth(), finish: vi.fn(), dispose: vi.fn() };
    const ex = createStageExecutor({ createCodex: () => fakeExec(), workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth, createClaude: () => fakeExec() as never });
    await ex.invoke({ ...base, agentStage: "implementation" });
    expect(auth.finish).not.toHaveBeenCalled();
    expect(auth.dispose).not.toHaveBeenCalled();
  });
});

describe("Claude selected env isolation", () => {
  function claudeSpawn(code: number) {
    return vi.fn(() => {
      const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
      setImmediate(() => {
        proc.stdout.end(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", usage: { input_tokens: 1, output_tokens: 1 } }));
        proc.stderr.end();
        setImmediate(() => proc.emit("close", code));
      });
      return proc as unknown as ChildProcessWithoutNullStreams;
    });
  }

  it("keeps Claude argv unchanged with the implementation policy", async () => {
    const argv: unknown[] = [];
    for (const implementationFullAccess of [undefined, true] as const) {
      const spawnMock = claudeSpawn(0);
      const claude = new ClaudeCliExecutor("/tmp", "summary", true, spawnMock as unknown as typeof spawn);
      const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(), createClaude: () => claude, implementationFullAccess });
      await ex.invoke({ ...base, agentStage: "implementation" });
      argv.push((spawnMock.mock.calls[0] as unknown as [string, string[]])[1]);
    }
    expect(argv[1]).toEqual(argv[0]);
  });

  it("spawns a review child with the memory flag and unchanged argv", async () => {
    const reviewAnthropic: ResolvedAgentSnapshotV1 = {
      ...snapshot,
      stages: { ...snapshot.stages, review: { ...snapshot.stages.review, agent: "claude", provider: "anthropic", model: "claude-rev" } },
      profiles: { ...snapshot.profiles, review: { ...snapshot.profiles.review, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" } },
    };
    const spawnMock = claudeSpawn(0);
    const claude = new ClaudeCliExecutor("/tmp", "summary", true, spawnMock as unknown as typeof spawn);
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: reviewAnthropic, auth: fakeAuth(), createClaude: () => claude });
    await ex.invoke({ ...base, agentStage: "review" });
    const [cmd, args, options] = spawnMock.mock.calls[0] as unknown as [string, string[], { env: Record<string, string> }];
    expect(cmd).toBe("claude");
    expect(args).not.toContain("--bare");
    expect(options.env).toMatchObject({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" });
    expect(options.env).not.toHaveProperty("CLAUDE_CODE_SIMPLE");
  });

  it("spawns with the selected env only, checkpoints before returning, and leaves process.env untouched", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("ANTHROPIC_API_KEY", "ambient-key-must-not-leak");
    vi.stubEnv("RUN_TOKEN", "runner-token-0000");
    const before = { ...process.env };
    const events: string[] = [];
    const spawnMock = claudeSpawn(0);
    const claude = new ClaudeCliExecutor("/tmp", "summary", true, spawnMock as unknown as typeof spawn);
    const ex = createStageExecutor({ createCodex: () => fakeExec(), workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(events), createClaude: () => claude });
    const res = await ex.invoke({ ...base, agentStage: "implementation" });
    const env = (spawnMock.mock.calls[0] as unknown as [string, string[], { env: Record<string, string> }])[2].env;
    expect(env).toEqual({ PATH: "/bin", ANTHROPIC_API_KEY: "synthetic-selected-key-0000" });
    expect(events).toEqual(["invoke:p-impl", "checkpoint"]);
    expect(res.attribution?.agent).toBe("claude");
    expect(process.env).toEqual(before);
  });
});

describe("Claude review memory isolation (AII-2358)", () => {
  const selectedEnv = { PATH: "/bin", ANTHROPIC_API_KEY: "synthetic-selected-key-0000" };
  const MAPPED_MODELS = ["deepseek/deepseek-v4.1-flash-1017", "moonshotai/kimi-k3.1-pro", "z-ai/glm-5.4"];

  function reviewSnapshot(provider: "anthropic" | "bedrock" | "openrouter", model: string): ResolvedAgentSnapshotV1 {
    const authMode = provider === "anthropic" ? "anthropic-api-key" : provider === "bedrock" ? "bedrock" : "openrouter-api-key";
    return {
      ...snapshot,
      stages: { ...snapshot.stages, review: { ...snapshot.stages.review, agent: "claude", provider, model } },
      profiles: { ...snapshot.profiles, review: { ...snapshot.profiles.review, agent: "claude", provider, authMode } },
    };
  }

  async function reviewChild(snap: ResolvedAgentSnapshotV1, startMeter?: () => Promise<ReturnType<typeof fakeMeter>>) {
    const claude = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot: snap, auth: fakeAuth(), createClaude: () => claude as never,
      // The context size comes from the model settings of the run (AII-2317); these are the defaults.
      modelSettings: DEFAULT_MODEL_SETTINGS,
      ...(startMeter ? { startMeter } : {}),
    });
    await ex.invoke({ ...base, agentStage: "review" });
    const [params, options] = claude.invoke.mock.calls[0] as unknown as [InvokeParams, { env: Record<string, string> }];
    return { env: options.env, model: params.model };
  }

  it.each(["anthropic", "bedrock"] as const)("sets the flag for a %s review and nothing else", async (provider) => {
    const { env } = await reviewChild(reviewSnapshot(provider, "claude-rev"));
    expect(env).toEqual({ ...selectedEnv, CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" });
  });

  it.each(MAPPED_MODELS)("keeps the meter, proxy and 1M context of an OpenRouter review on %s", async (model) => {
    const { env, model: sent } = await reviewChild(
      reviewSnapshot("openrouter", model),
      async () => fakeMeter([{ generationId: "gen-a", costUsd: "0.1" }]),
    );
    expect(env).toEqual({
      ...selectedEnv,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:39999/api",
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000",
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
    });
    expect(sent).toBe(model);
  });

  it.each(MAPPED_MODELS)("keeps the flag and 1M context when the meter cannot start for %s", async (model) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { env } = await reviewChild(reviewSnapshot("openrouter", model), async () => { throw new Error("meter unavailable"); });
    expect(env).toEqual({ ...selectedEnv, CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" });
  });

  it("sets the flag but no context override for an OpenRouter review model outside the map", async () => {
    const { env } = await reviewChild(reviewSnapshot("openrouter", "deepseek/deepseek-v4.2"), async () => fakeMeter());
    expect(env).toEqual({
      ...selectedEnv,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:39999/api",
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1",
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
    });
  });

  it("sets it only on review across planning, review and a later implementation on one cached executor", async () => {
    const allClaude: ResolvedAgentSnapshotV1 = {
      ...snapshot,
      stages: {
        planning: { agent: "claude", provider: "anthropic", model: "claude-plan", accountProfileId: "p-plan", invocationTimeoutMs: 1000 },
        implementation: { agent: "claude", provider: "anthropic", model: "claude-impl", accountProfileId: "p-impl", invocationTimeoutMs: 2000 },
        review: { agent: "claude", provider: "anthropic", model: "claude-rev", accountProfileId: "p-rev", invocationTimeoutMs: 3000 },
      },
      profiles: {
        planning: { id: "p-plan", identity: "a", revision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" },
        implementation: { id: "p-impl", identity: "b", revision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" },
        review: { id: "p-rev", identity: "c", revision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" },
      },
    };
    const claude = fakeExec();
    const createClaude = vi.fn(() => claude as never);
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: allClaude, auth: fakeAuth(), createClaude });
    for (const agentStage of ["planning", "review", "implementation", "review"] as const) {
      await ex.invoke({ ...base, agentStage });
    }
    const envs = claude.invoke.mock.calls.map((call) => (call[1] as unknown as { env: Record<string, string> }).env);
    expect(createClaude).toHaveBeenCalledOnce();
    for (const env of [envs[0], envs[2]]) expect(env).not.toHaveProperty("CLAUDE_CODE_DISABLE_CLAUDE_MDS");
    for (const env of [envs[1], envs[3]]) expect(env).toMatchObject({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" });
  });
});

describe("labels", () => {
  it("describes the actual model and limit without credential data", () => {
    expect(safeModelLabel({ agent: "codex", model: "gpt-rev" })).toBe("codex/gpt-rev");
    expect(safeModelLabel({ agent: "claude", model: "sk-abcdefghijkl" })).toBe("claude/unknown-model");
    expect(safeLimitLabel({ kind: "timeout_ms", value: 90_000 })).toBe("timeout 90s");
    expect(safeLimitLabel({ kind: "max_turns", value: 7 })).toBe("7 turns");
    expect(safeLimitLabel(null)).toBe("no limit");
    expect(safeLimitLabel({ kind: "timeout_ms", value: 90_000 })).not.toMatch(/turn/);
  });
});

describe("real CodexExecutor behind the selector", () => {
  let workspaceDir: string;
  beforeEach(() => {
    workspaceDir = codexWorld();
  });

  const ev = (o: unknown) => JSON.stringify(o);
  const okLines = [
    ev({ type: "thread.started", thread_id: "t" }),
    ev({ type: "item.completed", item: { id: "m", type: "agent_message", text: "fine" } }),
    ev({ type: "turn.completed", usage: { input_tokens: 4, output_tokens: 2 } }),
  ];

  interface Spawned { args: string[]; stdin: string; env?: Record<string, string> }
  function codexSpawn(opts: { hang?: boolean } = {}, log: Spawned[] = []) {
    const impl = vi.fn((_cmd: string, args: string[], options?: { env?: Record<string, string> }) => {
      const proc = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new PassThrough(),
        pid: undefined,
        kill: () => true,
      });
      const entry: Spawned = { args, stdin: "", env: options?.env };
      log.push(entry);
      proc.stdin.on("data", (d) => (entry.stdin += String(d)));
      if (!opts.hang) {
        setImmediate(() => {
          proc.stdout.end(okLines.join("\n") + "\n");
          proc.stderr.end();
          setImmediate(() => proc.emit("close", 0, null));
        });
      }
      return proc as unknown as ChildProcessWithoutNullStreams;
    });
    return impl as unknown as typeof spawn & typeof impl;
  }

  function checkpointAuth(opts: { uncertain?: boolean } = {}) {
    const events: string[] = [];
    const finish = vi.fn();
    const dispose = vi.fn();
    const invoke = vi.fn(async <T>(profileId: string, run: (i: ModelInvocation) => Promise<T>): Promise<T> => {
      events.push(`invoke:${profileId}`);
      const out = await run({ env: { PATH: "/bin", CODEX_API_KEY: "synthetic-codex-key-0000" }, strippedKeys: [] });
      events.push("checkpoint");
      if (opts.uncertain) throw Object.assign(new Error("uncertain"), { category: "checkpoint_uncertain" });
      return out;
    });
    return { invoke, finish, dispose, events } as unknown as Pick<ModelAuthClient, "invoke"> & { invoke: typeof invoke; finish: typeof finish; dispose: typeof dispose; events: string[] };
  }

  // Planning is mapped to the implementation selection so these exec-path tests need no protocol driver.
  const execSnapshot: ResolvedAgentSnapshotV1 = {
    ...snapshot,
    stages: { ...snapshot.stages, planning: { ...snapshot.stages.implementation } },
    profiles: { ...snapshot.profiles, planning: { ...snapshot.profiles.implementation } },
  };

  const make = (auth: ReturnType<typeof checkpointAuth>, spawnImpl: typeof spawn) =>
    createStageExecutor({
      workspaceDir,
      legacy: fakeExec(),
      snapshot: execSnapshot,
      auth,
      allowRepositoryWrites: true,
      codexOptions: { spawnImpl, sleepImpl: async () => {}, termWaitMs: 20, killWaitMs: 20 },
    });

  it("pins the snapshot model on argv, sends the prompt verbatim with no turn cap, and wraps auth once per attempt", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const log: Spawned[] = [];
    const auth = checkpointAuth();
    const inputs: Array<{ prompt: string; model: string }> = [];
    const run = vi.fn(async (input: { io: { stdin: { end(): void } }; prompt: string; model: string }) => {
      inputs.push({ prompt: input.prompt, model: input.model });
      input.io.stdin.end();
      return { result: { ...ok, stdout: "review" }, sawUnsafe: false, stopReason: null as null };
    });
    const ex = createStageExecutor({
      workspaceDir,
      legacy: fakeExec(),
      snapshot: execSnapshot,
      auth,
      allowRepositoryWrites: true,
      codexOptions: { spawnImpl: codexSpawn({}, log), sleepImpl: async () => {}, termWaitMs: 20, killWaitMs: 20, protocolDriver: { policy: "review", run } as never },
    });
    const res = await ex.invoke({ ...base, prompt: "review this", agentStage: "review", stage: "implement", maxTurns: 7, model: "repo-config-model" });
    expect(log).toHaveLength(1);
    // Review runs on the restricted app-server transport (AII-1438), never `exec`.
    expect(log[0].args[0]).toBe("app-server");
    expect(log[0].args).toContain('model="gpt-rev"');
    expect(log[0].args.join(" ")).not.toMatch(/repo-config-model|caller-model|max-turns|bypass|dangerously/);
    expect(inputs).toEqual([{ prompt: "review this", model: "gpt-rev" }]);
    expect(auth.invoke).toHaveBeenCalledTimes(1);
    expect(auth.events).toEqual(["invoke:p-rev", "checkpoint"]);
    expect(res.attribution).toMatchObject({ agent: "codex", model: "gpt-rev", limit: { kind: "timeout_ms", value: 3000 } });
  });

  it("surfaces child_not_terminated without finishing or disposing the profile", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const auth = checkpointAuth();
    const ex = make(auth, codexSpawn({ hang: true }));
    const err = await ex.invoke({ ...base, agentStage: "review" }).catch((e) => e);
    expect(err).toBeInstanceOf(CodexRecoveryRequiredError);
    expect(err.reason).toBe("child_not_terminated");
    expect(err.attribution).toMatchObject({ outcome: "error", agent: "codex" });
    expect(auth.events).toEqual(["invoke:p-rev"]);
    expect(auth.finish).not.toHaveBeenCalled();
    expect(auth.dispose).not.toHaveBeenCalled();
    // Held: the next call is refused without another auth checkout.
    const again = await ex.invoke({ ...base, agentStage: "review" }).catch((e) => e);
    expect(again).toBeInstanceOf(CodexRecoveryRequiredError);
    expect(auth.invoke).toHaveBeenCalledTimes(1);
  });

  it("surfaces checkpoint_uncertain without finishing and holds the next call", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const auth = checkpointAuth({ uncertain: true });
    const spawnImpl = codexSpawn();
    const ex = make(auth, spawnImpl);
    const first = await ex.invoke({ ...base, agentStage: "review" }).catch((e) => e);
    expect(first.category).toBe("checkpoint_uncertain");
    const second = await ex.invoke({ ...base, agentStage: "review" }).catch((e) => e);
    expect(second).toBeInstanceOf(CodexRecoveryRequiredError);
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(auth.finish).not.toHaveBeenCalled();
    expect(auth.dispose).not.toHaveBeenCalled();
  });

  it("routes planning=codex to the app-server planning argv, distinct from implementation and review", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const log: Spawned[] = [];
    const spawnImpl = codexSpawn({ hang: true }, log);
    const run = vi.fn(async (input: { io: { stdin: { end(): void } } }) => {
      input.io.stdin.end();
      return { result: { ...ok, stdout: "plan" }, sawUnsafe: false, stopReason: null as null };
    });
    const auth = checkpointAuth();
    const driverSnapshot: ResolvedAgentSnapshotV1 = {
      ...snapshot,
      stages: { ...snapshot.stages, implementation: { ...snapshot.stages.review, model: "gpt-impl" } },
      profiles: { ...snapshot.profiles, implementation: { ...snapshot.profiles.review } },
    };
    const ex = createStageExecutor({
      workspaceDir,
      legacy: fakeExec(),
      snapshot: driverSnapshot,
      auth,
      allowRepositoryWrites: true,
      codexOptions: { spawnImpl, sleepImpl: async () => {}, termWaitMs: 20, killWaitMs: 20, protocolDriver: { run } as never },
    });
    const planning = await ex.invoke({ ...base, agentStage: "planning" }).catch((e) => e);
    expect(planning.code).not.toBe("CODEX_PLANNING_POLICY_UNPROVEN");
    const planArgs = log[0]?.args ?? [];
    // Implementation/review use the exec path; they reuse the review-style spawn mock that completes.
    const execSpawn = codexSpawn({}, log);
    const exec = createStageExecutor({
      workspaceDir,
      legacy: fakeExec(),
      snapshot: { ...driverSnapshot, stages: { ...driverSnapshot.stages, planning: { ...driverSnapshot.stages.review } }, profiles: { ...driverSnapshot.profiles, planning: { ...driverSnapshot.profiles.review } } },
      auth: checkpointAuth(),
      allowRepositoryWrites: true,
      codexOptions: { spawnImpl: execSpawn, sleepImpl: async () => {}, termWaitMs: 20, killWaitMs: 20 },
    });
    await exec.invoke({ ...base, agentStage: "implementation" });
    const reviewEx = createStageExecutor({
      workspaceDir,
      legacy: fakeExec(),
      snapshot: driverSnapshot,
      auth: checkpointAuth(),
      allowRepositoryWrites: true,
      codexOptions: { spawnImpl: execSpawn, sleepImpl: async () => {}, termWaitMs: 20, killWaitMs: 20 },
    });
    // The review executor builds its own review driver (no injected driver): feed it an immediately-closed child.
    await reviewEx.invoke({ ...base, agentStage: "review" }).catch(() => undefined);
    const implArgs = log[1].args;
    const reviewArgs = log[2].args;
    expect(planArgs[0]).toBe("app-server");
    expect(planArgs).toContain('sandbox_mode="read-only"');
    expect(planArgs).toContain("features.shell_tool=false");
    expect(implArgs).toContain("workspace-write");
    expect(reviewArgs[0]).toBe("app-server");
    expect(reviewArgs).toContain('sandbox_mode="read-only"');
    for (const args of [planArgs, implArgs, reviewArgs]) {
      expect(args.join(" ")).not.toMatch(/bypass|dangerously|--yolo|full-access|--max-turns|--allowedTools/);
    }
    expect(planArgs).not.toContain("workspace-write");
    expect(planArgs).not.toEqual(reviewArgs);
    expect(planArgs).not.toEqual(implArgs);
  });

  it("ignores saved Claude env and context size for a Codex child on every stage", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const allCodex: ResolvedAgentSnapshotV1 = {
      ...snapshot,
      stages: {
        planning: { ...snapshot.stages.review, model: "gpt-plan", accountProfileId: "p-plan" },
        implementation: { ...snapshot.stages.review, model: "gpt-impl", accountProfileId: "p-impl" },
        review: { ...snapshot.stages.review, model: "gpt-rev" },
      },
      profiles: {
        ...snapshot.profiles,
        planning: { ...snapshot.profiles.review, id: "p-plan" },
        implementation: { ...snapshot.profiles.review, id: "p-impl" },
      },
    };
    const log: Spawned[] = [];
    const run = vi.fn(async (input: { io: { stdin: { end(): void } } }) => {
      input.io.stdin.end();
      return { result: { ...ok, stdout: "stage" }, sawUnsafe: false, stopReason: null as null };
    });
    const build = (policy?: "planning" | "review") => createStageExecutor({
      workspaceDir, legacy: fakeExec(), snapshot: allCodex, auth: checkpointAuth(), allowRepositoryWrites: true,
      modelSettings: Object.fromEntries(["gpt-plan", "gpt-impl", "gpt-rev"].map(model => [model, {
        contextTokens: 123456, env: { CLAUDE_CODE_EFFORT_LEVEL: "low" },
      }])),
      codexOptions: {
        spawnImpl: codexSpawn({}, log), sleepImpl: async () => {}, termWaitMs: 20, killWaitMs: 20,
        ...(policy ? { protocolDriver: { policy, run } as never } : {}),
      },
    });
    await build("planning").invoke({ ...base, agentStage: "planning" });
    await build().invoke({ ...base, agentStage: "implementation" });
    await build("review").invoke({ ...base, agentStage: "review" });
    expect(log).toHaveLength(3);
    for (const entry of log) {
      expect(entry.env ?? {}).not.toHaveProperty("CLAUDE_CODE_DISABLE_CLAUDE_MDS");
      expect(entry.env ?? {}).not.toHaveProperty("CLAUDE_CODE_EFFORT_LEVEL");
      expect(entry.env ?? {}).not.toHaveProperty("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    }
  });
});

describe("OpenRouter metered cost through attribution", () => {
  let workspaceDir: string;
  beforeEach(() => {
    workspaceDir = codexWorld();
  });

  const ev = (o: unknown) => JSON.stringify(o);
  const okLines = [
    ev({ type: "thread.started", thread_id: "t" }),
    ev({ type: "item.completed", item: { id: "m", type: "agent_message", text: "fine" } }),
    ev({ type: "turn.completed", usage: { input_tokens: 4, output_tokens: 2 } }),
  ];
  const completingSpawn = (() => {
    const impl = vi.fn(() => {
      const proc = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new PassThrough(),
        pid: undefined,
        kill: () => true,
      });
      setImmediate(() => {
        proc.stdout.end(okLines.join("\n") + "\n");
        proc.stderr.end();
        setImmediate(() => proc.emit("close", 0, null));
      });
      return proc as unknown as ChildProcessWithoutNullStreams;
    });
    return impl as unknown as typeof spawn;
  })();
  const openrouterSnapshot: ResolvedAgentSnapshotV1 = {
    ...snapshot,
    stages: { ...snapshot.stages, implementation: { ...snapshot.stages.implementation, agent: "codex", provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1017" } },
    profiles: { ...snapshot.profiles, implementation: { ...snapshot.profiles.implementation, agent: "codex", provider: "openrouter", authMode: "openrouter-api-key" } },
  };
  const openrouterAuth = () => {
    const invoke = vi.fn(async <T>(_id: string, run: (i: ModelInvocation) => Promise<T>): Promise<T> =>
      run({ codexProvider: "openrouter", strippedKeys: [], env: { PATH: "/bin", OPENROUTER_API_KEY: "synthetic-key-0000" } }));
    return { invoke } as unknown as Pick<ModelAuthClient, "invoke"> & { invoke: typeof invoke };
  };

  it("shares one meter across Codex internal retries", async () => {
    const calls: OpenRouterMeterCall[] = [];
    const meter = fakeMeter(calls);
    const startMeter = vi.fn(async () => meter);
    const urls: string[][] = [];
    const spawnImpl = ((...args: Parameters<typeof spawn>) => {
      urls.push(args[1] as string[]);
      calls.push({ generationId: `gen-${calls.length + 1}`, costUsd: calls.length === 0 ? "0.0001" : "0.00002" });
      if (calls.length > 1) return completingSpawn(...args);
      const proc = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), pid: undefined, kill: () => true,
      });
      setImmediate(() => {
        proc.stdout.end(ev({ type: "turn.started" }) + "\n");
        proc.stderr.end("stream error: 503 service unavailable");
        setImmediate(() => proc.emit("close", 1, null));
      });
      return proc as unknown as ChildProcessWithoutNullStreams;
    }) as typeof spawn;
    const ex = createStageExecutor({ workspaceDir, legacy: fakeExec(), snapshot: openrouterSnapshot, auth: openrouterAuth(),
      allowRepositoryWrites: true, startMeter, codexOptions: { spawnImpl, sleepImpl: async () => {} },
    });
    const result = await ex.invoke({ ...base, agentStage: "implementation", retry: { policy: { ...DEFAULT_RETRY_POLICY, requestRetries: 2, backoffInitialMs: 1, backoffMaxMs: 5 }, toolUseIsSafe: false } });
    expect(result.attempts).toBe(2);
    expect(result.telemetry?.costUsd).toBe(0.00012);
    expect(startMeter).toHaveBeenCalledOnce();
    expect(meter.calls).toHaveBeenCalledOnce();
    expect(meter.close).toHaveBeenCalledOnce();
    for (const args of urls) expect(args).toContain(`model_providers.openrouter.base_url=${JSON.stringify(meter.baseUrl)}`);
    expect(collectedOpenRouterGenerations().at(-1)?.generationIds).toEqual(["gen-1", "gen-2"]);
  });

  it("keeps a finite high-precision metered sum in attribution as reported", async () => {
    resetJobAccounting();
    const highPrecision = `1.${"0".repeat(320)}1`;
    const ex = createStageExecutor({
      workspaceDir,
      legacy: fakeExec(),
      snapshot: openrouterSnapshot,
      auth: openrouterAuth(),
      allowRepositoryWrites: true,
      startMeter: async () => ({
        settingsProblem: () => null, refused: () => false, baseUrl: "http://127.0.0.1:39999/api/v1",
        calls: () => [{ generationId: "gen-a", costUsd: highPrecision }, { generationId: "gen-b", costUsd: highPrecision }],
        providerUse: () => [],
        close: async () => {},
      }),
      codexOptions: {
        spawnImpl: completingSpawn,
        sleepImpl: async () => {},
        termWaitMs: 20,
        killWaitMs: 20,
      },
    });
    const result = await ex.invoke({ ...base, agentStage: "implementation" });
    expect(Number.isFinite(result.attribution?.usage?.costUsd)).toBe(true);
    expect(result.attribution?.usage).toMatchObject({ costUsd: 2, costStatus: "reported" });
    expect(collectedInvocations()[0].attribution.usage).toMatchObject({ costUsd: 2, costStatus: "reported" });
    expect(collectedOpenRouterGenerations()).toEqual([{ invocationId: result.attribution!.invocationId, generationIds: ["gen-a", "gen-b"] }]);
    resetJobAccounting();
  });
});

describe("static attribution validation", () => {
  const withImplModel = (model: string): ResolvedAgentSnapshotV1 => ({
    ...snapshot,
    stages: { ...snapshot.stages, implementation: { ...snapshot.stages.implementation, model } },
  });
  const withImplProfileId = (id: string): ResolvedAgentSnapshotV1 => ({
    ...snapshot,
    profiles: { ...snapshot.profiles, implementation: { ...snapshot.profiles.implementation, id } },
  });
  const withSnapshotId = (snapshotId: string): ResolvedAgentSnapshotV1 => ({ ...snapshot, snapshotId });

  it.each([
    ["overlong model", withImplModel("m".repeat(300)), "m".repeat(50)],
    ["credential-shaped model", withImplModel("sk-ant-abcdefghijklmnop0123"), "sk-ant-abcdefghijklmnop0123"],
    ["model with whitespace", withImplModel("bad model\nname"), "bad model"],
    ["invalid profile id", withImplProfileId("profile id with spaces"), "profile id with spaces"],
    ["invalid snapshot id", withSnapshotId("snap\u0000id"), "snap"],
  ])("fails closed before auth or spawn for %s without echoing it", async (_name, bad, leaked) => {
    const auth = fakeAuth();
    const claude = fakeExec();
    const ex = createStageExecutor({ createCodex: () => fakeExec(), workspaceDir: "/tmp", legacy: fakeExec(), snapshot: bad, auth, createClaude: () => claude as never });
    const err = await ex.invoke({ ...base, agentStage: "implementation" }).catch((e) => e);
    expect(err).toBeInstanceOf(AgentStageError);
    expect(String(err.message).length).toBeLessThan(200);
    expect(String(err.message)).not.toContain(leaked);
    expect(err.attribution).toBeUndefined();
    expect(auth.invoke).not.toHaveBeenCalled();
    expect(claude.invoke).not.toHaveBeenCalled();
  });

  it("strips only usage from a valid static projection when usage is unusable", async () => {
    const bad = { ...ok, telemetry: { ...ok.telemetry!, tokensIn: -5 } } as LLMResult;
    const ex = createStageExecutor({ createCodex: () => fakeExec(), workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(), createClaude: () => fakeExec(bad) as never });
    const result = await ex.invoke({ ...base, agentStage: "implementation" });
    expect(result.attribution).toMatchObject({ agent: "claude", model: "claude-impl", profileId: "p-impl", limit: { kind: "max_turns", value: 7 } });
    expect(result.attribution?.usage).toBeNull();
  });

  describe("Claude on OpenRouter cost and metering", () => {
    const withImpl = (agent: "claude" | "codex", provider: "anthropic" | "bedrock" | "openai" | "openrouter", authMode: ResolvedAgentSnapshotV1["profiles"]["implementation"]["authMode"]): ResolvedAgentSnapshotV1 => ({
      ...snapshot,
      stages: { ...snapshot.stages, implementation: { ...snapshot.stages.implementation, agent, provider } },
      profiles: { ...snapshot.profiles, implementation: { ...snapshot.profiles.implementation, agent, provider, authMode } },
    });
    const priced: LLMResult = {
      ...ok,
      telemetry: { outcome: "success", numTurns: 3, durationMs: 42, costUsd: 0.25, tokensIn: 20, tokensOut: 4, cacheReadTokens: 12, cacheCreationTokens: 6 },
    };

    beforeEach(() => resetJobAccounting());
    afterEach(() => resetJobAccounting());

    it("uses the meter's cost for a Claude + OpenRouter call and keeps every other reported field", async () => {
      const ex = createStageExecutor({
        workspaceDir: "/tmp", legacy: fakeExec(), snapshot: withImpl("claude", "openrouter", "openrouter-api-key"),
        auth: fakeAuth(), createClaude: () => fakeExec(priced) as never,
        startMeter: async () => fakeMeter([{ generationId: "gen-a", costUsd: "0.3" }]),
      });
      const result = await ex.invoke({ ...base, agentStage: "implementation" });
      expect(result.attribution?.usage).toMatchObject({ costUsd: 0.3, costStatus: "reported", tokensIn: 20, tokensOut: 4, availability: "complete" });
      expect(collectedInvocations()[0].attribution.usage).toMatchObject({ costUsd: 0.3, costStatus: "reported", tokensIn: 20, tokensOut: 4 });
      expect(collectedInvocations()[0]).toMatchObject({ cacheReadTokens: 12, cacheCreationTokens: 6 });
      expect(result.telemetry).toMatchObject({ costUsd: 0.3, tokensIn: 20, tokensOut: 4, cacheReadTokens: 12, cacheCreationTokens: 6, outcome: "success", numTurns: 3, durationMs: 42 });
      // The executor's own object is not mutated.
      expect(priced.telemetry?.costUsd).toBe(0.25);
    });

    // The context size comes from the model settings, keyed by the exact model id of the call.
    const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1017";
    const KIMI = "moonshotai/kimi-k3.1-pro";
    const selectedEnv = { PATH: "/bin", ANTHROPIC_API_KEY: "synthetic-selected-key-0000" };
    const withModel = (snap: ResolvedAgentSnapshotV1, model: string): ResolvedAgentSnapshotV1 => ({
      ...snap,
      stages: { ...snap.stages, implementation: { ...snap.stages.implementation, model } },
    });

    /** The env the Claude child receives, the model it was invoked with, and the reported attribution. */
    async function claudeChild(
      snap: ResolvedAgentSnapshotV1,
      startMeter?: () => Promise<ReturnType<typeof fakeMeter>>,
      modelSettings?: ModelSettings,
    ) {
      const claude = fakeExec();
      const ex = createStageExecutor({
        workspaceDir: "/tmp", legacy: fakeExec(), snapshot: snap, auth: fakeAuth(), createClaude: () => claude as never,
        ...(startMeter ? { startMeter } : {}),
        ...(modelSettings ? { modelSettings } : {}),
      });
      const result = await ex.invoke({ ...base, agentStage: "implementation" });
      const [params, options] = claude.invoke.mock.calls[0] as unknown as [InvokeParams, { env: Record<string, string> }];
      return { env: options.env, model: params.model, attributionModel: result.attribution?.model };
    }

    describe("saved Claude environment", () => {
      for (const provider of ["anthropic", "bedrock", "openrouter"] as const) {
        for (const stage of ["planning", "implementation", "review"] as const) {
          it(`applies env on ${provider} ${stage} and preserves runner overrides`, async () => {
            // A/B selection arrives in the resolved snapshot; the original model has a different entry.
            const model = "ab-selected-model";
            const authMode = provider === "anthropic" ? "anthropic-api-key" : provider === "bedrock" ? "bedrock" : "openrouter-api-key";
            const snap: ResolvedAgentSnapshotV1 = {
              ...snapshot,
              stages: { ...snapshot.stages, [stage]: { ...snapshot.stages[stage], agent: "claude", provider, model } },
              profiles: { ...snapshot.profiles, [stage]: { ...snapshot.profiles[stage], agent: "claude", provider, authMode } },
            };
            const claude = fakeExec();
            const ex = createStageExecutor({
              workspaceDir: "/tmp", legacy: fakeExec(), snapshot: snap, auth: fakeAuth(),
              createClaude: () => claude as never, startMeter: async () => fakeMeter(),
              // Deliberately unchecked conflicts exercise the runner's defensive precedence.
              modelSettings: {
                [snapshot.stages[stage].model]: { env: { CLAUDE_CODE_EFFORT_LEVEL: "high" } },
                [model]: { contextTokens: 123456, env: {
                  CLAUDE_CODE_EFFORT_LEVEL: "low", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1",
                  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "0",
                } },
              },
            });
            await ex.invoke({ ...base, agentStage: stage });
            const [, options] = claude.invoke.mock.calls[0] as unknown as [InvokeParams, { env: Record<string, string> }];
            expect(options.env).toMatchObject({ CLAUDE_CODE_EFFORT_LEVEL: "low", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "123456" });
            if (stage === "review") expect(options.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe("1");
          });
        }
      }
      it("adds no effort variable when the selected entry has no env", async () => {
        const { env } = await claudeChild(snapshot, undefined, { "claude-impl": { contextTokens: 123456 } });
        expect(env).not.toHaveProperty("CLAUDE_CODE_EFFORT_LEVEL");
      });
    });

    it.each(["openrouter", "anthropic"] as const)("gives Claude Code the selected model's context size on %s", async (provider) => {
      const { env, model, attributionModel } = await claudeChild(
        withModel(withImpl("claude", provider, provider === "openrouter" ? "openrouter-api-key" : "anthropic-api-key"), KIMI),
        provider === "openrouter" ? async () => fakeMeter([{ generationId: "gen-a", costUsd: "0.3" }]) : undefined,
        { [KIMI]: { contextTokens: 1_000_000 } },
      );
      expect(env).toEqual({
        ...selectedEnv,
        ...(provider === "openrouter" ? { ANTHROPIC_BASE_URL: "http://127.0.0.1:39999/api", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" } : {}),
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000",
      });
      // The model name is the key for attribution, prices and the A/B test: it must not change.
      expect(model).toBe(KIMI);
      expect(attributionModel).toBe(KIMI);
    });

    it("keeps the context size when the meter cannot start and the entry has no body", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { env, model } = await claudeChild(
        withModel(withImpl("claude", "openrouter", "openrouter-api-key"), DEEPSEEK),
        async () => { throw new Error("meter unavailable"); },
        { [DEEPSEEK]: { contextTokens: 1_000_000 } },
      );
      expect(env).toEqual({ ...selectedEnv, CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000" });
      expect(model).toBe(DEEPSEEK);
      expect(warn).toHaveBeenCalledWith("[codex] OpenRouter meter could not start; sending calls straight to OpenRouter");
    });

    it("sets no context override for a model with no entry", async () => {
      const { env } = await claudeChild(
        withModel(withImpl("claude", "openrouter", "openrouter-api-key"), "deepseek/deepseek-v4.2"),
        async () => fakeMeter(),
        { [DEEPSEEK]: { contextTokens: 1_000_000 } },
      );
      expect(env).toEqual({
        ...selectedEnv,
        ANTHROPIC_BASE_URL: "http://127.0.0.1:39999/api",
        NO_PROXY: "127.0.0.1",
        no_proxy: "127.0.0.1",
      });
      expect(env).not.toHaveProperty("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    });

    it("ignores an inherited model-settings key", async () => {
      const settings = Object.create({ [KIMI]: { contextTokens: 1_000_000 } }) as ModelSettings;
      const { env } = await claudeChild(
        withModel(withImpl("claude", "anthropic", "anthropic-api-key"), KIMI),
        undefined,
        settings,
      );
      expect(env).toEqual(selectedEnv);
      expect(env).not.toHaveProperty("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    });

    it("uses the fallback model's own entry after an overload", async () => {
      const model = "claude-impl";
      const fallback = "claude-fallback";
      const results: LLMResult[] = [
        { stdout: "overloaded", exitCode: 1, tokensUsed: 0, failure: {
          category: "transient", code: "PROVIDER_OVERLOADED", stage: "implementation",
          attempt: 1, retryable: false, message: "overloaded", evidence: { truncated: false },
        } },
        ok,
      ];
      const claude = { invoke: vi.fn(async (_p: InvokeParams, _o?: { env: Record<string, string> }) => results.shift()!) };
      const ex = createStageExecutor({
        workspaceDir: "/tmp", legacy: fakeExec(), snapshot,
        auth: fakeAuth(), createClaude: () => claude as never,
        fallbackModels: { implementation: fallback },
        modelSettings: { [model]: { contextTokens: 100_000, env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } }, [fallback]: { contextTokens: 200_000, env: { CLAUDE_CODE_EFFORT_LEVEL: "medium" } } },
      });
      await ex.invoke({ ...base, agentStage: "implementation" });
      await ex.invoke({ ...base, agentStage: "implementation" });
      const envs = claude.invoke.mock.calls.map(([, o]) => (o as { env: Record<string, string> }).env);
      expect(envs.map((env) => env.CLAUDE_CODE_MAX_CONTEXT_TOKENS)).toEqual(["100000", "200000"]);
      expect(envs.map((env) => env.CLAUDE_CODE_EFFORT_LEVEL)).toEqual(["low", "medium"]);
    });

    it("ignores contextTokens for Codex, which takes its size from its model catalog", async () => {
      const codex = fakeExec();
      const ex = createStageExecutor({
        workspaceDir: "/tmp", legacy: fakeExec(), snapshot: meteredSnapshot,
        auth: fakeAuth(), createCodex: () => codex,
        modelSettings: { "gpt-impl": { contextTokens: 1_000_000, env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } } },
      });
      await expect(ex.invoke({ ...base, agentStage: "implementation" })).resolves.toBeTruthy();
      expect(codex.invoke).toHaveBeenCalledOnce();
      expect(codex.invoke.mock.calls[0][1]).toBeUndefined();
    });

    describe("saved body parameters", () => {
      const BODY = { provider: { only: ["relace/fp4", "wafer/us"], sort: "price", allow_fallbacks: false } };

      it.each(["claude", "codex"] as const)("starts the OpenRouter meter with only the selected model's body for %s", async (agent) => {
        const startMeter = vi.fn(async (_options?: StartOpenRouterMeterOptions) => fakeMeter());
        const executor = fakeExec();
        const snap = withModel(
          agent === "claude" ? withImpl("claude", "openrouter", "openrouter-api-key") : meteredSnapshot,
          KIMI,
        );
        const ex = createStageExecutor({
          workspaceDir: "/tmp", legacy: fakeExec(), snapshot: snap, auth: fakeAuth(),
          ...(agent === "claude" ? { createClaude: () => executor as never } : { createCodex: () => executor }),
          startMeter,
          modelSettings: { [KIMI]: { body: BODY } },
        });
        await ex.invoke({ ...base, agentStage: "implementation" });
        // Exactly the selected model and its body, plus the existing session id.
        expect(startMeter.mock.calls[0][0]).toEqual({ sessionId: expect.stringMatching(/^[0-9a-f-]{36}$/), routerMetadata: true, dropToolResultErrors: true, addBody: { [KIMI]: BODY } });
        expect(executor.invoke).toHaveBeenCalledOnce();
      });

      it.each([
        { label: "Codex recovery", error: new CodexRecoveryRequiredError("child_not_terminated") },
        { label: "agent recovery", error: new AgentRecoveryRequiredError("child_possibly_live", "profile") },
        { label: "possibly live child", error: Object.assign(new Error("child live"), { possiblyLive: true }) },
        { label: "uncertain checkpoint", error: Object.assign(new Error("uncertain"), { category: "checkpoint_uncertain" }) },
        { label: "rejected checkpoint", error: Object.assign(new Error("rejected"), { category: "checkpoint_rejected" }) },
      ])("preserves $label when the meter also refused a request", async ({ error }) => {
        const upstream = http.createServer((_req, res) => res.end("{}"));
        await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
        const address = upstream.address() as import("node:net").AddressInfo;
        try {
          const child = { invoke: vi.fn(async (params: InvokeParams) => {
            const response = await fetch(`${params.openrouterBaseUrl}/chat/completions`, { method: "POST", body: "[]" });
            await response.text();
            throw error;
          }) };
          const ex = createStageExecutor({
            workspaceDir: "/tmp", legacy: fakeExec(), snapshot: withModel(meteredSnapshot, KIMI),
            auth: fakeAuth(), createCodex: () => child,
            startMeter: options => startOpenRouterMeter({ ...options, upstream: `http://127.0.0.1:${address.port}` }),
            modelSettings: { [KIMI]: { body: BODY } },
          });
          await expect(ex.invoke({ ...base, agentStage: "implementation" })).rejects.toBe(error);
          expect(error).toHaveProperty("settingsProblem", "refused.not_json_object");
          expect(child.invoke).toHaveBeenCalledOnce();
        } finally {
          await new Promise<void>(resolve => upstream.close(() => resolve()));
        }
      });

      it.each([
        ["malformed", "{", {}],
        ["encoded", "{}", { "content-encoding": "gzip" }],
        ["oversized", " ".repeat(16 * 1024 * 1024 + 1), {}],
      ] as const)("surfaces request refusal as a config failure for a %s body", async (_name, body, headers) => {
        let upstreamHits = 0;
        const upstream = http.createServer((_req, res) => { upstreamHits++; res.end("{}"); });
        await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
        const address = upstream.address() as import("node:net").AddressInfo;
        try {
          // Cover both child failure forms: a returned provider error and a thrown one.
          for (const thrown of [false, true]) {
            const child = {
              invoke: async (params: InvokeParams) => {
                const response = await fetch(`${params.openrouterBaseUrl}/chat/completions`, {
                  method: "POST", body, headers,
                });
                expect(response.status).toBe(400);
                await response.text();
                const failure = { category: "config" as const, code: "PROVIDER_CONFIG", stage: "implementation", attempt: 1, retryable: false, message: "invalid_request_error", evidence: { truncated: false } };
                if (thrown) throw Object.assign(new Error("provider error"), { failure });
                return { ...ok, exitCode: 1, failure };
              },
            };
            const ex = createStageExecutor({
              workspaceDir: "/tmp", legacy: fakeExec(), snapshot: withModel(meteredSnapshot, KIMI), auth: fakeAuth(),
              createCodex: () => child,
              modelSettings: { [KIMI]: { body: BODY } },
              startMeter: options => startOpenRouterMeter({ ...options, upstream: `http://127.0.0.1:${address.port}/api/v1` }),
            });
            await expect(ex.invoke({ ...base, agentStage: "implementation" })).rejects.toMatchObject({
              code: "MODEL_SETTINGS_NOT_APPLIED",
              message: `model settings could not be applied to this request: refused.${_name === "encoded" ? "content_encoding" : _name === "oversized" ? "too_large" : "not_json_object"}`,
              failure: { category: "config", code: "MODEL_SETTINGS_NOT_APPLIED", stage: "implementation", retryable: false },
            });
            expect(upstreamHits).toBe(0);
          }
        } finally {
          await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
        }
      });

      it("carries an upstream 400 on a returned failure", async () => {
        const upstream = http.createServer((_req, res) => { res.statusCode = 400; res.end("{}"); });
        await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
        const address = upstream.address() as import("node:net").AddressInfo;
        try {
          const child = { invoke: async (params: InvokeParams) => {
            const response = await fetch(`${params.openrouterBaseUrl}/chat/completions`, {
              method: "POST", body: JSON.stringify({ model: KIMI }),
            });
            await response.text();
            return { ...ok, exitCode: 1 };
          } };
          const ex = createStageExecutor({
            workspaceDir: "/tmp", legacy: fakeExec(), snapshot: withModel(meteredSnapshot, KIMI),
            auth: fakeAuth(), createCodex: () => child,
            startMeter: options => startOpenRouterMeter({ ...options, upstream: `http://127.0.0.1:${address.port}` }),
            modelSettings: { [KIMI]: { body: BODY } },
          });
          expect(await ex.invoke({ ...base, agentStage: "implementation" })).toMatchObject({ exitCode: 1, settingsProblem: "upstream.400" });
        } finally {
          await new Promise<void>(resolve => upstream.close(() => resolve()));
        }
      });

      const routes = [
        { agent: "claude", provider: "anthropic", authMode: "anthropic-api-key", upstream: "https://api.anthropic.com" },
        { agent: "claude", provider: "anthropic", authMode: "claude-subscription", upstream: "https://api.anthropic.com" },
        { agent: "codex", provider: "openai", authMode: "openai-api-key", upstream: "https://api.openai.com" },
        { agent: "codex", provider: "openai", authMode: "codex-subscription", upstream: "https://api.openai.com" },
      ] as const;

      it.each(routes)("proxies saved body for $authMode and preserves direct cost", async ({ agent, provider, authMode, upstream }) => {
        const meter = fakeMeter([{ generationId: "gen-direct", costUsd: null }]);
        const startMeter = vi.fn(async (_options?: StartOpenRouterMeterOptions) => meter);
        const executor = fakeExec(priced);
        const ex = createStageExecutor({
          workspaceDir: "/tmp", legacy: fakeExec(), snapshot: withModel(withImpl(agent, provider, authMode), KIMI),
          auth: fakeAuth(), createClaude: () => executor as never, createCodex: () => executor,
          startMeter, modelSettings: { [KIMI]: { body: BODY } }, callDetails: true,
        });
        const result = await ex.invoke({ ...base, agentStage: "implementation" });
        expect(startMeter).toHaveBeenCalledExactlyOnceWith({ upstream, addBody: { [KIMI]: BODY } });
        expect(startMeter.mock.calls[0][0]).not.toHaveProperty("dropToolResultErrors");
        // The direct proxy is not OpenRouter: it never reads or reports provider rows.
        expect(collectedInvocations()[0].details).not.toHaveProperty("providerUse");
        const [call, options] = executor.invoke.mock.calls[0];
        if (agent === "claude") {
          expect(options).toEqual({ env: { ...selectedEnv, ANTHROPIC_BASE_URL: "http://127.0.0.1:39999", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" } });
        } else expect(call.openrouterBaseUrl).toBe("http://127.0.0.1:39999/v1");
        expect(result.telemetry?.costUsd).toBe(0.25);
        expect(collectedOpenRouterGenerations()).toEqual([]);
        expect(meter.calls).not.toHaveBeenCalled();
        expect(meter.providerUse).not.toHaveBeenCalled();
        expect(meter.close).toHaveBeenCalledOnce();
      });

      for (const body of [undefined, {}]) {
        it.each(routes)(`leaves direct $authMode unchanged with ${body ? "empty" : "absent"} body`, async ({ agent, provider, authMode }) => {
          const startMeter = vi.fn(async () => fakeMeter());
          const executor = fakeExec();
          const ex = createStageExecutor({
            workspaceDir: "/tmp", legacy: fakeExec(), snapshot: withModel(withImpl(agent, provider, authMode), KIMI),
            auth: fakeAuth(), createClaude: () => executor as never, createCodex: () => executor,
            startMeter, modelSettings: { [KIMI]: { body } },
          });
          await ex.invoke({ ...base, agentStage: "implementation", openrouterBaseUrl: "http://caller.invalid" });
          expect(startMeter).not.toHaveBeenCalled();
          const [call, options] = executor.invoke.mock.calls[0];
          expect(call).toEqual({ ...base, ...(agent === "codex" ? { maxTurns: undefined } : {}), model: KIMI, invocationTimeoutMs: 2000, agentStage: "implementation" });
          expect(call).not.toHaveProperty("openrouterBaseUrl");
          expect(options).toEqual(agent === "claude" ? { env: selectedEnv } : undefined);
        });
      }

      it.each(routes)("fails before auth or executor when direct $authMode proxy cannot start", async ({ agent, provider, authMode }) => {
        const executor = fakeExec();
        const auth = fakeAuth();
        const ex = createStageExecutor({
          workspaceDir: "/tmp", legacy: fakeExec(), snapshot: withModel(withImpl(agent, provider, authMode), KIMI),
          auth, createClaude: () => executor as never, createCodex: () => executor,
          startMeter: async () => { throw new Error("unavailable"); }, modelSettings: { [KIMI]: { body: BODY } },
        });
        await expect(ex.invoke({ ...base, agentStage: "implementation" })).rejects.toMatchObject({
          code: "MODEL_SETTINGS_NOT_APPLIED", message: "model settings cannot be applied: the proxy did not start",
          failure: { category: "config", code: "MODEL_SETTINGS_NOT_APPLIED", stage: "implementation", retryable: false, message: "model settings cannot be applied: the proxy did not start" },
        });
        expect(auth.invoke).not.toHaveBeenCalled();
        expect(executor.invoke).not.toHaveBeenCalled();
      });

      it("starts no body for an empty body entry", async () => {
        const startMeter = vi.fn(async (_options?: StartOpenRouterMeterOptions) => fakeMeter());
        const ex = createStageExecutor({
          workspaceDir: "/tmp", legacy: fakeExec(),
          snapshot: withModel(withImpl("claude", "openrouter", "openrouter-api-key"), KIMI),
          auth: fakeAuth(), createClaude: () => fakeExec() as never, startMeter,
          modelSettings: { [KIMI]: { body: {} } },
        });
        await ex.invoke({ ...base, agentStage: "implementation" });
        expect(startMeter).toHaveBeenCalledOnce();
        expect(startMeter.mock.calls[0][0]).not.toHaveProperty("addBody");
        expect(startMeter.mock.calls[0][0]).toHaveProperty("dropToolResultErrors", true);
      });

      it("throws MODEL_SETTINGS_NOT_APPLIED and starts no model process when the meter cannot start with a body", async () => {
        const claude = fakeExec();
        const auth = fakeAuth();
        const ex = createStageExecutor({
          workspaceDir: "/tmp", legacy: fakeExec(),
          snapshot: withModel(withImpl("claude", "openrouter", "openrouter-api-key"), KIMI),
          auth, createClaude: () => claude as never,
          startMeter: async () => { throw new Error("meter unavailable"); },
          modelSettings: { [KIMI]: { body: BODY } },
        });
        const err = await ex.invoke({ ...base, agentStage: "implementation" }).catch((e) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err.code).toBe("MODEL_SETTINGS_NOT_APPLIED");
        const expected = {
          category: "config", code: "MODEL_SETTINGS_NOT_APPLIED", stage: "implementation", attempt: 1,
          retryable: false, message: "model settings cannot be applied: the OpenRouter meter did not start",
          evidence: { truncated: false },
        };
        expect(err.failure).toEqual(expected);
        // Implementation and review take the code from the attached record, not the message.
        expect(classifyThrown(err, { stage: "implementation", attempt: 1 })).toEqual(expected);
        expect(claude.invoke).not.toHaveBeenCalled();
        expect(auth.invoke).not.toHaveBeenCalled();
      });

      it("refuses a saved body on Bedrock without starting a model process", async () => {
        const claude = fakeExec();
        const auth = fakeAuth();
        const ex = createStageExecutor({
          workspaceDir: "/tmp", legacy: fakeExec(),
          snapshot: withModel(withImpl("claude", "bedrock", "bedrock"), KIMI),
          auth, createClaude: () => claude as never,
          modelSettings: { [KIMI]: { body: BODY } },
        });
        const err = await ex.invoke({ ...base, agentStage: "implementation" }).catch((e) => e);
        const message = "model settings cannot be applied: provider bedrock is not supported";
        expect(err.code).toBe("MODEL_SETTINGS_NOT_APPLIED");
        expect(err.message).toBe(message);
        expect(err.failure).toMatchObject({ category: "config", code: "MODEL_SETTINGS_NOT_APPLIED", stage: "implementation", retryable: false, message });
        expect(claude.invoke).not.toHaveBeenCalled();
        expect(auth.invoke).not.toHaveBeenCalled();
      });
    });

    it("keeps the reported cost for a Claude + Anthropic invocation", async () => {
      const ex = createStageExecutor({
        workspaceDir: "/tmp", legacy: fakeExec(), snapshot: withImpl("claude", "anthropic", "anthropic-api-key"),
        auth: fakeAuth(), createClaude: () => fakeExec(priced) as never,
      });
      const result = await ex.invoke({ ...base, agentStage: "implementation" });
      expect(result.attribution?.usage).toMatchObject({ costUsd: 0.25, costStatus: "reported" });
      expect(collectedInvocations()[0].attribution.usage).toMatchObject({ costUsd: 0.25, costStatus: "reported" });
      expect(result.telemetry?.costUsd).toBe(0.25);
    });

    it("keeps the reported cost for a Claude + Bedrock invocation", async () => {
      const ex = createStageExecutor({
        workspaceDir: "/tmp", legacy: fakeExec(), snapshot: withImpl("claude", "bedrock", "bedrock"),
        auth: fakeAuth(), createClaude: () => fakeExec(priced) as never,
      });
      const result = await ex.invoke({ ...base, agentStage: "implementation" });
      expect(result.attribution?.usage).toMatchObject({ costUsd: 0.25, costStatus: "reported" });
      expect(result.telemetry?.costUsd).toBe(0.25);
    });

    it("keeps the metered cost for a Codex + OpenRouter invocation", async () => {
      const ex = createStageExecutor({
        workspaceDir: "/tmp", legacy: fakeExec(), snapshot: withImpl("codex", "openrouter", "openrouter-api-key"),
        auth: fakeAuth(), createCodex: () => fakeExec(priced), startMeter: async () => fakeMeter([{ generationId: "gen-a", costUsd: "0.25" }]),
      });
      const result = await ex.invoke({ ...base, agentStage: "implementation" });
      expect(result.attribution?.usage).toMatchObject({ costUsd: 0.25, costStatus: "reported" });
      expect(result.telemetry?.costUsd).toBe(0.25);
    });

    it("reports null cost for a thrown Claude + OpenRouter error when the meter saw no call", async () => {
      const error = Object.assign(new Error("boom"), { telemetry: { ...priced.telemetry! } });
      const ex = createStageExecutor({
        workspaceDir: "/tmp", legacy: fakeExec(), snapshot: withImpl("claude", "openrouter", "openrouter-api-key"),
        auth: fakeAuth(), createClaude: () => fakeExec(error) as never, startMeter: async () => fakeMeter(),
      });
      const err = await ex.invoke({ ...base, agentStage: "implementation" }).catch((e) => e);
      expect(err).toBe(error);
      expect(err.telemetry).toMatchObject({ costUsd: null, tokensIn: 20, tokensOut: 4, cacheReadTokens: 12, outcome: "success" });
      expect(err.attribution.usage).toMatchObject({ costUsd: null, costStatus: "unavailable", tokensIn: 20, tokensOut: 4 });
      expect(collectedInvocations()[0].attribution.usage).toMatchObject({ costUsd: null, costStatus: "unavailable" });
      expect(collectedInvocations()[0]).toMatchObject({ cacheReadTokens: 12 });
    });

    it("uses the invocation's own selection for the cost rule before an account fallback changes providers", async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const failure = { category: "auth" as const, code: "ACCOUNT_USAGE_LIMIT", stage: "implement", attempt: 1, retryable: false, message: "limit", evidence: { truncated: false } };
      const fallback = { accountProfileId: "B", profileRevision: 1, agent: "claude" as const, provider: "anthropic" as const, authMode: "anthropic-api-key" as const, model: "claude-next" };
      const primary = withImpl("claude", "openrouter", "openrouter-api-key");
      const claude = { invoke: vi.fn(async () => ({ ...priced, failure })) };
      const ex = createStageExecutor({
        workspaceDir: "/tmp", legacy: fakeExec(), snapshot: primary, auth: fakeAuth(), accountFallbacks: { implementation: [fallback] }, createClaude: () => claude as never,
        startMeter: async () => fakeMeter(),
      });
      const params = { ...base, agentStage: "implementation" as const };
      const first = await ex.invoke(params);
      expect(first.attribution?.usage).toMatchObject({ costUsd: null, costStatus: "unavailable" });
      expect(collectedInvocations()[0].attribution.usage).toMatchObject({ costUsd: null, costStatus: "unavailable" });

      const second = await ex.invoke(params);
      expect(second.attribution).toMatchObject({ profileId: "B", agent: "claude", provider: "anthropic" });
      expect(second.attribution?.usage).toMatchObject({ costUsd: 0.25, costStatus: "reported" });
      expect(second.telemetry?.costUsd).toBe(0.25);
      expect(collectedInvocations()[1].attribution.usage).toMatchObject({ costUsd: 0.25, costStatus: "reported" });
    });

    it("keeps null cost on a thrown failure that rotates providers, then reports the fallback's cost", async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const failure = { category: "auth" as const, code: "ACCOUNT_USAGE_LIMIT", stage: "implement", attempt: 1, retryable: false, message: "limit", evidence: { truncated: false } };
      const fallback = { accountProfileId: "B", profileRevision: 1, agent: "claude" as const, provider: "anthropic" as const, authMode: "anthropic-api-key" as const, model: "claude-next" };
      const primary = withImpl("claude", "openrouter", "openrouter-api-key");
      const error = Object.assign(new Error("boom"), { failure, telemetry: { ...priced.telemetry! } });
      const claude = { invoke: vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(priced) };
      const ex = createStageExecutor({
        workspaceDir: "/tmp", legacy: fakeExec(), snapshot: primary, auth: fakeAuth(), accountFallbacks: { implementation: [fallback] }, createClaude: () => claude as never,
        startMeter: async () => fakeMeter(),
      });
      const params = { ...base, agentStage: "implementation" as const };

      const err = await ex.invoke(params).catch((e) => e);
      expect(err).toBe(error);
      expect(err.failure?.accountFallback).toEqual({ stage: "implementation", from: "p-impl", to: "B" });
      expect(err.telemetry).toMatchObject({ costUsd: null, tokensIn: 20, tokensOut: 4, cacheReadTokens: 12 });
      expect(err.attribution).toMatchObject({ profileId: "p-impl", provider: "openrouter" });
      expect(err.attribution.usage).toMatchObject({ costUsd: null, costStatus: "unavailable", tokensIn: 20, tokensOut: 4 });
      expect(collectedInvocations()[0].attribution).toMatchObject({ profileId: "p-impl", provider: "openrouter" });
      expect(collectedInvocations()[0].attribution.usage).toMatchObject({ costUsd: null, costStatus: "unavailable" });
      expect(collectedInvocations()[0]).toMatchObject({ cacheReadTokens: 12 });

      const second = await ex.invoke(params);
      expect(second.attribution).toMatchObject({ profileId: "B", provider: "anthropic" });
      expect(second.attribution?.usage).toMatchObject({ costUsd: 0.25, costStatus: "reported" });
      expect(second.telemetry?.costUsd).toBe(0.25);
      expect(collectedInvocations()[1].attribution.usage).toMatchObject({ costUsd: 0.25, costStatus: "reported" });
    });
  });
});

describe("held profiles across stages", () => {
  beforeEach(() => resetJobAccounting());
  afterEach(() => resetJobAccounting());

  /** A Claude child that never exits and cannot be killed: death stays unproven. */
  function liveChildSpawn() {
    return vi.fn(() => {
      const mk = () => Object.assign(new EventEmitter(), { destroy: () => {} });
      const proc = Object.assign(new EventEmitter(), { stdout: mk(), stderr: mk(), stdin: Object.assign(new PassThrough(), { destroy: () => {} }), kill: () => true, unref: () => {} });
      return proc as unknown as ChildProcessWithoutNullStreams;
    });
  }

  /** Pending-callback auth: records whether the callback ever settled and when a checkpoint would run. */
  function pendingAuth() {
    const events: string[] = [];
    const invoke = vi.fn(async <T>(profileId: string, run: (i: ModelInvocation) => Promise<T>): Promise<T> => {
      events.push(`invoke:${profileId}`);
      try {
        return await run({ env: { PATH: "/bin", ANTHROPIC_API_KEY: "synthetic-selected-key-0000" }, strippedKeys: [] });
      } finally {
        events.push("checkpoint");
      }
    });
    return { invoke, events } as unknown as Pick<ModelAuthClient, "invoke"> & { invoke: typeof invoke; events: string[] };
  }

  it("keeps the Claude auth callback pending for a possibly-live child and refuses every later Claude call", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const spawnMock = liveChildSpawn();
    const claude = new ClaudeCliExecutor("/tmp", "summary", true, spawnMock as unknown as typeof spawn, undefined, undefined, () => 0, { termWaitMs: 10, killWaitMs: 10 });
    const auth = pendingAuth();
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth, createClaude: () => claude, createCodex: () => fakeExec() });
    const err = await ex.invoke({ ...base, agentStage: "implementation", invocationTimeoutMs: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(AgentRecoveryRequiredError);
    expect(err.reason).toBe("child_possibly_live");
    expect(err.attribution).toMatchObject({ outcome: "error", agent: "claude" });
    // No checkpoint, release or reuse: the callback is still pending.
    await new Promise((r) => setTimeout(r, 30));
    expect(auth.events).toEqual(["invoke:p-impl"]);
    // The profile and the workspace's Claude child are held for every stage.
    const again = await ex.invoke({ ...base, agentStage: "implementation" }).catch((e) => e);
    expect(again).toBeInstanceOf(AgentRecoveryRequiredError);
    expect(auth.invoke).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("closes the meter for a possibly-live Claude child on OpenRouter and refuses every later Claude call", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const spawnMock = liveChildSpawn();
    const claude = new ClaudeCliExecutor("/tmp", "summary", true, spawnMock as unknown as typeof spawn, undefined, undefined, () => 0, { termWaitMs: 10, killWaitMs: 10 });
    const auth = pendingAuth();
    const meter = fakeMeter();
    const startMeter = vi.fn(async () => meter);
    const selected: ResolvedAgentSnapshotV1 = {
      ...meteredSnapshot,
      stages: { ...meteredSnapshot.stages, implementation: { ...meteredSnapshot.stages.implementation, agent: "claude", invocationTimeoutMs: 1 } },
      profiles: { ...meteredSnapshot.profiles, implementation: { ...meteredSnapshot.profiles.implementation, agent: "claude" } },
    };
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: selected, auth, createClaude: () => claude, createCodex: () => fakeExec(), startMeter });
    const err = await ex.invoke({ ...base, agentStage: "implementation" }).catch((e) => e);
    expect(err).toBeInstanceOf(AgentRecoveryRequiredError);
    expect(err.reason).toBe("child_possibly_live");
    expect(meter.close).toHaveBeenCalledOnce();
    // The hold precedes meter startup, so the second call cannot open another meter.
    const again = await ex.invoke({ ...base, agentStage: "implementation" }).catch((e) => e);
    expect(again).toBeInstanceOf(AgentRecoveryRequiredError);
    expect(startMeter).toHaveBeenCalledOnce();
  });

  it("holds a shared Codex profile for every stage that selects it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const shared: ResolvedAgentSnapshotV1 = {
      ...snapshot,
      stages: { ...snapshot.stages, implementation: { ...snapshot.stages.review } },
      profiles: { ...snapshot.profiles, implementation: { ...snapshot.profiles.review } },
    };
    const held = new CodexRecoveryRequiredError("child_not_terminated");
    const review = fakeExec(held);
    const auth = pendingAuth();
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: shared, auth, createClaude: () => ({ invoke: vi.fn() }), createCodex: () => review });
    // Implementation shares review's profile, so the hold applies to it too.
    const first = await ex.invoke({ ...base, agentStage: "review" }).catch((e) => e);
    expect(first).toBe(held);
    const second = await ex.invoke({ ...base, agentStage: "implementation" }).catch((e) => e);
    expect(second).toBeInstanceOf(CodexRecoveryRequiredError);
    expect(second.reason).toBe("held");
    expect(review.invoke).toHaveBeenCalledTimes(1);
    // Only the call that reached the executor is a model call; the hold rejection is not accounted.
    expect(collectedInvocations()).toHaveLength(1);
  });

  it("holds a Claude profile after an uncertain checkpoint", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const auth = { invoke: vi.fn(async () => { throw Object.assign(new Error("uncertain"), { category: "checkpoint_uncertain" }); }) } as unknown as Pick<ModelAuthClient, "invoke"> & { invoke: ReturnType<typeof vi.fn> };
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth, createClaude: () => ({ invoke: vi.fn() }), createCodex: () => fakeExec() });
    await ex.invoke({ ...base, agentStage: "implementation" }).catch(() => {});
    const again = await ex.invoke({ ...base, agentStage: "implementation" }).catch((e) => e);
    expect(again).toBeInstanceOf(AgentRecoveryRequiredError);
    expect(auth.invoke).toHaveBeenCalledTimes(1);
  });
});

describe("OpenRouter run session id (AII-2159)", () => {
  const codexSnapshot = (): ResolvedAgentSnapshotV1 => ({
    ...snapshot,
    stages: {
      planning: { ...snapshot.stages.planning, agent: "codex", provider: "openai", accountProfileId: "p-plan" },
      implementation: { ...snapshot.stages.implementation, agent: "codex", provider: "openai", accountProfileId: "p-impl" },
      review: { ...snapshot.stages.review, agent: "codex", provider: "openai", accountProfileId: "p-rev" },
    },
  });
  const idsFor = async (): Promise<string[]> => {
    codexCtorOptions.length = 0;
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot: codexSnapshot(), auth: fakeAuth(),
      codexOptions: { spawnImpl: (() => { throw Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }); }) as typeof spawn },
    });
    for (const agentStage of ["planning", "review", "implementation"] as const) {
      await ex.invoke({ ...base, agentStage }).catch(() => undefined);
    }
    return codexCtorOptions.map((o) => String(o.openrouterSessionId));
  };

  it("gives every stage and profile executor of one run the same non-secret identifier", async () => {
    const ids = await idsFor();
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[0].length).toBeLessThanOrEqual(256);
    expect(ids[0]).not.toMatch(/key|token|secret|sk-/i);
  });

  it("gives separate runs different identifiers", async () => {
    const [a] = await idsFor();
    const [b] = await idsFor();
    expect(a).not.toBe(b);
  });

  it("honours a run-scoped identifier so separately built stage executors share it", async () => {
    codexCtorOptions.length = 0;
    const build = (id: string) => createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot: codexSnapshot(), auth: fakeAuth(), openrouterSessionId: id,
      codexOptions: { spawnImpl: (() => { throw Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }); }) as typeof spawn },
    });
    const runId = "run-scoped-22222222-2222-4222-8222-222222222222";
    for (const ex of [build(runId), build(runId)]) {
      for (const agentStage of ["planning", "implementation", "review"] as const) {
        await ex.invoke({ ...base, agentStage }).catch(() => undefined);
      }
    }
    expect(codexCtorOptions.map((o) => o.openrouterSessionId)).toEqual(Array(6).fill(runId));
  });
});

describe("trustedSkillsDir wiring", () => {
  let workspaceDir: string;
  beforeEach(() => {
    workspaceDir = codexWorld();
  });

  // Each stage's executor is built on its first call; the call itself then fails as it would with no codex binary installed.
  const missingCodex: typeof spawn = () => {
    throw Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
  };

  it("is passed to the planning and review Codex executors, not implementation", async () => {
    codexCtorOptions.length = 0;
    const allCodex: ResolvedAgentSnapshotV1 = {
      ...snapshot,
      stages: { ...snapshot.stages, planning: { ...snapshot.stages.review }, implementation: { ...snapshot.stages.review } },
      profiles: { ...snapshot.profiles, planning: { ...snapshot.profiles.review }, implementation: { ...snapshot.profiles.review } },
    };
    const ex = createStageExecutor({ workspaceDir, legacy: fakeExec(), snapshot: allCodex, auth: fakeAuth(), codexOptions: { spawnImpl: missingCodex } });
    for (const agentStage of ["planning", "review", "implementation"] as const) {
      await ex.invoke({ ...base, agentStage }).catch(() => undefined);
    }
    expect(codexCtorOptions).toHaveLength(3);
    expect(codexCtorOptions[0].trustedSkillsDir).toBe(join(homedir(), CODEX_SKILLS_SUBDIR));
    expect(codexCtorOptions[1].trustedSkillsDir).toBe(join(homedir(), CODEX_SKILLS_SUBDIR));
    expect(codexCtorOptions[2].trustedSkillsDir).toBeUndefined();
  });

  it("partitions executors per stage: each gets only its own driver policy, implementation none", async () => {
    codexCtorOptions.length = 0;
    const sameProfile: ResolvedAgentSnapshotV1 = {
      ...snapshot,
      stages: { ...snapshot.stages, planning: { ...snapshot.stages.review }, implementation: { ...snapshot.stages.review } },
      profiles: { ...snapshot.profiles, planning: { ...snapshot.profiles.review }, implementation: { ...snapshot.profiles.review } },
    };
    const ex = createStageExecutor({
      workspaceDir, legacy: fakeExec(), snapshot: sameProfile, auth: fakeAuth(), implementationFullAccess: true, codexOptions: { spawnImpl: missingCodex },
    });
    for (const agentStage of ["planning", "review", "implementation", "review"] as const) {
      await ex.invoke({ ...base, agentStage }).catch(() => undefined);
    }
    expect(codexCtorOptions).toHaveLength(3);
    expect(codexCtorOptions.map((o) => (o as { protocolDriver?: { policy?: string } }).protocolDriver?.policy)).toEqual(["planning", "review", undefined]);
    expect(codexCtorOptions.map((o) => o.implementationFullAccess)).toEqual([undefined, undefined, true]);
  });
});

describe("capacity fallback", () => {
  it.each([false, true])("switches persistently after settled/thrown failure (thrown=%s)", async (thrown) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const failure = { category: "transient" as const, code: "PROVIDER_OVERLOADED", stage: "implementation", attempt: 3, retryable: false, message: "capacity", evidence: { truncated: false } };
    const primary = { ...ok, failure, exitCode: 1 };
    const ex = fakeExec();
    if (thrown) ex.invoke.mockRejectedValueOnce(Object.assign(new Error("capacity"), { failure }));
    else ex.invoke.mockResolvedValueOnce(primary);
    const auth = fakeAuth();
    const executor = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth, fallbackModels: { implementation: "claude-fallback" }, createClaude: () => ex, createCodex: () => fakeExec() });
    const params = { ...base, agentStage: "implementation" as const };
    if (thrown) await expect(executor.invoke(params)).rejects.toMatchObject({ failure: { modelFallback: { from: "claude-impl", to: "claude-fallback" } }, attribution: { model: "claude-impl" } });
    else expect(await executor.invoke(params)).toMatchObject({ failure: { modelFallback: { stage: "implementation" } }, attribution: { model: "claude-impl" } });
    for (let i = 0; i < 2; i++) expect((await executor.invoke(params)).attribution).toMatchObject({ model: "claude-fallback", profileId: "p-impl", agent: "claude", provider: "anthropic" });
    expect(ex.invoke.mock.calls[1][0]).toMatchObject({ model: "claude-fallback", invocationTimeoutMs: 2000 });
    expect((await executor.invoke({ ...base, agentStage: "review" })).attribution?.model).toBe("gpt-rev");
    expect(auth.invoke.mock.calls.every(c => c[0] === "p-impl")).toBe(true);
    expect(log).toHaveBeenCalledExactlyOnceWith("[model-fallback] stage=implementation from=claude-impl to=claude-fallback after=PROVIDER_OVERLOADED");
  });
  it("does not switch or grant a retry marker when the fallback equals the primary", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const failure = { category: "transient" as const, code: "PROVIDER_OVERLOADED", stage: "implementation", attempt: 3, retryable: false, message: "capacity", evidence: { truncated: false } };
    const ex = fakeExec({ ...ok, exitCode: 1, failure });
    const executor = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(), fallbackModels: { implementation: "claude-impl" }, createClaude: () => ex });
    for (let i = 0; i < 2; i++) {
      const result = await executor.invoke({ ...base, agentStage: "implementation" });
      expect(result.failure).toEqual(failure);
      expect(result.failure?.modelFallback).toBeUndefined();
      expect(result.attribution?.model).toBe("claude-impl");
      expect(ex.invoke.mock.calls[i][0].model).toBe("claude-impl");
    }
    expect(log).not.toHaveBeenCalled();
  });
  it.each(["PROVIDER_RATE_LIMITED", "AUTH_INVALID", "CONFIG_INVALID", "PROCESS_CRASH", "PROVIDER_OVERLOADED"])("does not switch without an eligible fallback: %s", async code => {
    const ex = fakeExec({ ...ok, failure: { category: "crash", code, stage: "implementation", attempt: 1, retryable: false, message: "failed", evidence: { truncated: false } } });
    const executor = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(), fallbackModels: code === "PROVIDER_OVERLOADED" ? {} : { implementation: "claude-fallback" }, createClaude: () => ex });
    for (let i = 0; i < 2; i++) expect(await executor.invoke({ ...base, agentStage: "implementation" })).toMatchObject({ failure: { code }, attribution: { model: "claude-impl" } });
  });
});

describe("account fallback", () => {
  const B = { accountProfileId: "B", profileRevision: 2, agent: "claude" as const, provider: "anthropic" as const, authMode: "anthropic-api-key" as const, model: "claude-next" };
  const C = { ...B, accountProfileId: "C" };
  it.each([
    [undefined, ["A"], "ACCOUNT_USAGE_LIMIT", { kind: "exhausted", profiles: ["A"] }],
    [[B, C], ["A"], "ACCOUNT_USAGE_LIMIT", { kind: "switch", to: B }],
    [[B, C], ["A", "B"], "ACCOUNT_USAGE_LIMIT", { kind: "switch", to: C }],
    [[B, C], ["A", "B", "C"], "ACCOUNT_USAGE_LIMIT", { kind: "exhausted", profiles: ["A", "B", "C"] }],
    ...["PROVIDER_AUTH", "PROVIDER_CONFIG"].map(code => [[B, C], ["A"], code, { kind: "switch", to: B }] as const),
    ...["PROVIDER_RATE_LIMITED", "PROVIDER_TRANSPORT", "MODEL_AUTH_PROFILE_NOT_ALLOWED", "UNKNOWN", "GIT_ERROR", "SENSITIVE_FILES_BLOCKED"].map(code => [[B, C], ["A"], code, { kind: "none" }] as const),
    [[B, C], ["A", "B"], "AUTH_INVALID", { kind: "none" }],
    [[B, C], ["A"], "PROVIDER_OVERLOADED", { kind: "none" }],
    [[B, C], ["A"], "PROCESS_CRASH", { kind: "none" }],
  ] as const)("decides %j with used=%j and code=%s", (fallbacks, used, code, expected) => {
    expect(nextAccount(fallbacks, new Set(used), { code })).toEqual(expected);
  });

  it("does not rotate for an absent failure or max_turns", () => {
    expect(nextAccount([B], new Set(["A"]))).toEqual({ kind: "none" });
    const failure = classifyLlmResult({ ...ok, telemetry: { outcome: "max_turns" } as LLMResult["telemetry"] },
      { stage: "implement", attempt: 1, expectsStructuredOutput: false });
    expect(nextAccount([B], new Set(["A"]), failure)).toEqual({ kind: "none" });
  });

  it("reports the last code after mixed account failures", async () => {
    const claude = fakeExec();
    const failure = (code: string, message: string) => ({ category: "auth" as const, code,
      message, stage: "implement", attempt: 1, retryable: false, evidence: { truncated: false } });
    claude.invoke.mockResolvedValueOnce({ ...ok, failure: failure("ACCOUNT_USAGE_LIMIT", "limit") })
      .mockResolvedValueOnce({ ...ok, failure: failure("PROVIDER_CONFIG", "unknown model") });
    const executor = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot,
      auth: fakeAuth(), accountFallbacks: { implementation: [B] }, createClaude: () => claude });
    await executor.invoke({ ...base, agentStage: "implementation" });
    expect((await executor.invoke({ ...base, agentStage: "implementation" })).failure)
      .toMatchObject({ code: "PROVIDER_CONFIG", message: "unknown model" });
  });

  it.each([true, false])("preserves executor-produced exhaustion evidence (fallback list: %s)", async withFallbacks => {
    const primary = structuredClone(snapshot);
    primary.stages.implementation.accountProfileId = "A";
    primary.profiles.implementation.id = "A";
    const claude = fakeExec();
    claude.invoke.mockImplementation(async () => ({ ...ok, failure: classifyLlmResult({
      ...ok, terminalStatus: { isError: true, subtype: "turn.failed" },
      errorMessage: "You've hit your usage limit.",
    }, { stage: "implement", attempt: 1, expectsStructuredOutput: false }) }));
    const auth = fakeAuth();
    const executor = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: primary,
      auth, accountFallbacks: withFallbacks ? { implementation: [B, C] } : undefined, createClaude: () => claude });
    const profiles = withFallbacks ? ["A", "B", "C"] : ["A"];
    let last: LLMResult = ok;
    for (const profile of profiles) {
      last = await executor.invoke({ ...base, agentStage: "implementation" });
      expect(last.attribution?.profileId).toBe(profile);
    }
    const message = `Usage limit reached on every account: ${profiles.join(", ")}`;
    expect(last.failure).toMatchObject({ code: "ACCOUNT_USAGE_LIMIT", message,
      evidence: { llmErrorMessage: message } });
    expect(last.failure?.accountFallback).toBeUndefined();
    expect(auth.invoke.mock.calls.map(call => call[0])).toEqual(profiles);
  });

  it.each(["PROVIDER_AUTH", "PROVIDER_CONFIG"])("preserves %s messages and last-account evidence", async code => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    for (const fallbacks of [undefined, [], [B, C]]) {
      const claude = fakeExec();
      let attempt = 0;
      claude.invoke.mockImplementation(async () => {
        const message = `provider refused attempt ${++attempt}`;
        return { ...ok, failure: { category: "auth", code, stage: "implement", attempt,
          retryable: false, message, evidence: { truncated: false, llmErrorMessage: message } } };
      });
      const executor = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot,
        auth: fakeAuth(), accountFallbacks: { implementation: fallbacks }, createClaude: () => claude });
      let last: LLMResult = ok;
      for (let i = 0; i < 1 + (fallbacks?.length ?? 0); i++) {
        last = await executor.invoke({ ...base, agentStage: "implementation" });
      }
      expect(last.failure).toMatchObject({ code, message: `provider refused attempt ${attempt}`,
        evidence: { llmErrorMessage: `provider refused attempt ${attempt}` } });
      expect(last.failure?.accountFallback).toBeUndefined();
    }
    expect(log).toHaveBeenCalledWith(`[account-fallback] stage=implementation from=p-impl to=B after=${code}`);
  });

  it("retains a fallback checkout failure without advancing to the next account", async () => {
    const checkout = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new ModelAuthClientError("profile_not_allowed"));
    const auth = { async invoke<T>(id: string, run: (selected: ModelInvocation) => Promise<T>): Promise<T> {
      await checkout(id);
      return run({ env: {}, strippedKeys: [] });
    } };
    const claude = fakeExec({ ...ok, failure: classifyLlmResult({ ...ok, exitCode: 1,
      errorMessage: "You've hit your usage limit." }, { stage: "implement", attempt: 1, expectsStructuredOutput: false }) });
    const executor = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot,
      auth, accountFallbacks: { implementation: [B, C] }, createClaude: () => claude });
    expect((await executor.invoke({ ...base, agentStage: "implementation" })).failure?.accountFallback?.to).toBe("B");
    await expect(executor.invoke({ ...base, agentStage: "implementation" })).rejects.toMatchObject({
      failure: { code: "MODEL_AUTH_PROFILE_NOT_ALLOWED", retryable: false }, attribution: { profileId: "B" },
    });
    expect(checkout.mock.calls).toEqual([["p-impl"], ["B"]]);
    expect(claude.invoke).toHaveBeenCalledTimes(1);
  });

  it("does not apply the Anthropic overload model after switching to Bedrock", async () => {
    const failure = { category: "auth" as const, code: "ACCOUNT_USAGE_LIMIT", stage: "implement", attempt: 1, retryable: false, message: "limit", evidence: { truncated: false } };
    const claude = fakeExec();
    claude.invoke.mockResolvedValueOnce({ ...ok, failure })
      .mockResolvedValueOnce({ ...ok, failure: { ...failure, code: "PROVIDER_OVERLOADED" } });
    const bedrock = { ...B, provider: "bedrock" as const, authMode: "bedrock" as const, model: "bedrock-model" };
    const executor = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { implementation: [bedrock] }, fallbackModels: { implementation: "anthropic-backup" }, createClaude: () => claude });
    const params = { ...base, agentStage: "implementation" as const };
    await executor.invoke(params);
    const overloaded = await executor.invoke(params);
    expect(overloaded.failure?.modelFallback).toBeUndefined();
    const last = await executor.invoke(params);
    expect(last.attribution).toMatchObject({ provider: "bedrock", model: "bedrock-model" });
    expect(claude.invoke.mock.calls[2][0].model).toBe("bedrock-model");
  });

  it("applies the frozen model fallback after moving to another account of the same agent and provider", async () => {
    const limit = { category: "auth" as const, code: "ACCOUNT_USAGE_LIMIT", stage: "implement", attempt: 1, retryable: false, message: "limit", evidence: { truncated: false } };
    const overloaded = { category: "transient" as const, code: "PROVIDER_OVERLOADED", stage: "implement", attempt: 1, retryable: false, message: "overloaded", evidence: { truncated: false } };
    const claude = fakeExec();
    claude.invoke.mockResolvedValueOnce({ ...ok, failure: limit })
      .mockResolvedValueOnce({ ...ok, failure: overloaded });
    const executor = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { implementation: [B] }, fallbackModels: { implementation: "claude-fallback" }, createClaude: () => claude });
    const params = { ...base, agentStage: "implementation" as const };
    await executor.invoke(params);
    const switched = await executor.invoke(params);
    expect(switched.failure).toMatchObject({
      code: "PROVIDER_OVERLOADED", modelFallback: { stage: "implementation", from: "claude-next", to: "claude-fallback" },
    });
    const last = await executor.invoke(params);
    expect(last.attribution).toMatchObject({ profileId: "B", agent: "claude", provider: "anthropic", model: "claude-fallback" });
    expect(claude.invoke.mock.calls.map(([p]) => p.model)).toEqual(["claude-impl", "claude-next", "claude-fallback"]);
  });

  it("routes a Codex primary to Claude through auth with effective attribution", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const primary = structuredClone(snapshot);
    primary.stages.implementation = { ...primary.stages.review, accountProfileId: "A" };
    primary.profiles.implementation = { ...primary.profiles.review, id: "A" };
    const failure = { category: "auth" as const, code: "ACCOUNT_USAGE_LIMIT", stage: "implement", attempt: 1, retryable: false, message: "limit", evidence: { truncated: false } };
    resetJobAccounting();
    const credential = "synthetic-selected-key-0000";
    const grants = new Map([["A", "codex-subscription"], ["B", B.authMode]]);
    const checkouts = new Map<string, Promise<void>>();
    const checkout = vi.fn(async (profileId: string) => {
      if (!grants.has(profileId)) throw new Error("profile_not_allowed");
    });
    // Equivalent to the configured-run wrapper: grant check on first use, cached per profile.
    const auth = {
      async invoke<T>(profileId: string, run: (selected: ModelInvocation) => Promise<T>): Promise<T> {
        let pending = checkouts.get(profileId);
        if (!pending) {
          pending = checkout(profileId);
          checkouts.set(profileId, pending);
        }
        await pending;
        return run({ env: { ANTHROPIC_API_KEY: credential }, strippedKeys: [] });
      },
    };
    const codex = fakeExec();
    codex.invoke.mockImplementation(async () => auth.invoke("A", async () => ({ ...ok, failure })));
    const claude = fakeExec();
    const executor = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: primary, auth, accountFallbacks: { implementation: [B] }, fallbackModels: { implementation: "gpt-other" }, createCodex: () => codex, createClaude: () => claude });
    const params = { ...base, agentStage: "implementation" as const };
    const first = await executor.invoke(params);
    expect(first.failure?.accountFallback).toEqual({ stage: "implementation", from: "A", to: "B" });
    claude.invoke.mockResolvedValueOnce({ ...ok, failure: { ...failure, code: "PROVIDER_OVERLOADED" } });
    const second = await executor.invoke(params);
    const third = await executor.invoke(params);
    for (const result of [second, third]) {
      expect(result.attribution).toMatchObject({ profileId: "B", agent: "claude", provider: "anthropic", authMode: B.authMode, model: B.model });
    }
    expect(codex.invoke).toHaveBeenCalledTimes(1);
    expect(claude.invoke).toHaveBeenCalledTimes(2);
    expect(claude.invoke.mock.calls[0][0].model).toBe(B.model);
    expect(checkout.mock.calls).toEqual([["A"], ["B"]]);
    expect(log).toHaveBeenCalledExactlyOnceWith("[account-fallback] stage=implementation from=A to=B after=ACCOUNT_USAGE_LIMIT");
    const recorded = collectedInvocations();
    expect(recorded.slice(1).map(row => row.attribution.profileId)).toEqual(["B", "B"]);
    expect(JSON.stringify({ results: [first, second, third], recorded, logs: log.mock.calls })).not.toContain(credential);
  });
});

describe("stage-owned OpenRouter meter", () => {
  beforeEach(() => resetJobAccounting());
  afterEach(() => resetJobAccounting());

  function claudeOpenRouterSnapshot(): ResolvedAgentSnapshotV1 {
    return {
      ...meteredSnapshot,
      stages: { ...meteredSnapshot.stages, implementation: { ...meteredSnapshot.stages.implementation, agent: "claude" } },
      profiles: { ...meteredSnapshot.profiles, implementation: { ...meteredSnapshot.profiles.implementation, agent: "claude" } },
    };
  }

  /** Auth seam whose selected env already carries proxy-bypass entries, to prove both spellings are retained. */
  function proxyAwareAuth(env: Record<string, string>) {
    const invoke = vi.fn(async <T>(_id: string, run: (i: ModelInvocation) => Promise<T>): Promise<T> =>
      run({ env, strippedKeys: [] }));
    return { invoke } as unknown as Pick<ModelAuthClient, "invoke"> & { invoke: typeof invoke };
  }

  it("points a Claude + OpenRouter call at the meter origin, bypasses the proxy and stores metered cost and ids", async () => {
    const meter = {
      settingsProblem: () => null, refused: () => false, baseUrl: "http://127.0.0.1:4010/api/v1",
      calls: vi.fn(() => [{ generationId: "gen-claude", costUsd: "0.0004" }, { generationId: "gen-claude-2", costUsd: "0.0006" }]),
      providerUse: vi.fn(() => []),
      close: vi.fn(async () => {}),
    };
    const auth = proxyAwareAuth(
      { PATH: "/bin", ANTHROPIC_BASE_URL: "https://openrouter.ai/api", ANTHROPIC_AUTH_TOKEN: "synthetic-key", NO_PROXY: "corp.example", no_proxy: "cache.example" },
    );
    const claude = fakeExec(ok);
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot: claudeOpenRouterSnapshot(), auth,
      createClaude: () => claude as never, startMeter: async () => meter,
    });
    const result = await ex.invoke({ ...base, agentStage: "implementation" });

    const env = (claude.invoke.mock.calls[0][1] as { env: Record<string, string> }).env;
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:4010/api");
    for (const name of ["NO_PROXY", "no_proxy"] as const) {
      expect(env[name].split(",")).toContain("127.0.0.1");
      expect(env[name].split(",")).toContain(name === "NO_PROXY" ? "corp.example" : "cache.example");
    }
    expect(claude.invoke.mock.calls[0][0].openrouterBaseUrl).toBe(meter.baseUrl);
    expect(result.telemetry?.costUsd).toBe(0.001);
    expect(result.attribution?.usage).toMatchObject({ costUsd: 0.001, costStatus: "reported" });
    expect(collectedOpenRouterGenerations()).toEqual([
      { invocationId: result.attribution!.invocationId, generationIds: ["gen-claude", "gen-claude-2"] },
    ]);
  });

  it.each([
    { label: "meter start fails", startMeter: async () => { throw new Error("start failed"); }, calls: undefined },
    { label: "a meter call has a null cost", startMeter: async () => fakeMeter([{ generationId: "gen-null", costUsd: null }]), calls: "meter" as const },
  ])("stores null cost for a Claude + OpenRouter call when $label", async ({ startMeter, calls }) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const priced: LLMResult = { ...ok, telemetry: { ...ok.telemetry!, costUsd: 0.25 } };
    const claude = fakeExec(priced);
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot: claudeOpenRouterSnapshot(), auth: fakeAuth(),
      createClaude: () => claude as never, startMeter,
    });
    const result = await ex.invoke({ ...base, agentStage: "implementation" });
    expect(result.telemetry?.costUsd).toBeNull();
    expect(result.attribution?.usage).toMatchObject({ costUsd: null, costStatus: "unavailable" });
    if (calls) expect(collectedOpenRouterGenerations()).toEqual([{ invocationId: result.attribution!.invocationId, generationIds: ["gen-null"] }]);
  });

  it("replaces a thrown Claude + OpenRouter telemetry cost with null when the meter start fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = Object.assign(new Error("boom"), { telemetry: { ...ok.telemetry!, costUsd: 0.25 } });
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot: claudeOpenRouterSnapshot(), auth: fakeAuth(),
      createClaude: () => fakeExec(error) as never,
      startMeter: async () => { throw new Error("start failed"); },
    });
    const err = await ex.invoke({ ...base, agentStage: "implementation" }).catch((e) => e);
    expect(err).toBe(error);
    expect(err.telemetry).toMatchObject({ costUsd: null });
    expect(err.attribution.usage).toMatchObject({ costUsd: null, costStatus: "unavailable" });
  });

  it.each([false, true])("finalizes cost and generations and closes on object error=%s", async (throws) => {
    const meter = fakeMeter([{ generationId: "gen-a", costUsd: "0.0001" }, { generationId: "gen-b", costUsd: "0.00002" }]);
    meter.close.mockRejectedValueOnce(new Error("close failed"));
    const error = new Error("boom");
    const invoke = vi.fn(async (_params: InvokeParams): Promise<LLMResult> => {
      if (throws) throw error;
      return { stdout: "ok", exitCode: 0, tokensUsed: 0, attempts: 3 };
    });
    const startMeter = vi.fn(async () => meter);
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: meteredSnapshot, auth: fakeAuth(), createCodex: () => ({ invoke }), startMeter });
    const result = await ex.invoke({ ...base, agentStage: "implementation", openrouterBaseUrl: "caller" }).catch(e => e);
    if (throws) expect(result).toBe(error);
    expect(invoke.mock.calls[0][0].openrouterBaseUrl).toBe(meter.baseUrl);
    expect(result.telemetry).toMatchObject({ costUsd: 0.00012, tokensIn: null, outcome: throws ? "error" : "success" });
    expect(result.attribution.usage.costUsd).toBe(0.00012);
    expect(collectedOpenRouterGenerations()).toEqual([{ invocationId: result.attribution.invocationId, generationIds: ["gen-a", "gen-b"] }]);
    expect(meter.calls).toHaveBeenCalledTimes(1);
    expect(startMeter).toHaveBeenCalledTimes(1);
    expect(meter.close).toHaveBeenCalledTimes(1);
  });

  it("stores providerUse rows in call details on success and error, only with callDetails", async () => {
    const rows = [{
      provider: "Wafer", status: 200, error: null, recovered: false, calls: 1,
      generationId: null, tokensIn: 10, tokensOut: 2, costUsd: 0.01, generationMs: 5,
    }];
    const meter = { ...fakeMeter([{ generationId: "gen-a", costUsd: "0.01" }]), providerUse: vi.fn(() => rows) };
    const claude = fakeExec(ok);
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot: claudeOpenRouterSnapshot(), auth: fakeAuth(),
      createClaude: () => claude as never, startMeter: async () => meter, callDetails: true,
    });

    await ex.invoke({ ...base, agentStage: "implementation" });
    claude.invoke.mockRejectedValueOnce(Object.assign(new Error("boom"), { telemetry: { ...ok.telemetry! } }));
    await ex.invoke({ ...base, agentStage: "implementation" }).catch(() => undefined);

    const recorded = collectedInvocations();
    expect(recorded[0].details?.providerUse).toEqual(rows);
    expect(recorded[1].details?.providerUse).toEqual(rows);

    // Without callDetails the rows are not read into a record.
    resetJobAccounting();
    const noDetails = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot: claudeOpenRouterSnapshot(), auth: fakeAuth(),
      createClaude: () => fakeExec(ok) as never, startMeter: async () => meter,
    });
    await noDetails.invoke({ ...base, agentStage: "implementation" });
    expect(collectedInvocations()[0].details).toBeUndefined();
  });

  it("omits providerUse from call details when the meter saw no rows", async () => {
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot: claudeOpenRouterSnapshot(), auth: fakeAuth(),
      createClaude: () => fakeExec(ok) as never, startMeter: async () => fakeMeter(), callDetails: true,
    });
    await ex.invoke({ ...base, agentStage: "implementation", callKind: "in-loop-review" });
    expect(collectedInvocations()[0].details).toBeDefined();
    expect(collectedInvocations()[0].details).not.toHaveProperty("providerUse");
  });

  it("keeps the good calls' cost and only their generation ids when one call is refused", async () => {
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (body.includes("refuse")) {
          res.writeHead(400, { "content-type": "application/json", "x-generation-id": "gen-refused" });
          res.end(`{"error":{"message":"no"}}`);
          return;
        }
        const first = body.includes("first");
        res.writeHead(200, { "content-type": "application/json", "x-generation-id": first ? "gen-good-1" : "gen-good-2" });
        res.end(JSON.stringify({ usage: { cost: first ? "0.1" : "0.2" } }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address() as import("node:net").AddressInfo;
    try {
      const child = {
        invoke: async (params: InvokeParams) => {
          for (const body of ["refuse", "first", "second"]) {
            const response = await fetch(`${params.openrouterBaseUrl}/chat/completions`, { method: "POST", body });
            await response.text();
          }
          return ok;
        },
      };
      const ex = createStageExecutor({
        workspaceDir: "/tmp", legacy: fakeExec(), snapshot: meteredSnapshot, auth: fakeAuth(), createCodex: () => child,
        startMeter: options => startOpenRouterMeter({ ...options, upstream: `http://127.0.0.1:${address.port}/api/v1` }),
      });

      const result = await ex.invoke({ ...base, agentStage: "implementation" });

      expect(result.attribution?.usage).toMatchObject({ costUsd: 0.3, costStatus: "reported" });
      expect(collectedOpenRouterGenerations()).toEqual([
        { invocationId: result.attribution!.invocationId, generationIds: ["gen-good-1", "gen-good-2"] },
      ]);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it.each([
    { label: "timed-out", category: "crash", code: "INVOCATION_TIMEOUT" },
    { label: "cancelled", category: "cancelled", code: "INVOCATION_CANCELLED" },
    { label: "failed", category: "crash", code: "LLM_EXIT_NONZERO" },
  ] as const)("meters and closes a $label result without telemetry", async ({ category, code }) => {
    const meter = fakeMeter([{ generationId: "gen-failure", costUsd: "0.0004" }]);
    const failed: LLMResult = {
      stdout: "", stderr: "stopped", exitCode: 1, tokensUsed: 0,
      failure: {
        category, code, stage: "implementation", attempt: 1, retryable: false,
        message: "stopped", evidence: { truncated: false },
      },
    };
    const startMeter = vi.fn(async () => meter);
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot: meteredSnapshot,
      auth: fakeAuth(), createCodex: () => fakeExec(failed), startMeter,
    });

    const result = await ex.invoke({ ...base, agentStage: "implementation" });

    expect(result.failure).toEqual(failed.failure);
    expect(result.telemetry).toMatchObject({
      outcome: "error", costUsd: 0.0004, numTurns: null,
      durationMs: null, tokensIn: null, tokensOut: null,
    });
    expect(result.attribution).toMatchObject({ outcome: "error", usage: { costUsd: 0.0004, costStatus: "reported" } });
    expect(collectedInvocations()).toHaveLength(1);
    expect(collectedInvocations()[0].attribution).toEqual(result.attribution);
    expect(collectedOpenRouterGenerations()).toEqual([
      { invocationId: result.attribution!.invocationId, generationIds: ["gen-failure"] },
    ]);
    expect(startMeter).toHaveBeenCalledTimes(1);
    expect(meter.calls).toHaveBeenCalledTimes(1);
    expect(meter.close).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("falls back on start failure on object error=%s", async (throws) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const error = Object.assign(new Error("boom"), { telemetry: { ...ok.telemetry!, costUsd: 99 } });
      const invoke = vi.fn(async (_params: InvokeParams) => { if (throws) throw error; return ok; });
      const startMeter = vi.fn(async () => { throw new Error("start failed"); });
      const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: meteredSnapshot, auth: fakeAuth(), createCodex: () => ({ invoke }), startMeter });
      const result = await ex.invoke({ ...base, agentStage: "implementation", openrouterBaseUrl: "caller" }).catch(e => e);
      expect(invoke.mock.calls[0][0]).not.toHaveProperty("openrouterBaseUrl");
      expect(result.telemetry.costUsd).toBeNull();
      expect(collectedOpenRouterGenerations()).toEqual([]);
      expect(warning).toHaveBeenCalledExactlyOnceWith("[codex] OpenRouter meter could not start; sending calls straight to OpenRouter");
    } finally { warning.mockRestore(); }
  });

  it.each([
    { calls: [], expected: null },
    { calls: [{ generationId: "gen-a", costUsd: null }], expected: null },
    { calls: [{ generationId: "gen-a", costUsd: "0" }], expected: 0 },
  ])("preserves unavailable and explicit zero costs for $calls", async ({ calls, expected }) => {
    const meter = fakeMeter(calls);
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: meteredSnapshot, auth: fakeAuth(), createCodex: () => fakeExec(), startMeter: async () => meter });
    const result = await ex.invoke({ ...base, agentStage: "implementation" });
    expect(result.telemetry?.costUsd).toBe(expected);
  });

  it("starts no meter for a non-OpenRouter selection and removes the caller URL", async () => {
    const selected: ResolvedAgentSnapshotV1 = { ...meteredSnapshot, stages: { ...meteredSnapshot.stages, implementation: { ...meteredSnapshot.stages.implementation, agent: "codex", provider: "openai" } } };
    const invoke = vi.fn(async (_params: InvokeParams) => ok);
    const startMeter = vi.fn(async () => fakeMeter());
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: selected, auth: fakeAuth(), createCodex: () => ({ invoke }), createClaude: () => ({ invoke }), startMeter });
    await ex.invoke({ ...base, agentStage: "implementation", openrouterBaseUrl: "caller" });
    expect(startMeter).not.toHaveBeenCalled();
    expect(invoke.mock.calls[0][0]).not.toHaveProperty("openrouterBaseUrl");
  });

  it("starts one meter for a Claude + OpenRouter selection", async () => {
    const claudeSnapshot: ResolvedAgentSnapshotV1 = {
      ...meteredSnapshot,
      stages: { ...meteredSnapshot.stages, implementation: { ...meteredSnapshot.stages.implementation, agent: "claude" } },
      profiles: { ...meteredSnapshot.profiles, implementation: { ...meteredSnapshot.profiles.implementation, agent: "claude" } },
    };
    const startMeter = vi.fn(async () => fakeMeter());
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: claudeSnapshot, auth: fakeAuth(), createClaude: () => fakeExec() as never, startMeter });
    await ex.invoke({ ...base, agentStage: "implementation" });
    expect(startMeter).toHaveBeenCalledOnce();
  });

  it.each(["claude", "codex"] as const)("passes the run session id to every %s + OpenRouter meter start", async (agent) => {
    const runId = "run-scoped-33333333-3333-4333-8333-333333333333";
    const selected: ResolvedAgentSnapshotV1 = {
      ...meteredSnapshot,
      stages: { ...meteredSnapshot.stages, implementation: { ...meteredSnapshot.stages.implementation, agent } },
      profiles: { ...meteredSnapshot.profiles, implementation: { ...meteredSnapshot.profiles.implementation, agent } },
    };
    const startMeter = vi.fn(async (_options?: StartOpenRouterMeterOptions) => fakeMeter());
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot: selected, auth: fakeAuth(), openrouterSessionId: runId, startMeter,
      ...(agent === "claude" ? { createClaude: () => fakeExec() as never } : { createCodex: () => fakeExec() }),
    });

    await ex.invoke({ ...base, agentStage: "implementation" });
    await ex.invoke({ ...base, agentStage: "implementation" });

    expect(startMeter).toHaveBeenCalledTimes(2);
    for (const [options] of startMeter.mock.calls) expect(options).toEqual({ sessionId: runId, routerMetadata: true, dropToolResultErrors: true });
  });

  it("isolates meters across invocations and leaves held rejections unmetered", async () => {
    const first = fakeMeter([{ generationId: "gen-first", costUsd: "0.1" }]);
    const second = fakeMeter([{ generationId: "gen-second", costUsd: "0.2" }]);
    const startMeter = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const held = new CodexRecoveryRequiredError("held");
    const invoke = vi.fn().mockResolvedValueOnce(ok).mockRejectedValueOnce(held);
    const ex = createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot: meteredSnapshot, auth: fakeAuth(), createCodex: () => ({ invoke }), startMeter });
    expect((await ex.invoke({ ...base, agentStage: "implementation" })).telemetry?.costUsd).toBe(0.1);
    await expect(ex.invoke({ ...base, agentStage: "implementation" })).rejects.toBe(held);
    const rejection = await ex.invoke({ ...base, agentStage: "implementation" }).catch(e => e);
    expect(rejection).toBeInstanceOf(CodexRecoveryRequiredError);
    expect(rejection.telemetry).toBeUndefined();
    expect(startMeter).toHaveBeenCalledTimes(2);
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
    expect(collectedOpenRouterGenerations().map(g => g.generationIds)).toEqual([["gen-first"], ["gen-second"]]);
  });
});

describe("createLegacyRecordingExecutor", () => {
  beforeEach(() => resetJobAccounting());
  afterEach(() => resetJobAccounting());

  const legacyParams: InvokeParams = { prompt: "p", model: "caller-model", maxTurns: 7 };

  it("records one sanitize-ready invocation per call with the legacy identity and resolved model", async () => {
    const result: LLMResult = {
      ...ok,
      attempts: 2,
      telemetry: { outcome: "success", numTurns: 1, durationMs: 5, costUsd: 0.25, tokensIn: 20, tokensOut: 4, cacheReadTokens: 12, cacheCreationTokens: 6 },
    };
    const legacy = fakeExec(result);
    const ex = createLegacyRecordingExecutor(legacy, { model: "resolved-model", authMode: "anthropic-api-key" });

    // A legacy call site can leave the model undefined; the wrapper records the run's resolved model.
    const call = { ...legacyParams, model: undefined as never, agentStage: "review" as const };
    const returned = await ex.invoke(call);

    // The resolved model is forwarded too, so the CLI runs the model the attribution charges.
    expect(legacy.invoke).toHaveBeenCalledWith({ ...call, model: "resolved-model" });
    expect(returned).toBe(result);

    const records = collectedInvocations();
    expect(records).toHaveLength(1);
    const { attribution, ...rest } = records[0];
    expect(sanitizeAttribution(attribution)).toEqual(attribution);
    expect(attribution).toMatchObject({
      version: 1,
      stage: "review",
      snapshotId: "legacy",
      profileId: null,
      agent: "claude",
      provider: "anthropic",
      model: "resolved-model",
      authMode: "anthropic-api-key",
      limit: { kind: "max_turns", value: 7 },
      outcome: "success",
      usage: { availability: "complete", tokensIn: 20, tokensOut: 4, costUsd: 0.25, costStatus: "reported" },
    });
    expect(rest).toEqual({ cacheReadTokens: 12, cacheCreationTokens: 6, attempts: 2 });
  });

  it("defaults an absent stage to implementation and records a null limit and missing usage", async () => {
    const legacy = fakeExec({ stdout: "", exitCode: 0, tokensUsed: 0 });
    const ex = createLegacyRecordingExecutor(legacy, { model: "resolved-model", authMode: "claude-subscription" });

    // `model` is typed required but a legacy call site can leave it undefined; the wrapper records the resolved model.
    await ex.invoke({ prompt: "p", model: undefined as never });

    expect(legacy.invoke).toHaveBeenCalledWith({ prompt: "p", model: "resolved-model" });
    const [record] = collectedInvocations();
    expect(record.attribution).toMatchObject({
      stage: "implementation",
      model: "resolved-model",
      authMode: "claude-subscription",
      limit: null,
      outcome: "success",
      usage: null,
    });
    expect(sanitizeAttribution(record.attribution)).toEqual(record.attribution);
  });

  it("records the call's per-phase model when one is sent", async () => {
    const legacy = fakeExec(ok);
    const ex = createLegacyRecordingExecutor(legacy, { model: "resolved-model", authMode: "anthropic-api-key" });

    // A per-phase override such as `models.review` is what the run actually sends, so it is charged.
    await ex.invoke({ prompt: "p", model: "review-model", agentStage: "review" });

    expect(legacy.invoke).toHaveBeenCalledWith({ prompt: "p", model: "review-model", agentStage: "review" });
    const [record] = collectedInvocations();
    expect(record.attribution).toMatchObject({
      stage: "review",
      model: "review-model",
      provider: "anthropic",
    });
    expect(sanitizeAttribution(record.attribution)).toEqual(record.attribution);
  });

  it("falls back to the resolved run model when the call sends an empty model, and forwards it", async () => {
    const legacy = fakeExec(ok);
    const ex = createLegacyRecordingExecutor(legacy, { model: "resolved-model", authMode: "anthropic-api-key" });

    await ex.invoke({ prompt: "p", model: "", agentStage: "review" });

    expect(legacy.invoke).toHaveBeenCalledWith({ prompt: "p", model: "resolved-model", agentStage: "review" });
    expect(collectedInvocations()[0].attribution).toMatchObject({ stage: "review", model: "resolved-model" });
  });

  it("records a call whose attribution cannot be sanitized, so delivery counts it as dropped", async () => {
    // An operator-set CLAUDE_MODEL or a WORKFLOW.md model can exceed the attribution bound.
    const tooLong = "m".repeat(200);
    const ex = createLegacyRecordingExecutor(fakeExec(ok), { model: tooLong, authMode: "anthropic-api-key" });

    await ex.invoke({ prompt: "p", model: undefined as never, agentStage: "implementation" });

    const records = collectedInvocations();
    expect(records).toHaveLength(1);
    expect(sanitizeAttribution(records[0].attribution)).toBeNull();
    // `postRunnerResult` reports this as `invocationsDropped`, so the orchestrator keeps usage partial.
    expect(sanitizeInvocationRecords(records)).toEqual({ valid: [], dropped: 1 });
  });

  it("reports a legacy Bedrock run's provider and bedrock auth mode", async () => {
    const ex = createLegacyRecordingExecutor(fakeExec(ok), {
      model: "claude-bedrock",
      provider: "bedrock",
      authMode: "bedrock",
    });

    await ex.invoke({ prompt: "p", model: undefined as never, agentStage: "implementation" });

    const [record] = collectedInvocations();
    expect(record.attribution).toMatchObject({ provider: "bedrock", authMode: "bedrock", agent: "claude", model: "claude-bedrock" });
    expect(sanitizeAttribution(record.attribution)).toEqual(record.attribution);
  });

  it("records one error invocation, with the carried usage, and rethrows the same error", async () => {
    const err = Object.assign(new Error("boom"), {
      attempts: 3,
      telemetry: { outcome: "error", numTurns: null, durationMs: 5, costUsd: null, tokensIn: 1, tokensOut: null },
    });
    const ex = createLegacyRecordingExecutor(fakeExec(err), { model: "resolved-model", authMode: "anthropic-api-key" });

    await expect(ex.invoke({ ...legacyParams, agentStage: "implementation" })).rejects.toBe(err);

    expect(collectedInvocations()).toHaveLength(1);
    expect(collectedInvocations()[0]).toMatchObject({
      attempts: 3,
      attribution: { outcome: "error", usage: { availability: "partial", tokensIn: 1, tokensOut: null, costUsd: null } },
    });
  });
});


describe("per-call timeout accounting", () => {
  it.each([true, false])("records returned and thrown failures (configured=%s)", async (configured) => {
    resetJobAccounting();
    try {
      const expectedIds: string[] = [];
      for (const thrown of [false, true]) {
        for (const code of ["INVOCATION_TIMEOUT", "OTHER_FAILURE", undefined]) {
          const failure = code ? { category: "crash" as const, code, stage: "implementation", attempt: 1, retryable: false, message: "failed", evidence: { truncated: false } } : undefined;
          const error = Object.assign(new Error("failed"), { failure });
          const executor = fakeExec(thrown ? error : { ...ok, failure });
          const ex = configured
            ? createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(), createClaude: () => executor as never })
            : createLegacyRecordingExecutor(executor, { model: "m", authMode: "anthropic-api-key" });
          await ex.invoke({ ...base, agentStage: "implementation" }).catch(e => expect(e).toBe(error));
          if (code === "INVOCATION_TIMEOUT") expectedIds.push(collectedInvocations().at(-1)!.attribution.invocationId);
          expect(collectedTimedOutInvocations()).toEqual(expectedIds);
          expect(collectedTimedOutInvocations().includes(collectedInvocations().at(-1)!.attribution.invocationId)).toBe(code === "INVOCATION_TIMEOUT");
        }
      }
      const executor: LLMExecutor = { invoke: async () => { throw null; } };
      const ex = configured
        ? createStageExecutor({ workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(), createClaude: () => executor as never })
        : createLegacyRecordingExecutor(executor, { model: "m", authMode: "anthropic-api-key" });
      await expect(ex.invoke({ ...base, agentStage: "implementation" })).rejects.toBeNull();
      expect(collectedTimedOutInvocations()).toHaveLength(2);
    } finally { resetJobAccounting(); }
  });
});

describe("call details contract", () => {
  beforeEach(() => resetJobAccounting());
  const rows = (n: number): Array<[number, number, number, number]> => Array.from({ length: n }, () => [1, 0, 0, 1]);
  it.each([
    ["absent", undefined, {}, true, null],
    ["null", null, {}, true, null],
    ["call limit", rows(2001), { tokensIn: 2001, tokensOut: 2001 }, false,
      { reason: "call_row_limit", rowCount: 2001, columnSums: [2001, 0, 0, 2001], callSums: [2001, null, null, 2001] }],
    ["missing input", rows(1), { tokensIn: null }, false,
      { reason: "missing_token_sums", rowCount: 1, columnSums: [1, 0, 0, 1], callSums: [null, null, null, 1] }],
    ["missing output", rows(1), { tokensOut: null }, false,
      { reason: "missing_token_sums", rowCount: 1, columnSums: [1, 0, 0, 1], callSums: [1, null, null, null] }],
    ["empty list, missing input", [] as Array<[number, number, number, number]>, { tokensIn: null }, false, null],
    ["empty list, missing output", [] as Array<[number, number, number, number]>, { tokensOut: null }, false, null],
    ["input mismatch", rows(1), { tokensIn: 2 }, false,
      { reason: "token_sum_mismatch", rowCount: 1, columnSums: [1, 0, 0, 1], callSums: [2, null, null, 1] }],
    ["output mismatch", rows(1), { tokensOut: 2 }, false,
      { reason: "token_sum_mismatch", rowCount: 1, columnSums: [1, 0, 0, 1], callSums: [1, null, null, 2] }],
    ["read mismatch", rows(1), { cacheReadTokens: 1 }, false,
      { reason: "token_sum_mismatch", rowCount: 1, columnSums: [1, 0, 0, 1], callSums: [1, 1, null, 1] }],
    ["write mismatch", rows(1), { cacheCreationTokens: 1 }, false,
      { reason: "token_sum_mismatch", rowCount: 1, columnSums: [1, 0, 0, 1], callSums: [1, null, 1, 1] }],
    ["matching", rows(1), {}, true, null],
    ["call boundary", rows(2000), { tokensIn: 2000, tokensOut: 2000 }, true, null],
  ] as const)("validates %s", async (_name, usage, overrides, accepted, diagnostic) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = { ...ok, telemetry: { ...ok.telemetry!, tokensIn: 1, tokensOut: 1, requestUsage: usage, ...overrides } };
    const executor = createLegacyRecordingExecutor(fakeExec(result), { model: "m", authMode: "anthropic-api-key", callDetails: true });
    const returned = await executor.invoke({ prompt: "p", model: "m", callKind: "bad kind" });
    expect(returned.telemetry).not.toHaveProperty("requestUsage");
    expect(collectedInvocations()[0]!.details).toEqual({ kind: null, turns: 1, durationMs: 5, requestUsage: accepted ? usage ?? null : null });
    if (diagnostic) {
      expect(warn).toHaveBeenCalledExactlyOnceWith(`[runner] requestUsage rejected ${JSON.stringify(diagnostic)}`);
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
  });
  it.each([false, true])("omits details when disabled and strips rows (configured=%s)", async configured => {
    const result = { ...ok, telemetry: { ...ok.telemetry!, requestUsage: null } };
    const legacy = fakeExec(result);
    const executor = configured
      ? createStageExecutor({ workspaceDir: "/tmp", legacy, snapshot, auth: fakeAuth(), createClaude: () => legacy })
      : createLegacyRecordingExecutor(legacy, { model: "m", authMode: "anthropic-api-key" });
    const returned = await executor.invoke({ prompt: "p", model: "m", agentStage: "implementation" });
    expect(returned.telemetry).not.toHaveProperty("requestUsage");
    expect(Object.keys(collectedInvocations()[0]!).sort()).toEqual(["attempts", "attribution", "cacheCreationTokens", "cacheReadTokens"]);
  });
  it.each([
    [0, 0, 0, 0], [Number.MAX_SAFE_INTEGER, 4.4, Number.MAX_SAFE_INTEGER, 4],
    [1.5, -1, null, null], [Infinity, Infinity, null, null], [NaN, NaN, null, null],
  ])("validates turns %s and duration %s", async (turns, duration, expectedTurns, expectedDuration) => {
    const result = { ...ok, telemetry: { ...ok.telemetry!, numTurns: turns, durationMs: duration } };
    await createLegacyRecordingExecutor(fakeExec(result), { model: "m", authMode: "anthropic-api-key", callDetails: true }).invoke({ prompt: "p", model: "m" });
    expect(collectedInvocations()[0]!.details).toEqual({ kind: null, turns: expectedTurns, durationMs: expectedDuration, requestUsage: null });
  });
  it("uses accepted records for the inclusive run budget", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = { ...ok, telemetry: { ...ok.telemetry!, tokensIn: 2000, tokensOut: 2000, requestUsage: rows(2000) } };
    const executor = createLegacyRecordingExecutor(fakeExec(result), { model: "m", authMode: "anthropic-api-key", callDetails: true });
    for (let i = 0; i < 10; i++) await executor.invoke({ prompt: "p", model: "m" });
    expect(collectedInvocations()[9]!.details!.requestUsage).toHaveLength(2000);
    result.telemetry = { ...result.telemetry, tokensIn: 1, tokensOut: 1, requestUsage: rows(1) };
    await executor.invoke({ prompt: "p", model: "m" });
    expect(collectedInvocations()[10]!.details!.requestUsage).toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith(`[runner] requestUsage rejected ${JSON.stringify({
      reason: "run_row_limit", rowCount: 1, columnSums: [1, 0, 0, 1], callSums: [1, null, null, 1],
    })}`);
  });
  it.each([false, true])("records then strips success and errors (configured=%s)", async configured => {
    const telemetry = { ...ok.telemetry!, numTurns: -1, durationMs: 1.6, requestUsage: [[2, 0, 0, 1]] as Array<[number, number, number, number]> };
    const result = { ...ok, telemetry };
    const error = Object.assign(new Error("failed"), { telemetry });
    for (const outcome of [result, error]) {
      const legacy = fakeExec(outcome);
      const executor = configured
        ? createStageExecutor({ workspaceDir: "/tmp", legacy, snapshot, auth: fakeAuth(), createClaude: () => legacy, callDetails: true })
        : createLegacyRecordingExecutor(legacy, { model: "m", authMode: "anthropic-api-key", callDetails: true });
      const invoke = executor.invoke({ prompt: "p", model: "m", agentStage: "implementation", callKind: "implement" });
      if (outcome instanceof Error) {
        await expect(invoke).rejects.toBe(error);
        expect(error.telemetry).not.toHaveProperty("requestUsage");
      } else {
        const returned = await invoke;
        expect(returned).not.toBe(result);
        expect(returned.telemetry).not.toHaveProperty("requestUsage");
      }
      expect(collectedInvocations().at(-1)!.details).toEqual({ kind: "implement", turns: null, durationMs: 2, requestUsage: [[2, 0, 0, 1]] });
    }
  });
});

describe("per-call codexConfig", () => {
  it.each(["planning", "implementation", "review"] as const)("uses only the selected %s model, including a cached fallback", async (stage) => {
    const snap = structuredClone(snapshot);
    snap.stages[stage] = { ...snap.stages.planning, model: "primary" };
    snap.profiles[stage] = snap.profiles.planning;
    const codex = fakeExec();
    codex.invoke.mockResolvedValueOnce({ ...ok, exitCode: 1, failure: {
      category: "transient", code: "PROVIDER_OVERLOADED", stage,
      attempt: 1, retryable: false, message: "overloaded", evidence: { truncated: false },
    } }).mockResolvedValue(ok);
    const createCodex = vi.fn(() => codex);
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot: snap, auth: fakeAuth(), createCodex,
      fallbackModels: { [stage]: "fallback" },
      modelSettings: {
        primary: { codexConfig: { model_reasoning_effort: "low" } },
        fallback: { codexConfig: { model_reasoning_summary: "concise" } },
      },
    });
    for (let n = 0; n < 2; n++) await ex.invoke({ ...base, agentStage: stage, codexConfig: { model_reasoning_effort: "max" } });
    expect(codex.invoke.mock.calls.map(([p]) => p.codexConfig)).toEqual([
      { model_reasoning_effort: "low" }, { model_reasoning_summary: "concise" },
    ]);
    expect(createCodex).toHaveBeenCalledTimes(1);
  });

  it("discards caller config for Claude and for a Codex model without settings", async () => {
    const claude = fakeExec();
    const codex = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      createClaude: () => claude as never, createCodex: () => codex,
      modelSettings: { "claude-impl": { codexConfig: { model_reasoning_effort: "low" } } },
    });
    for (const stage of ["implementation", "planning"] as const)
      await ex.invoke({ ...base, agentStage: stage, codexConfig: { model_reasoning_effort: "max" } });
    expect(claude.invoke.mock.calls[0][0]).not.toHaveProperty("codexConfig");
    expect(codex.invoke.mock.calls[0][0]).not.toHaveProperty("codexConfig");
  });
});

describe("other-row call and per-call effort (AII-2525)", () => {
  const OTHER = {
    accountProfileId: "p-other", profileRevision: 3, agent: "claude" as const,
    provider: "anthropic" as const, authMode: "anthropic-api-key" as const, model: "claude-other",
    otherRow: true as const,
  };
  const B = {
    accountProfileId: "B", profileRevision: 2, agent: "claude" as const,
    provider: "anthropic" as const, authMode: "anthropic-api-key" as const, model: "claude-next",
    otherRow: true as const,
  };
  const overload = (stage: string) => ({
    category: "transient" as const, code: "PROVIDER_OVERLOADED", stage, attempt: 1, retryable: false,
    message: "overloaded", evidence: { truncated: false },
  });

  beforeEach(() => resetJobAccounting());
  afterEach(() => resetJobAccounting());

  it("runs the call with the marked entry's agent, provider, model and profile and records plan-check", async () => {
    const claude = fakeExec();
    const codex = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(), callDetails: true,
      accountFallbacks: { planning: [OTHER] },
      createClaude: () => claude as never, createCodex: () => codex,
    });
    const result = await ex.invoke({ ...base, agentStage: "planning", otherRow: true, callKind: "plan-check" });
    expect(claude.invoke.mock.calls[0][0]).toMatchObject({ model: "claude-other", invocationTimeoutMs: 1000 });
    expect(codex.invoke).not.toHaveBeenCalled();
    expect(result.attribution).toMatchObject({
      stage: "planning", agent: "claude", provider: "anthropic", model: "claude-other", profileId: "p-other",
    });
    expect(collectedInvocations()[0]!.details?.kind).toBe("plan-check");
    // After a successful other-row call, the next ordinary call uses the stage selection.
    const next = await ex.invoke({ ...base, agentStage: "planning" });
    expect(next.attribution).toMatchObject({ model: "gpt-plan", profileId: "p-plan" });
    expect(codex.invoke.mock.calls[0][0]).toMatchObject({ model: "gpt-plan" });
  });

  it("uses the first different-model entry even when a marked entry comes later", async () => {
    const claude = fakeExec();
    const codex = fakeExec();
    const unmarked = { ...OTHER, accountProfileId: "p-unmarked", model: "claude-unmarked", otherRow: undefined };
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [unmarked, OTHER] },
      createClaude: () => claude as never, createCodex: () => codex,
    });
    const result = await ex.invoke({ ...base, agentStage: "planning", otherRow: true, callKind: "plan-check" });
    expect(claude.invoke.mock.calls[0][0]).toMatchObject({ model: "claude-unmarked" });
    expect(codex.invoke).not.toHaveBeenCalled();
    expect(result.attribution).toMatchObject({ model: "claude-unmarked", profileId: "p-unmarked" });
  });

  it("uses the stage's own selection when no entry exists", async () => {
    const claude = fakeExec();
    const codex = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      createClaude: () => claude as never, createCodex: () => codex,
    });
    const result = await ex.invoke({ ...base, agentStage: "planning", otherRow: true });
    expect(claude.invoke).not.toHaveBeenCalled();
    expect(codex.invoke.mock.calls[0][0]).toMatchObject({ model: "gpt-plan" });
    expect(result.attribution).toMatchObject({ model: "gpt-plan", profileId: "p-plan" });
  });

  it("uses the stage's own account and model when no entry is marked, even with a different-model entry", async () => {
    const claude = fakeExec();
    const codex = fakeExec();
    const unmarked = { ...OTHER, accountProfileId: "p-unmarked", model: "claude-unmarked", otherRow: undefined };
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [unmarked] },
      createClaude: () => claude as never, createCodex: () => codex,
    });
    const result = await ex.invoke({ ...base, agentStage: "planning", otherRow: true });
    expect(claude.invoke).not.toHaveBeenCalled();
    expect(codex.invoke.mock.calls[0]![0]).toMatchObject({ model: "gpt-plan" });
    expect(result.attribution).toMatchObject({ model: "gpt-plan", profileId: "p-plan" });
  });

  it.each(["settled", "thrown"] as const)("keeps the stage model after a %s overloaded other-row call", async (kind) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const claude = fakeExec();
    if (kind === "settled") claude.invoke.mockResolvedValueOnce({ ...ok, failure: overload("planning") });
    else claude.invoke.mockRejectedValueOnce(Object.assign(new Error("overloaded"), { failure: overload("planning") }));
    const codex = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [OTHER] }, fallbackModels: { planning: "gpt-fallback" },
      createClaude: () => claude as never, createCodex: () => codex,
    });
    const params = { ...base, agentStage: "planning" as const, otherRow: true as const };
    if (kind === "settled") {
      const result = await ex.invoke(params);
      expect(result.attribution).toMatchObject({ model: "claude-other", profileId: "p-other" });
      expect(result.failure?.modelFallback).toBeUndefined();
    } else {
      const err = await ex.invoke(params).catch((e) => e);
      expect(err.attribution).toMatchObject({ model: "claude-other", profileId: "p-other" });
      expect(err.failure?.modelFallback).toBeUndefined();
    }
    const next = await ex.invoke({ ...base, agentStage: "planning" });
    expect(next.attribution).toMatchObject({ model: "gpt-plan", profileId: "p-plan" });
    expect(codex.invoke.mock.calls[0][0]).toMatchObject({ model: "gpt-plan" });
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("keeps the stage account after a usage-limited other-row call", async () => {
    const failure = { ...overload("implementation"), code: "ACCOUNT_USAGE_LIMIT", category: "auth" as const };
    const claude = fakeExec();
    claude.invoke.mockResolvedValueOnce({ ...ok, failure });
    const auth = fakeAuth();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth,
      accountFallbacks: { implementation: [B] }, createClaude: () => claude as never,
    });
    const result = await ex.invoke({ ...base, agentStage: "implementation", otherRow: true });
    expect(result.attribution).toMatchObject({ profileId: "B", model: "claude-next" });
    expect(result.failure?.accountFallback).toBeUndefined();
    const next = await ex.invoke({ ...base, agentStage: "implementation" });
    expect(next.attribution).toMatchObject({ profileId: "p-impl", model: "claude-impl" });
    expect(auth.invoke.mock.calls.map(call => call[0])).toEqual(["B", "p-impl"]);
  });

  it("keeps the planning account after a usage-limited planning other-row call", async () => {
    const failure = { ...overload("planning"), code: "ACCOUNT_USAGE_LIMIT", category: "auth" as const };
    const claude = fakeExec();
    claude.invoke.mockResolvedValueOnce({ ...ok, failure });
    const codex = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [OTHER] }, createClaude: () => claude as never, createCodex: () => codex,
    });
    const result = await ex.invoke({ ...base, agentStage: "planning", otherRow: true, callKind: "plan-check" });
    expect(result.failure?.accountFallback).toBeUndefined();
    const next = await ex.invoke({ ...base, agentStage: "planning" });
    expect(next.attribution).toMatchObject({ model: "gpt-plan", profileId: "p-plan" });
  });

  it.each(["ACCOUNT_USAGE_LIMIT", "PROVIDER_AUTH", "PROVIDER_CONFIG"])("moves planning to the next account after %s", async (code) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const failure = { ...overload("planning"), code, category: "auth" as const };
    const codex = fakeExec();
    codex.invoke.mockResolvedValueOnce({ ...ok, exitCode: 1, failure });
    const claude = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [OTHER] }, createClaude: () => claude as never, createCodex: () => codex,
    });
    const first = await ex.invoke({ ...base, agentStage: "planning" });
    expect(first.failure?.accountFallback).toEqual({ stage: "planning", from: "p-plan", to: "p-other" });
    const next = await ex.invoke({ ...base, agentStage: "planning" });
    expect(next.attribution).toMatchObject({ model: "claude-other", profileId: "p-other" });
    log.mockRestore();
  });

  it("replaces a saved Claude effort for one call and keeps the other saved settings", async () => {
    const settings: ModelSettings = {
      "claude-impl": { contextTokens: 123456, env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } },
    };
    const claude = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      createClaude: () => claude as never, modelSettings: settings,
    });
    await ex.invoke({ ...base, agentStage: "implementation", effort: "high" });
    expect(claude.invoke.mock.calls[0][1]).toMatchObject({
      env: { CLAUDE_CODE_EFFORT_LEVEL: "high", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "123456" },
    });
    expect(settings["claude-impl"]!.env!.CLAUDE_CODE_EFFORT_LEVEL).toBe("low");
    await ex.invoke({ ...base, agentStage: "implementation" });
    expect(claude.invoke.mock.calls[1][1]).toMatchObject({
      env: { CLAUDE_CODE_EFFORT_LEVEL: "low", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "123456" },
    });
  });

  it("replaces a saved Codex effort for one call and keeps the other saved settings", async () => {
    const settings: ModelSettings = {
      "gpt-plan": { codexConfig: { model_reasoning_effort: "low", model_reasoning_summary: "detailed" } },
    };
    const codex = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      createCodex: () => codex, modelSettings: settings,
    });
    await ex.invoke({ ...base, agentStage: "planning", effort: "high" });
    expect(codex.invoke.mock.calls[0][0].codexConfig).toEqual({
      model_reasoning_effort: "high", model_reasoning_summary: "detailed",
    });
    expect(settings["gpt-plan"]!.codexConfig).toEqual({ model_reasoning_effort: "low", model_reasoning_summary: "detailed" });
    await ex.invoke({ ...base, agentStage: "planning" });
    expect(codex.invoke.mock.calls[1][0].codexConfig).toEqual({
      model_reasoning_effort: "low", model_reasoning_summary: "detailed",
    });
  });

  it("applies the effort to the other row's own Claude model settings", async () => {
    const settings: ModelSettings = {
      "claude-other": { contextTokens: 654321, env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } },
    };
    const claude = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [OTHER] }, createClaude: () => claude as never, modelSettings: settings,
    });
    await ex.invoke({ ...base, agentStage: "planning", otherRow: true, effort: "high" });
    expect(claude.invoke.mock.calls[0][1]).toMatchObject({
      env: { CLAUDE_CODE_EFFORT_LEVEL: "high", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "654321" },
    });
    expect(settings["claude-other"]!.env!.CLAUDE_CODE_EFFORT_LEVEL).toBe("low");
  });

  it("applies the effort to the other row's own Codex model settings", async () => {
    const otherCodex = {
      accountProfileId: "p-other-codex", profileRevision: 4, agent: "codex" as const,
      provider: "openai" as const, authMode: "openai-api-key" as const, model: "gpt-other",
      otherRow: true as const,
    };
    const settings: ModelSettings = {
      "gpt-other": { codexConfig: { model_reasoning_effort: "low", model_reasoning_summary: "concise" } },
    };
    const codex = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [otherCodex] }, createCodex: () => codex, modelSettings: settings,
    });
    await ex.invoke({ ...base, agentStage: "planning", otherRow: true, effort: "high" });
    expect(codex.invoke.mock.calls[0][0]).toMatchObject({
      model: "gpt-other",
      codexConfig: { model_reasoning_effort: "high", model_reasoning_summary: "concise" },
    });
    expect(settings["gpt-other"]!.codexConfig).toEqual({ model_reasoning_effort: "low", model_reasoning_summary: "concise" });
  });
});

describe("other-row call after a move to the marked entry (AII-2562)", () => {
  const MARKED = {
    accountProfileId: "p-marked", profileRevision: 3, agent: "codex" as const,
    provider: "openai" as const, authMode: "openai-api-key" as const, model: "gpt-marked",
    otherRow: true as const,
  };
  const SAME_MODEL = { ...MARKED, accountProfileId: "p-same", otherRow: undefined };
  const ELIGIBLE = { ...MARKED, accountProfileId: "p-eligible", model: "gpt-alt", otherRow: undefined };
  const C = { ...MARKED, accountProfileId: "p-c", model: "gpt-c", otherRow: undefined };
  const usageLimit = (stage = "planning") => ({
    category: "auth" as const, code: "ACCOUNT_USAGE_LIMIT", stage, attempt: 1, retryable: false,
    message: "usage limit", evidence: { truncated: false },
  });
  const failed = (stage = "planning") => ({ ...ok, exitCode: 1, failure: usageLimit(stage) });

  beforeEach(() => resetJobAccounting());
  afterEach(() => resetJobAccounting());

  it("skips a marked entry with the planner's model through another provider", async () => {
    const sameModelOtherProvider = {
      accountProfileId: "p-marked-anthropic", profileRevision: 3, agent: "claude" as const,
      provider: "anthropic" as const, authMode: "anthropic-api-key" as const, model: "gpt-plan",
      otherRow: true as const,
    };
    const claude = fakeExec();
    const codex = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [sameModelOtherProvider] },
      createClaude: () => claude as never, createCodex: () => codex,
    });
    const result = await ex.invoke({ ...base, agentStage: "planning", otherRow: true, callKind: "plan-check" });
    expect(claude.invoke).not.toHaveBeenCalled();
    expect(codex.invoke.mock.calls[0]![0]).toMatchObject({ model: "gpt-plan" });
    expect(result.attribution).toMatchObject({ profileId: "p-plan", provider: "openai", model: "gpt-plan" });
  });

  it("skips a marked same-model entry and uses the first different-model entry", async () => {
    const sameModelOtherProvider = {
      accountProfileId: "p-marked-anthropic", profileRevision: 3, agent: "claude" as const,
      provider: "anthropic" as const, authMode: "anthropic-api-key" as const, model: "gpt-plan",
      otherRow: true as const,
    };
    const claude = fakeExec();
    const codex = fakeExec();
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [sameModelOtherProvider, ELIGIBLE] },
      createClaude: () => claude as never, createCodex: () => codex,
    });
    const result = await ex.invoke({ ...base, agentStage: "planning", otherRow: true, callKind: "plan-check" });
    expect(claude.invoke).not.toHaveBeenCalled();
    expect(codex.invoke.mock.calls[0]![0]).toMatchObject({ model: "gpt-alt" });
    expect(result.attribution).toMatchObject({ profileId: "p-eligible", provider: "openai", model: "gpt-alt" });
  });

  it("after a move to the marked entry, uses the first different-model entry", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const codex = fakeExec();
    codex.invoke.mockResolvedValueOnce(failed()).mockResolvedValue(ok);
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [MARKED, SAME_MODEL, ELIGIBLE] },
      createCodex: () => codex,
    });
    const first = await ex.invoke({ ...base, agentStage: "planning" });
    expect(first.failure?.accountFallback).toEqual({ stage: "planning", from: "p-plan", to: "p-marked" });
    const check = await ex.invoke({ ...base, agentStage: "planning", otherRow: true, callKind: "plan-check" });
    expect(check.attribution).toMatchObject({ profileId: "p-eligible", model: "gpt-alt", provider: "openai" });
    expect(codex.invoke.mock.calls[1]![0]).toMatchObject({ model: "gpt-alt" });
    // The transient choice never enters the stage's own state.
    const next = await ex.invoke({ ...base, agentStage: "planning" });
    expect(next.attribution).toMatchObject({ profileId: "p-marked", model: "gpt-marked" });
    expect(codex.invoke.mock.calls[2]![0]).toMatchObject({ model: "gpt-marked" });
    log.mockRestore();
  });

  it.each([
    ["only the marked entry", [MARKED]],
    ["only same-model entries", [MARKED, SAME_MODEL]],
  ] as const)("after a move to the marked entry with %s, uses the moved-to account and model", async (_label, fallbacks) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const codex = fakeExec();
    codex.invoke.mockResolvedValueOnce(failed()).mockResolvedValue(ok);
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [...fallbacks] }, createCodex: () => codex,
    });
    await ex.invoke({ ...base, agentStage: "planning" });
    const check = await ex.invoke({ ...base, agentStage: "planning", otherRow: true, callKind: "plan-check" });
    expect(check.attribution).toMatchObject({ profileId: "p-marked", model: "gpt-marked" });
    expect(codex.invoke.mock.calls[1]![0]).toMatchObject({ model: "gpt-marked" });
    log.mockRestore();
  });

  it("after an overload fallback with no account move, skips entries with the fallback model", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fallbackModel = { ...MARKED, accountProfileId: "p-fallback", model: "gpt-fallback", otherRow: undefined };
    const codex = fakeExec();
    codex.invoke.mockResolvedValueOnce({ ...ok, failure: {
      category: "transient", code: "PROVIDER_OVERLOADED", stage: "planning",
      attempt: 1, retryable: false, message: "overloaded", evidence: { truncated: false },
    } }).mockResolvedValue(ok);
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [fallbackModel, ELIGIBLE, MARKED] },
      fallbackModels: { planning: "gpt-fallback" },
      createCodex: () => codex,
    });
    const first = await ex.invoke({ ...base, agentStage: "planning" });
    expect(first.failure?.modelFallback).toEqual({ stage: "planning", from: "gpt-plan", to: "gpt-fallback" });
    const check = await ex.invoke({ ...base, agentStage: "planning", otherRow: true, callKind: "plan-check" });
    expect(check.attribution).toMatchObject({ profileId: "p-eligible", model: "gpt-alt" });
    expect(codex.invoke.mock.calls[1]![0]).toMatchObject({ model: "gpt-alt" });
    log.mockRestore();
  });

  it("after a move to an unmarked fallback with the marked entry's model, skips it and uses the first different model", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const unmarkedSame = { ...MARKED, accountProfileId: "p-unmarked", otherRow: undefined };
    const codex = fakeExec();
    codex.invoke.mockResolvedValueOnce(failed()).mockResolvedValueOnce(failed()).mockResolvedValue(ok);
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [MARKED, unmarkedSame, ELIGIBLE] }, createCodex: () => codex,
    });
    await ex.invoke({ ...base, agentStage: "planning" });
    const second = await ex.invoke({ ...base, agentStage: "planning" });
    expect(second.failure?.accountFallback).toEqual({ stage: "planning", from: "p-marked", to: "p-unmarked" });
    const check = await ex.invoke({ ...base, agentStage: "planning", otherRow: true, callKind: "plan-check" });
    expect(check.attribution).toMatchObject({ profileId: "p-eligible", model: "gpt-alt" });
    expect(codex.invoke.mock.calls[2]![0]).toMatchObject({ model: "gpt-alt" });
    log.mockRestore();
  });

  it("after a second move away from the marked entry, uses the marked entry again", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const codex = fakeExec();
    codex.invoke.mockResolvedValueOnce(failed()).mockResolvedValueOnce(failed()).mockResolvedValue(ok);
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [MARKED, C] }, createCodex: () => codex,
    });
    await ex.invoke({ ...base, agentStage: "planning" });
    const second = await ex.invoke({ ...base, agentStage: "planning" });
    expect(second.failure?.accountFallback).toEqual({ stage: "planning", from: "p-marked", to: "p-c" });
    const check = await ex.invoke({ ...base, agentStage: "planning", otherRow: true, callKind: "plan-check" });
    expect(check.attribution).toMatchObject({ profileId: "p-marked", model: "gpt-marked" });
    log.mockRestore();
  });

  it("never moves the stage's account when an other-row call fails after a move", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const codex = fakeExec();
    codex.invoke.mockResolvedValueOnce(failed()).mockResolvedValueOnce(failed()).mockResolvedValue(ok);
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [MARKED] }, createCodex: () => codex,
    });
    const first = await ex.invoke({ ...base, agentStage: "planning" });
    expect(first.failure?.accountFallback).toEqual({ stage: "planning", from: "p-plan", to: "p-marked" });
    const check = await ex.invoke({ ...base, agentStage: "planning", otherRow: true, callKind: "plan-check" });
    expect(check.attribution).toMatchObject({ profileId: "p-marked", model: "gpt-marked" });
    expect(check.failure?.accountFallback).toBeUndefined();
    const next = await ex.invoke({ ...base, agentStage: "planning" });
    expect(next.attribution).toMatchObject({ profileId: "p-marked", model: "gpt-marked" });
    expect(codex.invoke.mock.calls[2]![0]).toMatchObject({ model: "gpt-marked" });
    log.mockRestore();
  });

  it("does not mark the other-row entry as used when no move has happened", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const codex = fakeExec();
    codex.invoke.mockResolvedValueOnce(ok).mockResolvedValueOnce(failed()).mockResolvedValue(ok);
    const ex = createStageExecutor({
      workspaceDir: "/tmp", legacy: fakeExec(), snapshot, auth: fakeAuth(),
      accountFallbacks: { planning: [MARKED] }, createCodex: () => codex,
    });
    const check = await ex.invoke({ ...base, agentStage: "planning", otherRow: true, callKind: "plan-check" });
    expect(check.attribution).toMatchObject({ profileId: "p-marked", model: "gpt-marked" });
    // A used marked entry would leave the planner with no fallback; it must still move there first.
    const first = await ex.invoke({ ...base, agentStage: "planning" });
    expect(first.failure?.accountFallback).toEqual({ stage: "planning", from: "p-plan", to: "p-marked" });
    log.mockRestore();
  });
});

describe("selectOtherRowAccount (AII-2562)", () => {
  const MARKED = {
    accountProfileId: "p-marked", profileRevision: 3, agent: "codex" as const,
    provider: "openai" as const, authMode: "openai-api-key" as const, model: "gpt-marked",
    otherRow: true as const,
  };
  const SAME_MODEL = { ...MARKED, accountProfileId: "p-same", otherRow: undefined };
  const FIRST_DIFFERENT = { ...MARKED, accountProfileId: "p-first", model: "gpt-alt", otherRow: undefined };
  const LATER = { ...MARKED, accountProfileId: "p-later", model: "gpt-later", otherRow: undefined };

  it("returns undefined without a fallback list", () => {
    expect(selectOtherRowAccount(undefined, "gpt-plan")).toBeUndefined();
  });

  it("uses the stage's own selection when no entry is marked, even when an unmarked entry has a different model", () => {
    expect(selectOtherRowAccount([FIRST_DIFFERENT, LATER], "gpt-plan")).toBeUndefined();
  });

  it("uses the first entry whose model differs from a marked list", () => {
    expect(selectOtherRowAccount([SAME_MODEL, FIRST_DIFFERENT, LATER, MARKED], "gpt-marked")).toBe(FIRST_DIFFERENT);
  });

  it("uses the first different-model entry even when the marked entry comes later", () => {
    expect(selectOtherRowAccount([FIRST_DIFFERENT, MARKED], "gpt-plan")).toBe(FIRST_DIFFERENT);
  });

  it("returns undefined from a marked list with no different model", () => {
    expect(selectOtherRowAccount([MARKED, SAME_MODEL], "gpt-marked")).toBeUndefined();
  });

  it("selects by model alone, so an account the planner has already used stays eligible", () => {
    // No used-account input exists: the first different-model entry wins even if it is a used one.
    expect(selectOtherRowAccount([MARKED, FIRST_DIFFERENT, LATER], "gpt-marked")).toBe(FIRST_DIFFERENT);
  });
});
