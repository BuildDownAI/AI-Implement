// Real-endpoint, real-registration coverage for src/restate/endpoint.ts (AII-727).
// The registration it covers is in src/restate/admin-api.ts.
// Every other Restate-tier test in this repo boots its server through startVariants()
// (src/__tests__/restate/harness.ts), which auto-registers its OWN internal endpoint —
// proving the harness, not this file's own startRestateEndpoint()/register(). This file
// starts a `restate-server` binary whose only registered service is a probe, then calls
// those two functions itself against the server's admin API (AII-1195: the block formerly
// ran in a container behind a tunnelling fetch).
//
// The server and this process's SDK endpoint are both on the host, so the production
// loopback bind (127.0.0.1, restateBindAddress() unmodified — ADR 023) is also the address
// the server dials, and register() needs no fetch rewriting.
//
// Run with `npm run test:restate`; excluded from `npm test`.
import * as http2 from "node:http2";
import crypto from "node:crypto";
import { randomUUID } from "node:crypto";
import * as restate from "@restatedev/restate-sdk";
import { createEndpointHandler } from "@restatedev/restate-sdk/node";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { restateServices, startRestateEndpoint } from "../../restate/endpoint.js";
import { queryNonCompletedInvocations, register, restateBindAddress } from "../../restate/admin-api.js";
import { callTool } from "../../restate/tools-client.js";
import { resetRestateStatus, setRestateStatus } from "../../restate/status.js";
import { systemCaller } from "../../mcp-identity.js";
import * as dedup from "../../dedup.js";
import { initSettingsTable } from "../../runner-mode.js";
import { readFlyMachinesViaAdminQuery } from "../../orchestrator-settings.js";
import { runnerBackend } from "../../restate/runner-backend.js";
import { startBinaryEnvironment, type BinaryEnvironment } from "./binary-environment.js";
import { callObject, callService, callWorkflow, eventually, killInvocation, queryInvocations } from "./harness.js";

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

const probe = restate.service({
  name: "registrationProbe",
  handlers: { ping: async (_ctx: restate.Context) => "pong" },
});

// The service set the new deployment brings in the AII-1281 scenario: a service the old registered
// deployment lacks, and an orchestratorTools that no longer has get_tenant_health. A call to that
// handler is routed by Restate to the old deployment's manifest, reaches the new endpoint, which
// lacks it (RT0018), and Restate retries it forever. Only the missing get_tenant_health handler
// pins the drain; get_runner_mode and declinedWindowProbe are never invoked, they only make the new
// service set differ from the old one so the registration is a real, conflicting change.
const declinedWindowProbe = restate.service({
  name: "declinedWindowProbe",
  handlers: { ping: async (_ctx: restate.Context) => "pong" },
});
// The control that pins the old deployment. It is a raw handler with no retry policy, not a tool:
// every tool is killed after one attempt (AII-2447), so a tool call would leave the non-completed
// set on its own and make the control a race. The new service set lacks this service, so a call
// reaches the new endpoint, fails with RT0018, and Restate retries it forever.
const declinedWindowControl = restate.service({
  name: "declinedWindowControl",
  handlers: { ping: async (_ctx: restate.Context) => "pong" },
});
const newOrchestratorTools = restate.service({
  name: "orchestratorTools",
  handlers: {
    get_runner_mode: async (ctx: restate.Context) => ctx.serviceClient<typeof declinedWindowProbe>({ name: "declinedWindowProbe" }).ping(),
  },
});

