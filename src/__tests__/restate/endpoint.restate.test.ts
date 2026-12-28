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
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddonLoadResult } from "../../addon-loader.js";
import { addonDeploymentPath, contributingAddons, getAddonLoadResults, initAddonRecordTables, loadAndRecordAddons, serveAndRegisterAddons, type AddonEndpoints } from "../../addon-record.js";
import { createRestateEndpointHandler, restateServices, startRestateEndpoint, startRestateEndpoints, type MountedRestateEndpoints, type RestateService } from "../../restate/endpoint.js";
import { listDeploymentsUnder, queryNonCompletedInvocations, register, registerByForce, removeIdleDeployment, restateBindAddress } from "../../restate/admin-api.js";
import { addonTool, allowForceForAddonTools, buildAddonTool, createOrchestratorTools } from "../../restate/tools.js";
import { z } from "zod";
import { makeAddonManifest } from "../helpers/builders.js";
import { loadedAddon } from "../helpers/fixtures/addons.js";
import { callTool } from "../../restate/tools-client.js";
import { resetRestateStatus, setRestateStatus } from "../../restate/status.js";
import { systemCaller } from "../../mcp-identity.js";
import * as dedup from "../../dedup.js";
import { initSettingsTable } from "../../runner-mode.js";
import { readFlyMachinesViaAdminQuery } from "../../orchestrator-settings.js";
import { runnerBackend } from "../../restate/runner-backend.js";
import { startBinaryEnvironment, type BinaryEnvironment } from "./binary-environment.js";
import { callObject, callService, callWorkflow, cancelInvocationIfLive, eventually, killInvocation, queryInvocations, removeDeploymentsAt } from "./harness.js";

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

// ---- AII-2378: each test below starts its own endpoint server, registers what it needs at that server's address, and removes it
// in its own cleanup (docs/restate-testing.md), so no test reads another's deployments, even on a port the system gives out again.

/** The endpoint servers the running test started, each with its address and open HTTP/2 sessions, for that test's cleanup. */
const startedServers: Array<{ server: http2.Http2Server; address: string; sessions: Set<http2.ServerHttp2Session> }> = [];

/** Starts an endpoint server on a port of its own and points registration's address at that port, keeping the server for the test's cleanup. */
async function startOwn<Started>(start: () => Promise<Started>, serverOf: (started: Started) => http2.Http2Server): Promise<Started> {
  vi.stubEnv("RESTATE_ENDPOINT_PORT", "0");
  const started = await start();
  const server = serverOf(started);
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("expected the endpoint to bind a TCP port");
  // Registration builds its address from the port, which is known only once the server listens.
  vi.stubEnv("RESTATE_ENDPOINT_PORT", String(bound.port));
  const { host, port } = restateBindAddress();
  const sessions = new Set<http2.ServerHttp2Session>();
  server.on("session", (session) => {
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
  });
  startedServers.push({ server, address: `http://${host}:${port}`, sessions });
  return started;
}

/** A test's cleanup: removes every deployment at each server it started, then closes the server, whose HTTP/2 sessions Restate would otherwise keep open. */
async function cleanUpStartedServers(adminBaseUrl: string): Promise<void> {
  const results = await Promise.allSettled(startedServers.splice(0).map(async ({ server, address, sessions }) => {
    await removeDeploymentsAt(adminBaseUrl, address);
    for (const session of sessions) session.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }));
  vi.unstubAllEnvs();
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failures.length > 0) throw new AggregateError(failures.map((failure) => failure.reason), "endpoint cleanup failed");
}

