/**
 * Launch parity (AII-1317). Every run kind is launched on every backend through its real launch
 * path, with fakes at the outermost call, and three checks run on what reached the carrier:
 *
 *  - `envelope:<key>`    the decoded envelope equals the GitHub Actions cell of the same run kind
 *  - `token:<audience>`  the tokens that reach the carrier are the set the run kind expects
 *  - `image`             an image named by `.ai-implement/image.yml` that is not allowed makes no launch call
 *
 * Today's gaps are data (KNOWN_GAPS). A cell passes when its failing checks equal its rows, so a gap
 * that is fixed and a row that is left behind both fail the test. See docs/execution-backends.md,
 * "Launch parity test".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isDeepStrictEqual } from "node:util";
import type { ImplementationRunInput } from "../restate/implementation-run-workflow.js";
import type { KgRefreshSenderDeps } from "../restate/kg-refresh-senders.js";
import type { KeptMachineFly } from "../restate/kg-refresh-production.js";
import type { StartLocalContainerInput } from "../local-docker.js";
import type { CreateMachineOpts, Machine } from "../fly-machines.js";
import type { DispatchInputs, DispatchResult } from "../github.js";
import type { WorkflowCapabilities } from "../workflow-probe.js";
import type { ReviewFixWorkerTransport } from "../review-fix-worker.js";
import { buildLocalRunnerEnv } from "../local-docker.js";
import { decodeRunConfig, buildKgRefreshRunConfig, type RunConfigV1 } from "../run-config.js";
import { DEFAULT_RETRY_POLICY, type RetryPolicy } from "../pipeline/retry-backoff.js";
import { makeAppConfig, makeAppendLogEntry, makeIssue, makeMapping, makeProvider, makeScopedInstallationToken } from "./helpers/builders.js";
import { fakeFetch, type FakeFetch } from "./helpers/fake-fetch.js";
import { githubError, githubFile } from "./helpers/replies/github.js";
import { testDb, type LoadedModules } from "./helpers/test-db.js";

// ---------------------------------------------------------------------------
// The cells, the expected tokens and the known gaps
// ---------------------------------------------------------------------------

type Backend = "github-actions" | "fly-machines" | "local-docker";
type Kind = "implementation" | "gap-fill" | "planning" | "review-fix-attempt" | "kg-refresh";
type Audience = "result" | "progress" | "publication";

const BACKENDS: readonly Backend[] = ["github-actions", "fly-machines", "local-docker"];
const KINDS: readonly Kind[] = ["implementation", "gap-fill", "planning", "review-fix-attempt", "kg-refresh"];

/** The run kind sets the token set; the backend never does (AII-1311 decision, 2026-10-14).
 *  Planning never pushes, so it carries no publication token (src/publication-token-vending.ts:62-65). */
const EXPECTED_TOKENS: Record<Kind, readonly Audience[]> = {
  implementation: ["result", "progress", "publication"],
  "gap-fill": ["result", "progress", "publication"],
  planning: ["result", "progress"],
  "review-fix-attempt": ["result", "progress", "publication"],
  "kg-refresh": ["result", "progress", "publication"],
};

/** Each row is a check that fails today. A later issue removes its rows when it closes the gap.
 *  A row whose check passes fails this test, so the list cannot go stale. */
const KNOWN_GAPS: ReadonlyArray<{ kind: string; backend: string; check: string }> = [];

/** Cells the test does not run, each with its reason. Every kind × backend pair is a cell or listed here. */
const OUT_OF_SCOPE_CELLS: ReadonlyArray<{ kind: Kind; backend: Backend; reason: string }> = [
];

/** Cells whose `image` check is not run, each with its reason. */
const IMAGE_OUT_OF_SCOPE: ReadonlyArray<{ backend: Backend; reason: string }> = [
  {
    backend: "local-docker",
    reason: "the local image is the operator's LOCAL_RUNNER_IMAGE (config.localRunnerImage); no repository input reaches it (AII-1311 decision)",
  },
];

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TEAM = "AII";
const OWNER = "acme";
const REPO = "billing";
const PR_NUMBER = 42;
const BASE_BRANCH = "release/next";
const DEFAULT_IMAGE = "ghcr.io/builddownai/ai-implement-runner:latest";
const EVIL_IMAGE = "evil.example/runner:1";
const INSTALLATION_ID = 7;
const TOKEN_SECRET = "parity-token-secret-parity-token-secret";
const CALLBACK_URL = "https://orch.example";

/** A non-default policy: a path that sends DEFAULT_RETRY_POLICY instead of getRetryPolicy() fails. */
const STORED_RETRY_POLICY: RetryPolicy = { ...DEFAULT_RETRY_POLICY, requestRetries: 5, stageRetries: 3 };

