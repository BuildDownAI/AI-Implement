import type { ImplementationSandbox } from "./implementation-launch.js";
import crypto from "node:crypto";
import type { LocalRunnerServeInput } from "./local-docker.js";

import {
  MODEL_AUTH_BACKENDS,
  MODEL_AUTH_ENV,
  parseSealedModelAuthBootstrap,
  type SealedModelAuthBootstrapV1,
  isEphemeralPolicyEnvName,
} from "./model-auth-contract.js";
import { isSafeProtectionKeyRef } from "./model-auth-seal.js";
import {
  MODEL_CREDENTIAL_KEYS,
  MODEL_SESSION_KEYS,
  PROTECTED_BOOTSTRAP_KEYS,
  PROTECTED_BOOTSTRAP_PREFIXES,
} from "./pipeline/process-env.js";
import { encodeTrustedRunConfig, type RunConfigV1 } from "./run-config.js";

import {
  DURABLE_RUNNER_DISPATCH_ID_KEY,
  DURABLE_RUNNER_PIPELINE_KEY,
  DURABLE_RUNNER_PURPOSE_KEY,
  type DURABLE_RUNNER_PURPOSE_VALUE,
} from "./durable-runner.js";

// ── Types ────────────────────────────────────────────────────────────────────

export interface MachineGuest {
  cpu_kind: "shared" | "performance";
  cpus: number;
  memory_mb: number;
}

export interface MachineService {
  internal_port: number;
  protocol: string;
  ports: Array<{ port: number; handlers: string[] }>;
}

export interface MachineSecret {
  env_var: string; // env var name inside the machine
  name?: string;   // app-level secret name when it differs from env_var
}

export interface MachineProcess {
  entrypoint?: string[];
  cmd?: string[];
  env?: Record<string, string>;
  exec?: string[];
  user?: string;
  ignore_app_secrets?: boolean;
  secrets?: MachineSecret[];
}

export interface MachineConfig {
  image: string;
  env?: Record<string, string>;
  guest?: MachineGuest;
  services?: MachineService[];
  auto_destroy?: boolean;
  restart?: { policy: string };
  metadata?: Record<string, string>;
  processes?: MachineProcess[];
  init?: { entrypoint?: string[]; cmd?: string[] };
}

export interface MachineExitEvent {
  exit_code?: number;
  guest_exit_code?: number;
  guest_signal?: number;
  signal?: number;
  oom_killed?: boolean;
}

export interface MachineEvent {
  type: string;
  status?: string;
  source?: string;
  timestamp?: number;
  request?: { exit_event?: MachineExitEvent };
}

export interface Machine {
  id: string;
  name: string;
  state: string;
  /** The current VM instance; an `update` answers with the new one (the replace target). */
  instance_id?: string;
  private_ip?: string;
  region: string;
  created_at: string;
  updated_at: string;
  config: MachineConfig;
  events?: MachineEvent[];
}

export interface CreateMachineOpts {
  name?: string;
  region?: string;
  min_secrets_version?: number;
  config: MachineConfig;
}

// ── API Helpers ──────────────────────────────────────────────────────────────

export const FLY_API_BASE = "https://api.machines.dev/v1";

export function flyHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

// ── Machine CRUD ─────────────────────────────────────────────────────────────

export async function createMachine(
  token: string,
  appName: string,
  opts: CreateMachineOpts,
): Promise<Machine> {
  const url = `${FLY_API_BASE}/apps/${appName}/machines`;
  const res = await fetch(url, {
    method: "POST",
    headers: flyHeaders(token),
    body: JSON.stringify(opts),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Failed to create machine in ${appName} (${res.status}): ${body}`);
  }

  return (await res.json()) as Machine;
}

/** A non-2xx Fly Machines answer. The message text is unchanged; `status` and `retryAfterSeconds` let callers branch without parsing it. */
export class FlyApiError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  constructor(message: string, res: { status: number; headers?: { get(name: string): string | null } }) {
    super(message);
    this.name = "FlyApiError";
    this.status = res.status;
    const raw = Number(res.headers?.get("retry-after"));
    this.retryAfterSeconds = Number.isFinite(raw) && raw > 0 ? raw : null;
  }
}

export async function getMachine(
  token: string,
  appName: string,
  machineId: string,
  timeoutMs?: number,
): Promise<Machine> {
  const url = `${FLY_API_BASE}/apps/${appName}/machines/${machineId}`;
  const ac = timeoutMs === undefined ? undefined : new AbortController();
  const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : undefined;
  try {
    const res = await fetch(url, { headers: flyHeaders(token), ...(ac ? { signal: ac.signal } : {}) });

    if (!res.ok) {
      const body = await res.text();
      throw new FlyApiError(`Failed to get machine ${machineId} (${res.status}): ${body}`, res);
    }

    return (await res.json()) as Machine;
  } finally {
    clearTimeout(timer);
  }
}

/** The runner's Fly hostname endpoint, once Fly has assigned a private IP. */
export async function getMachineRunnerAddress(
  token: string,
  appName: string,
  machineId: string,
): Promise<string | null> {
  const machine = await getMachine(token, appName, machineId);
  return machine.private_ip ? `http://${machineId}.vm.${appName}.internal:9080` : null;
}

export async function listMachines(
  token: string,
  appName: string,
): Promise<Machine[]> {
  const url = `${FLY_API_BASE}/apps/${appName}/machines`;
  const res = await fetch(url, { headers: flyHeaders(token) });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Failed to list machines in ${appName} (${res.status}): ${body}`);
  }

  return (await res.json()) as Machine[];
}

export async function stopMachine(
  token: string,
  appName: string,
  machineId: string,
): Promise<void> {
  const url = `${FLY_API_BASE}/apps/${appName}/machines/${machineId}/stop`;
  const res = await fetch(url, {
    method: "POST",
    headers: flyHeaders(token),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Failed to stop machine ${machineId} (${res.status}): ${body}`);
  }
}

