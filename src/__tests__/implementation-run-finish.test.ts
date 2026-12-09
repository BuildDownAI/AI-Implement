import { describe, it, expect, vi } from "vitest";
import { finishImplementationJob, type ImplementationFinishDependencies } from "../restate/implementation-run-finish.js";
import type { Job } from "../log.js";
import { makeJob } from "./helpers/builders.js";

const PR = "https://github.com/o/r/pull/7";
const FAILURE = { code: "X", stage: "agent", category: "permanent", message: "m" } as unknown as Job["failure"];

function setup(job: Job | null, merged = false) {
  const deps = {
    getJob: vi.fn(() => job),
    closeRow: vi.fn(),
    isPrMerged: vi.fn(async () => merged),
    finalize: vi.fn(async () => {}),
    remediateStuck: vi.fn(async () => {}),
    clearWorkingState: vi.fn(async () => {}),
  } satisfies ImplementationFinishDependencies;
  return deps;
}

describe("finishImplementationJob", () => {
  it("callback success with a PR: ready for review is not repeated when the callback made the transition", async () => {
    const deps = setup(makeJob({ status: "running", approved: true, conclusion: "runner_approved", prUrl: PR }));
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.closeRow).toHaveBeenCalledWith(expect.anything(), "completed", "runner_approved", { skipAdmissionRelease: true });
    expect(deps.finalize).not.toHaveBeenCalled();
  });

  it("callback success whose PR already merged routes to the merged finalizer", async () => {
    const deps = setup(makeJob({ status: "running", approved: true, conclusion: "runner_approved", prUrl: PR }), true);
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.finalize).toHaveBeenCalledWith({ kind: "merged", prUrl: PR }, expect.anything());
  });

  it.each(["run_ended", "deadline"] as const)("callback no_work on a grouping parent finalizes no_work after %s", async kind => {
    const deps = setup(makeJob({ status: "completed", conclusion: "no_work", groupingParent: true, prUrl: null }));
    await finishImplementationJob(deps, "d", { kind });
    expect(deps.closeRow).not.toHaveBeenCalled();
    expect(deps.remediateStuck).not.toHaveBeenCalled();
    expect(deps.finalize).toHaveBeenCalledWith({ kind: "no_work" }, expect.anything());
  });

  it("a grouping parent with a verification failure and no PR finalizes failed", async () => {
    const failure = {
      code: "VERIFY_FAILED", category: "unknown" as const, stage: "feedback-loop",
      attempt: 1, retryable: false,
      message: "The grouping parent did not pass the required verification.",
      evidence: { truncated: false },
    };
    const job = makeJob({ status: "running", groupingParent: true, prUrl: null, failure, conclusion: "VERIFY_FAILED" });
    const deps = setup(job);
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.finalize).toHaveBeenCalledExactlyOnceWith({ kind: "failed", conclusion: "VERIFY_FAILED" }, job);
    expect(deps.finalize).not.toHaveBeenCalledWith({ kind: "no_work" }, expect.anything());
  });

  it("callback failure with a draft PR closes the row and passes no outcome", async () => {
    const deps = setup(makeJob({ status: "running", failure: FAILURE, failureCommentedAt: 1, conclusion: "REVIEW_UNAPPROVED", prUrl: PR }));
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.closeRow).toHaveBeenCalledWith(expect.anything(), "failed", "REVIEW_UNAPPROVED", { skipAdmissionRelease: true });
    expect(deps.finalize).not.toHaveBeenCalled();
  });

  describe.each(["run_ended", "deadline"] as const)("reported gap-fill failure after %s", kind => {
    it.each([FAILURE, null])("preserves the failed row (failure=%s)", async failure => {
      const job = makeJob({ phase: "gap-analysis", status: "failed", conclusion: "REVIEW_UNAPPROVED", prUrl: PR, failure });
      const deps = { ...setup(job), neverStarted: vi.fn(async () => true) };
      await finishImplementationJob(deps, "d", { kind });
      expect(deps.closeRow).not.toHaveBeenCalled();
      expect(deps.neverStarted).not.toHaveBeenCalled();
      expect(deps.finalize).not.toHaveBeenCalled();
      expect(deps.remediateStuck).not.toHaveBeenCalled();
      expect(job).toMatchObject({ status: "failed", conclusion: "REVIEW_UNAPPROVED", failure });
    });
  });

  it("callback failure with no PR runs the failure fix-up", async () => {
    const deps = setup(makeJob({ status: "failed", failure: FAILURE, failureCommentedAt: 1, conclusion: "boom", prUrl: null }));
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.closeRow).not.toHaveBeenCalled();
    expect(deps.finalize).toHaveBeenCalledWith({ kind: "failed", conclusion: "boom" }, expect.anything());
  });

  it("external review pending is closed without a second ticket move", async () => {
    const deps = setup(makeJob({ status: "completed", conclusion: "external_review_pending", prUrl: PR }));
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.closeRow).not.toHaveBeenCalled();
    expect(deps.finalize).not.toHaveBeenCalled();
  });

  describe.each(["completed", "failed"] as const)("review-only callback (%s)", status => {
    it.each(["run_ended", "deadline", "cancelled"] as const)("preserves the advisory outcome after %s", async kind => {
      const job = makeJob({ status, conclusion: "rollup_review", approved: false, prUrl: PR });
      const deps = setup(job, true);
      expect(await finishImplementationJob(deps, "d", { kind })).toEqual({});
      expect(deps.closeRow).not.toHaveBeenCalled();
      expect(deps.finalize).not.toHaveBeenCalled();
      expect(deps.remediateStuck).not.toHaveBeenCalled();
      expect(deps.isPrMerged).not.toHaveBeenCalled();
      expect(deps.clearWorkingState).not.toHaveBeenCalled();
      expect(job).toMatchObject({ status, conclusion: "rollup_review", approved: false });
    });

    it("a completed blank-parent roll-up succeeds without failure remediation or a tracker move", async () => {
      const job = makeJob({ status: "completed", conclusion: "rollup_review", approved: true, prUrl: PR });
      const deps = setup(job, true);
      expect(await finishImplementationJob(deps, "d", { kind: "run_ended" })).toEqual({});
      expect(deps.closeRow).not.toHaveBeenCalled();
      expect(deps.finalize).not.toHaveBeenCalled();
      expect(deps.remediateStuck).not.toHaveBeenCalled();
      expect(job).toMatchObject({ status: "completed", conclusion: "rollup_review", approved: true });
    });

  });

  it("backend ended with no callback writes failed/ended_without_callback, then the fix-up", async () => {
    const deps = setup(makeJob({ status: "running" }));
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.closeRow).toHaveBeenCalledWith(expect.anything(), "failed", "ended_without_callback", { skipAdmissionRelease: true });
    expect(deps.finalize).toHaveBeenCalledWith({ kind: "failed", conclusion: "ended_without_callback" }, expect.anything());
  });

  it("operator cancel clears the working state and releases as cancelled", async () => {
    const deps = setup(makeJob({ status: "failed", conclusion: "operator_cancelled" }));
    expect(await finishImplementationJob(deps, "d", { kind: "run_ended" })).toEqual({ release: "cancelled" });
    expect(deps.clearWorkingState).toHaveBeenCalled();
    expect(deps.finalize).not.toHaveBeenCalled();
  });

  it("a grouping parent at deadline with no callback runs the bounded stuck cleanup", async () => {
    const deps = setup(makeJob({ status: "running", groupingParent: true }));
    await finishImplementationJob(deps, "d", { kind: "deadline" });
    expect(deps.remediateStuck).toHaveBeenCalledWith(expect.anything(), "ttl_expired");
    expect(deps.finalize).not.toHaveBeenCalled();
    expect(deps.closeRow).not.toHaveBeenCalled();
  });

  it("a deadline after an approving callback does not overwrite it", async () => {
    const deps = setup(makeJob({ status: "running", approved: true, conclusion: "runner_approved", prUrl: PR }));
    await finishImplementationJob(deps, "d", { kind: "deadline" });
    expect(deps.remediateStuck).not.toHaveBeenCalled();
    expect(deps.closeRow).toHaveBeenCalledWith(expect.anything(), "completed", "runner_approved", { skipAdmissionRelease: true });
  });

  it("an escape closes an open row without releasing and runs the failure fix-up", async () => {
    const deps = setup(makeJob({ status: "running" }));
    await finishImplementationJob(deps, "d", { kind: "cancelled" });
    expect(deps.closeRow).toHaveBeenCalledWith(expect.anything(), "failed", "workflow_cancelled", { skipAdmissionRelease: true });
    expect(deps.finalize).toHaveBeenCalledWith({ kind: "failed", conclusion: "workflow_cancelled" }, expect.anything());
  });

  it("a missing row is a no-op", async () => {
    const deps = setup(null);
    expect(await finishImplementationJob(deps, "d", { kind: "run_ended" })).toEqual({});
    expect(deps.finalize).not.toHaveBeenCalled();
  });
});