/** A mapping with every field the envelope reads set to a non-default value. */
const MAPPING = makeMapping({
  owner: OWNER,
  repo: REPO,
  maxInProgressAiIssues: 5,
  planningEnabled: true,
  maxTurns: 37,
  maxIterations: 4,
  maxJobMinutes: 240,
  branchPrefix: "pr",
  skillsRepo: "acme/skills",
  referenceRepos: [{ repo: "https://github.com/acme/reference", path: "reference", ref: "main" }],
  sensitiveAddPatterns: ["secrets/**"],
  sensitiveAllowPatterns: ["secrets/example.txt"],
  dependencyTokenScope: "installation",
  reviewers: [{ id: "code-review", gates: true, maxTurns: 20 }],
  prDispatchBudget: 9,
  trustedReviewAuthors: ["trusted-reviewer"],
  reviewProcess: "claude-code-review",
});

const ISSUE = makeIssue({
  id: "issue-parity-1",
  identifier: "AII-1317",
  title: "Parity fixture",
  description: "Parity fixture body",
  scopeKey: TEAM,
  profiles: ["frontend", "database"],
  assigneeName: "Sam Developer",
});

const CONFIG = makeAppConfig({
  flySessionsToken: "fly-token",
  flySessionsApp: "fly-app",
  flySessionsRegion: "iad",
  sessionImage: DEFAULT_IMAGE,
  anthropicApiKey: "sk-test",
  runnerCallbackBaseUrl: CALLBACK_URL,
  runnerTokenSecret: TOKEN_SECRET,
  localRunnerImage: "local-runner:img",
  localRunnerOrchestratorUrl: "http://localhost:9000",
  kgSourceRepo: "acme/kg",
});
const SCOPED_TOKEN = () => makeScopedInstallationToken({ installationId: INSTALLATION_ID });

const CAPABILITIES: WorkflowCapabilities = {
  contract: "envelope",
  supportsRunPublicationToken: true,
  supportsAttemptCorrelation: true,
};

const ACCEPTED: DispatchResult = { success: true, status: 200, outcome: "accepted", runId: 4242, runUrl: "https://github.com/acme/billing/actions/runs/4242" };

// ---------------------------------------------------------------------------
// Fakes at the outermost call
// ---------------------------------------------------------------------------

type Launch =
  | { carrier: "workflow-inputs"; inputs: DispatchInputs | Record<string, string | undefined> }
  | { carrier: "machine-env"; env: Record<string, string> }
  | { carrier: "local-input"; input: StartLocalContainerInput };

interface Recorder {
  launches: Launch[];
  /** When set, `.ai-implement/image.yml` names EVIL_IMAGE. */
  evilImage: boolean;
}

const holder = vi.hoisted(() => ({ current: null as Recorder | null }));
const recorder = (): Recorder => {
  if (!holder.current) throw new Error("no recorder: the fakes were called outside a cell");
  return holder.current;
};

vi.mock("../github.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github.js")>()),
  postWorkflowDispatch: async (opts: { inputs: DispatchInputs }) => {
    recorder().launches.push({ carrier: "workflow-inputs", inputs: opts.inputs });
    return { success: true, status: 200, outcome: "accepted", runId: 4242, runUrl: "https://github.com/acme/billing/actions/runs/4242" };
  },
  dispatchWorkflow: async (_token: string, _mapping: unknown, inputs: DispatchInputs) => {
    recorder().launches.push({ carrier: "workflow-inputs", inputs });
    return { success: true, status: 200, outcome: "accepted", runId: 4242, runUrl: "https://github.com/acme/billing/actions/runs/4242" };
  },
  findWorkflowRunId: async () => null,
}));

vi.mock("../fly-machines.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fly-machines.js")>()),
  listAppSecrets: async () => [],
  createMachine: async (_token: string, _app: string, machineConfig: CreateMachineOpts) => {
    recorder().launches.push({ carrier: "machine-env", env: { ...machineConfig.config.env } as Record<string, string> });
    return { id: "m-1", name: "m-1" };
  },
}));

vi.mock("../local-docker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../local-docker.js")>()),
  startLocalRunnerContainer: async (input: StartLocalContainerInput) => {
    input.onBeforeLaunch?.();
    recorder().launches.push({ carrier: "local-input", input });
    return { containerId: "c-1", containerName: "c-1" };
  },
}));

vi.mock("../github-app-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github-app-auth.js")>()),
  getInstallationToken: async () => "gh-token",
  // Fly and local children boot with a target-repo scoped token on the feature side.
  getScopedInstallationToken: async () =>
    (await import("./helpers/builders.js")).makeScopedInstallationToken({ installationId: 7 }),
  getInstallationId: async () => 7,
}));

vi.mock("../workflow-probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workflow-probe.js")>()),
  resolveWorkflowCapabilities: async () => ({ contract: "envelope", supportsRunPublicationToken: true, supportsAttemptCorrelation: true }),
  resolveWorkflowContract: async () => "envelope",
}));

/** The global fetch fake: the two reads the cells plan for. Any other request fails the test. */
function installFetchFake(rec: Recorder): FakeFetch {
  const imageYml = () => (rec.evilImage ? githubFile(`image: ${EVIL_IMAGE}\n`) : githubError(404, "Not Found"));
  return fakeFetch({
    [`GET /repos/${OWNER}/${REPO}/contents/.ai-implement/image.yml` as const]: imageYml,
    "GET /repos/acme/kg/contents/.ai-implement/image.yml": imageYml,
    [`GET /repos/${OWNER}/${REPO}/pulls/${PR_NUMBER}` as const]: {
      json: { merged: false, state: "open", head: { ref: "ai-implement/aii-1317", sha: "a".repeat(40) } },
    },
  }).install();
}

