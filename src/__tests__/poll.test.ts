// Whole poll() cycles against a test database, with every request leaving the process faked (AII-1544).
// A cycle with nothing to dispatch reaches Restate alone, so these pin what each cycle runs before its deadline.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ConfigModule from "../config.js";
import type * as DeployPolicyModule from "../deploy-policy.js";
import type * as IndexModule from "../index.js";
import type * as LogModule from "../log.js";
import type * as SetupChecksModule from "../setup-checks/index.js";
import type * as StatusModule from "../restate/status.js";
import { makeAppConfig, makeAppendLogEntry, makeAppPrivateKey, makeMapping, makeProvider, makeRegistry } from "./helpers/builders.js";
import { fakeFetch, type Routes } from "./helpers/fake-fetch.js";
import { testDb } from "./helpers/test-db.js";

// Only the reader is faked: the whole-cycle tests must not depend on the disk of the machine.
// `MIN_FREE_BYTES` stays real because `src/kg-refresh.ts` re-exports it.
const disk = vi.hoisted(() => ({
  reading: { state: "pass", freeBytes: 3_000_000_000, totalBytes: 3_000_000_000 } as
    { state: "pass" | "warn" | "fail" | "cannot-verify"; freeBytes: number | null; totalBytes: number | null },
}));

vi.mock("../disk-space.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../disk-space.js")>(),
  readDiskSpace: () => disk.reading,
}));

let config: typeof ConfigModule;
let policy: typeof DeployPolicyModule;
let index: typeof IndexModule;
let checks: typeof SetupChecksModule;
let status: typeof StatusModule;
let log: typeof LogModule;

beforeEach(async () => {
  disk.reading = { state: "pass", freeBytes: 3_000_000_000, totalBytes: 3_000_000_000 };
  ({ config, policy, index, checks, status, log } = (await testDb({
    modules: {
      config: () => import("../config.js"),
      policy: () => import("../deploy-policy.js"),
      index: () => import("../index.js"),
      checks: () => import("../setup-checks/index.js"),
      status: () => import("../restate/status.js"),
      log: () => import("../log.js"),
    },
  })).modules);
  status.setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } });
  vi.spyOn(console, "log").mockImplementation(() => {}).mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {}).mockClear();
});

const SENT = { json: { invocationId: "inv_1", status: "Accepted" } };
// Every cycle refreshes the runner backend cache from Restate first.
const EVERY_CYCLE: Routes = { "POST /ClaudeReviewRepair/orchestrator/tick/send": SENT, "POST /RunnerBackend/fly-machines/get": { json: null }, "POST /DiskSpace/volume/check/send": SENT };
const cycle = () => index.poll(makeAppConfig(), makeRegistry({ provider: makeProvider() }));
const setupCheckPaths = (calls: Array<{ path: string }>) => calls.map((call) => call.path).filter((path) => path.startsWith("/SetupChecks/"));

describe("a poll cycle's setup checks", () => {
  it("sends the runs a project saved since the cycle before needs, and nothing on the first cycle", async () => {
    const fake = fakeFetch({
      ...EVERY_CYCLE,
      "POST /SetupChecks/orchestrator/get": { json: null },
      "POST /SetupChecks/orchestrator/runProject/send": SENT,
      "POST /SetupChecks/orchestrator/runOrchestratorWide/send": SENT,
    }).install();
    await cycle();
    expect(setupCheckPaths(fake.calls)).toEqual(["/SetupChecks/orchestrator/get"]);
    config.upsertMapping("ENG", makeMapping());
    await cycle();
    expect(setupCheckPaths(fake.calls).slice(1)).toEqual(["/SetupChecks/orchestrator/runProject/send", "/SetupChecks/orchestrator/runOrchestratorWide/send"]);
    expect(JSON.parse(fake.calls.find((call) => call.path.endsWith("/runProject/send"))!.body)).toEqual({ project: "ENG" });
  });

  it("reads the stored run each cycle until a read answers, then fills this process's cache from it", async () => {
    const stored = { checkedAt: 5, results: [] };
    const fake = fakeFetch({ ...EVERY_CYCLE, "POST /SetupChecks/orchestrator/get": [{ status: 500, text: "boom" }, { json: stored }] }).install();
    await cycle();
    await cycle();
    await cycle();
    expect(setupCheckPaths(fake.calls)).toEqual(["/SetupChecks/orchestrator/get", "/SetupChecks/orchestrator/get"]);
    await vi.waitFor(() => expect(checks.getCachedSetupCheckRun()).toEqual(stored));
  });
});

