import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_LESSON_CHARS,
  RUN_LEARNINGS_INSTRUCTION,
  formatRunLearnings,
  runLearningEvents,
  sanitizeLesson,
  writeRunLearnings,
} from "../pipeline/run-learnings.js";
import {
  runFeedbackLoop,
  type FeedbackLoopCoreParams,
  type LoopEffects,
} from "../pipeline/feedback-loop-core.js";
import { DEFAULT_RETRY_POLICY } from "../pipeline/retry-backoff.js";
import type { InvocationAttributionV1 } from "../pipeline/types.js";
import type { LLMExecutor } from "../pipeline/types.js";
import { postPushReviewStep } from "../pipeline/steps/post-push-review.js";
import { makeContext } from "./helpers/builders.js";
import { testDir } from "./helpers/test-dir.js";

const TELEMETRY = {
  outcome: "success" as const,
  numTurns: 3,
  costUsd: 0.1,
  durationMs: 1,
  tokensIn: 10,
  tokensOut: 5,
};

const ATTRIBUTION: InvocationAttributionV1 = {
  version: 1,
  invocationId: "inv-1",
  stage: "implementation",
  snapshotId: "snap",
  agent: "claude",
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  profileId: null,
  authMode: "anthropic-api-key",
  limit: null,
  outcome: "success",
  usage: null,
};

let workspaceDir: string;
beforeEach(() => {
  workspaceDir = testDir("run-learnings");
});

afterEach(() => {
  vi.restoreAllMocks();
});

function writeLesson(text: string): void {
  mkdirSync(join(workspaceDir, "ai-output"), { recursive: true });
  writeFileSync(join(workspaceDir, "ai-output", "lesson.md"), text, "utf-8");
}

function commentPath(): string {
  return join(workspaceDir, "ai-output", "comments", "85-run-learnings.md");
}

function readComment(): string {
  return readFileSync(commentPath(), "utf-8");
}

function lessonSection(comment: string): string {
  const marker = "## Lessons\n";
  const index = comment.indexOf(marker);
  return index === -1 ? "" : comment.slice(index + marker.length);
}

// --- Prompt instruction ----------------------------------------------------

const BASE_PARAMS: FeedbackLoopCoreParams = {
  workspaceDir: "/workspace",
  issueTitle: "T",
  issueDescription: "D",
  issueIdentifier: "ENG-1",
  installFailed: false,
  maxIterations: 2,
  maxTurns: 50,
  implementModel: "m",
  reviewModel: "m",
  retryPolicy: DEFAULT_RETRY_POLICY,
  runStartHead: "abc123",
  parentStepId: "feedback-loop",
};

function makeEffects(overrides: Partial<LoopEffects> = {}): LoopEffects {
  return {
    implement: vi.fn(async () => ({ telemetry: TELEMETRY, attempts: 1 })),
    review: vi.fn(async () => ({ approved: true, issues: [], feedback: "ok", attempts: 1 })),
    postMortem: vi.fn(async () => null),
    getDiff: () => "diff",
    isRunDirty: () => false,
    writeCycleSummary: vi.fn(),
    report: vi.fn(async () => undefined),
    sleep: vi.fn(async () => undefined),
    now: () => "2026-01-01T00:00:00.000Z",
    warn: vi.fn(),
    ...overrides,
  };
}

function rejectedReview(issues: string[], feedback: string) {
  return { approved: false, issues, feedback, attempts: 1 };
}

const approvedReview = { approved: true, issues: [] as string[], feedback: "ok", attempts: 1 };

