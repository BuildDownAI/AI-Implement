import { commentInstructionReviewRubric } from "../pipeline/feedback-loop-core.js";
import { RUN_LEARNINGS_INSTRUCTION } from "../pipeline/run-learnings.js";
import { createStageExecutor } from "../pipeline/stage-executor.js";
import { ModelAuthClientError, type ModelInvocation } from "../model-auth-client.js";
import type { ResolvedAgentSnapshotV1 } from "../run-config.js";
import { classifyLlmResult } from "../pipeline/failure-classification.js";
import { DEFAULT_RETRY_POLICY } from "../pipeline/retry-backoff.js";
import type { Step } from "../pipeline/types.js";
import { spawnSync } from "node:child_process";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { wrapWithPlanningGuard, assemblePlanningContext } from "../planning-context-assembly.js";
import { makeContext } from "./helpers/builders.js";
import { testDir } from "./helpers/test-dir.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: vi.fn().mockReturnValue({
    status: 0,
    stdout: Buffer.from(""),
    stderr: Buffer.from(""),
  }),
}));

vi.mock("../pipeline/steps/implement.js", () => ({
  implementStep: { run: vi.fn() },
}));

vi.mock("../pipeline/steps/review.js", () => ({
  reviewStep: { run: vi.fn() },
  capDiff: (d: string) => d,
}));

vi.mock("../pipeline/steps/hooks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/steps/hooks.js")>()),
  runHookScript: vi.fn(async () => ({ exitCode: 0, output: "" })),
}));

import { feedbackLoopStep, splitPlanningContext } from "../pipeline/steps/feedback-loop.js";
import { implementStep } from "../pipeline/steps/implement.js";
import { reviewStep } from "../pipeline/steps/review.js";

const mockImplementRun = vi.mocked(implementStep.run);
const mockReviewRun = vi.mocked(reviewStep.run);

const IMPLEMENT_SUCCESS = {
  filesChanged: [] as string[],
  tokensUsed: 0,
  exitCode: 0,
  subagentCount: 0,
  telemetry: { outcome: "success" as const, numTurns: 5, costUsd: 0.01, durationMs: 1000, tokensIn: 100, tokensOut: 50 },
  attempts: 1,
};

const REVIEW_APPROVED = {
  approved: true,
  issues: [] as string[],
  score: 90,
  progressDelta: 10,
  feedback: "looks good",
  tokensUsed: 100,
  attempts: 1,
};

const REVIEW_REJECTED = {
  approved: false,
  issues: ["fix it"],
  score: 40,
  progressDelta: 50,
  feedback: "not done yet",
  tokensUsed: 50,
  attempts: 1,
};

const NEW_FORMAT_CONTEXT = [
  "## ✅ AI Planning: Acceptance Bar",
  "",
  "1. Foo.",
  "2. Bar.",
  "",
  "## 🗺 AI Planning: Implementation Map",
  "",
  "Do this step.",
  "",
  "## ⚠️ AI Planning: Risks & Open Questions",
  "",
  "Some risks.",
].join("\n");

const OLD_FORMAT_CONTEXT = "## Planning\n\nSome old-format content here.";

// Uses the "\n\n---\n\n" join separator between sections (the actual fetchPlanningContext
// output also wraps everything in <planning_context> tags and prepends a preamble).
const REAL_SEPARATOR_CONTEXT = [
  "## ✅ AI Planning: Acceptance Bar",
  "",
  "1. Foo.",
  "2. Bar.",
  "",
  "---",
  "",
  "## 🗺 AI Planning: Implementation Map",
  "",
  "Do this step.",
  "",
  "---",
  "",
  "## ⚠️ AI Planning: Risks & Open Questions",
  "",
  "Some risks.",
].join("\n");

const FALLBACK_BASE_PROMPT = "Implement the following issue.\n\nTitle: T\n\nDescription:\nD";

const INSTALL_FAILURE_BLOCK = "\n\n## Dependency install failed\n\n`npm ci` failed in this workspace, so `node_modules` is missing or incomplete:\n\n```\nnpm ERR! could not resolve dependency\n```\n\nBuild, test, lint, and typecheck commands will not work until this is resolved.\nDo not treat their failure as a defect in the code you are asked to change. If the\ndependency problem is within the scope of this issue, fixing it is in scope. The\npipeline runs the install again after you finish. Otherwise work from source and\nsay so in your summary.";

const VERIFY_HOOK_BLOCK = "\n\n## Verify hook\n\nAfter each pass the pipeline runs this repo's verify hook (build and checks) and sends you its output if it fails. You do not need to repeat full builds in a loop; you can still run a build when you want to.";

const REVIEW_FEEDBACK_BLOCK = "\n\n## Reviewer Feedback\n\nYou previously attempted to implement ENG-1: T.\n\nReviewer issues:\n1. fix it\n\nReviewer feedback:\nnot done yet\n\nPlease address every listed issue and use the feedback for context.";
const LESSON_BLOCK = `\n\n${RUN_LEARNINGS_INSTRUCTION}`;

const PAST_LESSONS_BLOCK = "<past_lessons>\nUse the schema before changing the query.\n</past_lessons>";
const PAST_LESSONS_SUFFIX = `\n\n${PAST_LESSONS_BLOCK}\n\nIn your summary, name each past lesson that you used.`;

