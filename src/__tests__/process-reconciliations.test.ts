import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeMapping, makeProvider } from "./helpers/builders.js";
import { testDb } from "./helpers/test-db.js";
let dedup: typeof import("../dedup.js");
let recon: typeof import("../reconciliation.js");
let links: typeof import("../pr-links.js");
let capture: typeof import("../merge-capture.js");
let mod: typeof import("../reconcile-merged.js");
beforeEach(async () => {
  ({ dedup, recon, mod, links, capture } = (
    await testDb({ modules: { dedup: () => import("../dedup.js"), links: () => import("../pr-links.js"), recon: () => import("../reconciliation.js"), capture: () => import("../merge-capture.js"), mod: () => import("../reconcile-merged.js") } })
  ).modules);
});

const NOW = 1_800_000_000_000;
const noMapping = () => ({ scopeKey: "team-o", mapping: makeMapping({ owner: "o", repo: "r" }) });

function captureRows(repo = "o/r") {
  return dedup.getDb()
    .prepare(
      "SELECT pr_number, issue_id, capture_rule, capture_sent_at FROM pr_merge_capture WHERE repo = ? ORDER BY pr_number",
    )
    .all(repo) as Array<{
    pr_number: number;
    issue_id: string | null;
    capture_rule: number | null;
    capture_sent_at: number | null;
  }>;
}

/** The two declared-size columns of the row for `prNumber`; undefined when no row exists. */
function declaredSize(prNumber = 5, repo = "o/r") {
  return dedup.getDb()
    .prepare(
      "SELECT declared_files, declared_criteria FROM pr_merge_capture WHERE repo = ? AND pr_number = ?",
    )
    .get(repo, prNumber) as
    | { declared_files: number | null; declared_criteria: number | null }
    | undefined;
}

