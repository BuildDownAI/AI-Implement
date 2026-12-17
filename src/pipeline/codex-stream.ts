import type { AttributionUsage, LLMResult, LLMTerminalStatus, RunTelemetry } from "./types.js";

/**
 * Pure parser for `codex exec --json` JSONL (pinned CLI: `CODEX_CLI_VERSION` in Dockerfile.session).
 * No I/O and no process spawning; the executor feeds stdout chunks in and reads a result out.
 *
 * Event shapes treated as confirmed: `thread.started`, `turn.started`, `turn.completed` (with
 * `usage.{input_tokens,cached_input_tokens,output_tokens}`), `turn.failed`, `error`, and
 * `item.started|updated|completed` carrying `agent_message`, `reasoning`, `command_execution`,
 * `file_change`, `mcp_tool_call`, `web_search`, `todo_list` or `error` items. Anything else is an
 * unknown future shape: counted, invalidates stream integrity (no success or verdict), and is treated as possibly
 * mutating so it can never authorize an automatic retry. Fatal signals are sticky.
 */

const LINE_MAX_CHARS = 1_000_000;
const TOOL_TRACE_MAX = 200;
const EXECUTED_COMMANDS_MAX = 200;
const STDERR_MAX = 64_000;
const SEEN_ITEMS_MAX = 5000;
const ERROR_MESSAGE_MAX = 2000;

// Item types that cannot touch the workspace. Everything else is unsafe or uncertain.
const SAFE_ITEM_TYPES = new Set(["agent_message", "reasoning", "todo_list", "web_search", "error"]);

const SECRET_RE = /(sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{3,}|github_pat_\w+|xox[bp]-[\w-]+|AKIA[0-9A-Z]{8,}|Bearer\s+\S+)/gi;

export interface CodexEvent {
  type?: string;
  [key: string]: unknown;
}