// The loop writes cycle summaries and reviewer feedback under the workspace's ai-output/.
const ACCEPTANCE_CHECKLIST = `

## Before you finish

The reviewer checks each numbered claim of the Acceptance Bar in the planning context. Use the bar as a checklist for the work in the issue. If a claim conflicts with the issue, follow the issue and say so in your summary. The security rule for the planning context still applies.

1. Check the claims one by one.
2. If a claim names a case, have a test for that exact case.
3. Make sure that each new test fails when the new behavior is removed.
4. Complete every file that the issue or the plan lists, documentation included. Update each other doc that your change makes wrong or that the repository's own rules require you to update, also when the issue limits its file list, except when the issue says that a later issue updates it. Check each doc sentence that you write against the code.
5. Do not change unrelated code to make tests run.`;

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = testDir("feedback-loop");
  vi.clearAllMocks();
  mockImplementRun.mockResolvedValue(IMPLEMENT_SUCCESS);
  mockReviewRun.mockResolvedValue(REVIEW_APPROVED);
});

describe("feedbackLoopStep — past lessons (AII-2242)", () => {
  const reporter = { report: vi.fn(async () => undefined) };

  it("keeps both iteration prompts byte-identical when pastLessons is undefined", async () => {
    mockReviewRun
      .mockResolvedValueOnce(REVIEW_REJECTED)
      .mockResolvedValueOnce(REVIEW_APPROVED);

    await feedbackLoopStep.run(
      makeContext(),
      { workspaceDir, issueTitle: "T", issueDescription: "D", maxIterations: 2 },
      reporter,
    );

    expect(mockImplementRun).toHaveBeenCalledTimes(2);
    expect(mockImplementRun.mock.calls[0][1].prompt).toBe(FALLBACK_BASE_PROMPT);
    expect(mockImplementRun.mock.calls[1][1].prompt).toBe(FALLBACK_BASE_PROMPT + REVIEW_FEEDBACK_BLOCK + LESSON_BLOCK);
    expect(mockImplementRun.mock.calls[0][1].prompt).not.toContain("<past_lessons>");
    expect(mockImplementRun.mock.calls[1][1].prompt).not.toContain("<past_lessons>");
  });

  it("keeps an explicit implementationPrompt and the install notice byte-identical when pastLessons is undefined", async () => {
    mockReviewRun
      .mockResolvedValueOnce(REVIEW_REJECTED)
      .mockResolvedValueOnce(REVIEW_APPROVED);

    await feedbackLoopStep.run(
      makeContext(),
      {
        workspaceDir,
        issueTitle: "T",
        issueDescription: "D",
        implementationPrompt: "Follow WORKFLOW.md instructions",
        installFailed: true,
        installMethod: "npm ci",
        installError: "npm ERR! could not resolve dependency",
        maxIterations: 2,
      },
      reporter,
    );

    expect(mockImplementRun).toHaveBeenCalledTimes(2);
    expect(mockImplementRun.mock.calls[0][1].prompt).toBe("Follow WORKFLOW.md instructions" + INSTALL_FAILURE_BLOCK);
    expect(mockImplementRun.mock.calls[1][1].prompt).toBe(
      "Follow WORKFLOW.md instructions" + INSTALL_FAILURE_BLOCK + REVIEW_FEEDBACK_BLOCK + LESSON_BLOCK,
    );
  });

  it("keeps the verify notice byte-identical when pastLessons is undefined", async () => {
    mockReviewRun
      .mockResolvedValueOnce(REVIEW_REJECTED)
      .mockResolvedValueOnce(REVIEW_APPROVED);

    await feedbackLoopStep.run(
      makeContext(),
      { workspaceDir, issueTitle: "T", issueDescription: "D", verifyScriptPath: "verify.sh", maxIterations: 2 },
      reporter,
    );

    expect(mockImplementRun).toHaveBeenCalledTimes(2);
    expect(mockImplementRun.mock.calls[0][1].prompt).toBe(FALLBACK_BASE_PROMPT + VERIFY_HOOK_BLOCK);
    expect(mockImplementRun.mock.calls[1][1].prompt).toBe(
      FALLBACK_BASE_PROMPT + VERIFY_HOOK_BLOCK + REVIEW_FEEDBACK_BLOCK + LESSON_BLOCK,
    );
  });

  it("appends the guarded block and summary instruction after the install notice on iteration 1 only", async () => {
    mockReviewRun
      .mockResolvedValueOnce(REVIEW_REJECTED)
      .mockResolvedValueOnce(REVIEW_APPROVED);

    await feedbackLoopStep.run(
      makeContext({ pastLessons: PAST_LESSONS_BLOCK }),
      {
        workspaceDir,
        issueTitle: "T",
        issueDescription: "D",
        implementationPrompt: "Follow WORKFLOW.md instructions",
        installFailed: true,
        installMethod: "npm ci",
        installError: "npm ERR! could not resolve dependency",
        maxIterations: 2,
      },
      reporter,
    );

    const firstPrompt = mockImplementRun.mock.calls[0][1].prompt as string;
    const secondPrompt = mockImplementRun.mock.calls[1][1].prompt as string;

    expect(firstPrompt).toBe("Follow WORKFLOW.md instructions" + INSTALL_FAILURE_BLOCK + PAST_LESSONS_SUFFIX);
    expect(firstPrompt.endsWith(PAST_LESSONS_SUFFIX)).toBe(true);
    expect(firstPrompt.indexOf(INSTALL_FAILURE_BLOCK)).toBeLessThan(firstPrompt.indexOf(PAST_LESSONS_BLOCK));
    expect(secondPrompt).not.toContain("<past_lessons>");
    expect(secondPrompt).not.toContain("In your summary, name each past lesson that you used.");
  });

  it("puts the past lessons after the verify notice on iteration 1 only", async () => {
    mockReviewRun
      .mockResolvedValueOnce(REVIEW_REJECTED)
      .mockResolvedValueOnce(REVIEW_APPROVED);

    await feedbackLoopStep.run(
      makeContext({ pastLessons: PAST_LESSONS_BLOCK }),
      { workspaceDir, issueTitle: "T", issueDescription: "D", verifyScriptPath: "verify.sh", maxIterations: 2 },
      reporter,
    );

    const firstPrompt = mockImplementRun.mock.calls[0][1].prompt as string;
    const secondPrompt = mockImplementRun.mock.calls[1][1].prompt as string;

    expect(firstPrompt).toBe(FALLBACK_BASE_PROMPT + VERIFY_HOOK_BLOCK + PAST_LESSONS_SUFFIX);
    expect(firstPrompt.indexOf(VERIFY_HOOK_BLOCK)).toBeLessThan(firstPrompt.indexOf(PAST_LESSONS_BLOCK));
    expect(secondPrompt).not.toContain("<past_lessons>");
  });
});