const provider = () => makeProvider();

// ---------------------------------------------------------------------------
// The world: one fresh module graph, SQLite file and recorder per run
// ---------------------------------------------------------------------------

const MODULES = {
  index: () => import("../index.js"),
  dedup: () => import("../dedup.js"),
  log: () => import("../log.js"),
  admission: () => import("../dispatch-admission.js"),
  gate: () => import("../dispatch-gate.js"),
  planningLaunch: () => import("../planning-launch.js"),
  config: () => import("../config.js"),
  settings: () => import("../orchestrator-settings.js"),
  queue: () => import("../comment-gapfill-queue.js"),
  gapfill: () => import("../restate/implementation-run-gapfill.js"),
  implementationLaunch: () => import("../implementation-launch.js"),
  reviewFixQueue: () => import("../review-fix-queue.js"),
  containerWorker: () => import("../review-fix-container-worker.js"),
  worker: () => import("../review-fix-worker.js"),
  runnerTokens: () => import("../runner-tokens.js"),
  repoImage: () => import("../repo-image.js"),
  kgSenders: () => import("../restate/kg-refresh-senders.js"),
};
type Modules = LoadedModules<typeof MODULES>;

interface World extends Modules {
  rec: Recorder;
  api: FakeFetch;
}

const CLEARED_ENV = ["RUN_TOKEN", "RUNNER_CALLBACK_URL", "RUN_PROGRESS_TOKEN", "RUN_PUBLICATION_TOKEN", "ORCHESTRATOR_URL", "RUNNER_MODE"] as const;

/** A fresh world for one run of a cell: its own module graph and database, its own recorder and fetch fake. */
async function boot(opts: { evilImage: boolean; runnerMode?: string }): Promise<World> {
  for (const key of CLEARED_ENV) vi.stubEnv(key, undefined);
  if (opts.runnerMode) vi.stubEnv("RUNNER_MODE", opts.runnerMode);
  const rec: Recorder = { launches: [], evilImage: opts.evilImage };
  holder.current = rec;
  const api = installFetchFake(rec);
  const modules = (await testDb({ modules: MODULES })).modules;
  modules.settings.setRetryPolicy(STORED_RETRY_POLICY);
  modules.config.upsertMapping(TEAM, MAPPING);
  return { ...modules, rec, api };
}

function teardown(): void {
  holder.current = null;
}

// ---------------------------------------------------------------------------
// What each launch carried
// ---------------------------------------------------------------------------

interface Captured {
  envelope: RunConfigV1;
  tokens: ReadonlySet<Audience>;
}

const nonEmpty = (value: unknown): boolean => typeof value === "string" && value !== "";

function capture(launch: Launch): Captured {
  if (launch.carrier === "workflow-inputs") {
    const inputs = launch.inputs as Record<string, string | undefined>;
    const tokens = new Set<Audience>();
    if (nonEmpty(inputs.run_token)) tokens.add("result");
    if (nonEmpty(inputs.run_progress_token)) tokens.add("progress");
    if (nonEmpty(inputs.run_publication_token)) tokens.add("publication");
    if (!inputs.run_config) throw new Error("the GitHub Actions launch carried no run_config");
    return { envelope: decodeRunConfig(inputs.run_config), tokens };
  }
  const env = launch.carrier === "machine-env" ? launch.env : buildLocalRunnerEnv(launch.input);
  const tokens = new Set<Audience>();
  if (nonEmpty(env.RUN_TOKEN)) tokens.add("result");
  if (nonEmpty(env.RUN_PROGRESS_TOKEN)) tokens.add("progress");
  if (nonEmpty(env.RUN_PUBLICATION_TOKEN)) tokens.add("publication");
  if (!env.AI_IMPLEMENT_RUN_CONFIG) throw new Error("the machine launch carried no AI_IMPLEMENT_RUN_CONFIG");
  return { envelope: decodeRunConfig(env.AI_IMPLEMENT_RUN_CONFIG), tokens };
}

// ---------------------------------------------------------------------------
// The launch paths
// ---------------------------------------------------------------------------

interface RunOptions {
  /** kg-refresh · fly-machines only: claim a kept machine instead of creating one. */
  claim?: boolean;
}
type LaunchPath = (world: World, options: RunOptions) => Promise<void>;

const PRIOR = { count: 0, lastDispatchedAt: null };

const implementationGha: LaunchPath = async (w) => {
  const prepared = await w.implementationLaunch.prepareImplementationLaunch({
    config: CONFIG, issue: ISSUE, mapping: MAPPING, dispatchId: "parity-implementation-gha", baseBranch: BASE_BRANCH,
    managedDecision: { kind: "legacy" }, managedRuntime: {} as never,
    resolveRunnerImage: (_config, mapping, ghToken) => w.repoImage.resolveRunnerImageForDispatch({
      owner: mapping.owner, repo: mapping.repo, token: ghToken,
      defaultImage: CONFIG.sessionImage, runnerImageExplicit: CONFIG.runnerImageExplicit,
    }),
    isGroupingParentDispatch: () => false,
  });
  await w.implementationLaunch.launchImplementationRun({
    config: CONFIG, provider: provider(), issue: ISSUE, mapping: MAPPING, launch: prepared,
    implSentBaseBranch: true, managedDecision: { kind: "legacy" }, managedRuntime: {} as never,
    fireBreakerTrip: async () => {},
  });
};

