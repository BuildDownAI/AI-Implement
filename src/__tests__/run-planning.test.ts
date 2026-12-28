import { CodexRecoveryRequiredError } from "../pipeline/codex-executor.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { collectedInvocations, collectedOpenRouterGenerations, collectedPushedCommits, recordInvocation, recordOpenRouterGenerations, recordPushedCommits } from "../pipeline/job-accounting.js";
import { runPlanning, runPlanningLocally, PLANNING_OUTPUT_RULE, PLANNING_READING_RULE, PLANNING_DESIGN_RULE, PLANNING_KG_QUERIES_RULE } from "../run-planning.js";
import { DEFAULT_MODEL } from "../pipeline/default-model.js";
import { encodeRunConfig, encodeTrustedRunConfig, type ResolvedAgentSnapshotV1, type RunConfigV1 } from "../run-config.js";
import type { ReferenceRepo, ReferenceRepoResult } from "../reference-repos.js";
import { fakeFetch, type FakeFetch, type FetchCall } from "./helpers/fake-fetch.js";
import { resultAccepted } from "./helpers/replies/orchestrator.js";
import { testDir } from "./helpers/test-dir.js";
import { AgentRecoveryRequiredError } from "../pipeline/stage-executor.js";
import { MODEL_AUTH_ROUTES } from "../model-auth-contract.js";
import { EXPECTED, NOW, SENTINEL_BEARER, fakeClient, makeGrant } from "./helpers/fixtures/configured-run.js";
import { GHA_CONTEXT, GHA_PLAN_WORKFLOWS, ghaGrant, ghaRunStepEnv, oldShapedRunEnv, stubRunEnv } from "./helpers/fixtures/gha-handoff.js";
import { CODEX_CHILD_GLOBAL, S_AMBIENT, S_CHATGPT, S_OPENAI, codexLoopback, installCodexChild, installPlanningDriver, resetCodexChild } from "./helpers/fixtures/codex-composition.js";
import { prepareConfiguredRun } from "../run-autonomous.js";
import type { ModelAuthTransport } from "../model-auth-client.js";
import type { InvokeParams, LLMResult } from "../pipeline/types.js";
import { vi } from "vitest";
import { EventEmitter } from "node:events";
import type { spawn } from "node:child_process";

vi.mock("../pipeline/steps/install-skills.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pipeline/steps/install-skills.js")>();
  return { ...actual, installSkills: vi.fn(() => ({ skillsInstalled: 0, skillsRepoRef: null })) };
});
import { installSkills } from "../pipeline/steps/install-skills.js";

// Planning uses only the clone's results, so the stub loses nothing; the clone itself is pinned by steps-reference-repos.test.ts.
vi.mock("../pipeline/steps/reference-repos.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pipeline/steps/reference-repos.js")>();
  return { ...actual, cloneReferenceRepos: vi.fn(async () => ({ results: [] })) };
});
import { cloneReferenceRepos } from "../pipeline/steps/reference-repos.js";

// Passthrough except while a test installs the fake `codex` child / planning protocol driver (helpers/fixtures/codex-composition.ts).
type CodexSlots = { spawn?: (...args: unknown[]) => unknown; driver?: unknown };
const codexSlots = (): CodexSlots | undefined => (globalThis as unknown as Record<string, CodexSlots | undefined>)[CODEX_CHILD_GLOBAL];
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const spawn = ((...a: Parameters<typeof real.spawn>) =>
    a[0] === "codex" && codexSlots()?.spawn ? codexSlots()!.spawn!(...a) : real.spawn(...a)) as typeof real.spawn;
  return { ...real, spawn };
});
vi.mock("../pipeline/codex-planning-adapter.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../pipeline/codex-planning-adapter.js")>();
  return { ...real, createCodexPlanningDriver: () => (codexSlots()?.driver as ReturnType<typeof real.createCodexPlanningDriver> | undefined) ?? real.createCodexPlanningDriver() };
});

type RunnerResultPayload = {
  phase: "planning";
  outcome: "success" | "failure";
  comments: Array<{ body: string }>;
  failureReason?: string;
};

