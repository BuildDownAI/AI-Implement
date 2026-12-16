import { keyBinding } from "./key-binding.js";
// The SDK endpoint for the run lifecycle's durable-execution engine (ADR 017, ADR 018),
// the `Operator` Virtual Object (AII-709), and the `orchestratorTools` service /mcp
// discovers and calls tools through (AII-710). kg-refresh is migrated: `src/index.ts`
// composes the `KgRepo` / `KgRefresh` services and registers them here. The Restate server
// (RestateSidecar, ../restate/server.ts, AII-627) reaches this endpoint by push, over
// HTTP/2 — nothing else calls it, which is why the bind address defaults to loopback and
// never leaves it (ADR 023).
import * as http2 from "node:http2";
import { createEndpointHandler } from "@restatedev/restate-sdk/node";
import type {
  ServiceDefinition,
  VirtualObjectDefinition,
  WorkflowDefinition,
} from "@restatedev/restate-sdk";
import { RESTATE_ADMIN_BASE_URL } from "./server.js";
import { operatorObject } from "./operator-object.js";
import { orchestratorTools } from "./tools.js";
import { runnerBackend } from "./runner-backend.js";
import { chatGptPlanAccount } from "./chatgpt-plan-account.js";
import { modelPrices } from "./model-prices.js";
import { accessBinding } from "./access-binding.js";
import { modelSettings } from "./model-settings.js";
import { modelAbTest } from "./model-ab-test.js";
import { setupChecks } from "./setup-checks.js";
import { diskSpace } from "./disk-space.js";

export type RestateService =
  | ServiceDefinition<string, unknown>
  | VirtualObjectDefinition<string, unknown>
  | WorkflowDefinition<string, unknown>;

// `Operator` (AII-709) is the first bound object, `orchestratorTools` (AII-710) the first
// bound service; a run kind's workflow module joins them here once one migrates (ADR 018
// case 1: kg-refresh); the `PlanningRun` and `ImplementationRun` workflows are passed in by `src/index.ts`. `ChatGptPlanAccount` (AII-1200) refreshes hosted ChatGPT plan tokens.
export const RESTATE_SERVICES: RestateService[] = [keyBinding, operatorObject, orchestratorTools, runnerBackend, chatGptPlanAccount, accessBinding, modelPrices, setupChecks, diskSpace, modelAbTest, modelSettings];

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 9080;

export interface RestateBindAddress {
  host: string;
  port: number;
}

export function restateBindAddress(): RestateBindAddress {
  const host = process.env.RESTATE_ENDPOINT_HOST?.trim() || DEFAULT_HOST;
  const rawPort = process.env.RESTATE_ENDPOINT_PORT?.trim();
  const parsedPort = rawPort === undefined || rawPort === "" ? NaN : Number(rawPort);
  const port = Number.isFinite(parsedPort) ? parsedPort : DEFAULT_PORT;
  return { host, port };
}

let warnedUnsigned = false;

/**
 * Request-identity keys for the endpoint (AII-976): the sidecar's own key, else
 * RESTATE_IDENTITY_KEY for an external server. With neither, the SDK accepts unsigned
 * requests and the warning is logged once.
 */
export function resolveIdentityKeys(sidecarKey?: string, env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const key = sidecarKey || env.RESTATE_IDENTITY_KEY?.trim();
  if (key) return [key];
  if (!warnedUnsigned) {
    warnedUnsigned = true;
    console.error("[restate] no request identity key — the endpoint accepts unsigned requests (loopback binding is the only control)");
  }
  return undefined;
}

export function createRestateEndpointHandler(
  services: RestateService[] = RESTATE_SERVICES,
  identityKeys?: string[],
) {
  return createEndpointHandler(identityKeys ? { services, identityKeys } : { services });
}

