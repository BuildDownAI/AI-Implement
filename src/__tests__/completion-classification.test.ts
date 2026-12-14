import { describe, expect, it } from "vitest";
import {
  buildRunUrl,
  classificationForFailure,
  classifyCompletion,
  deriveLastSuccessfulStage,
  monitorFailureCommentPrefix,
  renderClassification,
  renderFailureRecord,
  sensitiveFilesGuardrailClassification,
  shouldPostMonitorClassificationComment,
  TROUBLESHOOTING_URL,
} from "../completion-classification.js";
import { formatFailureComment } from "../runner-callback.js";
import type { Job, JobStatus } from "../log.js";
import { GUARDRAIL_REASON_MAX_CHARS, redactAndCap } from "../pipeline/failure-classification.js";
import type { FailureRecord } from "../pipeline/failure-classification.js";
import { formatSensitiveFilesError } from "../pipeline/sensitive-files.js";
import { DEFAULT_RETRY_POLICY } from "../pipeline/retry-backoff.js";
import { makeJob } from "./helpers/builders.js";

const PR = "https://github.com/org/repo/pull/1";

it.each([
  ["PROVIDER_AUTH", "The model provider refused the credential of the account. Set the key or sign in again for that account at /admin#models, then run it again."],
  ["GIT_AUTH", "A credential expired or was rejected. Check the GitHub App and provider keys, then run it again."],
])("renders the expected credential advice for %s", (code, nextStep) => {
  const failure: FailureRecord = {
    category: "auth", code, stage: "implement", attempt: 1, retryable: false,
    message: "Credential rejected", evidence: { truncated: false },
  };
  expect(classificationForFailure(failure).remediation).toBe(nextStep);
  expect(renderFailureRecord(failure)).toContain(`**Next step:** ${nextStep}`);
});

describe("classificationForFailure — code-specific next steps", () => {
  const failure: FailureRecord = {
    category: "config",
    code: "PLAN_STATUS_WRITE_FAILED",
    stage: "planning",
    attempt: 1,
    retryable: false,
    message: "The tracker refused the Plan-Complete write. Grant the tracker permission to update issue status.",
    evidence: { truncated: false },
  };
  const nextStep = "The tracker refused a write the plan needs. Fix the tracker setup that the message above names, then use Unpark at /admin#runners.";

  it("gives plan status write failures tracker remediation", () => {
    const classification = classificationForFailure(failure);
    expect(classification.remediation).toBe(nextStep);
    expect(classification.remediation).not.toMatch(/model id|env|config\.yml/i);
  });

  it("keeps the category remediation for other config failures", () => {
    expect(classificationForFailure({ ...failure, code: "PROVIDER_CONFIG" }).remediation).toBe(
      "The run configuration is invalid (model id, env). Fix the mapping or config.yml, then run it again.",
    );
  });

  it("renders the tracker message and the code-specific next step", () => {
    const rendered = renderFailureRecord(failure);
    expect(rendered).toContain("```\n" + failure.message + "\n```");
    expect(rendered).toContain(`**Next step:** ${nextStep}`);
  });
});

// classifyCompletion only reads status/phase/conclusion/prUrl/failure, so those are the arguments.
function jobOf(
  status: JobStatus,
  phase: Job["phase"],
  conclusion: string | null = null,
  prUrl: string | null = null,
  failure: FailureRecord | null = null,
): Job {
  return makeJob({ status, phase, conclusion, prUrl, failure });
}

