import { describe, expect, it, vi } from "vitest";
import { encodeRunConfig, encodeTrustedRunConfig } from "../run-config.js";
import {
  resolveRunnerInputs,
  prepareConfiguredRun,
  runAutonomousLocally,
  ConfiguredRunError,
  hasConfiguredIntent,
  type ConfiguredRunOptions,
} from "../run-autonomous.js";
import { collectedInvocations, resetJobAccounting } from "../pipeline/job-accounting.js";
import { reviewStep } from "../pipeline/steps/review.js";
import { NoopStepReporter } from "../pipeline/reporter.js";
import { makeContext } from "./helpers/builders.js";
import { AgentStageError } from "../pipeline/stage-executor.js";
import type { LLMExecutor } from "../pipeline/types.js";
import { EXPECTED, NOW, SENTINEL_BEARER, envelopeEnv, fakeClient, makeGrant, makeSnapshot } from "./helpers/fixtures/configured-run.js";
import { makeExecutor } from "./helpers/builders.js";
import { DEFAULT_RETRY_POLICY } from "../pipeline/retry-backoff.js";
import { DEFAULT_REVIEWER_SELECTION } from "../config.js";
import { DEFAULT_MODEL_SETTINGS } from "../model-settings.js";

const BASE_ENV = {
  GITHUB_OWNER: "o",
  GITHUB_REPO: "r",
  GITHUB_TOKEN: "t",
};

