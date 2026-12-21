import type { CodexConfig } from "../model-settings.js";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, writeSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { LLMResult, RunTelemetry } from "./types.js";
import { redactSecrets, stripRouterMetadata } from "./codex-stream.js";

/**
 * Restricted native Codex planning transport (AII-1001).
 *
 * A pure JSON-RPC driver over child stdio that the executor owns. It negotiates `initialize`, one
 * ephemeral Default-mode thread and one turn, serves exactly three host tools (`repo_read`,
 * `repo_search`, `comments_write`) through trusted handlers, and mechanically rejects every other
 * server-originated request. It never spawns, signals, authenticates, checkpoints or disposes:
 * `CodexExecutor` keeps all of that, and a completed turn is not evidence the child group stopped.
 */

export const PLANNING_TOOL_NAMES = ["repo_read", "repo_search", "comments_write"] as const;
/** Review is read-only: no comments_write and no other write, command, delegate, MCP or network tool. */
export const REVIEW_TOOL_NAMES = ["repo_read", "repo_search"] as const;
export type CodexProtocolPolicy = "planning" | "review";
const POLICY_TOOLS: Record<CodexProtocolPolicy, readonly string[]> = {
  planning: PLANNING_TOOL_NAMES,
  review: REVIEW_TOOL_NAMES,
};
type PlanningToolName = (typeof PLANNING_TOOL_NAMES)[number];

export const PLANNING_LIMITS = {
  lineBytes: 1_000_000,
  messageChars: 256_000,
  readBytes: 64_000,
  searchResults: 50,
  searchFiles: 2_000,
  searchFileBytes: 256_000,
  searchDepth: 12,
  snippetChars: 200,
  patternChars: 200,
  pathChars: 512,
  writeBytes: 64_000,
  writeTotalBytes: 256_000,
  toolCalls: 200,
  errorChars: 300,
} as const;

/** Thread-start tool inventory. Sent as top-level `dynamicTools` (the pinned CLI rejects `config.dynamicTools`). */
export const PLANNING_DYNAMIC_TOOLS = [
  {
    name: "repo_read",
    description: "Read a text file in the repository, by path relative to the repository root.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "repo_search",
    description: "Search repository text files for a literal string. Optional directory path relative to the repository root.",
    inputSchema: {
      type: "object",
      properties: { pattern: { type: "string" }, path: { type: "string" } },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "comments_write",
    description: "Write a Markdown planning comment. name is a file name such as plan.md; it is created under ai-output/comments.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, content: { type: "string" } },
      required: ["name", "content"],
      additionalProperties: false,
    },
  },
] as const;

/** Bounded outcome handed back to the executor owner. */
export interface CodexTransportResult {
  result: LLMResult;
  /** True when a denied/unexpected request or item may have had (or attempted) an effect: never retried. */
  sawUnsafe: boolean;
  /** `stdin` when a write to the child failed; timeout and cancel are decided by the executor alone. */
  stopReason: "stdin" | null;
  /** Thread id acknowledged by `thread/start` or `thread/resume`; lets the executor resume after a token expiry. */
  threadId?: string | null;
  /** The turn failed with an HTTP 401 from the provider. */
  tokenExpired?: boolean;
}

export interface CodexTransportIo {
  stdin: Writable;
  stdout: Readable;
  /** Aborted by the executor when it stops the child; the driver must settle promptly. */
  halt: AbortSignal;
}

export interface CodexTransportRunInput {
  io: CodexTransportIo;
  prompt: string;
  model: string;
  /** Provider id for `thread/start`; "openai" when absent. */
  modelProvider?: string;
  codexConfig?: CodexConfig;
  /** When set, the session sends `thread/resume` for this thread instead of `thread/start`. */
  resumeThreadId?: string;
  workspaceDir: string;
  /** Executor-generated trusted empty cwd for the protocol thread; host tools still root at `workspaceDir`. */
  protocolCwd?: string;
  jsonSchema?: Record<string, unknown>;
  /** Absolute directories (selected auth/session paths) the host tools must never touch. */
  forbiddenRoots: readonly string[];
  /** Executor-supplied redaction of selected-credential values from tool output and diagnostics. */
  redact: (text: string) => string;
}

