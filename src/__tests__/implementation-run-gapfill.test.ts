import { beforeEach, expect, it, vi } from "vitest";
import { makeMapping, makeJob } from "./helpers/builders.js";
import { recordRechecks } from "./helpers/fixtures/setup-checks.js";
import type { ImplementationRunDependencies, ImplementationRunInput } from "../restate/implementation-run-workflow.js";
import type { ImplementationRunProductionInput } from "../restate/implementation-run-production.js";
vi.mock("../agent-run-preparation.js", async original => ({ ...await original<object>(), persistedPreparationState: vi.fn(() => "absent"), loadStoredSnapshot: vi.fn(() => null) }));
vi.mock("../backend-run.js", async () => ({
  classifyFlyMachine: vi.fn(async () => "started"),
  stopBackendRun: vi.fn(async () => true),
  destroyMachineRecorded: vi.fn(async () => {}),
  // The production composer now builds the serve readers through this helper (AII-2480).
  // Dynamic imports reach the mocked modules at call time, so the Fly readers still hit the
  // `getMachineRunnerAddress` and `classifyFlyMachine` doubles these composition tests assert on.
  servedRunnerReaders: (mode: string, id: string, readFlyConfig: () => { flySessionsToken: string | null; flySessionsApp: string | null }) =>
    mode === "fly-machines"
      ? {
          readUri: async () => {
            const { getMachineRunnerAddress } = await import("../fly-machines.js");
            const config = readFlyConfig();
            return getMachineRunnerAddress(config.flySessionsToken!, config.flySessionsApp!, id);
          },
          readContainerState: async () => {
            const { classifyFlyMachine } = await import("../backend-run.js");
            return classifyFlyMachine(readFlyConfig(), id);
          },
        }
      : { readUri: async () => null, readContainerState: async () => "started" },
}));
import { classifyFlyMachine, stopBackendRun, destroyMachineRecorded } from "../backend-run.js";
vi.mock("../repo-image.js", () => ({ resolveSessionImage: vi.fn() }));
import { resolveSessionImage } from "../repo-image.js";
const intents = vi.hoisted(() => new Map<string, unknown>());
// The ordinary launch path now persists its own recovery intent (AII-1555).
const ordinaryIntents = vi.hoisted(() => new Map<string, { snapshot: unknown; done: boolean }>());
vi.mock("../restate/implementation-launch-intent.js", () => ({ implementationIntentStore: () => ({
  readPreparation: (id: string) => ordinaryIntents.get(`preparation:${id}`)?.snapshot ?? null,
  writePreparation: (id: string, snapshot: unknown) => { if (!ordinaryIntents.has(`preparation:${id}`)) ordinaryIntents.set(`preparation:${id}`, { snapshot: structuredClone(snapshot), done: false }); },
  read: (id: string) => ordinaryIntents.get(id) ?? null,
  write: (id: string, snapshot: unknown) => { if (!ordinaryIntents.has(id)) ordinaryIntents.set(id, { snapshot: structuredClone(snapshot), done: false }); },
  accept: (id: string) => { const intent = ordinaryIntents.get(id); if (intent) Object.assign(intent.snapshot as object, { accepted: true }); },
  complete: (id: string) => { const intent = ordinaryIntents.get(id); if (intent) intent.done = true; },
  remove: (id: string) => ordinaryIntents.delete(id),
}) }));
// Composition tests isolate ownership; the SQLite integration cases below restore the real port.
vi.mock("../restate/implementation-run-owner.js", () => ({
  requireImplementationRunOwner: (input: ImplementationRunInput) => ({ input, generation: 3, createdAt: 1000, jobId: null, state: "launching" }),
  updateImplementationRunOwner: vi.fn(),
  readImplementationRunOwner: (id: string) => ordinaryIntents.get(`owner:${id}`)?.snapshot ?? null,
  releaseImplementationRunOwner: vi.fn(),
}));
const captured = vi.hoisted(() => ({ deps: undefined as unknown }));
vi.mock("../restate/implementation-run-workflow.js", async original => ({ ...await original<object>(), createImplementationRunWorkflow: (d: unknown) => { captured.deps = d; return {}; } }));
vi.mock("../dispatch-admission.js", () => ({ acquire: vi.fn(), read: vi.fn(), release: vi.fn(), releaseByDispatchId: vi.fn() }));
vi.mock("../dispatch-gate.js", () => ({ acquireDispatch: vi.fn() }));
vi.mock("../dispatch-breaker.js", () => ({ isParked: vi.fn(() => false) }));
vi.mock("../comment-gapfill-queue.js", async (importOriginal) => ({ rollupReviewExpectedHead: (await importOriginal<typeof import("../comment-gapfill-queue.js")>()).rollupReviewExpectedHead, MAX_COMMENT_GAPFILL_REFUSALS: (await importOriginal<typeof import("../comment-gapfill-queue.js")>()).MAX_COMMENT_GAPFILL_REFUSALS, getCommentGapfillLaunch: vi.fn((id: string) => intents.get(id) ?? null), stageCommentGapfillLaunch: vi.fn((id: string, value: unknown) => { if (!intents.has(id)) intents.set(id, JSON.parse(JSON.stringify(value))); }), confirmCommentGapfillLaunch: vi.fn((id: string) => { const intent = intents.get(id); if (intent) Object.assign(intent, { accepted: true }); }), rejectCommentGapfillLaunch: vi.fn((id: string, status: number) => intents.set(id, { ...intents.get(id) as object, rejected: { status } })), ROLLUP_REVIEW_COMMENTER: "ai-implement-rollup-review", CONFLICT_COMMENTER: "conflict", getCommentGapfillItem: vi.fn(), getCommentGapfillRefusal: vi.fn(() => null), recordCommentGapfillRefusal: vi.fn(), markCommentGapfillProcessed: vi.fn() }));
vi.mock("../comment-gapfill-drain.js", async original => ({ ...await original<typeof import("../comment-gapfill-drain.js")>(), firePrBudgetPark: vi.fn(async () => {}), buildCommentGapfillInstruction: vi.fn(() => "COMMENT-SENTINEL"), gapfillAccounting: vi.fn(async () => ({ trackerKind: "linear", issueUrl: "url" })), resolveManagedDecision: vi.fn() }));
vi.mock("../log.js", () => ({ appendLogIfAbsent: vi.fn(() => 7), getLatestDispatchForPr: vi.fn(), getLatestDispatchForIssueIdentifier: vi.fn(), getJobByDispatchId: vi.fn(), getClaimedRunIds: vi.fn(() => new Set([99])), updateJobPrUrl: vi.fn(), attachJobRunIdIfMissing: vi.fn(), updateJobRunId: vi.fn(), suppressStaleNotifications: vi.fn(), setJobMachineId: vi.fn(), updateJobStatus: vi.fn() }));
vi.mock("../github-app-auth.js", () => ({ getInstallationToken: vi.fn(async () => "TOKEN-SENTINEL"), getScopedInstallationToken: vi.fn(async () => ({ token: "TOKEN-SENTINEL" })) }));
vi.mock("../github.js", async original => ({ ...await original<object>(), dispatchWorkflow: vi.fn(), getWorkflowRunStatus: vi.fn(async () => null), cancelWorkflowRun: vi.fn(async () => true) }));
vi.mock("../workflow-probe.js", () => ({ resolveWorkflowCapabilities: vi.fn() }));
vi.mock("../gapfill-launch.js", () => ({ prepareGhaGapfillLaunch: vi.fn(), dispatchGhaGapfill: vi.fn(), dispatchFlyGapfill: vi.fn() }));
vi.mock("../dispatch-failure.js", () => ({ surfaceDispatchFailure: vi.fn() }));
vi.mock("../review-ledger-store.js", () => ({ listOpenReviewFindings: vi.fn(() => []) }));
vi.mock("../model-auth-runtime.js", () => ({ getModelAuthRuntime: vi.fn(() => ({})) }));
vi.mock("../managed-dispatch-auth.js", async original => ({ ...await original<object>(), settleLaunch: vi.fn(), prepareManagedDispatch: vi.fn(), refusalText: vi.fn(() => "held"), isManagedProject: vi.fn(() => false) }));
vi.mock("../runner-tokens.js", () => ({ mintLaunchTokens: vi.fn(() => ({ runToken: "TOKEN-SENTINEL", runProgressToken: "NONCE-SENTINEL" })), implementationTtlSeconds: () => 100 }));
vi.mock("../base-branch.js", async original => ({ ...await original<object>(), postBranchComment: vi.fn() }));
vi.mock("../dedup.js", () => ({ markDispatched: vi.fn() }));
import { createProductionImplementationRunServices, createImplementationFindExistingRun } from "../restate/implementation-run-production.js";
import { acquire, read } from "../dispatch-admission.js";
import { acquireDispatch } from "../dispatch-gate.js";
import { getCommentGapfillRefusal, recordCommentGapfillRefusal, getCommentGapfillItem, markCommentGapfillProcessed } from "../comment-gapfill-queue.js";
import { firePrBudgetPark, resolveManagedDecision, buildCommentGapfillInstruction, gapfillAccounting } from "../comment-gapfill-drain.js";
import { prepareGhaGapfillLaunch, dispatchGhaGapfill } from "../gapfill-launch.js";
import { appendLogIfAbsent, getLatestDispatchForPr, getLatestDispatchForIssueIdentifier, getJobByDispatchId, updateJobPrUrl, attachJobRunIdIfMissing, suppressStaleNotifications } from "../log.js";
import { surfaceDispatchFailure } from "../dispatch-failure.js";
import { isParked } from "../dispatch-breaker.js";
import { getModelAuthRuntime } from "../model-auth-runtime.js";
import { settleLaunch, type ManagedDispatchDecision } from "../managed-dispatch-auth.js";
import { getWorkflowRunStatus, cancelWorkflowRun } from "../github.js";
import { getInstallationToken } from "../github-app-auth.js";
import { mintLaunchTokens } from "../runner-tokens.js";
import { postBranchComment } from "../base-branch.js";
import { markDispatched } from "../dedup.js";
import { listOpenReviewFindings } from "../review-ledger-store.js";
vi.mock("../config.js", async original => ({ ...await original<object>(), getMappings: vi.fn(() => ({})) }));
vi.mock("../local-gapfill.js", () => ({ dispatchLocalGapfill: vi.fn() }));
vi.mock("../fly-machines.js", async original => ({ ...await original<object>(), listMachines: vi.fn(async () => []), getMachineRunnerAddress: vi.fn(async () => "http://runner.internal:9080") }));
vi.mock("../local-docker.js", async original => ({ ...await original<object>(), findLocalContainerIdByName: vi.fn(async () => null) }));
import { dispatchFlyGapfill } from "../gapfill-launch.js";
import { dispatchLocalGapfill } from "../local-gapfill.js";
import { listMachines, getMachineRunnerAddress } from "../fly-machines.js";
import { findLocalContainerIdByName } from "../local-docker.js";
import { setJobMachineId } from "../log.js";
import { isManagedProject } from "../managed-dispatch-auth.js";
const mapping = makeMapping({ owner: "Org", repo: "repo" });
const run: ImplementationRunInput = { dispatchId: "dispatch", issueId: "issue", issueIdentifier: "ENG-1", teamKey: "ENG", backend: "github-actions", maxJobMinutes: 90, launchContext: {}, gapFill: { queueItemId: 1, repository: "Org/repo", installationId: "123", prNumber: 42, prDispatchBudget: 5, humanRequested: true } };
let d: ImplementationRunDependencies;
let input: ImplementationRunProductionInput;
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listMachines).mockReset().mockResolvedValue([]);
  vi.mocked(findLocalContainerIdByName).mockReset().mockResolvedValue(null);
  vi.mocked(resolveSessionImage).mockReset().mockResolvedValue({ image: "paired-image", source: "default" });
  intents.clear();
  ordinaryIntents.clear();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ workflow_runs: [] }) })));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(isParked).mockReturnValue(false);
  vi.mocked(acquire).mockReturnValue({ ok: true } as never);
  vi.mocked(read).mockReturnValue({ generation: 3, releasedAt: null } as never);
  vi.mocked(getCommentGapfillItem).mockReturnValue({ id: 1, instruction: "COMMENT-SENTINEL", owner: "Org", repo: "repo", prNumber: 42, commenter: "human", status: "pending" } as never);
  vi.mocked(resolveManagedDecision).mockResolvedValue({ kind: "legacy" });
  vi.mocked(prepareGhaGapfillLaunch).mockResolvedValue({ contract: "envelope", runnerImage: undefined, inputs: { token: "TOKEN-SENTINEL" } });
  vi.mocked(dispatchGhaGapfill).mockResolvedValue({ success: true, status: 200, runId: 88 });
  vi.mocked(getJobByDispatchId).mockReturnValue(null);
  vi.mocked(getLatestDispatchForPr).mockReturnValue(null);
  vi.mocked(getLatestDispatchForIssueIdentifier).mockReturnValue(null);
  input = { config: { githubAppId: "app", githubAppPrivateKey: "key", runnerCallbackBaseUrl: "callback", runnerTokenSecret: "secret" }, getMapping: () => mapping,
    resolveProvider: vi.fn(async () => ({ findByKey: vi.fn(async () => null) })), resolveRunnerImage: vi.fn(), postDispatch: vi.fn(), finalizeImplementation: vi.fn(), remediateStuckJob: vi.fn(), reportTerminalJob: vi.fn() } as unknown as ImplementationRunProductionInput;
  createProductionImplementationRunServices(input);
  d = captured.deps as ImplementationRunDependencies;
});
it("reserve admits with PR budget and Restate ownership", async () => {
  expect(await d.reserve(run)).toBe(true);
  expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ kind: "gap-fill", scope: { kind: "pr", issueId: "issue", installationId: "123", repository: "Org/repo", prNumber: 42 }, lifecycleOwner: { kind: "restate", attemptId: "dispatch" }, prDispatchBudget: 5, humanRequested: true, parked: false, cap: mapping.maxInProgressAiIssues }));
});
it.each([[], [88]].flatMap(ids => ["retargeted owner", "retargeted repo", "missing mapping", "missing queue", "queue owner", "queue repo", "queue PR", "input repository", "input PR"].map(mismatch => ({ ids, mismatch }))))("reserve → find → launch rejects $mismatch with listing $ids before credentials", async ({ ids, mismatch }) => {
  expect(await d.reserve(run)).toBe(true);
  if (mismatch.startsWith("retargeted") || mismatch === "missing mapping") {
    input.getMapping = () => mismatch === "missing mapping" ? undefined : { ...mapping,
      ...(mismatch === "retargeted owner" ? { owner: "Other" } : { repo: "other" }) };
  }
  createProductionImplementationRunServices(input);
  d = captured.deps as ImplementationRunDependencies;
  const item = vi.mocked(getCommentGapfillItem).getMockImplementation()!(1)!;
  if (mismatch.startsWith("queue")) vi.mocked(getCommentGapfillItem).mockReturnValue({ ...item,
    ...(mismatch === "queue owner" ? { owner: "Other" } : mismatch === "queue repo" ? { repo: "other" } : { prNumber: 43 }) });
  const request = { ...run, gapFill: { ...run.gapFill!,
    ...(mismatch === "input repository" ? { repository: "Other/repo" } : mismatch === "input PR" ? { prNumber: 43 } : {}) } };
  if (mismatch === "missing queue") vi.mocked(getCommentGapfillItem).mockReturnValue(null);
  runs(ids);
  const existing = await d.findExistingRun(request, 1999);
  expect(existing).toBeNull();
  const result = existing === null ? await d.launch(request) : { outcome: "accepted", jobId: existing };
  expect(result).toEqual({ outcome: "rejected" });
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, "failed");
  expect(resolveManagedDecision).not.toHaveBeenCalled();
  expect(prepareGhaGapfillLaunch).not.toHaveBeenCalled();
  expect(mintLaunchTokens).not.toHaveBeenCalled();
  expect(getInstallationToken).not.toHaveBeenCalled();
  expect(dispatchGhaGapfill).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(appendLogIfAbsent).not.toHaveBeenCalled();
  expect(intents.size).toBe(0);
  expect(JSON.stringify(result)).not.toMatch(/TOKEN-SENTINEL|NONCE-SENTINEL|COMMENT-SENTINEL/);
});
it("first launch accepts GitHub repository casing differences", async () => {
  input.getMapping = () => ({ ...mapping, owner: "ORG", repo: "REPO" });
  createProductionImplementationRunServices(input);
  d = captured.deps as ImplementationRunDependencies;
  vi.mocked(getCommentGapfillItem).mockReturnValue({ ...vi.mocked(getCommentGapfillItem).getMockImplementation()!(1)!, owner: "org", repo: "Repo" });
  expect(await d.reserve(run)).toBe(true);
  expect(await d.findExistingRun(run, 1999)).toBeNull();
  expect(await d.launch(run)).toEqual({ outcome: "accepted", jobId: "88" });
});
it.each(["parked", "budget_exhausted", "occupied", "at_capacity"])("reserve refusal %s restores pending", async reason => {
  vi.mocked(acquire).mockReturnValue({ ok: false, reason } as never);
  expect(await d.reserve(run)).toEqual({ ok: false, reason });
  expect(recordCommentGapfillRefusal).toHaveBeenCalledWith(1, reason, run.dispatchId);
  if (reason === "budget_exhausted") {
    expect(firePrBudgetPark).toHaveBeenCalledWith(expect.anything(), expect.anything(), "issue", { project: "ENG", identifier: "ENG-1" }, "Org", "repo", 42, 5);
  }
});
it.each(["probe", "token", "managed"])("prep %s failure fails the queue and settles rejected", async source => {
  if (source === "probe") vi.mocked(prepareGhaGapfillLaunch).mockRejectedValueOnce(new Error("probe"));
  if (source === "token") vi.mocked(getInstallationToken).mockRejectedValueOnce(new Error("token"));
  if (source === "managed") vi.mocked(resolveManagedDecision).mockRejectedValueOnce(new Error("managed"));
  expect(await d.launch(run)).toEqual({ outcome: "rejected" });
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, "failed");
  expect(settleLaunch).toHaveBeenCalledWith({ kind: "legacy" }, "rejected", expect.anything());
});
it("managed hold restores pending", async () => {
  vi.mocked(resolveManagedDecision).mockResolvedValueOnce(null);
  expect(await d.launch(run)).toEqual({ outcome: "rejected" });
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, "pending");
  expect(dispatchGhaGapfill).not.toHaveBeenCalled();
});
it("dispatch success records only gap-analysis comment bookkeeping", async () => {
  expect(await d.launch(run)).toEqual({ outcome: "accepted", jobId: "88" });
  expect(appendLogIfAbsent).toHaveBeenCalledWith(expect.objectContaining({ phase: "gap-analysis", trigger: "comment", dispatchId: "dispatch", admissionGeneration: 3, contract: "envelope", executionMode: "github-actions", runnerMode: "default", trackerKind: "linear" }));
  expect(updateJobPrUrl).toHaveBeenCalledWith(7, "https://github.com/Org/repo/pull/42");
  expect(attachJobRunIdIfMissing).toHaveBeenCalledWith(7, 88);
  expect(suppressStaleNotifications).toHaveBeenCalledExactlyOnceWith("issue", 7);
  expect(markDispatched).not.toHaveBeenCalled();
  expect(input.postDispatch).not.toHaveBeenCalled();
  expect(postBranchComment).not.toHaveBeenCalled();
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, "dispatched");
  expect(mintLaunchTokens).toHaveBeenCalledWith(expect.objectContaining({ phase: "gap-analysis" }));
});
it("definite rejection surfaces failure and fails queue", async () => {
  vi.mocked(dispatchGhaGapfill).mockResolvedValueOnce({ success: false, status: 422, outcome: "rejected" });
  expect(await d.launch(run)).toEqual({ outcome: "rejected" });
  expect(surfaceDispatchFailure).toHaveBeenCalled();
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, "failed");
  expect(appendLogIfAbsent).not.toHaveBeenCalled();
});
it("ambiguous dispatch retains dispatched queue and records row", async () => {
  vi.mocked(dispatchGhaGapfill).mockResolvedValueOnce({ success: false, status: 503, outcome: "unknown" });
  expect(await d.launch(run)).toEqual({ outcome: "unknown" });
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, "dispatched");
  expect(appendLogIfAbsent).toHaveBeenCalled();
});
it("recorded run id wins", async () => {
  vi.mocked(getJobByDispatchId).mockReturnValueOnce(makeJob({ runId: 77 }));
  expect(await d.findExistingRun(run, 1000)).toBe("77");
  expect(fetch).not.toHaveBeenCalled();
});
function runs(ids: number[]) {
  vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ workflow_runs: ids.map(id => ({ id, display_title: "Claude AI Implementation — ENG-1", created_at: new Date(1000).toISOString() })) }) } as Response);
}
it("one unclaimed title match after floored time wins", async () => { runs([99, 88]); expect(await d.findExistingRun(run, 1999)).toBe("88"); });
it("no matching run returns null", async () => { runs([]); expect(await d.findExistingRun(run, 1000)).toBeNull(); });
it("multiple unclaimed matches throw", async () => { runs([88, 87]); await expect(d.findExistingRun(run, 1000)).rejects.toThrow("multiple"); });
it("absent gapFill preserves existing reserve calls", async () => {
  vi.mocked(acquireDispatch).mockReturnValueOnce({ ok: true } as never);
  expect(await d.reserve({ ...run, gapFill: undefined })).toBe(true);
  expect(acquire).not.toHaveBeenCalled();
  expect(acquireDispatch).toHaveBeenCalledWith({ dispatchId: "dispatch", issueId: "issue", issueIdentifier: "ENG-1", kind: "implementation", teamKey: "ENG", maxInProgressAiIssues: mapping.maxInProgressAiIssues, backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: "dispatch" } });
});
it("no deps result exposes token, nonce or comment text", async () => {
  const values = [await d.reserve(run), await d.findExistingRun(run, 1000), await d.launch(run), await d.readStatus(run, "88"), await d.stop(run, "88"), await d.finishJob!("dispatch", { kind: "run_ended" }), await d.readModelPrices!(), await d.cleanup(run, "88"), await d.onOutcome("dispatch"), await d.release("dispatch", "finalized")];
  expect(JSON.stringify(values)).not.toMatch(/TOKEN-SENTINEL|NONCE-SENTINEL|COMMENT-SENTINEL/);
});
it("conflict commenter receives no review findings", async () => {
  vi.mocked(getCommentGapfillItem).mockReturnValue({ id: 1, owner: "Org", repo: "repo", prNumber: 42, commenter: "conflict", instruction: "merge" } as never);
  await d.launch(run);
  expect(listOpenReviewFindings).not.toHaveBeenCalled();
  expect(buildCommentGapfillInstruction).toHaveBeenCalledWith("merge", []);
});
it("gap-analysis rows use shared finish and finalize with ownerCall", async () => {
  const job = makeJob({ phase: "gap-analysis", teamKey: "ENG", status: "running", prUrl: null });
  vi.mocked(getJobByDispatchId).mockReturnValueOnce(job);
  await d.finishJob!("dispatch", { kind: "run_ended" });
  expect(input.finalizeImplementation).toHaveBeenCalledWith(expect.objectContaining({ kind: "failed" }), expect.anything(), expect.anything(), job, { ownerCall: true });
});
it("managed refusal preserves failed state from the shared decision helper", async () => {
  vi.mocked(resolveManagedDecision).mockResolvedValueOnce(null);
  vi.mocked(getCommentGapfillItem).mockReturnValue({ id: 1, owner: "Org", repo: "repo", prNumber: 42, status: "failed" } as never);
  expect(await d.launch(run)).toEqual({ outcome: "rejected" });
  expect(markCommentGapfillProcessed).not.toHaveBeenCalledWith(1, "pending");
  expect(dispatchGhaGapfill).not.toHaveBeenCalled();
});
it("a thrown dispatch is ambiguous and retains its job row", async () => {
  vi.mocked(dispatchGhaGapfill).mockRejectedValueOnce(new Error("transport"));
  expect(await d.launch(run)).toEqual({ outcome: "unknown" });
  expect(appendLogIfAbsent).toHaveBeenCalled();
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, "dispatched");
  expect(settleLaunch).toHaveBeenCalledTimes(1);
});
it("normal comments rebuild open review findings", async () => {
  const finding = { findingKey: "key", source: "human", severity: "high", path: "file", line: 5, body: "fix", url: "url" };
  vi.mocked(listOpenReviewFindings).mockReturnValueOnce([finding] as never);
  await d.launch(run);
  expect(listOpenReviewFindings).toHaveBeenCalledWith("Org/repo", 42);
  expect(buildCommentGapfillInstruction).toHaveBeenCalledWith("COMMENT-SENTINEL", [{ finding_key: "key", source: "human", severity: "high", path: "file", line: 5, body: "fix", url: "url" }]);
});
it("lookup excludes old runs and other titles", async () => {
  vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ workflow_runs: [
    { id: 1, display_title: "Claude AI Implementation — ENG-1", created_at: new Date(0).toISOString() },
    { id: 2, display_title: "Claude AI Implementation — ENG-2", created_at: new Date(2000).toISOString() },
  ] }) } as Response);
  expect(await d.findExistingRun(run, 1999)).toBeNull();
});
it("first-time launch still calls existing launch helpers with the same arguments", async () => {
  const first = { ...run, gapFill: undefined, launchContext: { runnerMode: "default" } };
  const issue = { id: "issue", identifier: "ENG-1", title: "Title", scopeKey: "ENG" };
  const provider = { findByKey: vi.fn(async () => issue) };
  const prepared = { ghToken: "TOKEN-SENTINEL", runnerImage: "image", contract: "envelope", dispatchInputs: {} };
  input.resolveProvider = vi.fn(async () => provider) as never;
  input.isGroupingParentDispatch = vi.fn(() => false);
  input.prepareImplementationLaunch = vi.fn(async () => prepared) as never;
  input.launchImplementationRun = vi.fn(async () => ({ outcome: "rejected" })) as never;
  createProductionImplementationRunServices(input);
  const deps = captured.deps as ImplementationRunDependencies;
  expect(await deps.launch(first)).toEqual({ outcome: "rejected" });
  const runtime = vi.mocked(getModelAuthRuntime).mock.results.at(-1)!.value;
  expect(input.resolveProvider).toHaveBeenCalledExactlyOnceWith(mapping);
  expect(provider.findByKey).toHaveBeenCalledExactlyOnceWith("ENG-1", "ENG");
  expect(input.prepareImplementationLaunch).toHaveBeenCalledExactlyOnceWith({
    modelPrices: undefined, config: input.config, issue, mapping, dispatchId: "dispatch",
    baseBranch: mapping.defaultBranch, managedDecision: { kind: "legacy" }, managedRuntime: runtime,
    resolveRunnerImage: input.resolveRunnerImage, isGroupingParentDispatch: expect.any(Function),
  });
  const launchArgs = vi.mocked(input.prepareImplementationLaunch).mock.calls[0]![0];
  expect(launchArgs.isGroupingParentDispatch(launchArgs.issue)).toBe(false);
  expect(input.launchImplementationRun).toHaveBeenCalledExactlyOnceWith({
    config: input.config, provider, issue, mapping, launch: prepared, implSentBaseBranch: false,
    managedDecision: { kind: "legacy" }, managedRuntime: runtime, fireBreakerTrip: input.fireBreakerTrip,
  });
  expect(prepareGhaGapfillLaunch).not.toHaveBeenCalled();
});

