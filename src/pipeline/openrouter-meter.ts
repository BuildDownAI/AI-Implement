import http from "node:http";
import https from "node:https";
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Transform } from "node:stream";
import zlib from "node:zlib";
import { INVOCATION_PROVIDER_USE_MAX, type ProviderUseRow } from "./types.js";
import { redactAndCap } from "./failure-classification.js";
import { redactionSecrets } from "./redaction.js";

/**
 * A loopback meter for OpenRouter calls, shared by every harness. It forwards each request body byte
 * for byte to the fixed OpenRouter endpoint, adding only the optional sticky-routing header when the
 * caller sent none. Two options change a body: with `dropToolResultErrors`, a POST to a messages
 * endpoint is buffered and loses the `is_error` key of its tool-result blocks; the body is
 * re-serialized only when a key was removed. When a model map is configured, a POST to a messages, chat-completions or
 * responses endpoint whose JSON object body names a listed model gets each missing top-level key of
 * that entry spliced in before the body's final brace, every other byte unchanged. It reads cost and
 * the generation id from a transient copy of the reply, using rules that do not depend on the API
 * form. The account key travels in `Authorization`; no header value, request body or reply body is
 * ever logged or retained after parsing.
 */

export interface OpenRouterMeterCall {
  generationId: string | null;
  costUsd: string | null;
}

export interface StartOpenRouterMeterOptions {
  /**
   * Provider origin override (defaults to OpenRouter). Only the origin is used; the
   * meter always forwards the request target it received, and never derives this from Host.
   */
  upstream?: string;
  /**
   * Run-scoped sticky-routing id added as `x-session-id` to a forwarded request that lacks one. An
   * invalid value is ignored so it can never turn successful calls into forwarding failures.
   */
  sessionId?: string;
  /**
   * Model id to top-level body keys. The meter adds each key that a request for that model does not
   * have. A key the request already has, with any value, is left as it is.
   */
  addBody?: Record<string, Record<string, unknown>>;
  /**
   * Add `x-openrouter-metadata: enabled` to a forwarded request that does not already carry that
   * header, so OpenRouter names the provider that served each attempt. No other byte changes.
   */
  routerMetadata?: boolean;
  /**
   * Remove the own key `is_error`, with any value, from each `tool_result` block that sits directly
   * in the `content` array of an entry of `messages`, in a POST whose path ends in `/messages`.
   * Some providers behind OpenRouter refuse the field. The body is re-serialized only when a key was
   * removed. Without saved body settings a request that cannot be read (encoded, over the buffer
   * cap, not a JSON object) is forwarded as it arrived, never refused.
   */
  dropToolResultErrors?: boolean;
}

export interface OpenRouterMeter {
  /** `http://127.0.0.1:<port>/api/v1`: the port is chosen by the OS. */
  baseUrl: string;
  /**
   * One entry per forwarded call, in the order the requests arrived. A request that is refused or
   * that closes before its forward starts is removed, so it leaves no entry.
   */
  calls(): OpenRouterMeterCall[];
  /**
   * One aggregated row for each different provider, status, error and recovered value of the model
   * calls this meter forwarded, in first-seen order. A fault while reading never changes a call.
   */
  providerUse(): ProviderUseRow[];
  /** Whether a request was refused because saved settings could not be applied. */
  refused(): boolean;
  /** Fixed diagnostic for saved body settings, local to this invocation. */
  settingsProblem(): string | null;
  /** Stops listening and ends open connections. */
  close(): Promise<void>;
}

const DEFAULT_UPSTREAM = "https://openrouter.ai/api/v1";
const FIXED_ERROR_LOG = "[openrouter-meter] forwarding or parsing failed";
/** Cap the transient JSON copy so a large reply cannot pin memory; forwarding is unaffected. */
const MAX_JSON_COPY_BYTES = 16 * 1024 * 1024;
/** Returned instead of forwarding a model-path request whose body cannot take the saved settings. */
const REFUSAL_BODY =
  `{"error":{"type":"invalid_request_error","message":"model settings could not be applied to this request"}}`;

/** A generation id is at most 128 characters, so the suffix is at most 124. */
const GENERATION_ID = /^gen-[0-9A-Za-z-]{1,124}$/;
const SESSION_ID_MAX_LENGTH = 256;
const DECIMAL_TEXT = /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
/** Guard only exponent-driven zero insertion; literal precision is already bounded by the reply copy. */
const MAX_EXPONENT_ZEROS = 1_000_000;
/** After this many distinct provider-use rows, a new error text is stored as null. */
const PROVIDER_USE_ROWS_MAX = 20;
/** A provider name is cut to this many characters. */
const PROVIDER_NAME_MAX = 64;
/** An error text is redacted and capped to this many characters. */
const PROVIDER_ERROR_MAX = 200;
const ROUTER_METADATA_HEADER = "x-openrouter-metadata";
type ModelKind = "messages" | "responses" | "chat";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const TERMINAL_SSE_EVENTS = new Set(["response.completed", "response.incomplete", "response.done"]);

type JsonRecord = Record<string, unknown>;

interface CostCandidate {
  container: object;
  source: string;
}

interface RouterAttempt {
  provider: string | null;
  status: number | null;
}

interface RouterMetadata {
  /** null when the reply carried no `attempts` list. */
  attempts: RouterAttempt[] | null;
  /** The `selected` entry of `endpoints.available`, or null. */
  selected: string | null;
  generationTime: number | null;
}

/** Only the named usage keys of the last event that carried each one; never the whole usage object. */
interface UsagePatch {
  inputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  outputTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
}

interface RouterError {
  message: string | null;
  code: number | null;
}

interface EventMetadata {
  type: string | null;
  /** True when the event object carries a `response` envelope; the root-cost rule excludes those. */
  hasResponseEnvelope: boolean;
  hasId: boolean;
  /** SSE latches the generation id on the first event whose response envelope carries an id key. */
  hasResponseId: boolean;
  id: string | null;
  hasCost: boolean;
  costUsd: string | null;
  routerMetadata: RouterMetadata | null;
  usagePatch: UsagePatch | null;
  error: RouterError | null;
}

