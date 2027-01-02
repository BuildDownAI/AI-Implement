import { PassThrough } from "node:stream";
import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KG_TOOL_CAPABILITY,
  STORE_START_LIMIT_MS,
  SidecarMemoryProvider,
  UnknownMemoryProviderError,
  isKgUnavailable,
  parseSidecarRpcResponse,
  probeWithTimeout,
  providerUnconfiguredReason,
  resolveMemoryProvider,
  sidecarHealth,
  sidecarHealthFields,
} from "../kg-provider.js";
import type { KgToolResult, MemoryProvider, MemoryProviderCapabilities, SidecarHealth } from "../kg-provider.js";

// The image, not an environment variable, now decides the graph source. These tests drive
// that identity directly: `true` is the Stardog image (the `.base-only` marker), `false` a
// local graph. The kg-sidecar module's real behavior is exercised in kg-sidecar.test.ts.
const kgImage = vi.hoisted(() => ({ remote: false }));
vi.mock("../kg-sidecar.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../kg-sidecar.js")>(),
  isRemoteKgStore: () => kgImage.remote,
}));

// ---- parseSidecarRpcResponse ----

describe("parseSidecarRpcResponse", () => {
  it("parses a bare JSON result response", () => {
    const raw = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "kg_search" }] } });
    const parsed = parseSidecarRpcResponse(raw, "application/json");
    expect(parsed?.result?.tools).toEqual([{ name: "kg_search" }]);
  });

  it("parses a bare JSON error response", () => {
    const raw = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "bad" } });
    const parsed = parseSidecarRpcResponse(raw, "application/json");
    expect(parsed?.error).toBeDefined();
  });

  it("parses an SSE-framed result response", () => {
    const data = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "kg_hybrid_search" }] } });
    const raw = `event: message\ndata: ${data}\n\n`;
    const parsed = parseSidecarRpcResponse(raw, "text/event-stream");
    expect(parsed?.result?.tools).toEqual([{ name: "kg_hybrid_search" }]);
  });

  it("skips ping events and returns the data event", () => {
    const data = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
    const raw = `: ping\n\nevent: message\ndata: ${data}\n\n`;
    const parsed = parseSidecarRpcResponse(raw, "text/event-stream");
    expect(parsed?.result?.tools).toEqual([]);
  });

  it("joins multi-line SSE data fields before parsing", () => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "kg_path" }] } });
    const mid = Math.floor(payload.length / 2);
    const raw = `event: message\ndata: ${payload.slice(0, mid)}\ndata:${payload.slice(mid)}\n\n`;
    const parsed = parseSidecarRpcResponse(raw, "text/event-stream");
    expect(parsed?.result?.tools).toEqual([{ name: "kg_path" }]);
  });

  it("returns null for unparseable bare JSON", () => {
    expect(parseSidecarRpcResponse("not-json", "application/json")).toBeNull();
  });

  it("returns null for SSE with only ping events", () => {
    expect(parseSidecarRpcResponse(": ping\n\n: ping\n\n", "text/event-stream")).toBeNull();
  });

  it("returns the error reply when SSE has no result event", () => {
    const errData = JSON.stringify({ jsonrpc: "2.0", id: "err", error: { code: -32600, message: "bad" } });
    const raw = `event: message\ndata: ${errData}\n\n`;
    const parsed = parseSidecarRpcResponse(raw, "text/event-stream");
    expect(parsed?.error).toBeDefined();
    expect(parsed?.result).toBeUndefined();
  });
});

// ---- KG_TOOL_CAPABILITY ----

describe("KG_TOOL_CAPABILITY", () => {
  it("maps kg_hybrid_search → hybridSearch", () => {
    expect(KG_TOOL_CAPABILITY.kg_hybrid_search).toBe("hybridSearch");
  });

  it("maps kg_search → hybridSearch", () => {
    expect(KG_TOOL_CAPABILITY.kg_search).toBe("hybridSearch");
  });

  it("maps kg_semantic_search → hybridSearch", () => {
    expect(KG_TOOL_CAPABILITY.kg_semantic_search).toBe("hybridSearch");
  });

  it("maps kg_neighbors → neighbors", () => {
    expect(KG_TOOL_CAPABILITY.kg_neighbors).toBe("neighbors");
  });

  it("maps kg_path → path", () => {
    expect(KG_TOOL_CAPABILITY.kg_path).toBe("path");
  });

  it("maps kg_provenance → provenance", () => {
    expect(KG_TOOL_CAPABILITY.kg_provenance).toBe("provenance");
  });

  it("maps kg_repo_history → provenance", () => {
    expect(KG_TOOL_CAPABILITY.kg_repo_history).toBe("provenance");
  });
});

// ---- SidecarMemoryProvider ----