it("parked gap-analysis admission passes the parked flag", async () => {
  vi.mocked(isParked).mockReturnValueOnce(true);
  await d.reserve(run);
  expect(isParked).toHaveBeenCalledExactlyOnceWith("issue", "gap-analysis");
  expect(acquire).toHaveBeenCalledExactlyOnceWith({
    dispatchId: "dispatch", mappingKey: "ENG",
    scope: { kind: "pr", issueId: "issue", installationId: "123", repository: "Org/repo", prNumber: 42 },
    kind: "gap-fill", backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: "dispatch" },
    cap: mapping.maxInProgressAiIssues, prDispatchBudget: 5, humanRequested: true, parked: true,
  });
});
it("absent gapFill preserves existing lookup calls and result", async () => {
  const first = { ...run, gapFill: undefined };
  // Ordinary lookup needs the original target, just as a real admitted owner stores it.
  ordinaryIntents.set(`owner:${first.dispatchId}`, { snapshot: { input: first, mapping }, done: false });
  const existing = createImplementationFindExistingRun({ getMapping: input.getMapping!,
    getToken: owner => getInstallationToken(input.config.githubAppId, input.config.githubAppPrivateKey, owner) });
  runs([88, 87]);
  expect(await existing(first, 1999)).toBe("88");
  const expectedFetch = vi.mocked(fetch).mock.calls[0];
  const expectedToken = vi.mocked(getInstallationToken).mock.calls[0];
  const expectedRow = vi.mocked(getJobByDispatchId).mock.calls[0];
  vi.mocked(fetch).mockClear();
  vi.mocked(getInstallationToken).mockClear();
  vi.mocked(getJobByDispatchId).mockClear();
  // Ordinary recovery now requires an existing job or launch intent before adoption.
  vi.mocked(getJobByDispatchId).mockReturnValue(makeJob({ dispatchId: first.dispatchId, runId: null, status: "running" }));
  runs([88, 87]);
  expect(await d.findExistingRun(first, 1999)).toBe("88");
  // Each invocation creates its own timeout signal; compare its type separately.
  expect(fetch).toHaveBeenCalledExactlyOnceWith(expectedFetch[0], { ...expectedFetch[1], signal: expect.any(AbortSignal) });
  expect(getInstallationToken).toHaveBeenCalledExactlyOnceWith(...expectedToken);
  expect(getJobByDispatchId).toHaveBeenCalledWith(...expectedRow);
});
function managedDecision(): Extract<ManagedDispatchDecision, { kind: "launch" }> {
  return { kind: "launch", dispatchId: "dispatch", projectKey: "ENG", backend: "github-actions",
    snapshot: {} as never, fallbackModels: {}, grant: {} as never, takeBootstrap: vi.fn() };
}
it.each(["probe", "token"])("managed grant settles rejected after %s preparation failure", async source => {
  const decision = managedDecision();
  vi.mocked(resolveManagedDecision).mockResolvedValueOnce(decision);
  if (source === "probe") vi.mocked(prepareGhaGapfillLaunch).mockRejectedValueOnce(new Error("probe"));
  else vi.mocked(getInstallationToken).mockRejectedValueOnce(new Error("token"));
  expect(await d.launch(run)).toEqual({ outcome: "rejected" });
  const runtime = vi.mocked(getModelAuthRuntime).mock.results.at(-1)!.value;
  expect(settleLaunch).toHaveBeenCalledExactlyOnceWith(decision, "rejected", runtime);
  expect(vi.mocked(settleLaunch).mock.calls[0][0]).toBe(decision);
  expect(vi.mocked(settleLaunch).mock.calls[0][2]).toBe(runtime);
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, "failed");
});
it.each(["rejected", "unknown", "throw"] as const)("managed grant settles after dispatch %s", async outcome => {
  const decision = managedDecision();
  vi.mocked(resolveManagedDecision).mockResolvedValueOnce(decision);
  if (outcome === "throw") vi.mocked(dispatchGhaGapfill).mockRejectedValueOnce(new Error("transport"));
  else vi.mocked(dispatchGhaGapfill).mockResolvedValueOnce({ success: false, status: outcome === "rejected" ? 422 : 503, outcome });
  const expected = outcome === "throw" ? "unknown" : outcome;
  expect(await d.launch(run)).toEqual({ outcome: expected });
  const runtime = vi.mocked(getModelAuthRuntime).mock.results.at(-1)!.value;
  expect(settleLaunch).toHaveBeenCalledExactlyOnceWith(decision, expected, runtime);
  expect(vi.mocked(settleLaunch).mock.calls[0][0]).toBe(decision);
  expect(vi.mocked(settleLaunch).mock.calls[0][2]).toBe(runtime);
});
it("successful managed launch retains the grant", async () => {
  const decision = managedDecision();
  vi.mocked(resolveManagedDecision).mockResolvedValueOnce(decision);
  expect(await d.launch(run)).toEqual({ outcome: "accepted", jobId: "88" });
  expect(vi.mocked(prepareGhaGapfillLaunch).mock.calls[0][0].decision).toBe(decision);
  expect(settleLaunch).not.toHaveBeenCalled();
});

