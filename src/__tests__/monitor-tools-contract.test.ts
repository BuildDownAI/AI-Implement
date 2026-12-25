// Real-route recordings copied by Control-Plane. Regenerate deliberately with:
// UPDATE_CONTRACT_FIXTURES=1 npx vitest run src/__tests__/monitor-tools-contract.test.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type * as DedupModule from "../dedup.js";
import { GetFleetReportArgsSchema, GetTenantHealthArgsSchema } from "../restate/tools.js";
import { testDb } from "./helpers/test-db.js";
import { checkExchange, recordExchange, type Exchange } from "./contract-recorder.js";

import { makeStageAgentDefaults, makeStageAgentProfile } from "./helpers/builders.js";

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;
let dedup: typeof DedupModule;

beforeEach(async () => {
  ({ modules: { dedup } } = await testDb({ modules: { dedup: () => import("../dedup.js") } }));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("KG_SOURCE_REPO", "");
  vi.stubEnv("KG_EMBEDDINGS_DEGRADED", "");
  vi.stubEnv("RUNNER_MODE", "default");
  const { setRestateStatus } = await import("../restate/status.js");
  setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } });
  const { sidecarHealth } = await import("../kg-provider.js");
  Object.assign(sidecarHealth, { reachable: true, toolsListed: true, lastError: null, checkedAt: NOW });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function payload(recorded: Exchange) {
  expect(recorded.response.status).toBe(200);
  expect(recorded.response.body.isError).toBeFalsy();
  return JSON.parse(recorded.response.body.content[0].text);
}

describe("recorded get_tenant_health exchanges", () => {
  it.each(["healthy", "degraded", "stage-agents", "setup-checks"])("%s", async (scenario) => {
    vi.stubEnv("KG_EMBEDDINGS_DEGRADED", scenario === "degraded" ? "1" : "");
    if (scenario === "stage-agents") {
      const store = await import("../agent-config-store.js");
      store.saveAccountProfileRevision(makeStageAgentProfile());
      store.setOrchestratorDefaults(makeStageAgentDefaults());
      store.setProjectConfigured("AII", true);
      dedup.getDb().prepare("INSERT INTO mappings (team_key, owner, repo, workflow_file, default_branch) VALUES (?, 'acme', 'widgets', 'claude.yml', 'main')").run("BDS");
      dedup.getDb().prepare("INSERT INTO mappings (team_key, owner, repo, workflow_file, default_branch) VALUES (?, 'acme', 'widgets', 'claude.yml', 'main')").run("AII");
    }
    const { SetupChecks, SETUP_CHECKS_KEY } = await import("../restate/setup-checks.js");
    const storedRun = {
      checkedAt: NOW,
      results: [
        { id: "restate", title: "Restate engine", group: "orchestrator", tier: "core", onAdminPath: true, state: "pass", detail: "ready" },
        { id: "kg.snapshot", title: "Knowledge graph snapshot", group: "kg", tier: "feature", onAdminPath: false, state: "warn", detail: "old", fix: "refresh" },
        { id: "tracker.linear.team-access", title: "Linear team access", group: "tracker", tier: "core", onAdminPath: false, project: "AII", state: "fail", detail: "no access", fix: "grant" },
      ],
    };
    const get = vi.fn(async () => (scenario === "setup-checks" ? storedRun : null));
    const recorded = await recordExchange("get_tenant_health", { args: {} }, {
      objectClient: (definition, key) => {
        expect(definition).toBe(SetupChecks);
        expect(key).toBe(SETUP_CHECKS_KEY);
        return { get };
      },
    });
    expect(get).toHaveBeenCalledOnce();
    expect(payload(recorded).kgDegraded).toBe(scenario === "degraded");
    if (scenario === "setup-checks") {
      expect(payload(recorded).setupChecks.rows.map((r: { state: string; project?: string }) => [r.state, r.project])).toStrictEqual([["pass", undefined], ["warn", undefined], ["fail", "AII"]]);
    }
    checkExchange("get_tenant_health", scenario, recorded);
  });
});

