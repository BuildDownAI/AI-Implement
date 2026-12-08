import { getDb } from "../dedup.js";
import { afterEach, expect, it, vi } from "vitest";
import { __resetOpenRouterCostSweepForTests, startOpenRouterCostSweep, storeOpenRouterCosts } from "../openrouter-costs.js";
import { setOpenRouterCostCredentialDeps } from "../restate/tools.js";
import { createModelAuthRuntime } from "../model-auth-runtime.js";
import { saveAccountProfileRevision } from "../agent-config-store.js";
import { makeStageAgentProfile } from "./helpers/builders.js";
import { fakeFetch, hangUntilAborted, stubAbortTimeout } from "./helpers/fake-fetch.js";
import { testDb } from "./helpers/test-db.js";

const KEY = "SENTINEL-OPENROUTER-ACCOUNT-KEY";
const BODY = "SENTINEL-RESPONSE-BODY";
const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
afterEach(() => { setOpenRouterCostCredentialDeps(null); __resetOpenRouterCostSweepForTests(); vi.useRealTimers(); vi.restoreAllMocks(); });

async function fixture() {
  await testDb({ mode: "memory" });
  saveAccountProfileRevision({ ...makeStageAgentProfile(),
    profileId: "cost-test", revision: 1, provider: "openrouter", authMode: "openrouter-api-key",
    metadata: { credentialRef: "model-account:cost-test-1" },
  });
  const credentials = createModelAuthRuntime({ config: { githubAppId: "", githubAppPrivateKey: "", sessionImage: "" } }).credentials;
  credentials.resolveProtectedSecret = () => KEY;

  function row(opts: {
    id?: string; dispatch?: string; cost?: unknown; ids?: unknown; completedAt?: number;
    profile?: string; provider?: string; authMode?: string; extraUsage?: Record<string, unknown>;
  } = {}): string {
    const id = opts.id ?? "invocation";
    const dispatch = opts.dispatch ?? "dispatch";
    const usage: Record<string, unknown> = {
      tokensIn: 7, costStatus: "unavailable", ...(opts.cost === undefined ? { costUsd: null } : { costUsd: opts.cost }),
      ...(opts.ids === undefined ? {} : { openrouterGenerations: opts.ids }), ...(opts.extraUsage ?? {}),
    };
    const now = getDb().prepare("SELECT 1 FROM dispatch_log WHERE dispatch_id = ?").get(dispatch);
    if (!now) getDb().prepare(`INSERT INTO dispatch_log (issue_id, dispatched_at, phase, status, dispatch_id, changed_at)
      VALUES ('issue', ?, 'implementation', 'completed', ?, 1000)`).run(NOW, dispatch);
    getDb().prepare(`INSERT INTO model_invocation_attribution
      (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, completed_at, usage_json)
      VALUES (?, ?, 'implementation', ?, 1, 'claude', ?, 'test-model', ?, 'succeeded', 1, ?, ?)`)
      .run(id, dispatch, opts.profile ?? "cost-test", opts.provider ?? "openrouter", opts.authMode ?? "openrouter-api-key",
        opts.completedAt === undefined ? NOW - 1000 : opts.completedAt, JSON.stringify(usage));
    // The insert trigger moves changed_at; pin it so a store that stores nothing is observable.
    getDb().prepare("UPDATE dispatch_log SET changed_at = 1000 WHERE dispatch_id = ?").run(dispatch);
    getDb().prepare("UPDATE review_fix_attempts SET changed_at = 1000 WHERE dispatch_id = ?").run(dispatch);
    return id;
  }

  function reviewAttempt(dispatch = "dispatch"): void {
    getDb().prepare(`INSERT INTO review_fix_attempts
      (attempt_id, dispatch_id, mapping_key, installation_id, repository, pr_number, issue_scope, issue_id, owner, state,
       created_at, deadline_at, task_snapshot_json, finding_versions_json, changed_at)
      VALUES ('attempt', ?, 'p', '1', 'org/repo', 1, 'issue', 'issue', 'org', 'completed', 1, 2, '{}', '[]', 1000)`).run(dispatch);
    getDb().prepare("UPDATE review_fix_attempts SET changed_at = 1000 WHERE dispatch_id = ?").run(dispatch);
  }

  const usage = (id = "invocation") => JSON.parse((getDb().prepare(
    "SELECT usage_json FROM model_invocation_attribution WHERE invocation_id = ?").get(id) as { usage_json: string }).usage_json);
  const changedAt = (table: "dispatch_log" | "review_fix_attempts", key = "dispatch") => (getDb().prepare(
    `SELECT changed_at FROM ${table} WHERE ${table === "dispatch_log" ? "dispatch_id" : "dispatch_id"} = ?`).get(key) as { changed_at: number | null }).changed_at;
  return { row, reviewAttempt, credentials, usage, changedAt };
}