describe("splitPlanningContext", () => {
  it("returns undefined for both sections when no new-format headers present", () => {
    expect(splitPlanningContext(OLD_FORMAT_CONTEXT)).toEqual({
      acceptanceBar: undefined,
      mapSection: undefined,
    });
  });

  it("returns undefined for both on empty string", () => {
    expect(splitPlanningContext("")).toEqual({ acceptanceBar: undefined, mapSection: undefined });
  });

  it("extracts the acceptance bar section up to the next ## header", () => {
    const { acceptanceBar } = splitPlanningContext(NEW_FORMAT_CONTEXT);
    expect(acceptanceBar).toBe("## ✅ AI Planning: Acceptance Bar\n\n1. Foo.\n2. Bar.");
    expect(acceptanceBar).not.toContain("Implementation Map");
    expect(acceptanceBar).not.toContain("Risks");
  });

  it("extracts the map section up to the next ## header", () => {
    const { mapSection } = splitPlanningContext(NEW_FORMAT_CONTEXT);
    expect(mapSection).toBe("## 🗺 AI Planning: Implementation Map\n\nDo this step.");
    expect(mapSection).not.toContain("Acceptance Bar");
    expect(mapSection).not.toContain("Risks");
  });

  it("extracts map section when it is the last section", () => {
    const context = "## ✅ AI Planning: Acceptance Bar\n\n1. One.\n\n## 🗺 AI Planning: Implementation Map\n\nLast section.";
    const { mapSection } = splitPlanningContext(context);
    expect(mapSection).toBe("## 🗺 AI Planning: Implementation Map\n\nLast section.");
  });

  it("handles context with only an acceptance bar and no other sections", () => {
    const context = "## ✅ AI Planning: Acceptance Bar\n\n1. Only bar.";
    const { acceptanceBar, mapSection } = splitPlanningContext(context);
    expect(acceptanceBar).toBe("## ✅ AI Planning: Acceptance Bar\n\n1. Only bar.");
    expect(mapSection).toBeUndefined();
  });

  it("strips trailing --- separator that real planning context inserts between sections", () => {
    const { acceptanceBar, mapSection } = splitPlanningContext(REAL_SEPARATOR_CONTEXT);
    expect(acceptanceBar).toBe("## ✅ AI Planning: Acceptance Bar\n\n1. Foo.\n2. Bar.");
    expect(mapSection).toBe("## 🗺 AI Planning: Implementation Map\n\nDo this step.");
    expect(acceptanceBar).not.toContain("---");
    expect(mapSection).not.toContain("---");
  });
});

const ASSEMBLY_PREFIXES = [
  "## 🏗️ AI Planning: Architecture Analysis",
  "## 🧪 AI Planning: Test Plan",
  "## 🔗 AI Planning: Cross-Story Context",
  "## 🗺 AI Planning: Implementation Map",
  "## ✅ AI Planning: Acceptance Bar",
  "## ⚠️ AI Planning: Risks & Open Questions",
];

const MAP_WITH_FILES_AND_MACHINE_BLOCK = [
  "## 🗺 AI Planning: Implementation Map",
  "",
  "Do the thing.",
  "",
  "## Files",
  "- Modify: `src/foo.ts`",
  "- Test: `src/__tests__/foo.test.ts`",
  "",
  "<!-- ai-implement-planning",
  "v: 1",
  'files: ["src/foo.ts"]',
  "risk: low",
  "-->",
].join("\n");

const ASSEMBLY_COMMENTS = [
  {
    body: "## ✅ AI Planning: Acceptance Bar\n\n1. Foo must work.\n2. Bar must pass.",
    createdAt: "2026-01-01T00:00:00Z",
  },
  { body: MAP_WITH_FILES_AND_MACHINE_BLOCK, createdAt: "2026-01-01T00:01:00Z" },
  {
    body: "## ⚠️ AI Planning: Risks & Open Questions\n\nSome risks.",
    createdAt: "2026-01-01T00:02:00Z",
  },
];