function record(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

export function redactSecrets(text: string): string {
  return text.replace(SECRET_RE, "[redacted]");
}

const ROUTER_METADATA_KEY = "openrouter_metadata";
/**
 * Failed parse attempts rescan nested spans; cap their total size so a malformed text with many
 * balanced but invalid wrappers cannot make the scan quadratic. Successful parses are disjoint and
 * are not charged.
 */
const FAILED_PARSE_BUDGET_FACTOR = 2;
const FAILED_PARSE_BUDGET_BASE = 100_000;

function isJsonWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

/**
 * Whether the JSON string token spanning `[start, end)` spells the key, including escaped spellings
 * such as `openrouter_metadata`. Decoding runs only for a short token that carries a `\u`
 * escape, so a text full of string tokens costs a bounded amount per token.
 */
function isRouterMetadataKeyToken(text: string, start: number, end: number): boolean {
  const rawLength = end - start;
  if (rawLength === ROUTER_METADATA_KEY.length && text.startsWith(ROUTER_METADATA_KEY, start)) {
    return true;
  }
  if (rawLength <= ROUTER_METADATA_KEY.length || rawLength > ROUTER_METADATA_KEY.length * 6) {
    return false;
  }
  const raw = text.slice(start, end);
  if (!raw.includes("\\u")) return false;
  try {
    return JSON.parse(`"${raw}"`) === ROUTER_METADATA_KEY;
  } catch {
    return false;
  }
}

/**
 * Removes the meter's `openrouter_metadata` field from every JSON object inside an error text, so a
 * provider status recorded in it is never read as this call's own failure. The text may be one bare
 * JSON object or a longer text with an object embedded in it (Codex and Claude Code prefix their
 * reply body with a status line); the bytes before and after each object are kept as they are.
 * A text with no such object, including a JSON object without the key or a broken one, is returned
 * unchanged. A JSON array is not a provider error body (that is an object), so an input that is one
 * whole array is returned unchanged even when an element carries the key.
 *
 * One pass records each `{`'s matching `}` on a stack, so an unmatched brace costs constant time
 * rather than rescanning the suffix, and records the innermost object enclosing each key token.
 * Parsing that object recovers an embedded body directly, so balanced invalid wrappers around it
 * are never parsed and cannot exhaust the failed-parse budget before the body is reached.
 */
export function stripRouterMetadata(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    try {
      if (Array.isArray(JSON.parse(trimmed))) return text;
    } catch {
      // Not one complete array: keep scanning for objects embedded in the text.
    }
  }
  // Without the key's text — literal or an escape spelling — no parsed object can carry it.
  if (!text.includes(ROUTER_METADATA_KEY) && !text.includes("\\u")) return text;

  const length = text.length;
  // The index just past the `}` matching the `{` at that index, or -1. A stack keeps the whole
  // pass linear even when the text holds many unmatched opening braces.
  const match = new Int32Array(length).fill(-1);
  const open: number[] = [];
  // The start of the innermost object enclosing each key token, in encounter order.
  const keyObjects: number[] = [];
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  for (let index = 0; index < length; index++) {
    const char = text[index];
    if (open.length === 0 && !inString) {
      // Outside every object, a quote in surrounding prose is not a JSON string delimiter.
      if (char === "{") open.push(index);
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') {
        inString = false;
        if (isRouterMetadataKeyToken(text, stringStart + 1, index)) {
          let after = index + 1;
          while (after < length && isJsonWhitespace(text[after])) after++;
          // A string token followed by `:` is a key, not a value.
          if (after < length && text[after] === ":") keyObjects.push(open[open.length - 1]);
        }
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      escaped = false;
      stringStart = index;
    } else if (char === "{") {
      open.push(index);
    } else if (char === "}") {
      const start = open.pop();
      if (start !== undefined) match[start] = index + 1;
    }
  }

  keyObjects.sort((a, b) => a - b);
  let out = "";
  let cursor = 0;
  let index = 0;
  let previousStart = -1;
  let failedParseChars = 0;
  const failedParseBudget = FAILED_PARSE_BUDGET_FACTOR * length + FAILED_PARSE_BUDGET_BASE;
  for (const start of keyObjects) {
    // A stripped object consumed this token; skip repeated tokens in the same object too.
    if (start === previousStart || start < index) continue;
    previousStart = start;
    const end = match[start];
    // The enclosing object never closes (an unmatched brace before the body): nothing to parse.
    if (end === -1) continue;
    let parsed: unknown;
    let parsedOk = true;
    try {
      parsed = JSON.parse(text.slice(start, end));
    } catch {
      parsedOk = false;
    }
    if (!parsedOk) {
      failedParseChars += end - start;
      if (failedParseChars > failedParseBudget) break;
      // A balanced but invalid wrapper can still hold a valid body, so keep looking inside it.
      continue;
    }
    if (record(parsed) && Object.prototype.hasOwnProperty.call(parsed, ROUTER_METADATA_KEY)) {
      const { openrouter_metadata: _metadata, ...rest } = parsed;
      out += text.slice(cursor, start) + JSON.stringify(rest);
      cursor = end;
      index = end;
    } else {
      // A valid object without the key hides any key token inside it.
      index = end;
    }
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

export function parseCodexLine(line: string): CodexEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return record(parsed) ? (parsed as CodexEvent) : null;
  } catch {
    return null;
  }
}

/**
 * Compact command label: shell wrappers unwrapped, leading `KEY=value` assignments skipped, and only
 * the executable basename kept. Argument tokens never reach a trace, so credentials in arguments
 * (`--token x`, multi-token `Bearer` headers) cannot leak.
 */
