// Discovers and calls tools bound to the orchestratorTools Restate service (src/restate/tools.ts,
// AII-710), mirroring the admin-API/ingress shim in restatedev/ai-examples' mcp/restate-mcp
// example. Both addresses are fixed sidecar constants (ADR 023) — see src/restate/server.ts.
//
// The credential never enters the request to the ingress: only the already-verified Caller
// does, because the ingress journals request bodies (the trust boundary named in AII-710).
import { OPENROUTER_COST_TOOL_TIMEOUT_MS } from "../openrouter-cost-limits.js";
import type { AccessRole } from "../access-entries.js";
import type { Caller } from "../mcp-identity.js";
import { systemCaller } from "../mcp-identity.js";
import { restateCanServe } from "./status.js";
import { RESTATE_ADMIN_BASE_URL, RESTATE_INGRESS_BASE_URL } from "./server.js";

const ORCHESTRATOR_TOOLS_SERVICE = "orchestratorTools";

/** Admin discovery bound (AII-728): a hung admin API must not hang /mcp's tools/list. */
const DISCOVER_TOOLS_TIMEOUT_MS = 5_000;
/** Tool ingress bound (AII-728): a hung ingress must not hang a tools/call caller forever. */
export const CALL_TOOL_TIMEOUT_MS = 60_000;

/**
 * How long a non-empty discovery result answers a name check and `toolOperation` before it is
 * read again. One cached list serves many wrapped calls.
 */
const TOOL_OPERATION_CACHE_MS = 60_000;

export interface DiscoveredTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  role: AccessRole;
  operation?: "read" | "write";
  grant?: Caller["grants"][number];
  grantOnly?: boolean;
}

/** Shape of the fields this module reads from the admin API's GET /services/<name> response. */
interface AdminHandlerMetadata {
  name: string;
  documentation?: string;
  metadata?: Record<string, string>;
  input_json_schema?: { properties?: Record<string, unknown> } | null;
}

interface AdminServiceMetadata {
  handlers?: AdminHandlerMetadata[];
}

/** For testing: override the admin API base URL and the fetch implementation. */
export interface DiscoverToolsDeps {
  adminBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Reads the admin API for the orchestratorTools service and returns one entry per handler
 * carrying the "mcp.type" metadata key — the discovery contract src/restate/tools.ts's
 * tool() wrapper writes. `operation` comes from "mcp.operation" and stays undefined when the
 * key is missing or outside `read`/`write`: while a new deployment waits for registration,
 * Restate serves the old deployment's metadata, so dropping such a handler would empty
 * `tools/list`. `inputSchema` is projected back to the handler's own `args` shape:
 * the wire schema is `{ caller, args }` (tools.ts), but a caller of tools/list should see
 * only the tool's own arguments, matching what the pre-migration DIAG_TOOLS literal showed.
 * A connection failure, a non-2xx response, or an unparsable body all degrade to an empty
 * list — the same silent-omission precedent the kg_* tools already use when their capability
 * doesn't exist for a session (src/mcp.ts's tools/list).
 */
export async function discoverTools(deps: DiscoverToolsDeps = {}): Promise<DiscoveredTool[]> {
  return (await tryDiscoverTools(deps)) ?? [];
}

/** `discoverTools`, but `undefined` when the catalogue cannot be read, so that is not taken as empty. */
export async function tryDiscoverTools(deps: DiscoverToolsDeps = {}): Promise<DiscoveredTool[] | undefined> {
  const adminBaseUrl = deps.adminBaseUrl ?? RESTATE_ADMIN_BASE_URL;
  const fetchImpl = deps.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchImpl(`${adminBaseUrl}/services/${ORCHESTRATOR_TOOLS_SERVICE}`, {
      signal: AbortSignal.timeout(DISCOVER_TOOLS_TIMEOUT_MS),
    });
  } catch {
    return undefined;
  }
  if (!response.ok) return undefined;

  let body: AdminServiceMetadata;
  try {
    body = (await response.json()) as AdminServiceMetadata;
  } catch {
    return undefined;
  }

  const tools: DiscoveredTool[] = [];
  for (const handler of body.handlers ?? []) {
    if (handler.metadata?.["mcp.type"] !== "tool") continue;
    const role = handler.metadata["mcp.role"];
    if (role !== "user" && role !== "admin") continue;
    const rawOperation = handler.metadata["mcp.operation"];
    const operation = rawOperation === "read" || rawOperation === "write" ? rawOperation : undefined;
    const args = handler.input_json_schema?.properties?.args;
    const inputSchema =
      typeof args === "object" && args !== null
        ? (args as Record<string, unknown>)
        : { type: "object", properties: {} };
    tools.push({
      name: handler.name,
      description: handler.documentation ?? "",
      inputSchema,
      role,
      operation,
      ...(handler.metadata["mcp.grant"] ? { grant: handler.metadata["mcp.grant"] as Caller["grants"][number] } : {}),
      ...(handler.metadata["mcp.grantOnly"] === "true" ? { grantOnly: true } : {}),
    });
  }
  return tools;
}

