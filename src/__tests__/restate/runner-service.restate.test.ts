// Restate 1.7.10 scenarios for the local runner's per-run service, `Runner_<runId>`
// (AII-2034). The fake pipeline stands in for `runAutonomous()`; every other part —
// the SDK endpoint, the Restate server, request identity, the journaled event loop,
// the retry/kill policy and the process entry — is the product's.
//
// The runner registers as a SECOND endpoint on its own port (POST /deployments),
// not through startVariants' internal endpoint, because a runner image serves one
// per-run service and the orchestrator's endpoint is a different process. The
// process-entry scenario also registers the spawned entry and invokes `run` through
// the Restate ingress, so a protocol-level rejection cannot pass it.
//
// Run with `npm run test:restate`; excluded from `npm test`.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto, { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import * as http2 from "node:http2";
import * as net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import * as restate from "@restatedev/restate-sdk";
import { createEndpointHandler } from "@restatedev/restate-sdk/node";
import type { ServiceDefinition, VirtualObjectDefinition, WorkflowDefinition } from "@restatedev/restate-sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { toRecordedUsage } from "../../agent-usage.js";
import { getDb } from "../../dedup.js";
import { listJobAccounting } from "../../job-accounting.js";
import { getJobByDispatchId, initLogTable } from "../../log.js";
import { recordInvocation } from "../../pipeline/job-accounting.js";
import type { InvocationRecordV1, Step } from "../../pipeline/types.js";
import { createImplementationRunWorkflow, type ImplementationRunDependencies } from "../../restate/implementation-run-workflow.js";
import { createReviewFixAttempt } from "../../restate/review-fix-attempt.js";
import { removeDeployment } from "../../restate/admin-api.js";
import { initSettingsTable } from "../../runner-mode.js";
import {
  RunnerFlight,
  sanitizeRunnerFailure,
  FLY_PRIVATE_IP_ENV,
  PLAN_CHECK_UNAVAILABLE_MESSAGE,
  RUNNER_IDENTITY_KEY_ENV,
  RUNNER_ID_ENV,
  RUNNER_SERVICE_PORT,
  createRunnerService,
  runnerServiceName,
  type RunnerPipeline,
  type RunnerServiceDeps,
  startRunnerServiceServer,
} from "../../runner-service.js";
import type { GhSpawn } from "../../pipeline/review-ledger.js";
import { runAutonomous } from "../../run-autonomous.js";
import { encodeRunConfig } from "../../run-config.js";
import { PipelineRunner } from "../../pipeline/runner.js";
import { getStepsByJobId, initStepLogTable } from "../../step-log.js";
import { NoopStepReporter } from "../../pipeline/reporter.js";
import { makeReviewFixRunConfig, makeFeedbackLoopOutputs, makeExecutor } from "../helpers/builders.js";
import { fakeFetch } from "../helpers/fake-fetch.js";
import { noPlanningContext } from "../helpers/replies/orchestrator.js";
import type { RunAutonomousResult } from "../../run-autonomous.js";
import {
  VARIANTS,
  callService,
  callWorkflow,
  cancelInvocation,
  eventually,
  gate,
  journalEntries,
  journalEntryNames,
  journalText,
  queryInvocations,
  settle,
  startVariants,
  stopAll,
  type Gate,
  type RestateEnvironment,
} from "./harness.js";
import { createFakeOrchestratorTools, waitForToolCalls } from "./fake-orchestrator-tools.js";

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const RUNNER_HOST = "127.0.0.1";
/** The server under test runs with two-second invoker timeouts (startVariants below). */
const SERVER_INACTIVITY_TIMEOUT_MS = 2_000;

/** The shared scenarios run for every run kind; `RUNNER_PHASE` and the run config choose the pipeline and its event target. */
const KINDS = ["implementation", "planning", "review-fix", "kg-refresh"] as const;
type RunKind = (typeof KINDS)[number];
const CASES = VARIANTS.flatMap(([label]) => KINDS.map(kind => ({ label, kind })));
/** A refresh makes no model call and no tool call, so those shared scenarios skip it. */
const CASES_WITH_CALLS = CASES.filter(({ kind }) => kind !== "kg-refresh");

/** The phase a shared scenario's fake result body carries for this kind. */
function resultPhase(kind: RunKind): "implementation" | "planning" | "gap-analysis" | "kg-refresh" {
  return kind === "review-fix" ? "gap-analysis" : kind;
}

/** The service for one run kind: the fake pipeline goes to the seam that kind starts. */
function kindService(kind: RunKind, deps: Omit<RunnerServiceDeps, "runAutonomous" | "runPlanning" | "runKgRefresh"> & { pipeline: RunnerPipeline }): ServiceDefinition<string, unknown> {
  const { pipeline, env, ...rest } = deps;
  if (kind === "planning") {
    return createRunnerService({ ...rest, env: { ...env, RUNNER_PHASE: "planning" }, runPlanning: pipeline });
  }
  if (kind === "kg-refresh") {
    return createRunnerService({ ...rest, env: { ...env, RUNNER_PHASE: "kg-refresh" }, runKgRefresh: pipeline });
  }
  if (kind === "review-fix") {
    // The run config, read when the call starts, is the only thing that makes a run a review fix.
    return createRunnerService({
      ...rest,
      env: { ...env, AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig(makeReviewFixRunConfig({ attemptId: "attempt-1" })) },
      runAutonomous: pipeline,
    });
  }
  return createRunnerService({ ...rest, ...(env ? { env } : {}), runAutonomous: pipeline });
}

/** A second endpoint the Restate server under test can reach. */
interface RunnerEndpoint {
  port: number;
  server: http2.Http2Server;
  close(): Promise<void>;
}

type DeploymentService = ServiceDefinition<string, unknown> | VirtualObjectDefinition<string, unknown> | WorkflowDefinition<string, unknown>;

interface FakeRunState {
  starts: number;
  gate: Gate<void>;
  result: RunAutonomousResult;
  failure?: string;
  script?: () => void | Promise<void>;
}

function fakeState(result: RunAutonomousResult = { exitCode: 0 }, failure?: string): FakeRunState {
  return { starts: 0, gate: gate("fake pipeline"), result, failure };
}

function fakePipeline(state: FakeRunState): () => Promise<RunAutonomousResult> {
  return async () => {
    state.starts++;
    await state.script?.();
    await state.gate.wait();
    if (state.failure) throw new Error(state.failure);
    return state.result;
  };
}

/** Counts each execution of a journaled `ev-i` callback, which is the engine's retry surface. */
interface EventStepCounter {
  counts: Map<number, number>;
  enteredAt: Map<number, number>;
}

function eventStepCounter(): EventStepCounter {
  return { counts: new Map(), enteredAt: new Map() };
}

function onEventStep(counter: EventStepCounter) {
  return (index: number): void => {
    counter.counts.set(index, (counter.counts.get(index) ?? 0) + 1);
    if (!counter.enteredAt.has(index)) counter.enteredAt.set(index, Date.now());
  };
}

async function listen(server: http2.Http2Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, RUNNER_HOST, resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a TCP listener");
  return address.port;
}

async function registerDeployment(env: RestateEnvironment, uri: string, expectedServices: string[], label: string): Promise<string> {
  const deployment = await eventually(
    async () => {
      const response = await fetch(`${env.adminAPIBaseUrl()}/deployments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ uri }),
      }).catch(() => null);
      if (!response?.ok) {
        await response?.text();
        return null;
      }
      const deployment = await response.json() as { id: string; services: Array<{ name: string }> };
      const listedServices = deployment.services.map((service) => service.name);
      if (!expectedServices.every((name) => listedServices.includes(name))) {
        throw new Error(`Deployment ${deployment.id}: expected services ${JSON.stringify(expectedServices)}, listed services ${JSON.stringify(listedServices)}`);
      }
      return deployment;
    },
    Boolean,
    { label, timeoutMs: 30_000 },
  );
  return deployment!.id;
}

/** Registers one runner service at a fresh loopback port with the variant's request-identity key. */
async function registerRunner(env: RestateEnvironment, services: DeploymentService | DeploymentService[]): Promise<RunnerEndpoint> {
  const identityKey = env.identityKey();
  if (!identityKey) throw new Error("the variant was not started with requestIdentity");
  const normalizedServices = Array.isArray(services) ? services : [services];
  const server = http2.createServer(createEndpointHandler({
    services: normalizedServices,
    identityKeys: [identityKey],
  }));
  const sessions = new Set<http2.ServerHttp2Session>();
  server.on("session", (session) => {
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
  });
  const port = await listen(server);
  const endpoint: RunnerEndpoint = {
    port,
    server,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const session of sessions) session.destroy();
      });
    },
  };
  try {
    const id = await registerDeployment(env, `http://${RUNNER_HOST}:${port}`, normalizedServices.map((service) => service.name), "the runner deployment");
    deployments.push({ env, id });
  } catch (error) {
    // Discovery can leave an HTTP/2 session open even when registration fails.
    // Close it too, since this endpoint will never reach the afterEach list.
    await endpoint.close();
    throw error;
  }
  return endpoint;
}

/** Observe ingress without awaiting it: restart may disconnect an otherwise durable call. */
function observeRunnerCall<T>(call: Promise<T>) {
  let outcome = "pending";
  const pending = call.then(
    (value) => {
      outcome = `fulfilled: ${JSON.stringify(value)}`;
      return value;
    },
    (error: unknown) => {
      outcome = `rejected: ${error instanceof Error ? error.stack ?? error.message : String(error)}`;
      return error;
    },
  );
  return {
    pending,
    async during<R>(wait: () => Promise<R>): Promise<R> {
      try {
        return await wait();
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : String(error)}; runner call ${outcome}`, { cause: error });
      }
    },
  };
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

/** A request-identity v1 JWT: EdDSA over `header.payload`, with the path as `aud`. */
function identityToken(privatePem: string, kid: string, audience: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = base64url(JSON.stringify({ typ: "JWT", alg: "EdDSA", kid }));
  const payload = base64url(JSON.stringify({ aud: audience, iat: nowSeconds, nbf: nowSeconds - 60, exp: nowSeconds + 60 }));
  const unsigned = `${header}.${payload}`;
  const signature = crypto.sign(null, Buffer.from(unsigned), crypto.createPrivateKey(privatePem));
  return `${unsigned}.${base64url(signature)}`;
}

async function directRequest(
  port: number,
  path: string,
  method: "GET" | "POST",
  headers: Record<string, string>,
  host = "127.0.0.1",
  body?: string | Buffer,
): Promise<{ status: number; body: string }> {
  const client = http2.connect(`http://${host.includes(":") ? `[${host}]` : host}:${port}`);
  try {
    return await new Promise((resolve, reject) => {
      const request = client.request({ ":method": method, ":path": path, ...headers });
      const chunks: Buffer[] = [];
      let status = 0;
      request.on("response", (responseHeaders) => {
        status = Number(responseHeaders[":status"]);
      });
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
      request.on("error", reject);
      request.end(body);
    });
  } finally {
    client.close();
  }
}

function directDiscover(port: number, headers: Record<string, string>, host = "127.0.0.1"): Promise<{ status: number; body: string }> {
  return directRequest(port, "/discover", "GET", { accept: "application/vnd.restate.endpointmanifest.v4+json", ...headers }, host);
}

function directStatus(port: number, headers: Record<string, string>, host = "127.0.0.1"): Promise<number> {
  return directDiscover(port, headers, host).then((answer) => answer.status);
}

/** A protobuf varint, used by the service-protocol frames below. */
function protobufVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 0x80);
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
}

function protobufVarintField(field: number, value: number): Buffer {
  return Buffer.concat([protobufVarint((field << 3) | 0), protobufVarint(value)]);
}

function protobufBytesField(field: number, value: string | Buffer): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  return Buffer.concat([protobufVarint((field << 3) | 2), protobufVarint(bytes.length), bytes]);
}

/** One service-protocol message: an 8-byte type/flag/length header, then the protobuf payload. */
function invocationFrame(type: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt16BE(type, 0);
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

/**
 * A direct service-protocol invocation. A JSON `POST /invoke/...` cannot reach a
 * handler (the SDK answers 415); reaching it requires the StartMessage and
 * InputCommandMessage frames a Restate server would send. `known_entries` is one
 * because the input command is the journal's first entry.
 */
function directInvoke(port: number, service: string, headers: Record<string, string>, host = "127.0.0.1"): Promise<{ status: number; body: string }> {
  const invocationId = `inv_${randomUUID().replaceAll("-", "")}`;
  const start = Buffer.concat([
    protobufBytesField(1, invocationId),
    protobufBytesField(2, invocationId),
    protobufVarintField(3, 1),
    protobufVarintField(9, 42),
  ]);
  const input = Buffer.concat([
    protobufBytesField(14, protobufBytesField(1, JSON.stringify({ workflowKey: "process-entry-workflow" }))),
    protobufBytesField(12, "input"),
  ]);
  return directRequest(
    port,
    `/invoke/${service}/run`,
    "POST",
    { ...headers, "content-type": "application/vnd.restate.invocation.v7", "x-restate-invocation-id": invocationId },
    host,
    Buffer.concat([invocationFrame(0x0000, start), invocationFrame(0x0400, input)]),
  );
}

async function privateIdentityPem(env: RestateEnvironment): Promise<string> {
  return readFile(path.join(env.baseDir(), "store", "request-identity-private.pem"), "utf8");
}

function signedHeaders(env: RestateEnvironment, privatePem: string, audience: string): Record<string, string> {
  const key = env.identityKey();
  if (!key) throw new Error("the variant was not started with requestIdentity");
  return { "x-restate-signature-scheme": "v1", "x-restate-jwt-v1": identityToken(privatePem, key, audience) };
}

function invocationRows(env: RestateEnvironment, service: string) {
  return queryInvocations(env.adminAPIBaseUrl(), `target_service_name = '${service}' AND target_handler_name = 'run'`);
}

async function waitForInvocation(env: RestateEnvironment, service: string): Promise<Record<string, unknown>> {
  const rows = await eventually(() => invocationRows(env, service), (found) => found.length === 1, { label: `one ${service}.run invocation` });
  return rows[0];
}

async function waitForTerminal(env: RestateEnvironment, invocationId: string): Promise<Record<string, unknown>> {
  const rows = await eventually(
    () => queryInvocations(env.adminAPIBaseUrl(), `id = '${invocationId}'`),
    (found) => found.length === 1 && found[0].status === "completed",
    { label: `invocation ${invocationId} to end`, timeoutMs: 30_000 },
  );
  return rows[0];
}

/** The engine's retry records. The pinned server stores each failed attempt here as a `TransientError`. */
async function invocationJournalEvents(env: RestateEnvironment, invocationId: string): Promise<Array<Record<string, unknown>>> {
  const response = await fetch(`${env.adminAPIBaseUrl()}/query`, { // restate-test-allow: sys_journal_events read, not an invocation lookup
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query: `SELECT * FROM sys_journal_events WHERE id = '${invocationId}'` }),
  });
  if (!response.ok) throw new Error(`POST /query failed: HTTP ${response.status}`);
  return ((await response.json()) as { rows: Array<Record<string, unknown>> }).rows;
}