// Starts the SDK endpoint as an HTTP/2 server. Called from orchestrator boot
// (src/index.ts) once the RestateSidecar reports readiness, then followed by register().
export function startRestateEndpoint(
  services: RestateService[] = RESTATE_SERVICES,
  sidecarIdentityKey?: string,
): Promise<http2.Http2Server> {
  const { host, port } = restateBindAddress();
  const server = http2.createServer(
    createRestateEndpointHandler(services, resolveIdentityKeys(sidecarIdentityKey)),
  );
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

export type RestateRegisterOutcome =
  | "registered-no-force"
  | "registered-drained-force"
  | "declined-conflict"
  | "unreachable";

export interface RestateRegisterResult {
  outcome: RestateRegisterOutcome;
  detail?: string;
}

/** Signature of the drain check `register()` runs on a META0004 conflict before forcing. */
export type QueryNonCompletedInvocations = (
  fetchImpl: typeof fetch,
  adminBaseUrl: string,
  uri: string,
  excludeInvocationId?: string,
) => Promise<number | null>;

/** For testing: override the admin API base URL, the fetch implementation, and the drain check. */
export interface RegisterDeps {
  adminBaseUrl?: string;
  fetchImpl?: typeof fetch;
  queryNonCompletedInvocations?: QueryNonCompletedInvocations;
}

const META0004_CONFLICT = "META0004";
const META0003_UNREACHABLE = "META0003";

/** Registration bound (AII-728): a hung admin API must not hang boot indefinitely. Applies to both the no-force call and the forced retry, and (AII-721) the invocation-count query run in between. */
const REGISTER_TIMEOUT_MS = 10_000;

interface IntrospectionRow {
  [column: string]: unknown;
}

export async function runIntrospectionQuery(
  fetchImpl: typeof fetch,
  adminBaseUrl: string,
  sql: string,
): Promise<IntrospectionRow[]> {
  const response = await fetchImpl(`${adminBaseUrl}/query`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query: sql }),
    signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`admin API query failed: HTTP ${response.status}`);
  }
  const body = (await response.json()) as { rows?: unknown };
  if (!Array.isArray(body.rows)) {
    throw new Error("unexpected admin API query response shape (no rows array)");
  }
  return body.rows as IntrospectionRow[];
}

/**
 * Purges one completed invocation (journal and all) through the admin API
 * (`PATCH /invocations/{id}/purge`, restate-server 1.7.10). A 404/409 means it is already gone
 * or not purgeable-as-completed; both are treated as done so callers stay idempotent.
 */
export async function purgeInvocation(fetchImpl: typeof fetch, adminBaseUrl: string, invocationId: string): Promise<void> {
  const response = await fetchImpl(`${adminBaseUrl}/invocations/${encodeURIComponent(invocationId)}/purge`, {
    method: "PATCH",
    signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS),
  });
  if (!response.ok && response.status !== 404 && response.status !== 409) {
    throw new Error(`admin API purge of ${invocationId} failed: HTTP ${response.status}`);
  }
}