describe("classifyCompletion", () => {
  it("returns null for a clean success (no noise on the happy path)", () => {
    expect(classifyCompletion(jobOf("completed", "implementation", "exit_0", PR))).toBeNull();
    expect(classifyCompletion(jobOf("completed", "planning", "exit_0"))).toBeNull();
  });

  it("returns null for a benign issue-completed sweep", () => {
    expect(classifyCompletion(jobOf("timed_out", "implementation", "issue_completed_sweep"))).toBeNull();
  });

  it("classifies a review failure with remediation + docs link", () => {
    const c = classifyCompletion(jobOf("review_failed", "implementation", "exit_0", PR));
    expect(c?.summary).toContain("Implementation");
    expect(c?.summary).toContain("review");
    expect(c?.remediation).toBeTruthy();
    expect(c?.docsUrl).toBe(TROUBLESHOOTING_URL);
  });

  it("classifies a timeout as over-scoped", () => {
    const c = classifyCompletion(jobOf("timed_out", "implementation", "container_timeout"));
    expect(c?.summary).toContain("time limit");
    expect(c?.remediation).toContain("over-scoped");
    expect(c?.docsUrl).toBe(TROUBLESHOOTING_URL);
  });

  it("notes max session age for a sweep timeout", () => {
    expect(classifyCompletion(jobOf("timed_out", "planning", "machine_max_age_sweep"))?.summary).toContain(
      "max session age",
    );
  });

  it("returns null for an operator-cancelled run (benign terminal — no tracker comment noise)", () => {
    expect(classifyCompletion(jobOf("failed", "implementation", "operator_cancelled"))).toBeNull();
    expect(classifyCompletion(jobOf("failed", "planning", "operator_cancelled"))).toBeNull();
  });

  it("still classifies a real failure even when a PR was later closed (close does not flip conclusion)", () => {
    // The operator_cancelled conclusion is only written by handleRunnerResult when the runner
    // explicitly reports it. A job whose conclusion is exit_1 stays exit_1 regardless of
    // whether the PR was subsequently closed — the DB invariant guarantees this.
    const c = classifyCompletion(jobOf("failed", "implementation", "exit_1"));
    expect(c).not.toBeNull();
    expect(c?.summary).toBe("The run did not complete.");
  });

  it("has a phase-free summary on failure with no persisted FailureRecord — reportJobCompletion supplies the phase via monitorFailureCommentPrefix, and doubling it here would state it twice (BAC-27112 follow-up)", () => {
    expect(classifyCompletion(jobOf("failed", "planning", "exit_1"))?.summary).not.toMatch(/Planning|Implementation/);
    expect(classifyCompletion(jobOf("failed", "implementation", "exit_1"))?.summary).not.toMatch(/Planning|Implementation/);
  });

  it("still varies remediation by phase even though the summary is phase-free", () => {
    expect(classifyCompletion(jobOf("failed", "planning", "exit_1"))?.remediation).toContain("planning failure");
    expect(classifyCompletion(jobOf("failed", "implementation", "exit_1"))?.remediation).toContain("errored before pushing");
  });

  it("states the phase exactly once, and reads correctly, when the monitor's prefix is layered onto a no-FailureRecord classification (BAC-27112 follow-up)", () => {
    const job = jobOf("failed", "implementation", "exit_1");
    const classification = classifyCompletion(job);
    const rendered = renderClassification(classification!);
    const body = monitorFailureCommentPrefix(job.phase) + rendered;
    expect(body.split("\n")[0]).toBe("⚠️ Implementation failed: The run did not complete.");
    expect(body.match(/Implementation/g)).toHaveLength(1);
    expect(body).not.toContain("Implementation failed: Implementation failed.");
    expect(body).not.toContain("Implementation failed: Failed.");
  });

  it("surfaces the exit code in the failure detail", () => {
    expect(classifyCompletion(jobOf("failed", "implementation", "exit_137"))?.detail).toContain("137");
  });

  it("notes a missing PR when an implementation fails without one (fly conclusion has no exit code)", () => {
    expect(classifyCompletion(jobOf("failed", "implementation", "stopped", null))?.detail).toContain(
      "without opening a PR",
    );
  });

  it("renders a callback body that equals the monitor body minus the phase prefix (BAC-27112 follow-up)", () => {
    const failure: FailureRecord = {
      category: "transient",
      code: "PROVIDER_OVERLOADED",
      stage: "feedback-loop/review-1",
      attempt: 3,
      retryable: true,
      message: "overloaded_error",
      evidence: { stderrTail: "line one\nline two", truncated: false },
    };
    // No PR on either side sidesteps the isInitialRun ambiguity (see the dedicated
    // "existing PR unchanged" test below) and keeps this a pure byte-identity check.
    // executionMode/runId/repo are set so runUrl is populated on both sides too —
    // otherwise this test would pass even if the two sides disagreed on rendering it.
    const job: Job = {
      ...jobOf("failed", "implementation", "exit_1", null, failure),
      executionMode: "github-actions",
      runId: 42,
      repo: "org/repo",
    };
    const classification = classifyCompletion(job);
    expect(classification).not.toBeNull();
    // The monitor's own body (renderClassification output) — phase-free, no prefix.
    const rendered = renderClassification(classification!);
    // The callback's own body (formatFailureComment's return) — also phase-free; the
    // provider (markImplementationFailed) prepends the phase prefix itself afterward,
    // same as the monitor now does in reportJobCompletion.
    const expected = formatFailureComment(undefined, undefined, { failure, runUrl: buildRunUrl(job) });
    expect(rendered).toContain("https://github.com/org/repo/actions/runs/42");
    expect(rendered).toBe(expected);
    // Layering the same phase prefix on both sides must still produce identical final
    // comments — this is the invariant "callback body equals monitor body minus the
    // phase prefix" actually protects once reportJobCompletion adds its own prefix.
    const prefix = monitorFailureCommentPrefix("implementation");
    expect(prefix + rendered).toBe(`⚠️ Implementation failed: ${expected}`);
  });

  it("does not restate the phase in the summary for a persisted failure record — the provider's own prefix supplies it (BAC-27112 follow-up)", () => {
    const failure: FailureRecord = {
      category: "config",
      code: "PROVIDER_CONFIG",
      stage: "setup",
      attempt: 1,
      retryable: false,
      message: "bad model id",
      evidence: { truncated: false },
    };
    const job = jobOf("failed", "planning", "exit_1", null, failure);
    const summary = classifyCompletion(job)?.summary;
    expect(summary).toContain("Failed at stage `setup`");
    expect(summary).not.toContain("Planning");
    expect(summary).not.toContain("Implementation");
  });

  it("stays phase-free even with no persisted failure record — the provider/monitor prefix supplies the phase (BAC-27112 follow-up)", () => {
    expect(classifyCompletion(jobOf("failed", "planning", "exit_1"))?.summary).not.toContain("Planning");
  });

  it("renders the last successful stage alongside the failing stage's own duration when supplied (BAC-27112)", () => {
    const failure: FailureRecord = {
      category: "transient",
      code: "PROVIDER_OVERLOADED",
      stage: "feedback-loop/review-1",
      attempt: 3,
      retryable: true,
      elapsedMs: 65_000,
      message: "overloaded_error",
      evidence: { stderrTail: "line one", truncated: false },
    };
    const job = jobOf("failed", "implementation", "exit_1", PR, failure);
    const c = classifyCompletion(job, "install");
    expect(c?.detail).toContain("Last successful stage: `install`.");
    expect(c?.detail).toContain("Failing stage ran for 1m 5s.");
    expect(c?.detail).not.toContain("Elapsed:");
  });

  it("omits the last successful stage line when not supplied (unknown)", () => {
    const failure: FailureRecord = {
      category: "transient",
      code: "PROVIDER_OVERLOADED",
      stage: "feedback-loop/review-1",
      attempt: 1,
      retryable: true,
      message: "overloaded_error",
      evidence: { truncated: false },
    };
    const job = jobOf("failed", "implementation", "exit_1", PR, failure);
    expect(classifyCompletion(job)?.detail).not.toContain("Last successful stage");
  });

  it("applies the SENSITIVE_FILES_BLOCKED guardrail carve-out to a persisted failure record, byte-identical with formatFailureComment (BAC-27112 follow-up)", () => {
    const failure: FailureRecord = {
      category: "config",
      code: "SENSITIVE_FILES_BLOCKED",
      stage: "push",
      attempt: 1,
      retryable: false,
      message: "Push blocked: 1 sensitive file(s):\n  .env  (.env file)",
      evidence: { truncated: false },
    };
    const job = jobOf("failed", "implementation", "exit_1", PR, failure);
    const rendered = renderClassification(classifyCompletion(job)!);
    expect(rendered).toContain("Blocked by security guardrail");
    expect(rendered).not.toContain("push/SENSITIVE_FILES_BLOCKED");
    const expected = formatFailureComment("SENSITIVE_FILES_BLOCKED", failure.message, { prUrl: PR, failure });
    expect(rendered).toBe(expected);
  });
});