const placeholder = restate.service({
  name: "runnerServicePlaceholder",
  handlers: { ping: async () => "pong" },
});

/** Stand-ins for the two workflows' `recordInvocation`, keyed like the real ones. */
function recorders() {
  const calls: Array<{ service: string; key: string; record: InvocationRecordV1 }> = [];
  const steps: Array<{ service: string; key: string }> = [];
  const make = (name: string) => restate.object({
    name,
    handlers: {
      recordInvocation: async (ctx: restate.ObjectContext, record: InvocationRecordV1) => { calls.push({ service: name, key: ctx.key, record }); },
      step: async (ctx: restate.ObjectContext, _step: unknown) => { steps.push({ service: name, key: ctx.key }); },
    },
  });
  return { calls, steps, services: [make("PlanningRun"), make("ImplementationRun"), make("ReviewFixAttempt")] };
}

/** The `KgRefresh.step` stand-in the refresh row calls; the production workflow's step handler is `progress` (AII-2532). */
function kgRefreshRecorder() {
  const steps: Array<{ key: string; step: Step }> = [];
  const service = restate.object({
    name: "KgRefresh",
    handlers: {
      // Shared, like the production workflow's `progress` handler, so a second step call is not
      // queued behind a held one.
      step: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext, step: Step) => {
        steps.push({ key: ctx.key, step });
      }),
    },
  });
  return { steps, service };
}

function stepBody(id: string, status: "running" | "passed" = "passed"): Step {
  return {
    id, type: "custom", status, started_at: "2026-11-01T00:00:00Z",
    ended_at: status === "passed" ? "2026-11-01T00:01:00Z" : null,
    parent_step_id: null, logs_url: null, inputs: {}, outputs: {},
  };
}