export async function startMachine(
  token: string,
  appName: string,
  machineId: string,
): Promise<void> {
  const url = `${FLY_API_BASE}/apps/${appName}/machines/${machineId}/start`;
  const res = await fetch(url, {
    method: "POST",
    headers: flyHeaders(token),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Failed to start machine ${machineId} (${res.status}): ${body}`);
  }
}

/** Replaces the machine's config. Fly takes the whole config (no partial update), so pass a full one. */
export async function updateMachine(
  token: string,
  appName: string,
  machineId: string,
  config: MachineConfig,
): Promise<Machine> {
  const url = `${FLY_API_BASE}/apps/${appName}/machines/${machineId}`;
  const res = await fetch(url, {
    method: "POST",
    headers: flyHeaders(token),
    body: JSON.stringify({ config }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new FlyApiError(`Failed to update machine ${machineId} (${res.status}): ${body}`, res);
  }

  return (await res.json()) as Machine;
}

export interface SettleOptions {
  timeoutMs?: number;
  intervalMs?: number;
  /** Accepted end states. Default: any state but `replacing`. */
  until?: readonly string[];
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls the machine until its state is not `replacing` (Fly is still applying an update) and
 * returns it; null when the machine is gone (404). Throws on timeout, naming the last state.
 * `/wait?state=` cannot express "anything but replacing", so this polls `getMachine`.
 */
export async function waitForMachineSettled(
  token: string,
  appName: string,
  machineId: string,
  { timeoutMs = SETTLE_TIMEOUT_MS, intervalMs = 1_000, until }: SettleOptions = {},
): Promise<Machine | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let machine: Machine;
    try {
      machine = await getMachine(token, appName, machineId);
    } catch (err) {
      if (err instanceof FlyApiError && err.status === 404) return null;
      throw err;
    }
    if (until ? until.includes(machine.state) : machine.state !== "replacing") return machine;
    if (Date.now() + intervalMs > deadline) {
      throw new Error(`Timeout waiting for machine ${machineId} to settle (state=${machine.state})`);
    }
    await sleep(intervalMs);
  }
}

export const CLEAR_ATTEMPTS = 3;
export const SETTLE_TIMEOUT_MS = 60_000;
const DEFAULT_RATE_LIMIT_WAIT_MS = 2_000;
/** Longest a 429 `Retry-After` may stall one `clearMachineEnv` pass, whatever Fly asks for. */
export const MAX_RATE_LIMIT_WAIT_MS = 30_000;
/** Upper bound of one `clearMachineEnv` call, excluding HTTP latency: each pass settles twice and may sleep once on a 429. */
export const CLEAR_MACHINE_ENV_MAX_MS = CLEAR_ATTEMPTS * (2 * SETTLE_TIMEOUT_MS + MAX_RATE_LIMIT_WAIT_MS);

function isEnvCleared(machine: Machine, metadata?: Record<string, string>): boolean {
  if (Object.keys(machine.config.env ?? {}).length > 0) return false;
  return Object.entries(metadata ?? {}).every(([k, v]) => machine.config.metadata?.[k] === v);
}

/**
 * Settles the machine, replaces its config with the same one and `env: {}`, settles again and
 * reads it back; returns only when the env is empty and the requested metadata keys are present.
 * Fly's update on a stopped machine applies the config without starting it (AII-1123), so this
 * never calls `start`. Optional `metadata` is merged into the same update: Fly applies the update
 * after the API answers, so a separate metadata write afterwards is overwritten by the update's
 * older snapshot.
 *
 * A 409 "concurrent update in progress" and a 429 are waits, not failures (AII-1190): the 409
 * means an update is applying, the 429 waits `retry-after` (else 2 s); both re-read and, if the
 * env is still set, update again, up to three attempts.
 */
export const GONE_BEFORE_SCRUB = "gone before the scrub";

export async function clearMachineEnv(
  token: string,
  appName: string,
  machineId: string,
  metadata?: Record<string, string>,
  settle: SettleOptions = {},
): Promise<void> {
  let last: Machine | null = null;
  for (let attempt = 1; attempt <= CLEAR_ATTEMPTS; attempt++) {
    const machine = await waitForMachineSettled(token, appName, machineId, settle);
    if (!machine) throw new Error(`Failed to get machine ${machineId} (404): ${GONE_BEFORE_SCRUB}`);
    // Fly reports a destroyed machine as a state rather than a 404; it is gone all the same.
    if (machine.state === "destroyed") throw new Error(`Machine ${machineId} is destroyed (404): ${GONE_BEFORE_SCRUB}`);
    // Already clean (e.g. an SDK retry of a scrub Fly applied): no second update, no second replace window.
    if (isEnvCleared(machine, metadata)) return;
    const config = { ...machine.config, env: {} };
    try {
      await updateMachine(
        token,
        appName,
        machineId,
        metadata ? { ...config, metadata: { ...machine.config.metadata, ...metadata } } : config,
      );
    } catch (err) {
      if (err instanceof FlyApiError && err.status === 409 && /concurrent update in progress|machine is replacing/i.test(err.message)) {
        // An update is applying; the settle at the top of the next pass waits it out.
      } else if (err instanceof FlyApiError && err.status === 429) {
        await sleep(err.retryAfterSeconds !== null ? Math.min(err.retryAfterSeconds * 1000, MAX_RATE_LIMIT_WAIT_MS) : DEFAULT_RATE_LIMIT_WAIT_MS);
      } else {
        throw err;
      }
      const after = await waitForMachineSettled(token, appName, machineId, settle);
      if (after && isEnvCleared(after, metadata)) return;
      last = after;
      continue;
    }
    const after = await waitForMachineSettled(token, appName, machineId, settle);
    if (after && isEnvCleared(after, metadata)) return;
    last = after;
    break;
  }
  throw new Error(`Scrub of machine ${machineId} not verified: state=${last?.state ?? "gone"}, env keys=[${Object.keys(last?.config.env ?? {}).join(",")}]`);
}

/**
 * Process exit code from a stopped machine's terminal event, or null when unreadable.
 * Verified against live Fly machines (2026-07):
 *   - clean exit N≠0 → type "exit",  exit_event.exit_code = N   (guest_exit_code omitted)
 *   - clean exit 0   → exit_event has NO exit_code (Fly omits the zero) → null → treated as clean
 *   - killed / OOM   → type "crash", exit_event.exit_code = -1  (+ guest_signal)
 * 
 * Match on the exit_event field (type is "exit" OR "crash"); events are newest-first; prefer
 * exit_code (the field a clean non-zero exit populates).
 * Fully optional-chained, so any shape drift degrades to null rather than throwing.
 * (Session machines run auto_destroy:false, so a normally-exited machine stays `stopped` with this event present.)
 */
export function readMachineExitCode(machine: Machine): number | null {
  const exit = machine.events?.find((e) => e.request?.exit_event)?.request?.exit_event;
  return exit?.exit_code ?? exit?.guest_exit_code ?? null;
}

export interface MachineExit {
  exitCode: number | null;
  signal: number | null;
  oomKilled: boolean | null;
  timestamp: number | null;
}

/** True only when recorded events contain no evidence that the machine started. */
export function machineNeverStarted(machine: Machine): boolean {
  const events = machine.events;
  return !!events?.length && !events.some(event => event.type === "start");
}

/**
 * Terminal exit details from the newest event carrying an exit_event (all null when none exists).
 * Raw: Fly omits exit_code for a clean exit 0, so `exitCode: null` with an event present is a
 * clean exit (see readMachineExitCode). Every field is optional-chained and degrades to null.
 */
export function readMachineExit(machine: Machine): MachineExit {
  const event = machine.events?.find((e) => e.request?.exit_event);
  const exit = event?.request?.exit_event;
  return {
    exitCode: exit?.exit_code ?? exit?.guest_exit_code ?? null,
    signal: exit?.guest_signal ?? exit?.signal ?? null,
    oomKilled: exit?.oom_killed ?? null,
    timestamp: event?.timestamp ?? null,
  };
}

export async function destroyMachine(
  token: string,
  appName: string,
  machineId: string,
  force = true,
): Promise<void> {
  const url = `${FLY_API_BASE}/apps/${appName}/machines/${machineId}?force=${force}`;
  const res = await fetch(url, {
    method: "DELETE",
    headers: flyHeaders(token),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Failed to destroy machine ${machineId} (${res.status}): ${body}`);
  }
}

