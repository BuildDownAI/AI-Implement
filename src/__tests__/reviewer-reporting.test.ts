import { DEFAULT_REVIEWER_SELECTION } from "../config.js";
import { describe, expect, it, vi } from "vitest";
import { postPushReviewStep } from "../pipeline/steps/post-push-review.js";
import { readFileSync } from "node:fs";
import { BUILTIN_REVIEWER_VERDICT_SCHEMA, REVIEWER_VERDICT_SCHEMA } from "../pipeline/reviewers/schema.js";
import type { ReviewerPromptInput } from "../pipeline/reviewers/registry.js";
import { makeContext } from "./helpers/builders.js";
import { fakeFetch } from "./helpers/fake-fetch.js";
import { testDir } from "./helpers/test-dir.js";

const checks = [{
  check: "Pulse speed matches the requested behavior",
  result: "passed",
  evidence: "src/jellyfish.ts: pulseDuration changes from 1s to 3s.",
}, {
  check: "Browser animation",
  result: "not_verified",
  evidence: "Inspected the CSS; no browser was launched.",
}];
const summary = "The requested animation change is implemented in the shared pulse setting.";

async function runReview(verdict: Record<string, unknown>, externalPending = false, maxIterations = 1, options: { groupingParent?: boolean; buildPrompt?: (input: ReviewerPromptInput) => string; strictReport?: boolean; outputSchema?: Record<string, unknown>; reviewUrl?: string; reviewFailure?: boolean } = {}) {
  const ghSpawn = vi.fn((args: string[]) => {
    if (args.includes(".base.sha")) return { stdout: "base-sha", exitCode: 0 };
    if (args.some(arg => arg.includes("/compare/"))) return { stdout: "diff", exitCode: 0 };
    if (args[0] === "pr" && args[1] === "diff") return { stdout: "diff", exitCode: 0 };
    if (args.includes("POST") && args.some(arg => /\/reviews$/.test(arg))) throw new Error("Runner must not publish GitHub reviews");
    if (args.includes("repos/:owner/:repo/pulls/42")) {
      return { stdout: JSON.stringify({ state: "open", head: { sha: "head123" } }), exitCode: 0 };
    }
    if (args.some(arg => arg.includes("/check-runs"))) {
      return { stdout: JSON.stringify({ check_runs: [{ name: "review", status: "in_progress", conclusion: null }] }), exitCode: 0 };
    }
    return { stdout: "[]", exitCode: 0 };
  });
  const invoke = vi.fn(async () => ({
    stdout: "", exitCode: 0, tokensUsed: 100, structuredOutput: verdict,
    terminalStatus: { subtype: "success", isError: false },
  }));
  const publication = fakeFetch({ "POST /runner/review-publication": {
    status: options.reviewFailure ? 503 : 200,
    json: { status: "posted", reviewUrl: options.reviewUrl },
  } }).install();
  const context = makeContext({ groupingParent: options.groupingParent, callbackUrl: "https://orchestrator.test", progressToken: "progress-token" }, { invoke });
  const report = vi.fn(async (_row: Record<string, any>) => {});
  const result = await postPushReviewStep.run(context, {
    pushedSha: "head123", prNumber: "42", workspaceDir: testDir("reviewer-reporting"), maxIterations, ghSpawn,
    gitSpawn: () => ({ stdout: "", exitCode: 0 }),
    reviewProviders: externalPending ? ["github-claude-code-review"] : [],
    sleep: async () => {}, reviewWaitPollMs: 1, reviewWaitTimeoutMs: 2,
    reviewers: DEFAULT_REVIEWER_SELECTION,
    trustedReviewerDefinitions: new Map(DEFAULT_REVIEWER_SELECTION.map(({ id }) => [id, { id, buildPrompt: options.buildPrompt ?? (() => "Review"), outputSchema: options.outputSchema ?? { type: "object", ...(options.strictReport ? { required: ["approved", "findings", "summary", "checks"] } : {}) } }])),
  }, { report });
  const nativeBodies = publication.calls.map(call => JSON.parse(call.body).body as string);
  const comments = ghSpawn.mock.calls.filter(([args]) => args[0] === "pr" && args[1] === "comment")
    .map(([args]) => args[args.indexOf("--body") + 1]);
  return { result, report, nativeBodies, comments };
}

