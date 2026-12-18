import { describe, it, expect, vi } from "vitest";
import { aggregateUsage, normalizeInvocation, summarizeInvocations, toRecordedUsage } from "../agent-usage.js";
import type { ResolvedAgentSnapshotV1 } from "../run-config.js";
import { sanitizeTimedOutInvocations, sanitizeOpenRouterGenerations, INVOCATION_RECORDS_MAX, type InvocationAttributionV1, type RunTelemetry } from "../pipeline/types.js";

const mk = (stage: string, agent: "claude" | "codex", provider: "anthropic" | "openai", authMode: string) => ({
  sel: { agent, provider, model: `m-${stage}`, accountProfileId: `p-${stage}`, invocationTimeoutMs: 60_000 },
  src: { agent: "project", provider: "project", model: "project", accountProfileId: "project", invocationTimeoutMs: "job-deadline" },
  prof: { id: `p-${stage}`, identity: "acct", revision: 2, agent, provider, authMode },
});

function snapshot(): ResolvedAgentSnapshotV1 {
  const p = mk("planning", "claude", "anthropic", "anthropic-api-key");
  const i = mk("implementation", "codex", "openai", "codex-subscription");
  const r = mk("review", "codex", "openai", "openai-api-key");
  return {
    version: 1,
    snapshotId: "snap-1",
    configRevisions: {
      orchestratorDefault: { configRevisionId: "r1", revision: 1 },
      project: { configRevisionId: "r2", revision: 1 },
    },
    stages: { planning: p.sel, implementation: i.sel, review: r.sel },
    sources: { planning: p.src, implementation: i.src, review: r.src },
    profiles: { planning: p.prof, implementation: i.prof, review: r.prof },
  } as unknown as ResolvedAgentSnapshotV1;
}

const snap = snapshot();

function claim(stage: "planning" | "implementation" | "review", over: Partial<InvocationAttributionV1> = {}): InvocationAttributionV1 {
  const s = snap.stages[stage];
  return {
    version: 1,
    invocationId: `inv-${stage}`,
    stage,
    snapshotId: "snap-1",
    agent: s.agent,
    provider: s.provider,
    model: s.model,
    profileId: snap.profiles[stage].id,
    authMode: snap.profiles[stage].authMode,
    limit: null,
    outcome: "success",
    usage: { availability: "complete", tokensIn: 100, tokensOut: 10, costUsd: 0.5, costStatus: "reported" },
    ...over,
  };
}

const tel = (over: Partial<RunTelemetry> = {}): RunTelemetry => ({
  outcome: "success", numTurns: 1, durationMs: 1, costUsd: null, tokensIn: null, tokensOut: null, ...over,
});

describe("OpenRouter generation projection", () => {
  it("omits absent, empty and malformed fields from the journal value", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const value of [undefined, null, [], [{ invocationId: "bad id", generationIds: ["gen-a"] }]]) {
      const result = toRecordedUsage({ openrouterGenerations: value });
      expect(Object.hasOwn(result, "openrouterGenerations")).toBe(false);
      expect(JSON.stringify(result)).toBe(JSON.stringify(toRecordedUsage({})));
    }
    warn.mockRestore();
  });

  it("warns once with only the malformed entry count", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = toRecordedUsage({ openrouterGenerations: [
        { invocationId: "private invocation", generationIds: ["gen-private"] },
        { invocationId: "inv-private", generationIds: ["private-generation"] },
      ] });
      expect(Object.hasOwn(result, "openrouterGenerations")).toBe(false);
      expect(warn.mock.calls).toEqual([["[runner-callback] Dropped 2 invalid OpenRouter generation entry(s)"]]);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private|gen-private|inv-private/);
    } finally {
      warn.mockRestore();
    }
  });

  it("strictly validates whole entries, counts drops and preserves order and duplicates", () => {
    const entry = { invocationId: "inv-1", generationIds: ["gen-z", "gen-a", "gen-z"] };
    const bad = [null, { ...entry, extra: true }, { ...entry, invocationId: "bad id" },
      { ...entry, invocationId: "sk-abcdefghijklmnop" }, { ...entry, generationIds: [] },
      { ...entry, generationIds: ["gen-a", "invalid"] },
      { ...entry, generationIds: Array(1001).fill("gen-a") }];
    expect(sanitizeOpenRouterGenerations([...bad, entry])).toEqual({ valid: [entry], dropped: bad.length });
    expect(sanitizeOpenRouterGenerations(Array(201).fill(entry))).toEqual({ valid: Array(200).fill(entry), dropped: 1 });
    expect(sanitizeOpenRouterGenerations([{ ...entry, generationIds: Array(1000).fill("gen-a") }]).valid).toHaveLength(1);
    expect(toRecordedUsage({ openrouterGenerations: [entry, { ...entry, invocationId: "inv-2" }] }).openrouterGenerations)
      .toEqual([entry, { ...entry, invocationId: "inv-2" }]);
  });
});

