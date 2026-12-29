import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testDir } from "./helpers/test-dir.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeFetch, hangUntilAborted, stubAbortTimeout, type FetchCall } from "./helpers/fake-fetch.js";
import { testDb } from "./helpers/test-db.js";

const CONSOLE = "https://console.stardog.run";
const EDGE = "https://edge.stardog.run";
const ENDPOINT = "https://endpoint.stardog.run";
const RUN_ENDPOINT = "https://tenant.stardog.run/kg";
const TOKEN = "SENTINEL-run-api-token-0123456789";
const PASS = "SENTINEL-console-pass-0123456789";
const BEARER = "SENTINEL-edge-bearer-0123456789";

async function fixture() {
  const db = await testDb({ modules: { kg: () => import("../kg-graph-source.js"), client: () => import("../stardog-client.js") } });
  db.modules.kg.setStardogValues({
    db: "builddown-kg",
    runConsole: CONSOLE,
    runEndpoint: RUN_ENDPOINT,
    namespace: "https://kg.example/",
    graphName: "builddown-kg",
    token: TOKEN,
  });
  return db;
}

function routes(overrides: Parameters<typeof fakeFetch>[0] = {}) {
  return fakeFetch({
    [`GET /api/cli/endpoints`]: { json: [{ name: "kg", target: "tenant/kg", address: RUN_ENDPOINT }] },
    [`POST /api/token`]: { json: { pass: PASS, edgeUrl: EDGE } },
    [`POST /edge/token`]: { json: { token: BEARER, endpoint: ENDPOINT } },
    [`POST /builddown-kg/update`]: { status: 204 },
    [`POST /builddown-kg/query`]: {
      json: { results: { bindings: [{ count: { type: "literal", value: "1234" } }] } },
    },
    ...overrides,
  });
}