describe("never-started diagnostic", () => {
  it("fails an unreported grouping parent when the machine started", async () => {
    const job = makeJob({ status: "running", groupingParent: true });
    const deps = { ...setup(job), neverStarted: vi.fn(async () => false) };
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.neverStarted).toHaveBeenCalledExactlyOnceWith(job);
    expect(deps.closeRow).toHaveBeenCalledExactlyOnceWith(job, "failed", "ended_without_callback", { skipAdmissionRelease: true });
    expect(deps.finalize).toHaveBeenCalledExactlyOnceWith({ kind: "failed", conclusion: "ended_without_callback" }, job);
  });

  it.each([
    { approved: true, conclusion: "runner_approved", prUrl: PR },
    { failure: FAILURE, conclusion: "boom" },
    { conclusion: "external_review_pending", prUrl: PR },
    { conclusion: "rollup_review", prUrl: PR },
    { status: "failed" as const, conclusion: "operator_cancelled" },
  ])("preserves explicit $conclusion over the diagnostic", async callback => {
    const job = makeJob({ status: "running", groupingParent: true, ...callback });
    const deps = { ...setup(job), neverStarted: vi.fn(async () => true) };
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.neverStarted).not.toHaveBeenCalled();
    expect(deps.closeRow).not.toHaveBeenCalledWith(job, "failed", "fly_machine_never_started", expect.anything());
    if (callback.conclusion === "boom") {
      expect(deps.finalize).toHaveBeenCalledExactlyOnceWith({ kind: "failed", conclusion: "boom" }, job);
    } else {
      expect(deps.finalize).not.toHaveBeenCalled();
    }
  });

  it("fails a never-started grouping parent instead of finalizing no_work", async () => {
    const job = makeJob({ status: "running", groupingParent: true, prUrl: null });
    const deps = { ...setup(job), neverStarted: vi.fn(async () => true) };
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.closeRow).toHaveBeenCalledExactlyOnceWith(job, "failed", "fly_machine_never_started", { skipAdmissionRelease: true });
    expect(deps.finalize).toHaveBeenCalledExactlyOnceWith({ kind: "failed", conclusion: "fly_machine_never_started" }, job);
    expect(deps.finalize).not.toHaveBeenCalledWith({ kind: "no_work" }, expect.anything());
  });

  it.each([
    { value: true, groupingParent: false },
    { value: false, groupingParent: false },
    { value: true, groupingParent: true },
  ])("preserves the conclusion on retry ($value, groupingParent=$groupingParent)", async ({ value, groupingParent }) => {
    const job = makeJob({ status: "running", groupingParent });
    const deps: ImplementationFinishDependencies = {
      ...setup(job),
      neverStarted: vi.fn(async () => value),
      closeRow: vi.fn((row, status, conclusion) => { Object.assign(row, { status, conclusion }); }),
    };
    const conclusion = value ? "fly_machine_never_started" : "ended_without_callback";
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.closeRow).toHaveBeenCalledWith(job, "failed", conclusion, { skipAdmissionRelease: true });
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.neverStarted).toHaveBeenCalledTimes(1);
    expect(deps.finalize).toHaveBeenNthCalledWith(2, { kind: "failed", conclusion }, job);
    expect(job.conclusion).toBe(conclusion);
  });
});