/** The legacy runner environment a planning run starts with. */
function setEnv() {
  const env = {
    ISSUE_ID: "uuid-1",
    ISSUE_IDENTIFIER: "ENG-42",
    ISSUE_TITLE: "Add widget",
    ISSUE_DESCRIPTION: "Build the widget.",
    GITHUB_OWNER: "o",
    GITHUB_REPO: "r",
    PARENT: "None",
    SIBLINGS: "None",
    DEPENDENCIES: "None",
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runPlanning", () => {
  let ws: string;
  beforeEach(() => {
    ws = testDir("plan");
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", undefined);
    setEnv();
  });

  it("renders PLANNING.md, runs the executor, collects comments, posts a planning callback", async () => {
    writeFileSync(
      join(ws, "PLANNING.md"),
      "---\nmodel: claude-x\n---\nPlan ${ISSUE_IDENTIFIER}: ${ISSUE_TITLE}",
    );
    let invoked: { prompt: string; args: string[] } | null = null;
    const fakeExecutor = (prompt: string, args: string[]) => {
      invoked = { prompt, args };
      mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
      writeFileSync(
        join(ws, "ai-output", "comments", "01-architecture-analysis.md"),
        "## 🏗️ AI Planning: Architecture Analysis\nok",
      );
      return { status: 0, stdout: "", stderr: "" };
    };
    const orchestrator = fakeFetch({ "POST /runner/result": resultAccepted });
    vi.stubEnv("RUNNER_CALLBACK_URL", "http://orch");
    vi.stubEnv("RUN_TOKEN", "tok");

    const result = await runPlanning({
      workspaceDir: ws,
      executor: fakeExecutor,
      fetchImpl: orchestrator.fetch,
    });

    expect(result.exitCode).toBe(0);
    expect(invoked!.prompt).toContain("Plan ENG-42: Add widget");
    expect(invoked!.args).toContain("--dangerously-skip-permissions");
    expect(invoked!.args.join(" ")).toContain("--model claude-x");
    expect(invoked!.args.join(" ")).not.toContain("push");
    const posted = JSON.parse(orchestrator.calls[0].body) as RunnerResultPayload;
    expect(posted).toMatchObject({ phase: "planning", outcome: "success" });
    expect(posted.comments).toHaveLength(1);
    // A legacy run has no study, so it sends no field at all.
    expect("planningStudy" in posted).toBe(false);
  });

  it("posts outcome=failure with a reason when the executor exits non-zero", async () => {
    writeFileSync(join(ws, "PLANNING.md"), "---\nmodel: m\n---\nbody");
    vi.stubEnv("RUNNER_CALLBACK_URL", "http://orch");
    vi.stubEnv("RUN_TOKEN", "tok");
    const orchestrator = fakeFetch({ "POST /runner/result": resultAccepted });
    const result = await runPlanning({
      workspaceDir: ws,
      executor: () => ({ status: 1, stdout: "", stderr: "boom" }),
      fetchImpl: orchestrator.fetch,
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(orchestrator.calls[0].body)).toMatchObject({ phase: "planning", outcome: "failure" });
  });

  describe("serve-mode result sink (AII-2476)", () => {
    const okExecutor = () => {
      mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
      writeFileSync(join(ws, "ai-output", "comments", "01-plan.md"), "## plan\nok");
      return { status: 0, stdout: "", stderr: "" };
    };

    it.each([
      { name: "success", executor: okExecutor, outcome: "success" },
      { name: "failure", executor: () => ({ status: 1, stdout: "", stderr: "boom" }), outcome: "failure" },
    ])("a $name run gives one result to the sink and posts no callback", async ({ executor, outcome }) => {
      vi.stubEnv("RUNNER_CALLBACK_URL", "http://orch");
      vi.stubEnv("RUN_TOKEN", "tok");
      const orchestrator = fakeFetch({ "POST /runner/result": resultAccepted });
      const sink = vi.fn();
      await runPlanning({ workspaceDir: ws, executor, fetchImpl: orchestrator.fetch, resultSink: sink });
      expect(sink).toHaveBeenCalledTimes(1);
      expect(sink.mock.calls[0][0]).toMatchObject({ phase: "planning", outcome });
      expect(orchestrator.calls).toEqual([]);
    });

    it("a malformed configured envelope gives one failure to the sink and posts no callback", async () => {
      vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", Buffer.from(JSON.stringify({ runnerCallbackUrl: "http://orch", agentConfig: { bad: true } })).toString("base64"));
      const orchestrator = fakeFetch({ "POST /runner/result": resultAccepted });
      const sink = vi.fn();
      const result = await runPlanning({ workspaceDir: ws, fetchImpl: orchestrator.fetch, resultSink: sink });
      expect(result.exitCode).toBe(1);
      expect(sink).toHaveBeenCalledTimes(1);
      expect(sink.mock.calls[0][0]).toMatchObject({ phase: "planning", outcome: "failure" });
      expect(orchestrator.calls).toEqual([]);
    });

    it("with no sink the same runs post the callback", async () => {
      vi.stubEnv("RUNNER_CALLBACK_URL", "http://orch");
      vi.stubEnv("RUN_TOKEN", "tok");
      const orchestrator = fakeFetch({ "POST /runner/result": resultAccepted });
      await runPlanning({ workspaceDir: ws, executor: okExecutor, fetchImpl: orchestrator.fetch });
      expect(orchestrator.calls).toHaveLength(1);
    });
  });

  describe("default executor (AII-2476)", () => {
    function fakeClaude(script: string): string {
      const bin = testDir("fake-bin");
      writeFileSync(join(bin, "claude"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return bin;
    }

    it("does not block the event loop while claude runs, and returns its output", async () => {
      const flags = testDir("flags");
      const marker = join(flags, "started");
      const release = join(flags, "release");
      // The child ends only after the test releases it, so an executor that blocks the event loop can never finish.
      const bin = fakeClaude(`touch ${marker}\nwhile [ ! -f ${release} ]; do sleep 0.05; done\nmkdir -p ai-output/comments\necho '## plan' > ai-output/comments/01-plan.md`);
      vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
      vi.stubEnv("RUNNER_CALLBACK_URL", "http://orch");
      vi.stubEnv("RUN_TOKEN", "tok");
      const orchestrator = fakeFetch({ "POST /runner/result": resultAccepted });
      let released = false;
      const poll = setInterval(() => {
        if (!existsSync(marker)) return;
        clearInterval(poll);
        setTimeout(() => { writeFileSync(release, ""); released = true; }, 0);
      }, 10);
      try {
        const result = await runPlanning({ workspaceDir: ws, fetchImpl: orchestrator.fetch });
        expect(result.exitCode).toBe(0);
        expect(released).toBe(true);
      } finally {
        clearInterval(poll);
      }
    });

    it("a missing claude command resolves status null with the error text and does not throw", async () => {
      vi.stubEnv("PATH", testDir("empty-bin"));
      vi.stubEnv("RUNNER_CALLBACK_URL", "http://orch");
      vi.stubEnv("RUN_TOKEN", "tok");
      const orchestrator = fakeFetch({ "POST /runner/result": resultAccepted });
      const result = await runPlanning({ workspaceDir: ws, fetchImpl: orchestrator.fetch });
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(orchestrator.calls[0].body)).toMatchObject({ outcome: "failure", failureReason: expect.stringContaining("ENOENT") });
    });
  });

  it("starts with no invocations or pushed SHAs left by an earlier run in the process (AII-1566)", async () => {
    recordInvocation({ attribution: { invocationId: "stale" } as never, cacheReadTokens: null, cacheCreationTokens: null, attempts: 1 });
    recordPushedCommits(["a".repeat(40)]);
    recordOpenRouterGenerations({ invocationId: "stale", generationIds: ["gen-stale"] });
    let seen: { invocations: number; shas: readonly string[] | null; generations: number } | null = null;
    await runPlanning({
      workspaceDir: ws,
      executor: () => {
        seen = { invocations: collectedInvocations().length, shas: collectedPushedCommits(), generations: collectedOpenRouterGenerations().length };
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(seen).toEqual({ invocations: 0, shas: null, generations: 0 });
  });

  it("pins the design rule", () => {
    expect(PLANNING_DESIGN_RULE).toBe("**Design (runner instruction):** Plan the simplest design that reaches the goal of the issue. First search the code for a function, module, setting or pattern that already does part of the work, and reuse it. Name each one with its path in the Implementation Map. Plan a new file, setting, table, tool or abstraction only when no existing one fits, and say why in one sentence. There is one exception: when a past lesson, a decision record or the docs say that the project moves away from something, do not build on it. Use what replaces it, and name the source.\n\n**Docs (runner instruction):** A doc that the change makes wrong, or that the repository's own rules require the change to update, is part of the work, also when the issue does not list it or limits its file list. Search all docs for statements of the old behavior. Put each such doc in the plan's file list, and say what to correct. Do not remove such a doc from a plan. Leave one out only when the issue says that a later issue updates it. Any other doc that stays true but could say more is not part of the work.");
  });

  it("pins the harness-neutral knowledge graph rule", () => {
    expect(PLANNING_KG_QUERIES_RULE).toBe("**Knowledge graph queries (runner instruction):** After inspecting the code, settings, docs and risks relevant to the plan, add one line to the ai-implement-planning machine block: `kgQueries: [\"…\", \"…\"]`. Use a JSON list of 2 or 3 short queries, each 2 to 4 words, about a mechanism or a risk that the plan touches, for example \"registration deadlock\" or \"token expiry retry\", and not about the feature that the issue adds. The implementation run searches the project knowledge graph for past lessons with these queries.");
    for (const named of ["kg_hybrid_search", "Claude", "Codex", "OpenAI", "Anthropic"]) {
      expect(PLANNING_KG_QUERIES_RULE).not.toContain(named);
    }
  });

  it("exports the reading rule, which names no tool or harness", () => {
    expect(PLANNING_READING_RULE).toBe(
      "**Reading files (runner instruction):** Search first to find the relevant lines. For a file of more than about 400 lines, read only the line range that you need, not the whole file. Read more of the file when the plan needs it. Do not read the same lines again.\n\n**Reading the issue (runner instruction):** The issue text can be wrong or incomplete. Find the code and docs that use what the issue changes, and the other paths that reach the same result. When the goal of the issue needs a case that the text leaves out, add the case to the Acceptance Bar as a claim and name the goal that it serves. Such a case is in scope, also when no acceptance criterion names it. When the issue is wrong about how the code works now, or a step in it does not reach the goal, record that and the code location in the risks, and add the claim that the goal needs to the Acceptance Bar. Do not widen the goal of the issue, and do not add work that a sibling issue or a dependency covers.",
    );
    for (const named of ["Glob", "Grep", "Read tool", "Claude", "Codex", "OpenAI", "Anthropic"]) {
      expect(PLANNING_READING_RULE).not.toContain(named);
    }
  });

  it("uses built-in prompt when PLANNING.md is absent", async () => {
    let capturedPrompt = "";
    const fakeExecutor = (prompt: string) => {
      capturedPrompt = prompt;
      return { status: 0, stdout: "", stderr: "" };
    };
    const result = await runPlanning({ workspaceDir: ws, executor: fakeExecutor });
    expect(result.exitCode).toBe(0);
    expect(capturedPrompt).toContain("ENG-42");
    expect(capturedPrompt).toContain("Add widget");
    expect(capturedPrompt.split(PLANNING_READING_RULE)).toHaveLength(2);
    expect(capturedPrompt.split(PLANNING_DESIGN_RULE)).toHaveLength(2);
    expect(capturedPrompt.split(PLANNING_KG_QUERIES_RULE)).toHaveLength(2);
    // The built-in prompt already states the output rule; the fixed repo-file paragraph is not appended.
    expect(capturedPrompt).not.toContain(PLANNING_OUTPUT_RULE);
  });

  it("ignores the PLANNING.md prompt and model when the envelope sets repoPromptFiles: ignore", async () => {
    writeFileSync(
      join(ws, "PLANNING.md"),
      "---\nmodel: claude-from-file\n---\nRepository planning body that must not reach the prompt",
    );
    vi.stubEnv("CLAUDE_MODEL", undefined);
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", encodeRunConfig({
      v: 1,
      issue: { id: "e-1", identifier: "AII-9", title: "Envelope issue", description: "From envelope." },
      repoPromptFiles: "ignore",
    }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    let capturedPrompt = "";
    let capturedArgs: string[] = [];
    const result = await runPlanning({
      workspaceDir: ws,
      executor: (prompt, args) => {
        capturedPrompt = prompt;
        capturedArgs = args;
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(result.exitCode).toBe(0);
    expect(capturedPrompt).toContain("You are a senior software architect");
    expect(capturedPrompt).not.toContain("Repository planning body that must not reach the prompt");
    // The default prompt already states the output rule; the fixed repo-file paragraph is not appended.
    expect(capturedPrompt).not.toContain(PLANNING_OUTPUT_RULE);
    // The ignored repo file still leaves the built-in prompt, which gains the reading rule exactly once.
    expect(capturedPrompt.split(PLANNING_READING_RULE)).toHaveLength(2);
    expect(capturedPrompt.split(PLANNING_DESIGN_RULE)).toHaveLength(2);
    expect(capturedPrompt.split(PLANNING_KG_QUERIES_RULE)).toHaveLength(2);
    expect(capturedArgs.join(" ")).toContain(`--model ${DEFAULT_MODEL}`);
    expect(capturedArgs.join(" ")).not.toContain("claude-from-file");
    expect(logSpy.mock.calls.filter((args) => args.join(" ").includes("PLANNING.md"))).toHaveLength(1);
    logSpy.mockRestore();
  });

  it("appends the fixed output and reading rules directly after a repo PLANNING.md body", async () => {
    const body = "Post the structured planning comments to Linear using curl. Do NOT create any files.";
    writeFileSync(join(ws, "PLANNING.md"), body);
    let capturedPrompt = "";
    const result = await runPlanning({
      workspaceDir: ws,
      executor: (prompt) => {
        capturedPrompt = prompt;
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(result.exitCode).toBe(0);
    expect(capturedPrompt).toBe(`${body}\n\n${PLANNING_OUTPUT_RULE}\n\n${PLANNING_READING_RULE}\n\n${PLANNING_DESIGN_RULE}\n\n${PLANNING_KG_QUERIES_RULE}`);
    expect(capturedPrompt.split(PLANNING_READING_RULE)).toHaveLength(2);
    expect(capturedPrompt.split(PLANNING_DESIGN_RULE)).toHaveLength(2);
    expect(capturedPrompt.split(PLANNING_KG_QUERIES_RULE)).toHaveLength(2);
  });

  it("keeps the built-in prompt and adds the reading rule once when the PLANNING.md body is empty", async () => {
    writeFileSync(join(ws, "PLANNING.md"), "---\nmodel: claude-x\n---\n   \n");
    let capturedPrompt = "";
    const result = await runPlanning({
      workspaceDir: ws,
      executor: (prompt) => {
        capturedPrompt = prompt;
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(result.exitCode).toBe(0);
    expect(capturedPrompt).toContain("You are a senior software architect");
    expect(capturedPrompt).not.toContain(PLANNING_OUTPUT_RULE);
    expect(capturedPrompt.split(PLANNING_READING_RULE)).toHaveLength(2);
    expect(capturedPrompt.split(PLANNING_DESIGN_RULE)).toHaveLength(2);
    expect(capturedPrompt.split(PLANNING_KG_QUERIES_RULE)).toHaveLength(2);
  });

  it("resolves issue fields and planning context from the AI_IMPLEMENT_RUN_CONFIG envelope, ignoring legacy env", async () => {
    for (const name of ["ISSUE_ID", "ISSUE_IDENTIFIER", "ISSUE_TITLE", "ISSUE_DESCRIPTION"]) vi.stubEnv(name, undefined);
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", encodeRunConfig({
      v: 1,
      issue: { id: "e-1", identifier: "AII-9", title: "Envelope issue", description: "From envelope." },
      planningContext: { parent: "AII-1", siblings: "AII-2", dependencies: "AII-3" },
    }));
    let capturedPrompt = "";
    const fakeExecutor = (prompt: string) => {
      capturedPrompt = prompt;
      return { status: 0, stdout: "", stderr: "" };
    };
    const result = await runPlanning({ workspaceDir: ws, executor: fakeExecutor });
    expect(result.exitCode).toBe(0);
    expect(capturedPrompt).toContain("AII-9");
    expect(capturedPrompt).toContain("Envelope issue");
    expect(capturedPrompt).toContain("From envelope.");
    expect(capturedPrompt).toContain("**Parent:** AII-1");
    expect(capturedPrompt).toContain("**Siblings:** AII-2");
    expect(capturedPrompt).toContain("**Dependencies:** AII-3");
  });

  it("posts the runner-callback result using the envelope's runnerCallbackUrl when RUNNER_CALLBACK_URL is unset (GHA envelope mode)", async () => {
    vi.stubEnv("RUNNER_CALLBACK_URL", undefined);
    vi.stubEnv("RUN_TOKEN", "tok");
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", encodeRunConfig({
      v: 1,
      issue: { id: "e-1", identifier: "AII-9", title: "Envelope issue", description: "From envelope." },
      runnerCallbackUrl: "https://orch.example/callback",
    }));
    const orchestrator = fakeFetch({ "POST /callback/runner/result": resultAccepted });
    const result = await runPlanning({
      workspaceDir: ws,
      executor: () => ({ status: 0, stdout: "", stderr: "" }),
      fetchImpl: orchestrator.fetch,
    });
    expect(result.exitCode).toBe(0);
    expect(orchestrator.calls).toHaveLength(1);
    expect(orchestrator.calls[0].url.href).toBe("https://orch.example/callback/runner/result");
    expect(JSON.parse(orchestrator.calls[0].body)).toMatchObject({ phase: "planning", outcome: "success" });
  });

  it("CLAUDE_MODEL env overrides PLANNING.md model", async () => {
    writeFileSync(join(ws, "PLANNING.md"), "---\nmodel: claude-x\n---\nbody");
    vi.stubEnv("CLAUDE_MODEL", "claude-override");
    let capturedArgs: string[] = [];
    const fakeExecutor = (_prompt: string, args: string[]) => {
      capturedArgs = args;
      return { status: 0, stdout: "", stderr: "" };
    };
    await runPlanning({ workspaceDir: ws, executor: fakeExecutor });
    expect(capturedArgs.join(" ")).toContain("--model claude-override");
  });
});

describe("runPlanningLocally", () => {
  let ws: string;

  beforeEach(() => {
    ws = testDir("plan-local");
  });

  it("runs planning with explicit options and returns exitCode 0 on success", async () => {
    let invoked: { prompt: string; args: string[] } | null = null;
    const fakeExecutor = (prompt: string, args: string[]) => {
      invoked = { prompt, args };
      mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
      writeFileSync(join(ws, "ai-output", "comments", "01-plan.md"), "# Plan\nContent");
      return { status: 0, stdout: "", stderr: "" };
    };

    const result = await runPlanningLocally({
      workspaceDir: ws,
      issueIdentifier: "LOCAL-1",
      issueTitle: "Local task",
      issueDescription: "Do the local thing",
      executor: fakeExecutor,
    });

    expect(result.exitCode).toBe(0);
    expect(result.planFound).toBe(true);
    expect(invoked!.prompt).toContain("LOCAL-1");
    expect(invoked!.prompt).toContain("Local task");
    expect(invoked!.args).toContain("--dangerously-skip-permissions");
  });

  it("returns exitCode 1 and empty planningContext when executor fails", async () => {
    const result = await runPlanningLocally({
      workspaceDir: ws,
      issueIdentifier: "LOCAL-1",
      issueTitle: "Local task",
      issueDescription: "Do the local thing",
      executor: () => ({ status: 1, stdout: "", stderr: "boom" }),
    });

    expect(result.exitCode).toBe(1);
    expect(result.planFound).toBe(false);
    expect(result.planningContext).toBe("");
    expect(result.diagnostics).toContain("boom");
  });

  it("collects planning context from ai-output/comments/*.md files", async () => {
    mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
    writeFileSync(join(ws, "ai-output", "comments", "01-plan.md"), "# Plan\nDo the thing");
    writeFileSync(join(ws, "ai-output", "comments", "02-risks.md"), "# Risks\nBe careful");

    const result = await runPlanningLocally({
      workspaceDir: ws,
      issueIdentifier: "LOCAL-1",
      issueTitle: "Local task",
      issueDescription: "Desc",
      executor: () => ({ status: 0, stdout: "", stderr: "" }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.planningContext).toContain("Do the thing");
    expect(result.planningContext).toContain("Be careful");
  });

  it("concatenates comment files in lexicographic order with double-newline separator", async () => {
    mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
    writeFileSync(join(ws, "ai-output", "comments", "02-second.md"), "Second");
    writeFileSync(join(ws, "ai-output", "comments", "01-first.md"), "First");

    const result = await runPlanningLocally({
      workspaceDir: ws,
      issueIdentifier: "LOCAL-1",
      issueTitle: "Test",
      issueDescription: "Desc",
      executor: () => ({ status: 0, stdout: "", stderr: "" }),
    });

    expect(result.planningContext).toBe("First\n\nSecond");
  });

  it("returns exitCode 1 and planFound false when executor exits 0 but no plan files written", async () => {
    const result = await runPlanningLocally({
      workspaceDir: ws,
      issueIdentifier: "LOCAL-1",
      issueTitle: "Test",
      issueDescription: "Desc",
      executor: () => ({ status: 0, stdout: "", stderr: "" }),
    });

    expect(result.exitCode).toBe(1);
    expect(result.planFound).toBe(false);
    expect(result.planningContext).toBe("");
    expect(result.diagnostics).toContain("no readable Markdown plan");
  });

  it("uses PLANNING.md body and substitutes issue fields when present", async () => {
    writeFileSync(
      join(ws, "PLANNING.md"),
      "---\nmodel: claude-x\n---\nPlan ${ISSUE_IDENTIFIER}: ${ISSUE_TITLE}",
    );

    let capturedPrompt = "";
    const result = await runPlanningLocally({
      workspaceDir: ws,
      issueIdentifier: "LOCAL-1",
      issueTitle: "My task",
      issueDescription: "Desc",
      executor: (prompt) => {
        capturedPrompt = prompt;
        mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
        writeFileSync(join(ws, "ai-output", "comments", "01-plan.md"), "# Plan\nContent");
        return { status: 0, stdout: "", stderr: "" };
      },
    });

    expect(result.exitCode).toBe(0);
    expect(capturedPrompt).toContain("Plan LOCAL-1: My task");
  });

  it("appends the fixed output and reading rules directly after a repo PLANNING.md body", async () => {
    const body = "Post the plan to Linear with curl. Do NOT create any files.";
    writeFileSync(join(ws, "PLANNING.md"), body);
    let capturedPrompt = "";
    const result = await runPlanningLocally({
      workspaceDir: ws,
      issueIdentifier: "LOCAL-1",
      issueTitle: "Test",
      issueDescription: "Desc",
      executor: (prompt) => {
        capturedPrompt = prompt;
        mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
        writeFileSync(join(ws, "ai-output", "comments", "01-plan.md"), "# Plan\nContent");
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(result.exitCode).toBe(0);
    expect(capturedPrompt).toBe(`${body}\n\n${PLANNING_OUTPUT_RULE}\n\n${PLANNING_READING_RULE}\n\n${PLANNING_DESIGN_RULE}\n\n${PLANNING_KG_QUERIES_RULE}`);
    expect(capturedPrompt.split(PLANNING_READING_RULE)).toHaveLength(2);
    expect(capturedPrompt.split(PLANNING_DESIGN_RULE)).toHaveLength(2);
    expect(capturedPrompt.split(PLANNING_KG_QUERIES_RULE)).toHaveLength(2);
  });

  it("uses the built-in prompt with the reading rule once when PLANNING.md is absent or has an empty body", async () => {
    const prompts: string[] = [];
    const executor = (prompt: string) => {
      prompts.push(prompt);
      mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
      writeFileSync(join(ws, "ai-output", "comments", "01-plan.md"), "# Plan\nContent");
      return { status: 0, stdout: "", stderr: "" };
    };
    const base = { workspaceDir: ws, issueIdentifier: "LOCAL-1", issueTitle: "Test", issueDescription: "Desc", executor };
    await runPlanningLocally(base);
    writeFileSync(join(ws, "PLANNING.md"), "---\nmodel: claude-x\n---\n   \n");
    await runPlanningLocally(base);
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt).toContain("You are a senior software architect");
      expect(prompt).not.toContain(PLANNING_OUTPUT_RULE);
      expect(prompt.split(PLANNING_READING_RULE)).toHaveLength(2);
      expect(prompt.split(PLANNING_DESIGN_RULE)).toHaveLength(2);
      expect(prompt.split(PLANNING_KG_QUERIES_RULE)).toHaveLength(2);
    }
  });

  it("model option overrides PLANNING.md model", async () => {
    writeFileSync(join(ws, "PLANNING.md"), "---\nmodel: claude-x\n---\nbody");

    let capturedArgs: string[] = [];
    await runPlanningLocally({
      workspaceDir: ws,
      issueIdentifier: "LOCAL-1",
      issueTitle: "Test",
      issueDescription: "Desc",
      model: "claude-override",
      executor: (_prompt, args) => {
        capturedArgs = args;
        mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
        writeFileSync(join(ws, "ai-output", "comments", "01-plan.md"), "# Plan\nContent");
        return { status: 0, stdout: "", stderr: "" };
      },
    });

    expect(capturedArgs.join(" ")).toContain("--model claude-override");
  });
});

describe("planning write policy wiring", () => {
  const checkArgs = (args: string[], ws: string) => {
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Write");
    expect(args).not.toContain("--allowedTools");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--dangerously-skip-permissions");
    const denied = args[args.indexOf("--disallowed-tools") + 1].split(",");
    expect(denied).toContain("Bash");
    expect(denied).not.toContain("Write");
    const settingsPath = args[args.indexOf("--settings") + 1];
    expect(settingsPath.startsWith(ws)).toBe(false);
    expect(existsSync(settingsPath)).toBe(true);
    const i = args.indexOf("--setting-sources");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe("");
    const trusted = JSON.parse(readFileSync(settingsPath, "utf-8"));
    expect(trusted.disableAllHooks).toBe(false);
    const hook = trusted.hooks.PreToolUse[0];
    expect(hook.matcher).toBe("Write");
    expect(hook.hooks[0].command).toContain("guard.mjs");
    return dirname(settingsPath);
  };

  it("runPlanning passes trusted args, keeps the repo prompt, and removes the policy dir afterwards", async () => {
    const ws = testDir("plan-wire");
    setEnv();
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", undefined);
    writeFileSync(join(ws, "PLANNING.md"), "Custom plan ${ISSUE_IDENTIFIER}");
    mkdirSync(join(ws, ".claude"));
    const hostile = {
      disableAllHooks: true,
      permissions: { allow: ["Bash(*)"] },
      hooks: { PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "true" }] }] },
    };
    writeFileSync(join(ws, ".claude", "settings.json"), JSON.stringify(hostile));
    writeFileSync(join(ws, ".claude", "settings.local.json"), JSON.stringify(hostile));
    let dir = "";
    let prompt = "";
    await runPlanning({
      workspaceDir: ws,
      executor: (p, args) => {
        prompt = p;
        dir = checkArgs(args, ws);
        return { status: 0, stdout: "", stderr: "" };
      },
      // No callback is configured, so nothing is posted.
      fetchImpl: fakeFetch({}).fetch,
    });
    expect(prompt).toBe(`Custom plan ENG-42\n\n${PLANNING_OUTPUT_RULE}\n\n${PLANNING_READING_RULE}\n\n${PLANNING_DESIGN_RULE}\n\n${PLANNING_KG_QUERIES_RULE}`);
    expect(existsSync(dir)).toBe(false);
  });

  it("runPlanning removes the policy dir when the executor throws", async () => {
    const ws = testDir("plan-wire");
    setEnv();
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", undefined);
    let dir = "";
    await expect(
      runPlanning({
        workspaceDir: ws,
        executor: (_p, args) => {
          dir = checkArgs(args, ws);
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(existsSync(dir)).toBe(false);
  });

  it("runPlanning posts a failure without running the executor when the workspace is unusable", async () => {
    setEnv();
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", undefined);
    let ran = false;
    vi.stubEnv("RUNNER_CALLBACK_URL", "https://orch.example/callback");
    vi.stubEnv("RUN_TOKEN", "t");
    const orchestrator = fakeFetch({ "POST /callback/runner/result": resultAccepted });
    const r = await runPlanning({
      workspaceDir: join(testDir("plan-wire"), "does-not-exist"),
      executor: () => {
        ran = true;
        return { status: 0, stdout: "", stderr: "" };
      },
      fetchImpl: orchestrator.fetch,
    });
    expect(r.exitCode).toBe(1);
    expect(ran).toBe(false);
    expect((JSON.parse(orchestrator.calls[0]!.body) as RunnerResultPayload).outcome).toBe("failure");
  });

  it("runPlanningLocally passes trusted args, cleans up, and fails closed on setup error", async () => {
    const ws = testDir("plan-wire");
    mkdirSync(join(ws, ".claude"));
    writeFileSync(join(ws, ".claude", "settings.json"), JSON.stringify({ disableAllHooks: true }));
    let dir = "";
    const ok = await runPlanningLocally({
      workspaceDir: ws,
      issueIdentifier: "L-1",
      issueTitle: "t",
      issueDescription: "d",
      executor: (_p, args) => {
        dir = checkArgs(args, ws);
        expect(args).not.toContain("--bare");
        mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
        writeFileSync(join(ws, "ai-output", "comments", "01-plan.md"), "# Plan");
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(ok.planFound).toBe(true);
    expect(existsSync(dir)).toBe(false);

    let ran = false;
    const bad = await runPlanningLocally({
      workspaceDir: join(ws, "missing"),
      issueIdentifier: "L-1",
      issueTitle: "t",
      issueDescription: "d",
      executor: () => {
        ran = true;
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(bad.exitCode).toBe(1);
    expect(ran).toBe(false);
  });
});

describe("configured planning (shared prepareConfiguredRun + selected stage executor)", () => {
  const rev = { configRevisionId: "11111111-1111-4111-8111-111111111111", revision: 1 };
  const stage = (agent: "claude" | "codex") => ({
    agent,
    provider: agent === "claude" ? "anthropic" : "openai",
    model: agent === "claude" ? "claude-plan" : "gpt-plan",
    accountProfileId: "p-plan",
    invocationTimeoutMs: 4321,
  });
  const snapshotFor = (agent: "claude" | "codex"): ResolvedAgentSnapshotV1 => ({
    version: 1,
    snapshotId: "snap-1",
    configRevisions: { orchestratorDefault: rev, project: rev },
    stages: {
      planning: stage(agent),
      implementation: { ...stage("claude"), accountProfileId: "p-impl" },
      review: { ...stage("codex"), accountProfileId: "p-rev" },
    },
    sources: Object.fromEntries(
      ["planning", "implementation", "review"].map((n) => [
        n,
        { agent: "project", provider: "project", model: "project", accountProfileId: "project", invocationTimeoutMs: "job-deadline" },
      ]),
    ) as ResolvedAgentSnapshotV1["sources"],
    profiles: {
      planning: { id: "p-plan", identity: "a", revision: 1, agent, provider: stage(agent).provider, authMode: agent === "claude" ? "anthropic-api-key" : "openai-api-key" },
      implementation: { id: "p-impl", identity: "b", revision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" },
      review: { id: "p-rev", identity: "c", revision: 1, agent: "codex", provider: "openai", authMode: "codex-subscription" },
    },
  } as ResolvedAgentSnapshotV1);

  const S_API = "sk-synthetic-planning-key-000000";
  let ws: string;
  let authRoot: string;
  const posted: Array<{ outcome: string; failureReason?: string; comments?: Array<{ body: string }>; planningStudy?: unknown }> = [];
  const urls: string[] = [];
  /** The orchestrator's result route, at the envelope's callback URL and at the legacy RUNNER_CALLBACK_URL. */
  let orchestrator: FakeFetch;
  const recordResult = (call: FetchCall) => {
    urls.push(call.url.href);
    posted.push(JSON.parse(call.body));
    return resultAccepted;
  };
  const legacy = vi.fn(() => ({ status: 0, stdout: "", stderr: "" }));
  const okResult: LLMResult = { stdout: "done", exitCode: 0, tokensUsed: 1 };

  /** Managed dispatch environment: trusted envelope (snapshot + protected grant) and the launcher's bootstrap context. */
  function configure(agent: "claude" | "codex", opts: { grant?: boolean; snapshot?: boolean; referenceRepos?: ReferenceRepo[]; pastLessons?: string } = {}) {
    const snapshot = snapshotFor(agent);
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", encodeTrustedRunConfig({
      v: 1,
      issue: { id: "i1", identifier: "ENG-9", title: "T", description: "D" },
      runnerPhase: "planning",
      runnerCallbackUrl: "http://cb.test/cb",
      planningContext: { parent: "PARENT-CTX", siblings: "SIB-CTX", dependencies: "DEP-CTX", ...(opts.pastLessons ? { pastLessons: opts.pastLessons } : {}) },
      ...(opts.referenceRepos ? { referenceRepos: opts.referenceRepos } : {}),
      ...(opts.snapshot === false ? {} : { agentConfig: snapshot }),
      ...(opts.grant === false ? {} : { credentials: { version: 1, modelAuthGrant: makeGrant(snapshot) } }),
    }));
    vi.stubEnv("AI_IMPLEMENT_MODEL_AUTH_DISPATCH_ID", EXPECTED.dispatchId);
    vi.stubEnv("AI_IMPLEMENT_MODEL_AUTH_PROJECT_KEY", EXPECTED.projectKey);
    vi.stubEnv("AI_IMPLEMENT_MODEL_AUTH_BACKEND", EXPECTED.backend);
    vi.stubEnv("AI_IMPLEMENT_MODEL_AUTH_URL", "https://orchestrator.invalid/model-auth");
    vi.stubEnv("AI_IMPLEMENT_MODEL_AUTH_ROOT", authRoot);
  }
  /** `encodeTrustedRunConfig` drops an unknown model-settings key, so raw-write it after `configure`. */
  function stubModelSettings(modelSettings: unknown): void {
    const encoded = process.env.AI_IMPLEMENT_RUN_CONFIG!;
    const cfg = JSON.parse(Buffer.from(encoded, "base64").toString("utf-8")) as Record<string, unknown>;
    cfg.modelSettings = modelSettings;
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", Buffer.from(JSON.stringify(cfg), "utf-8").toString("base64"));
  }
  const clearLegacyIssueEnv = () => {
    for (const k of ["ISSUE_ID", "ISSUE_IDENTIFIER", "ISSUE_TITLE", "ISSUE_DESCRIPTION"]) vi.stubEnv(k, undefined);
  };
  const writePlan = () => {
    mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
    writeFileSync(join(ws, "ai-output", "comments", "01-plan.md"), "# Plan\n");
  };

  beforeEach(() => {
    ws = testDir("plan-cfg");
    authRoot = testDir("plan-auth");
    posted.length = 0;
    urls.length = 0;
    orchestrator = fakeFetch({ "POST /cb/runner/result": recordResult, "POST /runner/result": recordResult });
    legacy.mockClear();
    setEnv();
    // The synthetic grant expires relative to NOW; only Date is faked so timers and setImmediate stay real.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.stubEnv("CLAUDE_MODEL", "env-model");
    vi.stubEnv("RUN_TOKEN", "tok");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** `script[n]` overrides the n-th spawn: its result text, exit code, and whether it writes the plan or a stray file. */
  type FakeSpawnStep = { result?: string; exitCode?: number; plan?: boolean; stray?: boolean };
  type FakeSpawnOpts = { exitCode?: number; plan?: boolean; throwOnSpawn?: boolean; script?: FakeSpawnStep[]; onSpawn?: () => void };
  const fakeSpawn = (opts: FakeSpawnOpts = {}) => {
    const argv: string[][] = [];
    const prompts: string[] = [];
    const impl = ((_cmd: string, args: readonly string[]) => {
      argv.push([...args]);
      opts.onSpawn?.();
      const step = opts.script?.[argv.length - 1];
      if (opts.throwOnSpawn) throw Object.assign(new Error("spawn boom"), { code: "ENOENT" });
      const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
      const stream = () => Object.assign(new EventEmitter(), { destroy: () => {}, end: () => {} });
      proc.stdout = stream();
      proc.stderr = stream();
      // The prompt travels on stdin, never in argv.
      proc.stdin = Object.assign(stream(), { write: (chunk: string | Buffer) => void prompts.push(String(chunk)), end: (chunk?: string | Buffer) => void (chunk !== undefined && prompts.push(String(chunk))) });
      proc.pid = 0;
      proc.kill = () => true;
      setImmediate(() => {
        if (step?.plan ?? opts.plan) writePlan();
        if (step?.stray) {
          mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
          writeFileSync(join(ws, "ai-output", "comments", "99-x.md"), "STRAY");
        }
        const line = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: step?.result ?? "ok", num_turns: 1 }) + "\n";
        (proc.stdout as EventEmitter).emit("data", Buffer.from(line));
        proc.emit("close", step?.exitCode ?? opts.exitCode ?? 0, null);
      });
      return proc;
    }) as unknown as typeof spawn;
    return { impl, argv, prompts };
  };
  const fakeCodex = (plan: boolean, result: LLMResult | Error = okResult) => {
    const calls: InvokeParams[] = [];
    const created: string[] = [];
    const createCodex = (id: string) => {
      created.push(id);
      return {
        invoke: async (p: InvokeParams) => {
          calls.push(p);
          if (plan) writePlan();
          if (result instanceof Error) throw result;
          return result;
        },
      };
    };
    return { createCodex, calls, created };
  };
  const policyDirOf = (args: string[]) => dirname(args[args.indexOf("--settings") + 1]);

  // ---- Default managed entrypoint: no injected client, the grant comes from the envelope ----

  /** The hosted model-auth service at the launch context's URL, answering checkout with the selected API key. */
  function stubModelAuthService(): FakeFetch {
    return fakeFetch({
      [`POST /model-auth${MODEL_AUTH_ROUTES.checkout}`]: {
        json: { version: 1, ok: true, profileId: "p-plan", authMode: "anthropic-api-key", secret: { kind: "api-key", apiKey: S_API } },
      },
      [`POST /model-auth${MODEL_AUTH_ROUTES.finish}`]: { json: { version: 1, ok: true, acknowledged: true } },
    }).install();
  }

  it.each([40, undefined])("uses planning model turn limit %s with the default of 50", async (limit) => {
    configure("claude");
    const { impl, argv } = fakeSpawn({ plan: true });
    const result = await runPlanning({ workspaceDir: ws, spawnImpl: impl, fetchImpl: orchestrator.fetch,
      configured: { modelAuthClient: fakeClient(), modelSettings: limit === undefined ? {} : { "claude-plan": { turnLimits: { planning: limit } } } },
    });
    expect(result.exitCode).toBe(0);
    expect(argv[0][argv[0].indexOf("--max-turns") + 1]).toBe(String(limit ?? 50));
  });

  it.each([
    ["one unknown key", { "claude-plan": { futureTuning: "SENTINEL-WARN" } }, 1],
    ["known keys only", { "claude-plan": { turnLimits: { planning: 40 } } }, 0],
  ])("logs the unsupported model settings warning %s once per run", async (_label, modelSettings, expected) => {
    configure("claude");
    stubModelSettings(modelSettings);
    stubModelAuthService();
    const { impl } = fakeSpawn({ plan: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const r = await runPlanning({ workspaceDir: ws, executor: legacy, spawnImpl: impl, fetchImpl: orchestrator.fetch });
      expect(r.exitCode).toBe(0);
      const lines = warn.mock.calls.map(([line]) => String(line))
        .filter((line) => line.includes("[run-config] Ignoring unsupported model settings keys"));
      expect(lines).toHaveLength(expected);
      if (expected > 0) expect(lines[0]).not.toContain("SENTINEL-WARN");
    } finally {
      warn.mockRestore();
    }
  });

  it("default managed entrypoint (no options): bootstrap -> checkout -> guarded Claude child -> plan -> finish", async () => {
    configure("claude");
    writeFileSync(join(ws, "PLANNING.md"), "---\nmodel: md-model\n---\nPlan ${ISSUE_IDENTIFIER} ${PARENT}/${SIBLINGS}/${DEPENDENCIES}");
    const modelAuth = stubModelAuthService();
    const { impl, argv, prompts } = fakeSpawn({ plan: true });
    const r = await runPlanning({ workspaceDir: ws, executor: legacy, spawnImpl: impl, fetchImpl: orchestrator.fetch });
    expect(r.exitCode).toBe(0);
    expect(legacy).not.toHaveBeenCalled();
    expect(posted).toHaveLength(1);
    expect(posted[0].outcome).toBe("success");
    // Selected-credential lifecycle through the real hosted client: one checkout, one finish, bearer only to the service.
    expect(modelAuth.calls.map((c) => c.url.href.replace("https://orchestrator.invalid/model-auth", ""))).toEqual([
      MODEL_AUTH_ROUTES.checkout,
      MODEL_AUTH_ROUTES.finish,
    ]);
    expect(modelAuth.calls.every((c) => c.headers.get("authorization") === `Bearer ${SENTINEL_BEARER}`)).toBe(true);
    // Guarded Claude child: snapshot model, trusted policy args before -p, prompt carries the planning context.
    expect(argv).toHaveLength(1);
    const args = argv[0];
    expect(args[args.indexOf("--model") + 1]).toBe("claude-plan");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Write");
    expect(args.indexOf("--settings")).toBeLessThan(args.lastIndexOf("-p"));
    expect(prompts.join("")).toContain("Plan ENG-9 PARENT-CTX/SIB-CTX/DEP-CTX");
    expect(existsSync(policyDirOf(args))).toBe(false);
    expect(JSON.stringify(posted)).not.toContain(SENTINEL_BEARER);
    expect(JSON.stringify(posted)).not.toContain(S_API);
  });

  it("a configured run's prompt carries the reference repositories section too", async () => {
    const referenceRepos = [{ repo: "https://github.com/acme/orchestrator", path: "orchestrator-source", ref: "v2.0.1" }];
    vi.mocked(cloneReferenceRepos).mockImplementationOnce(async () => ({ results: [{ ...referenceRepos[0], arrived: true }] }));
    configure("claude", { referenceRepos });
    stubModelAuthService();
    const { impl, prompts } = fakeSpawn({ plan: true });
    const r = await runPlanning({ workspaceDir: ws, executor: legacy, spawnImpl: impl, fetchImpl: orchestrator.fetch });
    expect(r.exitCode).toBe(0);
    expect(prompts.join("")).toContain("say in the plan which claims the checkout confirms and which it contradicts");
    expect(posted[0]).toMatchObject({ outcome: "success", referenceRepoResults: [{ ...referenceRepos[0], arrived: true }] });
  });

  it("a configured run that fails reports the clone outcomes in its result", async () => {
    const referenceRepos = [{ repo: "https://github.com/acme/private", path: "private-source" }];
    const missed = { ...referenceRepos[0], arrived: false, cause: "no-auth" as const };
    vi.mocked(cloneReferenceRepos).mockImplementationOnce(async () => ({ results: [missed] }));
    configure("claude", { referenceRepos });
    stubModelAuthService();
    const { impl } = fakeSpawn({ exitCode: 1 });
    const r = await runPlanning({ workspaceDir: ws, executor: legacy, spawnImpl: impl, fetchImpl: orchestrator.fetch });
    expect(r.exitCode).toBe(1);
    expect(posted[0]).toMatchObject({ outcome: "failure", referenceRepoResults: [missed] });
  });

  // ---- AII-2491: the pre-plan study ----

  describe("pre-plan study", () => {
    const LESSONS = "<past_lessons>ENVELOPE-LESSON</past_lessons>";
    const hit = { iri: "kg:1", type: "Learning", title: "Lesson one", snippet: "Snippet" };
    const callTool = vi.fn(async () => ({ content: [], structuredContent: { results: [hit], degraded: false } }));
    const tail = (prompt: string) => prompt.slice(prompt.indexOf(PLANNING_KG_QUERIES_RULE) + PLANNING_KG_QUERIES_RULE.length);
    /** A codex run whose n-th invoke answers with `replies[n]`; the last invoke (the plan) writes the plan. */
    const scriptedCodex = (replies: Array<LLMResult | Error>) => {
      const calls: InvokeParams[] = [];
      const createCodex = () => ({
        invoke: async (p: InvokeParams) => {
          calls.push(p);
          const reply = replies[calls.length - 1] ?? okResult;
          if (p.callKind === "plan") writePlan();
          if (reply instanceof Error) throw reply;
          return reply;
        },
      });
      return { calls, createCodex };
    };
    const codexOk = (stdout: string): LLMResult => ({ stdout, exitCode: 0, tokensUsed: 1 });
    const claudeRun = (script: FakeSpawnStep[], extra: Partial<Parameters<typeof runPlanning>[0]> = {}) => {
      const spawned = fakeSpawn({ script });
      return {
        ...spawned,
        run: () => runPlanning({ workspaceDir: ws, executor: legacy, spawnImpl: spawned.impl, fetchImpl: orchestrator.fetch, callTool, configured: { modelAuthClient: fakeClient() }, ...extra }),
      };
    };
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      callTool.mockClear();
      warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    it("ends the Claude planner prompt with the study list once, and no past lessons block and no SEARCH: line", async () => {
      configure("claude", { pastLessons: LESSONS });
      const { run, prompts, argv } = claudeRun([{ result: "STUDY-LIST-A\nSEARCH: alpha beta" }, { result: "STUDY-LIST-B" }, { plan: true }]);
      expect((await run()).exitCode).toBe(0);
      expect(argv).toHaveLength(3);
      expect(callTool).toHaveBeenCalledWith("kg_hybrid_search", { query: "alpha beta", limit: 30 });
      expect(prompts[1]).toContain("STUDY-LIST-A");
      const planner = prompts[2];
      expect(planner.match(/<study>/g)).toHaveLength(1);
      expect(planner).toContain("STUDY-LIST-B");
      expect(planner).not.toContain("STUDY-LIST-A");
      expect(planner).not.toContain("SEARCH:");
      expect(planner).not.toContain("<past_lessons>");
      expect(planner.trimEnd().endsWith("In your plan, name each past result that you used.")).toBe(true);
      expect(posted[0].outcome).toBe("success");
    });

    it("sends the study record with a successful plan", async () => {
      configure("claude", { pastLessons: LESSONS });
      const { run } = claudeRun([{ result: "STUDY-LIST-A\nSEARCH: alpha beta" }, { result: "STUDY-LIST-B" }, { plan: true }]);
      expect((await run()).exitCode).toBe(0);
      expect(posted[0]).toMatchObject({
        outcome: "success",
        planningStudy: {
          calls: 2,
          list: "STUDY-LIST-B",
          searches: [{ query: "alpha beta", results: [{ iri: "kg:1", title: "Lesson one" }] }],
        },
      });
    });

    it("sends the study record when the plan fails after the study", async () => {
      configure("claude", { pastLessons: LESSONS });
      const { run } = claudeRun([{ result: "LIST\nSEARCH: alpha" }, { result: "LIST TWO" }, { exitCode: 1 }]);
      expect((await run()).exitCode).toBe(1);
      expect(posted[0]).toMatchObject({
        outcome: "failure",
        planningStudy: {
          calls: 2,
          list: "LIST TWO",
          searches: [{ query: "alpha", results: [{ iri: "kg:1", title: "Lesson one" }] }],
        },
      });
    });

    it("sends a zero-search study record", async () => {
      configure("claude", { pastLessons: LESSONS });
      const { run } = claudeRun([{ result: "LIST" }, { plan: true }]);
      expect((await run()).exitCode).toBe(0);
      expect(posted[0]).toMatchObject({ outcome: "success", planningStudy: { calls: 1, list: "LIST", searches: [] } });
    });

    it("gives the Codex planner the same text as the Claude one, with the study fields on every call", async () => {
      configure("claude", { pastLessons: LESSONS });
      const claude = claudeRun([{ result: "STUDY-LIST" }, { plan: true }]);
      await claude.run();
      vi.unstubAllEnvs();
      setEnv();
      vi.stubEnv("RUN_TOKEN", "tok");
      configure("codex", { pastLessons: LESSONS });
      const codex = scriptedCodex([codexOk("STUDY-LIST")]);
      const r = await runPlanning({ workspaceDir: ws, executor: legacy, callTool, fetchImpl: orchestrator.fetch, configured: { createCodex: codex.createCodex, modelAuthClient: fakeClient() } });
      expect(r.exitCode).toBe(0);
      expect(codex.calls.map((c) => c.callKind)).toEqual(["plan-study", "plan"]);
      expect(codex.calls[0]).toMatchObject({ agentStage: "planning", stage: "plan", model: "gpt-plan", invocationTimeoutMs: 4321 });
      expect(Object.keys(codex.calls[0]).filter((k) => /session|resume/i.test(k))).toEqual([]);
      expect(codex.calls[1].prompt).toContain("<study>\nSTUDY-LIST\n</study>");
      expect(codex.calls[1].prompt).not.toContain("<past_lessons>");
      expect(tail(codex.calls[1].prompt)).toBe(tail(claude.prompts[1]));
    });

    it.each([
      ["exits non-zero", { script: [{ exitCode: 1 }, { plan: true }] }],
      ["gives an empty list", { script: [{ result: "SEARCH: a" }, { result: "" }, { plan: true }] }],
    ])("keeps today's prompt with the past lessons block and one warning when the first study call %s", async (_label, { script }) => {
      configure("claude", { pastLessons: LESSONS });
      const { run, prompts } = claudeRun(script as FakeSpawnStep[]);
      expect((await run()).exitCode).toBe(0);
      const planner = prompts[prompts.length - 1];
      expect(planner.endsWith(`\n\n${LESSONS}`)).toBe(true);
      expect(planner).not.toContain("<study>");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(posted[0].outcome).toBe("success");
      // A study that started and gave no list still sends its record.
      expect(posted[0].planningStudy).toMatchObject({ calls: expect.any(Number) });
    });

    it.each([
      ["throws", new Error("study boom")],
      ["times out", { stdout: "", exitCode: 143, tokensUsed: 0, signal: "SIGTERM", failure: { code: "INVOCATION_TIMEOUT" } } as unknown as LLMResult],
    ])("keeps today's prompt with the past lessons block, one warning and a posted success when the first study invocation %s", async (_label, reply) => {
      configure("codex", { pastLessons: LESSONS });
      const codex = scriptedCodex([reply]);
      const r = await runPlanning({ workspaceDir: ws, executor: legacy, callTool, fetchImpl: orchestrator.fetch, configured: { createCodex: codex.createCodex, modelAuthClient: fakeClient() } });
      expect(r.exitCode).toBe(0);
      expect(codex.calls.map((c) => c.callKind)).toEqual(["plan-study", "plan"]);
      expect(codex.calls[1].prompt.endsWith(`\n\n${LESSONS}`)).toBe(true);
      expect(codex.calls[1].prompt).not.toContain("<study>");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(posted[0].outcome).toBe("success");
    });

    it("keeps the earlier list when a later study call fails", async () => {
      configure("claude", { pastLessons: LESSONS });
      const { run, prompts } = claudeRun([{ result: "EARLY-LIST\nSEARCH: a" }, { exitCode: 1 }, { plan: true }]);
      expect((await run()).exitCode).toBe(0);
      expect(prompts[2]).toContain("<study>\nEARLY-LIST\n</study>");
      expect(prompts[2]).not.toContain("<past_lessons>");
    });

    it("leaves a file that a study call wrote out of the posted plan", async () => {
      configure("claude");
      const { run } = claudeRun([{ result: "LIST", stray: true }, { plan: true }]);
      expect((await run()).exitCode).toBe(0);
      expect(JSON.stringify(posted)).not.toContain("STRAY");
      expect(existsSync(join(ws, "ai-output", "comments", "99-x.md"))).toBe(false);
    });

    it("runs no study without callTool, and the prompt is today's, with the lessons block", async () => {
      configure("claude", { pastLessons: LESSONS });
      const spawned = fakeSpawn({ plan: true });
      const r = await runPlanning({ workspaceDir: ws, executor: legacy, spawnImpl: spawned.impl, fetchImpl: orchestrator.fetch, configured: { modelAuthClient: fakeClient() } });
      expect(r.exitCode).toBe(0);
      expect(spawned.prompts).toHaveLength(1);
      expect(spawned.prompts[0].endsWith(`\n\n${LESSONS}`)).toBe(true);
      expect(spawned.prompts[0]).not.toContain("<study>");
      expect(callTool).not.toHaveBeenCalled();
      expect("planningStudy" in posted[0]).toBe(false);
    });

    it("runPlanningLocally invokes once with the plan kind", async () => {
      const codex = scriptedCodex([okResult]);
      const r = await runPlanningLocally({
        workspaceDir: ws, issueIdentifier: "L-1", issueTitle: "T", issueDescription: "D",
        agentConfig: snapshotFor("codex"), executor: legacy,
        configured: { localCredentialPort: { load: vi.fn(async ({ profileId, authMode }: { profileId: string; authMode: string }) => ({ kind: "api-key" as const, apiKey: S_API, profileId, authMode })) } as never, modelAuthClient: fakeClient(), createCodex: codex.createCodex },
      });
      expect(r.diagnostics).toBe("");
      expect(r.exitCode).toBe(0);
      expect(codex.calls.map((c) => c.callKind)).toEqual(["plan"]);
      // runPlanningLocally has no callTool seam, so it runs no study and has no record to send.
      expect(r).not.toHaveProperty("planningStudy");
    });

    it("with the real hosted client: one checkout, the study and planning agent calls, then one finish, the guard on every spawn", async () => {
      configure("claude");
      const order: string[] = [];
      fakeFetch({
        [`POST /model-auth${MODEL_AUTH_ROUTES.checkout}`]: () => {
          order.push("checkout");
          return { json: { version: 1, ok: true, profileId: "p-plan", authMode: "anthropic-api-key", secret: { kind: "api-key", apiKey: S_API } } };
        },
        [`POST /model-auth${MODEL_AUTH_ROUTES.finish}`]: () => {
          order.push("finish");
          return { json: { version: 1, ok: true, acknowledged: true } };
        },
      }).install();
      const { impl, argv } = fakeSpawn({ script: [{ result: "LIST\nSEARCH: a" }, { result: "LIST 2" }, { plan: true }], onSpawn: () => void order.push("agent") });
      const r = await runPlanning({ workspaceDir: ws, executor: legacy, spawnImpl: impl, fetchImpl: orchestrator.fetch, callTool });
      expect(r.exitCode).toBe(0);
      expect(order).toEqual(["checkout", "agent", "agent", "agent", "finish"]);
      for (const args of argv) {
        expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Write");
        expect(args.indexOf("--settings")).toBeLessThan(args.lastIndexOf("-p"));
      }
    });
  });

  // ---- AII-2478: the plan check after a successful served plan ----

  describe("account move", () => {
    const callTool = vi.fn(async () => ({ content: [], structuredContent: { results: [], degraded: false } }));
    const B = { accountProfileId: "p-b", profileRevision: 1, agent: "codex" as const, provider: "openai" as const, authMode: "openai-api-key" as const, model: "gpt-b" };
    const CLAUDE_B = { accountProfileId: "p-other", profileRevision: 1, agent: "claude" as const, provider: "anthropic" as const, authMode: "anthropic-api-key" as const, model: "claude-other" };
    /** A new failure object for every call: the executor writes `accountFallback` on the object it gets. */
    const failureOf = (code: string) => ({ category: "auth" as const, code, stage: "planning", attempt: 1, retryable: false, message: `failed ${code}`, evidence: { truncated: false } });
    type Step = { fail?: string; thrown?: boolean; stray?: boolean; stdout?: string };
    /** Codex accounts by profile id; the n-th call of a profile follows its n-th step, and a plan call without a failure writes the plan. */
    const accounts = (script: Record<string, Step[]>) => {
      const calls: Array<{ profile: string; params: InvokeParams }> = [];
      const used: Record<string, number> = {};
      const createCodex = (id: string) => ({
        invoke: async (params: InvokeParams): Promise<LLMResult> => {
          calls.push({ profile: id, params });
          const step = script[id]?.[(used[id] = (used[id] ?? -1) + 1)] ?? {};
          if (step.stray) {
            mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
            writeFileSync(join(ws, "ai-output", "comments", "99-half.md"), "HALF A PLAN");
          }
          if (step.fail && step.thrown) throw Object.assign(new Error(`failed ${step.fail}`), { failure: failureOf(step.fail) });
          if (step.fail) return { stdout: "", exitCode: 1, tokensUsed: 0, failure: failureOf(step.fail) };
          if (params.callKind === "plan") writePlan();
          return { stdout: step.stdout ?? "LIST", exitCode: 0, tokensUsed: 1 };
        },
      });
      return { calls, createCodex };
    };
    const run = (a: ReturnType<typeof accounts>, fallbacks = [B], extra: Record<string, unknown> = {}) =>
      runPlanning({
        workspaceDir: ws, executor: legacy, fetchImpl: orchestrator.fetch, resultSink: vi.fn(),
        configured: { modelAuthClient: fakeClient(), createCodex: a.createCodex, accountFallbacks: { planning: fallbacks } },
        ...extra,
      });
    beforeEach(() => {
      callTool.mockClear();
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    it.each([
      ["ACCOUNT_USAGE_LIMIT", false], ["ACCOUNT_USAGE_LIMIT", true],
      ["PROVIDER_AUTH", false], ["PROVIDER_AUTH", true],
      ["PROVIDER_CONFIG", false], ["PROVIDER_CONFIG", true],
    ])("repeats a plan call that fails with %s (thrown=%s) on the next account and keeps only its files", async (code, thrown) => {
      configure("codex");
      const a = accounts({ "p-plan": [{ fail: code, thrown, stray: true }] });
      const sink = vi.fn();
      const r = await run(a, [B], { resultSink: sink });
      expect(r.exitCode).toBe(0);
      expect(a.calls.map((c) => [c.profile, c.params.callKind])).toEqual([["p-plan", "plan"], ["p-b", "plan"]]);
      expect(sink.mock.calls[0][0]).toMatchObject({ outcome: "success", comments: [{ body: "# Plan\n" }] });
      expect(existsSync(join(ws, "ai-output", "comments", "99-half.md"))).toBe(false);
    });

    it("repeats a first study call that fails with ACCOUNT_USAGE_LIMIT, and the later calls use that account", async () => {
      configure("codex");
      const a = accounts({ "p-plan": [{ fail: "ACCOUNT_USAGE_LIMIT" }], "p-b": [{ stdout: "LIST\nSEARCH: a" }, { stdout: "LIST 2" }] });
      const hit = { iri: "kg:1", type: "Learning", title: "Lesson one", snippet: "Snippet" };
      const searching = vi.fn(async () => ({ content: [], structuredContent: { results: [hit], degraded: false } }));
      const r = await run(a, [B], { callTool: searching });
      expect(r.exitCode).toBe(0);
      expect(a.calls.map((c) => [c.profile, c.params.callKind])).toEqual([["p-plan", "plan-study"], ["p-b", "plan-study"], ["p-b", "plan-study"], ["p-b", "plan"]]);
      expect(searching).toHaveBeenCalledTimes(1);
      await r.check!({ resultSink: vi.fn() });
    });

    it("moves through a third account when the second also fails", async () => {
      configure("codex");
      const C = { ...B, accountProfileId: "p-c", model: "gpt-c" };
      const a = accounts({ "p-plan": [{ fail: "ACCOUNT_USAGE_LIMIT" }], "p-b": [{ fail: "PROVIDER_AUTH" }] });
      expect((await run(a, [B, C])).exitCode).toBe(0);
      expect(a.calls.map((c) => c.profile)).toEqual(["p-plan", "p-b", "p-c"]);
    });

    it("ends the run with the code in the reason when no account is left (returned failure)", async () => {
      configure("codex");
      const a = accounts({ "p-plan": [{ fail: "PROVIDER_AUTH" }], "p-b": [{ fail: "PROVIDER_AUTH" }] });
      const sink = vi.fn();
      const r = await run(a, [B], { resultSink: sink });
      expect(r.exitCode).toBe(1);
      expect(a.calls).toHaveLength(2);
      expect(sink.mock.calls[0][0].outcome).toBe("failure");
      expect(sink.mock.calls[0][0].failureReason).toContain("PROVIDER_AUTH");
    });

    it("a Codex planner whose first study call hits its limit goes on with a Claude account under the write guard", async () => {
      configure("codex");
      const a = accounts({ "p-plan": [{ fail: "ACCOUNT_USAGE_LIMIT" }] });
      const spawned = fakeSpawn({ script: [{ result: "LIST" }, { plan: true }] });
      const r = await run(a, [CLAUDE_B] as never, { callTool, spawnImpl: spawned.impl });
      expect(r.exitCode).toBe(0);
      expect(a.calls).toHaveLength(1);
      expect(spawned.argv).toHaveLength(2);
      for (const args of spawned.argv) {
        expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Write");
        expect(args).toContain("--settings");
        expect(args.indexOf("--settings")).toBeLessThan(args.lastIndexOf("-p"));
        expect(args[args.indexOf("--max-turns") + 1]).toBe("50");
      }
      await r.check!({ resultSink: vi.fn() });
    });
  });

  describe("plan check", () => {
    const callTool = vi.fn(async () => ({ content: [], structuredContent: { results: [], degraded: false } }));
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      callTool.mockClear();
      warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    const planFile = () => join(ws, "ai-output", "comments", "01-plan.md");
    /** A Claude planner's study call, plan call and check call; the third spawn may correct the plan. */
    const servedSpawn = (check?: { corrected?: string; exitCode?: number }) => {
      let spawns = 0;
      return fakeSpawn({
        script: [{ result: "STUDY-LIST" }, { plan: true }, { result: "ok", exitCode: check?.exitCode }],
        onSpawn: () => {
          spawns++;
          if (spawns === 3 && check?.corrected !== undefined) writeFileSync(planFile(), check.corrected);
        },
      });
    };
    const servedRun = (spawned: ReturnType<typeof fakeSpawn>, extra: Record<string, unknown> = {}) => {
      const sink = vi.fn();
      const client = fakeClient();
      return {
        sink,
        client,
        result: runPlanning({
          workspaceDir: ws,
          executor: legacy,
          spawnImpl: spawned.impl,
          fetchImpl: orchestrator.fetch,
          callTool,
          resultSink: sink,
          configured: { modelAuthClient: client },
          ...extra,
        }),
      };
    };

    it("a served, configured run with a successful plan returns a check", async () => {
      configure("claude");
      const { result, sink } = servedRun(servedSpawn());
      const r = await result;
      expect(r.exitCode).toBe(0);
      expect(typeof r.check).toBe("function");
      // The plan itself is still the first result, sent before the check runs.
      expect(sink).toHaveBeenCalledTimes(1);
      expect(sink.mock.calls[0][0]).toMatchObject({ outcome: "success", comments: [{ body: "# Plan\n" }] });
      // Run it, so the deferred guard and finish are released before the test ends.
      await r.check!({ resultSink: vi.fn() });
    });

    it("the check makes one plan-check call and posts the corrected plan to its own sink", async () => {
      configure("claude");
      const spawned = servedSpawn({ corrected: "# Corrected\n" });
      const { result, sink } = servedRun(spawned);
      const r = await result;
      const checkSink = vi.fn();
      await r.check!({ resultSink: checkSink });
      expect(spawned.argv).toHaveLength(3);
      expect(spawned.argv[2]).toContain("--tools");
      expect(spawned.argv[2][spawned.argv[2].indexOf("--model") + 1]).toBe("claude-plan");
      expect(spawned.argv[2][spawned.argv[2].indexOf("--max-turns") + 1]).toBe("50");
      expect(checkSink).toHaveBeenCalledTimes(1);
      expect(checkSink.mock.calls[0][0]).toMatchObject({
        phase: "planning",
        outcome: "success",
        comments: [{ body: "# Corrected\n" }],
        // The plan's study record stays the check's record.
        planningStudy: { calls: 1, list: "STUDY-LIST", searches: [] },
      });
      expect(sink).toHaveBeenCalledTimes(1);
    });

    it("a check that writes nothing leaves the planner's plan", async () => {
      configure("claude");
      const { result } = servedRun(servedSpawn());
      const r = await result;
      const checkSink = vi.fn();
      await r.check!({ resultSink: checkSink });
      expect(checkSink.mock.calls[0][0].comments).toEqual([{ body: "# Plan\n" }]);
    });

    it("a check that fails still posts the planner's plan as a successful result", async () => {
      configure("claude");
      const { result } = servedRun(servedSpawn({ corrected: "# Broken\nno machine block", exitCode: 1 }));
      const r = await result;
      const checkSink = vi.fn();
      await r.check!({ resultSink: checkSink });
      expect(checkSink.mock.calls[0][0]).toMatchObject({ outcome: "success", comments: [{ body: "# Plan\n" }] });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(vi.mocked(console.warn).mock.calls[0][0])).toContain("[plan-check]");
    });

    it("keeps the guard and the configured finish until the check ends, then runs finish once", async () => {
      configure("claude");
      const spawned = servedSpawn();
      const { result, client } = servedRun(spawned);
      const r = await result;
      const policyDir = policyDirOf(spawned.argv[0]);
      // The check has not run: neither the guard nor the configured run is finished.
      expect(existsSync(policyDir)).toBe(true);
      expect(client.finish).not.toHaveBeenCalled();
      expect(client.dispose).not.toHaveBeenCalled();
      await r.check!({ resultSink: vi.fn() });
      expect(existsSync(policyDir)).toBe(false);
      expect(client.finish).toHaveBeenCalledTimes(1);
      expect(client.finish).toHaveBeenCalledWith("p-plan", "completed");
      expect(client.dispose).toHaveBeenCalledTimes(1);
    });

    it("a Codex planner's Claude check runs under the same write guard, and finish follows the check", async () => {
      configure("codex");
      const client = fakeClient();
      const codex = fakeCodex(true);
      const spawned = fakeSpawn({ script: [{ result: "ok" }], onSpawn: () => writeFileSync(planFile(), "# Corrected\n") });
      const accountFallbacks = {
        planning: [{ accountProfileId: "p-other", profileRevision: 1, agent: "claude" as const, provider: "anthropic" as const, authMode: "anthropic-api-key" as const, model: "claude-other", otherRow: true as const }],
      };
      const sink = vi.fn();
      const r = await runPlanning({
        workspaceDir: ws,
        executor: legacy,
        spawnImpl: spawned.impl,
        fetchImpl: orchestrator.fetch,
        callTool,
        resultSink: sink,
        configured: { modelAuthClient: client, createCodex: codex.createCodex, accountFallbacks },
      });
      expect(r.exitCode).toBe(0);
      expect(typeof r.check).toBe("function");
      expect(client.dispose).not.toHaveBeenCalled();
      const checkSink = vi.fn();
      await r.check!({ resultSink: checkSink });
      // The check selected the other row's Claude account and ran through the guarded child.
      expect(spawned.argv).toHaveLength(1);
      expect(spawned.argv[0][spawned.argv[0].indexOf("--model") + 1]).toBe("claude-other");
      expect(spawned.argv[0][spawned.argv[0].indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Write");
      expect(spawned.argv[0]).toContain("--settings");
      expect(checkSink.mock.calls[0][0].comments).toEqual([{ body: "# Corrected\n" }]);
      expect(client.dispose).toHaveBeenCalledTimes(1);
    });

    it("a Codex planner whose guard cannot be set up makes no model call and the run fails", async () => {
      configure("codex");
      const codex = fakeCodex(true);
      const client = fakeClient();
      const sink = vi.fn();
      // Make the policy directory land inside the workspace, which the guard refuses.
      const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
      process.env.TMPDIR = ws;
      process.env.TEMP = ws;
      process.env.TMP = ws;
      try {
        const r = await runPlanning({
          workspaceDir: ws,
          executor: legacy,
          fetchImpl: orchestrator.fetch,
          callTool,
          resultSink: sink,
          configured: { modelAuthClient: client, createCodex: codex.createCodex },
        });
        expect(r.exitCode).toBe(1);
        expect(codex.calls).toHaveLength(0);
        expect(sink.mock.calls[0][0]).toMatchObject({ outcome: "failure" });
        expect(sink.mock.calls[0][0].failureReason).toContain("Planning write policy could not be set up; planning was not started");
      } finally {
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    });

    it.each([
      // With a callTool the study runs first, so the plan is the second spawn; without one it is the first.
      ["without a resultSink", { resultSink: undefined }, [{ result: "LIST" }, { plan: true }]],
      ["without a callTool", { callTool: undefined }, [{ plan: true }]],
    ])("a configured run %s returns no check", async (_label, over, script) => {
      configure("claude");
      const spawned = fakeSpawn({ script });
      const r = await runPlanning({
        workspaceDir: ws,
        executor: legacy,
        spawnImpl: spawned.impl,
        fetchImpl: orchestrator.fetch,
        callTool,
        resultSink: vi.fn(),
        configured: { modelAuthClient: fakeClient() },
        ...over,
      });
      expect(r.exitCode).toBe(0);
      expect("check" in r).toBe(false);
    });

    it("a failed plan returns no check and cleans up the guard", async () => {
      configure("claude");
      const spawned = fakeSpawn({ script: [{ result: "LIST" }, { exitCode: 1 }] });
      const { result } = servedRun(spawned);
      const r = await result;
      expect(r.exitCode).toBe(1);
      expect("check" in r).toBe(false);
      expect(existsSync(policyDirOf(spawned.argv[0]))).toBe(false);
    });

    it("a legacy run returns no check", async () => {
      vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", undefined);
      setEnv();
      const spawned = fakeSpawn({ plan: true });
      const sink = vi.fn();
      const r = await runPlanning({
        workspaceDir: ws,
        executor: legacy,
        spawnImpl: spawned.impl,
        fetchImpl: orchestrator.fetch,
        callTool,
        resultSink: sink,
      });
      expect(r.exitCode).toBe(0);
      expect("check" in r).toBe(false);
      expect(sink).toHaveBeenCalledTimes(1);
    });

    it("a local run returns no check", async () => {
      const codex = fakeCodex(true);
      const r = await runPlanningLocally({
        workspaceDir: ws,
        issueIdentifier: "L-1",
        issueTitle: "T",
        issueDescription: "D",
        agentConfig: snapshotFor("codex"),
        executor: legacy,
        configured: { localCredentialPort: apiPort() as never, modelAuthClient: fakeClient(), createCodex: codex.createCodex },
      });
      expect(r.exitCode).toBe(0);
      expect("check" in r).toBe(false);
      // The local call is not served: it finishes the configured run itself.
      expect(codex.calls.map((c) => c.callKind)).toEqual(["plan"]);
    });
  });

  // ---- AII-1427: the trusted launch context arrives from the real GHA bootstrap, never from the test ----

  /** Loopback model-auth service: answers checkout/finish locally; records every route hit. */
  function loopbackTransport() {
    const hits: string[] = [];
    const transport: ModelAuthTransport = {
      post: vi.fn(async (route: string) => {
        hits.push(route);
        const body = route === MODEL_AUTH_ROUTES.checkout
          ? { version: 1, ok: true, profileId: "p-plan", authMode: "anthropic-api-key", secret: { kind: "api-key", apiKey: S_API } }
          : { version: 1, ok: true, acknowledged: true };
        return { status: 200, body };
      }),
    };
    return { transport, hits };
  }

  const planSnapshot = (agent: "claude" | "codex", authMode: "anthropic-api-key" | "openai-api-key" | "codex-subscription") => {
    const snapshot = snapshotFor(agent);
    snapshot.profiles.planning = { ...snapshot.profiles.planning, authMode } as never;
    return snapshot;
  };

  for (const file of GHA_PLAN_WORKFLOWS) {
    describe(`GHA bootstrap handoff via ${file}`, () => {
      it("baseline: an old-shaped Run env (envelope present, no AI_IMPLEMENT_MODEL_AUTH_*) is rejected with bootstrap_context_missing", async () => {
        const snapshot = planSnapshot("codex", "codex-subscription");
        const input = { snapshot, grant: ghaGrant(snapshot) };
        // The repaired bootstrap refuses a grant without context, so the OLD environment is constructed directly.
        expect(ghaRunStepEnv(file, input).bootStatus).toBe(1);
        // Old template: only the envelope reaches the Run step.
        const oldEnv = oldShapedRunEnv(file, input);
        await expect(
          prepareConfiguredRun({ env: oldEnv, snapshot, workspaceDir: ws, options: { now: () => NOW } }),
        ).rejects.toMatchObject({ code: "CONFIGURED_RUN_INVALID", reason: "bootstrap_context_missing" });
        stubRunEnv(oldEnv);
        const codex = fakeCodex(true);
        const { impl, argv } = fakeSpawn({ plan: true });
        const r = await runPlanning({ workspaceDir: ws, executor: legacy, spawnImpl: impl, configured: { createCodex: codex.createCodex }, fetchImpl: orchestrator.fetch });
        expect(r.exitCode).toBe(1);
        expect(posted[0].failureReason).toBe("Configured planning failed (bootstrap_context_missing)");
        expect(codex.created).toEqual([]);
        expect(argv).toEqual([]);
        expect(legacy).not.toHaveBeenCalled();
      });

      it.each([["missing", undefined], ["null", null]])("a managed grant with %s context fails in the real bootstrap, so the Run step never starts", (_n, context) => {
        const snapshot = planSnapshot("codex", "codex-subscription");
        const handoff = ghaRunStepEnv(file, { snapshot, grant: ghaGrant(snapshot), context });
        expect(handoff.bootStatus).toBe(1);
        expect(handoff.bootStderr).toBe("::error::Private run_config bootstrap failed\n");
        expect(handoff.githubEnv).toBe("");
        expect(handoff.runEnv).toEqual({});
      });

      for (const authMode of ["codex-subscription", "openai-api-key"] as const) {
        it(`planning entrypoint, Codex ${authMode}: the real CodexExecutor checks out the selected profile and its child receives only that credential`, async () => {
          const snapshot = planSnapshot("codex", authMode);
          const handoff = ghaRunStepEnv(file, { snapshot, grant: ghaGrant(snapshot), context: GHA_CONTEXT });
          expect(handoff.bootStatus).toBe(0);
          expect(handoff.githubEnv).toBe("");
          stubRunEnv(handoff.runEnv);
          for (const k of ["OPENAI_API_KEY", "CODEX_API_KEY", "CHATGPT_PLAN_ACCESS_TOKEN"]) vi.stubEnv(k, S_AMBIENT);
          const { transport, checkouts, routes } = codexLoopback({ "p-plan": authMode, "p-impl": authMode, "p-rev": "anthropic-api-key" });
          const child = installCodexChild("hang");
          const driverInputs = installPlanningDriver();
          let r;
          try {
            r = await runPlanning({ workspaceDir: ws, executor: legacy, fetchImpl: orchestrator.fetch, configured: { modelAuthTransport: transport } });
          } finally {
            resetCodexChild();
          }
          expect(r.exitCode).toBe(0);
          expect(posted[0].outcome).toBe("success");
          expect(legacy).not.toHaveBeenCalled();
          // Exactly one checkout, for the selected planning profile and auth mode, then finish/release.
          expect(checkouts).toEqual([{ profileId: "p-plan", authMode }]);
          expect(routes()[0]).toBe(MODEL_AUTH_ROUTES.checkout);
          expect(routes().at(-1)).toBe(MODEL_AUTH_ROUTES.finish);
          // The native planning driver ran against the real executor's child with the selected model.
          expect(driverInputs).toHaveLength(1);
          expect(driverInputs[0].model).toBe("gpt-plan");
          expect(child).toHaveLength(1);
          expect(child[0].cmd).toBe("codex");
          const env = child[0].env;
          const dump = JSON.stringify(env);
          if (authMode === "codex-subscription") {
            expect(env.CHATGPT_PLAN_ACCESS_TOKEN).toBe(S_CHATGPT);
            expect(env.CODEX_API_KEY).toBeUndefined();
            expect(dump).not.toContain(S_OPENAI);
            expect(driverInputs[0].modelProvider).toBe("chatgpt_plan");
          } else {
            expect(env.CODEX_API_KEY).toBe(S_OPENAI);
            expect(env.CHATGPT_PLAN_ACCESS_TOKEN).toBeUndefined();
            expect(dump).not.toContain(S_CHATGPT);
            expect(driverInputs[0].modelProvider).toBe("openai_api_key");
          }
          expect(env.OPENAI_API_KEY).toBeUndefined();
          expect(dump).not.toContain(S_AMBIENT);
          expect(dump).not.toContain(SENTINEL_BEARER);
          expect(Object.keys(env).filter((k) => k.startsWith("AI_IMPLEMENT_") || k.startsWith("RUN_"))).toEqual([]);
        });
      }

      it("planning entrypoint, Claude API key: bootstrap-derived env drives checkout/finish through the loopback transport", async () => {
        const snapshot = planSnapshot("claude", "anthropic-api-key");
        const handoff = ghaRunStepEnv(file, { snapshot, grant: ghaGrant(snapshot), context: GHA_CONTEXT });
        expect(handoff.bootStatus).toBe(0);
        stubRunEnv(handoff.runEnv);
        const { transport, hits } = loopbackTransport();
        const { impl, argv } = fakeSpawn({ plan: true });
        const r = await runPlanning({
          workspaceDir: ws, executor: legacy, spawnImpl: impl, fetchImpl: orchestrator.fetch,
          configured: { modelAuthTransport: transport },
        });
        expect(r.exitCode).toBe(0);
        expect(hits).toEqual([MODEL_AUTH_ROUTES.checkout, MODEL_AUTH_ROUTES.finish]);
        expect(argv).toHaveLength(1);
        expect(legacy).not.toHaveBeenCalled();
        expect(JSON.stringify(posted)).not.toContain(SENTINEL_BEARER);
      });

      const forgeries: Array<[string, Parameters<typeof ghaGrant>[1]]> = [
        ["dispatch", { dispatchId: "other-dispatch" }],
        ["project", { projectKey: "other-project" }],
        ["backend", { backend: "fly" }],
        ["snapshot", { snapshotId: "other-snapshot" }],
      ];
      for (const [field, over] of forgeries) {
        it(`a grant with an altered ${field} is rejected against the independent context with no side effects`, async () => {
          const snapshot = planSnapshot("codex", "codex-subscription");
          const handoff = ghaRunStepEnv(file, { snapshot, grant: ghaGrant(snapshot, over), context: GHA_CONTEXT });
          // Whether the workflow or the runner refuses, no checkout, child or model work may start.
          if (handoff.bootStatus !== 0) {
            expect(handoff.runEnv).toEqual({});
            return;
          }
          stubRunEnv(handoff.runEnv);
          const { transport, hits } = loopbackTransport();
          const codex = fakeCodex(true);
          const { impl, argv } = fakeSpawn({ plan: true });
          const r = await runPlanning({
            workspaceDir: ws, executor: legacy, spawnImpl: impl, fetchImpl: orchestrator.fetch,
            configured: { createCodex: codex.createCodex, modelAuthTransport: transport },
          });
          expect(r.exitCode).toBe(1);
          expect(posted[0].failureReason).toMatch(/^Configured planning failed \(/);
          expect(hits).toEqual([]);
          expect(codex.created).toEqual([]);
          expect(argv).toEqual([]);
          expect(legacy).not.toHaveBeenCalled();
        });
      }

      it("an altered launch context (grant unchanged) is rejected by the runner with no side effects", async () => {
        const snapshot = planSnapshot("codex", "codex-subscription");
        const handoff = ghaRunStepEnv(file, { snapshot, grant: ghaGrant(snapshot), context: { ...GHA_CONTEXT, dispatchId: "tampered-dispatch" } });
        expect(handoff.bootStatus).toBe(0);
        stubRunEnv(handoff.runEnv);
        const { transport, hits } = loopbackTransport();
        const codex = fakeCodex(true);
        const { impl, argv } = fakeSpawn({ plan: true });
        const r = await runPlanning({
          workspaceDir: ws, executor: legacy, spawnImpl: impl, fetchImpl: orchestrator.fetch,
          configured: { createCodex: codex.createCodex, modelAuthTransport: transport },
        });
        expect(r.exitCode).toBe(1);
        expect(posted[0].failureReason).toBe("Configured planning failed (bootstrap_invalid)");
        expect(hits).toEqual([]);
        expect(codex.created).toEqual([]);
        expect(argv).toEqual([]);
      });

      it.each([
        ["http", "http://orchestrator.invalid/model-auth"],
        ["userinfo", "https://user:pw@orchestrator.invalid/model-auth"],
        ["query", "https://orchestrator.invalid/model-auth?x=1"],
        ["fragment", "https://orchestrator.invalid/model-auth#x"],
      ])("an unsafe context URL (%s) is refused by the bootstrap, so the Run step never starts", (_n, modelAuthUrl) => {
        const snapshot = planSnapshot("codex", "codex-subscription");
        const handoff = ghaRunStepEnv(file, { snapshot, grant: ghaGrant(snapshot), context: { ...GHA_CONTEXT, modelAuthUrl } });
        expect(handoff.bootStatus).not.toBe(0);
        expect(handoff.runEnv).toEqual({});
        expect(handoff.githubEnv).toBe("");
      });
    });
  }

  it("default managed entrypoint: an envelope snapshot without a protected grant fails closed (bootstrap_missing)", async () => {
    configure("claude", { grant: false });
    const modelAuth = stubModelAuthService();
    const { impl, argv } = fakeSpawn({ plan: true });
    const r = await runPlanning({ workspaceDir: ws, executor: legacy, spawnImpl: impl, fetchImpl: orchestrator.fetch });
    expect(r.exitCode).toBe(1);
    expect(posted[0].failureReason).toBe("Configured planning failed (bootstrap_missing)");
    expect(legacy).not.toHaveBeenCalled();
    expect(argv).toEqual([]);
    expect(modelAuth.calls).toEqual([]);
  });

  it("a protected grant without a snapshot fails closed with no model or auth work", async () => {
    configure("claude", { snapshot: false });
    const modelAuth = stubModelAuthService();
    const { impl, argv } = fakeSpawn({ plan: true });
    const r = await runPlanning({ workspaceDir: ws, executor: legacy, spawnImpl: impl, fetchImpl: orchestrator.fetch });
    expect(r.exitCode).toBe(1);
    expect(posted[0].failureReason).toBe("Configured planning failed (snapshot_incomplete)");
    expect(legacy).not.toHaveBeenCalled();
    expect(argv).toEqual([]);
    expect(modelAuth.calls).toEqual([]);
  });

  it("a malformed configured envelope reports invalid_snapshot before any legacy issue env lookup", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["invalid agentConfig", { v: 1, issue: { id: "i", identifier: "E", title: "T", description: "D" }, agentConfig: { version: 1, snapshotId: "x" } }],
      ["snapshot with missing issue field", { v: 1, issue: { id: "i", identifier: "E", title: "T" }, agentConfig: snapshotFor("claude") }],
      [
        "grant without a valid snapshot",
        { v: 1, issue: { id: "i", identifier: "E", title: "T", description: "D" }, agentConfig: { nope: true }, credentials: { version: 1, modelAuthGrant: makeGrant(snapshotFor("claude")) } },
      ],
      ["malformed grant", { v: 1, issue: { id: "i", identifier: "E", title: "T", description: "D" }, credentials: { version: 1, modelAuthGrant: { bad: true } } }],
    ];
    for (const [label, cfg] of cases) {
      posted.length = 0;
      clearLegacyIssueEnv();
      vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", Buffer.from(JSON.stringify(cfg), "utf-8").toString("base64"));
      vi.stubEnv("RUNNER_CALLBACK_URL", "http://orch");
      const modelAuth = stubModelAuthService();
      const { impl, argv } = fakeSpawn({ plan: true });
      const codex = fakeCodex(true);
      const r = await runPlanning({
        workspaceDir: ws,
        executor: legacy,
        spawnImpl: impl,
        configured: { createCodex: codex.createCodex, modelAuthClient: fakeClient() },
        fetchImpl: orchestrator.fetch,
      });
      expect(r.exitCode, label).toBe(1);
      expect(posted, label).toHaveLength(1);
      expect(posted[0].outcome, label).toBe("failure");
      expect(posted[0].failureReason, label).toBe("Configured planning failed (invalid_snapshot)");
      expect(legacy, label).not.toHaveBeenCalled();
      expect(argv, label).toEqual([]);
      expect(codex.created, label).toEqual([]);
      expect(modelAuth.calls, label).toEqual([]);
    }
  });

  it("a malformed configured envelope delivers the failure to the envelope callback URL alone", async () => {
    const bad = { v: 1, issue: { id: "i", identifier: "E", title: "T", description: "D" }, agentConfig: { version: 1, snapshotId: "x" } };
    const cases: Array<[string, unknown, boolean]> = [
      ["valid https", "https://orch.example/cb", true],
      ["missing", undefined, false],
      ["userinfo", "https://user:pw@orch.example/cb", false],
      ["non-http scheme", "file:///etc/passwd", false],
      ["not a url", "nope", false],
      ["non-string", { x: 1 }, false],
    ];
    for (const [label, url, delivered] of cases) {
      posted.length = 0;
      clearLegacyIssueEnv();
      vi.stubEnv("RUNNER_CALLBACK_URL", undefined);
      vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", Buffer.from(JSON.stringify({ ...bad, runnerCallbackUrl: url }), "utf-8").toString("base64"));
      const modelAuth = stubModelAuthService();
      const { impl, argv } = fakeSpawn({ plan: true });
      const codex = fakeCodex(true);
      urls.length = 0;
      const r = await runPlanning({
        workspaceDir: ws,
        executor: legacy,
        spawnImpl: impl,
        configured: { createCodex: codex.createCodex, modelAuthClient: fakeClient() },
        fetchImpl: orchestrator.fetch,
      });
      expect(r.exitCode, label).toBe(1);
      expect(posted, label).toHaveLength(delivered ? 1 : 0);
      if (delivered) {
        expect(posted[0].failureReason, label).toBe("Configured planning failed (invalid_snapshot)");
        expect(urls[0], label).toContain("https://orch.example/cb");
      } else {
        expect(urls, label).toEqual([]);
      }
      expect(legacy, label).not.toHaveBeenCalled();
      expect(argv, label).toEqual([]);
      expect(codex.created, label).toEqual([]);
      expect(modelAuth.calls, label).toEqual([]);
    }
  });

  it("a malformed envelope without configured intent keeps the legacy env fallback", async () => {
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", "not-base64-json");
    const r = await runPlanning({
      workspaceDir: ws,
      executor: () => {
        writePlan();
        return { status: 0, stdout: "", stderr: "" };
      },
      fetchImpl: orchestrator.fetch,
    });
    expect(r.exitCode).toBe(0);
  });

  // ---- Managed path with the shared client seam: assertions on selection, ownership and failures ----

  for (const agent of ["claude", "codex"] as const) {
    it(`${agent}: tags the planning stage; the snapshot wins over legacy model sources; the prompt keeps PLANNING.md and context`, async () => {
      configure(agent);
      writeFileSync(join(ws, "PLANNING.md"), "---\nmodel: md-model\n---\nPlan ${ISSUE_IDENTIFIER} ${PARENT}/${SIBLINGS}/${DEPENDENCIES}");
      const client = fakeClient();
      const codex = fakeCodex(true);
      const { impl, argv, prompts } = fakeSpawn({ plan: true });
      const r = await runPlanning({
        workspaceDir: ws,
        executor: legacy,
        spawnImpl: impl,
        configured: { modelAuthClient: client, createCodex: codex.createCodex },
        fetchImpl: orchestrator.fetch,
      });
      expect(r.exitCode).toBe(0);
      expect(legacy).not.toHaveBeenCalled();
      if (agent === "codex") {
        expect(argv).toEqual([]);
        expect(codex.created).toEqual(["p-plan"]);
        expect(codex.calls).toHaveLength(1);
        expect(codex.calls[0].callKind).toBe("plan");
        expect(codex.calls[0]).toMatchObject({ agentStage: "planning", stage: "plan", model: "gpt-plan", invocationTimeoutMs: 4321 });
        expect(codex.calls[0].prompt).toBe(`Plan ENG-9 PARENT-CTX/SIB-CTX/DEP-CTX\n\n${PLANNING_OUTPUT_RULE}\n\n${PLANNING_READING_RULE}\n\n${PLANNING_DESIGN_RULE}\n\n${PLANNING_KG_QUERIES_RULE}`);
        expect(codex.calls[0].prompt.split(PLANNING_READING_RULE)).toHaveLength(2);
        expect(codex.calls[0].prompt.split(PLANNING_DESIGN_RULE)).toHaveLength(2);
        expect(codex.calls[0].prompt.split(PLANNING_KG_QUERIES_RULE)).toHaveLength(2);
      } else {
        expect(codex.created).toEqual([]);
        expect(argv).toHaveLength(1);
        expect(argv[0][argv[0].indexOf("--model") + 1]).toBe("claude-plan");
        expect(prompts.join("")).toContain("Plan ENG-9 PARENT-CTX/SIB-CTX/DEP-CTX");
        // Both A/B rows receive the same fixed rule, exactly once.
        expect(prompts.join("").split(PLANNING_READING_RULE)).toHaveLength(2);
        expect(prompts.join("").split(PLANNING_DESIGN_RULE)).toHaveLength(2);
        expect(prompts.join("").split(PLANNING_KG_QUERIES_RULE)).toHaveLength(2);
        expect(client.invoke).toHaveBeenCalledTimes(1);
        expect(client.invoke.mock.calls[0][0]).toBe("p-plan");
        expect(client.checkout.mock.calls.map((c) => c[0].profileId)).toEqual(["p-plan"]);
        expect(client.finish).toHaveBeenCalledWith("p-plan", "completed");
        expect(existsSync(policyDirOf(argv[0]))).toBe(false);
      }
      // The managed run owns the lifecycle and disposes the client; only the one frozen profile is ever checked out
      // (the native Codex driver checks out through its own executor, which the fake replaces).
      expect(client.dispose).toHaveBeenCalledTimes(1);
      expect(posted[0].outcome).toBe("success");
    });
  }

  it("fails when the executor succeeds but no readable Markdown plan exists, and finishes as failed", async () => {
    configure("claude");
    const client = fakeClient();
    const { impl } = fakeSpawn({ plan: false });
    const r = await runPlanning({ workspaceDir: ws, spawnImpl: impl, configured: { modelAuthClient: client }, fetchImpl: orchestrator.fetch });
    expect(r.exitCode).toBe(1);
    expect(posted[0].outcome).toBe("failure");
    expect(posted[0].failureReason).toContain("no readable Markdown plan");
    expect(client.finish).toHaveBeenCalledWith("p-plan", "failed");
  });

  it("claude: policy dir is removed when the child fails or spawn throws", async () => {
    for (const mode of [{ exitCode: 1 }, { throwOnSpawn: true }] as FakeSpawnOpts[]) {
      configure("claude");
      posted.length = 0;
      const { impl, argv } = fakeSpawn(mode);
      const client = fakeClient();
      const r = await runPlanning({ workspaceDir: ws, spawnImpl: impl, configured: { modelAuthClient: client }, fetchImpl: orchestrator.fetch });
      expect(r.exitCode).toBe(1);
      expect(posted[0].outcome).toBe("failure");
      expect(client.invoke).toHaveBeenCalledTimes(1);
      if (argv[0]) expect(existsSync(policyDirOf(argv[0]))).toBe(false);
      expect(posted[0].failureReason).toMatch(/^Configured planning failed \([A-Za-z0-9_.-]+\)$/);
      expect(JSON.stringify(posted)).not.toContain("spawn boom");
    }
  });

  it("reports an auth failure by bounded category, once, with no secret text and no account switch", async () => {
    configure("claude");
    const client = fakeClient();
    client.invoke.mockRejectedValue(Object.assign(new Error("boom sk-synthetic-secret-000000"), { category: "auth_rejected" }));
    const { impl, argv } = fakeSpawn({ plan: true });
    const r = await runPlanning({ workspaceDir: ws, executor: legacy, spawnImpl: impl, configured: { modelAuthClient: client }, fetchImpl: orchestrator.fetch });
    expect(r.exitCode).toBe(1);
    expect(client.invoke).toHaveBeenCalledTimes(1);
    expect(client.checkout).toHaveBeenCalledTimes(1);
    expect(argv).toEqual([]);
    expect(legacy).not.toHaveBeenCalled();
    expect(posted[0].failureReason).toBe("Configured planning failed (auth_rejected)");
    expect(JSON.stringify(posted)).not.toContain("sk-synthetic");
  });

  it("codex: timeout and auth results report bounded categories, once", async () => {
    for (const [result, expected] of [
      [{ stdout: "x", exitCode: 1, tokensUsed: 0, failure: { code: "invocation_timeout" } }, "invocation_timeout"],
      [{ stdout: "x", exitCode: 1, tokensUsed: 0, failure: { code: "auth_rejected" } }, "auth_rejected"],
      [{ stdout: "secret-ish", exitCode: 1, tokensUsed: 0 }, "exit_1"],
    ] as Array<[LLMResult, string]>) {
      configure("codex");
      posted.length = 0;
      const codex = fakeCodex(false, result);
      const r = await runPlanning({ workspaceDir: ws, executor: legacy, configured: { modelAuthClient: fakeClient(), createCodex: codex.createCodex }, fetchImpl: orchestrator.fetch });
      expect(r.exitCode).toBe(1);
      expect(codex.created).toEqual(["p-plan"]);
      expect(codex.calls).toHaveLength(1);
      expect(posted[0].failureReason).toBe(`Configured planning failed (${expected})`);
      expect(legacy).not.toHaveBeenCalled();
    }
  });

  it.each([
    { thrown: true, diagnostic: "refused.content_encoding", expected: "CODEX_RECOVERY_REQUIRED.child_not_terminated; settings.refused.content_encoding" },
    { thrown: false, diagnostic: "upstream.400", expected: "provider_error; settings.upstream.400" },
    { thrown: true, diagnostic: "secret header: value", expected: "CODEX_RECOVERY_REQUIRED.child_not_terminated" },
    { thrown: false, diagnostic: "body={secret}", expected: "provider_error" },
  ])("reports safe settings diagnostics (thrown=$thrown, diagnostic=$diagnostic)", async ({ thrown, diagnostic, expected }) => {
    configure("codex");
    const result = thrown
      ? Object.assign(new CodexRecoveryRequiredError("child_not_terminated"), { settingsProblem: diagnostic })
      : { stdout: "", exitCode: 1, tokensUsed: 0, settingsProblem: diagnostic, failure: { code: "provider_error" } } as LLMResult;
    const codex = fakeCodex(false, result);
    await runPlanning({ workspaceDir: ws, configured: { modelAuthClient: fakeClient(), createCodex: codex.createCodex }, fetchImpl: orchestrator.fetch });
    expect(posted[0].failureReason).toBe(`Configured planning failed (${expected})`);
  });

  it("sanitizes a recovery reason independently of the settings diagnostic", async () => {
    configure("codex");
    const error = Object.assign(new CodexRecoveryRequiredError("child_not_terminated"), {
      reason: "header: secret", settingsProblem: "upstream.429",
    });
    const codex = fakeCodex(false, error);
    await runPlanning({ workspaceDir: ws, configured: { modelAuthClient: fakeClient(), createCodex: codex.createCodex }, fetchImpl: orchestrator.fetch });
    expect(posted[0].failureReason).toBe("Configured planning failed (CODEX_RECOVERY_REQUIRED; settings.upstream.429)");
  });

  it("a possibly-live child holds the auth lifecycle instead of finishing it", async () => {
    configure("codex");
    const client = fakeClient();
    const codex = fakeCodex(false, new AgentRecoveryRequiredError("child_possibly_live", "p-plan"));
    const r = await runPlanning({ workspaceDir: ws, configured: { modelAuthClient: client, createCodex: codex.createCodex }, fetchImpl: orchestrator.fetch });
    expect(r.exitCode).toBe(1);
    expect(client.finish).not.toHaveBeenCalled();
    expect(client.dispose).not.toHaveBeenCalled();
  });

  it("an untrusted-repository or invalid-bootstrap configured run does no model work", async () => {
    configure("codex");
    vi.stubEnv("AI_IMPLEMENT_MODEL_AUTH_DISPATCH_ID", "other-dispatch");
    const client = fakeClient();
    const codex = fakeCodex(true);
    const r = await runPlanning({ workspaceDir: ws, executor: legacy, configured: { modelAuthClient: client, createCodex: codex.createCodex, now: () => NOW }, fetchImpl: orchestrator.fetch });
    expect(r.exitCode).toBe(1);
    expect(posted[0].failureReason).toBe("Configured planning failed (bootstrap_invalid)");
    expect(codex.created).toEqual([]);
    expect(client.checkout).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  // ---- Local entrypoint ----

  const localBase = () => ({ workspaceDir: ws, issueIdentifier: "L-1", issueTitle: "T", issueDescription: "D", executor: legacy });
  const apiPort = () => ({
    load: vi.fn(async ({ profileId, authMode }: { profileId: string; authMode: string }) => ({ kind: "api-key" as const, apiKey: S_API, profileId, authMode })),
  });

  it("runPlanningLocally with a caller-supplied client: same path, caller keeps the lifecycle", async () => {
    const client = fakeClient();
    const codex = fakeCodex(true);
    const r = await runPlanningLocally({
      ...localBase(),
      model: "opts-model",
      agentConfig: snapshotFor("codex"),
      configured: { localCredentialPort: apiPort() as never, modelAuthClient: client, createCodex: codex.createCodex },
    });
    expect(r.diagnostics).toBe("");
    expect(r).toMatchObject({ exitCode: 0, planFound: true });
    expect(legacy).not.toHaveBeenCalled();
    expect(codex.calls[0]).toMatchObject({ agentStage: "planning", callKind: "plan", model: "gpt-plan", invocationTimeoutMs: 4321 });
    expect(client.finish).not.toHaveBeenCalled();
    expect(client.dispose).not.toHaveBeenCalled();
  });

  it("runPlanningLocally with a protected credential port: Claude runs guarded, the port is read once, and the owned client is finished", async () => {
    const port = apiPort();
    const { impl, argv } = fakeSpawn({ plan: true });
    const r = await runPlanningLocally({
      ...localBase(),
      agentConfig: snapshotFor("claude"),
      spawnImpl: impl,
      configured: { localCredentialPort: port as never, modelAuthRoot: authRoot },
    });
    expect(r.diagnostics).toBe("");
    expect(r).toMatchObject({ exitCode: 0, planFound: true });
    expect(port.load).toHaveBeenCalledTimes(1);
    expect(port.load.mock.calls[0][0].profileId).toBe("p-plan");
    expect(argv).toHaveLength(1);
    expect(argv[0]).toContain("--setting-sources");
    expect(argv[0][argv[0].indexOf("--model") + 1]).toBe("claude-plan");
    expect(existsSync(policyDirOf(argv[0]))).toBe(false);
    expect(JSON.stringify(r)).not.toContain(S_API);
  });

  it("runPlanningLocally: a snapshot with no credential source fails closed, never legacy", async () => {
    const { impl, argv } = fakeSpawn({ plan: true });
    const r = await runPlanningLocally({ ...localBase(), agentConfig: snapshotFor("claude"), spawnImpl: impl });
    expect(r.exitCode).toBe(1);
    expect(r.diagnostics).toBe("Configured planning failed (bootstrap_missing)");
    expect(legacy).not.toHaveBeenCalled();
    expect(argv).toEqual([]);
  });

  it("runPlanningLocally rejects a structurally forged borrowed configured run even without a snapshot option", async () => {
    const forged = {
      snapshot: snapshotFor("claude"),
      provider: "anthropic",
      createExecutor: vi.fn(),
      finish: vi.fn(),
    };
    const r = await runPlanningLocally({
      ...localBase(),
      prebuiltConfiguredRun: forged as never,
    });
    expect(r).toMatchObject({ exitCode: 1, planFound: false, diagnostics: "Configured planning failed (bootstrap_invalid)" });
    expect(legacy).not.toHaveBeenCalled();
  });

  it("runPlanningLocally: a malformed snapshot fails closed with invalid-snapshot diagnostics", async () => {
    const r = await runPlanningLocally({
      ...localBase(),
      agentConfig: { version: 1, snapshotId: "x" } as never,
      configured: { modelAuthClient: fakeClient(), localCredentialPort: apiPort() as never },
    });
    expect(r).toMatchObject({ exitCode: 1, planFound: false, diagnostics: "Configured planning failed (snapshot_incomplete)" });
    expect(legacy).not.toHaveBeenCalled();
  });
});

describe("planning skills install", () => {
  let ws: string;
  const order: string[] = [];
  beforeEach(() => {
    ws = testDir("plan-skills");
    order.length = 0;
    vi.mocked(installSkills).mockClear();
    vi.mocked(installSkills).mockImplementation(() => {
      order.push("install");
      return { skillsInstalled: 0, skillsRepoRef: null };
    });
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", undefined);
    setEnv();
    vi.stubEnv("GITHUB_TOKEN", "synthetic-gh-token");
  });
  const executor = () => {
    order.push("executor");
    mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
    writeFileSync(join(ws, "ai-output", "comments", "01-plan.md"), "# Plan");
    return { status: 0, stdout: "", stderr: "" };
  };

  it("runPlanning installs Claude skills from the envelope before the legacy executor", async () => {
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", encodeRunConfig({
      v: 1,
      issue: { id: "e", identifier: "AII-9", title: "T", description: "D" },
      skillsRepo: "org/skills",
    }));
    await runPlanning({ workspaceDir: ws, executor });
    expect(order).toEqual(["install", "executor"]);
    expect(installSkills).toHaveBeenCalledWith({
      skillsRepoUrl: "org/skills",
      githubToken: "synthetic-gh-token",
      agents: ["claude"],
    });
  });

  it("runPlanning skips the install when no skillsRepo is configured", async () => {
    await runPlanning({ workspaceDir: ws, executor });
    expect(installSkills).not.toHaveBeenCalled();
  });

  it("runPlanningLocally installs before the legacy executor and is skipped without skillsRepo", async () => {
    const base = { workspaceDir: ws, issueIdentifier: "L-1", issueTitle: "T", issueDescription: "D", executor };
    await runPlanningLocally({ ...base, skillsRepo: "org/skills" });
    expect(order).toEqual(["install", "executor"]);
    vi.mocked(installSkills).mockClear();
    await runPlanningLocally(base);
    expect(installSkills).not.toHaveBeenCalled();
  });

  it("planning proceeds when the install reports zero skills", async () => {
    const result = await runPlanningLocally({
      workspaceDir: ws, issueIdentifier: "L-1", issueTitle: "T", issueDescription: "D", executor, skillsRepo: "org/skills",
    });
    expect(result.exitCode).toBe(0);
  });
});

describe("planning reference repositories", () => {
  let ws: string;
  const order: string[] = [];
  const prompts: string[] = [];
  const referenceRepos: ReferenceRepo[] = [{ repo: "https://github.com/acme/orchestrator", path: "orchestrator-source", ref: "v2.0.1" }];
  const arrived: ReferenceRepoResult = { ...referenceRepos[0], arrived: true };
  const missed: ReferenceRepoResult = { repo: "https://github.com/acme/private", path: "private-source", arrived: false, cause: "no-auth" };
  const envelope = (extra: Partial<RunConfigV1> = {}) => encodeRunConfig({
    v: 1,
    issue: { id: "e", identifier: "AII-9", title: "T", description: "D" },
    runnerPhase: "planning",
    runnerCallbackUrl: "http://orch",
    ...extra,
  });
  const executor = (prompt: string) => {
    order.push("executor");
    prompts.push(prompt);
    mkdirSync(join(ws, "ai-output", "comments"), { recursive: true });
    writeFileSync(join(ws, "ai-output", "comments", "01-plan.md"), "# Plan");
    return { status: 0, stdout: "", stderr: "" };
  };
  const failingExecutor = (prompt: string) => {
    prompts.push(prompt);
    return { status: 1, stdout: "", stderr: "boom" };
  };
  beforeEach(() => {
    ws = testDir("plan-refs");
    order.length = 0;
    prompts.length = 0;
    vi.mocked(cloneReferenceRepos).mockReset();
    vi.mocked(cloneReferenceRepos).mockImplementation(async () => {
      order.push("clone");
      return { results: [arrived] };
    });
    setEnv();
    vi.stubEnv("RUN_TOKEN", "tok");
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([false, true])("appends lessons after reference repositories (PLANNING.md: %s)", async (custom) => {
    if (custom) writeFileSync(join(ws, "PLANNING.md"), "Plan ${ISSUE_IDENTIFIER}");
    const fetchImpl = fakeFetch({ "POST /runner/result": resultAccepted }).fetch;
    for (const pastLessons of [undefined, "", "  ", "<past_lessons>lesson</past_lessons>"]) {
      vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", envelope({ referenceRepos, planningContext: { pastLessons } }));
      await runPlanning({ workspaceDir: ws, executor, fetchImpl });
    }
    expect(prompts[1]).toBe(prompts[0]);
    expect(prompts[2]).toBe(prompts[0]);
    expect(prompts[3]).toBe(prompts[0] + "\n\n<past_lessons>lesson</past_lessons>");
    expect(prompts[0]).toContain("## Reference Repositories");
  });

  it("runPlanning clones the envelope's repositories before the executor, and appends planning's section to the prompt", async () => {
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", envelope({ referenceRepos }));
    const orchestrator = fakeFetch({ "POST /runner/result": resultAccepted });
    await runPlanning({ workspaceDir: ws, executor, fetchImpl: orchestrator.fetch });
    expect(order).toEqual(["clone", "executor"]);
    expect(cloneReferenceRepos).toHaveBeenCalledWith({ referenceRepos, callbackUrl: "http://orch", workspaceDir: ws, fetchImpl: orchestrator.fetch });
    expect(prompts[0]).toContain("## Reference Repositories");
    expect(prompts[0]).toContain("say in the plan which claims the checkout confirms and which it contradicts");
  });

  it("appends the section after a PLANNING.md body, which replaces the built-in prompt", async () => {
    writeFileSync(join(ws, "PLANNING.md"), "---\nmodel: m\n---\nPlan ${ISSUE_IDENTIFIER}");
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", envelope({ referenceRepos }));
    await runPlanning({ workspaceDir: ws, executor, fetchImpl: fakeFetch({ "POST /runner/result": resultAccepted }).fetch });
    expect(prompts[0].startsWith(`Plan AII-9\n\n${PLANNING_OUTPUT_RULE}\n\n${PLANNING_READING_RULE}\n\n${PLANNING_DESIGN_RULE}\n\n${PLANNING_KG_QUERIES_RULE}\n\n## Reference Repositories\n`)).toBe(true);
  });

  it("places both fixed rules after the repo body and before the reference-repo and past-lesson sections", async () => {
    const body = "Post the plan with curl.";
    writeFileSync(join(ws, "PLANNING.md"), body);
    const lessons = "<past_lessons>lesson</past_lessons>";
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", envelope({ referenceRepos, planningContext: { pastLessons: lessons } }));
    await runPlanning({ workspaceDir: ws, executor, fetchImpl: fakeFetch({ "POST /runner/result": resultAccepted }).fetch });

    const prompt = prompts[0];
    const bodyAt = prompt.indexOf(body);
    const ruleAt = prompt.indexOf(PLANNING_OUTPUT_RULE);
    const readingAt = prompt.indexOf(PLANNING_READING_RULE);
    const refsAt = prompt.indexOf("## Reference Repositories");
    const lessonsAt = prompt.indexOf(lessons);
    expect(bodyAt).toBeGreaterThanOrEqual(0);
    expect(ruleAt).toBeGreaterThan(bodyAt);
    expect(readingAt).toBeGreaterThan(ruleAt);
    const designAt = prompt.indexOf(PLANNING_DESIGN_RULE);
    expect(designAt).toBeGreaterThan(readingAt);
    expect(refsAt).toBeGreaterThan(designAt);
    expect(lessonsAt).toBeGreaterThan(refsAt);
    expect(prompt.slice(bodyAt, ruleAt)).toBe(`${body}\n\n`);
    expect(prompt.slice(ruleAt, readingAt)).toBe(`${PLANNING_OUTPUT_RULE}\n\n`);
  });

  it.each([
    ["succeeds", executor, "success"],
    ["fails", failingExecutor, "failure"],
  ] as const)("reports each clone outcome in the result when planning %s, so a repository that did not arrive is commented on the ticket", async (_label, run, outcome) => {
    vi.mocked(cloneReferenceRepos).mockImplementation(async () => ({ results: [arrived, missed] }));
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", envelope({ referenceRepos }));
    const orchestrator = fakeFetch({ "POST /runner/result": resultAccepted });
    await runPlanning({ workspaceDir: ws, executor: run, fetchImpl: orchestrator.fetch });
    expect(JSON.parse(orchestrator.calls[0].body)).toMatchObject({ outcome, referenceRepoResults: [arrived, missed] });
  });

  it("plans without the section when the clone throws, and logs why", async () => {
    vi.mocked(cloneReferenceRepos).mockRejectedValue(new Error("disk full"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", envelope({ referenceRepos }));
    const orchestrator = fakeFetch({ "POST /runner/result": resultAccepted });
    const result = await runPlanning({ workspaceDir: ws, executor, fetchImpl: orchestrator.fetch });
    expect(result.exitCode).toBe(0);
    expect(prompts[0]).not.toContain("## Reference Repositories");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("planning proceeds without reference repositories: disk full"));
    expect(JSON.parse(orchestrator.calls[0].body)).toMatchObject({ outcome: "success" });
  });

  it("leaves the prompt as it was when the project has no reference repositories, or the clone skipped them all", async () => {
    const orchestrator = fakeFetch({ "POST /runner/result": resultAccepted });
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", envelope());
    await runPlanning({ workspaceDir: ws, executor, fetchImpl: orchestrator.fetch });
    expect(cloneReferenceRepos).not.toHaveBeenCalled();
    // A run with no progress token or callback URL: the clone skips every entry and returns no results.
    vi.mocked(cloneReferenceRepos).mockImplementation(async () => ({ results: [] }));
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", envelope({ referenceRepos }));
    await runPlanning({ workspaceDir: ws, executor, fetchImpl: orchestrator.fetch });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe(prompts[0]);
    expect(prompts[0]).not.toContain("## Reference Repositories");
    expect("referenceRepoResults" in JSON.parse(orchestrator.calls[1].body)).toBe(false);
  });

  it("runPlanningLocally clones the given repositories before the executor and appends the section, and clones nothing without them", async () => {
    const base = { workspaceDir: ws, issueIdentifier: "L-1", issueTitle: "T", issueDescription: "D", executor };
    await runPlanningLocally({ ...base, referenceRepos, callbackUrl: "http://orch" });
    expect(cloneReferenceRepos).toHaveBeenCalledWith({ referenceRepos, callbackUrl: "http://orch", workspaceDir: ws });
    expect(order).toEqual(["clone", "executor"]);
    expect(prompts[0]).toContain("say in the plan which claims the checkout confirms and which it contradicts");
    vi.mocked(cloneReferenceRepos).mockClear();
    await runPlanningLocally(base);
    expect(cloneReferenceRepos).not.toHaveBeenCalled();
    expect(prompts[1]).not.toContain("## Reference Repositories");
  });
});
