import { spawn } from "node:child_process";
import { checkFullAccessAdmission, CodexFullAccessRefusedError, type FullAccessAdmissionReport } from "./full-access-admission.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { InvokeParams, LLMExecutor, LLMResult, RunTelemetry } from "./types.js";
import { CodexStreamParser, redactSecrets } from "./codex-stream.js";
import type { CodexProtocolDriver, CodexTransportResult } from "./codex-planning-adapter.js";
import { classifyLlmResult, classifySpawnError, isLlmResultFailure, type FailureRecord } from "./failure-classification.js";
import { CODEX_SKILLS_SUBDIR } from "./steps/install-skills.js";
import { computeBackoffMs } from "./retry-backoff.js";
import { suspendOriginWriteCredential } from "./executor.js";
import { CHATGPT_PLAN_ACCESS_TOKEN_ENV, type ModelAuthClient, type ModelInvocation } from "../model-auth-client.js";
import { startOpenRouterMeter, type OpenRouterMeter, type OpenRouterMeterCall } from "./openrouter-meter.js";

/** Default provider; the selected invocation can choose a ChatGPT plan or OpenRouter provider. */
export const CODEX_PROVIDER = "openai";

/** Provider id for a ChatGPT plan access token, sent to the Responses API with no `auth.json`. */
export const CHATGPT_PLAN_PROVIDER = "chatgpt_plan";

/** The seven `-c key=value` pairs that select the ChatGPT plan provider, as flat argv. */
export const chatgptPlanProviderArgs = (): string[] => {
  const t = `model_providers.${CHATGPT_PLAN_PROVIDER}`;
  return [
    `model_provider="${CHATGPT_PLAN_PROVIDER}"`,
    `${t}.name="ChatGPT plan"`,
    `${t}.base_url="https://api.openai.com/v1"`,
    `${t}.env_key=${JSON.stringify(CHATGPT_PLAN_ACCESS_TOKEN_ENV)}`,
    `${t}.wire_api="responses"`,
    `${t}.requires_openai_auth=false`,
    `${t}.supports_websockets=false`,
  ].flatMap((pair) => ["-c", pair]);
};

/** Provider id for an OpenAI API key on the app-server path, which reads the key from `CODEX_API_KEY` through `env_key`. */
export const OPENAI_API_KEY_PROVIDER = "openai_api_key";

const OPENAI_API_KEY_ENV = "CODEX_API_KEY";
const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";

/** The seven `-c key=value` pairs that select the API-key provider, as flat argv. */
export const openaiApiKeyProviderArgs = (baseUrl?: string): string[] => {
  const t = `model_providers.${OPENAI_API_KEY_PROVIDER}`;
  return [
    `model_provider="${OPENAI_API_KEY_PROVIDER}"`,
    `${t}.name="OpenAI API key"`,
    `${t}.base_url=${JSON.stringify(baseUrl ?? OPENAI_DEFAULT_BASE_URL)}`,
    `${t}.env_key=${JSON.stringify(OPENAI_API_KEY_ENV)}`,
    `${t}.wire_api="responses"`,
    `${t}.requires_openai_auth=false`,
    `${t}.supports_websockets=false`,
  ].flatMap((pair) => ["-c", pair]);
};

/** Fixed destination for the selected OpenRouter credential. */
export const OPENROUTER_PROVIDER = "openrouter";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const OPENROUTER_API_KEY_ENV = "OPENROUTER_API_KEY";

/**
 * One stable, non-secret identifier for every OpenRouter call in one runner process. OpenRouter's sticky routing
 * keys on `session_id`, `x-session-id`, then `prompt_cache_key`; Codex sends a per-thread cache key and
 * no `x-session-id`, so the runner supplies this header itself. Never a credential, at most 256 chars.
 */
export const OPENROUTER_SESSION_ID_HEADER = "x-session-id";
export const OPENROUTER_SESSION_ID_MAX_LENGTH = 256;

/** Validates the run identifier and returns the TOML assignment for the OpenRouter header. */
const openrouterSessionHeader = (sessionId: string): string => {
  if (sessionId.length === 0 || sessionId.length > OPENROUTER_SESSION_ID_MAX_LENGTH) {
    throw new Error("OpenRouter run session id must be 1-256 characters");
  }
  return `${OPENROUTER_SESSION_ID_HEADER}=${JSON.stringify(sessionId)}`;
};

/**
 * OpenRouter provider pairs; when a run session id is supplied, also its sticky-routing header.
 * `baseUrl` points the provider at this invocation's loopback meter; absent keeps the fixed endpoint.
 */
export const openrouterProviderArgs = (sessionId?: string, baseUrl?: string): string[] => {
  const t = `model_providers.${OPENROUTER_PROVIDER}`;
  return [
    `model_provider="${OPENROUTER_PROVIDER}"`,
    `${t}.name="OpenRouter"`,
    `${t}.base_url=${JSON.stringify(baseUrl ?? OPENROUTER_BASE_URL)}`,
    `${t}.env_key=${JSON.stringify(OPENROUTER_API_KEY_ENV)}`,
    `${t}.wire_api="responses"`,
    `${t}.requires_openai_auth=false`,
    `${t}.supports_websockets=false`,
    ...(sessionId ? [`${t}.http_headers.${openrouterSessionHeader(sessionId)}`] : []),
  ].flatMap((pair) => ["-c", pair]);
};

const DEFAULT_CODEX_MODEL_CATALOG_PATHS = [
  "/opt/ai-implement/codex-model-catalog.json",
  fileURLToPath(new URL("../../session/codex-model-catalog.json", import.meta.url)),
];

interface CodexModelCatalog {
  path: string;
  document: Record<string, unknown>;
  models: Record<string, unknown>[];
}

/**
 * Reads the first trusted catalog containing the requested model, distinguishing a missing optional
 * asset from a damaged one. A valid catalog without the model is not a match: later trusted paths
 * retain the precedence they had before the app-server shared this lookup.
 */
function loadCodexModelCatalog(model: string, paths: string[]): CodexModelCatalog | null {
  for (const path of paths) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      // Older runner images can omit this optional asset; retain Codex's existing fallback.
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn(`[codex] ignoring damaged model catalog at ${path}: invalid JSON`);
      continue;
    }
    const document = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    const models = document?.models;
    if (!Array.isArray(models)) {
      console.warn(`[codex] ignoring damaged model catalog at ${path}: missing models array`);
      continue;
    }
    const entries = models.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object" && !Array.isArray(entry));
    if (entries.some((entry) => entry.slug === model)) {
      return { path, document: document as Record<string, unknown>, models: entries };
    }
  }
  return null;
}

/** Trusted runner assets only: never resolve catalogs relative to the target repository. */
export function codexModelCatalogArgs(model: string, paths = DEFAULT_CODEX_MODEL_CATALOG_PATHS): string[] {
  const catalog = loadCodexModelCatalog(model, paths);
  return catalog ? ["-c", `model_catalog_json=${JSON.stringify(catalog.path)}`] : [];
}

/** App-server only: an OpenAI invocation with an API key needs the provider that reads it. */
const usesApiKeyProvider = (provider: CodexProviderKind | undefined, env: Record<string, string>): boolean =>
  provider === undefined && !!env[OPENAI_API_KEY_ENV];

type CodexProviderKind = ModelInvocation["codexProvider"];

/**
 * Credential names removed from the environment of every shell command the model runs. Codex's own process
 * keeps them; only the commands it spawns lose them. Add a name here to extend both launch paths.
 */