describe("startRestateEndpoint() / register() against a real server 1.7.10 (AII-727)", () => {
  let server: http2.Http2Server;
  let port: number;
  let bindHost: string;
  let env: BinaryEnvironment;
  let adminBaseUrl: string;
  let ingressBaseUrl: string;
  let changedServer: http2.Http2Server;
  let changedPort: number;
  let changedHandler = createEndpointHandler({ services: [...restateServices(), declinedWindowControl] });

  beforeAll(async () => {
    dedup.getDb();
    initSettingsTable();

    // Port 0: the OS assigns a free one, read back below — this suite's own endpoint must
    // not collide with another test file's, since each runs in its own worker but could
    // still share a host port range.
    vi.stubEnv("RESTATE_ENDPOINT_PORT", "0");
    server = await startRestateEndpoint(restateServices());
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected the endpoint to bind a TCP port");
    }
    port = address.port;
    // restateBindAddress() is re-read inside register() itself to build the registered
    // `uri` — the initial "0" stub (needed only so the OS would assign a free port above)
    // would otherwise still be in effect there and register() would advertise port 0.
    vi.stubEnv("RESTATE_ENDPOINT_PORT", String(port));
    bindHost = restateBindAddress().host;

    // A second endpoint has a swappable handler on one live HTTP/2 server.
    changedServer = http2.createServer((request, response) => changedHandler(request, response));
    await new Promise<void>((resolve) => changedServer.listen(0, bindHost, resolve));
    const changedAddress = changedServer.address();
    if (changedAddress === null || typeof changedAddress === "string") throw new Error("expected second TCP port");
    changedPort = changedAddress.port;

    env = await startBinaryEnvironment({ services: [probe] });
    adminBaseUrl = env.adminAPIBaseUrl();
    ingressBaseUrl = env.baseUrl();
  }, 120_000);

  afterAll(async () => {
    await env?.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => changedServer.close(() => resolve()));
    vi.unstubAllEnvs();
  });

  it(
    "registers the real endpoint, safely re-discovers the same URI, and both bound services answer through the ingress",
    async () => {
      const first = await register({ adminBaseUrl });
      expect(first).toEqual({ outcome: "registered-no-force" });

      // The pinned server answers 200 for the existing URI without re-discovery;
      // register() checks zero active invocations before forcing discovery.
      const again = await register({ adminBaseUrl });
      expect(again).toEqual({ outcome: "registered-drained-force" });

      // Operator (the Virtual Object) answers through the real ingress.
      const key = randomUUID();
      const hash = sha256(randomUUID());
      await callObject(ingressBaseUrl, "Operator", key, "issue", {
        email: "ada@eudoxus.ai",
        sub: "google|1",
        provider: "google",
        hash,
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      });
      const refreshed = await callObject<{ status: string }>(ingressBaseUrl, "Operator", key, "refresh", {
        presentedHash: hash,
      });
      expect(refreshed.status).toBe("ok");

      // orchestratorTools (the service) answers through the same real ingress. If a future
      // edit drops either service from restateServices(), this call — or the Operator calls
      // above — fails, since the dropped service is simply absent from the server.
      const runnerMode = await callService<{ content?: Array<{ text: string }>; isError?: boolean }>(
        ingressBaseUrl,
        "orchestratorTools",
        "get_runner_mode",
        { caller: { kind: "system", email: null, role: "admin" }, args: {} },
      );
      expect(runnerMode.isError).toBeFalsy();
      expect(JSON.parse(runnerMode.content?.[0]?.text ?? "{}")).toHaveProperty("mode");
    },
    60_000,
  );

  it(
    "a changed service set at the same URI is declined while a non-completed invocation is pinned to the old deployment, then force-registers once it drains",
    async () => {
      // Register the swappable endpoint on its own URI. This leaves the first
      // test's production endpoint intact while making the second endpoint the
      // current deployment for both services.
      vi.stubEnv("RESTATE_ENDPOINT_PORT", String(changedPort));
      expect(await register({ adminBaseUrl })).toEqual({ outcome: "registered-no-force" });

      // A genuinely in-flight, non-completed invocation against that deployment — held open
      // by the refresh test seam (AII-727, src/restate/operator-object.ts's sleepMs), not a
      // fake — so queryNonCompletedInvocations() has something real to count.
      const key = randomUUID();
      const hash = sha256(randomUUID());
      await callObject(ingressBaseUrl, "Operator", key, "issue", {
        email: "ada@eudoxus.ai",
        sub: "google|2",
        provider: "google",
        hash,
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      });
      const sleepMs = 3_000;
      const inFlight = callObject(ingressBaseUrl, "Operator", key, "refresh", { presentedHash: hash, sleepMs });
      // Attach this immediately so an assertion failure during registration cannot
      // turn the still-pending request into an unhandled rejection during cleanup.
      void inFlight.catch(() => undefined);
      // Observe the actual non-completed invocation before swapping endpoints;
      // a fixed sleep can race Restate's admission on a busy CI host.
      const oldUri = `http://${bindHost}:${changedPort}`;
      await eventually(
        () => queryNonCompletedInvocations(fetch, adminBaseUrl, oldUri),
        (count) => count !== null && count > 0,
        { label: `a non-completed invocation at ${oldUri}` },
      );
      expect(await queryNonCompletedInvocations(fetch, adminBaseUrl, oldUri)).toBeGreaterThan(0);

      // Change the live endpoint's discovery manifest at the same URI. Restate's
      // duplicate-URI 200 does not rediscover it; register() must check drain
      // and force after the active Operator invocation finishes.
      changedHandler = createEndpointHandler({ services: [newOrchestratorTools, declinedWindowProbe] });

      const declined = await register({ adminBaseUrl });
      expect(declined.outcome).toBe("declined-conflict");

      // Same scope as queryNonCompletedInvocations (src/restate/admin-api.ts), narrowed to one
      // service: only that service's invocations on the deployment under test, never the Operator call.
      const oldDeployments = `(SELECT id FROM sys_deployment WHERE endpoint = '${oldUri}' OR endpoint = '${oldUri}/')`;
      const pinnedInvocations = async (service: string): Promise<string[]> =>
        (
          await queryInvocations(
            adminBaseUrl,
            `target_service_name = '${service}' AND status != 'completed' AND status != 'scheduled' AND (` +
              `pinned_deployment_id IN ${oldDeployments} OR ` +
              `last_attempt_deployment_id IN ${oldDeployments} OR ` +
              "(pinned_deployment_id IS NULL AND last_attempt_deployment_id IS NULL AND " +
              `target_service_name IN (SELECT name FROM sys_service WHERE deployment_id IN ${oldDeployments})))`,
          )
        ).map((row) => String(row.id));

      setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "declined-conflict" } });
      try {
        // Control: a call that reaches a handler the live endpoint lacks retries forever on the
        // old deployment and pins the drain (AII-1281). The handler has no retry policy, so the
        // retries do not end on their own.
        const pinnedIds: string[] = [];
        try {
          const sent = await fetch(`${ingressBaseUrl}/declinedWindowControl/ping/send`, { method: "POST" });
          expect(sent.ok).toBe(true);
          const ids = await eventually(
            () => pinnedInvocations("declinedWindowControl"),
            (found) => found.length > 0,
            { label: "a pinned declinedWindowControl invocation" },
          );
          pinnedIds.push(...ids);
          expect(await queryNonCompletedInvocations(fetch, adminBaseUrl, oldUri)).toBeGreaterThanOrEqual(1);
          // Still pinned: registration cannot complete.
          expect((await register({ adminBaseUrl })).outcome).toBe("declined-conflict");
        } finally {
          // Cleanup only: the kill is never part of the assertion path.
          for (const id of pinnedIds) {
            await fetch(`${adminBaseUrl}/invocations/${id}/kill`, { method: "PATCH" });
          }
        }
        await eventually(() => pinnedInvocations("declinedWindowControl"), (found) => found.length === 0, {
          label: "the killed control invocation to leave the non-completed set",
        });

        // Fixed: the default check refuses admission in the declined window and starts nothing.
        const beforeFixed = await queryNonCompletedInvocations(fetch, adminBaseUrl, oldUri);
        const spy = vi.fn(fetch);
        const answer = await callTool("get_tenant_health", {}, systemCaller(), {
          ingressBaseUrl,
          fetchImpl: spy as unknown as typeof fetch,
        });
        expect(answer).toEqual({ status: "unavailable" });
        expect(spy).not.toHaveBeenCalled();
        expect(await queryNonCompletedInvocations(fetch, adminBaseUrl, oldUri)).toBeLessThanOrEqual(beforeFixed ?? 0);
        expect(await pinnedInvocations("orchestratorTools")).toEqual([]);
      } finally {
        resetRestateStatus();
      }

      // Let the in-flight invocation complete — the old deployment now has zero
      // non-completed invocations pinned to it.
      await inFlight;

      const forced = await register({ adminBaseUrl });
      expect(forced).toEqual({ outcome: "registered-drained-force" });
      const deployments = await (await fetch(`${adminBaseUrl}/deployments`)).json() as {
        deployments: Array<{ uri: string; services: Array<{ name: string }> }>;
      };
      const current = deployments.deployments.find((deployment) => deployment.uri === `${oldUri}/`);
      expect(current?.services.map((service) => service.name)).toEqual(expect.arrayContaining(["orchestratorTools", "declinedWindowProbe"]));
    },
    90_000,
  );
});