it.each(["PR", "issue identifier"])("gap-fill preserves the title recovered by %s", async source => {
  const job = makeJob({ issueId: run.issueId, issueIdentifier: run.issueIdentifier, issueTitle: "Run a GitHub Actions gap-fill inside ImplementationRun" });
  if (source === "PR") vi.mocked(getLatestDispatchForPr).mockReturnValueOnce(job);
  else vi.mocked(getLatestDispatchForIssueIdentifier).mockReturnValueOnce(job);
  await d.launch(run);
  const issue = { issueId: run.issueId, issueIdentifier: run.issueIdentifier, issueTitle: job.issueTitle };
  expect(prepareGhaGapfillLaunch).toHaveBeenCalledWith(expect.objectContaining({ issue }));
  expect(appendLogIfAbsent).toHaveBeenCalledWith(expect.objectContaining(issue));
  expect(getLatestDispatchForPr).toHaveBeenCalledExactlyOnceWith("Org", "repo", 42);
  if (source === "issue identifier") expect(getLatestDispatchForIssueIdentifier).toHaveBeenCalledExactlyOnceWith("Org", "repo", "ENG-1");
});
it.each(["github-actions", "fly-machines", "local-docker"] as const)("gap-fill launch carries the tracker issue body on %s", async backend => {
  configureContainer();
  const title = "Recovered title";
  const body = `Current tracker body for ${backend}`;
  vi.mocked(getLatestDispatchForPr).mockReturnValueOnce(makeJob({ issueId: run.issueId, issueIdentifier: run.issueIdentifier, issueTitle: title }));
  const findByKey = vi.fn(async () => ({ id: run.issueId, identifier: run.issueIdentifier, title, description: body, scopeKey: run.teamKey, nativeStatus: "open" }));
  input.resolveProvider = vi.fn(async () => ({ findByKey })) as never;
  createProductionImplementationRunServices(input);
  d = captured.deps as ImplementationRunDependencies;
  expect(await d.launch({ ...run, backend })).toEqual({ outcome: "accepted", jobId: backend === "github-actions" ? "88" : "machine" });
  expect(input.resolveProvider).toHaveBeenCalledExactlyOnceWith(mapping);
  expect(findByKey).toHaveBeenCalledExactlyOnceWith(run.issueIdentifier, run.teamKey);
  const helper = backend === "github-actions" ? prepareGhaGapfillLaunch : backend === "fly-machines" ? dispatchFlyGapfill : dispatchLocalGapfill;
  if (backend === "local-docker") {
    expect(helper).toHaveBeenCalledWith(expect.objectContaining({ issue: expect.objectContaining({ title, description: body }) }));
  } else {
    expect(helper).toHaveBeenCalledWith(expect.objectContaining({ issueDescription: body, issue: expect.objectContaining({ issueTitle: title }) }));
  }
});
it.each(["null", "empty description", "throw", "provider failure"] as const)("gap-fill falls back to the recovered title when the issue read is %s", async reason => {
  const title = "Recovered title";
  vi.mocked(getLatestDispatchForPr).mockReturnValueOnce(makeJob({ issueId: run.issueId, issueIdentifier: run.issueIdentifier, issueTitle: title }));
  const findByKey = vi.fn(async () => reason === "null" ? null : { id: run.issueId, identifier: run.issueIdentifier, title, description: reason === "empty description" ? "" : "body", scopeKey: run.teamKey, nativeStatus: "open" });
  if (reason === "throw") findByKey.mockRejectedValueOnce(new Error("tracker unavailable"));
  input.resolveProvider = (reason === "provider failure" ? vi.fn(async () => { throw new Error("tracker unavailable"); }) : vi.fn(async () => ({ findByKey }))) as never;
  createProductionImplementationRunServices(input);
  d = captured.deps as ImplementationRunDependencies;
  expect(await d.launch(run)).toEqual({ outcome: "accepted", jobId: "88" });
  expect(prepareGhaGapfillLaunch).toHaveBeenCalledWith(expect.objectContaining({
    issueDescription: undefined,
    issue: expect.objectContaining({ issueTitle: title }),
  }));
  if (reason === "provider failure") expect(findByKey).not.toHaveBeenCalled();
  else expect(findByKey).toHaveBeenCalledExactlyOnceWith(run.issueIdentifier, run.teamKey);
});
it("missing title retains the shared launch helper's issue-id fallback", async () => {
  await d.launch(run);
  expect(prepareGhaGapfillLaunch).toHaveBeenCalledWith(expect.objectContaining({ issue: { issueId: run.issueId, issueIdentifier: run.issueIdentifier } }));
});
it.each(["missing title", "different issue"])("recovers the input issue's title when the PR row has %s", async reason => {
  vi.mocked(getLatestDispatchForPr).mockReturnValueOnce(makeJob({
    issueId: reason === "different issue" ? "other-issue" : run.issueId,
    issueTitle: reason === "different issue" ? "Another issue's title" : null,
  }));
  const job = makeJob({ issueId: run.issueId, issueIdentifier: run.issueIdentifier, issueTitle: "Original tracked issue title" });
  vi.mocked(getLatestDispatchForIssueIdentifier).mockReturnValueOnce(job);
  await d.launch(run);
  expect(prepareGhaGapfillLaunch).toHaveBeenCalledWith(expect.objectContaining({
    issue: { issueId: run.issueId, issueIdentifier: run.issueIdentifier, issueTitle: job.issueTitle },
  }));
  expect(appendLogIfAbsent).toHaveBeenCalledWith(expect.objectContaining({ issueTitle: job.issueTitle }));
});

it("recovers accepted dispatch after insert failure using reconstructed production deps", async () => {
  vi.mocked(getLatestDispatchForPr).mockReturnValue(makeJob({ issueId: run.issueId, issueTitle: "Original title" }));
  vi.mocked(appendLogIfAbsent).mockImplementationOnce(() => { throw new Error("process lost before insert"); });
  await expect(d.launch(run)).rejects.toThrow("process lost");
  createProductionImplementationRunServices(input);
  d = captured.deps as ImplementationRunDependencies;
  runs([88]);
  expect(await d.findExistingRun(run, 1000)).toBe("88");
  expect(appendLogIfAbsent).toHaveBeenLastCalledWith(expect.objectContaining({ issueTitle: "Original title", phase: "gap-analysis", trigger: "comment", admissionGeneration: 3, trackerKind: "linear" }));
  expect(attachJobRunIdIfMissing).toHaveBeenCalledWith(7, 88);
  vi.mocked(getJobByDispatchId).mockReturnValue(makeJob({ id: 7, runId: 88, status: "completed" }));
  expect(await d.findExistingRun(run, 1000)).toBe("88");
  expect(appendLogIfAbsent).toHaveBeenCalledTimes(2);
  expect(dispatchGhaGapfill).toHaveBeenCalledTimes(1);
  expect(prepareGhaGapfillLaunch).toHaveBeenCalledTimes(1);
});
it("reconstructs bookkeeping for a reconciled run without staging", async () => {
  runs([88]);
  expect(await d.findExistingRun(run, 1000)).toBe("88");
  expect(appendLogIfAbsent).toHaveBeenCalledWith(expect.objectContaining({ dispatchId: "dispatch", phase: "gap-analysis" }));
  expect(vi.mocked(appendLogIfAbsent).mock.calls[0]![0].contract).toBeUndefined();
});

it("failed adoption snapshot persistence leaves bookkeeping untouched", async () => {
  const { stageCommentGapfillLaunch } = await import("../comment-gapfill-queue.js");
  vi.mocked(stageCommentGapfillLaunch).mockImplementationOnce(() => { throw new Error("snapshot unavailable"); });
  runs([88]);
  await expect(d.findExistingRun(run, 1000)).rejects.toThrow("snapshot unavailable");
  expect(appendLogIfAbsent).not.toHaveBeenCalled();
  expect(attachJobRunIdIfMissing).not.toHaveBeenCalled();
  expect(markCommentGapfillProcessed).not.toHaveBeenCalled();
});