const implementationSession = (backend: "fly-machines" | "local-docker"): LaunchPath => async (w) => {
  await w.index.dispatchSession(
  CONFIG, provider(), ISSUE, MAPPING, PRIOR, "default", {
    phase: "implementation",
    tokenTtlSeconds: w.runnerTokens.implementationTtlSeconds(MAPPING.maxJobMinutes),
    doMarkDispatched: false,
    backendKind: backend,
    managedAuth: { runtime: {} as never, workflowFile: MAPPING.workflowFile },
    isDefinitiveLaunchFailure: () => false,
    backend: async (input) => {
      const launch = backend === "fly-machines"
        ? w.implementationLaunch.launchImplementationFlySession({
            config: CONFIG, issue: ISSUE, mapping: MAPPING, baseBranch: BASE_BRANCH, input,
            isGroupingParentDispatch: () => false, dispatchId: input.dispatchId,
          })
        : w.implementationLaunch.launchImplementationLocalSession({
            config: CONFIG, issue: ISSUE, mapping: MAPPING, baseBranch: BASE_BRANCH, input,
            isGroupingParentDispatch: () => false, dispatchId: input.dispatchId,
          });
      return { ...(await launch), ghToken: "" };
    },
  },
  );
};

const implementation: Record<Backend, LaunchPath> = {
  "github-actions": implementationGha,
  "fly-machines": implementationSession("fly-machines"),
  "local-docker": implementationSession("local-docker"),
};

const planning = (execPath: Backend): LaunchPath => async (w) => {
  const dispatchId = "parity-planning-1";
  const reservation = w.gate.acquireDispatch({
    dispatchId, issueId: ISSUE.id, issueIdentifier: ISSUE.identifier, kind: "planning",
    teamKey: TEAM, maxInProgressAiIssues: MAPPING.maxInProgressAiIssues, backend: execPath,
    lifecycleOwner: { kind: "restate", attemptId: dispatchId },
  });
  if (!reservation.ok) throw new Error("planning reservation refused");
  if (execPath === "github-actions") {
    const p = provider();
    const fireBreakerTrip = async () => {};
    const prepared = await w.planningLaunch.preparePlanningLaunch({
      config: CONFIG, provider: p, issue: ISSUE, mapping: MAPPING, dispatchId,
      resolvedPlanningBranch: BASE_BRANCH,
      resolveRunnerImage: (config, mapping, ghToken) => w.repoImage.resolveRunnerImageForDispatch({
        owner: mapping.owner, repo: mapping.repo, token: ghToken, defaultImage: config.sessionImage, runnerImageExplicit: config.runnerImageExplicit,
      }), fireBreakerTrip,
    });
    await w.planningLaunch.launchPlanningRun({
      ...prepared, config: CONFIG, provider: p, issue: ISSUE, mapping: MAPPING, dispatchId,
      admissionGeneration: reservation.admissionGeneration, planningFieldValue: null, fireBreakerTrip,
    });
    return;
  }
  await w.planningLaunch.launchPlanningSession({
    config: CONFIG, provider: provider(), issue: ISSUE, mapping: MAPPING, execPath,
    runnerMode: "default", resolvedPlanningBranch: BASE_BRANCH, planningFieldValue: null,
    reservation: { dispatchId, admission: reservation },
    deps: {
      dispatchSession: w.index.dispatchSession,
      isDefinitiveFlyRejectionError: () => false,
      isDefinitiveLocalDockerLaunchFailure: () => false,
      shouldReleaseAdmissionOnDispatchError: w.index.shouldReleaseAdmissionOnDispatchError,
    },
  });
};