describe("a poll cycle's disk check", () => {
  it("sends one check while the disk is low, with no knowledge graph services bound", async () => {
    disk.reading = { state: "warn", freeBytes: 500 * 1024 * 1024, totalBytes: 3 * 1024 * 1024 * 1024 };
    const fake = fakeFetch({
      ...EVERY_CYCLE,
      "POST /SetupChecks/orchestrator/get": { json: null },
      "POST /DiskSpace/volume/check/send": SENT,
    }).install();
    await cycle();
    const diskCalls = fake.calls.filter((call) => call.path === "/DiskSpace/volume/check/send");
    expect(diskCalls).toHaveLength(1);
    expect(diskCalls[0].method).toBe("POST");
  });

  it("sends one check while the disk is healthy", async () => {
    const fake = fakeFetch({
      ...EVERY_CYCLE,
      "POST /SetupChecks/orchestrator/get": { json: null },
    }).install();
    await cycle();
    expect(fake.calls.filter((call) => call.path === "/DiskSpace/volume/check/send")).toHaveLength(1);
  });

  describe("when Restate gives no answer to the check", () => {
    const stuckRestate = () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      fakeFetch({
        ...EVERY_CYCLE,
        "POST /SetupChecks/orchestrator/get": { json: null },
        "POST /DiskSpace/volume/check/send": () => { throw new TypeError("fetch failed"); },
      }).install();
    };

    it("does not shut down through an exit handler that is not armed", async () => {
      stuckRestate();
      for (let i = 0; i < 12; i++) await cycle();
      const shutdown = vi.fn(async () => {});
      // The unarmed handler dropped every exit, and arming does not replay them.
      index.restateExit.arm(shutdown);
      expect(shutdown).not.toHaveBeenCalled();
    });

    it("shuts down with exit code 1 on the tenth cycle through an armed handler, and not before", async () => {
      stuckRestate();
      const shutdown = vi.fn(async () => {});
      index.restateExit.arm(shutdown);
      for (let i = 0; i < 9; i++) await cycle();
      expect(shutdown).not.toHaveBeenCalled();
      await cycle();
      expect(shutdown).toHaveBeenCalledTimes(1);
      expect(shutdown).toHaveBeenCalledWith("restate-exited", 1, true);
    });
  });
});

describe("a poll cycle's late-review sweep", () => {
  it("resubmits nothing, and reads nothing for it, while Restate cannot serve", async () => {
    status.setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "unreachable" } });
    // A finished gap-fill run whose review was never submitted. The sweep reads its PR before submitting, and the hook would refuse a submit itself,
    // so only the sweep's own readiness keeps that read from happening.
    const row = log.appendLog(makeAppendLogEntry({ phase: "gap-analysis", dispatchId: "dispatch-1" }));
    log.updateJobStatus(row, "completed", "external_review_pending", "https://github.com/acme/app/pull/9");
    // The App's key signs, so a sweep that ran would mint a token to read the waiting review's PR: an unrouted request, which fails the test.
    // A key that signs also lets merge reconciliation read the App's bot login, as it does every cycle.
    const fake = fakeFetch({ ...EVERY_CYCLE, "GET /app": { json: { slug: "ai-implement" } } }).install();
    await index.poll(makeAppConfig({ githubAppPrivateKey: makeAppPrivateKey() }), makeRegistry({ provider: makeProvider() }));
    expect(fake.calls.map((call) => call.path)).toEqual(["/RunnerBackend/fly-machines/get", "/app"]);
  });
});

