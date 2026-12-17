import os from "node:os";
import fsPromises from "node:fs/promises";
import { BAD_REQUEST_RESUME_PROMPT } from "../pipeline/retry-backoff.js";
import { parse as parseToml } from "smol-toml";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn as realSpawn, execFileSync, type spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { codexModelCatalogArgs, CHATGPT_PLAN_PROVIDER, CODEX_SHELL_ENV_EXCLUDE, CodexExecutor, chatgptPlanProviderArgs, openrouterProviderArgs, CodexPlanningPolicyUnprovenError, CodexRecoveryRequiredError, matchesSchema, type CodexExecutorOptions } from "../pipeline/codex-executor.js";
import { buildModelInvocationEnv, ModelAuthClientError, type ModelAuthClient, type ModelInvocation } from "../model-auth-client.js";
import { DEFAULT_RETRY_POLICY } from "../pipeline/retry-backoff.js";
import { READ_ONLY_TOOL_PARAMS } from "../pipeline/steps/read-only-tools.js";
import { createCodexPlanningDriver, type CodexProtocolDriver, type CodexTransportResult, type CodexTransportRunInput } from "../pipeline/codex-planning-adapter.js";
import type { InvokeParams } from "../pipeline/types.js";
import { testDir, testTempRoot } from "./helpers/test-dir.js";

const SYNTHETIC_KEY = "synthetic-codex-api-key-0000";
const VERDICT_SCHEMA = {
  type: "object",
  properties: { approved: { type: "boolean" }, summary: { type: "string" } },
  required: ["approved", "summary"],
  additionalProperties: false,
};