const gapFill = (runnerMode: "gha" | "fly" | "local"): LaunchPath => async (w) => {
  w.queue.enqueueCommentGapfill({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER, commentId: 9001, commenter: "sam", instruction: "please address the review" });
  // The PR's originating implementation dispatch, admitted on the issue scope as acquireDispatch admits it, and
  // released once it completed.
  const entry = makeAppendLogEntry({
    issueId: ISSUE.id, issueIdentifier: ISSUE.identifier, issueTitle: ISSUE.title, teamKey: TEAM,
    repo: `${OWNER}/${REPO}`, issueState: ISSUE.nativeStatus, status: "completed",
  });
  const taken = w.admission.acquire({
    dispatchId: entry.dispatchId!,
    mappingKey: TEAM,
    scope: { kind: "issue", issueScope: TEAM, issueId: ISSUE.id },
    kind: "implementation",
    backend: "github-actions",
    lifecycleOwner: { kind: "legacy" },
    cap: 3,
  });
  if (!taken.ok) throw new Error(`seed admission refused: ${taken.reason}`);
  w.admission.release(entry.dispatchId!, { kind: "legacy" }, taken.record.generation, "finalized");
  const jobId = w.log.appendLog({ ...entry, admissionGeneration: taken.record.generation });
  w.log.updateJobPrUrl(jobId, `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`);
  const deps = w.gapfill.createImplementationGapfillDependencies({
    config: CONFIG,
    resolveProvider: async () => provider(),
    resolveRunnerImage: (_config, mapping, token) => w.repoImage.resolveRunnerImageForDispatch({
      owner: mapping.owner, repo: mapping.repo, token,
      defaultImage: CONFIG.sessionImage, runnerImageExplicit: CONFIG.runnerImageExplicit,
    }),
    isGroupingParentDispatch: () => false,
    fireBreakerTrip: async () => {},
    prepareImplementationLaunch: w.implementationLaunch.prepareImplementationLaunch,
    launchImplementationRun: w.implementationLaunch.launchImplementationRun,
    launchImplementationFlySession: w.implementationLaunch.launchImplementationFlySession,
    launchImplementationLocalSession: w.implementationLaunch.launchImplementationLocalSession,
    postDispatch: async () => {},
    finalizeImplementation: async () => {},
    remediateStuckJob: async () => false,
    reportTerminalJob: async () => {},
  }, () => MAPPING);
  const run: ImplementationRunInput = {
    dispatchId: "parity-gapfill", teamKey: TEAM, issueId: ISSUE.id, issueIdentifier: ISSUE.identifier,
    backend: runnerMode === "fly" ? "fly-machines" : runnerMode === "local" ? "local-docker" : "github-actions",
    maxJobMinutes: MAPPING.maxJobMinutes!,
    launchContext: { runnerMode },
    gapFill: { queueItemId: w.queue.claimPendingCommentGapfills()[0]!.id,
      repository: `${OWNER}/${REPO}`, installationId: String(INSTALLATION_ID), prNumber: PR_NUMBER,
      prDispatchBudget: MAPPING.prDispatchBudget!, humanRequested: true },
  };
  expect(await deps.reserve(run)).toBe(true);
  await deps.launch(run);
};

/** Seeds the prepared attempt `mintPreparedReviewFixToken` reads, as the Restate admission does. */
function seedPreparedAttempt(w: World, attemptId: string): void {
  const db = w.dedup.getDb();
  db.prepare(`
    INSERT INTO dispatch_admissions
      (dispatch_id, mapping_key, issue_scope, issue_id, installation_id,
       repository, pr_number, lifecycle_owner, phase, backend, created_at)
    VALUES (?, ?, 'pr', ?, ?, ?, ?, ?, 'implementation', 'github-actions', ?)
  `).run(attemptId, TEAM, `${OWNER}/${REPO}#${PR_NUMBER}`, String(INSTALLATION_ID), `${OWNER}/${REPO}`, PR_NUMBER, `restate:${attemptId}`, Date.now());
  db.prepare(`
    INSERT INTO review_fix_attempts
      (attempt_id, dispatch_id, mapping_key, installation_id, repository,
       pr_number, issue_scope, issue_id, owner, state, created_at, deadline_at,
       task_snapshot_json, finding_versions_json)
    VALUES (?, ?, ?, ?, ?, ?, 'pr', ?, ?, 'prepared', ?, ?, '{}', '[]')
  `).run(attemptId, attemptId, TEAM, String(INSTALLATION_ID), `${OWNER}/${REPO}`, PR_NUMBER, `${OWNER}/${REPO}#${PR_NUMBER}`, attemptId, Date.now(), Date.now() + 60 * 60_000);
}

const reviewFixAttempt: LaunchPath = async (w) => {
  const attemptId = "parity-attempt-1";
  seedPreparedAttempt(w, attemptId);
  const unplanned = async (): Promise<never> => { throw new Error("launch-contract-parity: unplanned review-fix transport call"); };
  const transport: ReviewFixWorkerTransport = {
    dispatch: async (input) => {
      w.rec.launches.push({ carrier: "workflow-inputs", inputs: input.inputs });
      return ACCEPTED;
    },
    listRuns: unplanned,
    getRun: unplanned,
    cancelRun: unplanned,
    getPullRequestHeadSha: unplanned,
  };
  const scope = { installationId: INSTALLATION_ID, repository: `${OWNER}/${REPO}`, prNumber: PR_NUMBER };
  const reviewFixWorker = new w.worker.GithubReviewFixWorker({
    credentials: { resolve: async () => ({ token: "gh-token", installationId: INSTALLATION_ID }) },
    transport,
    runnerCallbackUrl: CALLBACK_URL,
    retryPolicy: () => STORED_RETRY_POLICY,
    runnerImage: (target) => w.repoImage.resolveRunnerImageForDispatch({
      ...target, defaultImage: CONFIG.sessionImage, runnerImageExplicit: CONFIG.runnerImageExplicit,
    }),
    // Copies src/restate/review-fix-production.ts:177-185.
    callbackInputs: async (id) => ({
      run_token: w.runnerTokens.mintPreparedReviewFixToken({ attemptId: id, audience: "result", secret: TOKEN_SECRET }).token,
      run_progress_token: w.runnerTokens.mintPreparedReviewFixToken({ attemptId: id, audience: "progress", secret: TOKEN_SECRET }).token,
      run_publication_token: w.runnerTokens.mintPreparedReviewFixToken({ attemptId: id, audience: "publication", secret: TOKEN_SECRET }).token,
      runner_callback_url: CALLBACK_URL,
    }),
  });
  await reviewFixWorker.launch({ attemptId, scope, taskText: "Address the reported findings", deadlineAt: Date.now() + 60 * 60_000 });
};