export function summarizeCommand(command: string): string {
  let inner = command.trim();
  const wrapped = /^(?:\S*\/)?(?:ba|z|da)?sh\s+(?:-\w+\s+)*-\w*c\s+(['"]?)([\s\S]*)$/.exec(inner);
  if (wrapped) inner = wrapped[2].replace(/['"]$/, "");
  const tokens = inner.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[i])) i++;
  const exe = tokens[i]?.split("/").filter(Boolean).pop() ?? "";
  const label = /^[\w.+-]{1,60}$/.test(exe) ? exe : "?";
  return label === "?" && tokens.length === 0 ? "" : `${label}${tokens.length > i + 1 ? " …" : ""}`;
}

function safeLabel(v: unknown): string {
  return typeof v === "string" && /^[\w.:-]{1,40}$/.test(v) ? v : "?";
}

type Terminal = "completed" | "failed" | "error";

function sumNullable(a: number | null, b: number | null): number | null {
  if (b == null) return a;
  return (a ?? 0) + b;
}

function isLocalResponsesWebsocketUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "ws:") return false;
  if (url.hostname !== "local-feedback-provider" && url.hostname !== "127.0.0.1") return false;
  if (url.pathname !== "/v1/responses" || url.search || url.hash || url.username || url.password) return false;
  const port = Number(url.port);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isResponsesWebsocketReconnectNotice(message: string): boolean {
  const match = message.match(
    /^Reconnecting\.\.\. ([2-5])\/5 \(unexpected status 404 Not Found: Unknown error, url: (ws:\/\/[^)\s]+)\)$/,
  );
  return !!match && isLocalResponsesWebsocketUrl(match[2]);
}

export class CodexStreamParser {
  private partial = "";
  private discarding = false;
  private sawUnsafe = false;
  /** Sticky fatal signal (`turn.failed` / `error`); a later `turn.completed` never clears it. */
  private fatal: Terminal | null = null;
  /** Latest turn reached `turn.completed`; reset by every `turn.started`. */
  private completed = false;
  private openTurn = false;
  /** Stream integrity: any malformed, unknown or dropped input permanently forbids success. */
  private corrupt = false;
  private lastMessage: string | null = null;
  private seenItems = new Set<string>();
  private trace: string[] = [];
  private droppedTrace = 0;
  private commands: Array<{ command: string; failed: boolean }> = [];
  private tokensIn: number | null = null;
  private tokensOut: number | null = null;
  private cachedIn: number | null = null;
  private cacheWriteIn: number | null = null;
  private cost: number | null = null;
  private stderrText = "";
  /** First terminal error text (`error` / `turn.failed`), redacted and bounded; the provider's own reason for failing. */
  private errorText: string | null = null;

  threadId: string | null = null;
  /** A `turn.failed` / `error` event carried `401 Unauthorized`: the provider rejected the access token. */
  tokenExpired = false;
  /** Codex event turns (`turn.started`); deliberately distinct from Claude native turns. */
  eventTurns = 0;
  unknownEvents = 0;
  malformedLines = 0;
  oversizedLines = 0;

  /** Feed a stdout chunk; complete lines are reduced immediately, the tail is buffered (bounded). */
  push(chunk: string): void {
    let rest = chunk;
    for (;;) {
      const nl = rest.indexOf("\n");
      if (nl === -1) {
        this.append(rest);
        return;
      }
      this.append(rest.slice(0, nl));
      this.finishLine();
      rest = rest.slice(nl + 1);
    }
  }

  /** Flush a final unterminated line (early termination). Safe to call repeatedly. */
  end(): void {
    this.finishLine();
  }

  pushStderr(chunk: string): void {
    if (this.stderrText.length < STDERR_MAX) this.stderrText += chunk.slice(0, STDERR_MAX - this.stderrText.length);
  }

  private append(text: string): void {
    if (this.discarding) return;
    if (this.partial.length + text.length > LINE_MAX_CHARS) {
      this.partial = "";
      this.discarding = true;
      this.oversizedLines++;
      // The dropped line may have carried a command or file change we can no longer see.
      this.sawUnsafe = true;
      this.corrupt = true;
      return;
    }
    this.partial += text;
  }

  private finishLine(): void {
    const line = this.partial;
    const wasDiscarding = this.discarding;
    this.partial = "";
    this.discarding = false;
    if (wasDiscarding) {
      this.corrupt = true;
      return;
    }
    const trimmed = line.trim();
    if (!trimmed) return;
    const event = parseCodexLine(trimmed);
    if (!event) {
      this.malformedLines++;
      this.corrupt = true;
      // Any unreadable nonblank line may have hidden an item event; stay conservative.
      this.sawUnsafe = true;
      return;
    }
    this.apply(event);
  }

