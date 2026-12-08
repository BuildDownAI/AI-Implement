import { OPENROUTER_COST_MAX_IDS, OPENROUTER_COST_POOL_SIZE, OPENROUTER_COST_REQUEST_TIMEOUT_MS } from "./openrouter-cost-limits.js";
import { getDb } from "./dedup.js";
import { resolveModelCredential, type ModelCredentialDeps, type CredentialRequest } from "./model-credentials.js";

// Scaled integers preserve decimal digits without floating-point sums.
type Decimal = { units: bigint; scale: number };
function decimal(value: unknown): Decimal | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match || String(value).length > 256) return null;
  const exponent = Number(match[3] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100) return null;
  const scale = (match[2]?.length ?? 0) - exponent;
  const units = BigInt(match[1]! + (match[2] ?? ""));
  return scale < 0 ? { units: units * 10n ** BigInt(-scale), scale: 0 } : { units, scale };
}
function add(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { units: a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale), scale };
}
function format(d: Decimal): string {
  const sign = d.units < 0n ? "-" : "";
  const digits = (d.units < 0n ? -d.units : d.units).toString().padStart(d.scale + 1, "0");
  const value = d.scale ? `${digits.slice(0, -d.scale)}.${digits.slice(-d.scale)}`.replace(/\.?0+$/, "") : digits;
  return sign + value;
}
const zero = (): Decimal => ({ units: 0n, scale: 0 });
const GENERATION_ID = /^gen-[0-9A-Za-z-]+$/;

/** One OpenRouter generation reply, classified so the checker and the store can share the read. */
interface GenerationRead {
  /** The exact `data.total_cost`; null when the body carried no valid cost. */
  cost: Decimal | null;
  /** The exact `data.usage`; null when the body carried no valid usage value. */
  usage: Decimal | null;
  byok: boolean;
  /** 404: OpenRouter has no record of this generation id. */
  missing: boolean;
  /** A non-404 HTTP error, timeout or thrown request. */
  failed: boolean;
  /** A successful reply whose body is not JSON. */
  unreadable: boolean;
}

/**
 * Read one generation by id. The caller owns failure classification: a thrown fetch (including a
 * timeout or a sweep abort) escapes so the two callers can tell aborts from lookup failures.
 */
async function readGeneration(
  id: string,
  key: string,
  fetchImpl: typeof fetch,
  extraSignal?: AbortSignal,
): Promise<GenerationRead> {
  const timeout = AbortSignal.timeout(OPENROUTER_COST_REQUEST_TIMEOUT_MS);
  const signal = extraSignal ? AbortSignal.any([timeout, extraSignal]) : timeout;
  const response = await fetchImpl(`https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${key}` }, signal, redirect: "error",
  });
  if (!response.ok) {
    const missing = response.status === 404;
    await response.body?.cancel();
    return { cost: null, usage: null, byok: false, missing, failed: !missing, unreadable: false };
  }
  let body: { data?: { total_cost?: unknown; usage?: unknown; is_byok?: unknown } };
  try {
    // Node 24 exposes the JSON numeric source, avoiding a float round-trip for both cost fields.
    body = JSON.parse(await response.text(), (name: string, value: unknown, context?: { source?: string }) =>
      (name === "total_cost" || name === "usage") && typeof value === "number" ? context?.source ?? value : value,
    );
  } catch {
    return { cost: null, usage: null, byok: false, missing: false, failed: false, unreadable: true };
  }
  return {
    cost: decimal(body?.data?.total_cost),
    usage: decimal(body?.data?.usage),
    byok: body?.data?.is_byok === true,
    missing: false, failed: false, unreadable: false,
  };
}

interface AttributionRow {
  invocation_id: string;
  profile_id: string;
  profile_revision: number;
  provider: CredentialRequest["provider"];
  auth_mode: CredentialRequest["authMode"];
  model: string;
  usage_json: string;
}
interface Comparison {
  invocationId: string;
  model: string;
  storedCostUsd: string | null;
  openrouterCostUsd: string;
  differenceUsd: string | null;
  ids: string[];
  fields: { usageUsd: string | null; byok: number };
  status: "match" | "differs" | "incomplete" | "error";
  reason?: string;
}