/** One forwarded request's transient observation state; never retained after the invocation. */
interface CallState extends OpenRouterMeterCall {
  kind: ModelKind | null;
  /** A forwarded POST to a model path, so it contributes a provider-use row. */
  counted: boolean;
  forwarded: boolean;
  /** An upstream reply arrived (an absent reply is a connection failure before an answer). */
  answered: boolean;
  /** The connection to OpenRouter failed before any answer, while the client still read. */
  connectFailed: boolean;
  httpStatus: number | null;
  terminalSeen: boolean;
  clientClosed: boolean;
  upstreamEnded: boolean;
  upstreamErrored: boolean;
  /** Set on any error event or error object, even one that names no message or code. */
  errorSeen: boolean;
  errorMessage: string | null;
  errorCode: number | null;
  routerMetadata: RouterMetadata | null;
  inputTokens: number | null;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  outputTokens: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
}

type ParsedEvent = { ok: true; metadata: EventMetadata | null } | { ok: false };

interface Observer {
  push(chunk: Buffer): void;
  end(): void | Promise<void>;
}

const asRecord = (value: unknown): JsonRecord | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;

const hasOwn = (record: JsonRecord, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

const headerText = (value: string | string[] | undefined): string =>
  Array.isArray(value) ? value.join(",") : (value ?? "");

/** 1 to 256 characters, each in the non-space printable ASCII range `\x21`-`\x7e`. */
function validSessionId(value: string): boolean {
  if (value.length < 1 || value.length > SESSION_ID_MAX_LENGTH) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

/** A reply header's generation id, accepted only when it has the same shape as a body id. */
function headerGenerationId(value: string | string[] | undefined): string | null {
  const candidate = headerText(value).trim();
  return GENERATION_ID.test(candidate) ? candidate : null;
}

function headerTokens(value: string | string[] | undefined): string[] {
  return headerText(value)
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

function dropHopByHop(headers: IncomingHttpHeaders, site: "request" | "response"): OutgoingHttpHeaders {
  const nominated = new Set([...headerTokens(headers.connection), ...headerTokens(headers["proxy-connection"])]);
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(lower) || nominated.has(lower)) continue;
    // The destination is fixed, so the incoming authority must never become the upstream Host.
    if (site === "request" && lower === "host") continue;
    out[lower] = value;
  }
  return out;
}

/** Preserve the raw request target for normal origin-form requests; an absolute-form target never changes the origin. */
function requestTarget(rawUrl: string | undefined): string {
  const raw = rawUrl || "/";
  if (raw.startsWith("/")) return raw;
  try {
    const parsed = new URL(raw);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return "/";
  }
}

/** The request target's pathname with any query string removed; that is what a model path matches. */
function requestPathname(rawUrl: string | undefined): string {
  const target = requestTarget(rawUrl);
  const query = target.indexOf("?");
  return query === -1 ? target : target.slice(0, query);
}

/** The API forms whose request body carries a model id and accepts per-model parameters. */
const MODEL_PATH_SUFFIXES = ["/messages", "/chat/completions", "/responses"] as const;

function isModelPath(pathname: string): boolean {
  return MODEL_PATH_SUFFIXES.some((suffix) => pathname.endsWith(suffix));
}

/** The API form of a model path, which decides how its usage token keys are read. */
function modelKind(pathname: string): ModelKind | null {
  if (pathname.endsWith("/messages")) return "messages";
  if (pathname.endsWith("/chat/completions")) return "chat";
  if (pathname.endsWith("/responses")) return "responses";
  return null;
}

/**
 * Deletes the own key `is_error` from each `tool_result` block directly in a `content` array of an
 * entry of `messages`. Nothing deeper is touched. Returns whether a key was deleted.
 */
function deleteToolResultErrors(body: JsonRecord): boolean {
  if (!Array.isArray(body.messages)) return false;
  let deleted = false;
  for (const message of body.messages) {
    const content = asRecord(message)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const record = asRecord(block);
      if (record !== null && record.type === "tool_result" && hasOwn(record, "is_error")) {
        delete record.is_error;
        deleted = true;
      }
    }
  }
  return deleted;
}

/** The four whitespace bytes JSON permits between tokens. */
const isJsonWhitespace = (byte: number): boolean =>
  byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;

/**
 * Splices each own key of `entry` that the parsed body does not already have into the original body
 * bytes, immediately before the final `}`. Values are serialized, but no earlier byte is touched, so
 * a value JSON cannot round-trip keeps its exact text. Returns null when nothing is missing.
 * Exported so the comma-free empty-object case, unreachable through a `model`-keyed lookup, can be
 * tested directly.
 */
export function spliceAddedKeys(
  body: Buffer,
  parsed: Record<string, unknown>,
  entry: Record<string, unknown>,
): Buffer | null {
  const additions: string[] = [];
  for (const key of Object.keys(entry)) {
    if (hasOwn(parsed, key)) continue;
    const serialized = JSON.stringify(entry[key]);
    // A value JSON cannot represent is skipped rather than emitting an invalid property.
    if (serialized === undefined) continue;
    additions.push(`${JSON.stringify(key)}:${serialized}`);
  }
  if (additions.length === 0) return null;

  // The last non-whitespace byte of a parsed object body is its closing brace.
  let close = body.length - 1;
  while (close >= 0 && isJsonWhitespace(body[close])) close--;
  if (close < 0 || body[close] !== 0x7d) return null;
  const separator = Object.keys(parsed).length > 0 ? "," : "";
  return Buffer.concat([
    body.subarray(0, close),
    Buffer.from(separator + additions.join(","), "utf8"),
    body.subarray(close),
  ]);
}

function plainDecimalText(value: string): string | null {
  if (!DECIMAL_TEXT.test(value)) return null;
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match) return null;
  const integer = match[1];
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  const exponentText = match[3] ?? "0";
  // Parse and bound the exponent before using it as a repeat count.
  const exponent = Number(exponentText);
  if (!Number.isSafeInteger(exponent)) return null;
  const digits = integer + fraction;
  const decimalIndex = integer.length + exponent;
  if (!Number.isSafeInteger(decimalIndex)) return null;
  // Normalize insignificant zeros first. Only zeros inserted by an exponent can expand the text;
  // a long literal fraction is already bounded by the reply copy and must keep its precision.
  const insertedZeros = decimalIndex <= 0 ? -decimalIndex : Math.max(0, decimalIndex - digits.length);
  if (insertedZeros > MAX_EXPONENT_ZEROS) return null;
  let plain: string;
  if (decimalIndex <= 0) plain = `0.${"0".repeat(-decimalIndex)}${digits}`;
  else if (decimalIndex >= digits.length) plain = digits + "0".repeat(decimalIndex - digits.length);
  else plain = `${digits.slice(0, decimalIndex)}.${digits.slice(decimalIndex)}`;
  const [whole, rawFraction = ""] = plain.split(".");
  const normalizedWhole = whole.replace(/^0+(?=\d)/, "");
  const trimmedFraction = rawFraction.replace(/0+$/, "");
  return trimmedFraction.length > 0 ? `${normalizedWhole}.${trimmedFraction}` : normalizedWhole;
}