  apply(event: CodexEvent): void {
    switch (event.type) {
      case "thread.started":
        if (typeof event.thread_id === "string") this.threadId = truncate(event.thread_id, 128);
        return;
      case "turn.started":
        this.eventTurns++;
        this.completed = false;
        this.openTurn = true;
        this.lastMessage = null;
        return;
      case "turn.completed":
        this.completed = true;
        this.openTurn = false;
        this.applyUsage(event);
        return;
      case "turn.failed":
        this.fatal ??= "failed";
        this.openTurn = false;
        if (record(event.error)) this.noteError(event.error.message);
        return;
      case "error":
        if (typeof event.message === "string" && isResponsesWebsocketReconnectNotice(event.message)) return;
        this.fatal ??= "error";
        this.noteError(event.message);
        return;
      case "item.started":
      case "item.updated":
      case "item.completed":
        this.applyItem(event.type, event.item);
        return;
      default:
        this.unknownEvents++;
        this.corrupt = true;
        this.sawUnsafe = true;
    }
  }

  private noteError(message: unknown): void {
    if (typeof message === "string" && /401 Unauthorized/i.test(message)) this.tokenExpired = true;
    if (this.errorText !== null || typeof message !== "string" || !message.trim()) return;
    this.errorText = truncate(redactSecrets(stripRouterMetadata(message.trim())), ERROR_MESSAGE_MAX);
  }

  private applyUsage(event: CodexEvent): void {
    const usage = record(event.usage) ? event.usage : {};
    this.tokensIn = sumNullable(this.tokensIn, count(usage.input_tokens));
    this.tokensOut = sumNullable(this.tokensOut, count(usage.output_tokens));
    this.cachedIn = sumNullable(this.cachedIn, count(usage.cached_input_tokens));
    this.cacheWriteIn = sumNullable(this.cacheWriteIn, count(usage.cache_write_input_tokens));
    const cost = count(event.total_cost_usd) ?? count(usage.total_cost_usd) ?? count(usage.cost_usd);
    if (cost != null) this.cost = (this.cost ?? 0) + cost;
  }

  private addTrace(entry: string): void {
    if (this.trace.length < TOOL_TRACE_MAX) this.trace.push(entry);
    else this.droppedTrace++;
  }

  /** True the first time this item id is seen; ids beyond the cap are never deduplicated. */
  private firstSighting(id: unknown): boolean {
    if (typeof id !== "string") return true;
    if (this.seenItems.has(id)) return false;
    if (this.seenItems.size < SEEN_ITEMS_MAX) this.seenItems.add(id);
    return true;
  }

  private applyItem(phase: string, raw: unknown): void {
    if (!record(raw) || typeof raw.type !== "string") {
      this.unknownEvents++;
      this.corrupt = true;
      this.sawUnsafe = true;
      return;
    }
    const type = raw.type;
    const id = raw.id;
    if (!SAFE_ITEM_TYPES.has(type) && type !== "command_execution" && type !== "file_change" && type !== "mcp_tool_call") {
      this.unknownEvents++;
      this.corrupt = true;
    }
    if (type === "reasoning") return; // hidden reasoning: never read, never traced

    if (type === "agent_message") {
      if (typeof raw.text !== "string") {
        // `AgentMessageItem.text` is a required string; a payload without it is malformed.
        this.malformedLines++;
        this.corrupt = true;
        this.sawUnsafe = true;
        this.lastMessage = null;
        return;
      }
      if (phase === "item.completed") this.lastMessage = raw.text;
      return;
    }

    if (!SAFE_ITEM_TYPES.has(type)) this.sawUnsafe = true;
    const first = this.firstSighting(id);

    if (type === "command_execution") {
      const summary = summarizeCommand(typeof raw.command === "string" ? raw.command : "");
      if (first) this.addTrace(`command ${summary}`.trimEnd());
      const status = raw.status;
      const exit = typeof raw.exit_code === "number" ? raw.exit_code : null;
      if (phase === "item.completed" && (status === "completed" || status === "failed")) {
        if (this.commands.length < EXECUTED_COMMANDS_MAX) {
          this.commands.push({ command: summary, failed: status === "failed" || (exit != null && exit !== 0) });
        }
      }
      return;
    }
    if (!first) return;
    if (type === "file_change") {
      const n = Array.isArray(raw.changes) ? raw.changes.length : 0;
      this.addTrace(`file_change ${n} file${n === 1 ? "" : "s"}`);
    } else if (type === "mcp_tool_call") {
      this.addTrace(`mcp ${safeLabel(raw.server)}/${safeLabel(raw.tool)}`);
    } else if (type === "web_search") {
      this.addTrace("web_search");
    } else if (!SAFE_ITEM_TYPES.has(type)) {
      this.addTrace(`unknown_item ${safeLabel(type)}`);
    }
  }