export async function waitForMachine(
  token: string,
  appName: string,
  machineId: string,
  state: string,
  timeoutSeconds = 60,
  instanceId?: string,
): Promise<void> {
  const instance = instanceId ? `instance_id=${encodeURIComponent(instanceId)}&` : "";
  const url = `${FLY_API_BASE}/apps/${appName}/machines/${machineId}/wait?${instance}state=${state}&timeout=${timeoutSeconds}`;
  const res = await fetch(url, { headers: flyHeaders(token) });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Timeout waiting for machine ${machineId} to reach state "${state}" (${res.status}): ${body}`);
  }
}

export interface FlySecret {
  name: string;
  digest: string;
  created_at: string;
}

export function classifyFlySecretNames(names: readonly string[], teamKeys: readonly string[]): Array<{
  name: string; group: "protection-key" | "project" | "global"; projects: string[];
}> {
  return names.map((name) => {
    if (name === MODEL_AUTH_ENV.protectionKey) return { name, group: "protection-key", projects: [] };
    const projects = teamKeys.filter((key) => name.startsWith(`${key.toUpperCase()}_`));
    return { name, group: projects.length ? "project" : "global", projects };
  });
}

export async function listAppSecrets(
  token: string,
  appName: string,
  timeoutMs?: number,
): Promise<FlySecret[]> {
  const ac = timeoutMs === undefined ? undefined : new AbortController();
  const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : undefined;
  try {
    const res = await fetch(`${FLY_API_BASE}/apps/${appName}/secrets`, {
      headers: flyHeaders(token), ...(ac ? { signal: ac.signal } : {}),
    });
    if (!res.ok) throw new FlyApiError(`Fly app secrets list failed (${res.status})`, res);
    const body = await res.json() as { secrets?: unknown } | null;
    if (!Array.isArray(body?.secrets)) throw new Error("Fly app secrets list returned no secrets list");
    return body.secrets as FlySecret[];
  } finally {
    clearTimeout(timer);
  }
}

export async function setAppSecrets(
  token: string,
  appName: string,
  secrets: Record<string, string>,
): Promise<number | null> {
  // Ignore the version on purpose: admin writes must not enable secrets version pinning.
  await putAppSecretsVersioned(token, appName, secrets);
  return null;
}

/**
 * Writes app secrets through the Machines REST API and returns the new secrets version, which
 * `min_secrets_version` pins. Errors are value-free: the response body is never echoed.
 */
export async function putAppSecretsVersioned(
  token: string,
  appName: string,
  values: Record<string, string>,
): Promise<number> {
  const res = await fetch(`${FLY_API_BASE}/apps/${appName}/secrets`, {
    method: "POST",
    headers: flyHeaders(token),
    body: JSON.stringify({ values }),
  });
  if (!res.ok) {
    throw new Error(`Fly app secrets write failed (${res.status})`);
  }
  let version: unknown;
  try {
    version = ((await res.json()) as { version?: unknown } | null)?.version;
  } catch {
    version = undefined;
  }
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new Error("Fly app secrets write returned no integer version");
  }
  return version;
}

export async function unsetAppSecret(
  token: string,
  appName: string,
  secretName: string,
): Promise<number | null> {
  const res = await fetch(`${FLY_API_BASE}/apps/${appName}/secrets/${encodeURIComponent(secretName)}`, {
    method: "DELETE",
    headers: flyHeaders(token),
  });
  if (!res.ok) throw new Error(`Fly app secrets delete failed (${res.status})`);
  // Ignore the version deliberately, as for admin sets.

  return null;
}

// ── Machine Logs ─────────────────────────────────────────────────────────────

export const FLY_LOGS_API_BASE = "https://api.fly.io/api/v1";

/**
 * Fetches the last `lastN` log lines for a Fly Machine and returns them as a
 * single newline-joined string.
 *
 * The Machines API has no logs route (it answers 404 for every machine), so
 * this reads the app-wide logs endpoint on `api.fly.io`, filtered by
 * `?instance=<machineId>`. That endpoint rejects `Bearer <token>` (401) and
 * accepts the token as-is (`FlyV1 ...`), so the header is not built with
 * `flyHeaders`; a token without the prefix gets it added.
 *
 * The endpoint returns about 100 entries per page and has no line cap, so
 * `lastN` is applied client-side and `next_token` pagination is not followed.
 * Entries are sorted by `attributes.timestamp` when present so "last N" holds
 * whatever order the API uses. The 10 s abort covers the body read.
 */
export async function fetchMachineLogs(
  token: string,
  appName: string,
  machineId: string,
  lastN = 100,
): Promise<string> {
  const url = `${FLY_LOGS_API_BASE}/apps/${appName}/logs?instance=${encodeURIComponent(machineId)}`;
  const trimmed = token.trim();
  const authorization = trimmed.startsWith("FlyV1 ") ? trimmed : `FlyV1 ${trimmed}`;

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10_000);

  try {
    const res = await fetch(url, {
      headers: { Authorization: authorization, "Content-Type": "application/json" },
      signal: ac.signal,
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Failed to fetch logs for machine ${machineId} (${res.status}): ${body}`);
    }

    const parsed = (await res.json()) as { data?: unknown };
    const entries = Array.isArray(parsed?.data) ? parsed.data : [];
    const lines: { message: string; ts: string }[] = [];
    for (const entry of entries) {
      const attrs = (entry as { attributes?: { message?: unknown; timestamp?: unknown } } | null)?.attributes;
      if (typeof attrs?.message !== "string") continue;
      lines.push({ message: attrs.message, ts: typeof attrs.timestamp === "string" ? attrs.timestamp : "" });
    }
    // Stable sort: entries without timestamps keep API order.
    if (lines.every((l) => l.ts)) lines.sort((x, y) => (x.ts < y.ts ? -1 : x.ts > y.ts ? 1 : 0));
    return lines.slice(-lastN).map((l) => l.message).join("\n");
  } finally {
    clearTimeout(timer);
  }
}