/** The `sys_invocation` row of one service's handler, waiting until the engine created it. */
async function waitForHandlerInvocation(env: RestateEnvironment, service: string, handler: string): Promise<Record<string, unknown>> {
  const rows = await eventually(
    () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = '${service}' AND target_handler_name = '${handler}'`),
    (found) => found.length === 1,
    { label: `one ${service}.${handler} invocation` },
  );
  return rows[0];
}

let envs: Map<string, RestateEnvironment>;
const endpoints: RunnerEndpoint[] = [];
// Independent of endpoint lifetime: dead-runner tests close their listener early.
const deployments: Array<{ env: RestateEnvironment; id: string }> = [];

beforeAll(async () => {
  initLogTable();
  initStepLogTable();
  initSettingsTable();
  envs = await startVariants([placeholder], {
    requestIdentity: true,
    invokerTimeouts: { inactivity: "2s", abort: "2s" },
  });
}, 60_000);

afterAll(async () => {
  await stopAll(envs);
});

afterEach(async () => {
  const results = await Promise.allSettled([
    ...endpoints.splice(0).map((endpoint) => endpoint.close()),
    ...deployments.splice(0).map(async ({ env, id }) => {
      await removeDeployment(id, { adminBaseUrl: env.adminAPIBaseUrl() });
      const response = await fetch(`${env.adminAPIBaseUrl()}/deployments/${encodeURIComponent(id)}`);
      expect(response.status, `deployment ${id} must be removed`).toBe(404);
    }),
  ]);
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "runner cleanup failed");
});

/** A stored snapshot is required before `recordUsage` can write attribution rows. */
function seedImplementationSnapshot(dispatchId: string): string {
  const snapshotId = `snapshot-${dispatchId}`;
  const selection = { agent: "claude", provider: "anthropic", model: "claude-model", accountProfileId: "implementation-profile", invocationTimeoutMs: 60_000 };
  const profile = { id: "implementation-profile", identity: "account", revision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" };
  getDb().prepare(`INSERT OR IGNORE INTO run_agent_config_snapshots
    (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
    VALUES (?, ?, 'ENG', ?, ?, ?, 1)`).run(snapshotId, dispatchId,
      JSON.stringify({ stages: { planning: selection, implementation: selection, review: selection }, profiles: { planning: profile, implementation: profile, review: profile } }),
      JSON.stringify(Object.fromEntries(["planning", "implementation", "review"].map((stage) => [stage, Object.fromEntries(Object.keys(selection).map((field) => [field, "project"]))]))),
      JSON.stringify({ orchestratorDefault: { configRevisionId: "r1", revision: 1 }, project: { configRevisionId: "r2", revision: 1 } }));
  return snapshotId;
}

function invocationRecord(dispatchId: string, snapshotId: string, index: number, tokensIn = 10 + index, tokensOut = 2): InvocationRecordV1 {
  return {
    attribution: {
      version: 1,
      invocationId: `${dispatchId}-call-${index}`,
      snapshotId,
      stage: "implementation",
      agent: "claude",
      provider: "anthropic",
      model: "claude-model",
      profileId: "implementation-profile",
      authMode: "anthropic-api-key",
      limit: null,
      outcome: "success",
      usage: { availability: "complete", tokensIn, tokensOut, costUsd: 0.01, costStatus: "reported" },
    },
    cacheReadTokens: 3,
    cacheCreationTokens: 4,
    attempts: 1,
  };
}

function storedInvocations(dispatchId: string): Array<{ invocation_id: string; usage_json: string }> {
  return getDb().prepare("SELECT invocation_id, usage_json FROM model_invocation_attribution WHERE dispatch_id = ? ORDER BY invocation_id")
    .all(dispatchId) as Array<{ invocation_id: string; usage_json: string }>;
}

/** `listJobAccounting` serves only finished dispatch_log rows with a dispatch id in the production format. */
function seedFinishedDispatch(dispatchId: string): void {
  const now = Date.now();
  getDb().prepare(`INSERT INTO dispatch_log (issue_id, issue_identifier, dispatched_at, status, dispatch_id, completed_at)
    VALUES (?, ?, ?, 'timed_out', ?, ?)`).run(`issue-${dispatchId}`, `ENG-${dispatchId.slice(0, 8)}`, now - 1_000, dispatchId, now);
}

/** The real workflow handler under test, with every launch-side dependency parked or inert. */
function implementationWorkflow(seams: Partial<ImplementationRunDependencies> = {}): ReturnType<typeof createImplementationRunWorkflow> {
  const parked = (): Promise<never> => new Promise(() => {});
  return createImplementationRunWorkflow({
    reserve: parked,
    findExistingRun: async () => null,
    launch: parked,
    readStatus: async () => "unknown",
    stop: async () => true,
    finishJob: () => undefined,
    cleanup: () => undefined,
    onOutcome: () => undefined,
    release: () => undefined,
    ...seams,
  });
}

/** The real ReviewFixAttempt workflow, with every run-side dependency parked or inert. */
function reviewFixAttemptWorkflow(): ReturnType<typeof createReviewFixAttempt> {
  const parked = (): Promise<never> => new Promise(() => {});
  return createReviewFixAttempt({
    store: {
      admit: parked,
      getPreparedAttempt: async () => null,
      recordLaunchIntent: parked,
      hasCurrentAuthority: async () => false,
      bindExecution: parked,
      revokeAuthority: async () => undefined,
      recordResult: async () => ({ status: "stale", attemptId: "unused", reason: "not under test" }),
      releaseOwner: async () => ({ status: "released" }),
    },
    worker: {
      prepare: parked,
      launch: parked,
      reconcile: async () => ({ status: "unknown" }),
      cancel: async () => ({ status: "cancelled" }),
      inspectTerminal: async () => ({ reached: false }),
    },
    finalizer: {
      recordOutcome: async (_outcome: unknown, now: number) => ({ status: "recorded", completedAt: now }),
      applyApproval: async (input: { attemptId: string }) => ({ status: "applied", effectId: input.attemptId }),
    },
    loadApprovalEvidence: async () => ({
      currentPrHeadSha: "", findingDispositions: [], policyAllows: false, dispositionsComplete: false,
    }),
  } as never);
}

describe("runner deployment registration", () => {
  it("closes discovery sessions when registration rejects a stale deployment", async () => {
    let client: http2.ClientHttp2Session | undefined;
    const post = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { uri } = JSON.parse(String(init?.body)) as { uri: string };
      client = http2.connect(uri);
      await new Promise<void>((resolve, reject) => {
        const request = client!.request({ ":path": "/discover" });
        request.on("error", reject);
        request.resume();
        request.on("end", resolve);
        request.end();
      });
      return Response.json({ id: "old-deployment", services: [{ name: "OldRunner" }] });
    });
    try {
      const service = createRunnerService({ runId: randomUUID(), runAutonomous: fakePipeline(fakeState()) });
      await expect(registerRunner(envs.get("strict")!, service)).rejects.toThrow("Deployment old-deployment");
      await eventually(() => client?.destroyed, Boolean, { label: "failed registration discovery session to close" });
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      client?.destroy();
      post.mockRestore();
    }
  });

  it("rejects a stale deployment on the first OK response, including a partial service match", async () => {
    const post = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      id: "old-deployment", services: [{ name: "RunnerA" }],
    }));
    try {
      await expect(registerDeployment(envs.get("strict")!, "http://127.0.0.1:1234", ["RunnerA", "RunnerB"], "fixture"))
        .rejects.toThrow('Deployment old-deployment: expected services ["RunnerA","RunnerB"], listed services ["RunnerA"]');
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      post.mockRestore();
    }
  });

  it("returns the deployment id when every expected service is listed", async () => {
    const post = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      id: "new-deployment", services: [{ name: "RunnerA" }, { name: "RunnerB" }],
    }));
    try {
      await expect(registerDeployment(envs.get("strict")!, "http://127.0.0.1:1234", ["RunnerA", "RunnerB"], "fixture"))
        .resolves.toBe("new-deployment");
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      post.mockRestore();
    }
  });
});

describe("runner call diagnostics", () => {
  it.each([
    { state: "pending", call: () => new Promise<never>(() => {}), expected: "pending" },
    { state: "rejected", call: () => Promise.reject(new Error('Runner/run failed: 503 {"message":"unavailable"}')), expected: 'rejected: Error: Runner/run failed: 503 {"message":"unavailable"}' },
    { state: "fulfilled", call: () => Promise.resolve(null), expected: "fulfilled: null" },
  ])("preserves the first row wait failure with a $state call", async ({ call, expected }) => {
    const observed = observeRunnerCall(call());
    const failure = new Error("eventually timed out after 10000ms waiting for the first two invocation rows; last value: []");
    const result = observed.during(async () => { throw failure; });
    await expect(result).rejects.toThrow(`${failure.message}; runner call ${expected}`);
    await expect(result).rejects.toHaveProperty("cause", failure);
  });
});

describe("Runner_<runId> Restate service (AII-2034)", () => {
  it.each(CASES_WITH_CALLS)("a tool call reaches orchestratorTools with the service caller and returns its answer ($kind, $label)", async ({ label, kind }) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const tools = createFakeOrchestratorTools();
    const answer = { structuredContent: { results: [] }, content: [{ type: "text", text: JSON.stringify({ lessons: ["one"] }) }], isError: false };
    tools.setAnswer(answer);
    const args = { query: "past lessons", limit: 3 };
    let result: unknown;
    const endpoint = await registerRunner(env, [kindService(kind, {
      runId,
      pipeline: async options => {
        result = await options.callTool!("kg_hybrid_search", args);
        return { exitCode: 0 };
      },
    }), tools.service]);
    endpoints.push(endpoint);
    expect(await callService<RunAutonomousResult>(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: runId }))
      .toEqual(kind === "review-fix" ? { exitCode: 0 } : null);
    expect(result).toEqual(answer);
    expect(tools.callCount()).toBe(1);
    expect(tools.calls[0]).toEqual({
      caller: { kind: "service", email: null, sub: null, provider: null, role: "user", grants: [] },
      args,
    });
  });

  it.each(VARIANTS)("a held callee answer past the short tool timeout resolves with the error answer and settles (%s)", async label => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const tools = createFakeOrchestratorTools();
    const held = tools.holdNextCall();
    let result: unknown;
    const endpoint = await registerRunner(env, [createRunnerService({
      runId,
      toolTimeoutMs: 2_000,
      toolLocalGraceMs: 10_000,
      runAutonomous: async options => {
        result = await options.callTool!("kg_hybrid_search", { query: "held" });
        return { exitCode: 0 };
      },
    }), tools.service]);
    endpoints.push(endpoint);
    const pending = callService<RunAutonomousResult>(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: runId });
    await held.reached();
    expect(await pending).toBeNull();
    const invocation = await waitForInvocation(env, runnerServiceName(runId));
    expect((await waitForTerminal(env, String(invocation.id))).completion_result).toBe("success");
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "The knowledge graph did not answer." }] });
    // The test server's two-second invoker timeout would retry a held callee; release it
    // after the runner has already answered so teardown does not strand the invocation.
    held.release();
  }, 60_000);

  it.each(CASES_WITH_CALLS)("cancelling while the callee is held ends the run as cancelled ($kind, $label)", async ({ label, kind }) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const service = runnerServiceName(runId);
    const tools = createFakeOrchestratorTools();
    const held = tools.holdNextCall();
    const endpoint = await registerRunner(env, [kindService(kind, {
      runId,
      toolTimeoutMs: 60_000,
      toolLocalGraceMs: 10_000,
      pipeline: async options => {
        await options.callTool!("kg_hybrid_search", { query: "held for cancel" });
        return { exitCode: 0 };
      },
    }), tools.service]);
    endpoints.push(endpoint);
    const pending = callService<RunAutonomousResult>(env.baseUrl(), service, "run", { workflowKey: runId }).catch(() => undefined);
    const invocation = await waitForInvocation(env, service);
    await held.reached();
    await cancelInvocation(env.adminAPIBaseUrl(), String(invocation.id));
    await pending;
    const terminal = await eventually(
      () => queryInvocations(env.adminAPIBaseUrl(), `id = '${invocation.id}'`),
      rows => rows.length === 1 && rows[0].completion_result === "failure" && String(rows[0].completion_failure).includes("[409]"),
      { label: "the runner invocation to end with the cancel code" },
    );
    expect(terminal[0].completion_failure).toBe("[409] Cancelled");
    held.release();
  }, 60_000);

  it.each(VARIANTS)("a server restart after the answer arrives leaves one callee call and one callTool result (%s)", async label => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const service = runnerServiceName(runId);
    const tools = createFakeOrchestratorTools();
    const answer = { structuredContent: { results: [] }, content: [{ type: "text", text: JSON.stringify({ lessons: ["restart"] }) }] };
    tools.setAnswer(answer);
    const finish = gate("settle after the tool answer");
    const results: unknown[] = [];
    const endpoint = await registerRunner(env, [createRunnerService({
      runId,
      runAutonomous: async options => {
        results.push(await options.callTool!("kg_hybrid_search", { query: "restart" }));
        await finish.wait();
        return { exitCode: 0 };
      },
    }), tools.service]);
    endpoints.push(endpoint);
    const call = observeRunnerCall(callService<RunAutonomousResult>(env.baseUrl(), service, "run", { workflowKey: runId }));
    await call.during(() => waitForToolCalls(tools));
    await eventually(() => results.length, length => length === 1, { label: "the first callTool answer" });
    expect(results[0]).toEqual(answer);
    const invocation = await waitForInvocation(env, service);
    await env.startedRestateServer.restart();
    finish.release();
    await call.pending;
    await eventually(
      () => queryInvocations(env.adminAPIBaseUrl(), `id = '${invocation.id}'`),
      rows => rows.length === 1 && rows[0].status === "completed",
      { label: "the runner invocation to complete after restart" },
    );
    expect(tools.callCount()).toBe(1);
    expect(results).toEqual([answer]);
  }, 60_000);

  it("scrubs nested queued payloads without changing source objects or formatting", async () => {
    const env: NodeJS.ProcessEnv = {};
    const secret = "tiny";
    const token = "sk-unconfigured123456789";
    const text = `ordinary line\n  ${secret} ${token}\n${"x".repeat(2100)}`;
    const safeText = `ordinary line\n  [redacted] [redacted]\n${"x".repeat(2100)}`;
    const step = { id: "custom", type: "custom" as const, status: "failed" as const,
      started_at: "2026-11-01T00:00:00Z", ended_at: null, parent_step_id: null, logs_url: null,
      inputs: { nested: [{ text, githubToken: "key-only-secret" }], count: 42 },
      outputs: { error: text } };
    const result = { phase: "implementation" as const, outcome: "failure" as const,
      failureReason: text, comments: [{ body: text }], failure: {
        category: "unknown" as const, code: "UNKNOWN", stage: "custom", attempt: 1,
        retryable: false, message: text, evidence: { stderrTail: text, truncated: false },
      } };
    const original = structuredClone({ step, result });
    const flight = new RunnerFlight(async options => {
      // Credentials may be installed by pipeline setup after flight construction.
      env.MODEL_API_KEY = secret;
      await options.reporter!.report(step);
      await options.resultSink!(result);
      return { exitCode: 1 };
    }, env);
    flight.start();
    expect(await flight.next(0)).toEqual({ kind: "step", step: { ...step,
      inputs: { nested: [{ text: safeText }], count: 42 }, outputs: { error: safeText } } });
    expect(await flight.next(1)).toEqual({ kind: "result", result: { ...result,
      failureReason: safeText, comments: [{ body: safeText }], failure: { ...result.failure,
        message: safeText, evidence: { stderrTail: safeText, truncated: false } } } });
    expect(await flight.next(2)).toEqual({ kind: "settled", exitCode: 1 });
    expect({ step, result }).toEqual(original);
    const failure = sanitizeRunnerFailure(new Error(text), env);
    expect(failure).not.toContain(secret);
    expect(failure).not.toContain(token);
    expect(failure).not.toContain("\n");
    expect(failure).toHaveLength(2001);
  });

  it.each(CASES)("a signed call to Runner_<runId>.run settles without a result body ($kind, $label)", async ({ label, kind }) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const state = fakeState({ exitCode: 3 });
    state.gate.release();
    const endpoint = await registerRunner(env, kindService(kind, { runId, pipeline: fakePipeline(state) }));
    endpoints.push(endpoint);
    const result = await callService<RunAutonomousResult>(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: "workflow-key" });
    // A review fix answers with its exit code alone when the pipeline gives no body.
    expect(result).toEqual(kind === "review-fix" ? { exitCode: 3 } : null);
    expect(state.starts).toBe(1);
    const invocation = await waitForInvocation(env, runnerServiceName(runId));
    expect(await journalEntryNames(env.adminAPIBaseUrl(), String(invocation.id))).toContain("ev-0");
  });

  it.each(CASES)("returns the last result body after settlement, including across restart ($kind, $label)", async ({ label, kind }) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const finish = gate("result pipeline settlement");
    const body = { phase: resultPhase(kind), outcome: "failure" as const, comments: [{ body: "summary" }], failureReason: "failed" };
    let starts = 0;
    const endpoint = await registerRunner(env, kindService(kind, { runId, pipeline: async options => {
      starts++;
      await options.resultSink?.({ ...body, failureReason: "earlier result" });
      await finish.wait();
      await options.resultSink?.(body);
      return { exitCode: 1 };
    } }));
    endpoints.push(endpoint);
    void callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: "workflow-key" }).catch(() => undefined);
    await finish.reached();
    const invocation = await waitForInvocation(env, runnerServiceName(runId));
    await env.startedRestateServer.restart();
    finish.release();
    const attached = await fetch(`${env.baseUrl()}/restate/invocation/${invocation.id}/attach`);
    expect(attached.ok).toBe(true);
    // A review fix's answer adds the exit code the pipeline returned; every other run keeps the body alone.
    expect(await attached.json()).toEqual(kind === "review-fix" ? { ...body, exitCode: 1 } : body);
    expect(starts).toBe(1);
    const names = await journalEntryNames(env.adminAPIBaseUrl(), String(invocation.id));
    expect(names.filter(name => /^ev-/.test(name))).toEqual(["ev-0", "ev-1", "ev-2"]);
  }, 60_000);

  it.each(VARIANTS.flatMap(([label]) => (["success", "failure"] as const).map(outcome => ({ label, outcome }))))(
    "serve pipeline returns its $outcome body without posting a result ($label)", async ({ label, outcome }) => {
      const env = envs.get(label)!;
      const runId = randomUUID();
      seedFinishedDispatch(runId);
      const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "runner-result-"));
      const tools = createFakeOrchestratorTools();
      tools.setAnswer({ structuredContent: { results: [] }, content: [{ type: "text", text: JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ query: "Implement", count: 0, degraded: false, results: [] }) }] }) }] });
      const recording = fakeFetch({ "GET /runner/planning-context": noPlanningContext });
      for (const [name, value] of Object.entries({ GITHUB_BASE_REF: "", ISSUE_ID: "i", ISSUE_IDENTIFIER: "ENG-1", ISSUE_TITLE: "Implement", ISSUE_DESCRIPTION: "test",
        GITHUB_DEFAULT_BRANCH: "main", GITHUB_OWNER: "acme", GITHUB_REPO: "app", GITHUB_TOKEN: "synthetic-token", RUN_TOKEN: "synthetic-result-token", RUN_PROGRESS_TOKEN: "synthetic-progress-token", RUNNER_CALLBACK_URL: "https://orchestrator.example" })) vi.stubEnv(name, value);
      try {
        const runner = new PipelineRunner()
          .register("feedback-loop", { run: async () => makeFeedbackLoopOutputs() })
          .register("push", { run: async () => {
            if (outcome === "failure") throw new Error("synthetic push failure synthetic-token ghs_unconfigured12345678");
            return { prUrl: "https://github.com/acme/app/pull/1", branchPushed: true, prNumber: 1, commitSha: "a".repeat(40) };
          } });
        const endpoint = await registerRunner(env, [implementationWorkflow(), createRunnerService({ runId, runAutonomous: options => runAutonomous({ ...options,
          workspaceDir, fetchImpl: recording.fetch, llmExecutor: makeExecutor(), runner,
          pipeline: { id: "result", steps: ["feedback-loop", "push"].map(id => ({ id, type: "custom", moduleId: id })) },
        }) }), tools.service]);
        endpoints.push(endpoint);
        const result = await callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: runId });
        expect(result)
          .toMatchObject({ phase: "implementation", outcome, comments: expect.any(Array) });
        expect(recording.calls.filter(call => call.method === "POST")).toEqual([]);
        const rows = await eventually(() => getStepsByJobId(getJobByDispatchId(runId)!.id),
          rows => rows.length === 2 && rows.every(row => row.status !== "running"), { label: "persisted pipeline steps" });
        expect(rows.map(row => row.stepId)).toEqual(["feedback-loop", "push"]);
        if (outcome === "failure") {
          expect(result).toMatchObject({ failureReason: expect.stringContaining("synthetic push failure") });
          expect(rows[1]).toMatchObject({ status: "failed", outputsJson: expect.stringContaining("synthetic push failure") });
          const invocation = await waitForInvocation(env, runnerServiceName(runId));
          const runnerJournal = journalText(await journalEntries(env.adminAPIBaseUrl(), String(invocation.id)));
          expect(runnerJournal).toContain('"kind":"result"');
          expect(runnerJournal).toContain('"kind":"step"');
          const steps = await eventually(
            () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'ImplementationRun' AND target_handler_name = 'step' AND target_service_key = '${runId}'`),
            found => found.length >= 4 && found.every(row => row.status === "completed"),
            { label: "workflow step journals" },
          );
          const workflowJournals = (await Promise.all(steps.map(async row => journalText(await journalEntries(env.adminAPIBaseUrl(), String(row.id)))))).join("\n");
          expect(workflowJournals).toContain("synthetic push failure");
          for (const text of [JSON.stringify(result), runnerJournal, workflowJournals]) {
            expect(text).toContain("[redacted]");
            expect(text).not.toContain("synthetic-token");
            expect(text).not.toContain("ghs_unconfigured12345678");
          }
        }
      } finally {
        vi.unstubAllEnvs();
        await rm(workspaceDir, { recursive: true, force: true });
      }
    },
  );

  it.each(VARIANTS)("step updates survive a server restart without duplicate rows (%s)", async label => {
    const env = envs.get(label)!;
    const dispatchId = randomUUID();
    seedFinishedDispatch(dispatchId);
    const finish = gate("finish step after restart");
    let starts = 0;
    const step = { id: "child", type: "custom" as const, status: "running" as const,
      started_at: "2026-11-01T00:00:00Z", ended_at: null, parent_step_id: "parent",
      inputs: { value: "input", githubToken: "secret" }, outputs: {}, logs_url: null };
    const endpoint = await registerRunner(env, [implementationWorkflow(), createRunnerService({
      runId: dispatchId, runAutonomous: async options => {
        starts++;
        await options.reporter!.report(step);
        await finish.wait();
        await options.reporter!.report({ ...step, status: "passed", ended_at: "2026-11-01T00:01:00Z",
          outputs: { value: "output" }, logs_url: "https://logs.example/child" });
        return { exitCode: 0 };
      },
    })]);
    endpoints.push(endpoint);
    const pending = callService(env.baseUrl(), runnerServiceName(dispatchId), "run", { workflowKey: dispatchId }).catch(() => undefined);
    const read = () => getStepsByJobId(getJobByDispatchId(dispatchId)!.id);
    await eventually(read, rows => rows.length === 1 && rows[0].status === "running", { label: "running step stored" });
    const invocation = await waitForInvocation(env, runnerServiceName(dispatchId));
    await env.startedRestateServer.restart();
    finish.release();
    await pending;
    const attached = await fetch(`${env.baseUrl()}/restate/invocation/${invocation.id}/attach`);
    expect(attached.ok).toBe(true);
    const rows = await eventually(read, rows => rows[0]?.status === "passed", { label: "completed step stored" });
    expect(rows).toEqual([expect.objectContaining({ stepId: "child", stepType: "custom", status: "passed",
      startedAt: step.started_at, endedAt: "2026-11-01T00:01:00Z", parentStepId: "parent",
      inputsJson: '{"value":"input"}', outputsJson: '{"value":"output"}', logsUrl: "https://logs.example/child" })]);
    expect(starts).toBe(1);
  }, 90_000);

  it.each(VARIANTS)("a pilot no-result settles the call without a deadline or result callback (%s)", async label => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "runner-no-result-"));
    const ghSpawn = vi.fn<GhSpawn>(() => ({ stdout: "", stderr: "", exitCode: 1 }));
    const recording = fakeFetch({ "GET /runner/planning-context": noPlanningContext });
    for (const [name, value] of Object.entries({ GITHUB_BASE_REF: "", GITHUB_OWNER: "acme", GITHUB_REPO: "app", GITHUB_TOKEN: "synthetic-token", GITHUB_DEFAULT_BRANCH: "main" })) vi.stubEnv(name, value);
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", encodeRunConfig(makeReviewFixRunConfig({ version: 1,
      attemptId: runId, installationId: 12345, repository: "acme/app", prNumber: 42, deadlineAt: Date.now() + 60_000 })));
    try {
      const endpoint = await registerRunner(env, createRunnerService({ runId, runAutonomous: options => runAutonomous({ ...options,
        workspaceDir, ghSpawn, fetchImpl: recording.fetch, reporter: new NoopStepReporter(), llmExecutor: makeExecutor(),
        pipeline: { id: "no-result", steps: [{ id: "feedback-loop", type: "custom", moduleId: "feedback-loop" }] },
        runner: new PipelineRunner().register("feedback-loop", { run: async () => makeFeedbackLoopOutputs({ approved: false }) }),
      }) }));
      endpoints.push(endpoint);
      const answer = await callService<Record<string, unknown>>(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: runId });
      // A served review fix with no published commit still answers with its body and exit code,
      // without the marker, and posts no result callback.
      expect(answer).toMatchObject({ phase: "gap-analysis", outcome: "failure", exitCode: 0 });
      expect(answer).not.toHaveProperty("reviewFix");
      expect(ghSpawn).toHaveBeenCalled();
      expect(ghSpawn.mock.calls.some(([args]) => args[0] === "api" && args[1] === "graphql")).toBe(true);
      expect(recording.calls.some(call => call.path === "/runner/result")).toBe(false);
      const invocation = await waitForInvocation(env, runnerServiceName(runId));
      expect((await journalEntryNames(env.adminAPIBaseUrl(), String(invocation.id))).filter(name => /^ev-/.test(name))).toEqual(["ev-0", "ev-1"]);
    } finally {
      vi.unstubAllEnvs();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it.each(CASES)("an unsigned or invalidly signed request is rejected before the pipeline runs ($kind, $label)", async ({ label, kind }) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const service = runnerServiceName(runId);
    const state = fakeState();
    const endpoint = await registerRunner(env, kindService(kind, { runId, pipeline: fakePipeline(state) }));
    endpoints.push(endpoint);
    expect(await directStatus(endpoint.port, {})).toBe(401);
    expect(await directStatus(endpoint.port, { "x-restate-signature-scheme": "v1", "x-restate-jwt-v1": "not-a-jwt" })).toBe(401);
    expect((await directInvoke(endpoint.port, service, {})).status).toBe(401);
    const other = generateKeyPairSync("ed25519");
    const privatePem = other.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(await directStatus(endpoint.port, signedHeaders(env, privatePem, "/discover"))).toBe(401);
    expect((await directInvoke(endpoint.port, service, signedHeaders(env, privatePem, `/invoke/${service}/run`))).status).toBe(401);
    await settle(100);
    expect(state.starts).toBe(0);
  });

  it.each(CASES)("a whitespace-only workflow key is rejected before the pipeline starts ($kind, $label)", async ({ label, kind }) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const state = fakeState();
    const endpoint = await registerRunner(env, kindService(kind, { runId, pipeline: fakePipeline(state) }));
    endpoints.push(endpoint);
    // The schema accepts " " (it only checks the length), so the handler's own check must
    // run before `flightFor` creates and starts the flight (AII-2492 review).
    await expect(callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: "   " }))
      .rejects.toThrow(/workflowKey is required/);
    await settle(100);
    expect(state.starts).toBe(0);
  });

  it.each(VARIANTS)("a signed discover lists the runner service (%s)", async (label) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const state = fakeState();
    const endpoint = await registerRunner(env, createRunnerService({ runId, runAutonomous: fakePipeline(state) }));
    endpoints.push(endpoint);
    const privatePem = await privateIdentityPem(env);
    const discovered = await directDiscover(endpoint.port, signedHeaders(env, privatePem, "/discover"));
    expect(discovered.status, discovered.body).toBe(200);
    expect(JSON.parse(discovered.body)).toMatchObject({ services: expect.arrayContaining([expect.objectContaining({ name: runnerServiceName(runId) })]) });
    expect(state.starts).toBe(0);
  });

  it.each(VARIANTS)("a server restart while run waits for an event completes it once and journals each step once (%s)", async (label) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const service = runnerServiceName(runId);
    const state = fakeState({ exitCode: 0 });
    const endpoint = await registerRunner(env, createRunnerService({ runId, runAutonomous: fakePipeline(state) }));
    endpoints.push(endpoint);
    void callService<RunAutonomousResult>(env.baseUrl(), service, "run", { workflowKey: "workflow-key" }).catch(() => undefined);
    const invocation = await waitForInvocation(env, service);
    await eventually(() => state.starts, (starts) => starts === 1, { label: "the fake pipeline to start" });
    await env.startedRestateServer.restart();
    state.gate.release();
    const terminal = await waitForTerminal(env, String(invocation.id));
    expect(terminal.completion_result).toBe("success");
    expect(state.starts).toBe(1);
    const names = (await journalEntryNames(env.adminAPIBaseUrl(), String(invocation.id))).filter((name) => /^ev-/.test(name));
    expect(names).toEqual(["ev-0"]);
  }, 60_000);

  it.each(CASES)("stopping the runner endpoint ends the caller after the three-attempt kill policy ($kind, $label)", async ({ label, kind }) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const service = runnerServiceName(runId);
    const state = fakeState();
    const endpoint = await registerRunner(env, kindService(kind, { runId, pipeline: fakePipeline(state) }));
    endpoints.push(endpoint);
    const pending = callService<RunAutonomousResult>(env.baseUrl(), service, "run", { workflowKey: "workflow-key" }).then(() => null, (error: Error) => error);
    const invocation = await waitForInvocation(env, service);
    await eventually(() => state.starts, (starts) => starts === 1, { label: "the fake pipeline to start" });
    await endpoint.close();
    endpoints.splice(endpoints.indexOf(endpoint), 1);
    expect(await pending).toBeInstanceOf(Error);
    const terminal = await waitForTerminal(env, String(invocation.id));
    expect(terminal.completion_result).toBe("failure");
    const events = await invocationJournalEvents(env, String(invocation.id));
    const transientErrors = events.filter((event) => event.event_type === "TransientError");
    // Three attempts leave two failed attempts for the engine to retry.
    expect(transientErrors, JSON.stringify(events)).toHaveLength(2);
    expect(state.starts).toBe(1);
  }, 60_000);

  it.each(VARIANTS)("an event later than the server's inactivity timeout is still taken, without restarting the step (%s)", async (label) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const service = runnerServiceName(runId);
    const state = fakeState({ exitCode: 0 });
    const steps = eventStepCounter();
    const endpoint = await registerRunner(env, createRunnerService({
      runId,
      runAutonomous: fakePipeline(state),
      onEventStep: onEventStep(steps),
    }));
    endpoints.push(endpoint);
    const pending = callService<RunAutonomousResult>(env.baseUrl(), service, "run", { workflowKey: "workflow-key" });
    const invocation = await waitForInvocation(env, service);
    await eventually(() => state.starts, (starts) => starts === 1, { label: "the fake pipeline to start" });
    const enteredAt = await eventually(() => steps.enteredAt.get(0), (value) => typeof value === "number", { label: "the ev-0 step to start" });
    // Hold the event past the server's shortened inactivity timeout. The proof is the
    // recorded interval below; this wait only gives the event time to get there.
    await eventually(
      () => Date.now() - enteredAt!,
      (elapsed) => elapsed >= SERVER_INACTIVITY_TIMEOUT_MS + 1_000,
      { timeoutMs: 15_000, intervalMs: 100, label: "the gated event to cross the server's inactivity timeout" },
    );
    const stillRunning = await queryInvocations(env.adminAPIBaseUrl(), `id = '${invocation.id}'`);
    expect(stillRunning[0]?.status).not.toBe("completed");
    // The callback is still on its first execution while the event is pending: the
    // engine neither replayed nor re-ran the step across the server's timeout.
    expect(steps.counts.get(0)).toBe(1);
    expect(state.starts).toBe(1);
    const releasedAt = Date.now();
    state.gate.release();
    expect(await pending).toBeNull();
    expect(releasedAt - enteredAt!).toBeGreaterThanOrEqual(SERVER_INACTIVITY_TIMEOUT_MS + 1_000);
    expect(steps.counts.get(0)).toBe(1);
    const terminal = await waitForTerminal(env, String(invocation.id));
    expect(terminal.completion_result).toBe("success");
    expect((await journalEntryNames(env.adminAPIBaseUrl(), String(invocation.id))).filter((name) => /^ev-/.test(name))).toEqual(["ev-0"]);
    expect(state.starts).toBe(1);
  }, 60_000);

  it.each(CASES)("two runners with two run ids each receive only their own call ($kind, $label)", async ({ label, kind }) => {
    const env = envs.get(label)!;
    const firstId = randomUUID();
    const secondId = randomUUID();
    const first = fakeState({ exitCode: 11 });
    const second = fakeState({ exitCode: 22 });
    first.gate.release();
    second.gate.release();
    const firstEndpoint = await registerRunner(env, kindService(kind, { runId: firstId, pipeline: fakePipeline(first) }));
    const secondEndpoint = await registerRunner(env, kindService(kind, { runId: secondId, pipeline: fakePipeline(second) }));
    endpoints.push(firstEndpoint, secondEndpoint);
    const [firstResult, secondResult] = await Promise.all([
      callService<RunAutonomousResult>(env.baseUrl(), runnerServiceName(firstId), "run", { workflowKey: "one" }),
      callService<RunAutonomousResult>(env.baseUrl(), runnerServiceName(secondId), "run", { workflowKey: "two" }),
    ]);
    expect(firstResult).toEqual(kind === "review-fix" ? { exitCode: 11 } : null);
    expect(secondResult).toEqual(kind === "review-fix" ? { exitCode: 22 } : null);
    expect(first.starts).toBe(1);
    expect(second.starts).toBe(1);
    expect(await invocationRows(env, runnerServiceName(firstId))).toHaveLength(1);
    expect(await invocationRows(env, runnerServiceName(secondId))).toHaveLength(1);
  });

  it.each(VARIANTS)("a fake pipeline that throws ends the call at once with a terminal failure (%s)", async (label) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const service = runnerServiceName(runId);
    const state = fakeState(undefined, "pipeline exploded");
    state.gate.release();
    const endpoint = await registerRunner(env, createRunnerService({ runId, runAutonomous: fakePipeline(state) }));
    endpoints.push(endpoint);
    await expect(callService<RunAutonomousResult>(env.baseUrl(), service, "run", { workflowKey: "workflow-key" })).rejects.toThrow(/pipeline exploded/);
    const invocation = await waitForInvocation(env, service);
    const terminal = await waitForTerminal(env, String(invocation.id));
    expect(terminal.completion_result).toBe("failure");
    expect(String(terminal.completion_failure)).toMatch(/pipeline exploded/);
    // A failure event ends the handler on the first `ctx.run`; the engine records no retry.
    expect(await invocationJournalEvents(env, String(invocation.id))).toEqual([]);
    expect((await journalEntryNames(env.adminAPIBaseUrl(), String(invocation.id))).filter((name) => /^ev-/.test(name))).toEqual(["ev-0"]);
    expect(state.starts).toBe(1);
  });

  it.each(CASES)("a credential-bearing failure is scrubbed from the input, event and terminal error ($kind, $label)", async ({ label, kind }) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const service = runnerServiceName(runId);
    const workflowKey = `workflow-key-nonsecret-${randomUUID()}`;
    const envSecret = `env-secret-${randomUUID()}`;
    const tokenSecret = `ghs_${randomUUID().replaceAll("-", "")}`;
    const marker = `nonsecret-marker-${randomUUID()}`;
    const state = fakeState(undefined, `pipeline failed near ${marker} with ${envSecret} and ${tokenSecret}`);
    state.gate.release();
    const endpoint = await registerRunner(env, kindService(kind, {
      runId,
      pipeline: fakePipeline(state),
      env: { MODEL_API_KEY: envSecret },
    }));
    endpoints.push(endpoint);
    const rejection = await callService<RunAutonomousResult>(env.baseUrl(), service, "run", { workflowKey }).then(() => null, (error: Error) => error);
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection!.message).toContain(marker);
    expect(rejection!.message).not.toContain(envSecret);
    expect(rejection!.message).not.toContain(tokenSecret);
    const invocation = await waitForInvocation(env, service);
    const terminal = await waitForTerminal(env, String(invocation.id));
    const terminalText = JSON.stringify(terminal);
    expect(terminalText).toContain(marker);
    expect(terminalText).not.toContain(envSecret);
    expect(terminalText).not.toContain(tokenSecret);
    const decoded = journalText(await journalEntries(env.adminAPIBaseUrl(), String(invocation.id)));
    // Prove the absence checks searched a populated journal: the input payload and the
    // sanitized failure event are both present, so the decoded text is not empty.
    expect(decoded).toContain(workflowKey);
    expect(decoded).toContain(marker);
    expect(decoded).not.toContain(envSecret);
    expect(decoded).not.toContain(tokenSecret);
    expect((await journalEntryNames(env.adminAPIBaseUrl(), String(invocation.id))).filter((name) => /^ev-/.test(name))).toEqual(["ev-0"]);
  });

  it.each(VARIANTS)("stopping the runner after two calls keeps both rows and never marks the list complete (%s)", async (label) => {
    const env = envs.get(label)!;
    // A UUID matches the accounting read model's dispatch-id format, so the stopped dispatch can be read back below.
    const dispatchId = randomUUID();
    const snapshotId = seedImplementationSnapshot(dispatchId);
    seedFinishedDispatch(dispatchId);
    const state = fakeState({ exitCode: 0 });
    state.script = () => {
      recordInvocation(invocationRecord(dispatchId, snapshotId, 1));
      recordInvocation(invocationRecord(dispatchId, snapshotId, 2));
    };
    const endpoint = await registerRunner(env, [
      createRunnerService({ runId: dispatchId, runAutonomous: fakePipeline(state) }),
      implementationWorkflow(),
    ]);
    endpoints.push(endpoint);
    const pending = callService<RunAutonomousResult>(env.baseUrl(), runnerServiceName(dispatchId), "run", { workflowKey: dispatchId });
    const rows = await eventually(() => storedInvocations(dispatchId), (found) => found.length === 2, { label: "two invocation rows" });
    expect(rows.map((row) => JSON.parse(row.usage_json))).toEqual([
      expect.objectContaining({ tokensIn: 11, tokensOut: 2 }),
      expect.objectContaining({ tokensIn: 12, tokensOut: 2 }),
    ]);
    await endpoint.close();
    endpoints.splice(endpoints.indexOf(endpoint), 1);
    await expect(pending).rejects.toBeInstanceOf(Error);
    expect(storedInvocations(dispatchId)).toHaveLength(2);
    const report = getDb().prepare("SELECT invocations_complete FROM dispatch_job_report WHERE dispatch_id = ?").get(dispatchId) as
      | { invocations_complete: number }
      | undefined;
    expect(report?.invocations_complete ?? 0).toBe(0);
    const accounting = listJobAccounting({ includeUnsettled: true }).records.find((record) => record.dispatchId === dispatchId);
    expect(accounting?.usage).toBe("partial");
  }, 60_000);

  it.each(VARIANTS)("a server restart after two calls stores all four rows once and starts the pipeline once (%s)", async (label) => {
    const env = envs.get(label)!;
    const dispatchId = `runner-restart-${label}-${randomUUID()}`;
    const snapshotId = seedImplementationSnapshot(dispatchId);
    const state = fakeState({ exitCode: 0 });
    const afterRestart = gate("after restart");
    state.script = async () => {
      recordInvocation(invocationRecord(dispatchId, snapshotId, 1));
      recordInvocation(invocationRecord(dispatchId, snapshotId, 2));
      await afterRestart.wait();
      recordInvocation(invocationRecord(dispatchId, snapshotId, 3));
      recordInvocation(invocationRecord(dispatchId, snapshotId, 4));
    };
    const endpoint = await registerRunner(env, [
      createRunnerService({ runId: dispatchId, runAutonomous: fakePipeline(state) }),
      implementationWorkflow(),
    ]);
    endpoints.push(endpoint);
    // Restarting the server closes the ingress socket; the durable journal and the rows are what this proves.
    const call = observeRunnerCall(callService<RunAutonomousResult>(env.baseUrl(), runnerServiceName(dispatchId), "run", { workflowKey: dispatchId }));
    await call.during(() => eventually(() => storedInvocations(dispatchId), (found) => found.length === 2, { label: "the first two invocation rows" }));
    await env.startedRestateServer.restart();
    afterRestart.release();
    state.gate.release();
    await call.pending;
    const rows = await eventually(() => storedInvocations(dispatchId), (found) => found.length === 4, { label: "all four invocation rows" });
    expect(rows.map((row) => ({ invocationId: row.invocation_id, usage: JSON.parse(row.usage_json) }))).toEqual(
      [1, 2, 3, 4].map((index) => ({
        invocationId: `${dispatchId}-call-${index}`,
        usage: expect.objectContaining({ tokensIn: 10 + index, tokensOut: 2, cacheReadTokens: 3, cacheCreationTokens: 4 }),
      })),
    );
    expect(state.starts).toBe(1);
    expect(getDb().prepare("SELECT COUNT(*) AS count FROM model_invocation_attribution WHERE dispatch_id = ?").get(dispatchId))
      .toEqual({ count: 4 });
  }, 90_000);

  it.each(VARIANTS)("a full run and its final report store each invocation once (%s)", async (label) => {
    const env = envs.get(label)!;
    const dispatchId = `runner-full-${label}-${randomUUID()}`;
    const snapshotId = seedImplementationSnapshot(dispatchId);
    const records = [invocationRecord(dispatchId, snapshotId, 1), invocationRecord(dispatchId, snapshotId, 2)];
    const state = fakeState({ exitCode: 0 });
    state.script = () => { for (const record of records) recordInvocation(record); };
    const providerKey = `sk-${randomUUID().replaceAll("-", "")}`;
    const endpoint = await registerRunner(env, [
      createRunnerService({ runId: dispatchId, runAutonomous: fakePipeline(state), env: { MODEL_API_KEY: providerKey } }),
      implementationWorkflow({
        reserve: () => true,
        launch: async () => ({ outcome: "accepted", jobId: `job-${dispatchId}` }),
        readStatus: async () => "ended",
      }),
    ]);
    endpoints.push(endpoint);
    const input = {
      dispatchId, teamKey: "ENG", issueId: `issue-${dispatchId}`, issueIdentifier: "ENG-1",
      launchContext: {}, maxJobMinutes: 90, backend: "github-actions" as const,
    };
    expect(await callWorkflow(env.baseUrl(), "ImplementationRun", dispatchId, "run", input)).toEqual({ reason: "finalized" });
    state.gate.release();
    expect(await callService<RunAutonomousResult>(env.baseUrl(), runnerServiceName(dispatchId), "run", { workflowKey: dispatchId }))
      .toBeNull();
    await eventually(() => storedInvocations(dispatchId), (found) => found.length === 2, { label: "two invocation rows" });
    await callWorkflow(env.baseUrl(), "ImplementationRun", dispatchId, "report", {
      usage: toRecordedUsage({ invocations: records }),
    });
    expect(storedInvocations(dispatchId)).toHaveLength(2);
    expect(getDb().prepare("SELECT invocations_complete FROM dispatch_job_report WHERE dispatch_id = ?").get(dispatchId))
      .toEqual({ invocations_complete: 1 });

    // The one-way sends and the workflow's write contain accounting fields only: no provider key, prompt or output.
    const invocations = await queryInvocations(
      env.adminAPIBaseUrl(),
      `(target_service_name = '${runnerServiceName(dispatchId)}' AND target_handler_name = 'run') OR (target_service_name = 'ImplementationRun' AND target_service_key = '${dispatchId}')`,
    );
    const text = (await Promise.all(invocations.map(async (row) => journalText(await journalEntries(env.adminAPIBaseUrl(), String(row.id)))))).join("\n");
    expect(text).toContain(`${dispatchId}-call-1`);
    expect(text).toContain('"tokensIn":11');
    expect(text).not.toContain(providerKey);
    expect(text).not.toContain("prompt");
    expect(text).not.toContain("modelOutput");
  }, 60_000);
});