export const CODEX_SHELL_ENV_EXCLUDE = [
  "CODEX_API_KEY",
  "CODEX_HOME",
  "CHATGPT_PLAN_ACCESS_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENROUTER_API_KEY",
  // The shared OpenRouter invocation environment also carries Claude's bearer-token alias.
  "ANTHROPIC_AUTH_TOKEN",
] as const;

/** Pinned Codex 0.159.2 flag accepted by both `exec` and `exec resume`; intended for externally sandboxed environments. */
const FULL_ACCESS_FLAG = "--dangerously-bypass-approvals-and-sandbox";

const shellEnvPolicyArgs = (): string[] => ["-c", `shell_environment_policy.exclude=${JSON.stringify(CODEX_SHELL_ENV_EXCLUDE)}`];

/** Resumes allowed per invocation after the ChatGPT plan access token expires mid-run. */
const MAX_TOKEN_RESUMES = 2;
const RESUME_PROMPT = "Continue the task from where you stopped. Your previous turn ended because a credential expired.";

const DEFAULT_TERM_WAIT_MS = 5_000;
const DEFAULT_KILL_WAIT_MS = 5_000;
const POLL_MS = 10;

/** One fixed warning when the loopback meter cannot start; the run then reaches OpenRouter directly. */
const OPENROUTER_METER_START_WARNING = "[codex] OpenRouter meter could not start; sending calls straight to OpenRouter";
/** Added to the Codex child's proxy bypass while a meter is active, so meter traffic never reaches a proxy. */
const METER_NO_PROXY_HOST = "127.0.0.1";

/** Pinned-CLI rejections of an option or value we pass. Never retried, never falls back. */
const CONFIG_REJECTION_RE =
  /unexpected argument|unrecognized (option|argument|subcommand)|unknown (option|argument|flag|field|key|variant)|invalid value .* for|error loading config|invalid (type|value)[^\n]*\bin\b[^\n]*config|unknown model_provider|model provider .* not found/i;

/**
 * Thrown when a child could not be proven stopped, or a checkpoint is uncertain. The executor holds:
 * no further invocation is started until a human or the recovery path clears the situation.
 */
export class CodexRecoveryRequiredError extends Error {
  readonly code = "CODEX_RECOVERY_REQUIRED";
  readonly reason: "child_not_terminated" | "checkpoint_uncertain" | "held";
  constructor(reason: CodexRecoveryRequiredError["reason"]) {
    super(`Codex invocation requires recovery: ${reason}`);
    this.name = "CodexRecoveryRequiredError";
    this.reason = reason;
  }
}

const OPENAI_BASE_URL_REJECTED = "Selected OPENAI_BASE_URL is not an allowed local provider endpoint";

function validateSelectedOpenAIBaseUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(OPENAI_BASE_URL_REJECTED);
  }
  if (
    url.protocol !== "http:" ||
    (url.hostname !== "local-feedback-provider" && url.hostname !== "127.0.0.1") ||
    url.pathname !== "/v1" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    !url.port
  ) {
    throw new Error(OPENAI_BASE_URL_REJECTED);
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(OPENAI_BASE_URL_REJECTED);
  return raw;
}

/**
 * Defense in depth. Planning has its own native argv and tool surface (app-server, read-only sandbox, host
 * tools confined to `ai-output/comments`); `createStageExecutor` always supplies the protocol driver for it.
 * An executor reached for planning without one would fall back to the exec path, whose filesystem profile
 * bounds writes only and cannot disable `unified_exec`, so it throws before any auth checkout or spawn rather
 * than run planning with implementation write authority.
 */
export class CodexPlanningPolicyUnprovenError extends Error {
  readonly code = "CODEX_PLANNING_POLICY_UNPROVEN";
  constructor(stage: "planning" | "review" = "planning") {
    super(`Codex ${stage} is refused: its restricted, no-command policy is not enforceable on the pinned CLI`);
    this.name = "CodexPlanningPolicyUnprovenError";
  }
}

export interface CodexExecutorOptions {
  /** Parent folder for the trusted view folder; defaults to `tmpdir()`. Lets tests isolate their views. */
  viewParentDir?: string;
  /** Overrides the trusted catalog search paths; defaults to the runner paths above. Tests isolate its cases. */
  codexModelCatalogPaths?: string[];
  /** Auth client whose `invoke` supplies the isolated, selected environment and checkpoints afterward. */
  auth: Pick<ModelAuthClient, "invoke">;
  /** Selected account profile; the executor never switches to another. */
  profileId: string;
  /** Mirrors ClaudeCliExecutor: when true the publication credential is left in place. */
  allowRepositoryWrites?: boolean;
  /** Operator cancellation; aborting terminates the whole process group. */
  cancelSignal?: AbortSignal;
  spawnImpl?: typeof spawn;
  sleepImpl?: (ms: number) => Promise<void>;
  /** Monotonic-enough clock for the invocation deadline; tests inject a deterministic one. */
  nowImpl?: () => number;
  /** Bounded wait for exit after SIGTERM before escalating to SIGKILL. */
  termWaitMs?: number;
  /** Bounded wait for exit after SIGKILL before declaring the child unterminated. */
  killWaitMs?: number;
  /**
   * Optional native app-server transport (AII-1001). Absent = the default `codex exec` path, byte for
   * byte. Present, the executor still owns auth, argv, spawn, timeout, cancel, termination and held
   * recovery; the driver only speaks JSON-RPC over the child's stdio and returns a bounded result.
   */
  protocolDriver?: CodexProtocolDriver;
  /**
   * Absolute path of the installed, operator-selected project skills (planning and review). When set and present,
   * a read-only copy lands in the app-server view's HOME. Must not resolve inside the workspace, the selected
   * CODEX_HOME or a forbidden root.
   */
  trustedSkillsDir?: string;
  /**
   * Operator-approved ephemeral full access (AII-1437), validated by the runner against the trusted launch context.
   * Constructor-held and never recomputed: only `agentStage === "implementation"` can use it, planning and review
   * keep their restrictions, and no retry or resume path widens or narrows it. Default (absent) = existing sandbox.
   */
  implementationFullAccess?: true;
  /** Admission seam (tests). Defaults to the real root and host Docker socket access check. */
  fullAccessAdmission?: () => FullAccessAdmissionReport;
  /**
   * One identifier for OpenRouter calls in one runner process, sent as `x-session-id` by `createStageExecutor`.
   * Dispatched planning has a different id from implementation and review; absent = no header. Ignored for other providers.
   */
  openrouterSessionId?: string;
  /** Meter startup seam (tests). Defaults to the loopback meter; a rejection falls back to the fixed endpoint. */
  startMeter?: () => Promise<OpenRouterMeter>;
}

const SKILLS_REJECTED = "The trusted skills directory is not allowed in the app-server view";

function realOrNull(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/** Restores write bits under a view's HOME so a read-only skills copy can be removed by a non-root user. */
function removeView(root: string): void {
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      chmodSync(dir, 0o700);
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      try {
        if (lstatSync(full).isDirectory()) walk(full);
      } catch {
        // best effort
      }
    }
  };
  const userHome = join(root, "user-home");
  if (existsSync(userHome)) walk(userHome);
  rmSync(root, { recursive: true, force: true });
}

/** Marks a copied tree read-only without following links. */
function lockTree(dir: string): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) lockTree(full);
    else chmodSync(full, 0o444);
  }
  chmodSync(dir, 0o555);
}

