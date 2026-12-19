import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type * as DedupModule from "../dedup.js";
import type * as LogModule from "../log.js";
import type * as DispatchAdmissionModule from "../dispatch-admission.js";
import type * as RunnerTokensModule from "../runner-tokens.js";
import type * as RunnerCallbackModule from "../runner-callback.js";
import type * as DispatchBreakerModule from "../dispatch-breaker.js";
import type * as JiraClientModule from "../providers/jira-client.js";
import type * as StepLogModule from "../step-log.js";
import type * as ReviewLedgerStoreModule from "../review-ledger-store.js";
import type * as ReviewFixQueueModule from "../review-fix-queue.js";
import type * as CommentGapfillQueueModule from "../comment-gapfill-queue.js";
import type * as ReviewFixEvidenceModule from "../review-fix-evidence.js";
import type * as ReviewFixAttemptStoreModule from "../review-fix-attempt-store.js";
import type { CycleSummary } from "../pipeline/cycle-summary.js";
import { formatFailureComment, boundStatusText } from "../runner-callback.js";
import { formatRunAutopsy } from "../run-autopsy.js";
import { FakeProvider } from "./providers/fake.js";
import { createImplementationAdmissionTerminationHook } from "../restate/implementation-run-client.js";
import { STUCK_JOB_MAX_ATTEMPTS } from "../stuck-watchdog.js";
import type { TicketingProvider } from "../providers/types.js";
import type { Step } from "../pipeline/types.js";
import type { ReferenceRepoResult } from "../reference-repos.js";
import type { FailureRecord } from "../pipeline/failure-classification.js";
import { shouldPostMonitorClassificationComment } from "../completion-classification.js";
import type {
  ReviewFixResultMetadataV1,
  ResultIntakeOutcome,
} from "../review-fix-contract.js";
import { makeAppendLogEntry, makeIssue, makeMapping, makeReviewFixResult } from "./helpers/builders.js";
import { activityAccepted, cycleSummaryRecorded, noPlanningContext, progressAccepted, resultAccepted, reviewFixResultStored } from "./helpers/replies/orchestrator.js";
import { postPushReviewStep } from "../pipeline/steps/post-push-review.js";
import { DEFAULT_REVIEWER_SELECTION } from "../config.js";
import { testDir } from "./helpers/test-dir.js";
import { fakeFetch } from "./helpers/fake-fetch.js";
import { makeContext } from "./helpers/builders.js";
import { makeSnapshot } from "./helpers/fixtures/configured-run.js";
import { recordRechecks } from "./helpers/fixtures/setup-checks.js";
import { testDb } from "./helpers/test-db.js";

// ---------- Hoisted mocks for AII-749 lease-rejected handling ----------
// Everything else in these two modules passes through to the real
// implementation (stuck-watchdog.ts's cancelWorkflowRun, linear-app-auth.ts's
// defaultFetchSignal, etc.) — only the three calls the new lease-rejected
// branch makes are stubbed, so the rest of this file's existing coverage
// (which never mocked github.js/github-app-auth.js) keeps exercising the
// real code.
const hoisted = vi.hoisted(() => ({
  postPrComment: vi.fn(async (..._args: unknown[]) => {}),
  getInstallationToken: vi.fn<() => Promise<string>>(() => Promise.resolve("fake-installation-token")),
  getPullRequestState: vi.fn<
    () => Promise<{ merged: boolean; state: "open" | "closed"; headRef: string | null } | null>
  >(() => Promise.resolve({ merged: false, state: "open", headRef: "ai-implement/eng-1" })),
  getCommitAuthorType: vi.fn<() => Promise<"Bot" | "User" | null>>(() => Promise.resolve("Bot")),
  postOrUpdateStickyComment: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  getFailedRunStepJob: vi.fn<() => Promise<null>>(() => Promise.resolve(null)),
}));

vi.mock("../github-app-auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../github-app-auth.js")>();
  return { ...actual, getInstallationToken: hoisted.getInstallationToken };
});

vi.mock("../github.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../github.js")>();
  return {
    ...actual,
    postPrComment: hoisted.postPrComment,
    getPullRequestState: hoisted.getPullRequestState,
    getCommitAuthorType: hoisted.getCommitAuthorType,
    postOrUpdateStickyComment: hoisted.postOrUpdateStickyComment,
    getFailedRunStepJob: hoisted.getFailedRunStepJob,
  };
});

const SECRET = "test-secret-with-enough-entropy-for-hmac";
// Prepared attempts and their results share one deadline, an hour after the file loads:
// minting a prepared review-fix credential refuses an attempt whose deadline has passed.
const DEADLINE_AT = Date.now() + 60 * 60_000;

let dedup: typeof DedupModule;
let log: typeof LogModule;
let dispatchAdmission: typeof DispatchAdmissionModule;
let runnerTokens: typeof RunnerTokensModule;
let runnerCallback: typeof RunnerCallbackModule;
let stepLog: typeof StepLogModule;
let dispatchBreaker: typeof DispatchBreakerModule;
let jiraClient: typeof JiraClientModule;
let reviewStore: typeof ReviewLedgerStoreModule;
let reviewFixQueue: typeof ReviewFixQueueModule;
let commentGapfillQueue: typeof CommentGapfillQueueModule;
let reviewFixEvidence: typeof ReviewFixEvidenceModule;
let reviewFixAttemptStore: typeof ReviewFixAttemptStoreModule;

beforeEach(async () => {
  ({
    dedup, log, dispatchAdmission, runnerTokens, runnerCallback, stepLog, dispatchBreaker, jiraClient,
    reviewStore, reviewFixQueue, commentGapfillQueue, reviewFixEvidence,
    reviewFixAttemptStore,
  } = (await testDb({
    mode: "memory",
    modules: {
      dedup: () => import("../dedup.js"),
      log: () => import("../log.js"),
      dispatchAdmission: () => import("../dispatch-admission.js"),
      runnerTokens: () => import("../runner-tokens.js"),
      runnerCallback: () => import("../runner-callback.js"),
      stepLog: () => import("../step-log.js"),
      dispatchBreaker: () => import("../dispatch-breaker.js"),
      jiraClient: () => import("../providers/jira-client.js"),
      reviewStore: () => import("../review-ledger-store.js"),
      reviewFixQueue: () => import("../review-fix-queue.js"),
      commentGapfillQueue: () => import("../comment-gapfill-queue.js"),
      reviewFixEvidence: () => import("../review-fix-evidence.js"),
      reviewFixAttemptStore: () => import("../review-fix-attempt-store.js"),
    },
  })).modules);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function makeResolve(provider: TicketingProvider | null) {
  return async (_mappingTeamKey: string) => provider;
}

/**
 * Inserts a prepared review-fix attempt (idempotent — a second call for the same
 * attemptId is a no-op) and mints a "result"-audience prepared credential for it
 * (AII-803). Defaults match `validReviewFix` fixtures used throughout this file.
 */
function preparedResultToken(
  attemptId: string,
  scope: { installationId?: number; repository?: string; prNumber?: number; deadlineAt?: number } = {},
): string {
  const db = dedup.getDb();
  const installationId = String(scope.installationId ?? 1);
  const repository = scope.repository ?? "acme/widgets";
  const prNumber = scope.prNumber ?? 42;
  const deadlineAt = scope.deadlineAt ?? DEADLINE_AT;
  const issueId = `${repository}#${prNumber}`;
  const existing = db.prepare("SELECT 1 FROM review_fix_attempts WHERE attempt_id = ?").get(attemptId);
  if (!existing) {
    db.prepare(`INSERT INTO dispatch_admissions
      (dispatch_id, mapping_key, issue_scope, issue_id, installation_id, repository, pr_number,
       lifecycle_owner, phase, backend, created_at)
      VALUES (?, 'ENG', 'pr', ?, ?, ?, ?, ?, 'implementation', 'github-actions', ?)`)
      .run(attemptId, issueId, installationId, repository, prNumber, `restate:${attemptId}`, Date.now());
    db.prepare(`INSERT INTO review_fix_attempts
      (attempt_id, dispatch_id, mapping_key, installation_id, repository, pr_number, issue_scope,
       issue_id, owner, state, created_at, deadline_at, task_snapshot_json, finding_versions_json)
      VALUES (?, ?, 'ENG', ?, ?, ?, 'pr', ?, ?, 'prepared', ?, ?, '{}', '[]')`)
      .run(attemptId, attemptId, installationId, repository, prNumber, issueId, attemptId, Date.now(), deadlineAt);
  }
  return runnerTokens.mintPreparedReviewFixToken({ attemptId, audience: "result", secret: SECRET }).token;
}

/** Same prepared-attempt setup, minting a "progress"-audience credential instead — the
 *  credential family `/runner/activity` and `/runner/cycle-summary` authenticate with. */
function preparedProgressToken(
  attemptId: string,
  scope: { installationId?: number; repository?: string; prNumber?: number; deadlineAt?: number } = {},
): string {
  preparedResultToken(attemptId, scope); // ensures the row exists; discards the "result" token
  return runnerTokens.mintPreparedReviewFixToken({ attemptId, audience: "progress", secret: SECRET }).token;
}

const STEP: Step = {
  id: "implement.1",
  type: "implement",
  status: "running",
  started_at: "2026-05-27T00:00:00.000Z",
  ended_at: null,
  parent_step_id: "feedback-loop",
  inputs: {},
  outputs: {},
  logs_url: null,
};

const validAttribution = () => ({
  version: 1,
  invocationId: "inv-1",
  stage: "implementation",
  snapshotId: "snap-1",
  agent: "codex",
  provider: "openai",
  model: "gpt-synthetic",
  profileId: null,
  authMode: "codex-subscription",
  limit: { kind: "timeout_ms", value: 60000 },
  outcome: "error",
  usage: { availability: "unavailable", tokensIn: null, tokensOut: null, costUsd: null, costStatus: "unavailable" },
});

describe("handleRunnerResult — auth", () => {
  it("returns 401 when Authorization header is missing", async () => {
    const res = await runnerCallback.handleRunnerResult({
      authorization: undefined,
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("missing_bearer");
  });

  it("returns 401 when bearer token is garbage", async () => {
    const res = await runnerCallback.handleRunnerResult({
      authorization: "Bearer garbage",
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(401);
  });
});

describe("handleRunnerResult — validation", () => {
  it("returns 400 on phase_mismatch", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://x",
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("phase_mismatch");
  });

  it("returns 400 on implementation success without prUrl", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "implementation", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("missing_prUrl");
  });
});

describe("handleRunnerResult — mapping resolution", () => {
  it("returns 409 mapping_not_found naming the key when provider resolution returns null", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [{ body: "ok" }] },
      secret: SECRET,
      resolveProvider: makeResolve(null),
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("mapping_not_found");
    expect(res.body.mappingTeamKey).toBe("ENG");
  });

  it("returns 404 job_not_found for a planning callback with no job row, posting nothing", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    const provider = new FakeProvider();
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [{ body: "ok" }] },
      secret: SECRET,
      resolveProvider: makeResolve(provider),
    });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("job_not_found");
  });
});

describe("handleRunnerResult — planning", () => {
  it("posts comments and calls markPlanComplete on success", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    log.appendLog({
      issueId: "i", issueIdentifier: "ENG-1", issueTitle: "Plan it", teamKey: "ENG", repo: "o/r",
      dispatchId, executionMode: "github-actions", phase: "planning",
    });
    const fake = new FakeProvider({
      recordCalls: true,
      initialIssues: [
        makeIssue({ id: "i" }),
      ],
    });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "planning",
        outcome: "success",
        comments: [{ body: "first" }, { body: "second" }],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(resultAccepted.json);
    expect(fake.commentsFor("i")).toEqual(["first", "second"]);
    expect(fake.getPhase("i")).toBe("plan_complete");
  });

  describe("acceptRunnerCallResult (AII-2476)", () => {
    function ownedPlanning() {
      const dispatchId = "owned-planning";
      dispatchAdmission.acquire({ dispatchId, mappingKey: "ENG", scope: { kind: "issue", issueScope: "ENG", issueId: "i" }, kind: "planning", backend: "local-docker", lifecycleOwner: { kind: "restate", attemptId: dispatchId }, cap: 2 });
      log.appendLog({
        issueId: "i", issueIdentifier: "ENG-1", issueTitle: "Plan it", teamKey: "ENG", repo: "o/r",
        dispatchId, executionMode: "local-docker", phase: "planning",
      });
      return { dispatchId, identity: { dispatchId, issueId: "i", teamKey: "ENG" } };
    }

    it("posts the plan, closes the job row, and a second identical call changes nothing", async () => {
      const { dispatchId, identity } = ownedPlanning();
      const fake = new FakeProvider({ recordCalls: true, initialIssues: [makeIssue({ id: "i" })] });
      const body = { phase: "planning" as const, outcome: "success" as const, comments: [{ body: "first" }, { body: "second" }] };
      const call = () => runnerCallback.acceptRunnerCallResult({ body, resolveProvider: makeResolve(fake) }, { ...identity, phase: "planning" });
      expect((await call()).status).toBe(200);
      expect(fake.commentsFor("i")).toEqual(["first", "second"]);
      expect(fake.getPhase("i")).toBe("plan_complete");
      const closed = log.getJobByDispatchId(dispatchId)!;
      expect(closed.status).not.toBe("running");
      const effects = fake.recordedCalls().length;
      const second = await call();
      expect(second.status).toBeLessThan(300);
      expect(fake.commentsFor("i")).toEqual(["first", "second"]);
      expect(fake.recordedCalls()).toHaveLength(effects);
      expect(log.getJobByDispatchId(dispatchId)).toEqual(closed);
    });

    it("a planning body with an implementation identity is still refused", async () => {
      const { identity } = ownedPlanning();
      const res = await runnerCallback.acceptRunnerCallResult(
        { body: { phase: "planning", outcome: "success", comments: [{ body: "x" }] }, resolveProvider: makeResolve(new FakeProvider()) },
        { ...identity, phase: "implementation" },
      );
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_owned_result");
    });
  });

  it.each(["jira", "linear"])("a %s markPlanComplete throw answers 200, fails the row, parks and forwards the failure text", async (providerId) => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i", mappingTeamKey: "ENG", phase: "planning", ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS, secret: SECRET,
    });
    log.appendLog({
      issueId: "i", issueIdentifier: "ENG-1", issueTitle: "Plan it", teamKey: "ENG", repo: "o/r",
      dispatchId, executionMode: "github-actions", phase: "planning",
    });
    const fake = new FakeProvider({ recordCalls: true, initialIssues: [makeIssue({ id: "i" })] });
    Object.defineProperty(fake, "id", { value: providerId });
    const { LinearLabelWriteError, LinearGraphQLError } = await import("../providers/linear.js");
    const error = providerId === "jira"
      ? new jiraClient.JiraApiError(400, "Option value 'Plan Approved' is not valid", "x")
      : new LinearLabelWriteError("Plan-Complete", "THR2", new LinearGraphQLError("issueLabelCreate", "access denied"));
    vi.spyOn(fake, "markPlanComplete").mockRejectedValue(error);
    const failSpy = vi.spyOn(fake, "markPlanningFailed");
    const commentSpy = vi.spyOn(fake, "postComment");
    const send = await recordRechecks();
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    expect(commentSpy).not.toHaveBeenCalled();
    expect(failSpy).toHaveBeenCalledTimes(1);
    const row = log.getJobByDispatchId(dispatchId);
    expect(row).toMatchObject({ status: "failed", conclusion: "plan_status_write_failed" });
    expect(row?.failure?.code).toBe("PLAN_STATUS_WRITE_FAILED");
    // The failure text names the setup check behind the refused write, and asks for it to run again for the project.
    const check = providerId === "jira" ? "tracker.jira.status-options" : "tracker.linear.lifecycle-labels";
    expect(row?.failure?.message?.startsWith(runnerCallback.planCompleteFailureText(providerId, false, error))).toBe(true);
    expect(row?.failure?.message).toContain(`\`${check}\``);
    expect(send.mock.calls).toEqual([[{ id: check, project: "ENG", cause: "tracker-write" }]]);
    expect(row?.failure?.message).toContain("Unpark at /admin#runners");
    expect(failSpy).toHaveBeenCalledWith("i", "ENG", row?.failure?.message);
    expect(row?.failureCommentedAt).toBeTruthy();
    expect(dispatchBreaker.breakersForIssue("ENG-1")).toEqual([expect.objectContaining({ issueId: "i", phase: "planning", parkedAt: expect.any(Number), project: "ENG" })]);
  });

  it("still parks the issue and answers 200 when the failure write is refused too", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i", mappingTeamKey: "ENG", phase: "planning", ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS, secret: SECRET,
    });
    log.appendLog({
      issueId: "i", issueIdentifier: "ENG-1", issueTitle: "Plan it", teamKey: "ENG", repo: "o/r",
      dispatchId, executionMode: "github-actions", phase: "planning",
    });
    const fake = new FakeProvider({ recordCalls: true, initialIssues: [makeIssue({ id: "i" })] });
    vi.spyOn(fake, "markPlanComplete").mockRejectedValue(new Error("tracker down"));
    vi.spyOn(fake, "markPlanningFailed").mockRejectedValue(new Error("still down"));
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    const row = log.getJobByDispatchId(dispatchId);
    expect(row).toMatchObject({ status: "failed", conclusion: "plan_status_write_failed" });
    expect(row?.failureCommentedAt ?? null).toBeNull();
    expect(dispatchBreaker.isParked("i", "planning")).toBe(true);
  });

  it("names the setup checks behind each kind of refused plan-complete write", async () => {
    const { LinearGraphQLError, LinearLabelWriteError } = await import("../providers/linear.js");
    const graphql = new LinearGraphQLError("issueUpdate", "access denied");
    expect(runnerCallback.planCompleteFailureChecks("jira", new Error("x"))).toEqual(["tracker.jira.status-options"]);
    expect(runnerCallback.planCompleteFailureChecks("linear", new LinearLabelWriteError("Plan-Complete", "ENG", graphql))).toEqual(["tracker.linear.lifecycle-labels"]);
    expect(runnerCallback.planCompleteFailureChecks("linear", graphql)).toEqual(["tracker.linear.team-access"]);
    expect(runnerCallback.planCompleteFailureChecks("linear", new Error("network"))).toEqual(["tracker.linear.lifecycle-labels"]);
    expect(runnerCallback.planCompleteFailureChecks("filesystem", new Error("x"))).toEqual([]);
  });

  describe("planCompleteFailureText", () => {
    it.each([false, true])("uses exact provider-specific text (awaitApproval=%s)", async (awaitApproval) => {
      const { LinearGraphQLError, LinearLabelWriteError } = await import("../providers/linear.js");
      const graphql = new LinearGraphQLError("issueUpdate", "access denied");
      const cases: [string, unknown, string][] = [
        ["jira", new jiraClient.JiraApiError(400, "bad option", "x"),
          `The plan was recorded, but the tracker refused the "${awaitApproval ? "Awaiting Approval" : "Plan Approved"}" status write. Jira answered 400: bad option. Fix the status field, then use Unpark at /admin#runners.`],
        ["linear", new LinearLabelWriteError("Plan-Complete", "THR2", graphql),
          'The plan was recorded, but Linear refused to create label "Plan-Complete" on team THR2: access denied. Create the label in the team by hand, or let the app create labels, then use Unpark at /admin#runners.'],
        ["linear", graphql,
          "The plan was recorded, but Linear refused the plan-complete label write (issueUpdate): access denied. Fix the app's access to the team, then use Unpark at /admin#runners."],
        ["linear", new Error("offline"),
          "The plan was recorded, but the plan-complete label write failed: offline. Then use Unpark at /admin#runners."],
        ["linear", "odd",
          "The plan was recorded, but the plan-complete label write failed: odd. Then use Unpark at /admin#runners."],
        ...["filesystem", "unknown"].map((id): [string, unknown, string] => [id, new Error("offline"),
          "The plan was recorded, but the tracker refused the plan-complete write: offline. Then use Unpark at /admin#runners."]),
      ];
      for (const [providerId, error, expected] of cases) {
        const text = runnerCallback.planCompleteFailureText(providerId, awaitApproval, error);
        expect(text).toBe(expected);
        if (providerId === "linear") expect(text).not.toMatch(/Plan Approved|Awaiting Approval|status field/);
      }
    });

    it("reports a real ensureTeamLabel refusal using the issue's actual team", async () => {
      const { LinearProvider, LinearLabelWriteError } = await import("../providers/linear.js");
      const auth = await import("../linear-app-auth.js");
      auth.configureLinearAuth("client-id", "client-secret");
      auth.__setLinearTokenForTest("test-token");
      fakeFetch({ "POST /graphql": [
        { json: { data: { issue: { team: { key: "THR2" } } } } },
        { json: { data: { teams: { nodes: [{ id: "team-thr2" }] } } } },
        { json: { data: { issueLabels: { nodes: [] } } } },
        { json: { errors: [{ message: "not allowed to take action" }] } },
      ] }).install();
      try {
        const error = await new LinearProvider({}).markPlanComplete("i", "AII", { awaitApproval: false })
          .catch((err: unknown) => err);
        expect(error).toBeInstanceOf(LinearLabelWriteError);
        expect(runnerCallback.planCompleteFailureText("linear", false, error)).toBe(
          'The plan was recorded, but Linear refused to create label "Plan-Complete" on team THR2: not allowed to take action. Create the label in the team by hand, or let the app create labels, then use Unpark at /admin#runners.',
        );
      } finally {
        auth.__resetLinearAuthForTest();
      }
    });
  });

  describe("describeTrackerWriteError", () => {
    it("reports Jira's status and body with whitespace collapsed", () => {
      expect(runnerCallback.describeTrackerWriteError(new jiraClient.JiraApiError(400, "a\n  b\t c", "m"))).toBe(
        "Jira answered 400: a b c",
      );
    });
    it("caps the Jira body at 500 characters", () => {
      const out = runnerCallback.describeTrackerWriteError(new jiraClient.JiraApiError(500, "x".repeat(2000), "m"));
      expect(out).toBe(`Jira answered 500: ${"x".repeat(500)}`);
    });
    it("returns the message of a plain Error and stringifies other throws", () => {
      expect(runnerCallback.describeTrackerWriteError(new Error("boom"))).toBe("boom");
      expect(runnerCallback.describeTrackerWriteError("odd")).toBe("odd");
    });
  });

  it("finalizes the dispatch-log job as completed on planning success", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Plan it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
      phase: "planning",
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
    });

    expect(res.status).toBe(200);
    const job = log.getJobById(jobId);
    expect(job?.status).toBe("completed");
    expect(job?.completedAt).not.toBeNull();
  });

  // AII-783 review, second round, on PR #681: a planning callback is the runner's own
  // self-report, posted from inside the still-running backend — it is not proof the
  // GitHub Actions job / Fly machine / local container has actually exited. The admission
  // reservation must stay held across this callback and only clear once the backend is
  // independently confirmed terminal (mirroring dispatch-admission.ts's release-by-owner
  // contract, exercised directly here since this callback holds no owner/generation).
  it("holds the admission reservation across a planning callback while the backend may still be running, and releases it once termination is independently confirmed", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    const admitted = dispatchAdmission.acquire({
      dispatchId,
      mappingKey: "ENG",
      scope: { kind: "issue", issueScope: "ENG", issueId: "i" },
      kind: "planning",
      backend: "github-actions",
      lifecycleOwner: { kind: "legacy" },
      cap: 1,
    });
    expect(admitted.ok).toBe(true);
    log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Plan it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
      phase: "planning",
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
    });
    expect(res.status).toBe(200);

    // Still reserved: a competing acquire for the same issue must not be admitted yet.
    const competing = dispatchAdmission.acquire({
      dispatchId: "competing-dispatch",
      mappingKey: "ENG",
      scope: { kind: "issue", issueScope: "ENG", issueId: "i" },
      kind: "planning",
      backend: "github-actions",
      lifecycleOwner: { kind: "legacy" },
      cap: 1,
    });
    expect(competing.ok).toBe(false);
    const held = dispatchAdmission.read(dispatchId);
    expect(held?.releasedAt).toBeNull();

    // Once the matching Legacy monitor independently confirms the backend terminated,
    // it releases by owner/generation exactly as dispatch-admission.ts documents.
    const released = dispatchAdmission.release(dispatchId, held!.lifecycleOwner, held!.generation, "finalized");
    expect(released.status).toBe("released");
    expect(dispatchAdmission.count("ENG")).toBe(0);
  });

  it("leaves the admission reservation held when the planning hook has no Restate owner", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    dispatchAdmission.acquire({
      dispatchId,
      mappingKey: "ENG",
      scope: { kind: "issue", issueScope: "ENG", issueId: "i" },
      kind: "planning",
      backend: "github-actions",
      lifecycleOwner: { kind: "legacy" },
      cap: 1,
    });
    log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Plan it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
      phase: "planning",
    });

    const checkPlanningAdmissionTermination = vi.fn(async () => {});

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
      checkPlanningAdmissionTermination,
    });
    expect(res.status).toBe(200);
    expect(checkPlanningAdmissionTermination).toHaveBeenCalledWith(dispatchId);

    const held = dispatchAdmission.read(dispatchId);
    expect(held?.releasedAt).toBeNull();
    expect(dispatchAdmission.count("ENG")).toBe(1);
  });

  // A throw from checkPlanningAdmissionTermination (e.g. a lost network call) must not
  // fail the callback — the reservation simply stays held for the sweep, same as an
  // absent seam.
  it("does not fail the callback when checkPlanningAdmissionTermination throws", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    dispatchAdmission.acquire({
      dispatchId,
      mappingKey: "ENG",
      scope: { kind: "issue", issueScope: "ENG", issueId: "i" },
      kind: "planning",
      backend: "github-actions",
      lifecycleOwner: { kind: "legacy" },
      cap: 1,
    });
    log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Plan it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
      phase: "planning",
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
      checkPlanningAdmissionTermination: vi.fn(async () => {
        throw new Error("network hiccup");
      }),
    });
    expect(res.status).toBe(200);

    const held = dispatchAdmission.read(dispatchId);
    expect(held?.releasedAt).toBeNull();
  });

  // A planning failure callback also tells the termination hook, so a Restate-owned workflow gets its `report`.
  describe("planning failure callback", () => {
    function seedPlanningRun(lifecycleOwner: { kind: "legacy" } | { kind: "restate"; attemptId: string }) {
      const { token, dispatchId } = runnerTokens.mintRunToken({
        issueId: "i", mappingTeamKey: "ENG", phase: "planning", ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS, secret: SECRET,
      });
      dispatchAdmission.acquire({
        dispatchId, mappingKey: "ENG", scope: { kind: "issue", issueScope: "ENG", issueId: "i" }, kind: "planning",
        backend: "github-actions", lifecycleOwner: lifecycleOwner.kind === "restate" ? { kind: "restate", attemptId: dispatchId } : lifecycleOwner, cap: 1,
      });
      log.appendLog({
        issueId: "i", issueIdentifier: "ENG-1", issueTitle: "Plan it", teamKey: "ENG", repo: "o/r", dispatchId,
        executionMode: "github-actions", phase: "planning",
      });
      return { token, dispatchId };
    }

    it("calls checkPlanningAdmissionTermination and, for a Restate-owned dispatch, writes the failed row it keeps", async () => {
      const { token, dispatchId } = seedPlanningRun({ kind: "restate", attemptId: "x" });
      const checkPlanningAdmissionTermination = vi.fn(async () => ({ status: "accepted" as const }));
      const res = await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: { phase: "planning", outcome: "failure", failureReason: "boom", failureCode: "PLAN_BOOM", comments: [] },
        secret: SECRET,
        resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
        checkPlanningAdmissionTermination,
      });
      expect(res.status).toBe(200);
      expect(checkPlanningAdmissionTermination).toHaveBeenCalledWith(dispatchId, expect.any(Object));
      expect(log.getJobByDispatchId(dispatchId)).toMatchObject({ status: "failed", conclusion: "PLAN_BOOM" });
      // The backend may still be running: the reservation stays held for the workflow to release.
      expect(dispatchAdmission.read(dispatchId)?.releasedAt).toBeNull();
    });

    it("leaves a Legacy dispatch unchanged: the row stays for its monitor and the hook is not called", async () => {
      const { token, dispatchId } = seedPlanningRun({ kind: "legacy" });
      const checkPlanningAdmissionTermination = vi.fn(async () => {});
      await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: { phase: "planning", outcome: "failure", failureReason: "boom", comments: [] },
        secret: SECRET,
        resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
        checkPlanningAdmissionTermination,
      });
      expect(checkPlanningAdmissionTermination).not.toHaveBeenCalled();
      expect(log.getJobByDispatchId(dispatchId)?.status).not.toBe("failed");
    });

    it("returns a retryable failure when the hook throws", async () => {
      const { token } = seedPlanningRun({ kind: "restate", attemptId: "x" });
      const res = await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: { phase: "planning", outcome: "failure", failureReason: "boom", comments: [] },
        secret: SECRET,
        resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
        checkPlanningAdmissionTermination: async () => { throw new Error("network"); },
      });
      expect(res.status).toBe(503);
    });
  });

  it("calls markPlanningFailed on failure", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    log.appendLog({
      issueId: "i", issueIdentifier: "ENG-1", issueTitle: "Plan it", teamKey: "ENG", repo: "o/r",
      dispatchId, executionMode: "github-actions", phase: "planning",
    });
    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "planning",
        outcome: "failure",
        failureReason: "boom",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    const calls = fake.recordedCalls();
    expect(calls.find((c) => c.method === "markPlanningFailed")?.args).toEqual([
      "i",
      "ENG",
      "boom",
    ]);
  });

  it("stamps failureCommentedAt once markPlanningFailed has posted (BAC-27112 follow-up)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Plan it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
      phase: "planning",
    });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "failure", failureReason: "boom", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
    });
    expect(res.status).toBe(200);
    expect(log.getJobById(jobId)?.failureCommentedAt).not.toBeNull();
  });

  it("leaves failureCommentedAt unset when markPlanningFailed itself throws, so the monitor backstop still fires (BAC-27112 follow-up)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Plan it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
      phase: "planning",
    });
    const fake = new FakeProvider();
    fake.markPlanningFailed = async () => {
      throw new Error("provider down");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "failure", failureReason: "boom", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    expect(log.getJobById(jobId)?.failureCommentedAt).toBeNull();
  });

  it("leaves failureCommentedAt unset when markPlanningFailed returns false (status write refused, no comment posted), so the monitor still posts (BAC-27112 follow-up)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Plan it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
      phase: "planning",
    });
    const fake = new FakeProvider();
    // Mirrors jira.ts's real refused-status path: returns normally, without throwing,
    // and without having posted a comment.
    fake.markPlanningFailed = async () => false;

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "failure", failureReason: "boom", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    const job = log.getJobById(jobId);
    expect(job?.failureCommentedAt).toBeNull();
    // No stamp means shouldPostMonitorClassificationComment still says yes.
    expect(shouldPostMonitorClassificationComment({ failureCommentedAt: job?.failureCommentedAt ?? null })).toBe(true);
  });

  it("renders a structured failure record on the planning callback path too, matching the implementation rendering (BAC-27112 follow-up)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Plan it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
      phase: "planning",
    });
    const fake = new FakeProvider({ recordCalls: true });
    const planningFailure = {
      category: "config",
      code: "PROVIDER_CONFIG",
      stage: "setup",
      attempt: 1,
      retryable: false,
      message: "bad model id",
      evidence: { truncated: false },
    };

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "planning",
        outcome: "failure",
        failureReason: "bad model id",
        comments: [],
        failure: planningFailure,
      } as unknown as RunnerCallbackModule.RunnerResultBody,
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    const reason = fake.recordedCalls().find((c) => c.method === "markPlanningFailed")?.args[2] as string;
    expect(reason).toContain("Failed at stage `setup`");
    expect(reason).toContain("config/PROVIDER_CONFIG");
    expect(reason).toContain("```");
    expect(reason).toContain("No PR was opened.");
  });
});