describe("Runner_<runId> kg-refresh steps are ordered calls (AII-2531)", () => {
  it("delivers each step to KgRefresh.step in order and returns the last result body", async () => {
    const env = envs.get("strict")!;
    const runId = randomUUID();
    const recorder = kgRefreshRecorder();
    const body = { phase: "kg-refresh" as const, outcome: "success" as const, comments: [{ body: "done" }] };
    const steps = [stepBody("clone"), stepBody("kg-ingest")];
    const endpoint = await registerRunner(env, [kindService("kg-refresh", {
      runId,
      pipeline: async options => {
        for (const step of steps) await options.reporter!.report(step);
        await options.resultSink!(body);
        return { exitCode: 0 };
      },
    }), recorder.service]);
    endpoints.push(endpoint);
    expect(await callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: runId })).toEqual(body);
    expect(recorder.steps.map(({ key, step }) => ({ key, id: step.id }))).toEqual([
      { key: runId, id: "clone" },
      { key: runId, id: "kg-ingest" },
    ]);
    // A refresh sends no invocation and nothing to another workflow.
    const others = await queryInvocations(
      env.adminAPIBaseUrl(),
      `(target_service_name = 'ImplementationRun' OR target_service_name = 'PlanningRun' OR target_service_name = 'ReviewFixAttempt') AND target_service_key = '${runId}'`,
    );
    expect(others).toEqual([]);
  }, 60_000);

  it("a failed step call warns once and does not end the refresh", async () => {
    const env = envs.get("strict")!;
    const runId = randomUUID();
    const reached: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const service = restate.object({
      name: "KgRefresh",
      handlers: {
        step: restate.handlers.object.shared(async (_ctx: restate.ObjectSharedContext, step: Step) => {
          reached.push(step.id);
          if (step.id === "clone") throw new restate.TerminalError("step refused");
        }),
      },
    });
    const body = { phase: "kg-refresh" as const, outcome: "success" as const, comments: [] };
    const endpoint = await registerRunner(env, [kindService("kg-refresh", {
      runId,
      pipeline: async options => {
        await options.reporter!.report(stepBody("clone"));
        await options.reporter!.report(stepBody("kg-ingest"));
        await options.resultSink!(body);
        return { exitCode: 0 };
      },
    }), service]);
    endpoints.push(endpoint);
    try {
      expect(await callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: runId })).toEqual(body);
      expect(reached).toEqual(["clone", "kg-ingest"]);
      expect(warn.mock.calls.filter(([line]) => String(line).includes("[runner-service]"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  it("a step call held past the tool timeout warns once and the refresh continues", async () => {
    const env = envs.get("strict")!;
    const runId = randomUUID();
    const held = gate("held step");
    const reachedIds: string[] = [];
    let reachedResolve!: () => void;
    const reached = new Promise<void>((resolve) => { reachedResolve = resolve; });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const service = restate.object({
      name: "KgRefresh",
      handlers: {
        step: restate.handlers.object.shared(async (_ctx: restate.ObjectSharedContext, step: Step) => {
          reachedIds.push(step.id);
          if (step.id === "clone") {
            reachedResolve();
            await held.wait();
          }
        }),
      },
    });
    const body = { phase: "kg-refresh" as const, outcome: "success" as const, comments: [] };
    const endpoint = await registerRunner(env, [kindService("kg-refresh", {
      runId,
      toolTimeoutMs: 1_000,
      toolLocalGraceMs: 10_000,
      pipeline: async options => {
        await options.reporter!.report(stepBody("clone"));
        await options.reporter!.report(stepBody("kg-ingest"));
        await options.resultSink!(body);
        return { exitCode: 0 };
      },
    }), service]);
    endpoints.push(endpoint);
    try {
      const pending = callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: runId });
      await reached;
      expect(await pending).toEqual(body);
      expect(reachedIds).toEqual(["clone", "kg-ingest"]);
      expect(warn.mock.calls.filter(([line]) => String(line).includes("[runner-service]"))).toHaveLength(1);
    } finally {
      held.release();
      warn.mockRestore();
    }
  }, 60_000);

  it("cancelling while a step call is held still ends the run as cancelled", async () => {
    const env = envs.get("strict")!;
    const runId = randomUUID();
    const serviceName = runnerServiceName(runId);
    const held = gate("held step");
    let reachedResolve!: () => void;
    const reached = new Promise<void>((resolve) => { reachedResolve = resolve; });
    const service = restate.object({
      name: "KgRefresh",
      handlers: {
        step: restate.handlers.object.shared(async (_ctx: restate.ObjectSharedContext, step: Step) => {
          if (step.id === "clone") {
            reachedResolve();
            await held.wait();
          }
        }),
      },
    });
    const endpoint = await registerRunner(env, [kindService("kg-refresh", {
      runId,
      toolTimeoutMs: 60_000,
      toolLocalGraceMs: 10_000,
      pipeline: async options => {
        await options.reporter!.report(stepBody("clone"));
        return { exitCode: 0 };
      },
    }), service]);
    endpoints.push(endpoint);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const pending = callService(env.baseUrl(), serviceName, "run", { workflowKey: runId }).catch(() => undefined);
      const invocation = await waitForInvocation(env, serviceName);
      await reached;
      await cancelInvocation(env.adminAPIBaseUrl(), String(invocation.id));
      await pending;
      const terminal = await eventually(
        () => queryInvocations(env.adminAPIBaseUrl(), `id = '${invocation.id}'`),
        rows => rows.length === 1 && rows[0].completion_result === "failure" && String(rows[0].completion_failure).includes("[409]"),
        { label: "the runner invocation to end with the cancel code" },
      );
      expect(terminal[0].completion_failure).toBe("[409] Cancelled");
      // The cancel arm rejects the race; it never reaches the warning path.
      expect(warn.mock.calls.filter(([line]) => String(line).includes("[runner-service]"))).toHaveLength(0);
    } finally {
      held.release();
      warn.mockRestore();
    }
  }, 60_000);
});

