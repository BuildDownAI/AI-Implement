import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as restate from "@restatedev/restate-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRestateEndpointHandler, resolveIdentityKeys, restateServices, routeRestateRequest } from "../restate/endpoint.js";
import { canonicalManifest, changedManifestEntries, listDeploymentsUnder, restateBindAddress, register, registerByForce, queryNonCompletedInvocations, removeIdleDeployment } from "../restate/admin-api.js";
import { createProductionReviewFixServices } from "../restate/review-fix-production.js";
import { makeRegistry } from "./helpers/builders.js";
import { fakeFetch, hangUntilAborted, type Reply } from "./helpers/fake-fetch.js";
import { testDir } from "./helpers/test-dir.js";

/** A request identity public key in the SDK's format, so a build validates signatures and logs no unsigned warning. */
const TEST_IDENTITY_KEY = "publickeyv1_7zRnddcNVsSaCEDgDRvNZGk5JwnQmuWaWvCgjGUFNAWN";

// AII-727: a static pin, unit-tier only. Dropping either service from restateServices()
// passes every other test in this file (they all fake the admin API), and a real container
// only catches it in endpoint.restate.test.ts — this is the fast, no-Docker half of that
// same regression.
describe("restateServices", () => {
  it("names exactly KeyBinding, Operator, orchestratorTools, RunnerBackend, ChatGptPlanAccount, AccessBinding, ModelPrices, SetupChecks, DiskSpace, ModelAbTest and ModelSettings", () => {
    expect(restateServices().map((service) => service.name)).toEqual(["KeyBinding", "Operator", "orchestratorTools", "RunnerBackend", "ChatGptPlanAccount", "AccessBinding", "ModelPrices", "SetupChecks", "DiskSpace", "ModelAbTest", "ModelSettings"]);
  });

  it("puts the tool service it is given in the static one's place, so only one orchestratorTools is registered", () => {
    const tools = restate.service({ name: "orchestratorTools", handlers: {} });
    const services = restateServices(tools);
    expect(services.map((service) => service.name)).toEqual(restateServices().map((service) => service.name));
    expect(services.filter((service) => service.name === "orchestratorTools")).toEqual([tools]);
    expect(services[2]).toBe(tools);
  });
});

describe("createRestateEndpointHandler", () => {
  const gate = (name: string) => restate.object({ name, handlers: { get: async () => "open" } });

  it("refuses two services with one name, naming it, where the SDK would keep the last and drop the other unseen", () => {
    expect(() => createRestateEndpointHandler([gate("addonDemoGate"), gate("addonDemoRecord"), gate("addonDemoGate")]))
      .toThrow("two services are named addonDemoGate, and an endpoint serves one service per name");
  });

  it("builds services whose names are all different, the core's own list included", () => {
    expect(createRestateEndpointHandler([gate("addonDemoGate"), gate("addonDemoRecord")], [TEST_IDENTITY_KEY])).toEqual(expect.any(Function));
    expect(createRestateEndpointHandler(restateServices(), [TEST_IDENTITY_KEY])).toEqual(expect.any(Function));
  });
});

describe("routeRestateRequest", () => {
  const gate = (name: string) => restate.object({ name, handlers: { get: async () => "open" } });
  const demo = createRestateEndpointHandler([gate("addonDemoGate")], [TEST_IDENTITY_KEY]);
  const mounted = () => ({ prefix: "/addons", handlers: new Map([["demo", demo]]) });

  it("sends every path to the main endpoint when nothing is mounted", () => {
    for (const path of ["/discover", "/invoke/CoreThing/get", "/addons/demo/discover"]) {
      expect(routeRestateRequest(path), path).toBe("main");
    }
  });

  it("sends a path under a mounted key to that endpoint, and the main endpoint's own paths to it", () => {
    expect(routeRestateRequest("/addons/demo/discover", mounted())).toBe(demo);
    expect(routeRestateRequest("/addons/demo/invoke/addonDemoGate/get", mounted())).toBe(demo);
    expect(routeRestateRequest("/addons/demo?probe=1", mounted())).toBe(demo);
    expect(routeRestateRequest("/discover", mounted())).toBe("main");
    expect(routeRestateRequest("/invoke/CoreThing/get", mounted())).toBe("main");
  });

  it("calls a path under the prefix that no key claims unclaimed, so the main endpoint never answers at a mounted address", () => {
    for (const path of ["/addons/gone/discover", "/addons/gone/invoke/addonGoneGate/get", "/addons/", "/addons//discover"]) {
      expect(routeRestateRequest(path, mounted()), path).toBe("unclaimed");
    }
  });

  it("reads the handlers on every request, so a key deleted from the map is unclaimed from then on", () => {
    const endpoints = mounted();
    expect(routeRestateRequest("/addons/demo/discover", endpoints)).toBe(demo);
    endpoints.handlers.delete("demo");
    expect(routeRestateRequest("/addons/demo/discover", endpoints)).toBe("unclaimed");
  });

  it("reads the prefix as a whole path segment, so a path that only begins with its letters reaches the main endpoint", () => {
    expect(routeRestateRequest("/addonsdemo/discover", mounted())).toBe("main");
    expect(routeRestateRequest("/addons", mounted())).toBe("main");
  });
});

