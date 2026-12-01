import http from "node:http";
import https from "node:https";
import type { ClientRequest, IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Transform } from "node:stream";
import zlib from "node:zlib";

/**
 * A loopback Responses-API meter for OpenRouter calls. It forwards every request byte for byte to
 * the fixed OpenRouter endpoint and reads `usage.cost` and the generation id from a transient copy
 * of the reply. The account key travels in `Authorization`; no header value, request body or reply
 * body is ever logged or retained after parsing.
 */

export interface OpenRouterMeterCall {
  generationId: string | null;
  costUsd: string | null;
}

export interface StartOpenRouterMeterOptions {
  /**
   * Test-only origin override for the fixed OpenRouter destination. Only the origin is used; the
   * meter always forwards the request target it received, and never derives this from Host.
   */
  upstream?: string;
}

export interface OpenRouterMeter {
  /** `http://127.0.0.1:<port>/api/v1`: the port is chosen by the OS. */
  baseUrl: string;
  /** One entry per forwarded call, in request order. */
  calls(): OpenRouterMeterCall[];
  /** Stops listening and ends open connections. */
  close(): Promise<void>;
}

const DEFAULT_UPSTREAM = "https://openrouter.ai/api/v1";
const FIXED_ERROR_LOG = "[openrouter-meter] forwarding or parsing failed";
/** Keys, ids and decimal costs are short; cap a retained string or number token so a large reply cannot pin memory. */
const MAX_RETAINED_TOKEN_CHARS = 1024;

const GENERATION_ID = /^gen-[0-9A-Za-z-]+$/;
const DECIMAL_TEXT = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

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

interface EventMetadata {
  type: string | null;
  hasId: boolean;
  /** SSE latches the generation id on the first event whose response envelope carries an id key. */
  hasResponseId: boolean;
  id: string | null;
  hasCost: boolean;
  costUsd: string | null;
}

type ParsedEvent = { ok: true; metadata: EventMetadata | null } | { ok: false };

interface Observer {
  push(chunk: Buffer): void;
  end(): void | Promise<void>;
}

type JsonRole = "root" | "response" | "rootUsage" | "responseUsage" | "id" | "cost" | "other";

interface JsonObjectFrame {
  type: "object";
  role: JsonRole;
  state: "keyOrEnd" | "key" | "colon" | "value" | "commaOrEnd";
  key: string | null;
}

interface JsonArrayFrame {
  type: "array";
  role: "other";
  state: "valueOrEnd" | "value" | "commaOrEnd";
}

type JsonFrame = JsonObjectFrame | JsonArrayFrame;

type JsonToken = { kind: "string"; value: string | null } | { kind: "atom"; raw: string | null };

type AtomValidation =
  | { kind: "literal"; target: string; index: number }
  | { kind: "number"; state: AtomNumberState };

type AtomNumberState =
  | "minus"
  | "zero"
  | "integer"
  | "dot"
  | "fraction"
  | "exponent"
  | "exponentSign"
  | "exponentDigits";

function startAtom(char: string): AtomValidation | null {
  if (char === "t") return { kind: "literal", target: "true", index: 1 };
  if (char === "f") return { kind: "literal", target: "false", index: 1 };
  if (char === "n") return { kind: "literal", target: "null", index: 1 };
  if (char === "-") return { kind: "number", state: "minus" };
  if (char === "0") return { kind: "number", state: "zero" };
  if (char >= "1" && char <= "9") return { kind: "number", state: "integer" };
  return null;
}