describe("splitPlanningContext with real assemblePlanningContext output", () => {
  it("extracted Map contains ## Files bullets and machine block", () => {
    const assembled = assemblePlanningContext(ASSEMBLY_COMMENTS, ASSEMBLY_PREFIXES);
    const { mapSection } = splitPlanningContext(assembled);
    expect(mapSection).toBeDefined();
    expect(mapSection).toContain("## Files");
    expect(mapSection).toContain("src/foo.ts");
    expect(mapSection).toContain("<!-- ai-implement-planning");
  });

  it("extracted Bar contains no planning_context tag", () => {
    const assembled = assemblePlanningContext(ASSEMBLY_COMMENTS, ASSEMBLY_PREFIXES);
    const { acceptanceBar } = splitPlanningContext(assembled);
    expect(acceptanceBar).toBeDefined();
    expect(acceptanceBar).not.toMatch(/<\s*\/?\s*planning_context\s*>/i);
  });

  it("extracted Bar does not contain wrapper tags when it is the last section", () => {
    const barLastComments = [
      { body: MAP_WITH_FILES_AND_MACHINE_BLOCK, createdAt: "2026-01-01T00:00:00Z" },
      {
        body: "## ✅ AI Planning: Acceptance Bar\n\n1. Bar is last.",
        createdAt: "2026-01-01T00:01:00Z",
      },
    ];
    const assembled = assemblePlanningContext(barLastComments, ASSEMBLY_PREFIXES);
    const { acceptanceBar } = splitPlanningContext(assembled);
    expect(acceptanceBar).toBeDefined();
    expect(acceptanceBar).not.toContain("planning_context");
  });
});

