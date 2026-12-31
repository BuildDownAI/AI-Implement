import { VALID_CPUS, PERFORMANCE_MIN_MB_PER_CPU } from "../fly-machine-sizing.js";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { createModelProtectedSecrets } from "../model-protected-secrets.js";
import { createModelSessionKeyProvider } from "../model-session-keys.js";
import { createModelSessionStore } from "../model-session-store.js";
import type * as AdminModule from "../admin.js";
import type { SelfDeployClient } from "../restate/self-deploy.js";
import { SETUP_CHECK_GROUP_LABELS, setupCommandFor, type SetupCheckProgress, type SetupCheckRun } from "../setup-checks/index.js";
import { FakeProvider } from "./providers/fake.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { resolveRepoFieldValue } from "../providers/ticketing-config.js";
import type { RepoMapping } from "../config.js";
import type { AIImplementSnapshot } from "../providers/types.js";
import { makeIssue, makeMapping, makeProvider, makeRegistry, makeScopedInstallationToken } from "./helpers/builders.js";
import { fakeFetch } from "./helpers/fake-fetch.js";
import { testDb, type LoadedModules, type TestDb } from "./helpers/test-db.js";
import { testDir } from "./helpers/test-dir.js";

const notifyTextMock = vi.hoisted(() => vi.fn(async (_webhookUrl: string, _message: string) => {}));
vi.mock("../notify.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../notify.js")>()),
  notifyText: notifyTextMock,
}));

const fetchMachineLogsMock = vi.hoisted(() => vi.fn<() => Promise<string>>());
const destroyMachineMock = vi.hoisted(() => vi.fn(async () => {}));
const listMachinesMock = vi.hoisted(() => vi.fn<() => Promise<import("../fly-machines.js").Machine[]>>(async () => []));
// An issue run's session machine as Fly's API returns it, created a minute ago; its age is what a destroy records.
const getMachineMock = vi.hoisted(() => vi.fn(async (_t: string, _a: string, id: string): Promise<import("../fly-machines.js").Machine> => {
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  return {
    id, name: `session-${id}`, state: "stopped", region: "iad", created_at: createdAt, updated_at: createdAt,
    config: { image: "registry.fly.io/ai-implement-sessions:latest", metadata: {} },
  };
}));
vi.mock("../fly-machines.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fly-machines.js")>()),
  fetchMachineLogs: fetchMachineLogsMock,
  destroyMachine: destroyMachineMock,
  getMachine: getMachineMock,
  listMachines: listMachinesMock,
}));

vi.mock("../workflow-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workflow-sync.js")>()),
  syncWorkflowTemplates: vi.fn(),
  classifySyncError: (err: unknown) => ({
    category: "unknown",
    message: err instanceof Error ? err.message : String(err),
  }),
}));

// getAvailability() is module state the poll loop populates. Mocking that one export
// keeps the rest of the module real and lets the route's passthrough be exercised
// without an App-token mint or a network call.
const availabilityMock = vi.hoisted(() =>
  vi.fn((): import("../deploy-availability.js").DeploymentAvailability | null => null),
);
vi.mock("../deploy-availability.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../deploy-availability.js")>()),
  getAvailability: availabilityMock,
}));

const mintSourceTokenOrJwtMock = vi.hoisted(() => vi.fn());
const getScopedInstallationTokenMock = vi.hoisted(() => vi.fn());
const fetchRepoTarballMock = vi.hoisted(() => vi.fn());
const extractSourceMock = vi.hoisted(() => vi.fn());
vi.mock("../deploy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../deploy.js")>();
  return {
    ...actual,
    extractSource: extractSourceMock,
  };
});
const getInstallationTokenMock = vi.hoisted(() =>
  vi.fn<typeof import("../github-app-auth.js").getInstallationToken>(async () => "gh-token-mock"),
);
vi.mock("../github-app-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github-app-auth.js")>()),
  mintSourceTokenOrJwt: mintSourceTokenOrJwtMock,
  getInstallationToken: getInstallationTokenMock,
  getScopedInstallationToken: getScopedInstallationTokenMock,
}));

const listRepoBranchesAndTagsMock = vi.hoisted(() => vi.fn());
const getRepoDefaultBranchMock = vi.hoisted(() => vi.fn());
const cancelWorkflowRunMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../github.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github.js")>()),
  listRepoBranchesAndTags: listRepoBranchesAndTagsMock,
  getRepoDefaultBranch: getRepoDefaultBranchMock,
  fetchRepoTarball: fetchRepoTarballMock,
  cancelWorkflowRun: cancelWorkflowRunMock,
}));

const readLocalJobLogsMock = vi.hoisted(() => vi.fn());
vi.mock("../local-job-logs.js", () => ({
  readLocalJobLogs: readLocalJobLogsMock,
}));

// The reviewFixLifecycle="restate" enablement check (AII-804) probes the dispatch-ref
// workflow's capabilities the same way the review-fix dispatcher itself does; mocked here
// so the save-boundary tests below don't depend on real network access.
const resolveWorkflowCapabilitiesMock = vi.hoisted(() => vi.fn());
vi.mock("../workflow-probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workflow-probe.js")>()),
  resolveWorkflowCapabilities: resolveWorkflowCapabilitiesMock,
}));

// Calls through by default; the status-route 500 test makes the factory throw once.
const createModelSessionStoreMock = vi.hoisted(() => vi.fn());
vi.mock("../model-session-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../model-session-store.js")>();
  createModelSessionStoreMock.mockImplementation(actual.createModelSessionStore);
  return { ...actual, createModelSessionStore: createModelSessionStoreMock };
});

function makeFakeRegistry(provider: FakeProvider): ProviderRegistry {
  // Mappings default to the linear tracker; snapshot merging matches on provider id.
  Object.defineProperty(provider, "id", { value: "linear", configurable: true });
  return {
    forMapping: async () => provider,
    forAllMappings: async () => [provider],
    invalidate: () => {},
  } as unknown as ProviderRegistry;
}

class MockRequest extends EventEmitter {
  url?: string;
  method?: string;
  headers: Record<string, string>;

  constructor(url: string, method: string, headers: Record<string, string> = {}, body?: string) {
    super();
    this.url = url;
    this.method = method;
    this.headers = headers;
    // Like a paused real stream, hold the body until a reader attaches: an async gate (the
    // control-plane token check) reads it several ticks after construction.
    const release = (event: string | symbol): void => {
      if (event !== "data" && event !== "end") return;
      this.off("newListener", release);
      process.nextTick(() => {
        if (body) this.emit("data", Buffer.from(body));
        this.emit("end");
      });
    };
    this.on("newListener", release);
  }
}

class MockResponse {
  statusCode = 200;
  headers: Record<string, string> = {};
  body = "";
  private resolver!: () => void;
  done = new Promise<void>((resolve) => { this.resolver = resolve; });

  writeHead(statusCode: number, headers: Record<string, string>): this {
    this.statusCode = statusCode;
    this.headers = headers;
    return this;
  }

  end(chunk?: string): void {
    this.body = chunk ?? "";
    this.resolver();
  }
}

const loaders = {
  admin: () => import("../admin.js"),
  adminSession: () => import("../admin-session.js"),
  accessEntries: () => import("../access-entries.js"),
  accessAudit: () => import("../access-audit.js"),
  accessGrants: () => import("../access-page-grants.js"),
  config: () => import("../config.js"),
  dedup: () => import("../dedup.js"),
  log: () => import("../log.js"),
  queue: () => import("../workflow-sync-queue.js"),
  dispatchBreaker: () => import("../dispatch-breaker.js"),
  dispatchAdmission: () => import("../dispatch-admission.js"),
  orchestratorSettings: () => import("../orchestrator-settings.js"),
  kgGraphSource: () => import("../kg-graph-source.js"),
  filesystemProvider: () => import("../providers/filesystem.js"),
  deployHold: () => import("../deploy-hold.js"),
  deployPolicy: () => import("../deploy-policy.js"),
  deployNotify: () => import("../deploy-notify.js"),
  retention: () => import("../restate/retention.js"),
  githubErrors: () => import("../github-errors.js"),
  toolsClient: () => import("../restate/tools-client.js"),
  agentConfigStore: () => import("../agent-config-store.js"),
};

type Modules = LoadedModules<typeof loaders>;

let db: TestDb<typeof loaders>;
let modules: Modules;
let admin: Modules["admin"];
let config: Modules["config"];
let dedup: Modules["dedup"];
let log: Modules["log"];
let queue: Modules["queue"];
let adminSession: Modules["adminSession"];
let accessEntries: Modules["accessEntries"];
let accessAudit: Modules["accessAudit"];
let accessGrants: Modules["accessGrants"];
let provider: FakeProvider;

beforeEach(async () => {
  // Nothing here reaches the network: a test whose code does gets this empty table and fails.
  fakeFetch({}).install();
  // Armed per test by the KG-manifest tests; reset so one test's answers never reach the next.
  for (const mock of [getScopedInstallationTokenMock, getRepoDefaultBranchMock, fetchRepoTarballMock, extractSourceMock]) mock.mockReset();
  db = await testDb({ modules: loaders, mode: "memory" });
  modules = db.modules;
  ({ admin, config, dedup, log, queue, adminSession, accessEntries, accessAudit, accessGrants } = modules);
  modules.orchestratorSettings.resetRunnerBackendCache();
  // The tools-client cache is module state, and this suite keeps modules loaded between tests;
  // without the reset one test's discovery catalogue would answer the next test's name check.
  modules.toolsClient.resetToolOperationCache();
  provider = new FakeProvider();
  // Every /api/* request re-checks the signed-in identity and requires Admin, and only a listed
  // address can be one — a domain-only list would admit the suite's identity as a user and 403 it.
  process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
  process.env.OAUTH_ALLOWED_EMAILS = "ada@eudoxus.ai";
  accessEntries.refreshEffectiveAllowlist();
});

function adminConfig(accessCode: string | null): Parameters<typeof admin.handleAdminRequest>[2] {
  return {
    adminAccessCode: accessCode,
    flySessionsToken: null,
    flySessionsApp: null,
    flySessionsRegion: null,
    githubAppId: "test-app-id",
    githubAppPrivateKey: "test-private-key",
  };
}

async function request(url: string, method: string, accessCode: string | null, body?: unknown, token?: string): Promise<{ statusCode: number; body: string }> {
  let requestBody = body;
  if (
    url === "/api/mappings" &&
    method === "POST" &&
    requestBody &&
    typeof requestBody === "object" &&
    !Array.isArray(requestBody) &&
    "teamKey" in requestBody &&
    "owner" in requestBody &&
    "repo" in requestBody &&
    !("defaultBranch" in requestBody)
  ) {
    // Existing mapping tests pre-date the required defaultBranch field; keep them focused on their original assertions.
    requestBody = { defaultBranch: "main", ...requestBody };
  }
  return requestRaw(url, method, accessCode, requestBody, token);
}

async function requestRaw(url: string, method: string, accessCode: string | null, body?: unknown, token?: string): Promise<{ statusCode: number; body: string }> {
  const req = new MockRequest(url, method, token ? { authorization: `Bearer ${token}` } : {}, body === undefined ? undefined : JSON.stringify(body));
  const res = new MockResponse();
  admin.handleAdminRequest(req as never, res as never, adminConfig(accessCode), makeFakeRegistry(provider));
  await res.done;
  return { statusCode: res.statusCode, body: res.body };
}

async function requestWithConfig(
  url: string,
  method: string,
  token: string,
  cfg: Parameters<typeof admin.handleAdminRequest>[2],
): Promise<{ statusCode: number; body: string }> {
  const req = new MockRequest(url, method, { authorization: `Bearer ${token}` });
  const res = new MockResponse();
  admin.handleAdminRequest(req as never, res as never, cfg, makeFakeRegistry(provider));
  await res.done;
  return { statusCode: res.statusCode, body: res.body };
}

async function requestWithDeps(
  url: string,
  method: string,
  token: string,
  deps: Parameters<typeof admin.handleAdminRequest>[4],
  body?: unknown,
): Promise<{ statusCode: number; body: string }> {
  const req = new MockRequest(url, method, { authorization: `Bearer ${token}` }, body === undefined ? undefined : JSON.stringify(body));
  const res = new MockResponse();
  admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), deps);
  await res.done;
  return { statusCode: res.statusCode, body: res.body };
}

async function requestWithRegistry(
  url: string,
  method: string,
  token: string | undefined,
  registry: ProviderRegistry,
  body?: unknown,
): Promise<{ statusCode: number; body: string }> {
  const req = new MockRequest(url, method, token ? { authorization: `Bearer ${token}` } : {}, body === undefined ? undefined : JSON.stringify(body));
  const res = new MockResponse();
  admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), registry);
  await res.done;
  return { statusCode: res.statusCode, body: res.body };
}

async function login(accessCode: string): Promise<string> {
  const res = await request("/api/auth", "POST", accessCode, { code: accessCode });
  return JSON.parse(res.body).token as string;
}

/** A save's refusal: a 400 whose `field` is the setting's body key, and whose `error` names it by the label the admin UI shows. */
function expectRefusal(res: { statusCode: number; body: string }, field: AdminModule.MappingRefusalField): void {
  expect(res.statusCode).toBe(400);
  const refusal = JSON.parse(res.body) as { error: string; field: string };
  expect(refusal.field).toBe(field);
  expect(refusal.error).toContain(admin.MAPPING_FIELD_LABELS[field]);
}

const RETIRED_GRANT_FIELD = ["allowed", "Project", "Keys"].join("");

describe("admin auth", () => {
  it("returns a token on correct access code", async () => {
    const res = await request("/api/auth", "POST", "secret", { code: "secret" });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).token).toBeTruthy();
  });

  it("returns 403 on wrong access code", async () => {
    const res = await request("/api/auth", "POST", "secret", { code: "wrong" });
    expect(res.statusCode).toBe(403);
  });

  it("returns 403 when access-code login is disabled (adminAccessCode is null)", async () => {
    const res = await requestRaw("/api/auth", "POST", null, { code: "anything" });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error).toMatch(/disabled/);
  });

  it("a null code cannot bypass a disabled access code", async () => {
    const res = await requestRaw("/api/auth", "POST", null, { code: null });
    expect(res.statusCode).toBe(403);
  });

  it("returns 401 on protected routes without token", async () => {
    const res = await request("/api/mappings", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("serves the SPA shell for GET /admin, ignoring any query string (e.g. the OAuth ?auth_error= redirect)", async () => {
    // Control: the bare path serves the shell.
    const plain = await requestRaw("/admin", "GET", "secret");
    expect(plain.statusCode).toBe(200);
    expect(plain.body).toContain('id="login-page"');

    // Regression: a query string must not cause a 404 — the callback's failure redirect lands here.
    const withQuery = await requestRaw("/admin?auth_error=denied", "GET", "secret");
    expect(withQuery.statusCode).toBe(200);
    expect(withQuery.body).toContain('id="login-page"');
  });

  it("session token survives a module reload (simulates server restart)", async () => {
    const token = await login("secret");

    const { admin: admin2 } = await db.reopen();

    const req = new MockRequest("/api/mappings", "GET", { authorization: `Bearer ${token}` });
    const res = new MockResponse();
    admin2.handleAdminRequest(req as never, res as never, {
      adminAccessCode: "secret",
      flySessionsToken: null,
      flySessionsApp: null,
      flySessionsRegion: null,
      githubAppId: "test",
      githubAppPrivateKey: "test",
    }, makeFakeRegistry(provider));
    await res.done;
    expect(res.statusCode).toBe(200);
  });

  it("expired sessions are rejected and cleaned up", async () => {
    const token = await login("secret");

    // Manually expire the session in the DB
    dedup.getDb().prepare("UPDATE admin_sessions SET expires_at = ? WHERE token = ?").run(Date.now() - 1, token);

    const res = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(401);

    // Row should be deleted from DB
    const row = dedup.getDb().prepare("SELECT * FROM admin_sessions WHERE token = ?").get(token);
    expect(row).toBeUndefined();
  });
});

describe("admin access endpoint", () => {
  const ada = { email: "ada@eudoxus.ai", sub: "google|123", provider: "google" };
  const body = (entries: unknown) => ({ entries });

  it("returns 401 without a session", async () => {
    expect((await request("/api/access", "GET", "secret")).statusCode).toBe(401);
  });

  it("reports the env list as the one in force before any save", async () => {
    const token = adminSession.createSession(ada);
    const res = await request("/api/access", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const payload = JSON.parse(res.body);
    expect(payload.source).toBe("env");
    expect(payload.stored).toEqual([]);
    expect(payload.env.map((e: { value: string }) => e.value)).toEqual(["eudoxus.ai", "ada@eudoxus.ai"]);
    expect(payload.changes).toEqual([]);
  });

  it("tells the page whether the caller may edit, so it never has to infer identity", async () => {
    const sso = await request("/api/access", "GET", "secret", undefined, adminSession.createSession(ada));
    expect(JSON.parse(sso.body)).toMatchObject({ canEdit: true, you: "ada@eudoxus.ai" });

    const code = await request("/api/access", "GET", "secret", undefined, await login("secret"));
    expect(JSON.parse(code.body)).toMatchObject({ canEdit: false, you: null });
  });

  it("refuses a save from an access-code session, which cannot attribute the change", async () => {
    const token = await login("secret");
    const res = await request("/api/access", "POST", "secret", body([]), token);
    expect(res.statusCode).toBe(403);
    expect(accessEntries.listAccessEntries()).toEqual([]);
  });

  it("saves, hands authority to the stored list, and returns the new state", async () => {
    const token = adminSession.createSession(ada);
    const res = await request(
      "/api/access",
      "POST",
      "secret",
      body([
        { kind: "domain", value: "eudoxus.ai", role: "user" },
        { kind: "address", value: "ada@eudoxus.ai", role: "admin" },
      ]),
      token,
    );

    expect(res.statusCode).toBe(200);
    const payload = JSON.parse(res.body);
    // The first save is the handover, and the response is what makes that visible.
    expect(payload.source).toBe("db");
    expect(payload.stored).toHaveLength(2);
    expect(payload.changes[0].actor).toBe("ada@eudoxus.ai");
  });

  it("applies immediately, without waiting for a restart", async () => {
    const token = adminSession.createSession(ada);
    // Carries an admin: a stored list with none is refused, so a domain-only save cannot stand in here.
    await request(
      "/api/access",
      "POST",
      "secret",
      body([
        { kind: "domain", value: "eudoxus.ai", role: "user" },
        { kind: "address", value: "ada@eudoxus.ai", role: "admin" },
      ]),
      token,
    );
    expect(accessEntries.getEffectiveAllowlist()?.source).toBe("db");
  });

  it("rejects malformed input without touching the stored list", async () => {
    const token = adminSession.createSession(ada);
    const res = await request("/api/access", "POST", "secret", body([{ kind: "domain", value: "ada@eudoxus.ai", role: "user" }]), token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/not a domain/);
    expect(accessEntries.listAccessEntries()).toEqual([]);
  });

  it("refuses a save that would remove the saver's own access, leaving no trace of the attempt", async () => {
    const token = adminSession.createSession(ada);
    const res = await request(
      "/api/access",
      "POST",
      "secret",
      body([{ kind: "address", value: "someone-else@eudoxus.ai", role: "admin" }]),
      token,
    );

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/remove your own access/);
    // Rolled back whole: no entries, and no audit row for a change that did not happen.
    expect(accessEntries.listAccessEntries()).toEqual([]);
    expect(accessAudit.listAccessChanges()).toEqual([]);
  });
});

describe("admin session-identity endpoint", () => {
  it("returns 401 without a session", async () => {
    const res = await request("/api/session-identity", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("reports an access-code session as unattributed", async () => {
    const token = await login("secret");
    const res = await request("/api/session-identity", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      email: null,
      name: null,
      provider: null,
      authMethod: "access-code",
      role: "admin",
      grantedPages: accessGrants.DEFAULT_GRANTED_PAGES,
    });
  });

  it("returns the signed-in identity for an SSO session", async () => {
    const token = adminSession.createSession({
      email: "ada@eudoxus.ai",
      sub: "google|123",
      provider: "google",
      name: "Ada",
    });
    const res = await request("/api/session-identity", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      email: "ada@eudoxus.ai",
      name: "Ada",
      provider: "google",
      authMethod: "sso",
      // ada is an admin via OAUTH_ALLOWED_EMAILS; grantedPages is what users may see, not what she can.
      role: "admin",
      grantedPages: accessGrants.DEFAULT_GRANTED_PAGES,
    });
  });

  it("stays reachable when access-code login is disabled, so an SSO-only deployment can probe it", async () => {
    const token = adminSession.createSession({ email: "ada@eudoxus.ai", sub: "google|123", provider: "google" });
    const res = await requestRaw("/api/session-identity", "GET", null, undefined, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).email).toBe("ada@eudoxus.ai");
  });
});

describe("admin mappings", () => {
  it("creates a mapping with custom maxInProgressAiIssues", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", { teamKey: "APP", owner: "org", repo: "app", maxInProgressAiIssues: 5 }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).maxInProgressAiIssues).toBe(5);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).APP.maxInProgressAiIssues).toBe(5);
  });

  it("defaults maxInProgressAiIssues to 3 when omitted", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", { teamKey: "API", owner: "org", repo: "api" }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).maxInProgressAiIssues).toBe(3);
  });

  it("rejects invalid maxInProgressAiIssues", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", { teamKey: "BAD", owner: "org", repo: "bad", maxInProgressAiIssues: 0 }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "maxInProgressAiIssues");
  });

  it("rejects mapping creation without required fields", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", { teamKey: "APP" }, token);
    expect(res.statusCode).toBe(400);
  });

  it("rejects mapping creation without a default branch", async () => {
    const token = await login("secret");
    const res = await request(
      "/api/mappings",
      "POST",
      "secret",
      { teamKey: "APP", owner: "org", repo: "app", defaultBranch: "" },
      token,
    );
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "defaultBranch");
  });

  it("preserves an existing mapping defaultBranch when an upsert omits it", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "DEV",
      owner: "org",
      repo: "app",
      defaultBranch: "development",
    }, token);
    expect(create.statusCode).toBe(202);

    const update = await requestRaw("/api/mappings", "POST", "secret", {
      teamKey: "DEV",
      owner: "org",
      repo: "app-renamed",
    }, token);
    expect(update.statusCode).toBe(202);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).DEV).toMatchObject({
      repo: "app-renamed",
      defaultBranch: "development",
    });
  });

  it("updates the cap via PATCH", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "APP", owner: "org", repo: "app" }, token);
    const patch = await request("/api/mappings/APP", "PATCH", "secret", { maxInProgressAiIssues: 7 }, token);
    expect(patch.statusCode).toBe(200);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).APP.maxInProgressAiIssues).toBe(7);
  });

  it("returns 404 on PATCH for unknown team", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings/NOPE", "PATCH", "secret", { maxInProgressAiIssues: 2 }, token);
    expect(res.statusCode).toBe(404);
  });

  it("toggles paused via PATCH", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "PAU", owner: "org", repo: "p" }, token);
    const patch = await request("/api/mappings/PAU", "PATCH", "secret", { paused: true }, token);
    expect(patch.statusCode).toBe(200);
    expect(JSON.parse(patch.body)).toMatchObject({ updated: true, paused: true });

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).PAU.paused).toBe(true);
  });

  it("returns 404 on PATCH paused for unknown team", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings/NOPE", "PATCH", "secret", { paused: true }, token);
    expect(res.statusCode).toBe(404);
  });

  it("rejects PATCH that specifies both paused and maxInProgressAiIssues", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "AMB", owner: "org", repo: "a" }, token);
    const res = await request(
      "/api/mappings/AMB",
      "PATCH",
      "secret",
      { paused: true, maxInProgressAiIssues: 5 },
      token,
    );
    expect(res.statusCode).toBe(400);
  });

  it("upsert preserves existing paused state when body omits it", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "EDT", owner: "org", repo: "r" }, token);
    await request("/api/mappings/EDT", "PATCH", "secret", { paused: true }, token);

    // Re-POST the mapping (Edit form path) without specifying paused.
    await request(
      "/api/mappings",
      "POST",
      "secret",
      { teamKey: "EDT", owner: "org", repo: "r", maxInProgressAiIssues: 5 },
      token,
    );
    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).EDT.paused).toBe(true);
    expect(JSON.parse(list.body).EDT.maxInProgressAiIssues).toBe(5);
  });

  it("deletes a mapping via DELETE", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "DEL", owner: "org", repo: "del" }, token);
    const del = await request("/api/mappings/DEL", "DELETE", "secret", undefined, token);
    expect(del.statusCode).toBe(200);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).DEL).toBeUndefined();
  });

  it("returns 404 on DELETE for unknown team", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings/NOPE", "DELETE", "secret", undefined, token);
    expect(res.statusCode).toBe(404);
  });

  it("creates a mapping with v2 machine config fields", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "FLY", owner: "org", repo: "fly-repo",
      executionMode: "fly-machines", sessionMode: "hybrid", machineCpus: 4, machineMemoryMb: 8192,
    }, token);
    expect(create.statusCode).toBe(202);
    const data = JSON.parse(create.body);
    expect(data.executionMode).toBe("fly-machines");
    expect(data.sessionMode).toBe("hybrid");
    expect(data.machineCpus).toBe(4);
    expect(data.machineMemoryMb).toBe(8192);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    const m = JSON.parse(list.body).FLY;
    expect(m.executionMode).toBe("fly-machines");
    expect(m.machineCpus).toBe(4);
  });

  it("defaults v2 fields when omitted", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", { teamKey: "DEF", owner: "org", repo: "def-repo" }, token);
    expect(create.statusCode).toBe(202);
    const data = JSON.parse(create.body);
    expect(data.executionMode).toBe("github-actions");
    expect(data.sessionMode).toBe("autonomous");
    expect(data.machineCpuKind).toBe("shared");
    expect(data.machineCpus).toBe(2);
    expect(data.machineMemoryMb).toBe(4096);
  });

  it.each(VALID_CPUS)("saves performance with %s CPUs at the exact memory boundary", async (machineCpus) => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "PERF", owner: "org", repo: "app", machineCpuKind: "performance",
      machineCpus, machineMemoryMb: machineCpus * PERFORMANCE_MIN_MB_PER_CPU,
    }, token);
    expect(res.statusCode).toBe(202);
    expect(config.getMappings().PERF.machineCpuKind).toBe("performance");
  });

  it("keeps performance when the old drawer saves sizing without a kind", async () => {
    config.upsertMapping("PERF", makeMapping({ machineCpuKind: "performance" }));
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "PERF", owner: "org", repo: "app", machineCpus: 4,
      machineMemoryMb: 4 * PERFORMANCE_MIN_MB_PER_CPU,
    }, token);
    expect(res.statusCode).toBe(202);
    expect(config.getMappings().PERF.machineCpuKind).toBe("performance");
  });

  it("keeps the existing shared sizing rules", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SHARED", owner: "org", repo: "app", machineCpuKind: "shared",
      machineCpus: 3, machineMemoryMb: 256,
    }, token);
    expect(res.statusCode).toBe(202);
    expect(config.getMappings().SHARED).toMatchObject({ machineCpuKind: "shared", machineCpus: 3, machineMemoryMb: 256 });
  });

  it.each([
    { machineCpuKind: "performance", machineCpus: 3, machineMemoryMb: 8192, field: "machineCpus" },
    { machineCpuKind: "performance", machineCpus: 2, machineMemoryMb: 2 * PERFORMANCE_MIN_MB_PER_CPU - 1, field: "machineMemoryMb" },
    { machineCpuKind: "unknown", machineCpus: 2, machineMemoryMb: 4096, field: "machineCpuKind" },
    { machineCpuKind: null, machineCpus: 2, machineMemoryMb: 4096, field: "machineCpuKind" },
    { machineCpus: 3, machineMemoryMb: 8192, field: "machineCpus" },
  ] as const)("rejects invalid kind/sizing without changing storage: %j", async ({ field, ...size }) => {
    config.upsertMapping("PERF", makeMapping({ machineCpuKind: "performance" }));
    const before = config.getMappings().PERF;
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "PERF", owner: "org", repo: "app", ...size,
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, field);
    expect(config.getMappings().PERF).toEqual(before);
  });

  it("rejects invalid executionMode", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", { teamKey: "BAD", owner: "org", repo: "bad", executionMode: "invalid" }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "executionMode");
  });

  it("rejects invalid sessionMode", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", { teamKey: "BAD", owner: "org", repo: "bad", sessionMode: "invalid" }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "sessionMode");
  });

  it("rejects invalid machineCpus", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", { teamKey: "BAD", owner: "org", repo: "bad", machineCpus: 0 }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "machineCpus");
  });

  it("rejects machineMemoryMb below 256", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", { teamKey: "BAD", owner: "org", repo: "bad", machineMemoryMb: 128 }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "machineMemoryMb");
  });

  it("creates a mapping with extraEnv and returns it", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "AII", owner: "org", repo: "ai-implement",
      extraEnv: { DEDUP_DB_PATH: "/tmp/dedup.sqlite" },
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).extraEnv).toEqual({ DEDUP_DB_PATH: "/tmp/dedup.sqlite" });

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).AII.extraEnv).toEqual({ DEDUP_DB_PATH: "/tmp/dedup.sqlite" });
  });

  it("defaults extraEnv to empty object when omitted", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", { teamKey: "DEF", owner: "org", repo: "def" }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).extraEnv).toEqual({});
  });

  it("persists autoApprovePlans:false when explicitly set", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "AAP", owner: "org", repo: "aap-repo", autoApprovePlans: false,
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).autoApprovePlans).toBe(false);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).AAP.autoApprovePlans).toBe(false);
  });

  it("defaults autoApprovePlans to true when omitted", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", { teamKey: "AAPD", owner: "org", repo: "aapd-repo" }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).autoApprovePlans).toBe(true);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).AAPD.autoApprovePlans).toBe(true);
  });

  it("defaults autoMerge to false when omitted", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", { teamKey: "AMD", owner: "org", repo: "amd-repo" }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).autoMerge).toBe(false);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).AMD.autoMerge).toBe(false);
  });

  it("persists autoMerge:true when explicitly enabled (per-project opt-in)", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", { teamKey: "AMON", owner: "org", repo: "amon-repo", autoMerge: true }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).autoMerge).toBe(true);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).AMON.autoMerge).toBe(true);
  });

  it("rejects planningEnabled:true with empty planningWorkflowFile", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "PBAD", owner: "org", repo: "pbad-repo",
      planningEnabled: true, planningWorkflowFile: "",
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "planningWorkflowFile");
  });

  it("accepts bare workflow file names for workflowFile and planningWorkflowFile", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "WFOK", owner: "org", repo: "wfok-repo",
      workflowFile: "claude-implement-2.yml", planningWorkflowFile: "x.yaml",
    }, token);
    expect(res.statusCode).toBe(202);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).WFOK.workflowFile).toBe("claude-implement-2.yml");
    expect(JSON.parse(list.body).WFOK.planningWorkflowFile).toBe("x.yaml");
  });

  it.each([
    ["../x.yml"],
    ["dir/x.yml"],
    ["x.txt"],
  ])("rejects workflowFile %s and stores nothing", async (badName) => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "WFBAD", owner: "org", repo: "wfbad-repo", workflowFile: badName,
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "workflowFile");

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).WFBAD).toBeUndefined();
  });

  it.each([
    ["../x.yml"],
    ["dir/x.yml"],
    ["x.txt"],
  ])("rejects planningWorkflowFile %s and stores nothing", async (badName) => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "PWFBAD", owner: "org", repo: "pwfbad-repo", planningWorkflowFile: badName,
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "planningWorkflowFile");

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).PWFBAD).toBeUndefined();
  });

  it("rejects workflowFile equal to planningWorkflowFile and stores nothing", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "WFDUP", owner: "org", repo: "wfdup-repo",
      workflowFile: "claude-implement.yml", planningWorkflowFile: "claude-implement.yml",
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "planningWorkflowFile");
    expect(JSON.parse(res.body).error).toContain(admin.MAPPING_FIELD_LABELS.workflowFile);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).WFDUP).toBeUndefined();
  });

  it("rejects array extraEnv with 400", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "BAD", owner: "org", repo: "bad", extraEnv: ["KEY=val"],
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "extraEnv");
  });

  describe("ephemeral full-access opt-in (AII-1437)", () => {
    const OPT_IN = "AI_IMPLEMENT_EPHEMERAL_FULL_ACCESS";
    const create = async (extraEnv: Record<string, string>, extra: Record<string, unknown> = {}) => {
      const token = await login("secret");
      return request("/api/mappings", "POST", "secret", { teamKey: "EPH", owner: "org", repo: "eph", extraEnv, ...extra }, token);
    };

    it("accepts the exact assertion on a GitHub Actions mapping", async () => {
      const res = await create({ [OPT_IN]: "ephemeral-runner-asserted-v1" });
      expect(res.statusCode).toBe(202);
      expect(JSON.parse(res.body).extraEnv).toEqual({ [OPT_IN]: "ephemeral-runner-asserted-v1" });
    });

    it.each([["true"], ["1"], [""], ["ephemeral-runner-asserted-v2"]])("rejects the value %j", async (value) => {
      const res = await create({ [OPT_IN]: value });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toContain(OPT_IN);
    });

    it("rejects a case variant and the reserved launch variable", async () => {
      expect((await create({ [OPT_IN.toLowerCase()]: "ephemeral-runner-asserted-v1" })).statusCode).toBe(400);
      expect((await create({ AI_IMPLEMENT_EXECUTION_POLICY: "v1:ephemeral-full-access:gha:a:b" })).statusCode).toBe(400);
    });

    it("rejects the opt-in on a Fly mapping", async () => {
      const res = await create({ [OPT_IN]: "ephemeral-runner-asserted-v1" }, { executionMode: "fly-machines" });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toContain("github-actions");
    });

    it("rejects a mode change to Fly that omits extraEnv while the opt-in is stored", async () => {
      expect((await create({ [OPT_IN]: "ephemeral-runner-asserted-v1" })).statusCode).toBe(202);
      const token = await login("secret");
      const res = await request("/api/mappings", "POST", "secret", { teamKey: "EPH", owner: "org", repo: "eph", executionMode: "fly-machines" }, token);
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toContain("github-actions");
    });
  });

  it("defaults provider to anthropic and awsRegion to null when omitted", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "DEF", owner: "org", repo: "def",
    }, token);
    expect(create.statusCode).toBe(202);
    const body = JSON.parse(create.body);
    expect(body.provider).toBe("anthropic");
    expect(body.awsRegion).toBeNull();
  });

  it("creates a bedrock mapping with awsRegion and round-trips the fields", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "BED", owner: "org", repo: "bedrock-repo",
      provider: "bedrock", awsRegion: "us-west-2",
    }, token);
    expect(create.statusCode).toBe(202);
    const body = JSON.parse(create.body);
    expect(body.provider).toBe("bedrock");
    expect(body.awsRegion).toBe("us-west-2");

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    const m = JSON.parse(list.body).BED;
    expect(m.provider).toBe("bedrock");
    expect(m.awsRegion).toBe("us-west-2");
  });

  it("rejects provider=bedrock without awsRegion with 400", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "BAD", owner: "org", repo: "bad", provider: "bedrock",
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "awsRegion");
  });

  it("rejects provider=bedrock with blank awsRegion string with 400", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "BAD", owner: "org", repo: "bad", provider: "bedrock", awsRegion: "   ",
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "awsRegion");
  });

  it("rejects an unknown provider value with 400", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "BAD", owner: "org", repo: "bad", provider: "openai",
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "provider");
  });

  it("rejects provider=bedrock with executionMode=fly-machines with 400", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "BAD", owner: "org", repo: "bad",
      provider: "bedrock", awsRegion: "us-west-2",
      executionMode: "fly-machines",
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "provider");
    expect(JSON.parse(res.body).error).toContain(admin.MAPPING_FIELD_LABELS.executionMode);
  });

  it("creates a mapping with maxTurns/maxIterations/maxJobMinutes and round-trips them", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "CAPS", owner: "org", repo: "caps-repo",
      maxTurns: 40, maxIterations: 2, maxJobMinutes: 30,
    }, token);
    expect(create.statusCode).toBe(202);
    const body = JSON.parse(create.body);
    expect(body.maxTurns).toBe(40);
    expect(body.maxIterations).toBe(2);
    expect(body.maxJobMinutes).toBe(30);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    const m = JSON.parse(list.body).CAPS;
    expect(m.maxTurns).toBe(40);
    expect(m.maxIterations).toBe(2);
    expect(m.maxJobMinutes).toBe(30);
  });

  it("defaults maxTurns/maxIterations/maxJobMinutes to null when omitted", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "CAPD", owner: "org", repo: "capd-repo",
    }, token);
    expect(create.statusCode).toBe(202);
    const body = JSON.parse(create.body);
    expect(body.maxTurns).toBeNull();
    expect(body.maxIterations).toBeNull();
    expect(body.maxJobMinutes).toBeNull();
  });

  it("rejects maxTurns:0 with 400 mentioning maxTurns", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "BAD", owner: "org", repo: "bad", maxTurns: 0,
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "maxTurns");
  });

  it("rejects maxIterations:-1 with 400 mentioning maxIterations", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "BAD", owner: "org", repo: "bad", maxIterations: -1,
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "maxIterations");
  });

  it("accepts null maxTurns explicitly and stores null", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "CAPN", owner: "org", repo: "capn-repo",
      maxTurns: null,
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).maxTurns).toBeNull();
  });

  it("creates a mapping with prDispatchBudget and round-trips it", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "PRB", owner: "org", repo: "prb-repo",
      prDispatchBudget: 6,
    }, token);
    expect(create.statusCode).toBe(202);
    const body = JSON.parse(create.body);
    expect(body.prDispatchBudget).toBe(6);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    const m = JSON.parse(list.body).PRB;
    expect(m.prDispatchBudget).toBe(6);
  });

  it("defaults prDispatchBudget to null when omitted", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "PRBD", owner: "org", repo: "prbd-repo",
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).prDispatchBudget).toBeNull();
  });

  it("accepts null prDispatchBudget explicitly and stores null", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "PRBN", owner: "org", repo: "prbn-repo",
      prDispatchBudget: null,
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).prDispatchBudget).toBeNull();
  });

  it("rejects prDispatchBudget:0 with 400 mentioning prDispatchBudget", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "BAD", owner: "org", repo: "bad", prDispatchBudget: 0,
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "prDispatchBudget");
  });

  it("rejects prDispatchBudget:-1 with 400 mentioning prDispatchBudget", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "BAD", owner: "org", repo: "bad", prDispatchBudget: -1,
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "prDispatchBudget");
  });

  it("upsertMapping accepts a Jira ticketingProvider with valid config", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "JIRA1", owner: "org", repo: "jira-app",
      ticketingProvider: "jira",
      ticketingConfig: {
        kind: "jira",
        jql: "project = ACME",
        repoFieldValue: "org/jira-app",
      },
    }, token);
    expect(create.statusCode).toBe(202);
    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(list.statusCode).toBe(200);
    const entry = JSON.parse(list.body).JIRA1;
    expect(entry).toBeDefined();
    expect(entry.ticketingProvider).toBe("jira");
    expect(entry.ticketingConfig).toEqual({
      kind: "jira",
      jql: "project = ACME",
      repoFieldValue: "org/jira-app",
      statusFieldOverride: null,
      repoFieldOverride: null,
      profilesFieldOverride: null,
      baseBranchFieldOverride: null,
    });
  });

  it("warns, but still saves, when a Jira mapping replaces a Linear mapping's key", async () => {
    const token = await login("secret");
    const jira = { ticketingProvider: "jira", ticketingConfig: { kind: "jira", jql: "project = ACME", repoFieldValue: "org/clash" } };
    const fresh = await request("/api/mappings", "POST", "secret", { teamKey: "CLASH0", owner: "org", repo: "clash", ...jira }, token);
    expect(fresh.statusCode).toBe(202);
    expect(JSON.parse(fresh.body).warnings).toBeUndefined();

    await request("/api/mappings", "POST", "secret", { teamKey: "CLASH", owner: "org", repo: "clash" }, token);
    const clash = await request("/api/mappings", "POST", "secret", { teamKey: "CLASH", owner: "org", repo: "clash", ...jira }, token);
    expect(clash.statusCode).toBe(202);
    expect(JSON.parse(clash.body).warnings).toHaveLength(1);
    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).CLASH.ticketingProvider).toBe("jira");

    const again = await request("/api/mappings", "POST", "secret", { teamKey: "CLASH", owner: "org", repo: "clash", ...jira }, token);
    expect(JSON.parse(again.body).warnings).toBeUndefined();
  });

  it("persists filesystem project settings and reviewer selection in local mode", async () => {
    const previousMode = process.env.RUNNER_MODE;
    process.env.RUNNER_MODE = "local";
    try {
      const token = await login("secret");
      const reviewers = [{ id: "code-review", gates: true }];
      const create = await request("/api/mappings", "POST", "secret", {
        teamKey: "LOCAL", owner: "org", repo: "test-app",
        ticketingProvider: "filesystem",
        ticketingConfig: { kind: "filesystem", directory: "/tmp/local-tickets" },
        reviewers,
      }, token);
      expect(create.statusCode).toBe(202);
      const list = await request("/api/mappings", "GET", "secret", undefined, token);
      expect(JSON.parse(list.body).LOCAL).toMatchObject({
        ticketingProvider: "filesystem",
        ticketingConfig: { kind: "filesystem", directory: "/tmp/local-tickets" },
        reviewers,
      });
    } finally {
      if (previousMode === undefined) delete process.env.RUNNER_MODE;
      else process.env.RUNNER_MODE = previousMode;
    }
  });

  it("rejects filesystem projects on a managed runner", async () => {
    const previousMode = process.env.RUNNER_MODE;
    process.env.RUNNER_MODE = "gha";
    try {
      const token = await login("secret");
      const response = await request("/api/mappings", "POST", "secret", {
        teamKey: "LOCAL", owner: "org", repo: "test-app",
        ticketingProvider: "filesystem",
        ticketingConfig: { kind: "filesystem", directory: "/tmp/local-tickets" },
      }, token);
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toMatch(/local runner mode/);
    } finally {
      if (previousMode === undefined) delete process.env.RUNNER_MODE;
      else process.env.RUNNER_MODE = previousMode;
    }
  });

  // A config of the wrong shape comes from an API caller, never a form, so its refusal says what is wrong with the data as sent.
  it.each([
    ["names the kind that does not match", { ticketingProvider: "jira", ticketingConfig: { kind: "linear" } }, ["ticketingConfig.kind", "linear", "jira"]],
    ["says a config that is not an object is not one", { ticketingProvider: "jira", ticketingConfig: "jql" }, ["must be an object", "string"]],
    ["says a missing config is required", { ticketingProvider: "jira" }, ["required", "jira"]],
  ])("upsertMapping's refusal of a ticketingConfig shape %s", async (_case, ticketing, named) => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", { teamKey: "BAD", owner: "org", repo: "bad", ...ticketing }, token);
    expect(res.statusCode).toBe(400);
    const refusal = JSON.parse(res.body) as { error: string; field: string };
    expect(refusal.field).toBe("ticketingConfig");
    for (const fact of named) expect(refusal.error).toContain(fact);
  });

  it("persists a valid branchPrefix and returns it", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "PFX", owner: "org", repo: "app", branchPrefix: "pr",
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).branchPrefix).toBe("pr");

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).PFX.branchPrefix).toBe("pr");
  });

  it("normalizes surrounding slashes on branchPrefix", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "PFX2", owner: "org", repo: "app", branchPrefix: "/pr/",
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).branchPrefix).toBe("pr");
  });

  it("treats a blank branchPrefix as null", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "PFX3", owner: "org", repo: "app", branchPrefix: "  ",
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).branchPrefix).toBeNull();
  });

  it("rejects an invalid branchPrefix", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "PFXBAD", owner: "org", repo: "app", branchPrefix: "has space",
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "branchPrefix");
  });

  it("expands skillsRepo shorthand to GitHub HTTPS URL at storage time", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "SR1", owner: "org", repo: "app", skillsRepo: "acme/skills",
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).skillsRepo).toBe("https://github.com/acme/skills");

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).SR1.skillsRepo).toBe("https://github.com/acme/skills");
  });

  it("persists a valid skillsRepo HTTPS URL and returns it", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "SR2", owner: "org", repo: "app", skillsRepo: "https://github.com/acme/skills",
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).skillsRepo).toBe("https://github.com/acme/skills");
  });

  it("rejects an SSH skillsRepo URL (the runner can only clone via https token)", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "SR3", owner: "org", repo: "app", skillsRepo: "git@github.com:acme/skills.git",
    }, token);
    expect(create.statusCode).toBe(400);
    expectRefusal(create, "skillsRepo");
  });

  it("treats a blank skillsRepo as null", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "SR4", owner: "org", repo: "app", skillsRepo: "   ",
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).skillsRepo).toBeNull();
  });

  it("rejects an invalid skillsRepo", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SRBAD", owner: "org", repo: "app", skillsRepo: "not a valid repo",
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "skillsRepo");
  });

  it("rejects a non-string skillsRepo", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SRBAD2", owner: "org", repo: "app", skillsRepo: 123,
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "skillsRepo");
  });

  it("rejects a non-github HTTPS skillsRepo URL (the runner's token must never leave github.com)", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "SR5", owner: "org", repo: "app", skillsRepo: "https://gitlab.com/acme/skills",
    }, token);
    expect(create.statusCode).toBe(400);
    expectRefusal(create, "skillsRepo");
  });

  it("rejects a lookalike-host skillsRepo URL (github.com prefix on another domain)", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "SR6", owner: "org", repo: "app", skillsRepo: "https://github.com.evil.example/acme/skills",
    }, token);
    expect(create.statusCode).toBe(400);
    expectRefusal(create, "skillsRepo");
  });

  it("rejects a www.github.com skillsRepo URL (git remotes live on the apex host)", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "SR7", owner: "org", repo: "app", skillsRepo: "https://www.github.com/acme/skills",
    }, token);
    expect(create.statusCode).toBe(400);
    expectRefusal(create, "skillsRepo");
  });

  it("accepts a github.com skillsRepo URL regardless of host case", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "SR8", owner: "org", repo: "app", skillsRepo: "https://GitHub.com/acme/skills.git",
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).skillsRepo).toBe("https://GitHub.com/acme/skills.git");
  });

  // Previously accepted, then broken at clone time: install-skills injects its own token by
  // replacing the https:// prefix, which on a value already carrying userinfo yields a
  // malformed remote and a silent no-op.
  it("rejects a skillsRepo URL that embeds a credential", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "SR9", owner: "org", repo: "app", skillsRepo: "https://user:tok@github.com/acme/skills",
    }, token);
    expect(create.statusCode).toBe(400);
    expectRefusal(create, "skillsRepo");
  });

  it("persists referenceRepos and expands shorthand at storage time", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "RR1", owner: "org", repo: "app",
      referenceRepos: [
        { repo: "acme/docs", path: "docs-source", ref: "v1.1.0" },
        { repo: "https://github.com/acme/api", path: "api-source" },
      ],
    }, token);
    expect(create.statusCode).toBe(202);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).RR1.referenceRepos).toEqual([
      { repo: "https://github.com/acme/docs", path: "docs-source", ref: "v1.1.0" },
      { repo: "https://github.com/acme/api", path: "api-source" },
    ]);
  });

  it("stores an entry with no ref and reads it back without one", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "RR2", owner: "org", repo: "app",
      referenceRepos: [{ repo: "acme/docs", path: "docs-source" }],
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).referenceRepos[0]).not.toHaveProperty("ref");
  });

  it("treats an empty referenceRepos list as null", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "RR3", owner: "org", repo: "app", referenceRepos: [],
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).referenceRepos).toBeNull();
  });

  // Regression guard: an absent field must store null, not undefined. A mapping saved
  // before this setting existed is the same case, and every downstream consumer
  // conditionally spreads on it.
  it("stores null when referenceRepos is absent from the request", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "RR4", owner: "org", repo: "app",
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).referenceRepos).toBeNull();
  });

  it.each([
    ["a non-array", "RRBAD1", "acme/docs"],
    ["a non-GitHub host", "RRBAD2", [{ repo: "https://gitlab.com/acme/docs", path: "x" }]],
    ["an absolute path", "RRBAD3", [{ repo: "acme/docs", path: "/etc" }]],
    ["a traversal path", "RRBAD4", [{ repo: "acme/docs", path: "../outside" }]],
    ["a path inside .git", "RRBAD5", [{ repo: "acme/docs", path: ".git/hooks" }]],
    ["two entries sharing a path", "RRBAD6", [
      { repo: "acme/a", path: "same" },
      { repo: "acme/b", path: "same" },
    ]],
    ["an entry missing its path", "RRBAD7", [{ repo: "acme/docs" }]],
    ["a credential embedded in the URL", "RRBAD8", [{ repo: "https://user:tok@github.com/acme/docs", path: "x" }]],
    ["a backslash path separator", "RRBAD9", [{ repo: "acme/docs", path: "vendor\\upstream" }]],
  ])("rejects referenceRepos with %s", async (_label, teamKey, value) => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey, owner: "org", repo: "app", referenceRepos: value,
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "referenceRepos");
  });

  it("rejects more than ten referenceRepos entries", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "RRMANY", owner: "org", repo: "app",
      referenceRepos: Array.from({ length: 11 }, (_, i) => ({ repo: "acme/docs", path: `p${i}` })),
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "referenceRepos");
  });

  it("clears skillsRepo when an existing mapping is updated to null", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", {
      teamKey: "SRUPD", owner: "org", repo: "app", skillsRepo: "acme/skills",
    }, token);
    expect(create.statusCode).toBe(202);
    expect(JSON.parse(create.body).skillsRepo).toBe("https://github.com/acme/skills");

    const clear = await request("/api/mappings", "POST", "secret", {
      teamKey: "SRUPD", owner: "org", repo: "app", skillsRepo: null,
    }, token);
    expect(clear.statusCode).toBe(202);
    expect(JSON.parse(clear.body).skillsRepo).toBeNull();

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).SRUPD.skillsRepo).toBeNull();
  });

  it("clears skillsRepo when an existing mapping is updated to blank", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", {
      teamKey: "SRUPD2", owner: "org", repo: "app", skillsRepo: "acme/skills",
    }, token);

    const clear = await request("/api/mappings", "POST", "secret", {
      teamKey: "SRUPD2", owner: "org", repo: "app", skillsRepo: "   ",
    }, token);
    expect(clear.statusCode).toBe(202);
    expect(JSON.parse(clear.body).skillsRepo).toBeNull();

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).SRUPD2.skillsRepo).toBeNull();
  });

  it("accepts newline-separated sensitiveAddPatterns string and persists as array", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SGAP1", owner: "org", repo: "app",
      sensitiveAddPatterns: "*.secrets.toml\n.env.local",
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).sensitiveAddPatterns).toEqual(["*.secrets.toml", ".env.local"]);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).SGAP1.sensitiveAddPatterns).toEqual(["*.secrets.toml", ".env.local"]);
  });

  it("accepts sensitiveAllowPatterns as an array and persists it", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SGAL1", owner: "org", repo: "app",
      sensitiveAllowPatterns: [".env", ".env.*"],
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).sensitiveAllowPatterns).toEqual([".env", ".env.*"]);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).SGAL1.sensitiveAllowPatterns).toEqual([".env", ".env.*"]);
  });

  it("treats blank sensitiveAddPatterns as null", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SGNULL", owner: "org", repo: "app",
      sensitiveAddPatterns: "   \n  ",
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).sensitiveAddPatterns).toBeNull();
  });

  it("treats absent sensitiveAddPatterns/sensitiveAllowPatterns as null (regression guard)", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SGNONE", owner: "org", repo: "app",
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).sensitiveAddPatterns).toBeNull();
    expect(JSON.parse(res.body).sensitiveAllowPatterns).toBeNull();
  });

  it("rejects bare ** in sensitiveAddPatterns with 400", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SGBAD1", owner: "org", repo: "app",
      sensitiveAddPatterns: ["secrets/", "**"],
    }, token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("**");
  });

  it("rejects a glob longer than 256 chars with 400", async () => {
    const token = await login("secret");
    const longGlob = "a".repeat(257);
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SGBAD2", owner: "org", repo: "app",
      sensitiveAddPatterns: [longGlob],
    }, token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain(longGlob.slice(0, 30));
  });

  it("rejects more than 100 globs in sensitiveAllowPatterns with 400", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SGBAD3", owner: "org", repo: "app",
      sensitiveAllowPatterns: Array.from({ length: 101 }, (_, i) => `pattern-${i}.txt`),
    }, token);
    expect(res.statusCode).toBe(400);
  });

  it("rejects a picomatch-invalid glob with 400", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SGBAD4", owner: "org", repo: "app",
      sensitiveAddPatterns: ["[z-a]"],
    }, token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("[z-a]");
  });

  it("rejects an all-wildcard glob (**/*) in sensitiveAllowPatterns with 400", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SGBAD5", owner: "org", repo: "app",
      sensitiveAllowPatterns: ["**/*"],
    }, token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("**/*");
  });

  it("rejects a bare * glob (matches everything) with 400", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SGBAD6", owner: "org", repo: "app",
      sensitiveAllowPatterns: ["*"],
    }, token);
    expect(res.statusCode).toBe(400);
  });

  it("rejects a non-string sensitiveAddPatterns value with a clean 400 (no raw TypeError)", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SGBAD7", owner: "org", repo: "app",
      sensitiveAddPatterns: 123,
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "sensitiveAddPatterns");
  });

  it("accepts wildcard-heavy globs that still contain a literal path component (202)", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "SGOK", owner: "org", repo: "app",
      sensitiveAllowPatterns: ["**/secrets.env", ".env.*"],
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).sensitiveAllowPatterns).toEqual(["**/secrets.env", ".env.*"]);
  });

  it("persists dependencyTokenScope='installation' and returns it", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "DTS1", owner: "org", repo: "app",
      dependencyTokenScope: "installation",
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).dependencyTokenScope).toBe("installation");

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).DTS1.dependencyTokenScope).toBe("installation");
  });

  it("treats null dependencyTokenScope as null", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "DTS2", owner: "org", repo: "app",
      dependencyTokenScope: null,
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).dependencyTokenScope).toBeNull();
  });

  it("treats empty string dependencyTokenScope as null", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "DTS3", owner: "org", repo: "app",
      dependencyTokenScope: "",
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).dependencyTokenScope).toBeNull();
  });

  it("treats absent dependencyTokenScope as null on new mapping", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "DTS4", owner: "org", repo: "app",
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).dependencyTokenScope).toBeNull();
  });

  it("preserves existing dependencyTokenScope when omitted from update", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", {
      teamKey: "DTS5", owner: "org", repo: "app",
      dependencyTokenScope: "installation",
    }, token);

    const update = await request("/api/mappings", "POST", "secret", {
      teamKey: "DTS5", owner: "org", repo: "app-updated",
    }, token);
    expect(update.statusCode).toBe(202);
    expect(JSON.parse(update.body).dependencyTokenScope).toBe("installation");
  });

  it("rejects invalid dependencyTokenScope values with 400", async () => {
    const token = await login("secret");
    for (const invalid of ["all", "true", "repo", "INSTALLATION"]) {
      const res = await request("/api/mappings", "POST", "secret", {
        teamKey: "DTSBAD", owner: "org", repo: "app",
        dependencyTokenScope: invalid,
      }, token);
      expect(res.statusCode).toBe(400);
      expectRefusal(res, "dependencyTokenScope");
    }
  });

  it.each([undefined, null, "", "legacy", "restate", "bogus"])("ignores retired lifecycle input %s on a new mapping without probing readiness", async (reviewFixLifecycle) => {
    const token = await login("secret");
    resolveWorkflowCapabilitiesMock.mockClear();
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "RETIRED", owner: "org", repo: "app", reviewFixLifecycle,
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body)).toMatchObject({ reviewFixLifecycle: null });
    expect(JSON.parse(res.body).syncJobId).toBeDefined();
    expect(config.getMappings().RETIRED.reviewFixLifecycle).toBeNull();
    expect(resolveWorkflowCapabilitiesMock).not.toHaveBeenCalled();
  });

  it.each([null, "legacy", "restate"] as const)("preserves historical lifecycle %s and protected settings when an old client sends another value", async (stored) => {
    config.upsertMapping("HIST", makeMapping({
      owner: "org", repo: "app", reviewFixLifecycle: stored, paused: true,
      dependencyTokenScope: "installation", sensitiveAddPatterns: ["secrets/**"],
    }));
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "HIST", owner: "org", repo: "app", reviewFixLifecycle: "legacy",
      sensitiveAddPatterns: ["secrets/**"],
    }, token);
    expect(res.statusCode).toBe(202);
    expect(config.getMappings().HIST).toMatchObject({
      reviewFixLifecycle: stored, paused: true, dependencyTokenScope: "installation",
      sensitiveAddPatterns: ["secrets/**"],
    });
  });

  it("still rejects an unsupported Bedrock/Fly backend pair", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "BADBACKEND", owner: "org", repo: "app", executionMode: "fly-machines",
      provider: "bedrock", awsRegion: "us-east-1",
    }, token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("bedrock");
  });

  it("round-trips a reviewers array, including an empty one", async () => {
    const token = await login("secret");
    const selection = [
      { id: "gap-analysis", gates: false, maxTurns: 45 },
      { id: "custom", gates: true },
    ];
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "REV1", owner: "org", repo: "app",
      reviewers: selection,
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).reviewers).toEqual(selection);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).REV1.reviewers).toEqual(selection);

    const empty = await request("/api/mappings", "POST", "secret", {
      teamKey: "REV1", owner: "org", repo: "app",
      reviewers: [],
    }, token);
    expect(empty.statusCode).toBe(202);
    // [] is a deliberate "run no reviewers" choice, distinct from the NULL default —
    // it must persist as [] rather than being coerced to null.
    expect(JSON.parse(empty.body).reviewers).toEqual([]);
  });

  it("treats absent reviewers as null on a new mapping", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "REV2", owner: "org", repo: "app",
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).reviewers).toBeNull();
  });

  it("preserves existing reviewers when omitted from update", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", {
      teamKey: "REV3", owner: "org", repo: "app",
      reviewers: [{ id: "gap-analysis", gates: true }],
    }, token);

    const update = await request("/api/mappings", "POST", "secret", {
      teamKey: "REV3", owner: "org", repo: "app-updated",
    }, token);
    expect(update.statusCode).toBe(202);
    expect(JSON.parse(update.body).reviewers).toEqual([{ id: "gap-analysis", gates: true }]);
  });

  it("resets reviewers to the null default via an explicit null", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", {
      teamKey: "REV4", owner: "org", repo: "app",
      reviewers: [{ id: "gap-analysis", gates: true }],
    }, token);

    const reset = await request("/api/mappings", "POST", "secret", {
      teamKey: "REV4", owner: "org", repo: "app",
      reviewers: null,
    }, token);
    expect(reset.statusCode).toBe(202);
    expect(JSON.parse(reset.body).reviewers).toBeNull();
  });

  it("rejects a non-array reviewers value with 400 naming reviewers", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "REVBAD1", owner: "org", repo: "app",
      reviewers: { id: "gap-analysis", gates: true },
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "reviewers");
  });

  it("rejects a reviewers entry missing id or gates with 400 naming the entry", async () => {
    const token = await login("secret");
    const missingId = await request("/api/mappings", "POST", "secret", {
      teamKey: "REVBAD2", owner: "org", repo: "app",
      reviewers: [{ gates: true }],
    }, token);
    expect(missingId.statusCode).toBe(400);
    expect(JSON.parse(missingId.body).error).toContain("Reviewer 1");

    const missingGates = await request("/api/mappings", "POST", "secret", {
      teamKey: "REVBAD3", owner: "org", repo: "app",
      reviewers: [{ id: "gap-analysis" }],
    }, token);
    expect(missingGates.statusCode).toBe(400);
    expect(JSON.parse(missingGates.body).error).toContain('Reviewer "gap-analysis"');
  });

  it("rejects a non-string id with 400", async () => {
    const token = await login("secret");
    for (const badId of ["", 1, null]) {
      const res = await request("/api/mappings", "POST", "secret", {
        teamKey: "REVBAD4", owner: "org", repo: "app",
        reviewers: [{ id: badId, gates: true }],
      }, token);
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toContain("id");
    }
  });

  it("rejects a non-boolean gates with 400", async () => {
    const token = await login("secret");
    for (const badGates of ["true", 1, undefined]) {
      const res = await request("/api/mappings", "POST", "secret", {
        teamKey: "REVBAD5", owner: "org", repo: "app",
        reviewers: [{ id: "gap-analysis", gates: badGates }],
      }, token);
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toContain("gates");
    }
  });

  it("rejects malformed reviewer maxTurns with 400", async () => {
    const token = await login("secret");
    for (const badMaxTurns of [0, 201, 1.5, "45", null]) {
      const res = await request("/api/mappings", "POST", "secret", {
        teamKey: "REVBAD7", owner: "org", repo: "app",
        reviewers: [{ id: "gap-analysis", gates: true, maxTurns: badMaxTurns }],
      }, token);
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toContain("Max turns");
    }
  });

  it("rejects a duplicate id with 400 naming the id", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "REVBAD6", owner: "org", repo: "app",
      reviewers: [
        { id: "gap-analysis", gates: true },
        { id: "gap-analysis", gates: false },
      ],
    }, token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("gap-analysis");
  });

  it("round-trips trustedReviewAuthors, trimmed and lowercased", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "TRA1", owner: "org", repo: "app",
      trustedReviewAuthors: ["  Codex-Reviewer[bot]  "],
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).trustedReviewAuthors).toEqual(["codex-reviewer[bot]"]);

    const list = await request("/api/mappings", "GET", "secret", undefined, token);
    expect(JSON.parse(list.body).TRA1.trustedReviewAuthors).toEqual(["codex-reviewer[bot]"]);
  });

  it("treats absent trustedReviewAuthors as null on a new mapping", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "TRA2", owner: "org", repo: "app",
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).trustedReviewAuthors).toBeNull();
  });

  it("preserves existing trustedReviewAuthors when omitted from update", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", {
      teamKey: "TRA3", owner: "org", repo: "app",
      trustedReviewAuthors: ["codex-reviewer[bot]"],
    }, token);

    const update = await request("/api/mappings", "POST", "secret", {
      teamKey: "TRA3", owner: "org", repo: "app-updated",
    }, token);
    expect(update.statusCode).toBe(202);
    expect(JSON.parse(update.body).trustedReviewAuthors).toEqual(["codex-reviewer[bot]"]);
  });

  it("stores reviewProcess claude-code-review on a Legacy project, and ai-implement or null as null", async () => {
    const token = await login("secret");
    const post = (reviewProcess?: unknown) => request("/api/mappings", "POST", "secret", {
      teamKey: "RP1", owner: "org", repo: "app",
      ...(reviewProcess === undefined ? {} : { reviewProcess }),
    }, token);

    const created = await post("claude-code-review");
    expect(created.statusCode).toBe(202);
    expect(JSON.parse(created.body).reviewProcess).toBe("claude-code-review");

    const kept = await post();
    expect(JSON.parse(kept.body).reviewProcess).toBe("claude-code-review");

    const defaulted = await post("ai-implement");
    expect(JSON.parse(defaulted.body).reviewProcess).toBeNull();

    await post("claude-code-review");
    const reset = await post(null);
    expect(JSON.parse(reset.body).reviewProcess).toBeNull();
  });

  it.each([null, "legacy", "restate"] as const)("allows Codex review with historical lifecycle %s without changing it", async (reviewFixLifecycle) => {
    config.upsertMapping("CODEX", makeMapping({ owner: "org", repo: "app", reviewFixLifecycle }));
    const result = await admin.upsertMappingAction({
      teamKey: "CODEX", owner: "org", repo: "app", defaultBranch: "main",
      reviewProcess: "codex-code-review",
    }, adminConfig("secret"), makeFakeRegistry(provider));
    expect(result.status).toBe(202);
    expect(config.getMappings().CODEX).toMatchObject({ reviewProcess: "codex-code-review", reviewFixLifecycle });
  });

  it("creates a Codex mapping without an enablement dependency", async () => {
    const result = await admin.upsertMappingAction({
      teamKey: "NEWCODEX", owner: "org", repo: "app", defaultBranch: "main",
      reviewProcess: "codex-code-review",
    }, adminConfig("secret"), makeFakeRegistry(provider));
    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({ reviewProcess: "codex-code-review", reviewFixLifecycle: null });
    expect(result.body.syncJobId).toBeDefined();
  });

  it("stores reviewProcess claude-code-review-repository-fix", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "RP4", owner: "org", repo: "app", reviewProcess: "claude-code-review-repository-fix",
    }, token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).reviewProcess).toBe("claude-code-review-repository-fix");
  });

  it("stores null reviewProcess when absent on a new mapping", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", { teamKey: "RP2", owner: "org", repo: "app" }, token);
    expect(JSON.parse(res.body).reviewProcess).toBeNull();
  });

  it("rejects an unknown reviewProcess with the exact error", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "RP3", owner: "org", repo: "app", reviewProcess: "github",
    }, token);
    expect(res.statusCode).toBe(400);
    expectRefusal(res, "reviewProcess");
  });

  it("resets trustedReviewAuthors to the null default via an explicit null", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", {
      teamKey: "TRA4", owner: "org", repo: "app",
      trustedReviewAuthors: ["codex-reviewer[bot]"],
    }, token);

    const reset = await request("/api/mappings", "POST", "secret", {
      teamKey: "TRA4", owner: "org", repo: "app",
      trustedReviewAuthors: null,
    }, token);
    expect(reset.statusCode).toBe(202);
    expect(JSON.parse(reset.body).trustedReviewAuthors).toBeNull();
  });

  it("rejects a non-array, non-null trustedReviewAuthors with the exact error prefix", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "TRABAD1", owner: "org", repo: "app",
      trustedReviewAuthors: "codex-reviewer[bot]",
    }, token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("Trusted Review Authors must be a list of GitHub logins.");
  });

  it("rejects an empty-string entry (post-trim) with the exact error prefix", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "TRABAD2", owner: "org", repo: "app",
      trustedReviewAuthors: ["   "],
    }, token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("Trusted Review Authors must not hold a blank login.");
  });

  it("rejects an entry that fails the login regex with the exact error prefix", async () => {
    const token = await login("secret");
    for (const bad of ["Codex Reviewer", "-bad", "bot]"]) {
      const res = await request("/api/mappings", "POST", "secret", {
        teamKey: "TRABAD3", owner: "org", repo: "app",
        trustedReviewAuthors: [bad],
      }, token);
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe(`"${bad}" in Trusted Review Authors is not a GitHub login.`);
    }
  });

  it("rejects more than 20 entries with the exact error prefix", async () => {
    const token = await login("secret");
    const many = Array.from({ length: 21 }, (_, i) => `bot-${i}`);
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "TRABAD4", owner: "org", repo: "app",
      trustedReviewAuthors: many,
    }, token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("Trusted Review Authors may hold at most 20 logins, not 21.");
  });

  it("rejects a duplicate entry, including a duplicate created by lowercasing, with the exact error prefix", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret", {
      teamKey: "TRABAD5", owner: "org", repo: "app",
      trustedReviewAuthors: ["Foo", "foo"],
    }, token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe('Trusted Review Authors lists "foo" twice.');
  });
});

describe("admin runner-mode", () => {
  beforeEach(() => {
    delete process.env.RUNNER_MODE;
  });

  afterEach(() => {
    delete process.env.RUNNER_MODE;
  });

  it("GET /api/runner-mode returns the current mode and source", async () => {
    const token = await login("secret");
    const res = await request("/api/runner-mode", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.mode).toBe("default");
    expect(body.source).toBe("default");
  });

  it("POST /api/runner-mode persists a valid mode and returns 200", async () => {
    const token = await login("secret");
    const res = await request("/api/runner-mode", "POST", "secret", { mode: "local" }, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.mode).toBe("local");
    expect(body.source).toBe("db");

    // Confirm it survives a fresh GET
    const get = await request("/api/runner-mode", "GET", "secret", undefined, token);
    expect(JSON.parse(get.body).mode).toBe("local");
  });

  it("POST /api/runner-mode refuses the removed shadow mode and leaves the row alone", async () => {
    const token = await login("secret");
    await request("/api/runner-mode", "POST", "secret", { mode: "fly" }, token);
    const res = await request("/api/runner-mode", "POST", "secret", { mode: "shadow" }, token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("mode must be one of: default, gha, fly, local");
    const get = await request("/api/runner-mode", "GET", "secret", undefined, token);
    expect(JSON.parse(get.body).mode).toBe("fly");
  });

  it("GET /api/runner-mode lists ineligible mappings when a force is active (AII-306)", async () => {
    const token = await login("secret");
    const create = await request("/api/mappings", "POST", "secret", { teamKey: "BED", owner: "o", repo: "r", provider: "bedrock", awsRegion: "us-west-2" }, token);
    expect(create.statusCode, create.body).toBeLessThan(300);
    await request("/api/runner-mode", "POST", "secret", { mode: "fly" }, token);
    const res = await request("/api/runner-mode", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.mode).toBe("fly");
    expect(Array.isArray(body.ineligible)).toBe(true);
    const bed = body.ineligible.find((m: { teamKey: string }) => m.teamKey === "BED");
    expect(bed).toBeDefined();
    expect(bed.reason).toMatch(/bedrock/i);
  });

  it("GET /api/runner-mode has no ineligible list under non-forcing modes (AII-306)", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "BED", owner: "o", repo: "r", provider: "bedrock", awsRegion: "us-west-2" }, token);
    const res = await request("/api/runner-mode", "GET", "secret", undefined, token);
    const body = JSON.parse(res.body);
    expect(body.mode).toBe("default");
    expect(body.ineligible ?? []).toEqual([]);
  });

  it("POST /api/runner-mode fires the notify hook with old→new when a webhook is configured (AII-306)", async () => {
    notifyTextMock.mockClear();
    const token = await login("secret");
    const cfg = { ...adminConfig("secret"), notifyWebhookUrl: "https://hooks.example/x" };
    const req = new MockRequest("/api/runner-mode", "POST", { authorization: `Bearer ${token}` }, JSON.stringify({ mode: "fly" }));
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, cfg as never, makeFakeRegistry(provider));
    await res.done;
    expect(res.statusCode).toBe(200);
    expect(notifyTextMock).toHaveBeenCalledTimes(1);
    const [url, message] = notifyTextMock.mock.calls[0];
    expect(url).toBe("https://hooks.example/x");
    expect(message).toMatch(/default/);
    expect(message).toMatch(/fly/);
  });

  it("POST /api/runner-mode does not notify when no webhook is configured (AII-306)", async () => {
    notifyTextMock.mockClear();
    const token = await login("secret");
    const res = await request("/api/runner-mode", "POST", "secret", { mode: "fly" }, token);
    expect(res.statusCode).toBe(200);
    expect(notifyTextMock).not.toHaveBeenCalled();
  });

  it("POST /api/runner-mode rejects an invalid mode with 400", async () => {
    const token = await login("secret");
    const res = await request("/api/runner-mode", "POST", "secret", { mode: "bogus" }, token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("mode must be one of");
  });

  it("POST /api/runner-mode returns 409 when RUNNER_MODE env var is set", async () => {
    process.env.RUNNER_MODE = "gha";
    const token = await login("secret");
    const res = await request("/api/runner-mode", "POST", "secret", { mode: "fly" }, token);
    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    expect(body.error).toContain("RUNNER_MODE env var");
    expect(body.persisted).toBe("fly");
    // Runtime mode is still locked by env var
    expect(body.mode).toBe("gha");
    expect(body.source).toBe("env");

    // And the DB write actually happened — clearing the env var should
    // surface the persisted value.
    delete process.env.RUNNER_MODE;
    const get = await request("/api/runner-mode", "GET", "secret", undefined, token);
    expect(JSON.parse(get.body).mode).toBe("fly");
  });
});

describe("admin kg materialize-mode", () => {
  const kgRefreshDeps = { trigger: vi.fn(), status: vi.fn(), cancel: vi.fn() };

  beforeEach(() => {
    delete process.env.KG_MATERIALIZE_DIRECT;
  });

  afterEach(() => {
    delete process.env.KG_MATERIALIZE_DIRECT;
  });

  async function kgRequest(
    url: string,
    method: string,
    token: string,
    body?: unknown,
    withKgRefresh = true,
  ): Promise<{ statusCode: number; body: string }> {
    const req = new MockRequest(url, method, { authorization: `Bearer ${token}` }, body === undefined ? undefined : JSON.stringify(body));
    const res = new MockResponse();
    admin.handleAdminRequest(
      req as never,
      res as never,
      adminConfig("secret"),
      makeFakeRegistry(provider),
      withKgRefresh ? { kgRefresh: kgRefreshDeps } : {},
    );
    await res.done;
    return { statusCode: res.statusCode, body: res.body };
  }

  it("GET /api/kg/materialize-mode returns 501 when KG refresh is not configured", async () => {
    const token = await login("secret");
    const res = await kgRequest("/api/kg/materialize-mode", "GET", token, undefined, false);
    expect(res.statusCode).toBe(501);
  });

  it("POST /api/kg/materialize-mode returns 501 when KG refresh is not configured", async () => {
    const token = await login("secret");
    const res = await kgRequest("/api/kg/materialize-mode", "POST", token, { direct: true }, false);
    expect(res.statusCode).toBe(501);
  });

  it("GET /api/kg/materialize-mode returns the disabled default with nothing configured", async () => {
    const token = await login("secret");
    const res = await kgRequest("/api/kg/materialize-mode", "GET", token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.direct).toBe(false);
    expect(body.source).toBe("default");
  });

  it("POST /api/kg/materialize-mode persists and returns 200, and a follow-up GET confirms it", async () => {
    const token = await login("secret");
    const res = await kgRequest("/api/kg/materialize-mode", "POST", token, { direct: true });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.direct).toBe(true);
    expect(body.source).toBe("db");

    const get = await kgRequest("/api/kg/materialize-mode", "GET", token);
    expect(JSON.parse(get.body).direct).toBe(true);
  });

  it("POST /api/kg/materialize-mode rejects a non-boolean direct with 400", async () => {
    const token = await login("secret");
    const res = await kgRequest("/api/kg/materialize-mode", "POST", token, { direct: "yes" });
    expect(res.statusCode).toBe(400);
  });

  it("POST /api/kg/materialize-mode rejects a missing direct field with 400", async () => {
    const token = await login("secret");
    const res = await kgRequest("/api/kg/materialize-mode", "POST", token, {});
    expect(res.statusCode).toBe(400);
  });

  it("POST /api/kg/materialize-mode answers 200 and persists even when KG_MATERIALIZE_DIRECT is set (AII-1109)", async () => {
    process.env.KG_MATERIALIZE_DIRECT = "true";
    const token = await login("secret");
    const res = await kgRequest("/api/kg/materialize-mode", "POST", token, { direct: false });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ direct: false, source: "db" });

    const get = await kgRequest("/api/kg/materialize-mode", "GET", token);
    expect(JSON.parse(get.body).direct).toBe(false);
  });

  it("GET /api/kg/execution-mode reports the default and its source, 501 without KG refresh", async () => {
    const token = await login("secret");
    expect((await kgRequest("/api/kg/execution-mode", "GET", token, undefined, false)).statusCode).toBe(501);
    const res = await kgRequest("/api/kg/execution-mode", "GET", token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ mode: "github-actions", source: "default" });
  });

  it("POST /api/kg/execution-mode persists for an admin, and a follow-up GET reports source db", async () => {
    const token = await login("secret");
    const res = await kgRequest("/api/kg/execution-mode", "POST", token, { mode: "fly-machines" });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ mode: "fly-machines", source: "db" });
    const get = await kgRequest("/api/kg/execution-mode", "GET", token);
    expect(JSON.parse(get.body)).toEqual({ mode: "fly-machines", source: "db" });
  });

  it.each([{ mode: "both" }, { mode: "local-docker" }, { mode: 3 }, {}])("POST /api/kg/execution-mode rejects %j with 400", async (body) => {
    const token = await login("secret");
    const res = await kgRequest("/api/kg/execution-mode", "POST", token, body);
    expect(res.statusCode).toBe(400);
  });

  it("POST /api/kg/execution-mode refuses a non-admin session with 403", async () => {
    const token = adminSession.createSession({ email: "reader@eudoxus.ai", sub: "google|reader", provider: "google", name: "Reader" });
    const res = await kgRequest("/api/kg/execution-mode", "POST", token, { mode: "fly-machines" });
    expect(res.statusCode).toBe(403);
  });

  it("rejects an unauthenticated request with 401", async () => {
    const req = new MockRequest("/api/kg/materialize-mode", "GET");
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), { kgRefresh: kgRefreshDeps });
    await res.done;
    expect(res.statusCode).toBe(401);
  });
});

describe("admin kg refresh options removed (AII-1263)", () => {
  // trigger_kg_refresh's answer to an accepted refresh (src/restate/tools.ts).
  const kgRefreshDeps = {
    trigger: vi.fn(async (_opts?: { ref?: string; actorEmail?: string }) => ({ status: 202, body: { refreshing: true, triggerId: "t-0" } })),
    status: vi.fn(),
    cancel: vi.fn(),
  };

  beforeEach(() => {
    kgRefreshDeps.trigger.mockClear();
    kgRefreshDeps.status.mockReset();
  });

  async function kgRequest(
    url: string,
    method: string,
    token: string,
    body?: unknown,
    rawBody?: string,
  ): Promise<{ statusCode: number; body: string }> {
    const payload = rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body);
    const req = new MockRequest(url, method, { authorization: `Bearer ${token}` }, payload);
    const res = new MockResponse();
    admin.handleAdminRequest(
      req as never,
      res as never,
      adminConfig("secret"),
      makeFakeRegistry(provider),
      { kgRefresh: kgRefreshDeps },
    );
    await res.done;
    return { statusCode: res.statusCode, body: res.body };
  }

  it.each(["dryRun", "acceptNewBaseline"])("POST /api/kg/refresh with { %s: true } answers 400 option-removed and does not trigger", async (option) => {
    const token = await login("secret");
    const res = await kgRequest("/api/kg/refresh", "POST", token, { [option]: true });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "option-removed", option });
    expect(kgRefreshDeps.trigger).not.toHaveBeenCalled();
  });

  it("POST /api/kg/refresh with no body forwards the authenticated human caller", async () => {
    const token = await login("secret");
    const res = await kgRequest("/api/kg/refresh", "POST", token);
    expect(res.statusCode).toBe(202);
    expect(kgRefreshDeps.trigger).toHaveBeenCalledTimes(1);
    expect(kgRefreshDeps.trigger).toHaveBeenCalledWith(undefined, { kind: "human", email: null, sub: null, provider: null, role: "admin", grants: [] });
    expect(JSON.parse(res.body)).toMatchObject({ refreshing: true });
  });

  it("POST /api/kg/refresh with { dryRun: false } is the real refresh", async () => {
    const token = await login("secret");
    const res = await kgRequest("/api/kg/refresh", "POST", token, { dryRun: false });
    expect(res.statusCode).toBe(202);
    expect(kgRefreshDeps.trigger).toHaveBeenCalledWith(undefined, { kind: "human", email: null, sub: null, provider: null, role: "admin", grants: [] });
    expect(JSON.parse(res.body)).toEqual({ refreshing: true, triggerId: "t-0" });
  });

  it("POST /api/kg/refresh with an invalid JSON body returns 400 and does not trigger", async () => {
    const token = await login("secret");
    const res = await kgRequest("/api/kg/refresh", "POST", token, undefined, "{not json");
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("Invalid JSON body");
    expect(kgRefreshDeps.trigger).not.toHaveBeenCalled();
  });

  it.each([
    [409, { error: "refresh-in-progress" }],
    [501, { error: "kg-source-repo-not-configured" }],
    [422, { error: "preflight-failed", precondition: "preflight-failed", detail: "acme/kg — contents: read — HTTP 404" }],
    [507, { error: "insufficient-storage", detail: "less than 209715200 bytes free on the volume" }],
  ])("POST /api/kg/refresh passes a %i tool answer through with its body (AII-901)", async (status, body) => {
    kgRefreshDeps.trigger.mockResolvedValueOnce({ status, body } as never);
    const token = await login("secret");
    const res = await kgRequest("/api/kg/refresh", "POST", token);
    expect(res.statusCode).toBe(status);
    expect(JSON.parse(res.body)).toMatchObject(body);
  });

  it("POST /api/kg/refresh answers 202 { refreshing, triggerId } after a submit", async () => {
    kgRefreshDeps.trigger.mockResolvedValueOnce({ status: 202, body: { refreshing: true, triggerId: "t-1" } } as never);
    const token = await login("secret");
    const res = await kgRequest("/api/kg/refresh", "POST", token);
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body)).toMatchObject({ refreshing: true, triggerId: "t-1" });
  });

  it("POST /api/kg/refresh answers 503 restate-unavailable with the body untouched", async () => {
    kgRefreshDeps.trigger.mockResolvedValueOnce({ status: 503, body: { error: "restate-unavailable" } } as never);
    const token = await login("secret");
    const res = await kgRequest("/api/kg/refresh", "POST", token);
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "restate-unavailable" });
  });

  it("a second quick POST /api/kg/refresh answers 409 refresh-in-progress (one workflow: KgRepo.trigger's live-refresh answer, pinned in tools.test.ts)", async () => {
    kgRefreshDeps.trigger
      .mockResolvedValueOnce({ status: 202, body: { refreshing: true, triggerId: "t-1" } } as never)
      .mockResolvedValueOnce({ status: 409, body: { error: "refresh-in-progress" } } as never);
    const token = await login("secret");
    const first = await kgRequest("/api/kg/refresh", "POST", token);
    const second = await kgRequest("/api/kg/refresh", "POST", token);
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(409);
    expect(JSON.parse(second.body)).toMatchObject({ error: "refresh-in-progress" });
  });

  it("GET /api/kg/status keeps the status body shape, and answers 503 when unavailable", async () => {
    kgRefreshDeps.status
      .mockResolvedValueOnce({ status: 200, body: { stage: "idle", lastRefresh: null } })
      .mockResolvedValueOnce({ status: 503, body: { error: "restate-unavailable" } });
    const token = await login("secret");
    const ok = await kgRequest("/api/kg/status", "GET", token);
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ stage: "idle", lastRefresh: null });
    const down = await kgRequest("/api/kg/status", "GET", token);
    expect(down.statusCode).toBe(503);
    expect(JSON.parse(down.body)).toEqual({ error: "restate-unavailable" });
  });
});

const FLY_SECRETS = "/v1/apps/ai-implement-sessions/secrets";

describe("admin secrets", () => {
  function secretsConfig(): Parameters<typeof admin.handleAdminRequest>[2] {
    return {
      adminAccessCode: "secret",
      flySessionsToken: "fly-token",
      flySessionsApp: "ai-implement-sessions",
      flySessionsRegion: null,
      githubAppId: "test-app-id",
      githubAppPrivateKey: "test-private-key",
    };
  }

  async function requestFly(url: string, method: string, token: string, body?: unknown): Promise<{ statusCode: number; body: string }> {
    const req = new MockRequest(url, method, { authorization: `Bearer ${token}` }, body !== undefined ? JSON.stringify(body) : undefined);
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, secretsConfig(), makeFakeRegistry(provider));
    await res.done;
    return { statusCode: res.statusCode, body: res.body };
  }

  describe.each(["constructor", "toString", "__proto__"])("secrets reject inherited mapping %s", (teamKey) => {
    it.each([
      ["GET", "", undefined],
      ["POST", "", { name: "DATABASE_URL", value: "postgres://localhost/db" }],
      ["DELETE", "/DATABASE_URL", undefined],
    ] as const)("%s returns 404 without a secret call", async (method, suffix, body) => {
      const token = await login("secret");
      const fake = fakeFetch({}).install();
      const res = await requestFly(`/api/mappings/${teamKey}/secrets${suffix}`, method, token, body);

      expect.soft(res.statusCode).toBe(404);
      expect.soft(JSON.parse(res.body)).toEqual({ error: "Team not found" });
      expect(fake.calls).toHaveLength(0);
    });
  });

  it("returns 503 when Fly config is not set on GET secrets", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings/ENG/secrets", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(503);
  });

  it("returns 503 when Fly config is not set on POST secrets", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings/ENG/secrets", "POST", "secret", { name: "DB", value: "x" }, token);
    expect(res.statusCode).toBe(503);
  });

  it("returns 503 when Fly config is not set on DELETE secret", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings/ENG/secrets/DB_URL", "DELETE", "secret", undefined, token);
    expect(res.statusCode).toBe(503);
  });

  it("GET secrets returns 401 without auth token", async () => {
    const res = await request("/api/mappings/ENG/secrets", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("GET secrets returns 404 for unknown team", async () => {
    const token = await login("secret");
    const res = await requestFly("/api/mappings/NOPE/secrets", "GET", token);
    expect(res.statusCode).toBe(404);
  });

  it("GET secrets lists only team-prefixed secrets with prefix stripped", async () => {
    const flySecrets = [
      { name: "ENG_DATABASE_URL", digest: "abc", created_at: "2026-01-01T00:00:00Z" },
      { name: "ENG_STRIPE_KEY", digest: "def", created_at: "2026-01-02T00:00:00Z" },
      { name: "OTHER_SECRET", digest: "ghi", created_at: "2026-01-03T00:00:00Z" },
    ];
    fakeFetch({ [`GET ${FLY_SECRETS}`]: { json: { secrets: flySecrets } } }).install();

    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    const res = await requestFly("/api/mappings/ENG/secrets", "GET", token);
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body);
    expect(data).toHaveLength(2);
    expect(data[0].name).toBe("DATABASE_URL");
    expect(data[1].name).toBe("STRIPE_KEY");
  });

  it("POST secrets sets a secret with team prefix via Machines REST", async () => {
    const fake = fakeFetch({ [`POST ${FLY_SECRETS}`]: { json: { version: 101 } } }).install();

    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    const res = await requestFly("/api/mappings/ENG/secrets", "POST", token, { name: "DATABASE_URL", value: "postgres://localhost/db" });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).name).toBe("DATABASE_URL");

    expect(fake.calls[0].url.origin).toBe("https://api.machines.dev");
    expect(JSON.parse(fake.calls[0].body)).toEqual({ values: { ENG_DATABASE_URL: "postgres://localhost/db" } });
  });

  it("an admin-set secret appears in the launch reader", async () => {
    const stored: Record<string, string> = {};
    const fake = fakeFetch({
      [`POST ${FLY_SECRETS}`]: (call) => {
        Object.assign(stored, JSON.parse(call.body).values);
        return { json: { version: 99, secrets: Object.entries(stored).map(([name, value]) => ({ name, value })) } };
      },
      [`GET ${FLY_SECRETS}`]: () => ({ json: { secrets: Object.keys(stored).map((name) => ({ name, digest: "digest", created_at: "2026-11-13" })) } }),
    }).install();
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);
    const res = await requestFly("/api/mappings/ENG/secrets", "POST", token, { name: "DATABASE_URL", value: "secret" });
    expect(res.statusCode).toBe(200);
    const { listAppSecrets } = await import("../fly-machines.js");
    expect((await listAppSecrets("fly-token", "ai-implement-sessions")).map((s) => s.name)).toEqual(["ENG_DATABASE_URL"]);
    for (const call of fake.calls) expect(call.url.origin).toBe("https://api.machines.dev");
  });

  it("DELETE missing team secret succeeds", async () => {
    fakeFetch({ [`DELETE ${FLY_SECRETS}/ENG_MISSING`]: { json: { version: 100 } } }).install();
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);
    const res = await requestFly("/api/mappings/ENG/secrets/MISSING", "DELETE", token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ deleted: true });
  });

  it("POST secrets returns 400 when name is missing", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    const res = await requestFly("/api/mappings/ENG/secrets", "POST", token, { value: "somevalue" });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("required");
  });

  it("POST secrets returns 400 for invalid name characters", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    const res = await requestFly("/api/mappings/ENG/secrets", "POST", token, { name: "bad name!", value: "val" });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("letters");
  });

  it("POST secrets normalizes lowercase names to uppercase", async () => {
    fakeFetch({ [`POST ${FLY_SECRETS}`]: { json: { version: 1 } } }).install();

    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    const res = await requestFly("/api/mappings/ENG/secrets", "POST", token, { name: "database_url", value: "val" });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).name).toBe("DATABASE_URL");
  });

  it("DELETE secret unsets the team-prefixed secret via Machines REST", async () => {
    const fake = fakeFetch({ [`DELETE ${FLY_SECRETS}/ENG_DATABASE_URL`]: { json: { version: 102 } } }).install();

    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    const res = await requestFly("/api/mappings/ENG/secrets/DATABASE_URL", "DELETE", token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).deleted).toBe(true);

    expect(fake.calls[0].url.href).toBe(`https://api.machines.dev${FLY_SECRETS}/ENG_DATABASE_URL`);
  });

  it("DELETE secret returns 404 when Fly returns HTTP 404 for unknown secret", async () => {
    fakeFetch({ [`DELETE ${FLY_SECRETS}/ENG_NONEXISTENT`]: { status: 404 } }).install();

    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    const res = await requestFly("/api/mappings/ENG/secrets/NONEXISTENT", "DELETE", token);
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error).toContain("not found");
  });

  it("POST secrets returns 400 for reserved bare name GITHUB_TOKEN", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    const res = await requestFly("/api/mappings/ENG/secrets", "POST", token, { name: "GITHUB_TOKEN", value: "evil" });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("reserved");
  });

  it("POST secrets returns 400 for reserved bare names with GITHUB_ prefix", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    for (const name of ["GITHUB_OWNER", "ISSUE_ID", "AI_IMPLEMENT_TEAM", "ORCHESTRATOR_URL", "RUN_TOKEN", "ANTHROPIC_API_KEY"]) {
      const res = await requestFly("/api/mappings/ENG/secrets", "POST", token, { name, value: "x" });
      expect(res.statusCode, `expected 400 for reserved name ${name}`).toBe(400);
      expect(JSON.parse(res.body).error).toContain("reserved");
    }
  });

  it("POST secrets returns 400 for malformed JSON", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    const req = new MockRequest("/api/mappings/ENG/secrets", "POST", { authorization: `Bearer ${token}` }, "not-json{{{");
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, secretsConfig(), makeFakeRegistry(provider));
    await res.done;
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("Invalid");
  });
});

describe("admin settings", () => {
  beforeEach(() => {
    delete process.env.FLY_SESSIONS_APP;
    delete process.env.FLY_SESSIONS_REGION;
  });

  afterEach(() => {
    delete process.env.FLY_SESSIONS_APP;
    delete process.env.FLY_SESSIONS_REGION;
  });

  it("GET /api/settings returns current settings", async () => {
    const token = await login("secret");
    const res = await request("/api/settings", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toHaveProperty("flySessionsApp");
    expect(body).toHaveProperty("flySessionsRegion");
    expect(body.flySessionsApp.runtimeValue).toBeNull();
    expect(body.flySessionsApp.dbValue).toBeNull();
  });

  describe("KG graph source settings (AII-1974)", () => {
    const savedSecret = process.env.RUNNER_TOKEN_SECRET;
    const TOKEN = "SENTINEL-stardog-token-987654321";
    const getSettings = async (token: string) => JSON.parse((await request("/api/settings", "GET", "secret", undefined, token)).body);
    const postStardog = async (token: string, body: unknown) =>
      request("/api/kg/stardog", "POST", "secret", body as never, token);

    beforeEach(() => {
      process.env.RUNNER_TOKEN_SECRET = "admin-kg-source-test-key";
    });
    afterEach(() => {
      if (savedSecret === undefined) delete process.env.RUNNER_TOKEN_SECRET;
      else process.env.RUNNER_TOKEN_SECRET = savedSecret;
    });

    it("POST /api/kg/stardog stores the token encrypted and no response holds it", async () => {
      const token = await login("secret");
      const res = await postStardog(token, { token: TOKEN });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ tokenSet: true });
      expect(res.body).not.toContain(TOKEN);
      const row = dedup.getDb().prepare("SELECT ciphertext FROM model_protected_secrets WHERE secret_ref = ?").get("kg-store:stardog-run-token") as { ciphertext: Buffer };
      expect(row.ciphertext.toString()).not.toContain(TOKEN);
      const settings = await getSettings(token);
      expect(settings.stardogTokenSet).toBe(true);
      expect(JSON.stringify(settings)).not.toContain(TOKEN);
    });

    it("POST /api/kg/stardog trims a trailing newline before storing the token", async () => {
      const token = await login("secret");
      const res = await postStardog(token, { token: `${TOKEN}\n` });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ tokenSet: true });
      expect(res.body).not.toContain(TOKEN);
      expect(modules.kgGraphSource.getStardogRunToken()).toBe(TOKEN);
    });

    it("POST /api/kg/stardog answers 400 for an empty token and does not clear a stored one", async () => {
      const token = await login("secret");
      await postStardog(token, { token: TOKEN });
      for (const body of [{ token: "" }, { token: " \n\t " }, {}, { token: 5 }]) {
        const res = await postStardog(token, body);
        expect(res.statusCode).toBe(400);
        expect(res.body).not.toContain(TOKEN);
      }
      expect((await getSettings(token)).stardogTokenSet).toBe(true);
    });

    it("POST /api/kg/stardog answers with no KG refresh configured", async () => {
      const token = await login("secret");
      const res = await requestWithDeps("/api/kg/stardog", "POST", token, {}, { token: TOKEN });
      expect(res.statusCode).toBe(200);
    });

    it("a non-admin session gets 403 on POST /api/kg/stardog", async () => {
      const token = adminSession.createSession({ email: "reader@eudoxus.ai", sub: "google|reader", provider: "google", name: "Reader" });
      const res = await postStardog(token, { token: TOKEN });
      expect(res.statusCode).toBe(403);
      const row = dedup.getDb().prepare("SELECT 1 FROM model_protected_secrets WHERE secret_ref = ?").get("kg-store:stardog-run-token");
      expect(row).toBeUndefined();
    });

    it("POST /api/settings stores the non-secret Stardog values and never the token", async () => {
      const token = await login("secret");
      const res = await request("/api/settings", "POST", "secret", {
        kg_stardog_db: "builddown-kg",
        kg_stardog_run_endpoint: "https://tenant.stardog.run/kg",
        kg_stardog_run_console: "https://console.stardog.run",
        kg_stardog_run_platform: "https://import.stardog.run",
      } as never, token);
      expect(res.statusCode).toBe(200);
      const settings = await getSettings(token);
      expect(settings).toMatchObject({
        kg_stardog_db: "builddown-kg",
        kg_stardog_run_endpoint: "https://tenant.stardog.run/kg",
        kg_stardog_run_console: "https://console.stardog.run",
        kg_stardog_run_platform: "https://import.stardog.run",
        stardogTokenSet: false,
      });
      expect(settings).not.toHaveProperty("token");
    });

    it("round-trips Sources in both responses, preserves omitted text, and clears", async () => {
      const token = await login("secret");
      const text = "# exact text\ncode_repo: {doc_globs: ['docs/**']}\n";
      const saved = await request("/api/settings", "POST", "secret", { kg_sources_yml: text } as never, token);
      expect(saved.statusCode).toBe(200);
      expect(JSON.parse(saved.body as string).kg_sources_yml).toBe(text);
      expect((await getSettings(token)).kg_sources_yml).toBe(text);
      await request("/api/settings", "POST", "secret", { kg_graph_label: "Label" } as never, token);
      expect((await getSettings(token)).kg_sources_yml).toBe(text);
      for (const value of [null, ""]) {
        await request("/api/settings", "POST", "secret", { kg_sources_yml: value } as never, token);
        expect((await getSettings(token)).kg_sources_yml).toBe("");
      }
    });

    it.each([
      ["[]", "YAML map"], ["scalar", "YAML map"], ["a: [", "invalid YAML"],
      ["x".repeat(32769), "32,768"],
      ...["code_repo", "secondary_repos"].flatMap(repo => ["doc_globs", "doc_exclude"].flatMap(field =>
        ["/etc/passwd", "docs/../secret"].map(path => {
          const entry = { [field]: [path] };
          return [JSON.stringify({ [repo]: repo === "code_repo" ? entry : [entry] }), field];
        }))),
    ])("refuses invalid Sources without changing other settings", async (text, cause) => {
      const token = await login("secret");
      await request("/api/settings", "POST", "secret", { kg_sources_yml: "saved: true\n", kg_graph_label: "Original" } as never, token);
      const res = await request("/api/settings", "POST", "secret", { kg_sources_yml: text, kg_graph_label: "Changed" } as never, token);
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain(cause);
      expect(await getSettings(token)).toMatchObject({ kg_sources_yml: "saved: true\n", kg_graph_label: "Original" });
    });

    it("POST /api/settings stores and returns the graph details and namespace rows", async () => {
      const token = await login("secret");
      const res = await request("/api/settings", "POST", "secret", {
        kg_namespace: "https://kg.builddown.dev/",
        kg_graph_name: "builddown-kg",
        kg_code_repo: "BuildDownAI/bd-knowledge-graph",
        kg_graph_label: "Builddown KG",
      } as never, token);
      expect(res.statusCode).toBe(200);
      const settings = await getSettings(token);
      expect(settings).toMatchObject({
        kg_namespace: "https://kg.builddown.dev/",
        kg_graph_name: "builddown-kg",
        kg_code_repo: "BuildDownAI/bd-knowledge-graph",
        kg_graph_label: "Builddown KG",
      });
    });

    it("POST /api/settings clears an empty graph detail row and preserves an omitted one", async () => {
      const token = await login("secret");
      await request("/api/settings", "POST", "secret", {
        kg_namespace: "https://kg.builddown.dev/",
        kg_graph_name: "builddown-kg",
        kg_code_repo: "BuildDownAI/bd-knowledge-graph",
        kg_graph_label: "Builddown KG",
      } as never, token);
      const res = await request("/api/settings", "POST", "secret", {
        kg_namespace: "",
        kg_graph_label: "Renamed",
      } as never, token);
      expect(res.statusCode).toBe(200);
      const settings = await getSettings(token);
      expect(settings).toMatchObject({
        kg_namespace: "",
        kg_graph_name: "builddown-kg",
        kg_code_repo: "BuildDownAI/bd-knowledge-graph",
        kg_graph_label: "Renamed",
      });
    });

    it("GET /api/settings returns the password-mode defaults, and saving them back stores them unchanged", async () => {
      vi.stubEnv("KG_STARDOG_ENDPOINT", "https://stardog.example");
      vi.stubEnv("KG_STARDOG_USER", "kg-user");
      vi.stubEnv("KG_STARDOG_PASSWORD", "password-sentinel");
      try {
        const token = await login("secret");
        await request("/api/settings", "POST", "secret", { kg_stardog_db: "bd-kg-7" } as never, token);
        const defaults = { kg_namespace: "https://kg.builddown.ai/bd-kg-7/", kg_graph_name: "bd-kg-7" };
        expect(await getSettings(token)).toMatchObject(defaults);
        const res = await request("/api/settings", "POST", "secret", defaults as never, token);
        expect(res.statusCode).toBe(200);
        const rows = dedup.getDb().prepare("SELECT key, value FROM settings WHERE key IN ('kg_namespace', 'kg_graph_name') ORDER BY key").all();
        expect(rows).toEqual([
          { key: "kg_graph_name", value: defaults.kg_graph_name },
          { key: "kg_namespace", value: defaults.kg_namespace },
        ]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([
      ["kg_namespace", "not-a-url"],
      ["kg_namespace", "javascript:alert(1)"],
      ["kg_graph_name", "bad/name"],
      ["kg_graph_name", "bad name"],
      ["kg_code_repo", "no-slash"],
      ["kg_code_repo", "owner/name/extra"],
      ["kg_code_repo", "-owner/name"],
      ["kg_graph_label", "bad\nlabel"],
      ["kg_graph_label", "Label\n"],
      ["kg_graph_label", "\nLabel"],
      ["kg_graph_label", "x".repeat(201)],
      ["kg_graph_label", ` ${"x".repeat(200)} `],
      ["kg_graph_label", `${"x".repeat(200)}\n`],
    ])("POST /api/settings answers 400 for a bad %s and stores nothing", async (field, value) => {
      const token = await login("secret");
      await request("/api/settings", "POST", "secret", {
        kg_stardog_db: "builddown-kg",
        kg_namespace: "https://kg.builddown.dev/",
        kg_graph_name: "builddown-kg",
        kg_code_repo: "BuildDownAI/bd-knowledge-graph",
        kg_graph_label: "Builddown KG",
      } as never, token);
      const res = await request("/api/settings", "POST", "secret", {
        kg_stardog_db: "changed-db",
        kg_graph_label: "Changed label",
        [field]: value,
      } as never, token);
      expect(res.statusCode).toBe(400);
      expect(await getSettings(token)).toMatchObject({
        kg_stardog_db: "builddown-kg",
        kg_namespace: "https://kg.builddown.dev/",
        kg_graph_name: "builddown-kg",
        kg_code_repo: "BuildDownAI/bd-knowledge-graph",
        kg_graph_label: "Builddown KG",
      });
    });

    it("POST /api/settings accepts a 200-character graph label", async () => {
      const token = await login("secret");
      const label = "x".repeat(200);
      const res = await request("/api/settings", "POST", "secret", { kg_graph_label: label } as never, token);
      expect(res.statusCode).toBe(200);
      expect((await getSettings(token)).kg_graph_label).toBe(label);
    });

    it("POST /api/settings with kgGraphSource does not write the source row", async () => {
      const token = await login("secret");
      const res = await request("/api/settings", "POST", "secret", { kgGraphSource: "stardog_run" } as never, token);
      expect(res.statusCode).toBe(200);
      expect(dedup.getDb().prepare("SELECT value FROM settings WHERE key = 'kg_graph_source'").get()).toBeUndefined();
    });

    it("GET /api/settings reports the Stardog image as stardog_run", async () => {
      const token = await login("secret");
      const res = await requestWithDeps("/api/settings", "GET", token, { isRemoteKgStore: () => true });
      expect(JSON.parse(res.body).kgGraphSource).toBe("stardog_run");
    });

    it("GET /api/settings answers sidecar on a local graph image whatever the stored row says", async () => {
      const token = await login("secret");
      // `isRemoteKgStore` is false without the `.base-only` marker (src/__tests__/kg-sidecar.test.ts
      // proves the marker itself). A stale `stardog_run` row must not change what the image serves.
      modules.kgGraphSource.setKgGraphSource("stardog_run");
      expect(dedup.getDb().prepare("SELECT value FROM settings WHERE key = 'kg_graph_source'").get())
        .toEqual({ value: "stardog_run" });
      const res = await requestWithDeps("/api/settings", "GET", token, { isRemoteKgStore: () => false });
      expect(JSON.parse(res.body).kgGraphSource).toBe("sidecar");
    });
  });

  describe("runnerImageAllowedPrefixes (AII-1321)", () => {
    const post = async (token: string, body: unknown) => request("/api/settings", "POST", "secret", body as never, token);
    const get = async (token: string) => JSON.parse((await request("/api/settings", "GET", "secret", undefined, token)).body);

    it("GET returns value, effective and builtIn with no row", async () => {
      const token = await login("secret");
      expect((await get(token)).runnerImageAllowedPrefixes).toEqual({
        value: null,
        effective: [],
        builtIn: ["ghcr.io/builddownai/", "ghcr.io/<owner>/"],
      });
    });

    it("POST stores a valid list joined with commas, and GET agrees", async () => {
      const token = await login("secret");
      const res = await post(token, { runnerImageAllowedPrefixes: " ghcr.io/a/ , ,registry.example.com:5000/team/b/ " });
      expect(res.statusCode).toBe(200);
      const expected = { value: "ghcr.io/a/,registry.example.com:5000/team/b/", effective: ["ghcr.io/a/", "registry.example.com:5000/team/b/"] };
      expect(JSON.parse(res.body).runnerImageAllowedPrefixes).toMatchObject(expected);
      expect((await get(token)).runnerImageAllowedPrefixes).toMatchObject(expected);
    });

    it.each([[null], ["   "]])("POST %j deletes the row", async (value) => {
      const token = await login("secret");
      await post(token, { runnerImageAllowedPrefixes: "ghcr.io/a/" });
      const res = await post(token, { runnerImageAllowedPrefixes: value });
      expect(res.statusCode).toBe(200);
      expect((await get(token)).runnerImageAllowedPrefixes).toMatchObject({ value: null, effective: [] });
    });

    it.each([
      ["a non-string", 5, "runnerImageAllowedPrefixes must be a string or null"],
      ["over 1000 characters", "ghcr.io/" + "a".repeat(1000) + "/", undefined],
      ["a space inside an entry", "ghcr.io/a b/", undefined],
      ["a wildcard", "ghcr.io/a*/", undefined],
      ["an entry without a trailing slash", "ghcr.io/acme", 'each prefix must end with "/"'],
      ["a bare registry host", "ghcr.io/", undefined],
      ["an empty path segment", "ghcr.io//", undefined],
    ])("POST rejects %s with 400 and writes nothing", async (_label, value, message) => {
      const token = await login("secret");
      const res = await post(token, { runnerImageAllowedPrefixes: value, retryPolicy: { stageRetries: 0 } });
      expect(res.statusCode).toBe(400);
      if (message) expect(JSON.parse(res.body).error).toBe(message);
      const after = await get(token);
      expect(after.runnerImageAllowedPrefixes.value).toBeNull();
      expect(after.retryPolicy).toEqual(after.retryPolicyDefaults);
    });

    it("POST refuses a user-role session with 403", async () => {
      const token = adminSession.createSession({ email: "reader@eudoxus.ai", sub: "google|reader", provider: "google", name: "Reader" });
      const res = await request("/api/settings", "POST", "secret", { runnerImageAllowedPrefixes: "ghcr.io/a/" } as never, token);
      expect(res.statusCode).toBe(403);
    });
  });

  /** A fake Restate: `set_runner_backend` merges into `state`, and the refresh reads it back through the real cache. */
  function fakeRunnerBackend(opts: { down?: boolean } = {}) {
    const state = { app: null as string | null, region: null as string | null };
    const callTool = vi.fn(async (_name: string, args: Record<string, unknown>) => {
      if (opts.down) return { status: "unavailable" as const };
      Object.assign(state, args.patch);
      return { status: "ok" as const, content: [{ type: "text", text: JSON.stringify(state) }] };
    });
    const refreshRunnerBackendCache = async () => {
      await modules.orchestratorSettings.refreshRunnerBackendCache({ readFlyMachines: async () => ({ ...state }) });
    };
    return { deps: { callTool: callTool as never, refreshRunnerBackendCache }, callTool, state };
  }

  it("POST /api/settings writes flySessionsApp through set_runner_backend and the next GET reports source restate", async () => {
    const token = await login("secret");
    const fake = fakeRunnerBackend();
    const res = await requestWithDeps("/api/settings", "POST", token, fake.deps, { flySessionsApp: "my-sessions-app" });
    expect(res.statusCode).toBe(200);
    expect(fake.callTool).toHaveBeenCalledWith(
      "set_runner_backend",
      { backend: "fly-machines", patch: { app: "my-sessions-app" } },
      expect.objectContaining({ role: "admin" }),
    );
    expect(JSON.parse(res.body).flySessionsApp).toMatchObject({ runtimeValue: "my-sessions-app", source: "restate" });
    const get = JSON.parse((await request("/api/settings", "GET", "secret", undefined, token)).body);
    expect(get.runnerBackendSource).toBe("restate");
    for (const field of [get.flySessionsApp, get.flySessionsRegion]) {
      expect(field).not.toHaveProperty("overriddenByEnv");
      expect(field).toHaveProperty("dbValue");
      expect(field).toHaveProperty("envValue");
    }
    expect(get.flySessionsApp).toMatchObject({ runtimeValue: "my-sessions-app", source: "restate" });
    expect(get.flySessionsApp.dbValue).toBeNull();
  });

  it("POST /api/settings stores null for a whitespace-only value", async () => {
    const token = await login("secret");
    const fake = fakeRunnerBackend();
    const res = await requestWithDeps("/api/settings", "POST", token, fake.deps, { flySessionsApp: "   " });
    expect(res.statusCode).toBe(200);
    expect(fake.callTool.mock.calls[0][1]).toEqual({ backend: "fly-machines", patch: { app: null } });
    expect(JSON.parse(res.body).flySessionsApp.runtimeValue).toBeNull();
  });

  it("POST /api/settings answers 503 and writes no row when Restate is down", async () => {
    const token = await login("secret");
    const fake = fakeRunnerBackend({ down: true });
    const res = await requestWithDeps("/api/settings", "POST", token, fake.deps, { flySessionsApp: "x", flySessionsRegion: "iad" });
    expect(res.statusCode).toBe(503);
    const get = JSON.parse((await request("/api/settings", "GET", "secret", undefined, token)).body);
    expect(get.flySessionsApp.dbValue).toBeNull();
    expect(get.flySessionsRegion.dbValue).toBeNull();
    expect(get.runnerBackendSource).toBe("not-loaded");
    for (const field of [get.flySessionsApp, get.flySessionsRegion]) {
      expect(field).not.toHaveProperty("overriddenByEnv");
      expect(field).toHaveProperty("dbValue");
      expect(field).toHaveProperty("envValue");
    }
  });

  it("POST /api/settings answers 503 when callTool throws", async () => {
    const token = await login("secret");
    const res = await requestWithDeps("/api/settings", "POST", token, { callTool: (async () => { throw new Error("boom"); }) as never }, { flySessionsRegion: "iad" });
    expect(res.statusCode).toBe(503);
  });

  it("GET /api/settings reports source not-loaded before any Restate read, with a null runtime value despite env", async () => {
    process.env.FLY_SESSIONS_APP = "env-app";
    const token = await login("secret");
    const get = JSON.parse((await request("/api/settings", "GET", "secret", undefined, token)).body);
    expect(get.runnerBackendSource).toBe("not-loaded");
    for (const field of [get.flySessionsApp, get.flySessionsRegion]) {
      expect(field).not.toHaveProperty("overriddenByEnv");
      expect(field).toHaveProperty("dbValue");
      expect(field).toHaveProperty("envValue");
    }
    expect(get.flySessionsApp).toMatchObject({ runtimeValue: null, source: "not-loaded", envValue: "env-app", dbValue: null });
  });


  it("GET and POST /api/settings require auth", async () => {
    const get = await request("/api/settings", "GET", "secret");
    expect(get.statusCode).toBe(401);
    const post = await request("/api/settings", "POST", "secret", { flySessionsApp: "x" });
    expect(post.statusCode).toBe(401);
  });

  it("POST /api/settings returns 400 for non-object JSON body", async () => {
    const token = await login("secret");
    for (const body of ["null", '"a string"', "42", "[]"]) {
      const req = new MockRequest("/api/settings", "POST", { authorization: `Bearer ${token}` }, body);
      const res = new MockResponse();
      admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider));
      await res.done;
      expect(res.statusCode).toBe(400);
    }
  });

  it("GET /api/settings returns retryPolicy and retryPolicyDefaults", async () => {
    const token = await login("secret");
    const res = await request("/api/settings", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.retryPolicy).toEqual(body.retryPolicyDefaults);
    expect(body.retryPolicyDefaults).toMatchObject({
      requestRetries: 2,
      stageRetries: 1,
      pushRetries: 2,
      backoffInitialMs: 30_000,
      backoffMaxMs: 300_000,
      backoffJitter: 0.2,
      reviewMaxTurns: 30,
    });
  });

  it("POST /api/settings with retryPolicy.backoffInitialMs = 5 returns 400 and writes nothing", async () => {
    const token = await login("secret");
    const res = await request("/api/settings", "POST", "secret", { retryPolicy: { backoffInitialMs: 5 } }, token);
    expect(res.statusCode).toBe(400);
    const after = await request("/api/settings", "GET", "secret", undefined, token);
    expect(JSON.parse(after.body).retryPolicy).toEqual(JSON.parse(after.body).retryPolicyDefaults);
  });

  it("POST /api/settings with legacy retryPolicy.reviewMaxTurns = 2 is ignored", async () => {
    const token = await login("secret");
    const res = await request("/api/settings", "POST", "secret", { retryPolicy: { reviewMaxTurns: 2 } }, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).retryPolicy.reviewMaxTurns).toBe(30);
  });

  it("POST /api/settings with legacy reviewMaxTurns saves other fields and returns the default", async () => {
    const token = await login("secret");
    const res = await request("/api/settings", "POST", "secret", { retryPolicy: { reviewMaxTurns: 40, stageRetries: 0 } }, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).retryPolicy.reviewMaxTurns).toBe(30);
    expect(JSON.parse(res.body).retryPolicy.stageRetries).toBe(0);
    const after = await request("/api/settings", "GET", "secret", undefined, token);
    expect(JSON.parse(after.body).retryPolicy.reviewMaxTurns).toBe(30);
    expect(JSON.parse(after.body).retryPolicy.stageRetries).toBe(0);
  });

  it("POST /api/settings with retryPolicy: null resets to defaults", async () => {
    const token = await login("secret");
    await request("/api/settings", "POST", "secret", { retryPolicy: { stageRetries: 0 } }, token);
    const res = await request("/api/settings", "POST", "secret", { retryPolicy: null }, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).retryPolicy).toEqual(JSON.parse(res.body).retryPolicyDefaults);
  });

  it("POST /api/settings with an unknown retryPolicy key returns 400 and writes nothing", async () => {
    const token = await login("secret");
    const res = await request("/api/settings", "POST", "secret", { retryPolicy: { reviewMaxTurns: 60, junk: "x" } }, token);
    expect(res.statusCode).toBe(400);
    const after = await request("/api/settings", "GET", "secret", undefined, token);
    expect(JSON.parse(after.body).retryPolicy).toEqual(JSON.parse(after.body).retryPolicyDefaults);
  });

  it("POST /api/settings with retryPolicy.backoffMaxMs = 1e12 returns 400", async () => {
    const token = await login("secret");
    const res = await request("/api/settings", "POST", "secret", { retryPolicy: { backoffMaxMs: 1_000_000_000_000 } }, token);
    expect(res.statusCode).toBe(400);
  });

  it("saving {} resets previously saved retry fields to defaults", async () => {
    const token = await login("secret");
    await request("/api/settings", "POST", "secret", { retryPolicy: { stageRetries: 0 } }, token);
    const res = await request("/api/settings", "POST", "secret", { retryPolicy: {} }, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).retryPolicy).toEqual(JSON.parse(res.body).retryPolicyDefaults);
    const after = await request("/api/settings", "GET", "secret", undefined, token);
    expect(JSON.parse(after.body).retryPolicy).toEqual(JSON.parse(after.body).retryPolicyDefaults);
  });

  it("GET /api/settings returns linearPickupLabel with value/effective/default", async () => {
    const token = await login("secret");
    const res = await request("/api/settings", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.linearPickupLabel).toEqual({ value: null, effective: "AI-Implement", default: "AI-Implement" });
  });

  it("POST /api/settings saves linearPickupLabel and GET reflects it", async () => {
    const token = await login("secret");
    const res = await request("/api/settings", "POST", "secret", { linearPickupLabel: "AI Implement - New" }, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).linearPickupLabel).toEqual({
      value: "AI Implement - New",
      effective: "AI Implement - New",
      default: "AI-Implement",
    });
    const after = await request("/api/settings", "GET", "secret", undefined, token);
    expect(JSON.parse(after.body).linearPickupLabel.value).toBe("AI Implement - New");
  });

  it("POST /api/settings with linearPickupLabel: '  ' deletes the row, reset to default", async () => {
    const token = await login("secret");
    await request("/api/settings", "POST", "secret", { linearPickupLabel: "AI Implement - New" }, token);
    const res = await request("/api/settings", "POST", "secret", { linearPickupLabel: "  " }, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).linearPickupLabel).toEqual({ value: null, effective: "AI-Implement", default: "AI-Implement" });
  });

  it("POST /api/settings with linearPickupLabel: null deletes the row, reset to default", async () => {
    const token = await login("secret");
    await request("/api/settings", "POST", "secret", { linearPickupLabel: "AI Implement - New" }, token);
    const res = await request("/api/settings", "POST", "secret", { linearPickupLabel: null }, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).linearPickupLabel).toEqual({ value: null, effective: "AI-Implement", default: "AI-Implement" });
  });

  it("POST /api/settings with a 101-char linearPickupLabel returns 400 and leaves the stored value unchanged", async () => {
    const token = await login("secret");
    await request("/api/settings", "POST", "secret", { linearPickupLabel: "Kept" }, token);
    const res = await request("/api/settings", "POST", "secret", { linearPickupLabel: "x".repeat(101) }, token);
    expect(res.statusCode).toBe(400);
    const after = await request("/api/settings", "GET", "secret", undefined, token);
    expect(JSON.parse(after.body).linearPickupLabel.value).toBe("Kept");
  });

  it("POST /api/settings with a newline in linearPickupLabel returns 400 and leaves the stored value unchanged", async () => {
    const token = await login("secret");
    await request("/api/settings", "POST", "secret", { linearPickupLabel: "Kept" }, token);
    const res = await request("/api/settings", "POST", "secret", { linearPickupLabel: "line1\nline2" }, token);
    expect(res.statusCode).toBe(400);
    const after = await request("/api/settings", "GET", "secret", undefined, token);
    expect(JSON.parse(after.body).linearPickupLabel.value).toBe("Kept");
  });

  it("POST /api/settings with a non-string linearPickupLabel returns 400 and leaves the stored value unchanged", async () => {
    const token = await login("secret");
    await request("/api/settings", "POST", "secret", { linearPickupLabel: "Kept" }, token);
    const res = await request("/api/settings", "POST", "secret", { linearPickupLabel: 123 }, token);
    expect(res.statusCode).toBe(400);
    const after = await request("/api/settings", "GET", "secret", undefined, token);
    expect(JSON.parse(after.body).linearPickupLabel.value).toBe("Kept");
  });
});

describe("admin global secrets", () => {
  function globalSecretsConfig(): Parameters<typeof admin.handleAdminRequest>[2] {
    return {
      adminAccessCode: "secret",
      flySessionsToken: "fly-token",
      flySessionsApp: "ai-implement-sessions",
      flySessionsRegion: null,
      githubAppId: "test-app-id",
      githubAppPrivateKey: "test-private-key",
    };
  }

  async function requestFlyGlobal(url: string, method: string, token: string, body?: unknown): Promise<{ statusCode: number; body: string }> {
    const req = new MockRequest(url, method, { authorization: `Bearer ${token}` }, body !== undefined ? JSON.stringify(body) : undefined);
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, globalSecretsConfig(), makeFakeRegistry(provider));
    await res.done;
    return { statusCode: res.statusCode, body: res.body };
  }

  it("returns 503 when Fly config is not set", async () => {
    const token = await login("secret");
    const res = await request("/api/global-secrets", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(503);
  });

  it("GET lists secrets that have no team prefix", async () => {
    fakeFetch({ [`GET ${FLY_SECRETS}`]: { json: { secrets: [
      { name: "ANTHROPIC_API_KEY", digest: "aaa", created_at: "2026-01-01" },
      { name: "ENG_DATABASE_URL", digest: "bbb", created_at: "2026-01-02" },
      { name: "CLAUDE_CODE_OAUTH_TOKEN", digest: "ccc", created_at: "2026-01-03" },
      { name: "AI_IMPLEMENT_MODEL_AUTH_PROTECTION_KEY", digest: "ddd", created_at: "2026-01-04" },
    ] } } }).install();

    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    const res = await requestFlyGlobal("/api/global-secrets", "GET", token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as Array<{ name: string }>;
    expect(body.map((s) => s.name)).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]);
  });

  it.each(["AI_IMPLEMENT_MODEL_AUTH_PROTECTION_KEY", "ai_implement_model_auth_protection_key"])("protects reserved global key %s", async (name) => {
    const fake = fakeFetch({}).install();
    const token = await login("secret");
    const set = await requestFlyGlobal("/api/global-secrets", "POST", token, { name, value: "evil" });
    const unset = await requestFlyGlobal(`/api/global-secrets/${name}`, "DELETE", token);
    expect(set.statusCode).toBe(400);
    expect(unset.statusCode).toBe(400);
    expect(fake.calls).toHaveLength(0);
  });

  it("DELETE missing global secret succeeds", async () => {
    fakeFetch({ [`DELETE ${FLY_SECRETS}/MISSING`]: { json: { version: 100 } } }).install();
    const res = await requestFlyGlobal("/api/global-secrets/MISSING", "DELETE", await login("secret"));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ deleted: true });
  });

  it.each([200, 422, 201])("never exposes set reply values (status %s)", async (status) => {
    const marker = "SECRET_REPLY_MARKER";
    const logs = [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {})];
    fakeFetch({ [`POST ${FLY_SECRETS}`]: status === 201 ? { status, text: marker } : { status, json: { version: 88, secrets: [{ value: marker }] } } }).install();
    const res = await requestFlyGlobal("/api/global-secrets", "POST", await login("secret"), { name: "KEY", value: marker });
    expect(res.statusCode).toBe(status === 200 ? 200 : 500);
    expect(res.body).not.toContain(marker);
    for (const log of logs) expect(log.mock.calls.map((args) => args.map(String).join(" ")).join("\n")).not.toContain(marker);
  });

  it("POST sets a global secret", async () => {
    fakeFetch({ [`POST ${FLY_SECRETS}`]: { json: { version: 5 } } }).install();

    const token = await login("secret");
    const res = await requestFlyGlobal("/api/global-secrets", "POST", token, {
      name: "ANTHROPIC_API_KEY",
      value: "sk-ant-test",
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).name).toBe("ANTHROPIC_API_KEY");
  });

  it("POST rejects name that starts with a team prefix", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    const res = await requestFlyGlobal("/api/global-secrets", "POST", token, {
      name: "ENG_SOME_SECRET",
      value: "value",
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("team key prefix");
  });

  it("POST rejects missing name or value", async () => {
    const token = await login("secret");
    const res = await requestFlyGlobal("/api/global-secrets", "POST", token, { name: "KEY" });
    expect(res.statusCode).toBe(400);
  });

  it("DELETE removes a global secret", async () => {
    fakeFetch({ [`DELETE ${FLY_SECRETS}/ANTHROPIC_API_KEY`]: { json: { version: 6 } } }).install();

    const token = await login("secret");
    const res = await requestFlyGlobal("/api/global-secrets/ANTHROPIC_API_KEY", "DELETE", token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).deleted).toBe(true);
  });

  it("DELETE returns 404 when Fly reports not found", async () => {
    fakeFetch({ [`DELETE ${FLY_SECRETS}/NONEXISTENT`]: { status: 404 } }).install();

    const token = await login("secret");
    const res = await requestFlyGlobal("/api/global-secrets/NONEXISTENT", "DELETE", token);
    expect(res.statusCode).toBe(404);
  });

  it("POST rejects empty value", async () => {
    const token = await login("secret");
    const res = await requestFlyGlobal("/api/global-secrets", "POST", token, {
      name: "ANTHROPIC_API_KEY",
      value: "",
    });
    expect(res.statusCode).toBe(400);
  });

  it("POST rejects name with invalid characters", async () => {
    const token = await login("secret");
    const res = await requestFlyGlobal("/api/global-secrets", "POST", token, {
      name: "invalid-name!",
      value: "somevalue",
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/letters|digits|underscores/);
  });

  it("DELETE rejects name with invalid characters in URL", async () => {
    const token = await login("secret");
    const res = await requestFlyGlobal("/api/global-secrets/bad-name!", "DELETE", token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/letters|digits|underscores/);
  });

  it("POST returns 400 for non-object JSON body", async () => {
    const token = await login("secret");
    for (const body of ["null", '"a string"', "42", "[]"]) {
      const req = new MockRequest("/api/global-secrets", "POST", { authorization: `Bearer ${token}` }, body);
      const res = new MockResponse();
      admin.handleAdminRequest(req as never, res as never, globalSecretsConfig(), makeFakeRegistry(provider));
      await res.done;
      expect(res.statusCode).toBe(400);
    }
  });

  it("DELETE rejects secret name with a team key prefix", async () => {
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, await login("secret"));
    const token = await login("secret");
    const res = await requestFlyGlobal("/api/global-secrets/ENG_DATABASE_URL", "DELETE", token);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("team key prefix");
  });
});

describe("admin sessions", () => {
  it("returns empty array when Fly config is not set", async () => {
    const token = await login("secret");
    const res = await request("/api/sessions", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it("links each session's issue through the mapping's ticketing provider (issueUrl)", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);
    log.appendLog({ issueId: "issue-s1", issueIdentifier: "ENG-7", issueTitle: "Mapped", teamKey: "ENG", repo: "org/repo", machineId: "machine-mapped" });
    log.appendLog({ issueId: "issue-s2", issueIdentifier: "ZZZ-1", issueTitle: "Unmapped", teamKey: "ZZZ", repo: "org/other", machineId: "machine-unmapped" });
    const machine = (id: string) => ({ id, name: id, state: "started", region: "iad", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", config: { image: "registry.fly.io/test-sessions-app:latest" } });
    listMachinesMock.mockResolvedValueOnce([machine("machine-mapped"), machine("machine-unmapped"), machine("machine-orphan")]);

    const res = await requestWithConfig("/api/sessions", "GET", token, {
      ...adminConfig("secret"),
      flySessionsToken: "fly-token",
      flySessionsApp: "test-sessions-app",
    });
    expect(res.statusCode).toBe(200);
    const sessions = JSON.parse(res.body) as Array<{ machineId: string; issueIdentifier: string | null; issueUrl: string | null }>;
    expect(sessions.map((s) => [s.machineId, s.issueIdentifier, s.issueUrl])).toEqual([
      ["machine-mapped", "ENG-7", "https://fake/issue/ENG-7"],
      ["machine-unmapped", "ZZZ-1", null],
      ["machine-orphan", null, null],
    ]);
  });

  it("returns 503 on destroy when Fly config is not set", async () => {
    const token = await login("secret");
    const res = await request("/api/sessions/machine-abc", "DELETE", "secret", undefined, token);
    expect(res.statusCode).toBe(503);
  });
});

describe("admin machine logs", () => {
  function flyLogsConfig(): Parameters<typeof admin.handleAdminRequest>[2] {
    return {
      adminAccessCode: "secret",
      flySessionsToken: "fly-token",
      flySessionsApp: "test-sessions-app",
      flySessionsRegion: null,
      githubAppId: "test-app-id",
      githubAppPrivateKey: "test-private-key",
    };
  }

  async function requestWithFlyConfig(url: string, method: string, token: string): Promise<{ statusCode: number; body: string }> {
    const req = new MockRequest(url, method, { authorization: `Bearer ${token}` });
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, flyLogsConfig(), makeFakeRegistry(provider));
    await res.done;
    return { statusCode: res.statusCode, body: res.body };
  }

  beforeEach(() => { fetchMachineLogsMock.mockReset(); });

  it("returns 401 without auth", async () => {
    const res = await request("/api/sessions/machine-abc/logs", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("returns 503 when Fly config is not set", async () => {
    const token = await login("secret");
    const res = await request("/api/sessions/machine-abc/logs", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(503);
  });

  it("returns 200 with log text on success", async () => {
    fetchMachineLogsMock.mockResolvedValueOnce("line1\nline2");
    const token = await login("secret");
    const res = await requestWithFlyConfig("/api/sessions/machine-abc/logs", "GET", token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ logs: "line1\nline2" });
  });

  it("passes lastN=200 to fetchMachineLogs", async () => {
    fetchMachineLogsMock.mockResolvedValueOnce("");
    const token = await login("secret");
    await requestWithFlyConfig("/api/sessions/machine-abc/logs", "GET", token);
    expect(fetchMachineLogsMock).toHaveBeenCalledWith("fly-token", "test-sessions-app", "machine-abc", 200);
  });

  it("returns 404 with unavailable message when Fly returns 404", async () => {
    fetchMachineLogsMock.mockRejectedValueOnce(new Error("Failed to fetch logs for machine machine-abc (404): not found"));
    const token = await login("secret");
    const res = await requestWithFlyConfig("/api/sessions/machine-abc/logs", "GET", token);
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error).toBe("Logs no longer available");
  });

  it.each([401, 403])("returns a distinct 502 permission error when Fly returns %i", async (status) => {
    fetchMachineLogsMock.mockRejectedValueOnce(new Error(`Failed to fetch logs for machine machine-abc (${status}): denied`));
    const token = await login("secret");
    const res = await requestWithFlyConfig("/api/sessions/machine-abc/logs", "GET", token);
    expect(res.statusCode).toBe(502);
    const error = JSON.parse(res.body).error as string;
    expect(error).toMatch(/permission|credential/);
    expect(error).not.toContain("no longer available");
  });

  it("returns 500 on unexpected Fly API error", async () => {
    fetchMachineLogsMock.mockRejectedValueOnce(new Error("network timeout"));
    const token = await login("secret");
    const res = await requestWithFlyConfig("/api/sessions/machine-abc/logs", "GET", token);
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body).error).toBe("network timeout");
  });

  it("DELETE /api/sessions/:machineId still routes after logs route is added", async () => {
    const token = await login("secret");
    const res = await request("/api/sessions/machine-abc", "DELETE", "secret", undefined, token);
    expect(res.statusCode).toBe(503);
  });
});

describe("admin job-detail endpoint", () => {
  it("returns 401 without auth", async () => {
    const res = await request("/api/jobs/1/steps", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("returns 404 for unknown job id", async () => {
    const token = await login("secret");
    const res = await request("/api/jobs/99999/steps", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error).toBe("job not found");
  });

  it("returns 200 with job and steps for a known job", async () => {
    const token = await login("secret");
    const id = log.appendLog({
      issueId: "issue-detail",
      issueIdentifier: "ENG-99",
      issueTitle: "Detail test",
      teamKey: "ENG",
      repo: "org/repo",
    });
    const res = await request(`/api/jobs/${id}/steps`, "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.job.id).toBe(id);
    expect(Array.isArray(body.steps)).toBe(true);
  });

  it.each(["restate", "legacy"] as const)("reports workflow ownership for a %s job", async (owner) => {
    const token = await login("secret");
    const dispatchId = `detail-${owner}`;
    const admission = await import("../dispatch-admission.js");
    expect(admission.acquire({
      dispatchId,
      mappingKey: "ENG",
      scope: { kind: "issue", issueScope: "s", issueId: dispatchId },
      kind: "implementation",
      backend: "fly-machines",
      lifecycleOwner: owner === "restate" ? { kind: owner, attemptId: "att-detail" } : { kind: owner },
      cap: 5,
    }).ok).toBe(true);
    const id = log.appendLog({
      issueId: dispatchId, issueIdentifier: "ENG-99", issueTitle: "Workflow",
      teamKey: "ENG", repo: "org/repo", dispatchId, phase: "implementation",
    });
    const res = await request(`/api/jobs/${id}/steps`, "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.job.restate).toEqual(owner === "restate" ? { service: "ImplementationRun", key: dispatchId } : null);
    expect(body.job.issueUrl).toBeNull();
    expect(body.steps).toEqual([]);
  });

  it("resolves the job's issueUrl through the mapping's ticketing provider", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);
    const id = log.appendLog({ issueId: "issue-url", issueIdentifier: "ENG-42", issueTitle: "Linked", teamKey: "ENG", repo: "org/repo" });
    const res = await request(`/api/jobs/${id}/steps`, "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).job.issueUrl).toBe("https://fake/issue/ENG-42");
  });

  it("returns a null issueUrl when the job's team has no mapping", async () => {
    const token = await login("secret");
    const id = log.appendLog({ issueId: "issue-nourl", issueIdentifier: "ZZZ-1", issueTitle: "Unmapped", teamKey: "ZZZ", repo: "org/repo" });
    const res = await request(`/api/jobs/${id}/steps`, "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).job.issueUrl).toBeNull();
  });
});

describe("admin filesystem issue detail endpoint", () => {
  async function withFilesystemProject<T>(
    run: (ctx: { dir: string; registry: ProviderRegistry; token: string }) => Promise<T>,
  ): Promise<T> {
    const previousMode = process.env.RUNNER_MODE;
    process.env.RUNNER_MODE = "local";
    const dir = testDir("admin-fs-issue");
    try {
      const token = await login("secret");
      await request("/api/mappings", "POST", "secret", {
        teamKey: "SAN2",
        owner: "eudoxus-ai",
        repo: "ai-implement-sandbox",
        ticketingProvider: "filesystem",
        ticketingConfig: { kind: "filesystem", directory: dir },
      }, token);
      const fsProvider = new modules.filesystemProvider.FilesystemProvider(() => config.getMappings());
      const registry = makeRegistry({ provider: fsProvider });
      return await run({ dir, registry, token });
    } finally {
      if (previousMode === undefined) delete process.env.RUNNER_MODE;
      else process.env.RUNNER_MODE = previousMode;
    }
  }

  it("requires auth", async () => {
    const res = await request("/api/filesystem-issue?issueId=filesystem%3ASAN2%3ASAN2-001", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("requires auth to retry", async () => {
    const res = await request("/api/filesystem-issue/retry", "POST", "secret", { issueId: "filesystem:SAN2:SAN2-001" });
    expect(res.statusCode).toBe(401);
  });

  describe.each(["constructor", "toString", "__proto__"])("filesystem routes with inherited name %s", (scopeKey) => {
    it.each(["details", "retry"])("keeps %s at 404 without inspecting the inherited mapping", async (route) => {
      await withFilesystemProject(async ({ registry, token }) => {
        // The old provider guard also returned 404 for Object.prototype values.
        // Observe property access to prove inherited values are rejected before
        // either route inspects them, rather than relying on that second guard.
        const inspectInheritedMapping = vi.fn(() => undefined);
        const inheritedMapping = Object.defineProperty({}, "ticketingProvider", {
          get: inspectInheritedMapping,
        });
        const mappings = Object.assign(
          Object.create({ [scopeKey]: inheritedMapping }),
          config.getMappings(),
        );
        const getMappings = vi.spyOn(config, "getMappings").mockReturnValue(mappings);
        try {
          const issueId = `filesystem:${scopeKey}:SAN2-001`;
          const result = route === "details"
            ? await requestWithRegistry(`/api/filesystem-issue?issueId=${encodeURIComponent(issueId)}`, "GET", token, registry)
            : await requestWithRegistry("/api/filesystem-issue/retry", "POST", token, registry, { issueId });
          expect(result.statusCode).toBe(404);
          expect(JSON.parse(result.body)).toEqual({
            error: route === "details" ? "filesystem issue not found" : "Filesystem ticket not found",
          });
          expect(inspectInheritedMapping).not.toHaveBeenCalled();
        } finally {
          getMappings.mockRestore();
        }
      });
    });
  });

  it("restores an archived failure once and retains the issue history", async () => {
    await withFilesystemProject(async ({ dir, registry, token }) => {
      const issueId = "filesystem:SAN2:SAN2-001";
      fs.mkdirSync(path.join(dir, "failed"));
      fs.writeFileSync(path.join(dir, "failed", "SAN2-001.md"), "---\ntitle: Retry me\n---\n\nKeep the plan.");
      fs.mkdirSync(path.join(dir, ".state", "SAN2"), { recursive: true });
      const comments = [{ body: "Saved plan", createdAt: "2026-09-14T20:00:00.000Z" }];
      fs.writeFileSync(path.join(dir, ".state", "SAN2", "SAN2-001.json"), JSON.stringify({
        version: 1, status: "failed", failurePhase: "implementation", comments, prUrls: [], updatedAt: "2026-09-14T20:01:00.000Z",
      }));
      const detailUrl = `/api/filesystem-issue?issueId=${encodeURIComponent(issueId)}`;
      const before = await requestWithRegistry(detailUrl, "GET", token, registry);
      expect(JSON.parse(before.body)).toMatchObject({ location: "failed", ticketPath: "failed/SAN2-001.md", retryEligible: true });
      const retry = await requestWithRegistry("/api/filesystem-issue/retry", "POST", token, registry, { issueId });
      expect(retry.statusCode).toBe(200);
      expect(JSON.parse(retry.body)).toEqual({ retried: true });
      expect(fs.existsSync(path.join(dir, "SAN2-001.md"))).toBe(true);
      expect(fs.existsSync(path.join(dir, "failed", "SAN2-001.md"))).toBe(false);
      const after = await requestWithRegistry(detailUrl, "GET", token, registry);
      expect(JSON.parse(after.body)).toMatchObject({ location: "active", retryEligible: false, state: { status: "plan-approved", comments } });
      const duplicate = await requestWithRegistry("/api/filesystem-issue/retry", "POST", token, registry, { issueId });
      expect(duplicate.statusCode).toBe(409);
    });
  });

  it("rejects retry of invalid ids or a failed ticket with an existing PR", async () => {
    await withFilesystemProject(async ({ dir, registry, token }) => {
      const invalid = await requestWithRegistry("/api/filesystem-issue/retry", "POST", token, registry, { issueId: "../SAN2-001" });
      expect(invalid.statusCode).toBe(400);
      fs.mkdirSync(path.join(dir, "failed"));
      fs.writeFileSync(path.join(dir, "failed", "SAN2-001.md"), "---\ntitle: Existing PR\n---\n\nTask.");
      fs.mkdirSync(path.join(dir, ".state", "SAN2"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".state", "SAN2", "SAN2-001.json"), JSON.stringify({
        version: 1, status: "failed", failurePhase: "implementation", comments: [],
        prUrls: ["https://github.com/example/repo/pull/1"], updatedAt: "2026-09-14T20:01:00.000Z",
      }));
      const res = await requestWithRegistry("/api/filesystem-issue/retry", "POST", token, registry, { issueId: "filesystem:SAN2:SAN2-001" });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).error).toMatch(/pull request/);
      expect(fs.existsSync(path.join(dir, "failed", "SAN2-001.md"))).toBe(true);
    });
  });

  it("returns the parsed issue, raw markdown, relative state path, and persisted state", async () => {
    await withFilesystemProject(async ({ dir, registry, token }) => {
      fs.writeFileSync(
        path.join(dir, "SAN2-001.md"),
        "---\ntitle: Make the jellyfish pulse less\n---\n\nTone down the animation.",
        "utf8",
      );
      fs.mkdirSync(path.join(dir, ".state", "SAN2"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, ".state", "SAN2", "SAN2-001.json"),
        JSON.stringify({
          version: 1,
          status: "implementing",
          comments: [{ body: "plan", createdAt: "2026-09-14T20:00:00.000Z" }],
          prUrls: [],
          updatedAt: "2026-09-14T20:01:00.000Z",
        }),
        "utf8",
      );

      const res = await requestWithRegistry(
        "/api/filesystem-issue?issueId=filesystem%3ASAN2%3ASAN2-001",
        "GET",
        token,
        registry,
      );
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.issue).toMatchObject({
        id: "filesystem:SAN2:SAN2-001",
        identifier: "SAN2-001",
        title: "Make the jellyfish pulse less",
        scopeKey: "SAN2",
        nativeStatus: "implementing",
      });
      expect(body.markdown).toContain("Tone down the animation.");
      expect(body.statePath).toBe(".state/SAN2/SAN2-001.json");
      expect(body.state.status).toBe("implementing");
    });
  });

  it("returns null state without creating a state file", async () => {
    await withFilesystemProject(async ({ dir, registry, token }) => {
      fs.writeFileSync(path.join(dir, "SAN2-002.md"), "---\ntitle: Fresh\n---\n\nNew task.", "utf8");

      const res = await requestWithRegistry(
        "/api/filesystem-issue?issueId=filesystem%3ASAN2%3ASAN2-002",
        "GET",
        token,
        registry,
      );
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.state).toBeNull();
      expect(body.statePath).toBe(".state/SAN2/SAN2-002.json");
      expect(fs.existsSync(path.join(dir, ".state", "SAN2", "SAN2-002.json"))).toBe(false);
    });
  });

  it("rejects non-filesystem ids and returns 404 for unknown filesystem tasks", async () => {
    await withFilesystemProject(async ({ registry, token }) => {
      const invalid = await requestWithRegistry("/api/filesystem-issue?issueId=AII-1", "GET", token, registry);
      expect(invalid.statusCode).toBe(400);
      const missing = await requestWithRegistry(
        "/api/filesystem-issue?issueId=filesystem%3ASAN2%3ASAN2-404",
        "GET",
        token,
        registry,
      );
      expect(missing.statusCode).toBe(404);
    });
  });
});

describe("admin local job logs endpoint", () => {
  beforeEach(() => {
    readLocalJobLogsMock.mockReset();
  });

  async function requestJobLogs(
    jobId: number,
    token: string,
  ): Promise<{ statusCode: number; body: string }> {
    return request(`/api/jobs/${jobId}/logs`, "GET", "secret", undefined, token);
  }

  it("requires auth", async () => {
    const res = await request("/api/jobs/1/logs", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("returns 404 for an unknown job id", async () => {
    const token = await login("secret");
    const res = await requestJobLogs(99999, token);
    expect(res.statusCode).toBe(404);
    expect(readLocalJobLogsMock).not.toHaveBeenCalled();
  });

  it("requires the orchestrator to be in local runner mode before reading Docker logs", async () => {
    const token = await login("secret");
    const id = log.appendLog({
      issueId: "issue-local",
      executionMode: "local-docker",
      machineId: "abcdef123456",
    });
    const res = await requestJobLogs(id, token);
    expect(res.statusCode).toBe(409);
    expect(readLocalJobLogsMock).not.toHaveBeenCalled();
  });

  it("reads logs only from the recorded local Docker container id", async () => {
    const previousMode = process.env.RUNNER_MODE;
    process.env.RUNNER_MODE = "local";
    try {
      readLocalJobLogsMock.mockResolvedValueOnce({ logs: "hello\nworld", source: "live" });
      const token = await login("secret");
      const id = log.appendLog({
        issueId: "issue-local",
        executionMode: "local-docker",
        machineId: "abcdef123456",
      });
      const res = await requestJobLogs(id, token);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ logs: "hello\nworld", source: "live" });
      expect(readLocalJobLogsMock).toHaveBeenCalledWith("abcdef123456");
    } finally {
      if (previousMode === undefined) delete process.env.RUNNER_MODE;
      else process.env.RUNNER_MODE = previousMode;
    }
  });

  it("rejects non-local jobs, missing containers, and malformed recorded container ids", async () => {
    const previousMode = process.env.RUNNER_MODE;
    process.env.RUNNER_MODE = "local";
    try {
      const token = await login("secret");
      const nonLocal = log.appendLog({ issueId: "issue-gha", executionMode: "github-actions" });
      const missingContainer = log.appendLog({ issueId: "issue-no-container", executionMode: "local-docker" });
      const malformedContainer = log.appendLog({
        issueId: "issue-bad-container",
        executionMode: "local-docker",
        machineId: "../not-a-container",
      });

      expect((await requestJobLogs(nonLocal, token)).statusCode).toBe(400);
      expect((await requestJobLogs(missingContainer, token)).statusCode).toBe(400);
      expect((await requestJobLogs(malformedContainer, token)).statusCode).toBe(400);
      expect(readLocalJobLogsMock).not.toHaveBeenCalled();
    } finally {
      if (previousMode === undefined) delete process.env.RUNNER_MODE;
      else process.env.RUNNER_MODE = previousMode;
    }
  });

  it("returns 404 when local logs are unavailable and 503 for read errors", async () => {
    const previousMode = process.env.RUNNER_MODE;
    process.env.RUNNER_MODE = "local";
    try {
      const token = await login("secret");
      const unavailable = log.appendLog({
        issueId: "issue-unavailable",
        executionMode: "local-docker",
        machineId: "abcdef123456",
      });
      readLocalJobLogsMock.mockResolvedValueOnce(null);
      expect((await requestJobLogs(unavailable, token)).statusCode).toBe(404);

      const errored = log.appendLog({
        issueId: "issue-error",
        executionMode: "local-docker",
        machineId: "abcdef123457",
      });
      readLocalJobLogsMock.mockRejectedValueOnce(new Error("docker unavailable; token=private-value"));
      const res = await requestJobLogs(errored, token);
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).error).toBe("Local job logs could not be read");
      expect(res.body).not.toContain("private-value");
    } finally {
      if (previousMode === undefined) delete process.env.RUNNER_MODE;
      else process.env.RUNNER_MODE = previousMode;
    }
  });
});

describe("admin dedup", () => {
  it("lists dedup entries", async () => {
    const token = await login("secret");
    dedup.markDispatched("issue-1", "TEAM", "TEAM-1", "Test issue");
    const res = await request("/api/dedup", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const entries = JSON.parse(res.body);
    expect(entries).toHaveLength(1);
    expect(entries[0].issueId).toBe("issue-1");
  });

  it("deletes a dedup entry", async () => {
    const token = await login("secret");
    dedup.markDispatched("issue-del", "TEAM", "TEAM-2", "Dispatched issue");
    const del = await request("/api/dedup/issue-del", "DELETE", "secret", undefined, token);
    expect(del.statusCode).toBe(200);
    expect(dedup.isAlreadyDispatched("issue-del")).toBe(false);
  });
});

describe("admin reaper summary", () => {
  it("sends the reaper's rules beside the last day's counts by rule", async () => {
    const token = await login("secret");
    dedup.recordReaperAction({ ruleMatched: "orphan", machineId: "m-1", tenantId: null, issueIdentifier: null, ageSeconds: 700, dryRun: false });

    const res = await request("/api/reaper/summary", "GET", "secret", undefined, token);

    expect(res.statusCode).toBe(200);
    const summary = JSON.parse(res.body);
    expect(summary.rules).toEqual(["orphan", "stale-terminal-job", "durable-expired"]);
    expect(summary.byRule).toEqual({ orphan: 1 });
  });
});

// A Linear team answering with `snapshot` beside a Jira team whose snapshot rejects (AII-1549).
function oneTrackerFailing(snapshot: AIImplementSnapshot): ProviderRegistry {
  config.upsertMapping("CORE", makeMapping({ owner: "org", repo: "core" }));
  config.upsertMapping("ENG", makeMapping({
    owner: "org",
    repo: "eng",
    ticketingProvider: "jira",
    ticketingConfig: { kind: "jira", jql: "project = ENG", repoFieldValue: "org/eng" },
  }));
  const linear = makeProvider({ id: "linear", fetchAIImplementSnapshot: vi.fn(async () => snapshot) });
  const jira = makeProvider({ id: "jira", fetchAIImplementSnapshot: vi.fn(async () => { throw new Error("Jira search failed (500)"); }) });
  return makeRegistry({ providers: { linear, jira }, mappings: config.getMappings() });
}

describe("admin issues endpoint", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("answers 200 with the answering tracker's issues and names the tracker whose snapshot failed (AII-1549)", async () => {
    const token = await login("secret");
    const ready = makeIssue({ identifier: "CORE-100", scopeKey: "CORE" });
    const registry = oneTrackerFailing({
      readyForImplementation: [ready],
      needsPlanning: [],
      inProgressCountsByScope: { CORE: 1 },
      parentsToFinalize: [],
    });

    const res = await requestWithRegistry("/api/issues", "GET", token, registry);

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.issues.map((i: { identifier: string }) => i.identifier)).toEqual(["CORE-100"]);
    expect(body.failedTrackers).toEqual([{ provider: "jira", error: "Jira search failed (500)" }]);
  });

  it("returns 401 without auth token", async () => {
    const res = await request("/api/issues", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("answers 200 with no issues and names the tracker when the only provider fails (AII-1549)", async () => {
    vi.spyOn(provider, "fetchAIImplementSnapshot").mockRejectedValueOnce(
      new Error("Linear API error: 401"),
    );
    const token = await login("secret");
    const res = await request("/api/issues", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.issues).toEqual([]);
    expect(body.failedTrackers).toEqual([{ provider: "linear", error: "Linear API error: 401" }]);
  });

  it("returns 200 with shaped issues on success", async () => {
    const ready = makeIssue({ identifier: "CORE-100", scopeKey: "CORE" });
    const needsPlan = makeIssue({ id: "issue-2", identifier: "CORE-50", scopeKey: "CORE" });
    vi.spyOn(provider, "fetchAIImplementSnapshot").mockResolvedValueOnce({
      readyForImplementation: [ready],
      needsPlanning: [needsPlan],
      inProgressCountsByScope: { CORE: 2 },
      parentsToFinalize: [],
    });
    const token = await login("secret");
    const res = await request("/api/issues", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(Array.isArray(body.issues)).toBe(true);
    expect(body.issues).toHaveLength(2);
    expect(body.inProgressCountsByTeam).toEqual({ CORE: 2 });
    // Sorted by identifier (localeCompare): "CORE-100" < "CORE-50" lexicographically
    expect(body.issues[0].identifier).toBe("CORE-100");
    expect(body.issues[0].bucket).toBe("ready");
    expect(body.issues[0].teamKey).toBe("CORE");
    expect(body.issues[0].stateName).toBe("Todo (unstarted)");
    expect(body.issues[1].identifier).toBe("CORE-50");
    expect(body.issues[1].bucket).toBe("needs-planning");
  });

  it("resolves issueUrl through the team's ticketing provider, null for unmapped teams", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "CORE", owner: "org", repo: "core", planningWorkflowFile: "claude-plan.yml" }, token);
    const mapped = makeIssue({ identifier: "CORE-100", scopeKey: "CORE" });
    const unmapped = makeIssue({ id: "issue-2", identifier: "ZZZ-1", scopeKey: "ZZZ" });
    vi.spyOn(provider, "fetchAIImplementSnapshot").mockResolvedValueOnce({
      readyForImplementation: [mapped],
      needsPlanning: [unmapped],
      inProgressCountsByScope: {},
      parentsToFinalize: [],
    });
    const res = await request("/api/issues", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.issues.map((i: { identifier: string; issueUrl: string | null }) => [i.identifier, i.issueUrl])).toEqual([
      ["CORE-100", "https://fake/issue/CORE-100"],
      ["ZZZ-1", null],
    ]);
  });
});

describe("admin pulls endpoint", () => {
  it("returns 401 without auth token", async () => {
    const res = await request("/api/pulls", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("returns 200 with empty array on a fresh DB", async () => {
    const token = await login("secret");
    const res = await request("/api/pulls", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(Array.isArray(body.pulls)).toBe(true);
    expect(body.pulls).toHaveLength(0);
  });

  it("returns 200 with deduped entries — same prUrl yields one pull", async () => {
    const token = await login("secret");

    const id1 = log.appendLog({
      issueId: "issue-pull-1",
      issueIdentifier: "ENG-1",
      repo: "org/repo",
      teamKey: "ENG",
      dispatchNumber: 1,
    });
    log.updateJobStatus(id1, "completed", "success", "https://github.com/org/repo/pull/55");

    const id2 = log.appendLog({
      issueId: "issue-pull-1",
      issueIdentifier: "ENG-1",
      repo: "org/repo",
      teamKey: "ENG",
      dispatchNumber: 2,
    });
    log.updateJobStatus(id2, "completed", "success", "https://github.com/org/repo/pull/55");

    const res = await request("/api/pulls", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.pulls).toHaveLength(1);
    expect(body.pulls[0].prUrl).toBe("https://github.com/org/repo/pull/55");
    expect(body.pulls[0].prNumber).toBe(55);
  });

  it("resolves issueUrl through the team's ticketing provider, null for unmapped teams", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml" }, token);

    const mapped = log.appendLog({ issueId: "issue-pull-m", issueIdentifier: "ENG-1", repo: "org/repo", teamKey: "ENG", dispatchNumber: 1 });
    log.updateJobStatus(mapped, "completed", "success", "https://github.com/org/repo/pull/1");
    const unmapped = log.appendLog({ issueId: "issue-pull-u", issueIdentifier: "ZZZ-1", repo: "org/other", teamKey: "ZZZ", dispatchNumber: 1 });
    log.updateJobStatus(unmapped, "completed", "success", "https://github.com/org/other/pull/2");

    const res = await request("/api/pulls", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const byIssue = Object.fromEntries(
      (JSON.parse(res.body).pulls as Array<{ issueIdentifier: string; issueUrl: string | null }>).map((p) => [p.issueIdentifier, p.issueUrl]),
    );
    expect(byIssue).toEqual({ "ENG-1": "https://fake/issue/ENG-1", "ZZZ-1": null });
  });
});

describe("admin blockers endpoint", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("answers 200 with the answering tracker's blockers and names the tracker whose snapshot failed (AII-1549)", async () => {
    const token = await login("secret");
    // A team with no mapping is the simplest blocker to produce.
    const unmapped = makeIssue({ identifier: "ZZZ-1", scopeKey: "ZZZ" });
    const registry = oneTrackerFailing({
      readyForImplementation: [unmapped],
      needsPlanning: [],
      inProgressCountsByScope: {},
      parentsToFinalize: [],
    });

    const res = await requestWithRegistry("/api/blockers", "GET", token, registry);

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.blockers.map((b: { issueIdentifier: string; reason: string }) => [b.issueIdentifier, b.reason])).toEqual([["ZZZ-1", "no-mapping"]]);
    expect(body.failedTrackers).toEqual([{ provider: "jira", error: "Jira search failed (500)" }]);
  });

  it("returns 401 without auth token", async () => {
    const res = await request("/api/blockers", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("answers 200 with no blockers and names the tracker when the only provider fails (AII-1549)", async () => {
    vi.spyOn(provider, "fetchAIImplementSnapshot").mockRejectedValueOnce(
      new Error("boom"),
    );
    const token = await login("secret");
    const res = await request("/api/blockers", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.blockers).toEqual([]);
    expect(body.failedTrackers).toEqual([{ provider: "linear", error: "boom" }]);
  });

  it("returns 200 with shape — no-mapping blocker when issue team has no mapping", async () => {
    const issue = makeIssue({ identifier: "CORE-100", scopeKey: "CORE" });
    vi.spyOn(provider, "fetchAIImplementSnapshot").mockResolvedValueOnce({
      readyForImplementation: [issue],
      needsPlanning: [],
      inProgressCountsByScope: {},
      parentsToFinalize: [],
    });
    const token = await login("secret");
    // No mapping for CORE team → should produce a no-mapping blocker
    const res = await request("/api/blockers", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(Array.isArray(body.blockers)).toBe(true);
    expect(body.blockers).toHaveLength(1);
    expect(body.blockers[0].reason).toBe("no-mapping");
    expect(body.totals.byReason["no-mapping"]).toBe(1);
    expect(body.totals.issues).toBe(1);
  });

  it("lists a parked issue as parked for the phase it would run next, and no other phase", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "CORE", owner: "org", repo: "core", planningWorkflowFile: "claude-plan.yml" }, token);
    // Planning and implementation park only through the breaker: the third failed run in a row parks the phase.
    const { recordDispatchFailure } = modules.dispatchBreaker;
    const park = (issueId: string, phase: string) => {
      for (let run = 0; run < 3; run++) recordDispatchFailure(issueId, phase, "failure", null);
    };
    const mk = (id: string, identifier: string) => makeIssue({ id, identifier, scopeKey: "CORE" });
    park("impl-1", "implementation");
    park("plan-1", "planning");
    park("plan-2", "implementation"); // wrong phase for a needsPlanning issue
    dedup.markDispatched("impl-1", "CORE", "CORE-1", "CORE-1"); // parked wins over dedup
    vi.spyOn(provider, "fetchAIImplementSnapshot").mockResolvedValueOnce({
      readyForImplementation: [mk("impl-1", "CORE-1")],
      needsPlanning: [mk("plan-1", "CORE-2"), mk("plan-2", "CORE-3")],
      inProgressCountsByScope: {},
      parentsToFinalize: [],
    });
    const res = await request("/api/blockers", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.blockers.map((b: { issueIdentifier: string; reason: string }) => [b.issueIdentifier, b.reason])).toEqual([
      ["CORE-1", "parked"],
      ["CORE-2", "parked"],
    ]);
    expect(body.blockers[0].detail).toContain("Parked after 3 failed runs");
    expect(body.totals.byReason.parked).toBe(2);
  });

  it("lists a Linear issue whose key belongs to a Jira mapping as no-mapping, and keeps it off /api/issues", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", {
      teamKey: "ENG", owner: "org", repo: "eng",
      ticketingProvider: "jira",
      ticketingConfig: { kind: "jira", jql: "project = ENG", repoFieldValue: "org/eng" },
    }, token);
    const linearIssue = makeIssue({ identifier: "ENG-7" });
    const snapshot = { readyForImplementation: [linearIssue], needsPlanning: [], inProgressCountsByScope: {}, parentsToFinalize: [] };
    vi.spyOn(provider, "fetchAIImplementSnapshot").mockResolvedValue(snapshot);
    const res = await request("/api/blockers", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.blockers).toHaveLength(1);
    expect(body.blockers[0]).toMatchObject({
      issueIdentifier: "ENG-7",
      teamKey: "ENG",
      reason: "no-mapping",
      detail: "Mapping ENG is a jira mapping; this linear issue has no linear mapping.",
      issueUrl: null,
    });
    const issues = await request("/api/issues", "GET", "secret", undefined, token);
    expect(JSON.parse(issues.body).issues).toEqual([]);
  });

  it("resolves issueUrl through the team's ticketing provider; a no-mapping blocker has none", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "CORE", owner: "org", repo: "core", planningWorkflowFile: "claude-plan.yml" }, token);
    const dedupBlocked = makeIssue({ identifier: "CORE-100", scopeKey: "CORE" });
    const unmapped = makeIssue({ id: "issue-2", identifier: "ZZZ-1", scopeKey: "ZZZ" });
    dedup.markDispatched("issue-1", "CORE", "CORE-100", "Already dispatched");
    vi.spyOn(provider, "fetchAIImplementSnapshot").mockResolvedValueOnce({
      readyForImplementation: [dedupBlocked, unmapped],
      needsPlanning: [],
      inProgressCountsByScope: {},
      parentsToFinalize: [],
    });
    const res = await request("/api/blockers", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.blockers.map((b: { reason: string; issueIdentifier: string; issueUrl: string | null }) => [b.reason, b.issueIdentifier, b.issueUrl])).toEqual([
      ["dedup", "CORE-100", "https://fake/issue/CORE-100"],
      ["no-mapping", "ZZZ-1", null],
    ]);
  });

  it("reports capacityByMapping from unreleased dispatch_admissions reservations, and the concurrency blocker's used/cap matches it exactly — ignoring a stale tracker-label snapshot", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "CORE", owner: "org", repo: "core", maxInProgressAiIssues: 1, planningWorkflowFile: "claude-plan.yml" }, token);

    const acquired = modules.dispatchAdmission.acquire({
      dispatchId: "res-core-1",
      mappingKey: "CORE",
      scope: { kind: "issue", issueScope: "CORE", issueId: "issue-held" },
      kind: "implementation",
      backend: "github-actions",
      lifecycleOwner: { kind: "legacy" },
      cap: 1,
    });
    expect(acquired.ok).toBe(true);

    const candidate = makeIssue({ identifier: "CORE-2", scopeKey: "CORE" });
    vi.spyOn(provider, "fetchAIImplementSnapshot").mockResolvedValueOnce({
      readyForImplementation: [candidate],
      needsPlanning: [],
      // A stale/never-advanced tracker-label snapshot reports the team idle — the
      // response must not trust it.
      inProgressCountsByScope: { CORE: 0 },
      parentsToFinalize: [],
    });

    const res = await request("/api/blockers", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.capacityByMapping.CORE).toEqual({ used: 1, cap: 1, source: "reservations" });
    const concurrencyBlocker = body.blockers.find((b: { reason: string }) => b.reason === "concurrency");
    expect(concurrencyBlocker).toBeDefined();
    expect(concurrencyBlocker.detail).toContain("(1/1)");
  });

  it("excludes kg-refresh reservations from capacityByMapping", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "CORE", owner: "org", repo: "core", maxInProgressAiIssues: 1, planningWorkflowFile: "claude-plan.yml" }, token);

    const acquired = modules.dispatchAdmission.acquire({
      dispatchId: "res-core-kg",
      mappingKey: "CORE",
      scope: { kind: "issue", issueScope: "CORE", issueId: "issue-kg" },
      kind: "kg-refresh",
      backend: "github-actions",
      lifecycleOwner: { kind: "legacy" },
      cap: 1,
    });
    expect(acquired.ok).toBe(true);

    const res = await request("/api/blockers", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.capacityByMapping.CORE).toEqual({ used: 0, cap: 1, source: "reservations" });
  });
});

describe("admin customizations endpoint", () => {
  it("returns 401 without auth token", async () => {
    const res = await request("/api/customizations", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("returns 200 with shape", async () => {
    const token = await login("secret");
    const res = await request("/api/customizations", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(typeof body.customRoot).toBe("string");
    expect(Array.isArray(body.customizations)).toBe(true);
  });
});

describe("admin pipelines-steps endpoint", () => {
  it("returns 401 without auth token", async () => {
    const res = await request("/api/pipelines-steps", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("returns 200 with pipelines and steps arrays", async () => {
    const token = await login("secret");
    const res = await request("/api/pipelines-steps", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(Array.isArray(body.pipelines)).toBe(true);
    expect(Array.isArray(body.steps)).toBe(true);
  });
});

describe("admin log", () => {
  it("GET /api/log includes phase defaulting to 'implementation'", async () => {
    log.appendLog({ issueId: "LNR-1", issueIdentifier: "LNR-1", repo: "org/repo" });
    const token = await login("secret");
    const res = await request("/api/log", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body);
    expect(data).toHaveLength(1);
    expect(data[0].phase).toBe("implementation");
  });

  it("GET /api/log includes phase 'planning' when set", async () => {
    log.appendLog({ issueId: "LNR-2", issueIdentifier: "LNR-2", repo: "org/repo", phase: "planning" });
    const token = await login("secret");
    const res = await request("/api/log", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body);
    expect(data[0].phase).toBe("planning");
  });

  /** Appends a job and pins its dispatched_at to the given timestamp. */
  function seedJobAt(issueId: string, dispatchedAt: number): void {
    const jobId = log.appendLog({ issueId, issueIdentifier: issueId, repo: "org/repo" });
    dedup.getDb()
      .prepare("UPDATE dispatch_log SET dispatched_at = ? WHERE id = ?")
      .run(dispatchedAt, jobId);
  }

  it("GET /api/log?since= filters out jobs dispatched before the bound", async () => {
    seedJobAt("LNR-OLD", 1_000);
    seedJobAt("LNR-NEW", 3_000);
    const token = await login("secret");
    const res = await request("/api/log?since=2000", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body);
    expect(data.map((j: { issueId: string }) => j.issueId)).toEqual(["LNR-NEW"]);
  });

  it("GET /api/log?until= filters out jobs dispatched after the bound", async () => {
    seedJobAt("LNR-OLD", 1_000);
    seedJobAt("LNR-NEW", 3_000);
    const token = await login("secret");
    const res = await request("/api/log?until=2000", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body);
    expect(data.map((j: { issueId: string }) => j.issueId)).toEqual(["LNR-OLD"]);
  });

  it("GET /api/log?since=&until= returns only the inclusive window", async () => {
    seedJobAt("LNR-A", 1_000);
    seedJobAt("LNR-B", 2_000);
    seedJobAt("LNR-C", 3_000);
    const token = await login("secret");
    const res = await request("/api/log?since=2000&until=2000", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body);
    expect(data.map((j: { issueId: string }) => j.issueId)).toEqual(["LNR-B"]);
  });

  it("GET /api/log ignores non-numeric since/until instead of erroring", async () => {
    seedJobAt("LNR-A", 1_000);
    seedJobAt("LNR-B", 3_000);
    const token = await login("secret");
    const res = await request("/api/log?since=banana&until=", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body);
    expect(data).toHaveLength(2);
  });
});

describe("classifyTemplate", () => {
  it("flags a body that curls api.linear.app/graphql with LINEAR_API_KEY as stale", async () => {
    const { classifyTemplate } = admin;
    const stale = `
      Post comments to Linear:
      curl -X POST https://api.linear.app/graphql \\
        -H "Authorization: $LINEAR_API_KEY" \\
        --data-raw '{"query": "mutation { commentCreate(...) }"}'
    `;
    expect(classifyTemplate(stale)).toBe("stale");
  });

  it("flags a body with only api.linear.app/graphql but no LINEAR_API_KEY as current", async () => {
    const { classifyTemplate } = admin;
    // Mention of the URL alone (e.g. in a comment or doc) isn't enough.
    const body = "// Background: this used to call api.linear.app/graphql before runner-callback.";
    expect(classifyTemplate(body)).toBe("current");
  });

  it("flags a body with only LINEAR_API_KEY but no api.linear.app/graphql as current", async () => {
    const { classifyTemplate } = admin;
    // env var mentioned somewhere without a direct curl.
    const body = "LINEAR_API_KEY is set on the runner for other reasons.";
    expect(classifyTemplate(body)).toBe("current");
  });

  it("treats a body using the ai-output/comments convention as current", async () => {
    const { classifyTemplate } = admin;
    const body = `
      Write planning comments to ai-output/comments/01-analysis.md.
      Do NOT post to Linear directly.
    `;
    expect(classifyTemplate(body)).toBe("current");
  });
});

describe("updateProjectSettingsAction (AII-2508)", () => {
  const TEAM = "UPDATE-ONLY";
  // Every column carries a non-default value, so a reset by the builder shows up in the row diff.
  const FULL = makeMapping({
    owner: "BuildDownAI",
    repo: "skills",
    workflowFile: "custom.yml",
    defaultBranch: "testing",
    maxInProgressAiIssues: 7,
    executionMode: "fly-machines",
    sessionMode: "hybrid",
    machineCpuKind: "performance",
    machineCpus: 4,
    machineMemoryMb: 8192,
    planningEnabled: true,
    planningWorkflowFile: "plan-custom.yml",
    autoApprovePlans: false,
    autoMerge: true,
    extraEnv: { SUPER_SECRET: "leak-me", OTHER: "kept" },
    provider: "anthropic",
    ticketingProvider: "linear",
    ticketingConfig: { kind: "linear" },
    awsRegion: "us-east-1",
    paused: true,
    maxTurns: 12,
    maxIterations: 3,
    maxJobMinutes: 45,
    branchPrefix: "pr",
    skillsRepo: "https://github.com/BuildDownAI/skills",
    referenceRepos: [{ repo: "https://github.com/BuildDownAI/ref", path: "ref" }],
    sensitiveAddPatterns: ["secrets/**"],
    sensitiveAllowPatterns: ["public/**"],
    dependencyTokenScope: "installation",
    memoryProviderId: "sidecar",
    reviewers: [{ id: "gap-analysis", gates: true, maxTurns: 5 }],
    prDispatchBudget: 2,
    reviewFixLifecycle: "restate",
    trustedReviewAuthors: ["trusted"],
    reviewProcess: "claude-code-review",
  });
  const row = (team = TEAM) => dedup.getDb().prepare("SELECT * FROM mappings WHERE team_key = ?").get(team) as Record<string, unknown> | undefined;

  function registry(): ProviderRegistry {
    return { forMapping: async () => provider, forAllMappings: async () => [provider], invalidate: vi.fn() } as unknown as ProviderRegistry;
  }

  it("changes only the named column, leaving every other column (Extra Env included) as stored", () => {
    config.upsertMapping(TEAM, FULL);
    const before = row();
    const reg = registry();
    const result = admin.updateProjectSettingsAction(TEAM, { maxTurns: 30 }, false, adminConfig("secret"), reg);
    expect(result).toEqual({ ok: true, teamKey: TEAM, dryRun: false, changed: { maxTurns: { from: 12, to: 30 } } });
    expect(row()).toEqual({ ...before, max_turns: 30 });
    expect(reg.invalidate).toHaveBeenCalledTimes(1);
  });

  it("keeps a non-default provider and awsRegion when another setting changes", () => {
    // bedrock requires github-actions, so provider and executionMode cannot both be non-default at once.
    config.upsertMapping(TEAM, makeMapping({ provider: "bedrock", awsRegion: "us-east-1", maxTurns: null }));
    const before = row();
    const result = admin.updateProjectSettingsAction(TEAM, { maxTurns: 30 }, false, adminConfig("secret"), registry());
    expect(result).toEqual({ ok: true, teamKey: TEAM, dryRun: false, changed: { maxTurns: { from: null, to: 30 } } });
    expect(row()).toEqual({ ...before, max_turns: 30 });
  });

  it("refuses an empty settings object before reading the mapping", () => {
    const result = admin.updateProjectSettingsAction("NO-SUCH-TEAM", {}, false, adminConfig("secret"), registry());
    expect(result).toEqual({ ok: false, code: "no-settings" });
  });

  it("refuses an unknown team key and writes nothing", () => {
    const result = admin.updateProjectSettingsAction("NO-SUCH-TEAM", { maxTurns: 5 }, false, adminConfig("secret"), registry());
    expect(result).toEqual({ ok: false, code: "mapping-not-found" });
    expect(row("NO-SUCH-TEAM")).toBeUndefined();
  });

  it("returns the save's own message for a value buildMappingFromBody refuses, and writes nothing", () => {
    config.upsertMapping(TEAM, FULL);
    const before = row();
    const result = admin.updateProjectSettingsAction(TEAM, { machineCpus: 0 }, false, adminConfig("secret"), registry());
    expect(result).toEqual({ ok: false, code: "invalid", error: "CPUs must be a whole number of 1 or more." });
    expect(row()).toEqual(before);
  });

  it("dryRun reports the changes but writes nothing, starts no sync and does not invalidate the registry", () => {
    config.upsertMapping(TEAM, FULL);
    const before = row();
    const reg = registry();
    const result = admin.updateProjectSettingsAction(TEAM, { maxTurns: 30 }, true, adminConfig("secret"), reg);
    expect(result).toEqual({ ok: true, teamKey: TEAM, dryRun: true, changed: { maxTurns: { from: 12, to: 30 } } });
    expect(row()).toEqual(before);
    expect(queue.getWorkflowSyncByTeam(TEAM)).toBeNull();
    expect(reg.invalidate).not.toHaveBeenCalled();
  });

  it("writes nothing when every sent value equals the stored value", () => {
    config.upsertMapping(TEAM, FULL);
    const before = row();
    const reg = registry();
    const result = admin.updateProjectSettingsAction(TEAM, { maxTurns: 12, autoMerge: true }, false, adminConfig("secret"), reg);
    expect(result).toEqual({ ok: true, teamKey: TEAM, dryRun: false, changed: {} });
    expect(row()).toEqual(before);
    expect(queue.getWorkflowSyncByTeam(TEAM)).toBeNull();
    expect(reg.invalidate).not.toHaveBeenCalled();
  });

  it("refuses a change to fly-machines when the project cannot use Fly, including under dryRun", () => {
    const gha = makeMapping({ provider: "anthropic", executionMode: "github-actions" });
    config.upsertMapping(TEAM, gha);
    const before = row();
    for (const dryRun of [false, true]) {
      const result = admin.updateProjectSettingsAction(TEAM, { executionMode: "fly-machines" }, dryRun, adminConfig("secret"), registry());
      expect(result).toEqual({ ok: false, code: "fly-not-eligible", reason: "no Fly sessions app configured (FLY_SESSIONS_APP)" });
      expect(row()).toEqual(before);
    }
  });

  it("null clears a nullable setting and resets reviewers to the default", () => {
    config.upsertMapping(TEAM, FULL);
    const cleared = admin.updateProjectSettingsAction(TEAM, { awsRegion: null }, false, adminConfig("secret"), registry());
    expect(cleared).toMatchObject({ ok: true, changed: { awsRegion: { from: "us-east-1", to: null } } });
    expect(row()?.aws_region).toBeNull();

    const repos = admin.updateProjectSettingsAction(TEAM, { referenceRepos: null }, false, adminConfig("secret"), registry());
    expect(repos).toMatchObject({ ok: true, changed: { referenceRepos: { from: FULL.referenceRepos, to: null } } });
    expect(row()?.reference_repos).toBeNull();

    const reviewers = admin.updateProjectSettingsAction(TEAM, { reviewers: null }, false, adminConfig("secret"), registry());
    expect(reviewers).toMatchObject({ ok: true, changed: { reviewers: { from: FULL.reviewers, to: null } } });
    expect(row()?.reviewers).toBeNull();
  });

  it("keeps Extra Env, the repository and the tracker configuration from the stored mapping, and never reports Extra Env", () => {
    config.upsertMapping(TEAM, FULL);
    const before = row();
    const result = admin.updateProjectSettingsAction(
      TEAM,
      {
        maxTurns: 30,
        owner: "evil-org",
        repo: "evil-repo",
        extraEnv: { LEAKED: "value" },
        ticketingProvider: "jira",
        ticketingConfig: { kind: "jira", jql: "project = EVIL", repoFieldValue: "evil" },
      } as unknown as AdminModule.UpdateProjectSettingsPatch,
      false,
      adminConfig("secret"),
      registry(),
    );
    expect(result).toMatchObject({ ok: true, changed: { maxTurns: { from: 12, to: 30 } } });
    expect(JSON.stringify(result)).not.toContain("SUPER_SECRET");
    expect(JSON.stringify(result)).not.toContain("leak-me");
    expect(JSON.stringify(result)).not.toContain("LEAKED");
    expect(row()).toEqual({ ...before, max_turns: 30 });
  });

  it("starts no workflow sync for a maxTurns change, and starts one with a syncJobId for a workflowFile change", () => {
    config.upsertMapping(TEAM, FULL);
    const turns = admin.updateProjectSettingsAction(TEAM, { maxTurns: 30 }, false, adminConfig("secret"), registry());
    expect(turns).toMatchObject({ ok: true });
    expect(queue.getWorkflowSyncByTeam(TEAM)).toBeNull();

    const sync = admin.updateProjectSettingsAction(TEAM, { workflowFile: "other.yml" }, false, adminConfig("secret"), registry());
    expect(sync).toMatchObject({ ok: true, changed: { workflowFile: { from: "custom.yml", to: "other.yml" } } });
    if (!sync.ok || sync.syncJobId === undefined) throw new Error("expected a sync job id");
    expect(queue.getWorkflowSyncById(sync.syncJobId)?.teamKey).toBe(TEAM);
  });
});

describe("async sync on mapping upsert", () => {
  it("returns 202 with a syncJobId, no inline sync field, and persists the mapping", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings", "POST", "secret",
      { teamKey: "SYNCOK", owner: "org", repo: "app", defaultBranch: "main" }, token);

    // The save no longer waits on the sync — it returns 202 (Accepted) with a job id to poll.
    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.teamKey).toBe("SYNCOK");
    expect(typeof body.syncJobId).toBe("number");
    expect(body.sync).toBeUndefined(); // the old inline blocking result is gone

    const list = JSON.parse((await request("/api/mappings", "GET", "secret", undefined, token)).body);
    expect(list.SYNCOK).toBeDefined(); // mapping persisted regardless of the (background) sync outcome
  });

  it("manual sync-workflows returns 202 with a syncJobId", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret",
      { teamKey: "MAN", owner: "org", repo: "app", defaultBranch: "main" }, token);

    const res = await request("/api/mappings/MAN/sync-workflows", "POST", "secret", undefined, token);
    expect(res.statusCode).toBe(202);
    expect(typeof JSON.parse(res.body).syncJobId).toBe("number");
  });

  it.each(["constructor", "toString", "__proto__"])("manual sync-workflows rejects inherited mapping %s without queuing work", async (teamKey) => {
    const token = await login("secret");
    const jobsBefore = dedup.getDb().prepare("SELECT * FROM workflow_sync_queue").all();
    const res = await request(`/api/mappings/${teamKey}/sync-workflows`, "POST", "secret", undefined, token);

    expect.soft(res.statusCode).toBe(404);
    expect.soft(JSON.parse(res.body)).toEqual({ error: "Team not found" });
    expect(dedup.getDb().prepare("SELECT * FROM workflow_sync_queue").all()).toEqual(jobsBefore);
  });

  it("manual sync-workflows returns 404 for an unknown team", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings/NOPE/sync-workflows", "POST", "secret", undefined, token);
    expect(res.statusCode).toBe(404);
  });
});

describe("sync-status endpoint", () => {
  it("returns 401 without an auth token", async () => {
    const res = await request("/api/mappings/ENG/sync-status/1", "GET", "secret");
    expect(res.statusCode).toBe(401);
  });

  it("returns 404 for an unknown job id", async () => {
    const token = await login("secret");
    const res = await request("/api/mappings/ENG/sync-status/99999", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(404);
  });

  it("returns 404 when the job id belongs to a different team", async () => {
    const token = await login("secret");
    const { id } = queue.enqueueWorkflowSync("ENG");
    // Same id, wrong team in the path -> the row-ownership guard rejects it.
    const res = await request(`/api/mappings/OTHER/sync-status/${id}`, "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(404);
  });

  it("reflects a completed job with its result (200, not an error status)", async () => {
    const token = await login("secret");
    const { id } = queue.enqueueWorkflowSync("ENG");
    queue.updateWorkflowSyncStatus(id, "completed", {
      result: {
        status: "pr-opened",
        targetRepo: "org/app",
        baseBranch: "main",
        syncBranch: "sync/ai-implement",
        changedFiles: [".github/workflows/claude-implement.yml"],
        prNumber: 42,
        prUrl: "https://github.com/org/app/pull/42",
      },
    });

    const res = await request(`/api/mappings/ENG/sync-status/${id}`, "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      id,
      status: "completed",
      result: { prUrl: "https://github.com/org/app/pull/42" },
    });
  });

  it("reflects a failed job with its error as data (still 200)", async () => {
    const token = await login("secret");
    const { id } = queue.enqueueWorkflowSync("ENG");
    queue.updateWorkflowSyncStatus(id, "failed", {
      error: { category: "app-not-installed", message: "App not installed" },
    });

    const res = await request(`/api/mappings/ENG/sync-status/${id}`, "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      id,
      status: "failed",
      error: { message: "App not installed" },
    });
  });
});

describe("the retired install-state route (AII-1543)", () => {
  it("is gone, so an admin's request falls through to the unknown-route answer", async () => {
    const token = await login("secret");
    const res = await request("/api/admin/github-install-state?owner=acme&repo=backend", "GET", "secret", undefined, token);
    expect(res.statusCode).toBe(404);
  });
});

/** A fake `SelfDeploy` ingress client: each method is a spy a test can override. */
function fakeSelfDeploy(over: Partial<SelfDeployClient> = {}): SelfDeployClient {
  return {
    releaseUnownedHold: vi.fn(async () => ({ released: true })),
    start: vi.fn(async () => ({ deployId: "d1", commit: "abc1234", image: "registry.fly.io/app:testing-abc1234", alreadyActive: false })),
    cancel: vi.fn(async () => ({ cancelled: true })),
    status: vi.fn(async () => ({ deploy: null, options: { applyFlyToml: false, buildOnFly: false } })),
    setOptions: vi.fn(async (options) => ({ ok: true as const, options })),
    ...over,
  };
}
const DEPLOY_TARGET = { owner: "Owner", repo: "Repo", branch: "testing", runningCommit: "abc" };

describe("POST /api/deploy", () => {
  // The shared harness never passes deps, which is itself the 501 case; the rest need
  // a fake ingress client, so the route is exercised without touching Restate, Fly or GitHub.
  async function deployRequest(
    token: string,
    deps: AdminModule.AdminDeps,
    url = "/api/deploy",
  ): Promise<{ statusCode: number; body: string }> {
    const req = new MockRequest(url, "POST", { authorization: `Bearer ${token}` }, undefined);
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), deps);
    await res.done;
    return { statusCode: res.statusCode, body: res.body };
  }
  const adminToken = () => adminSession.createSession({ email: "ada@eudoxus.ai", sub: "google|ada", provider: "google", name: "Ada" });

  it("rejects an unauthenticated request before consulting SelfDeploy", async () => {
    const selfDeploy = fakeSelfDeploy();
    const res = await deployRequest("not-a-session", { selfDeploy, selfDeployTarget: DEPLOY_TARGET });
    expect(res.statusCode).toBe(401);
    expect(selfDeploy.start).not.toHaveBeenCalled();
  });

  it("answers 501 when the orchestrator is not configured to deploy itself", async () => {
    const token = await login("secret");
    const res = await deployRequest(token, {});
    expect(res.statusCode).toBe(501);
  });

  it("starts the watched branch as the admin's email and answers 202 with the deploy", async () => {
    const selfDeploy = fakeSelfDeploy();
    const res = await deployRequest(adminToken(), { selfDeploy, selfDeployTarget: DEPLOY_TARGET });
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ deployId: "d1", commit: "abc1234", image: "registry.fly.io/app:testing-abc1234", alreadyActive: false });
    expect(selfDeploy.start).toHaveBeenCalledWith({ branch: "testing", requestedBy: "ada@eudoxus.ai" });
  });

  it("returns the same deployId with alreadyActive on a second call while active", async () => {
    const active = { deployId: "d1", commit: "abc1234", image: "img", alreadyActive: true };
    const selfDeploy = fakeSelfDeploy({ start: vi.fn(async () => active) });
    const res = await deployRequest(adminToken(), { selfDeploy, selfDeployTarget: DEPLOY_TARGET });
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body)).toMatchObject({ deployId: "d1", alreadyActive: true });
  });

  it.each([
    ["head-unknown", 503, { error: "head-unknown" }],
    ["image-not-published", 409, { error: "image-not-published" }],
    ["not-configured", 501, { error: "not-configured" }],
  ] as const)("maps %s to %i", async (reason, status, body) => {
    const selfDeploy = fakeSelfDeploy({ start: vi.fn(async () => ({ reason })) });
    const res = await deployRequest(adminToken(), { selfDeploy, selfDeployTarget: DEPLOY_TARGET });
    expect(res.statusCode).toBe(status);
    expect(JSON.parse(res.body)).toEqual(body);
  });

  it("refuses a watched ref with no published image channel instead of failing input validation", async () => {
    const selfDeploy = fakeSelfDeploy();
    const res = await deployRequest(adminToken(), { selfDeploy, selfDeployTarget: { ...DEPLOY_TARGET, branch: "v1.2.3" } });
    expect(res.statusCode).toBe(400);
    expect(selfDeploy.start).not.toHaveBeenCalled();
  });

  it("answers 500 without echoing the error text", async () => {
    const selfDeploy = fakeSelfDeploy({ start: vi.fn(async () => { throw new Error("kg_token=super-secret"); }) });
    const res = await deployRequest(adminToken(), { selfDeploy, selfDeployTarget: DEPLOY_TARGET });
    expect(res.statusCode).toBe(500);
    // Admin 5xx bodies leaking raw error text is a known defect elsewhere; this route
    // must not add to it, and the thrown message here would carry a build secret.
    expect(res.body).not.toContain("super-secret");
  });

  describe("POST /api/deploy-cancel", () => {
    const cancel = (token: string, deps: AdminModule.AdminDeps) => deployRequest(token, deps, "/api/deploy-cancel");

    it("answers 403 to a user-role session without calling SelfDeploy", async () => {
      const selfDeploy = fakeSelfDeploy();
      const user = adminSession.createSession({ email: "reader@eudoxus.ai", sub: "google|reader", provider: "google", name: "Reader" });
      const res = await cancel(user, { selfDeploy });
      expect(res.statusCode).toBe(403);
      expect(selfDeploy.cancel).not.toHaveBeenCalled();
    });

    it("calls cancel with the admin's email and returns its answer unchanged", async () => {
      const selfDeploy = fakeSelfDeploy({ cancel: vi.fn(async () => ({ cancelled: false, reason: "too-late" })) });
      const res = await cancel(adminToken(), { selfDeploy });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ cancelled: false, reason: "too-late" });
      expect(selfDeploy.cancel).toHaveBeenCalledWith({ requestedBy: "ada@eudoxus.ai" });
    });

    it("answers 501 when self-deploy is not configured", async () => {
      expect((await cancel(adminToken(), {})).statusCode).toBe(501);
    });
  });
});

describe("POST /api/tools/<name>", () => {
  // The route defers to a fake `callTool` (AdminDeps injection), matching the deps.startDeploy /
  // deps.kgRefresh pattern above — no Restate scenario belongs in this issue (AII-712).
  async function toolRequest(
    token: string,
    body: unknown,
    deps: AdminModule.AdminDeps,
    toolName = "get_tenant_health",
    extraHeaders: Record<string, string> = {},
  ): Promise<{ statusCode: number; body: string }> {
    const req = new MockRequest(
      `/api/tools/${toolName}`,
      "POST",
      { authorization: `Bearer ${token}`, ...extraHeaders },
      body === undefined ? undefined : JSON.stringify(body),
    );
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), deps);
    await res.done;
    return { statusCode: res.statusCode, body: res.body };
  }

  /** Admitted by the domain seed, so a `user` rather than an admin — same shape as the per-page-grants block below. */
  function userSession(): string {
    return adminSession.createSession({
      email: "reader@eudoxus.ai",
      sub: "google|reader",
      provider: "google",
      name: "Reader",
    });
  }

  it.each(["get_tenant_health", "set_model_settings"])("passes %s to the ingress during a real hold", async (tool) => {
    const { setDeployHold, clearDeployHold } = modules.deployHold;
    const { callTool } = modules.toolsClient;
    const fake = fakeFetch({ [`POST /orchestratorTools/${tool}`]: () => new Response(JSON.stringify({ content: [{ type: "text", text: "done" }] }), { status: 200, headers: { "content-type": "application/json" } }) });
    setDeployHold();
    try {
      const token = await login("secret");
      const res = await toolRequest(token, { args: {} }, {
        callTool: (name, args, caller) => callTool(name, args, caller, { fetchImpl: fake.fetch, restateReady: () => true }),
      }, tool);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ content: [{ type: "text", text: "done" }] });
      expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual([`POST /orchestratorTools/${tool}`]);
    } finally {
      clearDeployHold();
    }
  });

  it.each([
    ["a refused connection", () => { throw new Error("ECONNREFUSED"); }],
    ["a 5xx answer", () => new Response("boom", { status: 503 })],
  ])("answers 503 restate-unavailable with no hold and %s", async (_label, reply) => {
    const { callTool } = modules.toolsClient;
    const fake = fakeFetch({ "POST /orchestratorTools/get_tenant_health": reply });
    const token = await login("secret");
    const res = await toolRequest(token, { args: {} }, {
      callTool: (name, args, caller) => callTool(name, args, caller, { fetchImpl: fake.fetch, restateReady: () => true }),
    });
    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /orchestratorTools/get_tenant_health"]);
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "restate-unavailable" });
  });

  it("answers 503 restate-unavailable when callTool reports an outage", async () => {
    const token = await login("secret");
    const res = await toolRequest(token, { args: {} }, { callTool: async () => ({ status: "unavailable" }) });
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "restate-unavailable" });
  });

  it("rejects an unauthenticated request with the route's existing 401, without calling the tool", async () => {
    const called = vi.fn();
    const res = await toolRequest("not-a-session", { args: {} }, {
      callTool: async () => { called(); return { status: "ok", content: [] }; },
    });
    expect(res.statusCode).toBe(401);
    expect(called).not.toHaveBeenCalled();
  });

  // The name shape check runs before deps.callTool is even consulted (AII-712 gap-fill):
  // an unencoded `../` segment reaching callTool()'s ingress URL construction could
  // resolve outside the orchestratorTools service, past every role check it enforces.
  // The first two are the review's exact percent-encoded reproduction — TOOL_CALL_ROUTE
  // admits them (no literal "/"), decodeURIComponent then produces a "/"-bearing name that
  // the shape check must catch. "GET_TENANT_HEALTH" checks case, not traversal. "../x" has
  // a literal "/" so TOOL_CALL_ROUTE itself never matches it — it's included because the
  // review named it, and it still must 404 with the tool never called, just via the route's
  // pre-existing catch-all rather than the new "unknown tool" body.
  it.each([
    ["..%2FOperator%2Fx%2Frevoke", { error: "unknown tool" }],
    ["Operator%2Fx%2Frevoke", { error: "unknown tool" }],
    ["GET_TENANT_HEALTH", { error: "unknown tool" }],
  ])("rejects a tool name shaped like %s with 404 { error: \"unknown tool\" } before calling the tool", async (rawName, expectedBody) => {
    const token = await login("secret");
    const called = vi.fn();
    const res = await toolRequest(token, { args: {} }, {
      callTool: async () => { called(); return { status: "ok", content: [] }; },
    }, rawName);
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body)).toEqual(expectedBody);
    expect(called).not.toHaveBeenCalled();
  });

  it("answers 404 for a literal ../x path segment without ever calling the tool", async () => {
    const token = await login("secret");
    const called = vi.fn();
    const res = await toolRequest(token, { args: {} }, {
      callTool: async () => { called(); return { status: "ok", content: [] }; },
    }, "../x");
    expect(res.statusCode).toBe(404);
    expect(called).not.toHaveBeenCalled();
  });

  it("accepts a valid snake_case tool name", async () => {
    const token = await login("secret");
    const res = await toolRequest(token, { args: {} }, {
      callTool: async () => ({ status: "ok", content: [{ type: "text", text: "healthy" }] }),
    }, "get_tenant_health");
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ content: [{ type: "text", text: "healthy" }], isError: undefined });
  });

  it("answers 501 when the tools service is not configured", async () => {
    const token = await login("secret");
    const res = await toolRequest(token, { args: {} }, {});
    expect(res.statusCode).toBe(501);
  });

  it("returns the tool result for an admin session", async () => {
    const token = await login("secret");
    const res = await toolRequest(token, { args: { foo: "bar" } }, {
      callTool: async () => ({ status: "ok", content: [{ type: "text", text: "health" }] }),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ content: [{ type: "text", text: "health" }], isError: undefined });
  });

  it("passes a tool's structuredContent through to the 200 body", async () => {
    const structuredContent = { backend: "fly", models: [{ id: "gpt-5", stage: "implement" }] };
    const token = await login("secret");
    const res = await toolRequest(token, { args: {} }, {
      callTool: async () => ({ status: "ok", content: [{ type: "text", text: "settings" }], structuredContent }),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      content: [{ type: "text", text: "settings" }],
      structuredContent,
    });
  });

  it("keeps today's body byte-for-byte when the tool has no structuredContent", async () => {
    const token = await login("secret");
    const res = await toolRequest(token, { args: {} }, {
      callTool: async () => ({ status: "ok", content: [{ type: "text", text: "health" }] }),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).not.toHaveProperty("structuredContent");
    expect(res.body).toBe('{"content":[{"type":"text","text":"health"}]}');
  });

  it("maps an access-code admin session to a system-less human Caller, passing the tool name and args through", async () => {
    const token = await login("secret");
    let captured: { name: string; args: Record<string, unknown>; caller: unknown } | undefined;
    await toolRequest(token, { args: { foo: "bar" } }, {
      callTool: async (name, args, caller) => {
        captured = { name, args, caller };
        return { status: "ok", content: [] };
      },
    });
    expect(captured).toEqual({
      name: "get_tenant_health",
      args: { foo: "bar" },
      caller: { kind: "human", email: null, sub: null, provider: null, role: "admin", grants: [] },
    });
  });

  // The constraint the issue calls out by name: the route must forward the session's real
  // role, not default to "admin" — otherwise a user-role operator with a page grant would
  // gain every write tool. A `user` session reaches this route at all (unlike other /api/
  // POST routes) because authorization for reads-vs-writes here belongs to the tool's own
  // role check, mirroring /mcp — see the comment on TOOL_CALL_ROUTE in admin.ts.
  it("passes a user session's real role through, and a wrapper forbidden result reaches the caller as-is", async () => {
    const token = userSession();
    let capturedCaller: unknown;
    const res = await toolRequest(token, { args: {} }, {
      callTool: async (_name, _args, caller) => {
        capturedCaller = caller;
        if (caller.role !== "admin") {
          return {
            status: "ok",
            isError: true,
            content: [{ type: "text", text: "forbidden: some_write_tool requires the admin role" }],
          };
        }
        return { status: "ok", content: [] };
      },
    }, "some_write_tool");
    expect(res.statusCode).toBe(200);
    expect(capturedCaller).toEqual({ kind: "human", email: "reader@eudoxus.ai", sub: "google|reader", provider: "google", role: "user", grants: [] });
    expect(JSON.parse(res.body)).toEqual({
      content: [{ type: "text", text: "forbidden: some_write_tool requires the admin role" }],
      isError: true,
    });
  });

  it("maps status: \"unavailable\" to 503", async () => {
    const token = await login("secret");
    const res = await toolRequest(token, { args: {} }, {
      callTool: async () => ({ status: "unavailable" }),
    });
    expect(res.statusCode).toBe(503);
  });

  it("answers 400 on malformed JSON instead of reaching the tool", async () => {
    const token = await login("secret");
    const called = vi.fn();
    const req = new MockRequest("/api/tools/get_tenant_health", "POST", { authorization: `Bearer ${token}` }, "{not json");
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), {
      callTool: async () => { called(); return { status: "ok", content: [] }; },
    });
    await res.done;
    expect(res.statusCode).toBe(400);
    expect(called).not.toHaveBeenCalled();
  });

  it("defaults args to {} when the body omits it", async () => {
    const token = await login("secret");
    let capturedArgs: Record<string, unknown> | undefined;
    await toolRequest(token, {}, {
      callTool: async (_name, args) => { capturedArgs = args; return { status: "ok", content: [] }; },
    });
    expect(capturedArgs).toEqual({});
  });

  // The same caller-supplied contract as /mcp's tools/call params._meta.idempotencyKey
  // (AII-719): the route never derives a key, so a CI script that wants a retry deduped
  // states the key itself via the Idempotency-Key header. The route scopes it by the
  // session's identity before it reaches Restate (scopeIdempotencyKey, src/mcp.ts); an
  // access-code session has no email, so its prefix is the literal "session".
  it("forwards an Idempotency-Key header to callTool's deps, scoped by the session identity with the caller's key as the suffix", async () => {
    const token = await login("secret");
    let capturedDeps: { idempotencyKey?: string } | undefined;
    const toolOperation = vi.fn(async () => "write" as const);
    await toolRequest(
      token,
      { args: {} },
      {
        toolOperation,
        callTool: async (_name, _args, _caller, deps) => { capturedDeps = deps; return { status: "ok", content: [] }; },
      },
      "set_runner_mode",
      { "idempotency-key": "abc" },
    );
    expect(toolOperation).toHaveBeenCalledWith("set_runner_mode");
    expect(capturedDeps).toEqual({ idempotencyKey: "session:abc" });
  });

  it("forwards no idempotency key when the header is absent", async () => {
    const token = await login("secret");
    let capturedDeps: { idempotencyKey?: string } | undefined;
    const toolOperation = vi.fn(async () => "write" as const);
    await toolRequest(token, { args: {} }, {
      toolOperation,
      callTool: async (_name, _args, _caller, deps) => { capturedDeps = deps; return { status: "ok", content: [] }; },
    });
    // No key means no discovery: the operation only decides whether a supplied key applies.
    expect(toolOperation).not.toHaveBeenCalled();
    expect(capturedDeps).toBeUndefined();
  });

  it("ignores a supplied header and forwards no key when the optional toolOperation dep is absent", async () => {
    const token = await login("secret");
    let capturedDeps: { idempotencyKey?: string } | undefined;
    const called = vi.fn();
    const res = await toolRequest(
      token,
      { args: {} },
      { callTool: async (_name, _args, _caller, deps) => { called(); capturedDeps = deps; return { status: "ok", content: [] }; } },
      "set_runner_mode",
      { "idempotency-key": "abc" },
    );
    expect(res.statusCode).toBe(200);
    expect(called).toHaveBeenCalledTimes(1);
    expect(capturedDeps).toBeUndefined();
  });

  it("rejects an Idempotency-Key that fails the shape check with 400, without calling the tool", async () => {
    const token = await login("secret");
    const called = vi.fn();
    const res = await toolRequest(
      token,
      { args: {} },
      { toolOperation: async () => "write", callTool: async () => { called(); return { status: "ok", content: [] }; } },
      "set_runner_mode",
      { "idempotency-key": "has a space" },
    );
    expect(res.statusCode).toBe(400);
    expect(called).not.toHaveBeenCalled();
  });

  // node collapses repeated headers of the same name into a string array; treating that
  // silently as "no key supplied" would let a client that (accidentally or otherwise) sent
  // the header twice believe it deduped a write that in fact ran with no key at all
  // (AII-719 gap-fill).
  it("rejects a repeated Idempotency-Key header with 400, without calling the tool", async () => {
    const token = await login("secret");
    const called = vi.fn();
    const req = new MockRequest(
      "/api/tools/set_runner_mode",
      "POST",
      { authorization: `Bearer ${token}` },
      JSON.stringify({ args: {} }),
    );
    (req.headers as Record<string, string | string[]>)["idempotency-key"] = ["abc", "def"];
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), {
      toolOperation: async () => "write",
      callTool: async () => { called(); return { status: "ok", content: [] }; },
    });
    await res.done;
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "Idempotency-Key must be sent once" });
    expect(called).not.toHaveBeenCalled();
  });

  it("attaches the key to import_environment_credential, a write outside any old list", async () => {
    const token = await login("secret");
    let capturedDeps: { idempotencyKey?: string } | undefined;
    await toolRequest(
      token,
      { args: {} },
      {
        toolOperation: async () => "write",
        callTool: async (_name, _args, _caller, deps) => { capturedDeps = deps; return { status: "ok", content: [] }; },
      },
      "import_environment_credential",
      { "idempotency-key": "abc" },
    );
    expect(capturedDeps).toEqual({ idempotencyKey: "session:abc" });
  });

  it("skips validation and sends the call with no key when the supplied key is invalid but toolOperation answers undefined", async () => {
    const token = await login("secret");
    let capturedDeps: { idempotencyKey?: string } | undefined;
    const called = vi.fn();
    const res = await toolRequest(
      token,
      { args: {} },
      {
        toolOperation: async () => undefined,
        callTool: async (_name, _args, _caller, deps) => { called(); capturedDeps = deps; return { status: "ok", content: [] }; },
      },
      "set_runner_mode",
      { "idempotency-key": "has a space" },
    );
    expect(res.statusCode).toBe(200);
    expect(called).toHaveBeenCalledTimes(1);
    expect(capturedDeps).toBeUndefined();
  });

  // Mirrors /mcp's operation gate: a read tool ignores a supplied Idempotency-Key silently
  // rather than either erroring or forwarding it, since forwarding it would let a repeat of
  // the same read return a stale cached answer.
  it("ignores an Idempotency-Key header on a read tool, forwarding no idempotency key at all", async () => {
    const token = await login("secret");
    let capturedDeps: { idempotencyKey?: string } | undefined;
    const res = await toolRequest(
      token,
      { args: {} },
      {
        toolOperation: async () => "read",
        callTool: async (_name, _args, _caller, deps) => { capturedDeps = deps; return { status: "ok", content: [] }; },
      },
      "get_tenant_health",
      { "idempotency-key": "abc" },
    );
    expect(res.statusCode).toBe(200);
    expect(capturedDeps).toBeUndefined();
  });
});

describe("control-plane token on /api (AII-1514)", () => {
  const ISSUER = "https://cp.builddown.test";
  const BASE_URL = "https://orch-a.example.com";
  let signingKey: CryptoKey;
  let cpModule: typeof import("../control-plane-token.js");
  let saved: Record<string, string | undefined>;
  let oidcRoutes: Parameters<typeof fakeFetch>[0];

  beforeEach(async () => {
    cpModule = await import("../control-plane-token.js");
    cpModule.resetControlPlaneTokenCache();
    const pair = await generateKeyPair("ES256");
    signingKey = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
    oidcRoutes = {
      "GET /.well-known/openid-configuration": { json: { jwks_uri: `${ISSUER}/jwks` } },
      "GET /jwks": { json: { keys: [jwk] } },
    };
    fakeFetch(oidcRoutes).install();
    saved = { i: process.env.BUILDDOWN_OIDC_ISSUER, b: process.env.OAUTH_REDIRECT_BASE_URL };
    process.env.BUILDDOWN_OIDC_ISSUER = ISSUER;
    process.env.OAUTH_REDIRECT_BASE_URL = BASE_URL;
  });

  afterEach(() => {
    if (saved.i === undefined) delete process.env.BUILDDOWN_OIDC_ISSUER;
    else process.env.BUILDDOWN_OIDC_ISSUER = saved.i;
    if (saved.b === undefined) delete process.env.OAUTH_REDIRECT_BASE_URL;
    else process.env.OAUTH_REDIRECT_BASE_URL = saved.b;
  });

  async function cpToken(aud = BASE_URL, scope = "orchestrator:read"): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ scope })
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience(aud)
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(signingKey);
  }

  async function call(url: string, method: string, tokenValue: string, deps: AdminModule.AdminDeps = {}) {
    const req = new MockRequest(url, method, { authorization: `Bearer ${tokenValue}` }, method === "POST" ? JSON.stringify({ args: {} }) : undefined);
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), deps);
    await res.done;
    return { statusCode: res.statusCode, body: res.body };
  }

  it("runs a tool as the read-only service caller", async () => {
    const callTool = vi.fn<NonNullable<AdminModule.AdminDeps["callTool"]>>(async () => ({ status: "ok" as const, content: [] }));
    const res = await call("/api/tools/get_tenant_health", "POST", await cpToken(), { callTool });
    expect(res.statusCode).toBe(200);
    expect(callTool).toHaveBeenCalledWith("get_tenant_health", {}, { kind: "service", email: null, sub: null, provider: null, role: "user", grants: [] }, undefined);
  });

  it("hands a write tool the user-role service caller, which the tool() wrapper refuses", async () => {
    const callTool = vi.fn<NonNullable<AdminModule.AdminDeps["callTool"]>>(async () => ({ status: "ok" as const, content: [] }));
    await call("/api/tools/set_runner_mode", "POST", await cpToken(), { callTool });
    expect(callTool.mock.calls[0]?.[2]).toEqual({ kind: "service", email: null, sub: null, provider: null, role: "user", grants: [] });
  });

  it("answers 401 for a token for another orchestrator, without running the tool", async () => {
    const callTool = vi.fn<NonNullable<AdminModule.AdminDeps["callTool"]>>(async () => ({ status: "ok" as const, content: [] }));
    const res = await call("/api/tools/get_tenant_health", "POST", await cpToken("https://orch-b.example.com"), { callTool });
    expect(res.statusCode).toBe(401);
    expect(callTool).not.toHaveBeenCalled();
  });

  it.each([
    ["/api/session-identity", "GET"],
    ["/api/mappings", "GET"],
    ["/api/mappings", "POST"],
    ["/api/deploy", "POST"],
    ["/api/deploy-cancel", "POST"],
    ["/api/tools/get_tenant_health", "GET"],
  ])("answers 401 to the token on %s %s", async (url, method) => {
    const res = await call(url, method, await cpToken());
    expect(res.statusCode).toBe(401);
  });

  it("still accepts an admin session sent as a Bearer on the tools route", async () => {
    const callTool = vi.fn<NonNullable<AdminModule.AdminDeps["callTool"]>>(async () => ({ status: "ok" as const, content: [] }));
    const res = await call("/api/tools/get_tenant_health", "POST", await login("secret"), { callTool });
    expect(res.statusCode).toBe(200);
    expect(callTool.mock.calls[0]?.[2]).toMatchObject({ kind: "human", role: "admin" });
  });

  it("answers 401, not 500, for a malformed percent-encoded tool name with a Bearer header", async () => {
    const callTool = vi.fn<NonNullable<AdminModule.AdminDeps["callTool"]>>(async () => ({ status: "ok" as const, content: [] }));
    const res = await call("/api/tools/%E0", "POST", "x", { callTool });
    expect(res.statusCode).toBe(401);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("ignores the token when BUILDDOWN_OIDC_ISSUER is unset", async () => {
    const t = await cpToken();
    delete process.env.BUILDDOWN_OIDC_ISSUER;
    const callTool = vi.fn<NonNullable<AdminModule.AdminDeps["callTool"]>>(async () => ({ status: "ok" as const, content: [] }));
    const res = await call("/api/tools/get_tenant_health", "POST", t, { callTool });
    expect(res.statusCode).toBe(401);
    expect(callTool).not.toHaveBeenCalled();
  });

  describe("the two fixed tools (AII-2590)", () => {
    type CallTool = NonNullable<AdminModule.AdminDeps["callTool"]>;
    const handler = (name: string, role: string, operation: string, grant?: string) => ({
      name,
      documentation: `${name}.`,
      metadata: { "mcp.type": "tool", "mcp.role": role, "mcp.operation": operation, ...(grant ? { "mcp.grant": grant } : {}) },
      input_json_schema: { properties: { args: { type: "object", properties: {} } } },
    });

    beforeEach(() => {
      fakeFetch({
        ...oidcRoutes,
        "GET /services/orchestratorTools": {
          json: {
            handlers: [
              handler("get_runner_mode", "user", "read"),
              handler("set_runner_mode", "admin", "write"),
              handler("set_model_settings", "admin", "write", "projects"),
            ],
          },
        },
      }).install();
    });

    /** Runs the real tool() wrapper, so a refusal is the handler's own. */
    const realHandlers: CallTool = async (name, args, caller) => {
      const tools = await import("../restate/tools.js");
      const real =
        name === "unpark_issue" ? tools.unparkIssueTool
        : name === "set_runner_mode" ? tools.setRunnerModeTool
        : tools.getRunnerModeTool;
      const result = await (real as unknown as (ctx: unknown, input: unknown) => ReturnType<typeof tools.getRunnerModeTool>)(
        { request: () => ({ target: { handler: name } }) }, { caller, args },
      );
      return { status: "ok", content: result.content, isError: result.isError };
    };

    /** Only the admin-API discovery reads, not the OIDC requests the fake also records. */
    const discoveryCalls = (fake: ReturnType<typeof fakeFetch>) =>
      fake.calls.filter((call) => call.method === "GET" && call.path === "/services/orchestratorTools");

    async function post(tool: string, token: string, body: unknown, deps: AdminModule.AdminDeps, headers: Record<string, string> = {}) {
      const req = new MockRequest(`/api/tools/${tool}`, "POST", { authorization: `Bearer ${token}`, ...headers }, typeof body === "string" ? body : JSON.stringify(body));
      const res = new MockResponse();
      admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), deps);
      await res.done;
      return { statusCode: res.statusCode, body: res.body };
    }
    const direct = (name: string, token: string, args: unknown, deps: AdminModule.AdminDeps, headers?: Record<string, string>) =>
      post(name, token, { args }, deps, headers);
    const wrapped = (name: unknown, token: string, args: unknown, deps: AdminModule.AdminDeps, headers?: Record<string, string>) =>
      post("call_orchestrator_tool", token, { args: { name, arguments: args } }, deps, headers);

    const fakeDeps = () => ({
      callTool: vi.fn<CallTool>(async () => ({ status: "ok" as const, content: [{ type: "text" as const, text: "saved" }], structuredContent: { saved: true } })),
      toolOperation: vi.fn<NonNullable<AdminModule.AdminDeps["toolOperation"]>>(async (name) => (name === "get_runner_mode" ? "read" : "write")),
    });

    async function listedNames(token: string, deps: AdminModule.AdminDeps): Promise<string[]> {
      const a = await direct("list_orchestrator_tools", token, {}, deps);
      const b = await wrapped("list_orchestrator_tools", token, {}, deps);
      expect(a.statusCode).toBe(200);
      expect(b).toEqual(a);
      return (JSON.parse(a.body).structuredContent.tools as { name: string }[]).map((t) => t.name);
    }

    it.each([
      ["a read-only service caller", () => cpToken(), ["get_runner_mode"]],
      ["a granted service caller", () => cpToken(BASE_URL, "orchestrator:read orchestrator:projects"), ["get_runner_mode", "set_model_settings"]],
      ["an admin session", () => login("secret"), ["get_runner_mode", "set_runner_mode", "set_model_settings"]],
    ])("lists what %s may use, without get_session_identity", async (_label, token, expected) => {
      const deps = fakeDeps();
      expect(await listedNames(await token(), deps)).toEqual(["list_orchestrator_tools", "call_orchestrator_tool", ...expected]);
      expect(deps.callTool).not.toHaveBeenCalled();
    });

    it("gives the same read answer, to a read-scoped service caller, on both paths", async () => {
      const token = await cpToken();
      const callTool = vi.fn<CallTool>(realHandlers);
      const a = await direct("get_runner_mode", token, {}, { callTool });
      const b = await wrapped("get_runner_mode", token, {}, { callTool });
      expect(callTool.mock.calls.map((c) => c[0])).toEqual(["get_runner_mode", "get_runner_mode"]);
      expect(a.statusCode).toBe(200);
      expect(JSON.parse(a.body).isError).toBeFalsy();
      expect(b).toEqual(a);
    });

    it("refuses a read-scoped service caller a write with the direct refusal", async () => {
      const token = await cpToken();
      const a = await direct("set_runner_mode", token, { mode: "fly" }, { callTool: realHandlers });
      const b = await wrapped("set_runner_mode", token, { mode: "fly" }, { callTool: realHandlers });
      expect(b).toEqual(a);
      expect(JSON.parse(b.body).isError).toBe(true);
      expect(JSON.parse(b.body).content[0].text).toMatch(/^forbidden: set_runner_mode requires/);
    });

    it("gives the same write answer and the same scoped idempotency key on both paths", async () => {
      const token = await cpToken(BASE_URL, "orchestrator:read orchestrator:projects");
      const deps = fakeDeps();
      const headers = { "idempotency-key": "retry-abc" };
      const a = await direct("set_model_settings", token, { backend: "x" }, deps, headers);
      const b = await wrapped("set_model_settings", token, { backend: "x" }, deps, headers);
      expect(b).toEqual(a);
      expect(deps.callTool.mock.calls[1]).toEqual(deps.callTool.mock.calls[0]);
      expect(deps.callTool.mock.calls[1]).toEqual(["set_model_settings", { backend: "x" }, expect.objectContaining({ kind: "service" }), { idempotencyKey: "control-plane:retry-abc" }]);
    });

    it("ignores a key on a wrapped read and refuses a malformed key on a wrapped write", async () => {
      const token = await cpToken();
      const deps = fakeDeps();
      const headers = { "idempotency-key": "has a space" };
      expect((await wrapped("get_runner_mode", token, {}, deps, headers)).statusCode).toBe(200);
      expect(deps.callTool.mock.calls[0]?.[3]).toBeUndefined();
      deps.callTool.mockClear();
      const a = await direct("set_model_settings", token, {}, deps, headers);
      const b = await wrapped("set_model_settings", token, {}, deps, headers);
      expect(b).toEqual(a);
      expect(b.statusCode).toBe(400);
      expect(deps.callTool).not.toHaveBeenCalled();
    });

    it("serves two wrapped calls in a row from one discovery read", async () => {
      const token = await cpToken();
      const fake = fakeFetch({
        ...oidcRoutes,
        "GET /services/orchestratorTools": { json: { handlers: [handler("get_runner_mode", "user", "read")] } },
      }).install();
      const deps = fakeDeps();
      expect((await wrapped("get_runner_mode", token, {}, deps)).statusCode).toBe(200);
      expect((await wrapped("get_runner_mode", token, {}, deps)).statusCode).toBe(200);
      expect(discoveryCalls(fake)).toHaveLength(1);
    });

    it("uses one discovery read for a wrapped write's name check and idempotency lookup", async () => {
      const token = await cpToken(BASE_URL, "orchestrator:read orchestrator:projects");
      const fake = fakeFetch({
        ...oidcRoutes,
        "GET /services/orchestratorTools": { json: { handlers: [handler("set_model_settings", "admin", "write", "projects")] } },
      }).install();
      const deps = {
        callTool: vi.fn<CallTool>(async () => ({ status: "ok" as const, content: [{ type: "text" as const, text: "saved" }] })),
        // The real client, so the name check and the key lookup share the cache.
        toolOperation: modules.toolsClient.toolOperation,
      };
      const res = await wrapped("set_model_settings", token, {}, deps, { "idempotency-key": "retry-abc" });
      expect(res.statusCode).toBe(200);
      expect(discoveryCalls(fake)).toHaveLength(1);
    });

    it("refuses a service caller the user-role write unpark_issue on both paths", async () => {
      const token = await cpToken();
      fakeFetch({
        ...oidcRoutes,
        "GET /services/orchestratorTools": { json: { handlers: [handler("unpark_issue", "user", "write")] } },
      }).install();
      const callTool = vi.fn<CallTool>(realHandlers);
      const args = { identifier: "AII-2592" };
      const a = await direct("unpark_issue", token, args, { callTool });
      const b = await wrapped("unpark_issue", token, args, { callTool });
      expect(b).toEqual(a);
      expect(JSON.parse(b.body).isError).toBe(true);
      expect(JSON.parse(b.body).content[0].text).toBe("forbidden: unpark_issue is not available to a machine caller");
    });

    it.each([
      ["its own name", "call_orchestrator_tool", 400, "call_orchestrator_tool cannot call itself"],
      ["a missing name", undefined, 404, "unknown tool"],
      ["a non-string name", 42, 404, "unknown tool"],
      ["a malformed name", "../operator", 404, "unknown tool"],
    ])("refuses %s before any other work", async (_label, name, status, error) => {
      const deps = fakeDeps();
      const res = await wrapped(name, await cpToken(), {}, deps, { "idempotency-key": "k" });
      expect(res.statusCode).toBe(status);
      expect(JSON.parse(res.body)).toEqual({ error });
      expect(deps.toolOperation).not.toHaveBeenCalled();
      expect(deps.callTool).not.toHaveBeenCalled();
    });

    it.each(["no_such_tool", "get_session_identity"])("refuses %s, which this door does not have, before any other work", async (name) => {
      const deps = fakeDeps();
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const res = await wrapped(name, await cpToken(), {}, deps, { "idempotency-key": "k" });
        expect(res.statusCode).toBe(404);
        expect(JSON.parse(res.body)).toEqual({ error: "unknown tool" });
        expect(deps.toolOperation).not.toHaveBeenCalled();
        expect(deps.callTool).not.toHaveBeenCalled();
        expect(log.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes("via="))).toEqual([]);
      } finally {
        log.mockRestore();
      }
    });

    it.each(["get_runner_mode", "no_such_tool"])("dispatches nothing for %s when the catalogue cannot be read", async (name) => {
      const token = await cpToken();
      fakeFetch({ ...oidcRoutes, "GET /services/orchestratorTools": { status: 503, json: {} } }).install();
      const deps = fakeDeps();
      const res = await wrapped(name, token, {}, deps, { "idempotency-key": "k" });
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body)).toEqual({ error: "restate-unavailable" });
      expect(deps.toolOperation).not.toHaveBeenCalled();
      expect(deps.callTool).not.toHaveBeenCalled();
    });

    it("answers 503 for a name missing from the cached list when the forced read fails", async () => {
      const token = await cpToken();
      // Seed the cache with a readable catalogue that does not hold the name.
      fakeFetch({
        ...oidcRoutes,
        "GET /services/orchestratorTools": { json: { handlers: [handler("get_runner_mode", "user", "read")] } },
      }).install();
      expect(await modules.toolsClient.toolIsDiscovered("get_runner_mode")).toBe(true);
      fakeFetch({ ...oidcRoutes, "GET /services/orchestratorTools": { status: 503, json: {} } }).install();
      const deps = fakeDeps();
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const res = await wrapped("no_such_tool", token, {}, deps, { "idempotency-key": "k" });
        expect(res.statusCode).toBe(503);
        expect(JSON.parse(res.body)).toEqual({ error: "restate-unavailable" });
        expect(deps.toolOperation).not.toHaveBeenCalled();
        expect(deps.callTool).not.toHaveBeenCalled();
        expect(log.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes("via="))).toEqual([]);
      } finally {
        log.mockRestore();
      }
    });

    it("reads no catalogue for a direct call without a key", async () => {
      const token = await cpToken();
      const fake = fakeFetch({
        ...oidcRoutes,
        "GET /services/orchestratorTools": { json: { handlers: [handler("get_runner_mode", "user", "read")] } },
      }).install();
      expect((await direct("get_runner_mode", token, {}, fakeDeps())).statusCode).toBe(200);
      expect(discoveryCalls(fake)).toHaveLength(0);
    });

    it("answers a wrapped list when the catalogue cannot be read", async () => {
      const token = await cpToken();
      fakeFetch({ ...oidcRoutes, "GET /services/orchestratorTools": { status: 503, json: {} } }).install();
      expect(await listedNames(token, fakeDeps())).toEqual(["list_orchestrator_tools", "call_orchestrator_tool"]);
    });

    it("treats inner arguments that are not an object as empty, and answers 400 to a body that is not JSON", async () => {
      const token = await cpToken();
      const deps = fakeDeps();
      await wrapped("get_runner_mode", token, ["a"], deps);
      expect(deps.callTool.mock.calls[0]?.[1]).toEqual({});
      expect((await post("call_orchestrator_tool", token, "{", deps)).statusCode).toBe(400);
      expect(deps.callTool).toHaveBeenCalledTimes(1);
    });

    it("logs the inner name with a via mark and no argument value or key", async () => {
      const token = await cpToken(BASE_URL, "orchestrator:read orchestrator:projects");
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await wrapped("set_model_settings", token, { model: "arg-marker-value" }, fakeDeps(), { "idempotency-key": "key-marker-value" });
        const lines = log.mock.calls.map((c) => c.join(" "));
        expect(lines.filter((l) => l.includes("via="))).toEqual(["[mcp] call tool=set_model_settings via=call_orchestrator_tool kind=service"]);
        expect(lines.join("\n")).not.toContain("marker-value");
      } finally {
        log.mockRestore();
      }
    });
  });
});

describe("Review-fix attempt evidence + recovery actions (AII-806)", () => {
  const ATTEMPT_DETAIL: AdminModule.ReviewFixAttemptDetail = {
    attemptId: "attempt-1",
    owner: { kind: "restate", attemptId: "attempt-1" },
    execution: { backend: "github-actions", githubRunId: "123", githubRunAttempt: 1 },
    deadlineAt: 1_700_000_000_000,
    pendingFeedback: false,
    snapshot: { taskText: "fix the thing", findings: [{ findingKey: "f1", version: 2 }] },
    state: "launched",
    evidenceComplete: false,
    terminationConfirmed: false,
    cycles: [],
  };

  /** Admitted by the domain seed, so a `user` rather than an admin — same shape as the
   *  POST /api/tools/<name> block above. */
  function userSession(): string {
    return adminSession.createSession({
      email: "reader@eudoxus.ai",
      sub: "google|reader",
      provider: "google",
      name: "Reader",
    });
  }

  function fakeFacade(overrides: Partial<AdminModule.ReviewFixAttemptsFacade> = {}): AdminModule.ReviewFixAttemptsFacade {
    return {
      getAttempt: async () => ({ status: "not_found" }),
      getActivity: async () => ({ status: "not_found" }),
      reconcile: async () => ({ status: "accepted" }),
      adopt: async () => ({ status: "accepted" }),
      revokeAuthority: async () => ({ status: "accepted" }),
      requestCancellation: async () => ({ status: "accepted" }),
      ...overrides,
    };
  }

  const READ_ROUTES = [
    ["/api/review-fix/attempts/attempt-1", "GET"],
    ["/api/review-fix/attempts/attempt-1/activity", "GET"],
  ] as const;
  const WRITE_ROUTES = [
    ["/api/review-fix/attempts/attempt-1/reconcile", "POST"],
    ["/api/review-fix/attempts/attempt-1/adopt", "POST"],
    ["/api/review-fix/attempts/attempt-1/cancel", "POST"],
  ] as const;
  const ALL_ROUTES = [...READ_ROUTES, ...WRITE_ROUTES];

  it.each(ALL_ROUTES)("answers 501 for %s %s when reviewFixAttempts is not configured", async (url, method) => {
    const token = await login("secret");
    const res = await requestWithDeps(url, method, token, {});
    expect(res.statusCode).toBe(501);
  });

  it.each(ALL_ROUTES)("rejects an unauthenticated request to %s %s with 401, without calling the facade", async (url, method) => {
    const called = vi.fn();
    const facade = fakeFacade({
      getAttempt: async () => { called(); return { status: "not_found" }; },
      getActivity: async () => { called(); return { status: "not_found" }; },
      reconcile: async () => { called(); return { status: "accepted" }; },
      adopt: async () => { called(); return { status: "accepted" }; },
      revokeAuthority: async () => { called(); return { status: "accepted" }; },
    });
    const res = await requestWithDeps(url, method, "not-a-session", { reviewFixAttempts: facade });
    expect(res.statusCode).toBe(401);
    expect(called).not.toHaveBeenCalled();
  });

  it.each(WRITE_ROUTES)("rejects a non-admin (user-role) request to %s %s with 403, without calling the facade", async (url, method) => {
    const called = vi.fn();
    const facade = fakeFacade({
      reconcile: async () => { called(); return { status: "accepted" }; },
      adopt: async () => { called(); return { status: "accepted" }; },
      revokeAuthority: async () => { called(); return { status: "accepted" }; },
    });
    const res = await requestWithDeps(url, method, userSession(), { reviewFixAttempts: facade }, { githubRunId: "1", githubRunAttempt: 1 });
    expect(res.statusCode).toBe(403);
    expect(called).not.toHaveBeenCalled();
  });

  describe("GET /api/review-fix/attempts/:attemptId", () => {
    it("is reachable by a non-admin user session (reads are open, scope is enforced inside the facade)", async () => {
      // The production facade answers not_found to any caller who is not an admin (createReviewFixAdminFacade).
      const getAttempt = vi.fn(async (_attemptId: string, caller: { role: string }) =>
        caller.role === "admin" ? { status: "ok" as const, attempt: ATTEMPT_DETAIL } : { status: "not_found" as const });
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1",
        "GET",
        userSession(),
        { reviewFixAttempts: fakeFacade({ getAttempt }) },
      );
      expect(getAttempt).toHaveBeenCalledWith("attempt-1", expect.objectContaining({ role: "user" }));
      expect(res.statusCode).toBe(404);
    });

    it.each<AdminModule.ReviewFixAttemptExecutionRef | null>([
      { backend: "github-actions", githubRunId: "9001", githubRunAttempt: 2 },
      { backend: "fly-machines", runRef: "machine-123" },
      { backend: "local-docker", runRef: "container-123" },
      null,
    ])("returns execution %j with explicit evidence fields", async (execution) => {
      const detail = { ...ATTEMPT_DETAIL, execution };
      const token = await login("secret");
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1",
        "GET",
        token,
        { reviewFixAttempts: fakeFacade({ getAttempt: async () => ({ status: "ok", attempt: detail }) }) },
      );
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toHaveProperty("evidenceComplete", false);
      expect(body).toHaveProperty("terminationConfirmed", false);
      expect(body).toEqual(detail);
    });

    it("maps a facade \"unavailable\" result to 503 restate-unavailable", async () => {
      const token = await login("secret");
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1",
        "GET",
        token,
        { reviewFixAttempts: fakeFacade({ getAttempt: async () => ({ status: "unavailable" }) }) },
      );
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body)).toEqual({ error: "restate-unavailable" });
    });

    it("passes the caller's role and email through to the facade", async () => {
      let captured: AdminModule.ReviewFixAttemptCaller | undefined;
      await requestWithDeps(
        "/api/review-fix/attempts/attempt-1",
        "GET",
        userSession(),
        { reviewFixAttempts: fakeFacade({ getAttempt: async (_id, caller) => { captured = caller; return { status: "not_found" }; } }) },
      );
      expect(captured).toEqual({ role: "user", email: "reader@eudoxus.ai" });
    });

    // Scope isolation: a nonexistent id and an id outside the caller's authorized scope
    // must be indistinguishable from the outside — both are the facade's own "not_found",
    // and the route must not add any extra information that would let a caller tell them
    // apart by probing IDs.
    it("returns the identical 404 status/body for a nonexistent id and an out-of-scope id", async () => {
      const token = await login("secret");
      const facade = fakeFacade({
        getAttempt: async (attemptId) => {
          if (attemptId === "unknown-id" || attemptId === "other-scope-id") return { status: "not_found" };
          return { status: "ok", attempt: ATTEMPT_DETAIL };
        },
      });
      const badId = await requestWithDeps("/api/review-fix/attempts/unknown-id", "GET", token, { reviewFixAttempts: facade });
      const outOfScope = await requestWithDeps("/api/review-fix/attempts/other-scope-id", "GET", token, { reviewFixAttempts: facade });
      expect(badId.statusCode).toBe(404);
      expect(badId).toEqual(outOfScope);
      expect(JSON.parse(badId.body)).toEqual({ error: "not_found" });
    });
  });

  describe("GET /api/review-fix/attempts/:attemptId/activity", () => {
    const PAGE: AdminModule.ReviewFixActivityPage = {
      events: [
        { producerId: "runner", sequence: 1, cycle: 1, kind: "tool_start", occurredAt: 1, payload: "{}", truncated: false, byteCount: 2 },
      ],
      nextCursor: { producerId: "runner", sequence: 2 },
      truncated: true,
    };

    it("passes cursor and pageSize query params through to the facade", async () => {
      const token = await login("secret");
      let capturedOpts: { cursor?: AdminModule.ReviewFixActivityCursor; pageSize?: number } | undefined;
      await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/activity?pageSize=25&cursorProducerId=runner&cursorSequence=7",
        "GET",
        token,
        { reviewFixAttempts: fakeFacade({ getActivity: async (_id, opts) => { capturedOpts = opts; return { status: "ok", page: PAGE }; } }) },
      );
      expect(capturedOpts).toEqual({ cursor: { producerId: "runner", sequence: 7 }, pageSize: 25 });
    });

    it("defaults and caps activity pages before calling the facade", async () => {
      const token = await login("secret");
      const sizes: number[] = [];
      const facade = fakeFacade({ getActivity: async (_id, opts) => {
        sizes.push(opts.pageSize ?? -1);
        return { status: "ok", page: PAGE };
      } });
      await requestWithDeps("/api/review-fix/attempts/attempt-1/activity", "GET", token, { reviewFixAttempts: facade });
      await requestWithDeps("/api/review-fix/attempts/attempt-1/activity?pageSize=100000", "GET", token, { reviewFixAttempts: facade });
      expect(sizes).toEqual([100, 500]);
    });

    it.each(["pageSize=0", "pageSize=-1", "pageSize=1.5", "pageSize=oops", "cursorProducerId=runner", "cursorSequence=1", "cursorProducerId=runner&cursorSequence=-1", "cursorProducerId=runner&cursorSequence=1.5", "cursorProducerId=runner&cursorSequence=oops"])(
      "rejects malformed activity query %s before calling the facade",
      async (query) => {
        const token = await login("secret");
        const called = vi.fn();
        const res = await requestWithDeps(`/api/review-fix/attempts/attempt-1/activity?${query}`, "GET", token, {
          reviewFixAttempts: fakeFacade({ getActivity: async () => { called(); return { status: "ok", page: PAGE }; } }),
        });
        expect(res.statusCode).toBe(400);
        expect(called).not.toHaveBeenCalled();
      },
    );

    it("passes a truncated page through untouched — not summarized away", async () => {
      const token = await login("secret");
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/activity",
        "GET",
        token,
        { reviewFixAttempts: fakeFacade({ getActivity: async () => ({ status: "ok", page: PAGE }) }) },
      );
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual(PAGE);
    });

    it("maps a facade \"unavailable\" result to 503 restate-unavailable", async () => {
      const token = await login("secret");
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/activity",
        "GET",
        token,
        { reviewFixAttempts: fakeFacade({ getActivity: async () => ({ status: "unavailable" }) }) },
      );
      expect(res.statusCode).toBe(503);
    });
  });

  describe("POST /api/review-fix/attempts/:attemptId/reconcile", () => {
    it("answers 202 when the facade accepts", async () => {
      const token = await login("secret");
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/reconcile",
        "POST",
        token,
        { reviewFixAttempts: fakeFacade({ reconcile: async () => ({ status: "accepted" }) }) },
      );
      expect(res.statusCode).toBe(202);
      expect(JSON.parse(res.body)).toEqual({ status: "accepted" });
    });

    it("answers 202 with an explicit durable-acceptance body when Restate is unavailable, never a generic 500", async () => {
      const token = await login("secret");
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/reconcile",
        "POST",
        token,
        { reviewFixAttempts: fakeFacade({ reconcile: async () => ({ status: "unavailable" }) }) },
      );
      expect(res.statusCode).toBe(202);
      const body = JSON.parse(res.body);
      expect(body.status).toBe("durable-accepted");
      expect(typeof body.detail).toBe("string");
    });

    it("answers 409 with the facade's reason when rejected", async () => {
      const token = await login("secret");
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/reconcile",
        "POST",
        token,
        { reviewFixAttempts: fakeFacade({ reconcile: async () => ({ status: "rejected", reason: "already_terminal" }) }) },
      );
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body)).toEqual({ error: "already_terminal", status: "rejected" });
    });
  });

  describe("POST /api/review-fix/attempts/:attemptId/adopt", () => {
    it("answers 400 and never calls the facade when the body is missing the execution reference", async () => {
      const token = await login("secret");
      const called = vi.fn();
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/adopt",
        "POST",
        token,
        { reviewFixAttempts: fakeFacade({ adopt: async () => { called(); return { status: "accepted" }; } }) },
        {},
      );
      expect(res.statusCode).toBe(400);
      expect(called).not.toHaveBeenCalled();
    });

    it("answers 400 on malformed JSON, never calling the facade", async () => {
      const token = await login("secret");
      const called = vi.fn();
      const req = new MockRequest("/api/review-fix/attempts/attempt-1/adopt", "POST", { authorization: `Bearer ${token}` }, "{not json");
      const res = new MockResponse();
      admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), {
        reviewFixAttempts: fakeFacade({ adopt: async () => { called(); return { status: "accepted" }; } }),
      });
      await res.done;
      expect(res.statusCode).toBe(400);
      expect(called).not.toHaveBeenCalled();
    });

    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid GitHub run attempt %s", async (githubRunAttempt) => {
      const token = await login("secret");
      const called = vi.fn();
      const res = await requestWithDeps("/api/review-fix/attempts/attempt-1/adopt", "POST", token, {
        reviewFixAttempts: fakeFacade({ adopt: async () => { called(); return { status: "accepted" }; } }),
      }, { githubRunId: "999", githubRunAttempt });
      expect(res.statusCode).toBe(400);
      expect(called).not.toHaveBeenCalled();
    });

    it("handles a failed request-body read without invoking adoption", async () => {
      const token = await login("secret");
      const called = vi.fn();
      const req = new MockRequest("/api/review-fix/attempts/attempt-1/adopt", "POST", { authorization: `Bearer ${token}` });
      const res = new MockResponse();
      admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), {
        reviewFixAttempts: fakeFacade({ adopt: async () => { called(); return { status: "accepted" }; } }),
      });
      req.emit("error", new Error("connection dropped"));
      await res.done;
      expect(res.statusCode).toBe(400);
      expect(called).not.toHaveBeenCalled();
    });

    it("passes the caller-supplied execution reference to the facade and answers 202 on a verified match", async () => {
      const token = await login("secret");
      let capturedExecution: AdminModule.ReviewFixAttemptAdoptInput | undefined;
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/adopt",
        "POST",
        token,
        { reviewFixAttempts: fakeFacade({ adopt: async (_id, execution) => { capturedExecution = execution; return { status: "accepted" }; } }) },
        { githubRunId: "999", githubRunAttempt: 2 },
      );
      expect(res.statusCode).toBe(202);
      expect(capturedExecution).toEqual({ githubRunId: "999", githubRunAttempt: 2 });
    });

    it("answers 422 and never flips ownership when the facade reports the execution unverified", async () => {
      const token = await login("secret");
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/adopt",
        "POST",
        token,
        { reviewFixAttempts: fakeFacade({ adopt: async () => ({ status: "unverified" }) }) },
        { githubRunId: "999", githubRunAttempt: 2 },
      );
      expect(res.statusCode).toBe(422);
      expect(JSON.parse(res.body)).toEqual({ error: "unverified", status: "unverified" });
    });
  });

  describe("POST /api/review-fix/attempts/:attemptId/cancel", () => {
    it("revokes authority before requesting cancellation, in that order", async () => {
      const token = await login("secret");
      const calls: string[] = [];
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/cancel",
        "POST",
        token,
        {
          reviewFixAttempts: fakeFacade({
            revokeAuthority: async () => { calls.push("revoke"); return { status: "accepted" }; },
            requestCancellation: async () => { calls.push("cancel"); return { status: "accepted" }; },
          }),
        },
      );
      expect(res.statusCode).toBe(202);
      expect(calls).toEqual(["revoke", "cancel"]);
    });

    it("never requests cancellation when revoking authority is rejected, and surfaces the revoke outcome", async () => {
      const token = await login("secret");
      const calls: string[] = [];
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/cancel",
        "POST",
        token,
        {
          reviewFixAttempts: fakeFacade({
            revokeAuthority: async () => { calls.push("revoke"); return { status: "rejected", reason: "already_terminal" }; },
            requestCancellation: async () => { calls.push("cancel"); return { status: "accepted" }; },
          }),
        },
      );
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body)).toEqual({ error: "already_terminal", status: "rejected" });
      expect(calls).toEqual(["revoke"]);
    });

    it("never requests cancellation when revoking authority finds no such attempt", async () => {
      const token = await login("secret");
      const calls: string[] = [];
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/cancel",
        "POST",
        token,
        {
          reviewFixAttempts: fakeFacade({
            revokeAuthority: async () => { calls.push("revoke"); return { status: "not_found" }; },
            requestCancellation: async () => { calls.push("cancel"); return { status: "accepted" }; },
          }),
        },
      );
      expect(res.statusCode).toBe(404);
      expect(calls).toEqual(["revoke"]);
    });

    it("reports partial cancellation and requires retry if only revocation was durably queued", async () => {
      const token = await login("secret");
      const calls: string[] = [];
      const res = await requestWithDeps("/api/review-fix/attempts/attempt-1/cancel", "POST", token, {
        reviewFixAttempts: fakeFacade({
          revokeAuthority: async () => { calls.push("revoke"); return { status: "unavailable" }; },
          requestCancellation: async () => { calls.push("cancel"); return { status: "accepted" }; },
        }),
      });
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body)).toMatchObject({ status: "partial", authorityRevocation: "durable-accepted", cancellation: "not-requested" });
      expect(calls).toEqual(["revoke"]);
    });

    it("surfaces requestCancellation's durable-acceptance outcome when Restate is unavailable at that step", async () => {
      const token = await login("secret");
      const calls: string[] = [];
      const res = await requestWithDeps(
        "/api/review-fix/attempts/attempt-1/cancel",
        "POST",
        token,
        {
          reviewFixAttempts: fakeFacade({
            revokeAuthority: async () => { calls.push("revoke"); return { status: "accepted" }; },
            requestCancellation: async () => { calls.push("cancel"); return { status: "unavailable" }; },
          }),
        },
      );
      expect(res.statusCode).toBe(202);
      expect(JSON.parse(res.body).status).toBe("durable-accepted");
      expect(calls).toEqual(["revoke", "cancel"]);
    });

    it("reports an unconfirmed cancellation request after authority was revoked", async () => {
      const token = await login("secret");
      const res = await requestWithDeps("/api/review-fix/attempts/attempt-1/cancel", "POST", token, {
        reviewFixAttempts: fakeFacade({
          revokeAuthority: async () => ({ status: "accepted" }),
          requestCancellation: async () => { throw new Error("connection dropped"); },
        }),
      });
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body)).toMatchObject({ status: "partial", authorityRevocation: "accepted", cancellation: "unconfirmed" });
    });
  });
});

describe("GET /api/deployment-status", () => {
  // The page reads this once per poll; every field it renders comes from here, so the
  // route is tested for shape and passthrough rather than for the values themselves.
  async function statusRequest(
    token: string,
    deps: AdminModule.AdminDeps = {},
    configOverrides: Partial<Parameters<typeof admin.handleAdminRequest>[2]> = {},
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const req = new MockRequest("/api/deployment-status", "GET", { authorization: `Bearer ${token}` });
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, { ...adminConfig("secret"), ...configOverrides }, makeFakeRegistry(provider), deps);
    await res.done;
    return { statusCode: res.statusCode, body: res.body ? JSON.parse(res.body) : {} };
  }

  beforeEach(() => {
    availabilityMock.mockReturnValue(null);
  });

  it("rejects an unauthenticated request", async () => {
    const res = await statusRequest("not-a-session");
    expect(res.statusCode).toBe(401);
  });

  it("reports not configured when no starter is injected", async () => {
    // This is the only signal that separates "nothing to deploy" from "this
    // orchestrator cannot deploy itself" — otherwise only the trigger's 501 knows.
    const token = await login("secret");
    const res = await statusRequest(token, {});
    expect(res.statusCode).toBe(200);
    expect(res.body.configured).toBe(false);
  });

  it("reports configured when a starter is injected", async () => {
    const token = await login("secret");
    const res = await statusRequest(token, { selfDeploy: fakeSelfDeploy() });
    expect(res.body.configured).toBe(true);
  });

  it("includes SelfDeploy's status, and null when it is not configured", async () => {
    const token = await login("secret");
    const status = { deploy: null, options: { applyFlyToml: true, buildOnFly: true } };
    const res = await statusRequest(token, { selfDeploy: fakeSelfDeploy({ status: vi.fn(async () => status) }) });
    expect(res.body.selfDeploy).toEqual(status);
    expect((await statusRequest(token, {})).body.selfDeploy).toBeNull();
  });

  it("still answers when the SelfDeploy status call fails", async () => {
    const token = await login("secret");
    const res = await statusRequest(token, { selfDeploy: fakeSelfDeploy({ status: vi.fn(async () => { throw new Error("down"); }) }) });
    expect(res.statusCode).toBe(200);
    expect(res.body.selfDeploy).toBeNull();
  });

  it("reports applyFlyTomlAllowed only while FLY_IMAGE_APP is unset", async () => {
    const token = await login("secret");
    vi.stubEnv("FLY_IMAGE_APP", "");
    expect((await statusRequest(token)).body.applyFlyTomlAllowed).toBe(true);
    vi.stubEnv("FLY_IMAGE_APP", "owned-images");
    expect((await statusRequest(token)).body.applyFlyTomlAllowed).toBe(false);
    vi.unstubAllEnvs();
  });

  it("passes an unresolved availability through as null, never as false", async () => {
    // null is unknown. Collapsing it to false would have the page render "up to date"
    // for an orchestrator that has no idea whether it is behind.
    const token = await login("secret");
    const res = await statusRequest(token);
    expect(res.body.available).toBeNull();
    expect(res.body.runningCommit).toBeNull();
    expect(res.body.headCommit).toBeNull();
    expect(res.body.checkedAt).toBeNull();
  });

  it("passes a derived availability and its commits through unchanged", async () => {
    availabilityMock.mockReturnValue({
      available: true,
      runningCommit: "abc1234",
      headCommit: "def5678",
      checkedAt: 1_700_000_000_000,
      isDowngrade: false,
    });
    const token = await login("secret");
    const res = await statusRequest(token);
    expect(res.body).toMatchObject({
      available: true,
      runningCommit: "abc1234",
      headCommit: "def5678",
      checkedAt: 1_700_000_000_000,
    });
  });

  it("reports whether the head's image can be deployed on the published path, and null on the built path", async () => {
    const running = "4444444444444444444444444444444444444444";
    const head = "5555555555555555555555555555555555555555";
    availabilityMock.mockReturnValue({ available: true, runningCommit: running, headCommit: head, checkedAt: 1_700_000_000_000, isDowngrade: false });
    const token = await login("secret");
    // The poll and the route both resolve config.selfDeployTarget, as production passes it to each.
    const target = { owner: "BuildDownAI", repo: "AI-Implement", branch: "testing", runningCommit: running };
    const deps = { selfDeployTarget: target };
    // No poll has read this head's image yet.
    expect((await statusRequest(token, deps)).body.imageReadiness).toBe("unchecked");
    // The poll's read, through the same module the route reads it from.
    const deployAvailability = await import("../deploy-availability.js");
    await deployAvailability.availableHeadDeployable({
      availability: { available: true, runningCommit: running, headCommit: head, checkedAt: 1_700_000_000_000, isDowngrade: false },
      target,
      kgSourceRepo: null,
      imageApp: undefined,
      reads: { published: async () => false, readable: async () => true },
    });
    expect((await statusRequest(token, deps)).body.imageReadiness).toBe("not-published");
    // A watched source moved since then is a head the poll has not read.
    expect((await statusRequest(token, { selfDeployTarget: { ...target, repo: "AI-Implement-mirror" } })).body.imageReadiness).toBe("unchecked");
    // A KG orchestrator builds its own image, so nothing is published to wait for.
    expect((await statusRequest(token, {}, { kgSourceRepo: "BuildDownAI/knowledge-graph" })).body.imageReadiness).toBeNull();
  });

  it("reports a control-plane machine's readiness for its Fly image, the one its poll reads", async () => {
    const running = "4444444444444444444444444444444444444444";
    const head = "5555555555555555555555555555555555555555";
    const moved = { available: true, runningCommit: running, headCommit: head, checkedAt: 1_700_000_000_000, isDowngrade: false };
    availabilityMock.mockReturnValue(moved);
    const target = { owner: "BuildDownAI", repo: "AI-Implement", branch: "testing", runningCommit: running };
    const deployAvailability = await import("../deploy-availability.js");
    await deployAvailability.availableHeadDeployable({
      availability: moved, target, kgSourceRepo: null, imageApp: "owned-images",
      reads: { published: async () => true, readable: async () => false },
    });
    const token = await login("secret");
    vi.stubEnv("FLY_IMAGE_APP", "owned-images");
    try {
      expect((await statusRequest(token, { selfDeployTarget: target })).body.imageReadiness).toBe("ready");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports no image readiness when buildOnFly is on, because no published image is needed", async () => {
    const running = "4444444444444444444444444444444444444444";
    const head = "5555555555555555555555555555555555555555";
    const moved = { available: true, runningCommit: running, headCommit: head, checkedAt: 1_700_000_000_000, isDowngrade: false };
    availabilityMock.mockReturnValue(moved);
    const target = { owner: "BuildDownAI", repo: "AI-Implement", branch: "testing", runningCommit: running };
    // The poll read the head's image and found it not published, which the route reports with the option off.
    await (await import("../deploy-availability.js")).availableHeadDeployable({
      availability: moved, target, kgSourceRepo: null, imageApp: undefined,
      reads: { published: async () => false, readable: async () => true },
    });
    const token = await login("secret");
    const off = fakeSelfDeploy({ status: vi.fn(async () => ({ deploy: null, options: { applyFlyToml: false, buildOnFly: false } })) });
    expect((await statusRequest(token, { selfDeploy: off, selfDeployTarget: target })).body.imageReadiness).toBe("not-published");
    const on = fakeSelfDeploy({ status: vi.fn(async () => ({ deploy: null, options: { applyFlyToml: false, buildOnFly: true } })) });
    expect((await statusRequest(token, { selfDeploy: on, selfDeployTarget: target })).body.imageReadiness).toBeNull();
  });

  it("keeps a resolved false distinct from unknown", async () => {
    availabilityMock.mockReturnValue({
      available: false,
      runningCommit: "abc1234",
      headCommit: "abc1234",
      checkedAt: 1,
      isDowngrade: false,
    });
    const token = await login("secret");
    const res = await statusRequest(token);
    expect(res.body.available).toBe(false);
  });

  it("names the watched repo and branch from the injected target", async () => {
    const token = await login("secret");
    const res = await statusRequest(token, {
      selfDeployTarget: { owner: "BuildDownAI", repo: "AI-Implement", branch: "testing", runningCommit: "abc1234" },
    });
    expect(res.body.repo).toBe("BuildDownAI/AI-Implement");
    expect(res.body.branch).toBe("testing");
  });

  it("reports no target when the image carries no build stamps", async () => {
    const token = await login("secret");
    const res = await statusRequest(token, {});
    expect(res.body.repo).toBeNull();
    expect(res.body.branch).toBeNull();
  });

  it("reports nothing held and nothing executing on an idle orchestrator", async () => {
    const token = await login("secret");
    const res = await statusRequest(token);
    expect(res.body.held).toBe(false);
    expect(res.body.inFlight).toEqual([]);
  });

  it("reports the hold and what is still executing", async () => {
    // Held with work executing is the draining state the page names, and the counts
    // come from the same inventory the deploy itself waits on.
    modules.deployHold.setDeployHold();
    const { id } = queue.enqueueWorkflowSync("ENG");
    queue.updateWorkflowSyncStatus(id, "running");

    const token = await login("secret");
    const res = await statusRequest(token);
    expect(res.body.held).toBe(true);
    expect(res.body.inFlight).toEqual([{ kind: "workflow-sync", count: 1 }]);
  });

  it("reports no start time when nothing is being deployed", async () => {
    const token = await login("secret");
    const res = await statusRequest(token);
    expect(res.body.deployStartedAt).toBeNull();
  });

  it("reports when the current deploy started, so the page can show elapsed time", async () => {
    // An eight-minute build with no moving number is indistinguishable from a hang.
    // The clock belongs to the hold, so it arrives on the same read as `held`.
    const before = Date.now();
    modules.deployHold.setDeployHold();

    const token = await login("secret");
    const res = await statusRequest(token);
    expect(res.body.held).toBe(true);
    expect(res.body.deployStartedAt as number).toBeGreaterThanOrEqual(before);
    expect(res.body.deployStartedAt as number).toBeLessThanOrEqual(Date.now());
  });

  it("reports whether a notification webhook exists, so the toggle can explain itself", async () => {
    // Without this the page cannot tell an enabled announcement from an inert one, and
    // would show "no webhook configured" forever regardless of the truth.
    const token = await login("secret");
    const withHook = { ...adminConfig("secret"), notifyWebhookUrl: "https://hook.example.com" };

    const req = new MockRequest("/api/deployment-status", "GET", { authorization: `Bearer ${token}` });
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, withHook, makeFakeRegistry(provider), {});
    await res.done;
    expect(JSON.parse(res.body).notifyConfigured).toBe(true);

    expect((await statusRequest(token)).body.notifyConfigured).toBe(false);
  });

  it("reports the last acted commit, so the page knows what automatic deploying already handled", async () => {
    const token = await login("secret");

    expect((await statusRequest(token)).body.lastActedCommit).toBeNull();
    modules.deployPolicy.setLastActedCommit("def5678");
    expect((await statusRequest(token)).body.lastActedCommit).toBe("def5678");
  });

  it("reports the last deploy outcome, so the page can render deployed-ok and build-failed cards", async () => {
    const token = await login("secret");

    expect((await statusRequest(token)).body.lastDeployOutcome).toBeNull();
    modules.deployNotify.recordDeployOutcome({ kind: "deployed-ok", commit: "abc1234", timestamp: 1_700_000_000_000 });
    const body = (await statusRequest(token)).body;
    expect(body.lastDeployOutcome).toMatchObject({ kind: "deployed-ok", commit: "abc1234", timestamp: 1_700_000_000_000 });
  });
});

describe("POST /api/deploy-policy", () => {
  async function policyRequest(token: string, body: unknown, deps: AdminModule.AdminDeps = {}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const req = new MockRequest("/api/deploy-policy", "POST", { authorization: `Bearer ${token}` }, JSON.stringify(body));
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), deps);
    await res.done;
    return { statusCode: res.statusCode, body: res.body ? JSON.parse(res.body) : {} };
  }

  it("rejects an unauthenticated request", async () => {
    const res = await policyRequest("not-a-session", { autoDeploy: true });
    expect(res.statusCode).toBe(401);
  });

  it("rejects a non-boolean rather than coercing it", async () => {
    // "false" is a truthy string. Coercing would enable unattended deploying because
    // a caller sent the wrong type, which is not a small bug.
    const token = await login("secret");
    const res = await policyRequest(token, { autoDeploy: "false" });
    expect(res.statusCode).toBe(400);
  });

  it("stores applyFlyToml in SelfDeploy state, not in SQLite", async () => {
    const token = await login("secret");
    const selfDeploy = fakeSelfDeploy();
    const res = await policyRequest(token, { applyFlyToml: true }, { selfDeploy });
    expect(res.statusCode).toBe(200);
    expect(selfDeploy.setOptions).toHaveBeenCalledWith({ applyFlyToml: true });
  });

  it("answers 409 apply-fly-toml-refused when SelfDeploy refuses, leaving the rest of the policy alone", async () => {
    const token = await login("secret");
    const selfDeploy = fakeSelfDeploy({ setOptions: vi.fn(async () => ({ ok: false as const, reason: "apply-fly-toml-refused" as const })) });
    const res = await policyRequest(token, { applyFlyToml: true, autoDeploy: true }, { selfDeploy });
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: "apply-fly-toml-refused" });
    expect(modules.deployPolicy.getDeployPolicy().autoDeploy).toBe(false);
  });

  it("rejects a non-boolean applyFlyToml", async () => {
    const token = await login("secret");
    const selfDeploy = fakeSelfDeploy();
    expect((await policyRequest(token, { applyFlyToml: "true" }, { selfDeploy })).statusCode).toBe(400);
    expect(selfDeploy.setOptions).not.toHaveBeenCalled();
  });

  it("stores buildOnFly in SelfDeploy state, sending only the field the caller gave", async () => {
    const token = await login("secret");
    // The object keeps the stored value of a field the caller left out, so a save of one option must not reset the other.
    const stored = { applyFlyToml: true, buildOnFly: false };
    const selfDeploy = fakeSelfDeploy({
      status: vi.fn(async () => ({ deploy: null, options: { ...stored } })),
      setOptions: vi.fn(async (options) => { Object.assign(stored, options); return { ok: true as const, options: { ...stored } }; }),
    });
    const res = await policyRequest(token, { buildOnFly: true }, { selfDeploy });
    expect(res.statusCode).toBe(200);
    expect(selfDeploy.setOptions).toHaveBeenCalledWith({ buildOnFly: true });
    expect(stored).toEqual({ applyFlyToml: true, buildOnFly: true });
  });

  it("rejects a non-boolean buildOnFly", async () => {
    const token = await login("secret");
    const selfDeploy = fakeSelfDeploy();
    expect((await policyRequest(token, { buildOnFly: "true" }, { selfDeploy })).statusCode).toBe(400);
    expect(selfDeploy.setOptions).not.toHaveBeenCalled();
  });

  it("accepts buildOnFly on a control-plane machine, where applyFlyToml is refused", async () => {
    const token = await login("secret");
    vi.stubEnv("FLY_IMAGE_APP", "owned-images");
    try {
      const selfDeploy = fakeSelfDeploy();
      const res = await policyRequest(token, { buildOnFly: true }, { selfDeploy });
      expect(res.statusCode).toBe(200);
      expect(selfDeploy.setOptions).toHaveBeenCalledWith({ buildOnFly: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns the full policy so the page renders the server's view", async () => {
    // The two flags interact — autoDeploy being on makes notifyAvailable inert — so an
    // optimistic client-side update can disagree with what the server actually stored.
    const token = await login("secret");
    const res = await policyRequest(token, { autoDeploy: true });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ autoDeploy: true, notifyAvailable: true });
  });

  it("leaves the unnamed flag untouched", async () => {
    const token = await login("secret");
    await policyRequest(token, { notifyAvailable: false });
    const res = await policyRequest(token, { autoDeploy: true });
    expect(res.body).toMatchObject({ autoDeploy: true, notifyAvailable: false });
  });

  it("surfaces the policy on the deployment-status read the page already makes", async () => {
    const token = await login("secret");
    await policyRequest(token, { autoDeploy: true });

    const req = new MockRequest("/api/deployment-status", "GET", { authorization: `Bearer ${token}` });
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), {});
    await res.done;
    expect(JSON.parse(res.body)).toMatchObject({ autoDeploy: true, notifyAvailable: true });
  });
});

describe("/api/retention", () => {
  async function retentionRequest(
    token: string,
    method: "GET" | "POST",
    body: unknown,
    apply = vi.fn(async (_days: number) => ({ applied: ["vol_1"], skipped: "" })),
  ): Promise<{ statusCode: number; body: Record<string, unknown>; apply: typeof apply }> {
    const { retention } = modules;
    const deps: Parameters<typeof admin.handleAdminRequest>[4] = {
      retention: {
        getRestateDays: retention.getRestateRetentionDays,
        setRestateDays: retention.setRestateRetentionDays,
        getVolumeDays: retention.getVolumeSnapshotRetentionDays,
        setVolumeDays: retention.setVolumeSnapshotRetentionDays,
        applyVolume: apply,
        default: retention.RESTATE_RETENTION_DAYS_DEFAULT,
        min: retention.RESTATE_RETENTION_DAYS_MIN,
        max: retention.RESTATE_RETENTION_DAYS_MAX,
      },
    };
    const req = new MockRequest("/api/retention", method, { authorization: `Bearer ${token}` }, body === undefined ? undefined : JSON.stringify(body));
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), deps);
    await res.done;
    return { statusCode: res.statusCode, body: res.body ? JSON.parse(res.body) : {}, apply };
  }

  it("answers 501 on GET and POST when retention is not configured", async () => {
    const token = await login("secret");
    for (const method of ["GET", "POST"] as const) {
      const req = new MockRequest("/api/retention", method, { authorization: `Bearer ${token}` }, method === "POST" ? JSON.stringify({ restate: 10 }) : undefined);
      const res = new MockResponse();
      admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), {});
      await res.done;
      expect(res.statusCode).toBe(501);
    }
  });

  it("rejects an unauthenticated request", async () => {
    expect((await retentionRequest("not-a-session", "POST", { restate: 10 })).statusCode).toBe(401);
  });

  it("refuses a non-admin session as /api/deploy-policy does", async () => {
    const user = adminSession.createSession({ email: "reader@eudoxus.ai", sub: "google|reader", provider: "google", name: "Reader" });
    const policy = new MockRequest("/api/deploy-policy", "POST", { authorization: `Bearer ${user}` }, JSON.stringify({ autoDeploy: true }));
    const policyRes = new MockResponse();
    admin.handleAdminRequest(policy as never, policyRes as never, adminConfig("secret"), makeFakeRegistry(provider), {});
    await policyRes.done;

    const res = await retentionRequest(user, "POST", { volume: 20 });
    expect(res.statusCode).toBe(policyRes.statusCode);
    expect(res.statusCode).toBe(403);
    expect(res.apply).not.toHaveBeenCalled();
  });

  it("answers the fresh-database shape on GET", async () => {
    const token = await login("secret");
    const res = await retentionRequest(token, "GET", undefined);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      restate: { days: 14, appliesAt: "next deploy or restart" },
      volume: { days: 14, lastApplied: null },
      default: 14,
      min: 1,
      max: 60,
    });
  });

  it("answers 400 naming restate_retention_days for 61 and stores nothing", async () => {
    const token = await login("secret");
    const { retention } = modules;
    const res = await retentionRequest(token, "POST", { restate: 61 });
    expect(res.statusCode).toBe(400);
    expect(String(res.body.error)).toContain("restate_retention_days");
    expect(retention.getRestateRetentionDays()).toBe(14);
  });

  it("stores neither value when one of two is bad, and rejects non-integers", async () => {
    const token = await login("secret");
    const { retention } = modules;
    const mixed = await retentionRequest(token, "POST", { restate: 10, volume: 99 });
    expect(mixed.statusCode).toBe(400);
    expect(String(mixed.body.error)).toContain("volume_snapshot_retention_days");
    expect(retention.getRestateRetentionDays()).toBe(14);
    expect(mixed.apply).not.toHaveBeenCalled();
    expect((await retentionRequest(token, "POST", { restate: "10" })).statusCode).toBe(400);
    expect((await retentionRequest(token, "POST", { volume: 2.5 })).statusCode).toBe(400);
  });

  it("stores volume, applies it once, and reports lastApplied", async () => {
    const token = await login("secret");
    const { retention } = modules;
    const res = await retentionRequest(token, "POST", { volume: 20 });
    expect(res.statusCode).toBe(200);
    expect(retention.getVolumeSnapshotRetentionDays()).toBe(20);
    expect(res.apply).toHaveBeenCalledTimes(1);
    expect(res.apply).toHaveBeenCalledWith(20);
    const volume = res.body.volume as { days: number; lastApplied: { at: number; applied: string[]; skipped: string } };
    expect(volume.days).toBe(20);
    expect(volume.lastApplied).toMatchObject({ applied: ["vol_1"], skipped: "" });
    expect(typeof volume.lastApplied.at).toBe("number");
  });

  it("stores restate without applying the volume", async () => {
    const token = await login("secret");
    const { retention } = modules;
    const res = await retentionRequest(token, "POST", { restate: 10 });
    expect(res.statusCode).toBe(200);
    expect(retention.getRestateRetentionDays()).toBe(10);
    expect(res.apply).toHaveBeenCalledTimes(0);
  });
});

describe("per-page grants", () => {
  /** Admitted by the domain seed, so a `user` rather than an admin. */
  function userSession(): string {
    return adminSession.createSession({
      email: "reader@eudoxus.ai",
      sub: "google|reader",
      provider: "google",
      name: "Reader",
    });
  }

  /** Admitted by OAUTH_ALLOWED_EMAILS, so an admin. */
  function adminSsoSession(): string {
    return adminSession.createSession({
      email: "ada@eudoxus.ai",
      sub: "google|ada",
      provider: "google",
      name: "Ada",
    });
  }

  describe("enforcement at the gate", () => {
    it("admits a user to the default pages while nothing is granted, and still refuses a page outside them", async () => {
      const token = userSession();
      expect((await request("/api/dedup", "GET", "secret", undefined, token)).statusCode).toBe(200);
      expect((await request("/api/setup-checks", "GET", "secret", undefined, token)).statusCode).toBe(403);
    });

    it("admits a user to a granted page's own path", async () => {
      accessGrants.savePageGrants(["audit"], "ada@eudoxus.ai");
      const res = await request("/api/dedup", "GET", "secret", undefined, userSession());
      expect(res.statusCode).toBe(200);
    });

    it("does not carry a grant to another page's path", async () => {
      accessGrants.savePageGrants(["audit"], "ada@eudoxus.ai");
      const res = await request("/api/pulls", "GET", "secret", undefined, userSession());
      expect(res.statusCode).toBe(403);
    });

    // The element-level markers are cosmetic; this is what actually stops the action.
    it("keeps a granted page read-only — its destructive sub-path stays admin-only", async () => {
      accessGrants.savePageGrants(["audit"], "ada@eudoxus.ai");
      const token = userSession();
      expect((await request("/api/dedup", "GET", "secret", undefined, token)).statusCode).toBe(200);
      expect((await request("/api/dedup/AII-1", "DELETE", "secret", undefined, token)).statusCode).toBe(403);
    });

    // Why the Pipelines row click is withheld from users: the drawer it opens reads both of these,
    // and neither is grantable — the steps route is parameterized, and the mapping payload carries
    // the runner environment values that make Overview ungrantable in the first place.
    it("does not reach the job drawer's endpoints with Pipelines granted", async () => {
      accessGrants.savePageGrants(["jobs"], "ada@eudoxus.ai");
      const token = userSession();
      expect((await request("/api/log", "GET", "secret", undefined, token)).statusCode).toBe(200);
      expect((await request("/api/jobs/1/steps", "GET", "secret", undefined, token)).statusCode).toBe(403);
      expect((await request("/api/mappings", "GET", "secret", undefined, token)).statusCode).toBe(403);
    });

    // The machine-logs route is parameterized and intentionally absent from PAGE_ROUTES;
    // a jobs-granted user can read the Pipelines table but cannot proxy machine logs.
    it("refuses the machine-logs route to a jobs-granted user", async () => {
      accessGrants.savePageGrants(["jobs"], "ada@eudoxus.ai");
      const res = await request("/api/sessions/machine-abc/logs", "GET", "secret", undefined, userSession());
      expect(res.statusCode).toBe(403);
    });

    // A grant is matched on the path alone, so a query string must not defeat it.
    it("matches the path with its query string stripped", async () => {
      accessGrants.savePageGrants(["jobs"], "ada@eudoxus.ai");
      const res = await request("/api/log?since=1", "GET", "secret", undefined, userSession());
      expect(res.statusCode).toBe(200);
    });

    it("lets a reports-granted user read /api/log for the attribution card", async () => {
      accessGrants.savePageGrants(["reports"], "ada@eudoxus.ai");
      const res = await request("/api/log?since=1", "GET", "secret", undefined, userSession());
      expect(res.statusCode).toBe(200);
    });

    it("leaves an admin unaffected by what is granted", async () => {
      accessGrants.savePageGrants([], "ada@eudoxus.ai");
      const res = await request("/api/mappings", "GET", "secret", undefined, adminSsoSession());
      expect(res.statusCode).toBe(200);
    });

    it("reports a user's granted pages on the session probe", async () => {
      accessGrants.savePageGrants(["audit", "reports"], "ada@eudoxus.ai");
      const res = await request("/api/session-identity", "GET", "secret", undefined, userSession());
      expect(JSON.parse(res.body)).toMatchObject({ role: "user", grantedPages: ["audit", "reports"] });
    });
  });

  // The Pipelines page is in the default grant set, so GET /api/log reaches every `user`.
  // Two fields leave the answer: the runner nonce for every caller, and the cost without Reports.
  describe("the log route's answer", () => {
    const COST = 1.25;
    const NONCE = "nonce-live-runner-credential";

    /** Appends a job with a machine nonce and an attribution row that carries a cost. */
    function seedJobWithCostAndNonce(issueId: string): void {
      const dispatchId = `disp-${issueId}`;
      log.appendLog({ issueId, issueIdentifier: issueId, repo: "org/repo", dispatchId, machineNonce: NONCE });
      dedup.getDb().prepare(
        `INSERT INTO model_invocation_attribution
           (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, snapshot_id, status, started_at, usage_json)
         VALUES (?, ?, 'implementation', 'profile-1', 1, 'claude', 'anthropic', 'claude-sonnet-4', 'anthropic-api-key', 'snap-1', 'succeeded', ?, ?)`,
      ).run(`inv-${issueId}`, dispatchId, Date.now(), JSON.stringify({
        availability: "complete", tokensIn: 100, tokensOut: 20, costUsd: COST, costStatus: "reported", outcome: "success", limit: null,
      }));
    }

    function costOf(body: string): number | null {
      const rows = JSON.parse(body) as Array<{ attribution: { usage: { costUsd: number | null } } | null }>;
      expect(rows).toHaveLength(1);
      return rows[0].attribution!.usage.costUsd;
    }

    it("omits the machine nonce from every row, for a default user and for an admin", async () => {
      seedJobWithCostAndNonce("LNR-NONCE");
      for (const token of [userSession(), adminSsoSession()]) {
        const res = await request("/api/log", "GET", "secret", undefined, token);
        expect(res.statusCode).toBe(200);
        const rows = JSON.parse(res.body) as Array<Record<string, unknown>>;
        expect(rows).toHaveLength(1);
        expect(rows[0].issueId).toBe("LNR-NONCE");
        expect(rows[0]).not.toHaveProperty("machineNonce");
        // Not merely renamed: the credential value never reaches the body.
        expect(res.body).not.toContain(NONCE);
      }
      // The route answers with copies: the rows listLog returns still carry the nonce for
      // launch and recovery, so narrowing the answer must not mutate them.
      expect(log.listLog()[0].machineNonce).toBe(NONCE);
    });

    it("hides the cost from a default user, and sends it to an admin and to a user granted reports", async () => {
      seedJobWithCostAndNonce("LNR-COST");

      const userRes = await request("/api/log", "GET", "secret", undefined, userSession());
      expect(userRes.statusCode).toBe(200);
      expect(costOf(userRes.body)).toBeNull();

      const adminRes = await request("/api/log", "GET", "secret", undefined, adminSsoSession());
      expect(costOf(adminRes.body)).toBe(COST);

      accessGrants.savePageGrants(["reports"], "ada@eudoxus.ai");
      const reportsRes = await request("/api/log", "GET", "secret", undefined, userSession());
      expect(costOf(reportsRes.body)).toBe(COST);
    });
  });

  describe("removed journal route", () => {
    it("answers 404 for an admin session", async () => {
      const res = await request("/api/restate/journal?id=inv_1", "GET", "secret", undefined, adminSsoSession());
      expect(res.statusCode).toBe(404);
    });
  });

  describe("the grants endpoints", () => {
    it("returns what is granted alongside everything grantable", async () => {
      accessGrants.savePageGrants(["issues"], "ada@eudoxus.ai");
      const res = await request("/api/access-grants", "GET", "secret", undefined, adminSsoSession());
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.granted).toEqual(["issues"]);
      // Grantability comes from the route table, so Access itself can never appear here.
      expect(body.grantable).toContain("issues");
      expect(body.grantable).not.toContain("access");
    });

    it("reports the default source before a save and the stored source after one", async () => {
      const token = adminSsoSession();
      const before = JSON.parse((await request("/api/access-grants", "GET", "secret", undefined, token)).body);
      expect(before.source).toBe("default");
      expect(before.granted).toEqual(accessGrants.DEFAULT_GRANTED_PAGES);
      const saved = await request("/api/access-grants", "POST", "secret", { pages: [] }, token);
      expect(saved.statusCode).toBe(200);
      expect(JSON.parse(saved.body).source).toBe("stored");
      const after = JSON.parse((await request("/api/access-grants", "GET", "secret", undefined, token)).body);
      expect(after.source).toBe("stored");
      expect(after.granted).toEqual([]);
    });

    it("lists no Journal page and still saves a grant while a stale journal row is stored", async () => {
      dedup.getDb().prepare("INSERT INTO access_page_grants (page, granted_at, granted_by) VALUES ('journal', 'now', 'ada@eudoxus.ai')").run();
      const token = adminSsoSession();
      const got = JSON.parse((await request("/api/access-grants", "GET", "secret", undefined, token)).body);
      expect(got.grantable).not.toContain("journal");
      // The access page drops non-grantable keys from its draft, so this is what it posts.
      const pages = got.granted.filter((k: string) => got.grantable.includes(k));
      const res = await request("/api/access-grants", "POST", "secret", { pages: [...pages, "issues"] }, token);
      expect(res.statusCode).toBe(200);
    });

    it("stores a grant an admin saves", async () => {
      const token = adminSsoSession();
      const res = await request("/api/access-grants", "POST", "secret", { pages: ["issues", "pulls"] }, token);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).granted).toEqual(["issues", "pulls"]);
      expect(accessGrants.listGrantedPages()).toEqual(["issues", "pulls"]);
    });

    it("refuses a page key that is not grantable, and stores nothing", async () => {
      const res = await request("/api/access-grants", "POST", "secret", { pages: ["issues", "settings"] }, adminSsoSession());
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toMatch(/not grantable: settings/);
      expect(accessGrants.listPageGrants()).toEqual([]);
    });

    it("refuses a body that is not a list of page keys", async () => {
      const res = await request("/api/access-grants", "POST", "secret", { pages: "issues" }, adminSsoSession());
      expect(res.statusCode).toBe(400);
    });

    // The deprecated path must gain no capability, and a grant needs an actor to attribute it to.
    it("closes both directions to an access-code session", async () => {
      const token = await login("secret");
      expect((await request("/api/access-grants", "GET", "secret", undefined, token)).statusCode).toBe(403);
      expect((await request("/api/access-grants", "POST", "secret", { pages: [] }, token)).statusCode).toBe(403);
    });

    it("is unreachable by a user, since Access is not itself grantable", async () => {
      accessGrants.savePageGrants(["issues"], "ada@eudoxus.ai");
      const res = await request("/api/access-grants", "GET", "secret", undefined, userSession());
      expect(res.statusCode).toBe(403);
    });
  });

  describe("the setup-check routes (AII-1538, AII-1541)", () => {
    const RUN: SetupCheckRun = {
      checkedAt: 7,
      results: [{ id: "restate", title: "Restate engine", group: "orchestrator", tier: "core", onAdminPath: true, state: "fail", detail: "The sidecar is exited", fix: "Read the [restate] lines" }],
    };
    const PROGRESS: SetupCheckProgress = { startedAt: 5, total: 2, finished: RUN.results, running: [{ id: "admin.path", title: "Admin path", group: "orchestrator" }] };
    const ok = <T>(value: T) => vi.fn(async () => ({ status: "ok" as const, value }));
    const started = () => ok({ invocationId: "inv_1" });

    it("answers an admin the stored run with every field and no run in progress, and a null run before the first", async () => {
      expect(JSON.parse((await requestWithDeps("/api/setup-checks", "GET", adminSsoSession(), { readSetupChecks: ok(RUN) })).body)).toEqual({ run: RUN, progress: null, groups: SETUP_CHECK_GROUP_LABELS });
      const before = await requestWithDeps("/api/setup-checks", "GET", adminSsoSession(), { readSetupChecks: ok(null) });
      expect(before.statusCode).toBe(200);
      expect(JSON.parse(before.body)).toEqual({ run: null, progress: null, groups: SETUP_CHECK_GROUP_LABELS });
    });

    it("answers the run in progress beside the last finished run", async () => {
      const res = await requestWithDeps("/api/setup-checks", "GET", adminSsoSession(), { readSetupChecks: ok(RUN), setupCheckProgress: () => PROGRESS });
      expect(JSON.parse(res.body)).toEqual({ run: RUN, progress: PROGRESS, groups: SETUP_CHECK_GROUP_LABELS });
    });

    it("starts one run for an admin and answers 202 without waiting for it", async () => {
      const start = started();
      const res = await requestWithDeps("/api/setup-checks/run", "POST", adminSsoSession(), { startSetupChecks: start });
      expect(res.statusCode).toBe(202);
      expect(JSON.parse(res.body)).toEqual({ invocationId: "inv_1" });
      expect(start).toHaveBeenCalledTimes(1);
    });

    it("refuses a second run while one is in progress, naming when it started", async () => {
      const busy = vi.fn(async () => ({ status: "busy" as const, startedAt: 5 }));
      const res = await requestWithDeps("/api/setup-checks/run", "POST", adminSsoSession(), { startSetupChecks: busy });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body)).toEqual({ error: "run-in-progress", startedAt: 5 });
    });

    it("refuses both routes to a user with no grant, and never calls the object", async () => {
      const read = ok(RUN);
      const start = started();
      expect((await requestWithDeps("/api/setup-checks", "GET", userSession(), { readSetupChecks: read })).statusCode).toBe(403);
      expect((await requestWithDeps("/api/setup-checks/run", "POST", userSession(), { startSetupChecks: start })).statusCode).toBe(403);
      expect(read).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    });

    it("answers a user granted the Setup page the stored run, detail and fix included (ADR 047)", async () => {
      accessGrants.savePageGrants(["setup"], "ada@eudoxus.ai");
      const res = await requestWithDeps("/api/setup-checks", "GET", userSession(), { readSetupChecks: ok(RUN) });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).run).toEqual(RUN);
    });

    it("refuses a run to a user granted every page, since a grant reaches only a page's GET routes", async () => {
      accessGrants.savePageGrants(Object.keys(accessGrants.PAGE_ROUTES), "ada@eudoxus.ai");
      const start = started();
      expect((await requestWithDeps("/api/setup-checks/run", "POST", userSession(), { startSetupChecks: start })).statusCode).toBe(403);
      expect(start).not.toHaveBeenCalled();
    });

    it.each([
      ["GET", "/api/setup-checks", "readSetupChecks"],
      ["POST", "/api/setup-checks/run", "startSetupChecks"],
    ] as const)("%s %s answers 503 restate-unavailable when Restate could not take the call, or nothing is wired", async (method, url, dep) => {
      const refused = vi.fn(async () => ({ status: "unavailable" as const }));
      const res = await requestWithDeps(url, method, adminSsoSession(), { [dep]: refused });
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body)).toMatchObject({ error: "restate-unavailable" });
      const unwired = await requestWithDeps(url, method, adminSsoSession(), {});
      expect(unwired.statusCode).toBe(503);
    });

    it("names the setup command when the stored run cannot be read, since that command runs every check without Restate", async () => {
      const refused = vi.fn(async () => ({ status: "unavailable" as const }));
      vi.stubEnv("FLY_APP_NAME", "acme-orchestrator");
      try {
        const res = await requestWithDeps("/api/setup-checks", "GET", adminSsoSession(), { readSetupChecks: refused });
        expect(JSON.parse(res.body)).toEqual({ error: "restate-unavailable", setupCommand: setupCommandFor({ FLY_APP_NAME: "acme-orchestrator" }) });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    describe("an unsaved project's checks (AII-1543)", () => {
      const CANDIDATE = { teamKey: "APP", owner: "org", repo: "app", defaultBranch: "main" };

      it("checks the project as its save would store it, and writes no mapping and no sync", async () => {
        const run = vi.fn(async () => RUN);
        const res = await requestWithDeps("/api/setup-checks/candidate", "POST", adminSsoSession(), { runCandidateChecks: run }, CANDIDATE);
        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body)).toEqual({ results: RUN.results, groups: SETUP_CHECK_GROUP_LABELS });
        expect(run).toHaveBeenCalledWith("APP", expect.objectContaining({ owner: "org", repo: "app", defaultBranch: "main", workflowFile: "claude-implement.yml" }));
        expect(config.getMappings()).not.toHaveProperty("APP");
        expect(queue.getWorkflowSyncByTeam("APP")).toBeNull();
      });

      it("answers the 400 the save answers for the same body, before any check runs", async () => {
        const refused = { ...CANDIDATE, maxInProgressAiIssues: 0 };
        const run = vi.fn(async () => RUN);
        const candidate = await requestWithDeps("/api/setup-checks/candidate", "POST", adminSsoSession(), { runCandidateChecks: run }, refused);
        const save = await requestWithDeps("/api/mappings", "POST", adminSsoSession(), {}, refused);
        expect(candidate.statusCode).toBe(400);
        expect([candidate.statusCode, JSON.parse(candidate.body)]).toEqual([save.statusCode, JSON.parse(save.body)]);
        expect(run).not.toHaveBeenCalled();
      });

      it("answers 400 for a body that is not JSON, and 503 when nothing is wired", async () => {
        const req = new MockRequest("/api/setup-checks/candidate", "POST", { authorization: `Bearer ${adminSsoSession()}` }, "{not json");
        const res = new MockResponse();
        admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), { runCandidateChecks: vi.fn() });
        await res.done;
        expect(res.statusCode).toBe(400);
        expect((await requestWithDeps("/api/setup-checks/candidate", "POST", adminSsoSession(), {}, CANDIDATE)).statusCode).toBe(503);
      });

      it("answers 500 with a fixed error when the run throws, never the error's own text", async () => {
        const run = vi.fn(async () => { throw new Error("a secret-bearing detail"); });
        const res = await requestWithDeps("/api/setup-checks/candidate", "POST", adminSsoSession(), { runCandidateChecks: run }, CANDIDATE);
        expect(res.statusCode).toBe(500);
        expect(JSON.parse(res.body)).toEqual({ error: "setup-checks-failed" });
      });
    });

    describe("validating a project before its save (AII-1543)", () => {
      const BODY = { teamKey: "APP", owner: "org", repo: "app", defaultBranch: "main" };
      const JIRA = { kind: "jira", jql: "project = APP", repoFieldValue: "app" };

      it("accepts what a save accepts, and writes no mapping and no sync", async () => {
        const res = await requestWithDeps("/api/mappings/validate", "POST", adminSsoSession(), {}, BODY);
        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body)).toEqual({ valid: true });
        expect(config.getMappings()).not.toHaveProperty("APP");
        expect(queue.getWorkflowSyncByTeam("APP")).toBeNull();
      });

      it("answers exactly the 400 a save answers for the same body", async () => {
        const refused = { ...BODY, branchPrefix: "bad prefix" };
        const validate = await requestWithDeps("/api/mappings/validate", "POST", adminSsoSession(), {}, refused);
        const save = await requestWithDeps("/api/mappings", "POST", adminSsoSession(), {}, refused);
        expect(validate.statusCode).toBe(400);
        expect([validate.statusCode, JSON.parse(validate.body)]).toEqual([save.statusCode, JSON.parse(save.body)]);
      });

      // Each body is wrapped, since it.each spreads an array into the test's arguments.
      it.each([["hello"], [42], [[]], [null]])("answers that %j is not a project, as the save and the unsaved project's checks do", async (body) => {
        for (const path of ["/api/mappings/validate", "/api/mappings", "/api/setup-checks/candidate"]) {
          const res = await requestWithDeps(path, "POST", adminSsoSession(), { runCandidateChecks: vi.fn(async () => RUN) }, body);
          expect([path, res.statusCode, JSON.parse(res.body)]).toEqual([path, 400, { error: "Invalid request body" }]);
        }
      });

      // A form shows a refusal beside the field it names, so each refusal names the body field the operator changes to clear it.
      it.each([
        [{ teamKey: "" }, "teamKey"],
        [{ owner: "" }, "owner"],
        [{ repo: "" }, "repo"],
        [{ defaultBranch: " " }, "defaultBranch"],
        [{ maxInProgressAiIssues: 0 }, "maxInProgressAiIssues"],
        [{ executionMode: "elsewhere" }, "executionMode"],
        [{ sessionMode: "elsewhere" }, "sessionMode"],
        [{ machineCpus: 0 }, "machineCpus"],
        [{ machineMemoryMb: 128 }, "machineMemoryMb"],
        [{ workflowFile: "dir/claude-implement.yml" }, "workflowFile"],
        [{ planningWorkflowFile: "claude-implement.yml" }, "planningWorkflowFile"],
        [{ extraEnv: [] }, "extraEnv"],
        [{ provider: "elsewhere" }, "provider"],
        [{ provider: "bedrock" }, "awsRegion"],
        [{ provider: "bedrock", awsRegion: "us-east-1", executionMode: "fly-machines" }, "provider"],
        [{ ticketingProvider: "elsewhere" }, "ticketingProvider"],
        [{ ticketingProvider: "filesystem", ticketingConfig: { kind: "filesystem", directory: "/tmp/tickets" } }, "ticketingProvider"],
        [{ ticketingProvider: "jira", ticketingConfig: { ...JIRA, jql: "" } }, "ticketingConfig.jql"],
        [{ ticketingProvider: "jira", ticketingConfig: { ...JIRA, statusFieldOverride: "customfield 1" } }, "ticketingConfig.statusFieldOverride"],
        [{ maxTurns: 0 }, "maxTurns"],
        [{ maxIterations: 1.5 }, "maxIterations"],
        [{ maxJobMinutes: -1 }, "maxJobMinutes"],
        [{ prDispatchBudget: 0 }, "prDispatchBudget"],
        [{ branchPrefix: "bad prefix" }, "branchPrefix"],
        [{ sensitiveAddPatterns: "**" }, "sensitiveAddPatterns"],
        [{ sensitiveAllowPatterns: "**" }, "sensitiveAllowPatterns"],
        [{ extraEnv: { NAME: 1 } }, "extraEnv"],
        [{ skillsRepo: "not a repository" }, "skillsRepo"],
        [{ referenceRepos: "BuildDownAI/docs" }, "referenceRepos"],
        [{ dependencyTokenScope: "everything" }, "dependencyTokenScope"],
        [{ reviewers: "everyone" }, "reviewers"],
        [{ trustedReviewAuthors: 7 }, "trustedReviewAuthors"],
        [{ reviewProcess: "elsewhere" }, "reviewProcess"],
      ] as [Record<string, unknown>, AdminModule.MappingRefusalField][])("names %j's refusal as %s", async (overrides, field) => {
        const res = await requestWithDeps("/api/mappings/validate", "POST", adminSsoSession(), {}, { ...BODY, ...overrides });
        expectRefusal(res, field);
      });

      // owner/repo is the Repo field value a Jira project saved without one matches, so stray whitespace would match nothing.
      it("stores owner and repo trimmed, and refuses one that is only whitespace", async () => {
        const saved = await requestWithDeps("/api/mappings", "POST", adminSsoSession(), {}, { ...BODY, owner: " org ", repo: "app\n" });
        expect(saved.statusCode).toBe(202);
        expect(config.getMappings().APP).toMatchObject({ owner: "org", repo: "app" });
        for (const [overrides, field] of [[{ owner: "  " }, "owner"], [{ repo: "\t" }, "repo"]] as const) {
          const res = await requestWithDeps("/api/mappings/validate", "POST", adminSsoSession(), {}, { ...BODY, ...overrides });
          expect([res.statusCode, JSON.parse(res.body)]).toEqual([400, { field, error: `${admin.MAPPING_FIELD_LABELS[field]} is required.` }]);
        }
      });

      // The stepper sends no Repo Field Value, and the Edit dialog sends a blank one as "".
      it.each([
        ["without a Repo Field Value", { kind: "jira", jql: "project = APP" }],
        ["with a blank Repo Field Value", { ...JIRA, repoFieldValue: "" }],
      ])("accepts a Jira project %s, checks it as matching its owner/repo, and stores no value", async (_label, ticketingConfig) => {
        const body = { ...BODY, owner: " org ", ticketingProvider: "jira", ticketingConfig };
        const validate = await requestWithDeps("/api/mappings/validate", "POST", adminSsoSession(), {}, body);
        expect([validate.statusCode, JSON.parse(validate.body)]).toEqual([200, { valid: true }]);

        const run = vi.fn(async () => RUN);
        await requestWithDeps("/api/setup-checks/candidate", "POST", adminSsoSession(), { runCandidateChecks: run }, body);
        const [, candidate] = run.mock.calls[0] as unknown as [string, RepoMapping];
        expect(resolveRepoFieldValue(candidate)).toBe("org/app");

        expect((await requestWithDeps("/api/mappings", "POST", adminSsoSession(), {}, body)).statusCode).toBe(202);
        expect(config.getMappings().APP.ticketingConfig).toMatchObject({ kind: "jira", repoFieldValue: null });
        expect(resolveRepoFieldValue(config.getMappings().APP)).toBe("org/app");
      });

      it("names a Filesystem project's malformed key as teamKey, under the local runner mode Filesystem needs", async () => {
        vi.stubEnv("RUNNER_MODE", "local");
        try {
          const body = { ...BODY, teamKey: "bad key", ticketingProvider: "filesystem", ticketingConfig: { kind: "filesystem", directory: "/tmp/tickets" } };
          const res = await requestWithDeps("/api/mappings/validate", "POST", adminSsoSession(), {}, body);
          expect(res.statusCode).toBe(400);
          expectRefusal(res, "teamKey");
        } finally {
          vi.unstubAllEnvs();
        }
      });

      it("refuses a user, and a body that is not JSON", async () => {
        expect((await requestWithDeps("/api/mappings/validate", "POST", userSession(), {}, BODY)).statusCode).toBe(403);
        const req = new MockRequest("/api/mappings/validate", "POST", { authorization: `Bearer ${adminSsoSession()}` }, "{not json");
        const res = new MockResponse();
        admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), {});
        await res.done;
        expect(res.statusCode).toBe(400);
      });
    });

    describe("a saved project's checks (AII-1543)", () => {
      it("runs the project's checks and answers the stored run they merged into", async () => {
        const runProject = ok(RUN);
        const res = await requestWithDeps("/api/setup-checks/project", "POST", adminSsoSession(), { runProjectSetupChecks: runProject }, { project: "ENG" });
        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body)).toEqual({ run: RUN, groups: SETUP_CHECK_GROUP_LABELS });
        expect(runProject).toHaveBeenCalledWith("ENG");
      });

      it("answers 404 when no project has the key", async () => {
        const res = await requestWithDeps("/api/setup-checks/project", "POST", adminSsoSession(), { runProjectSetupChecks: ok(null) }, { project: "GONE" });
        expect(res.statusCode).toBe(404);
        expect(JSON.parse(res.body)).toEqual({ error: "no-such-project" });
      });

      it.each([undefined, {}, { project: "" }, { project: 7 }])("answers 400 for the body %j, and runs nothing", async (body) => {
        const runProject = ok(RUN);
        expect((await requestWithDeps("/api/setup-checks/project", "POST", adminSsoSession(), { runProjectSetupChecks: runProject }, body)).statusCode).toBe(400);
        expect(runProject).not.toHaveBeenCalled();
      });

      it("answers 503 naming the setup command when Restate cannot take the run, or nothing is wired", async () => {
        const refused = vi.fn(async () => ({ status: "unavailable" as const }));
        const res = await requestWithDeps("/api/setup-checks/project", "POST", adminSsoSession(), { runProjectSetupChecks: refused }, { project: "ENG" });
        expect(res.statusCode).toBe(503);
        expect(JSON.parse(res.body)).toEqual({ error: "restate-unavailable", setupCommand: setupCommandFor(process.env) });
        expect((await requestWithDeps("/api/setup-checks/project", "POST", adminSsoSession(), {}, { project: "ENG" })).statusCode).toBe(503);
      });
    });

    it("refuses both project routes to a user granted every page, and runs nothing", async () => {
      accessGrants.savePageGrants(Object.keys(accessGrants.PAGE_ROUTES), "ada@eudoxus.ai");
      const candidate = vi.fn(async () => RUN);
      const project = ok(RUN);
      expect((await requestWithDeps("/api/setup-checks/candidate", "POST", userSession(), { runCandidateChecks: candidate }, { teamKey: "APP", owner: "org", repo: "app", defaultBranch: "main" })).statusCode).toBe(403);
      expect((await requestWithDeps("/api/setup-checks/project", "POST", userSession(), { runProjectSetupChecks: project }, { project: "ENG" })).statusCode).toBe(403);
      expect(candidate).not.toHaveBeenCalled();
      expect(project).not.toHaveBeenCalled();
    });

    // An unhandled rejection would exit Node, so a route whose dependency throws answers instead.
    it.each([
      ["/api/setup-checks", "GET", { readSetupChecks: async () => { throw new Error("boom"); } }, undefined],
      ["/api/setup-checks/run", "POST", { startSetupChecks: async () => { throw new Error("boom"); } }, undefined],
      ["/api/setup-checks/project", "POST", { runProjectSetupChecks: async () => { throw new Error("boom"); } }, { project: "ENG" }],
    ] as const)("%s %s answers 500 when its dependency throws", async (path, method, deps, body) => {
      const res = await requestWithDeps(path, method, adminSsoSession(), deps, body);
      expect([res.statusCode, JSON.parse(res.body)]).toEqual([500, { error: "internal error" }]);
    });

    // Both routes run the save's builder before answering, so a body it cannot read or a database fault must still answer the request.
    describe.each(["/api/mappings/validate", "/api/setup-checks/candidate"])("%s, when the save's builder cannot run", (url) => {
      async function post(body: string, to = url): Promise<MockResponse> {
        const req = new MockRequest(to, "POST", { authorization: `Bearer ${adminSsoSession()}` }, body);
        const res = new MockResponse();
        admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), { runCandidateChecks: vi.fn(async () => RUN) });
        await res.done;
        return res;
      }

      it.each(["null", "{not json"])("answers the body %s as the save does", async (body) => {
        const res = await post(body);
        const save = await post(body, "/api/mappings");
        expect(res.statusCode).toBe(400);
        expect([res.statusCode, JSON.parse(res.body)]).toEqual([save.statusCode, JSON.parse(save.body)]);
      });

      it("answers 500 when the stored mappings cannot be read", async () => {
        dedup.getDb().exec("ALTER TABLE mappings RENAME TO mappings_gone");
        const res = await post(JSON.stringify({ teamKey: "APP", owner: "org", repo: "app", defaultBranch: "main" }));
        expect(res.statusCode).toBe(500);
      });
    });
  });

  it("keeps who granted a page and when across a re-save", async () => {
    accessGrants.savePageGrants(["issues"], "first@eudoxus.ai");
    const originally = accessGrants.listPageGrants()[0];
    accessGrants.savePageGrants(["issues", "pulls"], "second@eudoxus.ai");
    const after = accessGrants.listPageGrants().find((g) => g.page === "issues");
    expect(after).toEqual(originally);
  });
});

describe("GET /api/deploy-refs", () => {
  async function deployRefsRequest(
    repo: string | null,
    token?: string,
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const url = repo == null ? "/api/deploy-refs" : `/api/deploy-refs?repo=${repo}`;
    const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
    const req = new MockRequest(url, "GET", headers);
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider));
    await res.done;
    return { statusCode: res.statusCode, body: res.body ? JSON.parse(res.body) : {} };
  }

  beforeEach(() => {
    mintSourceTokenOrJwtMock.mockReset();
    listRepoBranchesAndTagsMock.mockReset();
    getRepoDefaultBranchMock.mockReset();
  });

  it("returns 401 without an auth token", async () => {
    const res = await deployRefsRequest("owner/repo");
    expect(res.statusCode).toBe(401);
  });

  it("returns 400 when the repo param is missing", async () => {
    const token = await login("secret");
    const res = await deployRefsRequest(null, token);
    expect(res.statusCode).toBe(400);
  });

  it("returns 400 when the repo param has no slash", async () => {
    const token = await login("secret");
    const res = await deployRefsRequest("noslash", token);
    expect(res.statusCode).toBe(400);
  });

  it("returns branches, tags, and defaultBranch via installation token for an installed owner", async () => {
    mintSourceTokenOrJwtMock.mockResolvedValue({ token: "inst-token", authMode: "installation" });
    listRepoBranchesAndTagsMock.mockResolvedValue({ branches: ["main", "dev"], tags: ["v1.0"] });
    getRepoDefaultBranchMock.mockResolvedValue("main");
    const token = await login("secret");
    const res = await deployRefsRequest("owner/repo", token);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ branches: ["main", "dev"], tags: ["v1.0"], defaultBranch: "main" });
    expect(mintSourceTokenOrJwtMock).toHaveBeenCalledWith("test-app-id", "test-private-key", "owner", expect.objectContaining({ permissions: { contents: "read" } }));
  });

  it("returns branches and tags unauthenticated for a public repo outside the installation (public mode)", async () => {
    mintSourceTokenOrJwtMock.mockResolvedValue({ token: null, authMode: "public" });
    listRepoBranchesAndTagsMock.mockResolvedValue({ branches: ["main"], tags: [] });
    getRepoDefaultBranchMock.mockResolvedValue("main");
    const token = await login("secret");
    const res = await deployRefsRequest("foreign-org/public-repo", token);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ branches: ["main"], tags: [] });
    // null token must be forwarded — no App JWT reaches the /repos endpoint.
    expect(listRepoBranchesAndTagsMock).toHaveBeenCalledWith(null, "foreign-org", "public-repo");
  });

  it("returns all branches when the mock returns more than 100 entries", async () => {
    const allBranches = Array.from({ length: 122 }, (_, i) => `branch-${String(i).padStart(3, "0")}`);
    mintSourceTokenOrJwtMock.mockResolvedValue({ token: "inst-token", authMode: "installation" });
    listRepoBranchesAndTagsMock.mockResolvedValue({ branches: allBranches, tags: [] });
    getRepoDefaultBranchMock.mockResolvedValue("main");
    const token = await login("secret");
    const res = await deployRefsRequest("owner/repo", token);
    expect(res.statusCode).toBe(200);
    expect((res.body as { branches: string[] }).branches).toHaveLength(122);
  });

  it("returns defaultBranch: null when repo metadata fetch fails (graceful degradation)", async () => {
    mintSourceTokenOrJwtMock.mockResolvedValue({ token: "inst-token", authMode: "installation" });
    listRepoBranchesAndTagsMock.mockResolvedValue({ branches: ["main"], tags: [] });
    getRepoDefaultBranchMock.mockResolvedValue(null);
    const token = await login("secret");
    const res = await deployRefsRequest("owner/repo", token);
    expect(res.statusCode).toBe(200);
    expect((res.body as { defaultBranch: null }).defaultBranch).toBeNull();
  });

  it("returns 503 with install message when unauthenticated 404 indicates a private repo (public mode)", async () => {
    const { GitHubApiError: GHError } = modules.githubErrors;
    mintSourceTokenOrJwtMock.mockResolvedValue({ token: null, authMode: "public" });
    listRepoBranchesAndTagsMock.mockRejectedValue(new GHError({ status: 404, path: "/repos/foreign-org/private-repo/branches", bodyText: "" }));
    const token = await login("secret");
    const res = await deployRefsRequest("foreign-org/private-repo", token);
    expect(res.statusCode).toBe(503);
    expect((res.body as { error: string }).error).toMatch(/install/i);
  });

  it("returns 503 with install message on 403 regardless of auth mode", async () => {
    const { GitHubApiError: GHError } = modules.githubErrors;
    mintSourceTokenOrJwtMock.mockResolvedValue({ token: "inst-token", authMode: "installation" });
    listRepoBranchesAndTagsMock.mockRejectedValue(new GHError({ status: 403, path: "/repos/owner/repo/branches", bodyText: "Forbidden" }));
    const token = await login("secret");
    const res = await deployRefsRequest("owner/repo", token);
    expect(res.statusCode).toBe(503);
    expect((res.body as { error: string }).error).toMatch(/install/i);
  });

  it("returns generic 503 on 404 in installation mode (not treated as private-repo indicator)", async () => {
    const { GitHubApiError: GHError } = modules.githubErrors;
    mintSourceTokenOrJwtMock.mockResolvedValue({ token: "inst-token", authMode: "installation" });
    listRepoBranchesAndTagsMock.mockRejectedValue(new GHError({ status: 404, path: "/repos/owner/repo/branches", bodyText: "" }));
    const token = await login("secret");
    const res = await deployRefsRequest("owner/repo", token);
    expect(res.statusCode).toBe(503);
    // Generic message — must NOT say "install the GitHub App" (that's the install-specific message).
    expect((res.body as { error: string }).error).not.toMatch(/install the GitHub App/i);
  });
});

// ---------- GET /api/kg/tracker-data (AII-597, AII-1463) ----------

type TrackerPageResult =
  | { ok: true; page: { issues: unknown[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }
  | { ok: false; code: "tracker-unavailable" | "tracker-failed" | "unavailable" };

function trackerOk(
  issues: unknown[],
  pageInfo: { hasNextPage: boolean; endCursor: string | null } = { hasNextPage: false, endCursor: null },
): TrackerPageResult {
  return { ok: true, page: { issues, pageInfo } };
}

describe("GET /api/kg/tracker-data", () => {
  const page = vi.fn();

  async function trackerDataRequest(
    qs: string,
    token?: string,
    deps: Record<string, unknown> = { trackerExport: { page } },
  ): Promise<{ statusCode: number; body: string }> {
    const req = new MockRequest(
      `/api/kg/tracker-data${qs}`,
      "GET",
      token ? { authorization: `Bearer ${token}` } : {},
    );
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider), deps as never);
    await res.done;
    return { statusCode: res.statusCode, body: res.body };
  }

  beforeEach(() => {
    page.mockReset();
  });

  it("returns 401 when unauthenticated", async () => {
    const res = await trackerDataRequest("?team=AII");
    expect(res.statusCode).toBe(401);
  });

  it("returns 403 for a team not present in the mapping set", async () => {
    const token = await login("secret");
    const res = await trackerDataRequest("?team=ZZZ", token);
    expect(res.statusCode).toBe(403);
    expect(page).not.toHaveBeenCalled();
  });

  it("answers 503 unavailable when no tracker client is injected", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "AII", owner: "org", repo: "aii" }, token);
    const single = await trackerDataRequest("?team=AII", token, {});
    const all = await trackerDataRequest("", token, {});
    expect(single.statusCode).toBe(503);
    expect(JSON.parse(single.body)).toEqual({ error: "unavailable" });
    expect(all.statusCode).toBe(503);
  });

  it("returns the flat array of issues for a single-page team — the shape the kg-refresh dev harness's --tracker-data file expects", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "AII", owner: "org", repo: "aii" }, token);
    const issues = [{ id: "1", identifier: "AII-1", title: "Test issue", createdAt: "2026-12-01T10:00:00.000Z" }];
    page.mockResolvedValueOnce(trackerOk(issues));

    const res = await trackerDataRequest("?team=AII", token);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual(issues);
    expect(page).toHaveBeenCalledWith({ team: "AII", cursor: null });
  });

  it("loops pages through the client, passing each endCursor on", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "AII", owner: "org", repo: "aii" }, token);
    const page1 = [{ id: "1", identifier: "AII-1" }];
    const page2 = [{ id: "2", identifier: "AII-2" }];
    page
      .mockResolvedValueOnce(trackerOk(page1, { hasNextPage: true, endCursor: "cursor-1" }))
      .mockResolvedValueOnce(trackerOk(page2));

    const res = await trackerDataRequest("?team=AII", token);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual([...page1, ...page2]);
    expect(page).toHaveBeenCalledTimes(2);
    expect(page).toHaveBeenNthCalledWith(2, { team: "AII", cursor: "cursor-1" });
  });

  it.each(["tracker-unavailable", "tracker-failed", "unavailable"] as const)(
    "answers 503 %s and sends no partial array when a page is not OK",
    async (code) => {
      const token = await login("secret");
      await request("/api/mappings", "POST", "secret", { teamKey: "AII", owner: "org", repo: "aii" }, token);
      page
        .mockResolvedValueOnce(trackerOk([{ id: "1" }], { hasNextPage: true, endCursor: "c1" }))
        .mockResolvedValueOnce({ ok: false, code });

      const res = await trackerDataRequest("?team=AII", token);

      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body)).toEqual({ error: code });
    },
  );
});

// ---------- GET /api/kg/tracker-data — no-team default scope (AII-608) ----------

describe("GET /api/kg/tracker-data — no team (default all-teams scope)", () => {
  const page = vi.fn();

  async function trackerDataRequest(
    qs: string,
    token?: string,
    overrides?: Partial<Parameters<typeof admin.handleAdminRequest>[2]>,
  ): Promise<{ statusCode: number; body: string }> {
    const req = new MockRequest(
      `/api/kg/tracker-data${qs}`,
      "GET",
      token ? { authorization: `Bearer ${token}` } : {},
    );
    const res = new MockResponse();
    admin.handleAdminRequest(
      req as never,
      res as never,
      { ...adminConfig("secret"), ...overrides },
      makeFakeRegistry(provider),
      { trackerExport: { page } } as never,
    );
    await res.done;
    return { statusCode: res.statusCode, body: res.body };
  }

  beforeEach(() => {
    page.mockReset();
  });

  it("returns 200 with an empty array when no teams are in scope", async () => {
    const token = await login("secret");

    const res = await trackerDataRequest("", token);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it("unions issues across every Linear-mapped team", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "AII", owner: "org", repo: "aii" }, token);
    await request("/api/mappings", "POST", "secret", { teamKey: "BUI", owner: "org", repo: "bui" }, token);
    const aiiIssues = [{ id: "1", identifier: "AII-1", createdAt: "2026-12-01T10:00:00.000Z" }];
    const buiIssues = [{ id: "2", identifier: "BUI-1", createdAt: null }];
    page.mockResolvedValueOnce(trackerOk(aiiIssues)).mockResolvedValueOnce(trackerOk(buiIssues));

    const res = await trackerDataRequest("", token);

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toHaveLength(2);
    expect(body).toEqual(expect.arrayContaining([...aiiIssues, ...buiIssues]));
  });

  it("dedups an issue id appearing under more than one team", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "AII", owner: "org", repo: "aii" }, token);
    await request("/api/mappings", "POST", "secret", { teamKey: "BUI", owner: "org", repo: "bui" }, token);
    const shared = { id: "shared-1", identifier: "AII-1" };
    page.mockResolvedValueOnce(trackerOk([shared])).mockResolvedValueOnce(trackerOk([shared]));

    const res = await trackerDataRequest("", token);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual([shared]);
  });

  it("includes a Jira-mapped team in the union", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "AII", owner: "org", repo: "aii" }, token);
    await request("/api/mappings", "POST", "secret", {
      teamKey: "JIRA1", owner: "org", repo: "jira-app",
      ticketingProvider: "jira",
      ticketingConfig: { kind: "jira", jql: "project = ACME", repoFieldValue: "org/jira-app" },
    }, token);
    const aiiIssues = [{ id: "1", identifier: "AII-1", createdAt: "2026-12-01T10:00:00.000Z" }];
    const jiraIssues = [{ id: "10001", identifier: "ACME-1", createdAt: "2026-11-15T08:30:00.000Z" }];
    page.mockResolvedValueOnce(trackerOk(aiiIssues)).mockResolvedValueOnce(trackerOk(jiraIssues));

    const res = await trackerDataRequest("", token);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual(expect.arrayContaining([...aiiIssues, ...jiraIssues]));
    expect(page).toHaveBeenCalledTimes(2);
    expect(page.mock.calls.map((c) => c[0].team).sort()).toEqual(["AII", "JIRA1"]);
  });

  it("short-circuits with 503 and the code when one team's page is not OK, rather than a partial 200", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "AII", owner: "org", repo: "aii" }, token);
    await request("/api/mappings", "POST", "secret", { teamKey: "BUI", owner: "org", repo: "bui" }, token);
    page.mockResolvedValue({ ok: false, code: "tracker-failed" });

    const res = await trackerDataRequest("", token);

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "tracker-failed" });
    expect(page).toHaveBeenCalledTimes(1);
  });

  it("skips a manifest team with no mapping, logs it, and still answers 200 with the mapped team's issues", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "AII", owner: "org", repo: "aii" }, token);
    const dir = testDir("kg-manifest");
    fs.writeFileSync(path.join(dir, "sources.yml"), "trackers:\n  - team: GHOST\n  - team: AII\n");
    getScopedInstallationTokenMock.mockResolvedValue(makeScopedInstallationToken());
    getRepoDefaultBranchMock.mockResolvedValue("main");
    fetchRepoTarballMock.mockResolvedValue(Buffer.from(""));
    extractSourceMock.mockResolvedValue(dir);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const aiiIssues = [{ id: "1", identifier: "AII-1" }];
    page.mockResolvedValue(trackerOk(aiiIssues));
    try {
      const res = await trackerDataRequest("", token, { kgSourceRepo: "org/kg" });

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual(aiiIssues);
      expect(page.mock.calls.map((c) => c[0].team)).toEqual(["AII"]);
      const skipLines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("no orchestrator mapping"));
      expect(skipLines).toHaveLength(1);
      expect(skipLines[0]).toContain("GHOST");
      expect(skipLines[0]).not.toContain("AII,");
    } finally {
      warn.mockRestore();
    }
  });

  it("emits no skip line when every manifest team is mapped", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "AII", owner: "org", repo: "aii" }, token);
    const dir = testDir("kg-manifest");
    fs.writeFileSync(path.join(dir, "sources.yml"), "trackers:\n  - team: AII\n");
    getScopedInstallationTokenMock.mockResolvedValue(makeScopedInstallationToken());
    getRepoDefaultBranchMock.mockResolvedValue("main");
    fetchRepoTarballMock.mockResolvedValue(Buffer.from(""));
    extractSourceMock.mockResolvedValue(dir);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    page.mockResolvedValue(trackerOk([]));
    try {
      const res = await trackerDataRequest("", token, { kgSourceRepo: "org/kg" });
      expect(res.statusCode).toBe(200);
      expect(warn.mock.calls.some((c) => String(c[0]).includes("no orchestrator mapping"))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("degrades to mapped-teams-only when the KG manifest fetch fails (e.g. a malformed kgSourceRepo)", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", { teamKey: "AII", owner: "org", repo: "aii" }, token);
    const aiiIssues = [{ id: "1", identifier: "AII-1" }];
    page.mockResolvedValueOnce(trackerOk(aiiIssues));

    const res = await trackerDataRequest("", token, { kgSourceRepo: "not-a-valid-repo-slug" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual(aiiIssues);
  });
});

// ---------- admin sessions — kg-refresh destroy (AII-521) ----------

describe("admin sessions — kg-refresh destroy", () => {
  const FLY_TOKEN = "fly-test-token";
  const FLY_APP = "ai-implement-sessions";

  function sessionsConfig(): Parameters<typeof admin.handleAdminRequest>[2] {
    return {
      adminAccessCode: "secret",
      flySessionsToken: FLY_TOKEN,
      flySessionsApp: FLY_APP,
      flySessionsRegion: null,
      githubAppId: "test-app-id",
      githubAppPrivateKey: "test-private-key",
      notifyWebhookUrl: "https://hooks.example.com/notify",
    };
  }

  async function deleteSession(
    machineId: string,
    token: string,
    kgRefresh?: NonNullable<Parameters<typeof admin.handleAdminRequest>[4]>["kgRefresh"],
  ): Promise<{ statusCode: number; body: string }> {
    const req = new MockRequest(
      `/api/sessions/${encodeURIComponent(machineId)}`,
      "DELETE",
      { authorization: `Bearer ${token}` },
    );
    const res = new MockResponse();
    admin.handleAdminRequest(req as never, res as never, sessionsConfig(), makeFakeRegistry(provider), {
      kgRefresh: kgRefresh ?? { trigger: vi.fn(), status: vi.fn(), cancel: vi.fn(async () => ({ status: 409, body: { error: "no-refresh-in-flight" } })) },
    });
    await res.done;
    return { statusCode: res.statusCode, body: res.body };
  }

  beforeEach(() => {
    destroyMachineMock.mockReset();
    getMachineMock.mockReset();
    cancelWorkflowRunMock.mockReset();
    getInstallationTokenMock.mockReset();
    notifyTextMock.mockReset();
  });

  type KgCancel = NonNullable<NonNullable<Parameters<typeof admin.handleAdminRequest>[4]>["kgRefresh"]>["cancel"];
  const answers = (status: number, body: unknown) => vi.fn(async () => ({ status, body })) as unknown as KgCancel & ReturnType<typeof vi.fn>;
  const deps = (cancel: KgCancel) => ({ trigger: vi.fn(), status: vi.fn(), cancel });

  async function flyKgJob(machineId: string, dispatchId: string | null = "t-fly"): Promise<number> {
    const jobId = log.appendLog({ issueId: "kg-refresh", phase: "kg-refresh", executionMode: "fly-machines", repo: "TestOrg/test-kg", ...(dispatchId ? { dispatchId } : {}) });
    log.setJobMachineNonce(jobId, "nonce-kg");
    log.setJobMachineId(jobId, machineId);
    log.updateJobMachineId(jobId, machineId);
    return jobId;
  }

  async function ghaKgJob(): Promise<number> {
    const jobId = log.appendLog({ issueId: "kg-refresh", phase: "kg-refresh", executionMode: "github-actions", repo: "TestOrg/test-kg", dispatchId: "t-gha" });
    log.updateJobRunId(jobId, 12345);
    return jobId;
  }

  it("Fly kg-refresh Stop whose cancel answers 409 past-merge returns it, leaves the row unchanged and destroys no machine", async () => {
    const token = await login("secret");
    const jobId = await flyKgJob("m-kg-merge");
    const before = log.getJobById(jobId);
    const cancel = answers(409, { error: "past-merge" });
    const res = await deleteSession("m-kg-merge", token, deps(cancel));

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "past-merge" });
    expect(cancel).toHaveBeenCalledWith({ jobId, dispatchId: "t-fly", reason: "operator_cancelled" });
    expect(destroyMachineMock).not.toHaveBeenCalled();
    const after = log.getJobById(jobId);
    expect(after?.status).toBe(before?.status);
    expect(after?.conclusion).toBe(before?.conclusion);
    expect(notifyTextMock).not.toHaveBeenCalled();
  });

  it.each([["fly", "fly"], ["gha", "gha"]])("%s kg-refresh Stop answering 200 writes nothing, destroys nothing and sends one 'stop requested' notice", async (mode) => {
    const token = await login("secret");
    const jobId = mode === "fly" ? await flyKgJob("m-kg-200") : await ghaKgJob();
    const before = log.getJobById(jobId);
    const res = await deleteSession(mode === "fly" ? "m-kg-200" : String(jobId), token, deps(answers(200, { cancelled: true })));

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ requested: true });
    expect(destroyMachineMock).not.toHaveBeenCalled();
    expect(cancelWorkflowRunMock).not.toHaveBeenCalled();
    const after = log.getJobById(jobId);
    expect(after?.status).toBe(before?.status);
    expect(after?.conclusion).toBe(before?.conclusion);
    expect(notifyTextMock).toHaveBeenCalledTimes(1);
    const text = (notifyTextMock.mock.calls[0] as unknown as [string, string])[1];
    expect(text).toContain("stop requested");
    expect(text).not.toContain("cancelled");
  });

  it("stamps operator_cancelled once and sends the operator-cancel notice when no workflow knows the run", async () => {
    const token = await login("secret");
    const jobId = await flyKgJob("m-kg-stamp");
    const updateSpy = vi.spyOn(log, "updateJobStatus");
    const clearWorkingState = vi.spyOn(provider, "clearWorkingState");
    const res = await deleteSession("m-kg-stamp", token, deps(answers(409, { error: "no-refresh-in-flight" })));

    expect(res.statusCode).toBe(200);
    expect(updateSpy.mock.calls.filter((c) => c[0] === jobId)).toHaveLength(1);
    const row = log.getJobById(jobId);
    expect(row?.status).toBe("failed");
    expect(row?.conclusion).toBe("operator_cancelled");
    expect(destroyMachineMock).not.toHaveBeenCalled();
    expect(notifyTextMock).toHaveBeenCalledTimes(1);
    expect((notifyTextMock.mock.calls[0] as unknown as [string, string])[1]).toContain("cancelled by operator");
    expect(clearWorkingState).not.toHaveBeenCalled();
    updateSpy.mockRestore();
  });

  it.each([
    ["GHA", async () => ghaKgJob(), (id: number) => String(id)],
    ["Fly", async () => flyKgJob("m-kg-closed"), () => "m-kg-closed"],
  ])("%s kg-refresh Stop on a completed row answers 409 and leaves the row untouched", async (_n, mk, ident) => {
    const token = await login("secret");
    const jobId = await mk();
    log.updateJobStatus(jobId, "completed");
    const before = log.getJobById(jobId);
    const res = await deleteSession(ident(jobId), token, deps(answers(409, { error: "no-refresh-in-flight" })));

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "no-refresh-in-flight" });
    const after = log.getJobById(jobId);
    expect(after?.status).toBe("completed");
    expect(after?.conclusion).toBe(before?.conclusion);
    expect(notifyTextMock).not.toHaveBeenCalled();
  });

  it("stamps a row with no dispatchId through the same path", async () => {
    const token = await login("secret");
    const jobId = await flyKgJob("m-kg-nodispatch", null);
    const res = await deleteSession("m-kg-nodispatch", token, deps(answers(409, { error: "no-refresh-in-flight" })));
    expect(res.statusCode).toBe(200);
    expect(log.getJobById(jobId)?.conclusion).toBe("operator_cancelled");
  });

  it("GHA kg-refresh Stop during the merge returns 409 past-merge, not 503, and stamps nothing", async () => {
    const token = await login("secret");
    const jobId = await ghaKgJob();
    const res = await deleteSession(String(jobId), token, deps(answers(409, { error: "past-merge" })));

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "past-merge" });
    expect(log.getJobById(jobId)?.conclusion).not.toBe("operator_cancelled");
    expect(notifyTextMock).not.toHaveBeenCalled();
  });

  it("kg-refresh Stop answers 503 when the workflow is unavailable, changing nothing and not notifying", async () => {
    const token = await login("secret");
    const jobId = await ghaKgJob();
    const res = await deleteSession(String(jobId), token, deps(answers(503, { error: "restate-unavailable" })));

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "restate-unavailable" });
    expect(notifyTextMock).not.toHaveBeenCalled();
    expect(log.getJobById(jobId)?.conclusion).not.toBe("operator_cancelled");
  });

  it("issue-keyed session destroy still calls provider.clearWorkingState (regression pin)", async () => {
    const token = await login("secret");
    // Create a mapping for the ENG team
    await request("/api/mappings", "POST", "secret", {
      teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml",
    }, token);

    const jobId = log.appendLog({ issueId: "issue-123", issueIdentifier: "ENG-1", teamKey: "ENG", repo: "org/repo", phase: "implementation" });
    log.updateJobMachineId(jobId, "m-issue-cancel");

    const clearWorkingState = vi.spyOn(provider, "clearWorkingState");
    const res = await deleteSession("m-issue-cancel", token, undefined);

    expect(res.statusCode).toBe(200);
    expect(clearWorkingState).toHaveBeenCalled();
  });

  it("planning session destroy resets the ticket with the planning phase", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", {
      teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml",
    }, token);
    const jobId = log.appendLog({ issueId: "issue-pl", issueIdentifier: "ENG-3", teamKey: "ENG", repo: "org/repo", phase: "planning" });
    log.updateJobMachineId(jobId, "m-pl-cancel");

    const clearWorkingState = vi.spyOn(provider, "clearWorkingState");
    const res = await deleteSession("m-pl-cancel", token, undefined);

    expect(res.statusCode).toBe(200);
    expect(clearWorkingState).toHaveBeenCalledWith("issue-pl", "ENG", "planning");
  });

  it("gap-analysis session destroy leaves the ticket and dedup entry alone", async () => {
    const token = await login("secret");
    await request("/api/mappings", "POST", "secret", {
      teamKey: "ENG", owner: "org", repo: "repo", planningWorkflowFile: "claude-plan.yml",
    }, token);
    dedup.markDispatched("issue-ga", "ENG", "ENG-2", "t");
    const jobId = log.appendLog({ issueId: "issue-ga", issueIdentifier: "ENG-2", teamKey: "ENG", repo: "org/repo", phase: "gap-analysis" });
    log.updateJobMachineId(jobId, "m-ga-cancel");

    const clearWorkingState = vi.spyOn(provider, "clearWorkingState");
    const res = await deleteSession("m-ga-cancel", token, undefined);

    expect(res.statusCode).toBe(200);
    expect(clearWorkingState).not.toHaveBeenCalled();
    expect(dedup.isAlreadyDispatched("issue-ga")).toBe(true);
  });
});

describe("admin poll-now", () => {
  async function pollNowRequest(
    pollNow: (() => { started: boolean }) | undefined,
    token?: string,
  ): Promise<{ statusCode: number; body: string }> {
    const req = new MockRequest("/api/poll-now", "POST", token ? { authorization: `Bearer ${token}` } : {});
    const res = new MockResponse();
    admin.handleAdminRequest(
      req as never,
      res as never,
      { ...adminConfig("secret"), pollNow },
      makeFakeRegistry(provider),
    );
    await res.done;
    return { statusCode: res.statusCode, body: res.body };
  }

  it("triggers a poll cycle and reports it started", async () => {
    const token = await login("secret");
    const pollNow = vi.fn(() => ({ started: true }));
    const res = await pollNowRequest(pollNow, token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ started: true });
    expect(pollNow).toHaveBeenCalledTimes(1);
  });

  it("reports poll_in_progress when a cycle is already running", async () => {
    const token = await login("secret");
    const res = await pollNowRequest(() => ({ started: false }), token);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ started: false, reason: "poll_in_progress" });
  });

  it("requires auth", async () => {
    const pollNow = vi.fn(() => ({ started: true }));
    const res = await pollNowRequest(pollNow);
    expect(res.statusCode).toBe(401);
    expect(pollNow).not.toHaveBeenCalled();
  });

  it("returns 503 when the poll trigger is not wired", async () => {
    const token = await login("secret");
    const res = await pollNowRequest(undefined, token);
    expect(res.statusCode).toBe(503);
  });
});

describe("model accounts and stage configuration (AII-962)", () => {
  function sso(email: string, sub: string): string {
    return adminSession.createSession({ email, sub, provider: "google", name: email });
  }
  const adminTok = () => sso("ada@eudoxus.ai", "google|ada");
  const userTok = () => sso("reader@eudoxus.ai", "google|reader");

  type Deps = NonNullable<Parameters<typeof admin.handleAdminRequest>[4]>;
  const readyDeps = (inspect: (r: unknown) => Promise<unknown> = async () => ({ status: "ready", profiles: [] })): Deps => ({
    agentConfig: {
      inspectReadiness: inspect as never,
      credentials: { sessionStore: {} as never, resolveProtectedSecret: () => null },
    },
  });

  async function call(url: string, method: string, token: string, body?: unknown, deps: Deps = {}) {
    const bindingDeps: Deps = {
      bindKey: async (ref, destination) => {
        const row = dedup.getDb().prepare("SELECT destination FROM key_bindings WHERE key_ref = ?").get(ref) as { destination: string } | undefined;
        if (row) return row.destination === destination ? "already-bound" : "conflict";
        dedup.getDb().prepare("INSERT INTO key_bindings VALUES (?, ?, ?)").run(ref, destination, 1);
        return "bound";
      },
      clearKeyBinding: async (ref) => dedup.getDb().prepare("DELETE FROM key_bindings WHERE key_ref = ?").run(ref).changes,
    };
    const res = await requestWithDeps(url, method, token, { ...bindingDeps, ...deps }, body);
    return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null, raw: res.body };
  }

  const SENTINEL = "ref/sentinel-credential-ref";
  const profileBody = (over: Record<string, unknown> = {}) => ({
    profileId: "oai-1",
    identity: "OpenAI team key",
    agent: "codex",
    provider: "openai",
    authMode: "openai-api-key",
    credentialRef: SENTINEL,
    ...over,
  });
  const defaults = {
    mode: "configured",
    stages: Object.fromEntries(
      ["planning", "implementation", "review"].map((s) => [
        s,
        { agent: "codex", provider: "openai", model: "gpt-x", accountProfileId: "oai-1", invocationTimeoutMs: 600000 },
      ]),
    ),
  };

  async function seed(deps: Deps = {}) {
    const t = adminTok();
    await request("/api/mappings", "POST", "secret", { teamKey: "APP", owner: "org", repo: "app" }, t);
    expect((await call("/api/model-accounts", "POST", t, profileBody(), deps)).status).toBe(201);
    expect((await call("/api/agent-defaults", "PUT", t, defaults, deps)).status).toBe(200);
    return t;
  }

  const count = (table: string) => (dedup.getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

  it("refuses mode changes for a missing mapping before writing", () => {
    const before = count("stage_agent_config_revisions");
    for (const mode of ["legacy", "configured"] as const) {
      expect(admin.setProjectAgentModeAction("MISSING", mode, "operator")).toEqual({ ok: false, code: "mapping-not-found" });
    }
    expect(count("stage_agent_config_revisions")).toBe(before);
  });

  it.each(["constructor", "toString", "__proto__"])("refuses inherited mapping name %s in both modes without writing", async (projectKey) => {
    await seed();
    const before = count("stage_agent_config_revisions");
    for (const mode of ["legacy", "configured"] as const) {
      expect(admin.setProjectAgentModeAction(projectKey, mode, "operator")).toEqual({ ok: false, code: "mapping-not-found" });
      expect(modules.agentConfigStore.getProjectStageConfig(projectKey)).toBeNull();
      expect(count("stage_agent_config_revisions")).toBe(before);
    }
  });

  describe.each(["constructor", "toString", "__proto__"])("own mapping lookup for %s", (projectKey) => {
    it.each([
      ["GET", ""],
      ["GET", "/resolved"],
      ["PUT", ""],
    ])("rejects inherited name on %s agent-config%s without writing", async (method, suffix) => {
      const t = await seed();
      const before = count("stage_agent_config_revisions");
      const result = await call(`/api/mappings/${projectKey}/agent-config${suffix}`, method, t,
        method === "PUT" ? { stages: {} } : undefined, readyDeps());
      expect.soft(result.status).toBe(404);
      expect.soft(result.json).toEqual({ error: "mapping not found" });
      expect(count("stage_agent_config_revisions")).toBe(before);
    });

    it("upserts the inherited name as a new configured project", async () => {
      const t = await seed();
      expect(modules.agentConfigStore.getProjectStageConfig(projectKey)).toBeNull();
      const before = count("stage_agent_config_revisions");
      const result = await request("/api/mappings", "POST", "secret", { teamKey: projectKey, owner: "org", repo: "new" }, t);
      expect(result.statusCode).toBe(202);
      expect(modules.agentConfigStore.getProjectStageConfig(projectKey)).toMatchObject({ config: { mode: "configured" } });
      expect(count("stage_agent_config_revisions")).toBe(before + 1);
    });
  });

  it("keeps absent-row legacy unchanged and refuses unresolved configuration without writing", async () => {
    await seed();
    modules.agentConfigStore.setOrchestratorDefaults({ version: 1, mode: "legacy" });
    const before = count("stage_agent_config_revisions");
    expect(admin.setProjectAgentModeAction("APP", "legacy", "operator")).toEqual({ ok: true, teamKey: "APP", agentMode: "legacy" });
    expect(modules.agentConfigStore.getProjectStageConfig("APP")).toBeNull();
    expect(admin.setProjectAgentModeAction("APP", "configured", "operator")).toEqual({ ok: false, code: "resolution-failed" });
    expect(count("stage_agent_config_revisions")).toBe(before);
  });

  it("logs a failed agent mode write and preserves its refusal code", async () => {
    await seed();
    const err = new Error("database write failed");
    const write = vi.spyOn(modules.agentConfigStore, "setProjectConfigured").mockImplementationOnce(() => { throw err; });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(admin.setProjectAgentModeAction("APP", "configured", "operator")).toEqual({ ok: false, code: "resolution-failed" });
      expect(log).toHaveBeenCalledExactlyOnceWith("[admin] set project agent mode failed:", err);
    } finally {
      write.mockRestore();
      log.mockRestore();
    }
  });

  it.each(["getProjectStageConfig", "getOrchestratorDefaults"] as const)("keeps creation successful when %s throws", async (readName) => {
    await seed();
    const registry = makeFakeRegistry(provider);
    const invalidate = vi.spyOn(registry, "invalidate");
    const queue = await import("../workflow-sync-queue.js");
    const sync = vi.spyOn(queue, "runWorkflowSync").mockResolvedValueOnce(undefined);
    const err = new Error("stored configuration unreadable");
    const read = vi.spyOn(modules.agentConfigStore, readName).mockImplementationOnce(() => { throw err; });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await requestWithRegistry("/api/mappings", "POST", adminTok(), registry, { teamKey: "NEW", owner: "org", repo: "new", defaultBranch: "main" });
      expect(result.statusCode).toBe(202);
      const body = JSON.parse(result.body);
      expect(body.warnings).toEqual(["Project saved in legacy mode: resolution-failed"]);
      expect(config.getMappings().NEW).toBeDefined();
      expect(modules.agentConfigStore.isProjectConfigured("NEW")).toBe(false);
      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(sync).toHaveBeenCalledExactlyOnceWith(body.syncJobId, expect.anything());
      expect(queue.getWorkflowSyncById(body.syncJobId)).toMatchObject({ teamKey: "NEW" });
      expect(log).toHaveBeenCalledExactlyOnceWith("[admin] configure new project failed:", err);
    } finally {
      read.mockRestore();
      sync.mockRestore();
      invalidate.mockRestore();
      log.mockRestore();
    }
  });

  it("changes both modes preserving stages and actor, and unchanged modes append nothing even with invalid defaults", async () => {
    const t = await seed();
    modules.agentConfigStore.setProjectConfigured("APP", false);
    await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { planning: { model: "project-model" } } });
    const stages = modules.agentConfigStore.getProjectStageConfig("APP")!.config.stages;
    const before = count("stage_agent_config_revisions");
    expect(admin.setProjectAgentModeAction("APP", "configured", "operator")).toEqual({ ok: true, teamKey: "APP", agentMode: "configured" });
    expect(count("stage_agent_config_revisions")).toBe(before + 1);
    expect(modules.agentConfigStore.getProjectStageConfig("APP")).toMatchObject({ createdBy: "operator", config: { mode: "configured", stages } });
    modules.agentConfigStore.setOrchestratorDefaults({ version: 1, mode: "legacy" });
    const unchanged = count("stage_agent_config_revisions");
    expect(admin.setProjectAgentModeAction("APP", "configured", "operator").ok).toBe(true);
    expect(count("stage_agent_config_revisions")).toBe(unchanged);
    expect(admin.setProjectAgentModeAction("APP", "legacy", "other")).toEqual({ ok: true, teamKey: "APP", agentMode: "legacy" });
    expect(count("stage_agent_config_revisions")).toBe(unchanged + 1);
    expect(modules.agentConfigStore.getProjectStageConfig("APP")).toMatchObject({ createdBy: "other", config: { mode: "legacy", stages } });
    expect(admin.setProjectAgentModeAction("APP", "legacy", "other").ok).toBe(true);
    expect(count("stage_agent_config_revisions")).toBe(unchanged + 1);
  });

  it("preserves resolution failure diagnostics when defaults become legacy", async () => {
    const t = await seed();
    modules.agentConfigStore.setProjectConfigured("APP", true);
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, {
      stages: { planning: { model: "project-model" } },
    }, readyDeps())).status).toBe(200);
    expect((await call("/api/agent-defaults", "PUT", t, { mode: "legacy" })).status).toBe(200);

    const resolved = await call("/api/mappings/APP/agent-config/resolved", "GET", t);
    expect(resolved.status).toBe(200);
    expect(resolved.json).toMatchObject({
      enabled: true, mode: "configured", resolved: false,
      error: {
        code: "resolution_failed",
        message: "planning.agent is required: the orchestrator has no stage defaults",
      },
    });
    for (const stage of ["planning", "implementation", "review"]) {
      expect(resolved.json.stages[stage]).toEqual({ entries: [], fallbacksDropped: false });
    }
  });

  it("names the stage when every default account is later disabled", async () => {
    const t = await seed();
    modules.agentConfigStore.setProjectConfigured("APP", true);
    for (const profileId of ["review-1", "review-2"]) {
      expect((await call("/api/model-accounts", "POST", t, profileBody({ profileId }))).status).toBe(201);
    }
    const config = structuredClone(defaults);
    Object.assign(config.stages.review, { accounts: [{ accountProfileId: "review-1", model: "gpt-review" }, { accountProfileId: "review-2", model: "" }] });
    expect((await call("/api/agent-defaults", "PUT", t, config)).status).toBe(200);
    for (const profileId of ["review-1", "review-2"]) {
      expect((await call(`/api/model-accounts/${profileId}`, "PATCH", t, { status: "disabled" })).status).toBe(200);
    }
    const result = await call("/api/mappings/APP/agent-config", "PUT", t, { stages: {} }, readyDeps());
    expect(result.status).toBe(400);
    expect(result.json.error).toBe("review.accounts: no entry resolves (resolution_failed)");
  });

  it("stores singleton accounts flat, refuses project lists, and exposes failed entries", async () => {
    const t = await seed();
    modules.agentConfigStore.setProjectConfigured("APP", true);
    const config = structuredClone(defaults);
    Object.assign(config.stages.planning, { accounts: [{ accountProfileId: "oai-1", model: "gpt-list" }] });
    const singleton = await call("/api/agent-defaults", "PUT", t, config);
    expect(singleton.status).toBe(200);
    expect(singleton.json.stages.planning).not.toHaveProperty("accounts");
    const refused = await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { planning: { accounts: [] } } });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toBe("accounts is only supported in orchestrator defaults");
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "oai-2" }));
    Object.assign(config.stages.planning, { accounts: [{ accountProfileId: "oai-1", model: "gpt-list" }, { accountProfileId: "oai-2", model: "" }] });
    expect((await call("/api/agent-defaults", "PUT", t, config)).status).toBe(200);
    await call("/api/mappings/APP/agent-config", "PUT", t, { stages: {} }, readyDeps());
    await call("/api/model-accounts/oai-1", "PATCH", t, { status: "disabled" });
    const resolved = await call("/api/mappings/APP/agent-config/resolved", "GET", t);
    expect(resolved.json.stages.planning.entries).toMatchObject([
      { index: 0, accountProfileId: "oai-1", passes: false, reason: "resolution_failed" },
      { index: 1, accountProfileId: "oai-2", passes: true, reason: null },
    ]);
  });

  it.each([
    { accounts: {}, message: "planning.accounts[0] must be a non-empty account list" },
    { accounts: [], message: "planning.accounts[0] must be a non-empty account list" },
    { accounts: [null], message: "planning.accounts[0] is malformed" },
    { accounts: [{ accountProfileId: "oai-1" }], message: "planning.accounts[0] is malformed" },
    { accounts: [{ accountProfileId: "oai-1", model: "m", extra: true }], message: "planning.accounts[0] is malformed" },
    { accounts: [{ accountProfileId: "disabled", model: "m" }], message: "planning.accounts[0] does not resolve" },
    { accounts: [{ accountProfileId: "invalid", model: "m" }], message: "planning.accounts[0] does not resolve" },
  ])("rejects invalid defaults without appending a revision: $message", async ({ accounts, message }) => {
    const t = await seed();
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "disabled" }));
    await call("/api/model-accounts/disabled", "PATCH", t, { status: "disabled" });
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "plan", authMode: "codex-subscription" }));
    // A historical incompatible profile must also be refused at the configuration boundary.
    // Keep the valid paid profile separate from the incompatible one.
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "invalid" }));
    dedup.getDb().exec("DROP TRIGGER trg_model_account_profile_revisions_immutable");
    dedup.getDb().prepare("UPDATE model_account_profile_revisions SET agent = 'claude' WHERE profile_id = 'invalid'").run();
    const before = count("stage_agent_config_revisions");
    const config = structuredClone(defaults);
    Object.assign(config.stages.planning, { accounts });
    const result = await call("/api/agent-defaults", "PUT", t, config);
    expect(result.status).toBe(400);
    expect(result.json.error).toBe(message);
    expect(count("stage_agent_config_revisions")).toBe(before);
  });

  it("accepts a subscription account followed by a paid account and keeps the order", async () => {
    const t = await seed();
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "plan", authMode: "codex-subscription" }));
    const config = structuredClone(defaults);
    Object.assign(config.stages.planning, { accounts: [{ accountProfileId: "plan", model: "m" }, { accountProfileId: "oai-1", model: "m" }] });
    const result = await call("/api/agent-defaults", "PUT", t, config);
    expect(result.status).toBe(200);
    expect(result.json.stages.planning.accounts).toEqual([
      { accountProfileId: "plan", model: "m" },
      { accountProfileId: "oai-1", model: "m" },
    ]);
  });

  it("saves stages, opts in and saves another stage with the defaults off", async () => {
    const t = adminTok();
    await request("/api/mappings", "POST", "secret", { teamKey: "APP", owner: "org", repo: "app" }, t);
    expect((await call("/api/model-accounts", "POST", t, profileBody())).status).toBe(201);
    const stages = Object.fromEntries(["planning", "implementation", "review"].map((s) => [s, {
      agent: "codex", provider: "openai", model: "gpt-x", accountProfileId: "oai-1", invocationTimeoutMs: 600000,
    }]));
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages })).status).toBe(200);
    expect(admin.setProjectAgentModeAction("APP", "configured", "operator")).toEqual({ ok: true, teamKey: "APP", agentMode: "configured" });
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { review: { model: "gpt-review" } } }, readyDeps())).status).toBe(200);
    expect(modules.agentConfigStore.getProjectStageConfig("APP")).toMatchObject({ config: { mode: "configured", stages: { review: { model: "gpt-review" } } } });
  });

  it.each([
    { agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" },
    { agent: "claude", provider: "bedrock", authMode: "bedrock" },
  ])("refuses an incompatible account-only override ($provider)", async profile => {
    const t = await seed();
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "other", ...profile }));
    const config = structuredClone(defaults);
    Object.assign(config.stages.planning, { accounts: [{ accountProfileId: "oai-1", model: "m" }, { accountProfileId: "other", model: "claude" }] });
    expect((await call("/api/agent-defaults", "PUT", t, config)).status).toBe(200);
    // Simulate an existing project override with profile fields inherited from defaults.
    modules.agentConfigStore.setProjectConfigured("APP", true);
    dedup.getDb().prepare("INSERT INTO stage_agent_config_revisions (config_revision_id, scope_kind, scope_key, revision, version, config_json, created_at) VALUES ('override-test', 'project', 'APP', 2, 1, ?, ?)").run(
      JSON.stringify({ version: 1, mode: "configured", stages: { planning: { accountProfileId: "other" } } }), Date.now());
    const resolved = await call("/api/mappings/APP/agent-config/resolved", "GET", t);
    expect(resolved.status).toBe(200);
    expect(resolved.json.resolved).toBe(false);
    expect(resolved.json.stages.planning.entries).toMatchObject([
      { accountProfileId: "other", passes: false, reason: "resolution_failed" },
      { accountProfileId: "oai-1", passes: true },
    ]);
    expect(resolved.json.stages.planning.values).toBeUndefined();
  });

  it.each([
    { model: "api-model", chosenModel: "api-model", source: "orchestrator-default" },
    { model: "", chosenModel: "project-model", source: "project" },
  ])("reports selected account provenance or refuses cross-provider model inheritance ($source)", async ({ model, chosenModel, source }) => {
    const t = await seed();
    await request("/api/mappings", "POST", "secret", { teamKey: "FLY", owner: "org", repo: "fly", executionMode: "fly-machines" }, t);
    for (const profile of [
      { profileId: "brk", provider: "bedrock", authMode: "bedrock" },
      { profileId: "cl-api", provider: "anthropic", authMode: "anthropic-api-key" },
    ]) {
      expect((await call("/api/model-accounts", "POST", t, profileBody({ ...profile, agent: "claude" }))).status).toBe(201);
    }
    const config = structuredClone(defaults);
    Object.assign(config.stages.planning, { accounts: [{ accountProfileId: "brk", model: "primary" }, { accountProfileId: "cl-api", model }] });
    const saved = await call("/api/agent-defaults", "PUT", t, config);
    if (!model) {
      expect(saved.status).toBe(400);
      expect(saved.json.error).toContain("requires a model for another provider");
      return;
    }
    expect(saved.status).toBe(200);
    expect((await call("/api/mappings/FLY/agent-config", "PUT", t, {
      stages: { planning: { agent: "claude", provider: "bedrock", model: "project-model", invocationTimeoutMs: 700000 } },
    }, readyDeps())).status).toBe(200);
    const resolved = await call("/api/mappings/FLY/agent-config/resolved", "GET", t);
    expect(resolved.status).toBe(200);
    expect(resolved.json.stages.planning).toMatchObject({
      values: { accountProfileId: "cl-api", agent: "claude", provider: "anthropic", model: chosenModel, invocationTimeoutMs: 700000 },
      sources: { accountProfileId: "orchestrator-default", agent: "orchestrator-default", provider: "orchestrator-default", model: source, invocationTimeoutMs: "project" },
      entries: [{ index: 0, passes: false, reason: "unsupported_combination" }, { index: 1, passes: true }],
    });
  });

  it("shows unsupported backend entries after a project account override", async () => {
    const t = await seed();
    await request("/api/mappings", "POST", "secret", { teamKey: "FLY", owner: "org", repo: "fly", executionMode: "fly-machines" }, t);
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "brk", agent: "claude", provider: "bedrock", authMode: "bedrock" }));
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "cl-api", agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" }));
    const config = structuredClone(defaults);
    Object.assign(config.stages.planning, { accounts: [{ accountProfileId: "brk", model: "claude" }, { accountProfileId: "cl-api", model: "claude-api-model" }] });
    expect((await call("/api/agent-defaults", "PUT", t, config)).status).toBe(200);
    expect((await call("/api/mappings/FLY/agent-config", "PUT", t, { stages: {} }, readyDeps())).status).toBe(200);
    const resolved = await call("/api/mappings/FLY/agent-config/resolved", "GET", t);
    expect(resolved.json.stages.planning.entries).toMatchObject([{ passes: false, reason: "unsupported_combination" }, { passes: true }]);
    expect(resolved.json.stages.planning.values.accountProfileId).toBe("cl-api");
    expect((await call("/api/mappings/FLY/agent-config", "PUT", t, { stages: { planning: { accountProfileId: "cl-api", provider: "anthropic" } } }, readyDeps())).status).toBe(200);
    const overridden = await call("/api/mappings/FLY/agent-config/resolved", "GET", t);
    expect(overridden.json.stages.planning.fallbacksDropped).toBe(false);
    expect(overridden.json.stages.planning.entries).toMatchObject([
      { accountProfileId: "cl-api", passes: true },
      { accountProfileId: "brk", passes: false, reason: "unsupported_combination" },
    ]);
    expect(resolved.json.stages.planning.fallbacksDropped).toBe(false);
    // A later profile change can make resolution fail; diagnostics retain the merged list.
    expect((await call("/api/model-accounts/cl-api", "PATCH", t, { status: "disabled" })).status).toBe(200);
    const failed = await call("/api/mappings/FLY/agent-config/resolved", "GET", t);
    expect(failed.json.resolved).toBe(false);
    expect(failed.json.stages.planning.fallbacksDropped).toBe(false);
    expect(failed.json.stages.planning.entries).toMatchObject([
      { accountProfileId: "cl-api", passes: false, reason: "resolution_failed" },
      { accountProfileId: "brk", passes: false, reason: "unsupported_combination" },
    ]);
  });

  it("reports dropped fallbacks only when an override has no following default entry", async () => {
    const t = await seed();
    modules.agentConfigStore.setProjectConfigured("APP", true);
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, {
      stages: { implementation: { accountProfileId: "oai-1" } },
    }, readyDeps())).status).toBe(200);
    const resolved = await call("/api/mappings/APP/agent-config/resolved", "GET", t);
    expect(resolved.json.resolved).toBe(true);
    expect(resolved.json.stages.implementation.fallbacksDropped).toBe(true);
    expect(resolved.json.stages.implementation.entries).toHaveLength(1);
    expect(resolved.json.stages.implementation.entries).toMatchObject([{ accountProfileId: "oai-1", model: "gpt-x", passes: true }]);
    expect(resolved.json.stages.planning.fallbacksDropped).toBe(false);
    for (const stage of ["planning", "review"]) {
      expect(resolved.json.stages[stage].fallbacksDropped).toBe(false);
      expect(resolved.json.stages[stage].entries).toMatchObject([{ accountProfileId: "oai-1", model: "gpt-x", passes: true }]);
      expect(resolved.json.stages[stage].entries).toHaveLength(1);
    }
    expect((await call("/api/model-accounts/oai-1", "PATCH", t, { status: "disabled" })).status).toBe(200);
    const failed = await call("/api/mappings/APP/agent-config/resolved", "GET", t);
    expect(failed.json.resolved).toBe(false);
    expect(failed.json.stages.implementation.fallbacksDropped).toBe(true);
    expect(failed.json.stages.implementation.entries).toMatchObject([{ accountProfileId: "oai-1", passes: false }]);
    expect(failed.json.stages.planning.fallbacksDropped).toBe(false);
    expect(failed.json.stages.planning.entries).toMatchObject([{ accountProfileId: "oai-1", passes: false }]);
    for (const stage of ["planning", "implementation", "review"]) {
      expect(failed.json.stages[stage].entries).toHaveLength(1);
      expect(failed.json.stages[stage].entries).toMatchObject([{ accountProfileId: "oai-1", model: "gpt-x", passes: false }]);
    }
    expect(failed.json.stages.review.fallbacksDropped).toBe(false);
  });

  it("refuses every write to a non-admin, even with every page granted, and changes nothing", async () => {
    await seed();
    accessGrants.savePageGrants(Object.keys(accessGrants.PAGE_ROUTES), "ada@eudoxus.ai");
    const before = [count("model_account_profile_revisions"), count("stage_agent_config_revisions")];
    const u = userTok();
    for (const [url, method, body] of [
      ["/api/model-accounts", "POST", profileBody({ profileId: "x1" })],
      ["/api/model-accounts/oai-1", "PATCH", { status: "disabled" }],
      ["/api/model-accounts/oai-1", "DELETE", undefined],
      ["/api/agent-defaults", "PUT", defaults],
      ["/api/mappings/APP/agent-config", "PUT", { stages: {} }],
    ] as const) {
      expect((await call(url, method, u, body, readyDeps())).status).toBe(403);
    }
    expect([count("model_account_profile_revisions"), count("stage_agent_config_revisions")]).toEqual(before);
  });

  it("rejects credential values and unknown keys without echoing them, and appends nothing", async () => {
    const t = await seed();
    const revs = count("model_account_profile_revisions");
    for (const bad of [{ apiKey: "sk-live-abc" }, { session: "s" }, { token: "t" }, { credentialRef: "sk-live-abc123" }]) {
      const r = await call("/api/model-accounts", "POST", t, profileBody({ profileId: "bad", ...bad }));
      expect(r.status).toBe(400);
      expect(r.raw).not.toContain("sk-live-abc");
    }
    expect((await call("/api/model-accounts/oai-1", "PATCH", t, { apiKey: "x" })).status).toBe(400);
    expect((await call("/api/model-accounts", "POST", t, profileBody({ profileId: "bad", authMode: "bedrock" }))).status).toBe(400);
    expect(count("model_account_profile_revisions")).toBe(revs);
  });

  it("reads only safe profile metadata and maps codex-subscription readiness", async () => {
    const t = await seed();
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "plan-1", authMode: "codex-subscription", credentialRef: undefined }));
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "cl-sub", agent: "claude", provider: "anthropic", authMode: "claude-subscription", credentialRef: undefined }));
    const mk = (readPlanRecord: () => unknown): Deps => ({
      agentConfig: {
        inspectReadiness: async () => ({ status: "ready", profiles: [] }),
        credentials: { sessionStore: { readPlanRecord } as never, resolveProtectedSecret: () => null },
      },
    });
    const list = async (readPlanRecord: () => unknown) => (await call("/api/model-accounts", "GET", t, undefined, mk(readPlanRecord))).json.accounts;
    const find = (accts: Array<Record<string, any>>, id: string) => accts.find((a) => a.profileId === id)!;

    let accts = await list(() => ({ ok: false, reason: "no_state" }));
    expect(find(accts, "plan-1").account.readiness).toBe("sign-in required");
    accts = await list(() => ({ ok: false, reason: "decrypt_failed" }));
    expect(find(accts, "plan-1").account.readiness).toBe("refresh failed (transient)");
    expect(find(accts, "cl-sub").account).toEqual({ readiness: "missing", failureCode: "reference_missing" });
    expect(find(accts, "cl-sub").account).not.toHaveProperty("sessionRecovery");
    expect(JSON.stringify(accts)).not.toContain("sessionRecovery");
    expect(find(accts, "oai-1").account.sessionRecovery).toBeUndefined();
    expect(find(accts, "oai-1").account.readiness).toBe("missing"); // reference is outside the protected namespace

    const raw = (await call("/api/model-accounts", "GET", t, undefined, mk(() => ({ ok: false, reason: "no_state" })))).raw;
    expect(raw).not.toContain(SENTINEL);
    expect(raw).not.toContain("credentialRef");
    expect(raw).not.toContain("metadata");
    expect(raw).not.toContain("sessionRecovery");
  });

  it("keeps old revisions on PATCH of a disabled profile", async () => {
    const t = await seed();
    modules.agentConfigStore.setProjectConfigured("APP", true);
    const store = modules.agentConfigStore;
    const patched = await call("/api/model-accounts/oai-1", "PATCH", t, { identity: "Renamed" });
    expect(patched.json).toMatchObject({ revision: 2, identity: "Renamed", profileStatus: "active" });
    expect(store.getAccountProfileRevision("oai-1", 1)?.identity).toBe("OpenAI team key");
    expect(store.lookupCredentialReference("oai-1", 2)).toBe(SENTINEL); // reference carried forward
    expect((await call("/api/model-accounts/oai-1", "PATCH", t, { status: "disabled" })).status).toBe(200);
    expect(store.getAccountProfile("oai-1")?.revision).toBe(3);
    // A disabled profile is refused by a new project config.
    const put = await call("/api/mappings/APP/agent-config", "PUT", t, { stages: {} }, readyDeps());
    expect(put.status).toBe(400);
    expect((await call("/api/model-accounts/nope", "PATCH", t, { status: "disabled" })).status).toBe(404);
  });

  it("reads a profile's own readiness with no mapped project", async () => {
    const t = await seed();
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "free-1" }));
    const deps: Deps = {
      agentConfig: {
        inspectReadiness: async () => ({ status: "ready", profiles: [] }),
        credentials: {
          sessionStore: {} as never,
          resolveProtectedSecret: () => null,
        },
      },
    };
    const acct = (await call("/api/model-accounts", "GET", t, undefined, deps)).json.accounts.find((a: Record<string, any>) => a.profileId === "free-1");
    expect(acct.account.readiness).toBe("missing");
    expect(acct).not.toHaveProperty(RETIRED_GRANT_FIELD);
  });

  it("answers 400 for the retired grant field on POST and PATCH", async () => {
    const t = await seed();
    const retired = { [RETIRED_GRANT_FIELD]: ["*"] };
    const post = await call("/api/model-accounts", "POST", t, profileBody({ profileId: "x2", ...retired }));
    expect(post.status).toBe(400);
    expect(post.json.error).toContain(`unsupported field(s): ${RETIRED_GRANT_FIELD}`);
    const patch = await call("/api/model-accounts/oai-1", "PATCH", t, retired);
    expect(patch.status).toBe(400);
    expect(patch.json.error).toContain(`unsupported field(s): ${RETIRED_GRANT_FIELD}`);
  });

  it.each([false, true])("reads and saves historical preferOpenModel without retaining it (configured=%s)", async (configured) => {
    const t = await seed();
    const saved = modules.agentConfigStore.setProjectStageConfig("APP", { version: 1, mode: configured ? "configured" : "legacy", stages: {} });
    const historical = { ...saved.config, stages: { ...saved.config.stages, implementation: { model: "historical", preferOpenModel: true } } };
    dedup.getDb().prepare("UPDATE stage_agent_config_revisions SET config_json = ? WHERE config_revision_id = ?")
      .run(JSON.stringify(historical), saved.configRevisionId);
    const deps = readyDeps();
    const read = await call("/api/mappings/APP/agent-config", "GET", t, undefined, deps);
    expect(read.status).toBe(200);
    expect(read.json.stages.implementation).toEqual({ model: "historical" });
    const write = await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { implementation: { abTest: true } } }, deps);
    expect(write.status).toBe(200);
    const latest = modules.agentConfigStore.getProjectStageConfig("APP")!;
    const row = dedup.getDb().prepare("SELECT config_json FROM stage_agent_config_revisions WHERE config_revision_id = ?")
      .get(latest.configRevisionId) as { config_json: string };
    expect(JSON.parse(row.config_json).stages.implementation).toEqual({ model: "historical", abTest: true });
    expect(row.config_json).not.toContain("preferOpenModel");
  });

  it.each([false, true])("saves the A/B test toggle for configured=%s and rejects invalid scope/types", async (configured) => {
    const t = await seed();
    modules.agentConfigStore.setProjectConfigured("APP", configured);
    const deps = readyDeps();
    for (const abTest of [true, false]) {
      expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { implementation: { abTest } } }, deps)).status).toBe(200);
      expect((await call("/api/mappings/APP/agent-config", "GET", t, undefined, deps)).json.stages.implementation.abTest).toBe(abTest);
    }
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { planning: { abTest: true } } }, deps)).status).toBe(200);
    expect((await call("/api/mappings/APP/agent-config", "GET", t, undefined, deps)).json.stages.planning.abTest).toBe(true);
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { planning: { abTest: false } } }, deps)).status).toBe(200);
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { review: { abTest: true } } }, deps)).status).toBe(200);
    const revs = count("stage_agent_config_revisions");
    for (const [stage, value] of [["implementation", null], ["implementation", "true"], ["implementation", 1], ["review", "true"]]) {
      expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { [stage as string]: { abTest: value } } }, deps)).status).toBe(400);
    }
    for (const stage of ["planning", "implementation", "review"]) {
      expect((await call("/api/agent-defaults", "PUT", t, { mode: "configured", stages: { [stage]: { abTest: false } } })).status).toBe(400);
    }
    expect(count("stage_agent_config_revisions")).toBe(revs);
  });

  it.each([false, true])("accepts two stages under test on the merged save path and keeps both toggles (configured=%s)", async (configured) => {
    const t = await seed();
    modules.agentConfigStore.setProjectConfigured("APP", configured);
    const deps = readyDeps();
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { implementation: { abTest: true } } }, deps)).status).toBe(200);
    // The caller merges a planning-only patch with the stored implementation settings.
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { planning: { abTest: true } } }, deps)).status).toBe(200);
    const stored = (await call("/api/mappings/APP/agent-config", "GET", t)).json.stages;
    expect(stored.implementation.abTest).toBe(true);
    expect(stored.planning.abTest).toBe(true);
    // An atomic switch still turns a stage off.
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: {
      implementation: { abTest: false }, planning: { abTest: true },
    } }, deps)).status).toBe(200);
    const switched = (await call("/api/mappings/APP/agent-config", "GET", t)).json.stages;
    expect(switched.implementation.abTest).toBe(false);
    expect(switched.planning.abTest).toBe(true);
  });

  it("saves and resolves fallback models with field provenance", async () => {
    const t = await seed();
    modules.agentConfigStore.setProjectConfigured("APP", true);
    const deps = readyDeps();
    const configuredDefaults = { ...defaults, stages: { ...defaults.stages, review: { ...defaults.stages.review, fallbackModel: "backup" } } };
    expect((await call("/api/agent-defaults", "PUT", t, configuredDefaults)).status).toBe(200);
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: {} }, deps)).status).toBe(200);
    const resolved = async () => (await call("/api/mappings/APP/agent-config/resolved", "GET", t, undefined, deps)).json.stages.review;
    expect(await resolved()).toMatchObject({ values: { fallbackModel: "backup" }, sources: { fallbackModel: "orchestrator-default" } });
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { review: { fallbackModel: "project-backup" } } }, deps)).status).toBe(200);
    await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { review: { invocationTimeoutMs: 900000 } } }, deps);
    expect(await resolved()).toMatchObject({ values: { fallbackModel: "project-backup", invocationTimeoutMs: 900000 }, sources: { fallbackModel: "project" } });
    await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { review: { fallbackModel: null } } }, deps);
    expect(await resolved()).toMatchObject({ values: { fallbackModel: "backup" }, sources: { fallbackModel: "orchestrator-default" } });
    const revs = count("stage_agent_config_revisions");
    for (const fallbackModel of ["", "   ", 123, "gpt-x"]) {
      const badDefault = { ...configuredDefaults, stages: { ...configuredDefaults.stages, review: { ...configuredDefaults.stages.review, fallbackModel } } };
      const d = await call("/api/agent-defaults", "PUT", t, badDefault);
      expect(d.status).toBe(400);
      expect(d.json.error).toContain("review");
      const p = await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { review: { fallbackModel } } }, deps);
      expect(p.status).toBe(400);
      expect(p.json.error).toContain("review");
    }
    expect(count("stage_agent_config_revisions")).toBe(revs);
  });

  it("stores, resolves and clears the implementation fallback account", async () => {
    const t = await seed();
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "cl-fallback", agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" }));
    modules.agentConfigStore.setProjectConfigured("APP", true);
    const deps = readyDeps();
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { implementation: {
      fallbackAccountProfileId: "cl-fallback", fallbackModel: "fallback-model",
    } } }, deps)).status).toBe(200);
    expect((await call("/api/mappings/APP/agent-config", "GET", t)).json.stages.implementation).toMatchObject({
      fallbackAccountProfileId: "cl-fallback", fallbackModel: "fallback-model",
    });
    const resolved = (await call("/api/mappings/APP/agent-config/resolved", "GET", t, undefined, deps)).json.stages.implementation;
    expect(resolved.entries.map((e: { accountProfileId: string; model: string }) => [e.accountProfileId, e.model])).toEqual([
      ["oai-1", "gpt-x"], ["cl-fallback", "fallback-model"],
    ]);
    expect(resolved.values.fallbackModel).toBeNull();
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { implementation: { fallbackAccountProfileId: null } } }, deps)).status).toBe(200);
    expect((await call("/api/mappings/APP/agent-config", "GET", t)).json.stages.implementation.fallbackAccountProfileId).toBeNull();
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { implementation: { fallbackModel: null } } }, deps)).status).toBe(200);
    expect((await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { review: { fallbackAccountProfileId: "cl-fallback", fallbackModel: "m" } } }, deps)).status).toBe(200);
    const revs = count("stage_agent_config_revisions");
    for (const body of [
      { stages: { review: { fallbackAccountProfileId: "cl-fallback", fallbackModel: null } } },
      { stages: { implementation: { fallbackAccountProfileId: "cl-fallback" } } },
      { stages: { implementation: { fallbackAccountProfileId: "oai-1", fallbackModel: "gpt-x" } } },
      { stages: { implementation: { fallbackAccountProfileId: "", fallbackModel: "m" } } },
    ]) {
      const r = await call("/api/mappings/APP/agent-config", "PUT", t, body, deps);
      expect(r.status, JSON.stringify(r.json)).toBe(400);
    }
    expect((await call("/api/agent-defaults", "PUT", t, { mode: "configured", stages: { implementation: {
      ...defaults.stages.implementation, fallbackAccountProfileId: "cl-fallback", fallbackModel: "m",
    } } })).status).toBe(400);
    expect((await call("/api/agent-defaults", "PUT", t, { mode: "configured", stages: { review: {
      ...defaults.stages.review, fallbackAccountProfileId: "cl-fallback", fallbackModel: "m",
    } } })).status).toBe(400);
    expect(count("stage_agent_config_revisions")).toBe(revs);
  });

  it("refuses a Bedrock fallback for a legacy Fly project without writing", async () => {
    const t = await seed();
    await request("/api/mappings", "POST", "secret", { teamKey: "FLY", owner: "org", repo: "fly", executionMode: "fly-machines" }, t);
    await call("/api/model-accounts", "POST", t, profileBody({ profileId: "brk", agent: "claude", provider: "bedrock", authMode: "bedrock" }));
    expect(modules.agentConfigStore.setProjectStageConfig("FLY", { version: 1, mode: "legacy" }, "seed").config.mode).toBe("legacy");
    const before = modules.agentConfigStore.getProjectStageConfig("FLY");
    const revs = count("stage_agent_config_revisions");
    const refused = await call("/api/mappings/FLY/agent-config", "PUT", t, { stages: { implementation: {
      fallbackAccountProfileId: "brk", fallbackModel: "bedrock-model",
    } } }, readyDeps());
    expect(refused.status).toBe(400);
    expect(refused.json.error).toBe("implementation.accounts: no entry resolves (unsupported_combination)");
    expect(modules.agentConfigStore.getProjectStageConfig("FLY")).toEqual(before);
    expect(count("stage_agent_config_revisions")).toBe(revs);
  });

  it("validates defaults atomically", async () => {
    const t = await seed();
    const revs = count("stage_agent_config_revisions");
    const bad = { mode: "configured", stages: { planning: { agent: "codex", provider: "openai", model: "m", accountProfileId: "missing", invocationTimeoutMs: 1000 } } };
    expect((await call("/api/agent-defaults", "PUT", t, bad)).status).toBe(400);
    expect((await call("/api/agent-defaults", "PUT", t, { ...defaults, extra: 1 })).status).toBe(400);
    expect((await call("/api/agent-defaults", "PUT", t, { mode: "legacy", stages: { planning: { model: 5 } } })).status).toBe(400);
    expect(count("stage_agent_config_revisions")).toBe(revs);
    expect((await call("/api/agent-defaults", "GET", t)).json).toMatchObject({ configured: true, enabled: true });
  });

  it("round-trips individual inheritance fields on a configured project", async () => {
    const t = await seed();
    modules.agentConfigStore.setProjectConfigured("APP", true);
    const deps = readyDeps();
    const put = await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { review: { model: "gpt-review", invocationTimeoutMs: 900000 } } }, deps);
    expect(put.status).toBe(200);
    let got = (await call("/api/mappings/APP/agent-config", "GET", t)).json;
    expect(got).toMatchObject({ enabled: true, stages: { review: { model: "gpt-review", invocationTimeoutMs: 900000 } } });

    let resolved = (await call("/api/mappings/APP/agent-config/resolved", "GET", t, undefined, deps)).json;
    expect(resolved.stages.review.values.model).toBe("gpt-review");
    expect(resolved.stages.review.sources.model).toBe("project");
    expect(resolved.stages.planning.sources.model).toBe("orchestrator-default");
    expect(resolved.stages.review.account.readiness).toBe("missing");
    expect(JSON.stringify(resolved)).not.toContain(SENTINEL);

    // null restores inheritance for that field only.
    await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { review: { model: null } } }, deps);
    got = (await call("/api/mappings/APP/agent-config", "GET", t)).json;
    expect(got.enabled).toBe(true);
    expect(got.stages.review.invocationTimeoutMs).toBe(900000);
    resolved = (await call("/api/mappings/APP/agent-config/resolved", "GET", t, undefined, deps)).json;
    expect(resolved.stages.review.values.model).toBe("gpt-x");
    expect(resolved.stages.review.sources.model).toBe("orchestrator-default");
    expect(resolved.stages.review.sources.invocationTimeoutMs).toBe("project");

    expect((await call("/api/mappings/NOPE/agent-config", "GET", t)).status).toBe(404);
  });

  it("returns actionable resolution errors instead of a 500", async () => {
    const t = await seed();
    modules.agentConfigStore.setProjectConfigured("APP", true);
    await call("/api/mappings/APP/agent-config", "PUT", t, { stages: {} }, readyDeps());
    await call("/api/model-accounts/oai-1", "PATCH", t, { status: "disabled" });
    const r = await call("/api/mappings/APP/agent-config/resolved", "GET", t);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ resolved: false, error: { code: "resolution_failed" } });
  });

  describe("readiness gate on configured stage changes", () => {
    const optIn = (t: string, inspect: (r: any) => Promise<unknown>) => {
      modules.agentConfigStore.setProjectConfigured("APP", true);
      return call("/api/mappings/APP/agent-config", "PUT", t, { stages: {} }, readyDeps(inspect));
    };

    it("refuses an unready GitHub Actions project, names the workflow-sync action and preserves configured mode", async () => {
      const t = await seed();
      modules.agentConfigStore.setProjectConfigured("APP", true);
      for (const code of ["runner_incompatible", "retired_workflow_present"]) {
        const r = await optIn(t, async () => ({ status: "not-ready", code }));
        expect(r.status).toBe(409);
        expect(r.json).toMatchObject({ code, backend: "github-actions" });
        expect(r.json.action).toMatch(/workflow sync/);
        expect((await call("/api/mappings/APP/agent-config", "GET", t)).json.enabled).toBe(true);
      }
    });

    it("serialises concurrent PUTs so a refusal's rollback cannot clobber a later valid write", async () => {
      const t = await seed();
      modules.agentConfigStore.setProjectConfigured("APP", true);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const first = optIn(t, async () => {
        await gate;
        return { status: "not-ready", code: "runner_incompatible" };
      });
      const second = call("/api/mappings/APP/agent-config", "PUT", t, { stages: { review: { model: "m-2" } } }, readyDeps());
      release();
      const [a, b] = await Promise.all([first, second]);
      expect(a.status).toBe(409);
      expect(b.status).toBe(200);
      const head = (await call("/api/mappings/APP/agent-config", "GET", t)).json;
      expect(head.enabled).toBe(true);
      expect(head.stages.review.model).toBe("m-2");
    });

    it("inspects the candidate without publishing it: no revision is appended while inspection is pending or after a refusal", async () => {
      const t = await seed();
      modules.agentConfigStore.setProjectConfigured("APP", true);
      const store = modules.agentConfigStore;
      const revs = count("stage_agent_config_revisions");
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const inside = new Promise<void>((r) => (entered = r));
      const seen: unknown[] = [];
      const pending = optIn(t, async (req: any) => {
        seen.push(req);
        entered();
        await gate;
        return { status: "not-ready", code: "runner_incompatible" };
      });
      await inside;
      expect(store.isProjectConfigured("APP")).toBe(true);
      expect(store.getProjectStageConfig("APP")?.config.mode).toBe("configured");
      expect(count("stage_agent_config_revisions")).toBe(revs);
      release();
      expect((await pending).status).toBe(409);
      expect(store.getProjectStageConfig("APP")?.config.mode).toBe("configured");
      expect(count("stage_agent_config_revisions")).toBe(revs);
      expect(seen).toHaveLength(1);
    });

    it("refuses to commit readiness when the defaults, a profile or the project head moved during inspection", async () => {
      const t = await seed();
      modules.agentConfigStore.setProjectConfigured("APP", true);
      const store = modules.agentConfigStore;
      const moves: Array<[string, () => void]> = [
        ["defaults", () => store.setOrchestratorDefaults({ version: 1, ...defaults, stages: { ...defaults.stages, review: { ...defaults.stages.review, model: "gpt-y" } } } as never)],
        ["profile", () => void store.saveAccountProfileRevision({ profileId: "oai-1", revision: store.getAccountProfile("oai-1")!.revision + 1, identity: "renamed", agent: "codex", provider: "openai", authMode: "openai-api-key", metadata: { credentialRef: SENTINEL } } as never)],
        ["project", () => void store.setProjectStageConfig("APP", { version: 1, mode: "legacy", stages: { review: { model: "newer" } } } as never)],
      ];
      for (const [name, move] of moves) {
        const before = store.getProjectStageConfig("APP")?.revision ?? 0;
        const r = await optIn(t, async () => {
          move();
          return { status: "ready", profiles: [] };
        });
        expect(r.status).toBe(409);
        expect(r.json.code).toBe("stale_inputs");
        expect(store.isProjectConfigured("APP")).toBe(name !== "project");
        // Only the concurrent writer's own revision (project move) may exist; the stale candidate never lands.
        expect(store.getProjectStageConfig("APP")?.revision ?? 0).toBeLessThanOrEqual(before + 1);
      }
      expect(store.getProjectStageConfig("APP")?.config.stages?.review?.model).toBe("newer");
    });

    it("rejects invalid candidates, skips readiness in legacy mode and appends nothing on inspection failure", async () => {
      const t = await seed();
      modules.agentConfigStore.setProjectConfigured("APP", true);
      const store = modules.agentConfigStore;
      const inspect = vi.fn(async () => ({ status: "ready", profiles: [] }));
      const r = await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { review: { accountProfileId: "missing" } } }, readyDeps(inspect));
      expect(r.status).toBe(400);
      expect(inspect).not.toHaveBeenCalled();
      store.setProjectConfigured("APP", false);
      const off = await call("/api/mappings/APP/agent-config", "PUT", t, { stages: {} }, readyDeps(inspect));
      expect(off.status).toBe(200);
      expect(inspect).not.toHaveBeenCalled();
      const backendFail = await optIn(t, async () => {
        throw new Error("boom");
      });
      expect(backendFail.status).toBe(503);
      expect(store.isProjectConfigured("APP")).toBe(true);
    });

    it("refuses unreadable GitHub Actions workflows with the sync action and appends nothing", async () => {
      const t = await seed();
      modules.agentConfigStore.setProjectConfigured("APP", true);
      const revs = count("stage_agent_config_revisions");
      const r = await optIn(t, async () => ({ status: "not-ready", code: "delivery_unreadable" }));
      expect(r.status).toBe(409);
      expect(r.json).toMatchObject({ code: "delivery_unreadable", backend: "github-actions",
        action: "Run the existing workflow sync for this project (/admin#projects) and merge its PR in the target repo; this API does not enable or rewrite workflows." });
      expect(modules.agentConfigStore.isProjectConfigured("APP")).toBe(true);
      expect(modules.agentConfigStore.getProjectStageConfig("APP")?.config.mode).toBe("configured");
      expect(count("stage_agent_config_revisions")).toBe(revs);
    });

    it("saves a configured GitHub Actions project after inspecting readiness", async () => {
      const t = await seed();
      modules.agentConfigStore.setProjectConfigured("APP", true);
      const inspect = vi.fn(async () => ({ status: "ready", profiles: [] }));
      expect((await optIn(t, inspect)).status).toBe(200);
      expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ backend: "github-actions", projectKey: "APP" }), expect.objectContaining({ mode: "configured" }));
      expect(modules.agentConfigStore.isProjectConfigured("APP")).toBe(true);
      expect((await call("/api/mappings/APP/agent-config", "GET", t)).json.enabled).toBe(true);
    });

    it("inspects the Fly backend without GHA template checks", async () => {
      const t = await seed();
      await request("/api/mappings", "POST", "secret", { teamKey: "FLY", owner: "org", repo: "fly", executionMode: "fly-machines" }, t);
      const seen: string[] = [];
      const r = await call("/api/mappings/FLY/agent-config", "PUT", t, { stages: {} }, readyDeps(async (req: any) => {
        seen.push(req.backend);
        return { status: "ready", profiles: [] };
      }));
      expect(r.status).toBe(200);
      expect(seen).toEqual(["fly-machines"]);
    });

    it("fails closed when no readiness inspection is configured", async () => {
      const t = await seed();
      modules.agentConfigStore.setProjectConfigured("APP", true);
      const r = await call("/api/mappings/APP/agent-config", "PUT", t, { stages: {} });
      expect(r.status).toBe(501);
      expect((await call("/api/mappings/APP/agent-config", "GET", t)).json.enabled).toBe(true);
    });

    it.each([true, false])("continues Claude subscription stage changes to readiness (ready: %s)", async (ready) => {
      const t = await seed();
      modules.agentConfigStore.setProjectConfigured("APP", true);
      const store = modules.agentConfigStore;
      await call("/api/model-accounts", "POST", t, profileBody({ profileId: "cl-sub", agent: "claude", provider: "anthropic", authMode: "claude-subscription", credentialRef: undefined }));
      expect((await call("/api/mappings/APP/agent-config", "PUT", t, {
        stages: { review: { model: "previous-model" } },
      }, readyDeps())).status).toBe(200);
      const previousConfig = store.getProjectStageConfig("APP");
      const revs = count("stage_agent_config_revisions");
      const inspect = vi.fn(async () => ready
        ? { status: "ready", profiles: [] }
        : { status: "not-ready", code: "runner_incompatible" });
      const r = await call("/api/mappings/APP/agent-config", "PUT", t, {
        stages: { review: { agent: "claude", provider: "anthropic", accountProfileId: "cl-sub", model: "m" } },
      }, readyDeps(inspect));
      expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ projectKey: "APP" }),
        expect.objectContaining({ stages: expect.objectContaining({ review: expect.objectContaining({ accountProfileId: "cl-sub" }) }) }));
      expect(r.status).toBe(ready ? 200 : 409);
      expect(store.isProjectConfigured("APP")).toBe(true);
      if (ready) {
        expect(store.getProjectStageConfig("APP")?.config.stages?.review?.accountProfileId).toBe("cl-sub");
        const resolved = await call("/api/mappings/APP/agent-config/resolved", "GET", t, undefined, readyDeps());
        // Admission is mocked ready; the read still reports the profile's missing protected reference.
        expect(resolved.json.stages.review.account).toEqual({ readiness: "missing", failureCode: "reference_missing" });
        expect(resolved.raw).not.toContain("sessionRecovery");
      } else {
        expect(r.json.code).toBe("runner_incompatible");
        expect(store.getProjectStageConfig("APP")).toEqual(previousConfig);
        expect(count("stage_agent_config_revisions")).toBe(revs);
      }
    });
  });

  it.each([true, false, null, 0, "yes", {}, []])("refuses enabled without storing (%j)", async (enabled) => {
    const t = await seed();
    for (const mode of ["absent", "legacy", "configured"] as const) {
      if (mode !== "absent") modules.agentConfigStore.setProjectStageConfig("APP", { version: 1, mode });
      const before = count("stage_agent_config_revisions");
      const row = modules.agentConfigStore.getProjectStageConfig("APP");
      const result = await call("/api/mappings/APP/agent-config", "PUT", t, { enabled });
      expect(result).toMatchObject({ status: 400, json: { error: "unsupported field(s): enabled" } });
      expect(count("stage_agent_config_revisions")).toBe(before);
      expect(modules.agentConfigStore.getProjectStageConfig("APP")).toEqual(row);
    }
  });

  it.each(["absent", "legacy", "configured"] as const)("stores stages preserving %s mode", async (mode) => {
    const t = await seed();
    if (mode !== "absent") modules.agentConfigStore.setProjectStageConfig("APP", { version: 1, mode });
    const result = await call("/api/mappings/APP/agent-config", "PUT", t, { stages: { review: { model: "override" } } }, readyDeps());
    expect(result.status).toBe(200);
    expect(result.json.mode).toBe(mode === "configured" ? "configured" : "legacy");
  });

  it.each([
    { body: {}, status: 200 },
    { body: { stages: {} }, status: 200 },
    { body: { stages: null }, status: 400 },
    { body: { stages: [] }, status: 400 },
    { body: { stages: { unknown: {} } }, status: 400 },
    { body: { mode: "configured" }, status: 400 },
  ])("preserves other body validation: $body", async ({ body, status }) => {
    const t = await seed();
    const before = count("stage_agent_config_revisions");
    const result = await call("/api/mappings/APP/agent-config", "PUT", t, body);
    expect(result.status).toBe(status);
    expect(count("stage_agent_config_revisions")).toBe(before + (status === 200 ? 1 : 0));
  });

  it.each(["configured", "legacy", "absent", "failure", "existing-legacy", "existing-configured"])("creates with defaults and project state %s", async (state) => {
    const t = state === "absent" ? adminTok() : await seed();
    const store = modules.agentConfigStore;
    if (state === "legacy") store.setOrchestratorDefaults({ version: 1, mode: "legacy" });
    if (state.startsWith("existing-")) store.setProjectStageConfig("NEW", { version: 1, mode: state === "existing-configured" ? "configured" : "legacy" });
    if (state === "failure") await call("/api/model-accounts/oai-1", "PATCH", t, { status: "disabled" });
    const row = store.getProjectStageConfig("NEW");
    const before = count("stage_agent_config_revisions");
    const result = await request("/api/mappings", "POST", "secret", { teamKey: "NEW", owner: "org", repo: "new" }, t);
    expect(result.statusCode).toBe(202);
    const body = JSON.parse(result.body);
    expect(config.getMappings().NEW).toBeDefined();
    if (state === "configured") {
      expect(store.getProjectStageConfig("NEW")).toMatchObject({ createdBy: null, config: { mode: "configured" } });
      expect(count("stage_agent_config_revisions")).toBe(before + 1);
    } else {
      expect(store.getProjectStageConfig("NEW")).toEqual(row);
      expect(count("stage_agent_config_revisions")).toBe(before);
    }
    if (state === "failure") expect(body.warnings).toEqual(["Project saved in legacy mode: resolution-failed"]);
    else expect(body.warnings).toBeUndefined();
  });

  it.each(["absent", "legacy", "configured"] as const)("mapping updates preserve %s with defaults on for every body", async (mode) => {
    const t = await seed();
    const store = modules.agentConfigStore;
    if (mode !== "absent") store.setProjectStageConfig("APP", { version: 1, mode });
    const before = count("stage_agent_config_revisions");
    const row = store.getProjectStageConfig("APP");
    for (const body of [{}, { enabled: true }, { enabled: false }, { agentConfig: { mode: "configured" } }]) {
      const r = await request("/api/mappings", "POST", "secret", { teamKey: "APP", owner: "org", repo: "app", ...body }, t);
      expect(r.statusCode).toBe(202);
      expect(store.getProjectStageConfig("APP")).toEqual(row);
      expect(count("stage_agent_config_revisions")).toBe(before);
    }
  });

  it("keeps ordinary mapping CRUD from touching agent configuration", async () => {
    const t = await seed();
    const store = modules.agentConfigStore;
    const body = { enabled: true, agentConfig: { mode: "configured" } };
    await request("/api/mappings", "POST", "secret", { teamKey: "APP", owner: "org", repo: "app", ...body }, t);
    await request("/api/mappings/APP", "PATCH", "secret", body, t);
    expect(store.isProjectConfigured("APP")).toBe(false);
    expect(store.getProjectStageConfig("APP")).toBeNull();
  });

  describe("ChatGPT pairing code mint (AII-1501)", () => {
    const SECRET_ENV = "test-runner-token-secret-1501";
    const saved = process.env.RUNNER_TOKEN_SECRET;
    beforeEach(() => { process.env.RUNNER_TOKEN_SECRET = SECRET_ENV; });
    afterEach(() => {
      if (saved === undefined) delete process.env.RUNNER_TOKEN_SECRET; else process.env.RUNNER_TOKEN_SECRET = saved;
    });
    const url = (id: string) => `/api/model-accounts/${id}/chatgpt-pairing`;
    const codex = (over: Record<string, unknown> = {}) =>
      profileBody({ profileId: "gpt-1", agent: "codex", provider: "openai", authMode: "codex-subscription", credentialRef: undefined, ...over });

    it("mints once for an active codex-subscription profile and stores only the hash", async () => {
      const t = adminTok();
      expect((await call("/api/model-accounts", "POST", t, codex())).status).toBe(201);
      const r = await call(url("gpt-1"), "POST", t);
      expect(r.status).toBe(200);
      expect(r.json.code).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(r.json.command).toContain("chatgpt-plan-login.js connect --orchestrator https://");
      expect(r.json.command).not.toContain(r.json.code);
      const rows = dedup.getDb().prepare("SELECT * FROM chatgpt_pairing_codes").all() as { code_hash: string; profile_id: string; used_at: number | null }[];
      expect(rows).toHaveLength(1);
      expect(rows[0].code_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(rows)).not.toContain(r.json.code);
      expect(rows[0].used_at).toBeNull();
      const list = await call("/api/model-accounts", "GET", t);
      expect(list.raw).not.toContain(r.json.code);
      expect(list.raw).not.toContain(rows[0].code_hash);
      // A second mint invalidates the first.
      expect((await call(url("gpt-1"), "POST", t)).status).toBe(200);
      const after = dedup.getDb().prepare("SELECT used_at FROM chatgpt_pairing_codes ORDER BY created_at, rowid").all() as { used_at: number | null }[];
      expect(after.filter((x) => x.used_at === null)).toHaveLength(1);
    });

    it("names the served helper package in the command when one exists, and never the code", async () => {
      const t = adminTok();
      expect((await call("/api/model-accounts", "POST", t, codex())).status).toBe(201);
      const helperPackage = { fileName: "chatgpt-plan-login-abcdef123456.tgz", bytes: Buffer.from("archive") };
      const r = await call(url("gpt-1"), "POST", t, undefined, { getChatGptPlanHelperPackage: () => helperPackage });
      expect(r.status).toBe(200);
      expect(r.json.command.startsWith("npx --yes https://")).toBe(true);
      expect(r.json.command).toContain(`/downloads/${helperPackage.fileName}`);
      expect(r.json.command).toContain(" connect --orchestrator https://");
      expect(r.json.command).not.toContain(r.json.code);
    });

    it("refuses non-admins, unknown, wrong-type and inactive profiles", async () => {
      const t = adminTok();
      await call("/api/model-accounts", "POST", t, codex());
      await call("/api/model-accounts", "POST", t, profileBody({ credentialRef: "model-account:oai-1" }));
      accessGrants.savePageGrants(Object.keys(accessGrants.PAGE_ROUTES), "ada@eudoxus.ai");
      expect((await call(url("gpt-1"), "POST", userTok())).status).toBe(403);
      expect((await call(url("nope"), "POST", t)).status).toBe(404);
      expect((await call(url("oai-1"), "POST", t)).status).toBe(400);
      expect((await call("/api/model-accounts/gpt-1", "PATCH", t, { status: "disabled" })).status).toBe(200);
      expect((await call(url("gpt-1"), "POST", t)).status).toBe(400);
      expect(count("chatgpt_pairing_codes")).toBe(0);
    });

    it("serves the status route to admins only, with status fields and no tokens", async () => {
      const t = adminTok();
      const status = (id: string) => `/api/model-accounts/${id}/chatgpt-status`;
      await call("/api/model-accounts", "POST", t, codex());
      await call("/api/model-accounts", "POST", t, profileBody({ credentialRef: "model-account:oai-1" }));
      accessGrants.savePageGrants(Object.keys(accessGrants.PAGE_ROUTES), "ada@eudoxus.ai");
      expect((await call(status("gpt-1"), "GET", userTok())).status).toBe(403);
      expect((await call(status("nope"), "GET", t)).status).toBe(404);
      expect((await call(status("oai-1"), "GET", t)).status).toBe(400);
      const r = await call(status("gpt-1"), "GET", t);
      expect(r.status).toBe(200);
      expect(Object.keys(r.json).sort()).toEqual(["connected", "email", "lastRefresh", "secondsLeft"]);
      expect(r.json.connected).toBe(false);
      expect(r.raw).not.toMatch(/accessToken|refreshToken|idToken/);
    });

    it("reports a connected profile's real fields and no token value", async () => {
      const t = adminTok();
      await call("/api/model-accounts", "POST", t, codex());
      const saved = process.env.RUNNER_TOKEN_SECRET;
      process.env.RUNNER_TOKEN_SECRET = "test-runner-token-secret-1502";
      try {
        const sessions = createModelSessionStore({
          keys: createModelSessionKeyProvider(),
          verifyOwner: () => false,
          authorizeOperator: (o) => o === "chatgpt-pairing",
          db: () => dedup.getDb(),
        });
        const written = sessions.writePlanRecord({
          profileId: "gpt-1",
          expectedSequence: null,
          operator: "chatgpt-pairing",
          sessionData: JSON.stringify({
            email: "op@example.com",
            refreshToken: "SYNTH-REFRESH-1502",
            accessToken: "SYNTH-ACCESS-1502",
            idToken: "SYNTH-ID-1502",
            accessTokenExpiresAt: Date.now() + 3_600_000,
          }),
        });
        expect(written.ok).toBe(true);
        const r = await call(`/api/model-accounts/gpt-1/chatgpt-status`, "GET", t);
        expect(r.status).toBe(200);
        expect(Object.keys(r.json).sort()).toEqual(["connected", "email", "lastRefresh", "secondsLeft"]);
        expect(r.json.connected).toBe(true);
        expect(r.json.email).toBe("op@example.com");
        expect(Number.isInteger(r.json.secondsLeft)).toBe(true);
        expect(r.json.secondsLeft).toBeGreaterThan(3500);
        expect(typeof r.json.lastRefresh).toBe("string");
        expect(r.raw).not.toMatch(/SYNTH-|accessToken|refreshToken|idToken/);
      } finally {
        if (saved === undefined) delete process.env.RUNNER_TOKEN_SECRET; else process.env.RUNNER_TOKEN_SECRET = saved;
      }
    });

    it("answers 500 with a fixed error when the store read throws", async () => {
      const t = adminTok();
      await call("/api/model-accounts", "POST", t, codex());
      const saved = process.env.RUNNER_TOKEN_SECRET;
      process.env.RUNNER_TOKEN_SECRET = "test-runner-token-secret-1502";
      createModelSessionStoreMock.mockImplementationOnce(() => { throw new Error("SYNTH-DB-DETAIL"); });
      try {
        const r = await call(`/api/model-accounts/gpt-1/chatgpt-status`, "GET", t);
        expect(r.status).toBe(500);
        expect(r.json).toEqual({ error: "could not read the status" });
        expect(r.raw).not.toContain("SYNTH-DB-DETAIL");
      } finally {
        if (saved === undefined) delete process.env.RUNNER_TOKEN_SECRET; else process.env.RUNNER_TOKEN_SECRET = saved;
      }
    });
  });

  describe("browser API key entry (AII-1500)", () => {
    const KEY = "sk-synthetic-sentinel-1500";
    const SECRET_ENV = "test-runner-token-secret-1500";
    const saved = process.env.RUNNER_TOKEN_SECRET;
    beforeEach(() => { process.env.RUNNER_TOKEN_SECRET = SECRET_ENV; });
    afterEach(() => {
      if (saved === undefined) delete process.env.RUNNER_TOKEN_SECRET; else process.env.RUNNER_TOKEN_SECRET = saved;
      vi.restoreAllMocks();
    });
    const store = () => createModelProtectedSecrets({ env: process.env, db: () => dedup.getDb() });
    const url = (id: string) => `/api/model-accounts/${id}/credential`;
    const REF = "model-account:oai-1";

    async function seedProfile(over: Record<string, unknown> = {}) {
      const t = adminTok();
      const r = await call("/api/model-accounts", "POST", t, profileBody({ credentialRef: REF, ...over }));
      expect(r.status).toBe(201);
      return t;
    }

    it.each(["PUT", "DELETE"] as const)("orders overlapping operations while %s ingress response is delayed", async (first) => {
      const t = await seedProfile();
      if (first === "DELETE") expect((await call(url("oai-1"), "PUT", t, { apiKey: KEY })).status).toBe(200);
      let release!: () => void;
      let entered!: () => void;
      const paused = new Promise<void>(r => { release = r; });
      const started = new Promise<void>(r => { entered = r; });
      const deps = first === "PUT" ? {
        bindKey: async (ref: string, destination: string) => {
          dedup.getDb().prepare("INSERT INTO key_bindings VALUES (?, ?, ?)").run(ref, destination, 1);
          entered(); await paused; return "bound" as const;
        },
      } : {
        clearKeyBinding: async (ref: string) => {
          const removed = dedup.getDb().prepare("DELETE FROM key_bindings WHERE key_ref = ?").run(ref).changes;
          entered(); await paused; return removed;
        },
      };
      const a = call(url("oai-1"), first, t, first === "PUT" ? { apiKey: KEY } : undefined, deps);
      await started;
      const second = first === "PUT" ? "DELETE" : "PUT";
      const b = call(url("oai-1"), second, t, second === "PUT" ? { apiKey: KEY } : undefined);
      const patch = call("/api/model-accounts/oai-1", "PATCH", t, { provider: "openrouter", authMode: "openrouter-api-key" });
      release();
      expect((await a).status).toBe(200);
      expect((await b).status).toBe(200);
      expect((await patch).status).toBe(first === "DELETE" ? 409 : 200);
      if (first === "DELETE") {
        expect(store().resolve(REF)).toBe(KEY);
        expect(dedup.getDb().prepare("SELECT destination FROM key_bindings WHERE key_ref = ?").get(REF)).toEqual({ destination: "openai/openai-api-key" });
      } else expect(store().resolve(REF)).toBeNull();
    });

    it.each(["PUT", "PATCH"] as const)("a disconnected %s cannot stall mutations behind paused ingress", async (method) => {
      const t = await seedProfile();
      let release!: () => void;
      let entered!: () => void;
      const paused = new Promise<void>(r => { release = r; });
      const started = new Promise<void>(r => { entered = r; });
      const first = call(url("oai-1"), "PUT", t, { apiKey: KEY }, {
        bindKey: async (ref, destination) => {
          dedup.getDb().prepare("INSERT INTO key_bindings VALUES (?, ?, ?)").run(ref, destination, 1);
          entered();
          await paused;
          return "bound";
        },
      });
      await started;
      try {
        // A partial request loses its socket while the earlier PUT waits on ingress.
        // Its body reader must already be listening, outside the mutation queue.
        const req = new MockRequest(method === "PUT" ? url("oai-1") : "/api/model-accounts/oai-1", method,
          { authorization: `Bearer ${t}` });
        req.removeAllListeners("newListener");
        const res = new MockResponse();
        admin.handleAdminRequest(req as never, res as never, adminConfig("secret"), makeFakeRegistry(provider));
        await vi.waitFor(() => expect(req.listenerCount("data")).toBe(1));
        req.emit("data", Buffer.from('{"'));
        Object.assign(req, { destroyed: true, aborted: true });
        req.emit("aborted");
        req.emit("close");
        await res.done;
        expect(res.statusCode).toBe(400);

        // A request that was destroyed before routing must also settle immediately.
        const dead = new MockRequest(req.url!, method, { authorization: `Bearer ${t}` });
        dead.removeAllListeners("newListener");
        Object.assign(dead, { destroyed: true, aborted: true });
        const deadRes = new MockResponse();
        admin.handleAdminRequest(dead as never, deadRes as never, adminConfig("secret"), makeFakeRegistry(provider));
        await deadRes.done;
        expect(deadRes.statusCode).toBe(400);
      } finally {
        release();
      }
      expect((await first).status).toBe(200);
      expect((await call(url("oai-1"), "DELETE", t)).status).toBe(200);
      expect((await call(url("oai-1"), "PUT", t, { apiKey: KEY })).status).toBe(200);
      expect(store().resolve(REF)).toBe(KEY);
      expect(dedup.getDb().prepare("SELECT destination FROM key_bindings WHERE key_ref = ?").get(REF))
        .toEqual({ destination: "openai/openai-api-key" });
    });

    it.each(["conflict", "unavailable"] as const)("PUT fails closed on %s before storing", async (outcome) => {
      const t = await seedProfile();
      const bindKey = vi.fn(async () => outcome);
      const r = await call(url("oai-1"), "PUT", t, { apiKey: KEY }, { bindKey });
      expect(r.status).toBe(outcome === "conflict" ? 409 : 503);
      expect(bindKey).toHaveBeenCalledWith(REF, "openai/openai-api-key");
      expect(count("model_protected_secrets")).toBe(0);
    });

    it.each(["binding", "legacy"])("PATCH refuses a provider change with a %s key and preserves revision", async (kind) => {
      const t = await seedProfile({ agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" });
      expect((await call(url("oai-1"), "PUT", t, { apiKey: KEY })).status).toBe(200);
      if (kind === "legacy") dedup.getDb().prepare("DELETE FROM key_bindings").run();
      const before = count("model_account_profile_revisions");
      const r = await call("/api/model-accounts/oai-1", "PATCH", t, { provider: "openrouter", authMode: "openrouter-api-key" });
      expect(r.status).toBe(409);
      expect(r.json.error).toContain("remove the stored key first");
      expect(count("model_account_profile_revisions")).toBe(before);
      expect((await call("/api/model-accounts/oai-1", "PATCH", t, { identity: "renamed", status: "disabled" })).status).toBe(200);
    });

    it("PATCH refuses a manually selected reference bound to another destination", async () => {
      const t = await seedProfile();
      dedup.getDb().prepare("INSERT INTO key_bindings VALUES (?, ?, ?)").run("model-account:other", "anthropic/anthropic-api-key", 1);
      expect((await call("/api/model-accounts/oai-1", "PATCH", t, { credentialRef: "model-account:other" })).status).toBe(409);
    });

    it("PATCH refuses an auth mode change when only the binding remains", async () => {
      const t = await seedProfile({ agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" });
      dedup.getDb().prepare("INSERT INTO key_bindings VALUES (?, ?, ?)").run(REF, "anthropic/anthropic-api-key", 1);
      expect((await call("/api/model-accounts/oai-1", "PATCH", t, { authMode: "claude-subscription" })).status).toBe(409);
    });

    it("binds before writing and clears after deletion, returning a safe failure if clear fails", async () => {
      const t = await seedProfile();
      const bindKey = vi.fn(async () => {
        expect(count("model_protected_secrets")).toBe(0);
        return "bound" as const;
      });
      expect((await call(url("oai-1"), "PUT", t, { apiKey: KEY }, { bindKey })).status).toBe(200);
      const clearKeyBinding = vi.fn(async () => {
        expect(count("model_protected_secrets")).toBe(0);
        throw new Error(KEY);
      });
      const r = await call(url("oai-1"), "DELETE", t, undefined, { clearKeyBinding });
      expect(r.status).toBe(503);
      expect(r.raw).not.toContain(KEY);
      expect(clearKeyBinding).toHaveBeenCalledWith(REF);
    });

    it.each([
      { agent: "codex", provider: "openai", authMode: "openai-api-key" },
      { agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" },
      { agent: "claude", provider: "anthropic", authMode: "claude-subscription" },
    ])("round-trips $authMode like secret-import, never leaks it, and DELETE removes it", async (mode) => {
      const logs: string[] = [];
      for (const m of ["log", "info", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => { logs.push(a.join(" ")); });
      const t = await seedProfile(mode);
      const revs = count("model_account_profile_revisions");
      const put = await call(url("oai-1"), "PUT", t, { apiKey: KEY });
      expect(put.status).toBe(200);
      expect(put.json).toEqual({ ref: REF, result: "set" });
      expect(put.raw).not.toContain(KEY);
      expect(store().resolve(REF)).toBe(KEY);
      expect(count("model_account_profile_revisions")).toBe(revs);
      const list = await call("/api/model-accounts", "GET", t);
      const row = list.json.accounts.find((a: { profileId: string }) => a.profileId === "oai-1");
      expect(row.credentialSet).toBe(true);
      expect(typeof row.credentialUpdatedAt).toBe("number");
      expect(row.account).toEqual({ readiness: "unknown", failureCode: null });
      expect(list.raw).not.toContain("sessionRecovery");
      const withDeps = await call("/api/model-accounts", "GET", t, undefined, readyDeps());
      expect(withDeps.json.accounts[0].account).toEqual({ readiness: "ready", failureCode: null });
      expect(withDeps.raw).not.toContain(KEY);
      expect(list.raw).not.toContain(KEY);
      expect(list.raw).not.toContain(REF);
      const del = await call(url("oai-1"), "DELETE", t);
      expect(del.status).toBe(200);
      expect(del.raw).not.toContain(KEY);
      expect(del.json).toEqual({ ref: REF, result: "removed" });
      expect(store().resolve(REF)).toBeNull();
      expect(count("model_protected_secrets")).toBe(0);
      expect((await call(url("oai-1"), "DELETE", t)).status).toBe(200);
      const after = (await call("/api/model-accounts", "GET", t)).json.accounts[0];
      expect(after.credentialSet).toBe(false);
      expect(after.credentialUpdatedAt).toBeNull();
      expect(logs.filter((l) => l.includes("[admin] model-account credential"))).toHaveLength(3);
      expect(logs.join("\n")).not.toContain(KEY);
    });

    it.each([undefined, "model-account:claude-token"])("saves, replaces and removes a Claude setup-token (ref: %s)", async (credentialRef) => {
      const token = "sk-ant-oat01-synthetic-setup-token";
      const t = await seedProfile({ profileId: "cl-sub", agent: "claude", provider: "anthropic", authMode: "claude-subscription", credentialRef });
      const ref = credentialRef ?? "model-account:cl-sub";
      const deps = readyDeps();
      const resolveSecret = vi.fn(() => { throw new Error("status must not read a secret"); });
      deps.agentConfig!.credentials.resolveProtectedSecret = resolveSecret;
      const read = async () => {
        const r = await call("/api/model-accounts", "GET", t, undefined, deps);
        expect(r.raw).not.toContain(token);
        expect(r.raw).not.toContain(ref);
        expect(resolveSecret).not.toHaveBeenCalled();
        return r.json.accounts.find((a: { profileId: string }) => a.profileId === "cl-sub");
      };
      expect((await read()).credentialSet).toBe(false);
      expect((await read()).account).toEqual({ readiness: "missing", failureCode: credentialRef ? "secret_unavailable" : "reference_missing" });
      const revs = count("model_account_profile_revisions");
      for (const value of [token, token + "-replacement"]) {
        const put = await call(url("cl-sub"), "PUT", t, { apiKey: value });
        expect(put.status).toBe(200);
        expect(put.raw).not.toContain(token);
        expect(store().resolve(ref)).toBe(value);
        const row = await read();
        expect(row.credentialSet).toBe(true);
        expect(typeof row.credentialUpdatedAt).toBe("number");
        expect(row.account.readiness).toBe("ready");
      }
      expect(count("model_account_profile_revisions")).toBe(revs + (credentialRef ? 0 : 1));
      for (let i = 0; i < 2; i++) expect((await call(url("cl-sub"), "DELETE", t)).status).toBe(200);
      expect(store().resolve(ref)).toBeNull();
      expect(await read()).toMatchObject({ credentialSet: false, credentialUpdatedAt: null, account: { readiness: "missing", failureCode: "secret_unavailable" } });
    });

    it("redacts a Claude setup-token when the protected store fails", async () => {
      const logs: string[] = [];
      for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a) => { logs.push(a.join(" ")); });
      const t = await seedProfile({ agent: "claude", provider: "anthropic", authMode: "claude-subscription" });
      // Make SQLite's raw error contain the token, proving that it is redacted.
      dedup.getDb().exec(`CREATE TRIGGER fail_credential_write BEFORE INSERT ON model_protected_secrets
        BEGIN SELECT RAISE(ABORT, '${KEY}'); END`);
      try {
        const failed = await call(url("oai-1"), "PUT", t, { apiKey: KEY });
        expect(failed.status).toBe(500);
        expect(failed.json).toEqual({ error: "could not write the credential" });
        expect(failed.raw).not.toContain(KEY);
        expect(logs.join("\n")).not.toContain(KEY);
        expect(count("model_protected_secrets")).toBe(0);
      } finally {
        dedup.getDb().exec("DROP TRIGGER fail_credential_write");
      }
    });

    describe.each(["claude", "codex"])("the adopted OpenRouter %s account", (agent) => {
      const profileId = `adopted-env-openrouter-${agent}`;
      const ref = `model-account:${profileId}`;
      const refusal = { error: "this key comes from the environment (OPENROUTER_API_KEY) and cannot be removed; disable the account to stop it" };
      const binding = () => dedup.getDb().prepare("SELECT destination FROM key_bindings WHERE key_ref = ?").get(ref);
      const seedAdopted = () => seedProfile({ profileId, agent, provider: "openrouter", authMode: "openrouter-api-key", credentialRef: ref });

      it.each(["active", "disabled", "archived"])("keeps its key when %s: DELETE answers 409", async (status) => {
        const t = await seedAdopted();
        expect((await call(url(profileId), "PUT", t, { apiKey: KEY })).status).toBe(200);
        if (status !== "active") expect((await call(`/api/model-accounts/${profileId}`, "PATCH", t, { status })).status).toBe(200);
        const clearKeyBinding = vi.fn(async () => 1);
        const r = await call(url(profileId), "DELETE", t, undefined, { clearKeyBinding });
        expect(r.status).toBe(409);
        expect(r.json).toEqual(refusal);
        expect(clearKeyBinding).not.toHaveBeenCalled();
        expect(store().resolve(ref)).toBe(KEY);
        expect(binding()).toEqual({ destination: "openrouter/openrouter-api-key" });
      });

      it("is marked in the list, and another OpenRouter account still loses its key", async () => {
        const t = await seedAdopted();
        await seedProfile({ agent, provider: "openrouter", authMode: "openrouter-api-key" });
        expect((await call(url("oai-1"), "PUT", t, { apiKey: KEY })).status).toBe(200);
        const rows = (await call("/api/model-accounts", "GET", t)).json.accounts;
        expect(Object.fromEntries(rows.map((a: { profileId: string; credentialFromEnvironment: boolean }) => [a.profileId, a.credentialFromEnvironment])))
          .toEqual({ [profileId]: true, "oai-1": false });
        expect((await call(url("oai-1"), "DELETE", t)).status).toBe(200);
        expect(store().resolve(REF)).toBeNull();
      });

      const reserved = { error: "this credential reference is reserved for an adopted OpenRouter account; use another credentialRef" };
      const otherId = `adopted-env-openrouter-${agent === "claude" ? "codex" : "claude"}`;
      const alias = { profileId: "alias-1", agent, provider: "openrouter", authMode: "openrouter-api-key" };
      // Put directly in the store: the routes refuse to make this row.
      const seedAlias = () => modules.agentConfigStore.saveAccountProfileRevision({
        profileId: "alias-1", identity: "Alias", revision: 1, agent: agent as never,
        provider: "openrouter", authMode: "openrouter-api-key", metadata: { credentialRef: ref },
      });
      const listed = async (t: string, id: string) =>
        (await call("/api/model-accounts", "GET", t)).json.accounts.find((a: { profileId: string }) => a.profileId === id);

      it.each(["alias-1", otherId])("refuses to create %s with this reference and writes no row", async (id) => {
        const t = adminTok();
        const r = await call("/api/model-accounts", "POST", t, profileBody({ ...alias, profileId: id, credentialRef: ref }));
        expect(r.status).toBe(409);
        expect(r.json).toEqual(reserved);
        expect(count("model_account_profile_revisions")).toBe(0);
      });

      it.each(["alias-1", otherId])("refuses to PATCH %s onto this reference and writes no revision", async (id) => {
        const t = await seedProfile({ ...alias, profileId: id, credentialRef: undefined });
        const revs = count("model_account_profile_revisions");
        const r = await call(`/api/model-accounts/${id}`, "PATCH", t, { credentialRef: ref });
        expect(r.status).toBe(409);
        expect(r.json).toEqual(reserved);
        expect(count("model_account_profile_revisions")).toBe(revs);
      });

      it("keeps its key when DELETE comes through an alias, which the list marks", async () => {
        const t = await seedAdopted();
        expect((await call(url(profileId), "PUT", t, { apiKey: KEY })).status).toBe(200);
        seedAlias();
        expect((await listed(t, "alias-1")).credentialFromEnvironment).toBe(true);
        const clearKeyBinding = vi.fn(async () => 1);
        const r = await call(url("alias-1"), "DELETE", t, undefined, { clearKeyBinding });
        expect(r.status).toBe(409);
        expect(r.json).toEqual(refusal);
        expect(clearKeyBinding).not.toHaveBeenCalled();
        expect(store().resolve(ref)).toBe(KEY);
        expect(binding()).toEqual({ destination: "openrouter/openrouter-api-key" });
      });

      it("lets an existing alias be renamed, disabled and detached", async () => {
        const t = adminTok();
        seedAlias();
        for (const body of [{ identity: "Renamed" }, { status: "disabled" }, { credentialRef: null }]) {
          expect((await call("/api/model-accounts/alias-1", "PATCH", t, body)).status, JSON.stringify(body)).toBe(200);
        }
        expect((await listed(t, "alias-1")).credentialFromEnvironment).toBe(false);
      });

      it("keeps its key when detached, and can be pointed back at its own reference", async () => {
        const t = await seedAdopted();
        expect((await call(url(profileId), "PUT", t, { apiKey: KEY })).status).toBe(200);
        expect((await call(`/api/model-accounts/${profileId}`, "PATCH", t, { credentialRef: null })).status).toBe(200);
        expect((await listed(t, profileId)).credentialFromEnvironment).toBe(true);
        const r = await call(url(profileId), "DELETE", t);
        expect(r.status).toBe(409);
        expect(r.json).toEqual(refusal);
        expect(store().resolve(ref)).toBe(KEY);
        expect((await call(`/api/model-accounts/${profileId}`, "PATCH", t, { credentialRef: ref })).status).toBe(200);
      });
    });

    it("derives model-account:<id> and appends one revision for a profile without a ref", async () => {
      const t = adminTok();
      await call("/api/model-accounts", "POST", t, profileBody({ credentialRef: undefined }));
      const revs = count("model_account_profile_revisions");
      const put = await call(url("oai-1"), "PUT", t, { apiKey: KEY });
      expect(put.json).toEqual({ ref: REF, result: "set" });
      expect(count("model_account_profile_revisions")).toBe(revs + 1);
      expect(store().resolve(REF)).toBe(KEY);
      const acct = (await call("/api/model-accounts", "GET", t)).json.accounts[0];
      expect(acct.credentialSet).toBe(true);
    });

    it("refuses bad refs, wrong modes, unknown profiles and bad bodies without writing", async () => {
      const t = adminTok();
      await call("/api/model-accounts", "POST", t, profileBody({ profileId: "Upper-1", credentialRef: undefined }));
      await call("/api/model-accounts", "POST", t, profileBody({ profileId: "badref", credentialRef: SENTINEL }));
      await call("/api/model-accounts", "POST", t, profileBody({ profileId: "plan-1", authMode: "codex-subscription", credentialRef: undefined }));
      await call("/api/model-accounts", "POST", t, profileBody({ profileId: "bed", provider: "bedrock", agent: "claude", authMode: "bedrock", credentialRef: REF }));
      await seedProfile();
      const revs = count("model_account_profile_revisions");
      const cases: Array<[string, unknown, number]> = [
        ["Upper-1", { apiKey: KEY }, 400],
        ["badref", { apiKey: KEY }, 400],
        ["plan-1", { apiKey: KEY }, 400],
        ["bed", { apiKey: KEY }, 400],
        ["nope", { apiKey: KEY }, 404],
        ["oai-1", { apiKey: "" }, 400],
        ["oai-1", { apiKey: "   " }, 400],
        ["oai-1", { apiKey: 5 }, 400],
        ["oai-1", {}, 400],
        ["oai-1", { apiKey: KEY, extra: 1 }, 400],
      ];
      for (const id of ["plan-1", "bed"]) {
        expect((await call(url(id), "DELETE", t)).status).toBe(400);
      }
      for (const [id, body, status] of cases) {
        const r = await call(url(id), "PUT", t, body);
        expect(r.status, id).toBe(status);
        expect(r.raw).not.toContain(KEY);
      }
      expect(count("model_protected_secrets")).toBe(0);
      expect(count("model_account_profile_revisions")).toBe(revs);
    });

    it("answers 503 with fixed text when RUNNER_TOKEN_SECRET is unset", async () => {
      const t = await seedProfile();
      delete process.env.RUNNER_TOKEN_SECRET;
      const r = await call(url("oai-1"), "PUT", t, { apiKey: KEY });
      expect(r.status).toBe(503);
      expect(r.raw).not.toContain(KEY);
      expect(count("model_protected_secrets")).toBe(0);
    });

    it("refuses PUT with 409 and leaves another profile's key alone when the fallback ref is taken", async () => {
      const t = adminTok();
      await call("/api/model-accounts", "POST", t, profileBody({ profileId: "a", credentialRef: "model-account:b" }));
      await call("/api/model-accounts", "POST", t, profileBody({ profileId: "b", credentialRef: undefined }));
      expect(store().write("model-account:b", "sk-synthetic-owner-a" as never).ok).toBe(true);
      const revs = count("model_account_profile_revisions");
      const put = await call(url("b"), "PUT", t, { apiKey: KEY });
      expect(put.status).toBe(409);
      expect(put.raw).not.toContain(KEY);
      expect(store().resolve("model-account:b")).toBe("sk-synthetic-owner-a");
      expect(count("model_account_profile_revisions")).toBe(revs);
      const del = await call(url("b"), "DELETE", t);
      expect(del.status).toBe(200);
      expect(store().resolve("model-account:b")).toBe("sk-synthetic-owner-a");
      expect(count("model_protected_secrets")).toBe(1);
    });

    it("does not treat a non-head revision of another profile as a clash", async () => {
      const t = adminTok();
      await call("/api/model-accounts", "POST", t, profileBody({ profileId: "a", credentialRef: "model-account:b" }));
      await call("/api/model-accounts/a", "PATCH", t, { credentialRef: "model-account:a" });
      await call("/api/model-accounts", "POST", t, profileBody({ profileId: "b", credentialRef: undefined }));
      expect((await call(url("b"), "PUT", t, { apiKey: KEY })).status).toBe(200);
      expect(store().resolve("model-account:b")).toBe(KEY);
    });

    it("keeps a pre-existing row when the revision save fails, and removes a row it created", async () => {
      const t = adminTok();
      await call("/api/model-accounts", "POST", t, profileBody({ credentialRef: undefined }));
      expect(store().write(REF, "sk-synthetic-prior" as never).ok).toBe(true);
      const spy = vi.spyOn(modules.agentConfigStore, "saveAccountProfileRevision").mockImplementation(() => { throw new Error("boom"); });
      const failed = await call(url("oai-1"), "PUT", t, { apiKey: KEY });
      expect(failed.status).toBe(500);
      expect(store().resolve(REF)).toBe("sk-synthetic-prior");
      expect(store().delete(REF).ok).toBe(true);
      expect((await call(url("oai-1"), "PUT", t, { apiKey: KEY })).status).toBe(500);
      expect(count("model_protected_secrets")).toBe(0);
      spy.mockRestore();
      expect(count("key_bindings")).toBe(1);
      expect((await call(url("oai-1"), "DELETE", t)).status).toBe(200);
      expect(count("key_bindings")).toBe(0);
      expect((await call("/api/model-accounts/oai-1", "PATCH", t, { provider: "openrouter", authMode: "openrouter-api-key" })).status).toBe(200);
      expect((await call(url("oai-1"), "PUT", t, { apiKey: KEY })).status).toBe(200);
    });

    it.each(["openai-api-key", "claude-subscription"])("refuses a non-admin with every page granted for %s", async (authMode) => {
      await seedProfile(authMode === "claude-subscription" ? { agent: "claude", provider: "anthropic", authMode } : {});
      accessGrants.savePageGrants(Object.keys(accessGrants.PAGE_ROUTES), "ada@eudoxus.ai");
      const u = userTok();
      expect((await call(url("oai-1"), "PUT", u, { apiKey: KEY })).status).toBe(403);
      expect((await call(url("oai-1"), "DELETE", u)).status).toBe(403);
      expect(count("model_protected_secrets")).toBe(0);
    });
  });

  describe("deleting an account (AII-2628)", () => {
    const KEY = "sk-synthetic-sentinel-2628";
    const REF = "model-account:spare-key";
    const NOT_FOUND = { error: "account profile not found" };
    const NOT_ARCHIVED = { error: "only an archived account can be deleted" };
    const FROM_ENVIRONMENT = { error: "this account is created from the environment and cannot be deleted" };
    const STORED_KEY = { error: "remove the stored key first" };
    const USED = { error: "the account was used and cannot be deleted; keep it archived" };
    const saved = process.env.RUNNER_TOKEN_SECRET;
    beforeEach(() => { process.env.RUNNER_TOKEN_SECRET = "test-runner-token-secret-2628"; });
    afterEach(() => {
      if (saved === undefined) delete process.env.RUNNER_TOKEN_SECRET; else process.env.RUNNER_TOKEN_SECRET = saved;
      vi.restoreAllMocks();
    });

    const url = (id: string) => `/api/model-accounts/${id}`;
    const create = async (t: string, over: Record<string, unknown> = {}) => {
      const body = profileBody({ profileId: "spare-1", credentialRef: undefined, ...over });
      expect((await call("/api/model-accounts", "POST", t, body)).status).toBe(201);
    };
    const patch = async (t: string, body: Record<string, unknown>, id = "spare-1") => {
      expect((await call(url(id), "PATCH", t, body)).status).toBe(200);
    };
    const archive = (t: string, id = "spare-1") => patch(t, { status: "archived" }, id);
    const insertSecret = (ref: string) =>
      dedup.getDb().prepare("INSERT INTO model_protected_secrets VALUES (?, x'00', x'00', x'00', 'k', 1)").run(ref);
    const insertBinding = (ref: string) =>
      dedup.getDb().prepare("INSERT INTO key_bindings VALUES (?, 'openai/openai-api-key', 1)").run(ref);
    const stored = () => JSON.stringify(["model_protected_secrets", "key_bindings"]
      .map((table) => dedup.getDb().prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
    const rows = () => [count("model_account_profiles"), count("model_account_profile_revisions")];
    const logSpy = () => vi.spyOn(console, "log").mockImplementation(() => {});
    const deleteLines = (log: ReturnType<typeof logSpy>) =>
      log.mock.calls.map((args) => args.join(" ")).filter((line) => line.includes("model-account delete"));

    async function expectRefusal(t: string, id: string, status: number, body: Record<string, unknown>) {
      const before = [rows(), stored()];
      const log = logSpy();
      const r = await call(url(id), "DELETE", t);
      expect([r.status, r.json]).toEqual([status, body]);
      expect(deleteLines(log)).toEqual([]);
      expect([rows(), stored()]).toEqual(before);
      log.mockRestore();
    }

    it("deletes a never-used archived account once, logs it and stops listing it", async () => {
      const t = await seed();
      await create(t);
      await archive(t);
      insertSecret("model-account:someone-else");
      insertBinding("model-account:someone-else");
      const before = stored();
      const log = logSpy();
      const r = await call(url("spare-1"), "DELETE", t);
      expect([r.status, r.json]).toEqual([200, { profileId: "spare-1", deleted: true }]);
      expect(deleteLines(log)).toEqual(["[admin] model-account delete actor=ada@eudoxus.ai profile=spare-1"]);
      log.mockRestore();
      expect(rows()).toEqual([1, 1]);
      expect(stored()).toBe(before);
      const list = await call("/api/model-accounts", "GET", t);
      expect(list.json.accounts.map((a: { profileId: string }) => a.profileId)).toEqual(["oai-1"]);
      await expectRefusal(t, "spare-1", 404, NOT_FOUND);
    });

    it("answers 404 for an unknown account", async () => {
      await expectRefusal(adminTok(), "missing", 404, NOT_FOUND);
    });

    it.each(["active", "disabled"])("refuses an %s account", async (status) => {
      const t = adminTok();
      await create(t);
      await patch(t, { status });
      await expectRefusal(t, "spare-1", 409, NOT_ARCHIVED);
    });

    it("answers not archived before the environment and stored-key refusals", async () => {
      const t = adminTok();
      const id = "adopted-env-anthropic-api-key";
      await create(t, { profileId: id });
      insertSecret(`model-account:${id}`);
      await expectRefusal(t, id, 409, NOT_ARCHIVED);
    });

    it("refuses an adopted account, also when it holds a stored key", async () => {
      const t = adminTok();
      const id = "adopted-env-anthropic-api-key";
      await create(t, { profileId: id });
      await archive(t, id);
      insertSecret(`model-account:${id}`);
      await expectRefusal(t, id, 409, FROM_ENVIRONMENT);
    });

    it("refuses a stored key, and deletes the account after the key was removed", async () => {
      const t = adminTok();
      await create(t);
      expect((await call(`${url("spare-1")}/credential`, "PUT", t, { apiKey: KEY })).status).toBe(200);
      await archive(t);
      await expectRefusal(t, "spare-1", 409, STORED_KEY);
      expect((await call(`${url("spare-1")}/credential`, "DELETE", t)).status).toBe(200);
      expect((await call(url("spare-1"), "DELETE", t)).status).toBe(200);
      expect(rows()).toEqual([0, 0]);
    });

    it("refuses a key that was detached with credentialRef null", async () => {
      const t = adminTok();
      await create(t, { credentialRef: REF });
      insertSecret(REF);
      await patch(t, { credentialRef: null, status: "archived" });
      await expectRefusal(t, "spare-1", 409, STORED_KEY);
    });

    it.each([REF, "model-account:spare-1"])("refuses a key binding with no secret at %s", async (ref) => {
      const t = adminTok();
      await create(t, ref === REF ? { credentialRef: REF } : {});
      await archive(t);
      insertBinding(ref);
      await expectRefusal(t, "spare-1", 409, STORED_KEY);
    });

    it("refuses a secret at the fallback reference that no revision names", async () => {
      const t = adminTok();
      await create(t);
      await archive(t);
      insertSecret("model-account:spare-1");
      await expectRefusal(t, "spare-1", 409, STORED_KEY);
    });

    it("finds a key that only an older revision names when revision numbers have a gap", async () => {
      const t = adminTok();
      await create(t);
      const save = (revision: number, status: "active" | "archived", credentialRef?: string) =>
        modules.agentConfigStore.saveAccountProfileRevision({
          profileId: "spare-1", identity: "Spare", revision, agent: "codex", provider: "openai",
          authMode: "openai-api-key", status, metadata: credentialRef ? { credentialRef } : {},
        });
      save(5, "active", REF);
      save(9, "archived");
      insertSecret(REF);
      await expectRefusal(t, "spare-1", 409, STORED_KEY);
    });

    it("refuses a used account, and names a stored key first", async () => {
      const t = await seed();
      await archive(t, "oai-1");
      await expectRefusal(t, "oai-1", 409, USED);
      insertSecret("model-account:oai-1");
      await expectRefusal(t, "oai-1", 409, STORED_KEY);
    });

    it("refuses a non-admin with every page granted and changes nothing", async () => {
      const t = adminTok();
      await create(t);
      await archive(t);
      accessGrants.savePageGrants(Object.keys(accessGrants.PAGE_ROUTES), "ada@eudoxus.ai");
      const before = rows();
      expect((await call(url("spare-1"), "DELETE", userTok())).status).toBe(403);
      expect(rows()).toEqual(before);
    });
  });
});