describe("sensitiveFilesGuardrailClassification", () => {
  it("falls back to a generic detail when no reason is given", () => {
    const c = sensitiveFilesGuardrailClassification(undefined);
    expect(c.summary).toContain("🔒");
    expect(c.detail).toContain("Sensitive files detected");
  });

  it("fences the supplied reason so the flagged-file list survives markdownToAdf and a glob's * isn't read as italics", () => {
    const c = sensitiveFilesGuardrailClassification("Push blocked: 1 sensitive file(s):\n  .env  (.env file)");
    expect(c.detail).toBe("```\nPush blocked: 1 sensitive file(s):\n  .env  (.env file)\n```");
    expect(c.detail).toContain(".env");
  });

  it("drops formatSensitiveFilesError's own trailing remediation line from the fenced reason, since `remediation` already says the same thing — the file list and the remediation each appear exactly once", () => {
    const reason = formatSensitiveFilesError([{ file: ".env", description: ".env file" }]);
    const c = sensitiveFilesGuardrailClassification(reason);
    expect(c.detail).toContain(".env");
    expect(c.detail?.match(/Remove/g)?.length ?? 0).toBe(0);
    expect(c.remediation).toContain("Remove or .gitignore the flagged files");
    const rendered = renderClassification(c);
    expect(rendered.match(/Remove/g)?.length ?? 0).toBe(1);
  });
});

describe("SENSITIVE_FILES_BLOCKED guardrail parity between the callback's raw failureReason and a persisted FailureRecord's already redacted/capped message (BAC-27112 follow-up)", () => {
  it("redacts and caps a raw multi-line failureReason through formatFailureComment the same way classifyThrown already redacts/caps a persisted FailureRecord's message, so both paths render identically for the same underlying text and keep the flagged-file list", () => {
    const raw =
      "Push blocked: ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE01 in 1 sensitive file(s)\n  .env  (.env file)";
    const rendered = formatFailureComment("SENSITIVE_FILES_BLOCKED", raw);
    const expected = sensitiveFilesGuardrailClassification(redactAndCap(raw, GUARDRAIL_REASON_MAX_CHARS, []));
    // Redacted: the fake GitHub token never reaches the rendered comment.
    expect(rendered).not.toContain("ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE01");
    // The flagged-file list survives — this is the whole point of redactAndCap over a
    // one-liner, which used to drop everything after the first line.
    expect(rendered).toContain(".env file");
    expect(rendered).toContain(expected.detail!);
  });

  it("leaves a short, single-line failureReason unchanged (no redaction/cap needed)", () => {
    expect(formatFailureComment("SENSITIVE_FILES_BLOCKED", "Push blocked: .env")).toContain(
      "Push blocked: .env",
    );
  });

  it("a whitespace-only reason falls through to the default sentence on both paths, byte-identically (BAC-27112 round-seven fix)", () => {
    const blank = "   \n\t  ";
    const failure: FailureRecord = {
      category: "config",
      code: "SENSITIVE_FILES_BLOCKED",
      stage: "push",
      attempt: 1,
      retryable: false,
      message: blank,
      evidence: { truncated: false },
    };
    const job = jobOf("failed", "implementation", "exit_1", PR, failure);
    const monitorRendered = renderClassification(classifyCompletion(job)!);
    const callbackRendered = formatFailureComment("SENSITIVE_FILES_BLOCKED", blank);
    expect(monitorRendered).toContain("Sensitive files detected in staged changes.");
    // Not fenced: a blank reason is treated as absent, not as an empty fenced block.
    expect(monitorRendered).not.toContain("```");
    expect(monitorRendered).toBe(callbackRendered);
  });
});

describe("monitorFailureCommentPrefix", () => {
  it("matches the planning provider's own prefix", () => {
    expect(monitorFailureCommentPrefix("planning")).toBe("⚠️ Planning failed: ");
  });

  it("matches the implementation provider's own prefix", () => {
    expect(monitorFailureCommentPrefix("implementation")).toBe("⚠️ Implementation failed: ");
  });

  it("names kg-refresh explicitly rather than borrowing the implementation phrase (upstream's fourth RunnerPhase)", () => {
    expect(monitorFailureCommentPrefix("kg-refresh")).toBe("⚠️ KG refresh failed: ");
  });

  it("names a failed gap-fill in the monitor comment", () => {
    const prefix = monitorFailureCommentPrefix("gap-analysis");
    expect(prefix.startsWith("⚠️ Gap-fill failed: ")).toBe(true);
  });
});