  /**
   * Whether the workspace may have been touched: any command that *started* (completed or not),
   * any file change or MCP call, any unknown item shape, or a line we had to drop unread.
   * Never derived from model prose.
   */
  get sawUnsafeActivity(): boolean {
    return this.sawUnsafe;
  }

  get finalMessage(): string | null {
    return this.lastMessage;
  }

  get terminalStatus(): LLMTerminalStatus | undefined {
    if (this.fatal != null || this.corrupt) return { subtype: "error", isError: true };
    if (this.completed && !this.openTurn) return { subtype: "success", isError: false };
    return undefined;
  }

  /**
   * Schema-constrained verdict: only the last completed `agent_message`, only after a successful
   * terminal event, only a JSON object. Missing, prose, partial, array or scalar output is
   * undefined, which `classifyLlmResult` reports as invalid_output.
   */
  get structuredOutput(): Record<string, unknown> | undefined {
    if (this.terminalStatus?.isError !== false || this.lastMessage == null) return undefined;
    try {
      const parsed = JSON.parse(this.lastMessage.trim()) as unknown;
      return record(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  get telemetry(): RunTelemetry {
    const toolTrace = this.droppedTrace > 0 ? [...this.trace, `… ${this.droppedTrace} more tool calls truncated`] : [...this.trace];
    return {
      outcome: this.terminalStatus ? (this.terminalStatus.isError ? "error" : "success") : "unknown",
      numTurns: null,
      durationMs: null,
      costUsd: this.cost,
      tokensIn: this.tokensIn,
      tokensOut: this.tokensOut,
      cacheReadTokens: this.cachedIn,
      cacheCreationTokens: this.cacheWriteIn,
      toolTrace,
      ...(this.commands.length > 0 ? { executedCommands: [...this.commands] } : {}),
    };
  }

  /** Assemble an `LLMResult`; call `end()` first. stdout carries the final message only. */
  toResult(proc: { exitCode: number; signal?: string | null }): LLMResult {
    this.end();
    const telemetry = this.telemetry;
    const structuredOutput = this.structuredOutput;
    return {
      stdout: this.lastMessage ?? "",
      stderr: redactSecrets(this.stderrText),
      exitCode: proc.exitCode,
      tokensUsed: (telemetry.tokensIn ?? 0) + (telemetry.tokensOut ?? 0),
      telemetry,
      ...(structuredOutput !== undefined ? { structuredOutput } : {}),
      ...(this.terminalStatus ? { terminalStatus: this.terminalStatus } : {}),
      ...(this.errorText !== null ? { errorMessage: this.errorText } : {}),
      ...(proc.signal !== undefined ? { signal: proc.signal } : {}),
    };
  }
}

/** Usage projection for attribution: unavailable stays unavailable, cost is provider-reported only. */
export function codexAttributionUsage(t: RunTelemetry): AttributionUsage {
  const present = (t.tokensIn !== null ? 1 : 0) + (t.tokensOut !== null ? 1 : 0);
  return {
    availability: present === 2 ? "complete" : present === 1 ? "partial" : "unavailable",
    tokensIn: t.tokensIn,
    tokensOut: t.tokensOut,
    costUsd: t.costUsd,
    costStatus: t.costUsd !== null ? "reported" : "unavailable",
  };
}

/** One-shot convenience over a complete stdout capture. */
export function parseCodexStream(stdout: string, stderr = ""): CodexStreamParser {
  const parser = new CodexStreamParser();
  parser.push(stdout);
  parser.end();
  if (stderr) parser.pushStderr(stderr);
  return parser;
}