/** Must be called wholly within one ctx.run: no secret or raw exception may escape. */
export async function checkOpenRouterCosts(
  dispatchId: string,
  credentials: () => ModelCredentialDeps,
  fetchImpl: typeof fetch = fetch,
) {
  const rows = getDb().prepare(`SELECT invocation_id, profile_id, profile_revision, provider, auth_mode, model, usage_json
    FROM model_invocation_attribution WHERE dispatch_id = ? ORDER BY invocation_id`).all(dispatchId) as AttributionRow[];
  let remaining = OPENROUTER_COST_MAX_IDS;
  let idsNotChecked = 0;
  const invocations: Comparison[] = [];
  const lookups: Array<() => Promise<void>> = [];
  const finalize: Array<() => void> = [];
  // Resolve every account before starting the dispatch-wide lookup pool.
  for (const row of rows) {
    let usage;
    try { usage = JSON.parse(row.usage_json); } catch { continue; }
    if (!Array.isArray(usage?.openrouterGenerations) || usage.openrouterGenerations.length === 0) continue;
    const ids = usage.openrouterGenerations as unknown[];
    const validIds = ids.filter((id): id is string => typeof id === "string" && GENERATION_ID.test(id));
    const selected = validIds.slice(0, remaining);
    remaining -= selected.length;
    const skipped = validIds.length - selected.length;
    idsNotChecked += skipped;
    const stored = decimal(usage.costUsd);
    const result: Comparison = {
      invocationId: row.invocation_id, model: row.model, storedCostUsd: stored ? format(stored) : null,
      openrouterCostUsd: "0", differenceUsd: null, ids: validIds, fields: { usageUsd: "0", byok: 0 }, status: "error",
    };
    invocations.push(result);
    // Catch credential-store and HTTP/parser exceptions here, before Restate sees them.
    try {
      if (row.profile_id === "unconfigured") { result.reason = "no configured account"; continue; }
      const account = resolveModelCredential({ profileId: row.profile_id, revision: row.profile_revision,
        provider: row.provider, authMode: row.auth_mode }, credentials());
      if (!account.ok) {
        result.reason = account.code === "profile_not_found" || account.code === "profile_disabled"
          ? "no configured account" : "account unavailable";
        continue;
      }
      if (row.provider !== "openrouter" || row.auth_mode !== "openrouter-api-key" || account.secret.kind !== "api-key") {
        result.reason = "account unavailable"; continue;
      }
      const key = account.secret.apiKey;
      let sum = zero();
      let usageSum = zero();
      let usageMissing = false;
      let byok = 0;
      let missing = false;
      let failed = false;
      for (const id of selected) {
        lookups.push(async () => {
          try {
            const read = await readGeneration(id, key, fetchImpl);
            if (read.missing) { missing = true; return; }
            if (read.failed) { failed = true; return; }
            if (read.unreadable) { failed = true; usageMissing = true; return; }
            if (!read.cost) failed = true;
            else sum = add(sum, read.cost);
            if (!read.usage) usageMissing = true;
            else usageSum = add(usageSum, read.usage);
            if (read.byok) byok += 1;
          } catch { failed = true; }
        });
      }
      finalize.push(() => {
        result.openrouterCostUsd = format(sum);
        result.fields = { usageUsd: usageMissing ? null : format(usageSum), byok };
        if (failed || !stored || validIds.length !== ids.length) {
          result.reason = "cost check failed";
        } else if (missing || skipped > 0) {
          result.status = "incomplete";
          result.reason = missing ? "generation not found" : "id cap exceeded";
        } else {
          const difference = add(sum, { ...stored, units: -stored.units });
          result.differenceUsd = format(difference);
          result.status = difference.units === 0n ? "match" : "differs";
        }
      });
    } catch { result.reason = "cost check failed"; }
  }
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(OPENROUTER_COST_POOL_SIZE, lookups.length) }, async () => {
    while (cursor < lookups.length) await lookups[cursor++]!();
  }));
  for (const finish of finalize) finish();
  let storedTotal = zero();
  let openrouterTotal = zero();
  for (const result of invocations) {
    storedTotal = add(storedTotal, decimal(result.storedCostUsd) ?? zero());
    openrouterTotal = add(openrouterTotal, decimal(result.openrouterCostUsd)!);
  }
  const complete = invocations.every(r => r.status === "match" || r.status === "differs");
  return { dispatchId, invocations, idsNotChecked, totals: {
    storedCostUsd: invocations.some(r => r.storedCostUsd === null) ? null : format(storedTotal),
    openrouterCostUsd: format(openrouterTotal),
    differenceUsd: complete ? format(add(openrouterTotal, { ...storedTotal, units: -storedTotal.units })) : null,
    complete,
  } };
}