describe("SidecarMemoryProvider", () => {
  it("has id = 'sidecar'", () => {
    expect(new SidecarMemoryProvider("http://localhost:8765/mcp").id).toBe("sidecar");
  });

  it("declares all five capabilities true", () => {
    const caps = new SidecarMemoryProvider("http://localhost:8765/mcp").capabilities;
    expect(caps.hybridSearch).toBe(true);
    expect(caps.neighbors).toBe(true);
    expect(caps.path).toBe(true);
    expect(caps.provenance).toBe(true);
    expect(caps.stalenessStamp).toBe(true);
  });

  describe("listTools", () => {
    let mockHttpRequest: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      mockHttpRequest = vi.fn();
      vi.spyOn(http, "request").mockImplementation(mockHttpRequest as never);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("returns tools from a JSON-RPC result response", async () => {
      const tools = [{ name: "kg_hybrid_search", description: "hybrid" }];
      const mockProxyReq = new PassThrough();
      const mockProxyRes = new PassThrough();
      Object.assign(mockProxyRes, { statusCode: 200, headers: { "content-type": "application/json" } });
      mockHttpRequest.mockImplementationOnce((_opts: unknown, cb: (res: unknown) => void) => {
        process.nextTick(() => {
          cb(mockProxyRes);
          mockProxyRes.push(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools } }));
          mockProxyRes.push(null);
        });
        return mockProxyReq;
      });

      const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
      const result = await p.listTools(Buffer.from('{"method":"tools/list"}'), {});
      expect(result).toEqual(tools);
    });

    it("returns tools from an SSE-framed result response", async () => {
      const tools = [{ name: "kg_neighbors" }];
      const mockProxyReq = new PassThrough();
      const mockProxyRes = new PassThrough();
      Object.assign(mockProxyRes, { statusCode: 200, headers: { "content-type": "text/event-stream" } });
      mockHttpRequest.mockImplementationOnce((_opts: unknown, cb: (res: unknown) => void) => {
        process.nextTick(() => {
          cb(mockProxyRes);
          mockProxyRes.push(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools } })}\n\n`);
          mockProxyRes.push(null);
        });
        return mockProxyReq;
      });

      const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
      const result = await p.listTools(Buffer.from("{}"), {});
      expect(result).toEqual(tools);
    });

    it("returns empty array when sidecar returns unparseable body", async () => {
      const mockProxyReq = new PassThrough();
      const mockProxyRes = new PassThrough();
      Object.assign(mockProxyRes, { statusCode: 200, headers: {} });
      mockHttpRequest.mockImplementationOnce((_opts: unknown, cb: (res: unknown) => void) => {
        process.nextTick(() => {
          cb(mockProxyRes);
          mockProxyRes.push("not-json");
          mockProxyRes.push(null);
        });
        return mockProxyReq;
      });

      const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
      const result = await p.listTools(Buffer.from("{}"), {});
      expect(result).toEqual([]);
    });

    it("returns empty array when sidecar is unreachable (connection error)", async () => {
      const mockProxyReq = new PassThrough();
      mockHttpRequest.mockImplementationOnce((_opts: unknown, _cb: unknown) => {
        process.nextTick(() => {
          mockProxyReq.emit("error", Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }));
        });
        return mockProxyReq;
      });

      const p = new SidecarMemoryProvider("http://127.0.0.1:9999/mcp");
      const result = await p.listTools(Buffer.from("{}"), {});
      expect(result).toEqual([]);
    });

    it("strips authorization and transfer-encoding headers before forwarding", async () => {
      let capturedHeaders: Record<string, unknown> | null = null;
      const mockProxyReq = new PassThrough();
      const mockProxyRes = new PassThrough();
      Object.assign(mockProxyRes, { statusCode: 200, headers: { "content-type": "application/json" } });
      mockHttpRequest.mockImplementationOnce((opts: { headers: Record<string, unknown> }, cb: (res: unknown) => void) => {
        capturedHeaders = opts.headers;
        process.nextTick(() => {
          cb(mockProxyRes);
          mockProxyRes.push(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }));
          mockProxyRes.push(null);
        });
        return mockProxyReq;
      });

      const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
      await p.listTools(Buffer.from("{}"), {
        authorization: "Bearer secret",
        "transfer-encoding": "chunked",
        "content-type": "application/json",
      });

      expect(capturedHeaders!.authorization).toBeUndefined();
      expect(capturedHeaders!["transfer-encoding"]).toBeUndefined();
      expect(capturedHeaders!["content-type"]).toBe("application/json");
    });
  });
});

// ---- SidecarMemoryProvider: MCP session handling (AII-649) ----

describe("SidecarMemoryProvider session handling", () => {
  let mockHttpRequest: ReturnType<typeof vi.fn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockHttpRequest = vi.fn();
    vi.spyOn(http, "request").mockImplementation(mockHttpRequest as never);
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Queues the next `http.request` call to resolve with the given status/body/headers. */
  function queueResponse(status: number, body: string, headers: Record<string, string> = {}): PassThrough {
    const proxyReq = new PassThrough();
    const proxyRes = new PassThrough();
    Object.assign(proxyRes, { statusCode: status, headers: { "content-type": "application/json", ...headers } });
    mockHttpRequest.mockImplementationOnce((_opts: unknown, cb: (res: unknown) => void) => {
      process.nextTick(() => {
        cb(proxyRes);
        proxyRes.push(body);
        proxyRes.push(null);
      });
      return proxyReq;
    });
    return proxyReq;
  }

  /** Queues the next `http.request` call to fail at the connection level. */
  function queueConnectionError(code: string): void {
    const proxyReq = new PassThrough();
    mockHttpRequest.mockImplementationOnce(() => {
      process.nextTick(() => {
        proxyReq.emit("error", Object.assign(new Error(code), { code }));
      });
      return proxyReq;
    });
  }

  const MISSING_SESSION_BODY = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32600, message: "Bad Request: Missing session ID" },
  });

  const toolsResult = (tools: unknown[]) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools } });

  // (a) stateless sidecar → one POST, no initialize
  it("stateless sidecar: listTools makes exactly one request and never negotiates a session", async () => {
    queueResponse(200, toolsResult([{ name: "kg_search" }]));
    const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
    const result = await p.listTools(Buffer.from("{}"), {});
    expect(result).toEqual([{ name: "kg_search" }]);
    expect(mockHttpRequest).toHaveBeenCalledTimes(1);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  // (b) 400 Missing session ID → initialize → retry with header → 200 tools listed
  it("listTools: 400 Missing session ID triggers initialize, then retries with the session header", async () => {
    queueResponse(400, MISSING_SESSION_BODY);
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { "mcp-session-id": "sess-1" });
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", result: {} }));
    queueResponse(200, toolsResult([{ name: "kg_search" }, { name: "kg_hybrid_search" }]));

    const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
    const result = await p.listTools(Buffer.from("{}"), {});

    expect(result).toEqual([{ name: "kg_search" }, { name: "kg_hybrid_search" }]);
    expect(mockHttpRequest).toHaveBeenCalledTimes(4);
    const retryOpts = mockHttpRequest.mock.calls[3][0] as { headers: Record<string, unknown> };
    expect(retryOpts.headers["mcp-session-id"]).toBe("sess-1");
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining("KG sidecar demanded a session; initialized (id sess-1) and retried"),
    );
  });

  it("listTools: strips authorization from the initialize and notifications/initialized requests", async () => {
    queueResponse(400, MISSING_SESSION_BODY);
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { "mcp-session-id": "sess-9" });
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", result: {} }));
    queueResponse(200, toolsResult([]));

    const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
    await p.listTools(Buffer.from("{}"), { authorization: "Bearer secret" });

    const initOpts = mockHttpRequest.mock.calls[1][0] as { headers: Record<string, unknown> };
    const notifyOpts = mockHttpRequest.mock.calls[2][0] as { headers: Record<string, unknown> };
    expect(initOpts.headers.authorization).toBeUndefined();
    expect(notifyOpts.headers.authorization).toBeUndefined();
  });

  it("a session established via listTools is reused by a subsequent listTools call", async () => {
    queueResponse(400, MISSING_SESSION_BODY);
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { "mcp-session-id": "sess-2" });
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", result: {} }));
    queueResponse(200, toolsResult([{ name: "kg_search" }]));

    const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
    expect(await p.listTools(Buffer.from("{}"), {})).toEqual([{ name: "kg_search" }]);
    expect(mockHttpRequest).toHaveBeenCalledTimes(4);

    queueResponse(200, toolsResult([{ name: "kg_neighbors" }]));
    expect(await p.listTools(Buffer.from("{}"), {})).toEqual([{ name: "kg_neighbors" }]);
    expect(mockHttpRequest).toHaveBeenCalledTimes(5);
    const opts = mockHttpRequest.mock.calls[4][0] as { headers: Record<string, unknown> };
    expect(opts.headers["mcp-session-id"]).toBe("sess-2");
  });

  // (d) 404 on a stale session → one re-initialize → success
  it("listTools: 404 on a stale session re-initializes once and succeeds", async () => {
    const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
    (p as unknown as { sessionId: string | null }).sessionId = "stale-id";

    queueResponse(404, JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "session not found" } }));
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { "mcp-session-id": "fresh-id" });
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", result: {} }));
    queueResponse(200, toolsResult([{ name: "kg_search" }]));

    const result = await p.listTools(Buffer.from("{}"), {});

    expect(result).toEqual([{ name: "kg_search" }]);
    expect(mockHttpRequest).toHaveBeenCalledTimes(4);
    expect((p as unknown as { sessionId: string | null }).sessionId).toBe("fresh-id");

    const firstOpts = mockHttpRequest.mock.calls[0][0] as { headers: Record<string, unknown> };
    expect(firstOpts.headers["mcp-session-id"]).toBe("stale-id");
    const retryOpts = mockHttpRequest.mock.calls[3][0] as { headers: Record<string, unknown> };
    expect(retryOpts.headers["mcp-session-id"]).toBe("fresh-id");
  });

  // (e) initialize itself fails → the original error is surfaced once, no loop
  it("listTools: a failed initialize resolves to [] with no third attempt", async () => {
    queueResponse(400, MISSING_SESSION_BODY);
    queueConnectionError("ECONNREFUSED");

    const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
    const result = await p.listTools(Buffer.from("{}"), {});
    expect(result).toEqual([]);
    expect(mockHttpRequest).toHaveBeenCalledTimes(2);
  });

  // Defensive: a pathological sidecar that still rejects after the handshake must not loop
  it("listTools: a session error on the retry itself does not trigger a second initialize", async () => {
    queueResponse(400, MISSING_SESSION_BODY);
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { "mcp-session-id": "sess-4" });
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", result: {} }));
    queueResponse(400, MISSING_SESSION_BODY);

    const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
    const result = await p.listTools(Buffer.from("{}"), {});

    expect(result).toEqual([]);
    expect(mockHttpRequest).toHaveBeenCalledTimes(4);
  });
  // ---- callKgTool (AII-711): parsed tool calls for Restate handlers. ----
  describe("callKgTool", () => {
    beforeEach(() => {
      // The re-probe a failure kicks off is fire-and-forget (AII-650); keep it out of these
      // request counts so each case asserts only the call it made.
      vi.spyOn(SidecarMemoryProvider.prototype as unknown as { maybeReprobe: () => Promise<void> }, "maybeReprobe").mockResolvedValue(undefined);
    });

    it("returns the sidecar's JSON-RPC result untouched — the degraded flag survives", async () => {
      queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: "call-kg_hybrid_search", result: { degraded: true, hits: [] } }));
      const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
      const outcome = await p.callKgTool("kg_hybrid_search", { query: "x" });
      expect(outcome).toEqual({ ok: true, result: { degraded: true, hits: [] } });
      expect(mockHttpRequest).toHaveBeenCalledTimes(1);
      const opts = mockHttpRequest.mock.calls[0][0] as { method: string; headers: Record<string, string> };
      expect(opts.method).toBe("POST");
      expect(opts.headers.accept).toContain("text/event-stream");
    });

    it("turns a JSON-RPC error into { ok: false, error: <its message> }", async () => {
      queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad iri" } }));
      const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
      expect(await p.callKgTool("kg_neighbors", { iri: "x" })).toEqual({ ok: false, error: "bad iri" });
    });

    it("maps a refused connection to a human-readable error", async () => {
      queueConnectionError("ECONNREFUSED");
      const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
      expect(await p.callKgTool("kg_search", { query: "x" })).toEqual({ ok: false, error: "KG sidecar unavailable: connection refused" });
    });

    it("maps an unparsable 200 body to \"KG sidecar error\"", async () => {
      queueResponse(200, "<html>not json</html>");
      const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
      expect(await p.callKgTool("kg_search", { query: "x" })).toEqual({ ok: false, error: "KG sidecar error" });
    });

    it("retries once with a fresh session after 400 Missing session ID and returns the retry's result", async () => {
      queueResponse(400, MISSING_SESSION_BODY);
      queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { "mcp-session-id": "sess-7" });
      queueResponse(200, JSON.stringify({ jsonrpc: "2.0", result: {} }));
      queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: { hits: [1] } }));
      const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp");
      expect(await p.callKgTool("kg_search", { query: "x" })).toEqual({ ok: true, result: { hits: [1] } });
      expect(mockHttpRequest).toHaveBeenCalledTimes(4);
      const retryOpts = mockHttpRequest.mock.calls[3][0] as { headers: Record<string, unknown> };
      expect(retryOpts.headers["mcp-session-id"]).toBe("sess-7");
    });
  });

});

// ---- SidecarMemoryProvider.probe() and sidecarHealth (AII-648) ----

describe("SidecarMemoryProvider probe", () => {
  let mockHttpRequest: ReturnType<typeof vi.fn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  const NAMESPACE = "http://example.org/kg/";
  const SPINE_IRI = "http://example.org/kg/resource/graph/spine";
  const ALL_SIX_TOOLS = Object.keys(KG_TOOL_CAPABILITY).map((name) => ({ name }));

  function resetHealth(): void {
    sidecarHealth.reachable = false;
    sidecarHealth.toolsListed = false;
    sidecarHealth.lastError = null;
    sidecarHealth.checkedAt = null;
  }

  beforeEach(() => {
    mockHttpRequest = vi.fn();
    vi.spyOn(http, "request").mockImplementation(mockHttpRequest as never);
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    resetHealth();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetHealth();
  });

  /** Queues the next `http.request` call to resolve with the given status/body, returning the fake request for write-capture. */
  function queueResponse(status: number, body: string, headers: Record<string, string> = {}): PassThrough {
    const proxyReq = new PassThrough();
    const proxyRes = new PassThrough();
    Object.assign(proxyRes, { statusCode: status, headers: { "content-type": "application/json", ...headers } });
    mockHttpRequest.mockImplementationOnce((_opts: unknown, cb: (res: unknown) => void) => {
      process.nextTick(() => {
        cb(proxyRes);
        proxyRes.push(body);
        proxyRes.push(null);
      });
      return proxyReq;
    });
    return proxyReq;
  }

  function queueConnectionError(code: string): void {
    const proxyReq = new PassThrough();
    mockHttpRequest.mockImplementationOnce(() => {
      process.nextTick(() => {
        proxyReq.emit("error", Object.assign(new Error(code), { code }));
      });
      return proxyReq;
    });
  }

  /** Simulates a sidecar that accepts the connection but never answers — cb() is never called. */
  function queueHang(): PassThrough {
    const proxyReq = new PassThrough();
    mockHttpRequest.mockImplementationOnce(() => {
      process.nextTick(() => proxyReq.emit("timeout"));
      return proxyReq;
    });
    return proxyReq;
  }

  const toolsListResult = (tools: unknown[]) => JSON.stringify({ jsonrpc: "2.0", id: "probe-tools-list", result: { tools } });
  const neighborsOk = () => JSON.stringify({ jsonrpc: "2.0", id: "probe-kg-neighbors", result: { edges: [] } });

  const MISSING_SESSION_BODY = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32600, message: "Bad Request: Missing session ID" },
  });

  function makeProvider(namespace: string | null = NAMESPACE): SidecarMemoryProvider {
    return new SidecarMemoryProvider("http://127.0.0.1:8765/mcp", async () => namespace);
  }

  it("keeps local isError results healthy and passes them through", async () => {
    kgImage.remote = false;
    try {
      const p = makeProvider();
      const result = { isError: true, content: [{ type: "text", text: "bad token" }] };
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      queueResponse(200, JSON.stringify({ result }));
      expect((await p.probe()).lastError).toBeNull();
      queueResponse(200, JSON.stringify({ result }));
      expect(await p.callKgTool("kg_neighbors", {})).toEqual({ ok: true, result });
    } finally { vi.unstubAllEnvs(); }
  });

  describe("remote store", () => {
    beforeEach(() => { kgImage.remote = true; });
    afterEach(() => { kgImage.remote = false; });

    it("keeps a failed tools/list unavailable", async () => {
      queueConnectionError("ECONNREFUSED");
      expect((await makeProvider().probe()).lastError).toContain("ECONNREFUSED");
      expect(sidecarHealth.toolsListed).toBe(false);
    });

    it("still requires all core tools", async () => {
      queueResponse(200, toolsListResult([]));
      expect((await makeProvider().probe()).lastError).toContain("missing");
      expect(mockHttpRequest).toHaveBeenCalledTimes(1);
    });

    it("records a successful boot query as healthy", async () => {
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      queueResponse(200, neighborsOk());
      expect(await makeProvider().probe()).toMatchObject({ reachable: true, toolsListed: true, lastError: null });
    });

    it("clears a cached store error once the source is no longer remote (AII-1974)", async () => {
      // One provider instance owns the cache: a fresh provider here would start clean and
      // make this test pass even if probe() never cleared the old remote-store error.
      const provider = makeProvider();
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      queueResponse(200, JSON.stringify({ result: { isError: true, content: [{ type: "text", text: "bad token" }] } }));
      expect((await provider.probe()).lastError).toBe("bad token");
      expect(sidecarHealthFields().sidecar.lastError).toBe("bad token");
      // Switching back to sidecar makes isRemoteKgStore() false; the next probe must not
      // carry the old Stardog error onto GET /.
      kgImage.remote = false;
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      expect(await provider.probe("list-only")).toMatchObject({ reachable: true, toolsListed: true, lastError: null });
      expect(sidecarHealthFields().sidecar.lastError).toBeNull();
    });

    it("accepts a boot query timeout and logs the wake-up explanation", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      queueHang();
      expect(await makeProvider().probe()).toMatchObject({ reachable: true, toolsListed: true, lastError: null });
      expect(log).toHaveBeenCalledWith("[kg] remote store did not answer in 10 s; it is possibly starting");
    });

    it("preserves a boot store error across list failures and recovery until a user query succeeds", async () => {
      const p = makeProvider();
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      queueResponse(200, JSON.stringify({ result: { isError: true, content: [{ type: "text", text: "Error executing tool kg_neighbors: bad token" }] } }));
      expect((await p.probe()).lastError).toBe("Error executing tool kg_neighbors: bad token");
      queueConnectionError("ECONNREFUSED");
      await p.probe("list-only");
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      expect((await p.probe("list-only")).lastError).toBe("Error executing tool kg_neighbors: bad token");
      queueResponse(200, neighborsOk());
      expect((await p.callKgTool("kg_neighbors", {})).ok).toBe(true);
      expect(sidecarHealth).toMatchObject({ reachable: true, toolsListed: true, lastError: null });
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      expect((await p.probe("list-only")).lastError).toBeNull();
    });

    it.each([{}, { result: null }, { result: false }, { result: [] }, { result: "invalid" }])(
      "preserves the boot store error after a malformed tool response %j",
      async (response) => {
        const p = makeProvider();
        queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
        queueResponse(200, JSON.stringify({ result: { isError: true, content: [{ type: "text", text: "Error executing tool kg_neighbors: bad token" }] } }));
        expect((await p.probe()).lastError).toBe("Error executing tool kg_neighbors: bad token");
        const before = { ...sidecarHealth };

        queueResponse(200, JSON.stringify(response));
        expect(await p.callKgTool("kg_search", {})).toEqual({ ok: false, error: "KG sidecar error" });
        expect(sidecarHealth).toEqual(before);

        queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
        expect((await p.probe("list-only")).lastError).toBe("Error executing tool kg_neighbors: bad token");
        expect(mockHttpRequest).toHaveBeenCalledTimes(4);
      },
    );

    it.each([
      [{ result: { isError: true, content: [{ type: "text", text: "" }, { type: "text", text: "ignored" }] } }, ""],
      [{ result: { isError: true, content: [{ type: "image" }, { type: "text", text: "x".repeat(250) }, { type: "text", text: "ignored" }] } }, "x".repeat(200)],
      [{ result: { isError: true, content: [] } }, "store call failed"],
      [{ error: { message: "x".repeat(250) } }, "x".repeat(200)],
    ])("records bounded store failures %j", async (response, message) => {
      const p = makeProvider();
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      queueResponse(200, JSON.stringify(response));
      expect((await p.probe()).lastError).toBe(message);
      expect(isKgUnavailable()).toBe(true);
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      expect((await p.probe("list-only")).lastError).toBe(message);
      expect(isKgUnavailable()).toBe(true);
    });

    it.each(["handshake", "unparseable"])("clears a transient %s failure after list-only recovery", async (failure) => {
      const p = makeProvider();
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      if (failure === "handshake") {
        queueResponse(400, MISSING_SESSION_BODY);
        queueResponse(500, "failed initialization");
      } else queueResponse(200, "not json");
      expect((await p.probe()).lastError).toContain(failure === "handshake" ? "session handshake failed" : "unparseable response");
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      expect((await p.probe("list-only")).lastError).toBeNull();
    });

    it("passes through failed tool results without clearing health or re-probing", async () => {
      const p = makeProvider();
      const result = { isError: true, content: [{ type: "text", text: "Error executing tool kg_neighbors: bad token" }] };
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      queueResponse(200, JSON.stringify({ result }));
      await p.probe();
      const before = { ...sidecarHealth };
      queueResponse(200, JSON.stringify({ result }));
      expect(await p.callKgTool("kg_neighbors", {})).toEqual({ ok: true, result });
      expect(sidecarHealth).toEqual(before);
      expect(mockHttpRequest).toHaveBeenCalledTimes(3);
      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      expect((await p.probe("list-only")).lastError).toBe(result.content[0].text);
    });

    it("answers a user timeout without changing health or re-probing", async () => {
      Object.assign(sidecarHealth, { reachable: true, toolsListed: true, lastError: "bad token", checkedAt: 1 });
      const before = { ...sidecarHealth };
      queueHang();
      expect(await makeProvider().callKgTool("kg_search", {})).toEqual({
        ok: false, error: "The knowledge graph store is starting. Try again in two minutes.",
      });
      expect(sidecarHealth).toEqual(before);
      expect(mockHttpRequest).toHaveBeenCalledTimes(1);
    });

    // ---- Remote store time-limit series (AII-2644) ----

    const STORE_STARTING = { ok: false, error: "The knowledge graph store is starting. Try again in two minutes." };
    const SERIES_START = Date.parse("2027-01-02T10:00:00.000Z");

    /** One `callKgTool` that stops at the request time limit, with `Date.now()` pinned to `at`. */
    async function timeLimitAt(p: SidecarMemoryProvider, at: number): Promise<KgToolResult> {
      vi.setSystemTime(at);
      queueHang();
      return p.callKgTool("kg_search", {});
    }

    it("records an error once remote time limits span the start limit", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const p = makeProvider();
        const probeSpy = vi.spyOn(p, "probe");
        expect(await timeLimitAt(p, SERIES_START)).toEqual(STORE_STARTING);
        expect(isKgUnavailable()).toBe(false);

        expect(await timeLimitAt(p, SERIES_START + STORE_START_LIMIT_MS)).toEqual(STORE_STARTING);
        expect(sidecarHealthFields().kgUnavailable).toBe(true);
        expect(sidecarHealthFields().sidecar.lastError).toContain(new Date(SERIES_START).toISOString());
        expect(mockHttpRequest).toHaveBeenCalledTimes(2);
        expect(probeSpy).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("records no error for time limits closer together than the start limit", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const p = makeProvider();
        expect(await timeLimitAt(p, SERIES_START)).toEqual(STORE_STARTING);
        expect(await timeLimitAt(p, SERIES_START + Math.floor(STORE_START_LIMIT_MS / 2))).toEqual(STORE_STARTING);
        expect(isKgUnavailable()).toBe(false);
        expect(sidecarHealthFields().sidecar.lastError).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("starts a new series when time limits are more than the start limit apart", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const p = makeProvider();
        expect(await timeLimitAt(p, SERIES_START)).toEqual(STORE_STARTING);
        expect(await timeLimitAt(p, SERIES_START + 2 * STORE_START_LIMIT_MS)).toEqual(STORE_STARTING);
        expect(isKgUnavailable()).toBe(false);
        expect(sidecarHealthFields().sidecar.lastError).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("ends the series on a result that is not a time limit", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const p = makeProvider();
        expect(await timeLimitAt(p, SERIES_START)).toEqual(STORE_STARTING);

        vi.setSystemTime(SERIES_START + Math.floor(STORE_START_LIMIT_MS / 2));
        queueResponse(200, JSON.stringify({ error: { message: "bad query" } }));
        expect(await p.callKgTool("kg_search", {})).toEqual({ ok: false, error: "bad query" });

        expect(await timeLimitAt(p, SERIES_START + STORE_START_LIMIT_MS)).toEqual(STORE_STARTING);
        expect(isKgUnavailable()).toBe(false);
        expect(sidecarHealthFields().sidecar.lastError).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the recorded error across a list-only probe", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const p = makeProvider();
        await timeLimitAt(p, SERIES_START);
        await timeLimitAt(p, SERIES_START + STORE_START_LIMIT_MS);
        const recorded = sidecarHealthFields().sidecar.lastError;
        expect(recorded).toContain(new Date(SERIES_START).toISOString());

        queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
        expect((await p.probe("list-only")).lastError).toBe(recorded);
        expect(sidecarHealthFields().kgUnavailable).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("clears the recorded error on a good result, and the next series must start again", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const p = makeProvider();
        await timeLimitAt(p, SERIES_START);
        await timeLimitAt(p, SERIES_START + STORE_START_LIMIT_MS);
        expect(isKgUnavailable()).toBe(true);

        vi.setSystemTime(SERIES_START + 2 * STORE_START_LIMIT_MS);
        queueResponse(200, JSON.stringify({ result: { hits: [] } }));
        expect(await p.callKgTool("kg_search", {})).toEqual({ ok: true, result: { hits: [] } });
        expect(sidecarHealthFields().sidecar.lastError).toBeNull();
        expect(isKgUnavailable()).toBe(false);

        expect(await timeLimitAt(p, SERIES_START + 2 * STORE_START_LIMIT_MS + 1)).toEqual(STORE_STARTING);
        expect(isKgUnavailable()).toBe(false);
        expect(sidecarHealthFields().sidecar.lastError).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("ends the series on a tested store switch, so the next single time limit records no error", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const p = makeProvider();
        await timeLimitAt(p, SERIES_START);
        await timeLimitAt(p, SERIES_START + STORE_START_LIMIT_MS);
        expect(isKgUnavailable()).toBe(true);

        // The Stardog test answered the store, so the old series says nothing about it.
        p.clearStoreError();
        queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
        expect((await p.probe("list-only")).lastError).toBeNull();
        expect(isKgUnavailable()).toBe(false);

        // Inside the old series' window, but this is a new series, so no error.
        expect(await timeLimitAt(p, SERIES_START + STORE_START_LIMIT_MS + 1)).toEqual(STORE_STARTING);
        expect(isKgUnavailable()).toBe(false);
        expect(sidecarHealthFields().sidecar.lastError).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("records no series error on a local store's time limit, and still re-probes", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        kgImage.remote = false;
        const p = makeProvider();
        // The local re-probe is fired without being awaited; stub it so this test sees the call
        // without sending a second request.
        const probeSpy = vi.spyOn(p, "probe").mockResolvedValue({ reachable: true, toolsListed: true, lastError: null, checkedAt: 0 });
        expect(await timeLimitAt(p, SERIES_START)).toEqual({ ok: false, error: "KG sidecar error" });
        expect(probeSpy).toHaveBeenCalledWith("full");
        expect(await timeLimitAt(p, SERIES_START + STORE_START_LIMIT_MS)).toEqual({ ok: false, error: "KG sidecar error" });
        expect(mockHttpRequest).toHaveBeenCalledTimes(2);
        expect(isKgUnavailable()).toBe(false);
        expect(sidecarHealthFields().sidecar.lastError).toBeNull();
      } finally {
        kgImage.remote = true;
        vi.useRealTimers();
      }
    });

    it("returns the sidecar's JSON-RPC error to a caller", async () => {
      queueResponse(200, JSON.stringify({ error: { message: "bad query" } }));
      expect(await makeProvider().callKgTool("kg_search", {})).toEqual({ ok: false, error: "bad query" });
    });

    it("re-probes after a failed call using tools/list only", async () => {
      const p = makeProvider();
      queueConnectionError("ECONNREFUSED");
      const list = queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      const completed = new Promise<void>((resolve) => list.on("finish", resolve));
      await p.callKgTool("kg_search", {});
      await completed;
      expect(mockHttpRequest).toHaveBeenCalledTimes(2);
      expect(JSON.parse(list.read().toString()).method).toBe("tools/list");
    });
  });

  it("probe requests carry Accept: application/json, text/event-stream (the transport answers 406 without it)", async () => {

    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: "probe-tools-list", result: { tools: Object.keys(KG_TOOL_CAPABILITY).map((name) => ({ name })) } }));

    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: "probe-kg-neighbors", result: { content: [] } }));

    const p = new SidecarMemoryProvider("http://127.0.0.1:8765/mcp", async () => "https://kg.example.test/");

    const health = await p.probe();

    expect(health.lastError).toBeNull();

    for (const call of mockHttpRequest.mock.calls) {

      const opts = call[0] as { headers: Record<string, unknown> };

      expect(opts.headers.accept).toBe("application/json, text/event-stream");

      expect(opts.headers["content-type"]).toBe("application/json");

    }

  });


  it("succeeds when tools/list returns all six kg_* tools and kg_neighbors returns a result", async () => {
    queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
    const callReq = queueResponse(200, neighborsOk());
    const writeSpy = vi.spyOn(callReq, "write");

    const health = await makeProvider().probe();

    expect(health).toEqual({ reachable: true, toolsListed: true, lastError: null, checkedAt: expect.any(Number) });
    expect(isKgUnavailable()).toBe(false);
    expect(mockHttpRequest).toHaveBeenCalledTimes(2);
    const sentBody = (writeSpy.mock.calls[0][0] as Buffer).toString();
    expect(sentBody).toContain(SPINE_IRI);
    expect(sentBody).toContain("kg_neighbors");
  });

  it("stays healthy when an older sidecar's tools/list lacks kg_repo_history", async () => {
    queueResponse(200, toolsListResult(ALL_SIX_TOOLS.filter((t) => t.name !== "kg_repo_history")));
    queueResponse(200, neighborsOk());

    const health = await makeProvider().probe();

    expect(health.toolsListed).toBe(true);
    expect(health.lastError).toBeNull();
    expect(isKgUnavailable()).toBe(false);
  });

  it("fails when tools/list is missing a required tool", async () => {
    const missingProvenance = ALL_SIX_TOOLS.filter((t) => t.name !== "kg_provenance");
    queueResponse(200, toolsListResult(missingProvenance));

    const health = await makeProvider().probe();

    expect(health.reachable).toBe(true);
    expect(health.toolsListed).toBe(false);
    expect(health.lastError).toContain("kg_provenance");
    expect(isKgUnavailable()).toBe(true);
    expect(mockHttpRequest).toHaveBeenCalledTimes(1); // never reaches the kg_neighbors call
  });

  it("fails when tools/list itself errors after the session handshake retry (KGB-28 shape)", async () => {
    queueResponse(400, MISSING_SESSION_BODY); // tools/list, rejected — needs a session
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { "mcp-session-id": "probe-session-2" });
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", result: {} })); // notifications/initialized
    queueResponse(400, MISSING_SESSION_BODY); // retried tools/list still rejected

    const health = await makeProvider().probe();

    // AII-650 refinement #1: this is exactly the original KGB-28 incident shape — a sidecar
    // that is up and answering (a well-formed HTTP 400 with a JSON-RPC error body) but unusable.
    // `reachable` must read true here; `toolsListed`/`lastError` carry the actual failure.
    expect(health.reachable).toBe(true);
    expect(health.toolsListed).toBe(false);
    expect(health.lastError).toBeTruthy();
    // handshake attempted exactly once: initial tools/list, initialize, notify, retried tools/list
    expect(mockHttpRequest).toHaveBeenCalledTimes(4);
  });

  it("records reachable: true when tools/list returns a well-formed JSON-RPC error unrelated to sessions", async () => {
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: "probe-tools-list", error: { code: -32000, message: "internal error" } }));

    const health = await makeProvider().probe();

    expect(health.reachable).toBe(true);
    expect(health.toolsListed).toBe(false);
    expect(health.lastError).toContain("internal error");
    expect(isKgUnavailable()).toBe(true);
    expect(mockHttpRequest).toHaveBeenCalledTimes(1); // no session retry — status 200 is not a session signal
  });

  it("reuses the session handshake path: a session-demanding sidecar still completes a successful probe", async () => {
    queueResponse(400, MISSING_SESSION_BODY); // tools/list, rejected — needs a session
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { "mcp-session-id": "probe-session-1" });
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", result: {} })); // notifications/initialized
    queueResponse(200, toolsListResult(ALL_SIX_TOOLS)); // tools/list retried with the session
    queueResponse(200, neighborsOk());

    const health = await makeProvider().probe();

    expect(health).toEqual({ reachable: true, toolsListed: true, lastError: null, checkedAt: expect.any(Number) });
    expect(mockHttpRequest).toHaveBeenCalledTimes(5);
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("KG sidecar demanded a session"));
    const lastOpts = mockHttpRequest.mock.calls[4][0] as { headers: Record<string, unknown> };
    expect(lastOpts.headers["mcp-session-id"]).toBe("probe-session-1");
  });

  it("fails when the kg_neighbors call returns a JSON-RPC error", async () => {
    queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
    queueResponse(200, JSON.stringify({ jsonrpc: "2.0", id: "probe-kg-neighbors", error: { code: -32000, message: "boom" } }));

    const health = await makeProvider().probe();

    expect(health.reachable).toBe(true);
    expect(health.toolsListed).toBe(true);
    expect(health.lastError).toContain("boom");
    expect(isKgUnavailable()).toBe(true);
  });

  it("fails on a connection-level failure reaching tools/list", async () => {
    queueConnectionError("ECONNREFUSED");

    const health = await makeProvider().probe();

    expect(health.reachable).toBe(false);
    expect(health.lastError).toContain("ECONNREFUSED");
    expect(isKgUnavailable()).toBe(true);
  });

  it("resolves within a bounded time — never hangs — when the sidecar accepts the connection but never answers", async () => {
    const hungReq = queueHang();
    const destroySpy = vi.spyOn(hungReq, "destroy");

    const health = await makeProvider().probe();

    expect(health.reachable).toBe(false);
    expect(health.lastError).toContain("timed out");
    expect(isKgUnavailable()).toBe(true);
    expect(destroySpy).toHaveBeenCalled();
    expect(mockHttpRequest).toHaveBeenCalledTimes(1); // never reaches kg_neighbors
  });

  it("bounds every sendToSidecar request with a request timeout option", async () => {
    queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
    queueResponse(200, neighborsOk());

    await makeProvider().probe();

    for (const call of mockHttpRequest.mock.calls) {
      const opts = call[0] as { timeout?: number };
      expect(typeof opts.timeout).toBe("number");
      expect(opts.timeout).toBeGreaterThan(0);
      expect(opts.timeout).toBeLessThanOrEqual(30_000);
    }
  });

  it("fails when the served namespace cannot be determined, without calling kg_neighbors", async () => {
    queueResponse(200, toolsListResult(ALL_SIX_TOOLS));

    const health = await makeProvider(null).probe();

    expect(health.reachable).toBe(true);
    expect(health.toolsListed).toBe(true);
    expect(health.lastError).toContain("namespace");
    expect(mockHttpRequest).toHaveBeenCalledTimes(1); // never attempts kg_neighbors
  });

  it("probe() is never throttled, even immediately after a just-completed check", async () => {
    sidecarHealth.checkedAt = Date.now();
    sidecarHealth.reachable = true;
    sidecarHealth.toolsListed = true;

    queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
    queueResponse(200, neighborsOk());
    await makeProvider().probe();

    expect(mockHttpRequest).toHaveBeenCalledTimes(2);
  });

  describe("isKgUnavailable", () => {
    it("is false when no probe has ever run", () => {
      expect(isKgUnavailable()).toBe(false);
    });

    it("is true immediately after a failed probe", async () => {
      queueConnectionError("ECONNREFUSED");
      await makeProvider().probe();
      expect(isKgUnavailable()).toBe(true);
    });

    it("is false after a subsequent successful probe", async () => {
      queueConnectionError("ECONNREFUSED");
      await makeProvider().probe();
      expect(isKgUnavailable()).toBe(true);

      queueResponse(200, toolsListResult(ALL_SIX_TOOLS));
      queueResponse(200, neighborsOk());
      await makeProvider().probe();
      expect(isKgUnavailable()).toBe(false);
    });
  });

  describe("re-probe throttle on listTools failure", () => {
    it("a failed listTools call re-probes exactly once, and updates sidecarHealth", async () => {
      queueConnectionError("ECONNREFUSED"); // the listTools attempt itself
      queueConnectionError("ECONNREFUSED"); // the triggered re-probe's tools/list attempt

      const p = makeProvider();
      const result = await p.listTools(Buffer.from("{}"), {});

      expect(result).toEqual([]);
      // maybeReprobe() is fired and forgotten (AII-650 refinement #2), so give it a few ticks
      // to land before asserting on the shared sidecarHealth record it updates.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockHttpRequest).toHaveBeenCalledTimes(2);
      expect(sidecarHealth.reachable).toBe(false);
      expect(sidecarHealth.checkedAt).not.toBeNull();
    });

    it("a second failure within 60s of the last check does not trigger another real probe", async () => {
      queueConnectionError("ECONNREFUSED"); // first listTools attempt
      queueConnectionError("ECONNREFUSED"); // its re-probe

      const p = makeProvider();
      await p.listTools(Buffer.from("{}"), {});
      // maybeReprobe() is fired and forgotten (AII-650 refinement #2) — wait for it to land
      // before reading checkedAt/reachable off the shared sidecarHealth record.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockHttpRequest).toHaveBeenCalledTimes(2);
      const checkedAtAfterFirst = sidecarHealth.checkedAt;

      queueConnectionError("ECONNREFUSED"); // second listTools attempt only — no further re-probe call queued
      const result = await p.listTools(Buffer.from("{}"), {});
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(result).toEqual([]);
      expect(mockHttpRequest).toHaveBeenCalledTimes(3);
      expect(sidecarHealth.checkedAt).toBe(checkedAtAfterFirst);
    });

    // AII-650 refinement #2: maybeReprobe() must be fired and forgotten, not awaited — the
    // triggering call should not pay for the re-probe's round trip before returning its own result.
    it("listTools returns without waiting for the triggered re-probe to finish", async () => {
      queueConnectionError("ECONNREFUSED"); // the listTools attempt itself
      // Re-probe's tools/list request: mockHttpRequest resolves it, but nothing ever calls
      // back or errors — if listTools awaited maybeReprobe(), this test would time out.
      mockHttpRequest.mockImplementationOnce(() => new PassThrough());

      const p = makeProvider();
      const result = await p.listTools(Buffer.from("{}"), {});

      expect(result).toEqual([]);
      expect(mockHttpRequest).toHaveBeenCalledTimes(2); // the attempt itself, plus the kicked-off re-probe
    });
  });
});

// ---- probeWithTimeout (AII-650 refinement #3) ----

describe("probeWithTimeout", () => {
  it("resolves with a recorded timeout when probe() does not resolve within the cap", async () => {
    const fastCheckedAt = Date.now();
    const slowProvider = {
      probe: () =>
        new Promise<SidecarHealth>((resolve) =>
          setTimeout(() => resolve({ reachable: true, toolsListed: true, lastError: null, checkedAt: fastCheckedAt }), 200),
        ),
    } as unknown as SidecarMemoryProvider;

    const health = await probeWithTimeout(slowProvider, 20);

    expect(health.reachable).toBe(false);
    expect(health.toolsListed).toBe(false);
    expect(health.lastError).toContain("timed out");
    expect(isKgUnavailable()).toBe(true);
  });

  it("resolves with the real probe result when it completes before the cap", async () => {
    const fastHealth: SidecarHealth = { reachable: true, toolsListed: true, lastError: null, checkedAt: Date.now() };
    const fastProvider = { probe: () => Promise.resolve(fastHealth) } as unknown as SidecarMemoryProvider;

    const health = await probeWithTimeout(fastProvider, 30_000);

    expect(health).toEqual(fastHealth);
  });

  it("clears the cap timer when the probe wins, so a healthy record is not overwritten 30 s later (PR #561 review)", async () => {
    vi.useFakeTimers();
    try {
      sidecarHealth.reachable = true;
      sidecarHealth.toolsListed = true;
      sidecarHealth.lastError = null;
      sidecarHealth.checkedAt = 1_700_000_000_000;
      const fastHealth: SidecarHealth = { ...sidecarHealth };
      const fastProvider = { probe: () => Promise.resolve(fastHealth) } as unknown as SidecarMemoryProvider;

      await expect(probeWithTimeout(fastProvider, 30_000)).resolves.toEqual(fastHealth);
      await vi.advanceTimersByTimeAsync(31_000);

      expect(sidecarHealth).toEqual(fastHealth);
      expect(isKgUnavailable()).toBe(false);
    } finally {
      vi.useRealTimers();
      sidecarHealth.reachable = false;
      sidecarHealth.toolsListed = false;
      sidecarHealth.lastError = null;
      sidecarHealth.checkedAt = null;
    }
  });

  it("records a thrown probe as a failed probe instead of hanging", async () => {
    const throwingProvider = { probe: () => Promise.reject(new Error("boom")) } as unknown as SidecarMemoryProvider;

    const health = await probeWithTimeout(throwingProvider, 30_000);

    expect(health.reachable).toBe(false);
    expect(health.lastError).toContain("boom");
    sidecarHealth.reachable = false;
    sidecarHealth.toolsListed = false;
    sidecarHealth.lastError = null;
    sidecarHealth.checkedAt = null;
  });
});

// ---- sidecarHealthFields (AII-650) ----

describe("sidecarHealthFields", () => {
  afterEach(() => {
    sidecarHealth.reachable = false;
    sidecarHealth.toolsListed = false;
    sidecarHealth.lastError = null;
    sidecarHealth.checkedAt = null;
  });

  it("reflects kgUnavailable=false and the sidecar record when no probe has failed", () => {
    sidecarHealth.reachable = true;
    sidecarHealth.toolsListed = true;
    sidecarHealth.lastError = null;
    sidecarHealth.checkedAt = 1_700_000_000_000;

    expect(sidecarHealthFields()).toEqual({
      kgUnavailable: false,
      sidecar: { reachable: true, toolsListed: true, lastError: null, checkedAt: 1_700_000_000_000 },
    });
  });

  it("reflects kgUnavailable=true and the error text after a failed probe", () => {
    sidecarHealth.reachable = false;
    sidecarHealth.toolsListed = false;
    sidecarHealth.lastError = "tools/list failed: ECONNREFUSED";
    sidecarHealth.checkedAt = 1_700_000_001_000;

    expect(sidecarHealthFields()).toEqual({
      kgUnavailable: true,
      sidecar: { reachable: false, toolsListed: false, lastError: "tools/list failed: ECONNREFUSED", checkedAt: 1_700_000_001_000 },
    });
  });

  it("returns a snapshot, not a live reference — mutating sidecarHealth afterward does not change the returned object", () => {
    sidecarHealth.lastError = null;
    const fields = sidecarHealthFields();
    sidecarHealth.lastError = "boom";
    expect(fields.sidecar.lastError).toBeNull();
  });
});

// ---- Stub second provider (contract test) ----

class StubMemoryProvider implements MemoryProvider {
  readonly id = "stub";
  readonly capabilities: MemoryProviderCapabilities = {
    hybridSearch: true,
    neighbors: true,
    path: false,
    provenance: false,
    stalenessStamp: false,
  };

  listTools(_body: Buffer, _headers: http.IncomingHttpHeaders): Promise<unknown[]> {
    return Promise.resolve([
      { name: "kg_hybrid_search", description: "Stub hybrid search" },
      { name: "kg_neighbors", description: "Stub neighbors" },
    ]);
  }

  callKgTool(_name: string, _args: Record<string, unknown>): Promise<KgToolResult> {
    return Promise.resolve({ ok: true, result: { content: [] } });
  }
}

describe("StubMemoryProvider (second provider — capability contract)", () => {
  it("declares path, provenance, and stalenessStamp false", () => {
    const p = new StubMemoryProvider();
    expect(p.capabilities.path).toBe(false);
    expect(p.capabilities.provenance).toBe(false);
    expect(p.capabilities.stalenessStamp).toBe(false);
  });

  it("declares hybridSearch and neighbors true", () => {
    const p = new StubMemoryProvider();
    expect(p.capabilities.hybridSearch).toBe(true);
    expect(p.capabilities.neighbors).toBe(true);
  });

  it("listTools returns only the supported tools (not kg_path or kg_provenance)", async () => {
    const p = new StubMemoryProvider();
    const tools = await p.listTools(Buffer.from("{}"), {});
    const names = (tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toContain("kg_hybrid_search");
    expect(names).toContain("kg_neighbors");
    expect(names).not.toContain("kg_path");
    expect(names).not.toContain("kg_provenance");
  });

  it("has id = 'stub'", () => {
    expect(new StubMemoryProvider().id).toBe("stub");
  });
});

// ---- resolveMemoryProvider ----

describe("resolveMemoryProvider", () => {
  it("returns a SidecarMemoryProvider when id is 'sidecar' and URL is set", () => {
    const p = resolveMemoryProvider("http://127.0.0.1:8765/mcp", "sidecar");
    expect(p).toBeInstanceOf(SidecarMemoryProvider);
  });

  it("returns a SidecarMemoryProvider when id is null (default is sidecar)", () => {
    const p = resolveMemoryProvider("http://127.0.0.1:8765/mcp", null);
    expect(p).toBeInstanceOf(SidecarMemoryProvider);
  });

  it("returns a SidecarMemoryProvider when id is undefined (default is sidecar)", () => {
    const p = resolveMemoryProvider("http://127.0.0.1:8765/mcp");
    expect(p).toBeInstanceOf(SidecarMemoryProvider);
  });

  it("returns null when sidecarUrl is null and id is 'sidecar'", () => {
    expect(resolveMemoryProvider(null, "sidecar")).toBeNull();
  });

  it("returns null when sidecarUrl is null and id is null", () => {
    expect(resolveMemoryProvider(null, null)).toBeNull();
  });

  it("returns null when sidecarUrl is null and id is undefined", () => {
    expect(resolveMemoryProvider(null)).toBeNull();
  });

  it("throws UnknownMemoryProviderError for an unrecognised provider id", () => {
    expect(() => resolveMemoryProvider("http://localhost:8765", "graphiti")).toThrow(UnknownMemoryProviderError);
  });

  it("UnknownMemoryProviderError message names the unknown id", () => {
    expect(() => resolveMemoryProvider(null, "zep")).toThrowError("zep");
  });
});

// ---- providerUnconfiguredReason ----

describe("providerUnconfiguredReason", () => {
  it("returns the diagnostic string when sidecarUrl is null and providerId is omitted", () => {
    expect(providerUnconfiguredReason(null)).toBe("sidecar: KG_SIDECAR_URL unset");
  });

  it("returns the diagnostic string when sidecarUrl is null and providerId is null", () => {
    expect(providerUnconfiguredReason(null, null)).toBe("sidecar: KG_SIDECAR_URL unset");
  });

  it("returns the diagnostic string when sidecarUrl is null and providerId is 'sidecar'", () => {
    expect(providerUnconfiguredReason(null, "sidecar")).toBe("sidecar: KG_SIDECAR_URL unset");
  });

  it("returns null when sidecarUrl is set (provider is configured)", () => {
    expect(providerUnconfiguredReason("http://127.0.0.1:8765/mcp")).toBeNull();
  });

  it("returns null when sidecarUrl is set and providerId is 'sidecar'", () => {
    expect(providerUnconfiguredReason("http://127.0.0.1:8765/mcp", "sidecar")).toBeNull();
  });
});
