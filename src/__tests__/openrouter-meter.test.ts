import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { startOpenRouterMeter, type OpenRouterMeter, type StartOpenRouterMeterOptions } from "../pipeline/openrouter-meter.js";

const FIXED_ERROR_LOG = "[openrouter-meter] forwarding or parsing failed";

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

type Handler = (req: CapturedRequest, res: http.ServerResponse) => void | Promise<void>;

function fakeUpstream(handler: Handler): Promise<{ server: http.Server; url: string; hits: CapturedRequest[] }> {
  const hits: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const captured = { method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, body: Buffer.concat(chunks) };
      hits.push(captured);
      try {
        void handler(captured, res);
      } catch {
        res.destroy();
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${address.port}`, hits });
    });
  });
}

const closeServer = (server: http.Server): Promise<void> =>
  new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

const replyJson = (res: http.ServerResponse, body: string, status = 200): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
};

async function call(meter: OpenRouterMeter, body: string, headers: Record<string, string> = {}): Promise<{ status: number; bytes: Buffer; headers: http.IncomingHttpHeaders }> {
  const response = await fetch(`${meter.baseUrl}/responses`, {
    method: "POST",
    body,
    headers: { "content-type": "application/json", ...headers },
  });
  return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) };
}

function rawCall(
  meter: OpenRouterMeter,
  body: string,
  headers: Record<string, string> = {},
  path = "/api/v1/responses",
  method = "POST",
): Promise<{ status: number; bytes: Buffer; headers: http.IncomingHttpHeaders }> {
  const target = new URL(meter.baseUrl);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path,
        method,
        headers: { "content-type": "application/json", ...headers },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            bytes: Buffer.concat(chunks),
            headers: response.headers,
          }),
        );
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

/** Writes several chunks with no Content-Length, so Node streams the request chunked. */
function rawChunkedCall(
  meter: OpenRouterMeter,
  chunks: readonly Buffer[],
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; bytes: Buffer }> {
  const target = new URL(meter.baseUrl);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path,
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
      },
      (response) => {
        const reply: Buffer[] = [];
        response.on("data", (chunk: Buffer) => reply.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, bytes: Buffer.concat(reply) }));
      },
    );
    request.on("error", reject);
    for (const chunk of chunks) request.write(chunk);
    request.end();
  });
}

function captureLogs(): unknown[][] {
  const logs: unknown[][] = [];
  for (const method of ["log", "error", "warn"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args);
    });
  }
  return logs;
}

describe("startOpenRouterMeter", () => {
  const meters: OpenRouterMeter[] = [];
  const servers: http.Server[] = [];

  const start = async (upstream: string, options: Omit<StartOpenRouterMeterOptions, "upstream"> = {}): Promise<OpenRouterMeter> => {
    const meter = await startOpenRouterMeter({ upstream, ...options });
    meters.push(meter);
    return meter;
  };

  afterEach(async () => {
    await Promise.all(meters.splice(0).map((meter) => meter.close()));
    await Promise.all(servers.splice(0).map((server) => closeServer(server)));
    vi.restoreAllMocks();
  });

  it("forwards a JSON reply byte for byte and records cost text and the generation id", async () => {
    const exact = `{"id":"gen-abc-123","object":"response","usage":{"input_tokens":4,"output_tokens":2,"cost":0.00012300},"output":[{"type":"message","content":"keep ✓"}]}`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, exact));
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const reply = await call(meter, `{"model":"x"}`);

    expect(reply.status).toBe(200);
    expect(reply.bytes.toString("utf8")).toBe(exact);
    expect(meter.calls()).toEqual([{ generationId: "gen-abc-123", costUsd: "0.000123" }]);
  });

  it.each(["response.completed", "response.incomplete", "response.done"])(
    "streams SSE and records the created id and the %s cost",
    async (terminal) => {
      const frames = [
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "gen-sse-1" } })}\n\n`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`,
        `event: ${terminal}\ndata: {"type":"${terminal}","response":{"id":"gen-sse-1","usage":{"cost":0.000000000000000123}}}\n\n`,
      ].join("");
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(frames);
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url);

      const reply = await call(meter, "{}");

      expect(reply.bytes.toString("utf8")).toBe(frames);
      expect(meter.calls()).toEqual([{ generationId: "gen-sse-1", costUsd: "0.000000000000000123" }]);
    },
  );

  it("proves streaming by ordering: the client reads the first event while the terminal event is still held", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const firstEvent = `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "gen-order" } })}\n\n`;
    const lastEvent = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { usage: { cost: "0.01" } } })}\n\n`;
    const upstream = await fakeUpstream(async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(firstEvent);
      await held;
      res.end(lastEvent);
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const response = await fetch(`${meter.baseUrl}/responses`, { method: "POST", body: "{}" });
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(Buffer.from(first.value!).toString("utf8")).toBe(firstEvent);
    expect(response.status).toBe(200);

    release();
    let rest = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += Buffer.from(chunk.value!).toString("utf8");
    }
    expect(rest).toBe(lastEvent);
    expect(meter.calls()).toEqual([{ generationId: "gen-order", costUsd: "0.01" }]);
  });

  it("records nulls, valid independent fields and zero cost while preserving bytes", async () => {
    const bodies = [
      `{"id":"not-a-gen","usage":{}}`,
      `{"id":"not-a-gen","usage":{"cost":"0.42"}}`,
      `{"id":"gen-ok","usage":{"input_tokens":1}}`,
      `{"id":"gen-zero","usage":{"cost":0}}`,
      `{"id":"gen-trailing","usage":{"cost":"0.77"},}`,
      `{"id":"gen-garbage","usage":{"cost":"0.88"}} trailing`,
      `{not json at all`,
    ];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, bodies[index++]));
    servers.push(upstream.server);
    const meter = await start(upstream.url);
    const logs = captureLogs();

    const replies: string[] = [];
    for (let i = 0; i < bodies.length; i++) replies.push((await call(meter, "{}")).bytes.toString("utf8"));

    expect(replies).toEqual(bodies);
    expect(meter.calls()).toEqual([
      { generationId: null, costUsd: null },
      { generationId: null, costUsd: "0.42" },
      { generationId: "gen-ok", costUsd: null },
      { generationId: "gen-zero", costUsd: "0" },
      { generationId: null, costUsd: null },
      { generationId: null, costUsd: null },
      { generationId: null, costUsd: null },
    ]);
    expect(logs).toEqual([[FIXED_ERROR_LOG], [FIXED_ERROR_LOG], [FIXED_ERROR_LOG]]);
  });

  it("accepts multiple scalar array elements and mixed scalar/container arrays around metadata", async () => {
    const bodies = [
      `{"id":"gen-scalars","output":[1,2,3],"usage":{"cost":0.01}}`,
      `{"output":[0,true,false,null,"x",{"id":"gen-nested"},["gen-array-id"],4],"id":"gen-mixed","usage":{"cost":"0.02"}}`,
    ];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, bodies[index++]));
    servers.push(upstream.server);
    const meter = await start(upstream.url);
    const logs = captureLogs();

    const replies: string[] = [];
    for (let i = 0; i < bodies.length; i++) replies.push((await call(meter, "{}")).bytes.toString("utf8"));

    expect(replies).toEqual(bodies);
    expect(meter.calls()).toEqual([
      { generationId: "gen-scalars", costUsd: "0.01" },
      { generationId: "gen-mixed", costUsd: "0.02" },
    ]);
    expect(logs).toEqual([]);
  });

  it("rejects malformed JSON and non-JSON whitespace without altering bytes", async () => {
    const bodies = [
      `{"id":"gen-oversized","output":1${"2".repeat(2048)}x,"usage":{"cost":"0.99"}}`,
      `{"id":"gen-nbsp",\u00a0"usage":{"cost":"0.55"}}`,
      `{"output":[1,2,],"id":"gen-trailing-array","usage":{"cost":"0.66"}}`,
    ];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, bodies[index++]));
    servers.push(upstream.server);
    const meter = await start(upstream.url);
    const logs = captureLogs();

    const replies: string[] = [];
    for (let i = 0; i < bodies.length; i++) replies.push((await call(meter, "{}")).bytes.toString("utf8"));

    expect(replies).toEqual(bodies);
    expect(meter.calls()).toEqual([
      { generationId: null, costUsd: null },
      { generationId: null, costUsd: null },
      { generationId: null, costUsd: null },
    ]);
    expect(logs).toEqual([[FIXED_ERROR_LOG], [FIXED_ERROR_LOG], [FIXED_ERROR_LOG]]);
  });

  it("forwards method, encoded path, query, body and credential headers unchanged", async () => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-headers"}`));
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const body = `{"repo":"secret-ish-body"}`;
    const status = await new Promise<number>((resolve, reject) => {
      const target = new URL(meter.baseUrl);
      const request = http.request({
        hostname: target.hostname,
        port: target.port,
        path: "/api/v1/responses/a%2Fb?x=1&y=%20z",
        method: "POST",
        headers: {
          authorization: "Bearer sk-or-very-secret",
          "x-session-id": "session-123",
          "content-type": "application/json",
          "x-keep": "yes",
          connection: "x-hop",
          "x-hop": "remove-me",
        },
      }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode ?? 0));
      });
      request.on("error", reject);
      request.end(body);
    });
    expect(status).toBe(200);

    expect(upstream.hits).toHaveLength(1);
    const hit = upstream.hits[0];
    expect(hit.method).toBe("POST");
    expect(hit.url).toBe("/api/v1/responses/a%2Fb?x=1&y=%20z");
    expect(hit.body.toString("utf8")).toBe(body);
    expect(hit.headers.authorization).toBe("Bearer sk-or-very-secret");
    expect(hit.headers["x-session-id"]).toBe("session-123");
    expect(hit.headers["x-keep"]).toBe("yes");
    expect(hit.headers["x-hop"]).toBeUndefined();
    expect(hit.headers.connection).not.toContain("x-hop");
  });

  it("adds the configured session id when the request has no x-session-id", async () => {
    const sessionId = "run-session-22222222-2222-4222-8222-222222222222";
    const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-session"}`));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { sessionId });

    const reply = await call(meter, `{"model":"x"}`);

    expect(reply.status).toBe(200);
    expect(upstream.hits[0].headers["x-session-id"]).toBe(sessionId);
    expect(meter.calls()).toEqual([{ generationId: "gen-session", costUsd: null }]);
  });

  it("keeps a caller's own x-session-id, including a mixed-case header name or an empty value", async () => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-caller-session"}`));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { sessionId: "meter-session" });

    await rawCall(meter, "{}", { "X-Session-Id": "caller-session" });
    await rawCall(meter, "{}", { "x-session-id": "" });

    expect(upstream.hits[0].headers["x-session-id"]).toBe("caller-session");
    expect(upstream.hits[1].headers["x-session-id"]).toBe("");
  });

  it("adds no header when no session id is configured", async () => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-no-session"}`));
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    await call(meter, "{}");

    expect(upstream.hits[0].headers["x-session-id"]).toBeUndefined();
  });

  it.each([
    ["empty", ""],
    ["257 characters", "a".repeat(257)],
    ["a space", "has space"],
    ["a newline", "line\nbreak"],
    ["a non-ASCII character", "session-\u2603"],
  ])("ignores an invalid session id with %s and forwards the call", async (_label, sessionId) => {
    const body = `{"id":"gen-invalid-session","usage":{"cost":"0.01"}}`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, body));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { sessionId });

    const reply = await call(meter, "{}");

    expect(reply.status).toBe(200);
    expect(reply.bytes.toString("utf8")).toBe(body);
    expect(upstream.hits[0].headers["x-session-id"]).toBeUndefined();
    expect(meter.calls()).toEqual([{ generationId: "gen-invalid-session", costUsd: "0.01" }]);
  });

  it("ignores a session id ending in a newline and forwards the call intact", async () => {
    const body = `{"id":"gen-trailing-newline","usage":{"cost":"0.02"}}`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, body));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { sessionId: "session\n" });

    const reply = await call(meter, "{}");

    expect(reply.status).toBe(200);
    expect(reply.bytes.toString("utf8")).toBe(body);
    expect(upstream.hits[0].headers["x-session-id"]).toBeUndefined();
    expect(meter.calls()).toEqual([{ generationId: "gen-trailing-newline", costUsd: "0.02" }]);
  });

  it.each([
    ["1 character", "a"],
    ["256 characters", "a".repeat(256)],
  ])("accepts a %s session id", async (_label, sessionId) => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-valid-session"}`));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { sessionId });

    await call(meter, "{}");

    expect(upstream.hits[0].headers["x-session-id"]).toBe(sessionId);
  });

  it("never uses Host or an absolute request target to choose the destination", async () => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-host"}`));
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const response = await fetch(`${meter.baseUrl}/responses`, {
      method: "POST",
      body: "{}",
      headers: { host: "attacker.example" },
    });
    expect(response.status).toBe(200);
    expect(upstream.hits[0].headers.host).toBe(new URL(upstream.url).host);
    expect(meter.calls()).toEqual([{ generationId: "gen-host", costUsd: null }]);

    const absolute = await rawCall(
      meter,
      `{"secret":"absolute-body"}`,
      { authorization: "Bearer absolute-secret", host: "attacker.example" },
      "http://attacker.example/steal?x=1",
    );
    expect(absolute.status).toBe(200);
    expect(upstream.hits).toHaveLength(2);
    expect(upstream.hits[1].url).toBe("/steal?x=1");
    expect(upstream.hits[1].headers.host).toBe(new URL(upstream.url).host);
    expect(upstream.hits[1].headers.authorization).toBe("Bearer absolute-secret");
  });

  it("strips response hop-by-hop headers and connection-nominated fields", async () => {
    const exact = `{"id":"gen-resp-hop","usage":{"cost":"0.30"}}`;
    const upstream = await fakeUpstream((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        connection: "x-response-hop",
        "x-response-hop": "remove-me",
        "keep-alive": "timeout=5",
        "x-keep-response": "yes",
      });
      res.end(exact);
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const reply = await rawCall(meter, "{}");

    expect(reply.status).toBe(200);
    expect(reply.bytes.toString("utf8")).toBe(exact);
    expect(reply.headers["x-keep-response"]).toBe("yes");
    expect(reply.headers["x-response-hop"]).toBeUndefined();
    expect(meter.calls()).toEqual([{ generationId: "gen-resp-hop", costUsd: "0.3" }]);
  });

  it("forwards an upstream error status and body unchanged", async () => {
    const errorBody = `{"error":{"message":"rate limited"}}`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, errorBody, 429));
    servers.push(upstream.server);
    const meter = await start(upstream.url);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await call(meter, "{}");

    expect(response.status).toBe(429);
    expect(response.bytes.toString("utf8")).toBe(errorBody);
    expect(meter.calls()).toEqual([{ generationId: null, costUsd: null }]);
  });

  it("never logs header values or body text", async () => {
    const logs = captureLogs();
    const upstream = await fakeUpstream((_req, res) => replyJson(res, `{bad json secret-reply-body`));
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    await call(meter, `{"secret":"request-body-sentinel"}`, {
      authorization: "Bearer auth-header-sentinel",
      "x-session-id": "session-header-sentinel",
    });

    const text = logs.flat().map(String).join("\n");
    for (const sentinel of ["auth-header-sentinel", "session-header-sentinel", "request-body-sentinel", "secret-reply-body"]) {
      expect(text).not.toContain(sentinel);
    }
    expect(logs).toEqual([[FIXED_ERROR_LOG]]);
  });

  it("logs only the fixed message when the upstream transport fails", async () => {
    const logs = captureLogs();
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    const unavailable = upstream.url;
    await closeServer(upstream.server);
    const meter = await start(unavailable);

    const reply = await call(meter, `{"secret":"transport-request-body"}`, {
      authorization: "Bearer transport-header-sentinel",
    });

    expect(reply.status).toBe(502);
    expect(reply.bytes.toString("utf8")).toBe("Bad gateway");
    expect(logs).toEqual([[FIXED_ERROR_LOG]]);
  });

  it("listens on loopback only and close frees the port", async () => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-close"}`));
    servers.push(upstream.server);
    const meter = await start(upstream.url);
    const { port } = new URL(meter.baseUrl);
    expect(new URL(meter.baseUrl).hostname).toBe("127.0.0.1");

    const recursive = await fetch(`http://127.0.0.1:${port}/responses`, { method: "POST", body: "{}" });
    expect(recursive.status).toBe(200);
    // A wildcard listener on the same port is refused while the meter holds 127.0.0.1 only.
    const wildcard = http.createServer();
    const wildcardResult = await new Promise<string>((resolve) => {
      wildcard.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
      wildcard.listen(Number(port), "0.0.0.0", () => resolve("bound"));
    });
    expect(wildcardResult).toBe("EADDRINUSE");
    await closeServer(wildcard);

    await meter.close();
    const probe = http.createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(Number(port), "127.0.0.1", () => resolve());
    });
    await closeServer(probe);
  });

  it("parses SSE across arbitrary chunk splits, CRLF, multiline data and a last-terminal-wins cost", async () => {
    const stream = [
      ": keep-alive comment\r\n\r\n",
      `event: response.created\r\ndata: {"type":"response.created",\r\ndata: "response":{"id":"gen-split"}}\r\n\r\n`,
      `event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"hi ✓ 世界"}\r\n\r\n`,
      `event: response.completed\r\ndata: {"type":"response.completed","response":{"usage":{"cost":"0.100"}}}\r\n\r\n`,
      `event: response.done\r\ndata: {"type":"response.done","response":{"usage":{"cost":"0.200"}}}\r\n\r\n`,
      "data: [DONE]\n\n",
    ].join("");
    const upstream = await fakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      for (const byte of Buffer.from(stream, "utf8")) res.write(Buffer.from([byte]));
      res.end();
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const reply = await call(meter, "{}");

    expect(reply.bytes.toString("utf8")).toBe(stream);
    expect(meter.calls()).toEqual([{ generationId: "gen-split", costUsd: "0.2" }]);
  });

  it("splits a multibyte UTF-8 code point across upstream chunks", async () => {
    const frames =
      `event: response.created\ndata: {"type":"response.created","response":{"id":"gen-utf8"}}\n\n` +
      `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"✓世界"}\n\n` +
      `event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"cost":"0.04"}}}\n\n`;
    const bytes = Buffer.from(frames);
    const marker = bytes.indexOf(Buffer.from("世"));
    expect(marker).toBeGreaterThan(0);
    const chunks = [bytes.subarray(0, marker + 1), bytes.subarray(marker + 1, marker + 2), bytes.subarray(marker + 2)];
    const upstream = await fakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      for (const chunk of chunks) res.write(chunk);
      res.end();
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const reply = await call(meter, "{}");

    expect(reply.bytes.equals(bytes)).toBe(true);
    expect(meter.calls()).toEqual([{ generationId: "gen-utf8", costUsd: "0.04" }]);
  });

  it("keeps the first response.id, ignores malformed events and records each concurrent call separately", async () => {
    const bodies = [
      `event: response.created\ndata: {"type":"response.created","response":{"id":"gen-first"}}\n\n` +
        `event: response.in_progress\ndata: {"type":"response.in_progress","response":{"id":"gen-second"}}\n\n` +
        `event: response.completed\ndata: {broken\n\n` +
        `event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"cost":"0.01"}}}\n\n`,
      `event: response.created\ndata: {"type":"response.created","response":{"id":"gen-parallel"}}\n\n`,
    ];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => {
      const body = bodies[index++];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(body);
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);
    vi.spyOn(console, "error").mockImplementation(() => {});

    await Promise.all([call(meter, "{}"), call(meter, "{}")]);

    expect(meter.calls()).toEqual([
      { generationId: "gen-first", costUsd: "0.01" },
      { generationId: "gen-parallel", costUsd: null },
    ]);
  });

  it("ignores a cost outside usage and a generation id outside the response envelope", async () => {
    const bodies = [
      `{"id":"gen-root-ok","cost":0.5,"usage":{}}`,
      `event: response.created\ndata: {"type":"response.created","id":"gen-root-only"}\n\n` +
        `event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"cost":"0.03"}}}\n\n`,
    ];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => {
      const body = bodies[index++];
      if (index === 1) replyJson(res, body);
      else {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(body);
      }
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    await call(meter, "{}");
    await call(meter, "{}");

    expect(meter.calls()).toEqual([
      { generationId: "gen-root-ok", costUsd: null },
      { generationId: null, costUsd: "0.03" },
    ]);
  });

  it("reads a valid x-generation-id header only when no body rule supplies an id", async () => {
    const replies = [
      { body: `{"usage":{"cost":"0.01"}}`, header: "gen-abc" },
      { body: `{"id":"gen-body","usage":{"cost":"0.02"}}`, header: "gen-header" },
      { body: `{"usage":{"cost":"0.03"}}`, header: "not-a-gen" },
    ];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => {
      const reply = replies[index++];
      res.writeHead(200, { "content-type": "application/json", "x-generation-id": reply.header });
      res.end(reply.body);
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    for (let i = 0; i < replies.length; i++) await call(meter, "{}");

    expect(meter.calls()).toEqual([
      { generationId: "gen-abc", costUsd: "0.01" },
      { generationId: "gen-body", costUsd: "0.02" },
      { generationId: null, costUsd: "0.03" },
    ]);
  });

  it("reads a valid x-generation-id header for SSE only when no response.id supplies an id", async () => {
    const streams = [
      `event: message_start\ndata: {"type":"message_start","usage":{"cost":"0.11"}}\n\n`,
      `event: response.created\ndata: {"type":"response.created","response":{"id":"gen-sse-body"}}\n\n`,
      `event: message_start\ndata: {"type":"message_start","usage":{"cost":"0.13"}}\n\n`,
    ];
    const headers = ["gen-sse-header", "gen-sse-header", "not-a-gen"];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "x-generation-id": headers[index] });
      res.end(streams[index++]);
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    for (let i = 0; i < streams.length; i++) await call(meter, "{}");

    expect(meter.calls()).toEqual([
      { generationId: "gen-sse-header", costUsd: "0.11" },
      { generationId: "gen-sse-body", costUsd: null },
      { generationId: null, costUsd: "0.13" },
    ]);
  });

  it("takes the last root usage.cost from a non-Responses stream and keeps a terminal Responses cost", async () => {
    const streams = [
      `event: message_start\ndata: {"type":"message_start","usage":{"cost":"0.11"}}\n\n` +
        `event: message_delta\ndata: {"type":"message_delta","usage":{"cost":"0.22"}}\n\n`,
      `event: message_start\ndata: {"type":"message_start","usage":{}}\n\n` +
        `event: message_delta\ndata: {"type":"message_delta","usage":{}}\n\n`,
      `event: message_start\ndata: {"type":"message_start","usage":{"cost":"0.33"}}\n\n` +
        `event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"cost":"0.44"}}}\n\n` +
        `event: message_delta\ndata: {"type":"message_delta","usage":{"cost":"0.55"}}\n\n`,
      `event: message_delta\ndata: {"type":"message_delta"}\n\n` +
        `event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"cost":"0.66"}}}\n\n` +
        `event: message_stop\ndata: {"type":"message_stop","usage":{"cost":"0.77"}}\n\n`,
    ];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(streams[index++]);
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    for (let i = 0; i < streams.length; i++) await call(meter, "{}");

    expect(meter.calls().map((c) => c.costUsd)).toEqual(["0.22", null, "0.44", "0.66"]);
  });

  it("preserves an unexpected content encoding without parsing it", async () => {
    const compressed = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe]);
    const upstream = await fakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(compressed);
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const target = new URL(meter.baseUrl);
    const received = await new Promise<Buffer>((resolve, reject) => {
      const request = http.request({ hostname: target.hostname, port: target.port, path: "/api/v1/responses", method: "POST", headers: { "content-type": "application/json" } }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve(Buffer.concat(chunks)));
      });
      request.on("error", reject);
      request.end("{}");
    });

    expect(received.equals(compressed)).toBe(true);
    expect(meter.calls()).toEqual([{ generationId: null, costUsd: null }]);
  });

  it.each([
    {
      encoding: "gzip",
      compress: gzipSync,
      name: "JSON",
      contentType: "application/json",
      body: `{"id":"gen-gzip-json","output":"compressed ✓","usage":{"cost":"0.000700"}}`,
      expected: { generationId: "gen-gzip-json", costUsd: "0.0007" },
    },
    {
      encoding: "deflate",
      compress: deflateSync,
      name: "JSON",
      contentType: "application/json",
      body: `{"id":"gen-deflate-json","output":"compressed ✓","usage":{"cost":"0.000750"}}`,
      expected: { generationId: "gen-deflate-json", costUsd: "0.00075" },
    },
    {
      encoding: "br",
      compress: brotliCompressSync,
      name: "JSON",
      contentType: "application/json",
      body: `{"id":"gen-brotli-json","output":"compressed ✓","usage":{"cost":"0.000775"}}`,
      expected: { generationId: "gen-brotli-json", costUsd: "0.000775" },
    },
    {
      encoding: "gzip",
      compress: gzipSync,
      name: "SSE",
      contentType: "text/event-stream",
      body:
        `event: response.created\ndata: {"type":"response.created","response":{"id":"gen-gzip-sse"}}\n\n` +
        `event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"cost":"0.000800"}}}\n\n`,
      expected: { generationId: "gen-gzip-sse", costUsd: "0.0008" },
    },
  ])("reads a $encoding-compressed $name reply from a copy and forwards its exact wire bytes", async ({ encoding, compress, contentType, body, expected }) => {
    const compressed = compress(Buffer.from(body));
    const upstream = await fakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": contentType, "content-encoding": encoding });
      res.end(compressed);
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const reply = await rawCall(meter, "{}");

    expect(reply.bytes.equals(compressed)).toBe(true);
    expect(reply.headers["content-encoding"]).toBe(encoding);
    expect(meter.calls()).toEqual([expected]);
  });

  it.each(["undelimited", "multiline", "terminal"])("bounds oversized %s SSE observation without changing forwarding", async mode => {
    const payload = "x".repeat(16 * 1024 * 1024);
    const exact = mode === "undelimited" ? `${payload}x\nevent: response.completed\ndata: {"type":"response.completed","response":{"id":"gen-after-cap","usage":{"cost":1}}}\n\n`
      : mode === "multiline" ? `data: ${payload.match(/.{1,1024}/g)!.join("\ndata: ")}\n\n`
      : `data: {"type":"response.completed","response":{"id":"gen-large","output":"${payload}","usage":{"cost":1}}}\n\n`;
    const upstream = await fakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(exact);
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);
    const logs = captureLogs();
    expect((await call(meter, "{}")).bytes.equals(Buffer.from(exact))).toBe(true);
    expect(meter.calls()).toEqual([{ generationId: null, costUsd: null }]);
    expect(logs).toEqual([]);
  });

  it.each([false, true])("honors HTTP_PROXY and NO_PROXY on the outbound hop (bypass=%s)", async bypass => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, '{"id":"gen-direct","usage":{"cost":1}}'));
    const proxy = await fakeUpstream((_req, res) => replyJson(res, '{"id":"gen-proxy","usage":{"cost":2}}'));
    servers.push(upstream.server, proxy.server);
    vi.stubEnv("HTTP_PROXY", proxy.url);
    vi.stubEnv("NO_PROXY", bypass ? "127.0.0.1" : "");
    try {
      const meter = await start(upstream.url);
      await rawCall(meter, "{}");
      expect(proxy.hits).toHaveLength(bypass ? 0 : 1);
      expect(upstream.hits).toHaveLength(bypass ? 1 : 0);
      if (!bypass) expect(proxy.hits[0].url).toBe(`${upstream.url}/api/v1/responses`);
      expect(meter.calls()).toEqual([{ generationId: bypass ? "gen-direct" : "gen-proxy", costUsd: bypass ? "1" : "2" }]);
    } finally { vi.unstubAllEnvs(); }
  });

  it("reads metadata from a large JSON reply within the copy cap", async () => {
    const exact = `{"output":"${"x".repeat(8 * 1024 * 1024 + 1024)}","id":"gen-large","usage":{"cost":"0.000900"}}`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, exact));
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const reply = await call(meter, "{}");

    expect(reply.bytes.equals(Buffer.from(exact))).toBe(true);
    expect(meter.calls()).toEqual([{ generationId: "gen-large", costUsd: "0.0009" }]);
  });

  it("forwards a JSON reply larger than the copy cap byte for byte and records nulls", async () => {
    const exact = `{"output":"${"x".repeat(16 * 1024 * 1024)}","id":"gen-over-cap","usage":{"cost":"0.000900"}}`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, exact));
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const reply = await call(meter, "{}");

    expect(reply.bytes.equals(Buffer.from(exact))).toBe(true);
    expect(meter.calls()).toEqual([{ generationId: null, costUsd: null }]);
  });

  it("records plain non-negative decimal cost text and rejects negative costs", async () => {
    const bodies = [
      `{"id":"gen-exponent-small","usage":{"cost":1.5e-7}}`,
      `{"id":"gen-exponent-large","usage":{"cost":2E+3}}`,
      `{"id":"gen-trailing-zero","usage":{"cost":"0.000100"}}`,
      `{"id":"gen-leading-zero","usage":{"cost":0.1e+2}}`,
      `{"id":"gen-negative","usage":{"cost":-0.1}}`,
    ];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, bodies[index++]));
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const replies: string[] = [];
    for (let i = 0; i < bodies.length; i++) replies.push((await call(meter, "{}")).bytes.toString("utf8"));

    expect(replies).toEqual(bodies);
    expect(meter.calls()).toEqual([
      { generationId: "gen-exponent-small", costUsd: "0.00000015" },
      { generationId: "gen-exponent-large", costUsd: "2000" },
      { generationId: "gen-trailing-zero", costUsd: "0.0001" },
      { generationId: "gen-leading-zero", costUsd: "10" },
      { generationId: "gen-negative", costUsd: null },
    ]);
  });

  it("keeps long JSON decimal precision while normalizing insignificant zeros", async () => {
    const longFraction = "1234567890".repeat(6) + "1234567891";
    const bodies = [
      `{"id":"gen-json-long-zero","usage":{"cost":"0.1${"0".repeat(70)}"}}`,
      `{"id":"gen-json-long-precision","usage":{"cost":"0.${longFraction}"}}`,
    ];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, bodies[index++]));
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const replies: string[] = [];
    for (let i = 0; i < bodies.length; i++) replies.push((await call(meter, "{}")).bytes.toString("utf8"));

    expect(replies).toEqual(bodies);
    expect(meter.calls()).toEqual([
      { generationId: "gen-json-long-zero", costUsd: "0.1" },
      { generationId: "gen-json-long-precision", costUsd: `0.${longFraction}` },
    ]);
  });

  it("keeps a JSON id when an oversized exponent cost is unsupported", async () => {
    const bodies = [
      `{"id":"gen-json-huge-positive","usage":{"cost":1e999999999}}`,
      `{"id":"gen-json-huge-negative","usage":{"cost":1e-999999999}}`,
    ];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, bodies[index++]));
    servers.push(upstream.server);
    const meter = await start(upstream.url);
    const logs = captureLogs();

    const replies: string[] = [];
    for (let i = 0; i < bodies.length; i++) replies.push((await call(meter, "{}")).bytes.toString("utf8"));

    expect(replies).toEqual(bodies);
    expect(meter.calls()).toEqual([
      { generationId: "gen-json-huge-positive", costUsd: null },
      { generationId: "gen-json-huge-negative", costUsd: null },
    ]);
    expect(logs).toEqual([]);
  });

  it("keeps long SSE decimal precision while normalizing insignificant zeros", async () => {
    const longFraction = "1234567890".repeat(6) + "1234567891";
    const bodies = [
      `event: response.created\ndata: {"type":"response.created","response":{"id":"gen-sse-long-zero"}}\n\n` +
        `event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"cost":"0.1${"0".repeat(70)}"}}}\n\n`,
      `event: response.created\ndata: {"type":"response.created","response":{"id":"gen-sse-long-precision"}}\n\n` +
        `event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"cost":"0.${longFraction}"}}}\n\n`,
    ];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => {
      const body = bodies[index++];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(body);
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const replies: string[] = [];
    for (let i = 0; i < bodies.length; i++) replies.push((await call(meter, "{}")).bytes.toString("utf8"));

    expect(replies).toEqual(bodies);
    expect(meter.calls()).toEqual([
      { generationId: "gen-sse-long-zero", costUsd: "0.1" },
      { generationId: "gen-sse-long-precision", costUsd: `0.${longFraction}` },
    ]);
  });

  it("keeps an SSE id when an oversized exponent cost is unsupported", async () => {
    const bodies = [
      `event: response.created\ndata: {"type":"response.created","response":{"id":"gen-sse-huge-positive"}}\n\n` +
        `event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"cost":1e999999999}}}\n\n`,
      `event: response.created\ndata: {"type":"response.created","response":{"id":"gen-sse-huge-negative"}}\n\n` +
        `event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"cost":1e-999999999}}}\n\n`,
    ];
    let index = 0;
    const upstream = await fakeUpstream((_req, res) => {
      const body = bodies[index++];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(body);
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);
    const logs = captureLogs();

    const replies: string[] = [];
    for (let i = 0; i < bodies.length; i++) replies.push((await call(meter, "{}")).bytes.toString("utf8"));

    expect(replies).toEqual(bodies);
    expect(meter.calls()).toEqual([
      { generationId: "gen-sse-huge-positive", costUsd: null },
      { generationId: "gen-sse-huge-negative", costUsd: null },
    ]);
    expect(logs).toEqual([]);
  });

  it("records one call per request and ends open connections on close", async () => {
    const upstream = await fakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: response.created\ndata: {"type":"response.created","response":{"id":"gen-open"}}\n\n`);
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url);

    const response = await fetch(`${meter.baseUrl}/responses`, { method: "POST", body: "{}" });
    const reader = response.body!.getReader();
    await reader.read();
    expect(meter.calls()).toHaveLength(1);

    await expect(meter.close()).resolves.toBeUndefined();
    await expect(reader.read()).rejects.toThrow();
  });

  const ROUTED_MODEL = "anthropic/claude-sonnet-4-6";
  const PROVIDERS: Readonly<Record<string, readonly string[]>> = {
    [ROUTED_MODEL]: ["deepinfra/turbo", "fireworks"],
  };
  const MESSAGES_PATH = "/api/v1/messages?beta=true";
  const COPY_CAP = 16 * 1024 * 1024;

  const makeCappedBody = (extraBytes: number): Buffer => {
    const prefix = `{"model":"${ROUTED_MODEL}","pad":"`;
    const suffix = `"}`;
    const padding = COPY_CAP + extraBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
    return Buffer.from(`${prefix}${"x".repeat(padding)}${suffix}`, "utf8");
  };

  it.each([MESSAGES_PATH, "/v1/messages?beta=true", "/api/v1/chat/completions"])(
    "adds provider routing to a mapped model on %s and recalculates Content-Length",
    async (path) => {
      const sent = `{"model":"${ROUTED_MODEL}","max_tokens":64,"stream":true,"note":"keep ✓"}`;
      const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-route"}`));
      servers.push(upstream.server);
      const meter = await start(upstream.url, { providers: PROVIDERS });

      const reply = await rawCall(meter, sent, {}, path);

      expect(reply.status).toBe(200);
      expect(upstream.hits).toHaveLength(1);
      const hit = upstream.hits[0];
      expect(hit.url).toBe(path);
      const rewritten = JSON.stringify({
        model: ROUTED_MODEL,
        max_tokens: 64,
        stream: true,
        note: "keep ✓",
        provider: { only: ["deepinfra/turbo", "fireworks"], sort: "price", allow_fallbacks: false },
      });
      expect(hit.body.toString("utf8")).toBe(rewritten);
      // The provider object is appended, leaving every other key and value untouched.
      expect(Object.keys(JSON.parse(hit.body.toString("utf8"))).at(-1)).toBe("provider");
      expect(hit.headers["content-length"]).toBe(String(Buffer.byteLength(rewritten)));
      expect(hit.headers["content-length"]).not.toBe(String(Buffer.byteLength(sent)));
      expect(meter.calls()).toEqual([{ generationId: "gen-route", costUsd: null }]);
    },
  );

  it("appends provider without reserializing values JSON cannot round-trip", async () => {
    // 2^53 + 1 loses its last digit through parse then stringify, and an overflowing exponent
    // becomes null. Both must reach the upstream exactly as the client sent them.
    const sent = `{"model":"${ROUTED_MODEL}","tool":{"schema":{"type":"integer","const":9007199254740993,"limit":1e400}}}`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-lossless"}`));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { providers: PROVIDERS });

    const reply = await rawCall(meter, sent, {}, MESSAGES_PATH);

    const provider = `{"only":["deepinfra/turbo","fireworks"],"sort":"price","allow_fallbacks":false}`;
    const expected = sent.replace(/\}$/, `,"provider":${provider}}`);
    expect(reply.status).toBe(200);
    const hit = upstream.hits[0];
    expect(hit.body.toString("utf8")).toBe(expected);
    expect(hit.body.toString("utf8")).toContain("9007199254740993");
    expect(hit.body.toString("utf8")).toContain("1e400");
    expect(hit.headers["content-length"]).toBe(String(Buffer.byteLength(expected)));
    expect(meter.calls()).toEqual([{ generationId: "gen-lossless", costUsd: null }]);
  });

  it("inserts provider before the closing brace and keeps whitespace around the body", async () => {
    const sent = ` {"model":"${ROUTED_MODEL}","x":1} \n\t`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { providers: PROVIDERS });

    const reply = await rawCall(meter, sent, {}, MESSAGES_PATH);

    const provider = `"provider":{"only":["deepinfra/turbo","fireworks"],"sort":"price","allow_fallbacks":false}`;
    const expected = ` {"model":"${ROUTED_MODEL}","x":1,${provider}} \n\t`;
    expect(reply.status).toBe(200);
    expect(upstream.hits[0].body.toString("utf8")).toBe(expected);
    expect(upstream.hits[0].headers["content-length"]).toBe(String(Buffer.byteLength(expected)));
  });

  it.each<{
    label: string;
    providers?: Readonly<Record<string, readonly string[]>>;
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body: string;
  }>([
    { label: "an absent map", path: MESSAGES_PATH, body: `{"model":"${ROUTED_MODEL}"}` },
    { label: "an empty map", providers: {}, path: MESSAGES_PATH, body: `{"model":"${ROUTED_MODEL}"}` },
    {
      label: "a map name inherited from the prototype",
      providers: Object.create({ [ROUTED_MODEL]: ["x"] }) as Readonly<Record<string, readonly string[]>>,
      path: MESSAGES_PATH,
      body: `{"model":"${ROUTED_MODEL}"}`,
    },
    {
      label: "an inherited map name beside an own key",
      providers: Object.assign(Object.create({ [ROUTED_MODEL]: ["x"] }), {
        "other/model": ["y"],
      }) as Readonly<Record<string, readonly string[]>>,
      path: MESSAGES_PATH,
      body: `{"model":"${ROUTED_MODEL}"}`,
    },
    { label: "another model", providers: PROVIDERS, path: MESSAGES_PATH, body: `{"model":"other/model","x":1}` },
    { label: "a missing model", providers: PROVIDERS, path: MESSAGES_PATH, body: `{"messages":[]}` },
    {
      label: "an existing provider object",
      providers: PROVIDERS,
      path: MESSAGES_PATH,
      body: `{"model":"${ROUTED_MODEL}","provider":{"order":["x"]}}`,
    },
    {
      label: "an existing null provider",
      providers: PROVIDERS,
      path: MESSAGES_PATH,
      body: `{"model":"${ROUTED_MODEL}","provider":null}`,
    },
    { label: "a JSON array", providers: PROVIDERS, path: MESSAGES_PATH, body: `[{"model":"${ROUTED_MODEL}"}]` },
    { label: "a JSON string scalar", providers: PROVIDERS, path: MESSAGES_PATH, body: `"${ROUTED_MODEL}"` },
    { label: "JSON null", providers: PROVIDERS, path: MESSAGES_PATH, body: `null` },
    { label: "invalid JSON", providers: PROVIDERS, path: MESSAGES_PATH, body: `{"model":"${ROUTED_MODEL}"` },
    { label: "a non-JSON body", providers: PROVIDERS, path: MESSAGES_PATH, body: `model=${ROUTED_MODEL}` },
    {
      label: "a request Content-Encoding",
      providers: PROVIDERS,
      path: MESSAGES_PATH,
      headers: { "content-encoding": "identity" },
      body: `{"model":"${ROUTED_MODEL}"}`,
    },
    {
      label: "count_tokens with a query",
      providers: PROVIDERS,
      path: "/api/v1/messages/count_tokens?beta=true",
      body: `{"model":"${ROUTED_MODEL}"}`,
    },
    {
      label: "a non-POST request",
      providers: PROVIDERS,
      path: MESSAGES_PATH,
      method: "PUT",
      body: `{"model":"${ROUTED_MODEL}"}`,
    },
  ])("forwards $label byte for byte unchanged", async ({ providers, method, path, headers, body }) => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, providers === undefined ? {} : { providers });

    const reply = await rawCall(meter, body, headers ?? {}, path, method);

    expect(reply.status).toBe(200);
    expect(upstream.hits).toHaveLength(1);
    expect(upstream.hits[0].method).toBe(method ?? "POST");
    expect(upstream.hits[0].body.equals(Buffer.from(body, "utf8"))).toBe(true);
  });

  it("rewrites a chunked request that has no Content-Length", async () => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-chunked"}`));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { providers: PROVIDERS });

    const chunks = [Buffer.from(`{"model":"${ROUTED_MODEL}",`), Buffer.from(`"stream":true`), Buffer.from(`}`)];
    const reply = await rawChunkedCall(meter, chunks, MESSAGES_PATH);

    expect(reply.status).toBe(200);
    const hit = upstream.hits[0];
    expect(JSON.parse(hit.body.toString("utf8"))).toEqual({
      model: ROUTED_MODEL,
      stream: true,
      provider: { only: ["deepinfra/turbo", "fireworks"], sort: "price", allow_fallbacks: false },
    });
    expect(hit.headers["content-length"]).toBe(String(hit.body.length));
  });

  it("rewrites a chunked body of exactly the copy cap", async () => {
    const body = makeCappedBody(0);
    expect(body.length).toBe(COPY_CAP);
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { providers: PROVIDERS });

    const chunks = [body.subarray(0, 1024 * 1024), body.subarray(1024 * 1024, 8 * 1024 * 1024), body.subarray(8 * 1024 * 1024)];
    const reply = await rawChunkedCall(meter, chunks, MESSAGES_PATH);

    expect(reply.status).toBe(200);
    const hit = upstream.hits[0];
    expect(JSON.parse(hit.body.toString("utf8")).provider).toEqual({
      only: ["deepinfra/turbo", "fireworks"],
      sort: "price",
      allow_fallbacks: false,
    });
    expect(hit.headers["content-length"]).toBe(String(hit.body.length));
  });

  it("forwards a chunked body over the copy cap unchanged, including the buffered prefix", async () => {
    const body = makeCappedBody(1);
    expect(body.length).toBe(COPY_CAP + 1);
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { providers: PROVIDERS });

    // The first two chunks are buffered; the third overflows the cap and must replay them intact.
    const chunks = [
      body.subarray(0, 1024 * 1024),
      body.subarray(1024 * 1024, 2 * 1024 * 1024),
      body.subarray(2 * 1024 * 1024),
    ];
    const reply = await rawChunkedCall(meter, chunks, MESSAGES_PATH);

    expect(reply.status).toBe(200);
    expect(upstream.hits[0].body.equals(body)).toBe(true);
  });

  it("orders calls by request arrival when an earlier eligible body is still uploading", async () => {
    const upstream = await fakeUpstream((req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "x-generation-id": req.url.includes("/messages") ? "gen-buffered" : "gen-bypass",
      });
      res.end("{}");
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url, { providers: PROVIDERS });
    const target = new URL(meter.baseUrl);

    // The first request arrives but holds its body open, so buffering cannot start forwarding it.
    let firstRequest!: http.ClientRequest;
    const firstResponse = new Promise<void>((resolve, reject) => {
      firstRequest = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: MESSAGES_PATH,
          method: "POST",
          headers: { "content-type": "application/json" },
        },
        (response) => {
          response.resume();
          response.on("end", () => resolve());
          response.on("error", reject);
        },
      );
      firstRequest.on("error", reject);
      firstRequest.write(`{"model":"${ROUTED_MODEL}"`);
    });

    // Wait until the meter has registered the first request, then let a later bypass request
    // forward and finish while the first body is still incomplete.
    await vi.waitFor(() => expect(meter.calls()).toHaveLength(1));
    await rawCall(meter, "{}", {}, "/api/v1/responses");
    firstRequest.end(`}`);

    await firstResponse;
    expect(meter.calls()).toEqual([
      { generationId: "gen-buffered", costUsd: null },
      { generationId: "gen-bypass", costUsd: null },
    ]);
  });

  it("never logs a request body it rewrites", async () => {
    const logs = captureLogs();
    const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-silent"}`));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { providers: PROVIDERS });

    await rawCall(
      meter,
      `{"model":"${ROUTED_MODEL}","secret":"body-sentinel"}`,
      { authorization: "Bearer auth-header-sentinel" },
      MESSAGES_PATH,
    );

    const text = logs.flat().map(String).join("\n");
    for (const sentinel of ["body-sentinel", "auth-header-sentinel"]) expect(text).not.toContain(sentinel);
    expect(logs).toEqual([]);
  });

  /**
   * Makes the meter's own upstream request throw synchronously, as ClientRequest does for a
   * request target it refuses. The test's client calls a different port, so it still reaches the
   * meter; a Node server rejects such a target before the handler, which is why the throw lives here.
   */
  function refuseUpstreamRequests(upstreamPort: number): void {
    const genuine = http.request;
    vi.spyOn(http, "request").mockImplementation(((options: http.RequestOptions, callback?: (res: http.IncomingMessage) => void) => {
      if (Number(options.port) === upstreamPort) throw new TypeError("Request path contains unescaped characters");
      return genuine(options, callback);
    }) as typeof http.request);
  }

  it("answers 502 Bad gateway when a buffered POST target is refused at end of body", async () => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const logs = captureLogs();
    refuseUpstreamRequests(Number(new URL(upstream.url).port));
    const meter = await start(upstream.url, { providers: PROVIDERS });

    const reply = await rawCall(meter, `{"model":"${ROUTED_MODEL}"}`, {}, MESSAGES_PATH);

    expect(reply.status).toBe(502);
    expect(reply.bytes.toString("utf8")).toBe("Bad gateway");
    expect(logs).toEqual([[FIXED_ERROR_LOG]]);
    // The request never began forwarding, so it leaves no call entry.
    expect(meter.calls()).toEqual([]);
  });

  it("answers 502 Bad gateway when a buffered POST target is refused over the copy cap", async () => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const logs = captureLogs();
    refuseUpstreamRequests(Number(new URL(upstream.url).port));
    const meter = await start(upstream.url, { providers: PROVIDERS });

    const body = makeCappedBody(1);
    const reply = await rawChunkedCall(meter, [
      body.subarray(0, 1024 * 1024),
      body.subarray(1024 * 1024, 2 * 1024 * 1024),
      body.subarray(2 * 1024 * 1024),
    ], MESSAGES_PATH);

    expect(reply.status).toBe(502);
    expect(reply.bytes.toString("utf8")).toBe("Bad gateway");
    expect(logs).toEqual([[FIXED_ERROR_LOG]]);
    expect(meter.calls()).toEqual([]);
  });
});