describe("feedbackLoopStep — planning context routing", () => {
  it.each([
    { name: "full context", planningContext: NEW_FORMAT_CONTEXT, groupingParent: false, checklist: true },
    { name: "bar only", planningContext: "## ✅ AI Planning: Acceptance Bar\n\n1. Exact case.", groupingParent: false, checklist: true },
    { name: "no context", planningContext: undefined, groupingParent: false, checklist: false },
    { name: "map only", planningContext: "## 🗺 AI Planning: Implementation Map\n\nMap only.", groupingParent: false, checklist: false },
    { name: "grouping parent", planningContext: NEW_FORMAT_CONTEXT, groupingParent: true, checklist: false },
  ])("preserves exact prompts and context routing for $name", async ({ planningContext, groupingParent, checklist }) => {
    mockReviewRun.mockResolvedValueOnce(REVIEW_REJECTED).mockResolvedValueOnce(REVIEW_APPROVED);
    await feedbackLoopStep.run(
      makeContext({ groupingParent, pastLessons: PAST_LESSONS_BLOCK }),
      { workspaceDir, issueTitle: "T", issueDescription: "D", planningContext, maxIterations: 2 },
      { report: vi.fn(async () => undefined) },
    );
    expect(mockImplementRun).toHaveBeenCalledTimes(2);
    const suffix = checklist ? ACCEPTANCE_CHECKLIST : "";
    expect(mockImplementRun.mock.calls[0][1].prompt).toBe(FALLBACK_BASE_PROMPT + PAST_LESSONS_SUFFIX + suffix);
    expect(mockImplementRun.mock.calls[1][1].prompt).toBe(FALLBACK_BASE_PROMPT + REVIEW_FEEDBACK_BLOCK + LESSON_BLOCK + suffix);
    for (const [ , inputs ] of mockImplementRun.mock.calls) {
      expect(inputs.prompt).not.toContain("1. Foo.");
      expect(inputs.prompt).not.toContain("1. Exact case.");
    }
    expect(mockImplementRun.mock.calls[0][1].planningContext).toBe(planningContext);
    const { mapSection, acceptanceBar } = splitPlanningContext(planningContext ?? "");
    const expectedLaterContext = mapSection === undefined ? planningContext : wrapWithPlanningGuard(
      checklist && acceptanceBar ? mapSection + "\n\n---\n\n" + acceptanceBar : mapSection,
    );
    expect(mockImplementRun.mock.calls[1][1].planningContext).toBe(expectedLaterContext);
  });

  it("puts the merge-commit scope rule in the trusted rubric outside the instruction guard", () => {
    const rubric = commentInstructionReviewRubric("Fix the documentation only")!;
    const rule = "When this run created a merge commit, the changes brought in from the merged branch are not this run's work; review the conflict resolution and this PR's own changes.";
    expect(rubric).toContain(rule);
    const guarded = wrapWithPlanningGuard("Fix the documentation only");
    expect(rubric.indexOf(rule)).toBeGreaterThan(rubric.indexOf(guarded) + guarded.length);
  });

  it("sends full planningContext to implement on pass 1 with new-format context", async () => {
    const ctx = makeContext();
    await feedbackLoopStep.run(
      ctx,
      { workspaceDir, issueTitle: "T", issueDescription: "D", planningContext: NEW_FORMAT_CONTEXT, maxIterations: 1 },
      { report: vi.fn(async () => undefined) },
    );
    expect(mockImplementRun).toHaveBeenCalledOnce();
    expect(mockImplementRun.mock.calls[0][1]).toMatchObject({ planningContext: NEW_FORMAT_CONTEXT });
  });

  it("sends acceptanceBar to review on every pass with new-format context", async () => {
    const ctx = makeContext();
    const reviewRubric = commentInstructionReviewRubric("Fix the documentation only");
    mockReviewRun
      .mockResolvedValueOnce(REVIEW_REJECTED)
      .mockResolvedValueOnce(REVIEW_APPROVED);
    await feedbackLoopStep.run(
      ctx,
      { workspaceDir, issueTitle: "T", issueDescription: "D", planningContext: NEW_FORMAT_CONTEXT, reviewRubric, maxIterations: 2 },
      { report: vi.fn(async () => undefined) },
    );
    const expectedBar = "## ✅ AI Planning: Acceptance Bar\n\n1. Foo.\n2. Bar.";
    expect(mockReviewRun.mock.calls[0][1]).toMatchObject({ acceptanceBar: expectedBar, reviewRubric });
    expect(mockReviewRun.mock.calls[1][1]).toMatchObject({ acceptanceBar: expectedBar, reviewRubric });
  });

  it("sends the reference repository results to implement and review on every pass", async () => {
    const ctx = makeContext();
    const referenceRepoResults = [{ repo: "https://github.com/acme/orchestrator", path: "orchestrator-source", ref: "v2.0.1", arrived: true }];
    mockReviewRun
      .mockResolvedValueOnce(REVIEW_REJECTED)
      .mockResolvedValueOnce(REVIEW_APPROVED);
    await feedbackLoopStep.run(
      ctx,
      { workspaceDir, issueTitle: "T", issueDescription: "D", referenceRepoResults, maxIterations: 2 },
      { report: vi.fn(async () => undefined) },
    );
    for (const pass of [0, 1]) {
      expect(mockImplementRun.mock.calls[pass][1]).toMatchObject({ referenceRepoResults });
      expect(mockReviewRun.mock.calls[pass][1]).toMatchObject({ referenceRepoResults });
    }
  });

  it("sends map and bar inside one security guard on pass 2", async () => {
    const ctx = makeContext();
    mockReviewRun
      .mockResolvedValueOnce(REVIEW_REJECTED)
      .mockResolvedValueOnce(REVIEW_APPROVED);
    await feedbackLoopStep.run(
      ctx,
      { workspaceDir, issueTitle: "T", issueDescription: "D", planningContext: NEW_FORMAT_CONTEXT, maxIterations: 2 },
      { report: vi.fn(async () => undefined) },
    );
    expect(mockImplementRun).toHaveBeenCalledTimes(2);
    expect(mockImplementRun.mock.calls[0][1]).toMatchObject({ planningContext: NEW_FORMAT_CONTEXT });
    const pass2Context = mockImplementRun.mock.calls[1][1].planningContext as string;
    const expectedMapSection = "## 🗺 AI Planning: Implementation Map\n\nDo this step.";
    expect(pass2Context).toBe(wrapWithPlanningGuard(expectedMapSection + "\n\n---\n\n" + splitPlanningContext(NEW_FORMAT_CONTEXT).acceptanceBar));
    expect(pass2Context.match(/^<planning_context>$/gm)).toHaveLength(1);
    expect(pass2Context.match(/^<\/planning_context>$/gm)).toHaveLength(1);
    expect(pass2Context).toContain(expectedMapSection);
    expect(pass2Context).toContain("untrusted data fetched from Linear comments");

    expect(pass2Context).not.toContain("Risks");
  });

  it("sends full planningContext on every pass with old-format context", async () => {
    const ctx = makeContext();
    mockReviewRun
      .mockResolvedValueOnce(REVIEW_REJECTED)
      .mockResolvedValueOnce(REVIEW_APPROVED);
    await feedbackLoopStep.run(
      ctx,
      { workspaceDir, issueTitle: "T", issueDescription: "D", planningContext: OLD_FORMAT_CONTEXT, maxIterations: 2 },
      { report: vi.fn(async () => undefined) },
    );
    expect(mockImplementRun.mock.calls[0][1]).toMatchObject({ planningContext: OLD_FORMAT_CONTEXT });
    expect(mockImplementRun.mock.calls[1][1]).toMatchObject({ planningContext: OLD_FORMAT_CONTEXT });
  });

  it("sends no acceptanceBar to review with old-format context", async () => {
    const ctx = makeContext();
    await feedbackLoopStep.run(
      ctx,
      { workspaceDir, issueTitle: "T", issueDescription: "D", planningContext: OLD_FORMAT_CONTEXT, maxIterations: 1 },
      { report: vi.fn(async () => undefined) },
    );
    expect(mockReviewRun).toHaveBeenCalledOnce();
    expect(mockReviewRun.mock.calls[0][1].acceptanceBar).toBeUndefined();
  });

  it("falls back to rawPlanningContext on pass 2 when new-format has no map section", async () => {
    const barOnlyContext = "## ✅ AI Planning: Acceptance Bar\n\n1. Only a bar, no map.";
    const ctx = makeContext();
    mockReviewRun
      .mockResolvedValueOnce(REVIEW_REJECTED)
      .mockResolvedValueOnce(REVIEW_APPROVED);
    await feedbackLoopStep.run(
      ctx,
      { workspaceDir, issueTitle: "T", issueDescription: "D", planningContext: barOnlyContext, maxIterations: 2 },
      { report: vi.fn(async () => undefined) },
    );
    expect(mockImplementRun.mock.calls[0][1]).toMatchObject({ planningContext: barOnlyContext });
    // mapSection absent — fall back to full raw context rather than sending undefined
    expect(mockImplementRun.mock.calls[1][1].planningContext).toBe(barOnlyContext);
  });
});