// ── Token / Nonce Helpers ────────────────────────────────────────────────────

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function generateMachineNonce(): string {
  return crypto.randomBytes(16).toString("hex");
}

// ── Session Machine Builder ──────────────────────────────────────────────────

/**
 * Verified state of the platform app secret that carries the protection key. The caller
 * resolves it from the secrets listing; the builder never sees the key bytes.
 */
export interface ProtectedBootstrapSecretMetadata {
  /** Must be the canonical bootstrap-key secret name (`MODEL_AUTH_ENV.protectionKey`). */
  name?: string;
  available?: boolean;
  /** Positive Fly secrets version at which the secret is verified present. */
  version?: number;
}

/** Explicit opt-in for sealed model-auth delivery (AII-500). Absent means legacy behaviour. */
export interface ProtectedModelBootstrapInput {
  /** Output of `sealModelAuthBootstrap`; re-validated here. */
  sealed: SealedModelAuthBootstrapV1;
  projectKey: string;
  /** Model-auth service base URL, delivered as `AI_IMPLEMENT_MODEL_AUTH_URL`. Must be `https://`. */
  modelAuthUrl: string;
  /** Run envelope without a `modelAuthGrant`; the builder embeds the sealed blob and owns `AI_IMPLEMENT_RUN_CONFIG`. */
  runConfig: RunConfigV1;
  secret: ProtectedBootstrapSecretMetadata;
}