describe("Runner_<runId> chooses the run from RUNNER_PHASE (AII-2476)", () => {
  it.each(CASES.filter(({ kind }) => kind === "planning"))("a planning run goes to runPlanning and its last result returns ($label)", async ({ label }) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const planning = vi.fn(async (options: Parameters<RunnerPipeline>[0]) => {
      await options.resultSink!({ phase: "planning", outcome: "success", comments: [{ body: "first" }] });
      await options.resultSink!({ phase: "planning", outcome: "success", comments: [{ body: "plan" }] });
      return { exitCode: 0 };
    });
    const autonomous = vi.fn(async () => ({ exitCode: 0 }));
    endpoints.push(await registerRunner(env, createRunnerService({ runId, env: { RUNNER_PHASE: "planning" }, runPlanning: planning, runAutonomous: autonomous })));
    expect(await callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: runId }))
      .toEqual({ phase: "planning", outcome: "success", comments: [{ body: "plan" }] });
    expect(planning).toHaveBeenCalledTimes(1);
    expect(autonomous).not.toHaveBeenCalled();
  });

  it.each(["implementation", undefined, "gap-analysis", "other", "toString", "constructor", "__proto__", "hasOwnProperty"].map(phase => ({ phase })))(
    "RUNNER_PHASE=$phase starts runAutonomous, not runPlanning, and routes its events to ImplementationRun", async ({ phase }) => {
      const env = envs.get(VARIANTS[0][0])!;
      const runId = randomUUID();
      const sent = recorders();
      const record = invocationRecord(runId, "snapshot", 1);
      const planning = vi.fn(async () => ({ exitCode: 0 }));
      const autonomous = vi.fn(async (options: Parameters<RunnerPipeline>[0]) => {
        await options.reporter!.report({ id: "custom", type: "custom", status: "passed", started_at: "2026-11-01T00:00:00Z",
          ended_at: "2026-11-01T00:01:00Z", parent_step_id: null, logs_url: null, inputs: {}, outputs: {} });
        recordInvocation(record);
        return { exitCode: 0 };
      });
      endpoints.push(await registerRunner(env, [
        createRunnerService({ runId, env: phase ? { RUNNER_PHASE: phase } : {}, runPlanning: planning, runAutonomous: autonomous }),
        ...sent.services,
      ]));
      await callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: "wf-key" });
      expect(autonomous).toHaveBeenCalledTimes(1);
      expect(planning).not.toHaveBeenCalled();
      await eventually(() => sent.calls.length, length => length === 1, { label: "the implementation recordInvocation send" });
      await settle(200);
      // An inherited property name is not a row: its events go to the implementation workflow.
      expect(sent.calls).toEqual([{ service: "ImplementationRun", key: "wf-key", record }]);
      expect(sent.steps).toEqual([{ service: "ImplementationRun", key: "wf-key" }]);
    });

  it.each(CASES_WITH_CALLS)("an invocation event goes to $kind's workflow only ($label)", async ({ label, kind }) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const sent = recorders();
    const record = invocationRecord(runId, "snapshot", 1);
    endpoints.push(await registerRunner(env, [
      kindService(kind, { runId, pipeline: async options => {
        // Only an implementation pipeline reports steps; runPlanning never does.
        if (kind !== "planning") {
          await options.reporter!.report({ id: "custom", type: "custom", status: "passed", started_at: "2026-11-01T00:00:00Z",
            ended_at: "2026-11-01T00:01:00Z", parent_step_id: null, logs_url: null, inputs: {}, outputs: {} });
        }
        recordInvocation(record);
        return { exitCode: 0 };
      } }),
      ...sent.services,
    ]));
    await callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: "wf-key" });
    await eventually(() => sent.calls.length, length => length === 1, { label: "the recordInvocation send" });
    await settle(200);
    const target = kind === "planning" ? "PlanningRun" : kind === "review-fix" ? "ReviewFixAttempt" : "ImplementationRun";
    expect(sent.calls).toEqual([{ service: target, key: "wf-key", record }]);
    // Planning has no `step` handler, so its row receives invocation events only; a review fix's
    // steps go to ReviewFixAttempt and never to ImplementationRun.
    expect(sent.steps).toEqual(kind === "planning" ? [] : [{ service: target, key: "wf-key" }]);
  });

  it("a served review fix persists its steps and model calls through the real ReviewFixAttempt workflow", async () => {
    const env = envs.get("strict")!;
    // The attempt id is both the workflow key and the dispatch id its launch recorded.
    const attemptId = randomUUID();
    getDb().prepare(`INSERT INTO dispatch_log (issue_id, issue_identifier, dispatched_at, status, dispatch_id, phase)
      VALUES (?, ?, ?, 'dispatched', ?, 'gap-analysis')`)
      .run(`issue-${attemptId}`, `ENG-${attemptId.slice(0, 8)}`, Date.now(), attemptId);
    const snapshotId = seedImplementationSnapshot(attemptId);
    const record = invocationRecord(attemptId, snapshotId, 1);
    const endpoint = await registerRunner(env, [
      kindService("review-fix", {
        runId: attemptId,
        pipeline: async (options) => {
          await options.reporter!.report({ id: "custom", type: "custom", status: "passed", started_at: "2026-11-01T00:00:00Z",
            ended_at: "2026-11-01T00:01:00Z", parent_step_id: null, logs_url: null, inputs: {}, outputs: {} });
          recordInvocation(record);
          return { exitCode: 0 };
        },
      }),
      reviewFixAttemptWorkflow(),
    ]);
    endpoints.push(endpoint);
    expect(await callService(env.baseUrl(), runnerServiceName(attemptId), "run", { workflowKey: attemptId }))
      .toEqual({ exitCode: 0 });
    const job = getJobByDispatchId(attemptId);
    expect(job).not.toBeNull();
    const steps = await eventually(() => getStepsByJobId(job!.id), found => found.length === 1, { label: "the served review-fix step row" });
    expect(steps[0]).toEqual(expect.objectContaining({ stepId: "custom", status: "passed" }));
    const rows = await eventually(() => storedInvocations(attemptId), found => found.length === 1, { label: "the served review-fix invocation row" });
    expect(rows[0].invocation_id).toBe(`${attemptId}-call-1`);
    expect(JSON.parse(rows[0].usage_json)).toEqual(expect.objectContaining({ tokensIn: 11, tokensOut: 2 }));
  }, 60_000);

  it("reads the review-fix run config when the call starts, not when the service is built", async () => {
    const env = envs.get("strict")!;
    const runId = randomUUID();
    const sent = recorders();
    const record = invocationRecord(runId, "snapshot", 1);
    // Built with no envelope, so construction sees the implementation row.
    const routeEnv: NodeJS.ProcessEnv = {};
    const endpoint = await registerRunner(env, [createRunnerService({
      runId,
      env: routeEnv,
      runAutonomous: async () => { recordInvocation(record); return { exitCode: 0 }; },
    }), ...sent.services]);
    endpoints.push(endpoint);
    // The config arrives with the call: the same service now routes to ReviewFixAttempt.
    routeEnv.AI_IMPLEMENT_RUN_CONFIG = encodeRunConfig(makeReviewFixRunConfig({ attemptId: "attempt-call-scoped" }));
    expect(await callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: "wf-key" }))
      .toEqual({ exitCode: 0 });
    await eventually(() => sent.calls.length, length => length === 1, { label: "the call-scoped recordInvocation send" });
    expect(sent.calls).toEqual([{ service: "ReviewFixAttempt", key: "wf-key", record }]);
  });

  it("fails the call before the pipeline starts when the run config is malformed", async () => {
    const env = envs.get("strict")!;
    const runId = randomUUID();
    const state = fakeState();
    const endpoint = await registerRunner(env, createRunnerService({
      runId,
      env: { AI_IMPLEMENT_RUN_CONFIG: "not-a-valid-envelope" },
      runAutonomous: fakePipeline(state),
    }));
    endpoints.push(endpoint);
    await expect(callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: "wf-key" }))
      .rejects.toThrow(/run_config is not valid base64 JSON/);
    await settle(100);
    expect(state.starts).toBe(0);
  });

  it("redacts and bounds a malformed run config's decoder message before it reaches the journal", async () => {
    const env = envs.get("strict")!;
    const runId = randomUUID();
    const state = fakeState();
    // The decoder echoes the unsupported version. Make it carry both a configured secret
    // value and a token-shaped string, and make it longer than the journal bound.
    const secret = "configured-secret-value";
    const token = "ghp_abcdefghijklmnopqrst";
    const version = `${token}-${secret}-${"x".repeat(3_000)}`;
    const envelope = Buffer.from(JSON.stringify({ v: version }), "utf-8").toString("base64");
    const endpoint = await registerRunner(env, createRunnerService({
      runId,
      env: { AI_IMPLEMENT_RUN_CONFIG: envelope, AI_IMPLEMENT_SECRET: secret },
      runAutonomous: fakePipeline(state),
    }));
    endpoints.push(endpoint);
    const error = await callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: "wf-key" })
      .then(() => null, (err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("unsupported run_config version");
    expect(message).not.toContain(secret);
    expect(message).not.toContain(token);
    expect(message).toContain("[redacted]");
    // The 2000-character journal bound plus the ellipsis and the harness's status prefix.
    expect(message).toContain("…");
    expect(message.length).toBeLessThan(2_200);
    await settle(100);
    expect(state.starts).toBe(0);
  });
});