const containerReviewFixAttempt = (backend: "fly-machines" | "local-docker"): LaunchPath => async (w) => {
  const attemptId = "parity-attempt-1";
  seedPreparedAttempt(w, attemptId);
  w.dedup.getDb().prepare("UPDATE dispatch_admissions SET backend = ? WHERE dispatch_id = ?").run(backend, attemptId);
  w.dedup.getDb().prepare("UPDATE review_fix_attempts SET execution_backend = ? WHERE attempt_id = ?").run(backend, attemptId);
  const worker = new w.containerWorker.ContainerReviewFixWorker({
    credentials: { resolve: async () => ({ token: "gh-token", installationId: INSTALLATION_ID }) },
    callbackInputs: async (id) => ({
      run_token: w.runnerTokens.mintPreparedReviewFixToken({ attemptId: id, audience: "result", secret: TOKEN_SECRET }).token,
      run_progress_token: w.runnerTokens.mintPreparedReviewFixToken({ attemptId: id, audience: "progress", secret: TOKEN_SECRET }).token,
      run_publication_token: w.runnerTokens.mintPreparedReviewFixToken({ attemptId: id, audience: "publication", secret: TOKEN_SECRET }).token,
      runner_callback_url: CALLBACK_URL,
    }),
    fly: { ...CONFIG, flySessionsToken: CONFIG.flySessionsToken!, flySessionsApp: CONFIG.flySessionsApp! },
    local: { image: CONFIG.localRunnerImage, orchestratorUrl: CONFIG.localRunnerOrchestratorUrl!, anthropicApiKey: CONFIG.anthropicApiKey },
  });
  await worker.launch({ executionBackend: backend, attemptId,
    scope: { installationId: INSTALLATION_ID, repository: `${OWNER}/${REPO}`, prNumber: PR_NUMBER },
    taskText: "Address the reported findings", deadlineAt: Date.now() + 60 * 60_000 });
};

function kgDeps(w: World, claim: boolean): KgRefreshSenderDeps {
  const fly: KeptMachineFly = {
    getMachine: async (id: string) => ({ id, state: "stopped" }) as unknown as Machine,
    listMachines: async () => [] as Machine[],
    createMachine: async (machineConfig: CreateMachineOpts) => {
      w.rec.launches.push({ carrier: "machine-env", env: { ...machineConfig.config.env } as Record<string, string> });
      return { id: "m-new" } as unknown as Machine;
    },
    updateMachine: async (_id: string, machineConfig: CreateMachineOpts["config"]) => {
      w.rec.launches.push({ carrier: "machine-env", env: { ...machineConfig.env } as Record<string, string> });
      return {};
    },
    startMachine: async () => {},
    waitSettled: async (id: string) => ({ id, state: "stopped" }) as unknown as Machine,
    waitForStopped: async () => {},
  };
  void claim;
  return {
    config: {
      githubAppId: "1", githubAppPrivateKey: "key", flySessionsToken: "fly-token", flySessionsApp: "fly-app",
      flySessionsRegion: "iad", localRunnerImage: "local-runner:img", localRunnerOrchestratorUrl: null,
      runnerCallbackBaseUrl: CALLBACK_URL, healthPort: 8080, sessionImage: DEFAULT_IMAGE, runnerImageExplicit: false,
      anthropicApiKey: "sk-test", claudeOAuthToken: null, kgSourceRepo: "acme/kg",
    },
    getInstallationToken: async () => "gh-token",
    getScopedInstallationToken: async () => SCOPED_TOKEN(),
    mintToken: async () => SCOPED_TOKEN(),
    fetchDefaultBranch: async () => "trunk",
    // The real image resolution, as production injects it.
    resolveRunnerImage: w.repoImage.resolveRunnerImageForDispatch,
    resolveWorkflowCapabilities: async () => CAPABILITIES,
    postWorkflowDispatch: async (opts: { inputs: DispatchInputs }) => {
      w.rec.launches.push({ carrier: "workflow-inputs", inputs: opts.inputs });
      return ACCEPTED;
    },
    keptMachineFly: () => fly,
    startLocalRunnerContainer: async (input: StartLocalContainerInput) => {
      w.rec.launches.push({ carrier: "local-input", input });
      return { containerId: "c-1", containerName: "c-1" };
    },
  } as unknown as KgRefreshSenderDeps;
}