describe("normalizeInvocation", () => {
  it("keeps per-row attribution for mixed Claude/Codex and API/subscription", () => {
    const a = normalizeInvocation(snap, { attribution: claim("planning") })!;
    const b = normalizeInvocation(snap, { attribution: claim("implementation", { usage: null }) })!;
    expect([a.agent, a.provider, a.authMode, a.stage, a.profileId]).toEqual(["claude", "anthropic", "anthropic-api-key", "planning", "p-planning"]);
    expect([b.agent, b.provider, b.authMode, b.stage, b.profileId]).toEqual(["codex", "openai", "codex-subscription", "implementation", "p-implementation"]);
    const agg = aggregateUsage([a, b]);
    expect(agg.rows).toHaveLength(2);
    expect(agg.mixedAuth).toBe(true);
  });

  it("snapshot wins over disagreeing claims and flags them", () => {
    const row = normalizeInvocation(snap, {
      attribution: claim("review", { model: "evil", profileId: "repo-profile", agent: "claude", provider: "anthropic", authMode: "claude-subscription" }),
    })!;
    expect(row.model).toBe("m-review");
    expect(row.profileId).toBe("p-review");
    expect(row.authMode).toBe("openai-api-key");
    expect(row.attribution).toBe("mismatch");
    expect(row.mismatches).toEqual(["agent", "provider", "model", "profileId", "authMode"]);
    expect(JSON.stringify(row)).not.toContain("evil");
    expect(JSON.stringify(row)).not.toContain("repo-profile");
  });

  it("rejects a claim from another snapshot but keeps the observed outcome", () => {
    const row = normalizeInvocation(snap, {
      stage: "review",
      attribution: claim("review", { snapshotId: "other" }),
      telemetry: tel({ outcome: "error" }),
    })!;
    expect(row.attribution).toBe("rejected");
    expect(row.outcome).toBe("error");
    expect(row.usage.tokensIn).toBeNull();
    expect(row.model).toBe("m-review");
  });

  it("drops malformed and credential-shaped attribution without throwing or echoing", () => {
    const secret = "sk-abcdefghijklmnop";
    const row = normalizeInvocation(snap, {
      stage: "planning",
      attribution: { ...claim("planning"), model: secret },
      telemetry: tel({ outcome: "max_turns" }),
    })!;
    expect(row.attribution).toBe("rejected");
    expect(row.outcome).toBe("max_turns");
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(normalizeInvocation(snap, { stage: "planning", attribution: 42 })!.attribution).toBe("rejected");
  });

  it("prefers telemetry over claimed usage and flags disagreement", () => {
    const row = normalizeInvocation(snap, {
      attribution: claim("review"),
      telemetry: tel({ tokensIn: 200, tokensOut: 20, costUsd: 1 }),
    })!;
    expect([row.usage.tokensIn, row.usage.tokensOut, row.usage.costUsd]).toEqual([200, 20, 1]);
    expect(row.mismatches).toContain("usage");
    expect(row.attribution).toBe("mismatch");
  });

  it("fills gaps from claimed usage when telemetry is null, without flagging", () => {
    const row = normalizeInvocation(snap, {
      attribution: claim("review"),
      telemetry: tel({ tokensIn: 100 }),
    })!;
    expect([row.usage.tokensIn, row.usage.tokensOut, row.usage.costUsd]).toEqual([100, 10, 0.5]);
    expect(row.mismatches).toEqual([]);
  });

  it("returns null when no stage is determinable", () => {
    expect(normalizeInvocation(snap, { attribution: "junk" })).toBeNull();
  });

  it("flags a timeout limit that disagrees with the snapshot and accepts max_turns", () => {
    const bad = normalizeInvocation(snap, { attribution: claim("review", { limit: { kind: "timeout_ms", value: 5 } }) })!;
    expect(bad.mismatches).toContain("limit");
    const ok = normalizeInvocation(snap, { attribution: claim("review", { limit: { kind: "max_turns", value: 7 } }) })!;
    expect(ok.mismatches).toEqual([]);
    expect(ok.limit).toEqual({ kind: "max_turns", value: 7 });
  });

  it("keeps zero as zero and absent as null, never pricing tokens", () => {
    const zero = normalizeInvocation(snap, {
      stage: "review", telemetry: tel({ tokensIn: 0, tokensOut: 0, costUsd: 0 }),
    })!;
    expect(zero.usage).toMatchObject({ availability: "complete", tokensIn: 0, costUsd: 0, costStatus: "reported" });
    const none = normalizeInvocation(snap, { stage: "review", telemetry: tel() })!;
    expect(none.usage).toMatchObject({ availability: "unavailable", tokensIn: null, tokensOut: null, costUsd: null, costStatus: "unavailable" });
    const tokensOnly = normalizeInvocation(snap, { stage: "review", telemetry: tel({ tokensIn: 1000, tokensOut: 50 }) })!;
    expect(tokensOnly.usage.costUsd).toBeNull();
  });

  it("preserves cache fields without adding them to input", () => {
    const row = normalizeInvocation(snap, {
      stage: "review", telemetry: tel({ tokensIn: 100, tokensOut: 5, cacheReadTokens: 60, cacheCreationTokens: 10 }),
    })!;
    expect(row.usage).toMatchObject({ tokensIn: 100, cacheReadTokens: 60, cacheCreationTokens: 10 });
    const agg = aggregateUsage([row]);
    expect(agg.totals).toMatchObject({ tokensIn: 100, cacheReadTokens: 60, cacheCreationTokens: 10 });
  });

  it("counts repeated model attempts separately from invocations", () => {
    const row = normalizeInvocation(snap, { attribution: claim("review"), attempts: 3 })!;
    const agg = aggregateUsage([row]);
    expect(agg.invocations).toBe(1);
    expect(agg.attempts).toBe(3);
    expect(normalizeInvocation(snap, { stage: "review", attempts: 0 })!.attempts).toBe(1);
  });
});

describe("aggregateUsage", () => {
  it("ignores byte-equivalent duplicate delivery", () => {
    const row = normalizeInvocation(snap, { attribution: claim("planning") })!;
    const agg = aggregateUsage([row, { ...row }]);
    expect(agg.invocations).toBe(1);
    expect(agg.duplicatesIgnored).toBe(1);
    expect(agg.totals.tokensIn).toBe(100);
  });

  it("surfaces a conflicting identity and keeps the first", () => {
    const a = normalizeInvocation(snap, { attribution: claim("planning") })!;
    const b = normalizeInvocation(snap, {
      attribution: claim("planning", { usage: { availability: "complete", tokensIn: 999, tokensOut: 1, costUsd: 9, costStatus: "reported" } }),
    })!;
    const agg = aggregateUsage([a, b]);
    expect(agg.conflicts).toBe(1);
    expect(agg.totals.tokensIn).toBe(100);
  });

  it("counts distinct ids with identical usage separately", () => {
    const a = normalizeInvocation(snap, { attribution: claim("planning") })!;
    const b = normalizeInvocation(snap, { attribution: claim("planning", { invocationId: "inv-other" }) })!;
    expect(aggregateUsage([a, b]).totals.tokensIn).toBe(200);
  });

  it("reports complete, partial, and unavailable cost", () => {
    const priced = normalizeInvocation(snap, { attribution: claim("planning") })!;
    const pricedB = normalizeInvocation(snap, { attribution: claim("review", { invocationId: "x" }) })!;
    const unpriced = normalizeInvocation(snap, { attribution: claim("review", { invocationId: "y", usage: null }) })!;
    const complete = aggregateUsage([priced, pricedB]);
    expect(complete.costStatus).toBe("complete");
    expect(complete.usageStatus).toBe("complete");
    expect(complete.totals.costUsd).toBe(1);
    const partial = aggregateUsage([priced, unpriced]);
    expect(partial.costStatus).toBe("partial");
    expect(partial.usageStatus).toBe("partial");
    expect(partial.totals.costUsd).toBe(0.5);
    const none = aggregateUsage([unpriced]);
    expect(none).toMatchObject({ costStatus: "unavailable", usageStatus: "unavailable" });
    expect(none.totals.costUsd).toBeNull();
    expect(aggregateUsage([]).costStatus).toBe("unavailable");
  });

  it("never reports complete cost for a mixed subscription run", () => {
    const api = normalizeInvocation(snap, { attribution: claim("planning") })!;
    const sub = normalizeInvocation(snap, { attribution: claim("implementation") })!;
    const agg = aggregateUsage([api, sub]);
    expect(agg.mixedAuth).toBe(true);
    expect(agg.costStatus).toBe("partial");
    expect(agg.rows.map((r) => r.authMode)).toEqual(["anthropic-api-key", "codex-subscription"]);
  });

  it("keeps a zero sum distinct from a null sum", () => {
    const zero = normalizeInvocation(snap, { stage: "review", telemetry: tel({ tokensIn: 0, tokensOut: 0 }) })!;
    expect(aggregateUsage([zero]).totals.tokensIn).toBe(0);
    expect(aggregateUsage([zero]).totals.cacheReadTokens).toBeNull();
  });
});