describe("shouldPostMonitorClassificationComment", () => {
  it("is false once the callback's own failure comment has posted, regardless of whether a failure record exists", () => {
    expect(shouldPostMonitorClassificationComment({ failureCommentedAt: Date.now() })).toBe(false);
  });

  it("is true for a job with no failure-comment stamp — covers a timeout/cancelled run, a gap-analysis job (the callback never comments for that phase), and an implementation/planning job whose comment call threw (BAC-27112 follow-up)", () => {
    expect(shouldPostMonitorClassificationComment({ failureCommentedAt: null })).toBe(true);
  });

  it("is false for a review_failed job whose callback already posted the coded-unapproved 🟡 comment, even though classifyCompletion still classifies it — reportJobCompletion's willPostMonitorComment gate is what actually suppresses the second, less useful comment (BAC-27112 follow-up)", () => {
    const job: Job = { ...jobOf("review_failed", "implementation", "exit_0", PR), failureCommentedAt: Date.now() };
    expect(classifyCompletion(job)).not.toBeNull();
    expect(shouldPostMonitorClassificationComment(job)).toBe(false);
  });
});

describe("classificationForFailure — PR phrasing", () => {
  const failure: FailureRecord = {
    category: "crash",
    code: "PROCESS_EXIT_NONZERO",
    stage: "push",
    attempt: 1,
    retryable: false,
    message: "exit 1",
    evidence: { truncated: false },
  };

  it("says the work is preserved in a draft PR by default (an initial run)", () => {
    const c = classificationForFailure(failure, PR);
    expect(c.detail).toContain(`The work so far is preserved in a draft PR: ${PR}`);
  });

  it("says the existing PR is unchanged when isInitialRun is explicitly false (gap-fill / repeat run)", () => {
    const c = classificationForFailure(failure, PR, null, null, false);
    expect(c.detail).toContain("The existing PR is unchanged by this run.");
    expect(c.detail).not.toContain("preserved in a draft PR");
  });

  it("says no PR was opened when there's no prUrl at all, regardless of isInitialRun", () => {
    expect(classificationForFailure(failure, undefined, null, null, false).detail).toContain("No PR was opened.");
  });

  it("prints only the bare PR line when isInitialRun is null (the monitor path, reconstructed after the fact) — omitting both the draft-PR and existing-PR-unchanged sentences, since neither is a reliable guess (BAC-27112 follow-up)", () => {
    const c = classificationForFailure(failure, PR, null, null, null);
    expect(c.detail).toContain(`PR: ${PR}`);
    expect(c.detail).not.toContain("preserved in a draft PR");
    expect(c.detail).not.toContain("existing PR is unchanged");
  });

  it("classifyCompletion drives classificationForFailure with isInitialRun=null for a persisted FailureRecord, so the monitor's own comment never asserts the PR's provenance (BAC-27112 follow-up)", () => {
    const c = classifyCompletion(jobOf("failed", "implementation", "exit_1", PR, failure));
    expect(c?.detail).toContain(`PR: ${PR}`);
    expect(c?.detail).not.toContain("preserved in a draft PR");
    expect(c?.detail).not.toContain("existing PR is unchanged");
  });
});

describe("classificationForFailure — PROVIDER_UNAVAILABLE", () => {
  function providerUnavailableFailure(stage: string): FailureRecord {
    return {
      category: "transient",
      code: "PROVIDER_UNAVAILABLE",
      stage,
      attempt: 2,
      retryable: false,
      message: "overloaded_error",
      evidence: { stderrTail: "line one", truncated: false },
    };
  }

  it("reads as partially implemented for the implement stage with a dirty tree (a draft PR opened)", () => {
    const c = classificationForFailure(providerUnavailableFailure("implement"), PR);
    expect(c.summary).toContain("partially implemented");
    expect(c.detail).toContain(`The work so far is preserved in a draft PR: ${PR}`);
    expect(c.remediation).toContain("reset the AI-Implement status or label on the ticket once the provider recovers");
    // Never the generic branch's transient wording — this is not a new run after fixing nothing.
    expect(c.remediation).not.toContain("retry budget was exhausted");
    expect(c.summary).not.toContain("Failed at stage");
  });

  it("reads as not implemented for the implement stage with a clean tree (no PR)", () => {
    const c = classificationForFailure(providerUnavailableFailure("implement"), undefined);
    expect(c.summary).toContain("not implemented");
    expect(c.detail).toContain("No PR was opened.");
  });

  it("reads as not reviewed for the post-push-review stage, never partially/not implemented, even with a PR", () => {
    const c = classificationForFailure(providerUnavailableFailure("post-push-review"), PR);
    expect(c.summary).toContain("not reviewed");
    expect(c.summary).not.toContain("implemented");
  });

  it("renders the provider outage in plain words, with the code at the end", () => {
    expect(classificationForFailure(providerUnavailableFailure("post-push-review"), PR).summary).toBe(
      "🟠 The AI service was not available during the second review. The code was not reviewed. (Code: `provider_unavailable`)",
    );
    expect(classificationForFailure(providerUnavailableFailure("implement"), undefined).summary).toBe(
      "🟠 The AI service was not available during implementation. The code was not implemented. (Code: `provider_unavailable`)",
    );
    expect(classificationForFailure(providerUnavailableFailure("review"), PR).summary).not.toMatch(/post-push|model provider/i);
  });

  it("says the PR is open and ready for human review for the post-push-review stage, not that a draft PR preserved the work — the PR predates this failure (BAC-27134 follow-up)", () => {
    const c = classificationForFailure(providerUnavailableFailure("post-push-review"), PR);
    expect(c.detail).toContain(`The PR is open and ready for human review: ${PR}`);
    expect(c.detail).not.toContain("preserved in a draft PR");
  });

  it("reads as not reviewed for the bare in-loop review stage regardless of prUrl", () => {
    expect(classificationForFailure(providerUnavailableFailure("review"), PR).summary).toContain("not reviewed");
    expect(classificationForFailure(providerUnavailableFailure("review"), undefined).summary).toContain(
      "not reviewed",
    );
  });

  it("carries the run URL through like the generic branch does", () => {
    const c = classificationForFailure(providerUnavailableFailure("implement"), PR, "https://example.com/run/1");
    expect(c.runUrl).toBe("https://example.com/run/1");
    expect(c.docsUrl).toBe(TROUBLESHOOTING_URL);
  });
});

