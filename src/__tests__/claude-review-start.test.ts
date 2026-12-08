import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildClaudeReviewRepairInput } from "../claude-review-start.js";
import { createClaudeReviewStart } from "../restate/claude-review-start.js";
import type { OpenPullRequest } from "../github.js";
const { mappings, policy } = vi.hoisted(() => ({ mappings: vi.fn(), policy: vi.fn() }));
vi.mock("../config.js", () => ({ getMappings: mappings }));
vi.mock("../deploy-policy.js", () => ({ getDeployPolicy: policy }));
const target = { owner: "trusted", repo: "repo", branch: "testing", runningCommit: null };
const pull: OpenPullRequest = { number: 1, headSha: "head", draft: false, author: "alice",
  url: "https://github.com/trusted/repo/pull/1", base: "main", head: "topic", title: "PR", createdAt: 0 };
beforeEach(() => { mappings.mockReturnValue({}); policy.mockReturnValue({}); });
afterEach(() => { vi.unstubAllEnvs(); });
describe("Claude review repair snapshot", () => {
  it.each([target, undefined])("skips BuildDown repair lists and logs with target %s", async selfDeploy => {
    vi.stubEnv("GITHUB_TOKEN_SOURCE", "builddown");
    mappings.mockReturnValue({ a: { owner: "a", repo: "repo" } });
    const logs = ["log", "warn", "error"].map(method => vi.spyOn(console, method as "log").mockImplementation(() => {}));
    const list = vi.fn().mockRejectedValue(new Error("must not list"));
    expect(await buildClaudeReviewRepairInput(selfDeploy, list)).toEqual({ repositories: [] });
    expect(list).not.toHaveBeenCalled();
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
  it("uses the target branch and excludes drafts", async () => {
    const list = vi.fn().mockResolvedValue([pull, { ...pull, number: 2, draft: true }]);
    expect(await buildClaudeReviewRepairInput(target, list)).toEqual({ repositories: [
      { repository: "trusted/repo", ref: "testing", pulls: [{ number: 1, headSha: "head" }] },
    ] });
    expect(list).toHaveBeenCalledExactlyOnceWith("trusted", "repo");
  });
  it("lists each mapped repository once with main", async () => {
    mappings.mockReturnValue({ a: { owner: "a", repo: "repo" }, b: { owner: "a", repo: "repo" }, c: { owner: "b", repo: "repo" } });
    const list = vi.fn().mockResolvedValue([]);
    expect(await buildClaudeReviewRepairInput(undefined, list)).toEqual({ repositories: [
      { repository: "a/repo", ref: "main", pulls: [] }, { repository: "b/repo", ref: "main", pulls: [] },
    ] });
    expect(list.mock.calls).toEqual([["a", "repo"], ["b", "repo"]]);
  });
  it("omits a failed repository and retains the other", async () => {
    mappings.mockReturnValue({ a: { owner: "a", repo: "repo" }, b: { owner: "b", repo: "repo" } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const list = vi.fn().mockRejectedValueOnce(new Error("failed")).mockResolvedValue([pull]);
    expect(await buildClaudeReviewRepairInput(undefined, list)).toEqual({ repositories: [
      { repository: "b/repo", ref: "main", pulls: [{ number: 1, headSha: "head" }] },
    ] });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("ClaudeReviewStart handler", () => {
  const eligible = { state: "open" as const, headSha: "head", draft: false, sameRepository: true };

  function handler() {
    const getInstallationToken = vi.fn(async () => "token");
    const getPullRequest = vi.fn(async () => eligible);
    const postWorkflowDispatch = vi.fn(async () => ({ success: true, status: 204 }));
    const service = createClaudeReviewStart({ appId: "app", privateKey: "key", getInstallationToken, getPullRequest, postWorkflowDispatch });
    // The implementation handlers live beside the descriptor at runtime; the public type omits them.
    const start = (service as unknown as { object: { start: (ctx: never, input: { ref: string; allowDraft: boolean }) => Promise<string> } }).object.start;
    return { start, getInstallationToken, getPullRequest, postWorkflowDispatch };
  }

  function context(key = "org/repo#42") {
    return {
      key,
      run: vi.fn(async (_name: string, fn: () => Promise<unknown>) => fn()),
      get: vi.fn(async () => null),
      set: vi.fn(),
      console: { info: vi.fn(), warn: vi.fn() },
    };
  }

  it("skips in BuildDown mode before token minting, PR reads, or dispatch", async () => {
    vi.stubEnv("GITHUB_TOKEN_SOURCE", "builddown");
    const h = handler();

    expect(await h.start(context() as never, { ref: "testing", allowDraft: false })).toBe("skipped");
    expect(h.getInstallationToken).not.toHaveBeenCalled();
    expect(h.getPullRequest).not.toHaveBeenCalled();
    expect(h.postWorkflowDispatch).not.toHaveBeenCalled();
  });

  it("keeps own-App dispatch behavior", async () => {
    const h = handler();
    const ctx = context();

    expect(await h.start(ctx as never, { ref: "testing", allowDraft: false })).toBe("started");
    expect(h.getInstallationToken).toHaveBeenCalledTimes(2);
    expect(h.getPullRequest).toHaveBeenCalledExactlyOnceWith("token", "org", "repo", 42);
    expect(h.postWorkflowDispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      token: "token", owner: "org", repo: "repo", workflowFile: "claude-review.yml", ref: "testing",
    }));
    expect(ctx.set).toHaveBeenCalledWith("head", "head");
  });
});