// A service module can be the first module a process loads, since none reaches endpoint.ts,
// which imports every service. Under real Node a cycle back to it would throw, and vitest's
// transform hides that, so each module is loaded first in a Node process of its own.
describe("a service module loaded first under Node", () => {
  const workspaceRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

  it.each(["src/restate/tools.ts", "src/restate/setup-checks.ts"])("%s loads before anything else has", (modulePath) => {
    // tsx keeps its cache under the OS temp directory, so the child's goes to this test's.
    // Node loads tsx itself rather than through tsx's command, which opens a socket under that
    // directory, and a socket path this deep can pass the system's length limit.
    const childTmp = testDir("tsx-tmp");
    const script = `import(${JSON.stringify(`./${modulePath}`)}).then(() => process.exit(0), (error) => { console.error(String(error)); process.exit(1); })`;
    const result = spawnSync(process.execPath, ["--import", "tsx", "-e", script], {
      cwd: workspaceRoot,
      env: { ...process.env, TMPDIR: childTmp, TEMP: childTmp, TMP: childTmp },
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = (result.stderr?.toString() ?? "") + (result.stdout?.toString() ?? "");
    expect(output).not.toMatch(/before initialization/);
    expect(result.status).toBe(0);
  });
});

describe("production review-fix services", () => {
  it("composes both durable services beside the operator and tool endpoint", () => {
    const services = createProductionReviewFixServices({ githubAppId: "test", githubAppPrivateKey: "test",
      runnerCallbackBaseUrl: null, runnerTokenSecret: null, sessionImage: "ghcr.io/x/runner:latest", runnerImageExplicit: false },
      makeRegistry());
    expect([...restateServices(), ...services].map((service) => service.name)).toEqual([
      "KeyBinding", "Operator", "orchestratorTools", "RunnerBackend", "ChatGptPlanAccount", "AccessBinding", "ModelPrices", "SetupChecks", "DiskSpace", "ModelAbTest", "ModelSettings", "ReviewFixPR", "ReviewFixAttempt",
    ]);
  });
});

describe("restateBindAddress", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to loopback host and port 9080 when unset", () => {
    vi.stubEnv("RESTATE_ENDPOINT_HOST", "");
    vi.stubEnv("RESTATE_ENDPOINT_PORT", "");
    expect(restateBindAddress()).toEqual({ host: "127.0.0.1", port: 9080 });
  });

  it("honors an explicit host and port", () => {
    vi.stubEnv("RESTATE_ENDPOINT_HOST", "0.0.0.0");
    vi.stubEnv("RESTATE_ENDPOINT_PORT", "9999");
    expect(restateBindAddress()).toEqual({ host: "0.0.0.0", port: 9999 });
  });

  it("honors an explicit port of 0 (let the OS pick a free port)", () => {
    vi.stubEnv("RESTATE_ENDPOINT_PORT", "0");
    expect(restateBindAddress().port).toBe(0);
  });

  it("falls back to the default port for a non-numeric override", () => {
    vi.stubEnv("RESTATE_ENDPOINT_PORT", "abc");
    expect(restateBindAddress().port).toBe(9080);
  });
});

// ---------------------------------------------------------------------------
// register()
// ---------------------------------------------------------------------------

const META0004: Reply = { status: 409, json: { restate_code: "META0004", message: "conflict" } };

/** The admin API's deployments endpoint, answering each registration call in order. */
function deployments(...replies: Reply[]) {
  return fakeFetch({ "POST /deployments": replies });
}

// ---------------------------------------------------------------------------
// Deployment manifests, in the shape restate-server 1.7.10 answers a registration with
// (probed 2026-12-16): `revision` sits on each service, and the dry run answers the next
// revision while every list and key can come back in another order.
// ---------------------------------------------------------------------------

interface ManifestService {
  name: string;
  handlers: string[];
  revision?: number;
  journal_retention?: string;
}

function manifest(services: ManifestService[]) {
  return {
    id: "dp_1",
    services: services.map((service) => ({
      name: service.name,
      ty: "Service",
      handlers: service.handlers.map((name) => ({ name, public: true })),
      deployment_id: "dp_1",
      revision: service.revision ?? 1,
      journal_retention: service.journal_retention ?? "1d",
      public: true,
    })),
    min_protocol_version: 5,
    max_protocol_version: 7,
    sdk_version: "restate-sdk-typescript/1.17.1",
  };
}