describe("resolveRunnerInputs", () => {
  describe("(a) envelope wins over flat env", () => {
    it("prefers envelope over flat env", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "env", description: "d" },
          maxTurns: 7,
        }),
        ISSUE_ID: "flat",
        ISSUE_IDENTIFIER: "FLAT-1",
        ISSUE_TITLE: "flat",
        ISSUE_DESCRIPTION: "flat",
        AI_IMPLEMENT_MAX_TURNS: "99",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.issueIdentifier).toBe("AII-9");
      expect(inputs.maxTurns).toBe(7);
    });

    it("sets repoPromptFiles only when the envelope carries the exact value", () => {
      const base = { v: 1 as const, issue: { id: "e", identifier: "AII-9", title: "t", description: "d" } };
      const withIgnore = resolveRunnerInputs({
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({ ...base, repoPromptFiles: "ignore" }),
        ...BASE_ENV,
      } as NodeJS.ProcessEnv);
      expect(withIgnore.repoPromptFiles).toBe("ignore");

      const absent = resolveRunnerInputs({
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig(base),
        ...BASE_ENV,
      } as NodeJS.ProcessEnv);
      expect("repoPromptFiles" in absent).toBe(false);

      const invalid = resolveRunnerInputs({
        AI_IMPLEMENT_RUN_CONFIG: Buffer.from(JSON.stringify({ ...base, repoPromptFiles: "other" }), "utf-8").toString("base64"),
        ...BASE_ENV,
      } as NodeJS.ProcessEnv);
      expect("repoPromptFiles" in invalid).toBe(false);
    });

    it("maps all envelope fields correctly", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "eid", identifier: "AII-9", title: "etitle", description: "edesc" },
          prNumber: "55",
          maxTurns: 10,
          maxIterations: 2,
          branchPrefix: "pr",
          skillsRepo: "org/skills",
          runnerCallbackUrl: "https://orch.example/callback",
          commentInstruction: "do the thing",
          runnerPhase: "gap-analysis",
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.issueId).toBe("eid");
      expect(inputs.issueIdentifier).toBe("AII-9");
      expect(inputs.issueTitle).toBe("etitle");
      expect(inputs.issueDescription).toBe("edesc");
      expect(inputs.prNumber).toBe("55");
      expect(inputs.maxTurns).toBe(10);
      expect(inputs.maxIterations).toBe(2);
      expect(inputs.branchPrefix).toBe("pr");
      expect(inputs.skillsRepo).toBe("org/skills");
      expect(inputs.callbackUrl).toBe("https://orch.example/callback");
      expect(inputs.commentInstruction).toBe("do the thing");
      expect(inputs.runnerPhase).toBe("gap-analysis");
    });
  });

  describe("(b) flat-env fallback when envelope is absent", () => {
    it("maps all flat vars correctly", () => {
      const env = {
        ISSUE_ID: "issue-123",
        ISSUE_IDENTIFIER: "AII-1",
        ISSUE_TITLE: "My Issue",
        ISSUE_DESCRIPTION: "Some description",
        PR_NUMBER: "42",
        AI_IMPLEMENT_COMMENT_INSTRUCTION: "fix it",
        RUNNER_PHASE: "gap-analysis",
        RUNNER_CALLBACK_URL: "https://orch.example/runner",
        AI_IMPLEMENT_MAX_TURNS: "25",
        AI_IMPLEMENT_MAX_ITERATIONS: "2",
        AI_IMPLEMENT_BRANCH_PREFIX: "pr",
        AI_IMPLEMENT_SKILLS_REPO: "org/skills",
        AI_IMPLEMENT_PROFILES: "profile-a, profile-b",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.issueId).toBe("issue-123");
      expect(inputs.issueIdentifier).toBe("AII-1");
      expect(inputs.issueTitle).toBe("My Issue");
      expect(inputs.issueDescription).toBe("Some description");
      expect(inputs.prNumber).toBe("42");
      expect(inputs.commentInstruction).toBe("fix it");
      expect(inputs.runnerPhase).toBe("gap-analysis");
      expect(inputs.callbackUrl).toBe("https://orch.example/runner");
      expect(inputs.maxTurns).toBe(25);
      expect(inputs.maxIterations).toBe(2);
      expect(inputs.branchPrefix).toBe("pr");
      expect(inputs.skillsRepo).toBe("org/skills");
      expect(inputs.profiles).toEqual(["profile-a", "profile-b"]);
    });

    it("returns undefined maxTurns and warns on invalid AI_IMPLEMENT_MAX_TURNS", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        AI_IMPLEMENT_MAX_TURNS: "abc",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.maxTurns).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/AI_IMPLEMENT_MAX_TURNS/));
      warnSpy.mockRestore();
    });

    it("returns undefined branchPrefix and warns on invalid AI_IMPLEMENT_BRANCH_PREFIX", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        AI_IMPLEMENT_BRANCH_PREFIX: "bad..prefix",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.branchPrefix).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/AI_IMPLEMENT_BRANCH_PREFIX/));
      warnSpy.mockRestore();
    });

    it("splits AI_IMPLEMENT_PROFILES by comma, trims, and drops empties", () => {
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        AI_IMPLEMENT_PROFILES: "a,,b",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.profiles).toEqual(["a", "b"]);
    });

    it("returns empty profiles when AI_IMPLEMENT_PROFILES is absent", () => {
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.profiles).toEqual([]);
    });

    it("throws when GITHUB_TOKEN is missing", () => {
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        GITHUB_OWNER: "o", GITHUB_REPO: "r",
      };
      expect(() => resolveRunnerInputs(env as NodeJS.ProcessEnv)).toThrow(/GITHUB_TOKEN/);
    });
  });

  describe("(c) malformed envelope throws", () => {
    it("throws on malformed AI_IMPLEMENT_RUN_CONFIG", () => {
      expect(() =>
        resolveRunnerInputs({ AI_IMPLEMENT_RUN_CONFIG: "not-valid-base64-json", ...BASE_ENV } as NodeJS.ProcessEnv)
      ).toThrow(/run_config/i);
    });
  });

  describe("(d) platform vars always come from env", () => {
    it("reads platform vars from env when envelope is set", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "env", description: "d" },
        }),
        ...BASE_ENV,
        PROVIDER: "bedrock",
        CLAUDE_MODEL: "my-model",
        AI_IMPLEMENT_LOG_LEVEL: "stream",
        RUN_PROGRESS_TOKEN: "tok",
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.githubOwner).toBe("o");
      expect(inputs.githubRepo).toBe("r");
      expect(inputs.githubToken).toBe("t");
      expect(inputs.provider).toBe("bedrock");
      expect(inputs.claudeModel).toBe("my-model");
      expect(inputs.logLevel).toBe("stream");
      expect(inputs.progressToken).toBe("tok");
    });

    it("reads platform vars from env in flat-env mode", () => {
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        ...BASE_ENV,
        PROVIDER: "bedrock",
        CLAUDE_MODEL: "model-x",
        AI_IMPLEMENT_LOG_LEVEL: "stream",
        RUN_PROGRESS_TOKEN: "token-y",
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.githubOwner).toBe("o");
      expect(inputs.githubRepo).toBe("r");
      expect(inputs.githubToken).toBe("t");
      expect(inputs.provider).toBe("bedrock");
      expect(inputs.claudeModel).toBe("model-x");
      expect(inputs.logLevel).toBe("stream");
      expect(inputs.progressToken).toBe("token-y");
    });
  });

  describe("(e) envelope caps/branchPrefix are validated like flat env", () => {
    it("ignores a non-positive-integer maxTurns/maxIterations from the envelope and warns", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          maxTurns: 0,
          maxIterations: -3,
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.maxTurns).toBeUndefined();
      expect(inputs.maxIterations).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/run_config\.maxTurns/));
      warnSpy.mockRestore();
    });

    it("ignores an invalid branchPrefix from the envelope and warns", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          branchPrefix: "bad..prefix",
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.branchPrefix).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/branch prefix/));
      warnSpy.mockRestore();
    });

    it("accepts valid caps and branchPrefix from the envelope", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          maxTurns: 12,
          maxIterations: 3,
          branchPrefix: "pr",
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.maxTurns).toBe(12);
      expect(inputs.maxIterations).toBe(3);
      expect(inputs.branchPrefix).toBe("pr");
    });
  });

  describe("(f) sensitiveFiles threading", () => {
    it("(a) allow-list in envelope maps to sensitiveFiles.allow", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          sensitiveFiles: { allow: [".env", ".env.*"] },
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.sensitiveFiles).toEqual({ allow: [".env", ".env.*"] });
    });

    it("(a) add-patterns in envelope maps to sensitiveFiles.add", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          sensitiveFiles: { add: ["*.secret"] },
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.sensitiveFiles).toEqual({ add: ["*.secret"] });
    });

    it("(a) both lists in envelope map to sensitiveFiles", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          sensitiveFiles: { add: ["*.secret"], allow: [".env"] },
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.sensitiveFiles).toEqual({ add: ["*.secret"], allow: [".env"] });
    });

    it("(b) absent sensitiveFiles in envelope → undefined", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.sensitiveFiles).toBeUndefined();
    });

    it("(b) legacy-env mode always returns sensitiveFiles as undefined", () => {
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.sensitiveFiles).toBeUndefined();
    });
  });

  describe("(g) profiles preference", () => {
    it("prefers envelope profiles over AI_IMPLEMENT_PROFILES env var", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          profiles: ["backend"],
        }),
        AI_IMPLEMENT_PROFILES: "other,ignored",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.profiles).toEqual(["backend"]);
    });

    it("falls back to AI_IMPLEMENT_PROFILES when envelope omits profiles", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
        }),
        AI_IMPLEMENT_PROFILES: "backend,webapp",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.profiles).toEqual(["backend", "webapp"]);
    });

    it("returns empty array when envelope has empty profiles and no env var", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          profiles: [],
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.profiles).toEqual([]);
    });

    it("parses AI_IMPLEMENT_PROFILES in legacy-env mode", () => {
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        AI_IMPLEMENT_PROFILES: " backend , webapp , ",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.profiles).toEqual(["backend", "webapp"]);
    });
  });

  describe("(h) assigneeName preference", () => {
    it("prefers envelope assigneeName over AI_IMPLEMENT_ASSIGNEE_NAME env var", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          assigneeName: "Paz",
        }),
        AI_IMPLEMENT_ASSIGNEE_NAME: "Someone Else",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.assigneeName).toBe("Paz");
    });

    it("falls back to AI_IMPLEMENT_ASSIGNEE_NAME when envelope omits assigneeName", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
        }),
        AI_IMPLEMENT_ASSIGNEE_NAME: "Paz",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.assigneeName).toBe("Paz");
    });

    it("is undefined when neither envelope nor env var supply it", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.assigneeName).toBeUndefined();
    });

    it("parses AI_IMPLEMENT_ASSIGNEE_NAME in legacy-env mode", () => {
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        AI_IMPLEMENT_ASSIGNEE_NAME: " Paz ",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.assigneeName).toBe("Paz");
    });
  });

  describe("(i) retryPolicy", () => {
    it("uses the envelope's retryPolicy when present", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          retryPolicy: { ...DEFAULT_RETRY_POLICY, reviewMaxTurns: 60 },
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.retryPolicy).toEqual({ ...DEFAULT_RETRY_POLICY, reviewMaxTurns: 60 });
    });

    it("falls back to DEFAULT_RETRY_POLICY when the envelope omits it", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.retryPolicy).toEqual(DEFAULT_RETRY_POLICY);
    });

    it("falls back to DEFAULT_RETRY_POLICY in legacy-env mode", () => {
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.retryPolicy).toEqual(DEFAULT_RETRY_POLICY);
    });

    it("normalizes an unvalidated envelope retryPolicy — defaults an invalid field and drops an unknown one", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          retryPolicy: { reviewMaxTurns: "abc", junk: 1 } as never,
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.retryPolicy).toEqual(DEFAULT_RETRY_POLICY);
    });

    it("normalizes a partially valid envelope retryPolicy field-by-field rather than resetting the whole policy", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          retryPolicy: { ...DEFAULT_RETRY_POLICY, requestRetries: 999, stageRetries: 4 },
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.retryPolicy.requestRetries).toBe(DEFAULT_RETRY_POLICY.requestRetries);
      expect(inputs.retryPolicy.stageRetries).toBe(4);
    });
  });

  describe("(j2) reviewProcess and trustedReviewAuthors", () => {
    const issue = { id: "e", identifier: "AII-9", title: "t", description: "d" };

    it("carries both fields from the envelope", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue,
          reviewProcess: "claude-code-review",
          trustedReviewAuthors: ["x[bot]"],
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.reviewProcess).toBe("claude-code-review");
      expect(inputs.trustedReviewAuthors).toEqual(["x[bot]"]);
    });

    it("defaults when the envelope omits them", () => {
      const env = { AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({ v: 1, issue }), ...BASE_ENV };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.reviewProcess).toBe("ai-implement");
      expect(inputs.trustedReviewAuthors).toEqual([]);
    });

    it("falls back to the defaults in legacy-env mode", () => {
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.reviewProcess).toBe("ai-implement");
      expect(inputs.trustedReviewAuthors).toEqual([]);
    });
  });

  describe("(j) reviewers", () => {
    it("uses reviewers from the envelope when present", () => {
      const reviewers = [{ id: "gap-analysis", gates: false, maxTurns: 45 }];
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          reviewers,
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.reviewers).toEqual(reviewers);
    });

    it("falls back to DEFAULT_REVIEWER_SELECTION when the envelope omits reviewers", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.reviewers).toEqual(DEFAULT_REVIEWER_SELECTION);
    });

    it("falls back to DEFAULT_REVIEWER_SELECTION when decode drops malformed reviewers", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const raw = {
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          reviewers: [{ id: "gap-analysis", gates: "true" }],
        };
        const env = {
          AI_IMPLEMENT_RUN_CONFIG: Buffer.from(JSON.stringify(raw), "utf-8").toString("base64"),
          ...BASE_ENV,
        };
        const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
        expect(inputs.reviewers).toEqual(DEFAULT_REVIEWER_SELECTION);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("reviewers"));
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("falls back to DEFAULT_REVIEWER_SELECTION when reviewer maxTurns is malformed", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const raw = {
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          reviewers: [{ id: "gap-analysis", gates: true, maxTurns: 201 }],
        };
        const env = {
          AI_IMPLEMENT_RUN_CONFIG: Buffer.from(JSON.stringify(raw), "utf-8").toString("base64"),
          ...BASE_ENV,
        };
        const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
        expect(inputs.reviewers).toEqual(DEFAULT_REVIEWER_SELECTION);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("reviewers"));
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("falls back to DEFAULT_REVIEWER_SELECTION in legacy-env mode", () => {
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.reviewers).toEqual(DEFAULT_REVIEWER_SELECTION);
    });
  });

  describe("(k) reviewFix", () => {
    const validReviewFix = {
      version: 1 as const,
      attemptId: "attempt-1",
      installationId: 123,
      repository: "acme/widgets",
      prNumber: 42,
      deadlineAt: Date.parse("2026-01-01T00:00:00.000Z"),
    };

    it("mirrors the envelope's reviewFix when present", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          reviewFix: validReviewFix,
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.reviewFix).toEqual(validReviewFix);
    });

    it("is undefined when the envelope omits reviewFix", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
        }),
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.reviewFix).toBeUndefined();
    });

    it("is undefined in legacy-env mode (no env-var equivalent)", () => {
      const env = {
        ISSUE_ID: "i", ISSUE_IDENTIFIER: "AII-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d",
        ...BASE_ENV,
      };
      const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
      expect(inputs.reviewFix).toBeUndefined();
    });

    it("throws (fails closed) when the envelope's reviewFix is malformed, never falling back to Legacy", () => {
      const env = {
        AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({
          v: 1,
          issue: { id: "e", identifier: "AII-9", title: "t", description: "d" },
          reviewFix: { ...validReviewFix, installationId: -1 } as never,
        }),
        ...BASE_ENV,
      };
      expect(() => resolveRunnerInputs(env as NodeJS.ProcessEnv)).toThrow(/reviewFix/);
    });
  });
});