beforeEach(() => vi.stubEnv("RUNNER_TOKEN_SECRET", "stardog-client-test-key"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Stardog client", () => {
  it("ready signs in only with one shared 30-second deadline", async () => {
    const { modules } = await fixture();
    const deadline = vi.spyOn(AbortSignal, "timeout");
    const fake = routes().install();
    expect(await modules.client.createStardogClient().ready()).toBeUndefined();
    expect(fake.calls.map(c => `${c.method} ${c.path}`)).toEqual([
      "GET /api/cli/endpoints", "POST /api/token", "POST /edge/token",
    ]);
    expect(deadline).toHaveBeenCalledExactlyOnceWith(30_000);
    expect(new Set(fake.calls.map(c => c.signal)).size).toBe(1);
    expect(fake.calls[0].signal).toBeDefined();
  });

  it("ready bounds a stalled sign-in with the shared deadline", async () => {
    const { modules } = await fixture();
    stubAbortTimeout(30_000);
    const fake = routes({ "GET /api/cli/endpoints": hangUntilAborted }).install();
    await expect(modules.client.createStardogClient().ready()).rejects.toThrow("/api/cli/endpoints timed out after 30000 ms");
    expect(fake.calls).toHaveLength(1);
  });

  it("signs in through the console and edge and counts triples", async () => {
    const { modules } = await fixture();
    const fake = routes().install();
    const count = await modules.client.createStardogClient().countTriples();
    expect(count).toBe(1234);
    expect(fake.calls.map((c) => `${c.method} ${c.path}`).sort()).toEqual([
      `GET /api/cli/endpoints`, `POST /api/token`, `POST /builddown-kg/query`, `POST /edge/token`,
    ]);
    // The console body names the endpoint target; the edge carries the pass; the query
    // carries the edge bearer, the Accept header and the dataset.
    const byPath = (path: string) => fake.calls.find((c) => c.path === path)!;
    expect(JSON.parse(byPath("/api/token").body)).toEqual({ ns: "tenant", name: "kg" });
    expect(byPath("/api/cli/endpoints").headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(byPath("/api/token").headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(byPath("/edge/token").headers.get("authorization")).toBe(`Bearer ${PASS}`);
    expect(byPath("/builddown-kg/query").headers.get("authorization")).toBe(`Bearer ${BEARER}`);
    expect(byPath("/builddown-kg/query").headers.get("accept")).toBe("application/sparql-results+json");
    const query = new URLSearchParams(byPath("/builddown-kg/query").body);
    expect(query.get("default-graph-uri")).toBe("tag:stardog:kit:alias:builddown_kg");
    expect(query.get("query")).toContain("COUNT(*)");
  });

  it("reads the stored values on every call, so a changed endpoint is used next time", async () => {
    const { modules } = await fixture();
    const fake = routes({ [`POST /api/token`]: [
      { json: { pass: PASS, edgeUrl: EDGE } },
      { json: { pass: PASS, edgeUrl: EDGE } },
      { json: { token: BEARER, endpoint: "https://other.stardog.run" } },
    ], [`POST /edge/token`]: [
      { json: { token: BEARER, endpoint: ENDPOINT } },
      { json: { token: BEARER, endpoint: "https://other.stardog.run" } },
    ], [`POST /other-db/query`]: { json: { results: { bindings: [{ count: { value: "2" } }] } } } }).install();
    await modules.client.createStardogClient().countTriples();
    modules.kg.setStardogValues({ db: "other-db" });
    expect(await modules.client.createStardogClient().countTriples()).toBe(2);
    expect(fake.calls.at(-1)?.path).toBe("/other-db/query");
  });

  it("keeps an explicit package target while settings and credentials rotate", async () => {
    const { modules } = await fixture();
    const target = { db: "builddown-kg", graphName: "original-graph" };
    const dir = testDir("stardog-target");
    writeFileSync(join(dir, "kit.yaml"), "data: []");
    const fake = routes({ "POST /voicebox/kits/import": { json: { kit_id: "kit-1", publish_id: "pub-1" } } });
    const client = modules.client.createStardogClient({ fetchImpl: fake.fetch });
    modules.kg.setStardogValues({ db: "other-db", graphName: "other-graph", token: "rotated-token" });
    const handle = await client.startImport(dir, ["kit.yaml"], target);
    expect(handle).toEqual({ kitId: "kit-1", publishId: "pub-1" });
    expect(fake.calls.at(-1)!.url.searchParams.get("database")).toBe(target.db);
    expect(fake.calls.at(-1)!.headers.get("x-voicebox-auth")).toBe("Bearer rotated-token");
    modules.kg.setStardogValues({ db: "third-db", graphName: "third-graph", token: "next-token" });
    expect(await client.countTriples(target)).toBe(1234);
    const query = fake.calls.at(-1)!;
    expect(query.path).toBe("/builddown-kg/query");
    expect(new URLSearchParams(query.body).get("default-graph-uri")).toBe("tag:stardog:kit:alias:original_graph");
    expect(fake.calls.filter(c => c.path === "/api/token").at(-1)!.headers.get("authorization")).toBe("Bearer next-token");
  });

  it("accepts a direct token reply without an edge exchange", async () => {
    const { modules } = await fixture();
    const fake = fakeFetch({
      [`GET /api/cli/endpoints`]: { json: [{ name: "kg", target: "tenant/kg", address: RUN_ENDPOINT }] },
      [`POST /api/token`]: { json: { token: BEARER, endpoint: ENDPOINT } },
      [`POST /builddown-kg/query`]: { json: { results: { bindings: [{ count: { value: "0" } }] } } },
    }).install();
    expect(await modules.client.createStardogClient().countTriples()).toBe(0);
    expect(fake.calls.map((c) => c.path)).toEqual(["/api/cli/endpoints", "/api/token", "/builddown-kg/query"]);
  });

  it("never logs a token and its errors never hold a credential or a header", async () => {
    const { modules } = await fixture();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fakeFetch({
      [`GET /api/cli/endpoints`]: { json: [{ name: "kg", target: "tenant/kg", address: RUN_ENDPOINT }] },
      [`POST /api/token`]: { status: 401, text: `${TOKEN} ${PASS}` },
    }).install();
    let thrown: unknown;
    try {
      await modules.client.createStardogClient().countTriples();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    for (const secret of [TOKEN, PASS, BEARER, "Bearer", "authorization"]) {
      expect(message).not.toContain(secret);
    }
    const logged = [...log.mock.calls, ...error.mock.calls, ...warn.mock.calls].map((args) => JSON.stringify(args)).join("\n");
    for (const secret of [TOKEN, PASS, BEARER]) expect(logged).not.toContain(secret);
    // Positive control: the sanitized failure still names the step that failed.
    expect(message).toContain("/api/token");
  });

  it("shares one 30 s deadline across all four requests of an attempt", async () => {
    const { modules } = await fixture();
    const deadline = vi.spyOn(AbortSignal, "timeout");
    const fake = routes().install();
    expect(await modules.client.createStardogClient().countTriples()).toBe(1234);
    expect(fake.calls).toHaveLength(4);
    // One deadline for the attempt, at the per-try limit, not a fresh 30 s per request.
    expect(deadline).toHaveBeenCalledOnce();
    expect(deadline).toHaveBeenCalledWith(30_000);
    const signals = new Set(fake.calls.map((c) => c.signal));
    expect(signals.size).toBe(1);
    expect([...signals][0]).toBeDefined();
  });

  it("times out an attempt at the shared deadline with a sanitized error", async () => {
    const { modules } = await fixture();
    // One AbortSignal.timeout for the attempt; a second, or a different duration, fails the test.
    stubAbortTimeout(30_000);
    const fake = routes({
      [`GET /api/cli/endpoints`]: hangUntilAborted,
      [`POST /api/token`]: hangUntilAborted,
      [`POST /edge/token`]: hangUntilAborted,
      [`POST /builddown-kg/query`]: hangUntilAborted,
    }).install();
    await expect(modules.client.createStardogClient().countTriples()).rejects.toThrow(/timed out after 30000 ms/);
    expect(fake.calls).toHaveLength(1);
  });

  it("bounds a stalled response body by the same deadline", async () => {
    const { modules } = await fixture();
    stubAbortTimeout(30_000);
    const stalled = () => new Response(new ReadableStream({ start: () => {} }), { status: 200, headers: { "content-type": "application/json" } });
    fakeFetch({
      [`GET /api/cli/endpoints`]: () => stalled(),
      [`POST /api/token`]: { json: { pass: PASS, edgeUrl: EDGE } },
      [`POST /edge/token`]: { json: { token: BEARER, endpoint: ENDPOINT } },
      [`POST /builddown-kg/query`]: { json: { results: { bindings: [{ count: { value: "1" } }] } } },
    }).install();
    await expect(modules.client.createStardogClient().countTriples()).rejects.toThrow(/\/api\/cli\/endpoints timed out after 30000 ms/);
  });

  it("refuses a non-HTTPS console before any request", async () => {
    const { modules } = await fixture();
    modules.kg.setStardogValues({ runConsole: "http://console.example" });
    const fake = routes().install();
    await expect(modules.client.createStardogClient().countTriples()).rejects.toThrow(/HTTPS/);
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses to start without a stored token", async () => {
    const { modules } = await fixture();
    modules.kg.setStardogValues({ token: "" });
    const fake = routes().install();
    await expect(modules.client.createStardogClient().countTriples()).rejects.toThrow(/token is not set/);
    expect(fake.calls).toHaveLength(0);
  });

  it("rejects an invalid count payload", async () => {
    const { modules } = await fixture();
    fakeFetch({
      [`GET /api/cli/endpoints`]: { json: [{ name: "kg", target: "tenant/kg", address: RUN_ENDPOINT }] },
      [`POST /api/token`]: { json: { pass: PASS, edgeUrl: EDGE } },
      [`POST /edge/token`]: { json: { token: BEARER, endpoint: ENDPOINT } },
      [`POST /builddown-kg/query`]: { json: { results: { bindings: [] } } },
    }).install();
    await expect(modules.client.createStardogClient().countTriples()).rejects.toThrow(/invalid count/);
  });
});

describe("Stardog per-graph counts", () => {
  function graphRoutes(bindings: unknown[], extra: Parameters<typeof fakeFetch>[0] = {}) {
    return fakeFetch({
      [`GET /api/cli/endpoints`]: { json: [{ name: "kg", target: "tenant/kg", address: RUN_ENDPOINT }] },
      [`POST /api/token`]: { json: { pass: PASS, edgeUrl: EDGE } },
      [`POST /edge/token`]: { json: { token: BEARER, endpoint: ENDPOINT } },
      [`POST /builddown-kg/query`]: { json: { results: { bindings } } },
      ...extra,
    });
  }

  const row = (graph: string, count: string) => ({
    g: { type: "uri", value: graph },
    count: { type: "literal", value: count },
  });

  it("sends one fixed grouped query with no default-graph-uri and returns every row", async () => {
    const { modules } = await fixture();
    const fake = graphRoutes([row("urn:b", "2"), row("urn:a", "10")]).install();
    const result = await modules.client.createStardogClient().countTriplesPerGraph();
    expect(result).toEqual({
      db: "builddown-kg",
      graphs: [{ graph: "urn:b", triples: 2 }, { graph: "urn:a", triples: 10 }],
    });
    expect(fake.calls.map((c) => `${c.method} ${c.path}`).sort()).toEqual([
      "GET /api/cli/endpoints", "POST /api/token", "POST /builddown-kg/query", "POST /edge/token",
    ]);
    const query = new URLSearchParams(fake.calls.find((c) => c.path === "/builddown-kg/query")!.body);
    expect(query.get("query")).toBe("SELECT ?g (COUNT(*) AS ?count) WHERE { GRAPH ?g { ?s ?p ?o } } GROUP BY ?g ORDER BY ?g");
    expect(query.has("default-graph-uri")).toBe(false);
  });

  it("sends no default-graph-uri even with an explicit target", async () => {
    const { modules } = await fixture();
    const fake = graphRoutes([], {
      [`POST /other-db/query`]: { json: { results: { bindings: [row("urn:a", "1")] } } },
    }).install();
    const result = await modules.client.createStardogClient().countTriplesPerGraph({ db: "other-db", graphName: "some-graph" });
    expect(result.db).toBe("other-db");
    expect(fake.calls.at(-1)!.path).toBe("/other-db/query");
    const query = new URLSearchParams(fake.calls.at(-1)!.body);
    expect(query.has("default-graph-uri")).toBe(false);
  });

  it("returns an empty graphs list for no bindings", async () => {
    const { modules } = await fixture();
    graphRoutes([]).install();
    expect(await modules.client.createStardogClient().countTriplesPerGraph()).toEqual({ db: "builddown-kg", graphs: [] });
  });

  it.each([
    ["a missing results container", {}],
    ["a null results container", { results: null }],
    ["an array results container", { results: [] }],
    ["a non-object results container", { results: "nope" }],
    ["missing bindings", { results: {} }],
    ["null bindings", { results: { bindings: null } }],
    ["object bindings", { results: { bindings: {} } }],
    ["string bindings", { results: { bindings: "nope" } }],
  ])("rejects %s", async (_label, json) => {
    const { modules } = await fixture();
    fakeFetch({
      [`GET /api/cli/endpoints`]: { json: [{ name: "kg", target: "tenant/kg", address: RUN_ENDPOINT }] },
      [`POST /api/token`]: { json: { pass: PASS, edgeUrl: EDGE } },
      [`POST /edge/token`]: { json: { token: BEARER, endpoint: ENDPOINT } },
      [`POST /builddown-kg/query`]: { json },
    }).install();
    await expect(modules.client.createStardogClient().countTriplesPerGraph()).rejects.toThrow(/invalid result/);
  });

  it.each([
    ["a missing graph", { count: { value: "1" } }],
    ["a non-string graph", { g: { value: 7 }, count: { value: "1" } }],
    ["a negative count", row("urn:a", "-1")],
    ["a fractional count", row("urn:a", "1.5")],
    ["a nonnumeric count", row("urn:a", "many")],
    ["an unsafe count", row("urn:a", "9007199254740993")],
    ["a missing count", { g: { value: "urn:a" } }],
  ])("rejects %s", async (_label, binding) => {
    const { modules } = await fixture();
    graphRoutes([binding]).install();
    await expect(modules.client.createStardogClient().countTriplesPerGraph()).rejects.toThrow(/invalid count/);
  });

  it("errors never hold a credential or a header", async () => {
    const { modules } = await fixture();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fakeFetch({
      [`GET /api/cli/endpoints`]: { json: [{ name: "kg", target: "tenant/kg", address: RUN_ENDPOINT }] },
      [`POST /api/token`]: { status: 401, text: `${TOKEN} ${PASS}` },
    }).install();
    let thrown: unknown;
    try {
      await modules.client.createStardogClient().countTriplesPerGraph();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    for (const secret of [TOKEN, PASS, BEARER, "Bearer", "authorization"]) expect(message).not.toContain(secret);
    const logged = [...log.mock.calls, ...error.mock.calls, ...warn.mock.calls].map((args) => JSON.stringify(args)).join("\n");
    for (const secret of [TOKEN, PASS, BEARER]) expect(logged).not.toContain(secret);
    expect(message).toContain("/api/token");
  });

  it("shares one 30 s deadline across all four requests of an attempt", async () => {
    const { modules } = await fixture();
    const deadline = vi.spyOn(AbortSignal, "timeout");
    const fake = graphRoutes([row("urn:a", "1")]).install();
    expect(await modules.client.createStardogClient().countTriplesPerGraph()).toEqual({ db: "builddown-kg", graphs: [{ graph: "urn:a", triples: 1 }] });
    expect(deadline).toHaveBeenCalledOnce();
    expect(deadline).toHaveBeenCalledWith(30_000);
    expect(new Set(fake.calls.map((c) => c.signal)).size).toBe(1);
  });
});


describe("Stardog import client", () => {
  it("sends only listed files with folder-prefixed multipart names to the stored platform", async () => {
    const { modules } = await fixture();
    modules.kg.setStardogValues({ runPlatform: "https://import.stardog.run" });
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), "data:\n  - file: ontology.ttl\n    graph: tag:stardog:api:context:schema\n  - file: data/issues.nt\n    graph: https://kg.example/issues\n");
    for (const file of ["package.json", "data/issues.nt", "data/old.nt"]) writeFileSync(join(dir, file), file);
    const fake = routes({ "POST /voicebox/kits/import": { json: { kit_id: "kit-1", publish_id: "pub-1", database: "builddown-kg" } } });
    expect(await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml", "data/issues.nt"], { db: "builddown-kg", graphName: "builddown-kg" }))
      .toEqual({ kitId: "kit-1", publishId: "pub-1" });
    const call = fake.calls.at(-1)!;
    expect(call.url.origin).toBe("https://import.stardog.run");
    expect(Object.fromEntries(call.url.searchParams)).toEqual({ replace: "true", endpoint: ENDPOINT, database: "builddown-kg" });
    expect(call.headers.get("authorization")).toBe(`Bearer ${BEARER}`);
    expect(call.headers.get("x-voicebox-auth")).toBe(`Bearer ${TOKEN}`);
    expect(call.body).toContain('name="files"; filename="dispatch-123/kit.yaml"');
    expect(call.body).toContain('filename="dispatch-123/data/issues.nt"');
    expect(call.body).not.toContain("package.json");
    expect(call.body).not.toContain("old.nt");
  });

  it("clears each listed .nt graph once before the import POST and never the schema graph", async () => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), [
      "data:",
      "  - file: ontology.ttl",
      "    graph: tag:stardog:api:context:schema",
      "  - file: data/issues.nt",
      "    graph: https://kg.example/issues",
      "  - file: data/projects.nt",
      "    graph: https://kg.example/projects",
      "  - file: data/again.nt",
      "    graph: https://kg.example/issues",
      "",
    ].join("\n"));
    for (const file of ["package.json", "data/issues.nt", "data/projects.nt", "data/again.nt"]) writeFileSync(join(dir, file), file);
    const fake = routes({
      "POST /builddown-kg/update": { status: 204 },
      "POST /voicebox/kits/import": { json: { kit_id: "kit-1", publish_id: "pub-1" } },
    }).install();
    await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(
      dir, ["kit.yaml", "data/issues.nt", "data/projects.nt", "data/again.nt"], { db: "builddown-kg", graphName: "builddown-kg" },
    );
    expect(fake.calls.map(c => `${c.method} ${c.path}`)).toEqual([
      "GET /api/cli/endpoints", "POST /api/token", "POST /edge/token",
      "POST /builddown-kg/update",
      "POST /voicebox/kits/import",
    ]);
    const update = new URLSearchParams(fake.calls[3].body);
    expect(update.get("update")).toBe("CLEAR SILENT GRAPH <https://kg.example/issues>;CLEAR SILENT GRAPH <https://kg.example/projects>");
    expect(fake.calls[3].headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(fake.calls[3].headers.get("authorization")).toBe(`Bearer ${BEARER}`);
  });

  it("sends no clear when the kit lists no data files", async () => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), "data:\n  - file: ontology.ttl\n    graph: tag:stardog:api:context:schema\n");
    const fake = routes({ "POST /voicebox/kits/import": { json: { kit_id: "kit-1", publish_id: "pub-1" } } }).install();
    await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml"], { db: "builddown-kg", graphName: "builddown-kg" });
    expect(fake.calls.map(c => c.path)).not.toContain("/builddown-kg/update");
  });

  it("refuses a kit.yaml with no data list before any request", async () => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(dir, { recursive: true });
    for (const contents of ["other: []\n", "data: nope\n"]) {
      writeFileSync(join(dir, "kit.yaml"), contents);
      const fake = routes().install();
      await expect(modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml"], { db: "builddown-kg", graphName: "builddown-kg" }))
        .rejects.toThrow("Stardog Run import kit.yaml has no data list");
      expect(fake.calls).toHaveLength(0);
    }
  });

  it.each([
    ["tag:stardog: graph", "tag:stardog:api:context:schema"],
    ["greater-than", "https://kg.example/a>b"],
    ["space", "https://kg.example/a b"],
    ["control", "https://kg.example/a\u0000b"],
  ])("refuses an invalid %s before any request", async (_label, graph) => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), JSON.stringify({ data: [{ file: "data/issues.nt", graph }] }));
    writeFileSync(join(dir, "data/issues.nt"), "triples");
    const fake = routes().install();
    await expect(modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml", "data/issues.nt"], { db: "builddown-kg", graphName: "builddown-kg" }))
      .rejects.toThrow("Stardog Run import kit.yaml has an invalid data graph");
    expect(fake.calls).toHaveLength(0);
  });

  it("uses one deadline each for sign-in, the clear and the import, and starts the import deadline after the clear", async () => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), JSON.stringify({ data: [{ file: "data/issues.nt", graph: "https://kg.example/issues" }] }));
    writeFileSync(join(dir, "data/issues.nt"), "triples");
    const order: string[] = [];
    const original = AbortSignal.timeout.bind(AbortSignal);
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      order.push("timeout");
      return original(ms);
    });
    const fake = routes({
      "POST /builddown-kg/update": () => { order.push("clear"); return { status: 204 }; },
      "POST /voicebox/kits/import": () => { order.push("import"); return { json: { kit_id: "kit-1", publish_id: "pub-1" } }; },
    }).install();
    await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml", "data/issues.nt"], { db: "builddown-kg", graphName: "builddown-kg" });
    expect(deadline).toHaveBeenCalledTimes(3);
    for (const call of deadline.mock.calls) expect(call).toEqual([30_000]);
    const clear = fake.calls.find(c => c.path === "/builddown-kg/update")!;
    const upload = fake.calls.find(c => c.path === "/voicebox/kits/import")!;
    expect(upload.signal).not.toBe(clear.signal);
    expect(order).toEqual(["timeout", "timeout", "clear", "timeout", "import"]);
  });

  it("refuses a clear answered with HTTP 500 without sending the import POST", async () => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), JSON.stringify({ data: [{ file: "data/issues.nt", graph: "https://kg.example/issues" }] }));
    writeFileSync(join(dir, "data/issues.nt"), "triples");
    const fake = routes({ "POST /builddown-kg/update": { status: 500, text: "no" } }).install();
    await expect(modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml", "data/issues.nt"], { db: "builddown-kg", graphName: "builddown-kg" }))
      .rejects.toThrow("Stardog Run clear answered HTTP 500");
    expect(fake.calls.map(c => c.path)).not.toContain("/voicebox/kits/import");
  });

  it("accepts a clear answered with HTTP 204 and cancels its body unparsed", async () => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), JSON.stringify({ data: [{ file: "data/issues.nt", graph: "https://kg.example/issues" }] }));
    writeFileSync(join(dir, "data/issues.nt"), "triples");
    const cancelled = vi.fn();
    const json = vi.fn(() => Promise.reject(new Error("the clear body must not be parsed")));
    const fake = routes({
      "POST /builddown-kg/update": () => {
        const response = new Response(new ReadableStream({ cancel: cancelled }), { status: 200 });
        Object.defineProperty(response, "json", { value: json });
        return response;
      },
      "POST /voicebox/kits/import": { json: { kit_id: "kit-1", publish_id: "pub-1" } },
    }).install();
    expect(await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml", "data/issues.nt"], { db: "builddown-kg", graphName: "builddown-kg" }))
      .toEqual({ kitId: "kit-1", publishId: "pub-1" });
    expect(json).not.toHaveBeenCalled();
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("refuses a missing upload file before any request", async () => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), JSON.stringify({ data: [{ file: "data/issues.nt", graph: "https://kg.example/issues" }] }));
    const fake = routes().install();
    await expect(modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml", "data/issues.nt"], { db: "builddown-kg", graphName: "builddown-kg" }))
      .rejects.toThrow(/ENOENT/);
    expect(fake.calls).toHaveLength(0);
  });

  it("carries the may-be-cleared warning when the clear hits a transport error", async () => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), JSON.stringify({ data: [{ file: "data/issues.nt", graph: "https://kg.example/issues" }] }));
    writeFileSync(join(dir, "data/issues.nt"), "triples");
    const fake = routes({ "POST /builddown-kg/update": () => { throw new Error("reset"); } }).install();
    await expect(modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml", "data/issues.nt"], { db: "builddown-kg", graphName: "builddown-kg" }))
      .rejects.toThrow("Stardog Run clear request failed: transport error; the KG graphs may be cleared");
    expect(fake.calls.map(c => c.path)).not.toContain("/voicebox/kits/import");
  });

  it("carries the may-be-cleared warning when the clear times out", async () => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), JSON.stringify({ data: [{ file: "data/issues.nt", graph: "https://kg.example/issues" }] }));
    writeFileSync(join(dir, "data/issues.nt"), "triples");
    let calls = 0;
    const original = AbortSignal.timeout.bind(AbortSignal);
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      if (ms !== 30_000) throw new Error(`unexpected deadline ${ms}`);
      // Only the clear's signal aborts; sign-in and the never-sent import keep a real 30 s deadline.
      if (++calls !== 2) return original(ms);
      const controller = new AbortController();
      queueMicrotask(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
      return controller.signal;
    });
    const fake = routes({ "POST /builddown-kg/update": hangUntilAborted }).install();
    await expect(modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml", "data/issues.nt"], { db: "builddown-kg", graphName: "builddown-kg" }))
      .rejects.toThrow("Stardog Run clear timed out after 30000 ms; the KG graphs may be cleared");
    // The import deadline is never created after a timed-out clear.
    expect(deadline).toHaveBeenCalledTimes(2);
    expect(fake.calls.map(c => c.path)).not.toContain("/voicebox/kits/import");
  });

  it("warns that the graphs were cleared when the import fails after an accepted clear", async () => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), JSON.stringify({ data: [{ file: "data/issues.nt", graph: "https://kg.example/issues" }] }));
    writeFileSync(join(dir, "data/issues.nt"), "triples");
    const fake = routes({
      "POST /builddown-kg/update": { status: 204 },
      "POST /voicebox/kits/import": { status: 500, text: `Authorization: Bearer ${TOKEN}` },
    }).install();
    let message = "";
    try {
      await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml", "data/issues.nt"], { db: "builddown-kg", graphName: "builddown-kg" });
    } catch (err) { message = (err as Error).message; }
    expect(message.endsWith("; the KG graphs were cleared and Stardog has no good graph until a new import passes")).toBe(true);
    for (const secret of [TOKEN, BEARER]) expect(message).not.toContain(secret);
  });

  it("keeps the original message when an empty-data import fails before any clear", async () => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), "data: []");
    writeFileSync(join(dir, "data/issues.nt"), "triples");
    const fake = routes({ "POST /voicebox/kits/import": { status: 500, text: `Authorization: Bearer ${TOKEN}` } }).install();
    let message = "";
    try {
      await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml", "data/issues.nt"], { db: "builddown-kg", graphName: "builddown-kg" });
    } catch (err) { message = (err as Error).message; }
    expect(message).toBe("Stardog Run import answered HTTP 500");
    expect(message).not.toContain("the KG graphs were cleared");
  });

  it.each(["kit_id", "publish_id"] as const)("keeps the original invalid %s message when no clear ran", async field => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), "data: []");
    writeFileSync(join(dir, "data/issues.nt"), "triples");
    const fake = routes({ "POST /voicebox/kits/import": { json: { kit_id: "kit-1", publish_id: "pub-1", [field]: "bad id" } } }).install();
    let message = "";
    try {
      await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml", "data/issues.nt"], { db: "builddown-kg", graphName: "builddown-kg" });
    } catch (err) { message = (err as Error).message; }
    expect(message).toBe(`Stardog Run import returned an invalid ${field}: control or whitespace character`);
    expect(message).not.toContain("the KG graphs were cleared");
  });

  it.each(["kit_id", "publish_id"] as const)("warns that the graphs were cleared when the %s check fails after an accepted clear", async field => {
    const { modules } = await fixture();
    const dir = join(testDir("stardog"), "dispatch-123");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), JSON.stringify({ data: [{ file: "data/issues.nt", graph: "https://kg.example/issues" }] }));
    writeFileSync(join(dir, "data/issues.nt"), "triples");
    const fake = routes({
      "POST /builddown-kg/update": { status: 204 },
      "POST /voicebox/kits/import": { json: { kit_id: "kit-1", publish_id: "pub-1", [field]: "bad id" } },
    }).install();
    let message = "";
    try {
      await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml", "data/issues.nt"], { db: "builddown-kg", graphName: "builddown-kg" });
    } catch (err) { message = (err as Error).message; }
    expect(message.endsWith("; the KG graphs were cleared and Stardog has no good graph until a new import passes")).toBe(true);
  });

  it("accepts Stardog identifiers and percent-encodes each events path segment", async () => {
    const { modules } = await fixture();
    const dir = testDir("stardog-identifiers");
    writeFileSync(join(dir, "kit.yaml"), "data: []");
    const path = "/voicebox/kits/builddown-kg%3A0.2.0/publish/a1b2%2Fc3.d4%40x%2By/events";
    const fake = routes({
      "POST /voicebox/kits/import": { json: { kit_id: "builddown-kg:0.2.0", publish_id: "a1b2/c3.d4@x+y" } },
      [`GET ${path}`]: { text: 'data: {"type":"done"}\n\n' },
    });
    const client = modules.client.createStardogClient({ fetchImpl: fake.fetch });
    const handle = await client.startImport(dir, ["kit.yaml"], { db: "builddown-kg", graphName: "builddown-kg" });
    expect(handle).toEqual({ kitId: "builddown-kg:0.2.0", publishId: "a1b2/c3.d4@x+y" });
    expect(await client.readEvents(handle.kitId, handle.publishId, { maxMs: 1000 })).toBe("done");
    expect(fake.calls.at(-1)!.path).toBe(path);
  });

  it("accepts identifiers at the 256-character limit", async () => {
    const { modules } = await fixture();
    const dir = testDir("stardog-identifiers");
    writeFileSync(join(dir, "kit.yaml"), "data: []");
    const id = "a".repeat(256);
    const fake = routes({ "POST /voicebox/kits/import": { json: { kit_id: id, publish_id: id } } });
    expect(await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml"], { db: "builddown-kg", graphName: "builddown-kg" }))
      .toEqual({ kitId: id, publishId: id });
  });

  describe.each(["kit_id", "publish_id"] as const)("unsafe %s", field => {
    it.each([
      ["newline", "bad\nid", "control or whitespace character"],
      ["space", "bad id", "control or whitespace character"],
      ["tab", "bad\tid", "control or whitespace character"],
      ["NUL", "bad\u0000id", "control or whitespace character"],
      ["DEL", "bad\u007fid", "control or whitespace character"],
      ["C1 control", "bad\u0085id", "control or whitespace character"],
      ["Unicode whitespace", "bad\u2003id", "control or whitespace character"],
      ["too long", "a".repeat(257), "too long"],
      ["API token", `prefix-${TOKEN}-suffix`, "contains a credential"],
      ["bearer", `prefix-${BEARER}-suffix`, "contains a credential"],
    ])("rejects %s without exposing the value", async (_label, value, reason) => {
      const { modules } = await fixture();
      const dir = testDir("stardog-identifiers");
      writeFileSync(join(dir, "kit.yaml"), "data: []");
      const fake = routes({ "POST /voicebox/kits/import": { json: { kit_id: "kit-1", publish_id: "pub-1", [field]: value } } });
      const result = modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml"], { db: "builddown-kg", graphName: "builddown-kg" });
      await expect(result).rejects.toThrow(`Stardog Run import returned an invalid ${field}: ${reason}`);
      const error = await result.catch((err: Error) => err);
      expect(error).toBeInstanceOf(Error);
      for (const secret of [value, TOKEN, BEARER]) expect((error as Error).message).not.toContain(secret);
    });

    it.each(["", null, 123])("rejects a missing or non-string identifier (%s)", async value => {
      const { modules } = await fixture();
      const dir = testDir("stardog-identifiers");
      writeFileSync(join(dir, "kit.yaml"), "data: []");
      const fake = routes({ "POST /voicebox/kits/import": { json: { kit_id: "kit-1", publish_id: "pub-1", [field]: value } } });
      await expect(modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml"], { db: "builddown-kg", graphName: "builddown-kg" }))
        .rejects.toThrow(field);
    });
  });

  it.each(["done", "failed"])("parses chunked replayed SSE ending in %s and redacts failures", async type => {
    const { modules } = await fixture();
    const payload = `data: {"type":"progress"}\r\n\r\ndata: ${JSON.stringify({ type, error: `bad ${TOKEN} ${BEARER} Authorization: Bearer secret` })}\r\n\r\n`;
    const fake = routes({ "GET /voicebox/kits/kit-1/publish/pub-1/events": () => new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < payload.length; i += 7) controller.enqueue(new TextEncoder().encode(payload.slice(i, i + 7)));
      controller.close();
    } })) });
    const log = vi.spyOn(console, "log");
    const client = modules.client.createStardogClient({ fetchImpl: fake.fetch });
    const result = await client.readEvents("kit-1", "pub-1", { maxMs: 1000 });
    expect(result).toEqual(type === "done" ? "done" : { failed: "bad [redacted] [redacted] [redacted]" });
    for (const secret of [TOKEN, BEARER, "Authorization", "Bearer secret"]) {
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    }
  });

  it("returns null on EOF without a terminal event", async () => {
    const { modules } = await fixture();
    const fake = routes({ "GET /voicebox/kits/k/publish/p/events": { text: 'data: {"type":"progress"}\n\n' } });
    expect(await modules.client.createStardogClient({ fetchImpl: fake.fetch }).readEvents("k", "p", { maxMs: 1000 })).toBeNull();
  });

  it("bounds a stalled stream and cancels its reader", async () => {
    const { modules } = await fixture();
    const cancelled = vi.fn();
    const fake = routes({ "GET /voicebox/kits/k/publish/p/events": () => new Response(new ReadableStream({ cancel: cancelled })) });
    vi.useFakeTimers();
    try {
      const pending = modules.client.createStardogClient({ fetchImpl: fake.fetch }).readEvents("k", "p", { maxMs: 240_000 });
      // Advance virtual time; no test waits on wall-clock time.
      await vi.advanceTimersByTimeAsync(240_000);
      expect(await pending).toBeNull();
      expect(cancelled).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("does not expose credentials or headers from a broken event stream", async () => {
    const { modules } = await fixture();
    const fake = routes({ "GET /voicebox/kits/k/publish/p/events": () => new Response(new ReadableStream({ start(controller) {
      controller.error(new Error(`X-Voicebox-Auth: Bearer ${TOKEN}`));
    } })) });
    await expect(modules.client.createStardogClient({ fetchImpl: fake.fetch }).readEvents("k", "p", { maxMs: 1000 }))
      .rejects.toThrow("Stardog Run events stream failed");
  });

  it("does not expose an upstream echoed credential in an import error", async () => {
    const { modules } = await fixture();
    const dir = testDir("stardog");
    writeFileSync(join(dir, "kit.yaml"), "data: []");
    const fake = routes({ "POST /voicebox/kits/import": { status: 500, text: `Authorization: Bearer ${TOKEN}` } });
    await expect(modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml"], { db: "builddown-kg", graphName: "builddown-kg" }))
      .rejects.toThrow("Stardog Run import answered HTTP 500");
  });
});

describe("Stardog password mode", () => {
  const QUERY_ADDRESS = "https://builddown-dev.stardog.example";
  const USER = "tenant-user";
  const PASSWORD = "SENTINEL-stardog-password";
  const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
  const BASIC = basic(USER, PASSWORD);
  const ALL = "tag:stardog:api:context:all";

  function stubLogin(endpoint = QUERY_ADDRESS, user = USER, password = PASSWORD) {
    vi.stubEnv("KG_STARDOG_ENDPOINT", endpoint);
    vi.stubEnv("KG_STARDOG_USER", user);
    vi.stubEnv("KG_STARDOG_PASSWORD", password);
  }

  async function failure(run: () => Promise<unknown>): Promise<string> {
    const result = await run().then(() => undefined, (err: Error) => err);
    expect(result).toBeInstanceOf(Error);
    return (result as Error).message;
  }

  function expectNoSecret(value: unknown) {
    for (const secret of [PASSWORD, BASIC, BASIC.slice("Basic ".length)]) expect(JSON.stringify(value)).not.toContain(secret);
  }

  it.each([["with no token", ""], ["with a stored token", TOKEN]])("counts with one basic-auth query to the query address, %s", async (_label, token) => {
    const { modules } = await fixture();
    modules.kg.setStardogValues({ token });
    stubLogin();
    const fake = routes().install();
    const count = await modules.client.createStardogClient().countTriples();
    expect(count).toBe(1234);
    expect(fake.calls).toHaveLength(1);
    const [call] = fake.calls;
    expect(call.url.origin).toBe(QUERY_ADDRESS);
    expect(call.path).toBe("/builddown-kg/query");
    expect(call.headers.get("authorization")).toBe(BASIC);
    expect(new URLSearchParams(call.body).get("default-graph-uri")).toBe(ALL);
  });

  it("counts a target in its database with every graph, not the kit alias", async () => {
    const { modules } = await fixture();
    stubLogin();
    const fake = routes({ "POST /other-db/query": { json: { results: { bindings: [{ count: { value: "5" } }] } } } }).install();
    expect(await modules.client.createStardogClient().countTriples({ db: "other-db", graphName: "some-graph" })).toBe(5);
    expect(fake.calls).toHaveLength(1);
    expect(new URLSearchParams(fake.calls[0].body).get("default-graph-uri")).toBe(ALL);
  });

  it.each([["with no token", ""], ["with a stored token", TOKEN]])("counts per graph with the basic header and no default-graph-uri, %s", async (_label, token) => {
    const { modules } = await fixture();
    modules.kg.setStardogValues({ token });
    stubLogin();
    const fake = routes({ "POST /builddown-kg/query": { json: { results: { bindings: [] } } } }).install();
    expect(await modules.client.createStardogClient().countTriplesPerGraph()).toEqual({ db: "builddown-kg", graphs: [] });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].url.origin).toBe(QUERY_ADDRESS);
    expect(fake.calls[0].headers.get("authorization")).toBe(BASIC);
    expect(new URLSearchParams(fake.calls[0].body).has("default-graph-uri")).toBe(false);
  });

  it("trims the values, encodes the password as UTF-8 and reads it again at each call", async () => {
    const { modules } = await fixture();
    stubLogin(` ${QUERY_ADDRESS}/ `, ` ${USER} `, " pässwörd-€ ");
    const fake = routes().install();
    const client = modules.client.createStardogClient();
    await client.countTriples();
    expect(fake.calls[0].url.href).toBe(`${QUERY_ADDRESS}/builddown-kg/query`);
    expect(fake.calls[0].headers.get("authorization")).toBe(basic(USER, "pässwörd-€"));
    vi.stubEnv("KG_STARDOG_PASSWORD", "rotated");
    await client.countTriples();
    expect(fake.calls[1].headers.get("authorization")).toBe(basic(USER, "rotated"));
  });

  it.each([["with no token", ""], ["with a stored token", TOKEN]])("ready sends one ASK query, %s", async (_label, token) => {
    const { modules } = await fixture();
    modules.kg.setStardogValues({ token });
    stubLogin();
    const fake = routes({ "POST /builddown-kg/query": { json: { head: {}, boolean: true } } }).install();
    expect(await modules.client.createStardogClient().ready()).toBeUndefined();
    expect(fake.calls).toHaveLength(1);
    const [call] = fake.calls;
    expect(call.url.origin).toBe(QUERY_ADDRESS);
    expect(call.headers.get("authorization")).toBe(BASIC);
    const form = new URLSearchParams(call.body);
    expect(Object.fromEntries(form)).toEqual({ query: "ASK {}" });
  });

  it("ready throws on a 401 without the password or the header", async () => {
    const { modules } = await fixture();
    stubLogin();
    const log = vi.spyOn(console, "log");
    const error = vi.spyOn(console, "error");
    const warn = vi.spyOn(console, "warn");
    routes({ "POST /builddown-kg/query": { status: 401, text: `${BASIC} ${PASSWORD}` } }).install();
    const message = await failure(() => modules.client.createStardogClient().ready());
    expect(message).toBe("Stardog Run ready query answered HTTP 401");
    expectNoSecret([message, log.mock.calls, error.mock.calls, warn.mock.calls]);
  });

  it("ready fails at the 30-second deadline when the endpoint does not answer", async () => {
    const { modules } = await fixture();
    stubLogin();
    const controller = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    // The deadline expires once the request is out, as it does for a sleeping endpoint.
    const fake = routes({ "POST /builddown-kg/query": (call) => {
      controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      return (hangUntilAborted as (request: FetchCall) => Promise<never>)(call);
    } }).install();
    await expect(modules.client.createStardogClient().ready()).rejects.toThrow("ready query timed out after 30000 ms");
    expect(deadline).toHaveBeenCalledExactlyOnceWith(30_000);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].signal).toBe(controller.signal);
  });

  it("ready refuses a missing database before any request", async () => {
    const { modules } = await fixture();
    modules.kg.setStardogValues({ db: "" });
    stubLogin();
    const fake = routes().install();
    const error = await modules.client.createStardogClient().ready().then(() => undefined, (err: unknown) => err);
    expect(error).toBeInstanceOf(modules.client.StardogConfigError);
    expect((error as Error).message).toBe("Stardog database is not set");
    expect(fake.calls).toHaveLength(0);
  });

  it.each([
    ["is not a URL", "not a url"],
    ["is not HTTPS", "http://query.stardog.example"],
  ])("reports a query address that %s as a configuration error", async (_label, endpoint) => {
    const { modules } = await fixture();
    stubLogin(endpoint);
    await expect(modules.client.createStardogClient().ready()).rejects.toBeInstanceOf(modules.client.StardogConfigError);
  });

  it("refuses a non-HTTPS query address before any request", async () => {
    const { modules } = await fixture();
    stubLogin("http://query.stardog.example");
    const fake = routes().install();
    const client = modules.client.createStardogClient();
    for (const run of [() => client.ready(), () => client.countTriples(), () => client.countTriplesPerGraph()]) {
      const message = await failure(run);
      expect(message).toMatch(/HTTPS/);
      expectNoSecret(message);
    }
    expect(fake.calls).toHaveLength(0);
  });

  describe("stardogEndpointProblem", () => {
    it.each([
      ["not https", "http://query.stardog.example", ["query.stardog.example"]],
      ["carrying a user and a password", "https://tenant-user:hunter2@query.stardog.example", ["tenant-user", "hunter2", "query.stardog.example"]],
      ["not a URL", "not-a-url-sentinel", ["not-a-url-sentinel"]],
    ])("returns a text for an endpoint that is %s, naming no part of it", async (_label, endpoint, parts) => {
      const { modules } = await fixture();
      stubLogin(endpoint);
      const fake = routes().install();
      const problem = modules.client.stardogEndpointProblem();
      expect(typeof problem).toBe("string");
      expect((problem as string).length).toBeGreaterThan(0);
      for (const part of parts) expect(problem as string).not.toContain(part);
      expect(fake.calls).toHaveLength(0);
    });

    it("returns undefined for a valid endpoint and makes no request", async () => {
      const { modules } = await fixture();
      stubLogin();
      const fake = routes().install();
      expect(modules.client.stardogEndpointProblem()).toBeUndefined();
      expect(fake.calls).toHaveLength(0);
    });

    it("returns undefined when password mode is off, even with a bad endpoint", async () => {
      const { modules } = await fixture();
      stubLogin("http://query.stardog.example", "", "");
      expect(modules.kg.getStardogValues().passwordMode).toBe(false);
      expect(modules.client.stardogEndpointProblem()).toBeUndefined();
    });
  });

  const SCHEMA_GRAPH = "tag:stardog:api:context:schema";
  const CARDS_GRAPH = "tag:builddown:kg:cards";

  /** The package shape of a real refresh: the ontology, one part, the cards and the card fields. */
  function writePackage(dir: string, kit?: unknown): string[] {
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "kit.yaml"), JSON.stringify(kit ?? {
      data: [
        { file: "ontology.ttl", graph: SCHEMA_GRAPH },
        { file: "data/issues.nt", graph: "https://kg.example/issues" },
        { file: "data/cards.nt", graph: "https://kg.example/cards" },
        { file: "data/card-fields.nt", graph: "https://kg.example/card-fields" },
      ],
      // Password mode does not apply these; a request carrying one would fail the route table.
      options: { "search.semantic.index.contexts.filter": CARDS_GRAPH },
    }));
    const contents: Record<string, string> = {
      "ontology.ttl": "ontology",
      "data/issues.nt": "issues",
      "data/cards.nt": "cards",
      "data/card-fields.nt": "card-fields",
    };
    for (const [file, body] of Object.entries(contents)) writeFileSync(join(dir, file), body);
    return ["kit.yaml", ...Object.keys(contents)];
  }

  function directRoutes(overrides: Parameters<typeof fakeFetch>[0] = {}) {
    return routes({
      "POST /builddown-kg/update": { status: 204 },
      "PUT /builddown-kg": { status: 201 },
      ...overrides,
    });
  }

  it.each([["with no token", ""], ["with a stored token", TOKEN]])(
    "loads the package with one clear and one PUT per graph in list order, %s", async (_label, token) => {
      const { modules } = await fixture();
      modules.kg.setStardogValues({ token });
      stubLogin();
      const dir = testDir("stardog-password");
      const files = writePackage(dir);
      expect(modules.kg.getStardogValues().passwordMode).toBe(true);
      const fake = directRoutes().install();
      const client = modules.client.createStardogClient({ fetchImpl: fake.fetch });
      const handle = await client.startImport(dir, files, { db: "builddown-kg", graphName: "builddown-kg" });
      expect(handle).toEqual({ kitId: "direct", publishId: "direct" });
      // The cards graph is a contract value with the control plane (CON-376).
      expect(modules.client.STARDOG_CARDS_GRAPH).toBe(CARDS_GRAPH);
      expect(fake.calls.map(c => `${c.method} ${c.path}`)).toEqual([
        "POST /builddown-kg/update",
        "PUT /builddown-kg", "PUT /builddown-kg", "PUT /builddown-kg", "PUT /builddown-kg",
      ]);
      // Every request goes to the query address: no console and no platform call.
      for (const call of fake.calls) expect(call.url.origin).toBe(QUERY_ADDRESS);
      const [clear, ...puts] = fake.calls;
      expect(new URLSearchParams(clear.body).get("update")).toBe("CLEAR SILENT ALL");
      expect(clear.headers.get("authorization")).toBe(BASIC);
      expect(clear.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
      expect(puts.map(c => c.url.searchParams.get("graph"))).toEqual([
        SCHEMA_GRAPH, "https://kg.example/issues", CARDS_GRAPH, "https://kg.example/card-fields",
      ]);
      expect(puts.map(c => c.headers.get("content-type"))).toEqual([
        "text/turtle", "application/n-triples", "application/n-triples", "application/n-triples",
      ]);
      expect(puts.map(c => c.headers.get("authorization"))).toEqual([BASIC, BASIC, BASIC, BASIC]);
      expect(puts.map(c => c.body)).toEqual(["ontology", "issues", "cards", "card-fields"]);
      // The kit's options are not applied: no request carries them.
      expect(fake.calls.map(c => `${c.body} ${JSON.stringify(Object.fromEntries(c.headers))}`).join("\n")).not.toContain("search.semantic");
    });

  it.each([["with no token", ""], ["with a stored token", TOKEN]])(
    "loads every file of one graph in a single PUT, so no file replaces another, %s", async (_label, token) => {
      const { modules } = await fixture();
      modules.kg.setStardogValues({ token });
      stubLogin();
      const dir = testDir("stardog-password");
      mkdirSync(join(dir, "data"), { recursive: true });
      // Two tracker parts rolled into one graph, a shape the token import merges too.
      writeFileSync(join(dir, "kit.yaml"), JSON.stringify({ data: [
        { file: "data/issues.nt", graph: "https://kg.example/issues" },
        { file: "data/again.nt", graph: "https://kg.example/issues" },
        { file: "data/projects.nt", graph: "https://kg.example/projects" },
      ] }));
      // The first file has no final newline, so the joined body must add one between the files.
      writeFileSync(join(dir, "data/issues.nt"), "<urn:a> <urn:b> <urn:c> .");
      writeFileSync(join(dir, "data/again.nt"), "<urn:d> <urn:e> <urn:f> .");
      writeFileSync(join(dir, "data/projects.nt"), "<urn:g> <urn:h> <urn:i> .\n");
      const fake = directRoutes().install();
      await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(
        dir, ["kit.yaml", "data/issues.nt", "data/again.nt", "data/projects.nt"], { db: "builddown-kg", graphName: "builddown-kg" },
      );
      expect(fake.calls.map(c => `${c.method} ${c.path}`)).toEqual([
        "POST /builddown-kg/update", "PUT /builddown-kg", "PUT /builddown-kg",
      ]);
      const [, ...puts] = fake.calls;
      expect(puts.map(c => c.url.searchParams.get("graph"))).toEqual(["https://kg.example/issues", "https://kg.example/projects"]);
      expect(puts.map(c => c.headers.get("content-type"))).toEqual(["application/n-triples", "application/n-triples"]);
      expect(puts.map(c => c.body)).toEqual([
        "<urn:a> <urn:b> <urn:c> .\n<urn:d> <urn:e> <urn:f> .",
        "<urn:g> <urn:h> <urn:i> .\n",
      ]);
    });

  it.each([["with no token", ""], ["with a stored token", TOKEN]])("answers done for the events without a request, %s", async (_label, token) => {
    const { modules } = await fixture();
    modules.kg.setStardogValues({ token });
    stubLogin();
    const fake = routes().install();
    expect(await modules.client.createStardogClient({ fetchImpl: fake.fetch }).readEvents("direct", "direct", { maxMs: 1000 })).toBe("done");
    expect(fake.calls).toHaveLength(0);
  });

  it.each([["with no token", ""], ["with a stored token", TOKEN]])("answers done for a direct load after the password variables are removed, %s", async (_label, token) => {
    const { modules } = await fixture();
    modules.kg.setStardogValues({ token });
    stubLogin(QUERY_ADDRESS, "", "");
    expect(modules.kg.getStardogValues().passwordMode).toBe(false);
    const fake = routes().install();
    expect(await modules.client.createStardogClient({ fetchImpl: fake.fetch }).readEvents("direct", "direct", { maxMs: 1000 })).toBe("done");
    expect(fake.calls).toHaveLength(0);
  });

  it.each([
    ["with no token", "", "Stardog Run token is not set", false],
    ["with a stored token", TOKEN, "Stardog import needs token mode", true],
  ])("does not answer done for a platform kit id, %s", async (_label, token, expected, isConfigError) => {
    const { modules } = await fixture();
    modules.kg.setStardogValues({ token });
    stubLogin();
    const fake = routes().install();
    const error = await modules.client.createStardogClient({ fetchImpl: fake.fetch }).readEvents("kit-1", "pub-1", { maxMs: 1000 })
      .then(() => undefined, (err: unknown) => err);
    expect(error).toMatchObject({ message: expected });
    expect(error instanceof modules.client.StardogConfigError).toBe(isConfigError);
    expect(modules.client.isStardogConfigFailure(error)).toBe(true);
    expect(fake.calls).toHaveLength(0);
  });

  it("does not take another error or a non-error value for a configuration failure", async () => {
    const { modules } = await fixture();
    expect(modules.client.isStardogConfigFailure(new Error("Stardog Run events request failed"))).toBe(false);
    expect(modules.client.isStardogConfigFailure("Stardog Run token is not set")).toBe(false);
  });

  it.each([["a set", "builddown-kg"], ["an empty", ""]])("ready queries the target's database with %s stored database", async (_label, stored) => {
    const { modules } = await fixture();
    modules.kg.setStardogValues({ db: stored });
    stubLogin();
    const fake = routes({ "POST /other-db/query": { json: { head: {}, boolean: true } } }).install();
    await modules.client.createStardogClient().ready({ db: "other-db", graphName: "some-graph" });
    expect(fake.calls.map(c => `${c.method} ${c.path}`)).toEqual(["POST /other-db/query"]);
  });

  it.each([
    ["a tag: graph for a .nt file", { file: "data/issues.nt", graph: SCHEMA_GRAPH }, "Stardog Run import kit.yaml has an invalid data graph"],
    ["a tag: graph for the cards file", { file: "data/cards.nt", graph: CARDS_GRAPH }, "Stardog Run import kit.yaml has an invalid data graph"],
    ["a non-schema graph for ontology.ttl", { file: "ontology.ttl", graph: "https://kg.example/ontology" }, "Stardog Run import kit.yaml has an invalid ontology graph"],
    ["a plain string entry", "data/issues.nt", "Stardog Run import kit.yaml has an invalid data entry"],
    ["an entry with no file", { graph: "https://kg.example/issues" }, "Stardog Run import kit.yaml has an invalid data entry"],
    ["an entry with no graph", { file: "data/issues.nt" }, "Stardog Run import kit.yaml has an invalid data entry"],
    ["an unknown file type", { file: "data/readme.txt", graph: "https://kg.example/readme" }, "Stardog Run import kit.yaml has an invalid data file"],
    ["a file name with ..", { file: "data/..nt", graph: "https://kg.example/issues" }, "Stardog Run import kit.yaml has an invalid data file"],
  ])("refuses %s before any request", async (_label, entry, expected) => {
    const { modules } = await fixture();
    stubLogin();
    const dir = testDir("stardog-password");
    writePackage(dir, { data: [entry] });
    const fake = directRoutes().install();
    await expect(modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml"], { db: "builddown-kg", graphName: "builddown-kg" }))
      .rejects.toThrow(expected);
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses a kit.yaml with no data list before any request", async () => {
    const { modules } = await fixture();
    stubLogin();
    const dir = testDir("stardog-password");
    writeFileSync(join(dir, "kit.yaml"), "other: []\n");
    const fake = directRoutes().install();
    await expect(modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml"], { db: "builddown-kg", graphName: "builddown-kg" }))
      .rejects.toThrow("Stardog Run import kit.yaml has no data list");
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses a missing file before the clear, so the database is not emptied", async () => {
    const { modules } = await fixture();
    stubLogin();
    const dir = testDir("stardog-password");
    writePackage(dir);
    rmSync(join(dir, "data/cards.nt"));
    const fake = directRoutes().install();
    await expect(modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, ["kit.yaml"], { db: "builddown-kg", graphName: "builddown-kg" }))
      .rejects.toThrow(/ENOENT/);
    expect(fake.calls).toHaveLength(0);
  });

  it("names the refused file and the database state without the response body or a credential", async () => {
    const { modules } = await fixture();
    stubLogin();
    const dir = testDir("stardog-password");
    const files = writePackage(dir);
    const fake = directRoutes({
      // The first file loads; the second is refused, and no later file is sent.
      "PUT /builddown-kg": [{ status: 201 }, { status: 403, text: `forbidden ${BASIC} ${PASSWORD} ${TOKEN} ${BEARER}` }],
    }).install();
    let message = "";
    try {
      await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, files, { db: "builddown-kg", graphName: "builddown-kg" });
    } catch (err) { message = (err as Error).message; }
    expect(message).toContain("Stardog load answered HTTP 403");
    expect(message).toContain("data/issues.nt");
    expect(message.endsWith("; the KG graphs were cleared and Stardog has no good graph until a new import passes")).toBe(true);
    expect(message).not.toContain("forbidden");
    for (const secret of [TOKEN, BEARER, PASSWORD, BASIC]) expect(message).not.toContain(secret);
    expect(fake.calls.map(c => `${c.method} ${c.path}`)).toEqual([
      "POST /builddown-kg/update", "PUT /builddown-kg", "PUT /builddown-kg",
    ]);
  });

  it("names the file and the database state when a PUT times out, without the raw abort reason", async () => {
    const { modules } = await fixture();
    stubLogin();
    const dir = testDir("stardog-password");
    const files = writePackage(dir);
    const original = AbortSignal.timeout.bind(AbortSignal);
    let calls = 0;
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      if (ms === 720_000) return original(ms);
      if (ms !== 300_000) throw new Error(`unexpected deadline ${ms}`);
      // The clear keeps a real deadline; the first PUT's signal aborts at once.
      if (++calls !== 2) return original(ms);
      const controller = new AbortController();
      queueMicrotask(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
      return controller.signal;
    });
    const fake = directRoutes({ "PUT /builddown-kg": hangUntilAborted }).install();
    let message = "";
    try {
      await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, files, { db: "builddown-kg", graphName: "builddown-kg" });
    } catch (err) { message = (err as Error).message; }
    expect(message).toBe("Stardog load timed out after 300000 ms for ontology.ttl; the KG graphs were cleared and Stardog has no good graph until a new import passes");
    expect(deadline).toHaveBeenCalledTimes(3);
    expectNoSecret(message);
  });

  it("names the file and the database state on a transport fault, without the raw error", async () => {
    const { modules } = await fixture();
    stubLogin();
    const dir = testDir("stardog-password");
    const files = writePackage(dir);
    const fake = directRoutes({ "PUT /builddown-kg": () => { throw new Error(`socket hang up ${PASSWORD} ${BASIC}`); } }).install();
    let message = "";
    try {
      await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, files, { db: "builddown-kg", graphName: "builddown-kg" });
    } catch (err) { message = (err as Error).message; }
    expect(message).toBe("Stardog load request failed: transport error for ontology.ttl; the KG graphs were cleared and Stardog has no good graph until a new import passes");
    expectNoSecret(message);
  });

  it("starts one total deadline, then gives the clear and each PUT their own 5 minute deadline just before its request", async () => {
    const { modules } = await fixture();
    stubLogin();
    const dir = testDir("stardog-password");
    const files = writePackage(dir);
    const order: (number | string)[] = [];
    const original = AbortSignal.timeout.bind(AbortSignal);
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      order.push(ms);
      return original(ms);
    });
    const fake = directRoutes({
      "POST /builddown-kg/update": () => { order.push("clear"); return { status: 204 }; },
      "PUT /builddown-kg": () => { order.push("put"); return { status: 201 }; },
    }).install();
    await modules.client.createStardogClient({ fetchImpl: fake.fetch }).startImport(dir, files, { db: "builddown-kg", graphName: "builddown-kg" });
    expect(deadline).toHaveBeenCalledTimes(6);
    expect(order).toEqual([720_000, 300_000, "clear", 300_000, "put", 300_000, "put", 300_000, "put", 300_000, "put"]);
    // Every request has its own signal, created just before that request.
    expect(fake.calls.every(c => c.signal !== undefined)).toBe(true);
    expect(new Set(fake.calls.map(c => c.signal)).size).toBe(5);
  });

  /** The total deadline is the returned controller's signal; each request keeps a real one. */
  function stubTotalDeadline(): AbortController {
    const total = new AbortController();
    const original = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      if (ms === 720_000) return total.signal;
      if (ms !== 300_000) throw new Error(`unexpected deadline ${ms}`);
      return original(ms);
    });
    return total;
  }

  const expire = (total: AbortController) => total.abort(new DOMException(`${PASSWORD} ${BASIC}`, "TimeoutError"));
  const TOTAL_TIMED_OUT = "Stardog load timed out after 720000 ms in total";
  const NO_GOOD_GRAPH = "; the KG graphs were cleared and Stardog has no good graph until a new import passes";
  const hang = hangUntilAborted as (request: FetchCall) => Promise<never>;

  async function loadFailure(overrides: Parameters<typeof fakeFetch>[0]) {
    const { modules } = await fixture();
    stubLogin();
    const dir = testDir("stardog-password");
    const files = writePackage(dir);
    const fake = directRoutes(overrides).install();
    const message = await failure(() => modules.client.createStardogClient().startImport(dir, files, { db: "builddown-kg", graphName: "builddown-kg" }));
    expectNoSecret(message);
    return { message, requests: fake.calls.map(c => `${c.method} ${c.path}`) };
  }

  it("aborts the signal of the clear and of each PUT when the total deadline aborts", async () => {
    const { modules } = await fixture();
    stubLogin();
    const dir = testDir("stardog-password");
    const files = writePackage(dir);
    const total = stubTotalDeadline();
    const fake = directRoutes().install();
    await modules.client.createStardogClient().startImport(dir, files, { db: "builddown-kg", graphName: "builddown-kg" });
    expect(fake.calls.map(c => c.signal?.aborted)).toEqual([false, false, false, false, false]);
    expire(total);
    expect(fake.calls.map(c => c.signal?.aborted)).toEqual([true, true, true, true, true]);
  });

  it("sends no request and warns nothing when the total deadline ends before the clear", async () => {
    expire(stubTotalDeadline());
    expect(await loadFailure({})).toEqual({ message: TOTAL_TIMED_OUT, requests: [] });
  });

  it("says the graphs may be cleared when the total deadline ends during the clear", async () => {
    const total = stubTotalDeadline();
    const result = await loadFailure({ "POST /builddown-kg/update": (call) => { expire(total); return hang(call); } });
    expect(result).toEqual({ message: `${TOTAL_TIMED_OUT}; the KG graphs may be cleared`, requests: ["POST /builddown-kg/update"] });
  });

  it("sends no PUT when the total deadline ends after the accepted clear", async () => {
    const total = stubTotalDeadline();
    const result = await loadFailure({ "POST /builddown-kg/update": () => { expire(total); return { status: 204 }; } });
    expect(result).toEqual({ message: `${TOTAL_TIMED_OUT}${NO_GOOD_GRAPH}`, requests: ["POST /builddown-kg/update"] });
  });

  it("sends no later PUT when the total deadline ends during a PUT", async () => {
    const total = stubTotalDeadline();
    const result = await loadFailure({ "PUT /builddown-kg": (call) => { expire(total); return hang(call); } });
    expect(result).toEqual({ message: `${TOTAL_TIMED_OUT}${NO_GOOD_GRAPH}`, requests: ["POST /builddown-kg/update", "PUT /builddown-kg"] });
  });

  it("uses the total's text when a request's own deadline has ended too", async () => {
    const total = new AbortController();
    const own = new AbortController();
    const original = AbortSignal.timeout.bind(AbortSignal);
    let requests = 0;
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      if (ms === 720_000) return total.signal;
      // The second request deadline is the first PUT's.
      return ++requests === 2 ? own.signal : original(ms);
    });
    const result = await loadFailure({ "PUT /builddown-kg": (call) => { own.abort(); expire(total); return hang(call); } });
    expect(result.message).toBe(`${TOTAL_TIMED_OUT}${NO_GOOD_GRAPH}`);
  });

  it("succeeds when the total deadline ends after the last PUT was accepted", async () => {
    const { modules } = await fixture();
    stubLogin();
    const dir = testDir("stardog-password");
    const files = writePackage(dir);
    const total = stubTotalDeadline();
    let puts = 0;
    directRoutes({ "PUT /builddown-kg": () => { if (++puts === 4) expire(total); return { status: 201 }; } }).install();
    await expect(modules.client.createStardogClient().startImport(dir, files, { db: "builddown-kg", graphName: "builddown-kg" }))
      .resolves.toEqual({ kitId: "direct", publishId: "direct" });
  });

  // The redaction path is token mode only, so the blank user keeps password mode off with a password set.
  it.each([
    ["an echoed Basic header", `bad ${BASIC} end`],
    ["an echoed password", `bad ${PASSWORD} end`],
  ])("redacts %s in an import failure", async (_label, detail) => {
    const { modules } = await fixture();
    stubLogin(QUERY_ADDRESS, "", PASSWORD);
    const fake = routes({ "GET /voicebox/kits/k/publish/p/events": { text: `data: ${JSON.stringify({ type: "failed", error: detail })}\n\n` } });
    const result = await modules.client.createStardogClient({ fetchImpl: fake.fetch }).readEvents("k", "p", { maxMs: 1000 });
    expect(result).toEqual({ failed: "bad [redacted] end" });
    expectNoSecret(result);
  });

  // A password that shares text with a redaction pattern must not stop either match.
  it.each([
    ["Basic", "bad Basic dXNlcjpwYXNz end"],
    ["a", "Basic dXNlcjpwYXNz"],
    ["left Basic right", "bad left Basic right end"],
    ["left-authorization-right", "bad left-authorization-right"],
    ["unused", "bad Basic Basic dXNlcjpwYXNz end"],
  ])("leaks nothing when the password is %s", async (password, detail) => {
    const { modules } = await fixture();
    stubLogin(QUERY_ADDRESS, "", password);
    const fake = routes({ "GET /voicebox/kits/k/publish/p/events": { text: `data: ${JSON.stringify({ type: "failed", error: detail })}\n\n` } });
    const result = await modules.client.createStardogClient({ fetchImpl: fake.fetch }).readEvents("k", "p", { maxMs: 1000 });
    const failed = (result as { failed: string }).failed;
    for (const secret of ["dXNlcjpwYXNz", "left", "right"]) expect(failed).not.toContain(secret);
    expect(failed).toContain("[redacted]");
  });
});