const providerRow = (provider: string) => ({
  provider, status: 200, error: null, recovered: false, calls: 1, generationId: null,
  tokensIn: null, tokensOut: null, costUsd: null, generationMs: null,
});

async function seedFleet() {
  const insert = dedup.getDb().prepare(`INSERT INTO dispatch_log
    (issue_id, issue_identifier, repo, dispatched_at, phase, status, dispatch_id, completed_at)
    VALUES (?, ?, 'acme/widgets', ?, 'implementation', ?, ?, ?)`);
  // No pass/cost measurements: preserve nulls rather than inventing zeroes.
  for (const [age, status] of [[2, "completed"], [14, "failed"], [31, "completed"]] as const) {
    insert.run(`issue-${age}`, `AII-${age}`, NOW - age * DAY, status, `dispatch-${age}`, NOW - age * DAY + 1000);
    dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, 'implementation', 'test', 1, 'codex', 'openai', 'model-a', 'test', 'succeeded', 1, ?)`)
      .run(`call-${age}`, `dispatch-${age}`, JSON.stringify({ tokensIn: 100, tokensOut: 10, costUsd: 0.5, costStatus: "reported",
        providerUse: age === 2 ? [
          { ...providerRow("Mistral"), status: 429, error: "rate limited", recovered: true },
          { ...providerRow("Mistral"), status: 503, error: "provider unavailable" },
          { ...providerRow("Baseten"), tokensIn: 100, tokensOut: 10, costUsd: 0.5, generationMs: 400 },
        ] : age === 14 ? [{ ...providerRow("Mistral"), tokensIn: 100, tokensOut: 10, costUsd: 0.5, generationMs: 250 }] : undefined }));
  }
  for (const [row, model, issue] of [["first", "model-a", "a"], ["second", "model-b", "b"], ["first", "fallback", "moved"]] as const) {
    const dispatchId = `ab-${issue}`;
    dedup.getDb().prepare(`INSERT INTO dispatch_log
      (issue_id, repo, dispatched_at, phase, status, dispatch_id, completed_at)
      VALUES (?, 'acme/experiment', ?, 'implementation', 'completed', ?, ?)`)
      .run(issue, NOW - DAY, dispatchId, NOW - DAY + 500);
    const stages = Object.fromEntries(["planning", "implementation", "review"].map(stage => [stage, {
      agent: "codex", provider: "openai", model: row === "first" ? "model-a" : "model-b",
      accountProfileId: "profile", invocationTimeoutMs: 1000,
    }]));
    const sources = Object.fromEntries(Object.entries(stages).map(([stage, selection]) =>
      [stage, Object.fromEntries(Object.keys(selection).map(field => [field, "project"]))]));
    const profiles = Object.fromEntries(Object.keys(stages).map(stage => [stage, {
      id: "profile", identity: "profile", revision: 1, agent: "codex", provider: "openai", authMode: "openai-api-key",
    }]));
    const revision = { configRevisionId: "revision", revision: 1 };
    dedup.getDb().prepare(`INSERT INTO run_agent_config_snapshots
      (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
      VALUES (?, ?, 'experiment', ?, ?, ?, ?)`)
      .run(dispatchId, dispatchId, JSON.stringify({ stages, profiles,
        selection: { implementation: { chosen: row === "first" ? 0 : 1 }, ...(issue === "b" ? { review: { chosen: 1 } } : {}) },
        abTests: [{ stage: "implementation", row, issueId: issue }, ...(issue === "b" ? [{ stage: "review", row, issueId: issue }] : [])] }),
        JSON.stringify(sources), JSON.stringify({ orchestratorDefault: revision, project: revision }), NOW - DAY);
    dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, ?, 'implementation', 'profile', 1, 'codex', 'openai', ?, 'test', 'succeeded', ?, ?)`)
      .run(dispatchId, dispatchId, model, NOW - DAY, JSON.stringify({ kind: "implement", tokensIn: 100, tokensOut: 10, costUsd: 1, costStatus: "reported" }));
    // The review check runs on the other row's model and does not move issue b.
    if (issue === "b") dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES ('ab-b-check', 'ab-b', 'review', 'profile', 1, 'codex', 'openai', 'model-a', 'test', 'succeeded', ?, ?)`)
      .run(NOW - DAY, JSON.stringify({ kind: "post-push:review-check", tokensIn: 30, tokensOut: 4, costUsd: 0.5, costStatus: "reported" }));
    if (issue === "a") dedup.getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES ('ab-a-fix', 'ab-a', 'implementation', 'profile', 1, 'codex', 'openai', 'model-a', 'test', 'succeeded', ?, ?)`)
      .run(NOW - DAY, JSON.stringify({ kind: "post-push-fix", tokensIn: 20, tokensOut: 3, cacheReadTokens: 2, cacheCreationTokens: 0 }));
  }

  // Exercise the cross-repo escape-rate rule, including a window with only
  // excluded captures. The 30-day window measures 1 escape / 2 approvals;
  // the seven-day window has legacy, unapproved and gone rows only.
  const { recordMergeForCapture } = await import("../merge-capture.js");
  for (const [prNumber, issueId, rule, approval, escaped] of [
    [1, "issue-14", 2, NOW - 14 * DAY, 1],
    [2, "issue-14", 3, NOW - 14 * DAY, 0],
    [3, "issue-2", null, NOW - 2 * DAY, 1],
    [4, "issue-2", 1, NOW - 2 * DAY, 1],
    [5, "issue-2", 3, null, 1],
    [6, "issue-2", 3, null, 0],
    [7, "issue-31", 3, NOW - 31 * DAY, 1],
  ] as const) {
    recordMergeForCapture({ repo: "acme/widgets", prNumber, issueId });
    dedup.getDb().prepare(`UPDATE pr_merge_capture
      SET capture_rule = ?, approval_ts = ?, review_escape = ?
      WHERE repo = 'acme/widgets' AND pr_number = ?`).run(rule, approval, escaped, prNumber);
  }

  // One A/B issue carries a small size, so the recording exercises a bySize part
  // that is not unknown. It stays unapproved, leaving the escape-rate fixtures alone.
  recordMergeForCapture({ repo: "acme/experiment", prNumber: 8, issueId: "a" });
  dedup.getDb().prepare(`UPDATE pr_merge_capture
    SET merged_at = ?, additions = 40, deletions = 20, changed_files = 2
    WHERE repo = 'acme/experiment' AND pr_number = 8`).run(NOW - DAY);
}