describe("implement prompt — lesson instruction", () => {
  it("asks the feedback pass for a lesson, but not the first pass", async () => {
    const implement = vi.fn(async (_args: Parameters<LoopEffects["implement"]>[0]) => ({ telemetry: TELEMETRY, attempts: 1 }));
    const review = vi.fn()
      .mockResolvedValueOnce(rejectedReview(["fix it"], "not done yet"))
      .mockResolvedValueOnce(approvedReview);

    await runFeedbackLoop(BASE_PARAMS, makeEffects({ implement, review }));

    const firstPrompt = implement.mock.calls[0][0].prompt;
    const secondPrompt = implement.mock.calls[1][0].prompt;
    expect(firstPrompt).not.toContain("ai-output/lesson.md");
    expect(secondPrompt).toContain(RUN_LEARNINGS_INSTRUCTION);
    expect(secondPrompt).toContain("ai-output/lesson.md");
    expect(secondPrompt).toContain("1 to 3 bullets");
  });

  it("asks for a lesson when the pass carries reviewer issues but no feedback text", async () => {
    const implement = vi.fn(async (_args: Parameters<LoopEffects["implement"]>[0]) => ({ telemetry: TELEMETRY, attempts: 1 }));
    const review = vi.fn()
      .mockResolvedValueOnce(rejectedReview(["blocking issue"], ""))
      .mockResolvedValueOnce(approvedReview);

    await runFeedbackLoop(BASE_PARAMS, makeEffects({ implement, review }));

    expect(implement.mock.calls[0][0].prompt).not.toContain("ai-output/lesson.md");
    expect(implement.mock.calls[1][0].prompt).toContain(RUN_LEARNINGS_INSTRUCTION);
  });

  it("asks for a lesson when the pass carries a verify failure", async () => {
    const implement = vi.fn(async (_args: Parameters<LoopEffects["implement"]>[0]) => ({ telemetry: TELEMETRY, attempts: 1 }));
    const review = vi.fn(async () => approvedReview);
    const runVerifyHook = vi.fn()
      .mockResolvedValueOnce({ exitCode: 1, output: "boom", guarded: true, durationMs: 1 })
      .mockResolvedValueOnce({ exitCode: 0, output: "", guarded: true, durationMs: 1 });

    await runFeedbackLoop(
      { ...BASE_PARAMS, verifyEnabled: true },
      makeEffects({ implement, review, runVerifyHook }),
    );

    const firstPrompt = implement.mock.calls[0][0].prompt;
    const secondPrompt = implement.mock.calls[1][0].prompt;
    expect(firstPrompt).not.toContain("ai-output/lesson.md");
    expect(secondPrompt).toContain("## Verify hook failed");
    expect(secondPrompt).toContain(RUN_LEARNINGS_INSTRUCTION);
  });

  it("appends the instruction to the post-push fix prompt and reports fixPassRan", async () => {
    const PR_HEAD_SHA = "4a8f2c1e9b7d3a5f6c0e2b4d8a1f3c5e7b9d0a2c";
    const structure = (structuredOutput: unknown) => ({
      stdout: "ok",
      exitCode: 0,
      tokensUsed: 1,
      structuredOutput,
      terminalStatus: { subtype: "success", isError: false },
      telemetry: { ...TELEMETRY, numTurns: 1 },
    });
    const notApproved = {
      approved: false,
      findings: [{ severity: "blocking", body: "bug" }],
      summary: "fix",
      checks: [{ check: "Diff review", result: "passed", evidence: "Inspected the diff." }],
    };
    const approved = {
      approved: true,
      findings: [],
      summary: "ok",
      checks: [{ check: "Diff review", result: "passed", evidence: "Inspected the diff." }],
    };
    let reviews = 0;
    const invoke = vi.fn(async (params: { agentStage?: string; prompt?: string }) => {
      if (params.agentStage === "implementation") {
        return { stdout: "fixed", exitCode: 0, tokensUsed: 1, terminalStatus: { subtype: "success", isError: false }, telemetry: { ...TELEMETRY, numTurns: 1 } };
      }
      reviews++;
      return structure(reviews === 1 ? notApproved : approved);
    });
    const ghSpawn = vi.fn((args: string[]) => {
      if (args[0] === "pr" && args[1] === "diff") {
        return { stdout: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new", exitCode: 0 };
      }
      const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
      if (args[0] === "api" && /\/pulls\/42$/.test(path)) {
        return { stdout: JSON.stringify({ state: "open", head: { sha: PR_HEAD_SHA }, base: { ref: "feature/base" } }), exitCode: 0 };
      }
      if (args[0] === "api" && args.some((arg) => arg.includes("check-runs"))) {
        return { stdout: JSON.stringify([{ total_count: 0, check_runs: [] }]), exitCode: 0 };
      }
      if (args[0] === "api" && args.some((arg) => arg.includes("issues/42/comments"))) {
        return { stdout: "[]", exitCode: 0 };
      }
      return { stdout: "", exitCode: 0 };
    });
    const gitSpawn = vi.fn((args: string[]) => {
      if (args[0] === "status") return { stdout: "M file.ts\n", exitCode: 0 };
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ai-implement/aii-200-x\n", exitCode: 0 };
      if (args[0] === "rev-parse" && args[1] === "--short") return { stdout: "abc1234\n", exitCode: 0 };
      if (args[0] === "rev-parse") return { stdout: `${PR_HEAD_SHA}\n`, exitCode: 0 };
      if (args[0] === "show") return { stdout: "M\tfile.ts\n", exitCode: 0 };
      return { stdout: "", exitCode: 0 };
    });

    const out = await postPushReviewStep.run(
      makeContext(
        {
          issueIdentifier: "AII-200",
          issueTitle: "X",
          issueDescription: "D",
          model: "m",
          githubOwner: "acme",
          githubRepo: "app",
          githubToken: "t",
          nonce: "",
          orchestratorUrl: "",
          callbackUrl: undefined,
          progressToken: undefined,
        },
        { invoke: invoke as unknown as LLMExecutor["invoke"] },
      ),
      {
        prNumber: "42",
        workspaceDir,
        maxIterations: 2,
        reviewers: [{ id: "code-review", gates: true }],
        reviewProviders: [],
        ghSpawn,
        gitSpawn,
        pushedSha: PR_HEAD_SHA,
        sleep: async () => undefined,
      },
      { report: vi.fn(async () => undefined) } as never,
    );

    const fixCall = invoke.mock.calls.find(([params]) => params.agentStage === "implementation");
    expect(fixCall?.[0].prompt ?? "").toContain(RUN_LEARNINGS_INSTRUCTION);
    expect(fixCall?.[0].prompt ?? "").toContain("ai-output/lesson.md");
    expect(out.fixPassRan).toBe(true);
  });
});

// --- Writer ----------------------------------------------------------------

describe("writeRunLearnings", () => {
  it("posts the exact marker, run attribution, and lesson text", () => {
    writeLesson("- Missing null check on the request body.\n- Check the handler input first.\n");

    writeRunLearnings(workspaceDir, { issueIdentifier: "AII-1", attribution: ATTRIBUTION, passes: [] });

    const comment = readComment();
    expect(comment.split("\n")[0]).toBe("# ai-implement-run-build-down-learnings");
    expect(comment).toContain("**Run:** AII-1 · claude · claude-sonnet-5-5");
    expect(comment).toContain("- Missing null check on the request body.");
    expect(comment).toContain("- Check the handler input first.");
  });

  it("writes nothing when the lesson file is missing", () => {
    writeRunLearnings(workspaceDir, { issueIdentifier: "AII-1", attribution: ATTRIBUTION });
    expect(existsSync(commentPath())).toBe(false);
  });

  it("writes nothing when the lesson holds only whitespace", () => {
    writeLesson(" \n\t\n\n");
    writeRunLearnings(workspaceDir, { issueIdentifier: "AII-1", attribution: ATTRIBUTION });
    expect(existsSync(commentPath())).toBe(false);
  });

  it("writes nothing when filtering leaves no lesson", () => {
    writeLesson("Re-run with /ai-implement\n");
    writeRunLearnings(workspaceDir, { issueIdentifier: "AII-1", attribution: ATTRIBUTION });
    expect(existsSync(commentPath())).toBe(false);
  });

  it("lists each review rejection, verify failure, and the post-push fix", () => {
    writeLesson("- A lesson.\n");

    writeRunLearnings(workspaceDir, {
      issueIdentifier: "AII-1",
      attribution: ATTRIBUTION,
      passes: [
        { iteration: 1, reviewApproved: false, verifyExitCode: 2 },
        { iteration: 2, reviewApproved: null, verifyExitCode: 0 },
        { iteration: 3, reviewApproved: true },
      ],
      postPushReviewFixPassRan: true,
    });

    expect(readComment()).toContain(
      "**Events:** review rejected pass 1, verify failed pass 1, post-push review fix",
    );
  });

  it("emits no event for a null review approval or a zero verify exit", () => {
    expect(runLearningEvents({
      issueIdentifier: "AII-1",
      passes: [{ iteration: 1, reviewApproved: null, verifyExitCode: 0 }],
    })).toEqual([]);
    expect(formatRunLearnings(
      { issueIdentifier: "AII-1", passes: [{ iteration: 1, reviewApproved: null, verifyExitCode: 0 }] },
      "- A lesson.",
    )).toContain("**Events:** none");
  });

  it("renders unavailable attribution rather than guessing a harness or model", () => {
    expect(formatRunLearnings({ issueIdentifier: "AII-1" }, "- A lesson."))
      .toContain("**Run:** AII-1 · unavailable · unavailable");
  });

  it("removes every line that names the agent mention", () => {
    writeLesson("First rule.\nAsk /ai-implement to retry this.\nSecond rule.\n");
    writeRunLearnings(workspaceDir, { issueIdentifier: "AII-1", attribution: ATTRIBUTION });

    const comment = readComment();
    expect(comment).not.toContain("/ai-implement");
    expect(comment).toContain("First rule.");
    expect(comment).toContain("Second rule.");
  });

  it("handles CRLF line endings and still drops the mention line", () => {
    writeLesson("First rule.\r\nAsk /ai-implement to retry.\r\nSecond rule.\r\n");
    writeRunLearnings(workspaceDir, { issueIdentifier: "AII-1", attribution: ATTRIBUTION });

    const comment = readComment();
    expect(comment).not.toContain("/ai-implement");
    expect(comment).not.toContain("\r");
    expect(comment).toContain("First rule.");
    expect(comment).toContain("Second rule.");
  });

  it("cuts the lesson text to the character limit", () => {
    writeLesson("a".repeat(MAX_LESSON_CHARS + 500));
    writeRunLearnings(workspaceDir, { issueIdentifier: "AII-1", attribution: ATTRIBUTION });

    expect(lessonSection(readComment())).toHaveLength(MAX_LESSON_CHARS);
  });

  it("removes mention lines before truncating", () => {
    const text = `${"a".repeat(MAX_LESSON_CHARS - 10)}\n/ai-implement should not survive past the limit\n`;
    expect(sanitizeLesson(text)).toHaveLength(MAX_LESSON_CHARS - 10);
    expect(sanitizeLesson(text)).not.toContain("/ai-implement");
  });

  it("warns and writes nothing when the lesson cannot be read", () => {
    // A directory at the lesson path makes readFileSync fail with EISDIR.
    mkdirSync(join(workspaceDir, "ai-output", "lesson.md"), { recursive: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(() => writeRunLearnings(workspaceDir, { issueIdentifier: "AII-1", attribution: ATTRIBUTION }))
      .not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[run-learnings] read failed"));
    expect(existsSync(commentPath())).toBe(false);
  });

  it("warns and does not throw when the comment cannot be written", () => {
    writeLesson("- A lesson.\n");
    // A file where the comments directory belongs makes mkdirSync fail.
    writeFileSync(join(workspaceDir, "ai-output", "comments"), "blocked", "utf-8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(() => writeRunLearnings(workspaceDir, { issueIdentifier: "AII-1", attribution: ATTRIBUTION }))
      .not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[run-learnings] write failed"));
  });
});