it("a crash before dispatch leaves no durable intent and retry dispatches", async () => {
  vi.mocked(read).mockReturnValueOnce({ generation: 3, releasedAt: null } as never).mockImplementationOnce(() => { throw new Error("process interrupted before dispatch"); });
  expect(await d.launch(run)).toEqual({ outcome: "rejected" });
  expect(dispatchGhaGapfill).not.toHaveBeenCalled();
  expect(appendLogIfAbsent).not.toHaveBeenCalled();
  createProductionImplementationRunServices(input);
  d = captured.deps as ImplementationRunDependencies;
  expect(await d.findExistingRun(run, 1000)).toBeNull();
  vi.mocked(dispatchGhaGapfill).mockImplementationOnce(async () => {
    expect(appendLogIfAbsent).not.toHaveBeenCalled();
    return { success: true, status: 200, runId: 88 };
  });
  expect(await d.launch(run)).toEqual({ outcome: "accepted", jobId: "88" });
  expect(dispatchGhaGapfill).toHaveBeenCalledTimes(1);
});
// GitHub has no such workflow, or none this token can see, so it has no run of it: the relaunch's own 404 is reached.
it("lookup answers null when GitHub answers 404 for the workflow", async () => {
  vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 404 } as Response);
  expect(await d.findExistingRun(run, 1000)).toBeNull();
  expect(appendLogIfAbsent).not.toHaveBeenCalled();
});
it.each(["http", "unreadable"])("lookup remains fail-closed on %s failure", async kind => {
  vi.mocked(fetch).mockResolvedValueOnce(kind === "http" ? { ok: false, status: 503 } as Response : { ok: true, json: async () => { throw new Error("unreadable"); } } as unknown as Response);
  await expect(d.findExistingRun(run, 1000)).rejects.toThrow();
  expect(appendLogIfAbsent).not.toHaveBeenCalled();
});

const containerBackends = ["fly-machines", "local-docker"] as const;
function configureContainer() {
  Object.assign(input.config, { flySessionsToken: "TOKEN-SENTINEL", flySessionsApp: "sessions", anthropicApiKey: "TOKEN-SENTINEL", sessionImage: "fly-image", localRunnerImage: "local-image" });
  vi.mocked(dispatchFlyGapfill).mockImplementation(async args => {
    args.onBeforeLaunch({ cpuKind: "shared", cpus: 1, memoryMb: 1024 }, "NONCE-SENTINEL", "resolved-image");
    return { machine: { id: "machine", name: args.runName! }, resolvedImage: "resolved-image" };
  });
  vi.mocked(dispatchLocalGapfill).mockImplementation(async args => {
    args.onBeforeLaunch?.("NONCE-SENTINEL");
    return { containerId: "machine", containerName: args.runName!, runConfig: { bootstrap: "BOOTSTRAP-SENTINEL" } as never };
  });
}

it.each(["github-actions", "fly-machines"] as const)("quietly skips roll-up review on an override image: %s", async backend => {
  const item = vi.mocked(getCommentGapfillItem).getMockImplementation()!(1)!;
  vi.mocked(getCommentGapfillItem).mockReturnValue({ ...item, commenter: "ai-implement-rollup-review", instruction: `Review the feature-branch roll-up at head ${"a".repeat(40)}. Post an advisory verdict in the PR conversation.` });
  vi.mocked(resolveSessionImage).mockResolvedValue({ image: "custom-image", source: "override" });
  expect(await d.launch({ ...run, backend })).toEqual({ outcome: "rejected" });
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, "skipped");
  expect(dispatchGhaGapfill).not.toHaveBeenCalled();
  expect(dispatchFlyGapfill).not.toHaveBeenCalled();
  expect(dispatchLocalGapfill).not.toHaveBeenCalled();
  expect(prepareGhaGapfillLaunch).not.toHaveBeenCalled();
  expect(resolveManagedDecision).not.toHaveBeenCalled();
  expect(mintLaunchTokens).not.toHaveBeenCalled();
  expect(surfaceDispatchFailure).not.toHaveBeenCalled();
  expect(postBranchComment).not.toHaveBeenCalled();
  expect(appendLogIfAbsent).not.toHaveBeenCalled();
  expect(intents.size).toBe(0);
});

it.each(["github-actions", "fly-machines", "local-docker"] as const)("launches paired roll-up review on %s", async backend => {
  configureContainer();
  const body = `Roll-up tracker body for ${backend}`;
  input.resolveProvider = vi.fn(async () => ({ findByKey: vi.fn(async () => ({ id: run.issueId, identifier: run.issueIdentifier, title: "Recovered title", description: body, scopeKey: run.teamKey, nativeStatus: "open" })) })) as never;
  createProductionImplementationRunServices(input);
  d = captured.deps as ImplementationRunDependencies;
  const item = vi.mocked(getCommentGapfillItem).getMockImplementation()!(1)!;
  vi.mocked(getCommentGapfillItem).mockReturnValue({ ...item, commenter: "ai-implement-rollup-review", instruction: `Review the feature-branch roll-up at head ${"a".repeat(40)}. Post an advisory verdict in the PR conversation.` });
  expect(await d.launch({ ...run, backend })).toEqual({ outcome: "accepted", jobId: backend === "github-actions" ? "88" : "machine" });
  const helper = backend === "github-actions" ? prepareGhaGapfillLaunch : backend === "fly-machines" ? dispatchFlyGapfill : dispatchLocalGapfill;
  expect(helper).toHaveBeenCalledWith(expect.objectContaining({
    reviewOnly: { expectedHeadSha: "a".repeat(40), reviewers: expect.arrayContaining([{ id: "integration-review", gates: true }]) },
    ...(backend === "local-docker" ? { issue: expect.objectContaining({ description: body }) } : { issueDescription: body }),
  }));
  expect(resolveSessionImage).toHaveBeenCalledTimes(backend === "local-docker" ? 0 : 1);
});

it.each(["github-actions", "fly-machines", "local-docker"] as const)("blank-parent roll-up omits gap-analysis and carries the reason on %s", async backend => {
  configureContainer();
  for (const description of [null, "", "  \n\t "]) {
    vi.clearAllMocks();
    intents.clear();
    vi.mocked(resolveManagedDecision).mockResolvedValue({ kind: "legacy" });
    vi.mocked(resolveSessionImage).mockResolvedValue({ image: "paired-image", source: "default" });
    vi.mocked(prepareGhaGapfillLaunch).mockResolvedValue({ contract: "envelope", runnerImage: undefined, inputs: {} });
    vi.mocked(dispatchGhaGapfill).mockResolvedValue({ success: true, status: 200, runId: 88 });
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ workflow_runs: [] }) } as Response);
    input.resolveProvider = vi.fn(async () => ({ findByKey: vi.fn(async () => ({ id: run.issueId, identifier: run.issueIdentifier,
      title: "Recovered title", description, scopeKey: run.teamKey, nativeStatus: "open" })) })) as never;
    createProductionImplementationRunServices(input);
    const deps = captured.deps as ImplementationRunDependencies;
    const item = vi.mocked(getCommentGapfillItem).getMockImplementation()!(1)!;
    vi.mocked(getCommentGapfillItem).mockReturnValue({ ...item, commenter: "ai-implement-rollup-review",
      instruction: `Review the feature-branch roll-up at head ${"a".repeat(40)}. Post an advisory verdict in the PR conversation.` });
    expect(await deps.launch({ ...run, backend })).toEqual({ outcome: "accepted", jobId: backend === "github-actions" ? "88" : "machine" });
    const helper = backend === "github-actions" ? prepareGhaGapfillLaunch : backend === "fly-machines" ? dispatchFlyGapfill : dispatchLocalGapfill;
    const reviewOnly = (vi.mocked(helper).mock.calls.at(-1)![0] as { reviewOnly: import("../run-config.js").RunConfigV1["reviewOnly"] }).reviewOnly!;
    expect(reviewOnly.gapAnalysisNotRunReason).toBe("blank-parent-issue");
    expect(reviewOnly.reviewers).not.toContainEqual(expect.objectContaining({ id: "gap-analysis" }));
    expect(reviewOnly.reviewers).toContainEqual({ id: "integration-review", gates: true });
    expect(reviewOnly.reviewers.length).toBeGreaterThan(0);
  }
});

it.each(["github-actions", "fly-machines", "local-docker"] as const)("failed tracker read runs gap-analysis as before on %s", async backend => {
  configureContainer();
  for (const read of ["throws", "missing"] as const) {
    vi.clearAllMocks();
    intents.clear();
    vi.mocked(resolveManagedDecision).mockResolvedValue({ kind: "legacy" });
    vi.mocked(resolveSessionImage).mockResolvedValue({ image: "paired-image", source: "default" });
    vi.mocked(prepareGhaGapfillLaunch).mockResolvedValue({ contract: "envelope", runnerImage: undefined, inputs: {} });
    vi.mocked(dispatchGhaGapfill).mockResolvedValue({ success: true, status: 200, runId: 88 });
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ workflow_runs: [] }) } as Response);
    input.resolveProvider = vi.fn(async () => ({ findByKey: vi.fn(async () => {
      if (read === "throws") throw new Error("tracker unavailable");
      return null;
    }) })) as never;
    createProductionImplementationRunServices(input);
    const deps = captured.deps as ImplementationRunDependencies;
    const item = vi.mocked(getCommentGapfillItem).getMockImplementation()!(1)!;
    vi.mocked(getCommentGapfillItem).mockReturnValue({ ...item, commenter: "ai-implement-rollup-review",
      instruction: `Review the feature-branch roll-up at head ${"a".repeat(40)}. Post an advisory verdict in the PR conversation.` });
    expect(await deps.launch({ ...run, backend })).toEqual({ outcome: "accepted", jobId: backend === "github-actions" ? "88" : "machine" });
    const helper = backend === "github-actions" ? prepareGhaGapfillLaunch : backend === "fly-machines" ? dispatchFlyGapfill : dispatchLocalGapfill;
    const reviewOnly = (vi.mocked(helper).mock.calls.at(-1)![0] as { reviewOnly: import("../run-config.js").RunConfigV1["reviewOnly"] }).reviewOnly!;
    expect(reviewOnly.reviewers).toContainEqual({ id: "gap-analysis", gates: true });
    expect(reviewOnly).not.toHaveProperty("gapAnalysisNotRunReason");
  }
});

it.each(["github-actions", "fly-machines", "local-docker"] as const)("a parent with a body keeps gap-analysis on %s", async backend => {
  configureContainer();
  const body = `Requirements for ${backend}`;
  input.resolveProvider = vi.fn(async () => ({ findByKey: vi.fn(async () => ({ id: run.issueId, identifier: run.issueIdentifier,
    title: "Recovered title", description: body, scopeKey: run.teamKey, nativeStatus: "open" })) })) as never;
  createProductionImplementationRunServices(input);
  const deps = captured.deps as ImplementationRunDependencies;
  const item = vi.mocked(getCommentGapfillItem).getMockImplementation()!(1)!;
  vi.mocked(getCommentGapfillItem).mockReturnValue({ ...item, commenter: "ai-implement-rollup-review",
    instruction: `Review the feature-branch roll-up at head ${"a".repeat(40)}. Post an advisory verdict in the PR conversation.` });
  expect(await deps.launch({ ...run, backend })).toEqual({ outcome: "accepted", jobId: backend === "github-actions" ? "88" : "machine" });
  const helper = backend === "github-actions" ? prepareGhaGapfillLaunch : backend === "fly-machines" ? dispatchFlyGapfill : dispatchLocalGapfill;
  const args = vi.mocked(helper).mock.calls.at(-1)![0] as { reviewOnly: import("../run-config.js").RunConfigV1["reviewOnly"];
    issueDescription?: string; issue?: { description?: string } };
  expect(args.reviewOnly?.reviewers).toContainEqual({ id: "gap-analysis", gates: true });
  expect(args.reviewOnly).not.toHaveProperty("gapAnalysisNotRunReason");
  expect(backend === "local-docker" ? args.issue?.description : args.issueDescription).toBe(body);
});

it("a non-roll-up gap-fill ignores a blank parent body and keeps its existing selection", async () => {
  input.resolveProvider = vi.fn(async () => ({ findByKey: vi.fn(async () => ({ id: run.issueId, identifier: run.issueIdentifier,
    title: "Title", description: "", scopeKey: run.teamKey, nativeStatus: "open" })) })) as never;
  createProductionImplementationRunServices(input);
  d = captured.deps as ImplementationRunDependencies;
  expect(await d.launch(run)).toEqual({ outcome: "accepted", jobId: "88" });
  expect(prepareGhaGapfillLaunch).toHaveBeenCalledWith(expect.objectContaining({ reviewOnly: undefined, issueDescription: undefined }));
});

