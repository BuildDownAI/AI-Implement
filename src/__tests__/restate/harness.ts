// Shared setup for every Restate test (AII-716). A test file under this folder never
// declares its own server, variants, start/stop hooks, or fetch helper — it imports them
// from here. See docs/restate.md § Testing for the rule. Every environment is the
// `restate-server` binary the product runs (AII-1195).
import type { ServiceDefinition, VirtualObjectDefinition, WorkflowDefinition } from "@restatedev/restate-sdk";
import { createEndpointHandler } from "@restatedev/restate-sdk/node";
import * as http2 from "node:http2";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { removeDeployment, runIntrospectionQuery } from "../../restate/admin-api.js";
import { startBinaryEnvironment } from "./binary-environment.js";
import type { BinaryEnvironment, BinaryEnvironmentOptions } from "./binary-environment.js";

/** The environment type the scenario files import: the binary environment. */
export type RestateEnvironment = BinaryEnvironment;

type RestateServices = Array<
  ServiceDefinition<string, unknown> | VirtualObjectDefinition<string, unknown> | WorkflowDefinition<string, unknown>
>;

// Single strict variant: combines immediate journal replay (INACTIVITY_TIMEOUT="0s")
// with fail-fast error surfacing (MAX_ATTEMPTS="1", ON_MAX_ATTEMPTS="kill") in one
// restate-server process. Scenarios that explicitly exercise engine retries use
// `startRetryEnabled` instead. Each entry is a one-element tuple, `[label]`, which
// is the shape the scenario files destructure.
export const VARIANTS = [["strict"]] as const satisfies ReadonlyArray<readonly ["strict"]>;

export async function startVariants(
  services: RestateServices,
  options: Pick<BinaryEnvironmentOptions, "invokerTimeouts" | "requestIdentity"> = {},
): Promise<Map<string, RestateEnvironment>> {
  const started = await Promise.all(
    VARIANTS.map(async ([variant]) => [variant, await startBinaryEnvironment({ ...options, services, variant })] as const),
  );
  return new Map(started);
}

/** Fault-injection scenarios need the engine's normal retry policy. Defaults to on-disk
 * storage so journal state survives a server restart; pass `storage: "memory"` when no
 * restart is exercised. */
export async function startRetryEnabled(
  services: RestateServices,
  options: Pick<BinaryEnvironmentOptions, "variant" | "storage" | "invokerTimeouts" | "requestIdentity"> = {},
): Promise<RestateEnvironment> {
  return startBinaryEnvironment({ storage: "disk", ...options, services });
}

/** Replace only the SDK endpoint, keeping the Restate server and its journal.
 * A server restart after this closes its old HTTP/2 sessions and reconnects to
 * the replacement endpoint at the same address. */
export async function replaceEndpoint(env: RestateEnvironment, services: RestateServices): Promise<http2.Http2Server> {
  const old = env.startedRestateHttpServer;
  const address = old.address() as AddressInfo;
  old.close();
  const replacement = http2.createServer(createEndpointHandler({ services }));
  await new Promise<void>((resolve, reject) => {
    replacement.once("error", reject);
    replacement.listen(address.port, address.address, resolve);
  });
  env.startedRestateHttpServer = replacement;
  return replacement;
}

/** One loopback port that a test holds for its whole length (AII-2469). The `net` listener
 *  binds port 0 once and stays bound until `stop`, so a port that the test released cannot be
 *  taken by another test in between. In the start state it drops every connection, which
 *  Restate answers as META0003 — the same answer, `unreachable`, as a port with no listener.
 *  `open` hands new connections to an HTTP/2 endpoint for `services`, replacing any previous
 *  endpoint and destroying its sockets: Restate keeps HTTP/2 sessions open, so an old session
 *  must not let it reach the services it replaced. */