/** What the duplicate-URI 200 answers: the manifest Restate already knows. */
const KNOWN_MANIFEST = manifest([
  { name: "alphaProbe", handlers: ["two", "ping"] },
  { name: "betaProbe", handlers: ["ping"] },
]);

/** The same services re-read by the dry run: keys and lists in another order, next revision. */
const UNCHANGED_DRY_RUN = {
  services: [
    { journal_retention: "1d", revision: 2, public: true, deployment_id: "dp_1", handlers: [{ public: true, name: "ping" }], ty: "Service", name: "betaProbe" },
    { ty: "Service", name: "alphaProbe", handlers: [{ name: "ping", public: true }, { public: true, name: "two" }], revision: 2, deployment_id: "dp_1", journal_retention: "1d", public: true },
  ],
  sdk_version: "restate-sdk-typescript/1.17.1",
  max_protocol_version: 7,
  min_protocol_version: 5,
  id: "dp_1",
};

/**
 * vitest's fake timers do not intercept Node's AbortSignal.timeout — verified empirically,
 * it schedules through an internal timer rather than the patchable global setTimeout — so
 * this bounds the wait by stubbing AbortSignal.timeout's own implementation instead of the
 * clock. Asserts the exact ms value production code passes, then fires the abort on the next
 * microtask so the test does not block on real wall-clock time.
 */
function stubAbortTimeout(expectedMs: number): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    expect(ms).toBe(expectedMs);
    const controller = new AbortController();
    queueMicrotask(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
    return controller.signal;
  });
}