describe("handleRunnerResult — implementation", () => {
  it("posts comments and calls markPrReady on success", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(resultAccepted.json);
    expect(fake.getPhase("i")).toBe("pr_ready");
    const calls = fake.recordedCalls();
    expect(calls.find((c) => c.method === "markPrReady")?.args).toEqual([
      "i",
      "ENG",
      "https://github.com/o/r/pull/1",
    ]);
  });

  it("updates the dispatch log with the PR URL when the result token returns", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Implement it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
    });

    expect(res.status).toBe(200);
    expect(log.getJobById(jobId)?.prUrl).toBe("https://github.com/o/r/pull/1");
  });

  it("calls markImplementationFailed on failure", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureReason: "tests fail",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    const calls = fake.recordedCalls();
    expect(
      calls.find((c) => c.method === "markImplementationFailed")?.args,
    ).toEqual(["i", "ENG", "tests fail"]);
  });

  const VALID_FAILURE = {
    category: "transient",
    code: "PROVIDER_OVERLOADED",
    stage: "implement",
    attempt: 1,
    retryable: true,
    message: "overloaded",
    evidence: { truncated: false },
  };

  it("drops a malformed failure record but still posts comments and transitions the issue, persisting no failure_json", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Implement it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const fake = new FakeProvider({ recordCalls: true });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureReason: "boom",
        comments: [{ body: "a comment" }],
        failure: { ...VALID_FAILURE, category: "bogus" },
      } as unknown as RunnerCallbackModule.RunnerResultBody,
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    const calls = fake.recordedCalls();
    expect(calls.find((c) => c.method === "postComment")).toBeTruthy();
    expect(calls.find((c) => c.method === "markImplementationFailed")).toBeTruthy();
    expect(log.getJobById(jobId)?.failure).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(dispatchId));
    warnSpy.mockRestore();
  });

  it("persists a valid failure record on the job, retrievable via getJobById", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Implement it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureReason: "provider overloaded",
        comments: [],
        failure: VALID_FAILURE,
      } as unknown as RunnerCallbackModule.RunnerResultBody,
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });

    expect(res.status).toBe(200);
    expect(log.getJobById(jobId)?.failure).toEqual(VALID_FAILURE);
  });

  it("calls clearWorkingState and marks job operator_cancelled on OPERATOR_CANCELLED failureCode", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Implement it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "OPERATOR_CANCELLED",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    const calls = fake.recordedCalls();
    expect(calls.find((c) => c.method === "clearWorkingState")).toBeDefined();
    expect(calls.find((c) => c.method === "markImplementationFailed")).toBeUndefined();
    expect(log.getJobById(jobId)?.conclusion).toBe("operator_cancelled");
  });

  // AII-783 review, fourth round, on PR #681: OPERATOR_CANCELLED is the runner's own
  // self-report of the PR being closed mid-run — posted from inside the still-running
  // backend, same as the planning "completed" callback above — not proof the GitHub
  // Actions job / Fly machine / local container has actually exited. The admission
  // reservation must stay held across this callback and only clear once the backend is
  // independently confirmed terminal by the matching Legacy monitor / stale-admission sweep.
  it("holds the admission reservation across an operator_cancelled implementation callback while the backend may still be running", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const admitted = dispatchAdmission.acquire({
      dispatchId,
      mappingKey: "ENG",
      scope: { kind: "issue", issueScope: "ENG", issueId: "i" },
      kind: "implementation",
      backend: "github-actions",
      lifecycleOwner: { kind: "legacy" },
      cap: 1,
    });
    expect(admitted.ok).toBe(true);
    log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Implement it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "OPERATOR_CANCELLED",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
    });
    expect(res.status).toBe(200);
    expect(log.getJobById(log.getJobByDispatchId(dispatchId)!.id)?.conclusion).toBe("operator_cancelled");

    // Still reserved: a competing acquire for the same issue must not be admitted yet.
    const competing = dispatchAdmission.acquire({
      dispatchId: "competing-dispatch-operator-cancelled",
      mappingKey: "ENG",
      scope: { kind: "issue", issueScope: "ENG", issueId: "i" },
      kind: "implementation",
      backend: "github-actions",
      lifecycleOwner: { kind: "legacy" },
      cap: 1,
    });
    expect(competing.ok).toBe(false);
    const held = dispatchAdmission.read(dispatchId);
    expect(held?.releasedAt).toBeNull();

    // Once the matching Legacy monitor independently confirms the backend terminated,
    // it releases by owner/generation exactly as dispatch-admission.ts documents.
    const released = dispatchAdmission.release(dispatchId, held!.lifecycleOwner, held!.generation, "finalized");
    expect(released.status).toBe("released");
    expect(dispatchAdmission.count("ENG")).toBe(0);
  });

  it("writes runner_approved on implementation success with a PR URL (AII-460)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i-approved",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i-approved",
      issueIdentifier: "ENG-2",
      issueTitle: "Implement approved",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/42",
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
    });
    expect(res.status).toBe(200);
    const job = log.getJobById(jobId);
    expect(job?.status).toBe("completed");
    expect(job?.conclusion).toBe("runner_approved");
    expect(job?.approved).toBe(true);
    expect(job?.prUrl).toBe("https://github.com/o/r/pull/42");
  });

  it("warns and returns 200 when no job row exists for an approved implementation result (AII-572)", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i-no-job",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/99",
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
    });
    expect(res.status).toBe(200);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("no job row"));
  });

  it("does NOT write runner_approved on noWork (grouping-parent no-op)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i-nowork",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i-nowork",
      issueIdentifier: "ENG-3",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const before = log.getJobById(jobId);
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        noWork: true,
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
    });
    expect(res.status).toBe(200);
    expect(log.getJobById(jobId)).toEqual(before);
  });

  it("does NOT write runner_approved on REVIEW_UNAPPROVED coded failure", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i-unapproved",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i-unapproved",
      issueIdentifier: "ENG-4",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "REVIEW_UNAPPROVED",
        comments: [],
        prUrl: "https://github.com/o/r/pull/99",
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
    });
    expect(res.status).toBe(200);
    expect(log.getJobById(jobId)?.conclusion).not.toBe("runner_approved");
  });

  describe("externalReviewPending", () => {
    const GOOD = "0123456789abcdef0123456789abcdef01234567";
    async function send(id: string, extra: Record<string, unknown>) {
      const { token, dispatchId } = runnerTokens.mintRunToken({
        issueId: id,
        mappingTeamKey: "ENG",
        phase: "implementation",
        ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
        secret: SECRET,
      });
      log.appendLog({
        issueId: id, issueIdentifier: "ENG-9", teamKey: "ENG", repo: "o/r", dispatchId, executionMode: "github-actions",
      });
      const body = {
        phase: "implementation",
        outcome: "failure",
        failureCode: "REVIEW_UNAPPROVED",
        comments: [],
        prUrl: "https://github.com/o/r/pull/99",
        ...extra,
      } as Record<string, unknown>;
      const provider = new FakeProvider({ recordCalls: true });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const res = await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: body as never,
        secret: SECRET,
        resolveProvider: makeResolve(provider),
      });
      const warnings = warn.mock.calls.filter((c) => String(c[0]).includes("externalReviewPending")).length;
      warn.mockRestore();
      return { res, body, warnings };
    }

    it("keeps a valid field without warning", async () => {
      const { res, body, warnings } = await send("i-erp-ok", { externalReviewPending: { headSha: GOOD } });
      expect(res.status).toBe(200);
      expect(body.externalReviewPending).toEqual({ headSha: GOOD });
      expect(warnings).toBe(0);
    });

    it.each([
      ["uppercase hex", { headSha: GOOD.toUpperCase() }],
      ["39 chars", { headSha: GOOD.slice(1) }],
      ["41 chars", { headSha: GOOD + "a" }],
      ["non-hex", { headSha: "g".repeat(40) }],
      ["non-string", { headSha: 123 }],
      ["missing headSha", {}],
      ["non-object", "abc"],
      ["null", null],
    ])("drops a malformed field (%s) with one warning and the same response", async (_n, value) => {
      const absent = await send("i-erp-absent-" + _n, {});
      const { res, body, warnings } = await send("i-erp-bad-" + _n, { externalReviewPending: value });
      expect(res.status).toBe(200);
      expect(res.status).toBe(absent.res.status);
      expect(res.body).toEqual(absent.res.body);
      expect(body).not.toHaveProperty("externalReviewPending");
      expect(warnings).toBe(1);
    });
  });

  describe("submitLateExternalReview (AII-1227)", () => {
    const SHA = "0123456789abcdef0123456789abcdef01234567";
    async function run(id: string, phase: "implementation" | "gap-analysis", extra: Record<string, unknown>, submit?: (i: unknown) => Promise<void>) {
      const { token, dispatchId } = runnerTokens.mintRunToken({
        issueId: id, mappingTeamKey: "ENG", phase,
        ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET,
      });
      log.appendLog({
        issueId: id, issueIdentifier: "ENG-9", teamKey: "ENG", repo: "o/r", dispatchId, executionMode: "github-actions",
      });
      const hook = vi.fn(submit ?? (async () => {}));
      const res = await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: {
          phase, outcome: "failure", failureCode: "REVIEW_UNAPPROVED", comments: [],
          prUrl: "https://github.com/o/r/pull/99", ...extra,
        } as never,
        secret: SECRET,
        resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
        submitLateExternalReview: hook as never,
      });
      return { res, hook, dispatchId };
    }

    it("submits once with the right input (implementation)", async () => {
      const phase = "implementation";
      const { res, hook, dispatchId } = await run("i-late-" + phase, phase, { externalReviewPending: { headSha: SHA } });
      expect(res.status).toBe(200);
      expect(hook).toHaveBeenCalledTimes(1);
      expect(hook).toHaveBeenCalledWith({
        dispatchId, owner: "o", repo: "r", prNumber: 99, prUrl: "https://github.com/o/r/pull/99", headSha: SHA,
      });
    });

    function outbox() {
      return (dedup.getDb().prepare("SELECT * FROM late_review_pending").all()) as Array<Record<string, unknown>>;
    }

    it("leaves one outbox row with the head sha when the hook reports false (AII-1362)", async () => {
      const { dispatchId } = await run("i-late-false", "implementation", { externalReviewPending: { headSha: SHA } }, (async () => false) as never);
      expect(outbox()).toEqual([expect.objectContaining({
        workflow_key: dispatchId, dispatch_id: dispatchId, head_sha: SHA, attempt_id: null,
        pr_url: "https://github.com/o/r/pull/99",
      })]);
    });

    it("clears the outbox row at once when the first submit settled, and keeps it when the hook throws (AII-1362)", async () => {
      await run("i-late-true", "implementation", { externalReviewPending: { headSha: SHA } }, (async () => true) as never);
      await run("i-late-void", "implementation", { externalReviewPending: { headSha: SHA } });
      expect(outbox()).toEqual([]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await run("i-late-thr", "implementation", { externalReviewPending: { headSha: SHA } }, async () => { throw new Error("boom"); });
      warn.mockRestore();
      expect(outbox()).toHaveLength(1);
    });

    it("writes no outbox row and submits nothing for a gap-analysis result (AII-1362)", async () => {
      const { hook } = await run("i-late-gap", "gap-analysis", { externalReviewPending: { headSha: SHA } }, (async () => false) as never);
      expect(hook).not.toHaveBeenCalled();
      expect(outbox()).toEqual([]);
    });

    it("sweep submits an initial-run outbox row with its head sha and no gapFill, then clears it (AII-1362)", async () => {
      const { dispatchId } = await run("i-late-sweep", "implementation", { externalReviewPending: { headSha: SHA } }, (async () => false) as never);
      const submit = vi.fn(async () => {});
      expect(await runnerCallback.resubmitPendingGapFillReviews({ ready: () => false, submit })).toBe(0);
      expect(submit).not.toHaveBeenCalled();
      const failing = vi.fn(async () => false as const);
      await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit: failing });
      expect(outbox()).toHaveLength(1);
      await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledWith({
        dispatchId, owner: "o", repo: "r", prNumber: 99, prUrl: "https://github.com/o/r/pull/99", headSha: SHA,
      });
      expect(outbox()).toEqual([]);
    });

    it("does not submit without the field, without prUrl, or with a malformed field", async () => {
      const absent = await run("i-late-absent", "implementation", {});
      const noUrl = await run("i-late-nourl", "implementation", { externalReviewPending: { headSha: SHA }, prUrl: undefined });
      const bad = await run("i-late-bad", "implementation", { externalReviewPending: { headSha: "xyz" } });
      for (const r of [absent, noUrl, bad]) {
        expect(r.hook).not.toHaveBeenCalled();
        expect(r.res.status).toBe(200);
      }
      expect(noUrl.res.body).toEqual(absent.res.body);
    });

    it("does not change the response when the hook throws", async () => {
      const absent = await run("i-late-base", "implementation", {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const thrown = await run("i-late-throw", "implementation", { externalReviewPending: { headSha: SHA } }, async () => {
        throw new Error("boom");
      });
      warn.mockRestore();
      expect(thrown.hook).toHaveBeenCalledTimes(1);
      expect(thrown.res.status).toBe(absent.res.status);
      // Like every other best-effort step here, the error surfaces as a warning only.
      expect(thrown.res.body).toEqual({ ...absent.res.body, warnings: ["submitLateExternalReview: boom"] });
    });
  });

  describe("resubmitPendingGapFillReviews (AII-1304)", () => {
    const NOW = Date.UTC(2026, 0, 10, 12);
    const HOUR = 3600_000;
    function pendingRow(id: string, over: { phase?: string; prUrl?: string | null; agoMs?: number } = {}) {
      const dispatchId = `d-${id}`;
      const rowId = log.appendLog(makeAppendLogEntry({
        issueId: id, repo: "o/r", dispatchId, phase: over.phase ?? "gap-analysis",
      }));
      log.updateJobStatus(rowId, "completed", "external_review_pending", over.prUrl === undefined ? "https://github.com/o/r/pull/7" : over.prUrl);
      return { rowId, dispatchId };
    }
    async function setCompleted(rowId: number, at: number) {
      dedup.getDb().prepare("UPDATE dispatch_log SET completed_at = ? WHERE id = ?").run(at, rowId);
    }

    it("the sweep submits a row's stored head, and no headSha key for a row with none (AII-1596)", async () => {
      const withHead = pendingRow("i-sweep-head");
      const noHead = pendingRow("i-sweep-nohead");
      const head = "0123456789abcdef0123456789abcdef01234567";
      log.setLateReviewHeadSha(withHead.rowId, head);
      await setCompleted(withHead.rowId, NOW - HOUR);
      await setCompleted(noHead.rowId, NOW - HOUR);
      const submit = vi.fn(async () => {});
      await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, now: NOW });
      const inputs = (submit.mock.calls as unknown as Record<string, unknown>[][]).map((c) => c[0]!);
      const h = inputs.find((i) => i.rowId === withHead.rowId)!;
      const n = inputs.find((i) => i.rowId === noHead.rowId)!;
      expect(h.headSha).toBe(head);
      expect(Object.keys(n).includes("headSha")).toBe(false);
    });

    it("a not-ready callback leaves the row pending; the next ready tick submits once, a second submits nothing", async () => {
      const { rowId, dispatchId } = pendingRow("i-sweep");
      await setCompleted(rowId, NOW - HOUR);
      const submit = vi.fn(async () => {});
      expect(await runnerCallback.resubmitPendingGapFillReviews({ ready: () => false, submit, now: NOW })).toBe(0);
      expect(submit).not.toHaveBeenCalled();
      expect(log.getJobById(rowId)?.conclusion).toBe("external_review_pending");
      await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, now: NOW });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledWith({
        dispatchId, owner: "o", repo: "r", prNumber: 7, prUrl: "https://github.com/o/r/pull/7", gapFill: true, rowId,
      });
      // Idempotent through the workflow key: the real hook answers `conflict` and the row is unchanged.
    });

    it("re-submits a pending review-fix attempt with its attemptId once, then clears it (AII-1307)", async () => {
      log.recordPendingLateReview({ workflowKey: "d-att-att-1", dispatchId: "d-att", prUrl: "https://github.com/o/r/pull/7", attemptId: "att-1" }, NOW - HOUR);
      const submit = vi.fn(async () => {});
      expect(await runnerCallback.resubmitPendingGapFillReviews({ ready: () => false, submit, now: NOW })).toBe(0);
      expect(submit).not.toHaveBeenCalled();
      await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, now: NOW });
      expect(submit).toHaveBeenCalledWith({
        dispatchId: "d-att", owner: "o", repo: "r", prNumber: 7, prUrl: "https://github.com/o/r/pull/7", gapFill: true, attemptId: "att-1",
      });
      await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, now: NOW });
      expect(submit).toHaveBeenCalledTimes(1);
    });

    it("re-submits a pending review-fix attempt's stored head with gapFill and attemptId (AII-1596)", async () => {
      const head = "c".repeat(40);
      log.recordPendingLateReview({ workflowKey: "d-att3-att-3", dispatchId: "d-att3", prUrl: "https://github.com/o/r/pull/7", attemptId: "att-3", headSha: head }, NOW - HOUR);
      const submit = vi.fn(async () => {});
      await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, now: NOW });
      expect(submit).toHaveBeenCalledWith({
        dispatchId: "d-att3", owner: "o", repo: "r", prNumber: 7, prUrl: "https://github.com/o/r/pull/7", gapFill: true, attemptId: "att-3", headSha: head,
      });
    });

    it("keeps a pending review-fix attempt when the hook reports the submit did not settle (AII-1307)", async () => {
      log.recordPendingLateReview({ workflowKey: "d-att2-att-2", dispatchId: "d-att2", prUrl: "https://github.com/o/r/pull/7", attemptId: "att-2" }, NOW - HOUR);
      const submit = vi.fn(async () => false);
      expect(await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, now: NOW })).toBe(0);
      await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, now: NOW });
      expect(submit).toHaveBeenCalledTimes(2);
    });

    it("respects the 24 h window", async () => {
      const old = pendingRow("i-old");
      const fresh = pendingRow("i-fresh");
      await setCompleted(old.rowId, NOW - 25 * HOUR);
      await setCompleted(fresh.rowId, NOW - 23 * HOUR);
      const submit = vi.fn(async () => {});
      await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, now: NOW });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledWith(expect.objectContaining({ dispatchId: fresh.dispatchId }));
    });

    describe("settles a row before it submits (AII-1524)", () => {
      const conclusionOf = (rowId: number) => log.getJobById(rowId)?.conclusion;

      it("a finished workflow settles the row with its ending, logs once, and submits nothing", async () => {
        const { rowId, dispatchId } = pendingRow("i-fin");
        await setCompleted(rowId, NOW - HOUR);
        const submit = vi.fn(async () => {});
        const getState = vi.fn(async () => ({ state: "finished", outcome: "timed-out" }) as const);
        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
        await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, getState, now: NOW });
        await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, getState, now: NOW });
        const lines = logSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("settled"));
        logSpy.mockRestore();
        expect(getState).toHaveBeenCalledWith(dispatchId);
        expect(submit).not.toHaveBeenCalled();
        expect(conclusionOf(rowId)).toBe("late_review_timed-out");
        expect(log.getJobById(rowId)?.approved).toBe(false);
        expect(lines).toEqual([`[late-review-sweep] row ${rowId} settled: timed-out`]);
      });

      it("a finished approved workflow marks the row approved", async () => {
        const { rowId } = pendingRow("i-fin-ok");
        await setCompleted(rowId, NOW - HOUR);
        const submit = vi.fn(async () => {});
        await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, getState: async () => ({ state: "finished", outcome: "approved" }), now: NOW });
        expect(submit).not.toHaveBeenCalled();
        expect(conclusionOf(rowId)).toBe("late_review_approved");
        expect(log.getJobById(rowId)?.approved).toBe(true);
      });

      it("a running workflow submits nothing and leaves the row", async () => {
        const { rowId } = pendingRow("i-run");
        await setCompleted(rowId, NOW - HOUR);
        const submit = vi.fn(async () => {});
        await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, getState: async () => ({ state: "running" }), now: NOW });
        expect(submit).not.toHaveBeenCalled();
        expect(conclusionOf(rowId)).toBe("external_review_pending");
      });

      it("an unreadable state or PR changes nothing and submits nothing", async () => {
        const { rowId } = pendingRow("i-unk");
        await setCompleted(rowId, NOW - HOUR);
        const submit = vi.fn(async () => {});
        await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, getState: async () => ({ state: "unavailable" }), getPrClosed: async () => false, now: NOW });
        await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, getState: async () => ({ state: "absent" }), getPrClosed: async () => null, now: NOW });
        expect(submit).not.toHaveBeenCalled();
        expect(conclusionOf(rowId)).toBe("external_review_pending");
      });

      it("an absent workflow on an open PR submits once, with the row id", async () => {
        const { rowId, dispatchId } = pendingRow("i-abs");
        await setCompleted(rowId, NOW - HOUR);
        const submit = vi.fn(async () => {});
        await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, getState: async () => ({ state: "absent" }), getPrClosed: async () => false, now: NOW });
        expect(submit).toHaveBeenCalledTimes(1);
        expect(submit).toHaveBeenCalledWith({ dispatchId, owner: "o", repo: "r", prNumber: 7, prUrl: "https://github.com/o/r/pull/7", gapFill: true, rowId });
      });

      it("a merged or closed PR marks the row late_review_pr_closed without a state read or a submit", async () => {
        const merged = pendingRow("i-merged");
        await setCompleted(merged.rowId, NOW - HOUR);
        const submit = vi.fn(async () => {});
        const getState = vi.fn(async () => ({ state: "absent" }) as const);
        await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, getState, getPrClosed: async () => true, now: NOW });
        expect(conclusionOf(merged.rowId)).toBe("late_review_pr_closed");
        expect(submit).not.toHaveBeenCalled();
        expect(getState).not.toHaveBeenCalled();
        // Settled: the next sweep does not select it.
        expect(log.getGapFillRowsAwaitingLateReview(NOW - 24 * HOUR)).toEqual([]);
      });

      it("recordLateReviewEnding never replaces a mark a later write set", () => {
        const { rowId } = pendingRow("i-guard");
        log.stampJobApproved(rowId, "https://github.com/o/r/pull/7");
        expect(log.recordLateReviewEnding(rowId, "superseded")).toBe(false);
        expect(conclusionOf(rowId)).toBe("runner_approved");
      });
    });

    it("skips approved, non-gap-fill, and PR-less rows", async () => {
      const approved = pendingRow("i-appr");
      log.stampJobApproved(approved.rowId, "https://github.com/o/r/pull/7");
      const impl = pendingRow("i-impl", { phase: "implementation" });
      const noPr = pendingRow("i-nopr", { prUrl: null });
      for (const r of [approved, impl, noPr]) await setCompleted(r.rowId, NOW - HOUR);
      const submit = vi.fn(async () => {});
      await runnerCallback.resubmitPendingGapFillReviews({ ready: () => true, submit, now: NOW });
      expect(submit).not.toHaveBeenCalled();
    });
  });

  it("does NOT write runner_approved on INSTALL_FAILED coded failure", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i-install-failed",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i-install-failed",
      issueIdentifier: "ENG-4b",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "INSTALL_FAILED",
        failureReason: "Dependency install failed twice (npm ci); the change was approved by review but never built or tested.",
        comments: [],
        prUrl: "https://github.com/o/r/pull/99",
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
    });
    expect(res.status).toBe(200);
    expect(log.getJobById(jobId)?.conclusion).not.toBe("runner_approved");
  });

  it("does NOT write runner_approved on MAX_TURNS_EXHAUSTED coded failure", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i-maxturn",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i-maxturn",
      issueIdentifier: "ENG-5",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "MAX_TURNS_EXHAUSTED",
        comments: [],
        prUrl: "https://github.com/o/r/pull/100",
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
    });
    expect(res.status).toBe(200);
    expect(log.getJobById(jobId)?.conclusion).not.toBe("runner_approved");
  });

  it("renders the last successful stage from the job's step log in the failure comment (BAC-27112)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Implement it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    stepLog.upsertStepRecord(jobId, {
      ...STEP,
      id: "clone",
      type: "clone",
      status: "passed",
      ended_at: "2026-05-27T00:00:01.000Z",
      parent_step_id: null,
    });
    stepLog.upsertStepRecord(jobId, {
      ...STEP,
      id: "install",
      type: "custom",
      status: "passed",
      ended_at: "2026-05-27T00:00:02.000Z",
      parent_step_id: null,
    });
    stepLog.upsertStepRecord(jobId, {
      ...STEP,
      id: "push",
      type: "push",
      status: "failed",
      ended_at: "2026-05-27T00:00:03.000Z",
      parent_step_id: null,
    });
    const fake = new FakeProvider({ recordCalls: true });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureReason: "lease rejected",
        comments: [],
        failure: { ...VALID_FAILURE, stage: "push" },
      } as unknown as RunnerCallbackModule.RunnerResultBody,
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    const call = fake.recordedCalls().find((c) => c.method === "markImplementationFailed");
    expect(call?.args[2]).toContain("Last successful stage: `install`.");
  });

  it("stamps failureCommentedAt once markImplementationFailed has posted, so the monitor skips its own comment (BAC-27112 follow-up)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Implement it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureReason: "tests fail",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
    });
    expect(res.status).toBe(200);
    expect(log.getJobById(jobId)?.failureCommentedAt).not.toBeNull();
  });

  it("leaves failureCommentedAt unset when markImplementationFailed itself throws, so the monitor backstop still fires (BAC-27112 follow-up)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Implement it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const fake = new FakeProvider();
    fake.markImplementationFailed = async () => {
      throw new Error("provider down");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureReason: "tests fail",
        comments: [],
        failure: VALID_FAILURE,
      } as unknown as RunnerCallbackModule.RunnerResultBody,
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    const job = log.getJobById(jobId);
    expect(job?.failure).not.toBeNull();
    expect(job?.failureCommentedAt).toBeNull();
  });

  it("leaves failureCommentedAt unset when markImplementationFailed returns false (no comment posted), so the monitor still posts (BAC-27112 follow-up)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Implement it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const fake = new FakeProvider();
    fake.markImplementationFailed = async () => false;

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureReason: "tests fail",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    expect(log.getJobById(jobId)?.failureCommentedAt).toBeNull();
  });

  it("never stamps failureCommentedAt before the provider call resolves — a process death mid-call must leave the stamp unset so the monitor backstop still fires, not a silent no-comment (BAC-27112 round-seven revert)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Implement it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });

    // Simulates the orchestrator process dying mid-call: the provider promise is issued
    // but never settles, standing in for a crash after the network call went out but
    // before a response came back. The callback's token is one-time-use with no retry, so
    // if failureCommentedAt were pre-claimed before this point, the job would be left with
    // no ticket comment at all and no way to recover one.
    const fake = new FakeProvider();
    let markImplementationFailedCalls = 0;
    // This test's whole point is that the provider WAS reached but never settled — replacing
    // markImplementationFailed with a function that is never invoked would make the
    // assertions below pass vacuously (failureCommentedAt stays null either way), so the call
    // itself must be independently verified, not just its absence of an effect.
    fake.markImplementationFailed = () => {
      markImplementationFailedCalls++;
      return new Promise<boolean>(() => {});
    };

    const resultPromise = runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureReason: "tests fail",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    void resultPromise; // deliberately never awaited — it never resolves

    // Drain the microtask queue so everything up to the awaited provider call has run.
    for (let i = 0; i < 50; i++) await Promise.resolve();

    expect(log.getJobById(jobId)?.failureCommentedAt).toBeNull();
    // The monitor backstop must still consider this job unclaimed while the provider call
    // is (forever) in flight.
    expect(
      shouldPostMonitorClassificationComment({
        failureCommentedAt: log.getJobById(jobId)?.failureCommentedAt ?? null,
      }),
    ).toBe(true);
    // Proves the provider was actually reached — without this, the assertions above would
    // pass identically if markImplementationFailed were never called at all.
    expect(markImplementationFailedCalls).toBe(1);
  });
});

