// The client for the Restate server's admin API, and the endpoint's bind address it registers.
// It registers this process's endpoints and a runner's, runs the introspection queries,
// purges an invocation, and lists and removes deployments.
// It imports no service, so any module can use it without reaching `endpoint.ts`,
// whose service list imports every service.
import type { IdleRemovalResult, RegisteredDeployment, RestateForcedRegisterResult, RestateRegisterResult } from "../restate-admin-answers.js";
import { RESTATE_ADMIN_BASE_URL } from "./server.js";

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

/** What the count of open invocations leaves out, or takes in beside the usual. */
export interface OpenInvocationsOptions {
  /** One invocation not to count: the caller's own, when it asks from inside a Restate call. */
  excludeInvocationId?: string;
  /** Counts delayed sends whose timer has not fired, which a removal must wait for, since nothing serves them once their deployment is gone. */
  countScheduled?: boolean;
}

/** Signature of the count of open invocations that `register()` reads before forcing, and `removeIdleDeployment()` before removing. */
export type QueryNonCompletedInvocations = (
  fetchImpl: typeof fetch,
  adminBaseUrl: string,
  uri: string,
  options?: OpenInvocationsOptions,
) => Promise<number | null>;

/** For testing: override the admin API base URL, the fetch implementation, and the drain check. */
export interface RegisterDeps {
  adminBaseUrl?: string;
  fetchImpl?: typeof fetch;
  queryNonCompletedInvocations?: QueryNonCompletedInvocations;
  /** The deployment's path on the endpoint server: a mounted endpoint's (`startRestateEndpoints`), or none for the main endpoint at the root. */
  path?: string;
  /**
   * The caller's rule for a change that may register by force while invocations are still open, given the manifest Restate knows and the one its dry run re-read.
   * It answers why the change may, or nothing when the change has to drain first.
   */
  allowForce?: (known: Record<string, unknown>, candidate: Record<string, unknown>) => string | undefined;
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
 * the deployment a forced re-registration would replace, or a removal remove. Verified against the pinned 1.7.10
 * admin API (2026-09-25, spawned locally from the @restatedev/restate-server platform binary
 * this repo already depends on): `POST {adminBaseUrl}/query` with an `Accept: application/json`
 * header runs a DataFusion SQL statement over the server's introspection tables and answers
 * `{ rows: [...] }` as plain JSON — omitting that header answers Arrow IPC instead, which would
 * need `apache-arrow`, an undeclared transitive dependency (once pulled in only by a
 * since-removed test devDependency) this production module has no business on.
 *
 * `sys_deployment.endpoint` holds the root's URI with a trailing slash this module's own `uri`
 * never carries, and a path's without one, so both forms are matched.
 * Restate 1.7.10 does not always set `pinned_deployment_id`: a running handler suspended on an awakeable has
 * `last_attempt_deployment_id` instead, while an exclusive handler queued behind it has
 * neither deployment ID yet. For that last case, `sys_service` maps its target service
 * to the deployment currently serving it. Count all three forms, scoped to deployments
 * registered at this URI. `status != 'completed'` covers every other
 * non-terminal state (pending, ready, running, backing-off, suspended, paused) with one
 * comparison rather than an enumerated allowlist. `scheduled` is excluded unless the caller asks for it:
 * it is a delayed send whose timer has not fired, so it has no journal and no pinned deployment, and
 * when it fires it starts as a new invocation on whichever deployment then serves the service.
 * Counting it would hold a deploy for the whole delay (AII-1031). A removal counts it (`countScheduled`),
 * since once the deployment is gone no deployment serves the service, and the send fails when it fires
 * ("no deployment was found to process the invocation", restate-server 1.7.10, 2026-12-27).
 * A suspended `KgRepo.watch` is not scheduled but non-completed, so it counts: a live or paused refresh holds the drain (AII-1297).
 * Persistent Virtual Object state lives in the separate `state` table and never appears in `sys_invocation`,
 * so it is never counted — durable state alone is not active work (AII-721).
 *
 * A query error, a non-2xx response, or a response shape this function doesn't recognize all
 * resolve to `null` ("unknown"); `register()` treats that the same as a nonzero count and
 * declines the force, and `removeIdleDeployment()` keeps the deployment. No deployment registered yet at `uri` resolves to `0` — nothing to drain.
 */
export async function queryNonCompletedInvocations(
  fetchImpl: typeof fetch,
  adminBaseUrl: string,
  uri: string,
  options: OpenInvocationsOptions = {},
): Promise<number | null> {
  try {
    const normalized = uri.replace(/\/+$/, "");
    const escaped = sqlQuote(normalized);
    const oldDeployments =
      `(SELECT id FROM sys_deployment WHERE endpoint = '${escaped}' OR endpoint = '${escaped}/')`;
    const rows = await runIntrospectionQuery(
      fetchImpl,
      adminBaseUrl,
      (options.excludeInvocationId ? `SELECT COUNT(*) AS count FROM sys_invocation WHERE id != '${sqlQuote(options.excludeInvocationId)}' AND ` : "SELECT COUNT(*) AS count FROM sys_invocation WHERE ") +
      (options.countScheduled ? "status != 'completed' AND (" : "status != 'completed' AND status != 'scheduled' AND (") +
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
 * Registers the SDK endpoint at `deps.path` (the main one at the server's root) with Restate.
 * Every check below concerns the deployment at that address alone. On pinned server 1.7.10, the first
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
 * A changed manifest that the caller's `allowForce` rule gives a reason for registers by force even with calls open (`registered-allowed-force`).
 * The probe is only for an existing URI's 200 — a META0004 conflict never sends a
 * dry run. Every path is logged once. Boot waits for successful registration and
 * its hook; unreachable is fatal, while declined conflicts retry. Per-call checks
 * still answer 503 restate-unavailable during the boot wait and runtime transients.
 */
export async function register(deps: RegisterDeps = {}): Promise<RestateRegisterResult> {
  const adminBaseUrl = deps.adminBaseUrl ?? RESTATE_ADMIN_BASE_URL;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const uri = endpointAddress(deps.path);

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

  const { count: nonCompleted, threw } = await countOpenInvocations(deps, fetchImpl, adminBaseUrl, uri);
  const countFailure = threw !== undefined
    ? `invocation query threw (${threw})`
    : nonCompleted === null ? "could not determine non-completed invocations on the old deployment" : undefined;

  if (nonCompleted !== 0) {
    // A 200's two decline reasons (open calls, or a count it could not determine) both mean
    // the services might be the same as before, so ask Restate before declining (AII-2471).
    const probe = existingUri ? await probeServices(fetchImpl, adminBaseUrl, uri, body) : undefined;
    const openCalls = nonCompleted === null
      ? "an unknown number of non-completed invocations"
      : `${nonCompleted} non-completed invocation(s)`;
    if (probe?.unchanged) {
      console.error(
        `[restate] endpoint services at ${uri} are unchanged with ${openCalls} — registering without forcing; the open calls continue on the running code`,
      );
      return { outcome: "registered-no-force", detail: "services unchanged" };
    }
    const forceAllowedBecause = probe?.candidate !== undefined && body !== undefined ? deps.allowForce?.(body, probe.candidate) : undefined;
    if (forceAllowedBecause !== undefined) {
      const forced = await postForcedDeployment(fetchImpl, adminBaseUrl, uri);
      if (!forced.accepted) return forcedRegistrationFailed(uri, forced);
      console.error(`[restate] endpoint registered at ${uri} by force with ${openCalls}, since ${forceAllowedBecause} (HTTP ${forced.status})`);
      return { outcome: "registered-allowed-force", detail: forceAllowedBecause };
    }
    const detail = nonCompleted === null ? "invocation count unknown" : `${nonCompleted} non-completed invocation(s)`;
    const reason = countFailure ?? `${detail} on the old deployment`;
    const probeNote = probe?.failure ? `; the services dry run ${probe.failure}` : "";
    console.error(`[restate] endpoint registration conflict at ${uri} — ${reason}${probeNote}, declining force`);
    return { outcome: "declined-conflict", detail };
  }

  const forced = await postForcedDeployment(fetchImpl, adminBaseUrl, uri);
  if (!forced.accepted) return forcedRegistrationFailed(uri, forced);
  console.error(`[restate] endpoint registered at ${uri} (drained-force, zero non-completed invocations, HTTP ${forced.status})`);
  return { outcome: "registered-drained-force" };
}

/**
 * The invocations open on the deployment registered at `uri`, the one count every check before a forced registration or a removal reads.
 * `count` is null when it could not be read, with the error when the count threw. Only 0 means nothing is open.
 */
async function countOpenInvocations(
  deps: Pick<RegisterDeps, "queryNonCompletedInvocations">,
  fetchImpl: typeof fetch,
  adminBaseUrl: string,
  uri: string,
  options?: OpenInvocationsOptions,
): Promise<{ count: number | null; threw?: string }> {
  try {
    return { count: await (deps.queryNonCompletedInvocations ?? queryNonCompletedInvocations)(fetchImpl, adminBaseUrl, uri, options) };
  } catch (err) {
    return { count: null, threw: err instanceof Error ? err.message : String(err) };
  }
}

/** A forced registration of the address: its HTTP status once Restate accepts it, or why not, Restate's message when it answered and the error when it did not. */
async function postForcedDeployment(fetchImpl: typeof fetch, adminBaseUrl: string, uri: string): Promise<{ accepted: true; status: number } | { accepted: false; thrown: boolean; detail: string }> {
  try {
    const response = await postDeployment(fetchImpl, adminBaseUrl, uri, true);
    if (response.ok) return { accepted: true, status: response.status };
    const body = await safeJson(response);
    return { accepted: false, thrown: false, detail: typeof body?.message === "string" ? body.message : `HTTP ${response.status}` };
  } catch (err) {
    return { accepted: false, thrown: true, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** `register()`'s answer to a forced registration Restate did not accept, logged once. */
function forcedRegistrationFailed(uri: string, forced: { thrown: boolean; detail: string }): RestateRegisterResult {
  logForcedRegistrationRefused(uri, forced);
  return { outcome: "unreachable", detail: forced.detail };
}

/** The one line a forced registration Restate did not accept logs, for every caller: the address, then why. */
function logForcedRegistrationRefused(uri: string, forced: { thrown: boolean; detail: string }): void {
  console.error(forced.thrown
    ? `[restate] forced endpoint registration at ${uri}: admin API unreachable (${forced.detail})`
    : `[restate] forced endpoint registration at ${uri} failed: ${forced.detail}`);
}

/** The address an endpoint on this process's server registers at: the server's root, or a mounted endpoint's path under it. */
function endpointAddress(path = ""): string {
  const { host, port } = restateBindAddress();
  return `http://${host}:${port}${path}`;
}

/**
 * Registers the SDK endpoint at `deps.path` by force, whatever is still open on the deployment it replaces.
 * Only an add-on's bounded drain uses it, once `register()` has declined for as long as the bound allows: invocations of handlers the new version removed stay parked until an admin kills them or the handlers return.
 * The path is required, so it never forces the main endpoint at the root.
 */
export async function registerByForce(deps: Pick<RegisterDeps, "adminBaseUrl" | "fetchImpl"> & { path: string }): Promise<RestateForcedRegisterResult> {
  const uri = endpointAddress(deps.path);
  const forced = await postForcedDeployment(deps.fetchImpl ?? fetch, deps.adminBaseUrl ?? RESTATE_ADMIN_BASE_URL, uri);
  if (forced.accepted) {
    console.error(`[restate] endpoint registered at ${uri} (forced at its drain's bound, HTTP ${forced.status})`);
    return { registered: true };
  }
  logForcedRegistrationRefused(uri, forced);
  return { registered: false, detail: forced.detail };
}

/** `unchanged` when Restate re-read the same manifest; otherwise the manifest it re-read, or why the probe could not say. */
type ServiceProbe = { unchanged: true } | { unchanged: false; failure?: string; candidate?: Record<string, unknown> };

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
  return canonicalManifest(known) === canonicalManifest(candidate) ? { unchanged: true } : { unchanged: false, candidate };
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

/** One entry of a manifest list (`services`, `handlers`) that differs between two manifests: its name, and its entry on each side, absent on the side it was added or removed. */
export interface ChangedManifestEntry {
  name: string;
  known?: Record<string, unknown>;
  candidate?: Record<string, unknown>;
}

/** The entries of two manifest lists that differ, matched by name and compared as `canonicalManifest` compares manifests. */
export function changedManifestEntries(knownList: unknown, candidateList: unknown): ChangedManifestEntry[] {
  const byName = (list: unknown) => new Map((Array.isArray(list) ? list : [])
    .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object")
    .map((entry) => [String(entry.name), entry]));
  const knownEntries = byName(knownList);
  const candidateEntries = byName(candidateList);
  return [...new Set([...knownEntries.keys(), ...candidateEntries.keys()])].flatMap((name) => {
    const known = knownEntries.get(name);
    const candidate = candidateEntries.get(name);
    return known !== undefined && candidate !== undefined && canonicalManifest(known) === canonicalManifest(candidate) ? [] : [{ name, known, candidate }];
  });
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

/**
 * The deployments registered at addresses under `path` on this process's endpoint server, each with its own path.
 * Restate keeps each address as it was registered, so a deployment at another host or port, such as a runner's, is never listed.
 */
export async function listDeploymentsUnder(path: string, deps: Pick<RegisterDeps, "adminBaseUrl" | "fetchImpl"> = {}): Promise<RegisteredDeployment[]> {
  const root = endpointAddress();
  const under = `${endpointAddress(path)}/`;
  const rows = await runIntrospectionQuery(deps.fetchImpl ?? fetch, deps.adminBaseUrl ?? RESTATE_ADMIN_BASE_URL, "SELECT id, endpoint FROM sys_deployment");
  return rows.flatMap((row) => typeof row.id === "string" && typeof row.endpoint === "string" && row.endpoint.startsWith(under)
    ? [{ id: row.id, path: row.endpoint.slice(root.length).replace(/\/+$/, "") }]
    : []);
}

/**
 * Removes a deployment when no invocation is open on it, counted as `register()` counts them, with delayed sends counted too, since nothing serves one once the deployment is gone.
 * Otherwise it is kept, and the answer says how many are open, or `null` when the count could not be read.
 * Restate removes a deployment only by force, so the count and the removal are two calls: remove only a deployment nothing should call any more.
 */
export async function removeIdleDeployment(
  deployment: RegisteredDeployment,
  deps: Pick<RegisterDeps, "adminBaseUrl" | "fetchImpl" | "queryNonCompletedInvocations"> = {},
): Promise<IdleRemovalResult> {
  const adminBaseUrl = deps.adminBaseUrl ?? RESTATE_ADMIN_BASE_URL;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const { count: openInvocations } = await countOpenInvocations(deps, fetchImpl, adminBaseUrl, endpointAddress(deployment.path), { countScheduled: true });
  if (openInvocations !== 0) return { removed: false, openInvocations };
  await removeDeployment(deployment.id, { adminBaseUrl, fetchImpl });
  return { removed: true };
}

async function safeJson(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