describe("frozen configuration provenance", () => {
  it("copies snapshot id, config revision refs and profile revision onto rows", () => {
    const row = normalizeInvocation(snap, { attribution: claim("review") })!;
    expect(row.snapshotId).toBe("snap-1");
    expect(row.configRevisions).toEqual({
      orchestratorDefault: { configRevisionId: "r1", revision: 1 },
      project: { configRevisionId: "r2", revision: 1 },
    });
    expect(row.profileRevision).toBe(2);
    const agg = aggregateUsage([row]);
    expect(agg.rows[0].configRevisions).toEqual(row.configRevisions);
    expect(agg.rows[0].profileRevision).toBe(2);
  });

  it("cannot be replaced by forged claimed references", () => {
    const forged = {
      ...claim("review"),
      configRevisions: { orchestratorDefault: { configRevisionId: "evil", revision: 9 }, project: { configRevisionId: "evil2", revision: 9 } },
      profileRevision: 99,
    };
    const row = normalizeInvocation(snap, { stage: "review", attribution: forged })!;
    expect(row.attribution).toBe("rejected");
    expect(row.configRevisions.project.configRevisionId).toBe("r2");
    expect(row.profileRevision).toBe(2);
    expect(JSON.stringify(row)).not.toContain("evil");
    const other = normalizeInvocation(snap, { stage: "review", attribution: claim("review", { snapshotId: "other" }) })!;
    expect(other.snapshotId).toBe("snap-1");
  });

  it("keeps identical invocation ids under different snapshots distinct", () => {
    const snap2 = { ...snap, snapshotId: "snap-2", configRevisions: { ...snap.configRevisions, project: { configRevisionId: "r3", revision: 4 } } };
    const a = normalizeInvocation(snap, { stage: "review", invocationId: "same", telemetry: tel({ tokensIn: 10, tokensOut: 1 }) })!;
    const b = normalizeInvocation(snap2, { stage: "review", invocationId: "same", telemetry: tel({ tokensIn: 10, tokensOut: 1 }) })!;
    const agg = aggregateUsage([a, b]);
    expect(agg.invocations).toBe(2);
    expect(agg.duplicatesIgnored).toBe(0);
    expect(agg.conflicts).toBe(0);
    expect(agg.totals.tokensIn).toBe(20);
    expect(agg.rows.map((r) => r.configRevisions.project.configRevisionId)).toEqual(["r2", "r3"]);
  });

  it("distinguishes same-snapshot duplicates from conflicts", () => {
    const a = normalizeInvocation(snap, { stage: "review", invocationId: "dup", telemetry: tel({ tokensIn: 10, tokensOut: 1 }) })!;
    const b = normalizeInvocation(snap, { stage: "review", invocationId: "dup", telemetry: tel({ tokensIn: 10, tokensOut: 1 }) })!;
    const c = normalizeInvocation(snap, { stage: "review", invocationId: "dup", telemetry: tel({ tokensIn: 11, tokensOut: 1 }) })!;
    const agg = aggregateUsage([a, b, c]);
    expect(agg).toMatchObject({ invocations: 1, duplicatesIgnored: 1, conflicts: 1 });
    expect(agg.totals.tokensIn).toBe(10);
  });

  it("treats a same-snapshot record with different config refs as a conflict", () => {
    const a = normalizeInvocation(snap, { stage: "review", invocationId: "x" })!;
    const b = { ...a, profileRevision: 3 };
    expect(aggregateUsage([a, b])).toMatchObject({ invocations: 1, conflicts: 1 });
  });
});

describe("summarizeInvocations", () => {
  it("counts unattributable observations instead of throwing", () => {
    const out = summarizeInvocations(snap, [{ attribution: claim("planning") }, { attribution: null }]);
    expect(out.invocations).toBe(1);
    expect(out.unattributable).toBe(1);
  });
});


