// Real Restate 1.7.10 coordination tests for AII-796. The fake business state is
// outside the SDK endpoint, as the later SQLite adapters will be in production.
import { createHash, randomUUID } from "node:crypto";
import * as http2 from "node:http2";
import * as restate from "@restatedev/restate-sdk";
import { createEndpointHandler } from "@restatedev/restate-sdk/node";
import type { RestateEnvironment } from "./harness.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as contract from "../../review-fix-contract.js";
import type { ReviewFixResultMetadataV1, WorkerTerminalOutcome } from "../../review-fix-contract.js";
import type { PreparedReviewFixAttempt } from "../../review-fix-ports.js";
import { createReviewFixAttempt, type ReviewFixAttemptCompletion } from "../../restate/review-fix-attempt.js";
import { VARIANTS, cancelInvocation, cancelInvocationIfLive, eventually, gate, journalEntries, journalEntryNames, queryInvocations, type Gate, attachWorkflow, callWorkflow, replaceEndpoint, startRetryEnabled, startVariants, stopAll } from "./harness.js";
import { getDb } from "../../dedup.js";
import { toRecordedUsage } from "../../agent-usage.js";
import { registerOwnedRunContract, type OwnedRunAdapter } from "./owned-run-contract.js";
import { registerServedRunnerContract, type ServedRunnerAdapter, type ServedRunnerContext, type ServedRunnerCredentialHandoff, type ServedRunnerHandle } from "./served-runner-contract.js";
import { registerRunnerDeployment, removeDeployment } from "../../restate/admin-api.js";
import { RUNNER_SERVICE_RETRY_POLICY } from "../../runner-service.js";
import type { HandleRunnerResultOutput } from "../../runner-callback.js";
import { makeReviewFixResult } from "../helpers/builders.js";

const SHA = "a".repeat(40);
const EXECUTION = { backend: "github-actions" as const, githubRunId: 782, githubRunAttempt: 1 };

type LaunchMode = "accepted" | "response_lost" | "rejected" | "unresolved";
interface FakeAttempt {
  prepared: PreparedReviewFixAttempt;
  mode: LaunchMode;
  authority: boolean;
  occupied: boolean;
  intent: boolean;
  bound: boolean;
  launchEffects: number;
  result: ReviewFixResultMetadataV1 | null;
  terminal: WorkerTerminalOutcome | null;
  outcome: WorkerTerminalOutcome | null;
  approvalEffects: number;
  approvalCalls: number;
  evidenceCalls: number;
  outcomeCalls: number;
  releaseEffects: number;
  cancelCalls: number;
  inspectCalls: number;
  holdBinding: Gate | null;
  loadFailures: number;
  loadCalls: number;
  usageDispatchId?: string;
  legacyLaunch?: boolean;
}

function newFake(mode: LaunchMode, deadlineMs = 4_000): FakeAttempt {
  const attemptId = randomUUID();
  return {
    prepared: {
      attemptId,
      scope: { installationId: 7, repository: "BuildDownAI/AI-Implement", prNumber: 42 },
      taskText: "Fix the reported findings",
      findings: [{ findingKey: "finding-1", version: 1 }],
      owner: attemptId,
      deadlineAt: Date.now() + deadlineMs,
    },
    mode, authority: true, occupied: true, intent: false, bound: false,
    launchEffects: 0, result: null, terminal: null, outcome: null,
    approvalEffects: 0, approvalCalls: 0, evidenceCalls: 0, outcomeCalls: 0, releaseEffects: 0, cancelCalls: 0, inspectCalls: 0,
    holdBinding: null, loadFailures: 0, loadCalls: 0,
  };
}

function resultOf(fake: FakeAttempt, overrides: Partial<Extract<ReviewFixResultMetadataV1, { executionBackend?: undefined }>> = {}): Extract<ReviewFixResultMetadataV1, { executionBackend?: undefined }> {
  return makeReviewFixResult({
    attemptId: fake.prepared.attemptId, ...fake.prepared.scope, deadlineAt: fake.prepared.deadlineAt,
    githubRunId: EXECUTION.githubRunId, githubRunAttempt: EXECUTION.githubRunAttempt,
    outputCommit: SHA, ...overrides,
  });
}