// ---- Store OpenRouter costs ----

/** A row young enough that a zero total_cost can still become real. */
const OPENROUTER_COST_ZERO_GRACE_MS = 3 * 24 * 60 * 60 * 1000;
/** Rows older than this are no longer worth a lookup; reports keep estimating them. */
const OPENROUTER_COST_ROW_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Abort a whole sweep that runs past this, so it can never overlap the next poll indefinitely. */
const OPENROUTER_COST_SWEEP_TIMEOUT_MS = 4 * 60 * 1000;
/** The poll starts at most one sweep in this window. */
const OPENROUTER_COST_SWEEP_INTERVAL_MS = 10 * 60 * 1000;

interface CostRow {
  invocation_id: string;
  dispatch_id: string;
  profile_id: string;
  profile_revision: number;
  provider: CredentialRequest["provider"];
  auth_mode: CredentialRequest["authMode"];
  completed_at: number;
  usage_json: string;
}

export interface StoreOpenRouterCostsDeps {
  credentials: () => ModelCredentialDeps;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface StoreOpenRouterCostsResult {
  stored: number;
  pending: number;
}

/** Per-row lookup state: a single failed id invalidates the whole row. */
interface RowRead {
  status: "complete" | "invalid" | "aborted";
  sum: Decimal;
}

async function readRowCosts(
  ids: readonly string[],
  key: string,
  fetchImpl: typeof fetch,
  sweepSignal: AbortSignal,
  zeroIsFailure: boolean,
  deadlineReached: () => boolean,
): Promise<RowRead> {
  let cursor = 0;
  let invalid = false;
  let aborted = false;
  let sum = zero();
  const workers = Array.from({ length: Math.min(OPENROUTER_COST_POOL_SIZE, ids.length) }, async () => {
    while (!invalid && !aborted && cursor < ids.length) {
      if (sweepSignal.aborted || deadlineReached()) { aborted = true; return; }
      const id = ids[cursor++]!;
      try {
        const read = await readGeneration(id, key, fetchImpl, sweepSignal);
        // The clock can cross the limit while the final reply is being read; treat that as a
        // deadline abort so the completed row is discarded rather than stored.
        if (sweepSignal.aborted || deadlineReached()) { aborted = true; return; }
        if (read.missing || read.failed || read.unreadable || !read.cost) { invalid = true; return; }
        if (read.cost.units === 0n) {
          // A young row's zero can still become the real charge. Fail the row immediately so no
          // further id for it starts; a later sweep retries the whole row.
          if (zeroIsFailure) invalid = true;
        } else {
          sum = add(sum, read.cost);
        }
      } catch {
        if (sweepSignal.aborted) aborted = true;
        else invalid = true;
        return;
      }
    }
  });
  await Promise.all(workers);
  return { status: aborted ? "aborted" : invalid ? "invalid" : "complete", sum };
}

function writeStoredCost(db: ReturnType<typeof getDb>, row: CostRow, cost: number, now: number): boolean {
  const store = db.transaction(() => {
    const updated = db.prepare(`UPDATE model_invocation_attribution
      SET usage_json = json_set(usage_json, '$.costUsd', ?, '$.costStatus', 'reported', '$.costSource', 'openrouter-generation')
      WHERE invocation_id = ? AND json_extract(usage_json, '$.costUsd') IS NULL`).run(cost, row.invocation_id);
    if (updated.changes === 0) return false;
    db.prepare("UPDATE dispatch_log SET changed_at = ? WHERE dispatch_id = ?").run(now, row.dispatch_id);
    db.prepare("UPDATE review_fix_attempts SET changed_at = ? WHERE dispatch_id = ?").run(now, row.dispatch_id);
    return true;
  });
  return store();
}

/**
 * Fill in OpenRouter's real cost for invocations whose generation ids are stored but whose
 * `costUsd` is still null. Rows are visited newest first, one at a time; each row's ids use at
 * most four concurrent requests. Counts only: no key, id, body or exception text leaves here.
 */
export async function storeOpenRouterCosts(deps: StoreOpenRouterCostsDeps): Promise<StoreOpenRouterCostsResult> {
  const db = getDb();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const sweep = new AbortController();
  const deadline = setTimeout(() => sweep.abort(), OPENROUTER_COST_SWEEP_TIMEOUT_MS);
  let stored = 0;
  let candidates = 0;
  try {
    const rows = db.prepare(`SELECT invocation_id, dispatch_id, profile_id, profile_revision, provider, auth_mode, completed_at, usage_json
      FROM model_invocation_attribution
      WHERE provider = 'openrouter' AND auth_mode = 'openrouter-api-key'
        AND profile_id <> 'unconfigured'
        AND completed_at IS NOT NULL AND completed_at >= ?
      ORDER BY completed_at DESC, rowid DESC`).all(startedAt - OPENROUTER_COST_ROW_AGE_MS) as CostRow[];

    for (const row of rows) {
      if (sweep.signal.aborted || now() - startedAt >= OPENROUTER_COST_SWEEP_TIMEOUT_MS) break;
      let usage: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(row.usage_json);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        usage = parsed as Record<string, unknown>;
      } catch { continue; }
      if (usage.costUsd !== null && usage.costUsd !== undefined) continue;
      const generations = usage.openrouterGenerations;
      if (!Array.isArray(generations) || generations.length === 0) continue;
      // A row selected by the issue's conditions is pending until it is stored.
      candidates++;
      // Every stored id must be read; an invalid one would let a partial sum masquerade as the charge.
      if (!generations.every((id): id is string => typeof id === "string" && GENERATION_ID.test(id))) continue;

      let key: string;
      try {
        const account = resolveModelCredential({ profileId: row.profile_id, revision: row.profile_revision,
          provider: row.provider, authMode: row.auth_mode }, deps.credentials());
        if (!account.ok || account.secret.kind !== "api-key") continue;
        key = account.secret.apiKey;
      } catch { continue; }

      const young = row.completed_at > now() - OPENROUTER_COST_ZERO_GRACE_MS;
      const deadlineReached = () => now() - startedAt >= OPENROUTER_COST_SWEEP_TIMEOUT_MS;
      const read = await readRowCosts(generations, key, fetchImpl, sweep.signal, young, deadlineReached);
      // Re-check after the lookup: the abort timer's callback can still be queued while promise
      // continuations run, so the signal alone does not prove the deadline was not crossed.
      if (read.status === "aborted" || sweep.signal.aborted || deadlineReached()) {
        if (!sweep.signal.aborted) sweep.abort();
        break;
      }
      if (read.status === "invalid") continue;
      if (read.sum.units === 0n) continue;
      const cost = Number(format(read.sum));
      if (!Number.isFinite(cost) || cost <= 0) continue;
      try {
        if (writeStoredCost(db, row, cost, now())) stored++;
      } catch { /* a row that cannot be stored stays pending for the next sweep */ }
    }
  } catch {
    // A sweep-level failure is a fixed line: no key, id, body or exception text may leave here.
    console.warn("[openrouter-costs] sweep failed");
  } finally {
    clearTimeout(deadline);
  }
  return { stored, pending: candidates - stored };
}

