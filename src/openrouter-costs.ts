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
    const validIds = ids.filter((id): id is string => typeof id === "string" && /^gen-[0-9A-Za-z-]+$/.test(id));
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
            const response = await fetchImpl(`https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(id)}`, {
              headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(OPENROUTER_COST_REQUEST_TIMEOUT_MS), redirect: "error",
            });
            if (!response.ok) {
              if (response.status === 404) missing = true;
              else failed = true;
              await response.body?.cancel();
              return;
            }
            let body: { data?: { total_cost?: unknown; usage?: unknown; is_byok?: unknown } };
            try {
              // Node 24 exposes the JSON numeric source, avoiding a float round-trip for both cost fields.
              body = JSON.parse(await response.text(), (name: string, value: unknown, context?: { source?: string }) =>
                (name === "total_cost" || name === "usage") && typeof value === "number" ? context?.source ?? value : value,
              );
            } catch {
              failed = true;
              usageMissing = true;
              return;
            }
            const cost = decimal(body?.data?.total_cost);
            if (!cost) failed = true;
            else sum = add(sum, cost);
            const usage = decimal(body?.data?.usage);
            if (!usage) usageMissing = true;
            else usageSum = add(usageSum, usage);
            if (body?.data?.is_byok === true) byok += 1;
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
