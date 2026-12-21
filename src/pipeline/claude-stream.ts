import { redactSecrets, stripRouterMetadata } from "./codex-stream.js";
import type { LLMResult, LLMTerminalStatus, RunTelemetry } from "./types.js";

export interface StreamEvent {
  type?: string;
  subtype?: string;
  [key: string]: unknown;
}

export function parseLine(line: string): StreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as StreamEvent;
  } catch {
    return null;
  }
}

/**
 * Whether a parsed line is retained in a spawn's event list. `--include-partial-messages`
 * emits one `stream_event` per text piece; only `message_start` (opens a request) and
 * `message_delta` (its final output tokens) carry telemetry, so every other
 * `stream_event` is dropped before storage. Non-`stream_event` lines are always retained.
 */
export function isRetainedStreamEvent(event: StreamEvent): boolean {
  if (event.type !== "stream_event") return true;
  const inner = event.event;
  if (inner == null || typeof inner !== "object" || Array.isArray(inner)) return false;
  const kind = (inner as { type?: unknown }).type;
  return kind === "message_start" || kind === "message_delta";
}

function lastResult(events: StreamEvent[]): StreamEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === "result") return events[i];
  }
  return undefined;
}

export function finalText(events: StreamEvent[]): string {
  const result = lastResult(events);
  if (result && typeof result.result === "string") return result.result;
  const texts: string[] = [];
  for (const e of events) {
    if (e.type !== "assistant") continue;
    const msg = e.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
    for (const block of msg?.content ?? []) {
      if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    }
  }
  return texts.join("\n");
}

const ERROR_MESSAGE_MAX = 2000;

/** Only the final result supplies an error; assistant prose is never a fallback. */
export function extractErrorMessage(events: StreamEvent[]): string | undefined {
  const result = lastResult(events);
  if (!result || result.subtype === "error_max_turns") return undefined;
  if (result.is_error !== true && !(typeof result.subtype === "string" && result.subtype.startsWith("error"))) {
    return undefined;
  }
  if (typeof result.result !== "string" || !result.result.trim()) return undefined;
  return truncate(redactSecrets(stripRouterMetadata(result.result.trim())), ERROR_MESSAGE_MAX);
}

/**
 * The provider fault of a failed Claude Code call, read from the final `result` event only
 * (AII-2548). `api_error_status` is the HTTP status of the failed request; `api_error:
 * "usage_limit_reached"` means an account limit was reached (a plan, session or weekly limit).
 * A short server rate limit carries status 429 but no `api_error`, so it never sets
 * `limitReached`. A result that is not an error, or one with neither field, yields undefined.
 */
export function extractProviderError(events: StreamEvent[]): LLMResult["providerError"] | undefined {
  const result = lastResult(events);
  if (!result || result.is_error !== true) return undefined;
  const httpStatus = typeof result.api_error_status === "number" ? result.api_error_status : undefined;
  const limitReached = result.api_error === "usage_limit_reached" ? true : undefined;
  if (httpStatus === undefined && limitReached === undefined) return undefined;
  return { ...(httpStatus !== undefined ? { httpStatus } : {}), ...(limitReached ? { limitReached } : {}) };
}

export function finalStructuredOutput(events: StreamEvent[]): unknown {
  return lastResult(events)?.structured_output;
}

const MAX_TOOL_USE_SCAN_DEPTH = 8;

/** Built-in tools proven read-only; the only tool_use a retry may replay past. */
const PROVEN_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["Read", "Glob", "Grep"]);

/**
 * Visits every `tool_use` block reachable from an `assistant` event's message,
 * at any nesting depth, so malformed or unexpected CLI telemetry cannot hide one
 * behind a non-array `content` or a wrapper object. A structure deeper than the
 * scan limit is reported as an anonymous tool_use rather than trusted.
 */
function someToolUse(events: StreamEvent[], predicate: (block: Record<string, unknown>) => boolean): boolean {
  const visit = (node: unknown, depth: number): boolean => {
    if (node == null || typeof node !== "object") return false;
    if (depth > MAX_TOOL_USE_SCAN_DEPTH) return predicate({ type: "tool_use" });
    if (Array.isArray(node)) return node.some((child) => visit(child, depth + 1));
    const obj = node as Record<string, unknown>;
    if (obj.type === "tool_use" && predicate(obj)) return true;
    return Object.values(obj).some((child) => visit(child, depth + 1));
  };
  return events.some((e) => e.type === "assistant" && visit(e.message, 0));
}

