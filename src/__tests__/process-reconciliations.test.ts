import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeMapping, makeProvider } from "./helpers/builders.js";
import { testDb } from "./helpers/test-db.js";
let dedup: typeof import("../dedup.js");
let recon: typeof import("../reconciliation.js");
let links: typeof import("../pr-links.js");
let mod: typeof import("../reconcile-merged.js");
beforeEach(async () => {
  ({ dedup, recon, mod, links } = (
    await testDb({ modules: { dedup: () => import("../dedup.js"), links: () => import("../pr-links.js"), recon: () => import("../reconciliation.js"), mod: () => import("../reconcile-merged.js") } })
  ).modules);
});
describe("runReconciliations", () => {
  it("calls markMerged for a promoted tombstone and marks the row dispatched", async () => {
    recon.recordReconciliationTombstone({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r" });
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    const markMerged = vi.fn(async () => {});
    const resolveProvider = vi.fn(async () => makeProvider({ markMerged }));
    const mappingForRepo = vi.fn(() => ({ scopeKey: "team-o", mapping: makeMapping({ owner: "o", repo: "r", paused: true }) }));
    await mod.runReconciliations({ resolveProvider, mappingForRepo });
    expect(markMerged).toHaveBeenCalledWith("i1", "team-o");
    expect(recon.getPendingReconciliations()).toHaveLength(0);
  });
  it("skips a row with no mapping", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    const resolveProvider = vi.fn();
    await mod.runReconciliations({ resolveProvider, mappingForRepo: () => undefined });
    expect(resolveProvider).not.toHaveBeenCalled();
    expect(recon.getPendingReconciliations()).toHaveLength(0);
  });
  it("leaves the row pending when markMerged throws", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    const markMerged = vi.fn(async () => { throw new Error("boom"); });
    await mod.runReconciliations({
      resolveProvider: async () => makeProvider({ markMerged }),
      mappingForRepo: () => ({ scopeKey: "team-o", mapping: makeMapping({ owner: "o", repo: "r" }) }),
    });
    const pending = recon.getPendingReconciliations();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.attempts).toBe(1);
  });
  it("starts the merge capture after markMerged with the complete queued job", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    const job = recon.getPendingReconciliations()[0]!;
    const order: string[] = [];
    const markMerged = vi.fn(async () => { order.push("markMerged"); });
    const captureMerge = vi.fn(async () => { order.push("captureMerge"); });

    await mod.runReconciliations({
      resolveProvider: async () => makeProvider({ markMerged }),
      mappingForRepo: () => ({ scopeKey: "team-o", mapping: makeMapping({ owner: "o", repo: "r" }) }),
      captureMerge,
    });

    expect(order).toEqual(["markMerged", "captureMerge"]);
    expect(captureMerge).toHaveBeenCalledExactlyOnceWith({ repo: "o/r", prNumber: 5, issueId: "i1", id: job.id });
  });

  it("logs a failed capture and leaves the row dispatched with no attempts", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await mod.runReconciliations({
        resolveProvider: async () => makeProvider({ markMerged: async () => {} }),
        mappingForRepo: () => ({ scopeKey: "team-o", mapping: makeMapping({ owner: "o", repo: "r" }) }),
        captureMerge: async () => { throw new Error("network error"); },
      });
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining("[merge-capture]"), expect.any(Error));
    } finally {
      consoleSpy.mockRestore();
    }
    // A failed capture is not a failed reconciliation: the row stays dispatched, not pending or failed.
    const row = dedup.getDb()
      .prepare("SELECT status, attempts FROM reconciliation_queue WHERE repo = ? AND pr_number = ?")
      .get("o/r", 5) as { status: string; attempts: number };
    expect(row).toEqual({ status: "dispatched", attempts: 0 });
  });

  it("marks the row failed after MAX_RECONCILIATION_ATTEMPTS failures and stops processing it", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    const markMerged = vi.fn(async () => { throw new Error("issue deleted"); });
    const deps = {
      resolveProvider: async () => makeProvider({ markMerged }),
      mappingForRepo: () => ({ scopeKey: "team-o", mapping: makeMapping({ owner: "o", repo: "r" }) }),
    };
    for (let tick = 0; tick < recon.MAX_RECONCILIATION_ATTEMPTS; tick++) {
      await mod.runReconciliations(deps);
    }
    expect(markMerged).toHaveBeenCalledTimes(recon.MAX_RECONCILIATION_ATTEMPTS);
    expect(recon.getPendingReconciliations()).toHaveLength(0);
    // Terminal: further ticks never touch the row again.
    await mod.runReconciliations(deps);
    expect(markMerged).toHaveBeenCalledTimes(recon.MAX_RECONCILIATION_ATTEMPTS);
    // The failed row still counts for PR dedup.
    expect(recon.hasReconciliationForPr("o/r", 5)).toBe(true);
  });
});

describe("reconcile-merged module boundary", () => {
  it("imports neither the capture implementation nor anything from the Restate side", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(new URL("../reconcile-merged.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/capturePrMerge/);
    expect(source).not.toMatch(/@restatedev\//);
    expect(source).not.toMatch(/from "\.\/restate\//);
  });
});

describe("resolvePrMapping", () => {
  const first = makeMapping({ owner: "o", repo: "r" });
  const second = makeMapping({ owner: "o", repo: "r" });

  function link(mappingKey: string) {
    links.linkPullRequest({ repository: "o/r", number: 5, url: "https://github.com/o/r/pull/5",
      role: "implementation", source: "backfill",
      issue: { trackerKind: "linear", mappingKey, trackerIssueId: "i1", identifier: null, title: null, url: null } });
  }

  it("resolves two repository mappings using the link without a job row", () => {
    link("second");
    expect(mod.resolvePrMapping({ first, second }, "o/r", 5)).toEqual({ scopeKey: "second", mapping: second });
  });

  it("resolves a single candidate without a link", () => {
    expect(mod.resolvePrMapping({ first }, "o/r", 5)).toEqual({ scopeKey: "first", mapping: first });
  });

  it("does not resolve multiple candidates without a link", () => {
    expect(mod.resolvePrMapping({ first, second }, "o/r", 5)).toBeUndefined();
  });

  it.each(["missing", "otherRepo"])("does not fall back when linked key %s is outside repository candidates", (key) => {
    link(key);
    expect(mod.resolvePrMapping({ first, otherRepo: makeMapping({ owner: "o", repo: "other" }) }, "o/r", 5)).toBeUndefined();
  });
});