export type ProtectedBootstrapErrorCategory =
  | "protected_input_invalid"
  | "protected_legacy_credentials_rejected"
  | "protected_reserved_env_collision"
  | "protected_secret_unavailable"
  | "protected_secret_partial"
  | "protected_secret_reference_unsafe"
  | "protected_team_prefix_collision";

/** Value-free: carries a category only, never env names, values or key material. */
export class ProtectedBootstrapError extends Error {
  readonly category: ProtectedBootstrapErrorCategory;
  constructor(category: ProtectedBootstrapErrorCategory) {
    super(`protected model bootstrap rejected: ${category}`);
    this.name = "ProtectedBootstrapError";
    this.category = category;
  }
}

function isReservedModelEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    (PROTECTED_BOOTSTRAP_KEYS as readonly string[]).includes(upper) ||
    (MODEL_CREDENTIAL_KEYS as readonly string[]).includes(upper) ||
    (MODEL_SESSION_KEYS as readonly string[]).includes(upper) ||
    PROTECTED_BOOTSTRAP_PREFIXES.some((p) => upper.startsWith(p))
  );
}

/** Validates everything before any env is assembled; returns the verified secrets version. */
function validateProtectedInput(input: SessionMachineInput, p: ProtectedModelBootstrapInput): number {
  if (input.anthropicApiKey || input.claudeOAuthToken) {
    throw new ProtectedBootstrapError("protected_legacy_credentials_rejected");
  }
  if (input.extraEnv && Object.keys(input.extraEnv).some(isReservedModelEnvName)) {
    throw new ProtectedBootstrapError("protected_reserved_env_collision");
  }
  const sealed = parseSealedModelAuthBootstrap(p?.sealed);
  if (!sealed.ok || typeof p.projectKey !== "string" || !p.projectKey.trim() || !p.runConfig) {
    throw new ProtectedBootstrapError("protected_input_invalid");
  }
  if (input.dispatchId !== sealed.value.dispatchId) {
    throw new ProtectedBootstrapError("protected_input_invalid");
  }
  if (p.runConfig.credentials?.modelAuthGrant !== undefined) {
    throw new ProtectedBootstrapError("protected_input_invalid");
  }
  if (typeof p.modelAuthUrl !== "string" || !p.modelAuthUrl.startsWith("https://") || p.modelAuthUrl.length <= "https://".length) {
    throw new ProtectedBootstrapError("protected_input_invalid");
  }
  const keyName = MODEL_AUTH_ENV.protectionKey;
  const teamKeys = [...(input.allTeamKeys ?? []), ...(input.teamKey ? [input.teamKey] : [])];
  if (teamKeys.some((k) => keyName.startsWith(`${k.toUpperCase()}_`))) {
    throw new ProtectedBootstrapError("protected_team_prefix_collision");
  }
  const secret = p.secret;
  if (!secret || (secret.name === undefined && secret.available === undefined && secret.version === undefined)) {
    throw new ProtectedBootstrapError("protected_secret_unavailable");
  }
  if (secret.name === undefined || secret.available === undefined || secret.version === undefined) {
    throw new ProtectedBootstrapError("protected_secret_partial");
  }
  if (!isSafeProtectionKeyRef(secret.name)) {
    throw new ProtectedBootstrapError("protected_secret_reference_unsafe");
  }
  if (secret.available !== true) throw new ProtectedBootstrapError("protected_secret_unavailable");
  if (!Number.isInteger(secret.version) || secret.version < 1) {
    throw new ProtectedBootstrapError("protected_secret_partial");
  }
  return secret.version;
}

