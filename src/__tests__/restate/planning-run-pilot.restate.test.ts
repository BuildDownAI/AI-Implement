// Production-composition proof for the `PlanningRun` workflow (AII-1020), against real Restate and the
// *production* composer `createProductionPlanningRunServices` (src/restate/planning-run-production.ts).
// Real: the composer and its deps, the `PlanningRun` workflow, the ingress client and termination hook of
// planning-run-client.ts, SQLite (`dispatch_admissions`, `dispatch_log`, the mappings table), the admission
// functions, and `remediateFailedJob` (wrapped only to count calls). Simulated: GitHub (the run list, run
// status, cancel, and the installation token) and the launch functions `preparePlanningLaunch` and
// `launchPlanningRun`, which take the place of the dispatch call and write the `dispatch_log` row as the real
// one does. On GitHub Actions the runner callback is the test closing the row and calling the termination hook.
//
// The Fly Machines and local Docker backends (AII-1054) run through the same composer. Simulated there: the
// Fly API (`getMachine`, `destroyMachine`, the runner address), Docker (`inspectLocalContainer`,
// `stopLocalContainer`, the published port), and `launchPlanningSession`, which creates the simulated machine
// or container and writes the `dispatch_log` row (with a machine nonce) as the real one does. Those backends
// are served (AII-2479): the simulated launch also starts a real HTTP/2 endpoint with the real
// `createRunnerService` and the real `runPlanning`, with a fake model call, and the workflow registers it,
// calls it and takes the plan from the call's result through the real intake. No callback is simulated there.
//
// One seam is mocked because the composer hard-codes it: `createPlanningRunWorkflow`, wrapped only to shorten
// the tick, confirm and deadline intervals. Each scenario holds the workflow with `gate` and `waitForStep`.
//
// Run with `npm run test:restate`; excluded from `npm test`.
import { createFakeOrchestratorTools } from "./fake-orchestrator-tools.js";
import type { RestateEnvironment } from "./harness.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The intake of a served runner's result retries for 15 minutes in production; a short seam lets an intake that never works end the run.
const SLOW = { tickMs: 50, confirmTickMs: 50, confirmWindowMs: 60_000, bootstrapMs: 120_000, totalMs: 240_000, stopMarginMs: 60_000, escapeWaitMs: 4_000, escapeTickMs: 100, intakeMaxRetryDurationMs: 1_500 };
const DEADLINE = { tickMs: 50, confirmTickMs: 50, confirmWindowMs: 60_000, bootstrapMs: 120_000, totalMs: 1_500, stopMarginMs: 60_000, escapeWaitMs: 4_000, escapeTickMs: 100, intakeMaxRetryDurationMs: 1_500 };

const sim = vi.hoisted(() => ({
  /** The Restate admin URL a runner deployment registers with, by dispatch id; `defaultAdmin` for a run no test named. */
  adminByDispatch: new Map<string, string>(),
  defaultAdmin: "",
  deploymentAdmin: new Map<string, string>(),
  removedDeployments: [] as string[],
  /** Registration answers `rejected` for this run, as the admin API would refuse the deployment. */
  rejectRegistration: false,
  remediateCalls: 0,
  /** Completion notices the simulated webhook received. */
  notices: [] as unknown[],
  /** Effects (`outcome`) that run, then throw once: a retry must not count twice. */
  failAfterEffect: new Set<string>(),
  /** The intervals the next composed workflow uses. */
  timing: {} as Record<string, number>,
  /** The Restate ingress that `dispatchPlanning` (which passes no URL) reaches. */
  ingressUrl: "",
}));

// The registration and the removal reach the admin API of the environment that runs the workflow, not the fixed sidecar port.
vi.mock("../../restate/admin-api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../restate/admin-api.js")>();
  return {
    ...actual,
    registerRunnerDeployment: async (uri: string, name: string, deps: Parameters<typeof actual.registerRunnerDeployment>[2] = {}) => {
      if (sim.rejectRegistration) return { ok: false as const, reason: "rejected" as const, status: 400 };
      const admin = sim.adminByDispatch.get(name.replace(/^Runner_/, "")) ?? sim.defaultAdmin;
      const result = await actual.registerRunnerDeployment(uri, name, { ...deps, adminBaseUrl: admin });
      if (result.ok) sim.deploymentAdmin.set(result.deploymentId, admin);
      return result;
    },
    removeDeployment: async (id: string, deps: Parameters<typeof actual.removeDeployment>[1] = {}) => {
      sim.removedDeployments.push(id);
      return actual.removeDeployment(id, { ...deps, adminBaseUrl: sim.deploymentAdmin.get(id) });
    },
  };
});
vi.mock("../../fly-machines.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../fly-machines.js")>()),
  getMachineRunnerAddress: async (_token: string, _app: string, id: string) => (simRunners.hideUri ? null : simRunners.uris.get(id) ?? null),
  getMachine: async (_token: string, _app: string, id: string) => backends.flyGet(id),
  listMachines: async () => [...backends.names].map(([name, id]) => ({ id, name })),
  destroyMachine: async (_token: string, _app: string, id: string) => backends.flyDestroy(id),
}));
vi.mock("../../local-docker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../local-docker.js")>()),
  readPublishedPort: async (id: string) => {
    const uri = simRunners.hideUri ? undefined : simRunners.uris.get(id);
    return uri ? Number(new URL(uri).port) : null;
  },
  inspectLocalContainer: async (id: string) => backends.dockerInspect(id),
  findLocalContainerIdByName: async (name: string) => backends.names.get(name) ?? null,
  stopLocalContainer: async (id: string) => backends.dockerStop(id),
  removeLocalContainer: async (id: string) => backends.dockerRemove(id),
}));
vi.mock("../../notify.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../notify.js")>()),
  notifyCompletion: async (_type: string, _url: string, payload: unknown) => { sim.notices.push(payload); },
  notifyText: async () => {},
}));

vi.mock("../../workflow-probe.js", () => ({
  resolveWorkflowContract: async () => "envelope",
  // Planning preparation probes the full capabilities (private transport, AII-983); an envelope without the marker.
  resolveWorkflowCapabilities: async () => ({
    contract: "envelope", supportsRunPublicationToken: false, supportsAttemptCorrelation: false, supportsPrivateRunConfig: false,
  }),
}));
vi.mock("../../planning-context.js", () => ({ buildPlanningContextInputs: async () => ({}) }));
vi.mock("../../github-app-auth.js", async () => {
  const { makeScopedInstallationToken } = await import("../helpers/builders.js");
  return {
    getInstallationToken: async () => "sim-gh-token",
    getScopedInstallationToken: async () => makeScopedInstallationToken(),
  };
});
vi.mock("../../github.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../github.js")>()),
  getWorkflowRunStatus: (...args: [string, string, string, number]) => gh.status(args[3]),
  cancelWorkflowRun: async (...args: [string, string, string, number]) => {
    gh.cancelCalls.push(args[3]);
    // A cancelled run completes, as GitHub's does.
    const run = gh.runs.find((r) => r.id === args[3]);
    if (run) run.status = "completed";
    return true;
  },
}));
vi.mock("../../stuck-watchdog.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../stuck-watchdog.js")>();
  return {
    ...actual,
    remediateFailedJob: async (...args: Parameters<typeof actual.remediateFailedJob>) => {
      sim.remediateCalls++;
      await actual.remediateFailedJob(...args);
    },
  };
});
vi.mock("../../restate/planning-run-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../restate/planning-run-client.js")>();
  return {
    ...actual,
    createPlanningRunIngressClient: (url?: string, deps?: Parameters<typeof actual.createPlanningRunIngressClient>[1]) =>
      actual.createPlanningRunIngressClient(url ?? sim.ingressUrl, deps),
  };
});
vi.mock("../../restate/planning-run-workflow.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../restate/planning-run-workflow.js")>();
  return {
    ...actual,
    createPlanningRunWorkflow: (deps: Parameters<typeof actual.createPlanningRunWorkflow>[0]) =>
      actual.createPlanningRunWorkflow({
        ...deps,
        // The real finishJob, then one throw: Restate retries the finish-job / finish-job-deadline step.
        finishJob: async (dispatchId, outcome) => {
          await deps.finishJob(dispatchId, outcome);
          if (outcome.kind !== "cancelled" && sim.failAfterEffect.delete("finish")) throw new Error("injected: the finish effect ran, then the step failed");
        },
        ...sim.timing,
      }),
  };
});

import { getDb } from "../../dedup.js";
import { acquireDispatch, canDispatch } from "../../dispatch-gate.js";
import { selectIssuesToDispatch } from "../../poll-selection.js";
import { dispatchPlanning, dispatchSession, reportTerminalJob } from "../../index.js";
import { preparePlanningLaunch } from "../../planning-launch.js";
import { resolveRunnerImageForDispatch } from "../../repo-image.js";
import { resetRestateStatus, setRestateStatus } from "../../restate/status.js";
import { getMappings, initMappingsTable } from "../../config.js";
import { JiraApiError } from "../../providers/jira-client.js";
import { initDispatchBreakerTable, isParked, recordDispatchFailure } from "../../dispatch-breaker.js";
import { acquire, read as readAdmission, releaseHeldReservation, reconcileTerminalCallbackAdmissions, sweepStaleAdmissions } from "../../dispatch-admission.js";
import { appendLog, getJobByDispatchId, getStuckAttempts, initLogTable, updateJobStatus } from "../../log.js";
import { getStepRecord, initStepLogTable } from "../../step-log.js";
import { planningSessionName } from "../../planning-launch.js";
import { PLANNING_RUN_TITLE_PREFIX, createProductionPlanningRunServices } from "../../restate/planning-run-production.js";
import { createPlanningAdmissionTerminationHook, createPlanningRunIngressClient } from "../../restate/planning-run-client.js";
import type { PlanningRunInput, PlanningRunStatusResult } from "../../restate/planning-run-workflow.js";
import { createReviewFixAdminFacade } from "../../review-fix-admin-facade.js";
import { SqliteReviewFixAttemptStore } from "../../review-fix-attempt-store.js";
import { listActiveRestateReviewFixPrs, queueReviewFixCancellationForClosedPr } from "../../review-fix-close.js";
import { mintPreparedReviewFixToken, mintRunToken } from "../../runner-tokens.js";
import { handleRunnerResult } from "../../runner-callback.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as http2 from "node:http2";
import { createEndpointHandler } from "@restatedev/restate-sdk/node";
import { createRunnerService } from "../../runner-service.js";
import { runPlanning } from "../../run-planning.js";
import { EXPECTED, fakeClient, makeGrant, makeSnapshot } from "../helpers/fixtures/configured-run.js";
import { encodeTrustedRunConfig } from "../../run-config.js";
import { recordedKgSearchRow } from "../helpers/fixtures/kg-search.js";
import type { InvokeParams, LLMResult } from "../../pipeline/types.js";
import { VARIANTS, journalEntries, journalEntryNames, journalText, journaledRunResult, callWorkflow, cancelInvocation, eventually, killInvocation, queryInvocations, gate, startRetryEnabled, startVariants, stopAll, waitForStep, type Gate } from "./harness.js";

const OWNER = "TestOrg";
const REPO = "test-repo";
const TEAM = "PLT";
const realFetch = globalThis.fetch;

interface SimRun { id: number; title: string; createdAt: string; status: string }

/** The simulated GitHub, reset per scenario. */
const gh = {
  runs: [] as SimRun[],
  cancelCalls: [] as number[],
  /** When set, `.ai-implement/image.yml` names an image outside the allowlist. */
  evilImage: false,
  statusReads: [] as number[],
  /** Holds the first run-status read of a scenario until the test releases it. */
  statusGate: undefined as Gate | undefined,
  nextRunId: 5_000,
  /** Holds the first run-list read (the `dispatch` step's lookup, after `reserve`) until the test releases it. */
  listGate: undefined as Gate | undefined,
  /** The first run-list read after the gate throws once, as a crash of the step would. */
  failNextList: false,
  /** The status every run-list read answers instead of the runs: 404 for a workflow file the repository lacks. */
  listStatus: undefined as number | undefined,
  async status(runId: number): Promise<{ status: string; conclusion: string | null; html_url: string } | null> {
    this.statusReads.push(runId);
    const g = this.statusGate;
    if (g && !g.isReached()) await g.wait();
    const run = this.runs.find((r) => r.id === runId);
    return run ? { status: run.status, conclusion: null, html_url: `https://github.test/run/${runId}` } : null;
  },
  reset() {
    this.runs = []; this.cancelCalls = []; this.statusReads = []; this.statusGate = undefined; this.listGate = undefined; this.failNextList = false; this.listStatus = undefined; this.nextRunId = 5_000;
  },
};