it("conflict repair carries the tracker body but still rejects when the base branch is unreadable", async () => {
  configureContainer();
  const body = "Conflict repair tracker body";
  input.resolveProvider = vi.fn(async () => ({ findByKey: vi.fn(async () => ({ id: run.issueId, identifier: run.issueIdentifier, title: "Title", description: body, scopeKey: run.teamKey, nativeStatus: "open" })) })) as never;
  createProductionImplementationRunServices(input);
  d = captured.deps as ImplementationRunDependencies;
  const item = vi.mocked(getCommentGapfillItem).getMockImplementation()!(1)!;
  vi.mocked(getCommentGapfillItem).mockReturnValue({ ...item, commenter: "conflict", instruction: "merge" });
  vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ state: "open", merged: false, base: { ref: "main" } }) } as Response);
  expect(await d.launch({ ...run, backend: "fly-machines" })).toEqual({ outcome: "accepted", jobId: "machine" });
  expect(dispatchFlyGapfill).toHaveBeenCalledWith(expect.objectContaining({ issueDescription: body, baseBranch: "main" }));

  vi.clearAllMocks();
  intents.clear();
  vi.mocked(resolveManagedDecision).mockResolvedValue({ kind: "legacy" });
  vi.mocked(getCommentGapfillItem).mockReturnValue({ ...item, commenter: "conflict", instruction: "merge" });
  vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ state: "open", merged: false, base: { ref: null } }) } as Response);
  expect(await d.launch({ ...run, backend: "fly-machines" })).toEqual({ outcome: "rejected" });
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, "failed");
  expect(dispatchFlyGapfill).not.toHaveBeenCalled();
});

it("tracker body stays out of logs, launch intent, accounting and dependency results", async () => {
  const body = "TRACKER-BODY-SENTINEL";
  input.resolveProvider = vi.fn(async () => ({ findByKey: vi.fn(async () => ({ id: run.issueId, identifier: run.issueIdentifier, title: "Title", description: body, scopeKey: run.teamKey, nativeStatus: "open" })) })) as never;
  createProductionImplementationRunServices(input);
  d = captured.deps as ImplementationRunDependencies;
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const result = await d.launch(run);
    expect(result).toEqual({ outcome: "accepted", jobId: "88" });
    expect(JSON.stringify(result)).not.toContain(body);
    expect(JSON.stringify(intents.get(run.dispatchId))).not.toContain(body);
    expect(JSON.stringify(vi.mocked(appendLogIfAbsent).mock.calls)).not.toContain(body);
    expect(JSON.stringify(vi.mocked(gapfillAccounting).mock.calls)).not.toContain(body);
    expect(log.mock.calls.map(args => args.join(" ")).join("\n")).not.toContain(body);
    expect(error.mock.calls.map(args => args.join(" ")).join("\n")).not.toContain(body);
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});

it.each((["github-actions", "fly-machines", "local-docker"] as const).flatMap(backend => (["default", "override"] as const).map(source => ({ backend, source }))))("ordinary gap-fill bypasses review capability: $backend / $source", async ({ backend, source }) => {
  configureContainer();
  vi.mocked(resolveSessionImage).mockResolvedValue({ image: "image", source });
  expect(await d.launch({ ...run, backend })).toEqual({ outcome: "accepted", jobId: backend === "github-actions" ? "88" : "machine" });
  expect(resolveSessionImage).not.toHaveBeenCalled();
});

it.each([undefined, "restate-identity"])("Fly gap-fill persists serve evidence before launch (identity %s)", async identityKey => {
  configureContainer();
  input.restateIdentityKey = identityKey;
  createProductionImplementationRunServices(input);
  const deps = captured.deps as ImplementationRunDependencies;
  vi.mocked(dispatchFlyGapfill).mockImplementationOnce(async args => {
    expect(args.serve).toEqual({ identityKey: identityKey ?? "" });
    expect(args.dispatchId).toBe(run.dispatchId);
    args.onBeforeLaunch({ cpuKind: "shared", cpus: 1, memoryMb: 1024 }, "NONCE-SENTINEL", "resolved-image");
    expect(intents.get(run.dispatchId)).toMatchObject({ flyApp: "sessions", accepted: false });
    expect(ordinaryIntents.get(run.dispatchId)?.snapshot).toEqual({ serve: true, flyApp: "sessions" });
    return { machine: { id: "machine", name: args.runName! }, resolvedImage: "resolved-image" };
  });
  expect(await deps.launch({ ...run, backend: "fly-machines" })).toEqual({ outcome: "accepted", jobId: "machine" });
});
it.each(containerBackends)("%s accepted launch records compute privately and returns only id", async backend => {
  configureContainer();
  const result = await d.launch({ ...run, backend });
  expect(result).toEqual({ outcome: "accepted", jobId: "machine" });
  const helper = backend === "fly-machines" ? dispatchFlyGapfill : dispatchLocalGapfill;
  expect(helper).toHaveBeenCalledWith(expect.objectContaining({ runName: "gap-fill-dispatch", dispatchId: "dispatch", githubToken: "TOKEN-SENTINEL" }));
  expect(appendLogIfAbsent).toHaveBeenCalledWith(expect.objectContaining({ executionMode: backend, machineId: "machine", machineNonce: "NONCE-SENTINEL", computeStartedAt: expect.any(Number), sessionImage: backend === "fly-machines" ? "resolved-image" : "local-image" }));
  if (backend === "local-docker") expect(ordinaryIntents.get(run.dispatchId)?.snapshot).toMatchObject({ serve: true });
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, "dispatched");
  expect(JSON.stringify(result)).not.toMatch(/TOKEN-SENTINEL|NONCE-SENTINEL|BOOTSTRAP-SENTINEL/);
});
it.each(containerBackends.flatMap(backend => ["bedrock", "no-key", ...(backend === "fly-machines" ? ["no-token", "no-app"] : [])].map(reason => ({ backend, reason }))))("$backend preflight $reason fails queue with drain log", async ({ backend, reason }) => {
  configureContainer();
  if (reason === "bedrock") input.getMapping = () => ({ ...mapping, provider: "bedrock" });
  if (reason === "no-key") { input.config.anthropicApiKey = null; input.config.claudeOAuthToken = null; }
  if (reason === "no-token") input.config.flySessionsToken = null;
  if (reason === "no-app") input.config.flySessionsApp = null;
  const send = await recordRechecks();
  createProductionImplementationRunServices(input);
  const deps = captured.deps as ImplementationRunDependencies;
  if (reason === "no-token" || reason === "no-app") {
    expect(await deps.findExistingRun({ ...run, backend }, 1000)).toBeNull();
    expect(listMachines).not.toHaveBeenCalled();
  }
  expect(await deps.launch({ ...run, backend })).toEqual({ outcome: "rejected" });
  const message = reason === "bedrock" ? "provider=bedrock not supported" : reason === "no-key" ? "no API key configured" : "FLY_SESSIONS_TOKEN or FLY_SESSIONS_APP not set";
  const check = reason === "bedrock" ? "runner.project-backend" : reason === "no-key" ? "model.credentials-adopted" : "runner.fly-sessions";
  const line = vi.mocked(console.error).mock.calls.map(([text]) => String(text)).find((text) => text.startsWith("[comment-gapfill] Cannot dispatch ENG-1"));
  expect(line).toContain(`via ${backend === "fly-machines" ? "Fly Machines" : "local Docker"}: ${message}`);
  expect(line).toContain(check);
  expect(send.mock.calls).toEqual([[{ id: check, project: "ENG", cause: "launch-refused" }]]);
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, "failed");
  expect(dispatchFlyGapfill).not.toHaveBeenCalled();
  expect(dispatchLocalGapfill).not.toHaveBeenCalled();
});
it.each(containerBackends.flatMap(backend => [false, true].flatMap(started => (backend === "fly-machines" ? ["create (422)", "create (503)", "transport"] : ["docker"]).map(error => ({ backend, started, error })))))("$backend throw started=$started $error settles correctly", async ({ backend, started, error }) => {
  configureContainer();
  const decision = { kind: "launch", dispatchId: run.dispatchId } as ManagedDispatchDecision;
  vi.mocked(resolveManagedDecision).mockResolvedValueOnce(decision as never);
  if (backend === "fly-machines") vi.mocked(dispatchFlyGapfill).mockImplementationOnce(async args => { if (started) args.onBeforeLaunch({ cpuKind: "shared", cpus: 1, memoryMb: 1024 }, "NONCE-SENTINEL", "resolved-image"); throw new Error(error); });
  else vi.mocked(dispatchLocalGapfill).mockImplementationOnce(async args => { if (started) args.onBeforeLaunch?.("NONCE-SENTINEL"); throw new Error(error); });
  const outcome = !started || error.includes("422") ? "rejected" : "unknown";
  expect(await d.launch({ ...run, backend })).toEqual({ outcome });
  expect(settleLaunch).toHaveBeenCalledWith(decision, outcome, expect.anything());
  expect(markCommentGapfillProcessed).toHaveBeenCalledWith(1, outcome === "rejected" ? "failed" : "dispatched");
});
it.each(containerBackends)("%s permits OAuth and managed projects without API keys", async backend => {
  configureContainer();
  input.config.anthropicApiKey = null;
  input.config.claudeOAuthToken = "TOKEN-SENTINEL";
  expect(await d.launch({ ...run, backend })).toMatchObject({ outcome: "accepted" });
  intents.clear();
  input.config.claudeOAuthToken = null;
  vi.mocked(isManagedProject).mockReturnValueOnce(true);
  expect(await d.launch({ ...run, backend })).toMatchObject({ outcome: "accepted" });
});
it.each(containerBackends.flatMap(backend => ["row", "exact", "missing"].map(source => ({ backend, source }))))("$backend lookup $source", async ({ backend, source }) => {
  configureContainer();
  vi.mocked(listMachines).mockResolvedValueOnce([{ id: "near", name: "gap-fill-dispatch-extra" }, ...(source === "exact" ? [{ id: "machine", name: "gap-fill-dispatch" }] : [])] as never);
  vi.mocked(findLocalContainerIdByName).mockResolvedValueOnce(source === "exact" ? "machine" : null);
  if (source === "row") vi.mocked(getJobByDispatchId).mockReturnValueOnce(makeJob({ machineId: "machine", runId: 99 }));
  expect(await d.findExistingRun({ ...run, backend }, 1000)).toBe(source === "missing" ? null : "machine");
  if (source === "row") { expect(listMachines).not.toHaveBeenCalled(); expect(findLocalContainerIdByName).not.toHaveBeenCalled(); }
  if (source === "exact") expect(setJobMachineId).toHaveBeenCalledWith(7, "machine");
});
it.each(["accepted", "lost-ack", "crash-before-row"])("Fly %s recovery keeps the original app and resolved image", async mode => {
  configureContainer();
  vi.mocked(dispatchFlyGapfill).mockImplementationOnce(async args => {
    args.onBeforeLaunch({ cpuKind: "shared", cpus: 1, memoryMb: 1024 }, "NONCE-SENTINEL", "repository-override");
    if (mode === "lost-ack") throw new Error("transport lost ack");
    return { machine: { id: "same-machine", name: args.runName! }, resolvedImage: "repository-override" };
  });
  if (mode === "crash-before-row") vi.mocked(appendLogIfAbsent).mockImplementationOnce(() => { throw new Error("crash before insert"); });
  const req = { ...run, backend: "fly-machines" as const };
  if (mode === "crash-before-row") await expect(d.launch(req)).rejects.toThrow("crash before insert");
  else expect(await d.launch(req)).toEqual(mode === "accepted" ? { outcome: "accepted", jobId: "same-machine" } : { outcome: "unknown" });
  expect(intents.get(run.dispatchId)).toMatchObject({ flyApp: "sessions", record: { sessionImage: "repository-override" } });
  input.config.flySessionsApp = "changed-app";
  input.config.sessionImage = "changed-image";
  createProductionImplementationRunServices(input);
  const recovered = captured.deps as ImplementationRunDependencies;
  vi.mocked(listMachines).mockResolvedValueOnce([{ id: "same-machine", name: "gap-fill-dispatch" }] as never);
  vi.mocked(appendLogIfAbsent).mockClear();
  if (mode === "accepted") vi.mocked(getJobByDispatchId).mockReturnValue(makeJob({ machineId: "same-machine" }));
  expect(await recovered.findExistingRun(req, 1000)).toBe("same-machine");
  if (mode !== "accepted") {
    expect(listMachines).toHaveBeenLastCalledWith("TOKEN-SENTINEL", "sessions");
    expect(appendLogIfAbsent).toHaveBeenCalledWith(expect.objectContaining({ sessionImage: "repository-override" }));
  }
  vi.mocked(getJobByDispatchId).mockReturnValue(makeJob({ machineId: "same-machine", executionMode: "fly-machines", status: "running", approved: false, failure: null, failureCommentedAt: null, conclusion: null, groupingParent: false }));
  ordinaryIntents.set(`owner:${req.dispatchId}`, { snapshot: { input: req, generation: 3, createdAt: 1000, jobId: "same-machine", state: "launching" }, done: false });
  vi.mocked(input.remediateStuckJob).mockImplementationOnce(async (_config, _provider, _job, _reason, stopRunner) => {
    expect(await stopRunner!()).toBe(true);
    return true;
  });
  await recovered.finishJob!(req.dispatchId, { kind: "deadline" });
  expect(stopBackendRun).toHaveBeenLastCalledWith(expect.objectContaining({ flySessionsApp: "sessions" }), "fly-machines", "same-machine");
  const registration = recovered.runnerRegistration!(req, "same-machine");
  expect(await registration.readUri()).toBe("http://runner.internal:9080");
  expect(getMachineRunnerAddress).toHaveBeenLastCalledWith("TOKEN-SENTINEL", "sessions", "same-machine");
  await recovered.readStatus(req, "same-machine");
  await recovered.stop(req, "same-machine");
  await recovered.cleanup(req, "same-machine");
  expect(classifyFlyMachine).toHaveBeenLastCalledWith(expect.objectContaining({ flySessionsApp: "sessions" }), "same-machine");
  expect(stopBackendRun).toHaveBeenLastCalledWith(expect.objectContaining({ flySessionsApp: "sessions" }), "fly-machines", "same-machine");
  expect(destroyMachineRecorded).toHaveBeenLastCalledWith(expect.objectContaining({ flySessionsApp: "sessions" }), "same-machine", "monitor-stopped");
  expect(await recovered.launch(req)).toEqual({ outcome: "unknown" });
  expect(dispatchFlyGapfill).toHaveBeenCalledTimes(1);
});
it("local fallback image is persisted before an ambiguous launch and recovered", async () => {
  configureContainer();
  Object.assign(input.config, { localRunnerImage: undefined });
  vi.mocked(dispatchLocalGapfill).mockImplementationOnce(async args => {
    expect(args.image).toBe("ai-implement-runner:local");
    args.onBeforeLaunch!("NONCE-SENTINEL");
    throw new Error("lost ack");
  });
  const req = { ...run, backend: "local-docker" as const };
  expect(await d.launch(req)).toEqual({ outcome: "unknown" });
  expect(intents.get(run.dispatchId)).toMatchObject({ record: { sessionImage: "ai-implement-runner:local" } });
  input.config.localRunnerImage = "changed";
  createProductionImplementationRunServices(input);
  vi.mocked(findLocalContainerIdByName).mockResolvedValueOnce("same-container");
  vi.mocked(appendLogIfAbsent).mockClear();
  expect(await (captured.deps as ImplementationRunDependencies).findExistingRun(req, 1000)).toBe("same-container");
  expect(appendLogIfAbsent).toHaveBeenCalledWith(expect.objectContaining({ sessionImage: "ai-implement-runner:local" }));
});

