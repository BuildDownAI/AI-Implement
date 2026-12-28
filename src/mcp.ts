import http from "node:http";
import { verifyMcpToken, resolveClientPath, getRefreshExpiry } from "./mcp-oauth.js";
import { recordAuthEvent, type AuthEventCause } from "./mcp-auth-events.js";
import { recheckIdentity, type AccessRole } from "./access-entries.js";
import { type MemoryProvider, KG_TOOL_CAPABILITY, getKgMemoryProvider } from "./kg-provider.js";
import type { Caller, IdentityKind } from "./mcp-identity.js";
import type { ToolListAnswer } from "./mcp-tool-list.js";
import { toolAllowsCaller, discoverTools, toolIsDiscovered, toolOperation, callTool } from "./restate/tools-client.js";
import { refreshRunnerBackendCache } from "./orchestrator-settings.js";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function json(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function bufferBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// ---- Orchestrator-native diagnostic tools ----

// The door serves three tools itself; every other tool is a handler on the orchestratorTools
// Restate service (AII-711). get_session_identity reports the door's own state (the
// identity/role this very request resolved to), which only exists at this layer.
const GET_SESSION_IDENTITY_TOOL = {
  name: "get_session_identity",
  description:
    "Returns the caller's email, sign-in provider, and role (user | admin | null when the identity has no allowlist entry) as the allowlist resolves them now. Admin-only skills call this first.",
  inputSchema: { type: "object", properties: {} },
};

export const LIST_ORCHESTRATOR_TOOLS = "list_orchestrator_tools";
export const CALL_ORCHESTRATOR_TOOL = "call_orchestrator_tool";

// Frozen: a client may hold an old copy of these names, arguments and annotations forever.
const FIXED_TOOLS: ToolListAnswer["tools"] = [
  {
    name: LIST_ORCHESTRATOR_TOOLS,
    description:
      "Lists every orchestrator tool you can use now, with its current description and input schema. Read this when a tool or an argument you expect is not in your own tool list.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: CALL_ORCHESTRATOR_TOOL,
    description:
      "Runs one orchestrator tool by name, with the same access checks and the same answer as a direct call. Read list_orchestrator_tools first for the current names and input schemas. It can run any write tool that you are allowed to run.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        arguments: { type: "object", additionalProperties: true },
      },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

// The two fixed tools and get_session_identity are answered here. tools/call sends every other
// well-formed name to the orchestratorTools Restate service (src/restate/tools.ts) through
// callTool(); the door keeps no list of those. Whether the handler exists, its role, and its
// operation all come from Restate — tools/list sources descriptions and schemas from
// discoverTools(), and idempotency handling asks toolOperation() what the handler published.
// Only call_orchestrator_tool checks its inner name first (unwrapToolCall), through the same
// short-lived cached list toolOperation() reads (toolIsDiscovered), so one discovery read
// serves many wrapped calls and both doors check names the same way.
// `params._meta.idempotencyKey` (AII-719, corrected 2026-09-17 on the AII-687 gate) is
// checked against IDEMPOTENCY_KEY_SHAPE (below, shared with src/admin.ts so the two doors
// cannot drift), scoped by the caller's identity with scopeIdempotencyKey (below), and then
// forwarded to callTool — but only when the discovered handler declares `operation: "write"`.
// `/mcp` is stateless — it has no session id and MCP clients restart their JSON-RPC ids on
// every connection — so nothing in a request names "one connection's attempt at this call"
// except what the caller states explicitly. A key derived from the access token's issue time
// and the JSON-RPC id (the prior design) let a second connection's write inside the same token
// lifetime collide with the first: proven live with `set_runner_mode` (a later connection's
// `id: 7` answered the first connection's cached result and changed nothing). A derived key
// protects the wrong thing — a client retry of one call whose response was lost — when MCP
// clients don't retry `tools/call` on their own; a repeat is a human or script expressing a
// new intent unless they say otherwise via this field.

/**
 * Every tool name is snake_case ASCII (src/restate/tools.ts's `tool()` registrations).
 * Shared with src/admin.ts so the two doors reject the same names before callTool() builds
 * an ingress URL; the shape is a traversal guard, not a tool list.
 */
export const TOOL_NAME_SHAPE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Shape for a caller-supplied idempotency key (AII-719): the same check on both doors —
 * `/mcp`'s `tools/call` (`params._meta.idempotencyKey`) and `POST /api/tools/<name>`'s
 * `Idempotency-Key` header. It lives here, not in src/restate/tools-client.ts, because
 * src/admin.ts may import Restate modules as types only (src/__tests__/restate-boundary.test.ts)
 * and already imports TOOL_NAME_SHAPE from this file.
 */
export const IDEMPOTENCY_KEY_SHAPE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The key that reaches Restate: the caller's identity, then the caller's own key. Restate scopes
 * a key by (service, handler, key) and has no notion of caller, so two callers that reuse one
 * literal key for the same write would otherwise attach to each other's cached result and the
 * second write would silently not run. The caller still names the request — its key is the
 * suffix, unchanged — and the prefix only keeps one caller's keys apart from another's.
 */
export function scopeIdempotencyKey(callerId: string, supplied: string): string {
  return `${callerId}:${supplied}`;
}

/**
 * Renders a non-string `params.name` for the unknown-tool error without coercing it.
 * `String(value)` calls an attacker-controlled `toString`/`valueOf`; a parsed JSON name such
 * as `{"toString": null}` makes that throw. JSON.stringify does not invoke those methods.
 */
function formatUnknownToolName(rawName: unknown): string {
  if (typeof rawName === "string") return rawName;
  if (rawName === null || rawName === undefined) return "";
  try {
    return JSON.stringify(rawName) ?? "";
  } catch {
    return "";
  }
}

// Reads the live KG provider rather than the boot copy: a set_kg_graph_source switch can start
// the sidecar and install a provider after boot, with no orchestrator restart.
function kgToolVisible(name: string): boolean {
  const capKey = KG_TOOL_CAPABILITY[name];
  if (capKey === undefined && !name.startsWith("kg_")) return true;
  const current = getKgMemoryProvider();
  if (!current) return false;
  return capKey === undefined || current.capabilities[capKey] === true;
}

/**
 * The tools both doors list for a caller: the two fixed tools, then the discovered handlers.
 * `/mcp` puts get_session_identity in front, which only that door serves.
 *
 * Hiding a tool the caller's role cannot use is a courtesy — the check in the handler is the
 * boundary. A kg_* tool is also omitted when no KG sidecar is configured, or when the provider
 * lacks that tool's capability (AII-641). When the admin API is unreachable, discoverTools()
 * returns an empty list, so the discovered set drops out until it recovers.
 */
export async function listToolsForCaller(caller: Caller): Promise<ToolListAnswer["tools"]> {
  const discovered = await discoverTools();
  return [
    ...FIXED_TOOLS,
    ...discovered
      .filter((t) => toolAllowsCaller(t, caller) && kgToolVisible(t.name))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
  ];
}

export function toolListResult(tools: ToolListAnswer["tools"]) {
  const structuredContent: ToolListAnswer = { tools };
  return { content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }], isError: false, structuredContent };
}