/**
 * Whether any `assistant` event in this attempt carried a `tool_use` block.
 * A re-spawn is a fresh session with no memory of the first attempt, so once
 * a tool has run the agent may have already edited the workspace — retrying
 * from scratch on a dirty tree could duplicate or undo that work. This is the
 * gate that makes a request-level retry safe for implementation sessions.
 */
export function sawToolUse(events: StreamEvent[]): boolean {
  return someToolUse(events, () => true);
}

/**
 * Whether any `assistant` event in this attempt carried a `tool_use` block that
 * is not a proven read-only built-in (Read, Glob, Grep). An allowlist: Edit,
 * Write, Bash, MCP, unknown, nameless or nested tool use all count as unsafe,
 * so a `toolUseIsSafe` (review) session only replays past known read-only use.
 */
export function sawUnsafeToolUse(events: StreamEvent[]): boolean {
  return someToolUse(events, (b) => typeof b.name !== "string" || !PROVEN_READ_ONLY_TOOLS.has(b.name));
}

export interface DerivedToolStart {
  readonly id?: string;
  readonly action: string;
  readonly detail?: unknown;
}

export interface DerivedToolResult {
  readonly toolUseId?: string;
  readonly action: string;
  readonly output: string;
  readonly isError: boolean;
}

/**
 * Observable `tool_use` blocks in one `assistant` event, for runner-activity reporting
 * (AII-798). An event with no `tool_use` block yields an empty array — never derived
 * from a `text` block, which is what keeps absent tool activity absent rather than
 * synthesized from the model's response text.
 */
export function extractToolStarts(event: StreamEvent): DerivedToolStart[] {
  if (event.type !== "assistant") return [];
  const msg = event.message as { content?: Array<Record<string, unknown>> } | undefined;
  const out: DerivedToolStart[] = [];
  for (const block of msg?.content ?? []) {
    if (block.type !== "tool_use") continue;
    out.push({
      id: typeof block.id === "string" ? block.id : undefined,
      action: typeof block.name === "string" ? block.name : "tool",
      detail: block.input,
    });
  }
  return out;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
          ? (block as { text: string }).text
          : "",
      )
      .filter(Boolean)
      .join("\n");
  }
  if (content == null) return "";
  try {
    return JSON.stringify(content);
  } catch {
    return "[unserializable tool_result]";
  }
}

/**
 * Observable `tool_result` blocks in one `user` event, for runner-activity reporting
 * (AII-798). Mirrors `formatEvent`'s own `hasToolResult` check so the initial prompt
 * turn (plain text, no `tool_use_id`) is never misread as a tool result.
 */
export function extractToolResults(event: StreamEvent): DerivedToolResult[] {
  if (event.type !== "user") return [];
  const msg = event.message as { content?: Array<Record<string, unknown>> } | undefined;
  const out: DerivedToolResult[] = [];
  for (const block of msg?.content ?? []) {
    if (block.type !== "tool_result" && typeof block.tool_use_id !== "string") continue;
    out.push({
      toolUseId: typeof block.tool_use_id === "string" ? block.tool_use_id : undefined,
      action: "tool_result",
      output: toolResultText(block.content),
      isError: block.is_error === true,
    });
  }
  return out;
}

function num(v: unknown): number | null {
  return typeof v === "number" ? v : null;
}

function mapOutcome(subtype: unknown): RunTelemetry["outcome"] {
  if (subtype === "success") return "success";
  if (subtype === "error_max_turns") return "max_turns";
  if (typeof subtype === "string" && subtype.startsWith("error")) return "error";
  return "unknown";
}

export function extractTerminalStatus(events: StreamEvent[]): LLMTerminalStatus | undefined {
  const result = lastResult(events);
  if (!result) return undefined;
  return {
    subtype: typeof result.subtype === "string" ? result.subtype : null,
    isError: typeof result.is_error === "boolean" ? result.is_error : null,
  };
}

type RequestUsageRow = [number, number, number, number];

interface OpenRequestUsage {
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  outputTokens?: number;
  sawDelta: boolean;
}

/** Folds one usage object into an open request, keeping only fields that are numbers so a later event overwrites an earlier value. */
function applyUsage(target: OpenRequestUsage, usage: unknown): void {
  if (usage == null || typeof usage !== "object" || Array.isArray(usage)) return;
  const u = usage as Record<string, unknown>;
  const input = num(u.input_tokens);
  const cacheRead = num(u.cache_read_input_tokens);
  const cacheCreation = num(u.cache_creation_input_tokens);
  const output = num(u.output_tokens);
  if (input != null) target.inputTokens = input;
  if (cacheRead != null) target.cacheReadTokens = cacheRead;
  if (cacheCreation != null) target.cacheCreationTokens = cacheCreation;
  if (output != null) target.outputTokens = output;
}