describe("RunnerBackend reads during declined registration (AII-2150, AII-2152)", () => {
  // A workflow parked on a durable promise with nothing that releases it on a timer. The
  // scenario kills it in `finally`, so the invocation is still non-completed when the ingress
  // read answers — the property the boot fix depends on, not an elapsed-time race. A `ctx.sleep`
  // hold would release on its own and let the read pass after the hold expired.
  const holdProbe = restate.workflow({
    name: "runnerBackendDeclinedHold",
    handlers: {
      run: async (ctx: restate.WorkflowContext) => ctx.promise<string>("release"),
    },
  });
  const newProbe = restate.service({
    name: "runnerBackendDeclinedNewProbe",
    handlers: { ping: async (_ctx: restate.Context) => "pong" },
  });

  let env: BinaryEnvironment;
  let ingressBaseUrl: string;
  let adminBaseUrl: string;
  let endpoint: http2.Http2Server;
  let changedHandler = createEndpointHandler({ services: [holdProbe, runnerBackend] });

  beforeAll(async () => {
    env = await startBinaryEnvironment({ services: [holdProbe, runnerBackend] });
    ingressBaseUrl = env.baseUrl();
    adminBaseUrl = env.adminAPIBaseUrl();

    endpoint = http2.createServer((request, response) => changedHandler(request, response));
    await new Promise<void>((resolve, reject) => {
      endpoint.once("error", reject);
      endpoint.listen(0, "127.0.0.1", resolve);
    });
    const address = endpoint.address();
    if (address === null || typeof address === "string") throw new Error("expected a TCP port");
    vi.stubEnv("RESTATE_ENDPOINT_PORT", String(address.port));
  }, 60_000);

  afterAll(async () => {
    if (env) await env.stop();
    if (endpoint) {
      await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    }
    vi.unstubAllEnvs();
  });

  it("answers a RunnerBackend read through the ingress while registration is declined-conflict", async () => {
    expect(await register({ adminBaseUrl })).toEqual({ outcome: "registered-no-force" });
    await callObject(ingressBaseUrl, "RunnerBackend", "fly-machines", "seed", {
      app: "proof-app",
      region: "proof-region",
    });

    const { host, port } = restateBindAddress();
    const oldUri = `http://${host}:${port}`;
    const key = randomUUID();
    const holdWhere = `target_service_name = '${holdProbe.name}' AND target_service_key = '${key}' AND target_handler_name = 'run'`;
    const inFlight = callWorkflow<string>(ingressBaseUrl, holdProbe.name, key, "run", {});
    void inFlight.catch(() => undefined);
    let heldId: string | null = null;
    try {
      // Observe the invocation at its durable-promise wait before registration is touched: no
      // timer can end it, so every later assertion runs while the hold is genuinely active.
      const held = await eventually(
        () => queryInvocations(adminBaseUrl, holdWhere),
        (rows) => rows.length === 1 && (rows[0].status === "running" || rows[0].status === "suspended"),
        { label: "the hold invocation to reach its durable-promise wait" },
      );
      heldId = String(held[0].id);
      expect(await queryNonCompletedInvocations(fetch, adminBaseUrl, oldUri)).toBeGreaterThan(0);

      changedHandler = createEndpointHandler({ services: [holdProbe, newProbe, runnerBackend] });
      expect((await register({ adminBaseUrl })).outcome).toBe("declined-conflict");

      await expect(
        callObject(ingressBaseUrl, "RunnerBackend", "fly-machines", "get", undefined),
      ).resolves.toEqual({ app: "proof-app", region: "proof-region" });

      // The read answered while the hold was still not completed — this is the shape of the
      // orchestrator's restart: an invocation wait that registration does not release.
      const afterRead = await queryInvocations(adminBaseUrl, `id = '${heldId}'`);
      expect(afterRead).toHaveLength(1);
      expect(afterRead[0].status).not.toBe("completed");
    } finally {
      if (heldId !== null) {
        await killInvocation(adminBaseUrl, heldId);
        await eventually(
          () => queryInvocations(adminBaseUrl, `id = '${heldId}'`),
          (rows) => rows.length === 1 && rows[0].status === "completed",
          { label: "the killed hold invocation to reach a terminal state" },
        );
      }
      await inFlight.catch(() => undefined);
    }
  }, 60_000);

  it("reads RunnerBackend state through the admin query while registration is declined-conflict", async () => {
    changedHandler = createEndpointHandler({ services: [holdProbe, runnerBackend] });
    expect(["registered-no-force", "registered-drained-force"]).toContain((await register({ adminBaseUrl })).outcome);
    await callObject(ingressBaseUrl, "RunnerBackend", "fly-machines", "seed", {
      app: "proof-app",
      region: "proof-region",
    });

    const { host, port } = restateBindAddress();
    const oldUri = `http://${host}:${port}`;
    const key = randomUUID();
    const holdWhere = `target_service_name = '${holdProbe.name}' AND target_service_key = '${key}' AND target_handler_name = 'run'`;
    const inFlight = callWorkflow<string>(ingressBaseUrl, holdProbe.name, key, "run", {});
    void inFlight.catch(() => undefined);
    let heldId: string | null = null;
    try {
      // Observe the invocation at its durable-promise wait before registration is touched: no
      // timer can end it, so every later assertion runs while the hold is genuinely active.
      const held = await eventually(
        () => queryInvocations(adminBaseUrl, holdWhere),
        (rows) => rows.length === 1 && (rows[0].status === "running" || rows[0].status === "suspended"),
        { label: "the hold invocation to reach its durable-promise wait" },
      );
      heldId = String(held[0].id);
      expect(await queryNonCompletedInvocations(fetch, adminBaseUrl, oldUri)).toBeGreaterThan(0);

      changedHandler = createEndpointHandler({ services: [holdProbe, newProbe, runnerBackend] });
      expect((await register({ adminBaseUrl })).outcome).toBe("declined-conflict");

      const before = await queryInvocations(adminBaseUrl, "target_service_name = 'RunnerBackend'");
      await expect(
        readFlyMachinesViaAdminQuery({ adminBaseUrl }),
      ).resolves.toEqual({ app: "proof-app", region: "proof-region" });

      expect(await queryInvocations(adminBaseUrl, "target_service_name = 'RunnerBackend'")).toHaveLength(before.length);

      // The read answered while the hold was still not completed — this is the shape of the
      // orchestrator's restart: an invocation wait that registration does not release.
      const afterRead = await queryInvocations(adminBaseUrl, `id = '${heldId}'`);
      expect(afterRead).toHaveLength(1);
      expect(afterRead[0].status).not.toBe("completed");
    } finally {
      if (heldId !== null) {
        await killInvocation(adminBaseUrl, heldId);
        await eventually(
          () => queryInvocations(adminBaseUrl, `id = '${heldId}'`),
          (rows) => rows.length === 1 && rows[0].status === "completed",
          { label: "the killed hold invocation to reach a terminal state" },
        );
      }
      await inFlight.catch(() => undefined);
    }
  }, 60_000);
});