export interface HeldLoopbackPort {
  /** The bound port on `127.0.0.1`; it stays bound until `stop`. */
  readonly port: number;
  /** Serve `services` on this port, dropping every connection to the previous state. */
  open(services: RestateServices): void;
  /** Destroy every live connection, then release the port. */
  stop(): Promise<void>;
}

export async function holdLoopbackPort(): Promise<HeldLoopbackPort> {
  const listener = net.createServer();
  const sockets = new Set<net.Socket>();
  let endpoint: http2.Http2Server | undefined;

  listener.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    if (endpoint) endpoint.emit("connection", socket);
    else socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });

  // `net.Server.close()` waits for open sockets, and a held port keeps Restate's sessions open.
  const dropSockets = (): void => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  };

  return {
    port: (listener.address() as AddressInfo).port,
    open(services) {
      dropSockets();
      endpoint = http2.createServer(createEndpointHandler({ services }));
    },
    async stop() {
      dropSockets();
      endpoint = undefined;
      await new Promise<void>((resolve, reject) => {
        listener.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

export async function stopAll(environments: Map<string, RestateEnvironment> | undefined): Promise<void> {
  if (!environments) return;
  await Promise.all([...environments.values()].map((env) => env.stop()));
}

/**
 * Wraps an async external effect so its first call performs the real effect and then
 * throws, simulating the "commit/dispatch/write succeeded but the caller crashed before
 * observing the acknowledgement" window a fault-injection scenario needs: the durable
 * `ctx.run` step this effect lives in sees a thrown error and the engine retries it, so
 * the assertion is "did the effect run exactly once, and did the retry reconcile instead
 * of repeating it" — never a journal internal. Every call after the first behaves
 * normally, so a scenario that also needs the effect's eventual real return value
 * (e.g. to keep driving the same fixture) still gets it on the retried attempt.
 */
export function crashAfterFirstCall<Args extends unknown[], R>(
  effect: (...args: Args) => Promise<R>,
): (...args: Args) => Promise<R> {
  let crashed = false;
  return async (...args: Args): Promise<R> => {
    const result = await effect(...args);
    if (!crashed) {
      crashed = true;
      throw new Error("injected crash: effect committed, caller never observed the response");
    }
    return result;
  };
}

// A `void` handler answers with an empty body on success. Reading response.text() first
// (rather than calling response.json() directly) lets an empty 2xx body resolve to
// `undefined` instead of throwing a JSON-parse error — the AII-709 regression: its
// pre-extraction copy of this helper called response.json() unconditionally and failed
// all 13 scenarios against issue/revoke.
async function post<T>(url: string, label: string, body: unknown, headers?: Record<string, string>): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${label} failed: ${response.status} ${text}`);
  }
  return (text === "" ? undefined : JSON.parse(text)) as T;
}

// Matches what serviceClient builds in @restatedev/restate-sdk-clients' ingress
// (doComponentInvocation): `${url}/${service}/${handler}`, with no `/restate/` prefix —
// that prefix is reserved for admin/introspection routes, not for invoking a handler.
export async function callService<T>(
  baseUrl: string,
  service: string,
  handler: string,
  body: unknown,
  headers?: Record<string, string>,
): Promise<T> {
  return post<T>(`${baseUrl}/${service}/${handler}`, `${service}/${handler}`, body, headers);
}

// Same convention for a virtual object: `${url}/${object}/${key}/${handler}`.
export async function callObject<T>(baseUrl: string, object: string, key: string, handler: string, body: unknown): Promise<T> {
  return post<T>(`${baseUrl}/${object}/${encodeURIComponent(key)}/${handler}`, `${object}/${key}/${handler}`, body);
}

export async function callWorkflow<T>(baseUrl: string, workflow: string, key: string, handler: string, body: unknown = {}): Promise<T> {
  return post<T>(`${baseUrl}/${workflow}/${encodeURIComponent(key)}/${handler}`, `${workflow}/${key}/${handler}`, body);
}

export async function attachWorkflow<T>(baseUrl: string, workflow: string, key: string): Promise<T> {
  return post<T>(`${baseUrl}/restate/attach`, `${workflow}/${key}/attach`, {
    target: "workflow", workflowName: workflow, workflowKey: key,
  });
}

/** Waits for one invocation, by id, to complete; a failed invocation rejects. Used where the id comes from the admin query, not a workflow key. */
export async function attachInvocation(baseUrl: string, invocationId: string): Promise<void> {
  const response = await fetch(`${baseUrl}/restate/invocation/${invocationId}/attach`);
  const text = await response.text();
  if (!response.ok) throw new Error(`attach ${invocationId} failed: ${response.status} ${text}`);
}

/** Poll `read` until `accept` approves the value, and return that value. On timeout the
 *  error names `label` and prints the last value read, so a flake reads as a diagnosis
 *  rather than a bare assertion diff. State produced by a one-way send, a schedule, or a
 *  resolve is always read through this, never behind a fixed sleep. */
export async function eventually<T>(
  read: () => T | Promise<T>,
  accept: (value: T) => boolean,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const { timeoutMs = 10_000, intervalMs = 25, label = "condition" } = opts;
  const stop = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > stop) {
      let printed: string;
      try {
        printed = JSON.stringify(value) ?? String(value);
      } catch {
        printed = String(value);
      }
      throw new Error(`eventually timed out after ${timeoutMs}ms waiting for ${label}; last value: ${printed}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs)); // restate-test-allow: the poll interval of eventually itself
  }
}