// A failure only the runner sees reaches the setup checks through its authenticated result (AII-1546).
describe("handleRunnerResult — a runner-reported failure names the setup checks that explain it", () => {
  let send: Awaited<ReturnType<typeof recordRechecks>>;
  beforeEach(async () => {
    send = await recordRechecks();
  });

  const record = (code: string, category: FailureRecord["category"] = "auth"): FailureRecord =>
    ({ category, code, stage: "push", attempt: 1, retryable: false, message: "refused", evidence: { truncated: false } });

  async function fail(phase: "implementation" | "planning", body: { failure?: FailureRecord; failureCode?: string; referenceRepoResults?: ReferenceRepoResult[] }, beforeResult?: (dispatchId: string) => void) {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase,
      ttlSeconds: phase === "planning" ? runnerTokens.PLANNING_TTL_SECONDS : runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    beforeResult?.(dispatchId);
    // The dispatch's job row, which every dispatch writes before its run starts.
    log.appendLog({ issueId: "i", issueIdentifier: "ENG-1", issueTitle: "Fix it", teamKey: "ENG", repo: "o/r", dispatchId, executionMode: "github-actions", phase });
    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase, outcome: "failure", failureReason: "refused", comments: [], ...body },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    const method = phase === "planning" ? "markPlanningFailed" : "markImplementationFailed";
    return { comment: String(fake.recordedCalls().find((c) => c.method === method)?.args[2]), comments: fake.commentsFor("i") };
  }

  it.each([
    ["a refused git push", { failure: record("GIT_AUTH") }],
    ["an unreadable check run, reported by code alone", { failureCode: "CHECKS_PERMISSION_DENIED" }],
  ])("%s names github.permissions in the failure comment and asks for it to run again for the project", async (_name, body) => {
    const { comment } = await fail("implementation", body);
    expect(send.mock.calls).toEqual([[{ id: "github.permissions", project: "ENG", cause: "runner-reported" }]]);
    expect(comment).toContain("`github.permissions`");
  });

  it("a refused model credential on a run without a managed credential names the adoption check, in planning's comment too", async () => {
    const { comment } = await fail("planning", { failure: record("PROVIDER_AUTH") });
    expect(send.mock.calls).toEqual([[{ id: "model.credentials-adopted", project: "ENG", cause: "runner-reported" }]]);
    expect(comment).toContain("`model.credentials-adopted`");
  });

  it("a refused model credential on a project with configured model access names no check, since the adoption check passes for it", async () => {
    // Imported after testDb's reset, so it writes the database runner-callback.ts reads.
    const store = await import("../agent-config-store.js");
    store.saveAccountProfileRevision({ profileId: "claude-main", identity: "Claude Main", revision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key", metadata: { credentialRef: "vault/claude-main" } });
    const stage = { agent: "claude", provider: "anthropic", model: "m-1", accountProfileId: "claude-main", invocationTimeoutMs: 60_000 } as const;
    store.setOrchestratorDefaults({ version: 1, mode: "configured", stages: { planning: stage, implementation: stage, review: stage } });
    store.setProjectConfigured("ENG", true);
    const { comment } = await fail("implementation", { failure: record("PROVIDER_AUTH") });
    expect(send).not.toHaveBeenCalled();
    expect(comment).not.toContain("/admin#setup");
  });

  it("a refused model credential on a run dispatched with a managed credential names no check, though its project has since gone back to legacy", async () => {
    // The dispatch's frozen stage snapshot, the row agent-run preparation writes when it launches a managed run.
    const snapshot = makeSnapshot();
    const { comment } = await fail("implementation", { failure: record("PROVIDER_AUTH") }, (dispatchId) => {
      dedup.getDb().prepare(`INSERT INTO run_agent_config_snapshots
        (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
        VALUES (?, ?, 'ENG', ?, ?, ?, ?)`).run(snapshot.snapshotId, dispatchId,
        JSON.stringify({ stages: snapshot.stages, profiles: snapshot.profiles }), JSON.stringify(snapshot.sources), JSON.stringify(snapshot.configRevisions), Date.now());
    });
    expect(send).not.toHaveBeenCalled();
    expect(comment).not.toContain("/admin#setup");
  });

  it("a failure no setup fault explains keeps its comment as it was and asks for nothing", async () => {
    const { comment } = await fail("implementation", { failure: record("PROVIDER_OVERLOADED", "transient") });
    expect(send).not.toHaveBeenCalled();
    expect(comment).not.toContain("/admin#setup");
  });

  it.each([
    ["the App cannot reach a private one", "no-auth", true],
    ["its declared ref is missing", "ref-not-found", true],
    ["its token could not be minted", "token-error", true],
    ["a network or git error stopped its clone", "clone-error", false],
    ["its declared path is invalid", "path-invalid", false],
  ] as const)("a reference repository that missed the run because %s names github.reference-repos only for a cause that check reads", async (_name, cause, named) => {
    const referenceRepoResults: ReferenceRepoResult[] = [{ repo: "https://github.com/a/b", path: "refs/b", ref: undefined, arrived: false, cause }];
    const { comments } = await fail("implementation", { failure: record("PROVIDER_OVERLOADED", "transient"), referenceRepoResults });
    const refComment = comments.find((c) => c.includes("reference repositor"));
    expect(send.mock.calls).toEqual(named ? [[{ id: "github.reference-repos", project: "ENG", cause: "runner-reported" }]] : []);
    expect(refComment?.includes("`github.reference-repos`")).toBe(named);
  });
});

describe("handleRunnerResult — reference repositories", () => {
  it("posts a comment naming each missing repo with a human-readable cause", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    const referenceRepoResults: ReferenceRepoResult[] = [
      { repo: "https://github.com/a/b", path: "refs/b", ref: undefined, arrived: false, cause: "no-auth" },
    ];

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        referenceRepoResults,
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    const comments = fake.commentsFor("i");
    const refComment = comments.find((c) => c.includes("reference repositor"));
    expect(refComment).toBeDefined();
    expect(refComment).toContain("https://github.com/a/b");
    expect(refComment).toContain("GitHub App is not installed");
  });

  it("does not post a reference-repo comment when all repos arrived", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    const referenceRepoResults: ReferenceRepoResult[] = [
      { repo: "https://github.com/a/b", path: "refs/b", ref: undefined, arrived: true },
    ];

    await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        referenceRepoResults,
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    const comments = fake.commentsFor("i");
    expect(comments.some((c) => c.includes("reference repositor"))).toBe(false);
  });

  it("does not post a reference-repo comment when referenceRepoResults is absent", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });

    await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    const comments = fake.commentsFor("i");
    expect(comments.some((c) => c.includes("reference repositor"))).toBe(false);
  });

  it("does not change run classification when a reference repo is missing", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    const referenceRepoResults: ReferenceRepoResult[] = [
      { repo: "https://github.com/a/b", path: "refs/b", ref: undefined, arrived: false, cause: "clone-error" },
    ];

    await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        referenceRepoResults,
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    const calls = fake.recordedCalls();
    expect(calls.find((c) => c.method === "markPrReady")).toBeDefined();
    expect(calls.find((c) => c.method === "markImplementationFailed")).toBeUndefined();
  });

  it("posts missing-repo comment and preserves failure classification on failure", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    const referenceRepoResults: ReferenceRepoResult[] = [
      { repo: "https://github.com/a/b", path: "refs/b", ref: undefined, arrived: false, cause: "ref-not-found" },
    ];

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "REVIEW_UNAPPROVED",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        referenceRepoResults,
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    const calls = fake.recordedCalls();
    expect(calls.find((c) => c.method === "markImplementationFailed")).toBeDefined();
    const comments = fake.commentsFor("i");
    expect(comments.some((c) => c.includes("reference repositor"))).toBe(true);
  });

  it("names only missed repos in the comment when some arrived and some did not", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    const referenceRepoResults: ReferenceRepoResult[] = [
      { repo: "https://github.com/a/b", path: "refs/b", ref: undefined, arrived: true },
      { repo: "https://github.com/c/d", path: "refs/d", ref: "main", arrived: false, cause: "token-error" },
    ];

    await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        referenceRepoResults,
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    const comments = fake.commentsFor("i");
    const refComment = comments.find((c) => c.includes("reference repositor"));
    expect(refComment).toBeDefined();
    expect(refComment).toContain("https://github.com/c/d");
    expect(refComment).not.toContain("https://github.com/a/b");
  });

  it("returns 200 with a warning when posting the missing-repo comment throws", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    fake.postComment = async () => {
      throw new Error("network down");
    };
    // Silence the expected console.error noise.
    vi.spyOn(console, "error").mockImplementation(() => {});
    const referenceRepoResults: ReferenceRepoResult[] = [
      { repo: "https://github.com/a/b", path: "refs/b", ref: undefined, arrived: false, cause: "no-auth" },
    ];

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        // Empty so the per-comment loop never calls postComment: the only call left is
        // the reference-repo one, so the warning cannot have come from anywhere else.
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        referenceRepoResults,
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    expect(
      (res.body.warnings as string[]).some((w) => w.includes("missing-reference-repos")),
    ).toBe(true);
  });

});

describe("handleRunnerProgress", () => {
  it("returns 401 before validating body when bearer token is invalid", async () => {
    const res = await runnerCallback.handleRunnerProgress({
      authorization: "Bearer invalid",
      body: {} as never,
      secret: SECRET,
    });

    expect(res.status).toBe(401);
    expect(res.body.error).not.toBe("step_required");
  });

  it("persists a step report by reusable progress token", async () => {
    const dispatchId = "dispatch-progress";
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      audience: "progress",
      dispatchId,
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Implement it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });

    const first = await runnerCallback.handleRunnerProgress({
      authorization: `Bearer ${token}`,
      body: { step: STEP },
      secret: SECRET,
    });
    const second = await runnerCallback.handleRunnerProgress({
      authorization: `Bearer ${token}`,
      body: { step: { ...STEP, status: "passed", ended_at: "2026-05-27T00:01:00.000Z" } },
      secret: SECRET,
    });

    expect(first).toEqual({ status: 200, body: progressAccepted.json });
    expect(second.status).toBe(200);
    expect(stepLog.getStepsByJobId(jobId)).toMatchObject([
      {
        stepId: "implement.1",
        stepType: "implement",
        status: "passed",
        endedAt: "2026-05-27T00:01:00.000Z",
      },
    ]);
  });

  it("uses authenticated progress to correct a swapped concurrent run association", async () => {
    const dispatchId = "dispatch-correct";
    const { token } = runnerTokens.mintRunToken({
      issueId: "correct-issue",
      mappingTeamKey: "ENG",
      phase: "implementation",
      audience: "progress",
      dispatchId,
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const correctJobId = log.appendLog({
      issueId: "correct-issue",
      issueIdentifier: "ENG-1",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const siblingJobId = log.appendLog({
      issueId: "sibling-issue",
      issueIdentifier: "ENG-2",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId: "dispatch-sibling",
      executionMode: "github-actions",
    });

    // The heuristic lookup raced and assigned each job the other run.
    log.updateJobRunId(correctJobId, 222);
    log.updateJobRunId(siblingJobId, 111);

    const res = await runnerCallback.handleRunnerProgress({
      authorization: `Bearer ${token}`,
      body: { step: STEP, githubRunId: 111 },
      secret: SECRET,
    });

    expect(res.status).toBe(200);
    const jobs = log.listLog();
    expect(jobs.find((job) => job.id === correctJobId)).toMatchObject({
      runId: 111,
      status: "running",
    });
    expect(jobs.find((job) => job.id === siblingJobId)).toMatchObject({
      runId: null,
      status: "dispatched",
    });
  });

  it("rejects a malformed GitHub run ID without changing the job", async () => {
    const dispatchId = "dispatch-invalid-run";
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      audience: "progress",
      dispatchId,
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });

    const res = await runnerCallback.handleRunnerProgress({
      authorization: `Bearer ${token}`,
      body: { step: STEP, githubRunId: -1 },
      secret: SECRET,
    });

    expect(res).toMatchObject({ status: 400, body: { error: "invalid_github_run_id" } });
    expect(log.listLog().find((job) => job.id === jobId)?.runId).toBeNull();
    expect(stepLog.getStepsByJobId(jobId)).toEqual([]);
  });

  it("binds run ID without a step — githubRunId-only body succeeds and records no step", async () => {
    const dispatchId = "dispatch-bind-only";
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      audience: "progress",
      dispatchId,
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });

    const res = await runnerCallback.handleRunnerProgress({
      authorization: `Bearer ${token}`,
      body: { githubRunId: 98765 },
      secret: SECRET,
    });

    expect(res.status).toBe(200);
    expect(log.listLog().find((job) => job.id === jobId)?.runId).toBe(98765);
    expect(stepLog.getStepsByJobId(jobId)).toEqual([]);
  });

  describe("kg-refresh step reports", () => {
    function kgToken() {
      return runnerTokens.mintRunToken({
        issueId: "kg",
        phase: "kg-refresh",
        audience: "progress",
        secret: SECRET,
        ttlSeconds: 600,
        mappingTeamKey: "KG",
      });
    }
    const kgStep = (extra: Record<string, unknown> = {}) => ({
      id: "kg-ingest",
      type: "custom",
      status: "running",
      started_at: "2026-10-07T00:00:00.000Z",
      ended_at: null,
      parent_step_id: null,
      inputs: {},
      outputs: {},
      logs_url: null,
      ...extra,
    }) as never;

    it("passes a validated step to the client", async () => {
      const { token, dispatchId } = kgToken();
      const kgRefreshClient = { progress: vi.fn(async () => ({ status: "accepted" as const })) };
      const res = await runnerCallback.handleRunnerProgress({
        authorization: `Bearer ${token}`,
        body: { step: kgStep() },
        secret: SECRET,
        kgRefreshClient: kgRefreshClient as never,
      });
      expect(res.status).toBe(200);
      expect(kgRefreshClient.progress).toHaveBeenCalledWith(dispatchId, expect.objectContaining({ id: "kg-ingest", status: "running" }));
    });

    it("calls the client with no step for a bare heartbeat", async () => {
      const { token, dispatchId } = kgToken();
      const kgRefreshClient = { progress: vi.fn(async () => ({ status: "accepted" as const })) };
      const res = await runnerCallback.handleRunnerProgress({
        authorization: `Bearer ${token}`,
        body: {},
        secret: SECRET,
        kgRefreshClient: kgRefreshClient as never,
      });
      expect(res.status).toBe(200);
      expect(kgRefreshClient.progress).toHaveBeenCalledWith(dispatchId);
    });

    it("answers 400 invalid_step_id for a malformed step", async () => {
      const { token } = kgToken();
      const kgRefreshClient = { progress: vi.fn(async () => ({ status: "accepted" as const })) };
      const res = await runnerCallback.handleRunnerProgress({
        authorization: `Bearer ${token}`,
        body: { step: { id: 1 } } as never,
        secret: SECRET,
        kgRefreshClient: kgRefreshClient as never,
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: "invalid_step_id" });
      expect(kgRefreshClient.progress).not.toHaveBeenCalled();
    });

    it("redacts credentials before the client is called", async () => {
      const { token } = kgToken();
      const kgRefreshClient = { progress: vi.fn(async (..._args: unknown[]) => ({ status: "accepted" })) };
      await runnerCallback.handleRunnerProgress({
        authorization: `Bearer ${token}`,
        body: { step: kgStep({ inputs: { githubToken: "ghs_secret", machineNonce: "n", repoOwner: "org" } }) },
        secret: SECRET,
        kgRefreshClient: kgRefreshClient as never,
      });
      const sent = kgRefreshClient.progress.mock.calls[0]![1];
      expect(JSON.stringify(sent)).not.toContain("ghs_secret");
      expect((sent as { inputs: unknown }).inputs).toEqual({ repoOwner: "org" });
    });

    // A loop, not `it.each`: the producer guard (restate-producer-guard.test.ts) scans for a literal `it("contract: ...` title.
    for (const { shape, runId } of [
      { shape: "without GITHUB_RUN_ID", runId: "" },
      { shape: "with GITHUB_RUN_ID (GitHub Actions)", runId: "123456" },
    ]) it(`contract: KgRefresh.progress — a real TokenStepReporter step post is accepted by the real handler (${shape})`, async () => {
      vi.stubEnv("GITHUB_RUN_ID", runId);
      const { token, dispatchId } = kgToken();
      const kgRefreshClient = { progress: vi.fn(async () => ({ status: "accepted" as const })) };
      const responses: Array<{ status: number }> = [];
      const urls: string[] = [];
      const bodies: Array<Record<string, unknown>> = [];
      const fetchImpl = (async (url: string, init?: RequestInit) => {
        urls.push(url);
        bodies.push(JSON.parse(init?.body as string));
        const headers = init?.headers as Record<string, string>;
        const res = await runnerCallback.handleRunnerProgress({
          authorization: headers.Authorization,
          body: JSON.parse(init?.body as string),
          secret: SECRET,
          kgRefreshClient: kgRefreshClient as never,
        });
        responses.push(res);
        return new Response(JSON.stringify(res.body), { status: res.status });
      }) as unknown as typeof fetch;

      const { TokenStepReporter } = await import("../pipeline/reporter.js");
      await new TokenStepReporter("http://orchestrator.test", token, { fetchImpl, retryDelaysMs: [] }).report(kgStep() as never);

      expect(urls).toEqual(["http://orchestrator.test/runner/progress"]);
      expect(responses.map((r) => r.status)).toEqual([200]);
      expect(kgRefreshClient.progress).toHaveBeenCalledWith(dispatchId, expect.objectContaining({ id: "kg-ingest" }));
      if (runId) expect(bodies[0]).toMatchObject({ githubRunId: Number(runId) });
      else expect(bodies[0]).not.toHaveProperty("githubRunId");
    });
  });
});

describe("handleRunnerPlanningContext", () => {
  function mintProgress(issueId: string, mappingTeamKey: string) {
    return runnerTokens.mintRunToken({
      issueId,
      mappingTeamKey,
      phase: "implementation",
      audience: "progress",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
  }

  it("returns 401 when the bearer token is missing or invalid", async () => {
    const res = await runnerCallback.handleRunnerPlanningContext({
      authorization: "Bearer nope",
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(401);
  });

  it("rejects a one-shot result token (wrong audience)", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      audience: "result",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const res = await runnerCallback.handleRunnerPlanningContext({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(401);
  });

  it("returns the provider's planning context for the token's issue", async () => {
    const { token } = mintProgress("issue-xyz", "ENG");
    const provider = new FakeProvider({ planningContext: "## Planning Context\n\nUse the widget pattern." });
    const spy = vi.spyOn(provider, "fetchPlanningContext");

    const res = await runnerCallback.handleRunnerPlanningContext({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      resolveProvider: makeResolve(provider),
    });

    expect(res.status).toBe(200);
    expect(res.body.planningContext).toContain("Use the widget pattern.");
    expect(spy).toHaveBeenCalledWith("issue-xyz");
  });

  it("does not consume the token — it can be fetched more than once", async () => {
    const { token } = mintProgress("issue-xyz", "ENG");
    const provider = new FakeProvider({ planningContext: "ctx" });
    const call = () =>
      runnerCallback.handleRunnerPlanningContext({
        authorization: `Bearer ${token}`,
        secret: SECRET,
        resolveProvider: makeResolve(provider),
      });
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(200);
  });

  it("returns empty context (200) when the mapping was deleted", async () => {
    const { token } = mintProgress("issue-xyz", "ENG");
    const res = await runnerCallback.handleRunnerPlanningContext({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      resolveProvider: makeResolve(null),
    });
    expect(res).toEqual({ status: 200, body: noPlanningContext.json });
  });
});

describe("handleRunnerResult — gap-analysis disposition-gated resolution", () => {
  const seed = (body: string) => {
    reviewStore.upsertReviewFinding({ repo: "org/repo", prNumber: 12, source: "github-review", severity: "blocking", body });
    return reviewStore.listOpenReviewFindings("org/repo", 12).find((f) => f.body === body)!;
  };
  const setup = () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");
    return { token, dispatchId };
  };
  const call = (token: string, findingDispositions: unknown[]) =>
    runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "gap-analysis", outcome: "success", comments: [], findingDispositions } as never,
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
  const disp = (f: { findingKey: string }, disposition: string) => ({ findingKey: f.findingKey, disposition, reason: "r" });
  const status = (id: number) => reviewStore.getReviewFindingById(id)?.status;
  const countLines = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("[runner-callback] gap-analysis findings"));

  it("snapshot path: resolves fixed, rejects invalid, leaves the undisposed finding open, defers follow-up", async () => {
    const a = seed("a");
    const b = seed("b");
    const c = seed("c");
    const d = seed("d");
    const outside = seed("outside");
    const { token, dispatchId } = setup();
    reviewFixQueue.recordReviewFixDispatch({
      queueId: 1,
      dispatchId,
      repo: "org/repo",
      prNumber: 12,
      findingIds: [a.id, b.id, c.id, d.id],
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    let res;
    let lines: string[] = [];
    try {
      res = await call(token, [disp(a, "fixed"), disp(b, "invalid"), disp(d, "follow-up"), disp(outside, "fixed")]);
      lines = countLines(logSpy);
    } finally {
      logSpy.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("resolved=1 deferred_on_pr=1 rejected=1 left_open=1");
    expect(status(a.id)).toBe("resolved");
    expect(status(b.id)).toBe("rejected");
    expect(status(c.id)).toBe("open");
    expect(status(d.id)).toBe("deferred");
    expect(status(outside.id)).toBe("open");
  });

  it("no-snapshot path: same rule, and findings seen after dispatch stay open", async () => {
    // Covers a key-bearing caller on the no-snapshot path.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-27T00:00:00.000Z"));
    const a = seed("a");
    const b = seed("b");
    const c = seed("c");
    vi.setSystemTime(new Date("2026-05-27T00:01:00.000Z"));
    const { token } = setup();
    vi.setSystemTime(new Date("2026-05-27T00:02:00.000Z"));
    const late = seed("late");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    let res;
    let lines: string[] = [];
    try {
      res = await call(token, [disp(a, "fixed"), disp(b, "invalid"), disp(late, "fixed")]);
      lines = countLines(logSpy);
    } finally {
      logSpy.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("resolved=1 deferred_on_pr=0 rejected=1 left_open=1");
    expect(status(a.id)).toBe("resolved");
    expect(status(b.id)).toBe("rejected");
    expect(status(c.id)).toBe("open");
    expect(status(late.id)).toBe("open");
  });

  it("no dispositions: nothing resolves", async () => {
    const a = seed("a");
    const { token } = setup();
    const res = await call(token, []);
    expect(res.status).toBe(200);
    expect(status(a.id)).toBe("open");
  });
});

describe("handleRunnerResult — gap-analysis", () => {
  it("posts comments but skips status transition on success", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.GAP_ANALYSIS_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "success",
        comments: [{ body: "gap note" }],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    expect(fake.commentsFor("i")).toEqual(["gap note"]);
    const calls = fake.recordedCalls();
    expect(calls.find((c) => c.method === "markPlanComplete")).toBeUndefined();
    expect(calls.find((c) => c.method === "markPrReady")).toBeUndefined();
  });

  it("resolves open review findings after a successful gap-analysis callback for the PR", async () => {
    reviewStore.upsertReviewFinding({
      repo: "org/repo",
      prNumber: 12,
      source: "github-review",
      severity: "blocking",
      body: "Fix me",
    });
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      repo: "org/repo",
      dispatchId,
    });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");
    const FIRST_KEY = reviewStore.listOpenReviewFindings("org/repo", 12)[0]!.findingKey;

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "success",
        comments: [],
        findingDispositions: [{ findingKey: FIRST_KEY, disposition: "fixed", reason: "done" }],
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });

    expect(res.status).toBe(200);
    expect(reviewStore.listOpenReviewFindings("org/repo", 12)).toEqual([]);
  });

  it("does not resolve review findings that arrived after the gap-fill dispatch started", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-27T00:00:00.000Z"));
    reviewStore.upsertReviewFinding({
      repo: "org/repo",
      prNumber: 12,
      source: "github-review",
      severity: "blocking",
      body: "Original feedback",
    });
    vi.setSystemTime(new Date("2026-05-27T00:01:00.000Z"));
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      repo: "org/repo",
      dispatchId,
    });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");
    vi.setSystemTime(new Date("2026-05-27T00:02:00.000Z"));
    reviewStore.upsertReviewFinding({
      repo: "org/repo",
      prNumber: 12,
      source: "github-review-thread",
      severity: "blocking",
      body: "New feedback that arrived while the gap-fill was running",
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "success",
        comments: [],
        findingDispositions: [
          { findingKey: reviewStore.getReviewFindingById(1)!.findingKey, disposition: "fixed", reason: "done" },
        ],
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });

    expect(res.status).toBe(200);
    expect(reviewStore.listOpenReviewFindings("org/repo", 12)).toMatchObject([
      { body: "New feedback that arrived while the gap-fill was running" },
    ]);
  });

  it("writes no approval mark on gap-analysis success and submits LateExternalReview with the row's PR (AII-1291)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i", mappingTeamKey: "ENG", phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET,
    });
    const jobId = log.appendLog(makeAppendLogEntry({ issueId: "i", issueIdentifier: "ENG-7", repo: "org/repo", dispatchId, phase: "gap-analysis" }));
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");
    const hook = vi.fn(async () => {});

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "gap-analysis", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
      submitLateExternalReview: hook as never,
    });

    expect(res.status).toBe(200);
    const job = log.getJobByDispatchId(dispatchId);
    expect(job?.status).toBe("completed");
    expect(job?.conclusion).toBe("external_review_pending");
    expect(job?.approved).toBe(false);
    expect(log.getRunRecordMergeVerdict("ENG-7", "https://github.com/org/repo/pull/12")).toBe("hold");
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith({
      dispatchId, owner: "org", repo: "repo", prNumber: 12, prUrl: "https://github.com/org/repo/pull/12", gapFill: true, rowId: expect.any(Number),
    });
  });

  it.each([
    ["restate", "restate", true],
    ["legacy", "legacy", true],
    ["NULL", null, true],
    ["a body with no externalReviewPending (NULL)", null, false],
    ["a body with no externalReviewPending (legacy)", "legacy", false],
    ["a body with no externalReviewPending", "restate", false],
  ] as const)("a gap-analysis success pins and submits the reported head for every lifecycle: %s (AII-1734)", async (name, lifecycle, withHead) => {
    const config = await import("../config.js");
    config.upsertMapping("ENG", makeMapping({ owner: "org", repo: "repo", reviewFixLifecycle: lifecycle }));
    const pushed = "0123456789abcdef0123456789abcdef01234567";
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: `i-head-${name}`, mappingTeamKey: "ENG", phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET,
    });
    const jobId = log.appendLog(makeAppendLogEntry({ issueId: `i-head-${name}`, issueIdentifier: "ENG-7", repo: "org/repo", dispatchId, phase: "gap-analysis" }));
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");
    let headAtSubmission: string | null | undefined;
    const hook = vi.fn(async () => {
      headAtSubmission = log.getJobById(jobId)?.lateReviewHeadSha;
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "gap-analysis", outcome: "success", comments: [], ...(name.startsWith("a body") ? {} : { externalReviewPending: { headSha: pushed } }) },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
      submitLateExternalReview: hook as never,
    });

    expect(res.status).toBe(200);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(headAtSubmission).toBe(withHead ? pushed : null);
    expect(hook).toHaveBeenCalledWith({
      dispatchId, owner: "org", repo: "repo", prNumber: 12, prUrl: "https://github.com/org/repo/pull/12", gapFill: true, rowId: jobId,
      ...(withHead ? { headSha: pushed } : {}),
    });
    expect(Object.keys((hook.mock.calls as unknown[][])[0]![0] as object).includes("headSha")).toBe(withHead);
    expect(log.getJobById(jobId)?.lateReviewHeadSha).toBe(withHead ? pushed : null);
  });

  it.each([
    ["throws", (async () => { throw new Error("boom"); }) as () => Promise<unknown>],
    ["rejects", () => Promise.reject(new Error("rejected")) as Promise<unknown>],
    ["returns false", (async () => false) as () => Promise<unknown>],
  ] as const)("keeps the stored restate head when the submit %s (AII-1596)", async (name, impl) => {
    const config = await import("../config.js");
    config.upsertMapping("ENG", makeMapping({ owner: "org", repo: "repo", reviewFixLifecycle: "restate" }));
    const pushed = "fedcba9876543210fedcba9876543210fedcba98";
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: `i-head-fail-${name}`, mappingTeamKey: "ENG", phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET,
    });
    const jobId = log.appendLog(makeAppendLogEntry({ issueId: `i-head-fail-${name}`, issueIdentifier: "ENG-7", repo: "org/repo", dispatchId, phase: "gap-analysis" }));
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");
    const hook = vi.fn(impl);

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "gap-analysis", outcome: "success", comments: [], externalReviewPending: { headSha: pushed } },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
      submitLateExternalReview: hook as never,
    });

    expect(res.status).toBe(200);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(log.getJobById(jobId)?.lateReviewHeadSha).toBe(pushed);
  });

  it("still returns 200 and writes no mark when the LateExternalReview submit throws or is absent (AII-1291)", async () => {
    for (const hook of [vi.fn(async () => { throw new Error("boom"); }), undefined]) {
      const id = `i-gap-nohook-${hook ? "throw" : "absent"}`;
      const { token, dispatchId } = runnerTokens.mintRunToken({
        issueId: id, mappingTeamKey: "ENG", phase: "gap-analysis",
        ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET,
      });
      const jobId = log.appendLog(makeAppendLogEntry({ issueId: id, repo: "org/repo", dispatchId, phase: "gap-analysis" }));
      log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");
      const res = await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: { phase: "gap-analysis", outcome: "success", comments: [], externalReviewPending: { headSha: "0123456789abcdef0123456789abcdef01234567" } },
        secret: SECRET,
        resolveProvider: makeResolve(new FakeProvider()),
        ...(hook ? { submitLateExternalReview: hook as never } : {}),
      });
      expect(res.status).toBe(200);
      if (!hook) expect(log.getJobById(jobId)?.lateReviewHeadSha).toBeNull();
      expect(log.getJobByDispatchId(dispatchId)?.approved).toBe(false);
    }
  });

  it("leaves conflict-resolution gap-analysis awaiting the external review (no snapshot)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "gap-analysis", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });

    expect(res.status).toBe(200);
    const job = log.getJobByDispatchId(dispatchId);
    expect(job?.status).toBe("completed");
    expect(job?.conclusion).toBe("external_review_pending");
    expect(job?.approved).toBe(false);
  });

  it("warns when no job row exists for an approved gap-analysis result (AII-572)", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i-no-job-gap",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "gap-analysis", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(200);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("no job row"));
  });

  it("resolves findings and leaves the mark to LateExternalReview when review-fix gap-analysis succeeds (snapshot branch)", async () => {
    reviewStore.upsertReviewFinding({
      repo: "org/repo",
      prNumber: 12,
      source: "github-review",
      severity: "blocking",
      body: "Fix me",
    });
    const findingIds = reviewStore.listOpenReviewFindings("org/repo", 12).map((f) => f.id);
    const FIRST_KEY = reviewStore.listOpenReviewFindings("org/repo", 12)[0]!.findingKey;

    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");

    // Recording a review-fix snapshot marks this as a review-fix dispatch.
    reviewFixQueue.recordReviewFixDispatch({
      queueId: 1,
      dispatchId,
      repo: "org/repo",
      prNumber: 12,
      findingIds,
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "gap-analysis", outcome: "success", comments: [], findingDispositions: [{ findingKey: FIRST_KEY, disposition: "fixed", reason: "done" }] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });

    expect(res.status).toBe(200);
    // AII-1291: the mark waits for the external review of the pushed head.
    const job = log.getJobByDispatchId(dispatchId);
    expect(job?.conclusion).toBe("external_review_pending");
    expect(job?.approved).toBe(false);
    // Findings scoped to the snapshot must still be resolved.
    expect(reviewStore.listOpenReviewFindings("org/repo", 12)).toEqual([]);
  });

  it.each(["planning", "implementation", "gap-analysis"] as const)("does not post a failure PR comment for planning failure or approved %s", async phase => {
    hoisted.postPrComment.mockClear();
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i", mappingTeamKey: "ENG", phase,
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET,
    });
    dispatchAdmission.acquire({ dispatchId, mappingKey: "ENG",
      scope: { kind: "issue", issueScope: "ENG", issueId: "i" },
      kind: phase === "planning" ? "planning" : "implementation", backend: "github-actions", cap: 1,
      lifecycleOwner: { kind: "restate", attemptId: dispatchId } });
    const id = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId, phase });
    log.updateJobPrUrl(id, "https://github.com/org/repo/pull/12");
    const hook = vi.fn(async () => ({ status: "accepted" as const }));
    const result = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`, secret: SECRET, resolveProvider: makeResolve(new FakeProvider()),
      checkPlanningAdmissionTermination: hook, checkImplementationAdmissionTermination: hook,
      body: { phase, outcome: phase === "planning" ? "failure" : "success", comments: [], prUrl: "https://github.com/org/repo/pull/12" },
    });
    expect(result.status).toBe(200);
    expect(hoisted.postPrComment).not.toHaveBeenCalled();
  });

  it.each(["restate", "legacy", "structured", "retry", "overlapping", "initial", "post-error", "VERIFY_FAILED", "INSTALL_FAILED", "no-pr", "missing-autopsy"] as const)("preserves failure reporting behavior for %s", async mode => {
    const config = await import("../config.js");
    hoisted.postPrComment.mockClear();
    if (mode === "post-error") hoisted.postPrComment.mockRejectedValueOnce(new Error("GitHub unavailable"));
    config.upsertMapping("ENG", makeMapping({ owner: "org", repo: "repo" }));
    const autopsy = mode === "INSTALL_FAILED" ? formatRunAutopsy({
      issueIdentifier: "ENG-1", terminationReason: "install_failed", iterations: 1,
      finalFeedback: "Dependency install failed twice (npm ci); the change was approved by review but never built or tested.\n\nnpm ci failed again: dependency conflict",
      passes: [], existingPrUrl: "https://github.com/org/repo/pull/12",
    }) : "## 🔎 Run autopsy — ENG-1\n\nThe review did not approve the change.\nThe existing PR is unchanged by this run: https://github.com/org/repo/pull/12\n\n" +
      (mode === "VERIFY_FAILED" ? "Run notes: verification stopped" : "Reviewer's final feedback: fix the boundary");
    const phase = mode === "initial" ? "implementation" : "gap-analysis";
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i", mappingTeamKey: "ENG", phase,
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET,
    });
    dispatchAdmission.acquire({
      dispatchId, mappingKey: "ENG", scope: { kind: "issue", issueScope: "ENG", issueId: "i" },
      kind: "implementation", backend: "github-actions", cap: 1,
      lifecycleOwner: mode === "legacy" ? { kind: "legacy" } : { kind: "restate", attemptId: dispatchId },
    });
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId, phase });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");
    if (mode === "no-pr") log.updateJobPrUrl(jobId, "");
    const failure = {
      category: "crash" as const, code: "REVIEW_UNAPPROVED", stage: "feedback-loop/review-3",
      attempt: 1, retryable: false, message: "Review did not approve",
      evidence: { stderrTail: "review evidence", truncated: false },
    };
    const hook = vi.fn(async () => ({ status: "accepted" as const }));
    if (mode === "retry") hook.mockRejectedValueOnce(new Error("unavailable"));
    const provider = new FakeProvider({ recordCalls: true });
    const input: RunnerCallbackModule.HandleRunnerResultInput = {
      authorization: `Bearer ${token}`, secret: SECRET,
      resolveProvider: makeResolve(provider), checkImplementationAdmissionTermination: hook,
      watchdogConfig: { githubAppId: "1", githubAppPrivateKey: "key", notifyType: "slack", notifyWebhookUrl: null },
      body: {
        phase, outcome: "failure" as const, failureCode: ["VERIFY_FAILED", "INSTALL_FAILED"].includes(mode) ? mode : "REVIEW_UNAPPROVED",
        failureReason: mode === "INSTALL_FAILED" ? "Dependency install failed twice (npm ci); the change was approved by review but never built or tested.\n\ndependency conflict" : "iterations_exhausted after 3/3 iterations", comments: [{ body: "Other summary" }, ...(mode === "missing-autopsy" ? [] : [{ body: autopsy }])],
        ...(mode === "INSTALL_FAILED" ? {} : { prUrl: "https://github.com/org/repo/pull/12" }),
        ...(mode === "structured" ? { failure } : {}),
      },
    };
    let overlapping: Promise<RunnerCallbackModule.HandleRunnerResultOutput>[] = [];
    let releasePost!: () => void;
    let enteredPost!: () => void;
    const postEntered = new Promise<void>(resolve => { enteredPost = resolve; });
    const postReleased = new Promise<void>(resolve => { releasePost = resolve; });
    if (mode === "overlapping") {
      hoisted.postPrComment.mockImplementationOnce(async () => {
        enteredPost();
        await postReleased;
      });
      hook.mockRejectedValueOnce(new Error("report unavailable"));
    }
    const first = runnerCallback.handleRunnerResult(input);
    if (mode === "overlapping") {
      await postEntered;
      // Both retries arrive while the first callback is paused inside GitHub.
      overlapping = [runnerCallback.handleRunnerResult(input), runnerCallback.handleRunnerResult(input)];
      releasePost();
    }
    const result = await first;
    const retries = await Promise.all(overlapping);
    expect(retries.map(r => r.status)).toEqual(mode === "overlapping" ? [200, 200] : []);
    expect(result.status).toBe(mode === "retry" || mode === "overlapping" ? 503 : 200);
    if (mode === "post-error") expect(result.body.warnings).toContain("postPrComment: GitHub unavailable");
    const shouldPost = !["legacy", "initial", "no-pr", "missing-autopsy"].includes(mode);
    expect(hoisted.postPrComment).toHaveBeenCalledTimes(shouldPost ? 1 : 0);
    if (shouldPost) expect(hoisted.postPrComment).toHaveBeenCalledWith("fake-installation-token", "org", "repo", 12,
      autopsy + "\n\nTo start a new round, post a new `/ai-implement` comment with a changed instruction.");
    if (mode !== "missing-autopsy") expect(provider.recordedCalls()).toContainEqual(expect.objectContaining({ method: "postComment", args: ["i", autopsy] }));
    const job = log.getJobById(jobId);
    if (mode === "legacy" || mode === "initial") {
      expect(job?.status).toBe("dispatched");
      expect(job?.failure).toBeNull();
    } else {
      expect(job).toMatchObject({ status: "failed", conclusion: input.body.failureCode, approved: false });
      expect(job?.failure).toMatchObject(mode === "structured" ? failure : {
        code: input.body.failureCode, message: input.body.failureReason, retryable: false,
      });
      expect(job?.failureCommentedAt).toBeNull();
    }
    expect(dispatchAdmission.read(dispatchId)?.releasedAt).toBeNull();
    expect(hook).toHaveBeenCalledTimes(mode === "legacy" ? 0 : mode === "overlapping" ? 3 : 1);
    if (mode === "overlapping") {
      expect(provider.recordedCalls().filter(call => call.method === "postComment")).toHaveLength(2);
      expect(log.hasCompletedCallbackLifecycle(dispatchId)).toBe(true);
    }
    if (mode === "retry") {
      const effects = provider.recordedCalls();
      expect(effects.filter(call => call.method === "postComment")).toHaveLength(2);
      expect(log.hasCompletedCallbackLifecycle(dispatchId)).toBe(true);
      expect((await runnerCallback.handleRunnerResult(input)).status).toBe(200);
      expect(log.getJobById(jobId)).toEqual(job);
      expect(provider.recordedCalls()).toEqual(effects);
      expect(hook).toHaveBeenCalledTimes(2);
      // Lost ACK after delivery: effects stay suppressed; ingress deduplicates the report.
      expect((await runnerCallback.handleRunnerResult(input)).status).toBe(200);
      expect(log.getJobById(jobId)).toEqual(job);
      expect(provider.recordedCalls()).toEqual(effects);
      expect(hook).toHaveBeenCalledTimes(3);
      expect(hoisted.postPrComment).toHaveBeenCalledTimes(1);
    }
  });

  it("does NOT stamp runner_approved when gap-analysis outcome is failure (REVIEW_UNAPPROVED)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "failure",
        failureCode: "REVIEW_UNAPPROVED",
        prUrl: "https://github.com/org/repo/pull/12",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });

    expect(res.status).toBe(200);
    const job = log.getJobByDispatchId(dispatchId);
    expect(job?.conclusion).not.toBe("runner_approved");
  });

  it("terminates the comment_gapfill_queue row when a comment-triggered gap-analysis succeeds (AII-572 / AII-277 regression)", async () => {
    // Simulate a conflict-resolution gap-fill dispatched by comment-gapfill-drain:
    // the queue row is 'dispatched' and the dispatch_log row has trigger='comment'.
    const queueId = commentGapfillQueue.enqueueConflictResolution({
      owner: "org",
      repo: "repo",
      prNumber: 12,
      featureBranch: "ai-implement/feature/parent",
    });
    commentGapfillQueue.markCommentGapfillProcessed(queueId, "dispatched");

    expect(commentGapfillQueue.hasPendingConflictResolution("org", "repo", 12)).toBe(true);

    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId, trigger: "comment" });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "gap-analysis", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });

    expect(res.status).toBe(200);
    // Queue row must be terminalized so hasPendingConflictResolution returns false
    // and auto-merge can proceed (regression: stampJobApproved alone skipped this side effect).
    expect(commentGapfillQueue.hasPendingConflictResolution("org", "repo", 12)).toBe(false);
    // AII-1291: the mark waits for LateExternalReview.
    const job = log.getJobByDispatchId(dispatchId);
    expect(job?.conclusion).toBe("external_review_pending");
    expect(job?.approved).toBe(false);
  });

  it("persists a failure record but never stamps failureCommentedAt — the callback doesn't comment for gap-analysis, so the monitor backstop must still fire (BAC-27112 follow-up)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.GAP_ANALYSIS_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      repo: "org/repo",
      dispatchId,
      phase: "gap-analysis",
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "failure",
        failureReason: "review-fix run crashed",
        comments: [],
        failure: {
          category: "crash",
          code: "PROCESS_EXIT_NONZERO",
          stage: "feedback-loop/implement-1",
          attempt: 1,
          retryable: false,
          message: "exit 1",
          evidence: { truncated: false },
        },
      } as unknown as RunnerCallbackModule.RunnerResultBody,
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });

    expect(res.status).toBe(200);
    const job = log.getJobById(jobId);
    expect(job?.failure).not.toBeNull();
    expect(job?.failureCommentedAt).toBeNull();
  });
});

describe("handleRunnerResult — provider errors", () => {
  it("returns 200 with warnings when provider.postComment throws", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    log.appendLog({
      issueId: "i", issueIdentifier: "ENG-1", issueTitle: "Plan it", teamKey: "ENG", repo: "o/r",
      dispatchId, executionMode: "github-actions", phase: "planning",
    });
    const fake = new FakeProvider();
    fake.postComment = async () => {
      throw new Error("network down");
    };
    // Silence the expected console.error noise.
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [{ body: "x" }] },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    expect(
      (res.body.warnings as string[]).some((w) => w.includes("postComment")),
    ).toBe(true);
  });
});

describe("handleRunnerResult — body validation", () => {
  it("returns 400 invalid_body when body is null", async () => {
    const res = await runnerCallback.handleRunnerResult({
      authorization: "Bearer x",
      body: null as never,
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_body");
  });

  it("returns 400 invalid_phase when phase is unknown", async () => {
    const res = await runnerCallback.handleRunnerResult({
      authorization: "Bearer x",
      body: { phase: "garbage", outcome: "success", comments: [] } as never,
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_phase");
  });

  it("returns 400 invalid_outcome", async () => {
    const res = await runnerCallback.handleRunnerResult({
      authorization: "Bearer x",
      body: { phase: "planning", outcome: "maybe", comments: [] } as never,
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_outcome");
  });

  it("returns 400 invalid_comments when comments is not an array", async () => {
    const res = await runnerCallback.handleRunnerResult({
      authorization: "Bearer x",
      body: { phase: "planning", outcome: "success", comments: null } as never,
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_comments");
  });

  it("returns 400 invalid_comment_shape when an entry lacks body", async () => {
    const res = await runnerCallback.handleRunnerResult({
      authorization: "Bearer x",
      body: { phase: "planning", outcome: "success", comments: [{ wrong: "x" }] } as never,
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_comment_shape");
  });

  it("does NOT consume the token on body-validation failure", async () => {
    const fake = new FakeProvider({
      initialIssues: [
        makeIssue({ id: "i" }),
      ],
      recordCalls: true,
    });
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    log.appendLog({
      issueId: "i", issueIdentifier: "ENG-1", issueTitle: "Plan it", teamKey: "ENG", repo: "o/r",
      dispatchId, executionMode: "github-actions", phase: "planning",
    });
    // First call: bad body, valid bearer — token must NOT be consumed.
    const first = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: null } as never,
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(first.status).toBe(400);
    // Second call: same token, good body — should succeed because token is intact.
    const second = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [{ body: "ok" }] },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(second.status).toBe(200);
  });
});

describe("handleRunnerResult — expired token", () => {
  it("returns 401 expired when the token has passed its TTL", async () => {
    const realNow = Date.now;
    let now = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: 1,
      secret: SECRET,
    });
    now += 2000;
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("expired");
  });
});

// ── formatFailureComment ──────────────────────────────────────────────────────

describe("formatFailureComment", () => {
  it("returns the raw reason when no failureCode is provided", () => {
    expect(formatFailureComment(undefined, "tests fail")).toBe("tests fail");
  });

  it("returns a default summary when both are undefined", () => {
    expect(formatFailureComment(undefined, undefined)).toBe("Unspecified failure.");
  });

  it("formats SENSITIVE_FILES_BLOCKED with a structured comment, redacted and capped like a persisted FailureRecord's message, keeping the flagged-file list fenced (BAC-27112 follow-up)", () => {
    const msg = formatFailureComment("SENSITIVE_FILES_BLOCKED", "Push blocked: 1 sensitive file(s):\n  .env  (.env file)");
    expect(msg).toContain("🔒");
    expect(msg).toContain("Blocked by security guardrail");
    expect(msg).toContain("Push blocked: 1 sensitive file(s):");
    // The flagged-file list survives redactAndCap — matches classifyThrown's own
    // redaction/cap of a persisted FailureRecord's message for the same code, which no
    // longer collapses it to a single line.
    expect(msg).toContain(".env file");
    // Fenced (round-seven follow-up): markdownToAdf otherwise joins the multi-line list
    // into one paragraph, so the file name must appear inside a ``` code block.
    expect(msg).toMatch(/```\nPush blocked: 1 sensitive file\(s\):\n {2}\.env {2}\(\.env file\)\n```/);
    expect(msg).toContain(".gitignore");
    expect(msg).toContain("troubleshooting"); // remediation now links the docs
  });

  it("formats SENSITIVE_FILES_BLOCKED even when failureReason is undefined", () => {
    const msg = formatFailureComment("SENSITIVE_FILES_BLOCKED", undefined);
    expect(msg).toContain("🔒");
    expect(msg).toContain("Blocked by security guardrail");
  });

  it("passes unknown failure codes through as raw reason", () => {
    expect(formatFailureComment("SOME_OTHER_CODE", "some error")).toBe("some error");
  });
});