// AII-2378: an add-on's services are a deployment of their own, served under a path on the main endpoint's server.
describe("a mounted endpoint beside the main one, against a real server 1.7.10 (AII-2378)", () => {
  const coreThing = restate.object({ name: "mountProbeCore", handlers: { get: async () => "core ok" } });
  const demoGate = restate.object({ name: "addonDemoGate", handlers: { get: async () => "demo ok" } });
  let env: BinaryEnvironment;

  /** The main endpoint with one add-on's mounted beside it, started in one phase. */
  const startWithDemo = () => startOwn(() => startRestateEndpoint([coreThing], undefined, {
    prefix: "/addons",
    handlers: new Map([["demo", createRestateEndpointHandler([demoGate])]]),
  }), (server) => server);

  beforeAll(async () => {
    env = await startBinaryEnvironment({ services: [probe] });
  }, 120_000);

  afterEach(async () => {
    await cleanUpStartedServers(env.adminAPIBaseUrl());
  });

  afterAll(async () => {
    await env?.stop();
  });

  it("registers the main endpoint and the mounted one as two deployments, each serving its own services", async () => {
    await startWithDemo();
    const adminBaseUrl = env.adminAPIBaseUrl();
    expect(await register({ adminBaseUrl })).toEqual({ outcome: "registered-no-force" });
    expect(await register({ adminBaseUrl, path: "/addons/demo" })).toEqual({ outcome: "registered-no-force" });

    expect(await callObject(env.baseUrl(), "mountProbeCore", "k1", "get", null)).toBe("core ok");
    expect(await callObject(env.baseUrl(), "addonDemoGate", "k1", "get", null)).toBe("demo ok");
    const { host, port } = restateBindAddress();
    const listed = await (await fetch(`${adminBaseUrl}/deployments`)).json() as { deployments: Array<{ uri?: string; services: Array<{ name: string }> }> };
    const ours = listed.deployments
      .filter((deployment) => deployment.uri?.startsWith(`http://${host}:${port}`))
      .map((deployment) => ({ uri: deployment.uri?.replace(/\/$/, ""), services: deployment.services.map((service) => service.name) }));
    expect(ours).toEqual(expect.arrayContaining([
      { uri: `http://${host}:${port}`, services: ["mountProbeCore"] },
      { uri: `http://${host}:${port}/addons/demo`, services: ["addonDemoGate"] },
    ]));
    expect(ours).toHaveLength(2);
  }, 60_000);

  it("refuses to register an address under the prefix that no mounted endpoint serves, so the main endpoint's services never move there", async () => {
    await startWithDemo();
    const adminBaseUrl = env.adminAPIBaseUrl();
    expect(await register({ adminBaseUrl })).toEqual({ outcome: "registered-no-force" });

    const refused = await register({ adminBaseUrl, path: "/addons/gone" });

    expect(refused.outcome).toBe("unreachable");
    expect(refused.detail).toMatch(/404/);
    expect(await callObject(env.baseUrl(), "mountProbeCore", "k1", "get", null)).toBe("core ok");
  }, 60_000);
});

// AII-2378: the server serves the add-ons' endpoints first and its main endpoint only once they have registered.
describe("an endpoint server started in two phases, against a real server 1.7.10 (AII-2378)", () => {
  const coreThing = restate.object({ name: "phasedProbeCore", handlers: { get: async () => "core ok" } });
  const demoGate = restate.object({ name: "addonPhasedGate", handlers: { get: async () => "demo ok" } });
  let env: BinaryEnvironment;

  /** The server started in two phases with one add-on's endpoint mounted, and the map it reads, which the test owns. */
  async function startPhased() {
    const handlers = new Map([["demo", createRestateEndpointHandler([demoGate])]]);
    const endpoints = await startOwn(() => startRestateEndpoints(undefined, { prefix: "/addons", handlers }), (started) => started.server);
    return { endpoints, handlers };
  }

  beforeAll(async () => {
    env = await startBinaryEnvironment({ services: [probe] });
  }, 120_000);

  afterEach(async () => {
    await cleanUpStartedServers(env.adminAPIBaseUrl());
  });

  afterAll(async () => {
    await env?.stop();
  });

  it("refuses the root until its main endpoint is served, registers an add-on meanwhile, and registers the root once served", async () => {
    const { endpoints } = await startPhased();
    const adminBaseUrl = env.adminAPIBaseUrl();
    const early = await register({ adminBaseUrl });
    expect(early.outcome).toBe("unreachable");
    expect(early.detail).toMatch(/503/);

    expect(await register({ adminBaseUrl, path: "/addons/demo" })).toEqual({ outcome: "registered-no-force" });
    endpoints.serveMain([coreThing]);
    expect(await register({ adminBaseUrl })).toEqual({ outcome: "registered-no-force" });

    expect(await callObject(env.baseUrl(), "phasedProbeCore", "k1", "get", null)).toBe("core ok");
    expect(await callObject(env.baseUrl(), "addonPhasedGate", "k1", "get", null)).toBe("demo ok");
  }, 60_000);

  it("stops serving an add-on whose endpoint is withdrawn from the map, so its address can no longer be registered", async () => {
    const { handlers } = await startPhased();
    handlers.delete("demo");

    const refused = await register({ adminBaseUrl: env.adminAPIBaseUrl(), path: "/addons/demo" });

    expect(refused.outcome).toBe("unreachable");
    expect(refused.detail).toMatch(/404/);
  }, 60_000);
});