describe("register", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("posts the endpoint URI to POST /deployments without force", async () => {
    const fake = deployments({ status: 201, json: { id: "dp_1" } });
    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
    });

    expect(fake.calls).toHaveLength(1);
    const [call] = fake.calls;
    expect(call.url.href).toBe("http://127.0.0.1:9070/deployments");
    expect(call.method).toBe("POST");
    expect(JSON.parse(call.body)).toEqual({ uri: "http://127.0.0.1:9080" });
    expect(result).toEqual({ outcome: "registered-no-force" });
  });

  it("registers a mounted endpoint at its path, and asks the drain count and the forced retry about that address alone", async () => {
    const fake = deployments({ json: { id: "dp_addon" } }, { json: { id: "dp_addon" } });
    const counted: string[] = [];
    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
      path: "/addons/2f1c9a3e-8b7d-4e21-9c0a-5d6e7f8a9b0c",
      queryNonCompletedInvocations: async (_fetch, _admin, uri) => {
        counted.push(uri);
        return 0;
      },
    });

    const address = "http://127.0.0.1:9080/addons/2f1c9a3e-8b7d-4e21-9c0a-5d6e7f8a9b0c";
    expect(fake.calls.map((call) => JSON.parse(call.body))).toEqual([{ uri: address }, { uri: address, force: true }]);
    expect(counted).toEqual([address]);
    expect(result).toEqual({ outcome: "registered-drained-force" });
  });

  it("an existing URI (200) is re-discovered with force after a zero drain count", async () => {
    const fake = deployments({ json: { id: "dp_1" } }, { json: { id: "dp_1" } });
    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
      queryNonCompletedInvocations: async () => 0,
    });

    expect(fake.calls).toHaveLength(2);
    expect(JSON.parse(fake.calls[1].body)).toEqual({ uri: "http://127.0.0.1:9080", force: true });
    expect(result).toEqual({ outcome: "registered-drained-force" });
  });

  // AII-2471: an active call alone no longer declines — the dry run now also runs, and a
  // changed service set is what declines.
  describe("the caller's rule for a change that may force (AII-2378)", () => {
    const CHANGED_DRY_RUN = manifest([{ name: "alphaProbe", handlers: ["two", "ping", "three"] }, { name: "betaProbe", handlers: ["ping"] }]);

    it("registers by force with calls open when the rule gives a reason, and hands the rule the manifest Restate knows and the one it re-read", async () => {
      const fake = deployments({ json: KNOWN_MANIFEST }, { json: CHANGED_DRY_RUN }, { json: { id: "dp_1" } });
      const allowForce = vi.fn((_known: Record<string, unknown>, _candidate: Record<string, unknown>) => "only add-on tools changed");
      const log = vi.spyOn(console, "error").mockImplementation(() => {});

      const result = await register({ adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: fake.fetch, queryNonCompletedInvocations: async () => 2, allowForce });

      expect(allowForce.mock.calls).toEqual([[KNOWN_MANIFEST, CHANGED_DRY_RUN]]);
      expect(fake.calls.map((call) => JSON.parse(call.body))).toEqual([
        { uri: "http://127.0.0.1:9080" },
        { uri: "http://127.0.0.1:9080", force: true, dry_run: true },
        { uri: "http://127.0.0.1:9080", force: true },
      ]);
      expect(result).toEqual({ outcome: "registered-allowed-force", detail: "only add-on tools changed" });
      expect(log.mock.calls.at(-1)).toEqual(["[restate] endpoint registered at http://127.0.0.1:9080 by force with 2 non-completed invocation(s), since only add-on tools changed (HTTP 200)"]);
    });

    it("declines as before when the rule gives no reason", async () => {
      const fake = deployments({ json: KNOWN_MANIFEST }, { json: CHANGED_DRY_RUN });
      vi.spyOn(console, "error").mockImplementation(() => {});

      const result = await register({ adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: fake.fetch, queryNonCompletedInvocations: async () => 1, allowForce: () => undefined });

      expect(fake.calls).toHaveLength(2);
      expect(result).toEqual({ outcome: "declined-conflict", detail: "1 non-completed invocation(s)" });
    });

    it("asks the rule only about a changed manifest with calls open: not when the services are unchanged, nor when nothing is open", async () => {
      const allowForce = vi.fn(() => "only add-on tools changed");
      vi.spyOn(console, "error").mockImplementation(() => {});

      const unchanged = await register({ adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: deployments({ json: KNOWN_MANIFEST }, { json: UNCHANGED_DRY_RUN }).fetch, queryNonCompletedInvocations: async () => 1, allowForce });
      const drained = await register({ adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: deployments({ json: KNOWN_MANIFEST }, { json: { id: "dp_1" } }).fetch, queryNonCompletedInvocations: async () => 0, allowForce });

      expect(unchanged).toEqual({ outcome: "registered-no-force", detail: "services unchanged" });
      expect(drained).toEqual({ outcome: "registered-drained-force" });
      expect(allowForce).not.toHaveBeenCalled();
    });

    it("answers unreachable with Restate's message when the allowed force is refused, logged with the address as registerByForce's refusal is", async () => {
      const fake = deployments({ json: KNOWN_MANIFEST }, { json: CHANGED_DRY_RUN }, { status: 500, json: { message: "[META0006] the deployment could not be updated" } });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      const result = await register({ adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: fake.fetch, queryNonCompletedInvocations: async () => 1, allowForce: () => "only add-on tools changed" });

      expect(result).toEqual({ outcome: "unreachable", detail: "[META0006] the deployment could not be updated" });
      expect(error.mock.calls).toEqual([["[restate] forced endpoint registration at http://127.0.0.1:9080 failed: [META0006] the deployment could not be updated"]]);
    });
  });

  it("an existing URI (200) with active work declines force", async () => {
    const fake = deployments(
      { json: KNOWN_MANIFEST },
      { json: manifest([{ name: "alphaProbe", handlers: ["two", "ping", "three"] }, { name: "betaProbe", handlers: ["ping"] }]) },
    );
    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
      queryNonCompletedInvocations: async () => 1,
    });

    expect(fake.calls).toHaveLength(2);
    expect(JSON.parse(fake.calls[1].body)).toEqual({ uri: "http://127.0.0.1:9080", force: true, dry_run: true });
    expect(result.outcome).toBe("declined-conflict");
  });

  it.each([
    ["a nonzero count", 2, "2 non-completed invocation(s)"],
    ["an unknown count", null, "an unknown number of non-completed invocations"],
  ] as const)(
    "an existing URI (200) with %s and the same services in another order registers without forcing",
    async (_label, count, openCalls) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const fake = deployments({ json: KNOWN_MANIFEST }, { json: UNCHANGED_DRY_RUN });
      const result = await register({
        adminBaseUrl: "http://127.0.0.1:9070",
        fetchImpl: fake.fetch,
        queryNonCompletedInvocations: async () => count,
      });

      expect(result).toEqual({ outcome: "registered-no-force", detail: "services unchanged" });
      expect(fake.calls).toHaveLength(2);
      // The probe is the same request with both flags, and it is never a real registration.
      expect(JSON.parse(fake.calls[1].body)).toEqual({ uri: "http://127.0.0.1:9080", force: true, dry_run: true });
      // One log line naming the address and the open calls.
      expect(errors).toHaveBeenCalledTimes(1);
      const line = String(errors.mock.calls[0][0]);
      expect(line).toContain("http://127.0.0.1:9080");
      expect(line).toContain(openCalls);
    },
  );

  it("an existing URI (200) with a still-unknown count from a failed query also probes for unchanged services", async () => {
    const fake = deployments({ json: KNOWN_MANIFEST }, { json: UNCHANGED_DRY_RUN });
    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
      queryNonCompletedInvocations: async () => {
        throw new Error("admin API query failed: HTTP 503");
      },
    });

    expect(result).toEqual({ outcome: "registered-no-force", detail: "services unchanged" });
    expect(JSON.parse(fake.calls[1].body)).toMatchObject({ force: true, dry_run: true });
  });

  it.each([
    ["a changed handler", { json: manifest([{ name: "alphaProbe", handlers: ["two", "ping", "three"] }, { name: "betaProbe", handlers: ["ping"] }]) }],
    ["a changed service", { json: manifest([{ name: "alphaProbe", handlers: ["two", "ping"] }, { name: "gammaProbe", handlers: ["ping"] }]) }],
    ["another retention", { json: manifest([{ name: "alphaProbe", handlers: ["two", "ping"] }, { name: "betaProbe", handlers: ["ping"], journal_retention: "2d" }]) }],
    ["a dry run answering an error", { status: 500, json: { message: "internal error" } }],
    ["a dry run answering a META0004 conflict", META0004],
    ["a dry run that throws", () => { throw new Error("connect ECONNRESET 127.0.0.1:9070"); }],
    ["a dry run whose body is not JSON", { text: "not json", headers: { "content-type": "text/plain" } }],
    ["a dry run with no services list", { json: { id: "dp_1" } }],
  ] as const)("an existing URI (200) with an open call and %s declines force", async (_label, dryRun) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = deployments({ json: KNOWN_MANIFEST }, dryRun);
    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
      queryNonCompletedInvocations: async () => 1,
    });

    expect(result.outcome).toBe("declined-conflict");
    // Whatever the dry run answered, a forced registration was never sent.
    for (const call of fake.calls) {
      const body = JSON.parse(call.body) as Record<string, unknown>;
      if (body.force === true) expect(body.dry_run).toBe(true);
    }
  });

  it("an existing URI (200) whose answer has no services declines without a dry run", async () => {
    const fake = deployments({ json: { id: "dp_1" } });
    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
      queryNonCompletedInvocations: async () => 1,
    });

    expect(fake.calls).toHaveLength(1);
    expect(result).toEqual({ outcome: "declined-conflict", detail: "1 non-completed invocation(s)" });
  });

  it("META0004 conflict with zero non-completed invocations on the old deployment retries with force:true and succeeds", async () => {
    const fake = deployments(META0004, { json: { id: "dp_1" } });

    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
      queryNonCompletedInvocations: async () => 0,
    });

    expect(fake.calls).toHaveLength(2);
    expect(JSON.parse(fake.calls[1].body)).toEqual({ uri: "http://127.0.0.1:9080", force: true });
    expect(result).toEqual({ outcome: "registered-drained-force" });
  });

  it("META0004 conflict with a nonzero non-completed-invocation count declines force — no second call, no dry run", async () => {
    const fake = deployments(META0004);

    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
      queryNonCompletedInvocations: async () => 3,
    });

    expect(fake.calls).toHaveLength(1);
    expect(JSON.parse(fake.calls[0].body)).toEqual({ uri: "http://127.0.0.1:9080" });
    expect(result.outcome).toBe("declined-conflict");
  });

  it("META0004 conflict with an unknown non-completed-invocation count (null) declines force, fail-closed — no second call", async () => {
    const fake = deployments(META0004);

    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
      queryNonCompletedInvocations: async () => null,
    });

    expect(fake.calls).toHaveLength(1);
    expect(result.outcome).toBe("declined-conflict");
  });

  it("META0004 conflict with a throwing invocation-count query declines force, fail-closed — no second call", async () => {
    const fake = deployments(META0004);

    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
      queryNonCompletedInvocations: async () => {
        throw new Error("admin API unreachable mid-query");
      },
    });

    expect(fake.calls).toHaveLength(1);
    expect(result.outcome).toBe("declined-conflict");
  });

  it("a non-META0004 error does not retry with force", async () => {
    const fake = deployments({ status: 500, json: { message: "internal error" } });

    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
    });

    expect(fake.calls).toHaveLength(1);
    expect(result.outcome).toBe("unreachable");
  });

  it("bounds the no-force registration call at 10s — a never-resolving fetch degrades to unreachable once the bound fires (AII-728)", async () => {
    const timeoutSpy = stubAbortTimeout(10_000);
    try {
      const result = await register({
        adminBaseUrl: "http://127.0.0.1:9070",
        fetchImpl: deployments(hangUntilAborted).fetch,
      });
      expect(result.outcome).toBe("unreachable");
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("bounds the forced retry at 10s — a never-resolving fetch on the retry after a META0004 conflict degrades to unreachable (AII-728)", async () => {
    const timeoutSpy = stubAbortTimeout(10_000);
    try {
      const fake = deployments(META0004, hangUntilAborted);
      const result = await register({
        adminBaseUrl: "http://127.0.0.1:9070",
        fetchImpl: fake.fetch,
        queryNonCompletedInvocations: async () => 0,
      });
      expect(result.outcome).toBe("unreachable");
      // The request that hung is the forced retry.
      expect(JSON.parse(fake.calls[1].body)).toMatchObject({ force: true });
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("an unreachable admin API logs one warning and returns unreachable", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = deployments(() => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:9070");
    });

    const result = await register({
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
    });

    expect(result.outcome).toBe("unreachable");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0][0]).toContain("unreachable");
  });
});