// ── formatFailureComment — structured FailureRecord (BAC-27112) ────────────────

const TRANSIENT_FAILURE: FailureRecord = {
  category: "transient",
  code: "PROVIDER_OVERLOADED",
  stage: "feedback-loop/review-1",
  attempt: 3,
  retryable: true,
  message: "overloaded_error",
  evidence: {
    stderrTail: "line one\nline two\nline three",
    truncated: false,
  },
};

describe("formatFailureComment — structured failure record", () => {
  it("renders the headline, attempt count, a fenced evidence block, and the transient next step", () => {
    const msg = formatFailureComment(undefined, "x", { failure: TRANSIENT_FAILURE });
    expect(msg).toContain("feedback-loop/review-1");
    expect(msg).toContain("transient/PROVIDER_OVERLOADED");
    expect(msg).toContain("after 3 attempt(s)");
    expect(msg).toContain("```");
    expect(msg).toContain("**Next step:** The provider or remote was unavailable");
    expect(msg).toContain("No PR was opened.");
    // The provider's own prefix ("⚠️ Implementation failed: ...") supplies the phase —
    // this rendering must not restate it, or the posted comment doubles it (BAC-27112 follow-up).
    expect(msg).not.toContain("Implementation failed");
    expect(msg).not.toContain("Planning failed");
  });

  it("never includes more than 12 lines of evidence even for an 8 KB stderrTail", () => {
    const bigTail = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
    const failure: FailureRecord = {
      ...TRANSIENT_FAILURE,
      evidence: { stderrTail: bigTail, truncated: true },
    };
    const msg = formatFailureComment(undefined, "x", { failure });
    const fenceMatch = msg.match(/```\n([\s\S]*?)\n```/);
    expect(fenceMatch).toBeTruthy();
    const evidenceLines = fenceMatch![1].split("\n");
    expect(evidenceLines.length).toBeLessThanOrEqual(12);
    expect(evidenceLines[evidenceLines.length - 1]).toBe("line 499");
  });

  it("caps the evidence excerpt at 1200 characters total, ellipsis included, even for a single huge line", () => {
    const hugeLine = "x".repeat(2000);
    const failure: FailureRecord = {
      ...TRANSIENT_FAILURE,
      evidence: { stderrTail: hugeLine, truncated: true },
    };
    const msg = formatFailureComment(undefined, "x", { failure });
    const fenceMatch = msg.match(/```\n([\s\S]*?)\n```/);
    expect(fenceMatch).toBeTruthy();
    const excerpt = fenceMatch![1];
    expect(excerpt.length).toBe(1200); // total cap, including the leading ellipsis
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.endsWith("x")).toBe(true);
  });

  it("falls back to a character-boundary cut when the next line boundary is past the search window, rather than skipping most of the budget to reach it (BAC-27112 follow-up)", () => {
    // The only newline is 1194 characters after the raw cut point — far outside the
    // 200-character search window — so snapping to it would discard almost the entire
    // 1200-character budget down to a 5-character "tail". The cut must stay put instead.
    const firstLine = "a".repeat(1300);
    const failure: FailureRecord = {
      ...TRANSIENT_FAILURE,
      evidence: { stderrTail: `${firstLine}\ntail`, truncated: false },
    };
    const msg = formatFailureComment(undefined, "x", { failure });
    const fenceMatch = msg.match(/```\n([\s\S]*?)\n```/);
    expect(fenceMatch).toBeTruthy();
    const excerpt = fenceMatch![1];
    expect(excerpt.length).toBe(1200);
    expect(excerpt.startsWith("…a")).toBe(true);
    expect(excerpt.endsWith("\ntail")).toBe(true);
  });

  it("still snaps to a line boundary when the next newline falls within the search window (BAC-27112 follow-up)", () => {
    const failure: FailureRecord = {
      ...TRANSIENT_FAILURE,
      evidence: { stderrTail: `${"A".repeat(250)}\n${"B".repeat(1000)}`, truncated: false },
    };
    const msg = formatFailureComment(undefined, "x", { failure });
    const fenceMatch = msg.match(/```\n([\s\S]*?)\n```/);
    expect(fenceMatch).toBeTruthy();
    // The raw cut point (length - 1199 = 52) lands inside the "A" line, 198 characters
    // before its newline — within the search window — so the excerpt starts clean at
    // "B".repeat(1000) rather than with a partial run of "A"s.
    expect(fenceMatch![1]).toBe("…" + "B".repeat(1000));
  });

  it("never leaves a lone surrogate at the cut point (BAC-27112 follow-up)", () => {
    const prefix = "x".repeat(1198);
    const pair = "😀"; // 😀 split across two UTF-16 code units
    const suffix = "y".repeat(1199);
    // Length 2399 puts the raw cut (length - 1200 = 1199) exactly on the low surrogate.
    const text = prefix + pair + suffix;
    const failure: FailureRecord = {
      ...TRANSIENT_FAILURE,
      evidence: { stderrTail: text, truncated: false },
    };
    const msg = formatFailureComment(undefined, "x", { failure });
    const fenceMatch = msg.match(/```\n([\s\S]*?)\n```/);
    expect(fenceMatch).toBeTruthy();
    const excerpt = fenceMatch![1];
    expect(excerpt.charCodeAt(1)).toBeLessThan(0xdc00);
    expect(excerpt.startsWith("…y")).toBe(true);
  });

  it("neutralises a bare fenced code block inside the excerpt so it can't close the wrapping fence (BAC-27112 follow-up)", () => {
    const failure: FailureRecord = {
      ...TRANSIENT_FAILURE,
      evidence: {
        stdoutTail: "before\n```\nfenced content\n```\nafter",
        truncated: false,
      },
    };
    const msg = formatFailureComment(undefined, "x", { failure });
    // Exactly one fence pair: the outer wrapper. The excerpt's own ``` lines must be
    // neutralised, or markdownToAdf would close the outer code block early and leave
    // "fenced content"/"after" rendered as loose paragraphs in the Jira comment.
    expect(msg.match(/```/g)?.length).toBe(2);
    expect(msg).toContain("fenced content");
    expect(msg).toContain("'''");
  });

  it("renders the unknown next step without inventing a cause", () => {
    const failure: FailureRecord = {
      ...TRANSIENT_FAILURE,
      category: "unknown",
      code: "UNKNOWN",
      attempt: 1,
    };
    const msg = formatFailureComment(undefined, "x", { failure });
    expect(msg).toContain("**Next step:** The failure could not be classified. Check the run logs.");
    expect(msg).not.toContain("after 1 attempt(s)");
  });

  it("falls back to stdoutTail, then message, when stderrTail is absent", () => {
    const stdoutOnly: FailureRecord = {
      ...TRANSIENT_FAILURE,
      evidence: { stdoutTail: "from stdout", truncated: false },
    };
    expect(formatFailureComment(undefined, "x", { failure: stdoutOnly })).toContain("from stdout");

    const messageOnly: FailureRecord = {
      ...TRANSIENT_FAILURE,
      evidence: { truncated: false },
    };
    expect(formatFailureComment(undefined, "x", { failure: messageOnly })).toContain("overloaded_error");
  });

  it("still prefers the SENSITIVE_FILES_BLOCKED wording over a supplied failure record", () => {
    const msg = formatFailureComment("SENSITIVE_FILES_BLOCKED", "blocked", { failure: TRANSIENT_FAILURE });
    expect(msg).toContain("Blocked by security guardrail");
    expect(msg).not.toContain("transient/PROVIDER_OVERLOADED");
  });

  it("says the work is preserved in a draft PR for an initial run, and that the existing PR is unchanged for a gap-fill/re-dispatch", () => {
    const withPr = { failure: TRANSIENT_FAILURE, prUrl: "https://github.com/o/r/pull/9" };
    expect(formatFailureComment(undefined, "x", withPr)).toContain(
      "The work so far is preserved in a draft PR: https://github.com/o/r/pull/9",
    );
    expect(formatFailureComment(undefined, "x", { ...withPr, isInitialRun: false })).toContain(
      "The existing PR is unchanged by this run.",
    );
  });
});

describe("handleRunnerResult — SENSITIVE_FILES_BLOCKED failure code", () => {
  it("formats the comment with the security guardrail message and passes it to markImplementationFailed", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureReason: "Push blocked: 1 sensitive file(s) would be committed:\n  .env  (.env file)",
        failureCode: "SENSITIVE_FILES_BLOCKED",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    const call = fake.recordedCalls().find((c) => c.method === "markImplementationFailed");
    expect(call).toBeDefined();
    const [issueId, scopeKey, comment] = call!.args as [string, string, string];
    expect(issueId).toBe("i");
    expect(scopeKey).toBe("ENG");
    expect(comment).toContain("🔒");
    expect(comment).toContain("Blocked by security guardrail");
    expect(comment).toContain("Push blocked: 1 sensitive file(s) would be committed:");
  });

  it("does not use the security guardrail format for other failures without failureCode", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureReason: "compilation error",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    const call = fake.recordedCalls().find((c) => c.method === "markImplementationFailed");
    const [, , comment] = call!.args as [string, string, string];
    expect(comment).toBe("compilation error");
    expect(comment).not.toContain("🔒");
  });
});

describe("unapproved-run failure codes", () => {
  it("formatFailureComment renders REVIEW_UNAPPROVED with the draft PR link", () => {
    const comment = formatFailureComment(
      "REVIEW_UNAPPROVED",
      "Automated review did not approve (iterations_exhausted after 3 iteration(s)). Missing tests.",
      { prUrl: "https://github.com/o/r/pull/9" },
    );
    expect(comment).toContain("a review did not approve it");
    expect(comment).toContain("https://github.com/o/r/pull/9");
    expect(comment).toContain("Missing tests.");
    expect(comment).toContain("**Next step:**");
  });

  it("formatFailureComment renders REVIEW_UNAPPROVED's PR line as 'existing PR unchanged' for a gap-fill/re-dispatch", () => {
    const comment = formatFailureComment("REVIEW_UNAPPROVED", "nope", {
      prUrl: "https://github.com/o/r/pull/9",
      isInitialRun: false,
    });
    expect(comment).toContain("The existing PR is unchanged by this run.");
    expect(comment).not.toContain("preserved in a draft PR");
  });

  it("formatFailureComment renders VERIFY_FAILED with the hook output, not review wording", () => {
    const reason = "The verify hook failed with exit code 3.\n\nerror CS1002";
    const initial = formatFailureComment("VERIFY_FAILED", reason, { prUrl: "https://github.com/o/r/pull/9" });
    expect(initial).toContain("verify hook still failed");
    expect(initial).toContain("error CS1002");
    expect(initial).toContain("The work is in a draft PR: https://github.com/o/r/pull/9");
    expect(initial).not.toContain("review approval");
    // A gap-fill push reports no prUrl, and an unapproved gap-fill does not push.
    const gapFill = formatFailureComment("VERIFY_FAILED", reason, { isInitialRun: false });
    expect(gapFill).toContain("The existing PR is unchanged by this run.");
    expect(gapFill).not.toContain("No PR could be opened");
  });

  it("formatFailureComment says the existing PR is unchanged for a gap-fill even without a prUrl", () => {
    // A gap-fill push reports prUrl: null, so the PR line must not fall through to "No PR".
    const comment = formatFailureComment("REVIEW_UNAPPROVED", "reason", { isInitialRun: false });
    expect(comment).toContain("The existing PR is unchanged by this run.");
    expect(comment).not.toContain("No PR could be opened");
    // An unapproved gap-fill does not push, so its change is discarded: nothing to examine.
    expect(comment).toContain("🟡 A review did not approve the new change, so AI-Implement discarded it.");
    expect(comment).not.toContain("made the change");
    expect(comment).not.toContain("Examine the pull request");
    expect(comment).toContain("1. Read the reason above.");
  });

  it("formatFailureComment points MAX_TURNS_EXHAUSTED with no PR at no draft PR", () => {
    // The implementation can hit its turn cap having changed no files, so push opens no PR.
    const comment = formatFailureComment("MAX_TURNS_EXHAUSTED", "hit the cap", {});
    expect(comment).toContain("No PR could be opened");
    expect(comment).not.toContain("draft PR");
  });

  it("formatFailureComment states the MAX_TURNS_EXHAUSTED explanation once", () => {
    const explanation = "The implementation used all of its permitted steps before it finished.";
    const comment = formatFailureComment("MAX_TURNS_EXHAUSTED", `${explanation} (Code: \`max_turns\`)`, {});
    expect(comment).toContain("🟡 AI-Implement did not finish the implementation.");
    expect(comment.split(explanation).length - 1).toBe(1);
  });

  it("formatFailureComment points MAX_TURNS_EXHAUSTED on a gap-fill at no draft PR", () => {
    const comment = formatFailureComment("MAX_TURNS_EXHAUSTED", "hit the cap", { isInitialRun: false });
    expect(comment).toContain("The existing PR is unchanged by this run.");
    expect(comment).not.toContain("draft PR");
  });

  it("formatFailureComment keeps REVIEW_UNAPPROVED self-consistent when no PR was opened", () => {
    // The first review approved, but the change modified no files, so push opened no PR.
    const comment = formatFailureComment(
      "REVIEW_UNAPPROVED",
      "The first review approved the change. AI-Implement did not open a pull request, because the change did not modify any files.",
      {},
    );
    expect(comment).toContain("🟡 AI-Implement did not open a pull request.");
    // The summary and the reason already say there is no PR; no third line repeats it.
    expect(comment).not.toContain("No PR could be opened");
    expect(comment).not.toContain("did not approve it");
    expect(comment).not.toContain("Examine the pull request");
    expect(comment).toContain(
      [
        "1. Read the reason above.",
        "2. If the ticket needs a code change, add more information to the ticket.",
        "3. To start AI-Implement again, reset the AI-Implement status or label on the ticket.",
      ].join("\n"),
    );
  });

  it("formatFailureComment puts the non-approval right under the no-PR summary", () => {
    // The first review rejected the change, and the run produced no files to push.
    const reason = "The first review (before the pull request) did not approve the change. The review examined the change 3 times and found problems each time. (Code: `iterations_exhausted`)";
    const comment = formatFailureComment("REVIEW_UNAPPROVED", reason, {});
    expect(comment).toContain(`🟡 AI-Implement did not open a pull request.\n\n${reason}`);
  });

  it("formatFailureComment's REVIEW_UNAPPROVED wording holds when the second review stopped the run", () => {
    // The second review timed out on an open, non-draft PR: no iterations ran out, the PR is
    // not a draft, and the ticket's scope is not the likely cause.
    const comment = formatFailureComment(
      "REVIEW_UNAPPROVED",
      "The second review (on the pull request) did not approve the change. The external review has not approved the change yet. (Code: `external_review_pending`)",
      { prUrl: "https://github.com/o/r/pull/9" },
    );
    expect(comment).toContain("🟡 AI-Implement made the change, but a review did not approve it.");
    expect(comment).not.toContain("allotted iterations");
    expect(comment).not.toContain("draft");
    expect(comment).toContain("The change is in this pull request: https://github.com/o/r/pull/9");
  });

  it("formatFailureComment gives REVIEW_UNAPPROVED's next step as numbered plain-language commands", () => {
    const comment = formatFailureComment("REVIEW_UNAPPROVED", "reason", { prUrl: "https://github.com/o/r/pull/9" });
    expect(comment).toContain(
      [
        "1. If the review did not finish, the change can be correct. Examine the pull request yourself.",
        "2. If the review found problems, make the ticket smaller or add more information to it.",
        "3. To start AI-Implement again, reset the AI-Implement status or label on the ticket.",
      ].join("\n"),
    );
    expect(comment).not.toContain("re-dispatch");
    // The comment serves every ticketing provider, so it names none of them.
    expect(comment).not.toContain("Jira");
    expect(comment).not.toContain("Linear");
  });

  it("formatFailureComment renders MAX_TURNS_EXHAUSTED distinctly", () => {
    const comment = formatFailureComment("MAX_TURNS_EXHAUSTED", "hit the cap");
    expect(comment).toContain("🟡 AI-Implement did not finish the implementation.");
    expect(comment).not.toMatch(/no review ran|before the first review ran|review never ran/i);
    expect(comment).not.toContain("review approval");
    expect(comment).not.toContain("re-dispatch");
    expect(comment).toContain("reset the AI-Implement status or label on the ticket");
    expect(comment).not.toContain("Jira");
    expect(comment).not.toContain("Linear");
    expect(comment).toContain("No PR could be opened");
  });

  it("formatFailureComment keeps MAX_TURNS_EXHAUSTED's draft PR line and scope advice", () => {
    const comment = formatFailureComment("MAX_TURNS_EXHAUSTED", "hit the cap", { prUrl: "https://github.com/o/r/pull/9" });
    expect(comment).toContain("The work so far is preserved in a draft PR: https://github.com/o/r/pull/9");
    expect(comment).toContain("over-broad issue scope");
  });

  it("unknown failureCode still falls through to the generic summary", () => {
    expect(formatFailureComment("SOMETHING_NEW", "boom")).toContain("boom");
  });

  it("formatFailureComment renders INSTALL_FAILED with the draft PR link for an initial run", () => {
    const comment = formatFailureComment(
      "INSTALL_FAILED",
      "Dependency install failed twice (npm ci); the change was approved by review but never built or tested.\n\nnpm ci failed: dependency conflict",
      { prUrl: "https://github.com/o/r/pull/9", isInitialRun: true },
    );
    expect(comment).toContain("dependencies did not install");
    expect(comment).toContain("build and tests never ran");
    expect(comment).toContain("The work is in a draft PR: https://github.com/o/r/pull/9");
    expect(comment).toContain("npm ci failed: dependency conflict");
    expect(comment).toContain(
      "Fix the install (lockfile, peer ranges, registry access), or set packageManager: none in .ai-implement/config.yml and install in a setup hook.",
    );
    expect(comment).toContain("**Next step:**");
  });

  it("formatFailureComment renders INSTALL_FAILED's PR line as 'updated by this run' for a gap-fill/re-dispatch", () => {
    const comment = formatFailureComment("INSTALL_FAILED", "install failed", {
      prUrl: "https://github.com/o/r/pull/9",
      isInitialRun: false,
    });
    expect(comment).toContain("The existing PR was updated by this run.");
    expect(comment).not.toContain("The work is in a draft PR");
  });

  it("records the draft PR url on the job for an implementation failure", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "Implement it",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const fake = new FakeProvider({ recordCalls: true });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "REVIEW_UNAPPROVED",
        failureReason: "nope",
        prUrl: "https://github.com/o/r/pull/9",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    expect(log.getJobById(jobId)?.prUrl).toBe("https://github.com/o/r/pull/9");
    const call = fake.recordedCalls().find((c) => c.method === "markImplementationFailed");
    expect(call).toBeDefined();
    const [, , comment] = call!.args as [string, string, string];
    expect(comment).toContain("https://github.com/o/r/pull/9");
  });
});