// `undefined` when no successful read placed the name in a list — there is no cached list, the
// held list is stale, or the forced read for a missing name failed. A name missing from a fresh
// cached list forces one new read, so a tool added by a deploy is callable at once.
async function toolExists(name: string, doorTools: string[]): Promise<boolean | undefined> {
  if (doorTools.includes(name)) return true;
  return toolIsDiscovered(name);
}

/**
 * Turns the arguments of `call_orchestrator_tool` into the inner call, which each door then runs
 * on its direct path. `doorTools` are the names that door answers itself. The log line carries
 * the inner name only, never an argument.
 */
export async function unwrapToolCall(
  args: unknown,
  callerKind: IdentityKind,
  doorTools: string[],
): Promise<{ refusal: string; unknown?: true } | { unavailable: true } | { name: string; arguments: unknown }> {
  const outer = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
  const { name } = outer;
  if (name === CALL_ORCHESTRATOR_TOOL) return { refusal: `${CALL_ORCHESTRATOR_TOOL} cannot call itself` };
  const unknown = { refusal: `Unknown tool: ${formatUnknownToolName(name)}`, unknown: true as const };
  if (typeof name !== "string" || !TOOL_NAME_SHAPE.test(name)) return unknown;
  const exists = await toolExists(name, doorTools);
  if (exists === undefined) return { unavailable: true };
  if (!exists) return unknown;
  console.log(`[mcp] call tool=${name} via=${CALL_ORCHESTRATOR_TOOL} kind=${callerKind}`);
  return { name, arguments: outer.arguments };
}

// ---- Main handler ----