describe("classificationForFailure — REVIEWER_TURNS_EXHAUSTED", () => {
  function reviewerTurnsExhaustedFailure(reviewMaxTurns?: number): FailureRecord {
    return {
      category: "invalid_output",
      code: "REVIEWER_TURNS_EXHAUSTED",
      stage: "post-push-review/review-1",
      attempt: 1,
      retryable: false,
      message: "max_turns",
      evidence: { truncated: false },
      ...(reviewMaxTurns !== undefined ? { reviewMaxTurns } : {}),
    };
  }

  it("names the configured cap, not the DEFAULT_RETRY_POLICY fallback, when a non-default cap is on the record", () => {
    const c = classificationForFailure(reviewerTurnsExhaustedFailure(45), PR);
    expect(c.summary).toContain("(45)");
    expect(c.summary).not.toContain(`(${DEFAULT_RETRY_POLICY.reviewMaxTurns})`);
  });

  it("falls back to DEFAULT_RETRY_POLICY.reviewMaxTurns when the field is absent (a record from before this change)", () => {
    const c = classificationForFailure(reviewerTurnsExhaustedFailure(undefined), PR);
    expect(c.summary).toContain(`(${DEFAULT_RETRY_POLICY.reviewMaxTurns})`);
  });

  it("uses the autopsy's wording and never says post-push or that the change was rejected", () => {
    const c = classificationForFailure(reviewerTurnsExhaustedFailure(30), PR);
    expect(c.summary).toContain("The second review (on the pull request) did not finish. A reviewer used all of its permitted steps (30)");
    expect(c.summary).not.toMatch(/post-push/i);
    expect(c.summary).not.toContain("did not approve");
  });

  it("names the first review and a draft PR when the in-loop review exhausted its cap", () => {
    const failure = { ...reviewerTurnsExhaustedFailure(37), stage: "feedback-loop/review-1" };
    const c = classificationForFailure(failure, PR);
    expect(c.summary).toContain("The first review (before the pull request) did not finish.");
    expect(c.summary).toContain("(37)");
    expect(c.summary).not.toContain("The second review");
    expect(c.detail).toContain(`The work so far is preserved in a draft PR: ${PR}`);
    expect(c.detail).not.toContain("open and ready for human review");
    expect(c.remediation).toContain("/admin#models");
    expect(c.remediation).toContain("turnLimits.review");
    expect(c.remediation).toContain("Model settings card on Models & providers");
    expect(c.remediation).toContain("built-in default 30");
    expect(c.remediation).not.toContain("/admin#settings");
    expect(c.remediation).not.toContain("Review Max Turns");
  });

  it("links the PR when present, and says no PR was opened when absent", () => {
    expect(classificationForFailure(reviewerTurnsExhaustedFailure(30), PR).detail).toContain(PR);
    expect(classificationForFailure(reviewerTurnsExhaustedFailure(30), undefined).detail).toContain(
      "No PR was opened.",
    );
  });

  it("points at model settings and preserves the Projects reviewer override to raise the cap", () => {
    const c = classificationForFailure(reviewerTurnsExhaustedFailure(30), PR);
    expect(c.remediation).toContain("/admin#models");
    expect(c.remediation).toContain("turnLimits.review");
    expect(c.remediation).toContain("Model settings card on Models & providers");
    expect(c.remediation).toContain("built-in default 30");
    expect(c.remediation).not.toContain("/admin#settings");
    expect(c.remediation).not.toContain("Review Max Turns");
    expect(c.remediation).toContain("Max turns in Projects (/admin#projects)");
  });
});

describe("classificationForFailure — CHECKS_PERMISSION_DENIED (AII-736)", () => {
  function checksPermissionDeniedFailure(): FailureRecord {
    return {
      category: "auth",
      code: "CHECKS_PERMISSION_DENIED",
      stage: "post-push-review",
      attempt: 1,
      retryable: false,
      message: "The GitHub App cannot read check runs on this repo.",
      evidence: { truncated: false },
    };
  }

  it("names the missing permission and the fix, not a generic unknown/timeout message", () => {
    const c = classificationForFailure(checksPermissionDeniedFailure(), PR);
    expect(c.summary).toContain("cannot read check runs");
    expect(c.remediation).toContain("Checks: read");
    expect(c.remediation).toContain("accept the updated permissions");
    expect(c.summary).not.toContain("unknown");
    expect(c.summary).not.toContain("UNKNOWN");
    expect(c.summary).not.toContain("timed out");
    expect(c.summary).not.toContain("time limit");
  });

  it("links the PR when present, and says no PR was opened when absent", () => {
    expect(classificationForFailure(checksPermissionDeniedFailure(), PR).detail).toContain(PR);
    expect(classificationForFailure(checksPermissionDeniedFailure(), undefined).detail).toContain(
      "No PR was opened.",
    );
  });

  it("carries the run URL through like the generic branch does", () => {
    const c = classificationForFailure(checksPermissionDeniedFailure(), PR, "https://example.com/run/1");
    expect(c.runUrl).toBe("https://example.com/run/1");
    expect(c.docsUrl).toBe(TROUBLESHOOTING_URL);
  });
});