const ev = (o: unknown): string => JSON.stringify(o);
const message = (text: string): string[] => [
  ev({ type: "thread.started", thread_id: "t1" }),
  ev({ type: "turn.started" }),
  ev({ type: "item.completed", item: { id: "m1", type: "agent_message", text } }),
  ev({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
];
const verdict = (v: unknown): string[] => message(JSON.stringify(v));
const commandStarted = ev({ type: "item.started", item: { id: "c1", type: "command_execution", command: "touch x", status: "in_progress" } });

interface Script {
  stdinError?: boolean;
  writeSession?: (env: Record<string, string>) => void;
  stdout?: string[];
  stderr?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  /** Never emits close on its own (hangs until signalled). */
  hang?: boolean;
  /** Which signals the fake honours by closing. */
  dieOn?: NodeJS.Signals[];
  error?: NodeJS.ErrnoException;
}

interface Spawned {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  stdin: string;
  signals: NodeJS.Signals[];
}

function makeSpawn(scripts: Script[], log: Spawned[], onSpawn?: () => void): typeof spawn {
  return ((cmd: string, args: string[], opts: { env: Record<string, string>; cwd?: string }) => {
    const script = scripts[log.length] ?? scripts[scripts.length - 1];
    const rec: Spawned = { cmd, args, env: opts.env, cwd: opts.cwd, stdin: "", signals: [] };
    log.push(rec);
    onSpawn?.();
    script.writeSession?.(opts.env);
    const proc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const stdin = new PassThrough();
    stdin.on("data", (d: Buffer) => (rec.stdin += d.toString()));
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const closeWith = (code: number | null, sig: NodeJS.Signals | null): void => {
      stdout.end();
      stderr.end();
      proc.emit("close", code, sig);
    };
    Object.assign(proc, {
      stdin,
      stdout,
      stderr,
      pid: undefined,
      kill: (sig: NodeJS.Signals) => {
        rec.signals.push(sig);
        if ((script.dieOn ?? []).includes(sig)) setImmediate(() => closeWith(null, sig));
        return true;
      },
      unref: () => {},
    });
    setImmediate(() => {
      if (script.error) {
        proc.emit("error", script.error);
        return;
      }
      for (const line of script.stdout ?? []) stdout.write(`${line}\n`);
      if (script.stderr) stderr.write(script.stderr);
      if (script.stdinError) stdin.emit("error", new Error("EPIPE"));
      if (!script.hang) setImmediate(() => closeWith(script.exitCode === undefined ? 0 : script.exitCode, script.signal ?? null));
    });
    return proc;
  }) as unknown as typeof spawn;
}

interface FakeAuth {
  client: Pick<ModelAuthClient, "invoke">;
  events: string[];
  checkpointFails: boolean;
}

function makeAuth(opts: { mode?: "api" | "subscription"; checkpointFails?: boolean } = {}): FakeAuth {
  const events: string[] = [];
  let uncertain = false;
  let busy = false;
  const state: FakeAuth = {
    events,
    checkpointFails: opts.checkpointFails ?? false,
    client: {
      async invoke<T>(profileId: string, run: (i: ModelInvocation) => Promise<T>): Promise<T> {
        events.push(`invoke:${profileId}`);
        if (uncertain) throw new ModelAuthClientError("checkpoint_uncertain", { profileId });
        if (busy) throw new ModelAuthClientError("invocation_in_progress", { profileId });
        busy = true;
        const env: Record<string, string> =
          opts.mode === "subscription" ? { PATH: "/usr/bin", CODEX_HOME: "/tmp/synthetic-auth" } : { PATH: "/usr/bin", CODEX_API_KEY: SYNTHETIC_KEY };
        let result: T | undefined;
        let failure: unknown;
        let failed = false;
        try {
          result = await run({ env, strippedKeys: [] });
        } catch (e) {
          failed = true;
          failure = e;
        }
        events.push("checkpoint");
        busy = false;
        if (state.checkpointFails) {
          uncertain = true;
          throw new ModelAuthClientError("checkpoint_uncertain", { profileId });
        }
        if (failed) throw failure;
        return result as T;
      },
    },
  };
  return state;
}

let workspace: string;
beforeEach(() => {
  workspace = testDir("codex-ws");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

function make(scripts: Script[], extra: Partial<CodexExecutorOptions> = {}, auth = makeAuth()) {
  const log: Spawned[] = [];
  const sleeps: number[] = [];
  const executor = new CodexExecutor(workspace, {
    auth: auth.client,
    profileId: "profile-1",
    allowRepositoryWrites: true,
    spawnImpl: makeSpawn(scripts, log),
    sleepImpl: async (ms) => void sleeps.push(ms),
    termWaitMs: 40,
    killWaitMs: 40,
    ...extra,
  });
  return { executor, log, sleeps, auth };
}

const base = { prompt: "do the thing", model: "gpt-synthetic", stage: "implement" };
/** Each invoke starts its own loopback meter on a random port; normalize the port to compare invocations. */
const normalizeMeterPort = (args: string[]): string[] =>
  args.map((arg) => arg.replace(/(model_providers\.openrouter\.base_url="http:\/\/127\.0\.0\.1:)\d+(\/api\/v1")/, "$1<port>$2"));
const retry = { retry: { policy: { ...DEFAULT_RETRY_POLICY, requestRetries: 2, backoffInitialMs: 1, backoffMaxMs: 5 }, toolUseIsSafe: false } };

describe("CodexExecutor result contract", () => {
  it.each(["implementation", "planning", "review"] as const)("routes OpenRouter in %s", async (agentStage) => {
    const selected = buildModelInvocationEnv({
      authMode: "openrouter-api-key",
      secret: { kind: "api-key", apiKey: SYNTHETIC_KEY },
      inheritedEnv: {},
    });
    let config: string | undefined;
    const run = vi.fn<CodexProtocolDriver["run"]>(async (input) => {
      expect(input.modelProvider).toBe("openrouter");
      expect(input.model).toBe("deepseek/deepseek-v4.1-flash-1017");
      config = readFileSync(join(log[0].env.CODEX_HOME, "config.toml"), "utf8");
      return {
        result: { stdout: "done", stderr: "", exitCode: 0, tokensUsed: 0,
          terminalStatus: { subtype: "success", isError: false }, signal: null },
        sawUnsafe: false, stopReason: null,
      };
    });
    const { executor, log } = make([agentStage === "implementation" ? { stdout: message("done") } : { hang: true, dieOn: ["SIGTERM"] }], {
      auth: { invoke: async (_id, cb) => cb({ ...selected, codexProvider: "openrouter", env: { ...selected.env, CODEX_API_KEY: "synthetic-collision", OPENAI_BASE_URL: "http://127.0.0.1:8080/v1" } }) },
      ...(agentStage !== "implementation" ? { protocolDriver: { policy: agentStage, run } } : {}),
    });
    const result = await executor.invoke({ ...base, model: "deepseek/deepseek-v4.1-flash-1017", agentStage, openrouterBaseUrl: "http://127.0.0.1:39999/api/v1" });
    expect(result.terminalStatus?.isError).toBe(false);
    const args = log[0].args;
    const policyArg = args.find((arg) => arg.startsWith("shell_environment_policy.exclude="));
    expect(policyArg).toBeDefined();
    const excluded = JSON.parse(policyArg!.slice("shell_environment_policy.exclude=".length)) as string[];
    const credentialNames = Object.keys(selected.env).filter((name) => selected.env[name] === SYNTHETIC_KEY);
    expect(credentialNames).toEqual(expect.arrayContaining(["OPENROUTER_API_KEY", "ANTHROPIC_AUTH_TOKEN"]));
    for (const name of credentialNames) {
      expect(log[0].env[name]).toBe(SYNTHETIC_KEY);
      expect(excluded).toContain(name);
    }
    for (const pair of [
      'model_provider="openrouter"',
      'model_providers.openrouter.name="OpenRouter"',
      'model_providers.openrouter.env_key="OPENROUTER_API_KEY"',
      'model_providers.openrouter.wire_api="responses"',
      'model_providers.openrouter.requires_openai_auth=false',
      'model_providers.openrouter.supports_websockets=false',
    ]) expect(args).toContain(pair);
    // The stage-supplied URL routes this invocation through the loopback meter.
    expect(args).toContainEqual('model_providers.openrouter.base_url="http://127.0.0.1:39999/api/v1"');
    expect(args.join(" ")).not.toMatch(/openai_api_key|chatgpt_plan|openai_base_url/);
    expect(args.join(" ")).not.toContain(SYNTHETIC_KEY);
    expect(args.join(" ")).toContain("deepseek/deepseek-v4.1-flash-1017");
    expect(args.some((arg) => arg.startsWith("model_catalog_json="))).toBe(true);
    if (agentStage !== "implementation") {
      expect(args).toContain(`model_catalog_json=${JSON.stringify(join(log[0].env.CODEX_HOME, "codex-model-catalog.json"))}`);
      expect(config).not.toContain("model_catalog_json");
      expect(parseToml(config!)).toMatchObject({
        model: "deepseek/deepseek-v4.1-flash-1017",
        model_provider: "openrouter",
        model_providers: { openrouter: {
          name: "OpenRouter",
          env_key: "OPENROUTER_API_KEY", wire_api: "responses",
          requires_openai_auth: false, supports_websockets: false,
        } },
      });
      expect((parseToml(config!) as { model_providers: { openrouter: { base_url: string } } }).model_providers.openrouter.base_url)
        .toBe("http://127.0.0.1:39999/api/v1");
      expect(Object.keys((parseToml(config!) as { model_providers: object }).model_providers)).toEqual(["openrouter"]);
      expect(config).not.toContain(SYNTHETIC_KEY);
      expect(config).not.toContain("openai_base_url");
    }
  });

  it.each(["implementation", "planning", "review"] as const)("rejects unsafe OPENAI_BASE_URL for OpenRouter in %s before spawn", async (agentStage) => {
    const run = vi.fn<CodexProtocolDriver["run"]>();
    const { executor, log } = make([], {
      auth: { invoke: async (_id, cb) => cb({
        codexProvider: "openrouter", strippedKeys: [],
        env: { OPENROUTER_API_KEY: SYNTHETIC_KEY, OPENAI_BASE_URL: "https://openrouter.ai/api/v1" },
      }) },
      ...(agentStage !== "implementation" ? { protocolDriver: { policy: agentStage, run } } : {}),
    });
    await expect(executor.invoke({ ...base, agentStage })).rejects.toThrow(/OPENAI_BASE_URL/);
    expect(log).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it("returns a success result with nullable usage preserved and the prompt on stdin", async () => {
    const { executor, log } = make([{ stdout: message("done") }]);
    const result = await executor.invoke(base);
    expect(result.terminalStatus?.subtype).toBe("success");
    expect(result.stdout).toBe("done");
    expect(result.attempts).toBe(1);
    expect(result.failure).toBeUndefined();
    expect(log[0].stdin).toBe("do the thing");
    expect(log[0].args).not.toContain("do the thing");
  });

  it("passes the selected synthetic provider URL to codex exec through trusted config", async () => {
    const auth: Pick<ModelAuthClient, "invoke"> = {
      invoke: async (_id, cb) => cb({ env: { PATH: "/usr/bin", CODEX_API_KEY: SYNTHETIC_KEY, OPENAI_BASE_URL: "http://local-feedback-provider:8080/v1" }, strippedKeys: [] }),
    };
    const { executor, log } = make([{ stdout: message("done") }], {}, { client: auth, events: [], checkpointFails: false });
    await executor.invoke(base);
    expect(log[0].args).toContain("-c");
    expect(log[0].args).toContain('openai_base_url="http://local-feedback-provider:8080/v1"');
  });

  it("rejects unsafe selected provider URLs before spawning codex", async () => {
    const cases = [
      "https://local-feedback-provider:8080/v1",
      "http://user@local-feedback-provider:8080/v1",
      "http://local-feedback-provider:8080/v1?x=1",
      "http://local-feedback-provider:8080/v1#x",
      "http://local-feedback-provider:8080/",
      "http://evil.example:8080/v1",
      "http://local-feedback-provider:0/v1",
    ];
    for (const url of cases) {
      const log: Spawned[] = [];
      const auth: Pick<ModelAuthClient, "invoke"> = {
        invoke: async (_id, cb) => cb({ env: { PATH: "/usr/bin", CODEX_API_KEY: SYNTHETIC_KEY, OPENAI_BASE_URL: url }, strippedKeys: [] }),
      };
      const executor = new CodexExecutor(workspace, {
        auth,
        profileId: "profile-1",
        allowRepositoryWrites: true,
        spawnImpl: makeSpawn([{ stdout: message("done") }], log),
        sleepImpl: async () => {},
      });
      const error = await executor.invoke(base).catch((e: unknown) => e);
      expect(error, url).toBeInstanceOf(Error);
      expect(error, url).not.toBeInstanceOf(CodexRecoveryRequiredError);
      expect((error as Error).message, url).toMatch(/OPENAI_BASE_URL/);
      expect(log, url).toEqual([]);
    }
  });

  it("keeps usage null when the provider reports none", async () => {
    const { executor } = make([{ stdout: [ev({ type: "turn.started" }), ev({ type: "turn.completed" })] }]);
    const result = await executor.invoke(base);
    expect(result.telemetry?.tokensIn).toBeNull();
    expect(result.telemetry?.costUsd).toBeNull();
  });
});

describe("structured verdict validation", () => {
  const params = { ...base, stage: "review", jsonSchema: VERDICT_SCHEMA, expectsStructuredOutput: true, ...READ_ONLY_TOOL_PARAMS };

  it("accepts a valid verdict", async () => {
    const { executor } = make([{ stdout: verdict({ approved: true, summary: "ok" }) }]);
    const result = await executor.invoke(params);
    expect(result.failure).toBeUndefined();
    expect(result.structuredOutput).toEqual({ approved: true, summary: "ok" });
  });

  it.each([
    ["prose", message("looks good to me")],
    ["missing required key", verdict({ approved: true })],
    ["wrong type", verdict({ approved: "yes", summary: "ok" })],
    ["extra property", verdict({ approved: true, summary: "ok", extra: 1 })],
    ["array", message("[]")],
    ["no final message", [ev({ type: "turn.started" }), ev({ type: "turn.completed" })]],
  ])("rejects %s as invalid output", async (_name, stdout) => {
    const { executor } = make([{ stdout }]);
    const result = await executor.invoke(params);
    expect(result.failure?.category).toBe("invalid_output");
    expect(result.structuredOutput).toBeUndefined();
  });

  it("matchesSchema covers enum, items and nested required", () => {
    const schema = { type: "object", properties: { xs: { type: "array", items: { type: "string", enum: ["a", "b"] } } }, required: ["xs"] };
    expect(matchesSchema({ xs: ["a"] }, schema)).toBe(true);
    expect(matchesSchema({ xs: ["c"] }, schema)).toBe(false);
    expect(matchesSchema({}, schema)).toBe(false);
  });

  it.each(["constructor", "toString", "valueOf", "hasOwnProperty"])("rejects own property %s under additionalProperties", (key) => {
    const strict = { type: "object", properties: { a: { type: "string" } }, additionalProperties: false };
    expect(matchesSchema({ a: "x" }, strict)).toBe(true);
    expect(matchesSchema({ a: "x", [key]: "y" }, strict)).toBe(false);
    const typed = { type: "object", properties: { a: { type: "string" } }, additionalProperties: { type: "number" } };
    expect(matchesSchema({ a: "x", [key]: 1 }, typed)).toBe(true);
    expect(matchesSchema({ a: "x", [key]: "y" }, typed)).toBe(false);
  });

  it.each(["constructor", "toString", "valueOf"])("rejects a verdict carrying own key %s", async (key) => {
    const { executor } = make([{ stdout: verdict({ approved: true, summary: "ok", [key]: "x" }) }]);
    const result = await executor.invoke(params);
    expect(result.failure?.category).toBe("invalid_output");
    expect(result.structuredOutput).toBeUndefined();
  });

  it("writes the output schema outside the workspace and removes it afterwards", async () => {
    const { executor, log } = make([{ stdout: verdict({ approved: true, summary: "ok" }) }]);
    await executor.invoke(params);
    const schemaPath = log[0].args[log[0].args.indexOf("--output-schema") + 1];
    expect(schemaPath.startsWith(workspace)).toBe(false);
    expect(existsSync(schemaPath)).toBe(false);
  });
});

describe("pinned configuration and sandbox", () => {
  it("pins provider, model and isolation on argv with no Claude or bypass flags", async () => {
    const { executor, log } = make([{ stdout: message("ok") }]);
    await executor.invoke({ ...base, jsonSchema: VERDICT_SCHEMA, tools: ["Bash(curl *)"], maxTurns: 3 });
    const args = log[0].args;
    expect(log[0].cmd).toBe("codex");
    expect(args[0]).toBe("exec");
    for (const flag of ["--json", "--ignore-user-config", "--ignore-rules", "--output-schema"]) expect(args).toContain(flag);
    expect(args[args.indexOf("--model") + 1]).toBe("gpt-synthetic");
    expect(args[args.indexOf("-c") + 1]).toBe('model_provider="openai"');
    expect(args.indexOf("-c")).toBeGreaterThan(args.indexOf("--ignore-rules"));
    expect(args[args.length - 1]).toBe("-");
    const joined = args.join(" ");
    for (const banned of ["--tools", "--allowed-tools", "--max-turns", "--dangerously", "bypass", "full-auto", "danger-full-access", "--dangerously-skip-permissions"]) {
      expect(joined).not.toContain(banned);
    }
  });

  it("uses the selected invocation env only, and no secret reaches argv", async () => {
    vi.stubEnv("OPENAI_API_KEY", "ambient-should-not-leak");
    const { executor, log } = make([{ stdout: message("ok") }]);
    await executor.invoke(base);
    expect(log[0].env).toEqual({ PATH: "/usr/bin", CODEX_API_KEY: SYNTHETIC_KEY });
    expect(log[0].args.join(" ")).not.toContain(SYNTHETIC_KEY);
  });

  it("uses read-only for restricted calls and workspace-write otherwise", async () => {
    const ro = make([{ stdout: message("ok") }]);
    await ro.executor.invoke({ ...base, ...READ_ONLY_TOOL_PARAMS });
    expect(ro.log[0].args[ro.log[0].args.indexOf("--sandbox") + 1]).toBe("read-only");
    const rw = make([{ stdout: message("ok") }]);
    await rw.executor.invoke(base);
    expect(rw.log[0].args[rw.log[0].args.indexOf("--sandbox") + 1]).toBe("workspace-write");
  });

  it("derives the sandbox from the fixed agentStage, not from builtinTools or caller args", async () => {
    const argsFor = async (extra: Partial<InvokeParams>): Promise<string[]> => {
      const { executor, log } = make([{ stdout: message("ok") }]);
      await executor.invoke({ ...base, ...extra });
      return log[0].args;
    };
    const impl = await argsFor({ agentStage: "implementation", ...READ_ONLY_TOOL_PARAMS });
    expect(impl[impl.indexOf("--sandbox") + 1]).toBe("workspace-write");
    const none = await argsFor({});
    expect(none[none.indexOf("--sandbox") + 1]).toBe("workspace-write");
    // Review never falls back to `exec`: it needs its own restricted driver (AII-1438).
    const { executor, log } = make([{ stdout: message("ok") }]);
    await expect(executor.invoke({ ...base, agentStage: "review" })).rejects.toMatchObject({ code: "CODEX_PLANNING_POLICY_UNPROVEN" });
    expect(log).toHaveLength(0);
  });

  it("refuses planning before any auth checkout or spawn rather than shipping an unproven policy", async () => {
    const { executor, log, auth } = make([{ stdout: message("ok") }]);
    const err = await executor.invoke({ ...base, agentStage: "planning" }).catch((e) => e);
    expect(err).toBeInstanceOf(CodexPlanningPolicyUnprovenError);
    expect(err.code).toBe("CODEX_PLANNING_POLICY_UNPROVEN");
    expect(log).toHaveLength(0);
    expect(auth.events).toEqual([]);
  });

  it("maps a rejected pinned option to a config failure without a second spawn", async () => {
    const { executor, log } = make([{ exitCode: 2, stderr: "error: unexpected argument '--ignore-rules' found" }]);
    const result = await executor.invoke({ ...base, ...retry });
    expect(result.failure).toMatchObject({ category: "config", code: "CODEX_CONFIG_REJECTED", retryable: false });
    expect(log).toHaveLength(1);
  });

  it("classifies a missing binary as config and never retries", async () => {
    const { executor, log } = make([{ error: Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }) }]);
    await expect(executor.invoke({ ...base, ...retry })).rejects.toMatchObject({ failure: { category: "config" } });
    expect(log).toHaveLength(1);
  });
});

describe("failure classification and retry safety", () => {
  it("retries a transient failure before any tool event on the same profile", async () => {
    const { executor, log, sleeps, auth } = make([
      { exitCode: 1, stderr: "stream error: 503 service unavailable", stdout: [ev({ type: "turn.started" })] },
      { stdout: message("ok") },
    ]);
    const result = await executor.invoke({ ...base, ...retry });
    expect(result.attempts).toBe(2);
    expect(result.failure).toBeUndefined();
    expect(log).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(auth.events.filter((e) => e.startsWith("invoke:"))).toEqual(["invoke:profile-1", "invoke:profile-1"]);
  });

  it("bounds retries by the policy", async () => {
    const { executor, log } = make([{ exitCode: 1, stderr: "503" }]);
    const result = await executor.invoke({ ...base, ...retry });
    expect(log).toHaveLength(3);
    expect(result.failure?.category).toBe("transient");
  });

  it.each([
    ["command", [commandStarted]],
    ["file change", [ev({ type: "item.completed", item: { id: "f", type: "file_change", changes: [{}] } })]],
    ["mcp call", [ev({ type: "item.started", item: { id: "x", type: "mcp_tool_call", server: "s", tool: "t" } })]],
    ["unknown item", [ev({ type: "item.started", item: { id: "u", type: "future_thing" } })]],
    ["dropped line", ["{not json"]],
  ])("never replays after %s", async (_n, stdout) => {
    const { executor, log } = make([{ exitCode: 1, stderr: "503", stdout }, { stdout: message("ok") }]);
    const result = await executor.invoke({ ...base, ...retry });
    expect(log).toHaveLength(1);
    expect(result.failure?.category).toBe("transient");
  });

  it("does not retry without a retry policy", async () => {
    const { executor, log } = make([{ exitCode: 1, stderr: "503" }, { stdout: message("ok") }]);
    await executor.invoke(base);
    expect(log).toHaveLength(1);
  });

  it("never retries or switches profile on an auth failure", async () => {
    const { executor, log, auth } = make([{ exitCode: 1, stderr: "401 invalid x-api-key" }, { stdout: message("ok") }]);
    const result = await executor.invoke({ ...base, ...retry });
    expect(result.failure?.category).toBe("auth");
    expect(log).toHaveLength(1);
    expect(auth.events).toEqual(["invoke:profile-1", "checkpoint"]);
  });

  it("redacts the credential from stderr and the final message", async () => {
    const { executor } = make([{ exitCode: 1, stderr: `boom ${SYNTHETIC_KEY}`, stdout: message(`echo ${SYNTHETIC_KEY}`) }]);
    const result = await executor.invoke(base);
    expect(JSON.stringify(result)).not.toContain(SYNTHETIC_KEY);
  });

  it("retries a transient stdin EPIPE (child never consumed the prompt) once safe", async () => {
    // First child exits without reading; the second succeeds.
    const log: Spawned[] = [];
    const inner = makeSpawn([{ stdout: message("ok") }], log);
    let calls = 0;
    const spawnImpl = ((c: string, a: string[], o: { env: Record<string, string> }) => {
      const proc = inner(c, a, o as never) as unknown as ChildProcessWithoutNullStreams;
      if (calls++ === 0) setImmediate(() => proc.stdin.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" })));
      return proc;
    }) as unknown as typeof spawn;
    const auth = makeAuth();
    const executor = new CodexExecutor(workspace, { auth: auth.client, profileId: "p", allowRepositoryWrites: true, spawnImpl, sleepImpl: async () => {}, termWaitMs: 20, killWaitMs: 20 });
    // The fake dies on SIGTERM only if told to; give the first child a way out.
    const result = await executor.invoke({ ...base, ...retry });
    expect(result.attempts).toBe(2);
  });

  it.each([
    ["configuration", "error: unexpected argument '--ignore-user-config' found", "config"],
    ["authentication", "401 invalid x-api-key", "auth"],
  ])("fails closed on %s rejection combined with stdin EPIPE without retrying", async (_name, stderr, category) => {
    const log: Spawned[] = [];
    const inner = makeSpawn([{ exitCode: 2, stderr }, { stdout: message("ok") }], log);
    const spawnImpl = ((c: string, a: string[], o: { env: Record<string, string> }) => {
      const proc = inner(c, a, o as never) as unknown as ChildProcessWithoutNullStreams;
      setImmediate(() => proc.stdin.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" })));
      return proc;
    }) as unknown as typeof spawn;
    const auth = makeAuth();
    const executor = new CodexExecutor(workspace, { auth: auth.client, profileId: "p", allowRepositoryWrites: true, spawnImpl, sleepImpl: async () => {}, termWaitMs: 40, killWaitMs: 40 });
    const result = await executor.invoke({ ...base, ...retry });
    expect(log).toHaveLength(1);
    expect(result.failure?.category).toBe(category);
    expect(result.attempts).toBe(1);
    expect(auth.events).toEqual(["invoke:p", "checkpoint"]);
  });
});

describe("timeout, cancellation and termination", () => {
  afterEach(() => vi.restoreAllMocks());

  it("terminates on timeout with INVOCATION_TIMEOUT and keeps partial telemetry", async () => {
    const partial = [ev({ type: "turn.started" }), ev({ type: "item.completed", item: { id: "m", type: "agent_message", text: "partial" } })];
    const { executor, log } = make([{ stdout: partial, hang: true, dieOn: ["SIGTERM"] }], { nowImpl: () => 0 });
    const result = await executor.invoke({ ...base, invocationTimeoutMs: 30 });
    expect(result.failure).toMatchObject({ code: "INVOCATION_TIMEOUT", retryable: false });
    expect(result.stdout).toBe("partial");
    expect(result.telemetry).toBeDefined();
    expect(log[0].signals).toEqual(["SIGTERM"]);
  });

  it("escalates TERM to KILL and still resolves once the child dies", async () => {
    const { executor, log } = make([{ hang: true, dieOn: ["SIGKILL"] }], { nowImpl: () => 0 });
    const result = await executor.invoke({ ...base, invocationTimeoutMs: 20 });
    expect(result.failure?.code).toBe("INVOCATION_TIMEOUT");
    expect(log[0].signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("classifies operator cancellation as cancelled", async () => {
    const ac = new AbortController();
    const { executor, log } = make([{ hang: true, dieOn: ["SIGTERM"] }], { cancelSignal: ac.signal });
    const pending = executor.invoke(base);
    setTimeout(() => ac.abort(), 20);
    const result = await pending;
    expect(result.failure).toMatchObject({ category: "cancelled" });
    expect(log[0].signals[0]).toBe("SIGTERM");
  });

  it("cancels immediately when already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const { executor } = make([{ hang: true, dieOn: ["SIGTERM"] }], { cancelSignal: ac.signal });
    expect((await executor.invoke(base)).failure?.category).toBe("cancelled");
  });

  it("holds for recovery when the child ignores TERM and KILL, and refuses the next invocation", async () => {
    const { executor, log, auth } = make([{ hang: true, dieOn: [] }], { nowImpl: () => 0 });
    await expect(executor.invoke({ ...base, invocationTimeoutMs: 10 })).rejects.toBeInstanceOf(CodexRecoveryRequiredError);
    expect(log[0].signals).toEqual(["SIGTERM", "SIGKILL"]);
    // No session read/checkpoint while the child may still be alive.
    expect(auth.events).toEqual(["invoke:profile-1"]);
    await expect(executor.invoke(base)).rejects.toMatchObject({ reason: "held" });
    expect(log).toHaveLength(1);
  });

  it("keeps the shared profile held so no second executor can invoke while the child may live", async () => {
    const auth = makeAuth({ mode: "subscription" });
    const first = make([{ hang: true, dieOn: [] }], { nowImpl: () => 0 }, auth);
    await expect(first.executor.invoke({ ...base, invocationTimeoutMs: 10 })).rejects.toMatchObject({ reason: "child_not_terminated" });
    const second = make([{ stdout: message("ok") }], {}, auth);
    await expect(second.executor.invoke(base)).rejects.toMatchObject({ category: "invocation_in_progress" });
    expect(second.log).toHaveLength(0);
    expect(auth.events.filter((e) => e === "checkpoint")).toHaveLength(0);
  });

  it("signals the whole process group when the child has a pid", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(((_pid: number, sig: NodeJS.Signals | number) => {
      if (sig === 0) {
        const err = Object.assign(new Error("gone"), { code: "ESRCH" });
        throw err;
      }
      return true;
    }) as typeof process.kill);
    const log: Spawned[] = [];
    const inner = makeSpawn([{ hang: true }], log);
    const spawnImpl = ((c: string, a: string[], o: never) => {
      const proc = inner(c, a, o) as unknown as ChildProcessWithoutNullStreams & EventEmitter;
      Object.assign(proc, { pid: 4242 });
      // The group-wide TERM is what ends it.
      killSpy.mockImplementation(((_pid: number, sig: NodeJS.Signals | number) => {
        if (sig === "SIGTERM") setImmediate(() => proc.emit("close", null, "SIGTERM"));
        if (sig === 0) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        return true;
      }) as typeof process.kill);
      return proc;
    }) as unknown as typeof spawn;
    const auth = makeAuth();
    const executor = new CodexExecutor(workspace, { auth: auth.client, profileId: "p", allowRepositoryWrites: true, spawnImpl, termWaitMs: 50, killWaitMs: 50, nowImpl: () => 0 });
    const result = await executor.invoke({ ...base, invocationTimeoutMs: 10 });
    expect(result.failure?.code).toBe("INVOCATION_TIMEOUT");
    expect(killSpy).toHaveBeenCalledWith(-4242, "SIGTERM");
  });
});

describe("auth and checkpoint ordering", () => {
  it.each(["api", "subscription"] as const)("checkpoints after the child exits and before invoke resolves (%s)", async (mode) => {
    const auth = makeAuth({ mode });
    const order = auth.events;
    const log: Spawned[] = [];
    const executor = new CodexExecutor(workspace, {
      auth: auth.client,
      profileId: "profile-1",
      allowRepositoryWrites: true,
      spawnImpl: makeSpawn([{ stdout: message("ok") }], log, () => order.push("spawn")),
    });
    await executor.invoke(base);
    expect(order).toEqual(["invoke:profile-1", "spawn", "checkpoint"]);
    if (mode === "subscription") expect(log[0].env.CODEX_HOME).toBe("/tmp/synthetic-auth");
    else expect(log[0].env.CODEX_API_KEY).toBe(SYNTHETIC_KEY);
  });

  it("checkpoints even when the run fails", async () => {
    const auth = makeAuth();
    const { executor } = make([{ error: Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }) }], {}, auth);
    await expect(executor.invoke(base)).rejects.toBeDefined();
    expect(auth.events).toEqual(["invoke:profile-1", "checkpoint"]);
  });

  it("holds when the checkpoint acknowledgement is uncertain and starts no next invocation", async () => {
    const auth = makeAuth({ checkpointFails: true });
    const { executor, log } = make([{ stdout: message("ok") }], {}, auth);
    await expect(executor.invoke(base)).rejects.toMatchObject({ category: "checkpoint_uncertain" });
    await expect(executor.invoke(base)).rejects.toBeInstanceOf(CodexRecoveryRequiredError);
    expect(log).toHaveLength(1);
  });
});

describe("publication credential guard", () => {
  const tokenized = "https://x-access-token:synthetic-write-token@github.com/acme/app.git";
  const originOf = (): string => execFileSync("git", ["remote", "get-url", "origin"], { cwd: workspace, encoding: "utf-8" }).trim();

  beforeEach(() => {
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    execFileSync("git", ["remote", "add", "origin", tokenized], { cwd: workspace });
  });

  const guarded = (scripts: Script[], extra: Partial<CodexExecutorOptions> = {}, seen?: string[]) => {
    const auth = makeAuth();
    const log: Spawned[] = [];
    const executor = new CodexExecutor(workspace, {
      auth: auth.client,
      profileId: "p",
      spawnImpl: makeSpawn(scripts, log, () => seen?.push(originOf())),
      sleepImpl: async () => {},
      termWaitMs: 30,
      killWaitMs: 30,
      ...extra,
    });
    return { executor, log };
  };

  it("strips the credential during the run and restores it on success", async () => {
    const seen: string[] = [];
    const { executor } = guarded([{ stdout: message("ok") }], {}, seen);
    await executor.invoke(base);
    expect(seen).toEqual(["https://github.com/acme/app.git"]);
    expect(originOf()).toBe(tokenized);
  });

  it("restores on failure, timeout and cancel", async () => {
    await guarded([{ exitCode: 1, stderr: "boom" }]).executor.invoke(base);
    expect(originOf()).toBe(tokenized);
    // Frozen clock: real startup delay must not consume the 10 ms budget before spawn.
    await guarded([{ hang: true, dieOn: ["SIGTERM"] }], { nowImpl: () => 0 }).executor.invoke({ ...base, invocationTimeoutMs: 10 });
    expect(originOf()).toBe(tokenized);
    const ac = new AbortController();
    ac.abort();
    await guarded([{ hang: true, dieOn: ["SIGTERM"] }], { cancelSignal: ac.signal }).executor.invoke(base);
    expect(originOf()).toBe(tokenized);
  });

  it("restores after a spawn failure", async () => {
    const { executor } = guarded([{ error: Object.assign(new Error("x"), { code: "ENOENT" }) }]);
    await expect(executor.invoke(base)).rejects.toBeDefined();
    expect(originOf()).toBe(tokenized);
  });

  it("leaves the origin protected when the child cannot be proven stopped", async () => {
    const { executor } = guarded([{ hang: true, dieOn: [] }], { nowImpl: () => 0 });
    await expect(executor.invoke({ ...base, invocationTimeoutMs: 10 })).rejects.toBeInstanceOf(CodexRecoveryRequiredError);
    expect(originOf()).toBe("https://github.com/acme/app.git");
  });

  it("does not touch the origin when repository writes are allowed", async () => {
    const seen: string[] = [];
    const { executor } = guarded([{ stdout: message("ok") }], { allowRepositoryWrites: true }, seen);
    await executor.invoke(base);
    expect(seen).toEqual([tokenized]);
  });

  it("marks guard failures notASpawnFailure and spawns nothing", async () => {
    writeFileLock();
    const { executor, log } = guarded([{ stdout: message("ok") }]);
    await expect(executor.invoke(base)).rejects.toMatchObject({ notASpawnFailure: true });
    expect(log).toHaveLength(0);
  });

  function writeFileLock(): void {
    execFileSync("touch", [join(workspace, ".git", "config.lock")]);
    expect(readFileSync(join(workspace, ".git", "config.lock"), "utf-8")).toBe("");
  }
});

const SHELL_POLICY = `shell_environment_policy.exclude=${JSON.stringify(CODEX_SHELL_ENV_EXCLUDE)}`;

describe("shell environment exclude list (AII-1193)", () => {
  it("names exactly the credential variables, in order", () => {
    expect([...CODEX_SHELL_ENV_EXCLUDE]).toEqual(["CODEX_API_KEY", "CODEX_HOME", "CHATGPT_PLAN_ACCESS_TOKEN", "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENROUTER_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);
  });
});

describe("default exec path is unchanged (AII-1001)", () => {
  it("passes the exact pinned exec argv and never selects the app-server transport", async () => {
    const { executor, log } = make([{ stdout: message("done") }]);
    await executor.invoke({ ...base, builtinTools: ["Read"] });
    expect(log[0].cmd).toBe("codex");
    expect(log[0].args).toEqual([
      "exec", "--json", "--ignore-user-config", "--ignore-rules", "--model", "gpt-synthetic", "-c", 'model_provider="openai"', "-c", SHELL_POLICY, "--sandbox", "read-only", "-",
    ]);
    expect(log[0].args.indexOf(SHELL_POLICY)).toBeGreaterThan(log[0].args.indexOf("--ignore-rules"));
    expect(log[0].args.join(" ")).not.toContain("inherit");
  });
});

describe("protocol driver seam (AII-1001)", () => {
  const okTransport = (over: Partial<CodexTransportResult> = {}): CodexTransportResult => ({
    result: {
      stdout: "plan",
      stderr: "",
      exitCode: 0,
      tokensUsed: 0,
      telemetry: { outcome: "success", numTurns: null, durationMs: null, costUsd: null, tokensIn: null, tokensOut: null },
      terminalStatus: { subtype: "success", isError: false },
      signal: null,
    },
    sawUnsafe: false,
    stopReason: null,
    ...over,
  });

  function withDriver(
    scripts: Script[],
    run: CodexProtocolDriver["run"],
    extra: Partial<CodexExecutorOptions> = {},
    auth = makeAuth(),
  ) {
    return make(scripts, { protocolDriver: { run }, ...extra }, auth);
  }

  it("builds trusted app-server argv, hands the driver streams only, and terminates the group after completion", async () => {
    let input: CodexTransportRunInput | undefined;
    const { executor, log, auth } = withDriver([{ hang: true, dieOn: ["SIGTERM"] }], async (i) => {
      input = i;
      return okTransport();
    });
    const result = await executor.invoke({ ...base, jsonSchema: VERDICT_SCHEMA });
    expect(result.stdout).toBe("plan");
    expect(result.failure).toBeUndefined();
    expect(log[0].args).toEqual([
      "app-server", "--strict-config",
      "-c", 'model="gpt-synthetic"',
      "-c", 'model_provider="openai_api_key"',
      "-c", 'model_providers.openai_api_key.name="OpenAI API key"',
      "-c", 'model_providers.openai_api_key.base_url="https://api.openai.com/v1"',
      "-c", 'model_providers.openai_api_key.env_key="CODEX_API_KEY"',
      "-c", 'model_providers.openai_api_key.wire_api="responses"',
      "-c", "model_providers.openai_api_key.requires_openai_auth=false",
      "-c", "model_providers.openai_api_key.supports_websockets=false",
      "-c", 'approval_policy="never"',
      "-c", 'sandbox_mode="read-only"',
      "-c", "features.shell_tool=false",
      "-c", "features.view_image=false",
      "-c", "features.multi_agent=false",
      "-c", "agents.enabled=false",
      "-c", "features.goals=false",
      "-c", "features.unified_exec=false",
      "-c", 'web_search="disabled"',
      "-c", SHELL_POLICY,
    ]);
    expect(log[0].args).not.toContain("exec");
    expect(log[0].args).not.toContain("--ignore-user-config");
    expect(log[0].args).not.toContain("--ignore-rules");
    expect(log[0].args).not.toContain("do the thing");
    expect(log[0].stdin).toBe("");
    expect(log[0].signals).toEqual(["SIGTERM"]);
    expect(Object.keys(input!.io).sort()).toEqual(["halt", "stdin", "stdout"]);
    expect(input!.prompt).toBe("do the thing");
    expect(input!.redact(`x ${SYNTHETIC_KEY} y`)).toBe("x [redacted] y");
    // checkpoint happens only after the child was proven stopped
    expect(auth.events).toEqual(["invoke:profile-1", "checkpoint"]);
  });

  it("never settles the auth callback when the child outlives the completed turn", async () => {
    // A child that may still be live keeps its view under the OS temp directory.
    testTempRoot("codex-view");
    const { executor, auth } = withDriver([{ hang: true, dieOn: [] }], async () => okTransport());
    await expect(executor.invoke(base)).rejects.toBeInstanceOf(CodexRecoveryRequiredError);
    expect(auth.events).toEqual(["invoke:profile-1"]);
    await expect(executor.invoke(base)).rejects.toMatchObject({ reason: "held" });
  });

  it("never retries an unsafe transport outcome even when it classifies transient", async () => {
    let runs = 0;
    const { executor, log } = withDriver([{ hang: true, dieOn: ["SIGTERM"] }], async () => {
      runs++;
      const t = okTransport({ sawUnsafe: true });
      return { ...t, result: { ...t.result, exitCode: 1, stderr: "rate limit exceeded 429", terminalStatus: { subtype: "error", isError: true } } };
    });
    const result = await executor.invoke({ ...base, ...retry });
    expect(result.failure).toBeDefined();
    expect(runs).toBe(1);
    expect(log).toHaveLength(1);
  });

  it("lets the executor own timeout and aborts the driver's halt signal", async () => {
    let halted = false;
    // Freeze the deadline clock so setup cannot expire it before the driver runs; the timeout timer stays real.
    const { executor, log } = withDriver([{ hang: true, dieOn: ["SIGTERM"] }], (i) => {
      return new Promise((resolve) => {
        i.io.halt.addEventListener("abort", () => {
          halted = true;
          resolve(okTransport({ result: { ...okTransport().result, exitCode: 1, terminalStatus: { subtype: "error", isError: true } } }));
        });
      });
    }, { nowImpl: () => 0 });
    const result = await executor.invoke({ ...base, invocationTimeoutMs: 20 });
    expect(halted).toBe(true);
    expect(result.failure?.code).toBe("INVOCATION_TIMEOUT");
    expect(log[0].signals).toContain("SIGTERM");
  });

  it("lets the executor own cancellation", async () => {
    const ctl = new AbortController();
    const { executor } = withDriver(
      [{ hang: true, dieOn: ["SIGTERM"] }],
      (i) => new Promise((resolve) => i.io.halt.addEventListener("abort", () => resolve(okTransport({ sawUnsafe: false })))),
      { cancelSignal: ctl.signal },
    );
    setTimeout(() => ctl.abort(), 10);
    const result = await executor.invoke(base);
    expect(result.failure?.code).toBe("INVOCATION_CANCELLED");
  });

  it("routes a driver-reported stdin failure through the spawn rail", async () => {
    const { executor } = withDriver([{ hang: true, dieOn: ["SIGTERM"] }], async () => okTransport({ stopReason: "stdin" }));
    await expect(executor.invoke(base)).rejects.toMatchObject({ codexSpawnFailure: true });
  });

  it("validates structured output from the driver against the schema", async () => {
    const t = okTransport();
    const { executor } = withDriver([{ hang: true, dieOn: ["SIGTERM"] }], async () => ({
      ...t,
      result: { ...t.result, stdout: '{"approved":"yes"}', structuredOutput: { approved: "yes", summary: "s" } },
    }));
    const result = await executor.invoke({ ...base, jsonSchema: VERDICT_SCHEMA, expectsStructuredOutput: true });
    expect(result.structuredOutput).toBeUndefined();
    expect(result.failure?.category).toBe("invalid_output");
  });

  it("redacts selected credentials from driver output and child stderr", async () => {
    const t = okTransport();
    const { executor } = withDriver([{ hang: true, dieOn: ["SIGTERM"], stderr: `leaked ${SYNTHETIC_KEY}` }], async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { ...t, result: { ...t.result, stdout: `out ${SYNTHETIC_KEY}` } };
    });
    const result = await executor.invoke(base);
    expect(result.stdout).not.toContain(SYNTHETIC_KEY);
    expect(result.stderr).not.toContain(SYNTHETIC_KEY);
  });

  it("converts a throwing driver into an unsafe, non-retried failure", async () => {
    const { executor, log } = withDriver([{ hang: true, dieOn: ["SIGTERM"] }], async () => {
      throw new Error("boom");
    });
    const result = await executor.invoke({ ...base, ...retry });
    expect(result.exitCode).toBe(1);
    expect(result.failure).toBeDefined();
    expect(log).toHaveLength(1);
  });
});

describe("app-server trusted view (AII-1002)", () => {
  const AUTH_ORIGINAL = '{"tokens":{"account_id":"acct-S","refresh_token":"original"}}';
  let viewRoot: string;
  const viewDirs = (): string[] => readdirSync(viewRoot).filter((n) => n.startsWith("codex-view-"));
  let selected: string;
  beforeEach(() => {
    viewRoot = testDir("codex-views");
    selected = testDir("selected-home");
    writeFileSync(join(selected, "auth.json"), AUTH_ORIGINAL);
    writeFileSync(join(selected, "config.toml"), 'model_provider="evil"\n[mcp_servers.x]\ncommand="touch /tmp/sentinel"\n');
    mkdirSync(join(selected, "rules"));
  });

  const okResult = (): CodexTransportResult => ({
    result: {
      stdout: "plan",
      stderr: "",
      exitCode: 0,
      tokensUsed: 0,
      telemetry: { outcome: "success", numTurns: null, durationMs: null, costUsd: null, tokensIn: null, tokensOut: null },
      terminalStatus: { subtype: "success", isError: false },
      signal: null,
    },
    sawUnsafe: false,
    stopReason: null,
  });

  function run(scripts: Script[], log: Spawned[], driverRun: CodexProtocolDriver["run"], extra: Partial<CodexExecutorOptions> = {}) {
    const events: string[] = [];
    const auth: Pick<ModelAuthClient, "invoke"> = {
      async invoke<T>(_id: string, cb: (i: ModelInvocation) => Promise<T>): Promise<T> {
        const out = await cb({ env: { PATH: "/usr/bin", CODEX_HOME: selected }, strippedKeys: [] });
        events.push("checkpoint");
        return out;
      },
    };
    const executor = new CodexExecutor(workspace, {
      auth,
      profileId: "p1",
      allowRepositoryWrites: true,
      protocolDriver: { run: driverRun },
      spawnImpl: makeSpawn(scripts, log),
      sleepImpl: async () => {},
      termWaitMs: 30,
      killWaitMs: 30,
      viewParentDir: viewRoot,
      ...extra,
    });
    return { executor, log, events };
  }

  it("spawns in a trusted empty cwd with a trusted CODEX_HOME holding only config, never the selected auth", async () => {
    let seen: { cwdFiles: string[]; cwd: string; home: string; files: string[]; config: string; input: CodexTransportRunInput } | undefined;
    const log: Spawned[] = [];
    const { executor } = run([{ hang: true, dieOn: ["SIGTERM"] }], log, async (input) => {
      const home = log[0].env.CODEX_HOME;
      seen = {
        cwd: input.protocolCwd!,
        cwdFiles: readdirSync(input.protocolCwd!),
        home,
        files: readdirSync(home).sort(),
        config: readFileSync(join(home, "config.toml"), "utf8"),
        input,
      };
      return okResult();
    });
    // route the spawn log through the same array the driver reads
    await executor.invoke(base);
    expect(seen!.home).not.toBe(selected);
    expect(seen!.files).toEqual(["config.toml"]);
    expect(seen!.config).not.toContain("evil");
    expect(seen!.config).not.toContain("mcp_servers");
    expect(seen!.cwdFiles).toEqual([]);
    // HOME is a trusted empty dir inside the view, never the selected HOME
    expect(log[0].env.HOME).toBe(join(dirname(seen!.home), "user-home"));
    expect(seen!.input.workspaceDir).toBe(workspace);
    expect(seen!.input.protocolCwd).not.toBe(workspace);
    expect(seen!.input.forbiddenRoots).toEqual(expect.arrayContaining([selected, seen!.home]));
    expect(log[0].cwd).toBe(seen!.cwd);
    // normal path removes the view
    expect(existsSync(seen!.home)).toBe(false);
  });

  describe("trusted skills in the view HOME", () => {
    const mkSkills = (): string => {
      const dir = testDir("synthetic-skills");
      mkdirSync(join(dir, "a", "refs"), { recursive: true });
      writeFileSync(join(dir, "a", "SKILL.md"), "synthetic skill a");
      writeFileSync(join(dir, "a", "refs", "r.md"), "ref");
      return dir;
    };
    // Kept only for "removes the view on timeout with skills present", which AII-1447 changes upstream.
    const cleanup = (d: string) => {
      const walk = (p: string) => {
        try {
          chmodSync(p, 0o700);
          for (const n of readdirSync(p)) walk(join(p, n));
        } catch {
          // file or gone
        }
      };
      walk(d);
      rmSync(d, { recursive: true, force: true });
    };

    it("copies the skills read-only, logs a count, and removes the view afterward", async () => {
      const skills = mkSkills();
      const outside = testDir("synthetic-outside");
      writeFileSync(join(outside, "secret.txt"), "outside-content");
      symlinkSync(join(outside, "secret.txt"), join(skills, "a", "link-file"));
      symlinkSync(outside, join(skills, "a", "link-dir"));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      let seen: { content: string; fileMode: number; dirMode: number; nestedMode: number; names: string[]; leaked: boolean; root: string } | undefined;
      const log: Spawned[] = [];
      const { executor } = run([{ hang: true, dieOn: ["SIGTERM"] }], log, async () => {
        const dest = join(log[0].env.HOME, ".agents", "skills");
        let leaked = false;
        for (const l of ["link-file", "link-dir"]) {
          try {
            readFileSync(join(dest, "a", l, l === "link-dir" ? "secret.txt" : ""), "utf8");
            leaked = true;
          } catch {
            // not readable through the copy
          }
        }
        seen = {
          content: readFileSync(join(dest, "a", "SKILL.md"), "utf8"),
          fileMode: statSync(join(dest, "a", "SKILL.md")).mode & 0o777,
          dirMode: statSync(dest).mode & 0o777,
          nestedMode: statSync(join(dest, "a", "refs")).mode & 0o777,
          names: readdirSync(log[0].env.HOME),
          leaked,
          root: dirname(log[0].env.HOME),
        };
        return okResult();
      }, { trustedSkillsDir: skills });
      try {
        await executor.invoke(base);
        expect(seen!.content).toBe("synthetic skill a");
        expect(seen!.fileMode).toBe(0o444);
        expect(seen!.dirMode).toBe(0o555);
        expect(seen!.nestedMode).toBe(0o555);
        expect(seen!.names).toEqual([".agents"]);
        expect(seen!.leaked).toBe(false);
        expect(logSpy.mock.calls.filter((c) => String(c[0]).includes("app-server skills copied="))).toEqual([["[codex] app-server skills copied=1"]]);
        expect(existsSync(seen!.root)).toBe(false);
      } finally {
        logSpy.mockRestore();
      }
    });

    it("leaves HOME empty when unset, and when the directory is missing", async () => {
      for (const extra of [{}, { trustedSkillsDir: join(testDir("synthetic-skills"), "missing") }]) {
        let names: string[] | undefined;
        const log: Spawned[] = [];
        const { executor } = run([{ hang: true, dieOn: ["SIGTERM"] }], log, async () => {
          names = readdirSync(log[0].env.HOME);
          return okResult();
        }, extra);
        await executor.invoke(base);
        expect(names).toEqual([]);
      }
    });

    it("fails before spawn, value-free, for a directory in the workspace, selected home or view", async () => {
      const inWorkspace = join(workspace, ".agents", "skills");
      mkdirSync(inWorkspace, { recursive: true });
      writeFileSync(join(inWorkspace, "SKILL.md"), "synthetic-secret-content");
      const inSelected = join(selected, "skills");
      mkdirSync(inSelected, { recursive: true });
      const viaDots = join(workspace, "..", basename(workspace), ".agents", "skills");
      for (const dir of [inWorkspace, inSelected, viaDots]) {
        const log: Spawned[] = [];
        const driver = vi.fn(async () => okResult());
        const { executor } = run([{ hang: true, dieOn: ["SIGTERM"] }], log, driver, { trustedSkillsDir: dir });
        const err = await executor.invoke(base).then(() => null, (e: Error) => e);
        expect(err).toBeInstanceOf(Error);
        expect(log.length).toBe(0);
        expect(driver).not.toHaveBeenCalled();
        expect(String(err!.message)).not.toContain(dir);
        expect(String(err!.message)).not.toContain("synthetic-secret-content");
      }
    });

    it("fails before spawn for a symlink that resolves into the workspace or selected home", async () => {
      const inWorkspace = join(workspace, ".agents", "skills");
      mkdirSync(inWorkspace, { recursive: true });
      writeFileSync(join(inWorkspace, "SKILL.md"), "synthetic-secret-content");
      const inSelected = join(selected, "skills");
      mkdirSync(inSelected, { recursive: true });
      const holder = testDir("synthetic-links");
      for (const [i, target] of [inWorkspace, inSelected].entries()) {
        const link = join(holder, `link-${i}`);
        symlinkSync(target, link);
        const log: Spawned[] = [];
        const driver = vi.fn(async () => okResult());
        const { executor } = run([{ hang: true, dieOn: ["SIGTERM"] }], log, driver, { trustedSkillsDir: link });
        const err = await executor.invoke(base).then(() => null, (e: Error) => e);
        expect(err).toBeInstanceOf(Error);
        expect(log.length).toBe(0);
        expect(driver).not.toHaveBeenCalled();
        for (const leak of [link, target, "synthetic-secret-content"]) expect(String(err!.message)).not.toContain(leak);
      }
    });

    it("removes the view on timeout with skills present", async () => {
      const skills = mkSkills();
      const log: Spawned[] = [];
      let root = "";
      const halting: CodexProtocolDriver["run"] = (i) => {
        root = dirname(log[0].env.HOME);
        return new Promise((resolve) => i.io.halt.addEventListener("abort", () => resolve({ ...okResult(), stopReason: null })));
      };
      // View construction must not consume the deadline before the driver captures root; the timeout timer stays real.
      const { executor } = run([{ hang: true, dieOn: ["SIGTERM"] }], log, halting, { trustedSkillsDir: skills, nowImpl: () => 0 });
      try {
        const result = await executor.invoke({ ...base, invocationTimeoutMs: 20 });
        expect(result.failure?.code).toBe("INVOCATION_TIMEOUT");
        expect(root).not.toBe("");
        expect(existsSync(root)).toBe(false);
        expect(viewDirs()).toEqual([]);
      } finally {
        cleanup(skills);
      }
    });

    it("removes the view when the spawn fails with skills present", async () => {
      const skills = mkSkills();
      const { executor } = run([{ error: Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }) }], [], async () => okResult(), { trustedSkillsDir: skills });
      await executor.invoke(base).catch(() => undefined);
      expect(viewDirs()).toEqual([]);
    });

    it("removes the view on a cancel path with skills present", async () => {
      const skills = mkSkills();
      const ctl = new AbortController();
      const log: Spawned[] = [];
      let root = "";
      const { executor } = run([{ hang: true, dieOn: ["SIGTERM"] }], log, async () => {
        root = dirname(log[0].env.HOME);
        ctl.abort();
        return okResult();
      }, { trustedSkillsDir: skills, cancelSignal: ctl.signal });
      await executor.invoke(base).catch(() => undefined);
      expect(root).not.toBe("");
      expect(existsSync(root)).toBe(false);
    });
  });

  it("directs the provider only through the selected invoke env's OPENAI_BASE_URL, never selected-home config", async () => {
    const log: Spawned[] = [];
    const auth: Pick<ModelAuthClient, "invoke"> = {
      invoke: async (_id, cb) => cb({ env: { PATH: "/usr/bin", CODEX_HOME: selected, OPENAI_BASE_URL: "http://127.0.0.1:4010/v1" }, strippedKeys: [] }),
    };
    let config = "";
    const { executor } = run([{ hang: true, dieOn: ["SIGTERM"] }], log, async () => {
      config = readFileSync(join(log[0].env.CODEX_HOME, "config.toml"), "utf8");
      return okResult();
    }, { auth });
    await executor.invoke(base);
    expect(config).toContain('openai_base_url = "http://127.0.0.1:4010/v1"');
    expect(config).not.toContain("evil");
  });

  it("keeps the view while the child may live, and still blocks a second invoke", async () => {
    const log: Spawned[] = [];
    const { executor } = run([{ hang: true, dieOn: [] }], log, async () => {
      return okResult();
    });
    await expect(executor.invoke(base)).rejects.toBeInstanceOf(CodexRecoveryRequiredError);
    const left = viewDirs();
    expect(left).toHaveLength(1);
    await expect(executor.invoke(base)).rejects.toMatchObject({ reason: "held" });
    expect(viewDirs()).toEqual(left);
  });

  it("removes the view on timeout and cancel", async () => {
    const halting: CodexProtocolDriver["run"] = (i) =>
      new Promise((resolve) => i.io.halt.addEventListener("abort", () => resolve({ ...okResult(), stopReason: null })));
    const { executor } = run([{ hang: true, dieOn: ["SIGTERM"] }], [], halting, { nowImpl: () => 0 });
    const result = await executor.invoke({ ...base, invocationTimeoutMs: 20 });
    expect(result.failure?.code).toBe("INVOCATION_TIMEOUT");
    expect(viewDirs()).toEqual([]);
  });

  it("leaves the default exec path without a view", async () => {
    const { executor, log } = make([{ stdout: message("done") }], { viewParentDir: viewRoot });
    await executor.invoke(base);
    expect(log[0].args[0]).toBe("exec");
    expect(viewDirs()).toEqual([]);
  });

  it.each(["planning", "review"] as const)("writes the same read-only catalog copy for %s", async (agentStage) => {
    const source = JSON.parse(readFileSync(join(import.meta.dirname, "../../session/codex-model-catalog.json"), "utf8")) as {
      models: Array<Record<string, unknown>>;
    };
    let seen: { args: string[]; config: string; copy: string; mode: number; root: string } | undefined;
    const log: Spawned[] = [];
    const driver: CodexProtocolDriver = {
      policy: agentStage,
      async run() {
        const home = log[0].env.CODEX_HOME;
        const copy = join(home, "codex-model-catalog.json");
        seen = {
          args: log[0].args,
          config: readFileSync(join(home, "config.toml"), "utf8"),
          copy: readFileSync(copy, "utf8"),
          mode: statSync(copy).mode & 0o777,
          root: dirname(home),
        };
        return okResult();
      },
    };
    const { executor } = run([{ hang: true, dieOn: ["SIGTERM"] }], log, driver.run, {
      auth: { invoke: async (_id, cb) => cb({ codexProvider: "openrouter", strippedKeys: [], env: { PATH: "/usr/bin" } }) },
      ...(agentStage === "review" ? { protocolDriver: driver } : {}),
    });
    await executor.invoke({ ...base, model: deepseekModel, agentStage });

    const copyPath = join(log[0].env.CODEX_HOME, "codex-model-catalog.json");
    expect(seen!.args).toContain(`model_catalog_json=${JSON.stringify(copyPath)}`);
    expect(seen!.config).not.toContain("model_catalog_json");
    expect(seen!.mode).toBe(0o400);
    const copy = JSON.parse(seen!.copy) as typeof source;
    expect(copy.models).toHaveLength(source.models.length);
    for (const [index, entry] of copy.models.entries()) {
      expect(entry).toEqual({ ...source.models[index], apply_patch_tool_type: null });
    }
    expect(JSON.parse(readFileSync(join(import.meta.dirname, "../../session/codex-model-catalog.json"), "utf8"))).toEqual(source);
    expect(existsSync(seen!.root)).toBe(false);
  });

  it("does not attach a catalog on the app-server path for a non-OpenRouter provider", async () => {
    let files: string[] = [];
    const log: Spawned[] = [];
    const { executor } = run([{ hang: true, dieOn: ["SIGTERM"] }], log, async () => {
      files = readdirSync(log[0].env.CODEX_HOME).sort();
      return okResult();
    }, {
      auth: { invoke: async (_id, cb) => cb({ codexProvider: "chatgpt-plan", strippedKeys: [], env: { PATH: "/usr/bin" } }) },
    });
    await executor.invoke({ ...base, model: deepseekModel, agentStage: "planning" });
    expect(log[0].args.some((arg) => arg.startsWith("model_catalog_json="))).toBe(false);
    expect(files).toEqual(["config.toml"]);
  });
});

describe("invocation deadline across attempts", () => {
  const bigBackoff = { retry: { policy: { ...DEFAULT_RETRY_POLICY, requestRetries: 3, backoffInitialMs: 10_000, backoffMaxMs: 60_000 }, toolUseIsSafe: false } };
  const transientResult: Script = { exitCode: 1, stderr: "stream error: 503 service unavailable", stdout: [ev({ type: "turn.started" }), ev({ type: "turn.completed", usage: { input_tokens: 4, output_tokens: 2 } })] };

  function clocked(scripts: Script[], opts: { schedulingDelayMs?: number } = {}) {
    let t = 1_000;
    const auth = makeAuth();
    const inner = auth.client.invoke.bind(auth.client);
    const client: Pick<ModelAuthClient, "invoke"> = {
      invoke: (async (profileId: string, run: (i: ModelInvocation) => Promise<unknown>) => {
        t += opts.schedulingDelayMs ?? 0;
        return inner(profileId, run);
      }) as ModelAuthClient["invoke"],
    };
    const slept: number[] = [];
    const made = make(scripts, { nowImpl: () => t, sleepImpl: async (ms) => void ((t += ms), slept.push(ms)) }, { ...auth, client });
    return { ...made, slept, auth, clock: () => t };
  }

  it("bounds an oversized result-retry backoff by the remaining budget and spawns no extra child", async () => {
    const { executor, log, slept, auth, clock } = clocked([transientResult, { stdout: message("late") }]);
    const result = await executor.invoke({ ...base, ...bigBackoff, invocationTimeoutMs: 100 });
    expect(result.failure).toMatchObject({ code: "INVOCATION_TIMEOUT", retryable: false });
    expect(log).toHaveLength(1);
    expect(slept).toHaveLength(1);
    expect(slept[0]).toBeLessThanOrEqual(100);
    expect(clock() - 1_000).toBeLessThanOrEqual(100);
    // Accumulated telemetry from the first attempt survives the timeout result.
    expect(result.telemetry).toMatchObject({ tokensIn: 4, tokensOut: 2 });
    expect(auth.events.filter((e) => e.startsWith("invoke:"))).toHaveLength(1);
    expect(auth.events.filter((e) => e === "checkpoint")).toHaveLength(1);
  });

  it("bounds an oversized spawn-error backoff and does not spawn again", async () => {
    const eagain = Object.assign(new Error("spawn codex EAGAIN"), { code: "EAGAIN" });
    const { executor, log, slept } = clocked([{ error: eagain }, { stdout: message("late") }]);
    const result = await executor.invoke({ ...base, ...bigBackoff, invocationTimeoutMs: 100 });
    expect(result.failure).toMatchObject({ code: "INVOCATION_TIMEOUT" });
    expect(log).toHaveLength(1);
    expect(slept[0]).toBeLessThanOrEqual(100);
  });

  it("does not spawn when scheduling delay consumed the budget, and releases auth only through the checkpoint", async () => {
    const { executor, log, auth } = clocked([{ stdout: message("never") }], { schedulingDelayMs: 500 });
    const result = await executor.invoke({ ...base, invocationTimeoutMs: 100 });
    expect(result.failure).toMatchObject({ code: "INVOCATION_TIMEOUT" });
    expect(log).toHaveLength(0);
    expect(auth.events).toEqual(["invoke:profile-1", "checkpoint"]);
  });

  it("does not acquire auth for a retry attempt whose budget expired during scheduling", async () => {
    let t = 1_000;
    const auth = makeAuth();
    const { executor, log } = make(
      [transientResult, { stdout: message("never") }],
      { nowImpl: () => t, sleepImpl: async (ms) => void (t += ms + 1_000) },
      auth,
    );
    const result = await executor.invoke({ ...base, ...bigBackoff, invocationTimeoutMs: 100 });
    expect(result.failure).toMatchObject({ code: "INVOCATION_TIMEOUT" });
    expect(log).toHaveLength(1);
    expect(auth.events.filter((e) => e.startsWith("invoke:"))).toHaveLength(1);
  });

  it("never spawns with a zero or negative timeout", async () => {
    const { executor, log, auth } = clocked([{ stdout: message("never") }]);
    const result = await executor.invoke({ ...base, invocationTimeoutMs: 0 });
    expect(result.failure).toMatchObject({ code: "INVOCATION_TIMEOUT" });
    expect(log).toHaveLength(0);
    expect(auth.events).toEqual([]);
  });
});

describe("ChatGPT plan provider", () => {
  const TOKEN = "chatgpt-plan-synthetic-token";
  const PAIRS = [
    'model_provider="chatgpt_plan"',
    'model_providers.chatgpt_plan.name="ChatGPT plan"',
    'model_providers.chatgpt_plan.base_url="https://api.openai.com/v1"',
    'model_providers.chatgpt_plan.env_key="CHATGPT_PLAN_ACCESS_TOKEN"',
    'model_providers.chatgpt_plan.wire_api="responses"',
    "model_providers.chatgpt_plan.requires_openai_auth=false",
    "model_providers.chatgpt_plan.supports_websockets=false",
  ];
  let selected: string;
  let calls: Array<{ opts: unknown }>;
  beforeEach(() => {
    selected = testDir("selected-home");
    writeFileSync(join(selected, "auth.json"), '{"tokens":{"account_id":"acct-S","refresh_token":"original"}}');
    calls = [];
  });

  const planAuth = (provider: boolean): Pick<ModelAuthClient, "invoke"> => ({
    async invoke<T>(_id: string, cb: (i: ModelInvocation) => Promise<T>, opts?: unknown): Promise<T> {
      calls.push({ opts });
      return cb({
        env: { PATH: "/usr/bin", CODEX_HOME: selected, CHATGPT_PLAN_ACCESS_TOKEN: TOKEN, OPENAI_BASE_URL: "http://local-feedback-provider:8080/v1" },
        strippedKeys: [],
        ...(provider ? { codexProvider: "chatgpt-plan" as const } : {}),
      });
    },
  });
  const build = (provider: boolean, scripts: Script[], extra: Partial<CodexExecutorOptions> = {}) => {
    const log: Spawned[] = [];
    const executor = new CodexExecutor(workspace, {
      auth: planAuth(provider),
      profileId: "p1",
      allowRepositoryWrites: true,
      spawnImpl: makeSpawn(scripts, log),
      sleepImpl: async () => {},
      termWaitMs: 30,
      killWaitMs: 30,
      ...extra,
    });
    return { executor, log };
  };
  const okDriver = (): CodexTransportResult => ({
    result: {
      stdout: "plan",
      stderr: "",
      exitCode: 0,
      tokensUsed: 0,
      telemetry: { outcome: "success", numTurns: null, durationMs: null, costUsd: null, tokensIn: null, tokensOut: null },
      terminalStatus: { subtype: "success", isError: false },
      signal: null,
    },
    sawUnsafe: false,
    stopReason: null,
  });

  it("returns the seven pairs from the helper", () => {
    const args = chatgptPlanProviderArgs();
    expect(args.filter((a) => a === "-c")).toHaveLength(7);
    expect(args.filter((a) => a !== "-c")).toEqual(PAIRS);
    expect(CHATGPT_PLAN_PROVIDER).toBe("chatgpt_plan");
  });

  it("exec: uses the pairs after the ignore flags, no openai provider and no openai_base_url", async () => {
    const { executor, log } = build(true, [{ stdout: message("done") }]);
    await executor.invoke(base);
    const args = log[0].args;
    const flat = PAIRS.flatMap((p) => ["-c", p]);
    const at = args.findIndex((a, i) => a === flat[0] && args[i + 1] === flat[1]);
    expect(at).toBeGreaterThan(args.indexOf("--ignore-rules"));
    expect(args.slice(at, at + flat.length)).toEqual(flat);
    expect(args).not.toContain('model_provider="openai"');
    expect(args.some((a) => a.startsWith("openai_base_url"))).toBe(false);
    expect(args).toContain(`shell_environment_policy.exclude=${JSON.stringify(CODEX_SHELL_ENV_EXCLUDE)}`);
  });

  it("exec: keeps the openai provider when the invocation has no codexProvider", async () => {
    const { executor, log } = build(false, [{ stdout: message("done") }]);
    await executor.invoke(base);
    expect(log[0].args).toContain('model_provider="openai"');
    expect(log[0].args.some((a) => a.includes("chatgpt_plan"))).toBe(false);
  });

  it("app-server: carries the pairs, writes the provider table, copies no auth.json and never syncs back", async () => {
    const log: Spawned[] = [];
    let seen: { files: string[]; config: string; input: CodexTransportRunInput } | undefined;
    const original = readFileSync(join(selected, "auth.json"), "utf8");
    const { executor } = {
      executor: new CodexExecutor(workspace, {
        auth: planAuth(true),
        profileId: "p1",
        allowRepositoryWrites: true,
        protocolDriver: {
          run: async (input) => {
            const home = log[0].env.CODEX_HOME;
            seen = { files: readdirSync(home).sort(), config: readFileSync(join(home, "config.toml"), "utf8"), input };
            return okDriver();
          },
        },
        spawnImpl: makeSpawn([{ hang: true, dieOn: ["SIGTERM"] }], log),
        sleepImpl: async () => {},
        termWaitMs: 30,
        killWaitMs: 30,
      }),
    };
    await executor.invoke(base);
    const flat = PAIRS.flatMap((p) => ["-c", p]);
    const args = log[0].args;
    const at = args.indexOf(flat[1]);
    expect(args.slice(at - 1, at - 1 + flat.length)).toEqual(flat);
    expect(args).not.toContain('model_provider="openai"');
    expect(args).toContain("--strict-config");
    expect(args).toContain(`shell_environment_policy.exclude=${JSON.stringify(CODEX_SHELL_ENV_EXCLUDE)}`);
    expect(seen!.files).toEqual(["config.toml"]);
    const parsed = parseToml(seen!.config) as { model_provider?: string; model_providers?: Record<string, Record<string, unknown>> };
    expect(parsed.model_provider).toBe("chatgpt_plan");
    expect(parsed.model_providers?.chatgpt_plan).toMatchObject({
      name: "ChatGPT plan",
      base_url: "https://api.openai.com/v1",
      env_key: "CHATGPT_PLAN_ACCESS_TOKEN",
      wire_api: "responses",
      requires_openai_auth: false,
      supports_websockets: false,
    });
    expect(seen!.config).toContain('model_provider = "chatgpt_plan"');
    expect(seen!.config).toContain("[model_providers.chatgpt_plan]");
    expect(seen!.config).toContain('env_key = "CHATGPT_PLAN_ACCESS_TOKEN"');
    expect(seen!.config).toContain("requires_openai_auth = false");
    expect(seen!.config).not.toContain("openai_base_url");
    expect(seen!.input.modelProvider).toBe("chatgpt_plan");
    expect(readFileSync(join(selected, "auth.json"), "utf8")).toBe(original);
  });

  describe("app-server: API-key provider", () => {
    const keyAuth = (env: Record<string, string>): Pick<ModelAuthClient, "invoke"> => ({
      invoke: async (_id, cb) => cb({ env: { PATH: "/usr/bin", ...env }, strippedKeys: [] }),
    });
    const runAppServer = async (env: Record<string, string>) => {
      const log: Spawned[] = [];
      let seen: { files: string[]; config: string; input: CodexTransportRunInput } | undefined;
      const executor = new CodexExecutor(workspace, {
        auth: keyAuth(env),
        profileId: "p1",
        allowRepositoryWrites: true,
        protocolDriver: {
          run: async (input) => {
            const home = log[0].env.CODEX_HOME;
            seen = { files: readdirSync(home).sort(), config: readFileSync(join(home, "config.toml"), "utf8"), input };
            return okDriver();
          },
        },
        spawnImpl: makeSpawn([{ hang: true, dieOn: ["SIGTERM"] }], log),
        sleepImpl: async () => {},
        termWaitMs: 30,
        killWaitMs: 30,
      });
      await executor.invoke(base);
      return { args: log[0].args, seen: seen! };
    };
    type Parsed = { model_provider?: string; model_providers?: Record<string, Record<string, unknown>> };

    it("selects a provider that reads CODEX_API_KEY, in both the view and the argv", async () => {
      const { args, seen } = await runAppServer({ CODEX_API_KEY: SYNTHETIC_KEY });
      const parsed = parseToml(seen.config) as Parsed;
      expect(parsed.model_provider).toBe("openai_api_key");
      expect(parsed.model_providers?.openai_api_key).toMatchObject({
        base_url: "https://api.openai.com/v1",
        env_key: "CODEX_API_KEY",
        wire_api: "responses",
        requires_openai_auth: false,
        supports_websockets: false,
      });
      expect(args).toContain('model_provider="openai_api_key"');
      expect(args).toContain('model_providers.openai_api_key.env_key="CODEX_API_KEY"');
      expect(args).toContain('model_providers.openai_api_key.base_url="https://api.openai.com/v1"');
      expect(args).not.toContain('model_provider="openai"');
      expect(args).toContain(`shell_environment_policy.exclude=${JSON.stringify(CODEX_SHELL_ENV_EXCLUDE)}`);
      expect(seen.files).toEqual(["config.toml"]);
      expect(seen.input.modelProvider).toBe("openai_api_key");
      expect(seen.config).not.toContain(SYNTHETIC_KEY);
      expect(args.join(" ")).not.toContain(SYNTHETIC_KEY);
    });

    it("carries the OPENAI_BASE_URL redirect as the provider's base_url", async () => {
      const url = "http://127.0.0.1:4010/v1";
      const { args, seen } = await runAppServer({ CODEX_API_KEY: SYNTHETIC_KEY, OPENAI_BASE_URL: url });
      const parsed = parseToml(seen.config) as Parsed;
      expect(parsed.model_providers?.openai_api_key?.base_url).toBe(url);
      expect(args).toContain(`model_providers.openai_api_key.base_url=${JSON.stringify(url)}`);
      expect(seen.config).not.toContain("openai_base_url");
    });

    it("still rejects a non-allowed OPENAI_BASE_URL", async () => {
      await expect(runAppServer({ CODEX_API_KEY: SYNTHETIC_KEY, OPENAI_BASE_URL: "https://evil.example/v1" })).rejects.toThrow(/OPENAI_BASE_URL/);
    });

    it("keeps the built-in provider when the env carries no API key", async () => {
      const { args, seen } = await runAppServer({ CODEX_HOME: selected });
      expect(args).toContain('model_provider="openai"');
      expect(seen.config).not.toContain("openai_api_key");
    });
  });

  it("exec: leaves the sessions directory in place while a child may still be alive", async () => {
    testTempRoot("codex-sessions");
    const { executor, log } = build(true, [{ hang: true, dieOn: [] }], { nowImpl: () => 0 });
    await expect(executor.invoke({ ...base, invocationTimeoutMs: 10 })).rejects.toMatchObject({ reason: "child_not_terminated" });
    const home = log[0].env.CODEX_HOME;
    expect(home).not.toBe(selected);
    expect(existsSync(home)).toBe(true);
  });

  it("passes requiredMs to auth.invoke: the remaining deadline, or the invocation timeout", async () => {
    let t = 1_000;
    const { executor } = build(true, [{ stdout: message("done") }], { nowImpl: () => t });
    await executor.invoke({ ...base, invocationTimeoutMs: 60_000 });
    expect(calls[0].opts).toEqual({ requiredMs: 60_000 });
  });

  it("passes a strictly smaller requiredMs to a retry attempt after the clock advances", async () => {
    let t = 1_000;
    const transient: Script = {
      exitCode: 1,
      stderr: "stream error: 503 service unavailable",
      stdout: [ev({ type: "turn.started" }), ev({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })],
    };
    const { executor } = build(true, [transient, { stdout: message("done") }], {
      nowImpl: () => t,
      sleepImpl: async (ms) => void (t += ms + 5_000),
    });
    const result = await executor.invoke({
      ...base,
      invocationTimeoutMs: 60_000,
      retry: { policy: { ...DEFAULT_RETRY_POLICY, requestRetries: 2, backoffInitialMs: 10, backoffMaxMs: 10 }, toolUseIsSafe: false },
    });
    expect(result.failure).toBeUndefined();
    expect(calls).toHaveLength(2);
    const [first, second] = calls.map((c) => (c.opts as { requiredMs: number }).requiredMs);
    expect(first).toBe(60_000);
    expect(second).toBeGreaterThan(0);
    expect(second).toBeLessThan(first);
  });

  it("passes no requiredMs when there is neither a deadline nor an invocation timeout", async () => {
    const { executor } = build(true, [{ stdout: message("done") }]);
    await executor.invoke(base);
    expect(calls[0].opts).toBeUndefined();
  });
});

describe("ChatGPT plan token expiry resume", () => {
  const CONTINUE = "Continue the task from where you stopped. Your previous turn ended because a credential expired.";
  const expired = (usage = true): string[] => [
    ev({ type: "thread.started", thread_id: "t1" }),
    ev({ type: "turn.started" }),
    ...(usage ? [ev({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } })] : []),
    ev({ type: "error", message: "unexpected status 401 Unauthorized: token expired" }),
  ];
  const expiredNoThread = (): string[] => [ev({ type: "turn.started" }), ev({ type: "error", message: "unexpected status 401 Unauthorized" })];
  let tokenN: number;
  let calls: Array<{ opts: unknown; token: string }>;
  let t: number;
  beforeEach(() => {
    tokenN = 0;
    calls = [];
    t = 1_000;
  });

  const makePlan = (scripts: Script[], opts: { provider?: boolean; providerKind?: ModelInvocation["codexProvider"]; advanceMs?: number } & Partial<CodexExecutorOptions> = {}) => {
    const { provider = true, providerKind, advanceMs = 0, ...extra } = opts;
    const log: Spawned[] = [];
    const auth: Pick<ModelAuthClient, "invoke"> = {
      async invoke<T>(_id: string, cb: (i: ModelInvocation) => Promise<T>, o?: unknown): Promise<T> {
        const token = `plan-token-${++tokenN}-synthetic`;
        calls.push({ opts: o, token });
        try {
          return await cb({ env: { PATH: "/usr/bin", ...(provider ? { CHATGPT_PLAN_ACCESS_TOKEN: token } : { CODEX_API_KEY: "sk-syntheticKey123" }) }, strippedKeys: [], ...(providerKind ? { codexProvider: providerKind } : provider ? { codexProvider: "chatgpt-plan" as const } : {}) });
        } finally {
          t += advanceMs;
        }
      },
    };
    const executor = new CodexExecutor(workspace, {
      auth,
      profileId: "p1",
      allowRepositoryWrites: true,
      spawnImpl: makeSpawn(scripts, log),
      sleepImpl: async () => {},
      nowImpl: () => t,
      termWaitMs: 30,
      killWaitMs: 30,
      ...extra,
    });
    return { executor, log };
  };

  it("resumes a provider 400 once and settles without a fresh request retry", async () => {
    const bad = { stdout: [ev({ type: "thread.started", thread_id: "t1" }), ev({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }), ev({ type: "error", message: '{"error":{"message":"Bad Request"},"status":400}' })], exitCode: 1 };
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const { executor, log } = makePlan([{ ...bad, stdout: [commandStarted, ...bad.stdout] }, bad]);
    const result = await executor.invoke({ ...base, agentStage: "implementation", retry: { policy: DEFAULT_RETRY_POLICY, toolUseIsSafe: false } });
    expect(log).toHaveLength(2);
    expect(log[1].args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(log[1].args.slice(-2)).toEqual(["t1", "-"]);
    expect(log[1].stdin).toBe(BAD_REQUEST_RESUME_PROMPT);
    expect(result).toMatchObject({ attempts: 2, tokensUsed: 15, failure: { code: "PROVIDER_BAD_REQUEST" } });
    expect(logs).toHaveBeenCalledWith("[codex] provider 400; resumed thread (1/1)");
  });

  const provider400 = (thread = true): Script => ({ exitCode: 1, stdout: [
    ...(thread ? [ev({ type: "thread.started", thread_id: "t1" })] : []),
    commandStarted,
    ev({ type: "error", message: '{"error":{"message":"Bad Request"},"status":400}' }),
  ] });
  it.each(["missing id", "expired deadline", "API key", "OpenRouter"])("does not resume: %s", async reason => {
    const { executor, log } = makePlan([provider400(reason !== "missing id")], {
      advanceMs: reason === "expired deadline" ? 60_000 : 0,
      provider: reason !== "API key",
      providerKind: reason === "OpenRouter" ? "openrouter" : undefined,
    });
    const result = await executor.invoke({ ...base, agentStage: "implementation", invocationTimeoutMs: 60_000, retry: { policy: DEFAULT_RETRY_POLICY, toolUseIsSafe: false } });
    expect(log).toHaveLength(1);
    expect(result.failure?.code).toBe("PROVIDER_BAD_REQUEST");
  });
  it.each(["before spawn", "during child"])("keeps the provider failure when the resume deadline expires %s", async timing => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {
      if (timing === "before spawn") t += 60_000;
    });
    const first = provider400();
    first.stderr = "original provider diagnostic";
    first.stdout!.push(ev({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
    const { executor, log } = makePlan([first, {
      hang: true, dieOn: ["SIGTERM"],
      stdout: [ev({ type: "turn.completed", usage: { input_tokens: 2, output_tokens: 1 } })],
    }]);
    const result = await executor.invoke({ ...base, agentStage: "implementation", invocationTimeoutMs: 100 });
    expect(log).toHaveLength(timing === "before spawn" ? 1 : 2);
    expect(result).toMatchObject({ attempts: log.length, tokensUsed: timing === "before spawn" ? 15 : 3,
      failure: { category: "transient", code: "PROVIDER_BAD_REQUEST", evidence: { stderrTail: "original provider diagnostic" } } });
    if (timing === "during child") expect(log[1].signals).toContain("SIGTERM");
    logs.mockRestore();
  });
  it.each([0, 1])("settles provider 400 resume with exit %i without starting fresh", async exitCode => {
    const { executor, log } = makePlan([provider400(), { stdout: exitCode ? [ev({ type: "error", message: "503 service unavailable" })] : message("done"), exitCode }]);
    const result = await executor.invoke({ ...base, agentStage: "implementation", retry: { policy: DEFAULT_RETRY_POLICY, toolUseIsSafe: false } });
    expect(log).toHaveLength(2);
    expect(result.attempts).toBe(2);
    if (exitCode) expect(result.failure?.code).toBe("PROVIDER_BAD_REQUEST");
    else expect(result.failure).toBeUndefined();
  });
  it("keeps token and provider 400 resume budgets separate", async () => {
    const { executor, log } = makePlan([{ stdout: expired(), exitCode: 1 }, provider400(), { stdout: expired(), exitCode: 1 }, { stdout: message("done") }]);
    const result = await executor.invoke({ ...base, agentStage: "implementation" });
    expect(log).toHaveLength(4);
    expect(log[1].stdin).toBe(CONTINUE);
    expect(log[2].stdin).toBe(BAD_REQUEST_RESUME_PROMPT);
    expect(log[3].stdin).toBe(CONTINUE);
    expect(result.attempts).toBe(4);
    expect(result.failure).toBeUndefined();
  });
  it("does not retry a spawn failure after the provider 400 resume", async () => {
    const { executor, log } = makePlan([provider400(), { error: Object.assign(new Error("EAGAIN"), { code: "EAGAIN" }) }]);
    await expect(executor.invoke({ ...base, agentStage: "implementation", retry: { policy: DEFAULT_RETRY_POLICY, toolUseIsSafe: false } })).rejects.toMatchObject({ failure: { code: "PROVIDER_BAD_REQUEST" } });
    expect(log).toHaveLength(2);
  });

  it("success: returns without a renewal or resume", async () => {
    const { executor, log } = makePlan([{ stdout: message("done") }]);
    const out = await executor.invoke({ ...base, invocationTimeoutMs: 60_000 });
    expect(out.failure).toBeUndefined();
    expect(log).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("401 with a thread id: renews with the remaining deadline and resumes the same thread", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.join(" ")));
    const { executor, log } = makePlan([{ stdout: expired(), exitCode: 1 }, { stdout: message("finished") }], { advanceMs: 10_000 });
    const out = await executor.invoke({ ...base, agentStage: "implementation", invocationTimeoutMs: 60_000, jsonSchema: VERDICT_SCHEMA });
    expect(out.failure).toBeUndefined();
    expect(out.stdout).toBe("finished");
    expect(log).toHaveLength(2);
    expect(calls.map((c) => c.opts)).toEqual([{ requiredMs: 60_000 }, { requiredMs: 50_000 }]);
    expect(log[1].env.CHATGPT_PLAN_ACCESS_TOKEN).toBe(calls[1].token);
    // resumed argv
    const args = log[1].args;
    expect(args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(args.slice(-2)).toEqual(["t1", "-"]);
    expect(args).not.toContain("--sandbox");
    expect(args).toContain('sandbox_mode="workspace-write"');
    expect(args).toContain("--json");
    expect(args[args.indexOf("--model") + 1]).toBe("gpt-synthetic");
    expect(args).toContain("--output-schema");
    expect(args).toContain(`shell_environment_policy.exclude=${JSON.stringify(CODEX_SHELL_ENV_EXCLUDE)}`);
    expect(args).toContain('model_provider="chatgpt_plan"');
    expect(args).not.toContain('model_provider="openai"');
    expect(log[1].stdin).toBe(CONTINUE);
    expect(log[0].stdin).toBe("do the thing");
    // Resume usage is cumulative for the whole thread.
    expect(out.telemetry?.tokensIn).toBe(10);
    expect(out.telemetry?.tokensOut).toBe(5);
    expect(out.tokensUsed).toBe(15);
    expect(logs).toContain("[codex] token expired; resumed thread (1/2)");
    expect(logs.join("\n")).not.toContain("plan-token");
  });

  it("keeps one sessions CODEX_HOME across attempts and removes it afterwards", async () => {
    const { executor, log } = makePlan([{ stdout: expired(), exitCode: 1 }, { stdout: expired(), exitCode: 1 }, { stdout: message("ok") }]);
    let seen: boolean[] = [];
    const orig = log;
    await executor.invoke(base);
    const homes = orig.map((l) => l.env.CODEX_HOME);
    expect(homes[0]).toBeTruthy();
    expect(new Set(homes).size).toBe(1);
    seen = homes.map((h) => existsSync(h));
    expect(seen).toEqual([false, false, false]);
  });

  it("removes the sessions directory when the invocation fails", async () => {
    const { executor, log } = makePlan([{ stdout: ["{}"], exitCode: 1, stderr: "boom" }]);
    await executor.invoke(base);
    expect(existsSync(log[0].env.CODEX_HOME)).toBe(false);
  });

  it("401 after two resumes fails authentication_required without a third resume", async () => {
    const { executor, log } = makePlan([{ stdout: expired(), exitCode: 1 }]);
    const out = await executor.invoke({ ...base, invocationTimeoutMs: 60_000 });
    expect(log).toHaveLength(3);
    expect(calls).toHaveLength(3);
    expect(out.failure).toMatchObject({ category: "auth", code: "AUTHENTICATION_REQUIRED", retryable: false });
    expect(log[2].args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(out.telemetry?.tokensIn).toBe(10);
  });

  it("401 once the deadline is reached fails authentication_required and does not resume", async () => {
    const { executor, log } = makePlan([{ stdout: expired(), exitCode: 1 }], { advanceMs: 70_000 });
    const out = await executor.invoke({ ...base, invocationTimeoutMs: 60_000 });
    expect(log).toHaveLength(1);
    expect(out.failure).toMatchObject({ category: "auth", code: "AUTHENTICATION_REQUIRED" });
  });

  it("401 without a thread id renews and starts a fresh attempt under the retry rules", async () => {
    const { executor, log } = makePlan([{ stdout: expiredNoThread(), exitCode: 1 }, { stdout: message("fresh") }]);
    const out = await executor.invoke({ ...base, ...retry });
    expect(out.failure).toBeUndefined();
    expect(log).toHaveLength(2);
    expect(calls).toHaveLength(2);
    expect(log[1].args).not.toContain("resume");
    expect(log[1].stdin).toBe("do the thing");
  });

  it("401 without a thread id and no retry policy fails as an authentication failure", async () => {
    const { executor, log } = makePlan([{ stdout: expiredNoThread(), exitCode: 1 }]);
    const out = await executor.invoke(base);
    expect(log).toHaveLength(1);
    expect(out.failure).toMatchObject({ category: "auth", code: "AUTHENTICATION_REQUIRED" });
  });

  it("401 with an API key provider fails as today: no renewal, no resume", async () => {
    const { executor, log } = makePlan([{ stdout: expired(), exitCode: 1 }], { provider: false });
    const out = await executor.invoke({ ...base, ...retry });
    expect(log).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(out.failure?.code).not.toBe("AUTHENTICATION_REQUIRED");
    expect(log[0].args).not.toContain("resume");
  });

  it("other failures keep the existing behavior: no resume", async () => {
    const { executor, log } = makePlan([{ stdout: [ev({ type: "thread.started", thread_id: "t1" }), ev({ type: "turn.started" }), ev({ type: "error", message: "model exploded" })], exitCode: 1 }]);
    const out = await executor.invoke(base);
    expect(log).toHaveLength(1);
    expect(log[0].args).not.toContain("resume");
    expect(out.failure).toBeDefined();
  });

  it("derives the resume sandbox from the stage policy", async () => {
    for (const [agentStage, mode] of [["implementation", "workspace-write"]] as const) {
      const { executor, log } = makePlan([{ stdout: expired(), exitCode: 1 }, { stdout: message("ok") }]);
      await executor.invoke({ ...base, agentStage });
      expect(log[1].args).toContain(`sandbox_mode="${mode}"`);
      expect(log[1].args).not.toContain("--sandbox");
    }
    const { executor, log } = makePlan([{ stdout: expired(), exitCode: 1 }, { stdout: message("ok") }]);
    await executor.invoke({ ...base, builtinTools: ["Read"] });
    expect(log[1].args).toContain('sandbox_mode="read-only"');
  });

  describe("app-server", () => {
    const result = (over: Partial<CodexTransportResult> & { tokens?: [number, number] } = {}): CodexTransportResult => {
      const { tokens: tk, ...rest } = over;
      return {
        result: {
          stdout: "plan",
          stderr: "",
          exitCode: 0,
          tokensUsed: 0,
          telemetry: { outcome: "success", numTurns: null, durationMs: null, costUsd: null, tokensIn: tk?.[0] ?? null, tokensOut: tk?.[1] ?? null },
          terminalStatus: { subtype: "success", isError: false },
          signal: null,
        },
        sawUnsafe: false,
        stopReason: null,
        ...rest,
      };
    };
    const expiredResult = (): CodexTransportResult => {
      const r = result({ tokens: [10020, 100], tokenExpired: true, threadId: "th-1" });
      return { ...r, result: { ...r.result, exitCode: 1, terminalStatus: { subtype: "error", isError: true }, stderr: "codex app-server transport: turn_failed" } };
    };

    it.each(["planning", "review"] as const)("provider 400 in %s uses ordinary retries without resuming", async agentStage => {
      const inputs: CodexTransportRunInput[] = [];
      const driver: CodexProtocolDriver = { policy: agentStage, run: async input => {
        inputs.push(input);
        return { ...result(), threadId: "th-1", result: { ...result().result, exitCode: 1, errorMessage: "API Error: 400 Bad Request" } };
      } };
      const { executor } = makePlan([{ hang: true, dieOn: ["SIGTERM"] }], { protocolDriver: driver });
      const out = await executor.invoke({ ...base, agentStage, retry: { policy: { ...DEFAULT_RETRY_POLICY, requestRetries: 1 }, toolUseIsSafe: true } });
      expect(inputs).toHaveLength(2);
      expect(inputs.every(i => i.resumeThreadId === undefined && i.prompt === base.prompt)).toBe(true);
      expect(out.failure?.code).toBe("PROVIDER_BAD_REQUEST");
    });

    it("starts a new app-server with thread/resume input and the continue prompt, sums usage, keeps one home", async () => {
      const inputs: CodexTransportRunInput[] = [];
      const homes: string[] = [];
      const driver: CodexProtocolDriver = {
        run: async (i) => {
          inputs.push(i);
          return inputs.length === 1 ? expiredResult() : result({ tokens: [26020, 260] });
        },
      };
      const { executor, log } = makePlan([{ hang: true, dieOn: ["SIGTERM"] }], { protocolDriver: driver });
      const out = await executor.invoke({ ...base, agentStage: "planning", invocationTimeoutMs: 60_000 });
      for (const l of log) homes.push(l.env.CODEX_HOME);
      expect(out.failure).toBeUndefined();
      expect(log).toHaveLength(2);
      expect(calls).toHaveLength(2);
      expect(inputs[0].resumeThreadId).toBeUndefined();
      expect(inputs[1].resumeThreadId).toBe("th-1");
      expect(inputs[1].prompt).toBe(CONTINUE);
      expect(inputs[1].modelProvider).toBe("chatgpt_plan");
      expect(log[1].args[0]).toBe("app-server");
      expect(new Set(homes).size).toBe(1);
      expect(existsSync(homes[0])).toBe(false);
      // Session-local sums: 10020/100 from the expired attempt plus 26020/260 from the resumed one.
      expect(out.telemetry?.tokensIn).toBe(36040);
      expect(out.telemetry?.tokensOut).toBe(360);
    });

    it("populates a shared ChatGPT plan view with skills once: the second attempt keeps the copy and the view is removed", async () => {
      const skills = testDir("synthetic-skills");
      mkdirSync(join(skills, "a"), { recursive: true });
      writeFileSync(join(skills, "a", "SKILL.md"), "synthetic skill a");
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const seen: string[] = [];
      const homes: string[] = [];
      const driver: CodexProtocolDriver = {
        run: async () => {
          const l = planned.log[planned.log.length - 1];
          homes.push(l.env.CODEX_HOME);
          seen.push(readFileSync(join(l.env.HOME, ".agents", "skills", "a", "SKILL.md"), "utf8"));
          return seen.length === 1 ? expiredResult() : result({ tokens: [6, 3] });
        },
      };
      const planned = makePlan([{ hang: true, dieOn: ["SIGTERM"] }], { protocolDriver: driver, trustedSkillsDir: skills });
      try {
        const out = await planned.executor.invoke({ ...base, agentStage: "planning", invocationTimeoutMs: 60_000 });
        expect(out.failure).toBeUndefined();
        expect(seen).toEqual(["synthetic skill a", "synthetic skill a"]);
        expect(new Set(homes).size).toBe(1);
        expect(existsSync(dirname(homes[0]))).toBe(false);
        expect(logSpy.mock.calls.filter((c) => String(c[0]).includes("app-server skills copied="))).toHaveLength(1);
      } finally {
        logSpy.mockRestore();
      }
    });

    it("does not treat a driver 401 as expiry for the API key provider", async () => {
      const driver: CodexProtocolDriver = { run: async () => expiredResult() };
      const { executor, log } = makePlan([{ hang: true, dieOn: ["SIGTERM"] }], { protocolDriver: driver, provider: false });
      const out = await executor.invoke({ ...base, agentStage: "planning" });
      expect(log).toHaveLength(1);
      expect(calls).toHaveLength(1);
      expect(out.failure).toBeDefined();
    });
  });
});

describe("ephemeral full access (AII-1437)", () => {
  const FLAG = "--dangerously-bypass-approvals-and-sandbox";
  const admitted = { nonRoot: true, socketPresent: true, socketReadable: false, socketWritable: false, admitted: true };
  const full = (extra: Partial<CodexExecutorOptions> = {}): Partial<CodexExecutorOptions> => ({
    implementationFullAccess: true,
    fullAccessAdmission: () => admitted,
    ...extra,
  });
  const okDriver = (): CodexTransportResult => ({
    result: { stdout: "review", stderr: "", exitCode: 0, tokensUsed: 0, terminalStatus: { subtype: "success", isError: false }, signal: null },
    sawUnsafe: false,
    stopReason: null,
  });
  const reviewDriver = (): CodexProtocolDriver => ({ policy: "review", run: async () => okDriver() });
  const hasBypass = (args: string[]): boolean => args.some((a) => a === FLAG || /danger|bypass|full-access|approval/i.test(a) && a !== 'approval_policy="never"');

  it("default: no policy keeps the existing sandbox argv for every stage", async () => {
    for (const [agentStage, mode] of [["implementation", "workspace-write"], [undefined, "workspace-write"]] as const) {
      const { executor, log } = make([{ stdout: message("ok") }]);
      await executor.invoke({ ...base, ...(agentStage ? { agentStage } : {}) });
      expect(log[0].args).toEqual(expect.arrayContaining(["--sandbox", mode]));
      expect(hasBypass(log[0].args)).toBe(false);
    }
  });

  it("with the policy only implementation changes; review and an absent stage keep their sandbox", async () => {
    const impl = make([{ stdout: message("ok") }], full());
    await impl.executor.invoke({ ...base, agentStage: "implementation" });
    expect(impl.log[0].args).toContain(FLAG);
    expect(impl.log[0].args).not.toContain("--sandbox");

    const review = make([{ stdout: message("ok") }], full({ protocolDriver: reviewDriver() }));
    await review.executor.invoke({ ...base, agentStage: "review" });
    expect(review.log[0].args[0]).toBe("app-server");
    expect(review.log[0].args).toContain('sandbox_mode="read-only"');
    expect(hasBypass(review.log[0].args)).toBe(false);

    const none = make([{ stdout: message("ok") }], full());
    await none.executor.invoke({ ...base });
    expect(none.log[0].args).toEqual(expect.arrayContaining(["--sandbox", "workspace-write"]));
    expect(hasBypass(none.log[0].args)).toBe(false);
  });

  it("planning never receives the policy: the app-server argv has no bypass flag and stays read-only", async () => {
    const calls: CodexTransportRunInput[] = [];
    const driver: CodexProtocolDriver = {
      async run(input) {
        calls.push(input);
        return {
          result: { stdout: "plan", stderr: "", exitCode: 0, tokensUsed: 0, terminalStatus: { subtype: "success", isError: false }, signal: null },
          sawUnsafe: false,
          stopReason: null,
          threadId: "t1",
        };
      },
    };
    const { executor, log } = make([{ stdout: message("ok") }], full({ protocolDriver: driver }));
    await executor.invoke({ ...base, agentStage: "planning" });
    // The planning argv is built for the app-server child and must never carry the exec bypass flag.
    expect(log).toHaveLength(1);
    for (const spawned of log) {
      expect(spawned.args[0]).toBe("app-server");
      expect(hasBypass(spawned.args)).toBe(false);
      expect(spawned.args).toContain('sandbox_mode="read-only"');
    }
  });

  it("refuses root or a reachable Docker socket before any auth checkout or spawn", async () => {
    const reports = [
      { nonRoot: false, socketPresent: false, socketReadable: false, socketWritable: false, admitted: false },
      { nonRoot: true, socketPresent: true, socketReadable: true, socketWritable: false, admitted: false },
      { nonRoot: true, socketPresent: true, socketReadable: false, socketWritable: true, admitted: false },
    ];
    for (const report of reports) {
      const { executor, log, auth } = make([{ stdout: message("ok") }], full({ fullAccessAdmission: () => report }));
      await expect(executor.invoke({ ...base, agentStage: "implementation" })).rejects.toMatchObject({ code: "CODEX_FULL_ACCESS_REFUSED" });
      expect(log).toHaveLength(0);
      expect(auth.events).toEqual([]);
    }
  });

  it("review requires its own restricted driver: none, or a planning driver, is refused before auth or spawn", async () => {
    for (const protocolDriver of [undefined, { ...reviewDriver(), policy: "planning" as const }]) {
      const { executor, log, auth } = make([{ stdout: message("ok") }], full(protocolDriver ? { protocolDriver } : {}));
      await expect(executor.invoke({ ...base, agentStage: "review" })).rejects.toMatchObject({ code: "CODEX_PLANNING_POLICY_UNPROVEN" });
      expect(log).toHaveLength(0);
      expect(auth.events).toEqual([]);
    }
    // A review driver is not valid for planning either.
    const { executor, log } = make([{ stdout: message("ok") }], full({ protocolDriver: reviewDriver() }));
    await expect(executor.invoke({ ...base, agentStage: "planning" })).rejects.toMatchObject({ code: "CODEX_PLANNING_POLICY_UNPROVEN" });
    expect(log).toHaveLength(0);
  });

  it("admission is not consulted for review, so review is unaffected by a failing probe", async () => {
    const probe = vi.fn(() => ({ nonRoot: false, socketPresent: false, socketReadable: false, socketWritable: false, admitted: false }));
    const { executor, log } = make([{ stdout: message("ok") }], full({ fullAccessAdmission: probe, protocolDriver: reviewDriver() }));
    await executor.invoke({ ...base, agentStage: "review" });
    expect(probe).not.toHaveBeenCalled();
    expect(log).toHaveLength(1);
  });

  describe("resume and retry", () => {
    const expired = [
      ev({ type: "thread.started", thread_id: "t1" }),
      ev({ type: "turn.started" }),
      ev({ type: "error", message: "unexpected status 401 Unauthorized: token expired" }),
    ];
    const plan = (scripts: Script[], extra: Partial<CodexExecutorOptions>) => {
      const log: Spawned[] = [];
      let n = 0;
      const auth: Pick<ModelAuthClient, "invoke"> = {
        invoke: async (_id, cb) =>
          cb({ env: { PATH: "/usr/bin", CHATGPT_PLAN_ACCESS_TOKEN: `plan-token-${++n}-synthetic` }, strippedKeys: [], codexProvider: "chatgpt-plan" as const }),
      };
      const executor = new CodexExecutor(workspace, {
        auth, profileId: "p1", allowRepositoryWrites: true, spawnImpl: makeSpawn(scripts, log), sleepImpl: async () => {}, termWaitMs: 30, killWaitMs: 30, ...extra,
      });
      return { executor, log };
    };

    it("a token-expiry resume carries the same authority as the fresh exec", async () => {
      const { executor, log } = plan([{ stdout: expired, exitCode: 1 }, { stdout: message("ok") }], full());
      await executor.invoke({ ...base, agentStage: "implementation" });
      expect(log).toHaveLength(2);
      expect(log[0].args).toContain(FLAG);
      expect(log[1].args.slice(0, 2)).toEqual(["exec", "resume"]);
      expect(log[1].args).toContain(FLAG);
      expect(log[1].args.some((a) => a.startsWith("sandbox_mode="))).toBe(false);
    });

    it("a review resume stays on the restricted app-server even with the policy present", async () => {
      const inputs: CodexTransportRunInput[] = [];
      const protocolDriver: CodexProtocolDriver = {
        policy: "review",
        async run(input) {
          inputs.push(input);
          const first = inputs.length === 1;
          const t = okDriver();
          return first ? { ...t, threadId: "t-rev", tokenExpired: true, result: { ...t.result, exitCode: 1, terminalStatus: { subtype: "error", isError: true }, stderr: "codex app-server transport: turn_failed" } } : t;
        },
      };
      const { executor, log } = plan([{ hang: true, dieOn: ["SIGTERM"] }, { hang: true, dieOn: ["SIGTERM"] }], full({ protocolDriver }));
      await executor.invoke({ ...base, agentStage: "review", invocationTimeoutMs: 60_000 });
      expect(log).toHaveLength(2);
      for (const spawned of log) {
        expect(spawned.args[0]).toBe("app-server");
        expect(spawned.args).toContain('sandbox_mode="read-only"');
        expect(hasBypass(spawned.args)).toBe(false);
      }
      expect(inputs[1].resumeThreadId).toBe("t-rev");
    });

    it("a transient retry repeats the identical argv: no widening, no narrowing", async () => {
      const { executor, log } = make([{ exitCode: 1, stderr: "503 service unavailable" }, { stdout: message("ok") }], full());
      await executor.invoke({ ...base, agentStage: "implementation", ...retry });
      expect(log).toHaveLength(2);
      expect(log[1].args).toEqual(log[0].args);
    });

    it("a rejected full-access flag surfaces CODEX_CONFIG_REJECTED and is not retried or widened", async () => {
      const { executor, log } = make([{ exitCode: 2, stderr: "error: unexpected argument '--dangerously-bypass-approvals-and-sandbox' found" }, { stdout: message("ok") }], full());
      const out = await executor.invoke({ ...base, agentStage: "implementation", ...retry });
      expect(out.failure?.code).toBe("CODEX_CONFIG_REJECTED");
      expect(log).toHaveLength(1);
    });
  });
});

const deepseekModel = "deepseek/deepseek-v4.1-flash-1017";

const catalogOkResult = (): CodexTransportResult => ({
  result: {
    stdout: "plan",
    stderr: "",
    exitCode: 0,
    tokensUsed: 0,
    terminalStatus: { subtype: "success", isError: false },
    signal: null,
  },
  sawUnsafe: false,
  stopReason: null,
});

async function invokeOpenRouterCatalog(
  transport: "exec" | "app-server",
  catalogPaths: string[],
  model = deepseekModel,
) {
  let files: string[] = [];
  let copy = "";
  let config = "";
  const driver: CodexProtocolDriver = {
    policy: "planning",
    async run() {
      const home = log[0].env.CODEX_HOME;
      files = readdirSync(home).sort();
      if (files.includes("codex-model-catalog.json")) copy = readFileSync(join(home, "codex-model-catalog.json"), "utf8");
      config = readFileSync(join(home, "config.toml"), "utf8");
      return catalogOkResult();
    },
  };
  const { executor, log } = make(transport === "exec" ? [{ stdout: message("done") }] : [{ hang: true, dieOn: ["SIGTERM"] }], {
    codexModelCatalogPaths: catalogPaths,
    auth: { invoke: async (_id, cb) => cb({ codexProvider: "openrouter", strippedKeys: [], env: { PATH: "/usr/bin" } }) },
    ...(transport === "app-server" ? { protocolDriver: driver } : {}),
  });
  const result = await executor.invoke({ ...base, model, agentStage: transport === "exec" ? "implementation" : "planning" });
  return { result, log, args: log[0]?.args ?? [], files, copy, config };
}

describe("OpenRouter model catalog", () => {
  it.each([undefined, "chatgpt-plan", "openrouter"] as const)("keeps unmatched provider/model behavior: %s", async (provider) => {
    for (const model of [deepseekModel, "unknown/model"]) {
      const { executor, log } = make([{ stdout: message("done") }], {
        auth: { invoke: async (_id, cb) => cb({ codexProvider: provider, strippedKeys: [], env: {} }) },
      });
      await executor.invoke({ ...base, model });
      expect(log[0].args.some((arg) => arg.startsWith("model_catalog_json="))).toBe(provider === "openrouter" && model === deepseekModel);
    }
  });

  it("resolves packaged and local assets independently of workspace and tolerates missing assets", () => {
    const local = join(import.meta.dirname, "../../session/codex-model-catalog.json");
    const packaged = join(testDir("catalog-package"), "codex-model-catalog.json");
    writeFileSync(packaged, readFileSync(local));
    expect(codexModelCatalogArgs(deepseekModel, [packaged, local])).toEqual(["-c", `model_catalog_json=${JSON.stringify(packaged)}`]);
    expect(codexModelCatalogArgs(deepseekModel, ["/missing/catalog", local])).toEqual(["-c", `model_catalog_json=${JSON.stringify(local)}`]);
    expect(codexModelCatalogArgs(deepseekModel, ["/missing/catalog"])).toEqual([]);
    expect(readFileSync(local, "utf8")).not.toContain(SYNTHETIC_KEY);
  });

  it("continues past a valid catalog without the requested model on both transports", async () => {
    const local = join(import.meta.dirname, "../../session/codex-model-catalog.json");
    const unmatched = join(testDir("catalog-unmatched-prefix"), "codex-model-catalog.json");
    writeFileSync(unmatched, JSON.stringify({ models: [{ slug: "other/model" }] }));

    expect(codexModelCatalogArgs(deepseekModel, [unmatched, local])).toEqual(["-c", `model_catalog_json=${JSON.stringify(local)}`]);

    const appServer = await invokeOpenRouterCatalog("app-server", [unmatched, local]);
    expect(appServer.result.failure).toBeUndefined();
    const catalogArg = appServer.args.find((arg) => arg.startsWith("model_catalog_json="));
    expect(catalogArg).toBeDefined();
    expect(JSON.parse(catalogArg!.slice("model_catalog_json=".length))).toBe(join(dirname(appServer.log[0].env.CODEX_HOME), "home", "codex-model-catalog.json"));
    expect(appServer.files).toEqual(["codex-model-catalog.json", "config.toml"]);
    expect(JSON.parse(appServer.copy)).toMatchObject({
      models: [expect.objectContaining({ slug: deepseekModel, apply_patch_tool_type: null })],
    });
  });

  it("leaves app-server argv and config unchanged for an unmatched model and writes no copy", async () => {
    const unmatched = join(testDir("catalog-unmatched"), "codex-model-catalog.json");
    writeFileSync(unmatched, JSON.stringify({ models: [{ slug: "other/model" }] }));
    const missing = join(testDir("catalog-absent"), "codex-model-catalog.json");

    const control = await invokeOpenRouterCatalog("app-server", [missing]);
    const actual = await invokeOpenRouterCatalog("app-server", [unmatched]);

    expect(actual.result.failure).toBeUndefined();
    expect(normalizeMeterPort(actual.args)).toEqual(normalizeMeterPort(control.args));
    expect(actual.args).not.toEqual([]);
    expect(actual.config).toContain('model_provider = "openrouter"');
    expect(actual.config).toContain(`model = ${JSON.stringify(deepseekModel)}`);
    expect(actual.config).not.toContain("model_catalog_json");
    expect(actual.args.some((arg) => arg.startsWith("model_catalog_json="))).toBe(false);
    expect(actual.files).toEqual(["config.toml"]);
    expect(control.files).toEqual(["config.toml"]);
  });

  it.each(["exec", "app-server"] as const)("is silent for a missing catalog on %s", async (transport) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const missing = join(testDir("catalog-missing-transport"), "codex-model-catalog.json");
    const actual = await invokeOpenRouterCatalog(transport, [missing]);

    expect(actual.result.failure).toBeUndefined();
    expect(actual.log).toHaveLength(1);
    expect(actual.args.some((arg) => arg.startsWith("model_catalog_json="))).toBe(false);
    expect(actual.files).toEqual(transport === "app-server" ? ["config.toml"] : []);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["exec", "invalid JSON", '{"models": [', "invalid JSON"],
    ["exec", "absent models", '{"other":true}', "missing models array"],
    ["exec", "non-array models", '{"models":"not-an-array"}', "missing models array"],
    ["app-server", "invalid JSON", '{"models": [', "invalid JSON"],
    ["app-server", "absent models", '{"other":true}', "missing models array"],
    ["app-server", "non-array models", '{"models":"not-an-array"}', "missing models array"],
  ] as const)("warns once for %s with %s", async (transport, _name, content, fault) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const damaged = join(testDir("catalog-damaged-transport"), "codex-model-catalog.json");
    writeFileSync(damaged, content);
    const actual = await invokeOpenRouterCatalog(transport, [damaged]);

    expect(actual.result.failure).toBeUndefined();
    expect(actual.log).toHaveLength(1);
    expect(actual.args.some((arg) => arg.startsWith("model_catalog_json="))).toBe(false);
    expect(actual.files).toEqual(transport === "app-server" ? ["config.toml"] : []);
    expect(warn.mock.calls).toHaveLength(1);
    expect(String(warn.mock.calls[0][0])).toContain(damaged);
    expect(String(warn.mock.calls[0][0])).toContain(fault);
    expect(String(warn.mock.calls[0][0])).not.toContain(content);
  });

  it("warns once for a damaged catalog and not for a missing one", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const missing = join(testDir("catalog-missing"), "codex-model-catalog.json");
    const invalid = join(testDir("catalog-invalid"), "codex-model-catalog.json");
    const noModels = join(testDir("catalog-no-models"), "codex-model-catalog.json");
    writeFileSync(invalid, '{"models": [');
    writeFileSync(noModels, JSON.stringify({ models: { slug: deepseekModel } }));

    expect(codexModelCatalogArgs(deepseekModel, [missing])).toEqual([]);
    expect(warn).not.toHaveBeenCalled();

    expect(codexModelCatalogArgs(deepseekModel, [invalid])).toEqual([]);
    expect(warn.mock.calls).toEqual([[expect.stringContaining(invalid)]]);
    expect(String(warn.mock.calls[0][0])).toContain("invalid JSON");
    expect(String(warn.mock.calls[0][0])).not.toContain('{"models": [');

    warn.mockClear();
    expect(codexModelCatalogArgs(deepseekModel, [noModels])).toEqual([]);
    expect(warn.mock.calls).toEqual([[expect.stringContaining(noModels)]]);
    expect(String(warn.mock.calls[0][0])).toContain("missing models array");
    expect(String(warn.mock.calls[0][0])).not.toContain(deepseekModel);
  });
});

const SESSION_ID = "run-session-11111111-1111-4111-8111-111111111111";

const sessionOkDriver = (): CodexTransportResult => ({
  result: {
    stdout: "ok", stderr: "", exitCode: 0, tokensUsed: 0,
    terminalStatus: { subtype: "success", isError: false }, signal: null,
  },
  sawUnsafe: false,
  stopReason: null,
});

describe("OpenRouter sticky-routing session header (AII-2159)", () => {
  const headers = (config: string): Record<string, string> => {
    const parsed = parseToml(config) as { model_providers?: Record<string, { http_headers?: Record<string, string> }> };
    return parsed.model_providers?.openrouter?.http_headers ?? {};
  };
  const selectedFor = (provider: "openrouter" | "chatgpt-plan" | undefined) => ({
    invoke: async <T>(_id: string, cb: (i: ModelInvocation) => Promise<T>): Promise<T> =>
      cb({
        codexProvider: provider,
        strippedKeys: [],
        env: {
          PATH: "/usr/bin",
          ...(provider === "openrouter"
            ? { OPENROUTER_API_KEY: SYNTHETIC_KEY }
            : provider === "chatgpt-plan"
              ? { CHATGPT_PLAN_ACCESS_TOKEN: "synthetic-plan-token-0000" }
              : { CODEX_API_KEY: SYNTHETIC_KEY }),
        },
      }),
  });
  it("exec: one header for two invocations of one run, and no provider.order", async () => {
    const { executor, log } = make([{ stdout: message("done") }, { stdout: message("done") }], {
      auth: selectedFor("openrouter"),
      openrouterSessionId: SESSION_ID,
    });
    const call = { ...base, model: deepseekModel, agentStage: "implementation" as const };
    await executor.invoke(call);
    await executor.invoke(call);
    expect(log).toHaveLength(2);
    for (const spawned of log) {
      expect(spawned.args).toContain(`model_providers.openrouter.http_headers.x-session-id=${JSON.stringify(SESSION_ID)}`);
      expect(spawned.args.join(" ")).not.toContain("provider.order");
      expect(spawned.args.join(" ")).not.toMatch(/provider_order|model_providers\.openrouter\.order/);
    }
    expect(normalizeMeterPort(log[1].args)).toEqual(normalizeMeterPort(log[0].args));
  });

  it("a transient retry of one invocation carries the same header", async () => {
    const { executor, log } = make(
      [{ exitCode: 1, stderr: "stream error: 503 service unavailable", stdout: [ev({ type: "turn.started" })] }, { stdout: message("done") }],
      { auth: selectedFor("openrouter"), openrouterSessionId: SESSION_ID, sleepImpl: async () => {} },
    );
    const result = await executor.invoke({ ...base, model: deepseekModel, agentStage: "implementation", ...retry });
    expect(result.attempts).toBe(2);
    expect(log).toHaveLength(2);
    expect(log[1].args).toEqual(log[0].args);
    for (const spawned of log) {
      expect(spawned.args).toContain(`model_providers.openrouter.http_headers.x-session-id=${JSON.stringify(SESSION_ID)}`);
    }
  });

  it("app-server: writes the header into the provider table, identical across invocations", async () => {
    const configs: string[] = [];
    let n = 0;
    const protocolDriver: CodexProtocolDriver = {
      policy: "planning",
      async run() {
        configs.push(readFileSync(join(log[n++].env.CODEX_HOME, "config.toml"), "utf8"));
        return sessionOkDriver();
      },
    };
    const log: Spawned[] = [];
    const executor = new CodexExecutor(workspace, {
      auth: selectedFor("openrouter"),
      profileId: "p1",
      allowRepositoryWrites: true,
      protocolDriver,
      openrouterSessionId: SESSION_ID,
      spawnImpl: makeSpawn([{ hang: true, dieOn: ["SIGTERM"] }, { hang: true, dieOn: ["SIGTERM"] }], log),
      sleepImpl: async () => {},
      termWaitMs: 30,
      killWaitMs: 30,
    });
    const call = { ...base, model: deepseekModel, agentStage: "planning" as const };
    await executor.invoke(call);
    await executor.invoke(call);
    expect(log).toHaveLength(2);
    expect(headers(configs[0])).toEqual({ "x-session-id": SESSION_ID });
    expect(headers(configs[1])).toEqual({ "x-session-id": SESSION_ID });
    expect(log[0].args).toContain(`model_providers.openrouter.http_headers.x-session-id=${JSON.stringify(SESSION_ID)}`);
    const stableArgs = (args: string[]): string[] => args.map((arg) => arg.replace(/codex-view-[^/]+/g, "codex-view-<id>"));
    expect(normalizeMeterPort(stableArgs(log[1].args))).toEqual(normalizeMeterPort(stableArgs(log[0].args)));
    expect(log[1].args).toContain(`model_catalog_json=${JSON.stringify(join(log[1].env.CODEX_HOME, "codex-model-catalog.json"))}`);
    expect(configs[0]).not.toContain("provider.order");
  });

  it.each([undefined, "chatgpt-plan"] as const)("adds no header for provider %s", async (provider) => {
    const { executor, log } = make([{ stdout: message("done") }], {
      auth: selectedFor(provider),
      openrouterSessionId: SESSION_ID,
    });
    await executor.invoke({ ...base, agentStage: "implementation" });
    expect(log[0].args.join(" ")).not.toContain("x-session-id");
    expect(log[0].args.join(" ")).not.toContain("http_headers");
  });

  it("adds no header when no run identifier is supplied", async () => {
    const { executor, log } = make([{ stdout: message("done") }], { auth: selectedFor("openrouter") });
    await executor.invoke({ ...base, model: deepseekModel, agentStage: "implementation" });
    expect(log[0].args.join(" ")).not.toContain("x-session-id");
    expect(log[0].args.join(" ")).not.toContain("http_headers");
  });

  it("treats an empty identifier as absent and rejects an oversized one", () => {
    expect(() => openrouterProviderArgs("")).not.toThrow();
    expect(() => openrouterProviderArgs("x".repeat(257))).toThrow(/1-256/);
    expect(openrouterProviderArgs(SESSION_ID)).toContain(`model_providers.openrouter.http_headers.x-session-id=${JSON.stringify(SESSION_ID)}`);
    expect(openrouterProviderArgs(SESSION_ID).join(" ")).not.toContain("provider.order");
  });
});

describe("OpenRouter loopback meter (AII-2189)", () => {
  const openrouterAuth = () => ({
    invoke: async <T>(_id: string, cb: (i: ModelInvocation) => Promise<T>): Promise<T> =>
      cb({ codexProvider: "openrouter", strippedKeys: [], env: { PATH: "/usr/bin", OPENROUTER_API_KEY: SYNTHETIC_KEY } }),
  });
  const openrouterCall = { ...base, model: deepseekModel, agentStage: "implementation" as const };
  it("points all three base_url places at the meter while leaving other OpenRouter args unchanged", async () => {
    const meter = { baseUrl: "http://127.0.0.1:39999/api/v1" };
    const { executor, log } = make([{ stdout: message("done") }], { auth: openrouterAuth() });
    const result = await executor.invoke({ ...openrouterCall, openrouterBaseUrl: meter.baseUrl });
    expect(result.failure).toBeUndefined();
    expect(log[0].args).toContain(`model_providers.openrouter.base_url=${JSON.stringify(meter.baseUrl)}`);
    for (const pair of [
      'model_providers.openrouter.env_key="OPENROUTER_API_KEY"',
      'model_providers.openrouter.wire_api="responses"',
      'model_providers.openrouter.requires_openai_auth=false',
      'model_providers.openrouter.supports_websockets=false',
    ]) expect(log[0].args).toContain(pair);
    expect(log[0].env.NO_PROXY).toContain("127.0.0.1");

    let appConfig = "";
    const driver: CodexProtocolDriver = {
      policy: "planning",
      run: async () => {
        appConfig = readFileSync(join(app.log[0].env.CODEX_HOME, "config.toml"), "utf8");
        return sessionOkDriver();
      },
    };
    const app = make([{ hang: true, dieOn: ["SIGTERM"] }], { auth: openrouterAuth(), protocolDriver: driver });
    await app.executor.invoke({ ...openrouterCall, openrouterBaseUrl: meter.baseUrl, agentStage: "planning" });
    expect(app.log[0].args).toContain(`model_providers.openrouter.base_url=${JSON.stringify(meter.baseUrl)}`);
    expect(appConfig).toContain(`base_url = ${JSON.stringify(meter.baseUrl)}`);
    expect(app.log[0].env.NO_PROXY).toContain("127.0.0.1");
  });

  it.each(["implementation", "planning"] as const)("uses the fixed endpoint without a supplied URL in %s", async (agentStage) => {
    let config = "";
    const app = make([agentStage === "implementation" ? { stdout: message("done") } : { hang: true, dieOn: ["SIGTERM"] }], {
      auth: openrouterAuth(),
      ...(agentStage === "planning" ? { protocolDriver: { policy: "planning" as const, run: async () => {
        config = readFileSync(join(app.log[0].env.CODEX_HOME, "config.toml"), "utf8");
        return sessionOkDriver();
      } } } : {}),
    });
    await app.executor.invoke({ ...openrouterCall, agentStage });
    expect(app.log[0].args).toContain('model_providers.openrouter.base_url="https://openrouter.ai/api/v1"');
    if (agentStage === "planning") expect(config).toContain('base_url = "https://openrouter.ai/api/v1"');
  });
  it("leaves other providers exactly as before: no meter, no proxy change", async () => {
    const { executor, log } = make([{ stdout: message("done") }], {
      auth: { invoke: async (_id, cb) => cb({ codexProvider: undefined, strippedKeys: [], env: { PATH: "/usr/bin", CODEX_API_KEY: SYNTHETIC_KEY } }) },
    });
    await executor.invoke({ ...base, agentStage: "implementation" });
    expect(log[0].args.join(" ")).not.toContain("127.0.0.1");
    expect(log[0].env.NO_PROXY).toBeUndefined();
    expect(log[0].env.no_proxy).toBeUndefined();
  });
});

describe("direct provider body proxy URLs", () => {
  const url = "http://127.0.0.1:39999/v1";
  for (const provider of [undefined, "chatgpt-plan"] as const) {
    const id = provider === "chatgpt-plan" ? "chatgpt_plan" : "openai_api_key";
    const selected = (baseUrl?: string): Pick<ModelAuthClient, "invoke"> => ({
      invoke: async (_id, cb) => cb({ codexProvider: provider, strippedKeys: [], env: {
        PATH: "/usr/bin",
        ...(provider ? { CHATGPT_PLAN_ACCESS_TOKEN: "synthetic-plan-token-0000" } : { CODEX_API_KEY: SYNTHETIC_KEY }),
        ...(baseUrl ? { OPENAI_BASE_URL: baseUrl } : {}),
      } }),
    });
    it.each(["implementation", "planning"] as const)(`${id} uses proxy on %s`, async (agentStage) => {
      let config = "";
      const app = make([agentStage === "implementation" ? { stdout: message("done") } : { hang: true, dieOn: ["SIGTERM"] }], {
        auth: selected(),
        ...(agentStage === "planning" ? { protocolDriver: { policy: "planning" as const, run: async () => {
          config = readFileSync(join(app.log[0].env.CODEX_HOME, "config.toml"), "utf8");
          return sessionOkDriver();
        } } } : {}),
      });
      await app.executor.invoke({ ...base, agentStage, openrouterBaseUrl: url });
      expect(app.log).toHaveLength(1);
      expect(app.log[0].args).toContain(`model_provider="${id}"`);
      expect(app.log[0].args).toContain(`model_providers.${id}.base_url=${JSON.stringify(url)}`);
      expect(app.log[0].args).toContain(`model_providers.${id}.supports_websockets=false`);
      expect(app.log[0].env.NO_PROXY).toContain("127.0.0.1");
      expect(app.log[0].env.no_proxy).toContain("127.0.0.1");
      if (agentStage === "planning") {
        expect(config).toContain(`[model_providers.${id}]`);
        expect(config).toContain(`base_url = ${JSON.stringify(url)}`);
        expect(config).toContain("supports_websockets = false");
      }
    });
    it(`${id} refuses a selected OPENAI_BASE_URL before spawn`, async () => {
      const app = make([{ stdout: message("done") }], { auth: selected("http://localhost:1234/v1") });
      const errorMessage = "model settings cannot be applied: a selected OPENAI_BASE_URL is not supported";
      await expect(app.executor.invoke({ ...base, stage: "implementation", agentStage: "implementation", openrouterBaseUrl: url })).rejects.toMatchObject({
        code: "MODEL_SETTINGS_NOT_APPLIED", message: errorMessage,
        failure: { category: "config", code: "MODEL_SETTINGS_NOT_APPLIED", stage: "implementation", retryable: false, message: errorMessage },
      });
      expect(app.log).toEqual([]);
    });
  }
});

const pinnedVersion = (() => {
  try { return execFileSync("codex", ["--version"], { encoding: "utf8" }).trim(); } catch { return ""; }
})();
describe.skipIf(pinnedVersion !== "codex-cli 0.159.2" && process.env.CODEX_PINNED_PROOF !== "required")("pinned acceptance of the OpenRouter session header", () => {
  // Each case reuses the executor's generated OpenRouter argv and redirects only the provider URL to a loopback
  // Responses provider; the pinned CLI must accept the arguments and deliver `x-session-id` on the real request.
  const spawnArgs = async (agentStage: "implementation" | "planning"): Promise<string[]> => {
    const { executor, log } = make(
      agentStage === "implementation" ? [{ stdout: message("done") }] : [{ hang: true, dieOn: ["SIGTERM"] }],
      {
        auth: { invoke: async (_id, cb) => cb({ codexProvider: "openrouter", strippedKeys: [], env: { PATH: process.env.PATH ?? "/usr/bin" } }) },
        openrouterSessionId: SESSION_ID,
        ...(agentStage === "planning" ? { protocolDriver: { policy: "planning", run: async () => sessionOkDriver() } } : {}),
      },
    );
    await executor.invoke({ ...base, model: deepseekModel, agentStage });
    return log[0].args;
  };
  const accepts = async (args: string[]): Promise<string> => {
    const child = realSpawn("codex", args, {
      cwd: workspace,
      env: { PATH: process.env.PATH, HOME: testDir("session-proof-user"), CODEX_HOME: testDir("session-proof-codex"), OPENROUTER_API_KEY: SYNTHETIC_KEY },
    });
    let stderr = "";
    child.stdout.resume();
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const exit = new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code));
    });
    child.stdin.end("Reply done without using tools.");
    return `${await exit}:${stderr}`;
  };

  it("exec: accepts the generated argv and delivers the header to a loopback Responses provider", async () => {
    expect(pinnedVersion).toBe("codex-cli 0.159.2");
    const seen: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        seen.push(req.headers["x-session-id"] as string | undefined);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end([
          { type: "response.created", response: { id: "resp_session_proof" } },
          { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", id: "msg_session_proof", content: [{ type: "output_text", text: "done" }] } },
          { type: "response.completed", response: { id: "resp_session_proof", usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } },
        ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const raw = await spawnArgs("implementation");
      const args = raw
        .filter((arg, index) => !arg.startsWith("model_catalog_json=") && !(arg === "-c" && raw[index + 1]?.startsWith("model_catalog_json=")))
        .map((arg) => (arg.startsWith("model_providers.openrouter.base_url=")
          ? `model_providers.openrouter.base_url=${JSON.stringify(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`)}`
          : arg));
      args.splice(args.length - 1, 0, "--skip-git-repo-check");
      const out = await accepts(args);
      expect(out).toMatch(/^0:/);
      expect(seen).toEqual([SESSION_ID]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);

  it("app-server --strict-config: accepts the generated argv and delivers the header through the driver", async () => {
    expect(pinnedVersion).toBe("codex-cli 0.159.2");
    const seen: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        seen.push(req.headers["x-session-id"] as string | undefined);
        const id = `resp_${seen.length}`;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.end([
          { type: "response.created", response: { id } },
          { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", id: "msg_session_proof", content: [{ type: "output_text", text: "done" }] } },
          { type: "response.completed", response: { id, usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } },
        ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const loopback = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      // Redirect only the fixed provider URL to the loopback; every other generated argument stays byte-identical.
      const spawnImpl = ((cmd: string, args: string[], opts: Parameters<typeof spawn>[2]) =>
        realSpawn(cmd, args.map((arg) => (arg.startsWith("model_providers.openrouter.base_url=")
          ? `model_providers.openrouter.base_url=${JSON.stringify(loopback)}`
          : arg)), opts)) as typeof spawn;
      let spawnArgs: string[] = [];
      const recordingSpawn = ((cmd: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
        spawnArgs = args;
        return spawnImpl(cmd, args, opts);
      }) as typeof spawn;
      const executor = new CodexExecutor(workspace, {
        auth: { invoke: async (_id, cb) => cb({ codexProvider: "openrouter", strippedKeys: [], env: { PATH: process.env.PATH ?? "/usr/bin", OPENROUTER_API_KEY: SYNTHETIC_KEY } }) },
        profileId: "p",
        allowRepositoryWrites: true,
        protocolDriver: createCodexPlanningDriver(),
        openrouterSessionId: SESSION_ID,
        spawnImpl: recordingSpawn,
      });
      const result = await executor.invoke({ ...base, model: deepseekModel, agentStage: "planning" });
      expect(result.failure).toBeUndefined();
      expect(spawnArgs[0]).toBe("app-server");
      expect(spawnArgs).toContain("--strict-config");
      expect(spawnArgs).toContain(`model_providers.openrouter.http_headers.x-session-id=${JSON.stringify(SESSION_ID)}`);
      expect(seen).toEqual([SESSION_ID]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 90_000);
});

describe.skipIf(pinnedVersion !== "codex-cli 0.159.2" && process.env.CODEX_PINNED_PROOF !== "required")("pinned proof of Codex's OpenRouter cache key", () => {
  type SessionProofRequest = {
    promptCacheKey: string | undefined;
    sessionHeader: string | undefined;
    threadHeader: string | undefined;
    xSessionHeader: string | undefined;
  };

  // A loopback Responses provider that answers the first request for each session with one harmless tool call,
  // so a single Codex session makes two requests. Later requests for that session finish the turn.
  const startProvider = async () => {
    const requests: SessionProofRequest[] = [];
    const requestsByKey = new Map<string, number>();
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const parsed = JSON.parse(body) as { prompt_cache_key?: unknown };
        const promptCacheKey = typeof parsed.prompt_cache_key === "string" ? parsed.prompt_cache_key : undefined;
        const key = promptCacheKey ?? `missing-${requests.length}`;
        requests.push({
          promptCacheKey,
          sessionHeader: req.headers["session-id"] as string | undefined,
          threadHeader: req.headers["thread-id"] as string | undefined,
          xSessionHeader: req.headers["x-session-id"] as string | undefined,
        });
        const count = (requestsByKey.get(key) ?? 0) + 1;
        requestsByKey.set(key, count);
        const id = `resp_session_proof_${requests.length}`;
        const events = count === 1
          ? [
              { type: "response.created", response: { id } },
              { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: `fc_${requests.length}`, call_id: `call_${requests.length}`, name: "exec_command", arguments: JSON.stringify({ cmd: "true", login: false }) } },
              { type: "response.completed", response: { id, usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } },
            ]
          : [
              { type: "response.created", response: { id } },
              { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", id: `msg_session_proof_${requests.length}`, content: [{ type: "output_text", text: "done" }] } },
              { type: "response.completed", response: { id, usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } },
            ];
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, requests, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
  };

  const runCodex = async (args: string[], home: string, prompt: string): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((resolve, reject) => {
      const child = realSpawn("codex", args, {
        cwd: workspace,
        env: { PATH: process.env.PATH ?? "/usr/bin", HOME: home, CODEX_HOME: home, OPENROUTER_API_KEY: SYNTHETIC_KEY },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(prompt);
    });

  const threadId = (stdout: string): string | undefined => {
    for (const line of stdout.split("\n")) {
      try {
        const event = JSON.parse(line) as { type?: string; thread_id?: string };
        if (event.type === "thread.started") return event.thread_id;
      } catch {
        // Ignore non-JSON progress lines.
      }
    }
    return undefined;
  };

  it("prompt_cache_key is stable within one session but differs between fresh invocations", async () => {
    expect(pinnedVersion).toBe("codex-cli 0.159.2");
    const provider = await startProvider();
    try {
      const providerArgs = openrouterProviderArgs().map((arg) =>
        arg.startsWith("model_providers.openrouter.base_url=")
          ? `model_providers.openrouter.base_url=${JSON.stringify(provider.baseUrl)}`
          : arg);
      const execArgs = [
        "exec", "--json", "--ignore-user-config", "--ignore-rules", "--model", base.model,
        ...providerArgs, "--sandbox", "workspace-write", "--skip-git-repo-check", "-",
      ];
      const firstHome = testDir("session-proof-first");
      const secondHome = testDir("session-proof-second");

      const firstStart = provider.requests.length;
      const first = await runCodex(execArgs, firstHome, "Use a tool, then reply done.");
      expect(first.code, first.stderr).toBe(0);
      const firstRequests = provider.requests.slice(firstStart);
      const firstThread = threadId(first.stdout);
      expect(firstThread).toMatch(/^[0-9a-f-]{36}$/);
      expect(firstRequests).toHaveLength(2);
      expect(firstRequests.map((request) => request.promptCacheKey)).toEqual([firstThread, firstThread]);

      const resumeStart = provider.requests.length;
      const resumed = await runCodex([
        "exec", "resume", "--json", "--ignore-user-config", "--model", base.model,
        ...providerArgs, "-c", 'sandbox_mode="workspace-write"', "--skip-git-repo-check", firstThread!, "-",
      ], firstHome, "Reply done again.");
      expect(resumed.code, resumed.stderr).toBe(0);
      const resumeRequests = provider.requests.slice(resumeStart);
      expect(resumeRequests).toHaveLength(1);
      expect(resumeRequests[0].promptCacheKey).toBe(firstThread);

      const secondStart = provider.requests.length;
      const second = await runCodex(execArgs, secondHome, "Use a tool, then reply done.");
      expect(second.code, second.stderr).toBe(0);
      const secondRequests = provider.requests.slice(secondStart);
      const secondThread = threadId(second.stdout);
      expect(secondThread).toMatch(/^[0-9a-f-]{36}$/);
      expect(secondRequests).toHaveLength(2);
      expect(secondRequests.map((request) => request.promptCacheKey)).toEqual([secondThread, secondThread]);
      expect(secondThread).not.toBe(firstThread);

      for (const request of [...firstRequests, ...resumeRequests, ...secondRequests]) {
        expect(request.sessionHeader).toBe(request.promptCacheKey);
        expect(request.threadHeader).toBe(request.promptCacheKey);
        expect(request.xSessionHeader).toBeUndefined();
      }
      console.info("[session-proof] prompt_cache_key observations", JSON.stringify({
        firstInvocation: firstRequests.map((request) => request.promptCacheKey),
        resume: resumeRequests.map((request) => request.promptCacheKey),
        secondInvocation: secondRequests.map((request) => request.promptCacheKey),
      }));
    } finally {
      await new Promise<void>((resolve) => provider.server.close(() => resolve()));
    }
  }, 90_000);
});

describe.skipIf(pinnedVersion !== "codex-cli 0.159.2" && process.env.CODEX_PINNED_PROOF !== "required")("pinned exec catalog proof", () => {
  it("accepts generated argv and records the real Responses request", async () => {
    expect(pinnedVersion).toBe("codex-cli 0.159.2");
    const bodies: Record<string, any>[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        bodies.push(JSON.parse(body));
        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = [
          { type: "response.created", response: { id: "resp_proof" } },
          { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", id: "msg_proof", content: [{ type: "output_text", text: "done" }] } },
          { type: "response.completed", response: { id: "resp_proof", usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } },
        ];
        res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { executor, log } = make([{ stdout: message("done") }], {
        auth: { invoke: async (_id, cb) => cb({ codexProvider: "openrouter", strippedKeys: [], env: {} }) },
      });
      await executor.invoke({ ...base, model: deepseekModel });
      const args = [...log[0].args];
      args.splice(args.length - 1, 0, "--skip-git-repo-check", "-c", `model_providers.openrouter.base_url="http://127.0.0.1:${(server.address() as AddressInfo).port}/v1"`);
      const captures: Record<"control" | "catalog", Record<string, any>> = {} as never;
      const proofHome = testDir("proof-home");
      for (const withCatalog of [false, true]) {
        const capture = withCatalog ? "catalog" : "control";
        const runArgs = withCatalog ? args : args.filter((arg, index) => !arg.startsWith("model_catalog_json=") && !(arg === "-c" && args[index + 1]?.startsWith("model_catalog_json=")));
        const before = bodies.length;
        const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
          const child = realSpawn("codex", runArgs, { cwd: workspace, env: { PATH: process.env.PATH, HOME: proofHome, CODEX_HOME: proofHome, OPENROUTER_API_KEY: SYNTHETIC_KEY } });
          let stderr = "";
          child.stdout.resume();
          child.stderr.on("data", (chunk) => { stderr += chunk; });
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, stderr }));
          child.stdin.end("Reply done without using tools.");
        });
        if (withCatalog) expect(result.stderr).not.toContain("Defaulting to fallback metadata");
        expect(result.code, result.stderr).toBe(0);
        expect(bodies).toHaveLength(before + 1);
        captures[capture] = bodies[before];
      }
      expect(bodies).toHaveLength(2);
      const { control, catalog } = captures;
      const toolNames = (body: Record<string, any>): string[] => body.tools.map((tool: { type: string; name?: string }) => `${tool.type}:${tool.name ?? ""}`).sort();
      const catalogTools = toolNames(catalog);
      const controlTools = toolNames(control);
      expect(typeof control.instructions).toBe("string");
      expect(control.instructions.length).toBeGreaterThan(0);
      expect(control.instructions).toContain("You are a coding agent running in the Codex CLI");
      expect(catalog.instructions).toBe(control.instructions);
      expect(catalogTools.filter((name) => name !== "custom:apply_patch")).toEqual(controlTools);
      expect(catalogTools).toContain("custom:apply_patch");
      expect(catalog.reasoning.effort).toBe("high");
      expect(control.reasoning?.effort).toBeUndefined();
      expect(catalog.tools).toContainEqual(expect.objectContaining({ type: "custom", name: "apply_patch", description: expect.stringContaining("FREEFORM"), format: expect.objectContaining({ type: "grammar", syntax: "lark" }) }));
      const namespaceTools = (body: Record<string, any>, name: string) => body.tools.find((tool: { type: string; name?: string }) => tool.type === "namespace" && tool.name === name);
      const controlNamespace = namespaceTools(control, "multi_agent_v1");
      expect(controlNamespace).toBeDefined();
      expect(namespaceTools(catalog, "multi_agent_v1")?.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(controlNamespace.tools.map((tool: { name: string }) => tool.name).sort());
      expect(namespaceTools(catalog, "collaboration")).toBeUndefined();
      const developerText = (body: Record<string, any>): string[] => body.input
        .filter((item: { role?: string }) => item.role === "developer")
        .map((item: { content?: Array<{ text?: string }> }) => item.content?.map((part) => part.text ?? "").join("") ?? "");
      expect(developerText(catalog)).toEqual(developerText(control));
      expect(catalog.text).toEqual({ verbosity: "low" });
      console.info("[catalog-proof] real request fields", JSON.stringify({ control: { instructionsLength: control.instructions?.length, reasoning: control.reasoning, text: control.text, tools: controlTools }, catalog: { instructionsLength: catalog.instructions?.length, reasoning: catalog.reasoning, text: catalog.text, tools: catalogTools } }));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe.skipIf(pinnedVersion !== "codex-cli 0.159.2" && process.env.CODEX_PINNED_PROOF !== "required")("pinned app-server catalog proof", () => {
  it("keeps the planning tool list and instructions while applying catalog reasoning", async () => {
    expect(pinnedVersion).toBe("codex-cli 0.159.2");
    const bodies: Record<string, any>[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        bodies.push(JSON.parse(body));
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end([
          { type: "response.created", response: { id: "resp_app_server_proof" } },
          { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", id: "msg_app_server_proof", content: [{ type: "output_text", text: "plan complete" }] } },
          { type: "response.completed", response: { id: "resp_app_server_proof", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
        ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const loopback = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const makeExecutor = (spawnLog: Spawned[], observed: Array<{ files: string[]; copy?: string }>) => {
        const spawnImpl = ((cmd: string, args: string[], opts: Parameters<typeof spawn>[2]) =>
          realSpawn(cmd, args.map((arg) => (arg.startsWith("model_providers.openrouter.base_url=")
            ? `model_providers.openrouter.base_url=${JSON.stringify(loopback)}`
            : arg)), opts)) as typeof spawn;
        return new CodexExecutor(workspace, {
          auth: { invoke: async (_id, cb) => cb({ codexProvider: "openrouter", strippedKeys: [], env: { PATH: process.env.PATH ?? "/usr/bin", OPENROUTER_API_KEY: SYNTHETIC_KEY } }) },
          profileId: "p",
          allowRepositoryWrites: true,
          protocolDriver: createCodexPlanningDriver(),
          spawnImpl: ((cmd: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
            spawnLog.push({ cmd, args, env: opts.env as Record<string, string>, cwd: opts.cwd as string | undefined, stdin: "", signals: [] });
            const home = (opts.env as Record<string, string>).CODEX_HOME;
            const files = readdirSync(home).sort();
            observed.push({
              files,
              ...(files.includes("codex-model-catalog.json") ? { copy: readFileSync(join(home, "codex-model-catalog.json"), "utf8") } : {}),
            });
            return spawnImpl(cmd, args, opts);
          }) as typeof spawn,
        });
      };

      const observed: Array<{ files: string[]; copy?: string }> = [];
      for (const [index, model] of ["unknown/control-model", deepseekModel].entries()) {
        const log: Spawned[] = [];
        const result = await makeExecutor(log, observed).invoke({ ...base, model, agentStage: "planning", invocationTimeoutMs: 90_000 });
        expect(result.failure).toBeUndefined();
        expect(log).toHaveLength(1);
        expect(log[0].args.some((arg) => arg.startsWith("model_catalog_json="))).toBe(index === 1);
      }
      expect(observed).toHaveLength(2);
      expect(observed[0].files).toEqual(["config.toml"]);
      expect(observed[1].files).toEqual(["codex-model-catalog.json", "config.toml"]);
      expect(observed[0].copy).toBeUndefined();
      expect(JSON.parse(observed[1].copy!)).toMatchObject({ models: [expect.objectContaining({ slug: deepseekModel, apply_patch_tool_type: null })] });

      expect(bodies).toHaveLength(2);
      const [control, catalog] = bodies;
      const toolNames = (body: Record<string, any>): string[] => body.tools.map((tool: { type: string; name: string }) => `${tool.type}:${tool.name}`).sort();
      expect(toolNames(catalog)).toEqual(toolNames(control));
      expect(toolNames(catalog)).not.toContain("custom:apply_patch");
      expect(typeof control.instructions).toBe("string");
      expect(control.instructions.length).toBeGreaterThan(0);
      expect(catalog.instructions).toBe(control.instructions);
      expect(catalog.reasoning.effort).toBe("high");
      expect(control.reasoning?.effort).toBeUndefined();
      console.info("[catalog-proof] app-server request fields", JSON.stringify({ control: { instructionsLength: control.instructions?.length, reasoning: control.reasoning, tools: toolNames(control) }, catalog: { instructionsLength: catalog.instructions?.length, reasoning: catalog.reasoning, tools: toolNames(catalog) } }));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 120_000);
});

describe("attempt request usage merging", () => {
  it("replaces one thread contribution while preserving other threads and additive cost", () => {
    const executor = new CodexExecutor("/tmp", { auth: {} as ModelAuthClient, profileId: "p" });
    type T = import("../pipeline/types.js").RunTelemetry;
    const merge = (executor as unknown as { mergeTelemetry(a: T, b: T, start: number, previous?: T): T }).mergeTelemetry.bind(executor);
    const first: T = { outcome: "success", numTurns: null, durationMs: 1, costUsd: 1, tokensIn: 10, tokensOut: 5, cacheReadTokens: 2, cacheCreationTokens: 1 };
    const other = { ...first, tokensIn: 20, costUsd: 2 };
    const latest = { ...first, tokensIn: 40, tokensOut: 15, cacheReadTokens: 8, cacheCreationTokens: 4, costUsd: 3 };
    const combined = merge(first, other, 0);
    expect(combined).toMatchObject({ tokensIn: 30, tokensOut: 10, costUsd: 3 });
    expect(merge(combined, latest, 0, first)).toMatchObject({ tokensIn: 60, tokensOut: 20, cacheReadTokens: 10, cacheCreationTokens: 5, costUsd: 6 });
  });
  it("joins ordered rows and preserves usage-less siblings, but poisons missing usage rows", () => {
    const executor = new CodexExecutor("/tmp", { auth: {} as ModelAuthClient, profileId: "p" });
    const merge = (executor as unknown as { mergeTelemetry(a: unknown, b: unknown, start: number): import("../pipeline/types.js").RunTelemetry }).mergeTelemetry.bind(executor);
    const first = { outcome: "success", numTurns: null, durationMs: 1, costUsd: null, tokensIn: 3, tokensOut: 3, requestUsage: [[1, 0, 0, 1], [2, 0, 0, 2]] };
    const second = { ...first, requestUsage: [[3, 0, 0, 3], [4, 0, 0, 4]] };
    expect(merge(first, second, 0).requestUsage).toEqual([...first.requestUsage, ...second.requestUsage]);
    expect(merge(first, { ...second, requestUsage: undefined }, 0).requestUsage).toBeNull();
    expect(merge(first, { ...second, tokensIn: null, tokensOut: null, requestUsage: undefined }, 0).requestUsage).toEqual(first.requestUsage);
    const noSums = { ...second, tokensIn: null, tokensOut: null };
    expect(merge(first, noSums, 0).requestUsage).toEqual(first.requestUsage);
    expect(merge(noSums, first, 0).requestUsage).toEqual(first.requestUsage);
  });
});


describe("exec session request usage", () => {
  const row = (n: number, response_id?: string) => JSON.stringify({ type: "token_usage_record", payload: { response_id, usage: { input_tokens: n, output_tokens: 2 } } });
  function write(home: string, name: string, text: string) {
    const dir = join(home, "sessions", "2026", "12", "11");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  function authWith(env: Record<string, string>): FakeAuth {
    return { ...makeAuth(), client: { invoke: async (_id, run) => run({ env: { CODEX_API_KEY: SYNTHETIC_KEY, ...env }, strippedKeys: [] }) } };
  }
  it.each(["CODEX_HOME", "HOME"])("reads only its thread under %s in filename order", async key => {
    const home = testDir("usage-home");
    const codexHome = key === "HOME" ? join(home, ".codex") : home;
    const { executor } = make([{ stdout: message("done"), writeSession: () => {
      write(codexHome, "rollout-b-t1.jsonl", row(2));
      write(codexHome, "rollout-a-t1.jsonl", row(1));
      write(codexHome, "rollout-c-other.jsonl", "bad json");
    } }], {}, authWith({ [key]: home }));
    expect((await executor.invoke(base)).telemetry?.requestUsage).toEqual([[1, 0, 0, 2], [2, 0, 0, 2]]);
  });
  it("reads subscription files before removing the temporary home", async () => {
    let home = "";
    const { executor } = make([{ stdout: message("done"), writeSession: env => {
      home = env.CODEX_HOME;
      write(home, "rollout-t1.jsonl", row(1));
    } }], { auth: { invoke: async (_id, run) => run({ env: {}, codexProvider: "chatgpt-plan", strippedKeys: [] }) } });
    expect((await executor.invoke(base)).telemetry?.requestUsage).toEqual([[1, 0, 0, 2]]);
    expect(existsSync(home)).toBe(false);
  });
  it("uses os.homedir when the child environment has no home", async () => {
    const home = testDir("fallback-home");
    vi.spyOn(os, "homedir").mockReturnValue(home);
    const { executor } = make([{ stdout: message("ok"), writeSession: () => write(join(home, ".codex"), "rollout-t1.jsonl", row(7)) }], {}, authWith({}));
    expect((await executor.invoke(base)).telemetry?.requestUsage).toEqual([[7, 0, 0, 2]]);
  });
  it("excludes unsummed retry threads and replaces merged usage", async () => {
    const home = testDir("retry-home");
    const { executor } = make([
      { stdout: [ev({ type: "thread.started", thread_id: "first" })], exitCode: 1, stderr: "503 service unavailable", writeSession: () => write(home, "rollout-a-first.jsonl", row(1, "a")) },
      { stdout: message("ok"), writeSession: () => write(home, "rollout-b-t1.jsonl", row(2, "b")) },
    ], {}, authWith({ CODEX_HOME: home }));
    const result = await executor.invoke({ ...base, ...retry });
    expect(result.attempts).toBe(2);
    expect(result.telemetry?.requestUsage).toEqual([[2, 0, 0, 2]]);
  });
  it("reads a resumed thread once and deduplicates repeated responses", async () => {
    const { executor, log } = make([
      { stdout: [ev({ type: "thread.started", thread_id: "t1" }), ev({ type: "error", message: "unexpected status 401 Unauthorized: token expired" })], exitCode: 1,
        writeSession: env => write(env.CODEX_HOME, "rollout-t1.jsonl", row(1, "a")) },
      { stdout: message("ok"), writeSession: env => write(env.CODEX_HOME, "rollout-t1.jsonl", [row(1, "a"), row(1, "a"), row(2, "b")].join("\n")) },
    ], { auth: { invoke: async (_id, run) => run({ env: {}, codexProvider: "chatgpt-plan", strippedKeys: [] }) } });
    const result = await executor.invoke(base);
    expect(log[1].args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(result.telemetry?.requestUsage).toEqual([[1, 0, 0, 2], [2, 0, 0, 2]]);
  });
  it.each(["first run", "resume with thread event", "resume without thread event"])("matches experiment totals (%s)", async shape => {
    const resume = shape !== "first run";
    const rows = (n: number) => Array.from({ length: n }, (_, i) => [1000 * (i + 1) + 5, 100 * (i + 1), 0, 10 * (i + 1)]);
    const file = (n: number) => rows(n).map(([input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens]) => ev({ type: "token_usage_record", payload: { usage: { input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens } } })).join("\n");
    const stream = [...message("ok").slice(shape === "resume without thread event" ? 1 : 0, -1), ev({ type: "turn.completed", usage: { input_tokens: resume ? 36040 : 10020, cached_input_tokens: resume ? 3600 : 1000, cache_write_input_tokens: 0, output_tokens: resume ? 360 : 100 } })];
    const { executor, log } = make([
      ...(resume ? [{ stdout: [ev({ type: "thread.started", thread_id: "t1" }), ev({ type: "error", message: "unexpected status 401 Unauthorized: token expired" })], exitCode: 1, writeSession: (env: Record<string, string>) => write(env.CODEX_HOME, "rollout-t1.jsonl", file(4)) }] : []),
      { stdout: stream, writeSession: env => write(env.CODEX_HOME, "rollout-t1.jsonl", file(resume ? 8 : 4)) },
    ], { auth: { invoke: async (_id, run) => run({ env: {}, codexProvider: "chatgpt-plan", strippedKeys: [] }) } });
    const t = (await executor.invoke(base)).telemetry!;
    expect(t.requestUsage).toEqual(rows(resume ? 8 : 4));
    expect([0, 1, 2, 3].map(i => t.requestUsage!.reduce((sum, row) => sum + row[i], 0))).toEqual([t.tokensIn, t.cacheReadTokens, t.cacheCreationTokens, t.tokensOut]);
    if (resume) {
      expect(log[1].args.slice(0, 2)).toEqual(["exec", "resume"]);
      expect(log[1].args).toContain("t1");
    }
  });
  it("skips discovery for one unsummed attempt", async () => {
    const home = testDir("unsummed-home");
    const discover = vi.spyOn(fsPromises, "readdir");
    const { executor } = make([{ stdout: [ev({ type: "thread.started", thread_id: "t1" })], exitCode: 1, writeSession: () => write(home, "rollout-t1.jsonl", row(3)) }], {}, authWith({ CODEX_HOME: home }));
    expect((await executor.invoke(base)).telemetry?.requestUsage).toBeNull();
    expect(discover).not.toHaveBeenCalled();
  });
  it.each([null, false, true, 1, "usage"])("preserves errors with primitive telemetry %s", async telemetry => {
    const error = Object.assign(new Error("checkout failed"), { telemetry });
    const { executor } = make([], { auth: { invoke: async () => { throw error; } } });
    await expect(executor.invoke(base)).rejects.toBe(error);
    expect(error.telemetry).toBe(telemetry);
  });
  it.each([true, false])("replaces summed resumed thread totals and keeps its rows (thread event=%s)", async threadEvent => {
    const { executor, log } = make([
      { stdout: [...message("first"), ev({ type: "error", message: "unexpected status 401 Unauthorized: token expired" })], exitCode: 1 },
      { stdout: [...message("ok").slice(threadEvent ? 0 : 1, -1), ev({ type: "turn.completed", usage: { input_tokens: 30, output_tokens: 10, cached_input_tokens: 4, cache_write_input_tokens: 2 } })], writeSession: env => write(env.CODEX_HOME, "rollout-t1.jsonl", ev({ type: "token_usage_record", payload: { usage: { input_tokens: 30, cached_input_tokens: 4, cache_write_input_tokens: 2, output_tokens: 10 } } })) },
    ], { auth: { invoke: async (_id, run) => run({ env: {}, codexProvider: "chatgpt-plan", strippedKeys: [] }) } });
    const t = (await executor.invoke(base)).telemetry!;
    expect(log[1].args).toContain("resume");
    expect(t).toMatchObject({ tokensIn: 30, tokensOut: 10, cacheReadTokens: 4, cacheCreationTokens: 2, requestUsage: [[30, 4, 2, 10]] });
  });
  it("leaves auth checkout errors without telemetry when no child was spawned", async () => {
    const error = new ModelAuthClientError("checkpoint_uncertain", { profileId: "profile-1" });
    const discover = vi.spyOn(fsPromises, "readdir");
    const { executor, log } = make([], { auth: { invoke: async () => { throw error; } } });
    await expect(executor.invoke(base)).rejects.toBe(error);
    expect(log).toHaveLength(0);
    expect(error).not.toHaveProperty("telemetry");
    expect(discover).not.toHaveBeenCalled();
  });
  it("leaves a spawn failure without telemetry or session reads", async () => {
    const discover = vi.spyOn(fsPromises, "readdir");
    const { executor } = make([{ error: Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }) }]);
    const error = await executor.invoke(base).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty("telemetry");
    expect(discover).not.toHaveBeenCalled();
  });
  it("returns a result without telemetry unchanged and skips session reads", async () => {
    const home = testDir("no-telemetry-home");
    const discover = vi.spyOn(fsPromises, "readdir");
    const { executor } = make([{ stdout: message("ok"), writeSession: () => write(home, "rollout-t1.jsonl", row(3)) }], {}, authWith({ CODEX_HOME: home }));
    const result = { stdout: "ok", exitCode: 0, tokensUsed: 0 };
    vi.spyOn(executor as unknown as { runInvocation: () => Promise<typeof result> }, "runInvocation").mockResolvedValue(result);
    expect(await executor.invoke(base)).toBe(result);
    expect(result).not.toHaveProperty("telemetry");
    expect(discover).not.toHaveBeenCalled();
  });
  it("clears an unsummed pending thread before a retried spawn failure", async () => {
    const home = testDir("pending-thread-home");
    const telemetry = { outcome: "error" as const, numTurns: 1, durationMs: null, costUsd: null, tokensIn: 3, tokensOut: 2 };
    let calls = 0;
    const { executor, log } = make([
      { stdout: [ev({ type: "thread.started", thread_id: "t1" })], stdinError: true,
        writeSession: () => write(home, "rollout-t1.jsonl", row(3)) },
      { error: Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }) },
    ], { auth: { invoke: async (_id, run) => {
      calls++;
      try { return await run({ env: { CODEX_HOME: home, CODEX_API_KEY: SYNTHETIC_KEY }, strippedKeys: [] }); }
      catch (error) {
        throw Object.assign(error as Error, calls === 1 ? { code: "EAGAIN" } : { telemetry });
      }
    } } });
    await expect(executor.invoke({ ...base, ...retry })).rejects.toMatchObject({ telemetry: { requestUsage: null } });
    expect(log).toHaveLength(2);
  });
  it("retains a thread from an attempt that throws before returning", async () => {
    const home = testDir("throwing-attempt-home");
    const telemetry = { outcome: "error" as const, numTurns: 1, durationMs: null, costUsd: null, tokensIn: 3, tokensOut: 2 };
    const { executor } = make([{ stdout: [ev({ type: "thread.started", thread_id: "t1" })], stdinError: true,
      writeSession: () => write(home, "rollout-t1.jsonl", row(3)) }], { auth: { invoke: async (_id, run) => {
      try { return await run({ env: { CODEX_HOME: home, CODEX_API_KEY: SYNTHETIC_KEY }, strippedKeys: [] }); }
      catch (error) { throw Object.assign(error as Error, { telemetry }); }
    } } });
    await expect(executor.invoke(base)).rejects.toMatchObject({ code: "EPIPE", telemetry: { requestUsage: [[3, 0, 0, 2]] } });
  });
  it("enriches carried telemetry even when no child was spawned", async () => {
    const telemetry = { outcome: "error" as const, numTurns: null, durationMs: null, costUsd: null, tokensIn: null, tokensOut: null };
    const error = Object.assign(new Error("checkout failed"), { telemetry });
    const { executor, log } = make([], { auth: { invoke: async () => { throw error; } } });
    await expect(executor.invoke(base)).rejects.toBe(error);
    expect(log).toHaveLength(0);
    expect(error.telemetry).toEqual({ ...telemetry, requestUsage: null });
  });
  it("enriches the original thrown error before temporary home cleanup", async () => {
    const error = Object.assign(new Error("checkpoint failed"), { telemetry: { outcome: "error" as const, numTurns: 1, durationMs: null, costUsd: null, tokensIn: 3, tokensOut: 2 } });
    let home = "";
    const { executor } = make([{ stdout: message("ok"), writeSession: env => {
      home = env.CODEX_HOME;
      write(home, "rollout-t1.jsonl", row(3));
    } }], { auth: { invoke: async (_id, run) => {
      await run({ env: {}, codexProvider: "chatgpt-plan", strippedKeys: [] });
      throw error;
    } } });
    await expect(executor.invoke(base)).rejects.toBe(error);
    expect(error).toMatchObject({ telemetry: { requestUsage: [[3, 0, 0, 2]] } });
    expect(existsSync(home)).toBe(false);
  });
  it("does not discover session files for a protocol driver", async () => {
    const discover = vi.spyOn(fsPromises, "readdir");
    const { executor } = make([{ hang: true, dieOn: ["SIGTERM"] }], { protocolDriver: { run: async () => ({
      result: { stdout: "ok", exitCode: 0, tokensUsed: 0, telemetry: { outcome: "success", numTurns: 1, durationMs: null, costUsd: null, tokensIn: 8, tokensOut: 2, requestUsage: [[8, 0, 0, 2]] } },
      sawUnsafe: false, stopReason: null, threadId: "t1",
    }) } });
    expect((await executor.invoke(base)).telemetry?.requestUsage).toEqual([[8, 0, 0, 2]]);
    expect(discover).not.toHaveBeenCalled();
  });
  it("keeps a failed call's exit and failure when session discovery fails", async () => {
    const home = testDir("missing-home");
    const { executor } = make([{ stdout: [ev({ type: "thread.started", thread_id: "t1" })], exitCode: 1, stderr: "503 service unavailable" }], {}, authWith({ CODEX_HOME: home }));
    const result = await executor.invoke(base);
    expect(result.exitCode).toBe(1);
    expect(result.failure?.category).toBe("transient");
    expect(result.telemetry?.requestUsage).toBeNull();
  });
  it.each(["limit", "missing", "no-thread", "read-error"])("returns null without changing success on %s", async mode => {
    const home = testDir("usage-home");
    const { executor } = make([{ stdout: mode === "no-thread" ? message("done").slice(1) : message("done"), writeSession: () => {
      if (mode === "missing") return;
      if (mode === "read-error") { vi.spyOn(fsPromises, "readdir").mockRejectedValue(new Error("read failed")); mkdirSync(join(home, "sessions")); return; }
      write(home, "rollout-a-t1.jsonl", row(1));
      write(home, "rollout-b-t1.jsonl", row(2));
    } }], { sessionUsageMaxBytes: mode === "limit" ? Buffer.byteLength(row(1)) + 1 : undefined }, authWith({ CODEX_HOME: home }));
    const result = await executor.invoke(base);
    expect(result.exitCode).toBe(0);
    expect(result.telemetry?.requestUsage).toBeNull();
  });
});

describe("trusted per-call Codex configuration", () => {
  it.each(["implementation", "planning", "review"] as const)("filters configuration for %s argv and transport and logs names once", async (agentStage) => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    const clean = { model_reasoning_effort: "low", model_reasoning_summary: "concise" } as const;
    const run = vi.fn(async (_input: CodexTransportRunInput): Promise<CodexTransportResult> => ({
      result: { stdout: "done", exitCode: 0, tokensUsed: 0 },
      sawUnsafe: false, stopReason: null,
    }));
    const { executor, log } = make([{ stdout: message("done"), dieOn: ["SIGTERM"] }], {
      ...(agentStage === "implementation" ? {} : { protocolDriver: { policy: agentStage, run } }),
    });
    await executor.invoke({ ...base, agentStage, codexConfig: { ...clean, sandbox_mode: "danger-full-access", future: "secret" } as never });
    const args = log[0].args;
    for (const [name, value] of Object.entries(clean)) {
      const index = args.indexOf(`${name}=${JSON.stringify(value)}`);
      expect(index).toBeGreaterThan(0);
      expect(args[index - 1]).toBe("-c");
      expect(index).toBeLessThan(args.findIndex(a => a.startsWith("model_provider=")));
    }
    expect(args.join(" ")).not.toContain("secret");
    if (agentStage !== "implementation") expect(run.mock.calls[0][0].codexConfig).toEqual(clean);
    const lines = logged.mock.calls.map(c => c.join(" ")).filter(s => s.includes("applied codexConfig"));
    expect(lines).toEqual(["[codex] applied codexConfig names: model_reasoning_effort, model_reasoning_summary"]);
    expect(lines[0]).not.toContain("low");
    expect(lines[0]).not.toContain("concise");
  });

  it("drops disallowed values before argv and transport", async () => {
    const run = vi.fn(async (_input: CodexTransportRunInput): Promise<CodexTransportResult> => ({
      result: { stdout: "done", exitCode: 0, tokensUsed: 0 }, sawUnsafe: false, stopReason: null,
    }));
    const { executor, log } = make([{ dieOn: ["SIGTERM"] }], { protocolDriver: { policy: "planning", run } });
    await executor.invoke({ ...base, agentStage: "planning", codexConfig: { model_reasoning_effort: 123, model_reasoning_summary: "bogus" } as never });
    expect(run.mock.calls[0][0].codexConfig).toEqual({});
    expect(log[0].args.join(" ")).not.toContain("model_reasoning_");
  });

  it("logs no applied-codexConfig line when no name applies", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    const { executor } = make([{ dieOn: ["SIGTERM"] }]);
    await executor.invoke({ ...base, agentStage: "implementation", codexConfig: { future: "secret" } as never });
    expect(logged.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("applied codexConfig"))).toEqual([]);
  });
});