export async function handleMcpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  // The boot-time provider is no longer read: tools/list's kg_* courtesy filter uses the
  // live one (getKgMemoryProvider), because set_kg_graph_source can install a provider
  // after boot (AII-1974). Kept in the signature so the boot wiring and tests keep positions.
  _provider: MemoryProvider | null,
  baseUrl: string | null,
  _providerDiagnostic?: string | null,
): Promise<void> {
  if (!baseUrl) {
    json(res, 503, { error: "MCP endpoint not configured: OAUTH_REDIRECT_BASE_URL is not set" });
    return;
  }

  const requestStart = Date.now();
  const auth = req.headers.authorization;
  const submitted = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
  const unauthorized = (cause: AuthEventCause, clientId: string | null, email: string | null): void => {
    recordAuthEvent({
      at: Date.now(),
      kind: "401",
      cause,
      clientId,
      clientPath: resolveClientPath(clientId),
      identityKind: email ? "human" : null,
      email,
      familyId: null,
      latencyMs: Date.now() - requestStart,
    });
    res.writeHead(401, {
      "Content-Type": "application/json",
      "WWW-Authenticate": `Bearer realm="MCP", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
    });
    res.end(JSON.stringify({ error: "unauthorized" }));
  };

  const verification = verifyMcpToken(submitted);
  if (!verification.ok) return unauthorized(verification.reason, verification.clientId, null);
  const identity = verification.identity;

  // An access token outlives a removal by up to an hour; re-checking closes that window.
  const recheck = recheckIdentity(identity);
  if (recheck.status === "unavailable") {
    json(res, 503, { error: "access control is unavailable" });
    return;
  }
  if (recheck.status === "denied") return unauthorized("allowlist", identity.clientId, identity.email);

  const role: AccessRole | null = recheck.status === "ok" ? recheck.entry?.role ?? null : null;
  const caller: Caller = { kind: identity.kind, email: identity.email, sub: identity.sub, provider: identity.provider, role, grants: [] };
  const sessionTools = async () => [GET_SESSION_IDENTITY_TOOL, ...(await listToolsForCaller(caller))];

  let body: Buffer;
  try {
    body = await bufferBody(req);
  } catch {
    json(res, 400, { error: "Failed to read request body" });
    return;
  }

  // Parse JSON-RPC to route diagnostic tools vs provider
  let rpc: JsonRpcRequest | null = null;
  if (req.method === "POST" && body.length > 0) {
    try {
      const parsed = JSON.parse(body.toString()) as JsonRpcRequest;
      if (parsed && typeof parsed === "object" && typeof parsed.method === "string") {
        rpc = parsed;
      }
    } catch {
      // not JSON-RPC; proxy verbatim
    }
  }

  // The JSON-RPC handshake (initialize/ping/notifications-initialized) is answered by the
  // orchestrator itself, never proxied: orchestrator-native tools exist regardless of the
  // sidecar, so a real MCP client (not just curl against tools/list) must be able to connect
  // on a sidecar-less boot. A kg_* call without a sidecar configured degrades inside its own
  // handler (src/restate/tools.ts) rather than gating here.
  if (rpc?.method === "initialize") {
    json(res, 200, {
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      result: {
        protocolVersion: (rpc.params?.protocolVersion as string) ?? "2025-03-26",
        serverInfo: { name: "ai-implement", version: "1.0.0" },
        capabilities: { tools: {} },
      },
    });
    return;
  }

  if (rpc?.method === "ping") {
    json(res, 200, { jsonrpc: "2.0", id: rpc.id ?? null, result: {} });
    return;
  }

  if (rpc?.method === "notifications/initialized") {
    // A notification per the JSON-RPC spec (no `id`, no result body expected) — the
    // streamable-HTTP transport acks with an empty 202 rather than a JSON-RPC envelope.
    res.writeHead(202, { "Content-Type": "application/json" });
    res.end();
    return;
  }

  if (rpc?.method === "tools/list") {
    json(res, 200, { jsonrpc: "2.0", id: rpc.id ?? null, result: { tools: await sessionTools() } });
    return;
  }

  if (rpc?.method === "tools/call") {
    let rawName = rpc.params?.name;
    let rawArgs = rpc.params?.arguments;
    if (rawName === CALL_ORCHESTRATOR_TOOL) {
      const inner = await unwrapToolCall(rawArgs, caller.kind, [LIST_ORCHESTRATOR_TOOLS, GET_SESSION_IDENTITY_TOOL.name]);
      if ("unavailable" in inner) {
        json(res, 503, { error: "restate-unavailable" });
        return;
      }
      if ("refusal" in inner) {
        json(res, 200, { jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32602, message: inner.refusal } });
        return;
      }
      ({ name: rawName, arguments: rawArgs } = inner);
    }
    const toolName = typeof rawName === "string" ? rawName : "";
    const toolArgs = (rawArgs as Record<string, unknown>) ?? {};

    if (toolName === LIST_ORCHESTRATOR_TOOLS) {
      json(res, 200, { jsonrpc: "2.0", id: rpc.id ?? null, result: toolListResult(await sessionTools()) });
      return;
    }

    if (toolName === "get_session_identity") {
      const refreshExpiresAt = await getRefreshExpiry(identity.clientId);
      const result = {
        email: identity.email,
        provider: identity.provider,
        role,
        kind: identity.kind,
        token: verification.token,
        refresh: refreshExpiresAt !== null ? { expiresAt: refreshExpiresAt } : null,
      };
      json(res, 200, {
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
      });
      return;
    }

    // Every well-formed name is sent to Restate; only the shape is checked here, before
    // callTool() builds an ingress URL. A name the service does not have comes back from the
    // ingress as a 4xx, which callTool() returns as a tool error (`404 ...`), the same answer
    // as POST /api/tools/<name>. A non-string or malformed name is still a JSON-RPC unknown tool.
    if (typeof rawName === "string" && TOOL_NAME_SHAPE.test(rawName)) {
      // A write carries an idempotency key only when the caller states one explicitly via
      // the MCP `_meta` extension point (see IDEMPOTENCY_KEY_SHAPE above) — the server never
      // derives one, but it does scope the caller's key by the caller's identity
      // (scopeIdempotencyKey above) so two callers cannot collide on one literal key. Only a
      // handler that publishes `operation: "write"` accepts the key; a read or an unknown /
      // undiscoverable handler ignores the field entirely, so the call is still sent with no key.
      let idempotencyKey: string | undefined;
      const meta = rpc.params?._meta;
      const supplied = meta && typeof meta === "object" ? (meta as Record<string, unknown>).idempotencyKey : undefined;
      // No key means no discovery: the operation only decides whether a supplied key applies.
      if (supplied !== undefined && (await toolOperation(toolName)) === "write") {
        if (typeof supplied !== "string" || !IDEMPOTENCY_KEY_SHAPE.test(supplied)) {
          json(res, 200, {
            jsonrpc: "2.0",
            id: rpc.id ?? null,
            error: { code: -32602, message: "params._meta.idempotencyKey must match ^[A-Za-z0-9._:-]{1,128}$" },
          });
          return;
        }
        idempotencyKey = scopeIdempotencyKey(identity.email ?? identity.clientId ?? "anonymous", supplied);
      }
      const callResult = await callTool(toolName, toolArgs, caller, idempotencyKey ? { idempotencyKey } : undefined);
      if (callResult.status === "unavailable") {
        json(res, 503, { error: "restate-unavailable" });
        return;
      }
      // The process cache behind getFlySessionsConfig() is filled by polling; refresh it here so
      // a write through /mcp takes effect at the next dispatch, as the admin Settings path does.
      if (toolName === "set_runner_backend" && callResult.status === "ok" && !callResult.isError) {
        await refreshRunnerBackendCache();
      }
      json(res, 200, {
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        result: {
          content: callResult.content,
          isError: callResult.isError,
          ...(callResult.structuredContent !== undefined ? { structuredContent: callResult.structuredContent } : {}),
        },
      });
      return;
    }

    // A non-string or malformed name never reaches Restate: it cannot name a handler, and a
    // `../`-bearing segment could otherwise resolve outside the orchestratorTools service.
    json(res, 200, {
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      error: { code: -32602, message: `Unknown tool: ${formatUnknownToolName(rawName)}` },
    });
    return;
  }

  // The raw sidecar proxy that used to sit here left with AII-711. What remains is the
  // streamable-HTTP contract the door itself implements: POST only (no SSE channel, no
  // server-side session to DELETE), notifications are acknowledged with no body, and any
  // other JSON-RPC method is method-not-found.
  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "POST", "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "method not allowed" }));
    return;
  }
  if (rpc && rpc.id === undefined && typeof rpc.method === "string" && rpc.method.startsWith("notifications/")) {
    res.writeHead(202);
    res.end();
    return;
  }
  json(res, 200, {
    jsonrpc: "2.0",
    id: rpc?.id ?? null,
    error: { code: -32601, message: `Method not found: ${rpc?.method ?? "unknown"}` },
  });
}