const kgRefresh = (backend: Backend): LaunchPath => async (w, options) => {
  const envelope = buildKgRefreshRunConfig({ kgSourceRepo: "acme/kg", issueIdentifier: "KG-REFRESH · parity", runnerCallbackUrl: CALLBACK_URL });
  const machine = backend === "fly-machines";
  await w.kgSenders.createKgRefreshSenders(kgDeps(w, options.claim === true))[backend]({
    envelope,
    tokens: { runToken: "result-token", progressToken: "progress-token", publicationToken: "publication-token" },
    dispatchId: "kg-dispatch-1",
    machine: { cpuKind: "performance", cpus: 4, memoryMb: 16384, idleTimeoutMs: 1000 },
    jobTimeoutMinutes: backend === "github-actions" ? 240 : null,
    machineId: machine && options.claim ? "m-kept" : null,
    machineNonce: backend === "github-actions" ? null : "kg-nonce-1",
  });
};

interface Cell {
  kind: Kind;
  backend: Backend;
  runnerMode?: string;
  run: LaunchPath;
  /** The GitHub Actions cell whose envelope this cell is compared with, and the keys it is not compared on. */
  reference: { kind: Kind; ignore: readonly string[] };
  /** Each entry is one run of the `image` check. */
  imageRuns: readonly RunOptions[];
}

const sameKind = (kind: Kind) => ({ kind, ignore: [] as readonly string[] });
const CELLS: readonly Cell[] = [
  ...BACKENDS.map((backend): Cell => ({ kind: "implementation", backend, run: implementation[backend], reference: sameKind("implementation"), imageRuns: [{}] })),
  ...([["github-actions", "gha"], ["fly-machines", "fly"], ["local-docker", "local"]] as const).map(([backend, mode]): Cell => (
    { kind: "gap-fill", backend, run: gapFill(mode), reference: sameKind("gap-fill"), imageRuns: [{}] })),
  ...BACKENDS.map((backend): Cell => ({ kind: "planning", backend, run: planning(backend), reference: sameKind("planning"), imageRuns: [{}] })),
  {
    kind: "review-fix-attempt", backend: "github-actions", run: reviewFixAttempt, imageRuns: [{}],
    // Compare the attempt with the active gap-fill launch contract.
    reference: { kind: "gap-fill", ignore: ["issue", "commentInstruction", "reviewFix"] },
  },
  ...(["fly-machines", "local-docker"] as const).map((backend): Cell => ({
    kind: "review-fix-attempt", backend, run: containerReviewFixAttempt(backend), imageRuns: [{}],
    reference: { kind: "review-fix-attempt", ignore: ["issue", "reviewFix"] },
  })),
  ...BACKENDS.map((backend): Cell => ({
    kind: "kg-refresh", backend, run: kgRefresh(backend), reference: sameKind("kg-refresh"),
    // The kept Fly machine re-resolves its image at every claim, so the claim path is checked as well as the create.
    imageRuns: backend === "fly-machines" ? [{}, { claim: true }] : [{}],
  })),
];

const cellOf = (kind: Kind, backend: Backend): Cell => {
  const cell = CELLS.find((c) => c.kind === kind && c.backend === backend);
  if (!cell) throw new Error(`no cell for ${kind} · ${backend}`);
  return cell;
};

// ---------------------------------------------------------------------------
// The three checks
// ---------------------------------------------------------------------------

/** Runs a cell once and returns what its single launch call carried. */
async function launchOnce(cell: Cell, options: RunOptions = {}): Promise<Captured> {
  let world: World | null = null;
  try {
    world = await boot({ evilImage: false, runnerMode: cell.runnerMode });
    await cell.run(world, options);
    expect(world.rec.launches, `${cell.kind} · ${cell.backend} should make exactly one launch call`).toHaveLength(1);
    return capture(world.rec.launches[0]!);
  } finally {
    teardown();
  }
}

/**
 * Whether the path failed to refuse an image that is not allowed. It refuses when it makes no launch call, any
 * throw is a `RunnerImageNotAllowedError`, and the resolver logged the refusal naming the image. A different error
 * or a silent non-launch is a failure.
 */
async function launchesWithEvilImage(cell: Cell, options: RunOptions): Promise<boolean> {
  let world: World | null = null;
  try {
    world = await boot({ evilImage: true, runnerMode: cell.runnerMode });
    vi.mocked(console.warn).mockClear();
    let refused = false;
    try {
      await cell.run(world, options);
    } catch (err) {
      if (!(err instanceof world.repoImage.RunnerImageNotAllowedError)) return true;
      refused = true;
    }
    const logged = vi.mocked(console.warn).mock.calls.some(
      (call) => typeof call[0] === "string" && call[0].includes(`runner image ${EVIL_IMAGE} for`) && call[0].includes("is not allowed"),
    );
    return world.rec.launches.length > 0 || !(refused || logged);
  } finally {
    teardown();
  }
}

const referenceEnvelopes = new Map<Kind, Promise<RunConfigV1>>();
function referenceEnvelope(kind: Kind): Promise<RunConfigV1> {
  let cached = referenceEnvelopes.get(kind);
  if (!cached) {
    cached = launchOnce(cellOf(kind, "github-actions")).then((captured) => captured.envelope);
    referenceEnvelopes.set(kind, cached);
  }
  return cached;
}

function envelopeFailures(reference: RunConfigV1, actual: RunConfigV1, ignore: readonly string[]): string[] {
  const left = reference as unknown as Record<string, unknown>;
  const right = actual as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].filter((key) => !ignore.includes(key) && !isDeepStrictEqual(left[key], right[key])).map((key) => `envelope:${key}`);
}