function decimalSource(key: string, value: unknown, context: unknown): string | null {
  if (key !== "cost") return null;
  const source = typeof value === "string" ? value : asRecord(context)?.source;
  // Without the parser's source text a number has already been rounded through a double; record null.
  if (typeof source !== "string") return null;
  return plainDecimalText(source);
}

function providerName(value: unknown): string | null {
  return typeof value === "string" ? value.slice(0, PROVIDER_NAME_MAX) : null;
}

/** Reads only the named `openrouter_metadata` fields; every other part of the object is dropped. */
function readRouterMetadata(value: unknown): RouterMetadata | null {
  const record = asRecord(value);
  if (!record) return null;
  let attempts: RouterAttempt[] | null = null;
  if (Array.isArray(record.attempts)) {
    attempts = record.attempts.map((entry) => {
      const item = asRecord(entry);
      return {
        provider: providerName(item?.provider),
        // Only a whole status of 0 or more is usable; a fraction or a negative is not a status.
        status: typeof item?.status === "number" && Number.isSafeInteger(item.status) && item.status >= 0
          ? item.status
          : null,
      };
    });
  }
  let selected: string | null = null;
  const endpoints = asRecord(record.endpoints);
  if (endpoints && Array.isArray(endpoints.available)) {
    const chosen = endpoints.available.find((entry) => asRecord(entry)?.selected === true);
    if (chosen) selected = providerName(asRecord(chosen)?.provider);
  }
  const generationTime = typeof record.generation_time === "number"
    && Number.isFinite(record.generation_time) && record.generation_time >= 0
    ? record.generation_time
    : null;
  // An object naming none of the fields is not usable metadata, so it never marks a stream terminal.
  if (attempts === null && selected === null && generationTime === null) return null;
  return { attempts, selected, generationTime };
}