/**
 * One row for each model request in the stream, in order, using the per-request
 * events `--include-partial-messages` adds. A `message_start` opens a request;
 * a later `message_delta` closes the output side. Any request that never saw a
 * `message_delta` means the stream stopped mid-call, and a stream with no
 * retained `stream_event` lines carries no per-request data at all — both give
 * `null` rather than a partial (and therefore wrong) list.
 */
function extractRequestUsage(events: StreamEvent[]): RequestUsageRow[] | null {
  const rows: RequestUsageRow[] = [];
  let open: OpenRequestUsage | null = null;
  let sawStreamEvent = false;
  let incomplete = false;

  const close = (): void => {
    if (!open) return;
    if (!open.sawDelta) incomplete = true;
    else {
      const cacheRead = open.cacheReadTokens ?? 0;
      const cacheCreation = open.cacheCreationTokens ?? 0;
      const input = open.inputTokens ?? 0;
      rows.push([input + cacheRead + cacheCreation, cacheRead, cacheCreation, open.outputTokens ?? 0]);
    }
    open = null;
  };

  for (const event of events) {
    if (event.type !== "stream_event") continue;
    sawStreamEvent = true;
    const inner = event.event;
    if (inner == null || typeof inner !== "object" || Array.isArray(inner)) continue;
    const streamEvent = inner as Record<string, unknown>;
    if (streamEvent.type === "message_start") {
      close();
      open = { sawDelta: false };
      const message = streamEvent.message;
      applyUsage(open, message != null && typeof message === "object" ? (message as Record<string, unknown>).usage : undefined);
    } else if (streamEvent.type === "message_delta") {
      // A delta before any message_start belongs to no request and cannot be attributed.
      if (!open) continue;
      open.sawDelta = true;
      applyUsage(open, streamEvent.usage);
    }
  }
  close();

  if (!sawStreamEvent || incomplete || rows.length === 0) return null;
  return rows;
}

export function extractTelemetry(events: StreamEvent[]): RunTelemetry {
  const result = lastResult(events);
  const executedCommands = extractExecutedCommands(events);
  const requestUsage = extractRequestUsage(events);
  if (!result) {
    return {
      outcome: "unknown",
      numTurns: null,
      durationMs: null,
      costUsd: null,
      tokensIn: null,
      tokensOut: null,
      requestUsage,
      cacheReadTokens: null,
      cacheCreationTokens: null,
      toolTrace: extractToolTrace(events),
      ...(executedCommands.length > 0 ? { executedCommands } : {}),
    };
  }
  const usage = (result.usage ?? {}) as {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    output_tokens?: number;
  };
  // usage.input_tokens counts only the uncached slice; on long agentic runs
  // nearly all input arrives via the cache counters, so report the full sum.
  const uncachedIn = num(usage.input_tokens);
  const cacheCreation = num(usage.cache_creation_input_tokens);
  const cacheRead = num(usage.cache_read_input_tokens);
  const inParts = [uncachedIn, cacheCreation, cacheRead].filter((v): v is number => v != null);
  return {
    outcome: result.subtype === "error_max_turns" ? "max_turns" : result.is_error === true ? "error" : mapOutcome(result.subtype),
    numTurns: num(result.num_turns),
    durationMs: num(result.duration_ms),
    costUsd: num(result.total_cost_usd),
    tokensIn: inParts.length > 0 ? inParts.reduce((a, b) => a + b, 0) : null,
    tokensOut: num(usage.output_tokens),
    requestUsage,
    cacheReadTokens: cacheRead,
    cacheCreationTokens: cacheCreation,
    toolTrace: extractToolTrace(events),
    ...(executedCommands.length > 0 ? { executedCommands } : {}),
  };
}

export function extractExecutedCommands(events: StreamEvent[]): Array<{ command: string; failed: boolean }> {
  const pending = new Map<string, string>();
  const observed: Array<{ command: string; failed: boolean }> = [];
  for (const event of events) {
    for (const start of extractToolStarts(event)) {
      if (!start.id || start.action !== "Bash") continue;
      const input = start.detail;
      if (input && typeof input === "object" && typeof (input as { command?: unknown }).command === "string") {
        pending.set(start.id, (input as { command: string }).command);
      }
    }
    for (const result of extractToolResults(event)) {
      const command = result.toolUseId ? pending.get(result.toolUseId) : undefined;
      if (!command) continue;
      observed.push({ command, failed: result.isError });
      pending.delete(result.toolUseId!);
    }
  }
  return observed;
}

const TOOL_INPUT_MAX = 160;

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function safeStringify(obj: Record<string, unknown>): string {
  try {
    return JSON.stringify(obj);
  } catch {
    return "[unserializable]";
  }
}