// ---------------------------------------------------------------------------
// canonicalManifest() — what the AII-2471 dry-run comparison ignores
// ---------------------------------------------------------------------------

// AII-2378: the entries two manifest lists differ in, which the core's add-on tools rule reads.
describe("changedManifestEntries", () => {
  const ping = { name: "ping", ty: "Shared", revision: 3 };

  it("names each entry that was added, removed or changed, with its entry on each side it is on", () => {
    const known = [ping, { name: "old", ty: "Shared" }, { name: "same", ty: "Shared" }];
    const candidate = [{ ...ping, ty: "Exclusive" }, { name: "new", ty: "Shared" }, { name: "same", ty: "Shared" }];

    expect(changedManifestEntries(known, candidate)).toEqual([
      { name: "ping", known: ping, candidate: { ...ping, ty: "Exclusive" } },
      { name: "old", known: { name: "old", ty: "Shared" }, candidate: undefined },
      { name: "new", known: undefined, candidate: { name: "new", ty: "Shared" } },
    ]);
  });

  it("finds nothing changed when the lists differ only in order, key order and revision", () => {
    expect(changedManifestEntries([ping, { name: "pong", ty: "Shared" }], [{ ty: "Shared", name: "pong" }, { ...ping, revision: 4 }])).toEqual([]);
  });

  it("reads a missing list as empty and skips entries that are not objects", () => {
    expect(changedManifestEntries(undefined, [ping, "stray", null])).toEqual([{ name: "ping", known: undefined, candidate: ping }]);
  });
});