describe("recorded usage", () => {
  it("projects only sanitized JSON, preserving zero usage, cache counts and attempts", () => {
    const attribution = claim("implementation", { usage: { availability: "complete", tokensIn: 0, tokensOut: 0, costUsd: 0, costStatus: "reported" } });
    const usage = toRecordedUsage({ attribution, invocations: [{ attribution, cacheReadTokens: 0, cacheCreationTokens: 4, attempts: 2 }], pushedCommits: [], openrouterGenerations: [{ invocationId: "inv-implementation", generationIds: ["gen-kg"] }], failureCode: "INVOCATION_TIMEOUT" });
    expect(JSON.parse(JSON.stringify(usage))).toEqual(usage);
    expect(usage).toMatchObject({ attribution, pushedCommits: [], listWhole: true, timedOut: true, records: [{ cacheReadTokens: 0, cacheCreationTokens: 4, attempts: 2 }] });
    expect(toRecordedUsage({})).toEqual({ records: [], attribution: null, pushedCommits: null, listWhole: false, timedOut: false });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const invalid = toRecordedUsage({ attribution: { ...attribution, model: "sk-abcdefghijklmnop" }, invocations: [{ secret: "sk-abcdefghijklmnop" }], failure: { code: "INVOCATION_TIMEOUT" } });
    expect(JSON.stringify(invalid)).not.toContain("sk-");
    expect(invalid).toMatchObject({ attribution: null, records: [], listWhole: false, timedOut: false });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("sk-");
    warn.mockRestore();
  });

  it("persists list-first and legacy-last exactly once on replay", async () => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"),
    } });
    const db = dedup.getDb();
    db.prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, ?, 'ENG', ?, ?, ?, 1)`).run(snap.snapshotId, "usage-dispatch",
      JSON.stringify({ stages: snap.stages, profiles: snap.profiles }), JSON.stringify(snap.sources), JSON.stringify(snap.configRevisions));
    const legacy = claim("implementation", { usage: { availability: "complete", tokensIn: 0, tokensOut: 0, costUsd: 0, costStatus: "reported" } });
    const input = usage.toRecordedUsage({ attribution: legacy, invocations: [
      { attribution: legacy, cacheReadTokens: 3, attempts: 2 },
      { attribution: claim("review", { usage: null }) },
    ], pushedCommits: ["a".repeat(40)], failure: {
      category: "cancelled", code: "INVOCATION_TIMEOUT", stage: "implementation", attempt: 1,
      retryable: false, message: "private failure detail", evidence: { truncated: false },
    } });
    expect(input.timedOut).toBe(true);
    expect(JSON.stringify(input)).not.toContain("private failure detail");
    expect(JSON.parse(JSON.stringify(input))).toEqual(input);
    expect(usage.recordUsage("usage-dispatch", JSON.parse(JSON.stringify(input)))).toBe(0);
    const rows = () => db.prepare("SELECT * FROM model_invocation_attribution WHERE dispatch_id = 'usage-dispatch' ORDER BY rowid").all();
    const report = () => db.prepare("SELECT * FROM dispatch_job_report WHERE dispatch_id = ?").get("usage-dispatch");
    const reportBefore = report();
    expect(reportBefore).toMatchObject({ pushed_shas_json: JSON.stringify(["a".repeat(40)]), invocations_complete: 1 });
    db.prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, ?, 'ENG', ?, ?, ?, 1)`).run("snap-other", "other-dispatch",
      JSON.stringify({ stages: snap.stages, profiles: snap.profiles }), JSON.stringify(snap.sources), JSON.stringify(snap.configRevisions));
    usage.recordUsage("other-dispatch", usage.toRecordedUsage({ attribution:
      claim("review", { invocationId: "inv-other-dispatch", snapshotId: "snap-other" }),
    }));
    const otherRow = () => db.prepare("SELECT * FROM model_invocation_attribution WHERE invocation_id = 'inv-other-dispatch'").get();
    const otherBefore = otherRow();
    expect(otherBefore).toMatchObject({ invocation_id: "inv-other-dispatch", dispatch_id: "other-dispatch" });
    expect(db.prepare("SELECT 1 FROM model_invocation_attribution WHERE invocation_id = ?").get("unknown")).toBeUndefined();
    const rawBefore = rows() as Parameters<typeof import("../job-accounting.js").toInvocation>[0][];
    const { toInvocation } = await import("../job-accounting.js");
    const accountingBefore = rawBefore.map(toInvocation);
    const timestampBefore = db.prepare("SELECT changed_at FROM dispatch_log WHERE dispatch_id = 'usage-dispatch'").get();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    usage.recordUsage("usage-dispatch", usage.toRecordedUsage({ openrouterGenerations: [
      { invocationId: "inv-review", generationIds: ["gen-z", "gen-a"] },
      { invocationId: "unknown", generationIds: ["gen-unknown"] },
      { invocationId: "inv-other-dispatch", generationIds: ["gen-other"] },
    ] }));
    expect(warn.mock.calls).toEqual([["[runner-callback] Dropped 2 unmatched OpenRouter generation entry(s)"]]);
    expect(otherRow()).toEqual(otherBefore);
    warn.mockClear();
    const updated = rows() as typeof rawBefore;
    expect(updated.map(toInvocation)).toEqual(accountingBefore);
    expect(JSON.parse(updated[0].usage_json)).toEqual({ ...JSON.parse(rawBefore[0].usage_json), openrouterGenerations: ["gen-z", "gen-a"] });
    expect(updated[1]).toEqual(rawBefore[1]);
    expect(db.prepare("SELECT changed_at FROM dispatch_log WHERE dispatch_id = 'usage-dispatch'").get()).toEqual(timestampBefore);
    for (const generationIds of [["gen-z", "gen-a"], ["gen-different"]]) {
      usage.recordUsage("usage-dispatch", usage.toRecordedUsage({ openrouterGenerations: [
        { invocationId: "inv-review", generationIds },
      ] }));
      expect(rows()).toEqual(updated);
      expect(otherRow()).toEqual(otherBefore);
      expect(warn).not.toHaveBeenCalled();
    }
    warn.mockRestore();
    const before = rows();
    const changedAt = db.prepare("SELECT changed_at FROM dispatch_log WHERE dispatch_id = 'usage-dispatch'").get();
    expect(before).toHaveLength(2);
    const stored = db.prepare("SELECT usage_json FROM model_invocation_attribution WHERE dispatch_id = 'usage-dispatch' ORDER BY rowid").all() as { usage_json: string }[];
    expect(stored.map((r) => JSON.parse(r.usage_json))).toMatchObject([
      { availability: "unavailable", tokensIn: null, tokensOut: null, costUsd: null, costStatus: "unavailable" },
      { availability: "complete", tokensIn: 0, tokensOut: 0, costUsd: 0, costStatus: "reported" },
    ]);
    expect(before).toMatchObject([{ invocation_id: "inv-review" }, { invocation_id: "inv-implementation", status: "timed_out" }]);
    expect(usage.recordUsage("usage-dispatch", JSON.parse(JSON.stringify(input)))).toBe(0);
    expect(rows()).toEqual(before);
    expect(db.prepare("SELECT changed_at FROM dispatch_log WHERE dispatch_id = 'usage-dispatch'").get()).toEqual(changedAt);
    expect(report()).toEqual(reportBefore);
    const rejected = usage.toRecordedUsage({ invocations: [{ attribution: claim("review", { snapshotId: "other" }) }] });
    expect(usage.recordUsage("usage-dispatch", rejected)).toBe(1);
    expect(usage.recordUsage("usage-dispatch", rejected)).toBe(1);
    expect(rows()).toEqual(before);
  });

  it.each([false, true])("upgrades an incrementally stored invocation to timed_out without duplicating or replacing its usage (list=%s)", async (byList) => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"),
    } });
    const db = dedup.getDb();
    const dispatchId = "incremental-timeout";
    db.prepare("INSERT INTO dispatch_log (issue_id, dispatched_at, dispatch_id, changed_at) VALUES ('incremental-timeout', 1, ?, 1)")
      .run(dispatchId);
    db.prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, ?, 'ENG', ?, ?, ?, 1)`).run(snap.snapshotId, dispatchId,
      JSON.stringify({ stages: snap.stages, profiles: snap.profiles }), JSON.stringify(snap.sources), JSON.stringify(snap.configRevisions));
    const attribution = claim("implementation", { outcome: "error" });
    const incremental = {
      ...usage.toRecordedUsage({ invocations: [{ attribution, cacheReadTokens: 7, attempts: 2 }] }),
      listWhole: false,
    };
    expect(incremental).toMatchObject({ listWhole: false, timedOut: false });
    expect(usage.recordUsage(dispatchId, incremental)).toBe(0);
    const status = () => db.prepare("SELECT status FROM model_invocation_attribution WHERE dispatch_id = ?").get(dispatchId);
    expect(status()).toEqual({ status: "failed" });
    db.prepare("UPDATE dispatch_log SET changed_at = 1 WHERE dispatch_id = ?").run(dispatchId);
    const changedAt = () => db.prepare("SELECT changed_at FROM dispatch_log WHERE dispatch_id = ?").get(dispatchId) as { changed_at: number };
    const beforeUpgrade = changedAt();
    expect(beforeUpgrade).toEqual({ changed_at: 1 });

    // The final report classifies the invocation as timed out but no longer carries its usage.
    const final = usage.toRecordedUsage({
      attribution: { ...attribution, usage: null },
      invocations: [{ attribution: { ...attribution, usage: null }, cacheReadTokens: 7, attempts: 2 }],
      ...(byList ? { timedOutInvocations: [attribution.invocationId] } : { failureCode: "INVOCATION_TIMEOUT" }),
    });
    expect(final).toMatchObject({ listWhole: true, timedOut: !byList });
    expect(usage.recordUsage(dispatchId, final)).toBe(0);

    const rows = db.prepare("SELECT * FROM model_invocation_attribution WHERE dispatch_id = ? ORDER BY rowid")
      .all(dispatchId) as Array<{ invocation_id: string; status: string; usage_json: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ invocation_id: attribution.invocationId, status: "timed_out" });
    expect(JSON.parse(rows[0].usage_json)).toMatchObject({
      tokensIn: 100, tokensOut: 10, costUsd: 0.5, cacheReadTokens: 7, attempts: 2,
    });
    expect(changedAt().changed_at).toBeGreaterThan(1);
    const afterUpgrade = changedAt();
    expect(usage.recordUsage(dispatchId, final)).toBe(0);
    expect(status()).toEqual({ status: "timed_out" });
    expect(changedAt()).toEqual(afterUpgrade);
    expect(db.prepare("SELECT invocations_complete FROM dispatch_job_report WHERE dispatch_id = ?").get(dispatchId))
      .toEqual({ invocations_complete: 1 });
  });

  it.each([
    { managed: true, overrides: {}, mismatches: [] },
    { managed: false, overrides: {}, mismatches: [] },
    { managed: true, overrides: { model: "unapproved-model" }, mismatches: ["model"] },
    { managed: true, overrides: { profileId: "other-account" }, mismatches: ["profileId"] },
    { managed: true, overrides: { provider: "anthropic" as const }, mismatches: ["provider"] },
  ])("stores first-account stage fallback usage only when verified (managed=$managed, overrides=$overrides)", async ({ managed, overrides, mismatches }) => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"),
    } });
    const db = dedup.getDb();
    const fallbackModels = { implementation: "stored-fallback" };
    db.prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, 'first-account', 'ENG', ?, ?, ?, 1)`).run(snap.snapshotId,
      JSON.stringify({ stages: snap.stages, profiles: snap.profiles, fallbackModels }),
      JSON.stringify(snap.sources), JSON.stringify(snap.configRevisions));
    if (managed) db.prepare(`INSERT INTO review_fix_attempts
      (attempt_id, dispatch_id, mapping_key, installation_id, repository, pr_number, issue_scope,
       issue_id, owner, state, created_at, deadline_at, task_snapshot_json, finding_versions_json)
      VALUES ('first-account', 'first-account', 'ENG', '1', 'acme/widgets', 42, 'pr',
              'acme/widgets#42', 'first-account', 'prepared', 1, 60001, '{}', '[]')`).run();
    const attribution = claim("implementation", { model: "stored-fallback", ...overrides });
    const row = usage.normalizeInvocation(snap, { attribution }, undefined, fallbackModels)!;
    const rejected = managed && mismatches.length > 0;
    expect(usage.recordUsage("first-account", usage.toRecordedUsage({
      invocations: [{ attribution }], pushedCommits: [],
    }))).toBe(rejected ? 1 : 0);
    const stored = db.prepare("SELECT * FROM model_invocation_attribution WHERE dispatch_id = 'first-account'")
      .all() as { usage_json: string }[];
    expect(stored).toHaveLength(rejected ? 0 : 1);
    expect(row.mismatches).toEqual(mismatches);
    expect(row.attribution).toBe(mismatches.length ? "mismatch" : "verified");
    if (!rejected) {
      expect(stored[0]).toMatchObject({ model: "stored-fallback", provider: "openai", profile_id: "p-implementation" });
      expect(JSON.parse(stored[0]!.usage_json)).toMatchObject({
        attribution: "verified", mismatches: [], tokensIn: 100, tokensOut: 10, costUsd: 0.5,
      });
    }
  });

  it.each([
    { managed: true, mismatch: null, fallback: true, modelFallback: true },
    { managed: false, mismatch: null, fallback: true, modelFallback: true },
    { managed: true, mismatch: null, fallback: true },
    { managed: false, mismatch: null, fallback: true },
    { managed: true, mismatch: "model", fallback: true },
    { managed: true, mismatch: "profileId", fallback: true },
    { managed: true, mismatch: null, fallback: false },
    { managed: true, mismatch: "model", fallback: false },
    { managed: true, mismatch: "profileId", fallback: false },
    { managed: false, mismatch: "model", fallback: false },
    { managed: false, mismatch: "profileId", fallback: false },
  ] as const)("applies managed acceptance policy (managed=$managed, mismatch=$mismatch, fallback=$fallback)", async (testCase) => {
    const { managed, mismatch, fallback } = testCase;
    const modelFallback = "modelFallback" in testCase && testCase.modelFallback;
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"),
    } });
    const db = dedup.getDb();
    const dispatchId = "policy-dispatch";
    const fallbackAccount = {
      accountProfileId: "fallback-claude", profileRevision: 7,
      agent: "claude", provider: "anthropic", authMode: "claude-subscription", model: "claude-sonnet-4-6",
    };
    const policySnapshot = structuredClone(snap);
    if (modelFallback) {
      policySnapshot.stages.implementation.agent = "claude";
      policySnapshot.stages.implementation.provider = "anthropic";
      policySnapshot.profiles.implementation.agent = "claude";
      policySnapshot.profiles.implementation.provider = "anthropic";
      policySnapshot.profiles.implementation.authMode = "claude-subscription";
    }
    const fallbackClaim = fallback ? {
      profileId: fallbackAccount.accountProfileId, agent: fallbackAccount.agent as "claude",
      provider: fallbackAccount.provider as "anthropic", authMode: fallbackAccount.authMode as "claude-subscription",
      model: modelFallback ? "claude-authorized-fallback" : fallbackAccount.model,
    } : {};

    db.prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, ?, 'ENG', ?, ?, ?, 1)`).run(snap.snapshotId, dispatchId,
      JSON.stringify({ stages: policySnapshot.stages, profiles: policySnapshot.profiles, fallbackModels: { implementation: "claude-authorized-fallback" }, accountFallbacks: { implementation: [fallbackAccount] } }), JSON.stringify(snap.sources), JSON.stringify(snap.configRevisions));
    if (managed) {
      // Durable attempt ownership must enforce the policy even without an active admission.
      db.prepare(`INSERT INTO review_fix_attempts
        (attempt_id, dispatch_id, mapping_key, installation_id, repository, pr_number, issue_scope,
         issue_id, owner, state, created_at, deadline_at, task_snapshot_json, finding_versions_json)
        VALUES ('policy-attempt', ?, 'ENG', '1', 'acme/widgets', 42, 'pr',
                'acme/widgets#42', 'policy-attempt', 'prepared', 1, 60001, '{}', '[]')`).run(dispatchId);
    }
    const overrides = mismatch ? { [mismatch]: "different-selection" } : {};
    // Distinct ids exercise both the invocation list and the legacy attribution path.
    const input = usage.toRecordedUsage({
      invocations: [{ attribution: claim("implementation", { ...fallbackClaim, ...overrides, invocationId: "policy-list" }) }],
      attribution: claim("implementation", { ...fallbackClaim, ...overrides, invocationId: "policy-legacy" }),
      pushedCommits: [],
    });
    expect(input.listWhole).toBe(true);
    const rejected = managed && mismatch !== null;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const rows = () => db.prepare("SELECT * FROM model_invocation_attribution WHERE dispatch_id = ? ORDER BY rowid")
        .all(dispatchId) as { invocation_id: string; model: string; profile_id: string; usage_json: string }[];
      const report = () => db.prepare("SELECT invocations_complete FROM dispatch_job_report WHERE dispatch_id = ?").get(dispatchId);
      expect(usage.recordUsage(dispatchId, input)).toBe(rejected ? 2 : 0);
      const stored = rows();
      expect(stored.map((row) => row.invocation_id)).toEqual(rejected ? [] : ["policy-list", "policy-legacy"]);
      for (const row of stored) {
        expect(row).toMatchObject(fallback && mismatch === null ? {
          agent: "claude", provider: "anthropic", auth_mode: "claude-subscription",
          model: modelFallback ? "claude-authorized-fallback" : fallbackAccount.model, profile_id: fallbackAccount.accountProfileId, profile_revision: 7,
        } : { model: snap.stages.implementation.model, profile_id: snap.profiles.implementation.id });
        expect(JSON.parse(row.usage_json)).toMatchObject({
          attribution: mismatch ? "mismatch" : "verified",
          mismatches: mismatch ? [mismatch] : [],
          tokensIn: 100, tokensOut: 10, costUsd: 0.5,
        });
      }
      expect(report()).toEqual({ invocations_complete: rejected ? 0 : 1 });
      expect(usage.recordUsage(dispatchId, JSON.parse(JSON.stringify(input)))).toBe(rejected ? 2 : 0);
      expect(rows()).toEqual(stored);
      expect(report()).toEqual({ invocations_complete: rejected ? 0 : 1 });
    } finally {
      warn.mockRestore();
    }
  });

  it("stores capped lists without marking them complete", async () => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"),
    } });
    const db = dedup.getDb();
    db.prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, ?, 'ENG', ?, ?, ?, 1)`).run(snap.snapshotId, "capped-dispatch",
      JSON.stringify({ stages: snap.stages, profiles: snap.profiles }), JSON.stringify(snap.sources), JSON.stringify(snap.configRevisions));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const capped = usage.toRecordedUsage({ invocations: Array.from({ length: INVOCATION_RECORDS_MAX + 1 }, (_, i) => ({
      attribution: claim("review", { invocationId: `capped-${i}` }),
    })) });
    expect(capped.records).toHaveLength(INVOCATION_RECORDS_MAX);
    expect(capped.listWhole).toBe(false);
    expect(JSON.parse(JSON.stringify(capped))).toEqual(capped);
    expect(warn).toHaveBeenCalledWith("[runner-callback] Dropped 1 invalid invocation record(s)");
    expect(usage.recordUsage("capped-dispatch", JSON.parse(JSON.stringify(capped)))).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM model_invocation_attribution WHERE dispatch_id = ?").get("capped-dispatch"))
      .toEqual({ count: INVOCATION_RECORDS_MAX });
    expect(db.prepare("SELECT invocations_complete FROM dispatch_job_report WHERE dispatch_id = ?").get("capped-dispatch"))
      .toBeUndefined();
    warn.mockRestore();
  });

  it("persists empty pushed commits distinctly from absent commits", async () => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"),
    } });
    for (const [dispatchId, body, expected] of [
      ["absent-commits", { invocations: [] }, null],
      ["empty-commits", { invocations: [], pushedCommits: [] }, "[]"],
    ] as const) {
      const projection = usage.toRecordedUsage(body);
      expect(projection.pushedCommits).toEqual(expected === null ? null : []);
      expect(JSON.parse(JSON.stringify(projection))).toEqual(projection);
      expect(usage.recordUsage(dispatchId, JSON.parse(JSON.stringify(projection)))).toBe(0);
      expect(dedup.getDb().prepare("SELECT pushed_shas_json FROM dispatch_job_report WHERE dispatch_id = ?").get(dispatchId))
        .toEqual({ pushed_shas_json: expected });
    }
  });

  it.each(["implementation", "gap-analysis", "kg-refresh"] as const)("stores snapshotless %s calls without trusting claimed configuration", async (phase) => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup, log } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"), log: () => import("../log.js"),
    } });
    log.appendLog({ dispatchId: "kg-legacy", issueId: "kg-refresh", phase });
    log.appendLog({ dispatchId: "other-legacy", issueId: "kg-refresh", phase: "planning" });
    const input = usage.toRecordedUsage({ attribution: claim("implementation"), invocations: [
      { attribution: claim("implementation"), cacheReadTokens: 0, attempts: 2 },
      { attribution: claim("review", { usage: null }) },
    ], openrouterGenerations: [{ invocationId: "inv-implementation", generationIds: ["gen-kg"] }], failureCode: "INVOCATION_TIMEOUT" });
    expect(usage.recordUsage("kg-legacy", input)).toBe(0);
    const rows = dedup.getDb().prepare("SELECT * FROM model_invocation_attribution WHERE dispatch_id = ? ORDER BY rowid");
    const before = rows.all("kg-legacy");
    expect(before).toMatchObject([
      { invocation_id: "inv-review", snapshot_id: null, config_revision_id: null, profile_id: "unconfigured", auth_mode: "unknown" },
      { invocation_id: "inv-implementation", status: "timed_out", snapshot_id: null },
    ]);
    expect(JSON.parse((before[1] as { usage_json: string }).usage_json)).toMatchObject({ attempts: 2, cacheReadTokens: 0, attribution: "absent", openrouterGenerations: ["gen-kg"] });
    expect(usage.recordUsage("kg-legacy", JSON.parse(JSON.stringify(input)))).toBe(0);
    expect(rows.all("kg-legacy")).toEqual(before);
    expect(usage.recordUsage("other-legacy", input)).toBe(1);
    expect(rows.all("other-legacy")).toEqual([]);
    expect(dedup.getDb().prepare("SELECT * FROM run_agent_config_snapshots").all()).toEqual([]);
    expect(dedup.getDb().prepare("SELECT invocations_complete FROM dispatch_job_report WHERE dispatch_id = ?").get("kg-legacy"))
      .toEqual({ invocations_complete: 1 });
  });

  it.each(["implementation", "gap-analysis"] as const)("serves whole and incomplete legacy %s usage", async (phase) => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup, accounting } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"),
      accounting: () => import("../job-accounting.js"),
    } });
    const db = dedup.getDb();
    for (const [index, kind] of ["whole", "dropped", "incremental"].entries()) {
      const dispatchId = `00000000-0000-0000-0000-00000000000${index}`;
      db.prepare(`INSERT INTO dispatch_log (issue_id, dispatch_id, phase, dispatched_at, completed_at)
        VALUES ('legacy', ?, ?, 1, 2)`).run(dispatchId, phase);
      const input = usage.toRecordedUsage({ invocations: [
        { attribution: claim("implementation", { invocationId: `call-${index}-a` }) },
        { attribution: claim("review", { invocationId: `call-${index}-b` }) },
      ], ...(kind === "dropped" ? { invocationsDropped: 1 } : {}) });
      if (kind === "incremental") input.listWhole = false;
      expect(usage.recordUsage(dispatchId, input)).toBe(0);
      const rows = () => db.prepare("SELECT * FROM model_invocation_attribution WHERE dispatch_id = ? ORDER BY rowid").all(dispatchId);
      const stored = rows();
      expect(stored).toHaveLength(2);
      for (const row of stored as { usage_json: string }[]) {
        expect(row).toMatchObject({ snapshot_id: null, config_revision_id: null,
          profile_id: "unconfigured", profile_revision: 1, auth_mode: "unknown" });
        expect(JSON.parse(row.usage_json)).toMatchObject({ attribution: "absent", mismatches: [] });
        expect(JSON.stringify(row)).not.toMatch(/snap-1|p-implementation|p-review/);
      }
      expect(usage.recordUsage(dispatchId, input)).toBe(0);
      expect(rows()).toEqual(stored);
      const record = accounting.listJobAccounting({ includeUnsettled: true }).records.find((r) => r.dispatchId === dispatchId)!;
      expect(record.usage).toBe(kind === "whole" ? "reported" : "partial");
      expect(record.invocations).toHaveLength(2);
    }
  });

  it.each([
    { phase: "planning", managed: false, storedSnapshot: false },
    { phase: "review-fix", managed: false, storedSnapshot: false },
    { phase: "review-fix", managed: true, storedSnapshot: false },
    { phase: "implementation", managed: true, storedSnapshot: false },
    { phase: null, managed: false, storedSnapshot: false },
    { phase: "implementation", managed: false, storedSnapshot: true },
  ])("rejects snapshotless usage for $phase (managed=$managed, storedSnapshot=$storedSnapshot)", async ({ phase, managed, storedSnapshot }) => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"),
    } });
    const db = dedup.getDb();
    const dispatchId = "rejected-legacy";
    if (phase) db.prepare(`INSERT INTO dispatch_log (issue_id, dispatch_id, phase, dispatched_at)
      VALUES ('legacy', ?, ?, 1)`).run(dispatchId, phase);
    if (managed) db.prepare(`INSERT INTO review_fix_attempts
      (attempt_id, dispatch_id, mapping_key, installation_id, repository, pr_number, issue_scope,
       issue_id, owner, state, created_at, deadline_at, task_snapshot_json, finding_versions_json)
      VALUES ('legacy-attempt', ?, 'ENG', '1', 'acme/widgets', 42, 'pr',
              'acme/widgets#42', 'legacy-attempt', 'prepared', 1, 60001, '{}', '[]')`).run(dispatchId);
    if (storedSnapshot) db.prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES ('broken-snapshot', ?, 'ENG', '{}', '{}', '{}', 1)`).run(dispatchId);
    expect(usage.recordUsage(dispatchId, usage.toRecordedUsage({
      invocations: [{ attribution: claim("implementation") }],
    }))).toBe(1);
    expect(db.prepare("SELECT * FROM model_invocation_attribution").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM dispatch_job_report").all()).toEqual([]);
  });

  it("marks only whole lists complete, allowing empty lists without a snapshot", async () => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"),
    } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cases = [
      { body: {}, complete: false, mismatched: 0 },
      { body: { invocations: [] }, complete: true, mismatched: 0 },
      { body: { invocations: [], invocationsDropped: 1 }, complete: false, mismatched: 0 },
      { body: { invocations: [{}] }, complete: false, mismatched: 0 },
      { body: { invocations: [{ attribution: claim("review") }] }, complete: false, mismatched: 1 },
    ];
    for (const [i, c] of cases.entries()) {
      const dispatchId = `completeness-${i}`;
      expect(usage.recordUsage(dispatchId, usage.toRecordedUsage(c.body))).toBe(c.mismatched);
      const row = dedup.getDb().prepare("SELECT invocations_complete FROM dispatch_job_report WHERE dispatch_id = ?").get(dispatchId);
      expect(row ?? null).toEqual(c.complete ? { invocations_complete: 1 } : null);
    }
    warn.mockRestore();
  });

});


describe("timeout id result projection", () => {
  it.each([undefined, null, {}, "secret", [null, "sk-syntheticsecret", "bad id"]].map(value => [value]))("drops malformed input by count: %j", value => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const dropped = value == null ? 0 : Array.isArray(value) ? 3 : 1;
      expect(sanitizeTimedOutInvocations(value)).toEqual({ valid: [], dropped });
      expect(toRecordedUsage({ timedOutInvocations: value })).not.toHaveProperty("timedOutInvocations");
      expect(warn.mock.calls).toEqual(dropped ? [[`[runner-callback] Dropped ${dropped} invalid timed-out invocation id(s)`]] : []);
    } finally { warn.mockRestore(); }
  });
  it("deduplicates before the 200 unique id cap, counting only invalid and overflow entries", () => {
    const ids = Array.from({ length: 200 }, (_, i) => `inv-${i}`);
    expect(sanitizeTimedOutInvocations([ids[0], ...ids, ids[0], "inv-overflow", "inv-overflow", null])).toEqual({ valid: ids, dropped: 2 });
    expect(JSON.parse(JSON.stringify(toRecordedUsage({ timedOutInvocations: ids })))).toMatchObject({ timedOutInvocations: ids });
  });
  it.each([[true, false], [false, false], [true, true], [false, true]])("stores only the listed call as timed_out in an approved result (snapshot=%s, legacy=%s)", async (configured, legacy) => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup, log } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"), log: () => import("../log.js"),
    } });
    const db = dedup.getDb();
    log.appendLog({ dispatchId: "approved-timeout", issueId: "issue", phase: "implementation" });
    if (configured) db.prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, ?, 'ENG', ?, ?, ?, 1)`).run(snap.snapshotId, "approved-timeout",
      JSON.stringify({ stages: snap.stages, profiles: snap.profiles }), JSON.stringify(snap.sources), JSON.stringify(snap.configRevisions));
    const input = usage.toRecordedUsage({
      ...(legacy ? { attribution: claim("implementation", { outcome: "error" }) } : {}),
      invocations: [
      { attribution: claim("implementation", { outcome: "error" }) }, { attribution: claim("review") },
    ], timedOutInvocations: ["inv-implementation", "unmatched-id"] });
    expect(input.timedOut).toBe(false);
    expect(usage.recordUsage("approved-timeout", input)).toBe(0);
    expect(db.prepare("SELECT invocation_id, status FROM model_invocation_attribution ORDER BY invocation_id").all()).toEqual([
      { invocation_id: "inv-implementation", status: "timed_out" }, { invocation_id: "inv-review", status: "succeeded" },
    ]);
  });
});