/** One `POST /query` on `sys_invocation` with the given `WHERE` text; returns `rows`.
 *  Wrap it in `eventually` — a scheduled send is not always visible the moment it is made. */
export async function queryInvocations(adminBaseUrl: string, where: string): Promise<Array<Record<string, unknown>>> {
  const response = await fetch(`${adminBaseUrl}/query`, { // restate-test-allow: the one sanctioned admin read
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query: `SELECT * FROM sys_invocation WHERE ${where}` }),
  });
  if (!response.ok) throw new Error(`POST /query failed: HTTP ${response.status}`);
  return ((await response.json()) as { rows: Array<Record<string, unknown>> }).rows;
}

/**
 * Waits until `count` invocations of `handler` matching `invokedBy` (a `sys_invocation` condition on the sender,
 * for example `invoked_by_id = '<id>'`) exist, then attaches to each so the caller reads state only after they ran.
 * A barrier call to the target does not order a send another invocation made; waiting on the send itself does.
 */
export async function awaitSentInvocations(
  adminBaseUrl: string,
  baseUrl: string,
  target: { service: string; key: string; handler: string },
  invokedBy: string,
  count = 1,
): Promise<number> {
  const rows = await eventually(
    () => queryInvocations(adminBaseUrl, `target_service_name = '${target.service}' AND target_service_key = '${target.key}' AND target_handler_name = '${target.handler}' AND ${invokedBy}`),
    (found) => found.length >= count,
    { label: `${count} ${target.service}/${target.handler} sent by ${invokedBy}` },
  );
  // An invocation that ended in failure (for example a refused `decide` answering 409) has still run: only completion matters here.
  for (const row of rows) await attachInvocation(baseUrl, String(row.id)).catch(() => undefined);
  return rows.length;
}

/** The full `sys_journal` rows of one invocation, in journal index order. A test that must prove a value is absent from the journal searches these. */
export async function journalEntries(adminBaseUrl: string, invocationId: string): Promise<Array<Record<string, unknown>>> {
  const response = await fetch(`${adminBaseUrl}/query`, { // restate-test-allow: sys_journal read, not an invocation lookup
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query: `SELECT * FROM sys_journal WHERE id = '${invocationId}' ORDER BY index` }),
  });
  if (!response.ok) throw new Error(`POST /query failed: HTTP ${response.status}`);
  return ((await response.json()) as { rows: Array<Record<string, unknown>> }).rows;
}