function usageCount(value: unknown): number | null {
  // A token count is a whole number of 0 or more; a fraction would be dropped by the sanitizer.
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Only the keys this event actually carries, so the observer can keep the last value of each. */
function readUsagePatch(usage: JsonRecord | null): UsagePatch | null {
  if (!usage) return null;
  const patch: UsagePatch = {};
  const take = (target: keyof UsagePatch, source: string): void => {
    const value = usageCount(usage[source]);
    if (value !== null) patch[target] = value;
  };
  take("inputTokens", "input_tokens");
  take("cacheReadInputTokens", "cache_read_input_tokens");
  take("cacheCreationInputTokens", "cache_creation_input_tokens");
  take("outputTokens", "output_tokens");
  take("promptTokens", "prompt_tokens");
  take("completionTokens", "completion_tokens");
  return Object.keys(patch).length > 0 ? patch : null;
}

/** A numeric code is usable only as a safe integer of 0 or more; a digit string must also be safe. */
function readErrorCode(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/** The message and numeric code of a reply's error object, if it has one. */
function readRouterError(root: JsonRecord, response: JsonRecord | null): RouterError | null {
  // A top-level string error is a failed try with no code.
  if (typeof root.error === "string") return { message: root.error, code: null };
  const error = asRecord(root.error) ?? (response ? asRecord(response.error) : null);
  if (!error) {
    // A flat `{"type":"error","code":...,"message":...}` event carries its fields at the root.
    if (root.type === "error") {
      return {
        message: typeof root.message === "string" ? root.message : null,
        code: readErrorCode(root.code),
      };
    }
    return null;
  }
  const message = typeof error.message === "string" ? error.message : null;
  return { message, code: readErrorCode(error.code) };
}

function isTerminalEventType(type: string | null): boolean {
  return type === "message_stop"
    || type === "response.failed"
    || type === "error"
    || (type !== null && TERMINAL_SSE_EVENTS.has(type));
}

function parseEventJson(raw: string, eventName: string, allowRootId: boolean): ParsedEvent {
  const candidates: CostCandidate[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw, function (this: unknown, key: string, value: unknown, context?: unknown) {
      const source = decimalSource(key, value, context);
      if (source !== null && this !== null && typeof this === "object") {
        candidates.push({ container: this, source });
      }
      return value;
    });
  } catch {
    return { ok: false };
  }

  const root = asRecord(parsed);
  if (!root) return { ok: true, metadata: null };
  const response = asRecord(root.response) ?? null;
  const scope = response ?? root;
  const usage = asRecord(scope.usage) ?? asRecord(root.usage);
  // A Messages stream reports its counts under `message.usage`; that scope supplies counts only,
  // never the cost or the generation id (`message.id` is not a generation id).
  const countUsage = usage ?? asRecord(asRecord(root.message)?.usage);
  const hasResponseId = response !== null && hasOwn(response, "id");
  const hasRootId = allowRootId && hasOwn(root, "id");
  const hasId = hasResponseId || hasRootId;
  const id = typeof scope.id === "string" ? scope.id : allowRootId && typeof root.id === "string" ? root.id : null;
  const hasCost = usage !== null && hasOwn(usage, "cost");
  let costUsd: string | null = null;
  if (usage) {
    for (let i = candidates.length - 1; i >= 0; i--) {
      if (candidates[i].container === usage) {
        costUsd = candidates[i].source;
        break;
      }
    }
  }
  const type = typeof root.type === "string" ? root.type : eventName || null;
  return {
    ok: true,
    metadata: {
      type, hasResponseEnvelope: response !== null, hasId, hasResponseId, id, hasCost, costUsd,
      routerMetadata: readRouterMetadata(root.openrouter_metadata ?? (response ? response.openrouter_metadata : undefined)),
      usagePatch: readUsagePatch(countUsage),
      error: readRouterError(root, response),
    },
  };
}

function applyUsagePatch(state: CallState, patch: UsagePatch | null): void {
  if (!patch) return;
  if (patch.inputTokens !== undefined) state.inputTokens = patch.inputTokens;
  if (patch.cacheReadInputTokens !== undefined) state.cacheReadInputTokens = patch.cacheReadInputTokens;
  if (patch.cacheCreationInputTokens !== undefined) state.cacheCreationInputTokens = patch.cacheCreationInputTokens;
  if (patch.outputTokens !== undefined) state.outputTokens = patch.outputTokens;
  if (patch.promptTokens !== undefined) state.promptTokens = patch.promptTokens;
  if (patch.completionTokens !== undefined) state.completionTokens = patch.completionTokens;
}

/** Keeps the last value of each named field and latches an error or a terminal event. */
function applyObservation(state: CallState, metadata: EventMetadata, terminalOnMetadata: boolean): void {
  applyUsagePatch(state, metadata.usagePatch);
  if (metadata.routerMetadata !== null) state.routerMetadata = metadata.routerMetadata;
  if (metadata.error !== null) {
    state.errorSeen = true;
    if (metadata.error.message !== null) state.errorMessage = metadata.error.message;
    if (metadata.error.code !== null) state.errorCode = metadata.error.code;
  }
  if (metadata.type === "error" || metadata.type === "response.failed") state.errorSeen = true;
  if (isTerminalEventType(metadata.type) || metadata.error !== null
    || (terminalOnMetadata && metadata.routerMetadata !== null)) {
    state.terminalSeen = true;
  }
}

class SseObserver implements Observer {
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private scanOffset = 0;
  private dataLines: string[] = [];
  private dataBytes = 0;
  private capped = false;
  private eventName = "";
  private idSeen = false;
  /** A terminal Responses cost has decided the call; later root costs must not replace it. */
  private terminalCostSeen = false;

  constructor(
    private readonly state: CallState,
    private readonly onParseError: () => void,
  ) {}

  push(chunk: Buffer): void {
    if (this.capped) return;
    this.feed(this.decoder.decode(chunk, { stream: true }), false);
  }

  end(): void {
    if (this.capped) return;
    this.feed(this.decoder.decode(), true);
  }

  private feed(text: string, final: boolean): void {
    // Bound both the undelimited tail and the current event's accumulated data. Stop
    // observing this reply on overflow; the original response continues forwarding.
    if (this.dataBytes + Buffer.byteLength(this.buffer) + Buffer.byteLength(text) > MAX_JSON_COPY_BYTES) {
      this.capped = true;
      this.buffer = "";
      this.dataLines = [];
      this.dataBytes = 0;
      this.eventName = "";
      this.state.costUsd = null;
      return;
    }
    this.buffer += text;
    let start = 0;
    for (let i = this.scanOffset; i < this.buffer.length; i++) {
      const char = this.buffer[i];
      if (char === "\n") {
        this.line(this.buffer.slice(start, i));
        start = i + 1;
      } else if (char === "\r") {
        if (i + 1 < this.buffer.length) {
          this.line(this.buffer.slice(start, i));
          if (this.buffer[i + 1] === "\n") i++;
          start = i + 1;
        } else if (final) {
          this.line(this.buffer.slice(start, i));
          start = i + 1;
        } else {
          break;
        }
      }
    }
    this.buffer = this.buffer.slice(start);
    // Only a trailing CR needs another look when the next chunk arrives.
    this.scanOffset = this.buffer.length - (this.buffer.endsWith("\r") ? 1 : 0);
    if (final && this.buffer.length > 0) {
      this.line(this.buffer);
      this.buffer = "";
    }
    if (final && this.dataLines.length > 0) this.dispatch();
  }

  private line(line: string): void {
    if (line === "") {
      this.dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      this.dataLines.push(value);
      this.dataBytes += Buffer.byteLength(value) + 1;
    }
    else if (field === "event") this.eventName = value;
  }

  private dispatch(): void {
    const name = this.eventName;
    const data = this.dataLines.join("\n");
    this.dataLines = [];
    this.dataBytes = 0;
    this.eventName = "";
    if (data.length === 0) return;
    if (data.trim() === "[DONE]") {
      // `[DONE]` ends a Chat Completions stream; it is not a terminal event of the other forms.
      if (this.state.kind === "chat") this.state.terminalSeen = true;
      return;
    }

    const parsed = parseEventJson(data, name, false);
    if (!parsed.ok) {
      this.onParseError();
      return;
    }
    const metadata = parsed.metadata;
    if (!metadata) return;
    applyObservation(this.state, metadata, true);
    if (!this.idSeen && metadata.hasResponseId) {
      this.idSeen = true;
      if (metadata.id !== null && GENERATION_ID.test(metadata.id)) {
        this.state.generationId = metadata.id;
      }
    }
    if (metadata.type !== null && TERMINAL_SSE_EVENTS.has(metadata.type) && metadata.hasCost) {
      // The last terminal event that carries a cost decides, even when that text is unreadable.
      this.terminalCostSeen = true;
      this.state.costUsd = metadata.costUsd;
    } else if (!this.terminalCostSeen && !metadata.hasResponseEnvelope && metadata.hasCost) {
      // A non-Responses stream reports cost at the root; the last such event decides unless a
      // terminal Responses event has already supplied one.
      this.state.costUsd = metadata.costUsd;
    }
  }
}

class JsonObserver implements Observer {
  private readonly decoder = new TextDecoder();
  private copy: Buffer[] = [];
  private copyBytes = 0;
  private capped = false;

  constructor(
    private readonly state: CallState,
    private readonly onParseError: () => void,
  ) {}

  push(chunk: Buffer): void {
    if (this.capped) return;
    if (this.copyBytes + chunk.length > MAX_JSON_COPY_BYTES) {
      this.capped = true;
      this.copy = [];
      this.copyBytes = 0;
      return;
    }
    this.copy.push(chunk);
    this.copyBytes += chunk.length;
  }

  end(): void {
    if (this.capped) return;
    const text = this.decoder.decode(Buffer.concat(this.copy, this.copyBytes));
    this.copy = [];
    this.copyBytes = 0;
    const parsed = parseEventJson(text, "", true);
    if (!parsed.ok) {
      this.onParseError();
      return;
    }
    const metadata = parsed.metadata;
    if (!metadata) return;
    applyObservation(this.state, metadata, true);
    // A complete JSON reply is terminal: there are no later events.
    this.state.terminalSeen = true;
    if (metadata.id !== null && GENERATION_ID.test(metadata.id)) this.state.generationId = metadata.id;
    if (metadata.costUsd !== null) this.state.costUsd = metadata.costUsd;
  }
}

function observerForContentType(
  contentType: string,
  state: CallState,
  onParseError: () => void,
): Observer | null {
  if (contentType.includes("text/event-stream")) return new SseObserver(state, onParseError);
  // An absent type is treated as JSON; an explicit non-JSON type is not parsed at all.
  if (contentType === "" || contentType.includes("json")) return new JsonObserver(state, onParseError);
  return null;
}

function decompressorFor(encoding: string): Transform | null {
  switch (encoding) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    case "zstd":
      return zlib.createZstdDecompress();
    default:
      return null;
  }
}