describe("a poll cycle's automatic deploy on the published path", () => {
  const RUNNING = "1111111111111111111111111111111111111111";
  const HEAD = "2222222222222222222222222222222222222222";
  const IMAGE = "ghcr.io/builddownai/ai-implement-orchestrator:testing-2222222";
  // The SelfDeploy object's answer when no deploy is running and the option is off. The poll reads it
  // once before it checks the published image, so every actionable cycle needs this route.
  const NO_DEPLOY = { deploy: null, options: { applyFlyToml: false, buildOnFly: false } };
  // An orchestrator without a knowledge graph, watching testing while it runs an older commit.
  // flyOrchestratorApp and the SelfDeploy object's key are both FLY_APP_NAME in production.
  const deployable = (runningCommit = RUNNING) => makeAppConfig({
    githubAppPrivateKey: makeAppPrivateKey(),
    flyDeployToken: "fly-deploy-token",
    flyOrchestratorApp: "orchestrator",
    selfDeployTarget: { owner: "BuildDownAI", repo: "AI-Implement", branch: "testing", runningCommit },
  });
  const deployableRoutes = () => ({
    ...EVERY_CYCLE,
    "GET /app": { json: { slug: "ai-implement" } },
    "GET /orgs/BuildDownAI/installation": { json: { id: 1, permissions: { contents: "read", statuses: "read" } } },
    "POST /app/installations/1/access_tokens": { json: { token: "installation-token", expires_at: "2099-01-01T00:00:00Z" } },
    "GET /repos/BuildDownAI/AI-Implement/pulls": { json: [] },
    "GET /repos/BuildDownAI/AI-Implement/commits": { json: [{ sha: HEAD }] },
    [`GET /repos/BuildDownAI/AI-Implement/compare/${RUNNING}...${HEAD}`]: { json: { status: "ahead", ahead_by: 1, behind_by: 0 } },
    "POST /SetupChecks/orchestrator/get": { json: null },
  });
  const starts = (fake: ReturnType<typeof fakeFetch>) => fake.calls.filter((call) => call.path === "/SelfDeploy/orchestrator/start");
  const statusReads = (fake: ReturnType<typeof fakeFetch>) => fake.calls.filter((call) => call.path === "/SelfDeploy/orchestrator/status");

  it("starts nothing, and records nothing, until the head's image can be deployed, then starts it once", async () => {
    policy.setDeployPolicy({ autoDeploy: true });
    const fake = fakeFetch({
      ...deployableRoutes(),
      "POST /SelfDeploy/orchestrator/status": { json: NO_DEPLOY },
      // The status lands after the push: none on the first cycle, success on the second.
      [`GET /repos/BuildDownAI/AI-Implement/commits/${HEAD}/statuses`]: [{ json: [] }, { json: [{ context: "orchestrator-image/public", state: "success" }] }],
      "GET /token": { json: { token: "anonymous-token" } },
      "HEAD /v2/builddownai/ai-implement-orchestrator/manifests/testing-2222222": { status: 200 },
      "POST /SelfDeploy/orchestrator/start": { json: { deployId: "deploy-1", commit: HEAD, image: IMAGE, alreadyActive: false } },
    }).install();
    const registry = makeRegistry({ provider: makeProvider() });

    await index.poll(deployable(), registry);
    expect(starts(fake)).toHaveLength(0);
    expect(policy.getLastActedCommit()).toBeNull();

    await index.poll(deployable(), registry);
    expect(starts(fake)).toHaveLength(1);
    expect(JSON.parse(starts(fake)[0].body)).toEqual({ branch: "testing", requestedBy: "auto-deploy" });
    expect(policy.getLastActedCommit()).toBe(HEAD);
    // The published path pauses dispatch now; only a build defers the pause.
    expect(vi.mocked(console.log).mock.calls.flat().filter(line => String(line).includes("[deploy] Auto-deploying")))
      .toEqual([`[deploy] Auto-deploying ${HEAD.slice(0, 7)} — dispatch pauses now`]);

    await index.poll(deployable(), registry);
    expect(starts(fake)).toHaveLength(1);
  });

  it("starts a new head with no published image when buildOnFly is on, and reads no publication status", async () => {
    policy.setDeployPolicy({ autoDeploy: true });
    const fake = fakeFetch({
      ...deployableRoutes(),
      "POST /SelfDeploy/orchestrator/status": { json: { deploy: null, options: { applyFlyToml: false, buildOnFly: true } } },
      "POST /SelfDeploy/orchestrator/start": { json: { deployId: "deploy-1", commit: HEAD, image: IMAGE, alreadyActive: false } },
    }).install();

    await index.poll(deployable(), makeRegistry({ provider: makeProvider() }));

    expect(starts(fake)).toHaveLength(1);
    expect(statusReads(fake)).toHaveLength(1);
    expect(policy.getLastActedCommit()).toBe(HEAD);
    // The build runs before the hold, so the line says the pause comes after it, not now.
    expect(vi.mocked(console.log).mock.calls.flat().filter(line => String(line).includes("[deploy] Auto-deploying")))
      .toEqual([`[deploy] Auto-deploying ${HEAD.slice(0, 7)} — building its images on Fly first`]);
    // No publication status read and no registry probe: the deploy builds the image itself.
    expect(fake.calls.filter((call) => call.path.endsWith("/statuses"))).toEqual([]);
    expect(fake.calls.filter((call) => call.path === "/token" || call.path.startsWith("/v2/"))).toEqual([]);
  });

  it("starts nothing with the option off when no image is published, and records nothing", async () => {
    policy.setDeployPolicy({ autoDeploy: true });
    const fake = fakeFetch({
      ...deployableRoutes(),
      "POST /SelfDeploy/orchestrator/status": { json: NO_DEPLOY },
      [`GET /repos/BuildDownAI/AI-Implement/commits/${HEAD}/statuses`]: { json: [] },
    }).install();

    await index.poll(deployable(), makeRegistry({ provider: makeProvider() }));
    await index.poll(deployable(), makeRegistry({ provider: makeProvider() }));

    expect(starts(fake)).toHaveLength(0);
    expect(policy.getLastActedCommit()).toBeNull();
  });

  it("does nothing while a deploy is active, then starts the newer head once that deploy ends", async () => {
    policy.setDeployPolicy({ autoDeploy: true });
    const HEAD2 = "3333333333333333333333333333333333333333";
    const active = {
      deployId: "deploy-1",
      // A build has no hold yet: the draining record with `building` is what keeps the poll off it.
      phase: "draining", building: true,
      target: { repo: "BuildDownAI/AI-Implement", branch: "testing", commit: HEAD, image: IMAGE, source: "published" },
      requestedBy: "auto-deploy", startedAt: 1, finishedAt: null, reason: null,
    };
    let head = HEAD;
    let status: { deploy: Record<string, unknown> | null; options: { applyFlyToml: boolean; buildOnFly: boolean } } = { deploy: active, options: { applyFlyToml: false, buildOnFly: true } };
    const fake = fakeFetch({
      ...deployableRoutes(),
      "GET /repos/BuildDownAI/AI-Implement/commits": () => ({ json: [{ sha: head }] }),
      [`GET /repos/BuildDownAI/AI-Implement/compare/${RUNNING}...${HEAD2}`]: { json: { status: "ahead", ahead_by: 2, behind_by: 0 } },
      "POST /SelfDeploy/orchestrator/status": () => ({ json: status }),
      "POST /SelfDeploy/orchestrator/start": () => ({ json: { deployId: "deploy-2", commit: head, image: IMAGE, alreadyActive: false } }),
    }).install();
    const registry = makeRegistry({ provider: makeProvider() });

    await index.poll(deployable(), registry);
    expect(starts(fake)).toHaveLength(0);
    expect(policy.getLastActedCommit()).toBeNull();

    // The build finishes into a completed deploy, and a newer commit lands while it was running.
    status = { deploy: { ...active, phase: "succeeded", building: undefined, finishedAt: 2 }, options: status.options };
    head = HEAD2;
    await index.poll(deployable(), registry);

    expect(starts(fake)).toHaveLength(1);
    expect(JSON.parse(starts(fake)[0].body)).toEqual({ branch: "testing", requestedBy: "auto-deploy" });
    expect(policy.getLastActedCommit()).toBe(HEAD2);
  });

  it("retries a newer head when start reports an older deploy already active", async () => {
    policy.setDeployPolicy({ autoDeploy: true });
    const HEAD2 = "3333333333333333333333333333333333333333";
    // The status reads idle, but a deploy started by another caller between that read and our
    // start call is still running an older commit. Leaving HEAD2 recorded as acted on would lose
    // it: the older deploy applies HEAD and the next cycle would skip the newer head forever.
    const fake = fakeFetch({
      ...deployableRoutes(),
      "GET /repos/BuildDownAI/AI-Implement/commits": { json: [{ sha: HEAD2 }] },
      [`GET /repos/BuildDownAI/AI-Implement/compare/${RUNNING}...${HEAD2}`]: { json: { status: "ahead", ahead_by: 2, behind_by: 0 } },
      "POST /SelfDeploy/orchestrator/status": { json: { deploy: null, options: { applyFlyToml: false, buildOnFly: true } } },
      "POST /SelfDeploy/orchestrator/start": [
        { json: { deployId: "deploy-1", commit: HEAD, image: IMAGE, alreadyActive: true } },
        { json: { deployId: "deploy-2", commit: HEAD2, image: IMAGE, alreadyActive: false } },
      ],
    }).install();
    const registry = makeRegistry({ provider: makeProvider() });

    await index.poll(deployable(), registry);
    // The newer head was not consumed by the deploy that will apply an older commit.
    expect(starts(fake)).toHaveLength(1);
    expect(policy.getLastActedCommit()).toBeNull();

    // The older deploy has ended: the newer head starts on the next cycle.
    await index.poll(deployable(), registry);
    expect(starts(fake)).toHaveLength(2);
    expect(JSON.parse(starts(fake)[1].body)).toEqual({ branch: "testing", requestedBy: "auto-deploy" });
    expect(policy.getLastActedCommit()).toBe(HEAD2);
  });

  it("does nothing when the status read fails, warns once, and starts the deploy on the next cycle", async () => {
    policy.setDeployPolicy({ autoDeploy: true });
    const fake = fakeFetch({
      ...deployableRoutes(),
      "POST /SelfDeploy/orchestrator/status": [
        { status: 500, text: "restate unavailable" },
        { json: { deploy: null, options: { applyFlyToml: false, buildOnFly: true } } },
      ],
      "POST /SelfDeploy/orchestrator/start": { json: { deployId: "deploy-1", commit: HEAD, image: IMAGE, alreadyActive: false } },
    }).install();
    const warn = vi.mocked(console.warn);
    warn.mockClear();

    await index.poll(deployable(), makeRegistry({ provider: makeProvider() }));
    expect(starts(fake)).toHaveLength(0);
    expect(policy.getLastActedCommit()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);

    await index.poll(deployable(), makeRegistry({ provider: makeProvider() }));
    expect(starts(fake)).toHaveLength(1);
    expect(policy.getLastActedCommit()).toBe(HEAD);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("reads the SelfDeploy status once per actionable cycle, and still for an acted-on head without a second start or a GitHub read", async () => {
    policy.setDeployPolicy({ autoDeploy: true });
    const registry = makeRegistry({ provider: makeProvider() });
    const acted = fakeFetch({
      ...deployableRoutes(),
      "POST /SelfDeploy/orchestrator/status": { json: { deploy: null, options: { applyFlyToml: false, buildOnFly: true } } },
      "POST /SelfDeploy/orchestrator/start": { json: { deployId: "deploy-1", commit: HEAD, image: IMAGE, alreadyActive: false } },
    }).install();
    // A new head this orchestrator has not acted on: one read, and it starts.
    await index.poll(deployable(), registry);
    expect(statusReads(acted)).toHaveLength(1);
    expect(starts(acted)).toHaveLength(1);

    // A head already acted on still reads the status. With buildOnFly on that read makes the
    // publication check unnecessary, and decideAvailabilityAction refuses a second start, so
    // the cycle neither asks GitHub nor starts another deploy.
    policy.setLastActedCommit(HEAD);
    await index.poll(deployable(), registry);
    expect(statusReads(acted)).toHaveLength(2);
    expect(starts(acted)).toHaveLength(1);
    expect(acted.calls.filter((call) => call.path.endsWith("/statuses"))).toEqual([]);

    // No new head: availability is false, so the status is not read either.
    const same = fakeFetch({
      ...deployableRoutes(),
      "GET /repos/BuildDownAI/AI-Implement/commits": { json: [{ sha: HEAD }] },
      "POST /SelfDeploy/orchestrator/status": { json: NO_DEPLOY },
    }).install();
    await index.poll(deployable(HEAD), registry);
    expect(statusReads(same)).toHaveLength(0);
    expect(starts(same)).toHaveLength(0);
  });

  it("reads a watched owner the App is not installed on with a token from an account it is installed on, then starts the deploy once", async () => {
    // A client's own App: installed on the client's organization, never on BuildDownAI, whose public repository the orchestrator watches.
    policy.setDeployPolicy({ autoDeploy: true });
    const fake = fakeFetch({
      ...EVERY_CYCLE,
      "GET /app": { json: { slug: "client-app" } },
      "GET /orgs/BuildDownAI/installation": { status: 404, json: { message: "Not Found" } },
      "GET /users/BuildDownAI/installation": { status: 404, json: { message: "Not Found" } },
      "GET /app/installations": { json: [{ id: 9, account: { login: "client-org", type: "Organization" }, repository_selection: "selected", permissions: { contents: "write", metadata: "read" }, target_type: "Organization" }] },
      "GET /orgs/client-org/installation": { json: { id: 9, repository_selection: "selected", permissions: { contents: "write", metadata: "read" } } },
      "POST /app/installations/9/access_tokens": { status: 201, json: { token: "client-installation-token", expires_at: "2099-01-01T00:00:00Z" } },
      "GET /repos/BuildDownAI/AI-Implement/commits": { json: [{ sha: HEAD }] },
      [`GET /repos/BuildDownAI/AI-Implement/compare/${RUNNING}...${HEAD}`]: { json: { status: "ahead", ahead_by: 1, behind_by: 0 } },
      "POST /SetupChecks/orchestrator/get": { json: null },
      "POST /SelfDeploy/orchestrator/status": { json: NO_DEPLOY },
      [`GET /repos/BuildDownAI/AI-Implement/commits/${HEAD}/statuses`]: [{ json: [] }, { json: [{ context: "orchestrator-image/public", state: "success" }] }],
      "GET /token": { json: { token: "anonymous-token" } },
      "HEAD /v2/builddownai/ai-implement-orchestrator/manifests/testing-2222222": { status: 200 },
      "POST /SelfDeploy/orchestrator/start": { json: { deployId: "deploy-1", commit: HEAD, image: IMAGE, alreadyActive: false } },
    }).install();
    const registry = makeRegistry({ provider: makeProvider() });

    await index.poll(deployable(), registry);
    await index.poll(deployable(), registry);

    const repositoryReads = fake.calls.filter((call) => call.path.startsWith("/repos/BuildDownAI/AI-Implement/"));
    expect(repositoryReads.length).toBeGreaterThan(0);
    expect(repositoryReads.map((call) => call.headers.get("authorization"))).toEqual(repositoryReads.map(() => "Bearer client-installation-token"));
    expect(fake.calls.filter((call) => call.path === "/SelfDeploy/orchestrator/start")).toHaveLength(1);
  });
});

describe("the late-review hook", () => {
  const input = { dispatchId: "dispatch-2", owner: "acme", repo: "app", prNumber: 9, prUrl: "https://github.com/acme/app/pull/9", gapFill: true as const };

  it("submits LateExternalReview only while Restate can serve", async () => {
    const fake = fakeFetch({ "POST /LateExternalReview/dispatch-2/run/send": SENT }).install();
    status.setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "unreachable" } });
    expect(await index.lateExternalReviewSubmitHook(input)).toBe(false);
    expect(fake.calls).toEqual([]);
    status.setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } });
    expect(await index.lateExternalReviewSubmitHook(input)).toBe(true);
    expect(fake.calls.map((call) => call.path)).toEqual(["/LateExternalReview/dispatch-2/run/send"]);
  });
});