describe("boundStatusText", () => {
  it("takes only the first line", () => {
    expect(boundStatusText("first line\nsecond line\nthird line")).toBe("first line");
  });

  it("caps a long first line at 200 characters with an ellipsis", () => {
    const long = "x".repeat(250);
    const bounded = boundStatusText(long);
    expect(bounded.length).toBe(201);
    expect(bounded.endsWith("…")).toBe(true);
    expect(bounded.startsWith("x".repeat(200))).toBe(true);
  });

  it("leaves a short single-line string untouched", () => {
    expect(boundStatusText("short")).toBe("short");
  });
});

describe("watchdogConfig — remediateFailedJob gating", () => {
  const watchdogConfig = {
    githubAppId: "app-id",
    githubAppPrivateKey: "key",
    notifyType: "slack",
    notifyWebhookUrl: null,
  };

  it("skips remediateFailedJob when prUrl is set (draft-PR coded failure)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "t",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const fake = new FakeProvider({ recordCalls: true });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "REVIEW_UNAPPROVED",
        failureReason: "nope",
        prUrl: "https://github.com/o/r/pull/9",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      watchdogConfig,
    });

    expect(res.status).toBe(200);
    // clearWorkingState is what remediateFailedJob calls via boundedCleanup;
    // it must NOT fire when a draft PR is already open.
    const clearCall = fake.recordedCalls().find((c) => c.method === "clearWorkingState");
    expect(clearCall).toBeUndefined();
  });

  it("does not look up the failed jobs for a runner-reported failure, even on a repeat attempt", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "t",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    log.updateJobRunId(log.getJobByDispatchId(dispatchId)!.id, 77);
    log.incrementStuckAttempts("i");
    hoisted.getFailedRunStepJob.mockClear();

    await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "implementation", outcome: "failure", failureReason: "build failed", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
      watchdogConfig,
    });

    expect(hoisted.getFailedRunStepJob).not.toHaveBeenCalled();
  });

  it("skips remediateFailedJob for an INSTALL_FAILED callback carrying prUrl", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "t",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const fake = new FakeProvider({ recordCalls: true });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "INSTALL_FAILED",
        failureReason: "Dependency install failed twice (npm ci); the change was approved by review but never built or tested.",
        prUrl: "https://github.com/o/r/pull/9",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      watchdogConfig,
    });

    expect(res.status).toBe(200);
    const clearCall = fake.recordedCalls().find((c) => c.method === "clearWorkingState");
    expect(clearCall).toBeUndefined();
  });

  it("runs remediateFailedJob when watchdogConfig is set and no prUrl", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    log.appendLog({
      issueId: "i",
      issueIdentifier: "ENG-1",
      issueTitle: "t",
      teamKey: "ENG",
      repo: "o/r",
      dispatchId,
      executionMode: "github-actions",
    });
    const fake = new FakeProvider({ recordCalls: true });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureReason: "build failed",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      watchdogConfig,
    });

    expect(res.status).toBe(200);
    const clearCall = fake.recordedCalls().find((c) => c.method === "clearWorkingState");
    expect(clearCall).toBeDefined();
  });

  it("bounds a multi-line, oversized failureReason before it reaches the stuck-watchdog give-up comment", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const longFirstLine = "x".repeat(250);
    const failureReason = `${longFirstLine}\nsecond line must not leak into the give-up comment`;

    // Drive attempts past STUCK_JOB_MAX_ATTEMPTS so boundedCleanup takes the give-up
    // path (postComment with the markdown table), which is where the unbounded
    // multi-line text would otherwise break the "Last run status" table cell.
    for (let i = 0; i < STUCK_JOB_MAX_ATTEMPTS + 1; i++) {
      const { token, dispatchId } = runnerTokens.mintRunToken({
        issueId: "i",
        mappingTeamKey: "ENG",
        phase: "implementation",
        ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
        secret: SECRET,
      });
      log.appendLog({
        issueId: "i",
        issueIdentifier: "ENG-1",
        issueTitle: "t",
        teamKey: "ENG",
        repo: "o/r",
        dispatchId,
        executionMode: "github-actions",
      });

      const res = await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: {
          phase: "implementation",
          outcome: "failure",
          failureReason,
          comments: [],
        },
        secret: SECRET,
        resolveProvider: makeResolve(fake),
        watchdogConfig,
      });
      expect(res.status).toBe(200);
    }

    const postComments = fake.recordedCalls().filter((c) => c.method === "postComment");
    const giveUpBody = postComments[postComments.length - 1]?.args[1] as string;
    expect(giveUpBody).toContain("Last run status");
    expect(giveUpBody).not.toContain("second line must not leak");

    const statusLine = giveUpBody.split("\n").find((l) => l.includes("Last run status"));
    expect(statusLine).toBeDefined();
    const cell = statusLine!.match(/`([^`]*)`/);
    expect(cell).toBeTruthy();
    expect(cell![1].length).toBeLessThanOrEqual(201);
  });
});

describe("handleRunnerResult — token replay", () => {
  it("returns 409 on already_consumed token", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    const second = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe("already_consumed");
  });
});

describe("handleRunnerResult — call attribution", () => {
  it("logs the accepted call with its dispatch id, phase and outcome", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });

    await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining(`result accepted dispatch=${dispatchId} phase=planning outcome=success`),
    );
  });

  it("names the dispatch when a replayed token is refused", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    const body = { phase: "planning" as const, outcome: "success" as const, comments: [] };
    const resolveProvider = makeResolve(new FakeProvider());

    await runnerCallback.handleRunnerResult({ authorization: `Bearer ${token}`, body, secret: SECRET, resolveProvider });
    warnSpy.mockClear();
    const second = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`, body, secret: SECRET, resolveProvider,
    });

    expect(second.status).toBe(409);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(`result refused dispatch=${dispatchId}`),
    );
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("reason=already_consumed"));
  });

  it("reports an unknown dispatch rather than throwing when the token never parsed", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await runnerCallback.handleRunnerResult({
      authorization: "Bearer garbage",
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });

    expect(res.status).toBe(401);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("result refused dispatch=unknown"));
  });

  const consumedAt = (dispatchId: string) =>
    (dedup.getDb().prepare("SELECT consumed_at FROM runner_tokens WHERE dispatch_id = ?").get(dispatchId) as {
      consumed_at: number | null;
    }).consumed_at;

  it("rejects phase_mismatch without consuming the token, and a corrected retry consumes once", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    log.appendLog({
      issueId: "i", issueIdentifier: "ENG-1", issueTitle: "Plan it", teamKey: "ENG", repo: "o/r",
      dispatchId, executionMode: "github-actions", phase: "planning",
    });
    const provider = new FakeProvider();
    const post = (body: Record<string, unknown>) =>
      runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: body as never,
        secret: SECRET,
        resolveProvider: makeResolve(provider),
      });

    const res = await post({ phase: "implementation", outcome: "success", prUrl: "https://github.com/o/r/pull/1", comments: [] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("phase_mismatch");
    expect(consumedAt(dispatchId)).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(`result rejected dispatch=${dispatchId} reason=phase_mismatch`),
    );

    const ok = await post({ phase: "planning", outcome: "success", comments: [] });
    expect(ok.status).toBe(200);
    expect(consumedAt(dispatchId)).not.toBeNull();
    const replay = await post({ phase: "planning", outcome: "success", comments: [] });
    expect(replay.status).toBe(409);
    expect(replay.body.error).toBe("already_consumed");
  });

  it("rejects missing_prUrl without consuming the token, and a corrected retry succeeds", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const post = (body: Record<string, unknown>) =>
      runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: body as never,
        secret: SECRET,
        resolveProvider: makeResolve(new FakeProvider()),
      });

    const res = await post({ phase: "implementation", outcome: "success", comments: [] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("missing_prUrl");
    expect(consumedAt(dispatchId)).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(`result rejected dispatch=${dispatchId} reason=missing_prUrl`),
    );

    const ok = await post({ phase: "implementation", outcome: "success", prUrl: "https://github.com/o/r/pull/1", comments: [] });
    expect(ok.status).toBe(200);
    expect(consumedAt(dispatchId)).not.toBeNull();
  });

  it("returns 401 missing_row for a valid token whose row was deleted", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    dedup.getDb().prepare("DELETE FROM runner_tokens WHERE dispatch_id = ?").run(dispatchId);

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "planning", outcome: "success", comments: [] },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("missing_row");
  });

  it("lets only one of two concurrent valid posts win", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "planning",
      ttlSeconds: runnerTokens.PLANNING_TTL_SECONDS,
      secret: SECRET,
    });
    log.appendLog({
      issueId: "i", issueIdentifier: "ENG-1", issueTitle: "Plan it", teamKey: "ENG", repo: "o/r",
      dispatchId, executionMode: "github-actions", phase: "planning",
    });
    const post = () =>
      runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: { phase: "planning", outcome: "success", comments: [] },
        secret: SECRET,
        resolveProvider: makeResolve(new FakeProvider()),
      });
    const results = await Promise.all([post(), post()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});

describe("handleRunnerResult — GIT_LEASE_REJECTED failure handling (AII-749)", () => {
  const watchdogConfig = {
    githubAppId: "app-id",
    githubAppPrivateKey: "key",
    notifyType: "slack",
    notifyWebhookUrl: null,
  };

  beforeEach(() => {
    hoisted.getInstallationToken.mockReset().mockResolvedValue("fake-installation-token");
    hoisted.getPullRequestState
      .mockReset()
      .mockResolvedValue({ merged: false, state: "open", headRef: "ai-implement/eng-1" });
    hoisted.getCommitAuthorType.mockReset().mockResolvedValue("Bot");
    hoisted.postOrUpdateStickyComment.mockReset().mockResolvedValue(undefined);
  });

  it("re-pends one review_fix_queue row with reason lease_rejected when the PR head was written by the bot", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", issueIdentifier: "ENG-1", repo: "o/r", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/o/r/pull/7");

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "failure",
        failureCode: "GIT_LEASE_REJECTED",
        failureReason: "Existing PR branch changed during the run",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
      watchdogConfig,
    });

    expect(res.status).toBe(200);
    const pending = reviewFixQueue.getPendingReviewFixes();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ repo: "o/r", prNumber: 7, reason: "lease_rejected" });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Lease rejected on PR #7; bot head, re-enqueued"));
    expect(hoisted.postOrUpdateStickyComment).not.toHaveBeenCalled();
  });

  it("posts exactly one marked comment and enqueues nothing when the PR head was written by a human", async () => {
    hoisted.getCommitAuthorType.mockResolvedValue("User");
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", issueIdentifier: "ENG-1", repo: "o/r", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/o/r/pull/8");

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "failure",
        failureCode: "GIT_LEASE_REJECTED",
        failureReason: "Existing PR branch changed during the run",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
      watchdogConfig,
    });

    expect(res.status).toBe(200);
    expect(reviewFixQueue.getPendingReviewFixes()).toHaveLength(0);
    expect(hoisted.postOrUpdateStickyComment).toHaveBeenCalledTimes(1);
    expect(hoisted.postOrUpdateStickyComment).toHaveBeenCalledWith(
      "fake-installation-token",
      "o",
      "r",
      8,
      "<!-- ai-implement lease-human -->",
      expect.stringContaining("A human pushed to this branch"),
    );
  });

  it("treats an unknown head author (null) the same as human — posts the comment, enqueues nothing", async () => {
    hoisted.getCommitAuthorType.mockResolvedValue(null);
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", issueIdentifier: "ENG-1", repo: "o/r", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/o/r/pull/9");

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "failure",
        failureCode: "GIT_LEASE_REJECTED",
        failureReason: "Existing PR branch changed during the run",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
      watchdogConfig,
    });

    expect(res.status).toBe(200);
    expect(reviewFixQueue.getPendingReviewFixes()).toHaveLength(0);
    expect(hoisted.postOrUpdateStickyComment).toHaveBeenCalledTimes(1);
  });

  it("does not change the callback's HTTP result when the GitHub helper throws, and does not enqueue", async () => {
    hoisted.getInstallationToken.mockRejectedValue(new Error("installation token mint failed"));
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", issueIdentifier: "ENG-1", repo: "o/r", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/o/r/pull/10");

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "failure",
        failureCode: "GIT_LEASE_REJECTED",
        failureReason: "Existing PR branch changed during the run",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
      watchdogConfig,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ acknowledged: true });
    expect(reviewFixQueue.getPendingReviewFixes()).toHaveLength(0);
    expect(hoisted.postOrUpdateStickyComment).not.toHaveBeenCalled();
  });

  it("does nothing new when the run record has no pr_url (initial run)", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    log.appendLog({ issueId: "i", issueIdentifier: "ENG-1", repo: "o/r", dispatchId });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "GIT_LEASE_REJECTED",
        failureReason: "Existing PR branch changed during the run",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
      watchdogConfig,
    });

    expect(res.status).toBe(200);
    expect(hoisted.getInstallationToken).not.toHaveBeenCalled();
    expect(hoisted.postOrUpdateStickyComment).not.toHaveBeenCalled();
    expect(reviewFixQueue.getPendingReviewFixes()).toHaveLength(0);
  });

  it("does not fire for a different failure code even when the run record has a pr_url", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", issueIdentifier: "ENG-1", repo: "o/r", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/o/r/pull/11");

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "REVIEW_UNAPPROVED",
        failureReason: "nope",
        prUrl: "https://github.com/o/r/pull/11",
        comments: [],
      },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
      watchdogConfig,
    });

    expect(res.status).toBe(200);
    expect(hoisted.getInstallationToken).not.toHaveBeenCalled();
    expect(reviewFixQueue.getPendingReviewFixes()).toHaveLength(0);
  });
});

describe("handleRunnerResult — finding dispositions (AII-753)", () => {
  const VALID_KEY_A = "a".repeat(64);
  const VALID_KEY_B = "b".repeat(64);

  it("returns the same outcome for a malformed findingDispositions value as when the field is absent", async () => {
    const fake1 = new FakeProvider({ recordCalls: true });
    const { token: token1 } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const resWithout = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token1}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake1),
    });

    const fake2 = new FakeProvider({ recordCalls: true });
    const { token: token2 } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const resMalformedString = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token2}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        findingDispositions: "oops",
      } as unknown as RunnerCallbackModule.RunnerResultBody,
      secret: SECRET,
      resolveProvider: makeResolve(fake2),
    });

    const fake3 = new FakeProvider({ recordCalls: true });
    const { token: token3 } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const resBadEntries = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token3}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        findingDispositions: [{ bogus: true }, { findingKey: "not-hex", disposition: "fixed" }],
      } as unknown as RunnerCallbackModule.RunnerResultBody,
      secret: SECRET,
      resolveProvider: makeResolve(fake3),
    });

    expect(resWithout.status).toBe(200);
    expect(resMalformedString).toEqual(resWithout);
    expect(resBadEntries).toEqual(resWithout);
  });

  it("drops malformed entries, logs the drop count, and exposes exactly the sanitized list on the parsed body", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const body = {
      phase: "implementation",
      outcome: "success",
      comments: [],
      prUrl: "https://github.com/o/r/pull/1",
      findingDispositions: [
        { findingKey: VALID_KEY_A, disposition: "fixed", reason: "addressed it" },
        { findingKey: "not-a-valid-key", disposition: "invalid", reason: "bad key" },
        { findingKey: VALID_KEY_B, disposition: "bogus-disposition", reason: "bad enum" },
      ],
    } as unknown as RunnerCallbackModule.RunnerResultBody;

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body,
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    expect(body.findingDispositions).toEqual([
      { findingKey: VALID_KEY_A, disposition: "fixed", reason: "addressed it" },
    ]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("[runner-callback] Dropped 2 invalid finding disposition(s)"),
    );
    warnSpy.mockRestore();
  });

  it("does not log a drop when every entry is valid", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const body: RunnerCallbackModule.RunnerResultBody = {
      phase: "implementation",
      outcome: "success",
      comments: [],
      prUrl: "https://github.com/o/r/pull/1",
      findingDispositions: [{ findingKey: VALID_KEY_A, disposition: "fixed", reason: "addressed it" }],
    };

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body,
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    expect(body.findingDispositions).toEqual([
      { findingKey: VALID_KEY_A, disposition: "fixed", reason: "addressed it" },
    ]);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("Dropped"));
    warnSpy.mockRestore();
  });

  it("does not log a drop when the field is absent, and existing callback behavior is unchanged", async () => {
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const fake = new FakeProvider({ recordCalls: true });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    expect(fake.getPhase("i")).toBe("pr_ready");
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("Dropped"));
    warnSpy.mockRestore();
  });
});