function summarizeToolInput(input: unknown): string {
  if (input == null) return "";
  if (typeof input === "object") {
    const obj = input as Record<string, unknown>;
    const candidate =
      (typeof obj.command === "string" && obj.command) ||
      (typeof obj.file_path === "string" && obj.file_path) ||
      (typeof obj.path === "string" && obj.path) ||
      (typeof obj.pattern === "string" && obj.pattern) ||
      safeStringify(obj);
    return truncate(String(candidate), TOOL_INPUT_MAX);
  }
  return truncate(String(input), TOOL_INPUT_MAX);
}

const TOOL_TRACE_MAX = 200;

/**
 * Compact trace of every tool call in the session ("ToolName input-summary").
 * Retained at BOTH log levels so a max_turns post-mortem can see where the
 * turns went even when the run wasn't logged in stream mode. Capped to bound
 * memory; a final marker entry records how many calls were dropped.
 */
export function extractToolTrace(events: StreamEvent[], max = TOOL_TRACE_MAX): string[] {
  const trace: string[] = [];
  let dropped = 0;
  for (const e of events) {
    if (e.type !== "assistant") continue;
    const msg = e.message as { content?: Array<Record<string, unknown>> } | undefined;
    for (const block of msg?.content ?? []) {
      if (block.type !== "tool_use") continue;
      const name = typeof block.name === "string" ? block.name : "tool";
      const entry = `${name} ${summarizeToolInput(block.input)}`.trimEnd();
      if (trace.length < max) trace.push(entry);
      else dropped++;
    }
  }
  if (dropped > 0) trace.push(`… ${dropped} more tool calls truncated`);
  return trace;
}

export function formatEvent(event: StreamEvent): string | null {
  switch (event.type) {
    case "system":
      if (event.subtype === "init") {
        const model = typeof event.model === "string" ? event.model : "?";
        const cwd = typeof event.cwd === "string" ? event.cwd : "?";
        return `[claude] init model=${model} cwd=${cwd}`;
      }
      return null;
    case "assistant": {
      const msg = event.message as { content?: Array<Record<string, unknown>> } | undefined;
      const lines: string[] = [];
      for (const block of msg?.content ?? []) {
        if (block.type === "tool_use") {
          const name = typeof block.name === "string" ? block.name : "tool";
          lines.push(`[claude] tool ${name} ${summarizeToolInput(block.input)}`.trimEnd());
        } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          lines.push(`[claude] assistant: ${truncate(block.text.trim(), TOOL_INPUT_MAX)}`);
        }
      }
      return lines.length ? lines.join("\n") : null;
    }
    case "user": {
      // A `user` event is either a tool_result echo or the initial prompt turn.
      // Only the former should surface as tool_result; the initial prompt (plain
      // text, no tool_use_id) would otherwise print a misleading first line.
      const msg = event.message as { content?: Array<Record<string, unknown>> } | undefined;
      const hasToolResult = (msg?.content ?? []).some(
        (block) => block.type === "tool_result" || typeof block.tool_use_id === "string",
      );
      return hasToolResult ? "[claude] tool_result" : null;
    }
    default:
      return null;
  }
}

function humanizeMs(ms: number): string {
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}m${rem.toString().padStart(2, "0")}s` : `${rem}s`;
}

function kfmt(n: number | null): string {
  if (n == null) return "?";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function summaryLine(t: RunTelemetry): string {
  const parts = [`[claude] result=${t.outcome}`];
  if (t.numTurns != null) parts.push(`turns=${t.numTurns}`);
  if (t.durationMs != null) parts.push(`duration=${humanizeMs(t.durationMs)}`);
  // Omit cost when absent or zero (Bedrock typically reports no cost).
  if (t.costUsd != null && t.costUsd > 0) parts.push(`cost=$${t.costUsd.toFixed(2)}`);
  if (t.tokensIn != null || t.tokensOut != null) {
    const cacheRead = t.cacheReadTokens ?? null;
    const cacheShare = t.tokensIn != null && t.tokensIn > 0 && cacheRead != null && cacheRead > 0
      ? `, ${Math.round((cacheRead / t.tokensIn) * 100)}% cache reads`
      : "";
    parts.push(`tokens=${kfmt(t.tokensIn)}/${kfmt(t.tokensOut)} (in/out${cacheShare})`);
  }
  return parts.join(" ");
}

/** Prefer the initial session identity; terminal-only streams can still be resumed. */
export function extractSessionId(events: StreamEvent[]): string | undefined {
  const init = events.find(e => e.type === "system" && e.subtype === "init");
  const id = (init ?? lastResult(events))?.session_id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}