/**
 * The discovered tool names and schemas, for in-process agents that supply their own
 * schema rather than a hand-maintained list that can drift from the registry — a thin
 * pass-through over `discoverTools` so this module has one discovery implementation.
 */
export async function toolCatalog(deps: DiscoverToolsDeps = {}): Promise<DiscoveredTool[]> {
  return discoverTools(deps);
}

interface ToolOperationCacheEntry {
  expiresAt: number;
  tools: DiscoveredTool[];
}

// Keyed by admin base URL: the sidecar is a fixed constant in production, but tests and a
// future second deployment must not share one URL's discovery with another's.
const toolOperationCache = new Map<string, ToolOperationCacheEntry>();

/** Clears the shared tool-list cache; tests use it so one scenario's URL/clock never leaks into the next. */
export function resetToolOperationCache(): void {
  toolOperationCache.clear();
}

type ToolListDeps = DiscoverToolsDeps & { now?: () => number };

/**
 * Reads the catalogue and replaces the cached entry with the result. A failed read
 * (`undefined`) leaves the entry's list alone but moves its expiry out by a full window, so a
 * stale list keeps answering without every call paying the discovery timeout — including a
 * read forced by a missing name, which still reports `undefined` to its caller. A readable
 * empty catalogue deletes the entry, because an empty catalogue is a real answer and must not
 * keep an older list alive.
 */
async function refreshToolList(deps: ToolListDeps): Promise<DiscoveredTool[] | undefined> {
  const adminBaseUrl = deps.adminBaseUrl ?? RESTATE_ADMIN_BASE_URL;
  const now = deps.now ?? Date.now;
  const tools = await tryDiscoverTools(deps);
  if (tools === undefined) {
    const cached = toolOperationCache.get(adminBaseUrl);
    if (cached) cached.expiresAt = now() + TOOL_OPERATION_CACHE_MS;
    return undefined;
  }
  if (tools.length === 0) {
    toolOperationCache.delete(adminBaseUrl);
  } else {
    toolOperationCache.set(adminBaseUrl, { tools, expiresAt: now() + TOOL_OPERATION_CACHE_MS });
  }
  return tools;
}

/**
 * The shared cached tool list, and where it came from. `cached` and `read` are fresh; `stale`
 * is an older list kept because the refresh failed, with its expiry extended so a hung admin
 * API does not cost every call the discovery timeout. `undefined` means there is no list and
 * the read failed.
 */
async function cachedToolList(deps: ToolListDeps): Promise<{ tools: DiscoveredTool[]; source: "cached" | "read" | "stale" } | undefined> {
  const adminBaseUrl = deps.adminBaseUrl ?? RESTATE_ADMIN_BASE_URL;
  const now = deps.now ?? Date.now;
  const cached = toolOperationCache.get(adminBaseUrl);
  if (cached && now() < cached.expiresAt) return { tools: cached.tools, source: "cached" };

  const tools = await refreshToolList(deps);
  if (tools === undefined) {
    if (!cached) return undefined;
    return { tools: cached.tools, source: "stale" };
  }
  return { tools, source: "read" };
}

/**
 * Whether a wrapped call may run `name`. Both doors reach this through `unwrapToolCall`
 * (`src/mcp.ts`), so they check names against one cached list. A name in the list is known,
 * even when the refresh read fails. A name missing from a fresh cached list causes one new
 * read, so a tool added by a deploy works at once; a name missing from a list this call has
 * just read is refused without a second read. `undefined` means no successful read placed the
 * name in a list — there is no cached list, the held list is stale, or the forced read failed —
 * which the door answers as `503 restate-unavailable`.
 */
export async function toolIsDiscovered(name: string, deps: ToolListDeps = {}): Promise<boolean | undefined> {
  const list = await cachedToolList(deps);
  if (list === undefined) return undefined;
  if (list.tools.some((tool) => tool.name === name)) return true;
  if (list.source !== "cached") return list.source === "read" ? false : undefined;

  const refreshed = await refreshToolList(deps);
  if (refreshed === undefined) return undefined;
  return refreshed.some((tool) => tool.name === name);
}

/**
 * Returns the operation a handler publishes via `mcp.operation`, or `undefined` when the
 * handler is not known or publishes no operation. Both doors decide whether a caller-supplied
 * idempotency key applies from this answer, so neither keeps a tool list of its own. It reads
 * the same cached list `toolIsDiscovered` does: one read serves both a wrapped call's name
 * check and its idempotency lookup, and a failed refresh keeps the last list rather than
 * dropping the key. A missing name never causes a second read here. `now` is injectable so
 * tests exercise the window without a real clock.
 */
export async function toolOperation(
  name: string,
  deps: ToolListDeps = {},
): Promise<"read" | "write" | undefined> {
  const list = await cachedToolList(deps);
  if (list === undefined) return undefined;
  return list.tools.find((tool) => tool.name === name)?.operation;
}

export type CallToolResult =
  | {
      status: "ok";
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    }
  | { status: "unavailable" };