describe("canonicalManifest", () => {
  it("treats reordered keys and lists, and a new revision at any depth, as the same manifest", () => {
    const before = {
      services: [
        { name: "a", revision: 1, handlers: [{ name: "x", meta: { input: "json", output: "json" } }, { name: "y" }] },
        { name: "b", revision: 1, handlers: [{ name: "z" }] },
      ],
    };
    const after = {
      services: [
        { handlers: [{ name: "z" }], revision: 7, name: "b" },
        { revision: 2, handlers: [{ name: "y" }, { meta: { output: "json", input: "json" }, name: "x" }], name: "a" },
      ],
    };
    expect(canonicalManifest(after)).toBe(canonicalManifest(before));
  });

  it("sees a change nested below the service, which a shallow comparison would miss", () => {
    const before = { services: [{ name: "a", handlers: [{ name: "x", meta: { input: "json" } }] }] };
    const after = { services: [{ name: "a", handlers: [{ name: "x", meta: { input: "text" } }] }] };
    expect(canonicalManifest(after)).not.toBe(canonicalManifest(before));
  });
});

// ---------------------------------------------------------------------------
// queryNonCompletedInvocations() — the drain check's own HTTP/parsing contract
// ---------------------------------------------------------------------------

/** The admin API's introspection endpoint, answering one query. */
function introspection(reply: Reply) {
  return fakeFetch({ "POST /query": [reply] });
}