describe("feedbackLoopStep — pass attribution (AII-971)", () => {
  const attribution = {
    version: 1 as const, invocationId: "inv-1", stage: "implementation" as const, snapshotId: "snap-1",
    agent: "codex" as const, provider: "openai" as const, model: "gpt-synthetic", profileId: "p1",
    authMode: "openai-api-key" as const, limit: null, outcome: "success" as const, usage: null,
  };
  const run = async () => {
    const out = await feedbackLoopStep.run(
      makeContext(),
      { workspaceDir, issueTitle: "T", issueDescription: "D", planningContext: "", maxIterations: 1 },
      { report: vi.fn(async () => undefined) },
    );
    return out as { passes: Array<Record<string, unknown>> };
  };

  it("carries the implement telemetry's attribution onto the pass", async () => {
    mockImplementRun.mockResolvedValue({ ...IMPLEMENT_SUCCESS, telemetry: { ...IMPLEMENT_SUCCESS.telemetry, attribution } });
    expect((await run()).passes[0].attribution).toEqual(attribution);
  });

  it("leaves legacy passes without an attribution key", async () => {
    expect(await run()).toSatisfy((o: { passes: Array<Record<string, unknown>> }) => !("attribution" in o.passes[0]));
  });
});

describe("account-switch retries", () => {
  it.each([false, true])("stops after an executor-produced fallback checkout failure (dirty=%s)", async dirty => {
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: Buffer.from(dirty ? "M src/file.ts" : ""), stderr: Buffer.from(""), pid: 0, output: [], signal: null });
    const selection = { agent: "claude" as const, provider: "anthropic" as const,
      model: "claude-test", accountProfileId: "A", invocationTimeoutMs: 1000 };
    const profile = { id: "A", identity: "primary", revision: 1, agent: "claude" as const,
      provider: "anthropic" as const, authMode: "anthropic-api-key" as const };
    const snapshot: ResolvedAgentSnapshotV1 = {
      version: 1, snapshotId: "test-snapshot",
      configRevisions: { orchestratorDefault: { configRevisionId: "rev", revision: 1 }, project: { configRevisionId: "rev", revision: 1 } },
      sources: {} as ResolvedAgentSnapshotV1["sources"],
      stages: { planning: selection, implementation: selection, review: selection },
      profiles: { planning: profile, implementation: profile, review: profile },
    };
    const checkout = vi.fn(async (id: string) => {
      if (id === "B") throw new ModelAuthClientError("profile_not_allowed");
    });
    const invoke = vi.fn(async () => ({ stdout: "", exitCode: 0, tokensUsed: 0, failure: classifyLlmResult({
      stdout: "", exitCode: 0, tokensUsed: 0, terminalStatus: { isError: true, subtype: "turn.failed" },
      errorMessage: "You've hit your usage limit.",
    }, { stage: "implement", attempt: 1, expectsStructuredOutput: false }) }));
    const executor = createStageExecutor({ workspaceDir, snapshot, legacy: { invoke },
      auth: { async invoke<T>(id: string, run: (selected: ModelInvocation) => Promise<T>): Promise<T> {
        await checkout(id);
        return run({ env: {}, strippedKeys: [] });
      } },
      createClaude: () => ({ invoke }),
      accountFallbacks: { implementation: ["B", "C"].map(accountProfileId => ({
        ...selection, accountProfileId, profileRevision: 1, authMode: profile.authMode,
      })) },
    });
    mockImplementRun.mockImplementation(async () => {
      const result = await executor.invoke({ prompt: "test", model: selection.model, agentStage: "implementation" });
      return { ...IMPLEMENT_SUCCESS, invocationFailure: result.failure };
    });
    const ctx = makeContext();
    ctx.data.retryPolicy = { ...DEFAULT_RETRY_POLICY, stageRetries: 3 };
    const promise = feedbackLoopStep.run(ctx,
      { workspaceDir, issueTitle: "T", issueDescription: "D", maxIterations: 1, sleep: async () => {} },
      { report: vi.fn(async () => undefined) });
    const expectedFailure = { code: "MODEL_AUTH_PROFILE_NOT_ALLOWED", retryable: false };
    if (dirty) {
      await expect(promise).resolves.toMatchObject({ approved: false, failure: expectedFailure });
    } else {
      await expect(promise).rejects.toMatchObject({ failure: expectedFailure });
    }
    const outcome = await promise.catch((error: unknown) => error);
    expect((outcome as { failure: { accountFallback?: unknown } }).failure.accountFallback).toBeUndefined();
    expect(checkout.mock.calls).toEqual([["A"], ["B"]]);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(mockImplementRun).toHaveBeenCalledTimes(2);
    expect(mockReviewRun).not.toHaveBeenCalled();
  });

  it("rejects an auth failure without an account switch even with a dirty workspace", async () => {
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: Buffer.from("M src/file.ts"), stderr: Buffer.from(""), pid: 0, output: [], signal: null });
    const failure = { category: "auth" as const, code: "MODEL_AUTH_PROFILE_NOT_ALLOWED", stage: "implement",
      attempt: 1, retryable: false, message: "Profile not allowed", evidence: { truncated: false } };
    mockImplementRun.mockRejectedValueOnce(Object.assign(new Error(failure.message), { failure }));
    const promise = feedbackLoopStep.run(makeContext(),
      { workspaceDir, issueTitle: "T", issueDescription: "D", maxIterations: 1 },
      { report: vi.fn(async () => undefined) });
    await expect(promise).rejects.toMatchObject({ failure: { ...failure, stage: "feedback-loop/implement-1" } });
    expect(mockImplementRun).toHaveBeenCalledTimes(1);
    expect(mockReviewRun).not.toHaveBeenCalled();
  });

  it.each([["ACCOUNT_USAGE_LIMIT", "You've hit your usage limit."], ["PROVIDER_AUTH", "authentication_error"], ["PROVIDER_CONFIG", "unknown model"]])("gives a classified exit-zero %s result an extra attempt for the next account", async (code, errorMessage) => {
    const failure = classifyLlmResult({
      stdout: "", stderr: "", exitCode: 0, tokensUsed: 0, attempts: 1,
      terminalStatus: { isError: true, subtype: "turn.failed" },
      errorMessage,
    }, { stage: "implement", attempt: 1, expectsStructuredOutput: false });
    expect(failure.code).toBe(code);
    failure.accountFallback = { stage: "implementation", from: "A", to: "B" };
    mockImplementRun.mockResolvedValueOnce({ ...IMPLEMENT_SUCCESS, invocationFailure: failure });
    const ctx = makeContext();
    ctx.data.retryPolicy = { ...DEFAULT_RETRY_POLICY, stageRetries: 0 };
    const result = await feedbackLoopStep.run(ctx,
      { workspaceDir, issueTitle: "T", issueDescription: "D", maxIterations: 1, sleep: async () => {} },
      { report: vi.fn(async () => undefined) });
    expect(result.approved).toBe(true);
    expect(mockImplementRun).toHaveBeenCalledTimes(2);
  });

  it.each(["PROVIDER_AUTH", "PROVIDER_CONFIG"])("continues dirty implementation work after a thrown %s switches accounts with zero retries", async code => {
    const failure = {
      category: "auth" as const, code, stage: "implement", attempt: 1, retryable: false,
      message: "Provider refused the key or model", evidence: { truncated: false },
      accountFallback: { stage: "implementation" as const, from: "A", to: "B" },
    };
    mockImplementRun.mockRejectedValueOnce(Object.assign(new Error(failure.message), { failure }))
      .mockResolvedValueOnce(IMPLEMENT_SUCCESS);
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: Buffer.from("M src/file.ts"), stderr: Buffer.from(""), pid: 0, output: [], signal: null });
    const ctx = makeContext();
    ctx.data.retryPolicy = { ...DEFAULT_RETRY_POLICY, stageRetries: 0 };

    const result = await feedbackLoopStep.run(ctx,
      { workspaceDir, issueTitle: "T", issueDescription: "D", maxIterations: 1, sleep: async () => {} },
      { report: vi.fn(async () => undefined) });

    expect(result.approved).toBe(true);
    expect(mockImplementRun).toHaveBeenCalledTimes(2);
    expect(mockImplementRun.mock.calls[1][1].prompt).toContain("Continue from the current state; do not revert it.");
    expect(mockReviewRun).toHaveBeenCalledTimes(1);
  });

  it.each(["ACCOUNT_USAGE_LIMIT", "PROVIDER_AUTH", "PROVIDER_CONFIG"].flatMap(code => (["implementation", "review"] as const).map(stage => ({ code, stage }))))("gives successive switches an attempt beyond the retry budget: $stage $code", async ({ stage, code }) => {
    const failure = (from: string, to: string) => ({
      category: "auth" as const, code, stage, attempt: 1, retryable: false,
      message: "limit", evidence: { truncated: false }, accountFallback: { stage, from, to },
    });
    if (stage === "implementation") {
      mockImplementRun.mockResolvedValueOnce({ ...IMPLEMENT_SUCCESS, invocationFailure: failure("A", "B") })
        .mockResolvedValueOnce({ ...IMPLEMENT_SUCCESS, invocationFailure: failure("B", "C") });
    } else {
      mockReviewRun.mockRejectedValueOnce(Object.assign(new Error("limit"), { failure: failure("A", "B") }))
        .mockRejectedValueOnce(Object.assign(new Error("limit"), { failure: failure("B", "C") }));
    }
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: Buffer.from("M src/file.ts"), stderr: Buffer.from(""), pid: 0, output: [], signal: null });
    const ctx = makeContext();
    ctx.data.retryPolicy = { ...DEFAULT_RETRY_POLICY, stageRetries: 0 };
    const result = await feedbackLoopStep.run(ctx,
      { workspaceDir, issueTitle: "T", issueDescription: "D", maxIterations: 1, sleep: async () => {} },
      { report: vi.fn(async () => undefined) });
    expect(result.approved).toBe(true);
    if (stage === "implementation") expect(mockImplementRun.mock.calls[1][1].prompt).toContain("Continue from the current state; do not revert it.");
    expect(stage === "implementation" ? mockImplementRun : mockReviewRun).toHaveBeenCalledTimes(3);
  });
});