describe("PROVIDER_UNAVAILABLE / REVIEWER_TURNS_EXHAUSTED — callback path equals monitor path (AII-647)", () => {
  it("renders byte-identically for PROVIDER_UNAVAILABLE with a draft PR (dirty tree)", () => {
    const failure: FailureRecord = {
      category: "transient",
      code: "PROVIDER_UNAVAILABLE",
      stage: "implement",
      attempt: 2,
      retryable: false,
      message: "overloaded_error",
      evidence: { stderrTail: "line one", truncated: false },
    };
    const job = jobOf("failed", "implementation", "exit_1", PR, failure);
    const monitorRendered = renderClassification(classifyCompletion(job)!);
    const callbackRendered = formatFailureComment("PROVIDER_UNAVAILABLE", "unused", { prUrl: PR, failure });
    expect(monitorRendered).toContain("partially implemented");
    expect(monitorRendered).toBe(callbackRendered);
  });

  it("renders byte-identically for PROVIDER_UNAVAILABLE with no PR (clean tree)", () => {
    const failure: FailureRecord = {
      category: "transient",
      code: "PROVIDER_UNAVAILABLE",
      stage: "implement",
      attempt: 2,
      retryable: false,
      message: "overloaded_error",
      evidence: { truncated: false },
    };
    const job = jobOf("failed", "implementation", "exit_1", null, failure);
    const monitorRendered = renderClassification(classifyCompletion(job)!);
    const callbackRendered = formatFailureComment("PROVIDER_UNAVAILABLE", "unused", { failure });
    expect(monitorRendered).toContain("not implemented");
    expect(monitorRendered).toBe(callbackRendered);
  });

  it("renders byte-identically for REVIEWER_TURNS_EXHAUSTED with a non-default cap", () => {
    const failure: FailureRecord = {
      category: "invalid_output",
      code: "REVIEWER_TURNS_EXHAUSTED",
      stage: "post-push-review/review-1",
      attempt: 1,
      retryable: false,
      message: "max_turns",
      evidence: { truncated: false },
      reviewMaxTurns: 45,
    };
    const job = jobOf("failed", "implementation", "exit_1", PR, failure);
    const monitorRendered = renderClassification(classifyCompletion(job)!);
    const callbackRendered = formatFailureComment("REVIEWER_TURNS_EXHAUSTED", "unused", { prUrl: PR, failure });
    expect(monitorRendered).toContain("(45)");
    expect(monitorRendered).toBe(callbackRendered);
  });
});

describe("deriveLastSuccessfulStage", () => {
  it("returns the last passed step before the one that failed", () => {
    const steps = [
      { stepId: "clone", status: "passed" },
      { stepId: "install", status: "passed" },
      { stepId: "feedback-loop", status: "failed" },
    ];
    expect(deriveLastSuccessfulStage(steps, "feedback-loop/review-1")).toBe("install");
  });

  it("matches a sub-stage failure against its top-level step id", () => {
    const steps = [
      { stepId: "clone", status: "passed" },
      { stepId: "feedback-loop", status: "failed" },
    ];
    expect(deriveLastSuccessfulStage(steps, "feedback-loop/implement-2")).toBe("clone");
  });

  it("skips over a skipped step to find the last passed one", () => {
    const steps = [
      { stepId: "clone", status: "passed" },
      { stepId: "install-skills", status: "skipped" },
      { stepId: "push", status: "failed" },
    ];
    expect(deriveLastSuccessfulStage(steps, "push")).toBe("clone");
  });

  it("returns null when nothing before the failing stage passed", () => {
    const steps = [{ stepId: "clone", status: "failed" }];
    expect(deriveLastSuccessfulStage(steps, "clone")).toBeNull();
  });

  it("returns null when the failing stage isn't present in the step log", () => {
    const steps = [{ stepId: "clone", status: "passed" }];
    expect(deriveLastSuccessfulStage(steps, "push")).toBeNull();
  });

  it("resolves a sub-stage failure against its own siblings, not a top-level step from before the parent started (BAC-27112 follow-up)", () => {
    const steps = [
      { stepId: "clone", status: "passed", parentStepId: null },
      { stepId: "feedback-loop", status: "failed", parentStepId: null },
      { stepId: "implement.1", status: "passed", parentStepId: "feedback-loop" },
      { stepId: "review.1", status: "passed", parentStepId: "feedback-loop" },
      { stepId: "implement.2", status: "failed", parentStepId: "feedback-loop" },
    ];
    expect(deriveLastSuccessfulStage(steps, "feedback-loop/implement-2")).toBe("feedback-loop/review-1");
  });

  it("normalises the sibling's dot-separated step id to the failing stage's own slash-dash convention (BAC-27112 follow-up)", () => {
    const steps = [
      { stepId: "implement.1", status: "passed", parentStepId: "feedback-loop" },
      { stepId: "implement.2", status: "failed", parentStepId: "feedback-loop" },
    ];
    expect(deriveLastSuccessfulStage(steps, "feedback-loop/implement-2")).toBe("feedback-loop/implement-1");
  });

  it("skips a completed step's sub-steps when walking top-level failures, reporting the top-level step instead", () => {
    const steps = [
      { stepId: "clone", status: "passed", parentStepId: null },
      { stepId: "feedback-loop", status: "passed", parentStepId: null },
      { stepId: "implement.1", status: "passed", parentStepId: "feedback-loop" },
      { stepId: "review.1", status: "passed", parentStepId: "feedback-loop" },
      { stepId: "preflight", status: "failed", parentStepId: null },
    ];
    expect(deriveLastSuccessfulStage(steps, "preflight")).toBe("feedback-loop");
  });

  it("falls back to the last top-level step when a sub-stage failure has no passed sibling", () => {
    const steps = [
      { stepId: "clone", status: "passed", parentStepId: null },
      { stepId: "feedback-loop", status: "failed", parentStepId: null },
      { stepId: "implement.1", status: "failed", parentStepId: "feedback-loop" },
    ];
    expect(deriveLastSuccessfulStage(steps, "feedback-loop/implement-1")).toBe("clone");
  });
});