describe("Runner_<runId>.check: the planning run's second call (AII-2492)", () => {
  const firstBody = { phase: "planning" as const, outcome: "success" as const, comments: [{ body: "first plan" }] };
  const improvedBody = { phase: "planning" as const, outcome: "success" as const, comments: [{ body: "improved plan" }] };

  it("a planning pipeline that returns a check marks the run answer and runs the function one time", async () => {
    const env = envs.get("strict")!;
    const runId = randomUUID();
    const service = runnerServiceName(runId);
    let checkStarts = 0;
    const endpoint = await registerRunner(env, createRunnerService({
      runId,
      env: { RUNNER_PHASE: "planning" },
      runPlanning: async options => {
        await options.resultSink!(firstBody);
        return {
          exitCode: 0,
          check: async checkOptions => {
            checkStarts++;
            await checkOptions.resultSink!(improvedBody);
            return { exitCode: 0 };
          },
        };
      },
    }));
    endpoints.push(endpoint);
    expect(await callService(env.baseUrl(), service, "run", { workflowKey: runId }))
      .toEqual({ ...firstBody, planCheck: true });
    expect(await callService(env.baseUrl(), service, "check", { workflowKey: runId })).toEqual(improvedBody);
    expect(checkStarts).toBe(1);
    // The function is taken once: a fresh invocation has nothing left to run.
    await expect(callService(env.baseUrl(), service, "check", { workflowKey: runId }))
      .rejects.toThrow(PLAN_CHECK_UNAVAILABLE_MESSAGE);
    expect(checkStarts).toBe(1);
  }, 60_000);

  it("the kept check survives a Restate server restart and still runs its pipeline once", async () => {
    const env = envs.get("strict")!;
    const runId = randomUUID();
    const service = runnerServiceName(runId);
    const hold = gate("check pipeline");
    let checkStarts = 0;
    const endpoint = await registerRunner(env, createRunnerService({
      runId,
      env: { RUNNER_PHASE: "planning" },
      runPlanning: async options => {
        await options.resultSink!(firstBody);
        return {
          exitCode: 0,
          check: async checkOptions => {
            checkStarts++;
            await hold.wait();
            await checkOptions.resultSink!(improvedBody);
            return { exitCode: 0 };
          },
        };
      },
    }));
    endpoints.push(endpoint);
    expect(await callService(env.baseUrl(), service, "run", { workflowKey: runId }))
      .toEqual({ ...firstBody, planCheck: true });
    const pending = callService(env.baseUrl(), service, "check", { workflowKey: runId }).catch(() => undefined);
    await eventually(() => checkStarts, starts => starts === 1, { label: "the check pipeline to start" });
    const invocation = await waitForHandlerInvocation(env, service, "check");
    await env.startedRestateServer.restart();
    hold.release();
    await pending;
    const terminal = await waitForTerminal(env, String(invocation.id));
    expect(terminal.completion_result).toBe("success");
    const attached = await fetch(`${env.baseUrl()}/restate/invocation/${invocation.id}/attach`);
    expect(attached.ok).toBe(true);
    expect(await attached.json()).toEqual(improvedBody);
    expect(checkStarts).toBe(1);
  }, 60_000);

  it.each(CASES)("a $kind pipeline without a check omits planCheck ($label)", async ({ label, kind }) => {
    const env = envs.get(label)!;
    const runId = randomUUID();
    const body = { phase: resultPhase(kind), outcome: "success" as const, comments: [{ body: "plan" }] };
    const endpoint = await registerRunner(env, kindService(kind, {
      runId,
      pipeline: async options => {
        await options.resultSink!(body);
        return { exitCode: 0 };
      },
    }));
    endpoints.push(endpoint);
    const result = await callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: runId });
    // A review fix answers with the body plus its exit code; every other run keeps the body alone.
    expect(result).toEqual(kind === "review-fix" ? { ...body, exitCode: 0 } : body);
    expect(result).not.toHaveProperty("planCheck");
  });

  it("an implementation service has no check handler", async () => {
    const env = envs.get("strict")!;
    const runId = randomUUID();
    const state = fakeState();
    state.gate.release();
    const endpoint = await registerRunner(env, createRunnerService({ runId, runAutonomous: fakePipeline(state) }));
    endpoints.push(endpoint);
    const rejection = await callService(env.baseUrl(), runnerServiceName(runId), "check", { workflowKey: runId })
      .then(() => null, (error: Error) => error);
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection!.message).toMatch(/404/);
  });

  it("a check pipeline's step, tool call and model call take the run's loop", async () => {
    const env = envs.get("strict")!;
    const runId = randomUUID();
    const sent = recorders();
    const tools = createFakeOrchestratorTools();
    const answer = { structuredContent: { results: [] }, content: [{ type: "text", text: JSON.stringify({ lessons: ["check"] }) }], isError: false };
    tools.setAnswer(answer);
    const record = invocationRecord(runId, "snapshot", 1);
    const step = { id: "check", type: "custom" as const, status: "passed" as const,
      started_at: "2026-11-01T00:00:00Z", ended_at: "2026-11-01T00:01:00Z", parent_step_id: null,
      logs_url: null, inputs: {}, outputs: {} };
    let toolAnswer: unknown;
    const endpoint = await registerRunner(env, [createRunnerService({
      runId,
      env: { RUNNER_PHASE: "planning" },
      runPlanning: async options => {
        await options.resultSink!(firstBody);
        return {
          exitCode: 0,
          check: async checkOptions => {
            await checkOptions.reporter!.report(step);
            toolAnswer = await checkOptions.callTool!("kg_hybrid_search", { query: "check" });
            recordInvocation(record);
            return { exitCode: 0 };
          },
        };
      },
    }), tools.service, ...sent.services]);
    endpoints.push(endpoint);
    await callService(env.baseUrl(), runnerServiceName(runId), "run", { workflowKey: "check-workflow" });
    await callService(env.baseUrl(), runnerServiceName(runId), "check", { workflowKey: "check-workflow" });
    expect(toolAnswer).toEqual(answer);
    expect(tools.callCount()).toBe(1);
    await eventually(() => sent.calls.length, length => length === 1, { label: "the check's invocation record" });
    expect(sent.calls).toEqual([{ service: "PlanningRun", key: "check-workflow", record }]);
    // The planning row receives invocation events only; its check's step is not sent.
    expect(sent.steps).toEqual([]);
  });

  it("cancelling the check invocation ends it as cancelled", async () => {
    const env = envs.get("strict")!;
    const runId = randomUUID();
    const service = runnerServiceName(runId);
    const hold = gate("check pipeline");
    const endpoint = await registerRunner(env, createRunnerService({
      runId,
      env: { RUNNER_PHASE: "planning" },
      runPlanning: async options => {
        await options.resultSink!(firstBody);
        return {
          exitCode: 0,
          check: async () => {
            await hold.wait();
            return { exitCode: 0 };
          },
        };
      },
    }));
    endpoints.push(endpoint);
    try {
      await callService(env.baseUrl(), service, "run", { workflowKey: runId });
      const pending = callService(env.baseUrl(), service, "check", { workflowKey: runId })
        .then(() => null, (error: Error) => error);
      const invocation = await waitForHandlerInvocation(env, service, "check");
      await cancelInvocation(env.adminAPIBaseUrl(), String(invocation.id));
      const rejection = await pending;
      expect(rejection).toBeInstanceOf(Error);
      expect(rejection!.message).toMatch(/409.*Cancelled/);
      const terminal = await eventually(
        () => queryInvocations(env.adminAPIBaseUrl(), `id = '${invocation.id}'`),
        rows => rows.length === 1 && rows[0].completion_result === "failure" && String(rows[0].completion_failure).includes("[409]"),
        { label: "the check invocation to end with the cancel code" },
      );
      expect(terminal[0].completion_failure).toBe("[409] Cancelled");
    } finally {
      hold.release();
    }
  }, 60_000);
});