describe("queryNonCompletedInvocations", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("posts a SQL query to POST /query with an Accept: application/json header, and resolves the row's count", async () => {
    const fake = introspection({ json: { rows: [{ count: 2 }] } });

    const result = await queryNonCompletedInvocations(fake.fetch, "http://127.0.0.1:9070", "http://127.0.0.1:9080");

    expect(result).toBe(2);
    expect(fake.calls).toHaveLength(1);
    const [call] = fake.calls;
    expect(call.url.href).toBe("http://127.0.0.1:9070/query");
    expect(call.method).toBe("POST");
    expect(call.headers.get("accept")).toBe("application/json");
    const body = JSON.parse(call.body) as { query: string };
    expect(body.query).toContain("http://127.0.0.1:9080");
    expect(body.query).toContain("status != 'completed'");
    // A scheduled call has not started: no journal, no pinned deployment (AII-1031).
    expect(body.query).toContain("status != 'scheduled'");
    expect(body.query).toContain("last_attempt_deployment_id");
    expect(body.query).toContain("target_service_name IN (SELECT name FROM sys_service");
  });

  it("counts a delayed send only when the caller asks, as a removal does, since nothing serves one once its deployment is gone", async () => {
    const fake = fakeFetch({ "POST /query": [{ json: { rows: [{ count: 1 }] } }, { json: { rows: [{ count: 0 }] } }] });

    expect(await queryNonCompletedInvocations(fake.fetch, "http://127.0.0.1:9070", "http://127.0.0.1:9080/addons/a1", { countScheduled: true })).toBe(1);
    expect(await queryNonCompletedInvocations(fake.fetch, "http://127.0.0.1:9070", "http://127.0.0.1:9080/addons/a1")).toBe(0);

    const [counted, left] = fake.calls.map((call) => (JSON.parse(call.body) as { query: string }).query);
    expect(counted).toContain("status != 'completed' AND (");
    expect(counted).not.toContain("'scheduled'");
    expect(left).toContain("status != 'completed' AND status != 'scheduled' AND (");
  });

  it("resolves 0 when the query returns no matching deployment (nothing registered yet at that URI)", async () => {
    const fake = introspection({ json: { rows: [{ count: 0 }] } });
    const result = await queryNonCompletedInvocations(fake.fetch, "http://127.0.0.1:9070", "http://127.0.0.1:9080");
    expect(result).toBe(0);
  });

  it("resolves null (unknown) on a non-2xx response", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = introspection({ status: 500, json: { message: "internal error" } });
    const result = await queryNonCompletedInvocations(fake.fetch, "http://127.0.0.1:9070", "http://127.0.0.1:9080");
    expect(result).toBeNull();
  });

  it("resolves null (unknown) on an unrecognized response shape — no rows array", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = introspection({ json: { data: [] } });
    const result = await queryNonCompletedInvocations(fake.fetch, "http://127.0.0.1:9070", "http://127.0.0.1:9080");
    expect(result).toBeNull();
  });

  it("resolves null (unknown) when the count column isn't a number", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = introspection({ json: { rows: [{ count: "2" }] } });
    const result = await queryNonCompletedInvocations(fake.fetch, "http://127.0.0.1:9070", "http://127.0.0.1:9080");
    expect(result).toBeNull();
  });

  it("resolves null (unknown) when fetch itself throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = introspection(() => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:9070");
    });
    const result = await queryNonCompletedInvocations(fake.fetch, "http://127.0.0.1:9070", "http://127.0.0.1:9080");
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// listDeploymentsUnder() and removeIdleDeployment(): the two steps a cleanup of
// deployments under a path takes (AII-2378). Restate-server 1.7.10 keeps a path
// deployment's address with no trailing slash and the root's with one (probed 2026-12-27).
// ---------------------------------------------------------------------------

describe("listDeploymentsUnder", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("lists each deployment under the path at this server's address with its own path, and nothing at the root, another path, or another host or port", async () => {
    vi.stubEnv("RESTATE_ENDPOINT_HOST", "127.0.0.1");
    vi.stubEnv("RESTATE_ENDPOINT_PORT", "9080");
    const fake = introspection({ json: { rows: [
      { id: "dp_root", endpoint: "http://127.0.0.1:9080/" },
      { id: "dp_a", endpoint: "http://127.0.0.1:9080/addons/a1" },
      { id: "dp_b", endpoint: "http://127.0.0.1:9080/addons/b2/" },
      { id: "dp_prefix", endpoint: "http://127.0.0.1:9080/addons" },
      { id: "dp_lookalike", endpoint: "http://127.0.0.1:9080/addonsExtra/c3" },
      { id: "dp_port", endpoint: "http://127.0.0.1:9081/addons/d4" },
      { id: "dp_host", endpoint: "http://10.0.0.5:9080/addons/e5" },
    ] } });

    const listed = await listDeploymentsUnder("/addons", { adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: fake.fetch });

    expect(listed).toEqual([{ id: "dp_a", path: "/addons/a1" }, { id: "dp_b", path: "/addons/b2" }]);
    expect(fake.calls[0].url.href).toBe("http://127.0.0.1:9070/query");
    expect((JSON.parse(fake.calls[0].body) as { query: string }).query).toBe("SELECT id, endpoint FROM sys_deployment");
  });

  it("throws when the admin API refuses the query, so a caller never reads a refusal as nothing to list", async () => {
    const fake = introspection({ status: 500, json: { message: "internal error" } });

    await expect(listDeploymentsUnder("/addons", { adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: fake.fetch })).rejects.toThrow("admin API query failed: HTTP 500");
  });
});

