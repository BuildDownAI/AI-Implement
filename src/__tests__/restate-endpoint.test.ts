import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as restate from "@restatedev/restate-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveIdentityKeys, restateServices } from "../restate/endpoint.js";
import { canonicalManifest, restateBindAddress, register, queryNonCompletedInvocations } from "../restate/admin-api.js";
import { createProductionReviewFixServices } from "../restate/review-fix-production.js";
import { makeRegistry } from "./helpers/builders.js";
import { fakeFetch, hangUntilAborted, type Reply } from "./helpers/fake-fetch.js";
import { testDir } from "./helpers/test-dir.js";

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