/** The journal rows as searchable text: JSON as given, plus every byte array in it (Restate stores payloads as
 *  `[123,34,...]`) decoded as UTF-8. A "this value is not in the journal" assertion searches this, not the raw JSON. */
export function journalText(entries: Array<Record<string, unknown>>): string {
  const parts: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      if (value.length > 0 && value.every((n) => Number.isInteger(n) && (n as number) >= 0 && (n as number) < 256)) {
        parts.push(Buffer.from(value as number[]).toString("utf8"));
      } else {
        value.forEach(visit);
      }
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(visit);
    }
  };
  for (const entry of entries) {
    parts.push(JSON.stringify(entry));
    if (typeof entry.entry_json === "string") visit(JSON.parse(entry.entry_json));
  }
  return parts.join("\n");
}

/** The JSON value a named `ctx.run` step journaled: the `Run` command's completion id, matched to its completion notification. */
export function journaledRunResult(entries: Array<Record<string, unknown>>, stepName: string): unknown {
  const parsed = entries.map((e) => JSON.parse(String(e.entry_json ?? "null")) as Record<string, any> | null);
  const command = parsed.find((e) => e?.Command?.Run?.name === stepName);
  if (!command) throw new Error(`no journal entry for step ${stepName}`);
  const completionId = command.Command.Run.completion_id;
  const done = parsed.find((e) => e?.Notification?.Completion?.Run?.completion_id === completionId);
  const success = done?.Notification?.Completion?.Run?.result?.Success as number[] | undefined;
  if (!success) throw new Error(`step ${stepName} has no journaled success result`);
  return success.length === 0 ? undefined : JSON.parse(Buffer.from(success).toString("utf8"));
}

/** The names of an invocation's journal entries, in journal order: `ctx.run` step names show the order a workflow ran its steps. */
export async function journalEntryNames(adminBaseUrl: string, invocationId: string): Promise<string[]> {
  const response = await fetch(`${adminBaseUrl}/query`, { // restate-test-allow: sys_journal read, not an invocation lookup
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query: `SELECT name FROM sys_journal WHERE id = '${invocationId}' ORDER BY index` }),
  });
  if (!response.ok) throw new Error(`POST /query failed: HTTP ${response.status}`);
  const rows = ((await response.json()) as { rows: Array<{ name?: string | null }> }).rows;
  return rows.map((r) => r.name ?? "").filter((n) => n !== "");
}

/** Cancels one invocation through the admin API (`PATCH /invocations/<id>/cancel`); `id` is a `sys_invocation` row id. */
export async function cancelInvocation(adminBaseUrl: string, id: string): Promise<void> {
  const response = await fetch(`${adminBaseUrl}/invocations/${encodeURIComponent(id)}/cancel`, { method: "PATCH" });
  if (!response.ok) throw new Error(`cancel of invocation ${id} failed: HTTP ${response.status}`);
}

/** Cleanup cancellation: an invocation that finished since the last query may return HTTP 409. */
export async function cancelInvocationIfLive(adminBaseUrl: string, id: string): Promise<void> {
  const response = await fetch(`${adminBaseUrl}/invocations/${encodeURIComponent(id)}/cancel`, { method: "PATCH" });
  if (!response.ok && response.status !== 409) throw new Error(`cancel of invocation ${id} failed: HTTP ${response.status}`);
}

/** Kills one invocation through the admin API (`PATCH /invocations/<id>/kill`): no `finally` runs and callers attached to it see a 409. */
export async function killInvocation(adminBaseUrl: string, id: string): Promise<void> {
  const response = await fetch(`${adminBaseUrl}/invocations/${encodeURIComponent(id)}/kill`, { method: "PATCH" });
  if (!response.ok) throw new Error(`kill of invocation ${id} failed: HTTP ${response.status}`);
}