export function sqlQuote(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Counts non-completed invocations pinned to the deployment currently registered at `uri` —
 * the deployment a forced re-registration would replace. Verified against the pinned 1.7.10
 * admin API (2026-09-25, spawned locally from the @restatedev/restate-server platform binary
 * this repo already depends on): `POST {adminBaseUrl}/query` with an `Accept: application/json`
 * header runs a DataFusion SQL statement over the server's introspection tables and answers
 * `{ rows: [...] }` as plain JSON — omitting that header answers Arrow IPC instead, which would
 * need `apache-arrow`, an undeclared transitive dependency (once pulled in only by a
 * since-removed test devDependency) this production module has no business on.
 *
 * `sys_deployment.endpoint` holds the registered URI with a trailing slash this module's own
 * `uri` never carries, so both forms are matched. Restate 1.7.10 does not always set
 * `pinned_deployment_id`: a running handler suspended on an awakeable has
 * `last_attempt_deployment_id` instead, while an exclusive handler queued behind it has
 * neither deployment ID yet. For that last case, `sys_service` maps its target service
 * to the deployment currently serving it. Count all three forms, scoped to deployments
 * registered at this URI. `status != 'completed'` covers every other
 * non-terminal state (pending, ready, running, backing-off, suspended, paused) with one
 * comparison rather than an enumerated allowlist. `scheduled` is deliberately excluded: it is
 * a delayed send whose timer has not fired, so it has no journal and no pinned deployment, and
 * when it fires it starts as a new invocation on whichever deployment then serves the service.
 * Counting it would hold a deploy for the whole delay (AII-1031). A suspended `KgRepo.watch`
 * is not scheduled but non-completed, so it counts: a live or paused refresh holds the drain (AII-1297). Persistent Virtual Object state lives in the separate
 * `state` table and never appears in `sys_invocation`, so it is never counted — durable state
 * alone is not active work (AII-721).
 *
 * A query error, a non-2xx response, or a response shape this function doesn't recognize all
 * resolve to `null` ("unknown"); `register()` treats that the same as a nonzero count and
 * declines the force. No deployment registered yet at `uri` resolves to `0` — nothing to drain.
 */
export async function queryNonCompletedInvocations(
  fetchImpl: typeof fetch,
  adminBaseUrl: string,
  uri: string,
  excludeInvocationId?: string,
): Promise<number | null> {
  try {
    const normalized = uri.replace(/\/+$/, "");
    const escaped = sqlQuote(normalized);
    const oldDeployments =
      `(SELECT id FROM sys_deployment WHERE endpoint = '${escaped}' OR endpoint = '${escaped}/')`;
    const rows = await runIntrospectionQuery(
      fetchImpl,
      adminBaseUrl,
      (excludeInvocationId ? `SELECT COUNT(*) AS count FROM sys_invocation WHERE id != '${sqlQuote(excludeInvocationId)}' AND ` : "SELECT COUNT(*) AS count FROM sys_invocation WHERE ") +
      "status != 'completed' AND status != 'scheduled' AND (" +
        `pinned_deployment_id IN ${oldDeployments} OR ` +
        `last_attempt_deployment_id IN ${oldDeployments} OR ` +
        "(pinned_deployment_id IS NULL AND last_attempt_deployment_id IS NULL AND " +
        `target_service_name IN (SELECT name FROM sys_service WHERE deployment_id IN ${oldDeployments})))`,
    );
    const count = rows[0]?.count;
    return typeof count === "number" ? count : null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[restate] invocation-count query failed (${message}) — treating as unknown`);
    return null;
  }
}

/**
 * Registers the SDK endpoint with Restate. On pinned server 1.7.10, the first
 * registration answers 201, but re-registering an existing URI answers 200
 * without re-discovering the endpoint at all — even if its service set changed.
 * For an existing URI, before deciding whether a forced discovery is needed, ask
 * Restate to re-read the endpoint with `force: true, dry_run: true`, which
 * compares the real services without registering anything (AII-2471). If that
 * manifest equals the one the 200 answered with — ignoring `revision` and the
 * order of lists and keys — nothing changed, so register as `registered-no-force`
 * and let the open calls run on the new code: the endpoint is already serving.
 * Otherwise treat the 200 like META0004: only force discovery after confirming
 * zero non-completed invocations on the deployment it would replace. A forced
 * replacement with active invocations could strand their journals. The deploy
 * interlock normally drains them first; a caller that finds registration
 * declined should retry on a timer (createRestateRegistrationGate, src/index.ts).
 * The probe is only for an existing URI's 200 — a META0004 conflict never sends a
 * dry run. Every path is logged once. Boot waits for successful registration and
 * its hook; unreachable is fatal, while declined conflicts retry. Per-call checks
 * still answer 503 restate-unavailable during the boot wait and runtime transients.
 */
export async function register(deps: RegisterDeps = {}): Promise<RestateRegisterResult> {
  const adminBaseUrl = deps.adminBaseUrl ?? RESTATE_ADMIN_BASE_URL;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const queryInvocations = deps.queryNonCompletedInvocations ?? queryNonCompletedInvocations;
  const { host, port } = restateBindAddress();
  const uri = `http://${host}:${port}`;

  let response: Response;
  try {
    response = await postDeployment(fetchImpl, adminBaseUrl, uri, false);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[restate] endpoint registration: admin API unreachable (${message})`);
    return { outcome: "unreachable", detail: message };
  }

  if (response.ok && response.status !== 200) {
    console.error(`[restate] endpoint registered at ${uri} (no-force, HTTP ${response.status})`);
    return { outcome: "registered-no-force" };
  }

  // An existing URI's 200 carries the manifest Restate already knows, which the dry-run
  // probe below compares against. An error answer carries the restate_code instead.
  const body = await safeJson(response);
  const code = typeof body?.restate_code === "string" ? body.restate_code : undefined;

  if (!response.ok && code !== META0004_CONFLICT) {
    const message = typeof body?.message === "string" ? body.message : `HTTP ${response.status}`;
    console.error(`[restate] endpoint registration failed: ${message}`);
    return { outcome: "unreachable", detail: message };
  }

  const existingUri = response.ok;

  let nonCompleted: number | null;
  let countFailure: string | undefined;
  try {
    nonCompleted = await queryInvocations(fetchImpl, adminBaseUrl, uri);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    countFailure = `invocation query threw (${message})`;
    nonCompleted = null;
  }
  if (nonCompleted === null && countFailure === undefined) {
    countFailure = "could not determine non-completed invocations on the old deployment";
  }

  if (nonCompleted !== 0) {
    // A 200's two decline reasons (open calls, or a count it could not determine) both mean
    // the services might be the same as before, so ask Restate before declining (AII-2471).
    const probe = existingUri ? await probeServices(fetchImpl, adminBaseUrl, uri, body) : undefined;
    if (probe?.unchanged) {
      const openCalls = nonCompleted === null
        ? "an unknown number of non-completed invocations"
        : `${nonCompleted} non-completed invocation(s)`;
      console.error(
        `[restate] endpoint services at ${uri} are unchanged with ${openCalls} — registering without forcing; the open calls continue on the running code`,
      );
      return { outcome: "registered-no-force", detail: "services unchanged" };
    }
    const detail = nonCompleted === null ? "invocation count unknown" : `${nonCompleted} non-completed invocation(s)`;
    const reason = countFailure ?? `${detail} on the old deployment`;
    const probeNote = probe?.failure ? `; the services dry run ${probe.failure}` : "";
    console.error(`[restate] endpoint registration conflict at ${uri} — ${reason}${probeNote}, declining force`);
    return { outcome: "declined-conflict", detail };
  }

  let forced: Response;
  try {
    forced = await postDeployment(fetchImpl, adminBaseUrl, uri, true);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[restate] endpoint registration: admin API unreachable on forced retry (${message})`);
    return { outcome: "unreachable", detail: message };
  }

  if (!forced.ok) {
    const forcedBody = await safeJson(forced);
    const message = typeof forcedBody?.message === "string" ? forcedBody.message : `HTTP ${forced.status}`;
    console.error(`[restate] forced endpoint registration failed: ${message}`);
    return { outcome: "unreachable", detail: message };
  }

  console.error(`[restate] endpoint registered at ${uri} (drained-force, zero non-completed invocations, HTTP ${forced.status})`);
  return { outcome: "registered-drained-force" };
}

/** `unchanged` when Restate re-read the same manifest; otherwise why the probe could not say so. */
type ServiceProbe = { unchanged: true } | { unchanged: false; failure?: string };

/**
 * Asks Restate to re-read an existing URI and compares that manifest with the one the
 * duplicate-URI 200 answered with (AII-2471). `force: true, dry_run: true` runs discovery and
 * answers the services without registering or changing anything (verified against
 * restate-server 1.7.10, 2026-12-16); its answer and the 200's differ only in `revision` and
 * the order of lists and keys when the service set did not change.
 *
 * Fails closed: a missing manifest on either side, a rejected or thrown dry run, or an answer
 * without a `services` list all answer `unchanged: false`, so the caller declines the force
 * as before. The caller logs the outcome, so every path is logged once.
 */
async function probeServices(
  fetchImpl: typeof fetch,
  adminBaseUrl: string,
  uri: string,
  known: Record<string, unknown> | undefined,
): Promise<ServiceProbe> {
  // The 200 carried no manifest, so there is nothing to compare and no request to send.
  if (known === undefined || !Array.isArray(known.services)) return { unchanged: false };
  let response: Response;
  try {
    response = await postDeployment(fetchImpl, adminBaseUrl, uri, true, true);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { unchanged: false, failure: `threw (${message})` };
  }
  if (!response.ok) return { unchanged: false, failure: `answered HTTP ${response.status}` };
  const candidate = await safeJson(response);
  if (candidate === undefined || !Array.isArray(candidate.services)) return { unchanged: false, failure: "answered no services" };
  return canonicalManifest(known) === canonicalManifest(candidate) ? { unchanged: true } : { unchanged: false };
}

/**
 * One comparable text for a deployment manifest: `revision` removed at every depth (a dry
 * run answers the next revision, not the registered one), object keys sorted, and every
 * list sorted by its own canonical text — Restate answers the same set in another order.
 */
export function canonicalManifest(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalManifest).sort().join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "revision")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalManifest(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function postDeployment(
  fetchImpl: typeof fetch,
  adminBaseUrl: string,
  uri: string,
  force: boolean,
  dryRun = false,
): Promise<Response> {
  const body: Record<string, unknown> = { uri };
  if (force) body.force = true;
  if (dryRun) body.dry_run = true;
  return fetchImpl(`${adminBaseUrl}/deployments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS),
  });
}

/** Result of one `POST /deployments` attempt for a runner's Restate endpoint. */
export type RegisterRunnerDeploymentResult =
  | { ok: true; deploymentId: string }
  | { ok: false; reason: "unreachable" }
  | { ok: false; reason: "rejected"; status: number };

/**
 * Registers a runner's Restate deployment in one attempt. The caller retries with
 * `ctx.sleep` between attempts: a retry loop inside one `ctx.run` is one long step that
 * the invoker inactivity timeout can stop (AII-2036).
 *
 * On restate-server 1.7.10 a deployment whose URI is not serving yet answers HTTP 500
 * with `restate_code: "META0003"` (checked 2026-11-19). Anything else that refuses the
 * request is `rejected`; the caller decides whether to retry it.
 */
export async function registerRunnerDeployment(
  uri: string,
  expectedServiceName: string,
  deps: Pick<RegisterDeps, "adminBaseUrl" | "fetchImpl"> = {},
): Promise<RegisterRunnerDeploymentResult> {
  const adminBaseUrl = deps.adminBaseUrl ?? RESTATE_ADMIN_BASE_URL;
  const fetchImpl = deps.fetchImpl ?? fetch;

  const response = await postDeployment(fetchImpl, adminBaseUrl, uri, false);
  if (response.ok) {
    const body = await safeJson(response);
    const deploymentId = typeof body?.id === "string" ? body.id : undefined;
    if (!deploymentId) return { ok: false, reason: "rejected", status: response.status };
    if (!Array.isArray(body?.services) || !body.services.some(
      service => service !== null && typeof service === "object" && service.name === expectedServiceName,
    )) {
      await removeDeployment(deploymentId, { adminBaseUrl, fetchImpl });
      console.error(`[restate] removed old runner deployment ${deploymentId}; expected service ${expectedServiceName}`);
      return { ok: false, reason: "unreachable" };
    }
    return { ok: true, deploymentId };
  }

  const body = await safeJson(response);
  if (body?.restate_code === META0003_UNREACHABLE) return { ok: false, reason: "unreachable" };
  return { ok: false, reason: "rejected", status: response.status };
}

/**
 * Removes one Restate deployment, forcing removal so the admin API does not answer 501.
 * A 404 is success: the deployment is already gone, and a cleanup must stay idempotent.
 */
export async function removeDeployment(
  deploymentId: string,
  deps: Pick<RegisterDeps, "adminBaseUrl" | "fetchImpl"> = {},
): Promise<void> {
  const adminBaseUrl = deps.adminBaseUrl ?? RESTATE_ADMIN_BASE_URL;
  const fetchImpl = deps.fetchImpl ?? fetch;

  const response = await fetchImpl(`${adminBaseUrl}/deployments/${encodeURIComponent(deploymentId)}?force=true`, {
    method: "DELETE",
    signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS),
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(`admin API removal of deployment ${deploymentId} failed: HTTP ${response.status}`);
  }
}

async function safeJson(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