describe("buildRunUrl", () => {
  it("builds a GitHub Actions run URL when a runId and repo are present", () => {
    expect(
      buildRunUrl({ executionMode: "github-actions", runId: 42, repo: "org/repo", machineId: null }),
    ).toBe("https://github.com/org/repo/actions/runs/42");
  });

  it("builds a URL for any execution mode with a runId, not just github-actions", () => {
    expect(
      buildRunUrl({ executionMode: "local-docker", runId: 7, repo: "org/repo", machineId: null }),
    ).toBe("https://github.com/org/repo/actions/runs/7");
  });

  it("returns null for a Fly Machines job with a machineId (no public URL yet)", () => {
    expect(
      buildRunUrl({ executionMode: "fly-machines", runId: 1, repo: "org/repo", machineId: "m-1" }),
    ).toBeNull();
  });

  it("returns null without a runId or without a repo", () => {
    expect(buildRunUrl({ executionMode: "github-actions", runId: null, repo: "org/repo", machineId: null })).toBeNull();
    expect(buildRunUrl({ executionMode: "github-actions", runId: 1, repo: null, machineId: null })).toBeNull();
  });

  it("returns null for a null job", () => {
    expect(buildRunUrl(null)).toBeNull();
  });

  it("requires repo to split into exactly two non-empty segments, as the inline version this replaced did", () => {
    expect(
      buildRunUrl({ executionMode: "github-actions", runId: 1, repo: "just-a-name", machineId: null }),
    ).toBeNull();
    expect(
      buildRunUrl({ executionMode: "github-actions", runId: 1, repo: "org/repo/extra", machineId: null }),
    ).toBeNull();
    expect(
      buildRunUrl({ executionMode: "github-actions", runId: 1, repo: "/repo", machineId: null }),
    ).toBeNull();
    expect(
      buildRunUrl({ executionMode: "github-actions", runId: 1, repo: "org/", machineId: null }),
    ).toBeNull();
  });
});

describe("kg-refresh phase", () => {
  it("returns null for a completed kg-refresh run", () => {
    expect(classifyCompletion(jobOf("completed", "kg-refresh", "exit_0"))).toBeNull();
  });

  it("returns null for KG_SNAPSHOT_STALE — graph is current, benign no-new-data (mirrors operator_cancelled precedent)", () => {
    expect(classifyCompletion(jobOf("failed", "kg-refresh", "KG_SNAPSHOT_STALE"))).toBeNull();
  });

  it("classifies a runner failure with a KG Refresh label", () => {
    const c = classifyCompletion(jobOf("failed", "kg-refresh", "exit_1"));
    expect(c).not.toBeNull();
    expect(c?.summary).toContain("KG Refresh");
  });

  it("surfaces the exit code in the failure detail", () => {
    expect(classifyCompletion(jobOf("failed", "kg-refresh", "exit_137"))?.detail).toContain("137");
  });

  it("classifies a kg-refresh timeout as hitting the time limit", () => {
    const c = classifyCompletion(jobOf("timed_out", "kg-refresh", "container_timeout"));
    expect(c?.summary).toContain("KG Refresh");
    expect(c?.summary).toContain("time limit");
  });

  it("returns null for a benign issue_completed_sweep on kg-refresh", () => {
    expect(classifyCompletion(jobOf("timed_out", "kg-refresh", "issue_completed_sweep"))).toBeNull();
  });

  it("classifies KG_SNAPSHOT_MISSING as a failure, not no-new-data", () => {
    const c = classifyCompletion(jobOf("failed", "kg-refresh", "KG_SNAPSHOT_MISSING"));
    expect(c).not.toBeNull();
    expect(c?.summary).toContain("KG Refresh");
  });
});