describe("removeIdleDeployment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const LEFTOVER = { id: "dp_a", path: "/addons/a1" };

  /** The count query's reply, then whatever the removal is answered with. */
  function adminApi(count: Reply, removal?: Reply) {
    return fakeFetch({ "POST /query": [count], ...(removal ? { "DELETE /deployments/dp_a": [removal] } : {}) });
  }

  it("counts what is open at the deployment's own address, and removes it by its id, by force, when nothing is", async () => {
    vi.stubEnv("RESTATE_ENDPOINT_HOST", "127.0.0.1");
    vi.stubEnv("RESTATE_ENDPOINT_PORT", "9080");
    const fake = adminApi({ json: { rows: [{ count: 0 }] } }, { status: 202 });

    const result = await removeIdleDeployment(LEFTOVER, { adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: fake.fetch });

    expect(result).toEqual({ removed: true });
    const count = (JSON.parse(fake.calls[0].body) as { query: string }).query;
    expect(count).toContain("endpoint = 'http://127.0.0.1:9080/addons/a1'");
    // A delayed send to the deployment's services counts, since it fails when it fires with no deployment to run on.
    expect(count).not.toContain("'scheduled'");
    expect(fake.calls[1].method).toBe("DELETE");
    expect(fake.calls[1].url.searchParams.get("force")).toBe("true");
  });

  it("keeps the deployment, sending no removal, and answers how many invocations are open on it", async () => {
    const fake = adminApi({ json: { rows: [{ count: 2 }] } });

    const result = await removeIdleDeployment(LEFTOVER, { adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: fake.fetch });

    expect(result).toEqual({ removed: false, openInvocations: 2 });
    expect(fake.calls).toHaveLength(1);
  });

  it("keeps the deployment when the count cannot be read, answering null", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = adminApi({ status: 500, json: { message: "internal error" } });

    const result = await removeIdleDeployment(LEFTOVER, { adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: fake.fetch });

    expect(result).toEqual({ removed: false, openInvocations: null });
    expect(fake.calls).toHaveLength(1);
  });

  it("keeps the deployment when the count itself throws, as register() declines on one", async () => {
    const fake = fakeFetch({});

    const result = await removeIdleDeployment(LEFTOVER, {
      adminBaseUrl: "http://127.0.0.1:9070",
      fetchImpl: fake.fetch,
      queryNonCompletedInvocations: async () => { throw new Error("admin API unreachable mid-query"); },
    });

    expect(result).toEqual({ removed: false, openInvocations: null });
    expect(fake.calls).toHaveLength(0);
  });

  it("throws when Restate refuses the removal", async () => {
    const fake = adminApi({ json: { rows: [{ count: 0 }] } }, { status: 500 });

    await expect(removeIdleDeployment(LEFTOVER, { adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: fake.fetch })).rejects.toThrow("admin API removal of deployment dp_a failed: HTTP 500");
  });
});

describe("registerByForce", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function atPort() {
    vi.stubEnv("RESTATE_ENDPOINT_HOST", "127.0.0.1");
    vi.stubEnv("RESTATE_ENDPOINT_PORT", "9080");
  }

  it("posts the deployment at its path by force, and answers registered", async () => {
    atPort();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = deployments({ status: 200, json: { id: "dp_a" } });

    expect(await registerByForce({ adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: fake.fetch, path: "/addons/a1" })).toEqual({ registered: true });

    expect(JSON.parse(fake.calls[0].body)).toEqual({ uri: "http://127.0.0.1:9080/addons/a1", force: true });
    expect(error.mock.calls).toEqual([["[restate] endpoint registered at http://127.0.0.1:9080/addons/a1 (forced at its drain's bound, HTTP 200)"]]);
  });

  it("answers Restate's message when it refuses, logged with the address as register()'s refused force is", async () => {
    atPort();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = deployments({ status: 500, json: { message: "invalid value: integer `-1`, expected u64" } });

    expect(await registerByForce({ adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: fake.fetch, path: "/addons/a1" })).toEqual({ registered: false, detail: "invalid value: integer `-1`, expected u64" });

    expect(error.mock.calls).toEqual([["[restate] forced endpoint registration at http://127.0.0.1:9080/addons/a1 failed: invalid value: integer `-1`, expected u64"]]);
  });

  it("answers the error when the admin API cannot be reached", async () => {
    atPort();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = deployments(() => { throw new Error("connect ECONNREFUSED 127.0.0.1:9070"); });

    expect(await registerByForce({ adminBaseUrl: "http://127.0.0.1:9070", fetchImpl: fake.fetch, path: "/addons/a1" })).toEqual({ registered: false, detail: "connect ECONNREFUSED 127.0.0.1:9070" });

    expect(error.mock.calls).toEqual([["[restate] forced endpoint registration at http://127.0.0.1:9080/addons/a1: admin API unreachable (connect ECONNREFUSED 127.0.0.1:9070)"]]);
  });
});

describe("resolveIdentityKeys", () => {
  it("prefers the sidecar key, then RESTATE_IDENTITY_KEY", () => {
    expect(resolveIdentityKeys("publickeyv1_a", { RESTATE_IDENTITY_KEY: "publickeyv1_b" })).toEqual(["publickeyv1_a"]);
    expect(resolveIdentityKeys(undefined, { RESTATE_IDENTITY_KEY: "publickeyv1_b" })).toEqual(["publickeyv1_b"]);
  });

  it("warns once and returns undefined with neither", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(resolveIdentityKeys(undefined, {})).toBeUndefined();
    resolveIdentityKeys(undefined, {});
    expect(err.mock.calls.length).toBeLessThanOrEqual(1);
    err.mockRestore();
  });
});