function observationFor(
  contentType: string,
  contentEncoding: string,
  state: CallState,
  onParseError: () => void,
): Observer | null {
  const observer = observerForContentType(contentType, state, onParseError);
  if (!observer) return null;

  const encodings = contentEncoding
    .split(",")
    .map((encoding) => encoding.trim().toLowerCase())
    .filter((encoding) => encoding !== "" && encoding !== "identity");
  if (encodings.length === 0) return observer;

  // Content-Encoding lists transforms in the order applied, so decode on a detached copy in reverse.
  const decoders: Transform[] = [];
  for (let i = encodings.length - 1; i >= 0; i--) {
    const decoder = decompressorFor(encodings[i]);
    if (!decoder) return null;
    decoders.push(decoder);
  }

  let failed = false;
  let finishEnd: (() => void) | null = null;
  const fail = (): void => {
    if (failed) return;
    failed = true;
    onParseError();
    finishEnd?.();
  };
  for (let i = 0; i < decoders.length; i++) {
    const decoder = decoders[i];
    decoder.on("data", (chunk: Buffer) => {
      if (failed) return;
      try {
        if (i + 1 < decoders.length) decoders[i + 1].write(chunk);
        else observer.push(chunk);
      } catch {
        fail();
      }
    });
    decoder.on("error", fail);
    decoder.on("end", () => {
      if (failed) return;
      try {
        if (i + 1 < decoders.length) decoders[i + 1].end();
        else observer.end();
      } catch {
        fail();
      }
    });
  }

  return {
    push: (chunk: Buffer) => {
      if (failed) return;
      try {
        decoders[0].write(chunk);
      } catch {
        fail();
      }
    },
    end: () => {
      if (failed) return;
      return new Promise<void>((resolve) => {
        const last = decoders[decoders.length - 1];
        finishEnd = resolve;
        const settle = (): void => {
          failed = true;
          onParseError();
          resolve();
        };
        last.once("end", resolve);
        last.once("error", settle);
        try {
          decoders[0].end();
        } catch {
          settle();
        }
      });
    },
  };
}

/** One try of one call, before aggregation. */
interface TryObservation {
  provider: string | null;
  status: number | null;
  error: string | null;
  recovered: boolean;
  good: boolean;
  generationId: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: string | null;
  generationMs: number | null;
}

/** Tokens in for a good try: Messages sums both cache counts into `input_tokens`. */
function tokensInFor(call: CallState): number | null {
  switch (call.kind) {
    case "messages": {
      if (call.inputTokens === null && call.cacheReadInputTokens === null && call.cacheCreationInputTokens === null) return null;
      return (call.inputTokens ?? 0) + (call.cacheReadInputTokens ?? 0) + (call.cacheCreationInputTokens ?? 0);
    }
    case "responses":
      return call.inputTokens;
    case "chat":
      return call.promptTokens;
    default:
      return null;
  }
}

function tokensOutFor(call: CallState): number | null {
  switch (call.kind) {
    case "messages":
    case "responses":
      return call.outputTokens ?? call.completionTokens;
    case "chat":
      return call.completionTokens ?? call.outputTokens;
    default:
      return null;
  }
}

/** The tries of one call, or null when the agent program closed before the reply's last event. */
function providerUseTries(call: CallState): TryObservation[] | null {
  if (!call.answered) {
    // Only a failed connection to OpenRouter is a try. A request the agent program stopped first,
    // or one that is still open, counts nothing.
    if (!call.connectFailed) return null;
    return [{
      provider: null, status: null, error: null, recovered: false, good: false,
      generationId: null, tokensIn: null, tokensOut: null, costUsd: null, generationMs: null,
    }];
  }

  const attempts = call.routerMetadata?.attempts && call.routerMetadata.attempts.length > 0
    ? call.routerMetadata.attempts
    : null;
  const lastAttempt = attempts ? attempts[attempts.length - 1] : null;
  const lastProvider = lastAttempt ? lastAttempt.provider : (call.routerMetadata?.selected ?? null);

  let good: boolean;
  let lastStatus: number | null;
  if (call.httpStatus !== null && call.httpStatus >= 400) {
    good = false;
    lastStatus = call.httpStatus;
  } else if (call.errorSeen) {
    good = false;
    // The number in the error's code, else the last attempt's 4xx/5xx status, else none.
    lastStatus = call.errorCode ?? (lastAttempt?.status != null && lastAttempt.status >= 400 ? lastAttempt.status : null);
  } else if (call.terminalSeen) {
    good = true;
    lastStatus = 200;
  } else if (call.clientClosed && !call.upstreamEnded && !call.upstreamErrored) {
    // The agent program closed before the reply's last event; the request does not count.
    return null;
  } else if (call.upstreamEnded || call.upstreamErrored) {
    // The reply broke with no last event while the agent program still read; no status is known.
    good = false;
    lastStatus = null;
  } else {
    // Still open: nothing has settled yet.
    return null;
  }

  const tries: TryObservation[] = [];
  for (let index = 0; attempts && index < attempts.length - 1; index++) {
    tries.push({
      provider: attempts[index].provider,
      status: attempts[index].status,
      error: null,
      recovered: good,
      good: false,
      generationId: null,
      tokensIn: null,
      tokensOut: null,
      costUsd: null,
      generationMs: null,
    });
  }
  tries.push({
    provider: lastProvider,
    status: good ? 200 : lastStatus,
    error: good || call.errorMessage === null ? null : redactAndCap(call.errorMessage, PROVIDER_ERROR_MAX, redactionSecrets()),
    recovered: false,
    good,
    generationId: good ? null : call.generationId,
    tokensIn: good ? tokensInFor(call) : null,
    tokensOut: good ? tokensOutFor(call) : null,
    costUsd: call.costUsd,
    generationMs: good ? (call.routerMetadata?.generationTime ?? null) : null,
  });
  return tries;
}