describe("call details storage", () => {
  const DETAILS = {
    kind: "in-loop-review",
    turns: 4,
    durationMs: 1234,
    requestUsage: [[100, 20, 5, 10], [50, 0, 0, 5]],
  };
  const OTHER_DETAILS = { kind: "implement", turns: 9, durationMs: 999, requestUsage: [[1, 0, 0, 1]] };
  type Db = ReturnType<typeof import("../dedup.js").getDb>;
  const insertSnapshot = (db: Db, dispatchId: string) =>
    db.prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, ?, 'ENG', ?, ?, ?, 1)`).run(snap.snapshotId, dispatchId,
      JSON.stringify({ stages: snap.stages, profiles: snap.profiles }), JSON.stringify(snap.sources), JSON.stringify(snap.configRevisions));

  it("stores details once for a configured call and never replaces them on a later delivery", async () => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"),
    } });
    const db = dedup.getDb();
    insertSnapshot(db, "details-configured");
    const attribution = claim("implementation");
    const stored = (invocationId: string) => {
      const row = db.prepare("SELECT usage_json FROM model_invocation_attribution WHERE dispatch_id = ? AND invocation_id = ?")
        .get("details-configured", invocationId) as { usage_json: string };
      return { row, usage: JSON.parse(row.usage_json) as Record<string, unknown> };
    };

    // Live-like delivery: one record per call, no legacy attribution, and not the whole list.
    const live = {
      ...usage.toRecordedUsage({ invocations: [
        { attribution, cacheReadTokens: 3, attempts: 2, details: DETAILS },
        { attribution: claim("review"), cacheReadTokens: null, attempts: 1 },
      ] }),
      listWhole: false,
    };
    expect(usage.recordUsage("details-configured", live)).toBe(0);
    expect(stored("inv-implementation").usage).toMatchObject(DETAILS);
    expect(stored("inv-review").usage).toMatchObject({ kind: null, turns: null, durationMs: null, requestUsage: null });

    // A conflicting repeat without a timeout stores nothing new.
    expect(usage.recordUsage("details-configured", usage.toRecordedUsage({
      invocations: [{ attribution, details: OTHER_DETAILS }],
    }))).toBe(0);
    expect(stored("inv-implementation").usage).toMatchObject(DETAILS);

    // The final delivery classifies the call timed out but still may not replace its usage.
    expect(usage.recordUsage("details-configured", usage.toRecordedUsage({
      attribution,
      invocations: [{ attribution, details: OTHER_DETAILS }],
      failureCode: "INVOCATION_TIMEOUT",
    }))).toBe(0);
    expect(db.prepare("SELECT status FROM model_invocation_attribution WHERE dispatch_id = ? AND invocation_id = ?")
      .get("details-configured", "inv-implementation")).toEqual({ status: "timed_out" });
    expect(stored("inv-implementation").usage).toMatchObject(DETAILS);
    expect(stored("inv-implementation").usage).not.toMatchObject(OTHER_DETAILS);
  });

  it("carries details through the matched legacy record and stores them unconfigured", async () => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup, log } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"), log: () => import("../log.js"),
    } });
    const db = dedup.getDb();
    insertSnapshot(db, "details-legacy-match");
    const attribution = claim("implementation");
    const usageJson = (dispatchId: string) => JSON.parse((db.prepare(
      "SELECT usage_json FROM model_invocation_attribution WHERE dispatch_id = ?").get(dispatchId) as { usage_json: string }).usage_json);

    // The legacy attribution and the list record share an id: the list loop skips it, so the
    // insert goes through the legacy store with the matched record's details.
    expect(usage.recordUsage("details-legacy-match", usage.toRecordedUsage({
      attribution,
      invocations: [{ attribution, cacheReadTokens: 0, attempts: 1, details: DETAILS }],
    }))).toBe(0);
    expect(usageJson("details-legacy-match")).toMatchObject(DETAILS);
    expect(db.prepare("SELECT COUNT(*) AS count FROM model_invocation_attribution WHERE dispatch_id = ?")
      .get("details-legacy-match")).toEqual({ count: 1 });

    // An eligible snapshotless dispatch stores them the same way, with the rest null.
    log.appendLog({ dispatchId: "details-unconfigured", issueId: "issue", phase: "implementation" });
    expect(usage.recordUsage("details-unconfigured", usage.toRecordedUsage({
      invocations: [{ attribution: claim("implementation", { invocationId: "inv-unconfigured" }), cacheReadTokens: 0, attempts: 1, details: DETAILS }],
    }))).toBe(0);
    expect(usageJson("details-unconfigured")).toMatchObject({ ...DETAILS, attribution: "absent" });
  });

  it("stores providerUse only when supplied and never replaces it on a later delivery", async () => {
    const { testDb } = await import("./helpers/test-db.js");
    const { modules: { usage, dedup } } = await testDb({ modules: {
      usage: () => import("../agent-usage.js"), dedup: () => import("../dedup.js"),
    } });
    const db = dedup.getDb();
    insertSnapshot(db, "provider-use");
    const attribution = claim("implementation");
    const other = claim("implementation", { invocationId: "inv-no-provider" });
    const providerUse = [{
      provider: "Wafer", status: 200, error: null, recovered: false, calls: 1,
      generationId: null, tokensIn: 10, tokensOut: 2, costUsd: 0.01, generationMs: 5,
    }];
    const stored = (invocationId: string) => JSON.parse((db.prepare(
      "SELECT usage_json FROM model_invocation_attribution WHERE dispatch_id = ? AND invocation_id = ?")
      .get("provider-use", invocationId) as { usage_json: string }).usage_json) as Record<string, unknown>;

    expect(usage.recordUsage("provider-use", usage.toRecordedUsage({ invocations: [
      { attribution, cacheReadTokens: 0, attempts: 1, details: { ...DETAILS, providerUse } },
      { attribution: other, cacheReadTokens: 0, attempts: 1, details: DETAILS },
    ] }))).toBe(0);

    expect(stored("inv-implementation").providerUse).toEqual(providerUse);
    expect(stored("inv-implementation")).toMatchObject(DETAILS);
    // Absent is omitted, not stored as null.
    expect(stored("inv-no-provider")).not.toHaveProperty("providerUse");
    expect(stored("inv-no-provider")).toMatchObject(DETAILS);

    // A later delivery, including the timeout upgrade, never replaces the first rows.
    expect(usage.recordUsage("provider-use", usage.toRecordedUsage({
      attribution,
      invocations: [{ attribution, details: { ...DETAILS, providerUse: [{ ...providerUse[0], calls: 9 }] } }],
      failureCode: "INVOCATION_TIMEOUT",
    }))).toBe(0);
    expect(stored("inv-implementation").providerUse).toEqual(providerUse);
    expect(db.prepare("SELECT status FROM model_invocation_attribution WHERE dispatch_id = ? AND invocation_id = ?")
      .get("provider-use", "inv-implementation")).toEqual({ status: "timed_out" });
  });
});