const ok = (cost: unknown) => ({ json: { data: { total_cost: cost } } });

it("stores the exact decimal sum and keeps every other usage key", async () => {
  const { row, reviewAttempt, credentials, usage, changedAt } = await fixture();
  reviewAttempt();
  row({ cost: null, ids: ["gen-a", "gen-b"], extraUsage: { availability: "reported", costStatus: "unavailable" } });
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) =>
    ok(url.searchParams.get("id") === "gen-a" ? 0.1 : 0.2) });
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 1, pending: 0 });
  expect(usage()).toMatchObject({
    costUsd: 0.3, costStatus: "reported", costSource: "openrouter-generation",
    tokensIn: 7, availability: "reported",
  });
  expect(changedAt("dispatch_log")).toBe(NOW);
  expect(changedAt("review_fix_attempts")).toBe(NOW);
  expect(fake.calls).toHaveLength(2);
});

it("does not overwrite an existing cost and moves no changed_at", async () => {
  const { row, credentials, usage, changedAt } = await fixture();
  row({ cost: 0.5, ids: ["gen-a"] });
  const fake = fakeFetch({});
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 0, pending: 0 });
  expect(usage().costUsd).toBe(0.5);
  expect(usage().costSource).toBeUndefined();
  expect(changedAt("dispatch_log")).toBe(1000);
  expect(fake.calls).toHaveLength(0);
});

it("selects only configured OpenRouter rows with ids inside seven days", async () => {
  const { row, credentials } = await fixture();
  row({ id: "wrong-provider", provider: "openai", ids: ["gen-a"] });
  row({ id: "wrong-auth", authMode: "api-key", ids: ["gen-b"] });
  row({ id: "unconfigured", profile: "unconfigured", ids: ["gen-c"] });
  row({ id: "empty-ids", ids: [] });
  row({ id: "missing-ids" });
  row({ id: "non-array-ids", ids: "gen-d" });
  row({ id: "null-completion", ids: ["gen-e"], completedAt: null as unknown as number });
  row({ id: "too-old", ids: ["gen-f"], completedAt: NOW - 7 * DAY - 1 });
  const fake = fakeFetch({});
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 0, pending: 0 });
  expect(fake.calls).toHaveLength(0);
});

it("reads the newest row first and adds every stored id beyond 200", async () => {
  const { row, credentials } = await fixture();
  const ids = Array.from({ length: 205 }, (_, i) => `gen-${i}`);
  row({ id: "new", dispatch: "new", ids, completedAt: NOW - 1000 });
  row({ id: "old", dispatch: "old", ids: ["gen-old"], completedAt: NOW - 2000 });
  const seen: string[] = [];
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) => {
    seen.push(url.searchParams.get("id")!);
    return ok(1);
  } });
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 2, pending: 0 });
  expect(seen).toHaveLength(206);
  expect(seen[0]).toBe("gen-0");
  expect(seen.at(-1)).toBe("gen-old");
});

it("keeps at most four requests in flight for one row", async () => {
  const { row, credentials } = await fixture();
  row({ ids: Array.from({ length: 12 }, (_, i) => `gen-${i}`) });
  let active = 0, peak = 0;
  const fake = fakeFetch({ "GET /api/v1/generation": async () => {
    active++; peak = Math.max(peak, active);
    await Promise.resolve();
    active--;
    return ok(0.01);
  } });
  await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW });
  expect(peak).toBeLessThanOrEqual(4);
  expect(peak).toBeGreaterThan(1);
});

it.each(["missing", "http", "timeout", "malformed", "invalid-cost"])("stores nothing and starts no more requests when an id is %s", async mode => {
  const { row, credentials, usage, changedAt } = await fixture();
  row({ ids: ["gen-a", "gen-b", "gen-c", "gen-d", "gen-e", "gen-f"] });
  if (mode === "timeout") stubAbortTimeout(10_000);
  const firstFailure = mode === "missing" ? { status: 404, text: BODY }
    : mode === "http" ? { status: 500, text: BODY }
    : mode === "malformed" ? { text: "not json" }
    : mode === "invalid-cost" ? { json: { data: { total_cost: "invalid" } } }
    : null;
  const fake = fakeFetch({ "GET /api/v1/generation": mode === "timeout" ? hangUntilAborted : (() => {
    let count = 0;
    return () => (count++ === 0 ? firstFailure! : ok(1));
  })() });
  const result = await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW });
  expect(result).toEqual({ stored: 0, pending: 1 });
  expect(usage().costUsd).toBeNull();
  expect(usage().costSource).toBeUndefined();
  expect(changedAt("dispatch_log")).toBe(1000);
  expect(fake.calls.length).toBeLessThanOrEqual(4);
});

