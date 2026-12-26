import http from "node:http";
import { verifyMcpToken, resolveClientPath, getRefreshExpiry } from "./mcp-oauth.js";
import { recordAuthEvent, type AuthEventCause } from "./mcp-auth-events.js";
import { recheckIdentity, type AccessRole } from "./access-entries.js";
import { type MemoryProvider, KG_TOOL_CAPABILITY, getKgMemoryProvider } from "./kg-provider.js";
import type { Caller } from "./mcp-identity.js";
import { toolAllowsCaller, discoverTools, toolOperation, callTool, type DiscoveredTool } from "./restate/tools-client.js";
import { getAddonRecord, isAddonEnabled } from "./addon-record.js";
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

// get_session_identity is the one read tool that stays here rather than moving onto the
// orchestratorTools Restate service (AII-711): it reports the door's own state (the
// identity/role this very request resolved to), which only exists at this layer.
export const GET_SESSION_IDENTITY_TOOL = {
  name: "get_session_identity",
  description:
    "Returns the caller's email, sign-in provider, and role (user | admin) as the allowlist resolves them now. Admin-only skills call this first.",
  inputSchema: { type: "object", properties: {} },
};

// tools/call sends every well-formed name to the orchestratorTools Restate service
// (src/restate/tools.ts) through callTool(); the door keeps no tool list. Whether the
// handler exists, its role, and its operation all come from Restate — tools/list sources
// descriptions and schemas from discoverTools(), and idempotency handling asks
// toolOperation() what the handler published. get_session_identity above is the one read
// that stays here because it reports the door's own state (AII-711).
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

/** Whether a name is a knowledge-graph tool's, which `tools/list` hides while no graph serves it. */
export function isKgToolName(name: string): boolean {
  return name.startsWith("kg_");
}

/**
 * Whether the knowledge-graph rule lets `tools/list` show a tool.
 * A knowledge-graph tool, a `kg_` name or one in `KG_TOOL_CAPABILITY`,
 * shows only while a graph serves that tool's capability (AII-641).
 * Any other tool always shows.
 * `provider` is the live one, since a `set_kg_graph_source` switch can install one after boot,
 * with no restart (AII-1974).
 */
export function kgToolVisible(name: string, provider: MemoryProvider | null): boolean {
  const capKey = KG_TOOL_CAPABILITY[name];
  if (capKey === undefined && !isKgToolName(name)) return true;
  if (!provider) return false;
  return capKey === undefined || provider.capabilities[capKey] === true;
}

/**
 * Whether `tools/list` shows a discovered tool, apart from the caller's role.
 * Hiding is a courtesy, so a client never lists a tool it cannot call now.
 * Each handler still refuses a call from a stale list itself.
 * An add-on's tool shows only while its add-on is enabled,
 * and any other tool as `kgToolVisible` says.
 */
export function toolVisible(
  tool: Pick<DiscoveredTool, "name" | "addonId">,
  provider: MemoryProvider | null,
  addonEnabled: (addonId: string) => boolean,
): boolean {
  return tool.addonId !== undefined ? addonEnabled(tool.addonId) : kgToolVisible(tool.name, provider);
}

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
    // Every tool but get_session_identity is a handler on the orchestratorTools Restate service,
    // discovered live (AII-711).
    // get_session_identity reports the door's own state, so it is always listed.
    // Hiding a tool the caller's role cannot use is a courtesy:
    // the check in tools/call below is the boundary.
    // While the admin API is unreachable, discoverTools() returns an empty list,
    // so the discovered tools drop out until it recovers.
    const discovered = await discoverTools();
    const provider = getKgMemoryProvider();
    const addonEnabled = (addonId: string): boolean => isAddonEnabled(getAddonRecord(addonId));
    const restateTools = discovered
      .filter((t) => toolAllowsCaller(t, { kind: identity.kind, email: identity.email, sub: identity.sub, provider: identity.provider, role, grants: [] }) && toolVisible(t, provider, addonEnabled))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    json(res, 200, {
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      result: { tools: [GET_SESSION_IDENTITY_TOOL, ...restateTools] },
    });
    return;
  }

  if (rpc?.method === "tools/call") {
    const rawName = rpc.params?.name;
    const toolName = typeof rawName === "string" ? rawName : "";
    const toolArgs = (rpc.params?.arguments as Record<string, unknown>) ?? {};

    if (toolName === GET_SESSION_IDENTITY_TOOL.name) {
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
      const caller: Caller = { kind: identity.kind, email: identity.email, sub: identity.sub, provider: identity.provider, role, grants: [] };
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