export interface SessionMachineInput {
  serve?: LocalRunnerServeInput;
  image: string;
  issueId: string;
  issueIdentifier: string;
  issueTitle: string;
  issueDescription: string;
  owner: string;
  repo: string;
  defaultBranch: string;
  anthropicApiKey?: string;
  claudeOAuthToken?: string;
  githubToken: string;
  sessionToken: string;
  machineNonce: string;
  /** @deprecated Ignored; session mode is no longer sent to runners. */
  sessionMode?: string;
  phase?: "implementation" | "planning" | "kg-refresh";
  region?: string;
  cpus?: number;
  memoryMb?: number;
  /** Defaults to "shared". */
  cpuKind?: "shared" | "performance";
  teamKey?: string;
  teamSecretNames?: string[]; // full prefixed secret names from the Fly app (e.g. ["ENG_DATABASE_URL"])
  allTeamKeys?: string[]; // all known team keys across all mappings, used to identify foreign secrets
  implementationSandbox?: ImplementationSandbox;
  flyProcessLevelSecrets?: boolean; // when true, use processes[].secrets + ignore_app_secrets (see FLY_PROCESS_LEVEL_SECRETS)
  minSecretsVersion?: number;
  orchestratorUrl?: string;
  runnerCallbackUrl?: string;
  runToken?: string;
  runProgressToken?: string;
  runPublicationToken?: string;
  orchestratorApp?: string; // Fly app name of this orchestrator, stamped into machine metadata
  tenantId?: string; // client slug (e.g. "acme-corp"), stamped as tenant_id in metadata
  expectedTtlSeconds?: number; // expected machine lifetime in seconds, stamped in metadata
  extraEnv?: Record<string, string>; // per-mapping env vars injected last, overriding defaults
  machineName?: string; // overrides the default `session-<issue key>` name
  /** Stamped as `purpose` metadata; defaults to "session". "durable-runner" marks a machine a pipeline keeps between runs (the reaper skips it). */
  purpose?: "session" | typeof DURABLE_RUNNER_PURPOSE_VALUE;
  /** Stamped as `pipeline` metadata when set (e.g. "kg-refresh"). */
  pipeline?: string;
  /** Stamped as `dispatch_id` metadata, and a serving runner's `AI_IMPLEMENT_RUNNER_ID`: the reaper keeps a machine its dispatch still holds, and a retried kept-machine dispatch finds its own run by it. */
  dispatchId: string;
  /**
   * Opt-in sealed model-auth delivery. When set the builder carries only the sealed envelope and safe
   * dispatch fields, rejects legacy raw credentials and reserved `extraEnv` names, and throws before a
   * Machine can be created if the platform-secret protection is not verified. No plaintext fallback.
   * The protection key reaches the Machine through the app-wide platform secret, never this config.
   */
  protectedModelBootstrap?: ProtectedModelBootstrapInput;
}

/** The guest a built machine config requests, in the shape the job row stores. */
export function guestSize(built: CreateMachineOpts): { cpuKind: string; cpus: number; memoryMb: number } | undefined {
  const guest = built.config.guest;
  return guest ? { cpuKind: guest.cpu_kind, cpus: guest.cpus, memoryMb: guest.memory_mb } : undefined;
}