it("waits out zero totals for young rows, then stores a mixed sum at three days", async () => {
  const { row, credentials, usage } = await fixture();
  row({ id: "young", dispatch: "young", ids: ["gen-zero"], completedAt: NOW - DAY });
  row({ id: "old", dispatch: "old", ids: ["gen-zero", "gen-real"], completedAt: NOW - 3 * DAY });
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) =>
    ok(url.searchParams.get("id") === "gen-real" ? 0.25 : 0) });
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 1, pending: 1 });
  expect(JSON.parse((getDb().prepare("SELECT usage_json FROM model_invocation_attribution WHERE invocation_id = 'young'").get() as { usage_json: string }).usage_json).costUsd).toBeNull();
  expect(JSON.parse((getDb().prepare("SELECT usage_json FROM model_invocation_attribution WHERE invocation_id = 'old'").get() as { usage_json: string }).usage_json).costUsd).toBe(0.25);
  expect(usage("young").costSource).toBeUndefined();
});

it("stores nothing for a row three days old whose sum is zero", async () => {
  const { row, credentials, usage } = await fixture();
  row({ ids: ["gen-a", "gen-b"], completedAt: NOW - 3 * DAY });
  const fake = fakeFetch({ "GET /api/v1/generation": ok(0) });
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 0, pending: 1 });
  expect(usage().costUsd).toBeNull();
});

it("reads no credential and sends no request when the account key is unavailable", async () => {
  const { row, credentials } = await fixture();
  row({ ids: ["gen-a"] });
  credentials.resolveProtectedSecret = () => null;
  const fake = fakeFetch({});
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 0, pending: 1 });
  expect(fake.calls).toHaveLength(0);
});

it("skips unreadable usage and reads no credential or request for an empty sweep", async () => {
  const { row } = await fixture();
  row({ ids: ["gen-a"] });
  getDb().prepare("UPDATE model_invocation_attribution SET usage_json = '{not json' WHERE invocation_id = 'invocation'").run();
  const credentials = vi.fn(() => { throw new Error(`${KEY} ${BODY}`); });
  const fake = fakeFetch({});
  expect(await storeOpenRouterCosts({ credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 0, pending: 0 });
  expect(credentials).not.toHaveBeenCalled();
  expect(fake.calls).toHaveLength(0);

  getDb().prepare("DELETE FROM model_invocation_attribution").run();
  expect(await storeOpenRouterCosts({ credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 0, pending: 0 });
  expect(credentials).not.toHaveBeenCalled();
  expect(fake.calls).toHaveLength(0);
});

it("retries a pending row successfully at the next sweep", async () => {
  const { row, credentials, usage } = await fixture();
  row({ ids: ["gen-a"] });
  let attempt = 0;
  const fake = fakeFetch({ "GET /api/v1/generation": () => (attempt++ === 0 ? { status: 404, text: BODY } : ok(0.25)) });
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 0, pending: 1 });
  expect(usage().costUsd).toBeNull();
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 1, pending: 0 });
  expect(usage()).toMatchObject({ costUsd: 0.25, costStatus: "reported", costSource: "openrouter-generation" });
});

it("aborts open requests at the four-minute sweep limit and stores nothing", async () => {
  const { row, credentials, usage } = await fixture();
  row({ id: "hanging", dispatch: "hanging", ids: ["gen-hang"], completedAt: NOW - 1000 });
  row({ id: "later", dispatch: "later", ids: ["gen-later"], completedAt: NOW - 2000 });
  vi.useFakeTimers();
  let current = NOW;
  // Keep the per-request timeout independent of the sweep: only the four-minute abort can end this read.
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
  const fake = fakeFetch({ "GET /api/v1/generation": hangUntilAborted });
  const pending = storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => current });
  await vi.advanceTimersByTimeAsync(4 * 60 * 1000 + 1);
  current += 4 * 60 * 1000 + 1;
  expect(await pending).toEqual({ stored: 0, pending: 1 });
  expect(usage("hanging").costUsd).toBeNull();
  expect(usage("later").costUsd).toBeNull();
  expect(fake.calls.map(call => call.url.searchParams.get("id"))).toEqual(["gen-hang"]);
  expect(fake.calls[0]!.signal!.aborted).toBe(true);
  vi.useRealTimers();
});