function advanceAtom(atom: AtomValidation, char: string): boolean {
  if (atom.kind === "literal") {
    if (char !== atom.target[atom.index]) return false;
    atom.index++;
    return true;
  }
  const digit = char >= "0" && char <= "9";
  switch (atom.state) {
    case "minus":
      if (char === "0") atom.state = "zero";
      else if (digit) atom.state = "integer";
      else return false;
      return true;
    case "zero":
      if (char === ".") atom.state = "dot";
      else if (char === "e" || char === "E") atom.state = "exponent";
      else return false;
      return true;
    case "integer":
      if (digit) return true;
      if (char === ".") atom.state = "dot";
      else if (char === "e" || char === "E") atom.state = "exponent";
      else return false;
      return true;
    case "dot":
      if (!digit) return false;
      atom.state = "fraction";
      return true;
    case "fraction":
      if (digit) return true;
      if (char === "e" || char === "E") atom.state = "exponent";
      else return false;
      return true;
    case "exponent":
      if (char === "+" || char === "-") atom.state = "exponentSign";
      else if (digit) atom.state = "exponentDigits";
      else return false;
      return true;
    case "exponentSign":
      if (!digit) return false;
      atom.state = "exponentDigits";
      return true;
    case "exponentDigits":
      return digit;
  }
}

function atomComplete(atom: AtomValidation): boolean {
  if (atom.kind === "literal") return atom.index === atom.target.length;
  return (
    atom.state === "zero" || atom.state === "integer" || atom.state === "fraction" || atom.state === "exponentDigits"
  );
}

function isJsonWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

const asRecord = (value: unknown): JsonRecord | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;