export function buildSessionMachineConfig(input: SessionMachineInput): CreateMachineOpts {
  const protectedBootstrap = input.protectedModelBootstrap;
  const verifiedSecretsVersion = protectedBootstrap ? validateProtectedInput(input, protectedBootstrap) : undefined;

  const policy = protectedBootstrap?.runConfig.credentials?.executionPolicy;
  if (policy && ((input.purpose ?? "session") !== "session" || !input.flyProcessLevelSecrets)) {
    throw new Error("Fly execution policy requires a session with process-level secrets");
  }
  if (policy && (policy.backend !== "fly" || policy.dispatchId !== protectedBootstrap!.sealed.dispatchId || policy.projectKey !== protectedBootstrap!.projectKey)) {
    throw new Error("Fly execution policy binding mismatch");
  }
  const sandbox = input.implementationSandbox ?? (policy ? { sandbox: "runner-isolated" } : { sandbox: "agent-default", reason: "unprotected" });
  if ((sandbox.sandbox === "runner-isolated") !== Boolean(policy)) {
    throw new Error("Fly implementation sandbox policy mismatch");
  }

  const env: Record<string, string> = {
    ISSUE_ID: input.issueId,
    ISSUE_IDENTIFIER: input.issueIdentifier,
    ISSUE_TITLE: input.issueTitle,
    ISSUE_DESCRIPTION: input.issueDescription,
    GITHUB_OWNER: input.owner,
    GITHUB_REPO: input.repo,
    GITHUB_DEFAULT_BRANCH: input.defaultBranch,
    GITHUB_TOKEN: input.githubToken,
    SESSION_TOKEN: input.sessionToken,
    MACHINE_NONCE: input.machineNonce,
    RUNNER_PHASE: input.phase ?? "implementation",
  };

  if (input.claudeOAuthToken) {
    env.CLAUDE_CODE_OAUTH_TOKEN = input.claudeOAuthToken;
  }
  if (input.anthropicApiKey) {
    env.ANTHROPIC_API_KEY = input.anthropicApiKey;
  }
  if (input.orchestratorUrl) {
    env.ORCHESTRATOR_URL = input.orchestratorUrl;
  }
  if (input.runnerCallbackUrl) {
    env.RUNNER_CALLBACK_URL = input.runnerCallbackUrl;
  }
  if (input.runToken) {
    env.RUN_TOKEN = input.runToken;
  }
  if (input.runProgressToken) {
    env.RUN_PROGRESS_TOKEN = input.runProgressToken;
  }
  if (input.runPublicationToken) {
    env.RUN_PUBLICATION_TOKEN = input.runPublicationToken;
  }
  if (input.extraEnv && Object.keys(input.extraEnv).some(isEphemeralPolicyEnvName)) {
    // Policies must arrive through protected credentials, never project environment.
    throw new Error("execution policy environment names are not supported on Fly machines; use protected credentials");
  }
  if (input.extraEnv) {
    Object.assign(env, input.extraEnv);
  }
  if (input.serve) {
    env.AI_IMPLEMENT_RUNNER_SERVE = "1";
    env.AI_IMPLEMENT_RUNNER_ID = input.dispatchId;
    env.RESTATE_IDENTITY_KEY = input.serve.identityKey;
  }
  if (protectedBootstrap) {
    env[MODEL_AUTH_ENV.dispatchId] = protectedBootstrap.sealed.dispatchId;
    env[MODEL_AUTH_ENV.projectKey] = protectedBootstrap.projectKey.trim();
    env[MODEL_AUTH_ENV.backend] = MODEL_AUTH_BACKENDS.find((b) => b === protectedBootstrap.sealed.backend)!;
    env[MODEL_AUTH_ENV.baseUrl] = protectedBootstrap.modelAuthUrl;
    env.AI_IMPLEMENT_RUN_CONFIG = encodeTrustedRunConfig({
      ...protectedBootstrap.runConfig,
      credentials: {
        ...(protectedBootstrap.runConfig.credentials ?? { version: 1 }),
        modelAuthGrant: protectedBootstrap.sealed,
      },
    });
  }

  const machineConfig: MachineConfig = {
    image: input.image,
    env,
    guest: {
      cpu_kind: input.cpuKind ?? "shared",
      cpus: input.cpus ?? 1,
      memory_mb: input.memoryMb ?? 1024,
    },
    auto_destroy: false,
    restart: { policy: "no" },
    metadata: {
      implementation_sandbox: sandbox.sandbox === "runner-isolated" ? sandbox.sandbox : `agent-default:${sandbox.reason}`,
      [DURABLE_RUNNER_PURPOSE_KEY]: input.purpose ?? "session",
      ...(input.pipeline ? { [DURABLE_RUNNER_PIPELINE_KEY]: input.pipeline } : {}),
      [DURABLE_RUNNER_DISPATCH_ID_KEY]: input.dispatchId,
      issue_id: input.issueId,
      issue_identifier: input.issueIdentifier,
      repo: `${input.owner}/${input.repo}`,
      ...(input.orchestratorApp ? { orchestrator_app: input.orchestratorApp } : {}),
      ...(input.tenantId ? { tenant_id: input.tenantId } : {}),
      ...(input.expectedTtlSeconds !== undefined ? { expected_ttl_seconds: String(input.expectedTtlSeconds) } : {}),
    },
  };

  // Secret isolation — two modes:
  //
  // Flag ON: use process-level isolation whenever the names list is defined (including
  // an empty list) or the bootstrap is protected. ignore_app_secrets=true with an
  // explicit allowlist keeps excluded classic app secrets outside the machine.
  // With a team key, remap own-team names to bare names and exclude foreign names
  // identified by allTeamKeys. Without a team key there is no own prefix: exclude
  // every known team-prefixed name, intentionally withholding own-team secrets too.
  // Global names pass through. Always omit the protection key from that passthrough;
  // list it explicitly only for protected bootstraps, even if names are undefined.
  // Unprotected runs with undefined names still omit the processes block.
  //
  // Flag OFF: entrypoint-filter rollback mode (AII-488). Classic app secrets are
  // app-wide. With a team key and non-empty names, AI_IMPLEMENT_TEAM_SECRET_PREFIX
  // tells remap_team_secrets in session/lib.sh to remap own names, and
  // AI_IMPLEMENT_FOREIGN_SECRET_NAMES tells it to unset known foreign names and,
  // for unprotected runs, the protection key. Globals pass through unchanged.
  // With no team key the entrypoint returns early: every app secret remains
  // available, including the protection key. Fixing that requires a runner change.
  const protectionKeyName = MODEL_AUTH_ENV.protectionKey;
  if (input.flyProcessLevelSecrets && (protectedBootstrap || input.teamSecretNames !== undefined)) {
    const ownPrefix = input.teamKey ? `${input.teamKey.toUpperCase()}_` : undefined;
    const allPrefixes = (input.allTeamKeys ?? []).map((k) => `${k.toUpperCase()}_`);
    const processSecrets: MachineSecret[] = [];
    for (const name of input.teamSecretNames ?? []) {
      if (name === protectionKeyName) continue;
      if (ownPrefix && name.startsWith(ownPrefix)) {
        // Own-team secret: remap from prefixed stored name to bare env var
        processSecrets.push({ env_var: name.slice(ownPrefix.length), name });
      } else if (allPrefixes.some((p) => name.startsWith(p))) {
        // Foreign-team secret: exclude entirely
      } else {
        // Global secret (no team prefix): pass through under its stored name
        processSecrets.push({ env_var: name });
      }
    }
    if (protectedBootstrap) processSecrets.push({ env_var: protectionKeyName });
    machineConfig.processes = [{
      ignore_app_secrets: true,
      secrets: processSecrets,
    }];
    const ownBareNames = processSecrets.filter((s) => s.name !== undefined).map((s) => s.env_var);
    if (ownBareNames.length > 0) {
      env.AI_IMPLEMENT_FORWARDED_SECRETS = ownBareNames.join(",");
    }
  } else if (input.teamKey && input.teamSecretNames?.length) {
    const ownPrefix = `${input.teamKey.toUpperCase()}_`;
    env.AI_IMPLEMENT_TEAM_SECRET_PREFIX = ownPrefix;

    const teamKeys = input.allTeamKeys ?? [];
    const foreignNames = input.teamSecretNames.filter((name) => {
      if (!protectedBootstrap && name === protectionKeyName) return true;
      if (name.startsWith(ownPrefix)) return false;
      return teamKeys.some((k) => name.startsWith(`${k.toUpperCase()}_`));
    });
    if (foreignNames.length > 0) {
      env.AI_IMPLEMENT_FOREIGN_SECRET_NAMES = foreignNames.join(",");
    }
  }

  return {
    name: input.machineName ?? `session-${input.issueIdentifier.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`,
    region: input.region ?? "iad",
    min_secrets_version:
      verifiedSecretsVersion !== undefined
        ? Math.max(verifiedSecretsVersion, input.minSecretsVersion ?? 0)
        : input.minSecretsVersion,
    config: machineConfig,
  };
}

export async function updateMachineMetadata(
  token: string,
  appName: string,
  machineId: string,
  key: string,
  value: string,
): Promise<void> {
  const res = await fetch(
    `https://api.machines.dev/v1/apps/${appName}/machines/${machineId}/metadata/${key}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ value }),
    },
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Fly Machines updateMachineMetadata failed (${res.status}): ${text}`);
  }
}