import { testDb } from "./helpers/test-db.js";
it("durably recovers accepted launch and shares terminal bookkeeping without duplicate jobs", async () => {
  vi.doUnmock("../restate/implementation-run-owner.js");
  vi.doUnmock("../restate/implementation-launch-intent.js");
  vi.doUnmock("../agent-run-preparation.js");
  vi.doUnmock("../dedup.js");
  vi.doUnmock("../dispatch-admission.js");
  vi.doUnmock("../log.js");
  vi.doUnmock("../comment-gapfill-queue.js");
  const database = await testDb({ modules: {
    production: () => import("../restate/implementation-run-production.js"), queue: () => import("../comment-gapfill-queue.js"),
    ownership: () => import("../model-session-ownership.js"), store: () => import("../model-session-store.js"), keys: () => import("../model-session-keys.js"),
    log: () => import("../log.js"), dedup: () => import("../dedup.js"), admission: () => import("../dispatch-admission.js"),
  } });
  const { production, queue, log, dedup } = database.modules;
  const { createProductionImplementationRunServices } = production;
  const { enqueueCommentGapfill, getCommentGapfillItem } = queue;
  const { appendLog, getJobByDispatchId } = log;
  const { getDb } = dedup;
  const db = getDb();
  const grant = (id: string) => db.prepare("INSERT INTO model_credential_grants (grant_id, dispatch_id, snapshot_id, project_key, backend, audience, bearer_hash, scope_json, expires_at) VALUES (?, ?, 'snapshot', 'ENG', 'gha', 'runner', 'hash', '{}', 9999999999999)").run(id, id);
  const queueItemId = enqueueCommentGapfill({ owner: "Org", repo: "repo", prNumber: 42, commentId: 1234, commenter: "human", instruction: "COMMENT-SENTINEL" });
  const recoveryRun = { ...run, gapFill: { ...run.gapFill!, queueItemId } };
  appendLog({ issueId: "issue", issueIdentifier: "ENG-1", issueTitle: "Original title", repo: "Org/repo", status: "completed" });
  const reserve = (dispatchId: string, prNumber: number) => database.modules.admission.acquire({
    dispatchId, mappingKey: "ENG", scope: { kind: "pr", issueId: "issue", installationId: "123", repository: "Org/repo", prNumber },
    kind: "gap-fill", backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: dispatchId }, cap: 10,
  });
  expect(reserve("dispatch", 42).ok).toBe(true);
  const generation = database.modules.admission.read("dispatch")!.generation;
  vi.mocked(resolveManagedDecision).mockResolvedValue({ kind: "legacy" });
  vi.mocked(prepareGhaGapfillLaunch).mockResolvedValue({ contract: "envelope", runnerImage: undefined, inputs: { token: "TOKEN-SENTINEL" } });
  vi.mocked(dispatchGhaGapfill).mockImplementation(async () => {
    db.exec("CREATE TRIGGER fail_job BEFORE INSERT ON dispatch_log BEGIN SELECT RAISE(FAIL, 'crash before insert'); END");
    return { success: true, status: 200, runId: 88 };
  });
  vi.mocked(prepareGhaGapfillLaunch).mockImplementationOnce(async () => {
    grant("dispatch");
    return { contract: "envelope", runnerImage: undefined, inputs: { token: "TOKEN-SENTINEL" } };
  });
  const input = { config: { githubAppId: "app", githubAppPrivateKey: "key", runnerCallbackBaseUrl: "callback", runnerTokenSecret: "secret" }, getMapping: () => mapping,
    resolveProvider: vi.fn(async () => ({ findByKey: vi.fn(async () => null) })), resolveRunnerImage: vi.fn(), postDispatch: vi.fn(), finalizeImplementation: vi.fn(), remediateStuckJob: vi.fn(), reportTerminalJob: vi.fn() } as unknown as ImplementationRunProductionInput;
  createProductionImplementationRunServices(input);
  await expect((captured.deps as ImplementationRunDependencies).launch(recoveryRun)).rejects.toThrow("crash before insert");
  expect(getJobByDispatchId("dispatch")).toBeNull();
  expect(db.prepare("SELECT recovery_json FROM comment_gapfill_launch").get()).toBeDefined();
  db.exec("DROP TRIGGER fail_job");
  input.getMapping = () => ({ ...mapping, owner: "Changed", repo: "different", workflowFile: "changed.yml" });

  createProductionImplementationRunServices(input);
  const deps = captured.deps as ImplementationRunDependencies;
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ workflow_runs: [{ id: 88, display_title: "Claude AI Implementation — ENG-1", created_at: new Date(1000).toISOString() }] }) })));
  vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ workflow_runs: [] }) } as Response);
  expect(await deps.findExistingRun(recoveryRun, 1999)).toBeNull();
  expect(await deps.launch(recoveryRun)).toEqual({ outcome: "unknown" });
  expect(dispatchGhaGapfill).toHaveBeenCalledTimes(1);
  expect(prepareGhaGapfillLaunch).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(db.prepare("SELECT recovery_json FROM comment_gapfill_launch").all())).not.toMatch(/TOKEN-SENTINEL|NONCE-SENTINEL|COMMENT-SENTINEL/);
  expect(await deps.findExistingRun(recoveryRun, 1999)).toBe("88");
  const job = getJobByDispatchId("dispatch")!;
  expect(job).toMatchObject({ issueTitle: "Original title", phase: "gap-analysis", admissionGeneration: generation, runId: 88, prUrl: "https://github.com/Org/repo/pull/42", status: "running" });
  expect(db.prepare("SELECT trigger, tracker_kind FROM dispatch_log WHERE id = ?").get(job.id)).toEqual({ trigger: "comment", tracker_kind: "linear" });
  expect(getCommentGapfillItem(queueItemId)?.status).toBe("dispatched");
  expect(db.prepare("SELECT revoked_at FROM model_credential_grants WHERE dispatch_id = 'dispatch'").get()).toEqual({ revoked_at: null });
  for (const current of [undefined, { ...mapping, owner: "Changed", repo: "different" }]) {
    input.getMapping = () => current;
    createProductionImplementationRunServices(input);
    const lifecycle = captured.deps as ImplementationRunDependencies;
    await lifecycle.readStatus(recoveryRun, "88");
    expect(getWorkflowRunStatus).toHaveBeenLastCalledWith("TOKEN-SENTINEL", "Org", "repo", 88);
    expect(getInstallationToken).toHaveBeenLastCalledWith("app", "key", "Org");
    expect(await lifecycle.stop(recoveryRun, "88")).toBe(true);
    expect(cancelWorkflowRun).toHaveBeenLastCalledWith("TOKEN-SENTINEL", "Org", "repo", 88);
    expect(getInstallationToken).toHaveBeenLastCalledWith("app", "key", "Org");
  }
  input.getMapping = () => mapping;
  // Recover the intermediate state where insert/PR link committed but run binding did not.
  db.prepare("UPDATE dispatch_log SET run_id = NULL, status = 'dispatched' WHERE id = ?").run(job.id);
  expect(await deps.findExistingRun(recoveryRun, 1999)).toBe("88");
  await deps.finishJob!("dispatch", { kind: "run_ended" });
  expect(input.finalizeImplementation).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.objectContaining({ id: job.id, phase: "gap-analysis" }), expect.objectContaining({ ownerCall: true }));
  expect(getCommentGapfillItem(queueItemId)?.status).toBe("failed");
  expect(await deps.findExistingRun(recoveryRun, 1999)).toBe("88");
  expect(getJobByDispatchId("dispatch")?.status).toBe("failed");
  expect(getCommentGapfillItem(queueItemId)?.status).toBe("failed");
  expect(db.prepare("SELECT COUNT(*) AS n FROM dispatch_log WHERE dispatch_id = 'dispatch'").get()).toEqual({ n: 1 });
  expect(dispatchGhaGapfill).toHaveBeenCalledTimes(1);
  expect(prepareGhaGapfillLaunch).toHaveBeenCalledTimes(1);
  // Every GitHub read after the mapping changed targets the run's frozen repository, the finish step's token-step read included.
  const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
  expect(urls.some((url) => url.includes("Org/repo/actions/workflows/"))).toBe(true);
  expect(urls.filter((url) => url.includes("Changed/different"))).toEqual([]);
  expect(urls.at(-1)).toContain("Org/repo/actions/runs/88/jobs");

  // Persist an intent without calling dispatch, then close SQLite and reconstruct modules.
  const preCall = { ...recoveryRun, dispatchId: "pre-call", gapFill: { ...recoveryRun.gapFill!, prNumber: 43 } };
  expect(reserve("pre-call", 43).ok).toBe(true);
  const preCallAdmission = database.modules.admission.read("pre-call");
  queue.stageCommentGapfillLaunch(preCall.dispatchId, {
    record: { issueId: "issue", issueIdentifier: "ENG-1", issueTitle: "Frozen title", dispatchId: "pre-call", teamKey: "ENG", repo: "Org/repo", admissionGeneration: preCallAdmission!.generation, phase: "gap-analysis", trigger: "comment", contract: "envelope" },
    target: { owner: "Org", repo: "repo", workflowFile: mapping.workflowFile }, accepted: false,
  });
  grant("pre-call");
  const ownershipFor = (modules: typeof database.modules) => modules.ownership.createModelSessionOwnership({
    store: modules.store.createModelSessionStore({ keys: modules.keys.createModelSessionKeyProvider({ RUNNER_TOKEN_SECRET: "synthetic-test-key" }), verifyOwner: modules.ownership.sessionOwnerVerifier, authorizeOperator: () => false }),
    probe: () => "unknown",
  });
  const reserved = ownershipFor(database.modules).reserve({ dispatchId: "pre-call", profiles: [{ profileId: "managed-profile", authMode: "subscription" }] });
  if (reserved.status !== "reserved") throw new Error("reservation failed");
  const ownerGeneration = reserved.reservations[0]!.generation;
  for (const stage of ["implementation", "review"]) db.prepare("INSERT INTO model_credential_grant_profiles VALUES ('pre-call', ?, 'managed-profile', 1, ?)").run(stage, ownerGeneration);
  const reopened = await database.reopen();
  const recoveredOwnership = ownershipFor(reopened);
  const releaseOwner = vi.spyOn(recoveredOwnership, "releaseLaunchRejected");
  releaseOwner.mockReturnValueOnce({ status: "rejected", reason: "invalid_state" });
  vi.mocked(getModelAuthRuntime).mockReturnValue({ ownership: recoveredOwnership } as never);
  reopened.production.createProductionImplementationRunServices(input);
  const recovered = captured.deps as ImplementationRunDependencies;
  vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ workflow_runs: [] }) } as Response);
  expect(await recovered.findExistingRun(preCall, 1999)).toBeNull();
  await expect(recovered.launch(preCall)).rejects.toThrow("settlement incomplete");
  expect(reopened.dedup.getDb().prepare("SELECT revoked_at FROM model_credential_grants WHERE grant_id = 'pre-call'").get()).toEqual({ revoked_at: null });
  expect(reopened.log.getJobByDispatchId("pre-call")).toBeNull();
  expect(JSON.stringify(await recovered.launch(preCall))).not.toMatch(/TOKEN-SENTINEL|NONCE-SENTINEL|COMMENT-SENTINEL/);
  expect(await recovered.launch(preCall)).toEqual({ outcome: "unknown" });
  expect(reopened.dedup.getDb().prepare("SELECT revoked_at FROM model_credential_grants WHERE grant_id = 'pre-call'").get()).toEqual({ revoked_at: expect.any(Number) });
  expect(reopened.dedup.getDb().prepare("SELECT recovery_status FROM model_profile_reservations WHERE dispatch_id = 'pre-call'").get()).toEqual({ recovery_status: "released" });
  expect(reopened.admission.read("pre-call")).toEqual(preCallAdmission);
  expect(reopened.log.getJobByDispatchId("pre-call")).toMatchObject({ issueTitle: "Frozen title", repo: "Org/repo", admissionGeneration: preCallAdmission!.generation, contract: "envelope" });
  expect(dispatchGhaGapfill).toHaveBeenCalledTimes(1);
  expect(resolveManagedDecision).toHaveBeenCalledTimes(1);

  // Definite rejection retains its terminal disposition without creating a ghost job.
  const rejectedQueue = reopened.queue.enqueueCommentGapfill({ owner: "Org", repo: "repo", prNumber: 44, commentId: 5678, commenter: "human", instruction: "COMMENT-SENTINEL" });
  const rejectedRun = { ...recoveryRun, dispatchId: "rejected", gapFill: { ...recoveryRun.gapFill!, prNumber: 44, queueItemId: rejectedQueue } };
  expect(reopened.admission.acquire({ dispatchId: "rejected", mappingKey: "ENG", scope: { kind: "pr", issueId: "issue", installationId: "123", repository: "Org/repo", prNumber: 44 }, kind: "gap-fill", backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: "rejected" }, cap: 10 }).ok).toBe(true);
  vi.mocked(dispatchGhaGapfill).mockResolvedValueOnce({ success: false, status: 422, outcome: "rejected" });
  expect(await recovered.launch(rejectedRun)).toEqual({ outcome: "rejected" });
  expect(reopened.queue.getCommentGapfillLaunch("rejected")).toMatchObject({ rejected: { status: 422 } });
  expect(reopened.queue.getCommentGapfillLaunch("pre-call")).not.toBeNull();
  expect(reopened.log.getJobByDispatchId("rejected")).toBeNull();

  // A process died after grant persistence but before intent staging. Use the real
  // shared decision/release path against reopened SQLite, with preparation's replay result.
  const managed = await import("../managed-dispatch-auth.js");
  const shared = await vi.importActual<typeof import("../comment-gapfill-drain.js")>("../comment-gapfill-drain.js");
  vi.mocked(managed.isManagedProject).mockReturnValue(true);
  vi.mocked(managed.prepareManagedDispatch).mockResolvedValue({ kind: "hold", code: "bootstrap_consumed" });
  vi.mocked(resolveManagedDecision).mockImplementation(shared.resolveManagedDecision);
  const noIntentId = reopened.queue.enqueueCommentGapfill({ owner: "Org", repo: "repo", prNumber: 45, commentId: 9999, commenter: "human", instruction: "recover" });
  const noIntent = { ...recoveryRun, dispatchId: "no-intent", gapFill: { ...recoveryRun.gapFill!, prNumber: 45, queueItemId: noIntentId } };
  expect(reopened.admission.acquire({ dispatchId: noIntent.dispatchId, mappingKey: "ENG", scope: { kind: "pr", issueId: "issue", installationId: "123", repository: "Org/repo", prNumber: 45 }, kind: "gap-fill", backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: noIntent.dispatchId }, cap: 10 }).ok).toBe(true);
  const recoveryDb = reopened.dedup.getDb();
  recoveryDb.prepare("INSERT INTO model_credential_grants (grant_id, dispatch_id, snapshot_id, project_key, backend, audience, bearer_hash, scope_json, expires_at) VALUES ('no-intent-grant', 'no-intent', 'snapshot', 'ENG', 'gha', 'runner', 'hash', '{}', 9999999999999)").run();
  const noIntentOwner = recoveredOwnership.reserve({ dispatchId: noIntent.dispatchId, profiles: [{ profileId: "recovery-profile", authMode: "subscription" }] });
  if (noIntentOwner.status !== "reserved") throw new Error("reservation failed");
  recoveryDb.prepare("INSERT INTO model_credential_grant_profiles VALUES ('no-intent-grant', 'implementation', 'recovery-profile', 1, ?)").run(noIntentOwner.reservations[0]!.generation);
  // Recreate production dependencies only after persistence, as on process restart.
  reopened.production.createProductionImplementationRunServices(input);
  const noIntentDeps = captured.deps as ImplementationRunDependencies;
  const beforeDispatch = vi.mocked(dispatchGhaGapfill).mock.calls.length;
  const beforePrepare = vi.mocked(prepareGhaGapfillLaunch).mock.calls.length;
  // An adopted run without an intent is never a cleanup authorization.
  const adoptedJob = reopened.log.appendLog({ issueId: "issue", issueIdentifier: "ENG-1", repo: "Org/repo", dispatchId: noIntent.dispatchId, status: "running" });
  reopened.log.attachJobRunIdIfMissing(adoptedJob, 999);
  const ownerReleaseCount = releaseOwner.mock.calls.length;
  await expect(noIntentDeps.launch(noIntent)).rejects.toThrow("settlement incomplete");
  expect(releaseOwner).toHaveBeenCalledTimes(ownerReleaseCount);
  expect(reopened.admission.read(noIntent.dispatchId)?.releasedAt).toBeNull();
  expect(recoveryDb.prepare("SELECT revoked_at FROM model_credential_grants WHERE grant_id = 'no-intent-grant'").get()).toEqual({ revoked_at: null });
  recoveryDb.prepare("DELETE FROM dispatch_log WHERE id = ?").run(adoptedJob);
  releaseOwner.mockReturnValueOnce({ status: "rejected", reason: "invalid_state" });
  await expect(noIntentDeps.launch(noIntent)).rejects.toThrow("settlement incomplete");
  expect(reopened.admission.read(noIntent.dispatchId)?.releasedAt).toBeNull();
  expect(recoveryDb.prepare("SELECT revoked_at FROM model_credential_grants WHERE grant_id = 'no-intent-grant'").get()).toEqual({ revoked_at: null });
  expect(reopened.queue.getCommentGapfillLaunch(noIntent.dispatchId)).toBeNull();
  expect(await noIntentDeps.launch(noIntent)).toEqual({ outcome: "rejected" });
  expect(reopened.admission.read(noIntent.dispatchId)?.releasedAt).toBeNull();
  expect(recoveryDb.prepare("SELECT revoked_at FROM model_credential_grants WHERE grant_id = 'no-intent-grant'").get()).toEqual({ revoked_at: expect.any(Number) });
  expect(reopened.queue.getCommentGapfillItem(noIntentId)?.status).toBe("pending");
  expect(dispatchGhaGapfill).toHaveBeenCalledTimes(beforeDispatch);
  expect(prepareGhaGapfillLaunch).toHaveBeenCalledTimes(beforePrepare);
  expect(recoveryDb.prepare("SELECT COUNT(*) AS n FROM model_credential_grants WHERE dispatch_id = 'no-intent'").get()).toEqual({ n: 1 });
  // Accepted/adopted recovery above retained its exact grant despite shared recovery.
  expect(recoveryDb.prepare("SELECT revoked_at FROM model_credential_grants WHERE dispatch_id = 'dispatch'").get()).toEqual({ revoked_at: null });

});

