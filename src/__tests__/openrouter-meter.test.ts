import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { spliceAddedKeys, startOpenRouterMeter, type OpenRouterMeter, type StartOpenRouterMeterOptions } from "../pipeline/openrouter-meter.js";
import { sanitizeProviderUse } from "../pipeline/types.js";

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

/** The host's first non-internal IPv4 address, or undefined when it has none. On CI its absence
 *  fails the test: the loopback-only proof needs an outside address, and skipping the probe
 *  there would let a wildcard bind pass. */
function outsideIPv4Address(): string | undefined {
  const address = Object.values(os.networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
  if (!address && process.env.CI) {
    throw new Error("CI host has no non-internal IPv4 address, so the loopback-only probe cannot run");
  }
  return address;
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

  it("forwards direct credentials unchanged without a session header or credential logs", async () => {
    const logs = ["log", "warn", "error", "info", "debug"].map((method) =>
      vi.spyOn(console, method as "log").mockImplementation(() => {}));
    const upstream = await fakeUpstream((_req, res) => replyJson(res, '{"usage":{}}'));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: { x: { metadata: { test: "direct" } } } });
    const authorization = "Bearer synthetic-direct-token-0000";
    const apiKey = "synthetic-direct-api-key-0000";
    expect((await call(meter, '{"model":"x"}', { authorization, "x-api-key": apiKey })).status).toBe(200);
    expect(upstream.hits[0].headers.authorization).toBe(authorization);
    expect(upstream.hits[0].headers["x-api-key"]).toBe(apiKey);
    expect(upstream.hits[0].headers).not.toHaveProperty("x-session-id");
    expect(JSON.parse(upstream.hits[0].body.toString())).toEqual({ model: "x", metadata: { test: "direct" } });
    const logged = JSON.stringify(logs.flatMap((log) => log.mock.calls));
    expect(logged).not.toContain(authorization);
    expect(logged).not.toContain(apiKey);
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
    // A refused reply (400 or more) leaves no call entry, so it cannot hide a good call's cost.
    expect(meter.calls()).toEqual([]);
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
    // Prove loopback-only by behavior: a connection to another address of this host is refused.
    // A bind probe would test the platform's bind rules instead (macOS allows a wildcard bind
    // beside a loopback listener), so it would not prove anything about the meter.
    const outsideAddress = outsideIPv4Address();
    if (outsideAddress) {
      await new Promise<void>((resolve, reject) => {
        const socket = net.createConnection({ host: outsideAddress, port: Number(port) });
        socket.once("error", (error: NodeJS.ErrnoException) => {
          socket.destroy();
          if (error.code === "ECONNREFUSED") resolve();
          else reject(new Error(`expected ECONNREFUSED from ${outsideAddress}:${port}, got ${error.code ?? error.message}`));
        });
        socket.once("connect", () => {
          socket.destroy();
          reject(new Error(`meter accepted a connection on ${outsideAddress}:${port}`));
        });
      });
    }
    // Off CI, a host with no non-internal IPv4 address skips only the outside-address probe; the
    // loopback hostname check, the loopback request and the close/rebind checks below still run.
    // On CI the missing address is a failure (outsideIPv4Address throws), since a skipped probe
    // cannot prove the meter refused a connection it never tried.

    await meter.close();
    const probe = http.createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(Number(port), "127.0.0.1", () => resolve());
    });
    await closeServer(probe);
  });

  it("fails rather than skips the loopback-only probe on a CI host with no outside IPv4 address", () => {
    vi.spyOn(os, "networkInterfaces").mockReturnValue({
      lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
    });
    vi.stubEnv("CI", "true");
    try {
      expect(() => outsideIPv4Address()).toThrow("CI host has no non-internal IPv4 address");
    } finally {
      vi.unstubAllEnvs();
    }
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

  const ADDED_MODEL = "moonshotai/kimi-k3";
  const OTHER_MODEL = "anthropic/claude-sonnet-4-6";
  const ADD_BODY: Record<string, Record<string, unknown>> = {
    [ADDED_MODEL]: { provider: { only: ["deepinfra/turbo", "fireworks"] }, temperature: 0 },
  };
  const ADDED_PROVIDER = `"provider":{"only":["deepinfra/turbo","fireworks"]}`;
  const MESSAGES_PATH = "/api/v1/messages?beta=true";
  const COPY_CAP = 16 * 1024 * 1024;
  const REFUSAL_BODY =
    `{"error":{"type":"invalid_request_error","message":"model settings could not be applied to this request"}}`;

  /** A valid JSON object body of exactly the copy cap plus `extraBytes`. */
  const makeCappedBody = (extraBytes: number): Buffer => {
    const prefix = `{"model":"${ADDED_MODEL}","pad":"`;
    const suffix = `"}`;
    const padding = COPY_CAP + extraBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
    return Buffer.from(`${prefix}${"x".repeat(padding)}${suffix}`, "utf8");
  };

  it.each([MESSAGES_PATH, "/api/v1/chat/completions", "/api/v1/responses"])(
    "adds every missing key to a mapped model on %s and preserves every original byte",
    async (path) => {
      const sent = `{"model":"${ADDED_MODEL}","max_tokens":64,"temperature":null,"note":"keep ✓"}`;
      const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-added","usage":{"cost":"0.02"}}`));
      servers.push(upstream.server);
      const meter = await start(upstream.url, { addBody: ADD_BODY });

      const reply = await rawCall(meter, sent, {}, path);

      expect(reply.status).toBe(200);
      expect(upstream.hits).toHaveLength(1);
      const hit = upstream.hits[0];
      expect(hit.url).toBe(path);
      const expected = `${sent.slice(0, -1)},${ADDED_PROVIDER}}`;
      expect(hit.body.toString("utf8")).toBe(expected);
      // The missing provider key is appended; the existing null temperature is untouched.
      expect(Object.keys(JSON.parse(hit.body.toString("utf8"))).at(-1)).toBe("provider");
      expect(JSON.parse(hit.body.toString("utf8")).temperature).toBeNull();
      // Every byte before the final brace is the client's own.
      expect(hit.body.subarray(0, Buffer.byteLength(sent) - 1).equals(Buffer.from(sent).subarray(0, -1))).toBe(true);
      expect(hit.headers["content-length"]).toBe(String(Buffer.byteLength(expected)));
      expect(hit.headers["content-length"]).not.toBe(String(Buffer.byteLength(sent)));
      expect(meter.calls()).toEqual([{ generationId: "gen-added", costUsd: "0.02" }]);
    },
  );

  it("inserts missing keys before the closing brace and keeps trailing whitespace", async () => {
    const sent = ` {"model":"${ADDED_MODEL}","x":1} \n\t`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });

    const reply = await rawCall(meter, sent, {}, MESSAGES_PATH);

    const expected = ` {"model":"${ADDED_MODEL}","x":1,${ADDED_PROVIDER},"temperature":0} \n\t`;
    expect(reply.status).toBe(200);
    expect(upstream.hits[0].body.toString("utf8")).toBe(expected);
    expect(upstream.hits[0].headers["content-length"]).toBe(String(Buffer.byteLength(expected)));
  });

  it("forwards the original bytes when every listed key is already present", async () => {
    const sent = `{"model":"${ADDED_MODEL}","provider":{"custom":true},"temperature":3}`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });

    const reply = await rawCall(meter, sent, {}, MESSAGES_PATH);

    expect(reply.status).toBe(200);
    expect(upstream.hits[0].body.equals(Buffer.from(sent))).toBe(true);
    expect(upstream.hits[0].headers["content-length"]).toBe(String(Buffer.byteLength(sent)));
  });

  it("tests body and map keys as own keys, including prototype names", async () => {
    // JSON.parse creates own `__proto__` and `toString` properties, unlike an object literal.
    const entry = JSON.parse('{"toString":"added","__proto__":{"nested":true}}') as Record<string, unknown>;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: { [ADDED_MODEL]: entry } });

    const sent = `{"model":"${ADDED_MODEL}","toString":"body-own"}`;
    const reply = await rawCall(meter, sent, {}, MESSAGES_PATH);

    expect(reply.status).toBe(200);
    const body = upstream.hits[0].body.toString("utf8");
    // An inherited `toString` does not make the key present: it is added as an own key.
    expect(body).toBe(`{"model":"${ADDED_MODEL}","toString":"body-own","__proto__":{"nested":true}}`);
    expect(JSON.parse(body).__proto__).toEqual({ nested: true });
    expect(JSON.parse(body).toString).toBe("body-own");
  });

  it("splices into an empty object without a leading comma", () => {
    expect(spliceAddedKeys(Buffer.from("{}"), {}, { a: 1 })?.toString("utf8")).toBe(`{"a":1}`);
    expect(spliceAddedKeys(Buffer.from("{ }"), {}, { a: 1 })?.toString("utf8")).toBe(`{ "a":1}`);
    // Nothing to add leaves the bytes for the caller to forward untouched.
    expect(spliceAddedKeys(Buffer.from(`{"a":1}`), { a: 1 }, { a: 2 })).toBeNull();
  });

  it.each([
    { label: "an absent map", addBody: undefined },
    { label: "an empty map", addBody: {} },
    {
      label: "a map with only an inherited name",
      addBody: Object.create({ [ADDED_MODEL]: { provider: { only: ["x"] } } }) as Record<string, Record<string, unknown>>,
    },
  ])("does not buffer or refuse a model path with $label", async ({ addBody }) => {
    const sent = `not json for ${ADDED_MODEL}`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, addBody === undefined ? {} : { addBody });

    const reply = await rawCall(meter, sent, {}, MESSAGES_PATH);

    expect(reply.status).toBe(200);
    expect(upstream.hits).toHaveLength(1);
    expect(upstream.hits[0].body.equals(Buffer.from(sent))).toBe(true);
  });

  it("forwards a request for an unlisted model with the original bytes and a buffered length", async () => {
    const sent = `{"model":"${OTHER_MODEL}","stream":true}`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });

    const reply = await rawCall(meter, sent, {}, MESSAGES_PATH);

    expect(reply.status).toBe(200);
    expect(upstream.hits[0].body.equals(Buffer.from(sent))).toBe(true);
    expect(upstream.hits[0].headers["content-length"]).toBe(String(Buffer.byteLength(sent)));
  });

  it("recalculates Content-Length for an unlisted model sent chunked", async () => {
    const chunks = [Buffer.from(`{"model":"${OTHER_MODEL}",`), Buffer.from(`"stream":true`), Buffer.from(`}`)];
    const original = Buffer.concat(chunks);
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });

    const reply = await rawChunkedCall(meter, chunks, MESSAGES_PATH);

    expect(reply.status).toBe(200);
    expect(upstream.hits[0].body.equals(original)).toBe(true);
    expect(upstream.hits[0].headers["content-length"]).toBe(String(original.length));
  });

  it("does not match a model whose name is an inherited map entry", async () => {
    const addBody = Object.assign(Object.create({ [ADDED_MODEL]: { provider: { only: ["x"] } } }), {
      [OTHER_MODEL]: { temperature: 1 },
    }) as Record<string, Record<string, unknown>>;
    const sent = `{"model":"${ADDED_MODEL}"}`;
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody });

    const reply = await rawCall(meter, sent, {}, MESSAGES_PATH);

    expect(reply.status).toBe(200);
    expect(upstream.hits[0].body.equals(Buffer.from(sent))).toBe(true);
  });

  it("streams a GET and a count_tokens POST unchanged", async () => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });

    const getBody = `{"model":"${ADDED_MODEL}"}`;
    // Node's client only sends a GET body when the length is set explicitly.
    await rawCall(meter, getBody, { "content-length": String(Buffer.byteLength(getBody)) }, MESSAGES_PATH, "GET");
    const countBody = `{"model":"${ADDED_MODEL}","messages":[]}`;
    await rawCall(meter, countBody, {}, "/api/v1/messages/count_tokens?beta=true");

    expect(upstream.hits).toHaveLength(2);
    expect(upstream.hits[0].method).toBe("GET");
    expect(upstream.hits[0].body.equals(Buffer.from(getBody))).toBe(true);
    expect(upstream.hits[1].method).toBe("POST");
    expect(upstream.hits[1].body.equals(Buffer.from(countBody))).toBe(true);
  });

  it.each<{ label: string; headers: Record<string, string>; body: string }>([
    { label: "a Content-Encoding header", headers: { "content-encoding": "identity" }, body: `{"model":"${ADDED_MODEL}"}` },
    { label: "malformed JSON", headers: {}, body: `{"model":"${ADDED_MODEL}"` },
    { label: "a JSON array", headers: {}, body: `[{"model":"${ADDED_MODEL}"}]` },
    { label: "JSON null", headers: {}, body: `null` },
    { label: "a JSON string scalar", headers: {}, body: `"${ADDED_MODEL}"` },
    { label: "a JSON number", headers: {}, body: `42` },
  ])("refuses a model path with $label and sends nothing upstream", async ({ headers, body }) => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });

    const reply = await rawCall(meter, body, headers, MESSAGES_PATH);

    expect(reply.status).toBe(400);
    expect(reply.bytes.toString("utf8")).toBe(REFUSAL_BODY);
    expect(reply.headers["content-type"]).toBe("application/json");
    expect(upstream.hits).toHaveLength(0);
    expect(meter.refused()).toBe(true);
    expect(meter.settingsProblem()).toBe(headers["content-encoding"] ? "refused.content_encoding" : "refused.not_json_object");
    // A refused request is absent from calls().
    expect(meter.calls()).toEqual([]);
  });

  it("reports the meter's network-failure 502 for a saved model", async () => {
    const upstream = await fakeUpstream((_req, res) => { res.destroy(); });
    servers.push(upstream.server);
    captureLogs();
    const meter = await start(upstream.url, { addBody: ADD_BODY });
    const reply = await rawCall(meter, JSON.stringify({ model: ADDED_MODEL }), {}, MESSAGES_PATH);
    expect(reply.status).toBe(502);
    expect(meter.settingsProblem()).toBe("upstream.502");
    expect(meter.refused()).toBe(false);
  });

  it("keeps settingsProblem() null when the client closes before an answer", async () => {
    let requests = 0;
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
    const upstream = await fakeUpstream(async (_req, res) => {
      requests += 1;
      if (requests > 1) {
        replyJson(res, "{}");
        return;
      }
      // Never answer; the meter destroys this connection when the client aborts.
      res.on("close", upstreamClosed);
      await new Promise(() => {});
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });

    const controller = new AbortController();
    const pending = fetch(`${meter.baseUrl}/messages`, {
      method: "POST",
      body: JSON.stringify({ model: ADDED_MODEL }),
      signal: controller.signal,
    }).catch(() => undefined);
    await vi.waitFor(() => expect(upstream.hits).toHaveLength(1));
    controller.abort();
    await pending;
    await closed;

    // A successful follow-up call fences the event loop: the upstream error from the abort
    // has been processed by the time it answers, so the reading is not a race.
    await rawCall(meter, JSON.stringify({ model: ADDED_MODEL }), {}, MESSAGES_PATH);
    expect(meter.settingsProblem()).toBeNull();
  });

  it("keeps an earlier saved-model problem when a later client closes before an answer", async () => {
    let requests = 0;
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
    const upstream = await fakeUpstream(async (_req, res) => {
      requests += 1;
      if (requests === 1) {
        replyJson(res, "{}", 500);
        return;
      }
      if (requests > 2) {
        replyJson(res, "{}");
        return;
      }
      res.on("close", upstreamClosed);
      await new Promise(() => {});
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });

    await rawCall(meter, JSON.stringify({ model: ADDED_MODEL }), {}, MESSAGES_PATH);
    expect(meter.settingsProblem()).toBe("upstream.500");

    const controller = new AbortController();
    const pending = fetch(`${meter.baseUrl}/messages`, {
      method: "POST",
      body: JSON.stringify({ model: ADDED_MODEL }),
      signal: controller.signal,
    }).catch(() => undefined);
    await vi.waitFor(() => expect(upstream.hits).toHaveLength(2));
    controller.abort();
    await pending;
    await closed;

    await rawCall(meter, JSON.stringify({ model: ADDED_MODEL }), {}, MESSAGES_PATH);
    expect(meter.settingsProblem()).toBe("upstream.500");
  });

  it("keeps the last saved-model error across retries and gives the first refusal precedence", async () => {
    let status = 400;
    const upstream = await fakeUpstream((_req, res) => { res.statusCode = status; res.end("{}"); });
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });
    expect(meter.settingsProblem()).toBeNull();
    await rawCall(meter, '{"model":"unmatched"}', {}, MESSAGES_PATH);
    expect(meter.settingsProblem()).toBeNull();
    for (status of [400, 500]) {
      await rawCall(meter, JSON.stringify({ model: ADDED_MODEL }), {}, MESSAGES_PATH);
      expect(meter.settingsProblem()).toBe(`upstream.${status}`);
    }
    status = 200;
    await rawCall(meter, JSON.stringify({ model: ADDED_MODEL }), {}, MESSAGES_PATH);
    expect(meter.settingsProblem()).toBe("upstream.500");
    expect(meter.refused()).toBe(false);
    await rawCall(meter, "{}", { "content-encoding": "identity" }, MESSAGES_PATH);
    await rawCall(meter, "[ ]", {}, MESSAGES_PATH);
    status = 500;
    await rawCall(meter, JSON.stringify({ model: ADDED_MODEL }), {}, MESSAGES_PATH);
    expect(meter.settingsProblem()).toBe("refused.content_encoding");
    expect(meter.refused()).toBe(true);
  });

  it("refuses a model-path body larger than the copy cap and sends nothing upstream", async () => {
    const body = makeCappedBody(1);
    expect(body.length).toBe(COPY_CAP + 1);
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });

    const reply = await rawChunkedCall(meter, [
      body.subarray(0, 1024 * 1024),
      body.subarray(1024 * 1024, 2 * 1024 * 1024),
      body.subarray(2 * 1024 * 1024),
    ], MESSAGES_PATH);

    expect(reply.status).toBe(400);
    expect(reply.bytes.toString("utf8")).toBe(REFUSAL_BODY);
    expect(meter.settingsProblem()).toBe("refused.too_large");
    expect(upstream.hits).toHaveLength(0);
    expect(meter.calls()).toEqual([]);
  });

  it("applies settings to a model-path body of exactly the copy cap", async () => {
    const body = makeCappedBody(0);
    expect(body.length).toBe(COPY_CAP);
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });

    const reply = await rawChunkedCall(meter, [
      body.subarray(0, 1024 * 1024),
      body.subarray(1024 * 1024, 8 * 1024 * 1024),
      body.subarray(8 * 1024 * 1024),
    ], MESSAGES_PATH);

    expect(reply.status).toBe(200);
    expect(upstream.hits).toHaveLength(1);
    const hit = upstream.hits[0];
    expect(JSON.parse(hit.body.toString("utf8")).provider).toEqual({ only: ["deepinfra/turbo", "fireworks"] });
    expect(hit.headers["content-length"]).toBe(String(hit.body.length));
  });

  it("keeps arrival order in calls() when a later buffered upload finishes first", async () => {
    const upstream = await fakeUpstream((req, res) => {
      const id = req.body.includes("first") ? "gen-first" : "gen-second";
      res.writeHead(200, { "content-type": "application/json", "x-generation-id": id });
      res.end("{}");
    });
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });
    const target = new URL(meter.baseUrl);

    // The first request arrives but holds its body open, so it cannot start forwarding.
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
      firstRequest.write(`{"model":"${ADDED_MODEL}","which":"first"`);
    });

    await vi.waitFor(() => expect(meter.calls()).toHaveLength(1));
    // The second, complete request forwards and finishes while the first is still uploading.
    await rawCall(meter, `{"model":"${ADDED_MODEL}","which":"second"}`, {}, MESSAGES_PATH);
    firstRequest.end(`}`);

    await firstResponse;
    expect(meter.calls()).toEqual([
      { generationId: "gen-first", costUsd: null },
      { generationId: "gen-second", costUsd: null },
    ]);
  });

  it("removes a buffered call that closes before its forward starts", async () => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });
    const target = new URL(meter.baseUrl);

    const request = http.request({
      hostname: target.hostname,
      port: target.port,
      path: MESSAGES_PATH,
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    request.on("error", () => {});
    request.write(`{"model":"${ADDED_MODEL}"`);

    await vi.waitFor(() => expect(meter.calls()).toHaveLength(1));
    request.destroy();

    await vi.waitFor(() => expect(meter.calls()).toHaveLength(0));
    expect(upstream.hits).toHaveLength(0);
  });

  it("never logs a body, header value or configured key from the buffered path", async () => {
    const logs = captureLogs();
    const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"id":"gen-silent"}`));
    servers.push(upstream.server);
    const meter = await start(upstream.url, { addBody: ADD_BODY });

    await rawCall(
      meter,
      `{"model":"${ADDED_MODEL}","secret":"body-sentinel"}`,
      { authorization: "Bearer auth-header-sentinel" },
      MESSAGES_PATH,
    );

    const text = logs.flat().map(String).join("\n");
    for (const sentinel of ["body-sentinel", "auth-header-sentinel", "deepinfra/turbo", ADDED_MODEL]) {
      expect(text).not.toContain(sentinel);
    }
    expect(logs).toEqual([]);
  });

  /**
   * Makes the meter's own upstream request throw synchronously, as ClientRequest does for a request
   * target it refuses. The test's client calls a different port, so it still reaches the meter; a
   * Node server rejects such a target before the handler, which is why the throw lives here.
   */
  function refuseUpstreamRequests(upstreamPort: number): void {
    const genuine = http.request;
    vi.spyOn(http, "request").mockImplementation(((options: http.RequestOptions, callback?: (res: http.IncomingMessage) => void) => {
      if (Number(options.port) === upstreamPort) throw new TypeError("Request path contains unescaped characters");
      return genuine(options, callback);
    }) as typeof http.request);
  }

  it("answers 502 Bad gateway when a buffered forward starts and throws", async () => {
    const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
    servers.push(upstream.server);
    const logs = captureLogs();
    refuseUpstreamRequests(Number(new URL(upstream.url).port));
    const meter = await start(upstream.url, { addBody: ADD_BODY });

    const reply = await rawCall(meter, `{"model":"${ADDED_MODEL}"}`, {}, MESSAGES_PATH);

    expect(reply.status).toBe(502);
    expect(meter.settingsProblem()).toBe("upstream.502");
    expect(reply.bytes.toString("utf8")).toBe("Bad gateway");
    expect(logs).toEqual([[FIXED_ERROR_LOG]]);
    // The request never began forwarding, so it leaves no call entry.
    expect(meter.calls()).toEqual([]);
  });

  describe("dropToolResultErrors", () => {
    const MSG = "/api/v1/messages?beta=true";
    const toolResult = (extra: Record<string, unknown>) => ({ type: "tool_result", tool_use_id: "t", content: "failed ✓", ...extra });
    const sample = (): Record<string, unknown> => ({
      model: "m/x",
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Edit", input: { is_error: true, note: "is_error" } }] },
        {
          role: "user",
          content: [
            toolResult({ is_error: true }),
            toolResult({ is_error: false }),
            toolResult({ is_error: "yes" }),
            toolResult({}),
            { type: "text", text: 'the word "is_error" stays', is_error: true },
            { type: "tool_result", tool_use_id: "n", content: [toolResult({ is_error: true })] },
          ],
        },
      ],
    });
    const echo = async () => {
      const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
      servers.push(upstream.server);
      return upstream;
    };

    it("removes only the own key of direct tool-result blocks and sends the exact length", async () => {
      const upstream = await echo();
      const meter = await start(upstream.url, { dropToolResultErrors: true });
      const reply = await rawCall(meter, JSON.stringify(sample()), {}, MSG);
      expect(reply.status).toBe(200);
      const received = upstream.hits[0].body;
      expect(upstream.hits[0].headers["content-length"]).toBe(String(received.length));
      const expected = sample() as { messages: { content: Record<string, unknown>[] }[] };
      for (const block of expected.messages[1].content.slice(0, 3)) delete block.is_error;
      expect(JSON.parse(received.toString("utf8"))).toEqual(expected);
      expect(received.toString("utf8")).toContain('"input":{"is_error":true,"note":"is_error"}');
      expect(meter.refused()).toBe(false);
    });

    it.each([
      ["no key in a tool result", JSON.stringify({ model: "m", messages: [{ role: "user", content: [toolResult({})] }] }, null, 2)],
      ["a nested-only key", ` {"model":"m","messages":[{"content":[{"type":"text","is_error":true,"t":"é"}]}]} `],
    ])("sends the original bytes for %s", async (_name, body) => {
      const upstream = await echo();
      const meter = await start(upstream.url, { dropToolResultErrors: true });
      await rawCall(meter, body, {}, MSG);
      expect(upstream.hits[0].body.toString("utf8")).toBe(body);
    });

    it("sends the original bytes when the option is off", async () => {
      const upstream = await echo();
      const meter = await start(upstream.url);
      const body = JSON.stringify(sample());
      await rawCall(meter, body, {}, MSG);
      expect(upstream.hits[0].body.toString("utf8")).toBe(body);
    });

    it("keeps the original bytes of an unlisted model when nothing is removed", async () => {
      const upstream = await echo();
      const meter = await start(upstream.url, { dropToolResultErrors: true, addBody: ADD_BODY });
      const body = `{ "model": "${OTHER_MODEL}",  "messages": [] }`;
      await rawCall(meter, body, {}, MSG);
      expect(upstream.hits[0].body.toString("utf8")).toBe(body);
    });

    it("removes the key and adds the saved settings in one request", async () => {
      const upstream = await echo();
      const meter = await start(upstream.url, { dropToolResultErrors: true, addBody: ADD_BODY });
      const body = { model: ADDED_MODEL, messages: [{ role: "user", content: [toolResult({ is_error: true })] }] };
      await rawCall(meter, JSON.stringify(body), {}, MSG);
      const received = upstream.hits[0].body;
      expect(JSON.parse(received.toString("utf8"))).toEqual({
        model: ADDED_MODEL,
        messages: [{ role: "user", content: [toolResult({})] }],
        provider: { only: ["deepinfra/turbo", "fireworks"] },
        temperature: 0,
      });
      expect(upstream.hits[0].headers["content-length"]).toBe(String(received.length));
    });

    it.each([
      ["a Content-Encoding header", "{}", { "content-encoding": "identity" }],
      ["a body that is not JSON", "not json", {}],
      ["an array body", "[ 1 ]", {}],
      ["a scalar body", "7", {}],
    ])("forwards %s as it arrived when no settings are saved", async (_name, body, headers) => {
      const upstream = await echo();
      const meter = await start(upstream.url, { dropToolResultErrors: true });
      const reply = await rawCall(meter, body, headers, MSG);
      expect(reply.status).toBe(200);
      expect(upstream.hits[0].body.toString("utf8")).toBe(body);
      expect(meter.refused()).toBe(false);
    });

    it("forwards an over-cap chunked body complete, once, with no settings saved", async () => {
      const upstream = await echo();
      const meter = await start(upstream.url, { dropToolResultErrors: true });
      const parts: Buffer[] = [];
      for (let i = 0; i < 18; i++) parts.push(Buffer.alloc(1024 * 1024, 97 + i));
      parts.push(Buffer.from("tail"));
      const reply = await rawChunkedCall(meter, parts, MSG);
      expect(reply.status).toBe(200);
      expect(upstream.hits[0].body.equals(Buffer.concat(parts))).toBe(true);
      expect(meter.refused()).toBe(false);
    });

    it.each([
      ["/api/v1/responses", "POST"],
      ["/api/v1/chat/completions", "POST"],
      ["/api/v1/messages/count_tokens", "POST"],
      ["/api/v1/messages", "GET"],
    ])("streams %s (%s) unchanged", async (path, method) => {
      const upstream = await echo();
      const meter = await start(upstream.url, { dropToolResultErrors: true });
      const body = method === "GET" ? "" : JSON.stringify(sample());
      await rawCall(meter, body, { "content-encoding": "identity" }, path, method);
      expect(upstream.hits[0].body.toString("utf8")).toBe(body);
      expect(meter.refused()).toBe(false);
    });

    it("sends the original bytes, not a 502, when the removal fails, and still adds saved settings", async () => {
      const upstream = await echo();
      const meter = await start(upstream.url, { dropToolResultErrors: true, addBody: ADD_BODY });
      const body = JSON.stringify({ model: ADDED_MODEL, messages: [{ content: [toolResult({ is_error: true })] }] });
      const stringify = vi.spyOn(JSON, "stringify").mockImplementationOnce(() => {
        throw new Error("boom");
      });
      const reply = await rawCall(meter, body, {}, MSG);
      stringify.mockRestore();
      expect(reply.status).toBe(200);
      const received = JSON.parse(upstream.hits[0].body.toString("utf8"));
      expect(received.messages[0].content[0].is_error).toBe(true);
      expect(received.temperature).toBe(0);
    });
  });

  describe("provider use", () => {
    const MESSAGES = "/api/v1/messages";
    const RESPONSES = "/api/v1/responses";
    const CHAT = "/api/v1/chat/completions";

    // The real Messages stream carries the token counts under `message.usage` on the first event
    // and the last counts (and cost) on the root `usage` of `message_delta`.
    const messageStream = (metadata: Record<string, unknown>): string =>
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 0 } } })}\n\n` +
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 7, cost: "0.01" } })}\n\n` +
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop", openrouter_metadata: metadata })}\n\n`;

    const responsesStream = (metadata: Record<string, unknown>, id = "gen-r"): string =>
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id } })}\n\n` +
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id, usage: { input_tokens: 9, output_tokens: 4, cost: "0.02" }, openrouter_metadata: metadata } })}\n\n`;

    const good = (provider: string, generationTime: number, extra: Record<string, unknown> = {}) => ({
      attempts: [{ provider, model: "m", status: 200 }], generation_time: generationTime, ...extra,
    });

    const row = (over: Record<string, unknown>) => ({
      provider: null, status: null, error: null, recovered: false, calls: 1, generationId: null,
      tokensIn: null, tokensOut: null, costUsd: null, generationMs: null, ...over,
    });

    it("adds x-openrouter-metadata: enabled only when asked, keeping a caller header or empty value", async () => {
      const body = `{"id":"gen-header-meta","usage":{"cost":"0.01"}}`;
      const upstream = await fakeUpstream((_req, res) => replyJson(res, body));
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      expect((await call(meter, "{}")).bytes.toString("utf8")).toBe(body);
      await rawCall(meter, "{}", { "X-OpenRouter-Metadata": "caller-value" });
      await rawCall(meter, "{}", { "x-openrouter-metadata": "" });

      expect(upstream.hits[0].headers["x-openrouter-metadata"]).toBe("enabled");
      expect(upstream.hits[1].headers["x-openrouter-metadata"]).toBe("caller-value");
      expect(upstream.hits[2].headers["x-openrouter-metadata"]).toBe("");

      const plain = await start(upstream.url);
      await call(plain, "{}");
      expect(upstream.hits[3].headers["x-openrouter-metadata"]).toBeUndefined();
    });

    it.each([
      {
        label: "a Messages stream",
        path: MESSAGES,
        contentType: "text/event-stream",
        body: messageStream(good("Wafer", 1234)),
        expected: row({ provider: "Wafer", status: 200, tokensIn: 17, tokensOut: 7, costUsd: 0.01, generationMs: 1234 }),
      },
      {
        label: "a Responses stream",
        path: RESPONSES,
        contentType: "text/event-stream",
        body: responsesStream(good("Relace", 50)),
        expected: row({ provider: "Relace", status: 200, tokensIn: 9, tokensOut: 4, costUsd: 0.02, generationMs: 50 }),
      },
      {
        label: "a Chat Completions stream",
        path: CHAT,
        contentType: "text/event-stream",
        body: `data: ${JSON.stringify({
          choices: [{ delta: { content: "hi" } }],
          usage: { prompt_tokens: 8, completion_tokens: 3, cost: "0.03" },
          openrouter_metadata: good("Wafer", 75),
        })}\n\n`,
        expected: row({ provider: "Wafer", status: 200, tokensIn: 8, tokensOut: 3, costUsd: 0.03, generationMs: 75 }),
      },
      {
        label: "a non-streamed JSON reply",
        path: CHAT,
        contentType: "application/json",
        body: JSON.stringify({
          id: "gen-json",
          usage: { prompt_tokens: 6, completion_tokens: 2, cost: "0.04" },
          openrouter_metadata: good("Mistral", 10),
        }),
        expected: row({ provider: "Mistral", status: 200, tokensIn: 6, tokensOut: 2, costUsd: 0.04, generationMs: 10 }),
      },
    ])("$label gives one 200 row with its provider, tokens, cost and generation time", async ({ path, contentType, body, expected }) => {
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": contentType });
        res.end(body);
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      const reply = await rawCall(meter, "{}", {}, path);

      expect(reply.status).toBe(200);
      expect(reply.bytes.toString("utf8")).toBe(body);
      expect(meter.providerUse()).toEqual([expected]);
    });

    it("reads token counts from message.usage in a streamed Messages reply", async () => {
      const body =
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_1",
            // A cost here is not a generation cost: only the root usage supplies cost.
            usage: { input_tokens: 12, cache_read_input_tokens: 100, output_tokens: 0, cost: "0.99" },
          },
        })}\n\n` +
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          usage: { input_tokens: null, output_tokens: 15, cost: "0.02" },
        })}\n\n` +
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop", openrouter_metadata: good("Wafer", 40) })}\n\n`;
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(body);
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, MESSAGES);

      // 112 = input_tokens 12 + cache_read_input_tokens 100; the null input count in the later
      // event does not replace it, and `msg_1` is not a generation id.
      expect(meter.providerUse()).toEqual([
        row({ provider: "Wafer", status: 200, tokensIn: 112, tokensOut: 15, costUsd: 0.02, generationMs: 40 }),
      ]);
    });

    it("counts only POST requests to a model path", async () => {
      const upstream = await fakeUpstream((_req, res) => replyJson(res, `{"openrouter_metadata":${JSON.stringify(good("Wafer", 5))}}`));
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, "/api/v1/messages/count_tokens");
      await rawCall(meter, "", {}, MESSAGES, "GET");

      expect(meter.providerUse()).toEqual([]);
    });

    it("reports a refused 400 with its attempt provider, error text, header id and no recovery", async () => {
      const body = JSON.stringify({
        error: { message: "bad request" },
        openrouter_metadata: { attempts: [{ provider: "Mistral", model: "m", status: 400 }] },
      });
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(400, { "content-type": "application/json", "x-generation-id": "gen-refused" });
        res.end(body);
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      const reply = await rawCall(meter, "{}", {}, MESSAGES);

      expect(reply.status).toBe(400);
      expect(meter.calls()).toEqual([]);
      expect(meter.providerUse()).toEqual([
        row({ provider: "Mistral", status: 400, error: "bad request", generationId: "gen-refused" }),
      ]);
    });

    it("marks an earlier failed attempt recovered when a later provider answered", async () => {
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(messageStream({
          attempts: [
            { provider: "Wafer", model: "m", status: 503 },
            { provider: "Relace", model: "m", status: 200 },
          ],
          generation_time: 30,
        }));
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, MESSAGES);

      expect(meter.providerUse()).toEqual([
        row({ provider: "Wafer", status: 503, recovered: true }),
        row({ provider: "Relace", status: 200, tokensIn: 17, tokensOut: 7, costUsd: 0.01, generationMs: 30 }),
      ]);
    });

    it("reports a metadata-less 500 with a null provider and that status", async () => {
      const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}", 500));
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, MESSAGES);

      expect(meter.calls()).toEqual([]);
      expect(meter.providerUse()).toEqual([row({ status: 500 })]);
    });

    it("keeps the last observed value of each usage key and cost", async () => {
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 1, cost: "0.01" } })}\n\n` +
          `data: ${JSON.stringify({ usage: { prompt_tokens: 7, completion_tokens: 2, cost: "0.02" }, openrouter_metadata: good("Wafer", 4) })}\n\n`,
        );
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, CHAT);

      expect(meter.providerUse()).toEqual([
        row({ provider: "Wafer", status: 200, tokensIn: 7, tokensOut: 2, costUsd: 0.02, generationMs: 4 }),
      ]);
    });

    it("treats [DONE] as the last event of a Chat Completions stream", async () => {
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }], usage: { prompt_tokens: 4, completion_tokens: 1 } })}\n\n` +
          `data: [DONE]\n\n`,
        );
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, CHAT);

      expect(meter.providerUse()).toEqual([row({ status: 200, tokensIn: 4, tokensOut: 1 })]);
    });

    it("does not treat [DONE] as the last event of a Messages stream", async () => {
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: [DONE]\n\n`);
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, MESSAGES);

      // Messages ends on its own terminal event, so a bare [DONE] leaves no known status.
      expect(meter.providerUse()).toEqual([row({})]);
    });

    it("forwards a reply with malformed metadata and usage unchanged", async () => {
      const body = JSON.stringify({
        id: "gen-bad",
        usage: { prompt_tokens: -1, completion_tokens: "x", cost: "0.05" },
        openrouter_metadata: { attempts: "nope", endpoints: { available: "no" }, generation_time: "soon" },
      });
      const upstream = await fakeUpstream((_req, res) => replyJson(res, body));
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      const reply = await rawCall(meter, "{}", {}, CHAT);

      expect(reply.bytes.toString("utf8")).toBe(body);
      expect(meter.providerUse()).toEqual([row({ status: 200, costUsd: 0.05 })]);
    });

    it("keeps an odd attempt status and token count local to those fields", async () => {
      const body = JSON.stringify({
        error: { message: "boom" },
        usage: { input_tokens: -1 },
        openrouter_metadata: { attempts: [{ provider: "Wafer", model: "m", status: 503.5 }] },
      });
      const upstream = await fakeUpstream((_req, res) => replyJson(res, body));
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, MESSAGES);

      const rows = meter.providerUse();
      // 503.5 is not a whole status and -1 is not a token count: both become null, while the
      // provider and the error text stay. The list still passes the stored-result sanitizer.
      expect(rows).toEqual([row({ provider: "Wafer", status: null, error: "boom" })]);
      expect(sanitizeProviderUse(rows)).not.toBeNull();
    });

    it("ignores a fractional token count instead of dropping the rows", async () => {
      const body = JSON.stringify({
        usage: { prompt_tokens: 10.5, completion_tokens: 2, cost: "0.01" },
        openrouter_metadata: good("Wafer", 5),
      });
      const upstream = await fakeUpstream((_req, res) => replyJson(res, body));
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, CHAT);

      const rows = meter.providerUse();
      expect(rows).toEqual([
        row({ provider: "Wafer", status: 200, tokensIn: null, tokensOut: 2, costUsd: 0.01, generationMs: 5 }),
      ]);
      expect(sanitizeProviderUse(rows)).not.toBeNull();
    });

    it.each([
      {
        label: "response.failed",
        path: RESPONSES,
        contentType: "text/event-stream",
        body:
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "gen-failed" } })}\n\n` +
          `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "gen-failed", error: { message: "failed", code: 500 } } })}\n\n`,
        expected: row({ status: 500, error: "failed", generationId: "gen-failed" }),
      },
      {
        label: "a top-level chunk error with an attempt-status fallback",
        path: CHAT,
        contentType: "text/event-stream",
        body: `data: ${JSON.stringify({
          choices: [],
          error: { message: "oops" },
          openrouter_metadata: { attempts: [{ provider: "Wafer", model: "m", status: 503 }] },
        })}\n\n`,
        expected: row({ provider: "Wafer", status: 503, error: "oops" }),
      },
      {
        label: "a JSON error reply with an attempt-status fallback",
        path: CHAT,
        contentType: "application/json",
        body: JSON.stringify({
          error: { message: "done" },
          openrouter_metadata: { attempts: [{ provider: "Relace", model: "m", status: 502 }] },
        }),
        expected: row({ provider: "Relace", status: 502, error: "done" }),
      },
    ])("reports $label as a failed try after HTTP 200", async ({ path, contentType, body, expected }) => {
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": contentType });
        res.end(body);
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, path);

      expect(meter.providerUse()).toEqual([expected]);
    });

    it("reports a top-level string error after HTTP 200 as a failed try", async () => {
      const upstream = await fakeUpstream((_req, res) => replyJson(res, JSON.stringify({ error: "boom" })));
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, CHAT);

      // A string error has no code, so the failed try keeps no status.
      expect(meter.providerUse()).toEqual([row({ status: null, error: "boom" })]);
    });

    it("reports an error event in a started stream as a failed try with the error's code", async () => {
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 3 } } })}\n\n` +
          `event: error\ndata: ${JSON.stringify({ type: "error", error: { message: "boom", code: 503 } })}\n\n`,
        );
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, MESSAGES);

      expect(meter.providerUse()).toEqual([row({ status: 503, error: "boom" })]);
    });

    it.each([
      {
        label: "response.failed with a null error",
        path: RESPONSES,
        contentType: "text/event-stream",
        body:
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "gen-null-error" } })}\n\n` +
          `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "gen-null-error", error: null } })}\n\n`,
        expected: row({ generationId: "gen-null-error" }),
      },
      {
        label: "a response.failed JSON reply with a null error",
        path: RESPONSES,
        contentType: "application/json",
        body: JSON.stringify({ type: "response.failed", response: { error: null } }),
        expected: row({}),
      },
      {
        label: "a flat error event in a stream",
        path: RESPONSES,
        contentType: "text/event-stream",
        body: `event: error\ndata: ${JSON.stringify({ type: "error", code: "503", message: "flat sse" })}\n\n`,
        expected: row({ status: 503, error: "flat sse" }),
      },
      {
        label: "a flat error JSON reply",
        path: CHAT,
        contentType: "application/json",
        body: JSON.stringify({ type: "error", code: "502", message: "flat json" }),
        expected: row({ status: 502, error: "flat json" }),
      },
    ])("reports $label as a failed try", async ({ path, contentType, body, expected }) => {
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": contentType });
        res.end(body);
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, path);

      expect(meter.providerUse()).toEqual([expected]);
    });

    it.each([
      ["a negative code", -1],
      ["a fractional code", 1.5],
      ["an unsafe digit-string code", "99999999999999999999"],
    ])("ignores %s without dropping the rows", async (_label, code) => {
      const upstream = await fakeUpstream((_req, res) =>
        replyJson(res, JSON.stringify({ error: { message: "boom", code } })),
      );
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, MESSAGES);

      const rows = meter.providerUse();
      expect(rows).toEqual([row({ status: null, error: "boom" })]);
      expect(sanitizeProviderUse(rows)).not.toBeNull();
    });

    const id128 = `gen-${"a".repeat(124)}`;
    const id129 = `gen-${"a".repeat(125)}`;
    const genIdCases: Array<[string, { bodyId?: string; headerId?: string }, string | null]> = [
      ["a 128-character body id", { bodyId: id128 }, id128],
      ["a 129-character body id", { bodyId: id129 }, null],
      ["a 128-character header id", { headerId: id128 }, id128],
      ["a 129-character header id", { headerId: id129 }, null],
    ];
    it.each(genIdCases)("accepts %s only within the 128-character bound", async (_label, source, expected) => {
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, {
          "content-type": "application/json",
          ...(source.headerId ? { "x-generation-id": source.headerId } : {}),
        });
        res.end(JSON.stringify({ ...(source.bodyId ? { id: source.bodyId } : {}), error: { message: "boom" } }));
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, CHAT);

      const rows = meter.providerUse();
      expect(rows).toEqual([row({ status: null, error: "boom", generationId: expected })]);
      expect(sanitizeProviderUse(rows)).not.toBeNull();
    });

    it("keeps counting a repeat of a known error text after the 20-row cap", async () => {
      let index = 0;
      const upstream = await fakeUpstream((_req, res) => {
        const error = `failure-${index < 25 ? index : 0}`;
        index += 1;
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: { message: error },
          openrouter_metadata: { attempts: [{ provider: "Mistral", model: "m", status: 400 }] },
        }));
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      for (let callIndex = 0; callIndex < 30; callIndex++) await rawCall(meter, "{}", {}, MESSAGES);

      const rows = meter.providerUse();
      expect(rows.find((entry) => entry.error === "failure-0")?.calls).toBe(6);
    });

    it("stops at 50 rows and skips a try that would add another", async () => {
      let index = 0;
      const upstream = await fakeUpstream((_req, res) => {
        const provider = `p${index++}`;
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          openrouter_metadata: { attempts: [{ provider, model: "m", status: 400 }] },
        }));
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      for (let callIndex = 0; callIndex < 55; callIndex++) await rawCall(meter, "{}", {}, MESSAGES);

      const rows = meter.providerUse();
      expect(rows).toHaveLength(50);
      expect(sanitizeProviderUse(rows)).not.toBeNull();
    });

    it("keeps a cost reported before an error event in a status 200 stream", async () => {
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 1, cost: "0.01" } })}\n\n` +
          `data: ${JSON.stringify({ type: "error", code: 500, message: "boom" })}\n\n`,
        );
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, CHAT);

      expect(meter.calls()).toEqual([{ generationId: null, costUsd: "0.01" }]);
      expect(meter.providerUse()).toEqual([row({ status: 500, error: "boom", costUsd: 0.01 })]);
    });

    it("coalesces two identical refusals into one row with calls: 2", async () => {
      const body = JSON.stringify({
        error: { message: "bad request" },
        openrouter_metadata: { attempts: [{ provider: "Mistral", model: "m", status: 400 }] },
      });
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(body);
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      await rawCall(meter, "{}", {}, MESSAGES);
      await rawCall(meter, "{}", {}, MESSAGES);

      expect(meter.providerUse()).toEqual([
        row({ provider: "Mistral", status: 400, error: "bad request", calls: 2 }),
      ]);
    });

    it("counts a client close after response.completed", async () => {
      const completed = responsesStream(good("Wafer", 20), "gen-codex");
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(completed);
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      const response = await fetch(`${meter.baseUrl}/responses`, { method: "POST", body: "{}" });
      const reader = response.body!.getReader();
      await reader.read();
      await reader.cancel();

      await vi.waitFor(() => expect(meter.providerUse()).toEqual([
        row({ provider: "Wafer", status: 200, tokensIn: 9, tokensOut: 4, costUsd: 0.02, generationMs: 20 }),
      ]));
    });

    it("does not count a client close before the reply's last event", async () => {
      let closeUpstream!: () => void;
      const upstreamClosed = new Promise<void>((resolve) => { closeUpstream = resolve; });
      const created = `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "gen-early" } })}\n\n`;
      const upstream = await fakeUpstream(async (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(created);
        // The client aborts before the reply's last event, so none is ever sent.
        res.on("close", closeUpstream);
        await upstreamClosed;
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      const response = await fetch(`${meter.baseUrl}/responses`, { method: "POST", body: "{}" });
      const reader = response.body!.getReader();
      await reader.read();
      await reader.cancel();
      await upstreamClosed;

      expect(meter.providerUse()).toEqual([]);
    });

    it("reports an upstream break with no last event as a failed try with no status", async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const created = `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "gen-broken" } })}\n\n`;
      const upstream = await fakeUpstream(async (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(created);
        await held;
        res.destroy();
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      const response = await fetch(`${meter.baseUrl}/responses`, { method: "POST", body: "{}" });
      const reader = response.body!.getReader();
      await reader.read();
      release();
      await reader.read().catch(() => undefined);

      await vi.waitFor(() => expect(meter.providerUse()).toEqual([row({ generationId: "gen-broken" })]));
    });

    it("counts nothing when the client stops before any answer", async () => {
      let upstreamClosed!: () => void;
      const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
      const upstream = await fakeUpstream(async (_req, res) => {
        // Never answer; the meter destroys this connection when the client aborts.
        res.on("close", upstreamClosed);
        await new Promise(() => {});
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      const controller = new AbortController();
      const pending = fetch(`${meter.baseUrl}/messages`, {
        method: "POST",
        body: "{}",
        signal: controller.signal,
      }).catch(() => undefined);
      await vi.waitFor(() => expect(upstream.hits).toHaveLength(1));
      controller.abort();
      await pending;
      await closed;

      expect(meter.providerUse()).toEqual([]);
    });

    it("counts nothing when the client stops before any answer on a buffered request", async () => {
      let upstreamClosed!: () => void;
      const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
      const upstream = await fakeUpstream(async (_req, res) => {
        // Never answer; the meter destroys this connection when the client aborts.
        res.on("close", upstreamClosed);
        await new Promise(() => {});
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { addBody: ADD_BODY, routerMetadata: true });

      const controller = new AbortController();
      const pending = fetch(`${meter.baseUrl}/messages`, {
        method: "POST",
        body: JSON.stringify({ model: ADDED_MODEL }),
        signal: controller.signal,
      }).catch(() => undefined);
      await vi.waitFor(() => expect(upstream.hits).toHaveLength(1));
      controller.abort();
      await pending;
      await closed;

      expect(meter.providerUse()).toEqual([]);
    });

    it("counts nothing while the request is still open", async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const upstream = await fakeUpstream(async (_req, res) => {
        await held;
        replyJson(res, "{}");
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      const pending = fetch(`${meter.baseUrl}/messages`, { method: "POST", body: "{}" });
      await vi.waitFor(() => expect(upstream.hits).toHaveLength(1));

      expect(meter.providerUse()).toEqual([]);

      release();
      await (await pending).arrayBuffer();
    });

    it("reports a connection failure before any answer as an all-null row", async () => {
      captureLogs();
      const upstream = await fakeUpstream((_req, res) => replyJson(res, "{}"));
      const unavailable = upstream.url;
      await closeServer(upstream.server);
      const meter = await start(unavailable, { routerMetadata: true });

      const reply = await rawCall(meter, "{}", {}, MESSAGES);

      expect(reply.status).toBe(502);
      expect(meter.providerUse()).toEqual([row({})]);
    });

    it("cuts a provider name to 64 characters and redacts and caps an error text", async () => {
      const secret = "synthetic-provider-secret-value";
      vi.stubEnv("TEST_PROVIDER_TOKEN", secret);
      try {
        const longProvider = "p".repeat(100);
        const body = JSON.stringify({
          error: { message: `${secret} ${"x".repeat(400)}` },
          openrouter_metadata: { attempts: [{ provider: longProvider, model: "m", status: 400 }] },
        });
        const upstream = await fakeUpstream((_req, res) => {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(body);
        });
        servers.push(upstream.server);
        const meter = await start(upstream.url, { routerMetadata: true });

        await rawCall(meter, "{}", {}, MESSAGES);

        const [entry] = meter.providerUse();
        expect(entry.provider).toBe("p".repeat(64));
        expect(entry.error).not.toContain(secret);
        expect(entry.error).toContain("***");
        expect(entry.error!.length).toBeLessThanOrEqual(200);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("stores a new error text as null after 20 rows while later counts aggregate", async () => {
      let index = 0;
      const upstream = await fakeUpstream((_req, res) => {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: { message: `failure-${index++}` },
          openrouter_metadata: { attempts: [{ provider: "Mistral", model: "m", status: 400 }] },
        }));
      });
      servers.push(upstream.server);
      const meter = await start(upstream.url, { routerMetadata: true });

      for (let callIndex = 0; callIndex < 22; callIndex++) await rawCall(meter, "{}", {}, MESSAGES);

      const rows = meter.providerUse();
      expect(rows).toHaveLength(21);
      expect(rows.slice(0, 20).map((entry) => entry.error)).toEqual(
        Array.from({ length: 20 }, (_, callIndex) => `failure-${callIndex}`),
      );
      expect(rows[20]).toMatchObject({ provider: "Mistral", status: 400, error: null, calls: 2 });
      expect(rows.reduce((total, entry) => total + entry.calls, 0)).toBe(22);
    });
  });
});