function issueWithDescription(description: string | null) {
  return {
    id: "i1",
    identifier: "ENG-1",
    title: "Issue",
    description,
    scopeKey: "team-o",
    nativeStatus: "Ready",
  };
}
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
  it("records the merge and sends it on the same call", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    const order: string[] = [];
    const markMerged = vi.fn(async () => { order.push("markMerged"); });
    const captureMerge = vi.fn(async () => { order.push("captureMerge"); return true; });

    await mod.runReconciliations({
      resolveProvider: async () => makeProvider({ markMerged }),
      mappingForRepo: noMapping,
      captureMerge,
      now: () => NOW,
    });

    expect(order).toEqual(["markMerged", "captureMerge"]);
    expect(captureMerge).toHaveBeenCalledExactlyOnceWith({ repo: "o/r", prNumber: 5, issueId: "i1", sentAt: NOW });
    expect(captureRows()).toEqual([
      { pr_number: 5, issue_id: "i1", capture_rule: null, capture_sent_at: NOW },
    ]);
  });

  it("records rows and sends nothing when no sender is injected", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });

    await mod.runReconciliations({
      resolveProvider: async () => makeProvider({ markMerged: async () => {} }),
      mappingForRepo: noMapping,
    });

    expect(captureRows()).toEqual([
      { pr_number: 5, issue_id: "i1", capture_rule: null, capture_sent_at: null },
    ]);
  });

  it("leaves the reconciliation dispatched with no attempts when recording the row throws", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    // A trigger makes recordMergeForCapture's INSERT fail while markMerged succeeds.
    dedup.getDb().exec(`
      CREATE TABLE pr_merge_capture (
        repo TEXT NOT NULL, pr_number INTEGER NOT NULL, issue_id TEXT, captured_at INTEGER NOT NULL,
        PRIMARY KEY (repo, pr_number)
      );
      CREATE TRIGGER block_merge_capture BEFORE INSERT ON pr_merge_capture
      BEGIN SELECT RAISE(ABORT, 'blocked'); END;
    `);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await mod.runReconciliations({
        resolveProvider: async () => makeProvider({ markMerged: async () => {} }),
        mappingForRepo: noMapping,
      });
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining("[merge-capture]"), expect.any(Error));
    } finally {
      consoleSpy.mockRestore();
    }
    const row = dedup.getDb()
      .prepare("SELECT status, attempts FROM reconciliation_queue WHERE repo = ? AND pr_number = ?")
      .get("o/r", 5) as { status: string; attempts: number };
    expect(row).toEqual({ status: "dispatched", attempts: 0 });
  });

  it("reads the issue after markMerged and stores its declared size", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    const order: string[] = [];
    const markMerged = vi.fn(async () => { order.push("markMerged"); });
    const findByKey = vi.fn(async () => {
      order.push("findByKey");
      return issueWithDescription([
        "## Files",
        "- Modify: `src/a.ts`",
        "- Test: `src/b.test.ts`",
        "## Problem / Context",
        "- [ ] not counted",
        "## Acceptance Criteria",
        "- [ ] one",
        "- [x] two",
        "- [ ] three",
      ].join("\n"));
    });

    await mod.runReconciliations({
      resolveProvider: async () => makeProvider({ markMerged, findByKey }),
      mappingForRepo: noMapping,
    });

    expect(order).toEqual(["markMerged", "findByKey"]);
    expect(findByKey).toHaveBeenCalledWith("ENG-1", "team-o");
    expect(declaredSize()).toEqual({ declared_files: 2, declared_criteria: 3 });
  });

  it("skips the issue read when the reconciliation has no identifier", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: null, prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    const findByKey = vi.fn(async () => issueWithDescription("## Acceptance Criteria\n- [ ] a"));

    await mod.runReconciliations({
      resolveProvider: async () => makeProvider({ findByKey }),
      mappingForRepo: noMapping,
    });

    expect(findByKey).not.toHaveBeenCalled();
    expect(declaredSize()).toEqual({ declared_files: null, declared_criteria: null });
  });

  it("stores NULL counts when the issue read finds nothing", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    const findByKey = vi.fn(async () => null);

    await mod.runReconciliations({
      resolveProvider: async () => makeProvider({ findByKey }),
      mappingForRepo: noMapping,
    });

    expect(declaredSize()).toEqual({ declared_files: null, declared_criteria: null });
    const row = dedup.getDb()
      .prepare("SELECT status, attempts FROM reconciliation_queue WHERE repo = ? AND pr_number = ?")
      .get("o/r", 5) as { status: string; attempts: number };
    expect(row).toEqual({ status: "dispatched", attempts: 0 });
  });

  it("keeps the row inserted with NULL counts when the issue read throws", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    const findByKey = vi.fn(async () => { throw new Error("tracker down"); });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await mod.runReconciliations({
        resolveProvider: async () => makeProvider({ findByKey }),
        mappingForRepo: noMapping,
      });
    } finally {
      consoleSpy.mockRestore();
    }

    expect(declaredSize()).toEqual({ declared_files: null, declared_criteria: null });
    const row = dedup.getDb()
      .prepare("SELECT status, attempts FROM reconciliation_queue WHERE repo = ? AND pr_number = ?")
      .get("o/r", 5) as { status: string; attempts: number };
    expect(row).toEqual({ status: "dispatched", attempts: 0 });
  });

  it("drains stored rows even when no reconciliation is pending", async () => {
    capture.recordMergeForCapture({ repo: "o/r", prNumber: 9, issueId: "i9" });
    const captureMerge = vi.fn(async () => true);

    await mod.runReconciliations({
      resolveProvider: vi.fn(),
      mappingForRepo: vi.fn(),
      captureMerge,
      now: () => NOW,
    });

    expect(captureMerge).toHaveBeenCalledExactlyOnceWith({ repo: "o/r", prNumber: 9, issueId: "i9", sentAt: NOW });
    expect(captureRows()).toEqual([
      { pr_number: 9, issue_id: "i9", capture_rule: null, capture_sent_at: NOW },
    ]);
  });

  it("sends at most five rows per call and marks only the accepted sends", async () => {
    for (let prNumber = 1; prNumber <= 6; prNumber++) {
      capture.recordMergeForCapture({ repo: "o/r", prNumber, issueId: `i${prNumber}` });
    }
    const captureMerge = vi.fn(async () => true);

    await mod.runReconciliations({
      resolveProvider: vi.fn(),
      mappingForRepo: vi.fn(),
      captureMerge,
      now: () => NOW,
    });

    expect(captureMerge).toHaveBeenCalledTimes(5);
    expect(captureRows().filter((row) => row.capture_sent_at === NOW)).toHaveLength(5);
    expect(captureRows().filter((row) => row.capture_sent_at === null)).toHaveLength(1);
  });

  it("stops draining when a send is refused and leaves its marker unset", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    recon.enqueueReconciliation({ issueId: "i2", issueIdentifier: "ENG-2", prNumber: 6, repo: "o/r", mergeCommitSha: "sha2" });
    const captureMerge = vi.fn(async () => false);

    await mod.runReconciliations({
      resolveProvider: async () => makeProvider({ markMerged: async () => {} }),
      mappingForRepo: noMapping,
      captureMerge,
      now: () => NOW,
    });

    expect(captureMerge).toHaveBeenCalledTimes(1);
    expect(captureRows()).toHaveLength(2);
    expect(captureRows().every((row) => row.capture_sent_at === null)).toBe(true);
  });

  it("stops draining and marks nothing when a send throws", async () => {
    recon.enqueueReconciliation({ issueId: "i1", issueIdentifier: "ENG-1", prNumber: 5, repo: "o/r", mergeCommitSha: "sha" });
    recon.enqueueReconciliation({ issueId: "i2", issueIdentifier: "ENG-2", prNumber: 6, repo: "o/r", mergeCommitSha: "sha2" });
    const captureMerge = vi.fn(async () => { throw new Error("network error"); });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await mod.runReconciliations({
        resolveProvider: async () => makeProvider({ markMerged: async () => {} }),
        mappingForRepo: noMapping,
        captureMerge,
        now: () => NOW,
      });
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining("[merge-capture]"), expect.any(Error));
    } finally {
      consoleSpy.mockRestore();
    }
    expect(captureMerge).toHaveBeenCalledTimes(1);
    expect(captureRows().every((row) => row.capture_sent_at === null)).toBe(true);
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