/** The simulated Fly API and Docker, reset per scenario. A machine or container runs until it is stopped. */
const backends = {
  machines: new Map<string, "started" | "destroyed">(),
  containers: new Map<string, boolean>(),
  created: 0,
  /** Machine / container name to id, as the Fly list and `docker inspect <name>` would answer. */
  names: new Map<string, string>(),
  /** The launch creates the machine or container, then throws before the dispatch row records its id. */
  crashBeforeRow: false,
  destroyCalls: [] as string[],
  stopCalls: [] as string[],
  removeCalls: [] as string[],
  /** Set to make `docker inspect` fail with this message. */
  inspectError: undefined as string | undefined,
  /** The launch writes its row and creates the machine, then throws once (the acknowledgement is lost). */
  crashNextLaunch: false,
  neverStarted: false,
  async flyGet(id: string) {
    const state = this.machines.get(id);
    if (!state) throw new Error(`Failed to get machine ${id} (404): not found`);
    return { id, state, events: (this.neverStarted ? ["launch", "promote", "launch", "destroy"] : ["start"]).map(type => ({ type })) };
  },
  /** Parks the first machine destroy (the `cleanup` step on Fly) until the test releases it. */
  destroyGate: undefined as Gate | undefined,
  async flyDestroy(id: string) {
    this.destroyCalls.push(id);
    const g = this.destroyGate;
    if (g && !g.isReached()) await g.wait();
    this.machines.set(id, "destroyed");
  },
  async dockerInspect(id: string) {
    if (this.inspectError) throw new Error(this.inspectError);
    const running = this.containers.get(id);
    if (running === undefined) throw new Error(`Failed to inspect local Docker runner ${id}: Error: No such container: ${id}`);
    return { status: running ? "running" : "exited", running, exitCode: running ? null : 0 };
  },
  async dockerStop(id: string) {
    this.stopCalls.push(id);
    this.containers.set(id, false);
  },
  /** `docker rm -f`: the container is gone afterwards, and `docker inspect` says so. */
  async dockerRemove(id: string) {
    this.removeCalls.push(id);
    this.containers.delete(id);
  },
  reset() {
    this.machines.clear(); this.containers.clear(); this.created = 0; this.names.clear(); this.crashBeforeRow = false; this.destroyCalls = []; this.stopCalls = []; this.removeCalls = [];
    this.neverStarted = false;
    this.inspectError = undefined; this.crashNextLaunch = false; this.destroyGate = undefined;
  },
};
const NONCE = "nonce-must-not-leak";

/** What the simulated planning model does once a test releases the runner's gate. */
type RunnerBehavior = "plan" | "model-failure" | "crash" | "invalid-result";

/**
 * The simulated runner of a served launch (AII-2479): a real HTTP/2 Restate endpoint with the real
 * `createRunnerService` and the real `runPlanning`. Only the model call (`executor`) is fake. The run
 * holds at its gate until the test calls `finish`.
 */
/** The `orchestratorTools` service of the strict-variant environment: every search of a served runner's study lands here. */
const orchestratorToolsFake = createFakeOrchestratorTools();