/** A non-null, non-array object: the shape `ToolResponse.structuredContent` admits. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** For testing: override the ingress base URL and the fetch implementation. */
export interface CallToolDeps {
  ingressBaseUrl?: string;
  fetchImpl?: typeof fetch;
  /**
   * `true` when the sidecar is `ready` and the endpoint `registered` (AII-1281). While registration
   * is declined, the registered deployment is the old one, and a call that reaches a handler it lacks
   * (RT0018) retries forever and pins the drain. Same name and meaning as the LateExternalReview hook.
   */
  restateReady?: () => boolean;
  /**
   * Restate's own idempotency key (https://docs.restate.dev/operate/invocation#invoke-a-handler-idempotently),
   * sent as the `idempotency-key` header. Restate scopes it by (service, handler, key), so a
   * second call with the same key attaches to the first invocation's result instead of running
   * the handler again. Set only when the caller supplied a key, and already scoped by the
   * caller's identity (`scopeIdempotencyKey` in src/mcp.ts, applied by both doors) so two
   * callers that reuse one literal key cannot collide (AII-719). Writes only; a read call
   * never passes one.
   */
  idempotencyKey?: string;
}

/**
 * Posts `{ caller, args }` to the ingress at `<service>/<name>` and returns the handler's
 * ToolResponse. A deploy hold does not stop a call: a call a restart cuts off does not stay open (Restate kills it,
 * or runs it once more when the new version is already up and still has the handler), and the code that
 * starts work makes its own hold check. While Restate is not ready and registered it
 * answers `{ status: "unavailable" }` without contacting the ingress. A connection failure or a 5xx response answers `{ status: "unavailable" }`
 * — the signal src/mcp.ts maps to `503 { error: "restate-unavailable" }`.
 *
 * `name` is percent-encoded before it reaches the URL: an unencoded `../other-service/x`
 * would let `fetch`'s own dot-segment normalization route the request at a sibling
 * service outside `ORCHESTRATOR_TOOLS_SERVICE`, bypassing every role check this module and
 * `src/restate/tools.ts`'s wrapper enforce. This is defense in depth — the primary guard is
 * the caller-provided name shape check at the route in src/admin.ts.
 */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  caller: Caller,
  deps: CallToolDeps = {},
): Promise<CallToolResult> {
  // Both MCP and POST /api/tools/<name> enter through this seam.
  const restateReady = deps.restateReady ?? restateCanServe;
  if (!restateReady()) return { status: "unavailable" };
  const ingressBaseUrl = deps.ingressBaseUrl ?? RESTATE_INGRESS_BASE_URL;
  const fetchImpl = deps.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchImpl(`${ingressBaseUrl}/${ORCHESTRATOR_TOOLS_SERVICE}/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(deps.idempotencyKey ? { "idempotency-key": deps.idempotencyKey } : {}),
      },
      body: JSON.stringify({ caller, args }),
      signal: AbortSignal.timeout(name === "check_openrouter_costs" ? OPENROUTER_COST_TOOL_TIMEOUT_MS : CALL_TOOL_TIMEOUT_MS),
    });
  } catch {
    return { status: "unavailable" };
  }
  // Only a connection failure or a 5xx means Restate is unavailable. A 4xx from the ingress
  // (unknown handler, an args shape zod rejects) is the caller's error and is answered as a
  // tool error with the real status, so it is not mistaken for a down sidecar (AII-711).
  if (response.status >= 500) return { status: "unavailable" };
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    return { status: "ok", isError: true, content: [{ type: "text", text: `${response.status} ${text}`.trim() }] };
  }

  try {
    const body = (await response.json()) as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
      structuredContent?: unknown;
    };
    return {
      status: "ok",
      content: body.content,
      isError: body.isError,
      // Only a plain object passes: an absent, null, array, or scalar value leaves the key
      // off entirely, so a code caller's whole-body contract sees today's answer unchanged.
      ...(isPlainObject(body.structuredContent) ? { structuredContent: body.structuredContent } : {}),
    };
  } catch {
    return { status: "unavailable" };
  }
}

/**
 * Calls a tool as in-process orchestrator code, unattributed to a person: `Caller`
 * is always `systemCaller()` (`{ kind: "system", email: null, role: "admin" }`), so a
 * tool's own role check never refuses this caller. Same handler, same wrapper, no HTTP
 * hop — the ingress round trip is what makes this "direct" versus `/mcp`'s `tools/call`.
 */
export async function callToolAsSystem(
  name: string,
  args: Record<string, unknown>,
  deps: CallToolDeps = {},
): Promise<CallToolResult> {
  return callTool(name, args, systemCaller(), deps);
}

/** Discovery mirrors the handler wrapper; the handler still enforces admission. */
export function toolAllowsCaller(tool: DiscoveredTool, caller: Caller): boolean {
  const granted = tool.grant !== undefined && caller.grants.includes(tool.grant);
  if (tool.grantOnly) return granted;
  const admitted = granted || caller.role === "admin" || caller.role === tool.role;
  if (!admitted) return false;
  // A machine caller is admitted to a write only by a declared matching grant
  // (AII-2511); a role alone (the service role is `user`) is not enough.
  return !(tool.operation === "write" && caller.kind === "service" && !granted);
}