// A GitHub Actions run whose token step failed never starts its runner, so it is told apart from a run that ended silently (AII-1546).
describe("token-step diagnostic", () => {
  it.each([
    [true, "app_token_step_failed"],
    [false, "ended_without_callback"],
  ] as const)("an unreported run whose token step failed=%s closes as %s", async (failed, conclusion) => {
    const job = makeJob({ status: "running" });
    const deps = { ...setup(job), tokenStepFailed: vi.fn(async () => failed) };
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.tokenStepFailed).toHaveBeenCalledExactlyOnceWith(job);
    expect(deps.closeRow).toHaveBeenCalledExactlyOnceWith(job, "failed", conclusion, { skipAdmissionRelease: true });
    expect(deps.finalize).toHaveBeenCalledExactlyOnceWith({ kind: "failed", conclusion }, job);
  });

  it("fails a grouping parent whose token step failed instead of finalizing no_work", async () => {
    const job = makeJob({ status: "running", groupingParent: true, prUrl: null });
    const deps = { ...setup(job), tokenStepFailed: vi.fn(async () => true) };
    await finishImplementationJob(deps, "d", { kind: "run_ended" });
    expect(deps.finalize).toHaveBeenCalledExactlyOnceWith({ kind: "failed", conclusion: "app_token_step_failed" }, job);
  });

  it("is not read once the Fly diagnostic answered, nor for a run whose callback reported", async () => {
    const unreported = makeJob({ status: "running" });
    const fly = { ...setup(unreported), neverStarted: vi.fn(async () => true), tokenStepFailed: vi.fn(async () => true) };
    await finishImplementationJob(fly, "d", { kind: "run_ended" });
    expect(fly.tokenStepFailed).not.toHaveBeenCalled();
    expect(fly.finalize).toHaveBeenCalledExactlyOnceWith({ kind: "failed", conclusion: "fly_machine_never_started" }, unreported);

    const reported = makeJob({ status: "running", failure: FAILURE, conclusion: "boom" });
    const callback = { ...setup(reported), tokenStepFailed: vi.fn(async () => true) };
    await finishImplementationJob(callback, "d", { kind: "run_ended" });
    expect(callback.tokenStepFailed).not.toHaveBeenCalled();
    expect(callback.finalize).toHaveBeenCalledExactlyOnceWith({ kind: "failed", conclusion: "boom" }, reported);
  });
});