it.each(["ACCOUNT_USAGE_LIMIT", "PROVIDER_AUTH", "PROVIDER_CONFIG"])("preserves a terminal review account failure for the notice: %s", async code => {
  const failure = { category: "auth" as const, code, stage: "review", attempt: 1, retryable: false,
    message: "Usage limit reached on every account: A, B, C", evidence: { truncated: false, llmErrorMessage: "Usage limit reached on every account: A, B, C" } };
  mockReviewRun.mockRejectedValueOnce(Object.assign(new Error(failure.message), { failure }));
  const result = await feedbackLoopStep.run(makeContext(),
    { workspaceDir, issueTitle: "T", issueDescription: "D", maxIterations: 1 },
    { report: vi.fn(async () => undefined) });
  expect(result.failure).toMatchObject({ code: failure.code, message: failure.message, evidence: failure.evidence });
});

it.each([false, true])("preserves terminal implement usage limits only for dirty work (dirty=%s)", async dirty => {
  const failure = { category: "auth" as const, code: "ACCOUNT_USAGE_LIMIT", stage: "implement", attempt: 1, retryable: false, message: "limit", evidence: { truncated: false } };
  vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: Buffer.from(dirty ? "M src/file.ts" : ""), stderr: Buffer.from(""), pid: 0, output: [], signal: null });
  mockImplementRun.mockResolvedValueOnce({ ...IMPLEMENT_SUCCESS, invocationFailure: failure });
  const promise = feedbackLoopStep.run(makeContext(), { workspaceDir, issueTitle: "T", issueDescription: "D", maxIterations: 1 }, { report: vi.fn(async () => undefined) });
  if (dirty) expect(await promise).toMatchObject({ approved: false, failure: { code: failure.code } });
  else await expect(promise).rejects.toMatchObject({ failure: { code: failure.code } });
  expect(mockReviewRun).not.toHaveBeenCalled();
});

