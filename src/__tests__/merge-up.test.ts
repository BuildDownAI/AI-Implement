import { initDispatchBreakerTable, isParked } from "../dispatch-breaker.js";
import { findLinkByPr, deleteLinksForMapping } from "../pr-links.js";
import { getDb } from "../dedup.js";
import { describe, it, expect, vi, beforeEach, onTestFinished } from "vitest";
import { resetClosedVetoLogGuard, resetRollUpHandledMarkers, isRollUpHandled, hasHandledRollUp, markRollUpHandled, clearRollUpHandledMarkersByIdentifier, runMergeUps } from "../merge-up.js";
import type { RepoMapping } from "../config.js";
import type { FeatureNodeRollUp } from "../providers/types.js";
import { LinearProvider } from "../providers/linear.js";
import { JiraProvider } from "../providers/jira.js";
import { JiraClient } from "../providers/jira-client.js";
import { configureLinearAuth, clearLinearTokenCache, __resetLinearAuthForTest, __setLinearTokenForTest } from "../linear-app-auth.js";
import { makeMapping } from "./helpers/builders.js";
import { fakeFetch } from "./helpers/fake-fetch.js";
import { linearData, linearGraphql } from "./helpers/replies/linear.js";

vi.mock("../dedup.js", async () => {
  const Database = (await import("better-sqlite3")).default;
  const db = new Database(":memory:");
  return { getDb: () => db };
});
const reviewHeads = vi.hoisted(() => new Set<string>());
vi.mock("../comment-gapfill-queue.js", () => ({
  enqueueRollupReview: vi.fn((input) => {
    const key = JSON.stringify(input);
    if (reviewHeads.has(key)) return false;
    reviewHeads.add(key);
    return true;
  }),
}));
import { enqueueRollupReview } from "../comment-gapfill-queue.js";

vi.mock("../github-app-auth.js", () => ({
  getInstallationToken: vi.fn(async () => "tok"),
}));
vi.mock("../github.js", () => ({
  compareBranches: vi.fn(),
  getBranchSha: vi.fn(async () => null),
  findOpenPullRequest: vi.fn(async () => null),
  findPullRequestByBranches: vi.fn(async () => null),
  createPullRequest: vi.fn(async () => ({ number: 7, url: "https://gh/pr/7" })),
  mergeBranch: vi.fn(async () => "merged"),
  deleteBranch: vi.fn(async () => true),
  getPullRequestState: vi.fn(),
  defaultFetchSignal: () => new AbortController().signal,
}));

import { getPullRequestState, compareBranches, createPullRequest, mergeBranch, findOpenPullRequest, findPullRequestByBranches, getBranchSha, deleteBranch } from "../github.js";

const mapping = (overrides: Partial<RepoMapping> = {}) =>
  makeMapping({ owner: "jodwyer", repo: "alpacaWheel", defaultBranch: "testing", ...overrides });

const deps = (resolve: (k: string) => RepoMapping | null, finalizeMerged = vi.fn(async () => {})) => ({
  githubAppId: "1", githubAppPrivateKey: "k", resolveMapping: resolve, finalizeMerged,
});

const rollUp = (o: Partial<FeatureNodeRollUp> = {}): FeatureNodeRollUp => ({
  issueId: "issue-uuid-1", identifier: "OOL-107", scopeKey: "OOL", mode: "feature",
  parent: { identifier: "OOL-106", mode: "feature" }, childIdentifiers: [], ...o,
});

beforeEach(() => {
  initDispatchBreakerTable();
  getDb().exec("DELETE FROM dispatch_breaker");
  vi.clearAllMocks();
  reviewHeads.clear();
  resetRollUpHandledMarkers();
  deleteLinksForMapping("OOL");
  getDb().prepare("DELETE FROM settings WHERE key LIKE ?").run("roll-up-review:%");
  resetClosedVetoLogGuard();
  vi.mocked(findOpenPullRequest).mockResolvedValue(null);
  vi.mocked(findPullRequestByBranches).mockResolvedValue(null);
  vi.mocked(getBranchSha).mockResolvedValue(null);
  vi.mocked(createPullRequest).mockResolvedValue({ number: 7, url: "https://gh/pr/7" });
  vi.mocked(mergeBranch).mockResolvedValue("merged");
  vi.mocked(deleteBranch).mockResolvedValue(true);
});

