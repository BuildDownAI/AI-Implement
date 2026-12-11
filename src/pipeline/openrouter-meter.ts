import http from "node:http";
import https from "node:https";
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Transform } from "node:stream";
import zlib from "node:zlib";

/**
 * A loopback meter for OpenRouter calls, shared by every harness. It forwards each request body byte
 * for byte to the fixed OpenRouter endpoint, adding only the optional sticky-routing header when the
 * caller sent none. When a provider map is configured, a POST to a messages or chat-completions
 * endpoint whose JSON body names a listed model and has no `provider` key gets that one key
 * appended while every other byte of the body is kept, including a number JSON cannot round-trip;
 * every other request body is forwarded unchanged. It reads cost and the generation id
 * from a transient copy of the reply, using rules that do not depend on the API form. The account
 * key travels in `Authorization`; no header value, request body or reply body is ever logged or
 * retained after parsing.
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
  /**
   * Run-scoped sticky-routing id added as `x-session-id` to a forwarded request that lacks one. An
   * invalid value is ignored so it can never turn successful calls into forwarding failures.
   */
  sessionId?: string;
  /**
   * Model id to provider endpoint slugs. When the map is nonempty, a POST to `/messages` or
   * `/chat/completions` whose JSON object body names a listed model and has no `provider` key gets
   * `{ only: slugs, sort: "price", allow_fallbacks: false }` appended as the last key, with every
   * other byte of the body preserved. Every other request body passes through unchanged.
   */
  providers?: Readonly<Record<string, readonly string[]>>;
}

export interface OpenRouterMeter {
  /** `http://127.0.0.1:<port>/api/v1`: the port is chosen by the OS. */
  baseUrl: string;
  /**
   * One entry per forwarded call, in the order the requests arrived. A request that never begins
   * forwarding is dropped when it closes, so an aborted upload does not distort the list.
   */
  calls(): OpenRouterMeterCall[];
  /** Stops listening and ends open connections. */
  close(): Promise<void>;
}

const DEFAULT_UPSTREAM = "https://openrouter.ai/api/v1";
const FIXED_ERROR_LOG = "[openrouter-meter] forwarding or parsing failed";
/** Cap the transient JSON copy so a large reply cannot pin memory; forwarding is unaffected. */
const MAX_JSON_COPY_BYTES = 16 * 1024 * 1024;

const GENERATION_ID = /^gen-[0-9A-Za-z-]+$/;
const SESSION_ID_MAX_LENGTH = 256;
const DECIMAL_TEXT = /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
/** Guard only exponent-driven zero insertion; literal precision is already bounded by the reply copy. */
const MAX_EXPONENT_ZEROS = 1_000_000;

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
  /** True when the event object carries a `response` envelope; the root-cost rule excludes those. */
  hasResponseEnvelope: boolean;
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

/** The target's pathname with any query string removed, which is what provider routing matches on. */
function requestPathname(rawUrl: string | undefined): string {
  const target = requestTarget(rawUrl);
  const query = target.indexOf("?");
  return query === -1 ? target : target.slice(0, query);
}

/** OpenRouter accepts provider routing on Chat Completions and on the Messages API only. */
function acceptsProviderRouting(pathname: string): boolean {
  return pathname.endsWith("/messages") || pathname.endsWith("/chat/completions");
}

/** Provider routing that pins a mapped model to the listed endpoints, cheapest first. */
const PROVIDER_ROUTING = { sort: "price", allow_fallbacks: false } as const;

/** The four whitespace bytes JSON permits between tokens. */
const isJsonWhitespace = (byte: number): boolean =>
  byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;

/**
 * Returns the rewritten body for a JSON object that names a mapped model and has no `provider` key,
 * or null when the body must be forwarded unchanged. Parsing only decides eligibility: the new
 * property is inserted into the original bytes, so every existing value keeps its exact text (a
 * large integer, an overflowing exponent, or a duplicate key would otherwise be reserialized).
 */