interface AppServerView {
  root: string;
  home: string;
  /** Trusted empty HOME so user-level fallbacks (~/.codex, ~/.agents, skills, rules) cannot load. */
  userHome: string;
  cwd: string;
  /** Read-only catalog copy written beside config.toml, when the provider/model matches one. */
  modelCatalogPath?: string;
  /** True when the root belongs to the invocation (kept across resumes) rather than to one attempt. */
  shared: boolean;
}

type StopReason = "timeout" | "cancel" | "stdin";

interface Attempt {
  result: LLMResult;
  sawUnsafe: boolean;
  stop: StopReason | null;
  /** ChatGPT plan only: the provider answered 401, so the access token expired. */
  tokenExpired?: boolean;
  /** Thread id Codex reported, needed to resume after a token expiry. */
  threadId?: string | null;
}

/** Per-invocation state shared by every attempt: the sessions directory that lets `resume` find its thread. */
interface InvocationState {
  sessionsDir: string | null;
  resumeThreadId: string | null;
}

/**
 * Invocation-local meter state. The executor is cached per stage/profile and one invoke may spawn several
 * attempts, so the meter is created once per `invoke()` and reused across every internal retry; a new
 * `invoke()` gets a fresh object. `startAttempted` makes a failed startup warn and fall back exactly once.
 */
interface OpenRouterMeterState {
  meter: OpenRouterMeter | null;
  startAttempted: boolean;
  /** True once any attempt selected the OpenRouter provider, so finalization only touches OpenRouter results. */
  openrouter: boolean;
}

type SpawnFailure = Error & { codexSpawnFailure: true; sawUnsafe: boolean };

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Minimal JSON-schema check for required verdicts (no validator dependency is available)
// ---------------------------------------------------------------------------

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "object":
      return isObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "null":
      return value === null;
    default:
      return false;
  }
}