describe("handleRunnerResult — deferred findings (AII-756)", () => {
  it("defers a follow-up finding instead of resolving it, and resolves the rest, on a successful gap-analysis callback", async () => {
    const keptOpen = reviewStore.upsertReviewFinding({
      repo: "org/repo",
      prNumber: 12,
      source: "github-review",
      severity: "blocking",
      body: "Fix the null check.",
    });
    const deferredId = reviewStore.upsertReviewFinding({
      repo: "org/repo",
      prNumber: 12,
      source: "github-review",
      severity: "minor",
      body: "Add a config flag for this.",
    });
    const findings = reviewStore.listOpenReviewFindings("org/repo", 12);
    const deferredKey = findings.find((f) => f.id === deferredId)!.findingKey;
    const keptOpenKey = findings.find((f) => f.id === keptOpen)!.findingKey;

    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");

    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "success",
        comments: [],
        findingDispositions: [
          { findingKey: deferredKey, disposition: "follow-up", reason: "Out of scope for this issue." },
          { findingKey: keptOpenKey, disposition: "fixed", reason: "Fixed it." },
        ],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    expect(reviewStore.listOpenReviewFindings("org/repo", 12)).toEqual([]);
    const rows = reviewStore.getReviewFindingsByKeys("org/repo", 12, [deferredKey, keptOpenKey]);
    expect(rows.find((r) => r.findingKey === deferredKey)?.status).toBe("deferred");
    expect(rows.find((r) => r.findingKey === keptOpenKey)?.status).toBe("resolved");

    const postComments = fake.recordedCalls().filter((c) => c.method === "postComment");
    expect(postComments).toHaveLength(1);
    const body = postComments[0].args[1] as string;
    expect(body).toContain("deferred 1 review finding(s) as follow-ups");
    expect(body).toContain("Out of scope for this issue.");
  });

  it("does not post a deferred-findings comment when there are no follow-ups", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");

    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "success",
        comments: [],
        findingDispositions: [
          { findingKey: "c".repeat(64), disposition: "fixed", reason: "Fixed it." },
        ],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    expect(fake.recordedCalls().filter((c) => c.method === "postComment")).toHaveLength(0);
  });

  it("includes the reason for a follow-up key with no matching ledger row, without a source/path/line prefix", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");

    const missingKey = "d".repeat(64);
    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "success",
        comments: [],
        findingDispositions: [
          { findingKey: missingKey, disposition: "follow-up", reason: "No matching row in the ledger." },
        ],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    const postComments = fake.recordedCalls().filter((c) => c.method === "postComment");
    expect(postComments).toHaveLength(1);
    const body = postComments[0].args[1] as string;
    expect(body).toContain("- No matching row in the ledger.");
    expect(body).not.toContain("·");
  });

  it("defers and comments on a failure outcome too, as long as the job already has a PR", async () => {
    const deferredId = reviewStore.upsertReviewFinding({
      repo: "org/repo",
      prNumber: 11,
      source: "github-review",
      severity: "blocking",
      body: "Add a config flag for this.",
    });
    const deferredKey = reviewStore.listOpenReviewFindings("org/repo", 11).find((f) => f.id === deferredId)!.findingKey;

    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/11");

    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "REVIEW_UNAPPROVED",
        failureReason: "still has findings",
        prUrl: "https://github.com/org/repo/pull/11",
        comments: [],
        findingDispositions: [
          { findingKey: deferredKey, disposition: "follow-up", reason: "Not required by this issue." },
        ],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    expect(reviewStore.getReviewFindingsByKeys("org/repo", 11, [deferredKey])[0]?.status).toBe("deferred");
    expect(fake.recordedCalls().filter((c) => c.method === "postComment" && (c.args[1] as string).includes("deferred"))).toHaveLength(1);
  });

  it.each([
    ["invalid", "rejected"],
    ["follow-up", "deferred"],
  ] as const)("applies %s to internal findings on an initial run using the callback PR", async (disposition, status) => {
    const finding = { source: "ai-implement-internal" as const, severity: "blocking" as const, body: "Handle missing input." };
    const key = reviewStore.stableReviewFindingKey(finding);
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i", mappingTeamKey: "ENG", phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET,
    });
    log.appendLog({ issueId: "i", repo: "org/repo", dispatchId });
    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation", outcome: "failure", failureCode: "REVIEW_UNAPPROVED",
        failureReason: "another finding remains", prUrl: "https://github.com/org/repo/pull/11",
        comments: [], internalFindings: [finding],
        findingDispositions: [{ findingKey: key, disposition, reason: "Outside this issue." }],
      },
      secret: SECRET, resolveProvider: makeResolve(fake),
    });
    expect(res.status).toBe(200);
    expect(reviewStore.getReviewFindingsByKeys("org/repo", 11, [key])).toMatchObject([{ status }]);
    expect(fake.recordedCalls().filter(c => c.method === "postComment" && (c.args[1] as string).includes("deferred")))
      .toHaveLength(disposition === "follow-up" ? 1 : 0);
  });

  it.each([false, true])("closes an internal finding omitted by the final review and preserves closure on callback retry (historical report: %s)", async (historicalReport) => {
    const finding = { source: "ai-implement-internal" as const, severity: "blocking" as const, body: "Early internal defect" };
    const key = reviewStore.stableReviewFindingKey(finding);
    fakeFetch({ "POST /runner/review-publication": { json: { status: "posted", reviewUrl: "https://github.com/org/repo/pull/11#pullrequestreview-80" } } }).install();
    const output = await postPushReviewStep.run(
      makeContext({ githubOwner: "org", githubRepo: "repo", githubToken: "token", nonce: "", orchestratorUrl: "", callbackUrl: "https://orchestrator.test/", progressToken: "progress" }, {
        invoke: async ({ stage }) => ({
          stdout: "", exitCode: 0, tokensUsed: 1,
          structuredOutput: {
            approved: /review-2$/.test(stage ?? ""),
            findings: /review-2$/.test(stage ?? "") ? [] : [{ severity: finding.severity, body: finding.body }],
            summary: "Review result",
            checks: [{ check: "Diff review", result: "passed", evidence: "Inspected diff." }],
          },
          terminalStatus: { subtype: "success", isError: false },
        }),
      }),
      {
        prNumber: "11", workspaceDir: testDir("callback-final-review"), reviewers: DEFAULT_REVIEWER_SELECTION,
        pushedSha: "head", reviewProviders: [], sleep: async () => undefined,
        ghSpawn: (args) => ({ exitCode: 0, stdout: args.some(a => /^repos\/:owner\/:repo\/pulls\/11$/.test(a))
          ? JSON.stringify({ state: "open", head: { sha: "head", ref: "branch" } })
          : args.some(a => a.includes("/check-runs")) ? JSON.stringify([{ total_count: 0, check_runs: [] }])
          : args[0] === "pr" && args[1] === "diff" ? "diff" : "" }),
        gitSpawn: (args) => ({ exitCode: 0, stdout: args[0] === "status" ? "M file.ts\n" : args[0] === "show" ? "M\tfile.ts\n" : "head" }),
      },
      { report: async () => undefined },
    );
    expect(output.iterations).toBe(2);
    expect(output.approved).toBe(true);
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i", mappingTeamKey: "ENG", phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET,
    });
    if (historicalReport) {
      const historicalTime = Date.now() - 2000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(historicalTime);
      reviewStore.recordInternalReviewFinding({ ...finding, repo: "org/repo", prNumber: 11 }, "older-dispatch");
      clock.mockRestore();
    }
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId, dispatchedAt: Date.now() - 1000 });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/11");
    // A report already recorded by this dispatch must still be eligible for closure.
    reviewStore.recordInternalReviewFinding({ ...finding, repo: "org/repo", prNumber: 11 }, dispatchId);
    for (let retry = 0; retry < 2; retry++) {
      const res = await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: {
          phase: "implementation", outcome: "failure", failureCode: "REVIEW_UNAPPROVED",
          failureReason: "another gate remains", prUrl: "https://github.com/org/repo/pull/11",
          comments: [], internalFindings: output.internalFindings,
          findingDispositions: output.findingDispositions,
        },
        secret: SECRET, resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
      });
      expect(res).toMatchObject({ status: retry === 0 ? 200 : 409 });
      expect(reviewStore.listOpenReviewFindings("org/repo", 11)).toEqual([]);
      expect(reviewStore.getReviewFindingsByKeys("org/repo", 11, [key])).toMatchObject([{ status: "resolved", revision: historicalReport ? 2 : 1 }]);
      const { getReviewerScorecard } = await import("../report-card.js");
      expect(getReviewerScorecard({ repo: "org/repo" })).toEqual([
        expect.objectContaining({ source: "ai-implement-internal", total: 1, fixed: 1, ignored: 0 }),
      ]);
      const github = await import("../github.js");
      vi.spyOn(github, "getCommitTime").mockResolvedValue(Date.now() - 1000);
      const { headHasBlockingFinding } = await import("../review-head-clean.js");
      expect(await headHasBlockingFinding("token", "org", "repo", 11, "head")).toBe(false);
    }
  });

  it("keeps an internal finding open when another dispatch reports it after this dispatch started", async () => {
    const finding = { source: "ai-implement-internal" as const, severity: "blocking" as const, body: "Concurrent internal defect" };
    const key = reviewStore.stableReviewFindingKey(finding);
    const dispatches = [0, 1].map(() => runnerTokens.mintRunToken({
      issueId: "i", mappingTeamKey: "ENG", phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET,
    }));
    for (const { dispatchId } of dispatches) {
      const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId, dispatchedAt: Date.now() - 1000 });
      log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/11");
    }
    // B reports first; A subsequently claims that its final review fixed the finding.
    for (const index of [1, 0]) {
      const res = await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${dispatches[index].token}`,
        body: {
          phase: "implementation", outcome: "failure", failureCode: "REVIEW_UNAPPROVED",
          failureReason: "another gate remains", prUrl: "https://github.com/org/repo/pull/11",
          comments: [], internalFindings: [finding],
          findingDispositions: index === 0 ? [{ findingKey: key, disposition: "fixed", reason: "Absent from final review." }] : [],
        },
        secret: SECRET, resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
      });
      expect(res.status).toBe(200);
    }
    expect(reviewStore.getReviewFindingsByKeys("org/repo", 11, [key])).toMatchObject([{ status: "open" }]);
  });

  it.each([undefined, "invalid", "follow-up", "fixed"] as const)("reopens internal findings reported by a later dispatch with disposition %s", async (disposition) => {
    const finding = { source: "ai-implement-internal" as const, severity: "blocking" as const, body: "Handle missing input.", path: "src/example.ts", line: 4 };
    const key = reviewStore.stableReviewFindingKey(finding);
    for (let attempt = 0; attempt < 2; attempt++) {
      const { token, dispatchId } = runnerTokens.mintRunToken({
        issueId: "i", mappingTeamKey: "ENG", phase: "implementation",
        ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET,
      });
      const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId });
      log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/11");
      const res = await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: {
          phase: "implementation", outcome: "failure", failureCode: "REVIEW_UNAPPROVED",
          failureReason: "another finding remains", prUrl: "https://github.com/org/repo/pull/11",
          comments: [], internalFindings: [finding],
          findingDispositions: attempt === 0 || disposition ? [{ findingKey: key, disposition: attempt === 0 ? "fixed" : disposition!, reason: "addressed" }] : [],
        },
        secret: SECRET, resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
      });
      expect(res.status).toBe(200);
      expect(reviewStore.getReviewFindingsByKeys("org/repo", 11, [key])).toMatchObject([{
        status: attempt === 0 || disposition === "fixed" ? "resolved" : disposition === "invalid" ? "rejected" : disposition === "follow-up" ? "deferred" : "open",
        revision: attempt + 1,
      }]);
      const row = dedup.getDb().prepare("SELECT disposition FROM review_findings WHERE finding_key = ?").get(key);
      expect(row).toEqual({ disposition: attempt === 0 || disposition === "fixed" ? "fixed" : null });
    }
  });

  it("rejects on a non-gap-analysis failure outcome too, as long as the job already has a PR", async () => {
    const deferredId = reviewStore.upsertReviewFinding({
      repo: "org/repo",
      prNumber: 11,
      source: "github-review",
      severity: "blocking",
      body: "Add a config flag for this.",
    });
    const deferredKey = reviewStore.listOpenReviewFindings("org/repo", 11).find((f) => f.id === deferredId)!.findingKey;

    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/11");

    const fake = new FakeProvider({ recordCalls: true });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "failure",
        failureCode: "REVIEW_UNAPPROVED",
        failureReason: "still has findings",
        prUrl: "https://github.com/org/repo/pull/11",
        comments: [],
        findingDispositions: [
          { findingKey: deferredKey, disposition: "invalid", reason: "Not required by this issue." },
        ],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    expect(reviewStore.getReviewFindingsByKeys("org/repo", 11, [deferredKey])[0]?.status).toBe("rejected");
    expect(fake.recordedCalls().filter((c) => c.method === "postComment" && (c.args[1] as string).includes("deferred"))).toHaveLength(0);
  });

  it("logs and swallows a postComment failure for the deferred-findings comment without changing the callback response", async () => {
    const deferredId = reviewStore.upsertReviewFinding({
      repo: "org/repo",
      prNumber: 12,
      source: "github-review",
      severity: "blocking",
      body: "Add a config flag for this.",
    });
    const deferredKey = reviewStore.listOpenReviewFindings("org/repo", 12).find((f) => f.id === deferredId)!.findingKey;

    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "gap-analysis",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const jobId = log.appendLog({ issueId: "i", repo: "org/repo", dispatchId });
    log.updateJobPrUrl(jobId, "https://github.com/org/repo/pull/12");

    const fake = new FakeProvider({ recordCalls: true });
    fake.postComment = async () => {
      throw new Error("provider down");
    };

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "gap-analysis",
        outcome: "success",
        comments: [],
        findingDispositions: [
          { findingKey: deferredKey, disposition: "follow-up", reason: "Not required by this issue." },
        ],
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    expect(res.body.acknowledged).toBe(true);
    expect(reviewStore.getReviewFindingsByKeys("org/repo", 12, [deferredKey])[0]?.status).toBe("deferred");
  });
});

// ── AII-777: reviewFix pilot result marker ─────────────────────────────────

describe("handleRunnerResult — reviewFix pilot marker (AII-777)", () => {
  const validReviewFix = makeReviewFixResult({ repository: "acme/widgets", deadlineAt: DEADLINE_AT });

  it("an unrelated unknown top-level field does not reject an old (no-reviewFix) result", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        someFutureField: "unrecognised",
      } as unknown as RunnerCallbackModule.RunnerResultBody,
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(200);
    expect(fake.getPhase("i")).toBe("pr_ready");
  });

  it("rejects a present-but-malformed reviewFix marker with 400 invalid_review_fix, before the run token is consumed and with no provider calls", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });

    const first = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        reviewFix: { version: 1, attemptId: "attempt-1" }, // missing installationId/repository/prNumber/deadlineAt/evidence
      } as unknown as RunnerCallbackModule.RunnerResultBody,
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(first.status).toBe(400);
    expect(first.body.error).toBe("invalid_review_fix");
    expect(fake.recordedCalls()).toEqual([]);

    // Token must still be usable — the malformed marker must not have burned it.
    const second = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "implementation", outcome: "success", comments: [], prUrl: "https://github.com/o/r/pull/1" },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });
    expect(second.status).toBe(200);
  });

  it("rejects an unsupported reviewFix version with a distinct 400 invalid_review_fix_version code", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        reviewFix: { ...validReviewFix, version: 2 },
      } as unknown as RunnerCallbackModule.RunnerResultBody,
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_review_fix_version");
    expect(fake.recordedCalls()).toEqual([]);
  });

  it("a malformed reviewFix marker rejects even when the rest of the body is an otherwise-valid legacy success", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [{ body: "looks good" }],
        prUrl: "https://github.com/o/r/pull/1",
        reviewFix: { ...validReviewFix, prNumber: -1 },
      } as unknown as RunnerCallbackModule.RunnerResultBody,
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_review_fix");
    expect(fake.getPhase("i")).toBeUndefined();
  });

  it("rejects a valid reviewFix marker authenticated with a plain (non-prepared) token, before the seam is ever called", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const { token } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const onReviewFixResult = vi.fn(
      (result: ReviewFixResultMetadataV1): ResultIntakeOutcome => ({ status: "stored", result }),
    );

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [{ body: "should not be posted" }],
        prUrl: "https://github.com/o/r/pull/1",
        reviewFix: validReviewFix,
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      onReviewFixResult,
    });

    expect(res.status).toBe(401);
    expect(onReviewFixResult).not.toHaveBeenCalled();
    expect(fake.recordedCalls()).toEqual([]);
    expect(fake.getPhase("i")).toBeUndefined();
  });

  it("rejects a valid reviewFix marker whose attemptId does not match the authenticated attempt's own token (forged attempt)", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    // A token minted for a *different* prepared attempt than the one the body claims.
    const token = preparedResultToken("attempt-other");
    const onReviewFixResult = vi.fn(
      (result: ReviewFixResultMetadataV1): ResultIntakeOutcome => ({ status: "stored", result }),
    );

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        reviewFix: validReviewFix, // attemptId: "attempt-1"
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      onReviewFixResult,
    });

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("reviewfix_wrong_attempt");
    expect(onReviewFixResult).not.toHaveBeenCalled();
  });

  it("fails closed without a result persistence seam and never touches Legacy processing", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const token = preparedResultToken(validReviewFix.attemptId);

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [{ body: "should not be posted" }],
        prUrl: "https://github.com/o/r/pull/1",
        reviewFix: validReviewFix,
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
    });

    expect(res.status).toBe(503);
    expect(res.body.error).toBe("reviewfix_result_intake_unavailable");
    expect(fake.recordedCalls()).toEqual([]);
    expect(fake.getPhase("i")).toBeUndefined();
  });

  it("authenticates a valid reviewFix marker and never falls through into Legacy phase/finding-resolution/approval handling when the seam classifies it 'stored' (AII-803)", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const token = preparedResultToken(validReviewFix.attemptId);
    const onReviewFixResult = vi.fn(
      (result: ReviewFixResultMetadataV1): ResultIntakeOutcome => ({ status: "stored", result }),
    );
    const stampApprovedSpy = vi.spyOn(log, "stampJobApproved");
    const resolveByIdsSpy = vi.spyOn(reviewStore, "markReviewFindingsResolvedByIds");
    const resolveSeenBeforeSpy = vi.spyOn(reviewStore, "markReviewFindingsResolvedForPrSeenBefore");

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        reviewFix: validReviewFix,
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      onReviewFixResult,
    });

    expect(res.status).toBe(200);
    expect(onReviewFixResult).toHaveBeenCalledWith({ ...validReviewFix, usage: expect.any(Object) }, { idempotencyKey: validReviewFix.attemptId });
    expect(fake.getPhase("i")).toBeUndefined();
    expect(fake.recordedCalls()).toEqual([]);
    expect(stampApprovedSpy).not.toHaveBeenCalled();
    expect(resolveByIdsSpy).not.toHaveBeenCalled();
    expect(resolveSeenBeforeSpy).not.toHaveBeenCalled();
  });

  it.each([
    { status: "duplicate", expectedHttp: 200 },
    { status: "conflict", expectedHttp: 409 },
    { status: "stale", expectedHttp: 410 },
  ] as const)(
    "maps a '$status' classification to HTTP $expectedHttp with no provider calls, and leaves the prepared credential reusable",
    async ({ status, expectedHttp }) => {
      const fake = new FakeProvider({ recordCalls: true });
      const token = preparedResultToken(validReviewFix.attemptId);
      const outcome: ResultIntakeOutcome =
        status === "duplicate"
          ? { status: "duplicate", attemptId: validReviewFix.attemptId }
          : { status, attemptId: validReviewFix.attemptId, reason: `already ${status}` };
      const onReviewFixResult = vi.fn((): ResultIntakeOutcome => outcome);

      const res = await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: {
          phase: "implementation",
          outcome: "success",
          comments: [{ body: "should not be posted" }],
          prUrl: "https://github.com/o/r/pull/1",
          reviewFix: validReviewFix,
        },
        secret: SECRET,
        resolveProvider: makeResolve(fake),
        onReviewFixResult,
      });

      expect(res.status).toBe(expectedHttp);
      expect(res.body.outcome).toBe(status);
      expect(res.body.retryable).toBe(false);
      expect(fake.recordedCalls()).toEqual([]);
      expect(fake.getPhase("i")).toBeUndefined();

      // Prepared "result" credentials are never single-use — a lost-ACK retry with
      // the identical body and the SAME token authenticates again.
      const replay = await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: {
          phase: "implementation",
          outcome: "success",
          comments: [{ body: "should not be posted" }],
          prUrl: "https://github.com/o/r/pull/1",
          reviewFix: validReviewFix,
        },
        secret: SECRET,
        resolveProvider: makeResolve(fake),
        onReviewFixResult,
      });
      expect(replay.status).toBe(expectedHttp);
      expect(replay.body.outcome).toBe(status);
    },
  );

  it("reposting the same attemptId + evidence through the injectable seam classifies identically both times (idempotent) — a lost-ACK retry returns the stored result and cannot duplicate approval", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const stampApprovedSpy = vi.spyOn(log, "stampJobApproved");
    const seenAttempts = new Set<string>();
    const onReviewFixResult = (result: ReviewFixResultMetadataV1): ResultIntakeOutcome => {
      if (seenAttempts.has(result.attemptId)) return { status: "duplicate", attemptId: result.attemptId };
      seenAttempts.add(result.attemptId);
      return { status: "stored", result };
    };

    // Prepared "result" credentials are reusable, so the lost-ACK retry below
    // presents the identical token, matching how a runner would actually retry.
    const token = preparedResultToken(validReviewFix.attemptId);
    const first = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        reviewFix: validReviewFix,
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      onReviewFixResult,
    });
    expect(first.status).toBe(200);
    expect(first.body.outcome).toBe("stored");
    expect(fake.getPhase("i")).toBeUndefined();
    const callsAfterFirst = fake.recordedCalls().length;

    const second = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [{ body: "retry" }],
        prUrl: "https://github.com/o/r/pull/1",
        reviewFix: validReviewFix,
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      onReviewFixResult,
    });

    expect(second.status).toBe(200);
    expect(second.body.outcome).toBe("duplicate");
    // The retry classified as duplicate before any provider call — call count unchanged.
    expect(fake.recordedCalls().length).toBe(callsAfterFirst);
    // Neither call ever approaches Legacy's approval side effect.
    expect(stampApprovedSpy).not.toHaveBeenCalled();
  });

  it("forged repository/prNumber cannot store a result even with a genuine token for the attemptId (verified against stored authority, not the request body)", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const attemptStore = new (await import("../review-fix-attempt-store.js")).SqliteReviewFixAttemptStore();
    const token = preparedResultToken("attempt-forged", { repository: "acme/widgets", prNumber: 42 });
    const forged: ReviewFixResultMetadataV1 = { ...validReviewFix, attemptId: "attempt-forged", repository: "evil/repo" };

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "implementation", outcome: "success", comments: [], prUrl: "https://github.com/o/r/pull/1", reviewFix: forged },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      onReviewFixResult: (result) => attemptStore.recordResult(result.attemptId, result, Date.now()),
    });

    expect(res.status).toBe(410);
    expect(res.body.outcome).toBe("stale");
    const accepted = await attemptStore.getAcceptedResult("attempt-forged");
    expect(accepted?.result).toBeNull();
  });

  it("does not acknowledge when the seam's durable persistence itself fails (DB failure), unlike a merely-unavailable delivery sidecar", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const token = preparedResultToken("attempt-db-failure");
    const onReviewFixResult = vi.fn(async (): Promise<ResultIntakeOutcome> => {
      throw new Error("sqlite disk I/O error");
    });

    await expect(
      runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`,
        body: {
          phase: "implementation",
          outcome: "success",
          comments: [],
          prUrl: "https://github.com/o/r/pull/1",
          reviewFix: { ...validReviewFix, attemptId: "attempt-db-failure" },
        },
        secret: SECRET,
        resolveProvider: makeResolve(fake),
        onReviewFixResult,
      }),
    ).rejects.toThrow("sqlite disk I/O error");
  });

  it("answers 503 when the intake reports Restate unreachable, without consuming anything", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const token = preparedResultToken("attempt-restate-down");
    const out = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation", outcome: "success", comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        reviewFix: { ...validReviewFix, attemptId: "attempt-restate-down" },
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      onReviewFixResult: async () => { throw new runnerCallback.ReviewFixIntakeUnavailableError(); },
    });
    expect(out.status).toBe(503);
  });

  it("ACKs 'stored' when the seam's durable write succeeds even though it also reports a simulated delivery-sidecar outage (best-effort, non-blocking)", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const token = preparedResultToken("attempt-sidecar-outage");
    const onReviewFixResult = vi.fn(async (result: ReviewFixResultMetadataV1): Promise<ResultIntakeOutcome> => {
      // Durable write succeeds; a simulated Restate delivery attempt reports
      // "unavailable" internally (mirrors the ingress client's degrade-to-
      // unavailable contract) — this must never affect the ack.
      return { status: "stored", result };
    });

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: {
        phase: "implementation",
        outcome: "success",
        comments: [],
        prUrl: "https://github.com/o/r/pull/1",
        reviewFix: { ...validReviewFix, attemptId: "attempt-sidecar-outage" },
      },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      onReviewFixResult,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ acknowledged: true, outcome: "stored" });
  });

  it("accepts a result reported before the launch response is bound (result-before-launch-response) via the real attempt store", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const attemptStore = new (await import("../review-fix-attempt-store.js")).SqliteReviewFixAttemptStore();
    const attemptId = "attempt-result-before-launch";
    const token = preparedResultToken(attemptId);
    // No bindExecution call happened yet — the store's row has no github_run_id/attempt
    // bound. recordResult must still accept a genuine, correctly-scoped result.
    const result: ReviewFixResultMetadataV1 = { ...validReviewFix, attemptId };

    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "implementation", outcome: "success", comments: [], prUrl: "https://github.com/o/r/pull/1", reviewFix: result },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      onReviewFixResult: (r) => attemptStore.recordResult(r.attemptId, r, Date.now()),
    });

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("stored");
    const accepted = await attemptStore.getAcceptedResult(attemptId);
    expect(accepted?.result?.outputCommit).toBe(result.outputCommit);
  });

  it("replay after a consumed Legacy token still 409s exactly as before — the pilot credential family never touches Legacy token state (version skew)", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const legacyToken = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    }).token;
    const legacyBody = { phase: "implementation" as const, outcome: "success" as const, comments: [], prUrl: "https://github.com/o/r/pull/1" };

    const first = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${legacyToken}`, body: legacyBody, secret: SECRET, resolveProvider: makeResolve(fake),
    });
    expect(first.status).toBe(200);

    const replay = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${legacyToken}`, body: legacyBody, secret: SECRET, resolveProvider: makeResolve(fake),
    });
    expect(replay.status).toBe(409);
    expect(replay.body.error).toBe("already_consumed");

    // A pilot-marked message for an unrelated attempt, authenticated with its own
    // prepared credential, is unaffected by the Legacy token's consumed state.
    const pilotToken = preparedResultToken(validReviewFix.attemptId);
    const pilotRes = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${pilotToken}`,
      body: { ...legacyBody, reviewFix: validReviewFix },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      onReviewFixResult: (result) => ({ status: "stored", result }),
    });
    expect(pilotRes.status).toBe(200);
  });

  it("gives the intake's answers from the exported seam, which has no token check of its own", async () => {
    const body = { phase: "implementation" as const, outcome: "success" as const, comments: [] };
    const conflict: ResultIntakeOutcome = { status: "conflict", attemptId: validReviewFix.attemptId, reason: "already stored" };
    const conflictAnswer = await runnerCallback.acceptReviewFixResult({
      body, result: validReviewFix, dispatchId: "dispatch-1", onReviewFixResult: () => conflict,
    });
    expect(conflictAnswer.status).toBe(409);
    expect(conflictAnswer.body).toMatchObject({ outcome: "conflict", retryable: false });

    const staleAnswer = await runnerCallback.acceptReviewFixResult({
      body, result: validReviewFix, dispatchId: "dispatch-1",
      onReviewFixResult: () => ({ status: "stale", attemptId: validReviewFix.attemptId, reason: "gone" }),
    });
    expect(staleAnswer.status).toBe(410);
    expect(staleAnswer.body).toMatchObject({ outcome: "stale", retryable: false });

    // No persistence seam: the result cannot be acknowledged.
    expect(await runnerCallback.acceptReviewFixResult({ body, result: validReviewFix, dispatchId: "dispatch-1" }))
      .toEqual({ status: 503, body: { error: "reviewfix_result_intake_unavailable" } });
  });
});

describe("handleRunnerResult — cycle summary durable evidence (AII-801)", () => {
  const validReviewFix = makeReviewFixResult({ attemptId: "attempt-cycles-1", repository: "acme/widgets", deadlineAt: DEADLINE_AT });

  function baseCycleSummary(overrides: Partial<CycleSummary> = {}): CycleSummary {
    return {
      id: "feedback-loop.1",
      stage: "feedback-loop",
      cycle: 1,
      inputCommit: "a".repeat(40),
      outputCommit: null,
      outputCommitStatus: "pending_push",
      dispositions: [],
      tests: [{ name: "test execution", status: "missing" }],
      verdict: { approved: true, reason: "approved" },
      usage: { tokensIn: 10, tokensOut: 20, costUsd: 0.01 },
      truncated: false,
      limitReached: false,
      completedAt: 1_700_000_000_000,
      ...overrides,
    };
  }

  it("repairs missing cycle evidence on an identical duplicate result without replaying provider effects", async () => {
    const fake = new FakeProvider({ recordCalls: true });
    const token = preparedResultToken(validReviewFix.attemptId);
    let stored = false;
    const onReviewFixResult = (result: ReviewFixResultMetadataV1): ResultIntakeOutcome => {
      if (stored) return { status: "duplicate", attemptId: result.attemptId };
      stored = true;
      return { status: "stored", result };
    };
    const body = { phase: "implementation" as const, outcome: "success" as const, comments: [],
      prUrl: "https://github.com/o/r/pull/1", reviewFix: validReviewFix };
    const first = await runnerCallback.handleRunnerResult({ authorization: `Bearer ${token}`, body,
      secret: SECRET, resolveProvider: makeResolve(fake), onReviewFixResult });
    expect(first.status).toBe(200);
    expect(reviewFixEvidence.getReviewFixCycleSummary(validReviewFix.attemptId, 1)).toBeNull();
    const providerCalls = fake.recordedCalls().length;
    const second = await runnerCallback.handleRunnerResult({ authorization: `Bearer ${token}`,
      body: { ...body, cycleSummaries: [baseCycleSummary()] }, secret: SECRET,
      resolveProvider: makeResolve(fake), onReviewFixResult });
    expect(second.body.outcome).toBe("duplicate");
    expect(reviewFixEvidence.getReviewFixCycleSummary(validReviewFix.attemptId, 1)).not.toBeNull();
    expect(fake.recordedCalls()).toHaveLength(providerCalls);
  });

  async function postResult(body: Partial<RunnerCallbackModule.RunnerResultBody>) {
    const fake = new FakeProvider({ recordCalls: true });
    // A body carrying a reviewFix marker authenticates with its prepared "result"
    // credential; a Legacy body (no marker) keeps using a plain run token.
    const token = body.reviewFix
      ? preparedResultToken((body.reviewFix as ReviewFixResultMetadataV1).attemptId)
      : runnerTokens.mintRunToken({
          issueId: "i",
          mappingTeamKey: "ENG",
          phase: "implementation",
          ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
          secret: SECRET,
        }).token;
    return runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "implementation", outcome: "success", comments: [], prUrl: "https://github.com/o/r/pull/1", ...body },
      secret: SECRET,
      resolveProvider: makeResolve(fake),
      onReviewFixResult: body.reviewFix ? (result) => ({ status: "stored", result }) : undefined,
    });
  }

  // This test never touches a workspace directory or the `ai-output/cycle-summaries.jsonl` file
  // at all — the record it verifies exists only because `handleRunnerResult` (the orchestrator
  // side of the production `/runner/result` boundary) stored it in the real SQLite database this
  // suite points `getDb()` at. That is precisely the gap the AII-801 blocking review flagged:
  // proof that a cycle survives past the runner workspace/container, not just within one test's
  // in-process file round-trip.
  it("durably records a cycle summary via the production /runner/result boundary, readable after the callback returns", async () => {
    const summary = baseCycleSummary();

    const res = await postResult({ reviewFix: validReviewFix, cycleSummaries: [summary] });

    expect(res.status).toBe(200);
    const stored = reviewFixEvidence.getReviewFixCycleSummary(validReviewFix.attemptId, 1);
    expect(stored).not.toBeNull();
    expect(stored).toMatchObject({
      attemptId: validReviewFix.attemptId,
      cycle: 1,
      inputCommit: summary.inputCommit,
      outputCommit: summary.outputCommit,
      tests: summary.tests,
      usage: summary.usage,
      completedAt: summary.completedAt,
    });
    expect(JSON.parse(stored!.verdict)).toEqual(summary.verdict);
  });

  it("bands a post-push-review-fix cycle into a disjoint number so it never collides with a feedback-loop cycle on the same attempt", async () => {
    const feedbackLoopCycle = baseCycleSummary({ id: "feedback-loop.1", stage: "feedback-loop", cycle: 1 });
    const fixCycle = baseCycleSummary({
      id: "post-push-review.fix-1",
      stage: "post-push-review-fix",
      cycle: 1,
      outputCommit: "c".repeat(40),
      outputCommitStatus: "committed",
      verdict: { approved: null, reason: "fixed" },
    });

    const res = await postResult({ reviewFix: validReviewFix, cycleSummaries: [feedbackLoopCycle, fixCycle] });

    expect(res.status).toBe(200);
    const all = reviewFixEvidence.listReviewFixCycleSummaries(validReviewFix.attemptId);
    expect(all).toHaveLength(2);
    const storedFeedbackLoop = reviewFixEvidence.getReviewFixCycleSummary(validReviewFix.attemptId, 1);
    const storedFixPass = reviewFixEvidence.getReviewFixCycleSummary(validReviewFix.attemptId, 100_001);
    expect(storedFeedbackLoop?.outputCommit).toBe(null);
    expect(storedFixPass?.outputCommit).toBe("c".repeat(40));
  });

  it("maps the fix agent's fixed/invalid/follow-up dispositions onto the durable store's addressed/dismissed/deferred vocabulary", async () => {
    const summary = baseCycleSummary({
      dispositions: [
        { key: "a".repeat(64), disposition: "fixed" },
        { key: "b".repeat(64), disposition: "invalid" },
        { key: "c".repeat(64), disposition: "follow-up" },
      ],
    });

    const res = await postResult({ reviewFix: validReviewFix, cycleSummaries: [summary] });

    expect(res.status).toBe(200);
    const stored = reviewFixEvidence.getReviewFixCycleSummary(validReviewFix.attemptId, 1);
    expect(stored?.dispositions).toEqual([
      { findingKey: "a".repeat(64), disposition: "addressed" },
      { findingKey: "b".repeat(64), disposition: "dismissed" },
      { findingKey: "c".repeat(64), disposition: "deferred" },
    ]);
  });

  it("drops a malformed cycle summary entry, logs the drop count, and still records the valid ones", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const summary = baseCycleSummary();

    const res = await postResult({
      reviewFix: validReviewFix,
      cycleSummaries: [summary, { bogus: true }] as unknown as CycleSummary[],
    });

    expect(res.status).toBe(200);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Dropped 1 invalid cycle summary record(s)"));
    expect(reviewFixEvidence.getReviewFixCycleSummary(validReviewFix.attemptId, 1)).not.toBeNull();
    warnSpy.mockRestore();
  });

  it("keeps terminal delivery when attribution is malformed, oversized or of unknown version, warning by count only", async () => {
    const planted = "sk-SYNTHETICSECRET123456";
    const bad = [
      { ...validAttribution(), version: 2 },
      { ...validAttribution(), apiKey: planted },
      { ...validAttribution(), model: "x".repeat(5000) },
      "not-an-object",
    ];
    for (const attribution of bad) {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const res = await postResult({ attribution: attribution as never });
      expect(res.status).toBe(200);
      const warned = warnSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(warned).toContain("Dropped 1 invalid attribution record(s)");
      expect(warned).not.toContain(planted);
      warnSpy.mockRestore();
    }
  });

  it("accepts valid attribution without warning", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const res = await postResult({ attribution: validAttribution() as never });
    expect(res.status).toBe(200);
    expect(warnSpy.mock.calls.join(" ")).not.toContain("attribution");
    warnSpy.mockRestore();
  });

  it("accepts INVOCATION_TIMEOUT as a failure code with the existing error outcome", async () => {
    const res = await postResult({ outcome: "failure", failureCode: "INVOCATION_TIMEOUT", prUrl: undefined });
    expect(res.status).toBe(200);
  });

  it("never records a cycle summary for a Legacy result with no reviewFix marker", async () => {
    const summary = baseCycleSummary();

    const res = await postResult({ cycleSummaries: [summary] });

    expect(res.status).toBe(200);
    const count = dedup.getDb().prepare("SELECT COUNT(*) as c FROM review_fix_cycles").get() as { c: number };
    expect(count.c).toBe(0);
  });

  it("reposting the identical attempt+cycle content is a no-op; a conflicting retry is rejected, logged, and never overwrites the first-recorded evidence", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const summary = baseCycleSummary();

    const first = await postResult({ reviewFix: validReviewFix, cycleSummaries: [summary] });
    expect(first.status).toBe(200);

    // Byte-identical replay (e.g. a retried delivery of the same terminal result): a silent no-op.
    const second = await postResult({ reviewFix: validReviewFix, cycleSummaries: [summary] });
    expect(second.status).toBe(200);
    expect(reviewFixEvidence.listReviewFixCycleSummaries(validReviewFix.attemptId)).toHaveLength(1);

    // A different payload for the same (attemptId, cycle) identity: rejected, not merged.
    const conflicting = baseCycleSummary({ verdict: { approved: false, reason: "changes_requested" } });
    const third = await postResult({ reviewFix: validReviewFix, cycleSummaries: [conflicting] });
    expect(third.status).toBe(200);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("not recorded (conflict)"));

    const stored = reviewFixEvidence.getReviewFixCycleSummary(validReviewFix.attemptId, 1);
    expect(JSON.parse(stored!.verdict)).toEqual(summary.verdict);
    warnSpy.mockRestore();
  });
});

describe("handleRunnerCycleSummary — independent pilot evidence", () => {
  const attemptId = "attempt-independent-cycle";
  const summary: CycleSummary = {
    id: "feedback-loop.1", stage: "feedback-loop", cycle: 1,
    inputCommit: "a".repeat(40), outputCommit: null, outputCommitStatus: "not_applicable",
    dispositions: [], tests: [{ name: "npm test", status: "failed" }],
    verdict: { approved: null, reason: "fix_failed" },
    usage: { tokensIn: 12, tokensOut: 3, costUsd: null },
    truncated: false, limitReached: false, completedAt: 1_700_000_000_000,
  };

  function preparedToken(): string {
    const db = dedup.getDb();
    db.prepare(`INSERT INTO dispatch_admissions
      (dispatch_id, mapping_key, issue_scope, issue_id, installation_id, repository, pr_number,
       lifecycle_owner, phase, backend, created_at)
      VALUES (?, 'AII', 'pr', 'acme/app#42', '7', 'acme/app', 42, ?, 'implementation', 'github-actions', ?)`)
      .run(attemptId, `restate:${attemptId}`, Date.now());
    db.prepare(`INSERT INTO review_fix_attempts
      (attempt_id, dispatch_id, mapping_key, installation_id, repository, pr_number, issue_scope,
       issue_id, owner, state, created_at, deadline_at, task_snapshot_json, finding_versions_json)
      VALUES (?, ?, 'AII', '7', 'acme/app', 42, 'pr', 'acme/app#42', ?, 'prepared', ?, ?, '{}', '[]')`)
      .run(attemptId, attemptId, attemptId, Date.now(), Date.now() + 60_000);
    return runnerTokens.mintPreparedReviewFixToken({ attemptId, audience: "progress", secret: SECRET }).token;
  }

  it("commits a failed no-output cycle independently, accepts identical retry and rejects conflict", () => {
    const token = preparedToken();
    const post = (entry: CycleSummary) => runnerCallback.handleRunnerCycleSummary({
      authorization: `Bearer ${token}`, secret: SECRET, body: { summary: entry },
    });
    expect(post(summary)).toEqual({ status: 200, body: cycleSummaryRecorded.json });
    expect(reviewFixEvidence.getReviewFixCycleSummary(attemptId, 1)?.tests).toEqual(summary.tests);
    expect(post(summary)).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
    expect(post({ ...summary, completedAt: summary.completedAt + 1 }).status).toBe(409);
    expect(reviewFixEvidence.getReviewFixCycleSummary(attemptId, 1)?.completedAt).toBe(summary.completedAt);
  });

  it("records the publication cycle after pre-push cycles, idempotently, without touching them", () => {
    const token = preparedToken();
    const post = (entry: CycleSummary) => runnerCallback.handleRunnerCycleSummary({
      authorization: `Bearer ${token}`, secret: SECRET, body: { summary: entry },
    });
    const head = "b".repeat(40);
    const key = "c".repeat(64);
    const pending: CycleSummary = { ...summary, outputCommitStatus: "pending_push", tests: [{ name: "test execution", status: "missing" }] };
    const publication: CycleSummary = {
      ...pending, id: "publication.1", stage: "publication", cycle: 1, outputCommit: head, outputCommitStatus: "committed",
      dispositions: [{ key, disposition: "fixed" }],
    };
    expect(post(pending)).toMatchObject({ status: 200, body: { outcome: "recorded" } });
    expect(post(publication)).toMatchObject({ status: 200, body: { outcome: "recorded" } });
    expect(post(publication)).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
    expect(post({ ...publication, outputCommit: "d".repeat(40) }).status).toBe(409);
    const rows = reviewFixEvidence.listReviewFixCycleSummaries(attemptId);
    expect(rows.map((r) => r.outputCommit)).toEqual([null, head]);
    expect(rows.at(-1)?.dispositions).toEqual([{ findingKey: key, disposition: "addressed" }]);
    expect(rows[0]?.tests).toEqual([{ name: "test execution", status: "missing" }]);
  });

  it("strips malformed attribution and still records the cycle summary", () => {
    const token = preparedToken();
    const res = runnerCallback.handleRunnerCycleSummary({
      authorization: `Bearer ${token}`, secret: SECRET,
      body: { summary: { ...summary, attribution: { version: 99, model: "sk-SYNTHETICSECRET123456" } } },
    });
    expect(res).toMatchObject({ status: 200, body: { outcome: "recorded" } });
    const stored = reviewFixEvidence.getReviewFixCycleSummary(attemptId, 1);
    expect(stored?.tests).toEqual(summary.tests);
    expect((stored as { attribution?: unknown } | null)?.attribution).toBeUndefined();
  });

  it("rejects unprepared credentials and oversized evidence", () => {
    const token = preparedToken();
    const legacy = runnerTokens.mintRunToken({ issueId: "i", mappingTeamKey: "AII", phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET }).token;
    expect(runnerCallback.handleRunnerCycleSummary({ authorization: `Bearer ${legacy}`, secret: SECRET, body: { summary } }).status).toBe(401);
    expect(runnerCallback.handleRunnerCycleSummary({ authorization: `Bearer ${token}`, secret: SECRET,
      body: { summary: { ...summary, tests: [{ name: "x".repeat(17_000), status: "passed" }] } } }).status).toBe(400);
  });
});

describe("reviewFixResultIntakeResponse (AII-777)", () => {
  it("maps 'stored' to 200 acknowledged, non-retryable", () => {
    const res = runnerCallback.reviewFixResultIntakeResponse({
      status: "stored",
      result: makeReviewFixResult(),
    });
    expect(res).toEqual({ status: 200, body: reviewFixResultStored.json });
  });

  it("maps 'duplicate' to 200 acknowledged, non-retryable, carrying attemptId", () => {
    const res = runnerCallback.reviewFixResultIntakeResponse({ status: "duplicate", attemptId: "a" });
    expect(res).toEqual({
      status: 200,
      body: { acknowledged: true, outcome: "duplicate", attemptId: "a", retryable: false },
    });
  });

  it("maps 'conflict' to 409 unacknowledged, non-retryable, carrying reason", () => {
    const res = runnerCallback.reviewFixResultIntakeResponse({ status: "conflict", attemptId: "a", reason: "r" });
    expect(res).toEqual({
      status: 409,
      body: { acknowledged: false, outcome: "conflict", attemptId: "a", reason: "r", retryable: false },
    });
  });

  it("maps 'stale' to 410 unacknowledged, non-retryable, carrying reason", () => {
    const res = runnerCallback.reviewFixResultIntakeResponse({ status: "stale", attemptId: "a", reason: "r" });
    expect(res).toEqual({
      status: 410,
      body: { acknowledged: false, outcome: "stale", attemptId: "a", reason: "r", retryable: false },
    });
  });
});

describe("isRetryableStatus (AII-777)", () => {
  it("treats 429 and any 5xx as retryable", () => {
    expect(runnerCallback.isRetryableStatus(429)).toBe(true);
    expect(runnerCallback.isRetryableStatus(500)).toBe(true);
    expect(runnerCallback.isRetryableStatus(503)).toBe(true);
  });

  it("treats 2xx/4xx (other than 429) as not retryable", () => {
    expect(runnerCallback.isRetryableStatus(200)).toBe(false);
    expect(runnerCallback.isRetryableStatus(400)).toBe(false);
    expect(runnerCallback.isRetryableStatus(409)).toBe(false);
    expect(runnerCallback.isRetryableStatus(410)).toBe(false);
  });
});

// ── AII-769/AII-803: POST /runner/activity intake ───────────────────────────

describe("handleRunnerActivity (AII-777/AII-803)", () => {
  function activityEvent(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
    return {
      version: 1,
      attemptId: "attempt-1",
      producerId: "producer-1",
      sequence: 0,
      cycle: 1,
      kind: "tool-call",
      timestamp: 1_800_000_000_000,
      payload: "did a thing",
      truncated: false,
      ...overrides,
    };
  }

  it("returns 401 when the bearer is missing", async () => {
    const res = await runnerCallback.handleRunnerActivity({
      authorization: undefined,
      secret: SECRET,
      body: { version: 1, attemptId: "attempt-1", producerId: "producer-1", events: [activityEvent()] },
    });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("missing_bearer");
  });

  it("returns 401 for a plain (non-prepared) token", async () => {
    const legacy = runnerTokens.mintRunToken({
      issueId: "i", mappingTeamKey: "ENG", phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET,
    }).token;
    const res = await runnerCallback.handleRunnerActivity({
      authorization: `Bearer ${legacy}`,
      secret: SECRET,
      body: { version: 1, attemptId: "attempt-1", producerId: "producer-1", events: [activityEvent()] },
    });
    expect(res.status).toBe(401);
  });

  it("returns 401 when the body's attemptId does not match the authenticated (owner) attempt", async () => {
    const token = preparedProgressToken("attempt-1");
    const res = await runnerCallback.handleRunnerActivity({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      body: {
        version: 1,
        attemptId: "attempt-other",
        producerId: "producer-1",
        events: [activityEvent({ attemptId: "attempt-other" })],
      },
    });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("activity_wrong_attempt");
  });

  it("fails closed for a well-formed activity body when no persistence seam is provided", async () => {
    const token = preparedProgressToken("attempt-1");
    const res = await runnerCallback.handleRunnerActivity({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      body: {
        version: 1,
        attemptId: "attempt-1",
        producerId: "producer-1",
        events: [activityEvent()],
      },
    });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("reviewfix_activity_intake_unavailable");
  });

  it("accepts a body with a finalSequence at or beyond the last event's sequence", async () => {
    const token = preparedProgressToken("attempt-1");
    const res = await runnerCallback.handleRunnerActivity({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      body: {
        version: 1,
        attemptId: "attempt-1",
        producerId: "producer-1",
        events: [activityEvent({ sequence: 0 }), activityEvent({ sequence: 1 })],
        finalSequence: 1,
      },
      onReviewFixActivity: (batch) => ({ status: "accepted", attemptId: batch.attemptId }),
    });
    expect(res).toEqual({ status: 200, body: activityAccepted("attempt-1").json });
  });

  it("rejects a non-object body", async () => {
    const token = preparedProgressToken("attempt-1");
    const res = await runnerCallback.handleRunnerActivity({ authorization: `Bearer ${token}`, secret: SECRET, body: "nope" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_activity_body");
  });

  it("rejects an unsupported version with a distinct code", async () => {
    const token = preparedProgressToken("attempt-1");
    const res = await runnerCallback.handleRunnerActivity({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      body: { version: 2, attemptId: "attempt-1", producerId: "producer-1", events: [] },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_activity_version");
  });

  it("rejects a malformed attemptId", async () => {
    const token = preparedProgressToken("attempt-1");
    const res = await runnerCallback.handleRunnerActivity({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      body: { version: 1, attemptId: "not an id!", producerId: "producer-1", events: [] },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_activity_attempt_id");
  });

  it("rejects an empty producerId", async () => {
    const token = preparedProgressToken("attempt-1");
    const res = await runnerCallback.handleRunnerActivity({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      body: { version: 1, attemptId: "attempt-1", producerId: "", events: [] },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_activity_producer_id");
  });

  it("rejects a non-array events field", async () => {
    const token = preparedProgressToken("attempt-1");
    const res = await runnerCallback.handleRunnerActivity({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      body: { version: 1, attemptId: "attempt-1", producerId: "producer-1", events: "nope" },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_activity_events");
  });

  it("rejects an event whose attemptId does not match the batch's attemptId", async () => {
    const token = preparedProgressToken("attempt-1");
    const res = await runnerCallback.handleRunnerActivity({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      body: {
        version: 1,
        attemptId: "attempt-1",
        producerId: "producer-1",
        events: [activityEvent({ attemptId: "attempt-2" })],
      },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_activity_event");
  });

  it("rejects events out of increasing sequence order", async () => {
    const token = preparedProgressToken("attempt-1");
    const res = await runnerCallback.handleRunnerActivity({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      body: {
        version: 1,
        attemptId: "attempt-1",
        producerId: "producer-1",
        events: [activityEvent({ sequence: 1 }), activityEvent({ sequence: 1 })],
      },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_activity_event");
  });

  it("rejects a finalSequence lower than the last event's sequence", async () => {
    const token = preparedProgressToken("attempt-1");
    const res = await runnerCallback.handleRunnerActivity({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      body: {
        version: 1,
        attemptId: "attempt-1",
        producerId: "producer-1",
        events: [activityEvent({ sequence: 5 })],
        finalSequence: 2,
      },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_activity_final_sequence");
  });

  it.each([
    { status: "duplicate", expectedHttp: 200 },
    { status: "conflict", expectedHttp: 409 },
    { status: "stale", expectedHttp: 410 },
  ] as const)("maps a seam '$status' classification to HTTP $expectedHttp, non-retryable", async ({ status, expectedHttp }) => {
    const token = preparedProgressToken("attempt-1");
    const onReviewFixActivity = vi.fn(
      () =>
        (status === "duplicate"
          ? { status: "duplicate", attemptId: "attempt-1" }
          : { status, attemptId: "attempt-1", reason: `already ${status}` }) as RunnerCallbackModule.ActivityIntakeOutcome,
    );

    const res = await runnerCallback.handleRunnerActivity({
      authorization: `Bearer ${token}`,
      secret: SECRET,
      body: {
        version: 1,
        attemptId: "attempt-1",
        producerId: "producer-1",
        events: [activityEvent()],
      },
      onReviewFixActivity,
    });

    expect(res.status).toBe(expectedHttp);
    expect(res.body.outcome).toBe(status);
    expect(res.body.retryable).toBe(false);
    expect(onReviewFixActivity).toHaveBeenCalledOnce();
  });

  it("real store integration: batches are acknowledged only after SQLite commits, and a conflicting payload at the same identity is rejected and alerted", async () => {
    const token = preparedProgressToken("attempt-activity-real");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const onReviewFixActivity = (batch: RunnerCallbackModule.RunnerActivityBody): RunnerCallbackModule.ActivityIntakeOutcome => {
      const { appendReviewFixActivityBatch } = reviewFixEvidence;
      const result = appendReviewFixActivityBatch({
        attemptId: batch.attemptId, producerId: batch.producerId, events: batch.events, finalSequence: batch.finalSequence,
      });
      if (result.conflicts.length > 0) {
        console.error(`conflicting activity payload attempt=${batch.attemptId} sequences=${result.conflicts.join(",")}`);
        return { status: "conflict", attemptId: batch.attemptId, reason: "conflict" };
      }
      if (result.stored === 0 && result.duplicates > 0) return { status: "duplicate", attemptId: batch.attemptId };
      return { status: "accepted", attemptId: batch.attemptId };
    };
    const body = {
      version: 1 as const,
      attemptId: "attempt-activity-real",
      producerId: "producer-1",
      events: [activityEvent({ attemptId: "attempt-activity-real" })],
    };

    const first = await runnerCallback.handleRunnerActivity({ authorization: `Bearer ${token}`, secret: SECRET, body, onReviewFixActivity });
    expect(first.status).toBe(200);
    expect(first.body.outcome).toBe("accepted");
    expect(reviewFixEvidence.listReviewFixActivity("attempt-activity-real", { pageSize: 10 }).events).toHaveLength(1);

    const conflicting = { ...body, events: [activityEvent({ attemptId: "attempt-activity-real", payload: "a different thing" })] };
    const second = await runnerCallback.handleRunnerActivity({ authorization: `Bearer ${token}`, secret: SECRET, body: conflicting, onReviewFixActivity });
    expect(second.status).toBe(409);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("conflicting activity payload"));
    errorSpy.mockRestore();
  });

  it("real store integration: a pipeline_step batch with finalSequence completes the pipeline-steps tail, and a resend is a duplicate", async () => {
    const attemptId = "attempt-pipeline-steps";
    const token = preparedProgressToken(attemptId);
    const onReviewFixActivity = (batch: RunnerCallbackModule.RunnerActivityBody): RunnerCallbackModule.ActivityIntakeOutcome => {
      const result = reviewFixEvidence.appendReviewFixActivityBatch({
        attemptId: batch.attemptId, producerId: batch.producerId, events: batch.events, finalSequence: batch.finalSequence,
      });
      if (result.conflicts.length > 0) return { status: "conflict", attemptId, reason: "conflict" };
      if (result.stored === 0 && result.duplicates > 0) return { status: "duplicate", attemptId };
      return { status: "accepted", attemptId };
    };
    const stepEvent = (sequence: number, action: string, status: string) =>
      activityEvent({
        attemptId,
        producerId: "pipeline-steps",
        sequence,
        kind: "pipeline_step",
        action,
        payload: JSON.stringify({ type: "custom", status, started_at: "2026-10-14T00:00:00.000Z", ended_at: null, parent_step_id: null }),
      });
    const body = {
      version: 1 as const,
      attemptId,
      producerId: "pipeline-steps",
      events: [stepEvent(0, "install", "running"), stepEvent(1, "install", "completed")],
      finalSequence: 1,
    };

    const first = await runnerCallback.handleRunnerActivity({ authorization: `Bearer ${token}`, secret: SECRET, body, onReviewFixActivity });
    expect(first.status).toBe(200);
    expect(first.body.outcome).toBe("accepted");
    const gaps = reviewFixEvidence.getReviewFixActivityGaps(attemptId, "pipeline-steps");
    expect(gaps.tailComplete).toBe(true);
    expect(gaps.ranges).toEqual([]);

    const second = await runnerCallback.handleRunnerActivity({ authorization: `Bearer ${token}`, secret: SECRET, body, onReviewFixActivity });
    expect(second.status).toBe(200);
    expect(second.body.outcome).toBe("duplicate");
  });
});

describe("handleRunnerResult — attribution persistence (AII-971)", () => {
  const PLANTED = "sk-SYNTHETICSECRET123456";
  const stage = (n: string) => ({
    sel: { agent: "codex", provider: "openai", model: `m-${n}`, accountProfileId: `p-${n}`, invocationTimeoutMs: 60_000 },
    src: { agent: "project", provider: "project", model: "project", accountProfileId: "project", invocationTimeoutMs: "job-deadline" },
    prof: { id: `p-${n}`, identity: "acct", revision: 2, agent: "codex", provider: "openai", authMode: "openai-api-key" },
  });

  function storeSnapshot(dispatchId: string, snapshotId = "snap-1") {
    const s = { planning: stage("planning"), implementation: stage("implementation"), review: stage("review") };
    const pick = (k: "sel" | "src" | "prof") => ({ planning: s.planning[k], implementation: s.implementation[k], review: s.review[k] });
    dedup.getDb().prepare(
      `INSERT INTO run_agent_config_snapshots
         (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
       VALUES (?, ?, 'ENG', ?, ?, ?, 1)`,
    ).run(
      snapshotId,
      dispatchId,
      JSON.stringify({ stages: pick("sel"), profiles: pick("prof") }),
      JSON.stringify(pick("src")),
      JSON.stringify({
        orchestratorDefault: { configRevisionId: "r1", revision: 1 },
        project: { configRevisionId: "r2", revision: 1 },
      }),
    );
  }

  const claim = (over: Record<string, unknown> = {}) => ({
    version: 1,
    invocationId: "inv-1",
    stage: "implementation",
    snapshotId: "snap-1",
    agent: "codex",
    provider: "openai",
    model: "m-implementation",
    profileId: "p-implementation",
    authMode: "openai-api-key",
    limit: null,
    outcome: "success",
    usage: { availability: "complete", tokensIn: 100, tokensOut: 10, costUsd: 0.5, costStatus: "reported" },
    ...over,
  });

  async function deliver(attribution: unknown, opts: { snapshot?: boolean; extra?: Record<string, unknown>; dispatchId?: string } = {}) {
    const dispatchId = opts.dispatchId ?? "disp-attr";
    const { token } = runnerTokens.mintRunToken({
      issueId: "i", mappingTeamKey: "ENG", phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET, dispatchId,
    });
    if (!log.findLogIdByDispatchId(dispatchId)) {
      log.appendLog(makeAppendLogEntry({ issueId: "i", repo: "o/r", dispatchId }));
    }
    if (opts.snapshot !== false && !dedup.getDb().prepare("SELECT 1 FROM run_agent_config_snapshots WHERE dispatch_id = ?").get(dispatchId)) {
      storeSnapshot(dispatchId, `snap-${dispatchId}`);
    }
    // The claim names the dispatch's own snapshot unless a test deliberately points it elsewhere.
    if (attribution && typeof attribution === "object" && (attribution as { snapshotId?: string }).snapshotId === "snap-1") {
      attribution = { ...(attribution as object), snapshotId: `snap-${dispatchId}` };
    }
    const extra = { ...(opts.extra ?? {}) };
    if (Array.isArray(extra.invocations)) {
      extra.invocations = extra.invocations.map((r: { attribution: { snapshotId?: string } }) =>
        r.attribution?.snapshotId === "snap-1" ? { ...r, attribution: { ...r.attribution, snapshotId: `snap-${dispatchId}` } } : r);
    }
    return runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "implementation", outcome: "success", comments: [], prUrl: "https://github.com/o/r/pull/1", attribution: attribution as never, ...extra },
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider()),
    });
  }

  it.each(["success", "failure"] as const)("runner call and callback share %s job, PR and usage intake", async outcome => {
    const accounting = await import("../agent-usage.js");
    const config = await import("../config.js");
    config.initMappingsTable();
    config.upsertMapping("ENG", makeMapping());
    (await import("../pr-links.js")).listLinksByOutcome("open");
    const rows = [];
    for (const transport of ["callback", "call"] as const) {
      const dispatchId = `parity-${transport}`;
      const pr = transport === "call" ? 102 : 101;
      const { token } = runnerTokens.mintRunToken({ dispatchId, issueId: "i", mappingTeamKey: "ENG", phase: "implementation", ttlSeconds: 3600, secret: SECRET });
      dispatchAdmission.acquire({ dispatchId, mappingKey: "ENG", scope: { kind: "issue", issueScope: "ENG", issueId: "i" }, kind: "implementation", backend: "local-docker", lifecycleOwner: { kind: "restate", attemptId: dispatchId }, cap: 2 });
      log.appendLog(makeAppendLogEntry({ issueId: "i", teamKey: "ENG", repo: "o/r", dispatchId, phase: "implementation", status: "running" }));
      storeSnapshot(dispatchId, `snap-${dispatchId}`);
      const body = { phase: "implementation" as const, outcome, comments: [{ body: "result" }], prUrl: `https://github.com/o/r/pull/${pr}`,
        invocations: [{ attribution: claim({ invocationId: `${dispatchId}-inv`, snapshotId: `snap-${dispatchId}` }) }], pushedCommits: ["a".repeat(40)] };
      const provider = new FakeProvider({ recordCalls: true });
      const resolveProvider = makeResolve(provider);
      if (transport === "callback") {
        expect((await runnerCallback.handleRunnerResult({ authorization: `Bearer ${token}`, secret: SECRET, body: body as never, resolveProvider,
          checkImplementationAdmissionTermination: async (_id, usage) => { accounting.recordUsage(dispatchId, usage!); return { status: "accepted" }; } })).status).toBe(200);
      } else {
        const identity = { dispatchId, issueId: "i", teamKey: "ENG", phase: "implementation" as const };
        expect((await runnerCallback.acceptRunnerCallResult({ body: body as never, resolveProvider }, identity)).status).toBe(200);
        accounting.recordUsage(dispatchId, accounting.toRecordedUsage(body));
        const effects = provider.recordedCalls().length;
        expect((await runnerCallback.acceptRunnerCallResult({ body: body as never, resolveProvider }, identity)).status).toBe(200);
        expect(provider.recordedCalls()).toHaveLength(effects);
      }
      const job = log.getJobByDispatchId(dispatchId)!;
      expect(job.prUrl).toBe(body.prUrl);
      const link = dedup.getDb().prepare("SELECT role, source, outcome FROM pull_request_link WHERE repository = 'o/r' AND number = ?").get(pr);
      const usage = dedup.getDb().prepare("SELECT usage_json FROM model_invocation_attribution WHERE dispatch_id = ?").all(dispatchId);
      rows.push({ status: job.status, conclusion: job.conclusion, link, usage });
      dispatchAdmission.releaseByDispatchId(dispatchId, "finalized");
    }
    expect(rows[1]).toEqual(rows[0]);
    expect(rows[0].link).toMatchObject({ role: "implementation", source: "result" });
    expect(rows[0].usage).toHaveLength(1);
  });

  async function managedResult() {
    const attemptId = "attempt-managed-attr";
    const token = preparedResultToken(attemptId);
    storeSnapshot(attemptId, "snap-managed-attr");
    const store = new reviewFixAttemptStore.SqliteReviewFixAttemptStore();
    await store.bindExecution(attemptId, { githubRunId: 555, githubRunAttempt: 1 }, Date.now());
    const marker = makeReviewFixResult({ attemptId, repository: "acme/widgets", deadlineAt: DEADLINE_AT });
    const fake = new FakeProvider({ recordCalls: true });
    const forwarded: unknown[] = [];
    const deliver = (attribution: unknown = claim({ snapshotId: "snap-managed-attr", usage: {
      availability: "complete", tokensIn: 100, tokensOut: 10, costUsd: null, costStatus: "unavailable",
    } }), result = marker, bearer = token, extra: Record<string, unknown> = {}) => runnerCallback.handleRunnerResult({
      authorization: `Bearer ${bearer}`, secret: SECRET,
      body: { phase: "gap-analysis", outcome: "success", comments: [], reviewFix: result, attribution: attribution as never, ...extra },
      resolveProvider: makeResolve(fake),
      onReviewFixResult: ({ usage, ...value }) => { forwarded.push(usage); return store.recordResult(value.attemptId, value, Date.now()); },
    });
    return { attemptId, store, marker, deliver, fake, forwarded };
  }

  it("forwards managed usage on accepted and duplicate results without callback accounting writes", async () => {
    const c = await managedResult();
    const consume = vi.spyOn(runnerTokens, "verifyAndConsumeRunToken");
    expect(await c.deliver()).toMatchObject({ status: 200, body: { outcome: "stored" } });
    expect(await c.deliver()).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
    expect(c.forwarded).toHaveLength(2);
    expect(c.forwarded[0]).toMatchObject({ attribution: { invocationId: "inv-1" } });
    expect(rows()).toHaveLength(0);
    expect(consume).not.toHaveBeenCalled();
    expect(c.fake.recordedCalls()).toEqual([]);
  });

  it.each([
    ["another snapshot", {snapshotId: "another-snapshot"}],
    ["another profile", {profileId: "another-profile"}],
    ["another model", {model: "another-model"}],
    ["another provider", {provider: "anthropic"}],
    ["malformed", {version: 99}],
  ])("keeps managed terminal delivery but drops attribution claiming %s", async (_label, overrides) => {
    const c = await managedResult();
    expect(await c.deliver(claim({snapshotId: "snap-managed-attr", ...overrides}))).toMatchObject({status: 200, body: {outcome: "stored"}});
    expect(rows()).toHaveLength(0);
  });

  it("keeps a managed result without diagnostic attribution", async () => {
    const c = await managedResult();
    expect(await c.deliver(null)).toMatchObject({status: 200, body: {outcome: "stored"}});
    expect(rows()).toHaveLength(0);
  });

  it("keeps managed delivery when its frozen snapshot is unavailable", async () => {
    const c = await managedResult();
    dedup.getDb().prepare("DELETE FROM run_agent_config_snapshots WHERE dispatch_id = ?").run(c.attemptId);
    expect(await c.deliver()).toMatchObject({status: 200, body: {outcome: "stored"}});
    expect(rows()).toHaveLength(0);
  });

  it("does not retain managed attribution from forged scope or wrong-token callbacks", async () => {
    const c = await managedResult();
    expect((await c.deliver(claim(), {...c.marker, repository: "other/repo"})).status).toBe(410);
    expect((await c.deliver(claim(), c.marker, "invalid-token")).status).toBe(401);
    expect(rows()).toHaveLength(0);
  });

  it("cannot repair attribution after a result conflict or released-owner stale result", async () => {
    const c = await managedResult();
    await c.deliver();
    dedup.getDb().prepare("DELETE FROM model_invocation_attribution").run();
    expect((await c.deliver(claim(), {...c.marker, outputCommit: "b".repeat(40)})).status).toBe(409);
    expect(await c.deliver()).toMatchObject({status: 200, body: {outcome: "duplicate"}});
    expect(rows()).toHaveLength(0);
    await c.store.releaseOwner(c.attemptId, "finalized");
    // This store-only seam has no transport idempotency cache: authentication
    // succeeds after release, then the store rejects the stale result.
    expect(await c.deliver()).toMatchObject({ status: 410, body: { outcome: "stale" } });
    expect(rows()).toHaveLength(0);
  });

  const rows = () => dedup.getDb().prepare("SELECT * FROM model_invocation_attribution").all() as Array<Record<string, string | number | null>>;

  it("persists identity from the stored snapshot and reads it back on the job", async () => {
    const res = await deliver(claim());
    expect(res.status).toBe(200);
    const [row] = rows();
    expect(rows()).toHaveLength(1);
    expect(row).toMatchObject({ stage: "implementation", profile_id: "p-implementation", profile_revision: 2, agent: "codex", provider: "openai", model: "m-implementation", auth_mode: "openai-api-key", snapshot_id: "snap-disp-attr", status: "succeeded" });
    const job = log.getJobByDispatchId("disp-attr")!;
    expect(job.attribution).toMatchObject({ invocationId: "inv-1", usage: { availability: "complete", tokensIn: 100, tokensOut: 10, costUsd: 0.5 } });
  });

  it("does not store a clean claim from another snapshot", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const res = await deliver(claim({ snapshotId: "other-snap" }));
    expect(res.status).toBe(200);
    expect(rows()).toHaveLength(0);
    const job = log.getJobByDispatchId("disp-attr")!;
    expect(job.attribution).toBeNull();
    expect(job.status).toBe("completed");
    expect(warn.mock.calls.join(" ")).toContain("not matching the dispatch snapshot");
    expect(warn.mock.calls.join(" ")).not.toContain("invalid attribution");
  });

  it("does not store a secret-shaped claim from another snapshot", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const res = await deliver(claim({ snapshotId: "other-snap", model: PLANTED }));
    expect(res.status).toBe(200);
    expect(rows()).toHaveLength(0);
    expect(log.getJobByDispatchId("disp-attr")!.attribution).toBeNull();
    expect(warn.mock.calls.join(" ")).not.toContain(PLANTED);
  });

  it("stores the snapshot identity, not a disagreeing claim", async () => {
    await deliver(claim({ model: "claimed-other-model", provider: "anthropic", agent: "claude" }));
    expect(rows()[0]).toMatchObject({ model: "m-implementation", provider: "openai", agent: "codex" });
    expect(JSON.parse(rows()[0].usage_json as string).attribution).toBe("mismatch");
  });

  it("keeps partial and unavailable usage as null, never zero or derived cost", async () => {
    await deliver(claim({ invocationId: "inv-partial", usage: { availability: "partial", tokensIn: 5, tokensOut: null, costUsd: null, costStatus: "unavailable" } }), { dispatchId: "d-partial" });
    await deliver(claim({ invocationId: "inv-none", usage: { availability: "unavailable", tokensIn: null, tokensOut: null, costUsd: null, costStatus: "unavailable" } }), { dispatchId: "d-none" });
    expect(log.getJobByDispatchId("d-partial")!.attribution!.usage).toEqual({ availability: "partial", tokensIn: 5, tokensOut: null, costUsd: null, costStatus: "unavailable" });
    expect(log.getJobByDispatchId("d-none")!.attribution!.usage).toEqual({ availability: "unavailable", tokensIn: null, tokensOut: null, costUsd: null, costStatus: "unavailable" });
  });

  it("records a timeout as timed_out with the actual limit, and no invented turns", async () => {
    await deliver(claim({ outcome: "error", limit: { kind: "timeout_ms", value: 60000 }, usage: null }), { extra: { outcome: "failure", failureCode: "INVOCATION_TIMEOUT", prUrl: undefined } });
    expect(rows()[0].status).toBe("timed_out");
    expect(log.getJobByDispatchId("disp-attr")!.attribution).toMatchObject({ outcome: "error", limit: { kind: "timeout_ms", value: 60000 }, usage: { availability: "unavailable", tokensIn: null, tokensOut: null, costUsd: null, costStatus: "unavailable" } });
    expect(rows()[0].usage_json as string).not.toContain("numTurns");
  });

  it("does not double-count a repeated invocation id", async () => {
    await deliver(claim());
    await deliver(claim(), { dispatchId: "disp-2" });
    expect(rows()).toHaveLength(1);
  });

  describe("job accounting lists (AII-1562)", () => {
    const SHA_A = "a".repeat(40);
    const SHA_B = "b".repeat(40);
    const record = (id: string, stageName: string, over: Record<string, unknown> = {}, rec: Record<string, unknown> = {}) => ({
      attribution: claim({ invocationId: id, stage: stageName, ...over }),
      cacheReadTokens: 7,
      cacheCreationTokens: 3,
      attempts: 1,
      ...rec,
    });
    const threePass = () => [
      record("impl-1", "implementation"),
      record("review-1", "review"),
      record("impl-2", "implementation", {}, { attempts: 2 }),
      record("review-2", "review"),
      record("impl-3", "implementation"),
    ];
    const usageOf = (id: string) => JSON.parse(rows().find((r) => r.invocation_id === id)!.usage_json as string);

    it("stores every invocation with cache tokens and attempts, and keeps the legacy read on the implement row", async () => {
      const res = await deliver(claim({ invocationId: "impl-3" }), { extra: { invocations: threePass(), pushedCommits: [SHA_A, SHA_B] } });
      expect(res.status).toBe(200);
      expect(rows().map((r) => r.invocation_id)).toEqual(["impl-1", "review-1", "impl-2", "review-2", "impl-3"]);
      expect(usageOf("impl-2")).toMatchObject({ cacheReadTokens: 7, cacheCreationTokens: 3, attempts: 2 });
      expect(usageOf("impl-1")).toMatchObject({ cacheReadTokens: 7, cacheCreationTokens: 3, attempts: 1 });
      expect(log.getJobByDispatchId("disp-attr")!.attribution).toMatchObject({ invocationId: "impl-3", stage: "implementation" });
    });

    it("stores nothing twice when the same body is delivered again", async () => {
      const extra = { invocations: threePass(), pushedCommits: [SHA_A, SHA_B] };
      await deliver(claim({ invocationId: "impl-3" }), { extra });
      dedup.getDb().prepare("DELETE FROM runner_tokens").run();
      await deliver(claim({ invocationId: "impl-3" }), { extra });
      expect(rows()).toHaveLength(5);
      expect(log.getPushedCommits("disp-attr")).toEqual([SHA_A, SHA_B]);
    });

    it("stores an invocation without usage as unavailable with null cost, never zero", async () => {
      await deliver(undefined, { extra: { invocations: [record("no-usage", "review", { usage: null, outcome: "error" }, { cacheReadTokens: null, cacheCreationTokens: null })] } });
      expect(usageOf("no-usage")).toMatchObject({ availability: "unavailable", tokensIn: null, tokensOut: null, costUsd: null, costStatus: "unavailable" });
    });

    it("keeps pushed SHAs in order, an empty list as empty, and an absent field as unknown", async () => {
      await deliver(undefined, { dispatchId: "d-two", extra: { pushedCommits: [SHA_B, SHA_A] } });
      await deliver(undefined, { dispatchId: "d-none", extra: { pushedCommits: [] } });
      await deliver(undefined, { dispatchId: "d-old" });
      expect(log.getPushedCommits("d-two")).toEqual([SHA_B, SHA_A]);
      expect(log.getPushedCommits("d-none")).toEqual([]);
      expect(log.getPushedCommits("d-old")).toBeNull();
    });

    it("drops malformed and snapshot-mismatched entries by count without failing the callback", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const res = await deliver(undefined, {
        extra: {
          invocations: [
            record("ok-1", "implementation"),
            { attribution: { ...claim(), apiKey: PLANTED }, cacheReadTokens: 0, cacheCreationTokens: 0, attempts: 1 },
            record("bad-attempts", "implementation", {}, { attempts: 0 }),
            record("other-snap", "implementation", { snapshotId: "other-snap" }),
          ],
          pushedCommits: ["not-a-sha"],
        },
      });
      expect(res.status).toBe(200);
      expect(rows().map((r) => r.invocation_id)).toEqual(["ok-1"]);
      expect(log.getPushedCommits("disp-attr")).toBeNull();
      expect(warn.mock.calls.join(" ")).not.toContain(PLANTED);
    });

    describe("invocations_complete (AII-1566)", () => {
      const complete = (id = "disp-attr") =>
        (dedup.getDb().prepare("SELECT invocations_complete AS c FROM dispatch_job_report WHERE dispatch_id = ?").get(id) as { c: number } | undefined)?.c ?? 0;

      it("is set when the whole list was stored", async () => {
        await deliver(claim({ invocationId: "impl-3" }), { extra: { invocations: threePass() } });
        expect(complete()).toBe(1);
        // Still set after a repeated delivery.
        dedup.getDb().prepare("DELETE FROM runner_tokens").run();
        await deliver(claim({ invocationId: "impl-3" }), { extra: { invocations: threePass() } });
        expect(complete()).toBe(1);
      });

      it("stays unset without an invocations list, with a legacy attribution alone, or with pushedCommits alone", async () => {
        await deliver(claim());
        await deliver(undefined, { dispatchId: "d-sha", extra: { pushedCommits: [SHA_A] } });
        expect(complete()).toBe(0);
        expect(complete("d-sha")).toBe(0);
        expect(log.getPushedCommits("d-sha")).toEqual([SHA_A]);
      });

      it("stays unset when an entry was dropped as malformed", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        await deliver(undefined, { extra: { invocations: [record("ok-1", "implementation"), record("bad", "implementation", {}, { attempts: 0 })] } });
        expect(complete()).toBe(0);
      });

      it("stays unset when an entry did not match the snapshot", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        await deliver(undefined, { extra: { invocations: [record("ok-1", "implementation"), record("other", "implementation", { snapshotId: "other-snap" })] } });
        expect(complete()).toBe(0);
      });

      it("stays unset when the runner reports it dropped records, and is set for a whole list without the key", async () => {
        await deliver(undefined, { extra: { invocations: [record("ok-1", "implementation")], invocationsDropped: 3 } });
        expect(complete()).toBe(0);
        await deliver(undefined, { dispatchId: "d-whole", extra: { invocations: [record("ok-2", "implementation")] } });
        expect(complete("d-whole")).toBe(1);
      });

      it("stays unset when the list is past the cap", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const many = Array.from({ length: 201 }, (_, i) => record(`inv-${i}`, "implementation"));
        await deliver(undefined, { extra: { invocations: many } });
        expect(complete()).toBe(0);
      });
    });

    it("stores a body with only the legacy attribution as one row", async () => {
      await deliver(claim());
      expect(rows()).toHaveLength(1);
      expect(usageOf("inv-1")).toMatchObject({ cacheReadTokens: null, cacheCreationTokens: null, attempts: 1 });
    });
  });

  it("stores legacy implementation calls with placeholder configuration", async () => {
    const res = await deliver(claim(), { snapshot: false });
    expect(res.status).toBe(200);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ profile_id: "unconfigured", auth_mode: "unknown",
      snapshot_id: null, config_revision_id: null });
    expect(log.getJobByDispatchId("disp-attr")!.attribution).toBeNull();
  });

  it("still completes the terminal callback when persistence throws, without echoing payload", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    dedup.getDb().exec("CREATE TRIGGER boom BEFORE INSERT ON model_invocation_attribution BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const res = await deliver(claim({ model: "m-implementation" }));
    expect(res.status).toBe(200);
    expect(warn.mock.calls.map((c) => c.join(" ")).join("\n")).toContain("Could not persist 1 attribution record");
  });

  it("never persists sentinel credentials", async () => {
    await deliver(claim({ invocationId: PLANTED, profileId: PLANTED }));
    await deliver(claim({ apiKey: PLANTED }), { dispatchId: "d2" });
    expect(JSON.stringify(rows())).not.toContain(PLANTED);
    expect(rows()).toHaveLength(0);
  });
});