function withProviderRouting(
  body: Buffer,
  providers: Readonly<Record<string, readonly string[]>>,
): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (!record) return null;
  if (hasOwn(record, "provider")) return null;
  const model = record.model;
  // An own key only: a name inherited from the map's prototype is not a listed model.
  if (typeof model !== "string" || !hasOwn(providers, model)) return null;

  // The last non-whitespace byte of a parsed object body is its closing brace.
  let close = body.length - 1;
  while (close >= 0 && isJsonWhitespace(body[close])) close--;
  if (close < 0 || body[close] !== 0x7d) return null;
  const separator = Object.keys(record).length > 0 ? "," : "";
  const property = `${separator}"provider":${JSON.stringify({ only: providers[model], ...PROVIDER_ROUTING })}`;
  return Buffer.concat([body.subarray(0, close), Buffer.from(property, "utf8"), body.subarray(close)]);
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
  return { ok: true, metadata: { type, hasResponseEnvelope: response !== null, hasId, hasResponseId, id, hasCost, costUsd } };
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
    private readonly state: OpenRouterMeterCall,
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
    private readonly state: OpenRouterMeterCall,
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
    if (metadata.id !== null && GENERATION_ID.test(metadata.id)) this.state.generationId = metadata.id;
    if (metadata.costUsd !== null) this.state.costUsd = metadata.costUsd;
  }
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
  // Validate once before Node constructs upstream headers: a rejected value is simply not forwarded.
  const sessionId = options.sessionId !== undefined && validSessionId(options.sessionId) ? options.sessionId : null;
  // A missing or empty map rewrites nothing; an inherited name is not an own key and does not count.
  const providers =
    options.providers !== undefined && Object.keys(options.providers).length > 0 ? options.providers : null;
  const transport = upstream.protocol === "https:" ? https : http;
  // Node 24 agents honor HTTP(S)_PROXY and NO_PROXY for the real network hop.
  // This is separate from the model child's loopback NO_PROXY exemption.
  const agent = upstream.protocol === "https:"
    ? new https.Agent({ proxyEnv: process.env })
    : new http.Agent({ proxyEnv: process.env });
  const calls: OpenRouterMeterCall[] = [];
  const sockets = new Set<Socket>();
  const activeRequests = new Set<ClientRequest>();
  let closed = false;

  const logFailure = (): void => {
    if (closed) return;
    console.error(FIXED_ERROR_LOG);
  };

  const server = http.createServer((req, res) => {
    const call: OpenRouterMeterCall = { generationId: null, costUsd: null };
    // Register on arrival, before any body buffering, so calls() keeps request order even when an
    // earlier eligible body is still uploading while a later request starts and finishes forwarding.
    calls.push(call);
    let forwarded = false;
    const dropIfUnforwarded = (): void => {
      if (forwarded) return;
      const index = calls.indexOf(call);
      if (index !== -1) calls.splice(index, 1);
    };
    req.once("close", dropIfUnforwarded);
    try {
      const headers = dropHopByHop(req.headers, "request");
      if (sessionId !== null && !Object.prototype.hasOwnProperty.call(req.headers, "x-session-id")) {
        headers["x-session-id"] = sessionId;
      }
      const target = requestTarget(req.url);

      const onUpstreamResponse = (proxyRes: IncomingMessage): void => {
        let clientGone = false;
        proxyRes.on("error", () => {
          if (!clientGone) logFailure();
          if (!res.destroyed) res.destroy();
        });

        // OpenRouter carries the call id on this header for every API form. A body id found by
        // the existing rules wins because both readers overwrite this value when they find one.
        if (call.generationId === null) call.generationId = headerGenerationId(proxyRes.headers["x-generation-id"]);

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
        return proxyReq;
      };

      // A provider list is only considered for a POST body the map can act on. Every other request
      // streams straight through, exactly as it arrived.
      if (
        providers === null ||
        (req.method ?? "GET") !== "POST" ||
        Object.prototype.hasOwnProperty.call(req.headers, "content-encoding") ||
        !acceptsProviderRouting(requestPathname(req.url))
      ) {
        const proxyReq = startUpstream(headers);
        req.on("error", () => proxyReq.destroy());
        req.on("aborted", () => proxyReq.destroy());
        req.pipe(proxyReq);
        return;
      }

      // Buffer up to the cap so the model can be read. A larger body streams through with the bytes
      // already buffered replayed first. The body is never retained past this request.
      const chunks: Buffer[] = [];
      let buffered = 0;
      let committed = false;
      let proxyReq: ClientRequest | null = null;

      const commitStreaming = (extra?: Buffer): void => {
        if (committed) return;
        committed = true;
        // This runs from a socket listener, outside the request handler's try/catch. A target
        // ClientRequest refuses throws synchronously here, and an uncaught listener throw would
        // end the process, so answer exactly as the outer catch does.
        try {
          req.pause();
          const upstreamRequest = startUpstream(headers);
          proxyReq = upstreamRequest;
          let writable = true;
          if (buffered > 0) {
            const prefix = Buffer.concat(chunks, buffered);
            chunks.length = 0;
            buffered = 0;
            writable = upstreamRequest.write(prefix);
          }
          if (extra !== undefined && extra.length > 0) writable = upstreamRequest.write(extra) && writable;
          const pipe = (): void => {
            req.on("error", () => upstreamRequest.destroy());
            req.on("aborted", () => upstreamRequest.destroy());
            req.pipe(upstreamRequest);
          };
          if (writable) pipe();
          else upstreamRequest.once("drain", pipe);
        } catch {
          dropIfUnforwarded();
          logFailure();
          if (!res.headersSent) {
            res.writeHead(502, { "content-type": "text/plain" });
          }
          res.end("Bad gateway");
        }
      };

      req.on("data", (chunk: Buffer) => {
        if (committed) return;
        if (buffered + chunk.length > MAX_JSON_COPY_BYTES) {
          commitStreaming(chunk);
          return;
        }
        chunks.push(chunk);
        buffered += chunk.length;
      });
      req.on("end", () => {
        if (committed) return;
        committed = true;
        // Same reason as commitStreaming: a synchronous throw here is an uncaught listener throw.
        try {
          const original = buffered > 0 ? Buffer.concat(chunks, buffered) : Buffer.alloc(0);
          chunks.length = 0;
          buffered = 0;
          const rewritten = withProviderRouting(original, providers);
          const upstreamRequest = startUpstream(
            rewritten === null ? headers : { ...headers, "content-length": String(rewritten.length) },
          );
          proxyReq = upstreamRequest;
          req.on("error", () => upstreamRequest.destroy());
          req.on("aborted", () => upstreamRequest.destroy());
          upstreamRequest.end(rewritten ?? original);
        } catch {
          dropIfUnforwarded();
          logFailure();
          if (!res.headersSent) {
            res.writeHead(502, { "content-type": "text/plain" });
          }
          res.end("Bad gateway");
        }
      });
      req.on("error", () => proxyReq?.destroy());
      req.on("aborted", () => {
        chunks.length = 0;
        proxyReq?.destroy();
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
    calls: () => calls.map((call) => ({ ...call })),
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