describe("resolveRunnerInputs agentConfig", () => {
  it("carries the snapshot and never the grant", () => {
    const snap = makeSnapshot();
    const env = { ...BASE_ENV, ...envelopeEnv(snap, makeGrant(snap)) };
    const inputs = resolveRunnerInputs(env as NodeJS.ProcessEnv);
    expect(inputs.agentConfig).toEqual(snap);
    expect(JSON.stringify(inputs)).not.toContain(SENTINEL_BEARER);
  });

  it("is undefined for envelope and flat-env legacy runs", () => {
    const legacy = { AI_IMPLEMENT_RUN_CONFIG: encodeRunConfig({ v: 1, issue: { id: "i", identifier: "A-1", title: "t", description: "d" } }), ...BASE_ENV };
    expect(resolveRunnerInputs(legacy as NodeJS.ProcessEnv).agentConfig).toBeUndefined();
    const flat = { ISSUE_ID: "1", ISSUE_IDENTIFIER: "A-1", ISSUE_TITLE: "t", ISSUE_DESCRIPTION: "d", ...BASE_ENV };
    expect(resolveRunnerInputs(flat as NodeJS.ProcessEnv).agentConfig).toBeUndefined();
  });
});

describe("hasConfiguredIntent", () => {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
  it("detects a snapshot or grant even when the envelope is otherwise malformed", () => {
    expect(hasConfiguredIntent(enc({ v: 1, agentConfig: { junk: true } }))).toBe(true);
    expect(hasConfiguredIntent(enc({ credentials: { modelAuthGrant: 1 } }))).toBe(true);
  });
  it("treats absent, unparseable and signal-free envelopes as legacy", () => {
    expect(hasConfiguredIntent(undefined)).toBe(false);
    expect(hasConfiguredIntent("%%%not-json")).toBe(false);
    expect(hasConfiguredIntent(enc({ v: 1, credentials: { version: 1, progressToken: "x" } }))).toBe(false);
  });
});