describe("runner-service listen host (AII-2272)", () => {
  function endpointConfig() {
    return { runId: randomUUID(), identityKey: envs.get("strict")!.identityKey()! };
  }

  async function listeningAddress(server: http2.Http2Server): Promise<net.AddressInfo> {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.once("listening", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("expected a TCP listener");
    return address;
  }

  function closeTcp(server: net.Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
  }

  it("binds the Fly private address so a test can bind 127.0.0.1 on that port", async () => {
    vi.stubEnv(FLY_PRIVATE_IP_ENV, "::1");
    // Take the port on 127.0.0.1 first. A system-given port is free only on the
    // address that asked for it, so a port chosen by the runner on ::1 is not
    // promised to be free on loopback while this listener is open.
    const testListener = net.createServer();
    let server: http2.Http2Server | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        testListener.once("error", reject);
        testListener.listen(0, "127.0.0.1", resolve);
      });
      const port = (testListener.address() as net.AddressInfo).port;
      server = startRunnerServiceServer(endpointConfig(), {}, port);
      const address = await listeningAddress(server);
      expect(address.address).toBe("::1");
      expect(address.family).toBe("IPv6");
      // The point of the change: while the runner keeps listening, a project's
      // test still holds the same port on loopback.
      expect(address.port).toBe(port);
      expect(testListener.listening).toBe(true);
      expect(server.listening).toBe(true);
    } finally {
      if (testListener.listening) await closeTcp(testListener);
      if (server) await closeTcp(server);
      vi.unstubAllEnvs();
    }
  });

  it("falls back to :: when Fly sets no private address", async () => {
    vi.stubEnv(FLY_PRIVATE_IP_ENV, undefined);
    const server = startRunnerServiceServer(endpointConfig(), {}, 0);
    try {
      const address = await listeningAddress(server);
      expect(address.address).toBe("::");
      expect(address.family).toBe("IPv6");
    } finally {
      await closeTcp(server);
      vi.unstubAllEnvs();
    }
  });
});