it("discards a completed row when the final lookup crosses the four-minute limit", async () => {
  const { row, credentials, usage, changedAt } = await fixture();
  row({ id: "first", dispatch: "first", ids: ["gen-first"], completedAt: NOW - 1000 });
  row({ id: "second", dispatch: "second", ids: ["gen-second"], completedAt: NOW - 2000 });
  let current = NOW;
  // The last reply for the row resolves only after injecting a clock past the limit, while the
  // real four-minute abort timer has not fired. The post-lookup check must still stop the sweep.
  const fake = fakeFetch({ "GET /api/v1/generation": () => {
    current += 4 * 60 * 1000 + 1;
    return ok(0.5);
  } });
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => current })).toEqual({ stored: 0, pending: 1 });
  expect(usage("first").costUsd).toBeNull();
  expect(usage("first").costSource).toBeUndefined();
  expect(changedAt("dispatch_log", "first")).toBe(1000);
  expect(usage("second").costUsd).toBeNull();
  expect(fake.calls.map(call => call.url.searchParams.get("id"))).toEqual(["gen-first"]);
});

it("does not overwrite a cost another writer stored during the lookup", async () => {
  const { row, credentials, usage, changedAt } = await fixture();
  row({ ids: ["gen-a"] });
  const fake = fakeFetch({ "GET /api/v1/generation": () => {
    getDb().prepare(`UPDATE model_invocation_attribution
      SET usage_json = json_set(usage_json, '$.costUsd', 0.9, '$.costStatus', 'reported') WHERE invocation_id = 'invocation'`).run();
    return ok(0.1);
  } });
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 0, pending: 1 });
  expect(usage().costUsd).toBe(0.9);
  expect(usage().costSource).toBeUndefined();
  expect(changedAt("dispatch_log")).toBe(1000);
});

it("skips a row whose stored ids contain an invalid id without a partial write", async () => {
  const { row, credentials, usage } = await fixture();
  row({ ids: ["gen-a", "not-a-generation"] });
  const fake = fakeFetch({ "GET /api/v1/generation": ok(1) });
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 0, pending: 1 });
  expect(fake.calls).toHaveLength(0);
  expect(usage().costUsd).toBeNull();
});

it("stops scheduling a young row's remaining ids once a zero is observed", async () => {
  const { row, credentials, usage } = await fixture();
  row({ ids: Array.from({ length: 8 }, (_, i) => `gen-${i}`) });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fake = fakeFetch({ "GET /api/v1/generation": ({ url }) =>
    url.searchParams.get("id") === "gen-0" ? ok(0) : gate.then(() => ok(1)) });
  const pending = storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW });
  await vi.waitFor(() => expect(fake.calls).toHaveLength(4));
  // Let the zero reply finish before releasing the other three in-flight requests.
  await new Promise(resolve => setImmediate(resolve));
  release();
  expect(await pending).toEqual({ stored: 0, pending: 1 });
  expect(fake.calls.map(call => call.url.searchParams.get("id"))).toEqual(["gen-0", "gen-1", "gen-2", "gen-3"]);
  expect(usage().costUsd).toBeNull();
});