/** Overwrites one Virtual Object state entry through the admin API, to plant a marker shape an older release wrote. */
export async function setObjectState(adminBaseUrl: string, service: string, key: string, stateKey: string, value: unknown): Promise<void> {
  await setObjectStates(adminBaseUrl, service, key, { [stateKey]: value });
}

/** Replaces an object's whole state with these keys (the admin API's `new_state` is not a merge). */
export async function setObjectStates(adminBaseUrl: string, service: string, key: string, state: Record<string, unknown>): Promise<void> {
  const newState = Object.fromEntries(Object.entries(state).map(([k, v]) => [k, [...Buffer.from(JSON.stringify(v))]]));
  const response = await fetch(`${adminBaseUrl}/services/${encodeURIComponent(service)}/state`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ object_key: key, new_state: newState }),
  });
  if (!response.ok) throw new Error(`state write for ${service}/${key} failed: HTTP ${response.status} ${await response.text()}`);
}

/** The one permitted wait: use it only before a NEGATIVE assertion ("nothing more
 *  happens"). Waiting for something to become true is `eventually`, never a sleep. */
export async function settle(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms)); // restate-test-allow: settle is the sanctioned negative wait
}

/** Poll a status read until its `step` equals `step`. The read is a status handler that
 *  returns `{ step }` (for `KgRefresh`, the `status` shared handler). A test that sends a
 *  signal calls this first, so it acts only after the workflow reached the named step. */
export async function waitForStep<S extends { step: string | null }>(
  read: () => S | Promise<S>,
  step: string,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<S> {
  return eventually(read, (status) => status.step === step, { label: `step ${step}`, ...opts });
}

export interface Gate<T = void> {
  /** Called by a fake. The first call marks the gate reached and parks until `release`;
   *  every call after `release` resolves at once with the released value. */
  wait(): Promise<T>;
  /** Releases every parked `wait()` and every later one. A second call is ignored. */
  release(value: T): void;
  /** Resolves once a fake has called `wait()`; rejects naming `label` after `timeoutMs` (default 10 s). */
  reached(opts?: { timeoutMs?: number; intervalMs?: number }): Promise<void>;
  isReached(): boolean;
}

/** A single-use gate that holds a fake dependency until the test releases it. It never
 *  re-arms: a re-arming gate would park a retried `ctx.run` step again and deadlock the
 *  scenario with no message. `reached()` polls with `eventually`, so it adds no timer. */
export function gate<T = void>(label: string): Gate<T> {
  let reached = false;
  let released = false;
  let value: T;
  let open!: (value: T) => void;
  const opened = new Promise<T>((resolve) => {
    open = resolve;
  });
  return {
    wait() {
      reached = true;
      return released ? Promise.resolve(value) : opened;
    },
    release(next: T) {
      if (released) return;
      released = true;
      value = next;
      open(next);
    },
    async reached(opts = {}) {
      await eventually(() => reached, Boolean, { ...opts, label: `gate "${label}" to be reached` });
    },
    isReached: () => reached,
  };
}

/**
 * Removes every deployment registered at `address` (a server's `http://host:port`, its root and every path under it), then checks each is gone.
 * A test that registers its own deployments calls this in its cleanup (docs/restate-testing.md), so a later test that reuses the port never meets them.
 */
export async function removeDeploymentsAt(adminBaseUrl: string, address: string): Promise<void> {
  const rows = await runIntrospectionQuery(fetch, adminBaseUrl, "SELECT id, endpoint FROM sys_deployment");
  const ours = rows.filter((row): row is { id: string; endpoint: string } => typeof row.id === "string" && typeof row.endpoint === "string"
    && (row.endpoint === address || row.endpoint.startsWith(`${address}/`)));
  for (const { id } of ours) {
    await removeDeployment(id, { adminBaseUrl });
    const response = await fetch(`${adminBaseUrl}/deployments/${encodeURIComponent(id)}`);
    if (response.status !== 404) throw new Error(`deployment ${id} at ${address} must be removed, but GET answers HTTP ${response.status}`);
  }
}