describe("reviewer evidence reports", () => {
  it.each([undefined, false, true])("passes groupingParent to the selected reviewer (%s)", async groupingParent => {
    const buildPrompt = vi.fn((_input: ReviewerPromptInput) => "Review");
    const { result } = await runReview({ approved: true, findings: [] }, false, 1, { groupingParent, buildPrompt });
    expect(result.approved).toBe(true);
    expect(buildPrompt).toHaveBeenCalledWith(expect.objectContaining({
      issueIdentifier: expect.any(String), diff: "diff", groupingParent,
    }));
  });

  it("rejects the actual PR8 built-in response with its checklist embedded in summary", async () => {
    const malformed = JSON.parse(readFileSync(new URL("./fixtures/pr8-malformed-review-report.json", import.meta.url), "utf8"));
    const { result, nativeBodies } = await runReview(malformed, false, 1, { strictReport: true });
    expect(result.approved).toBe(false);
    expect(result.terminationReason).toBe("invalid_review");
    expect(nativeBodies.join("\n")).not.toContain("approved this pull request");
  });

  it("renders markup in report text visibly rather than letting GitHub interpret it", async () => {
    const { nativeBodies } = await runReview({ approved: true, findings: [], summary: "Inspected <canvas> rendering", checks: [{ check: "<parameter>", result: "passed", evidence: "Found <summary> in the template" }] });
    expect(nativeBodies.join("\n")).toContain("&lt;canvas&gt;");
    expect(nativeBodies.join("\n")).toContain("&lt;parameter&gt;");
    expect(nativeBodies.join("\n")).toContain("&lt;summary&gt;");
  });

  it("links the status comment to the published review instead of repeating the report", async () => {
    const reviewUrl = "https://github.com/test/repo/pull/42#pullrequestreview-123";
    const { nativeBodies, comments } = await runReview({ approved: true, findings: [], summary, checks }, false, 1, { reviewUrl });
    expect(nativeBodies.join("\n")).toContain(summary);
    expect(comments.join("\n")).toContain(reviewUrl);
    expect(comments.join("\n")).not.toContain(summary);
    expect(comments.join("\n")).not.toContain(checks[0].evidence);
  });

  it("keeps the report in the status comment if publishing the native review fails", async () => {
    const { comments } = await runReview({ approved: true, findings: [], summary, checks }, false, 1, { reviewFailure: true });
    expect(comments.join("\n")).toContain(summary);
    expect(comments.join("\n")).toContain(checks[0].evidence);
  });

  it("publishes and persists checked behavior and limitations on approval", async () => {
    const { result, report, nativeBodies, comments } = await runReview({ approved: true, findings: [], summary, checks });
    expect(result.approved).toBe(true);
    for (const bodies of [nativeBodies, comments]) {
      expect(bodies.join("\n")).toContain(summary);
      expect(bodies.join("\n")).toContain(checks[0].check);
      expect(bodies.join("\n")).toContain(checks[0].evidence);
      expect(bodies.join("\n")).toContain("Not verified");
      expect(bodies.join("\n")).toContain(checks[1].evidence);
    }
    const child = report.mock.calls.find(([row]) => row.id.includes("reviewer.0"))![0];
    expect(child.outputs).toMatchObject({ approved: true, summary, checks, findings: [] });
  });

  it.each([false, true])("publishes the evidence when approval is blocked (external pending: %s)", async externalPending => {
    const findings = externalPending ? [] : [{ severity: "blocking", body: "Duration is ignored by the render loop." }];
    const { result, nativeBodies } = await runReview({ approved: externalPending, findings, summary, checks }, externalPending);
    expect(result.approved).toBe(false);
    expect(result.terminationReason).toBe(externalPending ? "external_review_pending" : "iterations_exhausted");
    expect(nativeBodies.join("\n")).toContain(summary);
    expect(nativeBodies.join("\n")).toContain(checks[0].evidence);
  });

  it("keeps legacy custom reviewer verdicts compatible without inventing evidence", async () => {
    const { result, report } = await runReview({ approved: true, findings: [] });
    expect(result.approved).toBe(true);
    const child = report.mock.calls.find(([row]) => row.id.includes("reviewer.0"))![0];
    expect(child.outputs.checks).toBeUndefined();
  });

  it("treats null optional report fields as absent for a config reviewer under the strict-mode schema", async () => {
    const { result, report } = await runReview(
      { approved: true, findings: [], summary: null, checks: null },
      false, 1, { outputSchema: REVIEWER_VERDICT_SCHEMA },
    );
    expect(result.approved).toBe(true);
    const child = report.mock.calls.find(([row]) => row.id.includes("reviewer.0"))![0];
    expect(child.outputs.summary).toBeUndefined();
    expect(child.outputs.checks).toBeUndefined();
  });

  it("treats a null finding path and line as absent", async () => {
    const { result, report } = await runReview(
      { approved: false, findings: [{ severity: "blocking", body: "The renderer ignores the new setting.", path: null, line: null }], summary: null, checks: null },
      false, 1, { outputSchema: REVIEWER_VERDICT_SCHEMA },
    );
    expect(result.terminationReason).toBe("iterations_exhausted");
    const child = report.mock.calls.find(([row]) => row.id.includes("reviewer.0"))![0];
    expect(child.outputs.findings).toHaveLength(1);
    expect(child.outputs.findings[0]).toMatchObject({ severity: "blocking", body: "The renderer ignores the new setting." });
    expect(child.outputs.findings[0]).not.toHaveProperty("path");
    expect(child.outputs.findings[0]).not.toHaveProperty("line");
  });

  it("still requires a built-in reviewer to report a summary and checks", async () => {
    const { result } = await runReview(
      { approved: true, findings: [], summary: null, checks: null },
      false, 1, { outputSchema: BUILTIN_REVIEWER_VERDICT_SCHEMA },
    );
    expect(result.approved).toBe(false);
    expect(result.terminationReason).toBe("invalid_review");
  });

  it("does not let a positive report override actionable findings", async () => {
    const { result } = await runReview({
      approved: true, summary: "Everything looks good", checks,
      findings: [{ severity: "blocking", body: "The renderer ignores the new setting." }],
    });
    expect(result.approved).toBe(false);
    expect(result.terminationReason).toBe("iterations_exhausted");
  });

  it("retains the report when a fix pass makes no changes", async () => {
    const { result, nativeBodies } = await runReview({
      approved: false, summary, checks,
      findings: [{ severity: "blocking", body: "The renderer ignores the new setting." }],
    }, false, 2);
    expect(result.terminationReason).toBe("no_changes");
    expect(nativeBodies.join("\n")).toContain(summary);
    expect(nativeBodies.join("\n")).toContain(checks[0].evidence);
  });

  it.each([
    { summary: 42 },
    { checks: "All passed" },
    { checks: [{ check: "Tests", result: "invented", evidence: "None" }] },
    { checks: [{ check: "Tests", result: "passed" }] },
  ])("rejects malformed report fields: %j", async fields => {
    const { result } = await runReview({ approved: true, findings: [], ...fields });
    expect(result.approved).toBe(false);
    expect(result.terminationReason).toBe("invalid_review");
  });
});