it("rolls back the attribution write when an accounting timestamp update fails", async () => {
  const { row, reviewAttempt, credentials, usage, changedAt } = await fixture();
  reviewAttempt();
  row({ ids: ["gen-a"] });
  getDb().exec(`CREATE TRIGGER fail_review_attempt_timestamp BEFORE UPDATE OF changed_at ON review_fix_attempts
    BEGIN SELECT RAISE(ABORT, 'timestamp update failed'); END`);
  const fake = fakeFetch({ "GET /api/v1/generation": ok(0.1) });
  expect(await storeOpenRouterCosts({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toEqual({ stored: 0, pending: 1 });
  expect(usage()).toMatchObject({ costUsd: null });
  expect(usage().costStatus).toBe("unavailable");
  expect(usage().costSource).toBeUndefined();
  expect(changedAt("dispatch_log")).toBe(1000);
  expect(changedAt("review_fix_attempts")).toBe(1000);
});

it("throttles starts to one per ten minutes and never overlaps a running sweep", async () => {
  const { row, credentials } = await fixture();
  row({ ids: ["gen-a"] });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fake = fakeFetch({ "GET /api/v1/generation": async () => { await gate; return ok(0.1); } });
  setOpenRouterCostCredentialDeps(credentials, fake.fetch);
  expect(startOpenRouterCostSweep({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toBe(true);
  expect(startOpenRouterCostSweep({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW + 9 * 60 * 1000 })).toBe(false);
  release();
  await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
  await vi.waitFor(() => expect(getDb().prepare("SELECT json_extract(usage_json, '$.costUsd') AS c FROM model_invocation_attribution").get()).toMatchObject({ c: 0.1 }));
  expect(startOpenRouterCostSweep({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW + 9 * 60 * 1000 })).toBe(false);
  // A later row gives the next allowed start real work to prove it runs.
  row({ id: "second", dispatch: "second", ids: ["gen-b"], completedAt: NOW - 500 });
  expect(startOpenRouterCostSweep({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW + 10 * 60 * 1000 })).toBe(true);
  await vi.waitFor(() => expect(fake.calls.length).toBe(2));
});

it("logs successful sweeps with counts only, never a key, id or body", async () => {
  const { row, credentials } = await fixture();
  row({ ids: ["gen-secret-id"] });
  const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
  const fake = fakeFetch({ "GET /api/v1/generation": ok(0.1) });
  expect(startOpenRouterCostSweep({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toBe(true);
  await vi.waitFor(() => expect(console.log).toHaveBeenCalledTimes(1));
  expect(console.log).toHaveBeenCalledWith("[openrouter-costs] stored 1 cost(s), 0 pending");
  expect(console.warn).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
  const output = JSON.stringify(logs.map(log => log.mock.calls));
  expect(output).not.toContain(KEY);
  expect(output).not.toContain(BODY);
  expect(output).not.toContain("gen-secret-id");
});

it("suppresses a start while a sweep is still running past ten minutes", async () => {
  const { row, credentials } = await fixture();
  row({ ids: ["gen-a"] });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fake = fakeFetch({ "GET /api/v1/generation": async () => { await gate; return ok(0.1); } });
  expect(startOpenRouterCostSweep({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW })).toBe(true);
  expect(startOpenRouterCostSweep({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW + 11 * 60 * 1000 })).toBe(false);
  release();
  await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
  await vi.waitFor(() => expect(getDb().prepare("SELECT json_extract(usage_json, '$.costUsd') AS c FROM model_invocation_attribution").get()).toMatchObject({ c: 0.1 }));
  // A later row gives the next allowed start real work to prove it runs.
  row({ id: "second", dispatch: "second", ids: ["gen-b"], completedAt: NOW - 500 });
  expect(startOpenRouterCostSweep({ credentials: () => credentials, fetchImpl: fake.fetch, now: () => NOW + 11 * 60 * 1000 })).toBe(true);
  await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
});

it("contains a sweep-level failure, logs one fixed line with no key, id or exception, and retries after ten minutes", async () => {
  const { row, credentials } = await fixture();
  row({ ids: ["gen-secret-id"] });
  const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
  // A per-row fetch failure never logs, and must never surface its text.
  const throwingFetch = () => { throw new Error(`${KEY} ${BODY} gen-secret-id`); };
  startOpenRouterCostSweep({ credentials: () => credentials, fetchImpl: throwingFetch as typeof fetch, now: () => NOW });
  await new Promise(resolve => setImmediate(resolve));
  expect(logs.every(log => log.mock.calls.length === 0)).toBe(true);

  // A missing attribution table is a sweep-level failure the function must contain and log once.
  getDb().exec("DROP TABLE model_invocation_attribution");
  expect(() => startOpenRouterCostSweep({ credentials: () => credentials, fetchImpl: fakeFetch({}).fetch, now: () => NOW + 10 * 60 * 1000 })).not.toThrow();
  await vi.waitFor(() => expect(console.warn).toHaveBeenCalledTimes(1));
  await new Promise(resolve => setImmediate(resolve));
  expect(startOpenRouterCostSweep({ credentials: () => credentials, fetchImpl: fakeFetch({}).fetch, now: () => NOW + 19 * 60 * 1000 })).toBe(false);
  expect(startOpenRouterCostSweep({ credentials: () => credentials, fetchImpl: fakeFetch({}).fetch, now: () => NOW + 20 * 60 * 1000 })).toBe(true);
  await vi.waitFor(() => expect(console.warn).toHaveBeenCalledTimes(2));
  const output = JSON.stringify(logs.map(log => log.mock.calls));
  expect(output).not.toContain(KEY);
  expect(output).not.toContain(BODY);
  expect(output).not.toContain("gen-secret-id");
});