describe("prepareConfiguredRun", () => {
  const snap = makeSnapshot();
  const prepare = (env: Record<string, string>, options: ConfiguredRunOptions = {}, snapshot = snap) =>
    prepareConfiguredRun({ env: env as NodeJS.ProcessEnv, snapshot, workspaceDir: "/tmp/ws-x", options: { now: () => NOW, ...options } });
  const reason = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      expect(e).toBeInstanceOf(ConfiguredRunError);
      expect((e as Error).message).not.toContain(SENTINEL_BEARER);
      return (e as ConfiguredRunError).reason;
    }
    return "no-error";
  };

  it("is legacy without a snapshot, grant or injected source", async () => {
    await expect(prepareConfiguredRun({ env: {}, workspaceDir: "/tmp/ws-x" })).resolves.toBeUndefined();
  });

  it("rejects incomplete or invalid bootstrap before any client call", async () => {
    const client = fakeClient();
    const good = envelopeEnv(snap, makeGrant(snap));
    expect(await reason(prepare(envelopeEnv(snap, undefined), { modelAuthClient: client }))).toBe("bootstrap_missing");
    expect(await reason(prepareConfiguredRun({ env: envelopeEnv(undefined, makeGrant(snap)) as NodeJS.ProcessEnv, workspaceDir: "/tmp/ws-x", options: { modelAuthClient: client } }))).toBe("snapshot_incomplete");
    expect(await reason(prepare({ ...good, AI_IMPLEMENT_MODEL_AUTH_DISPATCH_ID: "" }, { modelAuthClient: client }))).toBe("bootstrap_context_missing");
    expect(await reason(prepare({ ...good, AI_IMPLEMENT_MODEL_AUTH_DISPATCH_ID: "other" }, { modelAuthClient: client }))).toBe("bootstrap_invalid");
    expect(await reason(prepare(envelopeEnv(snap, makeGrant(snap, { expiresAt: NOW })), { modelAuthClient: client }))).toBe("bootstrap_invalid");
    expect(await reason(prepare({ ...good, AI_IMPLEMENT_MODEL_AUTH_URL: "" }))).toBe("transport_unconfigured");
    expect(await reason(prepare(good, { localCredentialPort: { load: vi.fn() }, modelAuthClient: client }))).toBe("bootstrap_invalid");
    expect(client.checkout).not.toHaveBeenCalled();
    expect(client.invoke).not.toHaveBeenCalled();
  });

  it("rejects a grant that does not cover the snapshot's profiles", async () => {
    const bad = makeGrant(snap, { bindings: makeGrant(snap).bindings.map((b) => (b.stage === "review" ? { ...b, profileRevision: 9 } : b)) });
    expect(await reason(prepare(envelopeEnv(snap, bad), { modelAuthClient: fakeClient() }))).toBe("grant_bindings_mismatch");
    const missing = makeGrant(snap, { bindings: makeGrant(snap).bindings.filter((b) => b.stage !== "planning") });
    expect(await reason(prepare(envelopeEnv(snap, missing), { modelAuthClient: fakeClient() }))).toBe("grant_bindings_mismatch");
  });

  it("rejects a malformed snapshot", async () => {
    expect(await reason(prepare(envelopeEnv(snap, makeGrant(snap)), { modelAuthClient: fakeClient() }, { ...snap, version: 2 } as never))).toBe("snapshot_incomplete");
  });


  it("accepts a local synthetic provider only for selected Codex/OpenAI profiles", async () => {
    const local = { localCredentialPort: { load: vi.fn() } };
    await expect(prepareConfiguredRun({
      env: {},
      workspaceDir: "/tmp/ws-x",
      options: {
        agentConfig: snap,
        ...local,
        syntheticProvider: { version: 1, kind: "local-feedback-provider", port: 8080, profileIds: ["p-impl"] },
      },
    })).resolves.toBeTruthy();
  });

  it("rejects synthetic providers outside the local protected-port path", async () => {
    const synth = { version: 1 as const, kind: "local-feedback-provider" as const, port: 8080, profileIds: ["p-impl"] };
    const local = { localCredentialPort: { load: vi.fn() } };
    expect(await reason(prepareConfiguredRun({ env: {}, workspaceDir: "/tmp/ws-x", options: { agentConfig: snap, syntheticProvider: synth } }))).toBe("bootstrap_missing");
    expect(await reason(prepareConfiguredRun({ env: {}, workspaceDir: "/tmp/ws-x", options: { agentConfig: snap, ...local, modelAuthClient: fakeClient(), syntheticProvider: synth } }))).toBe("bootstrap_invalid");
    expect(await reason(prepare(envelopeEnv(snap, makeGrant(snap)), { syntheticProvider: synth }))).toBe("bootstrap_invalid");
  });

  it("rejects invalid synthetic provider ports and profile selections", async () => {
    const local = { localCredentialPort: { load: vi.fn() } };
    const base = { agentConfig: snap, ...local };
    expect(await reason(prepareConfiguredRun({ env: {}, workspaceDir: "/tmp/ws-x", options: { ...base, syntheticProvider: { version: 1, kind: "local-feedback-provider", port: 0, profileIds: ["p-impl"] } } }))).toBe("bootstrap_invalid");
    expect(await reason(prepareConfiguredRun({ env: {}, workspaceDir: "/tmp/ws-x", options: { ...base, syntheticProvider: { version: 1, kind: "local-feedback-provider", port: 65536, profileIds: ["p-impl"] } } }))).toBe("bootstrap_invalid");
    expect(await reason(prepareConfiguredRun({ env: {}, workspaceDir: "/tmp/ws-x", options: { ...base, syntheticProvider: { version: 1, kind: "local-feedback-provider", port: 8080, profileIds: [] } } }))).toBe("bootstrap_invalid");
    expect(await reason(prepareConfiguredRun({ env: {}, workspaceDir: "/tmp/ws-x", options: { ...base, syntheticProvider: { version: 1, kind: "local-feedback-provider", port: 8080, profileIds: ["p-rev"] } } }))).toBe("bootstrap_invalid");
    expect(await reason(prepareConfiguredRun({ env: {}, workspaceDir: "/tmp/ws-x", options: { ...base, syntheticProvider: { version: 1, kind: "local-feedback-provider", port: 8080, profileIds: ["p-impl", "p-impl"] } } }))).toBe("bootstrap_invalid");
  });

  it.each([true, undefined])("records call details only when the envelope enables them (callDetails=%s)", async (callDetails) => {
    resetJobAccounting();
    const env = {
      ...envelopeEnv(snap, makeGrant(snap)),
      AI_IMPLEMENT_RUN_CONFIG: encodeTrustedRunConfig({
        v: 1,
        issue: { id: "i1", identifier: "AII-1", title: "t", description: "d" },
        agentConfig: snap,
        credentials: { version: 1, modelAuthGrant: makeGrant(snap) },
        ...(callDetails ? { callDetails } : {}),
      }),
    };
    const run = (await prepare(env, { modelAuthClient: fakeClient() }))!;
    try {
      const legacy = makeExecutor({ telemetry: {
        outcome: "success", tokensIn: 10, tokensOut: 4, cacheReadTokens: 2, cacheCreationTokens: 1,
        numTurns: 3, durationMs: 12.6, costUsd: null,
        requestUsage: [[10, 2, 1, 4]],
      } });
      const executor = run.createExecutor({ workspaceDir: "/tmp/ws-x", legacy });
      await executor.invoke({ prompt: "p", model: "caller", agentStage: "review", callKind: "in-loop-review" });
      expect(collectedInvocations()).toHaveLength(1);
      const record = collectedInvocations()[0];
      if (callDetails) {
        expect(record.details).toEqual({ kind: "in-loop-review", turns: 3, durationMs: 13, requestUsage: [[10, 2, 1, 4]] });
      } else {
        expect(Object.keys(record).sort()).toEqual(["attempts", "attribution", "cacheCreationTokens", "cacheReadTokens"]);
      }
    } finally {
      await run.finish("completed");
      resetJobAccounting();
    }
  });

  it("checks out each profile once, on first use, and finishes then disposes it", async () => {
    const client = fakeClient();
    const run = (await prepare(envelopeEnv(snap, makeGrant(snap)), { modelAuthClient: client }))!;
    const legacy = makeExecutor();
    const ex = run.createExecutor({ workspaceDir: "/tmp/ws-x", legacy });
    expect(client.checkout).not.toHaveBeenCalled();
    await ex.invoke({ prompt: "p", model: "caller", agentStage: "review" });
    await ex.invoke({ prompt: "p", model: "caller", agentStage: "review" });
    expect(client.checkout).toHaveBeenCalledTimes(1);
    expect(client.checkout).toHaveBeenCalledWith({ profileId: "p-rev", authMode: "anthropic-api-key" });
    expect(client.invoke).toHaveBeenCalledTimes(2);
    expect(vi.mocked(legacy.invoke).mock.calls[0][0].model).toBe("claude-review");
    await expect(run.finish("completed")).resolves.toBe(true);
    await expect(run.finish("completed")).resolves.toBe(false);
    expect(client.finish).toHaveBeenCalledTimes(1);
    expect(client.finish).toHaveBeenCalledWith("p-rev", "completed");
    expect(client.dispose).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("uses envelope fallback models after capacity failure only when present (configured=%s)", async (configured) => {
    const env = {
      ...envelopeEnv(snap, makeGrant(snap)),
      AI_IMPLEMENT_RUN_CONFIG: encodeTrustedRunConfig({
        v: 1,
        issue: { id: "i1", identifier: "AII-1", title: "t", description: "d" },
        modelSettings: { "claude-review": { turnLimits: { review: 20 } }, "claude-review-fallback": { turnLimits: { review: 90 } } },
        agentConfig: snap,
        credentials: { version: 1, modelAuthGrant: makeGrant(snap) },
        ...(configured ? { modelFallbacks: { review: "claude-review-fallback" } } : {}),
      }),
    };
    const run = (await prepare(env, { modelAuthClient: fakeClient() }))!;
    const legacy = makeExecutor();
    vi.mocked(legacy.invoke).mockResolvedValueOnce({
      stdout: "capacity",
      exitCode: 1,
      tokensUsed: 0,
      failure: {
        category: "transient",
        code: "PROVIDER_OVERLOADED",
        stage: "review",
        attempt: 3,
        retryable: false,
        message: "capacity",
        evidence: { truncated: false },
      },
    });
    const ex = run.createExecutor({ workspaceDir: "/tmp/ws-x", legacy });
    const params = { prompt: "You have a maximum of 20 turns for this review.", maxTurns: run.turnLimit("review"), model: "caller", agentStage: "review" as const };
    const failed = await ex.invoke(params);
    expect(failed.attribution?.model).toBe("claude-review");
    expect(failed.failure?.code).toBe("PROVIDER_OVERLOADED");
    expect(failed.failure?.modelFallback).toEqual(configured
      ? { stage: "review", from: "claude-review", to: "claude-review-fallback" }
      : undefined);
    const next = await ex.invoke(params);
    const expectedModel = configured ? "claude-review-fallback" : "claude-review";
    expect(vi.mocked(legacy.invoke).mock.calls.map(([call]) => call.model)).toEqual(["claude-review", expectedModel]);
    expect(vi.mocked(legacy.invoke).mock.calls.map(([call]) => ({ maxTurns: call.maxTurns, prompt: call.prompt }))).toEqual([
      { maxTurns: 20, prompt: params.prompt }, { maxTurns: 20, prompt: params.prompt },
    ]);
    expect(next.attribution).toMatchObject({ model: expectedModel, profileId: "p-rev", agent: "claude", provider: "anthropic" });
    await run.finish("completed");
  });

  it("gives every separately built stage executor of one run the same OpenRouter session id, and another run a different one", async () => {
    const idsFor = async (): Promise<string[]> => {
      const seen: string[] = [];
      const codex: LLMExecutor = { invoke: vi.fn().mockResolvedValue({ stdout: "ok", exitCode: 0, tokensUsed: 0 }) };
      const run = (await prepare(envelopeEnv(snap, makeGrant(snap)), {
        modelAuthClient: fakeClient(),
        createCodex: (_profileId, sessionId) => {
          seen.push(sessionId);
          return codex;
        },
      }))!;
      // Two executors are built for one run, as local planning then implementation do.
      for (const legacy of [makeExecutor(), makeExecutor()]) {
        const ex = run.createExecutor({ workspaceDir: "/workspace", legacy });
        await ex.invoke({ prompt: "p", model: "m", agentStage: "implementation" }).catch(() => undefined);
      }
      return seen;
    };
    const [a, b] = await idsFor();
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.length).toBeLessThanOrEqual(256);
    expect(a).not.toMatch(/key|token|secret/i);
    const [c] = await idsFor();
    expect(c).not.toBe(a);
  });

  describe("modelSettings", () => {
    const KIMI = "moonshotai/kimi-k3.1-pro";
    const withReviewModel = (model: string) => ({
      ...snap,
      stages: { ...snap.stages, review: { ...snap.stages.review, model } },
    });
    const envelopeWith = (s: typeof snap, modelSettings?: Record<string, unknown>) => ({
      ...envelopeEnv(s, makeGrant(s)),
      AI_IMPLEMENT_RUN_CONFIG: encodeTrustedRunConfig({
        v: 1,
        issue: { id: "i1", identifier: "AII-1", title: "t", description: "d" },
        agentConfig: s,
        credentials: { version: 1, modelAuthGrant: makeGrant(s) },
        ...(modelSettings ? { modelSettings } : {}),
      } as Parameters<typeof encodeTrustedRunConfig>[0]),
    });
    /** The env the Claude double receives for one review invoke. */
    const claudeEnv = async (s: typeof snap, env: Record<string, string>, options: ConfiguredRunOptions = {}) => {
      const seen: Array<Record<string, string>> = [];
      const claude: LLMExecutor = {
        invoke: vi.fn(async (_p, o?: { env: Record<string, string> }) => {
          seen.push(o!.env);
          return { stdout: "", exitCode: 0, tokensUsed: 0 };
        }) as LLMExecutor["invoke"],
      };
      const run = (await prepare(env, { modelAuthClient: fakeClient(), ...options }, s))!;
      const ex = run.createExecutor({ workspaceDir: "/tmp/ws-x", legacy: claude });
      await ex.invoke({ prompt: "p", model: "caller", agentStage: "review" });
      return seen[0];
    };

    it("resolves each Claude stage's limit from its own model, with fix using implementation", async () => {
      const s = structuredClone(snap);
      s.stages.implementation = { ...s.stages.implementation, agent: "claude", provider: "anthropic" };
      s.profiles.implementation = { ...s.profiles.implementation, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" };
      const modelSettings = {
        [s.stages.planning.model]: { turnLimits: { planning: 40, fix: 99 } },
        [s.stages.implementation.model]: { turnLimits: { implementation: 70, fix: 30 } },
        [s.stages.review.model]: { turnLimits: { review: 20, implementation: 99 } },
      };
      const run = (await prepare(envelopeWith(s, modelSettings), { modelAuthClient: fakeClient() }, s))!;
      expect(["planning", "implementation", "review", "fix"].map(stage => run.turnLimit(stage as "planning" | "implementation" | "review" | "fix"))).toEqual([40, 70, 20, 30]);
    });

    it("ignores missing and inherited model settings and every Codex stage", async () => {
      for (const stage of ["planning", "implementation", "review"] as const) {
        const s = structuredClone(snap);
        const model = s.stages[stage].model;
        const entry = { turnLimits: { planning: 40, implementation: 70, review: 20, fix: 30 } };
        for (const modelSettings of [{}, Object.create({ [model]: entry })]) {
          const run = (await prepare(envelopeWith(s), { modelAuthClient: fakeClient(), modelSettings }, s))!;
          expect(run.turnLimit(stage)).toBeUndefined();
        }
        s.stages[stage] = { ...s.stages[stage], agent: "codex", provider: "openai" };
        s.profiles[stage] = { ...s.profiles[stage], agent: "codex", provider: "openai", authMode: "openai-api-key" };
        const run = (await prepare(envelopeWith(s), { modelAuthClient: fakeClient(), modelSettings: { [model]: entry } }, s))!;
        expect(run.turnLimit(stage)).toBeUndefined();
        const codex = makeExecutor();
        const executable = (await prepare(envelopeWith(s), { modelAuthClient: fakeClient(), modelSettings: { [model]: entry }, createCodex: () => codex }, s))!;
        const executor = executable.createExecutor({ workspaceDir: "/tmp/ws-x", legacy: makeExecutor() });
        await executor.invoke({ prompt: "p", model, agentStage: stage, maxTurns: 50 });
        expect(vi.mocked(codex.invoke).mock.calls[0][0].maxTurns).toBeUndefined();
        if (stage === "review") {
          const ctx = makeContext({ retryPolicy: { ...DEFAULT_RETRY_POLICY } }, executor);
          await reviewStep.run(ctx, {}, new NoopStepReporter()).catch(() => undefined);
          expect(vi.mocked(codex.invoke).mock.calls[1][0]).toMatchObject({ prompt: expect.stringContaining("maximum of 30 turns") });
          expect(vi.mocked(codex.invoke).mock.calls[1][0].maxTurns).toBeUndefined();
        }
        if (stage === "implementation") expect(run.turnLimit("fix")).toBeUndefined();
      }
    });

    it("applies the envelope's map to the stage executor, replacing the defaults", async () => {
      const s = withReviewModel(KIMI);
      const env = await claudeEnv(s, envelopeWith(s, { [KIMI]: { contextTokens: 777_777 } }));
      expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("777777");
    });

    it("keeps a cleared envelope map empty instead of restoring default context sizes", async () => {
      for (const model of Object.keys(DEFAULT_MODEL_SETTINGS)) {
        const s = withReviewModel(model);
        const env = await claudeEnv(s, envelopeWith(s, {}));
        expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
      }
    });

    it("prefers an explicit modelSettings option over the envelope", async () => {
      const s = withReviewModel(KIMI);
      const env = await claudeEnv(
        s,
        envelopeWith(s, { [KIMI]: { contextTokens: 777_777 } }),
        { modelSettings: { [KIMI]: { contextTokens: 424_242 } } },
      );
      expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("424242");
    });

    it("uses DEFAULT_MODEL_SETTINGS without an envelope and with an envelope that omits modelSettings", async () => {
      const s = withReviewModel(KIMI);
      const expected = String(DEFAULT_MODEL_SETTINGS[KIMI].contextTokens);
      expect(expected).toBe("1000000");
      // No AI_IMPLEMENT_RUN_CONFIG: the local path.
      const local = await claudeEnv(s, {}, { agentConfig: s, localCredentialPort: { load: vi.fn() } });
      expect(local.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe(expected);
      // An envelope with no modelSettings field.
      const enveloped = await claudeEnv(s, envelopeWith(s));
      expect(enveloped.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe(expected);
    });
  });

  it("requires an explicit agentStage and never infers one", async () => {
    const run = (await prepare(envelopeEnv(snap, makeGrant(snap)), { modelAuthClient: fakeClient() }))!;
    const ex = run.createExecutor({ workspaceDir: "/tmp/ws-x", legacy: makeExecutor() });
    await expect(ex.invoke({ prompt: "p", model: "m", stage: "review" } as never)).rejects.toBeInstanceOf(AgentStageError);
  });

  it("retains state instead of finishing when a child may be live or a checkpoint is uncertain", async () => {
    for (const mark of [{ possiblyLive: true }, { category: "checkpoint_uncertain" }]) {
      const client = fakeClient();
      const run = (await prepare(envelopeEnv(snap, makeGrant(snap)), { modelAuthClient: client }))!;
      const legacy: LLMExecutor = { invoke: vi.fn().mockRejectedValue(Object.assign(new Error("x"), mark)) };
      const ex = run.createExecutor({ workspaceDir: "/tmp/ws-x", legacy });
      await expect(ex.invoke({ prompt: "p", model: "m", agentStage: "review" })).rejects.toBeTruthy();
      await expect(run.finish("failed")).resolves.toBe(false);
      expect(client.finish).not.toHaveBeenCalled();
      expect(client.dispose).not.toHaveBeenCalled();
    }
  });

  it("does not dispose while a profile is still invoking or uncertain", async () => {
    const client = fakeClient();
    const run = (await prepare(envelopeEnv(snap, makeGrant(snap)), { modelAuthClient: client }))!;
    const ex = run.createExecutor({ workspaceDir: "/tmp/ws-x", legacy: makeExecutor() });
    await ex.invoke({ prompt: "p", model: "m", agentStage: "review" });
    client.states.set("p-rev", "uncertain");
    await expect(run.finish("failed")).resolves.toBe(false);
    expect(client.finish).not.toHaveBeenCalled();
    expect(client.dispose).not.toHaveBeenCalled();
  });

  it("does not leak the bearer through the snapshot, provider label or executor", async () => {
    const run = (await prepare(envelopeEnv(snap, makeGrant(snap)), { modelAuthClient: fakeClient() }))!;
    expect(JSON.stringify({ s: run.snapshot, p: run.provider })).not.toContain(SENTINEL_BEARER);
    expect(run.provider).toBe("anthropic");
    expect(EXPECTED.dispatchId).toBe("disp-1");
  });

  it("rejects a structurally forged borrowed configured run before local work", async () => {
    const forged = {
      snapshot: snap,
      provider: "anthropic",
      createExecutor: vi.fn(),
      finish: vi.fn(),
    };
    await expect(runAutonomousLocally({
      workspaceDir: "/tmp/ws-x",
      issueIdentifier: "AII-1",
      issueTitle: "t",
      issueDescription: "d",
      prebuiltConfiguredRun: forged as never,
    })).rejects.toMatchObject({ reason: "bootstrap_invalid" });
  });
});