interface ProviderUseAccumulator {
  provider: string | null;
  status: number | null;
  error: string | null;
  recovered: boolean;
  calls: number;
  generationId: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  cost: { value: bigint; scale: number } | null;
  costMissing: boolean;
  generationMs: number | null;
}

function addCount(current: number | null, value: number | null): number | null {
  if (value === null) return current;
  return (current ?? 0) + value;
}

function providerUseKey(
  provider: string | null,
  status: number | null,
  error: string | null,
  recovered: boolean,
): string {
  return `${provider ?? ""}\u0000${status ?? ""}\u0000${error ?? ""}\u0000${recovered}`;
}

/**
 * Groups one try into its row; after the row cap, a new error text is stored as null. A try that
 * would add a row past the invocation cap is skipped, so the stored list always validates.
 */
function accumulateProviderUse(
  rows: ProviderUseAccumulator[],
  index: Map<string, ProviderUseAccumulator>,
  observation: TryObservation,
): void {
  // A repeat of a known error text joins its own row, even after the row cap.
  let row = index.get(providerUseKey(observation.provider, observation.status, observation.error, observation.recovered));
  if (!row) {
    const error = observation.error !== null && rows.length >= PROVIDER_USE_ROWS_MAX ? null : observation.error;
    const key = providerUseKey(observation.provider, observation.status, error, observation.recovered);
    row = index.get(key);
    if (!row) {
      if (rows.length >= INVOCATION_PROVIDER_USE_MAX) return;
      row = {
        provider: observation.provider, status: observation.status, error, recovered: observation.recovered,
        calls: 0, generationId: null, tokensIn: null, tokensOut: null, cost: null, costMissing: false, generationMs: null,
      };
      index.set(key, row);
      rows.push(row);
    }
  }
  row.calls += 1;
  // Only a failed try carries a generation id, and the last one wins.
  if (observation.generationId !== null) row.generationId = observation.generationId;
  row.tokensIn = addCount(row.tokensIn, observation.tokensIn);
  row.tokensOut = addCount(row.tokensOut, observation.tokensOut);
  if (observation.costUsd === null) row.costMissing = true;
  else row.cost = addDecimal(row.cost, parseDecimal(observation.costUsd));
  row.generationMs = addCount(row.generationMs, observation.generationMs);
}

function addDecimal(
  current: { value: bigint; scale: number } | null,
  next: { value: bigint; scale: number } | null,
): { value: bigint; scale: number } | null {
  if (!next) return current;
  if (!current) return next;
  const scale = Math.max(current.scale, next.scale);
  return {
    value: current.value * 10n ** BigInt(scale - current.scale) + next.value * 10n ** BigInt(scale - next.scale),
    scale,
  };
}

function finishProviderUse(rows: readonly ProviderUseAccumulator[]): ProviderUseRow[] {
  return rows.map((row) => ({
    provider: row.provider,
    status: row.status,
    error: row.error,
    recovered: row.recovered,
    calls: row.calls,
    generationId: row.generationId,
    tokensIn: row.tokensIn,
    tokensOut: row.tokensOut,
    costUsd: row.cost === null || row.costMissing ? null : Number(formatDecimal(row.cost.value, row.cost.scale)),
    generationMs: row.generationMs,
  }));
}