it.each(["unchanged", "missing", "opted-out", "snapshot-before-grant"])("replays real managed preparation after SQLite restart with %s config", async configuration => {
  for (const path of ["../dedup.js", "../dispatch-admission.js", "../log.js", "../comment-gapfill-queue.js", "../agent-run-preparation.js"]) vi.doUnmock(path);
  const database = await testDb({ modules: {
    production: () => import("../restate/implementation-run-production.js"),
    queue: () => import("../comment-gapfill-queue.js"), admission: () => import("../dispatch-admission.js"),
    dedup: () => import("../dedup.js"), config: () => import("../agent-config-store.js"),
    sessions: () => import("../model-session-store.js"), keys: () => import("../model-session-keys.js"),
    ownership: () => import("../model-session-ownership.js"), prep: () => import("../agent-run-preparation.js"),
  } });
  const makeRuntime = (m: typeof database.modules) => {
    const sessionStore = m.sessions.createModelSessionStore({ keys: m.keys.createModelSessionKeyProvider({ RUNNER_TOKEN_SECRET: "synthetic-key" }), verifyOwner: m.ownership.sessionOwnerVerifier, authorizeOperator: () => false });
    const ownership = m.ownership.createModelSessionOwnership({ store: sessionStore, probe: () => "unknown" });
    const credentials = { sessionStore, resolveProtectedSecret: () => "synthetic-api-key" };
    return { sessionStore, ownership, credentials, preparationDeps: () => ({ ownership, credentials,
      readDefaultBranchWorkflows: async () => ({ ".github/workflows/comment-trigger.yml": null, ".github/workflows/claude-kg-refresh.yml": null, ".github/workflows/claude-implement.yml": "# ai-implement-capability: stage-agent-config-v1\n# ai-implement-capability: stage-agent-launch-context-v1" }),
      checkRunnerCapability: async () => true,
    }) };
  };
  const m = database.modules;
  m.config.saveAccountProfileRevision({ profileId: "api", identity: "API", revision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key", metadata: { credentialRef: "model-account:api" } });
  const stage = { agent: "claude" as const, provider: "anthropic" as const, model: "m", accountProfileId: "api", invocationTimeoutMs: 60000 };
  m.config.setOrchestratorDefaults({ version: 1, mode: "configured", stages: { planning: stage, implementation: stage, review: stage } });
  m.config.setProjectConfigured("ENG", true);
  const actual = await vi.importActual<typeof import("../managed-dispatch-auth.js")>("../managed-dispatch-auth.js");
  const req = { dispatchId: "before-intent", projectKey: "ENG", backend: "github-actions" as const, owner: "Org", repo: "repo", workflowFile: "claude-implement.yml" };
  const initialRuntime = makeRuntime(m);
  if (configuration === "snapshot-before-grant") initialRuntime.credentials.resolveProtectedSecret = () => "";
  const initial = await actual.prepareManagedDispatch(req, initialRuntime);
  if (configuration === "snapshot-before-grant") {
    expect(initial.kind).toBe("refuse");
    const frozen = m.prep.loadStoredSnapshot(req.dispatchId);
    expect(frozen).not.toBeNull();
    expect(m.dedup.getDb().prepare("SELECT * FROM model_credential_grants").all()).toEqual([]);
    m.config.setProjectConfigured("ENG", false);
    const reopened = await database.reopen();
    const managed = await import("../managed-dispatch-auth.js");
    const replay = await vi.importActual<typeof import("../managed-dispatch-auth.js")>("../managed-dispatch-auth.js");
    vi.mocked(managed.isManagedProject).mockImplementation(replay.isManagedProject);
    vi.mocked(managed.prepareManagedDispatch).mockImplementation(replay.prepareManagedDispatch);
    const shared = await vi.importActual<typeof import("../comment-gapfill-drain.js")>("../comment-gapfill-drain.js");
    const runtime = makeRuntime(reopened);
    const admission = reopened.admission.acquire({ dispatchId: req.dispatchId, mappingKey: "ENG", scope: { kind: "pr", issueId: "issue", installationId: "123", repository: "Org/repo", prNumber: 42 }, kind: "gap-fill", backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: req.dispatchId }, cap: 10 });
    if (!admission.ok) throw new Error("expected admission");
    // A fresh opted-out dispatch still uses legacy credentials, without persisting a snapshot.
    expect(await shared.resolveManagedDecision({ modelAuthRuntime: runtime }, { id: 1 },
      { ...req, dispatchId: "fresh-opted-out" }, admission, "ENG-1")).toEqual({ kind: "legacy" });
    expect(reopened.prep.loadStoredSnapshot("fresh-opted-out")).toBeNull();
    const decision = await shared.resolveManagedDecision({ modelAuthRuntime: runtime }, { id: 1 },
      req, admission, "ENG-1");
    expect(decision?.kind).toBe("launch");
    if (decision?.kind !== "launch") throw new Error("frozen dispatch lost managed selection");
    expect(decision.snapshot).toEqual(frozen);
    expect(decision.takeBootstrap()).toBeDefined();
    expect(reopened.dedup.getDb().prepare("SELECT dispatch_id FROM model_credential_grants").all()).toEqual([{ dispatch_id: req.dispatchId }]);
    expect(prepareGhaGapfillLaunch).not.toHaveBeenCalled();
    expect(dispatchGhaGapfill).not.toHaveBeenCalled();
    return;
  }
  if (initial.kind !== "launch") throw new Error(JSON.stringify(initial));
  expect(initial.takeBootstrap()).toBeDefined();
  expect(initial.takeBootstrap()).toBeUndefined();
  const grantId = initial.grant.grantId;
  const queueItemId = m.queue.enqueueCommentGapfill({ owner: "Org", repo: "repo", prNumber: 42, commentId: 8888, commenter: "human", instruction: "recover" });
  const recoveryRun = { ...run, dispatchId: req.dispatchId, gapFill: { ...run.gapFill!, queueItemId } };
  const reservation = m.admission.acquire({ dispatchId: req.dispatchId, mappingKey: "ENG", scope: { kind: "pr", issueId: "issue", installationId: "123", repository: "Org/repo", prNumber: 42 }, kind: "gap-fill", backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: req.dispatchId }, cap: 10 });
  expect(reservation.ok).toBe(true);
  expect(m.queue.getCommentGapfillLaunch(req.dispatchId)).toBeNull();
  const reopened = await database.reopen();
  const runtime = makeRuntime(reopened);
  vi.mocked(getModelAuthRuntime).mockReturnValue(runtime);
  const managed = await import("../managed-dispatch-auth.js");
  const replay = await vi.importActual<typeof import("../managed-dispatch-auth.js")>("../managed-dispatch-auth.js");
  vi.mocked(managed.isManagedProject).mockImplementation(replay.isManagedProject);
  vi.mocked(managed.prepareManagedDispatch).mockImplementation(replay.prepareManagedDispatch);
  const shared = await vi.importActual<typeof import("../comment-gapfill-drain.js")>("../comment-gapfill-drain.js");
  vi.mocked(resolveManagedDecision).mockImplementation(shared.resolveManagedDecision);
  // Prove the actual retry returns no credential and cannot create another grant.
  expect(await replay.prepareManagedDispatch(req, runtime)).toEqual({ kind: "hold", code: "bootstrap_consumed" });
  if (configuration === "missing") input.getMapping = () => undefined;
  if (configuration === "opted-out") reopened.config.setProjectConfigured("ENG", false);
  reopened.production.createProductionImplementationRunServices(input);
  const deps = captured.deps as ImplementationRunDependencies;
  const db = reopened.dedup.getDb();
  expect(await deps.findExistingRun(recoveryRun, 1999)).toBeNull();
  db.prepare("UPDATE model_credential_grants SET consumed_at = 1 WHERE grant_id = ?").run(grantId);
  await expect(deps.launch(recoveryRun)).rejects.toThrow("settlement incomplete");
  expect(db.prepare("SELECT revoked_at FROM model_credential_grants WHERE grant_id = ?").get(grantId)).toEqual({ revoked_at: null });
  db.prepare("UPDATE model_credential_grants SET consumed_at = NULL WHERE grant_id = ?").run(grantId);
  db.exec("CREATE TRIGGER fail_revoke BEFORE UPDATE OF revoked_at ON model_credential_grants BEGIN SELECT RAISE(FAIL, 'settlement unavailable'); END");
  await expect(deps.launch(recoveryRun)).rejects.toThrow("settlement unavailable");
  expect(reopened.admission.read(req.dispatchId)?.releasedAt).toBeNull();
  expect(db.prepare("SELECT revoked_at FROM model_credential_grants WHERE grant_id = ?").get(grantId)).toEqual({ revoked_at: null });
  expect(reopened.queue.getCommentGapfillLaunch(req.dispatchId)).toBeNull();
  db.exec("DROP TRIGGER fail_revoke");
  expect(await deps.launch(recoveryRun)).toEqual({ outcome: "rejected" });
  expect(reopened.dedup.getDb().prepare("SELECT grant_id, revoked_at FROM model_credential_grants WHERE dispatch_id = ?").all(req.dispatchId)).toEqual([{ grant_id: grantId, revoked_at: expect.any(Number) }]);
  expect(reopened.admission.read(req.dispatchId)?.releasedAt).toBeNull();
  expect(reopened.queue.getCommentGapfillItem(queueItemId)?.status).toBe("pending");
  expect(reopened.queue.getCommentGapfillLaunch(req.dispatchId)).toBeNull();
  expect(prepareGhaGapfillLaunch).not.toHaveBeenCalled();
  expect(dispatchGhaGapfill).not.toHaveBeenCalled();
});