describe("recorded get_fleet_report exchanges", () => {
  it.each([
    { scenario: "default-days", args: {}, jobs: 2, escapeRate: 0.5 },
    { scenario: "seven-days", args: { days: 7 }, jobs: 1, escapeRate: null },
  ])("$scenario", async ({ scenario, args, jobs, escapeRate }) => {
    await seedFleet();
    const recorded = await recordExchange("get_fleet_report", { args }, {
      objectClient: () => ({
        current: async () => ({
          prices: [{ model: "model-a", inputUsd: "0.001", outputUsd: "0.002", cacheReadUsd: "0", cacheWriteUsd: "0" }],
        }),
      }),
    });
    expect(payload(recorded).escapeRate).toBe(escapeRate);
    expect(payload(recorded).byModel).toHaveLength(4);
    const providers = payload(recorded).byProvider as Array<{ model: string; provider: string; calls: number; failedCalls: number; recoveredCalls: number }>;
    const mistral = providers.find(p => p.model === "model-a" && p.provider === "Mistral")!;
    expect(mistral).toMatchObject({ failedCalls: 2, recoveredCalls: 1, calls: jobs === 2 ? 3 : 2 });
    expect(providers.filter(p => p.model === "model-a").map(p => p.provider).sort()).toEqual(["Baseten", "Mistral"]);
    expect(payload(recorded).byModel.find((model: { model: string }) => model.model === "model-a").listPriceCostUsd).not.toBeNull();
    expect(payload(recorded).abTest).toMatchObject([{ projectKey: "experiment", stage: "implementation", first: { issues: 2, movedIssues: 1, jobs: 1, costUsd: 1 }, second: { issues: 1, movedIssues: 0, jobs: 1, costUsd: 1 } },
      { projectKey: "experiment", stage: "review", first: { issues: 0, movedIssues: 0, jobs: 0 },
        second: { issues: 1, movedIssues: 0, jobs: 1, stageJobs: 1, costUsd: 0.5, tokensIn: 30, tokensOut: 4 } }]);
    // Every recorded group carries all four parts, and one part is not unknown.
    const abTests = payload(recorded).abTest as Array<{
      projectKey: string; stage: string;
      first: {
        bySize: Record<string, { issues: number; jobs: number; costUsd: number | null }>;
        selections: Array<{ results: Record<string, unknown> }>;
      };
      second: {
        bySize: Record<string, { issues: number; jobs: number; costUsd: number | null }>;
        selections: Array<{ results: Record<string, unknown> }>;
      };
    }>;
    const resultKeys = [
      "issues", "stageJobs", "stageAvgDurationMs", "jobs", "oneShotPct", "approvedJobs",
      "approvedPct", "avgPasses", "avgDurationMs", "stoppedJobs", "costUsd",
      "estimatedCostUsd", "tokensIn", "tokensOut",
    ].sort();
    for (const entry of abTests) {
      expect(Object.keys(entry.first.bySize)).toEqual(["small", "medium", "large", "unknown"]);
      expect(Object.keys(entry.second.bySize)).toEqual(["small", "medium", "large", "unknown"]);
      // Every recorded selection carries its own figures with exactly these keys.
      for (const selection of [...entry.first.selections, ...entry.second.selections]) {
        expect(Object.keys(selection.results).sort()).toEqual(resultKeys);
      }
    }
    // The implementation groups have one selection each; the review group's second has one.
    expect(abTests[0]!.first.selections).toHaveLength(1);
    expect(abTests[0]!.second.selections).toHaveLength(1);
    expect(abTests[1]!.second.selections).toHaveLength(1);
    const implementationFirst = abTests.find(entry => entry.projectKey === "experiment" && entry.stage === "implementation")!.first;
    expect(implementationFirst.bySize.small).toMatchObject({ issues: 1, jobs: 1, costUsd: 1 });
    expect(implementationFirst.bySize.unknown).toMatchObject({ issues: 0, jobs: 0 });
    expect(payload(recorded).byRepo).toEqual([{
      repo: "acme/widgets", jobs, issues: jobs, completed: 1, failed: jobs - 1,
      merged: 0, avgPasses: null, costUsd: jobs === 2 ? 1 : 0.5, estimatedCostUsd: null,
    }, { repo: "acme/experiment", jobs: 3, issues: 3, completed: 3, failed: 0, merged: 0, avgPasses: null, costUsd: 3.5, estimatedCostUsd: 0.024 }]);
    checkExchange("get_fleet_report", scenario, recorded);
  });

  it("invalid-args", async () => {
    const recorded = await recordExchange("get_fleet_report", { args: { days: "7" } });
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toContain("400");
    checkExchange("get_fleet_report", "invalid-args", recorded);
  });
});

for (const [tool, schema] of [
  ["get_tenant_health", GetTenantHealthArgsSchema],
  ["get_fleet_report", GetFleetReportArgsSchema],
] as const) {
  describe(`${tool} args.schema.json`, () => {
    it("matches the handler's zod input", () => {
      const dir = new URL(`../../docs/contracts/${tool}/`, import.meta.url);
      const file = new URL("args.schema.json", dir);
      const text = `${JSON.stringify(z.toJSONSchema(schema), null, 2)}\n`;
      if (process.env.UPDATE_CONTRACT_FIXTURES === "1") {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, text);
        return;
      }
      const hint = "Regenerate with UPDATE_CONTRACT_FIXTURES=1 npx vitest run src/__tests__/monitor-tools-contract.test.ts, and tell the control plane: it copies these files.";
      if (!existsSync(file)) throw new Error(`${tool}/args.schema.json is missing. ${hint}`);
      expect(readFileSync(file, "utf8"), hint).toBe(text);
    });
  });
}