export async function startOpenRouterMeter(options: StartOpenRouterMeterOptions = {}): Promise<OpenRouterMeter> {
  const upstream = new URL(options.upstream ?? DEFAULT_UPSTREAM);
  if (upstream.protocol !== "http:" && upstream.protocol !== "https:") {
    throw new Error("OpenRouter meter upstream must be http or https");
  }
  // Validate once before Node constructs upstream headers: a rejected value is simply not forwarded.
  const sessionId = options.sessionId !== undefined && validSessionId(options.sessionId) ? options.sessionId : null;
  // A missing map, or one whose only names are inherited, adds no saved settings. A request is then
  // buffered only for `dropToolResultErrors`.
  const addBody = options.addBody !== undefined && Object.keys(options.addBody).length > 0 ? options.addBody : null;
  const routerMetadata = options.routerMetadata === true;
  const dropToolResultErrors = options.dropToolResultErrors === true;
  const transport = upstream.protocol === "https:" ? https : http;
  // Node 24 agents honor HTTP(S)_PROXY and NO_PROXY for the real network hop.
  // This is separate from the model child's loopback NO_PROXY exemption.
  const agent = upstream.protocol === "https:"
    ? new https.Agent({ proxyEnv: process.env })
    : new http.Agent({ proxyEnv: process.env });
  const calls: CallState[] = [];
  const sockets = new Set<Socket>();
  const activeRequests = new Set<ClientRequest>();
  let closed = false;
  let refused = false;
  let firstRefusal: string | null = null;
  let lastUpstreamProblem: string | null = null;

  const logFailure = (): void => {
    if (closed) return;
    console.error(FIXED_ERROR_LOG);
  };

  const server = http.createServer((req, res) => {
    const kind = req.method === "POST" ? modelKind(requestPathname(req.url)) : null;
    const call: CallState = {
      generationId: null, costUsd: null, kind, counted: kind !== null, forwarded: false, answered: false,
      connectFailed: false,
      httpStatus: null, terminalSeen: false, clientClosed: false, upstreamEnded: false, upstreamErrored: false,
      errorSeen: false, errorMessage: null, errorCode: null, routerMetadata: null,
      inputTokens: null, cacheReadInputTokens: null, cacheCreationInputTokens: null,
      outputTokens: null, promptTokens: null, completionTokens: null,
    };
    // Reserve the entry on arrival, before any body is buffered, so calls() keeps request order.
    calls.push(call);
    // The forwarded request this call currently owns, so a client that goes away before an answer
    // can end it.
    let activeUpstream: ClientRequest | null = null;
    // A client that goes away before an answer leaves no try behind. Recording it here also keeps
    // the upstream error that follows the abort from being read as a connection failure.
    res.on("close", () => {
      if (call.answered) return;
      call.clientClosed = true;
      if (activeUpstream !== null && !activeUpstream.destroyed) activeUpstream.destroy();
    });
    let forwarded = false;
    let hasSavedBody = false;
    const dropIfUnforwarded = (): void => {
      if (forwarded) return;
      const index = calls.indexOf(call);
      if (index !== -1) calls.splice(index, 1);
    };
    // A request that closes before its forward starts never happened.
    req.once("close", dropIfUnforwarded);
    try {
      const headers = dropHopByHop(req.headers, "request");
      if (sessionId !== null && !Object.prototype.hasOwnProperty.call(req.headers, "x-session-id")) {
        headers["x-session-id"] = sessionId;
      }
      // A caller's own metadata header, whatever its value or case, is never replaced.
      if (routerMetadata && !Object.prototype.hasOwnProperty.call(req.headers, ROUTER_METADATA_HEADER)) {
        headers[ROUTER_METADATA_HEADER] = "enabled";
      }
      const target = requestTarget(req.url);

      const onUpstreamResponse = (proxyRes: IncomingMessage): void => {
        let clientGone = false;
        call.answered = true;
        proxyRes.on("error", () => {
          if (!clientGone) call.upstreamErrored = true;
          if (!clientGone) logFailure();
          if (!res.destroyed) res.destroy();
        });
        proxyRes.on("aborted", () => {
          if (!clientGone) call.upstreamErrored = true;
        });

        // OpenRouter carries the call id on this header for every API form. A body id found by
        // the existing rules wins because both readers overwrite this value when they find one.
        if (call.generationId === null) call.generationId = headerGenerationId(proxyRes.headers["x-generation-id"]);

        const responseHeaders = dropHopByHop(proxyRes.headers, "response");
        const status = proxyRes.statusCode ?? 502;
        call.httpStatus = status;
        if (hasSavedBody && status >= 400 && status <= 999) lastUpstreamProblem = `upstream.${status}`;
        try {
          if (proxyRes.statusMessage) res.writeHead(status, proxyRes.statusMessage, responseHeaders);
          else res.writeHead(status, responseHeaders);
          res.flushHeaders();
        } catch {
          clientGone = true;
          proxyRes.destroy();
          return;
        }

        const observer = observationFor(
          headerText(proxyRes.headers["content-type"]).toLowerCase(),
          headerText(proxyRes.headers["content-encoding"]).trim().toLowerCase(),
          call,
          logFailure,
        );
        let observerDone = false;
        const finishObserver = (): Promise<void> => {
          if (observerDone) return Promise.resolve();
          observerDone = true;
          try {
            return Promise.resolve(observer?.end()).catch(() => logFailure());
          } catch {
            logFailure();
            return Promise.resolve();
          }
        };
        proxyRes.on("data", (chunk: Buffer) => {
          let writable = true;
          try {
            writable = res.write(chunk);
          } catch {
            proxyRes.destroy();
            return;
          }
          try {
            observer?.push(chunk);
          } catch {
            logFailure();
          }
          if (!writable) {
            proxyRes.pause();
            res.once("drain", () => proxyRes.resume());
          }
        });
        proxyRes.on("end", () => {
          call.upstreamEnded = true;
          void finishObserver().finally(() => {
            try {
              res.end();
            } catch {
              // The client is gone; the upstream copy has still ended.
            }
          });
        });
        const clientLeft = (): void => {
          clientGone = true;
          call.clientClosed = true;
          if (!proxyRes.destroyed) proxyRes.destroy();
        };
        res.on("close", clientLeft);
        res.on("error", clientLeft);
      };

      const startUpstream = (outgoing: OutgoingHttpHeaders): ClientRequest => {
        const proxyReq = transport.request(
          {
            protocol: upstream.protocol,
            hostname: upstream.hostname,
            port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
            method: req.method ?? "GET",
            path: target,
            headers: outgoing,
            agent,
          },
          onUpstreamResponse,
        );
        forwarded = true;
        call.forwarded = true;
        activeUpstream = proxyReq;
        activeRequests.add(proxyReq);
        proxyReq.on("close", () => activeRequests.delete(proxyReq));
        proxyReq.on("error", () => {
          // The connection to OpenRouter failed before any answer while the client still read.
          if (!call.answered && !call.clientClosed && !res.destroyed) call.connectFailed = true;
          if (!closed && !res.destroyed) logFailure();
          if (res.headersSent) res.destroy();
          else {
            // A client that closed first destroyed this request; that is not a connection failure.
            if (hasSavedBody && !call.clientClosed) lastUpstreamProblem = "upstream.502";
            res.writeHead(502, { "content-type": "text/plain" });
            res.end("Bad gateway");
          }
        });
        return proxyReq;
      };

      const method = req.method ?? "GET";
      // addBody applies only to a POST whose pathname, without its query, is a model path; the
      // tool-result removal applies only to one that ends in /messages. Everything else streams
      // through untouched, exactly as it arrived. Without saved settings a body that cannot be read
      // (encoded) also streams, because it is never refused.
      const pathname = requestPathname(req.url);
      const buffersBody =
        method === "POST" &&
        (addBody !== null
          ? isModelPath(pathname)
          : dropToolResultErrors &&
            pathname.endsWith("/messages") &&
            !Object.prototype.hasOwnProperty.call(req.headers, "content-encoding"));
      if (!buffersBody) {
        const proxyReq = startUpstream(headers);
        const clientGone = (): void => {
          if (!call.answered) call.clientClosed = true;
          proxyReq.destroy();
        };
        req.on("error", clientGone);
        req.on("aborted", clientGone);
        req.pipe(proxyReq);
        return;
      }

      // Buffer up to the cap so the body and its model can be read. The body is never retained
      // past this request.
      const chunks: Buffer[] = [];
      let buffered = 0;
      // True until this request is forwarded or answered; later body events are then ignored.
      let buffering = true;
      let proxyReq: ClientRequest | null = null;

      const respond = (status: number, contentType: string, message: string): void => {
        if (res.writableEnded) return;
        if (!res.headersSent) res.writeHead(status, { "content-type": contentType });
        res.end(message);
      };
      // A buffered request that cannot take the saved settings is not forwarded at all.
      const refuse = (reason: string): void => {
        refused = true;
        firstRefusal ??= `refused.${reason}`;
        buffering = false;
        chunks.length = 0;
        buffered = 0;
        dropIfUnforwarded();
        respond(400, "application/json", REFUSAL_BODY);
        req.resume();
      };
      // Listener throws run outside the handler's try/catch; answer as the forwarding failure path.
      const failBuffered = (): void => {
        buffering = false;
        chunks.length = 0;
        buffered = 0;
        dropIfUnforwarded();
        logFailure();
        if (hasSavedBody) lastUpstreamProblem = "upstream.502";
        respond(502, "text/plain", "Bad gateway");
        req.resume();
      };

      req.on("error", () => {
        chunks.length = 0;
        buffered = 0;
        if (!call.answered) call.clientClosed = true;
        proxyReq?.destroy();
      });
      req.on("aborted", () => {
        chunks.length = 0;
        buffered = 0;
        if (!call.answered) call.clientClosed = true;
        proxyReq?.destroy();
      });

      if (Object.prototype.hasOwnProperty.call(req.headers, "content-encoding")) {
        refuse("content_encoding");
        return;
      }

      // Sends the buffered bytes, then the rest of the body, with the headers as they arrived.
      const startPassing = (chunk: Buffer): void => {
        buffering = false;
        const upstreamRequest = startUpstream(headers);
        proxyReq = upstreamRequest;
        for (const held of chunks) upstreamRequest.write(held);
        upstreamRequest.write(chunk);
        chunks.length = 0;
        buffered = 0;
        req.on("error", () => upstreamRequest.destroy());
        req.on("aborted", () => upstreamRequest.destroy());
        req.pipe(upstreamRequest);
      };

      req.on("data", (chunk: Buffer) => {
        if (!buffering) return;
        try {
          if (buffered + chunk.length > MAX_JSON_COPY_BYTES) {
            if (addBody === null) {
              req.pause();
              req.removeAllListeners("data");
              startPassing(chunk);
              return;
            }
            refuse("too_large");
            return;
          }
          chunks.push(chunk);
          buffered += chunk.length;
        } catch {
          failBuffered();
        }
      });

      req.on("end", () => {
        if (!buffering) return;
        try {
          const original = buffered > 0 ? Buffer.concat(chunks, buffered) : Buffer.alloc(0);
          chunks.length = 0;
          buffered = 0;
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(original.toString("utf8"));
          } catch {
            parsed = null;
          }
          const record = asRecord(parsed);
          if (!record && addBody !== null) {
            refuse("not_json_object");
            return;
          }
          // The removal never decides the outcome: a failure sends the original bytes.
          let source = original;
          if (record && dropToolResultErrors && pathname.endsWith("/messages")) {
            try {
              if (deleteToolResultErrors(record)) source = Buffer.from(JSON.stringify(record), "utf8");
            } catch {
              source = original;
            }
          }
          // An own key only: a name inherited from the map's prototype is not a listed model.
          const model = record?.model;
          const entry =
            record && addBody !== null && typeof model === "string" && hasOwn(addBody, model)
              ? asRecord(addBody[model])
              : null;
          hasSavedBody = entry !== null;
          const rewritten = record && entry !== null ? spliceAddedKeys(source, record, entry) : null;
          // Every buffered forward carries the exact length of the bytes it sends, changed or not,
          // because the meter dropped any transfer-encoding.
          const outgoing: OutgoingHttpHeaders = {
            ...headers,
            "content-length": String((rewritten ?? source).length),
          };
          buffering = false;
          const upstreamRequest = startUpstream(outgoing);
          proxyReq = upstreamRequest;
          req.on("error", () => {
            if (!call.answered) call.clientClosed = true;
            upstreamRequest.destroy();
          });
          req.on("aborted", () => {
            if (!call.answered) call.clientClosed = true;
            upstreamRequest.destroy();
          });
          upstreamRequest.end(rewritten ?? source);
        } catch {
          failBuffered();
        }
      });
    } catch {
      dropIfUnforwarded();
      logFailure();
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
      }
      res.end("Bad gateway");
    }
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("clientError", (_error, socket) => {
    logFailure();
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (): void => {
      server.off("listening", onListening);
      reject(new Error("OpenRouter meter could not listen on loopback"));
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  server.on("error", logFailure);
  const address = server.address() as AddressInfo;
  let closing: Promise<void> | null = null;

  return {
    baseUrl: `http://127.0.0.1:${address.port}/api/v1`,
    refused: () => refused,
    settingsProblem: () => firstRefusal ?? lastUpstreamProblem,
    // A reply OpenRouter refused (status 400 or more) leaves no entry, so it cannot hide a good call's cost.
    calls: () => calls
      .filter((call) => !(call.httpStatus !== null && call.httpStatus >= 400))
      .map((call) => ({ generationId: call.generationId, costUsd: call.costUsd })),
    providerUse: () => {
      const rows: ProviderUseAccumulator[] = [];
      const index = new Map<string, ProviderUseAccumulator>();
      for (const call of calls) {
        if (!call.counted || !call.forwarded) continue;
        try {
          for (const observation of providerUseTries(call) ?? []) accumulateProviderUse(rows, index, observation);
        } catch {
          // A fault in this reading never stops or changes a call.
        }
      }
      return finishProviderUse(rows);
    },
    close: () => {
      if (closing) return closing;
      closing = new Promise<void>((resolve) => {
        closed = true;
        agent.destroy();
        for (const request of activeRequests) request.destroy();
        server.close(() => resolve());
        server.closeIdleConnections();
        server.closeAllConnections();
        for (const socket of sockets) socket.destroy();
      });
      return closing;
    },
  };
}

/**
 * Exact decimal sum of the meter's per-call costs, converted to a number only at this boundary. The
 * meter emits plain non-negative decimal text (e.g. `0.00000015`), so no exponent handling is needed.
 * Zero calls, or any call without a readable cost, yields null — never 0.
 */
export function meteredCostUsd(calls: readonly OpenRouterMeterCall[]): number | null {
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

/** Added to a model child's proxy bypass while a meter is active, so meter traffic never reaches a proxy. */
const METER_NO_PROXY_HOST = "127.0.0.1";

/**
 * Adds `127.0.0.1` to a model child's `NO_PROXY`/`no_proxy` while a meter is active. `HTTP(S)_PROXY`
 * reaches the model child, so without this the loopback meter traffic would be sent to the proxy.
 * Existing entries are kept; the value is only rewritten when the host is missing.
 */
export function withMeterNoProxy(env: Record<string, string>): Record<string, string> {
  const add = (value: string | undefined): string => {
    const tokens = (value ?? "").split(",").map((token) => token.trim()).filter(Boolean);
    return tokens.includes(METER_NO_PROXY_HOST) ? tokens.join(",") : [...tokens, METER_NO_PROXY_HOST].join(",");
  };
  // Always cover both spellings so the child's proxy stack cannot pick the unpatched one.
  return { ...env, NO_PROXY: add(env.NO_PROXY), no_proxy: add(env.no_proxy) };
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