/** Typed seam consumed only inside `CodexExecutor.runChild`. */
export interface CodexProtocolDriver {
  /** Which restricted tool policy this driver enforces; the executor refuses a driver whose policy does not match the stage. */
  readonly policy?: CodexProtocolPolicy;
  run(input: CodexTransportRunInput): Promise<CodexTransportResult>;
}

// ---------------------------------------------------------------------------
// Host tool handlers
// ---------------------------------------------------------------------------

const FORBIDDEN_SEGMENTS = new Set([".git", ".codex", ".aws", ".ssh", ".gnupg", ".docker", ".kube", ".netrc", ".npmrc", ".pypirc", "auth.json", "credentials.json"]);

function forbiddenName(seg: string): boolean {
  return FORBIDDEN_SEGMENTS.has(seg) || /^\.env$/.test(seg) || /^\.env\.(?!example$|sample$|template$)/.test(seg);
}

function within(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function hasForbiddenSegment(rel: string): boolean {
  return rel.split(sep).some((s) => s !== "" && forbiddenName(s));
}

export interface HostContext {
  root: string;
  forbiddenRoots: string[];
  written: number;
}

class Denied extends Error {}

function canonical(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function makeContext(workspaceDir: string, forbiddenRoots: readonly string[]): HostContext {
  return { root: realpathSync(workspaceDir), forbiddenRoots: forbiddenRoots.filter(Boolean).map(canonical), written: 0 };
}

/** Canonical, contained, non-forbidden path for an existing target; null on any violation. */
function resolveExisting(ctx: HostContext, input: unknown): string | null {
  if (typeof input !== "string" || input.length > PLANNING_LIMITS.pathChars || input.includes("\0") || isAbsolute(input)) return null;
  const lexical = resolve(ctx.root, input === "" ? "." : input);
  if (!within(ctx.root, lexical) || hasForbiddenSegment(relative(ctx.root, lexical))) return null;
  let real: string;
  try {
    real = realpathSync(lexical);
  } catch {
    return null;
  }
  if (!within(ctx.root, real) || hasForbiddenSegment(relative(ctx.root, real))) return null;
  if (ctx.forbiddenRoots.some((f) => within(f, real))) return null;
  return real;
}

function isBinary(buf: Buffer): boolean {
  return buf.includes(0);
}

/** Reads at most `max` bytes through a no-follow descriptor; null for non-regular files. */
function readBounded(real: string, max: number): { buf: Buffer; truncated: boolean } | null {
  let fd: number;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(max + 1);
    const n = readSync(fd, buf, 0, max + 1, 0);
    return n > max ? { buf: buf.subarray(0, max), truncated: true } : { buf: buf.subarray(0, n), truncated: false };
  } finally {
    closeSync(fd);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function onlyKeys(args: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(args).every((k) => allowed.includes(k));
}

function repoRead(ctx: HostContext, args: Record<string, unknown>): string {
  if (!onlyKeys(args, ["path"])) throw new Denied();
  const real = resolveExisting(ctx, args.path);
  if (!real) throw new Denied();
  const read = readBounded(real, PLANNING_LIMITS.readBytes);
  if (!read || isBinary(read.buf)) throw new Denied();
  return read.buf.toString("utf8") + (read.truncated ? "\n[truncated]" : "");
}

function repoSearch(ctx: HostContext, args: Record<string, unknown>): string {
  if (!onlyKeys(args, ["pattern", "path"])) throw new Denied();
  const pattern = args.pattern;
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > PLANNING_LIMITS.patternChars) throw new Denied();
  const start = resolveExisting(ctx, args.path === undefined ? "." : args.path);
  if (!start) throw new Denied();

  const hits: string[] = [];
  let files = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > PLANNING_LIMITS.searchDepth || hits.length >= PLANNING_LIMITS.searchResults) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of entries) {
      if (hits.length >= PLANNING_LIMITS.searchResults || files >= PLANNING_LIMITS.searchFiles) return;
      if (forbiddenName(e.name) || e.name === "node_modules" || e.isSymbolicLink()) continue;
      const full = join(dir, e.name);
      if (ctx.forbiddenRoots.some((f) => within(f, full))) continue;
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.isFile()) {
        files++;
        const read = readBounded(full, PLANNING_LIMITS.searchFileBytes);
        if (!read || read.truncated || isBinary(read.buf)) continue;
        const lines = read.buf.toString("utf8").split("\n");
        for (let i = 0; i < lines.length && hits.length < PLANNING_LIMITS.searchResults; i++) {
          if (lines[i].includes(pattern)) {
            hits.push(`${relative(ctx.root, full)}:${i + 1}: ${lines[i].slice(0, PLANNING_LIMITS.snippetChars)}`);
          }
        }
      }
    }
  };
  let startStat;
  try {
    startStat = lstatSync(start);
  } catch {
    throw new Denied();
  }
  if (startStat.isDirectory()) walk(start, 0);
  else if (startStat.isFile()) {
    const read = readBounded(start, PLANNING_LIMITS.searchFileBytes);
    if (read && !read.truncated && !isBinary(read.buf)) {
      read.buf
        .toString("utf8")
        .split("\n")
        .forEach((l, i) => {
          if (hits.length < PLANNING_LIMITS.searchResults && l.includes(pattern)) {
            hits.push(`${relative(ctx.root, start)}:${i + 1}: ${l.slice(0, PLANNING_LIMITS.snippetChars)}`);
          }
        });
    }
  }
  return hits.length ? hits.join("\n") : "no matches";
}

const COMMENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.md$/;

/** Creates ai-output/comments one component at a time, refusing any symlink or non-directory. */
function ensureCommentsDir(ctx: HostContext): string {
  let cur = ctx.root;
  for (const part of ["ai-output", "comments"]) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      mkdirSync(cur);
      st = lstatSync(cur);
    }
    if (!st.isDirectory()) throw new Denied();
  }
  const real = realpathSync(cur);
  if (real !== join(ctx.root, "ai-output", "comments")) throw new Denied();
  return real;
}

function commentsWrite(ctx: HostContext, args: Record<string, unknown>): string {
  if (!onlyKeys(args, ["name", "content"])) throw new Denied();
  const { name, content } = args;
  if (typeof name !== "string" || !COMMENT_NAME_RE.test(name) || name.startsWith("90-")) throw new Denied();
  if (typeof content !== "string") throw new Denied();
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > PLANNING_LIMITS.writeBytes || ctx.written + bytes > PLANNING_LIMITS.writeTotalBytes) throw new Denied();
  const dir = ensureCommentsDir(ctx);
  const target = join(dir, name);
  try {
    if (!lstatSync(target).isFile()) throw new Denied();
  } catch (err) {
    if (err instanceof Denied) throw err;
    // absent: will be created
  }
  let fd: number;
  try {
    // O_NOFOLLOW makes an existing-file symlink fail before anything is truncated or written.
    fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
  } catch {
    throw new Denied();
  }
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  ctx.written += bytes;
  return `wrote ${bytes} bytes to ai-output/comments/${name}`;
}

const HANDLERS: Record<PlanningToolName, (ctx: HostContext, args: Record<string, unknown>) => string> = {
  repo_read: repoRead,
  repo_search: repoSearch,
  comments_write: commentsWrite,
};

/** Exported for direct handler tests; the driver is the only production caller. */
export function runPlanningTool(
  ctx: HostContext,
  tool: string,
  args: unknown,
  policy: CodexProtocolPolicy = "planning",
): { ok: boolean; text: string } {
  if (!POLICY_TOOLS[policy].includes(tool) || !Object.prototype.hasOwnProperty.call(HANDLERS, tool) || !isRecord(args)) return { ok: false, text: "tool call rejected" };
  try {
    return { ok: true, text: HANDLERS[tool as PlanningToolName](ctx, args) };
  } catch (err) {
    // Fixed text only: rejected arguments and filesystem errors are never echoed.
    return { ok: false, text: err instanceof Denied ? "request denied by policy" : "tool failed" };
  }
}

export function createHostContext(workspaceDir: string, forbiddenRoots: readonly string[] = []): HostContext {
  return makeContext(workspaceDir, forbiddenRoots);
}

// ---------------------------------------------------------------------------
// Protocol driver
// ---------------------------------------------------------------------------

/** Item types that cannot touch the workspace or network; anything else means a non-allowlisted effect. */
const SAFE_ITEM_TYPES = new Set(["agentMessage", "userMessage", "reasoning", "plan", "dynamicToolCall", "contextCompaction"]);