function tokenFailures(expected: readonly Audience[], actual: ReadonlySet<Audience>): string[] {
  const all = new Set<Audience>([...expected, ...actual]);
  return [...all].filter((audience) => expected.includes(audience) !== actual.has(audience)).map((audience) => `token:${audience}`);
}

async function failingChecks(cell: Cell): Promise<string[]> {
  const failures: string[] = [];
  const captured = await launchOnce(cell);
  // The reference cell is compared with itself only when it is a different cell of the same kind: review-fix-attempt has a legacy peer.
  const isReference = cell.reference.kind === cell.kind && cell.backend === "github-actions";
  if (!isReference) failures.push(...envelopeFailures(await referenceEnvelope(cell.reference.kind), captured.envelope, cell.reference.ignore));
  failures.push(...tokenFailures(EXPECTED_TOKENS[cell.kind], captured.tokens));
  if (!IMAGE_OUT_OF_SCOPE.some((entry) => entry.backend === cell.backend)) {
    for (const options of cell.imageRuns) {
      if (await launchesWithEvilImage(cell, options)) {
        failures.push("image");
        break;
      }
    }
  }
  return failures;
}

// ---------------------------------------------------------------------------
// The tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  referenceEnvelopes.clear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("launch contract parity", () => {
  it("covers every run kind on every backend, or lists the cell as out of scope with a reason", () => {
    const listed = [...CELLS.map((c) => `${c.kind} · ${c.backend}`), ...OUT_OF_SCOPE_CELLS.map((c) => `${c.kind} · ${c.backend}`)].sort();
    const all = KINDS.flatMap((kind) => BACKENDS.map((backend) => `${kind} · ${backend}`)).sort();
    expect(listed).toEqual(all);
    for (const cell of OUT_OF_SCOPE_CELLS) expect(cell.reason).not.toBe("");
    for (const entry of IMAGE_OUT_OF_SCOPE) expect(entry.reason).not.toBe("");
  });

  it("KNOWN_GAPS is empty", () => {
    expect(KNOWN_GAPS).toEqual([]);
  });

  it("KNOWN_GAPS names only cells that run and checks that exist", () => {
    const cells = new Set(CELLS.map((c) => `${c.kind} · ${c.backend}`));
    for (const row of KNOWN_GAPS) {
      expect(cells.has(`${row.kind} · ${row.backend}`), `${row.kind} · ${row.backend} is not an in-scope cell`).toBe(true);
      expect(row.check).toMatch(/^(envelope:\w+|token:(result|progress|publication)|image)$/);
      if (row.check === "image") {
        expect(IMAGE_OUT_OF_SCOPE.some((entry) => entry.backend === row.backend), `${row.kind} · ${row.backend} has no image check`).toBe(false);
      }
    }
    const keys = KNOWN_GAPS.map((row) => `${row.kind} · ${row.backend} · ${row.check}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  describe.each(CELLS.map((cell) => [`${cell.kind} · ${cell.backend}`, cell] as const))("%s", (_name, cell) => {
    it("fails exactly the checks listed in KNOWN_GAPS", { timeout: 60_000 }, async () => {
      const actual = (await failingChecks(cell)).sort();
      const known = KNOWN_GAPS
        .filter((row) => row.kind === cell.kind && row.backend === cell.backend)
        .map((row) => row.check)
        .sort();
      expect({
        "fails but is not in KNOWN_GAPS": actual.filter((check) => !known.includes(check)),
        "is in KNOWN_GAPS but passes (remove the row)": known.filter((check) => !actual.includes(check)),
      }).toEqual({ "fails but is not in KNOWN_GAPS": [], "is in KNOWN_GAPS but passes (remove the row)": [] });
    });
  });

  // MAPPING sets maxJobMinutes 240: (240 + 15 grace) * 60 = 15300 s, above the 2 h floor.
  const TTL_CELLS = CELLS.filter((c) => ["implementation", "gap-fill"].includes(c.kind));
  describe.each(TTL_CELLS.map((cell) => [`${cell.kind} · ${cell.backend}`, cell] as const))("callback token TTL: %s", (_name, cell) => {
    it("expires the minted tokens at the job timeout plus grace", { timeout: 60_000 }, async () => {
      let world: World | null = null;
      try {
        world = await boot({ evilImage: false, runnerMode: cell.runnerMode });
        const before = Date.now();
        await cell.run(world, {});
        const after = Date.now();
        const rows = world.dedup.getDb().prepare("SELECT phase, expires_at FROM runner_tokens").all() as Array<{ phase: string; expires_at: number }>;
        const minted = rows.filter((r) => r.phase === "implementation" || r.phase === "gap-analysis");
        expect(minted.length).toBeGreaterThan(0);
        for (const row of minted) {
          expect(row.expires_at).toBeGreaterThanOrEqual(before + 15300 * 1000);
          expect(row.expires_at).toBeLessThanOrEqual(after + 15300 * 1000);
        }
      } finally {
        teardown();
      }
    });
  });
});