const simRunners = {
  uris: new Map<string, string>(),
  gates: new Map<string, Gate>(),
  /** Dispatch ids whose runner saw its call cancelled and left. */
  cancelled: new Set<string>(),
  closers: [] as Array<() => Promise<void>>,
  /** The runner address is not available (a machine that has not got its address; a container with no published port). */
  hideUri: false,
  behavior: "plan" as RunnerBehavior,
  /** The model calls the fake executor served. */
  modelCalls: [] as string[],
  /** A configured run (a Codex planning snapshot, fake model calls) that studies the issue before it plans (AII-2491). */
  study: undefined as undefined | { answers: string[]; calls: InvokeParams[]; profiles: string[]; holdCheck?: Gate; corrects?: boolean; failProfile?: string },
  async start(dispatchId: string, backendId: string): Promise<void> {
    const resultGate = gate(`runner ${dispatchId}`);
    this.gates.set(dispatchId, resultGate);
    const workspaceDir = mkdtempSync(join(tmpdir(), "planning-pilot-"));
    const behavior = this.behavior;
    const service = createRunnerService({
      runId: dispatchId,
      env: { RUNNER_PHASE: "planning" } as NodeJS.ProcessEnv,
      runPlanning: async (options) => {
        await resultGate.wait();
        if (behavior === "crash") throw new Error("the planning process crashed");
        if (behavior === "invalid-result") {
          await options.resultSink?.({ phase: "planning", outcome: "success", comments: "not a list" } as never);
          return { exitCode: 0 };
        }
        const study = simRunners.study;
        if (study) {
          const snapshot = makeSnapshot();
          snapshot.stages.planning = { agent: "codex", provider: "openai", model: "gpt-plan", accountProfileId: "p-plan", invocationTimeoutMs: 1000 };
          snapshot.profiles.planning = { id: "p-plan", identity: "a", revision: 1, agent: "codex", provider: "openai", authMode: "openai-api-key" };
          // AII-2525: the planning A/B row's other account is frozen beside the snapshot and bound in the grant.
          // The study and the plan keep the planner's row; only the check selects this entry, for its one call.
          const otherRow = {
            accountProfileId: "p-check", profileRevision: 1, agent: "codex" as const, provider: "openai" as const,
            authMode: "openai-api-key" as const, model: "gpt-check", otherRow: true as const,
          };
          const bindings = [
            ...makeGrant(snapshot).bindings,
            { stage: "planning" as const, profileId: "p-check", profileRevision: 1, authMode: "openai-api-key" as const },
          ];
          const env: Record<string, string> = {
            AI_IMPLEMENT_RUN_CONFIG: encodeTrustedRunConfig({
              v: 1,
              issue: { id: "i-study", identifier: "PLT-STUDY", title: "Study me", description: "D" },
              runnerPhase: "planning",
              runnerCallbackUrl: "http://cb.test/cb",
              agentConfig: snapshot,
              accountFallbacks: { planning: [otherRow] },
              credentials: { version: 1, modelAuthGrant: makeGrant(snapshot, { expiresAt: Date.now() + 3_600_000, bindings }) },
            }),
            AI_IMPLEMENT_MODEL_AUTH_DISPATCH_ID: EXPECTED.dispatchId,
            AI_IMPLEMENT_MODEL_AUTH_PROJECT_KEY: EXPECTED.projectKey,
            AI_IMPLEMENT_MODEL_AUTH_BACKEND: EXPECTED.backend,
            AI_IMPLEMENT_MODEL_AUTH_URL: "https://orchestrator.invalid/model-auth",
            AI_IMPLEMENT_MODEL_AUTH_ROOT: workspaceDir,
          };
          const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
          Object.assign(process.env, env);
          try {
            return await runPlanning({
              ...options,
              workspaceDir,
              configured: {
                modelAuthClient: fakeClient(),
                createCodex: (profileId) => ({
                  invoke: async (p: InvokeParams): Promise<LLMResult> => {
                    study.calls.push(p);
                    study.profiles.push(profileId);
                    // A new failure object for every call: the executor writes `accountFallback` on the object it gets.
                    if (profileId === study.failProfile) {
                      return {
                        stdout: "", exitCode: 1, tokensUsed: 0,
                        failure: { category: "auth", code: "ACCOUNT_USAGE_LIMIT", stage: "planning", attempt: 1, retryable: false, message: "usage limit", evidence: { truncated: false } },
                      };
                    }
                    if (p.callKind === "plan") {
                      mkdirSync(join(workspaceDir, "ai-output", "comments"), { recursive: true });
                      writeFileSync(join(workspaceDir, "ai-output", "comments", "01-plan.md"), `The plan for ${dispatchId}`);
                      return { stdout: "", exitCode: 0, tokensUsed: 1 };
                    }
                    if (p.callKind === "plan-check") {
                      // A held check lets the test kill the invocation while it is in flight.
                      if (study.holdCheck) await study.holdCheck.wait();
                      if (study.corrects) {
                        writeFileSync(join(workspaceDir, "ai-output", "comments", "01-plan.md"), `The corrected plan for ${dispatchId}`);
                      }
                      return { stdout: "", exitCode: 0, tokensUsed: 1 };
                    }
                    return { stdout: study.answers[study.calls.length - 1] ?? "", exitCode: 0, tokensUsed: 1 };
                  },
                }),
              },
            });
          } finally {
            for (const [k, v] of Object.entries(before)) {
              if (v === undefined) delete process.env[k]; else process.env[k] = v;
            }
          }
        }
        return runPlanning({
          ...options,
          workspaceDir,
          executor: async (prompt, _args, cwd) => {
            simRunners.modelCalls.push(prompt);
            if (behavior === "model-failure") return { status: 1, stdout: "", stderr: "the model refused" };
            mkdirSync(join(cwd, "ai-output", "comments"), { recursive: true });
            writeFileSync(join(cwd, "ai-output", "comments", "01-plan.md"), `The plan for ${dispatchId}`);
            return { status: 0, stdout: "", stderr: "" };
          },
        });
      },
    });
    const sessions = new Set<http2.ServerHttp2Session>();
    const server = http2.createServer(createEndpointHandler({ services: [service] }));
    server.on("session", (session) => { sessions.add(session); session.on("close", () => sessions.delete(session)); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing runner address");
    this.uris.set(backendId, `http://127.0.0.1:${address.port}`);
    this.closers.push(async () => {
      resultGate.release();
      await new Promise<void>((resolve) => { server.close(() => resolve()); for (const session of sessions) session.destroy(); });
      rmSync(workspaceDir, { recursive: true, force: true });
    });
  },
  /** The runner's model returns: the call answers with its result. */
  finish(dispatchId: string): void {
    const g = this.gates.get(dispatchId);
    if (!g) throw new Error(`no simulated runner for ${dispatchId}`);
    g.release();
  },
  async reset(): Promise<void> {
    for (const close of this.closers.splice(0)) await close();
    this.uris.clear(); this.gates.clear(); this.cancelled.clear(); this.modelCalls = []; this.study = undefined;
    this.hideUri = false; this.behavior = "plan";
  },
};

/** Per-scenario launch behaviour. */
const launches: string[] = [];
let launchAckLost = false;
/** The launch's dispatch is refused, as GitHub refuses one for a workflow file the repository lacks. */
let launchRefused = false;
/** Parks the launch call of `launchPlanningRun` before it creates the run. */
let launchGate: Gate | undefined;
/** Parks the `reserve` step after it took the reservation. */
let reserveGate: Gate | undefined;
const clearedIssues: string[] = [];
/** Tracker status by issue id, as a Jira-style tracker holds it; the poll decision buckets on it. */
const trackerStatus = new Map<string, string>();
const planningFailedCalls: Array<{ issueId: string; reason: string }> = [];
const planCompleteCalls: Array<{ issueId: string; opts: { awaitApproval: boolean } }> = [];
let failPlanningFailed = false;
const comments: string[] = [];
/** Run tokens the simulated launch minted, by dispatch id (the real launch mints them in `buildPlanningLaunch`). */
const mintedTokens = new Map<string, string>();
const JIRA_TOKEN_SECRET = "jira-planning-token-secret-with-entropy";
const issues = new Map<string, { id: string; identifier: string; title: string; scopeKey: string; nativeStatus: string }>();

describe("Restate PlanningRun pilot: production-composition proof", () => {
  let environments: Map<string, RestateEnvironment>;
  let deadlineEnvironments: Map<string, RestateEnvironment>;
  let counter = 0;

  beforeAll(async () => {
    getDb();
    initLogTable();
    initStepLogTable();
    initMappingsTable();
    initDispatchBreakerTable();
    getDb().prepare(`
      INSERT OR REPLACE INTO mappings (team_key, owner, repo, workflow_file, default_branch, max_in_progress_ai_issues, planning_workflow_file)
      VALUES (?, ?, ?, 'claude-implement.yml', 'main', 10, 'claude-plan.yml')
    `).run(TEAM, OWNER, REPO);

    // Only the GitHub REST reads of the composer are simulated; the harness and the ingress client use the real fetch.
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (!href.startsWith("https://api.github.com/")) return realFetch(url as never, init);
      if (href.endsWith("/contents/.ai-implement/image.yml")) {
        if (!gh.evilImage) return new Response("not found", { status: 404 });
        const content = Buffer.from("image: evil.example/runner:1\n").toString("base64");
        return new Response(JSON.stringify({ type: "file", encoding: "base64", content }), { status: 200 });
      }
      if (!href.includes(`/repos/${OWNER}/${REPO}/actions/workflows/claude-plan.yml/runs`)) throw new Error(`unexpected GitHub call ${href}`);
      const listGate = gh.listGate;
      if (listGate && !listGate.isReached()) await listGate.wait();
      if (gh.failNextList) {
        gh.failNextList = false;
        throw new Error("injected crash: the dispatch step died after the reservation");
      }
      if (gh.listStatus !== undefined) return new Response(JSON.stringify({ message: "Not Found" }), { status: gh.listStatus });
      return new Response(JSON.stringify({
        workflow_runs: gh.runs.map((r) => ({ id: r.id, display_title: r.title, created_at: r.createdAt })),
      }), { status: 200, headers: { "content-type": "application/json" } });
    });

    const provider = {
      id: "linear",
      findByKey: async (key: string) => {
        const found = issues.get(key);
        // Jira answers an empty scopeKey from `findByKey` on purpose.
        return found && key.startsWith("PLT-JIRA") ? { ...found, scopeKey: "" } : found ?? null;
      },
      clearWorkingState: async (issueId: string) => { clearedIssues.push(issueId); return true; },
      markPlanComplete: async (issueId: string, _scopeKey: string, opts: { awaitApproval: boolean }) => {
        planCompleteCalls.push({ issueId, opts });
        trackerStatus.set(issueId, opts.awaitApproval ? "Awaiting Approval" : "Plan Approved");
      },
      markPlanningFailed: async (issueId: string, _scopeKey: string, reason: string) => {
        planningFailedCalls.push({ issueId, reason });
        if (failPlanningFailed) throw new Error("injected: tracker down");
        trackerStatus.set(issueId, "Planning Failed");
        comments.push(`Planning failed: ${reason}`);
        return true;
      },
      issueUrl: (issue: { identifier: string }) => `https://tracker.test/${issue.identifier}`,
      postComment: async (_issueId: string, body: string) => { comments.push(body); },
    };
    const outcomeConfig = { notifyType: "slack", notifyWebhookUrl: "https://hooks.test/notify" } as never;
    const outcomeRegistry = { forMapping: async () => provider } as never;
    const compose = () => createProductionPlanningRunServices({
      config: { githubAppId: "1", githubAppPrivateKey: "k", notifyType: "slack", notifyWebhookUrl: null, flySessionsToken: "fly-token", flySessionsApp: "fly-app" } as never,
      resolveProvider: async () => provider as never,
      resolveRunnerImage: async () => undefined,
      fireBreakerTrip: async () => {},
      preparePlanningLaunch: (async () => ({
        ghToken: "sim-gh-token", runnerImage: undefined, planningSentBaseBranch: false, planningContract: "envelope", planningDispatchInputs: {},
      })) as never,
      launchPlanningRun: (async (args: { issue: { id: string; identifier: string; title: string; scopeKey: string; nativeStatus: string }; dispatchId: string; admissionGeneration: number }) => {
        launches.push(args.issue.identifier);
        if (launchGate) await launchGate.wait();
        // The real function writes no row for a refused dispatch, and answers `rejected`.
        if (launchRefused) return { outcome: "rejected" };
        // As `buildPlanningLaunch` does: the token carries the issue's scopeKey as its mapping key.
        mintedTokens.set(args.dispatchId, mintRunToken({
          issueId: args.issue.id, mappingTeamKey: args.issue.scopeKey, phase: "planning", dispatchId: args.dispatchId,
          ttlSeconds: 600, secret: JIRA_TOKEN_SECRET,
        }).token);
        // The real function writes the row after the dispatch call succeeds.
        appendLog({
          issueId: args.issue.id, issueIdentifier: args.issue.identifier, issueTitle: args.issue.title, teamKey: args.issue.scopeKey,
          repo: `${OWNER}/${REPO}`, dispatchId: args.dispatchId, admissionGeneration: args.admissionGeneration,
          executionMode: "github-actions", phase: "planning",
        });
        // A GitHub run created by the dispatch, titled by the workflow's run-name.
        const run: SimRun = {
          id: gh.nextRunId++, title: `${PLANNING_RUN_TITLE_PREFIX}${args.issue.identifier}`,
          createdAt: new Date().toISOString(), status: "in_progress",
        };
        gh.runs.push(run);
        // Acknowledgement lost: the dispatch happened but no run id came back, so the workflow binds by title.
        return launchAckLost ? { outcome: "unknown" } : { outcome: "accepted", runId: run.id };
      }) as never,
      launchPlanningSession: (async (args: { issue: { id: string; identifier: string; title: string; scopeKey: string }; execPath: "fly-machines" | "local-docker"; reservation: { dispatchId: string; admission: { admissionGeneration: number } } }) => {
        launches.push(args.issue.identifier);
        const id = `${args.execPath === "fly-machines" ? "m" : "c"}-${++backends.created}`;
        if (args.execPath === "fly-machines") backends.machines.set(id, "started");
        else backends.containers.set(id, true);
        // Named from the dispatch id, as the real owned launch names it.
        backends.names.set(planningSessionName(args.reservation.dispatchId), id);
        // The runner is served: it exists once the machine does, even when the launch call then crashes.
        await simRunners.start(args.reservation.dispatchId, id);
        if (backends.crashBeforeRow) {
          backends.crashBeforeRow = false;
          throw new Error("injected crash: the machine exists, the row never recorded its id");
        }
        // The real function writes the row, with the machine id and nonce, once the launch call returned.
        appendLog({
          issueId: args.issue.id, issueIdentifier: args.issue.identifier, issueTitle: args.issue.title, teamKey: args.issue.scopeKey,
          repo: `${OWNER}/${REPO}`, dispatchId: args.reservation.dispatchId, admissionGeneration: args.reservation.admission.admissionGeneration,
          executionMode: args.execPath, phase: "planning", machineId: id, machineNonce: NONCE,
        });
        if (backends.crashNextLaunch) {
          backends.crashNextLaunch = false;
          throw new Error("injected crash: the launch committed, the caller never observed it");
        }
        return { outcome: "accepted", machineId: id, executionMode: args.execPath };
      }) as never,
      reportTerminalJob: async (job) => {
        await reportTerminalJob(outcomeConfig, outcomeRegistry, job, { ownerCall: true });
        if (sim.failAfterEffect.delete("outcome")) throw new Error("injected: the outcome effect ran, then the step failed");
      },
      sessionDeps: {} as never,
      afterReserve: async () => { if (reserveGate) await reserveGate.wait(); },
    });
    sim.timing = SLOW;
    environments = await startVariants([...compose().services, orchestratorToolsFake.service]);
    sim.timing = DEADLINE;
    deadlineEnvironments = await startVariants([...compose().services, createFakeOrchestratorTools().service]);
    sim.defaultAdmin = environments.get("strict")!.adminAPIBaseUrl();
    // The runner reads its issue from the environment when no envelope is given.
    vi.stubEnv("ISSUE_ID", "issue-sim");
    vi.stubEnv("ISSUE_IDENTIFIER", "PLT-SIM");
    vi.stubEnv("ISSUE_TITLE", "Simulated planning issue");
    vi.stubEnv("ISSUE_DESCRIPTION", "Plan it");
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await simRunners.reset();
    await Promise.all([stopAll(environments), stopAll(deadlineEnvironments)]);
  });

  beforeEach(async () => {
    await simRunners.reset();
    sim.removedDeployments = [];
    sim.rejectRegistration = false;
    gh.reset();
    backends.reset();
    launches.length = 0;
    clearedIssues.length = 0;
    trackerStatus.clear();
    planningFailedCalls.length = 0;
    planCompleteCalls.length = 0;
    failPlanningFailed = false;
    comments.length = 0;
    sim.notices = [];
    sim.failAfterEffect = new Set();
    launchAckLost = false;
    launchRefused = false;
    launchGate = undefined;
    reserveGate = undefined;
    sim.remediateCalls = 0;
    getDb().prepare("DELETE FROM dispatch_log").run();
  });

  const labels = VARIANTS.map(([label]) => label);

  function baseUrl(label: string, envs: Map<string, RestateEnvironment> = environments): string {
    const env = envs.get(label);
    if (!env) throw new Error(`missing Restate variant ${label}`);
    return env.baseUrl();
  }

  /** Submits the run; the workflow takes the reservation in its first step. */
  async function dispatch(
    label: string, identifier: string,
    backend: PlanningRunInput["backend"] = "github-actions", envs: Map<string, RestateEnvironment> = environments,
  ) {
    const dispatchId = `plan-${label}-${counter++}`;
    const issue = { id: `id-${dispatchId}`, identifier, title: `Issue ${identifier}`, scopeKey: TEAM, nativeStatus: "Todo" };
    issues.set(identifier, issue);
    trackerStatus.set(issue.id, "Ready");
    const url = baseUrl(label, envs);
    sim.adminByDispatch.set(dispatchId, envs.get(label)!.adminAPIBaseUrl());
    const client = createPlanningRunIngressClient(url);
    const input: PlanningRunInput = {
      dispatchId, teamKey: TEAM, issueId: issue.id, issueIdentifier: identifier, planningContext: {}, backend,
    };
    expect(await client.submit(dispatchId, input)).toEqual({ status: "accepted" });
    const read = () => callWorkflow<PlanningRunStatusResult>(url, "PlanningRun", dispatchId, "status");
    // The reservation exists once the workflow passed `reserve`.
    await eventually(() => read(), (st) => st.step !== null && st.step !== "reserve", { label: `${dispatchId} past reserve` });
    const hook = createPlanningAdmissionTerminationHook({
      ingress: client,
    });
    return { dispatchId, issue, read, hook };
  }

  const released = (dispatchId: string) => readAdmission(dispatchId)?.releasedAt != null;
  async function untilReleased(dispatchId: string): Promise<void> {
    await eventually(() => released(dispatchId), (ok) => ok, { label: `reservation ${dispatchId} released`, timeoutMs: 20_000 });
  }

  /** One poll decision as `poll()` makes it: bucket the issues by tracker status like `fetchAIImplementSnapshot`
   *  (`Ready` plans, `Plan Approved` implements), then select with the real gate. */
  function pollDispatches(issueId: string): { planning: number; implementation: number } {
    const status = trackerStatus.get(issueId);
    const issue = [...issues.values()].find((i) => i.id === issueId)!;
    const needsPlanning = status === "Ready" ? [issue] : [];
    const readyForImplementation = status === "Plan Approved" ? [issue] : [];
    const planningIds = new Set(needsPlanning.map((i) => i.id));
    const mappings = getMappings();
    const selected = selectIssuesToDispatch(
      [...readyForImplementation, ...needsPlanning] as never, mappings, {},
      (id) => !canDispatch({
        issueId: id, kind: planningIds.has(id) ? "planning" : "implementation", teamKey: TEAM,
        maxInProgressAiIssues: mappings[TEAM].maxInProgressAiIssues,
      }).ok,
    );
    return {
      planning: selected.filter((i) => planningIds.has(i.id)).length,
      implementation: selected.filter((i) => !planningIds.has(i.id)).length,
    };
  }
  function expectNoDispatchRounds(issueId: string): void {
    for (let i = 0; i < 5; i++) expect(pollDispatches(issueId)).toEqual({ planning: 0, implementation: 0 });
  }

  // A workflow file the repository lacks answers 404 to the run list as to the dispatch, so the lookup lets the launch run,
  // and the launch's refusal (with its breaker count and Setup check pointer) ends the run.
  it.each(labels)("a 404 from the run list reaches the launch, whose refusal ends the run launch_rejected (%s)", async (label) => {
    gh.listStatus = 404;
    launchRefused = true;
    const w = await dispatch(label, "PLT-404");
    await untilReleased(w.dispatchId);
    expect(launches).toEqual(["PLT-404"]);
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "launch_rejected" });
  });

  it.each(labels)("a callback-closed run releases the reservation and leaves the closed row alone (%s)", async (label) => {
    gh.statusGate = gate("first status read");
    const w = await dispatch(label, "PLT-1");
    await gh.statusGate.reached();
    await waitForStep(w.read, "wait");
    expect(readAdmission(w.dispatchId)).toMatchObject({ lifecycleOwner: { kind: "restate", attemptId: w.dispatchId }, releasedAt: null });
    expect(launches).toEqual(["PLT-1"]);

    // The planning callback: it closes the row, then reports through the termination hook.
    const rowId = getJobByDispatchId(w.dispatchId)!.id;
    updateJobStatus(rowId, "completed", "planning_callback");
    const closed = getJobByDispatchId(w.dispatchId)!;
    await w.hook(w.dispatchId);
    gh.runs[0].status = "completed";
    gh.statusGate.release();

    await untilReleased(w.dispatchId);
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "finalized" });
    // The outcome step marks the row notified; nothing else about the closed row changes.
    expect(getJobByDispatchId(w.dispatchId)).toEqual({ ...closed, notifiedAt: expect.any(Number) });
    expect(sim.remediateCalls).toBe(0);
    expect(clearedIssues).toEqual([]);
  }, 60_000);

  it.each(labels)("a Jira-style provider (findByKey scopeKey empty) still completes: the callback lands and report resolves (%s)", async (label) => {
    gh.statusGate = gate("first status read");
    const w = await dispatch(label, "PLT-JIRA");
    await gh.statusGate.reached();
    await waitForStep(w.read, "wait");
    const token = mintedTokens.get(w.dispatchId)!;
    expect(token).toBeDefined();
    expect(getDb().prepare("SELECT mapping_team_key AS k FROM runner_tokens WHERE dispatch_id = ?").get(w.dispatchId)).toEqual({ k: TEAM });

    const res = await handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [{ body: "plan" }] },
      secret: JIRA_TOKEN_SECRET,
      resolveProvider: async () => ({ postComment: async () => {}, markPlanComplete: async () => {} }) as never,
      checkPlanningAdmissionTermination: w.hook,
    });
    expect(res.status).toBe(200);
    expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "completed", conclusion: "planning_callback" });
    gh.runs[0].status = "completed";
    gh.statusGate.release();

    await untilReleased(w.dispatchId);
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "finalized" });
    expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ conclusion: "planning_callback", teamKey: TEAM });
    expect(sim.remediateCalls).toBe(0);
    expect(launches).toEqual(["PLT-JIRA"]);
  }, 60_000);

  it.each(labels)("an operator release of the owned row leaves the workflow's later release answering not_owner, and the workflow ends (%s)", async (label) => {
    gh.statusGate = gate("first status read");
    const w = await dispatch(label, "PLT-1");
    await gh.statusGate.reached();
    await waitForStep(w.read, "wait");
    expect(readAdmission(w.dispatchId)).toMatchObject({ lifecycleOwner: { kind: "restate" }, releasedAt: null });

    // The operator action (AII-1069), forced: a Restate-owned row is never confirmed ended without a terminal job row.
    const released = await releaseHeldReservation(w.dispatchId, { force: true, confirmTerminated: async () => false });
    expect(released).toMatchObject({ status: "released", forced: true, lifecycleOwner: `restate:${w.dispatchId}` });
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "cancelled" });

    updateJobStatus(getJobByDispatchId(w.dispatchId)!.id, "completed", "planning_callback");
    await w.hook(w.dispatchId);
    gh.runs[0].status = "completed";
    gh.statusGate.release();

    // The workflow reaches its release step, which finds the row already released and changes nothing.
    await waitForStep(w.read, "released");
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "cancelled" });
    expect(await releaseHeldReservation(w.dispatchId, { force: true, confirmTerminated: async () => false })).toEqual({ status: "nothing_to_release", dispatchId: w.dispatchId });
  }, 60_000);

  const breakerFailures = (issueId: string) =>
    (getDb().prepare("SELECT consecutive_failures AS n FROM dispatch_breaker WHERE issue_id = ? AND phase = 'planning'").get(issueId) as { n: number } | undefined)?.n ?? 0;

  it.each(labels)("a successful run resets the planning breaker count and marks the row notified (%s)", async (label) => {
    gh.statusGate = gate("first status read");
    const w = await dispatch(label, "PLT-20");
    recordDispatchFailure(w.issue.id, "planning", "ended_without_callback", null);
    recordDispatchFailure(w.issue.id, "planning", "ended_without_callback", null);
    expect(breakerFailures(w.issue.id)).toBe(2);
    await gh.statusGate.reached();
    await waitForStep(w.read, "wait");

    updateJobStatus(getJobByDispatchId(w.dispatchId)!.id, "completed", "planning_callback");
    await w.hook(w.dispatchId);
    gh.runs[0].status = "completed";
    gh.statusGate.release();
    await untilReleased(w.dispatchId);

    expect(breakerFailures(w.issue.id)).toBe(0);
    expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "completed", notifiedAt: expect.any(Number) });
    // A clean success is quiet: no failure comment.
    expect(comments).toEqual([]);
  }, 60_000);

  it.each(labels)("a run that ends at the deadline adds one to the breaker count, posts one failure comment, and sends one notice (%s)", async (label) => {
    const w = await dispatch(label, "PLT-21", "github-actions", deadlineEnvironments);
    await untilReleased(w.dispatchId);
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "deadline_exceeded" });
    expect(breakerFailures(w.issue.id)).toBe(1);
    expect(comments).toHaveLength(1);
    expect(planningFailedCalls).toHaveLength(1);
    expect(planningFailedCalls[0].reason).toMatch(/deadline[\s\S]*Unpark[\s\S]*\/admin#runners/);
    expect(isParked(w.issue.id, "planning")).toBe(true);
    expect(clearedIssues).toEqual([]);
    expectNoDispatchRounds(w.issue.id);
    expect(sim.notices).toHaveLength(1);
    expect(sim.notices[0]).toMatchObject({ status: "timed_out", phase: "planning", issueIdentifier: "PLT-21" });
    expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "timed_out", notifiedAt: expect.any(Number) });
  }, 60_000);

  it.each(labels)("a retried outcome step counts one breaker failure and the failure handling adds no stuck attempt (%s)", async (label) => {
    // The first attempt of `outcome` runs the real effect and then throw.
    sim.failAfterEffect = new Set(["outcome"]);
    const w = await dispatch(label, "PLT-22", "github-actions", deadlineEnvironments);
    await untilReleased(w.dispatchId);
    expect(breakerFailures(w.issue.id)).toBe(1);
    expect(getStuckAttempts(w.issue.id)).toBe(0);
    expect(sim.notices).toHaveLength(1);
    expect(sim.failAfterEffect.size).toBe(0);
  }, 60_000);

  async function endWithNoCallback(label: string, identifier: string) {
    gh.statusGate = gate("first status read");
    const w = await dispatch(label, identifier);
    await gh.statusGate.reached();
    await waitForStep(w.read, "wait");
    expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "running" }); // in flight, bound to its run
    gh.runs[0].status = "completed";
    gh.statusGate.release();
    await untilReleased(w.dispatchId);
    return w;
  }

  it.each(labels)("a run that ends with no callback is failed and parked, with one failure comment and no requeue (%s)", async (label) => {
    const w = await endWithNoCallback(label, "PLT-2");
    expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "failed", conclusion: "ended_without_callback" });
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "finalized" });
    expect(planningFailedCalls).toHaveLength(1);
    expect(planningFailedCalls[0].reason).toMatch(/no planning result[\s\S]*Unpark[\s\S]*\/admin#runners[\s\S]*Ready/);
    expect(isParked(w.issue.id, "planning")).toBe(true);
    expect(clearedIssues).toEqual([]);
    expect(sim.remediateCalls).toBe(0);
    expect(comments).toHaveLength(1);
    expectNoDispatchRounds(w.issue.id);
  }, 60_000);

  it.each(labels)("a retried finish-job step posts no second comment (%s)", async (label) => {
    sim.failAfterEffect = new Set(["finish"]);
    const w = await endWithNoCallback(label, "PLT-4");
    expect(sim.failAfterEffect.size).toBe(0);
    expect(planningFailedCalls).toHaveLength(1);
    expect(comments).toHaveLength(1);
    expect(isParked(w.issue.id, "planning")).toBe(true);
    expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "failed", conclusion: "ended_without_callback" });
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "finalized" });
  }, 60_000);

  it.each(labels)("a no-callback run with the tracker down is still parked and released, and the outcome step posts one comment (%s)", async (label) => {
    failPlanningFailed = true;
    const w = await endWithNoCallback(label, "PLT-3");
    expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "failed", conclusion: "ended_without_callback", failureCommentedAt: null });
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "finalized" });
    expect(isParked(w.issue.id, "planning")).toBe(true);
    expect(clearedIssues).toEqual([]);
    expect(comments).toHaveLength(1);
    // The status write failed, so the tracker still says Ready: only the park holds the loop.
    expect(trackerStatus.get(w.issue.id)).toBe("Ready");
    expectNoDispatchRounds(w.issue.id);
  }, 60_000);

  describe.each([false, true])("a successful plan (autoApprovePlans %s)", (autoApprove) => {
    afterEach(() => {
      getDb().prepare("UPDATE mappings SET auto_approve_plans = 1 WHERE team_key = ?").run(TEAM);
    });

    it.each(labels)(autoApprove ? "starts implementation at once (%s)" : "waits for a person before implementation (%s)", async (label) => {
      getDb().prepare("UPDATE mappings SET auto_approve_plans = ? WHERE team_key = ?").run(autoApprove ? 1 : 0, TEAM);
      gh.statusGate = gate("first status read");
      const w = await dispatch(label, "PLT-JIRA-4");
      await gh.statusGate.reached();
      await waitForStep(w.read, "wait");
      const res = await handleRunnerResult({
        authorization: `Bearer ${mintedTokens.get(w.dispatchId)!}`,
        body: { phase: "planning", outcome: "success", comments: [{ body: "plan" }] },
        secret: JIRA_TOKEN_SECRET,
        resolveProvider: async () => ({ postComment: async () => {}, markPlanComplete: async (id: string, _k: string, opts: { awaitApproval: boolean }) => {
          planCompleteCalls.push({ issueId: id, opts });
          trackerStatus.set(id, opts.awaitApproval ? "Awaiting Approval" : "Plan Approved");
        } }) as never,
        checkPlanningAdmissionTermination: w.hook,
      });
      expect(res.status).toBe(200);
      gh.runs[0].status = "completed";
      gh.statusGate.release();
      await untilReleased(w.dispatchId);

      expect(planCompleteCalls).toEqual([{ issueId: w.issue.id, opts: { awaitApproval: !autoApprove } }]);
      expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "completed", conclusion: "planning_callback" });
      expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "finalized" });
      if (autoApprove) {
        expect(pollDispatches(w.issue.id)).toEqual({ planning: 0, implementation: 1 });
        return;
      }
      expect(trackerStatus.get(w.issue.id)).toBe("Awaiting Approval");
      expectNoDispatchRounds(w.issue.id);
      trackerStatus.set(w.issue.id, "Plan Approved");
      expect(pollDispatches(w.issue.id)).toEqual({ planning: 0, implementation: 1 });
    }, 60_000);
  });

  describe.each([false, true])("Jira refuses the plan-complete write (Jira also refuses the failure write: %s)", (alsoRefuseFailure) => {
    const JIRA_TEXT = "Option value 'Awaiting Approval' is not valid";

    it.each(labels)("fails the run, parks the issue and breaks the planning loop (%s)", async (label) => {
      gh.statusGate = gate("first status read");
      const w = await dispatch(label, "PLT-JIRA-5");
      await gh.statusGate.reached();
      await waitForStep(w.read, "wait");
      const refusal = new JiraApiError(400, `{"errors":{"customfield_12308":"${JIRA_TEXT}"}}`, "Jira 400");
      const failureWrites: string[] = [];
      const res = await handleRunnerResult({
        authorization: `Bearer ${mintedTokens.get(w.dispatchId)!}`,
        body: { phase: "planning", outcome: "success", comments: [{ body: "plan" }] },
        secret: JIRA_TOKEN_SECRET,
        resolveProvider: async () => ({
          postComment: async () => {},
          markPlanComplete: async () => { throw refusal; },
          markPlanningFailed: async (id: string, _k: string, reason: string) => {
            failureWrites.push(reason);
            if (alsoRefuseFailure) throw refusal;
            trackerStatus.set(id, "Planning Failed");
            return true;
          },
        }) as never,
        checkPlanningAdmissionTermination: w.hook,
      });
      expect(res.status).toBe(200);
      gh.runs[0].status = "completed";
      gh.statusGate.release();
      await untilReleased(w.dispatchId);

      const row = getJobByDispatchId(w.dispatchId);
      expect(row).toMatchObject({ status: "failed", conclusion: "plan_status_write_failed" });
      expect(row?.failure?.message).toContain(JIRA_TEXT);
      expect(isParked(w.issue.id, "planning")).toBe(true);
      expect(failureWrites).toHaveLength(1);
      expect(failureWrites[0]).toContain(JIRA_TEXT);
      expect(trackerStatus.get(w.issue.id)).toBe(alsoRefuseFailure ? "Ready" : "Planning Failed");

      trackerStatus.set(w.issue.id, "Ready");
      expectNoDispatchRounds(w.issue.id);
    }, 60_000);
  });

  it.each(labels)("two dispatches seconds apart bind their own runs by title and release their own reservations (%s)", async (label) => {
    launchAckLost = true;
    // A stale run for the first issue, created before either dispatch: it must never be bound.
    gh.runs.push({ id: 1, title: `${PLANNING_RUN_TITLE_PREFIX}PLT-3`, createdAt: new Date(Date.now() - 3_600_000).toISOString(), status: "in_progress" });
    gh.nextRunId = 6_000;
    const a = await dispatch(label, "PLT-3");
    const aRun = await eventually(() => a.read(), (s) => s.jobId !== null, { label: "first workflow bound its run" });
    const b = await dispatch(label, "PLT-4");
    const bRun = await eventually(() => b.read(), (s) => s.jobId !== null, { label: "second workflow bound its run" });

    const titleOf = (id: string | null) => gh.runs.find((r) => String(r.id) === id)?.title;
    expect(titleOf(aRun.jobId)).toBe(`${PLANNING_RUN_TITLE_PREFIX}PLT-3`);
    expect(titleOf(bRun.jobId)).toBe(`${PLANNING_RUN_TITLE_PREFIX}PLT-4`);
    expect(aRun.jobId).not.toBe("1");
    expect(aRun.jobId).not.toBe(bRun.jobId);

    // Each run ends with its own callback; only its own reservation is released.
    for (const [w, run] of [[a, aRun], [b, bRun]] as const) {
      updateJobStatus(getJobByDispatchId(w.dispatchId)!.id, "completed", "planning_callback");
      await w.hook(w.dispatchId);
      gh.runs.find((r) => String(r.id) === run.jobId)!.status = "completed";
      await untilReleased(w.dispatchId);
    }
    expect(gh.statusReads).toContain(Number(aRun.jobId));
    expect(gh.statusReads).toContain(Number(bRun.jobId));
    expect(gh.statusReads).not.toContain(1);
    expect(sim.remediateCalls).toBe(0);
  }, 60_000);

  it.each([false, true])("Fly never-started planning parks and releases even when the diagnostic read fails (%s)", async failedRead => {
    // The machine never gets an address, so the runner never registers; the machine is then gone.
    simRunners.hideUri = true;
    const w = await dispatch(labels[0], "PLT-NEVER", "fly-machines");
    const { jobId } = await eventually(() => w.read(), (st) => st.jobId !== null, { label: "bound" });
    backends.neverStarted = true;
    backends.machines.set(jobId!, "destroyed");
    // A missing machine is an ended status; the diagnostic read must also tolerate its 404.
    if (failedRead) backends.machines.delete(jobId!);
    await untilReleased(w.dispatchId);
    // A cause the read found goes on the row, so the outcome step's own comment can name it.
    expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "failed", conclusion: failedRead ? "ended_without_callback" : "fly_machine_never_started" });
    expect(isParked(w.issue.id, "planning")).toBe(true);
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "finalized" });
    expect(planningFailedCalls).toHaveLength(1);
    expect(planningFailedCalls[0].reason).toContain(failedRead ? "the run ended with no planning result" : "Fly removed the machine before it started");
    expect(sim.notices).toHaveLength(1);
  });

  describe.each(["fly-machines", "local-docker"] as const)("backend %s", (backend) => {
    const running = (id: string) => (backend === "fly-machines" ? backends.machines.get(id) === "started" : backends.containers.get(id) === true);
    const stops = () => (backend === "fly-machines" ? backends.destroyCalls : backends.stopCalls);
    const gone = (id: string) => (backend === "fly-machines" ? backends.machines.get(id) === "destroyed" : !backends.containers.has(id));

    it.each(labels)("the runner's result posts the plan, and the cleanup then releases the reservation as finalized (%s)", async (label) => {
      const w = await dispatch(label, "PLT-10", backend);
      await waitForStep(w.read, "wait");
      const { jobId } = await w.read();
      expect(jobId).toBe(backend === "fly-machines" ? "m-1" : "c-1");
      expect(JSON.stringify(await w.read())).not.toContain(NONCE);
      expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ executionMode: backend, machineId: jobId, status: "dispatched" });

      // The reservation stays held while the runner works, and the machine is not touched.
      expect(running(jobId!)).toBe(true);
      expect(readAdmission(w.dispatchId)).toMatchObject({ releasedAt: null });
      expect(comments).toEqual([]);

      simRunners.finish(w.dispatchId);
      await untilReleased(w.dispatchId);
      expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "finalized" });
      expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "completed", conclusion: "planning_callback" });
      expect(comments).toEqual([`The plan for ${w.dispatchId}`]);
      expect(planCompleteCalls).toHaveLength(1);
      expect(launches).toEqual(["PLT-10"]);
      expect(sim.remediateCalls).toBe(0);
      // No status read and no callback: the call is the only channel.
      expect(gh.statusReads).toEqual([]);
    }, 60_000);

    it.each(labels)("after a normal end the simulated backend holds no machine, container or deployment for the dispatch (%s)", async (label) => {
      const w = await dispatch(label, "PLT-14", backend);
      await waitForStep(w.read, "wait");
      const { jobId } = await w.read();
      simRunners.finish(w.dispatchId);
      await untilReleased(w.dispatchId);
      expect(gone(jobId!)).toBe(true);
      expect(backend === "fly-machines" ? backends.destroyCalls : backends.removeCalls).toEqual([jobId]);
      expect(sim.removedDeployments).toHaveLength(1);
      expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ notifiedAt: expect.any(Number) });
    }, 60_000);

    it.each(labels)("a machine still running at the total deadline is stopped by id and released as deadline_exceeded (%s)", async (label) => {
      const w = await dispatch(label, "PLT-11", backend, deadlineEnvironments);
      await untilReleased(w.dispatchId);
      const id = (await w.read()).jobId!;
      // Fly: the deadline stop and the cleanup both destroy the machine by id; Docker: the stop, then the removal.
      expect(stops()).toEqual(backend === "fly-machines" ? [id, id] : [id]);
      expect(gone(id)).toBe(true);
      expect(sim.removedDeployments).toHaveLength(1);
      expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "deadline_exceeded" });
      expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "timed_out" });
    }, 60_000);

    it.each(labels)("a crash before the row records the id adopts the machine found by name and creates no second one (%s)", async (label) => {
      backends.crashBeforeRow = true;
      const w = await dispatch(label, "PLT-13", backend);
      const { jobId } = await eventually(() => w.read(), (s) => s.jobId !== null, { label: "bound after the retry" });
      await waitForStep(w.read, "wait");
      expect(backends.created).toBe(1);
      expect(launches).toEqual(["PLT-13"]);
      expect(jobId).toBe(backends.names.get(planningSessionName(w.dispatchId)));

      simRunners.finish(w.dispatchId);
      await untilReleased(w.dispatchId);
      expect(backends.created).toBe(1);
    }, 60_000);

    it.each(labels)("a crash after the launch returns adopts the launched machine and creates no second one (%s)", async (label) => {
      backends.crashNextLaunch = true;
      const w = await dispatch(label, "PLT-12", backend);
      const { jobId } = await eventually(() => w.read(), (s) => s.jobId !== null, { label: "bound after the retry" });
      await waitForStep(w.read, "wait");
      expect(backends.created).toBe(1);
      expect(launches).toEqual(["PLT-12"]);
      expect(jobId).toBe(getJobByDispatchId(w.dispatchId)!.machineId);

      simRunners.finish(w.dispatchId);
      await untilReleased(w.dispatchId);
      expect(backends.created).toBe(1);
    }, 60_000);

    // The policy of a served run with no plan (AII-2479): the row closes, the issue is parked, the reservation is released
    // one time, and no later poll plans the issue again by itself. `operator_cancelled` would make the next poll plan it again.
    describe.each([
      { name: "a rejected registration", setup: () => { sim.rejectRegistration = true; }, releaseReason: "launch_rejected" },
      { name: "a runner that exits before it registers", setup: () => { simRunners.hideUri = true; }, releaseReason: "finalized", exit: true },
      { name: "a call that fails with no plan", setup: () => { simRunners.behavior = "crash"; }, releaseReason: "finalized", finish: true },
      { name: "a model that fails", setup: () => { simRunners.behavior = "model-failure"; }, releaseReason: "finalized", finish: true, runnerReported: true },
      { name: "an intake that fails on each attempt", setup: () => { simRunners.behavior = "invalid-result"; }, releaseReason: "finalized", finish: true },
    ] as const)("$name", ({ setup, releaseReason, ...flags }) => {
      const exit = "exit" in flags;
      const finish = "finish" in flags;
      const runnerReported = "runnerReported" in flags;
      it.each(labels)("closes the row, parks the issue and releases one time, with no replan (%s)", async (label) => {
        setup();
        const w = await dispatch(label, "PLT-70", backend);
        const { jobId } = await eventually(() => w.read(), (st) => st.jobId !== null, { label: "bound" });
        if (exit) {
          if (backend === "fly-machines") backends.machines.set(jobId!, "destroyed");
          else backends.containers.set(jobId!, false);
        }
        if (finish) simRunners.finish(w.dispatchId);
        await untilReleased(w.dispatchId);
        expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason });
        const row = getJobByDispatchId(w.dispatchId)!;
        expect(row.status).toBe("failed");
        expect(row.conclusion).not.toBe("operator_cancelled");
        // A runner-reported failure keeps the intake's own conclusion; the finish step changes nothing.
        if (runnerReported) expect(row.conclusion).not.toBe("ended_without_callback");
        else expect(row.conclusion).toBe("ended_without_callback");
        // A failure the runner reports is closed by the intake as it always was, with its own breaker count and no park.
        expect(isParked(w.issue.id, "planning")).toBe(!runnerReported);
        expect(planCompleteCalls).toEqual([]);
        expect(planningFailedCalls).toHaveLength(1);
        expect(sim.notices).toHaveLength(1);
        expect(clearedIssues).toEqual([]);
        // A run that never registered has no deployment to remove.
        expect(sim.removedDeployments.length).toBe(releaseReason === "launch_rejected" || exit ? 0 : 1);
        // Later polls do not select the issue for planning again.
        expectNoDispatchRounds(w.issue.id);
        expect(launches).toEqual(["PLT-70"]);
      }, 60_000);
    });
  });

  it.each(labels)("a local container that cannot be inspected is not an exit: registration keeps trying until the runner answers (%s)", async (label) => {
    simRunners.hideUri = true;
    backends.inspectError = "Cannot connect to the Docker daemon";
    const w = await dispatch(label, "PLT-13D", "local-docker");
    const { jobId } = await eventually(() => w.read(), (s) => s.jobId !== null, { label: "bound" });
    // Registration attempts keep failing and the state read keeps failing: the run is neither ended nor registered.
    await eventually(() => w.read(), (s) => s.step === "dispatch", { label: "still registering" });
    expect(readAdmission(w.dispatchId)).toMatchObject({ releasedAt: null });
    backends.inspectError = undefined;
    simRunners.hideUri = false;
    await waitForStep(w.read, "wait");
    simRunners.finish(w.dispatchId);
    await untilReleased(w.dispatchId);
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "finalized" });
    expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "completed", conclusion: "planning_callback", machineId: jobId });
  }, 60_000);

  // The whole path on a container backend (AII-2479): the production composer, the real runner service with the real
  // `runPlanning` and a fake model call, and the real intake. The plan is on the issue, the row is closed, and the machine
  // or container and the deployment are gone.
  it.each(["fly-machines", "local-docker"] as const)("the whole path on %s: the plan is posted once, the row is closed, and the machine and the deployment are gone", async (backend) => {
    const label = labels[0];
    const w = await dispatch(label, "PLT-WHOLE", backend);
    await waitForStep(w.read, "wait");
    const { jobId } = await w.read();
    expect(simRunners.modelCalls).toEqual([]);
    simRunners.finish(w.dispatchId);
    await untilReleased(w.dispatchId);
    // The model call ran once, in the runner, for this issue.
    expect(simRunners.modelCalls).toHaveLength(1);
    // The plan is on the issue, once, and the issue moved on: no failure, no park.
    expect(comments).toEqual([`The plan for ${w.dispatchId}`]);
    expect(planCompleteCalls).toEqual([{ issueId: w.issue.id, opts: { awaitApproval: false } }]);
    expect(planningFailedCalls).toEqual([]);
    expect(isParked(w.issue.id, "planning")).toBe(false);
    // The row is closed by the intake, and the reservation is released one time.
    expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "completed", conclusion: "planning_callback", machineId: jobId });
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "finalized" });
    // The machine or container and the deployment are gone; nothing was stopped by the deadline path.
    if (backend === "fly-machines") {
      expect(backends.machines.get(jobId!)).toBe("destroyed");
      expect(backends.destroyCalls).toEqual([jobId]);
    } else {
      expect(backends.containers.has(jobId!)).toBe(false);
      expect(backends.removeCalls).toEqual([jobId]);
      expect(backends.stopCalls).toEqual([]);
    }
    expect(sim.removedDeployments).toHaveLength(1);
    const deployments = await fetch(`${environments.get(label)!.adminAPIBaseUrl()}/deployments`).then((r) => r.json()) as { deployments: Array<{ services: Array<{ name: string }> }> };
    expect(JSON.stringify(deployments)).not.toContain(`Runner_${w.dispatchId}`);
    // The workflow reads no status and takes no callback.
    expect(gh.statusReads).toEqual([]);
  }, 60_000);

  // AII-2491: a served configured runner studies the issue before it plans. Each search the study asks for travels the
  // run's tool call through Restate to `orchestratorTools`, and the plan that follows the study is posted.
  it("a served runner's study searches through orchestratorTools and the plan that follows is posted", async () => {
    orchestratorToolsFake.reset();
    orchestratorToolsFake.setAnswer({
      content: [{ type: "text", text: "rows" }],
      structuredContent: { results: [{ ...recordedKgSearchRow, iri: "kg:study-1", title: "A past lesson" }] },
    });
    simRunners.study = { answers: ["LIST ONE\nSEARCH: study mechanism", "LIST TWO"], calls: [], profiles: [], corrects: true };
    const w = await dispatch(labels[0], "PLT-STUDY", "fly-machines");
    await waitForStep(w.read, "wait");
    simRunners.finish(w.dispatchId);
    await untilReleased(w.dispatchId);
    const queries = orchestratorToolsFake.calls.map((c) => c.args.query);
    expect(queries).toContain("study mechanism");
    expect(orchestratorToolsFake.calls.find((c) => c.args.query === "study mechanism")!.args).toMatchObject({ limit: 30 });
    const { calls, profiles } = simRunners.study!;
    // AII-2478: the check is the second call after the plan, and it posts the corrected plan when it changes it.
    expect(calls.map((c) => c.callKind)).toEqual(["plan-study", "plan-study", "plan", "plan-check"]);
    expect(calls[1].prompt).toContain("A past lesson");
    expect(calls[2].prompt).toContain("<study>\nLIST TWO\n</study>");
    // The study and the plan use the planner's own row, model and account.
    expect(calls.slice(0, 3).map((c) => c.model)).toEqual(["gpt-plan", "gpt-plan", "gpt-plan"]);
    expect(profiles).toEqual(["p-plan", "p-plan", "p-plan", "p-check"]);
    // AII-2525: the check uses the other A/B row's model and account, at high effort. The Codex executor
    // removes the turn limit, as it does for every Codex call.
    expect(calls[3]).toMatchObject({
      agentStage: "planning", stage: "plan", model: "gpt-check", otherRow: true, effort: "high",
    });
    expect(calls[3]).not.toHaveProperty("maxTurns");
    expect(calls[3].prompt).toContain("You check and correct a plan before the build starts.");
    // The corrected plan is posted one time, not the planner's.
    expect(comments).toEqual([`The corrected plan for ${w.dispatchId}`]);
    expect(planningFailedCalls).toEqual([]);
    // The study's record is stored as one step of the job, readable by get_run_details' stepId.
    const stored = getStepRecord(getJobByDispatchId(w.dispatchId)!.id, "planning-study");
    expect(stored).toBeDefined();
    expect(JSON.parse(stored!.outputsJson)).toEqual({
      calls: 2,
      list: "LIST TWO",
      searches: [{ query: "study mechanism", results: [{ iri: "kg:study-1", title: "A past lesson" }] }],
    });
  }, 60_000);

  // AII-2549: a planner account at its limit moves the run to its next account, inside the one run.
  it.each(["fly-machines", "local-docker"] as const)("a planner account at its limit moves the run to the next account and the plan is posted once (%s)", async (backend) => {
    orchestratorToolsFake.reset();
    // The failed first study call uses answer 0; the repeat on the next account uses answer 1.
    simRunners.study = { answers: ["unused", "LIST"], calls: [], profiles: [], failProfile: "p-plan" };
    const w = await dispatch(labels[0], "PLT-MOVE", backend);
    await waitForStep(w.read, "wait");
    simRunners.finish(w.dispatchId);
    await untilReleased(w.dispatchId);
    expect(launches).toEqual(["PLT-MOVE"]);
    expect(simRunners.study!.calls.map((c) => c.callKind)).toEqual(["plan-study", "plan-study", "plan", "plan-check"]);
    expect(simRunners.study!.profiles).toEqual(["p-plan", "p-check", "p-check", "p-check"]);
    expect(comments).toEqual([`The plan for ${w.dispatchId}`]);
    expect(planningFailedCalls).toEqual([]);
    expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "finalized" });
  }, 60_000);

  // AII-2478: a runner that dies during the check must not lose the plan. The check invocation is killed while
  // it is in flight, the workflow's `call_failed` arm falls back to the first plan, and that plan is posted once.
  it("a runner that dies during the check posts the planner's plan", async () => {
    orchestratorToolsFake.reset();
    const hold = gate("plan check held");
    simRunners.study = { answers: ["LIST"], calls: [], profiles: [], holdCheck: hold };
    const w = await dispatch(labels[0], "PLT-CHECK-DEATH", "fly-machines");
    await waitForStep(w.read, "wait");
    simRunners.finish(w.dispatchId);
    await waitForStep(w.read, "check");
    const env = environments.get(labels[0])!;
    try {
      const rows = await eventually(
        () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'Runner_${w.dispatchId}' AND target_handler_name = 'check'`),
        (found) => found.length === 1,
        { label: "the check invocation" },
      );
      await killInvocation(env.adminAPIBaseUrl(), String(rows[0].id));
    } finally {
      hold.release();
    }
    await untilReleased(w.dispatchId);
    // The first plan is the one posted, exactly once; the check's death is logged, not a failed run.
    expect(comments).toEqual([`The plan for ${w.dispatchId}`]);
    expect(planningFailedCalls).toEqual([]);
    expect(simRunners.study!.calls.map((c) => c.callKind)).toEqual(["plan-study", "plan", "plan-check"]);
    expect(simRunners.study!.profiles).toEqual(["p-plan", "p-plan", "p-check"]);
  }, 60_000);

  describe("the switched dispatchPlanning (AII-1021)", () => {
    const pilotMapping = {
      owner: OWNER, repo: REPO, workflowFile: "claude-implement.yml", planningWorkflowFile: "claude-plan.yml", defaultBranch: "main",
      maxInProgressAiIssues: 10, provider: "anthropic", sessionMode: "default", machineCpus: 1, machineMemoryMb: 512, extraEnv: {},
      reviewFixLifecycle: "restate",
    } as never;
    const provider = { id: "jira" } as never;
    const planningCtx = (backend: PlanningRunInput["backend"]) =>
      ({ backend, runnerMode: "default", resolvedPlanningBranch: "main", planningFieldValue: null }) as never;

    beforeEach(() => setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } }));
    afterEach(() => resetRestateStatus());

    /** The planning row `dispatchPlanning` reserved for this issue. */
    const reservationRow = (issueId: string) => {
      const row = getDb().prepare("SELECT dispatch_id FROM dispatch_admissions WHERE issue_id = ? AND phase = 'planning' ORDER BY rowid DESC LIMIT 1").get(issueId) as { dispatch_id: string } | undefined;
      return row ? readAdmission(row.dispatch_id) : null;
    };
    /** The workflow reserves in its first step, so the row appears after `dispatchPlanning` returns. */
    const reservationOf = async (issueId: string) =>
      (await eventually(async () => reservationRow(issueId), (row) => row !== null, { label: `reservation of ${issueId}` }))!;

    it.each(labels)("two issues dispatched seconds apart each release their own reservation, and implementation then admits each (%s)", async (label) => {
      sim.ingressUrl = baseUrl(label);
      launchAckLost = true;
      const mk = (identifier: string) => {
        const issue = { id: `id-${label}-${identifier}`, identifier, title: `Issue ${identifier}`, scopeKey: TEAM, nativeStatus: "Todo" };
        issues.set(identifier, issue);
        return issue;
      };
      const a = mk("PLT-20");
      const b = mk("PLT-21");
      await dispatchPlanning({} as never, provider, a as never, pilotMapping, planningCtx("github-actions"));
      await dispatchPlanning({} as never, provider, b as never, pilotMapping, planningCtx("github-actions"));
      const resA = await reservationOf(a.id);
      const resB = await reservationOf(b.id);
      expect(resA.lifecycleOwner).toEqual({ kind: "restate", attemptId: resA.dispatchId });
      expect(resB.lifecycleOwner).toEqual({ kind: "restate", attemptId: resB.dispatchId });

      const url = sim.ingressUrl;
      const read = (id: string) => callWorkflow<PlanningRunStatusResult>(url, "PlanningRun", id, "status");
      const hook = createPlanningAdmissionTerminationHook({
        ingress: createPlanningRunIngressClient(url),
      });
      const runA = await eventually(() => read(resA.dispatchId), (s) => s.jobId !== null, { label: "first bound" });
      const runB = await eventually(() => read(resB.dispatchId), (s) => s.jobId !== null, { label: "second bound" });
      expect(runA.jobId).not.toBe(runB.jobId);

      for (const [res, run] of [[resA, runA], [resB, runB]] as const) {
        updateJobStatus(getJobByDispatchId(res.dispatchId)!.id, "completed", "planning_callback");
        await hook(res.dispatchId);
        gh.runs.find((r) => String(r.id) === run.jobId)!.status = "completed";
        await untilReleased(res.dispatchId);
      }
      for (const issue of [a, b]) {
        const impl = acquireDispatch({
          dispatchId: `impl-${issue.id}`, issueId: issue.id, issueIdentifier: issue.identifier, kind: "implementation",
          teamKey: TEAM, maxInProgressAiIssues: 10, backend: "github-actions",
        });
        expect(impl.ok).toBe(true);
        if (impl.ok) impl.release("finalized");
      }
    }, 60_000);

    it.each(["fly-machines", "local-docker"] as const)("a pilot planning row on %s has the workflow as owner", async (backend) => {
      const label = labels[0];
      sim.ingressUrl = baseUrl(label);
      sim.defaultAdmin = environments.get(label)!.adminAPIBaseUrl();
      const issue = { id: `id-owner-${backend}`, identifier: `PLT-3${backend.length}`, title: "t", scopeKey: TEAM, nativeStatus: "Todo" };
      issues.set(issue.identifier, issue);
      await dispatchPlanning({} as never, provider, issue as never, pilotMapping, planningCtx(backend));
      const res = await reservationOf(issue.id);
      expect(res).toMatchObject({ backend, lifecycleOwner: { kind: "restate", attemptId: res.dispatchId } });

      // Let the workflow finish so no reservation outlives the scenario.
      const read = () => callWorkflow<PlanningRunStatusResult>(sim.ingressUrl, "PlanningRun", res.dispatchId, "status");
      await eventually(() => read(), (st) => st.jobId !== null, { label: "bound" });
      await waitForStep(read, "wait");
      simRunners.finish(res.dispatchId);
      await untilReleased(res.dispatchId);
    }, 60_000);

    it("an unavailable submit leaves no dispatch_admissions row", async () => {
      sim.ingressUrl = "http://127.0.0.1:1";
      const issue = { id: "id-unavailable", identifier: "PLT-50", title: "t", scopeKey: TEAM, nativeStatus: "Todo" };
      issues.set(issue.identifier, issue);
      await dispatchPlanning({} as never, provider, issue as never, pilotMapping, planningCtx("github-actions"));
      expect(reservationRow(issue.id)).toBeNull();
    }, 60_000);
  });

  describe("the reserve step of PlanningRun (AII-1065)", () => {
    const rowsOf = (issueId: string) =>
      (getDb().prepare("SELECT COUNT(*) AS n FROM dispatch_admissions WHERE issue_id = ?").get(issueId) as { n: number }).n;
    const input = (dispatchId: string, issue: { id: string; identifier: string }): PlanningRunInput =>
      ({ dispatchId, teamKey: TEAM, issueId: issue.id, issueIdentifier: issue.identifier, planningContext: {}, backend: "github-actions" });
    const mkIssue = (label: string, identifier: string) => {
      const issue = { id: `id-${label}-${identifier}`, identifier, title: `Issue ${identifier}`, scopeKey: TEAM, nativeStatus: "Todo" };
      issues.set(identifier, issue);
      return issue;
    };

    it.each(labels)("a crash after reserve and before the launch resumes, launches once, and holds one row (%s)", async (label) => {
      gh.listGate = gate("dispatch lookup");
      gh.failNextList = true;
      const w = await dispatch(label, "PLT-60");
      await gh.listGate.reached();
      expect(launches).toEqual([]);
      expect(rowsOf(w.issue.id)).toBe(1);
      expect(readAdmission(w.dispatchId)).toMatchObject({ lifecycleOwner: { kind: "restate", attemptId: w.dispatchId }, releasedAt: null });
      gh.listGate.release();

      await waitForStep(w.read, "wait");
      expect(launches).toEqual(["PLT-60"]);
      expect(rowsOf(w.issue.id)).toBe(1);
      updateJobStatus(getJobByDispatchId(w.dispatchId)!.id, "completed", "planning_callback");
      await w.hook(w.dispatchId);
      gh.runs[0].status = "completed";
      await untilReleased(w.dispatchId);
      expect(launches).toEqual(["PLT-60"]);
      expect(rowsOf(w.issue.id)).toBe(1);
    }, 60_000);

    it.each(labels)("two workflows for one issue: one reserves and launches, the other is refused and ends (%s)", async (label) => {
      gh.statusGate = gate("first status read");
      const issue = mkIssue(label, "PLT-61");
      const url = baseUrl(label);
      const client = createPlanningRunIngressClient(url);
      const first = `plan-${label}-first-${counter++}`;
      const second = `plan-${label}-second-${counter++}`;
      expect(await client.submit(first, input(first, issue))).toEqual({ status: "accepted" });
      await gh.statusGate.reached();
      expect(await client.submit(second, input(second, issue))).toEqual({ status: "accepted" });
      const refused = await eventually(
        () => callWorkflow<PlanningRunStatusResult>(url, "PlanningRun", second, "status"),
        (st) => st.step === "refused",
        { label: "second workflow refused" },
      );
      expect(refused.jobId).toBeNull();
      expect(launches).toEqual(["PLT-61"]);
      expect(readAdmission(second)).toBeNull();
      expect(readAdmission(first)).toMatchObject({ releasedAt: null });

      gh.runs[0].status = "completed";
      gh.statusGate.release();
      await untilReleased(first);
      expect(launches).toEqual(["PLT-61"]);
    }, 60_000);

    /** Cancels the `run` invocation of a dispatch id. */
    async function cancelRun(label: string, dispatchId: string): Promise<void> {
      const env = environments.get(label)!;
      const rows = await eventually(
        () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'PlanningRun' AND target_service_key = '${dispatchId}' AND target_handler_name = 'run'`),
        (found) => found.length === 1,
        { label: "the run invocation" },
      );
      await cancelInvocation(env.adminAPIBaseUrl(), String(rows[0].id));
    }

    it.each(labels)("a cancel during the launch call stops the run that appears later and releases (%s)", async (label) => {
      launchGate = gate("launch call");
      const issue = mkIssue(label, "PLT-63");
      const url = baseUrl(label);
      const id = `plan-${label}-late-${counter++}`;
      expect(await createPlanningRunIngressClient(url).submit(id, input(id, issue))).toEqual({ status: "accepted" });
      try {
        await launchGate.reached();
        await cancelRun(label, id);
        expect(gh.cancelCalls).toEqual([]);
        launchGate.release();
        await untilReleased(id);
        expect(gh.runs).toHaveLength(1);
        expect(gh.cancelCalls).toEqual([gh.runs[0].id]);
        expect(readAdmission(id)).toMatchObject({ releaseReason: "cancelled" });
      } finally {
        launchGate.release();
      }
    }, 60_000);

    it.each(labels)("an invocation cancel after a launch leaves the planning breaker count and the stuck attempts unchanged (%s)", async (label) => {
      gh.statusGate = gate("first status read");
      const w = await dispatch(label, "PLT-65");
      try {
        await gh.statusGate.reached();
        await waitForStep(w.read, "wait");
        const stuckBefore = getStuckAttempts(w.issue.id);
        const breakerBefore = breakerFailures(w.issue.id);
        await cancelRun(label, w.dispatchId);
        await untilReleased(w.dispatchId);
        expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "cancelled" });
        expect(gh.cancelCalls).toEqual([gh.runs[0].id]);
        expect(getJobByDispatchId(w.dispatchId)).toMatchObject({ status: "failed", conclusion: "operator_cancelled" });
        expect(breakerFailures(w.issue.id)).toBe(breakerBefore);
        expect(getStuckAttempts(w.issue.id)).toBe(stuckBefore);
        // The ticket does not stay in `AI-Planning`: the working state is cleared, so a later poll can plan it again.
        expect(clearedIssues).toContain(w.issue.id);
      } finally {
        gh.statusGate.release();
      }
    }, 60_000);

    it.each(labels)("a second cancel during cleanup in the escape path still releases the reservation (%s)", async (label) => {
      backends.destroyGate = gate("machine destroy");
      const w = await dispatch(label, "PLT-66", "fly-machines");
      try {
        await waitForStep(w.read, "wait");
        await cancelRun(label, w.dispatchId);
        await backends.destroyGate.reached();
        await cancelRun(label, w.dispatchId);
      } finally {
        backends.destroyGate.release();
      }
      await untilReleased(w.dispatchId);
      expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "cancelled" });
    }, 60_000);

    it.each(labels)("a cancel during the reserve step releases the reservation of the dispatch id (%s)", async (label) => {
      reserveGate = gate("reserve");
      const issue = mkIssue(label, "PLT-64");
      const url = baseUrl(label);
      const id = `plan-${label}-reserve-${counter++}`;
      expect(await createPlanningRunIngressClient(url).submit(id, input(id, issue))).toEqual({ status: "accepted" });
      try {
        await reserveGate.reached();
        expect(readAdmission(id)).toMatchObject({ releasedAt: null });
        await cancelRun(label, id);
        await untilReleased(id);
        expect(readAdmission(id)).toMatchObject({ releaseReason: "cancelled" });
        expect(launches).toEqual([]);
      } finally {
        reserveGate.release();
      }
    }, 60_000);

    it.each(labels)("a team at maxInProgressAiIssues refuses the reserve step (%s)", async (label) => {
      getDb().prepare("UPDATE mappings SET max_in_progress_ai_issues = 0 WHERE team_key = ?").run(TEAM);
      try {
        const issue = mkIssue(label, "PLT-62");
        const url = baseUrl(label);
        const id = `plan-${label}-cap-${counter++}`;
        expect(await createPlanningRunIngressClient(url).submit(id, input(id, issue))).toEqual({ status: "accepted" });
        await eventually(() => callWorkflow<PlanningRunStatusResult>(url, "PlanningRun", id, "status"), (st) => st.step === "refused", { label: "refused at capacity" });
        expect(launches).toEqual([]);
        expect(readAdmission(id)).toBeNull();
      } finally {
        getDb().prepare("UPDATE mappings SET max_in_progress_ai_issues = 10 WHERE team_key = ?").run(TEAM);
      }
    }, 60_000);
  });

  describe("the runner image check (AII-1323)", () => {
    let imageEnvironments: Map<string, RestateEnvironment>;

    beforeAll(async () => {
      const provider = {
        id: "linear",
        findByKey: async (key: string) => issues.get(key) ?? null,
        clearWorkingState: async () => true,
        issueUrl: (issue: { identifier: string }) => `https://tracker.test/${issue.identifier}`,
        postComment: async () => {},
      };
      const config = {
        githubAppId: "1", githubAppPrivateKey: "k", notifyType: "slack", notifyWebhookUrl: null, flySessionsToken: "fly-token", flySessionsApp: "fly-app",
        runnerCallbackBaseUrl: "http://callback.test", runnerTokenSecret: "planning-image-secret-with-enough-entropy",
        sessionImage: "ghcr.io/builddownai/ai-implement-runner:latest", runnerImageExplicit: false,
      } as never;
      sim.timing = SLOW;
      imageEnvironments = await startVariants(createProductionPlanningRunServices({
        config,
        resolveProvider: async () => provider as never,
        // The real check, as production wires it (resolveDispatchRunnerImage in src/index.ts).
        resolveRunnerImage: (cfg, mapping, ghToken) => resolveRunnerImageForDispatch({
          owner: mapping.owner, repo: mapping.repo, token: ghToken,
          defaultImage: cfg.sessionImage, runnerImageExplicit: cfg.runnerImageExplicit,
        }),
        fireBreakerTrip: async () => {},
        preparePlanningLaunch,
        launchPlanningRun: (async (args: { issue: { identifier: string } }) => {
          launches.push(args.issue.identifier);
          return { outcome: "accepted", runId: gh.nextRunId++ };
        }) as never,
        launchPlanningSession: (async () => { throw new Error("not used: the scenario runs on github-actions"); }) as never,
        reportTerminalJob: async () => {},
        sessionDeps: {} as never,
      }).services);
    }, 60_000);

    afterAll(async () => { await stopAll(imageEnvironments); });
    afterEach(() => { gh.evilImage = false; });

    it.each(labels)("an image.yml naming a disallowed image ends launch_rejected, releases the reservation and starts no run (%s)", async (label) => {
      gh.evilImage = true;
      vi.spyOn(console, "error").mockImplementation(() => {});
      const w = await dispatch(label, "PLT-70", "github-actions", imageEnvironments);
      await waitForStep(w.read, "released");
      await untilReleased(w.dispatchId);
      expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "launch_rejected" });
      expect(launches).toEqual([]);
      expect(gh.runs).toEqual([]);
      const env = imageEnvironments.get(label)!;
      const rows = await queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'PlanningRun' AND target_service_key = '${w.dispatchId}' AND target_handler_name = 'run'`);
      const names = await journalEntryNames(env.adminAPIBaseUrl(), rows[0].id as string);
      expect(names.filter((n) => n === "dispatch")).toHaveLength(1);
    }, 60_000);
  });

  it("the stale-admission sweep and the terminal-callback reconcile leave a Restate-owned planning row", async () => {
    const dispatchId = "plan-sweep-1";
    const decision = acquire({
      dispatchId, mappingKey: TEAM, scope: { kind: "issue", issueScope: TEAM, issueId: "id-sweep" }, kind: "planning",
      backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: dispatchId }, cap: 10,
    });
    if (!decision.ok) throw new Error("admission deferred");
    appendLog({
      issueId: "id-sweep", teamKey: TEAM, repo: `${OWNER}/${REPO}`, dispatchId, admissionGeneration: decision.record.generation,
      executionMode: "github-actions", phase: "planning", status: "failed",
    });

    // A negative max age makes every row stale, and the confirm callback vouches for every candidate.
    expect(await sweepStaleAdmissions(async () => true, -1)).toEqual([]);
    expect(await reconcileTerminalCallbackAdmissions(async () => true)).toEqual([]);
    expect(readAdmission(dispatchId)).toMatchObject({ releasedAt: null, lifecycleOwner: { kind: "restate", attemptId: dispatchId } });
  });

  it("the review-fix readers return no row for a planning dispatch id", async () => {
    const dispatchId = "plan-readers-1";
    const decision = acquire({
      dispatchId, mappingKey: TEAM, scope: { kind: "issue", issueScope: TEAM, issueId: "id-readers" }, kind: "planning",
      backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: dispatchId }, cap: 10,
    });
    if (!decision.ok) throw new Error("admission deferred");

    expect(listActiveRestateReviewFixPrs()).toEqual([]);
    expect(await queueReviewFixCancellationForClosedPr(`${OWNER}/${REPO}`, 1, { cancel: async () => ({ status: "accepted" }) })).toBe(false);
    const facade = createReviewFixAdminFacade(new SqliteReviewFixAttemptStore(), { reconcile: async () => ({ status: "unknown" }) }, { cancel: async () => ({ status: "accepted" }) });
    expect(await facade.getAttempt(dispatchId, { role: "admin", email: "operator@example.com" })).toEqual({ status: "not_found" });
    expect(() => mintPreparedReviewFixToken({ attemptId: dispatchId, audience: "result", secret: "s" })).toThrow(/no current authority/);
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM runner_tokens WHERE dispatch_id = ?").get(dispatchId)).toEqual({ n: 0 });
  });

  describe("the run tokens of a planning launch (AII-1320)", () => {
    const TOKEN_SECRET = "planning-token-secret-with-enough-entropy";
    /** What each launch received: the audiences present and the token strings. */
    let received: Array<{ audiences: string[]; tokens: string[] }> = [];
    let throwAfterMint = false;
    let tokenEnvironments: Map<string, RestateEnvironment>;

    const seen = (tokens: Record<string, string | undefined>) => {
      const named: Record<string, string | undefined> = { result: tokens.result, progress: tokens.progress, publication: tokens.publication };
      const present = Object.entries(named).filter(([, v]) => v);
      received.push({ audiences: present.map(([k]) => k), tokens: present.map(([, v]) => v as string) });
    };

    beforeAll(async () => {
      const provider = {
        id: "linear",
        findByKey: async (key: string) => issues.get(key) ?? null,
        clearWorkingState: async () => true,
        issueUrl: (issue: { identifier: string }) => `https://tracker.test/${issue.identifier}`,
        postComment: async () => {},
      };
      const outcomeConfig = { notifyType: "slack", notifyWebhookUrl: "https://hooks.test/notify" } as never;
      const outcomeRegistry = { forMapping: async () => provider } as never;
      const config = {
        githubAppId: "1", githubAppPrivateKey: "k", notifyType: "slack", notifyWebhookUrl: null, flySessionsToken: "fly-token", flySessionsApp: "fly-app",
        runnerCallbackBaseUrl: "http://callback.test", runnerTokenSecret: TOKEN_SECRET,
      } as never;
      sim.timing = SLOW;
      const tokenServices = createProductionPlanningRunServices({
        config,
        resolveProvider: async () => provider as never,
        resolveRunnerImage: async () => undefined,
        fireBreakerTrip: async () => {},
        // The real preparation mints the tokens, as production does.
        preparePlanningLaunch,
        launchPlanningRun: (async (args: { issue: { id: string; identifier: string; title: string; scopeKey: string }; dispatchId: string; admissionGeneration: number; planningDispatchInputs: Record<string, string> }) => {
          const inputs = args.planningDispatchInputs;
          seen({ result: inputs.run_token, progress: inputs.run_progress_token, publication: inputs.run_publication_token });
          if (throwAfterMint) {
            throwAfterMint = false;
            throw new Error("injected: the launch call failed after the mint");
          }
          appendLog({
            issueId: args.issue.id, issueIdentifier: args.issue.identifier, issueTitle: args.issue.title, teamKey: args.issue.scopeKey,
            repo: `${OWNER}/${REPO}`, dispatchId: args.dispatchId, admissionGeneration: args.admissionGeneration,
            executionMode: "github-actions", phase: "planning",
          });
          const run: SimRun = { id: gh.nextRunId++, title: `${PLANNING_RUN_TITLE_PREFIX}${args.issue.identifier}`, createdAt: new Date().toISOString(), status: "in_progress" };
          gh.runs.push(run);
          return { outcome: "accepted", runId: run.id };
        }) as never,
        // The real dispatchSession mints for the container backends; only the launch call is simulated.
        launchPlanningSession: (async (args: { issue: { id: string; identifier: string; title: string; scopeKey: string; nativeStatus: string }; execPath: "fly-machines" | "local-docker"; mapping: never; reservation: { dispatchId: string } }) => {
          const session = await dispatchSession(config, provider as never, args.issue as never, args.mapping, { count: 0, lastDispatchedAt: null }, "default", {
            phase: "planning", tokenTtlSeconds: 1800, doMarkDispatched: false, backendKind: args.execPath,
            onPostDispatch: async () => {},
            backend: async ({ runToken, runProgressToken, runPublicationToken, markLaunchAttempted }) => {
              seen({ result: runToken, progress: runProgressToken, publication: runPublicationToken });
              markLaunchAttempted();
              const id = `${args.execPath === "fly-machines" ? "m" : "c"}-${++backends.created}`;
              if (args.execPath === "fly-machines") backends.machines.set(id, "started"); else backends.containers.set(id, true);
              backends.names.set(planningSessionName(args.reservation.dispatchId), id);
              await simRunners.start(args.reservation.dispatchId, id);
              return { machineId: id, sessionImage: "img", ghToken: "sim-gh-token", executionMode: args.execPath, statusComment: null };
            },
          }, args.reservation as never);
          return session.admitted
            ? { outcome: "accepted", machineId: session.machineId, executionMode: args.execPath }
            : { outcome: "rejected", executionMode: args.execPath };
        }) as never,
        reportTerminalJob: async (job) => { await reportTerminalJob(outcomeConfig, outcomeRegistry, job, { ownerCall: true }); },
        sessionDeps: {} as never,
      }).services;
      const [variants, retryEnv] = await Promise.all([
        startVariants(tokenServices),
        startRetryEnabled(tokenServices, { variant: "alwaysReplay", storage: "memory" }),
      ]);
      tokenEnvironments = new Map([...variants, ["retry", retryEnv]]);
    }, 60_000);

    afterAll(async () => { await stopAll(tokenEnvironments); });
    beforeEach(() => { received = []; throwAfterMint = false; });

    /** Ends the run the way the backend's own end does, then waits for the release. */
    async function finish(w: Awaited<ReturnType<typeof dispatch>>, backend: PlanningRunInput["backend"]) {
      const { jobId } = await eventually(() => w.read(), (st) => st.jobId !== null, { label: "bound" });
      if (backend === "github-actions") {
        updateJobStatus(getJobByDispatchId(w.dispatchId)!.id, "completed", "planning_callback");
        await w.hook(w.dispatchId);
        gh.runs.find((r) => String(r.id) === jobId)!.status = "completed";
      } else {
        // A served runner answers its call; the intake closes the row.
        simRunners.finish(w.dispatchId);
      }
      await untilReleased(w.dispatchId);
    }

    async function journalOf(label: string, dispatchId: string): Promise<Array<Record<string, unknown>>> {
      const env = tokenEnvironments.get(label)!;
      const rows = await eventually(
        () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'PlanningRun' AND target_service_key = '${dispatchId}'`),
        (r) => r.length > 0, { label: "PlanningRun invocation" });
      return journalEntries(env.adminAPIBaseUrl(), rows[0].id as string);
    }

    describe.each(["github-actions", "fly-machines", "local-docker"] as const)("backend %s", (backend) => {
      it.each(labels)("the launch receives exactly the result and progress tokens, and the journal holds neither (%s)", async (label) => {
        const w = await dispatch(label, "PLT-60", backend, tokenEnvironments);
        await waitForStep(w.read, "wait");
        expect(received).toHaveLength(1);
        expect(received[0].audiences.sort()).toEqual(["progress", "result"]);
        // Read while the workflow waits: Restate trims the `dispatch` entry once the run finishes, so a read
        // after `finish()` finds no token for any reason. The entry must be present before its absence counts.
        const journal = await journalOf(label, w.dispatchId);
        expect(() => journaledRunResult(journal, "dispatch")).not.toThrow();
        // The frozen marker of the second call: set beside `serve` on the container backends only.
        const dispatched = journaledRunResult(journal, "dispatch") as { serve?: boolean; planCheck?: boolean };
        if (backend === "github-actions") expect(dispatched).not.toHaveProperty("planCheck");
        else expect(dispatched).toMatchObject({ serve: true, planCheck: true });
        const text = journalText(journal);
        for (const token of received[0].tokens) expect(text).not.toContain(token);
        await finish(w, backend);
      }, 60_000);
    });

    // Depends on a retry (docs/restate-testing.md), so retry-enabled server only.
    it("a launch that throws after the mint is retried, mints again, and the workflow does not end launch_rejected (retry-enabled)", async () => {
      throwAfterMint = true;
      const w = await dispatch("retry", "PLT-61", "github-actions", tokenEnvironments);
      await waitForStep(w.read, "wait");
      expect(received).toHaveLength(2);
      expect(received[1].audiences.sort()).toEqual(["progress", "result"]);
      await finish(w, "github-actions");
      expect(readAdmission(w.dispatchId)).toMatchObject({ releaseReason: "finalized" });
    }, 60_000);
  });

});