// AII-2471: after a restart the process has a new endpoint at the same URI while a call from
// the old process is still open. When the services did not change, register() must answer
// `registered-no-force` and let the new process serve at once; when they changed, it must still
// decline. Both scenarios hold a call on a durable promise that nothing releases on a timer and
// kill it in `finally`, so the hold is real rather than an elapsed-time race.
describe("register() with an open call (AII-2471)", () => {
  const holdProbe = restate.workflow({
    name: "restartHoldProbe",
    handlers: { run: async (ctx: restate.WorkflowContext) => ctx.promise<string>("release") },
  });
  const echoProbe = restate.service({
    name: "restartEchoProbe",
    handlers: { ping: async (_ctx: restate.Context) => "pong" },
  });
  const extraProbe = restate.service({
    name: "restartExtraProbe",
    handlers: { ping: async (_ctx: restate.Context) => "pong" },
  });

  let env: BinaryEnvironment;
  let ingressBaseUrl: string;
  let adminBaseUrl: string;
  let endpoint: http2.Http2Server;
  let handler = createEndpointHandler({ services: [holdProbe, echoProbe] });

  beforeAll(async () => {
    env = await startBinaryEnvironment({ services: [holdProbe, echoProbe] });
    ingressBaseUrl = env.baseUrl();
    adminBaseUrl = env.adminAPIBaseUrl();

    endpoint = http2.createServer((request, response) => handler(request, response));
    await new Promise<void>((resolve, reject) => {
      endpoint.once("error", reject);
      endpoint.listen(0, "127.0.0.1", resolve);
    });
    const address = endpoint.address();
    if (address === null || typeof address === "string") throw new Error("expected a TCP port");
    vi.stubEnv("RESTATE_ENDPOINT_PORT", String(address.port));
  }, 60_000);

  afterAll(async () => {
    if (env) await env.stop();
    if (endpoint) {
      await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    }
    vi.unstubAllEnvs();
  });

  /** Opens the durable hold and resolves once it is parked, never on a timer. */
  async function holdOpen(): Promise<{ id: string; inFlight: Promise<string> }> {
    const key = randomUUID();
    const where = `target_service_name = '${holdProbe.name}' AND target_service_key = '${key}' AND target_handler_name = 'run'`;
    const inFlight = callWorkflow<string>(ingressBaseUrl, holdProbe.name, key, "run", {});
    void inFlight.catch(() => undefined);
    const held = await eventually(
      () => queryInvocations(adminBaseUrl, where),
      (rows) => rows.length === 1 && (rows[0].status === "running" || rows[0].status === "suspended"),
      { label: "the hold invocation to reach its durable-promise wait" },
    );
    return { id: String(held[0].id), inFlight };
  }

  async function closeHold(id: string, inFlight: Promise<string>): Promise<void> {
    await killInvocation(adminBaseUrl, id);
    await eventually(
      () => queryInvocations(adminBaseUrl, `id = '${id}'`),
      (rows) => rows.length === 1 && rows[0].status === "completed",
      { label: "the killed hold invocation to reach a terminal state" },
    );
    await inFlight.catch(() => undefined);
  }

  it("answers registered-no-force while an open call exists and the services are the same set in another order", async () => {
    handler = createEndpointHandler({ services: [holdProbe, echoProbe] });
    expect(await register({ adminBaseUrl })).toEqual({ outcome: "registered-no-force" });

    // The same services in another order. A duplicate-URI registration answers 200 without
    // reading the endpoint, so only the forced dry run can tell this from a changed set.
    handler = createEndpointHandler({ services: [echoProbe, holdProbe] });
    const { id, inFlight } = await holdOpen();
    try {
      expect(await register({ adminBaseUrl })).toEqual({ outcome: "registered-no-force", detail: "services unchanged" });

      // The new process serves at once: a fresh call is answered while the hold stays open.
      await expect(callService(ingressBaseUrl, echoProbe.name, "ping", {})).resolves.toBe("pong");
      const held = await queryInvocations(adminBaseUrl, `id = '${id}'`);
      expect(held).toHaveLength(1);
      expect(held[0].status).not.toBe("completed");
    } finally {
      await closeHold(id, inFlight);
    }
  }, 60_000);

  it("answers declined-conflict while an open call exists and the endpoint has one more service", async () => {
    handler = createEndpointHandler({ services: [echoProbe, holdProbe] });
    expect(["registered-no-force", "registered-drained-force"]).toContain((await register({ adminBaseUrl })).outcome);

    handler = createEndpointHandler({ services: [echoProbe, holdProbe, extraProbe] });
    const { id, inFlight } = await holdOpen();
    try {
      expect((await register({ adminBaseUrl })).outcome).toBe("declined-conflict");
      // The old deployment still serves the open call and answers new ones.
      await expect(callService(ingressBaseUrl, echoProbe.name, "ping", {})).resolves.toBe("pong");
      const held = await queryInvocations(adminBaseUrl, `id = '${id}'`);
      expect(held).toHaveLength(1);
      expect(held[0].status).not.toBe("completed");
    } finally {
      await closeHold(id, inFlight);
    }
  }, 60_000);
});