it("retains definite rejection across process loss before journaling and never resurrects the queue", async () => {
  for (const module of ["../agent-run-preparation.js", "../dedup.js", "../dispatch-admission.js", "../log.js", "../comment-gapfill-queue.js"]) vi.doUnmock(module);
  const database = await testDb({ modules: {
    production: () => import("../restate/implementation-run-production.js"),
    queue: () => import("../comment-gapfill-queue.js"),
    admission: () => import("../dispatch-admission.js"),
    log: () => import("../log.js"),
    dedup: () => import("../dedup.js"),
  } });
  const m = database.modules;
  const queueItemId = m.queue.enqueueCommentGapfill({ owner: "Org", repo: "repo", prNumber: 42, commentId: 1234, commenter: "human", instruction: "COMMENT-SENTINEL" });
  const request = { ...run, gapFill: { ...run.gapFill!, queueItemId } };
  expect(m.admission.acquire({ dispatchId: run.dispatchId, mappingKey: "ENG", scope: { kind: "pr", issueId: "issue", installationId: "123", repository: "Org/repo", prNumber: 42 }, kind: "gap-fill", backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: run.dispatchId }, cap: 10 }).ok).toBe(true);
  vi.mocked(dispatchGhaGapfill).mockResolvedValueOnce({ success: false, status: 422, outcome: "rejected" });
  vi.mocked(prepareGhaGapfillLaunch).mockImplementationOnce(async () => {
    m.dedup.getDb().prepare("INSERT INTO model_credential_grants (grant_id, dispatch_id, snapshot_id, project_key, backend, audience, bearer_hash, scope_json, expires_at) VALUES ('rejected-grant', ?, 'snapshot', 'ENG', 'gha', 'runner', 'hash', '{}', 9999999999999)").run(run.dispatchId);
    return { contract: "envelope", runnerImage: undefined, inputs: { token: "TOKEN-SENTINEL" } };
  });
  // Settlement fails after the definite response, before a Restate result can be journaled.
  vi.mocked(settleLaunch).mockImplementationOnce(() => { throw new Error("process lost before journal"); });
  m.production.createProductionImplementationRunServices(input);
  await expect((captured.deps as ImplementationRunDependencies).launch(request)).rejects.toThrow("process lost before journal");
  const original = m.queue.getCommentGapfillLaunch(run.dispatchId);
  expect(original).toMatchObject({ rejected: { status: 422 }, target: { owner: "Org", repo: "repo" } });
  const reopened = await database.reopen();
  input.getMapping = () => undefined;
  reopened.production.createProductionImplementationRunServices(input);
  const recovered = captured.deps as ImplementationRunDependencies;
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await recovered.findExistingRun(request, 1000)).toBeNull();
    expect(await recovered.launch(request)).toEqual({ outcome: "rejected" });
    expect(reopened.queue.getCommentGapfillItem(queueItemId)?.status).toBe("failed");
  }
  expect(reopened.dedup.getDb().prepare("SELECT revoked_at FROM model_credential_grants WHERE grant_id = 'rejected-grant'").get()).toEqual({ revoked_at: expect.any(Number) });
  expect(reopened.queue.getCommentGapfillLaunch(run.dispatchId)).toEqual(original);
  expect(reopened.log.getJobByDispatchId(run.dispatchId)).toBeNull();
  expect(prepareGhaGapfillLaunch).toHaveBeenCalledTimes(1);
  expect(resolveManagedDecision).toHaveBeenCalledTimes(1);
  expect(dispatchGhaGapfill).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(reopened.dedup.getDb().prepare("SELECT recovery_json FROM comment_gapfill_launch").all())).not.toMatch(/TOKEN-SENTINEL|NONCE-SENTINEL|COMMENT-SENTINEL/);
});

it.each(["retarget", "remove"].flatMap(drift => ["insert", "binding"].map(failure => ({ drift, failure }))))("persists unstaged adoption across restart: $drift / $failure", async ({ drift, failure }) => {
  for (const module of ["../agent-run-preparation.js", "../dedup.js", "../dispatch-admission.js", "../log.js", "../comment-gapfill-queue.js"]) vi.doUnmock(module);
  const database = await testDb({ modules: {
    production: () => import("../restate/implementation-run-production.js"), queue: () => import("../comment-gapfill-queue.js"),
    log: () => import("../log.js"), dedup: () => import("../dedup.js"), admission: () => import("../dispatch-admission.js"),
  } });
  let m = database.modules;
  const queueItemId = m.queue.enqueueCommentGapfill({ owner: "Org", repo: "repo", prNumber: 42, commentId: 1234, commenter: "human", instruction: "COMMENT-SENTINEL" });
  const req = { ...run, gapFill: { ...run.gapFill!, queueItemId } };
  expect(m.admission.acquire({ dispatchId: req.dispatchId, mappingKey: "ENG", scope: { kind: "pr", issueId: "issue", installationId: "123", repository: "Org/repo", prNumber: 42 }, kind: "gap-fill", backend: "github-actions", lifecycleOwner: { kind: "restate", attemptId: req.dispatchId }, cap: 10 }).ok).toBe(true);
  m.log.appendLog({ issueId: "issue", issueIdentifier: "ENG-1", issueTitle: "Frozen title", repo: "Org/repo", status: "completed" });
  const db = m.dedup.getDb();
  db.prepare("INSERT INTO model_credential_grants (grant_id, dispatch_id, snapshot_id, project_key, backend, audience, bearer_hash, scope_json, expires_at) VALUES ('adopted', 'dispatch', 'snapshot', 'ENG', 'gha', 'runner', 'hash', '{}', 9999999999999)").run();
  db.prepare("UPDATE model_credential_grants SET consumed_at = 1 WHERE grant_id = 'adopted'").run();
  db.exec(failure === "insert"
    ? "CREATE TRIGGER fail_adoption BEFORE INSERT ON dispatch_log BEGIN SELECT RAISE(FAIL, 'adoption interrupted'); END"
    : "CREATE TRIGGER fail_adoption BEFORE UPDATE OF run_id ON dispatch_log BEGIN SELECT RAISE(FAIL, 'adoption interrupted'); END");
  runs([88]);
  m.production.createProductionImplementationRunServices(input);
  await expect((captured.deps as ImplementationRunDependencies).findExistingRun(req, 1000)).rejects.toThrow("adoption interrupted");
  expect(m.queue.getCommentGapfillLaunch(req.dispatchId)).toMatchObject({ accepted: true, target: { owner: "Org", repo: "repo", workflowFile: mapping.workflowFile }, record: { issueTitle: "Frozen title" } });
  expect(m.queue.getCommentGapfillItem(queueItemId)?.status).toBe("pending");
  db.exec("DROP TRIGGER fail_adoption");
  input.getMapping = () => drift === "remove" ? undefined : { ...mapping, owner: "Changed", repo: "different", workflowFile: "changed.yml" };
  m = await database.reopen();
  m.production.createProductionImplementationRunServices(input);
  const deps = captured.deps as ImplementationRunDependencies;
  runs([88]);
  expect(await deps.findExistingRun(req, 1000)).toBe("88");
  expect(fetch).toHaveBeenLastCalledWith(expect.stringContaining(`/Org/repo/actions/workflows/${mapping.workflowFile}/runs?`), expect.anything());
  expect(await deps.findExistingRun(req, 1000)).toBe("88");
  const job = m.log.getJobByDispatchId(req.dispatchId)!;
  expect(job).toMatchObject({ issueTitle: "Frozen title", runId: 88 });
  expect(m.dedup.getDb().prepare("SELECT count(*) AS count FROM dispatch_log WHERE dispatch_id = 'dispatch'").get()).toEqual({ count: 1 });
  expect(m.queue.getCommentGapfillItem(queueItemId)?.status).toBe("dispatched");
  await deps.readStatus(req, "88");
  expect(getWorkflowRunStatus).toHaveBeenLastCalledWith("TOKEN-SENTINEL", "Org", "repo", 88);
  expect(await deps.stop(req, "88")).toBe(true);
  expect(cancelWorkflowRun).toHaveBeenLastCalledWith("TOKEN-SENTINEL", "Org", "repo", 88);
  expect(getInstallationToken).toHaveBeenLastCalledWith("app", "key", "Org");
  expect(m.dedup.getDb().prepare("SELECT revoked_at FROM model_credential_grants WHERE grant_id = 'adopted'").get()).toEqual({ revoked_at: null });
  expect(JSON.stringify(m.dedup.getDb().prepare("SELECT recovery_json FROM comment_gapfill_launch").all())).not.toMatch(/TOKEN-SENTINEL|NONCE-SENTINEL|COMMENT-SENTINEL/);
  expect(prepareGhaGapfillLaunch).not.toHaveBeenCalled();
  expect(dispatchGhaGapfill).not.toHaveBeenCalled();
  expect(resolveManagedDecision).not.toHaveBeenCalled();
});

it("dispatches synthetic roll-up review without fix instructions", async () => {
  const { ROLLUP_REVIEW_COMMENTER } = await import("../comment-gapfill-queue.js");
  const item = vi.mocked(getCommentGapfillItem).getMockImplementation()!(1)!;
  vi.mocked(getCommentGapfillItem).mockReturnValue({ ...item, commenter: ROLLUP_REVIEW_COMMENTER, instruction: `Review the feature-branch roll-up at head ${"a".repeat(40)}. Post an advisory verdict in the PR conversation.` });
  expect(await d.launch(run)).toEqual({ outcome: "accepted", jobId: "88" });
  expect(buildCommentGapfillInstruction).toHaveBeenCalledWith(expect.stringContaining("a".repeat(40)), []);
  expect(prepareGhaGapfillLaunch).toHaveBeenCalledWith(expect.objectContaining({
    reviewOnly: { expectedHeadSha: "a".repeat(40), reviewers: expect.arrayContaining([{ id: "integration-review", gates: true }]) },
  }));
});

it("replays a refused dispatch after skipping even when capacity becomes available", async () => {
  vi.mocked(getCommentGapfillRefusal).mockReturnValue("at_capacity");
  vi.mocked(getCommentGapfillItem).mockReturnValue({ status: "skipped", refusalCount: 3 } as never);
  expect(await d.reserve(run)).toEqual({ ok: false, reason: "at_capacity" });
  expect(acquire).not.toHaveBeenCalled();
});