// ---- Sweep start guard ----

let lastSweepStartAt: number | null = null;
let sweepRunning = false;

/** Test hook: forget the in-memory start guard so a fresh boot's behavior can be proven. */
export function __resetOpenRouterCostSweepForTests(): void {
  lastSweepStartAt = null;
  sweepRunning = false;
}

/**
 * Start one background cost sweep, at most once per ten minutes and never overlapping another.
 * The poll does not wait; any failure becomes one fixed log line, because cost data must never
 * stop a dispatch. An empty sweep reads no credential and sends no request.
 */
export function startOpenRouterCostSweep(deps: StoreOpenRouterCostsDeps): boolean {
  if (sweepRunning) return false;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  if (lastSweepStartAt !== null && startedAt - lastSweepStartAt < OPENROUTER_COST_SWEEP_INTERVAL_MS) return false;
  lastSweepStartAt = startedAt;
  sweepRunning = true;
  try {
    void storeOpenRouterCosts(deps)
      .then(result => {
        if (result.stored > 0) console.log(`[openrouter-costs] stored ${result.stored} cost(s), ${result.pending} pending`);
      })
      .catch(() => console.warn("[openrouter-costs] sweep failed"))
      .finally(() => { sweepRunning = false; });
  } catch {
    sweepRunning = false;
    console.warn("[openrouter-costs] sweep failed");
  }
  return true;
}