// Request identity (AII-976): spawns a real server given the private key, with the endpoint
// given the public one.
describe("request identity (AII-976)", () => {
  const echo = restate.service({
    name: "identityEcho",
    handlers: { ping: async (_ctx: restate.Context, input: { value: string }) => ({ echoed: input.value }) },
  });
  let env: BinaryEnvironment;
  beforeAll(async () => {
    env = await startBinaryEnvironment({ services: [echo], requestIdentity: true });
  }, 60_000);
  afterAll(async () => {
    if (env) await env.stop();
  });

  it("rejects an unsigned direct request to the endpoint, while an ingress call succeeds", async () => {
    expect(env.identityKey()).toMatch(/^publickeyv1_/);
    const client = http2.connect(`http://127.0.0.1:${env.endpointPort()}`);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = client.request({ ":method": "GET", ":path": "/discover", accept: "application/vnd.restate.endpointmanifest.v3+json" });
        req.on("response", (headers) => resolve(Number(headers[":status"])));
        req.on("error", reject);
        req.resume();
        req.end();
      });
      expect(status).toBe(401);
    } finally {
      client.close();
    }
    // The server signs its own calls: an ingress call reaches a handler through the endpoint.
    expect(await callService(env.baseUrl(), "identityEcho", "ping", { value: "x" })).toEqual({ echoed: "x" });
  });
});