/** Only item types matching this pattern are echoed in the `unexpected_item` diagnostic; anything else renders as `?`. */
const ITEM_TYPE_LABEL = /^[A-Za-z][A-Za-z0-9_./-]{0,63}$/;

/** Notifications that can carry output, usage or completion; each must bind to the acknowledged thread and turn. */
const BOUND_NOTIFICATIONS = new Set(["item/started", "item/completed", "thread/tokenUsage/updated", "turn/completed"]);
const MAX_DEFERRED = 256;

/** True when an app-server error object carries `httpStatusCode: 401`, at the top or inside `codexErrorInfo`. */
function hasHttp401(err: unknown, depth = 0): boolean {
  if (!isRecord(err) || depth > 3) return false;
  if (err.httpStatusCode === 401) return true;
  return Object.values(err).some((v) => hasHttp401(v, depth + 1));
}

/**
 * The first numeric `httpStatusCode` at depths 0 to 3, mirroring `hasHttp401`'s traversal.
 * A sibling of it rather than a replacement: `hasHttp401` must keep finding a later 401
 * even when an earlier field carries another status, and this record comes from
 * `codexErrorInfo`, not from unrelated fields of the turn error.
 */
function findHttpStatus(info: unknown, depth = 0): number | undefined {
  if (!isRecord(info) || depth > 3) return undefined;
  if (typeof info.httpStatusCode === "number") return info.httpStatusCode;
  for (const v of Object.values(info)) {
    const found = findHttpStatus(v, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * The provider fault of a failed app-server turn (AII-2548), read only from `codexErrorInfo`.
 * The string `"usageLimitExceeded"` means an account limit; otherwise a numeric
 * `httpStatusCode` nested in the object is the HTTP status of the failed request.
 */
function providerErrorOf(err: unknown): LLMResult["providerError"] | undefined {
  if (!isRecord(err)) return undefined;
  const info = err.codexErrorInfo;
  if (info === "usageLimitExceeded") return { limitReached: true };
  const httpStatus = findHttpStatus(info);
  return httpStatus !== undefined ? { httpStatus } : undefined;
}

type FailCode =
  | "protocol_error"
  | "malformed_message"
  | "oversized_message"
  | "missing_completion"
  | "denied_request"
  | "unexpected_item"
  | "turn_failed"
  | "turn_interrupted"
  | "halted"
  | "output_too_large"
  | "tool_limit"
  | "stdin_failed";

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/** Creates the planning driver. Stateless: each `run` owns its own session. */
export function createCodexPlanningDriver(): CodexProtocolDriver {
  return { policy: "planning", run: (input) => runSession(input, "planning") };
}

/** Creates the restricted review driver: same lifecycle and handlers, but only repo_read and repo_search. */
export function createCodexReviewDriver(): CodexProtocolDriver {
  return { policy: "review", run: (input) => runSession(input, "review") };
}

function runSession(input: CodexTransportRunInput, policy: CodexProtocolPolicy): Promise<CodexTransportResult> {
  return new Promise<CodexTransportResult>((resolveRun) => {
    const { io } = input;
    let ctx: HostContext;
    try {
      ctx = makeContext(input.workspaceDir, input.forbiddenRoots);
    } catch {
      resolveRun(failure("protocol_error", false, null, input, "workspace path not readable"));
      return;
    }

    let done = false;
    let buffered: Buffer = Buffer.alloc(0);
    let initialized = false;
    let threadId: string | null = null;
    let turnId: string | null = null;
    let sawHttp401 = false;
    let tokenExpired = false;
    // An `error` notification with `willRetry: false` is not a bound notification, so it can
    // arrive before the turn acknowledgement. Its turn id is retained and checked against the
    // acknowledged turn before the record is used (AII-2548).
    let pendingProviderError: { turnId: string | null; error: NonNullable<LLMResult["providerError"]> } | null = null;
    // Events for the right thread that outrun the turn/start acknowledgement; replayed once the turn id is known.
    const deferred: Array<() => void> = [];
    let nextId = 1;
    const pending = new Map<number, "initialize" | "thread" | "turn">();
    let lastMessage: string | null = null;
    let tokensIn: number | null = null;
    let tokensOut: number | null = null;
    let cacheReadTokens: number | null = null;
    // A resumed thread replays the previous turn's last usage before the new turn starts. That copy is
    // the thread's base value: session sums are the latest total minus it, and it adds no request row.
    let usageBase: { input: number; cached: number | null; output: number } | null = null;
    let requestUsage: RunTelemetry["requestUsage"] = [];
    let unsafe = false;
    let calls = 0;
    const trace: string[] = [];

    const settle = (outcome: CodexTransportResult): void => {
      if (done) return;
      done = true;
      if (threadId !== null) outcome = { ...outcome, threadId };
      if (tokenExpired) {
        outcome = { ...outcome, tokenExpired: true };
      }
      // Usage remains billable even when the session fails or is halted.
      const t = outcome.result.telemetry;
      if (t && (tokensIn !== null || tokensOut !== null || cacheReadTokens !== null)) {
        outcome.result = { ...outcome.result, tokensUsed: (tokensIn ?? 0) + (tokensOut ?? 0), telemetry: { ...t, tokensIn, tokensOut, cacheReadTokens, cacheCreationTokens: null, requestUsage } };
      }
      io.stdout.off("data", onData);
      io.stdout.off("end", onEnd);
      io.stdout.off("close", onEnd);
      io.stdout.off("error", onEnd);
      io.halt.removeEventListener("abort", onHalt);
      resolveRun(outcome);
    };
    const fail = (
      code: FailCode,
      markUnsafe = false,
      detail?: string,
      providerError?: LLMResult["providerError"],
    ): void => {
      if (markUnsafe) unsafe = true;
      settle(failure(code, unsafe, code === "stdin_failed" ? "stdin" : null, input, detail, providerError));
    };

    const send = (msg: Record<string, unknown>): void => {
      if (done) return;
      try {
        io.stdin.write(`${JSON.stringify(msg)}\n`, (err) => {
          if (err) fail("stdin_failed");
        });
      } catch {
        fail("stdin_failed");
      }
    };
    const request = (kind: "initialize" | "thread" | "turn", method: string, params: unknown): void => {
      const id = nextId++;
      pending.set(id, kind);
      send({ method, id, params });
    };

    const startTurn = (): void => {
      request("turn", "turn/start", {
        threadId,
        input: [{ type: "text", text: input.prompt }],
        model: input.model,
        approvalPolicy: "never",
        collaborationMode: { mode: "default", settings: { model: input.model, reasoning_effort: input.codexConfig?.model_reasoning_effort ?? null, developer_instructions: null } },
        ...(input.jsonSchema ? { outputSchema: input.jsonSchema } : {}),
      });
    };

    const onResponse = (id: unknown, msg: Record<string, unknown>): void => {
      const kind = typeof id === "number" ? pending.get(id) : undefined;
      if (!kind) return fail("protocol_error", false, "response with an unknown id");
      pending.delete(id as number);
      if (msg.error !== undefined) {
        const err = msg.error;
        const detail = isRecord(err) && typeof err.code === "number" && typeof err.message === "string"
          ? `${err.code}: ${err.message}`
          : "error has no readable message";
        return fail("protocol_error", false, detail);
      }
      if (!isRecord(msg.result)) return fail("protocol_error", false, "response result is not an object");
      if (kind === "initialize") {
        initialized = true;
        send({ method: "initialized" });
        const plan = input.modelProvider === "chatgpt_plan";
        if (input.resumeThreadId) {
          // Resume the saved thread under the same pinned settings; the prompt goes out as `turn/start` afterwards.
          request("thread", "thread/resume", {
            threadId: input.resumeThreadId,
            model: input.model,
            modelProvider: input.modelProvider ?? "openai",
            cwd: input.protocolCwd ?? ctx.root,
            approvalPolicy: "never",
            sandbox: "read-only",
          });
          return;
        }
        request("thread", "thread/start", {
          model: input.model,
          modelProvider: input.modelProvider ?? "openai",
          cwd: input.protocolCwd ?? ctx.root,
          approvalPolicy: "never",
          sandbox: "read-only",
          // A ChatGPT plan thread must persist so it can resume after its access token expires.
          ...(plan ? {} : { ephemeral: true }),
          // Top-level and experimental: the pinned CLI accepts it here and rejects `config.dynamicTools`.
          dynamicTools: PLANNING_DYNAMIC_TOOLS.filter((t) => POLICY_TOOLS[policy].includes(t.name)),
        });
      } else if (kind === "thread") {
        const thread = msg.result.thread;
        if (!isRecord(thread) || typeof thread.id !== "string" || thread.id.length > 200) return fail("protocol_error", false, "thread response has an invalid id");
        if (input.resumeThreadId && thread.id !== input.resumeThreadId) return fail("protocol_error", false, "resumed thread id differs");
        threadId = thread.id;
        startTurn();
      } else {
        const turn = msg.result.turn;
        if (!isRecord(turn) || typeof turn.id !== "string" || turn.id.length === 0 || turn.id.length > 200) return fail("protocol_error", false, "turn response has an invalid id");
        turnId = turn.id;
        for (const replay of deferred.splice(0)) {
          if (done) return;
          replay();
        }
      }
    };

    /**
     * Binds an inbound message to the acknowledged thread and turn. Returns true only when the message
     * belongs to the active exchange; otherwise it has already failed the session (premature, foreign or
     * malformed) or been deferred until the turn acknowledgement supplies the expected turn id.
     */
    const bindActive = (turnIdOf: unknown, params: Record<string, unknown>, again: () => void): boolean => {
      if (!initialized || threadId === null || params.threadId !== threadId) {
        fail("protocol_error", true, "event before thread acknowledgement or for a different thread");
        return false;
      }
      if (turnId === null) {
        if (deferred.length >= MAX_DEFERRED) fail("protocol_error", true, "too many deferred events");
        else deferred.push(again);
        return false;
      }
      if (typeof turnIdOf !== "string" || turnIdOf !== turnId) {
        fail("protocol_error", true, "event for a different turn");
        return false;
      }
      return true;
    };

    const deny = (id: unknown): void => {
      send({ id, error: { code: -32601, message: "request denied" } });
    };

    const onServerRequest = (id: unknown, method: string, params: unknown): void => {
      if (method === "item/tool/call" && isRecord(params) && typeof params.tool === "string" && POLICY_TOOLS[policy].includes(params.tool)) {
        if (!initialized || threadId === null || params.threadId !== threadId || typeof params.callId !== "string") {
          deny(id);
          return fail("denied_request", true);
        }
        if (turnId === null) {
          if (deferred.length >= MAX_DEFERRED) {
            deny(id);
            return fail("protocol_error", true, "too many deferred tool requests");
          }
          deferred.push(() => onServerRequest(id, method, params));
          return;
        }
        if (params.turnId !== turnId) {
          deny(id);
          return fail("denied_request", true);
        }
        if (++calls > PLANNING_LIMITS.toolCalls) {
          deny(id);
          return fail("tool_limit", true);
        }
        const out = runPlanningTool(ctx, params.tool, params.arguments, policy);
        if (trace.length < 200) trace.push(`${params.tool}${out.ok ? "" : " (denied)"}`);
        send({ id, result: { success: out.ok, contentItems: [{ type: "inputText", text: input.redact(out.text) }] } });
        return;
      }
      // Command/file approval, requestUserInput, MCP elicitation, permissions, unknown tools and any
      // future request family: answered with an error before any effect, and fatal for the session.
      deny(id);
      fail("denied_request", true);
    };

    /**
     * Applies one `thread/tokenUsage/updated`. In a resumed session, a deferred message for another
     * turn is the replayed base value: it sets no sums and adds no request row. Every other message
     * reports the latest total minus the base, so the session reports only its own tokens.
     */
    const applyUsage = (params: Record<string, unknown>, fromDeferred: boolean): void => {
      const total = isRecord(params.tokenUsage) && isRecord(params.tokenUsage.total) ? params.tokenUsage.total : null;
      const used = total ? count(total.inputTokens) : null;
      const generated = total ? count(total.outputTokens) : null;
      if (!total || used === null || generated === null) return fail("malformed_message", true);
      const cached = count(total.cachedInputTokens);
      if (fromDeferred && input.resumeThreadId !== undefined && params.turnId !== turnId) {
        usageBase = { input: used, cached, output: generated };
        return;
      }
      // Validate every delta before assigning, so a bad event keeps the last valid sums and rows.
      if (
        usageBase !== null &&
        (used < usageBase.input ||
          generated < usageBase.output ||
          (cached !== null && usageBase.cached !== null && cached < usageBase.cached))
      ) {
        return fail("malformed_message", true);
      }
      tokensIn = used - (usageBase?.input ?? 0);
      tokensOut = generated - (usageBase?.output ?? 0);
      cacheReadTokens = cached === null || (usageBase !== null && usageBase.cached === null) ? null : cached - (usageBase?.cached ?? 0);
      const last = isRecord(params.tokenUsage) && isRecord(params.tokenUsage.last) ? params.tokenUsage.last : null;
      const lastInput = last ? count(last.inputTokens) : null;
      const lastOutput = last ? count(last.outputTokens) : null;
      // One unknown request makes the session list incomplete, even if later events are valid.
      if (lastInput === null || lastOutput === null) requestUsage = null;
      else requestUsage?.push([lastInput, count(last?.cachedInputTokens) ?? 0, count(last?.cacheWriteInputTokens) ?? 0, lastOutput]);
    };

    const onNotification = (method: string, params: unknown): void => {
      if (method === "error" && isRecord(params)) {
        if (hasHttp401(params.error)) sawHttp401 = true;
        // Only a non-retried error decides; a `willRetry: true` error is about to be tried again.
        if (params.willRetry === false && params.threadId === threadId) {
          const error = providerErrorOf(params.error);
          if (error) {
            const notificationTurnId = typeof params.turnId === "string" ? params.turnId : null;
            // Before the turn acknowledgement the active turn id is unknown; retain the
            // notification's own id and validate it when the failed turn arrives. Once known,
            // a candidate for any other turn is ignored outright.
            if (turnId === null) {
              pendingProviderError = { turnId: notificationTurnId, error };
            } else if (notificationTurnId === turnId) {
              pendingProviderError = { turnId, error };
            }
          }
        }
      }
      if (!BOUND_NOTIFICATIONS.has(method)) return;
      if (!isRecord(params)) return fail("malformed_message", true);
      if (method === "thread/tokenUsage/updated") {
        // A resumed session's replayed old-turn usage outruns the turn acknowledgement. Classify it on
        // replay, when the acknowledged turn id is known, instead of failing it as a foreign turn.
        if (input.resumeThreadId !== undefined && initialized && threadId !== null && params.threadId === threadId && turnId === null) {
          if (deferred.length >= MAX_DEFERRED) return fail("protocol_error", true, "too many deferred events");
          deferred.push(() => applyUsage(params, true));
          return;
        }
        if (!bindActive(params.turnId, params, () => onNotification(method, params))) return;
        applyUsage(params, false);
        return;
      }
      const turnIdOf = method === "turn/completed" ? (isRecord(params.turn) ? params.turn.id : undefined) : params.turnId;
      if (!bindActive(turnIdOf, params, () => onNotification(method, params))) return;
      if (method === "item/started" || method === "item/completed") {
        const item = params.item;
        if (!isRecord(item) || typeof item.type !== "string") return fail("malformed_message", true);
        if (!SAFE_ITEM_TYPES.has(item.type)) return fail("unexpected_item", true, ITEM_TYPE_LABEL.test(item.type) ? item.type : "?");
        // Structured question metadata (the async request_user_input path) is a user-input channel, not a message.
        if (item.type === "agentMessage" && item.questions !== undefined && item.questions !== null && !(Array.isArray(item.questions) && item.questions.length === 0)) {
          return fail("denied_request", true);
        }
        if (method === "item/completed" && item.type === "agentMessage") {
          if (typeof item.text !== "string") return fail("malformed_message", true);
          if (item.text.length > PLANNING_LIMITS.messageChars) return fail("output_too_large");
          if (item.phase === undefined || item.phase === null || item.phase === "final_answer") lastMessage = item.text;
        }
        return;
      }
      const turn = params.turn as Record<string, unknown>;
      const status = turn.status;
      if (status === "completed") return settle(success());
      if (status === "failed") {
        const err = isRecord(turn.error) && typeof turn.error.message === "string" ? turn.error.message : undefined;
        if (sawHttp401 || hasHttp401(turn.error)) tokenExpired = true;
        // The failed turn's own error wins; a pending notification is used only when it names
        // this turn, which also rejects one that arrived before the acknowledgement.
        const fromTurn = providerErrorOf(turn.error);
        const fromPending = pendingProviderError && pendingProviderError.turnId === turnId
          ? pendingProviderError.error
          : undefined;
        return fail("turn_failed", false, err, fromTurn ?? fromPending);
      }
      if (status === "interrupted") return fail("turn_interrupted");
      return fail("protocol_error", false, "turn status not known");
    };

    const success = (): CodexTransportResult => {
      const telemetry: RunTelemetry = {
        outcome: "success",
        numTurns: null,
        durationMs: null,
        costUsd: null,
        tokensIn,
        tokensOut,
        cacheReadTokens,
        cacheCreationTokens: null,
        requestUsage,
        toolTrace: [...trace],
      };
      let structured: Record<string, unknown> | undefined;
      if (lastMessage !== null) {
        try {
          const parsed = JSON.parse(lastMessage.trim()) as unknown;
          if (isRecord(parsed)) structured = parsed;
        } catch {
          // prose: no structured output
        }
      }
      const result: LLMResult = {
        stdout: lastMessage ?? "",
        stderr: "",
        exitCode: 0,
        tokensUsed: (tokensIn ?? 0) + (tokensOut ?? 0),
        telemetry,
        ...(structured ? { structuredOutput: structured } : {}),
        terminalStatus: { subtype: "success", isError: false },
        signal: null,
      };
      return { result, sawUnsafe: unsafe, stopReason: null };
    };

    const handleLine = (line: Buffer): void => {
      if (line.length === 0) return;
      let msg: unknown;
      try {
        msg = JSON.parse(line.toString("utf8"));
      } catch {
        // An unreadable line may have hidden a request or item; stay conservative.
        return fail("malformed_message", true);
      }
      if (!isRecord(msg)) return fail("malformed_message", true);
      const hasId = msg.id !== undefined && msg.id !== null;
      if (typeof msg.method === "string") {
        if (hasId) onServerRequest(msg.id, msg.method, msg.params);
        else onNotification(msg.method, msg.params);
      } else if (hasId && ("result" in msg || "error" in msg)) {
        onResponse(msg.id, msg);
      } else {
        fail("malformed_message", true);
      }
    };

    function onData(chunk: Buffer | string): void {
      if (done) return;
      let data: Buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      for (;;) {
        const nl = data.indexOf(0x0a);
        if (nl === -1) {
          buffered = Buffer.concat([buffered, data]);
          if (buffered.length > PLANNING_LIMITS.lineBytes) return fail("oversized_message", true);
          return;
        }
        const head = data.subarray(0, nl);
        data = data.subarray(nl + 1);
        const line = buffered.length ? Buffer.concat([buffered, head]) : head;
        buffered = Buffer.alloc(0);
        if (line.length > PLANNING_LIMITS.lineBytes) return fail("oversized_message", true);
        handleLine(line);
        if (done) return;
      }
    }
    function onEnd(): void {
      fail("missing_completion");
    }
    function onHalt(): void {
      fail("halted");
    }

    io.stdout.on("data", onData);
    io.stdout.on("end", onEnd);
    io.stdout.on("close", onEnd);
    io.stdout.on("error", onEnd);
    if (io.halt.aborted) return onHalt();
    io.halt.addEventListener("abort", onHalt, { once: true });

    request("initialize", "initialize", {
      clientInfo: { name: "ai-implement", title: "AI-Implement", version: "1" },
      capabilities: { experimentalApi: true },
    });
  });
}

function failure(
  code: FailCode,
  sawUnsafe: boolean,
  stopReason: "stdin" | null,
  input: CodexTransportRunInput,
  detail?: string,
  providerError?: LLMResult["providerError"],
): CodexTransportResult {
  const safeDetail = detail
    ? `: ${redactSecrets(input.redact(stripRouterMetadata(detail))).replace(/\s+/g, " ").slice(0, PLANNING_LIMITS.errorChars)}`
    : "";
  const result: LLMResult = {
    stdout: "",
    stderr: `codex app-server transport: ${code}${safeDetail}`,
    exitCode: 1,
    tokensUsed: 0,
    telemetry: {
      outcome: "error",
      numTurns: null,
      durationMs: null,
      costUsd: null,
      tokensIn: null,
      tokensOut: null,
      toolTrace: [],
    },
    terminalStatus: { subtype: "error", isError: true },
    signal: null,
    ...(providerError ? { providerError } : {}),
  };
  return { result, sawUnsafe, stopReason };
}