describe("runner-service process entry (AII-2034)", () => {
  let buildDir: string;
  let entry: string;
  let child: ChildProcess | undefined;
  let sentinel: http2.Http2Server | undefined;
  let productionPortRequests = 0;

  beforeAll(async () => {
    // Inside the repo so the compiled entry resolves `@restatedev/*` from the repo's node_modules.
    buildDir = await mkdtemp(path.join(REPO_ROOT, ".runner-service-build-"));
    const tsc = require.resolve("typescript/bin/tsc");
    execFileSync(process.execPath, [tsc, "--outDir", buildDir, "--declaration", "false", "--sourceMap", "false"], {
      cwd: REPO_ROOT,
      stdio: "pipe",
      env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1" },
    });
    entry = path.join(buildDir, "runner-service.js");
    const listener = http2.createServer();
    listener.on("stream", stream => { productionPortRequests++; stream.respond({ ":status": 500 }); stream.end(); });
    await new Promise<void>((resolve, reject) => {
      listener.once("error", (err: NodeJS.ErrnoException) => err.code === "EADDRINUSE" ? resolve() : reject(err));
      listener.listen(RUNNER_SERVICE_PORT, "::", () => { sentinel = listener; resolve(); });
    });
  }, 120_000);

  afterAll(async () => {
    if (sentinel) await new Promise<void>(resolve => sentinel!.close(() => resolve()));
    expect(productionPortRequests).toBe(0);
    await rm(buildDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    const proc = child;
    child = undefined;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGTERM");
      await new Promise<void>((resolve) => proc.once("exit", () => resolve()));
    }
  });

  function childEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? os.tmpdir(),
      TMPDIR: os.tmpdir(),
      TMP: os.tmpdir(),
      TEMP: os.tmpdir(),
      // The built entry's own pipeline reads this envelope and fails fast, so the
      // signed ingress call still executes the real handler and returns its failure.
      AI_IMPLEMENT_RUN_CONFIG: "not-a-valid-envelope",
      NODE_DISABLE_COMPILE_CACHE: "1",
      NODE_ENV: "test",
      ...extra,
    };
  }

  async function startEntry(runId: string, identityKey: string, extra: NodeJS.ProcessEnv = {}, testPort = 0): Promise<{ proc: ChildProcess; port: number; host: string }> {
    const proc = spawn(process.execPath, [entry, `--test-port=${testPort}`], {
      env: childEnv({ [RUNNER_ID_ENV]: runId, [RUNNER_IDENTITY_KEY_ENV]: identityKey, ...extra }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;
    let output = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    proc.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    await eventually(
      () => proc.exitCode !== null || output.includes("listening on"),
      Boolean,
      { label: "the runner process entry to listen", timeoutMs: 15_000 },
    );
    if (proc.exitCode !== null) throw new Error(`runner entry exited during startup: ${output}`);
    const match = output.match(/listening on (\S+):(\d+)/);
    expect(match, output).not.toBeNull();
    const host = match![1];
    const port = Number(match![2]);
    expect(port).toBeGreaterThan(0);
    expect(port).not.toBe(RUNNER_SERVICE_PORT);
    return { proc, port, host };
  }

  it.each(VARIANTS)("serves a signed run through ingress on 127.0.0.1 and signed discovery on ::1 (%s)", async (label) => {
    const env = envs.get(label)!;
    const identityKey = env.identityKey();
    if (!identityKey) throw new Error("the variant was not started with requestIdentity");
    const runId = randomUUID();
    const service = runnerServiceName(runId);
    const { proc, port } = await startEntry(runId, identityKey);
    const id = await registerDeployment(env, `http://${RUNNER_HOST}:${port}`, [service], "the spawned runner deployment");
    deployments.push({ env, id });

    // The ingress call is the product path: the Restate server signs with its private
    // key, the runner verifies it, and the real `runAutonomous()` fails on the invalid
    // RunConfig. A protocol error (415) or an auth rejection (401) cannot answer this.
    await expect(callService<RunAutonomousResult>(env.baseUrl(), service, "run", { workflowKey: "process-entry-workflow" }))
      .rejects.toThrow(/run_config is not valid base64 JSON/);
    const invocation = await waitForInvocation(env, service);
    const terminal = await waitForTerminal(env, String(invocation.id));
    expect(terminal.completion_result).toBe("failure");
    expect(String(terminal.completion_failure)).toMatch(/run_config is not valid base64 JSON/);

    // The container stays up after the call, and the listener answers a signed
    // request on both IP families. A 200 manifest naming the service cannot pass on a
    // protocol rejection or an unsigned request; an unsigned probe here gets 401.
    expect(proc.exitCode).toBeNull();
    const privatePem = await privateIdentityPem(env);
    for (const host of ["127.0.0.1", "::1"] as const) {
      expect(await directStatus(port, {}, host)).toBe(401);
      const discovered = await directDiscover(port, signedHeaders(env, privatePem, "/discover"), host);
      expect(discovered.status, discovered.body).toBe(200);
      expect(JSON.parse(discovered.body)).toMatchObject({ services: expect.arrayContaining([expect.objectContaining({ name: service })]) });
    }

    // The listener must also accept a signed run on IPv6. The answer is the real
    // pipeline's failure, so a 401 or a protocol rejection (415) cannot pass it.
    const ipv6Run = await directInvoke(port, service, signedHeaders(env, privatePem, `/invoke/${service}/run`), "::1");
    expect(ipv6Run.status, ipv6Run.body).toBe(200);
    expect(ipv6Run.body).toContain("run_config is not valid base64 JSON");
    expect(proc.exitCode).toBeNull();
  }, 60_000);

  it.each(["SIGTERM", "SIGINT"] as const)("diagnoses %s only while pipeline execution is in flight", async signal => {
    for (const state of ["active", "cancelled", "idle", "settled", "failed"]) {
      const script = `
        import { RunnerFlight, installRunnerStopDiagnostics } from ${JSON.stringify(entry)};
        let active = false;
        installRunnerStopDiagnostics(() => active);
        const flight = new RunnerFlight(async () => {
          if (${JSON.stringify(state)} === "failed") throw new Error("expected failure");
          if (${JSON.stringify(state)} === "settled") return { exitCode: 0 };
          await new Promise(() => {});
          return { exitCode: 0 };
        }, {}, value => { active = value; });
        if (${JSON.stringify(state)} !== "idle") flight.start();
        if (${JSON.stringify(state)} === "cancelled") flight.cancel();
        // Microtasks settle the immediate success/failure before readiness.
        await Promise.resolve();
        await Promise.resolve();
        console.log("signal-ready");
        setInterval(() => {}, 1000);
      `;
      const proc = spawn(process.execPath, ["--input-type=module", "-e", script], { env: childEnv({}), stdio: "pipe" });
      child = proc;
      let output = "";
      proc.stderr!.on("data", chunk => { output += chunk; });
      await new Promise<void>((resolve, reject) => {
        proc.stdout!.on("data", chunk => { if (String(chunk).includes("signal-ready")) resolve(); });
        proc.once("exit", () => reject(new Error(`child exited before ready: ${output}`)));
      });
      const closed = new Promise<NodeJS.Signals | null>(resolve => proc.once("close", (_code, received) => resolve(received)));
      proc.kill(signal);
      expect(await closed).toBe(signal);
      const expected = state === "active" || state === "cancelled";
      expect(output.split("\n").filter(line => line.includes("run was in flight"))).toEqual(expected
        ? [`[runner-service] received ${signal} while a pipeline run was in flight`] : []);
    }
  });

  it("names the Fly private address in the listening line and leaves 127.0.0.1 free", async () => {
    // Take the port on 127.0.0.1 first. A system-given port is free only on the
    // address that asked for it, so the runner cannot be started on ::1 with port
    // 0 and then expect the same port free on loopback.
    const testListener = net.createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        testListener.once("error", reject);
        testListener.listen(0, "127.0.0.1", resolve);
      });
      const port = (testListener.address() as net.AddressInfo).port;
      const { proc, port: runnerPort, host } = await startEntry(
        randomUUID(),
        envs.get("strict")!.identityKey()!,
        { [FLY_PRIVATE_IP_ENV]: "::1" },
        port,
      );
      expect(host).toBe("::1");
      expect(runnerPort).toBe(port);
      expect(testListener.listening).toBe(true);
      expect(proc.exitCode).toBeNull();
    } finally {
      if (testListener.listening) await new Promise<void>(resolve => testListener.close(() => resolve()));
    }
  });

  it("reports a failed bind without announcing readiness", async () => {
    // The entry binds the selected host, so the occupied port must be on that host.
    const occupied = http2.createServer();
    await new Promise<void>(resolve => occupied.listen(0, "::1", resolve));
    const port = (occupied.address() as import("node:net").AddressInfo).port;
    try {
      const proc = spawn(process.execPath, [entry, `--test-port=${port}`], {
        env: childEnv({
          [RUNNER_ID_ENV]: randomUUID(),
          [RUNNER_IDENTITY_KEY_ENV]: envs.get("strict")!.identityKey()!,
          [FLY_PRIVATE_IP_ENV]: "::1",
        }),
        stdio: "pipe",
      });
      child = proc;
      let output = "";
      proc.stdout!.on("data", chunk => { output += chunk; });
      proc.stderr!.on("data", chunk => { output += chunk; });
      const code = await new Promise<number | null>(resolve => proc.once("close", resolve));
      expect(code).toBe(1);
      expect(output).toContain(`failed to listen on ::1:${port}`);
      expect(output).not.toContain("listening on");
    } finally {
      await new Promise<void>(resolve => occupied.close(() => resolve()));
    }
  });

  it("exits with an error when AI_IMPLEMENT_RUNNER_ID or RESTATE_IDENTITY_KEY is missing", () => {
    const publicKey = envs.get("strict")!.identityKey()!;
    for (const env of [{ [RUNNER_IDENTITY_KEY_ENV]: publicKey }, { [RUNNER_ID_ENV]: randomUUID() }]) {
      const result = spawnSync(process.execPath, [entry], { env: childEnv(env), timeout: 15_000, stdio: "pipe" });
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(result.status).toBeGreaterThan(0);
      expect(result.stderr.toString()).toMatch(/refusing to start/);
    }
  }, 60_000);
});