it.each([false, true])("shares the PR list and sends a repair snapshot each poll (failure: %s)", async failFirst => {
  config.upsertMapping("ENG", makeMapping({ owner: "org", repo: "repo", paused: true }));
  const fake = fakeFetch({
    ...EVERY_CYCLE,
    "GET /app": { json: { slug: "ai-implement" } },
    "GET /orgs/org/installation": { json: { id: 1 } },
    "POST /app/installations/1/access_tokens": { json: { token: "token", expires_at: "2099-01-01T00:00:00Z" } },
    "POST /SetupChecks/orchestrator/get": { json: null },
    "GET /repos/org/repo/pulls": { json: [{ number: 42, html_url: "https://github.com/org/repo/pull/42",
      user: { login: "alice" }, head: { ref: "topic", sha: "head" }, base: { ref: "main" },
      draft: false, title: "PR", created_at: "2026-01-01T00:00:00Z" }] },
    "POST /ClaudeReviewRepair/orchestrator/tick/send": failFirst
      ? [() => { throw new Error("review start request failed"); }, SENT]
      : SENT,
  }).install();
  const app = makeAppConfig({ githubAppPrivateKey: makeAppPrivateKey() });
  const registry = makeRegistry({ provider: makeProvider() });
  await index.poll(app, registry);
  await index.poll(app, registry);
  expect(fake.calls.filter(c => c.path === "/repos/org/repo/pulls")).toHaveLength(2);
  expect(fake.calls.filter(c => c.path.startsWith("/ClaudeReviewStart/"))).toHaveLength(0);
  const calls = fake.calls.filter(c => c.path.startsWith("/ClaudeReviewRepair/"));
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call.path).toBe("/ClaudeReviewRepair/orchestrator/tick/send");
    expect(call.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(call.body)).toEqual({ repositories: [{ repository: "org/repo", ref: "main", pulls: [{ number: 42, headSha: "head" }] }] });
  }
});

it.each(["unavailable", "hold", "empty"])("does not send repair while %s", async reason => {
  if (reason !== "empty") config.upsertMapping("ENG", makeMapping({ owner: "org", repo: "repo", paused: true }));
  if (reason === "unavailable") status.setRestateStatus({ registration: { state: "unreachable" } });
  if (reason === "hold") (await import("../deploy-hold.js")).setDeployHold();
  const fake = fakeFetch({ ...EVERY_CYCLE,
    "POST /SetupChecks/orchestrator/get": { json: null },
    "GET /app": { json: { slug: "ai-implement" } },
    "GET /orgs/org/installation": { json: { id: 1 } },
    "POST /app/installations/1/access_tokens": { json: { token: "token", expires_at: "2099-01-01T00:00:00Z" } },
    "GET /repos/org/repo/pulls": { json: [] },
  }).install();
  await cycle();
  expect(fake.calls.filter(c => c.path.startsWith("/ClaudeReviewRepair/"))).toHaveLength(0);
});