// AII-2378: boot's own path, the add-on record serving and registering each contributing add-on through the real admin API,
// holds the add-ons' promises where boot keeps them, not where a failure is reported.
describe("add-on deployments at boot, against a real server 1.7.10 (AII-2378)", () => {
  const coreThing = restate.object({ name: "bootProbeCore", handlers: { get: async () => "core ok" } });
  let env: BinaryEnvironment;
  let adminBaseUrl: string;

  /** A loaded add-on whose one object answers with the add-on's name, built into its endpoint handler as startup's loader builds it. */
  function addon(name: string, options: { refusedAtRegistration?: boolean } = {}): Extract<AddonLoadResult, { state: "loaded" }> {
    const get = options.refusedAtRegistration
      // The SDK builds a negative timeout, and Restate refuses it at registration (the AII-2378 probes).
      ? restate.handlers.object.shared({ inactivityTimeout: -1 }, async () => `${name} ok`)
      : async () => `${name} ok`;
    const gate = restate.object({ name: gateOf(name), handlers: { get } });
    return loadedAddon(makeAddonManifest({ name, services: [gate] }), { buildEndpointHandler: (services) => createRestateEndpointHandler(services as RestateService[]) });
  }

  /** The add-on's one object, named as the loader's naming rule asks. */
  function gateOf(name: string): string {
    return `addon${name[0].toUpperCase()}${name.slice(1)}Gate`;
  }

  /**
   * Records the add-ons and runs boot's serving and registration with the real admin API, then serves the main endpoint and registers it.
   * Returns once the cleanup of leftover deployments boot starts in the background has listed them and settled each removal, so none of its work outlives the test.
   */
  async function boot(results: AddonLoadResult[], options: { boundMs?: number; restartOf?: Booted } = {}): Promise<Booted> {
    await loadAndRecordAddons({ load: async () => results });
    let listing: Promise<unknown> = Promise.resolve();
    const removals: Promise<unknown>[] = [];
    let mounted: AddonEndpoints | undefined;
    const endpoints = await serveAndRegisterAddons({
      start: async (addonEndpoints) => {
        mounted = addonEndpoints;
        if (options.restartOf === undefined) {
          return startOwn(() => startRestateEndpoints(undefined, addonEndpoints as MountedRestateEndpoints), (started) => started.server);
        }
        // A restart serves the new add-on endpoints at the same address. The first boot's server stays up and takes them into the map
        // it reads on every request, since releasing its port and taking it again could hand the port to another test.
        const served = options.restartOf.mounted.handlers as Map<string, unknown>;
        served.clear();
        for (const [id, handler] of addonEndpoints.handlers) served.set(id, handler);
        return options.restartOf.endpoints;
      },
      register: (path) => register({ adminBaseUrl, path }),
      registerByForce: (path) => registerByForce({ adminBaseUrl, path }),
      boundMs: options.boundMs ?? 300_000,
      deploymentsUnder: (prefix) => {
        const listed = listDeploymentsUnder(prefix, { adminBaseUrl });
        listing = listed;
        return listed;
      },
      removeIfIdle: (deployment) => {
        const removal = removeIdleDeployment(deployment, { adminBaseUrl });
        removals.push(removal);
        return removal;
      },
    });
    endpoints.serveMain([coreThing]);
    // A first boot registers the core anew. A restart registers it again at the same address with nothing open, so by force.
    expect(await register({ adminBaseUrl })).toEqual({ outcome: options.restartOf === undefined ? "registered-no-force" : "registered-drained-force" });
    // The cleanup starts each removal as soon as its listing answers, before this await resumes.
    await listing;
    await Promise.allSettled(removals);
    if (mounted === undefined) throw new Error("boot started no endpoint server");
    return { endpoints, mounted: options.restartOf?.mounted ?? mounted };
  }

  /** What a boot left serving: the endpoint server, and the add-on endpoints it reads on every request. */
  interface Booted {
    endpoints: Awaited<ReturnType<typeof startRestateEndpoints>>;
    mounted: AddonEndpoints;
  }

  beforeAll(async () => {
    initAddonRecordTables();
    // The variant every other scenario file runs (VARIANTS in harness.ts), whose zero inactivity timeout suspends a waiting call at once.
    env = await startBinaryEnvironment({ services: [probe], variant: "strict" });
    adminBaseUrl = env.adminAPIBaseUrl();
  }, 120_000);

  afterEach(async () => {
    await cleanUpStartedServers(adminBaseUrl);
    await loadAndRecordAddons({ load: async () => [] });
    dedup.getDb().exec("DELETE FROM addons; DELETE FROM addons_owned;");
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await env?.stop();
  });

  it("registers a dozen add-ons beside the core, each as a deployment of its own at /addons/<id>, and each answers from it", async () => {
    const addons = Array.from({ length: 12 }, (_, index) => addon(`scale${index + 1}`));

    await boot(addons);

    expect((await listDeploymentsUnder("/addons", { adminBaseUrl })).map(({ path }) => path).sort())
      .toEqual(addons.map((result) => addonDeploymentPath(result.manifest.id)).sort());
    for (const result of addons) expect(await callObject(env.baseUrl(), gateOf(result.name), "k1", "get", null)).toBe(`${result.name} ok`);
    expect(await callObject(env.baseUrl(), "bootProbeCore", "k1", "get", null)).toBe("core ok");
  }, 120_000);

  it("fails an add-on Restate refuses alone: its result is replaced and its endpoint withdrawn, while the core and the add-on beside it still answer", async () => {
    const healthy = addon("healthy");
    const refused = addon("refused", { refusedAtRegistration: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await boot([refused, healthy]);

    expect(getAddonLoadResults()).toContainEqual(expect.objectContaining({ name: "refused", state: "failed", code: "invalid-manifest" }));
    expect(contributingAddons()).toEqual([healthy]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[addons\] refused failed to load \(invalid-manifest\): its services could not be registered as a Restate deployment \(/));
    expect((await register({ adminBaseUrl, path: addonDeploymentPath(refused.manifest.id) })).detail).toMatch(/404/);
    expect((await listDeploymentsUnder("/addons", { adminBaseUrl })).map(({ path }) => path)).toEqual([addonDeploymentPath(healthy.manifest.id)]);
    expect(await callObject(env.baseUrl(), "addonHealthyGate", "k1", "get", null)).toBe("healthy ok");
    expect(await callObject(env.baseUrl(), "bootProbeCore", "k1", "get", null)).toBe("core ok");
  }, 120_000);

  it("registers an add-on whose own drain declines by force at its bound, parking the call to a handler it removed, which resumes once the handler returns", async () => {
    const id = randomUUID();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    /** The add-on at one id, in a version with the handler that waits on an awakeable, or one without it. */
    const drain = (withWait: boolean) => {
      const handlers = {
        get: async () => (withWait ? "drain with wait" : "drain without wait"),
        awakeableId: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext) => ctx.get<string>("awakeable")),
        ...(withWait ? {
          wait: async (ctx: restate.ObjectContext) => {
            const awakeable = ctx.awakeable<string>();
            ctx.set("awakeable", awakeable.id);
            return awakeable.promise;
          },
        } : {}),
      };
      return loadedAddon(makeAddonManifest({ id, name: "drain", services: [restate.object({ name: "addonDrainGate", handlers })] }), { buildEndpointHandler: (services) => createRestateEndpointHandler(services as RestateService[]) });
    };
    const forced = () => eventually(() => warn.mock.calls.flat().join("\n"), (logged) => logged.includes("[addons] drain's deployment registered by force"), { label: "drain's deployment to register by force" });

    const first = await boot([drain(true)]);
    const sent = await fetch(`${env.baseUrl()}/addonDrainGate/k1/wait/send`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
    const { invocationId } = await sent.json() as { invocationId: string };
    const statusOf = async () => (await queryInvocations(adminBaseUrl, `id = '${invocationId}'`))[0]?.status;
    try {
      await eventually(statusOf, (status) => status === "suspended", { label: "the call to wait to suspend" });

      // The next version drops `wait`, so its registration declines while the call is open, then registers by force at the bound.
      await boot([drain(false)], { restartOf: first, boundMs: 1_000 });
      await forced();
      // Another key, since `get` is exclusive and would queue behind the parked call on `k1`.
      expect(await callObject(env.baseUrl(), "addonDrainGate", "k2", "get", null)).toBe("drain without wait");
      expect(await statusOf()).toBe("suspended");

      // `wait` comes back: the next registration declines on the parked call as well, and registers by force at the bound again.
      warn.mockClear();
      await boot([drain(true)], { restartOf: first, boundMs: 1_000 });
      await forced();
      const awakeable = await callObject<string>(env.baseUrl(), "addonDrainGate", "k1", "awakeableId", null);
      await fetch(`${env.baseUrl()}/restate/awakeables/${awakeable}/resolve`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify("back") });

      await eventually(statusOf, (status) => status === "completed", { label: "the parked call to complete" });
      const [completed] = await queryInvocations(adminBaseUrl, `id = '${invocationId}'`);
      expect(completed.completion_result).toBe("success");
    } finally {
      if (await statusOf() !== "completed") await killInvocation(adminBaseUrl, invocationId);
    }
  }, 120_000);

  it("registers the core by force with a call open on it when only an add-on's tools changed, which the call survives, and declines without that rule", async () => {
    const addonId = randomUUID();
    /** The tool service startup builds, with the add-on's one tool in the version given. */
    const toolsWith = (version: string) => createOrchestratorTools([loadedAddon(makeAddonManifest({ id: addonId, name: "demo", tools: {
      demo_status: addonTool({ description: `demo status, ${version}`, input: z.object({}), role: "user", operation: "read" }, async () => ({ content: [{ type: "text", text: version }] })),
    } }), { buildAddonTool })]);
    const waiterHandlers = {
      wait: async (ctx: restate.ObjectContext) => {
        const awakeable = ctx.awakeable<string>();
        ctx.set("awakeable", awakeable.id);
        return awakeable.promise;
      },
      awakeableId: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext) => ctx.get<string>("awakeable")),
    };
    const coreWaiter = restate.object({ name: "bootCoreWaiter", handlers: waiterHandlers });
    const endpoints = await startOwn(() => startRestateEndpoints(undefined, { prefix: "/addons", handlers: new Map() }), (started) => started.server);
    endpoints.serveMain([toolsWith("first"), coreWaiter]);
    expect(await register({ adminBaseUrl, allowForce: allowForceForAddonTools })).toEqual({ outcome: "registered-no-force" });
    const sent = await fetch(`${env.baseUrl()}/bootCoreWaiter/k1/wait/send`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
    const { invocationId } = await sent.json() as { invocationId: string };
    const statusOf = async () => (await queryInvocations(adminBaseUrl, `id = '${invocationId}'`))[0]?.status;
    try {
      await eventually(statusOf, (status) => status === "suspended", { label: "the core's call to suspend" });

      // A restart at the same address whose only change is the add-on's tool.
      endpoints.serveMain([toolsWith("second"), coreWaiter]);
      expect((await register({ adminBaseUrl })).outcome).toBe("declined-conflict");
      expect(await register({ adminBaseUrl, allowForce: allowForceForAddonTools })).toEqual({ outcome: "registered-allowed-force", detail: "only add-on tools changed" });

      // A restart that also changes a built-in service still waits for the open call, the rule or not.
      endpoints.serveMain([toolsWith("third"), restate.object({ name: "bootCoreWaiter", handlers: { ...waiterHandlers, ping: async () => "pong" } })]);
      expect((await register({ adminBaseUrl, allowForce: allowForceForAddonTools })).outcome).toBe("declined-conflict");

      const awakeable = await callObject<string>(env.baseUrl(), "bootCoreWaiter", "k1", "awakeableId", null);
      await fetch(`${env.baseUrl()}/restate/awakeables/${awakeable}/resolve`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify("done") });
      await eventually(statusOf, (status) => status === "completed", { label: "the core's call to complete" });
      const [completed] = await queryInvocations(adminBaseUrl, `id = '${invocationId}'`);
      expect(completed.completion_result).toBe("success");
    } finally {
      if (await statusOf() !== "completed") await killInvocation(adminBaseUrl, invocationId);
    }
  }, 120_000);

  it("removes at the next boot the deployment of an add-on that no longer loads, keeps and names one with a call open on it, and registers the add-on that stays again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stays = addon("stays");
    const goes = addon("goes");
    const busy = loadedAddon(makeAddonManifest({ name: "busy", services: [restate.object({ name: "addonBusyGate", handlers: {
      wait: async (ctx: restate.ObjectContext) => ctx.awakeable<string>().promise,
    } })] }), { buildEndpointHandler: (services) => createRestateEndpointHandler(services as RestateService[]) });
    const first = await boot([stays, goes, busy]);
    const sent = await fetch(`${env.baseUrl()}/addonBusyGate/k1/wait/send`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
    const { invocationId } = await sent.json() as { invocationId: string };
    try {
      await eventually(async () => (await queryInvocations(adminBaseUrl, `id = '${invocationId}'`))[0]?.status, (status) => status === "suspended", { label: "busy's call to suspend" });
      warn.mockClear();

      // The next boot loads only the add-on that stays, as when the other two folders leave the image.
      await boot([stays], { restartOf: first });

      expect((await listDeploymentsUnder("/addons", { adminBaseUrl })).map(({ path }) => path).sort())
        .toEqual([addonDeploymentPath(stays.manifest.id), addonDeploymentPath(busy.manifest.id)].sort());
      // The SDK warns too, building this test's main endpoint without identity keys.
      expect(warn.mock.calls.flat().filter((line) => String(line).startsWith("[addons]")).sort()).toEqual([
        `[addons] kept busy (${busy.manifest.id})'s leftover deployment, since 1 invocation(s) are still open on it. An admin can kill them, and the next boot removes it once none are`,
        `[addons] removed goes (${goes.manifest.id})'s leftover deployment, since no add-on is served at it now and no invocation is open on it`,
      ]);
      expect(await callObject(env.baseUrl(), gateOf("stays"), "k1", "get", null)).toBe("stays ok");
    } finally {
      await killInvocation(adminBaseUrl, invocationId);
    }
  }, 120_000);

  it("keeps at the next boot the deployment of an add-on that no longer loads while a delayed send to it waits, which would fail with no deployment to run on", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const later = addon("later");
    const first = await boot([later]);
    const sent = await fetch(`${env.baseUrl()}/${gateOf("later")}/k1/get/send?delay=600s`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
    const { invocationId } = await sent.json() as { invocationId: string };
    try {
      await eventually(async () => (await queryInvocations(adminBaseUrl, `id = '${invocationId}'`))[0]?.status, (status) => status === "scheduled", { label: "the delayed send to be scheduled" });
      warn.mockClear();

      // The next boot loads no add-on, as when the folder leaves the image.
      await boot([], { restartOf: first });

      expect((await listDeploymentsUnder("/addons", { adminBaseUrl })).map(({ path }) => path)).toEqual([addonDeploymentPath(later.manifest.id)]);
      expect(warn.mock.calls.flat().filter((line) => String(line).startsWith("[addons]"))).toEqual([
        `[addons] kept later (${later.manifest.id})'s leftover deployment, since 1 invocation(s) are still open on it. An admin can kill them, and the next boot removes it once none are`,
      ]);
    } finally {
      await cancelInvocationIfLive(adminBaseUrl, invocationId);
    }
  }, 120_000);
});