const hasOwn = (record: JsonRecord, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

const headerText = (value: string | string[] | undefined): string =>
  Array.isArray(value) ? value.join(",") : (value ?? "");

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

function decimalSource(key: string, value: unknown, context: unknown): string | null {
  if (key !== "cost") return null;
  if (typeof value === "string" && DECIMAL_TEXT.test(value)) return value;
  const source = asRecord(context)?.source;
  // Without the parser's source text a number has already been rounded through a double; record null.
  if (typeof source === "string" && DECIMAL_TEXT.test(source)) return source;
  return null;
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
  return { ok: true, metadata: { type, hasId, hasResponseId, id, hasCost, costUsd } };
}

class SseObserver implements Observer {
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private dataLines: string[] = [];
  private eventName = "";
  private idSeen = false;

  constructor(
    private readonly state: OpenRouterMeterCall,
    private readonly onParseError: () => void,
  ) {}

  push(chunk: Buffer): void {
    this.feed(this.decoder.decode(chunk, { stream: true }), false);
  }

  end(): void {
    this.feed(this.decoder.decode(), true);
  }

  private feed(text: string, final: boolean): void {
    this.buffer += text;
    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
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
    if (field === "data") this.dataLines.push(value);
    else if (field === "event") this.eventName = value;
  }

  private dispatch(): void {
    const name = this.eventName;
    const data = this.dataLines.join("\n");
    this.dataLines = [];
    this.eventName = "";
    if (data.length === 0 || data.trim() === "[DONE]") return;

    const parsed = parseEventJson(data, name, false);
    if (!parsed.ok) {
      this.onParseError();
      return;
    }
    const metadata = parsed.metadata;
    if (!metadata) return;
    if (!this.idSeen && metadata.hasResponseId) {
      this.idSeen = true;
      if (metadata.id !== null && GENERATION_ID.test(metadata.id)) {
        this.state.generationId = metadata.id;
      }
    }
    if (metadata.type !== null && TERMINAL_SSE_EVENTS.has(metadata.type) && metadata.hasCost) {
      // The last terminal event that carries a cost decides, even when that text is unreadable.
      this.state.costUsd = metadata.costUsd;
    }
  }
}

class JsonObserver implements Observer {
  private readonly decoder = new TextDecoder();
  private readonly frames: JsonFrame[] = [];
  private mode: "normal" | "string" | "escape" | "unicode" | "token" = "normal";
  private token = "";
  private tokenTruncated = false;
  private atom: AtomValidation | null = null;
  private stringValue = "";
  private stringTruncated = false;
  private unicodeHex = "";
  private started = false;
  private complete = false;
  private failed = false;
  private rootId: string | null = null;
  private responseId: string | null = null;
  private rootCost: string | null = null;
  private responseCost: string | null = null;

  constructor(
    private readonly state: OpenRouterMeterCall,
    private readonly onParseError: () => void,
  ) {}

  push(chunk: Buffer): void {
    if (this.failed) return;
    this.feed(this.decoder.decode(chunk, { stream: true }));
  }

  end(): void {
    if (this.failed) return;
    this.feed(this.decoder.decode());
    if (this.mode === "token") this.finishToken();
    if (this.failed) return;
    if (this.started && this.complete) return this.publish();
    if (this.mode === "string" || this.mode === "escape" || this.mode === "unicode") return this.fail();
    if (this.started && !this.complete) return this.fail();
  }

  private publish(): void {
    const generationId = this.responseId ?? this.rootId;
    if (generationId !== null && GENERATION_ID.test(generationId)) {
      this.state.generationId = generationId;
    }
    const costUsd = this.responseCost ?? this.rootCost;
    if (costUsd !== null) this.state.costUsd = costUsd;
  }

  private feed(text: string): void {
    let index = 0;
    while (index < text.length && !this.failed) {
      if (this.consume(text[index])) index++;
    }
  }

  /** Returns false when the current character starts a new token and must be consumed again. */
  private consume(char: string): boolean {
    if (this.mode === "string") {
      this.consumeString(char);
      return true;
    }
    if (this.mode === "escape") {
      this.consumeEscape(char);
      return true;
    }
    if (this.mode === "unicode") {
      this.consumeUnicode(char);
      return true;
    }
    if (this.mode === "token") {
      if (isTokenDelimiter(char)) {
        this.finishToken();
        return false;
      }
      this.extendToken(char);
      return true;
    }

    if (isJsonWhitespace(char)) return true;
    this.started = true;
    switch (char) {
      case "{":
        this.startValue("object");
        return true;
      case "[":
        this.startValue("array");
        return true;
      case "}":
        this.closeObject();
        return true;
      case "]":
        this.closeArray();
        return true;
      case ":":
        this.colon();
        return true;
      case ",":
        this.comma();
        return true;
      case '"':
        this.mode = "string";
        this.stringValue = "";
        this.stringTruncated = false;
        return true;
      default:
        if (char === "-" || (char >= "0" && char <= "9") || char === "t" || char === "f" || char === "n") {
          this.startToken(char);
          return true;
        }
        this.fail();
        return true;
    }
  }

  private consumeString(char: string): void {
    if (char === "\\") {
      this.mode = "escape";
      return;
    }
    if (char === '"') {
      const value = this.stringTruncated ? null : this.stringValue;
      this.mode = "normal";
      this.stringValue = "";
      this.stringTruncated = false;
      this.acceptString(value);
      return;
    }
    if (char.charCodeAt(0) < 0x20) {
      this.fail();
      return;
    }
    this.appendString(char);
  }

  private consumeEscape(char: string): void {
    const escapes: Record<string, string> = {
      '"': '"',
      "\\": "\\",
      "/": "/",
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
    };
    if (char === "u") {
      this.mode = "unicode";
      this.unicodeHex = "";
      return;
    }
    const decoded = escapes[char];
    if (decoded === undefined) {
      this.fail();
      return;
    }
    this.appendString(decoded);
    this.mode = "string";
  }

  private consumeUnicode(char: string): void {
    if (!/[0-9A-Fa-f]/.test(char)) {
      this.fail();
      return;
    }
    this.unicodeHex += char;
    if (this.unicodeHex.length < 4) return;
    this.appendString(String.fromCharCode(Number.parseInt(this.unicodeHex, 16)));
    this.unicodeHex = "";
    this.mode = "string";
  }

  private appendString(text: string): void {
    if (this.stringTruncated) return;
    if (this.stringValue.length + text.length > MAX_RETAINED_TOKEN_CHARS) {
      this.stringTruncated = true;
      this.stringValue = "";
      return;
    }
    this.stringValue += text;
  }

  private appendToken(char: string): void {
    if (this.tokenTruncated) return;
    if (this.token.length + 1 > MAX_RETAINED_TOKEN_CHARS) {
      this.tokenTruncated = true;
      this.token = "";
      return;
    }
    this.token += char;
  }

  private startToken(char: string): void {
    const atom = startAtom(char);
    if (!atom) {
      this.fail();
      return;
    }
    this.mode = "token";
    this.token = "";
    this.tokenTruncated = false;
    this.atom = atom;
    this.appendToken(char);
  }

  private extendToken(char: string): void {
    if (!this.atom || !advanceAtom(this.atom, char)) {
      this.fail();
      return;
    }
    this.appendToken(char);
  }

  private finishToken(): void {
    const valid = this.atom !== null && atomComplete(this.atom);
    const raw = this.tokenTruncated ? null : this.token;
    this.mode = "normal";
    this.token = "";
    this.tokenTruncated = false;
    this.atom = null;
    if (!valid) return this.fail();
    this.acceptAtom(raw);
  }

  private acceptString(value: string | null): void {
    const top = this.frames.at(-1);
    if (top?.type === "object" && (top.state === "keyOrEnd" || top.state === "key")) {
      top.key = value;
      top.state = "colon";
      return;
    }
    this.acceptScalar({ kind: "string", value });
  }

  private acceptAtom(raw: string | null): void {
    this.acceptScalar({ kind: "atom", raw });
  }

  private acceptScalar(token: JsonToken): void {
    const top = this.frames.at(-1);
    if (!top) {
      if (!this.started || this.complete) return this.fail();
      this.complete = true;
      return;
    }

    let role: JsonRole = "other";
    if (top.type === "object") {
      if (top.state !== "value") return this.fail();
      role = childRole(top.role, top.key);
      top.state = "commaOrEnd";
    } else {
      if (top.state !== "valueOrEnd" && top.state !== "value") return this.fail();
      top.state = "commaOrEnd";
    }

    if (role === "id") {
      const value = token.kind === "string" ? token.value : null;
      if (top.type === "object" && top.role === "response") this.responseId = value;
      else this.rootId = value;
    } else if (role === "cost") {
      const value = token.kind === "string" ? token.value : token.raw;
      const costUsd = value !== null && DECIMAL_TEXT.test(value) ? value : null;
      if (top.type === "object" && top.role === "responseUsage") this.responseCost = costUsd;
      else this.rootCost = costUsd;
    }
  }

  private startValue(kind: "object" | "array"): void {
    const top = this.frames.at(-1);
    if (!top) {
      if (!this.started || this.complete) return this.fail();
      this.frames.push(
        kind === "object"
          ? { type: "object", role: "root", state: "keyOrEnd", key: null }
          : { type: "array", role: "other", state: "valueOrEnd" },
      );
      return;
    }

    let role: JsonRole = "other";
    if (top.type === "object") {
      if (top.state !== "value") return this.fail();
      role = childRole(top.role, top.key);
      top.state = "commaOrEnd";
    } else {
      if (top.state !== "valueOrEnd" && top.state !== "value") return this.fail();
      top.state = "commaOrEnd";
    }
    this.frames.push(
      kind === "object"
        ? { type: "object", role, state: "keyOrEnd", key: null }
        : { type: "array", role: "other", state: "valueOrEnd" },
    );
  }

  private colon(): void {
    const top = this.frames.at(-1);
    if (top?.type !== "object" || top.state !== "colon") return this.fail();
    top.state = "value";
  }

  private comma(): void {
    const top = this.frames.at(-1);
    if (top?.type === "object" && top.state === "commaOrEnd") top.state = "key";
    else if (top?.type === "array" && top.state === "commaOrEnd") top.state = "value";
    else this.fail();
  }

  private closeObject(): void {
    const top = this.frames.at(-1);
    if (top?.type !== "object" || (top.state !== "keyOrEnd" && top.state !== "commaOrEnd")) return this.fail();
    this.frames.pop();
    if (this.frames.length === 0) this.complete = true;
  }

  private closeArray(): void {
    const top = this.frames.at(-1);
    if (top?.type !== "array" || (top.state !== "valueOrEnd" && top.state !== "commaOrEnd")) return this.fail();
    this.frames.pop();
    if (this.frames.length === 0) this.complete = true;
  }

  private fail(): void {
    if (this.failed) return;
    this.failed = true;
    this.frames.length = 0;
    this.rootId = null;
    this.responseId = null;
    this.rootCost = null;
    this.responseCost = null;
    this.onParseError();
  }
}

function childRole(parent: JsonRole, key: string | null): JsonRole {
  if (parent === "root" && key === "response") return "response";
  if (parent === "root" && key === "usage") return "rootUsage";
  if (parent === "response" && key === "usage") return "responseUsage";
  if ((parent === "root" || parent === "response") && key === "id") return "id";
  if ((parent === "rootUsage" || parent === "responseUsage") && key === "cost") return "cost";
  return "other";
}

function isTokenDelimiter(char: string): boolean {
  return isJsonWhitespace(char) || char === "," || char === "}" || char === "]";
}

function observerForContentType(
  contentType: string,
  state: OpenRouterMeterCall,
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
  state: OpenRouterMeterCall,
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

export async function startOpenRouterMeter(options: StartOpenRouterMeterOptions = {}): Promise<OpenRouterMeter> {
  const upstream = new URL(options.upstream ?? DEFAULT_UPSTREAM);
  if (upstream.protocol !== "http:" && upstream.protocol !== "https:") {
    throw new Error("OpenRouter meter upstream must be http or https");
  }
  const transport = upstream.protocol === "https:" ? https : http;
  const calls: OpenRouterMeterCall[] = [];
  const sockets = new Set<Socket>();
  const activeRequests = new Set<ClientRequest>();
  let closed = false;

  const logFailure = (): void => {
    if (closed) return;
    console.error(FIXED_ERROR_LOG);
  };

  const server = http.createServer((req, res) => {
    try {
      const call: OpenRouterMeterCall = { generationId: null, costUsd: null };
      const headers = dropHopByHop(req.headers, "request");
      const proxyReq = transport.request(
        {
          protocol: upstream.protocol,
          hostname: upstream.hostname,
          port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
          method: req.method ?? "GET",
          path: requestTarget(req.url),
          headers,
        },
        (proxyRes) => {
          let clientGone = false;
          proxyRes.on("error", () => {
            if (!clientGone) logFailure();
            if (!res.destroyed) res.destroy();
          });

          const responseHeaders = dropHopByHop(proxyRes.headers, "response");
          const status = proxyRes.statusCode ?? 502;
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
            void finishObserver().finally(() => {
              try {
                res.end();
              } catch {
                // The client is gone; the upstream copy has still ended.
              }
            });
          });
          res.on("close", () => {
            clientGone = true;
            if (!proxyRes.destroyed) proxyRes.destroy();
          });
          res.on("error", () => {
            clientGone = true;
            if (!proxyRes.destroyed) proxyRes.destroy();
          });
        },
      );
      calls.push(call);
      activeRequests.add(proxyReq);
      proxyReq.on("close", () => activeRequests.delete(proxyReq));
      proxyReq.on("error", () => {
        if (!closed && !res.destroyed) logFailure();
        if (res.headersSent) res.destroy();
        else {
          res.writeHead(502, { "content-type": "text/plain" });
          res.end("Bad gateway");
        }
      });
      req.on("error", () => proxyReq.destroy());
      req.on("aborted", () => proxyReq.destroy());
      req.pipe(proxyReq);
    } catch {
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
    calls: () => calls.map((call) => ({ ...call })),
    close: () => {
      if (closing) return closing;
      closing = new Promise<void>((resolve) => {
        closed = true;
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