// AII-1557: a Restate-owned implementation attempt gets one `report` per outcome branch, and the callback never releases the reservation.
describe("handleRunnerResult — implementation report hook (AII-1557)", () => {
  type Branch = { name: string; body: Record<string, unknown>; setup?: () => void };
  const branches: Branch[] = [
    { name: "operator cancel", body: { outcome: "failure", failureCode: "OPERATOR_CANCELLED" } },
    { name: "other failure", body: { outcome: "failure", failureCode: "REVIEW_UNAPPROVED", failureReason: "no", prUrl: "https://github.com/o/r/pull/5" } },
    { name: "no work", body: { outcome: "success", noWork: true } },
    { name: "success", body: { outcome: "success", prUrl: "https://github.com/o/r/pull/6" } },
  ];

  async function run(owner: "restate" | "legacy", body: Record<string, unknown>, hookThrows = false) {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      issueId: "i",
      mappingTeamKey: "ENG",
      phase: "implementation",
      ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS,
      secret: SECRET,
    });
    const admitted = dispatchAdmission.acquire({
      dispatchId,
      mappingKey: "ENG",
      scope: { kind: "issue", issueScope: "ENG", issueId: "i" },
      kind: "implementation",
      backend: "github-actions",
      lifecycleOwner: owner === "restate" ? { kind: "restate", attemptId: dispatchId } : { kind: "legacy" },
      cap: 1,
    });
    expect(admitted.ok).toBe(true);
    log.appendLog({ issueId: "i", issueIdentifier: "ENG-1", issueTitle: "Implement it", teamKey: "ENG", repo: "o/r", dispatchId, executionMode: "github-actions" });
    const report = vi.fn(async () => {
      if (hookThrows) throw new Error("ingress down");
      return { status: "accepted" as const };
    });
    const legacy = vi.fn(async () => {});
    const hook = createImplementationAdmissionTerminationHook({ ingress: { report }, legacy, readAdmission: (id) => dispatchAdmission.read(id) });
    const res = await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`,
      body: { phase: "implementation", comments: [], ...body } as never,
      secret: SECRET,
      resolveProvider: makeResolve(new FakeProvider({ recordCalls: true })),
      checkImplementationAdmissionTermination: hook,
    });
    return { res, report, legacy, dispatchId };
  }

  it.each(branches)("sends report once and keeps the reservation held: $name", async ({ body }) => {
    const { res, report, legacy, dispatchId } = await run("restate", body);
    expect(res.status).toBe(200);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(dispatchId, { usage: expect.any(Object) }, { idempotencyKey: dispatchId });
    expect(legacy).not.toHaveBeenCalled();
    expect(dispatchAdmission.read(dispatchId)?.releasedAt).toBeNull();
  });

  it.each(branches)("sends no report for a legacy attempt: $name", async ({ body }) => {
    const { res, report, dispatchId } = await run("legacy", body);
    expect(res.status).toBe(200);
    expect(report).not.toHaveBeenCalled();
    expect(dispatchAdmission.read(dispatchId)?.releasedAt).toBeNull();
  });

  it("returns a retryable failure when the hook throws", async () => {
    const throwing = await run("restate", { outcome: "success", prUrl: "https://github.com/o/r/pull/7" }, true);
    expect(throwing.res.status).toBe(503);
  });
});

describe("owned result accounting boundary", () => {
  it.each(["planning", "implementation", "review-fix", "kg-refresh"] as const)(
    "%s forwards usage without consuming a token or writing accounting",
    async (kind) => {
      const dispatchId = "boundary-attempt";
      const phase = kind === "review-fix" ? "implementation" : kind;
      let token: string;
      let reviewFix: ReturnType<typeof makeReviewFixResult> | undefined;
      if (kind === "review-fix") {
        token = preparedResultToken(dispatchId);
        reviewFix = makeReviewFixResult({ attemptId: dispatchId, repository: "acme/widgets", deadlineAt: DEADLINE_AT });
      } else {
        token = runnerTokens.mintRunToken({
          dispatchId, phase, issueId: "i", mappingTeamKey: "ENG", ttlSeconds: 3600, secret: SECRET,
        }).token;
        dispatchAdmission.acquire({
          dispatchId, mappingKey: "ENG", scope: { kind: "issue", issueScope: "ENG", issueId: "i" },
          kind: phase, backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: dispatchId }, cap: 1,
        });
      }
      log.appendLog({ issueId: "i", repo: "o/r", dispatchId, phase });
      const accounting = await import("../agent-usage.js");
      const record = vi.spyOn(accounting, "recordUsage");
      const consume = vi.spyOn(runnerTokens, "verifyAndConsumeRunToken");
      const report = vi.fn(async () => ({ status: "accepted" as const }));
      const review = vi.fn(async (result: ReviewFixResultMetadataV1): Promise<ResultIntakeOutcome> => ({ status: "stored", result }));
      const result = await runnerCallback.handleRunnerResult({
        authorization: `Bearer ${token}`, secret: SECRET,
        body: { phase, outcome: "success", comments: [], prUrl: "https://github.com/o/r/pull/1", reviewFix, invocations: [] },
        resolveProvider: makeResolve(new FakeProvider()),
        checkPlanningAdmissionTermination: report,
        checkImplementationAdmissionTermination: report,
        onReviewFixResult: review,
        kgRefreshClient: { report } as never,
      });
      expect(result.status).toBe(200);
      expect(record).not.toHaveBeenCalled();
      expect(consume).not.toHaveBeenCalled();
      if (kind === "review-fix") expect(review).toHaveBeenCalledWith(expect.objectContaining({ usage: expect.objectContaining({ listWhole: true }) }), { idempotencyKey: "boundary-attempt" });
      else expect(report).toHaveBeenCalledTimes(1);
    },
  );

  it("persists owned no_work before tracker completion and retains admission", async () => {
    const dispatchId = "owned-no-work";
    const { token } = runnerTokens.mintRunToken({ dispatchId, phase: "implementation", issueId: "i", mappingTeamKey: "ENG", ttlSeconds: 3600, secret: SECRET });
    dispatchAdmission.acquire({ dispatchId, mappingKey: "ENG", scope: { kind: "issue", issueScope: "ENG", issueId: "i" }, kind: "implementation", backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: dispatchId }, cap: 1 });
    log.appendLog({ issueId: "i", repo: "o/r", dispatchId, phase: "implementation", status: "running" });
    const provider = new FakeProvider();
    const admission = dispatchAdmission.read(dispatchId);
    let rowAtMerge: ReturnType<typeof log.getJobByDispatchId>;
    let admissionAtMerge: ReturnType<typeof dispatchAdmission.read>;
    const merged = vi.spyOn(provider, "markMerged").mockImplementation(async () => {
      rowAtMerge = log.getJobByDispatchId(dispatchId);
      admissionAtMerge = dispatchAdmission.read(dispatchId);
    });
    const result = await runnerCallback.handleRunnerResult({ authorization: `Bearer ${token}`, secret: SECRET,
      body: { phase: "implementation", outcome: "success", noWork: true, comments: [] },
      resolveProvider: makeResolve(provider), checkImplementationAdmissionTermination: vi.fn(async () => ({ status: "accepted" as const })),
    });
    expect(result.status).toBe(200);
    expect(merged).toHaveBeenCalledOnce();
    expect(rowAtMerge!).toMatchObject({ status: "completed", conclusion: "no_work" });
    expect(admissionAtMerge!).toEqual(admission);
    expect(log.getJobByDispatchId(dispatchId)).toMatchObject({ status: "completed", conclusion: "no_work" });
    expect(dispatchAdmission.read(dispatchId)).toEqual(admission);
  });

  it.each(["success", "failure"] as const)("does not repeat implementation %s lifecycle work before workflow closure", async (outcome) => {
    const dispatchId = "implementation-replay";
    const { token } = runnerTokens.mintRunToken({
      dispatchId, phase: "implementation", issueId: "i", mappingTeamKey: "ENG", ttlSeconds: 3600, secret: SECRET,
    });
    dispatchAdmission.acquire({
      dispatchId, mappingKey: "ENG", scope: { kind: "issue", issueScope: "ENG", issueId: "i" },
      kind: "implementation", backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: dispatchId }, cap: 1,
    });
    log.appendLog({ issueId: "i", repo: "o/r", dispatchId, phase: "implementation", status: "running" });
    const provider = new FakeProvider({ recordCalls: true });
    const report = vi.fn()
      .mockRejectedValueOnce(new Error("Restate unavailable"))
      .mockResolvedValue({ status: "accepted" });
    const input: Parameters<typeof runnerCallback.handleRunnerResult>[0] = {
      authorization: `Bearer ${token}`, secret: SECRET,
      body: { phase: "implementation", outcome, noWork: outcome === "success", comments: [{ body: "result" }], prUrl: "https://github.com/o/r/pull/1" },
      resolveProvider: makeResolve(provider), checkImplementationAdmissionTermination: report,
    };
    expect((await runnerCallback.handleRunnerResult(input)).status).toBe(503);
    expect(log.getJobByDispatchId(dispatchId)).toMatchObject(outcome === "success"
      ? { status: "completed", conclusion: "no_work" } : { status: "running" });
    const effects = provider.recordedCalls().length;
    expect(effects).toBeGreaterThan(0);
    expect((await runnerCallback.handleRunnerResult(input)).status).toBe(200);
    expect((await runnerCallback.handleRunnerResult(input)).status).toBe(200);
    expect(provider.recordedCalls()).toHaveLength(effects);
    expect(report).toHaveBeenCalledTimes(3);
  });

  it("keeps legacy consumption and direct accounting", async () => {
    const { token, dispatchId } = runnerTokens.mintRunToken({
      phase: "planning", issueId: "i", mappingTeamKey: "ENG", ttlSeconds: 3600, secret: SECRET,
    });
    log.appendLog({ issueId: "i", repo: "o/r", dispatchId, phase: "planning" });
    const record = vi.spyOn(await import("../agent-usage.js"), "recordUsage");
    const consume = vi.spyOn(runnerTokens, "verifyAndConsumeRunToken");
    expect((await runnerCallback.handleRunnerResult({
      authorization: `Bearer ${token}`, secret: SECRET,
      body: { phase: "planning", outcome: "success", comments: [], invocations: [] },
      resolveProvider: makeResolve(new FakeProvider()),
    })).status).toBe(200);
    expect(consume).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith(dispatchId, expect.objectContaining({ listWhole: true }));
    expect(runnerTokens.verifyRunToken(token, SECRET, "result", { consume: false }).ok).toBe(false);
  });
});

it.each(["success", "failure", "skipped"] as const)("review-only %s preserves findings and approval and finishes dispatch", async (outcome) => {
  const { token, dispatchId } = runnerTokens.mintRunToken({ issueId: "i", mappingTeamKey: "ENG", phase: "gap-analysis",
    ttlSeconds: runnerTokens.IMPLEMENTATION_TTL_SECONDS, secret: SECRET });
  const id = log.appendLog(makeAppendLogEntry({ issueId: "i", issueIdentifier: "ENG-7", repo: "org/repo", dispatchId, phase: "gap-analysis" }));
  log.updateJobPrUrl(id, "https://github.com/org/repo/pull/12");
  const findings = ["fixed", "invalid", "follow-up"].map(disposition => ({ source: "ai-implement-internal" as const,
    severity: "blocking" as const, body: disposition }));
  for (const finding of findings) reviewStore.recordInternalReviewFinding({ ...finding, repo: "org/repo", prNumber: 12 }, "prior");
  const before = reviewStore.listOpenReviewFindings("org/repo", 12);
  const submit = vi.fn();
  const provider = new FakeProvider({ recordCalls: true });
  const res = await runnerCallback.handleRunnerResult({ authorization: `Bearer ${token}`, secret: SECRET,
    resolveProvider: makeResolve(provider), submitLateExternalReview: submit,
    body: { phase: "gap-analysis", outcome: outcome === "skipped" ? "success" : outcome, reviewOnly: true, comments: [],
      ...(outcome === "skipped" ? { rollupReview: { headSha: "a".repeat(40), verdictUrl: "", skipReason: "PR head moved" } } : {}),
      internalFindings: [...findings, { source: "ai-implement-internal", severity: "blocking", body: "new" }],
      findingDispositions: findings.map((f, i) => ({ findingKey: reviewStore.stableReviewFindingKey(f),
        disposition: (["fixed", "invalid", "follow-up"] as const)[i], reason: "test" })),
      externalReviewPending: { headSha: "a".repeat(40) } },
  });
  expect(res.status).toBe(200);
  expect(reviewStore.listOpenReviewFindings("org/repo", 12)).toEqual(before);
  expect(log.getJobByDispatchId(dispatchId)).toMatchObject({ status: outcome !== "failure" ? "completed" : "failed", approved: false, conclusion: "rollup_review" });
  expect(submit).not.toHaveBeenCalled();
  expect(provider.recordedCalls()).toHaveLength(0);
});

describe("roll-up review follow-up children", () => {
  async function setup() {
    const config = await import("../config.js");
    config.upsertMapping("ENG", makeMapping({ owner: "org", repo: "repo" }));
    const provider = new FakeProvider({ initialIssues: [makeIssue({ id: "i", identifier: "ENG-7", scopeKey: "ENG" })], recordCalls: true });
    const children: import("../providers/types.js").TrackerIssueRecord[] = [];
    const listing = vi.fn(async () => ({ issues: children, pageInfo: { hasNextPage: false, endCursor: null } }));
    Object.assign(provider, { listIssuesPage: listing });
    const actual = provider.createChildIssue.bind(provider);
    const create = vi.spyOn(provider, "createChildIssue").mockImplementation(async (parent, scope, content) => {
      const child = await actual(parent, scope, content);
      children.push({ ...child, title: content.title, description: content.body, parent: { identifier: "ENG-7" },
        state: { name: "Ready", type: "unstarted" }, labels: { nodes: [] }, project: null,
        comments: { nodes: [] }, relations: { nodes: [] } });
      return child;
    });
    hoisted.getPullRequestState.mockResolvedValue({ merged: false, state: "open", headRef: "ai-implement/feature/eng-7" });
    const gh = await import("../github.js");
    vi.spyOn(gh, "listPrComments").mockResolvedValue([{ id: 99, body: "<!-- ai-implement rollup-review -->\nVerdict with minor nit" }]);
    const update = vi.spyOn(gh, "updatePrComment").mockResolvedValue();
    const submit = vi.fn();
    const findings: import("../pipeline/review-ledger.js").ReviewLedgerFinding[] = [
      { source: "ai-implement-internal", severity: "blocking", path: "one.ts", line: 7, body: "When the request times out, work is lost." },
      { source: "ai-implement-internal", severity: "blocking", path: "two.ts", line: 9, body: "When retried, work is duplicated." },
      { source: "ai-implement-internal", severity: "minor", body: "minor nit" },
    ];
    async function prepare(head: string, internalFindings = findings, outcome: "success" | "failure" = "success",
      failedReviewers = outcome === "failure" ? ["code-review", "integration-review"] : [],
      incompleteReviews?: Array<{ reviewerId: string; failure?: { category: import("../pipeline/failure-classification.js").FailureCategory; code: string } }>, skipReason?: string) {
      const { token, dispatchId } = runnerTokens.mintRunToken({ issueId: "i", mappingTeamKey: "ENG", phase: "gap-analysis", ttlSeconds: 3600, secret: SECRET });
      const id = log.appendLog(makeAppendLogEntry({ issueId: "i", issueIdentifier: "ENG-7", repo: "org/repo", dispatchId, phase: "gap-analysis" }));
      log.updateJobPrUrl(id, "https://github.com/org/repo/pull/12");
      const deliver = () => runnerCallback.handleRunnerResult({ authorization: `Bearer ${token}`, secret: SECRET,
        resolveProvider: makeResolve(provider), submitLateExternalReview: submit,
        checkImplementationAdmissionTermination: async () => ({ status: "accepted" }),
        watchdogConfig: { githubAppId: "1", githubAppPrivateKey: "key", notifyType: "slack", notifyWebhookUrl: null },
        body: { phase: "gap-analysis", outcome, reviewOnly: true, comments: [], internalFindings,
          rollupReview: { headSha: head.repeat(40), verdictUrl: "https://github.com/org/repo/pull/12#issuecomment-99", failedReviewers, incompleteReviews, skipReason } } });
      return { deliver, dispatchId };
    }
    async function run(head: string, internalFindings = findings) {
      const { deliver, dispatchId } = await prepare(head, internalFindings);
      const result = await deliver();
      expect(result.status).toBe(200);
      expect(log.getJobByDispatchId(dispatchId)?.approved).toBe(false);
      expect(reviewStore.listOpenReviewFindings("org/repo", 12)).toEqual([]);
      expect(submit).not.toHaveBeenCalled();
      return result;
    }
    return { provider, children, listing, create, update, run, prepare, findings };
  }

  it("acknowledges a stale-head skip without child, tracker verdict, or retry", async () => {
    const { prepare, provider, create, listing, update, findings } = await setup();
    const { deliver, dispatchId } = await prepare("a", findings, "success", [], [], "PR head moved from A to B");
    expect((await deliver()).status).toBe(200);
    expect(log.getJobByDispatchId(dispatchId)).toMatchObject({ status: "completed", conclusion: "rollup_review", approved: false });
    expect(create).not.toHaveBeenCalled();
    expect(listing).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(provider.recordedCalls()).toEqual([]);
    expect(dedup.getDb().prepare("SELECT * FROM comment_gapfill_queue").all()).toHaveLength(0);
  });

  it("queues one retry for PROVIDER_OVERLOADED incomplete reviewers", async () => {
    const { prepare, update } = await setup();
    const first = await prepare("a", [], "failure", ["code-review"], [
      { reviewerId: "code-review", failure: { category: "transient", code: "PROVIDER_OVERLOADED" } },
    ]);
    expect((await first.deliver()).status).toBe(200);
    const rows = dedup.getDb().prepare("SELECT * FROM comment_gapfill_queue").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ owner: "org", repo: "repo", pr_number: 12, commenter: "ai-implement-rollup-review" });
    expect(update.mock.calls.at(-1)?.[4]).toContain("one retry is queued");
  });

  it("does not retry a second incomplete result, including after terminal queue states", async () => {
    const { prepare, update } = await setup();
    const failures = ["code-review", "integration-review"].map(reviewerId => ({ reviewerId,
      failure: { category: "transient" as const, code: "PROVIDER_OVERLOADED" } }));
    const first = await prepare("a", [], "failure", failures.map(r => r.reviewerId), failures);
    await first.deliver();
    dedup.getDb().prepare("UPDATE comment_gapfill_queue SET status = 'completed'").run();
    const second = await prepare("a", [], "failure", failures.map(r => r.reviewerId), failures);
    expect((await second.deliver()).status).toBe(200);
    // A replay of the same callback token is refused and queues nothing.
    expect((await second.deliver()).status).toBe(409);
    expect(dedup.getDb().prepare("SELECT * FROM comment_gapfill_queue").all()).toHaveLength(1);
    expect(update.mock.calls.at(-1)?.[4]).toContain("no retry is left; a person decides");
  });

  it.each(["auth", "missing", "empty", "complete"])("does not retry %s failures", async kind => {
    const { prepare, update } = await setup();
    const failures = kind === "empty" ? [] : [
      { reviewerId: "code-review", failure: { category: "transient" as const, code: "PROVIDER_OVERLOADED" } },
      { reviewerId: "integration-review", ...(kind === "missing" ? {} : {
        failure: { category: "auth" as const, code: "AUTH_FAILED" } }) },
    ];
    const result = await prepare("a", [], kind === "complete" ? "success" : "failure",
      ["code-review", "integration-review"], failures);
    expect((await result.deliver()).status).toBe(200);
    expect(dedup.getDb().prepare("SELECT * FROM comment_gapfill_queue").all()).toHaveLength(0);
    if (kind !== "complete") expect(update.mock.calls.at(-1)?.[4]).toContain("no retry is left; a person decides");
  });

  it("keeps a queued retry notice when the comment write needs redelivery", async () => {
    const { prepare, update } = await setup();
    update.mockRejectedValueOnce(new Error("comment unavailable"));
    const first = await prepare("a", [], "failure", ["code-review"], [
      { reviewerId: "code-review", failure: { category: "transient", code: "PROVIDER_OVERLOADED" } },
    ]);
    expect((await first.deliver()).status).toBe(503);
    expect((await first.deliver()).status).toBe(200);
    expect(dedup.getDb().prepare("SELECT * FROM comment_gapfill_queue").all()).toHaveLength(1);
    expect(update.mock.calls.at(-1)?.[4]).toContain("one retry is queued");
  });

  it("files both blockers in one templated child and keeps minors in the verdict", async () => {
    const { create, run, update } = await setup();
    await run("a");
    expect(create).toHaveBeenCalledOnce();
    const [parent, scope, content] = create.mock.calls[0];
    expect([parent, scope]).toEqual(["i", "ENG"]);
    for (const text of ["## Problem", "## Task", "## Files", "## Acceptance Criteria", "a".repeat(40),
      "https://github.com/org/repo/pull/12", "#issuecomment-99", "one.ts:7", "two.ts:9", "work is lost", "work is duplicated"])
      expect(content.body).toContain(text);
    expect(content.title).toMatch(/^\[roll-up-review\] org\/repo#12 /);
    expect(content.body).not.toContain("minor nit");
    expect(update.mock.calls[0][4]).toContain("minor nit");
    expect(update.mock.calls[0][4]).toContain("Blocking findings filed as");
    expect(update.mock.calls[0][4]).toContain((await create.mock.results[0].value).identifier);
  });

  it("does not file partial blockers from an incomplete review or consume the child budget", async () => {
    const { prepare, create, update, run, findings } = await setup();
    const { deliver, dispatchId } = await prepare("a", findings, "failure");
    expect((await deliver()).status).toBe(200);
    expect(log.getJobByDispatchId(dispatchId)).toMatchObject({ status: "failed", approved: false, conclusion: "rollup_review" });
    expect(create).not.toHaveBeenCalled();
    expect(update.mock.calls.at(-1)?.[4]).toContain("review did not finish");
    expect(update.mock.calls.at(-1)?.[4]).toContain("code-review, integration-review");
    await run("a");
    await run("b");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("notifies on a failure before the reviewed head or reviewers are available", async () => {
    const { prepare, create, update } = await setup();
    const { deliver } = await prepare("", [], "failure", []);
    expect((await deliver()).status).toBe(200);
    expect(create).not.toHaveBeenCalled();
    expect(update.mock.calls.at(-1)?.[4]).toContain("review did not finish");
    expect(update.mock.calls.at(-1)?.[4]).toContain("No failed reviewer was identified");
    expect(dedup.getDb().prepare("SELECT value FROM settings WHERE key = ?")
      .get("roll-up-review:children:org/repo#12")).toBeUndefined();
  });

  it("ignores minor-only results", async () => {
    const { run, create, findings, update } = await setup();
    await run("a", [findings[2]]);
    expect(create).not.toHaveBeenCalled();
    expect(update.mock.calls.at(-1)?.[4]).toContain("No blocking findings");
  });

  it("serializes concurrent same-head creates and caps at two including terminal children", async () => {
    const { run, create, update, children, provider, prepare, findings } = await setup();
    await Promise.all([run("a"), run("a")]);
    expect(create).toHaveBeenCalledOnce();
    provider.setLifecycle(children[0].id, "completed");
    dedup.getDb().prepare("DELETE FROM settings WHERE key LIKE ?").run("roll-up-review:children:%");
    await run("a");
    expect(create).toHaveBeenCalledOnce();
    await run("b");
    expect(update.mock.calls.at(-1)?.[4]).toContain("a person must decide");
    dedup.getDb().prepare("DELETE FROM settings WHERE key LIKE ?").run("roll-up-review:children:%");
    await run("c");
    expect(create).toHaveBeenCalledTimes(2);
    expect(update.mock.calls.at(-1)?.[4]).toContain("limit");
    const incomplete = await prepare("d", findings, "failure");
    expect((await incomplete.deliver()).status).toBe(200);
    expect(create).toHaveBeenCalledTimes(2);
    expect(update.mock.calls.at(-1)?.[4]).toContain("review did not finish");
    expect(update.mock.calls.at(-1)?.[4]).toContain("a person must decide");
  });

  it("fails closed on tracker reads and ambiguous creates", async () => {
    const { run, listing, create, prepare } = await setup();
    listing.mockRejectedValueOnce(new Error("tracker read unavailable"));
    const { deliver, dispatchId } = await prepare("a");
    expect((await deliver()).status).toBe(503);
    expect(log.getJobByDispatchId(dispatchId)?.status).not.toBe("completed");
    expect(create).not.toHaveBeenCalled();
    expect((await deliver()).status).toBe(200);
    expect(create).toHaveBeenCalledOnce();
    create.mockRejectedValueOnce(new Error("response lost"));
    await run("b");
    await run("b");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it.each(["creation", "edit", "failed edit", "pending retry"])("serializes shared notices during overlapping %s callbacks", async stage => {
    const { prepare, create, update } = await setup();
    const first = await prepare("a");
    const second = await prepare("a"); // Separate legacy dispatches share the same notice receipt.
    if (stage === "pending retry") {
      update.mockRejectedValueOnce(new Error("comment unavailable"));
      expect((await first.deliver()).status).toBe(503);
      update.mockClear();
    }
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    if (stage === "creation") {
      const actual = create.getMockImplementation()!;
      create.mockImplementationOnce(async (...args) => {
        entered();
        await gate;
        return actual(...args);
      });
    } else {
      update.mockImplementationOnce(async () => {
        entered();
        await gate;
        if (stage === "failed edit") throw new Error("comment unavailable");
      });
    }
    const delivery = first.deliver();
    await started;
    const overlapping = second.deliver();
    // Drain the mocked I/O in the second callback while the first remains suspended.
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    const results = await Promise.all([delivery, overlapping]);
    expect(results.map(result => result.status)).toEqual(stage === "failed edit" ? [503, 200] : [200, 200]);
    expect(create).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledTimes(stage === "failed edit" ? 2 : 1);
    const child = await create.mock.results[0].value;
    const row = dedup.getDb().prepare("SELECT value FROM settings WHERE key LIKE 'roll-up-review:notice:%'").get() as { value: string };
    expect(JSON.parse(row.value)).toEqual({
      headSha: "a".repeat(40), commentId: 99,
      text: `<!-- roll-up-review follow-up -->\n\nBlocking findings filed as ${child.identifier}.`,
      delivered: true,
    });
    expect(update.mock.calls[0][4]).toContain(JSON.parse(row.value).text);
    if (stage === "failed edit") expect(update.mock.calls[1][4]).toBe(update.mock.calls[0][4]);
  });

  it("retries a durable notice after child creation without filing or posting twice", async () => {
    const { prepare, create, update, listing } = await setup();
    update.mockRejectedValueOnce(new Error("comment unavailable"));
    const { deliver, dispatchId } = await prepare("a");
    expect((await deliver()).status).toBe(503);
    expect(create).toHaveBeenCalledOnce();
    expect(log.getJobByDispatchId(dispatchId)?.status).not.toBe("completed");
    const row = dedup.getDb().prepare("SELECT value FROM settings WHERE key LIKE 'roll-up-review:notice:%'").get() as { value: string };
    expect(JSON.parse(row.value)).toMatchObject({ headSha: "a".repeat(40), commentId: 99, delivered: false });
    const originalText = update.mock.calls[0][4];
    listing.mockRejectedValue(new Error("tracker discovery unavailable"));
    expect((await deliver()).status).toBe(200);
    expect(update.mock.calls[1][4]).toBe(originalText);
    expect(create).toHaveBeenCalledOnce();
    const second = await prepare("a");
    expect((await second.deliver()).status).toBe(200);
    expect(update).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledOnce();
  });

  it.each(["read", "missing", "lost-response"])("retains and retries a notice after %s with Restate ownership", async failure => {
    const { prepare, create, update } = await setup();
    const gh = await import("../github.js");
    const { deliver, dispatchId } = await prepare("a");
    expect(dispatchAdmission.acquire({ dispatchId, mappingKey: "ENG",
      scope: { kind: "issue", issueScope: "ENG", issueId: "i" }, kind: "implementation",
      backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: dispatchId }, cap: 1 }).ok).toBe(true);
    const comments = vi.mocked(gh.listPrComments);
    if (failure === "read") comments.mockRejectedValueOnce(new Error("comments unavailable"));
    if (failure === "missing") comments.mockResolvedValueOnce([]);
    if (failure === "lost-response") update.mockImplementationOnce(async (_token, _owner, _repo, id, body) => {
      comments.mockResolvedValue([{ id, body }]);
      throw new Error("response lost after edit");
    });
    expect((await deliver()).status).toBe(503);
    expect(log.getJobByDispatchId(dispatchId)?.status).not.toBe("completed");
    expect(create).toHaveBeenCalledOnce();
    expect((await deliver()).status).toBe(200);
    expect(log.getJobByDispatchId(dispatchId)?.status).toBe("completed");
    expect((await deliver()).status).toBe(200);
    expect(update).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
    const row = dedup.getDb().prepare("SELECT value FROM settings WHERE key LIKE 'roll-up-review:notice:%'").get() as { value: string };
    expect(JSON.parse(row.value)).toMatchObject({ delivered: true });
  });

  it("keeps unsupported child discovery advisory", async () => {
    const { prepare, create, provider } = await setup();
    Object.assign(provider, { listIssuesPage: undefined });
    const next = await prepare("b");
    expect((await next.deliver()).status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });

  it("parks a child if the PR closes during creation", async () => {
    const { run, provider } = await setup();
    hoisted.getPullRequestState.mockResolvedValueOnce({ merged: false, state: "open", headRef: "ai-implement/feature/eng-7" })
      .mockResolvedValue({ merged: true, state: "closed", headRef: "ai-implement/feature/eng-7" });
    await run("a");
    expect(provider.recordedCalls().some(c => c.method === "parkForHuman")).toBe(true);
    expect(provider.recordedCalls().filter(c => c.method === "postComment")[0].args[1]).toContain("re-file");
  });
});