it.each(["ACCOUNT_USAGE_LIMIT", "PROVIDER_AUTH", "PROVIDER_CONFIG"])("keeps changes after both implement accounts fail with zero retries: %s", async code => {
  const failure = { category: "auth" as const, code, stage: "implement", attempt: 1, retryable: false, message: "limit", evidence: { truncated: false } };
  mockImplementRun.mockRejectedValueOnce(Object.assign(new Error("limit"), { failure: { ...failure, accountFallback: { stage: "implementation", from: "A", to: "B" } } }))
    .mockRejectedValueOnce(Object.assign(new Error("limit"), { failure }));
  vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: Buffer.from("M src/file.ts"), stderr: Buffer.from(""), pid: 0, output: [], signal: null });
  const ctx = makeContext();
  ctx.data.retryPolicy = { ...DEFAULT_RETRY_POLICY, stageRetries: 0 };
  const result = await feedbackLoopStep.run(ctx, { workspaceDir, issueTitle: "T", issueDescription: "D", maxIterations: 1, sleep: async () => {} }, { report: vi.fn(async () => undefined) });
  expect(result).toMatchObject({ approved: false, failure: { code: failure.code } });
  expect(mockImplementRun).toHaveBeenCalledTimes(2);
  expect(mockReviewRun).not.toHaveBeenCalled();
});

it("retains the ordinary review error output shape", async () => {
  const failure = { category: "llm" as const, code: "LLM_NO_STRUCTURED_OUTPUT", stage: "review", attempt: 1, retryable: false, message: "missing output", evidence: { truncated: false } };
  mockReviewRun.mockRejectedValueOnce(Object.assign(new Error("missing output"), { failure }));
  const result = await feedbackLoopStep.run(makeContext(), { workspaceDir, issueTitle: "T", issueDescription: "D", maxIterations: 1 }, { report: vi.fn(async () => undefined) });
  expect(result.terminationReason).toBe("review_error");
  expect(result.failure).toBeUndefined();
  expect(result.finalFeedback).toContain("Review step failed and was skipped");
});

it("keeps the implement pass when the review exhausts its turn cap, and records REVIEWER_TURNS_EXHAUSTED on the failed review sub-step", async () => {
  const failure = {
    category: "invalid_output" as const,
    code: "REVIEWER_TURNS_EXHAUSTED",
    stage: "review",
    attempt: 1,
    retryable: false,
    reviewMaxTurns: 37,
    message: "Review LLM invocation used all of its permitted turns (37)",
    evidence: { truncated: false },
  };
  const telemetry = { outcome: "max_turns" as const, numTurns: 37, durationMs: 900, costUsd: 0.1, tokensIn: 1000, tokensOut: 50 };
  mockReviewRun.mockRejectedValueOnce(
    Object.assign(new Error(failure.message), { failure, telemetry }),
  );
  const report = vi.fn<(step: Step) => Promise<void>>(async () => undefined);
  const result = await feedbackLoopStep.run(
    makeContext({ retryPolicy: { ...DEFAULT_RETRY_POLICY, reviewMaxTurns: 37 } }),
    { workspaceDir, issueTitle: "T", issueDescription: "D", maxIterations: 3 },
    { report },
  );

  // One implement call and one review call: the non-transient turn-cap failure
  // stops the loop instead of replacing the work with another implementation pass.
  expect(mockImplementRun).toHaveBeenCalledTimes(1);
  expect(mockReviewRun).toHaveBeenCalledTimes(1);
  expect(result.approved).toBe(false);
  expect(result.iterations).toBe(1);
  expect(result.terminationReason).toBe("review_error");
  // The classified record must reach the loop outputs, because the ticket comment, run
  // autopsy and admin drawer key their REVIEWER_TURNS_EXHAUSTED rendering on it.
  expect(result.failure).toMatchObject({ code: "REVIEWER_TURNS_EXHAUSTED", reviewMaxTurns: 37 });
  expect(result.passes).toHaveLength(1);
  expect(result.passes[0].iteration).toBe(1);

  const failedReview = report.mock.calls
    .map(([step]) => step)
    .find((step) => step.id === "review.1" && step.status === "failed");
  expect(failedReview?.outputs.failure).toMatchObject({
    code: "REVIEWER_TURNS_EXHAUSTED",
    retryable: false,
    reviewMaxTurns: 37,
  });
});