/** Validates `value` against the supported subset: type, enum, const, required, properties, additionalProperties:false, items. */
export function matchesSchema(value: unknown, schema: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (!isObject(schema)) return true;
  const type = schema.type;
  if (typeof type === "string" && !matchesType(value, type)) return false;
  if (Array.isArray(type) && !type.some((t) => typeof t === "string" && matchesType(value, t))) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) return false;
  if ("const" in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) return false;
  if (isObject(value)) {
    const props = isObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === "string" && !Object.prototype.hasOwnProperty.call(value, key)) return false;
      }
    }
    for (const [key, sub] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, key) && !matchesSchema(value[key], sub, depth + 1)) return false;
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) if (!Object.prototype.hasOwnProperty.call(props, key)) return false;
    } else if (isObject(schema.additionalProperties)) {
      for (const [key, v] of Object.entries(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key) && !matchesSchema(v, schema.additionalProperties, depth + 1)) return false;
      }
    }
  }
  if (Array.isArray(value) && isObject(schema.items)) {
    for (const item of value) if (!matchesSchema(item, schema.items, depth + 1)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Process-group control
// ---------------------------------------------------------------------------

function signalGroup(proc: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  const pid = proc.pid;
  if (typeof pid === "number") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // fall through to the leader alone
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // best-effort — the process may already be gone
  }
}

/** True once no process remains in the child's group (or the child has no real pid to probe). */
function groupGone(proc: ChildProcessWithoutNullStreams): boolean {
  const pid = proc.pid;
  if (typeof pid !== "number") return true;
  try {
    process.kill(-pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function waitUntil(predicate: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

function redactValues(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[redacted]");
  return out;
}

function sumNullable(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}

/**
 * Adds `127.0.0.1` to the Codex child's `NO_PROXY`/`no_proxy` while a meter is active. `HTTP(S)_PROXY`
 * reaches the model child, so without this the loopback meter traffic would be sent to the proxy.
 * Existing entries are kept; the value is only rewritten when the host is missing.
 */
function withMeterNoProxy(env: Record<string, string>): Record<string, string> {
  const add = (value: string | undefined): string => {
    const tokens = (value ?? "").split(",").map((token) => token.trim()).filter(Boolean);
    return tokens.includes(METER_NO_PROXY_HOST) ? tokens.join(",") : [...tokens, METER_NO_PROXY_HOST].join(",");
  };
  // Always cover both spellings so the child's proxy stack cannot pick the unpatched one.
  return { ...env, NO_PROXY: add(env.NO_PROXY), no_proxy: add(env.no_proxy) };
}

/**
 * Exact decimal sum of the meter's per-call costs, converted to a number only at this boundary. The
 * meter emits plain non-negative decimal text (e.g. `0.00000015`), so no exponent handling is needed.
 * Zero calls, or any call without a readable cost, yields null — never 0.
 */
function meteredCostUsd(calls: readonly OpenRouterMeterCall[]): number | null {
  if (calls.length === 0) return null;
  let total = 0n;
  let scale = 0;
  const scaled: Array<{ value: bigint; scale: number }> = [];
  for (const call of calls) {
    const parsed = call.costUsd === null ? null : parseDecimal(call.costUsd);
    if (!parsed) return null;
    scaled.push(parsed);
    if (parsed.scale > scale) scale = parsed.scale;
  }
  for (const { value, scale: own } of scaled) total += value * 10n ** BigInt(scale - own);
  // Format the exact integer sum back to plain decimal text and convert that text once. Dividing two
  // separately converted operands (Number(total) / 10 ** scale) turns a finite cost into NaN when both
  // overflow, and rounds intermediates for no reason.
  return Number(formatDecimal(total, scale));
}

/** Renders a non-negative scaled integer as plain decimal text with no exponent, trailing zeros trimmed. */
function formatDecimal(value: bigint, scale: number): string {
  if (scale === 0) return value.toString();
  const digits = value.toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale).replace(/0+$/, "");
  return fraction.length > 0 ? `${whole}.${fraction}` : whole;
}

/** Parses plain decimal text (`123`, `0.0001`) to an integer at its own scale; rejects anything else. */
function parseDecimal(text: string): { value: bigint; scale: number } | null {
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  const fraction = match[2] ?? "";
  return { value: BigInt(`${match[1]}${fraction}`), scale: fraction.length };
}

/** Complete telemetry with no observed usage; the metered cost fills `costUsd` at the call site. */
function emptyTelemetry(outcome: RunTelemetry["outcome"]): RunTelemetry {
  return { outcome, numTurns: null, durationMs: null, costUsd: null, tokensIn: null, tokensOut: null };
}

/**
 * Runs `codex exec` through the injected executor contract. Provider, model, sandbox and config
 * isolation are pinned on argv; credentials only ever arrive through the selected invocation
 * environment supplied by `ModelAuthClient.invoke`, which also checkpoints refreshed
 * authentication after every invocation, successful or not.
 */
export class CodexExecutor implements LLMExecutor {
  private held: CodexRecoveryRequiredError | null = null;
  private readonly spawnImpl: typeof spawn;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    private readonly workspaceDir: string,
    private readonly options: CodexExecutorOptions,
  ) {
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
    this.now = options.nowImpl ?? Date.now;
  }

  async invoke(params: InvokeParams): Promise<LLMResult> {
    if (this.held) throw new CodexRecoveryRequiredError("held");
    // Planning and review each require the app-server driver of their own policy; neither may fall back to exec.
    // A policy-less driver is accepted for planning only (pre-existing injected drivers); review demands its own.
    const driverPolicy = this.options.protocolDriver?.policy;
    if (
      (params.agentStage === "planning" && (!this.options.protocolDriver || (driverPolicy !== undefined && driverPolicy !== "planning"))) ||
      (params.agentStage === "review" && driverPolicy !== "review")
    ) {
      throw new CodexPlanningPolicyUnprovenError(params.agentStage);
    }
    if (this.usesFullAccess(params)) {
      // Before any auth checkout or spawn: a root user or a reachable host Docker socket voids the outer boundary.
      const report = (this.options.fullAccessAdmission ?? checkFullAccessAdmission)();
      if (!report.admitted) throw new CodexFullAccessRefusedError(report);
      // Fixed safe projection only: never the raw report, UID/group inventory, paths or credentials.
      const { nonRoot, socketPresent, socketReadable, socketWritable, admitted } = report;
      console.log(
        `[codex] implementation runs with operator-approved ephemeral full access (outer runner isolation): ${JSON.stringify({ nonRoot, socketPresent, socketReadable, socketWritable, admitted })}`,
      );
    }
    const startedAt = this.now();
    // `invocationTimeoutMs` bounds the whole invocation (every attempt and backoff), not each spawn.
    const deadlineAt = params.invocationTimeoutMs != null ? startedAt + params.invocationTimeoutMs : null;
    const state: InvocationState = { sessionsDir: null, resumeThreadId: null };
    // One meter per invoke, reused by every internal retry. It is started lazily once the selected
    // provider is known to be OpenRouter, and closed on every exit so a held child cannot reconnect.
    const meterState: OpenRouterMeterState = { meter: null, startAttempted: false, openrouter: false };
    try {
      const result = await this.runInvocation(params, startedAt, deadlineAt, state, meterState);
      return this.finalizeMeteredResult(result, meterState);
    } catch (err) {
      throw this.finalizeMeteredError(err, meterState);
    } finally {
      // The sessions directory lives exactly as long as the invocation, success or failure —
      // except while a child may still be alive: its CODEX_HOME must not be removed under it.
      if (state.sessionsDir && !this.held) removeView(state.sessionsDir);
      await this.closeMeter(meterState);
    }
  }

  /** The attempt loop for one invoke; meter state spans every retry it makes. */
  private async runInvocation(
    params: InvokeParams,
    startedAt: number,
    deadlineAt: number | null,
    state: InvocationState,
    meterState: OpenRouterMeterState,
  ): Promise<LLMResult> {
    const expectsStructuredOutput = params.expectsStructuredOutput ?? false;
    const stage = params.stage ?? "unknown";
    let attempt = 1;
    let totalSleptMs = 0;
    let carried: RunTelemetry | undefined;
    let resumes = 0;
    for (;;) {
        let outcome: Attempt;
        // Recheck at loop entry before EVERY spawn: a backoff, scheduler delay or earlier attempt may have
        // consumed the budget. An expired budget never reaches auth acquisition or spawn.
        if (deadlineAt !== null && this.now() >= deadlineAt) {
          outcome = expiredAttempt();
        } else {
          try {
            outcome = await this.invokeOnce(params, deadlineAt, state, meterState);
          } catch (err) {
            if (isSpawnFailure(err)) {
              const failure = classifySpawnError(err, { stage, attempt });
              const decision = this.retryDecision(params, failure, attempt, err.sawUnsafe, totalSleptMs);
              if (!decision.retry) throw Object.assign(err, { failure });
              totalSleptMs += await this.boundedSleep(decision.backoffMs, deadlineAt);
              attempt++;
              continue;
            }
            throw err;
          }
        }

        const merged = this.mergeTelemetry(carried, outcome.result.telemetry, startedAt);
        carried = merged;
        const settled: LLMResult = {
          ...outcome.result,
          telemetry: merged,
          tokensUsed: merged ? (merged.tokensIn ?? 0) + (merged.tokensOut ?? 0) : outcome.result.tokensUsed,
          attempts: attempt + resumes,
        };

        if (outcome.stop === "timeout") {
          return { ...settled, failure: this.stopFailure("timeout", settled, stage, attempt, startedAt) };
        }
        if (outcome.stop === "cancel") {
          return { ...settled, failure: this.stopFailure("cancel", settled, stage, attempt, startedAt) };
        }

        if (!isLlmResultFailure(settled, expectsStructuredOutput)) return settled;

        let failure = this.classify(settled, stage, attempt, expectsStructuredOutput);
        let retryAs = failure;
        if (outcome.tokenExpired) {
          // Only a ChatGPT plan attempt can report this. The next `auth.invoke` checks out a fresh token.
          const threadId = outcome.threadId ?? state.resumeThreadId;
          if (threadId) {
            const overBudget = resumes >= MAX_TOKEN_RESUMES || (deadlineAt !== null && this.now() >= deadlineAt);
            if (overBudget) {
              return {
                ...settled,
                failure: { ...failure, category: "auth", code: "AUTHENTICATION_REQUIRED", retryable: false, message: "Codex access token expired and could not be renewed within the resume budget" },
              };
            }
            resumes++;
            state.resumeThreadId = threadId;
            console.log(`[codex] token expired; resumed thread (${resumes}/${MAX_TOKEN_RESUMES})`);
            continue;
          }
          // No thread to resume: renew and start fresh under the ordinary retry rules.
          retryAs = { ...failure, category: "transient" };
          failure = { ...failure, category: "auth", code: "AUTHENTICATION_REQUIRED", retryable: false };
        }
        const decision = this.retryDecision(params, retryAs, attempt, outcome.sawUnsafe, totalSleptMs);
        if (!decision.retry) return { ...settled, failure };
        state.resumeThreadId = null;
        totalSleptMs += await this.boundedSleep(decision.backoffMs, deadlineAt);
        attempt++;
    }
  }

  /** Sleeps at most the remaining invocation budget; returns the time actually requested. */
  private async boundedSleep(backoffMs: number, deadlineAt: number | null): Promise<number> {
    const ms = deadlineAt === null ? backoffMs : Math.max(0, Math.min(backoffMs, deadlineAt - this.now()));
    await this.sleepImpl(ms);
    return ms;
  }

  /**
   * Starts the loopback meter once per invoke, the first time an attempt selects OpenRouter. A startup
   * rejection warns once and leaves `meter` null so Codex goes straight to the fixed endpoint.
   */
  private async ensureMeter(meterState: OpenRouterMeterState): Promise<void> {
    meterState.openrouter = true;
    if (meterState.startAttempted) return;
    meterState.startAttempted = true;
    try {
      meterState.meter = await (this.options.startMeter ?? startOpenRouterMeter)();
    } catch {
      console.warn(OPENROUTER_METER_START_WARNING);
      meterState.meter = null;
    }
  }

  /** Closes the meter if one started; a close fault never replaces the invocation outcome. */
  private async closeMeter(meterState: OpenRouterMeterState): Promise<void> {
    const meter = meterState.meter;
    meterState.meter = null;
    if (!meter) return;
    try {
      await meter.close();
    } catch {
      // Best-effort: the run already has its outcome.
    }
  }

  /**
   * Replaces the cost of an OpenRouter result with the metered sum and carries the calls for the stage
   * executor. The meter's full `calls()` is attached once here, after every attempt merged, so retries
   * are never lost. Non-OpenRouter results are untouched.
   */
  private finalizeMeteredResult(result: LLMResult, meterState: OpenRouterMeterState): LLMResult {
    if (!meterState.openrouter) return result;
    // The metered cost replaces any cost Codex's events carried. Without a meter (startup failed) it is
    // null/unavailable, never the event cost and never 0.
    const calls = meterState.meter ? meterState.meter.calls() : [];
    const costUsd = meterState.meter ? meteredCostUsd(calls) : null;
    const telemetry: RunTelemetry = result.telemetry ?? emptyTelemetry(result.exitCode === 0 ? "success" : "error");
    return { ...result, telemetry: { ...telemetry, costUsd }, ...(meterState.meter ? { openrouterCalls: calls } : {}) };
  }

  /**
   * Attaches the metered calls to a rethrown error so the stage executor can still report generation ids
   * and a metered cost. Thrown paths usually made no call, in which case the calls list is empty.
   */
  private finalizeMeteredError(err: unknown, meterState: OpenRouterMeterState): unknown {
    if (!meterState.openrouter) return err;
    if (typeof err !== "object" || err === null) return err;
    const calls = meterState.meter ? meterState.meter.calls() : [];
    const carried = (err as { telemetry?: RunTelemetry }).telemetry;
    Object.assign(err, {
      telemetry: { ...(carried ?? emptyTelemetry("error")), costUsd: meterState.meter ? meteredCostUsd(calls) : null },
      ...(meterState.meter ? { openrouterCalls: calls } : {}),
    });
    return err;
  }

  private classify(result: LLMResult, stage: string, attempt: number, expectsStructuredOutput: boolean): FailureRecord {
    const base = classifyLlmResult(result, {
      stage,
      attempt,
      expectsStructuredOutput,
      elapsedMs: result.telemetry?.durationMs ?? undefined,
    });
    // A rejected pinned option is a configuration failure, whatever the generic table made of it.
    if (result.exitCode !== 0 && !result.signal && CONFIG_REJECTION_RE.test(result.stderr ?? "")) {
      return { ...base, category: "config", code: "CODEX_CONFIG_REJECTED", retryable: false };
    }
    return base;
  }

  /** True when the child's own exit output proves a configuration or authentication rejection, which outranks a synthetic stdin failure. */
  private isDefinitiveRejection(result: LLMResult, params: InvokeParams): boolean {
    if (result.signal || result.exitCode === 0) return false;
    const failure = this.classify(result, params.stage ?? "unknown", 1, params.expectsStructuredOutput ?? false);
    return failure.category === "config" || failure.category === "auth";
  }

  private stopFailure(kind: "timeout" | "cancel", result: LLMResult, stage: string, attempt: number, startedAt: number): FailureRecord {
    const base = classifyLlmResult(result, { stage, attempt, expectsStructuredOutput: false, elapsedMs: this.now() - startedAt });
    if (kind === "timeout") {
      return { ...base, category: "crash", code: "INVOCATION_TIMEOUT", retryable: false, message: "Codex invocation exceeded its time limit" };
    }
    return { ...base, category: "cancelled", code: "INVOCATION_CANCELLED", retryable: false, message: "Codex invocation cancelled by the operator" };
  }

  /** Bounded same-profile retry: transient only, never after unsafe or uncertain tool history. */
  private retryDecision(
    params: InvokeParams,
    failure: FailureRecord,
    attempt: number,
    sawUnsafe: boolean,
    totalSleptMs: number,
  ): { retry: boolean; backoffMs: number } {
    const no = { retry: false, backoffMs: 0 };
    if (!params.retry || failure.category !== "transient" || sawUnsafe || this.held) return no;
    const { policy } = params.retry;
    if (attempt > policy.requestRetries) return no;
    const backoffMs = computeBackoffMs(attempt, policy);
    if (totalSleptMs + backoffMs > policy.backoffMaxMs * 2) return no;
    return { retry: true, backoffMs };
  }

  private mergeTelemetry(prev: RunTelemetry | undefined, latest: RunTelemetry | undefined, startedAt: number): RunTelemetry | undefined {
    if (!latest) return prev;
    const durationMs = this.now() - startedAt;
    if (!prev) return { ...latest, durationMs };
    return {
      ...latest,
      tokensIn: sumNullable(prev.tokensIn, latest.tokensIn),
      tokensOut: sumNullable(prev.tokensOut, latest.tokensOut),
      costUsd: sumNullable(prev.costUsd, latest.costUsd),
      cacheReadTokens: sumNullable(prev.cacheReadTokens, latest.cacheReadTokens),
      cacheCreationTokens: sumNullable(prev.cacheCreationTokens, latest.cacheCreationTokens),
      durationMs,
    };
  }

  /** One spawn inside one `ModelAuthClient.invoke`, so authentication is checkpointed even on failure. */
  private async invokeOnce(params: InvokeParams, deadlineAt: number | null, state: InvocationState, meterState: OpenRouterMeterState): Promise<Attempt> {
    let signalRecovery: (err: CodexRecoveryRequiredError) => void = () => {};
    const recovery = new Promise<never>((_, reject) => (signalRecovery = reject));
    const requiredMs = deadlineAt !== null ? Math.max(0, deadlineAt - this.now()) : params.invocationTimeoutMs;
    try {
      // If the child cannot be proven dead, the callback must never settle: the client
      // checkpoints on both return and throw, so settling would mark the profile ready. The pending invoke keeps the
      // profile "invoking" (no second invocation, no dispose), while the race below surfaces the
      // recovery-required error to the caller.
      const invocation = this.options.auth.invoke(this.options.profileId, async (selected) => {
        try {
          // Start the meter only when this attempt actually selects OpenRouter, so other providers never touch it.
          if (selected.codexProvider === "openrouter") await this.ensureMeter(meterState);
          return await this.runChild(params, selected.env, deadlineAt, state, selected.codexProvider, meterState);
        } catch (err) {
          const held = this.held;
          if (held && held.reason === "child_not_terminated") {
            signalRecovery(held);
            return new Promise<Attempt>(() => {});
          }
          throw err;
        }
      }, requiredMs !== undefined ? { requiredMs } : undefined);
      invocation.catch(() => {});
      return await Promise.race([invocation, recovery]);
    } catch (err) {
      const category = (err as { category?: unknown } | null)?.category;
      if (category === "checkpoint_uncertain" || category === "checkpoint_rejected") {
        this.held = new CodexRecoveryRequiredError("checkpoint_uncertain");
      }
      throw err;
    }
  }

  /**
   * Sandbox argv from a trusted policy keyed on the fixed `agentStage` only, never on repository
   * config or caller-supplied flags. An absent stage keeps the legacy `builtinTools` mapping.
   * Planning never reaches here: it runs on the app-server path with its own argv.
   */
  private usesFullAccess(params: InvokeParams): boolean {
    return this.options.implementationFullAccess === true && params.agentStage === "implementation";
  }

  private sandboxArgs(params: InvokeParams): string[] {
    if (this.usesFullAccess(params)) return [FULL_ACCESS_FLAG];
    switch (params.agentStage) {
      case "review":
        return ["--sandbox", "read-only"];
      case "implementation":
        return ["--sandbox", "workspace-write"];
      default:
        return ["--sandbox", params.builtinTools ? "read-only" : "workspace-write"];
    }
  }

  /** `codex exec resume` has no `--sandbox`; the same policy is passed as the `sandbox_mode` config override. */
  private resumeSandboxArgs(params: InvokeParams): string[] {
    // The pinned `exec resume` accepts the same bypass flag, so a resumed thread keeps exactly the fresh authority.
    if (this.usesFullAccess(params)) return [FULL_ACCESS_FLAG];
    const [, mode] = this.sandboxArgs(params);
    return ["-c", `sandbox_mode=${JSON.stringify(mode)}`];
  }

  private buildArgs(params: InvokeParams, schemaPath: string | null, baseUrl?: string, provider?: CodexProviderKind, resumeThreadId?: string | null, meterBaseUrl?: string): string[] {
    // Pinned selection is placed on argv, after the ignore flags, so user or project config
    // cannot change it. No Claude-only flag is ever passed, and the bypass flag appears only for an approved implementation stage.
    const args = [
      "exec",
      ...(resumeThreadId ? ["resume"] : []),
      "--json",
      "--ignore-user-config",
      "--ignore-rules",
      "--model",
      params.model,
      ...(provider === "openrouter" ? openrouterProviderArgs(this.options.openrouterSessionId, meterBaseUrl) : provider === "chatgpt-plan" ? chatgptPlanProviderArgs() : ["-c", `model_provider="${CODEX_PROVIDER}"`]),
      ...(provider === "openrouter" ? codexModelCatalogArgs(params.model, this.options.codexModelCatalogPaths ?? DEFAULT_CODEX_MODEL_CATALOG_PATHS) : []),
      ...shellEnvPolicyArgs(),
      ...(baseUrl && provider === undefined ? ["-c", `openai_base_url=${JSON.stringify(baseUrl)}`] : []),
      ...(resumeThreadId ? this.resumeSandboxArgs(params) : this.sandboxArgs(params)),
    ];
    if (schemaPath) args.push("--output-schema", schemaPath);
    // `-` reads the prompt from stdin: no argv size ceiling and nothing sensitive on the command line.
    if (resumeThreadId) args.push(resumeThreadId);
    args.push("-");
    return args;
  }

  /** Trusted app-server argv. Nothing here is model- or repository-controlled; config comes only from argv. */
  private buildAppServerArgs(params: InvokeParams, provider?: CodexProviderKind, apiKey = false, baseUrl?: string, modelCatalogPath?: string, meterBaseUrl?: string): string[] {
    // The pinned app-server accepts only --stdio/--strict-config/-c: no --ignore-* flags. Isolation comes
    // from the executor-owned trusted CODEX_HOME and empty cwd (see createAppServerView); --strict-config
    // only rejects unknown settings, it does not ignore configuration.
    return [
      "app-server",
      "--strict-config",
      "-c",
      `model=${JSON.stringify(params.model)}`,
      ...(provider === "openrouter"
        ? openrouterProviderArgs(this.options.openrouterSessionId, meterBaseUrl)
        : provider === "chatgpt-plan"
          ? chatgptPlanProviderArgs()
          : apiKey
            ? openaiApiKeyProviderArgs(baseUrl)
            : ["-c", `model_provider="${CODEX_PROVIDER}"`]),
      ...(modelCatalogPath ? ["-c", `model_catalog_json=${JSON.stringify(modelCatalogPath)}`] : []),
      "-c",
      'approval_policy="never"',
      "-c",
      'sandbox_mode="read-only"',
      "-c",
      "features.shell_tool=false",
      "-c",
      "features.view_image=false",
      "-c",
      "features.multi_agent=false",
      "-c",
      "agents.enabled=false",
      "-c",
      "features.goals=false",
      "-c",
      "features.unified_exec=false",
      "-c",
      'web_search="disabled"',
      ...shellEnvPolicyArgs(),
    ];
  }

  /**
   * Trusted per-invoke view for the app-server: a CODEX_HOME holding only our config.toml (no auth.json: the
   * credential arrives as an env var), an empty HOME, and an empty protocol cwd. Nothing else from the selected home,
   * the user home or the repository is visible to the child's config/rules/MCP loaders.
   */
  private createAppServerView(selectedHome: string | undefined, model: string, baseUrl?: string, provider?: CodexProviderKind, state?: InvocationState, apiKey = false, meterBaseUrl?: string): AppServerView {
    // A ChatGPT plan view outlives one attempt: its CODEX_HOME holds the thread that `thread/resume` reloads.
    const shared = provider === "chatgpt-plan" && !!state;
    const root = shared && state.sessionsDir ? state.sessionsDir : mkdtempSync(join(this.options.viewParentDir ?? tmpdir(), "codex-view-"));
    if (shared) state.sessionsDir = root;
    const home = join(root, "home");
    const cwd = join(root, "cwd");
    const userHome = join(root, "user-home");
    try {
      return this.populateAppServerView({ root, home, cwd, userHome, shared }, selectedHome, model, baseUrl, provider, apiKey, meterBaseUrl);
    } catch (err) {
      // No child exists yet, so removing a half-built view cannot race a live process. A shared root is the invocation's to remove.
      if (!shared) removeView(root);
      throw err;
    }
  }

  private populateAppServerView(
    { root, home, cwd, userHome, shared }: Pick<AppServerView, "root" | "home" | "cwd" | "userHome" | "shared">,
    selectedHome: string | undefined,
    model: string,
    baseUrl?: string,
    provider?: CodexProviderKind,
    apiKey = false,
    meterBaseUrl?: string,
  ): AppServerView {
    const plan = provider === "chatgpt-plan";
    const openrouter = provider === "openrouter";
    mkdirSync(home, { mode: 0o700, recursive: true });
    const matchingCatalog = openrouter ? loadCodexModelCatalog(model, this.options.codexModelCatalogPaths ?? DEFAULT_CODEX_MODEL_CATALOG_PATHS) : null;
    let modelCatalogPath: string | undefined;
    if (matchingCatalog) {
      modelCatalogPath = join(home, "codex-model-catalog.json");
      const readOnlyCatalog = {
        ...matchingCatalog.document,
        models: matchingCatalog.models.map((entry) => ({ ...entry, apply_patch_tool_type: null })),
      };
      writeFileSync(modelCatalogPath, JSON.stringify(readOnlyCatalog), { mode: 0o400 });
    }
    mkdirSync(userHome, { mode: 0o700, recursive: true });
    mkdirSync(cwd, { mode: 0o700, recursive: true });
    writeFileSync(
      join(home, "config.toml"),
      [
        `model = ${JSON.stringify(model)}`,
        `model_provider = "${openrouter ? OPENROUTER_PROVIDER : plan ? CHATGPT_PLAN_PROVIDER : apiKey ? OPENAI_API_KEY_PROVIDER : CODEX_PROVIDER}"`,
        'approval_policy = "never"',
        'sandbox_mode = "read-only"',
        // The selected OpenAI provider redirect: the SELECTED invoke env's OPENAI_BASE_URL (trusted, set by
        // the auth client or a synthetic test), never the selected home's or repository's config.
        ...(baseUrl && !openrouter && !plan && !apiKey ? [`openai_base_url = ${JSON.stringify(baseUrl)}`] : []),
        ...(plan
          ? [
              "",
              `[model_providers.${CHATGPT_PLAN_PROVIDER}]`,
              'name = "ChatGPT plan"',
              'base_url = "https://api.openai.com/v1"',
              `env_key = ${JSON.stringify(CHATGPT_PLAN_ACCESS_TOKEN_ENV)}`,
              'wire_api = "responses"',
              "requires_openai_auth = false",
              "supports_websockets = false",
            ]
          : []),
        ...(openrouter
          ? [
              "",
              `[model_providers.${OPENROUTER_PROVIDER}]`,
              'name = "OpenRouter"',
              `base_url = ${JSON.stringify(meterBaseUrl ?? OPENROUTER_BASE_URL)}`,
              `env_key = ${JSON.stringify(OPENROUTER_API_KEY_ENV)}`,
              'wire_api = "responses"',
              "requires_openai_auth = false",
              "supports_websockets = false",
              // The runner process's sticky-routing header: shared by its OpenRouter calls.
              ...(this.options.openrouterSessionId
                ? [`[model_providers.${OPENROUTER_PROVIDER}.http_headers]`, `${openrouterSessionHeader(this.options.openrouterSessionId)}`]
                : []),
            ]
          : []),
        ...(apiKey
          ? [
              "",
              `[model_providers.${OPENAI_API_KEY_PROVIDER}]`,
              'name = "OpenAI API key"',
              `base_url = ${JSON.stringify(baseUrl ?? OPENAI_DEFAULT_BASE_URL)}`,
              `env_key = ${JSON.stringify(OPENAI_API_KEY_ENV)}`,
              'wire_api = "responses"',
              "requires_openai_auth = false",
              "supports_websockets = false",
            ]
          : []),
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    this.copyTrustedSkills(userHome, selectedHome, root);
    return { root, home, userHome, cwd, ...(modelCatalogPath ? { modelCatalogPath } : {}), shared };
  }

  /** Copies the trusted skills into the view HOME, read-only. Nothing else enters HOME; errors carry no path. */
  private copyTrustedSkills(userHome: string, selectedHome: string | undefined, root: string): void {
    const dir = this.options.trustedSkillsDir;
    if (!dir) return;
    const real = realOrNull(dir);
    if (!real) return;
    const forbidden = [this.workspaceDir, selectedHome, root]
      .filter((p): p is string => !!p)
      .map((p) => realOrNull(p) ?? p);
    if (forbidden.some((f) => isInside(real, f))) throw new Error(SKILLS_REJECTED);
    const dest = join(userHome, CODEX_SKILLS_SUBDIR);
    // A shared view is populated again on each attempt; the first copy stays.
    if (existsSync(dest)) return;
    mkdirSync(join(dest, ".."), { mode: 0o700, recursive: true });
    // Symbolic links are dropped, not followed or recreated: no outside content stays reachable through the copy.
    cpSync(real, dest, { recursive: true, dereference: false, filter: (src) => !lstatSync(src).isSymbolicLink() });
    lockTree(dest);
    const count = readdirSync(dest).filter((n) => lstatSync(join(dest, n)).isDirectory()).length;
    console.log(`[codex] app-server skills copied=${count}`);
  }

  private async runChild(params: InvokeParams, selectedEnv: Record<string, string>, deadlineAt: number | null, state: InvocationState, provider: CodexProviderKind, meterState: OpenRouterMeterState): Promise<Attempt> {
    let env = selectedEnv;
    let view: AppServerView | null = null;
    let restoreOrigin: (() => void) | null = null;
    if (!this.options.allowRepositoryWrites) {
      try {
        restoreOrigin = suspendOriginWriteCredential(this.workspaceDir);
      } catch (err) {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { notASpawnFailure: true });
      }
    }

    const resumeThreadId = provider === "chatgpt-plan" ? state.resumeThreadId : null;
    // The selected provider's URL: the meter's base URL when one is active, otherwise the fixed endpoint.
    const meterBaseUrl = provider === "openrouter" && meterState.meter ? meterState.meter.baseUrl : undefined;
    if (meterBaseUrl) env = withMeterNoProxy(env);
    if (resumeThreadId) params = { ...params, prompt: RESUME_PROMPT };
    let schemaDir: string | null = null;
    try {
      let schemaPath: string | null = null;
      if (params.jsonSchema) {
        schemaDir = mkdtempSync(join(tmpdir(), "codex-schema-"));
        schemaPath = join(schemaDir, "output-schema.json");
        writeFileSync(schemaPath, JSON.stringify(params.jsonSchema), { mode: 0o600 });
      }
      const apiKey = !!this.options.protocolDriver && usesApiKeyProvider(provider, selectedEnv);
      if (this.options.protocolDriver) {
        view = this.createAppServerView(selectedEnv.CODEX_HOME, params.model, validateSelectedOpenAIBaseUrl(selectedEnv.OPENAI_BASE_URL), provider, state, apiKey, meterBaseUrl);
        env = { ...selectedEnv, CODEX_HOME: view.home, HOME: view.userHome };
        if (meterBaseUrl) env = withMeterNoProxy(env);
      } else if (provider === "chatgpt-plan") {
        // The plan token arrives as an env var, so there is no selected home: the executor owns one, and
        // `exec resume` finds the thread's session files in it for the whole invocation.
        state.sessionsDir ??= mkdtempSync(join(tmpdir(), "codex-sessions-"));
        env = { ...selectedEnv, CODEX_HOME: state.sessionsDir };
      }
      const args = this.options.protocolDriver
        ? this.buildAppServerArgs(params, provider, apiKey, validateSelectedOpenAIBaseUrl(selectedEnv.OPENAI_BASE_URL), view?.modelCatalogPath, meterBaseUrl)
        : this.buildArgs(params, schemaPath, validateSelectedOpenAIBaseUrl(selectedEnv.OPENAI_BASE_URL), provider, resumeThreadId, meterBaseUrl);
      // Auth acquisition and view setup may have consumed the budget: never spawn with an expired timeout.
      if (deadlineAt !== null && this.now() >= deadlineAt) return expiredAttempt();
      const attempt = await this.spawnAndWait(params, args, env, view ?? undefined, selectedEnv.CODEX_HOME, deadlineAt, provider, resumeThreadId);
      // spawnAndWait throws rather than returning while a child may live; the explicit guard keeps that invariant local.
      return attempt;
    } finally {
      if (schemaDir) rmSync(schemaDir, { recursive: true, force: true });
      // The view stays in place while a child may live: it must not be removed.
      if (view && !this.held && !view.shared) removeView(view.root);
      if (this.held?.reason === "child_not_terminated") {
        // A child that may still be alive must never regain the publication credential.
        console.log("[codex] origin left protected: child not confirmed terminated");
      } else {
        try {
          restoreOrigin?.();
        } catch (err) {
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), { notASpawnFailure: true });
        }
      }
    }
  }

  private async spawnAndWait(
    params: InvokeParams,
    args: string[],
    env: Record<string, string>,
    view?: AppServerView,
    selectedHome?: string,
    deadlineAt: number | null = null,
    provider?: CodexProviderKind,
    resumeThreadId?: string | null,
  ): Promise<Attempt> {
    const termWaitMs = this.options.termWaitMs ?? DEFAULT_TERM_WAIT_MS;
    const killWaitMs = this.options.killWaitMs ?? DEFAULT_KILL_WAIT_MS;
    const parser = new CodexStreamParser();
    const driver = this.options.protocolDriver;
    const haltController = new AbortController();
    let stderrText = "";
    let transport: CodexTransportResult | null = null;
    let driverRun: Promise<void> = Promise.resolve();
    const secrets = Object.entries(env)
      .filter(([k, v]) => /KEY|TOKEN|SECRET|PASSWORD|AUTH/i.test(k) && v.length >= 8)
      .map(([, v]) => v);

    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = this.spawnImpl("codex", args, {
        cwd: view ? view.cwd : this.workspaceDir,
        stdio: ["pipe", "pipe", "pipe"],
        env,
        // Own process group, so termination reaches every descendant the CLI forks.
        detached: true,
      }) as ChildProcessWithoutNullStreams;
    } catch (err) {
      throw spawnFailure(err);
    }

    const st = {
      closed: false,
      exit: { code: null, signal: null } as { code: number | null; signal: NodeJS.Signals | null },
      spawnError: null as Error | null,
      reason: null as StopReason | null,
      terminating: null as Promise<boolean> | null,
    };
    let wake: () => void = () => {};
    const woken = new Promise<void>((r) => (wake = r));

    const terminate = async (): Promise<boolean> => {
      signalGroup(proc, "SIGTERM");
      if (await waitUntil(() => st.closed && groupGone(proc), termWaitMs)) return true;
      signalGroup(proc, "SIGKILL");
      return waitUntil(() => st.closed && groupGone(proc), killWaitMs);
    };
    const requestStop = (r: StopReason): void => {
      if (st.reason) return;
      st.reason = r;
      haltController.abort();
      st.terminating = terminate();
      wake();
    };

    if (!driver) proc.stdout.on("data", (d: Buffer) => parser.push(d.toString()));
    proc.stderr.on("data", (d: Buffer) => {
      parser.pushStderr(d.toString());
      if (driver && stderrText.length < 64_000) stderrText += d.toString().slice(0, 64_000 - stderrText.length);
    });
    proc.on("close", (code, signal) => {
      st.closed = true;
      st.exit = { code, signal };
      wake();
    });
    proc.on("error", (err) => {
      st.spawnError ??= err;
      // A child that never started has nothing to wait for.
      if (typeof proc.pid !== "number") st.closed = true;
      else requestStop("stdin");
      wake();
    });
    proc.stdin.on("error", () => requestStop("stdin"));
    let stopFlowDone = false;
    if (driver) {
      // The driver gets stream handles only: never the process, so it cannot signal, wait on or reap it.
      const onDriverDone = (outcome: CodexTransportResult): void => {
        transport = outcome;
        if (stopFlowDone || st.reason) return;
        if (outcome.stopReason) {
          requestStop(outcome.stopReason);
          return;
        }
        // A finished protocol exchange is not proof the group stopped: end stdin and run the same termination proof.
        try {
          proc.stdin.end();
        } catch {
          // best-effort
        }
        if (!st.terminating) {
          st.terminating = terminate();
          wake();
        }
      };
      driverRun = driver
        .run({
          io: { stdin: proc.stdin, stdout: proc.stdout, halt: haltController.signal },
          prompt: params.prompt,
          model: params.model,
          ...(provider === "openrouter"
            ? { modelProvider: OPENROUTER_PROVIDER }
            : provider === "chatgpt-plan"
              ? { modelProvider: CHATGPT_PLAN_PROVIDER }
              : usesApiKeyProvider(provider, env)
                ? { modelProvider: OPENAI_API_KEY_PROVIDER }
                : {}),
          ...(resumeThreadId ? { resumeThreadId } : {}),
          workspaceDir: this.workspaceDir,
          ...(view ? { protocolCwd: view.cwd } : {}),
          ...(params.jsonSchema ? { jsonSchema: params.jsonSchema } : {}),
          forbiddenRoots: [env.CODEX_HOME, selectedHome, view?.root].filter((p): p is string => !!p),
          redact: (text) => redactValues(text, secrets),
        })
        .then(onDriverDone, () => {
          onDriverDone({
            result: {
              stdout: "",
              stderr: "codex app-server transport: protocol_error: driver rejected",
              exitCode: 1,
              tokensUsed: 0,
              terminalStatus: { subtype: "error", isError: true },
              signal: null,
            },
            sawUnsafe: true,
            stopReason: null,
          });
        });
    } else {
      try {
        proc.stdin.end(params.prompt);
      } catch {
        requestStop("stdin");
      }
    }

    const timeoutMs = deadlineAt !== null ? Math.max(0, deadlineAt - this.now()) : params.invocationTimeoutMs;
    const timer = timeoutMs != null ? setTimeout(() => requestStop("timeout"), timeoutMs) : null;
    const onAbort = (): void => requestStop("cancel");
    const signal = this.options.cancelSignal;
    if (signal?.aborted) requestStop("cancel");
    else signal?.addEventListener("abort", onAbort, { once: true });

    let stopped: boolean;
    try {
      await woken;
      if (st.terminating) {
        stopped = await st.terminating;
      } else {
        // Leader exited on its own; make sure no descendant outlives it.
        stopped = await waitUntil(() => groupGone(proc), 0);
        if (!stopped) stopped = await terminate();
      }
    } finally {
      stopFlowDone = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    if (!stopped) {
      try {
        proc.stdout?.destroy?.();
        proc.stderr?.destroy?.();
        proc.stdin?.destroy?.();
        proc.unref?.();
      } catch {
        // best-effort teardown
      }
      this.held = new CodexRecoveryRequiredError("child_not_terminated");
      throw this.held;
    }

    let sawUnsafe: boolean;
    let result: LLMResult;
    let tokenExpired = false;
    let threadId: string | null = null;
    if (driver) {
      haltController.abort();
      await driverRun;
      const outcome = transport as CodexTransportResult | null;
      sawUnsafe = outcome?.sawUnsafe ?? true;
      tokenExpired = outcome?.tokenExpired ?? false;
      threadId = outcome?.threadId ?? null;
      if (st.spawnError && typeof proc.pid !== "number") {
        throw spawnFailure(st.spawnError, sawUnsafe);
      }
      // The child was stopped by the executor, so its exit status says nothing about the exchange.
      const base: LLMResult = outcome?.result ?? {
        stdout: "",
        exitCode: 1,
        tokensUsed: 0,
        terminalStatus: { subtype: "error", isError: true },
      };
      const stderr = [base.stderr ?? "", redactSecrets(stderrText)].filter(Boolean).join("\n");
      result = { ...base, stderr, signal: null };
    } else {
      parser.end();
      sawUnsafe = parser.sawUnsafeActivity;
      tokenExpired = parser.tokenExpired;
      threadId = parser.threadId;
      if (st.spawnError && typeof proc.pid !== "number") {
        throw spawnFailure(st.spawnError, sawUnsafe);
      }
      result = parser.toResult({ exitCode: st.exit.code ?? 1, signal: st.exit.signal ?? null });
    }
    if (st.reason === "stdin" && !this.isDefinitiveRejection(result, params)) {
      // The prompt never reached the CLI intact; surface it through the spawn rail (EPIPE is transient).
      throw spawnFailure(Object.assign(new Error("codex stdin closed before the prompt was delivered"), { code: "EPIPE" }), sawUnsafe);
    }
    if (result.structuredOutput !== undefined && params.expectsStructuredOutput && params.jsonSchema) {
      if (!matchesSchema(result.structuredOutput, params.jsonSchema)) delete result.structuredOutput;
    }
    const clean: LLMResult = {
      ...result,
      stdout: redactValues(result.stdout, secrets),
      stderr: redactValues(result.stderr ?? "", secrets),
    };
    if (clean.stderr?.trim()) console.error("[codex] stderr:", clean.stderr.trim());
    const stop = st.reason === "timeout" || st.reason === "cancel" ? st.reason : null;
    // Only a ChatGPT plan token can be renewed; with an API key a 401 fails as it always has.
    const expired = provider === "chatgpt-plan" && tokenExpired;
    return { result: clean, sawUnsafe, stop, ...(expired ? { tokenExpired: true, threadId } : {}) };
  }
}

/** A stop-by-timeout attempt for a budget that expired before any child was spawned. */
function expiredAttempt(): Attempt {
  return {
    result: {
      stdout: "",
      stderr: "",
      exitCode: 1,
      tokensUsed: 0,
      terminalStatus: { subtype: "error", isError: true },
      signal: null,
    },
    sawUnsafe: false,
    stop: "timeout",
  };
}

function spawnFailure(err: unknown, sawUnsafe = false): SpawnFailure {
  const e = err instanceof Error ? err : new Error(String(err));
  return Object.assign(e, { codexSpawnFailure: true as const, sawUnsafe });
}

function isSpawnFailure(err: unknown): err is SpawnFailure {
  return err instanceof Error && (err as { codexSpawnFailure?: unknown }).codexSpawnFailure === true;
}