describe("runMergeUps", () => {
  it("directly merges a child feature branch into its parent's branch (no PR)", async () => {
    vi.mocked(compareBranches).mockResolvedValue(2); // ahead → needs roll-up
    await runMergeUps([rollUp()], deps(() => mapping()));

    expect(vi.mocked(mergeBranch)).toHaveBeenCalledWith(
      "tok", "jodwyer", "alpacaWheel",
      "ai-implement/feature/ool-106", // base (into)
      "ai-implement/feature/ool-107", // head (from)
      expect.any(String),
    );
    // The roll-up commit message must NOT contain an issue identifier (Linear would link it).
    const commitMsg = vi.mocked(mergeBranch).mock.calls[0][5];
    expect(commitMsg).not.toMatch(/OOL-\d+/i);
    expect(enqueueRollupReview).not.toHaveBeenCalled();
    // Internal roll-up never opens a PR and never calls top-of-tree helpers.
    expect(vi.mocked(createPullRequest)).not.toHaveBeenCalled();
    expect(vi.mocked(findPullRequestByBranches)).not.toHaveBeenCalled();
    expect(vi.mocked(deleteBranch)).not.toHaveBeenCalled();
  });

  it("skips when the branch is already merged (0 commits ahead)", async () => {
    vi.mocked(compareBranches).mockResolvedValue(0);
    await runMergeUps([rollUp()], deps(() => mapping()));
    expect(vi.mocked(mergeBranch)).not.toHaveBeenCalled();
    expect(vi.mocked(createPullRequest)).not.toHaveBeenCalled();
  });

  it("skips when the branch is missing (compare returns null)", async () => {
    vi.mocked(compareBranches).mockResolvedValue(null);
    await runMergeUps([rollUp()], deps(() => mapping()));
    expect(vi.mocked(mergeBranch)).not.toHaveBeenCalled();
  });

  // AII-2570: a nested parent whose work reached its own parent's branch must carry the
  // marker the fleet report reads, so it is counted as merged and left out of Runaways.
  it("marks a nested roll-up handled after a direct merge", async () => {
    vi.mocked(compareBranches).mockResolvedValue(2);
    await runMergeUps([rollUp()], deps(() => mapping()));
    expect(isRollUpHandled("jodwyer", "alpacaWheel", "ai-implement/feature/ool-107")).toBe(true);
  });

  it("marks a nested roll-up handled when the branch is already fully merged (0 ahead)", async () => {
    vi.mocked(compareBranches).mockResolvedValue(0);
    await runMergeUps([rollUp()], deps(() => mapping()));
    expect(isRollUpHandled("jodwyer", "alpacaWheel", "ai-implement/feature/ool-107")).toBe(true);
  });

  it("marks a nested roll-up handled when the merge is a noop", async () => {
    vi.mocked(compareBranches).mockResolvedValue(1);
    vi.mocked(mergeBranch).mockResolvedValue("noop");
    await runMergeUps([rollUp()], deps(() => mapping()));
    expect(isRollUpHandled("jodwyer", "alpacaWheel", "ai-implement/feature/ool-107")).toBe(true);
  });

  it("does not mark a nested roll-up handled when the branch is missing", async () => {
    vi.mocked(compareBranches).mockResolvedValue(null);
    await runMergeUps([rollUp()], deps(() => mapping()));
    expect(isRollUpHandled("jodwyer", "alpacaWheel", "ai-implement/feature/ool-107")).toBe(false);
  });

  it("does not mark a nested roll-up handled when the merge conflicts", async () => {
    vi.mocked(compareBranches).mockResolvedValue(1);
    vi.mocked(mergeBranch).mockResolvedValue("conflict");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await runMergeUps([rollUp()], deps(() => mapping()));
    expect(isRollUpHandled("jodwyer", "alpacaWheel", "ai-implement/feature/ool-107")).toBe(false);
  });

  it("still merges a nested branch that has a marker and gains new commits", async () => {
    markRollUpHandled("jodwyer", "alpacaWheel", "ai-implement/feature/ool-107");
    vi.mocked(compareBranches).mockResolvedValue(1);
    await runMergeUps([rollUp()], deps(() => mapping()));
    expect(vi.mocked(mergeBranch)).toHaveBeenCalledTimes(1);
  });

  it("opens a human PR (no direct merge) for the top-level feature→base roll-up", async () => {
    vi.mocked(findPullRequestByBranches).mockResolvedValue(null);
    vi.mocked(compareBranches).mockResolvedValue(3);
    vi.mocked(getBranchSha).mockResolvedValue("new-head");
    await runMergeUps([rollUp({ identifier: "OOL-106", parent: null })], deps(() => mapping()));

    expect(vi.mocked(createPullRequest)).toHaveBeenCalledWith("tok", "jodwyer", "alpacaWheel", expect.objectContaining({
      head: "ai-implement/feature/ool-106",
      base: "testing",
    }));
    expect(vi.mocked(mergeBranch)).not.toHaveBeenCalled();
    expect(enqueueRollupReview).toHaveBeenCalledExactlyOnceWith({ owner: "jodwyer", repo: "alpacaWheel", prNumber: 7, headSha: "new-head" });
    // PR title/body carry no issue identifier.
    const arg = vi.mocked(createPullRequest).mock.calls[0][3];
    expect(`${arg.title} ${arg.body}`).not.toMatch(/OOL-\d+/i);
  });

  it("stores the roll-up link before a subsequent GitHub failure", async () => {
    vi.mocked(compareBranches).mockResolvedValue(3);
    vi.mocked(getBranchSha).mockRejectedValueOnce(new Error("GitHub unavailable"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runMergeUps([rollUp({ parent: null })], deps(() => mapping()));
      expect(findLinkByPr("jodwyer/alpacaWheel", 7)).toMatchObject({
        role: "roll-up", source: "result", outcome: "open",
        headRef: "ai-implement/feature/ool-107", baseRef: "testing",
        issue: { trackerKind: "linear", mappingKey: "OOL",
          trackerIssueId: "issue-uuid-1", identifier: "OOL-107" },
      });
    } finally {
      error.mockRestore();
    }
  });

  it("recovers a missing creation head on the next open poll", async () => {
    vi.mocked(compareBranches).mockResolvedValue(3);
    await runMergeUps([rollUp({ parent: null })], deps(() => mapping()));
    expect(enqueueRollupReview).not.toHaveBeenCalled();
    vi.mocked(findPullRequestByBranches).mockResolvedValue({
      number: 7, url: "https://gh/pr/7", state: "open", merged: false, headSha: "recovered",
    });
    await runMergeUps([rollUp({ parent: null })], deps(() => mapping()));
    expect(enqueueRollupReview).toHaveBeenCalledTimes(1);
  });

  it("lists the grouped issues in the top-of-tree PR body", async () => {
    vi.mocked(findPullRequestByBranches).mockResolvedValue(null);
    vi.mocked(compareBranches).mockResolvedValue(3);
    await runMergeUps(
      [rollUp({ identifier: "OOL-106", parent: null, childIdentifiers: ["OOL-87", "OOL-88"] })],
      deps(() => mapping()),
    );
    const arg = vi.mocked(createPullRequest).mock.calls[0][3];
    expect(arg.body).toMatch(/^Grouped issues: OOL-87, OOL-88$/m);
    expect(arg.body).not.toContain("- OOL-87");
    expect(arg.body).not.toContain("- OOL-88");
  });

  it("does not emit a Grouped issues line when there are no children", async () => {
    vi.mocked(findPullRequestByBranches).mockResolvedValue(null);
    vi.mocked(compareBranches).mockResolvedValue(3);
    await runMergeUps(
      [rollUp({ identifier: "OOL-106", parent: null, childIdentifiers: [] })],
      deps(() => mapping()),
    );
    const arg = vi.mocked(createPullRequest).mock.calls[0][3];
    expect(arg.body).not.toContain("Grouped issues");
  });

  it("lists grouped issues in multi-issue mode", async () => {
    vi.mocked(findPullRequestByBranches).mockResolvedValue(null);
    vi.mocked(compareBranches).mockResolvedValue(3);
    await runMergeUps(
      [rollUp({ identifier: "PROJ-5", parent: null, mode: "multi-issue", childIdentifiers: ["PROJ-10", "PROJ-11", "PROJ-12"] })],
      deps(() => mapping()),
    );
    const arg = vi.mocked(createPullRequest).mock.calls[0][3];
    expect(arg.body).toMatch(/^Grouped issues: PROJ-10, PROJ-11, PROJ-12$/m);
  });

  it("lists a single grouped child without trailing comma", async () => {
    vi.mocked(findPullRequestByBranches).mockResolvedValue(null);
    vi.mocked(compareBranches).mockResolvedValue(3);
    await runMergeUps(
      [rollUp({ identifier: "OOL-106", parent: null, childIdentifiers: ["SOLO-1"] })],
      deps(() => mapping()),
    );
    const arg = vi.mocked(createPullRequest).mock.calls[0][3];
    expect(arg.body).toMatch(/^Grouped issues: SOLO-1$/m);
  });

  it("leaves an open top-level PR untouched (awaiting human merge)", async () => {
    vi.mocked(findPullRequestByBranches).mockResolvedValue({
      number: 42, url: "https://gh/pr/42", state: "open", merged: false, headSha: "sha-42",
    });
    const finalizeMerged = vi.fn();
    await runMergeUps([rollUp({ identifier: "OOL-106", parent: null })], deps(() => mapping(), finalizeMerged));
    expect(vi.mocked(createPullRequest)).not.toHaveBeenCalled();
    expect(vi.mocked(deleteBranch)).not.toHaveBeenCalled();
    expect(finalizeMerged).not.toHaveBeenCalled();
    expect(compareBranches).not.toHaveBeenCalled();
    expect(mergeBranch).not.toHaveBeenCalled();
    expect(getBranchSha).not.toHaveBeenCalled();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    onTestFinished(() => logSpy.mockRestore());
    await runMergeUps([rollUp({ parent: null })], deps(() => mapping()));
    expect(reviewHeads.size).toBe(1);
    expect(logSpy).not.toHaveBeenCalled();
    vi.mocked(findPullRequestByBranches).mockResolvedValue({
      number: 42, url: "https://gh/pr/42", state: "open", merged: false, headSha: "changed-head",
    });
    await runMergeUps([rollUp({ parent: null })], deps(() => mapping()));
    expect(reviewHeads.size).toBe(2);
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it("detects a merged top-of-tree PR, deletes the branch, and finalizes the issue (tip == pr.head.sha)", async () => {
    vi.mocked(findPullRequestByBranches).mockResolvedValue({
      number: 108, url: "https://gh/pr/108", state: "closed", merged: true, headSha: "sha-108",
    });
    // Branch untouched since merge: current tip still equals the PR's recorded head SHA.
    vi.mocked(getBranchSha).mockResolvedValue("sha-108");
    const finalizeMerged = vi.fn(async () => {});
    await runMergeUps(
      [rollUp({ issueId: "uuid-parent", identifier: "OOL-106", parent: null })],
      deps(() => mapping(), finalizeMerged),
    );

    expect(vi.mocked(deleteBranch)).toHaveBeenCalledWith("tok", "jodwyer", "alpacaWheel", "ai-implement/feature/ool-106");
    expect(finalizeMerged).toHaveBeenCalledWith("uuid-parent", "OOL");
    expect(vi.mocked(createPullRequest)).not.toHaveBeenCalled();
    expect(vi.mocked(getBranchSha)).toHaveBeenCalledWith("tok", "jodwyer", "alpacaWheel", "ai-implement/feature/ool-106");
    expect(enqueueRollupReview).not.toHaveBeenCalled();
    // SHA equality alone is sufficient — no need to fall back to the ancestry check.
    expect(vi.mocked(compareBranches)).not.toHaveBeenCalled();
  });

  it("keeps a merged top-of-tree branch that is ahead of its roll-up, opening a new roll-up PR instead of deleting (AII-642)", async () => {
    vi.mocked(findPullRequestByBranches).mockResolvedValue({
      number: 108, url: "https://gh/pr/108", state: "closed", merged: true, headSha: "sha-108",
    });
    // Late commits landed on the branch after the roll-up merged: tip has moved on, and a
    // real (non-squash) merge-commit strategy means ancestry agrees it's genuinely ahead.
    vi.mocked(getBranchSha).mockResolvedValue("sha-late-commit");
    vi.mocked(compareBranches).mockResolvedValue(2);
    const finalizeMerged = vi.fn(async () => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runMergeUps(
        [rollUp({ issueId: "uuid-parent", identifier: "OOL-106", parent: null })],
        deps(() => mapping(), finalizeMerged),
      );

      expect(vi.mocked(deleteBranch)).not.toHaveBeenCalled();
      expect(finalizeMerged).toHaveBeenCalledWith("uuid-parent", "OOL");
      expect(vi.mocked(createPullRequest)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(createPullRequest)).toHaveBeenCalledWith("tok", "jodwyer", "alpacaWheel", expect.objectContaining({
        head: "ai-implement/feature/ool-106",
        base: "testing",
      }));
      const arg = vi.mocked(createPullRequest).mock.calls[0][3];
      expect(`${arg.title} ${arg.body}`).not.toMatch(/OOL-\d+/i);

      expect(enqueueRollupReview).toHaveBeenCalledExactlyOnceWith({ owner: "jodwyer", repo: "alpacaWheel", prNumber: 7, headSha: "sha-late-commit" });
      const lines = logSpy.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => l.includes("commits ahead of its merged roll-up"))).toBe(true);
      expect(isRollUpHandled("jodwyer", "alpacaWheel", "ai-implement/feature/ool-106")).toBe(false);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("still deletes a squash-merged top-of-tree branch whose tip differs from pr.head.sha but is 0 commits ahead", async () => {
    vi.mocked(findPullRequestByBranches).mockResolvedValue({
      number: 108, url: "https://gh/pr/108", state: "closed", merged: true, headSha: "sha-108",
    });
    // Squash merge: the branch's current tip is not pr.head.sha (SHA equality can't tell us
    // it's safe), but ancestry reports 0 ahead of base once GitHub's history reflects the
    // squash — the documented AII-188 fallback that protects this exact case.
    vi.mocked(getBranchSha).mockResolvedValue("sha-squash-source-tip");
    vi.mocked(compareBranches).mockResolvedValue(0);
    const finalizeMerged = vi.fn(async () => {});
    await runMergeUps(
      [rollUp({ issueId: "uuid-parent", identifier: "OOL-106", parent: null })],
      deps(() => mapping(), finalizeMerged),
    );

    expect(vi.mocked(deleteBranch)).toHaveBeenCalledWith("tok", "jodwyer", "alpacaWheel", "ai-implement/feature/ool-106");
    expect(finalizeMerged).toHaveBeenCalledWith("uuid-parent", "OOL");
    expect(vi.mocked(createPullRequest)).not.toHaveBeenCalled();
    expect(vi.mocked(compareBranches)).toHaveBeenCalledWith("tok", "jodwyer", "alpacaWheel", "testing", "ai-implement/feature/ool-106");
    expect(isRollUpHandled("jodwyer", "alpacaWheel", "ai-implement/feature/ool-106")).toBe(true);
  });

  it("degrades gracefully when the branch vanishes between the PR lookup and the tip check (race)", async () => {
    vi.mocked(findPullRequestByBranches).mockResolvedValue({
      number: 108, url: "https://gh/pr/108", state: "closed", merged: true, headSha: "sha-108",
    });
    vi.mocked(getBranchSha).mockResolvedValue(null);
    vi.mocked(compareBranches).mockResolvedValue(null); // branch missing → 404
    const finalizeMerged = vi.fn(async () => {});
    await runMergeUps(
      [rollUp({ issueId: "uuid-parent", identifier: "OOL-106", parent: null })],
      deps(() => mapping(), finalizeMerged),
    );

    expect(vi.mocked(deleteBranch)).toHaveBeenCalledWith("tok", "jodwyer", "alpacaWheel", "ai-implement/feature/ool-106");
    expect(finalizeMerged).toHaveBeenCalledWith("uuid-parent", "OOL");
    expect(vi.mocked(createPullRequest)).not.toHaveBeenCalled();
  });

  it("is idempotent after branch is deleted — no PR re-opened on subsequent polls", async () => {
    // After deletion: findPullRequestByBranches returns null (branch gone), compareBranches returns null
    vi.mocked(findPullRequestByBranches).mockResolvedValue(null);
    vi.mocked(compareBranches).mockResolvedValue(null);
    const finalizeMerged = vi.fn();
    await runMergeUps([rollUp({ identifier: "OOL-106", parent: null })], deps(() => mapping(), finalizeMerged));
    expect(vi.mocked(createPullRequest)).not.toHaveBeenCalled();
    expect(vi.mocked(deleteBranch)).not.toHaveBeenCalled();
    expect(finalizeMerged).not.toHaveBeenCalled();
  });

  it("deleteBranch 404 does not prevent finalizeMerged from being called", async () => {
    vi.mocked(findPullRequestByBranches).mockResolvedValue({
      number: 108, url: "https://gh/pr/108", state: "closed", merged: true, headSha: "sha-108",
    });
    vi.mocked(getBranchSha).mockResolvedValue("sha-108");
    vi.mocked(compareBranches).mockResolvedValue(0);
    vi.mocked(deleteBranch).mockResolvedValue(true); // 404 treated as success → true
    const finalizeMerged = vi.fn(async () => {});
    await runMergeUps(
      [rollUp({ issueId: "uuid-p", identifier: "OOL-106", parent: null })],
      deps(() => mapping(), finalizeMerged),
    );
    expect(finalizeMerged).toHaveBeenCalledWith("uuid-p", "OOL");
  });

  it("logs the closed-without-merging veto once per process, not once per poll (r7 cleanup)", async () => {
    vi.mocked(compareBranches).mockResolvedValue(3);
    vi.mocked(findPullRequestByBranches).mockResolvedValue({
      number: 55, url: "https://gh/pr/55", state: "closed", merged: false, headSha: "sha-55",
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      for (let i = 0; i < 3; i++) {
        await runMergeUps([rollUp({ identifier: "OOL-106", parent: null })], deps(() => mapping()));
      }
      const vetoLines = logSpy.mock.calls.filter((c) => String(c[0]).includes("closed without merging"));
      expect(vetoLines).toHaveLength(1);
      expect(enqueueRollupReview).not.toHaveBeenCalled();
      // the veto is still respected on every cycle — no PR ever re-opened
      expect(vi.mocked(createPullRequest)).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }
  });

  it("handles a merged roll-up exactly once — repeats short-circuit with zero API calls (AII-286)", async () => {
    vi.mocked(findPullRequestByBranches).mockResolvedValue({
      number: 108, url: "https://gh/pr/108", state: "closed", merged: true, headSha: "sha-108",
    });
    vi.mocked(getBranchSha).mockResolvedValue("sha-108");
    vi.mocked(compareBranches).mockResolvedValue(0);
    const finalizeMerged = vi.fn(async () => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      for (let i = 0; i < 3; i++) {
        await runMergeUps(
          [rollUp({ issueId: "uuid-286", identifier: "OOL-126", parent: null })],
          deps(() => mapping(), finalizeMerged),
        );
      }
      // first pass acts + logs; passes 2-3 short-circuit BEFORE any GitHub/Linear call
      expect(vi.mocked(findPullRequestByBranches)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(deleteBranch)).toHaveBeenCalledTimes(1);
      expect(finalizeMerged).toHaveBeenCalledTimes(1);
      const lines = logSpy.mock.calls.filter((c) => String(c[0]).includes("deleted branch + finalized"));
      expect(lines).toHaveLength(1);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("does not re-open the top-level PR after a human closed it without merging (veto)", async () => {
    vi.mocked(compareBranches).mockResolvedValue(3);
    vi.mocked(findPullRequestByBranches).mockResolvedValue({
      number: 55, url: "https://gh/pr/55", state: "closed", merged: false, headSha: "sha-55",
    });
    const finalizeMerged = vi.fn();
    await runMergeUps([rollUp({ identifier: "OOL-106", parent: null })], deps(() => mapping(), finalizeMerged));
    expect(vi.mocked(createPullRequest)).not.toHaveBeenCalled();
    expect(vi.mocked(deleteBranch)).not.toHaveBeenCalled();
    expect(finalizeMerged).not.toHaveBeenCalled();
  });

  it("warns (does not crash) when the internal merge conflicts", async () => {
    vi.mocked(compareBranches).mockResolvedValue(1);
    vi.mocked(mergeBranch).mockResolvedValue("conflict");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runMergeUps([rollUp()], deps(() => mapping()));
    expect(warn).toHaveBeenCalled();
  });

  it("skips a roll-up whose scope is unmapped or paused", async () => {
    vi.mocked(compareBranches).mockResolvedValue(5);
    await runMergeUps([rollUp()], deps(() => null));
    expect(vi.mocked(compareBranches)).not.toHaveBeenCalled();
    expect(vi.mocked(mergeBranch)).not.toHaveBeenCalled();
  });

  it("isolates failures — one bad roll-up does not abort the rest", async () => {
    vi.mocked(compareBranches)
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(1);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await runMergeUps([rollUp({ identifier: "OOL-107" }), rollUp({ identifier: "OOL-108" })], deps(() => mapping()));
    expect(err).toHaveBeenCalled();
    expect(vi.mocked(mergeBranch)).toHaveBeenCalledTimes(1); // second roll-up still processed
  });
});

describe("clearRollUpHandledMarkersByIdentifier (AII-349 reopen re-arm)", () => {
  beforeEach(() => {
    resetRollUpHandledMarkers();
  });

  it("clears a feature-mode marker so isRollUpHandled returns false", () => {
    markRollUpHandled("owner", "repo", "ai-implement/feature/ool-78");
    expect(isRollUpHandled("owner", "repo", "ai-implement/feature/ool-78")).toBe(true);

    clearRollUpHandledMarkersByIdentifier("owner", "repo", "OOL-78");
    expect(isRollUpHandled("owner", "repo", "ai-implement/feature/ool-78")).toBe(false);
  });

  it("clears a multi-issue-mode marker so isRollUpHandled returns false", () => {
    markRollUpHandled("owner", "repo", "ai-implement/multi-issue/ool-78");
    expect(isRollUpHandled("owner", "repo", "ai-implement/multi-issue/ool-78")).toBe(true);

    clearRollUpHandledMarkersByIdentifier("owner", "repo", "OOL-78");
    expect(isRollUpHandled("owner", "repo", "ai-implement/multi-issue/ool-78")).toBe(false);
  });

  it("is a no-op when no marker exists (does not throw)", () => {
    expect(() => clearRollUpHandledMarkersByIdentifier("owner", "repo", "OOL-99")).not.toThrow();
  });

  it("does not clear markers for other identifiers in the same repo", () => {
    markRollUpHandled("owner", "repo", "ai-implement/feature/ool-78");
    markRollUpHandled("owner", "repo", "ai-implement/feature/ool-79");

    clearRollUpHandledMarkersByIdentifier("owner", "repo", "OOL-78");

    expect(isRollUpHandled("owner", "repo", "ai-implement/feature/ool-78")).toBe(false);
    expect(isRollUpHandled("owner", "repo", "ai-implement/feature/ool-79")).toBe(true);
  });
});

describe("hasHandledRollUp (report read path, AII-2574)", () => {
  const settingsTable = () => getDb()
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get();

  it("answers false and creates no settings table when the table is absent", () => {
    // Drop immediately before the call: the file's beforeEach recreates the table, so a
    // test that skipped the drop would prove nothing.
    getDb().exec("DROP TABLE IF EXISTS settings");
    expect(settingsTable()).toBeUndefined();

    expect(hasHandledRollUp("owner/repo", "OOL-78")).toBe(false);

    // The report read must not run CREATE TABLE IF NOT EXISTS settings.
    expect(settingsTable()).toBeUndefined();
  });

  it("answers true for a feature-mode marker", () => {
    markRollUpHandled("owner", "repo", "ai-implement/feature/ool-78");
    expect(hasHandledRollUp("owner/repo", "OOL-78")).toBe(true);
  });

  it("answers true for a multi-issue-mode marker", () => {
    markRollUpHandled("owner", "repo", "ai-implement/multi-issue/ool-78");
    expect(hasHandledRollUp("owner/repo", "OOL-78")).toBe(true);
  });

  it("answers false when no marker exists", () => {
    expect(hasHandledRollUp("owner/repo", "OOL-78")).toBe(false);
  });

  it("answers false for a malformed repository", () => {
    markRollUpHandled("owner", "repo", "ai-implement/feature/ool-78");
    expect(hasHandledRollUp("owner", "OOL-78")).toBe(false);
    expect(hasHandledRollUp("owner/repo/extra", "OOL-78")).toBe(false);
    expect(hasHandledRollUp("/repo", "OOL-78")).toBe(false);
  });
});

// AII-1294: the merge poll marks a grouping parent Done without checking its children, so
// the roll-up gates must keep re-checking designated children live.
describe("fetchFeatureNodeRollUps — Done parent with a non-terminal designated child", () => {
  it("Linear returns no roll-up", async () => {
    configureLinearAuth("client-id", "client-secret");
    __setLinearTokenForTest("test-token");
    onTestFinished(() => { __resetLinearAuthForTest(); clearLinearTokenCache(); });
    const labels = { nodes: [{ name: "AI-Implement" }] };
    linearGraphql(linearData({ issues: { nodes: [
      { identifier: "AII-1", team: { key: "AII" }, parent: null, children: { nodes: [
        { identifier: "AII-2", state: { type: "completed" }, labels },
        { identifier: "AII-3", state: { type: "started" }, labels },
      ] } },
    ] } })).install();
    expect(await new LinearProvider({}).fetchFeatureNodeRollUps()).toEqual([]);
  });

  it("Jira returns no roll-up", async () => {
    const issue = (n: number, status: string, parentKey: string | null) => ({
      id: String(10000 + n), key: `OOL-${n}`,
      fields: {
        parent: parentKey ? { key: parentKey } : null,
        customfield_10100: { value: status },
        customfield_10101: { value: "acme/x" },
      },
    });
    const routes: Array<{ when: RegExp; issues: unknown[] }> = [
      { when: /statusCategory = Done/, issues: [issue(1, "Merged", null)] },
      { when: /parent in/, issues: [issue(2, "Merged", "OOL-1"), issue(3, "Implementing", "OOL-1")] },
    ];
    // Jira's JQL search, answered by the JQL each request carries; a search no route names fails the test.
    fakeFetch({
      "POST /ex/jira/c/rest/api/3/search/jql": (call) => {
        const { jql } = JSON.parse(call.body) as { jql: string };
        const route = routes.find((r) => r.when.test(jql));
        if (!route) throw new Error(`no route for ${jql}`);
        return { json: { issues: route.issues, isLast: true } };
      },
    }).install();
    const provider = new JiraProvider({
      client: new JiraClient({ token: "t", cloudId: "c" }), cacheScope: "c", siteUrl: "https://x",
      getMappings: () => ({
        m1: makeMapping({
          owner: "acme",
          repo: "x",
          ticketingProvider: "jira",
          ticketingConfig: {
            kind: "jira", jql: "project = OOL", repoFieldValue: "acme/x",
            statusFieldOverride: "customfield_10100", repoFieldOverride: "customfield_10101",
            profilesFieldOverride: "customfield_10200", baseBranchFieldOverride: "customfield_10300",
          },
        }),
      }),
    });
    expect(await provider.fetchFeatureNodeRollUps()).toEqual([]);
  });
});

describe("roll-up review child cleanup", () => {
  it.each([true, false])("parks active children of a closed roll-up (merged=%s), even with a handled parent", async merged => {
    const { reconcileRollupReviewChildren } = await import("../merge-up.js");
    const { FakeProvider } = await import("./providers/fake.js");
    const { makeIssue } = await import("./helpers/builders.js");
    const provider = new FakeProvider({ recordCalls: true, initialIssues: [makeIssue({ id: "child", identifier: "OOL-108" })] });
    const child: import("../providers/types.js").TrackerIssueRecord = {
      id: "child", identifier: "OOL-108", title: `[roll-up-review] jodwyer/alpacaWheel#7 ${"a".repeat(40)} Fix blockers`,
      description: "body", parent: { identifier: "OOL-106" }, state: { name: "Ready", type: "unstarted" },
      labels: { nodes: [] }, project: null, comments: { nodes: [] }, relations: { nodes: [] },
    };
    Object.assign(provider, { listIssuesPage: vi.fn(async () => ({ issues: [child], pageInfo: { hasNextPage: false, endCursor: null } })) });
    Object.defineProperty(provider, "id", { value: "linear" });
    const comment = vi.spyOn(provider, "postComment").mockImplementation(async (_id, body) => {
      expect(isParked("child", "implementation")).toBe(true);
      child.comments.nodes.push({ body, user: null, createdAt: "now" });
    });
    vi.mocked(getPullRequestState).mockResolvedValue({ merged, state: "closed", headRef: null, headSha: null, baseRef: null });
    markRollUpHandled("jodwyer", "alpacaWheel", "ai-implement/feature/ool-106");
    // No roll-up candidates: the parent can be excluded because this child is active.
    await reconcileRollupReviewChildren(provider, mapping(), "OOL", deps(() => mapping()));
    await reconcileRollupReviewChildren(provider, mapping(), "OOL", deps(() => mapping()));
    expect(provider.recordedCalls().filter(c => c.method === "parkForHuman")).toHaveLength(1);
    expect((provider as import("../providers/types.js").TicketingProvider).listIssuesPage).toHaveBeenCalledWith(mapping(), null, { titlePrefix: "[roll-up-review]" });
    expect(comment).toHaveBeenCalledOnce();
    expect(comment.mock.calls[0][1]).toContain("tree merged first");
    expect(comment.mock.calls[0][1]).toContain("base branch `testing`");
    provider.setLifecycle("child", "completed");
    await reconcileRollupReviewChildren(provider, mapping(), "OOL", deps(() => mapping()));
    expect(comment).toHaveBeenCalledOnce();
  });

  it("keeps the park when commenting fails and completes bookkeeping on retry", async () => {
    const { reconcileRollupReviewChildren } = await import("../merge-up.js");
    const { FakeProvider } = await import("./providers/fake.js");
    const { makeIssue } = await import("./helpers/builders.js");
    const provider = new FakeProvider({ initialIssues: [makeIssue({ id: "child", identifier: "OOL-108" })] });
    Object.defineProperty(provider, "id", { value: "linear" });
    const child: import("../providers/types.js").TrackerIssueRecord = {
      id: "child", identifier: "OOL-108", title: `[roll-up-review] jodwyer/alpacaWheel#7 ${"a".repeat(40)} Fix blockers`,
      description: "body", parent: { identifier: "OOL-106" }, state: { name: "Ready", type: "unstarted" },
      labels: { nodes: [] }, project: null, comments: { nodes: [] }, relations: { nodes: [] },
    };
    Object.assign(provider, { listIssuesPage: vi.fn(async () => ({ issues: [child], pageInfo: { hasNextPage: false, endCursor: null } })) });
    const park = vi.spyOn(provider, "parkForHuman");
    const comment = vi.spyOn(provider, "postComment").mockImplementationOnce(async () => {
      expect(isParked("child", "implementation")).toBe(true);
      throw new Error("comment unavailable");
    }).mockResolvedValue(undefined);
    vi.mocked(getPullRequestState).mockResolvedValue({ merged: false, state: "closed", headRef: null, headSha: null, baseRef: null });
    const reconcile = () => reconcileRollupReviewChildren(provider, mapping(), "OOL", deps(() => mapping()));
    const bookkeeping = () => getDb().prepare("SELECT value FROM settings WHERE key = ?")
      .get("roll-up-review:parked:linear:OOL:child");

    expect(await reconcile()).toEqual({ heldIssueIds: ["child"] });
    expect(isParked("child", "implementation")).toBe(true);
    expect(getDb().prepare("SELECT phase, last_conclusion, project, issue_identifier FROM dispatch_breaker WHERE issue_id = ?").get("child"))
      .toEqual({ phase: "implementation", last_conclusion: "rollup_review_closed", project: "OOL", issue_identifier: "OOL-108" });
    expect(bookkeeping()).toBeUndefined();

    await reconcile();
    expect(isParked("child", "implementation")).toBe(true);
    expect(bookkeeping()).toBeDefined();
    expect(comment).toHaveBeenCalledTimes(2);
    expect(park).toHaveBeenCalledTimes(2);
    // The settings marker, rather than a cached tracker comment, prevents duplicate work.
    await reconcile();
    expect(comment).toHaveBeenCalledTimes(2);
    expect(park).toHaveBeenCalledTimes(2);
  });

  it("treats a refused park as already finished: records it, posts nothing, holds nothing", async () => {
    const { reconcileRollupReviewChildren } = await import("../merge-up.js");
    const { FakeProvider } = await import("./providers/fake.js");
    const { makeIssue } = await import("./helpers/builders.js");
    const provider = new FakeProvider({ initialIssues: [makeIssue({ id: "child", identifier: "OOL-108" })] });
    Object.defineProperty(provider, "id", { value: "linear" });
    const child: import("../providers/types.js").TrackerIssueRecord = {
      id: "child", identifier: "OOL-108", title: `[roll-up-review] jodwyer/alpacaWheel#7 ${"a".repeat(40)} Fix blockers`,
      description: "body", parent: { identifier: "OOL-106" }, state: { name: "Ready", type: "unstarted" },
      labels: { nodes: [] }, project: null, comments: { nodes: [] }, relations: { nodes: [] },
    };
    Object.assign(provider, { listIssuesPage: vi.fn(async () => ({ issues: [child], pageInfo: { hasNextPage: false, endCursor: null } })) });
    const park = vi.spyOn(provider, "parkForHuman").mockResolvedValue(false);
    const comment = vi.spyOn(provider, "postComment");
    vi.mocked(getPullRequestState).mockResolvedValue({ merged: true, state: "closed", headRef: null, headSha: null, baseRef: null });
    const reconcile = () => reconcileRollupReviewChildren(provider, mapping(), "OOL", deps(() => mapping()));

    expect(await reconcile()).toEqual({ heldIssueIds: [] });
    expect(getDb().prepare("SELECT value FROM settings WHERE key = ?").get("roll-up-review:parked:linear:OOL:child")).toBeDefined();
    expect(comment).not.toHaveBeenCalled();
    expect(isParked("child", "implementation")).toBe(false);
    expect(await reconcile()).toEqual({ heldIssueIds: [] });
    expect(park).toHaveBeenCalledTimes(1);
  });

  it("holds only the child whose roll-up PR state throws", async () => {
    const { reconcileRollupReviewChildren } = await import("../merge-up.js");
    const { FakeProvider } = await import("./providers/fake.js");
    const { makeIssue } = await import("./helpers/builders.js");
    const provider = new FakeProvider({ initialIssues: [makeIssue({ id: "first", identifier: "OOL-108" }), makeIssue({ id: "second", identifier: "OOL-109" })] });
    Object.defineProperty(provider, "id", { value: "linear" });
    const mk = (id: string, identifier: string): import("../providers/types.js").TrackerIssueRecord => ({
      id, identifier, title: `[roll-up-review] jodwyer/alpacaWheel#7 ${"a".repeat(40)} Fix blockers`,
      description: "body", parent: { identifier: "OOL-106" }, state: { name: "Ready", type: "unstarted" },
      labels: { nodes: [] }, project: null, comments: { nodes: [] }, relations: { nodes: [] },
    });
    const children = [mk("first", "OOL-108"), mk("second", "OOL-109")];
    Object.assign(provider, { listIssuesPage: vi.fn(async () => ({ issues: children, pageInfo: { hasNextPage: false, endCursor: null } })) });
    const park = vi.spyOn(provider, "parkForHuman");
    const comment = vi.spyOn(provider, "postComment");
    vi.mocked(getPullRequestState).mockRejectedValueOnce(new Error("github unavailable"))
      .mockResolvedValue({ merged: false, state: "closed", headRef: null, headSha: null, baseRef: null });

    const result = await reconcileRollupReviewChildren(provider, mapping(), "OOL", deps(() => mapping()));
    expect(result).toEqual({ heldIssueIds: ["first"] });
    expect(park).toHaveBeenCalledTimes(1);
    expect(park.mock.calls[0][0]).toBe("second");
    expect(comment).toHaveBeenCalledTimes(1);
    expect(comment.mock.calls[0][0]).toBe("second");
  });

  it.each([true, false])("parks an active child beyond Linear's 250-result limit (merged=%s)", async merged => {
    const { reconcileRollupReviewChildren } = await import("../merge-up.js");
    const { FakeProvider } = await import("./providers/fake.js");
    const children: import("../providers/types.js").TrackerIssueRecord[] = Array.from({ length: 251 }, (_, index) => ({
      id: `child-${index}`, identifier: `OOL-${index + 200}`,
      title: `[roll-up-review] jodwyer/alpacaWheel#7 ${"a".repeat(40)} Fix blockers`,
      description: "body", parent: { identifier: "OOL-106" },
      state: index < 250 ? { name: "Done", type: "completed" } : { name: "Ready", type: "unstarted" },
      labels: { nodes: [] }, project: null, comments: { nodes: [] }, relations: { nodes: [] },
    }));
    const provider = new FakeProvider();
    Object.assign(provider, { listIssuesPage: vi.fn(async () => ({
      issues: children, pageInfo: { hasNextPage: false, endCursor: null },
    })) });
    // Model Linear's unpaginated first: 250 response, including historical terminal children.
    const lifecycle = vi.spyOn(provider, "fetchLifecycleStates").mockImplementation(async ids =>
      new Map(ids.slice(0, 250).map(id => [id, id === "child-250" ? "active" : "completed"] as const)));
    const park = vi.spyOn(provider, "parkForHuman").mockResolvedValue(true);
    const comment = vi.spyOn(provider, "postComment").mockResolvedValue(undefined);
    vi.mocked(getPullRequestState).mockResolvedValue({ merged, state: "closed", headRef: null, headSha: null, baseRef: null });

    await reconcileRollupReviewChildren(provider, mapping(), "OOL", deps(() => mapping()));

    expect(park).toHaveBeenCalledExactlyOnceWith("child-250", "OOL", "implementation");
    expect(comment).toHaveBeenCalledExactlyOnceWith("child-250", expect.stringContaining("base branch `testing`"));
    expect(lifecycle.mock.calls.map(([ids]) => ids.length)).toEqual([250, 1]);
  });

  it("pages to completion and refuses partial tracker reads", async () => {
    const { listRollupReviewChildren } = await import("../merge-up.js");
    const { FakeProvider } = await import("./providers/fake.js");
    const provider = new FakeProvider();
    const listing = vi.fn().mockResolvedValueOnce({ issues: [], pageInfo: { hasNextPage: true, endCursor: "next" } })
      .mockRejectedValueOnce(new Error("page two unavailable"));
    Object.assign(provider, { listIssuesPage: listing });
    await expect(listRollupReviewChildren(provider, mapping())).rejects.toThrow("page two unavailable");
    expect(listing.mock.calls.map(c => c[1])).toEqual([null, "next"]);
  });
});