function seedUsage(dispatchId: string, tokens = 12, cost = 1, items = [1, 2]) {
  const snapshotId = `snapshot-${dispatchId}`;
  const selection = { agent: "claude", provider: "anthropic", model: "claude-model", accountProfileId: "planning-profile", invocationTimeoutMs: 60_000 };
  const profile = { id: "planning-profile", identity: "account", revision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" };
  getDb().prepare(`INSERT OR IGNORE INTO run_agent_config_snapshots
    (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
    VALUES (?, ?, 'ENG', ?, ?, ?, 1)`).run(snapshotId, dispatchId,
      JSON.stringify({ stages: { planning: selection, implementation: selection, review: selection }, profiles: { planning: profile, implementation: profile, review: profile } }),
      JSON.stringify(Object.fromEntries(["planning", "implementation", "review"].map((stage) => [stage, Object.fromEntries(Object.keys(selection).map((field) => [field, "project"]))]))),
      JSON.stringify({ orchestratorDefault: { configRevisionId: "r1", revision: 1 }, project: { configRevisionId: "r2", revision: 1 } }));
  return toRecordedUsage({ invocations: items.map((item) => ({ attribution: {
    version: 1, invocationId: `${dispatchId}-inv-${item}`, snapshotId, stage: "planning",
    agent: selection.agent, provider: selection.provider, model: selection.model,
    profileId: profile.id, authMode: profile.authMode, limit: null, outcome: "success",
    usage: { availability: "complete", tokensIn: tokens, tokensOut: 2, costUsd: cost, costStatus: "reported" },
  } })) });
}

const storedRows = (dispatchId: string) => getDb().prepare(
  "SELECT * FROM model_invocation_attribution WHERE dispatch_id = ? ORDER BY invocation_id",
).all(dispatchId);

// The workflow sends `ReviewFixPR.completed` after it finalizes. Record every send so a test can prove
// the Restate-cancel path reaches the same end as the `cancel` handler.
const prCompletions: Array<{ key: string; attemptId: string }> = [];
const reviewFixPR = restate.object({
  name: "ReviewFixPR",
  handlers: {
    completed: async (ctx: restate.ObjectContext, input: { attemptId: string }) => {
      prCompletions.push({ key: ctx.key, attemptId: input.attemptId });
      return true;
    },
  },
});

async function runInvocationId(env: RestateEnvironment, key: string): Promise<string> {
  const rows = await eventually(
    () => queryInvocations(env.adminAPIBaseUrl(),
      `target_service_name = 'ReviewFixAttempt' AND target_service_key = '${key}' AND target_handler_name = 'run'`),
    (found) => found.length === 1,
    { label: `ReviewFixAttempt run invocation for ${key}` },
  );
  return String(rows[0].id);
}

describe("ReviewFixAttempt durable workflow", () => {
  const attempts = new Map<string, FakeAttempt>();
  const get = (id: string): FakeAttempt => {
    const fake = attempts.get(id);
    if (!fake) throw new Error(`unknown fake attempt ${id}`);
    return fake;
  };

  const alerts: Array<{ attemptId: string; reason: string }> = [];
  const workflow = createReviewFixAttempt({
    alert: async (attemptId, reason) => { alerts.push({ attemptId, reason }); },
    notifyPrOnCompletion: true,
    store: {
      admit: async () => { throw new Error("admission belongs to the PR coordinator"); },
      getPreparedAttempt: async (id) => {
        const fake = get(id);
        fake.loadCalls++;
        if (fake.loadFailures-- > 0) throw new Error("injected transient store read failure");
        return fake.prepared;
      },
      recordLaunchIntent: async (id) => {
        const fake = get(id);
        if (fake.intent) return { status: "already_recorded" } as const;
        fake.intent = true;
        return { status: "recorded" } as const;
      },
      bindExecution: async (id, execution) => {
        const fake = get(id);
        await fake.holdBinding?.wait();
        if (!fake.occupied) return { status: "not_owner" } as const;
        if (fake.bound) return { status: "already_bound", execution: EXECUTION } as const;
        expect(execution).toEqual(EXECUTION);
        fake.bound = true;
        return { status: "bound" } as const;
      },
      revokeAuthority: async (id) => { get(id).authority = false; },
      hasCurrentAuthority: async (id) => get(id).authority,
      recordResult: async (id, result) => {
        const fake = get(id);
        if (!fake.occupied || fake.outcome) return { status: "stale", attemptId: id, reason: "final" } as const;
        if (fake.result) {
          return JSON.stringify(fake.result) === JSON.stringify(result)
            ? { status: "duplicate", attemptId: id } as const
            : { status: "conflict", attemptId: id, reason: "different result" } as const;
        }
        fake.result = result;
        if (fake.usageDispatchId) {
          getDb().prepare("UPDATE review_fix_attempts SET accepted_result_json = ?, accepted_result_hash = ? WHERE attempt_id = ?")
            .run(JSON.stringify(result), createHash("sha256").update(JSON.stringify(result)).digest("hex"), id);
        }
        return { status: "stored", result } as const;
      },
      releaseOwner: async (id) => {
        const fake = get(id);
        if (!fake.occupied) return { status: "not_owner" } as const;
        fake.occupied = false;
        fake.releaseEffects++;
        return { status: "released" } as const;
      },
    },
    worker: {
      prepare: async (attempt) => ({ attemptId: attempt.attemptId, scope: attempt.scope,
        taskText: attempt.taskText, deadlineAt: attempt.deadlineAt }),
      launch: async (plan) => {
        const fake = get(plan.attemptId);
        if (fake.mode === "rejected") return { status: "rejected", reason: "definitive 4xx" } as const;
        fake.launchEffects++;
        if (fake.mode === "response_lost") throw new Error("response lost after backend accepted");
        if (fake.mode === "unresolved") return { status: "unknown" } as const;
        return { status: "accepted", execution: fake.legacyLaunch
          ? { githubRunId: EXECUTION.githubRunId, githubRunAttempt: EXECUTION.githubRunAttempt } : EXECUTION } as const;
      },
      reconcile: async (id) => get(id).mode === "unresolved"
        ? { status: "unknown" } as const : { status: "found", execution: EXECUTION } as const,
      cancel: async (id) => { get(id).cancelCalls++; return { status: "cancelled" } as const; },
      inspectTerminal: async (execution) => {
        expect(execution).toEqual(EXECUTION);
        // Each test starts one live attempt at a time, so exactly one occupied
        // bound attempt owns the fake execution while this call is in flight.
        const active = [...attempts.values()].find((item) => item.bound && item.occupied);
        if (active) active.inspectCalls++;
        if (!active?.terminal) return { reached: false } as const;
        return { reached: true, outcome: active.terminal } as const;
      },
    },
    finalizer: {
      recordOutcome: async (outcome, now) => {
        const fake = get(outcome.attemptId);
        fake.outcomeCalls++;
        if (fake.outcome) return { status: "already_recorded", outcome: {
          attemptId: outcome.attemptId, scope: outcome.scope, terminal: fake.outcome,
        } } as const;
        fake.outcome = outcome.terminal;
        return { status: "recorded", completedAt: now } as const;
      },
      applyApproval: async (input) => {
        const fake = get(input.attemptId);
        fake.approvalCalls++;
        if (!input.currentAuthority || !fake.authority || !input.policyAllows
          || input.currentPrHeadSha !== input.result.outputCommit
          || input.findingDispositions.length !== fake.prepared.findings.length) {
          return { status: "withheld", reason: "approval evidence did not hold" } as const;
        }
        if (fake.approvalEffects) return { status: "already_applied", effectId: input.attemptId } as const;
        fake.approvalEffects++;
        return { status: "applied", effectId: input.attemptId } as const;
      },
    },
    loadApprovalEvidence: async (attempt) => {
      get(attempt.attemptId).evidenceCalls++;
      return { currentPrHeadSha: SHA,
      findingDispositions: attempt.findings.map((finding) => ({ findingKey: finding.findingKey,
        disposition: "addressed" as const })), policyAllows: true, dispositionsComplete: true };
    },
  });

  let environments: Map<string, RestateEnvironment>;
  beforeAll(async () => { environments = await startVariants([workflow, reviewFixPR]); }, 60_000);
  afterAll(async () => { if (environments) await stopAll(environments); });

  function envFor(label: string): RestateEnvironment {
    const env = environments.get(label);
    if (!env) throw new Error(`missing Restate variant ${label}`);
    return env;
  }

  // Scenarios 1–5 wait for AII-1627's owned-run lifecycle migration.
  const contractAdapter: OwnedRunAdapter = {
    name: "ReviewFixAttempt",
    scenarios: [6],
    start(baseUrl, key) {
      const fake = newFake("accepted", 60_000);
      fake.prepared = { ...fake.prepared, attemptId: key, owner: key };
      const dispatchId = `dispatch-${key}`;
      fake.usageDispatchId = dispatchId;
      attempts.set(key, fake);
      const db = getDb();
      db.prepare(`INSERT INTO dispatch_admissions
        (dispatch_id, mapping_key, issue_scope, issue_id, lifecycle_owner, phase, backend, created_at)
        VALUES (?, 'test', 'test', ?, ?, 'review_fix', 'github-actions', 1)`)
        .run(dispatchId, key, `restate:${key}`);
      db.prepare(`INSERT INTO review_fix_attempts
        (attempt_id, dispatch_id, mapping_key, installation_id, repository, pr_number,
         issue_scope, issue_id, owner, state, created_at, deadline_at, task_snapshot_json, finding_versions_json)
        VALUES (?, ?, 'test', '7', 'BuildDownAI/AI-Implement', 42, 'test', ?, ?, 'running', 1, ?, '{}', '[]')`)
        .run(key, dispatchId, key, key, fake.prepared.deadlineAt);
      // Exercise only the shared handler: retain admission after done for the
      // contract's duplicate/conflict probes, without changing production stale rules.
      let finish!: () => void;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      return {
        runId: dispatchId, done,
        read: async () => ({ step: "waiting" }),
        finish: async () => { finish(); },
        report: async (value) => {
          const { usage, items } = value as { usage: { tokens: number; cost: number }; items: number[] };
          const recorded = seedUsage(dispatchId, usage.tokens, usage.cost, [items.reduce((a, b) => a + b, 0)]);
          // Scenario 6 reverses the source usage keys on its equivalent repeat.
          // Carry that difference through the actual RecordedUsage wire payload.
          const reverseKeys = (value: unknown): unknown => {
            if (Array.isArray(value)) return value.map(reverseKeys);
            if (value !== null && typeof value === "object") {
              return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)]));
            }
            return value;
          };
          const reordered = reverseKeys(recorded);
          expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(recorded));
          expect(reordered).toEqual(recorded);
          const payload = Object.keys(usage)[0] === "cost" ? reordered : recorded;
          const before = storedRows(dispatchId);
          const result = await callWorkflow<{ status: string }>(baseUrl, "ReviewFixAttempt", key, "result",
            { ...resultOf(fake), usage: payload });
          if (before.length) {
            expect(result.status).toBe("duplicate");
            expect(storedRows(dispatchId)).toEqual(before);
          }
          finish();
          return { status: result.status === "stored" ? "accepted" : "duplicate" };
        },
        acceptedCount: () => storedRows(dispatchId).length,
      };
    },
    calls: () => [],
  };
  registerOwnedRunContract(contractAdapter, envFor);

  it.each(VARIANTS.map(([label]) => label))("refused and metadata-conflicting results record no usage (%s)", async (label) => {
    const key = `refused-${label}-${randomUUID()}`;
    const url = envFor(label).baseUrl();
    const handle = contractAdapter.start(url, key, { faults: {}, totalMs: 60_000 });
    const fake = get(key);
    const body = { ...resultOf(fake), usage: seedUsage(handle.runId) };
    await expect(callWorkflow(url, "ReviewFixAttempt", key, "result", { ...body, version: 99 }))
      .rejects.toThrow();
    await expect(callWorkflow(url, "ReviewFixAttempt", key, "result", { ...body, attemptId: "another-attempt" }))
      .rejects.toThrow();
    fake.occupied = false;
    expect(await callWorkflow(url, "ReviewFixAttempt", key, "result", body)).toMatchObject({ status: "stale" });
    fake.occupied = true;
    await callWorkflow(url, "ReviewFixAttempt", key, "result", resultOf(fake));
    expect(await callWorkflow(url, "ReviewFixAttempt", key, "result", { ...body, outputCommit: "b".repeat(40) }))
      .toMatchObject({ status: "conflict" });
    expect(fake.authority).toBe(false);
    expect(storedRows(handle.runId)).toEqual([]);
  }, 20_000);

  it("usage storage failure propagates and a retry records usage once", async () => {
    const key = `usage-failure-${randomUUID()}`;
    const env = envFor("strict");
    const url = env.baseUrl();
    // Observe durable promise state directly: the adapter's done is synthetic
    // and cannot prove that the result handler withheld the workflow wake.
    const resolvedPromises = async (): Promise<string[]> => {
      const response = await fetch(`${env.adminAPIBaseUrl()}/query`, { // restate-test-allow: durable promise state read
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ query: `SELECT key, completed FROM sys_promise WHERE service_name = 'ReviewFixAttempt' AND service_key = '${key}'` }),
      });
      expect(response.ok).toBe(true);
      const { rows } = await response.json() as { rows: Array<{ key: string; completed: boolean }> };
      return rows.filter((row) => row.completed).map((row) => row.key).filter((name) => name === "report" || name === "wake").sort();
    };
    const handle = contractAdapter.start(url, key, { faults: {}, totalMs: 60_000 });
    const body = { ...resultOf(get(key)), usage: seedUsage(handle.runId) };
    getDb().exec(`CREATE TRIGGER fail_review_fix_usage BEFORE INSERT ON model_invocation_attribution
      BEGIN SELECT RAISE(ABORT, 'injected usage storage failure'); END`);
    try {
      await expect(callWorkflow(url, "ReviewFixAttempt", key, "result", body)).rejects.toThrow();
      expect(storedRows(handle.runId)).toEqual([]);
      expect(await resolvedPromises()).toEqual([]);
    } finally {
      getDb().exec("DROP TRIGGER fail_review_fix_usage");
    }
    expect(await callWorkflow(url, "ReviewFixAttempt", key, "result", body)).toMatchObject({ status: "duplicate" });
    expect(await resolvedPromises()).toEqual(["report", "wake"]);
    const recorded = storedRows(handle.runId);
    expect(recorded).toHaveLength(2);
    expect(await callWorkflow(url, "ReviewFixAttempt", key, "result", body)).toMatchObject({ status: "duplicate" });
    expect(storedRows(handle.runId)).toEqual(recorded);
  }, 30_000);

  it.each(VARIANTS.map(([label]) => label))("response loss reconciles one execution and one launch effect (%s)", async (label) => {
    const fake = newFake("response_lost");
    attempts.set(fake.prepared.attemptId, fake);
    const env = envFor(label);
    const done = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId });
    await eventually(() => fake.bound, Boolean, { label: "fake.bound" });
    expect(await callWorkflow(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId, "result", resultOf(fake)))
      .toMatchObject({ status: "stored", result: resultOf(fake) });
    fake.terminal = { status: "succeeded", outputCommit: SHA };
    expect(await done).toEqual({ status: "finalized", terminal: fake.terminal, approval: "applied" });
    expect([fake.launchEffects, fake.approvalEffects, fake.releaseEffects, fake.occupied]).toEqual([1, 1, 1, false]);
  }, 20_000);

  it.each(VARIANTS.map(([label]) => label))("withholds approval when confirmed terminal and accepted result heads differ (%s)", async (label) => {
    const fake = newFake("accepted", 60_000);
    attempts.set(fake.prepared.attemptId, fake);
    const env = envFor(label);
    const done = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId });
    await eventually(() => fake.bound, Boolean, { label: "fake.bound" });
    const accepted = resultOf(fake, { outputCommit: "b".repeat(40) });
    expect(await callWorkflow(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId, "result", accepted))
      .toMatchObject({ status: "stored", result: accepted });
    expect([fake.occupied, fake.releaseEffects, fake.outcome]).toEqual([true, 0, null]);
    fake.terminal = { status: "succeeded", outputCommit: SHA };
    expect(await done).toEqual({ status: "finalized", terminal: fake.terminal, approval: "withheld",
      approvalReason: "terminal_result_head_mismatch" });
    expect(fake.result).toEqual(accepted);
    expect(fake.outcome).toEqual(fake.terminal);
    expect([fake.outcomeCalls, fake.releaseEffects, fake.occupied]).toEqual([1, 1, false]);
    expect([fake.evidenceCalls, fake.approvalCalls, fake.approvalEffects]).toEqual([0, 0, 0]);
  }, 20_000);

  it.each(VARIANTS.map(([label]) => label))("success without a valid result never approves (%s)", async (label) => {
    const fake = newFake("accepted", 2_500);
    fake.terminal = { status: "succeeded", outputCommit: SHA };
    attempts.set(fake.prepared.attemptId, fake);
    const done = await callWorkflow<ReviewFixAttemptCompletion>(envFor(label).baseUrl(), "ReviewFixAttempt",
      fake.prepared.attemptId, "run", { attemptId: fake.prepared.attemptId });
    expect(done).toEqual({ status: "finalized", terminal: fake.terminal, approval: "not_applicable" });
    expect([fake.approvalEffects, fake.releaseEffects]).toEqual([0, 1]);
  }, 20_000);

  it.each(VARIANTS.map(([label]) => label))("releases at once when the run ends without a result (%s)", async (label) => {
    // Deadline far away: only the status read can end the wait. The binding gate holds the
    // attempt until the backend reports terminal, so the first status read sees `ended`.
    const fake = newFake("accepted", 10 * 60_000);
    fake.holdBinding = gate("execution binding");
    attempts.set(fake.prepared.attemptId, fake);
    const env = envFor(label);
    const done = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId });
    await eventually(() => fake.launchEffects === 1, Boolean, { label: "fake.launchEffects === 1" });
    expect(fake.occupied).toBe(true);
    fake.terminal = { status: "succeeded", outputCommit: SHA };
    fake.holdBinding.release();
    expect(await done).toEqual({ status: "finalized", terminal: fake.terminal, approval: "not_applicable" });
    expect([fake.approvalEffects, fake.releaseEffects, fake.occupied, fake.result]).toEqual([0, 1, false, null]);
  }, 20_000);

  it.each(VARIANTS.map(([label]) => label))("an early result waits for exact execution binding before approval (%s)", async (label) => {
    const fake = newFake("accepted");
    fake.holdBinding = gate("execution binding");
    attempts.set(fake.prepared.attemptId, fake);
    const env = envFor(label);
    const done = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId });
    await eventually(() => fake.launchEffects === 1, Boolean, { label: "fake.launchEffects === 1" });
    expect(fake.bound).toBe(false);
    expect(await callWorkflow(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId, "result", resultOf(fake)))
      .toMatchObject({ status: "stored" });
    expect(fake.approvalEffects).toBe(0);
    fake.terminal = { status: "succeeded", outputCommit: SHA };
    fake.holdBinding?.release();
    expect((await done).status).toBe("finalized");
    expect([fake.bound, fake.approvalEffects, fake.launchEffects]).toEqual([true, 1, 1]);
  }, 20_000);

  it.each(VARIANTS.map(([label]) => label))("conflicting result revokes authority before approval (%s)", async (label) => {
    const fake = newFake("accepted");
    attempts.set(fake.prepared.attemptId, fake);
    const env = envFor(label);
    const done = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId });
    await eventually(() => fake.bound, Boolean, { label: "fake.bound" });
    await callWorkflow(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId, "result", resultOf(fake));
    const duplicate = await callWorkflow(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId, "result", resultOf(fake));
    expect(duplicate).toMatchObject({ status: "duplicate" });
    const conflict = await callWorkflow(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId, "result",
      resultOf(fake, { outputCommit: "b".repeat(40) }));
    expect(conflict).toMatchObject({ status: "conflict" });
    fake.terminal = { status: "succeeded", outputCommit: SHA };
    expect((await done).status).toBe("finalized");
    expect([fake.authority, fake.approvalEffects, fake.releaseEffects]).toEqual([false, 0, 1]);
    expect(fake.cancelCalls).toBeGreaterThan(0);
  }, 20_000);

  it.each(VARIANTS.map(([label]) => label))("cancellation retains capacity until terminal confirmation (%s)", async (label) => {
    const fake = newFake("accepted");
    attempts.set(fake.prepared.attemptId, fake);
    const env = envFor(label);
    const done = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId });
    await eventually(() => fake.bound, Boolean, { label: "fake.bound" });
    await callWorkflow(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId, "cancel",
      { attemptId: fake.prepared.attemptId });
    await eventually(() => fake.cancelCalls > 0, Boolean, { label: "fake.cancelCalls > 0" });
    expect([fake.authority, fake.occupied, fake.releaseEffects]).toEqual([false, true, 0]);
    fake.terminal = { status: "cancelled" };
    expect((await done).status).toBe("finalized");
    expect([fake.releaseEffects, fake.occupied]).toEqual([1, false]);
  }, 20_000);

  it.each(VARIANTS.map(([label]) => label))("a Restate cancel while the runner works ends like the cancel handler (%s)", async (label) => {
    const fake = newFake("accepted", 60_000);
    attempts.set(fake.prepared.attemptId, fake);
    const env = envFor(label);
    const done = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId });
    await eventually(() => fake.bound, Boolean, { label: "fake.bound" });
    await cancelInvocation(env.adminAPIBaseUrl(), await runInvocationId(env, fake.prepared.attemptId));
    await eventually(() => fake.cancelCalls > 0, Boolean, { label: "fake.cancelCalls > 0" });
    // Authority is gone and the stop was requested, but capacity stays until the backend confirms.
    expect([fake.authority, fake.occupied, fake.releaseEffects, fake.approvalEffects]).toEqual([false, true, 0, 0]);
    fake.terminal = { status: "cancelled" };
    expect(await done).toEqual({ status: "finalized", terminal: fake.terminal, approval: "not_applicable" });
    expect([fake.releaseEffects, fake.occupied, fake.outcome]).toEqual([1, false, fake.terminal]);
    await eventually(() => prCompletions.some((entry) => entry.attemptId === fake.prepared.attemptId), Boolean,
      { label: "ReviewFixPR.completed" });
  }, 20_000);

  it.each(VARIANTS.map(([label]) => label))("a Restate cancel of an uncertain launch records launch_unresolved and keeps occupancy (%s)", async (label) => {
    const fake = newFake("unresolved", 60_000);
    attempts.set(fake.prepared.attemptId, fake);
    const env = envFor(label);
    const done = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId });
    await eventually(() => fake.launchEffects === 1, Boolean, { label: "unknown launch dispatched" });
    await cancelInvocation(env.adminAPIBaseUrl(), await runInvocationId(env, fake.prepared.attemptId));
    expect(await done).toEqual({ status: "launch_unresolved" });
    expect([fake.authority, fake.occupied, fake.releaseEffects]).toEqual([false, true, 0]);
    expect(fake.outcome).toEqual({ status: "launch_unresolved" });
  }, 20_000);

  it.each(VARIANTS.map(([label]) => label))("a Restate cancel after a valid result withholds approval until the stop is confirmed (%s)", async (label) => {
    const fake = newFake("accepted", 60_000);
    attempts.set(fake.prepared.attemptId, fake);
    const env = envFor(label);
    const done = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId });
    await eventually(() => fake.bound, Boolean, { label: "fake.bound" });
    expect(await callWorkflow(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId, "result", resultOf(fake)))
      .toMatchObject({ status: "stored" });
    // The first inspection is the wait's status read; the second one belongs to the stop loop.
    await eventually(() => fake.inspectCalls >= 2, Boolean, { label: "stop loop inspecting" });
    await cancelInvocation(env.adminAPIBaseUrl(), await runInvocationId(env, fake.prepared.attemptId));
    await eventually(() => fake.cancelCalls > 0, Boolean, { label: "fake.cancelCalls > 0" });
    expect([fake.authority, fake.occupied, fake.releaseEffects]).toEqual([false, true, 0]);
    expect([fake.evidenceCalls, fake.approvalCalls, fake.approvalEffects]).toEqual([0, 0, 0]);
    const names = await journalEntryNames(env.adminAPIBaseUrl(), await runInvocationId(env, fake.prepared.attemptId));
    expect(names).toContain("revoke-restate-cancel");
    expect(names).not.toContain("apply-approval-once");
    fake.terminal = { status: "cancelled" };
    expect(await done).toEqual({ status: "finalized", terminal: fake.terminal, approval: "not_applicable" });
    expect([fake.releaseEffects, fake.occupied]).toEqual([1, false]);
  }, 20_000);

  it.each(VARIANTS.map(([label]) => label))("an unresolved launch remains occupied past its deadline (%s)", async (label) => {
    const fake = newFake("unresolved", 1_500);
    attempts.set(fake.prepared.attemptId, fake);
    const env = envFor(label);
    const run = callWorkflow(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId });
    void run.catch(() => undefined);
    await eventually(() => !fake.authority, Boolean, { timeoutMs: 5_000, label: "!fake.authority" });
    expect([fake.launchEffects, fake.occupied, fake.releaseEffects]).toEqual([1, true, 0]);
    // Keep the invocation suspended; this fixture has no exact execution to bind.
  }, 10_000);

  it.each(VARIANTS.map(([label]) => label))("a cancelled unresolved launch alerts exactly once and retains occupancy (%s)", async (label) => {
    const fake = newFake("unresolved");
    const attemptId = fake.prepared.attemptId;
    attempts.set(attemptId, fake);
    const env = envFor(label);
    const done = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", attemptId,
      "run", { attemptId });
    await eventually(() => fake.launchEffects === 1, Boolean, { label: "unknown launch dispatched" });
    await callWorkflow(env.baseUrl(), "ReviewFixAttempt", attemptId, "cancel", { attemptId });
    expect((await done).status).toBe("launch_unresolved");
    expect([fake.authority, fake.occupied, fake.releaseEffects]).toEqual([false, true, 0]);
    expect(alerts.filter((alert) => alert.attemptId === attemptId)).toEqual([
      { attemptId, reason: "launch identity still unresolved; occupancy retained" },
    ]);
  }, 10_000);

  it.each(VARIANTS.map(([label]) => label))("an expired prepared attempt never launches (%s)", async (label) => {
    const fake = newFake("accepted", -1_000);
    attempts.set(fake.prepared.attemptId, fake);
    const done = await callWorkflow<ReviewFixAttemptCompletion>(envFor(label).baseUrl(), "ReviewFixAttempt",
      fake.prepared.attemptId, "run", { attemptId: fake.prepared.attemptId });
    expect(done).toEqual({ status: "deadline_before_launch" });
    expect([fake.launchEffects, fake.authority, fake.releaseEffects]).toEqual([0, false, 1]);
  }, 20_000);

  it.each(VARIANTS.map(([label]) => label))("binding cannot displace a departed owner (%s)", async (label) => {
    const fake = newFake("accepted");
    fake.holdBinding = gate("execution binding");
    attempts.set(fake.prepared.attemptId, fake);
    const done = callWorkflow<ReviewFixAttemptCompletion>(envFor(label).baseUrl(), "ReviewFixAttempt",
      fake.prepared.attemptId, "run", { attemptId: fake.prepared.attemptId });
    await eventually(() => fake.launchEffects === 1, Boolean, { label: "fake.launchEffects === 1" });
    fake.occupied = false; // another owner won the guarded SQLite binding
    fake.holdBinding?.release();
    expect(await done).toEqual({ status: "not_owner" });
    expect([fake.approvalEffects, fake.releaseEffects]).toEqual([0, 0]);
  }, 20_000);

  it("advertises independent seven-day workflow, journal and handler idempotency retention", async () => {
    const env = envFor("strict");
    const fake = newFake("rejected");
    attempts.set(fake.prepared.attemptId, fake);
    const rejected = await callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId });
    expect(rejected).toEqual({ status: "launch_rejected" });
    expect([fake.launchEffects, fake.releaseEffects, fake.approvalEffects]).toEqual([0, 1, 0]);
    const response = await fetch(`${env.adminAPIBaseUrl()}/services/ReviewFixAttempt`);
    expect(response.ok).toBe(true);
    const metadata = JSON.stringify(await response.json());
    expect(metadata).toContain("workflow_completion_retention");
    expect(metadata).toContain("journal_retention");
    expect(metadata).toContain("idempotency_retention");
  }, 20_000);

  it.each(VARIANTS.map(([label]) => label))("a marked container attempt without the serve dependencies fails instead of polling (%s)", async (label) => {
    const fake = newFake("accepted");
    // A newly loaded Fly attempt is marked served from its backend alone. This workflow
    // supplies no serve adapters, so the mark must fail it rather than silently poll.
    fake.prepared = { ...fake.prepared, executionBackend: "fly-machines" };
    attempts.set(fake.prepared.attemptId, fake);
    await expect(callWorkflow(envFor(label).baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId })).rejects.toThrow();
    expect([fake.launchEffects, fake.releaseEffects, fake.bound]).toEqual([0, 0, false]);
  }, 20_000);

  it("rejects a launch plan that changes the frozen backend", async () => {
    const fake = newFake("accepted");
    fake.prepared = { ...fake.prepared, executionBackend: "fly-machines" };
    attempts.set(fake.prepared.attemptId, fake);
    const env = environments.values().next().value!;
    await expect(callWorkflow(env.baseUrl(), "ReviewFixAttempt", fake.prepared.attemptId,
      "run", { attemptId: fake.prepared.attemptId })).rejects.toThrow();
    expect(fake.launchEffects).toBe(0);
  });

  it("engine retries a transient store read, then an endpoint and retained sidecar restart resume the same attempt", async () => {
    // This is intentionally outside the disableRetries variant: the failed
    // ctx.run must be retried by the engine before the attempt can launch.
    const env = await startRetryEnabled([workflow, reviewFixPR]);
    let replacement: Awaited<ReturnType<typeof replaceEndpoint>> | undefined;
    try {
      const retry = newFake("accepted", 60_000);
      retry.loadFailures = 1;
      attempts.set(retry.prepared.attemptId, retry);
      const retried = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt",
        retry.prepared.attemptId, "run", { attemptId: retry.prepared.attemptId });
      await eventually(() => retry.bound, Boolean, { timeoutMs: 20_000, label: "retry.bound" });
      await callWorkflow(env.baseUrl(), "ReviewFixAttempt", retry.prepared.attemptId, "result", resultOf(retry));
      retry.terminal = { status: "succeeded", outputCommit: SHA };
      expect((await retried).status).toBe("finalized");
      expect([retry.loadCalls, retry.launchEffects, retry.approvalEffects]).toEqual([2, 1, 1]);

      const recovering = newFake("accepted", 60_000);
      recovering.legacyLaunch = true;
      // Simulate the old validator while writing launch-once, then restore the
      // deployed validator before replay. The persisted outcome has no backend.
      const validateLaunch = contract.validateWorkerLaunchOutcome;
      const legacyValidator = vi.spyOn(contract, "validateWorkerLaunchOutcome").mockImplementationOnce((raw) => {
        const checked = validateLaunch(raw);
        if (checked.ok && checked.value.status === "accepted") {
          const identity = contract.normalizeExecutionIdentity(checked.value.execution);
          if (identity.backend === "github-actions") return { ok: true, value: {
            status: "accepted", execution: { githubRunId: identity.githubRunId, githubRunAttempt: identity.githubRunAttempt },
          } };
        }
        return checked;
      });
      attempts.set(recovering.prepared.attemptId, recovering);
      const originalCall = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt",
        recovering.prepared.attemptId, "run", { attemptId: recovering.prepared.attemptId });
      void originalCall.catch(() => undefined); // ingress may disconnect during restart
      await eventually(() => recovering.bound, Boolean, { timeoutMs: 10_000, label: "recovering.bound" });
      legacyValidator.mockRestore();
      replacement = await replaceEndpoint(env, [workflow]);
      await env.startedRestateServer.restart(); // same disk-backed server/journal
      await callWorkflow(env.baseUrl(), "ReviewFixAttempt", recovering.prepared.attemptId,
        "result", resultOf(recovering));
      recovering.terminal = { status: "succeeded", outputCommit: SHA };
      const attached = await attachWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt",
        recovering.prepared.attemptId);
      expect(attached).toMatchObject({ status: "finalized", approval: "applied" });
      expect([recovering.launchEffects, recovering.approvalEffects, recovering.releaseEffects])
        .toEqual([1, 1, 1]);
    } finally {
      vi.restoreAllMocks();
      replacement?.close();
      await env.stop();
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// The served-runner contract (AII-2480, ADR 036) for ReviewFixAttempt (AII-2498).
// The runner endpoint, its gates and its result live in the contract; this adapter supplies the
// workflow's serve deps and per-scenario faults. The fake intake keeps the contract focused on
// the wait, stop and cleanup; the real intake is proved in review-fix-pilot.restate.test.ts.
// ---------------------------------------------------------------------------
interface ServedReviewFixScenario {
  backend: "fly-machines" | "local-docker";
  adminUrl: string;
  deadlineAt: number;
  runnerUri: string | null;
  status: "started" | "ended";
  rejected: boolean;
  intakeFails: boolean;
  /** The attempt's application authority; `revokeAuthority` clears it and `hasCurrentAuthority` reads it. */
  authority: boolean;
  /** The intake throws a persistence error on every attempt, rather than answering 503. */
  intakeThrows?: boolean;
  /** The first stop answers `unknown` and the backend only confirms after a second round. */
  firstStopFails?: boolean;
  /** The binding answers `not_owner`, as when an operator released the reservation during the launch. */
  bindNotOwner?: boolean;
  /** The stop throws, so a bounded stop step exhausts its one attempt. */
  stopThrows?: boolean;
  /** The first N stop inspections answer not reached, holding the workflow in the stop loop. */
  unconfirmedStopRounds?: number;
  /** Holds the first registration URI read, so a cancel can land while the runner is still unreached. */
  registrationGate?: Gate;
  stopCalls?: number;
  inspectCalls?: number;
  deploymentId?: string;
  credentials?: ServedRunnerCredentialHandoff;
  contractLog: string[];
  /** Terminal outcomes handed to the job-row closer and the outcome recorder, in call order. */
  closeJobRowTerms?: WorkerTerminalOutcome[];
  outcomeTerms?: WorkerTerminalOutcome[];
  approvalCalls?: number;
  startedGate?: Gate;
  startedGateReachedAt?: number;
}

const servedScenarios = new Map<string, ServedReviewFixScenario>();
const servedOf = (key: string): ServedReviewFixScenario => {
  const sc = servedScenarios.get(key);
  if (!sc) throw new Error(`no served scenario for ${key}`);
  return sc;
};
/** Focused head-read faults. The served tests below run one at a time. */
let headReadFault: "throw" | undefined;
let headReadCalls = 0;
let closeJobRowGate: Gate | undefined;
const servedReleaseReason = (key: string): string => {
  const released = servedOf(key).contractLog.filter((call) => call.startsWith("release:")).at(-1);
  return released?.slice("release:".length) ?? "finalized";
};

const servedWorkflow = createReviewFixAttempt({
  store: {
    admit: async () => { throw new Error("admission belongs to the PR coordinator"); },
    getPreparedAttempt: async (id) => {
      const sc = servedOf(id);
      return {
        attemptId: id, owner: id,
        scope: { installationId: 7, repository: "BuildDownAI/AI-Implement", prNumber: 42 },
        taskText: "Fix the reported findings", findings: [{ findingKey: "finding-1", version: 1 }],
        executionBackend: sc.backend, deadlineAt: sc.deadlineAt,
      };
    },
    recordLaunchIntent: async () => ({ status: "recorded" }),
    bindExecution: async (id) => servedOf(id).bindNotOwner
      ? { status: "not_owner" } as const : { status: "bound" } as const,
    revokeAuthority: async (id) => { servedOf(id).authority = false; },
    hasCurrentAuthority: async (id) => servedOf(id).authority,
    recordResult: async (_id, result) => ({ status: "stored", result }),
    releaseOwner: async (owner, reason) => {
      servedOf(owner).contractLog.push(`release:${reason}`);
      return { status: "released" };
    },
  },
  worker: {
    prepare: async (attempt) => ({
      executionBackend: attempt.executionBackend, ...(attempt.serve === true ? { serve: true } : {}),
      attemptId: attempt.attemptId, scope: attempt.scope, taskText: attempt.taskText, deadlineAt: attempt.deadlineAt,
    }),
    launch: async (plan) => {
      const sc = servedOf(plan.attemptId);
      sc.contractLog.push("launch");
      // The credential crosses the launch → runner boundary out of band, never in a journal.
      sc.credentials?.handOff();
      return { status: "accepted", execution: { backend: plan.executionBackend as "fly-machines" | "local-docker", runRef: `run-${plan.attemptId}` } };
    },
    reconcile: async () => ({ status: "unknown" }),
    cancel: async (attemptId) => {
      const sc = servedOf(attemptId);
      sc.contractLog.push("stop");
      sc.stopCalls = (sc.stopCalls ?? 0) + 1;
      if (sc.stopThrows) throw new Error("injected stop failure");
      // A failed stop answers `unknown`; the workflow must request it again next round.
      return sc.firstStopFails && sc.stopCalls === 1 ? { status: "unknown" } : { status: "cancelled" };
    },
    inspectTerminal: async (execution) => {
      const runRef = "runRef" in execution ? execution.runRef : "";
      const key = typeof runRef === "string" ? runRef.replace(/^run-/, "") : "";
      const sc = servedScenarios.get(key);
      if (sc) sc.inspectCalls = (sc.inspectCalls ?? 0) + 1;
      // A first failed stop is only confirmed after a second stop round.
      if (sc?.firstStopFails && (sc.stopCalls ?? 0) < 2) return { reached: false };
      // A configured number of unconfirmed rounds holds the workflow in its stop loop.
      if (sc?.unconfirmedStopRounds !== undefined && (sc.inspectCalls ?? 0) <= sc.unconfirmedStopRounds) {
        return { reached: false };
      }
      return { reached: true, outcome: { status: "succeeded", outputCommit: SHA } };
    },
  },
  finalizer: {
    recordOutcome: async (outcome, now) => {
      const sc = servedOf(outcome.attemptId);
      sc.contractLog.push(`cleanup:run-${outcome.attemptId}`, "outcome");
      sc.outcomeTerms?.push(outcome.terminal);
      return { status: "recorded", completedAt: now };
    },
    applyApproval: async (input) => {
      const sc = servedOf(input.attemptId);
      sc.approvalCalls = (sc.approvalCalls ?? 0) + 1;
      if (!input.currentAuthority || !sc.authority) return { status: "withheld", reason: "authority revoked" } as const;
      return { status: "applied", effectId: input.attemptId } as const;
    },
  },
  loadApprovalEvidence: async () => ({
    currentPrHeadSha: SHA,
    findingDispositions: [{ findingKey: "finding-1", disposition: "addressed" as const }],
    policyAllows: true, dispositionsComplete: true,
  }),
  runnerRegistration: (attempt) => {
    const sc = servedOf(attempt.attemptId);
    return {
      readUri: async () => {
        // A focused registration-cancel scenario holds the first attempt here so the cancel
        // arrives while the runner's port is still being reached.
        if (sc.registrationGate) await sc.registrationGate.wait();
        return sc.runnerUri;
      },
      readContainerState: () => sc.status,
      register: async (uri, name) => {
        sc.contractLog.push("register");
        if (sc.rejected) return { ok: false, reason: "rejected", status: 400 };
        const result = await registerRunnerDeployment(uri, name, { adminBaseUrl: sc.adminUrl });
        if (result.ok) sc.deploymentId = result.deploymentId;
        return result;
      },
    };
  },
  removeRunnerDeployment: async (deploymentId) => {
    const sc = [...servedScenarios.values()].find((candidate) => candidate.deploymentId === deploymentId);
    if (!sc) throw new Error("missing registered served runner");
    sc.contractLog.push("remove-deployment");
    await removeDeployment(deploymentId, { adminBaseUrl: sc.adminUrl });
  },
  markStarted: async (attempt) => {
    const sc = servedOf(attempt.attemptId);
    sc.contractLog.push("mark-started");
    if (!sc.startedGate) return;
    sc.startedGateReachedAt = Date.now();
    await sc.startedGate.wait();
  },
  acceptReviewFixResult: async ({ dispatchId }): Promise<HandleRunnerResultOutput> => {
    const sc = servedOf(dispatchId);
    sc.contractLog.push("accept-result");
    // A persistence failure is not the 503 answer: the step uses its three attempts and then the
    // workflow's cleanup path, never a retry loop that holds the reservation.
    if (sc.intakeThrows) throw new Error("injected intake persistence failure");
    return sc.intakeFails
      ? { status: 503, body: { error: "reviewfix_result_intake_unavailable" } }
      : { status: 200, body: { acknowledged: true, outcome: "stored", retryable: false } };
  },
  closeJobRow: async (attemptId, terminal) => {
    const sc = servedOf(attemptId);
    sc.contractLog.push("finish");
    sc.closeJobRowTerms?.push(terminal);
    if (closeJobRowGate) await closeJobRowGate.wait();
  },
  readPrHeadSha: async () => {
    headReadCalls++;
    if (headReadFault) throw new Error("PR head unavailable");
    return SHA;
  },
  servedBootstrapMs: 1_000,
  servedRegistrationTickMs: 50,
  runStatusTickMs: 50,
});

describe("ReviewFixAttempt served runner contract", () => {
  let environments: Map<string, RestateEnvironment>;
  beforeAll(async () => { environments = await startVariants([servedWorkflow]); }, 120_000);
  afterAll(async () => { if (environments) await stopAll(environments); });

  const servedAdapter: ServedRunnerAdapter = {
    name: "ReviewFixAttempt",
    service: "ReviewFixAttempt",
    intakePolicy: "release",
    cancelResolves: true,
    tokenSentinels: ["ghs_servedreviewfix0123456789"],
    resultBody: (ctx) => ({
      phase: "implementation", outcome: "success", comments: [], exitCode: 0,
      reviewFix: {
        version: 1, attemptId: ctx.key, installationId: 7,
        repository: "BuildDownAI/AI-Implement", prNumber: 42,
        deadlineAt: Date.now() + 240_000,
        executionBackend: ctx.backend, outputCommit: SHA,
      },
      invocations: seedUsage(ctx.key, 12, 1, [1]).records,
    }),
    start(ctx: ServedRunnerContext): ServedRunnerHandle {
      const { key, backend, scenario, env } = ctx;
      const startedGate = scenario === "deadline" ? gate("served review-fix started") : undefined;
      const sc: ServedReviewFixScenario = {
        backend, adminUrl: env.adminAPIBaseUrl(),
        deadlineAt: Date.now() + (scenario === "deadline" ? 5_000 : 240_000),
        runnerUri: null, status: scenario === "exited" ? "ended" : "started",
        rejected: false, intakeFails: false, authority: true, contractLog: [], startedGate, credentials: ctx.credentials,
      };
      if (scenario === "intake-failure") sc.intakeFails = true;
      if (scenario === "rejected") { sc.runnerUri = "http://127.0.0.1:1"; sc.rejected = true; }
      else if (scenario !== "exited" && scenario !== "bootstrap-timeout") sc.runnerUri = ctx.runnerUri;
      servedScenarios.set(key, sc);
      seedUsage(key, 12, 1, [1]);
      const raw = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key, "run", { attemptId: key });
      raw.catch(() => undefined);
      // The contract reads `reason`; the workflow's completion carries its terminal verdict and
      // approval instead, so the adapter derives the reason from the journaled release call.
      const done = raw.then(() => ({ reason: servedReleaseReason(key) }));
      return {
        runId: `run-${key}`,
        done,
        attach: () => attachWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key),
        read: async () => {
          const rows = await queryInvocations(env.adminAPIBaseUrl(),
            `target_service_name = 'ReviewFixAttempt' AND target_service_key = '${key}' AND target_handler_name = 'run'`);
          if (rows.length !== 1) return { step: null };
          const names = await journalEntryNames(env.adminAPIBaseUrl(), String(rows[0].id));
          return { step: names.includes("runner-started") ? "wait" : null };
        },
        totalDeadlineMs: scenario === "deadline" ? 5_000 : 0,
        startedStepReachedAt: () => sc.startedGateReachedAt ?? 0,
        awaitStartedStep: async () => { await startedGate!.reached(); },
        releaseStartedStep: () => { startedGate!.release(); },
        tickMs: 50,
        longWaitThresholdMs: 300,
        seedModelCall: async () => {
          const record = seedUsage(key, 12, 1, [1]).records[0];
          await callWorkflow(env.baseUrl(), "ReviewFixAttempt", key, "recordInvocation", record);
        },
        storedModelCalls: () => storedRows(key).length,
        storedResult: () => false,
      } satisfies ServedRunnerHandle;
    },
    calls: (key) => [...servedOf(key).contractLog],
  };

  registerServedRunnerContract(servedAdapter, (label) => {
    const env = environments.get(label);
    if (!env) throw new Error(`missing Restate variant ${label}`);
    return env;
  });

  /** A raw `Runner_<key>` endpoint that answers one fixed body (or never settles), for the focused tests. */
  async function startRawRunner(key: string, body: unknown, hold = false): Promise<{ uri: string; close: () => Promise<void> }> {
    const service = restate.service({
      name: `Runner_${key}`,
      options: { retryPolicy: RUNNER_SERVICE_RETRY_POLICY, explicitCancellation: true, inactivityTimeout: 60_000, abortTimeout: 120_000 },
      handlers: {
        run: async (ctx: restate.Context) => {
          if (hold) {
            // A held call must observe cancellation, or the workflow's `endServedRunner` settle
            // wait would run to its ten-minute margin instead of ending the test.
            const cancellation = (): restate.RestatePromise<never> =>
              (ctx as unknown as restate.internal.ContextInternal).cancellation().map((): never => {
                throw new restate.TerminalError("Cancelled", { errorCode: 409 });
              });
            await restate.RestatePromise.race([ctx.sleep(3_600_000), cancellation()]);
          }
          return body;
        },
      },
    });
    const sessions = new Set<http2.ServerHttp2Session>();
    const server = http2.createServer(createEndpointHandler({ services: [service] }));
    server.on("session", (session) => { sessions.add(session); session.on("close", () => sessions.delete(session)); });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const port = (server.address() as { port: number }).port;
    return {
      uri: `http://127.0.0.1:${port}`,
      close: async () => { await new Promise<void>((resolve) => { server.close(() => resolve()); for (const session of sessions) session.destroy(); }); },
    };
  }

  function seedFocusedScenario(
    key: string,
    env: RestateEnvironment,
    runnerUri: string | null,
    overrides: Partial<ServedReviewFixScenario> = {},
  ): ServedReviewFixScenario {
    const sc: ServedReviewFixScenario = {
      backend: "local-docker", adminUrl: env.adminAPIBaseUrl(), deadlineAt: Date.now() + 240_000,
      runnerUri, status: "started", rejected: false, intakeFails: false, authority: true, contractLog: [],
      closeJobRowTerms: [], outcomeTerms: [], approvalCalls: 0, ...overrides,
    };
    servedScenarios.set(key, sc);
    return sc;
  }

  async function runCommandNames(env: RestateEnvironment, key: string): Promise<string[]> {
    const rows = await queryInvocations(env.adminAPIBaseUrl(),
      `target_service_name = 'ReviewFixAttempt' AND target_service_key = '${key}' AND target_handler_name = 'run'`);
    if (rows.length !== 1) return [];
    return journalEntryNames(env.adminAPIBaseUrl(), String(rows[0].id));
  }

  /** The wake-up times of the run invocation's journaled sleeps, from one clock (the SDK's). */
  async function sleepWakeTimes(env: RestateEnvironment, key: string): Promise<number[]> {
    const rows = await queryInvocations(env.adminAPIBaseUrl(),
      `target_service_name = 'ReviewFixAttempt' AND target_service_key = '${key}' AND target_handler_name = 'run'`);
    if (rows.length !== 1) return [];
    return (await journalEntries(env.adminAPIBaseUrl(), String(rows[0].id)))
      .filter((entry) => entry.entry_type === "Command: Sleep")
      .map((entry) => (JSON.parse(String(entry.entry_json)) as { Command: { Sleep: { wake_up_time: number } } })
        .Command.Sleep.wake_up_time);
  }

  /** The largest gap between two journaled sleep wake-ups; a loop that races an already-resolved
   *  cancel creates its sleeps in one burst, so its largest gap is tiny. */
  function largestSleepGap(wakes: number[]): number {
    const sorted = [...wakes].sort((a, b) => a - b);
    let largest = 0;
    for (let index = 1; index < sorted.length; index++) largest = Math.max(largest, sorted[index] - sorted[index - 1]);
    return largest;
  }

  it.each(VARIANTS.map(([label]) => label))("a PR-head read that exhausts its attempts fails the served run without approving (%s)", async (label) => {
    const env = environments.get(label)!;
    const key = `served-head-failure-${label}-${randomUUID()}`;
    const body = { ...(servedAdapter.resultBody({ backend: "local-docker", scenario: "normal", key, env, runnerUri: "" }) as object), exitCode: 0 };
    const runner = await startRawRunner(key, body);
    const sc = seedFocusedScenario(key, env, runner.uri);
    headReadFault = "throw";
    headReadCalls = 0;
    try {
      const done = await callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key, "run", { attemptId: key });
      expect(done).toMatchObject({ status: "finalized", terminal: { status: "failed" }, approval: "not_applicable" });
      expect(headReadCalls).toBe(3);
      expect(sc.contractLog.filter((call) => call === "release:finalized")).toHaveLength(1);
      expect(sc.contractLog).toContain("finish");
      const names = await runCommandNames(env, key);
      expect(names).toContain("read-pr-head");
      expect(names).not.toContain("apply-approval-once");
    } finally {
      headReadFault = undefined;
      await runner.close();
    }
  }, 30_000);

  it.each(VARIANTS.map(([label]) => label))("replays a journaled PR-head read without a second request (%s)", async (label) => {
    const env = environments.get(label)!;
    const key = `served-head-replay-${label}-${randomUUID()}`;
    const body = { ...(servedAdapter.resultBody({ backend: "local-docker", scenario: "normal", key, env, runnerUri: "" }) as object), exitCode: 0 };
    const runner = await startRawRunner(key, body);
    seedFocusedScenario(key, env, runner.uri);
    const closeGate = gate("served job row held after the head read");
    closeJobRowGate = closeGate;
    headReadCalls = 0;
    const running = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key, "run", { attemptId: key });
    running.catch(() => undefined);
    try {
      // The head read is journaled before the row-close step blocks, so a restart now replays
      // the recorded value rather than asking GitHub again.
      await eventually(() => headReadCalls === 1 && servedOf(key).contractLog.includes("finish"), Boolean,
        { timeoutMs: 20_000, label: "head read journaled and row close gated" });
      await env.startedRestateServer.restart();
      closeGate.release();
      const done = await attachWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key);
      expect(done).toMatchObject({ status: "finalized", terminal: { status: "succeeded", outputCommit: SHA }, approval: "applied" });
      expect(headReadCalls).toBe(1);
      const names = await runCommandNames(env, key);
      expect(names.filter((name) => name === "read-pr-head")).toHaveLength(1);
    } finally {
      closeJobRowGate = undefined;
      closeGate.release();
      await runner.close();
    }
  }, 60_000);

  it.each(VARIANTS.map(([label]) => label))("a served intake persistence failure stops the runner, removes the deployment and releases once (%s)", async (label) => {
    const env = environments.get(label)!;
    const key = `served-intake-error-${label}-${randomUUID()}`;
    const body = { ...(servedAdapter.resultBody({ backend: "local-docker", scenario: "normal", key, env, runnerUri: "" }) as object), exitCode: 0 };
    const runner = await startRawRunner(key, body);
    const sc = seedFocusedScenario(key, env, runner.uri, { intakeThrows: true });
    try {
      const done = await callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key, "run", { attemptId: key });
      // A persistence error is not the 503 answer: the step uses its three attempts, then the run
      // takes the unusable-answer path instead of leaving the reservation held.
      expect(done).toMatchObject({ status: "finalized", terminal: { status: "failed" }, approval: "not_applicable" });
      expect(sc.contractLog.filter((call) => call === "accept-result")).toHaveLength(3);
      expect(sc.contractLog.filter((call) => call === "stop").length).toBeGreaterThanOrEqual(1);
      expect(sc.contractLog.filter((call) => call === "finish")).toHaveLength(1);
      expect(sc.contractLog.filter((call) => call === "remove-deployment")).toHaveLength(1);
      expect(sc.contractLog.filter((call) => call === "release:finalized")).toHaveLength(1);
    } finally {
      await runner.close();
    }
  }, 30_000);

  it.each(VARIANTS.map(([label]) => label))("a malformed served answer stops the runner, removes the deployment and releases once (%s)", async (label) => {
    const env = environments.get(label)!;
    const key = `served-malformed-${label}-${randomUUID()}`;
    // A null body has no `reviewFix` marker and makes `toRecordedUsage` throw; the served run must
    // still take the unusable-answer path rather than escaping with no cleanup.
    const runner = await startRawRunner(key, null);
    const sc = seedFocusedScenario(key, env, runner.uri);
    try {
      const done = await callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key, "run", { attemptId: key });
      expect(done).toMatchObject({ status: "finalized", terminal: { status: "failed" }, approval: "not_applicable" });
      expect(sc.contractLog.filter((call) => call === "accept-result")).toHaveLength(0);
      expect(sc.contractLog.filter((call) => call === "stop").length).toBeGreaterThanOrEqual(1);
      expect(sc.contractLog.filter((call) => call === "finish")).toHaveLength(1);
      expect(sc.contractLog.filter((call) => call === "remove-deployment")).toHaveLength(1);
      expect(sc.contractLog.filter((call) => call === "release:finalized")).toHaveLength(1);
    } finally {
      await runner.close();
    }
  }, 30_000);

  it.each(VARIANTS.map(([label]) => label))("a served answer marked for another attempt is not stored and cleans up once (%s)", async (label) => {
    const env = environments.get(label)!;
    const key = `served-foreign-marker-${label}-${randomUUID()}`;
    // The marker is otherwise valid but names a different attempt. The web callback refuses that
    // before it stores anything; the served path must refuse it before the intake too, or
    // `recordResult` would store the result under the attempt the marker names.
    const base = servedAdapter.resultBody({ backend: "local-docker", scenario: "normal", key, env, runnerUri: "" }) as {
      reviewFix: Record<string, unknown>;
    };
    const body = { ...base, exitCode: 0, reviewFix: { ...base.reviewFix, attemptId: `${key}-other` } };
    const runner = await startRawRunner(key, body);
    const sc = seedFocusedScenario(key, env, runner.uri);
    try {
      const done = await callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key, "run", { attemptId: key });
      expect(done).toMatchObject({ status: "finalized", terminal: { status: "failed" }, approval: "not_applicable" });
      expect(sc.contractLog.filter((call) => call === "accept-result")).toHaveLength(0);
      expect(sc.contractLog.filter((call) => call === "stop").length).toBeGreaterThanOrEqual(1);
      expect(sc.contractLog.filter((call) => call === "finish")).toHaveLength(1);
      expect(sc.contractLog.filter((call) => call === "remove-deployment")).toHaveLength(1);
      expect(sc.contractLog.filter((call) => call === "release:finalized")).toHaveLength(1);
      const names = await runCommandNames(env, key);
      expect(names).not.toContain("accept-served-runner-result");
      expect(names).not.toContain("apply-approval-once");
    } finally {
      await runner.close();
    }
  }, 30_000);

  it.each(VARIANTS.map(([label]) => label))("a first stop that fails is requested again in the next round (%s)", async (label) => {
    const env = environments.get(label)!;
    const key = `served-stop-retry-${label}-${randomUUID()}`;
    const body = { ...(servedAdapter.resultBody({ backend: "local-docker", scenario: "normal", key, env, runnerUri: "" }) as object), exitCode: 0 };
    const runner = await startRawRunner(key, body);
    const sc = seedFocusedScenario(key, env, runner.uri, { firstStopFails: true });
    try {
      const done = await callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key, "run", { attemptId: key });
      expect(done).toMatchObject({ status: "finalized", terminal: { status: "succeeded", outputCommit: SHA }, approval: "applied" });
      // The first stop answers `unknown`; the second round's stop is what the backend confirms.
      expect(sc.contractLog.filter((call) => call === "stop")).toHaveLength(2);
      expect(sc.contractLog.filter((call) => call === "remove-deployment")).toHaveLength(1);
      expect(sc.contractLog.filter((call) => call === "release:finalized")).toHaveLength(1);
      const names = await runCommandNames(env, key);
      expect(names).toContain("cancel-served-worker-0");
      expect(names).toContain("cancel-served-worker-1");
    } finally {
      await runner.close();
    }
  }, 30_000);

  it.each(VARIANTS.map(([label]) => label))("a Restate cancel of a served attempt records cancelled (%s)", async (label) => {
    const env = environments.get(label)!;
    const key = `served-restate-cancel-${label}-${randomUUID()}`;
    const runner = await startRawRunner(key, null, true);
    const sc = seedFocusedScenario(key, env, runner.uri);
    try {
      const running = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key, "run", { attemptId: key });
      running.catch(() => undefined);
      await eventually(() => runCommandNames(env, key), (names) => names.includes("runner-started"),
        { timeoutMs: 20_000, label: "the served runner started" });
      await cancelInvocation(env.adminAPIBaseUrl(), await runInvocationId(env, key));
      const done = await attachWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key);
      expect(done).toMatchObject({ status: "finalized", terminal: { status: "cancelled" }, approval: "not_applicable" });
      expect(sc.contractLog.filter((call) => call === "release:cancelled")).toHaveLength(1);
      expect(sc.contractLog.filter((call) => call === "remove-deployment")).toHaveLength(1);
    } finally {
      await runner.close();
    }
  }, 30_000);

  it.each(VARIANTS.map(([label]) => label))("a Restate cancel before a served result's stop is confirmed withholds approval and releases as cancelled (%s)", async (label) => {
    const env = environments.get(label)!;
    const key = `served-result-restate-cancel-${label}-${randomUUID()}`;
    const body = { ...(servedAdapter.resultBody({ backend: "local-docker", scenario: "normal", key, env, runnerUri: "" }) as object), exitCode: 0 };
    const runner = await startRawRunner(key, body);
    // Four unconfirmed rounds keep the workflow in its stop loop long enough to cancel and to
    // repeat the cancel during later rounds.
    const sc = seedFocusedScenario(key, env, runner.uri, { unconfirmedStopRounds: 4 });
    try {
      const running = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key, "run", { attemptId: key });
      running.catch(() => undefined);
      await eventually(() => sc.inspectCalls ?? 0, (calls) => calls >= 1,
        { timeoutMs: 20_000, label: "the first unconfirmed stop round" });
      await cancelInvocation(env.adminAPIBaseUrl(), await runInvocationId(env, key));
      // Repeat the cancel while later stop rounds stay unconfirmed. Once the first cancel is seen,
      // each round must pause on a plain sleep instead of racing the resolved cancellation.
      await eventually(() => sc.inspectCalls ?? 0, (calls) => calls >= 2,
        { timeoutMs: 20_000, label: "the second stop round" });
      await cancelInvocationIfLive(env.adminAPIBaseUrl(), await runInvocationId(env, key));
      await eventually(() => sc.inspectCalls ?? 0, (calls) => calls >= 3,
        { timeoutMs: 20_000, label: "the third stop round" });
      await cancelInvocationIfLive(env.adminAPIBaseUrl(), await runInvocationId(env, key));

      const done = await running;
      // The original successful terminal stays recorded; only the approval and release change.
      expect(done).toEqual({
        status: "finalized", terminal: { status: "succeeded", outputCommit: SHA }, approval: "not_applicable",
      });
      expect(sc.inspectCalls).toBe(5);
      expect(sc.approvalCalls ?? 0).toBe(0);
      expect(sc.outcomeTerms).toEqual([{ status: "succeeded", outputCommit: SHA }]);
      expect(sc.closeJobRowTerms).toEqual([{ status: "succeeded", outputCommit: SHA }]);
      expect(sc.contractLog.filter((call) => call.startsWith("release:"))).toEqual(["release:cancelled"]);
      const names = await runCommandNames(env, key);
      expect(names.filter((name) => name === "revoke-served-restate-cancel")).toHaveLength(1);
      expect(names).not.toContain("apply-approval-once");
      expect(names).not.toContain("check-final-authority");
      // No fast loop: the sleeps after the first cancel are spaced by the inspection interval,
      // so their journaled wake-up times span whole seconds rather than one burst.
      expect(largestSleepGap(await sleepWakeTimes(env, key))).toBeGreaterThanOrEqual(500);
    } finally {
      await runner.close();
    }
  }, 60_000);

  it.each(VARIANTS.map(([label]) => label))("the cancel handler before a served result's stop is confirmed withholds approval and releases as cancelled (%s)", async (label) => {
    const env = environments.get(label)!;
    const key = `served-result-handler-cancel-${label}-${randomUUID()}`;
    const body = { ...(servedAdapter.resultBody({ backend: "local-docker", scenario: "normal", key, env, runnerUri: "" }) as object), exitCode: 0 };
    const runner = await startRawRunner(key, body);
    const sc = seedFocusedScenario(key, env, runner.uri, { unconfirmedStopRounds: 3 });
    try {
      const running = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key, "run", { attemptId: key });
      running.catch(() => undefined);
      await eventually(() => sc.inspectCalls ?? 0, (calls) => calls >= 1,
        { timeoutMs: 20_000, label: "the first unconfirmed stop round" });
      await callWorkflow(env.baseUrl(), "ReviewFixAttempt", key, "cancel", { attemptId: key });

      const done = await running;
      // The handler revoked authority, so the present code withholds approval but releases as
      // `finalized`; the stop loop must also release as `cancelled`.
      expect(done).toEqual({
        status: "finalized", terminal: { status: "succeeded", outputCommit: SHA }, approval: "not_applicable",
      });
      expect(sc.approvalCalls ?? 0).toBe(0);
      expect(sc.outcomeTerms).toEqual([{ status: "succeeded", outputCommit: SHA }]);
      expect(sc.closeJobRowTerms).toEqual([{ status: "succeeded", outputCommit: SHA }]);
      expect(sc.contractLog.filter((call) => call.startsWith("release:"))).toEqual(["release:cancelled"]);
      const names = await runCommandNames(env, key);
      // The handler already revoked authority, so the main workflow adds no revoke step.
      expect(names).not.toContain("revoke-served-restate-cancel");
      expect(names).not.toContain("apply-approval-once");
    } finally {
      await runner.close();
    }
  }, 60_000);

  /**
   * A served fix cancelled while its runner registration still runs. The registration gate
   * holds the first URI read, so the cancel arrives before the registration reaches its
   * runner. Each outcome the registration can produce — the bootstrap timeout, a rejection,
   * and a success — must end as `cancelled`, not as the failure that outcome would otherwise
   * produce. The success case is the one a later change can regress silently: without the
   * post-registration check it still ends `cancelled`, but only after it marks the runner
   * started and enters the wait.
   */
  const registrationCancelCases = VARIANTS.flatMap(([label]) =>
    (["timeout", "rejected", "success"] as const).flatMap((outcome) =>
      (["handler", "restate"] as const).map((cancel) => ({ label, outcome, cancel })),
    ),
  );

  it.each(registrationCancelCases)(
    "a served fix cancelled during registration ends cancelled ($label, $outcome, $cancel)",
    async ({ label, outcome, cancel }) => {
      const env = environments.get(label)!;
      const key = `served-registration-cancel-${outcome}-${cancel}-${randomUUID()}`;
      // Only a successful registration opens a call; the runner is held so that call stays
      // live until the workflow cancels it. A rejected registration never reaches the network.
      const runner = outcome === "success" ? await startRawRunner(key, null, true) : undefined;
      const runnerUri = outcome === "timeout" ? null : runner?.uri ?? "http://127.0.0.1:1";
      const registrationGate = gate(`served registration of ${key}`);
      const sc = seedFocusedScenario(key, env, runnerUri, {
        registrationGate,
        ...(outcome === "rejected" ? { rejected: true } : {}),
      });
      const running = callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key, "run", { attemptId: key });
      running.catch(() => undefined);
      try {
        // Parked inside the first journaled registration attempt: the runner's port is still
        // being reached, and nothing has been registered or called yet.
        await registrationGate.reached({ timeoutMs: 20_000 });
        if (cancel === "handler") {
          await callWorkflow(env.baseUrl(), "ReviewFixAttempt", key, "cancel", { attemptId: key });
        } else {
          await cancelInvocation(env.adminAPIBaseUrl(), await runInvocationId(env, key));
        }
        registrationGate.release();

        const done = await running;
        expect(done).toEqual({ status: "finalized", terminal: { status: "cancelled" }, approval: "not_applicable" });
        expect(sc.closeJobRowTerms).toEqual([{ status: "cancelled" }]);
        expect(sc.outcomeTerms).toEqual([{ status: "cancelled" }]);
        expect(sc.contractLog.filter((call) => call.startsWith("release:"))).toEqual(["release:cancelled"]);
        expect(sc.contractLog.filter((call) => call === "stop").length).toBeGreaterThanOrEqual(1);
        expect(sc.contractLog.filter((call) => call === "accept-result")).toHaveLength(0);
        expect(sc.contractLog).not.toContain("mark-started");
        expect(sc.approvalCalls ?? 0).toBe(0);

        // The cancel wins over how the registration ended, so the run never reaches the wait.
        const names = await runCommandNames(env, key);
        expect(names).not.toContain("runner-started");
        expect(names).not.toContain("accept-served-runner-result");
        expect(names).not.toContain("apply-approval-once");

        if (outcome === "success") {
          // The registered deployment is removed and the open call is cancelled. A cancelled
          // service call ends `completed` with the 409 as its failure, not as `cancelled`.
          expect(sc.deploymentId).toBeDefined();
          expect(sc.contractLog.filter((call) => call === "remove-deployment")).toHaveLength(1);
          const runId = await runInvocationId(env, key);
          await eventually(
            () => queryInvocations(env.adminAPIBaseUrl(),
              `target_service_name = 'Runner_${key}' AND target_handler_name = 'run' AND invoked_by_id = '${runId}'`),
            (rows) => rows.length === 1 && rows[0].completion_result === "failure"
              && String(rows[0].completion_failure ?? "").includes("Cancelled"),
            { label: `the cancelled runner call of ${key}` },
          );
        } else {
          expect(sc.deploymentId).toBeUndefined();
          expect(sc.contractLog.filter((call) => call === "remove-deployment")).toHaveLength(0);
        }

        // No registration outcome leaves a deployment behind.
        await eventually(
          async () => {
            const body = await (await fetch(`${env.adminAPIBaseUrl()}/deployments`)).json() as {
              deployments: Array<{ services: Array<{ name: string }> }>;
            };
            return body.deployments.flatMap((deployment) => deployment.services.map((service) => service.name));
          },
          (names) => !names.includes(`Runner_${key}`),
          { label: `no deployment for ${key}` },
        );
      } finally {
        registrationGate.release();
        await runner?.close();
      }
    },
    60_000,
  );

  it.each([false, true])("a served fix that lost its reservation stops its runner and closes its job row (stop throws: %s)", async (stopThrows) => {
    const env = environments.get("strict")!;
    const key = `served-not-owner-${stopThrows ? "throwing" : "normal"}-${randomUUID()}`;
    // No runner endpoint is needed: the launch is accepted, then the guarded binding answers
    // `not_owner`, as when an operator released the reservation during the launch.
    const sc = seedFocusedScenario(key, env, "http://127.0.0.1:1", { bindNotOwner: true, stopThrows });
    const done = await callWorkflow<ReviewFixAttemptCompletion>(env.baseUrl(), "ReviewFixAttempt", key, "run", { attemptId: key });
    expect(done).toEqual({ status: "not_owner" });
    // The stop is requested once even when it fails; the row still closes, and the released
    // reservation plus the failed row let the machine reaper remove the machine.
    expect(sc.stopCalls).toBe(1);
    expect(sc.closeJobRowTerms).toEqual([{ status: "failed", reason: "review-fix runner ended without a usable result" }]);
    expect(sc.outcomeTerms ?? []).toEqual([]);
    expect(sc.contractLog.filter((call) => call.startsWith("release:"))).toEqual([]);
    expect(sc.approvalCalls ?? 0).toBe(0);
    const names = await runCommandNames(env, key);
    expect(names).toContain("cancel-unowned-served-worker");
    expect(names).toContain("close-unowned-served-job-row");
  }, 30_000);
});
