import { callTool } from "../restate/tools-client.js";
import { systemCaller } from "../mcp-identity.js";
import { getDb } from "../dedup.js";
import type * as restate from "@restatedev/restate-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { checkOpenRouterCosts } from "../openrouter-costs.js";
import { checkOpenRouterCostsTool, setOpenRouterCostCredentialDeps } from "../restate/tools.js";
import { createModelAuthRuntime } from "../model-auth-runtime.js";
import { saveAccountProfileRevision } from "../agent-config-store.js";
import { makeStageAgentProfile } from "./helpers/builders.js";
import { fakeFetch, hangUntilAborted, stubAbortTimeout } from "./helpers/fake-fetch.js";
import { testDb } from "./helpers/test-db.js";

const KEY = "SENTINEL-OPENROUTER-ACCOUNT-KEY";
const BODY = "SENTINEL-RESPONSE-BODY";
afterEach(() => { setOpenRouterCostCredentialDeps(null); vi.restoreAllMocks(); });

async function fixture() {
  await testDb({ mode: "memory" });
  for (const revision of [1, 2]) saveAccountProfileRevision({ ...makeStageAgentProfile(),
    profileId: "cost-test", revision, provider: "openrouter", authMode: "openrouter-api-key",
    metadata: { credentialRef: `model-account:cost-test-${revision}` },
  });
  const credentials = createModelAuthRuntime({ config: { githubAppId: "", githubAppPrivateKey: "", sessionImage: "" } }).credentials;
  credentials.resolveProtectedSecret = ref => ref.endsWith("2") ? `${KEY}-2` : KEY;
  function row(id: string, cost: unknown, ids?: string[], profile = "cost-test", revision = 1) {
    getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
      VALUES (?, 'dispatch', 'implementation', ?, ?, 'claude', 'openrouter', 'test-model', 'openrouter-api-key', 'succeeded', 1, ?)`)
      .run(id, profile, revision, JSON.stringify({ costUsd: cost, ...(ids ? { openrouterGenerations: ids } : {}) }));
  }
  return { row, credentials };
}

it("compares exact decimals, signed differences, revisions and dispatch totals; excludes rows without ids", async () => {
  const { row, credentials } = await fixture();
  row("a", 0.3, ["gen-1", "gen-2"]);
  row("b", "0.300000000000000001", ["gen-3"], "cost-test", 2);
  row("c", 100);
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url, headers }) => {
    const id = url.searchParams.get("id");
    expect(headers.get("authorization")).toBe(`Bearer ${id === "gen-3" ? `${KEY}-2` : KEY}`);
    return { json: { data: { total_cost: id === "gen-1" ? 0.1 : 0.2 } } };
  } });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(result.invocations).toEqual([
    { invocationId: "a", model: "test-model", storedCostUsd: "0.3", openrouterCostUsd: "0.3", differenceUsd: "0", ids: ["gen-1", "gen-2"], fields: { usageUsd: null, byok: 0 }, status: "match" },
    { invocationId: "b", model: "test-model", storedCostUsd: "0.300000000000000001", openrouterCostUsd: "0.2", differenceUsd: "-0.100000000000000001", ids: ["gen-3"], fields: { usageUsd: null, byok: 0 }, status: "differs" },
  ]);
  expect(result.totals).toEqual({ storedCostUsd: "0.600000000000000001", openrouterCostUsd: "0.5", differenceUsd: "-0.100000000000000001", complete: true });
});

it("sums usage and counts BYOK independently of total_cost", async () => {
  const { row, credentials } = await fixture();
  row("a", 0, ["gen-1", "gen-2"]);
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) => url.searchParams.get("id") === "gen-1"
    ? { json: { data: { total_cost: 0, usage: 0.000228, is_byok: false } } }
    : { json: { data: { total_cost: 0, usage: 2e-4, is_byok: true } } } });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(result.invocations[0]).toMatchObject({
    fields: { usageUsd: "0.000428", byok: 1 }, openrouterCostUsd: "0", status: "match",
  });
});

it("reports null usage when any successful reply lacks a valid usage value", async () => {
  const { row, credentials } = await fixture();
  row("a", 0, ["gen-1", "gen-2"]);
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) => url.searchParams.get("id") === "gen-1"
    ? { json: { data: { total_cost: 0, usage: 0.0001 } } }
    : { json: { data: { total_cost: 0 } } } });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(result.invocations[0]).toMatchObject({ fields: { usageUsd: null }, status: "match", openrouterCostUsd: "0" });
});

it("reports null usage for a present invalid usage value without changing the comparison", async () => {
  const { row, credentials } = await fixture();
  row("a", 0.2, ["gen-1", "gen-2"]);
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) => url.searchParams.get("id") === "gen-1"
    ? { json: { data: { total_cost: 0.1, usage: "not-a-decimal" } } }
    : { json: { data: { total_cost: 0.1, usage: 0.0001 } } } });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(result.invocations[0]).toMatchObject({
    fields: { usageUsd: null }, status: "match", openrouterCostUsd: "0.2", differenceUsd: "0",
  });
});

it("treats malformed successful bodies as missing usage", async () => {
  const { row, credentials } = await fixture();
  row("a", 0, ["gen-1", "gen-2"]);
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) => url.searchParams.get("id") === "gen-1"
    ? { json: { data: { total_cost: 0, usage: 0.0001 } } }
    : { text: "not json" } });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(result.invocations[0]).toMatchObject({ fields: { usageUsd: null }, status: "error" });
});

it("reads diagnostics independently of total_cost and counts only strict BYOK booleans", async () => {
  const { row, credentials } = await fixture();
  row("a", 0, ["gen-1", "gen-2"]);
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) => url.searchParams.get("id") === "gen-1"
    ? { json: { data: { total_cost: "invalid", usage: 0.0001, is_byok: true } } }
    : { json: { data: { total_cost: 0, usage: 0.0002, is_byok: 1 } } } });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(result.invocations[0]).toMatchObject({ fields: { usageUsd: "0.0003", byok: 1 }, status: "error" });
});

it("defaults fields when no account or lookup is available", async () => {
  const { row, credentials } = await fixture();
  row("a", 1, ["gen-1"], "unconfigured");
  row("b", 1, ["gen-2"], "missing");
  saveAccountProfileRevision({ ...makeStageAgentProfile(), profileId: "disabled", provider: "openrouter", authMode: "openrouter-api-key", status: "disabled" });
  row("c", 1, ["gen-3"], "disabled");
  row("d", 1, ["gen-4"]);
  row("e", 1, ["gen-5"]);
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) => url.searchParams.get("id") === "gen-5"
    ? { status: 404, text: BODY } : { status: 500, text: BODY } });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(result.invocations.map(r => r.fields)).toEqual([
    { usageUsd: "0", byok: 0 },
    { usageUsd: "0", byok: 0 },
    { usageUsd: "0", byok: 0 },
    { usageUsd: "0", byok: 0 },
    { usageUsd: "0", byok: 0 },
  ]);
  expect(fake.calls).toHaveLength(2);
  const credsThrowing = () => { throw new Error("credential store unavailable"); };
  const failed = await checkOpenRouterCosts("dispatch", credsThrowing, fake.fetch);
  expect(failed.invocations[3]?.fields).toEqual({ usageUsd: "0", byok: 0 });
  expect(failed.invocations[4]?.fields).toEqual({ usageUsd: "0", byok: 0 });
});

it("reports missing ids and absent/disabled/unconfigured accounts with partial totals", async () => {
  const { row, credentials } = await fixture();
  row("a", 1, ["gen-1", "gen-2"]);
  row("b", 1, ["gen-3"], "unconfigured");
  row("c", 1, ["gen-4"], "missing");
  saveAccountProfileRevision({ ...makeStageAgentProfile(), profileId: "disabled", provider: "openrouter", authMode: "openrouter-api-key", status: "disabled" });
  row("d", 1, ["gen-5"], "disabled");
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) => url.searchParams.get("id") === "gen-1"
    ? { json: { data: { total_cost: 0.5 } } } : { status: 404, text: BODY } });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(result.invocations[0]).toMatchObject({ status: "incomplete", openrouterCostUsd: "0.5", differenceUsd: null });
  expect(result.invocations.slice(1).map(r => [r.status, r.reason])).toEqual(Array(3).fill(["error", "no configured account"]));
  expect(result.totals).toMatchObject({ complete: false, differenceUsd: null });
  expect(fake.calls).toHaveLength(2);
});

it("checks at most 200 ids across invocations with bounded concurrency and no partial match", async () => {
  const { row, credentials } = await fixture();
  row("a", 0, Array.from({ length: 199 }, (_, i) => `gen-${i}`));
  row("b", 0, ["gen-199", "gen-200", "gen-201"]);
  let active = 0, peak = 0;
  const fake = fakeFetch({ "GET /api/v1/generation": async () => {
    active++; peak = Math.max(peak, active);
    await Promise.resolve();
    active--;
    return { json: { data: { total_cost: 0 } } };
  } });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(fake.calls).toHaveLength(200);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
  expect(result.idsNotChecked).toBe(2);
  expect(result.invocations.map(r => r.status)).toEqual(["match", "incomplete"]);
  expect(result.totals.complete).toBe(false);
});

it.each(["http", "malformed", "timeout", "throw", "success"])("sanitizes %s responses and logs", async mode => {
  const { row, credentials } = await fixture();
  row("a", 0, ["gen-1"]);
  const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
  if (mode === "timeout") stubAbortTimeout(10_000);
  const fake = fakeFetch({ "GET /api/v1/generation": mode === "timeout" ? hangUntilAborted : () => {
    if (mode === "throw") throw new Error(KEY + BODY);
    return mode === "http" ? { status: 403, text: KEY + BODY } : { json: { data: { total_cost: mode === "success" ? 0 : BODY }, extra: KEY + BODY } };
  } });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(result.invocations[0]?.status).toBe(mode === "success" ? "match" : "error");
  const output = JSON.stringify([result, logs.map(log => log.mock.calls)]);
  expect(output).not.toContain(KEY);
  expect(output).not.toContain(BODY);
});

it("refuses non-admins before entering the credential/HTTP step and journals only comparisons", async () => {
  const { row, credentials } = await fixture();
  row("a", 0, ["gen-1"]);
  setOpenRouterCostCredentialDeps(credentials);
  fakeFetch({ "GET /api/v1/generation": { json: { data: { total_cost: 0, usage: 0.0001 }, extra: KEY + BODY } } }).install();
  const journal: unknown[] = [];
  const run = vi.fn(async (_name: string, action: () => unknown) => { const result = await action(); journal.push(result); return result; });
  const ctx = { request: () => ({ target: { handler: "check_openrouter_costs" } }), run } as unknown as restate.Context;
  const caller = { kind: "human" as const, email: "operator@example.com", role: "user" as "user" | "admin", grants: [] };
  expect((await checkOpenRouterCostsTool(ctx, { caller, args: { dispatchId: "dispatch" } })).isError).toBe(true);
  expect(run).not.toHaveBeenCalled();
  caller.role = "admin";
  const response = await checkOpenRouterCostsTool(ctx, { caller, args: { dispatchId: "dispatch" } });
  expect(JSON.parse(response.content[0]!.text).invocations[0].status).toBe("match");
  expect(JSON.parse(response.content[0]!.text).invocations[0].fields).toEqual({ usageUsd: "0.0001", byok: 0 });
  expect(run).toHaveBeenCalledTimes(1);
  expect((journal[0] as { invocations: Array<{ fields: unknown }> }).invocations[0]!.fields).toEqual({ usageUsd: "0.0001", byok: 0 });
  expect(JSON.stringify(journal)).not.toContain(KEY);
  expect(JSON.stringify(journal)).not.toContain(BODY);
});

it("preserves OpenRouter JSON numeric digits and scientific notation", async () => {
  const { row, credentials } = await fixture();
  row("a", "0.300000000000000001", ["gen-1", "gen-2"]);
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) => ({
    text: url.searchParams.get("id") === "gen-1"
      ? '{"data":{"total_cost":0.100000000000000001}}' : '{"data":{"total_cost":2e-1}}',
  }) });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(result.invocations[0]).toMatchObject({ status: "match", openrouterCostUsd: "0.300000000000000001", differenceUsd: "0" });
});

it("preserves usage digits and scientific notation with the same JSON source reviver", async () => {
  const { row, credentials } = await fixture();
  row("a", 0, ["gen-1", "gen-2"]);
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) => ({
    text: url.searchParams.get("id") === "gen-1"
      ? '{"data":{"total_cost":0,"usage":0.100000000000000001}}' : '{"data":{"total_cost":0,"usage":2e-4}}',
  }) });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(result.invocations[0]).toMatchObject({ fields: { usageUsd: "0.100200000000000001", byok: 0 } });
});

it("bounds response body consumption and sanitizes credential resolver exceptions", async () => {
  const { row, credentials } = await fixture();
  row("a", 0, ["gen-1"]);
  stubAbortTimeout(10_000);
  const fake = fakeFetch({ "GET /api/v1/generation": ({ signal }) => new Response(new ReadableStream({
    start(controller) {
      const abort = () => controller.error(new Error(KEY + BODY));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    },
  })) });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(result.invocations[0]?.status).toBe("error");
  const failedCredentials = await checkOpenRouterCosts("dispatch", () => { throw new Error(KEY + BODY); }, fake.fetch);
  expect(failedCredentials.invocations[0]?.status).toBe("error");
  expect(JSON.stringify([result, failedCredentials])).not.toContain(KEY);
  expect(JSON.stringify([result, failedCredentials])).not.toContain(BODY);
});

it("returns slow multi-invocation comparisons through the tool transport after 60 seconds", async () => {
  const { row, credentials } = await fixture();
  for (let i = 0; i < 25; i++) row(`slow-${i}`, 0, [`gen-${i}`]);
  vi.useFakeTimers();
  // Native AbortSignal.timeout does not use Vitest's clock.
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  const endpoint = fakeFetch({ "GET /api/v1/generation": hangUntilAborted });
  const ingress = fakeFetch({ "POST /orchestratorTools/check_openrouter_costs": async ({ signal }) => {
    const comparison = checkOpenRouterCosts("dispatch", () => credentials, endpoint.fetch);
    const aborted = new Promise<never>((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    });
    const result = await Promise.race([comparison, aborted]);
    return { json: { content: [{ type: "text", text: JSON.stringify(result) }] } };
  } });
  try {
    const pending = callTool("check_openrouter_costs", { dispatchId: "dispatch" }, systemCaller(), {
      fetchImpl: ingress.fetch, permitsExternalCall: () => true, restateReady: () => true,
    });
    await vi.advanceTimersByTimeAsync(70_000);
    const response = await pending;
    expect(endpoint.calls).toHaveLength(25);
    expect(response.status).toBe("ok");
    if (response.status !== "ok") throw new Error("Missing comparisons");
    const result = JSON.parse(response.content[0]!.text);
    expect(result.invocations).toHaveLength(25);
    expect(result.invocations.every((r: { status: string }) => r.status === "error")).toBe(true);
    expect(result.totals.complete).toBe(false);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});


it("shares four lookup workers across 200 single-id invocations", async () => {
  const { row, credentials } = await fixture();
  for (let i = 0; i < 200; i++) row(`invocation-${i}`, 0, [`gen-${i}`]);
  let active = 0, peak = 0;
  const fake = fakeFetch({ "GET /api/v1/generation": async () => {
    active++;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active--;
    return { json: { data: { total_cost: 0 } } };
  } });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(fake.calls).toHaveLength(200);
  expect(peak).toBe(4);
  expect(result.invocations).toHaveLength(200);
  expect(result.invocations.every(r => r.status === "match")).toBe(true);
});

it("checks generation ids longer than 128 characters accepted by the writer contract", async () => {
  const { row, credentials } = await fixture();
  const id = `gen-${"a".repeat(129)}`;
  row("long-id", 1, [id]);
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) => {
    expect(url.searchParams.get("id")).toBe(id);
    return { json: { data: { total_cost: 1 } } };
  } });
  const result = await checkOpenRouterCosts("dispatch", () => credentials, fake.fetch);
  expect(fake.calls).toHaveLength(1);
  expect(result.invocations[0]).toMatchObject({ status: "match", ids: [id] });
  expect(result.idsNotChecked).toBe(0);
});