describe("renderClassification", () => {
  it("renders summary, detail, remediation, and the docs link as markdown", () => {
    const md = renderClassification({
      summary: "Implementation failed.",
      detail: "The runner exited with code 1.",
      remediation: "Check the run logs, then re-dispatch once fixed.",
      docsUrl: TROUBLESHOOTING_URL,
    });
    expect(md).toContain("Implementation failed.");
    expect(md).toContain("The runner exited with code 1.");
    expect(md).toContain("**Next step:** Check the run logs");
    expect(md).toContain(`[troubleshooting guide](${TROUBLESHOOTING_URL})`);
  });

  it("omits optional parts when absent", () => {
    expect(renderClassification({ summary: "Implementation failed." })).toBe("Implementation failed.");
  });

  it("renders both the run link and the docs link when both are present", () => {
    const md = renderClassification({
      summary: "Implementation failed.",
      runUrl: "https://github.com/org/repo/actions/runs/1",
      docsUrl: TROUBLESHOOTING_URL,
    });
    expect(md).toContain(`[View run](https://github.com/org/repo/actions/runs/1) · More: [troubleshooting guide](${TROUBLESHOOTING_URL})`);
  });

  it("renders only the run link when there's no docs link", () => {
    const md = renderClassification({
      summary: "Implementation failed.",
      runUrl: "https://github.com/org/repo/actions/runs/1",
    });
    expect(md).toBe("Implementation failed.\n\n[View run](https://github.com/org/repo/actions/runs/1)");
    expect(md).not.toContain("troubleshooting");
  });
});


describe("classificationForFailure — terminal error evidence", () => {
  const failure: FailureRecord = {
    category: "transient", code: "PROVIDER_OVERLOADED", stage: "implement", attempt: 1,
    retryable: true, message: "fallback message",
    evidence: { stderrTail: "PATH-alias warning", stdoutTail: "model prose", truncated: false },
  };

  it("prefers the terminal error over stderr and stdout in the evidence block", () => {
    const errorMessage = "Selected model is at capacity. Please try a different model.";
    const result = classificationForFailure({
      ...failure, evidence: { ...failure.evidence, llmErrorMessage: errorMessage },
    });
    expect(result.detail).toContain("```\n" + errorMessage + "\n```");
    expect(result.detail).not.toContain("PATH-alias warning");
  });

  it.each([
    [{ stderrTail: "stderr", stdoutTail: "stdout", truncated: false }, "stderr"],
    [{ stdoutTail: "stdout", truncated: false }, "stdout"],
    [{ truncated: false }, "fallback message"],
  ] as const)("preserves the evidence fallback for %j", (evidence, expected) => {
    const detail = classificationForFailure({ ...failure, evidence }).detail;
    const baseline = classificationForFailure({ ...failure, evidence: { ...evidence, llmErrorMessage: "" } }).detail;
    expect(detail).toBe(baseline);
    expect(detail).toContain("```\n" + expected + "\n```");
  });
});


describe("ACCOUNT_USAGE_LIMIT notice", () => {
  it.each(["implement", "feedback-loop/review-2", "planning"])("renders usage-limit advice for %s", (stage) => {
    const failure: FailureRecord = {
      category: "auth", code: "ACCOUNT_USAGE_LIMIT", stage, attempt: 1, retryable: false,
      message: "usage limit reached",
      evidence: { truncated: false, llmErrorMessage: "hit your usage limit", stderrTail: "unrelated warning" },
    };
    const rendered = renderFailureRecord(failure);
    expect(rendered).toContain(`🟠 The model account reached its usage limit during ${stage}.`);
    expect(rendered).toContain("The account reached its usage limit. Add a fallback account for this stage on Models & providers, or run it again after the limit resets.");
    expect(rendered).toContain("```\nhit your usage limit\n```");
    expect(rendered).not.toContain("unrelated warning");
    expect(rendered).not.toContain("A credential expired or was rejected");
    expect(rendered).not.toContain("Check the GitHub App and provider keys");
  });
});

it("renders all exhausted account profiles from terminal error evidence", () => {
  const message = "Usage limit reached on every account: A, B, C";
  expect(renderFailureRecord({ category: "auth", code: "ACCOUNT_USAGE_LIMIT", stage: "implement", attempt: 1, retryable: false, message, evidence: { truncated: false, llmErrorMessage: message } })).toContain("A, B, C");
});

// Planning's close writes these conclusions too, so its fallback comment carries the same diagnosis.
it.each(["implementation", "planning"] as const)("explains a Fly machine removed before start, including when no PR exists (%s)", (phase) => {
  expect(classifyCompletion(jobOf("failed", phase, "fly_machine_never_started"))).toMatchObject({
    detail: "Fly removed the machine before it started.",
    remediation: "Check the project's Fly secrets and the runner image, then run it again. See docs/deployment.md § Per-project secrets (Fly).",
  });
});

it.each(["implementation", "planning"] as const)("explains a GitHub Actions run whose token step failed, naming both secrets, GitHub Free's limit and the setup check (%s)", (phase) => {
  const classification = classifyCompletion(jobOf("failed", phase, "app_token_step_failed"));
  expect(classification?.detail).toContain("GitHub App token");
  for (const fact of ["AI_IMPLEMENT_APP_ID", "AI_IMPLEMENT_PRIVATE_KEY", "GitHub Free", "github.target-secrets", "/admin#setup"]) {
    expect(classification?.remediation).toContain(fact);
  }
});

it("keeps structured failure detail and remediation authoritative over the Fly never-started conclusion", () => {
  const failure: FailureRecord = {
    category: "transient",
    code: "PROVIDER_OVERLOADED",
    stage: "implement",
    attempt: 3,
    retryable: true,
    message: "The model provider was overloaded.",
    evidence: { truncated: false },
  };
  const expected = classificationForFailure(failure);
  expect(expected.detail).toContain(failure.message);
  expect(expected.remediation).toBeTruthy();

  const classification = classifyCompletion(
    jobOf("failed", "implementation", "fly_machine_never_started", null, failure),
  );
  expect(classification).toMatchObject({
    detail: expected.detail,
    remediation: expected.remediation,
  });
});
